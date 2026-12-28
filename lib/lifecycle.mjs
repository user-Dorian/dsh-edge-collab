// Thread/task lifecycle state machine (2026-12-15 协作场景三要素裁决, a2a-visibility-design §7 ②).
//
// States: open（进行中）→ done（完成）/ expired（过期）/ aborted（中止）.
// Terminal = anything !== 'open'. 终态判据 = 「不再产生任何自动信封」:
//   - terminal threads are never auto-nudged by the inbox poller;
//   - the outstanding watchdog stops counting (and is cleared);
//   - the terminal annotation envelope is sent exactly once at close time.
//
// 防循环双闸（both enforced by the plugin, never by model willpower）:
//   ① thread-level maxRounds (default 3): every INCOMING envelope that would
//      trigger an auto-reply counts one round; exceeding the cap expires the
//      thread instead of nudging (双方收到终态标注, poller 永不再 nudge).
//   ② per-task TTL (default 10 min) + outstanding-poll watchdog: a thread with
//      an unanswered outbound expires when the poller has watched it idle for
//      maxRounds poll cycles (peer shown idle via its pipeline mirror) or when
//      its absolute TTL runs out — whichever comes first.
//
// PURE module: no I/O, no network, no dsh imports — the plugin persists the
// entries and this module owns the transitions. Unit-tested standalone.

export const THREAD_STATES = ['open', 'done', 'expired', 'aborted']
export const TERMINAL_STATES = ['done', 'expired', 'aborted']

export const DEFAULT_MAX_ROUNDS = 3
export const DEFAULT_TTL_MS = 10 * 60_000
// Peer-unknown grace window (2026-12-21 韧性改造): when the peer's pipeline
// mirror is unreachable/stale (peer paused or waking up) the watchdog does NOT
// bill idle rounds — it grants this bounded grace before declaring the wait
// dead, so a peer that is mid-restart is not raced to expiry at ~80s.
export const MAX_UNKNOWN_GRACE_MS = 5 * 60_000

const isFiniteMs = (v) => Number.isFinite(Number(v)) && Number(v) > 0

/** A thread is terminal when its state is done/expired/aborted. */
export function isTerminal(entry) {
  return Boolean(entry) && TERMINAL_STATES.includes(entry.state)
}

/**
 * Normalize one persisted entry to the current schema (2026-12-15): legacy
 * rows ({sessionId, updatedAt} routing registry) migrate to state 'open' with
 * defaults — old data never blocks the state machine.
 */
export function normalizeEntry(raw, { maxRounds = DEFAULT_MAX_ROUNDS, ttlMs = DEFAULT_TTL_MS } = {}) {
  const src = (raw && typeof raw === 'object') ? raw : {}
  const state = THREAD_STATES.includes(src.state) ? src.state : 'open'
  const cap = isFiniteMs(src.maxRounds) ? Math.max(1, Math.floor(Number(src.maxRounds))) : maxRounds
  const ttl = isFiniteMs(src.ttlMs) ? Number(src.ttlMs) : ttlMs
  return {
    sessionId: typeof src.sessionId === 'string' ? src.sessionId : (src.sessionId ?? null),
    state,
    // thread direction (specs/012 §1, 2026-12-22): 'self' = we sent the first
    // message of this thread, 'peer' = the peer did. Legacy rows without the
    // field normalize to null — the dual-view panels treat null as unknown and
    // fall back to ledger evidence; the field never flips after it is set.
    initiator: src.initiator === 'self' || src.initiator === 'peer' ? src.initiator : null,
    rounds: Number.isFinite(Number(src.rounds)) ? Math.max(0, Math.floor(Number(src.rounds))) : 0,
    maxRounds: cap,
    outstanding: (src.outstanding && typeof src.outstanding === 'object')
      ? { messageId: String(src.outstanding.messageId ?? ''), at: src.outstanding.at ?? null, toDeviceId: src.outstanding.toDeviceId ?? null, toName: src.outstanding.toName ?? null }
      : null,
    outstandingPolls: Number.isFinite(Number(src.outstandingPolls)) ? Math.max(0, Math.floor(Number(src.outstandingPolls))) : 0,
    // peer-unknown grace tracking (2026-12-21): legacy rows without these
    // fields normalize to 0/null — the grace window simply starts fresh.
    unknownPolls: Number.isFinite(Number(src.unknownPolls)) ? Math.max(0, Math.floor(Number(src.unknownPolls))) : 0,
    unknownSince: typeof src.unknownSince === 'string' ? src.unknownSince : null,
    peerDeviceId: typeof src.peerDeviceId === 'string' ? src.peerDeviceId : (src.peerDeviceId ?? null),
    peerName: typeof src.peerName === 'string' ? src.peerName : (src.peerName ?? null),
    subjectHint: typeof src.subjectHint === 'string' ? src.subjectHint : null,
    taskStartedAt: src.taskStartedAt ?? null,
    lastActivityAt: src.lastActivityAt ?? src.updatedAt ?? null,
    closedAt: src.closedAt ?? null,
    closedReason: src.closedReason ?? null,
    ttlMs: ttl,
  }
}

/**
 * Gate ① — an INCOMING envelope arrived on an open thread: count the round.
 * Returns { entry, expired, reason }. expired=true ⇒ the caller must close the
 * thread as 'expired' (and must NOT nudge).
 */
export function bumpIncomingRound(entry, now = Date.now()) {
  const e = { ...entry }
  e.rounds = (e.rounds ?? 0) + 1
  e.lastActivityAt = new Date(now).toISOString()
  if (e.rounds > e.maxRounds) {
    return { entry: e, expired: true, reason: `round cap reached (${e.rounds - 1}/${e.maxRounds} auto-reply rounds used; the ${e.rounds}th incoming envelope exceeds the thread cap)` }
  }
  return { entry: e, expired: false, reason: null }
}

/** Record an unanswered outbound on an open thread (watchdog basis). */
export function armOutstanding(entry, { messageId, at, toDeviceId = null, toName = null }, now = Date.now()) {
  const e = { ...entry }
  e.outstanding = { messageId: String(messageId ?? ''), at: at ?? new Date(now).toISOString(), toDeviceId, toName }
  e.outstandingPolls = 0
  e.unknownPolls = 0 // a freshly armed wait starts with a clean unknown-grace window
  e.unknownSince = null
  // top-level peer identity survives close (panel badge attribution after done/
  // expired/aborted — outstanding is wiped at close but the thread must still
  // map to its contact)
  e.peerDeviceId = toDeviceId ?? e.peerDeviceId ?? null
  e.peerName = toName ?? e.peerName ?? null
  e.taskStartedAt = e.taskStartedAt ?? e.outstanding.at
  e.lastActivityAt = e.outstanding.at
  return e
}

/** An incoming envelope arrived — the outstanding wait is over. */
export function clearOutstanding(entry) {
  const e = { ...entry }
  e.outstanding = null
  e.outstandingPolls = 0
  e.unknownPolls = 0
  e.unknownSince = null
  return e
}

/**
 * Gate ② — one poll tick on an OPEN thread. With an unanswered outbound the
 * peer signal is THREE-state (2026-12-21 韧性改造, backwards compatible):
 *   peerBusy=true    mirror explicitly running/queued → live collaborator,
 *                    defer the count AND reset the unknown-grace window;
 *   peerUnknown=true mirror unreachable/stale/paused → the peer may be waking
 *                    up: ALSO defer billing, but accrue a bounded grace window
 *                    (unknownSince + unknownPolls); past MAX_UNKNOWN_GRACE_MS
 *                    the thread expires with the honest "peer unreachable"
 *                    reason instead of a false "idle" verdict;
 *   both false       mirror explicitly idle → the peer is truly idle: bill one
 *                    watchdog round as before (真闲着才计费判死).
 * Without an outstanding (ball in our court, model went silent) only the
 * absolute TTL applies — no poll-round judgement, no nudge interference.
 * Expire when: unknown grace exhausted OR outstandingPolls >= maxRounds OR the
 * absolute TTL runs out (兜底, always first in line). Returns { entry, expired, reason }.
 */
export function pollOutstanding(entry, now = Date.now(), { peerBusy = false, peerUnknown = false } = {}) {
  const e = { ...entry }
  if (isTerminal(e)) return { entry: e, expired: false, reason: null }
  e.lastActivityAt = e.lastActivityAt ?? e.outstanding?.at ?? null
  // absolute TTL backstop (兜底) runs for every open thread regardless of
  // outstanding/peer liveness — a task cannot linger open forever
  const startedMs = Date.parse(e.taskStartedAt ?? e.outstanding?.at ?? '') || 0
  if (startedMs && now - startedMs > e.ttlMs) {
    return { entry: e, expired: true, reason: `task TTL exceeded (${Math.round((now - startedMs) / 1000)}s > ${Math.round(e.ttlMs / 1000)}s without completion)` }
  }
  if (!e.outstanding) return { entry: e, expired: false, reason: null }
  if (peerUnknown) {
    e.unknownPolls = (e.unknownPolls ?? 0) + 1
    const sinceMs = Date.parse(e.unknownSince ?? '') || 0
    if (!sinceMs) e.unknownSince = new Date(now).toISOString()
    if (now - (sinceMs || now) >= MAX_UNKNOWN_GRACE_MS) {
      return { entry: e, expired: true, reason: `peer unreachable for ~${Math.round(MAX_UNKNOWN_GRACE_MS / 60_000)} min — likely paused or restarting; resume the peer and resend` }
    }
    return { entry: e, expired: false, reason: null }
  }
  if (peerBusy) {
    // live collaborator — defer AND reset the unknown grace (peer demonstrably alive)
    e.unknownPolls = 0
    e.unknownSince = null
    return { entry: e, expired: false, reason: null }
  }
  // explicitly idle mirror — bill as before
  e.unknownPolls = 0
  e.unknownSince = null
  e.outstandingPolls = (e.outstandingPolls ?? 0) + 1
  if (e.outstandingPolls >= e.maxRounds) {
    return { entry: e, expired: true, reason: `peer never replied — poller declared the task dead after ${e.outstandingPolls} idle poll rounds (${Math.round((now - (Date.parse(e.outstanding.at) || now)) / 1000)}s since the outbound)` }
  }
  return { entry: e, expired: false, reason: null }
}

/**
 * 回执即收尾 (2026-12-20 用户裁决「进行中 0/3 天书」修复): an OPEN thread with
 * NO pending outbound whose activity has been quiet for QUIET_CLOSE_MS is
 * converged — every receipt we waited for has arrived (outstanding was cleared
 * by the incoming handler) and nothing new is owed either way. Such a thread
 * closes as 'done' instead of idling until the TTL expires it as 'expired'
 * (done beats expired for a conversation that actually settled).
 * Caller-side gate: NEVER quiet-close while one of our own turns is in flight —
 * a running turn may still dispatch a reply that re-arms the wait.
 * PURE: returns { close, reason } — persistence and terminal side effects stay
 * with the host module (terminateThread keeps its single-close-path role).
 */
export const QUIET_CLOSE_MS = 90_000
export function quietCloseCheck(entry, now = Date.now()) {
  if (!entry || entry.state !== 'open') return { close: false, reason: null }
  if (entry.outstanding) return { close: false, reason: null } // awaiting the peer — watchdog keeps counting
  const base = Date.parse(entry.lastActivityAt ?? entry.taskStartedAt ?? '') || 0
  if (!base) return { close: false, reason: null } // never dated → not judgeable, leave open
  if (now - base < QUIET_CLOSE_MS) return { close: false, reason: null }
  return {
    close: true,
    reason: `receipts settled with no pending outbound — quiet ${Math.round((now - base) / 1000)}s since last activity (回执即收尾)`,
  }
}

/**
 * Close a thread. Idempotent: an already-terminal thread keeps its FIRST
 * terminal verdict (a task_done arriving on an expired thread does not flip it;
 * the terminal annotation is sent at most once — 终态判据=不再产生任何自动信封).
 */
export function closeThread(entry, state, reason = null, now = Date.now()) {
  if (!TERMINAL_STATES.includes(state)) throw new Error(`closeThread: state '${String(state)}' is not terminal`)
  if (isTerminal(entry)) return { entry, changed: false }
  const e = { ...entry, state, closedAt: new Date(now).toISOString(), closedReason: reason ? String(reason).slice(0, 300) : null }
  e.outstanding = null
  e.outstandingPolls = 0
  e.unknownPolls = 0 // terminal = watchdog fully stops counting (unknown grace included)
  e.unknownSince = null
  return { entry: e, changed: true }
}

/** Panel-facing projection (badge + 轮次计数 2/3). */
export function describeThread(entry) {
  const e = entry ?? {}
  return {
    state: e.state ?? 'open',
    initiator: e.initiator === 'self' || e.initiator === 'peer' ? e.initiator : null,
    rounds: Math.min(e.rounds ?? 0, e.maxRounds ?? DEFAULT_MAX_ROUNDS),
    maxRounds: e.maxRounds ?? DEFAULT_MAX_ROUNDS,
    outstanding: Boolean(e.outstanding),
    peerDeviceId: e.peerDeviceId ?? e.outstanding?.toDeviceId ?? null,
    peerName: e.peerName ?? e.outstanding?.toName ?? null,
    subjectHint: e.subjectHint ?? null,
    taskStartedAt: e.taskStartedAt ?? null,
    lastActivityAt: e.lastActivityAt ?? null,
    closedAt: e.closedAt ?? null,
    closedReason: e.closedReason ?? null,
  }
}
