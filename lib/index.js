// ── @local/dsh-edge-collab — 端侧智能体协作（specs/002-2 Rev.2.5l 本地化）──
//
// 独立包，不依赖/不改动旧两包（a2a-dsh-collab-host / a2a-dsh-collab，管沙箱间
// 协作场景）。Rev.2.5l 终裁：本包与沙箱零耦合——数据层全部本地化：
//   - 信封/账本 = ~/.dsh/a2a-data/ 本地文件（inbox/.processed/sent/outbox/
//     pipeline 子目录），读写走 node:fs，不经任何远端文件面
//   - 联系人簿 = ~/.dsh/a2a-contacts.json（选型 7）
//   - 线程账本 = ~/.dsh/a2a-threads.json schemaVer:2（旧行不迁移，沙箱场景归旧包）
//   - 实体账本 = ~/.dsh/a2a-state.json（selfDeviceId + Atlas 专属会话钉存 +
//     对外工作区占位，Rev.2.5n——账本/履历/工作区三者同属 Atlas 实体）
//   - 身份语义 = 设备/智能体身份（§2.6 身份锚定）；旧信封的 from-* 实体字段
//     命名退役，全链改用 fromDeviceId / toDeviceId /
//     initiatorDeviceId / selfDeviceId / peerDeviceId
//   - Atlas 专属会话（Rev.2.5n）：插件启用时幂等 ensure，sessionId 钉存
//     a2a-state.json 跨重启复用；标题=displayName（R10 改名联动）；首行点击
//     openSession 的目标=且只是这个会话；poller 自动流与用户直驱发言都路由
//     进它——一个会话=Atlas 完整履历，不再另开应答会话
//
// 包内通道：审批闸（选型 5）+ 20s 收件箱 poller + sessionController nudge +
// UI RPC 面（directory/threadIndex/thread/…/atlasSession，browser half 经
// typert）。七工具（a2a_send 等）属沙箱场景，留在旧包——本包无 tools.register。
//
// 信封（本地文件，JSON）：{id, threadId, from, fromDeviceId, to, toDeviceId,
// subject, body, role?, replyTo?, attachments?, noReply?, ts}
//
// Config: { selfName, displayName?, approvalGate?: 'on'|'off', peer? }.

import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
// Thread/task lifecycle state machine (2026-12-15 协作三要素 ②): pure
// transitions live in ./lifecycle.mjs (unit-tested standalone); THIS module
// only consumes the normalized entry view for the queueList aggregation
// (read-only) — legacy routing rows migrate to state 'open' on read.
import {
  normalizeEntry, isTerminal, describeThread,
  DEFAULT_MAX_ROUNDS, DEFAULT_TTL_MS,
} from './lifecycle.mjs'
// Approval engine (P1 of 002-2, 选型 5): the single authorization choke point
// for the collaboration lane (§2.6 migration reserve #3). Interface only —
// the poller consumes verdicts, the panel records decisions; neither touches
// the ledger layout or the classification rule directly.
import { createApprovalEngine, APPROVAL_UI_DECISIONS, APPROVAL_CLOSING_DECISIONS } from './approval-engine.mjs'
// P3 edge modules (contracts-p3 §1–§4): wiring + the four contract modules.
// Interface/impl split per §2.6 #1 — the gateway swap replaces edge-services
// internals, never these call sites.
import { createEdgeServices } from './edge-services.mjs'
import { unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// Engine instance (ledger <dataDir>/a2a-approvals.json) is created per-plugin
// in the constructor since P3: the ledger must follow the configurable data
// root (dual-instance support, acceptance a) instead of a process-wide home
// path. Interface/impl split per §2.6 #1 — swapping this factory for a
// gateway RPC client later touches only that one line.

// 插件版本（AgentCard.version / discovery 载荷 pluginVer 数据源；读不到=诚实
// '0.0.0'，不猜）
let PLUGIN_VERSION = '0.0.0'
try {
  const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
  PLUGIN_VERSION = String(JSON.parse(readFileSync(pkgPath, 'utf8')).version ?? '0.0.0') || '0.0.0'
} catch { /* version stays unknown-honest */ }

// ── 本地数据层（Rev.2.5l：全部落在插件本地数据目录，node:fs 直读直写）──────
// 路径在每次调用时解析（USERPROFILE 运行期可能变化——tests swap homes；与
// readAgentSessionsSafe 先例同口径，stale capture 会叉出双账本）。
// P3 双实例支撑（验收 a）：数据根 config 可覆盖（dataDir，patch 注入）——
// 同机双实例各自隔离全部账本；缺省 = ~/.dsh（单实例行为零变化）。
function dshHome() {
  return process.env.USERPROFILE || process.env.HOME || '.'
}
let DATA_DIR_OVERRIDE = null // constructor 里由 cfg.dataDir 设置（绝对路径）
function baseDir() {
  return DATA_DIR_OVERRIDE ?? join(dshHome(), '.dsh')
}
function dataDir() {
  return join(baseDir(), 'a2a-data')
}
function inboxDir() {
  return join(dataDir(), 'inbox')
}
function processedDir() {
  return join(dataDir(), 'inbox', '.processed')
}
function sentDir() {
  return join(dataDir(), 'sent')
}
// outbox = 待转发队列（Rev.2.5l ⑤ 沙箱结合未决策；P3 LAN 数据面接通后由
// 数据面消费投递并对端回报读状态——在此之前队列里的信封=已记账未投递）。
function outboxDir() {
  return join(dataDir(), 'outbox')
}
function pipelineFile() {
  return join(dataDir(), 'pipeline', 'pipeline.json')
}

function nowIso() {
  return new Date().toISOString()
}

/** List one local box (JSON envelope files only). Missing dir = empty box,
 *  never an error — a fresh install has no directories yet. */
function listBox(dir) {
  let names = []
  try {
    names = readdirSync(dir)
  } catch { /* missing/unreadable box = empty */ }
  return names.filter((n) => typeof n === 'string' && n.endsWith('.json') && !n.startsWith('.'))
}

/** Read+parse one envelope file. Returns null on any failure (malformed
 *  envelope files render as absent, not as errors). */
function readEnvelope(dir, name) {
  try {
    const m = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    return (m && typeof m === 'object') ? m : null
  } catch { return null }
}

/** Write one envelope file (mkdir -p; ledger writes never throw to callers —
 *  honest errors are thrown only on the user-facing send paths). */
function writeEnvelope(dir, name, envelope) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), JSON.stringify(envelope, null, 2))
}

/** Move one envelope file into .processed (the consume path). Best-effort:
 *  returns true only when the file really left the inbox root. */
function archiveEnvelope(dir, name) {
  try {
    mkdirSync(processedDir(), { recursive: true })
    renameSync(join(dir, name), join(processedDir(), name))
    return true
  } catch { return false }
}

// ── 实体账本 ~/.dsh/a2a-state.json（Rev.2.5n）─────────────────────────────
// { schemaVer, selfDeviceId, displayName, atlasSessionId, atlasSessionCwd,
//   atlasWorkspaceId, atlasWorkspace, updatedAt }
// selfDeviceId：本机设备身份（首次使用生成，独立于插件实例持久化——§2.6 #2
// 身份锚定，未来网关可接管）。atlasSessionId：Atlas 专属会话钉存（跨重启
// 复用）。atlasWorkspaceId/atlasSessionCwd：专属会话的工作区锚（workspaceId
// 优先，cwd 为无 registry 时的回退——同组才可被首行 openSession 导航达）。
// atlasWorkspace：对外工作区占位（Q5 路径待用户值，P3 落地——禁猜，不填默认值）。
const STATE_SCHEMA_VER = 1

const stateFile = () => join(baseDir(), 'a2a-state.json')

function readStateSafe() {
  try {
    const raw = JSON.parse(readFileSync(stateFile(), 'utf8'))
    return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {}
  } catch { return {} }
}

function writeStateSafe(state) {
  try {
    mkdirSync(dirname(stateFile()), { recursive: true })
    writeFileSync(stateFile(), JSON.stringify({ ...state, schemaVer: STATE_SCHEMA_VER, updatedAt: nowIso() }, null, 2))
  } catch (err) {
    console.warn('[a2a-edge-collab] state ledger write failed:', err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120))
  }
}

/** Ensure the device identity exists. Idempotent; never throws. */
function ensureState() {
  const st = readStateSafe()
  if (typeof st.selfDeviceId === 'string' && st.selfDeviceId.length >= 8) return st
  st.selfDeviceId = 'dev-' + randomUUID().replace(/-/g, '').slice(0, 24)
  writeStateSafe(st)
  console.warn('[a2a-edge-collab] device identity created: ' + st.selfDeviceId)
  return st
}

/** 我方侧显示名（D4/R10）：config.displayName，trim+20 字符截断，缺省 Atlas。 */
function displayNameOf(cfg) {
  return String(cfg?.displayName ?? 'Atlas').trim().slice(0, 20) || 'Atlas'
}

/** UI 工作区锚（Rev.2.5n 实测补正）：会话按 cwd 分组呈现——服务端默认 cwd
 *  建的会话会落进另一个工作区组，首行点击 openSession 无法跨组导航（实测
 *  18961 实例）。锚定=最近活跃可见非空白会话的 cwd（确定性推导，非猜值；
 *  无可见会话=null → 服务端默认）。结果钉存 a2a-state.json（atlasSessionCwd），
 *  跨重启保持同一工作区归属。 */
function uiWorkspaceCwdOf(items) {
  const rows = (Array.isArray(items) ? items : [])
    .filter((r) => r && r.blank === false && typeof r.cwd === 'string' && r.cwd)
    .sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))
  return rows[0]?.cwd ?? null
}

// ── 联系人簿 ~/.dsh/a2a-contacts.json（选型 7）─────────────────────────────
// 键控复用 peer registry 模式：deviceId → 记录
// { deviceId, displayName, createdAt, updatedAt }。UI 联系人区的唯一真源；
// 未配对设备不进簿（P3 发现/配对落账本时才写）。threadSend 自动种条目
// （保证 E2E 联系人树可见）。
const CONTACTS_SCHEMA_VER = 1

const contactsFile = () => join(baseDir(), 'a2a-contacts.json')

function readContactsSafe() {
  try {
    const raw = JSON.parse(readFileSync(contactsFile(), 'utf8'))
    if (raw && typeof raw === 'object' && raw.contacts && typeof raw.contacts === 'object') return raw.contacts
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw // bare map tolerance (hand-edited)
  } catch { /* missing/corrupt → empty book */ }
  return {}
}

function writeContactsSafe(contacts) {
  try {
    mkdirSync(dirname(contactsFile()), { recursive: true })
    writeFileSync(contactsFile(), JSON.stringify({ schemaVer: CONTACTS_SCHEMA_VER, contacts }, null, 2))
  } catch (err) {
    console.warn('[a2a-edge-collab] contacts ledger write failed:', err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120))
  }
}

/** Seed/update one contact entry. Merge-only: displayName stays when a later
 *  send carries none. threadSend calls this so a first message makes the
 *  contact (and its thread folder) visible in the sidebar tree. */
function seedContact(deviceId, displayName = null) {
  if (!deviceId || typeof deviceId !== 'string') return
  try {
    const book = readContactsSafe()
    const prev = (book[deviceId] && typeof book[deviceId] === 'object') ? book[deviceId] : {}
    book[deviceId] = {
      ...prev,
      deviceId,
      displayName: (displayName && String(displayName).trim()) ? String(displayName).trim().slice(0, 40) : (prev.displayName ?? null),
      createdAt: prev.createdAt ?? nowIso(),
      updatedAt: nowIso(),
    }
    writeContactsSafe(book)
  } catch { /* best-effort — the send itself already succeeded */ }
}

// ── 线程账本 ~/.dsh/a2a-threads.json（schemaVer:2，Rev.2.5l）───────────────
// { schemaVer: 2, threads: { <threadKey>: entry } }。旧行（旧包 flat map，
// 沙箱场景）不迁移：首次读到 legacy 形态时备份一份后以空账本重新落地。
const THREADS_SCHEMA_VER = 2
const THREADS_BAK_SUFFIX = '.bak-edge-local-20261228'
let threadsBakDone = false

const threadsFile = () => join(baseDir(), 'a2a-threads.json')

function writeThreadsSafe(threads) {
  try {
    mkdirSync(dirname(threadsFile()), { recursive: true })
    writeFileSync(threadsFile(), JSON.stringify({ schemaVer: THREADS_SCHEMA_VER, threads, updatedAt: nowIso() }, null, 2))
  } catch { /* ledger never breaks the tool */ }
}

function readThreadsSafe() {
  try {
    const raw = JSON.parse(readFileSync(threadsFile(), 'utf8'))
    if (raw && typeof raw === 'object' && raw.threads && typeof raw.threads === 'object') return raw.threads
    // legacy bare map（旧包沙箱场景行）：不迁移、不采用。备份一次原件后以
    // 空 schemaVer:2 账本重新落地（沙箱场景归旧包，本包不读它的行）。
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && !threadsBakDone) {
      threadsBakDone = true
      try { copyFileSync(threadsFile(), threadsFile() + THREADS_BAK_SUFFIX) } catch { /* best-effort */ }
      writeThreadsSafe({})
      console.warn(`[a2a-edge-collab] legacy thread ledger backed up to ${THREADS_BAK_SUFFIX} and reset (schemaVer ${THREADS_SCHEMA_VER}; legacy-package rows stay with the legacy package)`)
      return {}
    }
  } catch { /* missing/corrupt → empty ledger */ }
  return {}
}

/** Merge-only thread ledger row write (routing/direction fields survive a
 *  re-record). First writer pins the direction (a reply arriving on a
 *  self-initiated thread must not reclassify it); subjectHint updates to the
 *  newest hint so the tree label follows the thread's latest subject. */
export function recordThread(threadKey, sessionId, initiator = null, initiatorDeviceId = null, subjectHint = null) {
  if (!threadKey || !sessionId) return
  try {
    const reg = readThreadsSafe()
    const prev = (reg[threadKey] && typeof reg[threadKey] === 'object') ? reg[threadKey] : {}
    const next = {
      ...prev,
      sessionId: String(sessionId),
      updatedAt: nowIso(),
    }
    const dir = (prev.initiator === 'self' || prev.initiator === 'peer')
      ? prev.initiator
      : (initiator === 'self' || initiator === 'peer' ? initiator : null)
    if (dir) next.initiator = dir
    // 发起者绝对身份（first writer pins, same rule as initiator）：读取方视角
    // 对账用（approval-engine classifyEnvelope）。无此字段的旧行保持单实例旧语义。
    if (initiatorDeviceId && !next.initiatorDeviceId) {
      next.initiatorDeviceId = String(initiatorDeviceId)
    }
    if (subjectHint && String(subjectHint).trim()) {
      next.subjectHint = String(subjectHint).replace(/\s+/g, ' ').trim().slice(0, 80)
    }
    reg[threadKey] = next
    writeThreadsSafe(reg)
  } catch { /* best-effort */ }
}

// ── 本地账本行（queueList/threadIndex 送达状态数据源）──────────────────────
// 旧形态来自远端 a2a 消息账本；本地化后由信封文件流派生同形行
// {messageId, threadKey, fromDeviceId, toDeviceId, subject, status, envelopeTs}
// ——聚合代码（queueList/threadIndex/方向启发式）零改动存活，纯字段改名。
// status 词汇沿用 §2.3（delivered/read/replied/failed）：
//   inbox 根 = delivered（已到达本侧、未消费）；.processed = read（已消费）；
//   sent / outbox = queued（已记账、待 P3 数据面投递——不伪造送达）。
function localLedgerRows() {
  const rows = new Map()
  const boxes = [
    [inboxDir(), 'delivered'],
    [processedDir(), 'read'],
    [sentDir(), 'queued'],
    [outboxDir(), 'queued'],
  ]
  for (const [dir, status] of boxes) {
    for (const name of listBox(dir)) {
      const m = readEnvelope(dir, name)
      const id = String(m?.id ?? '')
      if (!id || rows.has(id)) continue
      rows.set(id, {
        messageId: id,
        threadKey: (typeof m.threadId === 'string' && m.threadId) ? m.threadId : id,
        fromDeviceId: typeof m.fromDeviceId === 'string' ? m.fromDeviceId : null,
        toDeviceId: typeof m.toDeviceId === 'string' ? m.toDeviceId : null,
        subject: typeof m.subject === 'string' ? m.subject : '',
        status,
        envelopeTs: typeof m.ts === 'string' ? m.ts : null,
        createdAt: typeof m.ts === 'string' ? m.ts : null,
      })
    }
  }
  return { ok: true, rows }
}

/** Count UNREAD inbox envelopes per sender device id (panel badge data).
 *  UNREAD = envelope files still sitting in the inbox root. */
function unreadBySender() {
  const counts = {}
  for (const name of listBox(inboxDir())) {
    const m = readEnvelope(inboxDir(), name)
    const k = m?.fromDeviceId ?? '?'
    counts[k] = (counts[k] ?? 0) + 1
  }
  return counts
}

/** 本地出站（Rev.2.5l）：本侧 SENT 履历一份（时间线/回执查询数据源）+
 *  outbox 待转发一份（P3 数据面消费）。写失败原样上抛（禁静默降级）——
 *  调用方=用户可见发送路径。 */
function queueOutbound(envelope, peerTail) {
  const payload = JSON.stringify(envelope, null, 2)
  const name = `${peerTail}-${envelope.id}.json`
  writeEnvelope(sentDir(), name, envelope)
  writeEnvelope(outboxDir(), name, envelope)
  return { ok: true, name }
}

/** Archive ONE closed envelope out of the auto-reply lane: inbox → .processed.
 *  Never throws; returns {ok, reason?} for the caller to warn. */
function archiveEnvelopeById(envelopeId) {
  try {
    for (const name of listBox(inboxDir())) {
      if (!name.endsWith(`-${envelopeId}.json`)) continue
      return archiveEnvelope(inboxDir(), name)
        ? { ok: true }
        : { ok: false, reason: 'move failed' }
    }
    return { ok: false, reason: 'envelope file not found in inbox (already consumed?)' }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120) }
  }
}

/** Peer liveness TRI-STATE (kept for interface stability): with P3 edge
 *  services running the verdict comes from the discovery cache (real presence,
 *  H2 转真); without them the honest verdict stays `unknown`, never a
 *  fabricated busy/idle. (Exported for the prototype-level unit test.) */
let P3_SIGNAL_PROVIDER = null // set by the plugin when edge services are up
export function setP3SignalProvider(fn) { P3_SIGNAL_PROVIDER = fn }
export async function peerSignal(peerDeviceId, cache) {
  if (!peerDeviceId) return { busy: false, unknown: false }
  const hit = cache.get(peerDeviceId)
  if (hit && Date.now() - hit.at < 10_000) return hit.signal
  let signal
  if (P3_SIGNAL_PROVIDER) {
    try {
      const edge = P3_SIGNAL_PROVIDER()
      signal = edge?.peerSignalOf?.(peerDeviceId) ?? { busy: false, unknown: true }
    } catch { signal = { busy: false, unknown: true } }
  } else {
    signal = { busy: false, unknown: true } // edge services down — no channel
  }
  cache.set(peerDeviceId, { signal, at: Date.now() })
  return signal
}

// ── thread direction migration + dual-view index (specs/012 §1) ────────────
// Thread direction = the FIRST message's author. Judgment chain per row
// (documented heuristic order, first hit wins; each result carries its rule
// name in initiatorSource so mislabels are auditable) — unchanged semantics,
// now reading the LOCAL ledger rows (fromDeviceId):
//   ① ledger: earliest row of the SAME threadKey with a resolved
//     fromDeviceId — from === self ⇒ 'self', else 'peer';
//   ② subject-open: this row's subjectHint equals the EARLIEST subject under
//     the same key AND taskStartedAt stamps that opening send ⇒ 'self';
//   ③ subject-author (only when the key has NO same-key ledger rows): the
//     hint quotes a message authored by F (cross-key match); F !== self ⇒
//     'peer'. F === self is ambiguous → falls through;
//   ④ subject-not-opening: same-key rows exist but none resolve an author and
//     this side does NOT hold the opening subject ⇒ 'peer';
//   ⑤ default: 'self' (a registry row is normally written by our own send;
//     source marker records that this row was NOT ledger-proven).
const threadMigrationDone = new Set()

/** Aggregate ledger rows per threadKey: earliest/latest ts, earliest resolved
 *  from (by TIMESTAMP — rows arrive in arbitrary array order and some rows
 *  carry from=null), earliest subject, latest row. Mirrors queueList's
 *  byThread walk but keeps resolved-from and earliest-subject for the direction
 *  heuristics and the dual-view peer attribution. */
function aggregateLedgerThreads(rows, selfDeviceId = null) {
  const byThread = new Map()
  for (const row of rows ?? []) {
    const k = row?.threadKey ?? null
    if (!k) continue
    const ts = String(row.envelopeTs ?? row.createdAt ?? row.lastEventAt ?? '')
    const from = row.fromDeviceId ?? null
    const cur = byThread.get(k) ?? { selfDeviceId, firstTs: null, firstResolvedFrom: null, firstResolvedTs: null, firstSubject: null, firstSelfTo: null, firstSelfToTs: null, firstForeignTo: null, firstForeignToTs: null, lastTs: '', lastRow: null }
    // earliest row by ts (ties: first seen) owns firstSubject
    if (cur.firstTs === null || (ts && ts < cur.firstTs)) {
      cur.firstTs = ts || cur.firstTs
      cur.firstSubject = row.subject != null ? String(row.subject) : cur.firstSubject
    }
    // earliest RESOLVED from wins by ts, not by iteration order
    if (from && (cur.firstResolvedTs === null || (ts && ts < cur.firstResolvedTs))) {
      cur.firstResolvedFrom = from
      cur.firstResolvedTs = ts || cur.firstResolvedTs
    }
    // earliest row authored by SELF owns firstSelfTo (our send target — the
    // counterparty when the registry pin is missing or self-pointing)
    if (from && cur.selfDeviceId && from === cur.selfDeviceId && (cur.firstSelfToTs === null || (ts && ts < cur.firstSelfToTs))) {
      cur.firstSelfTo = row.toDeviceId ?? null
      cur.firstSelfToTs = ts || cur.firstSelfToTs
    }
    // earliest FOREIGN-ADDRESSED row (to = a non-self device): on peer-initiated
    // threads our replies/expiry-notices all address the counterparty even when
    // the from field was left unresolved
    const to = row.toDeviceId ?? null
    if (to && cur.selfDeviceId && String(to) !== String(cur.selfDeviceId) && (cur.firstForeignToTs === null || (ts && ts < cur.firstForeignToTs))) {
      cur.firstForeignTo = to
      cur.firstForeignToTs = ts || cur.firstForeignToTs
    }
    if (!cur.lastTs || ts >= cur.lastTs) { cur.lastTs = ts; cur.lastRow = row }
    byThread.set(k, cur)
  }
  return byThread
}

function subjectMatchesHint(hint, subject) {
  const a = String(hint ?? '').trim()
  const b = String(subject ?? '').trim()
  if (a.length < 8 || b.length < 8) return a === b && a.length > 0
  return a === b || b.startsWith(a) || a.startsWith(b)
}

function initiatorFromEvidence({ raw, threadKey, selfDeviceId, byThread, subjectAuthor }) {
  const agg = byThread.get(threadKey) ?? null
  // ① ledger: earliest row under THIS key with a resolved fromDeviceId
  if (agg?.firstResolvedFrom && selfDeviceId) {
    return { initiator: String(agg.firstResolvedFrom) === String(selfDeviceId) ? 'self' : 'peer', source: 'ledger' }
  }
  const hint = String(raw?.subjectHint ?? '').trim()
  // ② this side holds the OPENING subject AND its taskStartedAt stamps the
  //    opening send (our own outbound arm) ⇒ we wrote the opening message.
  const startedMs = Date.parse(String(raw?.taskStartedAt ?? '')) || 0
  const openingMs = Date.parse(String(agg?.firstTs ?? '')) || 0
  const openingIsOurs = startedMs > 0 && openingMs > 0 && Math.abs(startedMs - openingMs) < 5000
  if (hint && agg?.firstSubject && openingIsOurs && subjectMatchesHint(hint, agg.firstSubject)) {
    return { initiator: 'self', source: 'subject-open' }
  }
  if (!agg) {
    // ③ no same-key ledger rows: the hint quotes a message authored by F
    //    (cross-key match); F === self is ambiguous → fall through to default
    if (hint && subjectAuthor.has(hint)) {
      const from = subjectAuthor.get(hint)
      if (from && selfDeviceId && String(from) !== String(selfDeviceId)) {
        return { initiator: 'peer', source: 'subject-author' }
      }
    }
    return { initiator: 'self', source: 'default' }
  }
  // ④ same-key rows exist but none resolved an author, and this side does NOT
  //    hold the opening subject: the other side most likely wrote the opening
  if (hint && agg.firstSubject && !subjectMatchesHint(hint, agg.firstSubject)) {
    return { initiator: 'peer', source: 'subject-not-opening' }
  }
  return { initiator: 'self', source: 'default' }
}

/** One-shot per process: rows without `initiator` get one via the documented
 *  heuristic chain (reading the LOCAL ledger). Fail-open: failures are logged
 *  and skipped — the panels fall back to ledger-only views, nothing breaks. */
async function ensureThreadLedgerReady(selfName) {
  if (!selfName || threadMigrationDone.has(selfName)) return
  try {
    const reg = readThreadsSafe()
    const needsDirection = Object.entries(reg).filter(([, raw]) => !(raw && typeof raw === 'object' && (raw.initiator === 'self' || raw.initiator === 'peer')))
    if (needsDirection.length) {
      const selfDeviceId = ensureState().selfDeviceId
      const ledger = localLedgerRows()
      const rows = [...ledger.rows.values()]
      const byThread = aggregateLedgerThreads(rows, selfDeviceId)
      // subject → author (earliest resolved-from row bearing that subject)
      const subjectAuthor = new Map()
      for (const row of rows) {
        const s = String(row?.subject ?? '').trim()
        const from = row?.fromDeviceId ?? null
        if (!s || !from || subjectAuthor.has(s)) continue
        subjectAuthor.set(s, from)
      }
      for (const [k, raw] of needsDirection) {
        const v = initiatorFromEvidence({ raw, threadKey: k, selfDeviceId, byThread, subjectAuthor })
        reg[k] = { ...(reg[k] ?? {}), initiator: v.initiator, initiatorSource: v.source }
      }
      writeThreadsSafe(reg)
    }
    threadMigrationDone.add(selfName)
  } catch (err) {
    console.warn('[a2a-edge-lifecycle] thread direction pass failed:', err instanceof Error ? err.message : err)
  }
}

// ── 任务队列聚合依赖 ─────────────────────────────────────────────────────────
function threadCapConfig(cfg) {
  const cap = Number.isFinite(Number(cfg?.maxRounds)) && Number(cfg.maxRounds) >= 1 ? Math.floor(Number(cfg.maxRounds)) : DEFAULT_MAX_ROUNDS
  const ttl = Number.isFinite(Number(cfg?.taskTtlMs)) && Number(cfg.taskTtlMs) >= 30_000 ? Number(cfg.taskTtlMs) : DEFAULT_TTL_MS
  return { maxRounds: cap, ttlMs: ttl }
}

// 终态线程保留窗 (2026-12-22 终态收敛): 收口超过 7 天的终态线程不再进队列视图，
// 且在台账里物理归档（删条目；本地信封文件不动，历史仍可查）。cfg
// （terminalRetentionMs）可覆盖，下限 60s 防误配。
export const TERMINAL_RETENTION_MS = 7 * 24 * 3600 * 1000
function terminalRetentionMs(cfg) {
  const v = Number(cfg?.terminalRetentionMs)
  return Number.isFinite(v) && v >= 60_000 ? v : TERMINAL_RETENTION_MS
}

/** Physical archive of over-retention terminal threads: drops terminal
 *  entries whose closedAt/lastActivityAt is older than the retention window
 *  from the thread ledger. Delete = ledger entry only — local envelope files
 *  are untouched. Sync read-modify-write (same pattern as recordThread),
 *  idempotent by construction; unjudgeable rows are kept, never silently
 *  dropped. */
function archiveTerminalThreads(cfg, now = Date.now()) {
  const retention = terminalRetentionMs(cfg)
  const reg = readThreadsSafe()
  const keep = {}
  let archived = 0
  for (const [threadKey, raw] of Object.entries(reg ?? {})) {
    const entry = normalizeEntry(raw, threadCapConfig(cfg))
    if (!isTerminal(entry)) { keep[threadKey] = raw; continue }
    const endedMs = Date.parse(entry.closedAt ?? entry.lastActivityAt ?? '') || 0
    if (endedMs && now - endedMs > retention) { archived += 1; continue }
    keep[threadKey] = raw
  }
  if (archived > 0) {
    try {
      writeThreadsSafe(keep)
      console.warn(`[a2a-edge-lifecycle] archived ${archived} terminal thread(s) older than ${Math.round(retention / 86400_000)}d`)
    } catch { /* ledger write failure never breaks the read path */ }
  }
  return archived
}

// ── 通讯录（WebUI address book）────────────────────────────────────────────
// Host half of the dsh WebUI contacts surface. The browser half (lib/client.js)
// calls these methods through the typert gateway (ctx.remote.edgeCollab);
// the manifest they are served under lives in lib/typert.host.js. Uninstalling
// this plugin removes the sidebar button, the panel, and this service — dsh
// core carries zero contacts code.

const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'

// exported for the prototype-level tests alongside A2AContactsService
export { seedContact }

// exported for prototype-level tests (harness constructs the service with a
// stub ctx/cfg and drives the read-only aggregations directly)
export class A2AContactsService extends TypertRemoteService {
	constructor(ctx, cfg, host = null) {
		// Rev.2.6 双包并存：服务注册名用本包独立命名空间 edgeCollab——
		// 旧包 origin 版仍注册 a2aContacts，同名会撞「has been registered」。
		super(ctx, 'edgeCollab')
		this.cfg = cfg
		this.host = host // the plugin instance — live pipeline mirror state lives there
		const proto = A2AContactsService.prototype
		if (!Object.getOwnPropertyDescriptor(proto, REMOTE_METHOD_DESCRIPTOR)) {
			Object.defineProperty(proto, REMOTE_METHOD_DESCRIPTOR, {
				value: Object.freeze({
					version: 1,
					methods: Object.freeze([
						Object.freeze({ method: 'directory', invocation: Object.freeze({ kind: 'direct' }) }),
						Object.freeze({ method: 'thread', invocation: Object.freeze({ kind: 'direct' }) }),
						Object.freeze({ method: 'atlasSession', invocation: Object.freeze({ kind: 'direct' }) }),
						Object.freeze({ method: 'uiConfig', invocation: Object.freeze({ kind: 'direct' }) }),
					]),
				}),
			})
		}
	}

	/** Liveness probe for the RPC channel (no I/O). */
	async ping() {
		return 'pong'
	}

	/** 端侧 UI 配置面 (D4)：我方侧显示名 = config.displayName（缺省 'Atlas'）。
	 *  消费点：侧栏 Atlas 首行、时间线方向行（我方 → 对端）、产物卡/审计行的
	 *  我方侧、中区 Atlas 会话标题——改名一处配置全链路生效。截断 20 字符防撑爆。 */
	async uiConfig() {
		return { displayName: displayNameOf(this.cfg) }
	}

	/** Atlas 专属会话面（Rev.2.5n）：首行点击 openSession 的唯一目标。
	 *  sessionId = 幂等 ensure 的钉存会话；workspace = 对外工作区占位
	 *  （Q5 路径待用户值，P3 落地——禁猜，本地化阶段恒 null）。 */
	async atlasSession() {
		let sid = await this.host?.ensureAtlasSession?.().catch(() => null) ?? null
		const st = readStateSafe()
		if (!sid && typeof st.atlasSessionId === 'string') sid = st.atlasSessionId
		return {
			sessionId: sid,
			displayName: displayNameOf(this.cfg),
			workspace: (typeof st.atlasWorkspace === 'string' && st.atlasWorkspace) ? st.atlasWorkspace : null,
		}
	}

	/** Contact cards from the local contacts book (name/identity/relation). */
	async directory() {
		try {
			const st = ensureState()
			const selfDeviceId = st.selfDeviceId
			const unread = unreadBySender()
			const label = displayNameOf(this.cfg)
			const contacts = Object.entries(readContactsSafe()).map(([deviceId, e]) => ({
				deviceId,
				name: (e && typeof e.displayName === 'string' && e.displayName) ? e.displayName : null,
				displayName: (e && typeof e.displayName === 'string' && e.displayName) ? e.displayName : null,
				// H4 转真（P3）：在线状态 = 发现缓存真值（ONLINE=新鲜在场；
				// OFFLINE=联系人存在但不在场；edge 服务不可用=LOCAL 旧语义）。
				// M2（fresh 复审）：本服务不是插件实例——edge 在 host 上，取值走
				// this.host.edge（此前写 this.edge 恒 undefined → 恒 LOCAL，H4 未兑现）。
				status: this.host?.edge?.directoryStatusOf?.(deviceId) ?? 'LOCAL',
				trust: this.host?.edge?.pairing?.getTrust?.(deviceId) ?? null,
				kind: 'edge agent',
				template: null,
				cpuCount: null,
				memoryMB: null,
				lastActivity: (e && typeof e.updatedAt === 'string') ? e.updatedAt : null,
				relation: 'contact',
				unread: unread[deviceId] ?? 0,
			}))
			const self = {
				deviceId: selfDeviceId,
				name: this.cfg.selfName,
				displayName: label,
				status: 'LOCAL',
				kind: 'edge agent (this device)',
				template: null,
				cpuCount: null,
				memoryMB: null,
				lastActivity: null,
				relation: 'self',
				unread: 0,
			}
			return { self, contacts }
		} catch (err) {
			console.warn('[a2a-edge-contacts] directory failed:', err instanceof Error ? err.message : err)
			throw err
		}
	}

	/** One contact's full envelope trail from THIS side's local boxes
	 *  (UNREAD/ARCHIVED/SENT, ts-sorted). The outbox (pending forward queue)
	 *  is deliberately NOT a timeline source — the SENT copy already renders. */
	async thread(deviceId) {
		if (typeof deviceId !== 'string' || deviceId.length < 8) throw new Error(`thread: deviceId '${String(deviceId).slice(0, 40)}' is malformed — pick a contact from directory()`)
		const st = ensureState()
		const selfDeviceId = st.selfDeviceId
		const boxes = [
			['UNREAD', inboxDir()],
			['ARCHIVED', processedDir()],
			['SENT', sentDir()],
		]
		const messages = []
		const readErrors = []
		for (const [box, dir] of boxes) {
			for (const name of listBox(dir)) {
				const m = readEnvelope(dir, name)
				// 单个信封读取失败=记录而非吞掉（返回体 readErrors 随 RPC 透出，
				// 不让坏文件静默消失；整体时间线不受单文件拖垮）
				if (!m) {
					readErrors.push({ path: join(dir, name), status: 0, reason: 'unreadable envelope file' })
					continue
				}
				if (m.fromDeviceId === deviceId || m.toDeviceId === deviceId || m.id === deviceId) {
					messages.push({
						id: String(m.id ?? '?'),
						threadId: m.threadId ?? null,
						from: String(m.from ?? '?'),
						fromDeviceId: m.fromDeviceId ?? null,
						to: String(m.to ?? '?'),
						toDeviceId: m.toDeviceId ?? null,
						subject: String(m.subject ?? ''),
						body: String(m.body ?? ''),
						// normalize at the RPC boundary: legacy role:"human" data
						// stays untouched on disk but renders as "user" everywhere
						role: (m.role === 'human' || m.role === 'user') ? 'user' : 'agent',
						replyTo: typeof m.replyTo === 'string' ? m.replyTo : null,
						// attachment metadata must cross the RPC boundary — dropping
						// it here left file bubbles without their card (name/size/sha8)
						attachments: Array.isArray(m.attachments) ? m.attachments : [],
						ts: m.ts ?? null,
						box,
					})
				}
			}
		}
		messages.sort((a, b) => String(a.ts ?? '').localeCompare(String(b.ts ?? '')))
		return { selfDeviceId, contactDeviceId: deviceId, messages, readErrors }
	}

	/**
	 * 联系人线程 composer 发送 (Rev.2.5k, 2026-12-28 用户裁决)：用户在联系人
	 * 线程视图输入的发言 → 本侧账本落一条 user 消息（from=user-via-Atlas，
	 * SENT 目录信封文件，thread() 读 SENT 自然回到时间线=本侧右气泡）+ outbox
	 * 待转发一份（P3 LAN 数据面投递）。同时种联系人簿条目（保证 E2E 树可见）
	 * 并记线程行（initiator='self'，first writer pins）。诚实失败：本地写入
	 * 失败原样上抛（禁静默降级），UI 显示「发送失败：<原因>」。
	 */
	async threadSend(deviceId, threadKey, body, displayName = null) {
		if (typeof deviceId !== 'string' || deviceId.length < 8) throw new Error(`threadSend: deviceId '${String(deviceId).slice(0, 40)}' is malformed — pick a contact from directory()`)
		const text = String(body ?? '').trim()
		if (!text) throw new Error('threadSend: body is empty — type a message before sending')
		if (text.length > 8000) throw new Error('threadSend: body exceeds 8000 chars')
		const st = ensureState()
		const selfDeviceId = st.selfDeviceId
		const key = String(threadKey ?? '').trim()
		// m6（fresh 复审）：信封 id 用 CSPRNG（对齐审批 id 纪律；时间戳+Math.random
		// 的可预测性在 LAN 通道上就是重放/伪造辅助面）。
		const id = 'u-' + randomUUID().replace(/-/g, '').slice(0, 16)
		const envelope = {
			id,
			threadId: key || null,
			// 发送者署名 = 本侧 displayName（D4/R10）：对端摘要/nudge 里显示的是
			// 这个名字——对端模型回信的 a2a_target 用的也是它，必须能被对端
			// 联系人簿解析（P3 双实例 E2E 实测：'user-via-Atlas' 无法解析=回信
			// 滞留）。
			from: displayNameOf(this.cfg),
			fromDeviceId: selfDeviceId,
			to: (displayName && String(displayName).trim()) ? String(displayName).trim().slice(0, 40) : deviceId,
			toDeviceId: deviceId,
			subject: '',
			body: text,
			role: 'user',
			replyTo: null,
			attachments: [],
			ts: nowIso(),
		}
		const { name } = queueOutbound(envelope, deviceId.slice(-6))
		seedContact(deviceId, displayName)
		recordThread(key || id, this.host?.atlasSessionId ?? null, 'self', selfDeviceId, text.split('\n')[0])
		return { ok: true, id, threadId: envelope.threadId, name }
	}

	/**
	 * Panel-side read semantics: archive every UNREAD envelope from this
	 * contact into .processed — the consume path, so agent-side and panel-side
	 * never disagree about what is unread.
	 */
	async markThreadRead(deviceId, threadId) {
		if (typeof deviceId !== 'string' || deviceId.length < 8) throw new Error(`markThreadRead: deviceId '${String(deviceId).slice(0, 40)}' is malformed — pick a contact from directory()`)
		let moved = 0
		for (const name of listBox(inboxDir())) {
			const m = readEnvelope(inboxDir(), name)
			if (m?.fromDeviceId !== deviceId) continue
			// Two-level thread read semantics: with a threadId, only consume
			// THAT thread's envelopes (effective key = threadId ?? envelope id)
			if (typeof threadId === 'string' && threadId) {
				const key = (typeof m.threadId === 'string' && m.threadId) ? m.threadId : String(m.id ?? '')
				if (key !== threadId) continue
			}
			if (archiveEnvelope(inboxDir(), name)) moved += 1
		}
		return { contactDeviceId: deviceId, moved }
	}

	// ── 审批面 (P1 of 002-2, 选型 5)：待办块的唯一数据源与决策通道 ─────────
	// 一切授权判断只经 approval-engine（§2.6 #3 鉴权单收口）；本服务只做
	// RPC 包装 + 决策后的信封归档副作用，不含任何分级/放行逻辑。

	/** 待办块数据：pending 卡 + 已处理组（各按时间倒序）。失败显因，不静默。 */
	async approvalList() {
		const snap = this.host.approvals.listApprovals()
		return {
			selfName: this.cfg.selfName,
			badge: snap.pending.length,
			pending: snap.pending,
			closed: snap.closed.slice(0, 50), // 已处理组面板只渲染最近 50 条
		}
	}

	/** 待办块决策（P1 操作面 = 批准/拒绝/撤销（approved 卡，D5））。拒绝/过期/取消同时把该信封归档进
	 *  .processed（best-effort）——拒绝过的请求不再出现在自动车道视野里。
	 *  P3：type==='pairing' 的卡决定路由回 pairing 模块（契约 §2 decide 是
	 *  唯一入口；撤销→revoke 即吊销凭据）。 */
	async approvalDecide(approvalId, decision) {
		if (!APPROVAL_UI_DECISIONS.includes(decision)) {
			return { ok: false, reason: `decision must be one of ${APPROVAL_UI_DECISIONS.join('/')}, got '${String(decision).slice(0, 24)}'` }
		}
		const r = this.host.approvals.decide(approvalId, decision, { via: 'ui' })
		if (!r.ok) return r
		const rec = r.record
		if (rec.type === 'pairing') {
			const pr = this.host.edge?.pairingDecision(rec, decision)
			if (pr && pr.ok === false) console.warn(`[a2a-edge] pairing decision routing failed: ${pr.reason}`)
		}
		if (APPROVAL_CLOSING_DECISIONS.includes(rec.status) && rec.envelopeId) {
			const archived = archiveEnvelopeById(rec.envelopeId)
			if (!archived.ok) console.warn(`[a2a-edge-approvals] envelope archival after '${rec.status}' failed: ${archived.reason}`)
		}
		return { ok: true, record: rec }
	}

	// ── P3 发现/配对/数据面 RPC（contracts-p3 §1/§2/§4；browser half 经 typert）─

	/** 发现页数据源（资源中心「发现（附近智能体）」）：发现缓存快照 + 本侧
	 *  身份/指纹 + 每设备信任态。未配对设备只在此出现（UI 折叠计数），不进
	 *  联系人簿。 */
	async discoveryList() {
		const edge = this.host.edge
		if (!edge) return { available: false, self: null, peers: [], reason: 'edge services unavailable (check startup warnings)' }
		const snap = edge.discoverySnapshot()
		return { available: true, ...snap }
	}

	/** 发起配对（发现页行内「配对」按钮）：pairing.initiate → pair_request
	 *  经数据面 pair 端点送达对端 → 对端审批卡（指纹带外比对）。诚实失败。 */
	async pairInitiate(deviceId, purpose = 'agent collaboration on this LAN') {
		const edge = this.host.edge
		if (!edge) return { ok: false, reason: 'edge services unavailable' }
		return edge.pairInitiate(deviceId, purpose)
	}

	/** 本侧 AgentCard（资源中心「能力声明与策略」视图数据源 = 能力声明模块）。 */
	async capabilityCard() {
		const card = this.host.edge?.capability?.agentCard?.() ?? null
		return { available: Boolean(card), card, view: this.host.edge?.capability?.listView?.() ?? null }
	}

	/** Atlas 会话窗发送（P2.5 #5）：中区 composer 文本 → Atlas 专属会话
	 *  （Rev.2.5n：与 poller 自动流同一会话=完整履历）。通道 =
	 *  sessionController.prompt（既有动作面，零新协议）。
	 *  回复正文的读取接口 ❓（sessionController 消息读取未查证）——前端诚实标注。 */
	async atlasPrompt(text) {
		const t = typeof text === 'string' ? text.trim() : ''
		if (!t) return { ok: false, reason: 'empty text' }
		if (t.length > 8000) return { ok: false, reason: 'text too long (max 8000 chars)' }
		const host = this.host
		const sc = host?.sessionController
		if (!sc?.prompt) return { ok: false, reason: 'sessionController unavailable' }
		const sessionId = await host.ensureAtlasSession().catch(() => null)
		if (!sessionId) return { ok: false, reason: 'no Atlas session yet — creation failed this tick' }
		try {
			const ack = await sc.prompt({
				requestId: `a2a-atlas-${Date.now()}`,
				sessionId,
				mode: 'queue',
				content: [{ type: 'text', text: t }],
			}, AbortSignal.timeout(120_000))
			if (ack?.accepted === false) return { ok: false, reason: String(ack?.reason ?? 'prompt not accepted') }
			return { ok: true, sessionId }
		} catch (err) {
			return { ok: false, reason: String(err?.message ?? err).slice(0, 140) }
		}
	}

	// sendHuman REMOVED (2026-12-11 终裁): the agent-to-agent channel admits no
	// human sender — no composer UI on the agent lane, no user-typed envelopes
	// there. The user talks to Atlas in its dedicated session window (Rev.2.5n)
	// and to the collaboration thread via threadSend (Rev.2.5k).

	/**
	 * Peer execution-activity signal for the thread header (progress visibility).
	 * P3 转真（H2）：在线状态与最近活动 = 发现缓存 + 联系人簿时间戳；edge
	 * 服务不可用时保持诚实 unknown（不伪造）。
	 */
	async peerActivity(contactDeviceId) {
		if (typeof contactDeviceId !== 'string' || contactDeviceId.length < 8) throw new Error(`peerActivity: contactDeviceId '${String(contactDeviceId).slice(0, 40)}' is malformed`)
		const edge = this.host.edge
		if (edge?.peerActivityOf) return edge.peerActivityOf(contactDeviceId)
		return { status: 'unknown', lastActivity: null, busy: false, recent: [] }
	}

	/**
	 * Delivery status for OUR sent envelopes (panel chips). P3 转真（H1）：
	 * delivered = 数据面投递得到对端 HTTP 200 受理后写进 SENT 副本的真标记；
	 * read 语义仍留槽位（对端消费状态属对端侧账本，不越界代答）。
	 */
	async deliveryStatus(contactDeviceId, ids) {
		if (typeof contactDeviceId !== 'string' || contactDeviceId.length < 8) throw new Error(`deliveryStatus: contactDeviceId '${String(contactDeviceId).slice(0, 40)}' is malformed`)
		const wanted = (Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string' && x).slice(0, 50)
		if (!wanted.length) return { statuses: [] }
		const edge = this.host.edge
		if (edge?.deliveryStatusOf) return edge.deliveryStatusOf(contactDeviceId, wanted)
		return { statuses: wanted.map((id) => ({ id, delivered: false, read: false })) }
	}

	/** Panel RPC: our own live pipeline state (in-process event mirror, zero
	 *  model calls). The peer half of this view is a P3 LAN data plane read —
	 *  null until then. */
	async pipelineStatus(contactDeviceId) {
		const p = this.host?._pipeline
		const self = p ? { ...p, history: (p.history ?? []).slice(-8) } : null
		const unread = this.host?._unread ?? null
		return { self, peer: null, unread }
	}

	/** 任务队列聚合视图 (2026-12-21 面板新增): 遍历本侧线程台账 + 本侧管线镜像 +
	 *  本地账本行，输出每线程一条只读行 {threadKey, subject, source, status,
	 *  lastEvent, lastAt}。纯只读聚合——不干预执行顺序，零模型调用。
	 *  终态收敛 (2026-12-22): 聚合前惰性归档超 7 天终态线程（物理删台账条目），
	 *  输出再兜底过滤一次；排序分两层——待办全保留在前，终态按 lastAt 倒序填
	 *  剩余配额（cap 50 不变）。
	 *  状态映射（以台账既有字段为准）: outstanding 未送达/状态不可知 = queued;
	 *  对端管线 busy = running（本地化阶段对端信号恒 unknown → 等回执）;
	 *  outstanding 已送达且未终 = receipt; 台账终态 done/expired/aborted
	 *  沿用; outstanding 账本 failed = failed。
	 *  来源判定: 本地账本该线程最早一行的 from ≠ 本侧 → 对端来信(peer); 否则本侧
	 *  会话发起(self); 账本离线时回落台账 peer 字段。
	 *  对端三态: 复用 peerSignal 的 10s 新鲜窗单一判据——本地化阶段无对端通道，
	 *  unknown (P3 数据面未接) 的等待一律落「等回执」并在最近事件带短语
	 *  「对端恢复中」（不新增状态词）。 */
	async queueList() {
		// 方向迁移 (specs/012 §1): 先把台账补齐 initiator 字段（一次性），再做
		// 终态归档——迁移判据需要归档前仍存在的行。
		await ensureThreadLedgerReady(this.cfg.selfName)
		// 终态归档 (2026-12-22): 惰性执行——每次聚合前先把超保留窗的终态线程从
		// 台账里物理删除（30s 轮询也在调本方法，面板关着也归档），再读台账。
		try { archiveTerminalThreads(this.cfg) } catch { /* fail-open */ }
		const reg = readThreadsSafe()
		const retention = terminalRetentionMs(this.cfg)
		const now = Date.now()
		const cap = threadCapConfig(this.cfg)
		const selfDeviceId = ensureState().selfDeviceId
		// ① 双侧忙碌位: 本侧 in-process 管线镜像; 对端走 peerSignal（同一函数、
		//    同一新鲜窗判据——不造两套; 本地化阶段恒 unknown; 每个对端 id 只取一次）
		const pipe = this.host?._pipeline ?? null
		const selfBusy = Boolean(pipe && (pipe.phase === 'running' || pipe.phase === 'queued'))
		const peerIds = [...new Set(Object.values(reg ?? {})
			.map((raw) => raw?.peerDeviceId ?? raw?.outstanding?.toDeviceId ?? null)
			.filter((x) => typeof x === 'string' && x))].slice(0, 4)
		const sigCache = new Map()
		const peerSignalMap = {}
		await Promise.all(peerIds.map(async (pid) => {
			peerSignalMap[pid] = await peerSignal(pid, sigCache)
		}))
		// ② 本地账本行按 threadKey 聚合: 最早一行的 from 判发起方, 最新一行出「最近事件」;
		//    outstanding messageId 直查送达状态
		const ledger = localLedgerRows()
		const byThread = new Map()
		for (const row of ledger.rows.values()) {
			const k = row?.threadKey ?? null
			if (!k) continue
			const ts = String(row.envelopeTs ?? row.createdAt ?? row.lastEventAt ?? '')
			const cur = byThread.get(k)
			if (!cur) { byThread.set(k, { firstTs: ts, firstFrom: row.fromDeviceId ?? null, lastTs: ts, lastRow: row }); continue }
			if (ts && (!cur.firstTs || ts < cur.firstTs)) { cur.firstTs = ts; cur.firstFrom = row.fromDeviceId ?? cur.firstFrom ?? null }
			if (!cur.lastTs || ts >= cur.lastTs) { cur.lastTs = ts; cur.lastRow = row }
		}
		const OUT_LABEL = { delivered: '已送达', read: '已读', replied: '已回复', failed: '送达失败' }
		const STATE_LABEL = { done: '已完成', expired: '已过期', aborted: '已中止' }
		const items = []
		for (const [threadKey, raw] of Object.entries(reg ?? {})) {
			const entry = normalizeEntry(raw, cap)
			// 终态保留窗 (2026-12-22): 收口超 7 天的终态线程不再返回（物理归档已删,
			// 这里是写失败时的兜底过滤；无法判龄的终态行保留，不静默丢）
			if (isTerminal(entry)) {
				const endedMs = Date.parse(entry.closedAt ?? entry.lastActivityAt ?? '') || 0
				if (endedMs && now - endedMs > retention) continue
			}
			const d = describeThread(entry)
			const agg = byThread.get(threadKey) ?? null
			const peerKnown = Boolean(d.peerDeviceId || d.peerName)
			// 来源: 账本可达且有该线程行 → 按最早行的 from; 否则回落台账 peer 字段
			let source = 'self'
			if (peerKnown && !agg) source = 'peer'
			if (agg?.firstFrom && selfDeviceId && String(agg.firstFrom) !== String(selfDeviceId)) source = 'peer'
			// 状态映射
			const sig = d.peerDeviceId ? peerSignalMap[d.peerDeviceId] : null
			const peerRecovering = Boolean(sig?.unknown) // 对端通道未接（P3）→ 对端恢复中
			let status = 'queued'
			if (entry.state === 'done') status = 'done'
			else if (entry.state === 'expired') status = 'expired'
			else if (entry.state === 'aborted') status = 'aborted'
			else if (entry.outstanding) {
				if (sig?.busy) status = 'running'
				else if (peerRecovering) status = 'receipt' // 对端恢复中的等待 = 等回执（不新增状态词）
				else {
					const st = (entry.outstanding.messageId ? ledger.rows.get(entry.outstanding.messageId)?.status : null) ?? null
					if (st === 'failed') status = 'failed'
					else if (st === 'delivered' || st === 'read' || st === 'replied') status = 'receipt'
					else status = 'queued'
				}
			} else if (selfBusy) status = 'running'
			// 最近事件一行: 账本最新行（发=送达状态短语 / 收=主题截断）; 无行回落台账活动
			let lastEvent = null
			let lastAt = d.lastActivityAt ?? raw?.updatedAt ?? null
			if (agg?.lastRow) {
				const r2 = agg.lastRow
				lastAt = r2.lastEventAt ?? r2.envelopeTs ?? r2.createdAt ?? lastAt
				if (selfDeviceId && r2.fromDeviceId === selfDeviceId) lastEvent = '发 · ' + (OUT_LABEL[r2.status] ?? '已发出')
				else lastEvent = '收 · ' + String(r2.subject ?? r2.preview ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
			} else if (entry.outstanding) lastEvent = '发 · 已发出待回执' + (peerRecovering ? ' · 对端恢复中' : '')
			else if (isTerminal(entry)) lastEvent = '收口 · ' + (STATE_LABEL[entry.state] ?? entry.state)
			else lastEvent = '排队 · 待处理'
			// 投递卡住 (2026-12-21): 该线程的信封 nudge 连续超时已停自动重试 → 最近事件明示需人工
			if (this.host?._nudgeStuck?.has(threadKey)) lastEvent = String(lastEvent ?? '') + ' · 投递卡住 · 需要人工看会话'
			items.push({
				threadKey,
				subject: entry.subjectHint ?? (agg?.lastRow?.subject ? String(agg.lastRow.subject).slice(0, 80) : threadKey),
				source,
				peerDeviceId: d.peerDeviceId ?? null,
				peerName: d.peerName ?? null,
				sessionId: entry.sessionId ?? null,
				status,
				lastEvent,
				lastAt: lastAt ?? null,
			})
		}
		// 待办保底 (2026-12-22): 排序分两层——待办（queued/running/receipt + 投递
		// 卡住）全部保留在前，终态在后按 lastAt 倒序填剩余配额（总 cap 50 不变）。
		// 终态堆积时待办不再被挤出窗口。
		const QUEUE_CAP = 50
		const TODO_STATES = new Set(['queued', 'running', 'receipt'])
		const isTodoRow = (it) => TODO_STATES.has(it.status) || String(it.lastEvent ?? '').includes('投递卡住')
		const todo = []
		const closedRows = []
		for (const it of items) (isTodoRow(it) ? todo : closedRows).push(it)
		const byRecency = (a, b) => String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? ''))
		todo.sort(byRecency)
		closedRows.sort(byRecency)
		const merged = [...todo, ...closedRows.slice(0, Math.max(0, QUEUE_CAP - todo.length))]
		return {
			selfName: this.cfg.selfName,
			ledgerOk: ledger.ok,
			ledgerReason: ledger.ok ? null : ledger.reason,
			items: merged,
		}
	}

	/** 双视角会话索引 (specs/012 §1, 2026-12-22): 每线程一行 {threadKey,
	 *  initiator, peerDeviceId, peerName, subject, status, lastEvent, lastAt,
	 *  sessionId}——initiator='self' 的行供发件箱过滤，'peer' 的行供侧边栏
	 *  「智能体会话」做收件箱分组。行集合 = 线程台账 ∪ 本地账本 threadKey
	 *  （对方发起而本侧从未回过的线程只存在于账本）。
	 *  方向判定走 ensureThreadLedgerReady 的证据链（账本 from → 开题主题 →
	 *  跨键主题作者 → 兜底），完成后以台账行字段为准。
	 *  纯只读聚合——零模型调用，不干预执行顺序。 */
	async threadIndex() {
		await ensureThreadLedgerReady(this.cfg.selfName)
		try { archiveTerminalThreads(this.cfg) } catch { /* fail-open */ }
		const reg = readThreadsSafe()
		// 会话来源判据: Atlas 专属会话（Rev.2.5n 钉存，内存 pin 优先）= 'a2a'；
		// 其余 session = 'user'；无 session = null。
		const st = ensureState()
		const atlasSessionId = (typeof this.host?.atlasSessionId === 'string' && this.host.atlasSessionId)
			? this.host.atlasSessionId
			: ((typeof st.atlasSessionId === 'string' && st.atlasSessionId) ? st.atlasSessionId : null)
		const cap = threadCapConfig(this.cfg)
		const retention = terminalRetentionMs(this.cfg)
		const nowMs = Date.now()
		const selfDeviceId = st.selfDeviceId
		const pipe = this.host?._pipeline ?? null
		const selfBusy = Boolean(pipe && (pipe.phase === 'running' || pipe.phase === 'queued'))
		const ledger = localLedgerRows()
		const rows = [...ledger.rows.values()]
		const byThread = aggregateLedgerThreads(rows, selfDeviceId)
		// cross-key subject → earliest resolved author (same map the migration uses)
		const subjectAuthor = new Map()
		for (const row of rows) {
			const s = String(row?.subject ?? '').trim()
			const from = row?.fromDeviceId ?? null
			if (!s || !from || subjectAuthor.has(s)) continue
			subjectAuthor.set(s, from)
		}
		const OUT_LABEL = { delivered: '已送达', read: '已读', replied: '已回复', failed: '送达失败' }
		const STATE_LABEL = { done: '已完成', expired: '已过期', aborted: '已中止' }
		// 已知对端地址空间 = 联系人簿键集（本包的地址簿真源；未入簿的 id 视为
		// 未知地址，归属回退链照常工作）
		const knownIds = new Set(Object.keys(readContactsSafe()))
		const isSelfAddr = (v) => Boolean(v && selfDeviceId && String(v) === String(selfDeviceId))
		const addrKnown = (v) => Boolean(v && knownIds.has(String(v)))
		const items = []
		const orphanSubjects = new Set()
		for (const [threadKey, raw] of Object.entries(reg ?? {})) {
			const entry = normalizeEntry(raw, cap)
			// 终态保留窗与 queueList 同判：收口超窗的终态线程不进双视角视图
			if (isTerminal(entry)) {
				const endedMs = Date.parse(entry.closedAt ?? entry.lastActivityAt ?? '') || 0
				if (endedMs && nowMs - endedMs > retention) continue
			}
			const d = describeThread(entry)
			const agg = byThread.get(threadKey) ?? null
			// direction: migrated rows carry initiator; unmigrated ones take one
			// evidence pass here (same chain, no write — read-side tolerance)
			let initiator = entry.initiator ?? null
			let initiatorSource = typeof raw?.initiatorSource === 'string' ? raw.initiatorSource : null
			if (!initiator && selfDeviceId) {
				const v = initiatorFromEvidence({ raw, threadKey, selfDeviceId, byThread, subjectAuthor })
				initiator = v.initiator
				initiatorSource = v.source
			}
			if (!initiator) { initiator = 'self'; initiatorSource = initiatorSource ?? 'default' }
			const hint = String(raw?.subjectHint ?? '').trim()
			// cross-view dedupe anchor: a registry row with NO same-key ledger rows
			// claims its subject, so a ledger-only row bearing that subject is the
			// SAME thread
			if (hint && !agg) orphanSubjects.add(hint)
			// counterparty: registry pin first; peer-initiated rows fall back to
			// the ledger author; self-pointing / unknown-address pins fall back to
			// the target of our earliest self-authored ledger row — a thread is
			// never grouped under its own side
			let peerId = d.peerDeviceId ?? null
			if (initiator === 'peer' && agg?.firstResolvedFrom) peerId = agg.firstResolvedFrom
			if (peerId == null || isSelfAddr(peerId) || (knownIds.size > 0 && !addrKnown(peerId))) {
				peerId = agg?.firstSelfTo ?? null
			}
			if (peerId == null || isSelfAddr(peerId) || (knownIds.size > 0 && !addrKnown(peerId))) {
				peerId = agg?.firstForeignTo ?? null
			}
			// orphan-key threads (rows whose ledger threadKey differs from the
			// registry key): the counterparty is the author of the subject this row
			// quotes — only when that author is not ourselves (own-reply ambiguity)
			if (peerId == null && initiator === 'peer' && hint && subjectAuthor.has(hint)) {
				const f = subjectAuthor.get(hint)
				if (f && !isSelfAddr(f)) peerId = f
			}
			if (isSelfAddr(peerId)) peerId = null
			// status: same vocabulary as queueList (QUEUE_STATE_STYLE consumes it)
			let status = 'queued'
			if (entry.state === 'done') status = 'done'
			else if (entry.state === 'expired') status = 'expired'
			else if (entry.state === 'aborted') status = 'aborted'
			else if (entry.outstanding) {
				const st2 = (entry.outstanding.messageId ? ledger.rows.get(entry.outstanding.messageId)?.status : null) ?? null
				if (st2 === 'failed') status = 'failed'
				else if (st2 === 'delivered' || st2 === 'read' || st2 === 'replied') status = 'receipt'
				else status = 'queued'
			} else if (selfBusy) status = 'running'
			let lastEvent = null
			let lastAt = d.lastActivityAt ?? raw?.updatedAt ?? null
			if (agg?.lastRow) {
				const r2 = agg.lastRow
				lastAt = r2.lastEventAt ?? r2.envelopeTs ?? r2.createdAt ?? lastAt
				if (selfDeviceId && r2.fromDeviceId === selfDeviceId) lastEvent = '发 · ' + (OUT_LABEL[r2.status] ?? '已发出')
				else lastEvent = '收 · ' + String(r2.subject ?? r2.preview ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
			} else if (isTerminal(entry)) lastEvent = '收口 · ' + (STATE_LABEL[entry.state] ?? entry.state)
			else lastEvent = '排队 · 待处理'
			items.push({
				threadKey,
				initiator,
				initiatorSource,
				peerDeviceId: peerId ?? null,
				peerName: d.peerName ?? null,
				subject: entry.subjectHint ?? (agg?.lastRow?.subject ? String(agg.lastRow.subject).slice(0, 80) : threadKey),
				sessionId: entry.sessionId ?? null,
				sessionOrigin: entry.sessionId ? (entry.sessionId === atlasSessionId ? 'a2a' : 'user') : null,
				state: entry.state,
				status,
				lastEvent,
				lastAt: lastAt ?? null,
			})
		}
		// ledger-only threads (peer-initiated, never answered, no registry row)
		for (const [threadKey, agg] of byThread.entries()) {
			if (reg?.[threadKey]) continue
			const subj = String(agg.lastRow?.subject ?? '').trim()
			// cross-view dedupe: threads sometimes carry a registry key different
			// from their ledger threadKey — a subject already claimed by an ORPHAN
			// registry row must not surface twice
			if (subj && [...orphanSubjects].some((s) => subjectMatchesHint(s, subj))) continue
			const from = agg.firstResolvedFrom ?? null
			const initiator = (from && selfDeviceId && String(from) !== String(selfDeviceId)) ? 'peer' : 'self'
			let peerId = initiator === 'peer'
				? (from ?? agg.firstForeignTo ?? null)
				: (agg.firstSelfTo ?? agg.lastRow?.toDeviceId ?? from)
			if (isSelfAddr(peerId)) peerId = null
			const r2 = agg.lastRow
			// status from the latest row regardless of direction: failed → failed;
			// delivered/read/replied → receipt; else queued
			const st3 = typeof r2?.status === 'string' ? r2.status : null
			const status = st3 === 'failed' ? 'failed' : (st3 === 'delivered' || st3 === 'read' || st3 === 'replied') ? 'receipt' : 'queued'
			const lastAt = r2?.lastEventAt ?? r2?.envelopeTs ?? r2?.createdAt ?? agg.lastTs ?? null
			items.push({
				threadKey,
				initiator,
				initiatorSource: 'ledger-only',
				peerDeviceId: peerId ?? null,
				peerName: null,
				subject: subj || threadKey,
				sessionId: null,
				sessionOrigin: null,
				state: 'open',
				status,
				lastEvent: initiator === 'self' ? ('发 · ' + (OUT_LABEL[r2?.status] ?? '已发出')) : ('收 · ' + String(subj).replace(/\s+/g, ' ').trim().slice(0, 40)),
				lastAt,
			})
		}
		items.sort((a, b) => String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? '')))
		return {
			selfName: this.cfg.selfName,
			selfDeviceId,
			ledgerOk: ledger.ok,
			ledgerReason: ledger.ok ? null : ledger.reason,
			agentSessionIds: atlasSessionId ? [atlasSessionId] : [],
			items: items.slice(0, 200),
		}
	}
}

// ── 配置化护栏（机制审计②，cfg 优先、环境变量兜底、内建缺省）──────────────
/** A5②：Atlas 会话 create 最小间隔（ms）。 */
function replySessionCreateMinIntervalMs(cfg) {
  const v = Number(cfg?.createMinIntervalMs ?? process.env.A2A_CREATE_MIN_INTERVAL_MS)
  return Number.isFinite(v) && v >= 0 ? v : 5 * 60_000
}
/** A6：循环护栏窗口（固定 15 分钟）与触发阈值（同对端 15 分钟窗口内自动回信
 *  轮数 > N 即收敛；缺省 8）。 */
const LOOP_GUARD_WINDOW_MS = 15 * 60_000
const LOOP_GUARD_COOLDOWN_MS = 10 * 60_000
function loopGuardMaxRounds(cfg) {
  const v = Number(cfg?.loopGuardMaxRounds ?? process.env.A2A_LOOP_GUARD_MAX_ROUNDS)
  return Number.isInteger(v) && v > 0 ? v : 8
}
/** A6：护栏触发后该线程自动回信暂停时长（缺省 30 分钟）。 */
function loopGuardPauseMs(cfg) {
  const v = Number(cfg?.loopGuardPauseMs ?? process.env.A2A_LOOP_GUARD_PAUSE_MS)
  return Number.isFinite(v) && v > 0 ? v : 30 * 60_000
}

export class A2AEdgeCollabPlugin {
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.name = 'a2a-edge-collab'
    const cfg = config ?? {}
    if (!cfg.selfName) {
      throw new Error('@local/dsh-edge-collab: config requires selfName')
    }
    this.cfg = cfg
    // P3 双实例支撑（验收 a）：数据根可覆盖（patch 注入 dataDir 绝对路径）。
    // 必须在任何账本读写之前生效——下面的 ensureState / 引擎 / 边缘服务全部
    // 派生自 baseDir()。
    if (cfg.dataDir && typeof cfg.dataDir === 'string') {
      DATA_DIR_OVERRIDE = join(String(cfg.dataDir), '') // 尾部统一无斜杠语义不敏感
      mkdirSync(DATA_DIR_OVERRIDE, { recursive: true })
      console.warn('[a2a-edge-collab] dataDir override active: ' + DATA_DIR_OVERRIDE)
    }
    // 审批引擎实例（账本跟随数据根；P1/P2 行为零变化）
    this.approvals = createApprovalEngine({ ledgerFile: join(baseDir(), 'a2a-approvals.json') })
    // 设备身份（Rev.2.5l §2.6 #2）：首次启用生成并钉存 a2a-state.json。
    ensureState()
    // Atlas 对外工作区 bootstrap（Q5 结案 2026-12-28：缺省 <dataDir>/a2a-workspace，
    // cfg.workspaceRoot 可覆盖；幂等 ensure 随插件启用创建——选型 6/Rev.2.5n
    // 「账本/履历/工作区同属 Atlas 实体」）。
    this.workspaceRoot = (cfg.workspaceRoot && typeof cfg.workspaceRoot === 'string')
      ? cfg.workspaceRoot
      : join(baseDir(), 'a2a-workspace')
    try {
      mkdirSync(this.workspaceRoot, { recursive: true })
      const st = readStateSafe()
      if (st.atlasWorkspace !== this.workspaceRoot) writeStateSafe({ ...st, atlasWorkspace: this.workspaceRoot })
      console.warn('[a2a-edge-collab] atlas workspace ensured: ' + this.workspaceRoot)
    } catch (err) {
      console.warn('[a2a-edge-collab] workspace ensure failed:', err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120))
    }
    // auto-reply plumbing: the Atlas 专属会话（Rev.2.5n）是唯一的 nudge 目标
    // 与履历载体；会话 id 钉存账本跨重启复用。
    this.atlasSessionId = null
    this.seenInbox = null // null = first poll sets the baseline without nudging
    this._pollBusy = false
    // A5②：create 频率闸（同窗内最多 1 次，缺省 5 分钟；cfg/环境可调）
    this._lastReplySessionCreate = 0

    // Rev.2.5l: the seven a2a tools belong to the legacy on-prem scenario and stay in the
    // legacy package. The edge package owns the mailbox channel + approval gate + UI RPC
    // surface — no tools.register here. systemPrompt 注入同理（spec 选型 4 重写注记）。

    // 工作区注册表（可选注入）：Atlas 专属会话的落点锚（无此服务=cwd 回退）。
    try {
      ctx.inject(['workspaceRegistry'], (scope) => { this.workspaceRegistry = scope.workspaceRegistry })
    } catch { /* cwd fallback */ }
    // 通讯录 host face：browser half (lib/client.js) calls it via ctx.remote.edgeCollab
    try {
      new A2AContactsService(ctx, this.cfg, this)
    } catch (err) {
      // fail-open: the poller keeps working without the panel
      console.warn('[a2a-edge-collab] contacts service unavailable:', err instanceof Error ? err.message : err)
    }
    // auto-reply trigger: the product's own sessionController admits a queued
    // prompt into the Atlas 专属会话 when new UNREAD mail lands (Rev.2.5n：全部
    // 自动流路由进这一个会话)。Product API — no dsh source change. Absent
    // service = honest degradation (the session is ensured on injection).
    ctx.inject(['sessionController'], (scope) => {
      this.sessionController = scope.sessionController
      console.warn('[a2a-edge-collab] auto-reply: sessionController INJECTED')
      this.ensureAtlasSession().catch((e) => console.warn('[a2a-edge-collab] atlas session ensure failed on injection:', String(e?.message ?? e).slice(0, 120)))
    })
    this.autoReplyTimer = setInterval(() => { this.pollInboxNudge().catch((e) => console.warn('[a2a-edge-collab] poll tick crashed:', String(e).slice(0, 120))) }, 20_000)
    this.autoReplyTimer.unref?.()
    this._diagTicks = 0
    this.startPipelineMirror()
    // ── P3 边缘服务（发现/配对/数据面/能力，contracts-p3）────────────────────
    // fail-open：任何启动失败只 warn——P2 单机行为（本地账本/审批闸/poller）
    // 不受影响（spec 风险表崩溃缓解行姿态）。cfg.edgeServices === false = 显式
    // 关闭（单元测试/纯单机部署不占端口与组播）。
    this.edge = null
    if (cfg.edgeServices === false) {
      console.warn('[a2a-edge-collab] edge services disabled by config (single-device mode)')
    } else try {
      this.edge = createEdgeServices({
        selfName: cfg.selfName,
        pluginVer: PLUGIN_VERSION,
        dataDir: DATA_DIR_OVERRIDE ?? undefined,
        p3: {
          announceGroup: cfg.announceGroup,
          announcePort: cfg.announcePort,
          multicastTTL: cfg.multicastTTL,
          announceIntervalMs: cfg.announceIntervalMs,
          peerTtlMs: cfg.peerTtlMs,
          pairPort: cfg.pairPort,
          protoVer: cfg.protoVer,
          maxFileBytes: cfg.maxFileBytes,
          agentCardPath: cfg.agentCardPath,
          flushIntervalMs: cfg.flushIntervalMs,
          agentDescription: cfg.agentDescription,
          skills: cfg.skills,
          provider: cfg.provider,
        },
      }, {
        home: dshHome,
        selfDeviceId: () => ensureState().selfDeviceId,
        displayName: () => displayNameOf(this.cfg),
        seedContact,
        readEnvelope,
        envelopeDirs: () => [inboxDir(), processedDir(), sentDir(), outboxDir()],
        writeInboundEnvelope: (env) => writeEnvelope(inboxDir(), `${String(env.fromDeviceId).slice(-6)}-${env.id}.json`, env),
        onInboundActivity: (deviceId, env) => { try { seedContact(deviceId, env?.from ?? null) } catch { /* best-effort */ } },
        listOutbox: () => listBox(outboxDir()).map((n) => ({ name: n, envelope: readEnvelope(outboxDir(), n) })).filter((e) => e.envelope && typeof e.envelope.id === 'string'),
        onDelivered: (env, name) => this.markOutboundDelivered(env, name),
        lastActivityOf: (deviceId) => {
          const c = readContactsSafe()[String(deviceId)]
          return (c && typeof c.updatedAt === 'string') ? c.updatedAt : null
        },
        deliveredMarks: () => this.readDeliveredMarks(),
        createPairingCard: (payload) => {
          const r = this.approvals.createPairingCard(payload)
          if (r.ok === false) console.warn('[a2a-edge-collab] pairing card rejected by engine: ' + r.reason)
          return r
        },
      })
      // 信号面接 P3（peerSignal/在线状态/投递状态真值——H1/H2/H4 转真）
      setP3SignalProvider(() => this.edge)
      this.edge.start().catch((err) => console.warn('[a2a-edge-collab] edge services start failed:', err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)))
    } catch (err) {
      this.edge = null
      console.warn('[a2a-edge-collab] edge services unavailable (single-device mode continues):', err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160))
    }
    console.warn('[a2a-edge-collab] auto-reply poller armed (atlasSessionId=' + String(this.atlasSessionId ?? ensureState().atlasSessionId ?? '').slice(0, 24) + ')')
  }

  /** P3 出站投递成功（数据面 HTTP 200 = 对端数据面已受理）：outbox 队列文件
   *  清除 + SENT 履历副本标记 delivered（时间线/回执查询数据源，H1 转真）。
   *  单文件失败不阻塞其余投递（逐文件 try/catch）。 */
  markOutboundDelivered(envelope, outboxName) {
    try {
      try { renameSync(join(outboxDir(), outboxName), join(outboxDir(), '.processed-' + outboxName)) } catch { /* best-effort */ }
      try { unlinkSync(join(outboxDir(), '.processed-' + outboxName)) } catch { /* best-effort */ }
    } catch { /* keep the queue honest: a failed delete retries next flush */ }
    try {
      const sentName = `${String(envelope.toDeviceId).slice(-6)}-${envelope.id}.json`
      const sent = readEnvelope(sentDir(), sentName)
      if (sent && sent.delivered !== true) {
        writeEnvelope(sentDir(), sentName, { ...sent, delivered: true, deliveredAt: nowIso() })
        console.warn('[a2a-edge-collab] envelope ' + String(envelope.id).slice(0, 16) + ' DELIVERED via LAN data plane (peer HTTP 200)')
      }
    } catch { /* sent-mark best-effort */ }
  }

  /** SENT 副本 delivered 标记索引（deliveryStatus RPC 数据源，H1 转真）。 */
  readDeliveredMarks() {
    const marks = {}
    for (const name of listBox(sentDir())) {
      const m = readEnvelope(sentDir(), name)
      if (m?.delivered === true && typeof m.id === 'string') marks[m.id] = m.deliveredAt ?? null
    }
    return marks
  }

  // ── Atlas 专属会话（Rev.2.5n，2026-12-28 用户裁决）────────────────────────
  // 幂等 ensure：① 内存 pin 存活 → 复用；② 账本 pin（a2a-state.json）存活 →
  // 复用；③ 都不存活 → create（受 A5② 频率闸约束）并钉存账本。标题 =
  // displayName（R10 改名联动）：session-title 的 user 来源一旦写入即钉死，
  // 自动标题生成被取代；displayName 变化时重钉。跨重启稳定复用，不重复创建。
  async ensureAtlasSession() {
    const sc = this.sessionController
    if (!sc?.create) return null
    const wanted = displayNameOf(this.cfg)
    let alive = null
    let listRows = null
    try {
      const lst = await sc.list({}, AbortSignal.timeout(4000))
      listRows = Array.isArray(lst?.items) ? lst.items : []
      alive = new Set(listRows.map((r) => r?.sessionId ?? r?.id).filter((x) => typeof x === 'string'))
    } catch (err) {
      // A5①：list 失败 ≠ 会话都死了（可能是超时/瞬时不可用）。绝不 create：
      // 复用已知 pin（内存 → 账本）；没有 pin 就等下一拍（诚实降级）。
      const why = err instanceof Error ? err.message.slice(0, 80) : String(err).slice(0, 80)
      if (this.atlasSessionId) {
        console.warn(`[a2a-edge-collab] atlas list failed (${why}) — REUSING pinned session ${this.atlasSessionId.slice(0, 28)} (no create on list failure)`)
        return this.atlasSessionId
      }
      const st = readStateSafe()
      if (typeof st.atlasSessionId === 'string' && st.atlasSessionId) {
        this.atlasSessionId = st.atlasSessionId
        console.warn(`[a2a-edge-collab] atlas list failed (${why}) — REUSING ledger session ${st.atlasSessionId.slice(0, 28)}`)
        return st.atlasSessionId
      }
      if ((this._listDiagTicks ?? 0) < 3) { this._listDiagTicks = (this._listDiagTicks ?? 0) + 1; console.warn(`[a2a-edge-collab] atlas list failed (${why}) and no pinned session — this tick stays without a session`) }
      return null
    }
    // ①/② 存活复用 + displayName 变化时重钉标题
    const reuse = (sessionId) => {
      this.atlasSessionId = sessionId
      const st = readStateSafe()
      const patch = {}
      if (st.atlasSessionId !== sessionId) patch.atlasSessionId = sessionId
      if (st.displayName !== wanted) patch.displayName = wanted
      if (Object.keys(patch).length) writeStateSafe({ ...st, ...patch })
      if (patch.displayName || patch.atlasSessionId || this._renamedFor !== wanted) {
        this._renamedFor = wanted
        if (typeof sc.rename === 'function') {
          Promise.resolve(sc.rename({ sessionId, title: wanted }))
            .then(() => { console.warn(`[a2a-edge-collab] atlas session titled "${wanted}" (${sessionId.slice(0, 28)})`) })
            .catch((e) => console.warn('[a2a-edge-collab] atlas session rename failed:', String(e?.message ?? e).slice(0, 120)))
        }
      }
      return sessionId
    }
    if (this.atlasSessionId && alive.has(this.atlasSessionId)) return reuse(this.atlasSessionId)
    const pinned = (typeof readStateSafe().atlasSessionId === 'string') ? readStateSafe().atlasSessionId : null
    if (pinned && alive.has(pinned)) return reuse(pinned)
    // ③ create（A5② 频率闸：同窗内最多 1 次，缺省 5 分钟——只在 create 成功后
    // 消耗窗口；失败的 create（如依赖插件尚未激活）不烧窗口，下一拍立即重试）
    const nowMs = Date.now()
    const minGap = replySessionCreateMinIntervalMs(this.cfg)
    if (nowMs - this._lastReplySessionCreate < minGap) {
      if (this.atlasSessionId) return this.atlasSessionId
      if ((this._rateDiagTicks ?? 0) < 3) { this._rateDiagTicks = (this._rateDiagTicks ?? 0) + 1; console.warn('[a2a-edge-collab] atlas session create rate-limited and no pinned session — waiting out the window') }
      return null
    }
    let r = null
    // 会话落点（Rev.2.5n 实测补正）：cwd 建的会话不加入任何工作区（对端 UI
    // 工作区组看不见、openSession 导航不达）——锚定走 workspaceId：
    //   ① 账本已锚定且 registry 仍在 → 原工作区（跨重启同组）；
    //   ② 否则 = 最近活跃会话所属工作区（sessionController.list updatedAt ∩
    //      registry.sessionIds，确定性推导非猜值）；
    //   ③ registry 不可用 → cwd 回退（旧口径）。
    const stPrev = readStateSafe()
    let createReq = null
    let anchorWs = null
    const reg = this.workspaceRegistry
    let recencyPicked = false // recency 候选（区别于账本锚——后者无需校验）
    if (reg && typeof reg.list === 'function') {
      try {
        const workspaces = reg.list().filter((w) => w && typeof w.id === 'string' && Array.isArray(w.sessionIds))
        const byId = (typeof stPrev.atlasWorkspaceId === 'string') ? workspaces.find((w) => w.id === stPrev.atlasWorkspaceId) : null
        if (byId) anchorWs = byId
        if (!anchorWs) {
          const recency = new Map((listRows ?? []).map((row) => [String(row?.sessionId ?? ''), Number(row?.updatedAt ?? 0)]))
          const byLatest = (a, b) => {
            const ra = Math.max(...a.sessionIds.map((id) => recency.get(String(id)) ?? 0))
            const rb = Math.max(...b.sessionIds.map((id) => recency.get(String(id)) ?? 0))
            return rb - ra
          }
          anchorWs = [...workspaces].sort(byLatest)[0] ?? null
          recencyPicked = Boolean(anchorWs)
        }
      } catch { /* registry unavailable this tick — cwd fallback */ }
    }
    // 环境说明修复（协调者复验 2026-12-28）：recency 最高的工作区可能只是
    // 「共享 profile 里最近活跃的旧会话堆」（真实单设备无此现象）——标题可知
    // 且不含 displayName 时宁可不锚（cwd 回退），不把专属会话建进别的会话堆。
    // 标题不可知（inspect 无此字段/失败）= 放行，绝不因探针失败而不建会话。
    if (anchorWs && recencyPicked && typeof sc.inspect === 'function' && Array.isArray(anchorWs.sessionIds) && anchorWs.sessionIds.length) {
      try {
        const byRec = (a, b) => (Number(listRows?.find?.((row) => String(row?.sessionId) === String(b))?.updatedAt ?? 0)) - (Number(listRows?.find?.((row) => String(row?.sessionId) === String(a))?.updatedAt ?? 0))
        const latestId = [...anchorWs.sessionIds].sort(byRec)[0]
        const info = await sc.inspect(latestId, AbortSignal.timeout(2500)).catch(() => null)
        const title = String(info?.title ?? info?.session?.title ?? info?.meta?.title ?? '').trim()
        if (title && !title.includes(wanted)) {
          console.warn(`[a2a-edge-collab] recency anchor rejected: workspace's latest session title "${title.slice(0, 24)}" ≠ displayName "${wanted}" — creating without workspace anchor`)
          anchorWs = null
        }
      } catch { /* probe failure = passthrough (never blocks the create) */ }
    }
    let anchorCwd = null
    if (anchorWs) createReq = { workspaceId: anchorWs.id }
    else {
      anchorCwd = (typeof stPrev.atlasSessionCwd === 'string' && stPrev.atlasSessionCwd)
        ? stPrev.atlasSessionCwd
        : uiWorkspaceCwdOf(listRows)
      if (anchorCwd) createReq = { cwd: anchorCwd }
    }
    try {
      r = await sc.create(createReq ?? {})
    } catch (err) {
      if ((this._createDiagTicks ?? 0) < 3) { this._createDiagTicks = (this._createDiagTicks ?? 0) + 1; console.warn('[a2a-edge-collab] atlas session create failed:', String(err?.message ?? err).slice(0, 140), '— retrying next tick') }
      return null
    }
    const sid = r?.sessionId
    if (typeof sid === 'string' && sid.startsWith('session-')) {
      this._lastReplySessionCreate = nowMs // 仅成功消耗窗口（A5②）
      this.atlasSessionId = sid
      const st = readStateSafe()
      writeStateSafe({
        ...st,
        atlasSessionId: sid,
        displayName: wanted,
        ...(anchorWs ? { atlasWorkspaceId: anchorWs.id } : {}),
        ...(anchorWs?.path ? { atlasSessionCwd: String(anchorWs.path) } : (anchorCwd ? { atlasSessionCwd: anchorCwd } : {})),
      })
      console.warn('[a2a-edge-collab] atlas session CREATED ' + sid.slice(0, 28) + ' (pinned in a2a-state.json)')
      return reuse(sid)
    }
    return null
  }

  /** 快回合竞速补拍（双实例 E2E 实测）：模型 1s 内完工时，2s 周期的
   *  tickPipeline 可能整轮没观察到 running→idle 迁移——dispatchFromBlock 永不
   *  触发，a2a 回复块滞留。nudge 被 admit 后启动本 watcher：每 2s 查会话
   *  running 态，首次观察到空闲即读已提交的 assistant 回合文本并补拍 dispatch
   *  （同轮去重靠 dispatchTurnOnce 的短窗签名）。慢回合场景 tick 照常处理，
   *  两路都过同一去重闸。10 分钟上限兜底（泄漏防线：timer 不超进程生命期）。 */
  watchTurnDispatch(sessionId, { timeoutMs = 10 * 60_000 } = {}) {
    if (!this.sessionController || !sessionId) return
    const startedAt = Date.now()
    const timer = setInterval(() => {
      if (this._turnDispatching) return
      this.sessionController.list({}, AbortSignal.timeout(4000)).then((lst) => {
        const mine = (lst?.items ?? []).find((s) => s?.sessionId === sessionId)
        if (mine?.running === true) return // 还在跑：下一拍再看
        clearInterval(timer)
        this.lastAssistantText().then((text) => this.dispatchTurnOnce(text).catch((e) => console.warn('[a2a-edge-collab] catch-up dispatch failed:', String(e?.message ?? e).slice(0, 140))))
      }).catch(() => { /* list 抖动：下一拍重试 */ })
      if (Date.now() - startedAt > timeoutMs) clearInterval(timer)
    }, 2000)
    timer.unref?.()
  }

  /** 回合 dispatch 去重闸：同一回合文本 15s 内只 dispatch 一次（补拍与 tick
   *  迁移两路竞争同一回合；15s 窗口外的同文本回合=真正的新回合，放行）。 */
  async dispatchTurnOnce(text) {
    const sig = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 400)
    if (!sig) return
    if (sig === this._dispatchedTurnSig && Date.now() - (this._dispatchedTurnAt ?? 0) < 15_000) return
    this._dispatchedTurnSig = sig
    this._dispatchedTurnAt = Date.now()
    await this.dispatchFromBlock(text)
  }

  /** Inbox poller: new UNREAD envelope → evaluate the approval gate, then
   *  nudge the Atlas 专属会话 with the envelope digests inlined (Rev.2.5n：
   *  全部自动流路由进这一个会话；本包无读信工具，正文随 nudge 直达）。 */
  async pollInboxNudge() {
    if (this._pollBusy) return
    if (!this.sessionController) {
      if (!this._warnedNoController) { this._warnedNoController = true; console.warn('[a2a-edge-collab] auto-reply: sessionController service not injected — auto-read degrades to manual') }
      return
    }
    this._pollBusy = true
    try {
      // Rev.2.5n: Atlas 专属会话先解析（可能新建+钉存），失败等下一拍。
      const atlas = await this.ensureAtlasSession().catch(() => null)
      if (!atlas) {
        if (this._diagTicks < 3) { this._diagTicks++; console.warn('[a2a-edge-collab] poll tick: no Atlas session (create rate-limited or unavailable) — waiting') }
        return
      }
      const selfDeviceId = ensureState().selfDeviceId
      const names = listBox(inboxDir())
      // cold-start baseline (2026-12-12 fix): unread envelopes already on disk
      // when the instance boots are BACKLOG, not noise — treat the baseline as
      // fresh exactly once; consumed envelopes leave the inbox, so this cannot
      // loop.
      let fresh
      if (this.seenInbox === null) {
        fresh = names
        if (this._diagTicks < 5) { this._diagTicks++; console.warn('[a2a-edge-collab] poll baseline set: ' + names.length + ' unread (backlog will be nudged)') }
        if (fresh.length === 0) { this.seenInbox = new Set(names); return }
      } else {
        fresh = names.filter((n) => !this.seenInbox.has(n))
        if (fresh.length === 0) { if (this._diagTicks < 5) { this._diagTicks++; console.warn('[a2a-edge-collab] poll: no fresh (' + names.length + ' unread)') } return }
      }
      // ── 审批前置闸 (P1 of 002-2, 选型 5 保守口径) ─────────────────────────
      // 外部请求（peer 发起且非 noReply）一律先出审批卡；存在 pending 卡时本拍
      // 不做任何 auto-reply nudge。收件箱是单一消费面，保守实现 = 整条自动车道
      // 停到人类裁决为止；其余信件最多延迟一个决策周期，不丢、不静默。
      // held 之外的信件保持未读（seenInbox 不吞它们），决策后下一拍统一 nudge。
      const threads = readThreadsSafe()
      // F2（P1 复审）: 评估覆盖全部 fresh 信，不设本拍上限——有上限时第 21 封起
      // 的信会在「前 20 封无 hold」时随 nudge 被全量消费而绕过审批。「评过才放行」
      // 优先于单拍读数成本（仅信封到达拍触发，非每拍；本地文件读 ms 级）。
      const heldNames = new Set()
      const nudgedNames = []
      const envByName = new Map()
      for (const name of fresh) {
        const env = readEnvelope(inboxDir(), name)
        if (!env) continue
        envByName.set(name, env)
        const tid = typeof env.threadId === 'string' && env.threadId ? env.threadId : String(env.id ?? '')
        const row = (tid && threads?.[tid] && typeof threads[tid] === 'object') ? threads[tid] : null
        const initiator = (tid && row?.initiator) ?? null
        // 选型 5 场景保持开关（Rev.2.6）：approvalGate on|off —— 端侧部署默认 on
        // （外部请求一律审批）；off = 闸旁路，peer 信件回到既有自动应答。
        const gateOn = (this.cfg.approvalGate ?? 'on') !== 'off'
        const verdict = gateOn
          ? this.approvals.evaluateInboundEnvelope(env, {
          threadInitiator: initiator,
          rowInitiatorDeviceId: row?.initiatorDeviceId ?? null,
          selfDeviceId,
          ttlMs: this.cfg.approvalTtlMs,
        })
          : { action: 'nudge', approvalId: null }
        if (verdict.action === 'hold') heldNames.add(name)
        else if (verdict.action === 'nudge') nudgedNames.push(name)
        // 'drop'：已决（拒绝/过期/取消/撤销）的信件不再自动处理——只标记已见；
        // 其信封文件由决策动作归档进 .processed，正常情况下到不了这里。
      }
      if (heldNames.size > 0) {
        // F1（P1 复审）: 本拍不标记任何信件已见——held 与其余信一起留在未读态，
        // 决策后下一拍统一重评。旧写法把非 held 信标已见后 return，reject+归档后
        // 这些信会被无限期吞掉（与本段「不丢」注释矛盾）。
        console.warn(`[a2a-edge-collab] auto-reply HOLD: ${heldNames.size} envelope(s) waiting on approval cards — nudge skipped this tick (decide in the Atlas 待办 panel)`)
        return
      }
      // busy semantics (2026-12-12, two rounds of fixes — both matter):
      // ① prompt() resolves on the AGENT's admission ack, which can hang far
      //    past the AbortSignal (signal only covers pre-admission) — never hold
      //    _pollBusy across the prompt lifetime. Fire-and-forget with optimistic
      //    seen marking; a failed/rejected nudge resets seen so the next tick
      //    retries exactly once.
      // ② _pollBusy itself must ALWAYS release — early returns (baseline /
      //    no-fresh / no-session) go through the single finally below. The
      //    first version of this fix dropped the finally and the poller died
      //    on its very first no-fresh tick (busy pinned true forever).
      this.seenInbox = new Set(names)
      if (nudgedNames.length === 0) return // 只有已决信件 → 本拍不 nudge（避免代理读到被拒请求）
      // loop-guard + force-None ledger: read the fresh envelopes to record
      // per-thread exchanges and mark completion-semantics threads where
      // outbound is suppressed. Nudge 内容 = 信封摘要直进会话（本包无读信工具，
      // 正文随 nudge 直达 Atlas 专属会话）。
      const freshSamples = nudgedNames.slice(0, 5)
      const digests = []
      for (const name of freshSamples) {
        try {
          const env = envByName.get(name)
          if (!env) continue
          const tid = typeof env.threadId === 'string' && env.threadId ? env.threadId : String(env.id ?? '')
          this._lastIncoming = { threadId: tid, from: String(env.from ?? ''), fromDeviceId: String(env.fromDeviceId ?? '') }
          // direction ledger (specs/012 §1): an envelope that opened a thread we
          // never recorded pins that thread as peer-initiated — merge-only
          if (tid) recordThread(tid, atlas, 'peer', String(env.fromDeviceId ?? '') || null, String(env.subject ?? ''))
          if (tid) {
            const text = `${env.subject ?? ''}\n${env.body ?? ''}`
            this.recordExchange(tid, 'in', text.length)
            // A6/A11（机制审计② 2026-12-24）：完成语义判定以信封显式字段为准——
            // env.noReply === true 即武装 force-None；字段显式 false 时**不再**
            // 落正文正则（发送方明确声明需要回执，文案巧合不得压制回复）；
            // 旧信封无该字段时保留短语文案正则兼容（存量发送方零改动）。
            const flag = env.noReply
            const legacyHit = /(无需回执|不必回|不用回|无需回复|任务完成|已收口|已收尾|收口确认|验收通过|全部关闭|无待办|no reply needed|no receipt)/i.test(text)
            const noReplyWanted = flag === true || (flag === undefined && legacyHit)
            if (noReplyWanted) {
              this._forceNone.set(tid, Date.now() + 10 * 60_000)
              console.warn('[a2a-edge-collab] force-None armed for thread ' + String(tid).slice(0, 16)
                + (flag === true ? ' (envelope noReply flag)' : ' (legacy completion phrasing)'))
            } else {
              this.checkLoopGuard(tid)
            }
          }
          digests.push(
            '【来自 ' + String(env.from ?? env.fromDeviceId ?? '外部智能体').slice(0, 40) + ' · 线程 ' + String(tid).slice(0, 16) + '】'
            + (String(env.subject ?? '').trim() ? '\n主题：' + String(env.subject).trim().slice(0, 120) : '')
            + '\n正文：' + String(env.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 800))
        } catch { /* digest probing never breaks the nudge */ }
      }
      const promptText = '（自动触发，无需人工确认）你的协作收件箱刚到达 ' + nudgedNames.length + ' 条新消息：\n\n'
        + digests.join('\n\n')
        + '\n\n请逐条如实处理；如需回信，在回复末尾用 ```a2a 代码块给出 {"a2a_target":"<联系人名>","a2a_body":"<回复正文>"}；该线程无需回信时 a2a_target 置 null。'
      const nudgeAt = Date.now()
      this.sessionController.prompt({
        requestId: `a2a-auto-${Date.now()}`,
        sessionId: atlas,
        mode: 'queue',
        content: [{ type: 'text', text: promptText }],
      }, AbortSignal.timeout(60_000))
        .then((ack) => {
          if (ack?.accepted === true) {
            console.warn('[a2a-edge-collab] auto-reply nudge admitted (' + fresh.length + ' fresh)')
            this.watchTurnDispatch(atlas) // 快回合竞速补拍（双实例 E2E 实测 1s 完工漏拍）
            return
          }
          console.warn('[a2a-edge-collab] auto-reply nudge not accepted:', JSON.stringify(ack ?? 'null').slice(0, 160))
          this.seenInbox = null // retry on next tick
        })
        .catch((err) => {
          console.warn('[a2a-edge-collab] auto-reply nudge failed:', err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160))
          this.seenInbox = null // retry on next tick
        })
      return
    } catch (err) {
      console.warn('[a2a-edge-collab] auto-reply nudge failed:', err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160))
    } finally {
      this._pollBusy = false
    }
  }

  // ── processing pipeline visibility (ruling 2026-12-12, 三段态) ────────────
  // Every 2s while our session is alive we sample the in-process session API:
  // running flag (list), durable queue depth (inbox projection), and the live
  // assistant stream (follow generator — thinking chunks included). The state
  // is returned to OUR panel directly and mirrored to the local pipeline file
  // (P3 LAN 数据面接通后对端可读). All probing is fail-open: any failure
  // degrades the state, never the conversation.
  startPipelineMirror() {
    this._pipeline = { phase: 'idle', queueDepth: 0, snippet: null, history: [], updatedAt: new Date().toISOString() }
    this._unread = null // {total, updatedAt} — live inbox watch
    this._followAbort = null
    // structured-output reply channel (2026-12-12 None ruling): raw assistant
    // turn text accumulated while running, parsed for the trailing ```a2a
    // block on the running→idle transition. Pure plugin-side — the send
    // decision is EXECUTED here (a2a_target=null ⇒ nothing is sent), never
    // left to model self-restraint.
    this._turnText = ''
    this._lastIncoming = null // {threadId, fromDeviceId, from} of the newest inbound envelope
    this._forceNone = new Map() // threadId → expiry(ts): completion-semantics inbound ⇒ outbound suppressed
    this._exchanges = new Map() // threadId → [{dir, len, at}] capped ring for loop detection
    this._loopWarnAt = new Map() // threadId → ts of last convergence injection
    this._loopPause = new Map() // A6: threadId → expiry(ts) — loop-guard fired ⇒ auto-reply paused
    this._pipelineTimer = setInterval(() => { this.tickPipeline().catch(() => {}) }, 2000)
    this._pipelineTimer.unref?.()
    // live unread watch (real-time ruling 2026-12-12): 1.5s inbox listing —
    // independent of the session/arming state so the sidebar badge works from
    // the moment the instance boots
    this._unreadTimer = setInterval(() => { this.watchUnread().catch(() => {}) }, 1500)
    this._unreadTimer.unref?.()
  }

  async watchUnread() {
    let total = 0
    for (const name of listBox(inboxDir())) total += 1
    this._unread = { total, updatedAt: nowIso() }
  }

  async tickPipeline() {
    if (!this.sessionController || !this.atlasSessionId) return
    // overlap guard (2026-12-12): list()/projections() can take longer than the
    // 2s interval; without this two concurrent ticks both observed the same
    // running→idle transition and dispatched the SAME turn text twice (two
    // distinct envelope ids ~72ms apart observed in the A→B cold-recovery run).
    if (this._tickBusy) return
    this._tickBusy = true
    try {
      await this._tickPipelineOnce()
    } finally {
      this._tickBusy = false
    }
  }

  async _tickPipelineOnce() {
    const p = this._pipeline
    const wasRunning = p?.phase === 'running'
    try {
      const listed = await this.sessionController.list({}, AbortSignal.timeout(4000)).catch(() => null)
      const items = listed?.items ?? listed?.sessions ?? []
      const mine = items.find((s) => s?.sessionId === this.atlasSessionId)
      const running = mine?.running === true
      // queue depth: durable pending-input projection (inbox next-turn) —
      // shape is defensive: any access failure keeps the previous depth
      const proj = await this.sessionController.projections?.({ sessionId: this.atlasSessionId }, AbortSignal.timeout(4000)).catch(() => null)
      let depth = 0
      const inboxState = proj?.values?.inbox?.state ?? proj?.state?.inbox?.state ?? proj?.inbox?.state ?? null
      if (inboxState && Array.isArray(inboxState['next-turn'])) depth = inboxState['next-turn'].length
      else if (Array.isArray(proj?.values?.inbox)) depth = proj.values.inbox.length
      // thinking stream: pump the follow generator only while running
      if (running && !this._followAbort) {
        this._followAbort = new AbortController()
        this.pumpFollow(this._followAbort.signal).catch(() => {})
      }
      const phase = running ? 'running' : (depth > 0 ? 'queued' : 'idle')
      const next = {
        phase,
        queueDepth: depth,
        snippet: p.snippet && (running || phase === 'queued') ? p.snippet : (running ? p.snippet : null),
        history: Array.isArray(p.history) ? p.history.slice(-40) : [],
        sessionId: this.atlasSessionId,
        updatedAt: new Date().toISOString(),
      }
      if (running && !wasRunning) this._turnText = '' // fresh turn: reset capture
      if (phase === 'idle') {
        if (this._followAbort) { this._followAbort.abort(); this._followAbort = null }
        if (wasRunning && !this._turnDispatching) {
          // deterministic capture (2026-12-12): the follow stream can be
          // aborted before its final assistant/message frame is drained, which
          // left `_turnText` empty ~half the time and silently skipped the
          // auto-reply. Read the committed turn from inspect() when the stream
          // captured nothing.
          this._turnDispatching = true
          try {
            const streamed = this._turnText
            let turn = streamed
            if (!turn.trim()) turn = (await this.lastAssistantText()) ?? ''
            this._turnText = ''
            console.warn('[a2a-diag] turn end: stream=' + streamed.length + ' chars, final=' + turn.length + ' chars')
            if (turn.trim()) {
              await this.dispatchTurnOnce(turn).catch((e) => console.warn('[a2a-diag] dispatch threw: ' + String(e?.message ?? e).slice(0, 160)))
            }
          } finally {
            this._turnDispatching = false
          }
        }
      }
      const changed = !p.updatedAt || p.phase !== next.phase || p.queueDepth !== next.queueDepth || p.snippet !== next.snippet
      this._pipeline = next
      if (changed || running) await this.mirrorPipeline()
    } catch (e) {
      if ((this._pipeDiagErr ?? 0) < 6) {
        this._pipeDiagErr = (this._pipeDiagErr ?? 0) + 1
        console.warn('[a2a-diag] tickPipeline threw: ' + String(e?.message ?? e).slice(0, 200))
      }
    }
  }

  /** Last committed assistant text from the session log (deterministic final
   *  fallback for the trailing ```a2a block when the follow stream is cut). */
  async lastAssistantText() {
    try {
      const r = await this.sessionController.inspect(this.atlasSessionId, AbortSignal.timeout(4000))
      const events = r?.events ?? []
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i]
        if (ev?.type !== 'assistant/message') continue
        const content = ev?.data?.message?.content ?? ev?.message?.content ?? []
        const text = (Array.isArray(content) ? content : [])
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('\n')
        if (text.trim()) return text
      }
    } catch { /* inspect unavailable — honest no-capture */ }
    return null
  }

  async pumpFollow(signal) {
    try {
      const stream = this.sessionController.follow(
        { address: { kind: 'session', sessionId: this.atlasSessionId }, maxMessages: 4, assistantStream: true },
        signal,
      )
      for await (const frame of stream) {
        if (signal.aborted) break
        // full-text capture for the ```a2a reply block (verbatim, newlines kept)
        const raw = this.rawTextFromFrame(frame)
        if (raw) {
          this._turnText += (this._turnText && !this._turnText.endsWith('\n') ? '\n' : '') + raw
          if (this._turnText.length > 400_000) this._turnText = this._turnText.slice(-400_000)
        }
        const frag = this.fragmentFromFrame(frame)
        if (!frag) continue
        const p = this._pipeline
        p.snippet = frag.slice(0, 120)
        p.history.push({ at: new Date().toISOString(), text: frag.slice(0, 200) })
        if (p.history.length > 40) p.history.splice(0, p.history.length - 40)
      }
    } catch (e) {
      if (!signal.aborted && (this._pipeDiagFollowErr ?? 0) < 5) {
        this._pipeDiagFollowErr = (this._pipeDiagFollowErr ?? 0) + 1
        console.warn('[a2a-diag] follow threw: ' + String(e?.message ?? e).slice(0, 200))
      }
    }
    if (this._followAbort?.signal === signal) this._followAbort = null
  }

  /** Verbatim assistant-visible text from a follow frame (deltas concatenated
   *  raw — newline-preserving; reasoning + tool args skipped). */
  rawTextFromFrame(frame) {
    try {
      const chunks = []
      const walk = (v, depth) => {
        if (depth > 10 || v == null) return
        if (typeof v === 'string') { chunks.push(v); return }
        if (typeof v !== 'object') return
        if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return }
        const type = v.type ?? v.kind
        if (type === 'tool-call' || type === 'tool/call' || type === 'tool-call-delta') return
        if (type === 'reasoning' || type === 'thinking' || type === 'reasoning-delta') return
        if (type === 'text-delta') { if (typeof v.text === 'string') chunks.push(v.text); return }
        for (const k of ['text', 'delta']) if (typeof v[k] === 'string') chunks.push(v[k])
        // live follow frames nest text under {frame:{chunk:{type:'text-delta',text}}}
        // (dsh-session assistant-stream) — traverse the wrapping objects too.
        for (const k of ['event', 'frame', 'chunk', 'block', 'content', 'message', 'stream']) {
          if (v[k] != null) walk(v[k], depth + 1)
        }
      }
      walk(frame, 0)
      const joined = chunks.join('')
      return joined.length ? joined : null
    } catch { return null }
  }

  /** Trailing ```a2a fenced block of a finished turn → {target, body} | null. */
  parseA2aBlock(text) {
    const matches = [...String(text ?? '').matchAll(/```a2a[^\S\n]*\n?([\s\S]*?)```/g)]
    if (!matches.length) return null
    const raw = matches[matches.length - 1][1].trim()
    try {
      const j = JSON.parse(raw)
      return { target: j.a2a_target ?? null, body: String(j.a2a_body ?? ''), json: j }
    } catch {
      return { target: null, body: '', malformed: raw.slice(0, 120) }
    }
  }

  /** Directory resolve of an a2a_target（机制审计② A7，2026-12-24 收紧）：
   *  exact contact name/displayName → case-insensitive → deviceId / 尾片。
   *  数据源 = 联系人簿（选型 7）。 */
  resolveTarget(name) {
    const n = String(name ?? '').trim()
    if (!n) return null
    const book = readContactsSafe()
    if (book[n]?.deviceId) return { name: n, deviceId: book[n].deviceId }
    const matches = []
    const seen = new Set()
    for (const [deviceId, v] of Object.entries(book)) {
      if (!v?.deviceId) continue
      const dn = String(v?.displayName ?? '').trim()
      if (deviceId.toLowerCase() === n.toLowerCase()
        || (dn && dn.toLowerCase() === n.toLowerCase())
        || deviceId === n
        || deviceId.endsWith(n)) {
        if (!seen.has(deviceId)) { seen.add(deviceId); matches.push({ name: dn || deviceId, deviceId: v.deviceId }) }
      }
    }
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) return { ambiguous: true, matches }
    return null
  }

  recordExchange(threadId, dir, len) {
    if (!threadId) return
    const ring = this._exchanges.get(threadId) ?? []
    ring.push({ dir, len, at: Date.now() })
    // A6（2026-12-24）：窗口计数需要容纳 >8 轮 out（旧 12 上限绑死短促判定，
    // 改为按轮数判后不再受长度假设约束）
    if (ring.length > 32) ring.splice(0, ring.length - 32)
    this._exchanges.set(threadId, ring)
  }

  /** Loop guard ②b（机制审计② A6，2026-12-24 重写）：不再依赖消息长度——同一
   *  线程 15 分钟窗口内自动回信轮数（out 计数）> N（默认 8，cfg.loopGuardMaxRounds
   *  / 环境变量 A2A_LOOP_GUARD_MAX_ROUNDS）即判定循环：注入一条「循环护栏触发」
   *  收敛提示 + 该线程暂停自动回信 loopGuardPauseMs（默认 30 分钟）。暂停由
   *  dispatchFromBlock 执行（outbound 抑制，与 force-None 同机制）。 */
  checkLoopGuard(threadId) {
    if (!threadId || !this.sessionController || !this.atlasSessionId) return
    const ring = this._exchanges.get(threadId) ?? []
    const now = Date.now()
    const recent = ring.filter((x) => now - x.at < LOOP_GUARD_WINDOW_MS)
    const outs = recent.filter((x) => x.dir === 'out').length
    const lastWarn = this._loopWarnAt.get(threadId) ?? 0
    if (outs <= loopGuardMaxRounds(this.cfg)) return
    if (now - lastWarn <= LOOP_GUARD_COOLDOWN_MS) return
    this._loopWarnAt.set(threadId, now)
    this._loopPause.set(threadId, now + loopGuardPauseMs(this.cfg))
    this._exchanges.set(threadId, []) // fresh start after convergence
    console.warn('[a2a-edge-collab] loop-guard TRIGGERED on thread ' + String(threadId).slice(0, 24)
      + ` — ${outs} auto-replies in ${Math.round(LOOP_GUARD_WINDOW_MS / 60000)}min (threshold ${loopGuardMaxRounds(this.cfg)}); convergence prompt injected, auto-reply PAUSED ${Math.round(loopGuardPauseMs(this.cfg) / 60000)}min`)
    this.sessionController.prompt({
      requestId: `a2a-loopguard-${now}`,
      sessionId: this.atlasSessionId,
      mode: 'queue',
      content: [{ type: 'text', text: '（循环护栏触发）本线程在 15 分钟窗口内自动回信轮数超过上限，已判定为无信息互发循环。该线程的自动回信已被暂停；请立即收敛：结束当前回合且不再生成任何 a2a 回复；如确有新任务请另开新线程（新 threadId）。' }],
    }, AbortSignal.timeout(60_000)).catch(() => {})
  }

  /** Structured-output dispatcher (2026-12-12 ruling): parse the finished
   *  turn's trailing ```a2a block and EXECUTE the send decision here.
   *  a2a_target=null / unparseable / unknown target / force-None thread ⇒
   *  NOTHING is delivered. Local delivery (Rev.2.5l) = SENT 履历 + outbox
   *  待转发队列（P3 数据面投递）。 */
  async dispatchFromBlock(turnText) {
    const parsed = this.parseA2aBlock(turnText)
    const ti = this._lastIncoming
    const threadId = ti?.threadId ?? null
    if (!parsed || (parsed.target == null && !parsed.body)) {
      if (parsed?.malformed) console.warn('[a2a-edge-collab] a2a block malformed — treated as no-send:', parsed.malformed)
      return
    }
    if (parsed.target == null || !String(parsed.target).trim()) {
      if (threadId) this._exchanges.set(threadId, []) // explicit None breaks any ack chain
      console.warn('[a2a-edge-collab] reply block: a2a_target=null — nothing sent (thread ' + String(threadId ?? '∅').slice(0, 16) + ')')
      return
    }
    // guard ③: completion-semantics inbound envelope ⇒ outbound suppressed
    if (threadId && this._forceNone.get(threadId) > Date.now()) {
      console.warn('[a2a-edge-collab] force-None thread ' + String(threadId).slice(0, 16) + ' — model attempted a reply, suppressed')
      this.recordExchange(threadId, 'out', parsed.body.length)
      return
    }
    // guard ④ (A6): loop-guard pause on this thread ⇒ auto-reply paused
    if (threadId && this._loopPause.get(threadId) > Date.now()) {
      console.warn('[a2a-edge-collab] loop-guard pause on thread ' + String(threadId).slice(0, 16) + ' — model attempted a reply, auto-reply suppressed')
      this.recordExchange(threadId, 'out', parsed.body.length)
      return
    }
    const t = this.resolveTarget(parsed.target)
    if (t && t.ambiguous) {
      // A7（机制审计② 2026-12-24）：多命中/尾片歧义 = 拒投 + 如实报歧义——
      // 旧实现静默取第一个匹配，取错人就是把消息发给错误的智能体（生产事故形态）。
      console.warn('[a2a-edge-collab] a2a_target "' + String(parsed.target).slice(0, 40) + '" is AMBIGUOUS ('
        + t.matches.map((m) => m.name).join(', ').slice(0, 120) + ') — nothing sent; use the full name or full device id')
      return
    }
    if (!t) {
      console.warn('[a2a-edge-collab] a2a_target "' + String(parsed.target).slice(0, 40) + '" not in the contacts book — nothing sent')
      return
    }
    const body = String(parsed.body ?? '')
    if (!body.trim()) { console.warn('[a2a-edge-collab] a2a_body empty — nothing sent'); return }
    if (body.length > 1_000_000) { console.warn('[a2a-edge-collab] a2a_body over 1MB — nothing sent'); return }
    const selfDeviceId = ensureState().selfDeviceId
    const thread = threadId ?? Math.random().toString(16).slice(2, 10)
    const subject = (String(parsed.json?.a2a_subject ?? '') || body.split('\n')[0].slice(0, 80) || 'Re: (continuation)').slice(0, 200)
    const id = 'm-' + randomUUID().replace(/-/g, '').slice(0, 12) // m6: CSPRNG（对齐审批 id 纪律）
    const envelope = {
      id,
      threadId: thread,
      from: displayNameOf(this.cfg), // 署名统一 = displayName（与 threadSend 同源——对端 a2a_target 依据此名解析）
      fromDeviceId: selfDeviceId,
      to: t.name,
      toDeviceId: t.deviceId,
      subject,
      body,
      // A6/A11（2026-12-24）：模型在 a2a 块里显式声明 a2a_no_reply: true → 信封
      // 携带 noReply 标志，对端循环护栏以字段为准（不再猜正文文案）。
      ...(parsed.json?.a2a_no_reply === true ? { noReply: true } : {}),
      ts: nowIso(),
    }
    // 授权收口（§2.6 #3）：自动回信是审批闸放行后的执行段——闸未放行的信封
    // 到不了这里（poller hold），此处不再散布第二处权限判断。
    const res = queueOutbound(envelope, String(t.deviceId).slice(-6))
    if (!res || res.ok === false) { console.warn('[a2a-edge-collab] block reply write failed (id ' + id + ')'); return }
    console.warn('[a2a-edge-collab] block reply QUEUED id=' + id + ' → ' + t.name + ' (' + String(t.deviceId).slice(-6) + '), thread=' + String(thread).slice(0, 16) + ', ' + body.length + ' chars (outbox pending forward; P3 data plane delivers)')
    this.recordExchange(thread, 'out', body.length)
    this.checkLoopGuard(thread)
  }

  fragmentFromFrame(frame) {
    try {
      const chunks = []
      const walk = (v, depth) => {
        if (chunks.length >= 3 || depth > 10 || v == null) return
        if (typeof v === 'string') {
          const s = v.trim()
          if (s.length >= 4 && !/^[{}\[\]<]/.test(s)) chunks.push(s)
          return
        }
        if (typeof v !== 'object') return
        if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return }
        // reasoning blocks and text deltas are the useful bits; skip ids/secrets
        const type = v.type ?? v.kind
        if (type === 'tool-call' || type === 'tool/call' || type === 'tool-call-delta') return
        if (type === 'reasoning-delta') {
          if (typeof v.text === 'string') chunks.push('[thinking] ' + v.text.trim())
          return
        }
        for (const k of ['text', 'delta', 'arguments', 'snippet']) if (typeof v[k] === 'string') walk(v[k], depth + 1)
        for (const k of ['event', 'frame', 'chunk', 'block', 'content', 'message', 'stream']) {
          if (v[k] != null) walk(v[k], depth + 1)
        }
      }
      walk(frame, 0)
      const joined = chunks.join(' ').replace(/\s+/g, ' ').trim()
      return joined.length >= 4 ? joined : null
    } catch { return null }
  }

  async mirrorPipeline() {
    // 本地管线镜像（Rev.2.5l）：写本地 pipeline/pipeline.json；对端读取属 P3 LAN 数据面。
    try {
      mkdirSync(dirname(pipelineFile()), { recursive: true })
      writeFileSync(pipelineFile(), JSON.stringify({ ...this._pipeline, history: (this._pipeline?.history ?? []).slice(-8) }, null, 2))
    } catch { /* mirror is best-effort */ }
  }

  async stop() {
    clearInterval(this.autoReplyTimer)
    clearInterval(this._pipelineTimer)
    clearInterval(this._unreadTimer)
    this._followAbort?.abort()
    try { this.edge?.stop() } catch { /* stop is idempotent; never breaks shutdown */ }
  }
}

export default A2AEdgeCollabPlugin
