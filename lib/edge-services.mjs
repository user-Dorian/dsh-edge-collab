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
import { resolveExceptionFlags, sanitizeAttachments } from './approval-engine.mjs'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { resolveConfiguredPath, resolveDshRoot } from './home-paths.mjs'

const nowIso = () => new Date().toISOString()

// These IDs belong to different namespaces: senderProfileId identifies the
// remote sender; targetProfileId alone selects a profile on the receiving host.
// Reject malformed explicit routing rather than silently delivering to default.
function optionalProfileRoute(value, field) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(value)) throw new Error(`invalid ${field}`)
  return { [field]: value }
}

export function createEdgeServices(cfg = {}, io = {}) {
  const log = cfg.log ?? io.log ?? null
  const bus = createBus(log)
  const c = cfg.p3 ?? {}
  // 显式 dataDir 判定与 index 同口径（''/空白/非字符串 = 未配置）；缺省根
  // 走共享 resolver（$DSH_HOME 或 ~/.dsh，~ 展开/绝对化/去尾斜杠），io.home
  // 仅作可控 home 入口（缺省回落 USERPROFILE/HOME/os.homedir）。
  const dataDir = resolveConfiguredPath(cfg.dataDir, { home: io.home })
    ?? resolveDshRoot({ home: io.home })
  // outbox 上限/过期（#8 离线重试日志风暴与无界积压）：可配，默认 24h / 500 封。
  const outboxTtlMs = (() => {
    const v = Number(cfg.outboxTtlMs ?? c.outboxTtlMs)
    return Number.isFinite(v) && v >= 0 ? v : 24 * 60 * 60 * 1000
  })()
  const outboxMaxCount = (() => {
    const v = Number(cfg.outboxMaxCount ?? c.outboxMaxCount)
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 500
  })()
  // 统一结构化日志出口（index 注入 cfg.log / io.log；模块经此复用同一 logger）。
  const emit = (level, code, fields = {}) => {
    try { log?.event?.(level, code, fields) } catch { /* logging never breaks business flow */ }
  }
  // 例外旗唯一 resolver（审计 #4/#13）：与 index / approval-engine 共用同一口径
  // （显式数组原样生效含 []，白名单校验）。入站/出站 metadata 透传同一清单。
  const exceptionFlags = resolveExceptionFlags(c.exceptionFlags)

  // ── 模块构建（契约 §0 工厂形态 createX(config, bus, deps)）────────────────
  let pairing = null
  pairing = createPairing({
    keysFile: join(dataDir, 'a2a-device-keys.json'),
    pairingFile: join(dataDir, 'a2a-pairing.json'),
    displayName: () => io.displayName?.() ?? null,
    selfName: cfg.selfName ?? null,
    caps: () => capability.listSkills().map((s) => s.id).slice(0, 16),
  }, bus, {
    ensureDeviceId: () => io.selfDeviceId?.() ?? null,
    discoveryFp: (deviceId) => discovery.getPeer(deviceId)?.fp ?? null,
    log,
  })

  const capability = createCapability({
    agentDescription: c.agentDescription,
    skills: Array.isArray(c.skills) ? c.skills : [
      { id: 'inbox-collab', name: '协作收件箱', description: '接收并处理同网段已配对智能体的协作请求（审批闸后自动执行）', tags: ['collab', 'inbox'] },
    ],
    version: cfg.pluginVer ?? '0.0.0',
    displayName: () => io.displayName?.() ?? '对外智能体',
    provider: c.provider ?? null,
    diagnostics: typeof c.diagnostics === 'function' ? c.diagnostics : null,
  }, bus, {
    pairPort: () => dataplane.getPairPort() ?? 0,
    // r19：announced URL 与 discovery 钉同一网卡（discovery 未启动时回落本地算法）。
    lanInterface: () => discovery.lanInterface(),
  })

  let dataplane = null
  dataplane = createDataplane({
    pairPort: Number(c.pairPort ?? 0) || 0,
    protoVer: String(c.protoVer ?? '1.0'),
    maxFileBytes: Number(c.maxFileBytes ?? 0) || 268_435_456,
    agentCardPath: String(c.agentCardPath ?? '/.well-known/agent-card.json'),
    filesRoot: join(dataDir, 'a2a-files'),
  }, bus, {
    agentCard: () => capability.agentCard(),
    // 审计 #7：pair 端点返回真实 handler 结果/HTTP 状态（上游验签/处理失败 =
    // 4xx，发送侧重试策略据此区分网络错误 vs 确定性拒绝）。
    handlePairIn: ({ path, body }) => {
      if (!pairing) return { ok: false, reason: 'pairing service unavailable' }
      if (path === '/a2a/pair/request') return pairing.verifyPairRequest(body)
      if (path === '/a2a/pair/response') return pairing.handlePairResponse(body)
      return { ok: false, reason: 'unknown pair path' }
    },
    // 审计 #11：入站信封摄取经显式回调回传真实结果——写盘失败必须 5xx，
    // 发送侧才不清 outbox/不标 delivered。
    handleMessageIn: ({ contactId, message, ip }) => {
      try {
        handleEnvelopeIn(contactId, message, { ip })
        return { ok: true }
      } catch (err) {
        return { ok: false, status: 503, reason: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160) }
      }
    },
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
    log,
  })

  // announce 载荷构建（阶段 A 收尾：单端口多身份，runtime-coexistence §5 M3 注）——
  // announceGate()===false → 该轮 announce 静默（displayName/pairPort/caps 清零，
  // 对端路由自然失效）；gate 缺省/true 恒广播。设备密钥面（pairing.identity）不受影响。
  const announceIdentity = () => {
    const gated = (typeof io.announceGate === 'function') ? io.announceGate() === false : false
    return {
      deviceId: io.selfDeviceId?.() ?? pairing.identity().deviceId,
      displayName: gated ? '' : (io.displayName?.() ?? pairing.identity().deviceId.slice(-6)),
      agentName: cfg.selfName ?? '',
      caps: gated ? [] : capability.listSkills().map((s) => s.id).slice(0, 16),
      pluginVer: cfg.pluginVer ?? '0.0.0',
      pairPort: gated ? 0 : (dataplane.getPairPort() ?? 0),
      fp: pairing.identity().fp,
    }
  }
  const discovery = createDiscovery({
    announceGroup: String(c.announceGroup ?? '224.100.10.10'),
    announcePort: Number(c.announcePort ?? 50311),
    multicastTTL: Number(c.multicastTTL ?? 1),
    announceIntervalMs: Number(c.announceIntervalMs ?? 5000),
    peerTtlMs: Number(c.peerTtlMs ?? 15000),
    bindInterface: String(c.bindInterface ?? 'auto'), // r19：显式网卡名/IPv4 覆盖优先于自动选卡
    selfDeviceId: () => io.selfDeviceId?.() ?? null,
    // 阶段 A 收尾（单端口多身份，runtime-coexistence §5 M3 注）：announceGate()===false
    // → 该轮 announce 静默（displayName/pairPort 清零，对端路由自然失效）；gate 缺省恒广播。
    identity: announceIdentity,
  }, bus, { log })

  // ── pairing 仪式接线（承载 = dataplane pair 端点，契约 §2 注）──────────────
  // P0-2/P1-10：pair-out 不再「一次 POST 失败即 drop」——失败/无路由进重试队列，
  // 后台每 pairRetryIntervalMs 重发直到 HTTP 200 受理或 TTL；pair_request/response
  // 载荷已由 pairing 落盘（pendingFile），重启后恢复：pending 补卡、陈旧卡清理、
  // 未送达的请求/响应重发。
  const PAIR_PATH = { pair_request: '/a2a/pair/request', pair_response: '/a2a/pair/response' }
  const pairRetryIntervalMs = Math.max(200, Number(c.pairRetryIntervalMs ?? 3000))
  const pairRetryTtlMs = Math.max(1000, Number(c.pairRetryTtlMs ?? 300_000))
  const pairOutRetry = new Map() // requestId → { peerId, request, firstAt, attempts }
  const pairOutDone = new Map() // requestId → { type, at }（避免 restore 扫描重复投递）
  const pairOutInFlight = new Set() // 审计 #11：同一 rid 并发 POST in-flight 锁
  const restoreTimers = new Set() // 审计 #11：restore 定时器纳入 stop 清理
  const PAIR_DONE_MAX = 500

  function prunePairOutDone(now = Date.now()) {
    for (const [rid, d] of pairOutDone) {
      if (!d || now - Number(d.at ?? 0) > pairRetryTtlMs) pairOutDone.delete(rid)
    }
    while (pairOutDone.size > PAIR_DONE_MAX) {
      const first = pairOutDone.keys().next().value
      pairOutDone.delete(first)
    }
  }

  function enqueuePairRetry(peerId, request, warnReason = null) {
    const rid = String(request?.requestId ?? '')
    const pid = String(peerId ?? '')
    if (!rid || !pid || !PAIR_PATH[request?.type]) return
    if (pairOutRetry.has(rid)) return
    if (pairOutDone.has(rid)) {
      const done = pairOutDone.get(rid)
      // pair_response 幂等重发（对端重发 duplicate pair_request 触发的恢复路径）
      // 不受 done 记录阻断；pair_request 成功已送达/确定性失败也不需自动入队
      //（显式 resend 在 bus handler 已清掉 failed 记录）。
      if (request?.type !== 'pair_response') return
      if (done?.failed) return
    }
    const now = Date.now()
    pairOutRetry.set(rid, { peerId: pid, request, firstAt: now, attempts: 0 })
    emit('debug', 'pair_send_deferred', {
      requestId: rid, deviceId: pid, peer: pid, status: String(request?.type ?? ''),
      attempt: 0, reason: warnReason ?? 'retry queued', ok: false,
      note: `pair-out ${request?.type} deferred${warnReason ? ' (' + warnReason + ')' : ''} — retry until accepted or TTL ${Math.round(pairRetryTtlMs / 1000)}s`,
    })
    if (warnReason) console.warn(`[a2a-edge] pair-out ${request?.type} → ${pid.slice(-6)} deferred (${warnReason}) — will retry until accepted or TTL ${Math.round(pairRetryTtlMs / 1000)}s`)
  }

  function failPairOut(peerId, request, reason, { deterministic = true } = {}) {
    const rid = String(request?.requestId ?? '')
    const pid = String(peerId ?? '')
    if (rid) {
      pairOutRetry.delete(rid)
      if (deterministic) pairOutDone.set(rid, { type: request?.type, at: Date.now(), failed: true, reason: String(reason ?? '').slice(0, 120) })
    }
    try {
      if (request?.type === 'pair_request') pairing.failOutgoing?.(rid, reason)
      else if (request?.type === 'pair_response') pairing.abandonResponseSend?.(rid, reason)
    } catch { /* best-effort ledger cleanup */ }
    bus?.emit?.('pair-failed', { deviceId: pid, requestId: rid, type: request?.type, reason: String(reason ?? 'pair delivery failed').slice(0, 160) })
    emit('warn', 'pair_send_failed', {
      requestId: rid, deviceId: pid, peer: pid, status: String(request?.type ?? ''),
      reason: String(reason ?? 'pair delivery failed'), ok: false, retryable: !deterministic,
      note: `pair-out ${request?.type} FAILED (${String(reason ?? '').slice(0, 100)}) — retry stopped`,
    })
    console.warn(`[a2a-edge] pair-out ${request?.type} → ${pid.slice(-6)} FAILED (${String(reason ?? '').slice(0, 100)}) — retry stopped, pair-failed emitted`)
  }

  async function deliverPairOut(peerId, request) {
    const pid = String(peerId ?? '')
    const rid = String(request?.requestId ?? '')
    const path = PAIR_PATH[request?.type]
    if (!rid || !path) return { ok: false, retryable: false, reason: 'malformed pair payload' }
    if (pairOutInFlight.has(rid)) {
      emit('debug', 'pair_send_deferred', { requestId: rid, deviceId: pid, peer: pid, status: String(request?.type ?? ''), reason: 'delivery already in flight', ok: false })
      return { ok: false, retryable: true, skipped: true, inFlight: true, reason: 'delivery already in flight' }
    }
    const done = pairOutDone.get(rid)
    if (done && done.type === request.type) {
      // pair_response 是幂等回执：对端再次索要（重发 duplicate pair_request）
      // 时允许重发已签名响应，不因旧成功/失败记录 skipped（审计 #7）。
      const idempotentReplay = request.type === 'pair_response'
      if (!idempotentReplay) {
        emit('debug', 'pair_send_deferred', {
          requestId: rid, deviceId: pid, peer: pid, status: String(request.type), reason: done.failed ? 'previously failed (deterministic)' : 'already delivered', ok: done.failed !== true,
        })
        return done.failed ? { ok: false, retryable: false, skipped: true, reason: done.reason } : { ok: true, skipped: true }
      }
    }
    pairOutInFlight.add(rid)
    const startedAt = Date.now()
    const retryEntry = pairOutRetry.get(rid) ?? null
    const attempt = (retryEntry ? (retryEntry.attempts ?? 0) : 0) + 1
    emit(attempt === 1 ? 'info' : 'debug', 'pair_send_attempt', {
      requestId: rid, deviceId: pid, peer: pid, status: String(request?.type ?? ''),
      attempt, startAt: new Date(startedAt).toISOString(), ok: null, note: `POST ${path}`,
    })
    try {
      const route = discovery.getPeer(pid)
      if (!route?.ip || !Number(route?.pairPort)) {
        enqueuePairRetry(pid, request, 'peer not in discovery cache (no route)')
        return { ok: false, retryable: true, reason: 'peer not in discovery cache (no route)' }
      }
      const r = await dataplane.postToPeer(pid, path, request, { credential: null })
      if (!r.ok) {
        const retryable = r.retryable !== false
        if (retryable) {
          enqueuePairRetry(pid, request, null)
          emit('debug', 'pair_send_deferred', {
            requestId: rid, deviceId: pid, peer: pid, status: String(request?.type ?? ''),
            attempt, durationMs: Date.now() - startedAt, httpStatus: r.status ?? null,
            reason: String(r.reason ?? ''), ok: false, retryable: true,
          })
          return { ok: false, retryable: true, reason: r.reason }
        }
        // 审计 #7：确定性拒绝（4xx/验签失败）不再无限重试；发 pair-failed 清账本
        failPairOut(pid, request, r.reason || `peer rejected (status ${String(r.status ?? '?')})`)
        return { ok: false, retryable: false, reason: r.reason }
      }
      const durationMs = Date.now() - startedAt
      const wasRetrying = Boolean(retryEntry && (retryEntry.attempts ?? 0) > 0)
      pairOutRetry.delete(rid)
      pairOutDone.set(rid, { type: request.type, at: Date.now() })
      prunePairOutDone()
      if (request.type === 'pair_response') {
        try { pairing.markResponseSent?.(rid) } catch { /* best-effort ledger mark */ }
      }
      emit('info', 'pair_send_sent', {
        requestId: rid, deviceId: pid, peer: pid, status: String(request?.type ?? ''),
        attempt, durationMs, httpStatus: r.status ?? 200, ok: true,
      })
      if (wasRetrying) {
        emit('info', 'pair_send_retry_recovered', {
          requestId: rid, deviceId: pid, peer: pid, status: String(request?.type ?? ''),
          attempt, durationMs, ok: true, note: `delivered after ${attempt} attempt(s)`,
        })
      }
      return { ok: true }
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)
      enqueuePairRetry(pid, request, null)
      emit('debug', 'pair_send_deferred', {
        requestId: rid, deviceId: pid, peer: pid, status: String(request?.type ?? ''),
        attempt, durationMs: Date.now() - startedAt, reason, ok: false, retryable: true,
      })
      return { ok: false, retryable: true, reason }
    } finally {
      pairOutInFlight.delete(rid)
    }
  }

  async function retryPairOut() {
    const now = Date.now()
    prunePairOutDone(now)
    for (const [rid, e] of [...pairOutRetry]) {
      if (now - e.firstAt > pairRetryTtlMs) {
        failPairOut(e.peerId, e.request, `retry TTL exceeded after ${e.attempts} attempts`)
        continue
      }
      // pair_request：对端已回响应（outgoing 删除）→ 停发
      if (e.request?.type === 'pair_request' && !pairing.listOutgoing().some((o) => o.requestId === rid)) {
        pairOutRetry.delete(rid)
        continue
      }
      if (pairOutInFlight.has(rid)) continue
      const route = discovery.getPeer(e.peerId)
      if (!route?.ip || !Number(route?.pairPort)) {
        // 无路由：跳过尝试（不空转 POST），日志只记一次（防 3s 一拍刷屏）。
        if (!e.noRouteLogged) {
          e.noRouteLogged = true
          emit('debug', 'pair_send_deferred', {
            requestId: rid, deviceId: e.peerId, peer: e.peerId, status: String(e.request?.type ?? ''),
            attempt: e.attempts ?? 0, reason: 'no route', ok: false, retryable: true,
            note: 'no route — retry paused until peer announces',
          })
        }
        continue
      }
      e.noRouteLogged = false
      e.attempts += 1
      await deliverPairOut(e.peerId, e.request)
    }
  }

  function scheduleRestoreDelivery(peerId, request) {
    const t = setTimeout(() => {
      restoreTimers.delete(t)
      deliverPairOut(peerId, request).catch(() => {})
    }, 150)
    t.unref?.()
    restoreTimers.add(t)
  }

  /** 重启恢复：pending 请求补卡 + 陈旧配对卡清理 + 未送达请求/响应重发。 */
  function restorePairingState() {
    try {
      const liveIds = []
      const decidedMap = {}
      let restoredCards = 0
      let cardFailures = 0
      for (const req of pairing.listPending()) {
        liveIds.push(String(req.requestId))
        try {
          io.createPairingCard?.({
            requestId: req.requestId,
            deviceId: req.deviceId,
            displayName: req.displayName,
            fp: req.fp,
            purpose: req.purpose,
            caps: req.caps ?? [],
          })
          restoredCards += 1
        } catch (err) {
          cardFailures += 1
          const reason = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)
          console.warn('[a2a-edge] restored pairing card creation failed:', reason)
          emit('warn', 'pair_card_restore_failed', {
            requestId: String(req.requestId), deviceId: String(req.deviceId ?? ''), peer: String(req.deviceId ?? ''),
            reason, ok: false, note: 'restored pairing card creation failed',
          })
        }
      }
      // 审计 #12：已裁决记录也纳入 live/decidedMap——崩溃窗口里卡仍 pending 时
      // 按账本裁决补迁移（approved/rejected），不得误判为 stale expired。
      for (const dec of pairing.listDecided?.() ?? []) {
        liveIds.push(String(dec.requestId))
        decidedMap[String(dec.requestId)] = dec.approved === true
      }
      let reconciledCount = 0
      try { reconciledCount = Number(io.cleanupPairingCards?.(liveIds, decidedMap)) || 0 } catch { /* best-effort stale cleanup */ }
      // 恢复未送达请求（outgoing 持久化；受重试窗口约束，超窗不骚扰但响应仍可收）
      let outgoingRestored = 0
      for (const o of pairing.listOutgoing()) {
        const req = o.request
        if (!req || req.type !== 'pair_request') continue
        if (Date.now() - Number(o.at ?? 0) > pairRetryTtlMs) continue
        if (!pairOutDone.has(o.requestId)) {
          scheduleRestoreDelivery(o.deviceId, req)
          outgoingRestored += 1
        }
      }
      // 恢复已裁决但响应未确认送达的响应
      let responsesRestored = 0
      for (const p of pairing.pendingResponseSends()) {
        if (Date.now() - Number(p.at ?? 0) > pairRetryTtlMs) continue
        scheduleRestoreDelivery(p.deviceId, p.request)
        responsesRestored += 1
      }
      if (restoredCards || cardFailures || reconciledCount || outgoingRestored || responsesRestored) {
        emit('info', 'pairing_cards_reconciled', {
          ok: true,
          status: reconciledCount ? 'reconciled' : 'restored',
          note: `restoredCards=${restoredCards} failures=${cardFailures} reconciled=${reconciledCount} outgoing=${outgoingRestored} responses=${responsesRestored}`,
          restoredCards, cardFailures, reconciledCount, outgoingRestored, responsesRestored,
        })
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)
      console.warn('[a2a-edge] pair state restore failed:', reason)
      emit('error', 'pair_state_restore_failed', { reason, ok: false })
    }
  }

  bus.on('pair-out', async ({ peer, request, resend = false }) => {
    try {
      const rid = String(request?.requestId ?? '')
      // 显式重发（用户重复点击复用 outgoing）或对端幂等重发（duplicate
      // pair_request 触发已签名 pair_response）：清掉该 rid 的失败记忆/重置
      // 重试窗口，避免旧 done 记录把重发吞掉（审计 #7）。
      if (rid) {
        const done = pairOutDone.get(rid)
        if (done && done.failed && (resend || request?.type === 'pair_response')) pairOutDone.delete(rid)
        if (resend) {
          const retry = pairOutRetry.get(rid)
          if (retry) { retry.firstAt = Date.now(); retry.attempts = 0 }
        }
      }
      await deliverPairOut(peer?.deviceId, request)
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)
      console.warn('[a2a-edge] pair-out threw:', reason)
      emit('error', 'pair_send_failed', { reason, ok: false, note: 'pair-out handler threw' })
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
      const reason = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)
      console.warn('[a2a-edge] pairing card creation failed:', reason)
      emit('warn', 'pair_card_create_failed', {
        requestId: String(request?.requestId ?? ''), deviceId: String(request?.deviceId ?? ''), peer: String(request?.deviceId ?? ''), reason, ok: false,
      })
    }
  })
  bus.on('pair-decided', ({ contactId, request }) => {
    try { io.seedContact?.(contactId, request?.displayName ?? null) } catch { /* best-effort */ }
  })
  bus.on('pair-confirmed', ({ contactId, displayName }) => {
    try { io.seedContact?.(contactId, displayName ?? null) } catch { /* best-effort */ }
  })
  // 联系人 displayName 跟随（2026-12-29 用户实测：旧配对快照名不随对端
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
        emit('info', 'contact_renamed', {
          deviceId: String(id), peer: String(id), fromDeviceId: String(id),
          oldDisplayName: String(prev.displayName ?? ''), displayName: dn,
          note: `"${String(prev.displayName ?? '')}" → "${dn.slice(0, 40)}"`,
        })
      }
    } catch { /* best-effort */ }
  })

  // ── 入站信封 → 本地 inbox（既有审批闸 + poller 原样接管）──────────────────
  const seenInboundIds = new Map() // messageId → ts（重放防线残余：id 去重）
  bus.on('envelope-in', ({ contactId, message }) => {
    try { handleEnvelopeIn(contactId, message) } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)
      console.warn('[a2a-edge] inbound envelope handling failed:', reason)
      emit('error', 'inbound_persist_failed', {
        envelopeId: String(message?.messageId ?? ''), threadId: String(message?.contextId ?? ''),
        peer: String(contactId ?? ''), reason, ok: false, note: 'legacy envelope-in handler failed',
      })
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
    if (seenInboundIds.has(id)) {
      console.warn(`[a2a-edge] inbound ${id} deduped (already seen this session)`)
      emit('debug', 'inbound_duplicate_suppressed', {
        envelopeId: id, threadId: String(message?.contextId ?? ''), peer: String(contactId ?? ''),
        reason: 'seen_this_session', ok: true, note: 'duplicate messageId suppressed',
      })
      return
    }
    const dirs = io.envelopeDirs?.() ?? []
    if (collectEnvelopeIds(dirs).has(id)) {
      seenInboundIds.set(id, Date.now())
      emit('debug', 'inbound_duplicate_suppressed', {
        envelopeId: id, threadId: String(message?.contextId ?? ''), peer: String(contactId ?? ''),
        reason: 'already_on_disk', ok: true, note: 'duplicate messageId suppressed',
      })
      return
    }
    const envelope = {
      // 审计 #13：例外旗只取白名单且放在身份字段之前展开（身份字段不可被覆盖）；
      // 附件按 {name,size,sha,path} 白名单折叠脱敏 + 数量/长度上限。
      ...Object.fromEntries(exceptionFlags
        .filter((f) => meta[f] === true || meta[f] === 'true')
        .map((f) => [f, true])),
      id,
      threadId: (typeof meta.threadId === 'string' && meta.threadId) ? meta.threadId : (typeof message.contextId === 'string' && message.contextId ? message.contextId : id),
      from: String(meta.from ?? contactId).slice(0, 40),
      fromDeviceId: String(contactId),
      ...optionalProfileRoute(meta.senderProfileId, 'senderProfileId'),
      ...optionalProfileRoute(meta.senderProfileId, 'profileId'),
      ...optionalProfileRoute(meta.targetProfileId, 'targetProfileId'),
      to: String(meta.to ?? io.displayName?.() ?? '').slice(0, 40),
      toDeviceId: String(io.selfDeviceId?.() ?? ''),
      subject: String(meta.subject ?? '').slice(0, 200),
      body: text,
      role: message.role === 'user' ? 'user' : 'agent',
      replyTo: null,
      attachments: sanitizeAttachments(meta.attachments),
      // M3（fresh 复审）：显式 false 原样保留——映射成 undefined 会让对端
      // 「明确声明需要回执」的信封落回正文正则兼容路径（legacyHit 回潮）。
      // R3/P2-12：三态——未声明必须保持字段缺省（undefined），不能显式 false，
      // 否则对端 user-initiated 结果回报的 force-None 判据（flag === undefined）失效。
      ...(meta.noReply === true ? { noReply: true } : (meta.noReply === false ? { noReply: false } : {})),
      // r34-P4：入站反向映射——出站已随 metadata 透传，这里落回信封字段。
      ...(meta.agentDone === true ? { agentDone: true, ...(meta.agentDoneReason ? { agentDoneReason: String(meta.agentDoneReason).slice(0, 60) } : {}) } : {}),
      ts: nowIso(),
    }
    // 审计 #11：先写盘、成功后才登记 seen——旧实现在写盘前登记，写盘失败被
    // 当重复丢弃，发送侧却收到 200 删了 outbox。写盘异常向上抛，由数据面回 5xx。
    if (typeof io.writeInboundEnvelope !== 'function') throw new Error('writeInboundEnvelope unavailable')
    try {
      io.writeInboundEnvelope(envelope)
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)
      emit('error', 'inbound_persist_failed', {
        envelopeId: String(id), threadId: String(envelope.threadId ?? ''), peer: String(contactId),
        reason, ok: false, note: 'inbound envelope write failed — caller must 5xx',
      })
      throw err
    }
    seenInboundIds.set(id, Date.now())
    if (seenInboundIds.size > 500) { const first = seenInboundIds.keys().next().value; seenInboundIds.delete(first) }
    try { io.onInboundActivity?.(String(contactId), envelope) } catch { /* best-effort after durable write */ }
    // delivered 仅在写盘成功之后打点（写失败路径上抛 5xx，不伪造 delivered）
    try {
      log?.event?.('info', 'delivered', {
        envelopeId: String(id), threadId: String(envelope.threadId ?? ''), peer: String(contactId),
        ok: true, note: 'intake written, queued for the gate',
      })
    } catch { /* logging never fails intake */ }
    console.warn(`[a2a-edge] inbound envelope ${id} from ${String(contactId).slice(-6)} (thread ${String(envelope.threadId).slice(0, 16)}) — queued for the approval gate`)
  }

  // ── 出站：outbox → 数据面投递（H1 转真）──────────────────────────────────
  /** 清理某 peer 的 outbox 残留（撤销/信任吊销时调用，防后续重配对泄露旧信）。
   *  返回移除条数；io.removeOutbox 缺失时诚实返回 0（不动队列）。 */
  function purgeOutboxForPeer(peerId, reason = 'trust_revoked') {
    const pid = String(peerId ?? '')
    if (!pid || typeof io.removeOutbox !== 'function') return 0
    let removed = 0
    for (const { name, envelope } of (io.listOutbox?.() ?? [])) {
      if (String(envelope?.toDeviceId ?? '') !== pid) continue
      try {
        io.removeOutbox(name)
        removed += 1
        emit('warn', 'outbox_purged', {
          envelopeId: String(envelope?.id ?? ''), threadId: String(envelope?.threadId ?? ''),
          peer: pid, reason, ok: true, status: 'purged',
          note: `outbox envelope purged for revoked peer ${pid.slice(-6)}`,
        })
      } catch (err) {
        emit('warn', 'outbox_purge_failed', {
          envelopeId: String(envelope?.id ?? ''), peer: pid, reason: String(err?.message ?? err).slice(0, 120),
          ok: false, status: 'failed', note: 'outbox purge failed',
        })
      }
    }
    if (removed) console.warn(`[a2a-edge] purged ${removed} outbox envelope(s) for ${pid.slice(-6)} (${reason})`)
    return removed
  }
  bus.on('trust-revoked', ({ contactId }) => {
    try { purgeOutboxForPeer(contactId, 'trust_revoked') } catch { /* best-effort */ }
  })
  let flushBusy = false
  const flushWarnedIds = new Set()
  const dispatchAttempts = new Map() // envelopeId → 累计尝试次数（重试/恢复可见）
  const noRouteBackoffUntil = new Map() // envelopeId → ts（无路由退避，跳过空转尝试）
  const NO_ROUTE_BACKOFF_MIN_MS = 5000
  const NO_ROUTE_BACKOFF_MAX_MS = 60_000
  // 401/403（凭据被对端拒绝/信任已撤销）是终态：同轮不再重试该 peer、清空其
  // outbox、同步标记 revoked，防周期重试刷 http_auth_failed/dispatch_failed。
  const AUTH_TERMINAL_STATUSES = new Set([401, 403])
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
    let attempted = 0
    let failed = 0
    let skipped = 0
    let purged = 0
    let expired = 0
    let evicted = 0
    const terminalPeers = new Set()
    try {
      // ① outbox TTL + 上限（#8）：过期/超额信封先清理，记事件（不进无限积压）。
      try {
        const entries = io.listOutbox?.() ?? []
        const now0 = Date.now()
        const remaining = []
        for (const item of entries) {
          const env = item?.envelope
          const ts = Date.parse(String(env?.ts ?? ''))
          if (outboxTtlMs > 0 && Number.isFinite(ts) && (now0 - ts) > outboxTtlMs) {
            let removed = false
            try { removed = typeof io.removeOutbox === 'function' ? io.removeOutbox(item.name) !== false : false } catch { removed = false }
            if (removed) {
              expired += 1
              emit('warn', 'outbox_expired', {
                envelopeId: String(env?.id ?? ''), threadId: String(env?.threadId ?? ''), peer: String(env?.toDeviceId ?? ''),
                ageMs: now0 - ts, outboxTtlMs, ok: true, status: 'expired',
                reason: 'outbox_ttl_exceeded', note: `outbox envelope expired after ${Math.round((now0 - ts) / 3600000)}h (ttl=${Math.round(outboxTtlMs / 3600000)}h)`,
              })
              continue
            }
          }
          remaining.push(item)
        }
        if (remaining.length > outboxMaxCount) {
          const dropCount = remaining.length - outboxMaxCount
          const byAge = [...remaining].sort((a, b) => {
            const ta = Date.parse(String(a?.envelope?.ts ?? '')) || 0
            const tb = Date.parse(String(b?.envelope?.ts ?? '')) || 0
            return ta - tb
          })
          const toDrop = new Set(byAge.slice(0, dropCount).map((x) => x.name))
          for (const item of remaining) {
            if (!toDrop.has(item.name)) continue
            let removed = false
            try { removed = typeof io.removeOutbox === 'function' ? io.removeOutbox(item.name) !== false : false } catch { removed = false }
            if (removed) {
              evicted += 1
              emit('warn', 'outbox_evicted', {
                envelopeId: String(item?.envelope?.id ?? ''), threadId: String(item?.envelope?.threadId ?? ''),
                peer: String(item?.envelope?.toDeviceId ?? ''), outboxMaxCount, ok: true, status: 'evicted',
                reason: 'outbox_max_count', note: `outbox oldest envelope evicted (max=${outboxMaxCount})`,
              })
            }
          }
        }
      } catch { /* outbox pruning best-effort */ }
      const names = io.listOutbox?.() ?? []
      for (const { name, envelope } of names) {
        const toId = String(envelope?.toDeviceId ?? '')
        const envId = String(envelope?.id ?? '')
        const threadId = String(envelope?.threadId ?? '')
        if (terminalPeers.has(toId)) continue // 本轮已判 401/403 终态，余信已清
        if (onlyPeer && toId !== onlyPeer) continue // 定向：只投该 peer
        const trust = pairing.getTrust(toId)
        if (trust !== 'authorized') {
          if (trust === 'revoked') {
            // 已撤销：旧信永久不可投递，清出 outbox 防后续重配对泄露。
            skipped += 1
            let removed = false
            try { removed = typeof io.removeOutbox === 'function' ? io.removeOutbox(name) !== false : false } catch { removed = false }
            if (removed) purged += 1
            emit(removed ? 'warn' : 'debug', 'dispatch_skipped', {
              envelopeId: envId, threadId, peer: toId, reason: 'trust_revoked', status: trust,
              purged: removed, ok: false,
              note: removed ? 'peer trust revoked — outbox envelope purged' : 'peer trust revoked — envelope stays in outbox (removeOutbox unavailable)',
            })
            continue
          }
          skipped += 1
          emit('debug', 'dispatch_skipped', {
            envelopeId: envId, threadId, peer: toId, reason: 'untrusted', status: trust,
            note: 'peer trust != authorized — envelope stays in outbox',
          })
          continue // 未配对/未授权：留队（诚实不投递）
        }
        const credential = pairing.credentialFor(toId)
        if (!credential) {
          skipped += 1
          emit('debug', 'dispatch_skipped', {
            envelopeId: envId, threadId, peer: toId, reason: 'no_credential', status: trust,
            note: 'credential unavailable — envelope stays in outbox',
          })
          continue
        }
        if (Date.now() < (noRouteBackoffUntil.get(envId) ?? 0)) {
          skipped += 1
          emit('debug', 'dispatch_skipped', {
            envelopeId: envId, threadId, peer: toId, reason: 'no_route_backoff', ok: true, status: 'skipped',
            note: 'no route — backoff active, attempt skipped',
          })
          continue
        }
        const msg = a2aMessageFromEnvelope(envelope)
        const attempt = (dispatchAttempts.get(envId) ?? 0) + 1
        dispatchAttempts.set(envId, attempt)
        attempted += 1
        const startedAt = Date.now()
        // 首次尝试 info；重试降级 debug（#8 离线 peer 每 3s 刷屏治理）。
        emit(attempt === 1 ? 'info' : 'debug', 'dispatch_attempt', {
          envelopeId: envId, threadId, peer: toId, attempt,
          startAt: new Date(startedAt).toISOString(), ok: null, note: 'outbox → data plane',
        })
        const r = await dataplane.sendEnvelope(toId, msg, credential)
        const durationMs = Date.now() - startedAt
        if (r.ok) {
          const wasRecovering = flushWarnedIds.has(envId) || attempt > 1
          emit('info', 'peer_ack', {
            envelopeId: envId, threadId, peer: toId, attempt, durationMs,
            httpStatus: r.status ?? 200, retryable: false, ok: true,
            note: 'peer HTTP 200 accepted',
          })
          sent.push({ id: envelope.id, toDeviceId: toId })
          io.onDelivered?.(envelope, name) // 清 outbox + sent 标记 delivered
          flushWarnedIds.delete(envId)
          dispatchAttempts.delete(envId)
          noRouteBackoffUntil.delete(envId)
          if (wasRecovering) {
            emit('info', 'dispatch_recovered', {
              envelopeId: envId, threadId, peer: toId, attempt, durationMs, ok: true,
              note: `delivery recovered after ${attempt} attempt(s)`,
            })
          }
        } else if (AUTH_TERMINAL_STATUSES.has(Number(r.status)) || /invalid_credential|trust_revoked|unauthorized/i.test(String(r.reason ?? ''))) {
          // 终态：对端 401/403（凭据失效/信任已撤销）——同步本侧 revoked、清空
          // 该 peer 的 outbox、停止后续周期重试与告警（避免 401 刷屏）。
          let revoked = false
          const purgedNow = purgeOutboxForPeer(toId, 'auth_rejected')
          purged += purgedNow
          try {
            const rr = pairing.revoke?.(toId)
            revoked = rr?.ok !== false
          } catch { /* best-effort：revoke 失败仍清队列并停投本轮 */ }
          terminalPeers.add(toId)
          emit('warn', 'dispatch_rejected', {
            envelopeId: envId, threadId, peer: toId, attempt, durationMs,
            httpStatus: r.status ?? null, retryable: false, ok: false, status: 'rejected',
            reason: String(r.reason ?? '').slice(0, 160), revoked, purged: purgedNow,
            note: `peer rejected credential (${r.status ?? '401'}) — terminal: marked revoked=${revoked}, purged outbox=${purgedNow}, retries stopped`,
          })
          console.warn(`[a2a-edge] outbox ${envelope.id} rejected by peer (${r.status ?? '401'}) — peer ${toId.slice(-6)} marked revoked=${revoked}, outbox purged(${purgedNow}), retries stopped`)
          flushWarnedIds.delete(envId)
          dispatchAttempts.delete(envId)
          noRouteBackoffUntil.delete(envId)
        } else {
          failed += 1
          const firstForId = !flushWarnedIds.has(envId)
          flushWarnedIds.add(envId)
          emit(firstForId ? 'warn' : 'debug', 'dispatch_failed', {
            envelopeId: envId, threadId, peer: toId, attempt, durationMs,
            httpStatus: r.status ?? null, retryable: r.retryable !== false,
            reason: String(r.reason ?? '').slice(0, 160), ok: false,
            note: firstForId ? 'delivery failed — envelope stays in outbox' : 'delivery retry failed',
          })
          if (firstForId) console.warn(`[a2a-edge] outbox ${envelope.id} delivery failed: ${r.reason}`)
          if (/no route/i.test(String(r.reason ?? ''))) {
            const backoff = Math.min(NO_ROUTE_BACKOFF_MAX_MS, NO_ROUTE_BACKOFF_MIN_MS * (2 ** Math.min(4, attempt - 1)))
            noRouteBackoffUntil.set(envId, Date.now() + backoff)
            if (noRouteBackoffUntil.size > 1000) noRouteBackoffUntil.delete(noRouteBackoffUntil.keys().next().value)
          } else {
            noRouteBackoffUntil.delete(envId)
          }
        }
      }
      const pending = (io.listOutbox?.() ?? []).length
      emit('debug', 'flush_summary', {
        ok: true, status: onlyPeer ? 'targeted' : 'full',
        note: `attempted=${attempted} sent=${sent.length} failed=${failed} skipped=${skipped} purged=${purged} expired=${expired} evicted=${evicted} pending=${pending}`,
        attempted, sentCount: sent.length, failedCount: failed, skippedCount: skipped, purgedCount: purged,
        expiredCount: expired, evictedCount: evicted, pending, peer: onlyPeer,
      })
      return { ok: true, sent: sent.length, pending, sentIds: sent }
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
  let pairRetryKickTimer = null
  function kickPairRetry() {
    if (pairRetryKickTimer) return
    pairRetryKickTimer = setTimeout(() => {
      pairRetryKickTimer = null
      if (pairOutRetry.size) retryPairOut().catch(() => {})
    }, 150)
    pairRetryKickTimer.unref?.()
  }
  bus.on('peer-seen', ({ payload }) => {
    try { kickFlushFor(payload?.deviceId) } catch { /* best-effort：定时器兜底 */ }
    try { kickPairRetry() } catch { /* best-effort */ }
  })

  /** 本地信封 → A2A Message v1.0（findings §Q13 schema；语义字段走 metadata）。 */
  function a2aMessageFromEnvelope(env) {
    const a2aMeta = {
      threadId: env?.threadId ?? null,
      subject: env?.subject ?? '',
      from: env?.from ?? null,
      fromDeviceId: env?.fromDeviceId ?? null,
      ...optionalProfileRoute(env?.profileId ?? env?.senderProfileId, 'senderProfileId'),
      ...optionalProfileRoute(env?.targetProfileId, 'targetProfileId'),
      to: env?.to ?? null,
      toDeviceId: env?.toDeviceId ?? null,
      role: env?.role ?? 'agent',
      // R3/P2-12：noReply 三态透传——只有显式 true/false 才写字段，未声明保持
      // 缺省（旧实现恒写 boolean：未声明序列化为 false → 对端误判「必然要回执」，
      // user-initiated 结果回报不再置 force-None → 自动回执打穿收口）。
      ...(env?.noReply === true ? { noReply: true } : (env?.noReply === false ? { noReply: false } : {})),
      // r34-P4：agentDone 完成旗标随 metadata 透传（spec 003 §4 双侧自主收尾）。
      // 对端旧版=未知字段忽略 → 兜底窗口收尾（单侧降级）；新版=即时终态。
      // protoVer 零变更——metadata 扩展同 noReply 先例。
      ...(env?.agentDone === true ? { agentDone: true, ...(env?.agentDoneReason ? { agentDoneReason: String(env.agentDoneReason).slice(0, 60) } : {}) } : {}),
      // P0-3：附件元数据与例外旗随 metadata.a2a 透传（旧实现两端均丢 → 入站
      // 不触发审批卡 / 附件信息丢失）。审计 #13：同经白名单折叠脱敏。
      attachments: sanitizeAttachments(env?.attachments),
      kind: 'envelope',
    }
    for (const f of exceptionFlags) {
      if (env?.[f] === true || env?.[f] === 'true') a2aMeta[f] = true
    }
    return {
      role: env?.role === 'user' ? 'user' : 'agent',
      parts: [{ text: String(env?.body ?? '') }],
      messageId: String(env?.id ?? `m-${Date.now().toString(36)}`),
      ...(env?.threadId ? { contextId: String(env.threadId) } : {}),
      metadata: { a2a: a2aMeta },
    }
  }

  // ── 信号面（H2/H4 转真：真值来源=发现缓存 + 联系人簿时间戳）───────────────
  /** peerSignal 三态收窄为真值：online = 发现缓存新鲜在场。
   *  审计 #16：已知联系人但不在发现缓存/离线 → unknown:true（走 5min 宽限），
   *  不得当 idle 绕开宽限约 60s 判 expired。 */
  function peerSignalOf(peerDeviceId) {
    const id = String(peerDeviceId ?? '')
    if (!id || !pairing.getContact(id)) return { busy: false, unknown: true }
    const online = Boolean(discovery.getPeer(id))
    if (!online) return { busy: false, unknown: true, online: false }
    return { busy: false, unknown: false, online: true }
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
      announceStatus: discovery.getStatus?.() ?? null,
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
  let pairRetryTimer = null
  let started = false
  let starting = null
  let stopRequested = false
  function stopInternal() {
    if (flushTimer) { clearInterval(flushTimer); flushTimer = null }
    if (pairRetryTimer) { clearInterval(pairRetryTimer); pairRetryTimer = null }
    if (pairRetryKickTimer) { clearTimeout(pairRetryKickTimer); pairRetryKickTimer = null }
    for (const t of restoreTimers) { try { clearTimeout(t) } catch { /* already fired */ } }
    restoreTimers.clear()
    pairOutRetry.clear()
    pairOutInFlight.clear()
    pairOutDone.clear()
    try { discovery.stop() } catch { /* best-effort rollback */ }
    try { dataplane.stop() } catch { /* best-effort rollback */ }
    try { pairing.stop() } catch { /* best-effort rollback */ }
  }
  async function start() {
    if (started) return
    if (starting) return starting
    stopRequested = false
    starting = (async () => {
      try {
        await dataplane.start() // pair-port-ready → discovery announce 带真端口
        if (stopRequested) { stopInternal(); return }
        pairing.start()
        discovery.start()
        restorePairingState()
        const interval = Math.max(1000, Number(c.flushIntervalMs ?? 3000))
        flushTimer = setInterval(() => { flushOutbox().catch(() => {}) }, interval)
        flushTimer.unref?.()
        pairRetryTimer = setInterval(() => { retryPairOut().catch(() => {}) }, pairRetryIntervalMs)
        pairRetryTimer.unref?.()
        // 审计 #7：全部就绪后才置 started——失败回滚不留 started=true 永久卡死。
        started = true
        const pairPort = dataplane.getPairPort()
        const group = c.announceGroup ?? '224.100.10.10'
        const announcePort = c.announcePort ?? 50311
        console.warn(`[a2a-edge] edge services started (pairPort=${pairPort}, group=${group}:${announcePort})`)
        emit('info', 'edges_started', {
          ok: true, status: 'started',
          note: `pairPort=${pairPort} group=${group}:${announcePort}`,
          pairPort, announceGroup: group, announcePort,
        })
      } catch (err) {
        stopInternal()
        started = false
        emit('error', 'edges_start_failed', {
          ok: false, status: 'start_failed',
          reason: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160),
          note: 'edge services start failed — rolled back',
        })
        throw err
      }
    })()
    try { await starting } finally { starting = null }
  }

  function stop() {
    stopRequested = true
    if (!started) return
    started = false
    stopInternal()
    console.warn('[a2a-edge] edge services stopped')
    emit('info', 'edges_stopped', { ok: true, status: 'stopped', note: 'edge services stopped' })
  }

  return {
    bus, pairing, dataplane, discovery, capability,
    start, stop, flushOutbox, handleEnvelopeIn, a2aMessageFromEnvelope,
    peerSignalOf, peerActivityOf, directoryStatusOf, deliveryStatusOf,
    discoverySnapshot, pairInitiate, pairingDecision,
    _announceIdentity: announceIdentity,
    _retryPairOut: retryPairOut,
    _pairRetryQueueSize: () => pairOutRetry.size,
    _pairOutDoneSize: () => pairOutDone.size,
    get started() { return started },
    pairPort: () => dataplane.getPairPort(),
  }
}

