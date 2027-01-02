// 方案 A 兼容性回归（2026-12-30）：edge-collab-agent 运行时 preset 自适应注册。
//   - 新宿主（agentPresets.register：CLI 0.2.1-rc.5 / Desktop 2.0.18+ / NEXT 0.3.0-rc.3）：
//     register(modernDefinition) 形状正确、await _presetReady 后 create 才执行、stop 释放 disposer；
//   - 旧宿主（仅 resolve/list，无 register：Desktop 2.0.4 / dsh 0.1.2-alpha.1）：
//     幂等原子写 $DSH_HOME/.agent-presets/edge-collab-agent/{preset.yml,agent.cordis.yml}，
//     legacy persona 用 text、无 present、tool-fs 不带开关；
//   - 两路皆不可用 / register 失败：显式 error 日志（preset_api_unavailable / preset_register_failed）；
//   - host_capabilities 启动事件；
//   - 旧宿主下 _selfHealEdgePreset 仍工作（select 存在）。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, EDGE_PRESET_ID } = await import('../lib/index.js')
const { modernDefinition, legacyDefinition, legacyPresetFiles } = await import('../lib/preset-definition.mjs')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let ORIG_USERPROFILE = null
const HOMES = []
beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE; A2AEdgeCollabPlugin?._resetPrimaryClaimsForTests?.() })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome(prefix = 'a2a-ada-') {
  const home = mkdtempSync(join(tmpdir(), prefix))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  return home
}

function cfgFor(home, extra = {}) {
  return {
    edgeServices: false, selfName: 'A', displayName: '对外智能体-A',
    workspaceRoot: join(home, 'ws'), logLevel: 'debug', approvalGate: 'off',
    ...extra,
  }
}

function readEvents(logDir) {
  const file = join(logDir, 'a2a.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}

function makeSc(plugin, { preset = 'standard', blank = true } = {}) {
  const state = { preset, blank, creates: [], items: [] }
  const sc = {
    state,
    list: async () => ({ items: state.items }),
    create: async (req) => {
      state.creates.push(req)
      state.preset = req.agentPreset ?? state.preset
      return { sessionId: req.sessionId ?? 'session-new', agentPreset: state.preset }
    },
    rename: async (r) => ({ title: r.title }),
    inspect: async () => ({
      meta: {},
      events: state.blank ? [] : [{ type: 'turn/start' }],
      projections: { values: { agentPreset: state.preset } },
    }),
  }
  return sc
}

async function waitFor(fn, timeoutMs = 1500, stepMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return true
    await sleep(stepMs)
  }
  return false
}

// ── 1. 新宿主：register 被调用、modern 定义形状正确、stop 释放 disposer ─────

test('ADAPT-1: 新宿主 agentPresets.register——modern 定义形状正确（含 present/tool-fs 开关/bridge）且 stop 释放 disposer', async () => {
  const home = makeHome()
  const regs = []
  let disposeCalls = 0
  const api = {
    register: async (def) => { regs.push(def); return async () => { disposeCalls += 1 } },
  }
  const ctx = {
    get: (name) => name === 'agentPresets' ? api : (name === 'sidebarRight' ? { openTab() {} } : undefined),
    inject: () => {},
  }
  const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home))
  try {
    const info = await plugin._presetReady
    assert.equal(regs.length, 1, 'register 恰调用一次')
    const def = regs[0]
    assert.equal(def.id, EDGE_PRESET_ID)
    assert.equal(def.id, 'edge-collab-agent')
    assert.equal(def.order, 5)
    const ids = def.plugins.map((r) => r.id)
    assert.deepEqual(ids, [
      'persona', 'agent-instructions', 'time-context', 'edge-collab-bridge', 'tool-fs',
      'tool-fs-search', 'skill-filesystem', 'tool-skill', 'tool-document',
      'command-goal', 'tool-goal', 'planning', 'compaction', 'tool-todo', 'present',
    ], 'modern plugins 顺序/成员=旧静态行+0.2.25 复用宿主已装技能/搜索/文档工具行（不复制安装）')
    const persona = def.plugins.find((r) => r.id === 'persona')
    assert.ok(persona.config.prefix && !persona.config.text, 'modern persona 用 prefix')
    assert.match(persona.config.prefix, /必须调用工具 a2a_send/)
    assert.match(persona.config.prefix, /禁止向用户提问/)
    const fs = def.plugins.find((r) => r.id === 'tool-fs')
    assert.deepEqual(fs.config, { read: true, readImage: true, write: true, edit: true })
    const plan = def.plugins.find((r) => r.id === 'planning')
    assert.equal(plan.group, true)
    assert.deepEqual(plan.isolate, { planMode: true })
    assert.equal(plan.config[0].id, 'plan-mode')
    assert.match(plan.config[0].config.section, /Stay in plan mode/)
    const comp = def.plugins.find((r) => r.id === 'compaction')
    assert.deepEqual(comp.isolate, { compaction: true, toolResultPruner: true })
    assert.deepEqual(comp.config.map((r) => r.id), ['compaction-basic', 'command-compact', 'tool-result-pruner'])
    const todo = def.plugins.find((r) => r.id === 'tool-todo')
    assert.deepEqual(todo.config, { allowParallelInProgress: true })
    assert.equal(info.mode, 'register')
    assert.equal(info.ok, true)
    assert.equal(info.status, 'registered')
    assert.equal(info.api.register, true)
    // host_capabilities 启动事件（debug 级落文件）
    const ev = readEvents(join(home, '.dsh', 'a2a-logs'))
    const caps = ev.find((e) => e.code === 'host_capabilities')
    assert.ok(caps, 'host_capabilities 已记录')
    assert.equal(caps.level, 'debug')
    assert.equal(caps.presetMode, 'register')
    assert.equal(caps.presetOk, true)
    assert.equal(caps.presetApiRegister, true)
    assert.equal(caps.sidebarRight, true, 'ctx.get(sidebarRight) 探测为真')
    assert.ok(Object.prototype.hasOwnProperty.call(caps, 'dshToolsVersion'), '记录 dsh-tools 版本探测字段')
    assert.equal(ev.filter((e) => e.code === 'preset_api_unavailable').length, 0)
  } finally {
    await plugin.stop()
  }
  assert.equal(disposeCalls, 1, 'stop() 调用 register disposer')
})

test('ADAPT-2: 新宿主 await _presetReady——register 未落定前 ensureEdgeSession 不 create；落定后才带 edge preset create', async () => {
  const home = makeHome()
  let releaseRegister = null
  let registerCalled = 0
  const api = {
    register: (def) => {
      registerCalled += 1
      return new Promise((resolve) => {
        releaseRegister = () => resolve(async () => {})
      })
    },
  }
  const ctx = { get: (name) => name === 'agentPresets' ? api : undefined, inject: () => {} }
  const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home))
  const sc = makeSc(plugin)
  plugin.sessionController = sc
  try {
    assert.ok(await waitFor(() => registerCalled === 1), '构造后异步发起 register')
    const pending = plugin.ensureEdgeSession()
    await sleep(40)
    assert.equal(sc.state.creates.length, 0, 'register 未 resolve 前不 create')
    releaseRegister()
    const sid = await pending
    assert.equal(sid, 'session-new')
    assert.equal(sc.state.creates.length, 1)
    assert.deepEqual(sc.state.creates[0], { cwd: plugin.workspaceRoot, agentPreset: EDGE_PRESET_ID }, 'create 带 edge-collab-agent preset')
  } finally { await plugin.stop() }
})

test('ADAPT-3: 新宿主重复 register（Duplicate）幂等——不记 preset_register_failed', async () => {
  const home = makeHome()
  const api = {
    register: async () => { throw new Error('Duplicate agent preset: edge-collab-agent') },
  }
  const ctx = { get: (name) => name === 'agentPresets' ? api : undefined, inject: () => {} }
  const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home))
  try {
    const info = await plugin._presetReady
    assert.equal(info.mode, 'register')
    assert.equal(info.ok, true)
    assert.equal(info.status, 'already_present')
    const ev = readEvents(join(home, '.dsh', 'a2a-logs'))
    assert.equal(ev.filter((e) => e.code === 'preset_register_failed').length, 0, '重复注册按幂等处理')
  } finally { await plugin.stop() }
})

// ── 2. 旧宿主：仅 resolve/list → 文件式 legacy preset 幂等原子写 ──────────────

function makeLegacyHost(dshHome, { resolveDelayMs = 0, resolveHook = null } = {}) {
  const calls = { resolve: [], list: 0, select: [] }
  const api = {
    resolve: async (id) => {
      calls.resolve.push(id)
      if (resolveDelayMs > 0) await sleep(resolveDelayMs)
      if (typeof resolveHook === 'function') return await resolveHook(id)
      const path = join(dshHome, '.agent-presets', id, 'agent.cordis.yml')
      if (id !== EDGE_PRESET_ID || !existsSync(path)) throw new Error(`Unknown agent preset: ${id}`)
      return { id, path, trust: 'user' }
    },
    list: async () => {
      calls.list += 1
      const dir = join(dshHome, '.agent-presets', EDGE_PRESET_ID)
      return existsSync(join(dir, 'agent.cordis.yml')) ? [{ id: EDGE_PRESET_ID, trust: 'user' }] : []
    },
    select: async (agent, preset) => { calls.select.push({ agentId: agent?.id, preset }); return preset },
  }
  return { api, calls }
}

test('ADAPT-4: 旧宿主（无 register，有 resolve/list）→ 写 $DSH_HOME/.agent-presets 文件式 preset，内容完整且幂等', async () => {
  const home = makeHome()
  const dshHome = join(home, 'dsh-home')
  process.env.DSH_HOME = dshHome
  const { api, calls } = makeLegacyHost(dshHome)
  const ctx = { get: (name) => name === 'agentPresets' ? api : undefined, inject: () => {} }
  const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home))
  try {
    const info = await plugin._presetReady
    assert.equal(info.mode, 'file')
    assert.equal(info.ok, true)
    assert.equal(info.status, 'written')
    assert.equal(info.verified, true, '写后 resolve 复核通过')
    assert.deepEqual(calls.resolve, [EDGE_PRESET_ID], 'resolve 以 edge-collab-agent 复核')
    const dir = join(dshHome, '.agent-presets', 'edge-collab-agent')
    const files = readdirSync(dir).sort()
    assert.deepEqual(files, ['agent.cordis.yml', 'preset.yml'], '只落两个目标文件（无残留临时文件）')
    const cordis = readFileSync(join(dir, 'agent.cordis.yml'), 'utf8')
    const meta = readFileSync(join(dir, 'preset.yml'), 'utf8')
    const tpl = legacyPresetFiles()
    assert.equal(cordis, tpl['agent.cordis.yml'], 'agent.cordis.yml 与模板逐字节一致')
    assert.equal(meta, tpl['preset.yml'], 'preset.yml 与模板逐字节一致')
    assert.match(meta, /^order: 5$/m)
    // legacy 包形状断言（0.1.2 源码核实）
    assert.match(cordis, /- id: persona\s*\n\s+name: '@deepseek-ai\/dsh-persona'\s*\n\s+config:\s*\n\s+text: >-/m, 'persona 用 text')
    assert.ok(!/^\s+prefix:/m.test(cordis), 'persona 不使用现代 prefix')
    assert.ok(!/^\s*- id: present\s*$/m.test(cordis), '不含 0.1.2 缺失的 present 包')
    assert.ok(!/^\s*- id: tool-ask-user\s*$/m.test(cordis), '不含交互型 tool-ask-user')
    const fsStart = cordis.indexOf('- id: tool-fs')
    const fsBlock = cordis.slice(fsStart, cordis.indexOf('- id: command-goal', fsStart))
    assert.ok(!/read:|readImage|write:|edit:/.test(fsBlock), 'tool-fs 不带 0.1.2 不认的开关')
    for (const id of ['agent-instructions', 'time-context', 'edge-collab-bridge', 'tool-fs', 'command-goal', 'tool-goal', 'planning', 'compaction', 'tool-todo']) {
      assert.match(cordis, new RegExp(`- id: ${id}`), `legacy 含 ${id}`)
    }
    assert.match(cordis, /@local\/dsh-edge-collab\/preset-bridge/)
    assert.match(cordis, /必须调用工具 a2a_send/)
    // 旧宿主没有 sidebar-right 包/服务 → host_capabilities 记 false
    const ev = readEvents(join(dshHome, 'a2a-logs'))
    const caps = ev.find((e) => e.code === 'host_capabilities')
    assert.ok(caps)
    assert.equal(caps.presetMode, 'file')
    assert.equal(caps.presetOk, true)
    assert.equal(caps.presetApiRegister, false)
    assert.equal(caps.presetApiResolve, true)
    assert.equal(caps.sidebarRight, false)
  } finally { await plugin.stop() }

  // 幂等：第二个实例读到一致内容 → up_to_date，不重写、不重复写日志。
  const { api: api2 } = makeLegacyHost(dshHome)
  const ctx2 = { get: (name) => name === 'agentPresets' ? api2 : undefined, inject: () => {} }
  A2AEdgeCollabPlugin._resetPrimaryClaimsForTests() // 模拟进程重启（§12.11 幂等复检）
  const plugin2 = new A2AEdgeCollabPlugin(ctx2, cfgFor(home))
  try {
    const info2 = await plugin2._presetReady
    assert.equal(info2.mode, 'file')
    assert.equal(info2.ok, true)
    assert.equal(info2.status, 'up_to_date')
    assert.deepEqual(info2.wrote, [])
    const ev2 = readEvents(join(dshHome, 'a2a-logs'))
    assert.equal(ev2.filter((e) => e.code === 'preset_file_written').length, 1, '幂等实例不重复写文件')
  } finally { await plugin2.stop() }
})

test('ADAPT-5: 旧宿主 ensureThreadSession 等 _presetReady——文件写完+resolve 落定前不 create', async () => {
  const home = makeHome()
  const dshHome = join(home, 'dsh-home')
  process.env.DSH_HOME = dshHome
  const { api } = makeLegacyHost(dshHome, { resolveDelayMs: 60 })
  const ctx = { get: (name) => name === 'agentPresets' ? api : undefined, inject: () => {} }
  const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home))
  const sc = makeSc(plugin)
  plugin.sessionController = sc
  try {
    const p = plugin.ensureThreadSession('t-adapt-5', { peerName: '小北', subject: '兼容性' })
    await sleep(15)
    assert.equal(sc.state.creates.length, 0, 'preset 未就绪前不 create 线程会话')
    const sid = await p
    assert.equal(sid, 'session-new')
    assert.equal(sc.state.creates.length, 1)
    assert.equal(sc.state.creates[0].agentPreset, EDGE_PRESET_ID)
    assert.ok(existsSync(join(dshHome, '.agent-presets', EDGE_PRESET_ID, 'agent.cordis.yml')), 'create 前文件已落盘')
  } finally { await plugin.stop() }
})

test('ADAPT-6: 旧宿主 _selfHealEdgePreset 仍工作——agentPresets.select 选回 edge-collab-agent', async () => {
  const home = makeHome()
  const dshHome = join(home, 'dsh-home')
  process.env.DSH_HOME = dshHome
  const { api, calls } = makeLegacyHost(dshHome)
  const agent = { id: 'session-edge', session: { id: 'session-edge' } }
  const agents = { get: (sid) => String(sid) === 'session-edge' ? agent : undefined }
  const ctx = {
    get: (name) => name === 'agentPresets' ? api : (name === 'agents' ? agents : undefined),
    inject: () => {},
  }
  const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home))
  const sc = makeSc(plugin, { preset: 'standard', blank: true })
  sc.state.items = [{ sessionId: 'session-edge', cwd: plugin.workspaceRoot, blank: true, projections: { values: { agentPreset: 'standard' } } }]
  // select 回落更新 sc.state.preset（旧宿主 select 语义）
  const origSelect = api.select
  api.select = async (a, p) => { const r = await origSelect(a, p); sc.state.preset = p; return r }
  plugin.sessionController = sc
  try {
    await plugin._presetReady
    const healed = await plugin._selfHealEdgePreset('session-edge', { fromPreset: 'standard', source: 'adaptive-test', cwd: plugin.workspaceRoot })
    assert.equal(healed.ok, true, '旧宿主 select 自愈成功')
    assert.equal(healed.mode, 'presets_select')
    assert.equal(calls.select.length, 1)
    assert.deepEqual(calls.select[0], { agentId: 'session-edge', preset: EDGE_PRESET_ID })
    assert.equal(sc.state.preset, EDGE_PRESET_ID)
  } finally { await plugin.stop() }
})

// ── 3. 失败路径：显式 error，不假装成功 ────────────────────────────────────────

test('ADAPT-7: 两路皆不可用（agentPresets 缺失）→ 记 error preset_api_unavailable，host_capabilities presetMode=none', async () => {
  const home = makeHome()
  const ctx = { get: () => undefined, inject: () => {} }
  const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home, { presetProbeTimeoutMs: 10 }))
  try {
    const info = await plugin._presetReady
    assert.equal(info.mode, 'none')
    assert.equal(info.ok, false)
    assert.equal(info.status, 'unavailable')
    const ev = readEvents(join(home, '.dsh', 'a2a-logs'))
    const err = ev.find((e) => e.code === 'preset_api_unavailable')
    assert.ok(err, '显式记录 preset_api_unavailable')
    assert.equal(err.level, 'error')
    assert.equal(err.ok, false)
    assert.equal(err.presetId, EDGE_PRESET_ID)
    const caps = ev.find((e) => e.code === 'host_capabilities')
    assert.ok(caps)
    assert.equal(caps.presetMode, 'none')
    assert.equal(caps.presetOk, false)
  } finally { await plugin.stop() }
})

test('ADAPT-8: register 抛非重复错误 → 不静默，记 error preset_register_failed，info.ok=false', async () => {
  const home = makeHome()
  const api = { register: async () => { throw new Error('mount boom: bridge failed') } }
  const ctx = { get: (name) => name === 'agentPresets' ? api : undefined, inject: () => {} }
  const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home))
  try {
    const info = await plugin._presetReady
    assert.equal(info.mode, 'register')
    assert.equal(info.ok, false)
    assert.equal(info.status, 'register_failed')
    assert.match(info.reason, /mount boom/)
    const ev = readEvents(join(home, '.dsh', 'a2a-logs'))
    const err = ev.find((e) => e.code === 'preset_register_failed')
    assert.ok(err, '显式记录 preset_register_failed')
    assert.equal(err.level, 'error')
    assert.match(String(err.reason), /mount boom/)
    assert.equal(ev.find((e) => e.code === 'preset_api_unavailable'), undefined)
  } finally { await plugin.stop() }
})

test('ADAPT-9: 旧宿主文件写失败 → 记 error preset_file_write_failed，不静默成功', async () => {
  const home = makeHome()
  // DSH_HOME 指向一个普通文件，mkdir 必失败（跨平台确定性）
  const blocker = join(home, 'dsh-blocker-file')
  writeFileSync(blocker, 'not a dir')
  process.env.DSH_HOME = blocker
  const logDir = join(home, 'logs')
  const { api } = makeLegacyHost(blocker)
  const ctx = { get: (name) => name === 'agentPresets' ? api : undefined, inject: () => {} }
  const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home, { logDir }))
  try {
    const info = await plugin._presetReady
    assert.equal(info.mode, 'file')
    assert.equal(info.ok, false)
    assert.equal(info.status, 'write_failed')
    const ev = readEvents(logDir)
    const err = ev.find((e) => e.code === 'preset_file_write_failed')
    assert.ok(err, '显式记录 preset_file_write_failed')
    assert.equal(err.level, 'error')
    assert.equal(err.ok, false)
  } finally { await plugin.stop() }
})

test('ADAPT-10: 旧宿主 resolve 复核报 broken → 记 error preset_file_verify_failed（不虚报成功）', async () => {
  const home = makeHome()
  const dshHome = join(home, 'dsh-home')
  process.env.DSH_HOME = dshHome
  const { api } = makeLegacyHost(dshHome, {
    resolveHook: (id) => ({ id, broken: 'row "edge-collab-bridge" names a plugin that cannot be resolved: @local/dsh-edge-collab/preset-bridge' }),
  })
  const ctx = { get: (name) => name === 'agentPresets' ? api : undefined, inject: () => {} }
  const plugin = new A2AEdgeCollabPlugin(ctx, cfgFor(home))
  try {
    const info = await plugin._presetReady
    assert.equal(info.mode, 'file')
    assert.equal(info.ok, false)
    assert.equal(info.status, 'broken')
    const ev = readEvents(join(dshHome, 'a2a-logs'))
    const err = ev.find((e) => e.code === 'preset_file_verify_failed')
    assert.ok(err, '显式记录 preset_file_verify_failed')
    assert.equal(err.level, 'error')
    assert.match(String(err.reason), /preset-bridge/)
  } finally { await plugin.stop() }
})

test('ADAPT-11: modern/legacy 定义纯数据一致性——modern 保留 present 且 persona 为 prefix；legacy persona 为 text', () => {
  const m = modernDefinition()
  const l = legacyDefinition()
  assert.equal(m.id, l.id)
  assert.equal(m.order, l.order)
  assert.ok(m.plugins.some((r) => r.id === 'present'))
  assert.ok(!l.plugins.some((r) => r.id === 'present'))
  assert.equal(m.plugins.find((r) => r.id === 'persona').config.prefix, l.plugins.find((r) => r.id === 'persona').config.text)
  assert.ok(m.plugins.length === l.plugins.length + 5, 'modern 比 legacy 多 present + 4 行宿主复用（tool-fs-search/skill-filesystem/tool-skill/tool-document）')
})
