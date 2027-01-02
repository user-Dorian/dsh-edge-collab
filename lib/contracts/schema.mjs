// M0 契约层：数据结构 schema v1 与轻量校验函数
// 依据 specs/004-edge-agent-modules/architecture.md §3/§14/§15。
// 纯模块：无宿主依赖、无 I/O、无业务判定。
// 校验返回 { ok, issues:[{path, code, message}] }；字段级 issue，不抛异常（makeError 除外）。
// 未知 schemaVersion：拒绝（不猜测）——issue code=schema_version_unsupported，RPC 层映射 PROFILE_INVALID。

import { isErrorCode } from './errors.mjs'

export const SCHEMA_VERSION = 1

export const ISSUE_CODES = Object.freeze({
  REQUIRED: 'required',
  INVALID_TYPE: 'invalid_type',
  INVALID_ENUM: 'invalid_enum',
  INVALID_VALUE: 'invalid_value',
  DUPLICATE: 'duplicate',
  SCHEMA_VERSION_UNSUPPORTED: 'schema_version_unsupported',
})

export const ENVIRONMENT_KINDS = Object.freeze(['local-lan', 'community', 'enterprise'])
export const RUNTIME_TARGETS = Object.freeze(['local', 'cloud-node'])
export const RUNTIME_TARGET_ALIASES = Object.freeze({ cloud: 'cloud-node' })
export const RUNTIME_MODE_STATES = Object.freeze(['ready', 'starting', 'frozen', 'offline', 'error'])
export const CAPABILITY_KINDS = Object.freeze(['plugin', 'skill', 'model-profile', 'preset'])
export const CAPABILITY_STATES = Object.freeze(['installed', 'updating', 'broken'])
export const COMPAT_LOCAL = Object.freeze(['supported', 'unsupported', 'requires-sandbox'])
export const NODE_STATUSES = Object.freeze(['paired', 'online', 'offline', 'incompatible'])
export const SYNC_STATUSES = Object.freeze(['synced', 'pending', 'syncing', 'failed', 'incompatible'])
export const CONFLICT_KINDS = Object.freeze(['file', 'ledger', 'task'])
export const CONFLICT_STATUSES = Object.freeze(['open', 'resolved-local', 'resolved-cloud', 'resolved-merged', 'resolved-independent'])
export const TASK_PHASES = Object.freeze(['received', 'queued', 'running', 'turn-done', 'reply-ready', 'sending', 'sent', 'terminal', 'failed', 'interrupted'])
export const MIGRATION_PHASES = Object.freeze(['preflight', 'freezing', 'frozen', 'snapshotting', 'transferring', 'materializing', 'verifying', 'switching', 'done', 'failed', 'rolling-back', 'rolled-back'])
// v2.2 多身份并存增补（§21）
export const ANNOUNCE_SCOPES = Object.freeze(['bound-environment', 'lan-only', 'paired-only'])
export const PAIRING_STATUSES = Object.freeze(['pending', 'approved', 'rejected'])
export const PAIRING_DECISIONS = Object.freeze(['approve', 'reject'])
// M0 收口（runtime-coexistence §2/§5）：按 Profile 的意图/观测、权限决策、阻塞原因。
// 观测五态：已关闭 / 已上线 / 无法确认（控制台断连等）/ 部署失败 / 功能未支持。
export const PROFILE_OBSERVATION_STATES = Object.freeze(['closed', 'online', 'unknown', 'deploy-failed', 'unsupported'])
// 阻塞原因枚举（profile 不可上线/不可执行的原因；人类可读文本另存 blockingMessage）。
export const PROFILE_BLOCK_CODES = Object.freeze([
  'user-off', 'node-offline', 'node-pairing-required', 'environment-mismatch',
  'lease-conflict', 'policy-unavailable', 'session-unbound', 'stale-binding',
  'deploy-failed', 'experimental-unsupported', 'profile-invalid',
])
// 工具执行前权限决策（与 M3 tool-policy 语义一致，新增会话绑定/策略不可用拒绝）。
export const PERMISSION_EFFECTS = Object.freeze(['allow', 'deny'])
export const PERMISSION_REASONS = Object.freeze([
  'allowed', 'not_edge_session',
  'malformed', 'escalation', 'popup_prone_tool_denied', 'result_report_no_local_write',
  'document_tool_blocked', 'tool_not_allowed', 'patch_unparsed',
  'path_check_failed', 'write_outside', 'read_outside',
  'session_unbound', 'stale_binding', 'policy_unavailable',
])

/** 'cloud' 是 v1 草案别名，规范化为 'cloud-node'。非法返回 null。 */
export function normalizeRuntimeTarget(v) {
  if (v === 'local' || v === 'cloud-node') return v
  if (v === 'cloud') return 'cloud-node'
  return null
}

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) }
function issue(issues, path, code, message) { issues.push({ path, code, message }) }

function reqString(obj, key, issues, path = key) {
  if (!(key in obj) || obj[key] === undefined || obj[key] === null) { issue(issues, path, ISSUE_CODES.REQUIRED, 'missing required field: ' + path); return false }
  if (typeof obj[key] !== 'string' || !obj[key].trim()) { issue(issues, path, ISSUE_CODES.INVALID_TYPE, path + ' must be a non-empty string'); return false }
  return true
}
function optString(obj, key, issues, path = key) {
  if (!(key in obj) || obj[key] === undefined) return
  if (typeof obj[key] !== 'string') issue(issues, path, ISSUE_CODES.INVALID_TYPE, path + ' must be a string')
}
function optNullableString(obj, key, issues, path = key) {
  if (!(key in obj) || obj[key] === undefined || obj[key] === null) return
  if (typeof obj[key] !== 'string') issue(issues, path, ISSUE_CODES.INVALID_TYPE, path + ' must be a string or null')
}
function reqEnum(obj, key, allowed, issues, path = key) {
  if (!(key in obj) || obj[key] === undefined || obj[key] === null) { issue(issues, path, ISSUE_CODES.REQUIRED, 'missing required field: ' + path); return }
  if (!allowed.includes(obj[key])) issue(issues, path, ISSUE_CODES.INVALID_ENUM, path + ' must be one of: ' + allowed.join('|'))
}
function optEnum(obj, key, allowed, issues, path = key) {
  if (!(key in obj) || obj[key] === undefined || obj[key] === null) return
  if (!allowed.includes(obj[key])) issue(issues, path, ISSUE_CODES.INVALID_ENUM, path + ' must be one of: ' + allowed.join('|'))
}
function optStringArray(obj, key, issues, path = key) {
  if (!(key in obj) || obj[key] === undefined) return
  if (!Array.isArray(obj[key]) || obj[key].some((x) => typeof x !== 'string')) issue(issues, path, ISSUE_CODES.INVALID_TYPE, path + ' must be an array of strings')
}
function reqInt(obj, key, issues, { min = 0, path = key } = {}) {
  if (!(key in obj) || obj[key] === undefined || obj[key] === null) { issue(issues, path, ISSUE_CODES.REQUIRED, 'missing required field: ' + path); return }
  if (!Number.isInteger(obj[key]) || obj[key] < min) issue(issues, path, ISSUE_CODES.INVALID_TYPE, path + ' must be an integer >= ' + min)
}
function optInt(obj, key, issues, { min = 0, path = key } = {}) {
  if (!(key in obj) || obj[key] === undefined || obj[key] === null) return
  if (!Number.isInteger(obj[key]) || obj[key] < min) issue(issues, path, ISSUE_CODES.INVALID_TYPE, path + ' must be an integer >= ' + min)
}
function checkVersion(obj, issues) {
  if (!('schemaVersion' in obj) || obj.schemaVersion === undefined) { issue(issues, 'schemaVersion', ISSUE_CODES.REQUIRED, 'missing schemaVersion'); return }
  if (obj.schemaVersion !== SCHEMA_VERSION) {
    issue(issues, 'schemaVersion', ISSUE_CODES.SCHEMA_VERSION_UNSUPPORTED, 'unsupported schemaVersion ' + JSON.stringify(obj.schemaVersion) + ' (expected ' + SCHEMA_VERSION + '); refuse to guess')
  }
}
function finish(issues) { return { ok: issues.length === 0, issues } }
function nonObj(issues) { issue(issues, '', ISSUE_CODES.INVALID_TYPE, 'value must be an object'); return finish(issues) }

export function validateSchemaVersion(value) {
  const issues = []
  if (value !== SCHEMA_VERSION) issue(issues, 'schemaVersion', ISSUE_CODES.SCHEMA_VERSION_UNSUPPORTED, 'unsupported schemaVersion ' + JSON.stringify(value) + ' (expected ' + SCHEMA_VERSION + ')')
  return finish(issues)
}

// ── Environment / Activation ──────────────────────────────────────────────
export function validateEnvironment(e) {
  const issues = []
  if (!isObj(e)) return nonObj(issues)
  reqString(e, 'environmentId', issues)
  reqString(e, 'name', issues)
  reqEnum(e, 'kind', ENVIRONMENT_KINDS, issues)
  optString(e, 'orgId', issues)
  optNullableString(e, 'nodeId', issues)
  optString(e, 'createdAt', issues)
  return finish(issues)
}

export function validateActivationState(a) {
  const issues = []
  if (!isObj(a)) return nonObj(issues)
  reqString(a, 'environmentId', issues)
  if (!('activeProfileId' in a)) issue(issues, 'activeProfileId', ISSUE_CODES.REQUIRED, 'missing activeProfileId (string|null)')
  else if (a.activeProfileId !== null && typeof a.activeProfileId !== 'string') issue(issues, 'activeProfileId', ISSUE_CODES.INVALID_TYPE, 'activeProfileId must be string or null')
  reqInt(a, 'epoch', issues)
  optNullableString(a, 'runtimeId', issues)
  optNullableString(a, 'heldSince', issues)
  optNullableString(a, 'leaseExpiresAt', issues)
  return finish(issues)
}

// v2.2：OnlineState 取代 ActivationState（每 profile 一条，可多条并存）；旧 validateActivationState 保留兼容。
export function validateOnlineState(o) {
  const issues = []
  if (!isObj(o)) return nonObj(issues)
  reqString(o, 'profileId', issues)
  if (typeof o.online !== 'boolean') {
    if (o.online === undefined) issue(issues, 'online', ISSUE_CODES.REQUIRED, 'missing online (boolean)')
    else issue(issues, 'online', ISSUE_CODES.INVALID_TYPE, 'online must be boolean')
  }
  reqEnum(o, 'announceScope', ANNOUNCE_SCOPES, issues)
  optString(o, 'environmentId', issues)
  if ('runtimeTarget' in o && o.runtimeTarget !== undefined && o.runtimeTarget !== null && !normalizeRuntimeTarget(o.runtimeTarget)) {
    issue(issues, 'runtimeTarget', ISSUE_CODES.INVALID_ENUM, 'runtimeTarget must be one of: local|cloud-node')
  }
  optNullableString(o, 'nodeId', issues)
  optNullableString(o, 'runtimeId', issues)
  optInt(o, 'epoch', issues)
  optNullableString(o, 'heldSince', issues)
  optNullableString(o, 'leaseExpiresAt', issues)
  optNullableString(o, 'lastOnlineAt', issues)
  optNullableString(o, 'reason', issues)
  return finish(issues)
}

/** 多身份在线列表（profile.onlineStates 响应）。 */
export function validateOnlineStates(list) {
  const issues = []
  if (!Array.isArray(list)) return { ok: false, issues: [{ path: '', code: ISSUE_CODES.INVALID_TYPE, message: 'value must be an array' }] }
  list.forEach((o, i) => {
    const r = validateOnlineState(o)
    for (const x of r.issues) issues.push({ path: '[' + i + ']' + (x.path ? '.' + x.path : ''), code: x.code, message: x.message })
  })
  return finish(issues)
}

/** 会话→Profile 绑定（runtime-coexistence §2.1）：创建时绑定 profileId、已应用
 *  配置 revision、运行实例与代次；子会话继承并带 parentSessionId。字段追加可选，
 *  校验只查必填与类型。 */
export function validateSessionBinding(b) {
  const issues = []
  if (!isObj(b)) return nonObj(issues)
  reqString(b, 'sessionId', issues)
  reqString(b, 'profileId', issues)
  reqInt(b, 'profileRevision', issues)
  reqString(b, 'runtimeInstanceId', issues)
  reqInt(b, 'epoch', issues)
  if ('runtimeTarget' in b && b.runtimeTarget !== undefined && b.runtimeTarget !== null && !normalizeRuntimeTarget(b.runtimeTarget)) {
    issue(issues, 'runtimeTarget', ISSUE_CODES.INVALID_ENUM, 'runtimeTarget must be one of: local|cloud-node')
  }
  optNullableString(b, 'parentSessionId', issues)
  optString(b, 'policyDigest', issues)
  optString(b, 'boundAt', issues)
  if ('child' in b && b.child !== undefined && typeof b.child !== 'boolean') issue(issues, 'child', ISSUE_CODES.INVALID_TYPE, 'child must be boolean')
  return finish(issues)
}

/** 按 Profile 的观测状态（runtime-coexistence §2.4）：区分用户上线意图（onlineIntent）
 *  与运行端观测（observedState），附最后观测时间、阻塞原因；不得用意图冒充观测。 */
export function validateProfileObservation(o) {
  const issues = []
  if (!isObj(o)) return nonObj(issues)
  reqString(o, 'profileId', issues)
  if (typeof o.onlineIntent !== 'boolean') {
    if (o.onlineIntent === undefined) issue(issues, 'onlineIntent', ISSUE_CODES.REQUIRED, 'missing onlineIntent (boolean)')
    else issue(issues, 'onlineIntent', ISSUE_CODES.INVALID_TYPE, 'onlineIntent must be boolean')
  }
  reqEnum(o, 'observedState', PROFILE_OBSERVATION_STATES, issues)
  if (o.runtimeTarget === undefined || o.runtimeTarget === null) issue(issues, 'runtimeTarget', ISSUE_CODES.REQUIRED, 'missing runtimeTarget')
  else if (!normalizeRuntimeTarget(o.runtimeTarget)) issue(issues, 'runtimeTarget', ISSUE_CODES.INVALID_ENUM, 'runtimeTarget must be one of: local|cloud-node')
  optNullableString(o, 'nodeId', issues)
  optInt(o, 'profileRevision', issues)
  optNullableString(o, 'runtimeInstanceId', issues)
  optInt(o, 'epoch', issues)
  optNullableString(o, 'lastObservedAt', issues)
  optNullableString(o, 'blockingCode', issues)
  if ('blockingCode' in o && typeof o.blockingCode === 'string' && o.blockingCode && !PROFILE_BLOCK_CODES.includes(o.blockingCode)) {
    issue(issues, 'blockingCode', ISSUE_CODES.INVALID_ENUM, 'blockingCode must be one of: ' + PROFILE_BLOCK_CODES.join('|'))
  }
  optNullableString(o, 'blockingMessage', issues)
  return finish(issues)
}

/** 多身份观测列表（profile.observations 响应 / 前端身份行）。 */
export function validateProfileObservations(list) {
  const issues = []
  if (!Array.isArray(list)) return { ok: false, issues: [{ path: '', code: ISSUE_CODES.INVALID_TYPE, message: 'value must be an array' }] }
  list.forEach((o, i) => {
    const r = validateProfileObservation(o)
    for (const x of r.issues) issues.push({ path: '[' + i + ']' + (x.path ? '.' + x.path : ''), code: x.code, message: x.message })
  })
  return finish(issues)
}

/** 能力分配计划动作（capability.planAssign 结果契约）。 */
export const CAPABILITY_PLAN_ACTIONS = Object.freeze(['assign', 'update', 'enable'])

/** capability.planAssign 结果 plan 契约：必须携带分派时刻的 profile revision，
 *  供前端「计划→确认→应用」链以 expectedRevision 核对（冲突即拒，不静默覆盖）。 */
export function validateCapabilityAssignPlan(p) {
  const issues = []
  if (!isObj(p)) return nonObj(issues)
  reqString(p, 'profileId', issues)
  reqString(p, 'sourceId', issues)
  reqEnum(p, 'action', CAPABILITY_PLAN_ACTIONS, issues)
  if (p.enabled !== true) issue(issues, 'enabled', ISSUE_CODES.INVALID_VALUE, 'plan.enabled must be true')
  reqInt(p, 'revision', issues)
  if (p.target !== undefined && p.target !== null && normalizeRuntimeTarget(p.target) === null) {
    issue(issues, 'target', ISSUE_CODES.INVALID_ENUM, 'target must be local|cloud-node')
  }
  if ('changes' in p && p.changes !== undefined && p.changes !== null && !Array.isArray(p.changes)) {
    issue(issues, 'changes', ISSUE_CODES.INVALID_TYPE, 'changes must be an array')
  }
  if ('warnings' in p && p.warnings !== undefined && p.warnings !== null && !Array.isArray(p.warnings)) {
    issue(issues, 'warnings', ISSUE_CODES.INVALID_TYPE, 'warnings must be an array')
  }
  if (p.config !== undefined && p.config !== null && !isObj(p.config)) {
    issue(issues, 'config', ISSUE_CODES.INVALID_TYPE, 'config must be object or null')
  }
  return finish(issues)
}

/** 工具执行前权限决策（pre-execute 围栏输出契约）：allow/deny + 原因 + 可选说明；
 *  缺少会话绑定/绑定过期/策略不可用必须 deny（fail-closed），不得静默放行。 */
export function validatePermissionDecision(d) {
  const issues = []
  if (!isObj(d)) return nonObj(issues)
  reqEnum(d, 'effect', PERMISSION_EFFECTS, issues)
  reqEnum(d, 'reason', PERMISSION_REASONS, issues)
  optNullableString(d, 'profileId', issues)
  optNullableString(d, 'sessionId', issues)
  if ('tool' in d && d.tool !== undefined && d.tool !== null && typeof d.tool !== 'string') issue(issues, 'tool', ISSUE_CODES.INVALID_TYPE, 'tool must be string or null')
  if ('target' in d && d.target !== undefined && d.target !== null && typeof d.target !== 'string') issue(issues, 'target', ISSUE_CODES.INVALID_TYPE, 'target must be string or null')
  optString(d, 'message', issues)
  return finish(issues)
}

/** 陌生配对待确认请求（pairing.listPending / pairing/requested）。 */
export function validatePairingRequest(p) {
  const issues = []
  if (!isObj(p)) return nonObj(issues)
  reqString(p, 'requestId', issues)
  reqString(p, 'deviceId', issues)
  reqString(p, 'profileId', issues)
  optString(p, 'displayName', issues)
  optString(p, 'environmentId', issues)
  reqEnum(p, 'status', PAIRING_STATUSES, issues)
  optString(p, 'createdAt', issues)
  optNullableString(p, 'decidedAt', issues)
  optEnum(p, 'decision', PAIRING_DECISIONS, issues)
  return finish(issues)
}

// ── ProfileManifest（v2 泛化为 AgentProfile）──────────────────────────────
export function validateProfile(p) {
  const issues = []
  if (!isObj(p)) return nonObj(issues)
  checkVersion(p, issues)
  reqString(p, 'id', issues)
  reqString(p, 'displayName', issues)
  reqString(p, 'environmentId', issues)
  if (!isObj(p.runtime)) {
    if (p.runtime === undefined) issue(issues, 'runtime', ISSUE_CODES.REQUIRED, 'missing runtime')
    else issue(issues, 'runtime', ISSUE_CODES.INVALID_TYPE, 'runtime must be an object')
  } else {
    if (p.runtime.target === undefined || p.runtime.target === null) issue(issues, 'runtime.target', ISSUE_CODES.REQUIRED, 'missing runtime.target')
    else if (!normalizeRuntimeTarget(p.runtime.target)) issue(issues, 'runtime.target', ISSUE_CODES.INVALID_ENUM, 'runtime.target must be one of: local|cloud-node')
    optNullableString(p.runtime, 'nodeId', issues, 'runtime.nodeId')
  }
  if (!Array.isArray(p.capabilities)) {
    if (p.capabilities === undefined) issue(issues, 'capabilities', ISSUE_CODES.REQUIRED, 'missing capabilities[]')
    else issue(issues, 'capabilities', ISSUE_CODES.INVALID_TYPE, 'capabilities must be an array')
  } else {
    const seen = new Set()
    p.capabilities.forEach((c, i) => {
      const at = 'capabilities[' + i + ']'
      if (!isObj(c)) { issue(issues, at, ISSUE_CODES.INVALID_TYPE, 'capability entry must be an object'); return }
      reqString(c, 'sourceId', issues, at + '.sourceId')
      if (typeof c.enabled !== 'boolean') issue(issues, at + '.enabled', ISSUE_CODES.INVALID_TYPE, at + '.enabled must be boolean')
      if (c.config !== undefined && !isObj(c.config)) issue(issues, at + '.config', ISSUE_CODES.INVALID_TYPE, at + '.config must be an object')
      optNullableString(c, 'pinnedVersion', issues, at + '.pinnedVersion')
      if (typeof c.sourceId === 'string' && c.sourceId) {
        if (seen.has(c.sourceId)) issue(issues, at + '.sourceId', ISSUE_CODES.DUPLICATE, 'duplicate capability sourceId: ' + c.sourceId)
        seen.add(c.sourceId)
      }
    })
  }
  if (!isObj(p.toolPolicy)) {
    if (p.toolPolicy === undefined) issue(issues, 'toolPolicy', ISSUE_CODES.REQUIRED, 'missing toolPolicy')
    else issue(issues, 'toolPolicy', ISSUE_CODES.INVALID_TYPE, 'toolPolicy must be an object')
  } else {
    optStringArray(p.toolPolicy, 'allowTools', issues, 'toolPolicy.allowTools')
    optStringArray(p.toolPolicy, 'denyTools', issues, 'toolPolicy.denyTools')
    optStringArray(p.toolPolicy, 'readRoots', issues, 'toolPolicy.readRoots')
    optStringArray(p.toolPolicy, 'writeRoots', issues, 'toolPolicy.writeRoots')
  }
  reqInt(p, 'revision', issues)
  optString(p, 'role', issues)
  optString(p, 'instruction', issues)
  // v2.2 多身份并存字段（可选，缺省由 M2 补默认）
  optString(p, 'identityLabel', issues)
  if ('online' in p && p.online !== undefined && typeof p.online !== 'boolean') issue(issues, 'online', ISSUE_CODES.INVALID_TYPE, 'online must be boolean')
  optEnum(p, 'announceScope', ANNOUNCE_SCOPES, issues)
  if ('autoOnlineOnEnvironmentEnter' in p && p.autoOnlineOnEnvironmentEnter !== undefined && typeof p.autoOnlineOnEnvironmentEnter !== 'boolean') {
    issue(issues, 'autoOnlineOnEnvironmentEnter', ISSUE_CODES.INVALID_TYPE, 'autoOnlineOnEnvironmentEnter must be boolean')
  }
  optString(p, 'workspaceRoot', issues)
  if ('storage' in p && p.storage !== undefined && typeof p.storage !== 'string' && !isObj(p.storage)) issue(issues, 'storage', ISSUE_CODES.INVALID_TYPE, 'storage must be string or object')
  if ('identity' in p && p.identity !== undefined) {
    if (!isObj(p.identity)) issue(issues, 'identity', ISSUE_CODES.INVALID_TYPE, 'identity must be an object')
    else {
      optString(p.identity, 'deviceId', issues, 'identity.deviceId')
      optString(p.identity, 'keyRef', issues, 'identity.keyRef')
      optString(p.identity, 'displayName', issues, 'identity.displayName')
    }
  }
  if ('model' in p && p.model !== undefined && !isObj(p.model)) issue(issues, 'model', ISSUE_CODES.INVALID_TYPE, 'model must be an object')
  if ('a2a' in p && p.a2a !== undefined && !isObj(p.a2a)) issue(issues, 'a2a', ISSUE_CODES.INVALID_TYPE, 'a2a must be an object')
  if ('pinnedVersions' in p && p.pinnedVersions !== undefined) {
    if (!isObj(p.pinnedVersions)) issue(issues, 'pinnedVersions', ISSUE_CODES.INVALID_TYPE, 'pinnedVersions must be an object')
    else for (const [k, v] of Object.entries(p.pinnedVersions)) if (typeof v !== 'string') issue(issues, 'pinnedVersions.' + k, ISSUE_CODES.INVALID_TYPE, 'pinned version must be a string')
  }
  if ('schedules' in p && p.schedules !== undefined && !Array.isArray(p.schedules)) issue(issues, 'schedules', ISSUE_CODES.INVALID_TYPE, 'schedules must be an array')
  if ('resourceCaps' in p && p.resourceCaps !== undefined && !isObj(p.resourceCaps)) issue(issues, 'resourceCaps', ISSUE_CODES.INVALID_TYPE, 'resourceCaps must be an object')
  if ('audit' in p && p.audit !== undefined && !isObj(p.audit)) issue(issues, 'audit', ISSUE_CODES.INVALID_TYPE, 'audit must be an object')
  optString(p, 'updatedAt', issues)
  return finish(issues)
}

// ── CapabilitySourceEntry / CapabilityBundle ──────────────────────────────
export function validateCapabilityEntry(e) {
  const issues = []
  if (!isObj(e)) return nonObj(issues)
  reqString(e, 'sourceId', issues)
  reqEnum(e, 'kind', CAPABILITY_KINDS, issues)
  optString(e, 'name', issues)
  if ('package' in e && e.package !== undefined) {
    if (!isObj(e.package)) issue(issues, 'package', ISSUE_CODES.INVALID_TYPE, 'package must be an object')
    else {
      optString(e.package, 'name', issues, 'package.name')
      optString(e.package, 'version', issues, 'package.version')
      optString(e.package, 'integrity', issues, 'package.integrity')
    }
  }
  if ('provides' in e && e.provides !== undefined) {
    if (!isObj(e.provides)) issue(issues, 'provides', ISSUE_CODES.INVALID_TYPE, 'provides must be an object')
    else {
      optStringArray(e.provides, 'tools', issues, 'provides.tools')
      optStringArray(e.provides, 'skills', issues, 'provides.skills')
      if ('ui' in e.provides && typeof e.provides.ui !== 'boolean') issue(issues, 'provides.ui', ISSUE_CODES.INVALID_TYPE, 'provides.ui must be boolean')
    }
  }
  if ('executionSides' in e && e.executionSides !== undefined && !isObj(e.executionSides)) issue(issues, 'executionSides', ISSUE_CODES.INVALID_TYPE, 'executionSides must be an object')
  if ('requires' in e && e.requires !== undefined) {
    if (!isObj(e.requires)) issue(issues, 'requires', ISSUE_CODES.INVALID_TYPE, 'requires must be an object')
    else {
      if ('runtime' in e.requires && e.requires.runtime !== undefined) {
        if (!Array.isArray(e.requires.runtime) || e.requires.runtime.some((x) => !['local', 'cloud-sandbox'].includes(x))) {
          issue(issues, 'requires.runtime', ISSUE_CODES.INVALID_ENUM, 'requires.runtime items must be local|cloud-sandbox')
        }
      }
      optString(e.requires, 'hostRange', issues, 'requires.hostRange')
      optStringArray(e.requires, 'os', issues, 'requires.os')
    }
  }
  optString(e, 'hash', issues)
  optStringArray(e, 'dataDirs', issues)
  reqEnum(e, 'state', CAPABILITY_STATES, issues)
  if (!isObj(e.compatibility)) {
    if (e.compatibility === undefined) issue(issues, 'compatibility', ISSUE_CODES.REQUIRED, 'missing compatibility')
    else issue(issues, 'compatibility', ISSUE_CODES.INVALID_TYPE, 'compatibility must be an object')
  } else {
    reqEnum(e.compatibility, 'local', COMPAT_LOCAL, issues, 'compatibility.local')
    optNullableString(e.compatibility, 'reason', issues, 'compatibility.reason')
  }
  return finish(issues)
}

export function validateCapabilityBundle(b) {
  const issues = []
  if (!isObj(b)) return nonObj(issues)
  reqString(b, 'bundleHash', issues)
  reqString(b, 'profileId', issues)
  if (!Array.isArray(b.items)) { issue(issues, 'items', ISSUE_CODES.REQUIRED, 'missing items[]'); return finish(issues) }
  const seen = new Set()
  b.items.forEach((it, i) => {
    const at = 'items[' + i + ']'
    if (!isObj(it)) { issue(issues, at, ISSUE_CODES.INVALID_TYPE, 'bundle item must be an object'); return }
    reqString(it, 'sourceId', issues, at + '.sourceId')
    reqString(it, 'hash', issues, at + '.hash')
    optString(it, 'version', issues, at + '.version')
    optEnum(it, 'kind', CAPABILITY_KINDS, issues, at + '.kind')
    if (it.config !== undefined && !isObj(it.config)) issue(issues, at + '.config', ISSUE_CODES.INVALID_TYPE, at + '.config must be an object')
    if (typeof it.sourceId === 'string' && it.sourceId) {
      if (seen.has(it.sourceId)) issue(issues, at + '.sourceId', ISSUE_CODES.DUPLICATE, 'duplicate bundle sourceId: ' + it.sourceId)
      seen.add(it.sourceId)
    }
  })
  if (b.skillFiles !== undefined && (!Array.isArray(b.skillFiles) || b.skillFiles.some((x) => typeof x !== 'string' && !isObj(x)))) {
    issue(issues, 'skillFiles', ISSUE_CODES.INVALID_TYPE, 'skillFiles must be an array of strings/objects')
  }
  if (b.schemaVersion !== undefined) checkVersion(b, issues)
  return finish(issues)
}

// ── Runtime / Node / Lease / Sync ─────────────────────────────────────────
export function validateRuntimeStatus(r) {
  const issues = []
  if (!isObj(r)) return nonObj(issues)
  reqString(r, 'profileId', issues)
  if (r.target === undefined || r.target === null) issue(issues, 'target', ISSUE_CODES.REQUIRED, 'missing target')
  else if (!normalizeRuntimeTarget(r.target)) issue(issues, 'target', ISSUE_CODES.INVALID_ENUM, 'target must be one of: local|cloud-node')
  optNullableString(r, 'nodeId', issues)
  reqEnum(r, 'modeState', RUNTIME_MODE_STATES, issues)
  optInt(r, 'epoch', issues)
  optNullableString(r, 'activeSince', issues)
  optNullableString(r, 'reason', issues)
  return finish(issues)
}

export function validateNodeRegistration(n) {
  const issues = []
  if (!isObj(n)) return nonObj(issues)
  reqString(n, 'nodeId', issues)
  reqString(n, 'name', issues)
  reqString(n, 'endpoint', issues)
  optString(n, 'authRef', issues)
  reqEnum(n, 'status', NODE_STATUSES, issues)
  optNullableString(n, 'lastHeartbeatAt', issues)
  optString(n, 'version', issues)
  if ('resources' in n && n.resources !== undefined && !isObj(n.resources)) issue(issues, 'resources', ISSUE_CODES.INVALID_TYPE, 'resources must be an object')
  return finish(issues)
}

export function validateLease(l) {
  const issues = []
  if (!isObj(l)) return nonObj(issues)
  optString(l, 'environmentId', issues)
  reqString(l, 'profileId', issues)
  optString(l, 'deviceId', issues)
  reqInt(l, 'epoch', issues)
  reqString(l, 'holderRuntimeId', issues)
  reqString(l, 'expiresAt', issues)
  optString(l, 'renewedAt', issues)
  return finish(issues)
}

export function validateSyncState(s) {
  const issues = []
  if (!isObj(s)) return nonObj(issues)
  reqString(s, 'profileId', issues)
  reqString(s, 'targetNodeId', issues)
  reqString(s, 'desiredBundleHash', issues)
  optNullableString(s, 'ackedBundleHash', issues)
  reqEnum(s, 'status', SYNC_STATUSES, issues)
  if (!Array.isArray(s.items)) issue(issues, 'items', ISSUE_CODES.REQUIRED, 'missing items[]')
  else s.items.forEach((it, i) => {
    const at = 'items[' + i + ']'
    if (!isObj(it)) { issue(issues, at, ISSUE_CODES.INVALID_TYPE, 'sync item must be an object'); return }
    reqString(it, 'sourceId', issues, at + '.sourceId')
    reqString(it, 'hash', issues, at + '.hash')
    optString(it, 'version', issues, at + '.version')
    reqString(it, 'state', issues, at + '.state')
    optNullableString(it, 'error', issues, at + '.error')
  })
  optNullableString(s, 'lastJobId', issues)
  reqString(s, 'updatedAt', issues)
  return finish(issues)
}

export function validateChangeJournalEntry(c) {
  const issues = []
  if (!isObj(c)) return nonObj(issues)
  reqInt(c, 'seq', issues)
  reqEnum(c, 'kind', CONFLICT_KINDS, issues)
  optString(c, 'path', issues)
  optNullableString(c, 'baseHash', issues)
  optNullableString(c, 'localHash', issues)
  optNullableString(c, 'cloudHash', issues)
  optInt(c, 'revision', issues)
  reqString(c, 'updatedAt', issues)
  return finish(issues)
}

export function validateConflictRecord(c) {
  const issues = []
  if (!isObj(c)) return nonObj(issues)
  reqString(c, 'conflictId', issues)
  optNullableString(c, 'jobId', issues)
  reqEnum(c, 'kind', CONFLICT_KINDS, issues)
  optString(c, 'path', issues)
  reqString(c, 'baseHash', issues)
  reqString(c, 'localHash', issues)
  reqString(c, 'cloudHash', issues)
  optString(c, 'localMtime', issues)
  optString(c, 'cloudMtime', issues)
  reqEnum(c, 'status', CONFLICT_STATUSES, issues)
  if ('resolution' in c && c.resolution !== undefined && c.resolution !== null && !['local', 'cloud', 'merge-nonconflict', 'independent'].includes(c.resolution)) {
    issue(issues, 'resolution', ISSUE_CODES.INVALID_ENUM, 'resolution must be one of: local|cloud|merge-nonconflict|independent')
  }
  return finish(issues)
}

export function validateTaskJournalEntry(t) {
  const issues = []
  if (!isObj(t)) return nonObj(issues)
  reqString(t, 'taskId', issues)
  optString(t, 'threadId', issues)
  optString(t, 'envelopeId', issues)
  reqEnum(t, 'phase', TASK_PHASES, issues)
  if ('checkpoint' in t && t.checkpoint !== undefined && t.checkpoint !== null && typeof t.checkpoint !== 'string' && !isObj(t.checkpoint)) {
    issue(issues, 'checkpoint', ISSUE_CODES.INVALID_TYPE, 'checkpoint must be string or object')
  }
  optInt(t, 'epoch', issues)
  reqString(t, 'updatedAt', issues)
  optNullableString(t, 'error', issues)
  return finish(issues)
}

// ── Migration / Snapshot ──────────────────────────────────────────────────
export function validateMigrationPreflight(p) {
  const issues = []
  if (!isObj(p)) return nonObj(issues)
  if (typeof p.ok !== 'boolean') issue(issues, 'ok', ISSUE_CODES.INVALID_TYPE, 'ok must be boolean')
  if (!Array.isArray(p.blockers)) issue(issues, 'blockers', ISSUE_CODES.INVALID_TYPE, 'blockers must be an array')
  if (!Array.isArray(p.warnings)) issue(issues, 'warnings', ISSUE_CODES.INVALID_TYPE, 'warnings must be an array')
  if (typeof p.estimatedBytes !== 'number' || p.estimatedBytes < 0) issue(issues, 'estimatedBytes', ISSUE_CODES.INVALID_TYPE, 'estimatedBytes must be a number >= 0')
  if (typeof p.compatible !== 'boolean') issue(issues, 'compatible', ISSUE_CODES.INVALID_TYPE, 'compatible must be boolean')
  return finish(issues)
}

export function validateMigrationJob(j) {
  const issues = []
  if (!isObj(j)) return nonObj(issues)
  reqString(j, 'jobId', issues)
  optString(j, 'profileId', issues)
  reqEnum(j, 'phase', MIGRATION_PHASES, issues)
  if (typeof j.progress !== 'number' || j.progress < 0 || j.progress > 100) issue(issues, 'progress', ISSUE_CODES.INVALID_TYPE, 'progress must be a number in [0,100]')
  if (typeof j.frozen !== 'boolean') issue(issues, 'frozen', ISSUE_CODES.INVALID_TYPE, 'frozen must be boolean')
  if ('error' in j && j.error !== undefined && j.error !== null && typeof j.error !== 'string' && !isObj(j.error)) issue(issues, 'error', ISSUE_CODES.INVALID_TYPE, 'error must be string, object or null')
  if ('rollbackPoint' in j && j.rollbackPoint !== undefined && j.rollbackPoint !== null && typeof j.rollbackPoint !== 'string' && !isObj(j.rollbackPoint)) issue(issues, 'rollbackPoint', ISSUE_CODES.INVALID_TYPE, 'rollbackPoint must be string, object or null')
  return finish(issues)
}

export function validateSnapshotManifest(s) {
  const issues = []
  if (!isObj(s)) return nonObj(issues)
  reqString(s, 'snapshotId', issues)
  reqString(s, 'createdAt', issues)
  checkVersion(s, issues)
  optInt(s, 'profileRevision', issues)
  reqString(s, 'manifestHash', issues)
  reqString(s, 'capabilityBundleHash', issues)
  if (!Array.isArray(s.files)) issue(issues, 'files', ISSUE_CODES.REQUIRED, 'missing files[]')
  else s.files.forEach((f, i) => {
    const at = 'files[' + i + ']'
    if (!isObj(f)) { issue(issues, at, ISSUE_CODES.INVALID_TYPE, 'file entry must be an object'); return }
    reqString(f, 'rel', issues, at + '.rel')
    reqString(f, 'sha256', issues, at + '.sha256')
    reqInt(f, 'size', issues, { path: at + '.size' })
    optString(f, 'mode', issues, at + '.mode')
  })
  if (!Array.isArray(s.excludes)) issue(issues, 'excludes', ISSUE_CODES.INVALID_TYPE, 'excludes must be an array')
  reqString(s, 'deviceId', issues)
  reqString(s, 'checksum', issues)
  return finish(issues)
}

// ── 统一错误体 ────────────────────────────────────────────────────────────
export function validateError(e) {
  const issues = []
  if (!isObj(e)) return nonObj(issues)
  if (!isErrorCode(e.code)) issue(issues, 'code', ISSUE_CODES.INVALID_ENUM, 'unregistered error code: ' + String(e.code))
  reqString(e, 'message', issues)
  if (typeof e.retryable !== 'boolean') issue(issues, 'retryable', ISSUE_CODES.INVALID_TYPE, 'retryable must be boolean')
  if ('details' in e && e.details !== undefined && !isObj(e.details)) issue(issues, 'details', ISSUE_CODES.INVALID_TYPE, 'details must be an object')
  return finish(issues)
}
