// R9 裸装阻塞修复回归（2026-12-30）：
//   宿主 web UI 打开工作区会对唯一 blank 会话按默认 preset（standard）触发
//   session-controller reuseLive → presets.select，把置顶 edge 会话降级。
//   插件必须自愈选回 edge-collab-agent（保持同一 sessionId），不得弃钉+5min
//   锁死；仅真正不可恢复（非 blank/locked/宿主 API 不可用且无法命名复用）才
//   弃钉重建，并重置 create 频闸。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, EDGE_PRESET_ID } = await import('../lib/index.js')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let ORIG_USERPROFILE = null
const HOMES = []
beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'a2a-r9-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  return home
}

function readEvents(logDir) {
  const file = join(logDir, 'a2a.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}

function makePlugin(config = {}, ctx = { inject: () => {} }) {
  const home = makeHome()
  const cfg = {
    edgeServices: false, selfName: 'A', displayName: '对外智能体-A',
    workspaceRoot: join(home, 'ws'), logLevel: 'debug', approvalGate: 'off',
    ...config,
  }
  const plugin = new A2AEdgeCollabPlugin(ctx, cfg)
  const logDir = join(home, '.dsh', 'a2a-logs')
  return { plugin, home, cfg, logDir }
}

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

function makePresetApi(sc, { locked = false } = {}) {
  const calls = []
  const agent = { id: 'session-edge', session: { id: 'session-edge' } }
  const presets = {
    select: async (a, p) => {
      calls.push({ agentId: a?.id ?? a?.session?.id ?? null, preset: p })
      if (locked) {
        const err = new Error('This session has already started')
        err.code = 'agent-preset/locked'
        throw err
      }
      sc.state.preset = p
      return p
    },
  }
  const agents = { get: (sid) => String(sid) === 'session-edge' ? agent : undefined }
  return { presets, agents, calls, agent }
}

async function waitFor(fn, timeoutMs = 1200, stepMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return true
    await sleep(stepMs)
  }
  return false
}

// ── 1. 宿主把置顶 blank 会话 preset 重置为 standard → 自愈选回 edge，不弃钉 ──
test('R9-1: memory pin preset 被宿主改成 standard → agentPresets.select 自愈回到 edge，同 sessionId 不弃钉不锁死', async () => {
  const { plugin, logDir } = makePlugin()
  const sc = makeSc(plugin, { preset: 'standard', blank: true })
  const api = makePresetApi(sc)
  plugin.sessionController = sc
  plugin.agentPresets = api.presets
  plugin.agents = api.agents
  plugin.edgeSessionId = 'session-edge'
  plugin._lastReplySessionCreate = Date.now() // 即使 5min 频闸窗口内，自愈也不得被阻断
  try {
    const sid = await plugin.ensureEdgeSession()
    assert.equal(sid, 'session-edge', '保持同一置顶会话')
    assert.equal(api.calls.length, 1, '调用 presets.select 一次')
    assert.equal(api.calls[0].preset, EDGE_PRESET_ID, '目标=edge-collab-agent')
    assert.equal(sc.state.preset, EDGE_PRESET_ID, 'preset 已恢复')
    assert.equal(sc.state.creates.length, 0, '自愈不触发新建会话')
    const ev = readEvents(logDir)
    assert.equal(ev.filter((e) => e.code === 'session_isolation_discard').length, 0, '不弃钉')
    assert.equal(ev.filter((e) => e.code === 'edge_session_ensure_failed' && e.status === 'rate_limited').length, 0, '不 rate_limited')
    assert.ok(ev.some((e) => e.code === 'edge_preset_selfheal' && e.status === 'restored' && e.sessionId === 'session-edge' && e.mode === 'presets_select'), '记 edge_preset_selfheal')
  } finally { await plugin.stop() }
})

// ── 2. UI 启动路径：agent-preset/selected(standard) 事件 → 事件驱动自愈 ──────
test('R9-2: UI 启动触发 agent-preset/selected=standard 事件 → 插件事件驱动自愈，不丢 pin', async () => {
  const listeners = []
  const ctx = {
    inject: () => {},
    on: (name, fn) => { if (name === 'session/event') listeners.push(fn); return () => {} },
    get: (name) => name === 'agentPresets' ? api.presets : (name === 'agents' ? api.agents : undefined),
  }
  const { plugin, home, logDir } = makePlugin({}, ctx)
  const sc = makeSc(plugin, { preset: 'standard', blank: true })
  const api = makePresetApi(sc)
  plugin.sessionController = sc
  plugin.agentPresets = api.presets
  plugin.agents = api.agents
  plugin.edgeSessionId = 'session-edge'
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({
    schemaVer: 1, selfDeviceId: DEV_A, edgeSessionId: 'session-edge', displayName: '对外智能体-A',
  }))
  try {
    assert.ok(listeners.length >= 1, 'constructor 注册 session/event 监听')
    for (const fn of listeners) {
      fn(
        { id: 'session-edge', header: { cwd: plugin.workspaceRoot } },
        { type: 'agent-preset/selected', data: { agentPreset: 'standard' } },
      )
    }
    assert.ok(await waitFor(() => api.calls.length === 1), '事件触发 presets.select 自愈')
    assert.equal(api.calls[0].preset, EDGE_PRESET_ID)
    assert.equal(sc.state.preset, EDGE_PRESET_ID)
    const sid = await plugin.ensureEdgeSession()
    assert.equal(sid, 'session-edge', '仍复用同一置顶会话')
    const ev = readEvents(logDir)
    assert.equal(ev.filter((e) => e.code === 'session_isolation_discard').length, 0, '事件自愈不弃钉')
    assert.ok(ev.some((e) => e.code === 'edge_preset_selfheal' && e.source === 'event' && e.status === 'restored'))
    assert.ok(ev.some((e) => e.code === 'boot'))
  } finally { await plugin.stop() }
})

// ── 3. 无 agentPresets API 时退化为 sessionController 命名复用自愈 ─────────────
test('R9-3: 宿主 preset API 不可用 → 退化为 sessionController.create 命名复用自愈（同 id，不锁死）', async () => {
  const { plugin, logDir } = makePlugin()
  const sc = makeSc(plugin, { preset: 'standard', blank: true })
  plugin.sessionController = sc
  plugin.edgeSessionId = 'session-edge'
  plugin._lastReplySessionCreate = Date.now()
  try {
    const sid = await plugin.ensureEdgeSession()
    assert.equal(sid, 'session-edge', '命名复用保持同一 sessionId')
    assert.equal(sc.state.creates.length, 1, '走一次命名复用 create')
    assert.deepEqual(sc.state.creates[0], {
      sessionId: 'session-edge', cwd: plugin.workspaceRoot, agentPreset: EDGE_PRESET_ID,
    }, '命名复用携带 sessionId+cwd+edge preset')
    const ev = readEvents(logDir)
    assert.equal(ev.filter((e) => e.code === 'session_isolation_discard').length, 0, '自愈成功不弃钉')
    assert.equal(ev.filter((e) => e.status === 'rate_limited').length, 0, '自愈不被频闸阻断')
    assert.ok(ev.some((e) => e.code === 'edge_preset_selfheal' && e.mode === 'session_create_reuse' && e.status === 'restored'))
  } finally { await plugin.stop() }
})

// ── 4. 非 blank/locked 不可恢复 → 弃钉 + 重置频闸 + 立即建新（不 rate_limited）──
test('R9-4: 会话已开始（locked）不可原地恢复 → 弃钉重建并重置 create 频闸', async () => {
  const { plugin, logDir } = makePlugin()
  const sc = makeSc(plugin, { preset: 'standard', blank: false })
  const api = makePresetApi(sc, { locked: true })
  plugin.sessionController = sc
  plugin.agentPresets = api.presets
  plugin.agents = api.agents
  plugin.edgeSessionId = 'session-edge'
  plugin._lastReplySessionCreate = Date.now() // 模拟窗口内刚建过会话
  try {
    const sid = await plugin.ensureEdgeSession()
    assert.equal(sid, 'session-new', '弃钉后立即新建（频闸已重置）')
    assert.equal(api.calls.length, 1, '先尝试一次自愈')
    const ev = readEvents(logDir)
    assert.ok(ev.some((e) => e.code === 'edge_preset_selfheal_failed' && e.status === 'locked'), '记自愈失败 locked')
    const disc = ev.find((e) => e.code === 'session_isolation_discard' && e.source === 'memory')
    assert.ok(disc, '不可恢复才弃钉')
    assert.equal(disc.preset, 'standard')
    assert.equal(ev.filter((e) => e.status === 'rate_limited').length, 0, '弃钉重置频闸 → 不 rate_limited')
    assert.equal(sc.state.creates.length, 1, '新建一次')
    assert.equal(sc.state.creates[0].agentPreset, EDGE_PRESET_ID, '新会话带 edge preset')
    const st = JSON.parse(readFileSync(join(process.env.USERPROFILE, '.dsh', 'a2a-state.json'), 'utf8'))
    assert.equal(st.edgeSessionId, 'session-new', '账本重钉新会话')
  } finally { await plugin.stop() }
})

// ── 5. 重启后 ledger pin 路径：pin preset 为 standard → 自愈恢复同一会话 ────────
test('R9-5: 重启后 ledger pin 为 standard → 自愈选回 edge，保持同一 sessionId 不弃账本钉', async () => {
  const { plugin, home, logDir } = makePlugin()
  const sc = makeSc(plugin, { preset: 'standard', blank: true })
  const api = makePresetApi(sc)
  plugin.sessionController = sc
  plugin.agentPresets = api.presets
  plugin.agents = api.agents
  plugin.edgeSessionId = null // 模拟重启：仅账本有 pin
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({
    schemaVer: 1, selfDeviceId: DEV_A, edgeSessionId: 'session-edge', displayName: '对外智能体-A',
  }))
  try {
    const sid = await plugin.ensureEdgeSession()
    assert.equal(sid, 'session-edge', '同一账本 pin 会话自愈复用')
    assert.equal(api.calls.length, 1)
    assert.equal(api.calls[0].preset, EDGE_PRESET_ID)
    assert.equal(sc.state.creates.length, 0, '不新建会话')
    const ev = readEvents(logDir)
    assert.equal(ev.filter((e) => e.code === 'session_isolation_discard').length, 0, 'ledger 路径不弃钉')
    assert.ok(ev.some((e) => e.code === 'edge_preset_selfheal' && e.source === 'ledger' && e.status === 'restored'))
    const st = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-state.json'), 'utf8'))
    assert.equal(st.edgeSessionId, 'session-edge', '账本 pin 仍保持')
  } finally { await plugin.stop() }
})
