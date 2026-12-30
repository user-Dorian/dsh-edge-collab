// ── discovery —— LAN 发现（specs/002-2 选型 1；contracts-p3 §1）────────────
// UDP 组播 announce/监听 + 去重缓存 + 条目 TTL。node:dgram 零依赖。
// 定值（findings §Q3 实测）：组 224.100.10.10、端口 50311、TTL 1（链路本地，
// 路由器不得转发）。发送/接收钉同一物理网卡（lib/netif.mjs 硬约束）。
//
// 职责边界（契约）：只做声明面——不配对、不鉴权、不落盘。未配对设备只进
// 内存缓存 + UI 折叠计数，不写联系人簿（配对成功才落账本）。
// 载荷 schema 冻结（字段不增不改，protoVer 只升不破）：
//   { protoVer, deviceId, displayName, agentName, caps[], pluginVer, pairPort, fp, ts }
// 事件：peer-seen {payload, ip} / peer-expired {deviceId}；不消费任何事件。

import { createSocket } from 'node:dgram'
import { pickLanInterface, resolveLanInterface } from './netif.mjs'

export const DISCOVERY_DEFAULTS = {
  announceGroup: '224.100.10.10',
  announcePort: 50311,
  multicastTTL: 1,
  announceIntervalMs: 5000,
  peerTtlMs: 15_000, // 缺省 = 3×announceInterval
  // 'auto' = 自动选主物理网卡（r19：排除 TUN/虚拟网卡 + 物理评分）；也可显式
  // 指定网卡名（大小写不敏感）或 IPv4 地址覆盖——显式配置优先于自动算法。
  bindInterface: 'auto',
}

const ANNOUNCE_SCHEMA_VER = 1
// 载荷字段冻结表：多一个少一个都按坏包丢弃（字段冻结原则对广播载荷同样适用）
const ANNOUNCE_FIELDS = ['protoVer', 'deviceId', 'displayName', 'agentName', 'caps', 'pluginVer', 'pairPort', 'fp', 'ts']

const nowIso = () => new Date().toISOString()

export function createDiscovery(config = {}, bus, deps = {}) {
  const cfg = { ...DISCOVERY_DEFAULTS, ...(config ?? {}) }
  const log = deps.log ?? null
  const emit = (level, code, fields = {}) => {
    try { log?.event?.(level, code, fields) } catch { /* logging never breaks discovery */ }
  }
  // 抖动上限：周期 ±25%，防同批启动的设备齐步走（发现风暴防线，spec 风险表）
  const jitterRatio = 0.25

  let socket = null // rx socket（bind announcePort + membership）
  let announceTimer = null
  let sweepTimer = null
  let retryTimer = null
  let stopped = true
  let wantRunning = false
  let runId = 0
  let retryAttempt = 0
  const cache = new Map() // deviceId → { payload, ip, lastSeen(ms) }
  let iface = null
  const mkSocket = typeof deps.createSocket === 'function' ? deps.createSocket : createSocket
  const pickIface = typeof deps.pickLanInterface === 'function' ? deps.pickLanInterface : pickLanInterface
  const listIfaces = typeof deps.networkInterfaces === 'function' ? deps.networkInterfaces : undefined
  // r19：网卡解析入口——显式 bindInterface（网卡名/IPv4）优先，'auto'/解析失败回退自动算法。
  function resolveStartIface() {
    const requested = String(cfg.bindInterface ?? 'auto').trim()
    if (requested && requested.toLowerCase() !== 'auto') {
      const explicit = resolveLanInterface(requested, listIfaces ? { networkInterfaces: listIfaces } : {})
      if (explicit) return { ...explicit, explicit: true, excluded: [], candidates: [] }
      const note = `bindInterface '${requested}' not found on this host — falling back to auto detection`
      console.warn('[a2a-discovery] ' + note)
      emit('warn', 'discovery_iface_requested_missing', {
        ok: false, status: 'iface_requested_missing', requested,
        note,
      })
    }
    // auto 路径同样走可注入 networkInterfaces（单测可模拟 TUN 排首位）
    return pickIface({ networkInterfaces: listIfaces })
  }
  // 发现状态（P1-9）：发送失败不再只 warn 前 3 次后静默——计数/最近错误/最近成功
  // 时间暴露给 discoverySnapshot（UI 可诊断「发现不通」）。
  const status = {
    socketReady: false,
    running: false,
    interface: null,
    multicastInterfaceSet: false,
    multicastTTL: Number(cfg.multicastTTL) || 1,
    lastError: null,
    lastErrorAt: null,
    lastSendOkAt: null,
    sendFailures: 0,
    consecutiveFailures: 0,
    multicastConfigError: null,
  }

  /** 广播载荷由 identity() 回调现取（displayName/pairPort 运行期可变——改
   *  名联动 R10、pairPort 由数据面 OS 分配后就绪后再广播）。 */
  function buildAnnounce() {
    const id = (typeof cfg.identity === 'function') ? (cfg.identity() ?? {}) : {}
    return {
      protoVer: ANNOUNCE_SCHEMA_VER,
      deviceId: String(id.deviceId ?? '').slice(0, 64),
      displayName: String(id.displayName ?? '').slice(0, 40),
      agentName: String(id.agentName ?? '').slice(0, 40),
      caps: Array.isArray(id.caps) ? id.caps.map((c) => String(c).slice(0, 40)).slice(0, 16) : [],
      pluginVer: String(id.pluginVer ?? '').slice(0, 24),
      pairPort: Number(id.pairPort ?? 0) | 0,
      fp: String(id.fp ?? '').slice(0, 64),
      ts: nowIso(),
    }
  }

  let announceErrCount = 0
  let firstFailAt = 0

  function noteSendError(err) {
    const msg = err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140)
    status.sendFailures += 1
    status.consecutiveFailures += 1
    if (status.consecutiveFailures === 1) firstFailAt = Date.now()
    status.lastError = msg
    status.lastErrorAt = new Date().toISOString()
    // 结构化事件每次失败都记（持续计数，不再截断）；stdout 仅前 3 次防刷屏。
    emit('warn', 'discovery_announce_fail', {
      reason: msg, ok: false, status: 'send_failed',
      consecutiveFailures: status.consecutiveFailures, totalFailures: status.sendFailures,
      note: `announce send failed (consecutive=${status.consecutiveFailures} total=${status.sendFailures}): ${msg}`,
    })
    if (++announceErrCount <= 3) console.warn('[a2a-discovery] announce send failed:', msg)
  }

  function sendAnnounce() {
    // 审计 #8：只在 bind 配置完成（socketReady）后发送——防 stop→start 竞态下
    // 旧定时器在新 socket bind 前发包。
    const sock = socket
    if (!sock || stopped || !status.socketReady) return
    const payload = Buffer.from(JSON.stringify(buildAnnounce()))
    try {
      // 钉同一物理网卡发送（findings §Q3：不钉时 Windows 逐接口投递，双实例互相看不见）
      // 发送前 interface/TTL 已在 bind 回调中配置（setMulticastInterface/setMulticastTTL）。
      sock.send(payload, cfg.announcePort, cfg.announceGroup, (err) => {
        if (socket !== sock) return // stop→start 后的旧 socket 回调忽略
        if (err) { noteSendError(err); return }
        const prevFailures = status.consecutiveFailures
        const totalFailures = status.sendFailures
        status.lastSendOkAt = new Date().toISOString()
        status.consecutiveFailures = 0
        if (prevFailures > 0) {
          const durationMs = firstFailAt ? Date.now() - firstFailAt : null
          firstFailAt = 0
          emit('info', 'discovery_announce_recovered', {
            ok: true, status: 'recovered', reason: status.lastError,
            previousFailures: prevFailures, totalFailures, durationMs,
            note: `announce recovered after ${prevFailures} consecutive failure(s)`,
          })
        }
      })
    } catch (err) {
      noteSendError(err)
      const msg = err instanceof Error ? err.message.slice(0, 100) : String(err).slice(0, 100)
      console.warn('[a2a-discovery] announce threw:', msg)
    }
  }

  function badPacket(reason, rinfo = null) {
    emit('debug', 'discovery_bad_packet', { reason, ok: false, note: reason, ip: rinfo?.address ?? null })
  }

  function handlePacket(buf, rinfo) {
    let msg
    try { msg = JSON.parse(buf.toString('utf8')) } catch { badPacket('not-json', rinfo); return } // 非 JSON 帧丢弃
    if (!msg || typeof msg !== 'object') { badPacket('not-object', rinfo); return }
    // 字段冻结校验：已知字段一个不缺、无未知顶层字段（protoVer 只升不破）
    for (const f of ANNOUNCE_FIELDS) if (!(f in msg)) { badPacket(`missing-field:${f}`, rinfo); return }
    if (Object.keys(msg).some((k) => !ANNOUNCE_FIELDS.includes(k))) { badPacket('unknown-field', rinfo); return }
    if (Number(msg.protoVer) !== ANNOUNCE_SCHEMA_VER) { badPacket(`proto-unsupported:${msg.protoVer}`, rinfo); return }
    const deviceId = String(msg.deviceId ?? '')
    if (!deviceId || deviceId.length < 8) { badPacket('bad-deviceId', rinfo); return }
    const selfId = (typeof cfg.selfDeviceId === 'function') ? cfg.selfDeviceId() : cfg.selfDeviceId
    if (selfId && deviceId === selfId) return // 自发包回环（multicastLoopback）
    if (!Number.isInteger(Number(msg.pairPort)) || Number(msg.pairPort) < 0 || Number(msg.pairPort) > 65535) { badPacket('bad-pairPort', rinfo); return }
    const prev = cache.get(deviceId)
    const seenAt = Date.now()
    cache.set(deviceId, {
      payload: msg,
      ip: rinfo?.address ?? prev?.ip ?? null,
      lastSeen: seenAt,
    })
    const isNew = !prev
    emit(isNew ? 'info' : 'debug', 'discovery_peer_seen', {
      deviceId, peer: deviceId, displayName: String(msg.displayName ?? '').slice(0, 40),
      ip: rinfo?.address ?? prev?.ip ?? null, pairPort: Number(msg.pairPort) || 0,
      fp: String(msg.fp ?? ''), isNew, status: isNew ? 'new' : 'refresh', ok: true,
      note: `${isNew ? 'new' : 'refresh'} peer ${String(msg.displayName ?? '').slice(0, 24)} @ ${rinfo?.address ?? prev?.ip ?? '?'}`,
    })
    bus?.emit?.('peer-seen', { payload: msg, ip: rinfo?.address ?? null, changed: !prev })
  }

  function sweepExpired() {
    const now = Date.now()
    for (const [deviceId, entry] of cache) {
      if (now - entry.lastSeen <= cfg.peerTtlMs) continue
      cache.delete(deviceId)
      emit('info', 'discovery_peer_expired', {
        deviceId, peer: deviceId, displayName: String(entry.payload?.displayName ?? '').slice(0, 40),
        ip: entry.ip ?? null, ok: true, status: 'expired',
        note: `peer ${String(deviceId).slice(-6)} expired after ${now - entry.lastSeen}ms silence`,
      })
      bus?.emit?.('peer-expired', { deviceId })
    }
  }

  function clearTimers() {
    if (announceTimer) { clearTimeout(announceTimer); announceTimer = null }
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null }
  }

  function scheduleRetry(reason) {
    if (!wantRunning || retryTimer) return 0
    retryAttempt += 1
    const base = Math.max(250, Number(cfg.retryIntervalMs) || 2000)
    const wait = Math.min(30_000, base * Math.min(8, retryAttempt))
    status.lastError = reason
    status.lastErrorAt = new Date().toISOString()
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (!wantRunning) return
      start()
    }, wait)
    retryTimer.unref?.()
    return wait
  }

  function start() {
    if (!stopped) return
    wantRunning = true
    stopped = false
    const myRun = ++runId
    emit('info', 'discovery_start', {
      ok: true, status: 'starting', retryAttempt,
      note: `discovery start group=${cfg.announceGroup}:${cfg.announcePort} ttl=${cfg.multicastTTL} retryAttempt=${retryAttempt}`,
      announceGroup: cfg.announceGroup, announcePort: cfg.announcePort, multicastTTL: cfg.multicastTTL,
    })
    const picked = resolveStartIface()
    iface = picked
    // r19：全部候选被判定虚拟 → 回退旧行为（fallback=true）。不静默：warn 列出
    // 候选与排除原因，用户可据 bindInterface 显式指定可用网卡。
    if (picked?.fallback) {
      console.warn(`[a2a-discovery] only virtual/excluded interfaces found — falling back to ${picked.name} (${picked.ip})`)
      emit('warn', 'discovery_iface_only_virtual', {
        ok: false, status: 'iface_only_virtual',
        ifaceName: picked.name, ifaceIp: picked.ip,
        excluded: Array.isArray(picked.excluded) ? picked.excluded : [],
        note: `no physical NIC after TUN/virtual filtering — using ${picked.name} (${picked.ip}); set bindInterface to override; excluded=${JSON.stringify(picked.excluded ?? []).slice(0, 400)}`,
      })
    }
    if (!picked) {
      // 审计 #8：无可用网卡复位 stopped + 退避重试（旧实现 stopped=false 卡死无法重试）
      stopped = true
      status.socketReady = false
      status.running = false
      status.interface = null
      console.warn('[a2a-discovery] no usable physical NIC (findings §Q3 constraints) — discovery idle, will retry')
      const wait = scheduleRetry('no usable physical NIC')
      emit('warn', 'discovery_iface_missing', {
        ok: false, status: 'iface_missing', reason: 'no usable physical NIC',
        retryAttempt, retryInMs: wait,
        note: `no usable physical NIC — discovery idle, retry #${retryAttempt} in ${wait}ms`,
      })
      return
    }
    // 审计 #6：retryAttempt 只在 bind 成功后清零，bind 失败重试次数真实累积（退避升级）
    console.warn(`[a2a-discovery] binding LAN interface ${picked.name} (${picked.ip}) — group ${cfg.announceGroup}:${cfg.announcePort} ttl=${cfg.multicastTTL}`)
    // r19：discovery_iface_bind 携带完整选卡决策（排除清单/候选/显式配置），排障
    // 「互相看不见」时可直接对出两端各钉了哪张网卡、为何没选另一张。
    emit('info', 'discovery_iface_bind', {
      ok: true, status: 'binding', retryAttempt,
      ifaceName: picked.name, ifaceIp: picked.ip,
      explicit: picked.explicit === true,
      requested: picked.requested ?? null,
      excluded: Array.isArray(picked.excluded) ? picked.excluded : [],
      candidates: Array.isArray(picked.candidates) ? picked.candidates : [],
      note: `binding LAN interface ${picked.name} (${picked.ip}) — group ${cfg.announceGroup}:${cfg.announcePort} ttl=${cfg.multicastTTL}`,
    })
    status.interface = { name: picked.name, ip: picked.ip }
    status.multicastTTL = Number(cfg.multicastTTL) || 1
    status.multicastInterfaceSet = false
    status.multicastConfigError = null
    const sock = mkSocket({ type: 'udp4', reuseAddr: true })
    socket = sock
    let bindFailed = false
    sock.on('error', (err) => {
      const msg = err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140)
      status.lastError = msg
      status.lastErrorAt = new Date().toISOString()
      console.warn('[a2a-discovery] socket error:', msg)
      emit('warn', 'discovery_socket_error', {
        reason: msg, ok: false, status: 'socket_error', ifaceName: picked.name, ifaceIp: picked.ip,
        note: `discovery socket error: ${msg}`,
      })
      // 审计 #8：bind 失败（错误事件）也要触发退避，不能让 start 后无声卡死
      if (!bindFailed && socket === sock && !status.socketReady && !stopped && myRun === runId) {
        bindFailed = true
        clearTimers()
        try { sock.close() } catch { /* already closed */ }
        if (socket === sock) socket = null
        iface = null
        stopped = true
        status.socketReady = false
        status.running = false
        status.interface = null
        const wait = scheduleRetry('socket bind error: ' + msg)
        emit('warn', 'discovery_socket_error', {
          reason: msg, ok: false, status: 'bind_failed', retryAttempt, retryInMs: wait,
          note: `bind failed — discovery idle, retry #${retryAttempt} in ${wait}ms`,
        })
      }
    })
    sock.on('message', (buf, rinfo) => {
      if (socket !== sock) return
      try { handlePacket(buf, rinfo) } catch { /* single bad packet never kills the listener */ }
    })
    // 周期 + 随机抖动（setInterval 定周期、每跳重设延迟即可实现抖动）
    const scheduleNext = () => {
      if (stopped || runId !== myRun || socket !== sock) return
      const base = Math.max(250, Number(cfg.announceIntervalMs) || 5000)
      const jitter = Math.round(base * jitterRatio * (Math.random() * 2 - 1))
      if (announceTimer) clearTimeout(announceTimer)
      announceTimer = setTimeout(() => {
        if (stopped || runId !== myRun || socket !== sock) return
        sendAnnounce()
        scheduleNext()
      }, Math.max(120, base + jitter))
      announceTimer.unref?.()
    }
    sock.bind(cfg.announcePort, () => {
      // 审计 #8：回调捕获局部 sock/runId，stop→start 后旧回调直接作废（防双定时器/
      // 篡改新 socket）。
      if (stopped || runId !== myRun || socket !== sock) return
      // 审计 #6：bind 成功 = 运行态确立——清失败状态/计数并复位重试退避。
      retryAttempt = 0
      status.running = true
      status.lastError = null
      status.lastErrorAt = null
      status.sendFailures = 0
      status.consecutiveFailures = 0
      // P1-9：发送端必须先钉网卡 + 设 TTL，否则 Windows 组播按接口乱投/跨网卡
      // EHOSTUNREACH/ENETUNREACH（旧实现只设了接收 membership，发送端没有
      // setMulticastInterface/setMulticastTTL）。首包移到 bind 回调内配置完成后发。
      try { sock.setMulticastTTL(status.multicastTTL) } catch (err) {
        const detail = err instanceof Error ? err.message.slice(0, 100) : String(err).slice(0, 100)
        status.multicastConfigError = 'setMulticastTTL: ' + detail
        console.warn('[a2a-discovery] setMulticastTTL failed:', status.multicastConfigError)
        emit('warn', 'discovery_multicast_config_failed', {
          which: 'setMulticastTTL', reason: detail, ok: false, note: status.multicastConfigError,
        })
      }
      try {
        sock.setMulticastInterface(picked.ip)
        status.multicastInterfaceSet = true
      } catch (err) {
        const detail = err instanceof Error ? err.message.slice(0, 100) : String(err).slice(0, 100)
        status.multicastInterfaceSet = false
        status.multicastConfigError = 'setMulticastInterface: ' + detail
        console.warn('[a2a-discovery] setMulticastInterface failed:', status.multicastConfigError)
        emit('warn', 'discovery_multicast_config_failed', {
          which: 'setMulticastInterface', reason: detail, ok: false, note: status.multicastConfigError,
        })
      }
      let membershipErr = null
      try {
        sock.addMembership(cfg.announceGroup, picked.ip) // 钉同一网卡接收
        sock.setMulticastLoopback(true) // 同机双实例（start-a/start-b 关门验收）必需
      } catch (err) {
        membershipErr = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)
      }
      if (membershipErr) {
        // 审计 #13：membership 失败 = 发现半死状态（收不到组播但仍发 announce）。
        // 视为启动失败：复位运行态 + 暴露 multicastConfigError + 退避重试，
        // 不把 socketReady/running 置真。
        status.multicastConfigError = 'addMembership: ' + membershipErr
        status.lastError = membershipErr
        status.lastErrorAt = new Date().toISOString()
        status.socketReady = false
        status.running = false
        status.interface = null
        stopped = true
        clearTimers()
        try { sock.close() } catch { /* already closed */ }
        if (socket === sock) socket = null
        iface = null
        console.warn('[a2a-discovery] membership failed — discovery idle, will retry:', membershipErr)
        emit('warn', 'discovery_multicast_config_failed', {
          which: 'addMembership', reason: membershipErr, ok: false,
          note: `membership failed — discovery idle, will retry: ${membershipErr}`,
        })
        const wait = scheduleRetry('membership failed: ' + membershipErr)
        emit('warn', 'discovery_socket_error', {
          reason: membershipErr, ok: false, status: 'membership_failed', retryAttempt, retryInMs: wait,
          note: `discovery idle after membership failure, retry #${retryAttempt} in ${wait}ms`,
        })
        return
      }
      status.socketReady = true
      emit('info', 'discovery_bind_ok', {
        ok: true, status: 'listening', ifaceName: picked.name, ifaceIp: picked.ip,
        multicastInterfaceSet: status.multicastInterfaceSet, multicastTTL: status.multicastTTL,
        note: `bound ${picked.name} (${picked.ip}) group=${cfg.announceGroup}:${cfg.announcePort} ttl=${status.multicastTTL}`,
      })
      sendAnnounce() // 首包立即发（首包 ≤5s 验收线 d）
      scheduleNext()
    })
    if (sweepTimer) clearInterval(sweepTimer)
    sweepTimer = setInterval(sweepExpired, Math.max(500, Math.floor(cfg.peerTtlMs / 2)))
    sweepTimer.unref?.()
  }

  function stop() {
    // 幂等（契约 §0）；也负责清退避定时器与复位全部状态（审计 #8：旧 stop 不清
    // interface/multicastInterfaceSet/multicastConfigError）
    wantRunning = false
    const wasStopped = stopped
    stopped = true
    runId += 1
    clearTimers()
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
    const old = socket
    socket = null
    try { old?.close() } catch { /* already closed */ }
    cache.clear()
    iface = null
    retryAttempt = 0
    status.socketReady = false
    status.running = false
    status.interface = null
    status.multicastInterfaceSet = false
    status.multicastConfigError = null
    // 审计 #6：stop 同时复位失败/成功状态，避免重启前读数残留。
    status.lastError = null
    status.lastErrorAt = null
    status.lastSendOkAt = null
    status.sendFailures = 0
    status.consecutiveFailures = 0
    announceErrCount = 0
    firstFailAt = 0
    if (wasStopped) return
    emit('info', 'discovery_stop', { ok: true, status: 'stopped', note: 'discovery stopped' })
  }

  /** 缓存内全部未过期设备的快照（含来源 IP 供数据面路由）。 */
  function listPeers() {
    sweepExpired()
    return [...cache.entries()].map(([deviceId, e]) => ({
      deviceId,
      ...e.payload,
      ip: e.ip,
      lastSeen: new Date(e.lastSeen).toISOString(),
      seenMsAgo: Date.now() - e.lastSeen,
    }))
  }

  function getPeer(deviceId) {
    sweepExpired()
    const e = cache.get(String(deviceId ?? ''))
    if (!e) return null
    return { deviceId, ...e.payload, ip: e.ip, lastSeen: new Date(e.lastSeen).toISOString(), seenMsAgo: Date.now() - e.lastSeen }
  }

  return { start, stop, listPeers, getPeer, lanInterface: () => iface, getStatus: () => ({ ...status, retryAttempt, interface: status.interface ? { ...status.interface } : null }), _sendAnnounce: sendAnnounce }
}
