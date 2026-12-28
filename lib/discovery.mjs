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
import { pickLanInterface } from './netif.mjs'

export const DISCOVERY_DEFAULTS = {
  announceGroup: '224.100.10.10',
  announcePort: 50311,
  multicastTTL: 1,
  announceIntervalMs: 5000,
  peerTtlMs: 15_000, // 缺省 = 3×announceInterval
  bindInterface: 'auto', // 'auto' = 钉主物理网卡（唯一受支持值；禁 loopback/虚拟网卡）
}

const ANNOUNCE_SCHEMA_VER = 1
// 载荷字段冻结表：多一个少一个都按坏包丢弃（字段冻结原则对广播载荷同样适用）
const ANNOUNCE_FIELDS = ['protoVer', 'deviceId', 'displayName', 'agentName', 'caps', 'pluginVer', 'pairPort', 'fp', 'ts']

const nowIso = () => new Date().toISOString()

export function createDiscovery(config = {}, bus) {
  const cfg = { ...DISCOVERY_DEFAULTS, ...(config ?? {}) }
  // 抖动上限：周期 ±25%，防同批启动的设备齐步走（发现风暴防线，spec 风险表）
  const jitterRatio = 0.25

  let socket = null // rx socket（bind announcePort + membership）
  let announceTimer = null
  let sweepTimer = null
  let stopped = true
  const cache = new Map() // deviceId → { payload, ip, lastSeen(ms) }
  let iface = null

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

  function sendAnnounce() {
    if (!socket || stopped) return
    const payload = Buffer.from(JSON.stringify(buildAnnounce()))
    try {
      // 钉同一物理网卡发送（findings §Q3：不钉时 Windows 逐接口投递，双实例互相看不见）
      socket.send(payload, cfg.announcePort, cfg.announceGroup, (err) => {
        if (err && ++announceErrCount <= 3) {
          console.warn('[a2a-discovery] announce send failed:', err.message)
        }
      })
    } catch (err) {
      console.warn('[a2a-discovery] announce threw:', err instanceof Error ? err.message.slice(0, 100) : String(err).slice(0, 100))
    }
  }

  function handlePacket(buf, rinfo) {
    let msg
    try { msg = JSON.parse(buf.toString('utf8')) } catch { return } // 非 JSON 帧丢弃
    if (!msg || typeof msg !== 'object') return
    // 字段冻结校验：已知字段一个不缺、无未知顶层字段（protoVer 只升不破）
    for (const f of ANNOUNCE_FIELDS) if (!(f in msg)) return
    if (Object.keys(msg).some((k) => !ANNOUNCE_FIELDS.includes(k))) return
    if (Number(msg.protoVer) !== ANNOUNCE_SCHEMA_VER) return
    const deviceId = String(msg.deviceId ?? '')
    if (!deviceId || deviceId.length < 8) return
    const selfId = (typeof cfg.selfDeviceId === 'function') ? cfg.selfDeviceId() : cfg.selfDeviceId
    if (selfId && deviceId === selfId) return // 自发包回环（multicastLoopback）
    if (!Number.isInteger(Number(msg.pairPort)) || Number(msg.pairPort) < 0 || Number(msg.pairPort) > 65535) return
    const prev = cache.get(deviceId)
    cache.set(deviceId, {
      payload: msg,
      ip: rinfo?.address ?? prev?.ip ?? null,
      lastSeen: Date.now(),
    })
    bus?.emit?.('peer-seen', { payload: msg, ip: rinfo?.address ?? null, changed: !prev })
  }

  function sweepExpired() {
    const now = Date.now()
    for (const [deviceId, entry] of cache) {
      if (now - entry.lastSeen <= cfg.peerTtlMs) continue
      cache.delete(deviceId)
      bus?.emit?.('peer-expired', { deviceId })
    }
  }

  function start() {
    if (!stopped) return
    stopped = false
    iface = pickLanInterface()
    if (!iface) {
      console.warn('[a2a-discovery] no usable physical NIC (findings §Q3 constraints) — discovery stays idle')
      return
    }
    console.warn(`[a2a-discovery] binding LAN interface ${iface.name} (${iface.ip}) — group ${cfg.announceGroup}:${cfg.announcePort} ttl=${cfg.multicastTTL}`)
    socket = createSocket({ type: 'udp4', reuseAddr: true })
    socket.on('error', (err) => {
      console.warn('[a2a-discovery] socket error:', err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120))
    })
    socket.on('message', (buf, rinfo) => {
      try { handlePacket(buf, rinfo) } catch { /* single bad packet never kills the listener */ }
    })
    socket.bind(cfg.announcePort, () => {
      try {
        socket.addMembership(cfg.announceGroup, iface.ip) // 钉同一网卡接收
        socket.setMulticastLoopback(true) // 同机双实例（start-a/start-b 关门验收）必需
      } catch (err) {
        console.warn('[a2a-discovery] membership failed:', err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120))
      }
    })
    // 周期 + 随机抖动（setInterval 定周期、每跳重设延迟即可实现抖动）
    const scheduleNext = () => {
      if (stopped) return
      const base = Math.max(250, Number(cfg.announceIntervalMs) || 5000)
      const jitter = Math.round(base * jitterRatio * (Math.random() * 2 - 1))
      announceTimer = setTimeout(() => { sendAnnounce(); scheduleNext() }, Math.max(120, base + jitter))
      announceTimer.unref?.()
    }
    sendAnnounce() // 首包立即发（首包 ≤5s 验收线 d）
    scheduleNext()
    sweepTimer = setInterval(sweepExpired, Math.max(500, Math.floor(cfg.peerTtlMs / 2)))
    sweepTimer.unref?.()
  }

  function stop() {
    if (stopped) return // 幂等（契约 §0）
    stopped = true
    if (announceTimer) { clearTimeout(announceTimer); announceTimer = null }
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null }
    try { socket?.close() } catch { /* already closed */ }
    socket = null
    cache.clear()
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

  return { start, stop, listPeers, getPeer, lanInterface: () => iface }
}
