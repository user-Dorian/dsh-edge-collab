// M0 契约层：事件名 v1 冻结枚举（specs/004-edge-agent-modules/architecture.md §15）
// 纯模块：无宿主依赖、无 I/O。

export const EVENTS = Object.freeze({
  ENVIRONMENT_CHANGED: 'environment/changed',
  PROFILE_CHANGED: 'profile/changed',
  PROFILE_ACTIVATED: 'profile/activated',
  CAPABILITY_CHANGED: 'capability/changed',
  RUNTIME_CHANGED: 'runtime/changed',
  SYNC_PROGRESS: 'sync/progress',
  NODE_STATUS_CHANGED: 'node/status-changed',
  CONFLICT_CHANGED: 'conflict/changed',
  MIGRATION_PROGRESS: 'migration/progress',
  // v2.2 多身份并存增补（§21）
  PROFILE_ONLINE_CHANGED: 'profile/online-changed',
  PROFILE_VISIBILITY_CHANGED: 'profile/visibility-changed',
  PAIRING_REQUESTED: 'pairing/requested',
  // M0 收口增补（runtime-coexistence §2）：按 Profile 观测状态与会话绑定变化
  PROFILE_OBSERVATION_CHANGED: 'profile/observation-changed',
  SESSION_BINDING_CHANGED: 'session/binding-changed',
})

export const EVENT_NAMES = Object.freeze(Object.values(EVENTS))

// 事件载荷提示（契约类型名，供订阅方校验/序列化参考；载荷至少含 type/at）。
export const EVENT_PAYLOAD_TYPES = Object.freeze({
  'environment/changed': 'Environment',
  'profile/changed': 'ProfileManifest',
  'profile/activated': 'ActivationState',
  'capability/changed': 'CapabilitySourceEntry[]',
  'runtime/changed': 'RuntimeStatus',
  'sync/progress': 'SyncState',
  'node/status-changed': 'NodeRegistration',
  'conflict/changed': 'ConflictRecord',
  'migration/progress': 'MigrationJob',
  'profile/online-changed': 'OnlineState',
  'profile/visibility-changed': 'ProfileManifest',
  'pairing/requested': 'PairingRequest',
  'profile/observation-changed': 'ProfileObservation',
  'session/binding-changed': 'SessionBinding',
})

export function isEventName(name) {
  return typeof name === 'string' && EVENT_NAMES.includes(name)
}

/** 轻量事件信封校验：{ type, at?, payload? }；type 必须已登记。 */
export function validateEventEnvelope(env) {
  const issues = []
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    issues.push({ path: '', code: 'invalid_type', message: 'event envelope must be an object' })
    return { ok: false, issues }
  }
  if (!isEventName(env.type)) issues.push({ path: 'type', code: 'invalid_enum', message: 'unknown event type: ' + String(env.type) })
  if (env.at !== undefined && (typeof env.at !== 'string' || !env.at)) issues.push({ path: 'at', code: 'invalid_type', message: 'at must be non-empty string' })
  if (env.payload !== undefined && (typeof env.payload !== 'object' || env.payload === null)) issues.push({ path: 'payload', code: 'invalid_type', message: 'payload must be object' })
  return { ok: issues.length === 0, issues }
}
