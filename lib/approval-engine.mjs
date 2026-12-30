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
// Ledger: <data root>/a2a-approvals.json — data root = $DSH_HOME or ~/.dsh
// ($DSH_HOME unset/blank falls back to ~/.dsh) — the established a2a-*.json style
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

import { copyFileSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { resolveConfiguredPath, resolveDshRoot } from './home-paths.mjs'

export const APPROVAL_SCHEMA_VER = 1

// ── 例外旗 / 附件唯一口径（P1 审查项 #4/#13）────────────────────────────────
// 三处（index 出站声明 / edge-services 入站落盘+出站 metadata / 本引擎）必须
// 共用同一 resolver：
//   - 未配置（undefined/null）→ 默认三类；
//   - 显式数组原样生效（含 [] = 清空默认清单，不再并集）；
//   - 旗名白名单校验：标识符正则 + 拒绝信封保留键（防止覆盖 id/from/to 等）。
export const DEFAULT_EXCEPTION_FLAGS = Object.freeze(['high_risk_op', 'destructive', 'outside_workspace_data'])
export const EXCEPTION_FLAG_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/
export const RESERVED_ENVELOPE_KEYS = new Set([
  'id', 'threadId', 'from', 'fromDeviceId', 'to', 'toDeviceId',
  'subject', 'body', 'role', 'replyTo', 'attachments', 'noReply', 'ts',
  'delivered', 'deliveredAt', 'protoVer', 'schemaVer', 'type',
  '__proto__', 'constructor', 'prototype',
])

export function isValidExceptionFlagName(name) {
  const s = String(name ?? '').trim()
  return EXCEPTION_FLAG_RE.test(s) && !RESERVED_ENVELOPE_KEYS.has(s)
}

/** All inbox envelope ids a card owns (original + merged duplicates + full
 *  history + frozen closed set), deduped. */
export function approvalEnvelopeIds(rec) {
  const out = []
  if (!rec || typeof rec !== 'object') return out
  const candidates = [
    rec.envelopeId,
    ...(Array.isArray(rec.mergedEnvIds) ? rec.mergedEnvIds : []),
    ...(Array.isArray(rec.allEnvIds) ? rec.allEnvIds : []),
    ...(Array.isArray(rec.archivedEnvIds) ? rec.archivedEnvIds : []),
  ]
  for (const id of candidates) {
    if (typeof id === 'string' && id && !out.includes(id)) out.push(id)
  }
  return out
}

export function resolveExceptionFlags(raw) {
  if (raw === undefined || raw === null) return [...DEFAULT_EXCEPTION_FLAGS]
  if (!Array.isArray(raw)) {
    console.warn('[a2a-approvals] exception flags must be an array — using defaults')
    return [...DEFAULT_EXCEPTION_FLAGS]
  }
  const out = []
  for (const item of raw) {
    const name = String(item ?? '').trim()
    if (!name) continue
    if (!isValidExceptionFlagName(name)) {
      console.warn(`[a2a-approvals] exception flag rejected by whitelist: '${name.slice(0, 40)}'`)
      continue
    }
    if (!out.includes(name)) out.push(name)
  }
  return out
}

const collapseText = (v, maxLen) => String(v ?? '')
  .replace(/[\u0000-\u001f\u007f]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, maxLen)

// 附件形状白名单 {name,size,sha,path} + 长度/数量/大小上限（折叠脱敏）。
export function sanitizeAttachments(raw, { maxCount = 20, maxName = 200, maxPath = 500, maxSha = 128, maxSize = 268_435_456 } = {}) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw.slice(0, maxCount)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const name = collapseText(item.name, maxName)
    if (!name) continue
    const att = { name }
    const size = Number(item.size)
    if (Number.isFinite(size) && size >= 0) att.size = Math.min(Math.floor(size), maxSize)
    const sha = collapseText(item.sha, maxSha)
    if (sha && /^[0-9a-fA-F]+$/.test(sha)) att.sha = sha
    const path = collapseText(item.path, maxPath)
    if (path) att.path = path
    out.push(att)
  }
  return out
}

/** Collect allowed true flags from a metadata/config object (inbound or outbound). */
export function collectExceptionFlags(obj, flags) {
  const allowed = Array.isArray(flags) ? flags : resolveExceptionFlags(flags)
  const out = []
  for (const f of allowed) {
    if (obj?.[f] === true || obj?.[f] === 'true') out.push(f)
  }
  return out
}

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
// revoked included: an approved request withdrawn later must not leave its
// (possibly still unread) envelope behind in the inbox.
export const APPROVAL_CLOSING_DECISIONS = ['rejected', 'expired', 'cancelled', 'revoked']

/** Default approval TTL: a request nobody decided within 24h lapses to
 * expired (auto-close; the envelope is archived, never auto-processed).
 * cfg-overridable at the poller call site — policy default, not a wiring value. */
export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000

/** Bound on ids remembered per merged card (same logical request, distinct
 *  envelope ids). Keeps repeated evaluations of already-merged envelopes
 *  idempotent without unbounded ledger growth. */
export const MAX_MERGED_ENV_IDS = 64
/** Bound on the full envelope-id history a card retains (independent of the
 *  merged display window). Closing snapshots this union into archivedEnvIds so
 *  trimmed ids are still recognised as settled (never ghosts / never reopened). */
export const MAX_ARCHIVED_ENV_IDS = 1024

/** 缺省审批账本路径（共享 resolver：$DSH_HOME 或 ~/.dsh，~ 展开/绝对化/去尾斜杠）。 */
export function defaultLedgerFile(opts = {}) {
  return join(resolveDshRoot(opts), 'a2a-approvals.json')
}

const nowIso = () => new Date().toISOString()

export function createApprovalEngine({ ledgerFile, log = null } = {}) {
  const emit = (level, code, fields = {}) => {
    try { log?.event?.(level, code, fields) } catch { /* logging never breaks approvals */ }
  }
  // 构造期解析一次并快照（实例内路径稳定）：显式 ledgerFile 按统一口径
  // 归一；缺省路径走 defaultLedgerFile（$DSH_HOME 或 ~/.dsh）。构造后改
  // DSH_HOME 不影响既有实例（避免同一引擎中途读/写两个账本）。
  const ledgerPath = resolveConfiguredPath(ledgerFile) ?? defaultLedgerFile()
  const fileOf = () => ledgerPath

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
        emit('warn', 'approval_ledger_corrupt', {
          reason: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120),
          note: `corrupt ledger backed up: ${fileOf()}.bak-corrupt — rebuilding empty view`,
          backupCorrupt: true,
        })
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
      const reason = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)
      console.warn('[a2a-approvals] ledger write failed:', reason)
      emit('error', 'approval_ledger_write_failed', { reason, ok: false, note: 'approval ledger write failed' })
    }
  }

  /** Lapse pending approvals past their TTL. Returns count expired. */
  function sweepExpired(now = Date.now()) {
    const state = readSafe()
    let changed = 0
    const expiredIds = []
    for (const rec of Object.values(state.approvals)) {
      if (rec?.status !== 'pending') continue
      const exp = Number(rec.expiresAt ?? 0)
      if (exp && now > exp) {
        rec.status = 'expired'
        rec.archivedEnvIds = approvalEnvelopeIds(rec)
        rec.decidedAt = nowIso()
        rec.reason = 'ttl'
        if (rec.approvalId) expiredIds.push(String(rec.approvalId))
        changed += 1
      }
    }
    if (changed) {
      writeSafe(state)
      emit('info', 'approval_sweep_expired', {
        ok: true, status: 'expired', reason: 'ttl', count: changed,
        note: `expired ${changed} pending approval(s) past TTL`,
        approvalIds: expiredIds.slice(0, 20),
      })
    }
    return changed
  }

  function get(envelopeId) {
    const state = readSafe()
    const want = String(envelopeId ?? '')
    for (const rec of Object.values(state.approvals)) {
      if (!rec) continue
      if (approvalEnvelopeIds(rec).includes(want)) return rec
    }
    return null
  }

  function summarize(env) {
    const subject = String(env?.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
    const bodyHead = String(env?.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
    return subject + (bodyHead && !subject.includes(bodyHead.slice(0, 40)) ? ' — ' + bodyHead : '')
  }

  /** 逻辑信身份（2026-12-29 同信重复挂卡根治；审计 #6 收紧）：threadKey+发送方
   *  +完整 subject/body/flags/attachments/noReply 的 SHA-256——旧实现只哈希
   *  summarize() 的截断摘要（subject 120 + body 头 200），同前缀后文不同的两个
   *  请求会被误归并成一张卡（批准首封即放行第二封）。只有规范化全文完全一致
   *  才视为同一逻辑请求。 */
  function logicalKeyOf(env, exceptionFlags) {
    const tk = typeof env?.threadId === 'string' && env.threadId ? env.threadId : ''
    const identity = {
      threadId: tk,
      fromDeviceId: typeof env?.fromDeviceId === 'string' ? env.fromDeviceId : null,
      subject: String(env?.subject ?? ''),
      body: String(env?.body ?? ''),
      flags: collectExceptionFlags(env, exceptionFlags).sort(),
      attachments: sanitizeAttachments(env?.attachments),
      noReply: env?.noReply === true ? true : (env?.noReply === false ? false : null),
    }
    const h = createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 32)
    return tk + '|' + h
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
      const isMergedDuplicate = String(env.id) !== String(existing.envelopeId ?? '')
      if (existing.status === 'pending') return { action: 'hold', approvalId: existing.approvalId, merged: isMergedDuplicate, dedup: true, created: false }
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
    const lk = logicalKeyOf(env, exceptionFlags)
    const merged = Object.values(state.approvals).find((r) => r && r.status === 'pending' && r.logicalKey === lk)
    if (merged) {
      // 幂等（审计 #4）：同一 envelopeId 重复评估（poller 每 20s 重评未消费信）
      // 不再累加 arrivals / 刷新 TTL；仅【新】envelopeId 首次归并才计数与续期。
      const envId = String(env.id)
      const knownIds = Array.isArray(merged.mergedEnvIds)
        ? merged.mergedEnvIds
        : (merged.envelopeId ? [String(merged.envelopeId)] : [])
      const allIds = Array.isArray(merged.allEnvIds) ? merged.allEnvIds : [...knownIds]
      if (knownIds.includes(envId) || allIds.includes(envId) || merged.envelopeId === envId) {
        return { action: 'hold', approvalId: merged.approvalId, merged: envId !== String(merged.envelopeId ?? ''), dedup: true, created: false }
      }
      knownIds.push(envId)
      if (knownIds.length > MAX_MERGED_ENV_IDS) knownIds.splice(0, knownIds.length - MAX_MERGED_ENV_IDS)
      merged.mergedEnvIds = knownIds
      if (!allIds.includes(envId)) allIds.push(envId)
      if (allIds.length > MAX_ARCHIVED_ENV_IDS) allIds.splice(0, allIds.length - MAX_ARCHIVED_ENV_IDS)
      merged.allEnvIds = allIds
      merged.arrivals = (Number(merged.arrivals) || 1) + 1
      merged.lastArrivedAt = requestedAt
      merged.expiresAt = Date.now() + ttl
      writeSafe(state)
      console.warn(`[a2a-approvals] duplicate arrival merged into ${merged.approvalId} (arrivals=${merged.arrivals}, key=${lk})`)
      emit('info', 'approval_card_merged', {
        approvalId: merged.approvalId, envelopeId: envId, threadId: String(env.threadId ?? ''),
        peer: String(env.fromDeviceId ?? ''), fromDeviceId: String(env.fromDeviceId ?? ''),
        arrival: merged.arrivals, mergedEnvId: envId, ok: true, status: 'merged',
        note: `duplicate arrival merged (arrivals=${merged.arrivals})`,
      })
      // 归并的重复信封由调用方立即归档（merged=true）：旧实现把它留在 inbox，
      // 决策只归档首个 envelopeId → 其余永久滞留未读；归档后即使 mergedEnvIds
      // 因上限裁剪旧 id 也不会再被重新评估出新 pending 卡。
      return { action: 'hold', approvalId: merged.approvalId, merged: true, dedup: false, created: false, arrival: merged.arrivals }
    }
    // Rev.2.11：出卡=例外清单命中。type 按命中旗映射到 schema 枚举：
    // high_risk_op→high_risk_op；destructive→high_risk_op；outside_workspace_data→data_share；其余/未知名→capability_call。
    const flags = resolveExceptionFlags(exceptionFlags)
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
      mergedEnvIds: [String(env.id)],
      allEnvIds: [String(env.id)],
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
    emit('info', 'approval_card_created', {
      approvalId, envelopeId: String(env.id), threadId: String(env.threadId ?? ''), peer: String(env.fromDeviceId ?? ''),
      fromDeviceId: String(env.fromDeviceId ?? ''), actor: String(env.from ?? env.fromDeviceId ?? ''),
      status: 'pending', ok: true, created: true, type: cardType,
      exceptionFlags: hit ? [hit] : [],
      note: `approval card created (${cardType}${hit ? ', flag=' + hit : ''})`,
    })
    return { action: 'hold', approvalId, created: true, dedup: false }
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
  function classifyEnvelope(env, threadInitiator, rowInitiatorDeviceId = null, selfDeviceId = null, exceptionFlags = undefined) {
    const flags = resolveExceptionFlags(exceptionFlags)
    for (const f of flags) {
      if (env?.[f] === true || env?.[f] === 'true') return 'request'
    }
    return 'flow'
  }

  /** Record a human/system decision. Valid transitions only; never throws. */
  function decide(approvalId, decision, { via = 'ui', reason: decidedReason = null } = {}) {
    const aid = String(approvalId ?? '')
    const rejectDecision = (reason, rec = null) => {
      emit('warn', 'approval_decide_rejected', {
        approvalId: aid, decision: String(decision ?? ''), actor: String(via).slice(0, 40), via: String(via).slice(0, 40),
        reason, ok: false, status: rec?.status ?? null,
        envelopeId: rec?.envelopeId ?? null, threadId: rec?.threadKey ?? null,
        note: `approval decide rejected: ${reason}`,
      })
      return { ok: false, reason }
    }
    if (!APPROVAL_STATUSES.includes(decision) || decision === 'pending') {
      return rejectDecision(`unknown decision '${String(decision)}'`)
    }
    const state = readSafe()
    const rec = state.approvals[aid]
    if (!rec || typeof rec !== 'object') return rejectDecision(`approval '${aid}' not found`)
    // r27（2026-12-30 用户裁定「拒绝就是拒绝，无批准放行通道」）：两类卡没有
    // 可批准态——①data_share（信封显式 outside_workspace_data：请求涉及工作区外
    // 数据）；②围栏知情卡（threadKey 'fence:' 前缀：FS_SANDBOX_DENIED /
    // a2a-fence deny 的可视化）。approved 迁移对它们在引擎层硬拦（UI 按钮同步
    // 隐藏，lib/client.js ApprovalCard/fallbackApprovalCard）；拒绝/过期/取消
    // 语义不变（closing 路径照旧归档信封 + 对端终态标注）。
    if (decision === 'approved') {
      const fenceCard = String(rec.threadKey ?? '').startsWith('fence:')
      if (fenceCard || rec.type === 'data_share') {
        return rejectDecision(fenceCard
          ? '围栏知情卡仅承载知情（越界尝试已被拦截未执行），没有可批准态'
          : '该请求声明涉及工作区外数据——按隔离裁定没有批准通道，仅可拒绝', rec)
      }
    }
    const from = rec.status
    const allowed =
      (from === 'pending' && ['approved', 'rejected', 'cancelled', 'expired'].includes(decision)) ||
      (from === 'approved' && decision === 'revoked')
    if (!allowed) {
      return rejectDecision(`cannot move approval from '${from}' to '${decision}'`, rec)
    }
    rec.status = decision
    if (APPROVAL_CLOSING_DECISIONS.includes(decision)) {
      rec.archivedEnvIds = approvalEnvelopeIds(rec)
    }
    rec.decidedAt = nowIso()
    rec.decidedVia = String(via).slice(0, 40)
    if (decidedReason != null) rec.reason = String(decidedReason).slice(0, 200)
    writeSafe(state)
    console.warn(`[a2a-approvals] ${aid}: ${from} -> ${decision} (via ${rec.decidedVia})`)
    const reqMs = Date.parse(rec.requestedAt ?? '')
    const decidedMs = Date.parse(rec.decidedAt ?? '') || Date.now()
    const durationMs = Number.isFinite(reqMs) ? Math.max(0, decidedMs - reqMs) : null
    emit('info', 'approval_decided', {
      approvalId: aid, envelopeId: rec.envelopeId ?? null, threadId: rec.threadKey ?? null,
      peer: rec.fromDeviceId ?? null, fromDeviceId: rec.fromDeviceId ?? null,
      decision, from, to: decision, via: rec.decidedVia, actor: rec.decidedVia,
      approver: rec.decidedVia, scope: rec.type ?? null,
      reason: rec.reason ?? null, durationMs, ok: true, status: decision,
      note: `${from} -> ${decision} (via ${rec.decidedVia})`,
    })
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

  /** Rev.2.11 例外②——围栏拒绝事件转知情卡（2026-12-29 用户裁定；r27 收紧）：
   *  智能体尝试越界被拒（宿主 FS_SANDBOX_DENIED 或插件 pre-execute a2a-fence）
   *  时出一张卡——这是【围栏的可视化】，不是许可闸：拒绝已经发生且被拦下。
   *  r27（2026-12-30 用户裁定「拒绝就是拒绝」）：本卡没有可批准态——decide()
   *  对 fence 卡拒绝 approved 迁移（见 decide() 硬拦），用户只能拒绝/到期归档。
   *  同一 thread 已有 pending 围栏卡时不重复出卡（去重）。 */
  function raiseFenceCard({ threadId, sessionId, sample, ttlMs } = {}) {
    const envKey = 'fence:' + String(threadId ?? sessionId ?? 'unknown')
    sweepExpired()
    const state = readSafe()
    for (const rec of Object.values(state.approvals)) {
      if (rec?.type === 'high_risk_op' && rec?.status === 'pending' && rec?.threadKey === envKey) {
        emit('debug', 'fence_card_created', {
          approvalId: rec.approvalId, threadId: String(threadId ?? ''), sessionId: String(sessionId ?? ''),
          dedup: true, created: false, ok: true, status: 'pending', note: 'fence card already pending (deduped)',
        })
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
      summary: '围栏知情卡（仅告知，没有批准放行通道）：协作会话 ' + String(threadId ?? sessionId ?? '').slice(0, 24) + ' 内出现工作区外读写尝试，已被围栏拦截、未执行。确认后本卡归档；批准动作被隔离裁定禁止。' + (sample ? '样本：' + String(sample).replace(/\s+/g, ' ').trim().slice(0, 160) : ''),
      requestedAt: nowIso(),
      expiresAt: Date.now() + ttl,
      decidedAt: null,
      decidedVia: null,
      reason: null,
    }
    writeSafe(state)
    console.warn(`[a2a-approvals] fence card created ${approvalId} (fence denial in ${String(threadId ?? sessionId ?? '?').slice(0, 24)}) — visualization only, no approval channel`)
    emit('warn', 'fence_card_created', {
      approvalId, threadId: String(threadId ?? ''), sessionId: String(sessionId ?? ''),
      actor: 'fs-sandbox', created: true, dedup: false, ok: true, status: 'pending',
      reason: 'fence_denial', note: 'fence violation card (visualization, no approval channel)',
    })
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
    // 同一 request 重复入站（对端重发）不重复出卡——只对【pending】卡去重。
    // P0-2：closed 卡（已批/已拒/过期）命中旧实现会直接返回旧卡 → 重发同一
    // request 无法再出卡（人类无面可批）；closed 不归并，允许重新出 pending 卡。
    for (const rec of Object.values(state.approvals)) {
      if (rec?.type === 'pairing' && rec?.status === 'pending' && rec?.pairing?.requestId === requestId) {
        emit('debug', 'approval_card_created_pairing', {
          approvalId: rec.approvalId, requestId: String(requestId), deviceId: String(deviceId), peer: String(deviceId),
          excluded: true, existed: true, dedup: true, created: false, ok: true, status: 'pending',
          note: 'pairing card already pending (deduped)',
        })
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
    emit('info', 'approval_card_created_pairing', {
      approvalId, requestId: String(requestId), deviceId: String(deviceId), peer: String(deviceId),
      actor: name, fp: fpHex, created: true, dedup: false, ok: true, status: 'pending',
      note: `pairing card created (request ${String(requestId)} from ${name} fp=${fpHex.slice(0, 8)}…)`,
    })
    return { ok: true, approvalId, record: state.approvals[approvalId] }
  }

  /** Read one approval record by approvalId (no side effects). */
  function getApproval(approvalId) {
    const state = readSafe()
    const rec = state.approvals[String(approvalId ?? '')]
    return (rec && typeof rec === 'object') ? rec : null
  }

  /** Startup stale-card cleanup (P0-2): pairing cards still pending whose
   *  request is no longer present in the pairing state ledger (e.g. the
   *  pending state file was lost/reset or TTL-lapsed) can never be routed —
   *  expire them so the workbench does not show dead approval cards.
   *  `liveRequestIds` = Set/array of requestId currently pending/decided. */
  function expireOrphanPairingCards(liveRequestIds = [], decidedMap = null) {
    const live = new Set((liveRequestIds ?? []).map(String))
    const decided = (decidedMap && typeof decidedMap === 'object') ? decidedMap : null
    const state = readSafe()
    let changed = 0
    let reconciled = 0
    let expired = 0
    const settledIds = []
    for (const rec of Object.values(state.approvals)) {
      if (!rec || rec.type !== 'pairing' || rec.status !== 'pending') continue
      const rid = String(rec.pairing?.requestId ?? '')
      if (decided && rid && Object.prototype.hasOwnProperty.call(decided, rid)) {
        // 配对账本已裁决但卡仍 pending（崩溃窗口）：补迁移到对应终态，不误判过期
        const approved = decided[rid] === true
        rec.status = approved ? 'approved' : 'rejected'
        rec.decidedAt = nowIso()
        rec.decidedVia = 'reconcile'
        rec.reason = 'reconciled with pairing ledger decision after restart'
        changed += 1
        reconciled += 1
        settledIds.push(`${rec.approvalId}:${rec.status}`)
        continue
      }
      if (rid && live.has(rid)) continue
      rec.status = 'expired'
      rec.decidedAt = nowIso()
      rec.decidedVia = 'system'
      rec.reason = 'stale pairing request (no matching pending request after restart)'
      changed += 1
      expired += 1
      settledIds.push(`${rec.approvalId}:expired`)
    }
    if (changed) {
      writeSafe(state)
      emit('info', 'approval_reconciled', {
        ok: true, status: 'reconciled', count: changed, reconciled, expired,
        note: `reconciled=${reconciled} expired=${expired} stale pairing card(s)`,
        settled: settledIds.slice(0, 20),
      })
    }
    return changed
  }

  /** Cheap change stamp for the ledger file (mtimeMs:size). Consumers cache
   *  derived views (e.g. closed envelope ids) on this without re-parsing. */
  function ledgerStamp() {
    try {
      const st = statSync(fileOf())
      return `${st.mtimeMs}:${st.size}`
    } catch { return 'missing' }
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

  /** Peer terminal annotation for a thread → close its still-pending local cards
   *  (expired peer terminal → expired; aborted/rejected → rejected) so the
   *  workbench does not keep dead cards and inbox holding can drain. */
  function closePendingForThread(threadKey, state = 'aborted', reason = 'peer terminal annotation', { via = 'peer_annotation' } = {}) {
    const tid = String(threadKey ?? '')
    if (!tid) return []
    const decision = String(state) === 'expired' ? 'expired' : 'rejected'
    const closed = []
    let pending = []
    try { pending = listApprovals().pending ?? [] } catch { pending = [] }
    for (const rec of pending) {
      if (!rec || rec.type === 'pairing') continue
      if (String(rec.threadKey ?? '') !== tid) continue
      const r = decide(rec.approvalId, decision, { via, reason })
      if (r.ok) closed.push(String(rec.approvalId))
    }
    return closed
  }

  return {
    evaluateInboundEnvelope,
    createPairingCard,
    raiseFenceCard,
    decide,
    getApproval,
    expireOrphanPairingCards,
    listApprovals,
    pendingCount,
    hasPendingFor,
    sweepExpired,
    closePendingForThread,
    ledgerStamp,
  }
}
