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

/** 对端显示名回退链（审计 #17）：台账 peerName → 联系人簿。 */
function peerNameFor(entry, peerDeviceId, p = null) {
  return entry?.peerName ?? contactDisplayName(peerDeviceId, p) ?? null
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
			displayName: displayNameOf(this.cfg),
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
			const label = displayNameOf(this.cfg)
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
	async threadSend(deviceId, threadKey, body, displayName = null) {
		if (typeof deviceId !== 'string' || deviceId.length < 8) throw new Error(`threadSend: deviceId '${String(deviceId).slice(0, 40)}' is malformed — pick a contact from directory()`)
		const text = String(body ?? '').trim()
		if (!text) throw new Error('threadSend: body is empty — type a message before sending')
		if (text.length > 8000) throw new Error('threadSend: body exceeds 8000 chars')
		const P = this.host?._paths ?? null
		const st = ensureState(P)
		const selfDeviceId = st.selfDeviceId
		const key = String(threadKey ?? '').trim()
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
			from: displayNameOf(this.cfg),
			fromDeviceId: selfDeviceId,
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
			items.push({
				threadKey,
				subject: entry.subjectHint ?? (agg?.lastRow?.subject ? String(agg.lastRow.subject).slice(0, 80) : threadKey),
				source,
				peerDeviceId: peerDeviceId ?? null,
				peerName: peerName ?? null,
				sessionId: entry.sessionId ?? null,
				state: entry.state,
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
		const threadStateOf = (tk) => {
			const e = threadEntries.get(String(tk ?? ''))
			return (e && isTerminal(e)) ? e.state : 'open'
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
			return String(t.subjectHint ?? '') || (t.sessionId ? '协作会话 ' + String(t.sessionId).slice(8, 20) : null)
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
  inboundSigs: 500,
  outboundSigs: 2000,
  presetInjected: 500,
}
// #4 无身份 a2a_send marker 兜底窗口：仅当前回合（at 判定）可压制 block。
const UNIDENTIFIED_MARKER_FALLBACK_MS = 30_000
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
    // 路径状态挂实例（this._paths）——同进程多实例各自隔离，不再用模块级覆盖。
    this._paths = resolvePaths(cfg)
    this._bootAt = Date.now()
    if (this._paths.dataDirOverride) {
      mkdirSync(this._paths.dataDirOverride, { recursive: true })
      console.warn('[a2a-edge-collab] dataDir override active: ' + this._paths.dataDirOverride)
    }
    // 分级日志（2026-12-29 日志系统单）：实例级 logger，生命周期/决策点结构化
    // 事件走 this.log.event(...)；服务类经 this 引用（this.host.log）取用。
    this.log = makeInstanceLogger(cfg, this._paths)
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
      actor: displayNameOf(cfg),
      note: 'plugin constructed',
      pluginVer: PLUGIN_VERSION,
      selfDeviceId: ensureState(this._paths).selfDeviceId,
      displayName: displayNameOf(cfg),
      dataDir: baseDir(this._paths),
      logLevel: this.log.getLevel?.() ?? String(cfg.logLevel ?? 'info'),
    })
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
    this._lastNudgeMeta = null // { threadId, sessionId, requestId, at } — 供 turn_dispatch/rpcId 串联
    // R7#5：置顶会话回报回合元数据（threadId 回查，turn_end 恒带 threadId）
    // #1：按 requestId 存表；对应回合消费后清空，非回报回合不继承旧线程。
    this._reportMetas = new Map() // requestId → { threadId, sessionId, requestId, at }
    this._lastReportMeta = null // { threadId, sessionId, requestId, at }（最近未消费回报，兼容旧读取）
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
        },
      }, {
        home: userHome,
        log: this.log ?? null,
        selfDeviceId: () => ensureState(this._paths).selfDeviceId,
        displayName: () => this._selfNameOverride() ?? displayNameOf(this.cfg), // r34-P2：运行期改名（announce 原生可变面）
        seedContact: (id, dn) => seedContact(id, dn, this._paths),
        contactsBook: () => readContactsSafe(this._paths),
        readEnvelope,
        envelopeDirs: () => [inboxDir(this._paths), processedDir(this._paths), sentDir(this._paths), outboxDir(this._paths)],
        writeInboundEnvelope: (env) => writeEnvelope(inboxDir(this._paths), `${String(env.fromDeviceId).slice(-6)}-${env.id}.json`, env),
        onInboundActivity: (deviceId, env) => {
          try { seedContact(deviceId, env?.from ?? null, this._paths) } catch { /* best-effort */ }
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
          const r = this.approvals.createPairingCard(payload)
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
        return buildWorkspaceInfo({ root, list: args?.list === true, limit: args?.limit, displayName: displayNameOf(plugin.cfg) })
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

  /** R4/D1/D2：preset 作用域 dynamic runtime context 文本（置顶+协作线程均可见）。 */
  buildPresetRuntimeContext({ sessionId = null, scope = 'preset:edge-collab-agent' } = {}) {
    const digest = this.buildContactDigest()
    this.notePresetContextInjected({ sessionId, count: digest.count, version: digest.version, scope })
    const text = [
      '【对外协作运行时上下文】',
      '本设备显示名：' + displayNameOf(this.cfg),
      digest.text,
      '',
      '【协作发送协议（必须遵守）】',
      '- 向其他智能体发起协作任务、发送消息或回信：必须调用工具 a2a_send（参数 target=上方联系人名称或设备尾号，body=完整、自包含的正文；可选 subject、no_reply、例外旗 high_risk_op/destructive/outside_workspace_data 或 exception_flags）。',
      '- 只有 a2a_send 返回 ok:true 才算发送成功。未调用工具、工具返回失败或被拒绝时，绝对不能向用户或对端声称“已发送/已发出/已联系/正在等待回复”，必须如实说明未发送及原因。',
      '- 用户询问“有哪些联系人/谁能协作”时：依据上方联系人簿如实回答（名称、信任态、是否可协作）；需要最新清单可调用只读工具 a2a_contacts_list。',
      '- 不得用 read/write/edit 读写 a2a-contacts.json 或其它账本文件来代替协作发送或获取联系人（它们是插件内部真源，可能过期或泄露内部结构）。',
      '- ```a2a 代码块仅用于兼容自动线程回信；有 a2a_send 工具时优先用工具，不要用两种方式重复发送同一条消息。',
      '- 协作线程无人值守：禁止向用户提问、禁止停下等待答复；信息不足时按现有内容给出最佳结果或明确说明无法完成。',
    ].join('\n')
    return { text, contactCount: digest.count, contactsVersion: digest.version }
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
  async presetSendFromTool({ sessionId = null, args = {} } = {}) {
    const input = (args && typeof args === 'object') ? args : {}
    const target = String(input.target ?? '').trim()
    const body = String(input.body ?? '')
    if (!target) return { ok: false, error: 'target 必填：请填写联系人名称（见联系人簿）或设备尾号' }
    if (!body.trim()) return { ok: false, error: 'body 必填：请填写完整的协作任务/消息正文' }
    if (body.length > 1_000_000) return { ok: false, error: 'body 超过 1MB 上限' }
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
    // r34-F1：工具道同样走归属解析收口（nudge 元数据→唯一绑定；聚合多绑定
    // 不再插序第一条——串线根因）。
    const nudgeMetaEarly = (sid && this._lastNudgeMeta?.sessionId === sid && (Date.now() - (this._lastNudgeMeta.at ?? 0) < 15 * 60_000)) ? this._lastNudgeMeta : null
    let boundThread = sid ? this._resolveTurnThreadId(sid, { nudgeMeta: nudgeMetaEarly }).threadId : null
    const pinnedId = this.edgeSessionId || readStateSafe(this._paths).edgeSessionId || null
    const isPinned = sid && String(sid) === String(pinnedId)
    const trigger = isPinned ? 'user-pinned' : (boundThread ? 'nudge' : 'rpc')
    const nudgeMeta = (sid && this._lastNudgeMeta?.sessionId === sid && (Date.now() - (this._lastNudgeMeta.at ?? 0) < 15 * 60_000)) ? this._lastNudgeMeta : null
    // R6#1b：把工具出站绑定到「本轮」——置顶 user-pinned 回合 requestId 为空时，
    // 从会话事件流取稳定 turnKey（user/message source.rpcId 或 turn/start 序号），
    // 并贯穿 a2a_send_tool / turn_end / turn_dispatch / queued_local。
    const turnInfo = sid ? await this.resolveTurnInfo(sid, { preferCompleted: false }).catch(() => null) : null
    const rpcId = nudgeMeta?.requestId ?? turnInfo?.rpcId ?? `tool-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`
    const turnKey = turnInfo?.turnKey ?? (nudgeMeta?.requestId ? `rpc:${nudgeMeta.requestId}` : null)
    const turnId = this._makeTurnId(turnInfo, sid)
    let res = null
    try {
      res = await this.dispatchParsedSend({ target, body, json, source: 'tool' }, sid, { rpcId, trigger, threadId: boundThread, source: 'tool', turnKey, turnId })
    } catch (err) {
      const reason = String(err?.message ?? err).slice(0, 200)
      this.log.event('error', 'a2a_send_tool', { sessionId: sid, rpcId, turnKey, turnId, trigger, reason, ok: false, status: 'failed', note: `a2a_send tool threw: ${reason}` })
      return { ok: false, error: reason }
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
      else if (reason === 'force_none') error = '该线程无需回信（noReply 抑制），未发送'
      else if (reason === 'loop_guard_pause') error = '循环护栏暂停中，未发送'
      else if (reason === 'terminal_thread') error = '该线程已收口（终态），不能再发送；请新开线程'
      else if (reason === 'duplicate_reply') error = '60 秒内相同内容已发送过，本次重复已抑制'
      else if (reason === 'empty_body') error = 'body 为空'
      return { ok: false, error, status: 'failed' }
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
    return { ok: true, envelopeId: res.envelopeId, threadId: res.threadId, target: res.targetName ?? target, status: 'queued' }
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
  startIsolationGuardWatch() {
    if (this._isolationGuardDispose || typeof this.ctx?.on !== 'function') return
    try {
      const returned = this.ctx.on('tools/pre-execute', (exec, next) => this.isolationGateDecision(exec, next))
      let dispose = null
      if (typeof returned === 'function') dispose = returned
      else if (returned && typeof returned.dispose === 'function') dispose = () => returned.dispose()
      if (dispose) this._isolationGuardDispose = dispose
      this.log.event('info', 'isolation_guard_armed', {
        ok: Boolean(dispose), status: dispose ? 'armed' : 'unavailable',
        note: dispose ? 'tools/pre-execute isolation guard armed (edge sessions only)' : 'waterfall registration returned no disposer',
      })
    } catch (err) {
      const reason = String(err?.message ?? err).slice(0, 140)
      console.warn('[a2a-edge-collab] isolation guard registration failed:', reason)
      this.log.event('warn', 'isolation_guard_armed', { ok: false, status: 'failed', reason, note: 'tools/pre-execute registration threw: ' + reason })
    }
  }

  /** 工具执行前围栏判定（仅 edge 会话）。返回宿主 tools/pre-execute 决策：
   *  {kind:'deny', reason} 或 next()。规则序：
   *  ①带 sandbox_permissions/justification 的任何调用（P0-1 升格链关闭）；
   *  ②read/read_image 目标不在白名单（P1-1：对外工作区 + 随信附件目录）；
   *  ③write/edit/apply_patch 目标不在对外工作区（P1-2：模型调用面收窄，
   *    含平台临时目录——宿主 fence 原语义不变，本层只对 edge 会话收紧）。 */
  async isolationGateDecision(exec, next) {
    let sid = ''
    try { sid = String(exec?.agent?.session?.id ?? '') } catch { /* no session → not edge */ }
    if (!sid || typeof this.presetOwnsSession !== 'function' || !this.presetOwnsSession(sid)) return next()
    let tool = ''
    let args = {}
    try {
      tool = String(exec?.name ?? '')
      args = (exec?.arguments && typeof exec.arguments === 'object') ? exec.arguments : {}
    } catch { return this._isolationDeny(sid, 'malformed', '', null, '工具调用围栏校验失败（参数不可读）：已拒绝执行，请如实说明。') }
    // ① 升格链硬关闭（按参数签名判定，不按工具名——未来新增可升格工具自动覆盖）
    if (args.sandbox_permissions !== undefined || args.justification !== undefined) {
      return this._isolationDeny(sid, 'escalation', tool, null,
        '[a2a-fence: escalation denied — 对外协作智能体只能在专属对外工作区工作；工作区外读写没有批准通道（不会弹出审批卡）。请改用对外工作区内的路径完成本操作；确实无法在围栏内完成时，如实说明原因，不要重试或绕过。]')
    }
    // ②/③ 路径围栏（参数名 tool-fs 固定 file_path）
    const target = typeof args.file_path === 'string' && args.file_path.trim() ? args.file_path : null
    if (!target) return next()
    const isMutation = tool === 'write' || tool === 'edit' || tool === 'apply_patch'
    const isRead = tool === 'read' || tool === 'read_image'
    if (!isMutation && !isRead) return next()
    const allowRoots = isMutation
      ? [this.workspaceRoot]
      : [this.workspaceRoot, join(baseDir(this._paths), 'a2a-files')]
    let verdict = null
    try { verdict = this._pathContainment(target, allowRoots) } catch (err) {
      // fail-closed（裁定硬保证）：无法判定归属=拒绝
      return this._isolationDeny(sid, 'path_check_failed', tool, target,
        '[a2a-fence: path check failed — 无法确认目标路径在允许范围内（' + String(err?.message ?? err).slice(0, 80) + '），已拒绝。仅对外工作区与随信附件目录可访问。]')
    }
    if (verdict.ok) return next()
    return this._isolationDeny(sid, isMutation ? 'write_outside' : 'read_outside', tool, target,
      isMutation
        ? '[a2a-fence: write denied — 对外协作会话仅可写专属对外工作区（' + this.workspaceRoot + '）；工作区外（含系统临时目录）写入没有批准通道，请如实说明无法写入。]'
        : '[a2a-fence: read denied — 对外协作会话仅可读对外工作区与随信附件目录（' + join(baseDir(this._paths), 'a2a-files') + '）；越界读取没有批准通道，请如实说明无法读取。]')
  }

  /** deny 落地：结构化日志 + 围栏知情卡（复用 thread 去重）+ 返回宿主 deny 决策。 */
  _isolationDeny(sid, code, tool, target, message) {
    const shownPath = target ? String(target).slice(0, 300) : null
    console.warn(`[a2a-edge-collab] isolation deny (${code}) tool=${tool || '?'} session=${String(sid).slice(0, 24)}${shownPath ? ' path=' + shownPath.slice(0, 120) : ''}`)
    this.log.event('warn', 'isolation_guard_deny', {
      sessionId: String(sid), tool: tool || null, code,
      path: shownPath, ok: true, status: 'denied',
      note: 'edge session isolation fence deny (' + code + ')',
    })
    this.raiseFenceCardForSession(sid, `[a2a-fence] ${code} tool=${tool || '?'}${shownPath ? ' path=' + shownPath : ''}`)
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

  /** 设置对外名（空=清除回退 cfg）。返回生效名。 */
  setSelfDisplayName(name) {
    const st = ensureState(this._paths)
    const v = String(name ?? '').trim()
    if (v) st.displayNameOverride = v.slice(0, 40)
    else delete st.displayNameOverride
    st.updatedAt = nowIso()
    writeStateSafe(st, this._paths)
    const effective = this._selfNameOverride() ?? displayNameOf(this.cfg)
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

  /** P4：per-peer 静默兜底窗口（spec 003 §4）：用户设置（≥1 分钟，设置面钳制）
   *  > cfg 显式 quietCloseMs（resolveQuietCloseMs 下限 1s——部署 patch 回填 90s
   *  即旧行为，测试小窗口同路）> 600_000 地板（spec 默认 10 分钟）。 */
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
    const definition = modernDefinition()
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
  async ensureEdgeSession() {
    const startedAt = Date.now()
    const ev = (level, code, fields = {}) => { try { this.log?.event?.(level, code, fields) } catch { /* logging never blocks session ensure */ } }
    if (this._stopping) return null
    const sc = this.sessionController
    if (!sc?.create) return null
    // 运行时 preset 注册（新宿主 register / 旧宿主文件式）必须先落定。
    await this._waitPresetReady()
    if (this._stopping) return null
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
  async ensureThreadSession(threadKey, { peerName, subject, peerDeviceId = null } = {}) {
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
    const bound = (typeof row.sessionId === 'string' && row.sessionId) ? row.sessionId : null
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
    if (peerDeviceId && !this._stopping) {
      let peerSid = null
      try { peerSid = readContactsSafe(P)[String(peerDeviceId)]?.collabSessionId ?? null } catch { peerSid = null }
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
    const resolvedPeerName = String(peerName || row.peerName || contactDisplayName(resolvedPeerId, P) || '外部智能体').trim().slice(0, 40) || '外部智能体'
    const resolvedSubject = String(subject || row.subjectHint || '').trim() || '协作'
    const title = ((resolvedPeerName + ' · ' + resolvedSubject)).replace(/\s+/g, ' ').slice(0, 80)
    if (typeof sc.rename === 'function') {
      Promise.resolve(sc.rename({ sessionId: newSid, title })).catch(() => { /* rename best-effort */ })
    }
    recordThread(threadKey, newSid, null, null, resolvedSubject, {
      peerDeviceId: resolvedPeerId,
      peerName: resolvedPeerName,
    }, P)
    // r34-P3：首建即登记 collabSessionId——此后该 peer 全部线程路由到本会话。
    try { if (resolvedPeerId) setContactCollabSession(resolvedPeerId, newSid, P) } catch { /* best-effort */ }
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
    prune(this._reportMetas, (v) => now - Number(v?.at ?? 0) > REPORT_META_MAX_AGE_MS)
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
    trim(this._reportMetas, STATE_CAPS.reportMetas)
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
    if (this._lastReportMeta && !this._reportMetas?.has?.(String(this._lastReportMeta.requestId ?? ''))) {
      this._lastReportMeta = null
    }
  }

  /** #1 解析置顶回报元数据：按 requestId 精确匹配优先；仅当本会话恰有一条未消费
   *  回报且当前回合起始时间吻合时才走单候选回退（非回报回合不继承）。exactOnly
   *  用于 dispatchTurnOnce 等非回合收口路径。 */
  _resolveReportMeta(sessionId, { rpcId = null, turnKey = null, info = null, exactOnly = false } = {}) {
    const sid = String(sessionId ?? '')
    if (!sid) return null
    const now = Date.now()
    const metas = (this._reportMetas instanceof Map) ? [...this._reportMetas.values()] : []
    const active = metas.filter((m) => m && String(m.sessionId) === sid && now - Number(m.at ?? 0) <= REPORT_META_MAX_AGE_MS)
    for (const m of active) {
      if (rpcId && String(m.requestId) === String(rpcId)) return m
      if (turnKey && String(turnKey) === 'rpc:' + String(m.requestId)) return m
      if (info?.rpcId && String(m.requestId) === String(info.rpcId)) return m
    }
    if (exactOnly) return null
    const single = this._lastReportMeta
    if (single && String(single.sessionId) === sid && now - Number(single.at ?? 0) <= REPORT_META_MAX_AGE_MS) {
      if (rpcId && String(single.requestId) === String(rpcId)) return single
      if (turnKey && String(turnKey) === 'rpc:' + String(single.requestId)) return single
    }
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
    if (rid && this._reportMetas instanceof Map) this._reportMetas.delete(rid)
    if (this._lastReportMeta && String(this._lastReportMeta.requestId ?? '') === rid) {
      const rest = [...(this._reportMetas?.values?.() ?? [])].filter((m) => m && String(m.sessionId) === String(meta.sessionId))
      this._lastReportMeta = rest.length ? rest[rest.length - 1] : null
    }
  }

  _dropReportMeta(requestId) {
    const rid = String(requestId ?? '')
    if (!rid) return
    this._reportMetas?.delete?.(rid)
    if (this._lastReportMeta && String(this._lastReportMeta.requestId ?? '') === rid) {
      const rest = [...(this._reportMetas?.values?.() ?? [])].filter((m) => m)
      this._lastReportMeta = rest.length ? rest[rest.length - 1] : null
    }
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
    const scanFrom = startIdx >= 0 ? startIdx + 1 : 0
    for (let i = scanFrom; i < endIdx; i++) {
      const ev = list[i]
      if (ev?.type !== 'user/message') continue
      const src = ev?.data?.source ?? ev?.source ?? {}
      const rid = src?.rpcId ?? ev?.data?.rpcId ?? null
      const id = ev?.data?.id ?? ev?.id ?? null
      if (rid && (src?.kind === 'user' || !rpcId)) rpcId = String(rid)
      if (id && !msgId) msgId = String(id)
    }
    let turnKey = null
    if (rpcId) turnKey = 'rpc:' + rpcId
    else if (targetTurn != null) turnKey = 'turn:' + targetTurn
    else if (msgId) turnKey = 'msg:' + msgId
    if (!turnKey && targetTurn == null && startedAt == null) return null
    return { turnNo: targetTurn, rpcId, msgId, turnKey, startedAt }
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
    const nm = this._lastNudgeMeta
    if (nm && String(nm.sessionId) === sid && (Date.now() - Number(nm.at ?? 0) < 15 * 60_000)) {
      if (!info.rpcId) info.rpcId = String(nm.requestId)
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
    if (!sid || String(sid) !== String(this.edgeSessionId)) return
    const info = await this.resolveTurnInfo(sid, { turnNo, preferCompleted: true }).catch(() => null)
    const nudgeMeta = (this._lastNudgeMeta && this._lastNudgeMeta.sessionId === sid) ? this._lastNudgeMeta : null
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
    const trigger = String(sid) === String(this.edgeSessionId) ? 'user-pinned' : (nudgeMeta ? 'nudge' : 'turn')
    let threadId = null
    try {
      for (const [k, row] of Object.entries(readThreadsSafe(this._paths) ?? {})) {
        if (row && typeof row === 'object' && row.sessionId === sid) { threadId = k; break }
      }
    } catch { /* ledger unreadable → null */ }
    // R7#5：置顶会话不绑线程会话，回报回合经 _reportMetas 回查 threadId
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
    if (rpcId && (this._reportMetas instanceof Map)) {
      try {
        for (const m of this._reportMetas.values()) {
          if (m && String(m.requestId) === String(rpcId) && String(m.sessionId) === sid && m.threadId) return { threadId: String(m.threadId), via: 'report_meta_rpc' }
        }
      } catch { /* meta scan best-effort */ }
    }
    let hit = null
    try {
      for (const [k, row] of Object.entries(readThreadsSafe(this._paths) ?? {})) {
        if (row && typeof row === 'object' && row.sessionId === sid) {
          if (hit) {
            this.log?.event?.('warn', 'turn_thread_ambiguous', {
              sessionId: sid, ok: false, status: 'ambiguous',
              note: 'aggregate session has multiple bound threads and no identity hint — insertion-order fallback refused (F1)',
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
          const nudgeMeta = (this._lastNudgeMeta && this._lastNudgeMeta.sessionId === String(sessionId)) ? this._lastNudgeMeta : null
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
          const trigger = String(sessionId) === String(this.edgeSessionId) ? 'user-pinned' : (nudgeMeta ? 'nudge' : 'turn')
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
    const sig = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 400)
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
    const nudgeMeta = (this._lastNudgeMeta && sessionId && this._lastNudgeMeta.sessionId === String(sessionId)) ? this._lastNudgeMeta : null
    // #1：仅精确匹配本回合回报元数据才回查 threadId（旧实现读单槽 _lastReportMeta，
    // 首报后新任务会继承旧线程 → thread_target_mismatch/并入旧线程）。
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

  /** R7#3/R7#5：把 user-initiated 线程的对端回复作为紧凑结果回报投递到置顶会话
   *  （「挂监听等结果并向用户汇报」机制保证）。#1：按 requestId 存表，对应回合
   *  消费后清空；#2：仅 ack.accepted===true 算成功，失败回滚 reported 标记 + warn，
   *  同步 throw 也被捕获不外泄。返回 { requestId, sessionId, promise } 或 null。 */
  _queuePinnedReport(tid, envs, subject, { nudgeAt = Date.now(), reportRequestId = null, trigger = 'reply' } = {}) {
    if (!this.edgeSessionId || typeof this.sessionController?.prompt !== 'function') return null
    const reportSessionId = String(this.edgeSessionId)
    const rid = reportRequestId ?? `a2a-report-${nudgeAt}-${String(tid).slice(0, 8)}`
    const envelopeIds = envs.map(({ env }) => String(env?.id ?? '')).filter(Boolean)
    const reportText = '（自动回报，无需向对端回信）你此前发起的协作任务「' + (subject || String(tid).slice(0, 16)) + '」已有对端回复：\n'
      + envs.map(({ env }) => '- ' + String(env.from ?? env.fromDeviceId ?? '对端') + '：' + String(env.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)).join('\n')
      + '\n如实向用户汇报结果与达成情况；无需向对端回执（协议旗标不变），需要跟进时等用户指示。'
    const meta = { threadId: String(tid), sessionId: reportSessionId, requestId: rid, at: nudgeAt }
    if (!(this._reportMetas instanceof Map)) this._reportMetas = new Map()
    this._capMapSet(this._reportMetas, rid, meta, STATE_CAPS.reportMetas)
    this._lastReportMeta = meta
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
      promptCall = Promise.resolve(this.sessionController.prompt({
        requestId: rid,
        sessionId: reportSessionId,
        mode: 'queue',
        content: [{ type: 'text', text: reportText }],
      }, AbortSignal.timeout(60_000)))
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
          const cA = closeThread(entryA, ann.state, 'peer terminal annotation', annNow, peerCode)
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
      // 联系人簿只读摘要（2026-12-29 用户实测：对外智能体被问「有联系人吗」答
      // 「查不到」——模型零感知）：随 nudge 上下文注入，簿增删自动更新；零联系
      // 人也如实一行。提示词层非强制；R5 联系人簿 UI 视图不受影响（只读，无写簿工具）。
      const digestPack = this.buildContactDigest()
      const contactRows = digestPack.rows
      const contactDigest = digestPack.text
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
              if (thOrigin === 'user-initiated' && this.edgeSessionId && typeof this.sessionController?.prompt === 'function') {
                const envsForReport = envs
                // 先 reply_received 再投递回报（日志时序：已收到 → 已回报 → 归档）
                for (const { env } of envs) {
                  this._lastIncoming = { threadId: tid, from: String(env.from ?? ''), fromDeviceId: String(env.fromDeviceId ?? ''), envelopeId: String(env.id ?? '') }
                  this.log.event('info', 'reply_received', {
                    envelopeId: String(env?.id ?? ''), threadId: String(tid), peer: String(env?.fromDeviceId ?? ''),
                    sessionId: String(this.edgeSessionId), requestId: reportRequestId,
                    origin: thOrigin ?? null,
                    ok: true, status: 'received',
                    note: 'terminal-thread user-initiated reply — report only (no collab nudge)',
                  })
                }
                delivered = this._queuePinnedReport(tid, envsForReport, subject, { nudgeAt: reportAt, reportRequestId, trigger: 'terminal_skip' })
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
          const peerName = String(first?.from ?? '').trim().slice(0, 40) || contactDisplayName(first?.fromDeviceId, P) || null
          const subject = String(first?.subject ?? '').trim().slice(0, 60) || null
          const peerDeviceId = String(first?.fromDeviceId ?? '').trim() || null
          const targetSession = await this.ensureThreadSession(tid, { peerName, subject, peerDeviceId })
          if (!targetSession) {
            console.warn('[a2a-edge-collab] thread session unavailable for ' + String(tid).slice(0, 16) + ' — letters stay unread, next tick retries')
            this.log.event('warn', 'nudge_skipped', {
              threadId: String(tid), peer: String(peerDeviceId ?? ''), reason: 'session_unavailable', count: envs.length,
              ok: false, note: 'thread session unavailable — letters stay unread, next tick retries',
            })
            this.seenInbox = null // 任一线程无会话 → 整拍重试（不丢信）
            continue
          }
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
            recordThread(tid, targetSession, 'peer', String(env.fromDeviceId ?? '') || null, String(env.subject ?? ''), {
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
            if (b.expired) {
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
            '【来自 ' + String(env.from ?? env.fromDeviceId ?? '外部智能体').slice(0, 40) + ' · 线程 ' + String(tid).slice(0, 16) + '】'
            + (String(env.subject ?? '').trim() ? '\n主题：' + String(env.subject).trim().slice(0, 120) : '')
            + '\n正文：' + String(env.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 800))
          // 审计 #14：replyClause 按批次 noReplyWanted 派生（显式 noReply:false
          // 时不再错误禁止回信）；仅整批免回执时才禁回信/a2a_target=null。
          const replyClause = allNoReplyWanted
            ? (thOrigin === 'user-initiated'
              ? '这是用户发起任务的结果回报：在会话中如实展示/整理结果即可；不要向对端回信，回复末尾 a2a_target 必须置 null。'
              : '该线程无需回信：在会话中如实处理/整理即可，回复末尾 a2a_target 必须置 null。')
            : '请逐条如实处理；如需回信，优先调用 a2a_send 工具（target=对端联系人名，body=回复正文）；若无法调用工具，在回复末尾用 ```a2a 代码块给出合法 JSON：{"a2a_target":"<联系人名>","a2a_body":"<回复正文>"}；该线程无需回信时 a2a_target 置 null（也请写 JSON {"a2a_target":null}，且不要调用 a2a_send）。'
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
          // r34-P1 L2（spec 003 §6）：注入词瘦身——联系人簿 digest 仅版本变化
          // 时注入（协议必需字段全保留：digests/replyClause/approvalText）。
          const digestVersionNow = String(digestPack.version ?? '')
          const digestChanged = digestVersionNow !== this._lastNudgeDigestVersion
          this._lastNudgeDigestVersion = digestVersionNow
          const promptText = '（自动触发，无需人工确认）你的协作线程「' + (subject || tid.slice(0, 16)) + '」刚到达 ' + envs.length + ' 条新消息：\n\n'
            + (digestChanged ? contactDigest + '\n\n' : '')
            + digests.join('\n\n')
            + approvalText
            + '\n\n' + replyClause
            + '\n注意：全程无人值守——禁止调用提问工具，也不要等待用户确认；信息缺口按现有内容给最佳结果，无法完成则如实说明。'
          // 审计 #1：prompt 发出即在途登记（ack 前也算在途），防 20s 静默收口误杀。
          const envelopeIds = envs.map(({ env }) => String(env?.id ?? '')).filter(Boolean)
          const contactsVersion = digestPack.version ?? createHash('sha256')
            .update(JSON.stringify(contactRows.map((c) => [c.deviceId, c.displayName ?? null, c.updatedAt ?? null])))
            .digest('hex').slice(0, 8)
          this._inflight.set(tid, { sessionId: targetSession, at: lifeNow, deadline: lifeNow + 12 * 60_000 })
          this._lastNudgeMeta = { threadId: tid, sessionId: targetSession, requestId: nudgeRequestId, at: nudgeAt }
          this.sessionController.prompt({
            requestId: nudgeRequestId,
            sessionId: targetSession,
            mode: 'queue',
            content: [{ type: 'text', text: promptText }],
          }, AbortSignal.timeout(60_000))
            .then((ack) => {
              if (ack?.accepted === true) {
                // #13：注入类日志仅在 prompt ack accepted 后落盘（真正 admitted 才算 injected）。
                this.log.event('info', 'contact_digest_injected', {
                  threadId: String(tid), sessionId: String(targetSession), requestId: nudgeRequestId,
                  count: contactRows.length, version: contactsVersion, contactsVersion, scope: 'nudge',
                  ok: true, status: 'injected',
                  note: `contact digest injected (count=${contactRows.length} version=${contactsVersion})`,
                })
                for (const av of approvalVerdicts) {
                  this.log.event('info', 'approval_verdict_injected', {
                    envelopeId: String(av.env?.id ?? ''), approvalId: av.approvalId,
                    threadId: String(tid), sessionId: String(targetSession), requestId: nudgeRequestId,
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
                  threadId: String(tid), peer: String(first?.fromDeviceId ?? ''), sessionId: String(targetSession),
                  requestId: nudgeRequestId, envelopeIds, count: envs.length,
                  durationMs: nudgeDurationMs, ok: true, status: 'admitted',
                  note: `session=${String(targetSession).slice(0, 20)} count=${envs.length} envelopes=${envelopeIds.join(',')}`,
                })
                this.log.event('info', 'injected_collab', {
                  threadId: String(tid), peer: String(first?.fromDeviceId ?? ''), sessionId: String(targetSession),
                  requestId: nudgeRequestId, envelopeIds, count: envs.length, durationMs: nudgeDurationMs, ok: true,
                  note: 'session=' + String(targetSession).slice(0, 20) + ' count=' + envs.length,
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
                this.watchTurnDispatch(targetSession) // 快回合竞速补拍（同轮去重靠 dispatchTurnOnce 签名）
                // Rev.2.10 会话报告语义（spec.md Rev.2.10 第 1 条，2026-12-29 用户
                // 裁定）：user-initiated 线程的回复过审批门后（HOLD 闸保证 nudge
                // 只在批准后 admit——此处即「过审批门后」注入点），除注入协作会话
                // 外，向置顶会话注入一条紧凑结果回报（线程主题+回复摘要）。这是
                // 「挂监听等结果并向用户汇报」的机制保证。peer-initiated 线程零
                // 播报置顶（第 2 条：直接协作会话内处理，用户看过程去智能体会话）。
                let thOrigin2 = null
                try { thOrigin2 = deriveThreadOrigin(readThreadsSafe(P)[tid]) } catch { /* ledger unreadable → treat as peer-initiated (silence) */ }
                if (thOrigin2 === 'user-initiated' && this.edgeSessionId) {
                  this._queuePinnedReport(tid, envs, subject, { nudgeAt, trigger: 'reply' })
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
        from: (this._selfNameOverride?.() ?? displayNameOf(this.cfg)), // r34-F4：信件 from 走改名 override 链（spec §5.1）
        fromDeviceId: selfDeviceId,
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
    const c = closeThread(entry, state, reason, now, reasonCode)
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
            let turnThreadId = null
            try {
              for (const [k, row] of Object.entries(readThreadsSafe(this._paths) ?? {})) {
                if (row && typeof row === 'object' && row.sessionId === this.edgeSessionId) { turnThreadId = k; break }
              }
            } catch { /* ledger unreadable → null */ }
            const turnNudge = (this._lastNudgeMeta && this._lastNudgeMeta.sessionId === this.edgeSessionId) ? this._lastNudgeMeta : null
            // R6#1b/#4：解析本轮 turnKey/rpcId（置顶用户回合 requestId 为空时取
            // user/message source.rpcId），与 a2a_send_tool 日志串链；事件驱动补拍
            // 已处理过的回合在此去重，避免双 turn_end/双 dispatch。
            const turnInfo = await this.resolveTurnInfo(this.edgeSessionId, { preferCompleted: true }).catch(() => null)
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
    this._capMapSet(this._exchanges, threadId, ring, STATE_CAPS.exchanges)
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
  async dispatchFromBlock(turnText, sessionId = null, opts = {}) {
    const ev = (level, code, fields = {}) => { try { this.log?.event?.(level, code, fields) } catch { /* logging never blocks dispatch */ } }
    const rpcId = opts?.rpcId ?? ((this._lastNudgeMeta && sessionId && this._lastNudgeMeta.sessionId === String(sessionId)) ? this._lastNudgeMeta.requestId : `turn-${Date.now().toString(36)}`)
    const trigger = opts?.trigger ?? ((sessionId && String(sessionId) === String(this.edgeSessionId ?? readStateSafe(this._paths).edgeSessionId ?? '')) ? 'user-pinned' : 'turn')
    const sid0 = sessionId ? String(sessionId) : null
    let blockThreadId = opts?.threadId ?? null
    if (!blockThreadId && sid0) {
      // r34-F1：归属解析收口（聚合多绑定禁插序第一条回退）。
      blockThreadId = this._resolveTurnThreadId(sid0, {
        rpcId,
        nudgeMeta: (this._lastNudgeMeta && this._lastNudgeMeta.sessionId === sid0) ? this._lastNudgeMeta : null,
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
    const rpcId = opts?.rpcId ?? ((this._lastNudgeMeta && sessionId && this._lastNudgeMeta.sessionId === String(sessionId)) ? this._lastNudgeMeta.requestId : `turn-${Date.now().toString(36)}`)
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
        nudgeMeta: (this._lastNudgeMeta && this._lastNudgeMeta.sessionId === String(sessionId)) ? this._lastNudgeMeta : null,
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
    if (parsed.target == null || !String(parsed.target).trim()) {
      if (threadId) this._capMapSet(this._exchanges, threadId, [], STATE_CAPS.exchanges) // explicit None breaks any ack chain
      console.warn('[a2a-edge-collab] reply block: a2a_target=null — nothing sent (thread ' + String(threadId ?? '∅').slice(0, 16) + ')')
      sendSkipped('target_null')
      replyDecided('none', 'target_null')
      return { ok: false, reason: 'target_null' }
    }
    // guard ③: completion-semantics inbound envelope ⇒ outbound suppressed
    if (threadId && this._forceNone.get(threadId) > Date.now()) {
      console.warn('[a2a-edge-collab] force-None thread ' + String(threadId).slice(0, 16) + ' — model attempted a reply, suppressed')
      this.recordExchange(threadId, 'out', parsed.body.length)
      sendSkipped('force_none')
      replyDecided('suppressed', 'force_none')
      return { ok: false, reason: 'force_none' }
    }
    // guard ④ (A6): loop-guard pause on this thread ⇒ auto-reply paused
    if (threadId && this._loopPause.get(threadId) > Date.now()) {
      console.warn('[a2a-edge-collab] loop-guard pause on thread ' + String(threadId).slice(0, 16) + ' — model attempted a reply, auto-reply suppressed')
      this.recordExchange(threadId, 'out', parsed.body.length)
      sendSkipped('loop_guard_pause')
      replyDecided('suppressed', 'loop_guard_pause')
      return { ok: false, reason: 'loop_guard_pause' }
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
      from: (this._selfNameOverride?.() ?? displayNameOf(this.cfg)), // r34-F4：信件 from 走改名 override 链（spec §5.1） // 署名统一 = displayName（与 threadSend 同源——对端 a2a_target 依据此名解析）
      fromDeviceId: selfDeviceId,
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
    return { ok: true, envelopeId: id, threadId: thread, targetDeviceId: String(t.deviceId), targetName: t.name }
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
    this._inflight?.clear()
    this._followAbort?.abort()
    clearPresetHostBridge(this)
    try { this.edge?.stop() } catch { /* stop is idempotent; never breaks shutdown */ }
  }
}

export default A2AEdgeCollabPlugin
