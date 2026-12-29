// ── @local/dsh-edge-collab — 端侧智能体协作（specs/002-2 Rev.2.5l 本地化）──
//
// 独立包，不依赖/不改动旧两包（a2a-dsh-collab-host / a2a-dsh-collab，管沙箱间
// 协作场景）。Rev.2.5l 终裁：本包与沙箱零耦合——数据层全部本地化：
//   - 信封/账本 = ~/.dsh/a2a-data/ 本地文件（inbox/.processed/sent/outbox/
//     pipeline 子目录），读写走 node:fs，不经任何远端文件面
//   - 联系人簿 = ~/.dsh/a2a-contacts.json（选型 7）
//   - 线程账本 = ~/.dsh/a2a-threads.json schemaVer:2（旧行不迁移，沙箱场景归旧包）
//   - 实体账本 = ~/.dsh/a2a-state.json（selfDeviceId + 对外专属会话钉存 +
//     对外工作区占位，Rev.2.5n——账本/履历/工作区三者同属 对外协作实体）
//   - 身份语义 = 设备/智能体身份（§2.6 身份锚定）；旧信封的 from-* 实体字段
//     命名退役，全链改用 fromDeviceId / toDeviceId /
//     initiatorDeviceId / selfDeviceId / peerDeviceId
//   - 对外专属会话（Rev.2.5n）：插件启用时幂等 ensure，sessionId 钉存
//     a2a-state.json 跨重启复用；标题=displayName（R10 改名联动）；首行点击
//     openSession 的目标=且只是这个会话；poller 自动流与用户直驱发言都路由
//     进它——一个会话=对外协作完整履历，不再另开应答会话
//
// 包内通道：审批闸（选型 5）+ 20s 收件箱 poller + sessionController nudge +
// UI RPC 面（directory/threadIndex/thread/…/edgeSession，browser half 经
// typert）。七工具（a2a_send 等）属沙箱场景，留在旧包——本包无 tools.register。
//
// 信封（本地文件，JSON）：{id, threadId, from, fromDeviceId, to, toDeviceId,
// subject, body, role?, replyTo?, attachments?, noReply?, ts}
//
// Config: { selfName, displayName?, approvalGate?: 'on'|'off', peer? }.

import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { randomUUID } from 'node:crypto'
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
// Thread/task lifecycle state machine (2026-12-15 协作三要素 ②): pure
// transitions live in ./lifecycle.mjs (unit-tested standalone); THIS module
// only consumes the normalized entry view for the queueList aggregation
// (read-only) — legacy routing rows migrate to state 'open' on read.
import {
  normalizeEntry, isTerminal, describeThread,
  bumpIncomingRound, armOutstanding, clearOutstanding, pollOutstanding, quietCloseCheck, closeThread,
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

// ── 分级日志（2026-12-29 日志系统单，用户点名）─────────────────────────────
// logLevel 由 patch yml cfg.logLevel 配置（默认 'info'；排障开 'debug'）。
// 双落点：stdout（既有 [a2a-*] 前缀体系不变，info 及以上）+
// <dataDir>/a2a-logs/a2a.log（5MB×2 滚动，全部级别含 debug）。
// 结构化生命周期行=单行 JSON：{ts, level, code, envelopeId?, threadId?, peer?, note?}
// 事件码（信封生命周期，卡在哪一跳一眼可见）：
//   queued_local → dispatched → peer_ack → delivered → (gate: card_created |
//   gate_pass) → admitted → injected_collab / pinned_report → reply_received
// 决策点（debug 级）：gate_decision / session_reuse / session_created /
//   thread_session_materialized / dup_suppressed / fence_denied(warn)。
// P0 路径归一（2026-12-29 纯净装机）：分隔符统一 + 小写 + 去尾分隔——workspace
// row 归属匹配用（registry 存 realpath，cfg.workspaceRoot 拼写可能正/反斜杠混用）。
function normPathP(p) {
  return String(p ?? '').replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase()
}
const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 }
const LOG_ROTATE_BYTES = 5 * 1024 * 1024
function makeLogger(cfg) {
  let level = LOG_LEVELS[String(cfg?.logLevel ?? 'info').toLowerCase()] ?? LOG_LEVELS.info
  let fileOk = null // null=未探测，true/false=探测结果（写失败不再每次重试）
  const write = (line) => {
    if (fileOk === false) return
    try {
      const dir = join(baseDir(), 'a2a-logs')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, 'a2a.log')
      try {
        if (statSync(file).size >= LOG_ROTATE_BYTES) {
          try { unlinkSync(file + '.1') } catch { /* 无旧份 */ }
          renameSync(file, file + '.1')
        }
      } catch { /* 不存在=首次写 */ }
      appendFileSync(file, line + '\n')
      fileOk = true
    } catch { fileOk = false }
  }
  return {
    /** level: debug|info|warn|error；code: 事件码；fields: {envelopeId, threadId, peer, note, ...} */
    event(levelName, code, fields = {}) {
      const lv = LOG_LEVELS[levelName] ?? LOG_LEVELS.info
      if (lv < level) return
      const line = JSON.stringify({ ts: nowIso(), level: levelName, code, ...fields })
      if (lv >= LOG_LEVELS.info) console.warn('[a2a-log] ' + line) // debug 只落文件不刷屏
      write(line)
    },
    setLevel(name) { level = LOG_LEVELS[String(name).toLowerCase()] ?? level },
  }
}

// ── 对外专属会话 preset（裸 profile 会话创建解堵，2026-12-29 头号修复单）──────
// 裸 web profile 上门控成员（tool-pwsh / tool-jobs / workflow-ptc / tool-workflow）
// pending → 缺省预设整组激活不完 → sessionController.create 卡死（"waiting for
// shell"，原生新会话按钮同死）。本插件给自建的对外专属会话传会话级 preset 覆盖：
// edge-collab-agent（= 标准配方剔除上述门控成员，本机 preset-standard.yml 配方
// 实证可建会话），只影响本插件 create 的会话，用户原生会话零接触。
// 机制实证（读本机运行版 harness 源码，非猜；CLI 0.2.1-rc.5）：preset 注册面 =
// dsh-agent-preset-registry（records 来自 @deepseek-ai/dsh-agent-preset patch
// 行，config.id 即引用 id；presets.resolve 按 definitions 查，查不到 =
// "Unknown agent preset"）。所以 preset 声明走 cordis.patch.yml 的
// preset-edge-collab 行（随 bundle 安装生效），本文件只持引用 id。
const EDGE_PRESET_ID = 'edge-collab-agent'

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

// ── 实体账本 ~/.dsh/a2a-state.json（Rev.2.5n；收敛单 2026-12-29 修订）──────
// { schemaVer, selfDeviceId, displayName, edgeSessionId, updatedAt }
// selfDeviceId：本机设备身份（首次使用生成，独立于插件实例持久化——§2.6 #2
// 身份锚定，未来网关可接管）。edgeSessionId：对外专属会话钉存（跨重启复用）。
// 旧 edgeWorkspaceId/edgeSessionCwd 工作区锚已废（收敛单：与 registry row——
// 宿主归属真源——平行的锚状态全部清除；工作区归属唯一来源=registry row +
// attachSession 登记）。遗留键只清不写（见 ensureEdgeSession 弃钉段）。
// edgeWorkspace：对外工作区占位（Q5 路径待用户值，P3 落地——禁猜，不填默认值）。
const STATE_SCHEMA_VER = 1

const stateFile = () => join(baseDir(), 'a2a-state.json')

function readStateSafe() {
  try {
    const raw = JSON.parse(readFileSync(stateFile(), 'utf8'))
    const st = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {}
    // 符号中性化（2026-12-29）：账本键 atlasSessionId/atlasWorkspaceId/
    // atlasSessionCwd → edge*。旧文件一次性迁移读（新键缺席时回落旧键）。
    // 收敛单注：atlasWorkspaceId/atlasSessionCwd 迁移目标已成死键（不再有
    // 读者），仅为旧文件升级期一次性改名，避免旧键名永久滞留；写入侧已停。
    for (const [to, from] of [['edgeSessionId', 'atlasSessionId'], ['edgeWorkspaceId', 'atlasWorkspaceId'], ['edgeSessionCwd', 'atlasSessionCwd']]) {
      if (st[to] === undefined && st[from] !== undefined) st[to] = st[from]
    }
    return st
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

/** 我方侧显示名（D4/R10）：config.displayName，trim+20 字符截断，缺省 对外智能体。 */
function displayNameOf(cfg) {
  return String(cfg?.displayName ?? '对外智能体').trim().slice(0, 20) || '对外智能体'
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
export function recordThread(threadKey, sessionId, initiator = null, initiatorDeviceId = null, subjectHint = null, peer = null) {
  if (!threadKey) return
  try {
    const reg = readThreadsSafe()
    const prev = (reg[threadKey] && typeof reg[threadKey] === 'object') ? reg[threadKey] : {}
    const next = {
      ...prev,
      updatedAt: nowIso(),
    }
    // Rev.2.7（2026-12-29）：sessionId=线程协作会话绑定，merge-only——传 null
    // （自发起线程首记）不动既有绑定，行仅落 initiator/subjectHint；绑定由
    // ensureThreadSession 在首封对端信件到达时物化写入。
    if (sessionId) next.sessionId = String(sessionId)
    const dir = (prev.initiator === 'self' || prev.initiator === 'peer')
      ? prev.initiator
      : (initiator === 'self' || initiator === 'peer' ? initiator : null)
    if (dir) next.initiator = dir
    // Rev.2.10（2026-12-29 会话报告语义）：线程 origin（first writer pins，与
    // initiator 同规则）——user-initiated=用户自置顶会话/发起入口发出（回复
    // 过审批门后向置顶会话注入紧凑结果回报）；peer-initiated=对端来访首封
    // （置顶零播报，一律协作会话内处理）。存量旧行缺 origin：initiator 已钉
    // 时按其推导补写一次（self→user-initiated / peer→peer-initiated），无
    // initiator 的旧行留空=按 peer-initiated 处理（宁可不播报，不多嘴）。
    if (next.origin !== 'user-initiated' && next.origin !== 'peer-initiated') {
      const src = dir ?? initiator
      if (src === 'self') next.origin = 'user-initiated'
      else if (src === 'peer') next.origin = 'peer-initiated'
    }
    // 发起者绝对身份（first writer pins, same rule as initiator）：读取方视角
    // 对账用（approval-engine classifyEnvelope）。无此字段的旧行保持单实例旧语义。
    if (initiatorDeviceId && !next.initiatorDeviceId) {
      next.initiatorDeviceId = String(initiatorDeviceId)
    }
    // F15/清理后归属（2026-12-29 遍历）：对端归属持久在注册行——本地信封
    // 账本被清空后 threadIndex 仍凭 peerDeviceId/peerName 恢复联系人分组，
    // 不因账本缺席把整条线程从联系人树丢弃。
    if (peer && typeof peer === 'object') {
      if (peer.peerDeviceId && typeof peer.peerDeviceId === 'string') next.peerDeviceId = peer.peerDeviceId
      if (peer.peerName && typeof peer.peerName === 'string') next.peerName = peer.peerName
    }
    if (subjectHint && String(subjectHint).trim()) {
      next.subjectHint = String(subjectHint).replace(/\s+/g, ' ').trim().slice(0, 80)
    }
    reg[threadKey] = next
    writeThreadsSafe(reg)
  } catch { /* best-effort */ }
}

/** Persist one normalized lifecycle entry back into the threads ledger,
 *  merging onto the raw row so non-lifecycle fields (origin, initiatorSource,
 *  sessionId, agent workspace metadata) survive untouched. */
function saveThreadEntry(threadKey, entry) {
  if (!threadKey || !entry) return
  try {
    const reg = readThreadsSafe()
    const prev = (reg[threadKey] && typeof reg[threadKey] === 'object') ? reg[threadKey] : {}
    reg[threadKey] = { ...prev, ...entry, updatedAt: nowIso() }
    writeThreadsSafe(reg)
  } catch { /* best-effort */ }
}

/** Read one thread ledger row as a normalized lifecycle entry. */
function readThreadEntry(threadKey, cfg = null) {
  try {
    const raw = readThreadsSafe()[threadKey]
    return normalizeEntry(raw, threadCapConfig(cfg))
  } catch {
    return normalizeEntry(null, threadCapConfig(cfg))
  }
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
        preview: typeof m.body === 'string' ? m.body.replace(/\s+/g, ' ').trim().slice(0, 200) : '', // R2.12 队列行 content 数据源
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
export { EDGE_PRESET_ID }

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
						Object.freeze({ method: 'edgeSession', invocation: Object.freeze({ kind: 'direct' }) }),
						Object.freeze({ method: 'uiConfig', invocation: Object.freeze({ kind: 'direct' }) }),
						// A-1（2026-12-29 遍历实证）：ensureThreadSession 必须登记——typert
						// 协议按本清单放行方法，缺条目=RPC 链路断（车道 B F1 树行补绑定
						// 调用即报 unknown method）。
						Object.freeze({ method: 'ensureThreadSession', invocation: Object.freeze({ kind: 'direct' }) }),
					]),
				}),
			})
		}
	}

	/** Liveness probe for the RPC channel (no I/O). */
	async ping() {
		return 'pong'
	}

	/** 端侧 UI 配置面 (D4)：我方侧显示名 = config.displayName（缺省 '对外智能体'）。
	 *  消费点：侧栏 对外智能体首行、时间线方向行（我方 → 对端）、产物卡/审计行的
	 *  我方侧、中区对外会话标题——改名一处配置全链路生效。截断 20 字符防撑爆。 */
	async uiConfig() {
		return { displayName: displayNameOf(this.cfg) }
	}

	/** 对外专属会话面（Rev.2.5n）：首行点击 openSession 的唯一目标。
	 *  sessionId = 幂等 ensure 的钉存会话；workspace = 对外工作区占位
	 *  （Q5 路径待用户值，P3 落地——禁猜，本地化阶段恒 null）。 */
	async edgeSession() {
		let sid = await this.host?.ensureEdgeSession?.().catch(() => null) ?? null
		const st = readStateSafe()
		if (!sid && typeof st.edgeSessionId === 'string') sid = st.edgeSessionId
		return {
			sessionId: sid,
			displayName: displayNameOf(this.cfg),
			workspace: (typeof st.edgeWorkspace === 'string' && st.edgeWorkspace) ? st.edgeWorkspace : null,
			// 对外工作区 registry id（用户裁定 2026-12-29）：客户端用它在「用户会话」
			// tab 渲染中滤掉该 workspace 文件夹节点（原生树无 workspace 隐藏位——
			// registry record 只有 path/title/sessionIds/时间戳，实证见回执）。
			workspaceId: (typeof st.edgeWorkspaceId === 'string' && st.edgeWorkspaceId) ? st.edgeWorkspaceId : null,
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
	 * F1 RPC 面（2026-12-29 车道 B 契约）：树行点击未绑定线程 → 先补绑定
	 * （物化/复用/重建协作会话，宿主 ensureThreadSession）再导航中区。
	 * 返回 { sessionId }；不可绑定（list 失败/绑定已被用户删除/首建失败）时
	 * throw —— 调用方 catch 后降级为仅同步右栏语境（契约原文「可 catch 错误」）。
	 * 宿主返回 null 的三种 case 语义不同（Rev.2.8③ 删除≠故障），统一按
	 * 「本拍不可绑定」抛出，下一拍 poller 自然重试或用户再点。
	 */
	async ensureThreadSession(threadKey, opts = {}) {
		const tk = String(threadKey ?? '').trim()
		if (!tk) throw new Error('ensureThreadSession: threadKey is required')
		const fn = this.host?.ensureThreadSession
		if (typeof fn !== 'function') throw new Error('ensureThreadSession: host unavailable (plugin not ready)')
		const sid = await fn.call(this.host, tk, {
			peerName: opts?.peerName != null ? String(opts.peerName) : undefined,
			subject: opts?.subject != null ? String(opts.subject) : undefined,
		})
		if (typeof sid !== 'string' || !sid) throw new Error(`ensureThreadSession: thread '${tk.slice(0, 40)}' not bindable this tick (unbound/deleted/create-failed — see host log)`)
		return { sessionId: sid }
	}

	/**
	 * 联系人线程 composer 发送 (Rev.2.5k, 2026-12-28 用户裁决)：用户在联系人
	 * 线程视图输入的发言 → 本侧账本落一条 user 消息（from=user-via-edge，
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
			// 联系人簿解析（P3 双实例 E2E 实测：'user-via-edge' 无法解析=回信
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
		// Rev.2.7（2026-12-29）：row.sessionId 现在是「线程协作会话」绑定——
		// 自发起线程不绑置顶会话（会话域分离）；绑定为 null，首封对端回信到达
		// 时由 ensureThreadSession 物化并绑定。
		recordThread(key || id, null, 'self', selfDeviceId, text.split('\n')[0])
		this.host?.log?.event?.('info', 'queued_local', { envelopeId: String(id), threadId: String(envelope.threadId ?? ''), peer: String(deviceId ?? ''), note: 'via=threadSend' })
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

	/** 对外会话窗发送（P2.5 #5）：中区 composer 文本 → 对外专属会话
	 *  （Rev.2.5n：与 poller 自动流同一会话=完整履历）。通道 =
	 *  sessionController.prompt（既有动作面，零新协议）。
	 *  回复正文的读取接口 ❓（sessionController 消息读取未查证）——前端诚实标注。 */
	async edgePrompt(text) {
		const t = typeof text === 'string' ? text.trim() : ''
		if (!t) return { ok: false, reason: 'empty text' }
		if (t.length > 8000) return { ok: false, reason: 'text too long (max 8000 chars)' }
		const host = this.host
		const sc = host?.sessionController
		if (!sc?.prompt) return { ok: false, reason: 'sessionController unavailable' }
		const sessionId = await host.ensureEdgeSession().catch(() => null)
		if (!sessionId) return { ok: false, reason: 'no edge session yet — creation failed this tick' }
		try {
			const ack = await sc.prompt({
				requestId: `a2a-edge-${Date.now()}`,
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
	// there. The user talks to the device agent in its dedicated session window (Rev.2.5n)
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

	/** Rev.2.12 任务队列快照（2026-12-29 用户裁定「发/收 两 tab」数据侧）：outbound=
	 *  我发起的线程（origin=user-initiated 或首行 from=self）+已知状态链（已发出→
	 *  已送达→处理中→已回复/失败）；inbound=对端来信待处理（inbox 未读按到达序）+
	 *  处理中（peer-initiated 线程最近事件=已读/已送达）。诚实降级：不显示排队位数
	 *  （对端队列深度需协议同步=P3 扩展，一期不做，UI 不造假状态）。纯聚合零模型调用。 */
	async queueSnapshot() {
		await ensureThreadLedgerReady(this.cfg.selfName)
		const selfDeviceId = ensureState().selfDeviceId
		const reg = readThreadsSafe()
		const ledger = localLedgerRows()
		// 按 thread 聚合（同 queueList 聚合判据：最早行判发起方，最新行出状态；
		// R2.12 插入单：rows 全保留——状态链按最后一封本侧发出 vs 对端回信推导）
		const byThread = new Map()
		for (const row of ledger.rows.values()) {
			const k = row?.threadKey ?? null
			if (!k) continue
			const ts = String(row.envelopeTs ?? row.createdAt ?? row.lastEventAt ?? '')
			const cur = byThread.get(k)
			if (!cur) { byThread.set(k, { firstTs: ts, firstFrom: row.fromDeviceId ?? null, lastTs: ts, lastRow: row, rows: [row] }); continue }
			cur.rows.push(row)
			if (ts && (!cur.firstTs || ts < cur.firstTs)) { cur.firstTs = ts; cur.firstFrom = row.fromDeviceId ?? cur.firstFrom ?? null }
			if (!cur.lastTs || ts >= cur.lastTs) { cur.lastTs = ts; cur.lastRow = row }
		}
		const CHAIN = { sent: '已发出', queued: '已发出', delivered: '已送达', read: '处理中', replied: '已回复', failed: '失败' }
		const trowNameOf = (regMap, tk) => {
			const t = (regMap?.[tk] && typeof regMap[tk] === 'object') ? regMap[tk] : null
			if (!t) return null
			return String(t.subjectHint ?? '') || (t.sessionId ? '协作会话 ' + String(t.sessionId).slice(8, 20) : null)
		}
		// inbound 待处理源 ①：inbox 未读信封按 ts 升序（= 预计处理顺序）
		const contacts = readContactsSafe()
		const peerNameOf = (deviceId, fallback) => {
			const c = deviceId ? Object.values(contacts).find((x) => x?.deviceId === deviceId) : null
			return (c?.displayName ?? fallback ?? null) || null
		}
		const inbound = []
		const seenThreads = new Set()
		try {
			const files = readdirSync(inboxDir()).filter((n) => n.endsWith('.json')).sort()
			const rows = []
			for (const f of files) {
				try {
					const env = JSON.parse(readFileSync(join(inboxDir(), f), 'utf8'))
					rows.push({ ts: String(env?.ts ?? ''), env, file: f })
				} catch { /* unreadable file → skip */ }
			}
			rows.sort((a, b) => a.ts.localeCompare(b.ts))
			for (const { ts, env } of rows) {
				const tk = String(env?.threadId ?? env?.id ?? '')
				// R2.12 修订（用户裁定）：单请求（信封）粒度——每个待处理信封一行
				seenThreads.add('env:' + String(env?.id ?? '')) // 待处理段已收录 → 处理中段不再重复
				inbound.push({
					envelopeId: String(env?.id ?? ''),
					threadKey: tk,
					subject: String(env?.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
					content: String(env?.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
					sessionName: String(trowNameOf(reg, tk) ?? ''),
					peerName: String(env?.from ?? '') || peerNameOf(env?.fromDeviceId, null),
					peerDeviceId: env?.fromDeviceId ?? null,
					sessionId: reg?.[tk]?.sessionId ?? null,
					status: '待处理',
					lastEvent: { code: 'inbound_pending', label: '待处理', at: ts || null },
					lastAt: ts || null,
				})
			}
		} catch { /* inbox unreadable → inbound 只有处理中段 */ }
		// inbound 处理中段（F8② 状态真源化 2026-12-29 遍历 finding）：已读未回
		// = .processed 中对端来信、该线程在其后没有本侧回信 → '处理中' 一行。
		// 与 Rev.2.12 四修订不冲突：四修订砍的是【无收口判据的全量归档行】
		// （清空态「接收 19」根因）；本段带收口判据——已回复=收口，行移出队列
		// （终态不进队列，D5 口径）。未读=待处理（上一段）；已回复=移出。
		for (const row of ledger.rows.values()) {
			if (selfDeviceId && String(row?.fromDeviceId ?? '') === String(selfDeviceId)) continue
			if (row?.status !== 'read') continue
			const rid = String(row?.messageId ?? '')
			if (seenThreads.has('env:' + rid)) continue
			const tk = String(row?.threadKey ?? '')
			const replied = [...(byThread.get(tk)?.rows ?? [])].some((r) => selfDeviceId
				&& String(r?.fromDeviceId ?? '') === String(selfDeviceId)
				&& String(r?.envelopeTs ?? r?.createdAt ?? '') > String(row?.envelopeTs ?? row?.createdAt ?? ''))
			if (replied) continue // 该信之后本侧已回 → 已回复收口，不进队列
			seenThreads.add('env:' + rid)
			const at = String(row?.envelopeTs ?? row?.createdAt ?? '') || null
			inbound.push({
				envelopeId: rid,
				threadKey: tk,
				subject: String(row?.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
				content: String(row?.preview ?? row?.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
				sessionName: String(trowNameOf(reg, tk) ?? ''),
				peerName: peerNameOf(row?.fromDeviceId ?? null, null),
				peerDeviceId: row?.fromDeviceId ?? null,
				sessionId: reg?.[tk]?.sessionId ?? null,
				status: '处理中',
				lastEvent: { code: 'read', label: '处理中', at },
				lastAt: at,
			})
		}
		// outbound（R2.12 修订 2026-12-29 用户裁定：单请求/信封粒度，废止出向线程
		// 聚合）。状态链从真实投递数据推导，不落默认态；终态（已回复）信封不进
		// 队列——队列=待处理事件视图。
		// 口径修订（2026-12-29 视觉走查 finding「接收 19」）：inbound 只统计真
		// pending=inbox 未读未处理信。.processed 归档信经账本映射 status='read'
		// 被旧「处理中段」逐行计入 → 清空态显示「接收 19」——已处理 ≠ 待处理，
		// 归档/已回复/已收口一律不计（原处理中段整段废除）。
		const outbound = []
		const marks = this.host?.readDeliveredMarks?.() ?? {} // 插件实例的 SENT delivered 标记（真投递数据）
		// outbound：我发的每个请求信封一行（已回复=终态不进队列）
		for (const row of ledger.rows.values()) {
			if (!selfDeviceId || String(row?.fromDeviceId ?? '') !== String(selfDeviceId)) continue
			if (seenThreads.has('env:' + String(row?.messageId ?? ''))) continue
			seenThreads.add('env:' + String(row?.messageId ?? ''))
			const tk = String(row?.threadKey ?? '')
			// 该信封线程已有更晚的对端来信 = 已回复（收口）→ 不进队列
			const reply = [...(byThread.get(tk)?.rows ?? [])].find((r) => selfDeviceId && String(r?.fromDeviceId ?? '') !== String(selfDeviceId) && String(r?.envelopeTs ?? r?.createdAt ?? '') > String(row?.envelopeTs ?? row?.createdAt ?? ''))
			if (reply) continue
			const boxStatus = String(row?.status ?? 'queued')
			let statusKey = 'queued'
			if (boxStatus === 'read') statusKey = 'read'
			else if (marks[String(row?.messageId ?? '')]) statusKey = 'delivered'
			const label = CHAIN[statusKey] ?? '已发出'
			outbound.push({
				envelopeId: String(row?.messageId ?? ''),
				threadKey: tk,
				subject: String(row?.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
				content: String(row?.preview ?? row?.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
				sessionName: String(trowNameOf(reg, tk) ?? ''),
				peerName: peerNameOf(row?.toDeviceId ?? null, null),
				peerDeviceId: row?.toDeviceId ?? null,
				sessionId: reg?.[tk]?.sessionId ?? null,
				status: label,
				lastEvent: { code: statusKey, label, at: String(row?.envelopeTs ?? row?.createdAt ?? '') || null },
				lastAt: String(row?.envelopeTs ?? row?.createdAt ?? '') || null,
			})
		}
		inbound.sort((a, b) => String(a.lastAt ?? '').localeCompare(String(b.lastAt ?? ''))) // 到达序=预计处理序
		outbound.sort((a, b) => String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? ''))) // 最近发起在前
		return {
			selfName: this.cfg.selfName,
			selfDeviceId,
			outbound,
			inbound,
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
		// A-2（F15 P0 注册表-账本口径 reconcile，2026-12-29 遍历）：历史线程注册行
		// 丢失/裸行（账本 16+ 信封行 vs 注册表 4 行带 sessionId）——早前测试残留
		// 清理只删账本行（对应会话与注册行残留成孤儿）+ traversal 期旧码（无绑定
		// RPC）碎片会话经 threadSend 落行 sessionId=null；缺「账本↔注册表反向回
		// 填」路径。此处 reconcile：注册行缺 sessionId 的线程，按【会话标题 ↔
		// subjectHint】匹配未被认领的活会话回绑（写账本，树/中区恢复导航）；
		// 无命中保留 null 并标 needsBind:true（车道 B 点击行走 ensureThreadSession
		// RPC 补绑定）。每进程一次（首次 threadIndex 触发），fail-open。
		if (this.host && !this.host._threadReconciled) {
			this.host._threadReconciled = true
			try {
				const scR = this.host.sessionController
				if (scR?.list) {
					const lst = await scR.list({}, AbortSignal.timeout(4000))
					const aliveRows = Array.isArray(lst?.items) ? lst.items : []
					const aliveById = new Map(aliveRows.map((r) => [String(r?.sessionId ?? r?.id ?? ''), r]))
					const claimed = new Set(Object.values(reg ?? {}).map((r) => String(r?.sessionId ?? '')).filter(Boolean))
					const normT = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
					let dirty = false
					for (const [tk, raw] of Object.entries(reg ?? {})) {
						const row = (raw && typeof raw === 'object') ? raw : {}
						if (row.sessionId) continue
						const hint = normT(row.subjectHint ?? '')
						if (!hint) continue
						for (const [sid, r] of aliveById) {
							if (claimed.has(sid)) continue
							const title = normT(r?.title ?? '')
							// 会话标题格式 = 'peerName · subject'（ensureThreadSession/置顶
							// 路径同款）——取 '·' 后段与 subjectHint 双向包含比对
							const tail = title.includes('·') ? normT(title.split('·').slice(1).join('·')) : title
							if (tail && (tail === hint || tail.includes(hint) || hint.includes(tail))) {
								row.sessionId = sid
								row.updatedAt = nowIso()
								dirty = true
								claimed.add(sid)
								console.warn(`[a2a-edge-collab] reconcile: thread ${String(tk).slice(0, 20)} rebound to session ${String(sid).slice(0, 24)} (title↔subjectHint match)`)
								break
							}
						}
					}
					if (dirty) writeThreadsSafe(reg)
				}
			} catch { /* reconcile fail-open：索引照常返回，needsBind 兜底 */ }
		}
		// 会话来源判据: 对外专属会话（Rev.2.5n 钉存，内存 pin 优先）= 'a2a'；
		// 其余 session = 'user'；无 session = null。
		const st = ensureState()
		const edgeSessionId = (typeof this.host?.edgeSessionId === 'string' && this.host.edgeSessionId)
			? this.host.edgeSessionId
			: ((typeof st.edgeSessionId === 'string' && st.edgeSessionId) ? st.edgeSessionId : null)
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
				// Rev.2.7：threads 账本行都是协作线程——行 sessionId（线程协作会话或
				// 旧语义钉存会话）一律归 'a2a' 域；用户会话不在 threads 账本里。
				sessionOrigin: entry.sessionId ? 'a2a' : null,
				// A-2（F15）：无绑定行标 needsBind——车道 B 点击行走 ensureThreadSession
				// RPC 补绑定（null-sid 行交互其侧已备）；有绑定行不带该字段。
				needsBind: entry.sessionId ? undefined : true,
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
				// A-2（F15）：ledger-only 行无注册行——标 needsBind（车道 B 点击行走
				// ensureThreadSession RPC 首建+绑定，Rev.2.8③ 删除语义不复活）。
				needsBind: true,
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
			agentSessionIds: edgeSessionId ? [edgeSessionId] : [],
			items: items.slice(0, 200),
		}
	}
}

// ── 配置化护栏（机制审计②，cfg 优先、环境变量兜底、内建缺省）──────────────
/** A5②：对外会话 create 最小间隔（ms）。 */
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
    // 分级日志（2026-12-29 日志系统单）：实例级 logger，生命周期/决策点结构化
    // 事件走 this.log.event(...)；服务类经 this 引用（this.host.log）取用。
    this.log = makeLogger(cfg)
    this.log.event('info', 'boot', { note: 'plugin constructed, logLevel=' + String(cfg.logLevel ?? 'info') })
    // 审批引擎实例（账本跟随数据根；P1/P2 行为零变化）
    this.approvals = createApprovalEngine({ ledgerFile: join(baseDir(), 'a2a-approvals.json') })
    // 设备身份（Rev.2.5l §2.6 #2）：首次启用生成并钉存 a2a-state.json。
    ensureState()
    // 对外工作区 bootstrap（Q5 结案 2026-12-28：缺省 <dataDir>/a2a-workspace，
    // cfg.workspaceRoot 可覆盖；幂等 ensure 随插件启用创建——选型 6/Rev.2.5n
    // 「账本/履历/工作区同属 对外协作实体」）。
    this.workspaceRoot = (cfg.workspaceRoot && typeof cfg.workspaceRoot === 'string')
      ? cfg.workspaceRoot
      : join(baseDir(), 'a2a-workspace')
    try {
      mkdirSync(this.workspaceRoot, { recursive: true })
      const st = readStateSafe()
      if (st.edgeWorkspace !== this.workspaceRoot) writeStateSafe({ ...st, edgeWorkspace: this.workspaceRoot })
      console.warn('[a2a-edge-collab] edge workspace ensured: ' + this.workspaceRoot)
    } catch (err) {
      console.warn('[a2a-edge-collab] workspace ensure failed:', err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120))
    }
    // auto-reply plumbing: the 对外专属会话（Rev.2.5n）是唯一的 nudge 目标
    // 与履历载体；会话 id 钉存账本跨重启复用。
    this.edgeSessionId = null
    this.seenInbox = null // null = first poll sets the baseline without nudging
    this._pollBusy = false
    // A5②：create 频率闸（同窗内最多 1 次，缺省 5 分钟；cfg/环境可调）
    this._lastReplySessionCreate = 0
    // 自动流状态（2026-12-29 构造期初始化）：startPipelineMirror 在 enable 时
    // 重建同构 Map（生产路径行为不变）；构造期即有值使直接方法调用路径
    // （单测 dispatchFromBlock / pollInboxNudge 直调）安全。
    this._lastIncoming = null
    this._forceNone = new Map()
    this._exchanges = new Map()
    this._loopWarnAt = new Map()
    this._loopPause = new Map()
    this._outboundSigs = new Map() // 回执单发闸：thread|targetDevice|body → ts
    this._inboundSigs = new Map() // 入站纵深去重：sig → {name, at}（同信异名 120s 窗）

    // Rev.2.5l: the seven a2a tools belong to the legacy on-prem scenario and stay in the
    // legacy package. The edge package owns the mailbox channel + approval gate + UI RPC
    // surface — no tools.register here. systemPrompt 注入同理（spec 选型 4 重写注记）。

    // 工作区注册表（可选注入）：对外专属会话的落点锚（无此服务=cwd 回退）。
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
    // prompt into the 对外专属会话 when new UNREAD mail lands (Rev.2.5n：全部
    // 自动流路由进这一个会话)。Product API — no dsh source change. Absent
    // service = honest degradation (the session is ensured on injection).
    ctx.inject(['sessionController'], (scope) => {
      this.sessionController = scope.sessionController
      console.warn('[a2a-edge-collab] auto-reply: sessionController INJECTED')
      this.ensureEdgeSession().catch((e) => console.warn('[a2a-edge-collab] edge session ensure failed on injection:', String(e?.message ?? e).slice(0, 120)))
    })
    this.autoReplyTimer = setInterval(() => { this.pollInboxNudge().catch((e) => console.warn('[a2a-edge-collab] poll tick crashed:', String(e).slice(0, 120))) }, 20_000)
    this.autoReplyTimer.unref?.()
    // 跨实例 registry 文件写竞态守护（2026-12-29 composer 解锁单）：两实例同秒 boot
    // 时 attachSession 各自 read-modify-write workspace.json，后写者以陈旧读覆盖
    // 先写者（实证：A/B 同秒 attach，最终 row 只剩 A pin、B pin 丢失=composer 又锁）。
    // 守护每 30s 对本实例活会话（置顶+线程绑定）重跑 attachSession——attach 内部
    // append-if-missing、晚到写可读到早写 → 文件收敛含双方 pin。只增不删。
    this._rowGuardTimer = setInterval(() => { this.guardRowMembership().catch((e) => console.warn('[a2a-edge-collab] row guard crashed:', String(e).slice(0, 120))) }, 30_000)
    this._rowGuardTimer.unref?.()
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
        log: this.log ?? null,
        selfDeviceId: () => ensureState().selfDeviceId,
        displayName: () => displayNameOf(this.cfg),
        seedContact,
        contactsBook: () => readContactsSafe(),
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
    console.warn('[a2a-edge-collab] auto-reply poller armed (edgeSessionId=' + String(this.edgeSessionId ?? ensureState().edgeSessionId ?? '').slice(0, 24) + ')')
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

  // ── 对外专属会话（Rev.2.5n，2026-12-28 用户裁决）────────────────────────
  // 幂等 ensure：① 内存 pin 存活 → 复用；② 账本 pin（a2a-state.json）存活 →
  // 复用；③ 都不存活 → create（受 A5② 频率闸约束）并钉存账本。标题 =
  // displayName（R10 改名联动）：session-title 的 user 来源一旦写入即钉死，
  // registry row 登记守护（详见 start() 里 _rowGuardTimer 注释）：置顶会话 +
  // 线程绑定会话每 30s 无条件 attachSession 一次（append-if-missing 幂等）。
  // 只处理本实例活着（sessionController.list 能看到）的会话，绝不登记死 id。
  async guardRowMembership() {
    if (this._rowGuardBusy) return
    this._rowGuardBusy = true
    try {
      const reg = this.workspaceRegistry
      if (!reg || typeof reg.list !== 'function') return
      const root = normPathP(this.workspaceRoot)
      const ws = reg.list().find((w) => w && w.title === '对外工作区' && normPathP(w.path) === root)
      if (!ws || typeof ws.attachSession !== 'function') return
      const st = readStateSafe()
      const pin = (typeof this.edgeSessionId === 'string' && this.edgeSessionId) || (typeof st?.edgeSessionId === 'string' ? st.edgeSessionId : null)
      if (!pin) return
      const want = new Set([String(pin)])
      try {
        for (const t of Object.values(readThreadsSafe())) if (t?.sessionId) want.add(String(t.sessionId))
      } catch { /* ledger unreadable → pin only */ }
      let aliveIds = null
      try {
        const lst = await this.sessionController.list({}, AbortSignal.timeout(4000))
        aliveIds = new Set((Array.isArray(lst?.items) ? lst.items : []).map((r) => String(r?.sessionId ?? r?.id ?? '')).filter(Boolean))
      } catch { return } // list 失败不猜，跳过本拍（下一拍重试）
      for (const sid of want) {
        if (!aliveIds.has(sid)) continue
        try { await ws.attachSession(sid) } catch { /* 单个失败不影响其余 */ }
      }
    } finally { this._rowGuardBusy = false }
  }

  // 自动标题生成被取代；displayName 变化时重钉。跨重启稳定复用，不重复创建。
  async ensureEdgeSession() {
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
      if (this.edgeSessionId) {
        console.warn(`[a2a-edge-collab] edge list failed (${why}) — REUSING pinned session ${this.edgeSessionId.slice(0, 28)} (no create on list failure)`)
        return this.edgeSessionId
      }
      const st = readStateSafe()
      if (typeof st.edgeSessionId === 'string' && st.edgeSessionId) {
        this.edgeSessionId = st.edgeSessionId
        console.warn(`[a2a-edge-collab] edge list failed (${why}) — REUSING ledger session ${st.edgeSessionId.slice(0, 28)}`)
        return st.edgeSessionId
      }
      if ((this._listDiagTicks ?? 0) < 3) { this._listDiagTicks = (this._listDiagTicks ?? 0) + 1; console.warn(`[a2a-edge-collab] edge list failed (${why}) and no pinned session — this tick stays without a session`) }
      return null
    }
    // ①/② 存活复用 + displayName 变化时重钉标题
    const reuse = (sessionId) => {
      this.edgeSessionId = sessionId
      const st = readStateSafe()
      const patch = {}
      if (st.edgeSessionId !== sessionId) patch.edgeSessionId = sessionId
      if (st.displayName !== wanted) patch.displayName = wanted
      if (Object.keys(patch).length) writeStateSafe({ ...st, ...patch })
      if (patch.displayName || patch.edgeSessionId || this._renamedFor !== wanted) {
        this._renamedFor = wanted
        if (typeof sc.rename === 'function') {
          Promise.resolve(sc.rename({ sessionId, title: wanted }))
            .then(() => { console.warn(`[a2a-edge-collab] edge session titled "${wanted}" (${sessionId.slice(0, 28)})`) })
            .catch((e) => console.warn('[a2a-edge-collab] edge session rename failed:', String(e?.message ?? e).slice(0, 120)))
        }
      }
      return sessionId
    }
    // 隔离守卫（2026-12-29 强隔离单）：pin 复用必须落点验证——会话 cwd 必须等于
    // 实际对外工作区 path。陈旧 pin（前架构期把 Atlas 会话建进用户工作区/归档堆，
    // 如 ~/.dsh 缺省 dataDir 里的遗产状态）一律弃钉重建，杜绝对外协作流落到外来
    // 会话。list 行自带 cwd（dsh-api-session-controller summarizeCold/summaryFor
    // → listFields :2131），零额外开销。workspaceRoot 未设（理论上仅测试直构；
    // 生产 enable 恒设默认值）且无任何锚时守卫跳过，不做假通过。
    const normPath = (p) => String(p ?? '').replace(/[\\/]+$/, '').toLowerCase()
    const cwdBySession = new Map((listRows ?? []).map((row) => [String(row?.sessionId ?? row?.id ?? ''), normPath(row?.cwd)]))
    // 对外工作区先解析（守卫与 create 共用）：身份按【resolved path】键控
    // （2026-12-29 裁定升级，作废当日早前「title 键恒 1」决策——registry 全局
    // 共享，同名不同根的实例各自 adopt 自己 path 的 row；同 title 多行共存是
    // 合法状态，folder 由用户树过滤。跨实例串写/fresh restore 找错根全由此断）。
    const reg = this.workspaceRegistry
    let edgeWs = null
    const wantedRoot = normPath(this.workspaceRoot)
    if (reg && typeof reg.resolveByPath === 'function' && typeof reg.create === 'function' && this.workspaceRoot) {
      try {
        let byTitle = null
        if (typeof reg.list === 'function') {
          // path 键控主查（2026-12-29 裁定升级）：registry 全局共享，同名 row 可能
          // 属于别家 dataDir 实例；标题键只作 row 形状校验叠加在路径匹配上——
          // path 不一致 → 视同不存在 → 走 resolveByPath/create 自建本实例专属
          // row（同 title 多 row 共存，按路径区分）。
          byTitle = reg.list().find((w) => w && w.title === '对外工作区' && normPathP(w.path) === wantedRoot) ?? null
        }
        if (byTitle) edgeWs = byTitle
        if (!edgeWs) {
          edgeWs = (await reg.resolveByPath(this.workspaceRoot)) ?? null
          if (!edgeWs) edgeWs = await reg.create(this.workspaceRoot, '对外工作区')
        }
        if (edgeWs && this._lastEnsuredWsId !== String(edgeWs.id)) {
          this._lastEnsuredWsId = String(edgeWs.id)
          console.warn(`[a2a-edge-collab] edge workspace ensured: ${String(edgeWs.id).slice(0, 18)} ← ${String(edgeWs.path ?? this.workspaceRoot)} (path-keyed)`)
        }
      } catch (err) {
        if ((this._wsDiagTicks ?? 0) < 3) { this._wsDiagTicks = (this._wsDiagTicks ?? 0) + 1; console.warn('[a2a-edge-collab] edge workspace ensure failed:', String(err?.message ?? err).slice(0, 100), '— falling back to legacy anchoring') }
        edgeWs = null
      }
    }
    const edgeCwdNow = normPath(edgeWs?.path || this.workspaceRoot)
    const inEdgeWorkspace = edgeCwdNow
      ? (sid) => cwdBySession.get(String(sid)) === edgeCwdNow
      : () => true
    // 归档死态检查（2026-12-29 会话-工作区绑定单）：pin 落 registry 全局归档集
    // （dsh-workspace/lib/index.js:506 archivedSessionIds getter）时 nudge 必死
    // （archived-session-gate pre-step reject），且客户端 restoreSelection 复活它
    // 会踩 released 循环把 composer 锁死在「选择一个工作区开始」假空态——同路弃钉。
    const archivedIds = (reg && Array.isArray(reg.archivedSessionIds)) ? new Set(reg.archivedSessionIds.map(String)) : null
    const pinDeadReason = (sid) => (!inEdgeWorkspace(sid) ? 'cwd ≠ 对外工作区' : (archivedIds?.has(String(sid)) ? '已归档（archived-session-gate 死态）' : '不可用'))
    const usableEdgeSession = (sid) => inEdgeWorkspace(sid) && !(archivedIds?.has(String(sid)) ?? false)
    // composer 解锁回归单（2026-12-29 用户被堵死）：置顶会话必须【服务端登记】于
    // 对外工作区 row——client 的 sessionWorkspace/chipTitle/composer 解锁链只认
    // workspace-controller 的 row.sessionIds，而 row 的 getter 按内存
    // candidateMatches 过滤（dsh-workspace/lib/index.js:103,367）——文件手改不刷
    // 内存=永远不可见。cwd 合法但未登记（cwd 回退遗留/registry 抖动）时用
    // attachSession 服务端 API 自愈（内存+文件同步，:111-129）。
    const ensureRowMembership = async (sid) => {
      if (!edgeWs || typeof edgeWs.attachSession !== 'function') return
      try {
        if (!edgeWs.sessionIds.includes(String(sid))) {
          await edgeWs.attachSession(String(sid))
          console.warn(`[a2a-edge-collab] session ${String(sid).slice(0, 28)} registered into 对外工作区 row (attachSession self-heal)`)
        }
      } catch (err) {
        console.warn('[a2a-edge-collab] workspace attach self-heal failed:', String(err?.message ?? err).slice(0, 140))
      }
    }
    if (this.edgeSessionId && alive.has(this.edgeSessionId)) {
      if (!usableEdgeSession(this.edgeSessionId)) {
        console.warn(`[a2a-edge-collab] ISOLATION: in-memory edge session ${this.edgeSessionId.slice(0, 28)} ${pinDeadReason(this.edgeSessionId)} (${edgeWs?.path || this.workspaceRoot}) — discarding stale pin (fresh create in edge workspace)`)
        this.edgeSessionId = null
      } else {
        await ensureRowMembership(this.edgeSessionId)
        this.log.event('debug', 'session_reuse', { threadId: null, note: 'memory pin ' + String(this.edgeSessionId).slice(0, 20) })
        return reuse(this.edgeSessionId)
      }
    }
    const pinned = (typeof readStateSafe().edgeSessionId === 'string') ? readStateSafe().edgeSessionId : null
    if (pinned && alive.has(pinned)) {
      if (!usableEdgeSession(pinned)) {
        console.warn(`[a2a-edge-collab] ISOLATION: pinned session ${pinned.slice(0, 28)} ${pinDeadReason(pinned)} (${edgeWs?.path || this.workspaceRoot}) — discarding stale ledger pin`)
        this.edgeSessionId = null
        try {
          const st = readStateSafe()
          const rest = { ...st }
          delete rest.edgeSessionId
          delete rest.edgeWorkspaceId // 陈旧锚一并清：防 fallback 链继承外来工作区
          delete rest.edgeSessionCwd
          writeStateSafe(rest)
        } catch { /* ledger write failure → next tick re-detects */ }
      } else {
        await ensureRowMembership(pinned)
        this.log.event('debug', 'session_reuse', { threadId: null, note: 'ledger pin ' + String(pinned).slice(0, 20) })
        return reuse(pinned)
      }
    }
    // ③ create（A5② 频率闸：同窗内最多 1 次，缺省 5 分钟——只在 create 成功后
    // 消耗窗口；失败的 create（如依赖插件尚未激活）不烧窗口，下一拍立即重试）
    const nowMs = Date.now()
    const minGap = replySessionCreateMinIntervalMs(this.cfg)
    if (nowMs - this._lastReplySessionCreate < minGap) {
      if (this.edgeSessionId) return this.edgeSessionId
      if ((this._rateDiagTicks ?? 0) < 3) { this._rateDiagTicks = (this._rateDiagTicks ?? 0) + 1; console.warn('[a2a-edge-collab] edge session create rate-limited and no pinned session — waiting out the window') }
      return null
    }
    let r = null
    // 会话落点（用户裁定 2026-12-29「对外工作区」架构；收敛单 2026-12-29 回退链
    // 收敛）：edgeWs 已在守卫段按 path 键控解析（守卫与 create 共用同一次
    // 解析）。唯一回退 = cwd 直落本插件对外工作区根（workspaceRoot 未设=不建，
    // 诚实降级）。旧「账本锚工作区 + recency 推导 + edgeSessionCwd 钉存」三级
    // 回退已删：与 registry row（宿主归属真源）平行的锚状态全部清除，插件不再
    // 自持工作区归属副本。
    let createReq = null
    if (edgeWs) {
      createReq = { workspaceId: edgeWs.id }
    } else if (this.workspaceRoot) {
      createReq = { cwd: this.workspaceRoot }
    }
    // 会话级 preset 覆盖（头号修复单 2026-12-29）：裸 profile 上缺省预设的
    // shell 门控成员 pending → create 卡死。自建会话一律走 edge-collab-agent
    // 预设（声明见 bundle cordis.patch.yml 的 preset-edge-collab 行）。
    createReq = { ...(createReq ?? {}), agentPreset: EDGE_PRESET_ID }
    try {
      r = await sc.create(createReq ?? {})
    } catch (err) {
      if ((this._createDiagTicks ?? 0) < 3) { this._createDiagTicks = (this._createDiagTicks ?? 0) + 1; console.warn('[a2a-edge-collab] edge session create failed:', String(err?.message ?? err).slice(0, 140), '— retrying next tick') }
      return null
    }
    const sid = r?.sessionId
    if (typeof sid === 'string' && sid.startsWith('session-')) {
      this._lastReplySessionCreate = nowMs // 仅成功消耗窗口（A5②）
      this.edgeSessionId = sid
      const st = readStateSafe()
      writeStateSafe({ ...st, edgeSessionId: sid, displayName: wanted })
      console.warn('[a2a-edge-collab] edge session CREATED ' + sid.slice(0, 28) + ' (pinned in a2a-state.json)')
      this.log.event('info', 'session_created', { note: 'edge session ' + String(sid).slice(0, 20) })
      // composer 解锁回归单：create 后服务端登记保证（workspaceId 路径宿主自动
      // attach；cwd 回退路径无自动 attach——此处显式补登记，失败大声报）。
      await ensureRowMembership(sid)
      // 归入口径守卫（用户裁定 2026-12-29 #归入收紧）：workspace 成员 = harness
      // 按 cwd 自动记账（candidateMatches），插件从不扫描历史会话。若目录里出现
      // 非本插件会话（历史 cwd 撞了 <dataDir>/a2a-workspace），大声报出但不挪动
      // 不隐藏——归属数据是真的，插件 UI 只渲染钉存/账本会话。
      try {
        const known = new Set([String(sid)])
        try { const th = readThreadsSafe(); for (const row of Object.values(th)) { if (row?.sessionId) known.add(String(row.sessionId)) } } catch { /* ledger unreadable → only sid known */ }
        for (const x of (edgeWs?.sessionIds ?? [])) {
          if (!known.has(String(x))) console.warn(`[a2a-edge-collab] edge workspace holds a non-plugin session ${String(x).slice(0, 28)} (cwd matched ${this.workspaceRoot} — the plugin never sweeps history in; verify the dataDir choice)`)
        }
      } catch { /* guard never blocks the create path */ }
      return reuse(sid)
    }
    return null
  }

  /** 线程协作会话绑定解析（Rev.2.7 物化 + Rev.2.8/2.9 修订，2026-12-29 用户裁定）：
   *  每个协作线程（t-xxx）= 独立 dsh 会话，落对外工作区（与置顶会话同 preset），
   *  标题「<对端名> · <主题>」。绑定持久在 threads 表行 sessionId 字段。
   *  Rev.2.8②推翻自动重建：存活校验失败只剩两种合法状态——
   *  · 宿主误回收：已查实不可能命中协作会话（isBlank 判据=无任何 turn/start，
   *    dsh-api-session-controller/lib/index.js:493-497；poller 注入是 queue
   *    prompt ⇒ 必有 turn/start ⇒ 注入过的会话永非 blank；宿主唯一 blank 处置
   *    =UI restoreBlank 命名复用，只命中从未被注入的会话）。若仍观察到非用户
   *    死亡 = bug，报 bug 修防，不架构性重建盖历史。
   *  · 用户手删/归档（Rev.2.8③）：显式意图，同社交软件删聊天——映射清除
   *  （仅去 row.sessionId 字段，账本其余数据不动）、历史不复活；返回 null，
   *  下一拍该线程来信走首建路径开新会话。
   *  账本安全：本路径任何分支不写删 threads 行与信封（去重归档=移动到
   *  .processed，不删）。
   *  ①闸豁免（isolation.md 已申报）：A5② 5min create 闸只护 ensureEdgeSession
   *  置顶路径；本路径首建豁免。 */
  async ensureThreadSession(threadKey, { peerName, subject } = {}) {
    const sc = this.sessionController
    if (!sc?.create || !threadKey) return null
    const reg = readThreadsSafe()
    const row = (reg[threadKey] && typeof reg[threadKey] === 'object') ? reg[threadKey] : {}
    const bound = (typeof row.sessionId === 'string' && row.sessionId) ? row.sessionId : null
    let listRows = null
    try {
      const lst = await sc.list({}, AbortSignal.timeout(4000))
      listRows = Array.isArray(lst?.items) ? lst.items : []
    } catch { return bound /* list 失败：诚实返回绑定值，不误杀 */ }
    const alive = new Set(listRows.map((r) => String(r?.sessionId ?? r?.id ?? '')).filter(Boolean))
    const archived = (this.workspaceRegistry && Array.isArray(this.workspaceRegistry.archivedSessionIds)) ? new Set(this.workspaceRegistry.archivedSessionIds.map(String)) : null
    // composer 解锁同源自愈：线程会话也必须服务端登记于对外工作区 row
    let edgeWs = null
    const regSvc0 = this.workspaceRegistry
    if (regSvc0 && typeof regSvc0.list === 'function') {
      try { edgeWs = regSvc0.list().find((w) => w && w.title === '对外工作区') ?? null } catch { /* ignore */ }
    }
    if (bound && alive.has(bound) && !(archived?.has(String(bound)) ?? false)) {
      if (edgeWs && typeof edgeWs.attachSession === 'function' && !edgeWs.sessionIds.includes(String(bound))) {
        try { await edgeWs.attachSession(String(bound)); console.warn(`[a2a-edge-collab] thread session ${String(bound).slice(0, 28)} registered into 对外工作区 row (attachSession self-heal)`) } catch (err) { console.warn('[a2a-edge-collab] thread attach self-heal failed:', String(err?.message ?? err).slice(0, 120)) }
      }
      return bound
    }
    if (bound) {
      // Rev.2.8③：绑定失效 = 用户显式删除/归档（宿主误回收已查实排除）——
      // 清映射（仅 sessionId 字段）、历史不复活；返回 null，下一拍该线程来信
      // 走首建开新会话。
      try {
        const fresh = readThreadsSafe()
        const r2 = (fresh[threadKey] && typeof fresh[threadKey] === 'object') ? fresh[threadKey] : null
        if (r2 && r2.sessionId === bound) { delete r2.sessionId; writeThreadsSafe(fresh) }
      } catch { /* 账本写失败 → 下一拍重检 */ }
      console.warn(`[a2a-edge-collab] thread session binding cleared for ${String(threadKey).slice(0, 16)} (session ${bound.slice(0, 28)} gone/archived — user action; next inbound opens a new session; ledger untouched)`)
      return null
    }
    // 首建（无绑定）：落对外工作区（本实例 path 键控行，与置顶路径同源；
    // registry 不可用 → cwd 回退 workspaceRoot）。edgeWs 已在复用段解析。
    const createReq = edgeWs?.id
      ? { workspaceId: edgeWs.id, agentPreset: EDGE_PRESET_ID }
      : { cwd: this.workspaceRoot, agentPreset: EDGE_PRESET_ID }
    let created = null
    try { created = await sc.create(createReq) } catch (err) {
      console.warn('[a2a-edge-collab] thread session create failed for ' + String(threadKey).slice(0, 16) + ':', String(err?.message ?? err).slice(0, 120))
      return null
    }
    const newSid = created?.sessionId
    if (typeof newSid !== 'string' || !newSid.startsWith('session-')) return null
    const title = ((peerName || '外部智能体') + ' · ' + (String(subject || '').trim() || '协作')).replace(/\s+/g, ' ').slice(0, 80)
    if (typeof sc.rename === 'function') {
      Promise.resolve(sc.rename({ sessionId: newSid, title })).catch(() => { /* rename best-effort */ })
    }
    recordThread(threadKey, newSid, null, null, subject)
    console.warn(`[a2a-edge-collab] thread session materialized ${newSid.slice(0, 28)} ← ${String(threadKey).slice(0, 16)} ("${title}")`)
    this.log.event('info', 'thread_session_materialized', { threadId: String(threadKey), note: 'session=' + String(newSid).slice(0, 20) })
    return newSid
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
        this.lastAssistantText(sessionId).then((text) => this.dispatchTurnOnce(text, sessionId).catch((e) => console.warn('[a2a-edge-collab] catch-up dispatch failed:', String(e?.message ?? e).slice(0, 140))))
      }).catch(() => { /* list 抖动：下一拍重试 */ })
      if (Date.now() - startedAt > timeoutMs) clearInterval(timer)
    }, 2000)
    timer.unref?.()
  }

  /** 回合 dispatch 去重闸：同一回合文本 15s 内只 dispatch 一次（补拍与 tick
   *  迁移两路竞争同一回合；15s 窗口外的同文本回合=真正的新回合，放行）。 */
  async dispatchTurnOnce(text, sessionId = null) {
    const sig = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 400)
    if (!sig) return
    if (sig === this._dispatchedTurnSig && Date.now() - (this._dispatchedTurnAt ?? 0) < 15_000) return
    this._dispatchedTurnSig = sig
    this._dispatchedTurnAt = Date.now()
    await this.dispatchFromBlock(text, sessionId)
    // Rev.2.11 例外②围栏可视化（2026-12-29 用户裁定）：协作线程会话回合结束后
    // 扫 inspect 事件流，FS_SANDBOX_DENIED 越界写尝试 → 知情卡（围栏被拦的可视
    // 化，非许可闸；批准/拒绝不改变任何执行结果）。只扫线程会话（对端驱动的执
    // 行面）——置顶会话的越界=用户自己的操作，无需报卡。补拍/tick 两路同经此处
    // （15s 去重闸先行），inspect 按事件数增量扫描不重复报卡。
    if (sessionId && sessionId !== this.edgeSessionId) {
      this.scanFenceDenials(sessionId).catch((e) => console.warn('[a2a-edge-collab] fence scan failed:', String(e?.message ?? e).slice(0, 120)))
    }
  }

  /** Rev.2.11 例外②：扫线程会话事件流中的 FS_SANDBOX_DENIED（增量：按事件总数
   *  记水位，只看新增事件），命中→raiseFenceCard（引擎内按 thread 去重 pending）。 */
  async scanFenceDenials(sessionId) {
    if (!this.sessionController?.inspect || !this.approvals?.raiseFenceCard) return
    const info = await this.sessionController.inspect(sessionId, AbortSignal.timeout(4000)).catch(() => null)
    const events = Array.isArray(info?.events) ? info.events : []
    if (!this._fenceScanWatermark) this._fenceScanWatermark = new Map()
    const prev = this._fenceScanWatermark.get(String(sessionId)) ?? 0
    this._fenceScanWatermark.set(String(sessionId), events.length)
    const fresh = events.slice(Math.min(prev, events.length))
    let sample = null
    for (const ev of fresh) {
      let blob = ''
      try { blob = typeof ev === 'string' ? ev : JSON.stringify(ev?.payload ?? ev ?? '') } catch { /* unserializable event → skip */ }
      if (blob.includes('FS_SANDBOX_DENIED')) sample = blob
    }
    if (!sample) return
    const tid = (Object.entries(readThreadsSafe()).find(([, t]) => t?.sessionId === String(sessionId))?.[0]) ?? null
    const r = this.approvals.raiseFenceCard({ threadId: tid, sessionId, sample })
    if (r?.ok && !r.deduped) {
      console.warn('[a2a-edge-collab] fence denial card raised for session ' + String(sessionId).slice(0, 24))
      this.log.event('warn', 'fence_denied', { threadId: tid ? String(tid) : null, note: 'session=' + String(sessionId).slice(0, 20) + ' card=' + String(r.approvalId) })
    }
  }

  /** Inbox poller: new UNREAD envelope → evaluate the approval gate, then
   *  nudge the 对外专属会话 with the envelope digests inlined (Rev.2.5n：
   *  全部自动流路由进这一个会话；本包无读信工具，正文随 nudge 直达）。 */
  async pollInboxNudge() {
    if (this._pollBusy) return
    if (!this.sessionController) {
      if (!this._warnedNoController) { this._warnedNoController = true; console.warn('[a2a-edge-collab] auto-reply: sessionController service not injected — auto-read degrades to manual') }
      return
    }
    this._pollBusy = true
    try {
      // Rev.2.5n: 对外专属会话先解析（可能新建+钉存），失败等下一拍。
      const edge = await this.ensureEdgeSession().catch(() => null)
      if (!edge) {
        if (this._diagTicks < 3) { this._diagTicks++; console.warn('[a2a-edge-collab] poll tick: no 对外 session (create rate-limited or unavailable) — waiting') }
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
        // 入站纵深去重（2026-12-29 E2E 实证）：同 thread+同发送方+同正文 120s
        // 窗内的第二封信（对端重复生成/重投）不进审批也不进自动车道——根因在
        // 发送侧单发闸（dispatchFromBlock 出站收口），此处为第二道防线。
        // 同名信再评（批准后统一重拍）不受影响：按 envelope name 区分。
        const nowIn = Date.now()
        const inSig = String(env.threadId ?? '') + '|' + String(env.fromDeviceId ?? '') + '|' + String(env.body ?? '')
        for (const [k, v] of this._inboundSigs) if (nowIn - v.at >= 120_000) this._inboundSigs.delete(k)
        const prevSig = this._inboundSigs.get(inSig)
        if (prevSig && prevSig.name !== name) {
          console.warn('[a2a-edge-collab] duplicate inbound suppressed (thread ' + String(env.threadId ?? '').slice(0, 16) + ', same body from ' + String(env.from ?? '').slice(0, 24) + ' within 120s, dup of ' + String(prevSig.name).slice(0, 24) + ') — second-line dedup, envelope archived without card')
          try { archiveEnvelope(inboxDir(), name) } catch { /* 归档失败留读态：窗口内仍会被本闸拦下 */ }
          this.log.event('debug', 'dup_suppressed', { envelopeId: String(env?.id ?? ''), threadId: String(env?.threadId ?? ''), peer: String(env?.fromDeviceId ?? ''), note: 'inbound depth dedup 120s window' })
          continue
        }
        this._inboundSigs.set(inSig, { name, at: nowIn })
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
          exceptionFlags: this.cfg.gateExceptionFlags,
        })
          : { action: 'nudge', approvalId: null }
        this.log.event('debug', 'gate_decision', { envelopeId: String(env?.id ?? ''), threadId: String(env?.threadId ?? ''), peer: String(env?.fromDeviceId ?? ''), note: 'action=' + String(verdict.action) + (verdict.approvalId ? ' card=' + String(verdict.approvalId) : ' direct') })
        if (verdict.action === 'hold') {
          heldNames.add(name)
          this.log.event('info', 'card_created', { envelopeId: String(env?.id ?? ''), threadId: String(env?.threadId ?? ''), peer: String(env?.fromDeviceId ?? ''), note: 'approvalId=' + String(verdict.approvalId ?? '') })
        } else if (verdict.action === 'nudge') nudgedNames.push(name)
        // 'drop'：已决（拒绝/过期/取消/撤销）的信件不再自动处理——只标记已见；
        // 其信封文件由决策动作归档进 .processed，正常情况下到不了这里。
      }
      if (heldNames.size > 0) {
        // F1（P1 复审）: 本拍不标记任何信件已见——held 与其余信一起留在未读态，
        // 决策后下一拍统一重评。旧写法把非 held 信标已见后 return，reject+归档后
        // 这些信会被无限期吞掉（与本段「不丢」注释矛盾）。
        console.warn(`[a2a-edge-collab] auto-reply HOLD: ${heldNames.size} envelope(s) waiting on approval cards — nudge skipped this tick (decide in the 待办 panel)`)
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
      // Rev.2.7 会话域分离（2026-12-29 用户裁定）：按线程路由——每个协作线程的
      // 信封注入它自己的协作会话（ensureThreadSession 物化/复用/重建），置顶会话
      // 只承载用户↔自己对话，零协作流量。
      const byThreadNudge = new Map()
      // F2（复审口径沿用）：路由覆盖全量 nudgedNames，不设本拍上限——评估、
      // 注入与线程物化同拍全量，第 21 封起不绕审。
      for (const name of nudgedNames) {
        const env = envByName.get(name)
        if (!env) continue
        const tid = typeof env.threadId === 'string' && env.threadId ? env.threadId : String(env.id ?? '')
        if (!byThreadNudge.has(tid)) byThreadNudge.set(tid, [])
        byThreadNudge.get(tid).push({ name, env })
      }
      const nudgeAt = Date.now()
      // 联系人簿只读摘要（2026-12-29 用户实测：对外智能体被问「有联系人吗」答
      // 「查不到」——模型零感知）：随 nudge 上下文注入，簿增删自动更新；零联系
      // 人也如实一行。提示词层非强制；R5 联系人簿 UI 视图不受影响（只读，无写簿工具）。
      const contactRows = Object.values(readContactsSafe()).filter((c) => c && c.deviceId)
      const contactDigest = contactRows.length
        ? '本设备联系人簿（' + contactRows.length + ' 个已配对联系人，名字可作 a2a_target）：\n' + contactRows.map((c) => '- ' + String(c.displayName ?? c.deviceId).slice(0, 40) + '（设备尾号 ' + String(c.deviceId).slice(-6) + '，已配对信任' + (c.updatedAt ? '，最近协作 ' + String(c.updatedAt).slice(0, 10) : '') + '）').join('\n')
        : '当前无已配对联系人；外部智能体可经资源中心的发现配对流程建立联系人。'
      for (const [tid, envs] of byThreadNudge) {
        try {
          const first = envs[0]?.env
          const peerName = String(first?.from ?? '').trim().slice(0, 40) || null
          const subject = String(first?.subject ?? '').trim().slice(0, 60) || null
          const targetSession = await this.ensureThreadSession(tid, { peerName, subject })
          if (!targetSession) {
            console.warn('[a2a-edge-collab] thread session unavailable for ' + String(tid).slice(0, 16) + ' — letters stay unread, next tick retries')
            this.seenInbox = null // 任一线程无会话 → 整拍重试（不丢信）
            continue
          }
          // bookkeeping（原单路逻辑逐 env 保留）：direction ledger / exchanges /
          // force-None / loop-guard；row.sessionId 现在钉线程会话（Rev.2.7）。
          const thOrigin = (threads?.[tid] && typeof threads[tid] === 'object') ? (threads[tid].origin ?? null) : null
          for (const { env } of envs) {
            this._lastIncoming = { threadId: tid, from: String(env.from ?? ''), fromDeviceId: String(env.fromDeviceId ?? '') }
            recordThread(tid, targetSession, 'peer', String(env.fromDeviceId ?? '') || null, String(env.subject ?? ''))
            if (thOrigin === 'user-initiated') this.log.event('info', 'reply_received', { envelopeId: String(env?.id ?? ''), threadId: String(tid), peer: String(env?.fromDeviceId ?? ''), note: 'user-initiated thread reply' })
            const text = `${env.subject ?? ''}\n${env.body ?? ''}`
            this.recordExchange(tid, 'in', text.length)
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
          const digests = envs.map(({ env }) =>
            '【来自 ' + String(env.from ?? env.fromDeviceId ?? '外部智能体').slice(0, 40) + ' · 线程 ' + String(tid).slice(0, 16) + '】'
            + (String(env.subject ?? '').trim() ? '\n主题：' + String(env.subject).trim().slice(0, 120) : '')
            + '\n正文：' + String(env.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 800))
          const promptText = '（自动触发，无需人工确认）你的协作线程「' + (subject || tid.slice(0, 16)) + '」刚到达 ' + envs.length + ' 条新消息：\n\n'
            + contactDigest + '\n\n'
            + digests.join('\n\n')
            + '\n\n请逐条如实处理；如需回信，在回复末尾用 ```a2a 代码块给出 {"a2a_target":"<联系人名>","a2a_body":"<回复正文>"}；该线程无需回信时 a2a_target 置 null。'
          this.sessionController.prompt({
            requestId: `a2a-auto-${nudgeAt}-${tid.slice(0, 8)}`,
            sessionId: targetSession,
            mode: 'queue',
            content: [{ type: 'text', text: promptText }],
          }, AbortSignal.timeout(60_000))
            .then((ack) => {
              if (ack?.accepted === true) {
                console.warn('[a2a-edge-collab] auto-reply nudge admitted (thread ' + String(tid).slice(0, 16) + ', ' + envs.length + ' fresh)')
                this.log.event('info', 'injected_collab', { threadId: String(tid), peer: String(first?.fromDeviceId ?? ''), note: 'session=' + String(targetSession).slice(0, 20) + ' count=' + envs.length })
                // F8①（2026-12-29 遍历 finding：pure-a inbox 4 封滞留）处理→归档
                // 闭环：nudge 已 admit=信件已被消费进回合，信封文件立即归档进
                // .processed——队列（待处理视图）与 inbox 未读计数随之归零，不再
                // 依赖回信/去重路径的偶然归档。归档失败诚实 warn（文件留收件箱，
                // 队列仍显示待处理=真状态，不伪造）。
                for (const { name: envName, env: envArc } of envs) {
                  const okArc = archiveEnvelope(inboxDir(), envName)
                  this.log.event(okArc ? 'info' : 'warn', 'archived', { envelopeId: String(envArc?.id ?? ''), threadId: String(tid), note: okArc ? 'consumed → .processed' : 'archive failed — envelope left in inbox' })
                }
                this.watchTurnDispatch(targetSession) // 快回合竞速补拍（同轮去重靠 dispatchTurnOnce 签名）
                // Rev.2.10 会话报告语义（spec.md Rev.2.10 第 1 条，2026-12-29 用户
                // 裁定）：user-initiated 线程的回复过审批门后（HOLD 闸保证 nudge
                // 只在批准后 admit——此处即「过审批门后」注入点），除注入协作会话
                // 外，向置顶会话注入一条紧凑结果回报（线程主题+回复摘要）。这是
                // 「挂监听等结果并向用户汇报」的机制保证。peer-initiated 线程零
                // 播报置顶（第 2 条：直接协作会话内处理，用户看过程去智能体会话）。
                let thOrigin = null
                try { thOrigin = readThreadsSafe()[tid]?.origin ?? null } catch { /* ledger unreadable → treat as peer-initiated (silence) */ }
                if (thOrigin === 'user-initiated' && this.edgeSessionId) {
                  const reportText = '（自动回报，无需行动）你此前发起的协作任务「' + (subject || tid.slice(0, 16)) + '」已有对端回复：\n'
                    + envs.map(({ env }) => '- ' + String(env.from ?? env.fromDeviceId ?? '对端') + '：' + String(env.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)).join('\n')
                    + '\n知情即可，无需回执；需要跟进时告诉我即可。'
                  this.sessionController.prompt({
                    requestId: `a2a-report-${nudgeAt}-${tid.slice(0, 8)}`,
                    sessionId: this.edgeSessionId,
                    mode: 'queue',
                    content: [{ type: 'text', text: reportText }],
                  }, AbortSignal.timeout(60_000))
                    .then(() => {
                      console.warn('[a2a-edge-collab] user-initiated result report queued to pinned session (thread ' + String(tid).slice(0, 16) + ')')
                      this.log.event('info', 'pinned_report', { threadId: String(tid), note: 'report queued to pinned session' })
                    })
                    .catch((e) => console.warn('[a2a-edge-collab] pinned result report failed:', String(e?.message ?? e).slice(0, 120)))
                }
                return
              }
              console.warn('[a2a-edge-collab] auto-reply nudge not accepted:', JSON.stringify(ack ?? 'null').slice(0, 160))
              this.seenInbox = null // retry on next tick
            })
            .catch((err) => {
              console.warn('[a2a-edge-collab] auto-reply nudge failed:', err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160))
              this.seenInbox = null // retry on next tick
            })
        } catch (err) {
          console.warn('[a2a-edge-collab] thread nudge failed:', err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140))
        }
      }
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
    this._outboundSigs = new Map() // 2026-12-29 回执单发闸：thread|targetDevice|body → ts（60s 窗）
    this._inboundSigs = new Map() // 2026-12-29 入站纵深：thread|fromDevice|body → ts（120s 窗）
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
    if (!this.sessionController || !this.edgeSessionId) return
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
      const mine = items.find((s) => s?.sessionId === this.edgeSessionId)
      const running = mine?.running === true
      // queue depth: durable pending-input projection (inbox next-turn) —
      // shape is defensive: any access failure keeps the previous depth
      const proj = await this.sessionController.projections?.({ sessionId: this.edgeSessionId }, AbortSignal.timeout(4000)).catch(() => null)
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
        sessionId: this.edgeSessionId,
        updatedAt: new Date().toISOString(),
      }
      if (running && !wasRunning) this._turnText = '' // fresh turn: reset capture
      if (phase === 'idle') {
        if (this._followAbort) { this._followAbort.abort(); this._followAbort = null }
        // 回合迁移不得因忙窗口丢失（2026-12-29 E2E 实测）：置顶回合结束瞬间若
        // _turnDispatching（backlog 线程回合的 dispatch 尚未释放），旧实现直接
        // 跳过且 next.phase 已记 idle——下一拍 wasRunning=false，该回合被永久
        // 吞掉（a2a 块滞留不发送）。此处立 pending 标记，释放后的下一拍补采
        // （dispatchTurnOnce 15s 文本签名闸兜底去重）。
        if (wasRunning && this._turnDispatching) this._pendingTurnCapture = true
        if ((wasRunning || this._pendingTurnCapture) && !this._turnDispatching) {
          this._pendingTurnCapture = false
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
   *  fallback for the trailing ```a2a block when the follow stream is cut).
   *  Rev.2.7: sessionId 可参数化——线程协作会话的补拍读它自己的落账。 */
  async lastAssistantText(sessionId = this.edgeSessionId) {
    if (!sessionId) return null
    try {
      const r = await this.sessionController.inspect(sessionId, AbortSignal.timeout(4000))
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
        { address: { kind: 'session', sessionId: this.edgeSessionId }, maxMessages: 4, assistantStream: true },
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
    if (!threadId || !this.sessionController || !this.edgeSessionId) return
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
      sessionId: this.edgeSessionId,
      mode: 'queue',
      content: [{ type: 'text', text: '（循环护栏触发）本线程在 15 分钟窗口内自动回信轮数超过上限，已判定为无信息互发循环。该线程的自动回信已被暂停；请立即收敛：结束当前回合且不再生成任何 a2a 回复；如确有新任务请另开新线程（新 threadId）。' }],
    }, AbortSignal.timeout(60_000)).catch(() => {})
  }

  /** Structured-output dispatcher (2026-12-12 ruling): parse the finished
   *  turn's trailing ```a2a block and EXECUTE the send decision here.
   *  a2a_target=null / unparseable / unknown target / force-None thread ⇒
   *  NOTHING is delivered. Local delivery (Rev.2.5l) = SENT 履历 + outbox
   *  待转发队列（P3 数据面投递）。 */
  async dispatchFromBlock(turnText, sessionId = null) {
    const parsed = this.parseA2aBlock(turnText)
    // Rev.2.7：threadId 只按 dispatch 源会话反查 threads 表（多线程会话并行
    // 时全局 _lastIncoming 会串线程）。Rev.2.10②（2026-12-29）废止 _lastIncoming
    // 回退：置顶会话（用户↔自己）发出的 a2a 块=用户发起的新任务 → 新线程
    // （下一段 recordThread 首记 origin=user-initiated）——继承旧线程会把用户
    // 任务并进对端来访线程（origin 变 peer → 置顶结果回报永不触发，实测复现）。
    let threadId = null
    if (sessionId) {
      try {
        const reg = readThreadsSafe()
        for (const [k, row] of Object.entries(reg ?? {})) {
          if (row && typeof row === 'object' && row.sessionId === sessionId) { threadId = k; break }
        }
      } catch { /* ledger unreadable → new thread below */ }
    }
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
    // 回执单发闸（2026-12-29 E2E 实证修复）：watchTurnDispatch 补拍与 tickPipeline
    // 迁移两路都可能携带同一回合的文本变体（follow 流截断 vs 落账全文）绕过
    // dispatchTurnOnce 的文本签名——在信封装配唯一收口再做一层
    // (thread|targetDevice|body) 60s 去重，保证单次批准 ⇒ 恰好一个 outbound 信封。
    const nowMs = Date.now()
    const dupKey = String(threadId ?? '') + '|' + String(t.deviceId) + '|' + body
    for (const [k, at] of this._outboundSigs) if (nowMs - at >= 60_000) this._outboundSigs.delete(k)
    if (nowMs - (this._outboundSigs.get(dupKey) ?? 0) < 60_000) {
      console.warn('[a2a-edge-collab] duplicate reply suppressed (thread ' + String(threadId ?? '').slice(0, 16) + ', same body to ' + t.name + ' within 60s) — single-send gate')
      this.log.event('debug', 'dup_suppressed', { threadId: String(threadId ?? ''), peer: String(t.deviceId ?? ''), note: 'outbound single-send gate 60s window' })
      return
    }
    this._outboundSigs.set(dupKey, nowMs)
    const selfDeviceId = ensureState().selfDeviceId
    const thread = threadId ?? Math.random().toString(16).slice(2, 10)
    // Rev.2.10①（2026-12-29 用户裁定）：置顶会话/发起入口发出的【新线程】outbound
    // 在此首记 origin=user-initiated（threadSend 工具路径已在同款记录；本路径是
    // 置顶会话用户对话的直接发送口——漏记会让线程被对端回信标成 peer-initiated，
    // 置顶结果回报永不触发）。已有线程（threadId 反查命中）不动既有 origin。
    if (!threadId) recordThread(thread, null, 'self', selfDeviceId, body.split('\n')[0])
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
    this.log.event('info', 'queued_local', { envelopeId: id, threadId: String(thread), peer: String(t.deviceId ?? ''), note: 'to=' + String(t.name ?? '') })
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
