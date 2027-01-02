// M2 Profile/Manifest：0.2.25 现状默认值与 legacy 导出（纯函数，无写盘）
// 依据 specs/004-edge-agent-modules/architecture.md §12/§14/§16 与 lib/contracts/ 冻结契约。
// 默认值必须与 0.2.25 实际行为等价：edge preset 行、工具白名单、路径围栏、工作区/数据路径、
// 身份/模型引用、a2a 端口。只读依赖 home-paths.mjs（纯路径函数）。

import { join } from 'node:path'
import { resolveDshRoot, resolveUserPath } from '../home-paths.mjs'
import { SCHEMA_VERSION, normalizeRuntimeTarget } from '../contracts/schema.mjs'

export const LEGACY_BASELINE_VERSION = '0.2.25'
export const DEFAULT_PROFILE_ID = 'edge-primary'
export const DEFAULT_ENVIRONMENT_ID = 'env-local-lan'
export const EDGE_PRESET_ID = 'edge-collab-agent'

/** 0.2.25 modern preset 行（preset-definition.mjs modernDefinition）顺序快照。 */
export const EDGE_PRESET_ROWS = Object.freeze([
  'persona',
  'agent-instructions',
  'time-context',
  'edge-collab-bridge',
  'tool-fs',
  'tool-fs-search',
  'skill-filesystem',
  'tool-skill',
  'tool-document',
  'command-goal',
  'tool-goal',
  'planning',
  'compaction',
  'tool-todo',
  'present',
])

/** 0.2.25 index.js EDGE_ALLOWED_TOOLS 快照（默认拒绝+白名单）。 */
export const EDGE_ALLOWED_TOOLS = Object.freeze([
  'read', 'read_image', 'write', 'edit', 'apply_patch',
  'glob', 'grep', 'skill', 'document_render',
  'a2a_send', 'a2a_contacts_list', 'a2a_edge_workspace_info',
  'todo_write', 'get_goal', 'create_goal', 'update_goal', 'exit_plan_mode', 'present',
])

/** 0.2.25 守卫显式拒绝的弹窗/高危工具族（记录口径，M3 仍为主判定方）。 */
export const EDGE_POPUP_DENY_PATTERNS = Object.freeze([
  'host_shell', 'pwsh', 'bash', 'powershell', 'cmd', 'terminal', 'exec', 'run_command',
  'host_file_transfer', 'web', 'websearch', 'web_search', 'webfetch', 'web_fetch', 'fetch',
  'browser', 'browser_.*', 'http', 'http_.*', 'curl', 'download', 'ssh', 'scp', 'sftp', 'ftp', 'remote_.*',
])

export const EDGE_DOCUMENT_BLOCKED_TOOLS = Object.freeze(['document_convert', 'document_recalculate'])

function normRoot(v, opts) {
  return resolveUserPath(v, opts) ?? null
}

function isoNow(now) {
  const t = typeof now === 'function' ? now() : (now ?? Date.now())
  return new Date(t).toISOString()
}

function cleanName(v, fallback) {
  const s = typeof v === 'string' ? v.trim().slice(0, 20) : ''
  return s || fallback
}

/** 0.2.25 现状 → 默认 Environment + 默认 Profile（legacy 导出）。
 *  opts: { dshRoot?, dataDir?, workspaceRoot?, displayName?, deviceId?, profileId?,
 *          environmentId?, now?, home?, env? } 全部可注入（测试/沙箱）。 */
export function legacyDefaults(opts = {}) {
  const rawDsh = normRoot(opts.dshRoot, opts)
  const rawData = normRoot(opts.dataDir, opts)
  const dshRoot = rawDsh ?? resolveDshRoot(opts)
  const base = rawData ?? rawDsh ?? dshRoot
  const dataDir = rawData ?? join(dshRoot, 'a2a-data')
  const workspaceRoot = normRoot(opts.workspaceRoot, opts) ?? join(base, 'a2a-workspace')
  const environmentId = String(opts.environmentId || DEFAULT_ENVIRONMENT_ID)
  const profileId = String(opts.profileId || DEFAULT_PROFILE_ID)
  const displayName = cleanName(opts.displayName, '对外智能体')
  const now = isoNow(opts.now)
  const environment = {
    environmentId,
    name: String(opts.environmentName || '本机局域网'),
    kind: 'local-lan',
    nodeId: null,
    createdAt: now,
  }
  const identity = { keyRef: 'a2a-state.json#selfDeviceId', displayName }
  if (typeof opts.deviceId === 'string' && opts.deviceId.trim()) identity.deviceId = opts.deviceId.trim()
  const profile = {
    schemaVersion: SCHEMA_VERSION,
    id: profileId,
    displayName,
    environmentId,
    role: '对外协作智能体',
    runtime: { target: 'local', nodeId: null },
    instruction: '',
    capabilities: [],
    toolPolicy: {
      allowTools: [...EDGE_ALLOWED_TOOLS],
      denyTools: [...EDGE_DOCUMENT_BLOCKED_TOOLS],
      readRoots: [workspaceRoot, join(dataDir, 'a2a-files')],
      writeRoots: [workspaceRoot],
    },
    preset: { id: EDGE_PRESET_ID, rows: [...EDGE_PRESET_ROWS] },
    model: { provider: null, model: null, effort: null },
    identity,
    workspaceRoot,
    storage: {
      dataDir,
      profilesDir: join(dataDir, 'profiles'),
      sessionsDir: join(dshRoot, 'sessions'),
      threadsFile: join(dshRoot, 'a2a-threads.json'),
      ledgerFiles: {
        state: 'a2a-state.json',
        contacts: 'a2a-contacts.json',
        approvals: 'a2a-approvals.json',
        inbox: 'a2a-data/inbox',
        processed: 'a2a-data/inbox/.processed',
        sent: 'a2a-data/sent',
        outbox: 'a2a-data/outbox',
      },
    },
    a2a: { transport: 'direct-http', discovery: true, port: null },
    pinnedVersions: {},
    schedules: [],
    resourceCaps: { cpu: null, memoryMb: null, diskMb: null },
    audit: { enabled: true, dir: 'a2a-logs' },
    // v2.2 多身份并存（architecture §19/§21）：identityLabel=身份标签；online=用户在线意图；
    // announceScope=可见/广播范围；autoOnlineOnEnvironmentEnter=进入绑定环境时自动上线
    // （默认 profile=true，其它 profile 默认 false 由用户手动开）。
    identityLabel: '',
    online: false,
    announceScope: 'bound-environment',
    autoOnlineOnEnvironmentEnter: true,
    legacyBaseline: LEGACY_BASELINE_VERSION,
    lastActiveAt: null,
    revision: 1,
    updatedAt: now,
  }
  return { environment, profile }
}

/** 归一化 draft → Profile（填默认值、cloud 别名、schemaVersion、更新时间）。
 *  不修改 revision（由 store 决定）；不校验（调用方走 validateProfile）。 */
export function normalizeProfileDraft(draft, opts = {}) {
  const base = legacyDefaults(opts).profile
  const src = (draft && typeof draft === 'object' && !Array.isArray(draft)) ? draft : {}
  const now = isoNow(opts.now)
  const merged = { ...base }
  const copyKeys = ['role', 'instruction', 'workspaceRoot', 'legacyBaseline']
  for (const k of copyKeys) if (k in src) merged[k] = src[k]
  if ('displayName' in src) merged.displayName = typeof src.displayName === 'string' ? src.displayName.trim() : src.displayName
  if ('id' in src) merged.id = src.id
  if ('environmentId' in src) merged.environmentId = src.environmentId
  if ('runtime' in src && src.runtime && typeof src.runtime === 'object') {
    const target = normalizeRuntimeTarget(src.runtime.target)
    merged.runtime = { target: (target ?? src.runtime.target), nodeId: src.runtime.nodeId ?? null }
  }
  for (const k of ['capabilities', 'toolPolicy', 'preset', 'model', 'identity', 'storage', 'a2a',
    'pinnedVersions', 'schedules', 'resourceCaps', 'audit', 'lastActiveAt']) {
    if (k in src) merged[k] = src[k]
  }
  if ('identityLabel' in src) merged.identityLabel = typeof src.identityLabel === 'string' ? src.identityLabel.trim() : src.identityLabel
  if ('online' in src) merged.online = src.online
  if ('announceScope' in src) merged.announceScope = src.announceScope
  // 新建 profile 默认不随环境自动上线（默认 profile 由 legacyDefaults 直接给出 true）
  merged.autoOnlineOnEnvironmentEnter = ('autoOnlineOnEnvironmentEnter' in src)
    ? src.autoOnlineOnEnvironmentEnter
    : false
  merged.schemaVersion = SCHEMA_VERSION
  merged.updatedAt = now
  return merged
}

/** 字段级人话错误（把 M0 issue 转成一行可读文本）。 */
export function describeIssues(issues) {
  return (issues ?? []).map((x) => (x.path ? x.path + ': ' : '') + x.message).join('; ')
}

/** dry-run 对比 legacy 默认值（浅层键集 + 序列化值）；返回差异列表。 */
export function diffAgainstLegacy(profile, opts = {}) {
  const legacy = legacyDefaults(opts).profile
  const diffs = []
  const skip = new Set(['revision', 'updatedAt'])
  const keys = new Set([...Object.keys(legacy), ...Object.keys(profile ?? {})])
  for (const k of keys) {
    if (skip.has(k)) continue
    const a = JSON.stringify(legacy[k] ?? null)
    const b = JSON.stringify(profile?.[k] ?? null)
    if (a !== b) diffs.push({ key: k, legacy: legacy[k] ?? null, current: profile?.[k] ?? null })
  }
  return { equivalent: diffs.length === 0, diffs }
}
