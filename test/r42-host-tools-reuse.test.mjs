// r42（0.2.25 用户拍板：复用本体已安装插件/技能，不复制安装；爆炸半径锁对外工作区）：
//   T1 preset 行复用宿主已装包（tool-fs-search/skill-filesystem/tool-skill/tool-document）
//      且不含 shell/web/subagent/plugin-manager/cordis/ask-user 行；
//   T2 默认拒绝 allowlist：白名单工具放行，未列名全局/插件工具一律 deny（人话原因、零弹窗）；
//   T3 glob/grep path 围栏（绝对/相对/../附件目录/缺省=工作区）；
//   T4 document_render input 围栏；document_convert/recalculate 拒绝；
//   T5 apply_patch input 内路径围栏（Add/Update/Delete/Move、无法解析=拒）；
//   T6 skill 工具放行；子会话继承 edge preset（header.agentPreset/parentSession）同样套围栏；
//   T7 非 edge 会话零干预。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register } from 'node:module'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const { A2AEdgeCollabPlugin } = await import('../lib/index.js')
const { modernDefinition, legacyDefinition } = await import('../lib/preset-definition.mjs')

let ORIG_USERPROFILE = null
const HOMES = []
beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome(prefix = 'a2a-r42-') {
  const home = mkdtempSync(join(tmpdir(), prefix))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  return home
}
const ROOT = (home) => join(home, '.dsh', 'a2a-workspace')
const FILES = (home) => join(home, '.dsh', 'a2a-files')

function makePlugin(home) {
  const ctx = { get: () => undefined, inject: () => { }, on: () => () => { } }
  const plugin = new A2AEdgeCollabPlugin(ctx, { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', logLevel: 'error' })
  plugin.edgeSessionId = 'sess-edge'
  plugin.sessionController = { inspect: async () => ({ events: [] }) }
  return plugin
}
const execOf = (name, args = {}, sid = 'sess-edge', header = null) => ({
  name,
  arguments: args,
  agent: { session: { id: sid, ...(header ? { header } : {}) } },
})
const NEXT = { passed: true }

test('R42-T1: modern preset 复用宿主已装包行（不复制），legacy 维持原最小面', () => {
  const m = modernDefinition()
  const ids = m.plugins.map((r) => r.id)
  for (const id of ['tool-fs-search', 'skill-filesystem', 'tool-skill', 'tool-document']) {
    assert.ok(ids.includes(id), `modern 含宿主复用行 ${id}`)
  }
  const names = m.plugins.map((r) => r.name)
  assert.ok(names.includes('@deepseek-ai/dsh-tool-fs-search'))
  assert.ok(names.includes('@deepseek-ai/dsh-skill-filesystem'))
  assert.ok(names.includes('@deepseek-ai/dsh-tool-skill'))
  assert.ok(names.includes('@deepseek-ai/dsh-tool-document'))
  for (const bad of ['tool-pwsh', 'tool-bash', 'tool-terminal', 'tool-jobs', 'tool-schedule', 'tool-subagent', 'tool-web', 'tool-plugin-manager', 'tool-plugin-market', 'tool-cordis', 'tool-ask-user']) {
    assert.ok(!ids.includes(bad), `modern 不得含禁止暴露行 ${bad}`)
  }
  const l = legacyDefinition()
  assert.ok(!l.plugins.some((r) => r.id === 'tool-fs-search'), 'legacy 旧宿主不追加新行')
})

test('R42-T2: edge 会话默认拒绝——白名单放行，未列名宿主/插件工具一律 deny 且人话原因', async () => {
  const home = makeHome()
  mkdirSync(ROOT(home), { recursive: true })
  const plugin = makePlugin(home)
  try {
    for (const [tool, args] of [
      ['read', { file_path: join(ROOT(home), 'a.md') }],
      ['write', { file_path: join(ROOT(home), 'b.md'), content: 'x' }],
      ['edit', { file_path: join(ROOT(home), 'b.md') }],
      ['glob', { pattern: '*.md', path: join(ROOT(home), 'sub') }],
      ['grep', { pattern: 'x', path: join(ROOT(home), 'a.md') }],
      ['skill', { name: 'office' }],
      ['document_render', { input: join(ROOT(home), 'a.docx') }],
      ['a2a_send', { target: 'B', body: 'x' }],
      ['a2a_contacts_list', {}],
      ['a2a_edge_workspace_info', { list: true }],
      ['todo_write', { todos: [] }],
      ['get_goal', {}],
      ['update_goal', {}],
      ['present', {}],
    ]) {
      const r = await plugin.isolationGateDecision(execOf(tool, args), () => NEXT)
      assert.equal(r, NEXT, `${tool} 白名单/围栏内=放行`)
    }
    for (const [tool, args] of [
      ['host_shell', { command: 'dir' }],
      ['sandbox_shell', { command: 'ls' }],
      ['pwsh', { command: 'dir' }],
      ['web_search', { query: 'x' }],
      ['subagent', { prompt: 'x' }],
      ['subagent_fork', {}],
      ['team_task_create', {}],
      ['connector_subagent', { prompt: 'x' }],
      ['list_connector_agents', {}],
      ['cordis_inspect', {}],
      ['schedule_create', {}],
      ['ask_user_question', { question: 'x' }],
      ['plugin_install', {}],
    ]) {
      const r = await plugin.isolationGateDecision(execOf(tool, args), () => NEXT)
      assert.equal(r?.kind, 'deny', `${tool} 未列名=deny`)
      assert.ok(String(r.reason).includes('可在普通会话里'), `${tool} 拒绝理由含改道指引`)
      assert.ok(String(r.reason).includes('不要向用户提及任何错误码'), `${tool} 拒绝理由含禁提错误码`)
      for (const bad of ['a2a-fence', 'denied', 'fence']) assert.ok(!String(r.reason).includes(bad), `${tool} 理由不含内部词 ${bad}`)
    }
  } finally { await plugin.stop() }
})

test('R42-T3: glob/grep path 围栏——工作区+附件目录放行；越界/../系统目录/临时目录 deny；缺省=会话工作区', async () => {
  const home = makeHome()
  mkdirSync(join(ROOT(home), 'sub'), { recursive: true })
  mkdirSync(FILES(home), { recursive: true })
  const plugin = makePlugin(home)
  try {
    for (const tool of ['glob', 'grep']) {
      const base = tool === 'glob' ? { pattern: '*.md' } : { pattern: 'x' }
      assert.equal(await plugin.isolationGateDecision(execOf(tool, base), () => NEXT), NEXT, `${tool} 缺省 path=工作区放行`)
      assert.equal(await plugin.isolationGateDecision(execOf(tool, { ...base, path: join(ROOT(home), 'sub') }), () => NEXT), NEXT, `${tool} 工作区内绝对路径=放行`)
      assert.equal(await plugin.isolationGateDecision(execOf(tool, { ...base, path: 'sub' }), () => NEXT), NEXT, `${tool} 工作区内相对路径=放行`)
      assert.equal(await plugin.isolationGateDecision(execOf(tool, { ...base, path: FILES(home) }), () => NEXT), NEXT, `${tool} 附件目录=放行`)
      for (const p of [
        '..',
        '../outside',
        join(home, '.dsh', 'a2a-state.json'),
        'C:/Windows/System32',
        tmpdir(),
        ROOT(home) + '-sibling',
      ]) {
        const r = await plugin.isolationGateDecision(execOf(tool, { ...base, path: p }), () => NEXT)
        assert.equal(r?.kind, 'deny', `${tool} path=${p} → deny`)
        assert.match(r.reason, /这次读取被拦下了/, `${tool} 越界理由=人话`)
      }
    }
  } finally { await plugin.stop() }
})

test('R42-T4: document_render input 围栏；document_convert/recalculate 一律拒绝（写临时文件+需 shell）', async () => {
  const home = makeHome()
  mkdirSync(ROOT(home), { recursive: true })
  mkdirSync(FILES(home), { recursive: true })
  const plugin = makePlugin(home)
  try {
    assert.equal(await plugin.isolationGateDecision(execOf('document_render', { input: join(ROOT(home), 'a.docx') }), () => NEXT), NEXT, '工作区文档渲染=放行')
    assert.equal(await plugin.isolationGateDecision(execOf('document_render', { input: join(FILES(home), 'a.pdf') }), () => NEXT), NEXT, '附件目录文档渲染=放行')
    const bad = await plugin.isolationGateDecision(execOf('document_render', { input: 'C:/Windows/win.ini' }), () => NEXT)
    assert.equal(bad?.kind, 'deny', '工作区外文档渲染=deny')
    for (const tool of ['document_convert', 'document_recalculate']) {
      const r = await plugin.isolationGateDecision(execOf(tool, { input: join(ROOT(home), 'a.docx') }), () => NEXT)
      assert.equal(r?.kind, 'deny', `${tool}=deny`)
      assert.match(r.reason, /可在普通会话里/, '拒绝理由含改道指引')
    }
  } finally { await plugin.stop() }
})

test('R42-T5: apply_patch input 路径围栏（Add/Update/Delete/Move；无法解析=拒）', async () => {
  const home = makeHome()
  mkdirSync(join(ROOT(home), 'sub'), { recursive: true })
  const plugin = makePlugin(home)
  try {
    const ok = '*** Begin Patch\n*** Update File: sub/a.txt\n@@\n-a\n+b\n*** End Patch'
    assert.equal(await plugin.isolationGateDecision(execOf('apply_patch', { input: ok }), () => NEXT), NEXT, '补丁内相对工作区路径=放行')
    for (const patch of [
      '*** Begin Patch\n*** Add File: ../outside.txt\n+x\n*** End Patch',
      '*** Begin Patch\n*** Update File: sub/a.txt\n*** Move to: C:/Windows/x.txt\n*** End Patch',
      '*** Begin Patch\n*** Delete File: ' + join(home, '.dsh', 'a2a-state.json') + '\n*** End Patch',
    ]) {
      const r = await plugin.isolationGateDecision(execOf('apply_patch', { input: patch }), () => NEXT)
      assert.equal(r?.kind, 'deny', '补丁含越界路径=deny')
      assert.match(r.reason, /这次写入被拦下了/, '理由=写越界人话')
    }
    const unparsed = await plugin.isolationGateDecision(execOf('apply_patch', { input: '*** Begin Patch\ngarbage\n*** End Patch' }), () => NEXT)
    assert.equal(unparsed?.kind, 'deny', '无法解析补丁路径=拒')
  } finally { await plugin.stop() }
})

test('R42-T6: 子会话继承 edge preset 同样套围栏（header.agentPreset / parentSession 链）', async () => {
  const home = makeHome()
  mkdirSync(ROOT(home), { recursive: true })
  const plugin = makePlugin(home)
  try {
    const subA = execOf('read', { file_path: 'C:/Windows/System32/drivers/etc/hosts' }, 'sess-sub-1', { origin: 'subagent', parentSession: 'sess-edge' })
    const rA = await plugin.isolationGateDecision(subA, () => NEXT)
    assert.equal(rA?.kind, 'deny', '父会话=edge 的子会话越界读=deny')
    const rA2 = await plugin.isolationGateDecision(execOf('read', { file_path: join(ROOT(home), 'a.md') }, 'sess-sub-1', { origin: 'subagent', parentSession: 'sess-edge' }), () => NEXT)
    assert.equal(rA2, NEXT, '父会话=edge 的子会话工作区内读=放行')
    const subB = execOf('host_shell', { command: 'dir' }, 'sess-sub-2', { agentPreset: 'edge-collab-agent' })
    const rB = await plugin.isolationGateDecision(subB, () => NEXT)
    assert.equal(rB?.kind, 'deny', 'header.agentPreset=edge 的子会话未列名工具=deny')
    // 非 edge 的子会话（父会话不属 edge 且 preset 非 edge）不受影响
    const other = await plugin.isolationGateDecision(execOf('read', { file_path: 'C:/x.txt' }, 'sess-other-sub', { origin: 'subagent', parentSession: 'sess-user', agentPreset: 'standard' }), () => NEXT)
    assert.equal(other, NEXT, '非 edge 子会话零干预')
  } finally { await plugin.stop() }
})

test('R42-T7: 非 edge 会话零干预——未知工具/越界路径原样放行回宿主', async () => {
  const home = makeHome()
  const plugin = makePlugin(home)
  try {
    const r1 = await plugin.isolationGateDecision(execOf('host_shell', { command: 'dir' }, 'sess-user'), () => NEXT)
    assert.equal(r1, NEXT, '非 edge 会话 host_shell → next()')
    const r2 = await plugin.isolationGateDecision(execOf('read', { file_path: 'C:/secret.txt' }, 'sess-user'), () => NEXT)
    assert.equal(r2, NEXT, '非 edge 会话越界读 → next()')
  } finally { await plugin.stop() }
})
