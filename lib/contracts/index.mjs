// M0 契约层入口：单一契约源（纯模块，无宿主依赖、无 I/O）。
// 其他模块只读 import 本目录；契约变更只由 M0 修改（specs/004-edge-agent-modules/architecture.md §15）。
// 前端只读常量镜像：lib/contracts/client-mirror.json（由 test/m0-contracts.test.mjs 校验一致性）。

export const CONTRACT_VERSION = 1

export {
  ERRORS,
  ERROR_CODES,
  ERROR_RETRYABLE,
  ERROR_MESSAGES,
  isErrorCode,
  makeError,
  makeUnsupportedError,
  isUnsupportedError,
} from './errors.mjs'

export {
  EVENTS,
  EVENT_NAMES,
  EVENT_PAYLOAD_TYPES,
  isEventName,
  validateEventEnvelope,
} from './events.mjs'

export {
  RPC,
  RPC_METHODS,
  RPC_META,
  RUNTIME_TARGETS_RPC,
  CONFLICT_RESOLUTIONS,
  ANNOUNCE_SCOPES,
  PAIRING_DECISIONS,
  EXPERIMENTAL_RPCS,
  LIST_RPCS,
  isExperimentalRpc,
  isRpcMethod,
  validateRpcRequest,
  validateListResult,
} from './rpc.mjs'

export {
  SCHEMA_VERSION,
  ISSUE_CODES,
  ENVIRONMENT_KINDS,
  RUNTIME_TARGETS,
  RUNTIME_TARGET_ALIASES,
  RUNTIME_MODE_STATES,
  CAPABILITY_KINDS,
  CAPABILITY_STATES,
  COMPAT_LOCAL,
  NODE_STATUSES,
  SYNC_STATUSES,
  CONFLICT_KINDS,
  CONFLICT_STATUSES,
  TASK_PHASES,
  MIGRATION_PHASES,
  PAIRING_STATUSES,
  PROFILE_OBSERVATION_STATES,
  PROFILE_BLOCK_CODES,
  PERMISSION_EFFECTS,
  PERMISSION_REASONS,
  CAPABILITY_PLAN_ACTIONS,
  normalizeRuntimeTarget,
  validateSchemaVersion,
  validateEnvironment,
  validateActivationState,
  validateOnlineState,
  validateOnlineStates,
  validateSessionBinding,
  validateProfileObservation,
  validateProfileObservations,
  validatePermissionDecision,
  validateCapabilityAssignPlan,
  validatePairingRequest,
  validateProfile,
  validateCapabilityEntry,
  validateCapabilityBundle,
  validateRuntimeStatus,
  validateNodeRegistration,
  validateLease,
  validateSyncState,
  validateChangeJournalEntry,
  validateConflictRecord,
  validateTaskJournalEntry,
  validateMigrationPreflight,
  validateMigrationJob,
  validateSnapshotManifest,
  validateError,
} from './schema.mjs'

/** 前端常量镜像快照（测试校验一致性；M6 可复制使用）。 */
export const CLIENT_MIRROR_FILE = 'lib/contracts/client-mirror.json'
