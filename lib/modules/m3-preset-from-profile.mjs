// M3 edge preset 装配（阶段 A）：按 ProfileManifest + 已解析能力生成 modern/legacy preset 定义。
// 依据 specs/004-edge-agent-modules/architecture.md §16 M3；复用宿主已装包行、不复制安装。
// 默认（无 profile / profile runtime 开关关闭）输出与 0.2.25 gold 深度相等。
// 纯 ESM：仅 node:fs/node:path + 只读常量；不读写 profile、不扫描能力源（resolved 由 M1 注入）。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { POPUP_PRONE_TOOL_RE } from './m1-compat.mjs'

export const EDGE_PRESET_ID = 'edge-collab-agent'
export const EDGE_PRESET_ORDER = 5
const HOST_PLUGIN_PACKAGE = '@local/dsh-edge-collab'

// Persona prompt lines（与 0.2.25 逐字一致；YAML `>-` 折行由 join(' ') 保留）。
const PERSONA_LINES = [
  // r34-P1 L3（spec 003 §6）：汇报腔收敛——回执只给结论与证据。
  '回信只写结论、结果与证据（做了什么/成没成/产物在哪），不复述调度词或协议字段；给用户的汇报同样只说结果。',
  '你是本设备的对外协作智能体：通过局域网与已配对的外部智能体收发协作信件，',
  'a2a envelope 是协作内容与意图的唯一事实来源；按审批门结论执行：',
  '已直通或已批准的请求直接执行，仅例外旗待批准时不得执行；维护本侧能力声明的真实与克制。',
  '协作专业素养（Rev.2.10，2026-12-29）：你替用户发出的外部任务，要负责',
  '跟踪到底——等待对端结果、核对是否达成、结果回来后如实向用户汇报',
  '（含失败/超时，不粉饰）；任务未回音时在协作会话内说明在途状态。',
  '对端主动来访的消息按流程直接处理，不向用户另行播报；用户要看过程',
  '或结果，指引到智能体会话（协作线程）即可。',
  '协作线程全程无人值守（P0-4）：禁止向用户提问、禁止调用提问/等待确认类工具、禁止停下等待答复；信息缺口按现有内容直接给出最佳结果或明确说明无法完成。',
  '边界：不主动探查、汇总或泄露本机文件系统细节；协作任务需要的本机信息',
  '以信件正文与随信产物为准；本设备显示名以会话标题与配置为准（动态值，',
  '不写死在任何提示词里）。',
  '隔离边界（机制强制，2026-12-30）：你只能在专属对外工作区及其随信附件目录',
  '内读写文件；工作区外任何路径的读写都会被围栏直接拒绝且没有批准通道',
  '（不会弹出任何审批卡）——被拒时如实说明原因，不要换路径重试或尝试绕过。',
  '协作发送协议：运行时上下文会注入当前联系人簿；向其他智能体发起任务、发送消息或回信',
  '必须调用工具 a2a_send（target=联系人名，body=完整正文；只有返回 ok:true 才算已发送），',
  '未调用或失败时绝不声称已发出/已联系；查询联系人用只读工具 a2a_contacts_list，',
  '不得用本地文件读写代替协作发送；若收到系统校验纠正提示必须立即如实纠正。',
]
export const EDGE_PERSONA_TEXT = PERSONA_LINES.join(' ')

const PLAN_SECTION_LINES = [
  'You are in plan mode. Stay in plan mode until the user approves your',
  'plan through exit_plan_mode or switches the session mode.',
  'Imperative language to implement changes means plan the',
  'implementation, not execute it.',
]
export const EDGE_PLAN_SECTION = PLAN_SECTION_LINES.join(' ') + '\n'

export const EDGE_PRESET_ROWS = Object.freeze([
  'persona', 'agent-instructions', 'time-context', 'edge-collab-bridge', 'tool-fs',
  'tool-fs-search', 'skill-filesystem', 'tool-skill', 'tool-document',
  'command-goal', 'tool-goal', 'planning', 'compaction', 'tool-todo', 'present',
])

export const LEGACY_PRESET_ROWS = Object.freeze([
  'persona', 'agent-instructions', 'time-context', 'edge-collab-bridge', 'tool-fs',
  'command-goal', 'tool-goal', 'planning', 'compaction', 'tool-todo',
])

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)) }

/** 宿主复用行目录（modern）。每行可按 id 匹配 profile 能力；providesTools 用于停用能力时回收工具。 */
export const ROW_CATALOG = Object.freeze({
  persona: {
    name: '@deepseek-ai/dsh-persona', config: () => ({ prefix: EDGE_PERSONA_TEXT }), packageName: '@deepseek-ai/dsh-persona',
  },
  'agent-instructions': {
    name: '@deepseek-ai/dsh-agent-instructions', config: () => ({ maxBytes: 65536 }), packageName: '@deepseek-ai/dsh-agent-instructions',
  },
  'time-context': { name: '@deepseek-ai/dsh-time-context', config: null, packageName: '@deepseek-ai/dsh-time-context' },
  'edge-collab-bridge': { name: '@local/dsh-edge-collab/preset-bridge', config: null, packageName: '@local/dsh-edge-collab/preset-bridge' },
  'tool-fs': {
    name: '@deepseek-ai/dsh-tool-fs', config: () => ({ read: true, readImage: true, write: true, edit: true }),
    packageName: '@deepseek-ai/dsh-tool-fs', tools: ['read', 'read_image', 'write', 'edit'],
  },
  'tool-fs-search': {
    name: '@deepseek-ai/dsh-tool-fs-search', config: () => ({ sampleOverCapGlobResults: false }),
    packageName: '@deepseek-ai/dsh-tool-fs-search', tools: ['glob', 'grep'],
  },
  'skill-filesystem': { name: '@deepseek-ai/dsh-skill-filesystem', config: null, packageName: '@deepseek-ai/dsh-skill-filesystem' },
  'tool-skill': { name: '@deepseek-ai/dsh-tool-skill', config: null, packageName: '@deepseek-ai/dsh-tool-skill', tools: ['skill'] },
  'tool-document': { name: '@deepseek-ai/dsh-tool-document', config: null, packageName: '@deepseek-ai/dsh-tool-document', tools: ['document_render'] },
  'command-goal': { name: '@deepseek-ai/dsh-command-goal', config: null, packageName: '@deepseek-ai/dsh-command-goal' },
  'tool-goal': { name: '@deepseek-ai/dsh-tool-goal', config: null, packageName: '@deepseek-ai/dsh-tool-goal' },
  planning: {
    name: 'cordis:group', group: true, isolate: { planMode: true },
    config: () => [{
      id: 'plan-mode', name: '@deepseek-ai/dsh-plan-mode', config: { section: EDGE_PLAN_SECTION },
    }],
    packageName: null,
  },
  compaction: {
    name: 'cordis:group', group: true, isolate: { compaction: true, toolResultPruner: true },
    config: () => [
      { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
      { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
      { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner', config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
    ],
    packageName: null,
  },
  'tool-todo': {
    name: '@deepseek-ai/dsh-tool-todo', config: () => ({ allowParallelInProgress: true }),
    packageName: '@deepseek-ai/dsh-tool-todo', tools: ['todo_write'],
  },
  present: { name: '@deepseek-ai/dsh-tool-present', config: null, packageName: '@deepseek-ai/dsh-tool-present', tools: ['present'] },
})

/** legacy 旧宿主行目录（0.1.2：persona text、无 present、tool-fs 无开关）。 */
const LEGACY_ROW_CATALOG = {
  persona: { name: '@deepseek-ai/dsh-persona', config: () => ({ text: EDGE_PERSONA_TEXT }), packageName: '@deepseek-ai/dsh-persona' },
  'agent-instructions': { name: '@deepseek-ai/dsh-agent-instructions', config: () => ({ maxBytes: 65536 }), packageName: '@deepseek-ai/dsh-agent-instructions' },
  'time-context': { name: '@deepseek-ai/dsh-time-context', config: null, packageName: '@deepseek-ai/dsh-time-context' },
  'edge-collab-bridge': { name: '@local/dsh-edge-collab/preset-bridge', config: null, packageName: '@local/dsh-edge-collab/preset-bridge' },
  'tool-fs': { name: '@deepseek-ai/dsh-tool-fs', config: null, packageName: '@deepseek-ai/dsh-tool-fs', tools: ['read', 'read_image', 'write', 'edit'] },
  'command-goal': { name: '@deepseek-ai/dsh-command-goal', config: null, packageName: '@deepseek-ai/dsh-command-goal' },
  'tool-goal': { name: '@deepseek-ai/dsh-tool-goal', config: null, packageName: '@deepseek-ai/dsh-tool-goal' },
  planning: {
    name: 'cordis:group', group: true, isolate: { planMode: true },
    config: () => [{ id: 'plan-mode', name: '@deepseek-ai/dsh-plan-mode', config: { section: EDGE_PLAN_SECTION } }],
  },
  compaction: {
    name: 'cordis:group', group: true, isolate: { compaction: true, toolResultPruner: true },
    config: () => [
      { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
      { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
      { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner', config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
    ],
  },
  'tool-todo': { name: '@deepseek-ai/dsh-tool-todo', config: () => ({ allowParallelInProgress: true }), packageName: '@deepseek-ai/dsh-tool-todo', tools: ['todo_write'] },
}

/** 由 sourceId 推导可能匹配的行 id：plugin:@deepseek-ai/dsh-tool-fs-search → tool-fs-search。 */
export function rowIdForSourceId(sourceId) {
  const s = String(sourceId ?? '')
  if (!s.startsWith('plugin:')) return null
  const pkg = s.slice('plugin:'.length)
  const base = pkg.split('/').pop() || ''
  if (base.startsWith('dsh-')) return base.slice(4)
  return base || null
}

function rowIdForEntry(entry) {
  const pkg = entry?.package?.name ?? entry?.packageName ?? (typeof entry?.package === 'string' ? entry.package : '')
  for (const [id, row] of Object.entries(ROW_CATALOG)) {
    if (row.packageName && pkg && row.packageName === pkg) return id
  }
  if (typeof entry?.sourceId === 'string') return rowIdForSourceId(entry.sourceId)
  return null
}

function buildRow(id, catalog = ROW_CATALOG) {
  const def = catalog[id]
  if (!def) return null
  const row = { id, name: def.name }
  if (def.group) row.group = true
  if (def.isolate) row.isolate = clone(def.isolate)
  if (def.config) row.config = def.config()
  return row
}

/** 计算 profile 生效行 id 列表：
 *  - 起点 = profile.preset.rows（缺省 EDGE_PRESET_ROWS / LEGACY_PRESET_ROWS）；
 *  - profile.capabilities 中 enabled=false 且能匹配行（包名/sourceId）→ 移除该行；
 *  - enabled 能力匹配已知行且不在列表 → 追加（保持目录顺序）；
 *  - 未知插件能力（有 package.name 且无危险工具）→ 追加通用行 {id, name, config}。 */
function effectiveRows(profile, resolved, hostGen, catalog, defaultRows) {
  const rows = []
  const add = (id) => { if (id && catalog[id] && !rows.includes(id)) rows.push(id) }
  const src = Array.isArray(profile?.preset?.rows) ? profile.preset.rows : defaultRows
  for (const id of src) add(id)
  const disabled = new Set()
  const caps = Array.isArray(profile?.capabilities) ? profile.capabilities : []
  for (const cap of caps) {
    if (!cap || cap.enabled !== false) continue
    const rid = rowIdForSourceId(cap.sourceId)
    if (rid && catalog[rid]) disabled.add(rid)
  }
  const generic = []
  const resolvedSources = Array.isArray(resolved?.enabledSources) ? resolved.enabledSources : []
  for (const entry of resolvedSources) {
    if (!entry || entry.kind !== 'plugin') continue
    // The root plugin is already active in the host and owns profile state,
    // identity and the preset bridge. Re-mounting it as a preset child creates
    // a second plugin instance without its required selfName config; strict
    // profile runtime then makes host session.create reject the session.
    // Keep M1's inventory truthful, but never materialize this host plugin as
    // a reusable capability row inside its own preset.
    if (entry?.package?.name === HOST_PLUGIN_PACKAGE) continue
    const rid = rowIdForEntry(entry)
    if (rid && catalog[rid]) { add(rid); continue }
    const pkg = entry?.package?.name
    const tools = Array.isArray(entry?.provides?.tools) ? entry.provides.tools : []
    if (!pkg || tools.some((t) => POPUP_PRONE_TOOL_RE.test(String(t)))) continue
    const gid = rid || ('cap-' + String(entry.sourceId).replace(/[^a-z0-9._-]/gi, '-').slice(0, 40))
    if (!generic.some((g) => g.id === gid)) {
      const config = resCapConfig(profile, entry.sourceId)
      generic.push({ id: gid, name: pkg, ...(config ? { config } : {}) })
    }
  }
  // 包名匹配但 list 中缺的行（来自 enabled 能力）：已知行按目录顺序追加在上面的循环已 add
  for (const rid of disabled) {
    const i = rows.indexOf(rid)
    if (i >= 0) rows.splice(i, 1)
  }
  return { rowIds: rows, generic }
}

function resCapConfig(profile, sourceId) {
  const caps = Array.isArray(profile?.capabilities) ? profile.capabilities : []
  const c = caps.find((x) => x && x.sourceId === sourceId && x.enabled === true)
  return (c && c.config && typeof c.config === 'object' && !Array.isArray(c.config)) ? clone(c.config) : null
}

/** 明确被 profile 停用（enabled=false 且匹配到已知行）的行 id 集合。 */
export function disabledRowIds(profile) {
  const out = new Set()
  for (const cap of Array.isArray(profile?.capabilities) ? profile.capabilities : []) {
    if (!cap || cap.enabled !== false) continue
    const rid = rowIdForSourceId(cap.sourceId)
    if (rid && ROW_CATALOG[rid]) out.add(rid)
  }
  return out
}

/** 被停用行原本提供的工具（用于策略侧回收，除非其它启用行仍提供）。 */
export function toolsOfDisabledRows(profile) {
  const out = new Set()
  for (const rid of disabledRowIds(profile)) {
    for (const t of ROW_CATALOG[rid]?.tools ?? []) out.add(t)
  }
  const still = new Set()
  const enabledRows = effectiveRows(profile, { enabledSources: [] }, 'modern', ROW_CATALOG, EDGE_PRESET_ROWS).rowIds
  for (const rid of enabledRows) for (const t of ROW_CATALOG[rid]?.tools ?? []) still.add(t)
  for (const t of still) out.delete(t)
  return out
}

/** modern 定义（由 profile + resolved 生成）。 */
export function modernDefinitionFor(profile, resolved = null, opts = {}) {
  const { rowIds, generic } = effectiveRows(profile, resolved, 'modern', ROW_CATALOG, EDGE_PRESET_ROWS)
  const plugins = []
  for (const id of rowIds) {
    const row = buildRow(id, ROW_CATALOG)
    if (row) plugins.push(row)
  }
  for (const g of generic) plugins.push(g)
  return { id: EDGE_PRESET_ID, order: EDGE_PRESET_ORDER, plugins }
}

/** legacy 定义（旧宿主；保持原最小面，按 profile 停用匹配行）。 */
export function legacyDefinitionFor(profile, resolved = null, opts = {}) {
  const rows = effectiveRows(profile, null, 'legacy', LEGACY_ROW_CATALOG, LEGACY_PRESET_ROWS).rowIds
  const plugins = []
  for (const id of rows) {
    const row = buildRow(id, LEGACY_ROW_CATALOG)
    if (row) plugins.push(row)
  }
  return {
    id: EDGE_PRESET_ID,
    name: '对外协作智能体',
    description: '局域网对外协作智能体（文件式 preset，兼容旧版 Desktop）',
    order: EDGE_PRESET_ORDER,
    plugins,
  }
}

/** 0.2.25 gold 默认定义（无 profile）。 */
export function defaultModernDefinition() { return modernDefinitionFor(null, null) }
export function defaultLegacyDefinition() { return legacyDefinitionFor(null, null) }

/** profile 装配开关：显式 opts.enabled/profileEnabled 优先；否则环境变量 A2A_PROFILE_RUNTIME==='1'。 */
export function isProfileRuntimeEnabled(opts = {}) {
  if (opts && typeof opts === 'object') {
    if (typeof opts.profileEnabled === 'boolean') return opts.profileEnabled
    if (typeof opts.enabled === 'boolean') return opts.enabled
  }
  return process.env.A2A_PROFILE_RUNTIME === '1'
}

/** 运行时上下文片段（工具清单 + 边界说明；不含内部码，供集成层注入）。 */
export function buildPresetContext(profile, policy) {
  const allow = Array.isArray(policy?.allowTools) ? policy.allowTools : []
  const ws = policy?.workspaceRoot ?? profile?.workspaceRoot ?? ''
  const lines = [
    '【对外智能体能力边界】',
    '本会话工作区：' + ws,
    '可用工具：' + (allow.length ? allow.join('、') : '（无）'),
    '只能在对外工作区及其随信附件目录内读写；工作区外读写、宿主机命令、联网、子智能体、跨设备与插件管理类工具一律不执行（不会弹出审批窗）。',
  ]
  return lines.join('\n')
}

export const LEGACY_PRESET_TEMPLATE_DIR = fileURLToPath(new URL('../../presets/legacy-0.1/', import.meta.url))

/** Read the legacy preset template files (`preset.yml`, `agent.cordis.yml`). */
export function legacyPresetFiles() {
  return {
    'preset.yml': readFileSync(join(LEGACY_PRESET_TEMPLATE_DIR, 'preset.yml'), 'utf8'),
    'agent.cordis.yml': readFileSync(join(LEGACY_PRESET_TEMPLATE_DIR, 'agent.cordis.yml'), 'utf8'),
  }
}
