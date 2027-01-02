// ── @local/dsh-edge-collab — 端侧智能体协作（specs/002-2 Rev.2.5l 本地化）──
//
// 独立包，不依赖/不改动旧两包（a2a-dsh-collab-host / a2a-dsh-collab，管沙箱间
// 协作场景）。Rev.2.5l 终裁：本包与沙箱零耦合——数据层全部本地化（数据根 =
// $DSH_HOME 或 ~/.dsh，$DSH_HOME 未设置/空白时缺省 ~/.dsh）：
//   - 信封/账本 = <数据根>/a2a-data/ 本地文件（inbox/.processed/sent/outbox/
//     pipeline 子目录），读写走 node:fs，不经任何远端文件面
//   - 联系人簿 = <数据根>/a2a-contacts.json（选型 7）
//   - 线程账本 = <数据根>/a2a-threads.json schemaVer:2（旧行不迁移，沙箱场景归旧包）
//   - 实体账本 = <数据根>/a2a-state.json（selfDeviceId + 对外专属会话钉存 +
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
// typert）。七工具（a2a_send 等）属沙箱场景，留在旧包——本包全局工具面唯一
// 例外=只读信息工具 a2a_edge_workspace_info（2026-12-30 工作区新语义，见下）。
//
// 信封（本地文件，JSON）：{id, threadId, from, fromDeviceId, to, toDeviceId,
// subject, body, role?, replyTo?, attachments?, noReply?, ts}
//
// Config: { selfName, displayName?, approvalGate?: 'on'|'off', peer? }.

import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { randomUUID, createHash } from 'node:crypto'
import { createLogger } from './logger.mjs'
// 工作区新语义（2026-12-30 用户裁定）：对外工作区专用语义的真源模块——
// 判定/守卫口径（isEdgeWorkspaceRow / newSessionWorkspaceId，client 侧同词实现）
// 与 a2a_edge_workspace_info 全局工具的文案/列目录实现（本文件只用后两者）。
import {
  WORKSPACE_INFO_TOOL_NAME,
  buildWorkspaceInfo,
} from './workspace-info.mjs'
import { createFirewallService, resolveFirewallDecision } from './firewall.mjs'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { resolveConfiguredPath, resolveDshRoot, isDshHomeConfigured, userHome, resolveUserPath } from './home-paths.mjs'
import { repairLegacyLetterEvents } from './session-letter-repair.mjs'
// Thread/task lifecycle state machine (2026-12-15 协作三要素 ②): pure
// transitions live in ./lifecycle.mjs (unit-tested standalone); THIS module
// only consumes the normalized entry view for the queueList aggregation
// (read-only) — legacy routing rows migrate to state 'open' on read.
import {
  normalizeEntry, isTerminal, describeThread,
  bumpIncomingRound, armOutstanding, clearOutstanding, pollOutstanding, quietCloseCheck, resolveQuietCloseMs, closeThread,
  buildTerminalAnnotation, parseTerminalAnnotation, TERMINAL_ANNOTATION_MARKER,
  DEFAULT_MAX_ROUNDS, DEFAULT_TTL_MS,
} from './lifecycle.mjs'
// Approval engine (P1 of 002-2, 选型 5): the single authorization choke point
// for the collaboration lane (§2.6 migration reserve #3). Interface only —
// the poller consumes verdicts, the panel records decisions; neither touches
// the ledger layout or the classification rule directly.
import { createApprovalEngine, APPROVAL_UI_DECISIONS, APPROVAL_CLOSING_DECISIONS, resolveExceptionFlags, sanitizeAttachments, approvalEnvelopeIds } from './approval-engine.mjs'
// P3 edge modules (contracts-p3 §1–§4): wiring + the four contract modules.
// Interface/impl split per §2.6 #1 — the gateway swap replaces edge-services
// internals, never these call sites.
import { createEdgeServices } from './edge-services.mjs'
import { setPresetHostBridge, clearPresetHostBridge } from './preset-shared.mjs'
import { unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { EDGE_PRESET_ID, modernDefinition, legacyPresetFiles } from './preset-definition.mjs'
// 0.3.0-next 阶段 A 集成：M0 契约 / M1 能力源 / M2 Profile+在线 / M3 本地运行时+围栏
// （specs/004-edge-agent-modules/architecture.md v2.2 §15/§16/§21）。默认开关关：
// profile 运行时仅在 A2A_PROFILE_RUNTIME=1 时接管 preset 装配，其余行为与 0.2.25 等价。
import {
  RPC, RPC_METHODS, ERRORS, makeError, makeUnsupportedError, validateRpcRequest, validateProfile,
  validateProfileObservation, validateProfileObservations, validateSessionBinding,
} from './contracts/index.mjs'
import { createCapabilityRegistry } from './modules/m1-capability-registry.mjs'
import { ProfileStore, DEFAULT_PROFILE_ID } from './modules/m2-agent-profile.mjs'
import { ActivationManager } from './modules/m2-activation.mjs'
import { legacyDefaults } from './modules/m2-profile-defaults.mjs'
import { createRuntimeAssembler } from './modules/m3-runtime-local.mjs'
import { evaluateToolPolicy, normalizeToolPolicy } from './modules/m3-tool-policy.mjs'
import { SessionBindingStore } from './modules/m3-session-binding.mjs'
import { IdentityPairingStore } from './modules/m2-identity-scope.mjs'
import {
  applyDefaultCapabilityBaseline, inboundProfileGate, onlineAnnounceName, mergePairingPending,
} from './net-profile-routing.mjs'

/** 阶段 A 模块 RPC 方法清单（与 lib/contracts/rpc.mjs RPC_METHODS 同源）。 */
const M0_SERVICE_METHODS = RPC_METHODS

/** M0 错误体 → 可跨 typert 网关抛出的 Error（code 写入 message 前缀，M6 正则可识别）。 */
function toModuleRpcError(err) {
  const code = String(err?.code ?? ERRORS.PROFILE_INVALID)
  const msg = String(err?.message ?? err ?? code)
  const e = new Error(msg.startsWith(code) ? msg : code + ': ' + msg)
  e.code = code
  e.__moduleRpc = true
  if (err?.details !== undefined) e.details = err.details
  return e
}

// Engine instance (ledger <dataDir>/a2a-approvals.json) is created per-plugin
// in the constructor since P3: the ledger must follow the configurable data
// root (dual-instance support, acceptance a) instead of a process-wide home
// path. Interface/impl split per §2.6 #1 — swapping this factory for a
// gateway RPC client later touches only that one line.

// 插件版本（AgentCard.version / discovery 载荷 pluginVer 数据源；读不到=诚实
// '0.0.0'，不猜）
// 0.2.12 诊断白名单：入站→闸→nudge→模型回合→出站链路关键事件 + 自愈结果。
const EDGE_DIAG_CODES = new Set([
  'session_letter_events_repaired', 'session_letter_events_clean', 'session_letter_events_repair_failed',
  'http_request', 'http_auth_failed', 'dataplane_intake',
  'reply_received', 'peer_session_routed', 'gate_summary', 'gate_decision',
  'nudge_admitted', 'nudge_failed', 'nudge_inflight_retry', 'inbox_wake',
  'contact_gate_reject', 'contact_gate_pass_injected', 'contact_gate_user_echo',
  'turn_end', 'turn_dispatch', 'a2a_send_tool', 'queued_local', 'reply_decided',
  'send_skipped', 'peer_send_failed', 'peer_ack', 'outbound_marked_delivered',
  'thread_terminal_annotation', 'terminal_annotation', 'poll_tick_failed', 'delivery_failed',
])
let PLUGIN_VERSION = '0.0.0'
try {
  const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
  PLUGIN_VERSION = String(JSON.parse(readFileSync(pkgPath, 'utf8')).version ?? '0.0.0') || '0.0.0'
} catch { /* version stays unknown-honest */ }

// a2a_edge_workspace_info 输出 schema（工具唯一出参面；entries=只读列目录结果）。
const WORKSPACE_INFO_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    path: { type: 'string' },
    purpose: { type: 'string' },
    guidelines: { type: 'string' },
    caution: { type: 'string' },
    owner: { type: 'string' },
    entries: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', required: true },
          kind: { type: 'string', required: true },
          bytes: { type: 'number' },
        },
      },
    },
    note: { type: 'string' },
    error: { type: 'string' },
  },
}

// ── 本地数据层（Rev.2.5l：全部落在插件本地数据目录，node:fs 直读直写）──────
// 路径口径统一走 ./home-paths.mjs（与宿主 dsh-home-paths 对齐）：空白/非字符串
// 视为未配置、展开 ~、绝对化、去尾斜杠；$DSH_HOME 优先，缺省 ~/.dsh。
// 实例路径在构造期快照一次（resolvePaths）——运行期改环境变量不影响既有实例
// （自检等读实例快照字段，不再实时读 env）；模块级 helper 的缺省路径按调用时
// 解析（测试/导出函数无显式路径参数）。
// P3 双实例支撑（验收 a）：数据根 config 可覆盖（dataDir，patch 注入）——
// 同机双实例各自隔离全部账本；缺省 = $DSH_HOME 或 ~/.dsh（单实例行为零变化）。
/** Per-instance path context. Never stored at module scope: two plugin
 *  instances in one process must not overwrite each other's data root. */
function resolvePaths(cfg = {}) {
  const harnessRoot = resolveDshRoot()
  const dataOverride = resolveConfiguredPath(cfg?.dataDir)
  const storageOverride = resolveConfiguredPath(cfg?.storageDir)
    ?? (dataOverride ? join(dataOverride, 'storages') : null)
  const base = dataOverride ?? harnessRoot
  const data = join(base, 'a2a-data')
  return {
    baseDir: base,
    harnessRoot,
    dshHomeIsolated: isDshHomeConfigured(),
    dataDirOverride: dataOverride,
    storageDir: storageOverride,
    dataDir: data,
    inboxDir: join(data, 'inbox'),
    processedDir: join(data, 'inbox', '.processed'),
    sentDir: join(data, 'sent'),
    outboxDir: join(data, 'outbox'),
    pipelineFile: join(data, 'pipeline', 'pipeline.json'),
    stateFile: join(base, 'a2a-state.json'),
    contactsFile: join(base, 'a2a-contacts.json'),
    threadsFile: join(base, 'a2a-threads.json'),
    approvalsFile: join(base, 'a2a-approvals.json'),
    logsDir: join(base, 'a2a-logs'),
    workspaceFile: storageOverride ? join(storageOverride, 'workspace.json') : join(harnessRoot, 'storages', 'workspace.json'),
  }
}
/** Module-level helpers called without an explicit instance (tests, exported
 *  recordThread/seedContact) resolve the default home at call time. */
function pathsOf(p) {
  return p ?? resolvePaths({})
}
function baseDir(p = null) {
  return pathsOf(p).baseDir
}

// ── r27 隔离围栏：路径归属判定（导出供单测对拍）─────────────────────────────
// canonicalize-then-contain：目标先按「最深存在祖先 realpath + 词余段」归一
// （未存在目标=写新文件的常态），root 侧同样 realpath；win32 大小写不敏感。
// 与宿主 dsh-fs-sandbox isPathUnder 同语义等级：可信代码路径检查，非内核边界。
export function pathContainmentVerdict(targetPath, allowRoots) {
  const target = resolve(String(targetPath ?? ''))
  const canon = (p) => {
    const abs = resolve(String(p ?? ''))
    try { return realpathSync.native(abs) } catch { /* not exists → walk up */ }
    let suffix = ''
    let cur = abs
    for (;;) {
      try { return realpathSync.native(cur) + suffix } catch { /* keep walking */ }
      const parent = dirname(cur)
      if (parent === cur) return abs // 无任何存在祖先（win32 盘符缺失等）→ 原样
      suffix = sep + basename(cur) + suffix
      cur = parent
    }
  }
  const cmp = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const tKey = cmp(canon(target))
  for (const root of allowRoots ?? []) {
    if (!root) continue
    const rKey = cmp(canon(root))
    if (tKey === rKey) return { ok: true, root: String(root) }
    const prefix = rKey.endsWith(sep) ? rKey : rKey + sep
    if (tKey.startsWith(prefix)) return { ok: true, root: String(root) }
  }
  return { ok: false, root: null }
}
function dataDir(p = null) {
  return pathsOf(p).dataDir
}
function inboxDir(p = null) {
  return pathsOf(p).inboxDir
}
function processedDir(p = null) {
  return pathsOf(p).processedDir
}
function sentDir(p = null) {
  return pathsOf(p).sentDir
}
// outbox = 待转发队列（Rev.2.5l ⑤ 沙箱结合未决策；P3 LAN 数据面接通后由
// 数据面消费投递并对端回报读状态——在此之前队列里的信封=已记账未投递）。
function outboxDir(p = null) {
  return pathsOf(p).outboxDir
}
function pipelineFile(p = null) {
  return pathsOf(p).pipelineFile
}

// 联系窗直达信失败记录（2026-12-31 真机批）：发信被拒/抛错时信封不存在，
// lettersForPeer/queueList 按信封/账本都读不到——用户侧彻底静默。此处留一条
// 可读状态记录（<dataDir>/a2a-data/direct-send-failures.json，cap 50、7 天龄出），
// queueList 聚合为失败行供客户端队列面显示。只记联系窗直达信（source=contact-direct）。
function directFailuresFile(p = null) {
  return join(dataDir(p), 'direct-send-failures.json')
}
function readDirectFailures(p = null) {
  try {
    const raw = JSON.parse(readFileSync(directFailuresFile(p), 'utf8'))
    return Array.isArray(raw?.items) ? raw.items : []
  } catch { return [] }
}
function recordDirectSendFailure(p = null, entry) {
  try {
    const items = readDirectFailures(p).filter((x) => x && typeof x === 'object')
    items.unshift({ at: nowIso(), ...entry })
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000
    const kept = items
      .filter((x) => { const t = Date.parse(x.at ?? '') || 0; return !t || t >= cutoff })
      .slice(0, 50)
    mkdirSync(dirname(directFailuresFile(p)), { recursive: true })
    writeFileSync(directFailuresFile(p), JSON.stringify({ schemaVer: 1, items: kept }, null, 2))
  } catch { /* best-effort——失败记录不阻断主链 */ }
}

// ── 分级日志（2026-12-29 日志系统单，用户点名）─────────────────────────────
// logLevel 由 patch yml cfg.logLevel 配置（默认 'info'；排障开 'debug'）。
// 双落点：stdout（既有 [a2a-*] 前缀体系不变，info 及以上）+
// <dataDir>/a2a-logs/a2a.log（5MB×2 滚动，全部级别含 debug）。
// 结构化生命周期行=单行 JSON（字段口径/事件码表见 ./logger.mjs 与 deploy/bootstrap-remote.md §8）
// 事件码（信封生命周期，卡在哪一跳一眼可见）：
//   queued_local → dispatch_attempt → peer_ack → delivered → (gate: gate_summary /
//   gate_decision / card_created) → approval_verdict_injected → nudge_admitted
//   (+ injected_collab 兼容) → turn_end → reply_decided → reply_received / pinned_report
// 决策点：gate_decision(debug) / session_reuse / session_created /
//   thread_session_materialized / dup_suppressed / fence_denied(warn)。
// P0 路径归一（2026-12-29 纯净装机）：分隔符统一 + 小写 + 去尾分隔——workspace
// row 归属匹配用（registry 存 realpath，cfg.workspaceRoot 拼写可能正/反斜杠混用）。
function normPathP(p) {
  return String(p ?? '').replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase()
}
/** R3/D3：宿主 workspace registry 持久化文件（storage-json single 布局整文件）。
 *  宿主 WorkspaceRegistry 的内存 entities/tables 在启动后不随外部写刷新，且无
 *  reload/save 公共 API——文件级 row 是否还在只能直接读该文件判定。
 *  路径与宿主一致：storage-json.root 缺省 $DSH_HOME/storages（或 ~/.dsh/storages）；
 *  部署若把 storage-json.root 覆盖为 <dataDir>/storages（双实例隔离），按覆盖解析。 */
function workspaceRegistryFile(p = null) {
  return pathsOf(p).workspaceFile
}
/** 读取持久化文件里本实例 row 的视图：{ readable, found, sessionIds }。
 *  readable=false（缺失/损坏/非 single 布局）表示「无法判定」，调用方不得据此
 *  强制回写（避免与宿主并发写互相覆盖）；仅 readable=true 且 found=false 才判定
 *  为文件级 row 丢失。 */
function readPersistedWorkspaceRow(wsId, root, p = null) {
  let text
  try { text = readFileSync(workspaceRegistryFile(p), 'utf8') } catch { return { readable: false, found: false, sessionIds: [] } }
  let doc
  try { doc = JSON.parse(text) } catch { return { readable: false, found: false, sessionIds: [] } }
  const rows = doc?.tables?.workspaces
  if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return { readable: false, found: false, sessionIds: [] }
  const wantPath = normPathP(root)
  const byId = (wsId && Object.prototype.hasOwnProperty.call(rows, wsId)) ? rows[wsId] : null
  const rec = (byId && typeof byId === 'object' && normPathP(byId.path) === wantPath)
    ? byId
    : (Object.values(rows).find((r) => r && typeof r === 'object' && normPathP(r.path) === wantPath) ?? null)
  if (!rec) return { readable: true, found: false, sessionIds: [] }
  return { readable: true, found: true, sessionIds: Array.isArray(rec.sessionIds) ? rec.sessionIds.map(String) : [] }
}
/** 默认共享 workspace registry 中是否出现其它实例的对外工作区 row（多实例共用
 *  同一默认 root 的强证据）。判定：row.path 以 `/a2a-workspace` 结尾或 title 为
 *  「对外工作区」，且 resolved path ≠ 本实例自身 roots。读不到/坏文件=false。
 *  自身 row 口径（单实例升级防误报）：当前 workspaceRoot、缺省
 *  `<harnessHome>/a2a-workspace`、以及账本里上一次记录的 edgeWorkspace（旧
 *  dataDir/旧 workspaceRoot 遗留 row）都算本实例自身；其它 dataDir 形态的旧 row
 *  无法与本机另一实例区分，保守按冲突告警（宁提示隔离，不静默互踩）。 */
function sharedWorkspaceHasPeerEdge(sharedFile, workspaceRoot, ownPaths = []) {
  let doc
  try { doc = JSON.parse(readFileSync(sharedFile, 'utf8')) } catch { return false }
  const rows = doc?.tables?.workspaces
  if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return false
  const selfPaths = new Set([workspaceRoot, ...(Array.isArray(ownPaths) ? ownPaths : [])].map(normPathP).filter(Boolean))
  for (const rec of Object.values(rows)) {
    if (!rec || typeof rec !== 'object') continue
    const p = String(rec.path ?? '')
    const norm = normPathP(p)
    if (!norm || selfPaths.has(norm)) continue
    const isEdgePath = norm.endsWith('/a2a-workspace')
    const isEdgeTitle = rec.title === '对外工作区'
    if (isEdgePath || isEdgeTitle) return true
  }
  return false
}
// 日志核心已抽至 ./logger.mjs（统一字段/error 级/fail-open/中央脱敏/可配轮转/
// 写失败节流重试）；此处只做路径绑定：缺省 <baseDir()>/a2a-logs，cfg.logDir 覆盖。
function makeInstanceLogger(cfg, p = null) {
  return createLogger({
    logLevel: cfg?.logLevel,
    logDir: cfg?.logDir,
    logMaxBytes: cfg?.logMaxBytes,
    logRetention: cfg?.logRetention,
    logRetryIntervalMs: cfg?.logRetryIntervalMs,
    resolveDir: () => join(baseDir(p), 'a2a-logs'),
  })
}

// ── 对外专属会话 preset（裸 profile 会话创建解堵，2026-12-29 头号修复单）──────
// 裸 web profile 上门控成员（tool-pwsh / tool-jobs / workflow-ptc / tool-workflow）
// pending → 缺省预设整组激活不完 → sessionController.create 卡死（"waiting for
// shell"，原生新会话按钮同死）。本插件给自建的对外专属会话传会话级 preset 覆盖：
// edge-collab-agent（= 标准配方剔除上述门控成员，本机 preset-standard.yml 配方
// 实证可建会话），只影响本插件 create 的会话，用户原生会话零接触。
// 机制实证（读本机运行版 harness 源码，非猜；CLI 0.2.1-rc.5）：preset 注册面 =
// dsh-agent-preset-registry（presets.resolve 按 definitions 查，查不到 =
// "Unknown agent preset"）。适配两代宿主（方案 A，2026-12-30）：本文件不再依赖
// cordis.patch.yml 的静态 preset 行，改由运行时能力探测自适应注册：
//   - 新宿主（CLI 0.2.1-rc.5 / Desktop 2.0.18+ / Desktop NEXT 0.3.0-rc.3）：
//     agentPresets.register(modernDefinition())（lib/preset-definition.mjs）；
//   - 旧宿主（Desktop 2.0.4 / 内嵌 dsh 0.1.2-alpha.1，无 register，仅
//     resolve/list）：幂等原子写文件式 preset 到
//     <DSH_HOME>/.agent-presets/edge-collab-agent/{preset.yml,agent.cordis.yml}
//     （模板 presets/legacy-0.1/，persona 用 text、无 present/tool-fs 开关）；
//   - 两路皆不可用：显式 error 日志 preset_api_unavailable，不假装成功。
// EDGE_PRESET_ID 由 preset-definition.mjs 导出并在此 re-export（单一定义源）。

function nowIso() {
  return new Date().toISOString()
}

/** 取 cordis 根 ctx：旧宿主(4.0.5) 是 ctx.root 字符串属性；新宿主(4.3.0/NEXT) 是全局 symbol ctx[Symbol.for('cordis.root')]——直接读 .root 会抛 "cannot get property \"root\" without inject"。两版都试，失败返回 null。 */
function rootCtxOf(ctx, accept = null) {
  if (ctx == null) return null
  const ok = typeof accept === 'function'
    ? accept
    : (v) => typeof v?.on === 'function' || typeof v?.inject === 'function'
  for (const read of [
    () => ctx[Symbol.for('cordis.root')],
    () => ctx.root,
  ]) {
    try {
      const candidate = read()
      if (candidate != null && ok(candidate)) return candidate
    } catch { /* host proxy rejects direct property read — try next channel */ }
  }
  return null
}

/** R4/D1/D2：模型自然语言「已发送/已联系」声称检测（无出站信封时的幻觉防护）。
 *  Only send-completion assertions count; negated clauses, quoted spans and code
 *  blocks are excluded so instructions/examples never self-trigger the guard. */
function looksLikeSendClaim(text) {
  let s = String(text ?? '')
  if (!s.trim()) return false
  s = s.replace(/```[\s\S]*?```/g, ' ')
  s = s.replace(/`[^`]{0,400}`/g, ' ')
  s = s.replace(/「[^」]{0,400}」|“[^”]{0,400}”|"[^"\n]{0,400}"|‘[^’]{0,400}’|'[^'\n]{0,400}'/g, ' ')
  const NEG = /(未|没有|没|并无|无法|未能|不能|不可|并未|尚未|还没|不曾|拒绝|失败|不会|not\s+(?:been\s+)?(?:sent|delivered|contacted)|haven't\s+sent|didn't\s+send|failed\s+to\s+send)/i
  // F1 修复：条件/将来句（配对成功后/完成之后/将会/可以/如果/若…）不是已发生
  // 动作声明，整句跳过；并排除名词「联系人/联系人簿」（联系(?!人)），防
  // “配对成功后…出现在我的联系人簿中”被“成功…联系”跨词误判为已发送。
  const COND = /(?:配对|完成|建立|连接|确认|批准|通过|收到|解决|处理)[^。！？!?\n]{0,16}(?:后|之后|以后)|(?:如果|若|倘若|假如|要是)|将会|将要|将来|届时|随后|可以|可(?:用|以|按)|会(?:在|出现|自动|重新|再)/i
  const CLAIM = /(?:已经?|已成功|成功)\s*[^。！？!?\n]{0,24}(?:发送|发出|发给|交付|送达|转达|委托|联系(?!人)|通知|提交|派发)|(?:已经?|已成功|成功)(?:发送|发出|发给|交付|送达|转达|委托|联系(?!人)|通知|提交|派发)(?:了|给|过|到)?|\b(?:has been sent|message sent|sent to|already sent|delivered to|contacted)\b/i
  for (const sentence of s.split(/[。！？!?\n]+/)) {
    // 按分句判定：条件/将来分句不毒化同句里真实发生的发送声明。
    for (const clause of sentence.split(/[，,；;]+/)) {
      const t = clause.trim()
      if (!t) continue
      if (NEG.test(t)) continue
      if (COND.test(t)) continue
      if (CLAIM.test(t)) return true
    }
  }
  return false
}

/** D5：已关闭审批卡（拒绝/取消/过期/撤销）名下的信封 id 集合——queueSnapshot /
 *  queueList 据此排除 `.processed` 归档信残留的「处理中/收件」幽灵行。
 *  审批账本是关闭态真源；本地 ledger 行由文件流派生，无第二份持久行可写。
 *  Cached by ledger file stamp (mtimeMs:size) to avoid re-parsing + re-sorting
 *  the whole approval ledger on every queueSnapshot/threadIndex poll. */
function closedApprovalEnvelopeIds(host) {
  let stamp = null
  try { stamp = host?.approvals?.ledgerStamp?.() ?? null } catch { /* no stamp */ }
  const cache = host?._closedApprovalCache
  if (cache && stamp && cache.stamp === stamp) return cache.ids
  const ids = new Set()
  try {
    const snap = host?.approvals?.listApprovals?.()
    const closed = Array.isArray(snap?.closed) ? snap.closed : []
    for (const rec of closed) {
      if (!rec || typeof rec !== 'object') continue
      const st = String(rec.status ?? '')
      if (!['rejected', 'cancelled', 'expired', 'revoked'].includes(st)) continue
      for (const id of approvalEnvelopeIds(rec)) ids.add(String(id))
    }
  } catch { /* ledger unreadable → no extra exclusion, existing filters still apply */ }
  if (host && stamp) host._closedApprovalCache = { stamp, ids }
  return ids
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

/** R16 P2：outbox TTL 唯一口径（index 静默收口门禁与 edge-services flush
 *  共用）：outboxTtlMs 顶层优先、缺省回落 p3.outboxTtlMs、再缺省 24h；
 *  outboxTtlMs=0 表示禁用过期。 */
function resolveOutboxTtlMs(cfg = null) {
  const v = Number(cfg?.outboxTtlMs ?? cfg?.p3?.outboxTtlMs)
  return Number.isFinite(v) && v >= 0 ? v : 24 * 60 * 60 * 1000
}

/** Move one envelope file into .processed (the consume path). Best-effort:
 *  returns true only when the file really left the inbox root. */
function archiveEnvelope(dir, name, p = null) {
  try {
    mkdirSync(processedDir(p), { recursive: true })
    renameSync(join(dir, name), join(processedDir(p), name))
    return true
  } catch { return false }
}

// ── 实体账本 <数据根>/a2a-state.json（Rev.2.5n；收敛单 2026-12-29 修订）──────
// { schemaVer, selfDeviceId, displayName, edgeSessionId, updatedAt }
// selfDeviceId：本机设备身份（首次使用生成，独立于插件实例持久化——§2.6 #2
// 身份锚定，未来网关可接管）。edgeSessionId：对外专属会话钉存（跨重启复用）。
// 旧 edgeWorkspaceId/edgeSessionCwd 工作区锚已废（收敛单：与 registry row——
// 宿主归属真源——平行的锚状态全部清除；工作区归属唯一来源=registry row +
// attachSession 登记）。遗留键只清不写（见 ensureEdgeSession 弃钉段）。
// edgeWorkspace：对外工作区占位（Q5 路径待用户值，P3 落地——禁猜，不填默认值）。
const STATE_SCHEMA_VER = 1

const stateFile = (p = null) => join(baseDir(p), 'a2a-state.json')

function readStateSafe(p = null) {
  try {
    const raw = JSON.parse(readFileSync(stateFile(p), 'utf8'))
    return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {}
  } catch { return {} }
}

function writeStateSafe(state, p = null) {
  try {
    mkdirSync(dirname(stateFile(p)), { recursive: true })
    writeFileSync(stateFile(p), JSON.stringify({ ...state, schemaVer: STATE_SCHEMA_VER, updatedAt: nowIso() }, null, 2))
    return true
  } catch (err) {
    console.warn('[a2a-edge-collab] state ledger write failed:', err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120))
    return false
  }
}

/** Ensure the device identity exists. Idempotent; never throws. */
function ensureState(p = null) {
  const st = readStateSafe(p)
  if (typeof st.selfDeviceId === 'string' && st.selfDeviceId.length >= 8) return st
  st.selfDeviceId = 'dev-' + randomUUID().replace(/-/g, '').slice(0, 24)
  writeStateSafe(st, p)
  console.warn('[a2a-edge-collab] device identity created: ' + st.selfDeviceId)
  return st
}

/** 我方侧显示名（D4/R10）：config.displayName，trim+20 字符截断，缺省 对外智能体。 */
function displayNameOf(cfg) {
  return String(cfg?.displayName ?? '对外智能体').trim().slice(0, 20) || '对外智能体'
}

/** Rev.2.11 例外旗清单（唯一 resolver，与 edge-services/approval-engine 共用）：
 *  未配置 → 默认三类；显式数组原样生效（含 []）；白名单校验。 */
function exceptionFlagsOf(cfg) {
  return resolveExceptionFlags(cfg?.gateExceptionFlags)
}

// ── 联系人簿 <数据根>/a2a-contacts.json（选型 7）───────────────────────────
// 键控复用 peer registry 模式：deviceId → 记录
// { deviceId, displayName, createdAt, updatedAt }。UI 联系人区的唯一真源；
// 未配对设备不进簿（P3 发现/配对落账本时才写）。threadSend 自动种条目
// （保证 E2E 联系人树可见）。
const CONTACTS_SCHEMA_VER = 2 // r34-P2：+remark/remarkUpdatedAt/collabSessionId（双格式读，v1 文件照常跑）

const contactsFile = (p = null) => join(baseDir(p), 'a2a-contacts.json')

function readContactsSafe(p = null) {
  try {
    const raw = JSON.parse(readFileSync(contactsFile(p), 'utf8'))
    if (raw && typeof raw === 'object' && raw.contacts && typeof raw.contacts === 'object') return raw.contacts
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw // bare map tolerance (hand-edited)
  } catch { /* missing/corrupt → empty book */ }
  return {}
}

let _contactsBakDone = false
function writeContactsSafe(contacts, p = null) {
  try {
    mkdirSync(dirname(contactsFile(p)), { recursive: true })
    // r34-P2 迁移三律①：首次写前备份原文件（进程内一次；幂等——重复迁移不重复备份）
    if (!_contactsBakDone) {
      // r34-F6：条件备份——仅当在案文件 schemaVer 落后目标版本才落 .bak-r34
      // （进程级一次性旗标跨重启失效会覆写原始备份；落后才备份=幂等且不覆盖原始件）。
      try {
        if (existsSync(contactsFile(p))) {
          let prevVer = 0
          try { prevVer = Number(JSON.parse(readFileSync(contactsFile(p), 'utf8'))?.schemaVer ?? 0) || 0 } catch { prevVer = 0 }
          if (prevVer < CONTACTS_SCHEMA_VER) copyFileSync(contactsFile(p), contactsFile(p) + '.bak-r34')
        }
      } catch { /* bak 失败不阻塞（无原文件=全新装） */ }
      _contactsBakDone = true
    }
    writeFileSync(contactsFile(p), JSON.stringify({ schemaVer: CONTACTS_SCHEMA_VER, contacts }, null, 2))
  } catch (err) {
    console.warn('[a2a-edge-collab] contacts ledger write failed:', err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120))
  }
}

/** r34-P2：备注（仅本机，永不出网）——merge 写，未知字段透传保留。 */
function setContactRemark(deviceId, remark, p = null) {
  if (!deviceId || typeof deviceId !== 'string') return false
  try {
    const book = readContactsSafe(p)
    const prev = (book[deviceId] && typeof book[deviceId] === 'object') ? book[deviceId] : {}
    const next = { ...prev, deviceId, remark: String(remark ?? '').trim().slice(0, 40) || undefined, remarkUpdatedAt: nowIso(), updatedAt: nowIso() }
    if (!next.remark) delete next.remark
    book[deviceId] = next
    writeContactsSafe(book, p)
    return true
  } catch { return false }
}

/** r34-P2：per-peer collabSessionId（F1 聚合，spec §3）——写前 bak 同 contacts。 */
function setContactCollabSession(deviceId, sessionId, p = null) {
  if (!deviceId || typeof deviceId !== 'string' || !sessionId) return false
  try {
    const book = readContactsSafe(p)
    const prev = (book[deviceId] && typeof book[deviceId] === 'object') ? book[deviceId] : {}
    book[deviceId] = { ...prev, deviceId, collabSessionId: String(sessionId), updatedAt: nowIso() }
    writeContactsSafe(book, p)
    return true
  } catch { return false }
}

/** Seed/update one contact entry. Merge-only: displayName stays when a later
 *  send carries none. threadSend calls this so a first message makes the
 *  contact (and its thread folder) visible in the sidebar tree. */
function seedContact(deviceId, displayName = null, p = null) {
  if (!deviceId || typeof deviceId !== 'string') return
  try {
    const book = readContactsSafe(p)
    const prev = (book[deviceId] && typeof book[deviceId] === 'object') ? book[deviceId] : {}
    book[deviceId] = {
      ...prev,
      deviceId,
      displayName: (displayName && String(displayName).trim()) ? String(displayName).trim().slice(0, 40) : (prev.displayName ?? null),
      createdAt: prev.createdAt ?? nowIso(),
      updatedAt: nowIso(),
    }
    writeContactsSafe(book, p)
  } catch { /* best-effort — the send itself already succeeded */ }
}

/** Lookup a contact display name by deviceId (peer attribution fallbacks). */
function contactDisplayName(deviceId, p = null) {
  if (!deviceId) return null
  try {
    const c = readContactsSafe(p)[String(deviceId)]
    return (c && typeof c.displayName === 'string' && c.displayName.trim()) ? c.displayName.trim() : null
  } catch { return null }
}

const DEVICE_ID_RE = /^dev-[0-9a-f]{24}$/
/** r35 体验修复：人话对端名解析链（displayName → 我方备注 remark → 兜底原始名）。
 *  rawName 形如设备 id 一律视为无效，穿透到簿内解析；解析不到才回落 rawName。 */
function contactNameOf(deviceId, rawName, p = null) {
  const raw = String(rawName ?? '').trim()
  const rawOk = raw && !DEVICE_ID_RE.test(raw)
  try {
    const c = deviceId ? (readContactsSafe(p)[String(deviceId)] ?? null) : null
    const real = (c && typeof c.displayName === 'string' && c.displayName.trim()) ? c.displayName.trim().slice(0, 40) : null
    const remark = (c && typeof c.remark === 'string' && c.remark.trim()) ? c.remark.trim().slice(0, 40) : null
    return real || remark || (rawOk ? raw.slice(0, 40) : null)
  } catch { return rawOk ? raw.slice(0, 40) : null }
}

/** 入站信件人话名（总清算修订 2026-12-31）：contacts v2 解析链——真名
 *  displayName → 我方备注 remark（仅本机）→ 信封 from 原始名兜底。
 *  只影响 prompt/上屏文本组装；信封字段与线上协议零改动。 */
function inboundPeerName(env, p = null, fallback = '外部智能体') {
  let c = null
  try { c = readContactsSafe(p)[String(env?.fromDeviceId ?? '')] ?? null } catch { /* ledger unreadable */ }
  const real = (c && typeof c.displayName === 'string' && c.displayName.trim()) ? c.displayName.trim().slice(0, 40) : null
  const remark = (c && typeof c.remark === 'string' && c.remark.trim()) ? c.remark.trim().slice(0, 40) : null
  const raw = String(env?.from ?? env?.fromDeviceId ?? '').trim()
  return real || remark || (raw ? raw.slice(0, 40) : String(fallback))
}

// ── 线程账本 <数据根>/a2a-threads.json（schemaVer:2，Rev.2.5l）─────────────
// { schemaVer: 2, threads: { <threadKey>: entry } }。旧行（旧包 flat map，
// 沙箱场景）不迁移：首次读到 legacy 形态时备份一份后以空账本重新落地。
const THREADS_SCHEMA_VER = 2
const THREADS_BAK_SUFFIX = '.bak-edge-local-20261228'
const threadsBakDone = new Set() // threadsFile path → already backed up/reset

const threadsFile = (p = null) => join(baseDir(p), 'a2a-threads.json')

function writeThreadsSafe(threads, p = null) {
  try {
    mkdirSync(dirname(threadsFile(p)), { recursive: true })
    writeFileSync(threadsFile(p), JSON.stringify({ schemaVer: THREADS_SCHEMA_VER, threads, updatedAt: nowIso() }, null, 2))
  } catch { /* ledger never breaks the tool */ }
}

function readThreadsSafe(p = null) {
  try {
    const file = threadsFile(p)
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (raw && typeof raw === 'object' && raw.threads && typeof raw.threads === 'object') return raw.threads
    // legacy bare map（旧包沙箱场景行）：不迁移、不采用。备份一次原件后以
    // 空 schemaVer:2 账本重新落地（沙箱场景归旧包，本包不读它的行）。
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && !threadsBakDone.has(file)) {
      threadsBakDone.add(file)
      try { copyFileSync(file, file + THREADS_BAK_SUFFIX) } catch { /* best-effort */ }
      writeThreadsSafe({}, p)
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
export function recordThread(threadKey, sessionId, initiator = null, initiatorDeviceId = null, subjectHint = null, peer = null, p = null) {
  if (!threadKey) return
  try {
    const reg = readThreadsSafe(p)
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
      // r35 回报错位修复：发起来源标记（first writer pins）——'contact-direct'=
      // 联系人窗直达闸创建的对话型任务线；区分 rail 交办（无此标记）。
      // 只写本地账本，不进信封（信封装配零引用）。
      if (peer.initiatorSource && typeof peer.initiatorSource === 'string' && !next.initiatorSource) {
        next.initiatorSource = String(peer.initiatorSource)
      }
    }
    if (subjectHint && String(subjectHint).trim()) {
      next.subjectHint = String(subjectHint).replace(/\s+/g, ' ').trim().slice(0, 80)
    }
    reg[threadKey] = next
    writeThreadsSafe(reg, p)
  } catch { /* best-effort */ }
}

/** 线程 origin 读侧派生（与 recordThread 同规则；审计 #12）：旧行只有
 *  initiator 没有 origin 时按 initiator 推导，避免 poller 读到快照里的 null
 *  误判方向（force-None / 置顶回报失效）。 */
function deriveThreadOrigin(row) {
  if (row?.origin === 'user-initiated' || row?.origin === 'peer-initiated') return row.origin
  if (row?.initiator === 'self') return 'user-initiated'
  if (row?.initiator === 'peer') return 'peer-initiated'
  return null
}

/** Persist one normalized lifecycle entry back into the threads ledger,
 *  merging onto the raw row so non-lifecycle fields (origin, initiatorSource,
 *  sessionId, agent workspace metadata) survive untouched. */
function saveThreadEntry(threadKey, entry, p = null) {
  if (!threadKey || !entry) return
  try {
    const reg = readThreadsSafe(p)
    const prev = (reg[threadKey] && typeof reg[threadKey] === 'object') ? reg[threadKey] : {}
    const merged = { ...prev, ...entry, updatedAt: nowIso() }
    // keep optional absence semantics: a normalized null sessionId must not
    // materialize a key that never existed (row fields stay merge-only)
    if (merged.sessionId == null && prev.sessionId === undefined) delete merged.sessionId
    reg[threadKey] = merged
    writeThreadsSafe(reg, p)
  } catch { /* best-effort */ }
}

/** Read one thread ledger row as a normalized lifecycle entry. */
function readThreadEntry(threadKey, cfg = null, p = null) {
  try {
    const raw = readThreadsSafe(p)[threadKey]
    return normalizeEntry(raw, threadCapConfig(cfg))
  } catch {
    return normalizeEntry(null, threadCapConfig(cfg))
  }
}

/** Read/modify/write one thread row through the lifecycle state machine.
 *  `mutate(entry)` returns the next entry, or null to leave the row untouched.
 *  Returns the resulting entry (normalized) or null when the row is missing. */
function updateThreadLifecycle(threadKey, cfg, mutate, p = null) {
  if (!threadKey) return null
  try {
    const reg = readThreadsSafe(p)
    const raw = reg[threadKey]
    if (!raw || typeof raw !== 'object') return null
    const entry = normalizeEntry(raw, threadCapConfig(cfg))
    const next = mutate(entry)
    if (!next) return entry
    saveThreadEntry(threadKey, next, p)
    return next
  } catch { return null }
}

// ── 本地账本行（queueList/threadIndex 送达状态数据源）──────────────────────
// 旧形态来自远端 a2a 消息账本；本地化后由信封文件流派生同形行
// {messageId, threadKey, fromDeviceId, toDeviceId, subject, status, envelopeTs}
// ——聚合代码（queueList/threadIndex/方向启发式）零改动存活，纯字段改名。
// status 词汇沿用 §2.3（delivered/read/replied/failed）：
//   inbox 根 = delivered（已到达本侧、未消费）；.processed = read（已消费）；
//   sent / outbox = queued（已记账、待 P3 数据面投递——不伪造送达）。
function localLedgerRows(p = null) {
  const rows = new Map()
  const boxes = [
    [inboxDir(p), 'delivered'],
    [processedDir(p), 'read'],
    [sentDir(p), 'queued'],
    [outboxDir(p), 'queued'],
  ]
  for (const [dir, status] of boxes) {
    for (const name of listBox(dir)) {
      const m = readEnvelope(dir, name)
      const id = String(m?.id ?? '')
      if (!id || rows.has(id)) continue
      // R5-1：终态标注信封是控制面收口信号，不作常规消息账本行（否则拒绝后
      // 会派生幽灵线程行/残留队列行）。
      if (typeof m?.body === 'string' && m.body.startsWith(TERMINAL_ANNOTATION_MARKER)) continue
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

/** 0.2.21 可读性核（工作台接收残留幽灵行根因）：终态标注信封真源投影。
 *  现象（2026-01-01 真机）：工作台接收队列常驻 1 行「Re: 联测-F-203335 · 处理中」。
 *  根因：该线程由对端终态标注收口（inbox/.processed 里 term-836a58759f1f.json
 *  state=done），但本侧线程台账行当时尚未建立（旧版历史线程）；之后台账行由
 *  账本回填创建（initiatorSource:'ledger'、无 state）→ threadStateOf 恒判 open，
 *  已读未回来信在 queueSnapshot「处理中段」永久残留。
 *  修复：读侧投影兜底——扫描 .processed/inbox 的终态标注控制信封（body 以
 *  TERMINAL_ANNOTATION_MARKER 开头，parseTerminalAnnotation 可解析）→
 *  threadId→state 映射；queueSnapshot 的 threadStateOf 视为终态。零写盘、
 *  不改台账历史行（历史不改写裁定），标注文件缺席即无影响。 */
export function terminalAnnotationStates(p = null) {
  const out = new Map()
  for (const dir of [processedDir(p), inboxDir(p)]) {
    let names = []
    try { names = listBox(dir) } catch { continue }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const env = readEnvelope(dir, name)
      if (!env) continue
      const ann = parseTerminalAnnotation(env)
      if (!ann) continue
      const tid = typeof env.threadId === 'string' && env.threadId ? env.threadId : String(env.id ?? '')
      if (!tid) continue
      const st = (ann.state === 'expired' || ann.state === 'aborted') ? ann.state : 'done'
      out.set(tid, st)
    }
  }
  return out
}

/** Count UNREAD inbox envelopes per sender device id (panel badge data).
 *  UNREAD = envelope files still sitting in the inbox root. */
function unreadBySender(p = null) {
  const counts = {}
  for (const name of listBox(inboxDir(p))) {
    const m = readEnvelope(inboxDir(p), name)
    const k = m?.fromDeviceId ?? '?'
    counts[k] = (counts[k] ?? 0) + 1
  }
  return counts
}

/** 本地出站（Rev.2.5l）：本侧 SENT 履历一份（时间线/回执查询数据源）+
 *  outbox 待转发一份（P3 数据面消费）。写失败原样上抛（禁静默降级）——
 *  调用方=用户可见发送路径。 */
function queueOutbound(envelope, peerTail, p = null) {
  const payload = JSON.stringify(envelope, null, 2)
  const name = `${peerTail}-${envelope.id}.json`
  writeEnvelope(sentDir(p), name, envelope)
  writeEnvelope(outboxDir(p), name, envelope)
  return { ok: true, name }
}

/** Archive ONE closed envelope out of the auto-reply lane: inbox → .processed.
 *  Never throws; returns {ok, reason?} for the caller to warn. */
function archiveEnvelopeById(envelopeId, p = null) {
  try {
    for (const name of listBox(inboxDir(p))) {
      if (!name.endsWith(`-${envelopeId}.json`)) continue
      return archiveEnvelope(inboxDir(p), name, p)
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
let P3_SIGNAL_PROVIDER = null // legacy global fallback (tests / single instance)
export function setP3SignalProvider(fn) { P3_SIGNAL_PROVIDER = fn }
export async function peerSignal(peerDeviceId, cache, provider = null) {
  if (!peerDeviceId) return { busy: false, unknown: false }
  const hit = cache.get(peerDeviceId)
  if (hit && Date.now() - hit.at < 10_000) return hit.signal
  let signal
  const resolveEdge = provider ?? P3_SIGNAL_PROVIDER
  if (resolveEdge) {
    try {
      const edge = typeof resolveEdge === 'function' ? resolveEdge() : resolveEdge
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
    // r35-p4 瑕疵 c：最近一次我方（self）发出行——右栏「最近一条」数据源
    // （线程主题保持首句稳定，用户最新原话走 lastDirectBody 实时显示）
    if (from && cur.selfDeviceId && from === cur.selfDeviceId && (!cur.lastSelfTs || ts >= cur.lastSelfTs)) {
      cur.lastSelfTs = ts || cur.lastSelfTs
      cur.lastSelfRow = row
    }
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
async function ensureThreadLedgerReady(selfName, p = null) {
  const migrationKey = `${threadsFile(p)}|${selfName}`
  if (!selfName || threadMigrationDone.has(migrationKey)) return
  try {
    const reg = readThreadsSafe(p)
    const needsDirection = Object.entries(reg).filter(([, raw]) => !(raw && typeof raw === 'object' && (raw.initiator === 'self' || raw.initiator === 'peer')))
    if (needsDirection.length) {
      const selfDeviceId = ensureState(p).selfDeviceId
      const ledger = localLedgerRows(p)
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
      writeThreadsSafe(reg, p)
    }
    threadMigrationDone.add(migrationKey)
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

/** D2/P2-12（2026-12-29）：peer-initiated 线程（我方是应答方）回信/发信后
 *  不挂 outstanding——对方默认不再回执（user-initiated 结果回报 force-None），
 *  挂上会常驻等满 TTL 被 expired。清待回执 + 刷新活跃时间，交 quietCloseCheck
 *  按静默窗口收口 done。 */
function settleResponderEntry(entry, now = Date.now()) {
  const at = new Date(now).toISOString()
  return { ...clearOutstanding(entry), taskStartedAt: at, lastActivityAt: at }
}

/** 公共状态派生（审计 #5/#17）：queueList / threadIndex / queueSnapshot 共用
 *  同一状态映射（busy/unknown 分支、台账送达回退、终态词汇）。 */
function deriveThreadStatus({ entry, sig = null, ledgerRows = null, selfBusy = false } = {}) {
  const peerRecovering = Boolean(sig?.unknown)
  let status = 'queued'
  if (entry?.state === 'done') status = 'done'
  else if (entry?.state === 'expired') status = 'expired'
  else if (entry?.state === 'aborted') status = 'aborted'
  else if (entry?.outstanding) {
    if (sig?.busy) status = 'running'
    else if (peerRecovering) status = 'receipt' // 对端恢复中的等待 = 等回执（不新增状态词）
    else {
      const mid = entry.outstanding.messageId
      const st = mid ? (ledgerRows?.get?.(mid) ?? ledgerRows?.[mid] ?? null)?.status : null
      if (st === 'failed') status = 'failed'
      else if (st === 'delivered' || st === 'read' || st === 'replied') status = 'receipt'
      else status = 'queued'
    }
  } else if (selfBusy) status = 'running'
  return { status, peerRecovering }
}

/** 对端显示名回退链（审计 #17）：台账 peerName → 联系人簿。r35 体验修复：
 *  台账行 peerName 若被写成设备 id（直达闸旧数据），返回时穿透到簿内解析
 *  成显示名——queueList/threadIndex 任何行不再透出裸设备 id。 */
function peerNameFor(entry, peerDeviceId, p = null) {
  const raw = String(entry?.peerName ?? '').trim()
  if (raw && !DEVICE_ID_RE.test(raw)) return raw
  return contactNameOf(peerDeviceId, raw, p) ?? (raw || null)
}

/** 队列来源判定（审计 #25）：无 ledger 行时按台账 entry.initiator 判 self，
 *  不得因 peerKnown 把自发起线程误标 peer。 */
function deriveThreadSource({ entry = null, agg = null, selfDeviceId = null, peerKnown = false } = {}) {
  const firstFrom = agg?.firstResolvedFrom ?? agg?.firstFrom ?? null
  if (firstFrom && selfDeviceId) {
    return String(firstFrom) !== String(selfDeviceId) ? 'peer' : 'self'
  }
  if (entry?.initiator === 'self') return 'self'
  if (entry?.initiator === 'peer') return 'peer'
  if (peerKnown && !agg) return 'peer'
  return 'self'
}

/** Normalize a threads-ledger snapshot into an entry map (shared ledger view). */
function normalizedThreads(reg, cfg) {
  const cap = threadCapConfig(cfg)
  const out = new Map()
  for (const [threadKey, raw] of Object.entries(reg ?? {})) {
    if (!raw || typeof raw !== 'object') continue
    out.set(threadKey, normalizeEntry(raw, cap))
  }
  return out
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
function archiveTerminalThreads(cfg, now = Date.now(), p = null) {
  const retention = terminalRetentionMs(cfg)
  const reg = readThreadsSafe(p)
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
      writeThreadsSafe(keep, p)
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
export { workspaceRegistryFile }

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
						// r30（2026-12-30 真机实证）：Desktop 用户 profile patch 引用
						// @local/dsh-aios-sandbox 但 Desktop 侧无法解析该包 → sandbox 服务
						// 缺位 → shell/ptcRuntime/workflowEngine 连锁 pending → 默认 preset
						// 校验失败 → 原生「新建会话」一律 agent-preset/invalid。本方法=查询
						// 注册表里一个当前有效的非默认非对外 preset，供 UI 守卫自动重试。
						Object.freeze({ method: 'presetFallback', invocation: Object.freeze({ kind: 'direct' }) }),
						// r34-P2/P4：联系人身份与设置面（详情/备注/自名/收尾窗口）。
						Object.freeze({ method: 'contactDetail', invocation: Object.freeze({ kind: 'direct' }) }),
						Object.freeze({ method: 'setContactRemark', invocation: Object.freeze({ kind: 'direct' }) }),
						Object.freeze({ method: 'setSelfDisplayName', invocation: Object.freeze({ kind: 'direct' }) }),
						Object.freeze({ method: 'setQuietCloseMinutes', invocation: Object.freeze({ kind: 'direct' }) }),
						// r34-D16（2026-12-31 用户令）：信封库投影 RPC——联系人会话转录
						// 唯一数据源（sent + inbox/.processed 按 peer 双向全量）。
						Object.freeze({ method: 'lettersForPeer', invocation: Object.freeze({ kind: 'direct' }) }),
						// 0.3.0-next 阶段 A：M0 契约 RPC（profile/capability/environment/runtime/
						// pairing/sync/node/conflict/migration；方法名含点，经 service 原型同名方法）。
						...M0_SERVICE_METHODS.map((method) => Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) })),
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
		// r34-P2：override 感知（bench 实证重启后详情页须显示运行期新名）。
		// 注意：本方法在 service 层（无插件实例方法）——override 读取委托 host。
		return { displayName: this.host?._selfNameOverride?.() ?? displayNameOf(this.cfg) }
	}

	/** r34-P2：联系人详情聚合（真名/备注/IP/版本/配对/指纹/在线/收尾窗口）。 */
	async contactDetail(deviceId) {
		if (typeof deviceId !== 'string' || deviceId.length < 8) return { available: false, reason: 'bad-deviceId' }
		try { return await this.host?.contactDetail?.(deviceId) ?? { available: false, reason: 'host-unavailable' } } catch (e) { return { available: false, reason: String(e?.message ?? e).slice(0, 120) } }
	}

	/** r34-P2：备注（仅本机，永不出网）。 */
	async setContactRemark(deviceId, remark) {
		if (typeof deviceId !== 'string' || deviceId.length < 8) return { ok: false, reason: 'bad-deviceId' }
		try { return this.host?.setContactRemark?.(deviceId, remark) ?? { ok: false, reason: 'host-unavailable' } } catch (e) { return { ok: false, reason: String(e?.message ?? e).slice(0, 120) } }
	}

	/** r34-P2：我的对外名（announce 原生可变面传播；空=回退 cfg）。 */
	async setSelfDisplayName(name) {
		try { return this.host?.setSelfDisplayName?.(name) ?? { ok: false, reason: 'host-unavailable' } } catch (e) { return { ok: false, reason: String(e?.message ?? e).slice(0, 120) } }
	}

	/** r34-P4：静默收尾窗口（分钟，最小 1；内部按秒存储）。 */
	async setQuietCloseMinutes(minutes) {
		try { return this.host?.setQuietCloseMinutes?.(minutes) ?? { ok: false, reason: 'host-unavailable' } } catch (e) { return { ok: false, reason: String(e?.message ?? e).slice(0, 120) } }
	}

	/** r34-D16：信封库投影 RPC（联系人会话转录唯一数据源）。 */
	async lettersForPeer(deviceId) {
		if (typeof deviceId !== 'string' || deviceId.length < 8) return { ok: false, letters: [], reason: 'bad-deviceId' }
		try { return await this.host?.lettersForPeer?.(deviceId) ?? { ok: false, letters: [], reason: 'host-unavailable' } } catch (e) { return { ok: false, letters: [], reason: String(e?.message ?? e).slice(0, 120) } }
	}

	/** r30 新建会话 preset 兜底查询（2026-12-30 真机根因修复，零手动配置）。
	 *  根因链（Desktop 真机日志 dsh-2026-12-30.log host/runId 69b76eab）：
	 *  用户 profile patch 插入 @local/dsh-aios-sandbox → Desktop 无法解析该包
	 *  （PackageOverlayNotFoundError）→ sandbox-facade 激活失败 → sandbox 服务
	 *  缺位 → desktop-windows-pwsh-sandbox（shell）/ptc-runtime（ptcRuntime）连锁
	 *  pending → 默认 preset（standard）校验失败 agent-preset/invalid → 原生
	 *  新建会话全路径失败。本方法只读注册表（list+defaultId），不写任何状态：
	 *  返回一个当前「验证有效」的非默认、非对外 preset 供 UI 守卫失败重试。
	 *  注册表健康（default 无 broken 诊断）时 fallback=null——零行为改变。 */
	async presetFallback() {
		let presets = null
		try { presets = this.host?._resolvePresetHealApi?.() ?? null } catch { /* registry unavailable */ }
		if (!presets || typeof presets.list !== 'function') return { available: false, fallback: null }
		let defaultId = ''
		try { defaultId = String(presets.defaultId ?? '') } catch { /* older registry: no getter */ }
		let rows = []
		try { rows = await presets.list() } catch { return { available: true, default: defaultId, fallback: null } }
		const brokenDefault = rows.find((r) => String(r?.id ?? '') === defaultId)?.broken ?? null
		if (!brokenDefault) return { available: true, default: defaultId, fallback: null } // 默认有效：零干预
		const candidate = rows.find((r) => {
			const id = String(r?.id ?? '')
			return id && id !== defaultId && id !== EDGE_PRESET_ID && !r.broken
		}) ?? null
		return {
			available: true,
			default: defaultId,
			brokenDefault: String(brokenDefault).slice(0, 400),
			fallback: candidate ? String(candidate.id) : null,
		}
	}

	/** 对外专属会话面（Rev.2.5n）：首行点击 openSession 的唯一目标。
	 *  sessionId = 幂等 ensure 的钉存会话；workspace = 对外工作区占位
	 *  （Q5 路径待用户值，P3 落地——禁猜，本地化阶段恒 null）。 */
	async edgeSession() {
		const P = this.host?._paths ?? null
		let sid = await this.host?.ensureEdgeSession?.().catch(() => null) ?? null
		const st = readStateSafe(P)
		if (!sid && typeof st.edgeSessionId === 'string') sid = st.edgeSessionId
		// 对外工作区 registry id（用户裁定 2026-12-29；审计 #9：旧实现读一个早已
		// 停写的死键 edgeWorkspaceId，新装恒 null）。真源=宿主 registry row（按本实例
		// workspaceRoot path 键控）；registry 不可用才回落旧账本键。
		let workspaceId = null
		try {
			const ws = this.host?.resolveEdgeWorkspaceRow?.(this.host?.workspaceRoot)
			if (ws?.id) workspaceId = String(ws.id)
		} catch { /* registry unavailable → ledger fallback below */ }
		if (!workspaceId && typeof st.edgeWorkspaceId === 'string' && st.edgeWorkspaceId) workspaceId = st.edgeWorkspaceId
		return {
			sessionId: sid,
			displayName: (this.host?.effectiveSelfName?.() ?? displayNameOf(this.cfg)),
			workspace: (typeof st.edgeWorkspace === 'string' && st.edgeWorkspace) ? st.edgeWorkspace : null,
			workspaceId,
		}
	}

	/** Contact cards from the local contacts book (name/identity/relation). */
	async directory() {
		try {
			const P = this.host?._paths ?? null
			const st = ensureState(P)
			const selfDeviceId = st.selfDeviceId
			const unread = unreadBySender(P)
			const label = (this.host?.effectiveSelfName?.() ?? displayNameOf(this.cfg))
			const contacts = Object.entries(readContactsSafe(P)).map(([deviceId, e]) => ({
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
		const P = this.host?._paths ?? null
		const st = ensureState(P)
		const selfDeviceId = st.selfDeviceId
		const boxes = [
			['UNREAD', inboxDir(P)],
			['ARCHIVED', processedDir(P)],
			['SENT', sentDir(P)],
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
	async threadSend(deviceId, threadKey, body, displayName = null, profileId = null) {
		if (typeof deviceId !== 'string' || deviceId.length < 8) throw new Error(`threadSend: deviceId '${String(deviceId).slice(0, 40)}' is malformed — pick a contact from directory()`)
		const text = String(body ?? '').trim()
		if (!text) throw new Error('threadSend: body is empty — type a message before sending')
		if (text.length > 8000) throw new Error('threadSend: body exceeds 8000 chars')
		const P = this.host?._paths ?? null
		const st = ensureState(P)
		const selfDeviceId = st.selfDeviceId
		const key = String(threadKey ?? '').trim()
		// 阶段 A 收尾（task-queue 1.3 缺口修复）：直达链路按 profile 路由——发信方
		// （联系窗/工作台，绑定某对外身份）显式携带 profileId；未携带时沿用线程行
		// 归属（首写钉住），再退默认 profile（0.2.25 单身份兼容：A2A_PROFILE_RUNTIME
		// 关闭时 _outboundFromForProfile 对 DEFAULT 恒返 legacy 名，行为不变）。
		const pidRaw = (typeof profileId === 'string' && profileId.trim())
			? profileId.trim().slice(0, 64)
			: (key ? String(this.host?.profileIdForThread?.(key) ?? '') : '')
		const pid = (pidRaw && pidRaw.trim()) ? pidRaw.trim() : DEFAULT_PROFILE_ID
		// 审计 #3：终态线程显式拒绝发信（旧实现静默发信但对方回信被归档）。
		// 终态粘性保留（不静默 reopen），错误显因由 UI 展示；需要继续请另开线程。
		if (key) {
			const curThread = readThreadEntry(key, this.cfg, P)
			if (isTerminal(curThread)) {
				this.host?.log?.event?.('warn', 'terminal_send_rejected', {
					threadId: String(key), peer: String(deviceId ?? ''), ok: false, status: curThread.state,
					reason: 'terminal_thread', reasonCode: curThread.closedReasonCode ?? curThread.state,
					trigger: 'rpc', note: 'threadSend rejected on terminal thread',
				})
				throw new Error(`threadSend: thread '${key.slice(0, 32)}' is terminal (${curThread.state}) — 终态线程不再接收新消息，请新开线程`)
			}
		}
		// m6（fresh 复审）：信封 id 用 CSPRNG（对齐审批 id 纪律；时间戳+Math.random
		// 的可预测性在 LAN 通道上就是重放/伪造辅助面）。
		const id = 'u-' + randomUUID().replace(/-/g, '').slice(0, 16)
		// P1-7：首封信 subject 取正文首行（旧实现恒空 → 对端会话标题/队列主题空）。
		const subject = text.split('\n')[0].trim().slice(0, 80) || text.slice(0, 80)
		seedContact(deviceId, displayName, P)
		const peerName = (displayName && String(displayName).trim()) ? String(displayName).trim().slice(0, 40) : (contactDisplayName(deviceId, P) ?? null)
		const envelope = {
			id,
			threadId: key || null,
			// 发送者署名 = 本侧 displayName（D4/R10）：对端摘要/nudge 里显示的是
			// 这个名字——对端模型回信的 a2a_target 用的也是它，必须能被对端
			// 联系人簿解析（P3 双实例 E2E 实测：'user-via-edge' 无法解析=回信
			// 滞留）。
			from: (this.host?._outboundFromForProfile?.(pid) ?? this.host?.effectiveSelfName?.() ?? displayNameOf(this.cfg)),
			fromDeviceId: selfDeviceId,
			profileId: pid,
			to: (displayName && String(displayName).trim()) ? String(displayName).trim().slice(0, 40) : deviceId,
			toDeviceId: deviceId,
			subject,
			body: text,
			role: 'user',
			replyTo: null,
			attachments: [],
			ts: nowIso(),
		}
		const { name } = queueOutbound(envelope, deviceId.slice(-6), P)
		// Rev.2.7（2026-12-29）：row.sessionId 现在是「线程协作会话」绑定——
		// 自发起线程不绑置顶会话（会话域分离）；绑定为 null，首封对端回信到达
		// 时由 ensureThreadSession 物化并绑定。
		// P1-7：peer 归属落账本行（queueList/threadIndex 在账本缺行时靠它归属）。
		recordThread(key || id, null, 'self', selfDeviceId, subject, { peerDeviceId: deviceId, peerName }, P)
		// 阶段 A 收尾：线程行 profileId 首写钉住（同 threadSend 显式参数；默认 profile
		// 不落标记=旧行语义不变）。新自发起线程行键=信封 id（Rev.2.7 无绑定），同样钉住，
		// 此后该线程所有出站/入站按 profileIdForThread 归属。
		if (pid && pid !== DEFAULT_PROFILE_ID) {
			try {
				const reg = readThreadsSafe(P)
				const row = reg[key || id]
				if (row && typeof row === 'object' && !row.profileId) { row.profileId = pid; writeThreadsSafe(reg, P) }
			} catch { /* best-effort */ }
		}
		// 审计 #3：新出站（人工追问）清除该线程旧 force-None 抑制。
		if (this.host?._forceNone?.has(key || id)) {
			this.host._forceNone.delete(key || id)
			this.host?.log?.event?.('info', 'force_none_cleared', {
				threadId: String(key || id), peer: String(deviceId ?? ''), reason: 'new outbound (threadSend)',
				ok: true, status: 'cleared', note: 'force-None cleared by threadSend',
			})
		} else {
			this.host?._forceNone?.delete(key || id)
		}
		const sendRpcId = `rpc-send-${Date.now().toString(36)}-${id.slice(0, 6)}`
		// P0-1：发信即挂 outstanding（等待对端回执；回执到达/超时由生命周期收口）。
		// D2/P2-12：仅 self-initiated 线程挂 outstanding；peer-initiated 线程我方
		// 是应答方，回信后对方默认不回执——不挂、清待回执并刷新活跃，静默收口 done。
		updateThreadLifecycle(key || id, this.cfg, (entry) => {
			if (isTerminal(entry)) return null
			if (entry.initiator !== 'self') return settleResponderEntry(entry)
			return armOutstanding(entry, { messageId: id, toDeviceId: deviceId, toName: peerName })
		}, P)
		try { this.host?._kickLifecyclePoll?.() } catch { /* best-effort */ }
		this.host?.log?.event?.('info', 'queued_local', {
			envelopeId: String(id), threadId: String(envelope.threadId ?? ''), peer: String(deviceId ?? ''),
			trigger: 'rpc', rpcId: sendRpcId, sessionId: null,
			flags: [], attachmentsCount: 0, ok: true, status: 'queued',
			note: 'via=threadSend',
		})
		this.host?.log?.event?.('info', 'reply_decided', {
			threadId: String(envelope.threadId ?? ''), peer: String(deviceId ?? ''), trigger: 'rpc', rpcId: sendRpcId,
			decision: 'queued', targetDeviceId: String(deviceId ?? ''), envelopeId: String(id),
			ok: true, status: 'queued', note: 'via=threadSend',
		})
		return { ok: true, id, threadId: envelope.threadId, name, path: name }
	}

	/**
	 * Panel-side read semantics: archive every UNREAD envelope from this
	 * contact into .processed — the consume path, so agent-side and panel-side
	 * never disagree about what is unread.
	 */
	async markThreadRead(deviceId, threadId) {
		if (typeof deviceId !== 'string' || deviceId.length < 8) throw new Error(`markThreadRead: deviceId '${String(deviceId).slice(0, 40)}' is malformed — pick a contact from directory()`)
		const P = this.host?._paths ?? null
		let moved = 0
		for (const name of listBox(inboxDir(P))) {
			const m = readEnvelope(inboxDir(P), name)
			if (m?.fromDeviceId !== deviceId) continue
			// Two-level thread read semantics: with a threadId, only consume
			// THAT thread's envelopes (effective key = threadId ?? envelope id)
			if (typeof threadId === 'string' && threadId) {
				const key = (typeof m.threadId === 'string' && m.threadId) ? m.threadId : String(m.id ?? '')
				if (key !== threadId) continue
			}
			if (archiveEnvelope(inboxDir(P), name, P)) moved += 1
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
		const ev = (level, code, fields = {}) => { try { this.host?.log?.event?.(level, code, fields) } catch { /* logging never blocks approval */ } }
		if (!APPROVAL_UI_DECISIONS.includes(decision)) {
			const reason = `decision must be one of ${APPROVAL_UI_DECISIONS.join('/')}, got '${String(decision).slice(0, 24)}'`
			ev('warn', 'approval_decide_rejected', { approvalId: String(approvalId ?? ''), decision: String(decision ?? ''), reason, ok: false, note: reason })
			return { ok: false, reason }
		}
		// P0-2：配对卡路由失败必须向上传播且卡保持 pending（旧实现先 decide 后
		// 路由失败只 warn，返回 ok:true —— 卡变已批准但信任不落，静默单边）。
		const rec0 = this.host.approvals.getApproval?.(approvalId) ?? null
		if (rec0 && rec0.type === 'pairing') {
			// 先校验状态机迁移合法性（避免 pairing 侧已写信任而卡迁移非法）：
			// pending→approved/rejected/cancelled、approved→revoked 之外一律拒绝。
			const from = String(rec0.status ?? '')
			const allowed = (from === 'pending' && ['approved', 'rejected', 'cancelled'].includes(decision))
				|| (from === 'approved' && decision === 'revoked')
			if (!allowed) {
				const rBad = this.host.approvals.decide(approvalId, decision, { via: 'ui' })
				return rBad.ok ? rBad : { ok: false, reason: `cannot move approval from '${from}' to '${decision}'`, record: rec0 }
			}
			const pr = this.host.edge?.pairingDecision(rec0, decision)
			if (!pr || pr.ok !== true) {
				const reason = String(pr?.reason ?? (this.host.edge ? 'pairing decision routing failed' : 'edge services unavailable'))
				console.warn(`[a2a-edge] pairing decision routing failed: ${reason}`)
				ev('error', 'approval_card_routing_failed', {
					approvalId: String(approvalId), decision: String(decision), actor: 'ui', error: reason, reason,
					fromDeviceId: rec0.fromDeviceId ?? null, peer: rec0.fromDeviceId ?? null, ok: false,
					note: `pairing decision routing failed: ${reason}`,
				})
				return { ok: false, reason, record: rec0 }
			}
			const r = this.host.approvals.decide(approvalId, decision, { via: 'ui' })
			if (!r.ok) {
				// 审计 #12：pairing 侧已落信任；重试 decide 走 pairing idempotent，
				// 启动 cleanup 会按共同 decided 账本把卡补成 approved/rejected。
				console.warn(`[a2a-edge] pairing card state update failed after routing (retry safe via idempotent pairing decide): ${r.reason}`)
				ev('error', 'approval_card_routing_failed', {
					approvalId: String(approvalId), decision: String(decision), actor: 'ui', error: r.reason, reason: r.reason,
					status: 'state_update_failed', ok: false,
					note: `pairing card state update failed after routing (retry safe): ${r.reason}`,
				})
				return r
			}
			return { ok: true, record: r.record }
		}
		const r = this.host.approvals.decide(approvalId, decision, { via: 'ui' })
		if (!r.ok) return r
		const rec = r.record
		const P = this.host?._paths ?? null
		if (APPROVAL_CLOSING_DECISIONS.includes(rec.status)) {
			// 审计 #2：关闭决策归档该卡名下全部信封（原信 + mergedEnvIds），不再只归档
			// 首个 envelopeId 留下其余未读；revoked 同样纳入。
			const ids = approvalEnvelopeIds(rec)
			for (const envId of ids) {
				const archived = archiveEnvelopeById(envId, P)
				if (archived.ok) {
					ev('info', 'envelope_settled', {
						envelopeId: String(envId), approvalId: String(approvalId ?? ''), outcome: String(rec.status),
						threadId: rec.threadKey ?? null, peer: rec.fromDeviceId ?? null, ok: true, status: 'archived',
						note: `envelope archived after approval '${rec.status}'`,
					})
				} else if (!/not found/i.test(String(archived.reason ?? ''))) {
					console.warn(`[a2a-edge-approvals] envelope '${String(envId).slice(0, 24)}' archival after '${rec.status}' failed: ${archived.reason}`)
					ev('warn', 'envelope_archive_failed', {
						envelopeId: String(envId), approvalId: String(approvalId ?? ''), outcome: String(rec.status),
						reason: String(archived.reason ?? 'archive failed'), ok: false,
						note: `envelope archival after '${rec.status}' failed: ${archived.reason}`,
					})
				}
			}
			this.host?.archiveClosedApprovalEnvelopes?.()
			// R5-1：拒绝/撤销/取消后向 requester 发一条终态标注（A 侧收到即关线程
			// 并移出待处理队列，不再空等 10min TTL）。仅信封卡有对端地址；围栏卡/
			// 配对卡走各自路径。
			if (rec.fromDeviceId && rec.threadKey && !String(rec.threadKey).startsWith('fence:')) {
				const annMap = {
					rejected: { state: 'aborted', reasonCode: 'approval_rejected' },
					cancelled: { state: 'aborted', reasonCode: 'approval_cancelled' },
					expired: { state: 'expired', reasonCode: 'approval_expired' },
					revoked: { state: 'aborted', reasonCode: 'approval_revoked' },
				}
				const ann = annMap[rec.status] ?? { state: 'aborted', reasonCode: 'approval_closed' }
				const annReason = `对端审批结论：${rec.status}`
				const annNow = Date.now()
				try {
					let hadLocalRow = false
					try { const rawRow = readThreadsSafe(P)[rec.threadKey]; hadLocalRow = Boolean(rawRow && typeof rawRow === 'object') } catch { hadLocalRow = false }
					// R7#4：拒绝侧（B）此前无 thread 账本条目 → 无 thread_closed 日志。
					// 评估结论：不补建账本行（R4-D5 口径：被拒信封不得在 queueList/threadIndex
					// 生成幽灵线程行）；无本地行时仍显式记 thread_closed 并注 no_local_thread，
					// 与 A 侧日志对称、可审计。
					const beforeEntry = readThreadEntry(rec.threadKey, this.cfg, P)
					const closed = updateThreadLifecycle(rec.threadKey, this.cfg, (entry) => {
						if (isTerminal(entry)) return null
						return closeThread(entry, ann.state, annReason, annNow, ann.reasonCode).entry
					}, P)
					const wasTerminal = isTerminal(beforeEntry)
					const startedMs = Date.parse(beforeEntry.taskStartedAt ?? beforeEntry.lastActivityAt ?? '') || 0
					const closedSid = closed?.sessionId ?? beforeEntry.sessionId
					ev('info', 'thread_closed', {
						threadId: String(rec.threadKey), peer: String(rec.fromDeviceId ?? ''),
						sessionId: closedSid ? String(closedSid) : null,
						state: ann.state, reasonCode: ann.reasonCode, reason: annReason,
						outcome: rec.status ?? null, approvalId: String(approvalId ?? rec.approvalId ?? ''),
						durationMs: startedMs ? Math.max(0, annNow - startedMs) : null,
						closedLocal: hadLocalRow && !wasTerminal, hadLocalRow,
						ok: true, status: ann.state,
						note: hadLocalRow
							? `closed by local approval ${rec.status} (${ann.reasonCode})`
							: `closed by local approval ${rec.status} (${ann.reasonCode}) — no_local_thread`,
					})
				} catch { /* best-effort local close */ }
				try {
					this.host?.emitTerminalAnnotation?.(
						rec.threadKey,
						{ subjectHint: rec.summary ?? null },
						ann.state,
						annReason,
						{ peerDeviceId: rec.fromDeviceId, peerName: rec.from ?? null },
						ann.reasonCode,
						{ approvalId: String(approvalId ?? rec.approvalId ?? ''), outcome: rec.status },
					)
				} catch { /* best-effort notification to requester */ }
			}
		}
		// R7#2：批准/拒绝决定后即时唤醒 inbox poller（批准→nudge ≤2s，不再等 20s tick）
		try { this.host?._scheduleInboxWake?.('approval_decided') } catch { /* wake best-effort */ }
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
		const P = this.host?._paths ?? null
		await ensureThreadLedgerReady(this.cfg.selfName, P)
		// 终态归档 (2026-12-22): 惰性执行——每次聚合前先把超保留窗的终态线程从
		// 台账里物理删除（30s 轮询也在调本方法，面板关着也归档），再读台账。
		try { archiveTerminalThreads(this.cfg, Date.now(), P) } catch { /* fail-open */ }
		const reg = readThreadsSafe(P)
		const retention = terminalRetentionMs(this.cfg)
		const now = Date.now()
		const cap = threadCapConfig(this.cfg)
		const selfDeviceId = ensureState(P).selfDeviceId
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
			peerSignalMap[pid] = await peerSignal(pid, sigCache, this.host?.edge ?? null)
		}))
		// ② 本地账本行按 threadKey 聚合: 最早一行的 from 判发起方, 最新一行出「最近事件」;
		//    outstanding messageId 直查送达状态
		const ledger = localLedgerRows(P)
		// 口径统一（审计 #5）：与 threadIndex 共用 aggregateLedgerThreads——
		// 补齐 firstResolvedFrom/firstSelfTo/firstForeignTo，对端回退三处不再恒 undefined。
		const byThread = aggregateLedgerThreads([...ledger.rows.values()], selfDeviceId)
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
			// P1-7：peer 归属回退账本作者（旧实现只取 d.peerDeviceId/peerName，
			// recordThread 未传 peer 时队列行对端恒空）。排除自指。
			let peerDeviceId = d.peerDeviceId ?? null
			if (!peerDeviceId || (selfDeviceId && String(peerDeviceId) === String(selfDeviceId))) {
				const cand = agg?.firstResolvedFrom ?? null
				const lastRowTo = agg?.lastRow?.toDeviceId ?? null
				const lastRowFrom = agg?.lastRow?.fromDeviceId ?? null
				peerDeviceId = (cand && String(cand) !== String(selfDeviceId)) ? cand
					: (agg?.firstSelfTo ?? agg?.firstForeignTo
						?? ((lastRowTo && String(lastRowTo) !== String(selfDeviceId)) ? lastRowTo : null)
						?? ((lastRowFrom && String(lastRowFrom) !== String(selfDeviceId)) ? lastRowFrom : null))
			}
			if (selfDeviceId && peerDeviceId && String(peerDeviceId) === String(selfDeviceId)) peerDeviceId = null
			const peerName = peerNameFor(entry, peerDeviceId, P)
			const peerKnown = Boolean(peerDeviceId || peerName)
			// 来源: 账本可达且有该线程行 → 按最早行的 from; 无行按 entry.initiator（审计 #25）
			const source = deriveThreadSource({ entry, agg, selfDeviceId, peerKnown })
			// 状态映射（公共派生，审计 #17）
			const sig = peerDeviceId ? peerSignalMap[peerDeviceId] : null
			const { status, peerRecovering } = deriveThreadStatus({ entry, sig, ledgerRows: ledger.rows, selfBusy })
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
			// r35-p3 修复①读侧兜底：存量行主题若为唤醒/回报指令或来信摘要头（【来自
			// ），显示改用联系人名——**读时兜底不写盘**（历史不改写裁定）。
			const rawSubject = entry.subjectHint ?? (agg?.lastRow?.subject ? String(agg.lastRow.subject).slice(0, 80) : threadKey)
			items.push({
				threadKey,
				subject: pollutedThreadSubject(rawSubject) ? (String(peerName ?? '').trim() || '协作') : rawSubject,
				source,
				peerDeviceId: peerDeviceId ?? null,
				peerName: peerName ?? null,
				sessionId: entry.sessionId ?? null,
				// r35-p4 瑕疵 c：同 threadIndex——最近一次我方直发 body 前 30 字（主题
				// 保持首句稳定，「最近一条」实时）
				lastDirectBody: String(agg?.lastSelfRow?.preview ?? '').replace(/\s+/g, ' ').trim().slice(0, 30) || null,
				lastDirectAt: agg?.lastSelfRow ? String(agg.lastSelfRow.envelopeTs ?? agg.lastSelfRow.createdAt ?? '') : null,
				// 0.2.21 可读性核：右栏联系窗摘要「最近信件」数据位——最近一条账本行
				// （来信或去信）的正文预览前 60 字 + 方向（out=我方去信 / in=对端来信）
				// + 时间；只读透出，零行为变更。客户端截 30 字并点名方向。
				lastLetterBody: String(agg?.lastRow?.preview ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || null,
				lastLetterDir: agg?.lastRow ? ((selfDeviceId && String(agg.lastRow.fromDeviceId ?? '') === String(selfDeviceId)) ? 'out' : 'in') : null,
				lastLetterAt: agg?.lastRow ? (agg.lastRow.envelopeTs ?? agg.lastRow.createdAt ?? null) : null,
				state: entry.state,
				status,
				// 0.2.15：终态审计判词数据位（只读透出，零行为变更）——closedReasonCode/
				// closedAt 来自线程台账持久字段；reported=已为该线程投递过 reply_received/
				// pinned_report（与 _warnCloseWithoutReport 同一判据）：①收口时刻持久化
				// 到台账的 entry.reported（0.2.18，重启不丢）②本进程内存集（活跃线程，
				// 插件实例在 host 上——本服务与插件是不同对象，不能直接读 this._reportedThreads）。
				// 客户端据此区分「已回报 / 已结束」。
				closedReasonCode: entry.closedReasonCode ?? null,
				closedAt: entry.closedAt ?? null,
				reported: entry.reported === true || this.host?._reportedThreads?.has?.(String(threadKey)) === true,
				lastEvent,
				lastAt: lastAt ?? null,
			})
		}
		// 待办保底 (2026-12-22): 排序分两层——待办（queued/running/receipt + 投递
		// 卡住）全部保留在前，终态在后按 lastAt 倒序填剩余配额（总 cap 50 不变）。
		// 终态堆积时待办不再被挤出窗口。
		const QUEUE_CAP = 50
		const TODO_STATES = new Set(['queued', 'running', 'receipt'])
		const isTodoRow = (it) => TODO_STATES.has(it.status) || it.directFailed === true || String(it.lastEvent ?? '').includes('投递卡住')
		// 联系窗直达信失败行（2026-12-31 真机批）：信封不存在（被拒/抛错），账本
		// 与信封库都读不到——从 direct-send-failures 聚合为可见失败行（置顶待办层，
		// 用户必须看到「发出去了但没发成」）。
		// r35-p4 W3（走查实证：主题=来信摘要头外露 + 状态「进行中」与事件「送达失败」
		// 自相矛盾 + 内部码 force_none 直接上屏）：失败行三修——①主题读时兜底
		// （pollutedThreadSubject，存量不改写）；②status=failed 与事件一致（isTodoRow
		// 靠 directFailed 仍保留待办层置顶，用户必须看到「没发成」）；③reason 一律
		// 人话化（FAIL_REASON_LABEL），未知码统一「已暂停」，原码进结构化 lastReason
		// 供排查、不进显示文本。
		for (const f of readDirectFailures(P)) {
			const fSubject = String(f.subject ?? '（无主题）')
			items.push({
				threadKey: 'direct-fail-' + String(f.at ?? '').replace(/[^0-9A-Za-z]/g, ''),
				subject: pollutedThreadSubject(fSubject) ? (String(f.peerName ?? '').trim() || '协作') : fSubject,
				source: 'contact-window',
				peerDeviceId: f.peerDeviceId ?? null,
				peerName: f.peerName ?? null,
				sessionId: f.sessionId ?? null,
				state: 'failed',
				status: 'failed',
				lastEvent: '发 · 送达失败 · ' + (FAIL_REASON_LABEL[String(f.reason ?? '')] ?? '已暂停'),
				lastReason: String(f.reason ?? ''),
				lastAt: f.at ?? null,
				directFailed: true,
			})
		}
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
		const P = this.host?._paths ?? null
		await ensureThreadLedgerReady(this.cfg.selfName, P)
		const selfDeviceId = ensureState(P).selfDeviceId
		const reg = readThreadsSafe(P)
		const ledger = localLedgerRows(P)
		// D5：已关闭审批卡（拒绝/取消/过期/撤销）名下的信封已归档进 .processed，
		// 但 localLedgerRows 按文件派生出 status='read'——旧「处理中段」据此把它们
		// 当 in-flight 幽灵行留在 inbound。关闭态真源=审批账本，统一排除。
		const closedApprovalIds = closedApprovalEnvelopeIds(this.host)
		// 审计 #5：snapshot 聚合必须接线程终态（与 queueList/threadIndex 同口径）——
		// 终态行的 state/status 统一为 done/expired/aborted（status 不再恒挂待处理/
		// 已发出）；expired 无回信 / force-None 无回执不再永挂。
		const threadEntries = normalizedThreads(reg, this.cfg)
		// 0.2.21：对端终态标注信封（.processed/inbox 的 term-* 控制信封）兜底——
		// 台账无 state 的历史回填行（initiatorSource:'ledger'）按标注判终态，
		// 清掉工作台接收队列的「处理中」幽灵行（根因见 terminalAnnotationStates 注）。
		const annStates = (() => { try { return terminalAnnotationStates(P) } catch { return new Map() } })()
		const threadStateOf = (tk) => {
			const k = String(tk ?? '')
			const e = threadEntries.get(k)
			if (e && isTerminal(e)) return e.state
			const st = annStates.get(k)
			return st === 'expired' || st === 'aborted' ? st : (st === 'done' ? 'done' : 'open')
		}
		const SNAP_STATE_LABEL = { done: '已完成', expired: '已过期', aborted: '已中止' }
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
			// r35-p3 修复①读侧兜底：污染主题（唤醒/回报指令、【来自 摘要头）不外显，
			// 落回会话号/协作——不写盘。
			const hint = String(t.subjectHint ?? '').trim()
			if (hint && !pollutedThreadSubject(hint)) return hint
			return t.sessionId ? '协作会话 ' + String(t.sessionId).slice(8, 20) : null
		}
		// inbound 待处理源 ①：inbox 未读信封按 ts 升序（= 预计处理顺序）
		const contacts = readContactsSafe(P)
		const peerNameOf = (deviceId, fallback) => {
			const c = deviceId ? Object.values(contacts).find((x) => x?.deviceId === deviceId) : null
			return (c?.displayName ?? fallback ?? null) || null
		}
		const inbound = []
		const seenThreads = new Set()
		try {
			const files = readdirSync(inboxDir(P)).filter((n) => n.endsWith('.json')).sort()
			const rows = []
			for (const f of files) {
				try {
					const env = JSON.parse(readFileSync(join(inboxDir(P), f), 'utf8'))
					rows.push({ ts: String(env?.ts ?? ''), env, file: f })
				} catch { /* unreadable file → skip */ }
			}
			rows.sort((a, b) => a.ts.localeCompare(b.ts))
			for (const { ts, env } of rows) {
				if (closedApprovalIds.has(String(env?.id ?? ''))) continue // D5：已拒绝/关闭卡信封不计入待处理
				const tk = String(env?.threadId ?? env?.id ?? '')
				// R2.12 修订（用户裁定）：单请求（信封）粒度——每个待处理信封一行
				seenThreads.add('env:' + String(env?.id ?? '')) // 待处理段已收录 → 处理中段不再重复
				const tState = threadStateOf(tk)
				const terminal = tState !== 'open'
				// R6#3：队列视图只显示活跃/待处理——终态（done/expired/aborted）行不进队列；
				// 历史保留在 threadIndex/账本/审计（三源状态派生仍一致）。
				if (terminal) continue
				inbound.push({
					envelopeId: String(env?.id ?? ''),
					threadKey: tk,
					subject: String(env?.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
					content: String(env?.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
					sessionName: String(trowNameOf(reg, tk) ?? ''),
					peerName: String(env?.from ?? '') || peerNameOf(env?.fromDeviceId, null),
					peerDeviceId: env?.fromDeviceId ?? null,
					sessionId: reg?.[tk]?.sessionId ?? null,
					state: tState,
					status: terminal ? tState : '待处理',
					lastEvent: terminal
						? { code: tState, label: SNAP_STATE_LABEL[tState] ?? tState, at: ts || null }
						: { code: 'inbound_pending', label: '待处理', at: ts || null },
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
			if (closedApprovalIds.has(rid)) continue // D5：拒绝/关闭卡已归档信不残留「处理中」
			if (seenThreads.has('env:' + rid)) continue
			const tk = String(row?.threadKey ?? '')
			const replied = [...(byThread.get(tk)?.rows ?? [])].some((r) => selfDeviceId
				&& String(r?.fromDeviceId ?? '') === String(selfDeviceId)
				&& String(r?.envelopeTs ?? r?.createdAt ?? '') > String(row?.envelopeTs ?? row?.createdAt ?? ''))
			if (replied) continue // 该信之后本侧已回 → 已回复收口，不进队列
			seenThreads.add('env:' + rid)
			const at = String(row?.envelopeTs ?? row?.createdAt ?? '') || null
			const tState = threadStateOf(tk)
			const terminal = tState !== 'open'
			if (terminal) continue // R6#3：终态线程的已读未回行不进队列（历史见 threadIndex/账本）
			inbound.push({
				envelopeId: rid,
				threadKey: tk,
				subject: String(row?.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
				content: String(row?.preview ?? row?.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
				sessionName: String(trowNameOf(reg, tk) ?? ''),
				peerName: peerNameOf(row?.fromDeviceId ?? null, null),
				peerDeviceId: row?.fromDeviceId ?? null,
				sessionId: reg?.[tk]?.sessionId ?? null,
				state: tState,
				status: terminal ? tState : '处理中',
				lastEvent: terminal
					? { code: tState, label: SNAP_STATE_LABEL[tState] ?? tState, at }
					: { code: 'read', label: '处理中', at },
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
			const tState = threadStateOf(tk)
			const terminal = tState !== 'open'
			// R6#3：终态线程（aborted/expired/done）的 outbound 行移出队列视图——
			// 旧实现仍推入 state=aborted/status=aborted，A 侧 UI 残留「已中止」行；
			// 历史保留在 threadIndex/账本/审计。
			if (terminal) continue
			const boxStatus = String(row?.status ?? 'queued')
			let statusKey = 'queued'
			if (boxStatus === 'read') statusKey = 'read'
			else if (marks[String(row?.messageId ?? '')]) statusKey = 'delivered'
			const at = String(row?.envelopeTs ?? row?.createdAt ?? '') || null
			const label = terminal ? (SNAP_STATE_LABEL[tState] ?? tState) : (CHAIN[statusKey] ?? '已发出')
			outbound.push({
				envelopeId: String(row?.messageId ?? ''),
				threadKey: tk,
				subject: String(row?.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
				content: String(row?.preview ?? row?.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
				sessionName: String(trowNameOf(reg, tk) ?? ''),
				peerName: peerNameOf(row?.toDeviceId ?? null, null),
				peerDeviceId: row?.toDeviceId ?? null,
				sessionId: reg?.[tk]?.sessionId ?? null,
				state: tState,
				status: terminal ? tState : label,
				lastEvent: terminal
					? { code: tState, label, at }
					: { code: statusKey, label, at },
				lastAt: at,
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
		const P = this.host?._paths ?? null
		await ensureThreadLedgerReady(this.cfg.selfName, P)
		try { archiveTerminalThreads(this.cfg, Date.now(), P) } catch { /* fail-open */ }
		let reg = readThreadsSafe(P)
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
					// r34-D17c（00:52 毒化实锤）：contacts.collabSessionId 多数派自愈
					// ——boot 竞速物化把书写歪（1 行毒会话 vs 13 行真聚合），线程行
					// 活跃会话多数派即真聚合。threadIndex=客户端 20s 轮询通道，启动即
					// 自愈，无需等下一次 turn 触发 ensureThreadSession。preset 隔离守
					// 卫同源：多数派 preset 不符则跳过（isolation 语义不被旁路）。
					try {
						const aliveSids = new Set(aliveRows.map((r) => String(r?.sessionId ?? r?.id ?? '')).filter(Boolean))
						const rowPresetOf = (r3) => {
							if (!r3 || typeof r3 !== 'object') return undefined
							const pv = r3.projections?.values
							const cands = [
								Object.prototype.hasOwnProperty.call(r3, 'agentPreset') ? r3.agentPreset : undefined,
								pv && Object.prototype.hasOwnProperty.call(pv, 'agentPreset') ? pv.agentPreset : undefined,
								r3.header && Object.prototype.hasOwnProperty.call(r3.header, 'agentPreset') ? r3.header.agentPreset : undefined,
							]
							return cands.find((x) => x !== undefined)
						}
						const bookNow = readContactsSafe(P)
						const byPeer = new Map()
						for (const r2 of Object.values(reg ?? {})) {
							if (!r2 || typeof r2 !== 'object') continue
							const pd = String(r2.peerDeviceId ?? '')
							const s2 = String(r2.sessionId ?? '')
							if (!pd || !s2 || !aliveSids.has(s2)) continue
							const m = byPeer.get(pd) ?? new Map()
							m.set(s2, (m.get(s2) ?? 0) + 1)
							byPeer.set(pd, m)
						}
						for (const [pd, m] of byPeer) {
							let maj = null
							let n = 0
						for (const [s2, c2] of m) {
							if (c2 > n) { maj = s2; n = c2 }
						}
							const majRow = aliveById.get(String(maj))
							const pv2 = rowPresetOf(majRow)
							if (pv2 !== undefined && String(pv2) !== EDGE_PRESET_ID) continue
							const cur2 = String(bookNow[pd]?.collabSessionId ?? '')
							if (maj && cur2 !== maj) {
								setContactCollabSession(pd, maj, P)
								this.host?.log?.event?.('warn', 'collab_book_repaired', {
									peer: String(pd).slice(-8), sessionId: maj, ok: true, status: 'repaired', majority: n,
									note: 'contacts.collabSessionId majority self-heal (boot poison guard)',
								})
							}
						}
						// r34-D17d：boot 期工作区行成员自愈——restart 后工作区行会话成员
						// 被清空（真机实锤：树无行、openSession 失联、联系人点击不换中区）。
						// 线程绑定的活会话批量重挂工作区行（attachSession 幂等，已挂跳过）。
						try {
							const ew2 = this.host.resolveEdgeWorkspaceRow?.(this.host.workspaceRoot)
							const attachSet = new Set()
							for (const r2 of Object.values(reg ?? {})) {
								const s3 = String(r2?.sessionId ?? '')
								if (s3 && aliveSids.has(s3)) attachSet.add(s3)
							}
							for (const s3 of attachSet) {
								if (!ew2?.attachSession || typeof ew2.attachSession !== 'function') break
								if (Array.isArray(ew2.sessionIds) && ew2.sessionIds.includes(s3)) continue
								await ew2.attachSession(s3)
								this.host?.log?.event?.('info', 'attach_selfheal', {
									sessionId: String(s3), ok: true, status: 'attached', source: 'boot_heal',
									note: 'thread session re-attached to workspace row (boot self-heal)',
								})
							}
							if (attachSet.size) {
								this.host?.log?.event?.('info', 'edge_workspace_ensure', {
									ok: true, status: 'boot_heal_attached', count: attachSet.size,
									note: 'workspace row membership restored at boot (thread sessions re-attached)',
								})
							}
						} catch { /* attach heal fail-open */ }
					} catch { /* book heal fail-open */ }
					// 审计 #15：跨 await 后必须 re-read 最新账本再改（旧实现用 await 前的
					// 快照写回，会覆盖 await 期间 recordThread/saveThreadEntry 的写入）。
					reg = readThreadsSafe(P)
					const claimed = new Set(Object.values(reg ?? {}).map((r) => String(r?.sessionId ?? '')).filter(Boolean))
					// 审计 #5：置顶对外会话 + 已钉存会话不可被线程回绑占用。
					const pinnedEdge = (typeof this.host.edgeSessionId === 'string' && this.host.edgeSessionId)
						? this.host.edgeSessionId
						: ((typeof ensureState(P).edgeSessionId === 'string' && ensureState(P).edgeSessionId) ? ensureState(P).edgeSessionId : null)
					if (pinnedEdge) claimed.add(String(pinnedEdge))
					const wantCwd = normPathP(this.host.workspaceRoot ?? this.workspaceRoot ?? '')
					const normT = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
					let dirty = false
					for (const [tk, raw] of Object.entries(reg ?? {})) {
						const row = (raw && typeof raw === 'object') ? raw : {}
						if (row.sessionId) continue
						const hint = normT(row.subjectHint ?? '')
						if (!hint) continue
						for (const [sid, r] of aliveById) {
							if (claimed.has(sid)) continue
							// 审计 #5：候选限定本工作区 cwd（缺 cwd/不匹配一律不猜）+ 标题尾段严格相等。
							if (!wantCwd || !r?.cwd || normPathP(r.cwd) !== wantCwd) continue
							const title = normT(r?.title ?? '')
							const dot = title.indexOf('·')
							if (dot < 0) continue
							const tail = normT(title.slice(dot + 1))
							if (tail && tail === hint) {
								row.sessionId = sid
								row.updatedAt = nowIso()
								dirty = true
								claimed.add(sid)
								console.warn(`[a2a-edge-collab] reconcile: thread ${String(tk).slice(0, 20)} rebound to session ${String(sid).slice(0, 24)} (title tail === subjectHint)`)
								this.host?.log?.event?.('info', 'thread_reconcile_rebound', {
									threadId: String(tk), sessionId: String(sid), ok: true, status: 'rebound',
									note: `thread ${String(tk).slice(0, 20)} rebound to session ${String(sid).slice(0, 24)} (title tail === subjectHint)`,
								})
								break
							}
						}
					}
					if (dirty) writeThreadsSafe(reg, P)
				}
			} catch { /* reconcile fail-open：索引照常返回，needsBind 兜底 */ }
		}
		// 会话来源判据: 对外专属会话（Rev.2.5n 钉存，内存 pin 优先）= 'a2a'；
		// 其余 session = 'user'；无 session = null。
		const st = ensureState(P)
		const edgeSessionId = (typeof this.host?.edgeSessionId === 'string' && this.host.edgeSessionId)
			? this.host.edgeSessionId
			: ((typeof st.edgeSessionId === 'string' && st.edgeSessionId) ? st.edgeSessionId : null)
		const cap = threadCapConfig(this.cfg)
		const retention = terminalRetentionMs(this.cfg)
		const nowMs = Date.now()
		const selfDeviceId = st.selfDeviceId
		const pipe = this.host?._pipeline ?? null
		const selfBusy = Boolean(pipe && (pipe.phase === 'running' || pipe.phase === 'queued'))
		// 对端信号与 queueList 同源（审计 #17：busy/unknown 分支一致）
		const peerIds = [...new Set(Object.values(reg ?? {})
			.map((raw) => raw?.peerDeviceId ?? raw?.outstanding?.toDeviceId ?? null)
			.filter((x) => typeof x === 'string' && x))].slice(0, 4)
		const sigCache = new Map()
		const peerSignalMap = {}
		await Promise.all(peerIds.map(async (pid) => {
			peerSignalMap[pid] = await peerSignal(pid, sigCache, this.host?.edge ?? null)
		}))
		const ledger = localLedgerRows(P)
		const rows = [...ledger.rows.values()]
		const byThread = aggregateLedgerThreads(rows, selfDeviceId)
		// D5：已关闭审批卡（拒绝/取消/过期/撤销）名下信封不计作活跃线程视图（与
		// queueSnapshot 同源真值），防 .processed 归档信在智能体会话树残留幽灵行。
		const closedApprovalIds = closedApprovalEnvelopeIds(this.host)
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
		const knownIds = new Set(Object.keys(readContactsSafe(P)))
		// r34 生产实锤修复（2026-12-31）：行 sessionId 可能=聚合前的旧壳会话——
		// 导航真源=contacts.collabSessionId（F1 聚合会话）。行内透出，客户端
		// 行点击/threadBound/旧壳路由全以此为准。
		const contactsBookNav = readContactsSafe(P)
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
			// status: shared derivation with queueList/queueSnapshot (审计 #17)
			const sig = peerId ? peerSignalMap[peerId] : null
			const { status } = deriveThreadStatus({ entry, sig, ledgerRows: ledger.rows, selfBusy })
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
				peerName: peerNameFor(entry, peerId ?? null, P),
				subject: entry.subjectHint ?? (agg?.lastRow?.subject ? String(agg.lastRow.subject).slice(0, 80) : threadKey),
				// r35-p4 瑕疵 c：线程主题保持首句稳定（一个对话一个主题），右栏「当前
				// 会话」实时感由本行补——最近一次我方直发的 body 前 30 字（ledger 行
				// preview 已空白折叠）。客户端自行决定是否展示该行。历史不改写。
				lastDirectBody: String(agg?.lastSelfRow?.preview ?? '').replace(/\s+/g, ' ').trim().slice(0, 30) || null,
				lastDirectAt: agg?.lastSelfRow ? String(agg.lastSelfRow.envelopeTs ?? agg.lastSelfRow.createdAt ?? '') : null,
				// 0.2.21 可读性核：右栏联系窗摘要「最近信件」数据位——最近一条账本行
				// （来信或去信）的正文预览前 60 字 + 方向（out=我方去信 / in=对端来信）
				// + 时间；只读透出，零行为变更。客户端截 30 字并点名方向。
				lastLetterBody: String(agg?.lastRow?.preview ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || null,
				lastLetterDir: agg?.lastRow ? ((selfDeviceId && String(agg.lastRow.fromDeviceId ?? '') === String(selfDeviceId)) ? 'out' : 'in') : null,
				lastLetterAt: agg?.lastRow ? (agg.lastRow.envelopeTs ?? agg.lastRow.createdAt ?? null) : null,
				sessionId: entry.sessionId ?? null,
				// r34：聚合会话导航真源（旧线程行 sessionId=旧壳；点联系人=开聚合）
				collabSessionId: (peerId != null ? (contactsBookNav[String(peerId)]?.collabSessionId ?? null) : null),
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
			// D5：该线程全部 ledger 行都是被关闭审批卡的信封 → 不产生幽灵线程行
			if (closedApprovalIds.size) {
				const threadRows = rows.filter((r) => (r?.threadKey ?? null) === threadKey)
				if (threadRows.length && threadRows.every((r) => closedApprovalIds.has(String(r?.messageId ?? '')))) continue
			}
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

// ── 0.3.0-next 阶段 A：M0 契约 RPC 服务面（方法名含点，调用 host.moduleRpc）───
// 只做薄转发：参数校验/业务错误/未支持显因全部在 host.moduleRpc；本层不写逻辑。
for (const __m0Method of M0_SERVICE_METHODS) {
	if (Object.getOwnPropertyDescriptor(A2AContactsService.prototype, __m0Method)) continue
	Object.defineProperty(A2AContactsService.prototype, __m0Method, {
		value: async function moduleRpcMethod(params) {
			const host = this.host
			if (!host || typeof host.moduleRpc !== 'function') throw toModuleRpcError(makeError(ERRORS.PROFILE_INVALID, 'module RPC host unavailable'))
			return await host.moduleRpc(__m0Method, params && typeof params === 'object' ? params : {})
		},
		configurable: true,
		writable: true,
	})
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
// R6#1：a2a_send 工具出站标记按回合绑定后保留到新回合明确开始（不再 running 首拍删除）；
// 加 30min 硬上限防异常残留（正常每回合开始时按 turnKey/startedAt 或 dispatch 失配清理）。
const TOOL_SEND_MARKER_TTL_MS = 30 * 60_000
// #11 内存上限：只增不删的状态表统一容量上限（LRU/过期裁剪 + 定时 enforce）。
const STATE_CAPS = {
  toolSends: 512,
  guard: 512,
  forceNone: 2000,
  loop: 2000,
  exchanges: 2000,
  reportedThreads: 2000,
  fenceWatermark: 512,
  reportMetas: 512,
  turnTask: 512,
  inboundSigs: 500,
  outboundSigs: 2000,
  presetInjected: 500,
}
// #4 无身份 a2a_send marker 兜底窗口：仅当前回合（at 判定）可压制 block。
const UNIDENTIFIED_MARKER_FALLBACK_MS = 30_000
// edge-services 日志降噪闸（2026-12-31 日志空跑整治）：纯退避跳过合并阈值——
// 同 peer+reason 连续跳过首次放行，之后每 N 次/每 60s（先到）放一条带计数摘要；
// flush_summary 空拍静默、最长 60s 一条心跳。数值取舍见 _edgeNoiseGateLog。
const EDGE_NOISE_COALESCE_N = 100
const EDGE_NOISE_COALESCE_MS = 60_000
const EDGE_NOISE_SKIP_REASONS = new Set(['no_route_backoff', 'no_credential', 'untrusted'])
// #1 置顶回报元数据最大存活（Consumed 即删；未消费超窗作废，不跨新任务继承）。
const REPORT_META_MAX_AGE_MS = 30 * 60_000
function loopGuardMaxRounds(cfg) {
  const v = Number(cfg?.loopGuardMaxRounds ?? process.env.A2A_LOOP_GUARD_MAX_ROUNDS)
  return Number.isInteger(v) && v > 0 ? v : 8
}
/** A6：护栏触发后该线程自动回信暂停时长（缺省 30 分钟）。 */
function loopGuardPauseMs(cfg) {
  const v = Number(cfg?.loopGuardPauseMs ?? process.env.A2A_LOOP_GUARD_PAUSE_MS)
  return Number.isFinite(v) && v > 0 ? v : 30 * 60_000
}

// §12.13/§12.14（2026-12-31）：注入标记——来信唤醒的消息体首行前缀。双用途：
// ①直达闸放行判别（该前缀=插件注入，非用户输入，不拦）；②窗内可见性的诚实标注。
// 局限：prompt 接口无 metadata 通道，判别靠文本前缀（保留字约定，误放行面=用户
// 手工输入恰好以此开头，contact_gate_pass_injected 日志可查）。
const A2A_INJECT_MARK = '（自动触发，无需人工确认）'
// §12.14（2026-12-31）：「不回复」格式化出口标记——模型输出含此行=判定不回。
// 绝不出网（不进信封、不进对端可见内容）；窗内显示由客户端隐藏（非人读内容）。
const A2A_NO_REPLY_MARK = '[[A2A_NO_REPLY]]'
// §12.12 不变式⑫刹车（可测循环兜底）：同线程连续自动对话轮数上限（双方都在发信
// 且无任何人工输入），达到即强制收口 no_reply + warn。人工输入（直达闸发信）复位。
const A2A_AUTO_ROUND_CAP = 8
// r35 回报错位修复：插件注入消息判别词根（直达闸放行判据——闸只拦「用户刚输入
// 的新消息」，插件注入一律放行进模型回合）。nudge 用 A2A_INJECT_MARK；结果回报
// 用 A2A_REPORT_MARK（两个常量首词根各不相同，闸逐一前缀匹配）。
const A2A_REPORT_MARK = '（自动回报'

// r35-p3 修复①（2026-12-31 E 线投影实证：线程 subject 被写成唤醒指令首行/来信
// 摘要头）：插件注入文本永不作为线程业务主题。判定=唤醒/回报/护栏指令模板、
// 来信摘要头（【来自 ）、协议标记前缀。写侧（直发闸）据此拒收；读侧（queueList
// /threadIndex 等）据此兜底显示联系人名——**读时兜底不写盘**（存量污染行不改写，
// 历史不改写裁定）。
const WAKE_DIRECT_RE = /^上面是 .{1,80} 发来的消息，请处理后决定是否回信。/
function pollutedThreadSubject(raw) {
  const t = String(raw ?? '').trim()
  if (!t) return null
  if (WAKE_DIRECT_RE.test(t)) return t
  if (t.startsWith('上面是你此前交办任务的回复结果')) return t
  if (t.startsWith('（循环护栏触发）')) return t
  if (t.startsWith('【来自 ')) return t
  if (t.startsWith(A2A_REPORT_MARK)) return t
  if (t.startsWith(A2A_INJECT_MARK)) return t
  return null
}

// r35-p4 W3（走查实证：内部码上屏）：失败原因→人话映射（queueList lastEvent /
// 工具回执共用）。未知码统一「已暂停」——原码只进结构化字段（lastReason / 日志），
// 不进任何显示文本。覆盖 direct-send-failures 与 dispatch 拒发 reason 全集。
const FAIL_REASON_LABEL = {
  force_none: '无需回复',
  user_relay_guard: '用户刚亲手发过，已直接送达',
  no_route: '等待对方上线',
  peer_unreachable: '对方不可达',
  no_peer: '对方绑定缺失',
  unknown_target: '联系人不存在',
  ambiguous_target: '联系人名有歧义',
  untrusted_target: '对方未授权',
  terminal_thread: '该对话已收口',
  thread_unbound: '未归属任何对话',
  thread_target_mismatch: '收件人与对话不一致',
  duplicate_reply: '重复内容已抑制',
  empty_body: '内容为空',
  loop_guard_pause: '循环护栏暂停中',
  no_a2a_block: '未生成回复',
}

// ── §12.11 启动日志实例身份（2026-12-31 主会话开工令）────────────────────────
// profile=本进程显式选定的 profile。宿主 bin.js:105 `--profile <name>`（解析
// process.argv），desktop 为 Electron 专属缺省（bin.js:36 "profile desktop is
// managed exclusively by the Electron application"）；bin.js:129 简写=首个非 '-'
// 位置参数（≠plugin）。Electron 场景 argv 可能没有 --profile → 判不出=按
// 'desktop'（主实例，宁可多报不可漏报）。
function pluginArgvProfile() {
  try {
    const a = process.argv
    for (let i = 0; i < a.length; i++) {
      const v = String(a[i] ?? '')
      if (v === '--profile') return String(a[i + 1] ?? '').trim() || null
      if (v.startsWith('--profile=')) return v.slice('--profile='.length).trim() || null
    }
    for (let i = 2; i < a.length; i++) {
      const v = String(a[i] ?? '')
      if (!v || v.startsWith('-') || v === 'plugin') continue
      if (/[\\/]/.test(v) || v.startsWith('.')) continue // 形态像路径的 token（Electron argv[1]=app 目录）不算 profile 名
      return v
    }
  } catch { /* argv unavailable → 判不出 */ }
  return null
}

export class A2AEdgeCollabPlugin {
  /** 进程内数据根认领表（§12.11）：同进程同数据根只允许一个 primary 实例承载
   *  全局副作用（根上下文/定时器/端口）。globalThis 注册表=进程唯一天然隔离——
   *  `--profile pure-a` 独立进程的构造即为其进程 primary，裸双端测试不受影响。 */
  static _claimPrimaryInstance(baseDirKey) {
    try {
      const g = globalThis
      const reg = g[Symbol.for('dsh-edge-collab.primary-roots')] ??= new Set()
      const k = String(baseDirKey ?? '')
      if (reg.has(k)) return false
      reg.add(k)
      return true
    } catch { return true } // 注册表不可用 → 按 primary（宁可多报不可漏报）
  }

  /** 测试专用：清空进程内 primary 认领表——模拟「进程重启」（同进程内第二次
   *  构造语义上属于新进程时用；生产代码绝不调用）。 */
  static _resetPrimaryClaimsForTests() {
    try { globalThis[Symbol.for('dsh-edge-collab.primary-roots')]?.clear?.() } catch { /* noop */ }
  }

  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.name = 'a2a-edge-collab'
    // §12.11 实例身份与进程内认领（2026-12-31 启动噪音批，主会话开工令）：
    // profile=本进程显式选定的 profile（宿主 bin.js:105 --profile；desktop 为
    // Electron 专属缺省，bin.js:36）。同进程同数据根多构造（Desktop 一进程内
    // 多层 patch 各构造一遍——真机 4 boot 同秒实证）只允许一个承载全局副作用：
    // 根上下文全局共享，多挂=同事件处理多遍（闸重复 reject/围栏重复判/探针
    // 重复发）。规则：进程内该数据根首个构造认领 primary（globalThis 注册表，
    // 进程唯一天然隔离——`--profile pure-a` 独立进程的构造即为其进程 primary，
    // 裸双端测试不受影响）；后续构造=secondary，早退：零监听/零定时器/零
    // edge/零 preset，info instance_skipped 恰一条（boot 也不打）。角色判不出
    // 按 primary（pluginArgvProfile 判不出返回 null → 'desktop' 主实例缺省）。
    const __cfg0 = config ?? {}
    const __paths0 = resolvePaths(__cfg0)
    this._instanceProfile = pluginArgvProfile() ?? 'desktop'
    this._instanceRole = A2AEdgeCollabPlugin._claimPrimaryInstance(__paths0.baseDir) ? 'primary' : 'secondary'
    if (this._instanceRole !== 'primary') {
      this._paths = __paths0
      this.cfg = __cfg0
      this._bootAt = Date.now()
      this.log = makeInstanceLogger(__cfg0, __paths0)
      this._instanceSkipped = true
      this._stopping = false
      this.edge = null
      this.workspaceRoot = null
      this.edgeSessionId = null
      this.seenInbox = null
      this._pollBusy = false
      this._inflight = new Map()
      this._presetHealInFlight = new Set()
      this._followAbort = null
      this._turnEventDispose = null
      this._turnEventSid = null
      this._presetGuardDispose = null
      this._wsInfoToolDispose = null
      this._isolationGuardDispose = null
      this._isolationGuardAttempted = true
      this._contactGateDispose = null
      this._contactGateAttempted = true
      this._presetDispose = null
      this._presetRegistrationStarted = true
      this._isolationCheckLogged = new Map()
      this.approvals = createApprovalEngine({ ledgerFile: __paths0.approvalsFile, log: this.log })
      this.log.event('info', 'instance_skipped', {
        profile: this._instanceProfile, instanceRole: 'secondary', ok: true, status: 'skipped',
        dataDir: baseDir(__paths0),
        note: '同进程同数据根已有 primary（globalThis 认领表）——本构造不挂全局监听/定时器/edge/preset（根上下文全局共享，多挂=同事件处理多遍）',
      })
      return
    }
    // r35 可玩版⑤：探针块已删（2026-12-31 inject 显示路线废弃——显示与判定分离
    // 后来信走既有唤醒通道，agents/sessions 探测无消费方，路线作废）。
    const cfg = config ?? {}
    if (!cfg.selfName) {
      throw new Error('@local/dsh-edge-collab: config requires selfName')
    }
    this.cfg = cfg
    // P3 双实例支撑（验收 a）：数据根可覆盖（patch 注入 dataDir 绝对路径）。
    // 路径状态挂实例（this._paths）——同进程多实例各自隔离，不再用模块级覆盖。
    this._paths = resolvePaths(cfg)
    this._bootAt = Date.now()
    if (this._paths.dataDirOverride) {
      mkdirSync(this._paths.dataDirOverride, { recursive: true })
      console.warn('[a2a-edge-collab] dataDir override active: ' + this._paths.dataDirOverride)
    }
    // 分级日志（2026-12-29 日志系统单）：实例级 logger，生命周期/决策点结构化
    // 事件走 this.log.event(...)；服务类经 this 引用（this.host.log）取用。
    // §12.11：包装层自动附实例身份（profile/instanceRole）——每条日志可分清
    // 是哪个实例发的（logger.mjs 不动，包装在插件侧；其余方法 getFileStatus/
    // getLevel 等经 Proxy 原样透传）。primary 恒打身份。
    const __ident = { profile: this._instanceProfile, instanceRole: this._instanceRole }
    // 运行态诊断快照（0.2.12）：最近关键事件环形缓冲 + 启动自愈结果，经
    // AgentCard.diagnostics 暴露（仅运营态字段，无正文/主题/密钥），用于
    // 免登录取证对端链路卡点（入站→闸→nudge→模型→出站）。
    this._edgeDiag = { bootAt: new Date().toISOString(), startedAtMs: Date.now(), bootRepair: null, events: [] }
    const __self = this
    const __innerLog = makeInstanceLogger(cfg, this._paths)
    this.log = new Proxy(__innerLog, {
      get(t, prop) {
        if (prop === 'event') {
          return (level, code, fields = {}) => {
            try { __self._noteEdgeDiag(level, code, fields) } catch { /* diag never breaks logging */ }
            return t.event(level, code, { profile: __ident.profile, instanceRole: __ident.instanceRole, ...fields })
          }
        }
        const v = t[prop]
        return typeof v === 'function' ? v.bind(t) : v
      },
    })
    // 运行时 preset 自适应注册（2026-12-30 方案 A）：构造期发起能力探测 +
    // 注册（新宿主 register / 旧宿主文件式），结果存 this._presetReady；
    // 所有引用 EDGE_PRESET_ID 的路径（ensureEdgeSession / ensureThreadSession /
    // _selfHealEdgePreset）在动作前 await 它。stop() 释放 register disposer。
    this._presetInfo = { mode: 'none', ok: false, status: 'pending' }
    this._presetDispose = null
    this._presetRegistrationStarted = false
    this._initPresetRegistration()
    // D4：同机多实例必须 per-instance storage root 隔离（storage-json.root /
    // session-persistence-jsonl.root）；插件只读告警、不整文件回写。启动自检
    // 缺隔离/共享默认 registry 时打 warn workspace_isolation_missing（不阻塞）。
    // 纯账本模式（edgeServices:false，单测/隔离部署）不占端口也不参与多实例
    // 发现，跳过自检以免污染精确日志断言；生产启动（默认 edgeServices）恒检。
    // 调用点必须在 workspaceRoot 赋值之后（P1：早调用会让自检拿 undefined 判成
    // 自身 row 冲突，且 default debug 事件永不打出）。
    // 审批引擎实例（账本跟随数据根；P1/P2 行为零变化）
    this.approvals = createApprovalEngine({ ledgerFile: this._paths.approvalsFile, log: this.log })
    // 设备身份（Rev.2.5l §2.6 #2）：首次启用生成并钉存 a2a-state.json。
    ensureState(this._paths)
    this.log.event('info', 'boot', {
      deviceId: ensureState(this._paths).selfDeviceId,
      actor: this.effectiveSelfName(),
      note: 'plugin constructed',
      pluginVer: PLUGIN_VERSION,
      selfDeviceId: ensureState(this._paths).selfDeviceId,
      displayName: this.effectiveSelfName(),
      dataDir: baseDir(this._paths),
      profile: this._instanceProfile,
      instanceRole: this._instanceRole,
      logLevel: this.log.getLevel?.() ?? String(cfg.logLevel ?? 'info'),
    })
    // 启动自愈迁移（0.2.11）：0.2.7/0.2.8 曾往 Next v4 会话日志追加 letter_out/
    // letter_in 未知事件，宿主恢复判 corrupt（failed to observe session）。primary
    // 真实宿主构造期一次性清理 ~/.dsh/sessions 下被污染会话；失败只 warn 不阻断启动。
    this._repairLegacyLetterEvents()
    // 对外工作区 bootstrap（Q5 结案 2026-12-28：缺省 <dataDir>/a2a-workspace，
    // cfg.workspaceRoot 可覆盖；幂等 ensure 随插件启用创建——选型 6/Rev.2.5n
    // 「账本/履历/工作区同属 对外协作实体」）。
    this.workspaceRoot = (cfg.workspaceRoot && typeof cfg.workspaceRoot === 'string')
      ? cfg.workspaceRoot
      : join(baseDir(this._paths), 'a2a-workspace')
    // P1：自检在 workspaceRoot 赋值后、账本 edgeWorkspace 覆盖前运行（后者保留
    // 上一次运行的 workspaceRoot，供「旧 dataDir 遗留 row 属本实例」判定）。
    if (cfg.edgeServices !== false) this._logWorkspaceIsolationSelfCheck()
    try {
      mkdirSync(this.workspaceRoot, { recursive: true })
      const st = readStateSafe(this._paths)
      if (st.edgeWorkspace !== this.workspaceRoot) writeStateSafe({ ...st, edgeWorkspace: this.workspaceRoot }, this._paths)
      console.warn('[a2a-edge-collab] edge workspace ensured: ' + this.workspaceRoot)
      this.log.event('info', 'edge_workspace_ensure', {
        ok: true, status: 'ensured', note: 'edge workspace ensured: ' + this.workspaceRoot, workspaceRoot: this.workspaceRoot,
      })
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)
      console.warn('[a2a-edge-collab] workspace ensure failed:', reason)
      this.log.event('warn', 'edge_workspace_ensure', { ok: false, status: 'failed', reason, note: 'workspace ensure failed: ' + reason })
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
    // 审计 #1：本侧回合在途登记（threadKey → {sessionId, at, deadline}）。nudge
    // 发出即登记，dispatch/补拍完成或超时清除；quietCloseCheck 前必须查它 +
    // 线程绑定会话 running，在途一律不得静默收口。
    this._inflight = new Map()
    this._gateSummaryLast = new Map() // envelopeId → `${action}|${approvalId}`（gate_summary 状态变化降噪）
    // r35 可玩版①：turn→thread 归属表（取代旧「最近一次 nudge/回报」双单槽——
    // 多任务并发同会话时单槽按 sessionId 匹配必串线；表按 requestId 精确归属）。
    // requestId → { threadId, sessionId, requestId, at, kind: 'nudge'|'report' }。
    // nudge（来信唤醒回合）与 report（置顶回报回合）统一入表；消费即删，a2a_send/
    // turn 收口按 rpcId 查表【主】→ 会话唯一非终态线程行【兜底】→ 否则拒发。
    this._turnTaskByRequest = new Map()
    // #7 日志状态变化去重 + 过期审批已通知标记
    this._holdLogSig = null
    this._annDeferState = new Map() // annName → last logged count
    this._expiredApprovalNotified = new Set()
    // R7#3：本实例已为哪些线程投递过 reply_received / pinned_report（收口无回报告警判据）
    this._reportedThreads = new Set()
    // R4/D1/D2：a2a_send 工具本回合出站标记（sessionId → {at, envelopeId, threadId,
    // rpcId, turnKey}）——回合结束采集时若已有工具出站，则不再误报 a2a_block_missing；
    // 重复 block/dispatch 也据此抑制。R6#1：绑定本轮 turnKey，保留到新回合明确开始。
    this._toolSends = new Map()
    // R6#1/#4：回合身份与事件驱动回合结束（置顶快回合 ~1s 也能落 turn_end/turn_dispatch）。
    this._turnHandled = new Map() // `${sid}|${turnKey}` → ts（tick/补拍/事件驱动三路去重）
    this._turnWatch = null // { sid, ctrl, aborted }
    this._turnWatchRetry = null
    this._turnEventSid = null // ctx.on('session/event') 订阅态（宿主 ctx 支持时优先，避免 follow 冷会话 promote）
    this._turnEventDispose = null
    // Preset self-heal（2026-12-30 裸装阻塞修复）：宿主 web UI 打开工作区时
    // 会对唯一 blank 会话按默认 preset 触发 reuseLive→presets.select（把置顶
    // edge 会话降级成 standard）。插件监听 agent-preset/selected 并自愈选回；
    // _presetHealInFlight 防事件重入（自愈自身也会 append 事件）。
    this._presetGuardDispose = null
    this._presetHealInFlight = new Map()
    // r27 隔离围栏（2026-12-30 用户裁定「只能在专属对外工作区工作，不允许弹批准」）：
    // tools/pre-execute 会话级守卫（P0-1 升格链关闭 + P1-1 读围栏 + P1-2 写收窄）。
    this._isolationGuardDispose = null
    this._isolationGuardAttempted = false
    // 围栏正面可观测节流（2026-12-31）：isolation_guard_check 每 session+decision
    // 60s 一条（同闸节流口径）——「围栏真的在检查」的正面证据位。
    this._isolationCheckLogged = new Map()
    // §12.7 联系窗直达闸（2026-12-31）：agent/pre-step 否决面（详见 startContactWindowGate）。
    this._contactGateDispose = null
    this._contactGateAttempted = false
    // stop 后 in-flight 自愈/ensure 的 await 返回点检查此标志，放弃写回/重钉。
    this._stopping = false
    // R6#2：入站 intake 即时唤醒 + 忙时挂起重拍（终态标注秒级收敛）。
    this._pollWakePending = false
    this._inboxWakeTimer = null
    this._inboxWatchNames = null
    // R4/D2：幻觉纠正提示节流（sessionId → ts），防同回合多路补拍重复注入。
    this._guardSentAt = new Map()
    // R4/D2/#11：按 session 的纠正次数/上一 requestId（防循环，跨回合）。
    this._guardState = new Map()
    // #14：closedApprovalEnvelopeIds 的 mtime/size 缓存（实例级）。
    this._closedApprovalCache = null
    // R4/D1：preset 运行时上下文注入打点节流（`sessionId|version` → ts）。
    this._presetInjected = new Map()
    // r35 呈现修复②：插件 prompt 时序登记（sessionId → 最后 prompt 时刻）——闸
    // 放行判据（来信 nudge/结果回报的回合放行进模型），取代可见前缀文本判别。
    this._pluginPromptAt = new Map()
    // r35-p2 修复①（2026-12-31 真机 11:14）：插件注入消息 id 名册——令牌是会话级
    // 一次性，多封来信多次唤醒+用户输入交错时必然漏配（唤醒文本被当用户输入直发）。
    // 闸改按消息身份放行：id 在册或消息自带非 user 来源即插件消息。
    this._pluginMsgIds = new Set()
    // echo 消息 id 名册（与 _pluginMsgIds 分离）：用户直发原话经 agent.inject
    // 回注的消息，NEXT 宿主会自起回合 claim 它；该回合必须零模型回合消费，
    // 不得走 _isPluginMsg 放行进模型（否则模型看到用户原话自问自答）。
    this._echoMsgIds = new Set()
    // r35-p2 修复②：用户直发登记（peerDeviceId → 最近原话+时刻）——模型被唤醒后
    // a2a_send 若把用户刚说过的话再发对端=代发（真机 11:14:40 实锤），闸下拒发。
    this._userDirectBodies = new Map()
    this._sessionsSvc = null // sessions 服务句柄（闸回写用户原文的 append 面）
    this._echoRoundBySid = new Map() // sid → echo 回合 requestId（该回合出站抑制，一次性）
    this._fenceScanWatermark = new Map()
    this._archivedApprovalEnvIds = new Set()

    // Rev.2.5l: the seven a2a tools belong to the legacy on-prem scenario and stay in the
    // legacy package. The edge package owns the mailbox channel + approval gate + UI RPC
    // surface. systemPrompt 注入同理（spec 选型 4 重写注记）。
    // 工作区新语义（2026-12-30 用户裁定）后唯一例外：全局只读信息工具
    // a2a_edge_workspace_info（内部会话知晓对外工作区位置/作用/用法，谨慎使用；
    // 零 shell/网络/写面，语义真源 lib/workspace-info.mjs）。preset-bridge 的
    // 协作工具注册（a2a_send / a2a_contacts_list）不变。
    this._wsInfoToolDispose = null
    this._initWorkspaceInfoTool()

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
      this.log.event('error', 'contacts_service_unavailable', { reason: String(err instanceof Error ? err.message : err).slice(0, 160), ok: false })
    }
    // auto-reply trigger: the product's own sessionController admits a queued
    // prompt into the 对外专属会话 when new UNREAD mail lands (Rev.2.5n：全部
    // 自动流路由进这一个会话)。Product API — no dsh source change. Absent
    // service = honest degradation (the session is ensured on injection).
    // r35 呈现修复①：闸 reject 前回写用户原文的 append 面（宿主原生 user/message
    // 类型，重开安全）。挂 ctx.root（同闸/围栏——插件 ctx 带作用域标记，其句柄
    // 无 agent.session.append；B 线实测）。服务缺席=诚实降级。
    try {
      const rootInjectCtx = rootCtxOf(ctx) ?? ctx
      if (typeof rootInjectCtx?.inject === 'function') {
        rootInjectCtx.inject(['agents', 'sessions'], (scope) => {
          try { this._sessionsSvc = scope?.sessions ?? scope ?? null } catch { this._sessionsSvc = null }
        })
      }
    } catch { this._sessionsSvc = null }
    ctx.inject(['sessionController'], (scope) => {
      this.sessionController = scope.sessionController
      console.warn('[a2a-edge-collab] auto-reply: sessionController INJECTED')
      this.ensureEdgeSession().catch((e) => {
        const reason = String(e?.message ?? e).slice(0, 120)
        console.warn('[a2a-edge-collab] edge session ensure failed on injection:', reason)
        this.log.event('error', 'edge_session_ensure_failed', { reason, ok: false, status: 'injection_failed', note: 'edge session ensure failed on injection: ' + reason })
      })
    })
    // Prefer host public preset APIs for self-heal (agentPresets.select on a live
    // Agent); absent → lazy ctx.get fallback / sessionController named-reuse path.
    try {
      ctx.inject(['agentPresets', 'agents'], (scope) => {
        this.agentPresets = scope.agentPresets
        this.agents = scope.agents
        console.warn('[a2a-edge-collab] preset self-heal: agentPresets+agents INJECTED')
      })
    } catch { /* older host or test ctx → lazy resolve/fallback */ }
    // r30（2026-12-30 真机根因修复，零手动配置）：默认 preset 因宿主组合缺服务
    // （Desktop @local/dsh-aios-sandbox 不可解析 → sandbox 缺位 → shell/ptcRuntime/
    // workflowEngine 连锁 pending）校验失败 → 原生「新建会话」全路径 agent-preset/
    // invalid。修法=服务端自愈：默认 broken 时把注册表 volatile selectedDefault
    // 指向一个当前验证有效的非默认非对外 preset。volatile=仅内存，不落盘不改
    // settings.yaml；宿主重启或组合修复后自动回到原生 default。这是全入口收口
    // （客户端 UI 守卫只是纵深防御）。settings 缺席/更新被拒=诚实降级（客户端
    // 兜底仍在），失败写结构化日志。
    try {
      ctx.inject(['agentPresets', 'settings'], (scope) => {
        const presets = scope.agentPresets
        const settings = scope.settings
        console.warn('[a2a-edge-collab] preset default heal: agentPresets+settings INJECTED')
        if (!presets || typeof presets.list !== 'function' || !settings || typeof settings.update !== 'function') return
        const heal = async () => {
          let rows = []
          let defaultId = ''
          try { rows = await presets.list() } catch { return }
          try { defaultId = String(presets.defaultId ?? '') } catch { return }
          const defRow = rows.find((r) => String(r?.id ?? '') === defaultId) ?? null
          return { rows, defaultId, broken: defRow?.broken ?? null, defined: defRow !== null }
        }
        // 注册表定义由其它插件 activate 期注册——inject 拍点常早于定义就绪：
        // 轮询至 default 定义可见（或 30s 上限=如实放弃，客户端守卫兜底）。
        let tries = 0
        const run = async () => {
          tries++
          let verdict
          try { verdict = await heal() } catch { return }
          if (!verdict) return
          if (!verdict.defined && tries < 15) { setTimeout(run, 2000); return }
          const { rows, defaultId, broken } = verdict
          if (!broken) return // 默认健康（或上限后仍无定义=无从判定）：零干预
          const candidate = rows.find((r) => {
            const id = String(r?.id ?? '')
            return id && id !== defaultId && id !== EDGE_PRESET_ID && !r.broken
          }) ?? null
          if (!candidate) {
            this.log.event('warn', 'preset_default_heal_unavailable', { defaultId, ok: false, note: 'default preset broken and no valid fallback preset registered' })
            return
          }
          try {
            await settings.update('agent-preset-registry', { selectedDefault: candidate.id })
            console.warn(`[a2a-edge-collab] preset default heal: default '${defaultId}' invalid in this composition — volatile selectedDefault -> '${candidate.id}' (in-memory only, resets on restart)`)
            this.log.event('warn', 'preset_default_healed', { defaultId, to: String(candidate.id), ok: true, reason: String(broken).slice(0, 200), note: 'default preset invalid — volatile selectedDefault pointed at a valid preset; resets on restart' })
          } catch (e) {
            const reason = String(e?.message ?? e).slice(0, 160)
            console.warn('[a2a-edge-collab] preset default heal failed (client-side guard remains):', reason)
            this.log.event('warn', 'preset_default_heal_failed', { defaultId, to: String(candidate.id), ok: false, reason, note: 'settings.update rejected — client-side presetFallback guard remains as defense' })
          }
        }
        run().catch(() => { /* honest: logged inside */ })
      })
    } catch { /* settings absent (older host/test ctx) → client-side guard only */ }
    this.startPresetGuardWatch()
    this.startIsolationGuardWatch()
    this.startContactWindowGate()
    this.autoReplyTimer = setInterval(() => {
      this.pollInboxNudge().catch((e) => {
        const reason = String(e).slice(0, 120)
        console.warn('[a2a-edge-collab] poll tick crashed:', reason)
        this.log.event('error', 'poll_tick_failed', { reason, ok: false, status: 'crashed', note: 'poll tick crashed: ' + reason })
      })
    }, 20_000)
    this.autoReplyTimer.unref?.()
    // P0-1/B6：生命周期轮询自适应节拍——有 open 线程时短拍（≤half quietCloseMs，
    // 上限 1s、下限 250ms）保证 quiet_close 在 quietCloseMs+~1-2s 内收口；无 open
    // 线程时回退 20s 空闲拍（与收件箱同频）。线程新建/活跃时 _kickLifecyclePoll
    // 立即换短拍，不等空闲拍到期。
    this._lifecycleTimer = null
    this._lifecycleTimerDelay = null
    this._lifecyclePolling = false
    this._scheduleLifecycleTick()
    // 跨实例 registry 文件写竞态守护（2026-12-29 composer 解锁单）：两实例同秒 boot
    // 时 attachSession 各自 read-modify-write workspace.json，后写者以陈旧读覆盖
    // 先写者（实证：A/B 同秒 attach，最终 row 只剩 A pin、B pin 丢失=composer 又锁）。
    // 守护每 30s 对本实例活会话（置顶+线程绑定）重跑 attachSession——attach 内部
    // append-if-missing、晚到写可读到早写 → 文件收敛含双方 pin。只增不删。
    this._rowGuardTimer = setInterval(() => {
      this.guardRowMembership().catch((e) => {
        const reason = String(e).slice(0, 120)
        console.warn('[a2a-edge-collab] row guard crashed:', reason)
        this.log.event('error', 'row_guard_failed', { reason, ok: false, status: 'crashed', note: 'row guard crashed: ' + reason })
      })
    }, 30_000)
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
        dataDir: this._paths.baseDir,
        p3: {
          announceGroup: cfg.announceGroup,
          announcePort: cfg.announcePort,
          multicastTTL: cfg.multicastTTL,
          announceIntervalMs: cfg.announceIntervalMs,
          peerTtlMs: cfg.peerTtlMs,
          bindInterface: cfg.bindInterface, // r19：显式网卡覆盖（'auto'=排除 TUN/虚拟后自动选卡）
          pairPort: cfg.pairPort,
          protoVer: cfg.protoVer,
          maxFileBytes: cfg.maxFileBytes,
          agentCardPath: cfg.agentCardPath,
          flushIntervalMs: cfg.flushIntervalMs,
          outboxTtlMs: resolveOutboxTtlMs(cfg),
          outboxMaxCount: cfg.outboxMaxCount,
          agentDescription: cfg.agentDescription,
          skills: cfg.skills,
          provider: cfg.provider,
          exceptionFlags: cfg.gateExceptionFlags,
          diagnostics: () => this._edgeDiagnosticsSnapshot(),
        },
      }, {
        home: userHome,
        log: this._edgeNoiseGateLog(),
        selfDeviceId: () => ensureState(this._paths).selfDeviceId,
        // announce 署名（阶段 A 收尾，单端口多身份）：严格模式下取在线主身份名；
        // announceGate=false → edge-services 静默该轮 announce（displayName/pairPort 清零）。
        displayName: () => this._announceDisplayName(),
        announceGate: () => this._announceGate(),
        seedContact: (id, dn) => seedContact(id, dn, this._paths),
        contactsBook: () => readContactsSafe(this._paths),
        readEnvelope,
        envelopeDirs: () => [inboxDir(this._paths), processedDir(this._paths), sentDir(this._paths), outboxDir(this._paths)],
        writeInboundEnvelope: (env) => {
          // 入站 profile 门禁（runtime-coexistence §2.2）：撤销/下线/环境不匹配 → 不消费。
          const gate = this._inboundProfileGateDecision(env)
          if (gate && gate.allow === false) {
            try {
              this.log?.event?.('warn', 'inbound_dropped_profile_gate', {
                ok: false, status: 'dropped', profileId: gate.profileId, reason: gate.reason,
                from: String(env?.fromDeviceId ?? '').slice(-6),
                note: `inbound envelope dropped: profile '${gate.profileId}' not serving (${gate.reason})`,
              })
            } catch { /* logging never blocks */ }
            throw new Error(`inbound profile rejected: ${gate.reason}`)
          }
          writeEnvelope(inboxDir(this._paths), `${String(env.fromDeviceId).slice(-6)}-${env.id}.json`, env)
        },
        onInboundActivity: (deviceId, env) => {
          try { seedContact(deviceId, env?.from ?? null, this._paths) } catch { /* best-effort */ }
          // 每 profile 独立联系人簿：信封带 profileId 时同步写入该身份的 contacts.json。
          try {
            const pid = this._inboundLocalProfile(env).profileId
            if (pid && this._agentModules?.identityPairing) {
              this._agentModules.identityPairing.setContact(String(pid), String(deviceId), {
                displayName: env?.from ?? null, lastEnvelopeAt: env?.ts ?? null,
              })
            }
          } catch { /* best-effort */ }
          // R7#2：任意合法入站信封（普通回信/请求/终态标注）即时唤醒 inbox poller，
          // 回信处理延迟从 20s 节拍降到 ms 级；终态标注保留专用 wake reason 日志口径。
          try {
            const isAnn = Boolean(env && parseTerminalAnnotation(env))
            this._scheduleInboxWake(isAnn ? 'terminal_annotation_intake' : 'inbound_intake')
          } catch { /* wake is best-effort */ }
        },
        listOutbox: () => listBox(outboxDir(this._paths)).map((n) => ({ name: n, envelope: readEnvelope(outboxDir(this._paths), n) })).filter((e) => e.envelope && typeof e.envelope.id === 'string'),
        removeOutbox: (name) => {
          try { unlinkSync(join(outboxDir(this._paths), String(name))); return true } catch { return false }
        },
        onDelivered: (env, name) => this.markOutboundDelivered(env, name),
        lastActivityOf: (deviceId) => {
          const c = readContactsSafe(this._paths)[String(deviceId)]
          return (c && typeof c.updatedAt === 'string') ? c.updatedAt : null
        },
        deliveredMarks: () => this.readDeliveredMarks(),
        createPairingCard: (payload) => {
          const r = this.approvals.createPairingCard({ ...(payload && typeof payload === 'object' ? payload : {}), profileId: payload?.profileId ?? DEFAULT_PROFILE_ID })
          if (r.ok === false) {
            console.warn('[a2a-edge-collab] pairing card rejected by engine: ' + r.reason)
            this.log.event('warn', 'pair_card_create_failed', {
              requestId: String(payload?.requestId ?? ''), deviceId: String(payload?.deviceId ?? ''),
              reason: String(r.reason ?? 'rejected'), ok: false,
              note: 'pairing card rejected by engine: ' + r.reason,
            })
          }
          return r
        },
        // P0-2：启动恢复时清理无 pending 请求对应的陈旧配对卡（防待办永挂死卡）；
        // 审计 #12：已裁决请求（decidedMap）若卡仍 pending → 按账本补迁移。
        cleanupPairingCards: (liveRequestIds, decidedMap = null) => {
          const n = this.approvals.expireOrphanPairingCards?.(liveRequestIds, decidedMap) ?? 0
          if (n > 0) console.warn(`[a2a-edge-collab] reconciled/expired ${n} stale pairing card(s) on startup`)
          return n
        },
      })
      // 信号面接 P3（peerSignal/在线状态/投递状态真值——H1/H2/H4 转真）
      setP3SignalProvider(() => this.edge)
      this.edge.start().catch((err) => {
        const reason = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)
        console.warn('[a2a-edge-collab] edge services start failed:', reason)
        this.log.event('error', 'edges_start_failed', { reason, ok: false, note: 'edge services start failed: ' + reason })
      })
    } catch (err) {
      this.edge = null
      const reason = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)
      console.warn('[a2a-edge-collab] edge services unavailable (single-device mode continues):', reason)
      this.log.event('error', 'edges_start_failed', { reason, ok: false, note: 'edge services unavailable: ' + reason })
    }
    // Windows 防火墙入站自动配置（2026-12-30）：edge services 启动后异步触发一次
    // （不阻塞 boot；只一次每实例；stop 不等待提权进程，也不留定时器）。日志事件
    // firewall_rule_present/added/missing/skipped/unsupported（见 firewall.mjs）。
    this._initFirewallAutoConfig()
    // R4/D1/D2：preset 作用域桥插件（lib/preset-bridge.mjs）通过进程内槽取宿主方法
    // （联系人摘要 / a2a_send / a2a_contacts_list）。必须在所有字段就绪后注册。
    setPresetHostBridge(this)
    console.warn('[a2a-edge-collab] auto-reply poller armed (edgeSessionId=' + String(this.edgeSessionId ?? ensureState(this._paths).edgeSessionId ?? '').slice(0, 24) + ')')
  }

  /**
   * 工作区新语义 B（2026-12-30 用户裁定）：全局只读信息工具
   * a2a_edge_workspace_info —— 内部智能体（用户普通会话）借此知晓对外工作区的
   * 位置、作用、用法与守则；可选 list 只读列顶层条目（深度 1、硬上限、零写入）。
   * 语义真源 = lib/workspace-info.mjs（工具描述/输出共用同一份文案）。
   * 作用域：宿主全局 dsh-tools 注册（非 preset 作用域）——所有会话可见；
   * preset-bridge 的 edge-collab-agent 协作工具不受影响；对端外部智能体执行面
   * 不变（isolation.md 口径：本工具是内部会话的读路径，不给外部提权）。
   * 宿主 tools 服务晚就绪 → ctx.inject 动态注入（declare-in-apply）；
   * 注入失败/服务缺席 = 如实 warn，工具缺席（不假装可用）。stop() 释放 disposer。
   */
  _initWorkspaceInfoTool() {
    this._wsInfoToolDispose = null
    try {
      this.ctx.inject(['tools'], (scope) => {
        const tools = scope?.tools
        if (!tools || typeof tools.register !== 'function') {
          console.warn('[a2a-edge-collab] workspace info tool unavailable: host tools service missing')
          this.log?.event?.('warn', 'workspace_info_tool', { ok: false, status: 'no_service', note: 'host tools service missing — a2a_edge_workspace_info not registered' })
          return
        }
        try {
          const dispose = this._armWorkspaceInfoTool(tools)
          console.warn('[a2a-edge-collab] workspace info tool registered: ' + WORKSPACE_INFO_TOOL_NAME)
          this.log?.event?.('info', 'workspace_info_tool', { ok: true, status: 'registered', tool: WORKSPACE_INFO_TOOL_NAME, note: 'global read-only workspace info tool registered' })
          if (typeof dispose === 'function') this._wsInfoToolDispose = dispose
        } catch (err) {
          const reason = String(err?.message ?? err).slice(0, 160)
          console.warn('[a2a-edge-collab] workspace info tool register failed:', reason)
          this.log?.event?.('warn', 'workspace_info_tool', { ok: false, status: 'register_failed', reason, note: 'workspace info tool register failed: ' + reason })
        }
      })
    } catch (err) {
      const reason = String(err?.message ?? err).slice(0, 160)
      console.warn('[a2a-edge-collab] workspace info tool inject failed:', reason)
      this.log?.event?.('warn', 'workspace_info_tool', { ok: false, status: 'inject_failed', reason, note: 'workspace info tool inject failed: ' + reason })
    }
  }

  /** 组装并注册 a2a_edge_workspace_info（测试缝：直接传 tools 服务桩）。
   *  @returns 宿主 register 返回的 disposer（原样交给 stop()）。 */
  _armWorkspaceInfoTool(tools) {
    const plugin = this
    return tools.register(defineTool({
      name: WORKSPACE_INFO_TOOL_NAME,
      description: [
        '查看「对外工作区」（a2a workspace）的位置、用途与使用守则。谨慎使用：这是本机与已配对外部智能体协作的专用交换区，只服务对外协作。',
        '返回对外工作区绝对路径、用途说明与使用守则；list:true 时只读列出目录顶层条目（深度 1，数量有上限）。',
        '协作在途产物勿删改；需要把文件交给外部智能体时放进该目录并在协作会话里说明；普通任务请用默认工作区，不要把它当日常目录。',
      ].join(' '),
      parameters: {
        list: { type: 'boolean', description: 'true = 附带只读目录顶层条目列表（默认 false，只返回路径与守则）。' },
        limit: { type: 'number', description: 'list 条目上限（默认 100，最大 200）。' },
      },
      output: {
        schema: WORKSPACE_INFO_OUTPUT,
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        try {
          plugin.log?.event?.('debug', 'workspace_info_query', {
            tool: WORKSPACE_INFO_TOOL_NAME,
            sessionId: exec?.agent?.session?.id ? String(exec.agent.session.id) : null,
            list: args?.list === true,
            note: 'a2a_edge_workspace_info queried',
          })
        } catch { /* logging never blocks the tool */ }
        // 路径口径与插件构造期同源：workspaceRoot 快照按 home-paths 归一（~ 展开/
        // 绝对化/去尾斜杠；$DSH_HOME 优先链在 resolvePaths 内已生效）。
        const root = resolveUserPath(plugin.workspaceRoot)
        return buildWorkspaceInfo({ root, list: args?.list === true, limit: args?.limit, displayName: plugin.effectiveSelfName() })
      },
    }))
  }

  /** Windows 防火墙入站自动配置（2026-12-30）：edge services 启动后触发一次。
   *  开关见 resolveFirewallDecision：edgeServices!==false、firewallAutoConfig!==false、
   *  env DSH_EDGE_FIREWALL_AUTO!=='0'；node --test 默认跳过（显式 true 可强制）。
   *  异步 fire-and-forget，永不抛错；测试可注入 cfg._firewallService / cfg._firewallRunner。 */
  _initFirewallAutoConfig() {
    if (this._firewallStarted) return
    this._firewallStarted = true
    try {
      const cfg = this.cfg ?? {}
      const decision = resolveFirewallDecision(cfg, process.env)
      if (!decision.enabled) {
        if (decision.reason === 'config_disabled' || decision.reason === 'env_disabled') {
          try {
            this.log.event('debug', 'firewall_rule_skipped', {
              ok: true, status: 'skipped', reason: decision.reason,
              platform: cfg._firewallPlatform ?? process.platform,
              program: cfg._firewallExecPath ?? process.execPath,
              note: 'firewall auto config skipped: ' + decision.reason,
            })
          } catch { /* logging never blocks */ }
        }
        return
      }
      let svc = null
      if (cfg._firewallService && typeof cfg._firewallService.ensure === 'function') {
        svc = cfg._firewallService
      } else {
        svc = createFirewallService({
          platform: cfg._firewallPlatform ?? process.platform,
          runner: typeof cfg._firewallRunner === 'function' ? cfg._firewallRunner : undefined,
          execPath: cfg._firewallExecPath ?? process.execPath,
          log: this.log,
        })
      }
      this._firewall = svc
      this._firewallPromise = Promise.resolve()
        .then(() => svc.ensure())
        .catch((err) => {
          const reason = String(err?.message ?? err).slice(0, 200)
          console.warn('[a2a-edge-collab] firewall auto config failed:', reason)
          try {
            this.log.event('warn', 'firewall_rule_missing', {
              ok: false, status: 'missing', reason: 'exception',
              needsAdmin: false, program: cfg._firewallExecPath ?? process.execPath,
              error: reason, note: 'firewall auto config exception: ' + reason,
            })
          } catch { /* logging never blocks */ }
          return { status: 'missing', reason: 'exception', error: reason }
        })
    } catch (err) {
      const reason = String(err?.message ?? err).slice(0, 200)
      console.warn('[a2a-edge-collab] firewall auto config setup failed:', reason)
      try {
        this.log.event('warn', 'firewall_rule_missing', {
          ok: false, status: 'missing', reason: 'setup_failed', needsAdmin: false,
          program: this.cfg?._firewallExecPath ?? process.execPath, error: reason,
          note: 'firewall auto config setup failed: ' + reason,
        })
      } catch { /* logging never blocks */ }
    }
  }

  /** D4：启动自检——同机多实例必须 per-instance storage root 隔离。
   *  只做只读探测 + 结构化日志，不做任何文件回写，不阻塞单实例正常使用。
   *  2026-12-30 降噪：默认布局（未配 dataDir/storageDir）本身不是违例——单实例
   *  `~/.dsh` 与独立 `$DSH_HOME` 天然按根隔离；仅当确有共享 root 冲突强证据
   *  （共享默认 registry 中出现别的实例的对外工作区 row）才 warn，否则 debug。 */
  _logWorkspaceIsolationSelfCheck() {
    try {
      const P = this._paths
      const storageDir = P.storageDir
      const sharedFile = join(P.harnessRoot, 'storages', 'workspace.json')
      const isolatedFile = storageDir ? join(storageDir, 'workspace.json') : sharedFile
      // 防御：手工调用场景也始终拿到本实例 workspaceRoot（与构造路径同口径）。
      const wsRoot = (typeof this.workspaceRoot === 'string' && this.workspaceRoot)
        ? this.workspaceRoot
        : (this.cfg?.workspaceRoot && typeof this.cfg.workspaceRoot === 'string'
          ? this.cfg.workspaceRoot
          : join(baseDir(P), 'a2a-workspace'))
      let legacyOwn = null
      try {
        const st = readStateSafe(P)
        if (typeof st.edgeWorkspace === 'string' && st.edgeWorkspace) legacyOwn = st.edgeWorkspace
      } catch { /* ledger unreadable → no legacy own root */ }
      let reason = null
      if (!storageDir) {
        const ownPaths = [join(P.harnessRoot, 'a2a-workspace'), ...(legacyOwn ? [legacyOwn] : [])]
        if (sharedWorkspaceHasPeerEdge(sharedFile, wsRoot, ownPaths)) {
          reason = 'shared_default_root_conflict'
        } else {
          // Default layout with no conflict evidence: single-instance / DSH_HOME-
          // isolated default is healthy — observability at debug, no warn noise.
          try {
            this.log?.event?.('debug', 'workspace_isolation_default', {
              ok: true, status: 'default_layout',
              storageDir: null, registry: sharedFile, dataDir: P.baseDir,
              dshHomeIsolated: Boolean(P.dshHomeIsolated),
              workspaceRoot: wsRoot,
              note: 'default storage layout (single-instance / DSH_HOME-isolated; no shared-root conflict evidence)',
            })
          } catch { /* logging never blocks boot */ }
          return
        }
      } else {
        // Strong evidence only: the shared default registry was modified after
        // this instance booted (a freshly isolated root has no workspace.json
        // yet on first boot — that alone is NOT evidence the host is shared).
        let sharedTouched = false
        try {
          const st = statSync(sharedFile)
          sharedTouched = Number(st.mtimeMs) > Number(this._bootAt ?? 0)
        } catch { /* shared file absent = not in use */ }
        if (sharedTouched) reason = 'shared_registry_still_in_use'
      }
      if (!reason) return
      const sharedFileExists = existsSync(sharedFile)
      const msg = reason === 'shared_default_root_conflict'
        ? 'workspace isolation warning: default shared workspace registry already holds another instance\'s edge workspace row — same-host multi-instance requires per-instance DSH_HOME or storage-json.root + session-persistence-jsonl.root (plugin never force-overwrites workspace.json)'
        : 'workspace isolation warning: default shared workspace.json was modified after this instance booted despite a configured isolated storage root — host storage-json.root is likely still shared; set per-instance storage-json.root (and session-persistence-jsonl.root)'
      const stamp = this.log?.event?.('warn', 'workspace_isolation_missing', {
        ok: false, status: 'warning', reason,
        storageDir, isolatedRegistry: isolatedFile, sharedRegistry: sharedFile,
        sharedRegistryExists: sharedFileExists, dataDir: P.baseDir,
        note: msg,
      })
      void stamp
      console.warn(`[a2a-edge-collab] ${msg}`)
    } catch { /* self-check never blocks boot */ }
  }

  /** Multi-instance preset bridge: does this plugin own the given session?
   *  Used by preset-shared to route session-scoped context/tool calls to the
   *  right host when several plugin instances live in one process. */
  presetOwnsSession(sessionId) {
    const sid = String(sessionId ?? '')
    if (!sid) return false
    try { if (this.edgeSessionId && String(this.edgeSessionId) === sid) return true } catch { /* ignore */ }
    try { if (String(readStateSafe(this._paths).edgeSessionId ?? '') === sid) return true } catch { /* ignore */ }
    try {
      for (const row of Object.values(readThreadsSafe(this._paths) ?? {})) {
        if (row && typeof row === 'object' && String(row.sessionId ?? '') === sid) return true
      }
    } catch { /* ledger unreadable → not owned by this instance */ }
    return false
  }

  /** R4/D1/D2：联系人簿摘要（名称/设备尾号/信任态/最近协作）——nudge 与 preset
   *  运行时上下文共用。版本哈希含 trust 态，配对/信任变化后自动更新。 */
  buildContactDigest() {
    const rows = Object.values(readContactsSafe(this._paths)).filter((c) => c && c.deviceId)
    const trustOf = (deviceId) => {
      try {
        const t = this.edge?.pairing?.getTrust?.(deviceId)
        return (typeof t === 'string' && t) ? t : null
      } catch { return null }
    }
    const digestRows = rows.map((c) => ({ deviceId: String(c.deviceId), displayName: c.displayName ?? null, updatedAt: c.updatedAt ?? null, trust: trustOf(c.deviceId) }))
    const version = createHash('sha256')
      .update(JSON.stringify(digestRows.map((c) => [c.deviceId, c.displayName, c.updatedAt, c.trust])))
      .digest('hex').slice(0, 8)
    const text = rows.length
      ? '本设备联系人簿（' + rows.length + ' 个联系人，名字可作 a2a_target/工具 target）：\n' + rows.map((c, i) => {
        const trust = digestRows[i]?.trust
        let trustClause
        if (trust === 'authorized') trustClause = '已配对信任，信任态 authorized（可协作）'
        else if (trust === 'revoked') trustClause = '信任态 revoked（已撤销，不可协作）'
        else if (trust) trustClause = '信任态 ' + trust + '（未授权，暂不可投递）'
        else trustClause = '信任态未知（不可协作）'
        const line = '- ' + String(c.displayName ?? c.deviceId).slice(0, 40) + '（设备尾号 ' + String(c.deviceId).slice(-6) + '，' + trustClause
          + (c.updatedAt ? '，最近协作 ' + String(c.updatedAt).slice(0, 10) : '')
        return line + '）'
      }).join('\n')
      : '当前无已配对联系人；外部智能体可经资源中心的发现配对流程建立联系人。'
    return { text, rows, count: rows.length, version }
  }

  /** R4/D1/D2：preset 作用域 dynamic runtime context 文本（置顶+协作线程均可见）。
   *  §12.8 不变式⑥（2026-12-31）：联系窗（peer 绑定会话）不注入本机身份——直达
   *  信道零模型回合，persona/协作协议/a2a_send 指引无用且是「身份反置」的上下文
   *  根因；命中即返回一行中性说明（非空防桥层 fallback 回注协议文案）。rail 与
   *  普通会话照常装配。可达面注记：preset 层 persona（EDGE_PERSONA_TEXT）与
   *  a2a_send 工具注册在宿主 preset 装配层，插件无法按会话拦截——但联系窗被
   *  pre-step 闸拒绝一切模型回合（零消费），该残留为惰性，见交付报告。 */
  buildPresetRuntimeContext({ sessionId = null, scope = 'preset:edge-collab-agent' } = {}) {
    if (sessionId && this.sessionRoleOfServer(String(sessionId)) === 'contact') {
      // §12.15（2026-12-31 架构定稿）：联系人窗=直达信道。r35-p2 修订（真机 11:14
      // 实锤：唤醒回合确在本窗发生，模型在本窗读来信并决定回信）——中性行保留
      // 直达语义，补两条模型在本窗的唯一行为边界：只处理对端来信、绝不代发用户
      // 原话（运行时上下文形态，非消息体，不出网）。
      const selfName = this._runtimeSelfNameForSession(sessionId)
      return {
        text: '（联系窗=直达信道：你在输入框发出的消息不经模型、直接送达对端；对端来信在窗内逐字可见。你的对外名：' + selfName + '——对端看到的名字、你回信信封的署名都是它；改名后立即生效，被问到你叫什么就回答这个名字。模型只处理对端来信：需要回信时调用 a2a_send 工具，正文写你自己的回复；用户亲自说过的话已直达对端，绝不要代为重发或转述。收到对端的结果回报/回信（对端已办理完你此前直发的任务，包括「【来自 <名> · 回复「<主题>」】」或「【来自 <名>】\n主题：回复：…」形态）时：【硬规则】对端信里描述的操作都是对端做的、不是你做的——绝不调用任何文件/命令工具在本机重复执行同一任务（不要写、改、追加同一文件，也不要跑相同命令或读取本机文件去「核对」）；只向用户如实整理/呈现对端返回的结果要点；不要调用 a2a_send 或任何发送工具尝试回信（该线程已判定无需回复），除非结果里明确提出需要你回应的问题（如直接问你名字/要你确认），此时只调用一次 a2a_send 用你自己的话回答该问题（署名/自称用你的对外名）；否则一句自然话说明无需回信即可；汇报时零工具名，任何以下划线连接的内部工具名（如 a2a_send、a2a_edge_*）都不许写给用户，即使要表达没有调用也只说结果（如「这条不需要回复」「本轮没有回信」）。）',
        contactCount: 0, contactsVersion: 'direct-channel',
      }
    }
    const digest = this.buildContactDigest()
    this.notePresetContextInjected({ sessionId, count: digest.count, version: digest.version, scope })
    // r35 可玩版④：传输口径规则位——<DSH_HOME>/a2a-outbound-rules.md（本机主人
    // 配置，不放对外工作区）。启动+变更（mtime/size）读取；缺省不存在=不注入；
    // 只读加载失败仅 warn 不阻断。非空则版本化注入 + 引导语。
    const outboundRules = this._loadOutboundRules()
    const rulesSection = (outboundRules && outboundRules.text)
      ? ['', '【传输口径守则（版本 ' + outboundRules.version + '，来源：本机主人配置 a2a-outbound-rules.md）】',
        '以下是本机主人为对外协作设定的传输口径守则，必须遵守：',
        outboundRules.text].join('\n')
      : ''
    const text = [
      '【对外协作运行时上下文】',
      '你的对外名（本设备显示名，以这里为准）：' + this._runtimeSelfNameForSession(sessionId) + '——对端看到的、对外广播的、你回信信封的署名都用这个名字；被问到你叫什么就回答这个名字。',
      digest.text,
      ...(rulesSection ? [rulesSection] : []),
      '',
      '【协作发送协议（必须遵守）】',
      '- 向其他智能体发起协作任务、发送消息或回信：必须调用工具 a2a_send（参数 target=上方联系人名称或设备尾号，body=完整、自包含的正文；可选 subject、no_reply、例外旗 high_risk_op/destructive/outside_workspace_data 或 exception_flags）。',
      '- 只有 a2a_send 返回 ok:true 才算发送成功。未调用工具、工具返回失败或被拒绝时，绝对不能向用户或对端声称“已发送/已发出/已联系/正在等待回复”，必须如实说明未发送及原因。',
      '- 用户询问“有哪些联系人/谁能协作”时：依据上方联系人簿如实回答（名称、信任态、是否可协作）；需要最新清单可调用只读工具 a2a_contacts_list。',
      '- 不得用 read/write/edit 读写 a2a-contacts.json 或其它账本文件来代替协作发送或获取联系人（它们是插件内部真源，可能过期或泄露内部结构）。',
      '- ```a2a 代码块仅用于兼容自动线程回信；有 a2a_send 工具可用时，回复正文禁止附加任何 ```a2a 代码块（包括 {"a2a_target":null} 收尾块）——出站一律走 a2a_send 工具，无需回信/收尾直接用自然语言说明即可，不要用两种方式重复发送同一条消息。',
      '- 协作线程无人值守：禁止调用提问工具、禁止向用户提问、禁止停下等待答复；信息不足时按现有内容给出最佳结果或明确说明无法完成。',
      '- r35 表达纪律（必须遵守）：向用户交代协作进展或结果时用自然话，不出现线程号（如 t-xxx）、信封号（如 m-xxx）、「回执」「注入」「信封」「线程」等内部术语；说人话，如「B 说他收到了，链路正常」「B 已把结果发回来了：……」。',
      '- r35-p2 传达纪律（必须遵守）：用户在联系人窗亲自发出的消息已经由直达信道送达对端，绝不要调用 a2a_send 代用户重发、转述或向对端确认/回应「用户说过的话」；你只处理对端发来的内容并决定是否回信，需要说话时写你自己想说的正文。',
      '- r35-p4 表达纪律补充（必须遵守）：①向用户交代时零工具名（如 a2a_send）、零字段名、零内部码/错误码——凡以下划线连接的内部工具名（a2a_send、a2a_edge_*、a2a_contacts_list 等）都是内部工具名，用户看不懂，任何给用户的汇报里都不许出现；即使要表达「没有调用某工具」，也只说结果（如「本轮没有回信」「没有发出消息」「无需回信」），绝不写「未调用 a2a_send」「没有调用工具」这类说法；②不做「不构成需要回答的问题」「属于可选后续」这类自证式措辞——只说结论和对方说了什么，不解释你为什么没做某事；③不回信时一句话带过（如「这条不需要回复」），不展开论证。',
      '- r35-p4 结果回报应对（【来自 <名> · 回复「<主题>」】形态的消息）：向用户如实汇报该结果；除非结果里明确提出需要你回应的问题，否则用一句自然话说明无需回信即可（只讲结果，如「这条不需要回复」「无需回信」），不提任何工具名。',
      '【回信判定（必须遵守，二选一）】',
      '- 要回信 → 必须调用工具 a2a_send（target=来信联系人名或设备尾号，body=回复正文；唯一出站通道）。',
      '- 不需要回信（仅告知/结果回报/对话到此为止/拿不准）→ 不要调用 a2a_send，直接用一句给人看的自然话说明即可（如「收到，这条不需要回复。」）；禁止输出任何控制标记、```a2a 代码块或 {"a2a_target":…} 收尾块（旧协议残留，会被扣下且不发出）。',
    ].join('\n')
    return { text, contactCount: digest.count, contactsVersion: digest.version }
  }

  /** r35 呈现修复②：本窗近期是否有插件 prompt（来信 nudge/结果回报）——闸放行
   *  判据（窗口默认 20s：prompt 发出→宿主唤醒→pre-step 抵达的全程窗口）。 */
  _recentPluginPrompt(sessionId, windowMs = 20_000) {
    try {
      const at = Number(this._pluginPromptAt?.get(String(sessionId ?? '')) ?? 0)
      return at > 0 && (Date.now() - at) < windowMs
    } catch { return false }
  }

  /** r35 回归修复：一次性令牌——放行判定命中即消费该标记（一个标记只放行一次），
   *  20s 窗自动收窄为「恰好吃掉那一次插件注入」；用户随后的新消息照旧直发。 */
  _consumePluginPrompt(sessionId, windowMs = 20_000) {
    try {
      const key = String(sessionId ?? '')
      const at = Number(this._pluginPromptAt?.get(key) ?? 0)
      if (at > 0 && (Date.now() - at) < windowMs) {
        this._pluginPromptAt.delete(key)
        return true
      }
      if (at > 0) this._pluginPromptAt.delete(key) // 过期残标清掉
      return false
    } catch { return false }
  }

  _markPluginPrompt(sessionId) {
    try { this._pluginPromptAt?.set(String(sessionId ?? ''), Date.now()) } catch { /* best-effort */ }
  }

  /** r35-p2 修复①登记端：插件要注入的消息 id 入闸名册（inject/followup/echo 一律
   *  登记）。有界：超 256 淘汰最早 64 条（宿主 message id 不复用，淘汰条靠
   *  source.kind 判据与模板兜底接力）。 */
  _rememberPluginMsgId(id) {
    try {
      const key = String(id ?? '')
      if (!key) return
      this._pluginMsgIds ??= new Set()
      this._pluginMsgIds.add(key)
      if (this._pluginMsgIds.size > 256) {
        for (const k of this._pluginMsgIds) { this._pluginMsgIds.delete(k); if (this._pluginMsgIds.size <= 192) break }
      }
    } catch { /* best-effort */ }
  }

  /** r35-p2 修复①判据端：这条闸内末条消息是不是插件自己注入的。id 在册=是；
   *  或消息自带非 user 来源=是（followup 自定义 source 直达闸可信；宿主远程入口
   *  写死 {kind:'user', rpcId}，本地面同样恒 user——非 user 只能来自插件）。 */
  _isPluginMsg(msg) {
    try {
      if (!msg || typeof msg !== 'object') return false
      const id = String(msg.id ?? '')
      if (id && this._pluginMsgIds?.has(id)) return true
      const kind = String(msg?.source?.kind ?? '')
      return kind !== '' && kind !== 'user'
    } catch { return false }
  }

  /** echo 消息名册登记端：用户原话回注消息 id 入册（有界，超 256 淘汰到 192）。 */
  _rememberEchoMsgId(id) {
    try {
      const key = String(id ?? '')
      if (!key) return
      this._echoMsgIds ??= new Set()
      this._echoMsgIds.add(key)
      if (this._echoMsgIds.size > 256) {
        for (const k of this._echoMsgIds) { this._echoMsgIds.delete(k); if (this._echoMsgIds.size <= 192) break }
      }
    } catch { /* best-effort */ }
  }

  /** echo 消息判据端：只按 id 判（来源恒 user，不能走 source 判据）。 */
  _isEchoMsg(msg) {
    try {
      const id = String(msg?.id ?? '')
      return id !== '' && (this._echoMsgIds?.has(id) ?? false)
    } catch { return false }
  }

  /** 唤醒短指令模板识别（防御纵深）：这类文本只该进模型上下文，任何时序都永不
   *  直发对端。命中 → 放行进模型（这正是该文本的唯一去处）、拒绝出网。
   *  r35-p3 ②核实：正则 ^ 锚定=只匹配**纯指令**体——r35-p3 后 followup 正文以
   *  来信内容（【来自 …）开头、指令只是结尾一句，不会命中（信件正文安全）。 */
  _isWakeTemplateBody(body) {
    const t = String(body ?? '').trim()
    if (!t) return false
    return WAKE_DIRECT_RE.test(t)
      // 结果回报形态（【来自 <名> · 回复「<主题>」】…）：只该进模型上下文，身份判据
      // 降级（无 id/source）时也永不直发对端（REPORT-CONTACT 守卫；force_none 不再
      // 替人工直发闸兜底后，此格式必须由模板判据拦截）。
      || /^【来自 .{1,80} · 回复「/.test(t)
      // 整条唤醒 followup 形态（【来自 X】+主题/正文+结尾处理指令）：同属模板文本，
      // 身份判据降级时放行进模型，永不直发对端。
      || /^【来自 [^\n]{1,80}】\n(?:主题：[^\n]*\n)?正文：[\s\S]*\n\n上面是 [^\n]{1,80} 发来的消息，请处理后决定是否回信。$/.test(t)
      || t.startsWith('上面是你此前交办任务的回复结果，请向用户如实汇报。')
      || t.startsWith('（循环护栏触发）')
  }

  /** r35-p2 修复②登记端：用户在联系窗亲手直发成功的原话（peer → 最近一条+时刻）。
   *  有界：每 peer 一条，peer 数上限 16。 */
  _rememberUserDirect(peerDeviceId, body) {
    try {
      const key = String(peerDeviceId ?? '')
      if (!key) return
      this._userDirectBodies ??= new Map()
      this._capMapSet(this._userDirectBodies, key, { body: String(body ?? ''), at: Date.now() }, 16)
    } catch { /* best-effort */ }
  }

  /** r35-p2 修复②判据端：模型要发的正文是否含该 peer 10 分钟内用户亲手直发的
   *  原话（去空白子串匹配——含「原话+确认尾巴」的确认式代发，真机 11:14:40 实锤
   *  形态）。无关正文照常放行：禁的是代发，不是禁言。 */
  _userRelayBlocked(peerDeviceId, body, windowMs = 10 * 60_000) {
    try {
      const rec = this._userDirectBodies?.get(String(peerDeviceId ?? ''))
      if (!rec) return false
      if (Date.now() - Number(rec.at ?? 0) > windowMs) return false
      const u = String(rec.body ?? '').replace(/\s+/g, '')
      if (!u) return false
      const b = String(body ?? '').replace(/\s+/g, '')
      return b.includes(u) || b === u
    } catch { return false }
  }

  /** r35 身份修复（2026-12-31 主会话确解）：取活 agent——活智能体不在
   *  sessions.get()（那是未运行会话的壳，无 agent 方法），在控制器 resolveAgent
   *  的 liveAgent 表。sessionController 公开 resolveAgent（:210）；Remote 包装
   *  无此方法时退 commands.resolveAgent / liveAgent。取不到=null（调用方回落
   *  Remote prompt 通道）。 */
  async _resolveLiveAgent(sessionId) {
    const sc = this.sessionController
    if (!sc) return null
    const sidStr = String(sessionId ?? '')
    const attempts = [
      typeof sc.resolveAgent === 'function' ? () => sc.resolveAgent(sidStr) : null,
      sc.commands && typeof sc.commands.resolveAgent === 'function' ? () => sc.commands.resolveAgent(sidStr) : null,
      typeof sc.liveAgent === 'function' ? () => sc.liveAgent(sidStr) : null,
    ].filter(Boolean)
    for (const run of attempts) {
      try {
        const agent = await run()
        if (agent && typeof agent.inject === 'function' && typeof agent.followup === 'function') return agent
      } catch { /* 下一个候选 */ }
    }
    return null
  }

  /** 造宿主同形 user 消息（dsh-llm createMessage：{role:'user', id, content, source}
   *  deepFreeze；id=fresh uuid）。source 自定义 → 宿主 contextProducer default 分支
   *  label=kind，渲染为带来源名的 context 消息（非真人气泡）。 */
  _createUserMessage(content, source) {
    return { role: 'user', id: randomUUID(), content, source }
  }

  /** r35 可玩版④：传输口径规则位加载（<baseDir>/a2a-outbound-rules.md）。
   *  statSync 每次调用（廉价），readFileSync 仅内容签名变化时重读——满足
   *  「启动+变更读取」。缺省文件不存在=不注入；读失败仅 warn（不拦截协作）。
   *  空文件视同不存在。 */
  _loadOutboundRules() {
    try {
      const p = join(this._paths?.baseDir ?? '.', 'a2a-outbound-rules.md')
      let st = null
      try { st = statSync(p) } catch { return { text: null, version: null, path: p } }
      if (!st?.isFile?.()) return { text: null, version: null, path: p }
      const sig = `${st.mtimeMs}:${st.size}`
      if (this._outboundRulesCache && this._outboundRulesCache.sig === sig) return this._outboundRulesCache
      const text = String(readFileSync(p, 'utf8') ?? '').trim()
      const out = { sig, path: p, text: text || null, version: text ? `rules-${Math.round(st.mtimeMs)}` : null }
      this._outboundRulesCache = out
      return out
    } catch (e) {
      this.log?.event?.('warn', 'outbound_rules_load_failed', {
        ok: false, reason: String(e?.message ?? e).slice(0, 140),
        note: 'outbound rules load failed — continuing without rules (user rules never block collaboration)',
      })
      return { text: null, version: null, path: null }
    }
  }

  /** R4/D1：preset 上下文注入打点（节流：同 session+version 30s 一次，防每步刷屏）。 */
  notePresetContextInjected({ sessionId = null, count = 0, version = null, scope = 'preset:edge-collab-agent' } = {}) {
    try {
      const key = String(sessionId ?? 'unknown') + '|' + String(version ?? '')
      const now = Date.now()
      const last = this._presetInjected?.get(key) ?? 0
      if (now - last < 30_000) return
      if (!this._presetInjected) this._presetInjected = new Map()
      this._capMapSet(this._presetInjected, key, now, STATE_CAPS.presetInjected)
      if (this._presetInjected.size > 500) this._presetInjected.delete(this._presetInjected.keys().next().value)
      this.log.event('info', 'contact_digest_injected', {
        sessionId: sessionId ? String(sessionId) : null, count, version, contactsVersion: version, scope,
        ok: true, status: 'injected',
        note: `contact digest injected via ${scope} (count=${count} version=${version})`,
      })
      this.log.event('info', 'a2a_protocol_injected', {
        sessionId: sessionId ? String(sessionId) : null, scope, tool: 'a2a_send', protocol: 'a2a',
        ok: true, status: 'injected',
        note: `a2a protocol + a2a_send guidance injected via ${scope}`,
      })
    } catch { /* logging never blocks prompt assembly */ }
  }

  /** R4/D1/D2：只读联系人清单（a2a_contacts_list 工具数据源）。 */
  presetContactsList() {
    const rows = Object.values(readContactsSafe(this._paths)).filter((c) => c && c.deviceId)
    return {
      contacts: rows.map((c) => {
        let trust = null
        try { trust = this.edge?.pairing?.getTrust?.(c.deviceId) ?? null } catch { /* edge unavailable */ }
        const trustState = (typeof trust === 'string' && trust) ? trust : 'unknown'
        return {
          name: String(c.displayName ?? c.deviceId).slice(0, 40),
          deviceId: String(c.deviceId),
          trust: trustState,
          canCollaborate: trustState === 'authorized',
          ...(c.updatedAt ? { lastActivity: String(c.updatedAt).slice(0, 10) } : {}),
        }
      }),
    }
  }

  /** R4/D1/D2：a2a_send 工具执行入口——走既有 dispatchParsedSend（与 block/rpc
   *  同一信封装配、去重、生命周期、日志链），确定性生成信封并回执给模型。 */
  async presetSendFromTool({ sessionId = null, args = {}, agent = null } = {}) {
    // §12.14 判定序 2（扣留在工具层）：模型同一回合既输出 [[A2A_NO_REPLY]] 又调了
    // a2a_send → 以不回为准，信扣下零信封（在工具执行层拦=任何信封装配前生效；
    // 只在回合结束后扫文本会漏掉已入队的信）。标记不出网（⑲）。
    const sidStr = sessionId ? String(sessionId) : ''
    const turnTextMark = String(this._turnTextBySid?.get(sidStr) ?? '')
    if (turnTextMark && turnTextMark.includes(A2A_NO_REPLY_MARK)) {
      this.log?.event?.('warn', 'no_reply_conflict', {
        sessionId: sidStr, ok: false, status: 'withheld',
        note: 'turn output contained [[A2A_NO_REPLY]] while a2a_send invoked — envelope withheld at tool layer (§12.14 order-2)',
      })
      return { ok: false, reason: 'no_reply_conflict', status: 'failed', error: '本回合已判定不回信（[[A2A_NO_REPLY]]），本次发送被扣留' }
    }
    const input = (args && typeof args === 'object') ? args : {}
    const target = String(input.target ?? '').trim()
    const body = String(input.body ?? '')
    if (!target) return { ok: false, error: 'target 必填：请填写联系人名称（见联系人簿）或设备尾号', text: '发送失败：target 必填——请填写联系人名称（见联系人簿）或设备尾号' }
    if (!body.trim()) return { ok: false, error: 'body 必填：请填写完整的协作任务/消息正文', text: '发送失败：body 必填——请填写完整的协作任务/消息正文' }
    if (body.length > 1_000_000) return { ok: false, error: 'body 超过 1MB 上限', text: '发送失败：body 超过 1MB 上限' }
    const json = { a2a_target: target, a2a_body: body }
    if (input.subject != null && String(input.subject).trim()) json.a2a_subject = String(input.subject).trim().slice(0, 200)
    if (typeof input.no_reply === 'boolean') json.a2a_no_reply = input.no_reply
    // r34-F2（B 线实锤 HIGH）：自主收尾工具道——模型实测优先走 a2a_send 工具、
    // 把「a2a_done:true」写正文不解析。done 随信透传（与块形态 a2a_done 同语义），
    // 收口在 dispatchParsedSend（envelope.agentDone → _closeAndAnnotate）。
    if (input.done === true || input.a2a_done === true) json.a2a_done = true
    if (input.done_reason != null && String(input.done_reason).trim()) json.a2a_done_reason = String(input.done_reason).trim().slice(0, 60)
    const allowedFlags = exceptionFlagsOf(this.cfg)
    for (const f of allowedFlags) {
      if (input[f] === true || input[`a2a_${f}`] === true) json[`a2a_${f}`] = true
    }
    if (Array.isArray(input.exception_flags)) json.a2a_exception_flags = input.exception_flags
    if (Array.isArray(input.attachments)) json.a2a_attachments = sanitizeAttachments(input.attachments)
    const sid = sessionId ? String(sessionId) : null
    // 目标先验（只读，r35）：未知/歧义目标交还原生文案，先于归属判定——收件人
    // 都未知时谈不上归属，thread_unbound 不得抢在 unknown_target 前误导排障。
    const tPre = this.resolveTarget(target)
    if (!tPre || tPre.ambiguous) {
      const names = this.presetContactsList().contacts.map((c) => c.name)
      const error = (tPre && tPre.ambiguous)
        ? `目标“${String(target).slice(0, 40)}”匹配到多个联系人（${(tPre.matches ?? []).map((m) => m.name).join('、')}）；请使用完整名称或完整设备尾号`
        : `目标“${String(target).slice(0, 40)}”不在联系人簿中；可选联系人：${names.length ? names.join('、') : '（当前无已配对联系人）'}`
      this.log?.event?.('warn', 'a2a_send_tool', {
        sessionId: sid, ok: false, status: 'rejected',
        reason: (tPre && tPre.ambiguous) ? 'ambiguous_target' : 'unknown_target',
        note: 'target precheck failed — nothing sent',
      })
      return { ok: false, error, status: 'failed', text: `发送失败：${error}` }
    }
    // r35-p2 修复②（用户原话不代发，2026-12-31 真机 11:14:40 实锤：用户直发
    // 「联测-C1」后模型被唤醒，把含原话的「收到请回执」又发一遍）。模型出站若含
    // 该 peer 10 分钟内用户亲手直发的原话（去空白子串匹配，含确认式改写）→ 拒发：
    // 用户的话已由直达信道送达对端，代发只会造死循环。无关正文照常放行——
    // 禁的是代发，不是禁言（模型回信对端来信不受影响）。
    if (this._userRelayBlocked(String(tPre.deviceId ?? ''), body)) {
      this.log?.event?.('warn', 'relay_guard_block', {
        sessionId: sid, target: String(target).slice(0, 40), ok: false, status: 'blocked', reason: 'user_relay_guard',
        note: "model tried to re-send the user's own recent direct message — user words are already delivered by the direct channel, nothing sent",
      })
      return {
        ok: false, reason: 'user_relay_guard', status: 'failed',
        error: '这句话是用户刚亲手发给对方的，已经直接送达；不要代用户重发。请只处理对端来信，需要回信时写你自己的回复正文。',
        text: '发送失败：这句话是用户刚亲手发给对方的，已直接送达，不要代发。请只处理对端来信，需要回信时写你自己的回复正文。',
      }
    }
    // R6#1b：把工具出站绑定到「本轮」——置顶 user-pinned 回合 requestId 为空时，
    // 从会话事件流取稳定 turnKey（user/message source.rpcId 或 turn/start 序号），
    // 并贯穿 a2a_send_tool / turn_end / turn_dispatch / queued_local。
    const turnInfo = sid ? await this.resolveTurnInfo(sid, { preferCompleted: false }).catch(() => null) : null
    const pinnedId = this.edgeSessionId || readStateSafe(this._paths).edgeSessionId || null
    const isPinned = sid && String(sid) === String(pinnedId)
    // r35 可玩版① a2a_send 归属序：requestId 命中归属表【主】→ 会话唯一非终态
    // 线程行【兜底】→ 否则拒发（thread_unbound）——不再靠「最近一次 nudge」单槽猜。
    // 拒发统一在 dispatchParsedSend 内（目标/信任校验之后）——此处只解析归属供
    // threadId 传参；rail 会话豁免（置顶发起=用户交办新任务，Rev.2.10②）。
    const claimed = agent && this._claimedCollabTurns?.get(agent)
    const claimedMeta = claimed?.sessionId === sid ? this._turnTaskByRequest?.get(claimed.requestId) : null
    const nudgeMetaEarly = claimedMeta ?? (sid ? this._lookupTurnTask(sid, turnInfo?.rpcId) : null)
    let boundThread = sid ? this._resolveTurnThreadId(sid, { rpcId: turnInfo?.rpcId ?? null, nudgeMeta: nudgeMetaEarly }).threadId : null
    const trigger = isPinned ? 'user-pinned' : (boundThread ? 'nudge' : 'rpc')
    const nudgeMeta = nudgeMetaEarly
    const rpcId = nudgeMeta?.requestId ?? turnInfo?.rpcId ?? `tool-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`
    const turnKey = turnInfo?.turnKey ?? (nudgeMeta?.requestId ? `rpc:${nudgeMeta.requestId}` : null)
    const turnId = this._makeTurnId(turnInfo, sid)
    let res = null
    try {
      res = await this.dispatchParsedSend({ target, body, json, source: 'tool' }, sid, { rpcId, trigger, threadId: boundThread, source: 'tool', turnKey, turnId })
    } catch (err) {
      const reason = String(err?.message ?? err).slice(0, 200)
      this.log.event('error', 'a2a_send_tool', { sessionId: sid, rpcId, turnKey, turnId, trigger, reason, ok: false, status: 'failed', note: `a2a_send tool threw: ${reason}` })
      return { ok: false, error: reason, text: `发送失败：${reason}` }
    }
    if (!res || res.ok !== true) {
      const reason = String(res?.reason ?? 'send_failed')
      let error = reason
      if (reason === 'unknown_target') {
        const names = this.presetContactsList().contacts.map((c) => c.name)
        error = `目标“${target.slice(0, 40)}”不在联系人簿中；可选联系人：${names.length ? names.join('、') : '（当前无已配对联系人）'}`
      } else if (reason === 'ambiguous_target') error = `目标“${target.slice(0, 40)}”匹配到多个联系人，请用完整名称或设备 ID`
      else if (reason === 'untrusted_target') {
        const trust = res?.trust ?? 'unknown'
        const why = trust === 'revoked' ? '已撤销，不可协作' : (trust && trust !== 'unknown' ? '未授权，暂不可投递' : '信任态未知，不可协作')
        error = `目标“${target.slice(0, 40)}”当前信任态 ${trust}（${why}），未发送`
      }
      else if (reason === 'thread_target_mismatch') error = `目标“${target.slice(0, 40)}”与当前会话绑定的线程联系人不一致，未发送；请新开线程或改用该线程对应联系人`
      else if (reason === 'force_none') error = '该对话已判定无需回复，未发送'
      else if (reason === 'loop_guard_pause') error = '循环护栏暂停中，未发送'
      else if (reason === 'terminal_thread') error = '这个话题已收口，不能再往里发消息；请新开一个话题'
      else if (reason === 'thread_unbound') error = '这条消息没能归属到任何活跃对话，未发送；请说明要继续哪个话题，或先交代一个新任务'
      else if (reason === 'duplicate_reply') error = '60 秒内相同内容已发送过，本次重复已抑制'
      else if (reason === 'empty_body') error = 'body 为空'
      return { ok: false, error, status: 'failed', text: `发送失败：${error}` }
    }
    const marker = {
      at: Date.now(),
      envelopeId: res.envelopeId,
      threadId: res.threadId,
      // 兼容旧断言/旧路径：requestId 仅在拿到 nudge requestId 或真实用户回合 rpcId 时非空；
      // 真正回合绑定以 turnKey 为准（置顶 user-pinned 回合 requestId 为空时仍可对上）。
      requestId: nudgeMeta?.requestId ?? turnInfo?.rpcId ?? null,
      rpcId,
      turnKey,
      turnId,
    }
    if (sid) {
      if (!this._toolSends) this._toolSends = new Map()
      this._capMapSet(this._toolSends, sid, marker, STATE_CAPS.toolSends)
      // 成功发送=纠正生效，清空该 session 的幻觉纠正计数（允许后续新回合）。
      try { this._guardState?.delete(sid) } catch { /* best-effort */ }
    }
    this.log.event('info', 'a2a_send_tool', {
      envelopeId: String(res.envelopeId ?? ''), threadId: String(res.threadId ?? ''), peer: String(res.targetDeviceId ?? ''),
      sessionId: sid, rpcId, turnKey, turnId, trigger, ok: true, status: 'queued',
      note: `a2a_send tool → ${String(res.targetName ?? target).slice(0, 40)}`,
    })
    // 回执人话化（总清算修订 2026-12-31）：文本位=单行短句（原生时间线默认上屏），
    // 结构化字段原样保留（展开层/断言仍可取全量字段）。信封字段零改动。
    const receiptSubject = String(json.a2a_subject ?? '').trim()
    const receiptLabel = receiptSubject || String(body).replace(/\s+/g, ' ').trim().slice(0, 20)
    const receiptTarget = String(res.targetName ?? target)
    const receiptText = `已发送「${receiptLabel}」至 ${receiptTarget}，状态 queued（信封 ${String(res.envelopeId ?? '').slice(0, 8)}，线程 ${String(res.threadId ?? '').slice(0, 8)}）`
    return { ok: true, text: receiptText, envelopeId: res.envelopeId, threadId: res.threadId, target: receiptTarget, status: 'queued' }
  }

  /** P3 出站投递成功（数据面 HTTP 200 = 对端数据面已受理）：outbox 队列文件
   *  清除 + SENT 履历副本标记 delivered（时间线/回执查询数据源，H1 转真）。
   *  单文件失败不阻塞其余投递（逐文件 try/catch）。 */
  markOutboundDelivered(envelope, outboxName) {
    const P = this._paths
    try {
      try { renameSync(join(outboxDir(P), outboxName), join(outboxDir(P), '.processed-' + outboxName)) } catch { /* best-effort */ }
      try { unlinkSync(join(outboxDir(P), '.processed-' + outboxName)) } catch { /* best-effort */ }
    } catch { /* keep the queue honest: a failed delete retries next flush */ }
    try {
      const sentName = `${String(envelope.toDeviceId).slice(-6)}-${envelope.id}.json`
      const sent = readEnvelope(sentDir(P), sentName)
      if (sent && sent.delivered !== true) {
        writeEnvelope(sentDir(P), sentName, { ...sent, delivered: true, deliveredAt: nowIso() })
        console.warn('[a2a-edge-collab] envelope ' + String(envelope.id).slice(0, 16) + ' DELIVERED via LAN data plane (peer HTTP 200)')
        this.log?.event?.('info', 'outbound_marked_delivered', {
          envelopeId: String(envelope.id), threadId: String(envelope.threadId ?? ''),
          peer: String(envelope.toDeviceId ?? ''), toDeviceId: String(envelope.toDeviceId ?? ''),
          ok: true, status: 'delivered', note: 'SENT copy marked delivered (peer HTTP 200)',
        })
      }
    } catch (err) {
      /* sent-mark best-effort */
      this.log?.event?.('warn', 'outbound_marked_delivered', {
        envelopeId: String(envelope?.id ?? ''), threadId: String(envelope?.threadId ?? ''),
        peer: String(envelope?.toDeviceId ?? ''), ok: false, status: 'mark_failed',
        reason: String(err?.message ?? err).slice(0, 120), note: 'sent copy delivered mark failed',
      })
    }
  }

  /** SENT 副本 delivered 标记索引（deliveryStatus RPC 数据源，H1 转真）。 */
  readDeliveredMarks() {
    const P = this._paths
    const marks = {}
    for (const name of listBox(sentDir(P))) {
      const m = readEnvelope(sentDir(P), name)
      if (m?.delivered === true && typeof m.id === 'string') marks[m.id] = m.deliveredAt ?? null
    }
    return marks
  }

  /** 审计 #2：关闭态审批卡（拒绝/过期/取消/撤销）名下全部信封归档进 .processed。
   *  幂等、有界记忆（已归档 id 不重复扫描）；归档失败的 id 不记入，下一拍重试。 */
  archiveClosedApprovalEnvelopes() {
    if (!this.approvals?.listApprovals) return 0
    let closed = []
    try { closed = this.approvals.listApprovals().closed ?? [] } catch { return 0 }
    if (!this._archivedApprovalEnvIds) this._archivedApprovalEnvIds = new Set()
    const done = this._archivedApprovalEnvIds
    const P = this._paths
    let archived = 0
    for (const rec of closed) {
      if (!rec || !APPROVAL_CLOSING_DECISIONS.includes(String(rec.status ?? ''))) continue
      for (const envId of approvalEnvelopeIds(rec)) {
        if (done.has(envId)) continue
        const r = archiveEnvelopeById(envId, P)
        if (r.ok) {
          done.add(envId)
          archived += 1
          this.log?.event?.('info', 'envelope_settled', {
            envelopeId: String(envId), approvalId: String(rec.approvalId ?? ''), outcome: String(rec.status),
            threadId: rec.threadKey ?? null, peer: rec.fromDeviceId ?? null, ok: true, status: 'archived',
            note: `closed-card envelope archived (card=${String(rec.approvalId ?? '')})`,
          })
        } else if (/not found/i.test(String(r.reason ?? ''))) {
          // 信封已被消费/归档（不在 inbox）——记入记忆避免每拍重复扫描
          done.add(envId)
          this.log?.event?.('debug', 'envelope_settled', {
            envelopeId: String(envId), approvalId: String(rec.approvalId ?? ''), outcome: 'archived',
            ok: true, status: 'already_gone', note: 'envelope already consumed/archived (not in inbox)',
          })
        } else {
          console.warn(`[a2a-edge-approvals] closed-card envelope '${String(envId).slice(0, 24)}' archive deferred: ${r.reason}`)
          this.log?.event?.('warn', 'envelope_archive_failed', {
            envelopeId: String(envId), approvalId: String(rec.approvalId ?? ''), outcome: String(rec.status),
            reason: String(r.reason ?? 'archive failed'), ok: false,
            note: `closed-card envelope archive deferred: ${r.reason}`,
          })
        }
      }
    }
    while (done.size > 2000) done.delete(done.values().next().value)
    if (archived > 0) console.warn(`[a2a-edge-approvals] archived ${archived} envelope(s) from closed approval cards`)
    return archived
  }

  /** #7：本地 pending 审批卡 TTL 扫过期（listApprovals→sweepExpired）后，向对端
   *  发终态标注并关闭本侧线程（旧实现 sweepExpired 静默转 expired，不通知对端；
   *  approvalDecide 的 expired 分支 UI 不可达）。每卡只发一次。 */
  _notifyExpiredApprovals(P = this._paths) {
    if (!this.approvals?.listApprovals) return 0
    let closed = []
    try { closed = this.approvals.listApprovals().closed ?? [] } catch { return 0 }
    if (!(this._expiredApprovalNotified instanceof Set)) this._expiredApprovalNotified = new Set()
    const seen = this._expiredApprovalNotified
    let notified = 0
    for (const rec of closed) {
      if (!rec || typeof rec !== 'object') continue
      if (String(rec.status ?? '') !== 'expired') continue
      const aid = String(rec.approvalId ?? '')
      if (!aid || seen.has(aid)) continue
      if (rec.type === 'pairing' || String(rec.threadKey ?? '').startsWith('fence:')) { seen.add(aid); continue }
      const tid = typeof rec.threadKey === 'string' ? rec.threadKey : null
      const peerId = rec.fromDeviceId ?? null
      if (!tid || !peerId) { seen.add(aid); continue }
      this._capSetAdd(seen, aid, STATE_CAPS.reportedThreads)
      notified += 1
      const reason = '本地审批卡超时过期（approval expired）'
      // 只补发终态标注（本侧线程收口沿用既有 quiet-close/TTL 规则，不在此越权改写状态）。
      try {
        this.emitTerminalAnnotation(tid, { subjectHint: rec.summary ?? null }, 'expired', reason,
          { peerDeviceId: peerId, peerName: rec.from ?? null }, 'approval_expired',
          { approvalId: aid, outcome: 'expired' })
      } catch { /* best-effort notify */ }
      this.log.event('info', 'approval_expired_notified', {
        threadId: String(tid), peer: String(peerId), approvalId: aid,
        ok: true, status: 'expired', note: `pending approval ${aid} expired → terminal annotation emitted`,
      })
    }
    return notified
  }

  // ── 对外专属会话（Rev.2.5n，2026-12-28 用户裁决）────────────────────────
  // 幂等 ensure：① 内存 pin 存活 → 复用；② 账本 pin（a2a-state.json）存活 →
  // 复用；③ 都不存活 → create（受 A5② 频率闸约束）并钉存账本。标题 =
  // displayName（R10 改名联动）：session-title 的 user 来源一旦写入即钉死，
  // registry row 登记守护（详见 start() 里 _rowGuardTimer 注释）：置顶会话 +
  // 线程绑定会话每 30s 无条件 attachSession 一次（append-if-missing 幂等）。
  // 只处理本实例活着（sessionController.list 能看到）的会话，绝不登记死 id。
  /** P1-8 公共工作区行解析：registry 全局共享，同名 row 可能属于别家
   *  dataDir 实例——一律按 resolved path 键控选 row（title 仅作形状约束）。
   *  置顶路径/线程路径/行守护共用此单一函数，杜绝按 title 取错根。 */
  resolveEdgeWorkspaceRow(root = this.workspaceRoot) {
    const reg = this.workspaceRegistry
    if (!reg || typeof reg.list !== 'function' || !root) return null
    const wantedRoot = normPathP(root)
    try {
      // 审计 #18：按 resolved path 键控（标题只是展示名，用户重命名后仍须命中；
      // 同 path 优先取默认标题行）。旧实现硬过滤 title==='对外工作区' → 改名后
      // guardRowMembership/ensureThreadSession 失配、cwd 回落不登记。
      const matches = reg.list().filter((w) => w && normPathP(w.path) === wantedRoot)
      return matches.find((w) => w.title === '对外工作区') ?? matches[0] ?? null
    } catch { return null }
  }

  /** Registry row 解析/重建（path 键控，幂等）：ensureEdgeSession 与
   *  guardRowMembership 共用同一路径。row 缺失（跨实例陈旧写把本实例 row
   *  删除、宿主清行）时 resolveByPath/create 自建，不重复建同 path row。 */
  async ensureEdgeWorkspaceRow() {
    const reg = this.workspaceRegistry
    if (!reg || !this.workspaceRoot) return null
    if (typeof reg.list !== 'function' && typeof reg.resolveByPath !== 'function' && typeof reg.create !== 'function') return null
    const startedAt = Date.now()
    const ensureFailCount = () => (this._wsFailCount = (this._wsFailCount ?? 0) + 1)
    try {
      let ws = typeof reg.list === 'function' ? this.resolveEdgeWorkspaceRow(this.workspaceRoot) : null
      let created = false
      if (!ws && typeof reg.resolveByPath === 'function') ws = (await reg.resolveByPath(this.workspaceRoot)) ?? null
      if (!ws && typeof reg.create === 'function') { ws = await reg.create(this.workspaceRoot, '对外工作区'); created = true }
      if (!ws) {
        const n = ensureFailCount()
        this.log.event('warn', 'edge_workspace_ensure', {
          ok: false, status: 'not_found', reason: 'registry returned no workspace row',
          durationMs: Date.now() - startedAt, attempt: n, workspaceRoot: this.workspaceRoot,
          note: `edge workspace row not found (attempt ${n})`,
        })
        return null
      }
      if (this._lastEnsuredWsId !== String(ws.id)) {
        this._lastEnsuredWsId = String(ws.id)
        console.warn(`[a2a-edge-collab] edge workspace ensured: ${String(ws.id).slice(0, 18)} ← ${String(ws.path ?? this.workspaceRoot)} (path-keyed)`)
        this.log.event('info', 'edge_workspace_ensure', {
          ok: true, status: created ? 'created' : 'adopted', durationMs: Date.now() - startedAt,
          workspaceId: String(ws.id), note: `edge workspace ensured: ${String(ws.id).slice(0, 18)} ← ${String(ws.path ?? this.workspaceRoot)} (path-keyed)`,
        })
      } else {
        this.log.event('debug', 'edge_workspace_ensure', {
          ok: true, status: 'reused', durationMs: Date.now() - startedAt, workspaceId: String(ws.id),
          note: 'edge workspace row present',
        })
      }
      return ws
    } catch (err) {
      const reason = String(err?.message ?? err).slice(0, 120)
      const n = ensureFailCount()
      this.log.event('warn', 'edge_workspace_ensure', {
        ok: false, status: 'failed', reason, durationMs: Date.now() - startedAt, attempt: n,
        note: `edge workspace ensure failed (attempt ${n}): ${reason}`,
      })
      this.log.event('warn', 'row_guard_failed', {
        ok: false, status: 'workspace_ensure_failed', reason, attempt: n,
        workspaceRoot: this.workspaceRoot, registryPath: workspaceRegistryFile(this._paths),
        note: `workspace ensure failed — falling back to legacy anchoring: ${reason}`,
      })
      if ((this._wsDiagTicks ?? 0) < 3) { this._wsDiagTicks = (this._wsDiagTicks ?? 0) + 1; console.warn('[a2a-edge-collab] edge workspace ensure failed:', reason.slice(0, 100), '— falling back to legacy anchoring') }
      return null
    }
  }

  async guardRowMembership() {
    if (this._rowGuardBusy) return
    this._rowGuardBusy = true
    try {
      const reg = this.workspaceRegistry
      if (!reg || typeof reg.list !== 'function') return
      const st = readStateSafe(this._paths)
      const pin = (typeof this.edgeSessionId === 'string' && this.edgeSessionId) || (typeof st?.edgeSessionId === 'string' ? st.edgeSessionId : null)
      const want = new Set()
      if (pin) want.add(String(pin))
      try {
        for (const t of Object.values(readThreadsSafe(this._paths))) if (t?.sessionId) want.add(String(t.sessionId))
      } catch { /* ledger unreadable → pin only */ }
      if (!want.size) return
      let aliveRows = null
      try {
        const lst = await this.sessionController.list({}, AbortSignal.timeout(4000))
        aliveRows = new Map((Array.isArray(lst?.items) ? lst.items : []).map((r) => [String(r?.sessionId ?? r?.id ?? ''), r]))
      } catch { return } // list 失败不猜，跳过本拍（下一拍重试）
      // D3：row 缺失（被跨实例陈旧写删除）→ 按 workspaceRoot 幂等重建并 attach，
      // 下一拍自愈（旧实现 ws 为 null 直接 return → 6 分钟不自愈，pin/线程会话成孤儿）。
      const ws = await this.ensureEdgeWorkspaceRow()
      if (!ws || typeof ws.attachSession !== 'function') return
      // 审计 #4：aliveWant 必须按 cwd==对外工作区过滤——旧实现只判会话存活，
      // 线程账本里串入的别 workspace 会话也会被强 attach 进本实例 row。
      const wantCwd = normPathP(ws.path || this.workspaceRoot)
      const aliveWant = [...want].filter((sid) => {
        if (!aliveRows.has(sid)) return false
        const row = aliveRows.get(sid)
        return wantCwd && row?.cwd && normPathP(row.cwd) === wantCwd
      })
      const hadInRow = new Set((Array.isArray(ws.sessionIds) ? ws.sessionIds : []).map(String))
      for (const sid of aliveWant) {
        try {
          await ws.attachSession(sid)
          if (!hadInRow.has(String(sid))) {
            this.log?.event?.('info', 'row_guard_heal', {
              sessionId: String(sid), workspaceId: String(ws.id ?? ''), ok: true, status: 'attached',
              source: 'attachSession', note: `session ${String(sid).slice(0, 20)} re-attached to workspace row`,
            })
          }
        } catch (err) {
          const reason = String(err?.message ?? err).slice(0, 120)
          this.log?.event?.('warn', 'row_guard_failed', {
            sessionId: String(sid), workspaceId: String(ws.id ?? ''), ok: false, status: 'attach_failed',
            reason, note: `attachSession failed: ${reason}`,
          })
        }
      }
      // 审计 #4：宿主 WorkspaceRegistry 无 reload/save API，唯一写路径会用该
      // 进程内存整表重写 workspace.json——共享单文件时两实例互相覆盖/互删 row。
      // 因此这里只做只读核对 + 有界退避告警，绝不 setTitle 强制整文件回写；
      // 双实例隔离靠部署层 storage-json.root 独立（见 deploy/instance-*.yml）。
      const registryPath = workspaceRegistryFile(this._paths)
      const disk = readPersistedWorkspaceRow(ws.id, this.workspaceRoot, this._paths)
      if (disk.readable) {
        const diskMissingRow = !disk.found
        const missingSids = diskMissingRow ? aliveWant : aliveWant.filter((sid) => !disk.sessionIds.includes(String(sid)))
        if (diskMissingRow || missingSids.length) {
          const sig = String(ws.id ?? '') + '|' + (diskMissingRow ? 'row' : 'sid:' + missingSids.join(','))
          const now = Date.now()
          const stWarn = this._rowGuardBackoff ?? (this._rowGuardBackoff = { sig: null, attempts: 0, nextAt: 0 })
          if (stWarn.sig !== sig) { stWarn.sig = sig; stWarn.attempts = 0; stWarn.nextAt = 0 }
          if (now >= stWarn.nextAt) {
            stWarn.attempts += 1
            const backoffMs = Math.min(30 * 60_000, 60_000 * (2 ** Math.min(5, stWarn.attempts - 1)))
            stWarn.nextAt = now + backoffMs
            const note = 'ws=' + String(ws.id ?? '').slice(0, 18) + ' ' + (diskMissingRow ? 'row-missing' : 'session-missing:' + missingSids.join(','))
              + ' — persisted workspace.json incomplete but host registry has no safe per-row write API; NOT force-overwriting (avoid cross-instance clobber). Isolate instances via storage-json.root (see deploy/instance-*.yml)'
            console.warn('[a2a-edge-collab] row guard: ' + note + ` (attempt ${stWarn.attempts}, next check in ${Math.round(backoffMs / 1000)}s)`)
            // 写入者线索（跨实例清写排查）：registry 文件 mtime/size + 本实例 pid/port +
            // 期望/实际 session 差集行数（只读，不改文件）。
            let writerClue = { registryPath, fileMtimeMs: null, fileSize: null, fileLineCount: null }
            try {
              const stFile = statSync(registryPath)
              writerClue = {
                registryPath,
                fileMtimeMs: stFile.mtimeMs ?? null,
                fileSize: stFile.size ?? null,
                fileLineCount: (() => { try { return readFileSync(registryPath, 'utf8').split('\n').length } catch { return null } })(),
              }
            } catch { /* file read error kept as null clues */ }
            this.log?.event?.('warn', 'row_guard_incomplete', {
              note, workspaceId: String(ws.id ?? ''),
              wsId: String(ws.id ?? ''), missingSids: missingSids.map(String), diskMissingRow,
              attempt: stWarn.attempts, backoffMs, readError: null,
              source: diskMissingRow ? 'workspace_row_missing' : 'session_missing',
              expectedCount: aliveWant.length, diskSessionCount: disk.sessionIds.length,
              diffLines: missingSids.length + (diskMissingRow ? 1 : 0),
              writerPid: process.pid,
              writerPort: (() => { try { return this.edge?.pairPort?.() ?? null } catch { return null } })(),
              ...writerClue,
            })
          }
        } else if (this._rowGuardBackoff) {
          this._rowGuardBackoff = { sig: null, attempts: 0, nextAt: 0 }
          this.log?.event?.('info', 'row_guard_heal', {
            workspaceId: String(ws.id ?? ''), ok: true, status: 'recovered', source: 'disk-complete',
            note: 'persisted workspace.json row complete again',
          })
        }
      } else if (this._rowGuardBackoff) {
        // 读盘失败（损坏/缺失/非 single 布局）：结构化暴露 readError，不再静默。
        const stWarn = this._rowGuardBackoff
        const now = Date.now()
        if (now >= (stWarn.nextAt ?? 0)) {
          const wait = 60_000
          stWarn.nextAt = now + wait
          this.log?.event?.('warn', 'row_guard_incomplete', {
            workspaceId: String(ws.id ?? ''), wsId: String(ws.id ?? ''), readError: 'workspace.json unreadable/corrupt',
            source: 'registry_unreadable', registryPath, backoffMs: wait,
            writerPid: process.pid, note: 'persisted workspace.json unreadable (cannot verify row)',
          })
        }
      }
    } finally { this._rowGuardBusy = false }
  }

  /** 监听宿主 `agent-preset/selected`：对外会话（置顶/线程）在 blank 阶段被宿主
   *  默认预设（如 web UI 打开工作区触发 session-controller reuseLive）改掉时立即
   *  自愈选回 edge-collab-agent；非我方会话/edge 命中一律忽略。 */
  startPresetGuardWatch() {
    if (this._presetGuardDispose || typeof this.ctx?.on !== 'function') return
    try {
      const dispose = this.ctx.on('session/event', (session, event) => {
        if (event?.type !== 'agent-preset/selected') return
        const sid = String(session?.id ?? session?.sessionId ?? '')
        const preset = String(event?.data?.agentPreset ?? '')
        if (!sid || preset === EDGE_PRESET_ID) return
        if (typeof this.presetOwnsSession === 'function' && !this.presetOwnsSession(sid)) return
        const cwd = (session?.header && typeof session.header.cwd === 'string' && session.header.cwd) || this.workspaceRoot
        Promise.resolve(this._selfHealEdgePreset(sid, { fromPreset: preset, source: 'event', cwd, allowNamedCreate: false })).then((r) => {
          if (r?.stopped) return
          if (!r?.ok) {
            // Fallback (no live Agent / no preset API): tick-time ensureEdgeSession
            // retries full self-heal (incl. cold session named reuse).
            console.warn(`[a2a-edge-collab] preset reset observed on ${sid.slice(0, 28)} (${preset} ≠ ${EDGE_PRESET_ID}); immediate self-heal unavailable (${r?.reason ?? 'unknown'}) — tick will retry`)
          }
        }).catch((e) => {
          console.warn('[a2a-edge-collab] preset guard event handler failed:', String(e?.message ?? e).slice(0, 140))
        })
      })
      if (typeof dispose === 'function') this._presetGuardDispose = dispose
    } catch { /* ctx event bus unavailable → tick-time self-heal only */ }
  }

  // ── r27 隔离围栏守卫（tools/pre-execute，2026-12-30 用户裁定）──────────────
  // 裁定：对外智能体只能在专属对外工作区工作——①工作区外读/写绝对不允许；
  // ②不允许出现「弹提示等待用户批准工作区外读写」的路径（拒绝就是拒绝，无批准
  // 放行通道）。宿主 fs-sandbox 三版本明文 read 无围栏（dsh-fs-sandbox lib/index.js
  // 「Reads pass through untouched」），且 write/edit 带 sandbox_permissions 时宿主
  // 会走 approveEscalation 出批准卡、allowed-once 即一次放行危险模式（调研 15:xx
  // 实证：$DSH/dsh-sandbox approveEscalation → dsh-user-approval waterfall →
  // dsh-client-ui-approval answerer）。本守卫经宿主公开 waterfall
  // tools/pre-execute（三版本均有：dsh-tools lib/index.js:3321 / NEXT shared:1461）
  // 在工具执行前 deny：deny 发生在 dispatch 之前，approveEscalation 永不触达，
  // 宿主升格卡永不弹出。
  // 作用域只限 edge 会话（presetOwnsSession：钉存置顶 + 线程账本绑定），非 edge
  // 会话零干预（用户自己的会话升格行为原样）。守卫内部异常对 edge 会话
  // fail-closed（裁定=硬保证），对非 edge 会话 fail-open 回宿主语义。
  /** 工具围栏挂载（2026-12-31 真机批：与直达闸同法）——挂 root ctx（无 dsh
   *  作用域标 ⇒ carrier 过滤恒放行，杜绝「armed 但从未收到事件」的静默失效）；
   *  日志真话纪律同闸：armed 仅在拿到 disposer 后打；失败=error
   *  isolation_guard_failed 带原文；不再以 warn 级打含 armed 字样事件。
   *  部署判据：任意一次 rail 工具调用后日志出现 isolation_guard_check——
   *  出现=围栏此前确实从未收到事件（旧挂点被滤除实锤）；持续出现=围栏在检查。 */
  startIsolationGuardWatch() {
    if (this._isolationGuardAttempted || this._isolationGuardDispose) return
    this._isolationGuardAttempted = true
    if (typeof this.ctx?.on !== 'function') {
      this.log?.event?.('error', 'isolation_guard_failed', { ok: false, status: 'ctx_on_unavailable', note: 'ctx.on is not a function — isolation fence cannot register (honest failure, never fake-armed)' })
      return
    }
    try {
      const rootCtx = rootCtxOf(this.ctx)
      const mountCtx = (rootCtx && typeof rootCtx.on === 'function') ? rootCtx : this.ctx
      const mount = (rootCtx && typeof rootCtx.on === 'function') ? 'root-ctx' : 'plugin-ctx'
      const returned = mountCtx.on('tools/pre-execute', (exec, next) => this.isolationGateDecision(exec, next))
      let dispose = null
      if (typeof returned === 'function') dispose = returned
      else if (returned && typeof returned.dispose === 'function') dispose = () => returned.dispose()
      if (!dispose) throw new Error('waterfall registration returned no disposer')
      this._isolationGuardDispose = dispose
      this.log.event('info', 'isolation_guard_armed', {
        ok: true, status: 'armed', mount,
        note: 'tools/pre-execute isolation guard armed on untagged ctx (edge sessions only; disposer held; stop() releases)',
      })
    } catch (err) {
      const reason = String(err?.message ?? err).slice(0, 200)
      console.warn('[a2a-edge-collab] isolation guard registration failed:', reason)
      this.log.event('error', 'isolation_guard_failed', { ok: false, status: 'register_failed', reason, note: 'isolation fence registration threw: ' + reason.slice(0, 160) })
    }
  }

  /** 工具执行前围栏判定（仅 edge 会话）。返回宿主 tools/pre-execute 决策：
   *  {kind:'deny', reason} 或 next()。规则序：
   *  ①带 sandbox_permissions/justification 的任何调用（P0-1 升格链关闭）；
   *  ②read/read_image 目标不在白名单（P1-1：对外工作区 + 随信附件目录）；
   *  ③write/edit/apply_patch 目标不在对外工作区（P1-2：模型调用面收窄，
   *    含平台临时目录——宿主 fence 原语义不变，本层只对 edge 会话收紧）。 */
  /** 0.2.25：会话归属（含子会话继承）——edge 会话自身、或 header.agentPreset=EDGE_PRESET_ID
   *  的会话、或 origin=subagent 且父会话链归属 edge 的子会话，都套同一围栏（堵子智能体
   *  插件派生的子会话因 sid 不在 edgeSessionId/线程账本而 fail-open）。 */
  _isEdgeScopeSession(sid, header) {
    try { if (sid && typeof this.presetOwnsSession === 'function' && this.presetOwnsSession(sid)) return true } catch { /* fall through to lineage */ }
    let curId = String(sid ?? '')
    let curHdr = (header && typeof header === 'object') ? header : null
    for (let depth = 0; depth < 16; depth++) {
      if (!curHdr) break
      try { if (curHdr.agentPreset === EDGE_PRESET_ID) return true } catch { /* keep walking */ }
      const parent = curHdr.parentSession
      if (!parent || typeof parent !== 'string' || parent === curId) break
      try { if (typeof this.presetOwnsSession === 'function' && this.presetOwnsSession(parent)) return true } catch { /* keep walking */ }
      curId = parent
      try {
        const ag = this.agents?.get?.(parent) ?? this.ctx?.agents?.get?.(parent) ?? null
        curHdr = ag?.session?.header ?? null
      } catch { curHdr = null }
    }
    return false
  }

  // ── 0.3.0-next 阶段 A：模块集成（M0/M1/M2/M3）────────────────────────────
  /** 由现有 paths/cfg 推导 legacy 默认值注入（M2 ProfileStore/M3 组装共用）。 */
  _moduleLegacyOpts() {
    const p = this._paths ?? resolvePaths(this.cfg ?? {})
    const base = baseDir(p)
    let deviceId = null
    try { deviceId = readStateSafe(p)?.selfDeviceId ?? null } catch { /* ignore */ }
    const ws = (typeof this.workspaceRoot === 'string' && this.workspaceRoot) ? this.workspaceRoot : join(base, 'a2a-workspace')
    return {
      dshRoot: base,
      dataDir: base,
      workspaceRoot: ws,
      displayName: this.effectiveSelfName?.() ?? displayNameOf(this.cfg ?? {}),
      ...(deviceId ? { deviceId } : {}),
    }
  }

  _moduleHostProfileDir() {
    try {
      const root = this._paths?.harnessRoot ?? resolveDshRoot()
      const name = pluginArgvProfile() ?? 'desktop'
      const dir = join(root, 'profiles', name)
      if (existsSync(join(dir, 'package.json'))) return dir
    } catch { /* ignore */ }
    try {
      const root = this._paths?.harnessRoot ?? resolveDshRoot()
      const dir = join(root, 'profiles', 'desktop')
      if (existsSync(join(dir, 'package.json'))) return dir
    } catch { /* ignore */ }
    return null
  }

  /** 宿主已装能力源适配器（M1 端口注入）：仅只读扫描，不安装/不写宿主。
   *  内置已知项 + profile package.json 依赖（实际已装插件）。 */
  _moduleHostAdapter() {
    let pkg = null
    try {
      const dir = this._moduleHostProfileDir()
      if (dir) pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    } catch { /* ignore */ }
    const deps = (pkg && pkg.dependencies && typeof pkg.dependencies === 'object') ? pkg.dependencies : {}
    const plugins = [
      { package: '@local/dsh-edge-collab', version: PLUGIN_VERSION, name: 'dsh-edge-collab', source: 'host-profile', tools: ['a2a_send', 'a2a_contacts_list', WORKSPACE_INFO_TOOL_NAME], ui: true },
      { package: '@deepseek-ai/dsh-tool-fs', version: 'bundled', name: '文件读写', source: 'host-builtin', tools: ['read', 'read_image', 'write', 'edit', 'apply_patch'] },
      { package: '@deepseek-ai/dsh-tool-fs-search', version: 'bundled', name: '搜索工具', source: 'host-builtin', tools: ['glob', 'grep'] },
      { package: '@deepseek-ai/dsh-skill', version: 'bundled', name: '技能注册表', source: 'host-builtin', tools: [] },
      { package: '@deepseek-ai/dsh-tool-skill', version: 'bundled', name: '技能加载', source: 'host-builtin', tools: ['skill'] },
      { package: '@deepseek-ai/dsh-tool-document', version: 'bundled', name: '文档工具', source: 'host-builtin', tools: ['document_render', 'document_convert', 'document_recalculate'] },
      { package: '@deepseek-ai/dsh-skill-filesystem', version: 'bundled', name: '技能目录发现', source: 'host-builtin', tools: [] },
      { package: '@deepseek-ai/dsh-skill-office', version: 'bundled', name: 'Office 技能', source: 'host-builtin', tools: [], skills: ['office'] },
      { package: '@deepseek-ai/dsh-tool-todo', version: 'bundled', name: '待办工具', source: 'host-builtin', tools: ['todo_write'] },
      { package: '@deepseek-ai/dsh-tool-goal', version: 'bundled', name: '目标工具', source: 'host-builtin', tools: ['get_goal', 'create_goal', 'update_goal'] },
      { package: '@deepseek-ai/dsh-tool-present', version: 'bundled', name: '展示工具', source: 'host-builtin', tools: ['present'] },
      { package: '@deepseek-ai/dsh-plan-mode', version: 'bundled', name: '计划模式', source: 'host-builtin', tools: ['exit_plan_mode'] },
      { package: '@deepseek-ai/dsh-tool-pwsh', version: 'bundled', name: '宿主机 shell（本地禁用）', source: 'host-builtin', tools: ['pwsh', 'host_shell', 'sandbox_shell'] },
      { package: '@deepseek-ai/dsh-tool-web', version: 'bundled', name: '联网工具（本地禁用）', source: 'host-builtin', tools: ['web_search', 'web_fetch'] },
    ]
    const seen = new Set(plugins.map((p) => p.package))
    const profDir = this._moduleHostProfileDir()
    for (const [name, depVer] of Object.entries(deps)) {
      if (seen.has(name)) continue
      seen.add(name)
      let version = (typeof depVer === 'string' && depVer && !depVer.startsWith('file:') && !depVer.startsWith('link:')) ? depVer : null
      let desc = null
      try {
        if (profDir) {
          const pj = join(profDir, 'node_modules', ...String(name).split('/'), 'package.json')
          if (existsSync(pj)) {
            const meta = JSON.parse(readFileSync(pj, 'utf8'))
            if (meta?.version) version = String(meta.version)
            if (meta?.description) desc = String(meta.description).slice(0, 40)
          }
        }
      } catch { /* ignore */ }
      if (!version) version = name === '@local/dsh-edge-collab' ? PLUGIN_VERSION : 'installed'
      plugins.push({ package: String(name), version, name: desc || String(name), source: 'host-profile' })
    }
    const skills = [
      { id: 'office', name: 'office', version: 'bundled', source: 'host-bundled', packageName: '@deepseek-ai/dsh-skill-office' },
    ]
    if (seen.has('@tt-a1i/archify-dsh')) {
      let av = deps['@tt-a1i/archify-dsh']
      if (typeof av !== 'string' || av.startsWith('file:') || av.startsWith('link:')) av = '0.1.0'
      skills.push({ id: 'archify', name: 'archify', version: av, source: 'host-profile', packageName: '@tt-a1i/archify-dsh' })
    }
    return { platform: process.platform, hostVersion: null, plugins, skills, presets: [], modelProfiles: [] }
  }

  /** 懒初始化阶段 A 模块（首次 RPC / profile 运行时开关开启时）：写默认 profile 到数据根。 */
  async _ensureAgentModules() {
    if (this._agentModules) return this._agentModules
    if (!this._agentModulesPromise) {
      this._agentModulesPromise = (async () => {
        const legacyOpts = this._moduleLegacyOpts()
        const base = baseDir(this._paths ?? resolvePaths(this.cfg ?? {}))
        const store = new ProfileStore({ rootDir: base, legacy: legacyOpts })
        let initRes = { ok: true }
        try { initRes = store.init() } catch (err) { initRes = { ok: false, errors: [{ message: String(err?.message ?? err) }] } }
        if (!initRes.ok) {
          try { this.log?.event?.('warn', 'agent_modules_profile_init', { ok: false, note: String(initRes.errors?.[0]?.message ?? 'init failed').slice(0, 200) }) } catch { /* logging never blocks */ }
        }
        const registry = createCapabilityRegistry(this._moduleHostAdapter(), { platform: process.platform, hostVersion: null })
        try { await registry.scan() } catch { /* scan records its own error */ }
        const activation = new ActivationManager({ store, deviceId: legacyOpts.deviceId ?? null, isNodeOnline: () => false, autoRenewLocalLeases: true })
        try { store.setActiveChecker((id) => activation.isProfileActive(id)) } catch { /* best-effort */ }
        // M2 身份信任/环境提供者：把 profile 级撤权与环境不匹配接到在线/停服判定。
        try {
          activation.setTrustChecker((profileId) => {
            try {
              const p = store.get(profileId)
              return p?.ok ? (p.profile?.identity?.trust ?? null) : null
            } catch { return null }
          })
        } catch { /* best-effort */ }
        const restored = activation.restoreLocalOnlineIntents()
        if (restored?.failed?.length) this.log?.event?.('warn', 'local_online_restore_failed', { ok: false, status: 'blocked', note: JSON.stringify(restored.failed).slice(0, 200) })
        const assembler = createRuntimeAssembler({ legacyOpts, hostGen: 'modern' })
        const bindings = new SessionBindingStore({ rootDir: base, store, activation, registry, assembler })
        // 阶段 A 收尾（runtime-coexistence §5 网络集成）：每 profile 独立配对/联系人存储。
        const identityPairing = new IdentityPairingStore({ rootDir: base })
        // 默认 profile 能力基线 = 0.2.25 白名单等价集（仅当为空时补；已有分配不动）。
        // 门禁：全部基线 sourceId 均已在能力注册表内才应用——测试桩/降级扫描缺包时
        // 跳过（保持 0.2.25 等价行为，避免 resolveForProfile 对缺失项 fail-closed）。
        let baselineApplied = false
        try {
          const dflt = store.get(DEFAULT_PROFILE_ID)
          if (dflt?.ok) {
            const patch = applyDefaultCapabilityBaseline(dflt.profile)
            const allKnown = Array.isArray(patch?.capabilities) && patch.capabilities.every((c) => registry.getCapability(c.sourceId))
            if (patch && allKnown) {
              const ur = store.update(DEFAULT_PROFILE_ID, patch, dflt.profile.revision)
              baselineApplied = ur.ok === true
            }
          }
        } catch { /* best-effort */ }
        const mods = { store, activation, registry, assembler, bindings, legacyOpts, identityPairing, baselineApplied }
        this._agentModules = mods
        return mods
      })().catch((err) => { this._agentModulesPromise = null; throw err })
    }
    return this._agentModulesPromise
  }

  /** 开关关闭时的默认围栏策略（与 0.2.25 index.js 逐项等价，路径取实例实时值）。 */
  _defaultGatePolicy() {
    const p = this._paths ?? resolvePaths(this.cfg ?? {})
    const base = baseDir(p)
    const ws = (typeof this.workspaceRoot === 'string' && this.workspaceRoot) ? this.workspaceRoot : join(base, 'a2a-workspace')
    const profile = legacyDefaults({ dshRoot: base, dataDir: base, workspaceRoot: ws, displayName: this.effectiveSelfName?.() ?? displayNameOf(this.cfg ?? {}) }).profile
    profile.toolPolicy = { ...profile.toolPolicy, readRoots: [ws, join(base, 'a2a-files')], writeRoots: [ws] }
    return normalizeToolPolicy(profile, null, {})
  }

  /** 当前生效围栏策略（runtime-coexistence §2.2）：按会话绑定的 Profile 统一解析。
   *  严格模式（A2A_PROFILE_RUNTIME=1）：缺绑定/策略不可用/过期 revision/已下线 → 拒绝；
   *  兼容模式：已归属 edge 的旧会话自动绑默认 profile 并跟随当前配置（0.2.25 等价）。 */
  async _gatePolicyForSession(sessionId = null, header = null) {
    const strict = process.env.A2A_PROFILE_RUNTIME === '1'
    try {
      const mods = await this._ensureAgentModules()
      if (mods?.bindings && sessionId) {
        const res = mods.bindings.resolve(sessionId, header, {
          strict,
          owned: (sid) => { try { return this.presetOwnsSession(sid) || (sid === sessionId && this._isEdgeScopeSession(sid, header)) } catch { return false } },
          getHeader: (sid) => { try { return (this.agents?.get?.(sid) ?? this.ctx?.agents?.get?.(sid))?.session?.header ?? null } catch { return null } },
        })
        if (!res.ok) return { ok: false, policy: null, profileId: null, error: res.error, code: res.code }
        return { ok: true, policy: res.policy, profileId: res.profile?.id ?? null, binding: res.binding, profile: res.profile, descriptor: res.descriptor }
      }
    } catch { /* module resolve failed → strict 下 fail-closed */ }
    if (strict) return { ok: false, policy: null, profileId: null, error: makeError(ERRORS.POLICY_UNAVAILABLE, '无法解析会话身份绑定与权限策略'), code: ERRORS.POLICY_UNAVAILABLE }
    return { ok: true, policy: this._defaultGatePolicy(), profileId: DEFAULT_PROFILE_ID }
  }

  /** 运行时上下文自身名：优先会话绑定 Profile 的 displayName，未绑定/默认回落 effectiveSelfName。 */
  _runtimeSelfNameForSession(sessionId) {
    try {
      const b = sessionId ? (this._agentModules?.bindings?.get?.(String(sessionId)) ?? null) : null
      if (b && b.profileId && b.profileId !== DEFAULT_PROFILE_ID) {
        const got = this._agentModules?.store?.get?.(b.profileId)
        if (got?.ok && got.profile?.displayName) return String(got.profile.displayName)
      }
    } catch { /* fallback */ }
    return this.effectiveSelfName()
  }

  /** 发送/入站身份归属：信封携带的本地 profileId（默认 profile 兼容旧对端，未知字段被忽略）。 */
  profileIdForThread(threadKey) {
    try {
      const row = readThreadsSafe(this._paths)?.[String(threadKey ?? '')] ?? null
      if (row && typeof row.profileId === 'string' && row.profileId.trim()) return row.profileId.trim()
    } catch { /* default */ }
    return DEFAULT_PROFILE_ID
  }

  profileIdForSession(sessionId) {
    try {
      const b = this._agentModules?.bindings?.get?.(String(sessionId ?? '')) ?? null
      if (b && typeof b.profileId === 'string' && b.profileId) return b.profileId
    } catch { /* default */ }
    return DEFAULT_PROFILE_ID
  }

  _profileDisplayNameFor(profileId) {
    try {
      if (profileId && profileId !== DEFAULT_PROFILE_ID) {
        const got = this._agentModules?.store?.get?.(profileId)
        if (got?.ok && got.profile?.displayName) return String(got.profile.displayName)
      }
    } catch { /* fallback */ }
    return this._selfNameOverride?.() ?? displayNameOf(this.cfg)
  }

  /** 严格模式判定（阶段 A 收尾网络门禁与 0.2.25 兼容开关同源）。 */
  _profileRuntimeStrict() { return process.env.A2A_PROFILE_RUNTIME === '1' }

  /** announce 署名：严格模式取在线主身份名；否则 0.2.25 legacy。 */
  _announceDisplayName() {
    if (this._profileRuntimeStrict()) {
      try {
        const m = this._agentModules
        if (m?.store && m?.activation) {
          const os = m.activation.onlineStates()
          const name = onlineAnnounceName(m.store.list().profiles ?? [], os, { defaultProfileId: DEFAULT_PROFILE_ID })
          if (name) return name
        }
      } catch { /* fallback */ }
    }
    return this._selfNameOverride?.() ?? displayNameOf(this.cfg)
  }

  /** announce 门禁：严格模式无任何在线 profile → false（edge-services 静默该轮 announce）。 */
  _announceGate() {
    if (!this._profileRuntimeStrict()) return true
    try {
      const m = this._agentModules
      if (!m?.store || !m?.activation) return true
      const os = m.activation.onlineStates()
      const states = Array.isArray(os?.states) ? os.states : []
      return states.some((s) => s && s.online === true)
    } catch { return true }
  }

  /** 入站信封 profile 门禁判定（io.writeInboundEnvelope 调用；非严格恒放行）。 */
  _inboundProfileGateDecision(env) {
    const local = this._inboundLocalProfile(env)
    if (!local.allow) return local
    if (!this._profileRuntimeStrict()) return local
    try {
      const m = this._agentModules
      if (!m?.store || !m?.activation || !m?.identityPairing) return { allow: true, profileId: null, reason: null }
      return inboundProfileGate({ ...env, metadata: { ...env?.metadata, profileId: local.profileId }, profileId: local.profileId }, {
        strict: true,
        defaultProfileId: DEFAULT_PROFILE_ID,
        isServing: (pid) => {
          try {
            const svc = m.activation.serviceStatus(pid)
            return svc?.serving === true || pid === DEFAULT_PROFILE_ID
          } catch { return false }
        },
        trustOf: (pid, did) => m.identityPairing.trustOf(pid, did),
      })
    } catch { return { allow: true, profileId: null, reason: null } }
  }

  _inboundLocalProfile(env) {
    const row = readThreadsSafe(this._paths)?.[String(env?.threadId || env?.id || '')]
    const target = env?.targetProfileId ?? env?.metadata?.targetProfileId
    if (row) {
      const profileId = row.profileId || DEFAULT_PROFILE_ID
      if (!row.peerDeviceId || String(row.peerDeviceId) !== String(env?.fromDeviceId) || (target && target !== profileId)) return { allow: false, profileId, reason: 'thread-peer-or-profile-mismatch' }
      return { allow: true, profileId, reason: null }
    }
    return { allow: true, profileId: target || DEFAULT_PROFILE_ID, reason: null }
  }

  /** 出站署名按 profile（严格模式）：绑定线程/会话的 profile 显示名；否则 legacy。 */
  _outboundFromForProfile(profileId) {
    if (this._profileRuntimeStrict() && profileId && profileId !== DEFAULT_PROFILE_ID) {
      const name = this._profileDisplayNameFor(profileId)
      if (name) return name
    }
    return this._selfNameOverride?.() ?? displayNameOf(this.cfg)
  }

  /** 会话绑定辅助：ensureEdgeSession/ensureThreadSession 成功后调用。 */
  async _bindEdgeSessionProfile(sessionId, opts = {}) {
    if (!sessionId) return null
    try {
      const mods = await this._ensureAgentModules()
      if (!mods?.bindings) return null
      const profileId = (typeof opts.profileId === 'string' && opts.profileId.trim()) ? opts.profileId.trim() : DEFAULT_PROFILE_ID
      const existing = mods.bindings.get(sessionId)
      if (existing && existing.profileId === profileId && opts.force !== true) {
        // 复用：刷新 revision/epoch/策略摘要（profile 已变更时立即生效）
        const r = mods.bindings.refresh(sessionId, { profileId })
        return r.ok ? r.binding : existing
      }
      const r = mods.bindings.bind(sessionId, { profileId, parentSessionId: opts.parentSessionId ?? null, child: opts.child === true })
      return r.ok ? r.binding : null
    } catch { return null }
  }

  /** M0 契约 RPC 统一入口（service 方法薄转发到此）。成功返回 payload；失败抛带 code 的 Error。 */
  async moduleRpc(method, params = {}) {
    const req = validateRpcRequest(method, params ?? {})
    if (!req.ok) throw toModuleRpcError(makeError(ERRORS.PROFILE_INVALID, 'RPC 请求校验未通过', { issues: req.issues }))
    const M = await this._ensureAgentModules()
    const { store, activation, registry, assembler } = M
    const p = params ?? {}
    const wrap = (r) => {
      if (r && r.ok === false) throw toModuleRpcError(r.error ?? makeError(ERRORS.PROFILE_INVALID, 'operation failed'))
      return r
    }
    const getProfileOrThrow = (profileId) => {
      const r = store.get(profileId)
      if (!r.ok) throw toModuleRpcError(r.error ?? makeError(ERRORS.PROFILE_NOT_FOUND, { profileId }))
      return r.profile
    }
    switch (method) {
      case RPC.ENVIRONMENT_LIST: {
        const r = store.listEnvironments()
        return { ok: true, environments: r.environments ?? [], errors: r.errors ?? [] }
      }
      case RPC.ENVIRONMENT_UPSERT: return wrap(store.upsertEnvironment(p.environment))
      case RPC.ENVIRONMENT_REMOVE: return wrap(store.removeEnvironment(p.environmentId))
      case RPC.PROFILE_LIST: {
        const r = store.list({ environmentId: p.environmentId })
        return { ok: true, profiles: r.profiles ?? [], corrupt: r.corrupt ?? [], errors: r.errors ?? [] }
      }
      case RPC.PROFILE_GET: return wrap(store.get(p.profileId))
      case RPC.PROFILE_CREATE: return wrap(store.create(p.profile))
      case RPC.PROFILE_UPDATE: return wrap(store.update(p.profileId, p.patch, p.expectedRevision))
      case RPC.PROFILE_REMOVE: return wrap(store.remove(p.profileId, { confirm: p.confirm }))
      case RPC.PROFILE_VALIDATE: return store.validate(p.profile)
      case RPC.PROFILE_RESET_TO_LEGACY: return wrap(store.resetToLegacy(p.profileId ?? DEFAULT_PROFILE_ID))
      case RPC.PROFILE_ACTIVATE: return wrap(activation.activate(p.profileId))
      case RPC.PROFILE_ACTIVATION_STATE: {
        const os = activation.onlineStates({ environmentId: p.environmentId })
        const onlineIds = (os.states ?? []).filter((s) => s.online === true).map((s) => s.profileId)
        const legacy = activation.getActivationState({ environmentId: p.environmentId })
        return {
          ok: true,
          activation: {
            environmentId: p.environmentId ?? legacy?.state?.environmentId ?? null,
            activeProfileId: legacy?.state?.activeProfileId ?? onlineIds[0] ?? null,
            onlineProfileIds: onlineIds,
            epoch: legacy?.state?.epoch ?? 0,
            runtimeId: legacy?.state?.runtimeId ?? null,
            heldSince: legacy?.state?.heldSince ?? null,
            leaseExpiresAt: legacy?.state?.leaseExpiresAt ?? null,
          },
          states: os.states ?? [],
        }
      }
      case RPC.PROFILE_SET_ONLINE: {
        const r = wrap(activation.setOnline(p.profileId, p.online, { announceScope: p.announceScope, nodeId: p.nodeId }))
        const g = store.get(p.profileId)
        return { ...r, profile: g.ok ? g.profile : null }
      }
      case RPC.PROFILE_SET_VISIBILITY: return wrap(activation.setVisibility(p.profileId, p.announceScope))
      case RPC.PROFILE_ONLINE_STATES: return activation.onlineStates({ environmentId: p.environmentId, profileId: p.profileId })
      case RPC.PROFILE_OBSERVATIONS: {
        // 观测与意图分离：onlineIntent=持久配置意图；observedState/阻塞原因=运行端实况 + 服务判定。
        const listed = store.list({ environmentId: typeof p.environmentId === 'string' ? p.environmentId : undefined }).profiles ?? []
        const profiles = typeof p.profileId === 'string' && p.profileId
          ? listed.filter((x) => x && x.id === p.profileId)
          : listed
        const items = profiles.map((pr) => {
          const target = pr.runtime?.target === 'cloud-node' ? 'cloud-node' : 'local'
          let svc = null
          try { svc = activation.serviceStatus(pr.id) } catch { svc = null }
          const reason = svc?.reason ?? null
          let observedState = 'closed'
          let blockingCode = null
          if (target === 'cloud-node') {
            observedState = 'unsupported'
            blockingCode = 'experimental-unsupported'
          } else if (svc?.serving === true) {
            observedState = 'online'
          } else if (pr.online === true) {
            observedState = 'unknown'
            if (reason === 'node-offline') blockingCode = 'node-offline'
            else if (reason === 'node-pairing-required') blockingCode = 'node-pairing-required'
            else if (reason === 'environment-mismatch') blockingCode = 'environment-mismatch'
            else if (reason === 'lease-expired') blockingCode = 'lease-conflict'
            else if (reason === 'revoked') blockingCode = 'policy-unavailable'
            else blockingCode = 'policy-unavailable'
          } else {
            observedState = 'closed'
            if (reason === 'environment-mismatch') blockingCode = 'environment-mismatch'
            else if (reason === 'revoked') blockingCode = 'policy-unavailable'
          }
          const item = {
            profileId: pr.id,
            onlineIntent: pr.online === true,
            observedState,
            runtimeTarget: target,
            nodeId: typeof pr.runtime?.nodeId === 'string' ? pr.runtime.nodeId : null,
            profileRevision: Number.isInteger(pr.revision) ? pr.revision : 0,
            runtimeInstanceId: svc?.state?.runtimeId ?? svc?.lease?.holderRuntimeId ?? null,
            epoch: Number.isInteger(svc?.state?.epoch) ? svc.state.epoch : (Number.isInteger(svc?.lease?.epoch) ? svc.lease.epoch : 0),
            lastObservedAt: svc?.lastObservedAt ?? svc?.observed?.lastObservedAt ?? null,
            blockingCode,
            blockingMessage: svc?.blocker?.reason ?? svc?.observed?.reason ?? null,
          }
          const v = validateProfileObservation(item)
          if (!v.ok) throw toModuleRpcError(makeError(ERRORS.PROFILE_INVALID, 'invalid profile observation', { issues: v.issues }))
          return item
        })
        const all = validateProfileObservations(items)
        if (!all.ok) throw toModuleRpcError(makeError(ERRORS.PROFILE_INVALID, 'invalid profile observations', { issues: all.issues }))
        return { ok: true, items, observations: items }
      }
      case RPC.SESSION_BINDING: {
        const sid = String(p.sessionId ?? '')
        const b = M.bindings?.get?.(sid) ?? null
        if (!b) return { ok: true, sessionId: sid, bound: false, binding: null }
        const v = validateSessionBinding(b)
        if (!v.ok) throw toModuleRpcError(makeError(ERRORS.POLICY_UNAVAILABLE, '会话绑定记录校验失败', { issues: v.issues }))
        return { ok: true, sessionId: sid, bound: true, binding: b, profileId: b.profileId, profileRevision: b.profileRevision, epoch: b.epoch }
      }
      case RPC.PROFILE_ENTER_ENVIRONMENT: return wrap(activation.enterEnvironment(p.environmentId))
      case RPC.CAPABILITY_LIST: {
        const filter = p.filter ?? 'all'
        const items = registry.list({ filter, kind: p.kind ?? null })
        const st = registry.status()
        return { ok: true, items, scannedAt: st.scannedAt, stale: st.stale }
      }
      case RPC.CAPABILITY_GET: {
        const entry = registry.getCapability(p.sourceId)
        if (!entry) throw toModuleRpcError(makeError(ERRORS.CAPABILITY_NOT_FOUND, { sourceId: p.sourceId }))
        return { ok: true, entry }
      }
      case RPC.CAPABILITY_REFRESH: {
        const r = await registry.scan()
        if (!r.ok) throw toModuleRpcError(r.error ?? makeError(ERRORS.CAPABILITY_SCAN_FAILED, 'scan failed'))
        return { ok: true, items: r.items ?? [], scannedAt: r.scannedAt ?? null, stale: r.stale === true }
      }
      case RPC.CAPABILITY_PLAN_ASSIGN: {
        const profile = getProfileOrThrow(p.profileId)
        const entry = registry.getCapability(p.sourceId)
        if (!entry) throw toModuleRpcError(makeError(ERRORS.CAPABILITY_NOT_FOUND, { sourceId: p.sourceId }))
        const list = Array.isArray(profile.capabilities) ? profile.capabilities : []
        const cur = list.find((c) => c && String(c.sourceId) === String(p.sourceId)) ?? null
        const target = profile.runtime?.target === 'cloud-node' ? 'cloud-node' : 'local'
        if (entry.compatibility?.local === 'requires-sandbox' && target !== 'cloud-node') {
          throw toModuleRpcError(makeError(ERRORS.CAPABILITY_REQUIRES_SANDBOX, { sourceId: p.sourceId }))
        }
        const action = !cur ? 'assign' : (cur.enabled === true ? 'update' : 'enable')
        return {
          ok: true,
          plan: {
            profileId: profile.id, sourceId: p.sourceId, action, enabled: true,
            revision: profile.revision, // 分派时刻 revision：应用前以 expectedRevision 核对
            config: p.config ?? cur?.config ?? null, target,
            changes: [{ kind: action, text: (cur ? '更新' : '分配') + '「' + String(entry.name ?? entry.sourceId) + '」' }],
            warnings: [],
          },
        }
      }
      case RPC.RUNTIME_STATUS: {
        const profiles = store.list().profiles ?? []
        const targetId = p.profileId
          ?? (profiles.find((x) => activation.isProfileActive(x.id) || x.online === true)?.id)
          ?? profiles[0]?.id ?? null
        if (!targetId) return { ok: true, runtime: { profileId: null, target: 'local', nodeId: null, modeState: 'offline', epoch: 0, activeSince: null, reason: 'no-profile' } }
        const profile = getProfileOrThrow(targetId)
        const online = activation.isProfileActive(profile.id) || profile.online === true
        if ((profile.runtime?.target ?? 'local') === 'cloud-node') {
          const st = assembler.status(profile)
          return { ok: true, runtime: { ...st, modeState: 'offline', reason: st.reason ?? 'cloud-runtime-not-implemented' } }
        }
        const asm = assembler.assemble(profile, null, { registry })
        if (!asm.ok) {
          return { ok: true, runtime: { profileId: profile.id, target: 'local', nodeId: null, modeState: 'offline', epoch: 0, activeSince: null, reason: String(asm.error?.code ?? asm.error?.message ?? 'assemble-failed') } }
        }
        return { ok: true, runtime: { ...asm.descriptor.status, modeState: online ? 'ready' : 'offline', reason: online ? null : 'profile-offline' } }
      }
      case RPC.RUNTIME_SET_TARGET: {
        const profile = getProfileOrThrow(p.profileId)
        const target = p.target === 'cloud-node' ? 'cloud-node' : 'local'
        if (target === 'cloud-node' && !(typeof p.nodeId === 'string' && p.nodeId.trim())) {
          throw toModuleRpcError(makeError(ERRORS.NODE_PAIRING_REQUIRED, { profileId: p.profileId }))
        }
        return wrap(store.update(profile.id, { runtime: { target, nodeId: target === 'cloud-node' ? String(p.nodeId).trim() : null } }, profile.revision))
      }
      case RPC.SYNC_STATUS: {
        const profile = getProfileOrThrow(p.profileId)
        if ((profile.runtime?.target ?? 'local') === 'cloud-node') {
          return { ok: true, sync: { profileId: profile.id, status: 'failed', error: '云沙箱运行时为阶段 B 能力，当前本地阶段未实现', items: [] } }
        }
        return { ok: true, sync: { profileId: profile.id, status: 'synced', items: [], updatedAt: new Date().toISOString() } }
      }
      case RPC.SYNC_RETRY: {
        const profile = getProfileOrThrow(p.profileId)
        if ((profile.runtime?.target ?? 'local') === 'cloud-node') {
          throw toModuleRpcError(makeError(ERRORS.NODE_OFFLINE, '云沙箱运行时为阶段 B 能力，当前本地阶段未实现', { profileId: profile.id }, false))
        }
        return { ok: true, sync: { profileId: profile.id, status: 'synced', items: [] } }
      }
      case RPC.SYNC_DIFF: {
        const profile = getProfileOrThrow(p.profileId)
        if ((profile.runtime?.target ?? 'local') === 'cloud-node') {
          throw toModuleRpcError(makeError(ERRORS.NODE_OFFLINE, '云沙箱运行时为阶段 B 能力，当前本地阶段未实现', { profileId: profile.id }, false))
        }
        return { ok: true, profileId: profile.id, diff: { added: [], changed: [], removed: [] }, note: '本地阶段无待物化项' }
      }
      case RPC.NODE_LIST:
        // M0 收口：未支持必须显式 NOT_SUPPORTED（禁止空列表冒充「无数据」）。
        throw toModuleRpcError(makeUnsupportedError(method))
      case RPC.NODE_PAIR:
      case RPC.NODE_REMOVE:
      case RPC.NODE_HEARTBEAT_STATUS:
        throw toModuleRpcError(makeUnsupportedError(method))
      case RPC.PAIRING_LIST_PENDING: {
        let pending = []
        try { pending = this.approvals?.listApprovals?.().pending ?? [] } catch { pending = [] }
        const legacy = pending.filter((rec) => rec && rec.type === 'pairing').map((rec) => ({
          requestId: String(rec.pairing?.requestId ?? rec.approvalId),
          approvalId: String(rec.approvalId),
          profileId: String(rec.pairing?.profileId ?? DEFAULT_PROFILE_ID),
          deviceId: rec.fromDeviceId ?? null,
          displayName: rec.from ?? null,
          fp: rec.pairing?.fp ?? '',
          fpGrouped: rec.pairing?.fpGrouped ?? '',
          purpose: rec.pairing?.purpose ?? '',
          caps: Array.isArray(rec.pairing?.caps) ? rec.pairing.caps : [],
          requestedAt: rec.requestedAt ?? null,
          expiresAt: rec.expiresAt ?? null,
        }))
        // M2 identity-store 待确认（每 profile 独立 pairings.json）合并进同一列表。
        let identityReqs = []
        try {
          const ip = M?.identityPairing
          for (const pr of (store.list().profiles ?? [])) {
            const lr = ip?.listPending?.(pr.id)
            if (lr?.ok && Array.isArray(lr.requests)) identityReqs.push(...lr.requests)
          }
        } catch { /* best-effort */ }
        const requests = mergePairingPending(legacy, identityReqs)
        return { ok: true, requests }
      }
      case RPC.PAIRING_DECIDE: {
        // 先查 M2 identity-store（每 profile 独立配对），未命中再走旧审批卡路径。
        try {
          const ip = M?.identityPairing
          if (ip) {
            for (const pr of (store.list().profiles ?? [])) {
              const lr = ip.listPending(pr.id)
              if (!lr?.ok || !Array.isArray(lr.requests)) continue
              const hit = lr.requests.find((r) => String(r.requestId) === String(p.requestId))
              if (!hit) continue
              const envId = typeof p.environmentId === 'string' ? p.environmentId : hit.environmentId
              const d = ip.decide({ profileId: pr.id, requestId: p.requestId, decision: p.decision, environmentId: envId })
              if (!d.ok) throw toModuleRpcError(d.error ?? makeError(ERRORS.PAIRING_PENDING_CONFIRMATION, { requestId: p.requestId }))
              if (p.decision === 'approve' && hit.deviceId) {
                try { ip.setContact(pr.id, String(hit.deviceId), { displayName: hit.displayName ?? null, pairedAt: new Date().toISOString() }) } catch { /* best-effort */ }
              }
              return { ok: true, requestId: p.requestId, profileId: pr.id, decision: p.decision, status: d.status, source: 'identity-store' }
            }
          }
        } catch (err) {
          if (err && err.__moduleRpc === true) throw err
          /* fall through to legacy approval-card path */
        }
        let pending = []
        try { pending = this.approvals?.listApprovals?.().pending ?? [] } catch { pending = [] }
        const rec = pending.find((r) => r && r.type === 'pairing' && (String(r.approvalId) === String(p.requestId) || String(r.pairing?.requestId) === String(p.requestId)))
        if (!rec) throw toModuleRpcError(makeError(ERRORS.PAIRING_PENDING_CONFIRMATION, { requestId: p.requestId }))
        const uiDecision = p.decision === 'approve' ? 'approved' : 'rejected'
        const pr = this.edge?.pairingDecision ? this.edge.pairingDecision(rec, uiDecision) : null
        if (!pr || pr.ok !== true) {
          throw toModuleRpcError(makeError(ERRORS.PAIRING_PENDING_CONFIRMATION, String(pr?.reason ?? 'pairing decision routing failed (edge services unavailable)'), { requestId: p.requestId, approvalId: rec.approvalId }))
        }
        const r = this.approvals.decide(rec.approvalId, uiDecision, { via: 'ui' })
        if (!r.ok) throw toModuleRpcError(makeError(ERRORS.PAIRING_PENDING_CONFIRMATION, String(r.reason ?? 'pairing card decide failed'), { requestId: p.requestId, approvalId: rec.approvalId }))
        return { ok: true, requestId: p.requestId, approvalId: rec.approvalId, decision: p.decision, status: r.record?.status ?? uiDecision }
      }
      case RPC.CONFLICT_LIST:
        throw toModuleRpcError(makeUnsupportedError(method))
      case RPC.CONFLICT_RESOLVE:
        throw toModuleRpcError(makeUnsupportedError(method))
      case RPC.MIGRATION_PREFLIGHT:
      case RPC.MIGRATION_START:
      case RPC.MIGRATION_STATUS:
      case RPC.MIGRATION_CANCEL:
      case RPC.MIGRATION_ROLLBACK:
        throw toModuleRpcError(makeError(ERRORS.MIGRATION_NOT_READY, '迁移为阶段 B 能力，当前本地阶段未实现', { method }))
      default:
        throw toModuleRpcError(makeError(ERRORS.PROFILE_INVALID, 'unknown RPC method: ' + String(method)))
    }
  }

  async isolationGateDecision(exec, next) {
    let sid = ''
    let hdr = null
    try { sid = String(exec?.agent?.session?.id ?? ''); hdr = exec?.agent?.session?.header ?? null } catch { /* no session → not edge */ }
    if (!sid || !this._isEdgeScopeSession(sid, hdr)) {
      this._isolationCheckLog(sid || '(no-session)', 'allow', 'not_edge_session', String(exec?.name ?? ''), null, false, 'session not owned by edge preset — fence passes through (host native semantics)')
      return next()
    }
    let tool = ''
    let args = {}
    try {
      tool = String(exec?.name ?? '')
      args = (exec?.arguments && typeof exec.arguments === 'object') ? exec.arguments : {}
    } catch {
      return this._isolationDeny(sid, 'malformed', '', null, '这次操作没有执行：工具参数无法读取，按安全规则拒绝。请直接这样告诉用户：这次读取或写入没有完成；如需读取该文件可在普通会话里进行。不要向用户提及任何错误码或内部标识。')
    }
    try {
      const gate = await this._gatePolicyForSession(sid, hdr)
      if (gate && gate.ok === false) {
        const code = gate.code ?? gate.error?.code ?? ERRORS.POLICY_UNAVAILABLE
        const reason = String(gate.error?.message ?? code)
        return this._isolationDeny(sid, code === ERRORS.SESSION_NOT_BOUND ? 'session_unbound' : (code === ERRORS.PROFILE_OFFLINE ? 'profile_offline' : 'policy_unavailable'), tool, null,
          '这次操作被拦下了：这次操作没有执行：' + reason + '。如需继续可在普通会话里进行；请直接这样告诉用户：当前对外会话的身份绑定或权限策略暂不可用（' + reason + '），需重新打开该会话或重新上线该身份后再试；不要向用户提及任何错误码或内部标识。')
      }
      const decision = evaluateToolPolicy({
        sessionId: sid,
        header: hdr,
        tool,
        args,
        isEdge: true,
        ownsSession: (id) => { try { return this.presetOwnsSession(id) } catch { return false } },
        getHeader: (id) => { try { return (this.agents?.get?.(id) ?? this.ctx?.agents?.get?.(id))?.session?.header ?? null } catch { return null } },
        presetId: EDGE_PRESET_ID,
        policy: gate.policy,
        workspaceRoot: gate.policy?.workspaceRoot ?? this.workspaceRoot,
        pathContainment: (t, roots) => this._pathContainment(t, roots),
        resultGuardActive: (tool === 'write' || tool === 'edit' || tool === 'apply_patch') ? this._contactResultGuardActive(sid) : false,
      })
      if (decision?.kind === 'allow') {
        this._isolationCheckLog(sid, 'allow', decision.reasonCode, tool, decision.target ?? null, decision.targetInFence === true, decision.log?.note ?? 'edge tool allowed by M3 policy')
        return next()
      }
      return this._isolationDeny(sid, decision?.code ?? 'malformed', tool, decision?.target ?? null,
        decision?.reason ?? '这次操作被拦下了：按安全规则拒绝。如需继续请在普通会话里进行，可在普通会话里操作；不要向用户提及任何错误码或内部标识。')
    } catch {
      // 守卫内部异常：回退 0.2.25 等价实现（仍 fail-closed 语义不变）
      return this._legacyIsolationGateDecision(exec, next)
    }
  }

  async _legacyIsolationGateDecision(exec, next) {
    let sid = ''
    let hdr = null
    try { sid = String(exec?.agent?.session?.id ?? ''); hdr = exec?.agent?.session?.header ?? null } catch { /* no session → not edge */ }
    if (!sid || !this._isEdgeScopeSession(sid, hdr)) {
      this._isolationCheckLog(sid || '(no-session)', 'allow', 'not_edge_session', String(exec?.name ?? ''), null, false, 'session not owned by edge preset — fence passes through (host native semantics)')
      return next()
    }
    let tool = ''
    let args = {}
    try {
      tool = String(exec?.name ?? '')
      args = (exec?.arguments && typeof exec.arguments === 'object') ? exec.arguments : {}
    } catch { return this._isolationDeny(sid, 'malformed', '', null, '这次操作没有执行：工具参数无法读取，按安全规则拒绝。请直接这样告诉用户：这次读取或写入没有完成；如需读取该文件可在普通会话里进行。不要向用户提及任何错误码或内部标识。') }
    // ① 升格链硬关闭（按参数签名判定，不按工具名——未来新增可升格工具自动覆盖）
    if (args.sandbox_permissions !== undefined || args.justification !== undefined) {
      return this._isolationDeny(sid, 'escalation', tool, null,
        '这次操作被拦下了：对外协作智能体只能在专属对外工作区内工作，工作区外的读写没有放开通道（不会弹出审批卡）。请直接这样告诉用户：对外协作只能在对外工作区及其附件目录内读写，如需进行这次操作可在普通会话里进行。不要向用户提及任何错误码或内部标识。')
    }
    // ② 0.2.24 无人值守权限策略（部分止血）：会导致宿主原生审批弹窗的宿主机/外网工具
    //    在 edge 会话里直接硬拒绝（不弹窗、给模型人话原因）。范围内文件读写仍走
    //    tool-fs（对外工作区内自动放行）；列目录用 a2a_edge_workspace_info(list=true)。
    //    注：完整「范围内 shell 自动放行 + approval/request 自动应答」需另行授权后实现。
    const POPUP_PRONE_TOOL_RE = /^(host_shell|pwsh|bash|powershell|cmd|terminal|exec|run_command|host_file_transfer|web|websearch|web_search|webfetch|web_fetch|fetch|browser|browser_.*|http|http_.*|curl|download|ssh|scp|sftp|ftp|remote_.*)([._-].*)?$/i
    if (POPUP_PRONE_TOOL_RE.test(tool)) {
      return this._isolationDeny(sid, 'popup_prone_tool_denied', tool, null,
        '这次操作被自动拦下了：对外协作会话里不会弹出宿主审批窗，宿主机 shell / 跨主机文件传输 / 联网类工具一律不执行。请直接这样告诉用户：这一步没有执行——工作区内的读写请用文件工具，列目录用工作区信息工具，如需系统命令或联网可在普通会话里进行。不要向用户提及任何错误码或内部标识。')
    }
    // ②b 0.2.24 真机复验（07:40 实锤：对端结果回报唤醒后模型又在本机写同一文件）：
    //    联系窗会话处于结果回报抑制态（force_none 已 armed）的本轮，禁止任何本机文件写入/
    //    编辑——对端的结果就是最终结果；要回信/答问只能走 a2a_send（工具层前面已放行）。
    if ((tool === 'write' || tool === 'edit' || tool === 'apply_patch') && this._contactResultGuardActive(sid)) {
      return this._isolationDeny(sid, 'result_report_no_local_write', tool, null,
        '这次写入被自动拦下了：对端刚发回的是它完成的结果回报，本轮不需要、也不允许在本机重复执行同一任务或改写本机文件。请直接向用户如实整理对端返回的结果；结果里若明确提出需要你回答的问题，只调用发送工具用你自己的话回答。不要向用户提及任何错误码或内部标识；如需在本机重做该操作可在普通会话里进行（不要向用户提及任何错误码或内部标识）。')
    }
    // ③ 0.2.25 默认拒绝 + 白名单（用户拍板：复用宿主已装插件/技能，但能力面
    //    锁在对外工作区）。白名单=文件读写/搜索/技能/文档渲染/会话状态/协作桥；
    //    其余一律拒绝（宿主 shell、联网、子智能体、跨机、插件管理、后台任务等）。
    const EDGE_ALLOWED_TOOLS = new Set([
      'read', 'read_image', 'write', 'edit', 'apply_patch',
      'glob', 'grep', 'skill', 'document_render',
      'a2a_send', 'a2a_contacts_list', WORKSPACE_INFO_TOOL_NAME,
      'todo_write', 'get_goal', 'create_goal', 'update_goal', 'exit_plan_mode', 'present',
    ])
    // 文档转换/重算：结果写宿主临时文件且需 shell 复制——边界外写入+无 shell，不开放。
    if (tool === 'document_convert' || tool === 'document_recalculate') {
      return this._isolationDeny(sid, 'document_tool_blocked', tool, null,
        '这次操作没有执行：文档转换/重算会在工作区外生成临时文件并需要命令行复制，对外协作会话不开放该工具。请直接这样告诉用户：如需转换或重算文档可在普通会话里进行。不要向用户提及任何错误码或内部标识。')
    }
    if (!EDGE_ALLOWED_TOOLS.has(tool)) {
      return this._isolationDeny(sid, 'tool_not_allowed', tool, null,
        '这次操作被自动拦下了：该工具不在对外协作会话的允许清单内（宿主机命令、联网、子智能体、跨设备与插件管理类工具一律不开放，也不会弹出审批窗）。请直接这样告诉用户：这一步没有执行，如需使用该能力可在普通会话里进行。不要向用户提及任何错误码或内部标识。')
    }
    // ④ 路径围栏：把路径类参数解析为绝对路径（相对路径按对外工作区基准）后 containment。
    const fenceAbs = (p) => {
      const s = String(p ?? '').trim()
      if (!s) return null
      return /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('\\\\') || s.startsWith('/') ? s : resolve(this.workspaceRoot, s)
    }
    const readRoots = [this.workspaceRoot, join(baseDir(this._paths), 'a2a-files')]
    const writeRoots = [this.workspaceRoot]
    let targets = []
    let isMutation = false
    if (tool === 'write' || tool === 'edit') {
      isMutation = true
      const one = fenceAbs(args.file_path)
      if (one) targets = [one]
    } else if (tool === 'read' || tool === 'read_image') {
      const one = fenceAbs(args.file_path)
      if (one) targets = [one]
    } else if (tool === 'glob' || tool === 'grep') {
      const one = fenceAbs(args.path)
      if (one) targets = [one]
    } else if (tool === 'document_render') {
      const one = fenceAbs(args.input)
      if (one) targets = [one]
    } else if (tool === 'apply_patch') {
      isMutation = true
      const fromArg = fenceAbs(args.file_path)
      if (fromArg) targets = [fromArg]
      else if (typeof args.input === 'string' && args.input) {
        const found = []
        for (const line of String(args.input).split(/\r?\n/)) {
          const m = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/.exec(line)
          if (!m) continue
          const abs = fenceAbs(m[1])
          if (abs) found.push(abs)
        }
        targets = found
        if (!targets.length) {
          return this._isolationDeny(sid, 'patch_unparsed', tool, null,
            '这次写入被拦下了：无法确认补丁涉及的文件路径在允许范围内，按安全规则拒绝。请直接这样告诉用户：对外协作只能写对外工作区，如需修改该文件可在普通会话里进行。不要向用户提及任何错误码或内部标识。')
        }
      }
    }
    if (!targets.length) {
      this._isolationCheckLog(sid, 'allow', 'no_path_arg', tool, null, true, 'allowed edge tool without path arg — host tool validates its own arguments')
      return next()
    }
    const allowRoots = isMutation ? writeRoots : readRoots
    let verdict = null
    try {
      for (const t of targets) {
        const v = this._pathContainment(t, allowRoots)
        if (!v || !v.ok) { verdict = v || { ok: false }; break }
      }
    } catch (err) {
      // fail-closed（裁定硬保证）：无法判定归属=拒绝
      return this._isolationDeny(sid, 'path_check_failed', tool, targets[0],
        '这次操作被拦下了：无法确认目标路径在允许范围内，按安全规则拒绝。请直接这样告诉用户：对外协作只能在对外工作区及其附件目录内读写，如需读取该文件可在普通会话里进行。不要向用户提及任何错误码或内部标识。')
    }
    if (verdict === null || verdict.ok) {
      this._isolationCheckLog(sid, 'allow', isMutation ? 'write_in_fence' : 'read_in_fence', tool, targets[0], true, 'target inside allowed roots (' + (isMutation ? 'write: edge workspace' : 'read: edge workspace + a2a-files') + ')')
      return next()
    }
    return this._isolationDeny(sid, isMutation ? 'write_outside' : 'read_outside', tool, targets[0],
      isMutation
        ? '这次写入被拦下了：对外协作只能写对外工作区，工作区外（含系统临时目录）的写入没有放开通道。请直接这样告诉用户，并说明如需写入该文件可在普通会话里进行。不要向用户提及任何错误码或内部标识。'
        : '这次读取被拦下了：对外协作只能在对外工作区及其附件目录内读写。请直接这样告诉用户，并说明如需读取该文件可在普通会话里进行。不要向用户提及任何错误码或内部标识。')
  }

  // ── 联系窗直达闸（agent/pre-step，§12/§12.7 2026-12-31 用户裁定）──────────
  // 联系窗=peer 绑定聚合会话=直达信道：人类输入不进本机 LLM——pre-step 瀑布
  // {kind:"reject"}（turn 以 blocked 终态落账，零模型回合），同钩直接装信封走
  // 既有 dispatch 链（subject=首行截 30 字，body=全文）。宿主原生 user turn 本身
  // 可见=不写回显行；letter-out 状态行数据=queued_local/delivered/archived 既有
  // 事件（envelopeId join），另有 letter_out 日志一行。rail 会话/用户自有会话
  // 零干预（next() 原样）。会话判定失败=非联系窗 → fail-open 回宿主语义。

  /** edge-services 日志降噪闸（2026-12-31 日志空跑整治，真机取证：54min 12,878 条、
   *  dispatch_skipped 64.9%+flush_summary 8.9%=73.8% 零信息噪音）。只包 edge 内部
   *  emit（createEdgeServices 依赖注入位），其余 logger 消费方拿原 this.log：
   *  ①dispatch_skipped 纯退避家族（no_route_backoff/no_credential/untrusted——
   *    「信封留队」类跳过，peer+reason 同键）：首次 debug 原样放行；之后合并计数，
   *    每 100 次（EDGE_NOISE_COALESCE_N）或每 60s（EDGE_NOISE_COALESCE_MS，先到）
   *    放行一条带 skippedTimes/coalescedMs 的摘要（键清零重计）；
   *  ②flush_summary：有真实动作（attempted/sent/failed/purged/expired/evicted 任一
   *    非 0）原样放行；全零空拍静默，最长 60s 放一条 idle 心跳（循环存活可观测）；
   *  ③其余事件（delivered/dispatch_failed/trust_revoked 收口/信件出入站等真实事件）
   *    逐条原样放行，一条不少。
   *  取舍说明：不修 edge-services 3s flush 节拍本身（修节拍=动 edge-services.mjs
   *  且会拉长对端恢复后的首封信投递延迟）；噪声在日志面合并归零后，节拍本身的
   *  CPU 成本（扫一次空 outbox）可忽略。若 A 线要连节拍一起退避（空闲 30s/
   *  活跃 3s 自适应），属 edge-services.mjs 改动，另行走裁决。 */
  _edgeNoiseGateLog() {
    const inner = this.log
    if (!inner || typeof inner.event !== 'function') return inner
    this._edgeNoiseSkip ??= new Map()
    const coalesceMs = EDGE_NOISE_COALESCE_MS
    return {
      event: (level, code, fields = {}) => {
        try {
          const now = Date.now()
          if (code === 'dispatch_skipped' && EDGE_NOISE_SKIP_REASONS.has(String(fields?.reason ?? ''))) {
            const key = String(fields?.peer ?? '') + '|' + String(fields?.reason ?? '')
            const st = this._edgeNoiseSkip.get(key)
            if (!st) {
              this._edgeNoiseSkip.set(key, { count: 1, firstAt: now })
              return inner.event(level, code, fields) // 首次原样（debug）
            }
            st.count += 1
            if (st.count >= EDGE_NOISE_COALESCE_N || now - st.firstAt >= coalesceMs) {
              const summary = {
                ...fields,
                skippedTimes: st.count,
                coalescedMs: now - st.firstAt,
                note: `[coalesced ${st.count}× in ${Math.round((now - st.firstAt) / 1000)}s] ${String(fields?.note ?? '')}`,
              }
              this._edgeNoiseSkip.delete(key)
              return inner.event('debug', code, summary)
            }
            return undefined // 合并吞掉（零信息量）
          }
          if (code === 'flush_summary') {
            const active = Number(fields?.attempted ?? 0) > 0 || Number(fields?.sentCount ?? 0) > 0
              || Number(fields?.failedCount ?? 0) > 0 || Number(fields?.purgedCount ?? 0) > 0
              || Number(fields?.expiredCount ?? 0) > 0 || Number(fields?.evictedCount ?? 0) > 0
            if (active) {
              this._edgeNoiseFlushLast = now
              return inner.event(level, code, fields)
            }
            if (now - (this._edgeNoiseFlushLast ?? 0) >= coalesceMs) {
              this._edgeNoiseFlushLast = now
              return inner.event(level, code, { ...fields, note: String(fields?.note ?? '') + ' [idle heartbeat ≤1/min]' })
            }
            return undefined
          }
          return inner.event(level, code, fields)
        } catch { /* 降噪闸自身异常不阻断业务流 */ }
      },
    }
  }

  /** 会话身份单真源（§12.7/§12.8 收口，2026-12-31 用户令）：所有需要判「这是谁
   *  的会话」的路径（pre-step 闸/preset 上下文/绑定反查）只许调它，不许各写一套。
   *  返回 'rail'（本机对外智能体的代理信道）| 'contact'（peer 绑定联系窗=直达
   *  信道）| 'native'（普通会话）| 'unknown'（数据根不可读/判不出——调用方按
   *  fail-open 语义处理，闸=放行+warn，读路径=按普通会话装配）。 */
  sessionRoleOfServer(sid) {
    const target = String(sid ?? '')
    if (!target) return 'native'
    let readsFailed = 0
    try {
      if (this.edgeSessionId && String(this.edgeSessionId) === target) return 'rail'
      if (String(readStateSafe(this._paths).edgeSessionId ?? '') === target) return 'rail'
    } catch { /* state unreadable → keep scanning */ }
    try {
      for (const row of Object.values(readThreadsSafe(this._paths) ?? {})) {
        if (row && typeof row === 'object' && String(row.sessionId ?? '') === target) return 'contact'
      }
    } catch { readsFailed += 1 }
    try {
      for (const c of Object.values(readContactsSafe(this._paths) ?? {})) {
        if (c && typeof c === 'object' && String(c.collabSessionId ?? '') === target) return 'contact'
      }
    } catch { readsFailed += 1 }
    if (readsFailed >= 2) return 'unknown' // 数据根不可读=身份判不出（≠普通会话）
    return 'native'
  }

  /** 联系窗绑定反查（role='contact' 的明细）：线程账本行优先（带 threadKey），
   *  contacts collabSessionId 兜底（threadKey=''，G1-①由闸补定线程）。 */
  _peerBoundThreadOfSession(sid) {
    const target = String(sid ?? '')
    if (!target || this.sessionRoleOfServer(target) !== 'contact') return null
    try {
      for (const [key, row] of Object.entries(readThreadsSafe(this._paths) ?? {})) {
        if (row && typeof row === 'object' && String(row.sessionId ?? '') === target) {
          const pid = String(row.peerDeviceId ?? '') || null
          // r35 体验修复：绑定 peerName 归一（设备 id 形状穿透到簿内解析）——
          // 闸落账 recordThread 不再把设备 id 固化成新行的 peerName。
          return { threadKey: String(key), peerDeviceId: pid, peerName: contactNameOf(pid, row.peerName, this._paths) }
        }
      }
    } catch { /* ledger unreadable */ }
    try {
      const book = readContactsSafe(this._paths)
      for (const c of Object.values(book ?? {})) {
        if (c && typeof c === 'object' && String(c.collabSessionId ?? '') === target) {
          return { threadKey: '', peerDeviceId: String(c.deviceId ?? '') || null, peerName: contactNameOf(String(c.deviceId ?? '') || null, c.displayName, this._paths) }
        }
      }
    } catch { /* contacts unreadable */ }
    return null
  }

  /** (d) 诊断探针（r35 闸「不拦」路径的生命线）：记录 sid 提取结果/payload 顶层
   *  键/绑定判定——每 sid 60s 节流，info 级，永不阻断业务。真机闸未生效事故的
   *  排查锚点（2026-12-31）。 */
  _gateProbeLog(payload, sid, binding) {
    try {
      this._gateProbeLast ??= new Map()
      const now = Date.now()
      const key = String(sid || '(empty)')
      if (now - (this._gateProbeLast.get(key) ?? 0) < 60_000) return
      this._gateProbeLast.set(key, now)
      if (this._gateProbeLast.size > 200) this._gateProbeLast.delete(this._gateProbeLast.keys().next().value)
      const agentSid = (() => { try { return payload?.agent?.session?.id != null ? String(payload.agent.session.id) : null } catch (e) { return '(threw: ' + String(e?.message ?? e).slice(0, 60) + ')' } })()
      const firstMsg = (() => { try { const m = payload?.messages?.[0]; return m ? String(m?.role ?? m?.type ?? 'unknown') : null } catch { return '(threw)' } })()
      this.log?.event?.('info', 'contact_gate_probe', {
        sessionId: String(sid || ''),
        sidExtracted: Boolean(sid),
        payloadTopKeys: (payload && typeof payload === 'object' && !Array.isArray(payload)) ? Object.keys(payload).join(',') : String(typeof payload),
        agentSessionId: agentSid,
        hasSessionField: payload?.session != null,
        hasSessionIdField: payload?.sessionId != null,
        firstMessageType: firstMsg,
        step: Number(payload?.step ?? 0),
        peerBound: binding != null,
        bindingThreadKey: binding ? String(binding.threadKey ?? '') : null,
        bindingPeerDeviceId: binding ? String(binding.peerDeviceId ?? '') : null,
        ok: true, status: 'probe',
        note: 'contact gate pass-through probe (60s/sid throttle) — forensic lifeline for identity misjudgment',
      })
    } catch { /* 探针永不阻断 */ }
  }

  /** 身份判不出 warn（r35 收口）：不节流（频度=unknown 会话回合数，天然有限）；
   *  fail-open 语义=宿主照常跑模型，只留排查线索。 */
  _gateUnknownWarn(payload, sid = '') {
    try {
      this.log?.event?.('warn', 'contact_gate_unknown_session', {
        sessionId: String(sid || ''), ok: false, status: 'unknown_session',
        sidExtracted: Boolean(sid),
        payloadTopKeys: (payload && typeof payload === 'object' && !Array.isArray(payload)) ? Object.keys(payload).join(',') : String(typeof payload),
        note: 'session identity unresolvable (no sid / data roots unreadable) — gate fail-open, host runs the model; probe + this warn are the forensic trail',
      })
    } catch { /* warn never blocks */ }
  }

  /**
   * 挂载 agent/pre-step 瀑布闸（2026-12-31 根因批，证据驱动重写）。
   *
   * 真机实锤链（cordis lib/index.js + dsh-plan-mode 先例）：
   * - `ctx.on` 是 events 服务的 mixin 访问器（cordis lib:745-753；events 服务恒在，
   *   cordis lib:1687，子 ctx 原型链继承）——注册**不需要**任何 inject 声明。
   *   一方先例 dsh-plan-mode lib/types/index.js:145 即裸 ctx.on('agent/pre-step', …)。
   * - 04:17:48 真机 `cannot get property "dispatch" without inject` 出自旧版自证行
   *   `hasCtxDispatch: this.ctx?.dispatch != null`：cordis ctx 代理上根本没有
   *   `dispatch` 属性，读它必抛（ReflectService.handler.get, cordis lib:676）。
   *   旧顺序里注册早已成功、dispose 已存——warn 日志却报「armed failed」，日志说谎。
   * - 真正的旁路风险是 dsh 作用域过滤（dsh-scope scopeTarget 载体 + cordis
   *   EventsService.dispatch 的 hook.ctx 过滤）：仅 `scopeOf(hook.ctx)===undefined`
   *   （未打标，全局放行）或钩子 ctx 标 ∈ 分发键祖先链的监听可达。插件 ctx 若被
   *   宿主打标即被静默滤除——故挂载点选 root ctx（cordis 根 ctx 无任何 dsh 作用域
   *   标 ⇒ 对一切 agent 事件恒放行），并在日志如实记录挂载点。
   *
   * 日志真话纪律：armed 仅在拿到 disposer 后打（恒 ok:true）；任何抛错 →
   * error contact_gate_failed 带原文；bus_check 移到注册成功后；禁止触碰 ctx.dispatch。
   */
  startContactWindowGate() {
    if (this._contactGateAttempted || this._contactGateDispose) return
    this._contactGateAttempted = true
    if (typeof this.ctx?.on !== 'function') {
      this.log?.event?.('error', 'contact_gate_failed', { ok: false, status: 'ctx_on_unavailable', note: 'ctx.on is not a function — gate cannot register (honest failure, never fake-armed)' })
      return
    }
    try {
      const rootCtx = rootCtxOf(this.ctx)
      const mountCtx = (rootCtx && typeof rootCtx.on === 'function') ? rootCtx : this.ctx
      const mount = (rootCtx && typeof rootCtx.on === 'function') ? 'root-ctx' : 'plugin-ctx'
      const returned = mountCtx.on('agent/pre-step', (payload, next) => this.contactWindowTurnGate(payload, next))
      let dispose = null
      if (typeof returned === 'function') dispose = returned
      else if (returned && typeof returned.dispose === 'function') dispose = () => returned.dispose()
      if (!dispose) throw new Error('waterfall registration returned no disposer')
      this._contactGateDispose = dispose
      // 总线自证（注册成功后才打；不触碰 ctx.dispatch——cordis ctx 无此属性，读了必抛，
      // 04:17:48 真机假阴性即出自旧版自证行）。不节流（启动恰一次）。
      this.log?.event?.('info', 'contact_gate_bus_check', {
        ok: true, status: 'checked', mount,
        hasCtxWaterfall: typeof this.ctx?.waterfall === 'function',
        hasCtxEmit: typeof this.ctx?.emit === 'function',
        note: 'gate registered on untagged ctx — immune to dsh scope-carrier listener filtering',
      })
      this.log?.event?.('info', 'contact_gate_armed', {
        ok: true, status: 'armed', mount,
        note: 'agent/pre-step contact-window direct gate armed (disposer held; stop() releases)',
      })
    } catch (err) {
      const reason = String(err?.message ?? err).slice(0, 200)
      console.warn('[a2a-edge-collab] contact gate registration failed:', reason)
      this.log?.event?.('error', 'contact_gate_failed', { ok: false, status: 'register_failed', reason, note: 'contact gate registration threw: ' + reason.slice(0, 160) })
    }
  }

  /** pre-step payload 里尽量把会话 id 挖出来（宿主版本间 payload 形状可能不同：
   *  依次试 session.id / agent.session.id / sessionId / 首条 message 挂载）。 */
  _gateSessionIdOf(payload) {
    const p = payload ?? {}
    for (const cand of [p.session?.id, p.agent?.session?.id, p.sessionId, p.messages?.[0]?.sessionId, p.messages?.[0]?.meta?.sessionId]) {
      const s = cand == null ? '' : String(cand)
      if (s) return s
    }
    return ''
  }

  /** pre-step claimed messages 里取人类输入文本（防御式：role==='user' 的最后
   *  一条；content 兼容 string 与 [{type:'text',text}] 数组）。 */
  _humanTextOf(payload) {
    const msgs = Array.isArray(payload?.messages) ? payload.messages : []
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i]
      const role = String(m?.role ?? (m?.type === 'user/message' ? 'user' : ''))
      if (role && role !== 'user') continue
      const c = m?.content ?? m?.text ?? m?.data?.text ?? ''
      if (typeof c === 'string') { if (c.trim()) return c }
      else if (Array.isArray(c)) {
        const t = c.filter((b) => b && (b.type === 'text' || typeof b.text === 'string')).map((b) => String(b.text ?? '')).join('\n').trim()
        if (t) return t
      }
    }
    return ''
  }

  /** 联系窗 user turn 闸：peer 绑定命中=直达发信+reject（零模型回合）。 */
  async contactWindowTurnGate(payload, next) {
    let sid = ''
    try { sid = this._gateSessionIdOf(payload) } catch { sid = '' }
    // Bind the messages actually claimed by this agent, rather than guessing from
    // the latest inspected session turn. Agent objects isolate concurrent sessions.
    if (sid && payload?.agent && typeof payload.agent === 'object') {
      this._claimedCollabTurns ??= new WeakMap()
      const hits = []
      for (const msg of (Array.isArray(payload.messages) ? payload.messages : [])) {
        for (const meta of (this._turnTaskByRequest?.values?.() ?? [])) {
          if (String(meta?.sessionId) !== sid) continue
          if ((msg?.source?.rpcId && String(msg.source.rpcId) === String(meta.requestId)) || (msg?.id && String(msg.id) === String(meta.wakeMsgId))) hits.push(meta)
        }
      }
      const threads = new Set(hits.map((m) => m.threadId))
      if (threads.size === 1) this._claimedCollabTurns.set(payload.agent, { sessionId: sid, requestId: hits[0].requestId, turn: payload.turn })
      else if (threads.size > 1 || Number(payload.step ?? 0) <= 1 || this._claimedCollabTurns.get(payload.agent)?.turn !== payload.turn) this._claimedCollabTurns.delete(payload.agent)
    }
    // 身份判不出（sid 空/数据根不可读）→ fail-open：不拦，warn 留痕——宁可身份
    // 错一次并留日志，不可拦错用户的普通会话；contact 判定成立则必须 reject。
    if (!sid) {
      this._gateProbeLog(payload, '', null)
      this._gateUnknownWarn(payload)
      return next()
    }
    const role = this.sessionRoleOfServer(sid)
    const binding = role === 'contact' ? this._peerBoundThreadOfSession(sid) : null
    this._gateProbeLog(payload, sid, binding)
    if (role === 'unknown') {
      this._gateUnknownWarn(payload, sid)
      return next()
    }
    // 「首拍」判定不赌编号约定（2026-12-31 真机回放批）：宿主 dsh-agent-loop
    // 879/955 行——running 中 phase.step+1 进瀑布，新回合首拍恒 step:1（0 起
    // 编号约定则恒 0），step<=1 双覆盖；后续拍（>=2）一律放行。且必须同时
    // 满足「最后一条 message 是 user 角色」——防非用户输入驱动的前置步误拦。
    // （真机探针 04:39:12：step:1 + firstMessageType:user，旧 step!==0 判定放行=假成功。）
    const stepNum = Number(payload?.step ?? 0)
    const gateMsgs = Array.isArray(payload?.messages) ? payload.messages : []
    const gateLast = gateMsgs[gateMsgs.length - 1]
    const gateLastRole = String(gateLast?.role ?? (gateLast?.type === 'user/message' ? 'user' : ''))
    // echo 消费分支（NEXT 2.0.32-next，2026-01-01 02:53 真机实锤）：echo 消息可能
    // 在同一回合第 2 拍才被 claim（step>=2），必须在 step/role 早退之前判。命中 →
    // reject（宿主 blocked 终止回合，零模型请求零出站）。旧版返回 enter[] 在 Next
    // 失效：time-context/session-environment 等后置 pre-step 监听会给空 messages
    // 补上下文，宿主照跑模型 → 模型看到用户原话自问自答。
    // 残留 prompt 回声（0.2.4 及更早降路 prompt 写进 durable inbox 的
    // rpcId=a2a-echo-* 消息，source 谎报 kind=user）：重启后被宿主当普通用户
    // 消息 claim → 误当直发重发旧原话（真机 19:06:49 实锤重复信封）。同拒。
    const isPromptEchoResidue = String(gateLast?.source?.rpcId ?? '').startsWith('a2a-echo-')
    if (this._isEchoMsg(gateLast) || isPromptEchoResidue) {
      this.log?.event?.('info', 'contact_gate_echo_consumed', {
        sessionId: String(sid), ok: true, status: 'consumed', modelTurn: false, step: stepNum,
        note: 'echoed user message claimed by a host turn — consumed with zero model turn (never re-sent)',
      })
      return { kind: 'reject' }
    }
    if (!(stepNum <= 1 && gateLastRole === 'user')) return next() // 仅首拍+用户输入判定；rail/自有会话/后续拍一律放行
    if (role !== 'contact' || !binding || !binding.peerDeviceId) return next()
    const body = String(this._humanTextOf(payload) ?? '').trim()
    if (!body) return next()
    // r35-p2 修复①（2026-12-31 真机 11:14 实锤）：插件注入判别升级=消息身份。
    // 旧判据是一次性会话令牌——同会话多封来信→多次唤醒、且与用户输入交错时
    // 令牌必然漏配，第二条唤醒被当作用户新输入直发对端（死循环引信）。按消息
    // 身份放行：id 在插件名册，或消息自带非 user 来源（followup 自定义 source
    // 直达闸可信；宿主远程入口写死 {kind:'user'}）。命中 → 放行进模型，零直发、
    // 不占令牌（令牌留给降路 Remote prompt——其 source 恒 user，身份判据不可用）。
    if (this._isPluginMsg(gateLast)) {
      this.log?.event?.('info', 'contact_gate_pass_injected', {
        sessionId: String(sid), ok: true, status: 'pass', reason: 'message_identity',
        msgKind: String(gateLast?.source?.kind ?? ''),
        note: 'plugin-injected message (id registered or non-user source) passes gate — model turn proceeds, nothing auto-sent, token untouched',
      })
      return next()
    }
    // 防御纵深：唤醒短指令/循环护栏模板文本任何时序都永不直发（身份判据双双
    // 失守时的兜底——该文本的唯一去处是模型上下文）。
    if (this._isWakeTemplateBody(body)) {
      this.log?.event?.('warn', 'wake_direct_blocked', {
        sessionId: String(sid), ok: false, status: 'blocked',
        note: 'wake-template body never direct-sent — passed to model instead (defense in depth)',
      })
      return next()
    }
    // r35 回归修复（真机 10:31）：插件注入判别=一次性时序令牌。_pluginPromptAt
    // 是插件自己注入前打的标记，比宿主写死的 source（Remote 面恒 {kind:'user',
    // rpcId}）可靠——旧「!gateSourceIsUser && 时序」条件在 Remote 面恒假，把来信
    // 也拦了（contact_gate_reject envelopeId:"" 实锤）。令牌一次性：放行一次即
    // 消费，20s 窗自动收窄为「恰好吃掉那一次注入」，用户随后手打的新消息照旧
    // 直发（不回归）。
    if (this._consumePluginPrompt(sid)) {
      this.log?.event?.('info', 'contact_gate_pass_injected', {
        sessionId: String(sid), ok: true, status: 'pass', reason: 'recent_plugin_prompt',
        note: 'plugin-prompted turn (nudge/report/echo) passes gate once — model turn proceeds, nothing auto-sent',
      })
      return next()
    }
    // 兼容层（防御纵深）：可见协议前缀（旧注入形态/本地面 source 注入）直接放行。
    if (body.startsWith(A2A_INJECT_MARK) || body.startsWith(A2A_REPORT_MARK)) return next()
    let subject = (body.split('\n').map((l) => l.trim()).find((l) => l.length) || body.slice(0, 30)).slice(0, 30)
    // r35-p3 修复①：直发闸 body 恒为用户原话（注入已被消息身份判据拦在上游），
    // 用户原话首行本就是业务主题；此处兜底——身份判据降级形态下漏进的注入文本
    // （唤醒指令/来信摘要头/协议标记）永不作为主题，改用联系人名。
    if (pollutedThreadSubject(subject)) subject = String(binding.peerName || '协作').slice(0, 30)
    let envelopeId = null
    // G1-②（§12.7 收口 2026-12-31）：peerDeviceId 缺席/非法 → 零模型回合拒发 +
    // warn contact_gate_no_peer + 窗内人话提示（letter-in 行；surface 缺席=仅日志，
    // 见 _emitLetterRow）。禁止静默、禁止放进模型。
    if (!/^dev-[0-9a-f]{24}$/.test(String(binding.peerDeviceId ?? ''))) {
      this.log?.event?.('warn', 'contact_gate_no_peer', {
        sessionId: String(sid), from: String(binding.peerName ?? '') || null, ok: false, status: 'no_peer',
        note: 'contact-window turn rejected — peer device id unresolvable (not dev-+24hex), nothing sent, no model turn',
      })
      try {
        this._emitLetterRow(sid, 'letter-in', {
          envelopeId: `gate-np-${Date.now().toString(36)}`,
          from: '系统提示',
          subject: '',
          body: `未能发送：联系人 ${binding.peerName || '对方'} 未正确绑定，请在联系人详情中重新打开会话`,
        })
      } catch { /* 行面缺席=仅日志 */ }
      // 失败记录（零信封 → lettersForPeer 读不到）：queueList 聚合为失败行，不静默。
      recordDirectSendFailure(this._paths, {
        sessionId: String(sid), peerDeviceId: String(binding.peerDeviceId ?? ''), peerName: String(binding.peerName ?? '') || null,
        subject: '（联系窗来信，对端绑定缺失）', threadId: '', reason: 'no_peer',
      })
      return { kind: 'reject' }
    }
    // G1-①（§12.7 收口）：分支2（contacts collabSessionId 命中、账本无行）threadKey
    // 为空 → 发信前必须定线程：peer 已有 open（非终态）行绑定之并回写窗绑定；
    // 否则新建行（sessionId=联系窗，走既有 recordThread，merge-only 不踩他绑定）。
    // 2026-12-31 真机批（f48db710 实锤）：绑定命中的线程若已终态（如 quiet_close
    // expired）一律作废改选——「终态禁续信」规则不动（任务线程语义），但联系窗是
    // 常开对话线，不能因为上一段事办完就发不出下一句话。选择序：绑定行活 → 该
    // peer 最近活跃的非终态行 → 新建（initiator=self ⇒ origin=user-initiated 派生）。
    let threadKey = binding.threadKey
    if (threadKey) {
      let boundTerminal = false
      try {
        const boundRow = readThreadsSafe(this._paths)?.[String(threadKey)]
        boundTerminal = boundRow ? isTerminal(normalizeEntry(boundRow, threadCapConfig(this.cfg))) : false
      } catch { boundTerminal = false }
      if (boundTerminal) threadKey = null
    }
    if (!threadKey) {
      try {
        const reg = readThreadsSafe(this._paths) ?? {}
        const liveRows = []
        for (const [k, row] of Object.entries(reg)) {
          if (!row || typeof row !== 'object') continue
          if (String(row.peerDeviceId ?? '') !== String(binding.peerDeviceId)) continue
          let terminal = false
          try { terminal = isTerminal(normalizeEntry(row, threadCapConfig(this.cfg))) } catch { terminal = false }
          if (!terminal) liveRows.push([String(k), String(row.updatedAt ?? row.createdAt ?? '')])
        }
        // 优先最近活跃（updatedAt/createdAt 降序；无时间戳行靠后、稳定序）
        liveRows.sort((a, b) => String(b[1]).localeCompare(String(a[1])) || a[0].localeCompare(b[0]))
        if (liveRows.length) threadKey = liveRows[0][0]
      } catch { /* ledger unreadable → 新建 */ }
      if (!threadKey) threadKey = 't-cw-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 4)
      try {
        const selfId = ensureState(this._paths).selfDeviceId
        recordThread(threadKey, sid, 'self', selfId, subject, { peerDeviceId: binding.peerDeviceId, peerName: binding.peerName ?? null, initiatorSource: 'contact-direct' }, this._paths)
      } catch { /* 账本写失败不阻断出链（dispatch 仍按 threadId 走既有装配） */ }
    }
    try {
      const res = await this.dispatchParsedSend({ target: binding.peerDeviceId, body, json: { a2a_subject: subject, a2a_body: body }, source: 'rpc' }, sid, {
        rpcId: `contact-direct-${Date.now().toString(36)}`,
        trigger: 'contact-direct',
        threadId: threadKey,
        source: 'rpc',
      })
      envelopeId = res?.envelopeId ?? null
      // r35-p2 修复②登记端：用户亲手直发成功的原话入册（模型代发拦截的数据源）
      if (envelopeId) this._rememberUserDirect(String(binding.peerDeviceId ?? ''), body)
      if (res?.ok !== true) {
        const failReason = String(res?.reason ?? 'send_failed').slice(0, 120)
        this.log?.event?.('warn', 'letter_out', {
          sessionId: String(sid), threadId: String(threadKey ?? ''), peer: String(binding.peerDeviceId ?? ''),
          subject: subject.slice(0, 60), status: 'failed', reason: failReason,
          ok: false, note: 'contact-window direct send rejected — status chip data (queued_local/delivered/archived join by envelopeId)',
        })
        // 失败记录（信封不存在 → lettersForPeer 读不到）：落 direct-send-failures，
        // queueList 聚合为失败行——客户端队列面可见，不静默。
        recordDirectSendFailure(this._paths, {
          sessionId: String(sid), peerDeviceId: String(binding.peerDeviceId ?? ''), peerName: String(binding.peerName ?? '') || null,
          subject: subject.slice(0, 80), threadId: String(threadKey ?? ''), reason: failReason,
        })
      }
    } catch (err) {
      const reason = String(err?.message ?? err).slice(0, 160)
      recordDirectSendFailure(this._paths, {
        sessionId: String(sid), peerDeviceId: String(binding.peerDeviceId ?? ''), peerName: String(binding.peerName ?? '') || null,
        subject: subject.slice(0, 80), threadId: String(threadKey ?? ''), reason: reason.slice(0, 120),
      })
      this.log?.event?.('warn', 'letter_out', {
        sessionId: String(sid), threadId: String(threadKey ?? ''), peer: String(binding.peerDeviceId ?? ''),
        subject: subject.slice(0, 60), status: 'failed', reason, ok: false,
        note: 'contact-window direct send threw: ' + reason,
      })
    }
    // letter-out 状态行数据位（queued 已上链；delivered/expired 由既有生命周期事件续写）。
    this.log?.event?.('info', 'letter_out', {
      sessionId: String(sid), threadId: String(threadKey ?? ''), peer: String(binding.peerDeviceId ?? ''),
      envelopeId: String(envelopeId ?? ''), subject: subject.slice(0, 60), status: envelopeId ? 'queued' : 'failed',
      ok: envelopeId != null, note: 'contact-window direct send (pre-step reject — zero local model turn)',
    })
    // 窗内用户可见状态（§12.9 出站零加工——信封内容不动，只补状态提示行）：
    // 入队成功 → letter-out 行带 status:queued + 系统提示行「已入队，等待对方上线」；
    // 失败 → status:failed 如实，不造假提示。
    try { this._emitLetterRow(sid, 'letter-out', { envelopeId, subject, peer: binding.peerDeviceId, threadId: threadKey, status: envelopeId ? 'queued' : 'failed' }) } catch { /* row 面缺席=仅日志 */ }
    if (envelopeId) {
      try {
        this._emitLetterRow(sid, 'letter-in', {
          envelopeId: `gate-q-${String(envelopeId).slice(0, 24)}`,
          from: '系统提示', subject: '已入队，等待对方上线', body: '',
        })
      } catch { /* 行面缺席=仅日志 */ }
    }
    // U1 取证数据位（r35 脚手架）：每次联系窗 turn 否决恰一条——「零模型回合」
    // 的正面证据（a2a.log 结构上无联系窗 turn_end：turn 侦听只覆盖 rail）。
    this.log?.event?.('info', 'contact_gate_reject', {
      sessionId: String(sid), threadId: String(threadKey ?? ''), peer: String(binding.peerDeviceId ?? ''),
      envelopeId: String(envelopeId ?? ''), subject: subject.slice(0, 60),
      ok: true, status: 'rejected', modelTurn: false,
      note: 'contact-window user turn rejected at pre-step — direct channel send, zero local model turn',
    })
    // r35 呈现修复①（2026-12-31 真机 10:31）→ NEXT 改道（2026-01-01 02:53 实锤）：
    // 用户原话直接 session.append('user/message', msg, {surfaceOp:'append'}) 入账
    // （窗内原生用户气泡、后续唤醒回合模型可见），**不唤醒模型**（§12A.3 联系窗
    // 打字不进本机模型）。旧 inject 进 inbox 路在 NEXT 失效：宿主同一回合 step 2
    // 再 claim echo，且后置 pre-step 监听给空 messages 补上下文 → 模型自问自答。
    // 本回合走 reject（宿主 blocked 终止，零模型请求零出站）。append 面不可用才
    // 降路 prompt（旧通道；打一次性闸令牌防自拦）。
    try {
      const lastMsg = Array.isArray(gateMsgs) ? gateMsgs[gateMsgs.length - 1] : null
      const echoContent = lastMsg?.content ?? [{ type: 'text', text: body }]
      if (this.sessionController && threadKey) {
        const echoMsg = this._createUserMessage(echoContent, { kind: 'user' })
        let appended = false
        try {
          const liveAgent = await this._resolveLiveAgent(sid)
          // 注意：cordis ctx 上直接读 this.ctx.sessions 会抛 without inject（真机
          // 19:04:45 实锤 append_failed）——只走 liveAgent.session 或 ctx.get('sessions')。
          let session = liveAgent?.session ?? null
          if (!session) {
            try {
              const svc = typeof this.ctx?.get === 'function' ? this.ctx.get('sessions') : null
              const holder = svc?.get?.(String(sid)) ?? null
              session = holder?.session ?? holder ?? null
            } catch { session = null }
          }
          if (session && typeof session.append === 'function') {
            session.append('user/message', echoMsg, { surfaceOp: 'append' })
            appended = true
          }
        } catch (eAppend) {
          this.log?.event?.('warn', 'contact_gate_user_echo', {
            sessionId: String(sid), threadId: String(threadKey ?? ''), ok: false, status: 'append_failed',
            reason: String(eAppend?.message ?? eAppend).slice(0, 140),
            note: 'session.append echo failed — no prompt fallback (would leave a user-source echo residue in durable inbox)',
          })
        }
        if (appended) {
          this.log?.event?.('info', 'contact_gate_user_echo', {
            sessionId: String(sid), threadId: String(threadKey ?? ''), ok: true, status: 'echoed', via: 'session.append',
            note: 'user original message appended to session transcript surface (no inbox inject, no wakeup, zero model turn)',
          })
        } else {
          // 不再降路 prompt：prompt 写入 durable inbox 的消息 source 为 user，
          // 宿主重启/下回合 claim 时会被误当真人输入直发（19:06:49 实锤重复
          // 信封 m-cd27b4）。append 面不可用=原话仅落信件行+状态行（如实降级）。
          this.log?.event?.('warn', 'contact_gate_user_echo', {
            sessionId: String(sid), threadId: String(threadKey ?? ''), ok: false, status: 'append_unavailable',
            note: 'session.append surface unavailable — user original stays ledger-only (honest degradation, no prompt fallback)',
          })
        }
      } else {
        this.log?.event?.('warn', 'contact_gate_user_echo', {
          sessionId: String(sid), ok: false, status: 'channel_unavailable',
          note: 'wakeup channel (prompt) or thread binding unavailable — user message stays ledger-less (honest degradation)',
        })
      }
    } catch (eEcho) {
      this.log?.event?.('warn', 'contact_gate_user_echo', {
        sessionId: String(sid), ok: false, status: 'echo_failed',
        reason: String(eEcho?.message ?? eEcho).slice(0, 140),
        note: 'user message echo failed (honest degradation, send unaffected)',
      })
    }
    return { kind: 'reject' }
  }

  /** uiConversation 行发射（客户端 conversationEvents 面渲染；服务端 ctx 若可及
   *  session append 则写事件，否则仅结构化日志——行渲染契约在 client 侧，B 线）。
   *  2026-12-31 真机回放批：事件类型名归一到 letter_in/letter_out——客户端
   *  LETTER_TYPE_IN/OUT 只认这两个名（client.js:5836-5837），旧 'a2a/letter-out'
   *  前缀形态两不匹配=窗内永不渲染（「发完一句零状态提示」的根因）。 */
  /** 启动自愈迁移（0.2.11）：清理旧版误写入 Next v4 会话的 letter_out/letter_in
   *  事件（详见 ./session-letter-repair.mjs）。只信宿主的 ~/.dsh/sessions（由
   *  resolveDshRoot 解析，$DSH_HOME 优先）；测试隔离 home 无 sessions 目录时
   *  repairLegacyLetterEvents 安全 no-op。任何异常仅 warn，不阻断启动。 */
  _repairLegacyLetterEvents() {
    try {
      const sessionsRoot = join(this._paths.harnessRoot, 'sessions')
      const res = repairLegacyLetterEvents({ sessionsRoot, log: this.log })
      if (this._edgeDiag) {
        this._edgeDiag.bootRepair = {
          scanned: Number(res?.scanned ?? 0), affected: Number(res?.affected ?? 0),
          removed: Number(res?.removed ?? 0), errors: Number(res?.errors ?? 0),
          at: new Date().toISOString(),
        }
      }
      return res
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)
      if (this._edgeDiag) {
        this._edgeDiag.bootRepair = { scanned: 0, affected: 0, removed: 0, errors: 1, reason, at: new Date().toISOString() }
      }
      try {
        this.log?.event?.('warn', 'session_letter_events_repair_failed', {
          file: null, reason, ok: false, status: 'failed',
          note: 'legacy letter event repair failed: ' + reason,
        })
      } catch { /* logging never blocks boot */ }
      return { scanned: 0, affected: 0, removed: 0, errors: 1, repaired: [], reason }
    }
  }

  /** 诊断事件筛选与环形缓冲（0.2.12）：白名单事件或任何 warn/error 记入
   *  _edgeDiag.events（cap 30），只留运营态字段（截断），不进正文/主题/密钥。 */
  _noteEdgeDiag(level, code, fields = {}) {
    const d = this._edgeDiag
    if (!d) return
    const lvl = String(level ?? '')
    const cd = String(code ?? '')
    if (!EDGE_DIAG_CODES.has(cd) && lvl !== 'warn' && lvl !== 'error') return
    const pick = (v, n = 220) => (v === undefined || v === null ? undefined : String(v).slice(0, n))
    const ev = { at: new Date().toISOString(), level: lvl, code: cd }
    for (const k of ['status', 'reason', 'decision', 'envelopeId', 'threadId', 'turnId', 'trigger', 'method', 'path']) {
      const v = pick(fields?.[k])
      if (v !== undefined) ev[k] = v
    }
    if (fields?.httpStatus !== undefined) ev.httpStatus = Number(fields.httpStatus)
    if (fields?.ok !== undefined) ev.ok = fields.ok === true
    const note = pick(fields?.note, 200)
    if (note !== undefined) ev.note = note
    d.events.push(ev)
    if (d.events.length > 30) d.events.splice(0, d.events.length - 30)
  }

  /** AgentCard.diagnostics 快照（公开面：只含运营态，无正文/主题/凭据）。 */
  _edgeDiagnosticsSnapshot() {
    const d = this._edgeDiag
    if (!d) return null
    return {
      pluginVer: PLUGIN_VERSION,
      bootAt: d.bootAt,
      uptimeSec: Math.max(0, Math.round((Date.now() - d.startedAtMs) / 1000)),
      role: this._instanceRole,
      bootRepair: d.bootRepair,
      events: d.events.slice(-30),
    }
  }

  _emitLetterRow(sessionId, kind, data) {
    // 2026-01-01 真机（03:03 resume failed ... failed to observe session）：Next
    // 2.0.32 session v4 日志校验——未知且非 ignorable 的自定义事件（letter_out/
    // letter_in）写入后，会话恢复直接判 corrupt（validateSessionLog 拒收）→ 该
    // 会话永久不可 resume。插件的自定义行类型不是宿主可注册事件，禁止再
    // session.append；行渲染由客户端 RPC/日志 join 承担，这里只留结构化日志。
    this.log?.event?.('debug', 'letter_row_log_only', {
      sessionId: String(sessionId ?? ''), kind: String(kind ?? ''),
      envelopeId: String(data?.envelopeId ?? ''), status: String(data?.status ?? ''),
      threadId: String(data?.threadId ?? ''), peer: String(data?.peer ?? ''),
      from: String(data?.from ?? ''), subject: String(data?.subject ?? '').slice(0, 120),
      ok: true,
      note: 'letter row is client-side join; custom session events are not appended (Next session log would reject on resume)',
    })
  }

  /** letter_in 事件（信件行数据位，2026-12-31）：入站信件确认属于本机 peer 线程
   *  且将进入联系窗显示/处理的那一刻发。每封恰好一次（envelopeId 幂等——重试/
   *  重拍/重投不重发）；body 全文逐字（信件行逐字渲染）；字段与 letter_out 对称
   *  （client letterInDefinition data 键：envelopeId/threadId/peer|from|fromDeviceId/
   *  subject/body + sessionId）。终态线程无回报通道的信不进任何窗 → 不发（真状态）。
   *  peerDeviceId 硬保证（2026-12-31 磁盘取证裁定）：客户端按设备 id 精确匹配信件，
   *  显示名必渲染失败——解析链 env.fromDeviceId → 线程账本行 peerDeviceId →
   *  contacts v2 按来信名匹配 deviceId（真机形态实证 dev-+24hex，index 侧形状门
   *  同校验）；全链无真实设备 id → 不发事件 + letter_in_no_device warn（宁缺毋假）。 */
  _emitLetterIn(env, threadId, sessionId) {
    const eid = String(env?.id ?? '')
    if (!eid) return false
    const fromName = String(env?.from ?? '').trim().slice(0, 40)
    const peerDeviceId = this._resolveLetterPeerDeviceId(env, threadId, fromName)
    if (!peerDeviceId) {
      this.log?.event?.('warn', 'letter_in_no_device', {
        envelopeId: eid, threadId: String(threadId ?? ''),
        from: fromName || null, ok: false, status: 'no_device',
        note: 'letter_in skipped: no real device id resolvable (env.fromDeviceId/thread ledger/contacts v2 all miss) — client would render a dead letter row',
      })
      return false
    }
    this._letterInEmitted ??= new Set()
    if (this._letterInEmitted.has(eid)) return false
    this._letterInEmitted.add(eid)
    try { this._capSetAdd(this._letterInEmitted, eid, STATE_CAPS.reportedThreads) } catch { /* cap guard best-effort */ }
    this.log?.event?.('info', 'letter_in', {
      envelopeId: eid,
      threadId: String(threadId ?? ''),
      peer: fromName || null,
      peerDeviceId,
      from: fromName || null,
      subject: String(env?.subject ?? '').slice(0, 120),
      body: String(env?.body ?? ''),
      sessionId: String(sessionId ?? ''),
      ok: true, status: 'received',
      note: 'inbound letter landed — client letter-in row data (body verbatim; terminal chip joins thread_closed by threadId)',
    })
    return true
  }

  /** letter_in peerDeviceId 解析链（形状门 /^dev-[0-9a-f]{24}$/=真机磁盘实证形态）：
   *  ① env.fromDeviceId ② 线程账本行 peerDeviceId ③ contacts v2 按来信名（displayName/
   *  remark）匹配 deviceId。全部落空返回 ''（调用方不发事件）。 */
  _resolveLetterPeerDeviceId(env, threadId, fromName) {
    const shapeOk = (v) => /^dev-[0-9a-f]{24}$/.test(String(v ?? ''))
    const direct = String(env?.fromDeviceId ?? '')
    if (shapeOk(direct)) return direct
    try {
      const row = readThreadsSafe(this._paths)[String(threadId ?? '')]
      const fromLedger = String(row?.peerDeviceId ?? '')
      if (shapeOk(fromLedger)) return fromLedger
    } catch { /* ledger unreadable */ }
    try {
      const name = String(fromName ?? '').toLowerCase()
      if (name) {
        for (const c of Object.values(readContactsSafe(this._paths) ?? {})) {
          if (!c || typeof c !== 'object') continue
          const dn = String(c.displayName ?? '').trim().toLowerCase()
          const rk = String(c.remark ?? '').trim().toLowerCase()
          if ((dn && dn === name) || (rk && rk === name)) {
            const dev = String(c.deviceId ?? '')
            if (shapeOk(dev)) return dev
          }
        }
      }
    } catch { /* contacts unreadable */ }
    // 形状门兜底：fromDeviceId 在场但不合真机形态（旧测试桩短 id 等）也判无效——
    // 客户端精确匹配必空，宁缺毋假。
    return ''
  }

  /** deny 落地：结构化日志 + 围栏知情卡（复用 thread 去重）+ 返回宿主 deny 决策。 */
  /** 围栏正面可观测（2026-12-31）：每次判定留痕（allow/deny 都记），同
   *  session+decision+reason 60s 节流——「围栏真的在检查」的正面证据位，
   *  不再「没出事所以不知道它管不管用」。目标路径只在 deny 时带全量（allow
   *  节流行只带 in/out 布尔与判定依据，控噪音）。 */
  _isolationCheckLog(sid, decision, reasonCode, tool, target, targetInFence, note) {
    try {
      const now = Date.now()
      const key = String(sid) + '|' + decision + '|' + String(reasonCode)
      const last = this._isolationCheckLogged?.get(key)
      if (last && now - last < 60_000) return
      if (!this._isolationCheckLogged) this._isolationCheckLogged = new Map()
      this._isolationCheckLogged.set(key, now)
      this.log?.event?.('info', 'isolation_guard_check', {
        sessionId: String(sid ?? ''), decision, reasonCode: String(reasonCode ?? ''), tool: tool || null,
        targetInFence: Boolean(targetInFence), target: decision === 'deny' ? (target ? String(target).slice(0, 200) : null) : null,
        ok: true, status: decision,
        note: String(note ?? '') + ' [throttled 60s per session+decision]',
      })
    } catch { /* 观测日志绝不阻断围栏判定 */ }
  }

  /** 联系窗会话是否处于「对端结果回报抑制态」（绑定线程 force_none 尚未清除）。 */
  _contactResultGuardActive(sid) {
    try {
      if (typeof this.sessionRoleOfServer !== 'function' || this.sessionRoleOfServer(String(sid)) !== 'contact') return false
      const now = Date.now()
      const threads = readThreadsSafe(this._paths) ?? {}
      for (const [tid, row] of Object.entries(threads)) {
        if (!row || typeof row !== 'object') continue
        if (String(row.sessionId ?? '') !== String(sid)) continue
        if ((this._forceNone?.get(String(tid)) ?? 0) > now) return true
      }
    } catch { /* guard fail-open only to policy check */ }
    return false
  }

  _isolationDeny(sid, code, tool, target, message) {
    const shownPath = target ? String(target).slice(0, 300) : null
    console.warn(`[a2a-edge-collab] isolation deny (${code}) tool=${tool || '?'} session=${String(sid).slice(0, 24)}${shownPath ? ' path=' + shownPath.slice(0, 120) : ''}`)
    this._isolationCheckLog(sid, 'deny', code, tool, target, false, 'edge session fence deny (' + code + ') — decision: deny')
    this.log.event('warn', 'isolation_guard_deny', {
      sessionId: String(sid), tool: tool || null, code,
      path: shownPath, ok: true, status: 'denied',
      note: 'edge session isolation fence deny (' + code + ')',
    })
    // r35-p4 W2（走查实证：`[a2a-fence: read denied]` 内部码被模型原样转述给用户）：
    // 给模型的拒绝理由=人话+照说指引（不要提错误码）；窗内知情卡同步人话化——
    // 原码只留在结构化日志（isolation_guard_deny）供排查。
    this.raiseFenceCardForSession(sid, '协作守卫：已拦下一次越界读写（对外协作只能访问对外工作区与随信附件，本次操作没有放开通道）。')
      .catch((e) => console.warn('[a2a-edge-collab] fence card raise failed:', String(e?.message ?? e).slice(0, 120)))
    return { kind: 'deny', reason: message }
  }

  /** 按会话出围栏知情卡（scanFenceDenials 与 pre-execute 守卫共用；引擎内按
   *  thread 去重 pending）。返回 {ok, approvalId?, deduped?} 或 null（无数值）。 */
  async raiseFenceCardForSession(sessionId, sample) {
    if (!this.sessionController?.inspect || !this.approvals?.raiseFenceCard) return null
    const tid = (Object.entries(readThreadsSafe(this._paths)).find(([, t]) => t?.sessionId === String(sessionId))?.[0]) ?? null
    return this.approvals.raiseFenceCard({ threadId: tid, sessionId: String(sessionId), sample })
  }

  /** 路径归属判定：canonicalize（deepest-existing-ancestor realpath，处理 win32
   *  大小写/8.3 别名与未存在目标）→ 前缀 contain 于任一 allowRoot。与宿主
   *  dsh-fs-sandbox isPathUnder 同语义（可信代码路径检查，非内核边界）。 */
  _pathContainment(target, roots) { return pathContainmentVerdict(target, roots) }

  // ── r34-P2/P4：身份与设置面（spec 003 §5/§4）──────────────────────────
  /** 运行期对外名（P2）：displayNameOverride 优先（state 自有存储，announce
   *  原生可变面传播）；未设置=null → 回退 cfg.displayName。 */
  _selfNameOverride() {
    try {
      const v = readStateSafe(this._paths)?.displayNameOverride
      return (typeof v === 'string' && v.trim()) ? v.trim().slice(0, 40) : null
    } catch { return null }
  }

  /** 统一生效显示名（0.2.24）：运行期改名 override 优先，缺省回落 cfg。
   *  所有注入提示/工具描述/信封署名/会话标题一律走这里，禁再直读 displayNameOf(this.cfg)。 */
  effectiveSelfName() {
    return this._selfNameOverride() ?? displayNameOf(this.cfg)
  }

  /** 设置对外名（空=清除回退 cfg）。返回生效名。 */
  setSelfDisplayName(name) {
    const st = ensureState(this._paths)
    const v = String(name ?? '').trim()
    if (v) st.displayNameOverride = v.slice(0, 40)
    else delete st.displayNameOverride
    st.updatedAt = nowIso()
    writeStateSafe(st, this._paths)
    const effective = this.effectiveSelfName()
    this.log?.event?.('warn', 'rename_applied', { source: v ? 'override' : 'cfg-fallback', ok: true, note: 'self display name changed — propagates via next announce cycle' })
    return { ok: true, effective }
  }

  /** 联系人备注（仅本机；序列化白名单由出站装配保证——remark 不进信封字段）。 */
  setContactRemark(deviceId, remark) {
    const ok = setContactRemark(deviceId, remark, this._paths)
    this.log?.event?.('info', 'remark_updated', { deviceId: String(deviceId ?? '').slice(-8), ok, note: 'contact remark updated (local-only, never wire-visible)' })
    return { ok }
  }

  /** 联系人详情聚合（P2 详情面板数据源）：真名/备注/IP/版本/配对/指纹/在线。 */
  async contactDetail(deviceId) {
    const P = this._paths
    const c = readContactsSafe(P)[String(deviceId)] ?? null
    if (!c) return { available: false }
    let snap = null
    try { snap = this.edge?.discoverySnapshot?.() ?? null } catch { snap = null }
    const peer = (snap?.peers ?? []).find((p) => String(p?.deviceId ?? '') === String(deviceId)) ?? null
    let pairAt = null
    try {
      const led = JSON.parse(readFileSync(join(baseDir(P), 'a2a-pairing-pending.json'), 'utf8'))
      const dec = Object.values(led?.decided ?? {}).find((d) => String(d?.deviceId ?? '') === String(deviceId))
      if (dec?.at) pairAt = new Date(Number(dec.at)).toISOString()
    } catch { /* pairing ledger unavailable → null */ }
    if (!pairAt) {
      // 发起侧真源：pairing.json contacts[].pairedAt（ISO 串；decided 只在
      // 应答侧 pending 账本——bench 实证双侧落点不同，双源兜底）。
      try {
        const pk = JSON.parse(readFileSync(join(baseDir(P), 'a2a-pairing.json'), 'utf8'))
        const pc = Object.values(pk?.contacts ?? {}).find((x) => String(x?.deviceId ?? '') === String(deviceId))
        const t = pc?.pairedAt ? (Number(pc.pairedAt) || Date.parse(pc.pairedAt)) : 0
        if (t) pairAt = new Date(t).toISOString()
      } catch { /* pairing contacts unavailable → null */ }
    }
    const ttl = Number(this.cfg?.peerTtlMs ?? 12000)
    const seenMsAgo = peer?.seenMsAgo ?? null
    const online = Boolean(peer && seenMsAgo != null && seenMsAgo <= ttl)
    return {
      available: true,
      realName: c.displayName ?? null,
      remark: c.remark ?? null,
      remarkUpdatedAt: c.remarkUpdatedAt ?? null,
      ip: peer?.ip ?? null,
      pluginVer: peer?.pluginVer ?? null,
      fpTail: (peer?.fp ?? '').slice(-8) || null,
      pairAt,
      pairMethod: pairAt ? '局域网组播发现 + 数据面配对' : null,
      online,
      lastSeenText: online ? '刚刚' : (seenMsAgo != null ? `${Math.max(1, Math.round(seenMsAgo / 1000))} 秒前` : null),
      collabSessionId: c.collabSessionId ?? null,
      quietCloseMs: this._peerQuietCloseMs(String(deviceId)),
    }
  }

  /** r34-D16 信封库投影（联系人会话转录唯一数据源，用户令 2026-12-31）：
   *  outbox/（排队待投）+ sent/（我方去信）+ inbox/.processed/（对端来信）按
   *  peer 双向全量过滤、ts 升序——「发给我的+我发出的」结构性过滤就是全部逻辑，
   *  不从宿主时间线洗。信封结构固定（id/from/to/subject/body/ts/threadId/attachments）。
   *  2026-12-31 真机批：outbox 纳入（status:'queued'，delivered:false）——排队中的
   *  直达信客户端经本 RPC 可见（「已入队，等待对方上线」的数据面）；status 字段
   *  三值 queued/sent/received，dir 语义不变（out/in）。term-*（收口注记）非信件
   *  不投影。上限 400 封防极端膨胀。 */
  async lettersForPeer(deviceId) {
    const dev = String(deviceId ?? '')
    if (dev.length < 8) return { ok: false, letters: [], reason: 'bad-deviceId' }
    const P = this._paths
    const out = []
    const collect = (dir, dirTag, statusTag) => {
      let names = []
      try { names = readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.')) } catch { names = [] }
      for (const n of names) {
        if (out.length >= 400) return
        const env = readEnvelope(dir, n)
        if (!env || typeof env !== 'object') continue
        if (String(env.id ?? '').startsWith('term-')) continue // 收口注记非信件
        const isIn = dirTag === 'in'
        const peerMatch = isIn ? String(env.fromDeviceId ?? '') === dev : String(env.toDeviceId ?? '') === dev
        if (!peerMatch) continue
        out.push({
          id: String(env.id ?? ''), dir: isIn ? 'in' : 'out', status: statusTag,
          threadId: String(env.threadId ?? '') || null,
          from: String(env.from ?? ''), to: String(env.to ?? ''), subject: String(env.subject ?? ''),
          body: String(env.body ?? ''), attachments: Array.isArray(env.attachments) ? env.attachments.length : 0,
          ts: String(env.ts ?? ''), delivered: statusTag === 'queued' ? false : env.delivered !== false,
        })
      }
    }
    collect(outboxDir(P), 'out', 'queued')
    collect(sentDir(P), 'out', 'sent')
    collect(processedDir(P), 'in', 'received')
    // 双向全量、ts 升序（投影=按时间回放完整对话）
    out.sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
    return { ok: true, letters: out }
  }

  /** P4：per-peer 静默兜底窗口（spec 003 §4）：用户设置（≥1 分钟，设置面钳制）
   *  > cfg 显式 quietCloseMs（resolveQuietCloseMs 下限 1s——部署 patch 回填 90s
   *  即旧行为，测试小窗口同路）> 600_000 地板（spec 默认 10 分钟）。 */
  /** §12.9 常开对话线判定（2026-12-31 方案 A）：联系人窗线程=key 前缀 t-cw-*
   *  （联系窗直达闸新建的行——唯一可靠标记）。**不能**用 contacts.collabSessionId
   *  或 sessionRoleOfServer 兜底：rail 物化会话（ensureThreadSession :5522）也写
   *  collabSessionId，且 sessionRoleOfServer 把 threadSend 任务会话也判 'contact'
   *  （两版前置判定都被 9 个生命周期回归证伪）。前缀标记的边界：旧版窗绑定行
   *  （无前缀，如真机 f48db710）不豁免——它们已是终态、闸本就走「作废+新建
   *  t-cw-*」路径，新常开线恒带前缀，覆盖完整。 */
  _isContactWindowThread(threadKey, entry) {
    return String(threadKey ?? '').startsWith('t-cw-')
  }

  _peerQuietCloseMs(_deviceId) {
    const global = Number(readStateSafe(this._paths)?.settings?.quietCloseMs)
    if (Number.isFinite(global) && global >= 60_000) return global
    const cfgRaw = this.cfg?.quietCloseMs
    if (Number.isFinite(Number(cfgRaw))) return resolveQuietCloseMs(cfgRaw)
    return 600_000
  }

  /** P4 设置项：分钟输入（最小 1），内部存秒——资源中心设置区数据面。 */
  setQuietCloseMinutes(minutes) {
    const n = Number(minutes)
    if (!Number.isFinite(n) || n < 1) return { ok: false, reason: 'min-1-minute' }
    const st = ensureState(this._paths)
    st.settings = { ...(st.settings ?? {}), quietCloseMs: Math.round(n * 60_000), quietCloseUpdatedAt: nowIso() }
    writeStateSafe(st, this._paths)
    this.log?.event?.('info', 'quiet_close_setting', { quietCloseMs: st.settings.quietCloseMs, ok: true, note: 'per-peer fallback window updated (minutes→seconds)' })
    return { ok: true, quietCloseMs: st.settings.quietCloseMs }
  }

  _resolvePresetHealApi() {
    let presets = this.agentPresets
    let agents = this.agents
    try { if (!presets) presets = this.ctx?.get?.('agentPresets') } catch { /* ctx.get unavailable */ }
    try { if (!agents) agents = this.ctx?.get?.('agents') } catch { /* ctx.get unavailable */ }
    return { presets, agents }
  }

  // ── 运行时 preset 自适应注册（方案 A，2026-12-30）────────────────────────────
  // 新宿主（agentPreset registry：register）走 register；旧宿主（dsh-agent-presets：
  // 文件式发现，仅 resolve/list）写 $DSH_HOME/.agent-presets/<id>；两路都不可用
  // 记 error preset_api_unavailable。所有结果存 this._presetInfo，promise 存
  // this._presetReady（引用 EDGE_PRESET_ID 的路径先 await）。

  _probeAgentPresets() {
    const ctx = this.ctx
    if (!ctx) return null
    try {
      if (typeof ctx.get === 'function') {
        const svc = ctx.get('agentPresets')
        if (svc) return svc
      }
    } catch { /* ctx.get unavailable / not booted yet */ }
    try { if (ctx.agentPresets) return ctx.agentPresets } catch { /* ignore */ }
    return null
  }

  /** 等 host inject(['agentPresets']) 回调（仅真实 cordis ctx：ctx.get 存在）。 */
  _awaitInjectedPresetService() {
    const ctx = this.ctx
    const rawTimeout = Number(this.cfg?.presetProbeTimeoutMs)
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 0 ? rawTimeout : 1500
    return new Promise((resolve) => {
      let settled = false
      const finish = (svc) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(svc ?? null)
      }
      const timer = setTimeout(() => finish(null), timeoutMs)
      timer.unref?.()
      try {
        if (typeof ctx?.inject !== 'function' || ctx.inject.length < 2) { finish(null); return }
        ctx.inject(['agentPresets'], (scope) => {
          finish(scope?.agentPresets ?? this._probeAgentPresets())
        })
      } catch { finish(null) }
    })
  }

  _initPresetRegistration() {
    this._presetReady = (async () => {
      // 让出一个微任务：构造仍同步返回（同 tick 读日志的测试只见 boot/workspace 行）。
      await Promise.resolve()
      const ctx = this.ctx
      let service = this._probeAgentPresets()
      if (!service && typeof ctx?.inject === 'function') {
        if (typeof ctx.get === 'function') {
          service = await this._awaitInjectedPresetService()
        } else {
          // 无 ctx.get 的最小 ctx：同步询问 inject；回调若晚到再补注册（幂等）。
          let syncService = null
          let injectReturned = false
          try {
            ctx.inject(['agentPresets'], (scope) => {
              const svc = scope?.agentPresets ?? this._probeAgentPresets()
              if (!svc) return
              if (!injectReturned) { syncService = svc; return }
              if (this._presetRegistrationStarted) return
              this._presetRegistrationStarted = true
              this._registerWithService(svc).catch((err) => {
                this._finishPresetRegistration({
                  mode: 'none', ok: false, status: 'registration_crashed',
                  reason: String(err?.message ?? err).slice(0, 160),
                })
              })
            })
          } catch { /* no injection support */ }
          injectReturned = true
          if (syncService) service = syncService
        }
      }
      if (service && !this._presetRegistrationStarted) {
        this._presetRegistrationStarted = true
        return await this._registerWithService(service)
      }
      if (this._presetRegistrationStarted) return this._presetInfo
      return this._finishPresetRegistration({
        mode: 'none', ok: false, status: 'unavailable',
        reason: 'agentPresets service unavailable (no register/resolve/list API)',
      })
    })()
  }

  async _waitPresetReady() {
    try { if (this._presetReady) await this._presetReady } catch { /* errors logged; degrade */ }
    return this._presetInfo
  }

  async _registerWithService(service) {
    const api = {
      register: typeof service?.register === 'function',
      resolve: typeof service?.resolve === 'function',
      list: typeof service?.list === 'function',
      select: typeof service?.select === 'function',
    }
    let result
    if (api.register) result = await this._registerModernPreset(service)
    else if (api.resolve || api.list) result = await this._registerLegacyPreset(service)
    else result = {
      mode: 'none', ok: false, status: 'unavailable',
      reason: 'agentPresets service exposes no register/resolve/list API',
    }
    return this._finishPresetRegistration({ ...result, api })
  }

  _finishPresetRegistration(result) {
    const info = (result && typeof result === 'object') ? result : { mode: 'none', ok: false, status: 'unknown' }
    this._presetInfo = info
    if (info.mode === 'none') {
      this.log.event('error', 'preset_api_unavailable', {
        ok: false, status: info.status ?? 'unavailable',
        reason: info.reason ?? 'agentPresets unavailable',
        presetId: EDGE_PRESET_ID,
        note: 'agent preset API unavailable — edge-collab-agent not registered (session create will fail with unknown preset)',
      })
    }
    this._logHostCapabilities(info)
    return info
  }

  async _registerModernPreset(service) {
    let definition = modernDefinition()
    // 0.3.0-next：profile 运行时开关（默认关）→ 按当前 profile + resolved capabilities 装配；
    // 关闭时 modernDefinition() 原样输出 0.2.25 gold 定义（行为等价）。
    if (process.env.A2A_PROFILE_RUNTIME === '1') {
      try {
        const mods = await this._ensureAgentModules()
        const profiles = mods.store.list().profiles ?? []
        const profile = profiles.find((x) => x.id === DEFAULT_PROFILE_ID) ?? profiles[0] ?? null
        if (profile) {
          const asm = mods.assembler.assemble(profile, null, { registry: mods.registry })
          if (asm.ok && asm.descriptor?.preset?.definition) definition = asm.descriptor.preset.definition
        }
      } catch (err) {
        try { this.log?.event?.('warn', 'preset_profile_assembly_failed', { ok: false, note: String(err?.message ?? err).slice(0, 200) }) } catch { /* logging never blocks */ }
      }
    }
    try {
      const returned = await service.register(definition)
      let dispose = null
      if (typeof returned === 'function') dispose = returned
      else if (returned && typeof returned.dispose === 'function') dispose = () => returned.dispose()
      if (dispose) {
        if (this._stopping) { try { await dispose() } catch { /* best-effort */ } }
        else this._presetDispose = dispose
      }
      console.warn('[a2a-edge-collab] preset registered via agentPresets.register: ' + EDGE_PRESET_ID)
      return { mode: 'register', ok: true, status: 'registered', presetId: EDGE_PRESET_ID, alreadyPresent: false }
    } catch (err) {
      const reason = String(err?.message ?? err).slice(0, 200)
      if (/duplicate agent preset|already (?:exists|registered)|duplicate preset/i.test(reason)) {
        // 启动时同 id 已存在（热重载/重复装载）→ 幂等视为就绪，不重复注册。
        return { mode: 'register', ok: true, status: 'already_present', presetId: EDGE_PRESET_ID, alreadyPresent: true }
      }
      console.error('[a2a-edge-collab] preset register failed: ' + reason)
      this.log.event('error', 'preset_register_failed', {
        ok: false, status: 'register_failed', reason,
        presetId: EDGE_PRESET_ID,
        note: 'agentPresets.register failed — edge-collab-agent unavailable',
      })
      return { mode: 'register', ok: false, status: 'register_failed', presetId: EDGE_PRESET_ID, reason }
    }
  }

  async _registerLegacyPreset(service) {
    const root = resolveDshRoot()
    const dir = join(root, '.agent-presets', EDGE_PRESET_ID)
    let files
    try {
      files = legacyPresetFiles()
    } catch (err) {
      const reason = String(err?.message ?? err).slice(0, 180)
      console.error(`[a2a-edge-collab] legacy preset template read failed: ${reason}`)
      this.log.event('error', 'preset_file_write_failed', {
        ok: false, status: 'template_read_failed', reason,
        presetDir: dir, note: 'legacy preset template unreadable — file preset not written',
      })
      return { mode: 'file', ok: false, status: 'template_read_failed', presetDir: dir, reason }
    }
    const wrote = []
    try {
      mkdirSync(dir, { recursive: true })
      for (const [name, content] of Object.entries(files)) {
        const target = join(dir, name)
        let current = null
        try { current = readFileSync(target, 'utf8') } catch { current = null }
        if (current === content) continue
        const tmp = join(dir, `.${name}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`)
        writeFileSync(tmp, content, 'utf8')
        try { renameSync(tmp, target) } catch (err) { try { unlinkSync(tmp) } catch { /* ignore */ } throw err }
        wrote.push(name)
      }
    } catch (err) {
      const reason = String(err?.message ?? err).slice(0, 180)
      console.error(`[a2a-edge-collab] legacy preset file write failed (${dir}): ${reason}`)
      this.log.event('error', 'preset_file_write_failed', {
        ok: false, status: 'write_failed', reason,
        presetDir: dir, note: 'legacy file preset write failed — edge-collab-agent unavailable',
      })
      return { mode: 'file', ok: false, status: 'write_failed', presetDir: dir, reason }
    }
    if (wrote.length > 0) {
      console.warn(`[a2a-edge-collab] legacy agent preset written: ${dir} (${wrote.join(', ')})`)
      this.log.event('info', 'preset_file_written', {
        ok: true, status: 'written', presetDir: dir, files: wrote,
        note: 'legacy file preset materialized at ' + dir,
      })
    }
    // 可选复核：旧 roster 的 resolve/list 每次重读目录（无缓存），写后立即可见。
    let verify = null
    if (typeof service.resolve === 'function') {
      try {
        const resolved = await service.resolve(EDGE_PRESET_ID)
        if (resolved && resolved.broken) verify = { ok: false, status: 'broken', reason: String(resolved.broken).slice(0, 200) }
        else verify = { ok: true }
      } catch (err) {
        verify = { ok: false, status: 'resolve_failed', reason: String(err?.message ?? err).slice(0, 200) }
      }
    } else if (typeof service.list === 'function') {
      try {
        const list = await service.list()
        const row = Array.isArray(list) ? list.find((x) => x?.id === EDGE_PRESET_ID) : null
        if (!row) verify = { ok: false, status: 'not_listed', reason: 'edge-collab-agent absent from agentPresets.list()' }
        else if (row.broken) verify = { ok: false, status: 'broken', reason: String(row.broken).slice(0, 200) }
        else verify = { ok: true }
      } catch (err) {
        verify = { ok: false, status: 'list_failed', reason: String(err?.message ?? err).slice(0, 200) }
      }
    }
    if (verify && verify.ok === false) {
      console.error(`[a2a-edge-collab] legacy preset verify failed: ${verify.status} ${verify.reason}`)
      this.log.event('error', 'preset_file_verify_failed', {
        ok: false, status: verify.status, reason: verify.reason,
        presetDir: dir, note: 'legacy file preset failed roster verification',
      })
      return { mode: 'file', ok: false, status: verify.status, presetDir: dir, reason: verify.reason, wrote }
    }
    return {
      mode: 'file', ok: true,
      status: wrote.length ? 'written' : 'up_to_date',
      presetDir: dir, wrote, verified: Boolean(verify),
    }
  }

  _probePackageVersion(name) {
    try {
      const req = createRequire(import.meta.url)
      let pkgPath = null
      try { pkgPath = req.resolve(`${name}/package.json`) } catch { pkgPath = req.resolve(name) }
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8'))
      return typeof parsed?.version === 'string' ? parsed.version : null
    } catch { return null }
  }

  _probePackageInstalled(name) {
    try {
      const req = createRequire(import.meta.url)
      try { req.resolve(`${name}/package.json`); return true } catch { req.resolve(name); return true }
    } catch { return false }
  }

  /** 启动能力快照：host preset 模式 / sidebarRight / 各包版本（只记录，不做字符串判断）。 */
  _logHostCapabilities(info = this._presetInfo) {
    try {
      const ctx = this.ctx
      const hasService = (name) => {
        try { if (typeof ctx?.get === 'function' && ctx.get(name)) return true } catch { /* ignore */ }
        try { if (ctx && ctx[name]) return true } catch { /* ignore */ }
        return false
      }
      const sidebarRight = hasService('sidebarRight') || hasService('sidebarRightTabs')
        || this._probePackageInstalled('@deepseek-ai/dsh-client-ui-sidebar-right')
      const api = info?.api ?? {}
      this.log.event('debug', 'host_capabilities', {
        presetMode: info?.mode ?? 'none',
        presetOk: info?.ok === true,
        presetId: EDGE_PRESET_ID,
        presetStatus: info?.status ?? 'unknown',
        presetApiRegister: api.register === true,
        presetApiResolve: api.resolve === true,
        presetApiList: api.list === true,
        presetApiSelect: api.select === true,
        sidebarRight,
        dshToolsVersion: this._probePackageVersion('@deepseek-ai/dsh-tools'),
        dshCliVersion: this._probePackageVersion('@deepseek-ai/dsh'),
        dshWebAppVersion: this._probePackageVersion('@deepseek-ai/dsh-web-app'),
        presetRegistryVersion: this._probePackageVersion('@deepseek-ai/dsh-agent-preset-registry'),
        legacyPresetsVersion: this._probePackageVersion('@deepseek-ai/dsh-agent-presets'),
        nodeVersion: process.versions?.node ?? null,
        note: `host capabilities: presetMode=${info?.mode ?? 'none'} presetOk=${info?.ok === true} sidebarRight=${sidebarRight}`,
      })
    } catch { /* capability logging never blocks startup */ }
  }

  /** 会话是否 blank（无 turn/start 且 turnBoundary 未开回合/无历史回合）。 */
  async _sessionLooksBlank(sid) {
    const sc = this.sessionController
    if (typeof sc?.inspect !== 'function') return null
    try {
      const info = await sc.inspect(String(sid), AbortSignal.timeout(4000))
      const events = Array.isArray(info?.events) ? info.events : null
      if (!events) return null
      if (events.some((e) => e?.type === 'turn/start')) return false
      const boundary = info?.projections?.values?.turnBoundary ?? info?.meta?.turnBoundary
      if (boundary && typeof boundary === 'object') {
        if (boundary.openTurnStartSeq !== null && boundary.openTurnStartSeq !== undefined) return false
        if (Number(boundary.lastTurn ?? 0) > 0) return false
      }
      return true
    } catch { return null }
  }

  /** 预设自愈（2026-12-30 裸装阻塞根因修复）：宿主 `reuseLive` 在 blank 会话上
   *  按默认 preset（standard）调 `presets.select` → 置顶 edge 会话被降级。这里优先
   *  用宿主公开面重新选回 edge-collab-agent，保持同一 sessionId：
   *   ① agentPresets.select(liveAgent, edge)（live blank，零副作用，事件路径用）；
   *   ② sessionController.create({sessionId, cwd, agentPreset}) 命名复用（冷 blank 兜底）。
   *  返回 { ok, sessionId?, replacedSessionId?, locked?, reason? }；宿主明确拒绝
   *  复用并新建了会话时返回 replacedSessionId 供调用方采纳。
   *  同会话并发调用共享同一 in-flight Promise（事件路径与 20s tick 不互踩）。 */
  _selfHealEdgePreset(sid, opts = {}) {
    const target = String(sid ?? '')
    if (!target) return Promise.resolve({ ok: false, reason: 'no_session' })
    if (this._stopping) return Promise.resolve({ ok: false, stopped: true, reason: 'plugin_stopped' })
    // In-flight key must include allowNamedCreate: event path (select-only) and
    // tick path (full heal incl. named reuse) have different contracts — sharing
    // one promise let an event-path {ok:false} poison the tick, which then
    // discarded a recoverable blank pin instead of reusing it by name.
    const allowNamedCreate = opts.allowNamedCreate !== false
    const key = `${target}|${allowNamedCreate ? 'full' : 'select'}`
    const api = this._presetHealInFlight ?? (this._presetHealInFlight = new Map())
    const pending = api.get(key)
    if (pending) return pending
    const task = this._selfHealEdgePresetInner(target, opts).finally(() => {
      if (api.get(key) === task) api.delete(key)
    })
    api.set(key, task)
    return task
  }

  async _selfHealEdgePresetInner(target, opts = {}) {
    const { fromPreset = null, source = 'ensure', cwd = null, blank = undefined, allowNamedCreate = true } = opts
    const startedAt = Date.now()
    const isStopped = () => this._stopping === true
    const stoppedResult = () => ({ ok: false, stopped: true, reason: 'plugin_stopped' })
    const logEvent = (level, code, fields = {}) => { try { this.log?.event?.(level, code, fields) } catch { /* logging never blocks heal */ } }
    if (isStopped()) return stoppedResult()
    await this._waitPresetReady()
    if (isStopped()) return stoppedResult()
    try {
      const { presets, agents } = this._resolvePresetHealApi()
      let lastReason = null
      let lastCode = null
      if (presets && typeof presets.select === 'function' && agents && typeof agents.get === 'function') {
        const agent = agents.get(target)
        if (agent) {
          try {
            const selected = await presets.select(agent, EDGE_PRESET_ID)
            if (isStopped()) return stoppedResult()
            let selectedPreset = null
            let verified = false
            if (typeof selected === 'string' && selected.trim()) {
              selectedPreset = selected.trim()
              if (selectedPreset === EDGE_PRESET_ID) verified = true
              else {
                lastCode = 'preset-mismatch'
                lastReason = `presets.select returned ${selectedPreset} ≠ ${EDGE_PRESET_ID}`
              }
            } else if (selected === undefined || selected === null || (typeof selected === 'string' && !selected.trim())) {
              // Unknown return contract (void/null/empty): recheck via session
              // inspect; never claim restored on an unverified select result.
              const scCheck = this.sessionController
              if (typeof scCheck?.inspect === 'function') {
                try {
                  const info = await scCheck.inspect(target, AbortSignal.timeout(4000))
                  if (isStopped()) return stoppedResult()
                  const pv = info?.projections?.values
                  const cands = [
                    info?.meta && Object.prototype.hasOwnProperty.call(info.meta, 'agentPreset') ? info.meta.agentPreset : undefined,
                    pv && Object.prototype.hasOwnProperty.call(pv, 'agentPreset') ? pv.agentPreset : undefined,
                  ]
                  const v = cands.find((x) => x !== undefined)
                  if (v !== undefined) {
                    selectedPreset = v === null ? null : String(v)
                    if (selectedPreset === EDGE_PRESET_ID) verified = true
                    else {
                      lastCode = 'preset-mismatch'
                      lastReason = `session preset ${selectedPreset ?? '(default)'} ≠ ${EDGE_PRESET_ID} after presets.select`
                    }
                  }
                } catch { /* inspect unavailable → remain unverified */ }
              }
              if (!verified && !lastReason) {
                lastCode = 'select-unverified'
                lastReason = 'presets.select result unverified (undefined/null)'
              }
            } else {
              lastCode = 'select-invalid'
              lastReason = `presets.select returned invalid result (${typeof selected})`
            }
            if (verified) {
              logEvent('info', 'edge_preset_selfheal', {
                ok: true, status: 'restored', sessionId: target, preset: fromPreset, expectedPreset: EDGE_PRESET_ID,
                selectedPreset: selectedPreset ?? EDGE_PRESET_ID, source, mode: 'presets_select', durationMs: Date.now() - startedAt,
                note: `edge preset restored on ${String(source)} path (${String(fromPreset ?? '(default)')} → ${EDGE_PRESET_ID})`,
              })
              console.warn(`[a2a-edge-collab] preset self-heal: restored ${EDGE_PRESET_ID} on ${target.slice(0, 28)} (was ${String(fromPreset ?? '(default)')}, source=${source})`)
              return { ok: true, sessionId: target, mode: 'presets_select' }
            }
            logEvent('warn', 'edge_preset_selfheal_failed', {
              ok: false, status: lastCode === 'preset-mismatch' ? 'preset_mismatch' : 'unverified',
              sessionId: target, reason: lastReason, preset: fromPreset, selectedPreset,
              expectedPreset: EDGE_PRESET_ID, source, mode: 'presets_select', durationMs: Date.now() - startedAt,
              note: lastReason ?? 'presets.select did not restore the edge preset',
            })
          } catch (err) {
            if (isStopped()) return stoppedResult()
            lastCode = String(err?.code ?? err?.error?.code ?? err?.details?.code ?? '')
            lastReason = String(err?.message ?? err).slice(0, 140)
            if (lastCode === 'agent-preset/locked' || lastCode === 'agent-preset-locked' || /already started|locked/i.test(lastReason)) {
              logEvent('warn', 'edge_preset_selfheal_failed', {
                ok: false, status: 'locked', sessionId: target, reason: lastReason, preset: fromPreset,
                expectedPreset: EDGE_PRESET_ID, source, mode: 'presets_select', durationMs: Date.now() - startedAt,
                note: 'session already started; preset cannot be switched in place',
              })
              return { ok: false, locked: true, reason: lastReason, mode: 'presets_select' }
            }
          }
        } else {
          lastReason = 'no_live_agent'
        }
      } else {
        lastReason = 'preset_api_unavailable'
      }
      if (isStopped()) return stoppedResult()
      if (!allowNamedCreate) return { ok: false, reason: lastReason ?? 'unavailable', code: lastCode }
      const sc = this.sessionController
      if (!sc || typeof sc.create !== 'function') return { ok: false, unavailable: true, reason: lastReason ?? 'sessionController unavailable' }
      let isBlank = blank
      if (typeof isBlank !== 'boolean') isBlank = await this._sessionLooksBlank(target)
      if (isStopped()) return stoppedResult()
      if (isBlank !== true) return { ok: false, reason: lastReason ?? 'session_not_blank', blank: isBlank }
      const healCwd = (typeof cwd === 'string' && cwd) ? cwd : (typeof this.workspaceRoot === 'string' ? this.workspaceRoot : '')
      if (!healCwd) return { ok: false, reason: 'no_cwd' }
      const r = await sc.create({ sessionId: target, cwd: healCwd, agentPreset: EDGE_PRESET_ID })
      if (isStopped()) return stoppedResult()
      if (String(r?.sessionId ?? '') === target) {
        logEvent('info', 'edge_preset_selfheal', {
          ok: true, status: 'restored', sessionId: target, preset: fromPreset, expectedPreset: EDGE_PRESET_ID,
          selectedPreset: EDGE_PRESET_ID, source, mode: 'session_create_reuse', durationMs: Date.now() - startedAt,
          note: `edge preset restored via named session reuse (${String(fromPreset ?? '(default)')} → ${EDGE_PRESET_ID})`,
        })
        console.warn(`[a2a-edge-collab] preset self-heal: restored ${EDGE_PRESET_ID} on ${target.slice(0, 28)} via named reuse (was ${String(fromPreset ?? '(default)')}, source=${source})`)
        return { ok: true, sessionId: target, mode: 'session_create_reuse' }
      }
      return {
        ok: false,
        replacedSessionId: typeof r?.sessionId === 'string' ? r.sessionId : null,
        reason: 'named session not reused',
        mode: 'session_create_reuse',
      }
    } catch (err) {
      if (isStopped()) return stoppedResult()
      const reason = String(err?.message ?? err).slice(0, 140)
      logEvent('warn', 'edge_preset_selfheal_failed', {
        ok: false, status: 'failed', sessionId: target, reason, preset: fromPreset,
        expectedPreset: EDGE_PRESET_ID, source, durationMs: Date.now() - startedAt, note: 'preset self-heal failed',
      })
      return { ok: false, reason }
    }
  }

  /** 弃钉（memory+ledger 同步清理）+ 重置 create 频闸（弃钉换新不是刷建，不能
   *  被 5min 频闸锁死——2026-12-30 裸装实测 rate_limited 根因）。 */
  _discardEdgePin(sid, { source = 'memory', reason = 'stale pin', preset = undefined, workspaceRoot = null, note = null } = {}) {
    const old = String(sid ?? '')
    let ledgerCleared = true
    let ledgerError = null
    try {
      const st = readStateSafe(this._paths)
      const rest = { ...st }
      let changed = false
      const pinKeys = ['edgeSessionId', 'edgeWorkspaceId', 'edgeSessionCwd']
      for (const k of pinKeys) {
        if (Object.prototype.hasOwnProperty.call(rest, k)) { delete rest[k]; changed = true }
      }
      if (changed) {
        const wrote = writeStateSafe(rest, this._paths)
        if (!wrote) {
          ledgerCleared = false
          ledgerError = 'state ledger write failed'
        } else {
          // Read-back verify: pin must not remain after discard.
          const after = readStateSafe(this._paths)
          if (pinKeys.some((k) => after[k] !== undefined)) {
            ledgerCleared = false
            ledgerError = 'pin still present after ledger write'
          }
        }
      }
    } catch (err) {
      ledgerCleared = false
      ledgerError = String(err?.message ?? err).slice(0, 120)
    }
    if (ledgerCleared) {
      this.edgeSessionId = null
      // 弃钉换新不是刷建，重置 create 频闸；仅账本确已清钉才重置——写失败时保持
      // 原频闸，避免每 20s tick 重复「弃钉→重置→create」循环。
      this._lastReplySessionCreate = 0
      this._rateDiagTicks = 0
    }
    const fields = {
      sessionId: old, source, reason, ok: false, status: ledgerCleared ? 'discarded' : 'ledger_write_failed',
      ...(ledgerError ? { ledgerError } : {}),
      ...(preset !== undefined ? { preset: preset ?? null, expectedPreset: EDGE_PRESET_ID } : {}),
      ...(workspaceRoot ? { workspaceRoot: String(workspaceRoot) } : {}),
      note: note ?? `${source} pinned session discarded: ${reason}`,
    }
    if (ledgerCleared) {
      console.warn(`[a2a-edge-collab] ISOLATION: ${source} edge session ${old.slice(0, 28)} ${reason}${workspaceRoot ? ' (' + workspaceRoot + ')' : ''} — discarding stale pin (fresh create in edge workspace)`)
      try { this.log?.event?.('warn', 'session_isolation_discard', fields) } catch { /* logging never blocks discard */ }
    } else {
      console.warn(`[a2a-edge-collab] ISOLATION: ${source} edge session ${old.slice(0, 28)} ${reason}${workspaceRoot ? ' (' + workspaceRoot + ')' : ''} — pin discard failed (${ledgerError}); create rate gate kept`)
      try { this.log?.event?.('warn', 'session_discard_ledger_failed', fields) } catch { /* logging never blocks discard */ }
    }
  }

  // 自动标题生成被取代；displayName 变化时重钉。跨重启稳定复用，不重复创建。
  /** 会话创建/复用统一入口：先走原逻辑，成功后将会话绑定到 Profile（默认 profile 兼容 0.2.25）。 */
  async ensureEdgeSession(opts = {}) {
    const sid = await this._ensureEdgeSessionCore(opts)
    if (sid) await this._bindEdgeSessionProfile(sid, { profileId: opts?.profileId })
    return sid
  }

  async _ensureEdgeSessionCore() {
    const startedAt = Date.now()
    const ev = (level, code, fields = {}) => { try { this.log?.event?.(level, code, fields) } catch { /* logging never blocks session ensure */ } }
    if (this._stopping) return null
    const sc = this.sessionController
    if (!sc?.create) return null
    // 运行时 preset 注册（新宿主 register / 旧宿主文件式）必须先落定。
    await this._waitPresetReady()
    if (this._stopping) return null
    const wanted = this.effectiveSelfName()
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
      ev('warn', 'edge_session_ensure_failed', {
        ok: false, status: 'list_failed', reason: why, durationMs: Date.now() - startedAt,
        note: `edge list failed: ${why}`,
      })
      if (this.edgeSessionId) {
        console.warn(`[a2a-edge-collab] edge list failed (${why}) — REUSING pinned session ${this.edgeSessionId.slice(0, 28)} (no create on list failure)`)
        ev('debug', 'edge_session_ensure', {
          ok: true, status: 'reuse', source: 'list_failed_memory', sessionId: String(this.edgeSessionId),
          reuse: 'memory', reason: why, durationMs: Date.now() - startedAt,
          note: 'list failed — reused memory pin (no create on list failure)',
        })
        return this.edgeSessionId
      }
      const st = readStateSafe(this._paths)
      if (typeof st.edgeSessionId === 'string' && st.edgeSessionId) {
        this.edgeSessionId = st.edgeSessionId
        console.warn(`[a2a-edge-collab] edge list failed (${why}) — REUSING ledger session ${st.edgeSessionId.slice(0, 28)}`)
        ev('debug', 'edge_session_ensure', {
          ok: true, status: 'reuse', source: 'list_failed_ledger', sessionId: String(st.edgeSessionId),
          reuse: 'ledger', reason: why, durationMs: Date.now() - startedAt,
          note: 'list failed — reused ledger pin (no create on list failure)',
        })
        return st.edgeSessionId
      }
      if ((this._listDiagTicks ?? 0) < 3) { this._listDiagTicks = (this._listDiagTicks ?? 0) + 1; console.warn(`[a2a-edge-collab] edge list failed (${why}) and no pinned session — this tick stays without a session`) }
      ev('warn', 'edge_session_ensure', {
        ok: false, status: 'list_failed', reason: why, durationMs: Date.now() - startedAt,
        note: 'list failed and no pinned session — tick stays without a session',
      })
      return null
    }
    if (this._stopping) return null
    // ①/② 存活复用 + displayName 变化时重钉标题
    const reuse = (sessionId) => {
      if (this._stopping) return null
      this.edgeSessionId = sessionId
      try { this.startTurnEventWatch() } catch { /* watcher best-effort */ }
      const st = readStateSafe(this._paths)
      const patch = {}
      if (st.edgeSessionId !== sessionId) patch.edgeSessionId = sessionId
      if (st.displayName !== wanted) patch.displayName = wanted
      if (Object.keys(patch).length) writeStateSafe({ ...st, ...patch }, this._paths)
      if (patch.displayName || patch.edgeSessionId || this._renamedFor !== wanted) {
        this._renamedFor = wanted
        if (typeof sc.rename === 'function') {
          Promise.resolve(sc.rename({ sessionId, title: wanted }))
            .then(() => { console.warn(`[a2a-edge-collab] edge session titled "${wanted}" (${sessionId.slice(0, 28)})`) })
            .catch((e) => {
              console.warn('[a2a-edge-collab] edge session rename failed:', String(e?.message ?? e).slice(0, 120))
              ev('warn', 'edge_session_rename_failed', {
                sessionId: String(sessionId), reason: String(e?.message ?? e).slice(0, 120), ok: false,
                durationMs: Date.now() - startedAt, note: 'edge session rename failed',
              })
            })
        }
      }
      return sessionId
    }
    // 隔离守卫（2026-12-29 强隔离单）：pin 复用必须落点验证——会话 cwd 必须等于
    // 实际对外工作区 path。陈旧 pin（前架构期把对外会话建进用户工作区/归档堆，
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
    // path 键控主查（2026-12-29 裁定升级；P1-8 抽公共 resolveEdgeWorkspaceRow）：
    // registry 全局共享，同名 row 可能属于别家 dataDir 实例；path 不一致 → 视同
    // 不存在 → 走 resolveByPath/create 自建本实例专属 row（同 title 多 row 共存）。
    // D3：解析/重建逻辑抽到 ensureEdgeWorkspaceRow，与 guardRowMembership 共用。
    if (reg && this.workspaceRoot) edgeWs = await this.ensureEdgeWorkspaceRow()
    if (this._stopping) return null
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
    // #6：复用旧会话前校验 agentPreset（升级前旧会话=默认预设，无 bridge 上下文与
    // a2a_send 工具）。list 行 projections/agentPreset 或 header 有值即判定；
    // 元数据不可读时用 inspect().meta 兜底；仍未知则不误杀（诚实保留）。
    const rowById = new Map((listRows ?? []).map((row) => [String(row?.sessionId ?? row?.id ?? ''), row]))
    const presetFromRow = (row) => {
      if (!row || typeof row !== 'object') return { known: false }
      const pv = row.projections?.values
      const cands = [
        Object.prototype.hasOwnProperty.call(row, 'agentPreset') ? row.agentPreset : undefined,
        pv && Object.prototype.hasOwnProperty.call(pv, 'agentPreset') ? pv.agentPreset : undefined,
        row.header && Object.prototype.hasOwnProperty.call(row.header, 'agentPreset') ? row.header.agentPreset : undefined,
      ]
      const v = cands.find((x) => x !== undefined)
      if (v === undefined) return { known: false }
      return { known: true, value: v === null ? null : String(v) }
    }
    const sessionPreset = async (sid) => {
      const fromRow = presetFromRow(rowById.get(String(sid)))
      if (fromRow.known) return { ...fromRow, source: 'list' }
      if (typeof sc.inspect === 'function') {
        try {
          const info = await sc.inspect(sid, AbortSignal.timeout(4000))
          const meta = info?.meta ?? info?.header ?? null
          const pv = info?.projections?.values
          const cands = [
            meta && typeof meta === 'object' && Object.prototype.hasOwnProperty.call(meta, 'agentPreset') ? meta.agentPreset : undefined,
            pv && Object.prototype.hasOwnProperty.call(pv, 'agentPreset') ? pv.agentPreset : undefined,
          ]
          const v = cands.find((x) => x !== undefined)
          if (v !== undefined) return { known: true, value: v === null ? null : String(v), source: 'inspect' }
        } catch { /* inspect unavailable → treat as unknown */ }
      }
      return { known: false, value: undefined, source: 'unavailable' }
    }
    const isPresetMismatch = (pc) => pc.known && String(pc.value ?? '') !== EDGE_PRESET_ID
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
          ev('info', 'attach_selfheal', {
            sessionId: String(sid), workspaceId: String(edgeWs.id ?? ''), ok: true, status: 'attached',
            source: 'edge_session', note: 'edge session attached to workspace row (self-heal)',
          })
        }
      } catch (err) {
        const reason = String(err?.message ?? err).slice(0, 140)
        console.warn('[a2a-edge-collab] workspace attach self-heal failed:', reason)
        ev('warn', 'attach_selfheal', {
          sessionId: String(sid), workspaceId: String(edgeWs.id ?? ''), ok: false, status: 'attach_failed',
          reason, source: 'edge_session', note: `workspace attach self-heal failed: ${reason}`,
        })
      }
    }
    const wsPath = edgeWs?.path || this.workspaceRoot
    if (this.edgeSessionId && alive.has(this.edgeSessionId)) {
      if (!usableEdgeSession(this.edgeSessionId)) {
        const reason = pinDeadReason(this.edgeSessionId)
        this._discardEdgePin(this.edgeSessionId, { source: 'memory', reason, workspaceRoot: wsPath, note: `in-memory edge session discarded: ${reason}` })
      } else {
        const pc = await sessionPreset(this.edgeSessionId)
        if (isPresetMismatch(pc)) {
          const sidNow = this.edgeSessionId
          const reason = `agentPreset ${pc.value ?? '(default)'} ≠ ${EDGE_PRESET_ID}`
          const row = rowById.get(String(sidNow))
          const healed = await this._selfHealEdgePreset(sidNow, {
            fromPreset: pc.value, source: 'memory', cwd: wsPath,
            blank: typeof row?.blank === 'boolean' ? row.blank : undefined,
          })
          if (this._stopping || healed.stopped) return null
          if (healed.ok) {
            await ensureRowMembership(sidNow)
            this.log.event('debug', 'session_reuse', { threadId: null, note: 'memory pin (preset self-healed) ' + String(sidNow).slice(0, 20) })
            ev('info', 'edge_session_ensure', {
              ok: true, status: 'reuse', source: 'memory', sessionId: String(sidNow), reuse: 'memory',
              presetSelfHealed: true, durationMs: Date.now() - startedAt, note: 'reused memory pin after preset self-heal',
            })
            return reuse(sidNow)
          }
          if (healed.replacedSessionId) {
            const newSid = String(healed.replacedSessionId)
            this._discardEdgePin(sidNow, {
              source: 'memory', reason, preset: pc.value ?? null, workspaceRoot: wsPath,
              note: `in-memory edge session discarded (host created replacement ${newSid.slice(0, 20)}): ${reason}`,
            })
            this._lastReplySessionCreate = Date.now()
            await ensureRowMembership(newSid)
            this.log.event('info', 'edge_preset_selfheal', {
              ok: true, status: 'replaced', sessionId: String(sidNow), newSessionId: newSid, preset: pc.value ?? null,
              expectedPreset: EDGE_PRESET_ID, source: 'memory', mode: 'session_create_reuse', durationMs: Date.now() - startedAt,
              note: 'host declined named blank reuse; adopted replacement edge-preset session',
            })
            ev('info', 'edge_session_ensure', {
              ok: true, status: 'reuse', source: 'memory', sessionId: newSid, reuse: 'memory',
              presetSelfHealed: true, replacedSessionId: newSid, durationMs: Date.now() - startedAt,
              note: 'replaced unrecoverable pin with fresh edge-preset session',
            })
            return reuse(newSid)
          }
          this._discardEdgePin(sidNow, {
            source: 'memory', reason, preset: pc.value ?? null, workspaceRoot: wsPath,
            note: `in-memory edge session discarded: ${reason}`,
          })
        } else {
          await ensureRowMembership(this.edgeSessionId)
          this.log.event('debug', 'session_reuse', { threadId: null, note: 'memory pin ' + String(this.edgeSessionId).slice(0, 20) })
          ev('debug', 'edge_session_ensure', {
            ok: true, status: 'reuse', source: 'memory', sessionId: String(this.edgeSessionId), reuse: 'memory',
            durationMs: Date.now() - startedAt, note: 'reused memory pin',
          })
          return reuse(this.edgeSessionId)
        }
      }
    }
    const pinned = (typeof readStateSafe(this._paths).edgeSessionId === 'string') ? readStateSafe(this._paths).edgeSessionId : null
    if (pinned && alive.has(pinned)) {
      if (!usableEdgeSession(pinned)) {
        const reason = pinDeadReason(pinned)
        this._discardEdgePin(pinned, { source: 'ledger', reason, workspaceRoot: wsPath, note: `ledger pinned session discarded: ${reason}` })
      } else {
        const pc = await sessionPreset(pinned)
        if (isPresetMismatch(pc)) {
          const reason = `agentPreset ${pc.value ?? '(default)'} ≠ ${EDGE_PRESET_ID}`
          const row = rowById.get(String(pinned))
          const healed = await this._selfHealEdgePreset(pinned, {
            fromPreset: pc.value, source: 'ledger', cwd: wsPath,
            blank: typeof row?.blank === 'boolean' ? row.blank : undefined,
          })
          if (this._stopping || healed.stopped) return null
          if (healed.ok) {
            await ensureRowMembership(pinned)
            this.log.event('debug', 'session_reuse', { threadId: null, note: 'ledger pin (preset self-healed) ' + String(pinned).slice(0, 20) })
            ev('info', 'edge_session_ensure', {
              ok: true, status: 'reuse', source: 'ledger', sessionId: String(pinned), reuse: 'ledger',
              presetSelfHealed: true, durationMs: Date.now() - startedAt, note: 'reused ledger pin after preset self-heal',
            })
            return reuse(pinned)
          }
          if (healed.replacedSessionId) {
            const newSid = String(healed.replacedSessionId)
            this._discardEdgePin(pinned, {
              source: 'ledger', reason, preset: pc.value ?? null, workspaceRoot: wsPath,
              note: `ledger pinned session discarded (host created replacement ${newSid.slice(0, 20)}): ${reason}`,
            })
            this._lastReplySessionCreate = Date.now()
            await ensureRowMembership(newSid)
            this.log.event('info', 'edge_preset_selfheal', {
              ok: true, status: 'replaced', sessionId: String(pinned), newSessionId: newSid, preset: pc.value ?? null,
              expectedPreset: EDGE_PRESET_ID, source: 'ledger', mode: 'session_create_reuse', durationMs: Date.now() - startedAt,
              note: 'host declined named blank reuse; adopted replacement edge-preset session',
            })
            ev('info', 'edge_session_ensure', {
              ok: true, status: 'reuse', source: 'ledger', sessionId: newSid, reuse: 'ledger',
              presetSelfHealed: true, replacedSessionId: newSid, durationMs: Date.now() - startedAt,
              note: 'replaced unrecoverable ledger pin with fresh edge-preset session',
            })
            return reuse(newSid)
          }
          this._discardEdgePin(pinned, {
            source: 'ledger', reason, preset: pc.value ?? null, workspaceRoot: wsPath,
            note: `ledger pinned session discarded: ${reason}`,
          })
        } else {
          await ensureRowMembership(pinned)
          this.log.event('debug', 'session_reuse', { threadId: null, note: 'ledger pin ' + String(pinned).slice(0, 20) })
          ev('debug', 'edge_session_ensure', {
            ok: true, status: 'reuse', source: 'ledger', sessionId: String(pinned), reuse: 'ledger',
            durationMs: Date.now() - startedAt, note: 'reused ledger pin',
          })
          return reuse(pinned)
        }
      }
    }
    // ③ create（A5② 频率闸：同窗内最多 1 次，缺省 5 分钟——只在 create 成功后
    // 消耗窗口；失败的 create（如依赖插件尚未激活）不烧窗口，下一拍立即重试）
    const nowMs = Date.now()
    const minGap = replySessionCreateMinIntervalMs(this.cfg)
    if (nowMs - this._lastReplySessionCreate < minGap) {
      if (this.edgeSessionId) return this.edgeSessionId
      if ((this._rateDiagTicks ?? 0) < 3) { this._rateDiagTicks = (this._rateDiagTicks ?? 0) + 1; console.warn('[a2a-edge-collab] edge session create rate-limited and no pinned session — waiting out the window') }
      ev('warn', 'edge_session_ensure_failed', {
        ok: false, status: 'rate_limited', reason: 'create rate-limited and no pinned session',
        durationMs: Date.now() - startedAt, note: 'create rate-limited — waiting out window',
      })
      ev('debug', 'edge_session_ensure', {
        ok: false, status: 'rate_limited', reason: 'create rate-limited and no pinned session',
        durationMs: Date.now() - startedAt,
      })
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
    // 预设（运行时自适应注册，见 _initPresetRegistration / preset-definition.mjs）。
    createReq = { ...(createReq ?? {}), agentPreset: EDGE_PRESET_ID }
    try {
      r = await sc.create(createReq ?? {})
    } catch (err) {
      if (this._stopping) return null
      const reason = String(err?.message ?? err).slice(0, 140)
      if ((this._createDiagTicks ?? 0) < 3) { this._createDiagTicks = (this._createDiagTicks ?? 0) + 1; console.warn('[a2a-edge-collab] edge session create failed:', reason, '— retrying next tick') }
      ev('error', 'edge_session_ensure_failed', {
        ok: false, status: 'create_failed', reason, durationMs: Date.now() - startedAt,
        note: `edge session create failed: ${reason}`,
      })
      ev('warn', 'edge_session_ensure', {
        ok: false, status: 'create_failed', reason, durationMs: Date.now() - startedAt,
      })
      return null
    }
    if (this._stopping) return null
    const sid = r?.sessionId
    if (typeof sid === 'string' && sid.startsWith('session-')) {
      this._lastReplySessionCreate = nowMs // 仅成功消耗窗口（A5②）
      this.edgeSessionId = sid
      try { this.startTurnEventWatch() } catch { /* watcher best-effort */ }
      const st = readStateSafe(this._paths)
      writeStateSafe({ ...st, edgeSessionId: sid, displayName: wanted }, this._paths)
      console.warn('[a2a-edge-collab] edge session CREATED ' + sid.slice(0, 28) + ' (pinned in a2a-state.json)')
      this.log.event('info', 'session_created', { note: 'edge session ' + String(sid).slice(0, 20) })
      ev('info', 'edge_session_ensure', {
        ok: true, status: 'create', sessionId: String(sid), durationMs: Date.now() - startedAt,
        note: 'edge session created and pinned',
      })
      // composer 解锁回归单：create 后服务端登记保证（workspaceId 路径宿主自动
      // attach；cwd 回退路径无自动 attach——此处显式补登记，失败大声报）。
      await ensureRowMembership(sid)
      // 归入口径守卫（用户裁定 2026-12-29 #归入收紧）：workspace 成员 = harness
      // 按 cwd 自动记账（candidateMatches），插件从不扫描历史会话。若目录里出现
      // 非本插件会话（历史 cwd 撞了 <dataDir>/a2a-workspace），大声报出但不挪动
      // 不隐藏——归属数据是真的，插件 UI 只渲染钉存/账本会话。
      try {
        const known = new Set([String(sid)])
        try { const th = readThreadsSafe(this._paths); for (const row of Object.values(th)) { if (row?.sessionId) known.add(String(row.sessionId)) } } catch { /* ledger unreadable → only sid known */ }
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
  /** 线程会话统一入口：成功后绑定到 Profile（opts.profileId 或线程行 profileId，缺省默认 profile）。 */
  async ensureThreadSession(threadKey, opts = {}) {
    opts = { ...opts, profileId: opts.profileId || this.profileIdForThread(threadKey) }
    const sid = await this._ensureThreadSessionCore(threadKey, opts)
    if (sid) {
      let pid = typeof opts?.profileId === 'string' && opts.profileId.trim() ? opts.profileId.trim() : null
      if (!pid) {
        try {
          const row = readThreadsSafe(this._paths)?.[String(threadKey)] ?? null
          if (row && typeof row.profileId === 'string' && row.profileId.trim()) pid = row.profileId.trim()
        } catch { /* default profile */ }
      }
      await this._bindEdgeSessionProfile(sid, { profileId: pid ?? undefined, parentSessionId: opts?.parentSessionId ?? null, child: opts?.child === true })
    }
    return sid
  }

  async _ensureThreadSessionCore(threadKey, { peerName, subject, peerDeviceId = null, profileId = null, parentSessionId = null, child = false } = {}) {
    const startedAt = Date.now()
    const ev = (level, code, fields = {}) => { try { this.log?.event?.(level, code, fields) } catch { /* logging never blocks thread session */ } }
    const sc = this.sessionController
    if (!sc?.create || !threadKey) return null
    if (this._stopping) return null
    await this._waitPresetReady()
    if (this._stopping) return null
    const P = this._paths
    const reg = readThreadsSafe(P)
    const row = (reg[threadKey] && typeof reg[threadKey] === 'object') ? reg[threadKey] : {}
    const localPid = profileId || row.profileId || DEFAULT_PROFILE_ID
    let bound = (typeof row.sessionId === 'string' && row.sessionId) ? row.sessionId : null
    const bindingOwner = bound && this._agentModules?.bindings?.get?.(bound)?.profileId
    if (bound && ((bindingOwner && bindingOwner !== localPid) || Object.values(reg).some((r) => r?.sessionId === bound && (r.profileId || DEFAULT_PROFILE_ID) !== localPid))) bound = null
    let listRows = null
    try {
      const lst = await sc.list({}, AbortSignal.timeout(4000))
      listRows = Array.isArray(lst?.items) ? lst.items : []
    } catch (err) {
      ev('warn', 'thread_session_list_failed', {
        threadId: String(threadKey), sessionId: bound ? String(bound) : null, ok: false, status: 'list_failed',
        reason: String(err?.message ?? err).slice(0, 120), durationMs: Date.now() - startedAt,
        note: 'session list failed — returning bound value (no kill)',
      })
      return bound /* list 失败：诚实返回绑定值，不误杀 */
    }
    if (this._stopping) return null
    const alive = new Set(listRows.map((r) => String(r?.sessionId ?? r?.id ?? '')).filter(Boolean))
    const archived = (this.workspaceRegistry && Array.isArray(this.workspaceRegistry.archivedSessionIds)) ? new Set(this.workspaceRegistry.archivedSessionIds.map(String)) : null
    // composer 解锁同源自愈：线程会话也必须服务端登记于对外工作区 row。
    // P1-8：与置顶/守卫路径同源，按 path 键控选 row（旧实现按 title 取第一个
    // 同名 row → 多实例/多 dataDir 时挂到错误根的 row）。
    const edgeWs = this.resolveEdgeWorkspaceRow(this.workspaceRoot)
    // #6：绑定复用前同样校验 agentPreset（旧会话=默认预设无 bridge/tools）→
    // 不符清绑定并立即首建新会话（同调用内重建）。
    const threadRowById = new Map((listRows ?? []).map((r) => [String(r?.sessionId ?? r?.id ?? ''), r]))
    const presetOfBound = async (sid) => {
      const r = threadRowById.get(String(sid))
      if (r && typeof r === 'object') {
        const pv = r.projections?.values
        const cands = [
          Object.prototype.hasOwnProperty.call(r, 'agentPreset') ? r.agentPreset : undefined,
          pv && Object.prototype.hasOwnProperty.call(pv, 'agentPreset') ? pv.agentPreset : undefined,
          r.header && Object.prototype.hasOwnProperty.call(r.header, 'agentPreset') ? r.header.agentPreset : undefined,
        ]
        const v = cands.find((x) => x !== undefined)
        if (v !== undefined) return { known: true, value: v === null ? null : String(v) }
      }
      if (typeof sc.inspect === 'function') {
        try {
          const info = await sc.inspect(sid, AbortSignal.timeout(4000))
          const meta = info?.meta ?? info?.header ?? null
          const pv = info?.projections?.values
          const cands = [
            meta && typeof meta === 'object' && Object.prototype.hasOwnProperty.call(meta, 'agentPreset') ? meta.agentPreset : undefined,
            pv && Object.prototype.hasOwnProperty.call(pv, 'agentPreset') ? pv.agentPreset : undefined,
          ]
          const v = cands.find((x) => x !== undefined)
          if (v !== undefined) return { known: true, value: v === null ? null : String(v) }
        } catch { /* inspect unavailable → unknown */ }
      }
      return { known: false, value: undefined }
    }
    const boundAlive = Boolean(bound && alive.has(bound) && !(archived?.has(String(bound)) ?? false))
    // ── r34-P3（spec 003 §3）：联系人级会话聚合 ──────────────────────────
    // peerDeviceId 已知时优先复用 contacts.collabSessionId：同一对端全部线程
    // 共享一个活跃协作会话（聚合不变量=活跃协作会话数恒 1）。线程行改绑共享
    // 会话（写前 bak 由 contacts/threads 各自三律保证）；置顶会话路由不受影响。
    if (peerDeviceId && localPid === DEFAULT_PROFILE_ID && !this._stopping) {
      let peerSid = null
      try { peerSid = readContactsSafe(P)[String(peerDeviceId)]?.collabSessionId ?? null } catch { peerSid = null }
      if (peerSid && Object.values(reg).some((r) => r?.sessionId === peerSid && (r.profileId || DEFAULT_PROFILE_ID) !== DEFAULT_PROFILE_ID)) peerSid = null
      if (peerSid && this._agentModules?.bindings?.get?.(peerSid)?.profileId && this._agentModules.bindings.get(peerSid).profileId !== localPid) peerSid = null
      // r34-D17c（00:52 真机实锤）：boot 早期 sc.list 未恢复完全时 alive 集缺
      // 行 → 聚合误判死 → 物化新会话抢位 → contacts.collabSessionId 被写歪
      // （联系人导航全歪、投影门控失明；581d5ddf 行同被改绑毒会话）。
      // ①多数派自愈：本对端线程行的活跃会话多数派=真聚合（13 行 a318c611
      // vs 1 行毒会话——多数派即真相；死指针与少数派毒化一并修复）
      const sidCount = new Map()
      for (const r2 of Object.values(reg ?? {})) {
        if (!r2 || typeof r2 !== 'object') continue
        if (String(r2.peerDeviceId ?? '') !== String(peerDeviceId)) continue
        if ((r2.profileId || DEFAULT_PROFILE_ID) !== localPid) continue
        const s2 = String(r2.sessionId ?? '')
        if (Object.values(reg).some((r) => r?.sessionId === s2 && (r.profileId || DEFAULT_PROFILE_ID) !== localPid)) continue
        const owner2 = this._agentModules?.bindings?.get?.(s2)?.profileId
        if (owner2 && owner2 !== localPid) continue
        if (s2 && alive.has(s2)) sidCount.set(s2, (sidCount.get(s2) ?? 0) + 1)
      }
      let majoritySid = null
      let majorityN = 0
      for (const [s2, c2] of sidCount) {
        if (c2 > majorityN) { majoritySid = s2; majorityN = c2 }
      }
      if (majoritySid && peerSid !== majoritySid) {
        // preset 隔离守卫与聚合同源：多数派会话 preset 不符 → 不修书不改路由
        //（交由 bound/isolation 路径弃旧建新；建新后书随 setContactCollabSession
        // 更新——测试 #6 的 session_isolation 语义不被聚合旁路）
        let presetOk = true
        try {
          const pf = await presetOfBound(majoritySid)
          if (pf?.known && String(pf.value ?? '') !== EDGE_PRESET_ID) presetOk = false
        } catch { presetOk = true }
        if (presetOk) {
          try { setContactCollabSession(String(peerDeviceId), majoritySid, P) } catch { /* repair best-effort */ }
          ev('warn', 'collab_book_repaired', {
            threadId: String(threadKey), sessionId: majoritySid, peer: String(peerDeviceId), ok: true, status: 'repaired',
            majority: majorityN,
            note: 'contacts.collabSessionId minority/dead → repaired to majority collab session',
          })
          peerSid = majoritySid
        }
      }
      // ②注册表为空（boot 竞速期）→ 本轮不物化不改书，退绑定值，下 tick 重试
      if (peerSid && !alive.has(String(peerSid)) && !alive.size) {
        ev('warn', 'thread_session_defer_boot', {
          threadId: String(threadKey), sessionId: String(peerSid), ok: false, status: 'deferred',
          note: 'session registry empty at boot — aggregation deferred (no poison write)',
        })
        return bound
      }
      const peerAlive = Boolean(peerSid && alive.has(String(peerSid)) && !(archived?.has(String(peerSid)) ?? false))
      if (peerSid && peerAlive) {
        if (bound !== peerSid) {
          try {
            const reg = readThreadsSafe(P)
            const row = (reg[threadKey] && typeof reg[threadKey] === 'object') ? reg[threadKey] : null
            if (row) { row.sessionId = String(peerSid); saveThreadEntry(threadKey, row, P) }
          } catch { /* rebind best-effort — routing still correct this turn */ }
        }
        ev('info', 'peer_session_routed', {
          threadId: String(threadKey), sessionId: String(peerSid), peerDeviceId: String(peerDeviceId),
          ok: true, status: 'aggregated', note: 'per-peer session aggregation (one active collab session per contact)',
        })
        return peerSid
      }
    }
    const attachThreadSession = async (sid) => {
      if (!(edgeWs && typeof edgeWs.attachSession === 'function' && !edgeWs.sessionIds.includes(String(sid)))) return
      try {
        await edgeWs.attachSession(String(sid))
        console.warn(`[a2a-edge-collab] thread session ${String(sid).slice(0, 28)} registered into 对外工作区 row (attachSession self-heal)`)
        ev('info', 'attach_selfheal', {
          threadId: String(threadKey), sessionId: String(sid), workspaceId: String(edgeWs.id ?? ''),
          ok: true, status: 'attached', source: 'thread_session',
          note: 'thread session attached to workspace row (self-heal)',
        })
      } catch (err) {
        const reason = String(err?.message ?? err).slice(0, 120)
        console.warn('[a2a-edge-collab] thread attach self-heal failed:', reason)
        ev('warn', 'attach_selfheal', {
          threadId: String(threadKey), sessionId: String(sid), workspaceId: String(edgeWs.id ?? ''),
          ok: false, status: 'attach_failed', reason, source: 'thread_session',
          note: `thread attach self-heal failed: ${reason}`,
        })
      }
    }
    let presetMismatch = null
    let preCreatedSid = null
    if (boundAlive) {
      const pc = await presetOfBound(bound)
      if (!(pc.known && String(pc.value ?? '') !== EDGE_PRESET_ID)) {
        await attachThreadSession(bound)
        return bound
      }
      // 宿主 blank 复用把线程会话 preset 降级时，先尝试自愈选回 edge；失败才弃绑定重建。
      const trow = threadRowById.get(String(bound))
      const healed = await this._selfHealEdgePreset(bound, {
        fromPreset: pc.value, source: 'thread', cwd: trow?.cwd ?? this.workspaceRoot,
        blank: typeof trow?.blank === 'boolean' ? trow.blank : undefined,
      })
      if (this._stopping || healed.stopped) return null
      if (healed.ok) {
        await attachThreadSession(bound)
        ev('info', 'edge_session_ensure', {
          ok: true, status: 'reuse', source: 'thread', sessionId: String(bound), reuse: 'thread',
          presetSelfHealed: true, durationMs: Date.now() - startedAt, note: 'reused thread session after preset self-heal',
        })
        return bound
      }
      presetMismatch = pc
      if (healed.replacedSessionId) preCreatedSid = String(healed.replacedSessionId)
    }
    if (bound) {
      // Rev.2.8③：绑定失效 = 用户显式删除/归档（宿主误回收已查实排除）——
      // 清映射（仅 sessionId 字段）、历史不复活；返回 null，下一拍该线程来信
      // 走首建开新会话。#6：preset 不符同样清绑定，但同调用直接重建新会话。
      try {
        const fresh = readThreadsSafe(P)
        const r2 = (fresh[threadKey] && typeof fresh[threadKey] === 'object') ? fresh[threadKey] : null
        if (r2 && r2.sessionId === bound) { delete r2.sessionId; writeThreadsSafe(fresh, P) }
      } catch { /* 账本写失败 → 下一拍重检 */ }
      const mismatchReason = presetMismatch
        ? `agent preset mismatch (${presetMismatch.value ?? '(default)'} ≠ ${EDGE_PRESET_ID})`
        : 'session gone/archived (user action)'
      console.warn(`[a2a-edge-collab] thread session binding cleared for ${String(threadKey).slice(0, 16)} (session ${bound.slice(0, 28)} ${mismatchReason}; ${presetMismatch ? 'rebuilding with edge preset' : 'next inbound opens a new session'})`)
      ev('info', 'thread_session_bind_cleared', {
        threadId: String(threadKey), sessionId: String(bound), ok: true, status: 'cleared',
        reason: mismatchReason, ...(presetMismatch ? { preset: presetMismatch.value ?? null, expectedPreset: EDGE_PRESET_ID } : {}),
        durationMs: Date.now() - startedAt,
        note: `binding cleared for ${String(threadKey).slice(0, 16)} (session ${bound.slice(0, 28)}): ${mismatchReason}`,
      })
      if (preCreatedSid) {
        ev('info', 'edge_preset_selfheal', {
          ok: true, status: 'replaced', sessionId: String(bound), newSessionId: preCreatedSid,
          preset: presetMismatch?.value ?? null, expectedPreset: EDGE_PRESET_ID, source: 'thread',
          mode: 'session_create_reuse', durationMs: Date.now() - startedAt,
          note: 'host declined named blank reuse; adopted replacement edge-preset thread session',
        })
      }
      if (!presetMismatch) return null
    }
    // 首建（无绑定）：落对外工作区（本实例 path 键控行，与置顶路径同源；
    // registry 不可用 → cwd 回退 workspaceRoot）。edgeWs 已在复用段解析。
    const createReq = edgeWs?.id
      ? { workspaceId: edgeWs.id, agentPreset: EDGE_PRESET_ID }
      : { cwd: this.workspaceRoot, agentPreset: EDGE_PRESET_ID }
    let created = preCreatedSid ? { sessionId: preCreatedSid } : null
    if (!created) {
      try { created = await sc.create(createReq) } catch (err) {
        const reason = String(err?.message ?? err).slice(0, 120)
        console.warn('[a2a-edge-collab] thread session create failed for ' + String(threadKey).slice(0, 16) + ':', reason)
        ev('error', 'thread_session_create_failed', {
          threadId: String(threadKey), ok: false, status: 'create_failed', reason,
          durationMs: Date.now() - startedAt, note: `thread session create failed for ${String(threadKey).slice(0, 16)}: ${reason}`,
        })
        return null
      }
    }
    if (this._stopping) return null
    const newSid = created?.sessionId
    if (typeof newSid !== 'string' || !newSid.startsWith('session-')) {
      ev('error', 'thread_session_create_failed', {
        threadId: String(threadKey), ok: false, status: 'invalid_session_id',
        reason: `unexpected sessionId '${String(newSid ?? '')}'`, durationMs: Date.now() - startedAt,
        note: 'thread session create returned invalid sessionId',
      })
      return null
    }
    await attachThreadSession(newSid)
    const resolvedPeerId = peerDeviceId || row.peerDeviceId || null
    // r35 体验修复：人话名链（displayName→备注→原始名）——传入名/存量行名若为
    // 设备 id 形状一律穿透簿内解析，安家行 peerName 恒显示名。
    const resolvedPeerName = contactNameOf(resolvedPeerId, peerName || row.peerName, P) || contactDisplayName(resolvedPeerId, P) || '外部智能体'
    const resolvedSubject = String(subject || row.subjectHint || '').trim() || '协作'
    const title = ((resolvedPeerName + ' · ' + resolvedSubject)).replace(/\s+/g, ' ').slice(0, 80)
    if (typeof sc.rename === 'function') {
      Promise.resolve(sc.rename({ sessionId: newSid, title })).catch(() => { /* rename best-effort */ })
    }
    recordThread(threadKey, newSid, null, null, resolvedSubject, {
      peerDeviceId: resolvedPeerId,
      peerName: resolvedPeerName,
    }, P)
    if (localPid !== DEFAULT_PROFILE_ID) {
      const owned = readThreadsSafe(P)?.[String(threadKey)]
      if (owned) saveThreadEntry(threadKey, { ...owned, profileId: localPid }, P)
    }
    // r34-P3：首建即登记 collabSessionId——此后该 peer 全部线程路由到本会话。
    try { if (resolvedPeerId && localPid === DEFAULT_PROFILE_ID) setContactCollabSession(resolvedPeerId, newSid, P) } catch { /* best-effort */ }
    // R14 F-quiet-close-idle-peer：物化即落 open 线程行，立即切短生命周期拍。
    try { this._kickLifecyclePoll() } catch { /* best-effort */ }
    console.warn(`[a2a-edge-collab] thread session materialized ${newSid.slice(0, 28)} ← ${String(threadKey).slice(0, 16)} ("${title}")`)
    this.log.event('info', 'thread_session_materialized', {
      threadId: String(threadKey), sessionId: String(newSid), ok: true, status: 'materialized',
      durationMs: Date.now() - startedAt, peer: resolvedPeerId ? String(resolvedPeerId) : null,
      note: 'session=' + String(newSid).slice(0, 20) + ' title=' + title.slice(0, 60),
    })
    return newSid
  }

  /** 快回合竞速补拍（双实例 E2E 实测）：模型 1s 内完工时，2s 周期的
   *  tickPipeline 可能整轮没观察到 running→idle 迁移——dispatchFromBlock 永不
   *  触发，a2a 回复块滞留。nudge 被 admit 后启动本 watcher：每 2s 查会话
   *  running 态，首次观察到空闲即读已提交的 assistant 回合文本并补拍 dispatch
   *  （同轮去重靠 dispatchTurnOnce 的短窗签名）。慢回合场景 tick 照常处理，
   *  两路都过同一去重闸。10 分钟上限兜底（泄漏防线：timer 不超进程生命期）。 */
  /** #11 有界容器工具：插入即裁剪到上限（LRU/FIFO 最旧淘汰）。 */
  _capMapSet(map, key, value, max) {
    if (!(map instanceof Map)) return value
    if (map.has(key)) map.delete(key)
    map.set(key, value)
    while (map.size > max) map.delete(map.keys().next().value)
    return value
  }

  _capSetAdd(set, value, max) {
    if (!(set instanceof Set)) return value
    if (set.has(value)) set.delete(value)
    set.add(value)
    while (set.size > max) set.delete(set.values().next().value)
    return value
  }

  /** #11 定期/显式裁剪：过期项清除 + 所有只增状态表压到统一上限。 */
  _enforceMemoryCaps(now = Date.now()) {
    const trim = (m, max) => {
      if (!(m instanceof Map)) return
      while (m.size > max) m.delete(m.keys().next().value)
    }
    const prune = (m, pred) => {
      if (!(m instanceof Map)) return
      for (const [k, v] of m) if (pred(v, k)) m.delete(k)
    }
    prune(this._forceNone, (v) => Number(v ?? 0) <= now)
    prune(this._loopPause, (v) => Number(v ?? 0) <= now)
    prune(this._loopWarnAt, (v) => now - Number(v ?? 0) > 60 * 60_000)
    prune(this._outboundSigs, (v) => now - Number(v ?? 0) > 120_000)
    prune(this._inboundSigs, (v) => now - Number(v?.at ?? 0) >= 120_000)
    prune(this._turnTaskByRequest, (v) => now - Number(v?.at ?? 0) > REPORT_META_MAX_AGE_MS)
    prune(this._guardState, (v) => now - Number(v?.windowStart ?? 0) > 30 * 60_000)
    prune(this._presetInjected, (v) => now - Number(v ?? 0) > 30 * 60_000)
    prune(this._toolSends, (v) => now - Number(v?.at ?? 0) > TOOL_SEND_MARKER_TTL_MS)
    trim(this._toolSends, STATE_CAPS.toolSends)
    trim(this._guardState, STATE_CAPS.guard)
    trim(this._guardSentAt, STATE_CAPS.guard)
    trim(this._forceNone, STATE_CAPS.forceNone)
    trim(this._exchanges, STATE_CAPS.exchanges)
    trim(this._loopWarnAt, STATE_CAPS.loop)
    trim(this._loopPause, STATE_CAPS.loop)
    trim(this._fenceScanWatermark, STATE_CAPS.fenceWatermark)
    trim(this._turnTaskByRequest, STATE_CAPS.turnTask)
    trim(this._outboundSigs, STATE_CAPS.outboundSigs)
    trim(this._inboundSigs, STATE_CAPS.inboundSigs)
    trim(this._presetInjected, STATE_CAPS.presetInjected)
    if (this._reportedThreads instanceof Set) {
      while (this._reportedThreads.size > STATE_CAPS.reportedThreads) this._reportedThreads.delete(this._reportedThreads.values().next().value)
    }
    if (this._expiredApprovalNotified instanceof Set) {
      while (this._expiredApprovalNotified.size > STATE_CAPS.reportedThreads) this._expiredApprovalNotified.delete(this._expiredApprovalNotified.values().next().value)
    }
    if (this._archivedApprovalEnvIds instanceof Set) {
      while (this._archivedApprovalEnvIds.size > 2000) this._archivedApprovalEnvIds.delete(this._archivedApprovalEnvIds.values().next().value)
    }
  }

  /** r35 可玩版①：turn→thread 归属查询（归属主通路）。rpcId 命中表【主】；
   *  仅当该会话在表中恰有一条存活条目时才认单候选（多任务并发同会话=多条 →
   *  不猜，交 _resolveTurnThreadId 唯一非终态行/ambiguous 收窄）。 */
  _lookupTurnTask(sessionId = null, rpcId = null) {
    const map = this._turnTaskByRequest
    if (!(map instanceof Map) || map.size === 0) return null
    const now = Date.now()
    const sid = sessionId != null ? String(sessionId) : null
    const rid = rpcId != null && String(rpcId).trim() ? String(rpcId) : null
    if (rid) {
      const hit = map.get(rid)
      if (hit && now - Number(hit.at ?? 0) <= REPORT_META_MAX_AGE_MS && (!sid || String(hit.sessionId ?? '') === sid)) return hit
      return null // 回合身份已知但不命中表 → 该条目与本回合无关，不再按会话猜（防旧任务条目劫持）
    }
    if (!sid) return null
    // 2026-01-01 真机（aggregate 会话 nudge wake）：同一线程的 nudge 元数据 +
    // 报告元数据（或 30 分钟窗内多次同线程 nudge）各自成条 → 旧「>1 条即 null」
    // 让 inbound wake 回合解析不到 threadId，a2a_send 落到多开线程 ambiguous →
    // thread_unbound 静音（对端 0.2.6 同症）。收窄：候选按 threadId 归并，全部
    // 同线程=非歧义（取最新一条）；仅当存在不同 threadId 才判并发歧义不猜。
    let found = null
    let foundTid = null
    for (const m of map.values()) {
      if (m && String(m.sessionId ?? '') === sid && now - Number(m.at ?? 0) <= REPORT_META_MAX_AGE_MS) {
        const tid = String(m.threadId ?? '')
        if (!found) { found = m; foundTid = tid }
        else if (tid !== foundTid) return null // 不同线程并发 → 单候选不成立
        else if (Number(m.at ?? 0) > Number(found.at ?? 0)) found = m
      }
    }
    return found
  }

  /** #1 解析置顶回报元数据（r35：读 _turnTaskByRequest，kind='report' 子集）：
   *  按 requestId 精确匹配优先；仅当本会话恰有一条未消费回报且当前回合起始时间
   *  吻合时才走单候选回退（非回报回合不继承）。exactOnly 用于 dispatchTurnOnce
   *  等非回合收口路径。 */
  _resolveReportMeta(sessionId, { rpcId = null, turnKey = null, info = null, exactOnly = false } = {}) {
    const sid = String(sessionId ?? '')
    if (!sid) return null
    const now = Date.now()
    const metas = (this._turnTaskByRequest instanceof Map) ? [...this._turnTaskByRequest.values()].filter((m) => m && m.kind === 'report') : []
    const active = metas.filter((m) => String(m.sessionId) === sid && now - Number(m.at ?? 0) <= REPORT_META_MAX_AGE_MS)
    for (const m of active) {
      if (rpcId && String(m.requestId) === String(rpcId)) return m
      if (turnKey && String(turnKey) === 'rpc:' + String(m.requestId)) return m
      if (info?.rpcId && String(m.requestId) === String(info.rpcId)) return m
    }
    if (exactOnly) return null
    if (active.length === 1) {
      const m = active[0]
      if (!m.threadId) return null
      const started = Number(info?.startedAt ?? 0)
      if (started > 0) {
        // 回合起点已知：回报回合应在回报排队附近开始（容忍 5s 时钟/测试偏差）
        if (Math.abs(started - Number(m.at ?? 0)) <= 5000) return m
        return null
      }
      // 起点未知：无任何回合身份时才兜底；有 turnKey/rpcId=非回报回合不继承。
      if (!rpcId && !turnKey) return m
      return null
    }
    return null
  }

  _consumeReportMeta(meta) {
    if (!meta) return
    const rid = String(meta.requestId ?? '')
    if (rid && this._turnTaskByRequest instanceof Map) this._turnTaskByRequest.delete(rid)
  }

  _dropReportMeta(requestId) {
    const rid = String(requestId ?? '')
    if (!rid) return
    this._turnTaskByRequest?.delete?.(rid)
  }

  /** #5 统一 turnKey 推导：四路（事件/补拍/tick/dispatch）同入口，避免同回合
   *  因 fallback 口径不同落两次 turn_end/dispatch。 */
  _unifiedTurnKey(info, { turnNo = null, nudgeMeta = null, reportMeta = null } = {}) {
    if (info?.turnKey) return String(info.turnKey)
    if (info?.rpcId) return 'rpc:' + String(info.rpcId)
    if (nudgeMeta?.requestId) return 'rpc:' + String(nudgeMeta.requestId)
    if (reportMeta?.requestId) return 'rpc:' + String(reportMeta.requestId)
    const n = info?.turnNo ?? turnNo
    if (n != null && Number.isFinite(Number(n))) return 'turn:' + Number(n)
    return null
  }

  /** #5 同回合别名集合：turnKey/rpcId/turnId/turnNo 任一 alias 命中即视为已处理。 */
  _turnAliases(sessionId, { turnKey = null, turnId = null, rpcId = null, turnNo = null, info = null } = {}) {
    const sid = String(sessionId ?? '')
    if (!sid) return []
    const keys = new Set()
    const add = (k) => { if (k != null && k !== '') keys.add(String(k)) }
    if (turnKey) add(turnKey)
    if (turnId) add(turnId)
    if (rpcId) add('rpc:' + String(rpcId))
    if (info?.turnKey) add(info.turnKey)
    if (info?.rpcId) add('rpc:' + String(info.rpcId))
    const n = info?.turnNo ?? turnNo
    if (n != null && Number.isFinite(Number(n))) add('turn:' + Number(n))
    return [...keys].map((k) => this._turnJoinKey(sid, k)).filter(Boolean)
  }

  _isAnyTurnHandled(keys) {
    return (keys ?? []).some((k) => this._isTurnHandled(k))
  }

  _markAnyTurnHandled(keys) {
    const now = Date.now()
    for (const k of (keys ?? [])) this._markTurnHandled(k, now)
  }

  /** 本侧回合在途判定（审计 #1）：_inflight 登记 + 截止时间；过截止视为失效。 */
  clearInflightSession(sessionId) {
    if (!this._inflight) return
    const sid = String(sessionId ?? '')
    for (const [tid, v] of this._inflight) {
      if (v?.sessionId === sid) this._inflight.delete(tid)
    }
  }

  isThreadInflight(threadKey, sessionId = null, now = Date.now()) {
    if (!this._inflight) return false
    for (const [k, v] of this._inflight) {
      if (Number(v?.deadline ?? 0) <= now) { this._inflight.delete(k); continue }
      if (k === threadKey || (sessionId && v?.sessionId === sessionId)) return true
    }
    return false
  }

  /** R6#1b/#4：从会话事件流解析回合身份——turn/start 序号 + 本轮 user/message
   *  source.rpcId（置顶 user-pinned 回合 requestId 为空时仍拿到稳定 rpcId）。
   *  preferCompleted=true 取最近一个 turn/end 对应回合（tick idle 采集用，防新回合
   *  已 start 时误绑到下一回合）；false 取当前进行中的 turn/start（工具调用用）。 */
  _extractTurnInfo(events, { turnNo = null, preferCompleted = false } = {}) {
    const list = Array.isArray(events) ? events : []
    let targetTurn = turnNo != null && Number.isFinite(Number(turnNo)) ? Number(turnNo) : null
    if (targetTurn == null && preferCompleted) {
      for (let i = list.length - 1; i >= 0; i--) {
        const ev = list[i]
        if (ev?.type === 'turn/end' && ev?.data?.turn != null) { targetTurn = Number(ev.data.turn); break }
      }
    }
    if (targetTurn == null) {
      for (let i = list.length - 1; i >= 0; i--) {
        const ev = list[i]
        if (ev?.type === 'turn/start' && ev?.data?.turn != null) { targetTurn = Number(ev.data.turn); break }
      }
    }
    let startIdx = -1
    let startedAt = null
    for (let i = 0; i < list.length; i++) {
      const ev = list[i]
      if (ev?.type !== 'turn/start') continue
      if (targetTurn != null && Number(ev?.data?.turn) !== targetTurn) continue
      startIdx = i
      const t = Number(ev?.time)
      if (Number.isFinite(t) && t > 0) startedAt = t
    }
    let endIdx = list.length
    for (let i = startIdx + 1; i < list.length; i++) {
      if (list[i]?.type === 'turn/start') { endIdx = i; break }
    }
    let rpcId = null
    let msgId = null
    const msgIds = []
    const scanFrom = startIdx >= 0 ? startIdx + 1 : 0
    for (let i = scanFrom; i < endIdx; i++) {
      const ev = list[i]
      if (ev?.type !== 'user/message') continue
      const src = ev?.data?.source ?? ev?.source ?? {}
      const rid = src?.rpcId ?? ev?.data?.rpcId ?? null
      const id = ev?.data?.id ?? ev?.id ?? null
      if (rid && (src?.kind === 'user' || !rpcId)) rpcId = String(rid)
      if (id) { msgIds.push(String(id)); if (!msgId) msgId = String(id) }
    }
    let turnKey = null
    if (rpcId) turnKey = 'rpc:' + rpcId
    else if (targetTurn != null) turnKey = 'turn:' + targetTurn
    else if (msgId) turnKey = 'msg:' + msgId
    if (!turnKey && targetTurn == null && startedAt == null) return null
    return { turnNo: targetTurn, rpcId, msgId, msgIds, turnKey, startedAt }
  }

  async resolveTurnInfo(sessionId, opts = {}) {
    const sid = String(sessionId ?? '')
    if (!sid) return null
    let info = null
    try {
      if (typeof this.sessionController?.inspect === 'function') {
        const r = await this.sessionController.inspect(sid, AbortSignal.timeout(4000))
        info = this._extractTurnInfo(r?.events, opts)
      }
    } catch { /* inspect unavailable → nudgeMeta fallback below */ }
    if (!info) info = { turnNo: null, rpcId: null, msgId: null, turnKey: null, startedAt: null }
    // r35：身份补齐改查归属表（rpcId 命中主；会话单候选兜底；多条并发不猜）。
    // 2026-01-01（对端静音排查）：followup 主路 wake 消息无 rpcId，会话来信多线程
    // 并发时单候选不成立 → 用 wakeMsgId（插件造消息时登记进 meta）按消息身份
    // 精确命中本回合来源线程，不受多线程/多条 meta 干扰。
    let nm = info.rpcId ? this._lookupTurnTask(sid, info.rpcId) : null
    if (!nm && Array.isArray(info.msgIds) && info.msgIds.length && this._turnTaskByRequest instanceof Map) {
      const ids = new Set(info.msgIds.map(String))
      for (const m of this._turnTaskByRequest.values()) {
        if (m && String(m.sessionId ?? '') === sid && m.wakeMsgId && ids.has(String(m.wakeMsgId))) { nm = m; break }
      }
    }
    if (!nm) nm = this._lookupTurnTask(sid, info.rpcId)
    // 2027-01-01 真机（0.2.23 双端真实任务 C）：加急来信经降路 sessionController.prompt
    // 注入时宿主回合 rpcId 与 nudgeRequestId 不一致且无 wakeMsgId → 多线程聚合会话
    // 判 ambiguous/thread_unbound 静音。按回合起点时间窗（startedAt 与 nudge at 相差
    // ≤30s 且同线程唯一）回查 nudge 元数据，补齐本回合归属。
    let nmViaStartedAt = false
    // 仅聚合会话「多非终态绑定线程」才需起点时间窗回查（唯一绑定走既有 unique_row，不抢 nudge 归属）。
    let multiBound = false
    try {
      const capsM = threadCapConfig(this.cfg)
      let boundCnt = 0
      for (const row of Object.values(readThreadsSafe(this._paths) ?? {})) {
        if (row && typeof row === 'object' && row.sessionId === sid && !isTerminal(normalizeEntry(row, capsM))) {
          boundCnt += 1
          if (boundCnt > 1) { multiBound = true; break }
        }
      }
    } catch { /* unreadable → 不走回查 */ }
    if (!nm && multiBound && Number(info.startedAt) > 0 && this._turnTaskByRequest instanceof Map) {
      const started = Number(info.startedAt)
      let cand = null
      let candTid = null
      let multi = false
      for (const m of this._turnTaskByRequest.values()) {
        if (!m || m.kind !== 'nudge' || String(m.sessionId ?? '') !== sid) continue
        const at = Number(m.at ?? 0)
        const dt = started - at
        if (!(at > 0) || dt < -5000 || dt > 30000) continue
        const tidM = String(m.threadId ?? '')
        if (!cand) { cand = m; candTid = tidM }
        else if (tidM !== candTid) { multi = true; break }
        else if (at > Number(cand.at ?? 0)) cand = m
      }
      if (cand && !multi) { nm = cand; nmViaStartedAt = true }
    }
    if (nm) {
      // 降路 prompt 的宿主 rpcId ≠ nudgeRequestId → 改用 nudge requestId，下游
      // _lookupTurnTask(sid, info.rpcId) 才能命中（仅限时间窗回查命中的 nudge）。
      if (!info.rpcId || (nmViaStartedAt && String(nm.requestId ?? '') && String(info.rpcId) !== String(nm.requestId))) info.rpcId = String(nm.requestId)
      if (!info.turnKey && info.rpcId) info.turnKey = 'rpc:' + info.rpcId
    }
    if (!info.rpcId && info.turnKey && String(info.turnKey).startsWith('rpc:')) info.rpcId = String(info.turnKey).slice(4)
    if (info.turnKey == null && info.turnNo == null && info.rpcId == null && info.startedAt == null) return null
    return info
  }

  _makeTurnId(info = null, sessionId = null, fallbackTurnNo = null) {
    const n = info?.turnNo ?? fallbackTurnNo
    const sid = String(sessionId ?? this.edgeSessionId ?? '')
    const tail = sid.replace(/[^a-zA-Z0-9]/g, '').slice(-4) || 'sess'
    if (n != null && Number.isFinite(Number(n))) return `turn-${Number(n)}-${tail}`
    const rpc = info?.rpcId ? String(info.rpcId).replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) : Date.now().toString(36)
    return `turn-${rpc || Date.now().toString(36)}-${tail}`
  }

  _turnJoinKey(sessionId, turnKey) {
    const sid = String(sessionId ?? '')
    return (sid && turnKey) ? `${sid}|${turnKey}` : null
  }

  _isTurnHandled(key, now = Date.now()) {
    if (!key || !this._turnHandled) return false
    for (const [k, ts] of this._turnHandled) {
      if (now - Number(ts ?? 0) > 30 * 60_000) this._turnHandled.delete(k)
    }
    return this._turnHandled.has(key)
  }

  _markTurnHandled(key, now = Date.now()) {
    if (!key) return
    if (!this._turnHandled) this._turnHandled = new Map()
    this._turnHandled.set(key, now)
    if (this._turnHandled.size > 200) this._turnHandled.delete(this._turnHandled.keys().next().value)
  }

  /** R6#1a：新回合首拍只清理「确认属于上一回合」的 a2a_send marker，不再无条件
   *  delete——旧实现在首拍 running 删掉同回合工具出站标记，造成假 warn + 幻觉纠正
   *  + 重复发信（真机 15:38:32.856 / 15:41:02.774 两例）。 */
  async _pruneStaleToolMarker(sessionId = this.edgeSessionId) {
    const sid = sessionId ? String(sessionId) : null
    if (!sid || !this._toolSends?.has(sid)) return
    const marker = this._toolSends.get(sid)
    const now = Date.now()
    if (!marker || now - Number(marker.at ?? 0) > TOOL_SEND_MARKER_TTL_MS) {
      this._toolSends.delete(sid)
      return
    }
    const info = await this.resolveTurnInfo(sid, { preferCompleted: false }).catch(() => null)
    if (!info) return
    if (marker.turnKey && info.turnKey && String(marker.turnKey) !== String(info.turnKey)) {
      this._toolSends.delete(sid)
      return
    }
    if (marker.at && info.startedAt && Number(marker.at) < Number(info.startedAt)) {
      this._toolSends.delete(sid)
    }
  }

  /** #4 清理所有 session 的无身份旧 marker（旧实现只清 edgeSessionId，
   *  其他会话 marker 无 turnKey/rpcId 且永不过期 → 下一回合真 block 被吞）。 */
  _pruneAllToolMarkers(now = Date.now()) {
    if (!(this._toolSends instanceof Map)) return
    for (const [sid, m] of [...this._toolSends]) {
      if (!m) { this._toolSends.delete(sid); continue }
      const age = now - Number(m.at ?? 0)
      if (age > TOOL_SEND_MARKER_TTL_MS) { this._toolSends.delete(sid); continue }
      const hasIdentity = Boolean(m.turnKey || m.rpcId || m.requestId || m.turnId)
      if (!hasIdentity && age > UNIDENTIFIED_MARKER_FALLBACK_MS) this._toolSends.delete(sid)
    }
    while (this._toolSends.size > STATE_CAPS.toolSends) this._toolSends.delete(this._toolSends.keys().next().value)
  }

  /** R6#4：置顶会话事件驱动回合结束监听（follow 流）——用户直接在 UI 输入的
   *  ~1s 快回合（tick 2s 采样看不到 running 态）也能落 turn_end / turn_dispatch。 */
  startTurnEventWatch() {
    const sid = this.edgeSessionId ? String(this.edgeSessionId) : null
    if (!sid) return
    if (this._turnEventSid === sid && this._turnEventDispose) return
    if (this._turnWatch && this._turnWatch.sid === sid && !this._turnWatch.aborted) return
    // 首选宿主 ctx 'session/event'（纯事件订阅，零 cold-session promote 副作用；
    // 置顶会话在 UI 输入/插件 prompt 时本就 attached，事件实时可达）。
    if (typeof this.ctx?.on === 'function') {
      try {
        if (this._turnEventDispose) { this._turnEventDispose(); this._turnEventDispose = null; this._turnEventSid = null }
        if (this._turnWatch) { try { this._turnWatch.ctrl?.abort?.() } catch { /* best-effort */ } this._turnWatch = null }
        if (this._turnWatchRetry) { clearTimeout(this._turnWatchRetry); this._turnWatchRetry = null }
        const handler = (session, event) => {
          const eventSid = session?.id ?? session?.sessionId ?? null
          if (String(eventSid) !== sid) return
          if (event?.type !== 'turn/end') return
          const n = Number(event?.data?.turn)
          Promise.resolve(this.handleTurnEndEvent(sid, Number.isFinite(n) ? n : null)).catch((e) => {
            console.warn('[a2a-edge-collab] turn event handler failed:', String(e?.message ?? e).slice(0, 140))
          })
        }
        const dispose = this.ctx.on('session/event', handler)
        if (typeof dispose === 'function') {
          this._turnEventDispose = dispose
          this._turnEventSid = sid
          return
        }
      } catch { /* fall through to follow watcher */ }
    }
    if (typeof this.sessionController?.follow !== 'function') return
    try { this._turnWatch?.ctrl?.abort?.() } catch { /* best-effort */ }
    if (this._turnWatchRetry) { clearTimeout(this._turnWatchRetry); this._turnWatchRetry = null }
    const ctrl = new AbortController()
    const rec = { sid, ctrl, aborted: false }
    this._turnWatch = rec
    const signal = ctrl.signal
    signal.addEventListener('abort', () => { rec.aborted = true }, { once: true })
    this._turnWatchLoop(sid, signal, rec).catch(() => {})
  }

  async _turnWatchLoop(sid, signal, rec) {
    let lastTurn = null
    try {
      const stream = this.sessionController.follow(
        { address: { kind: 'session', sessionId: sid }, maxMessages: 4, assistantStream: false },
        signal,
      )
      for await (const frame of stream) {
        if (signal.aborted) break
        if (frame?.type === 'snapshot') {
          // 历史回放（含上次启动前的 turn/end）只推进水位，不重放 dispatch。
          const recs = Array.isArray(frame.records) ? frame.records : []
          for (const r of recs) {
            const ev = r?.event ?? r?.record ?? r
            if (ev?.type !== 'turn/end') continue
            const n = Number(ev?.data?.turn)
            if (Number.isFinite(n)) lastTurn = Math.max(lastTurn ?? 0, n)
          }
          continue
        }
        if (frame?.type !== 'event') continue
        const ev = frame.event
        if (ev?.type !== 'turn/end') continue
        const n = Number(ev?.data?.turn)
        if (Number.isFinite(n)) {
          if (lastTurn != null && n <= lastTurn) continue
          lastTurn = n
        }
        try {
          await this.handleTurnEndEvent(sid, Number.isFinite(n) ? n : null)
        } catch (e) {
          console.warn('[a2a-edge-collab] turn event handler failed:', String(e?.message ?? e).slice(0, 140))
        }
      }
    } catch (e) {
      if (!signal.aborted) console.warn('[a2a-edge-collab] turn event watch failed:', String(e?.message ?? e).slice(0, 140))
    }
    if (signal.aborted || this._turnWatch !== rec) return
    // 流偶发断开 → 2s 后重连（重连 snapshot 跳过历史回合，不重放旧 turn_end）。
    this._turnWatchRetry = setTimeout(() => {
      this._turnWatchRetry = null
      if (!signal.aborted && this._turnWatch === rec) this._turnWatchLoop(sid, signal, rec).catch(() => {})
    }, 2000)
    this._turnWatchRetry.unref?.()
  }

  async handleTurnEndEvent(sid, turnNo = null) {
    if (!sid) return
    // r35 回报落任务的家：回合收口不再只认 rail——家会话（归属表内该会话的
    // nudge/report 回合）同样收口，否则家会话回报回合永不 turn_end/dispatch。
    const sidStr = String(sid)
    const isRail = sidStr === String(this.edgeSessionId ?? '')
    let isHomeTask = false
    try {
      for (const m of (this._turnTaskByRequest instanceof Map ? this._turnTaskByRequest.values() : [])) {
        if (m && String(m.sessionId ?? '') === sidStr) { isHomeTask = true; break }
      }
    } catch { /* best-effort */ }
    if (!isRail && !isHomeTask) return
    const info = await this.resolveTurnInfo(sid, { turnNo, preferCompleted: true }).catch(() => null)
    const nudgeMeta = this._lookupTurnTask(sid, info?.rpcId)
    const reportMeta = this._resolveReportMeta(sid, {
      rpcId: info?.rpcId ?? nudgeMeta?.requestId,
      turnKey: this._unifiedTurnKey(info, { turnNo, nudgeMeta }),
      info,
    })
    const turnKey = this._unifiedTurnKey(info, { turnNo, nudgeMeta, reportMeta })
    const text = (await this.lastAssistantText(sid)) ?? ''
    // 文本取回后再做 check+mark（同步块，无 await 间隙）→ tick/补拍/事件驱动三路
    // 竞争同一回合时恰一路负责 turn_end + dispatch（#5 别名集合同判同标）。
    const rpcId = info?.rpcId ?? nudgeMeta?.requestId ?? reportMeta?.requestId ?? `turn-${Date.now().toString(36)}`
    const turnId = this._makeTurnId(info, sid, turnNo)
    const aliasKeys = this._turnAliases(sid, { turnKey, turnId, rpcId, turnNo, info })
    if (this._isAnyTurnHandled(aliasKeys)) return
    this._markAnyTurnHandled(aliasKeys)
    // #1：回报回合被消费后即清元数据，后续新任务回合不继承旧线程。
    if (reportMeta) this._consumeReportMeta(reportMeta)
    // nudge 改道 rail（§12.7）后 rail 会话三种身份并存：reportMeta 命中=置顶回报
    // 回合（user-pinned）；nudgeMeta 命中=某线程自动唤醒（nudge）；否则=rail 自己
    // 的用户回合（user-pinned）。
    const trigger = reportMeta
      ? 'user-pinned'
      : ((nudgeMeta && String(nudgeMeta.sessionId) === String(sid)) ? 'nudge' : (String(sid) === String(this.edgeSessionId) ? 'user-pinned' : 'turn'))
    let threadId = null
    try {
      for (const [k, row] of Object.entries(readThreadsSafe(this._paths) ?? {})) {
        if (row && typeof row === 'object' && row.sessionId === sid) { threadId = k; break }
      }
    } catch { /* ledger unreadable → null */ }
    // R7#5：置顶会话不绑线程会话，回报回合经归属表（kind=report）回查 threadId
    if (!threadId && reportMeta?.threadId) threadId = String(reportMeta.threadId)
    console.warn('[a2a-diag] turn end (event): sessionId=' + String(sid) + ' threadId=' + String(threadId ?? '') + ' rpcId=' + rpcId + ' turnKey=' + String(turnKey ?? '') + ' turn=' + turnId + ' final=' + text.length + ' chars')
    this.log?.event?.('info', 'turn_end', {
      sessionId: String(sid), threadId, rpcId, turnKey, turnId, turnNo,
      trigger, streamChars: 0, finalChars: text.length,
      ok: true, status: 'captured',
      note: `event-driven turn end: final=${text.length}`,
    })
    if (text.trim()) {
      await this.dispatchTurnOnce(text, sid, { rpcId, turnKey, turnId, trigger, threadId }).catch((e) => {
        const reason = String(e?.message ?? e).slice(0, 160)
        console.warn('[a2a-diag] event turn dispatch threw: ' + reason)
        this.log?.event?.('warn', 'turn_dispatch', {
          sessionId: String(sid), threadId, rpcId, turnKey, turnId, trigger, reason,
          ok: false, status: 'dispatch_threw', note: 'dispatch threw: ' + reason,
        })
      })
    }
  }

  /** r34-F1（B 线实锤 BLOCKER）：聚合会话 turn→thread 归属解析收口——nudge/
   *  report 元数据与 requestId 反查优先；无身份线索时仅「唯一绑定」才认，
   *  多绑定（聚合常态）一律拒绝插序第一条回退（t-p4md 归到 t-p2rename01 被
   *  错线程 force_none 吞掉的串线根因）。返回 { threadId, via }。 */
  _resolveTurnThreadId(sessionId, { rpcId, nudgeMeta, reportMeta } = {}) {
    const sid = sessionId ? String(sessionId) : null
    if (!sid) return { threadId: null, via: 'no_session' }
    if (nudgeMeta && String(nudgeMeta.sessionId) === sid && nudgeMeta.threadId) return { threadId: String(nudgeMeta.threadId), via: 'nudge_meta' }
    if (reportMeta?.threadId) return { threadId: String(reportMeta.threadId), via: 'report_meta' }
    if (rpcId && (this._turnTaskByRequest instanceof Map)) {
      try {
        const m = this._turnTaskByRequest.get(String(rpcId))
        if (m && String(m.sessionId) === sid && m.threadId) return { threadId: String(m.threadId), via: 'report_meta_rpc' }
      } catch { /* meta scan best-effort */ }
    }
    let hit = null
    try {
      const caps = threadCapConfig(this.cfg)
      for (const [k, row] of Object.entries(readThreadsSafe(this._paths) ?? {})) {
        // r35 可玩版①：unique_row 收窄为「唯一非终态绑定」——终态行（done/aborted/
        // expired）不参与兜底，旧任务残留绑定不再劫持新回合归属。
        if (row && typeof row === 'object' && row.sessionId === sid && !isTerminal(normalizeEntry(row, caps))) {
          if (hit) {
            this.log?.event?.('warn', 'turn_thread_ambiguous', {
              sessionId: sid, ok: false, status: 'ambiguous',
              note: 'aggregate session has multiple non-terminal bound threads and no identity hint — insertion-order fallback refused (F1)',
            })
            return { threadId: null, via: 'ambiguous' }
          }
          hit = k
        }
      }
    } catch { return { threadId: null, via: 'unreadable' } }
    return hit ? { threadId: hit, via: 'unique_row' } : { threadId: null, via: 'unbound' }
  }

  watchTurnDispatch(sessionId, { timeoutMs = 10 * 60_000, pollMs = 2000 } = {}) {
    if (!this.sessionController || !sessionId) return
    const startedAt = Date.now()
    const timer = setInterval(() => {
      if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer)
        this.clearInflightSession(sessionId)
        return
      }
      if (this._turnDispatching) return
      this.sessionController.list({}, AbortSignal.timeout(4000)).then(async (lst) => {
        const mine = (lst?.items ?? []).find((s) => s?.sessionId === sessionId)
        if (mine?.running === true) return // 还在跑：下一拍再看
        clearInterval(timer)
        try {
          const info = await this.resolveTurnInfo(sessionId, { preferCompleted: true }).catch(() => null)
          const nudgeMeta = this._lookupTurnTask(String(sessionId), info?.rpcId)
          const reportMeta = this._resolveReportMeta(sessionId, {
            rpcId: nudgeMeta?.requestId ?? info?.rpcId,
            turnKey: this._unifiedTurnKey(info, { nudgeMeta }),
            info,
          })
          const turnKey = this._unifiedTurnKey(info, { nudgeMeta, reportMeta })
          const turnId = this._makeTurnId(info, sessionId)
          const rpcId = nudgeMeta?.requestId ?? info?.rpcId ?? reportMeta?.requestId ?? `turn-${Date.now().toString(36)}`
          const aliasKeys = this._turnAliases(sessionId, { turnKey, turnId, rpcId, info })
          const preAliasHandled = this._isAnyTurnHandled(aliasKeys)
          if (preAliasHandled) { this.clearInflightSession(sessionId); return }
          const text = await this.lastAssistantText(sessionId)
          if (!text || !String(text).trim()) return
          // 文本取回后再 check+mark（防事件驱动/watch 在 await 间隙抢先处理导致双日志）。
          if (this._isAnyTurnHandled(aliasKeys)) { this.clearInflightSession(sessionId); return }
          this._markAnyTurnHandled(aliasKeys)
          // #1：回报回合被消费后即清元数据，后续新任务不继承旧线程。
          if (reportMeta) this._consumeReportMeta(reportMeta)
          // r34-F1：归属解析收口（nudge/report 元数据→requestId 反查→唯一绑定；
          // 聚合多绑定禁插序第一条回退）。
          const resolved = this._resolveTurnThreadId(sessionId, { rpcId, nudgeMeta, reportMeta })
          const threadId = resolved.threadId
          // R5-2：补拍路径同样记 turn_end（pinned_report 等快回合不再只有
          // turn_dispatch 没有 turn_end；与 tickPipeline 迁移路径同字段口径）。
          // R6#4：补齐 rpcId/threadId/turnId/turnKey（旧实现缺前两项）。
          // nudge 改道 rail（§12.7）：同 handleTurnEndEvent——reportMeta 优先（置顶
          // 回报回合=user-pinned），其次 nudgeMeta 命中=nudge。
          const trigger = reportMeta
            ? 'user-pinned'
            : ((nudgeMeta && String(nudgeMeta.sessionId) === String(sessionId)) ? 'nudge' : (String(sessionId) === String(this.edgeSessionId) ? 'user-pinned' : 'turn'))
          this.log?.event?.('info', 'turn_end', {
            sessionId: String(sessionId), threadId, rpcId, turnKey, turnId, trigger,
            streamChars: 0, finalChars: String(text).length,
            ok: true, status: 'captured',
            note: `catch-up turn end: final=${String(text).length}`,
          })
          return await this.dispatchTurnOnce(text, sessionId, { rpcId, turnKey, turnId, trigger, threadId })
        } finally {
          this.clearInflightSession(sessionId)
        }
      }).catch((e) => console.warn('[a2a-edge-collab] catch-up dispatch failed:', String(e?.message ?? e).slice(0, 140)))
    }, pollMs)
    timer.unref?.()
  }

  /** 回合 dispatch 去重闸：同一回合文本 15s 内只 dispatch 一次（补拍与 tick
   *  迁移两路竞争同一回合；15s 窗口外的同文本回合=真正的新回合，放行）。 */
  async dispatchTurnOnce(text, sessionId = null, opts = {}) {
    const rawTurn = String(text ?? '')
    // 回合文本缓存先于标记短路落账（判定序 2 的工具层扣留要读本缓存——顺序错了
    // 工具层永远查不到标记，扣留失效）。
    this._turnTextBySid ??= new Map()
    try { this._turnTextBySid.set(String(sessionId ?? ''), rawTurn) } catch { /* best-effort */ }
    // §12A.6 ⑧ 源头方案（2026-12-31）：提示词已改二选一自然话（不再教模型输出
    // 控制标记——宿主无 assistant 提交前介入面，标记一旦入账即窗内可见，唯一源头
    // =不让它产生）。本分支降级为防御纵深：旧模型/提示缓存若仍输出标记，整段扣下
    // 零信封+线程终态+reply_decided 留痕，语义与判定序 1 一致（零出站、不唤醒对端）。
    if (rawTurn.includes(A2A_NO_REPLY_MARK)) {
      this.clearInflightSession(sessionId)
      const tidMark = String(opts?.threadId ?? this._lookupTurnTask(sessionId)?.threadId ?? '')
      if (tidMark) {
        try {
          const entryMark = readThreadEntry(tidMark, this.cfg, this._paths)
          if (entryMark && !isTerminal(normalizeEntry(entryMark, threadCapConfig(this.cfg)))) {
            // §12.14：no_reply 用 done 终态承载（TERMINAL_STATES 枚举无 no_reply；
            // reasonCode=no_reply 区分「模型显式不回」与任务型 done）
            this._closeAndAnnotate(tidMark, entryMark, 'done', 'model decided no reply (§12.14)', null, 'no_reply')
          }
        } catch { /* 终态写失败不阻断判定留痕 */ }
      }
      this.log?.event?.('info', 'reply_decided', {
        sessionId: sessionId ? String(sessionId) : null, threadId: tidMark || null,
        decision: 'none', reason: 'no_reply_mark', ok: true, status: 'withheld',
        note: 'turn output contained [[A2A_NO_REPLY]] — zero envelope, thread set no_reply (§12.14)',
      })
      return
    }
    const sig = rawTurn.replace(/\s+/g, ' ').trim().slice(0, 400)
    if (!sig) { this.clearInflightSession(sessionId); return }
    if (sig === this._dispatchedTurnSig && Date.now() - (this._dispatchedTurnAt ?? 0) < 15_000) {
      this.clearInflightSession(sessionId)
      this.log?.event?.('debug', 'turn_dispatch', {
        sessionId: sessionId ? String(sessionId) : null, ok: true, status: 'duplicate_skipped',
        note: 'same turn text within 15s dedup window — skipped',
      })
      return
    }
    this._dispatchedTurnSig = sig
    this._dispatchedTurnAt = Date.now()
    let turnThreadId = opts?.threadId !== undefined ? opts.threadId : null
    const nudgeMeta = (sessionId ? this._lookupTurnTask(String(sessionId), opts?.rpcId ?? null) : null)
    // #1：仅精确匹配本回合回报元数据才回查 threadId（单槽时代首报后新任务继承
    // 旧线程 → thread_target_mismatch/并入旧线程；r35 起读归属表按 requestId）。
    const reportMeta = this._resolveReportMeta(sessionId, { rpcId: opts?.rpcId, turnKey: opts?.turnKey, exactOnly: true })
    const rpcId = opts?.rpcId ?? nudgeMeta?.requestId ?? reportMeta?.requestId ?? `turn-${Date.now().toString(36)}`
    // r34-F1：归属解析收口（nudge/report 元数据→requestId 反查→唯一绑定；
    // 聚合多绑定禁插序第一条回退）。R7#5 reportMeta 回查由解析器覆盖。
    if (!turnThreadId) turnThreadId = this._resolveTurnThreadId(sessionId, { rpcId, nudgeMeta, reportMeta }).threadId
    const trigger = opts?.trigger ?? (sessionId && String(sessionId) === String(this.edgeSessionId) ? 'user-pinned' : (nudgeMeta ? 'nudge' : 'turn'))
    const turnKey = opts?.turnKey ?? this._unifiedTurnKey(null, { nudgeMeta, reportMeta })
    const turnId = opts?.turnId ?? null
    const startedAt = Date.now()
    this.log?.event?.('info', 'turn_dispatch', {
      sessionId: sessionId ? String(sessionId) : null, threadId: turnThreadId, rpcId, turnKey, turnId, trigger,
      length: sig.length, ok: true, status: 'started',
      note: `dispatching finished turn (${sig.length} chars)`,
    })
    try {
      await this.dispatchFromBlock(text, sessionId, { rpcId, trigger, threadId: turnThreadId, turnKey, turnId })
    } catch (err) {
      this.log?.event?.('warn', 'turn_dispatch', {
        sessionId: sessionId ? String(sessionId) : null, threadId: turnThreadId, rpcId, turnKey, turnId, trigger,
        reason: String(err?.message ?? err).slice(0, 140), durationMs: Date.now() - startedAt,
        ok: false, status: 'failed', note: 'turn dispatch threw',
      })
      throw err
    } finally {
      this.clearInflightSession(sessionId)
    }
    this.log?.event?.('debug', 'turn_dispatch', {
      sessionId: sessionId ? String(sessionId) : null, threadId: turnThreadId, rpcId, turnKey, turnId, trigger,
      durationMs: Date.now() - startedAt, ok: true, status: 'done',
    })
    // Rev.2.11 例外②围栏可视化（2026-12-29 用户裁定）：协作线程会话回合结束后
    // 扫 inspect 事件流，FS_SANDBOX_DENIED 越界写尝试 → 知情卡（围栏被拦的可视
    // 化，非许可闸；批准/拒绝不改变任何执行结果）。只扫线程会话（对端驱动的执
    // 行面）——置顶会话的越界=用户自己的操作，无需报卡。补拍/tick 两路同经此处
    // （15s 去重闸先行），inspect 按事件数增量扫描不重复报卡。
    if (sessionId && sessionId !== this.edgeSessionId) {
      this.scanFenceDenials(sessionId).catch((e) => console.warn('[a2a-edge-collab] fence scan failed:', String(e?.message ?? e).slice(0, 120)))
    }
  }

  /** Rev.2.11 例外②：扫线程会话事件流中的围栏拒绝标记（增量：按事件总数记水位，
   *  只看新增事件），命中→raiseFenceCardForSession（引擎内按 thread 去重 pending）。
   *  r27：宿主 FS_SANDBOX_DENIED 之外同时匹配插件 pre-execute 围栏的 a2a-fence
   *  标记（宿主升格被本守卫 deny 后不会再产生宿主标记，但仍需可视化）。 */
  async scanFenceDenials(sessionId) {
    if (!this.sessionController?.inspect || !this.approvals?.raiseFenceCard) return
    const info = await this.sessionController.inspect(sessionId, AbortSignal.timeout(4000)).catch(() => null)
    const events = Array.isArray(info?.events) ? info.events : []
    if (!this._fenceScanWatermark) this._fenceScanWatermark = new Map()
    const prev = this._fenceScanWatermark.get(String(sessionId)) ?? 0
    this._capMapSet(this._fenceScanWatermark, String(sessionId), events.length, STATE_CAPS.fenceWatermark)
    const fresh = events.slice(Math.min(prev, events.length))
    let sample = null
    for (const ev of fresh) {
      let blob = ''
      try { blob = typeof ev === 'string' ? ev : JSON.stringify(ev?.payload ?? ev ?? '') } catch { /* unserializable event → skip */ }
      if (blob.includes('FS_SANDBOX_DENIED') || blob.includes('[a2a-fence:')) sample = blob
    }
    if (!sample) return
    const r = await this.raiseFenceCardForSession(sessionId, sample)
    if (r?.ok && !r.deduped) {
      console.warn('[a2a-edge-collab] fence denial card raised for session ' + String(sessionId).slice(0, 24))
      this.log.event('warn', 'fence_denied', { threadId: r?.record?.threadKey ?? null, note: 'session=' + String(sessionId).slice(0, 20) + ' card=' + String(r.approvalId) })
    }
  }

  /** R6#2：即时唤醒收件箱处理（终态标注 intake / 快轮询发现）。合并同拍多次
   *  请求；若 pollInboxNudge 正在忙则挂 _pollWakePending，由 finally 补跑一趟。 */
  _scheduleInboxWake(reason = 'inbox_wake') {
    try { this._kickLifecyclePoll() } catch { /* best-effort */ }
    if (this._inboxWakeTimer) return
    try {
      this.log?.event?.('debug', 'inbox_wake', { reason, ok: true, status: 'scheduled', note: `inbox wake scheduled (${reason})` })
    } catch { /* logging never blocks wake */ }
    this._inboxWakeTimer = setTimeout(() => {
      this._inboxWakeTimer = null
      this.pollInboxNudge().catch((e) => {
        const msg = String(e?.message ?? e).slice(0, 120)
        console.warn('[a2a-edge-collab] inbox wake poll crashed:', msg)
      }).finally(() => {
        // R14 F-quiet-close-idle-peer：入站处理可能刚创建 open 线程（recordThread
        // 落账晚于本函数开头的 kick，彼时无 open 线程 → 排了 20s 空闲拍）；
        // 处理结束补 kick，确保新线程立即切短拍。
        try { this._kickLifecyclePoll() } catch { /* best-effort */ }
      })
    }, 0)
    this._inboxWakeTimer.unref?.()
  }

  /** R7#3/R7#5：把 user-initiated 线程的对端回复作为紧凑结果回报投递到【任务的家
   *  会话】（2026-12-31 裁定「任务的家=交代的会话」：rail 交办→rail；联系人窗
   *  对话→联系人窗。homeSessionId=线程行 sessionId，取不到回退 rail）。
   *  「挂监听等结果并向用户汇报」机制保证。#1：按 requestId 存归属表，对应回合
   *  消费后清空；#2：仅 ack.accepted===true 算成功，失败回滚 reported 标记 + warn，
   *  同步 throw 也被捕获不外泄。返回 { requestId, sessionId, promise } 或 null。 */
  async _queuePinnedReport(tid, envs, subject, { nudgeAt = Date.now(), reportRequestId = null, trigger = 'reply', homeSessionId = null } = {}) {
    if (typeof this.sessionController?.prompt !== 'function') return null
    const reportSessionId = String(homeSessionId || this.edgeSessionId || '')
    if (!reportSessionId) return null
    const rid = reportRequestId ?? `a2a-report-${nudgeAt}-${String(tid).slice(0, 8)}`
    const envelopeIds = envs.map(({ env }) => String(env?.id ?? '')).filter(Boolean)
    // r35-p4 瑕疵 a（2026-12-31 真机 11:59 实证：followup content 整条上屏，指令腔
    // 包装「自动回报/协议旗标/回执」直接怼到用户脸上）：回报正文=纯可见内容——
    // 逐封「【来自 <名> · 回复「<主题>」】+ 来信内容」；给模型的行为指令改驻
    // buildPresetRuntimeContext（常驻规则，不随信重复）。主题去「Re:」协议味
    // （Re: 是模型在 a2a_subject 里自带的，:9062 旧块路径的 'Re: (continuation)'
    // 是另一处本机字面量，此处显示层统一剥前缀）。
    const stripRePrefix = (s) => String(s ?? '').replace(/^(?:\s*re\s*[:：]\s*)+/i, '').trim()
    const reportText = envs.map(({ env }) =>
      '【来自 ' + inboundPeerName(env, this._paths, '对端') + (stripRePrefix(env.subject) ? ' · 回复「' + stripRePrefix(env.subject).slice(0, 60) + '」' : '')
      + '】\n' + String(env.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 500)
    ).join('\n\n')
    const meta = { threadId: String(tid), sessionId: reportSessionId, requestId: rid, at: nudgeAt, kind: 'report' }
    if (!(this._turnTaskByRequest instanceof Map)) this._turnTaskByRequest = new Map()
    this._capMapSet(this._turnTaskByRequest, rid, meta, STATE_CAPS.turnTask)
    if (!(this._reportedThreads instanceof Set)) this._reportedThreads = new Set()
    const hadReported = this._reportedThreads.has(String(tid))
    this._capSetAdd(this._reportedThreads, String(tid), STATE_CAPS.reportedThreads)
    // R7#3：queued 日志在投递调用点同步落盘——保证「先 reply_received/pinned_report，
    // 再应用终态标注关闭线程」的日志时序（prompt ack 异步、可能晚于标注应用）。
    this.log.event('info', 'pinned_report', {
      threadId: String(tid), sessionId: reportSessionId, requestId: rid,
      envelopeIds, count: envs.length, trigger: String(trigger), ok: true, status: 'queued',
      note: 'report queued to pinned session',
    })
    const fail = (reason, rejected) => {
      try { if (!hadReported) this._reportedThreads.delete(String(tid)) } catch { /* best-effort */ }
      this._dropReportMeta(rid)
      console.warn('[a2a-edge-collab] pinned result report failed:', reason)
      this.log.event('warn', 'pinned_report', {
        threadId: String(tid), sessionId: reportSessionId, requestId: rid,
        envelopeIds, count: envs.length, trigger: String(trigger),
        ok: false, status: rejected ? 'rejected' : 'failed', reason,
        note: `pinned result report ${rejected ? 'rejected' : 'failed'}: ${reason}`,
      })
    }
    let promptCall
    try {
      // r35 身份修复：主路=活 agent.followup（source {kind:'协作回报'} → context
      // 消息）；降路=Remote prompt（source 恒 user）。
      // r35-p2 修复①：主路消息 id 入册（闸按身份放行）、不占会话令牌；令牌只给降路。
      const liveAgent = await this._resolveLiveAgent(reportSessionId)
      if (liveAgent) {
        // r35-p3 修复②（同来信路：next-step inject 不被 claim 不渲染）：**零
        // inject**，回报正文直接并入 followup 一条消息（reportText 自带「如实向
        // 用户汇报」收尾指令，一条搞定）——正文必入账、零空回合零无效 inject。
        const reportMsg = this._createUserMessage([{ type: 'text', text: reportText }], { kind: 'agent-message', rpcId: String(rid) })
        this._rememberPluginMsgId(reportMsg.id)
        liveAgent.followup(reportMsg)
        promptCall = Promise.resolve({ accepted: true })
      } else {
        this._markPluginPrompt(reportSessionId) // r35-p2：降路令牌（Remote source 恒 user）
        promptCall = Promise.resolve(this.sessionController.prompt({
          requestId: rid,
          sessionId: reportSessionId,
          mode: 'queue',
          content: [{ type: 'text', text: reportText }],
        }, AbortSignal.timeout(60_000)))
      }
    } catch (err) {
      promptCall = Promise.reject(err)
    }
    const done = promptCall.then((ack) => {
      if (ack?.accepted !== true) {
        const reason = `prompt not accepted: ${JSON.stringify(ack ?? 'null').slice(0, 120)}`
        fail(reason, true)
        return { ok: false, reason }
      }
      console.warn('[a2a-edge-collab] user-initiated result report queued to pinned session (thread ' + String(tid).slice(0, 16) + ')')
      // R5-2：置顶快回合（pinned_report）同样挂补拍，保证有 turn_end/turn_dispatch。
      this.watchTurnDispatch(reportSessionId)
      return { ok: true, ack }
    }, (e) => {
      const reason = String(e?.message ?? e).slice(0, 120)
      fail(reason, false)
      return { ok: false, reason }
    })
    return { requestId: rid, sessionId: reportSessionId, promise: done }
  }

  /** R7#3：user-initiated 线程收口时若无 reply_received/pinned_report 记录，告警
   *  （防回信被静默归档、用户永远看不到结果）。 */
  _warnCloseWithoutReport(threadKey, entry, state, reasonCode, via = 'close') {
    try {
      if (String(state ?? entry?.state ?? '') !== 'done') return // R8：仅 done 收口且未回报才告警（拒绝/中止/过期不要求回报）
      if (deriveThreadOrigin(entry) !== 'user-initiated') return
      if (this._reportedThreads?.has(String(threadKey))) return
      this.log?.event?.('warn', 'thread_closed_without_report', {
        threadId: String(threadKey), state: String(state ?? entry?.state ?? ''),
        reasonCode: reasonCode ? String(reasonCode) : null, via,
        ok: false, status: 'missing_report',
        note: 'user-initiated thread closed without reply_received/pinned_report — result may not have reached the user',
      })
      console.warn(`[a2a-edge-collab] user-initiated thread ${String(threadKey).slice(0, 16)} closed without report (${state})`)
    } catch { /* best-effort */ }
  }

  /** R7#1：统计某线程在 inbox 里仍未消费的普通入站信封（非终态标注控制信封）。
   *  扫 inbox 全量（不只本拍 fresh），覆盖「已落盘未轮询」的同线程回信。 */
  _countUnconsumedThreadInbound(tid, P, excludeName = null) {
    const names = []
    for (const n of listBox(inboxDir(P))) {
      if (excludeName && n === excludeName) continue
      const env = readEnvelope(inboxDir(P), n)
      if (!env) continue
      if (parseTerminalAnnotation(env)) continue // 控制类信封不阻挡标注收口
      const k = (typeof env.threadId === 'string' && env.threadId) ? env.threadId : String(env.id ?? '')
      if (k === tid) names.push(n)
    }
    return { count: names.length, names }
  }

  /** R7#1：应用一封终态标注信封（审计 #3 契约：不进出审批/自动车道；收到即按标注
   *  收口本侧线程（若仍 open）、归档消费、永不再 nudge）。
   *  应用前检查同线程是否仍有未消费普通入站信封：有则暂缓（返回 false，信封留
   *  inbox、不标 seen），先让回信走完 nudge/审批/归档；全部消费后再收口。 */
  _applyTerminalAnnotationFile(name, P, preloaded = null) {
    const env = preloaded?.env ?? readEnvelope(inboxDir(P), name)
    if (!env) return false
    const ann = preloaded?.ann ?? parseTerminalAnnotation(env)
    if (!ann) return false
    const annTid = typeof env.threadId === 'string' && env.threadId ? env.threadId : String(env.id ?? '')
    // #7：对端已宣告 terminal（expired/aborted）→ 自动关闭并归档该线程的 pending
    // 审批卡（防本侧 24h TTL 卡把标注永久暂缓 + 每 20s 重复 warn）。
    if (ann.state === 'expired' || ann.state === 'aborted') {
      try {
        const closedIds = this.approvals?.closePendingForThread?.(annTid, ann.state, 'peer terminal annotation: ' + ann.state) ?? []
        if (closedIds.length) {
          this.log.event('info', 'approval_auto_closed_by_annotation', {
            threadId: String(annTid), peer: String(env?.fromDeviceId ?? ''), state: ann.state,
            approvalIds: closedIds, count: closedIds.length, ok: true, status: 'closed',
            note: `pending approval card(s) auto-closed by peer terminal annotation (${closedIds.join(',')})`,
          })
          try { this.archiveClosedApprovalEnvelopes() } catch { /* best-effort */ }
        }
      } catch { /* approval close best-effort */ }
    }
    const unconsumed = this._countUnconsumedThreadInbound(annTid, P, name)
    if (unconsumed.count > 0) {
      if (!(this._annDeferState instanceof Map)) this._annDeferState = new Map()
      const prevCount = this._annDeferState.get(name)
      if (prevCount !== unconsumed.count) {
        this._annDeferState.set(name, unconsumed.count)
        this.log.event('info', 'terminal_annotation_deferred', {
          envelopeId: String(env?.id ?? ''), threadId: String(annTid), peer: String(env?.fromDeviceId ?? ''),
          state: ann.state, count: unconsumed.count, ok: true, status: 'deferred',
          note: `deferred: ${unconsumed.count} unconsumed inbound envelope(s) for thread first (${unconsumed.names.slice(0, 5).join(',')})`,
        })
        console.warn(`[a2a-edge-collab] terminal annotation for thread ${String(annTid).slice(0, 16)} deferred — ${unconsumed.count} unconsumed inbound envelope(s)`)
      }
      return false
    }
    this._annDeferState?.delete?.(name)
    const annNow = Date.now()
    let closedNow = false
    try {
      const regA = readThreadsSafe(P)
      if (regA?.[annTid]) {
        const entryA = normalizeEntry(regA[annTid], threadCapConfig(this.cfg))
        if (entryA.state === 'open') {
          // r34-F3：标注道 reasonCode 透传对端真实 code（agent_done 等）——旧硬码
          // terminal_annotation 把对端 agent_done 降级为 peerReasonCode 附注。
          const peerCode = (ann.reasonCode != null && String(ann.reasonCode).trim()) ? String(ann.reasonCode).trim() : 'terminal_annotation'
          const reportedAtAnn = entryA.reported === true || this._reportedThreads?.has?.(String(annTid)) === true
          const cA = closeThread({ ...entryA, reported: reportedAtAnn }, ann.state, 'peer terminal annotation', annNow, peerCode)
          if (cA.changed) {
            saveThreadEntry(annTid, cA.entry, P)
            closedNow = true
            const startedMs = Date.parse(entryA.taskStartedAt ?? '') || 0
            this.log.event('info', 'thread_closed', {
              threadId: String(annTid), state: ann.state, reasonCode: peerCode,
              outcome: ann.outcome ?? null, approvalId: ann.approvalId ?? null,
              peerReasonCode: ann.reasonCode ?? null,
              reason: 'peer terminal annotation', durationMs: startedMs ? Math.max(0, annNow - startedMs) : null,
              ok: true, status: ann.state,
              note: `closed by peer terminal annotation (state=${ann.state}` + (ann.outcome ? ` outcome=${ann.outcome}` : '') + (ann.approvalId ? ` approvalId=${ann.approvalId}` : '') + ')',
            })
            this._warnCloseWithoutReport(annTid, { ...entryA, origin: deriveThreadOrigin(regA[annTid]) }, ann.state, peerCode, 'terminal_annotation')
          }
        }
      }
    } catch { /* best-effort */ }
    const annArchived = (() => { try { return archiveEnvelope(inboxDir(P), name, P) } catch { return false } })()
    if (annArchived) {
      this.log.event('info', 'envelope_settled', {
        envelopeId: String(env?.id ?? ''), threadId: String(annTid), peer: String(env?.fromDeviceId ?? ''),
        outcome: 'archived', ok: true, status: 'archived', reasonCode: 'terminal_annotation',
        note: 'terminal annotation envelope archived',
      })
    } else {
      this.log.event('warn', 'envelope_archive_failed', {
        envelopeId: String(env?.id ?? ''), threadId: String(annTid), peer: String(env?.fromDeviceId ?? ''),
        outcome: 'archived', ok: false, reason: 'archive failed',
        note: 'terminal annotation envelope stays unread',
      })
    }
    this.log.event('info', 'thread_terminal_annotation', {
      envelopeId: String(env?.id ?? ''), threadId: String(annTid), peer: String(env?.fromDeviceId ?? ''),
      reasonCode: 'terminal_annotation', state: ann.state,
      outcome: ann.outcome ?? null, approvalId: ann.approvalId ?? null, peerReasonCode: ann.reasonCode ?? null,
      ok: true, status: ann.state,
      note: 'state=' + ann.state + ' closedLocal=' + closedNow + (ann.outcome ? ' outcome=' + ann.outcome : '') + (ann.approvalId ? ' approvalId=' + ann.approvalId : '') + (ann.reasonCode ? ' reasonCode=' + ann.reasonCode : ''),
    })
    if (annArchived) console.warn(`[a2a-edge-collab] terminal annotation received for thread ${String(annTid).slice(0, 16)} (state=${ann.state}) — archived, no nudge`)
    // #6：返回真实归档状态（旧实现归档失败仍 return true → 调用方视为已消费不重试）。
    return annArchived
  }

  /** Inbox poller: new UNREAD envelope → evaluate the approval gate, then
   *  nudge the 对外专属会话 with the envelope digests inlined (Rev.2.5n：
   *  全部自动流路由进这一个会话；本包无读信工具，正文随 nudge 直达）。 */
  async pollInboxNudge() {
    if (this._pollBusy) { this._pollWakePending = true; return }
    if (!this.sessionController) {
      if (!this._warnedNoController) { this._warnedNoController = true; console.warn('[a2a-edge-collab] auto-reply: sessionController service not injected — auto-read degrades to manual') }
      return
    }
    this._pollBusy = true
    const P = this._paths ?? null
    try {
      // #11 内存上限裁剪 + #4 无身份旧 marker 清理（所有 session）。
      try { this._enforceMemoryCaps() } catch { /* best-effort */ }
      try { this._pruneAllToolMarkers() } catch { /* best-effort */ }
      // 审计 #1/#2：先清理关闭态审批卡名下滞留信封（过期/撤销/取消/拒绝）。
      try { this.archiveClosedApprovalEnvelopes() } catch { /* best-effort */ }
      // #7：本地审批卡 TTL 过期的终态标注通知（sweepExpired 后补发）。
      try { this._notifyExpiredApprovals(P) } catch { /* best-effort */ }
      try { this.archiveClosedApprovalEnvelopes() } catch { /* best-effort */ }
      // Rev.2.5n: 对外专属会话先解析（可能新建+钉存），失败等下一拍。
      const edge = await this.ensureEdgeSession().catch(() => null)
      if (!edge) {
        if (this._diagTicks < 3) { this._diagTicks++; console.warn('[a2a-edge-collab] poll tick: no 对外 session (create rate-limited or unavailable) — waiting') }
        return
      }
      const selfDeviceId = ensureState(P).selfDeviceId
      const names = listBox(inboxDir(P))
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
      // ── 审批前置闸 (P1 of 002-2, 选型 5；R14 观察收口为逐信封跳过) ─────────
      // 外部请求命中例外旗一律先出审批卡（verdict=hold）。R14 观察：旧口径「有
      // held 信封即整拍 return」会让任一滞留卡阻塞全部线程的自动 nudge，直到
      // 人类裁决/TTL 过期。现改为逐信封跳过：本拍只把 held 信封排除出 nudge
      // 队列，其内容绝不进入 prompt、不标已见；未批准前 held 本体绝不注入/不放行；
      // 其余通过闸（verdict=nudge）的信封/线程照常注入。归档例外仅两类：①归并到
      // 既有 pending 卡的 merged dup（同逻辑重复转达，不新增卡）；②对端终态标注
      // 收口时关闭 pending 卡并归档其名下信封。「未批准永不注入」安全不变量不变；
      // 旧口径唯一理由「a2a_read_inbox 整箱消费」在本包不成立（本包无读信工具，
      // nudge 内联摘要 + ack 后逐信封归档），故局部跳过不引入绕审面。批准后下一拍
      // 该信封重评 → nudge（带 approvalId 批准结论）；拒绝/过期 → drop 归档。
      const threads = readThreadsSafe(P)
      // F2（P1 复审）: 评估覆盖全部 fresh 信，不设本拍上限——有上限时第 21 封起
      // 的信会在「前 20 封无 hold」时随 nudge 被全量消费而绕过审批。「评过才放行」
      // 优先于单拍读数成本（仅信封到达拍触发，非每拍；本地文件读 ms 级）。
      const heldNames = new Set()
      const nudgedNames = []
      const failedDropNames = new Set()
      const envByName = new Map()
      const verdictByName = new Map()
      // R7#1（第 7 轮复验竞态）：终态标注信封（审计 #3 契约，控制面收口信号）本拍先
      // 收集不立即应用——同一拍必须先处理普通入站信封（nudge/审批/归档决策），再按
      // 标注收口；且标注应用前若同线程仍有未消费普通信封（含本拍已发现/已落盘未轮询）
      // 则暂缓关闭/归档，防标注抢跑把回信静默归档（A 收 391 回信却未 nudge 真机证据）。
      const pendingAnnEntries = []
      for (const name of fresh) {
        const env = readEnvelope(inboxDir(P), name)
        if (!env) continue
        const ann = parseTerminalAnnotation(env)
        if (ann) {
          pendingAnnEntries.push({ name, env, ann })
          continue
        }
        // 入站纵深去重（2026-12-29 E2E 实证）：同 thread+同发送方+同正文 120s
        // 窗内的第二封放行信（对端重复生成/重投）不进审批也不进自动车道——根因在
        // 发送侧单发闸（dispatchFromBlock 出站收口），此处为第二道防线。
        // 同名信再评（批准后统一重拍）不受影响：按 envelope name 区分。
        // P2-4：入站去重命中前先查原信卡的当前状态——held 信在其审批卡仍 pending
        // 时仍抑制同文重投；但卡已关闭（拒绝/过期/撤销）后同 thread+from+body 的
        // 新文件属重新请求，必须重评出新卡（approval-engine「closed 不归并」），
        // 不能被 120s 窗当重复信静默归档。
        const nowIn = Date.now()
        const inSig = String(env.threadId ?? '') + '|' + String(env.fromDeviceId ?? '') + '|' + String(env.body ?? '')
        for (const [k, v] of this._inboundSigs) if (nowIn - v.at >= 120_000) this._inboundSigs.delete(k)
        const prevSig = this._inboundSigs.get(inSig)
        let prevSigActive = Boolean(prevSig)
        if (prevSig && prevSig.approvalId) {
          try {
            const prevRec = this.approvals.getApproval(prevSig.approvalId)
            const notExpired = !(Number(prevRec?.expiresAt) > 0 && Number(prevRec.expiresAt) <= nowIn)
            prevSigActive = prevRec?.status === 'pending' && notExpired
          } catch { prevSigActive = false }
        }
        if (prevSig && prevSig.name !== name && prevSigActive) {
          console.warn('[a2a-edge-collab] duplicate inbound suppressed (thread ' + String(env.threadId ?? '').slice(0, 16) + ', same body from ' + String(env.from ?? '').slice(0, 24) + ' within 120s, dup of ' + String(prevSig.name).slice(0, 24) + ') — second-line dedup, envelope archived without card')
          const dupArc = (() => { try { return archiveEnvelope(inboxDir(P), name, P) } catch { return false } })()
          if (dupArc) {
            this.log.event('info', 'envelope_settled', {
              envelopeId: String(env?.id ?? ''), threadId: String(env?.threadId ?? ''), peer: String(env?.fromDeviceId ?? ''),
              outcome: 'archived', ok: true, status: 'archived', reason: 'inbound_duplicate',
              note: 'duplicate inbound archived without card',
            })
          }
          this.log.event('debug', 'dup_suppressed', { envelopeId: String(env?.id ?? ''), threadId: String(env?.threadId ?? ''), peer: String(env?.fromDeviceId ?? ''), reason: 'inbound_depth_dedup_120s', ok: true, note: 'inbound depth dedup 120s window' })
          continue
        }
        envByName.set(name, env)
        const tid = typeof env.threadId === 'string' && env.threadId ? env.threadId : String(env.id ?? '')
        const row = (tid && threads?.[tid] && typeof threads[tid] === 'object') ? threads[tid] : null
        const initiator = (tid && row?.initiator) ?? null
        // 选型 5 场景保持开关（Rev.2.6）：approvalGate on|off —— 端侧部署默认 on
        // （外部请求一律审批）；off = 闸旁路，peer 信件回到既有自动应答。
        const gateOn = (this.cfg.approvalGate ?? 'on') !== 'off'
        const activeFlags = resolveExceptionFlags(exceptionFlagsOf(this.cfg))
        const envFlags = activeFlags.filter((f) => env?.[f] === true || env?.[f] === 'true')
        const verdict = gateOn
          ? this.approvals.evaluateInboundEnvelope(env, {
          threadInitiator: initiator,
          rowInitiatorDeviceId: row?.initiatorDeviceId ?? null,
          selfDeviceId,
          ttlMs: this.cfg.approvalTtlMs,
          exceptionFlags: exceptionFlagsOf(this.cfg),
        })
          : { action: 'nudge', approvalId: null }
        // P2-4：放行信与 held 信均登记签名（hold 带 approvalId 供命中前查卡状态）；
        // drop（已关闭卡）不登记——同文重达按新请求重评出新卡。
        if (verdict.action === 'nudge') this._capMapSet(this._inboundSigs, inSig, { name, at: nowIn, approvalId: null }, STATE_CAPS.inboundSigs)
        else if (verdict.action === 'hold') this._capMapSet(this._inboundSigs, inSig, { name, at: nowIn, approvalId: verdict.approvalId ?? null }, STATE_CAPS.inboundSigs)
        verdictByName.set(name, verdict)
        const gateFields = {
          envelopeId: String(env?.id ?? ''), threadId: String(env?.threadId ?? ''),
          peer: String(env?.fromDeviceId ?? ''), fromDeviceId: String(env?.fromDeviceId ?? ''),
          action: String(verdict.action), approvalId: verdict.approvalId ? String(verdict.approvalId) : null,
          exceptionFlags: envFlags, merged: verdict.merged === true, dedup: verdict.dedup === true,
          ok: true, status: String(verdict.action),
        }
        this.log.event('debug', 'gate_decision', {
          ...gateFields,
          note: 'action=' + String(verdict.action) + (verdict.approvalId ? ' card=' + String(verdict.approvalId) : ' direct') + (envFlags.length ? ' flags=' + envFlags.join(',') : ''),
        })
        // info 级决策摘要（默认 info 也可见；同 envelope+action/card 状态不变不重复刷）
        const summarySig = String(verdict.action) + '|' + String(verdict.approvalId ?? '')
        if (this._gateSummaryLast.get(String(env?.id ?? '')) !== summarySig) {
          this._gateSummaryLast.set(String(env?.id ?? ''), summarySig)
          if (this._gateSummaryLast.size > 500) this._gateSummaryLast.delete(this._gateSummaryLast.keys().next().value)
          this.log.event('info', 'gate_summary', {
            ...gateFields,
            note: `gate ${verdict.action}` + (verdict.approvalId ? ` card=${verdict.approvalId}` : '') + (envFlags.length ? ` flags=${envFlags.join(',')}` : ''),
          })
        }
        if (verdict.action === 'hold') {
          heldNames.add(name)
          // 审计 #2：归并到既有 pending 卡的重复转达信封立即归档（不再留 inbox
          // 未读、也不依赖 mergedEnvIds 有界窗口）；归档失败则继续按 held 留读重试。
          if (verdict.merged) {
            const dupArchived = archiveEnvelope(inboxDir(P), name, P)
            if (dupArchived) {
              // P2-5：已归档的 merged dup 不再等审批、不再计入 heldNames（nudge_skipped count 如实）。
              heldNames.delete(name)
              this.log.event('info', 'card_created', {
                ...gateFields, dedup: false, arrival: verdict.arrival ?? null, created: false,
                note: 'approvalId=' + String(verdict.approvalId ?? '') + ' merged-dup archived',
              })
              this.log.event('info', 'envelope_settled', {
                envelopeId: String(env?.id ?? ''), approvalId: verdict.approvalId ? String(verdict.approvalId) : null,
                threadId: String(env?.threadId ?? ''), peer: String(env?.fromDeviceId ?? ''),
                outcome: 'archived', ok: true, status: 'archived', reason: 'merged_duplicate',
                note: 'merged-dup envelope archived',
              })
            } else {
              this.log.event('info', 'card_created', {
                ...gateFields, dedup: false, arrival: verdict.arrival ?? null, created: false,
                note: 'approvalId=' + String(verdict.approvalId ?? '') + ' (merged-dup archive failed)',
              })
            }
          } else if (verdict.created === true) {
            this.log.event('info', 'card_created', {
              ...gateFields, dedup: false, created: true,
              note: 'approvalId=' + String(verdict.approvalId ?? ''),
            })
          } else {
            // 既有 pending 卡重评（每拍都见）：降噪 debug + dedup:true（仅状态变化打 info）
            this.log.event('debug', 'card_created', {
              ...gateFields, dedup: true, created: false,
              note: 'approvalId=' + String(verdict.approvalId ?? '') + ' (existing pending — deduped)',
            })
          }
        } else if (verdict.action === 'nudge') nudgedNames.push(name)
        else if (verdict.action === 'drop') {
          // 审计 #2：已决（拒绝/过期/取消/撤销）信件必须归档，不能只被 seenInbox 吞掉
          // （旧实现会永久滞留未读）。归档失败不标已见，下一拍重试。
          const okArc = archiveEnvelope(inboxDir(P), name, P)
          if (!okArc) {
            failedDropNames.add(name)
            this.log.event('warn', 'envelope_archive_failed', {
              envelopeId: String(env?.id ?? ''), approvalId: verdict.approvalId ? String(verdict.approvalId) : null,
              threadId: String(env?.threadId ?? ''), peer: String(env?.fromDeviceId ?? ''), outcome: 'archived',
              ok: false, reason: 'archive failed', note: 'drop envelope archive failed — retry next tick',
            })
          } else {
            this.log.event('info', 'envelope_settled', {
              envelopeId: String(env?.id ?? ''), approvalId: verdict.approvalId ? String(verdict.approvalId) : null,
              threadId: String(env?.threadId ?? ''), peer: String(env?.fromDeviceId ?? ''),
              outcome: 'archived', ok: true, status: 'archived', reason: 'dropped',
              note: 'dropped envelope archived',
            })
          }
          this.log.event('debug', 'gate_decision', { ...gateFields, note: 'drop archived=' + okArc + (verdict.approvalId ? ' card=' + String(verdict.approvalId) : '') })
        }
      }
      // R7#1：普通入站信封的审批/归档决策全部跑完后才应用终态标注。同线程仍有未
      // 消费普通信封（held 待审批 / 本拍将 nudge 尚未归档 / 已落盘未轮询）→ 暂缓，
      // 标注留 inbox 且不标 seen，待 ack 归档或下一拍重试。
      const deferredAnnNames = new Set()
      for (const { name: annName, env: annEnv, ann } of pendingAnnEntries) {
        if (!this._applyTerminalAnnotationFile(annName, P, { env: annEnv, ann })) deferredAnnNames.add(annName)
      }
      if (heldNames.size > 0) {
        // R14 观察：逐信封跳过（不 early return）——held 信封不进入 nudgedNames，
        // 其正文绝不注入任何 prompt；其余已过闸信封照常走下方 nudge 车道。
        // 安全语义：held/未批准例外信封不得注入、不得执行；批准后重评才放行。
        // #7：hold 日志仅在 held 集合变化时打（旧实现每拍重复 warn）。
        const sig = [...heldNames].sort().join(',')
        if (this._holdLogSig !== sig) {
          this._holdLogSig = sig
          console.warn(`[a2a-edge-collab] auto-reply HOLD: ${heldNames.size} envelope(s) waiting on approval cards — held envelope(s) skipped this tick (decide in the 待办 panel)`)
          this.log.event('info', 'nudge_skipped', {
            ok: true, status: 'hold', reason: 'pending_approval', count: heldNames.size,
            envelopeIds: [...heldNames].slice(0, 10),
            note: `${heldNames.size} envelope(s) waiting on approval cards — held envelope(s) skipped; other envelopes continue`,
          })
        }
      } else {
        this._holdLogSig = null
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
      if (failedDropNames.size) for (const n of failedDropNames) this.seenInbox.delete(n)
      // R14 逐信封跳过：held 信封保持未读（不标已见；未批准前不注入/不放行），
      // 下一拍重评；批准 → nudge 放行，拒绝/过期 → drop 归档。归档例外：merged dup
      // 归并即归档（本拍已从 heldNames 移除），以及对端终态标注收口关闭 pending 卡
      // 后归档名下信封；其余信封照常处理。
      for (const n of heldNames) this.seenInbox.delete(n)
      // R7#1：暂缓的终态标注不标 seen，下一拍继续检查（ack 归档/消费后即可应用）
      for (const n of deferredAnnNames) this.seenInbox.delete(n)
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
      // 联系人簿名单块不再随 nudge 注入（2026-12-31 模板瘦身三令②）：名单仍在
      // preset 系统上下文（buildPresetRuntimeContext，版本化注入）+ 工具错误自带
      // 可选清单。buildContactDigest 保留为 preset 侧真源。
      for (const [tid, envs] of byThreadNudge) {
        try {
          const first = envs[0]?.env
          const nudgeRequestId = `a2a-auto-${nudgeAt}-${String(tid).slice(0, 8)}`
          // P0-1：终态线程不再自动 nudge（生命周期契约：terminal = 不再产生任何
          // 自动信封）。来信归档进 .processed（消费掉，不滞留未读）。
          let preRaw = null
          try {
            const freshReg = readThreadsSafe(P)
            preRaw = (freshReg?.[tid] && typeof freshReg[tid] === 'object') ? freshReg[tid] : null
          } catch { preRaw = null }
          // r34-P4：对端自主收尾——来信带 agentDone:true → 本侧线程立即终态
          // （reasonCode=agent_done，遥测 agent_done_received），后续走终态
          // 既有路径（user-initiated 回报/归档），不产生自动回信。
          if (envs.some(({ env }) => env?.agentDone === true) && preRaw && !isTerminal(normalizeEntry(preRaw, threadCapConfig(this.cfg)))) {
            try {
              const doneEntry = normalizeEntry(preRaw, threadCapConfig(this.cfg))
              this._closeAndAnnotate(tid, doneEntry, 'done', 'peer agent declared completion (agentDone envelope)', null, 'agent_done')
              this.log.event('info', 'agent_done_received', {
                threadId: String(tid), peer: String(first?.fromDeviceId ?? ''), ok: true, status: 'closed',
                note: 'peer agent_done: thread closed on inbound completion flag',
              })
            } catch { /* 标注失败不阻塞下一拍（幂等重评） */ }
          }
          if (preRaw) {
            const preEntry = normalizeEntry(preRaw, threadCapConfig(this.cfg))
            if (isTerminal(preEntry)) {
              const subject = String(first?.subject ?? '').trim().slice(0, 60) || null
              const thOrigin = deriveThreadOrigin(preRaw)
              // R7#3：终态线程的 user-initiated 回信绝不静默归档——仍向置顶会话投递
              // 结果回报（reply_received + pinned_report），再归档；无可用回报通道
              // 或非 user-initiated 回复被丢弃时打 warn reply_dropped_terminal。
              const reportAt = Date.now()
              const reportRequestId = `a2a-report-${reportAt}-${String(tid).slice(0, 8)}`
              let delivered = null
              if (thOrigin === 'user-initiated' && (preRaw?.sessionId || this.edgeSessionId) && typeof this.sessionController?.prompt === 'function') {
                const envsForReport = envs
                // r35 回报落任务的家：家会话=线程行 sessionId（联系人窗对话→联系人窗；
                // rail 交办→rail）；行无 sessionId 才回退 rail（_queuePinnedReport 内兜底）。
                const reportHomeSid = String(preRaw?.sessionId ?? '') || String(this.edgeSessionId ?? '')
                // 先 reply_received 再投递回报（日志时序：已收到 → 已回报 → 归档）
                for (const { env } of envs) {
                  this._lastIncoming = { threadId: tid, from: String(env.from ?? ''), fromDeviceId: String(env.fromDeviceId ?? ''), envelopeId: String(env.id ?? '') }
                  this._emitLetterIn(env, tid, reportHomeSid)
                  this.log.event('info', 'reply_received', {
                    envelopeId: String(env?.id ?? ''), threadId: String(tid), peer: String(env?.fromDeviceId ?? ''),
                    sessionId: reportHomeSid, requestId: reportRequestId,
                    origin: thOrigin ?? null,
                    ok: true, status: 'received',
                    note: 'terminal-thread user-initiated reply — report only (no collab nudge)',
                  })
                }
                // r35 回报落任务的家（同 :7371 reply 路径）：家会话=线程行 sessionId。
                delivered = await this._queuePinnedReport(tid, envsForReport, subject, { nudgeAt: reportAt, reportRequestId, trigger: 'terminal_skip', homeSessionId: (readThreadsSafe(P)[tid]?.sessionId ?? null) })
                if (delivered) {
                  // #2：仅 ack.accepted===true 算成功；失败已由 _queuePinnedReport 回滚/告警，
                  // 此路径不归档（信封留 inbox，下一拍重试，结果不丢）。
                  const reportRes = await delivered.promise
                  if (reportRes?.ok !== true) {
                    for (const { name: envName } of envs) this.seenInbox?.delete(envName)
                    continue
                  }
                  const envelopeIds = envs.map(({ env }) => String(env?.id ?? '')).filter(Boolean)
                  this.log.event('info', 'terminal_report_delivered', {
                    threadId: String(tid), peer: String(first?.fromDeviceId ?? ''), state: preEntry.state,
                    envelopeIds, count: envs.length, requestId: reportRequestId,
                    ok: true, status: 'queued',
                    note: `terminal-thread user-initiated reply reported to user (no nudge; state=${preEntry.state})`,
                  })
                  this.log.event('info', 'nudge_skipped', {
                    threadId: String(tid), peer: String(first?.fromDeviceId ?? ''),
                    reason: 'thread_terminal_report_only', status: preEntry.state, count: envs.length, ok: true,
                    note: `thread terminal (${preEntry.state}) — reply reported to user, no collab nudge`,
                  })
                  for (const { name: envName, env: envArc } of envs) {
                    try {
                      const okArc = archiveEnvelope(inboxDir(P), envName, P)
                      if (okArc) {
                        this.log.event('info', 'envelope_settled', {
                          envelopeId: String(envArc?.id ?? ''), threadId: String(tid), peer: String(envArc?.fromDeviceId ?? ''),
                          outcome: 'archived', ok: true, status: 'archived', reason: 'terminal_report_delivered',
                          note: 'terminal-thread reply reported to user then archived',
                        })
                      } else {
                        // #6：归档失败不标 seen——下拍重试，防线程外异常后永久滞留。
                        this.seenInbox?.delete(envName)
                        this.log.event('warn', 'envelope_archive_failed', {
                          envelopeId: String(envArc?.id ?? ''), threadId: String(tid), outcome: 'archived',
                          ok: false, reason: 'archive failed', note: 'terminal-thread reported envelope left in inbox',
                        })
                      }
                    } catch { this.seenInbox?.delete(envName) }
                  }
                  continue
                }
              }
              console.warn(`[a2a-edge-collab] thread ${String(tid).slice(0, 16)} is terminal (${preEntry.state}) — ${envs.length} inbound envelope(s) archived without nudge`)
              this.log.event('info', 'thread_terminal_skip', { threadId: String(tid), peer: String(first?.fromDeviceId ?? ''), reasonCode: 'terminal', state: preEntry.state, ok: true, note: 'state=' + preEntry.state + ' count=' + envs.length })
              this.log.event('info', 'nudge_skipped', { threadId: String(tid), peer: String(first?.fromDeviceId ?? ''), reason: 'thread_terminal', status: preEntry.state, count: envs.length, ok: true, note: `thread terminal (${preEntry.state}) — no nudge` })
              for (const { name: envName, env: envArc } of envs) {
                const dropNote = 'terminal-thread inbound reply dropped without nudge/report'
                  + (thOrigin === 'user-initiated' ? ' (user-initiated, report channel unavailable)' : '')
                this.log.event('warn', 'reply_dropped_terminal', {
                  envelopeId: String(envArc?.id ?? ''), threadId: String(tid), peer: String(envArc?.fromDeviceId ?? ''),
                  state: preEntry.state, origin: thOrigin ?? null, ok: false, status: 'dropped',
                  note: dropNote,
                })
                try {
                  const okArc = archiveEnvelope(inboxDir(P), envName, P)
                  if (okArc) {
                    this.log.event('info', 'envelope_settled', {
                      envelopeId: String(envArc?.id ?? ''), threadId: String(tid), peer: String(envArc?.fromDeviceId ?? ''),
                      outcome: 'archived', ok: true, status: 'archived', reason: 'terminal_thread',
                      note: 'terminal-thread inbound archived without nudge',
                    })
                  } else {
                    this.seenInbox?.delete(envName)
                    this.log.event('warn', 'envelope_archive_failed', {
                      envelopeId: String(envArc?.id ?? ''), threadId: String(tid), outcome: 'archived',
                      ok: false, reason: 'archive failed', note: 'terminal-thread envelopearchive failed — stays unread',
                    })
                  }
                } catch { this.seenInbox?.delete(envName) }
              }
              continue
            }
          }
          const peerName = contactNameOf(String(first?.fromDeviceId ?? '').trim() || null, first?.from, P) || contactDisplayName(first?.fromDeviceId, P) || null
          const subject = String(first?.subject ?? '').trim().slice(0, 60) || null
          const peerDeviceId = String(first?.fromDeviceId ?? '').trim() || null
          const localRoute = this._inboundLocalProfile(first)
          if (!localRoute.allow) continue
          const targetSession = await this.ensureThreadSession(tid, { peerName, subject, peerDeviceId, profileId: localRoute.profileId })
          if (!targetSession) {
            console.warn('[a2a-edge-collab] thread session unavailable for ' + String(tid).slice(0, 16) + ' — letters stay unread, next tick retries')
            this.log.event('warn', 'nudge_skipped', {
              threadId: String(tid), peer: String(peerDeviceId ?? ''), reason: 'session_unavailable', count: envs.length,
              ok: false, note: 'thread session unavailable — letters stay unread, next tick retries',
            })
            // r35 可玩版① 无家线程通用规则：线程无家会话且当前也无活跃会话可绑
            // （rail 缺席/工作区不可用）→ thread_no_home 留痕；不唤醒、不丢弃
            // （seenInbox 整拍重试，家会话可用的下一拍自然落位）。
            this.log.event('warn', 'thread_no_home', {
              threadId: String(tid), peer: String(peerDeviceId ?? ''), count: envs.length,
              edgeSessionId: this.edgeSessionId ? String(this.edgeSessionId) : null,
              ok: false, status: 'retry',
              note: 'no home session bindable (workspace/create unavailable) — no wakeup, letter kept for retry',
            })
            this.seenInbox = null // 任一线程无会话 → 整拍重试（不丢信）
            continue
          }
          // r35 可玩版①（2026-12-31 协调线修正）：来信唤醒目标=线程的家会话
          // （ensureThreadSession 的绑定会话，即联系窗聚合会话）——不再一律改道
          // rail。模型在任务上下文里读信回信，回信天然归属本线程（配合归属表）；
          // rail 只保留用户对话/交办语义。targetSession 为空时上方已 continue（不丢信）。
          const nudgeSession = targetSession
          // letter_in 数据位（每封恰好一次，幂等键=envelopeId）：信件确认入窗/入线程
          // 即发；sessionId=联系窗绑定会话（行归属）。
          for (const { env } of envs) this._emitLetterIn(env, tid, targetSession)
          // bookkeeping（原单路逻辑逐 env 保留）：direction ledger / exchanges /
          // force-None / loop-guard；row.sessionId 现在钉线程会话（Rev.2.7）。
          // 审计 #12：旧行缺 origin 时按与 recordThread 同规则派生（snapshot 可能在
          // recordThread 写 origin 之前读取）。recordThread 写入后再以新鲜账本为准。
          const thOrigin = deriveThreadOrigin(threads?.[tid]) ?? deriveThreadOrigin(readThreadsSafe(P)[tid])
          let allNoReplyWanted = true
          let forceNoneWhy = null
          for (const { env } of envs) {
            this._lastIncoming = { threadId: tid, from: String(env.from ?? ''), fromDeviceId: String(env.fromDeviceId ?? ''), envelopeId: String(env.id ?? '') }
            try {
              this._reportedThreads ??= new Set()
              this._capSetAdd(this._reportedThreads, String(tid), STATE_CAPS.reportedThreads)
            } catch { /* best-effort */ }
            // r35-p3 修复①：来信路主题=信封 subject 字段；信封 subject 为空才用
            // body 首行（业务主题，非摘要头——digest 的「【来自 X】」永不入账）。
            recordThread(tid, targetSession, 'peer', String(env.fromDeviceId ?? '') || null, String(env.subject ?? '').trim() || String(env.body ?? '').split('\n').map((l) => l.trim()).find((l) => l.length)?.slice(0, 60) || '', {
              peerDeviceId: String(env.fromDeviceId ?? '') || null,
              peerName: String(env.from ?? '').trim().slice(0, 40) || null,
            }, P)
            // R14 F-quiet-close-idle-peer：入站线程落账后立即 kick 生命周期轮询
            // （空闲态 20s 拍 → 短拍；否则 peer-initiated 线程 quiet_close 拖到
            // ~17-20s）。ensureThreadSession 物化路径亦已 kick，此处在复用既有
            // 绑定时补保险。
            try { this._kickLifecyclePoll() } catch { /* best-effort */ }
            // self-initiated（对端回应我方发起）与 user-initiated 均记 reply_received
            this.log.event('info', 'reply_received', {
              envelopeId: String(env?.id ?? ''), threadId: String(tid), peer: String(env?.fromDeviceId ?? ''),
              sessionId: String(targetSession), requestId: nudgeRequestId, origin: thOrigin ?? null,
              ok: true, status: 'received',
              note: thOrigin === 'user-initiated' ? 'user-initiated thread reply' : `self-initiated thread reply (origin=${String(thOrigin ?? 'unknown')})`,
            })
            const text = `${env.subject ?? ''}\n${env.body ?? ''}`
            this.recordExchange(tid, 'in', text.length)
            const flag = env.noReply
            const legacyHit = /(无需回执|不必回|不用回|无需回复|任务完成|已收口|已收尾|收口确认|验收通过|全部关闭|无待办|no reply needed|no receipt)/i.test(text)
            // P2-12：user-initiated 线程的默认回信=结果回报类 inbound（对端回传
            // 任务结果），置 force-None——旧实现仍注入并允许模型再回执，制造
            // 无意义信封（A 收到结果→回执→B→…）且线程永不收口。显式 noReply:false
            // 视为对端明确要回执（M3 语义保留）。
            const userInitResult = thOrigin === 'user-initiated' && flag === undefined
            const noReplyWanted = flag === true || (flag === undefined && (legacyHit || userInitResult))
            if (!noReplyWanted) allNoReplyWanted = false
            else if (!forceNoneWhy) {
              forceNoneWhy = flag === true ? 'envelope noReply flag' : (userInitResult && !legacyHit ? 'user-initiated result inbound' : 'legacy completion phrasing')
            }
          }
          // 批次级 force-None：仅当整批来信都不要求回执时才置（审计 #14：批内含
          // 显式 noReply:false 时不得抑制回执）。
          if (allNoReplyWanted) {
            this._capMapSet(this._forceNone, tid, Date.now() + 10 * 60_000, STATE_CAPS.forceNone)
            console.warn('[a2a-edge-collab] force-None armed for thread ' + String(tid).slice(0, 16) + ' (' + forceNoneWhy + ')')
            this.log.event('info', 'force_none_armed', {
              threadId: String(tid), peer: String(peerDeviceId ?? ''), sessionId: String(targetSession),
              reason: String(forceNoneWhy ?? ''), ok: true, status: 'armed',
              note: `force-None armed (${forceNoneWhy})`,
            })
          } else {
            // 审计 #3：本批含显式要回执/普通请求来信 → 清除该线程旧 force-None 抑制，
            // 否则旧值会继续吞掉本次应发出的回执。
            if (this._forceNone.has(tid)) {
              this._forceNone.delete(tid)
              this.log.event('info', 'force_none_cleared', {
                threadId: String(tid), peer: String(peerDeviceId ?? ''), sessionId: String(targetSession),
                reason: 'batch wants receipt', ok: true, status: 'cleared',
                note: 'force-None cleared (batch contains a receipt-wanted envelope)',
              })
            } else {
              this._forceNone.delete(tid)
            }
            this.checkLoopGuard(tid)
          }
          // 审计 #2/#3：入站生命周期预计算——一批 N 封只计 1 轮（nudge 批次粒度）；
          // 轮次仅在本拍 prompt ack 成功后持久化（失败 seenInbox=null 重拍不重复
          // 计轮）；超 maxRounds 立即 closeThread('expired') 并跳过 nudge。
          const lifeNow = Date.now()
          let lifeEntry = readThreadEntry(tid, this.cfg, P)
          if (!lifeEntry.taskStartedAt) lifeEntry = { ...lifeEntry, taskStartedAt: new Date(lifeNow).toISOString() }
          if (!allNoReplyWanted) {
            const b = bumpIncomingRound(lifeEntry, lifeNow)
            if (b.expired && this._isContactWindowThread(tid, lifeEntry)) {
              // §12.9 豁免（2026-12-31 方案 A）：chat 线触轮次上限不收口——计数
              // 复位（有界：上限值仍由 threadCapConfig.maxRounds 驱动，触顶即复位
              // 重新计数）+ 可见日志（活线不丢、不静默、零 term- 注记）。
              lifeEntry = { ...b.entry, rounds: 0 }
              saveThreadEntry(tid, lifeEntry, P)
              this.log?.event?.('info', 'contact_thread_rounds_reset', {
                threadId: String(tid), peer: String(peerDeviceId ?? ''), ok: true, status: 'reset',
                note: 'chat line hit maxRounds — rounds counter reset, thread stays open (§12.9 常开对话线豁免)',
              })
            } else if (b.expired) {
              const reasonCode = b.reasonCode ?? 'max_rounds'
              const closed = closeThread(b.entry, 'expired', b.reason, lifeNow, reasonCode)
              const closedEntry = { ...closed.entry, annotationSentAt: closed.changed ? new Date(lifeNow).toISOString() : (closed.entry.annotationSentAt ?? null) }
              saveThreadEntry(tid, closedEntry, P)
              if (closed.changed) {
                this.emitTerminalAnnotation(tid, lifeEntry, 'expired', b.reason, { peerDeviceId, peerName }, reasonCode)
                const startedMs = Date.parse(lifeEntry.taskStartedAt ?? '') || 0
                this.log.event('info', 'thread_closed', {
                  threadId: String(tid), peer: String(peerDeviceId ?? ''), sessionId: String(targetSession),
                  state: 'expired', reasonCode, reason: b.reason,
                  durationMs: startedMs ? Math.max(0, lifeNow - startedMs) : null,
                  ok: true, status: 'expired', note: `closed expired (${reasonCode})`,
                })
              }
              console.warn(`[a2a-edge-collab] thread ${String(tid).slice(0, 16)} EXPIRED: ${b.reason}`)
              this.log.event('warn', 'thread_expired', {
                threadId: String(tid), peer: String(first?.fromDeviceId ?? ''), sessionId: String(targetSession),
                reason: b.reason, reasonCode, ok: true, status: 'expired',
                note: b.reason,
              })
              for (const { name: envName, env: envArc } of envs) {
                try {
                  if (archiveEnvelope(inboxDir(P), envName, P)) {
                    this.log.event('info', 'envelope_settled', {
                      envelopeId: String(envArc?.id ?? ''), threadId: String(tid), peer: String(envArc?.fromDeviceId ?? ''),
                      outcome: 'archived', ok: true, status: 'archived', reason: 'thread_expired',
                      note: 'envelope archived after thread expired',
                    })
                  } else {
                    this.seenInbox?.delete(envName)
                  }
                } catch { this.seenInbox?.delete(envName) }
              }
              continue
            }
            lifeEntry = b.entry
          }
          lifeEntry = clearOutstanding(lifeEntry)
          const nextLifeSaved = { ...lifeEntry, lastActivityAt: new Date(lifeNow).toISOString(), taskStartedAt: new Date(lifeNow).toISOString() }
          const digests = envs.map(({ env }) =>
            // 条目形态（2026-12-31 裁定 (a)）：【来自 <联系人>】/主题：/正文：——
            // 无「· 线程 hex」后缀，client.js parseInjectionText（:1971 正则，
            // 线程段可省）现有正则直接兼容，客户端零改动。联系人名走 contacts v2
            // 解析链（真名→我方备注→原始 from 兜底）。
            '【来自 ' + inboundPeerName(env, P) + '】'
            + (String(env.subject ?? '').trim() ? '\n主题：' + String(env.subject).trim().slice(0, 120) : '')
            // r35 可玩版③：来信全文逐字注入（2026-12-31 用户裁定「全文显示」）——
            // 不再空白折叠+800 截断；原始换行保留（逐字承诺，模型读到与窗内一致）。
            + '\n正文：' + String(env.body ?? ''))
          // 模板瘦身三令（2026-12-31 用户裁定）：旧协议教写段整段退场——
          // 「a2a_target 置 null」「```a2a 块」是裸 JSON 上屏根因（模板主动教模型
          // 写旧协议收尾块），全文零协议字样；回信指引只留 a2a_send 工具一行。
          // 按批次 noReplyWanted 派生（显式 noReply:false 不禁回信）。
          const replyClause = allNoReplyWanted
            ? (thOrigin === 'user-initiated'
              ? '这是用户发起任务的结果回报：在会话中如实展示/整理结果即可，无需向对端回信。'
              : '该线程无需回信：如实处理/整理即可。')
            : '请逐条如实处理；如需回信，调用 a2a_send 工具（target=对端联系人名，body=回复正文）；无需回信就自然语言说明即可。'
          // R4/D3：批准结论写入 prompt——旧实现只消费 verdict.action==='nudge'
          // 却丢弃 verdict.approvalId，模型不知道请求已被批准而回信拒绝执行。
          const approvalClauses = []
          const approvalVerdicts = []
          const staleVerdicts = []
          for (const { name: envName, env: envPrompt } of envs) {
            const vp = verdictByName.get(envName)
            if (!vp || !vp.approvalId || vp.action !== 'nudge') continue
            let rec = null
            try { rec = this.approvals.getApproval?.(vp.approvalId) ?? null } catch { /* ledger unreadable */ }
            // #5：await 之后重读审批账本；记录消失或非 approved 一律不得默认批准。
            if (!rec) {
              staleVerdicts.push({ envName, env: envPrompt, approvalId: String(vp.approvalId), status: 'missing' })
              continue
            }
            const decision = String(rec.status ?? '')
            if (decision !== 'approved') {
              staleVerdicts.push({ envName, env: envPrompt, approvalId: String(vp.approvalId), status: decision || 'unknown' })
              continue
            }
            const decidedAt = rec.decidedAt ?? null
            approvalVerdicts.push({ env: envPrompt, approvalId: String(vp.approvalId), decision, decidedAt })
            approvalClauses.push('- 信封 ' + String(envPrompt?.id ?? '') + ' 的请求已由用户批准（approvalId=' + String(vp.approvalId) + '，决定时间=' + String(decidedAt ?? '未知') + '，状态=approved）：请按请求内容实际执行并回信如实说明结果，不要声称未获批准。')
          }
          if (staleVerdicts.length > 0) {
            const staleNames = new Set(staleVerdicts.map((s) => s.envName))
            for (const s of staleVerdicts) {
              console.warn('[a2a-edge-collab] approval verdict stale, nudge dropped (approvalId=' + s.approvalId + ' status=' + s.status + ')')
              this.log.event('warn', 'approval_verdict_stale', {
                envelopeId: String(s.env?.id ?? ''), approvalId: s.approvalId,
                threadId: String(tid), sessionId: String(targetSession), requestId: nudgeRequestId,
                approvalStatus: s.status, reason: 'approval_not_approved', ok: false, status: 'dropped',
                note: `approval record missing/non-approved (${s.status}) — no prompt, no default approval`,
              })
              try {
                if (!archiveEnvelope(inboxDir(P), s.envName, P)) this.seenInbox?.delete(s.envName)
              } catch { this.seenInbox?.delete(s.envName) }
            }
            // 同批其余信件退回未读，下一拍按最新审批态重评；本线程不进 prompt。
            for (const { name: envName } of envs) {
              if (!staleNames.has(envName)) this.seenInbox?.delete(envName)
            }
            continue
          }
          const approvalText = approvalClauses.length ? ('\n\n审批结论（必须遵守）：\n' + approvalClauses.join('\n')) : ''
          // §12.13 + r35 真双机呈现修复②：窗内可见消息体=来信原文逐字（【来自 X】
          // +正文），不带任何协议前缀（旧「（自动触发…）」标记上屏=用户读到传话腔，
          // 2026-12-31 用户裁定否决）。闸放行判别改用时序判据（_recentPluginPrompt），
          // 不再依赖可见前缀文本。
          const promptText = digests.join('\n\n') + approvalText
          // 审计 #1：prompt 发出即在途登记（ack 前也算在途），防 20s 静默收口误杀。
          const envelopeIds = envs.map(({ env }) => String(env?.id ?? '')).filter(Boolean)
          this._inflight.set(tid, { sessionId: nudgeSession, at: lifeNow, deadline: lifeNow + 12 * 60_000 })
          if (!(this._turnTaskByRequest instanceof Map)) this._turnTaskByRequest = new Map()
          this._capMapSet(this._turnTaskByRequest, String(nudgeRequestId), { threadId: tid, sessionId: nudgeSession, requestId: String(nudgeRequestId), at: nudgeAt, kind: 'nudge' }, STATE_CAPS.turnTask)
          // r35 身份修复（主会话确解）：主路=活 agent.followup（resolveAgent 表），
          // 自定义 source {kind:<对端显示名>} → 宿主渲染 context 消息（来源名=联系
          // 人名，非真人气泡）。降路=sessionController.prompt（Remote 面 source 恒
          // {kind:'user'}，身份退化为首行【来自 X】）。
          // r35-p2 修复①：主路靠消息身份过闸（inject/followup 前逐条 _rememberPluginMsgId），
          // 不占会话令牌——旧实现主路也打令牌，20s 窗内残留会吞用户下一句直发。
          const nudgeAckFromAgent = await (async () => {
            try {
              const liveAgent = await this._resolveLiveAgent(nudgeSession)
              if (liveAgent) {
                // r35-p3 修复②（E 线投影实证：next-step 位 inject 的正文不被 followup
                // 回合 claim、不渲染，只留空回合壳——方案(e)「注入即可见」前提在宿主
                // 不成立）：**零 inject**，全部来信正文并入一条 followup（逐封
                // 「【来自 X】+正文」+ 审批结论 + 结尾一句处理指令）。正文必入账、
                // 零空回合。指令只进本机上下文，不出网不进信封。
                const wakeText = digests.join('\n\n') + approvalText + `\n\n上面是 ${peerName || '对端'} 发来的消息，请处理后决定是否回信。`
                // 把唤醒任务的稳定 requestId 放进宿主消息 source。宿主会将它带回
                // user/message.source.rpcId；聚合会话有多个活线程时可精确命中本线程，
                // 不必依赖时间窗或放宽 ambiguous 拒绝。
                const wakeMsg = this._createUserMessage([{ type: 'text', text: wakeText }], { kind: 'agent-message', rpcId: String(nudgeRequestId) })
                this._rememberPluginMsgId(wakeMsg.id)
                try {
                  const mm = this._turnTaskByRequest instanceof Map ? this._turnTaskByRequest.get(String(nudgeRequestId)) : null
                  if (mm && typeof mm === 'object') mm.wakeMsgId = String(wakeMsg.id)
                } catch { /* meta decoration best-effort */ }
                liveAgent.followup(wakeMsg)
                return { accepted: true }
              }
            } catch { /* 落 Remote prompt 降路 */ }
            return null
          })()
          // r35-p2 修复①：令牌只给降路（Remote prompt source 恒 user，闸身份判据
          // 不可用）——主路打令牌=20s 陈旧令牌吞用户下一句。
          if (!nudgeAckFromAgent) this._markPluginPrompt(nudgeSession)
          const nudgeAck = nudgeAckFromAgent ?? this.sessionController.prompt({
            requestId: nudgeRequestId,
            sessionId: nudgeSession,
            mode: 'queue',
            content: [{ type: 'text', text: promptText }],
          }, AbortSignal.timeout(60_000))
          const nudgeAckPromise = Promise.resolve(nudgeAck)
          nudgeAckPromise
            .then(async (ack) => {
              if (ack?.accepted === true) {
                // #13：注入类日志仅在 prompt ack accepted 后落盘（真正 admitted 才算
                // injected）。contact_digest_injected（scope=nudge）随名单块退场
                // （2026-12-31 瘦身令②）——preset 侧同名事件（scope=preset）保留。
                for (const av of approvalVerdicts) {
                  this.log.event('info', 'approval_verdict_injected', {
                    envelopeId: String(av.env?.id ?? ''), approvalId: av.approvalId,
                    threadId: String(tid), sessionId: String(nudgeSession), requestId: nudgeRequestId,
                    decision: av.decision, decidedAt: av.decidedAt, ok: true, status: 'injected',
                    note: `approval verdict (${av.approvalId} → ${av.decision}) injected into prompt`,
                  })
                }
                // 审计 #2：仅 ack 成功才持久化本轮（重试不重复计轮）；并防并发
                // 终态覆盖（terminal 粘性）。
                updateThreadLifecycle(tid, this.cfg, (cur) => {
                  if (isTerminal(cur)) return null
                  return {
                    ...cur,
                    rounds: nextLifeSaved.rounds,
                    state: nextLifeSaved.state,
                    outstanding: null,
                    outstandingPolls: 0,
                    unknownPolls: 0,
                    unknownSince: null,
                    lastActivityAt: nextLifeSaved.lastActivityAt,
                    taskStartedAt: nextLifeSaved.taskStartedAt,
                  }
                }, P)
                // R14 F-quiet-close-idle-peer：nudge admit 刷新活跃后确保短拍。
                try { this._kickLifecyclePoll() } catch { /* best-effort */ }
                const nudgeDurationMs = Date.now() - nudgeAt
                console.warn('[a2a-edge-collab] auto-reply nudge admitted (thread ' + String(tid).slice(0, 16) + ', ' + envs.length + ' fresh)')
                this.log.event('info', 'nudge_admitted', {
                  threadId: String(tid), peer: String(first?.fromDeviceId ?? ''), sessionId: String(nudgeSession),
                  requestId: nudgeRequestId, envelopeIds, count: envs.length,
                  durationMs: nudgeDurationMs, ok: true, status: 'admitted',
                  note: `session=${String(nudgeSession).slice(0, 20)} count=${envs.length} envelopes=${envelopeIds.join(',')}`,
                })
                this.log.event('info', 'injected_collab', {
                  threadId: String(tid), peer: String(first?.fromDeviceId ?? ''), sessionId: String(nudgeSession),
                  requestId: nudgeRequestId, envelopeIds, count: envs.length, durationMs: nudgeDurationMs, ok: true,
                  note: 'session=' + String(nudgeSession).slice(0, 20) + ' count=' + envs.length,
                })
                // F8①（2026-12-29 遍历 finding：pure-a inbox 4 封滞留）处理→归档
                // 闭环：nudge 已 admit=信件已被消费进回合，信封文件立即归档进
                // .processed——队列（待处理视图）与 inbox 未读计数随之归零，不再
                // 依赖回信/去重路径的偶然归档。归档失败诚实 warn（文件留收件箱，
                // 队列仍显示待处理=真状态，不伪造）。
                for (const { name: envName, env: envArc } of envs) {
                  const okArc = archiveEnvelope(inboxDir(P), envName, P)
                  this.log.event(okArc ? 'info' : 'warn', 'archived', { envelopeId: String(envArc?.id ?? ''), threadId: String(tid), note: okArc ? 'consumed → .processed' : 'archive failed — envelope left in inbox' })
                  if (okArc) {
                    this.log.event('info', 'envelope_settled', {
                      envelopeId: String(envArc?.id ?? ''), threadId: String(tid), peer: String(envArc?.fromDeviceId ?? ''),
                      outcome: 'archived', ok: true, status: 'archived', reason: 'nudge_consumed',
                      note: 'envelope consumed by nudge → .processed',
                    })
                  } else {
                    // #6：归档失败从 seenInbox 移除，下拍重试消费（防永久滞留在已见集）。
                    this.seenInbox?.delete(envName)
                    this.log.event('warn', 'envelope_archive_failed', {
                      envelopeId: String(envArc?.id ?? ''), threadId: String(tid), outcome: 'archived',
                      ok: false, reason: 'archive failed', note: 'nudge-consumed envelope left in inbox',
                    })
                  }
                }
                this.watchTurnDispatch(nudgeSession) // 快回合竞速补拍（同轮去重靠 dispatchTurnOnce 签名；r35 起 nudge 直航线程家会话，补拍=家会话）
                // Rev.2.10 会话报告语义（spec.md Rev.2.10 第 1 条，2026-12-29 用户
                // 裁定）：user-initiated 线程的回复过审批门后（HOLD 闸保证 nudge
                // 只在批准后 admit——此处即「过审批门后」注入点），除注入协作会话
                // 外，向置顶会话注入一条紧凑结果回报（线程主题+回复摘要）。这是
                // 「挂监听等结果并向用户汇报」的机制保证。peer-initiated 线程零
                // 播报置顶（第 2 条：直接协作会话内处理，用户看过程去智能体会话）。
                let thOrigin2 = null
                try { thOrigin2 = deriveThreadOrigin(readThreadsSafe(P)[tid]) } catch { /* ledger unreadable → treat as peer-initiated (silence) */ }
                if (thOrigin2 === 'user-initiated' && this.edgeSessionId) {
                  // r35 回报落任务的家：家会话=线程行 sessionId（联系人窗对话→联系人窗；
                  // rail 交办→rail），取不到回退 rail（_queuePinnedReport 内兜底）。
                  // 2026-12-31 P1 去重（13:48:05Z 真机实锤：同封来信 nudge + pinned_report
                  // 同刻发往同一聚合会话 → 两张「收到任务消息」卡 + 两段模型汇报）：
                  // 回报目标会话==nudgeSession 时 nudge followup 已把正文送进该会话，
                  // 不再重复投递（skip 留日志，不静默）；仅目标会话不同才照发回报。
                  const reportSid = String(readThreadsSafe(P)[tid]?.sessionId ?? '') || String(this.edgeSessionId ?? '')
                  if (reportSid && reportSid === String(nudgeSession)) {
                    this.log.event('info', 'pinned_report_skip', {
                      threadId: String(tid), peer: String(first?.fromDeviceId ?? ''), sessionId: reportSid,
                      requestId: nudgeRequestId, reason: 'same_as_nudge', ok: true, status: 'skipped',
                      note: 'report target equals nudge session — nudge followup already covers report; skip duplicate',
                    })
                  } else {
                    await this._queuePinnedReport(tid, envs, subject, { nudgeAt, trigger: 'reply', homeSessionId: reportSid || null })
                  }
                }
                // R7#1：nudge 已 admit 且本批回信已归档消费——暂缓的同线程终态标注
                // 此时可安全应用（仍有其它未消费普通信时 helper 会继续暂缓；不丢信）。
                try {
                  for (const n of listBox(inboxDir(P))) {
                    const pendingEnv = readEnvelope(inboxDir(P), n)
                    const pendingAnn = parseTerminalAnnotation(pendingEnv)
                    if (!pendingAnn) continue
                    const pendingTid = (typeof pendingEnv.threadId === 'string' && pendingEnv.threadId) ? pendingEnv.threadId : String(pendingEnv.id ?? '')
                    if (pendingTid !== tid) continue
                    // 成功或失败都从 seenInbox 移除（#6 失败重试；此前 deferredAnnNames 已在 4077 删除）
                    this._applyTerminalAnnotationFile(n, P, { env: pendingEnv, ann: pendingAnn })
                    this.seenInbox?.delete(n)
                  }
                } catch { /* best-effort — poller retries next tick */ }
                return
              }
              this._inflight.delete(tid)
              const ackReason = 'nudge not accepted'
              console.warn('[a2a-edge-collab] auto-reply nudge not accepted:', JSON.stringify(ack ?? 'null').slice(0, 160))
              this.log.event('warn', 'nudge_rejected', {
                threadId: String(tid), sessionId: String(targetSession), requestId: nudgeRequestId,
                envelopeIds, reason: ackReason, ok: false, status: 'rejected',
                durationMs: Date.now() - nudgeAt, note: `ack not accepted: ${JSON.stringify(ack ?? 'null').slice(0, 120)}`,
              })
              this.log.event('info', 'nudge_inflight_retry', {
                threadId: String(tid), sessionId: String(targetSession), requestId: nudgeRequestId,
                reason: 'nudge_rejected', ok: true, status: 'retry_scheduled',
                note: 'seenInbox reset — retry next tick',
              })
              this.seenInbox = null // retry on next tick
            })
            .catch((err) => {
              this._inflight.delete(tid)
              const reason = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)
              console.warn('[a2a-edge-collab] auto-reply nudge failed:', reason)
              this.log.event('warn', 'nudge_failed', {
                threadId: String(tid), sessionId: String(targetSession), requestId: nudgeRequestId,
                envelopeIds, reason, ok: false, status: 'failed',
                durationMs: Date.now() - nudgeAt, note: `auto-reply nudge failed: ${reason}`,
              })
              this.log.event('info', 'nudge_inflight_retry', {
                threadId: String(tid), sessionId: String(targetSession), requestId: nudgeRequestId,
                reason: 'nudge_failed', ok: true, status: 'retry_scheduled',
                note: 'seenInbox reset — retry next tick',
              })
              this.seenInbox = null // retry on next tick
            })
        } catch (err) {
          const reason = err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140)
          console.warn('[a2a-edge-collab] thread nudge failed:', reason)
          // #6：线程外异常 → 本批信封退回未读（由 seenInbox 移除），下拍重试。
          for (const { name: envName } of envs) this.seenInbox?.delete(envName)
          this.log.event('warn', 'nudge_failed', { threadId: String(tid), reason, ok: false, status: 'thread_nudge_failed', note: `thread nudge failed: ${reason}` })
        }
      }
      // R7#1：本拍 nudge/终端跳过路径可能已同步归档普通信（如终态线程 terminal_skip）；
      // 收尾再试一次暂缓的终态标注，全部消费完即关线程。
      for (const { name: annName } of pendingAnnEntries) {
        if (!deferredAnnNames.has(annName)) continue
        if (this._applyTerminalAnnotationFile(annName, P)) {
          deferredAnnNames.delete(annName)
          this.seenInbox?.delete(annName)
        }
      }
      return
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)
      console.warn('[a2a-edge-collab] auto-reply nudge failed:', reason)
      this.log.event('error', 'poll_tick_failed', { reason, ok: false, status: 'poll_failed', note: `auto-reply poll failed: ${reason}` })
    } finally {
      this._pollBusy = false
      if (this._pollWakePending) {
        this._pollWakePending = false
        setImmediate(() => { this.pollInboxNudge().catch(() => {}) })
      }
    }
  }

  /** 终态标注信封（审计 #3，lifecycle 契约）：close 时恰好发一封（schema 冻结，
   *  标记在正文；noReply=true）。无对端地址时诚实记日志不伪造发送。 */
  emitTerminalAnnotation(threadKey, entryBeforeClose, state, reason = null, peerOverride = null, reasonCode = null, annotationMeta = null) {
    try {
      const entry = entryBeforeClose ?? {}
      const po = peerOverride ?? {}
      const meta = annotationMeta ?? {}
      const peerDeviceId = po.peerDeviceId ?? entry.peerDeviceId ?? entry.outstanding?.toDeviceId ?? null
      const peerName = po.peerName ?? entry.peerName ?? entry.outstanding?.toName ?? (peerDeviceId ? contactDisplayName(peerDeviceId, this._paths) : null) ?? null
      if (!peerDeviceId) {
        this.log?.event?.('warn', 'terminal_annotation_skipped', {
          threadId: String(threadKey), state: String(state), reasonCode: reasonCode ? String(reasonCode) : null,
          reason: 'no peer device id', ok: false, status: 'skipped',
          note: 'no peer device id',
        })
        return null
      }
      const selfDeviceId = ensureState(this._paths).selfDeviceId
      const ann = buildTerminalAnnotation({
        state, reason, subjectHint: entry.subjectHint ?? null,
        approvalId: meta.approvalId ?? null,
        outcome: meta.outcome ?? null,
        reasonCode,
      })
      const id = 'term-' + randomUUID().replace(/-/g, '').slice(0, 12)
      const envelope = {
        id,
        threadId: threadKey,
        from: this._outboundFromForProfile(this.profileIdForThread(threadKey)), // 阶段 A 收尾：出站署名按绑定 profile
        fromDeviceId: selfDeviceId,
        profileId: this.profileIdForThread(threadKey),
        to: peerName ?? peerDeviceId,
        toDeviceId: peerDeviceId,
        subject: ann.subject,
        body: ann.body,
        role: 'agent',
        replyTo: null,
        attachments: [],
        noReply: true,
        ts: nowIso(),
      }
      const res = queueOutbound(envelope, String(peerDeviceId).slice(-6), this._paths)
      if (!res || res.ok === false) {
        this.log?.event?.('warn', 'terminal_annotation_failed', {
          envelopeId: id, threadId: String(threadKey), peer: String(peerDeviceId),
          state: String(state), reasonCode: reasonCode ? String(reasonCode) : null, reason: 'queue write failed',
          ok: false, status: 'failed', note: 'queue write failed',
        })
        return null
      }
      this.log?.event?.('info', 'terminal_annotation', {
        envelopeId: id, threadId: String(threadKey), peer: String(peerDeviceId),
        state: String(state), outcome: meta.outcome ? String(meta.outcome) : null,
        approvalId: meta.approvalId ? String(meta.approvalId) : null,
        reason: reason ? String(reason).slice(0, 200) : null,
        reasonCode: reasonCode ? String(reasonCode) : null, ok: true, status: 'queued',
        note: 'state=' + state + (meta.approvalId ? ' approvalId=' + String(meta.approvalId) : '') + (meta.outcome ? ' outcome=' + String(meta.outcome) : ''),
      })
      return id
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)
      console.warn('[a2a-edge-collab] terminal annotation emit failed:', reason)
      this.log?.event?.('error', 'terminal_annotation_failed', {
        threadId: String(threadKey), state: String(state), reasonCode: reasonCode ? String(reasonCode) : null,
        reason, ok: false, status: 'failed', note: `terminal annotation emit failed: ${reason}`,
      })
      return null
    }
  }

  /** B6 生命周期轮询自适应节拍：有 open 线程时短拍（≤half quietCloseMs，上限
   *  1s、下限 250ms），无 open 线程回退 20s。 */
  _lifecyclePollDelay() {
    let hasOpen = false
    try {
      const reg = readThreadsSafe(this._paths) ?? {}
      const cap = threadCapConfig(this.cfg)
      for (const raw of Object.values(reg)) {
        if (!raw || typeof raw !== 'object') continue
        if (normalizeEntry(raw, cap).state === 'open') { hasOpen = true; break }
      }
    } catch { /* unreadable ledger → idle cadence */ }
    if (!hasOpen) return 20_000
    const quietMs = resolveQuietCloseMs(this.cfg?.quietCloseMs)
    return Math.max(250, Math.min(1_000, Math.floor(quietMs / 2)))
  }

  _scheduleLifecycleTick() {
    if (this._stopping || this._lifecycleTimer || this._lifecyclePolling) return
    const delay = this._lifecyclePollDelay()
    this._lifecycleTimerDelay = delay
    this._lifecycleTimer = setTimeout(() => {
      this._lifecycleTimer = null
      this._lifecycleTimerDelay = null
      if (this._stopping) return
      this._lifecyclePolling = true
      this.pollThreadLifecycle().catch((e) => {
        const reason = String(e).slice(0, 120)
        console.warn('[a2a-edge-collab] lifecycle tick crashed:', reason)
        this.log.event('error', 'lifecycle_poll_failed', { reason, ok: false, status: 'crashed', note: 'lifecycle tick crashed: ' + reason })
      }).finally(() => {
        this._lifecyclePolling = false
        if (!this._stopping) this._scheduleLifecycleTick()
      })
    }, delay)
    this._lifecycleTimer.unref?.()
  }

  /** 活跃事件（线程新建/入站/发信）立即切短拍，不等空闲 20s 到期。 */
  _kickLifecyclePoll() {
    if (this._stopping || this._lifecyclePolling) return
    if (!this._lifecycleTimer || (this._lifecycleTimerDelay ?? 0) <= 1_000) return
    clearTimeout(this._lifecycleTimer)
    this._lifecycleTimer = null
    this._lifecycleTimerDelay = null
    this._scheduleLifecycleTick()
  }

  /** R16 性能（P1）：一轮 poll 只扫一次 outbox，返回 threadKey → 未决待发
   *  信封数（门禁只需要 >0，计数保留用于诊断/测试）。扫描内的判定口径与
   *  edge-services flushOutbox 清理口径对齐：
   *   - 命中 threadId（旧信封 threadId 为空时按 id=threadKey 归属）；
   *   - 超过 outboxTtlMs 的陈旧条目已过期（等 flush 清理），不计——过期/死信
   *     不永久阻塞收口；outboxTtlMs=0 表示禁用过期（与 edge-services 同口径）；
   *   - 已 ack（markOutboundDelivered 删 outbox）/ 撤销 / 401 终态清空的信封
   *     已不在 outbox 目录，自然不计；
   *   - 对端信任已撤销的 outbox 信封属死信（edge flush 会 purge），不计；
   *   - 读 outbox 失败 fail-open 返回空表，不因目录读错误永久挂 open。
   *  复杂度：每轮 O(E) 读文件 + O(U) 次 trust 查询（U = 唯一 toDeviceId，
   *  且只对 keyFilter 召回的线程信封查），与线程数 T 无关（旧实现 O(T×E)）。
   *  keyFilter 非空时只统计这些 threadKey 的信封（其它线程不查 trust）。
   *  toDeviceId 信任结果本轮内缓存（getTrust 每次读盘）。 */
  _pendingOutboxByThread(now = Date.now(), p = this._paths, keyFilter = null) {
    const counts = new Map()
    const ttlMs = resolveOutboxTtlMs(this.cfg)
    const trustCache = new Map()
    const isRevoked = (toId) => {
      if (!toId) return false
      if (trustCache.has(toId)) return trustCache.get(toId)
      let revoked = false
      try {
        revoked = this.edge?.pairing?.getTrust?.(toId) === 'revoked'
      } catch { /* trust lookup best-effort */ }
      trustCache.set(toId, revoked)
      return revoked
    }
    try {
      const dir = outboxDir(p)
      for (const name of listBox(dir)) {
        const env = readEnvelope(dir, name)
        if (!env) continue
        // 终态标注信封是控制面收口信号（与 localLedgerRows R5-1 同口径），
        // 不是该线程的待发内容；审批过期补发的标注不得反过来挡住静默收口。
        if (typeof env.body === 'string' && env.body.startsWith(TERMINAL_ANNOTATION_MARKER)) continue
        const tid = String(env.threadId ?? '')
        const key = tid !== '' ? tid : String(env.id ?? '')
        if (!key) continue
        if (keyFilter && !keyFilter.has(key)) continue
        const ts = Date.parse(String(env.ts ?? ''))
        if (ttlMs > 0 && Number.isFinite(ts) && (now - ts) > ttlMs) continue
        if (isRevoked(String(env.toDeviceId ?? ''))) continue
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
    } catch { /* outbox unreadable → fail-open */ }
    return counts
  }

  /** R16（2026-12-30 r16 run1 根因）：该线程在 outbox 的未决待发信封数——
   *  静默收口门禁输入。单线程查询走一次性扫描；pollThreadLifecycle 走
   *  _pendingOutboxByThread 一次扫描后查表，避免每线程重复扫盘。 */
  _pendingOutboxCountForThread(threadKey, now = Date.now(), p = this._paths) {
    const key = String(threadKey ?? '')
    if (!key) return 0
    return this._pendingOutboxByThread(now, p, new Set([key])).get(key) ?? 0
  }

  /** P0-1 线程生命周期轮询（自适应拍：有 open 线程短拍、空闲 20s；纯文件账本，无模型调用）：
   *  - 有 outstanding 的开线程：pollOutstanding 三态（peerBusy/peerUnknown/idle）
   *    + 绝对 TTL 兜底 → 过期即 closeThread('expired')；对端在线时视为 live
   *    （P3 存在性信号无 busy 细节，不把在线空闲误判成死等，交给绝对 TTL）。
   *  - 无 outstanding 的静默线程：quietCloseCheck（90s 静默）→ closeThread('done')
   *    「回执齐即收尾」；审计 #1：线程绑定会话 running 或本侧回合在途（_inflight）
   *    时一律跳过静默收口，防长回合被 20s 轮询误判 done 持久化。R16：outbox 仍有
   *    该线程待发信封（未 ack/未过期）同样跳过，防 flush 前抢跑 done。
   *  - 审计 #15：先异步收集 peerSignal/会话 running，再同步 re-read→mutate→write，
   *    消除跨 await 整文件 RMW 覆盖。
   *  终态是粘性的（closeThread 幂等，首个终态判词保留）；close 时发终态标注。
   *  返回 { closed }。 */
  /** r34-P4：线程收口+终态标注（实例级）。pollThreadLifecycle 闭包版之外的
   *  两个 agent_done 消费点（入站 nudge :5815 / 出站 block 回信 :7527）此前引用
   *  闭包局部 closeAndAnnotate = ReferenceError 被静默吞（bench 双向实证旗标
   *  到达但零收口）——统一走本方法同源收口。返回是否真的收口。 */
  _closeAndAnnotate(threadKey, entry, state, reason, peerOverride = null, reasonCode = null) {
    const now = Date.now()
    const P = this._paths
    // 0.2.18：收口瞬间把「已回报」判词持久化进台账（entry.reported）——此前只在
    // 内存集 _reportedThreads，重启后审计历史把已回报线程误显「已结束」。
    const reportedAtClose = entry.reported === true || this._reportedThreads?.has?.(String(threadKey)) === true
    const c = closeThread({ ...entry, reported: reportedAtClose }, state, reason, now, reasonCode)
    if (!c.changed) return false
    saveThreadEntry(threadKey, { ...c.entry, annotationSentAt: new Date(now).toISOString() }, P)
    this.emitTerminalAnnotation(threadKey, entry, state, reason, peerOverride, reasonCode)
    const startedMs = Date.parse(entry.taskStartedAt ?? entry.lastActivityAt ?? '') || 0
    this.log?.event?.('info', 'thread_closed', {
      threadId: String(threadKey), peer: String(entry.peerDeviceId ?? entry.outstanding?.toDeviceId ?? ''),
      sessionId: entry.sessionId ? String(entry.sessionId) : null,
      state, reasonCode: reasonCode ? String(reasonCode) : null,
      reason: reason ? String(reason).slice(0, 200) : null,
      durationMs: startedMs ? Math.max(0, now - startedMs) : null,
      ok: true, status: state, note: `closed ${state} (${reasonCode ?? 'no-code'})`,
    })
    let rawRow = null
    try { rawRow = readThreadsSafe(P)[String(threadKey)] ?? null } catch { rawRow = null }
    this._warnCloseWithoutReport(threadKey, { ...entry, origin: deriveThreadOrigin(rawRow ?? entry) }, state, reasonCode, reasonCode ?? 'lifecycle')
    return true
  }

  async pollThreadLifecycle(now = Date.now()) {
    let closed = 0
    const P = this._paths ?? null
    try {
      try { this._enforceMemoryCaps(now) } catch { /* best-effort */ }
      try { this._notifyExpiredApprovals(P) } catch { /* best-effort */ }
      const cap = threadCapConfig(this.cfg)
      const reg0 = readThreadsSafe(P)
      const openEntries = []
      for (const [threadKey, raw] of Object.entries(reg0 ?? {})) {
        if (!raw || typeof raw !== 'object') continue
        const entry = normalizeEntry(raw, cap)
        if (entry.state !== 'open') continue
        openEntries.push([threadKey, entry])
      }
      if (!openEntries.length) return { closed }
      this.log?.event?.('debug', 'lifecycle_watch', {
        ok: true, status: 'watching', count: openEntries.length,
        note: `lifecycle tick: ${openEntries.length} open thread(s)`,
      })
      // ① 异步阶段：只收集信号（不改账本）
      const signals = new Map()
      const withOutstanding = openEntries.filter(([, e]) => e.outstanding)
      await Promise.all(withOutstanding.map(async ([threadKey, entry]) => {
        const peerId = entry.outstanding.toDeviceId ?? entry.peerDeviceId ?? null
        if (!peerId) return
        try { signals.set(threadKey, await peerSignal(peerId, new Map(), this.edge ?? null)) } catch { signals.set(threadKey, null) }
      }))
      // 本侧线程会话 running 集合（list 一次；失败保守跳过静默收口）
      let runningIds = null
      if (this.sessionController?.list) {
        try {
          const lst = await this.sessionController.list({}, AbortSignal.timeout(4000))
          runningIds = new Set((Array.isArray(lst?.items) ? lst.items : [])
            .filter((r) => r?.running === true)
            .map((r) => String(r?.sessionId ?? r?.id ?? '')))
        } catch { runningIds = null }
      } else {
        runningIds = new Set()
      }
      // R3：pending 审批卡集合（threadId/threadKey 关联）——线程静默收口前必须
      // 排除仍有未决卡的线程（延迟批准走终态 skip 会把请求吞掉）。listApprovals
      // 内部先 sweepExpired：卡过 TTL 即转 expired，不再阻塞收口。
      const pendingApprovalKeys = new Set()
      try {
        const snap = this.approvals?.listApprovals?.()
        for (const card of (Array.isArray(snap?.pending) ? snap.pending : [])) {
          if (!card || card.status !== 'pending') continue
          if (typeof card.threadKey === 'string' && card.threadKey) {
            pendingApprovalKeys.add(card.threadKey)
            if (card.threadKey.startsWith('fence:')) pendingApprovalKeys.add(card.threadKey.slice(6))
          }
          if (typeof card.threadId === 'string' && card.threadId) pendingApprovalKeys.add(card.threadId)
        }
      } catch { /* approval ledger unreadable → no pending view; quiet close rules unchanged */ }
      // 审计 #2：expired/撤销等关闭卡名下信封归档（幂等）。
      try { this.archiveClosedApprovalEnvelopes() } catch { /* best-effort */ }
      // 审计 #1：inbox 仍有未消费来信的线程不得 expired/静默收口——刚批准的卡
      // 可能在 poller 下一拍消费前遇到 TTL/静默窗过期，旧实现先收口终态 →
      // poller 见 terminal 直接归档不 nudge，批准结果被吞。
      const inboxPendingThreads = new Set()
      try {
        const nowInbox = listBox(inboxDir(P))
        for (const n of nowInbox) {
          const m = readEnvelope(inboxDir(P), n)
          const k = (m && typeof m.threadId === 'string' && m.threadId) ? m.threadId : (m?.id ? String(m.id) : null)
          if (k) inboxPendingThreads.add(k)
        }
      } catch { /* unreadable inbox → no extra hold */ }
      // R16 性能（P1）：静默收口候选（open 且无 outstanding）的 outbox 未决
      // 视图本拍只扫一次，循环内查表；不按线程重复 listBox/readFile/trust。
      const quietOutboxKeys = new Set()
      for (const [threadKey, entry] of openEntries) {
        if (!entry.outstanding) quietOutboxKeys.add(String(threadKey))
      }
      const pendingOutboxByThread = quietOutboxKeys.size
        ? this._pendingOutboxByThread(now, P, quietOutboxKeys)
        : new Map()
      // ② 同步阶段：re-read 最新账本→mutate→write（期间无 await）
      const freshReg = readThreadsSafe(P)
      const closeAndAnnotate = (threadKey, entry, state, reason, peerOverride = null, reasonCode = null) => {
        // r34：委托实例级 _closeAndAnnotate（同源逻辑；保留轮询拍 closed 计数）
        if (this._closeAndAnnotate(threadKey, entry, state, reason, peerOverride, reasonCode)) { closed += 1; return true }
        return false
      }
      for (const [threadKey] of openEntries) {
        const raw = freshReg?.[threadKey]
        if (!raw || typeof raw !== 'object') continue
        let entry = normalizeEntry(raw, cap)
        if (entry.state !== 'open') continue // 并发已收口
        // §12.9 常开对话线豁免（2026-12-31 主会话裁定=方案 A）：联系人窗线程
        // （key 前缀 t-cw-*，判定见 _isContactWindowThread）不参与
        // outstanding TTL expired 收口与 quiet_close 兜底——不关线、不生成
        // term- 注记。有界性：①outstanding 到 TTL 只清挂起不关线（防永挂，
        // 下方分支如实持久化）；②轮次上限触顶走 rounds 复位+可见日志（见
        // 入站 nudge 预计算处 contact_thread_rounds_reset）；③账本行增长由
        // 使用频率自然约束，threadCapConfig 的 ttlMs/maxRounds 对任务线程照旧。
        // rail 任务线程语义零改动（本豁免只对 chat 线成立，排他由 G8② 验证）。
        if (this._isContactWindowThread(threadKey, entry)) {
          if (entry.outstanding) {
            const sig = signals.get(threadKey) ?? null
            const p = pollOutstanding(entry, now, { peerBusy: Boolean(sig?.busy || sig?.online), peerUnknown: !sig || Boolean(sig?.unknown) })
            entry = p.expired ? clearOutstanding(p.entry) : p.entry
            saveThreadEntry(threadKey, entry, P)
            if (p.expired) {
              this.log?.event?.('debug', 'contact_thread_outstanding_cleared', {
                threadId: String(threadKey), peer: String(entry.peerDeviceId ?? ''), ok: true, status: 'cleared',
                note: 'chat line outstanding TTL reached — cleared without closing (§12.9 exemption; no term annotation)',
              })
            }
          }
          continue
        }
        const sessionId = entry.sessionId ?? null
        const sessionRunning = Boolean(sessionId && runningIds && runningIds.has(String(sessionId)))
        const localBusy = this.isThreadInflight(threadKey, sessionId, now) || sessionRunning
        const hasPendingApproval = pendingApprovalKeys.has(String(threadKey))
        const hasInboxMail = inboxPendingThreads.has(String(threadKey))
        const holdClose = localBusy || hasPendingApproval || hasInboxMail
        if (entry.outstanding) {
          const sig = signals.get(threadKey) ?? null
          const p = pollOutstanding(entry, now, {
            peerBusy: Boolean(sig?.busy || sig?.online),
            peerUnknown: !sig || Boolean(sig?.unknown),
          })
          entry = p.entry
          if (p.expired && holdClose) {
            // 审计 #1：本侧在途回合 / pending 审批卡 / inbox 未消费来信不得被过期
            // 收口（延后一拍判断）——旧实现只看 localBusy，卡未批或刚批就被 expired。
            saveThreadEntry(threadKey, entry, P)
            this.log?.event?.('debug', 'lifecycle_deferred_busy', {
              threadId: String(threadKey), sessionId: sessionId ? String(sessionId) : null,
              reasonCode: p.reasonCode ?? null, reason: 'deferred_busy', ok: true, status: 'deferred',
              localBusy, pendingApproval: hasPendingApproval, inboxMail: hasInboxMail,
              note: `expiry deferred (localBusy=${localBusy} pendingApproval=${hasPendingApproval} inboxMail=${hasInboxMail})`,
            })
            continue
          }
          if (p.expired) {
            const reasonCode = p.reasonCode ?? 'ttl'
            closeAndAnnotate(threadKey, entry, 'expired', p.reason, null, reasonCode)
            console.warn(`[a2a-edge-collab] thread ${String(threadKey).slice(0, 16)} EXPIRED: ${p.reason}`)
            this.log.event('warn', 'thread_expired', {
              threadId: String(threadKey), peer: String(entry.peerDeviceId ?? ''),
              sessionId: sessionId ? String(sessionId) : null,
              reason: p.reason, reasonCode, ok: true, status: 'expired', note: p.reason,
            })
          } else {
            saveThreadEntry(threadKey, entry, P) // 持久化 poll 计数/宽限窗口
          }
          continue
        }
        // 无 outstanding：绝对 TTL 兜底 + 静默收口
        const p = pollOutstanding(entry, now, { peerBusy: false, peerUnknown: false })
        entry = p.entry
        if (p.expired && holdClose) {
          saveThreadEntry(threadKey, entry, P)
          this.log?.event?.('debug', 'lifecycle_deferred_busy', {
            threadId: String(threadKey), sessionId: sessionId ? String(sessionId) : null,
            reasonCode: p.reasonCode ?? null, reason: 'deferred_busy', ok: true, status: 'deferred',
            localBusy, pendingApproval: hasPendingApproval, inboxMail: hasInboxMail,
            note: `expiry deferred (localBusy=${localBusy} pendingApproval=${hasPendingApproval} inboxMail=${hasInboxMail})`,
          })
          continue
        }
        if (p.expired) {
          const reasonCode = p.reasonCode ?? 'ttl'
          closeAndAnnotate(threadKey, entry, 'expired', p.reason, null, reasonCode)
          console.warn(`[a2a-edge-collab] thread ${String(threadKey).slice(0, 16)} EXPIRED: ${p.reason}`)
          this.log.event('warn', 'thread_expired', {
            threadId: String(threadKey), peer: String(entry.peerDeviceId ?? ''),
            sessionId: sessionId ? String(sessionId) : null,
            reason: p.reason, reasonCode, ok: true, status: 'expired', note: p.reason,
          })
          continue
        }
        if (!localBusy && sessionId && runningIds === null) {
          // list 失败且线程绑定了会话：无法确认是否在跑，保守不静默收口
          saveThreadEntry(threadKey, entry, P)
          this.log?.event?.('debug', 'lifecycle_deferred_busy', {
            threadId: String(threadKey), sessionId: String(sessionId), reasonCode: 'session_list_failed',
            reason: 'session list unavailable', ok: true, status: 'deferred',
            note: 'runningIds unavailable — conservative defer of quiet close',
          })
          continue
        }
        const pendingOutboundCount = pendingOutboxByThread.get(String(threadKey)) ?? 0
        const q = quietCloseCheck(entry, now, {
          localBusy,
          // r34-P4：per-peer 兜底窗口（联系人覆写/全局设置/cfg 默认三级）。
          quietCloseMs: this._peerQuietCloseMs(entry.peerDeviceId),
          pendingApproval: hasPendingApproval || hasInboxMail,
          pendingOutboundCount,
        })
        if (q.close) {
          const reasonCode = q.reasonCode ?? 'quiet_close'
          // r34-P4 遥测：兜底触发计时（spec §8 quiet_close_fallback）。
          const laMs = Date.parse(entry.lastActivityAt ?? '')
          const elapsedMs = Number.isFinite(laMs) ? Math.max(0, now - laMs) : null
          if (reasonCode === 'quiet_close') {
            this.log.event('warn', 'quiet_close_fallback', {
              threadId: String(threadKey), peer: String(entry.peerDeviceId ?? ''), ok: true, status: 'fallback',
              elapsedMs, quietCloseMs: this._peerQuietCloseMs(entry.peerDeviceId),
              note: 'agent did not self-close — per-peer quiet fallback fired (telemetry for default calibration)',
            })
          }
          closeAndAnnotate(threadKey, entry, 'done', q.reason, null, reasonCode)
          console.warn(`[a2a-edge-collab] thread ${String(threadKey).slice(0, 16)} DONE: ${q.reason}`)
          this.log.event('info', 'thread_done', {
            threadId: String(threadKey), peer: String(entry.peerDeviceId ?? ''),
            sessionId: sessionId ? String(sessionId) : null,
            reason: q.reason, reasonCode, ok: true, status: 'done', note: q.reason,
          })
        }
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140)
      console.warn('[a2a-edge-collab] lifecycle poll failed:', reason)
      this.log?.event?.('error', 'lifecycle_poll_failed', { reason, ok: false, status: 'failed', note: `lifecycle poll failed: ${reason}` })
    }
    return { closed }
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
    // R6#2：boot 时基线已落盘文件名（pre-boot backlog 由 poller 处理；此后新文件由快扫唤醒）。
    try { this._inboxWatchNames = new Set(listBox(inboxDir(this._paths))) } catch { this._inboxWatchNames = null }
    if (!this._inflight) this._inflight = new Map()
    this._pipelineTimer = setInterval(() => { this.tickPipeline().catch(() => {}) }, 2000)
    this._pipelineTimer.unref?.()
    // live unread watch (real-time ruling 2026-12-12): 1.5s inbox listing —
    // independent of the session/arming state so the sidebar badge works from
    // the moment the instance boots
    this._unreadTimer = setInterval(() => { this.watchUnread().catch(() => {}) }, 1500)
    this._unreadTimer.unref?.()
  }

  async watchUnread() {
    const names = listBox(inboxDir(this._paths))
    this._unread = { total: names.length, updatedAt: nowIso() }
    // R6#2：1.5s 轻量快扫——新落盘信封若是终态标注则即时唤醒 poller
    // （数据面路径另有 onInboundActivity 即时唤醒；此路覆盖本地落盘/测试注入）。
    try {
      const prev = this._inboxWatchNames
      if (!prev) {
        this._inboxWatchNames = new Set(names)
      } else {
        let sawNew = false
        let sawAnn = false
        for (const n of names) {
          if (prev.has(n)) continue
          sawNew = true
          if (!sawAnn) {
            try {
              const env = readEnvelope(inboxDir(this._paths), n)
              if (env && parseTerminalAnnotation(env)) sawAnn = true
            } catch { /* unreadable file → poller will handle */ }
          }
        }
        this._inboxWatchNames = new Set(names)
        // R7#2：任意新落盘信封都即时唤醒 poller（非标注同样唤醒=inbound_watch）；
        // 终态标注保留旧 reason（terminal_annotation_watch）兼容既有日志断言。
        if (sawNew) this._scheduleInboxWake(sawAnn ? 'terminal_annotation_watch' : 'inbound_watch')
      }
    } catch { /* watch best-effort */ }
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
      // #11/#4：每拍裁剪内存状态表 + 清无身份旧 marker（所有 session）。
      try { this._enforceMemoryCaps() } catch { /* best-effort */ }
      try { this._pruneAllToolMarkers() } catch { /* best-effort */ }
      // R6#4：保证置顶会话事件驱动回合监听在跑（follow 可用时）。
      try { this.startTurnEventWatch() } catch { /* watcher best-effort */ }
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
      if (running && !wasRunning) {
        this._turnText = '' // fresh turn: reset capture
        // R6#1a：不再在 running 首拍无条件删 a2a_send marker——工具可能在本拍采样前
        // 已调完（15:38:32.856 / 15:41:02.774 两例）；只清理可证明属于上一回合的旧标记。
        try { await this._pruneStaleToolMarker(this.edgeSessionId) } catch { /* best-effort */ }
      }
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
            // r35：threadId 不再插序第一条（多绑定会话串线根因残余）——置 null 交
            // dispatchFromBlock 的归属解析收口（rpcId 表命中→唯一非终态行→拒）。
            let turnThreadId = null
            // R6#1b/#4：解析本轮 turnKey/rpcId（置顶用户回合 requestId 为空时取
            // user/message source.rpcId），与 a2a_send_tool 日志串链；事件驱动补拍
            // 已处理过的回合在此去重，避免双 turn_end/双 dispatch。
            const turnInfo = await this.resolveTurnInfo(this.edgeSessionId, { preferCompleted: true }).catch(() => null)
            const turnNudge = this._lookupTurnTask(this.edgeSessionId, turnInfo?.rpcId)
            const turnReport = this._resolveReportMeta(this.edgeSessionId, {
              rpcId: turnNudge?.requestId ?? turnInfo?.rpcId,
              turnKey: this._unifiedTurnKey(turnInfo, { nudgeMeta: turnNudge }),
              info: turnInfo,
            })
            const turnKey = this._unifiedTurnKey(turnInfo, { nudgeMeta: turnNudge, reportMeta: turnReport })
            const turnRpcId = turnNudge?.requestId ?? turnInfo?.rpcId ?? turnReport?.requestId ?? `turn-${Date.now().toString(36)}`
            const turnId = this._makeTurnId(turnInfo, this.edgeSessionId)
            const aliasKeys = this._turnAliases(this.edgeSessionId, { turnKey, turnId, rpcId: turnRpcId, info: turnInfo })
            const turnAlreadyHandled = this._isAnyTurnHandled(aliasKeys)
            if (!turnAlreadyHandled) this._markAnyTurnHandled(aliasKeys)
            if (!turnAlreadyHandled) {
              // #1：回报回合消费后清元数据，后续新任务不继承旧线程。
              if (turnReport) this._consumeReportMeta(turnReport)
              // R7#5：触发判定先于 threadId 回报回查（置顶会话恒 user-pinned）
              const trigger = turnThreadId ? 'nudge' : 'user-pinned'
              if (!turnThreadId && turnReport?.threadId) turnThreadId = String(turnReport.threadId)
              console.warn('[a2a-diag] turn end: sessionId=' + String(this.edgeSessionId ?? '') + ' threadId=' + String(turnThreadId ?? '') + ' rpcId=' + turnRpcId + ' turnKey=' + String(turnKey ?? '') + ' turn=' + turnId + ' stream=' + streamed.length + ' chars, final=' + turn.length + ' chars')
              this.log?.event?.('info', 'turn_end', {
                sessionId: this.edgeSessionId ? String(this.edgeSessionId) : null,
                threadId: turnThreadId, rpcId: turnRpcId, turnKey, turnId,
                trigger,
                streamChars: streamed.length, finalChars: turn.length,
                ok: true, status: 'captured',
                note: `turn end: stream=${streamed.length} final=${turn.length}`,
              })
              if (turn.trim()) {
                // P0#1：置顶会话回合必须显式带 sessionId + 回合元数据，不得丢 sessionId。
                await this.dispatchTurnOnce(turn, this.edgeSessionId, {
                  rpcId: turnRpcId, turnKey, turnId,
                  trigger,
                  threadId: turnThreadId,
                }).catch((e) => {
                  const reason = String(e?.message ?? e).slice(0, 160)
                  console.warn('[a2a-diag] dispatch threw: ' + reason)
                  this.log?.event?.('warn', 'turn_dispatch', {
                    sessionId: this.edgeSessionId ? String(this.edgeSessionId) : null, threadId: turnThreadId,
                    rpcId: turnRpcId, turnKey, turnId, reason, ok: false, status: 'dispatch_threw', note: 'dispatch threw: ' + reason,
                  })
                })
              }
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
      this._pipeDiagErr = (this._pipeDiagErr ?? 0) + 1
      if (this._pipeDiagErr <= 6) {
        console.warn('[a2a-diag] tickPipeline threw: ' + String(e?.message ?? e).slice(0, 200))
      }
      this.log?.event?.('warn', 'pipeline_tick_failed', {
        sessionId: this.edgeSessionId ? String(this.edgeSessionId) : null,
        reason: String(e?.message ?? e).slice(0, 200), count: this._pipeDiagErr,
        ok: false, status: 'failed', note: 'tickPipeline threw',
      })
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
      // R5-3：非 JSON 简写（如 `a2a_target: null` / `a2a_target: 联系人名`）按
      // 行式键值解析，不再一律误判 malformed；JSON 花括号开头仍判 malformed。
      if (!raw.startsWith('{')) {
        const short = this._parseShorthandA2a(raw)
        if (short) return short
      }
      return { target: null, body: '', malformed: raw.slice(0, 120) }
    }
  }

  /** R5-3：`a2a_target: ...` / `a2a_body: ...` 行式简写解析（非 JSON 兼容）。 */
  _parseShorthandA2a(raw) {
    const text = String(raw ?? '')
    const tm = text.match(/(?:^|\n)\s*a2a_target\s*[:=]\s*([^\n]*)/)
    if (!tm) return null
    const strip = (s) => {
      let v = String(s ?? '').trim()
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
      return v
    }
    const rawTarget = strip(tm[1])
    const isNone = rawTarget === '' || /^(null|none|nil|~|无|空|null\s*\(\s*\))$/i.test(rawTarget)
    const target = isNone ? null : rawTarget
    const bm = text.match(/(?:^|\n)\s*a2a_body\s*[:=]\s*([\s\S]*)$/)
    let body = ''
    if (bm) {
      body = String(bm[1] ?? '').trim()
      if ((body.startsWith('"') && body.endsWith('"')) || (body.startsWith("'") && body.endsWith("'"))) body = body.slice(1, -1)
      body = body.replace(/\r?\n```?$/,'').trim()
    }
    return { target, body, json: { a2a_target: target, a2a_body: body }, shorthand: true }
  }

  /** Directory resolve of an a2a_target（机制审计② A7，2026-12-24 收紧）：
   *  exact contact name/displayName → case-insensitive → deviceId / 尾片。
   *  数据源 = 联系人簿（选型 7）。 */
  resolveTarget(name) {
    const n = String(name ?? '').trim()
    if (!n) return null
    const book = readContactsSafe(this._paths)
    if (book[n]?.deviceId) return { name: contactNameOf(n, n, this._paths) || n, deviceId: book[n].deviceId }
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
    this._capMapSet(this._exchanges, threadId, ring, STATE_CAPS.exchanges)
  }

  /** Loop guard ②b（机制审计② A6，2026-12-24 重写）：不再依赖消息长度——同一
   *  线程 15 分钟窗口内自动回信轮数（out 计数）> N（默认 8，cfg.loopGuardMaxRounds
   *  / 环境变量 A2A_LOOP_GUARD_MAX_ROUNDS）即判定循环：注入一条「循环护栏触发」
   *  收敛提示 + 该线程暂停自动回信 loopGuardPauseMs（默认 30 分钟）。暂停由
   *  dispatchFromBlock 执行（outbound 抑制，与 force-None 同机制）。 */
  async checkLoopGuard(threadId) {
    if (!threadId || !this.sessionController) return
    const ring = this._exchanges.get(threadId) ?? []
    const now = Date.now()
    const recent = ring.filter((x) => now - x.at < LOOP_GUARD_WINDOW_MS)
    const outs = recent.filter((x) => x.dir === 'out').length
    const lastWarn = this._loopWarnAt.get(threadId) ?? 0
    if (outs <= loopGuardMaxRounds(this.cfg)) return
    if (now - lastWarn <= LOOP_GUARD_COOLDOWN_MS) return
    this._capMapSet(this._loopWarnAt, threadId, now, STATE_CAPS.loop)
    this._capMapSet(this._loopPause, threadId, now + loopGuardPauseMs(this.cfg), STATE_CAPS.loop)
    this._capMapSet(this._exchanges, threadId, [], STATE_CAPS.exchanges) // fresh start after convergence
    console.warn('[a2a-edge-collab] loop-guard TRIGGERED on thread ' + String(threadId).slice(0, 24)
      + ` — ${outs} auto-replies in ${Math.round(LOOP_GUARD_WINDOW_MS / 60000)}min (threshold ${loopGuardMaxRounds(this.cfg)}); convergence prompt injected, auto-reply PAUSED ${Math.round(loopGuardPauseMs(this.cfg) / 60000)}min`)
    this.log?.event?.('warn', 'loop_guard_triggered', {
      threadId: String(threadId), outCount: outs, threshold: loopGuardMaxRounds(this.cfg),
      pauseMs: loopGuardPauseMs(this.cfg), windowMs: LOOP_GUARD_WINDOW_MS, ok: true, status: 'paused',
      reason: 'auto-reply round cap exceeded',
      note: `loop-guard triggered: ${outs} out in ${Math.round(LOOP_GUARD_WINDOW_MS / 60000)}min (threshold ${loopGuardMaxRounds(this.cfg)}), paused ${Math.round(loopGuardPauseMs(this.cfg) / 60000)}min`,
    })
    // r35 可玩版②：收敛指令打发生循环的任务会话（线程绑定会话），不再打 rail——
    // 多任务并发时指令跟着任务走；线程无绑定会话则只暂停不注入。
    let guardHomeSid = null
    try { guardHomeSid = readThreadsSafe(this._paths)?.[String(threadId)]?.sessionId ?? null } catch { /* ledger unreadable */ }
    if (!guardHomeSid) return
    // r35 身份修复：主路=活 agent.followup（source {kind:'循环护栏'} → context 消息
    // 带来源名）；活 agent 取不到才降路 Remote prompt（source 恒 user）。互斥双路，
    // 不重复注入。
    // r35-p2 修复①：主路消息 id 入册（闸按身份放行）、不占会话令牌；令牌只给降路。
    const guardText = '（循环护栏触发）本线程在 15 分钟窗口内自动回信轮数超过上限，已判定为无信息互发循环。该线程的自动回信已被暂停；请立即收敛：结束当前回合且不再生成任何 a2a 回复；如确有新任务请另开新线程（新 threadId）。'
    try {
      const guardAgent = await this._resolveLiveAgent(String(guardHomeSid))
      if (guardAgent) {
        const guardMsg = this._createUserMessage([{ type: 'text', text: guardText }], { kind: '循环护栏' })
        this._rememberPluginMsgId(guardMsg.id)
        guardAgent.followup(guardMsg)
        return
      }
    } catch { /* 主路失败落降路 */ }
    this._markPluginPrompt(String(guardHomeSid)) // r35-p2：降路令牌（Remote source 恒 user）
    this.sessionController.prompt({
      requestId: `a2a-loopguard-${now}`,
      sessionId: String(guardHomeSid),
      mode: 'queue',
      content: [{ type: 'text', text: guardText }],
    }, AbortSignal.timeout(60_000)).catch(() => {})
  }

  /** Structured-output dispatcher (2026-12-12 ruling): parse the finished
   *  turn's trailing ```a2a block and EXECUTE the send decision here.
   *  a2a_target=null / unparseable / unknown target / force-None thread ⇒
   *  NOTHING is delivered. Local delivery (Rev.2.5l) = SENT 履历 + outbox
   *  待转发队列（P3 数据面投递）。 */
  async dispatchFromBlock(turnText, sessionId = null, opts = {}) {
    const ev = (level, code, fields = {}) => { try { this.log?.event?.(level, code, fields) } catch { /* logging never blocks dispatch */ } }
    const rpcId = opts?.rpcId ?? ((sessionId && this._lookupTurnTask(String(sessionId))?.requestId) || `turn-${Date.now().toString(36)}`)
    const trigger = opts?.trigger ?? ((sessionId && String(sessionId) === String(this.edgeSessionId ?? readStateSafe(this._paths).edgeSessionId ?? '')) ? 'user-pinned' : 'turn')
    const sid0 = sessionId ? String(sessionId) : null
    let blockThreadId = opts?.threadId ?? null
    if (!blockThreadId && sid0) {
      // r34-F1：归属解析收口（聚合多绑定禁插序第一条回退）。
      blockThreadId = this._resolveTurnThreadId(sid0, {
        rpcId,
        nudgeMeta: this._lookupTurnTask(sid0, rpcId),
      }).threadId
    }
    // R4/D1/D2：本回合模型已通过 a2a_send 工具真实出站 → 以工具为准，忽略同回合
    // 任何 ```a2a 块（无论有无），既不误报缺失、也不产生重复信封。
    // R6#1b/#1c：marker 绑定本轮 turnKey（缺失时解析回合事件/rpcId）；命中后保留
    // 到新回合开始（不再消费即删），保证同回合重复 dispatch 仍走 tool_sent_skip。
    let turnKey = opts?.turnKey ?? null
    let turnId = opts?.turnId ?? null
    let toolSent0 = sid0 ? this._toolSends?.get(sid0) : null
    if (toolSent0 && Date.now() - Number(toolSent0.at ?? 0) > TOOL_SEND_MARKER_TTL_MS) {
      try { this._toolSends.delete(sid0) } catch { /* best-effort */ }
      toolSent0 = null
    }
    let curInfo = null
    const markerHasNoIdentity0 = toolSent0 && !toolSent0.turnKey && !toolSent0.requestId
    if (toolSent0 && sid0 && (!turnKey || markerHasNoIdentity0)) {
      try {
        curInfo = await this.resolveTurnInfo(sid0, { preferCompleted: opts?.preferCompleted !== false })
        if (curInfo) {
          if (!turnKey) turnKey = curInfo.turnKey ?? null
          if (!turnId && curInfo.turnNo != null) turnId = this._makeTurnId(curInfo, sid0)
        }
      } catch { /* turn resolve best-effort */ }
    }
    const markerKey = toolSent0?.turnKey ?? null
    const markerRpc = toolSent0 ? (toolSent0.requestId ?? null) : null
    const markerTurnId = toolSent0?.turnId ?? null
    let toolBound = false
    if (toolSent0) {
      if (markerKey && turnKey) toolBound = String(markerKey) === String(turnKey)
      else if (markerRpc && rpcId) toolBound = String(markerRpc) === String(rpcId)
      if (!toolBound && markerRpc && rpcId && String(markerRpc) === String(rpcId)) toolBound = true
      if (!toolBound && markerTurnId && turnId && String(markerTurnId) === String(turnId)) toolBound = true
      // #4：无身份 marker（无 turnKey/requestId）才允许兜底，且必须证明属当前回合
      // （turnId 相等，或 at 落在当前回合起点之后且不超过兜底窗口）——旧实现无条件
      // toolBound=true → 下一回合真 block 回复被吞 + reply_decided 误写 queued。
      if (!toolBound && !markerKey && !markerRpc) {
        const nowMarker = Date.now()
        const markerAt = Number(toolSent0.at ?? 0)
        const started = Number(curInfo?.startedAt ?? 0)
        if (markerTurnId && turnId && String(markerTurnId) === String(turnId)) {
          toolBound = true
        } else if (markerAt > 0 && nowMarker - markerAt <= UNIDENTIFIED_MARKER_FALLBACK_MS && (!started || markerAt >= started)) {
          toolBound = true
        }
      }
    }
    if (toolSent0 && !toolBound) {
      try { this._toolSends.delete(sid0) } catch { /* best-effort */ }
    }
    if (toolBound) {
      // 保留 marker（直到新回合开始/失配/TTL）——同回合重复 dispatch/补拍仍命中。
      try { toolSent0.lastUsedAt = Date.now() } catch { /* frozen marker object → ignore */ }
      ev('debug', 'turn_dispatch', {
        sessionId: sid0, threadId: toolSent0.threadId ? String(toolSent0.threadId) : null, rpcId, turnKey, turnId, trigger,
        envelopeId: toolSent0.envelopeId, ok: true, status: 'tool_sent_skip',
        note: 'turn end after a2a_send tool outbound — block ignored (single authoritative send)',
      })
      ev('debug', 'reply_decided', {
        sessionId: sid0, threadId: toolSent0.threadId ? String(toolSent0.threadId) : null, rpcId, turnKey, turnId, trigger,
        decision: 'queued', reason: 'tool_already_sent', envelopeId: toolSent0.envelopeId,
        ok: true, status: 'queued', note: 'outbound already queued via a2a_send tool this turn',
      })
      return { ok: true, via: 'tool', envelopeId: toolSent0.envelopeId, threadId: toolSent0.threadId }
    }
    // R5-3：force-None 线程不解析 ```a2a 块、不报 malformed/missing 噪音。
    if (blockThreadId && (this._forceNone?.get(blockThreadId) ?? 0) > Date.now()) {
      ev('debug', 'turn_dispatch', {
        sessionId: sid0, threadId: String(blockThreadId), rpcId, turnKey, turnId, trigger,
        ok: true, status: 'force_none_skip', note: 'force-None thread — block parse and missing warnings skipped',
      })
      ev('debug', 'send_skipped', {
        sessionId: sid0, threadId: String(blockThreadId), rpcId, turnKey, turnId, trigger, reason: 'force_none',
        ok: true, status: 'skipped', note: 'send skipped: force_none',
      })
      return { ok: false, reason: 'force_none', skipped: true }
    }
    const parsed = this.parseA2aBlock(turnText)
    if (!parsed || (parsed.target == null && !parsed.body)) {
      const sid = sid0
      const threadIdLog = (blockThreadId ?? opts?.threadId) ? String(blockThreadId ?? opts?.threadId) : null
      if (parsed?.malformed) console.warn('[a2a-edge-collab] a2a block malformed — treated as no-send:', parsed.malformed)
      // 置顶/用户会话协议缺失检测：回合文本无 ```a2a 块（模型可能自然语言声称已发）
      const claimed = looksLikeSendClaim(turnText)
      // #12：只有声称已发才 warn；普通无块回合降为 debug，减少噪音。
      ev(claimed ? 'warn' : 'debug', 'a2a_block_missing', {
        sessionId: sid, threadId: threadIdLog,
        rpcId, turnKey, turnId, trigger, reason: parsed?.malformed ? 'malformed_block' : 'no_a2a_block',
        claimed, ok: false, status: 'missing',
        note: parsed?.malformed
          ? `a2a block malformed: ${String(parsed.malformed).slice(0, 80)}`
          : (claimed ? 'finished turn claims send but has no a2a block/outbound — nothing sent' : 'finished turn has no a2a block — nothing sent'),
      })
      if (claimed) {
        console.warn('[a2a-edge-collab] model claimed send without outbound envelope — injecting correction prompt')
        this.enqueueHallucinationGuard(sid, { rpcId, trigger, threadId: threadIdLog, turnKey })
      }
      // #12：非声称且非期待回复的回合，send_skipped 降为 debug。
      const expectedReply = trigger === 'nudge'
      ev(claimed || expectedReply ? 'info' : 'debug', 'send_skipped', {
        sessionId: sid, threadId: threadIdLog,
        rpcId, turnKey, turnId, trigger, reason: parsed?.malformed ? 'malformed_block' : 'no_a2a_block',
        ok: true, status: 'skipped', note: `send skipped: ${parsed?.malformed ? 'malformed_block' : 'no_a2a_block'}`,
      })
      ev('debug', 'reply_decided', {
        sessionId: sid, threadId: threadIdLog,
        rpcId, turnKey, turnId, trigger, decision: 'none', reason: parsed?.malformed ? 'malformed_block' : 'no_a2a_block',
        ok: false, status: 'none', claimed,
      })
      return { ok: false, reason: parsed?.malformed ? 'malformed_block' : 'no_a2a_block', claimed }
    }
    const res = await this.dispatchParsedSend(parsed, sessionId, { ...opts, threadId: blockThreadId, turnKey, turnId })
    // #11：解析到目标但发送被拒（未知目标/终态线程/重复/未授权/归属不符等）
    // 且文本声称已发送 → 同样触发幻觉纠正（任务实际未发出，不得声称已发）。
    if (res && res.ok === false && !['force_none', 'loop_guard_pause'].includes(String(res.reason ?? ''))) {
      if (looksLikeSendClaim(turnText)) {
        console.warn('[a2a-edge-collab] claimed send but dispatch rejected (' + String(res.reason ?? '') + ') — injecting correction prompt')
        this.enqueueHallucinationGuard(sid0, { rpcId, trigger, threadId: blockThreadId, turnKey })
      }
    }
    return res
  }

  /** R4/D2：幻觉防护——模型自然语言声称已发送但无工具调用/无出站信封时，
   *  回注一条可见纠正提示（要求其调用 a2a_send 或如实告知未发送）；同 session
   *  30s 去重防多路补拍重复注入。 */
  enqueueHallucinationGuard(sessionId, { rpcId = null, trigger = null, threadId = null, turnKey = null } = {}) {
    const sid = sessionId ? String(sessionId) : null
    if (!sid || !this.sessionController?.prompt) return
    const now = Date.now()
    if (!this._guardSentAt) this._guardSentAt = new Map()
    if (now - (this._guardSentAt.get(sid) ?? 0) < 30_000) return
    // #11：防护注入必须有硬上限——同 session 10min 窗内最多 3 次，且同 rpcId
    // 不重复注入；模型反复声称已发也不会无限刷纠正 prompt。
    if (!this._guardState) this._guardState = new Map()
    const GUARD_WINDOW_MS = 10 * 60_000
    const GUARD_MAX = 3
    const prev = this._guardState.get(sid)
    const st = (!prev || now - (prev.windowStart ?? 0) > GUARD_WINDOW_MS)
      ? { windowStart: now, count: 0, lastRequestId: null }
      : prev
    if (rpcId && st.lastRequestId && String(st.lastRequestId) === String(rpcId)) {
      this.log?.event?.('debug', 'a2a_hallucination_guard', {
        sessionId: sid, threadId: threadId ? String(threadId) : null,
        rpcId: rpcId ? String(rpcId) : null, trigger, ok: true, status: 'duplicate_skipped',
        note: 'same rpcId guard already injected — skipped',
      })
      return
    }
    if (st.count >= GUARD_MAX) {
      this._capMapSet(this._guardState, sid, st, STATE_CAPS.guard)
      this.log?.event?.('warn', 'a2a_hallucination_guard', {
        sessionId: sid, threadId: threadId ? String(threadId) : null,
        rpcId: rpcId ? String(rpcId) : null, turnKey: turnKey ? String(turnKey) : null, trigger, count: st.count, max: GUARD_MAX,
        reason: 'guard_loop_cap', ok: false, status: 'capped',
        note: `guard injection capped (${st.count}/${GUARD_MAX} in ${Math.round(GUARD_WINDOW_MS / 60000)}min) — stop loop`,
      })
      return
    }
    st.count += 1
    if (rpcId) st.lastRequestId = String(rpcId)
    this._capMapSet(this._guardState, sid, st, STATE_CAPS.guard)
    this._capMapSet(this._guardSentAt, sid, now, STATE_CAPS.guard)
    const requestId = `a2a-guard-${now}-${sid.slice(-6)}`
    const text = '（系统校验，必须如实处理）你上一回合的回复声称已发送/已联系外部智能体，但本回合没有调用 a2a_send 工具，也没有产生任何出站信封——任务实际上没有发出。请立即纠正：若用户要求向外部智能体发送协作任务，现在就调用 a2a_send 工具（target=联系人名称，body=完整任务正文）；确认 a2a_send 返回 ok:true 后再向用户汇报结果。若无法发送，请向用户明确说明未发送及原因，绝不能再声称已发出。'
    try {
      this.sessionController.prompt({
        requestId,
        sessionId: sid,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, AbortSignal.timeout(60_000)).then((ack) => {
        if (ack?.accepted === false) {
          this.log?.event?.('warn', 'a2a_hallucination_guard', {
            sessionId: sid, requestId, rpcId: rpcId ? String(rpcId) : null, trigger,
            ok: false, status: 'rejected', reason: 'prompt not accepted', note: 'correction prompt rejected',
          })
          return
        }
        // #13：成功日志仅在 ack accepted 之后落盘（status 保持 queued 兼容既有断言）。
        this.log?.event?.('warn', 'a2a_hallucination_guard', {
          sessionId: sid, threadId: threadId ? String(threadId) : null, requestId,
          rpcId: rpcId ? String(rpcId) : null, turnKey: turnKey ? String(turnKey) : null, trigger, ok: true, status: 'queued',
          note: 'claimed send without outbound — correction prompt queued',
        })
      }).catch((e) => {
        const reason = String(e?.message ?? e).slice(0, 140)
        this.log?.event?.('warn', 'a2a_hallucination_guard', {
          sessionId: sid, requestId, rpcId: rpcId ? String(rpcId) : null, trigger,
          ok: false, status: 'failed', reason, note: 'correction prompt failed: ' + reason,
        })
      })
    } catch (err) {
      const reason = String(err?.message ?? err).slice(0, 140)
      this.log?.event?.('warn', 'a2a_hallucination_guard', {
        sessionId: sid, requestId, rpcId: rpcId ? String(rpcId) : null, trigger,
        ok: false, status: 'failed', reason, note: 'correction prompt threw: ' + reason,
      })
    }
  }

  /** R4/D1/D2：envelope 装配/去重/生命周期唯一收口——```a2a 块与 a2a_send 工具
   *  共用同一路径（确定性信封 id/thread/origin/queued_local 全链一致）。 */
  async dispatchParsedSend(parsed, sessionId = null, opts = {}) {
    const ev = (level, code, fields = {}) => { try { this.log?.event?.(level, code, fields) } catch { /* logging never blocks dispatch */ } }
    // §12.12 不变式⑫刹车（可测循环兜底）：同线程「双方都在发信且无任何人工输入」
    // 的连续自动轮数达到 A2A_AUTO_ROUND_CAP → 强制收口 no_reply + warn auto_round_cap。
    // 人工输入（联系窗直达闸 contact-direct / 置顶 user-pinned / rpc）复位计数。
    // 判定序：闸/置顶/rpc 先复位，自动源计数——计数在发送成功后落账（失败不计）。
    {
      const trigBrake = String(opts?.trigger ?? '')
      const tidBrake = String(opts?.threadId ?? '')
      if (tidBrake) {
        if (trigBrake === 'contact-direct' || trigBrake === 'user-pinned' || trigBrake === 'rpc') {
          this._autoRoundByThread?.delete(tidBrake)
        } else {
          this._autoRoundByThread ??= new Map()
          const cur = (this._autoRoundByThread.get(tidBrake) ?? 0) + 1
          this._autoRoundByThread.set(tidBrake, cur)
          if (cur >= A2A_AUTO_ROUND_CAP) {
            try {
              const entryBrake = readThreadEntry(tidBrake, this.cfg, this._paths)
              if (entryBrake && !isTerminal(normalizeEntry(entryBrake, threadCapConfig(this.cfg)))) {
                this._closeAndAnnotate(tidBrake, entryBrake, 'done', `auto-round cap ${A2A_AUTO_ROUND_CAP} reached — no human input, force closed`, null, 'auto_round_cap')
                ev('warn', 'auto_round_cap', {
                  threadId: tidBrake, rounds: cur, cap: A2A_AUTO_ROUND_CAP, ok: true, status: 'force_closed',
                  note: 'auto-only round cap reached — thread force closed no_reply (loop brake, §12.12 inv-12)',
                })
                return { ok: false, reason: 'auto_round_cap', status: 'failed', error: '连续自动对话达上限（无人工输入），本线程已强制收口——本次发送扣留' }
              }
            } catch (eBrake) {
              ev('warn', 'auto_round_cap_err', { threadId: tidBrake, ok: false, status: 'brake_error', reason: String(eBrake?.message ?? eBrake).slice(0, 160), note: 'brake close failed — dispatch continues (diagnostics)' })
            }
          }
        }
      }
    }
    const rpcId = opts?.rpcId ?? ((sessionId && this._lookupTurnTask(String(sessionId))?.requestId) || `turn-${Date.now().toString(36)}`)
    const trigger = opts?.trigger ?? ((sessionId && String(sessionId) === String(this.edgeSessionId)) ? 'user-pinned' : 'turn')
    const turnKey = opts?.turnKey ?? null
    const turnId = opts?.turnId ?? null
    // Rev.2.7：threadId 只按 dispatch 源会话反查 threads 表（多线程会话并行
    // 时全局 _lastIncoming 会串线程）。Rev.2.10②（2026-12-29）废止 _lastIncoming
    // 回退：置顶会话（用户↔自己）发出的 a2a 块=用户发起的新任务 → 新线程
    // （下一段 recordThread 首记 origin=user-initiated）——继承旧线程会把用户
    // 任务并进对端来访线程（origin 变 peer → 置顶结果回报永不触发，实测复现）。
    let threadId = opts?.threadId ?? null
    if (!threadId && sessionId) {
      // r34-F1：归属解析收口（tool/block/rpc 同收口；聚合多绑定禁插序第一条）。
      threadId = this._resolveTurnThreadId(sessionId, {
        rpcId,
        nudgeMeta: this._lookupTurnTask(String(sessionId), rpcId),
      }).threadId
    }
    const replyDecided = (decision, reason, extra = {}) => {
      ev(decision === 'queued' ? 'info' : 'debug', 'reply_decided', {
        sessionId: sessionId ? String(sessionId) : null, threadId: threadId ? String(threadId) : null,
        rpcId, turnKey, turnId, trigger, decision, reason: reason ? String(reason) : null,
        ok: decision === 'queued', status: decision, ...extra,
      })
    }
    const sendSkipped = (reason, extra = {}) => {
      ev('info', 'send_skipped', {
        sessionId: sessionId ? String(sessionId) : null, threadId: threadId ? String(threadId) : null,
        rpcId, turnKey, turnId, trigger, reason: String(reason), ok: true, status: 'skipped', ...extra,
        note: `send skipped: ${reason}`,
      })
    }
    // r35 呈现修复①（精准防重）：echo 回合（用户原话回注触发的模型回合）的任何
    // 出站尝试一律抑制——模型把回注的原话再 a2a_send 一遍=重复信。命中即消费。
    try {
      const echoRid = this._echoRoundBySid?.get(String(sessionId ?? ''))
      if (echoRid && String(rpcId) === echoRid) {
        this._echoRoundBySid.delete(String(sessionId ?? ''))
        sendSkipped('echo_round_suppressed')
        replyDecided('suppressed', 'echo_round_suppressed')
        return { ok: false, reason: 'echo_round_suppressed' }
      }
    } catch { /* best-effort */ }
    if (parsed.target == null || !String(parsed.target).trim()) {
      if (threadId) this._capMapSet(this._exchanges, threadId, [], STATE_CAPS.exchanges) // explicit None breaks any ack chain
      console.warn('[a2a-edge-collab] reply block: a2a_target=null — nothing sent (thread ' + String(threadId ?? '∅').slice(0, 16) + ')')
      sendSkipped('target_null')
      replyDecided('none', 'target_null')
      return { ok: false, reason: 'target_null' }
    }
    // 人工直发（联系窗亲手输入，trigger='contact-direct'）不是模型自动回合：
    // guard ③ force_none 与 guard ④ loop_guard_pause 只抑制模型自动回复，不得
    // 吞用户亲手发出的消息；放行同时清掉该线程旧抑制（用户新消息=对话重开）。
    // 注意 user-pinned/nudge/rpc/turn 均为模型驱动回合，仍受两道 guard 约束。
    const humanDirect = trigger === 'contact-direct'
    // 0.2.24（根因B 修复）：模型显式调用 a2a_send 工具 = 主动决定回信/发起/追问，
    // 绝不被 force_none（结果回报防冗余回执）误杀——旧实现把工具道也一并拒掉，
    // 真实场景里交付确认回信/独立新发均被「该对话已判定无需回复」吞掉。
    // force_none 只抑制模型自动块回复（旧 ```a2a 收尾/自动回执通道）。
    const explicitToolSend = String(opts?.source ?? '') === 'tool'
    // guard ③: completion-semantics inbound envelope ⇒ outbound suppressed
    if (threadId && this._forceNone.get(threadId) > Date.now()) {
      if (humanDirect || explicitToolSend) {
        this._forceNone.delete(threadId)
        ev('info', 'force_none_cleared', {
          sessionId: sessionId ? String(sessionId) : null, threadId: String(threadId), rpcId,
          trigger, reason: humanDirect ? 'contact-direct' : 'a2a_send_tool', ok: true, status: 'cleared',
          note: humanDirect
            ? 'force-none cleared by user direct message in contact window'
            : 'force-none cleared by explicit a2a_send tool call (model decided to reply/initiate; never suppress explicit sends)',
        })
      } else {
        console.warn('[a2a-edge-collab] force-None thread ' + String(threadId).slice(0, 16) + ' — model attempted a reply, suppressed')
        this.recordExchange(threadId, 'out', parsed.body.length)
        sendSkipped('force_none')
        replyDecided('suppressed', 'force_none')
        return { ok: false, reason: 'force_none' }
      }
    }
    // guard ④ (A6): loop-guard pause on this thread ⇒ auto-reply paused
    if (threadId && this._loopPause.get(threadId) > Date.now()) {
      if (humanDirect) {
        this._loopPause.delete(threadId)
        ev('info', 'loop_guard_cleared', {
          sessionId: sessionId ? String(sessionId) : null, threadId: String(threadId), rpcId,
          trigger, reason: 'contact-direct', ok: true, status: 'cleared',
          note: 'loop-guard pause cleared by user direct message in contact window',
        })
      } else {
        console.warn('[a2a-edge-collab] loop-guard pause on thread ' + String(threadId).slice(0, 16) + ' — model attempted a reply, auto-reply suppressed')
        this.recordExchange(threadId, 'out', parsed.body.length)
        sendSkipped('loop_guard_pause')
        replyDecided('suppressed', 'loop_guard_pause')
        return { ok: false, reason: 'loop_guard_pause' }
      }
    }
    const t = this.resolveTarget(parsed.target)
    if (t && t.ambiguous) {
      // A7（机制审计② 2026-12-24）：多命中/尾片歧义 = 拒投 + 如实报歧义——
      // 旧实现静默取第一个匹配，取错人就是把消息发给错误的智能体（生产事故形态）。
      console.warn('[a2a-edge-collab] a2a_target "' + String(parsed.target).slice(0, 40) + '" is AMBIGUOUS ('
        + t.matches.map((m) => m.name).join(', ').slice(0, 120) + ') — nothing sent; use the full name or full device id')
      sendSkipped('ambiguous_target')
      replyDecided('rejected', 'ambiguous_target')
      return { ok: false, reason: 'ambiguous_target' }
    }
    if (!t) {
      console.warn('[a2a-edge-collab] a2a_target "' + String(parsed.target).slice(0, 40) + '" not in the contacts book — nothing sent')
      sendSkipped('unknown_target')
      replyDecided('rejected', 'unknown_target', { targetDeviceId: null })
      return { ok: false, reason: 'unknown_target' }
    }
    const body = String(parsed.body ?? '')
    if (!body.trim()) { console.warn('[a2a-edge-collab] a2a_body empty — nothing sent'); sendSkipped('empty_body'); replyDecided('rejected', 'empty_body', { targetDeviceId: String(t.deviceId) }); return { ok: false, reason: 'empty_body' } }
    if (body.length > 1_000_000) { console.warn('[a2a-edge-collab] a2a_body over 1MB — nothing sent'); sendSkipped('body_too_large'); replyDecided('rejected', 'body_too_large', { targetDeviceId: String(t.deviceId) }); return { ok: false, reason: 'body_too_large' } }
    // #4：信任态收口——pairing 服务可用时目标必须为 authorized（revoked/unverified/
    // 未知一律拒投，不写 outbox）。edgeServices:false 的离线/单测场景无 pairing，放行。
    if (typeof this.edge?.pairing?.getTrust === 'function') {
      let trust = null
      try { trust = this.edge.pairing.getTrust(String(t.deviceId)) } catch { trust = null }
      const trustState = (typeof trust === 'string' && trust) ? trust : 'unknown'
      if (trustState !== 'authorized') {
        const why = trustState === 'revoked' ? 'revoked' : (trustState === 'unknown' ? 'unknown' : 'not authorized')
        console.warn('[a2a-edge-collab] target "' + String(t.name).slice(0, 40) + '" trust=' + trustState + ' (' + why + ') — nothing sent')
        sendSkipped('untrusted_target', { trust: trustState, targetDeviceId: String(t.deviceId) })
        replyDecided('rejected', 'untrusted_target', { targetDeviceId: String(t.deviceId), trust: trustState })
        return { ok: false, reason: 'untrusted_target', trust: trustState }
      }
    }
    // r35 可玩版①：非 rail 会话无归属（表不中+无唯一非终态行）→ 拒发（不新开
    // 线程——终态/过期线程会话的回信此前会 recordThread 新线程绕过终态拒绝）。
    // rail 会话豁免：置顶发起=用户交办新任务（Rev.2.10② origin=user-initiated）。
    // 位置在目标/信任校验之后：target 未知/信任拒绝优先报，归属拒绝殿后。
    if (!threadId && sessionId && String(sessionId) !== String(this.edgeSessionId ?? '')) {
      console.warn('[a2a-edge-collab] send REJECTED: session ' + String(sessionId).slice(0, 24) + ' has no bound non-terminal thread — thread_unbound')
      sendSkipped('thread_unbound')
      replyDecided('rejected', 'thread_unbound')
      return { ok: false, reason: 'thread_unbound' }
    }
    // #10：线程目标归属校验——绑定线程已有联系人时，不得向另一个联系人发信。
    if (threadId) {
      let curThread = null
      try { curThread = readThreadEntry(threadId, this.cfg, this._paths) } catch { curThread = null }
      const boundPeer = curThread?.peerDeviceId ?? curThread?.outstanding?.toDeviceId ?? null
      if (boundPeer && String(boundPeer) !== String(t.deviceId)) {
        console.warn('[a2a-edge-collab] thread ' + String(threadId).slice(0, 16) + ' belongs to ' + String(boundPeer).slice(-6) + ' but target is ' + String(t.deviceId).slice(-6) + ' — nothing sent')
        sendSkipped('thread_target_mismatch', { targetDeviceId: String(t.deviceId), threadPeerDeviceId: String(boundPeer) })
        replyDecided('rejected', 'thread_target_mismatch', { targetDeviceId: String(t.deviceId) })
        return { ok: false, reason: 'thread_target_mismatch' }
      }
    }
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
      sendSkipped('duplicate_reply')
      replyDecided('suppressed', 'duplicate_reply', { targetDeviceId: String(t.deviceId) })
      return { ok: false, reason: 'duplicate_reply' }
    }
    // #3：出站签名仅在 queueOutbound 成功后落账（写失败可重试，不被 60s 闸误吞）。
    const selfDeviceId = ensureState(this._paths).selfDeviceId
    const thread = threadId ?? Math.random().toString(16).slice(2, 10)
    // Rev.2.10①（2026-12-29 用户裁定）：置顶会话/发起入口发出的【新线程】outbound
    // 在此首记 origin=user-initiated（threadSend 工具路径已在同款记录；本路径是
    // 置顶会话用户对话的直接发送口——漏记会让线程被对端回信标成 peer-initiated，
    // 置顶结果回报永不触发）。已有线程（threadId 反查命中）不动既有 origin。
    const subject = (String(parsed.json?.a2a_subject ?? '') || body.split('\n')[0].slice(0, 80) || 'Re: (continuation)').slice(0, 200)
    if (!threadId) {
      recordThread(thread, null, 'self', selfDeviceId, subject, { peerDeviceId: t.deviceId, peerName: t.name }, this._paths)
      // R5-4：新线程写回 threadId（reply_decided / 返回 / 后续日志不再是 null）。
      threadId = thread
      try { this._kickLifecyclePoll() } catch { /* best-effort */ }
    }
    // 审计 #3：终态线程禁止再发信（显式拒绝日志；不许静默发信后回信被归档）
    if (threadId) {
      const cur = readThreadEntry(threadId, this.cfg, this._paths)
      if (isTerminal(cur)) {
        console.warn(`[a2a-edge-collab] send REJECTED: thread ${String(threadId).slice(0, 16)} is terminal (${cur.state}) — a2a reply suppressed; start a new thread`)
        this.log.event('warn', 'terminal_send_rejected', {
          threadId: String(threadId), peer: String(t.deviceId ?? ''), status: cur.state, ok: false,
          reason: 'terminal_thread', reasonCode: cur.closedReasonCode ?? cur.state,
          note: 'state=' + cur.state + ' — reply dropped explicitly',
        })
        sendSkipped('terminal_thread')
        replyDecided('rejected', 'terminal_thread', { targetDeviceId: String(t.deviceId) })
        return { ok: false, reason: 'terminal_thread' }
      }
    }
    const id = 'm-' + randomUUID().replace(/-/g, '').slice(0, 12) // m6: CSPRNG（对齐审批 id 纪律）
    // P0-3：a2a 块显式声明例外旗（a2a_<flag>: true 或 a2a_exception_flags:[...]）
    // 与附件（a2a_attachments）→ 信封顶层字段 → metadata.a2a 透传 → 对端入站落盘
    // → 审批门按例外清单出卡（E3/G6）。仅允许配置清单内的旗名（resolver 已做
    // 白名单/保留键拒绝；审计 #13 同时把旗展开在身份字段之前，防覆盖）。
    const allowedFlags = exceptionFlagsOf(this.cfg)
    const declaredFlags = []
    for (const f of allowedFlags) {
      if (parsed.json?.[`a2a_${f}`] === true || parsed.json?.[f] === true) declaredFlags.push(f)
    }
    if (Array.isArray(parsed.json?.a2a_exception_flags)) {
      for (const f of parsed.json.a2a_exception_flags) {
        const name = String(f)
        if (allowedFlags.includes(name) && !declaredFlags.includes(name)) declaredFlags.push(name)
      }
    }
    const declaredAttachments = sanitizeAttachments(
      Array.isArray(parsed.json?.a2a_attachments)
        ? parsed.json.a2a_attachments
        : (Array.isArray(parsed.json?.attachments) ? parsed.json.attachments : []),
    )
    const envelope = {
      ...Object.fromEntries(declaredFlags.map((f) => [f, true])),
      id,
      threadId: thread,
      from: this._outboundFromForProfile(threadId ? this.profileIdForThread(threadId) : this.profileIdForSession(sessionId)),
      fromDeviceId: selfDeviceId,
      profileId: threadId ? this.profileIdForThread(threadId) : this.profileIdForSession(sessionId),
      to: t.name,
      toDeviceId: t.deviceId,
      subject,
      body,
      // A6/A11（2026-12-24）：模型在 a2a 块里显式声明 a2a_no_reply: true → 信封
      // 携带 noReply 标志，对端循环护栏以字段为准（不再猜正文文案）。
      // R3/P2-12：三态——显式 false 也透传（对端明确要回执），未声明不写字段。
      ...(parsed.json?.a2a_no_reply === true ? { noReply: true } : (parsed.json?.a2a_no_reply === false ? { noReply: false } : {})),
      // r34-P4（spec 003 §4）：模型自主收尾旗标——a2a_done:true 随信透传，
      // 对端入站据此把线程标记 done(peer agent_done)；protoVer 零变更（信封
      // 顶层可选字段，旧对端忽略）。
      ...(parsed.json?.a2a_done === true ? { agentDone: true, ...(parsed.json?.a2a_done_reason ? { agentDoneReason: String(parsed.json.a2a_done_reason).slice(0, 60) } : {}) } : {}),
      attachments: declaredAttachments,
      ts: nowIso(),
    }
    // 授权收口（§2.6 #3）：自动回信是审批闸放行后的执行段——闸未放行的信封
    // 到不了这里（poller hold），此处不再散布第二处权限判断。
    let res = null
    try {
      res = queueOutbound(envelope, String(t.deviceId).slice(-6), this._paths)
    } catch (err) {
      res = { ok: false, reason: String(err?.message ?? err).slice(0, 120) }
    }
    if (!res || res.ok === false) {
      console.warn('[a2a-edge-collab] block reply write failed (id ' + id + ')')
      ev('error', 'reply_decided', {
        sessionId: sessionId ? String(sessionId) : null, threadId: String(thread), rpcId, trigger,
        decision: 'failed', reason: 'queue_write_failed', targetDeviceId: String(t.deviceId),
        envelopeId: id, ok: false, status: 'failed',
      })
      sendSkipped('queue_write_failed')
      return { ok: false, reason: 'queue_write_failed' }
    }
    this._capMapSet(this._outboundSigs, dupKey, nowMs, STATE_CAPS.outboundSigs)
    // r34-P4：自主收尾——本侧 done 旗标随信出站后，本地线程立即终态
    // （reasonCode=agent_done；日志 thread_done + agent_done_sent 遥测）。
    if (envelope.agentDone === true && threadId) {
      try {
        const entryNow = readThreadEntry(threadId, this.cfg, P)
        if (entryNow && !isTerminal(entryNow)) {
          this._closeAndAnnotate(threadId, entryNow, 'done', 'agent declared completion (a2a_done) — thread closed by the agent itself', null, 'agent_done')
          this.log.event('info', 'agent_done_sent', {
            threadId: String(threadId), peer: String(t.deviceId ?? ''), ok: true, status: 'closed',
            note: 'self-side agent_done: thread closed on outbound completion flag',
          })
        }
      } catch (err) {
        this.log.event('warn', 'agent_done_sent', { threadId: String(threadId ?? ''), ok: false, reason: String(err?.message ?? err).slice(0, 100), note: 'agent_done close failed — quiet_close fallback remains' })
      }
    }
    // 审计 #3：新出站清除该线程旧 force-None 抑制。
    if (threadId && this._forceNone.has(threadId)) {
      this._forceNone.delete(threadId)
      ev('info', 'force_none_cleared', {
        threadId: String(threadId), peer: String(t.deviceId ?? ''), sessionId: sessionId ? String(sessionId) : null,
        reason: 'new outbound', ok: true, status: 'cleared',
        note: 'force-None cleared by new outbound envelope',
      })
    } else if (threadId) {
      this._forceNone.delete(threadId)
    }
    // P0-1：发信挂 outstanding（同一线程后续回执清除；超时/TTL 收口）。
    // D2/P2-12：仅 self-initiated 线程（我方期待对方回复）挂；peer-initiated 线程
    // 回信=应答方回信，对方默认不回执——清 outstanding+刷新活跃，静默收口 done
    // （旧实现无条件 arm：回信后无回执 → 常驻 10min TTL → expired）。
    updateThreadLifecycle(thread, this.cfg, (entry) => {
      if (isTerminal(entry)) return null
      if (entry.initiator !== 'self') return settleResponderEntry(entry)
      return armOutstanding(entry, { messageId: id, toDeviceId: t.deviceId, toName: t.name })
    }, this._paths)
    // R14 F-quiet-close-idle-peer：新出站/应答活跃后立即切短生命周期拍
    // （空线程新建分支已 kick；此处覆盖既有 open 线程的 outstanding 挂起/刷新）。
    try { this._kickLifecyclePoll() } catch { /* best-effort */ }
    console.warn('[a2a-edge-collab] block reply QUEUED id=' + id + ' → ' + t.name + ' (' + String(t.deviceId).slice(-6) + '), thread=' + String(thread).slice(0, 16) + ', ' + body.length + ' chars (outbox pending forward; P3 data plane delivers)')
    const parentEnvelopeId = (threadId && this._lastIncoming?.threadId === threadId) ? (this._lastIncoming?.envelopeId ?? null) : null
    this.log.event('info', 'queued_local', {
      envelopeId: id, threadId: String(thread), peer: String(t.deviceId ?? ''),
      parentEnvelopeId, sessionId: sessionId ? String(sessionId) : null, rpcId, turnKey, turnId, trigger,
      flags: declaredFlags, attachmentsCount: declaredAttachments.length,
      ok: true, status: 'queued',
      note: 'to=' + String(t.name ?? '') + (declaredFlags.length ? ' flags=' + declaredFlags.join(',') : '') + ` trigger=${trigger}`,
    })
    replyDecided('queued', null, { targetDeviceId: String(t.deviceId), envelopeId: id })
    this.recordExchange(thread, 'out', body.length)
    this.checkLoopGuard(thread)
    // 回执人话（§12A 可读会话 2026-12-31）：默认层一句中文，无英文状态值、无裸 id
    // （envelopeId/threadId 仍在结构化字段，展开层原生可查）。
    const receiptText = '已把「' + String(body ?? '').slice(0, 40).replace(/\s+/g, ' ') + (String(body ?? '').length > 40 ? '…' : '') + '」发给「' + String(t.name) + '」，对方收到后会给出答复。'
    return { ok: true, envelopeId: id, threadId: thread, targetDeviceId: String(t.deviceId), targetName: t.name, text: receiptText }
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
      mkdirSync(dirname(pipelineFile(this._paths)), { recursive: true })
      writeFileSync(pipelineFile(this._paths), JSON.stringify({ ...this._pipeline, history: (this._pipeline?.history ?? []).slice(-8) }, null, 2))
    } catch { /* mirror is best-effort */ }
  }

  async stop() {
    this._stopping = true
    this._agentModules?.activation?.stopLocalHeartbeat?.({ release: true })
    // 工作区信息工具 disposer（2026-12-30 工作区新语义 B）：与 preset disposer 同
    // 口径——释放失败不阻塞 stop，只 warn。
    const wsInfoDispose = this._wsInfoToolDispose
    this._wsInfoToolDispose = null
    if (typeof wsInfoDispose === 'function') {
      try { await Promise.resolve(wsInfoDispose()) } catch (err) {
        const reason = String(err?.message ?? err).slice(0, 140)
        console.warn('[a2a-edge-collab] workspace info tool dispose failed:', reason)
        try { this.log?.event?.('warn', 'workspace_info_tool', { ok: false, status: 'dispose_failed', reason, note: 'workspace info tool unregister failed' }) } catch { /* logging never blocks stop */ }
      }
    }
    const presetDispose = this._presetDispose
    this._presetDispose = null
    if (typeof presetDispose === 'function') {
      try { await Promise.resolve(presetDispose()) } catch (err) {
        const reason = String(err?.message ?? err).slice(0, 140)
        console.warn('[a2a-edge-collab] preset dispose failed:', reason)
        try { this.log?.event?.('warn', 'preset_dispose_failed', { ok: false, status: 'failed', reason, note: 'agent preset unregister failed' }) } catch { /* logging never blocks stop */ }
      }
    }
    clearInterval(this.autoReplyTimer)
    clearTimeout(this._lifecycleTimer)
    this._lifecycleTimer = null
    this._lifecycleTimerDelay = null
    this._lifecyclePolling = false
    clearInterval(this._pipelineTimer)
    clearInterval(this._unreadTimer)
    clearInterval(this._rowGuardTimer)
    if (this._inboxWakeTimer) { clearTimeout(this._inboxWakeTimer); this._inboxWakeTimer = null }
    if (this._turnWatchRetry) { clearTimeout(this._turnWatchRetry); this._turnWatchRetry = null }
    try { this._turnWatch?.ctrl?.abort?.() } catch { /* best-effort */ }
    this._turnWatch = null
    try { this._turnEventDispose?.() } catch { /* best-effort */ }
    this._turnEventDispose = null
    this._turnEventSid = null
    try { this._presetGuardDispose?.() } catch { /* best-effort */ }
    this._presetGuardDispose = null
    this._presetHealInFlight?.clear()
    try { this._isolationGuardDispose?.() } catch { /* best-effort */ }
    this._isolationGuardDispose = null
    const gateWasArmed = this._contactGateDispose != null
    try { this._contactGateDispose?.() } catch { /* best-effort */ }
    this._contactGateDispose = null
    if (!gateWasArmed) {
      // 真话纪律（2026-12-31 根因批）：闸整个生命周期从未挂上（ctx.on 缺失/注册抛错），
      // stop 时如实补一条 error——日志不得留下「默认正常」的假象。
      this.log?.event?.('error', 'contact_gate_failed', { ok: false, status: 'never_armed', note: 'contact gate was never armed during this session (registration missing or failed at start)' })
    }
    this._inflight?.clear()
    this._followAbort?.abort()
    clearPresetHostBridge(this)
    try { this.edge?.stop() } catch { /* stop is idempotent; never breaks shutdown */ }
  }
}

export default A2AEdgeCollabPlugin

