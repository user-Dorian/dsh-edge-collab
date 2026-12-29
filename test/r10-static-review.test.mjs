// 静态审查第 6 批修复回归（2026-12-30）：
//   P1 隔离自检构造顺序（默认 edgeServices 生产路径）+ 自身 row 口径；
//   P2 弃钉清 edge* pin 键（含遗留键），读回不复活；弃钉写失败不重置 create 频闸 + 结构化 warn；
//   P2 自愈 in-flight key 含 allowNamedCreate；presets.select 返回值校验；
//   P2 stop 打断 in-flight 自愈/ensure，await 后放弃写回/重钉。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const { A2AEdgeCollabPlugin, EDGE_PRESET_ID } = await import('../lib/index.js')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const HOMES = []
afterEach(() => {
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome(prefix = 'a2a-r10-') {
  const home = mkdtempSync(join(tmpdir(), prefix))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  return home
}

function readEventsAt(logDir) {
  const file = join(logDir, 'a2a.log')
  if (!existsSync(file)) return []
  const out = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* skip bad */ }
  }
  return out
}

function makePlugin(config = {}) {
  const home = makeHome()
  const cfg = {
    edgeServices: false, selfName: 'A', displayName: '对外智能体-A',
    workspaceRoot: join(home, 'ws'), logLevel: 'debug', approvalGate: 'off',
    ...config,
  }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  return { plugin, home, cfg, logDir: join(home, '.dsh', 'a2a-logs') }
}

function statePath(home) { return join(home, '.dsh', 'a2a-state.json') }
function writeState(home, obj) { writeFileSync(statePath(home), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A, ...obj })) }

function makeSc(plugin, { preset = 'standard', blank = true, onNamedCreate = null } = {}) {
  const state = { preset, blank, creates: [] }
  const sc = {
    state,
    list: async () => ({
      items: [{ sessionId: 'session-edge', cwd: plugin.workspaceRoot, blank: state.blank, projections: { values: { agentPreset: state.preset } } }],
    }),
    create: async (req) => {
      state.creates.push(req)
      if (typeof onNamedCreate === 'function') {
        const handled = await onNamedCreate(req, state)
        if (handled) return handled
      }
      if (req.sessionId === 'session-edge') {
        state.preset = EDGE_PRESET_ID
        return { sessionId: 'session-edge', agentPreset: EDGE_PRESET_ID }
      }
      state.preset = EDGE_PRESET_ID
      return { sessionId: 'session-new', agentPreset: EDGE_PRESET_ID }
    },
    rename: async (r) => ({ title: r.title }),
    inspect: async () => ({
      meta: {},
      events: state.blank ? [] : [{ type: 'turn/start', data: { turn: 1 } }],
      projections: { values: { agentPreset: state.preset } },
    }),
  }
  return sc
}

function makePresetApi(sc, { selectImpl = null } = {}) {
  const calls = []
  const agent = { id: 'session-edge', session: { id: 'session-edge' } }
  const presets = {
    select: async (a, p) => {
      calls.push({ agentId: a?.id ?? a?.session?.id ?? null, preset: p })
      if (typeof selectImpl === 'function') return selectImpl(a, p, calls.length)
      sc.state.preset = p
      return p
    },
  }
  const agents = { get: (sid) => String(sid) === 'session-edge' ? agent : undefined }
  return { presets, agents, calls, agent }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// ── P1-1：默认 edgeServices 生产构造路径：单实例默认布局零 warn + default debug ──
test('R10-P1-1: 生产构造（默认 edgeServices）默认单实例布局零隔离 warn + workspace_isolation_default debug', async () => {
  const home = makeHome()
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, { selfName: 'A', displayName: '对外智能体-A', logLevel: 'debug' })
  try {
    const ev = readEventsAt(join(home, '.dsh', 'a2a-logs'))
    assert.equal(ev.filter((e) => e.code === 'workspace_isolation_missing').length, 0, '默认单实例布局不得误报 workspace_isolation_missing')
    const def = ev.find((e) => e.code === 'workspace_isolation_default')
    assert.ok(def, '默认布局必须打 workspace_isolation_default debug 事件')
    assert.equal(def.status, 'default_layout')
    assert.equal(def.workspaceRoot, join(home, '.dsh', 'a2a-workspace'), '自检拿到的 workspaceRoot 为真实默认值（非 undefined）')
  } finally { await plugin.stop() }
})

// ── P1-2：默认生产构造 + 共享 registry 含别的实例 row → 正确 warn conflict ────
test('R10-P1-2: 生产构造共享默认 registry 含他实例 row → warn shared_default_root_conflict，无 default debug', async () => {
  const home = makeHome()
  const sharedDir = join(home, '.dsh', 'storages')
  mkdirSync(sharedDir, { recursive: true })
  writeFileSync(join(sharedDir, 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    tables: { workspaces: { 'ws-other': { path: 'D:/other-instance/a2a-workspace', title: '对外工作区', sessionIds: [] } } },
  }))
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, { selfName: 'A', displayName: '对外智能体-A', logLevel: 'debug' })
  try {
    const ev = readEventsAt(join(home, '.dsh', 'a2a-logs'))
    assert.ok(ev.some((e) => e.code === 'workspace_isolation_missing' && e.reason === 'shared_default_root_conflict'), '共享默认 root 有他实例 row → warn')
    assert.equal(ev.filter((e) => e.code === 'workspace_isolation_default').length, 0, '冲突时不打 default_layout')
  } finally { await plugin.stop() }
})

// ── P1-3：自身 row（当前 root / 账本旧 edgeWorkspace 遗留）不误报 ──────────────
test('R10-P1-3: 共享 registry 仅含本实例当前/旧 dataDir 遗留 row → 零 warn + default debug', async () => {
  const home = makeHome()
  const oldRoot = join(home, 'old-data', 'a2a-workspace')
  writeState(home, { edgeSessionId: null, edgeWorkspace: oldRoot })
  const sharedDir = join(home, '.dsh', 'storages')
  mkdirSync(sharedDir, { recursive: true })
  writeFileSync(join(sharedDir, 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    tables: {
      workspaces: {
        'ws-self-now': { path: join(home, '.dsh', 'a2a-workspace'), title: '对外工作区', sessionIds: [] },
        'ws-self-old': { path: oldRoot, title: '对外工作区', sessionIds: [] },
      },
    },
  }))
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, { selfName: 'A', displayName: '对外智能体-A', logLevel: 'debug' })
  try {
    const ev = readEventsAt(join(home, '.dsh', 'a2a-logs'))
    assert.equal(ev.filter((e) => e.code === 'workspace_isolation_missing').length, 0, '自身当前/旧 dataDir 遗留 row 不误伤单实例升级')
    assert.ok(ev.some((e) => e.code === 'workspace_isolation_default' && e.status === 'default_layout'), '记 default_layout debug')
  } finally { await plugin.stop() }
})

// ── P2-1：弃钉清 edge* pin 键（含废弃工作区锚键），读回不复活 ─────────────────
test('R10-P2-1: _discardEdgePin 清理 edgeSessionId/edgeWorkspaceId/edgeSessionCwd，弃钉后不复活', async () => {
  const { plugin, home } = makePlugin()
  try {
    writeFileSync(statePath(home), JSON.stringify({
      schemaVer: 1, selfDeviceId: DEV_A,
      edgeSessionId: 'session-legacy', edgeWorkspaceId: 'ws-legacy', edgeSessionCwd: 'D:/legacy',
      displayName: '对外智能体-A',
    }))
    plugin._lastReplySessionCreate = 999
    plugin._discardEdgePin('session-legacy', { source: 'memory', reason: 'legacy pin' })
    const raw = JSON.parse(readFileSync(statePath(home), 'utf8'))
    for (const k of ['edgeSessionId', 'edgeWorkspaceId', 'edgeSessionCwd']) {
      assert.equal(Object.prototype.hasOwnProperty.call(raw, k), false, `${k} 已清除`)
    }
    assert.equal(plugin.edgeSessionId, null)
    assert.equal(plugin._lastReplySessionCreate, 0, '成功弃钉重置频闸')
  } finally { await plugin.stop() }
})

// ── P2-2：弃钉账本写失败 → 结构化 warn + 不重置 create 频闸 ───────────────────
test('R10-P2-2: _discardEdgePin 账本不可写 → 打 session_discard_ledger_failed 且不重置 _lastReplySessionCreate', async () => {
  const { plugin, home, logDir } = makePlugin()
  const sfile = statePath(home)
  try {
    plugin.edgeSessionId = 'session-x'
    plugin._lastReplySessionCreate = 123456789
    plugin._rateDiagTicks = 2
    // 读得到 pin（有 edgeSessionId 需删除），但文件只读 → 写失败
    writeState(home, { edgeSessionId: 'session-x', displayName: '对外智能体-A' })
    chmodSync(sfile, 0o444)
    plugin._discardEdgePin('session-x', { source: 'memory', reason: 'stale' })
    assert.equal(plugin._lastReplySessionCreate, 123456789, '写失败不得重置 create 频闸')
    assert.equal(plugin._rateDiagTicks, 2, '写失败不重置诊断计数')
    assert.equal(plugin.edgeSessionId, 'session-x', '账本未清钉时保持内存 pin 一致')
    const ev = readEventsAt(logDir)
    const fail = ev.find((e) => e.code === 'session_discard_ledger_failed')
    assert.ok(fail, '记结构化 warn 事件')
    assert.equal(fail.level, 'warn')
    assert.equal(fail.status, 'ledger_write_failed')
    assert.equal(ev.filter((e) => e.code === 'session_isolation_discard').length, 0, '未清账不记 discard 成功')
  } finally {
    try { chmodSync(sfile, 0o666) } catch { /* ignore */ }
    await plugin.stop()
  }
})

// ── P2-3：in-flight key 含 allowNamedCreate，事件 select-only 不毒害 tick 完整自愈 ─
test('R10-P2-3: 事件路径 allowNamedCreate:false 与 tick 完整自愈并发不共享 in-flight，blank pin 走命名复用不弃钉', async () => {
  const { plugin, home, logDir } = makePlugin()
  const sc = makeSc(plugin, { preset: 'standard', blank: true })
  const firstSelect = deferred()
  const api = makePresetApi(sc, {
    selectImpl: async (a, p, n) => {
      if (n === 1) return firstSelect.promise // 事件路径挂起
      throw new Error('transient select failure') // tick 路径 select 失败
    },
  })
  plugin.sessionController = sc
  plugin.agentPresets = api.presets
  plugin.agents = api.agents
  plugin.edgeSessionId = 'session-edge'
  writeState(home, { edgeSessionId: 'session-edge', displayName: '对外智能体-A' })
  try {
    const pEvent = plugin._selfHealEdgePreset('session-edge', { source: 'event', allowNamedCreate: false, fromPreset: 'standard' })
    await sleep(20)
    const pTick = plugin._selfHealEdgePreset('session-edge', { source: 'ensure', allowNamedCreate: true, fromPreset: 'standard', cwd: plugin.workspaceRoot, blank: true })
    assert.notEqual(pEvent, pTick, '不同 allowNamedCreate 不得共享 in-flight Promise')
    const rTick = await pTick
    assert.equal(rTick.ok, true, 'tick 完整自愈成功（不被事件路径失败污染）')
    assert.equal(rTick.mode, 'session_create_reuse', 'tick 走命名复用保留同一 blank 会话')
    assert.equal(sc.state.creates.length, 1)
    assert.equal(sc.state.creates[0].sessionId, 'session-edge', '命名复用同 sessionId')
    firstSelect.reject(new Error('no live agent'))
    const rEvent = await pEvent
    assert.equal(rEvent.ok, false)
    const ev = readEventsAt(logDir)
    assert.equal(ev.filter((e) => e.code === 'session_isolation_discard').length, 0, '不得弃钉')
    assert.ok(ev.some((e) => e.code === 'edge_preset_selfheal' && e.mode === 'session_create_reuse' && e.status === 'restored'))
    assert.equal(api.calls.length, 2, '两条路径各自调用 presets.select')
  } finally { await plugin.stop() }
})

// ── P2-4：presets.select 返回非空且 ≠ EDGE_PRESET_ID → 不记成功，走兜底 ───────
test('R10-P2-4: presets.select 返回其它 preset → 判失败走命名复用兜底，不虚报 restored', async () => {
  const { plugin, logDir } = makePlugin()
  const sc = makeSc(plugin, { preset: 'standard', blank: true })
  const api = makePresetApi(sc, { selectImpl: async () => 'standard' })
  plugin.sessionController = sc
  plugin.agentPresets = api.presets
  plugin.agents = api.agents
  plugin.edgeSessionId = 'session-edge'
  try {
    const healed = await plugin._selfHealEdgePreset('session-edge', { source: 'ensure', fromPreset: 'standard', cwd: plugin.workspaceRoot, blank: true })
    assert.equal(healed.ok, true, '兜底命名复用成功')
    assert.equal(healed.mode, 'session_create_reuse', '不走 presets_select 假成功')
    const ev = readEventsAt(logDir)
    assert.ok(ev.some((e) => e.code === 'edge_preset_selfheal_failed' && e.status === 'preset_mismatch' && e.selectedPreset === 'standard'), '记 select 返回值不符失败')
    const restored = ev.filter((e) => e.code === 'edge_preset_selfheal' && e.status === 'restored')
    assert.equal(restored.length, 1)
    assert.equal(restored[0].mode, 'session_create_reuse', 'restored 事件只来自兜底复用')
    assert.equal(restored[0].selectedPreset, EDGE_PRESET_ID)
  } finally { await plugin.stop() }
})

// ── P2-5：select 返回 undefined 的保守处理（inspect 复核 / 复核不符 / 无复核）──
test('R10-P2-5: presets.select 返回 undefined → inspect 复核；不符或不可复核均判失败不虚报成功', async () => {
  // ① undefined + inspect 证实 edge → 成功
  {
    const { plugin } = makePlugin()
    const sc = makeSc(plugin, { preset: EDGE_PRESET_ID, blank: true })
    const api = makePresetApi(sc, { selectImpl: async () => undefined })
    plugin.sessionController = sc
    plugin.agentPresets = api.presets
    plugin.agents = api.agents
    plugin.edgeSessionId = 'session-edge'
    try {
      const r = await plugin._selfHealEdgePreset('session-edge', { source: 'event', allowNamedCreate: false, fromPreset: 'standard' })
      assert.equal(r.ok, true, 'inspect 复核确认 edge → 成功')
      assert.equal(r.mode, 'presets_select')
    } finally { await plugin.stop() }
  }
  // ② undefined + inspect 仍报 standard → 失败（不假成功）
  {
    const { plugin, logDir } = makePlugin()
    const sc = makeSc(plugin, { preset: 'standard', blank: true })
    const api = makePresetApi(sc, { selectImpl: async () => undefined })
    plugin.sessionController = sc
    plugin.agentPresets = api.presets
    plugin.agents = api.agents
    plugin.edgeSessionId = 'session-edge'
    try {
      const r = await plugin._selfHealEdgePreset('session-edge', { source: 'event', allowNamedCreate: false, fromPreset: 'standard' })
      assert.equal(r.ok, false, 'inspect 复核仍不符 → 判失败')
      const ev = readEventsAt(logDir)
      assert.ok(ev.some((e) => e.code === 'edge_preset_selfheal_failed' && e.status === 'preset_mismatch'), '记 preset_mismatch')
      assert.equal(ev.filter((e) => e.code === 'edge_preset_selfheal' && e.status === 'restored').length, 0, '不记 restored 假成功')
    } finally { await plugin.stop() }
  }
  // ③ undefined + 无 inspect → 保守判失败（unverified）
  {
    const { plugin, logDir } = makePlugin()
    const sc = makeSc(plugin, { preset: 'standard', blank: true })
    delete sc.inspect
    const api = makePresetApi(sc, { selectImpl: async () => undefined })
    plugin.sessionController = sc
    plugin.agentPresets = api.presets
    plugin.agents = api.agents
    plugin.edgeSessionId = 'session-edge'
    try {
      const r = await plugin._selfHealEdgePreset('session-edge', { source: 'event', allowNamedCreate: false, fromPreset: 'standard' })
      assert.equal(r.ok, false, '无复核依据 → 保守判失败')
      const ev = readEventsAt(logDir)
      assert.ok(ev.some((e) => e.code === 'edge_preset_selfheal_failed' && e.status === 'unverified'), '记 unverified')
      assert.equal(ev.filter((e) => e.code === 'edge_preset_selfheal' && e.status === 'restored').length, 0)
    } finally { await plugin.stop() }
  }
})

// ── P2-6：stop 打断 in-flight presets.select 自愈 → 不写回 restored/不弃钉 ────
test('R10-P2-6: stop 时 in-flight select 自愈返回后放弃成功写回、不弃钉不新建', async () => {
  const { plugin, home, logDir } = makePlugin()
  const sc = makeSc(plugin, { preset: 'standard', blank: true })
  const selectDef = deferred()
  const api = makePresetApi(sc, { selectImpl: async () => selectDef.promise })
  plugin.sessionController = sc
  plugin.agentPresets = api.presets
  plugin.agents = api.agents
  plugin.edgeSessionId = 'session-edge'
  writeState(home, { edgeSessionId: 'session-edge', displayName: '对外智能体-A' })
  const pending = plugin.ensureEdgeSession()
  assert.ok(await (async () => { for (let i = 0; i < 200 && api.calls.length === 0; i++) await sleep(5); return api.calls.length === 1 })(), '已发出 presets.select')
  await plugin.stop()
  selectDef.resolve(EDGE_PRESET_ID)
  const sid = await pending
  assert.equal(sid, null, 'stop 后 ensure 放弃返回会话')
  assert.equal(sc.state.creates.length, 0, '不起 create')
  const st = JSON.parse(readFileSync(statePath(home), 'utf8'))
  assert.equal(st.edgeSessionId, 'session-edge', '账本保持原 pin 不被改写')
  const ev = readEventsAt(logDir)
  assert.equal(ev.filter((e) => e.code === 'edge_preset_selfheal' && e.status === 'restored').length, 0, '不写回 restored')
  assert.equal(ev.filter((e) => e.code === 'session_isolation_discard').length, 0, 'stop 后不弃钉')
  assert.equal(ev.filter((e) => e.code === 'session_created').length, 0, '不新建')
})

// ── P2-7：stop 打断 in-flight 命名复用 create → 不记 restored/不重钉 ──────────
test('R10-P2-7: stop 时 in-flight 命名复用 create 返回后不记 restored、不重钉账本', async () => {
  const { plugin, home, logDir } = makePlugin()
  const createDef = deferred()
  const sc = makeSc(plugin, {
    preset: 'standard', blank: true,
    onNamedCreate: async (req) => createDef.promise,
  })
  plugin.sessionController = sc
  plugin.edgeSessionId = 'session-edge' // 无 preset API → 直接命名复用路径
  writeState(home, { edgeSessionId: 'session-edge', displayName: '对外智能体-A' })
  const pending = plugin.ensureEdgeSession()
  assert.ok(await (async () => { for (let i = 0; i < 200 && sc.state.creates.length === 0; i++) await sleep(5); return sc.state.creates.length === 1 })(), '已发出 sc.create')
  await plugin.stop()
  createDef.resolve({ sessionId: 'session-edge', agentPreset: EDGE_PRESET_ID })
  const sid = await pending
  assert.equal(sid, null, 'stop 后 ensure 放弃返回')
  const st = JSON.parse(readFileSync(statePath(home), 'utf8'))
  assert.equal(st.edgeSessionId, 'session-edge', '账本仍为原 pin')
  const ev = readEventsAt(logDir)
  assert.equal(ev.filter((e) => e.code === 'edge_preset_selfheal' && e.status === 'restored').length, 0, '不记 restored')
  assert.equal(ev.filter((e) => e.code === 'session_isolation_discard').length, 0, '不弃钉')
})

// ── P2-8：stop 后新发起的自愈立即返回 stopped ────────────────────────────────
test('R10-P2-8: stop 后再调用 _selfHealEdgePreset 直接返回 stopped，不再调宿主 API', async () => {
  const { plugin } = makePlugin()
  const sc = makeSc(plugin, { preset: 'standard', blank: true })
  const api = makePresetApi(sc)
  plugin.sessionController = sc
  plugin.agentPresets = api.presets
  plugin.agents = api.agents
  await plugin.stop()
  const r = await plugin._selfHealEdgePreset('session-edge', { source: 'event' })
  assert.equal(r.ok, false)
  assert.equal(r.stopped, true)
  assert.equal(api.calls.length, 0, 'stop 后不调 presets.select')
  assert.equal(sc.state.creates.length, 0, 'stop 后不调 create')
})
