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
  function evaluateInboundEnvelope(env, { threadInitiator = null, rowInitiatorDeviceId = null, selfDeviceId = null, ttlMs } = {}) {
    if (!env || typeof env !== 'object' || typeof env.id !== 'string' || !env.id) {
      return { action: 'nudge', approvalId: null }
    }
    const cls = classifyEnvelope(env, threadInitiator, rowInitiatorDeviceId, selfDeviceId)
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
    state.approvals[approvalId] = {
      schemaVer: APPROVAL_SCHEMA_VER,
      approvalId,
      type: 'capability_call', // P1: external request = invocation of our capability; other enum values stay reserved (P3: pairing etc.)
      risk: 'high', // 保守口径：外部请求一律按需审批（Q9 白名单为空）
      status: 'pending',
      threadKey: typeof env.threadId === 'string' && env.threadId ? env.threadId : String(env.id),
      envelopeId: String(env.id),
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
   *  M1（fresh 复审 2026-12-28）：noReply 免卡收窄到「本侧发起线程」——旧逻辑
   *  把 noReply===true 放在任何线程都免卡，等于对端伪造一个 noReply 标志就
   *  直接进自动车道（审批旁路）。收窄后既有语义不变：本侧发起线程的回程
   *  流量照旧 flow（含 noReply）；对端/未见线程一律 request（noReply 也不
   *  例外），force-None 语义在 nudge 后照常武装。 */
  function classifyEnvelope(env, threadInitiator, rowInitiatorDeviceId = null, selfDeviceId = null) {
    if (threadInitiator === 'self') {
      // 2026-12-28 shared-ledger perspective re-anchor（同机 A/B 共读一账本的
      // 补验线实测发现）：行上的 'self' 是 FIRST WRITER 的相对词。行带绝对
      // initiatorDeviceId 时对账——与本侧 id 不同 = 行是对方写的，这条线程在
      // 本侧视角是 peer-initiated → 必须出审批卡（B 线验收行为 2 的拦截语义）。
      // 无 pin 的旧行保持旧语义（单实例部署 P1 行为不变）。
      if (rowInitiatorDeviceId && selfDeviceId && String(rowInitiatorDeviceId) !== String(selfDeviceId)) {
        return 'request'
      }
      return 'flow' // our own collaboration's return traffic (noReply or not)
    }
    return 'request' // peer-initiated (or unseen thread) → approval; noReply 也不例外（M1 旁路闭合）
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
    decide,
    listApprovals,
    pendingCount,
    hasPendingFor,
    sweepExpired,
  }
}
