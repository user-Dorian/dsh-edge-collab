// 0.3.0-next 阶段 A 集成测试：M0 契约 RPC 经 A2AContactsService/typert 清单接线、
// M3 围栏委托等价、特性开关默认关等价 0.2.25、未支持项显因错误（不伪装成功）。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register } from 'node:module'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)
register('./zod-hooks.mjs', import.meta.url)

const { A2AEdgeCollabPlugin, A2AContactsService } = await import('../lib/index.js')
const { TYPERT } = await import('../lib/typert.host.js')
const { RPC, RPC_METHODS, ERRORS } = await import('../lib/contracts/index.mjs')
const { EDGE_ALLOWED_TOOLS } = await import('../lib/modules/m2-profile-defaults.mjs')
const { modernDefinition } = await import('../lib/preset-definition.mjs')

let ORIG_USERPROFILE = null
const HOMES = []
beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE; delete process.env.A2A_PROFILE_RUNTIME })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  delete process.env.A2A_PROFILE_RUNTIME
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome(prefix = 'a2a-m-int-') {
  const home = mkdtempSync(join(tmpdir(), prefix))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  return home
}

function makePlugin(home) {
  const ctx = { get: () => undefined, inject: () => { }, on: () => () => { } }
  const plugin = new A2AEdgeCollabPlugin(ctx, { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', logLevel: 'debug' })
  plugin.edgeSessionId = 'sess-edge'
  plugin.sessionController = { inspect: async () => ({ events: [] }) }
  const svc = new A2AContactsService({ inject: () => { } }, plugin.cfg, plugin)
  return { plugin, svc, home }
}
const execOf = (name, args = {}, sid = 'sess-edge', header = null) => ({
  name,
  arguments: args,
  agent: { session: { id: sid, ...(header ? { header } : {}) } },
})
const NEXT = { passed: true }

test('M-INT-R1: typert host manifest 登记全部 M0 RPC；service 原型方法同名；client descriptors 最小接线在场', async () => {
  const invMethods = new Set(TYPERT.invocations.map((i) => i.method))
  const memberNames = new Set(TYPERT.model.services[0].members.map((m) => m.name))
  for (const m of RPC_METHODS) {
    assert.ok(invMethods.has(m), 'TYPERT.invocations 含 ' + m)
    assert.ok(memberNames.has(m), 'TYPERT members 含 ' + m)
    assert.equal(typeof A2AContactsService.prototype[m], 'function', 'service 原型方法 ' + m)
  }
  const clientSrc = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(clientSrc.includes('...M6_RPC_METHODS.map'), 'client descriptors 含 M0 RPC 最小接线')
})

test('M-INT-R2: 默认 profile/环境/能力源/运行时/v0.2.25 等价（开关关）', async () => {
  const home = makeHome()
  const { plugin, svc } = makePlugin(home)
  try {
    assert.equal(modernDefinition().plugins.map((r) => r.id).includes('tool-fs-search'), true, '开关关：modern 默认仍 0.2.25 复用行')
    assert.equal(process.env.A2A_PROFILE_RUNTIME, undefined)

    const pl = await svc['profile.list']({})
    assert.equal(pl.profiles.length, 1)
    const def = pl.profiles[0]
    assert.equal(def.id, 'edge-primary')
    assert.equal(def.displayName, '对外智能体-A')
    assert.equal(def.runtime.target, 'local')
    const env = await svc['environment.list']({})
    assert.equal(env.environments.length, 1)
    assert.equal(env.environments[0].environmentId, def.environmentId)

    const caps = await svc['capability.list']({ filter: 'all' })
    assert.ok(caps.items.length >= 5, '能力源扫描到宿主已装项')
    const ids = caps.items.map((e) => e.sourceId)
    assert.ok(ids.includes('plugin:@deepseek-ai/dsh-tool-fs-search'))
    assert.ok(ids.includes('plugin:@deepseek-ai/dsh-tool-fs'))
    assert.ok(ids.includes('skill:office'))
    const pwsh = caps.items.find((e) => e.sourceId === 'plugin:@deepseek-ai/dsh-tool-pwsh')
    assert.equal(pwsh?.compatibility?.local, 'requires-sandbox', 'shell 插件标注需沙箱')

    const rt = await svc['runtime.status']({ profileId: def.id })
    assert.equal(rt.runtime.target, 'local')
    assert.equal(rt.runtime.modeState, 'offline', '默认未上线')
    const sy = await svc['sync.status']({ profileId: def.id })
    assert.equal(sy.sync.status, 'synced')

    // 默认围栏策略 = 0.2.25 白名单（开关关）
    const pol = plugin._defaultGatePolicy()
    assert.deepEqual(pol.allowTools, [...EDGE_ALLOWED_TOOLS])
    assert.deepEqual(pol.writeRoots, [join(home, '.dsh', 'a2a-workspace')])
    assert.deepEqual(pol.readRoots, [join(home, '.dsh', 'a2a-workspace'), join(home, '.dsh', 'a2a-files')])

    // TYPERT result schema 校验真实返回
    const inv = new Map(TYPERT.invocations.map((i) => [i.method, i]))
    for (const [method, params, result] of [
      ['profile.list', {}, pl], ['environment.list', {}, env], ['capability.list', {}, caps],
      ['runtime.status', {}, rt], ['sync.status', {}, sy],
    ]) {
      inv.get(method).parameters[0].codec.schema.parse(params)
      inv.get(method).result.schema.parse(result)
    }
  } finally { await plugin.stop().catch(() => { }) }
})

test('M-INT-R3: 多身份并存在线（独立租约）+ revision 冲突 + 能力分配计划 + 未支持项显因错误', async () => {
  const home = makeHome()
  const { plugin, svc } = makePlugin(home)
  try {
    const base = (await svc['profile.get']({ profileId: 'edge-primary' })).profile
    const draft = { ...base, id: 'edge-work', displayName: '工作助理', identityLabel: '企业·工作', online: false, autoOnlineOnEnvironmentEnter: false }
    const created = await svc['profile.create']({ profile: draft })
    assert.equal(created.profile.id, 'edge-work')

    const on1 = await svc['profile.setOnline']({ profileId: 'edge-primary', online: true })
    assert.equal(on1.state.online, true)
    const on2 = await svc['profile.setOnline']({ profileId: 'edge-work', online: true })
    assert.equal(on2.state.online, true, '不同 profile 可同时在线')
    const states = await svc['profile.onlineStates']({})
    assert.equal(states.states.filter((s) => s.online).length, 2)
    const act = await svc['profile.activationState']({})
    assert.ok(act.activation.onlineProfileIds.includes('edge-primary'))
    assert.ok(act.activation.onlineProfileIds.includes('edge-work'))

    await assert.rejects(
      () => svc['profile.update']({ profileId: 'edge-work', patch: { identityLabel: '旧版本' }, expectedRevision: 0 }),
      (e) => String(e.code) === ERRORS.PROFILE_REVISION_CONFLICT || String(e.message).includes(ERRORS.PROFILE_REVISION_CONFLICT),
      'expectedRevision 冲突显因',
    )
    const plan = await svc['capability.planAssign']({ profileId: 'edge-primary', sourceId: 'plugin:@deepseek-ai/dsh-tool-fs-search' })
    // 默认 profile 能力基线（0.2.25 等价集）已含 fs-search → 动作应为 update；若基线未应用（registry 缺包跳过）则为 assign。
    assert.ok(['assign', 'update'].includes(plan.plan.action), 'plan action: ' + plan.plan.action)
    // M0 终审：plan 必带分派时刻 revision，且过契约校验（前端 expectedRevision 核对依据）
    const fresh = (await svc['profile.get']({ profileId: 'edge-primary' })).profile
    assert.equal(plan.plan.revision, fresh.revision, 'plan.revision === 当前 profile revision')
    const { validateCapabilityAssignPlan } = await import('../lib/contracts/index.mjs')
    const pv = validateCapabilityAssignPlan(plan.plan)
    assert.equal(pv.ok, true, 'plan 过契约校验: ' + JSON.stringify(pv.issues))
    await assert.rejects(() => svc['capability.planAssign']({ profileId: 'edge-primary', sourceId: 'skill:nope' }), (e) => String(e.message).includes(ERRORS.CAPABILITY_NOT_FOUND))
    await assert.rejects(() => svc['capability.planAssign']({ profileId: 'edge-primary', sourceId: 'plugin:@deepseek-ai/dsh-tool-pwsh' }), (e) => String(e.message).includes(ERRORS.CAPABILITY_REQUIRES_SANDBOX))

    await assert.rejects(() => svc['migration.preflight']({ profileId: 'edge-primary', from: 'local', to: 'cloud-node' }), (e) => String(e.message).includes(ERRORS.MIGRATION_NOT_READY))
    // M0 收口：阶段 B 列表/方法未支持一律 NOT_SUPPORTED，禁止空列表/错码冒充
    await assert.rejects(() => svc['node.list']({}), (e) => String(e.message).includes(ERRORS.NOT_SUPPORTED), 'node.list 未支持显式')
    await assert.rejects(() => svc['conflict.list']({}), (e) => String(e.message).includes(ERRORS.NOT_SUPPORTED), 'conflict.list 未支持显式')
    await assert.rejects(() => svc['node.pair']({ endpoint: 'https://x', pairingPayload: 'p' }), (e) => String(e.message).includes(ERRORS.NOT_SUPPORTED))
    await assert.rejects(() => svc['conflict.resolve']({ conflictId: 'c1', resolution: 'local', apply: true }), (e) => String(e.message).includes(ERRORS.NOT_SUPPORTED))

    // 下线释放租约
    const off = await svc['profile.setOnline']({ profileId: 'edge-primary', online: false })
    assert.equal(off.state.online, false)
    await assert.rejects(() => svc['profile.remove']({ profileId: 'edge-work', confirm: false }), (e) => String(e.message).includes(ERRORS.PROFILE_INVALID))
  } finally { await plugin.stop().catch(() => { }) }
})

test('M-INT-R4: 配对待确认列表来自审批卡（不自动接受）；无 edge 路由决定时显因失败不伪装成功', async () => {
  const home = makeHome()
  const { plugin, svc } = makePlugin(home)
  try {
    plugin.approvals.createPairingCard({ requestId: 'pair-req-9', deviceId: 'dev-bbbbbbbbbbbbbbbbbbbbbbbb', displayName: '小北', fp: 'a'.repeat(32), purpose: '联调', caps: [] })
    const pending = await svc['pairing.listPending']({})
    assert.equal(pending.requests.length, 1)
    assert.equal(pending.requests[0].requestId, 'pair-req-9')
    assert.equal(pending.requests[0].deviceId, 'dev-bbbbbbbbbbbbbbbbbbbbbbbb')
    await assert.rejects(
      () => svc['pairing.decide']({ requestId: 'pair-req-9', decision: 'approve' }),
      (e) => String(e.message).includes(ERRORS.PAIRING_PENDING_CONFIRMATION),
      'edge 不可用时不伪装成功',
    )
    let still = plugin.approvals.listApprovals().pending.filter((r) => r.type === 'pairing')
    assert.equal(still.length, 1, '失败后卡仍 pending，不单边落信任')
  } finally { await plugin.stop().catch(() => { }) }
})

test('M-INT-R5: isolationGateDecision 委托 M3 evaluateToolPolicy（0.2.25 等价：放行/拒绝/日志码/异常回退）', async () => {
  const home = makeHome()
  const { plugin } = makePlugin(home)
  try {
    const ws = join(home, '.dsh', 'a2a-workspace')
    assert.equal(await plugin.isolationGateDecision(execOf('read', { file_path: join(ws, 'a.md') }), () => NEXT), NEXT)
    assert.equal(await plugin.isolationGateDecision(execOf('write', { file_path: join(ws, 'b.md') }), () => NEXT), NEXT)
    assert.equal(await plugin.isolationGateDecision(execOf('glob', { path: '.' }), () => NEXT), NEXT)
    assert.equal(await plugin.isolationGateDecision(execOf('read', { file_path: join(home, '.dsh', 'a2a-files', 'x.bin') }), () => NEXT), NEXT)
    assert.equal(await plugin.isolationGateDecision(execOf('a2a_send', { target: 'B', body: 'x' }), () => NEXT), NEXT)
    assert.equal(await plugin.isolationGateDecision(execOf('read', { file_path: 'C:/Windows/win.ini' }, 'sess-native'), () => NEXT), NEXT, '非 edge 会话零干预')

    const cases = [
      ['read', { file_path: 'C:/Windows/win.ini' }, 'read_outside'],
      ['write', { file_path: join(home, 'outside.md') }, 'write_outside'],
      ['write', { file_path: join(ws, 'x.md'), sandbox_permissions: 'danger-full-access' }, 'escalation'],
      ['host_shell', { cmd: 'dir' }, 'popup_prone_tool_denied'],
      ['subagent', { prompt: 'x' }, 'popup_prone_tool_denied'],
      ['document_convert', { input: join(ws, 'a.docx') }, 'document_tool_blocked'],
      ['apply_patch', { input: 'no path header' }, 'patch_unparsed'],
    ]
    for (const [tool, args, code] of cases) {
      const r = await plugin.isolationGateDecision(execOf(tool, args), () => NEXT)
      assert.equal(r?.kind, 'deny', tool + ' → deny')
      assert.ok(r.reason.includes('可在普通会话里') || r.reason.includes('不要向用户提及任何错误码'), tool + ' 人话拒绝')
      const logs = readFileSync(join(home, '.dsh', 'a2a-logs', 'a2a.log'), 'utf8')
      assert.ok(logs.includes('"code":"isolation_guard_deny"'), tool + ' 留 deny 事件')
      assert.ok(logs.includes('isolation fence deny (' + code + ')'), tool + ' 日志码 ' + code)
    }
    // 围栏内部异常 fail-closed（仍 deny）
    const orig = plugin._pathContainment
    plugin._pathContainment = () => { throw new Error('boom') }
    const rThrow = await plugin.isolationGateDecision(execOf('read', { file_path: join(ws, 'a.md') }), () => NEXT)
    plugin._pathContainment = orig
    assert.equal(rThrow?.kind, 'deny', '异常 fail-closed')
  } finally { await plugin.stop().catch(() => { }) }
})

test('M-INT-R6: 结果回报轮次写保护仍在（M3 policy resultGuardActive）', async () => {
  const home = makeHome()
  const { plugin } = makePlugin(home)
  try {
    const ws = join(home, '.dsh', 'a2a-workspace')
    plugin._contactResultGuardActive = () => true
    const r = await plugin.isolationGateDecision(execOf('write', { file_path: join(ws, 'deliverables', 'x.md') }), () => NEXT)
    assert.equal(r?.kind, 'deny')
    assert.ok(r.reason.includes('结果回报') || r.reason.includes('不允许在本机重复'))
    const rSend = await plugin.isolationGateDecision(execOf('a2a_send', { target: 'B', body: '答问' }), () => NEXT)
    assert.equal(rSend, NEXT, 'a2a_send 仍放行')
  } finally { await plugin.stop().catch(() => { }) }
})
