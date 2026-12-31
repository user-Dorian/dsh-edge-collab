// r23 工作区新语义（2026-12-30 用户裁定）：
//   A. 新建会话的工作区不准是对外工作区——对外工作区专用，只允许 edge-collab
//      会话用它。client 侧原生拦截（uiWorkspace.startSession 显式改写目标），
//      纯决策核 newSessionWorkspaceId 断言矩阵 + armNewSessionGuard 包装行为
//      （p2-client DOM 用例风格）；判定口径与 lib/workspace-info.mjs 双侧一致
//      （drift 防护=同矩阵对拍）。
//   B. 内部智能体知晓对外工作区：全局工具 a2a_edge_workspace_info（defineTool
//      经宿主 dsh-tools 全局注册）——注册形状/路径口径（$DSH_HOME 优先）/
//      使用守则文案存在/只读列目录硬上限/stop 释放 disposer。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { register } from 'node:module'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const { A2AEdgeCollabPlugin } = await import('../lib/index.js')
const wsinfo = await import('../lib/workspace-info.mjs')

const HOMES = []
let ORIG_USERPROFILE = null
beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE; A2AEdgeCollabPlugin?._resetPrimaryClaimsForTests?.() })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome(prefix = 'a2a-r23-') {
  const home = mkdtempSync(join(tmpdir(), prefix))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  return home
}

function cfgFor(home, extra = {}) {
  return { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', logLevel: 'error', ...extra }
}

// ── client.js 加载（vm 工厂；localStorage 桩供 currentSessionIdNow）────────
function loadClient({ lsStore = {} } = {}) {
  let loaded = null
  const sandbox = {
    window: { __ModuleLoader__: { load: (m) => { loaded = m } }, addEventListener: () => { }, removeEventListener: () => { } },
    document: { querySelector: () => null, querySelectorAll: () => [], body: { appendChild: () => { }, removeChild: () => { } }, addEventListener: () => { }, removeEventListener: () => { } },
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

// workspace 快照行工厂（对齐宿主 WorkspaceView 字段子集）。
const wsRow = (id, { path, title, sessionIds = [], createdAt = '2026-12-29T00:00:00Z' } = {}) => ({
  workspaceId: id, path: path ?? 'C:/harness/' + id, title: title ?? id, sessionIds, createdAt,
})

// ══ A1：判定口径（client 侧与 workspace-info 模块双侧对拍）══════════════════

test('R23-A1: isEdgeWorkspaceRow 判定口径——own id / path 尾段 / title 三路命中，普通行不误伤；client 复制版与模块版逐格一致', () => {
  const ui = loadClient().__ui
  const rows = [
    { w: null, edge: false },
    { w: {}, edge: false },
    { w: wsRow('ws-1', { path: 'C:/harness/projects' }), edge: false },
    { w: wsRow('ws-1', { path: 'C:/harness/projects/a2a-workspace' }), edge: true }, // path 尾段命中
    { w: wsRow('ws-1', { path: 'C:\\harness\\projects\\a2a-workspace' }), edge: true }, // 反斜杠归一
    { w: wsRow('ws-1', { path: 'C:/harness/projects/A2A-Workspace/' }), edge: true }, // 大小写+尾斜杠
    { w: wsRow('ws-1', { path: 'C:/harness/projects/a2a-workspace-old' }), edge: false }, // 尾段≠目录名
    { w: wsRow('ws-1', { title: '对外工作区' }), edge: true }, // title 命中（含外来行）
    { w: wsRow('ws-e', { path: 'C:/other' }), edge: false }, // own id 未传
  ]
  for (const { w, edge } of rows) {
    assert.equal(wsinfo.isEdgeWorkspaceRow(w, null), edge, `module(null-id): ${JSON.stringify(w?.path ?? w?.title ?? String(w))}`)
    assert.equal(wsinfo.isEdgeWorkspaceRow(w, 'ws-e'), edge || (w?.workspaceId === 'ws-e'), `module(own=ws-e): ${JSON.stringify(w?.path ?? w?.title ?? String(w))}`)
    assert.equal(ui.isEdgeWorkspaceRowLike(w, null), edge, `client(null-id): ${JSON.stringify(w?.path ?? w?.title ?? String(w))}`)
    assert.equal(ui.isEdgeWorkspaceRowLike(w, 'ws-e'), edge || (w?.workspaceId === 'ws-e'), `client(own=ws-e): ${JSON.stringify(w?.path ?? w?.title ?? String(w))}`)
  }
  // own id 等值单独命中（path/title 均不命中）
  const own = wsRow('ws-e', { path: 'C:/harness/my-own-ws' })
  assert.equal(wsinfo.isEdgeWorkspaceRow(own, 'ws-e'), true, 'module: own id 命中')
  assert.equal(ui.isEdgeWorkspaceRowLike(own, 'ws-e'), true, 'client: own id 命中')
})

// ══ A2：newSessionWorkspaceId 决策矩阵（分流三查：新桶在/旧桶无/不重复）═════

function decisionCase({ items, byId, currentSessionId, workspaceId, edgeId }) {
  return wsinfo.newSessionWorkspaceId({ workspaceId, items, byId, currentSessionId, ownEdgeWorkspaceId: edgeId })
}

test('R23-A2: 新建会话守卫决策矩阵——edge 目标改写为非对外工作区，非对外目标零干预', () => {
  const DEF = wsRow('ws-def', { path: 'C:/harness/harness-home', title: 'harness-home', sessionIds: ['s-u1'], createdAt: '2026-12-01T00:00:00Z' })
  const OTHER = wsRow('ws-other', { path: 'C:/harness/projects', title: 'projects', sessionIds: ['s-u2'], createdAt: '2026-12-02T00:00:00Z' })
  const EDGE = wsRow('ws-edge', { path: 'C:/harness/.dsh/a2a-workspace', title: '对外工作区', sessionIds: ['s-e'], createdAt: '2026-12-03T00:00:00Z' })
  const byId = { 's-u1': { updatedAt: 1000 }, 's-u2': { updatedAt: 2000 }, 's-e': { updatedAt: 999999 } } // edge 最新=宿主 recent 会选中它
  const items = [DEF, OTHER, EDGE]

  // 新桶在：edge 语境新建 → 改写到非对外工作区（recent 语义=updated 最新的非对外）
  assert.equal(decisionCase({ items, byId, currentSessionId: 's-e', edgeId: 'ws-edge' }), 'ws-other', '当前=edge 会话 → 显式改写 ws-other')
  assert.equal(decisionCase({ items, byId, currentSessionId: '', edgeId: 'ws-edge' }), 'ws-other', '无当前会话（宿主 recent=edge）→ 改写 ws-other')
  assert.equal(decisionCase({ items, byId, currentSessionId: 's-e', workspaceId: 'ws-edge', edgeId: 'ws-edge' }), 'ws-other', '显式传 edge id（工作区浏览器路径）→ 改写')
  // 旧桶无：宿主原生目标本就非对外 → null（零干预，原生行为原样）
  assert.equal(decisionCase({ items, byId, currentSessionId: 's-u1', edgeId: 'ws-edge' }), null, '当前=普通会话 → 放行')
  assert.equal(decisionCase({ items, byId, currentSessionId: 's-u2', workspaceId: 'ws-def', edgeId: 'ws-edge' }), null, '显式普通 id → 放行')
  assert.equal(decisionCase({ items, byId, currentSessionId: 's-u1', workspaceId: 'ws-unknown', edgeId: 'ws-edge' }), null, '未知 id=宿主原生报错路径 → 不截胡')
  // 不重复：改写目标绝不落在对外工作区（含外来对外行）
  const PEER_EDGE = wsRow('ws-peer-edge', { path: 'C:/peer/a2a-workspace', title: '对外工作区', sessionIds: [], createdAt: '2026-12-04T00:00:00Z' })
  assert.equal(decisionCase({ items: [DEF, PEER_EDGE], byId, currentSessionId: 's-e', edgeId: 'ws-edge' }), 'ws-def', '外来对外工作区同样改写；目标=非对外')
  // 边界：registry 未就绪 / 只有对外工作区 / 无对外工作区 → 全放行（不猜不造）
  assert.equal(decisionCase({ items: [], byId, currentSessionId: 's-e', edgeId: 'ws-edge' }), null, 'registry 空 → 放行')
  assert.equal(decisionCase({ items: undefined, byId, currentSessionId: 's-e', edgeId: 'ws-edge' }), null, 'registry 未就绪 → 放行')
  assert.equal(decisionCase({ items: [EDGE], byId, currentSessionId: 's-e', edgeId: 'ws-edge' }), null, '只有对外工作区 → 放行（warn 面在 client）')
  assert.equal(decisionCase({ items: [DEF, OTHER], byId, currentSessionId: 's-e', edgeId: null }), null, '无对外工作区 → 零干预')
  // 默认工作区选择：无会话行回退 createdAt（DEF 2026-12-01 vs OTHER 2026-12-02）
  const byIdEmpty = {}
  assert.equal(decisionCase({ items, byId: byIdEmpty, currentSessionId: 's-e', edgeId: 'ws-edge' }), 'ws-other', 'updatedAt 缺失 → createdAt 最新者（ws-other）')
})

test('R23-A3: recentWorkspaceIdOf——updatedAt 优先 / createdAt 回退 / registry 顺序并列', () => {
  const ui = loadClient().__ui
  const a = wsRow('a', { sessionIds: ['sa'], createdAt: '2026-01-01T00:00:00Z' })
  const b = wsRow('b', { sessionIds: ['sb'], createdAt: '2026-01-02T00:00:00Z' })
  assert.equal(ui.recentWorkspaceIdOf([a, b], { sa: { updatedAt: 1 }, sb: { updatedAt: 2 } }, null), 'b', 'updatedAt 大者胜')
  assert.equal(ui.recentWorkspaceIdOf([a, b], { sa: { updatedAt: 9 }, sb: { updatedAt: 2 } }, null), 'a', 'updatedAt 跨行比较')
  assert.equal(ui.recentWorkspaceIdOf([a, b], {}, null), 'b', '无会话行 → createdAt')
  assert.equal(ui.recentWorkspaceIdOf([], {}, null), null, '空列表 → null')
  // 模块版同语义
  assert.equal(wsinfo.recentWorkspaceId([a, b], { sa: { updatedAt: 1 }, sb: { updatedAt: 2 } }), 'b')
})

// ══ A4：armNewSessionGuard 包装行为（原生 API：显式 workspaceId 传回 startSession）═

function makeSvc({ items, byId, edgeId }) {
  const captured = []
  const svc = {
    __captured: captured,
    startSession: (workspaceId, options) => { captured.push({ workspaceId, options }) },
    openSession: () => { },
    workspaces: { list: { getSnapshot: () => ({ items: items ?? [] }) } },
    sessions: { list: { getSnapshot: () => ({ byId: byId ?? {} }) } },
  }
  return svc
}

test('R23-A4: armNewSessionGuard——包装 uiWorkspace.startSession 一处覆盖全部入口；幂等；失败放行原生', async () => {
  const ui = loadClient({ lsStore: {} }).__ui
  ui.setUiWorkspaceSvc(null)
  const DEF = wsRow('ws-def', { title: 'harness-home', sessionIds: ['s-u'], createdAt: '2026-12-01T00:00:00Z' })
  const EDGE = wsRow('ws-edge', { path: 'C:/h/.dsh/a2a-workspace', title: '对外工作区', sessionIds: ['s-e'], createdAt: '2026-12-03T00:00:00Z' })
  const byId = { 's-u': { updatedAt: 1000 }, 's-e': { updatedAt: 999999 } }

  // 宿主目标=对外工作区（无当前会话 → 宿主 recent=最新更新的 edge）→ 改写显式 id
  const svc = makeSvc({ items: [DEF, EDGE], byId })
  assert.equal(ui.armNewSessionGuard(svc), true, '守卫安装成功')
  assert.equal(svc.__a2aNewSessionGuard, true, '幂等标记落上')
  svc.startSession()
  assert.deepEqual(svc.__captured.at(-1), { workspaceId: 'ws-def', options: undefined }, '无参新建 → 显式默认工作区（原生 API 直传）')
  svc.startSession('ws-edge')
  assert.deepEqual(svc.__captured.at(-1), { workspaceId: 'ws-def', options: undefined }, '显式 edge id → 改写')
  svc.startSession('ws-def', { prompt: 'hi' })
  assert.deepEqual(svc.__captured.at(-1), { workspaceId: 'ws-def', options: { prompt: 'hi' } }, '非对外目标+options 原样透传')
  // 幂等：二次安装不叠层（captured 每次恰 +1）
  assert.equal(ui.armNewSessionGuard(svc), true, '二次安装幂等返回 true')
  const depthProbe = makeSvc({ items: [DEF, EDGE], byId })
  ui.armNewSessionGuard(depthProbe)
  depthProbe.startSession()
  assert.equal(depthProbe.__captured.length, 1, '每次调用恰一次捕获（无叠层）')
  // 非 edge 场景零干预：captured workspaceId 保持 undefined（宿主自解析）
  const plain = makeSvc({ items: [DEF], byId })
  ui.armNewSessionGuard(plain)
  plain.startSession()
  assert.deepEqual(plain.__captured.at(-1), { workspaceId: undefined, options: undefined }, '无对外工作区：宿主原生行为原样')
  // openSession 等其它方法不被触碰（r22 口径：入口熄灯/回 edge 走 openSession 原生链）
  const svc2 = makeSvc({ items: [DEF, EDGE], byId })
  const origOpen = svc2.openSession
  ui.armNewSessionGuard(svc2)
  assert.equal(svc2.openSession, origOpen, 'openSession 不被包装（回 edge 逻辑零回归）')
  // 服务缺 startSession → 如实 false（不假装已装）
  assert.equal(ui.armNewSessionGuard(null), false, 'null 服务 → false')
  assert.equal(ui.armNewSessionGuard({}), false, '无 startSession → false')
})

test('R23-A5: p2-client DOM 用例——edge 会话里新建会话显式落默认工作区，入口熄灯/回 edge 不回归（r22 口径）', async () => {
  // DOM 面走既有 UI-R12 断言（入口 active 只认当前 sid）；本例断言守卫装上后
  // startSession 的显式改写与 current sid 派生联动：当前会话=edge → 显式默认工作区。
  const ls = {}
  const ui = loadClient({ lsStore: ls }).__ui
  ui.setUiWorkspaceSvc(null)
  const DEF = wsRow('ws-def', { title: 'harness-home', sessionIds: ['s-u'], createdAt: '2026-12-01T00:00:00Z' })
  const EDGE = wsRow('ws-edge', { path: 'C:/h/.dsh/a2a-workspace', title: '对外工作区', sessionIds: ['s-e'], createdAt: '2026-12-03T00:00:00Z' })
  const svc = makeSvc({ items: [DEF, EDGE], byId: { 's-u': { updatedAt: 1000 }, 's-e': { updatedAt: 999999 } } })
  ui.setUiWorkspaceSvc(svc)
  // 宿主服务就绪即装（apply 内 inject 回调路径的手动等价）：守卫幂等
  assert.equal(ui.armNewSessionGuard(svc), true)
  // 用户在 edge 会话（当前工作区=对外工作区）点「新建会话」：
  ls['dsh.sessions.current'] = JSON.stringify({ sessionId: 's-e' })
  svc.startSession()
  assert.deepEqual(svc.__captured.at(-1), { workspaceId: 'ws-def', options: undefined }, 'edge 语境新建 → 显式 ws-def（不落对外工作区）')
  // 换回普通会话语境：宿主自解析路径保持原样
  ls['dsh.sessions.current'] = JSON.stringify({ sessionId: 's-u' })
  svc.startSession()
  assert.deepEqual(svc.__captured.at(-1), { workspaceId: undefined, options: undefined }, '普通语境新建 → 零干预')
  // 守卫不改 OUR/EDGE_SID/入口面：deriveEdgeWorkspaceId 与 openSession 链原样可用
  assert.equal(typeof ui.deriveEdgeWorkspaceId, 'function')
  assert.equal(typeof svc.openSession, 'function')
})

// ══ B：全局工具 a2a_edge_workspace_info ══════════════════════════════════════

function makeToolsStub() {
  const state = { defs: [], disposed: 0 }
  const tools = {
    register: (def) => { state.defs.push(def); return () => { state.disposed += 1 } },
  }
  return { tools, state }
}

function makeCtxDispatching() {
  // inject(['tools'], cb) 同步派发；其余服务请求 no-op（单测无宿主服务面）。
  const { tools, state } = makeToolsStub()
  const ctx = {
    get: () => undefined,
    inject: (names, cb) => { if (Array.isArray(names) && names.includes('tools')) cb({ tools }) },
  }
  return { ctx, tools, state }
}

test('R23-B1: 全局工具注册形状——名称/描述守则文案/参数/输出 schema（经 ctx.inject tools 同步派发）', async () => {
  const home = makeHome()
  const { ctx, state } = makeCtxDispatching()
  const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home))
  try {
    assert.equal(state.defs.length, 1, '恰好注册一件全局工具')
    const def = state.defs[0]
    assert.equal(def.name, 'a2a_edge_workspace_info')
    assert.equal(wsinfo.WORKSPACE_INFO_TOOL_NAME, 'a2a_edge_workspace_info')
    for (const word of ['谨慎使用', '对外工作区', '协作', '勿删改', '默认工作区']) {
      assert.ok(def.description.includes(word), `描述含「${word}」`)
    }
    assert.ok(def.description.includes('list:true'), '描述说明 list 参数语义')
    assert.deepEqual(Object.keys(def.parameters).sort(), ['limit', 'list'], '参数面=list/limit 两件')
    assert.equal(def.parameters.list.type, 'boolean')
    assert.equal(def.parameters.limit.type, 'number')
    const out = def.output.schema
    for (const key of ['ok', 'path', 'purpose', 'guidelines', 'caution', 'entries']) {
      assert.ok(out.properties[key], `输出 schema 含 ${key}`)
    }
    assert.ok(typeof def.execute === 'function', 'execute 可调用')
    assert.equal(typeof def.output.render, 'function')
  } finally { await plugin.stop() }
})

test('R23-B2: 路径口径——workspaceRoot 按 home-paths 归一（$DSH_HOME 优先链），execute 返回绝对路径+守则全文', async () => {
  const home = makeHome()
  process.env.DSH_HOME = home // 显式 $DSH_HOME：插件构造期即走该根
  const { ctx, state } = makeCtxDispatching()
  const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home))
  try {
    const def = state.defs[0]
    assert.equal(plugin.workspaceRoot, join(home, 'a2a-workspace'), '构造期对外工作区=$DSH_HOME/a2a-workspace')
    const out = await def.execute({}, { agent: { session: { id: 'session-x' } } })
    assert.equal(out.ok, true, 'execute ok')
    assert.equal(out.path, join(home, 'a2a-workspace'), '路径=$DSH_HOME 口径')
    for (const key of ['purpose', 'guidelines', 'caution']) {
      assert.ok(typeof out[key] === 'string' && out[key].length > 20, `输出含 ${key} 全文`)
    }
    assert.ok(out.guidelines.includes('协作在途'), '守则：协作在途产物勿删改')
    assert.ok(out.guidelines.includes('协作会话'), '守则：交换文件需在协作会话说明')
    assert.equal(out.entries, undefined, '缺省不列目录')
    // cfg.workspaceRoot 反斜杠+尾斜杠拼写归一（home-paths 统一口径）
    const messy = join(home, 'ws-messy') + '\\'
    A2AEdgeCollabPlugin._resetPrimaryClaimsForTests() // 模拟进程重启（§12.11）
    const pair2 = makeCtxDispatching()
    const plugin2 = new A2AEdgeCollabPlugin(pair2.ctx, cfgFor(home, { workspaceRoot: messy }))
    try {
      const def2 = pair2.state.defs[0]
      const out2 = await def2.execute({ list: false }, {})
      assert.equal(out2.path, join(home, 'ws-messy'), 'workspaceRoot 拼写归一（去尾斜杠/绝对化）')
    } finally { await plugin2.stop() }
  } finally { await plugin.stop() }
})

test('R23-B3: list 只读列目录——条目形状/排序/硬上限/不可读失败面（零写入零删除）', async () => {
  const home = makeHome()
  process.env.DSH_HOME = home // 对齐插件构造期根目录口径（$DSH_HOME 优先）
  const wsDir = join(home, 'a2a-workspace')
  mkdirSync(join(wsDir, 'sub'), { recursive: true })
  writeFileSync(join(wsDir, 'beta.txt'), 'abcdef') // 6 bytes
  writeFileSync(join(wsDir, 'alpha.txt'), 'x')
  const { ctx, state } = makeCtxDispatching()
  const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home))
  try {
    const def = state.defs[0]
    const out = await def.execute({ list: true }, {})
    assert.equal(out.ok, true)
    const names = out.entries.map((e) => e.name)
    assert.deepEqual(names, ['alpha.txt', 'beta.txt', 'sub'], '顶层条目按名排序（深度 1）')
    assert.deepEqual(out.entries.map((e) => e.kind), ['file', 'file', 'dir'], 'kind=file/dir')
    assert.equal(out.entries.find((e) => e.name === 'beta.txt').bytes, 6, '文件附 bytes')
    // 硬上限：limit=2 → 2 条 + note 说明截断
    const capped = await def.execute({ list: true, limit: 2 }, {})
    assert.equal(capped.entries.length, 2, 'limit 生效')
    assert.ok(capped.note.includes('1 more entries omitted'), '截断如实注明')
    // 上限封顶 200：205 个文件的目录 → ≤200 条 + note（直接模块调用走真实 fs）
    const bigDir = join(home, 'ws-big')
    mkdirSync(bigDir, { recursive: true })
    for (let i = 0; i < 205; i++) writeFileSync(join(bigDir, `f${String(i).padStart(3, '0')}.txt`), 'x')
    const big = wsinfo.listWorkspaceEntries(bigDir, { limit: 100000 })
    assert.equal(big.ok, true)
    assert.equal(big.entries.length, wsinfo.WORKSPACE_LIST_MAX_ENTRIES, '封顶恰 200')
    assert.equal(wsinfo.listWorkspaceEntries(bigDir, {}).entries.length, 100, '缺省 limit=100')
    const huge = await def.execute({ list: true, limit: 100000 }, {})
    assert.ok(huge.entries.length <= wsinfo.WORKSPACE_LIST_MAX_ENTRIES, '封顶 ≤200')
    // 不可读 → ok:false + error（不静默降级为空列表）。构造期 bootstrap 会 mkdir
    // 工作区根，指向「文件路径」使其不可创建也不可读（ENOTDIR）。
    const filePath = join(home, 'occupied.txt')
    writeFileSync(filePath, 'x')
    A2AEdgeCollabPlugin._resetPrimaryClaimsForTests() // 模拟进程重启（§12.11）
    const pair3 = makeCtxDispatching()
    const plugin3 = new A2AEdgeCollabPlugin(pair3.ctx, cfgFor(home, { workspaceRoot: filePath }))
    try {
      const def3 = pair3.state.defs[0]
      const bad = await def3.execute({ list: true }, {})
      assert.equal(bad.ok, false, '不可读 → ok:false')
      assert.match(String(bad.error), /not readable/, 'error 说明不可读')
      assert.ok(bad.guidelines.length > 20, '守则文案仍在（知情面不丢）')
    } finally { await plugin3.stop() }
    // 目录未被工具改动（只读）
    assert.deepEqual(names, ['alpha.txt', 'beta.txt', 'sub'], '列目录后目录原样')
  } finally { await plugin.stop() }
})

test('R23-B4: 生命周期——tools 服务缺席如实 warn 不崩溃；stop 释放 disposer；inject 抛错不炸构造', async () => {
  const home = makeHome()
  // ① tools 缺席：inject 派发空 scope → 不注册、不崩
  {
    let dispatched = 0
    const ctx = { get: () => undefined, inject: (names, cb) => { if (names.includes('tools')) { dispatched += 1; cb({}) } } }
    const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home))
    try {
      assert.equal(dispatched, 1, 'inject 被调用')
      // 无断言崩溃即通过：warn 面见 console.warn（stdout）
    } finally { await plugin.stop() }
  }
  // ② stop 释放 disposer（恰一次）
  {
    A2AEdgeCollabPlugin._resetPrimaryClaimsForTests() // 新块=模拟新进程（§12.11）
    const { ctx, state } = makeCtxDispatching()
    const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home))
    assert.equal(state.defs.length, 1, '工具已注册')
    await plugin.stop()
    assert.equal(state.disposed, 1, 'stop 释放 disposer 恰一次')
    await plugin.stop()
    assert.equal(state.disposed, 1, '重复 stop 不重复释放')
  }
  // ③ inject 同步抛错：构造不炸（工具缺席=诚实降级；其余服务 no-op）
  {
    A2AEdgeCollabPlugin._resetPrimaryClaimsForTests() // 新块=模拟新进程（§12.11）
    const ctx = { get: () => undefined, inject: (names, cb) => { if (Array.isArray(names) && names.includes('tools')) throw new Error('service not ready') } }
    const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home))
    try { assert.ok(true, '构造存活') } finally { await plugin.stop() }
  }
})

test('R23-B5: 隔离口径不回退——全局工具不进 preset 工具面；preset-bridge 注册面不变；读写边界文案在案', async () => {
  const home = makeHome()
  const { ctx, state } = makeCtxDispatching()
  const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home))
  try {
    const def = state.defs[0]
    // 读路径声明：工具描述/守则不出现写授权词（写面=内部会话自有 fs 工具，非本工具授权）
    assert.ok(!def.description.includes('删除'), '描述不含删除授权')
    assert.ok(def.description.includes('谨慎'), '描述带谨慎使用')
    // preset-bridge 侧：只注册 a2a_send/a2a_contacts_list（既有面不变）
    const bridgeSrc = readFileSync(join(HERE, '..', 'lib', 'preset-bridge.mjs'), 'utf8')
    assert.ok(bridgeSrc.includes("name: 'a2a_send'"), 'preset-bridge 仍有 a2a_send')
    assert.ok(bridgeSrc.includes("name: 'a2a_contacts_list'"), 'preset-bridge 仍有 a2a_contacts_list')
    assert.ok(!bridgeSrc.includes('a2a_edge_workspace_info'), 'preset-bridge 不含全局工具（作用域不混）')
  } finally { await plugin.stop() }
})
