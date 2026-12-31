// r30 新建会话 preset 兜底（2026-12-30 真机根因修复）：
//   Desktop 用户 profile patch 引用 @local/dsh-aios-sandbox → Desktop 侧无法解析
//   → sandbox 服务缺位 → shell/ptcRuntime/workflowEngine 连锁 pending → 默认
//   preset 校验失败（agent-preset/invalid）→ 原生「新建会话」全路径失败。
//   修复=两层：服务端 presetFallback() 只读注册表返回当前有效兜底 preset；
//   UI 守卫（armNewSessionGuard）在 agent-preset/invalid 失败时自动带
//   agentPreset 重试一次。零手动配置；注册表健康时零行为改变。
//   PF1 服务端 presetFallback 判定矩阵：注册表不可用 / 默认有效（零干预）/
//       默认 broken（选首个非默认非对外有效 preset）/ 全 broken（fallback=null）/
//       list 抛错（诚实降级 fallback=null）/ brokenDefault 摘要在场。
//   PF2 UI 守卫失败重试：invalid 错误 → 查询 → 带 agentPreset 重试一次成功；
//       非 invalid 错误原样上抛；无兜底原样上抛；查询失败原样上抛；
//       edge 流（options.agentPreset=edge-collab-agent）不兜底；
//       同步抛错型实现同样兜底；幂等安装。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { register } from 'node:module'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const { A2AContactsService, EDGE_PRESET_ID } = await import('../lib/index.js')

function loadClient() {
  let loaded = null
  const mkEl = (t) => ({ tag: t, c: [], style: {}, setAttribute() {}, appendChild(...k) { this.c.push(...k) }, removeChild() {}, classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, removeEventListener() {} })
  const lsStore = {}
  const sandbox = {
    window: { __ModuleLoader__: { load: (m) => { loaded = m } }, addEventListener: () => { }, removeEventListener: () => { } },
    document: { createElement: (t) => mkEl(t), querySelector: () => null, querySelectorAll: () => [], body: { appendChild: () => { }, removeChild: () => { } }, addEventListener: () => { }, removeEventListener: () => { } },
    localStorage: {
      getItem: (k) => (k in lsStore ? lsStore[k] : null),
      setItem: (k, v) => { lsStore[k] = String(v) },
      removeItem: (k) => { delete lsStore[k] },
    },
    require: (name) => {
      if (name === 'react') return { createElement: (t, p, ...c) => ({ t, p, c: c.flat() }) }
      if (name === 'react-dom/client') return { createRoot: () => ({ render: () => { } }) }
      throw new Error('unexpected require: ' + name)
    },
    Symbol, Object, Array, JSON, Math, Date, Promise, console, Error, String, Number, Boolean, RegExp, Map, Set, Infinity, NaN,
    isFinite, parseInt, parseFloat, isNaN,
    setTimeout, clearTimeout, setInterval, clearInterval,
  }
  vm.runInNewContext(CLIENT_SRC, sandbox, { filename: 'client.js' })
  assert.ok(loaded, 'loader.load 未被调用')
  return loaded.factory(sandbox.require)
}

function stubPresets({ defaultId, rows }) {
  return {
    defaultId,
    list: async () => rows.map((r) => ({ ...r })),
  }
}

function svcWith(presets) {
  return new A2AContactsService({ inject: () => {} }, {}, { _resolvePresetHealApi: () => presets })
}

test('PF1a: 注册表不可用 → available:false，不抛错', async () => {
  const r = await svcWith(null).presetFallback()
  assert.deepEqual(r, { available: false, fallback: null })
  const r2 = await svcWith({ /* no list */ }).presetFallback()
  assert.equal(r2.available, false, '缺 list API 同样按不可用处理')
})

test('PF1b: 默认 preset 健康（无 broken 诊断）→ fallback=null 零干预', async () => {
  const p = stubPresets({
    defaultId: 'standard',
    rows: [
      { id: 'standard', name: 'Standard' },                      // broken 缺席=有效
      { id: 'minimal', name: 'Minimal' },
      { id: EDGE_PRESET_ID, name: '对外协作' },
    ],
  })
  const r = await svcWith(p).presetFallback()
  assert.equal(r.available, true)
  assert.equal(r.default, 'standard')
  assert.equal(r.fallback, null, '默认有效时零行为改变')
  assert.equal(r.brokenDefault, undefined)
})

test('PF1c: 默认 broken → 选首个非默认非对外有效 preset；对外 preset 即使有效也排除', async () => {
  const p = stubPresets({
    defaultId: 'standard',
    rows: [
      { id: 'standard', broken: 'tool-pwsh: waiting for shell; workflow-ptc: waiting for ptcRuntime' },
      { id: EDGE_PRESET_ID },                                     // 有效但不能作兜底（会破坏对外语义）
      { id: 'cordis', broken: 'tool-pwsh: waiting for shell' },
      { id: 'minimal' },                                          // 首个有效非默认非对外
      { id: 'ptc', broken: 'workflow-ptc: waiting for ptcRuntime' },
    ],
  })
  const r = await svcWith(p).presetFallback()
  assert.equal(r.available, true)
  assert.equal(r.default, 'standard')
  assert.equal(r.fallback, 'minimal')
  assert.match(String(r.brokenDefault), /waiting for shell/, 'brokenDefault 摘要在场（排障面）')
})

test('PF1d: 全部 broken（除默认外无有效者）→ fallback=null 原样失败路径保留', async () => {
  const p = stubPresets({
    defaultId: 'standard',
    rows: [
      { id: 'standard', broken: 'waiting for shell' },
      { id: 'minimal', broken: 'waiting for fs' },
    ],
  })
  const r = await svcWith(p).presetFallback()
  assert.equal(r.fallback, null)
})

test('PF1e: list() 抛错 → 诚实降级 available:true + fallback:null，不抛错', async () => {
  const p = { defaultId: 'standard', list: async () => { throw new Error('registry mid-restart') } }
  const r = await svcWith(p).presetFallback()
  assert.equal(r.available, true)
  assert.equal(r.fallback, null)
})

// ── PF2: UI 守卫失败重试 ────────────────────────────────────────────────

function guardFixture(origImpl) {
  const { armNewSessionGuard, __a2aSetEdgeCall } = loadClient().__ui
  const calls = []
  const svc = { startSession: (...a) => { calls.push(a); return origImpl(a) } }
  const armed = armNewSessionGuard(svc)
  return { svc, calls, armed, armNewSessionGuard, __a2aSetEdgeCall }
}

const INVALID_ERR = () => new Error('agent-preset/invalid: tool-pwsh (@deepseek-ai/dsh-tool-pwsh); waiting for shell; workflow-ptc; waiting for ptcRuntime')

test('PF2a: 默认 preset invalid → 查询兜底 → 带 agentPreset 重试一次成功', async () => {
  const fx = guardFixture(([ws, opts]) => {
    if (fx.calls.length === 1) throw INVALID_ERR()
    return Promise.resolve('session-ok')
  })
  const queried = []
  fx.__a2aSetEdgeCall((method, ...a) => { queried.push([method, ...a]); return Promise.resolve({ available: true, default: 'standard', fallback: 'minimal' }) })
  const out = await fx.svc.startSession('ws-1')
  assert.equal(out, 'session-ok')
  assert.equal(fx.calls.length, 2, '失败后恰好重试一次')
  assert.equal(fx.calls[0][1], undefined, '首次调用不带 options（原生默认路径）')
  assert.equal(fx.calls[1][1]?.agentPreset, 'minimal', '重试带 agentPreset=兜底 preset')
  assert.deepEqual(Object.keys(fx.calls[1][1] ?? {}), ['agentPreset'], '重试 options 只注入 agentPreset')
  assert.deepEqual(queried, [['presetFallback']], '先查询再重试')
})

test('PF2b: 原生成功路径零干预——不查询不重试', async () => {
  const fx = guardFixture(() => Promise.resolve('s1'))
  let queried = 0
  fx.__a2aSetEdgeCall(() => { queried++; return Promise.resolve({ fallback: 'minimal' }) })
  await fx.svc.startSession('ws-1')
  assert.equal(fx.calls.length, 1)
  assert.equal(queried, 0, '成功路径不触发兜底查询')
})

test('PF2c: 非 invalid 错误原样上抛（权限拒绝等不得误兜底）', async () => {
  const boom = new Error('workspace/not-found: ws-x')
  const fx = guardFixture(() => Promise.reject(boom))
  let queried = 0
  fx.__a2aSetEdgeCall(() => { queried++; return Promise.resolve({ fallback: 'minimal' }) })
  await assert.rejects(fx.svc.startSession('ws-1'), (e) => e === boom)
  assert.equal(queried, 0)
})

test('PF2d: 无可用兜底（fallback=null）→ 原错误上抛，宿主原生 toast 路径保留', async () => {
  const fx = guardFixture(() => Promise.reject(INVALID_ERR()))
  fx.__a2aSetEdgeCall(() => Promise.resolve({ available: true, default: 'standard', fallback: null }))
  await assert.rejects(fx.svc.startSession('ws-1'), /agent-preset\/invalid/)
  assert.equal(fx.calls.length, 1, '无兜底不重试')
})

test('PF2e: 兜底查询失败 → 原错误上抛（守卫永不破坏新建入口）', async () => {
  const fx = guardFixture(() => Promise.reject(INVALID_ERR()))
  fx.__a2aSetEdgeCall(() => Promise.reject(new Error('rpc down')))
  await assert.rejects(fx.svc.startSession('ws-1'), /agent-preset\/invalid/)
  assert.equal(fx.calls.length, 1)
})

test('PF2f: 对外流程自带 edge preset → 不兜底（换 preset 破坏对外会话语义）', async () => {
  const fx = guardFixture(() => Promise.reject(INVALID_ERR()))
  let queried = 0
  fx.__a2aSetEdgeCall(() => { queried++; return Promise.resolve({ fallback: 'minimal' }) })
  await assert.rejects(fx.svc.startSession('ws-1', { agentPreset: EDGE_PRESET_ID }), /agent-preset\/invalid/)
  assert.equal(queried, 0, 'edge 流不触发兜底')
})

test('PF2g: 同步抛错型 startSession 实现同样兜底', async () => {
  const { armNewSessionGuard, __a2aSetEdgeCall } = loadClient().__ui
  const calls = []
  const svc = {
    startSession(ws, opts) {
      calls.push([ws, opts])
      if (calls.length === 1) throw INVALID_ERR()
      return 'sync-ok'
    },
  }
  assert.equal(armNewSessionGuard(svc), true)
  __a2aSetEdgeCall(() => Promise.resolve({ default: 'standard', fallback: 'minimal' }))
  const out = await svc.startSession('ws-1')
  assert.equal(out, 'sync-ok')
  assert.equal(calls[1][1]?.agentPreset, 'minimal')
  assert.deepEqual(Object.keys(calls[1][1] ?? {}), ['agentPreset'])
})

test('PF2h: 幂等安装；EDGE_CALL 未就绪时 invalid 错误原样上抛', async () => {
  const { armNewSessionGuard, __a2aSetEdgeCall } = loadClient().__ui
  __a2aSetEdgeCall(null) // 重置为未就绪
  const svc = { startSession: () => Promise.reject(INVALID_ERR()) }
  assert.equal(armNewSessionGuard(svc), true)
  assert.equal(armNewSessionGuard(svc), true, '二次安装幂等')
  assert.equal(svc.__a2aNewSessionGuard, true)
  await assert.rejects(svc.startSession('ws-1'), /agent-preset\/invalid/, 'EDGE_CALL 未就绪=原错误上抛')
})

// ── PF3: 会话创建面守卫（收口层 sessions.create——rc.5 web 实证
//    uiWorkspace.startSession 实例包装被 navigation/闭包路径绕过，bench A toast 直出）──

function createFixture(origImpl) {
  const { armSessionCreateGuard, __a2aSetEdgeCall } = loadClient().__ui
  const calls = []
  const svc = { create: (...a) => { calls.push(a); return origImpl(a) } }
  const armed = armSessionCreateGuard(svc)
  return { svc, calls, armed, armSessionCreateGuard, __a2aSetEdgeCall }
}

test('PF3a: create 收口——默认 preset invalid → 查询兜底 → 带 agentPreset 重试一次成功', async () => {
  const fx = createFixture(([opts]) => {
    if (fx.calls.length === 1) throw INVALID_ERR()
    return Promise.resolve({ ok: true, value: { sessionId: 's-new' } })
  })
  fx.__a2aSetEdgeCall((method) => Promise.resolve({ available: true, default: 'standard', fallback: 'minimal' }))
  const out = await fx.svc.create({ workspaceId: 'ws-1' })
  assert.equal(out?.value?.sessionId, 's-new')
  assert.equal(fx.calls.length, 2, '失败后恰好重试一次')
  assert.equal(fx.calls[0][0]?.workspaceId, 'ws-1')
  assert.equal(fx.calls[0][0]?.agentPreset, undefined, '首次不带 preset（原生默认路径）')
  assert.equal(fx.calls[1][0]?.agentPreset, 'minimal', '重试带兜底 preset')
  assert.equal(fx.calls[1][0]?.workspaceId, 'ws-1', '重试保留 workspaceId')
})

test('PF3b: create 非 invalid 错误原样上抛；EDGE_CALL 未就绪同样原样上抛', async () => {
  const boom = new Error('workspace/not-found')
  const fx = createFixture(() => Promise.reject(boom))
  let queried = 0
  fx.__a2aSetEdgeCall(() => { queried++; return Promise.resolve({ fallback: 'minimal' }) })
  await assert.rejects(fx.svc.create({ workspaceId: 'ws-1' }), (e) => e === boom)
  assert.equal(queried, 0)
  // 未就绪：invalid 错误也原样上抛（独立 fixture，orig 恒抛 invalid）
  const fx2 = createFixture(() => Promise.reject(INVALID_ERR()))
  fx2.__a2aSetEdgeCall(null)
  await assert.rejects(fx2.svc.create({ workspaceId: 'ws-1' }), /agent-preset\/invalid/)
})

test('PF3c: create 幂等安装；无 create 方法如实 false', async () => {
  const { armSessionCreateGuard } = loadClient().__ui
  assert.equal(armSessionCreateGuard(null), false)
  assert.equal(armSessionCreateGuard({}), false)
  const svc = { create: () => Promise.resolve({ ok: true }) }
  assert.equal(armSessionCreateGuard(svc), true)
  assert.equal(armSessionCreateGuard(svc), true, '二次安装幂等')
  assert.equal(svc.__a2aCreateGuard, true)
})

test('PF3d: create 非 promise 返回值原样透传（不叠加 catch 崩溃）', () => {
  const fx = createFixture(() => 'sync-value')
  const out = fx.svc.create({ workspaceId: 'ws-1' })
  assert.equal(out, 'sync-value')
})

// ── PF4: 服务端默认 preset 自愈（volatile selectedDefault → 全入口收口）──

async function makeHealPlugin() {
  const { A2AEdgeCollabPlugin } = await import('../lib/index.js')
  A2AEdgeCollabPlugin._resetPrimaryClaimsForTests()
  const injected = {}
  const plugin = new A2AEdgeCollabPlugin({ inject: (keys, fn) => { injected[keys.join('|')] = fn } }, { edgeServices: false, selfName: 'A', peer: { name: 'B' } })
  return { plugin, injected }
}

const tick = () => new Promise((r) => setTimeout(r, 20))

test('PF4a: 默认 broken → settings.update(agent-preset-registry, selectedDefault=首个有效非默认非对外)', async () => {
  const { plugin, injected } = await makeHealPlugin()
  const updates = []
  const fn = injected['agentPresets|settings']
  assert.equal(typeof fn, 'function', '构造期注册 agentPresets+settings inject')
  await fn({
    agentPresets: stubPresets({
      defaultId: 'standard',
      rows: [
        { id: 'standard', broken: 'tool-pwsh: waiting for shell' },
        { id: EDGE_PRESET_ID },
        { id: 'minimal' },
      ],
    }),
    settings: { update: async (ns, values) => { updates.push([ns, values]) } },
  })
  await tick()
  assert.deepEqual(updates, [['agent-preset-registry', { selectedDefault: 'minimal' }]])
})

test('PF4b: 默认健康 → 零写（零干预）', async () => {
  const { plugin, injected } = await makeHealPlugin()
  const updates = []
  await injected['agentPresets|settings']({
    agentPresets: stubPresets({ defaultId: 'standard', rows: [{ id: 'standard' }, { id: 'minimal' }] }),
    settings: { update: async (ns, values) => { updates.push([ns, values]) } },
  })
  await tick()
  assert.deepEqual(updates, [], '默认有效时不写 selectedDefault')
})

test('PF4c: settings.update 被拒 → 诚实降级不崩溃（客户端兜底仍在）；无可用候选同样零写', async () => {
  const { plugin, injected } = await makeHealPlugin()
  let calls = 0
  await injected['agentPresets|settings']({
    agentPresets: stubPresets({ defaultId: 'standard', rows: [{ id: 'standard', broken: 'waiting for shell' }, { id: 'minimal' }] }),
    settings: { update: async () => { calls++; throw new Error('revision conflict') } },
  })
  await tick()
  assert.equal(calls, 1, '尝试恰好一次')
  // 无候选
  const updates = []
  await injected['agentPresets|settings']({
    agentPresets: stubPresets({ defaultId: 'standard', rows: [{ id: 'standard', broken: 'x' }] }),
    settings: { update: async (ns, v) => { updates.push([ns, v]) } },
  })
  await tick()
  assert.deepEqual(updates, [])
})

test('PF4d: list 抛错 → 零写零崩溃（注册表未就绪不猜）', async () => {
  const { plugin, injected } = await makeHealPlugin()
  const updates = []
  await injected['agentPresets|settings']({
    agentPresets: { defaultId: 'standard', list: async () => { throw new Error('mid-restart') } },
    settings: { update: async (ns, v) => { updates.push([ns, v]) } },
  })
  await tick()
  assert.deepEqual(updates, [])
})
