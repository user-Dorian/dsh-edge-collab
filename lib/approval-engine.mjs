// Approval engine (P1 of specs/002-2-edge-collab-impl, 选型 5 + §2.6 网关预留).
//
// Single authorization choke point for the collaboration lane: every "may this
// external request act?" decision lives HERE (§2.6 migration reserve #3 — the
// future OS-level gateway replaces this module's implementation, not its
// callers). The poller consults verdicts per inbound envelope; the panel reads
// the ledger and records human decisions through the same interface. Neither
// caller sees the ledger file layout or the classification rules.
//
// Status machine (design §4.2 d, words fixed):
//   pending → approved | rejected | expired | cancelled
//   approved → revoked
// All transitions validated here; invalid ones return {ok:false, reason}.
//
// Ledger: ~/.dsh/a2a-approvals.json — the established a2a-*.json style
// (safe read/write, never throws to callers; failures warn loudly instead of
// silently degrading semantics, mirroring lib/index.js:104-108 posture).
// Every entry carries schemaVer (§2.6 migration reserve #5).
//
// P1 classification rule (conservative, Q9 pending — whitelist left EMPTY;
// Rev.M1 noReply 免卡收窄到本侧发起线程):
//   - peer-initiated / unseen thread           = REQUEST → approval required
//     (noReply completion notices INCLUDED — a forged noReply flag must not
//     bypass the gate);
//   - traffic on threads WE initiated          = flow (our own collaboration's
//     return traffic, noReply or not — this is what keeps the legacy A↔B
//     auto-reply loop intact; see queueList/initiator ledger, first writer
//     pins direction).
// Rule changes land ONLY in classifyEnvelope() below.

import { copyFileSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

export const APPROVAL_SCHEMA_VER = 1

// design §4.2 d — ApprovalCard type enum (P1 only creates capability_call;
// the rest stay reserved words so P3 phases add no renames).
export const APPROVAL_TYPES = ['capability_call', 'data_share', 'high_risk_op', 'retry', 'pairing']

// Status words fixed by design §4.2 d; zero renames allowed (约束 2.3).
export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'expired', 'cancelled', 'revoked']

// UI-facing decision set for the 待办块 (P1: the only ops surface is 批准/拒绝).
// D5（Rev.2.6 符合性审计）：UI 决策面加 'revoked'——已批准卡可在工作台撤销
// （approved → revoked 既有合法迁移；撤销后该请求再评估 = drop，自动车道关闭）。
export const APPROVAL_UI_DECISIONS = ['approved', 'rejected', 'revoked']

// Decisions that also retire the inbound envelope (so the auto-reply lane can
// never pick it up afterwards): the poller-side archiver keys off this set.
export const APPROVAL_CLOSING_DECISIONS = ['rejected', 'expired', 'cancelled']

/** Default approval TTL: a request nobody decided within 24h lapses to
 * expired (auto-close; the envelope is archived, never auto-processed).
 * cfg-overridable at the poller call site — policy default, not a wiring value. */
export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000

function defaultLedgerFile() {
  const home = process.env.USERPROFILE || process.env.HOME || '.'
  return join(home, '.dsh', 'a2a-approvals.json')
}

const nowIso = () => new Date().toISOString()

export function createApprovalEngine({ ledgerFile } = {}) {
  // Path resolved PER CALL, not per construction: USERPROFILE at module-import
  // time can differ from call time (tests swap homes; dsh web may too), and a
  // stale capture silently forks the ledger (readAgentSessionsSafe precedent:
  // paths are computed at read time). ledgerFile pins an explicit location.
  const fileOf = () => ledgerFile ?? defaultLedgerFile()

  // In-memory view; every mutation re-reads the file first so panel, poller,
  // and any future second consumer stay consistent without an event bus.
  function readSafe() {
    try {
      const raw = JSON.parse(readFileSync(fileOf(), 'utf8'))
      // wrapper shape {schemaVer, approvals:{}} is canonical; a bare map
      // (defensive) is accepted read-only so a hand-edited file still works.
      if (raw && typeof raw === 'object' && raw.approvals && typeof raw.approvals === 'object') {
        return { schemaVer: Number(raw.schemaVer) || APPROVAL_SCHEMA_VER, approvals: raw.approvals }
      }
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return { schemaVer: APPROVAL_SCHEMA_VER, approvals: raw }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        // m1（fresh 复审）：损坏先备份坏文件再重建（pairing.mjs 同范式——
        // 风险表「损坏时备份坏文件后重建」在账本层兑现，fail-open 但不静默）。
        try { copyFileSync(fileOf(), fileOf() + '.bak-corrupt') } catch { /* best-effort */ }
        console.warn(`[a2a-approvals] corrupt ledger backed up: ${fileOf()}.bak-corrupt — rebuilding empty view`)
      }
    }
    return { schemaVer: APPROVAL_SCHEMA_VER, approvals: {} }
  }

  function writeSafe(state) {
    try {
      mkdirSync(dirname(fileOf()), { recursive: true })
      writeFileSync(fileOf(), JSON.stringify(state, null, 2))
    } catch (err) {
      // ledger never breaks a caller — but never silently either
      console.warn('[a2a-approvals] ledger write failed:', err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120))
    }
  }

  /** Lapse pending approvals past their TTL. Returns count expired. */
  function sweepExpired(now = Date.now()) {
    const state = readSafe()
    let changed = 0
    for (const rec of Object.values(state.approvals)) {
      if (rec?.status !== 'pending') continue
      const exp = Number(rec.expiresAt ?? 0)
      if (exp && now > exp) {
        rec.status = 'expired'
        rec.decidedAt = nowIso()
        rec.reason = 'ttl'
        changed += 1
      }
    }
    if (changed) writeSafe(state)
    return changed
  }

  function get(envelopeId) {
    const state = readSafe()
    for (const rec of Object.values(state.approvals)) {
      if (rec && rec.envelopeId === envelopeId) return rec
    }
    return null
  }

  function summarize(env) {
    const subject = String(env?.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
    const bodyHead = String(env?.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
    return subject + (bodyHead && !subject.includes(bodyHead.slice(0, 40)) ? ' — ' + bodyHead : '')
  }

  /** 逻辑信身份（2026-12-29 同信重复挂卡根治）：threadKey+摘要哈希——同一逻辑
   *  请求多次到达/自动回报重发的 envelopeId 各不相同，按 id 去重必漏（真机：
   *  待办区同文×4，6 去重 24 条）。摘要=subject(120)+body 头(200)，与卡片
   *  summary 同源；哈希=djb2 截片，避免台账键超长。 */
  function logicalKeyOf(env) {
    const tk = typeof env?.threadId === 'string' && env.threadId ? env.threadId : ''
    const s = summarize(env)
    let h = 5381
    for (let i = 0; i < s.length; i++) h = (((h << 5) + h + s.charCodeAt(i)) | 0) >>> 0
    return tk + '|' + h.toString(36)
  }

  /**
   * Classification + intake for one inbound envelope. Pure P1 rule, single
   * choke point (§2.6 #3). `threadInitiator` = the thread ledger's initiator
   * ('self' | 'peer' | null for unseen threads).
   * Returns { action: 'nudge' | 'hold' | 'drop', approvalId? }:
   *   nudge — flow traffic or an approved request: the auto-reply lane may proceed;
   *   hold  — pending approval exists: poller must not auto-process;
   *   drop  — request already closed (rejected/expired/cancelled/revoked):
   *           mark seen, never auto-process (the archiver retires the file).
   */
  function evaluateInboundEnvelope(env, { threadInitiator = null, rowInitiatorDeviceId = null, selfDeviceId = null, ttlMs, exceptionFlags } = {}) {
    if (!env || typeof env !== 'object' || typeof env.id !== 'string' || !env.id) {
      return { action: 'nudge', approvalId: null }
    }
    const cls = classifyEnvelope(env, threadInitiator, rowInitiatorDeviceId, selfDeviceId, exceptionFlags)
    if (cls !== 'request') return { action: 'nudge', approvalId: null }

    // F3（P1 复审）: 评估入口先做 TTL 惰性清扫——web 关闭期间过期的 pending 卡
    // 不再无限期 hold 信箱（sweep 自身只在有变更时写盘）。
    sweepExpired()
    const state = readSafe()
    const existing = get(String(env.id))
    if (existing) {
      if (existing.status === 'pending') return { action: 'hold', approvalId: existing.approvalId }
      if (existing.status === 'approved') return { action: 'nudge', approvalId: existing.approvalId }
      return { action: 'drop', approvalId: existing.approvalId }
    }
    // F4（P1 复审）: id 用 CSPRNG（crypto.randomUUID 截片），不用 Math.random。
    const approvalId = 'apr-' + randomUUID().slice(0, 8)
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_APPROVAL_TTL_MS
    const requestedAt = nowIso()
    // 同信重复挂卡根治（2026-12-29 真机 finding：待办区同文×4）：逻辑身份
    // （threadKey+摘要哈希）命中既有 pending 卡 → 归并（arrivals++、
    // lastArrivedAt/expiresAt 刷新），envelopeId 不同的重发/多次到达不再各开
    // 新卡。closed 不归并——拒绝后的同文重达=重新请求，人类再裁（新卡）。
    const lk = logicalKeyOf(env)
    const merged = Object.values(state.approvals).find((r) => r && r.status === 'pending' && r.logicalKey === lk)
    if (merged) {
      merged.arrivals = (Number(merged.arrivals) || 1) + 1
      merged.lastArrivedAt = requestedAt
      merged.expiresAt = Date.now() + ttl
      writeSafe(state)
      console.warn(`[a2a-approvals] duplicate arrival merged into ${merged.approvalId} (arrivals=${merged.arrivals}, key=${lk})`)
      return { action: 'hold', approvalId: merged.approvalId }
    }
    // Rev.2.11：出卡=例外清单命中。type 按命中旗映射到 schema 枚举：
    // high_risk_op→high_risk_op；destructive→high_risk_op；outside_workspace_data→data_share；其余/未知名→capability_call。
    const flags = Array.isArray(exceptionFlags) && exceptionFlags.length ? exceptionFlags : ['high_risk_op', 'destructive', 'outside_workspace_data']
    const hit = flags.find((f) => env?.[f] === true || env?.[f] === 'true') ?? null
    const cardType = hit === 'outside_workspace_data' ? 'data_share' : (hit === 'high_risk_op' || hit === 'destructive' ? 'high_risk_op' : 'capability_call')
    state.approvals[approvalId] = {
      schemaVer: APPROVAL_SCHEMA_VER,
      approvalId,
      type: cardType,
      risk: 'high',
      status: 'pending',
      threadKey: typeof env.threadId === 'string' && env.threadId ? env.threadId : String(env.id),
      envelopeId: String(env.id),
      logicalKey: lk,
      arrivals: 1,
      lastArrivedAt: requestedAt,
      fromDeviceId: typeof env.fromDeviceId === 'string' ? env.fromDeviceId : null,
      from: typeof env.from === 'string' ? env.from : null,
      summary: summarize(env),
      requestedAt,
      expiresAt: Date.now() + ttl,
      decidedAt: null,
      decidedVia: null,
      reason: null,
    }
    writeSafe(state)
    console.warn(`[a2a-approvals] approval card created ${approvalId} (peer-initiated request from ${String(env.from ?? env.fromDeviceId ?? '?').slice(0, 40)})`)
    return { action: 'hold', approvalId }
  }

  /** The P1 rule, isolated for auditability (change here, nowhere else).
   *  Rev.2.11（2026-12-29 用户裁定「特殊情况再批准就行了，基本操作还是不要弹出
   *  批准」→ 再收紧为「默认全直通」）：凡是智能体在沙箱围栏内能满足的请求
   *  （对话/问答/计算/读写对外工作区/任务执行/回复结果）一律零卡直通——智能体
   *  本就无执行工具面 + fs 围栏锁死，围栏内没有需要人裁决的动作。卡片=仅剩
   *  三类例外：
   *    ① 信封显式标记例外清单字段（默认 high_risk_op / destructive /
   *       outside_workspace_data，yml 可配 cfg.gateExceptionFlags）；
   *    ② 围栏拒绝事件转知情卡（FS_SANDBOX_DENIED → raiseFenceCard，围栏的
   *       可视化，不是许可闸）；
   *    ③ 配对/信任变更（pair 服务自带审批卡，不经本 gate）。
   *  历史语义存档：M1/E8 的 noReply 收窄与绝对发起者对账拦截随默认直通退役
   *  （对端伪造线程归属在围栏内已无可窃取面；例外①仍按信封显式标记硬拦）。
   *  threadInitiator/rowInitiatorDeviceId/selfDeviceId 参数保留（调用方兼容），
   *  不再参与判定。 */
  function classifyEnvelope(env, threadInitiator, rowInitiatorDeviceId = null, selfDeviceId = null, exceptionFlags = null) {
    const flags = Array.isArray(exceptionFlags) && exceptionFlags.length
      ? exceptionFlags
      : ['high_risk_op', 'destructive', 'outside_workspace_data']
    for (const f of flags) {
      if (env?.[f] === true || env?.[f] === 'true') return 'request'
    }
    return 'flow'
  }

  /** Record a human/system decision. Valid transitions only; never throws. */
  function decide(approvalId, decision, { via = 'ui' } = {}) {
    if (!APPROVAL_STATUSES.includes(decision) || decision === 'pending') {
      return { ok: false, reason: `unknown decision '${String(decision)}'` }
    }
    const state = readSafe()
    const rec = state.approvals[approvalId]
    if (!rec || typeof rec !== 'object') return { ok: false, reason: `approval '${String(approvalId)}' not found` }
    const from = rec.status
    const allowed =
      (from === 'pending' && ['approved', 'rejected', 'cancelled'].includes(decision)) ||
      (from === 'approved' && decision === 'revoked')
    if (!allowed) {
      return { ok: false, reason: `cannot move approval from '${from}' to '${decision}'` }
    }
    rec.status = decision
    rec.decidedAt = nowIso()
    rec.decidedVia = String(via).slice(0, 40)
    writeSafe(state)
    console.warn(`[a2a-approvals] ${approvalId}: ${from} -> ${decision} (via ${rec.decidedVia})`)
    return { ok: true, record: rec }
  }

  /** {pending, closed}, newest first (requestedAt/decidedAt desc). */
  function listApprovals() {
    sweepExpired()
    const state = readSafe()
    const all = Object.values(state.approvals).filter((r) => r && typeof r === 'object')
    const byField = (f) => (a, b) => String(b?.[f] ?? '').localeCompare(String(a?.[f] ?? ''))
    return {
      pending: all.filter((r) => r.status === 'pending').sort(byField('requestedAt')),
      closed: all.filter((r) => r.status !== 'pending').sort(byField('decidedAt')),
    }
  }

  /** Rev.2.11 例外②——围栏拒绝事件转知情卡（2026-12-29 用户裁定）：智能体尝试
   *  越界写被 FS_SANDBOX_DENIED 拒时出一张卡——这是【围栏的可视化】（用户应知道
   *  有对端请求试图让智能体越界），不是许可闸：拒绝已经发生且被围栏拦下，卡片
   *  只承载知情，批准/拒绝都不改变任何执行结果。同一 thread 已有 pending 围栏卡
   *  时不重复出卡（去重），decide() 走既有状态机（用户随手批掉即归档）。 */
  function raiseFenceCard({ threadId, sessionId, sample, ttlMs } = {}) {
    const envKey = 'fence:' + String(threadId ?? sessionId ?? 'unknown')
    sweepExpired()
    const state = readSafe()
    for (const rec of Object.values(state.approvals)) {
      if (rec?.type === 'high_risk_op' && rec?.status === 'pending' && rec?.threadKey === envKey) {
        return { ok: true, approvalId: rec.approvalId, deduped: true, record: rec }
      }
    }
    const approvalId = 'apr-' + randomUUID().slice(0, 8)
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_APPROVAL_TTL_MS
    state.approvals[approvalId] = {
      schemaVer: APPROVAL_SCHEMA_VER,
      approvalId,
      type: 'high_risk_op',
      risk: 'high',
      status: 'pending',
      threadKey: envKey,
      envelopeId: null,
      fromDeviceId: null,
      from: 'fs-sandbox',
      summary: '围栏拒绝知情卡：协作会话 ' + String(threadId ?? sessionId ?? '').slice(0, 24) + ' 内出现 FS_SANDBOX_DENIED 越界写尝试（已被围栏拦截，未执行）。' + (sample ? '样本：' + String(sample).replace(/\s+/g, ' ').trim().slice(0, 160) : ''),
      requestedAt: nowIso(),
      expiresAt: Date.now() + ttl,
      decidedAt: null,
      decidedVia: null,
      reason: null,
    }
    writeSafe(state)
    console.warn(`[a2a-approvals] fence card created ${approvalId} (FS_SANDBOX_DENIED in ${String(threadId ?? sessionId ?? '?').slice(0, 24)}) — fence visualization, not a permission gate`)
    return { ok: true, approvalId, deduped: false }
  }

  /** P3 pairing card intake（contracts-p3 §2/§5）：pairing.verifyPairRequest
   *  验签通过后由 wiring 调用——信任升级只发生在这里出卡、人类 decide 之后
   *  （pairing 模块自身不做信任升级，鉴权单收口 §2.6 #3）。decide() 走既有
   *  状态机；wiring 负责把 pairing 类型卡的决定路由回 pairing.decide()。 */
  function createPairingCard({ requestId, deviceId, displayName, fp, purpose, caps }, { ttlMs } = {}) {
    if (!requestId || !deviceId) return { ok: false, reason: 'pairing card requires requestId + deviceId' }
    sweepExpired()
    const state = readSafe()
    // 同一 request 重复入站（对端重发）不重复出卡
    for (const rec of Object.values(state.approvals)) {
      if (rec?.type === 'pairing' && rec?.pairing?.requestId === requestId) {
        return { ok: true, approvalId: rec.approvalId, existed: true, record: rec }
      }
    }
    const approvalId = 'apr-' + randomUUID().slice(0, 8)
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_APPROVAL_TTL_MS
    const fpHex = String(fp ?? '')
    // TOFU 带外比对（选型 2 UI 硬要求）：指纹分组展示，供用户与对端屏幕核对
    const fpGrouped = fpHex ? fpHex.replace(/(.{4})/g, '$1 ').trim() : ''
    const name = String(displayName ?? deviceId.slice(-6)).slice(0, 40)
    state.approvals[approvalId] = {
      schemaVer: APPROVAL_SCHEMA_VER,
      approvalId,
      type: 'pairing',
      risk: 'high',
      status: 'pending',
      threadKey: String(requestId),
      envelopeId: null,
      from: name,
      fromDeviceId: String(deviceId),
      summary: `配对请求：${name} 想与本设备配对协作（目的：${String(purpose ?? 'unspecified').slice(0, 80)}）`,
      pairing: { requestId: String(requestId), fp: fpHex, fpGrouped, purpose: String(purpose ?? '').slice(0, 200), caps: Array.isArray(caps) ? caps : [] },
      requestedAt: nowIso(),
      expiresAt: Date.now() + ttl,
      decidedAt: null,
      decidedVia: null,
      reason: null,
    }
    writeSafe(state)
    console.warn(`[a2a-approvals] pairing card created ${approvalId} (request ${String(requestId)} from ${name} fp=${fpHex.slice(0, 8)}…)`)
    return { ok: true, approvalId, record: state.approvals[approvalId] }
  }

  function pendingCount() {
    const snap = listApprovals()
    return snap.pending.length
  }

  function hasPendingFor(fromDeviceId) {
    if (!fromDeviceId) return false
    const snap = listApprovals()
    return snap.pending.some((r) => r.fromDeviceId === fromDeviceId)
  }

  return {
    evaluateInboundEnvelope,
    createPairingCard,
    raiseFenceCard,
    decide,
    listApprovals,
    pendingCount,
    hasPendingFor,
    sweepExpired,
  }
}
