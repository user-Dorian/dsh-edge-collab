// M3 阶段 A 收口：会话→Profile 绑定、子会话继承、按 Profile 策略装配与围栏、
// 缺绑定/过期 revision/下线拒绝、M0 新 RPC（profile.observations / session.binding）。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register } from 'node:module'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)
register('./zod-hooks.mjs', import.meta.url)

const { ProfileStore, DEFAULT_PROFILE_ID } = await import('../lib/modules/m2-agent-profile.mjs')
const { ActivationManager } = await import('../lib/modules/m2-activation.mjs')
const { createCapabilityRegistry } = await import('../lib/modules/m1-capability-registry.mjs')
const { createRuntimeAssembler } = await import('../lib/modules/m3-runtime-local.mjs')
const { SessionBindingStore, parentSessionOfHeader, policyDigestOf } = await import('../lib/modules/m3-session-binding.mjs')
const { ERRORS } = await import('../lib/contracts/index.mjs')
const { legacyDefaults } = await import('../lib/modules/m2-profile-defaults.mjs')
const { A2AEdgeCollabPlugin, A2AContactsService } = await import('../lib/index.js')

let ORIG_USERPROFILE = null
const HOMES = []
beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE; delete process.env.A2A_PROFILE_RUNTIME })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  delete process.env.A2A_PROFILE_RUNTIME
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome(prefix = 'a2a-m3-bind-') {
  const home = mkdtempSync(join(tmpdir(), prefix))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  return home
}

function makeCore(home) {
  const rootDir = join(home, '.dsh', 'a2a-data')
  const ws = join(home, '.dsh', 'a2a-workspace')
  const legacyOpts = { dshRoot: join(home, '.dsh'), dataDir: join(home, '.dsh'), workspaceRoot: ws, displayName: '对外智能体-A', deviceId: 'dev-aaaaaaaaaaaaaaaaaaaaaaaa' }
  const store = new ProfileStore({ rootDir, legacy: legacyOpts })
  store.init()
  const registry = createCapabilityRegistry({ platform: process.platform, hostVersion: null, plugins: [], skills: [] })
  registry.scan()
  const activation = new ActivationManager({ store, deviceId: legacyOpts.deviceId, isNodeOnline: () => false })
  const assembler = createRuntimeAssembler({ legacyOpts, hostGen: 'modern' })
  const bindings = new SessionBindingStore({ rootDir, store, activation, registry, assembler })
  return { home, rootDir, ws, store, registry, activation, assembler, bindings }
}

function addWorkProfile(core, patch = {}) {
  const def = core.store.get(DEFAULT_PROFILE_ID).profile
  const draft = {
    ...def,
    id: 'edge-work',
    displayName: '工作助理',
    identityLabel: '企业·工作',
    online: false,
    autoOnlineOnEnvironmentEnter: false,
    toolPolicy: { ...(def.toolPolicy ?? {}), allowTools: ['read', 'a2a_send'] },
    ...patch,
  }
  delete draft.revision
  const r = core.store.create(draft)
  assert.equal(r.ok, true, 'create work profile: ' + JSON.stringify(r.error ?? r.issues ?? null))
  return r.profile
}

test('M3-BIND-R1: 绑定/解析统一结果 + 两 Profile 各自策略/摘要隔离', () => {
  const core = makeCore(makeHome())
  const work = addWorkProfile(core)
  assert.equal(core.activation.setOnline(DEFAULT_PROFILE_ID, true).ok, true)
  assert.equal(core.activation.setOnline(work.id, true).ok, true)

  const b1 = core.bindings.bind('sess-a', { profileId: DEFAULT_PROFILE_ID })
  const b2 = core.bindings.bind('sess-b', { profileId: 'edge-work' })
  assert.equal(b1.ok, true); assert.equal(b2.ok, true)
  assert.equal(b1.binding.profileId, 'edge-primary'); assert.equal(b2.binding.profileId, 'edge-work')
  assert.equal(b1.binding.child, false); assert.equal(b1.binding.parentSessionId, null)
  assert.ok(b1.binding.policyDigest && b2.binding.policyDigest)

  const r1 = core.bindings.resolve('sess-a', null, { strict: true, owned: () => true })
  const r2 = core.bindings.resolve('sess-b', null, { strict: true, owned: () => true })
  assert.equal(r1.ok, true); assert.equal(r2.ok, true)
  assert.ok(r1.policy.allowTools.includes('write'))
  assert.deepEqual(r2.policy.allowTools.slice().sort(), ['a2a_send', 'read'])
  assert.notEqual(r1.policyDigest, r2.policyDigest)
  assert.equal(r1.binding.profileRevision, core.store.get(DEFAULT_PROFILE_ID).profile.revision)
  assert.equal(policyDigestOf(r2.profile, r2.policy), r2.policyDigest)
})

test('M3-BIND-R2: 子会话继承父绑定 + 父链回溯', () => {
  const core = makeCore(makeHome())
  const work = addWorkProfile(core)
  core.activation.setOnline(work.id, true)
  core.bindings.bind('parent-1', { profileId: 'edge-work' })
  const headers = { 'parent-1': { sessionId: 'parent-1' }, 'child-1': { parentSession: 'parent-1' }, 'grand-1': { parentSessionId: 'child-1' } }
  const opts = { strict: true, owned: () => true, getHeader: (id) => headers[id] ?? null }
  const c1 = core.bindings.resolve('child-1', headers['child-1'], opts)
  assert.equal(c1.ok, true)
  assert.equal(c1.binding.profileId, 'edge-work')
  assert.equal(c1.binding.child, true)
  assert.equal(c1.binding.parentSessionId, 'parent-1')
  const g1 = core.bindings.resolve('grand-1', headers['grand-1'], opts)
  assert.equal(g1.ok, true)
  assert.equal(g1.binding.profileId, 'edge-work')
  assert.equal(parentSessionOfHeader({ parentSessionId: 'x' }), 'x')
  assert.equal(parentSessionOfHeader({}), null)
})

test('M3-BIND-R3: 缺绑定（严格）/ 过期 revision / 下线 拒绝，refresh 后恢复', () => {
  const core = makeCore(makeHome())
  const work = addWorkProfile(core)
  core.activation.setOnline(work.id, true)
  core.bindings.bind('sess-w', { profileId: 'edge-work' })

  // 严格模式未绑定的 owned 会话 → SESSION_NOT_BOUND
  const missing = core.bindings.resolve('sess-unbound', null, { strict: true, owned: () => true })
  assert.equal(missing.ok, false); assert.equal(missing.code, ERRORS.SESSION_NOT_BOUND)
  const nonOwned = core.bindings.resolve('sess-x', null, { strict: true, owned: () => false })
  assert.equal(nonOwned.code, ERRORS.SESSION_NOT_BOUND)
  // 非严格兼容：owned 旧会话自动绑默认 profile 并跟随当前 revision
  const compat = core.bindings.resolve('sess-legacy', null, { strict: false, owned: () => true })
  assert.equal(compat.ok, true); assert.equal(compat.binding.profileId, DEFAULT_PROFILE_ID)

  // 策略收紧 → revision 变更 → 旧绑定严格拒绝 stale_binding
  const cur = core.store.get('edge-work').profile
  const upd = core.store.update('edge-work', { toolPolicy: { ...cur.toolPolicy, allowTools: ['a2a_send'] } }, cur.revision)
  assert.equal(upd.ok, true)
  const stale = core.bindings.resolve('sess-w', null, { strict: true, owned: () => true })
  assert.equal(stale.ok, false); assert.equal(stale.code, ERRORS.POLICY_UNAVAILABLE)
  assert.equal(stale.error?.details?.reason, 'stale_binding')
  const ref = core.bindings.refresh('sess-w')
  assert.equal(ref.ok, true)
  const after = core.bindings.resolve('sess-w', null, { strict: true, owned: () => true })
  assert.equal(after.ok, true)
  assert.deepEqual(after.policy.allowTools.slice().sort(), ['a2a_send'])

  // 下线 → 严格拒绝 PROFILE_OFFLINE
  core.activation.setOnline('edge-work', false)
  const off = core.bindings.resolve('sess-w', null, { strict: true, owned: () => true })
  assert.equal(off.ok, false); assert.equal(off.code, ERRORS.PROFILE_OFFLINE)
  assert.equal(off.service.reason !== null, true)

  // 撤权 → 停服拒绝
  core.activation.setOnline('edge-work', true)
  core.bindings.refresh('sess-w')
  const p2 = core.store.get('edge-work').profile
  core.store.update('edge-work', { identity: { ...(p2.identity ?? {}), trust: 'revoked' } }, p2.revision)
  const revoked = core.bindings.resolve('sess-w', null, { strict: true, owned: () => true })
  assert.equal(revoked.ok, false)
})

test('M3-BIND-R4: Profile 删除/云目标 → POLICY_UNAVAILABLE；绑定持久化跨实例恢复', () => {
  const core = makeCore(makeHome())
  const work = addWorkProfile(core)
  core.activation.setOnline(work.id, true)
  core.bindings.bind('sess-w', { profileId: 'edge-work' })
  core.bindings.bind('sess-persist', { profileId: 'edge-work' })
  const reloaded = new SessionBindingStore({ rootDir: core.rootDir, store: core.store, activation: core.activation, registry: core.registry, assembler: core.assembler })
  assert.equal(reloaded.get('sess-persist')?.profileId, 'edge-work')

  // 切云目标（阶段 B 未实现）→ POLICY_UNAVAILABLE
  const cur = core.store.get('edge-work').profile
  core.store.update('edge-work', { runtime: { target: 'cloud-node', nodeId: 'node-1' } }, cur.revision)
  const cloud = reloaded.resolve('sess-persist', null, { strict: true, owned: () => true })
  assert.equal(cloud.ok, false); assert.equal(cloud.code, ERRORS.POLICY_UNAVAILABLE)

  // 删除 profile 后拒绝
  const cur2 = core.store.get('edge-work').profile
  core.activation.setOnline('edge-work', false)
  const rm = core.store.remove('edge-work', { confirm: true })
  assert.equal(rm.ok, true, 'remove work profile: ' + JSON.stringify(rm.error ?? rm.issues ?? null))
  const gone = reloaded.resolve('sess-persist', null, { strict: true, owned: () => true })
  assert.equal(gone.ok, false); assert.equal(gone.code, ERRORS.POLICY_UNAVAILABLE)
})

function makePlugin(home) {
  const ctx = { get: () => undefined, inject: () => { }, on: () => () => { } }
  const plugin = new A2AEdgeCollabPlugin(ctx, { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', logLevel: 'debug' })
  plugin.edgeSessionId = 'sess-edge'
  plugin.sessionController = { inspect: async () => ({ events: [] }) }
  const svc = new A2AContactsService({ inject: () => { } }, plugin.cfg, plugin)
  return { plugin, svc }
}
const execOf = (name, args = {}, sid = 'sess-edge', header = null) => ({
  name, arguments: args, agent: { session: { id: sid, ...(header ? { header } : {}) } },
})
const NEXT = { passed: true }

test('M3-BIND-R5: 集成围栏按会话绑定 Profile 策略执行；严格模式缺绑定/过期/下线拒绝；新 RPC 形状正确', async () => {
  const home = makeHome()
  const { plugin, svc } = makePlugin(home)
  try {
    process.env.A2A_PROFILE_RUNTIME = '1'
    const ws = join(home, '.dsh', 'a2a-workspace')
    // 严格模式：未绑定的 edge 会话 → 拒绝（session_unbound）
    const unbound = await plugin.isolationGateDecision(execOf('read', { file_path: join(ws, 'a.md') }), () => NEXT)
    assert.equal(unbound?.kind, 'deny')
    assert.ok(unbound.reason.includes('会话尚未绑定对外身份') || unbound.reason.includes('身份绑定'))

    // 上线默认 profile 并绑定会话
    await svc['profile.setOnline']({ profileId: 'edge-primary', online: true })
    const bound = await plugin._bindEdgeSessionProfile('sess-edge', { profileId: DEFAULT_PROFILE_ID })
    assert.equal(bound?.profileId, 'edge-primary')
    assert.equal(await plugin.isolationGateDecision(execOf('read', { file_path: join(ws, 'a.md') }), () => NEXT), NEXT)
    const out = await plugin.isolationGateDecision(execOf('read', { file_path: 'C:/Windows/win.ini' }), () => NEXT)
    assert.equal(out?.kind, 'deny'); assert.ok(out.reason.includes('可在普通会话里'))

    // session.binding RPC 返回合法绑定；无绑定返回 bound=false
    const sb = await svc['session.binding']({ sessionId: 'sess-edge' })
    assert.equal(sb.ok, true); assert.equal(sb.bound, true); assert.equal(sb.binding.profileId, 'edge-primary')
    assert.equal(sb.binding.runtimeInstanceId, plugin._agentModules.activation.localRuntimeId)
    assert.match(sb.binding.runtimeInstanceId, /^local-/)
    const sbNone = await svc['session.binding']({ sessionId: 'sess-none' })
    assert.equal(sbNone.bound, false); assert.equal(sbNone.binding, null)

    // profile.observations RPC 形状 + 意图/实况分离
    const obs = await svc['profile.observations']({})
    assert.equal(obs.ok, true); assert.equal(obs.items.length, 1)
    assert.equal(obs.items[0].profileId, 'edge-primary')
    assert.equal(obs.items[0].onlineIntent, true)
    assert.equal(obs.items[0].observedState, 'online')
    assert.equal(obs.items[0].runtimeTarget, 'local')

    // 策略收紧 → 旧会话严格拒绝；refresh 后新策略生效（write 被禁止）
    const cur = plugin._agentModules.store.get(DEFAULT_PROFILE_ID).profile
    const tight = (cur.toolPolicy?.allowTools ?? ['read']).filter((t) => t !== 'write')
    const upd = plugin._agentModules.store.update(DEFAULT_PROFILE_ID, { capabilities: [], toolPolicy: { ...(cur.toolPolicy ?? {}), allowTools: tight } }, cur.revision)
    assert.equal(upd.ok, true)
    const stale = await plugin.isolationGateDecision(execOf('read', { file_path: join(ws, 'a.md') }), () => NEXT)
    assert.equal(stale?.kind, 'deny'); assert.ok(stale.reason.includes('已过期') || stale.reason.includes('重新装配'))
    await plugin._bindEdgeSessionProfile('sess-edge', { profileId: DEFAULT_PROFILE_ID, force: true })
    assert.equal(await plugin.isolationGateDecision(execOf('read', { file_path: join(ws, 'a.md') }), () => NEXT), NEXT)
    const denied = await plugin.isolationGateDecision(execOf('write', { file_path: join(ws, 'b.md') }), () => NEXT)
    assert.equal(denied?.kind, 'deny')

    // 下线 → 严格拒绝
    await svc['profile.setOnline']({ profileId: DEFAULT_PROFILE_ID, online: false })
    const offline = await plugin.isolationGateDecision(execOf('read', { file_path: join(ws, 'a.md') }), () => NEXT)
    assert.equal(offline?.kind, 'deny'); assert.ok(offline.reason.includes('未上线') || offline.reason.includes('停止服务'))

    // observations 下线意图/实况
    const obs2 = await svc['profile.observations']({})
    assert.equal(obs2.items[0].onlineIntent, false)
    assert.equal(obs2.items[0].observedState, 'closed')
  } finally { await plugin.stop().catch(() => { }) }
})

test('M3-BIND-R6: 两 Profile 各自策略在真实插件门禁生效；非 edge 会话零干预；profileId 随信封携带', async () => {
  const home = makeHome()
  const { plugin, svc } = makePlugin(home)
  try {
    process.env.A2A_PROFILE_RUNTIME = '1'
    const def = (await svc['profile.get']({ profileId: DEFAULT_PROFILE_ID })).profile
    const created = await svc['profile.create']({ profile: { ...def, id: 'edge-work', displayName: '工作助理', identityLabel: '企业·工作', online: false, autoOnlineOnEnvironmentEnter: false, capabilities: [], toolPolicy: { ...(def.toolPolicy ?? {}), allowTools: ['read'] } } })
    assert.equal(created.profile.id, 'edge-work')
    await svc['profile.setOnline']({ profileId: DEFAULT_PROFILE_ID, online: true })
    await svc['profile.setOnline']({ profileId: 'edge-work', online: true })
    const wsA = join(home, '.dsh', 'a2a-workspace')
    await plugin._bindEdgeSessionProfile('sess-def', { profileId: DEFAULT_PROFILE_ID })
    await plugin._bindEdgeSessionProfile('sess-work', { profileId: 'edge-work' })
    // 默认策略：read+write 可用；work 策略：只 read，write 被拒
    assert.equal(await plugin.isolationGateDecision(execOf('write', { file_path: join(wsA, 'a.md') }, 'sess-def', { agentPreset: 'edge-collab-agent' }), () => NEXT), NEXT)
    const wDenied = await plugin.isolationGateDecision(execOf('write', { file_path: join(wsA, 'a.md') }, 'sess-work', { agentPreset: 'edge-collab-agent' }), () => NEXT)
    assert.equal(wDenied?.kind, 'deny')
    assert.equal(await plugin.isolationGateDecision(execOf('read', { file_path: join(wsA, 'a.md') }, 'sess-work', { agentPreset: 'edge-collab-agent' }), () => NEXT), NEXT)
    // 子会话继承 work 绑定
    const child = await plugin.isolationGateDecision(execOf('write', { file_path: join(wsA, 'c.md') }, 'sess-child', { parentSession: 'sess-work', agentPreset: 'edge-collab-agent' }), () => NEXT)
    assert.equal(child?.kind, 'deny')
    // 非 edge 会话放行
    assert.equal(await plugin.isolationGateDecision(execOf('read', { file_path: 'C:/Windows/win.ini' }, 'sess-native'), () => NEXT), NEXT)
    // 信封身份：threadSend 携带 profileId=默认
    const sent = await svc.threadSend('dev-bbbbbbbbbbbbbbbbbbbbbbbb', 't-cw-x-1', '你好', '小北')
    assert.equal(sent?.ok, true)
    const outbox = join(home, '.dsh', 'a2a-data', 'outbox')
    const { readdirSync, readFileSync } = await import('node:fs')
    const files = readdirSync(outbox).filter((f) => f.endsWith('.json'))
    const env = JSON.parse(readFileSync(join(outbox, files[0]), 'utf8'))
    assert.equal(env.profileId, DEFAULT_PROFILE_ID)
  } finally { await plugin.stop().catch(() => { }) }
})

