// M2 阶段 A 收口测试：配置/实况分离、多 profile 存储隔离、公告与配对按身份、停服原因
// 依据 specs/004-edge-agent-next-gen/design/runtime-coexistence.md §2/§5 与 architecture.md §12/§16(M2)。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ProfileStore } from '../lib/modules/m2-agent-profile.mjs'
import { ActivationManager } from '../lib/modules/m2-activation.mjs'
import { LiveStateStore } from '../lib/modules/m2-live-state.mjs'
import {
  announceDecisionFor, buildAnnouncePlan, directAccessDecision, IdentityPairingStore,
} from '../lib/modules/m2-identity-scope.mjs'

function setup(nowMs = Date.parse('2027-01-02T02:00:00.000Z')) {
  const root = mkdtempSync(join(tmpdir(), 'm2-iso-'))
  let now = nowMs
  const nowFn = () => now
  const events = []
  const store = new ProfileStore({ rootDir: root, now: nowFn, onEvent: (t, p) => events.push({ type: t, payload: p }) })
  store.init()
  store.create({ id: 'work', displayName: '同名助理', identityLabel: '企业·工作', environmentId: 'env-local-lan' })
  store.create({ id: 'personal', displayName: '同名助理', identityLabel: '本地·个人', environmentId: 'env-local-lan' })
  const activation = new ActivationManager({ store, now: nowFn, onEvent: (t, p) => events.push({ type: t, payload: p }) })
  const pairing = new IdentityPairingStore({ rootDir: root, now: nowFn, onEvent: (t, p) => events.push({ type: t, payload: p }) })
  return { root, store, activation, pairing, events, tick: (ms) => { now += ms } }
}

test('M2-SPLIT: 持久配置（profile 配置/online 意图）与在线实况（观测/租约）分离存储', () => {
  const { root, store, activation } = setup()
  const on = activation.setOnline('work', true)
  assert.equal(on.ok, true)
  // 持久配置：online 意图 + revision，不含租约/观测实况
  const profRaw = JSON.parse(readFileSync(join(root, 'profiles', 'work.json'), 'utf8'))
  assert.equal(profRaw.online, true)
  assert.ok(Number.isInteger(profRaw.revision))
  assert.equal(profRaw.lease, undefined)
  assert.equal(profRaw.observed, undefined)
  // 在线实况：独立 per-profile 文件，含 observed + lease
  const liveFile = join(root, 'profile-data', 'work', 'live', 'state.json')
  assert.ok(existsSync(liveFile))
  const live = JSON.parse(readFileSync(liveFile, 'utf8'))
  assert.equal(live.profileId, 'work')
  assert.equal(live.observed.status, 'online')
  assert.equal(live.lease.holderRuntimeId, 'local')
  assert.ok(Number.isInteger(live.lease.epoch) && live.lease.epoch >= 1)
  // LiveStateStore 独立读写 API
  const ls = new LiveStateStore({ rootDir: root })
  assert.equal(ls.get('work').state.observed.status, 'online')
  // 下线：意图 false、live 释放租约、原因 offline
  const off = activation.setOnline('work', false)
  assert.equal(off.ok, true)
  assert.equal(store.get('work').profile.online, false)
  const live2 = JSON.parse(readFileSync(liveFile, 'utf8'))
  assert.equal(live2.lease, null)
  assert.equal(live2.observed.status, 'offline')
  assert.equal(live2.observed.reason, 'offline')
})

test('M2-STORAGE: 多 profile 独立数据目录/凭证引用/联系人/账本，默认 profile 旧数据归类兼容', () => {
  const { root, store } = setup()
  const w = store.storagePathsFor('work')
  const p = store.storagePathsFor('personal')
  const d = store.storagePathsFor('edge-primary')
  assert.notEqual(w.root, p.root)
  assert.notEqual(w.contactsFile, p.contactsFile)
  assert.notEqual(w.ledgerDir, p.ledgerDir)
  assert.notEqual(w.identityFile, p.identityFile)
  assert.equal(w.profileId, 'work')
  for (const dir of [w.workspaceDir, w.ledgerDir, w.inboxDir, w.sentDir, w.outboxDir, w.credentialsDir]) assert.ok(existsSync(dir))
  // 非默认 profile 凭证引用独立
  assert.match(store.get('work').profile.identity.keyRef, /profile-data[\\/]work[\\/]credentials/)
  assert.match(store.get('personal').profile.identity.keyRef, /profile-data[\\/]personal[\\/]credentials/)
  assert.notEqual(store.get('work').profile.identity.keyRef, store.get('personal').profile.identity.keyRef)
  // 默认 profile 兼容旧单身份路径 + 归属标记
  assert.equal(d.legacyCompat, true)
  assert.equal(d.contactsFile, join(root, 'a2a-contacts.json'))
  assert.equal(d.stateFile, join(root, 'a2a-state.json'))
  const marker = join(root, 'profile-data', 'edge-primary', 'legacy-ownership.json')
  assert.ok(existsSync(marker))
  assert.equal(JSON.parse(readFileSync(marker, 'utf8')).profileId, 'edge-primary')
})

test('M2-CONTACTS: 同名不同 profile 联系人簿独立文件，互不串', () => {
  const { pairing } = setup()
  pairing.setContact('work', 'dev-peer-1', { displayName: '同名助理', remark: '工作对端', trust: 'authorized' })
  pairing.setContact('personal', 'dev-peer-1', { displayName: '同名助理', remark: '个人对端' })
  const w = pairing.listContacts('work').contacts['dev-peer-1']
  const p = pairing.listContacts('personal').contacts['dev-peer-1']
  assert.equal(w.remark, '工作对端')
  assert.equal(p.remark, '个人对端')
  assert.equal(p.trust, undefined)
  assert.notEqual(pairing.contactsFileFor('work'), pairing.contactsFileFor('personal'))
  // 默认 profile 联系人文件独立于其它 profile（位于 profile-data/<id>/contacts.json）
  const d = pairing.listContacts('edge-primary')
  assert.deepEqual(d.contacts, {})
})

test('M2-ANNOUNCE: announceScope 按环境/身份计算公告包；同名身份各自独立包', () => {
  const profWork = {
    id: 'work', displayName: '同名助理', identityLabel: '企业·工作', environmentId: 'env-a',
    online: true, announceScope: 'bound-environment', identity: { deviceId: 'dev-work', keyRef: 'k-work' },
  }
  const profPersonal = {
    id: 'personal', displayName: '同名助理', identityLabel: '本地·个人', environmentId: 'env-a',
    online: true, announceScope: 'bound-environment', identity: { deviceId: 'dev-personal', keyRef: 'k-personal' },
  }
  const profPaired = {
    id: 'secret', displayName: '仅直连', identityLabel: '私密', environmentId: 'env-a',
    online: true, announceScope: 'paired-only', identity: { deviceId: 'dev-secret', keyRef: 'k-secret' },
  }
  const profOffline = { ...profWork, id: 'off', displayName: '离线', online: false, identity: { deviceId: 'dev-off', keyRef: 'k-off' } }
  const live = {
    work: { profileId: 'work', observed: { status: 'online', reason: null } },
    personal: { profileId: 'personal', observed: { status: 'online', reason: null } },
    secret: { profileId: 'secret', observed: { status: 'online', reason: null } },
    off: { profileId: 'off', observed: { status: 'offline', reason: 'offline' } },
  }
  const plan = buildAnnouncePlan([profWork, profPersonal, profPaired, profOffline], live, { environmentId: 'env-a' })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.packets.map((x) => x.profileId).sort(), ['personal', 'work'])
  const workPkt = plan.packets.find((x) => x.profileId === 'work')
  const personalPkt = plan.packets.find((x) => x.profileId === 'personal')
  assert.equal(workPkt.displayName, personalPkt.displayName)
  assert.notEqual(workPkt.profileId, personalPkt.profileId)
  assert.notEqual(workPkt.deviceId, personalPkt.deviceId)
  assert.equal(workPkt.identityLabel, '企业·工作')
  // 环境不匹配 → 不广播，原因 environment-mismatch
  const otherEnv = buildAnnouncePlan([profWork], live, { environmentId: 'env-b' })
  assert.equal(otherEnv.packets.length, 0)
  assert.equal(otherEnv.decisions[0].reason, 'environment-mismatch')
  // paired-only 不广播但已信任对端可直连
  const d = announceDecisionFor(profPaired, live.secret, { environmentId: 'env-a' })
  assert.equal(d.announced, false)
  assert.equal(d.directOnly, true)
  assert.equal(d.reason, 'paired-only')
  const directOk = directAccessDecision(profPaired, live.secret, { peerDeviceId: 'peer-1', trustOf: () => 'authorized' })
  assert.equal(directOk.allowed, true)
  const directNo = directAccessDecision(profPaired, live.secret, { peerDeviceId: 'peer-2', trustOf: () => null })
  assert.equal(directNo.allowed, false)
  // lan-only 限定网络
  const lan = { ...profWork, id: 'lan', announceScope: 'lan-only', allowedNetworkIds: ['lan-1'] }
  assert.equal(announceDecisionFor(lan, { observed: { status: 'online' } }, { networkId: 'lan-1' }).announced, true)
  assert.equal(announceDecisionFor(lan, { observed: { status: 'online' } }, { networkId: 'lan-2' }).reason, 'network-not-allowed')
})

test('M2-PAIRING: 配对请求绑定 profileId/环境/目标身份；强制用户确认；同名身份互不串', () => {
  const { pairing } = setup()
  const target = { profileId: 'work', environmentId: 'env-local-lan', identityLabel: '企业·工作', displayName: '同名助理' }
  const reqW = pairing.requestPairing({ profileId: 'work', environmentId: 'env-local-lan', deviceId: 'dev-peer-x', displayName: '陌生人', targetIdentity: target })
  assert.equal(reqW.ok, true)
  assert.equal(reqW.status, 'pending')
  assert.equal(reqW.requiresConfirmation, true)
  assert.equal(reqW.request.requestId.startsWith('pair-work-'), true)
  assert.equal(reqW.error.code, 'PAIRING_PENDING_CONFIRMATION')
  assert.equal(pairing.trustOf('work', 'dev-peer-x'), null)
  // personal 身份看不到 work 的待确认请求；同名身份不串
  assert.equal(pairing.listPending('personal').requests.length, 0)
  assert.equal(pairing.listPending('work').requests.length, 1)
  const wrongProfile = pairing.decide({ profileId: 'personal', requestId: reqW.request.requestId, decision: 'approve' })
  assert.equal(wrongProfile.ok, false)
  // 环境不匹配拒绝处理
  const wrongEnv = pairing.decide({ profileId: 'work', requestId: reqW.request.requestId, decision: 'approve', environmentId: 'env-other' })
  assert.equal(wrongEnv.ok, false)
  assert.equal(wrongEnv.error.code, 'PROFILE_VISIBILITY_DENIED')
  // 用户确认后才建立信任，且只绑定 work
  const ok = pairing.decide({ profileId: 'work', requestId: reqW.request.requestId, decision: 'approve', environmentId: 'env-local-lan' })
  assert.equal(ok.ok, true)
  assert.equal(ok.status, 'approved')
  assert.equal(pairing.trustOf('work', 'dev-peer-x'), 'authorized')
  assert.equal(pairing.trustOf('personal', 'dev-peer-x'), null)
  // 已信任对端再次请求 → 直接 approved，无需确认
  const again = pairing.requestPairing({ profileId: 'work', environmentId: 'env-local-lan', deviceId: 'dev-peer-x', targetIdentity: target })
  assert.equal(again.status, 'approved')
  assert.equal(again.existingTrust, true)
  // personal 同样请求：仍是 pending，不受 work 信任影响（同名身份联系人独立）
  const reqP = pairing.requestPairing({ profileId: 'personal', environmentId: 'env-local-lan', deviceId: 'dev-peer-x', displayName: '陌生人', targetIdentity: { ...target, profileId: 'personal' } })
  assert.equal(reqP.status, 'pending')
  // 拒绝 → revoked
  const rej = pairing.decide({ profileId: 'personal', requestId: reqP.request.requestId, decision: 'reject' })
  assert.equal(rej.status, 'rejected')
  assert.equal(pairing.trustOf('personal', 'dev-peer-x'), 'revoked')
  assert.equal(pairing.trustOf('work', 'dev-peer-x'), 'authorized')
  // 撤销信任仅影响指定 identity
  const rev = pairing.revokeTrust('work', 'dev-peer-x')
  assert.equal(rev.ok, true)
  assert.equal(pairing.trustOf('work', 'dev-peer-x'), 'revoked')
})

test('M2-STOP-REASON: 下线/撤销/环境不匹配/租约过期给出停止对外服务原因状态', () => {
  const { store, activation, pairing, tick } = setup()
  // 正常在线 → serving
  assert.equal(activation.setOnline('work', true).ok, true)
  let st = activation.serviceStatus('work')
  assert.equal(st.serving, true)
  assert.equal(st.reason, null)
  // 下线意图 → 原因 offline
  activation.setOnline('work', false)
  st = activation.serviceStatus('work')
  assert.equal(st.serving, false)
  assert.equal(st.reason, 'offline')
  assert.equal(st.onlineIntent, false)
  // 环境不匹配：setOnline 拒绝并记实况
  const mismatch = activation.setOnline('work', true, { environmentId: 'env-other' })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.error.code, 'PROFILE_OFFLINE')
  assert.equal(mismatch.error.details.reason, 'environment-mismatch')
  assert.equal(activation.serviceStatus('work', { environmentId: 'env-other' }).reason, 'environment-mismatch')
  const liveMismatch = new LiveStateStore({ rootDir: store.rootDir }).get('work').state
  assert.equal(liveMismatch.observed.reason, 'environment-mismatch')
  // 撤销：信任校验器 revoked → 开启在线被拒，停服原因 revoked
  activation.setTrustChecker(pairing.trustCheckerFor('work'))
  pairing.requestPairing({ profileId: 'work', environmentId: 'env-local-lan', deviceId: 'dev-evil', targetIdentity: { profileId: 'work' } })
  const pending = pairing.listPending('work').requests[0]
  pairing.decide({ profileId: 'work', requestId: pending.requestId, decision: 'reject' })
  assert.equal(pairing.trustOf('work', 'dev-evil'), 'revoked')
  const revokedOn = activation.setOnline('work', true)
  assert.equal(revokedOn.ok, false)
  assert.equal(revokedOn.error.code, 'PERMISSION_DENIED')
  assert.equal(revokedOn.error.details.reason, 'revoked')
  st = activation.serviceStatus('work')
  assert.equal(st.serving, false)
  assert.equal(st.reason, 'revoked')
  // 直连/公告也被撤销阻断
  const direct = directAccessDecision({ id: 'work', displayName: '同名助理', environmentId: 'env-local-lan', online: true, announceScope: 'bound-environment', identity: { deviceId: 'd1' } }, { observed: { status: 'online', reason: 'revoked' } }, { peerDeviceId: 'dev-evil', trustOf: () => 'revoked' })
  assert.equal(direct.announced, false)
  assert.equal(direct.allowed, false)
  // 解除 revoke（新 profile trust 清理）后上线 → 租约过期给出 lease-expired
  activation.setTrustChecker(null)
  assert.equal(activation.setOnline('work', true).ok, true)
  tick(91_000)
  st = activation.serviceStatus('work')
  assert.equal(st.serving, false)
  assert.equal(st.reason, 'lease-expired')
  assert.equal(st.blocker.reason, 'lease-expired')
  // stopServing 显式停止并记录原因
  activation.setTrustChecker(null)
  activation.setOnline('work', true)
  const stopped = activation.stopServing('work', 'revoked')
  assert.equal(stopped.ok, true)
  assert.equal(stopped.state.online, false)
  assert.equal(stopped.state.reason, 'revoked')
  assert.equal(store.get('work').profile.online, false)
  assert.equal(activation.serviceStatus('work').reason, 'revoked')
})
