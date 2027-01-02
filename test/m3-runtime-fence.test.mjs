// M3 阶段 A：本地运行时装配与围栏纯逻辑测试
// 覆盖：默认 profile 装配 = 0.2.25 gold；能力停用/启用影响 preset 行与工具白名单；
//      工具策略（默认拒绝+白名单、路径围栏、父/子会话继承、升级/弹窗/结果回报写保护硬拒）；
//      本地/云运行时同接口（云返回明确未实现错误）；多 profile 独立装配；preset-definition 薄适配开关。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { legacyDefaults } = await import('../lib/modules/m2-profile-defaults.mjs')
const { modernDefinition: pdModern, legacyDefinition: pdLegacy, EDGE_PERSONA_TEXT: PD_PERSONA, EDGE_PRESET_ID } = await import('../lib/preset-definition.mjs')
const {
  modernDefinitionFor, legacyDefinitionFor, defaultModernDefinition, defaultLegacyDefinition,
  disabledRowIds, toolsOfDisabledRows, rowIdForSourceId, buildPresetContext,
} = await import('../lib/modules/m3-preset-from-profile.mjs')
const {
  DEFAULT_ALLOWED_TOOLS, DOCUMENT_BLOCKED_TOOLS, POPUP_PRONE_TOOL_RE,
  DENY_MESSAGES, pathContainmentVerdict, fenceAbsPath, patchTargetsFromInput,
  isEdgeScopeSession, normalizeToolPolicy, evaluateToolPolicy, runPolicyGate, summarizeToolPolicy,
} = await import('../lib/modules/m3-tool-policy.mjs')
const {
  LocalRuntimeBackend, CloudRuntimeBackend, RuntimeAssembler, createRuntimeAssembler,
  assembleLocalRuntime, assembleLegacyDefault,
} = await import('../lib/modules/m3-runtime-local.mjs')
const { resolveForProfile } = await import('../lib/modules/m1-capability-registry.mjs')

let HOMES = []
const OLD_ENV_FLAG = process.env.A2A_PROFILE_RUNTIME
beforeEach(() => { HOMES = [] })
afterEach(() => {
  if (OLD_ENV_FLAG === undefined) delete process.env.A2A_PROFILE_RUNTIME
  else process.env.A2A_PROFILE_RUNTIME = OLD_ENV_FLAG
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})

function makeEnv() {
  const home = mkdtempSync(join(tmpdir(), 'a2a-m3-'))
  HOMES.push(home)
  mkdirSync(join(home, '.dsh'), { recursive: true })
  const opts = { home, env: {}, now: Date.UTC(2027, 0, 1) }
  const { profile } = legacyDefaults(opts)
  const ws = profile.workspaceRoot
  const files = join(home, '.dsh', 'a2a-data', 'a2a-files')
  mkdirSync(join(ws, 'sub'), { recursive: true })
  mkdirSync(files, { recursive: true })
  return { home, opts, profile, ws, files }
}

const entryFor = (over = {}) => ({
  sourceId: 'plugin:@deepseek-ai/dsh-tool-fs-search', kind: 'plugin', name: 'tool-fs-search',
  package: { name: '@deepseek-ai/dsh-tool-fs-search', version: '1.0.0' }, hash: 'sha256:' + 'a'.repeat(64),
  provides: { tools: ['glob', 'grep'], skills: [], ui: false },
  executionSides: { ui: 'none', runtime: 'required', skillOnly: false },
  requires: { runtime: ['local', 'cloud-sandbox'] }, configSchema: { type: 'object', properties: {} },
  dataDirs: [], state: 'installed', compatibility: { local: 'ok' },
  ...over,
})

// ── T1 preset 装配 gold 等价 ────────────────────────────────────────────────
test('M3-T1: 默认 profile 装配 modern/legacy = 0.2.25 gold；preset-definition 薄适配默认原样', () => {
  const { profile } = makeEnv()
  const goldM = defaultModernDefinition()
  const goldL = defaultLegacyDefinition()
  assert.deepEqual(modernDefinitionFor(profile, { enabledSources: [], tools: [], skills: [] }), goldM)
  assert.deepEqual(legacyDefinitionFor(profile), goldL)
  assert.deepEqual(pdModern(), goldM)
  assert.deepEqual(pdLegacy(), goldL)
  assert.equal(goldM.id, EDGE_PRESET_ID)
  assert.equal(goldM.plugins.find((r) => r.id === 'persona').config.prefix, PD_PERSONA)
  assert.ok(goldL.plugins.some((r) => r.id === 'tool-fs') && !goldL.plugins.some((r) => r.id === 'present'))
  // 显式开关开且传 profile：现代按 profile 装配；无 profile 时即使开关开也回 gold
  process.env.A2A_PROFILE_RUNTIME = '1'
  assert.deepEqual(pdModern({ profile, resolved: { enabledSources: [], tools: [] } }), goldM)
  assert.deepEqual(pdModern(), goldM)
  assert.deepEqual(pdModern(profile, { enabledSources: [], tools: [] }), goldM)
})

test('M3-T2: profile 停用能力 → 对应 preset 行与工具从生成面消失；未知/危险能力不挂行', () => {
  const { profile } = makeEnv()
  assert.equal(rowIdForSourceId('plugin:@deepseek-ai/dsh-tool-fs-search'), 'tool-fs-search')
  assert.equal(rowIdForSourceId('skill:office'), null)
  const disabled = {
    ...profile,
    capabilities: [{ sourceId: 'plugin:@deepseek-ai/dsh-tool-fs-search', enabled: false }],
  }
  const m = modernDefinitionFor(disabled, { enabledSources: [], tools: [], skills: [] })
  assert.ok(!m.plugins.some((r) => r.id === 'tool-fs-search'), '停用后行消失')
  assert.ok(m.plugins.some((r) => r.id === 'tool-fs'), '未停用行保留')
  assert.ok(disabledRowIds(disabled).has('tool-fs-search'))
  assert.deepEqual([...toolsOfDisabledRows(disabled)], ['glob', 'grep'])
  const l = legacyDefinitionFor(profile)
  assert.ok(l.plugins.some((r) => r.id === 'tool-fs'))
  const l2 = legacyDefinitionFor({ ...profile, capabilities: [{ sourceId: 'plugin:@deepseek-ai/dsh-tool-fs', enabled: false }] })
  assert.ok(!l2.plugins.some((r) => r.id === 'tool-fs'), 'legacy 按停用能力回收 tool-fs 行')

  // 启用已知行（默认已含不重复）+ 启用未知安全插件追加通用行 + 危险插件不追加
  const enabled = {
    ...profile,
    capabilities: [
      { sourceId: 'plugin:@acme/dsh-chart-helper', enabled: true, config: { theme: 'light' } },
      { sourceId: 'plugin:@deepseek-ai/dsh-tool-web', enabled: true },
    ],
  }
  const resolved = {
    enabledSources: [
      entryFor({ sourceId: 'plugin:@acme/dsh-chart-helper', kind: 'plugin', package: { name: '@acme/dsh-chart-helper', version: '1.0.0' }, provides: { tools: ['chart_render'], skills: [], ui: false } }),
      entryFor({ sourceId: 'plugin:@deepseek-ai/dsh-tool-web', kind: 'plugin', package: { name: '@deepseek-ai/dsh-tool-web', version: '1.0.0' }, provides: { tools: ['web_search'], skills: [], ui: false } }),
    ],
    tools: ['chart_render', 'web_search'], skills: [],
  }
  const m2 = modernDefinitionFor(enabled, resolved)
  const gen = m2.plugins.find((r) => r.name === '@acme/dsh-chart-helper')
  assert.ok(gen, '未知安全插件追加通用行')
  assert.deepEqual(gen.config, { theme: 'light' })
  assert.ok(!m2.plugins.some((r) => r.name === '@deepseek-ai/dsh-tool-web'), '危险工具插件不挂行')
  assert.deepEqual(m2.plugins.map((r) => r.id).slice(0, goldIds().length), goldIds())

  // 宿主根插件由工作台全局加载，不能作为 preset 子插件再次装配；否则
  // 子实例缺失必需的 selfName 配置，profile-runtime 下 session.create 会失败。
  const withHostPlugin = modernDefinitionFor(profile, {
    enabledSources: [
      entryFor({ sourceId: 'plugin:@local/dsh-edge-collab', kind: 'plugin', package: { name: '@local/dsh-edge-collab', version: '0.3.0-next' }, provides: { tools: ['a2a_send'], skills: [], ui: false } }),
      entryFor({ sourceId: 'plugin:@acme/dsh-chart-helper', kind: 'plugin', package: { name: '@acme/dsh-chart-helper', version: '1.0.0' }, provides: { tools: ['chart_render'], skills: [], ui: false } }),
    ],
    tools: ['a2a_send', 'chart_render'], skills: [],
  })
  assert.equal(withHostPlugin.plugins.filter((r) => r.name === '@local/dsh-edge-collab').length, 0, '宿主根插件不重复挂载到 profile preset')
  assert.equal(withHostPlugin.plugins.filter((r) => r.id === 'edge-collab-bridge').length, 1, '专用 preset bridge 行仍保留')
  assert.ok(withHostPlugin.plugins.some((r) => r.name === '@acme/dsh-chart-helper'), '其它已安装能力仍可复用')
})

function goldIds() { return defaultModernDefinition().plugins.map((r) => r.id) }

// ── T3 工具策略：白名单/拒绝码/人话 ─────────────────────────────────────────
test('M3-T3: 工具策略默认拒绝+白名单；升级/弹窗/文档/未列名硬拒零弹窗；非 edge 放行', async () => {
  const { profile, ws, files } = makeEnv()
  const policy = normalizeToolPolicy(profile)
  assert.deepEqual(policy.allowTools, [...DEFAULT_ALLOWED_TOOLS])
  for (const bad of DOCUMENT_BLOCKED_TOOLS) assert.ok(policy.denyTools.includes(bad))
  const base = { policy, workspaceRoot: ws, isEdge: true }
  // 白名单内无路径参数工具放行
  for (const tool of ['skill', 'a2a_send', 'a2a_contacts_list', 'a2a_edge_workspace_info', 'todo_write', 'present']) {
    const d = evaluateToolPolicy({ ...base, tool, args: { name: 'office' } })
    assert.equal(d.kind, 'allow', `${tool} allow`)
    assert.equal(d.reasonCode, 'no_path_arg')
  }
  // 白名单内中文档渲染走路径围栏
  assert.equal(evaluateToolPolicy({ ...base, tool: 'document_render', args: { input: join(ws, 'a.docx') } }).kind, 'allow')
  // 拒绝矩阵
  const esc = evaluateToolPolicy({ ...base, tool: 'read', args: { file_path: join(ws, 'a.md'), sandbox_permissions: 'danger' } })
  assert.equal(esc.kind, 'deny'); assert.equal(esc.code, 'escalation')
  assert.equal(esc.reason, DENY_MESSAGES.escalation); assert.equal(esc.fenceCard, true)
  for (const tool of ['host_shell', 'pwsh', 'web_search', 'remote_exec']) {
    const d = evaluateToolPolicy({ ...base, tool, args: {} })
    assert.equal(d.kind, 'deny'); assert.equal(d.code, 'popup_prone_tool_denied', tool)
    assert.match(d.reason, /不会弹出宿主审批窗/)
  }
  for (const tool of ['subagent', 'cordis_inspect', 'plugin_install', 'schedule_create', 'unknown_tool']) {
    const d = evaluateToolPolicy({ ...base, tool, args: {} })
    assert.equal(d.kind, 'deny', tool)
    assert.ok(['tool_not_allowed', 'popup_prone_tool_denied', 'document_tool_blocked'].includes(d.code), tool)
    assert.match(d.reason, /可在普通会话里/, tool)
    assert.ok(!/a2a-fence|denied|fence/i.test(d.reason), '人话原因无内部词')
  }
  for (const tool of [...DOCUMENT_BLOCKED_TOOLS]) {
    const d = evaluateToolPolicy({ ...base, tool, args: { input: join(ws, 'a.docx') } })
    assert.equal(d.kind, 'deny'); assert.equal(d.code, 'document_tool_blocked')
  }
  // 结果回报轮次禁止本机写（read 仍放行）
  const rg = { ...base, resultGuardActive: true }
  for (const tool of ['write', 'edit', 'apply_patch']) {
    const d = evaluateToolPolicy({ ...rg, tool, args: { file_path: join(ws, 'a.md') } })
    assert.equal(d.kind, 'deny'); assert.equal(d.code, 'result_report_no_local_write')
  }
  assert.equal(evaluateToolPolicy({ ...rg, tool: 'read', args: { file_path: join(ws, 'a.md') } }).kind, 'allow')
  // 非 edge 会话放行任何工具
  const pas = evaluateToolPolicy({ ...base, isEdge: false, tool: 'host_shell', args: { command: 'dir' } })
  assert.equal(pas.kind, 'allow'); assert.equal(pas.reasonCode, 'not_edge_session')
  // 恶意/malformed 参数（非对象）→ deny
  const mal = evaluateToolPolicy({ ...base, tool: 'read', args: 'not-an-object' })
  assert.equal(mal.kind, 'deny'); assert.equal(mal.code, 'malformed')
  // runPolicyGate 宿主委托：allow→next，deny→{kind:deny,reason}
  const NEXT = { passed: true }
  assert.equal(await runPolicyGate({ ...base, tool: 'read', args: { file_path: join(ws, 'a.md') } }, () => NEXT), NEXT)
  const denied = await runPolicyGate({ ...base, tool: 'read', args: { file_path: join(ws, '..', 'x') } }, () => NEXT)
  assert.equal(denied.kind, 'deny'); assert.match(denied.reason, /这次读取被拦下了/)
  assert.ok(files)
})

// ── T4 路径围栏 ─────────────────────────────────────────────────────────────
test('M3-T4: 路径围栏——工作区/附件读放行；越界/../兄弟目录/系统目录拒；写仅工作区；相对路径按工作区', () => {
  const { profile, ws, files, home } = makeEnv()
  const policy = normalizeToolPolicy(profile)
  const base = { policy, workspaceRoot: ws, isEdge: true }
  assert.equal(evaluateToolPolicy({ ...base, tool: 'read', args: { file_path: join(ws, 'sub', 'a.md') } }).kind, 'allow')
  assert.equal(evaluateToolPolicy({ ...base, tool: 'read', args: { file_path: join(files, 'f.pdf') } }).kind, 'allow')
  assert.equal(evaluateToolPolicy({ ...base, tool: 'read_image', args: { file_path: 'sub/pic.png' } }).kind, 'allow')
  for (const p of ['..', '../outside', join(home, '.dsh', 'a2a-state.json'), 'C:/Windows/win.ini', ws + '-sibling']) {
    const r = evaluateToolPolicy({ ...base, tool: 'read', args: { file_path: p } })
    assert.equal(r.kind, 'deny', p); assert.equal(r.code, 'read_outside', p)
    assert.match(r.reason, /这次读取被拦下了/)
  }
  assert.equal(evaluateToolPolicy({ ...base, tool: 'write', args: { file_path: join(ws, 'b.md') } }).kind, 'allow')
  assert.equal(evaluateToolPolicy({ ...base, tool: 'edit', args: { file_path: 'sub/b.md' } }).kind, 'allow')
  const wFiles = evaluateToolPolicy({ ...base, tool: 'write', args: { file_path: join(files, 'x.md') } })
  assert.equal(wFiles.kind, 'deny'); assert.equal(wFiles.code, 'write_outside')
  const wTmp = evaluateToolPolicy({ ...base, tool: 'write', args: { file_path: join(tmpdir(), 'x.md') } })
  assert.equal(wTmp.code, 'write_outside')
  // glob/grep path 围栏
  for (const tool of ['glob', 'grep']) {
    const args = tool === 'glob' ? { pattern: '*.md' } : { pattern: 'x' }
    assert.equal(evaluateToolPolicy({ ...base, tool, args }).kind, 'allow', tool + ' 缺省无路径放行')
    assert.equal(evaluateToolPolicy({ ...base, tool, args: { ...args, path: 'sub' } }).kind, 'allow')
    assert.equal(evaluateToolPolicy({ ...base, tool, args: { ...args, path: files } }).kind, 'allow')
    assert.equal(evaluateToolPolicy({ ...base, tool, args: { ...args, path: '../outside' } }).kind, 'deny')
    assert.equal(evaluateToolPolicy({ ...base, tool, args: { ...args, path: 'C:/Windows/System32' } }).kind, 'deny')
  }
  // document_render input 围栏
  assert.equal(evaluateToolPolicy({ ...base, tool: 'document_render', args: { input: join(files, 'a.pdf') } }).kind, 'allow')
  assert.equal(evaluateToolPolicy({ ...base, tool: 'document_render', args: { input: 'C:/Windows/win.ini' } }).kind, 'deny')
  // apply_patch 解析与拒
  assert.equal(evaluateToolPolicy({ ...base, tool: 'apply_patch', args: { input: '*** Begin Patch\n*** Update File: sub/a.txt\n*** End Patch' } }).kind, 'allow')
  assert.equal(evaluateToolPolicy({ ...base, tool: 'apply_patch', args: { input: '*** Begin Patch\n*** Add File: ../outside.txt\n*** End Patch' } }).kind, 'deny')
  assert.equal(evaluateToolPolicy({ ...base, tool: 'apply_patch', args: { input: '*** Begin Patch\n*** Update File: sub/a.txt\n*** Move to: C:/Windows/x.txt\n*** End Patch' } }).code, 'write_outside')
  const unp = evaluateToolPolicy({ ...base, tool: 'apply_patch', args: { input: '*** Begin Patch\ngarbage\n*** End Patch' } })
  assert.equal(unp.code, 'patch_unparsed')
  // 纯函数辅助
  assert.equal(pathContainmentVerdict(join(ws, 'a'), [ws]).ok, true)
  assert.equal(pathContainmentVerdict(ws + '-sib', [ws]).ok, false)
  assert.equal(fenceAbsPath('', ws), null)
  assert.deepEqual(patchTargetsFromInput('*** Update File: a\n*** Delete File: ../b', ws).length, 2)
})

// ── T5 父子会话继承 ─────────────────────────────────────────────────────────
test('M3-T5: 父/子会话继承——header.agentPreset / parentSession 链 / ownsSession 注入', () => {
  const owned = new Set(['sess-edge'])
  const headers = {
    'sess-edge': { agentPreset: 'edge-collab-agent' },
    'sess-parent': { agentPreset: 'edge-collab-agent', parentSession: 'sess-root' },
    'sess-child': { origin: 'subagent', parentSession: 'sess-edge' },
    'sess-grandchild': { origin: 'subagent', parentSession: 'sess-child' },
    'sess-user-child': { origin: 'subagent', parentSession: 'sess-user', agentPreset: 'standard' },
  }
  const getHeader = (id) => headers[id] ?? null
  const ownsSession = (id) => owned.has(id)
  assert.equal(isEdgeScopeSession('sess-edge', null, { ownsSession }), true)
  assert.equal(isEdgeScopeSession('sess-x', { agentPreset: 'edge-collab-agent' }, { ownsSession }), true)
  assert.equal(isEdgeScopeSession('sess-child', headers['sess-child'], { ownsSession, getHeader }), true)
  assert.equal(isEdgeScopeSession('sess-grandchild', headers['sess-grandchild'], { ownsSession, getHeader }), true)
  assert.equal(isEdgeScopeSession('sess-user-child', headers['sess-user-child'], { ownsSession, getHeader }), false)
  assert.equal(isEdgeScopeSession('', null, { ownsSession }), false)
  // evaluate 继承同样套围栏
  const { policy, ws } = makeEnv()
  const d = evaluateToolPolicy({ sessionId: 'sess-grandchild', header: headers['sess-grandchild'], ownsSession, getHeader, policy, workspaceRoot: ws, tool: 'read', args: { file_path: 'C:/Windows/win.ini' } })
  assert.equal(d.kind, 'deny')
  const ok = evaluateToolPolicy({ sessionId: 'sess-child', header: headers['sess-child'], ownsSession, getHeader, policy, workspaceRoot: ws, tool: 'host_shell', args: { command: 'dir' } })
  assert.equal(ok.kind, 'deny')
})

// ── T6 本地运行时装配 ───────────────────────────────────────────────────────
test('M3-T6: 本地运行时 assemble 默认 profile = 0.2.25 等价；能力停用联动策略；失败显因', () => {
  const { profile, ws, files, opts } = makeEnv()
  const r = assembleLegacyDefault({ legacyOpts: { home: opts.home, env: {}, now: opts.now } })
  assert.equal(r.ok, true, JSON.stringify(r.error))
  const d = r.descriptor
  assert.equal(d.target, 'local')
  assert.equal(d.preset.id, EDGE_PRESET_ID)
  assert.deepEqual(d.preset.definition, defaultModernDefinition())
  assert.deepEqual(d.tools, [...DEFAULT_ALLOWED_TOOLS])
  assert.deepEqual(d.toolPolicy.writeRoots, [ws])
  assert.deepEqual(d.toolPolicy.readRoots, [ws, files])
  assert.equal(d.status.modeState, 'ready')
  assert.match(d.contextText, /可用工具/)
  assert.equal(d.toolPolicy.allowTools.includes('host_shell'), false)
  assert.equal(summarizeToolPolicy(d.toolPolicy).denyPopupProne, true)

  const local = new LocalRuntimeBackend({ legacyOpts: {} })
  const direct = local.assemble(profile, { enabledSources: [], tools: [], skills: [] })
  assert.equal(direct.ok, true)
  assert.equal(local.getDescriptor(profile.id).profileId, profile.id)

  // 停用 tool-fs-search：行消失 + glob/grep 从白名单消失
  const disabled = { ...profile, capabilities: [{ sourceId: 'plugin:@deepseek-ai/dsh-tool-fs-search', enabled: false }] }
  const rd = assembleLocalRuntime(disabled, { resolved: { enabledSources: [], tools: [], skills: [] } })
  assert.equal(rd.ok, true)
  assert.ok(!rd.descriptor.rows.includes('tool-fs-search'))
  assert.ok(rd.descriptor.tools.includes('read'))
  assert.ok(!rd.descriptor.tools.includes('glob') && !rd.descriptor.tools.includes('grep'))

  // resolved 注入 M1 解析结果：启用安全插件工具加入白名单，危险工具被过滤
  const res = resolveForProfile(profile, [entryFor()], { target: 'local' })
  assert.equal(res.ok, true)
  const re = local.assemble(profile, res)
  assert.equal(re.ok, true)
  assert.ok(re.descriptor.tools.includes('glob'))
  const dangerousResolved = { ok: true, enabledSources: [], tools: ['chart_render', 'web_search', 'plugin_install', 'document_convert'], skills: ['office'], errors: [] }
  const rr = local.assemble(profile, dangerousResolved)
  assert.ok(rr.descriptor.tools.includes('chart_render'))
  for (const bad of ['web_search', 'plugin_install', 'document_convert']) assert.ok(!rr.descriptor.tools.includes(bad), bad)
  assert.deepEqual(rr.descriptor.skills, ['office'])
  // 端口注入 entries → 走 M1 resolveForProfile
  const rEntries = local.assemble(profile, null, { entries: [entryFor({ sourceId: 'plugin:@deepseek-ai/dsh-tool-fs-search' })] })
  assert.equal(rEntries.ok, true)
  // resolved 含错误 → 显因失败
  const badResolved = { ok: false, errors: [{ code: 'CAPABILITY_REQUIRES_SANDBOX', message: '需要云沙箱', retryable: false }], enabledSources: [], tools: [], skills: [] }
  const rb = local.assemble(profile, badResolved)
  assert.equal(rb.ok, false); assert.equal(rb.error.code, 'CAPABILITY_REQUIRES_SANDBOX')
  // 非法 profile → PROFILE_INVALID
  const rInvalid = local.assemble({ ...profile, id: '' })
  assert.equal(rInvalid.ok, false); assert.equal(rInvalid.error.code, 'PROFILE_INVALID')
})

test('M3-T7: 云后端同接口返回明确未实现错误；RuntimeAssembler 按 target 路由；多 profile 独立', () => {
  const { profile } = makeEnv()
  const cloud = new CloudRuntimeBackend()
  const rc = cloud.assemble({ ...profile, runtime: { target: 'cloud-node', nodeId: 'node-1' } })
  assert.equal(rc.ok, false)
  assert.equal(rc.error.code, 'NODE_OFFLINE')
  assert.match(rc.error.message, /阶段 B/)
  assert.equal(cloud.status({ ...profile, runtime: { target: 'cloud-node', nodeId: 'node-1' } }).modeState, 'offline')
  assert.equal(cloud.status({ ...profile, runtime: { target: 'cloud-node', nodeId: 'node-1' } }).reason, 'cloud-runtime-not-implemented')
  assert.equal(cloud.evaluateCall({ profileId: 'x' }).kind, 'error')

  const asm = createRuntimeAssembler({})
  assert.equal(asm.assemble(profile, { enabledSources: [], tools: [], skills: [] }).ok, true)
  const rLocalOnCloudBackend = new LocalRuntimeBackend().assemble({ ...profile, runtime: { target: 'cloud-node', nodeId: 'n' } })
  assert.equal(rLocalOnCloudBackend.ok, false); assert.equal(rLocalOnCloudBackend.error.code, 'NODE_OFFLINE')

  // 两 profile 独立装配：不同 workspace / 不同停用项，策略互不污染
  const pA = { ...profile, id: 'p-a', workspaceRoot: join(profile.workspaceRoot, 'a'), toolPolicy: { ...profile.toolPolicy, readRoots: [join(profile.workspaceRoot, 'a')], writeRoots: [join(profile.workspaceRoot, 'a')] } }
  const pB = { ...profile, id: 'p-b', capabilities: [{ sourceId: 'plugin:@deepseek-ai/dsh-tool-fs-search', enabled: false }] }
  const many = asm.assembleMany([{ profile: pA, resolved: { enabledSources: [], tools: [], skills: [] } }, { profile: pB, resolved: { enabledSources: [], tools: [], skills: [] } }])
  assert.equal(many.length, 2)
  assert.ok(many.every((x) => x.result.ok))
  assert.ok(asm.getDescriptor('p-a').tools.includes('glob'))
  assert.ok(!asm.getDescriptor('p-b').tools.includes('glob'))
  assert.notEqual(asm.getDescriptor('p-a').toolPolicy.workspaceRoot, asm.getDescriptor('p-b').toolPolicy.workspaceRoot)
  // evaluateCall 使用已装配 profile 的策略（p-b 停用 glob → deny）
  const dB = asm.evaluateCall({ profileId: 'p-b', isEdge: true, tool: 'glob', args: { pattern: '*.md' } })
  assert.equal(dB.kind, 'deny')
  const dA = asm.evaluateCall({ profileId: 'p-a', isEdge: true, tool: 'glob', args: { pattern: '*.md' } })
  assert.equal(dA.kind, 'allow')
  // 云 profile 路由到云后端
  const rCloud = asm.assemble({ ...pA, runtime: { target: 'cloud-node', nodeId: 'node-9' } })
  assert.equal(rCloud.ok, false)
  assert.equal(rCloud.error.details.nodeId, 'node-9')
  // 清除单 profile 不影响其它
  asm.clear('p-a')
  assert.equal(asm.getDescriptor('p-a'), null)
  assert.ok(asm.getDescriptor('p-b'))
})

test('M3-T8: preset 行内容与上下文片段；允许清单来自 profile.toolPolicy 且危险工具被过滤', () => {
  const { profile, ws } = makeEnv()
  const custom = {
    ...profile,
    toolPolicy: { allowTools: ['read', 'write', 'host_shell', 'web_fetch', 'document_convert', 'my_tool'], denyTools: ['my_tool'], readRoots: [ws], writeRoots: [ws] },
  }
  const policy = normalizeToolPolicy(custom)
  assert.deepEqual(policy.allowTools, ['read', 'write'], '危险/文档/被 deny 之外仅安全工具保留；denyTools 仅文档族硬拒，allow 不含 my_tool？按 allow 保留逻辑')
  const ctx = buildPresetContext(custom, policy)
  assert.ok(ctx.includes(ws) && ctx.includes('read'))
  assert.ok(!ctx.includes('host_shell'))
  assert.ok(POPUP_PRONE_TOOL_RE.test('host_shell'))
  assert.deepEqual(normalizeToolPolicy(custom, null).writeRoots, [ws])
})
