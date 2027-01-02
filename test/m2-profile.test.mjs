// M2 Profile/Manifest 存储单测：默认迁移、校验、revision、原子写、损坏回退、legacy 重置、环境管理
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateProfile, validateEnvironment, ERRORS, validateRpcRequest, RPC } from '../lib/contracts/index.mjs'
import { ProfileStore } from '../lib/modules/m2-agent-profile.mjs'
import {
  legacyDefaults, EDGE_PRESET_ROWS, EDGE_ALLOWED_TOOLS, DEFAULT_PROFILE_ID, DEFAULT_ENVIRONMENT_ID,
  EDGE_PRESET_ID, diffAgainstLegacy,
} from '../lib/modules/m2-profile-defaults.mjs'

function tmpRoot(prefix = 'm2-profile-') {
  return mkdtempSync(join(tmpdir(), prefix))
}
function mkStore(root, extra = {}) {
  return new ProfileStore({ rootDir: root, now: () => Date.parse('2027-01-01T08:00:00.000Z'), ...extra })
}

test('M2-DEFAULTS: 0.2.25 legacy 默认值符合冻结契约与 gold 快照字段', () => {
  const root = tmpRoot()
  const { environment, profile } = legacyDefaults({ rootDir: root, dataDir: root, now: () => Date.parse('2027-01-01T08:00:00.000Z') })
  assert.equal(validateEnvironment(environment).ok, true)
  const v = validateProfile(profile)
  assert.equal(v.ok, true, JSON.stringify(v.issues))
  assert.equal(profile.schemaVersion, 1)
  assert.equal(profile.id, DEFAULT_PROFILE_ID)
  assert.equal(profile.environmentId, DEFAULT_ENVIRONMENT_ID)
  assert.equal(profile.runtime.target, 'local')
  assert.equal(profile.preset.id, EDGE_PRESET_ID)
  assert.deepEqual(profile.preset.rows, [...EDGE_PRESET_ROWS])
  assert.deepEqual(profile.toolPolicy.allowTools, [...EDGE_ALLOWED_TOOLS])
  assert.deepEqual(profile.toolPolicy.denyTools, ['document_convert', 'document_recalculate'])
  assert.deepEqual(profile.toolPolicy.writeRoots, [join(root, 'a2a-workspace')])
  assert.deepEqual(profile.toolPolicy.readRoots, [join(root, 'a2a-workspace'), join(root, 'a2a-files')])
  assert.equal(profile.workspaceRoot, join(root, 'a2a-workspace'))
  assert.equal(profile.storage.dataDir, root)
  assert.equal(profile.identity.keyRef, 'a2a-state.json#selfDeviceId')
  assert.equal(profile.a2a.transport, 'direct-http')
  assert.equal(profile.a2a.port, null)
  assert.equal(profile.revision, 1)
  assert.equal(profile.identityLabel, '')
  assert.equal(profile.online, false)
  assert.equal(profile.announceScope, 'bound-environment')
  assert.equal(profile.autoOnlineOnEnvironmentEnter, true)
  assert.equal(diffAgainstLegacy(profile, { dataDir: root }).equivalent, true)
  assert.ok(!profile.identity.deviceId || typeof profile.identity.deviceId === 'string')
})

test('M2-INIT: 首次 init 幂等迁移默认环境和默认 profile（0.2.25 等价）', () => {
  const root = tmpRoot()
  const store = mkStore(root)
  const r1 = store.init()
  assert.equal(r1.ok, true)
  assert.equal(r1.createdProfile, true)
  assert.equal(r1.createdEnvironment, true)
  assert.ok(existsSync(join(root, 'profiles', DEFAULT_PROFILE_ID + '.json')))
  assert.ok(existsSync(join(root, 'environments.json')))
  const r2 = store.init()
  assert.equal(r2.createdProfile, false)
  assert.equal(r2.createdEnvironment, false)
  const got = store.get(DEFAULT_PROFILE_ID)
  assert.equal(got.ok, true)
  assert.equal(got.profile.displayName, '对外智能体')
  const envs = store.listEnvironments()
  assert.equal(envs.ok, true)
  assert.equal(envs.environments.length, 1)
  assert.equal(envs.environments[0].environmentId, DEFAULT_ENVIRONMENT_ID)
  // dry-run 等价
  assert.equal(store.dryRunLegacy().equivalent, true)
  // 目录里无临时残留
  assert.deepEqual(readdirSync(join(root, 'profiles')).filter((n) => n.includes('.tmp-')), [])
})

test('M2-CRUD: 新建第二个 profile（企业环境/云沙箱）与更新 revision 递增、旧 revision 冲突', () => {
  const root = tmpRoot()
  const store = mkStore(root)
  store.init()
  const env = store.upsertEnvironment({ environmentId: 'env-enterprise', name: '企业内网', kind: 'enterprise', orgId: 'corp', nodeId: 'node-1' })
  assert.equal(env.ok, true)
  const created = store.create({
    id: 'work-sandbox',
    displayName: '工作智能体',
    environmentId: 'env-enterprise',
    runtime: { target: 'cloud', nodeId: 'node-1' },
    workspaceRoot: '/sandbox/ws',
    capabilities: [{ sourceId: 'plugin:a2a', enabled: true, pinnedVersion: '0.2.25', config: { x: 1 } }],
  })
  assert.equal(created.ok, true, JSON.stringify(created.error))
  assert.equal(created.profile.runtime.target, 'cloud-node') // cloud 别名规范化
  assert.equal(created.profile.revision, 1)
  assert.equal(created.profile.environmentId, 'env-enterprise')
  // 隔离字段保留
  assert.equal(created.profile.workspaceRoot, '/sandbox/ws')
  assert.equal(created.profile.capabilities[0].sourceId, 'plugin:a2a')
  assert.equal(created.profile.capabilities[0].pinnedVersion, '0.2.25')
  // 默认 profile 未被影响
  assert.equal(store.get(DEFAULT_PROFILE_ID).profile.environmentId, DEFAULT_ENVIRONMENT_ID)

  // 更新：revision 必须匹配
  const conflict = store.update('work-sandbox', { displayName: '工作智能体2' }, 99)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.error.code, ERRORS.PROFILE_REVISION_CONFLICT)
  assert.equal(conflict.error.retryable, true)
  assert.equal(conflict.error.details.currentRevision, 1)

  const updated = store.update('work-sandbox', { displayName: '工作智能体2' }, 1)
  assert.equal(updated.ok, true)
  assert.equal(updated.profile.revision, 2)
  assert.equal(updated.profile.displayName, '工作智能体2')
  assert.equal(updated.profile.identity.displayName, '工作智能体2') // 改名身份跟随
  assert.equal(updated.profile.workspaceRoot, '/sandbox/ws')
  // 旧 revision 再次更新被拒
  const stale = store.update('work-sandbox', { instruction: 'x' }, 1)
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, ERRORS.PROFILE_REVISION_CONFLICT)
})

test('M2-VALIDATE: 非法字段/未知字段/不可变字段/重复 id/环境缺失都拒绝并给字段级人话错误', () => {
  const root = tmpRoot()
  const store = mkStore(root)
  store.init()
  // 空 displayName + 重复 capability + 非法 runtime.target
  const bad = store.create({
    id: 'bad-profile',
    displayName: '',
    environmentId: DEFAULT_ENVIRONMENT_ID,
    runtime: { target: 'moon', nodeId: null },
    capabilities: [{ sourceId: 'a', enabled: true }, { sourceId: 'a', enabled: true }],
  })
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, ERRORS.PROFILE_INVALID)
  const paths = bad.error.details.issues.map((x) => x.path)
  assert.ok(paths.includes('displayName'))
  assert.ok(paths.some((p) => p.startsWith('capabilities[') && p.endsWith('.sourceId')))
  assert.ok(paths.includes('runtime.target'))
  // 未知字段
  const unk = store.create({ id: 'p2', displayName: 'P2', environmentId: DEFAULT_ENVIRONMENT_ID, bogus: 1 })
  assert.equal(unk.ok, false)
  assert.equal(unk.error.code, ERRORS.PROFILE_INVALID)
  // 重复 id
  const dup = store.create({ id: DEFAULT_PROFILE_ID, displayName: '重复' })
  assert.equal(dup.ok, false)
  assert.equal(dup.error.code, ERRORS.PROFILE_INVALID)
  // 环境不存在
  const envMissing = store.create({ id: 'p3', displayName: 'P3', environmentId: 'env-unknown' })
  assert.equal(envMissing.ok, false)
  assert.equal(envMissing.error.code, ERRORS.ENVIRONMENT_NOT_FOUND)
  // 不可变字段 patch
  const cur = store.get(DEFAULT_PROFILE_ID).profile
  const imm = store.update(DEFAULT_PROFILE_ID, { id: 'hacked' }, cur.revision)
  assert.equal(imm.ok, false)
  assert.equal(imm.error.code, ERRORS.PROFILE_INVALID)
  // cloud-node 缺 nodeId
  const cloudNoNode = store.create({ id: 'p4', displayName: 'P4', environmentId: DEFAULT_ENVIRONMENT_ID, runtime: { target: 'cloud-node', nodeId: null } })
  assert.equal(cloudNoNode.ok, false)
  assert.equal(cloudNoNode.error.code, ERRORS.PROFILE_INVALID)
  assert.ok(cloudNoNode.error.details.issues.some((x) => x.path === 'runtime.nodeId'))
  // profile.validate 返回 M0 形状
  const pv = store.validate({ schemaVersion: 1, id: 'x' })
  assert.equal(pv.ok, false)
  assert.ok(Array.isArray(pv.issues) && pv.issues.length > 0)
})

test('M2-ATOMIC: 原子写（无 .tmp 残留）且 a2a-state.json 永不被触碰', () => {
  const root = tmpRoot()
  const stateFile = join(root, 'a2a-state.json')
  writeFileSync(stateFile, '{"selfDeviceId":"dev-keep"}\n', 'utf8')
  const store = mkStore(root)
  store.init()
  store.update(DEFAULT_PROFILE_ID, { displayName: 'Atlas' }, 1)
  const files = readdirSync(join(root, 'profiles'))
  assert.deepEqual(files.filter((n) => n.includes('.tmp-')), [])
  assert.equal(readFileSync(stateFile, 'utf8'), '{"selfDeviceId":"dev-keep"}\n')
  const parsed = JSON.parse(readFileSync(join(root, 'profiles', DEFAULT_PROFILE_ID + '.json'), 'utf8'))
  assert.equal(parsed.displayName, 'Atlas')
  assert.equal(parsed.revision, 2)
})

test('M2-CORRUPT: 损坏 JSON/非法 schemaVersion 记录错误不静默，默认 get 报错，fallback/resetToLegacy 可恢复', () => {
  const root = tmpRoot()
  const store = mkStore(root)
  store.init()
  const file = join(root, 'profiles', DEFAULT_PROFILE_ID + '.json')
  writeFileSync(file, '{not valid json', 'utf8')
  const got = store.get(DEFAULT_PROFILE_ID)
  assert.equal(got.ok, false)
  assert.equal(got.error.code, ERRORS.PROFILE_INVALID)
  assert.ok(store.errors.length > 0)
  const fb = store.get(DEFAULT_PROFILE_ID, { fallback: true })
  assert.equal(fb.ok, true)
  assert.equal(fb.source, 'legacy-fallback')
  assert.equal(fb.profile.id, DEFAULT_PROFILE_ID)
  const list = store.list()
  assert.equal(list.profiles.length, 0)
  assert.ok(list.corrupt.length >= 1)
  assert.ok(list.errors.length >= 1)
  // resetToLegacy 恢复
  const reset = store.resetToLegacy(DEFAULT_PROFILE_ID)
  assert.equal(reset.ok, true)
  assert.equal(store.get(DEFAULT_PROFILE_ID).ok, true)
  assert.equal(reset.profile.revision, 1) // 原文件损坏无有效 revision
  // 恢复后 revision 递增
  const reset2 = store.resetToLegacy(DEFAULT_PROFILE_ID)
  assert.equal(reset2.profile.revision, 2)
  // 未知 schemaVersion 拒绝
  writeFileSync(file, JSON.stringify({ ...reset2.profile, schemaVersion: 99 }), 'utf8')
  const badVer = store.get(DEFAULT_PROFILE_ID)
  assert.equal(badVer.ok, false)
  assert.equal(badVer.error.code, ERRORS.PROFILE_INVALID)
  assert.ok(store.errors.some((e) => String(e.reason).includes('schemaVersion')))
  const reset3 = store.resetToLegacy()
  assert.equal(reset3.ok, true)
  assert.equal(reset3.profile.schemaVersion, 1)
})

test('M2-REMOVE: 删除需两步确认；激活中拒绝 PROFILE_IN_USE；环境被引用不可删', () => {
  const root = tmpRoot()
  const store = mkStore(root)
  store.init()
  assert.equal(store.remove(DEFAULT_PROFILE_ID, { confirm: false }).error.code, ERRORS.PROFILE_INVALID)
  assert.equal(store.remove(DEFAULT_PROFILE_ID).error.code, ERRORS.PROFILE_INVALID)
  // 非法 confirm 被 RPC 契约拦
  const rpcBad = validateRpcRequest(RPC.PROFILE_REMOVE, { profileId: DEFAULT_PROFILE_ID, confirm: 'yes' })
  assert.equal(rpcBad.ok, false)
  // 激活中
  store.setActiveChecker((id) => id === DEFAULT_PROFILE_ID)
  const inUse = store.remove(DEFAULT_PROFILE_ID, { confirm: true })
  assert.equal(inUse.ok, false)
  assert.equal(inUse.error.code, ERRORS.PROFILE_IN_USE)
  store.setActiveChecker(null)
  const removed = store.remove(DEFAULT_PROFILE_ID, { confirm: true })
  assert.equal(removed.ok, true)
  assert.equal(store.get(DEFAULT_PROFILE_ID).ok, false)
  // 环境仍被引用？默认 profile 已删 → 可删环境
  const envDel = store.removeEnvironment(DEFAULT_ENVIRONMENT_ID)
  assert.equal(envDel.ok, true)
  assert.equal(store.removeEnvironment(DEFAULT_ENVIRONMENT_ID).error.code, ERRORS.ENVIRONMENT_NOT_FOUND)
  // 创建一个引用新环境的 profile，再删环境被拒
  store.upsertEnvironment({ environmentId: 'env-a', name: 'A', kind: 'community' })
  store.create({ id: 'pa', displayName: 'PA', environmentId: 'env-a' })
  const blocked = store.removeEnvironment('env-a')
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error.code, ERRORS.PROFILE_IN_USE)
  assert.deepEqual(blocked.error.details.profiles, ['pa'])
})

test('M2-ISOLATION: 多 profile 各自环境/工作区/数据目录/能力/身份字段不串', () => {
  const root = tmpRoot()
  const store = mkStore(root)
  store.init()
  store.upsertEnvironment({ environmentId: 'env-community', name: '社区局域网', kind: 'community' })
  const a = store.create({
    id: 'community-local', displayName: '社区身份', environmentId: 'env-community',
    workspaceRoot: '/ws/community', capabilities: [{ sourceId: 'skill:office', enabled: true }],
    identity: { deviceId: 'dev-community', keyRef: 'secrets/community.key', displayName: '社区身份' },
  })
  assert.equal(a.ok, true)
  const b = store.create({
    id: 'enterprise-cloud', displayName: '企业身份', environmentId: 'env-enterprise',
    runtime: { target: 'cloud-node', nodeId: 'node-2' }, workspaceRoot: '/ws/enterprise',
    capabilities: [{ sourceId: 'plugin:doc', enabled: true }],
    identity: { deviceId: 'dev-enterprise', keyRef: 'secrets/enterprise.key', displayName: '企业身份' },
  })
  assert.equal(b.ok, false) // 环境不存在
  store.upsertEnvironment({ environmentId: 'env-enterprise', name: '企业', kind: 'enterprise', nodeId: 'node-2' })
  const b2 = store.create({
    id: 'enterprise-cloud', displayName: '企业身份', environmentId: 'env-enterprise',
    runtime: { target: 'cloud-node', nodeId: 'node-2' }, workspaceRoot: '/ws/enterprise',
    capabilities: [{ sourceId: 'plugin:doc', enabled: true }],
    identity: { deviceId: 'dev-enterprise', keyRef: 'secrets/enterprise.key', displayName: '企业身份' },
  })
  assert.equal(b2.ok, true, JSON.stringify(b2.error))
  const pa = store.get('community-local').profile
  const pb = store.get('enterprise-cloud').profile
  const pd = store.get(DEFAULT_PROFILE_ID).profile
  assert.notEqual(pa.workspaceRoot, pb.workspaceRoot)
  assert.notEqual(pa.identity.deviceId, pb.identity.deviceId)
  assert.notEqual(pa.identity.keyRef, pb.identity.keyRef)
  assert.equal(pd.identity.deviceId, undefined)
  assert.deepEqual(pa.capabilities.map((c) => c.sourceId), ['skill:office'])
  assert.deepEqual(pb.capabilities.map((c) => c.sourceId), ['plugin:doc'])
  assert.equal(store.list({ environmentId: 'env-community' }).profiles.length, 1)
  assert.equal(store.list().profiles.length, 3)
})

test('M2-EVENTS: profile/environment 变更发出契约事件名且监听器抛错不影响存储', () => {
  const root = tmpRoot()
  const events = []
  const store = mkStore(root, { onEvent: (type, payload) => { events.push({ type, payload }) } })
  store.init()
  store.create({ id: 'p-event', displayName: '事件', environmentId: DEFAULT_ENVIRONMENT_ID })
  store.upsertEnvironment({ environmentId: 'env-x', name: 'X', kind: 'community' })
  assert.ok(events.some((e) => e.type === 'profile/changed' && e.payload.profile?.id === 'p-event'))
  assert.ok(events.some((e) => e.type === 'environment/changed' && e.payload.environment?.environmentId === 'env-x'))
  const root2 = tmpRoot()
  const store2 = mkStore(root2, { onEvent: () => { throw new Error('listener boom') } })
  assert.equal(store2.init().ok, true)
  assert.equal(store2.create({ id: 'p-ok', displayName: 'OK', environmentId: DEFAULT_ENVIRONMENT_ID }).ok, true)
})

test('M2-IDENTITY-FIELDS: 多身份标签 identityLabel/可见范围 announceScope/在线意图与自动上线策略校验与默认值', () => {
  const root = tmpRoot()
  const store = mkStore(root)
  store.init()
  const def = store.get(DEFAULT_PROFILE_ID).profile
  assert.equal(def.autoOnlineOnEnvironmentEnter, true) // 默认 profile 随绑定环境进入自动上线
  assert.equal(def.online, false)
  assert.equal(def.identityLabel, '')
  assert.equal(def.announceScope, 'bound-environment')
  // 新建身份默认不自动上线（由用户手动开）
  const created = store.create({
    id: 'work', displayName: '工作助手', identityLabel: '  工作  ', environmentId: DEFAULT_ENVIRONMENT_ID,
    announceScope: 'paired-only', role: '企业工作对外智能体',
  })
  assert.equal(created.ok, true, JSON.stringify(created.error))
  assert.equal(created.profile.identityLabel, '工作')
  assert.equal(created.profile.announceScope, 'paired-only')
  assert.equal(created.profile.autoOnlineOnEnvironmentEnter, false)
  assert.equal(created.profile.online, false)
  assert.equal(created.profile.role, '企业工作对外智能体')
  // 更新 identityLabel/announceScope/online/autoOnlineOnEnvironmentEnter
  const updated = store.update('work', { identityLabel: '公司', announceScope: 'lan-only', online: true, autoOnlineOnEnvironmentEnter: true }, 1)
  assert.equal(updated.ok, true)
  assert.equal(updated.profile.identityLabel, '公司')
  assert.equal(updated.profile.announceScope, 'lan-only')
  assert.equal(updated.profile.online, true)
  assert.equal(updated.profile.autoOnlineOnEnvironmentEnter, true)
  // 非法 announceScope / identityLabel 拒绝
  const badScope = store.create({ id: 'p-vis', displayName: 'PV', identityLabel: 'x', announceScope: 'public' })
  assert.equal(badScope.ok, false)
  assert.equal(badScope.error.code, ERRORS.PROFILE_INVALID)
  assert.ok(badScope.error.details.issues.some((x) => x.path === 'announceScope'))
  const longLabel = store.create({ id: 'p-label', displayName: 'PL', identityLabel: 'x'.repeat(21) })
  assert.equal(longLabel.ok, false)
  assert.ok(longLabel.error.details.issues.some((x) => x.path === 'identityLabel'))
  const badOnline = store.create({ id: 'p-online', displayName: 'PO', online: 'yes' })
  assert.equal(badOnline.ok, false)
  assert.ok(badOnline.error.details.issues.some((x) => x.path === 'online'))
  // 环境 defaultProfileId 透传保存
  const envs = store.listEnvironments().environments
  const ent = store.upsertEnvironment({ ...envs[0], defaultProfileId: 'work' })
  assert.equal(ent.ok, true)
  assert.equal(store.getEnvironment(DEFAULT_ENVIRONMENT_ID).defaultProfileId, 'work')
})

test('M2-RPC-CONTRACT: M2 相关 RPC 参数通过 M0 冻结校验', () => {
  assert.equal(validateRpcRequest(RPC.PROFILE_CREATE, { profile: { id: 'x' } }).ok, true)
  assert.equal(validateRpcRequest(RPC.PROFILE_UPDATE, { profileId: 'x', patch: {}, expectedRevision: 1 }).ok, true)
  assert.equal(validateRpcRequest(RPC.PROFILE_UPDATE, { profileId: 'x', patch: {} }).ok, false)
  assert.equal(validateRpcRequest(RPC.PROFILE_ACTIVATE, { profileId: 'x' }).ok, true)
  assert.equal(validateRpcRequest(RPC.ENVIRONMENT_UPSERT, {}).ok, false)
})
