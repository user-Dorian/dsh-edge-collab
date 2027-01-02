// M0 契约层单测：常量唯一、RPC/事件/错误码冻结清单、合法/非法样例、schemaVersion 拒绝、前端镜像一致。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as C from '../lib/contracts/index.mjs'

const PROFILE = {
  schemaVersion: 1,
  id: 'edge-primary',
  environmentId: 'env-home',
  displayName: 'Atlas',
  runtime: { target: 'local', nodeId: null },
  capabilities: [{ sourceId: 'plugin:@deepseek-ai/dsh-tool-fs-search', enabled: true, config: {}, pinnedVersion: null }],
  toolPolicy: { allowTools: ['read', 'write', 'glob', 'grep'], readRoots: ['/ws'], writeRoots: ['/ws'] },
  revision: 3,
  identity: { deviceId: 'dev-abc', keyRef: 'key:primary', displayName: 'Atlas' },
  workspaceRoot: '/ws',
  storage: { dataDir: '/data' },
  pinnedVersions: { 'plugin:@deepseek-ai/dsh-tool-fs-search': '1.2.3' },
  model: { name: 'deepseek' },
  a2a: { port: 1234 },
  updatedAt: '2027-01-01T00:00:00.000Z',
}

const CAP_ENTRY = {
  sourceId: 'plugin:@deepseek-ai/dsh-tool-fs-search',
  kind: 'plugin',
  name: '工作区搜索',
  package: { name: '@deepseek-ai/dsh-tool-fs-search', version: '1.2.3', integrity: 'sha256:abc' },
  provides: { tools: ['glob', 'grep'], skills: [], ui: false },
  executionSides: { ui: 'local', runtime: 'required' },
  requires: { hostRange: '>=2.0.32', os: ['win32'], runtime: ['local'] },
  hash: 'sha256:def',
  dataDirs: [],
  state: 'installed',
  compatibility: { local: 'supported', reason: null },
}

const BUNDLE = {
  schemaVersion: 1,
  bundleHash: 'sha256:bundle',
  profileId: 'edge-primary',
  items: [{ sourceId: 'plugin:@deepseek-ai/dsh-tool-fs-search', version: '1.2.3', hash: 'sha256:def', kind: 'plugin', config: {} }],
  skillFiles: ['skills/office/SKILL.md'],
}

test('M0 constants: contract/version and frozen lists', () => {
  assert.equal(C.CONTRACT_VERSION, 1)
  assert.equal(C.SCHEMA_VERSION, 1)
  // 无重复字面量
  for (const [name, arr] of [['ERROR_CODES', C.ERROR_CODES], ['RPC_METHODS', C.RPC_METHODS], ['EVENT_NAMES', C.EVENT_NAMES]]) {
    assert.equal(new Set(arr).size, arr.length, name + ' has duplicates')
  }
  // §15 错误码固定枚举逐一在场
  const expectedErrors = [
    'PROFILE_INVALID', 'PROFILE_REVISION_CONFLICT', 'PROFILE_NOT_FOUND', 'PROFILE_IN_USE', 'ENVIRONMENT_NOT_FOUND',
    'CAPABILITY_NOT_FOUND', 'CAPABILITY_BROKEN', 'CAPABILITY_UNSUPPORTED_LOCAL', 'CAPABILITY_REQUIRES_SANDBOX',
    'CAPABILITY_VERSION_CONFLICT', 'NODE_PAIRING_REQUIRED', 'NODE_OFFLINE', 'NODE_VERSION_MISMATCH', 'SYNC_PENDING',
    'SYNC_FAILED', 'LEASE_CONFLICT', 'STALE_EPOCH', 'CONFLICT_UNRESOLVED', 'MIGRATION_NOT_READY', 'MIGRATION_FROZEN',
    'MIGRATION_TRANSFER_FAILED', 'MIGRATION_VERIFY_FAILED', 'MIGRATION_ROLLBACK_FAILED', 'SNAPSHOT_INVALID', 'CAPABILITY_SCAN_FAILED',
    // v2.2 §21 增补
    'PROFILE_OFFLINE', 'PROFILE_ALREADY_ONLINE', 'PROFILE_VISIBILITY_DENIED', 'PAIRING_PENDING_CONFIRMATION',
    // M0 收口增补（runtime-coexistence §2/§5）
    'NOT_SUPPORTED', 'SESSION_NOT_BOUND', 'POLICY_UNAVAILABLE', 'PERMISSION_DENIED',
  ]
  assert.deepEqual([...C.ERROR_CODES].sort(), [...expectedErrors].sort())
  for (const code of expectedErrors) {
    assert.equal(C.ERRORS[code], code)
    assert.equal(typeof C.ERROR_RETRYABLE[code], 'boolean')
    assert.equal(typeof C.ERROR_MESSAGES[code], 'string')
  }
  // §15 事件固定枚举
  assert.deepEqual([...C.EVENT_NAMES].sort(), [
    'capability/changed', 'conflict/changed', 'environment/changed', 'migration/progress', 'node/status-changed',
    'pairing/requested', 'profile/activated', 'profile/changed', 'profile/observation-changed', 'profile/online-changed',
    'profile/visibility-changed', 'runtime/changed', 'session/binding-changed', 'sync/progress',
  ])
  for (const ev of C.EVENT_NAMES) assert.equal(typeof C.EVENT_PAYLOAD_TYPES[ev], 'string')
  // RPC：§15 全部方法 + 向后兼容追加的 §1 草案方法
  const expectedRpc = [
    'environment.list', 'environment.upsert', 'environment.remove', 'profile.list', 'profile.get', 'profile.create',
    'profile.update', 'profile.remove', 'profile.activate', 'profile.activationState',
    'profile.setOnline', 'profile.setVisibility', 'profile.onlineStates', 'profile.enterEnvironment',
    'profile.observations', 'session.binding',
    'pairing.listPending', 'pairing.decide', 'capability.list', 'capability.refresh',
    'capability.planAssign', 'runtime.status', 'runtime.setTarget', 'sync.status', 'sync.retry', 'sync.diff', 'node.list',
    'node.pair', 'node.remove', 'node.heartbeatStatus', 'conflict.list', 'conflict.resolve', 'migration.preflight',
    'migration.start', 'migration.status', 'migration.cancel', 'migration.rollback',
    'capability.get', 'profile.validate', 'profile.resetToLegacy',
  ]
  assert.deepEqual([...C.RPC_METHODS].sort(), [...expectedRpc].sort())
  for (const m of C.RPC_METHODS) {
    assert.ok(C.RPC_META[m], 'RPC_META missing ' + m)
    assert.ok(Array.isArray(C.RPC_META[m].required))
    assert.ok(Array.isArray(C.RPC_META[m].optional))
  }
  // 冻结常量不可改
  assert.throws(() => { C.RPC.PROFILE_GET = 'x' })
  assert.throws(() => { C.ERRORS.PROFILE_INVALID = 'x' })
  assert.throws(() => { C.ERROR_CODES.push('X') })
})

test('M0 errors: makeError shape, defaults, unregistered code throws', () => {
  const e1 = C.makeError('PROFILE_INVALID')
  assert.deepEqual(Object.keys(e1).sort(), ['code', 'message', 'retryable'])
  assert.equal(e1.code, 'PROFILE_INVALID')
  assert.equal(e1.retryable, false)
  assert.ok(e1.message.length > 0)
  assert.equal(C.validateError(e1).ok, true)

  const e2 = C.makeError('PROFILE_REVISION_CONFLICT', { expected: 2, actual: 3 })
  assert.equal(e2.retryable, true)
  assert.deepEqual(e2.details, { expected: 2, actual: 3 })
  assert.equal(C.validateError(e2).ok, true)

  const e3 = C.makeError('NODE_OFFLINE', '节点不在线', { nodeId: 'n1' }, false)
  assert.equal(e3.message, '节点不在线')
  assert.equal(e3.retryable, false)
  assert.deepEqual(e3.details, { nodeId: 'n1' })

  const e4 = C.makeError('SYNC_FAILED', { jobId: 'j1' }, true)
  assert.equal(e4.retryable, true)
  assert.equal(C.isErrorCode('SYNC_FAILED'), true)
  assert.equal(C.isErrorCode('NOT_A_CODE'), false)

  assert.throws(() => C.makeError('PROFILE_INVALID_V2'), /unregistered error code/)
  assert.throws(() => C.makeError(''), /unregistered error code/)

  // 非法错误体样例
  assert.equal(C.validateError(null).ok, false)
  assert.equal(C.validateError({ code: 'NOPE', message: 'x', retryable: false }).ok, false)
  assert.equal(C.validateError({ code: 'PROFILE_INVALID', message: 'x', retryable: 'no' }).ok, false)
  assert.equal(C.validateError({ code: 'PROFILE_INVALID', message: '', retryable: false }).ok, false)
})

test('M0 rpc: every frozen method has valid sample; invalid requests rejected', () => {
  const samples = {
    'environment.list': {},
    'environment.upsert': { environment: { environmentId: 'e1', name: 'Home', kind: 'local-lan' } },
    'environment.remove': { environmentId: 'e1' },
    'profile.list': {},
    'profile.get': { profileId: 'edge-primary' },
    'profile.create': { profile: PROFILE },
    'profile.update': { profileId: 'edge-primary', patch: { displayName: 'New' }, expectedRevision: 1 },
    'profile.remove': { profileId: 'edge-primary', confirm: true },
    'profile.activate': { profileId: 'edge-primary' },
    'profile.activationState': {},
    'profile.setOnline': { profileId: 'edge-primary', online: true, announceScope: 'bound-environment' },
    'profile.setVisibility': { profileId: 'edge-primary', announceScope: 'lan-only' },
    'profile.onlineStates': {},
    'profile.enterEnvironment': { environmentId: 'env-home' },
    'profile.observations': {},
    'session.binding': { sessionId: 'session-abc' },
    'pairing.listPending': {},
    'pairing.decide': { requestId: 'req-1', decision: 'approve' },
    'profile.validate': { profile: PROFILE },
    'profile.resetToLegacy': {},
    'capability.list': { filter: 'all' },
    'capability.get': { sourceId: 'plugin:x' },
    'capability.refresh': {},
    'capability.planAssign': { profileId: 'edge-primary', sourceId: 'plugin:x' },
    'runtime.status': {},
    'runtime.setTarget': { profileId: 'edge-primary', target: 'local' },
    'sync.status': { profileId: 'edge-primary' },
    'sync.retry': { profileId: 'edge-primary' },
    'sync.diff': { profileId: 'edge-primary' },
    'node.list': {},
    'node.pair': { endpoint: 'https://node.local', pairingPayload: { code: 'abc' } },
    'node.remove': { nodeId: 'n1' },
    'node.heartbeatStatus': {},
    'conflict.list': {},
    'conflict.resolve': { conflictId: 'c1', resolution: 'merge-nonconflict', apply: true },
    'migration.preflight': { profileId: 'edge-primary', from: 'local', to: 'cloud-node' },
    'migration.start': {},
    'migration.status': {},
    'migration.cancel': { jobId: 'j1' },
    'migration.rollback': { jobId: 'j1' },
  }
  for (const m of C.RPC_METHODS) {
    assert.ok(samples[m], 'missing sample for ' + m)
    const r = C.validateRpcRequest(m, samples[m])
    assert.equal(r.ok, true, m + ' sample invalid: ' + JSON.stringify(r.issues))
  }
  assert.equal(C.isRpcMethod('profile.get'), true)
  assert.equal(C.isRpcMethod('profile.nope'), false)

  const bad = (method, params, path) => {
    const r = C.validateRpcRequest(method, params)
    assert.equal(r.ok, false, method + ' should fail')
    if (path) assert.ok(r.issues.some((i) => i.path === path), method + ' issues missing path ' + path + ': ' + JSON.stringify(r.issues))
  }
  bad('profile.nope', {})
  bad('profile.get', {})
  bad('profile.get', { profileId: null })
  bad('profile.update', { profileId: 'p', patch: {} })
  bad('profile.update', { profileId: 'p', patch: {}, expectedRevision: -1 }, 'expectedRevision')
  bad('profile.update', { profileId: 'p', patch: {}, expectedRevision: 1.5 }, 'expectedRevision')
  bad('profile.remove', { profileId: 'p' }, 'confirm')
  bad('profile.remove', { profileId: 'p', confirm: false }, 'confirm')
  bad('runtime.setTarget', { profileId: 'p', target: 'cloud' }, 'target')
  bad('runtime.setTarget', { profileId: 'p', target: 'remote' }, 'target')
  bad('conflict.resolve', { conflictId: 'c', resolution: 'overwrite', apply: true }, 'resolution')
  bad('capability.list', { filter: 'weird' }, 'filter')
  bad('migration.start', 'not-an-object')
  bad('profile.setOnline', { profileId: 'p', online: 'yes' }, 'online')
  bad('profile.setOnline', { profileId: 'p', online: true, announceScope: 'public' }, 'announceScope')
  bad('profile.setVisibility', { profileId: 'p', announceScope: 'everywhere' }, 'announceScope')
  bad('profile.enterEnvironment', {}, 'environmentId')
  bad('pairing.decide', { requestId: 'r1', decision: 'maybe' }, 'decision')
  bad('pairing.decide', { requestId: 'r1' }, 'decision')
})

test('M0 events: envelope validation', () => {
  assert.equal(C.isEventName('profile/changed'), true)
  assert.equal(C.isEventName('profile/updated'), false)
  assert.equal(C.validateEventEnvelope({ type: 'profile/changed', at: '2027-01-01T00:00:00Z', payload: PROFILE }).ok, true)
  assert.equal(C.validateEventEnvelope({ type: 'profile/changed' }).ok, true)
  assert.equal(C.validateEventEnvelope(null).ok, false)
  assert.equal(C.validateEventEnvelope({ type: 'unknown/event' }).ok, false)
  assert.equal(C.validateEventEnvelope({ type: 'profile/changed', payload: 'x' }).ok, false)
  assert.equal(C.validateEventEnvelope({ type: 'profile/changed', at: '' }).ok, false)
})

test('M0 schema: schemaVersion validation refuses unknown/future', () => {
  assert.equal(C.validateSchemaVersion(1).ok, true)
  for (const bad of [0, 2, '1', null, undefined, 1.5]) {
    const r = C.validateSchemaVersion(bad)
    assert.equal(r.ok, false)
    assert.equal(r.issues[0].code, 'schema_version_unsupported')
  }
  const future = { ...PROFILE, schemaVersion: 2 }
  const rp = C.validateProfile(future)
  assert.equal(rp.ok, false)
  assert.ok(rp.issues.some((i) => i.path === 'schemaVersion' && i.code === 'schema_version_unsupported'))
  assert.equal(C.validateSnapshotManifest({ ...VALID_SNAPSHOT, schemaVersion: 99 }).ok, false)
  assert.equal(C.validateCapabilityBundle({ ...BUNDLE, schemaVersion: 2 }).ok, false)
})

test('M0 schema: ProfileManifest valid/invalid', () => {
  assert.deepEqual(C.validateProfile(PROFILE), { ok: true, issues: [] })
  // v1 草案别名 cloud 被接受；规范化为 cloud-node
  assert.equal(C.validateProfile({ ...PROFILE, runtime: { target: 'cloud' } }).ok, true)
  assert.equal(C.normalizeRuntimeTarget('cloud'), 'cloud-node')
  assert.equal(C.normalizeRuntimeTarget('local'), 'local')
  assert.equal(C.normalizeRuntimeTarget('cloud-node'), 'cloud-node')
  assert.equal(C.normalizeRuntimeTarget('weird'), null)

  const bad = (patch, path) => {
    const r = C.validateProfile({ ...PROFILE, ...patch })
    assert.equal(r.ok, false, JSON.stringify(patch) + ' should fail')
    assert.ok(r.issues.some((i) => i.path === path), 'expected issue at ' + path + ': ' + JSON.stringify(r.issues))
  }
  bad({ id: '' }, 'id')
  bad({ displayName: 5 }, 'displayName')
  bad({ environmentId: undefined }, 'environmentId')
  bad({ runtime: {} }, 'runtime.target')
  bad({ runtime: { target: 'mainframe' } }, 'runtime.target')
  bad({ runtime: 'local' }, 'runtime')
  bad({ capabilities: 'x' }, 'capabilities')
  bad({ capabilities: [{ sourceId: 'a', enabled: true }, { sourceId: 'a', enabled: false }] }, 'capabilities[1].sourceId')
  bad({ capabilities: [{ sourceId: '', enabled: true }] }, 'capabilities[0].sourceId')
  bad({ capabilities: [{ sourceId: 'a', enabled: 'yes' }] }, 'capabilities[0].enabled')
  bad({ capabilities: [{ sourceId: 'a', enabled: true, config: [] }] }, 'capabilities[0].config')
  bad({ toolPolicy: null }, 'toolPolicy')
  bad({ toolPolicy: { allowTools: [1] } }, 'toolPolicy.allowTools')
  bad({ revision: -1 }, 'revision')
  bad({ revision: '3' }, 'revision')
  bad({ identity: 'x' }, 'identity')
  bad({ identity: { deviceId: 1 } }, 'identity.deviceId')
  bad({ pinnedVersions: { a: 1 } }, 'pinnedVersions.a')
  bad({ workspaceRoot: 7 }, 'workspaceRoot')
  assert.equal(C.validateProfile(null).ok, false)
  assert.equal(C.validateProfile([]).ok, false)
  // v2.2 多身份并存字段
  const multi = { ...PROFILE, identityLabel: '企业·工作', online: true, announceScope: 'bound-environment', autoOnlineOnEnvironmentEnter: true }
  assert.equal(C.validateProfile(multi).ok, true)
  assert.equal(C.validateProfile({ ...PROFILE, identityLabel: 5 }).ok, false)
  assert.equal(C.validateProfile({ ...PROFILE, online: 'true' }).ok, false)
  assert.equal(C.validateProfile({ ...PROFILE, announceScope: 'public' }).ok, false)
  assert.equal(C.validateProfile({ ...PROFILE, autoOnlineOnEnvironmentEnter: 1 }).ok, false)
})

test('M0 schema v2.2: OnlineState / PairingRequest / legacy ActivationState kept', () => {
  const online = { profileId: 'edge-primary', online: true, announceScope: 'bound-environment', environmentId: 'env-home', runtimeTarget: 'local', runtimeId: 'local', epoch: 2, lastOnlineAt: '2027-01-01T00:00:00Z' }
  assert.equal(C.validateOnlineState(online).ok, true)
  assert.equal(C.validateOnlineState({ ...online, runtimeTarget: 'cloud', nodeId: 'n1' }).ok, true)
  assert.equal(C.validateOnlineState({ ...online, online: false, runtimeId: null, reason: 'user-off' }).ok, true)
  assert.equal(C.validateOnlineState({ ...online, online: 'yes' }).ok, false)
  assert.equal(C.validateOnlineState({ ...online, announceScope: 'global' }).ok, false)
  assert.equal(C.validateOnlineState({ ...online, runtimeTarget: 'mars' }).ok, false)
  assert.equal(C.validateOnlineState({ ...online, profileId: '' }).ok, false)
  // 多 profile 并存列表
  assert.equal(C.validateOnlineStates([online, { ...online, profileId: 'work', runtimeTarget: 'cloud-node', nodeId: 'n1', announceScope: 'paired-only' }]).ok, true)
  assert.equal(C.validateOnlineStates('x').ok, false)
  assert.equal(C.validateOnlineStates([online, { ...online, online: 'no' }]).issues[0].path, '[1].online')
  assert.equal(C.validateOnlineStates([]).ok, true)

  const req = { requestId: 'req-1', deviceId: 'dev-peer', displayName: '陌生访客', profileId: 'edge-work', status: 'pending', createdAt: '2027-01-01T00:00:00Z' }
  assert.equal(C.validatePairingRequest(req).ok, true)
  assert.equal(C.validatePairingRequest({ ...req, status: 'approved', decision: 'approve', decidedAt: '2027-01-01T00:01:00Z' }).ok, true)
  assert.equal(C.validatePairingRequest({ ...req, status: 'pending', decision: 'reject' }).ok, true)
  assert.equal(C.validatePairingRequest({ ...req, status: 'auto' }).ok, false)
  assert.equal(C.validatePairingRequest({ ...req, decision: 'later' }).ok, false)
  assert.equal(C.validatePairingRequest({ ...req, deviceId: '' }).ok, false)

  // 旧 ActivationState 导出保留且仍校验旧形状
  const legacy = { environmentId: 'env-home', activeProfileId: 'edge-primary', epoch: 1 }
  assert.equal(C.validateActivationState(legacy).ok, true)
  assert.equal(typeof C.validateOnlineState, 'function')
})

test('M0 schema: Environment / Activation / Lease / TaskJournal / ChangeJournal', () => {
  const env = { environmentId: 'env-home', name: '家庭局域网', kind: 'local-lan', createdAt: '2027-01-01T00:00:00Z' }
  assert.equal(C.validateEnvironment(env).ok, true)
  assert.equal(C.validateEnvironment({ ...env, kind: 'datacenter' }).ok, false)
  assert.equal(C.validateEnvironment({ ...env, environmentId: '' }).ok, false)
  assert.equal(C.validateEnvironment({ ...env, nodeId: 5 }).ok, false)

  const act = { environmentId: 'env-home', activeProfileId: 'edge-primary', epoch: 2, runtimeId: 'local', heldSince: '2027-01-01T00:00:00Z', leaseExpiresAt: null }
  assert.equal(C.validateActivationState(act).ok, true)
  assert.equal(C.validateActivationState({ ...act, activeProfileId: null }).ok, true)
  assert.equal(C.validateActivationState({ ...act, epoch: -1 }).ok, false)
  assert.equal(C.validateActivationState({ ...act, activeProfileId: 5 }).ok, false)
  assert.equal(C.validateActivationState({ environmentId: 'e', epoch: 0 }).ok, false)

  const lease = { environmentId: 'env-home', profileId: 'edge-primary', deviceId: 'dev-abc', epoch: 4, holderRuntimeId: 'node-1', expiresAt: '2027-01-01T00:01:00Z', renewedAt: '2027-01-01T00:00:00Z' }
  assert.equal(C.validateLease(lease).ok, true)
  assert.equal(C.validateLease({ ...lease, holderRuntimeId: '' }).ok, false)
  assert.equal(C.validateLease({ ...lease, epoch: 1.2 }).ok, false)
  assert.equal(C.validateLease({ ...lease, expiresAt: undefined }).ok, false)

  const tj = { taskId: 't1', threadId: 'th1', envelopeId: 'm-1', phase: 'reply-ready', checkpoint: { turn: 3 }, epoch: 2, updatedAt: '2027-01-01T00:00:00Z' }
  assert.equal(C.validateTaskJournalEntry(tj).ok, true)
  assert.equal(C.validateTaskJournalEntry({ ...tj, phase: 'interrupted' }).ok, true)
  assert.equal(C.validateTaskJournalEntry({ ...tj, phase: 'flying' }).ok, false)
  assert.equal(C.validateTaskJournalEntry({ ...tj, taskId: '' }).ok, false)
  assert.equal(C.validateTaskJournalEntry({ ...tj, checkpoint: 7 }).ok, false)

  const cj = { seq: 0, kind: 'file', path: 'deliverables/a.md', baseHash: 'h0', localHash: 'h1', cloudHash: null, revision: 5, updatedAt: '2027-01-01T00:00:00Z' }
  assert.equal(C.validateChangeJournalEntry(cj).ok, true)
  assert.equal(C.validateChangeJournalEntry({ ...cj, seq: -1 }).ok, false)
  assert.equal(C.validateChangeJournalEntry({ ...cj, kind: 'other' }).ok, false)
  assert.equal(C.validateChangeJournalEntry({ ...cj, updatedAt: undefined }).ok, false)
})

test('M0 schema: CapabilitySourceEntry / CapabilityBundle valid/invalid', () => {
  assert.equal(C.validateCapabilityEntry(CAP_ENTRY).ok, true)
  const broken = { ...CAP_ENTRY, state: 'broken', compatibility: { local: 'requires-sandbox', reason: 'needs shell' } }
  assert.equal(C.validateCapabilityEntry(broken).ok, true)
  assert.equal(C.validateCapabilityEntry({ ...CAP_ENTRY, kind: 'theme' }).ok, false)
  assert.equal(C.validateCapabilityEntry({ ...CAP_ENTRY, state: 'missing' }).ok, false)
  assert.equal(C.validateCapabilityEntry({ ...CAP_ENTRY, compatibility: undefined }).ok, false)
  assert.equal(C.validateCapabilityEntry({ ...CAP_ENTRY, compatibility: { local: 'maybe' } }).ok, false)
  assert.equal(C.validateCapabilityEntry({ ...CAP_ENTRY, requires: { runtime: ['mars'] } }).ok, false)
  assert.equal(C.validateCapabilityEntry({ ...CAP_ENTRY, provides: { tools: 'glob' } }).ok, false)
  assert.equal(C.validateCapabilityEntry({ ...CAP_ENTRY, sourceId: '' }).ok, false)

  assert.equal(C.validateCapabilityBundle(BUNDLE).ok, true)
  assert.equal(C.validateCapabilityBundle({ ...BUNDLE, bundleHash: '' }).ok, false)
  assert.equal(C.validateCapabilityBundle({ ...BUNDLE, items: [{ sourceId: 'a', hash: 'h' }, { sourceId: 'a', hash: 'h2' }] }).ok, false)
  assert.equal(C.validateCapabilityBundle({ ...BUNDLE, items: [{ sourceId: 'a' }] }).ok, false)
  assert.equal(C.validateCapabilityBundle({ ...BUNDLE, items: [] }).ok, true)
  assert.equal(C.validateCapabilityBundle({ ...BUNDLE, items: 'x' }).ok, false)
})

test('M0 schema: RuntimeStatus / NodeRegistration / SyncState / ConflictRecord', () => {
  const rt = { profileId: 'edge-primary', target: 'local', nodeId: null, modeState: 'ready', epoch: 1, activeSince: '2027-01-01T00:00:00Z' }
  assert.equal(C.validateRuntimeStatus(rt).ok, true)
  assert.equal(C.validateRuntimeStatus({ ...rt, target: 'cloud', nodeId: 'n1' }).ok, true)
  assert.equal(C.validateRuntimeStatus({ ...rt, modeState: 'sleeping' }).ok, false)
  assert.equal(C.validateRuntimeStatus({ ...rt, target: 'mainframe' }).ok, false)
  assert.equal(C.validateRuntimeStatus({ ...rt, profileId: '' }).ok, false)

  const node = { nodeId: 'n1', name: '企业节点', endpoint: 'https://10.0.0.5:8443', status: 'online', version: '0.2.25', lastHeartbeatAt: '2027-01-01T00:00:00Z', resources: { cpu: 4 } }
  assert.equal(C.validateNodeRegistration(node).ok, true)
  assert.equal(C.validateNodeRegistration({ ...node, status: 'dead' }).ok, false)
  assert.equal(C.validateNodeRegistration({ ...node, endpoint: undefined }).ok, false)
  assert.equal(C.validateNodeRegistration({ ...node, resources: [] }).ok, false)

  const sync = { profileId: 'edge-primary', targetNodeId: 'n1', desiredBundleHash: 'sha256:d', ackedBundleHash: null, status: 'pending', items: [{ sourceId: 'plugin:x', version: '1.0.0', hash: 'h', state: 'pending' }], lastJobId: null, updatedAt: '2027-01-01T00:00:00Z' }
  assert.equal(C.validateSyncState(sync).ok, true)
  assert.equal(C.validateSyncState({ ...sync, status: 'done' }).ok, false)
  assert.equal(C.validateSyncState({ ...sync, items: [{ sourceId: 'x' }] }).ok, false)
  assert.equal(C.validateSyncState({ ...sync, items: undefined }).ok, false)
  assert.equal(C.validateSyncState({ ...sync, updatedAt: '' }).ok, false)

  const conflict = { conflictId: 'c1', jobId: 'j1', kind: 'file', path: 'a.md', baseHash: 'h0', localHash: 'h1', cloudHash: 'h2', localMtime: 't1', cloudMtime: 't2', status: 'open', resolution: null }
  assert.equal(C.validateConflictRecord(conflict).ok, true)
  assert.equal(C.validateConflictRecord({ ...conflict, status: 'resolved-local', resolution: 'local' }).ok, true)
  assert.equal(C.validateConflictRecord({ ...conflict, status: 'solved' }).ok, false)
  assert.equal(C.validateConflictRecord({ ...conflict, resolution: 'overwrite' }).ok, false)
  assert.equal(C.validateConflictRecord({ ...conflict, kind: 'bucket' }).ok, false)
})

const VALID_SNAPSHOT = {
  snapshotId: 'snap-1',
  createdAt: '2027-01-01T00:00:00Z',
  schemaVersion: 1,
  profileRevision: 3,
  manifestHash: 'sha256:m',
  capabilityBundleHash: 'sha256:b',
  files: [{ rel: 'deliverables/a.md', sha256: 'sha256:f', size: 12, mode: '644' }],
  excludes: ['secrets/'],
  deviceId: 'dev-abc',
  checksum: 'sha256:all',
}

test('M0 schema: MigrationPreflight / MigrationJob / SnapshotManifest', () => {
  assert.equal(C.validateMigrationPreflight({ ok: true, blockers: [], warnings: ['w'], estimatedBytes: 1024, compatible: true }).ok, true)
  assert.equal(C.validateMigrationPreflight({ ok: 'yes', blockers: [], warnings: [], estimatedBytes: 0, compatible: true }).ok, false)
  assert.equal(C.validateMigrationPreflight({ ok: true, blockers: {}, warnings: [], estimatedBytes: 0, compatible: true }).ok, false)

  const job = { jobId: 'j1', profileId: 'edge-primary', phase: 'materializing', progress: 50, frozen: true }
  assert.equal(C.validateMigrationJob(job).ok, true)
  for (const phase of C.MIGRATION_PHASES) assert.equal(C.validateMigrationJob({ ...job, phase }).ok, true, phase)
  assert.equal(C.validateMigrationJob({ ...job, phase: 'teleporting' }).ok, false)
  assert.equal(C.validateMigrationJob({ ...job, progress: 101 }).ok, false)
  assert.equal(C.validateMigrationJob({ ...job, frozen: 'yes' }).ok, false)
  assert.equal(C.validateMigrationJob({ ...job, error: 5 }).ok, false)

  assert.equal(C.validateSnapshotManifest(VALID_SNAPSHOT).ok, true)
  assert.equal(C.validateSnapshotManifest({ ...VALID_SNAPSHOT, files: [{ rel: 'a', sha256: '', size: 1 }] }).ok, false)
  assert.equal(C.validateSnapshotManifest({ ...VALID_SNAPSHOT, files: [{ rel: 'a', sha256: 'h', size: -1 }] }).ok, false)
  assert.equal(C.validateSnapshotManifest({ ...VALID_SNAPSHOT, excludes: 'x' }).ok, false)
  assert.equal(C.validateSnapshotManifest({ ...VALID_SNAPSHOT, schemaVersion: 0 }).ok, false)
})

test('M0 client mirror snapshot matches host constants (M6 read-only copy)', () => {
  const mirror = JSON.parse(readFileSync(new URL('../lib/contracts/client-mirror.json', import.meta.url), 'utf8'))
  assert.equal(mirror.contractVersion, C.CONTRACT_VERSION)
  assert.equal(mirror.schemaVersion, C.SCHEMA_VERSION)
  assert.deepEqual(mirror.rpc, C.RPC)
  assert.deepEqual(mirror.rpcMethods, C.RPC_METHODS)
  assert.deepEqual(mirror.experimentalRpcs, C.EXPERIMENTAL_RPCS)
  assert.deepEqual(mirror.listRpcs, C.LIST_RPCS)
  assert.deepEqual(mirror.events, C.EVENTS)
  assert.deepEqual(mirror.eventNames, C.EVENT_NAMES)
  assert.deepEqual(mirror.errors, C.ERRORS)
  assert.deepEqual(mirror.errorCodes, C.ERROR_CODES)
  assert.deepEqual(mirror.enums, {
    environmentKinds: C.ENVIRONMENT_KINDS,
    runtimeTargets: C.RUNTIME_TARGETS,
    runtimeModeStates: C.RUNTIME_MODE_STATES,
    capabilityKinds: C.CAPABILITY_KINDS,
    capabilityStates: C.CAPABILITY_STATES,
    capabilityPlanActions: C.CAPABILITY_PLAN_ACTIONS,
    compatLocal: C.COMPAT_LOCAL,
    nodeStatuses: C.NODE_STATUSES,
    syncStatuses: C.SYNC_STATUSES,
    conflictKinds: C.CONFLICT_KINDS,
    conflictStatuses: C.CONFLICT_STATUSES,
    taskPhases: C.TASK_PHASES,
    migrationPhases: C.MIGRATION_PHASES,
    conflictResolutions: C.CONFLICT_RESOLUTIONS,
    announceScopes: C.ANNOUNCE_SCOPES,
    pairingStatuses: C.PAIRING_STATUSES,
    pairingDecisions: C.PAIRING_DECISIONS,
    profileObservationStates: C.PROFILE_OBSERVATION_STATES,
    profileBlockCodes: C.PROFILE_BLOCK_CODES,
    permissionEffects: C.PERMISSION_EFFECTS,
    permissionReasons: C.PERMISSION_REASONS,
  })
})

test('M0 schema: CapabilityAssignPlan valid/invalid（plan 必带 revision 供 expectedRevision 核对）', () => {
  const good = {
    profileId: 'edge-primary', sourceId: 'plugin:@deepseek-ai/dsh-tool-fs-search',
    action: 'assign', enabled: true, revision: 2,
    config: null, target: 'local',
    changes: [{ kind: 'assign', text: '分配「x」' }], warnings: [],
  }
  assert.equal(C.validateCapabilityAssignPlan(good).ok, true)
  const cloud = { profileId: 'work', sourceId: 'skill:office', action: 'update', enabled: true, revision: 0, target: 'cloud-node', config: { a: 1 } }
  assert.equal(C.validateCapabilityAssignPlan(cloud).ok, true)
  assert.equal(C.validateCapabilityAssignPlan({ ...good, action: 'delete' }).ok, false, 'action 枚举外拒绝')
  assert.equal(C.validateCapabilityAssignPlan({ ...good, enabled: false }).ok, false, 'enabled 必须 true')
  const noRev = { profileId: 'edge-primary', sourceId: 's', action: 'assign', enabled: true }
  assert.equal(C.validateCapabilityAssignPlan(noRev).ok, false, '缺 revision 拒绝')
  assert.equal(C.validateCapabilityAssignPlan({ ...good, revision: -1 }).ok, false, 'revision 负数拒绝')
  assert.equal(C.validateCapabilityAssignPlan({ ...good, target: 'k8s' }).ok, false, 'target 枚举外拒绝')
  assert.equal(C.validateCapabilityAssignPlan({ ...good, config: 'x' }).ok, false, 'config 必须 object/null')
  // RPC_META planAssign 保持 phase A 非实验
  assert.equal(C.RPC_META['capability.planAssign'].phase, 'A')
  assert.equal(C.isExperimentalRpc('capability.planAssign'), false)
})

test('M0 rpc closeout: experimental phase-B markers and list RPC contract', () => {
  // 阶段 B 接口标 experimental；阶段 A 方法不标
  for (const m of C.EXPERIMENTAL_RPCS) {
    assert.equal(C.isExperimentalRpc(m), true, m + ' should be experimental')
    assert.equal(C.RPC_META[m].phase, 'B', m + ' phase')
    assert.equal(C.RPC_META[m].experimental, true, m + ' experimental flag')
  }
  for (const m of C.RPC_METHODS) {
    if (C.EXPERIMENTAL_RPCS.includes(m)) continue
    assert.equal(C.RPC_META[m].phase, 'A', m + ' phase')
    assert.equal(C.RPC_META[m].experimental, false, m + ' experimental flag')
    assert.equal(C.isExperimentalRpc(m), false)
  }
  for (const m of ['node.list', 'node.pair', 'conflict.list', 'conflict.resolve', 'migration.preflight', 'sync.diff', 'migration.rollback']) {
    assert.ok(C.EXPERIMENTAL_RPCS.includes(m), 'expected experimental: ' + m)
  }
  for (const m of ['node.list', 'conflict.list', 'profile.onlineStates']) assert.ok(C.LIST_RPCS.includes(m))

  // 未支持错误形状：不是空数组，可校验，带 method/experimental
  const unsup = C.makeUnsupportedError('node.list')
  assert.equal(unsup.code, 'NOT_SUPPORTED')
  assert.equal(unsup.retryable, false)
  assert.deepEqual(unsup.details, { method: 'node.list', experimental: true })
  assert.equal(C.isUnsupportedError(unsup), true)
  assert.equal(C.isUnsupportedError(C.makeError('PROFILE_INVALID')), false)
  assert.equal(C.validateError(unsup).ok, true)

  // validateListResult：成功/空列表/未支持/普通错误/非法
  assert.deepEqual(C.validateListResult('node.list', { ok: true, items: [] }), { ok: true, kind: 'empty', issues: [] })
  assert.equal(C.validateListResult('node.list', { ok: true, items: [{ nodeId: 'n1' }] }).kind, 'ok')
  const u = C.validateListResult('conflict.list', { ok: false, error: C.makeUnsupportedError('conflict.list') })
  assert.equal(u.ok, true)
  assert.equal(u.kind, 'unsupported')
  const errRes = C.validateListResult('profile.list', { ok: false, error: C.makeError('NODE_OFFLINE') })
  assert.equal(errRes.kind, 'error')
  // 未支持却返回空 items / 裸数组 / method 不匹配 → invalid
  assert.equal(C.validateListResult('node.list', { ok: false, error: C.makeUnsupportedError('conflict.list') }).ok, false)
  assert.equal(C.validateListResult('node.list', { ok: false, error: { code: 'NOT_SUPPORTED', message: 'x', retryable: false, details: { method: 'node.list' } } }).ok, false)
  assert.equal(C.validateListResult('node.list', { ok: false, error: C.makeUnsupportedError('node.list'), items: [] }).ok, false)
  assert.equal(C.validateListResult('node.list', []).ok, false)
  assert.equal(C.validateListResult('node.list', { ok: true }).ok, false)
  assert.equal(C.validateListResult('profile.get', { ok: true, items: [] }).ok, false)

  // 新方法请求校验
  assert.equal(C.validateRpcRequest('profile.observations', {}).ok, true)
  assert.equal(C.validateRpcRequest('profile.observations', { profileId: 'edge-primary', environmentId: 'env-home' }).ok, true)
  assert.equal(C.validateRpcRequest('profile.observations', { profileId: 5 }).ok, true) // 可选参数由实现校验类型；契约只查必填
  assert.equal(C.validateRpcRequest('session.binding', { sessionId: 's1' }).ok, true)
  assert.equal(C.validateRpcRequest('session.binding', {}).ok, false)
  assert.equal(C.validateRpcRequest('session.binding', { sessionId: null }).ok, false)
  assert.equal(C.validateRpcRequest('session.binding', 'x').ok, false)
})

test('M0 schema closeout: SessionBinding (profile binding + child inheritance)', () => {
  const b = { sessionId: 'session-1', profileId: 'edge-primary', profileRevision: 3, runtimeInstanceId: 'local-abc', epoch: 2, runtimeTarget: 'local', boundAt: '2027-01-01T00:00:00Z' }
  assert.deepEqual(C.validateSessionBinding(b), { ok: true, issues: [] })
  const child = { ...b, sessionId: 'session-2', parentSessionId: 'session-1', child: true }
  assert.equal(C.validateSessionBinding(child).ok, true)
  const cloud = { ...b, runtimeTarget: 'cloud', parentSessionId: null }
  assert.equal(C.validateSessionBinding(cloud).ok, true)
  const bad = (patch, path) => {
    const r = C.validateSessionBinding({ ...b, ...patch })
    assert.equal(r.ok, false, JSON.stringify(patch) + ' should fail')
    assert.ok(r.issues.some((i) => i.path === path), 'expected issue at ' + path + ': ' + JSON.stringify(r.issues))
  }
  bad({ sessionId: '' }, 'sessionId')
  bad({ profileId: undefined }, 'profileId')
  bad({ profileRevision: -1 }, 'profileRevision')
  bad({ profileRevision: 1.5 }, 'profileRevision')
  bad({ runtimeInstanceId: '' }, 'runtimeInstanceId')
  bad({ epoch: -1 }, 'epoch')
  bad({ runtimeTarget: 'mars' }, 'runtimeTarget')
  bad({ parentSessionId: 5 }, 'parentSessionId')
  bad({ child: 'yes' }, 'child')
  assert.equal(C.validateSessionBinding(null).ok, false)
})

test('M0 schema closeout: ProfileObservation (intent vs observed) and list', () => {
  const o = { profileId: 'edge-primary', onlineIntent: true, observedState: 'online', runtimeTarget: 'local', runtimeInstanceId: 'local-abc', profileRevision: 3, epoch: 2, lastObservedAt: '2027-01-01T00:00:00Z', blockingCode: null, blockingMessage: null }
  assert.equal(C.validateProfileObservation(o).ok, true)
  // 五态均合法；意图与观测可分离（意图在线但观测 unknown/deploy-failed）
  for (const s of ['closed', 'online', 'unknown', 'deploy-failed', 'unsupported']) {
    assert.equal(C.validateProfileObservation({ ...o, observedState: s }).ok, true, s)
  }
  assert.equal(C.validateProfileObservation({ ...o, onlineIntent: false, observedState: 'closed' }).ok, true)
  assert.equal(C.validateProfileObservation({ ...o, observedState: 'unknown', blockingCode: 'node-offline', blockingMessage: '控制台断连' }).ok, true)
  assert.equal(C.validateProfileObservation({ ...o, observedState: 'deploy-failed', blockingCode: 'deploy-failed' }).ok, true)
  assert.equal(C.validateProfileObservation({ ...o, observedState: 'unsupported', blockingCode: 'experimental-unsupported' }).ok, true)
  const bad = (patch, path) => {
    const r = C.validateProfileObservation({ ...o, ...patch })
    assert.equal(r.ok, false, JSON.stringify(patch) + ' should fail')
    assert.ok(r.issues.some((i) => i.path === path), 'expected issue at ' + path + ': ' + JSON.stringify(r.issues))
  }
  bad({ observedState: 'offline' }, 'observedState')
  bad({ onlineIntent: 'yes' }, 'onlineIntent')
  bad({ onlineIntent: undefined }, 'onlineIntent')
  bad({ runtimeTarget: 'mars' }, 'runtimeTarget')
  bad({ runtimeTarget: undefined }, 'runtimeTarget')
  bad({ blockingCode: 'made-up-reason' }, 'blockingCode')
  bad({ profileId: '' }, 'profileId')
  bad({ epoch: -1 }, 'epoch')
  assert.equal(C.validateProfileObservation(null).ok, false)
  // 列表
  assert.equal(C.validateProfileObservations([o, { ...o, profileId: 'work', runtimeTarget: 'cloud-node', nodeId: 'n1', observedState: 'unknown' }]).ok, true)
  assert.equal(C.validateProfileObservations('x').ok, false)
  assert.equal(C.validateProfileObservations([o, { ...o, onlineIntent: 1 }]).issues[0].path, '[1].onlineIntent')
  assert.equal(C.validateProfileObservations([]).ok, true)
})

test('M0 schema closeout: PermissionDecision (allow/deny, fail-closed binding reasons)', () => {
  assert.equal(C.validatePermissionDecision({ effect: 'allow', reason: 'allowed', profileId: 'edge-primary', sessionId: 's1', tool: 'read', target: '/ws/a.md' }).ok, true)
  assert.equal(C.validatePermissionDecision({ effect: 'allow', reason: 'not_edge_session', profileId: null, sessionId: null }).ok, true)
  for (const reason of ['malformed', 'escalation', 'popup_prone_tool_denied', 'result_report_no_local_write', 'document_tool_blocked', 'tool_not_allowed', 'patch_unparsed', 'path_check_failed', 'write_outside', 'read_outside', 'session_unbound', 'stale_binding', 'policy_unavailable']) {
    assert.equal(C.validatePermissionDecision({ effect: 'deny', reason, profileId: 'edge-primary', sessionId: 's1', tool: 'host_shell', message: 'nope' }).ok, true, reason)
  }
  const bad = (patch, path) => {
    const r = C.validatePermissionDecision({ effect: 'deny', reason: 'tool_not_allowed', ...patch })
    assert.equal(r.ok, false, JSON.stringify(patch) + ' should fail')
    assert.ok(r.issues.some((i) => i.path === path), 'expected issue at ' + path + ': ' + JSON.stringify(r.issues))
  }
  bad({ effect: 'maybe' }, 'effect')
  bad({ reason: 'unknown_reason' }, 'reason')
  bad({ profileId: 5 }, 'profileId')
  bad({ sessionId: 5 }, 'sessionId')
  bad({ tool: 5 }, 'tool')
  bad({ target: 5 }, 'target')
  assert.equal(C.validatePermissionDecision(null).ok, false)
  // 枚举完备：M3 既有拒绝码都在契约里
  for (const code of ['malformed', 'escalation', 'popup_prone_tool_denied', 'result_report_no_local_write', 'document_tool_blocked', 'tool_not_allowed', 'patch_unparsed', 'path_check_failed', 'write_outside', 'read_outside']) {
    assert.ok(C.PERMISSION_REASONS.includes(code), 'missing M3 reason ' + code)
  }
})

test('M0 purity: no node imports / no host dependencies', () => {
  for (const f of ['errors.mjs', 'events.mjs', 'rpc.mjs', 'schema.mjs', 'index.mjs']) {
    const src = readFileSync(new URL('../lib/contracts/' + f, import.meta.url), 'utf8')
    assert.ok(!/from\s+['"](?!\.\/)/.test(src), f + ' imports outside contracts dir')
    assert.ok(!/require\(/.test(src), f + ' uses require')
    assert.ok(!/node:/.test(src), f + ' imports node builtins')
  }
})
