// ── edge-services —— P3 四模块编排层（contracts-p3：模块只经契约接口互调）──
// 组合 discovery / pairing / dataplane / capability + bus，并把它们接进插件
// 的既有本地数据层（inbox/outbox/contacts/approvals）：
//   - 出站：outbox 待转发队列 → sendEnvelope（数据面投递，清 outbox + sent
//     标记 delivered——H1 转真）
//   - 入站：envelope-in → 本地 inbox 信封文件（既有审批闸 + poller nudge
//     通道原样接管——鉴权单收口在 approval-engine，不在此散布第二处判断）
//   - pairing 仪式：pair_request/verify/decide/response 全链 + 审批卡
//   - 信号：peerSignal / peerActivity / 联系人在线状态从发现缓存取真值
//     （H2 / H4 转真）
// io（宿主回调集）是唯一允许触碰插件数据层的通道——编排层自己不 import
// lib/index.js（避免环依赖；单测用内存 io）。

import { createBus } from './bus.mjs'
import { createDiscovery } from './discovery.mjs'
import { createPairing } from './pairing.mjs'
import { createDataplane } from './dataplane.mjs'
import { createCapability } from './capability.mjs'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const nowIso = () => new Date().toISOString()

export function createEdgeServices(cfg = {}, io = {}) {
  const bus = createBus()
  const c = cfg.p3 ?? {}
  const dataDir = String(cfg.dataDir ?? join(io.home?.() ?? '.', '.dsh'))

  // ── 模块构建（契约 §0 工厂形态 createX(config, bus, deps)）────────────────
  const pairing = createPairing({
    keysFile: join(dataDir, 'a2a-device-keys.json'),
    pairingFile: join(dataDir, 'a2a-pairing.json'),
    displayName: () => io.displayName?.() ?? null,
    selfName: cfg.selfName ?? null,
    caps: () => capability.listSkills().map((s) => s.id).slice(0, 16),
  }, bus, {
    ensureDeviceId: () => io.selfDeviceId?.() ?? null,
    discoveryFp: (deviceId) => discovery.getPeer(deviceId)?.fp ?? null,
  })

  const capability = createCapability({
    agentDescription: c.agentDescription,
    skills: Array.isArray(c.skills) ? c.skills : [
      { id: 'inbox-collab', name: '协作收件箱', description: '接收并处理同网段已配对智能体的协作请求（审批闸后自动执行）', tags: ['collab', 'inbox'] },
    ],
    version: cfg.pluginVer ?? '0.0.0',
    displayName: () => io.displayName?.() ?? '对外智能体',
    provider: c.provider ?? null,
  }, bus, {
    pairPort: () => dataplane.getPairPort() ?? 0,
  })

  const dataplane = createDataplane({
    pairPort: Number(c.pairPort ?? 0) || 0,
    protoVer: String(c.protoVer ?? '1.0'),
    maxFileBytes: Number(c.maxFileBytes ?? 0) || 268_435_456,
    agentCardPath: String(c.agentCardPath ?? '/.well-known/agent-card.json'),
    filesRoot: join(dataDir, 'a2a-files'),
  }, bus, {
    agentCard: () => capability.agentCard(),
    resolveCredential: () => {
      const table = {}
      for (const contact of pairing.listContacts()) {
        if (contact.trust !== 'authorized') continue
        const cred = pairing.credentialFor(contact.contactId)
        if (cred) table[cred] = contact.contactId
      }
      return table
    },
    peerRoute: (contactId) => {
      const p = discovery.getPeer(contactId)
      if (!p?.ip || !Number(p?.pairPort)) return null
      return { ip: p.ip, port: Number(p.pairPort) }
    },
  })

  const discovery = createDiscovery({
    announceGroup: String(c.announceGroup ?? '224.100.10.10'),
    announcePort: Number(c.announcePort ?? 50311),
    multicastTTL: Number(c.multicastTTL ?? 1),
    announceIntervalMs: Number(c.announceIntervalMs ?? 5000),
    peerTtlMs: Number(c.peerTtlMs ?? 15_000),
    selfDeviceId: () => io.selfDeviceId?.() ?? null,
    identity: () => ({
      deviceId: io.selfDeviceId?.() ?? pairing.identity().deviceId,
      displayName: io.displayName?.() ?? pairing.identity().deviceId.slice(-6),
      agentName: cfg.selfName ?? '',
      caps: capability.listSkills().map((s) => s.id).slice(0, 16),
      pluginVer: cfg.pluginVer ?? '0.0.0',
      pairPort: dataplane.getPairPort() ?? 0,
      fp: pairing.identity().fp,
    }),
  }, bus)

  // ── pairing 仪式接线（承载 = dataplane pair 端点，契约 §2 注）──────────────
  const PAIR_PATH = { pair_request: '/a2a/pair/request', pair_response: '/a2a/pair/response' }
  bus.on('pair-out', async ({ peer, request }) => {
    try {
      const route = discovery.getPeer(peer?.deviceId)
      if (!route?.ip || !Number(route?.pairPort)) {
        console.warn(`[a2a-edge] pair-out dropped: peer ${String(peer?.deviceId ?? '').slice(-6)} not in discovery cache (no route)`)
        return
      }
      const path = PAIR_PATH[request?.type]
      if (!path) return
      const r = await dataplane.postToPeer(peer.deviceId, path, request, { credential: null })
      if (!r.ok) console.warn(`[a2a-edge] pair-out ${request?.type} → ${String(peer?.deviceId).slice(-6)} failed: ${r.reason}`)
    } catch (err) {
      console.warn('[a2a-edge] pair-out threw:', err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120))
    }
  })
  bus.on('pair-http-in', ({ path, body }) => {
    try {
      if (path === '/a2a/pair/request') pairing.verifyPairRequest(body)
      else if (path === '/a2a/pair/response') pairing.handlePairResponse(body)
    } catch (err) {
      console.warn('[a2a-edge] pair handling threw:', err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120))
    }
  })
  bus.on('pair-request-in', ({ request }) => {
    // 契约 §2：验签通过必须经 approval-engine 出 pairing 卡——信任升级只在
    // 人类 decide() 之后发生。
    try {
      io.createPairingCard?.({
        requestId: request.requestId,
        deviceId: request.deviceId,
        displayName: request.displayName,
        fp: request.fp,
        purpose: request.purpose,
        caps: request.caps ?? [],
      })
    } catch (err) {
      console.warn('[a2a-edge] pairing card creation failed:', err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120))
    }
  })
  bus.on('pair-decided', ({ contactId, request }) => {
    try { io.seedContact?.(contactId, request?.displayName ?? null) } catch { /* best-effort */ }
  })
  bus.on('pair-confirmed', ({ contactId, displayName }) => {
    try { io.seedContact?.(contactId, displayName ?? null) } catch { /* best-effort */ }
  })
  // 联系人 displayName 跟随（2026-12-29 用户实测：旧配对快照名 Atlas-B 不随对端
  // 改名更新）：发现公告携带 peer 当前 displayName——簿内已有该设备且名字变化 →
  // 仅更新显示名（TOFU 指纹/设备身份不动，信任不变）。
  bus.on('peer-seen', ({ payload }) => {
    try {
      const id = payload?.deviceId
      const dn = String(payload?.displayName ?? '').trim()
      if (!id || !dn) return
      const prev = io.contactsBook?.()[String(id)]
      if (prev && typeof prev === 'object' && prev.displayName !== dn) {
        io.seedContact?.(String(id), dn)
        console.warn(`[a2a-edge] contact displayName followed: ${String(id).slice(-6)} "${String(prev.displayName ?? '')}" → "${dn.slice(0, 40)}"`)
      }
    } catch { /* best-effort */ }
  })

  // ── 入站信封 → 本地 inbox（既有审批闸 + poller 原样接管）──────────────────
  const seenInboundIds = new Map() // messageId → ts（重放防线残余：id 去重）
  bus.on('envelope-in', ({ contactId, message }) => {
    try { handleEnvelopeIn(contactId, message) } catch (err) {
      console.warn('[a2a-edge] inbound envelope handling failed:', err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160))
    }
  })

  function collectEnvelopeIds(dirs) {
    const ids = new Set(seenInboundIds.keys())
    for (const dir of dirs) {
      let names = []
      try { names = readdirSync(dir) } catch { continue }
      for (const n of names) {
        if (!String(n).endsWith('.json') || String(n).startsWith('.')) continue
        const m = io.readEnvelope?.(dir, n) ?? null
        if (m?.id) ids.add(String(m.id))
      }
    }
    return ids
  }

  /** A2A Message → 本地信封文件（inbox）。身份字段=DeviceId 系（修订
   *  R20261228-1）。正文=A2A text parts 串联；thread/subject 等语义字段经
   *  metadata.a2a 携带（传输映射，不改 A2A Message schema 本体）。 */
  function handleEnvelopeIn(contactId, message) {
    const meta = (message?.metadata?.a2a && typeof message.metadata.a2a === 'object') ? message.metadata.a2a : {}
    const text = (Array.isArray(message.parts) ? message.parts : [])
      .filter((p) => p && typeof p.text === 'string')
      .map((p) => p.text).join('\n')
    const id = String(message.messageId ?? '').slice(0, 64) || `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    if (seenInboundIds.has(id)) { console.warn(`[a2a-edge] inbound ${id} deduped (already seen this session)`); return }
    const dirs = io.envelopeDirs?.() ?? []
    if (collectEnvelopeIds(dirs).has(id)) { seenInboundIds.set(id, Date.now()); return }
    seenInboundIds.set(id, Date.now())
    if (seenInboundIds.size > 500) { const first = seenInboundIds.keys().next().value; seenInboundIds.delete(first) }
    const envelope = {
      id,
      threadId: (typeof meta.threadId === 'string' && meta.threadId) ? meta.threadId : (typeof message.contextId === 'string' && message.contextId ? message.contextId : id),
      from: String(meta.from ?? contactId).slice(0, 40),
      fromDeviceId: String(contactId),
      to: String(meta.to ?? io.displayName?.() ?? '').slice(0, 40),
      toDeviceId: String(io.selfDeviceId?.() ?? ''),
      subject: String(meta.subject ?? '').slice(0, 200),
      body: text,
      role: message.role === 'user' ? 'user' : 'agent',
      replyTo: null,
      attachments: Array.isArray(meta.attachments) ? meta.attachments : [],
      // M3（fresh 复审）：显式 false 原样保留——映射成 undefined 会让对端
      // 「明确声明需要回执」的信封落回正文正则兼容路径（legacyHit 回潮）。
      noReply: meta.noReply === true ? true : (meta.noReply === false ? false : undefined),
      ts: nowIso(),
    }
    io.writeInboundEnvelope?.(envelope)
    io.onInboundActivity?.(String(contactId), envelope)
    io.log?.event?.('info', 'delivered', { envelopeId: String(id), threadId: String(envelope.threadId ?? ''), peer: String(contactId), note: 'intake written, queued for the gate' })
    console.warn(`[a2a-edge] inbound envelope ${id} from ${String(contactId).slice(-6)} (thread ${String(envelope.threadId).slice(0, 16)}) — queued for the approval gate`)
  }

  // ── 出站：outbox → 数据面投递（H1 转真）──────────────────────────────────
  let flushBusy = false
  const flushWarnedIds = new Set()
  const flushAgainPeers = new Set() // flush 进行中到达的定向 kick：完成后补跑
  // onlyPeer：定向 flush（事件驱动补齐，2026-12-29 队列流畅性单）——peer announce
  // 刷新发现缓存（上线/重启，pair-port 可能变化）时立即触发该 peer 的投递，
  // 不等 flush 定时器兜底（修前卡顿窗口=flush 间隔，用户看到「在线却排队中」）。
  async function flushOutbox(opts = {}) {
    const onlyPeer = opts?.onlyPeer ? String(opts.onlyPeer) : null
    if (flushBusy) {
      if (onlyPeer) flushAgainPeers.add(onlyPeer) // 让位进行中的 flush，完成后补跑
      return { ok: true, sent: 0, pending: 0 }
    }
    flushBusy = true
    const sent = []
    try {
      const names = io.listOutbox?.() ?? []
      for (const { name, envelope } of names) {
        const toId = String(envelope?.toDeviceId ?? '')
        if (onlyPeer && toId !== onlyPeer) continue // 定向：只投该 peer
        const trust = pairing.getTrust(toId)
        if (trust !== 'authorized') continue // 未配对/未授权：留队（诚实不投递）
        const credential = pairing.credentialFor(toId)
        if (!credential) continue
        const msg = a2aMessageFromEnvelope(envelope)
        const r = await dataplane.sendEnvelope(toId, msg, credential)
        if (r.ok) {
          io.log?.event?.('info', 'dispatched', { envelopeId: String(envelope.id), threadId: String(envelope.threadId ?? ''), peer: toId, note: 'outbox flushed to data plane' })
          io.log?.event?.('info', 'peer_ack', { envelopeId: String(envelope.id), threadId: String(envelope.threadId ?? ''), peer: toId, note: 'peer HTTP 200 accepted' })
          sent.push({ id: envelope.id, toDeviceId: toId })
          io.onDelivered?.(envelope, name) // 清 outbox + sent 标记 delivered
          flushWarnedIds.delete(envelope.id)
        } else if (!flushWarnedIds.has(envelope.id)) {
          flushWarnedIds.add(envelope.id)
          io.log?.event?.('debug', 'dispatch_deferred', { envelopeId: String(envelope.id), threadId: String(envelope.threadId ?? ''), peer: toId, note: String(r.reason ?? '').slice(0, 120) })
          console.warn(`[a2a-edge] outbox ${envelope.id} delivery deferred: ${r.reason}`)
        }
      }
      return { ok: true, sent: sent.length, pending: (io.listOutbox?.() ?? []).length, sentIds: sent }
    } finally {
      flushBusy = false
      if (flushAgainPeers.size) {
        const next = [...flushAgainPeers]
        flushAgainPeers.clear()
        setTimeout(() => { for (const p of next) flushOutbox({ onlyPeer: p }).catch(() => {}) }, 200).unref?.()
      }
    }
  }

  // ── 事件驱动 flush（队列流畅性单 2026-12-29）────────────────────────────
  // 对端 announce 到达（上线/重启/改名/换端口）→ 立即定向 flush 该 peer 的
  // 积压信件。效果承诺：对端上线后 ≤announce 间隔（5s）+网络 RTT 内送达，
  // 不再等 flush 定时器。防抖：同 peer 500ms 内合并（announce 每 5s 一拍，
  // 恒在线 peer 的重复 kick 是空转 no-op，listOutbox 为空即返回）。
  const flushKickAt = new Map() // peerDeviceId → 上次 kick 时刻(ms)
  function kickFlushFor(peerDeviceId) {
    const id = String(peerDeviceId ?? '')
    if (!id) return
    const now = Date.now()
    if (now - (flushKickAt.get(id) ?? 0) < 500) return
    flushKickAt.set(id, now)
    setTimeout(() => { flushOutbox({ onlyPeer: id }).catch(() => {}) }, 150).unref?.()
  }
  bus.on('peer-seen', ({ payload }) => {
    try { kickFlushFor(payload?.deviceId) } catch { /* best-effort：定时器兜底 */ }
  })

  /** 本地信封 → A2A Message v1.0（findings §Q13 schema；语义字段走 metadata）。 */
  function a2aMessageFromEnvelope(env) {
    return {
      role: env?.role === 'user' ? 'user' : 'agent',
      parts: [{ text: String(env?.body ?? '') }],
      messageId: String(env?.id ?? `m-${Date.now().toString(36)}`),
      ...(env?.threadId ? { contextId: String(env.threadId) } : {}),
      metadata: {
        a2a: {
          threadId: env?.threadId ?? null,
          subject: env?.subject ?? '',
          from: env?.from ?? null,
          fromDeviceId: env?.fromDeviceId ?? null,
          to: env?.to ?? null,
          toDeviceId: env?.toDeviceId ?? null,
          role: env?.role ?? 'agent',
          noReply: env?.noReply === true,
          kind: 'envelope',
        },
      },
    }
  }

  // ── 信号面（H2/H4 转真：真值来源=发现缓存 + 联系人簿时间戳）───────────────
  /** peerSignal 三态收窄为真值：online = 发现缓存新鲜在场。 */
  function peerSignalOf(peerDeviceId) {
    const id = String(peerDeviceId ?? '')
    if (!id || !pairing.getContact(id)) return { busy: false, unknown: true } // 非联系人：维持旧语义
    return { busy: false, unknown: false, online: Boolean(discovery.getPeer(id)) }
  }

  function peerActivityOf(contactDeviceId) {
    const id = String(contactDeviceId ?? '')
    const online = Boolean(discovery.getPeer(id))
    const last = io.lastActivityOf?.(id) ?? null
    return { status: online ? 'idle' : 'offline', lastActivity: last, busy: false, recent: [] }
  }

  function directoryStatusOf(deviceId) {
    if (!pairing.getContact(String(deviceId ?? ''))) return 'LOCAL'
    return discovery.getPeer(String(deviceId)) ? 'ONLINE' : 'OFFLINE'
  }

  function deliveryStatusOf(contactDeviceId, ids) {
    const wanted = (Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string' && x).slice(0, 50)
    const marks = io.deliveredMarks?.() ?? {} // messageId → iso（sent 副本 delivered 标记）
    return { statuses: wanted.map((id) => ({ id, delivered: Boolean(marks[id]), read: false })) }
  }

  // ── UI 面 ────────────────────────────────────────────────────────────────
  function discoverySnapshot() {
    const me = pairing.identity()
    const peers = discovery.listPeers().map((p) => ({
      deviceId: p.deviceId,
      displayName: p.displayName ?? null,
      agentName: p.agentName ?? null,
      caps: Array.isArray(p.caps) ? p.caps : [],
      pluginVer: p.pluginVer ?? null,
      pairPort: p.pairPort ?? null,
      fp: p.fp ?? null,
      ip: p.ip ?? null,
      lastSeen: p.lastSeen ?? null,
      seenMsAgo: p.seenMsAgo ?? null,
      trust: pairing.getTrust(p.deviceId),
      paired: ['paired', 'authorized'].includes(pairing.getTrust(p.deviceId)),
    }))
    return {
      self: { deviceId: me.deviceId, displayName: io.displayName?.() ?? me.deviceId, fp: me.fp },
      group: String(c.announceGroup ?? '224.100.10.10'),
      port: Number(c.announcePort ?? 50311),
      interface: discovery.lanInterface(),
      peers,
    }
  }

  function pairInitiate(deviceId, purpose = 'agent collaboration on this LAN') {
    const route = discovery.getPeer(String(deviceId ?? ''))
    if (!route) return { ok: false, reason: '对端不在发现缓存（不可达或已过期）——等下一次 announce 再试' }
    return pairing.initiate(String(deviceId), purpose)
  }

  /** 审批卡决策路由（type==='pairing' 的卡走这里；envelope 卡不经过本方法）。 */
  function pairingDecision(record, decision) {
    if (record?.type !== 'pairing') return { ok: false, reason: 'not a pairing card' }
    if (decision === 'approved') return pairing.decide(record.pairing?.requestId, true)
    if (decision === 'rejected') return pairing.decide(record.pairing?.requestId, false)
    if (decision === 'revoked') return pairing.revoke(record.fromDeviceId)
    return { ok: false, reason: `unsupported decision '${String(decision)}'` }
  }

  // ── 生命周期（契约 §0：start/stop 幂等）──────────────────────────────────
  let flushTimer = null
  let started = false
  async function start() {
    if (started) return
    started = true
    await dataplane.start() // pair-port-ready → discovery announce 带真端口
    pairing.start()
    discovery.start()
    const interval = Math.max(1000, Number(c.flushIntervalMs ?? 3000))
    flushTimer = setInterval(() => { flushOutbox().catch(() => {}) }, interval)
    flushTimer.unref?.()
    console.warn(`[a2a-edge] edge services started (pairPort=${dataplane.getPairPort()}, group=${c.announceGroup ?? '224.100.10.10'}:${c.announcePort ?? 50311})`)
  }

  function stop() {
    if (!started) return
    started = false
    if (flushTimer) { clearInterval(flushTimer); flushTimer = null }
    discovery.stop()
    dataplane.stop()
    pairing.stop()
    console.warn('[a2a-edge] edge services stopped')
  }

  return {
    bus, pairing, dataplane, discovery, capability,
    start, stop, flushOutbox, handleEnvelopeIn, a2aMessageFromEnvelope,
    peerSignalOf, peerActivityOf, directoryStatusOf, deliveryStatusOf,
    discoverySnapshot, pairInitiate, pairingDecision,
    get started() { return started },
    pairPort: () => dataplane.getPairPort(),
  }
}
