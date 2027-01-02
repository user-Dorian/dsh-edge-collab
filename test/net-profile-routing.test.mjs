// 阶段 A 收尾：网络层身份贯穿（runtime-coexistence §5「M3 与现有网络集成」）。
// 覆盖：默认 profile 能力基线、入站 profile 门禁、announce 署名/门禁、
// 配对待确认合并与 IdentityPairingStore 决议（approve→联系人+信任）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyDefaultCapabilityBaseline, inboundProfileGate, onlineAnnounceName, mergePairingPending,
  DEFAULT_PROFILE_BASELINE_SOURCES,
} from '../lib/net-profile-routing.mjs'
import { IdentityPairingStore } from '../lib/modules/m2-identity-scope.mjs'
import { validateProfile } from '../lib/contracts/index.mjs'
import { legacyDefaults } from '../lib/modules/m2-profile-defaults.mjs'

const tmpRoot = () => mkdtempSync(join(tmpdir(), 'a2a-npr-'))

test('NPR-BASELINE: 默认 profile 空 capabilities → 0.2.25 等价集 patch；已有分配 → null', () => {
  const root = tmpRoot()
  try {
    const { profile } = legacyDefaults({ rootDir: root, dataDir: root, now: () => Date.now() })
    assert.equal(profile.id, 'edge-primary')
    assert.deepEqual(profile.capabilities, [])
    const patch = applyDefaultCapabilityBaseline(profile)
    assert.ok(patch, 'empty capabilities should produce a patch')
    assert.equal(patch.capabilities.length, DEFAULT_PROFILE_BASELINE_SOURCES.length)
    assert.deepEqual(patch.capabilities.map((c) => c.sourceId), [...DEFAULT_PROFILE_BASELINE_SOURCES])
    assert.ok(patch.capabilities.every((c) => c.enabled === true))
    // patch 仍满足冻结契约（profile 形状）
    const merged = { ...profile, ...patch }
    assert.equal(validateProfile(merged).ok, true)
    // 已有任一分配 → 不动
    assert.equal(applyDefaultCapabilityBaseline({ ...profile, capabilities: [{ sourceId: 'x', enabled: true }] }), null)
    // 非默认 profile → 不动
    assert.equal(applyDefaultCapabilityBaseline({ ...profile, id: 'other' }), null)
  } finally { try { rmSync(root, { recursive: true, force: true }) } catch { /* cleanup */ } }
})

test('NPR-INBOUND-GATE: 非严格恒放行；严格按 serving/revoked/default 判定', () => {
  const env = (pid) => ({ fromDeviceId: 'dev-abc123', metadata: { profileId: pid } })
  // 非严格：任意输入放行
  assert.equal(inboundProfileGate(env('p2'), { strict: false }).allow, true)
  assert.equal(inboundProfileGate({}, { strict: false }).allow, true)
  // 严格：缺 profileId → 归默认放行（旧对端兼容）
  const g0 = inboundProfileGate({ fromDeviceId: 'dev-abc123' }, { strict: true, isServing: () => false })
  assert.equal(g0.allow, true)
  assert.equal(g0.profileId, 'edge-primary')
  // 严格：default 恒放行
  assert.equal(inboundProfileGate(env('edge-primary'), { strict: true, isServing: () => false }).allow, true)
  // 严格：未在服务 → drop(profile-offline)
  const g1 = inboundProfileGate(env('p2'), { strict: true, isServing: () => false })
  assert.equal(g1.allow, false)
  assert.equal(g1.reason, 'profile-offline')
  // 严格：在服务 → 放行
  assert.equal(inboundProfileGate(env('p2'), { strict: true, isServing: () => true }).allow, true)
  // 严格：撤销信任 → drop(revoked)（优先级高于 serving）
  const g2 = inboundProfileGate(env('p2'), {
    strict: true, isServing: () => true,
    trustOf: (pid, did) => (pid === 'p2' && did === 'dev-abc123' ? 'revoked' : null),
  })
  assert.equal(g2.allow, false)
  assert.equal(g2.reason, 'revoked')
})

test('NPR-ANNOUNCE: 在线主身份署名优先，无在线 → null；配对合并形状统一', () => {
  const profiles = [
    { id: 'edge-primary', displayName: 'Atlas' },
    { id: 'work', displayName: '企业·工作' },
  ]
  assert.equal(onlineAnnounceName(profiles, { states: [{ profileId: 'work', online: true }] }), '企业·工作', 'primary offline → 首个在线')
  assert.equal(onlineAnnounceName(profiles, { states: [{ profileId: 'edge-primary', online: true }, { profileId: 'work', online: true }] }), 'Atlas', 'primary 在线优先')
  assert.equal(onlineAnnounceName(profiles, { states: [] }), null)
  // 合并：identity 优先，legacy 补位
  const merged = mergePairingPending(
    [{ requestId: 'r1', source: 'approval-card', profileId: 'edge-primary' }],
    [{ requestId: 'r2', profileId: 'work', deviceId: 'dev-1', displayName: 'B', createdAt: 't', environmentId: 'e', targetIdentity: { x: 1 } }],
  )
  assert.equal(merged.length, 2)
  assert.equal(merged.find((r) => r.requestId === 'r2').source, 'identity-store')
  assert.equal(merged.find((r) => r.requestId === 'r1').source, 'approval-card')
})

test('NPR-PAIRING-STORE: 请求→确认→独立联系人/信任；同名身份不串', () => {
  const root = tmpRoot()
  try {
    const ip = new IdentityPairingStore({ rootDir: root })
    const mk = (pid) => ip.requestPairing({
      profileId: pid, environmentId: 'env-1', deviceId: 'dev-999',
      displayName: '对外智能体-B', targetIdentity: { label: pid },
    })
    const r1 = mk('edge-primary')
    assert.equal(r1.ok, true)
    assert.equal(r1.status, 'pending')
    assert.equal(r1.requiresConfirmation, true)
    const r2 = mk('work')
    assert.equal(r2.ok, true)
    // 待确认按 profile 隔离
    assert.equal(ip.listPending('edge-primary').requests.length, 1)
    assert.equal(ip.listPending('work').requests.length, 1)
    // 决议 approve → 该 profile 信任 + 联系人；另一身份仍 pending
    const d = ip.decide({ profileId: 'edge-primary', requestId: r1.request.requestId, decision: 'approve', environmentId: 'env-1' })
    assert.equal(d.ok, true)
    assert.equal(d.status, 'approved')
    assert.equal(ip.trustOf('edge-primary', 'dev-999'), 'authorized')
    // 联系人由 RPC 层在 approve 后显式 setContact（store 本身不自动建）
    ip.setContact('edge-primary', 'dev-999', { displayName: '对外智能体-B', pairedAt: 't' })
    assert.equal(ip.listContacts('edge-primary').contacts['dev-999']?.profileId, 'edge-primary')
    // 未决议身份无联系人
    assert.equal(ip.listContacts('work').contacts['dev-999'] ?? null, null)
    assert.equal(ip.trustOf('work', 'dev-999'), null)
    assert.equal(ip.listPending('work').requests.length, 1)
    // 重复决议拒绝
    assert.equal(ip.decide({ profileId: 'edge-primary', requestId: r1.request.requestId, decision: 'approve' }).ok, false)
    // 撤销 → revoked，广播/直连判定跟随
    assert.equal(ip.revokeTrust('edge-primary', 'dev-999').ok, true)
    assert.equal(ip.trustOf('edge-primary', 'dev-999'), 'revoked')
    // 环境不匹配的决议被拒
    const r3 = mk('work')
    assert.equal(ip.decide({ profileId: 'work', requestId: r3.request.requestId, decision: 'approve', environmentId: 'env-other' }).ok, false)
  } finally { try { rmSync(root, { recursive: true, force: true }) } catch { /* cleanup */ } }
})
