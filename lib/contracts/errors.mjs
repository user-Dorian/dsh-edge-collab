// M0 契约层：错误码 v1 冻结枚举与统一错误体
// 冻结规则见 specs/004-edge-agent-modules/architecture.md §15：
//   错误体 {code,message,details?,retryable}；未登记错误码禁止使用（makeError 直接抛错）。
// 纯模块：无宿主依赖、无 I/O、无业务判定。

export const ERRORS = Object.freeze({
  PROFILE_INVALID: 'PROFILE_INVALID',
  PROFILE_REVISION_CONFLICT: 'PROFILE_REVISION_CONFLICT',
  PROFILE_NOT_FOUND: 'PROFILE_NOT_FOUND',
  PROFILE_IN_USE: 'PROFILE_IN_USE',
  ENVIRONMENT_NOT_FOUND: 'ENVIRONMENT_NOT_FOUND',
  CAPABILITY_NOT_FOUND: 'CAPABILITY_NOT_FOUND',
  CAPABILITY_BROKEN: 'CAPABILITY_BROKEN',
  CAPABILITY_UNSUPPORTED_LOCAL: 'CAPABILITY_UNSUPPORTED_LOCAL',
  CAPABILITY_REQUIRES_SANDBOX: 'CAPABILITY_REQUIRES_SANDBOX',
  CAPABILITY_VERSION_CONFLICT: 'CAPABILITY_VERSION_CONFLICT',
  NODE_PAIRING_REQUIRED: 'NODE_PAIRING_REQUIRED',
  NODE_OFFLINE: 'NODE_OFFLINE',
  NODE_VERSION_MISMATCH: 'NODE_VERSION_MISMATCH',
  SYNC_PENDING: 'SYNC_PENDING',
  SYNC_FAILED: 'SYNC_FAILED',
  LEASE_CONFLICT: 'LEASE_CONFLICT',
  STALE_EPOCH: 'STALE_EPOCH',
  CONFLICT_UNRESOLVED: 'CONFLICT_UNRESOLVED',
  MIGRATION_NOT_READY: 'MIGRATION_NOT_READY',
  MIGRATION_FROZEN: 'MIGRATION_FROZEN',
  MIGRATION_TRANSFER_FAILED: 'MIGRATION_TRANSFER_FAILED',
  MIGRATION_VERIFY_FAILED: 'MIGRATION_VERIFY_FAILED',
  MIGRATION_ROLLBACK_FAILED: 'MIGRATION_ROLLBACK_FAILED',
  SNAPSHOT_INVALID: 'SNAPSHOT_INVALID',
  CAPABILITY_SCAN_FAILED: 'CAPABILITY_SCAN_FAILED',
  // v2.2 多身份并存增补（architecture.md §21，冻结）
  PROFILE_OFFLINE: 'PROFILE_OFFLINE',
  PROFILE_ALREADY_ONLINE: 'PROFILE_ALREADY_ONLINE',
  PROFILE_VISIBILITY_DENIED: 'PROFILE_VISIBILITY_DENIED',
  PAIRING_PENDING_CONFIRMATION: 'PAIRING_PENDING_CONFIRMATION',
  // M0 收口增补（runtime-coexistence §2/§5）：未支持/会话绑定/权限语义
  NOT_SUPPORTED: 'NOT_SUPPORTED',
  SESSION_NOT_BOUND: 'SESSION_NOT_BOUND',
  POLICY_UNAVAILABLE: 'POLICY_UNAVAILABLE',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
})

export const ERROR_CODES = Object.freeze(Object.values(ERRORS))

// 默认重试语义（调用方可显式覆盖）。
export const ERROR_RETRYABLE = Object.freeze({
  PROFILE_INVALID: false,
  PROFILE_REVISION_CONFLICT: true,
  PROFILE_NOT_FOUND: false,
  PROFILE_IN_USE: false,
  ENVIRONMENT_NOT_FOUND: false,
  CAPABILITY_NOT_FOUND: false,
  CAPABILITY_BROKEN: false,
  CAPABILITY_UNSUPPORTED_LOCAL: false,
  CAPABILITY_REQUIRES_SANDBOX: false,
  CAPABILITY_VERSION_CONFLICT: false,
  NODE_PAIRING_REQUIRED: false,
  NODE_OFFLINE: true,
  NODE_VERSION_MISMATCH: false,
  SYNC_PENDING: true,
  SYNC_FAILED: true,
  LEASE_CONFLICT: true,
  STALE_EPOCH: false,
  CONFLICT_UNRESOLVED: false,
  MIGRATION_NOT_READY: true,
  MIGRATION_FROZEN: true,
  MIGRATION_TRANSFER_FAILED: true,
  MIGRATION_VERIFY_FAILED: true,
  MIGRATION_ROLLBACK_FAILED: false,
  SNAPSHOT_INVALID: false,
  CAPABILITY_SCAN_FAILED: true,
  PROFILE_OFFLINE: true,
  PROFILE_ALREADY_ONLINE: false,
  PROFILE_VISIBILITY_DENIED: false,
  PAIRING_PENDING_CONFIRMATION: true,
  NOT_SUPPORTED: false,
  SESSION_NOT_BOUND: false,
  POLICY_UNAVAILABLE: true,
  PERMISSION_DENIED: false,
})

// 默认人话消息（调用方未传 message 时兜底）。
export const ERROR_MESSAGES = Object.freeze({
  PROFILE_INVALID: '对外智能体配置不合法',
  PROFILE_REVISION_CONFLICT: '配置已被其它操作修改，请刷新后重试',
  PROFILE_NOT_FOUND: '找不到该对外智能体配置',
  PROFILE_IN_USE: '该对外智能体正在激活使用中',
  ENVIRONMENT_NOT_FOUND: '找不到该环境',
  CAPABILITY_NOT_FOUND: '找不到该插件或技能',
  CAPABILITY_BROKEN: '该插件或技能已损坏或缺版本',
  CAPABILITY_UNSUPPORTED_LOCAL: '该能力不支持在本地运行',
  CAPABILITY_REQUIRES_SANDBOX: '该能力需要云沙箱运行位置',
  CAPABILITY_VERSION_CONFLICT: '能力版本与配置锁定版本冲突',
  NODE_PAIRING_REQUIRED: '需要先配对云沙箱节点',
  NODE_OFFLINE: '云沙箱节点离线',
  NODE_VERSION_MISMATCH: '云沙箱节点版本不兼容',
  SYNC_PENDING: '同步尚未完成',
  SYNC_FAILED: '同步失败',
  LEASE_CONFLICT: '该身份已在另一运行位置激活',
  STALE_EPOCH: '该请求来自已过期的激活代次，已拒绝',
  CONFLICT_UNRESOLVED: '存在未解决的同步冲突',
  MIGRATION_NOT_READY: '迁移前置条件尚未满足',
  MIGRATION_FROZEN: '迁移冻结中，暂不能收发',
  MIGRATION_TRANSFER_FAILED: '迁移传输失败',
  MIGRATION_VERIFY_FAILED: '迁移校验失败',
  MIGRATION_ROLLBACK_FAILED: '迁移回滚失败，需人工处理',
  SNAPSHOT_INVALID: '快照校验不通过',
  CAPABILITY_SCAN_FAILED: '扫描宿主能力失败',
  PROFILE_OFFLINE: '该对外身份当前离线',
  PROFILE_ALREADY_ONLINE: '该对外身份已在线',
  PROFILE_VISIBILITY_DENIED: '当前环境或运行位置不允许该可见范围',
  PAIRING_PENDING_CONFIRMATION: '陌生配对请求需用户确认后才能建立信任',
  NOT_SUPPORTED: '该功能在当前版本尚未支持',
  SESSION_NOT_BOUND: '当前会话未绑定任何对外身份',
  POLICY_UNAVAILABLE: '当前对外身份的策略不可用，操作已拒绝',
  PERMISSION_DENIED: '该操作不在当前对外身份的权限范围内',
})

export function isErrorCode(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(ERRORS, code)
}

/** 统一错误体：{code,message,details?,retryable}。
 *  makeError(code) / makeError(code, details) / makeError(code, message, details?, retryable?) */
export function makeError(code, messageOrDetails, detailsOrRetryable, retryableArg) {
  if (!isErrorCode(code)) throw new Error('M0 contract: unregistered error code: ' + String(code))
  let message = ERROR_MESSAGES[code]
  let details
  let retryable = ERROR_RETRYABLE[code]
  if (typeof messageOrDetails === 'string') {
    message = messageOrDetails || message
    if (detailsOrRetryable && typeof detailsOrRetryable === 'object' && !Array.isArray(detailsOrRetryable)) details = detailsOrRetryable
    else if (typeof detailsOrRetryable === 'boolean') retryable = detailsOrRetryable
    if (typeof retryableArg === 'boolean') retryable = retryableArg
  } else if (messageOrDetails && typeof messageOrDetails === 'object' && !Array.isArray(messageOrDetails)) {
    details = messageOrDetails
    if (typeof detailsOrRetryable === 'boolean') retryable = detailsOrRetryable
  }
  const err = { code, message, retryable: Boolean(retryable) }
  if (details !== undefined) err.details = details
  return err
}

/** 未支持错误返回形状（M0 收口）：{code:'NOT_SUPPORTED', message, retryable:false,
 *  details:{ method, experimental, ... }}。列表/方法在能力未实现时必须返回
 *  makeUnsupportedError(method)，禁止用空数组/空对象冒充「无数据」。 */
export function makeUnsupportedError(method, details = {}) {
  const m = typeof method === 'string' && method ? method : null
  return makeError(ERRORS.NOT_SUPPORTED, { method: m, experimental: true, ...(details && typeof details === 'object' ? details : {}) }, false)
}

/** 判定错误体是否为「未支持」形状（code=NOT_SUPPORTED 且 details.method 非空）。 */
export function isUnsupportedError(e) {
  return Boolean(e && typeof e === 'object' && e.code === ERRORS.NOT_SUPPORTED
    && e.details && typeof e.details === 'object' && typeof e.details.method === 'string' && e.details.method)
}
