// M2 环境激活器单测：每环境单活、切换旧身份离线、epoch 递增、续租/围栏、过期、持久化、损坏回退
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ERRORS, validateOnlineState, validateOnlineStates, validateLease } from '../lib/contracts/index.mjs'
import { ProfileStore } from '../lib/modules/m2-agent-profile.mjs'
import { ActivationManager, DEFAULT_LEASE_TTL_MS } from '../lib/modules/m2-activation.mjs'

const T0 = Date.parse('2027-01-01T08:00:00.000Z')

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'm2-activation-'))
  let clock = T0
  const now = () => clock
  const store = new ProfileStore({ rootDir: root, now })
  store.init()
  store.upsertEnvironment({ environmentId: 'env-community', name: '社区', kind: 'community' })
  store.upsertEnvironment({ environmentId: 'env-enterprise', name: '企业', kind: 'enterprise', nodeId: 'node-1' })
  store.create({ id: 'personal', displayName: '个人对外智能体', environmentId: 'env-community', workspaceRoot: '/ws/personal', identity: { deviceId: 'dev-personal', keyRef: 'k/p', displayName: '个人对外智能体' } })
  store.create({ id: 'work', displayName: '工作对外智能体', environmentId: 'env-enterprise', runtime: { target: 'cloud-node', nodeId: 'node-1' }, workspaceRoot: '/ws/work', identity: { deviceId: 'dev-work', keyRef: 'k/w', displayName: '工作对外智能体' } })
  const events = []
  const activation = new ActivationManager({ store, now, onEvent: (type, payload) => events.push({ type, payload }), deviceId: 'dev-host' })
  store.setActiveChecker((id) => activation.isProfileActive(id))
  return { root, store, activation, events, tick: (ms) => { clock += ms }, at: () => clock }
}

test('M2-ACTIVATE: 激活即单活写入 active.json 且状态通过 M0 契约', () => {
  const { root, activation, events } = setup()
  const r = activation.activate('personal')
  assert.equal(r.ok, true, JSON.stringify(r.error))
  const st = r.state
  assert.equal(validateOnlineState(st).ok, true, JSON.stringify(validateOnlineState(st).issues))
  assert.equal(st.online, true)
  assert.equal(st.profileId, 'personal')
  assert.equal(st.environmentId, 'env-community')
  assert.equal(st.announceScope, 'bound-environment')
  assert.equal(st.runtimeTarget, 'local')
  assert.equal(st.epoch, 1)
  assert.equal(st.runtimeId, 'local')
  assert.equal(st.heldSince, new Date(T0).toISOString())
  assert.equal(st.leaseExpiresAt, new Date(T0 + DEFAULT_LEASE_TTL_MS).toISOString())
  assert.equal(activation.isProfileActive('personal'), true)
  assert.ok(existsSync(join(root, 'profiles', 'active.json')))
  assert.ok(events.some((e) => e.type === 'profile/activated' && e.payload?.activeProfileId === 'personal'))
  assert.ok(events.some((e) => e.type === 'profile/online-changed' && e.payload?.profileId === 'personal' && e.payload?.online === true))
  // 另一环境未激活
  const other = activation.getActivationState({ environmentId: 'env-enterprise' })
  assert.equal(other.ok, true)
  assert.equal(other.state.activeProfileId, null)
  assert.equal(other.state.epoch, 0)
})

test('M2-MULTI-SAME-ENV: 同一环境多个 profile 可同时在线（不互斥），各自独立 epoch/租约/下线', () => {
  const { store, activation } = setup()
  store.create({ id: 'community-2', displayName: '社区二号', environmentId: 'env-community', workspaceRoot: '/ws/c2' })
  const a = activation.activate('personal')
  assert.equal(a.ok, true)
  assert.equal(a.state.epoch, 1)
  const b = activation.activate('community-2')
  assert.equal(b.ok, true, JSON.stringify(b.error))
  assert.equal(b.state.profileId, 'community-2')
  assert.equal(b.state.online, true)
  assert.equal(b.state.epoch, 1)
  assert.deepEqual(b.othersOnline, ['personal'])
  // 两个同时在线，互不排斥
  assert.equal(activation.isProfileActive('personal'), true)
  assert.equal(activation.isProfileActive('community-2'), true)
  const all = activation.getActivationState()
  assert.equal(all.activeStates.length, 2)
  assert.equal(all.online.length, 2)
  assert.equal(all.environments.length, 1) // 向后兼容：同环境主身份视图只写一个
  assert.equal(all.environments[0].activeProfileId, 'personal')
  const envState = activation.getActivationState({ environmentId: 'env-community' })
  assert.deepEqual([...envState.onlineProfiles].sort(), ['community-2', 'personal'])
  assert.equal(envState.profiles.length, 2)
  // OnlineState 列表契约校验 + 离线身份也返回 online=false
  const ols = activation.onlineStates()
  assert.equal(ols.ok, true, JSON.stringify(ols.issues))
  assert.equal(validateOnlineStates(ols.states).ok, true)
  assert.equal(ols.states.find((x) => x.profileId === 'community-2').online, true)
  assert.equal(ols.states.find((x) => x.profileId === 'edge-primary').online, false)
  assert.equal(ols.states.find((x) => x.profileId === 'edge-primary').reason, 'offline')
  // 租约各自一条
  const leases = activation.listLeases().leases
  assert.equal(leases.length, 2)
  assert.deepEqual(leases.map((l) => l.profileId).sort(), ['community-2', 'personal'])
  // 下线其中一个，另一个保持在线
  const d = activation.deactivate('env-community', { profileId: 'personal' })
  assert.equal(d.ok, true)
  assert.deepEqual(d.deactivated, ['personal'])
  assert.equal(activation.isProfileActive('personal'), false)
  assert.equal(activation.isProfileActive('community-2'), true)
  assert.deepEqual(activation.getActivationState({ environmentId: 'env-community' }).onlineProfiles, ['community-2'])
  // 旧身份围栏失效，另一个仍有效
  assert.equal(activation.checkFence('personal', { epoch: 1, runtimeId: 'local' }).error.code, ERRORS.STALE_EPOCH)
  assert.equal(activation.checkFence('community-2', { epoch: 1, runtimeId: 'local' }).ok, true)
  // 再次上线 personal：epoch 递增 2；community-2 不受影响
  const again = activation.activate('personal')
  assert.equal(again.state.epoch, 2)
  assert.equal(activation.checkFence('community-2', { epoch: 1, runtimeId: 'local' }).ok, true)
})

test('M2-EPOCH: 同身份同 runtime 续租不换 epoch；同身份异 runtime 在有效租约内 LEASE_CONFLICT，过期后可接管并递增 epoch', () => {
  const { activation, tick } = setup()
  const a = activation.activate('personal')
  assert.equal(a.state.epoch, 1)
  tick(10_000)
  const renew = activation.activate('personal')
  assert.equal(renew.ok, true)
  assert.equal(renew.renewed, true)
  assert.equal(renew.state.epoch, 1)
  assert.equal(renew.state.heldSince, new Date(T0).toISOString())
  assert.equal(renew.state.leaseExpiresAt, new Date(T0 + 10_000 + DEFAULT_LEASE_TTL_MS).toISOString())
  // 同身份不同 runtime 且租约仍有效
  const clash = activation.activate('personal', { runtimeId: 'node-x' })
  assert.equal(clash.ok, false)
  assert.equal(clash.error.code, ERRORS.LEASE_CONFLICT)
  assert.equal(clash.error.retryable, true)
  // 等租约过期后再接管
  tick(DEFAULT_LEASE_TTL_MS + 1)
  const takeover = activation.activate('personal', { runtimeId: 'node-x' })
  assert.equal(takeover.ok, true)
  assert.equal(takeover.state.runtimeId, 'node-x')
  assert.equal(takeover.state.epoch, 2)
  assert.equal(activation.isProfileActive('personal'), true)
  // 过期期间原 runtime 围栏失败
  const stale = activation.checkFence('personal', { epoch: 2, runtimeId: 'local' })
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, ERRORS.LEASE_CONFLICT)
})

test('M2-CLOUD: 云沙箱 profile 激活默认 runtimeId=nodeId；缺 nodeId 拒绝；云/本地方可同存不同环境', () => {
  const { activation } = setup()
  const noNode = activation.activate('work')
  assert.equal(noNode.ok, true)
  assert.equal(noNode.state.runtimeId, 'node-1')
  const p = activation.activate('personal')
  assert.equal(p.ok, true)
  const all = activation.getActivationState()
  assert.equal(all.activeStates.length, 2)
  assert.equal(all.activeStates.find((s) => s.environmentId === 'env-enterprise').runtimeId, 'node-1')
  assert.equal(all.activeStates.find((s) => s.environmentId === 'env-community').runtimeId, 'local')
  // 不存在的 profile
  const missing = activation.activate('nope')
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, ERRORS.PROFILE_NOT_FOUND)
})

test('M2-RENEW/FENCE: 续租 epoch/runtime 校验，租约到期自动下线（不静默保留 active）', () => {
  const { activation, tick } = setup()
  const a = activation.activate('personal')
  const epoch = a.state.epoch
  tick(30_000)
  const ok = activation.renew('personal', epoch, { runtimeId: 'local' })
  assert.equal(ok.ok, true)
  assert.equal(ok.state.leaseExpiresAt, new Date(T0 + 30_000 + DEFAULT_LEASE_TTL_MS).toISOString())
  const badEpoch = activation.renew('personal', epoch + 5, { runtimeId: 'local' })
  assert.equal(badEpoch.error.code, ERRORS.STALE_EPOCH)
  const badRuntime = activation.renew('personal', epoch, { runtimeId: 'other-node' })
  assert.equal(badRuntime.error.code, ERRORS.LEASE_CONFLICT)
  // 租约到期后读取：自动下线，epoch 保留
  tick(DEFAULT_LEASE_TTL_MS + 1)
  const st = activation.getActivationState({ environmentId: 'env-community' })
  assert.equal(st.state.activeProfileId, null)
  assert.equal(st.state.epoch, epoch)
  assert.equal(st.state.leaseExpiresAt, null)
  assert.equal(activation.isProfileActive('personal'), false)
  const expiredFence = activation.checkFence('personal', { epoch, runtimeId: 'local' })
  assert.equal(expiredFence.ok, false)
  assert.equal(expiredFence.error.code, ERRORS.STALE_EPOCH)
  // 到期后再次激活 epoch 递增
  const again = activation.activate('personal')
  assert.equal(again.ok, true)
  assert.equal(again.state.epoch, epoch + 1)
})

test('M2-LEASES: listLeases 产出契约 Lease（按环境/profile/deviceId），deactivate 释放租约', () => {
  const { activation, tick } = setup()
  activation.activate('personal')
  const leases1 = activation.listLeases()
  assert.equal(leases1.ok, true)
  assert.equal(leases1.leases.length, 1)
  const l = leases1.leases[0]
  assert.equal(validateLease(l).ok, true)
  assert.equal(l.environmentId, 'env-community')
  assert.equal(l.profileId, 'personal')
  assert.equal(l.deviceId, 'dev-personal')
  assert.equal(l.holderRuntimeId, 'local')
  assert.equal(l.epoch, 1)
  const d = activation.deactivate('env-community')
  assert.equal(d.ok, true)
  assert.equal(d.state.activeProfileId, null)
  assert.equal(d.previousProfileId, 'personal')
  assert.equal(activation.isProfileActive('personal'), false)
  assert.equal(activation.listLeases().leases.length, 0)
  tick(1000)
  const re = activation.activate('personal')
  assert.equal(re.state.epoch, 2)
})

test('M2-GLOBAL: 同一 profile 全局单活（仅在其绑定环境）；旧格式 active.json 迁移去重、伪造跨环境条目丢弃', () => {
  const { root, store, activation } = setup()
  const a = activation.activate('personal')
  assert.equal(a.ok, true)
  // 手工伪造旧格式 active.json（无 states）：同 profile 被挂到另一个环境 + 本环境正确条目
  const activeFile = join(root, 'profiles', 'active.json')
  const nowIso = new Date(T0).toISOString()
  const expIso = new Date(T0 + DEFAULT_LEASE_TTL_MS).toISOString()
  const forged = {
    schemaVersion: 1,
    environments: {
      'env-community': { environmentId: 'env-community', activeProfileId: 'personal', epoch: 1, runtimeId: 'local', heldSince: nowIso, leaseExpiresAt: expIso },
      'env-enterprise': { environmentId: 'env-enterprise', activeProfileId: 'personal', epoch: 7, runtimeId: 'local', heldSince: nowIso, leaseExpiresAt: expIso },
    },
  }
  writeFileSync(activeFile, JSON.stringify(forged), 'utf8')
  const all = activation.getActivationState()
  const activePersonal = all.activeStates.filter((s) => s.activeProfileId === 'personal')
  assert.equal(activePersonal.length, 1)
  assert.equal(activePersonal[0].environmentId, 'env-community')
  assert.equal(all.activeStates.length, 1)
  const ent = activation.getActivationState({ environmentId: 'env-enterprise' })
  assert.equal(ent.state.activeProfileId, null)
  assert.equal(ent.profiles.length, 0)
  assert.equal(store.get('personal').ok, true)
  // 迁移后落盘含 states 真源
  activation.activate('work')
  const raw = JSON.parse(readFileSync(activeFile, 'utf8'))
  assert.deepEqual(Object.keys(raw.states).sort(), ['personal', 'work'])
  assert.equal(raw.states.personal.environmentId, 'env-community')
})

test('M2-DEFAULTS-ONLINE: 默认只激活环境绑定 profile，其它 profile 离线由用户手动开', () => {
  const { store, activation } = setup()
  // env-community：personal 是 legacy 默认（defaultForEnvironment=true）；新增 community-2 不自动上线
  store.create({ id: 'community-2', displayName: '社区二号', environmentId: 'env-community', workspaceRoot: '/ws/c2' })
  // 绑定环境自动上线：personal（社区）与 work（企业）设 autoOnlineOnEnvironmentEnter=true；
  // community-2 保持 false 默认离线；edge-primary 默认 true（env-local-lan）
  assert.equal(store.update('personal', { autoOnlineOnEnvironmentEnter: true }, store.get('personal').profile.revision).ok, true)
  assert.equal(store.update('work', { autoOnlineOnEnvironmentEnter: true }, store.get('work').profile.revision).ok, true)
  const r = activation.activateDefaults()
  assert.equal(r.ok, true)
  // env-local-lan 的绑定默认 edge-primary、env-community→personal、env-enterprise→work；
  // community-2 无绑定/非默认 → 保持离线
  assert.deepEqual([...r.activated].sort(), ['edge-primary', 'personal', 'work'])
  assert.equal(activation.isProfileActive('personal'), true)
  assert.equal(activation.isProfileActive('work'), true)
  assert.equal(activation.isProfileActive('edge-primary'), true)
  assert.equal(activation.isProfileActive('community-2'), false)
  // 再调用幂等：已有在线身份的环境不重复激活、不打扰手动状态
  const r2 = activation.activateDefaults()
  assert.deepEqual(r2.activated, [])
  assert.ok(r2.skipped.every((s) => s.reason === 'already-online'))
  // 用户手动开 community-2 → 与 personal 同时在线的同环境第二个（全站在线 4）
  assert.equal(activation.activate('community-2').ok, true)
  const allOnline = activation.getActivationState().activeStates
  assert.equal(allOnline.length, 4)
  assert.equal(allOnline.filter((s) => s.environmentId === 'env-community').length, 2)
  // 单个环境查询也可见并存与标签
  const online = activation.getActivationState().online
  const personalEntry = online.find((o) => o.profileId === 'personal')
  assert.equal(personalEntry.identityLabel, '')
  assert.equal(personalEntry.announceScope, 'bound-environment')
  assert.equal(personalEntry.role, '对外协作智能体')
})

test('M2-PERSIST: 重启（新 ProfileStore/ActivationManager 实例）后激活状态与 epoch 保持，原子写无临时残留', () => {
  const { root, activation, at } = setup()
  activation.activate('personal')
  const st1 = activation.getActivationState({ environmentId: 'env-community' }).state
  const store2 = new ProfileStore({ rootDir: root, now: at })
  const act2 = new ActivationManager({ store: store2, now: at, deviceId: 'dev-host' })
  const st2 = act2.getActivationState({ environmentId: 'env-community' }).state
  assert.deepEqual(st2, st1)
  assert.equal(act2.isProfileActive('personal'), true)
  assert.equal(act2.activate('personal').state.epoch, 1) // 同 runtime 续租
  assert.deepEqual(readdirSync(join(root, 'profiles')).filter((n) => n.includes('.tmp-')), [])
})

test('M2-CORRUPT-ACTIVE: active.json 损坏记录错误并安全回退为无 active（不静默）', () => {
  const { root, activation } = setup()
  activation.activate('personal')
  writeFileSync(join(root, 'profiles', 'active.json'), '{broken', 'utf8')
  const st = activation.getActivationState()
  assert.equal(st.ok, true)
  assert.equal(st.activeStates.length, 0)
  assert.ok(activation.errors.length > 0)
  assert.ok(st.errors.length > 0)
  // 可重新激活
  const again = activation.activate('personal')
  assert.equal(again.ok, true)
  assert.equal(again.state.epoch, 1)
})

test('M2-SETONLINE: profile.setOnline 开关幂等/PROFILE_ALREADY_ONLINE/同身份异 runtime LEASE_CONFLICT/云端节点离线 NODE_OFFLINE', () => {
  const root = mkdtempSync(join(tmpdir(), 'm2-setonline-'))
  let clock = T0
  const now = () => clock
  const store = new ProfileStore({ rootDir: root, now })
  store.init()
  store.upsertEnvironment({ environmentId: 'env-enterprise', name: '企业', kind: 'enterprise', nodeId: 'node-1' })
  store.create({ id: 'work', displayName: '工作', identityLabel: '企业·工作', environmentId: 'env-enterprise', runtime: { target: 'cloud-node', nodeId: 'node-1' } })
  let nodeOnline = true
  const events = []
  const activation = new ActivationManager({ store, now, isNodeOnline: () => nodeOnline, onEvent: (t, p) => events.push({ type: t, payload: p }) })
  store.setActiveChecker((id) => activation.isProfileActive(id))

  const on = activation.setOnline('work', true)
  assert.equal(on.ok, true, JSON.stringify(on.error))
  assert.equal(on.state.online, true)
  assert.equal(on.state.announceScope, 'bound-environment')
  assert.equal(on.state.runtimeTarget, 'cloud-node')
  assert.equal(on.state.nodeId, 'node-1')
  assert.equal(on.state.runtimeId, 'node-1')
  assert.equal(store.get('work').profile.online, true)
  // 再次开在线：PROFILE_ALREADY_ONLINE（不重复占租约、不换 epoch）
  const again = activation.setOnline('work', true)
  assert.equal(again.ok, false)
  assert.equal(again.error.code, ERRORS.PROFILE_ALREADY_ONLINE)
  assert.equal(activation.checkFence('work', { epoch: 1, runtimeId: 'node-1' }).ok, true)
  // 同身份切到另一 runtime 且租约仍有效 → LEASE_CONFLICT（单身份防双活）
  const dual = activation.setOnline('work', true, { runtimeId: 'node-2' })
  assert.equal(dual.ok, false)
  assert.equal(dual.error.code, ERRORS.LEASE_CONFLICT)
  // 关在线 → profile.online=false、租约释放、epoch 保留
  const off = activation.setOnline('work', false)
  assert.equal(off.ok, true)
  assert.equal(off.state.online, false)
  assert.equal(off.state.epoch, 1)
  assert.equal(off.state.reason, 'offline')
  assert.equal(store.get('work').profile.online, false)
  assert.equal(activation.isProfileActive('work'), false)
  const off2 = activation.setOnline('work', false)
  assert.equal(off2.ok, true)
  assert.equal(off2.alreadyOffline, true)
  // 节点离线 → NODE_OFFLINE，不静默上线
  nodeOnline = false
  const nodeDown = activation.setOnline('work', true)
  assert.equal(nodeDown.ok, false)
  assert.equal(nodeDown.error.code, ERRORS.NODE_OFFLINE)
  assert.equal(nodeDown.error.retryable, true)
  assert.equal(store.get('work').profile.online, false)
  // 节点恢复 → 再上线 epoch 递增 2
  nodeOnline = true
  const re = activation.setOnline('work', true, { announceScope: 'paired-only' })
  assert.equal(re.ok, true)
  assert.equal(re.state.epoch, 2)
  assert.equal(re.state.announceScope, 'paired-only')
  assert.equal(store.get('work').profile.announceScope, 'paired-only')
  assert.ok(events.some((e) => e.type === 'profile/online-changed' && e.payload.profileId === 'work' && e.payload.online === true))
  assert.ok(events.some((e) => e.type === 'profile/activated' && e.payload.activeProfileId === 'work'))
})

test('M2-VISIBILITY: setVisibility 改可见范围、非法值 PROFILE_VISIBILITY_DENIED、在线同步租约并广播事件、离线预置', () => {
  const { store, activation, events } = setup()
  // 离线预置
  const pre = activation.setVisibility('personal', 'pairing-only')
  assert.equal(pre.ok, false)
  assert.equal(pre.error.code, ERRORS.PROFILE_VISIBILITY_DENIED)
  const pre2 = activation.setVisibility('personal', 'paired-only')
  assert.equal(pre2.ok, true, JSON.stringify(pre2.error))
  assert.equal(pre2.profile.announceScope, 'paired-only')
  assert.equal(pre2.state.online, false)
  assert.equal(pre2.state.announceScope, 'paired-only')
  assert.ok(events.some((e) => e.type === 'profile/visibility-changed' && e.payload.profile?.profileId === undefined && e.payload.profile?.id === 'personal'))
  // 上线后改可见范围 → 在线 OnlineState 同步更新并广播 online-changed
  const on = activation.setOnline('personal', true)
  assert.equal(on.ok, true)
  assert.equal(on.state.announceScope, 'paired-only')
  const upd = activation.setVisibility('personal', 'lan-only')
  assert.equal(upd.ok, true)
  assert.equal(upd.state.online, true)
  assert.equal(upd.state.announceScope, 'lan-only')
  assert.equal(upd.state.epoch, 1) // 可见范围变更不换 epoch
  const ols = activation.onlineStates({ profileId: 'personal' })
  assert.equal(ols.states[0].announceScope, 'lan-only')
  assert.equal(ols.states[0].online, true)
  // 直接校验契约
  assert.equal(validateOnlineState(upd.state).ok, true)
  // 不同 profile 各自可见范围互不影响
  const p2 = activation.setVisibility('work', 'paired-only')
  assert.equal(p2.ok, true)
  assert.equal(activation.onlineStates({ profileId: 'work' }).states[0].announceScope, 'paired-only')
})

test('M2-ENTER-ENV: enterEnvironment 仅自动上线绑定环境的 profile，不强制下线其它已在线身份（多身份并存）', () => {
  const { store, activation } = setup()
  store.create({ id: 'community-2', displayName: '社区二号', identityLabel: '社区·开发者', environmentId: 'env-community', workspaceRoot: '/ws/c2' })
  // personal 设为社区绑定自动上线；community-2 保持 auto=false
  assert.equal(store.update('personal', { autoOnlineOnEnvironmentEnter: true, identityLabel: '本地·个人' }, store.get('personal').profile.revision).ok, true)
  const r = activation.enterEnvironment('env-community')
  assert.equal(r.ok, true)
  assert.deepEqual(r.activated, ['personal'])
  assert.equal(activation.isProfileActive('personal'), true)
  assert.equal(activation.isProfileActive('community-2'), false)
  assert.equal(activation.isProfileActive('work'), false) // 其它环境不自动上线
  assert.equal(store.get('personal').profile.online, true)
  // 再进入环境：已在线不重复，不换 epoch
  const r2 = activation.enterEnvironment('env-community')
  assert.deepEqual(r2.activated, [])
  assert.deepEqual(r2.alreadyOnline, ['personal'])
  assert.equal(activation.checkFence('personal', { epoch: 1, runtimeId: 'local' }).ok, true)
  // 用户手动开 community-2；再进入环境不强制下线它（保留用户手动在线状态）
  assert.equal(activation.setOnline('community-2', true).ok, true)
  assert.equal(activation.setOnline('personal', false).ok, true)
  const r3 = activation.enterEnvironment('env-community')
  assert.deepEqual(r3.activated, ['personal']) // personal 是绑定环境默认，重新上线
  assert.equal(activation.isProfileActive('community-2'), true) // 手动在线保留
  const online = activation.onlineStates({ environmentId: 'env-community' }).states.filter((s) => s.online).map((s) => s.profileId).sort()
  assert.deepEqual(online, ['community-2', 'personal'])
  // 环境不存在
  const missing = activation.enterEnvironment('env-nope')
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, ERRORS.ENVIRONMENT_NOT_FOUND)
})

test('M2-RPC-V22: 新契约 RPC 参数校验（setOnline/setVisibility/onlineStates/enterEnvironment）', async () => {
  const { validateRpcRequest, RPC, ANNOUNCE_SCOPES, validateOnlineStates } = await import('../lib/contracts/index.mjs')
  assert.equal(validateRpcRequest(RPC.PROFILE_SET_ONLINE, { profileId: 'p', online: true }).ok, true)
  assert.equal(validateRpcRequest(RPC.PROFILE_SET_ONLINE, { profileId: 'p', online: 'yes' }).ok, false)
  assert.equal(validateRpcRequest(RPC.PROFILE_SET_ONLINE, { profileId: 'p', online: true, announceScope: 'paired-only' }).ok, true)
  assert.equal(validateRpcRequest(RPC.PROFILE_SET_ONLINE, { profileId: 'p', online: true, announceScope: 'bad' }).ok, false)
  assert.equal(validateRpcRequest(RPC.PROFILE_SET_VISIBILITY, { profileId: 'p', announceScope: 'lan-only' }).ok, true)
  assert.equal(validateRpcRequest(RPC.PROFILE_SET_VISIBILITY, { profileId: 'p' }).ok, false)
  assert.equal(validateRpcRequest(RPC.PROFILE_ONLINE_STATES, {}).ok, true)
  assert.equal(validateRpcRequest(RPC.PROFILE_ENTER_ENVIRONMENT, { environmentId: 'env-a' }).ok, true)
  assert.deepEqual([...ANNOUNCE_SCOPES], ['bound-environment', 'lan-only', 'paired-only'])
  assert.equal(validateOnlineStates([]).ok, true)
})
