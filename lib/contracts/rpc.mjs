// M0 契约层：RPC 方法名 v1 冻结枚举与请求校验（architecture.md §15）
// 冻结规则：实现期只允许向后兼容增量（新增可选字段/新方法）；破坏性变更升 v2。
// 向后兼容补充（2026-01-01，来自 §1 草案）：capability.get / profile.validate / profile.resetToLegacy。
// 纯模块：无宿主依赖、无 I/O。

export const RPC = Object.freeze({
  ENVIRONMENT_LIST: 'environment.list',
  ENVIRONMENT_UPSERT: 'environment.upsert',
  ENVIRONMENT_REMOVE: 'environment.remove',
  PROFILE_LIST: 'profile.list',
  PROFILE_GET: 'profile.get',
  PROFILE_CREATE: 'profile.create',
  PROFILE_UPDATE: 'profile.update',
  PROFILE_REMOVE: 'profile.remove',
  PROFILE_ACTIVATE: 'profile.activate', // 旧导出保留（v2.2 由 setOnline/setVisibility 取代；向后兼容）
  PROFILE_ACTIVATION_STATE: 'profile.activationState', // 旧导出保留（v2.2 由 onlineStates 取代；向后兼容）
  PROFILE_SET_ONLINE: 'profile.setOnline',
  PROFILE_SET_VISIBILITY: 'profile.setVisibility',
  PROFILE_ONLINE_STATES: 'profile.onlineStates',
  PROFILE_ENTER_ENVIRONMENT: 'profile.enterEnvironment',
  PROFILE_OBSERVATIONS: 'profile.observations',
  SESSION_BINDING: 'session.binding',
  PROFILE_VALIDATE: 'profile.validate',
  PROFILE_RESET_TO_LEGACY: 'profile.resetToLegacy',
  CAPABILITY_LIST: 'capability.list',
  CAPABILITY_GET: 'capability.get',
  CAPABILITY_REFRESH: 'capability.refresh',
  CAPABILITY_PLAN_ASSIGN: 'capability.planAssign',
  RUNTIME_STATUS: 'runtime.status',
  RUNTIME_SET_TARGET: 'runtime.setTarget',
  SYNC_STATUS: 'sync.status',
  SYNC_RETRY: 'sync.retry',
  SYNC_DIFF: 'sync.diff',
  NODE_LIST: 'node.list',
  NODE_PAIR: 'node.pair',
  NODE_REMOVE: 'node.remove',
  NODE_HEARTBEAT_STATUS: 'node.heartbeatStatus',
  PAIRING_LIST_PENDING: 'pairing.listPending',
  PAIRING_DECIDE: 'pairing.decide',
  CONFLICT_LIST: 'conflict.list',
  CONFLICT_RESOLVE: 'conflict.resolve',
  MIGRATION_PREFLIGHT: 'migration.preflight',
  MIGRATION_START: 'migration.start',
  MIGRATION_STATUS: 'migration.status',
  MIGRATION_CANCEL: 'migration.cancel',
  MIGRATION_ROLLBACK: 'migration.rollback',
})

export const RPC_METHODS = Object.freeze(Object.values(RPC))

export const RUNTIME_TARGETS_RPC = Object.freeze(['local', 'cloud-node'])
export const CONFLICT_RESOLUTIONS = Object.freeze(['local', 'cloud', 'merge-nonconflict', 'independent'])
export const ANNOUNCE_SCOPES = Object.freeze(['bound-environment', 'lan-only', 'paired-only'])
export const PAIRING_DECISIONS = Object.freeze(['approve', 'reject'])

// M0 收口（runtime-coexistence §5）：阶段 B 接口标记为实验契约。
// phase:'A' 本地可用/契约稳定；phase:'B' 云沙箱/迁移，试点验证前保持实验状态。
export const EXPERIMENTAL_RPCS = Object.freeze([
  'sync.status', 'sync.retry', 'sync.diff',
  'node.list', 'node.pair', 'node.remove', 'node.heartbeatStatus',
  'conflict.list', 'conflict.resolve',
  'migration.preflight', 'migration.start', 'migration.status', 'migration.cancel', 'migration.rollback',
])

// 列表类方法（M0 收口）：未支持必须返回 {ok:false,error:makeUnsupportedError(method)}，
// 禁止返回空数组冒充「无数据」。空结果只能为 {ok:true, items:[]}。
export const LIST_RPCS = Object.freeze([
  'environment.list', 'profile.list', 'profile.onlineStates', 'profile.observations',
  'capability.list', 'pairing.listPending', 'node.list', 'conflict.list',
])

export function isExperimentalRpc(method) {
  return typeof method === 'string' && EXPERIMENTAL_RPCS.includes(method)
}

// 方法元数据：required 必填参数、optional 可选参数、mutating 是否改变状态。
// phase/experimental：阶段与实验契约标记（向后兼容追加）。
export const RPC_META = Object.freeze({
  'environment.list': { required: [], optional: [], phase: 'A', experimental: false },
  'environment.upsert': { required: ['environment'], optional: [], phase: 'A', experimental: false },
  'environment.remove': { required: ['environmentId'], optional: [], phase: 'A', experimental: false },
  'profile.list': { required: [], optional: ['environmentId'], phase: 'A', experimental: false },
  'profile.get': { required: ['profileId'], optional: [], phase: 'A', experimental: false },
  'profile.create': { required: ['profile'], optional: [], phase: 'A', experimental: false },
  'profile.update': { required: ['profileId', 'patch', 'expectedRevision'], optional: [], phase: 'A', experimental: false },
  'profile.remove': { required: ['profileId', 'confirm'], optional: [], phase: 'A', experimental: false },
  'profile.activate': { required: ['profileId'], optional: [], phase: 'A', experimental: false },
  'profile.activationState': { required: [], optional: ['environmentId'], phase: 'A', experimental: false },
  'profile.setOnline': { required: ['profileId', 'online'], optional: ['announceScope', 'nodeId'], phase: 'A', experimental: false },
  'profile.setVisibility': { required: ['profileId', 'announceScope'], optional: [], phase: 'A', experimental: false },
  'profile.onlineStates': { required: [], optional: ['environmentId', 'profileId'], phase: 'A', experimental: false },
  'profile.enterEnvironment': { required: ['environmentId'], optional: [], phase: 'A', experimental: false },
  'profile.observations': { required: [], optional: ['environmentId', 'profileId'], phase: 'A', experimental: false },
  'session.binding': { required: ['sessionId'], optional: [], phase: 'A', experimental: false },
  'profile.validate': { required: ['profile'], optional: [], phase: 'A', experimental: false },
  'profile.resetToLegacy': { required: [], optional: ['profileId'], phase: 'A', experimental: false },
  'capability.list': { required: [], optional: ['profileId', 'filter', 'kind'], phase: 'A', experimental: false },
  'capability.get': { required: ['sourceId'], optional: [], phase: 'A', experimental: false },
  'capability.refresh': { required: [], optional: [], phase: 'A', experimental: false },
  'capability.planAssign': { required: ['profileId', 'sourceId'], optional: ['config'], phase: 'A', experimental: false },
  'runtime.status': { required: [], optional: ['profileId'], phase: 'A', experimental: false },
  'runtime.setTarget': { required: ['profileId', 'target'], optional: ['nodeId'], phase: 'A', experimental: false },
  'sync.status': { required: ['profileId'], optional: [], phase: 'B', experimental: true },
  'sync.retry': { required: ['profileId'], optional: [], phase: 'B', experimental: true },
  'sync.diff': { required: ['profileId'], optional: [], phase: 'B', experimental: true },
  'node.list': { required: [], optional: [], phase: 'B', experimental: true },
  'node.pair': { required: ['endpoint', 'pairingPayload'], optional: [], phase: 'B', experimental: true },
  'node.remove': { required: ['nodeId'], optional: [], phase: 'B', experimental: true },
  'node.heartbeatStatus': { required: [], optional: ['nodeId'], phase: 'B', experimental: true },
  'pairing.listPending': { required: [], optional: ['profileId'], phase: 'A', experimental: false },
  'pairing.decide': { required: ['requestId', 'decision'], optional: ['profileId'], phase: 'A', experimental: false },
  'conflict.list': { required: [], optional: ['jobId'], phase: 'B', experimental: true },
  'conflict.resolve': { required: ['conflictId', 'resolution', 'apply'], optional: [], phase: 'B', experimental: true },
  'migration.preflight': { required: ['profileId', 'from', 'to'], optional: [], phase: 'B', experimental: true },
  'migration.start': { required: [], optional: ['profileId', 'from', 'to', 'options'], phase: 'B', experimental: true },
  'migration.status': { required: [], optional: ['jobId'], phase: 'B', experimental: true },
  'migration.cancel': { required: ['jobId'], optional: [], phase: 'B', experimental: true },
  'migration.rollback': { required: ['jobId'], optional: [], phase: 'B', experimental: true },
})

export function isRpcMethod(method) {
  return typeof method === 'string' && RPC_METHODS.includes(method)
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** RPC 请求校验：返回 { ok, issues[] }。
 *  检查：方法已登记、params 为对象、required 参数存在且非 undefined/null、枚举参数合法、
 *  profile.remove 必须 confirm===true、profile.update.expectedRevision 为非负整数。 */
export function validateRpcRequest(method, params) {
  const issues = []
  if (!isRpcMethod(method)) {
    return { ok: false, issues: [{ path: 'method', code: 'invalid_enum', message: 'unknown RPC method: ' + String(method) }] }
  }
  const p = params === undefined ? {} : params
  if (!isPlainObject(p)) {
    return { ok: false, issues: [{ path: 'params', code: 'invalid_type', message: 'params must be an object' }] }
  }
  const meta = RPC_META[method]
  for (const key of meta.required) {
    if (!(key in p) || p[key] === undefined || p[key] === null) {
      issues.push({ path: key, code: 'required', message: 'missing required param: ' + key })
    }
  }
  if (method === RPC.RUNTIME_SET_TARGET && p.target !== undefined && !RUNTIME_TARGETS_RPC.includes(p.target)) {
    issues.push({ path: 'target', code: 'invalid_enum', message: 'target must be one of: ' + RUNTIME_TARGETS_RPC.join('|') })
  }
  if (method === RPC.CONFLICT_RESOLVE && p.resolution !== undefined && !CONFLICT_RESOLUTIONS.includes(p.resolution)) {
    issues.push({ path: 'resolution', code: 'invalid_enum', message: 'resolution must be one of: ' + CONFLICT_RESOLUTIONS.join('|') })
  }
  if (method === RPC.PROFILE_REMOVE && p.confirm !== undefined && p.confirm !== true) {
    issues.push({ path: 'confirm', code: 'invalid_value', message: 'confirm must be true (two-step delete)' })
  }
  if (method === RPC.PROFILE_UPDATE && p.expectedRevision !== undefined
    && !(Number.isInteger(p.expectedRevision) && p.expectedRevision >= 0)) {
    issues.push({ path: 'expectedRevision', code: 'invalid_type', message: 'expectedRevision must be a non-negative integer' })
  }
  if (method === RPC.CAPABILITY_LIST && p.filter !== undefined && !['all', 'assigned', 'available'].includes(p.filter)) {
    issues.push({ path: 'filter', code: 'invalid_enum', message: 'filter must be one of: all|assigned|available' })
  }
  if (method === RPC.PROFILE_SET_ONLINE) {
    if (p.online !== undefined && typeof p.online !== 'boolean') {
      issues.push({ path: 'online', code: 'invalid_type', message: 'online must be boolean' })
    }
    if (p.announceScope !== undefined && !ANNOUNCE_SCOPES.includes(p.announceScope)) {
      issues.push({ path: 'announceScope', code: 'invalid_enum', message: 'announceScope must be one of: ' + ANNOUNCE_SCOPES.join('|') })
    }
  }
  if (method === RPC.PROFILE_SET_VISIBILITY && p.announceScope !== undefined && !ANNOUNCE_SCOPES.includes(p.announceScope)) {
    issues.push({ path: 'announceScope', code: 'invalid_enum', message: 'announceScope must be one of: ' + ANNOUNCE_SCOPES.join('|') })
  }
  if (method === RPC.PAIRING_DECIDE && p.decision !== undefined && !PAIRING_DECISIONS.includes(p.decision)) {
    issues.push({ path: 'decision', code: 'invalid_enum', message: 'decision must be one of: ' + PAIRING_DECISIONS.join('|') })
  }
  return { ok: issues.length === 0, issues }
}

/** 列表类 RPC 结果契约（M0 收口）：
 *  - 成功：{ ok:true, items:[...] }（空数组 = 确实无数据）
 *  - 未支持：{ ok:false, error:{ code:'NOT_SUPPORTED', message, retryable:false,
 *              details:{ method, experimental:true } } }
 *  - 其它错误：{ ok:false, error:<makeError 形状> }（保留既有错误口径）
 *  返回 { ok, kind:'ok'|'empty'|'unsupported'|'error'|'invalid', issues[] }。
 *  裸数组、空对象、以及未支持却返回空 items 一律判 invalid，防止「未支持 vs 无数据」混淆。 */
export function validateListResult(method, result) {
  const issues = []
  if (!isRpcMethod(method) || !LIST_RPCS.includes(method)) {
    return { ok: false, kind: 'invalid', issues: [{ path: 'method', code: 'invalid_enum', message: 'not a list RPC: ' + String(method) }] }
  }
  if (!isPlainObject(result)) {
    return { ok: false, kind: 'invalid', issues: [{ path: '', code: 'invalid_type', message: 'list result must be {ok, items|error}' }] }
  }
  if (typeof result.ok !== 'boolean') {
    return { ok: false, kind: 'invalid', issues: [{ path: 'ok', code: 'invalid_type', message: 'ok must be boolean' }] }
  }
  if (result.ok === true) {
    if (!Array.isArray(result.items)) {
      return { ok: false, kind: 'invalid', issues: [{ path: 'items', code: 'invalid_type', message: 'ok result must have items[] (empty array means no data)' }] }
    }
    return { ok: true, kind: result.items.length ? 'ok' : 'empty', issues }
  }
  const err = result.error
  if (!isPlainObject(err) || typeof err.code !== 'string' || typeof err.message !== 'string' || typeof err.retryable !== 'boolean') {
    return { ok: false, kind: 'invalid', issues: [{ path: 'error', code: 'invalid_type', message: 'error result must carry error body {code,message,retryable,details?}' }] }
  }
  if (err.code === 'NOT_SUPPORTED') {
    if (!err.details || err.details.method !== method || err.details.experimental !== true || err.retryable !== false) {
      return { ok: false, kind: 'invalid', issues: [{ path: 'error', code: 'invalid_value', message: 'NOT_SUPPORTED must carry details.method=method, details.experimental=true, retryable=false' }] }
    }
    if ('items' in result) {
      return { ok: false, kind: 'invalid', issues: [{ path: 'items', code: 'invalid_value', message: 'NOT_SUPPORTED result must not carry items' }] }
    }
    return { ok: true, kind: 'unsupported', issues }
  }
  return { ok: true, kind: 'error', issues }
}
