// M1 能力源注册表单测：扫描/归一化/兼容性分类/哈希/查询/解析/bundle/失败保留快照/零写盘。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  validateCapabilityEntry,
  validateCapabilityBundle,
} from '../lib/contracts/index.mjs'
import {
  scanCapabilities,
  normalizeHostCapability,
  filterCapabilities,
  resolveForProfile,
  buildBundle,
  computeBundleHash,
  createCapabilityRegistry,
  CapabilityRegistry,
} from '../lib/modules/m1-capability-registry.mjs'
import {
  classifyCompatibility,
  satisfiesHostRange,
  POPUP_PRONE_TOOL_RE,
} from '../lib/modules/m1-compat.mjs'
import { sha256Prefixed, canonicalJson, normalizeHash } from '../lib/modules/m1-hash.mjs'

const H = (ch) => 'sha256:' + ch.repeat(64)

function makeAdapter() {
  return {
    hostVersion: '2.0.32-next',
    platform: 'win32',
    plugins: [
      { name: '@deepseek-ai/dsh-tool-fs', version: '1.0.0', integrity: H('a'), tools: ['read', 'read_image', 'write', 'edit'], source: 'profile' },
      { name: '@deepseek-ai/dsh-tool-fs-search', version: '1.0.1', hash: H('b'), tools: ['glob', 'grep'], source: 'profile' },
      { name: '@deepseek-ai/dsh-skill-filesystem', version: '1.0.2', hash: H('c'), tools: [], source: 'profile' },
      { name: '@deepseek-ai/dsh-tool-skill', version: '1.0.3', hash: H('d'), tools: ['skill'], source: 'profile' },
      { name: '@deepseek-ai/dsh-tool-document', version: '1.0.4', hash: H('e'), tools: ['document_render', 'document_convert'], source: 'profile' },
      { name: '@local/dsh-edge-collab', version: '0.2.25', hash: H('f'), tools: ['a2a_send', 'a2a_contacts_list'], source: 'local' },
      { name: '@deepseek-ai/dsh-tool-host-shell', version: '1.0.0', hash: H('1'), tools: ['host_shell'], source: 'profile' },
      { name: '@deepseek-ai/dsh-tool-web', version: '1.0.0', hash: H('2'), tools: ['web_search', 'webfetch'], source: 'profile' },
      { name: '@local/dsh-plugin-board', version: '2.0.0', hash: H('3'), uiOnly: true, ui: true, tools: [], source: 'local' },
      { name: '@local/dsh-broken', source: 'local' },
      { name: '@local/dsh-broken-explicit', version: '1.0.0', state: 'broken', brokenReason: 'corrupt package', hash: H('4') },
      { name: '@local/dsh-linux-only', version: '1.0.0', hash: H('5'), tools: ['safe_tool'], requires: { os: ['linux'], runtime: ['local'] } },
      { name: '@local/dsh-future-host', version: '1.0.0', hash: H('6'), tools: ['safe_tool_2'], requires: { hostRange: '>=3.0.0', runtime: ['local'] } },
      { name: '@local/dsh-gen', version: '1.0.0', tools: ['gen_tool'], files: [{ rel: 'index.mjs', content: 'export default 1' }] },
      { name: '@local/dsh-flag-sandbox', version: '1.0.0', hash: H('7'), tools: ['mystery'], spawnsProcess: true },
    ],
    skills: [
      { id: 'archify', name: 'archify', version: '1.0.0', source: 'skills-dir', files: [{ rel: 'ref.md', content: 'ref' }, { rel: 'SKILL.md', content: '# archify' }] },
      { id: 'office', name: 'office', version: '2.1.0', hash: H('b'), source: 'skills-dir', files: [{ rel: 'SKILL.md', sha256: H('c') }] },
      { id: 'remote-skill', name: 'remote-skill', version: '1.0.0', source: 'skills-dir' },
      { id: 'bad-skill', name: 'bad-skill', files: [{ rel: 'SKILL.md' }] },
    ],
    modelProfiles: [{ id: 'deepseek-v4', name: 'DeepSeek V4', version: '4.0.0', source: 'profile' }],
    presets: [{ id: 'edge-collab-agent', name: '对外协作智能体', source: 'local' }],
    async readSkillFiles(raw) {
      if (raw.id === 'remote-skill') return [{ rel: 'SKILL.md', content: '# remote' }]
      return []
    },
  }
}

function makeProfile(overrides = {}) {
  return {
    schemaVersion: 1,
    id: 'edge-primary',
    environmentId: 'env-home',
    displayName: 'Atlas',
    runtime: { target: 'local', nodeId: null },
    capabilities: [
      { sourceId: 'plugin:@deepseek-ai/dsh-tool-fs-search', enabled: true, config: { recursive: true } },
      { sourceId: 'plugin:@deepseek-ai/dsh-tool-fs', enabled: true, config: {} },
      { sourceId: 'skill:archify', enabled: true, config: {} },
      { sourceId: 'skill:office', enabled: false, config: {} },
      { sourceId: 'plugin:@local/dsh-plugin-board', enabled: true, config: {} },
      { sourceId: 'model:deepseek-v4', enabled: true, config: {} },
      { sourceId: 'plugin:@deepseek-ai/dsh-tool-host-shell', enabled: false, config: {} },
    ],
    toolPolicy: { allowTools: ['read', 'glob', 'grep'], denyTools: [], readRoots: ['/ws'], writeRoots: ['/ws'] },
    revision: 1,
    pinnedVersions: {},
    ...overrides,
  }
}

async function scanAll(adapter = makeAdapter()) {
  return scanCapabilities(adapter, { now: '2027-01-01T00:00:00.000Z' })
}

function errOf(fn) {
  try { fn() } catch (e) { return e }
  throw new Error('expected function to throw')
}

test('M1 scan: 宿主已装插件/技能/模型/预设全部登记且符合 M0 契约', async () => {
  const res = await scanAll()
  assert.equal(res.ok, true)
  assert.equal(res.scannedAt, '2027-01-01T00:00:00.000Z')
  const byId = new Map(res.items.map((e) => [e.sourceId, e]))
  for (const id of [
    'plugin:@deepseek-ai/dsh-tool-fs',
    'plugin:@deepseek-ai/dsh-tool-fs-search',
    'plugin:@deepseek-ai/dsh-skill-filesystem',
    'plugin:@deepseek-ai/dsh-tool-skill',
    'plugin:@deepseek-ai/dsh-tool-document',
    'plugin:@local/dsh-edge-collab',
    'skill:archify',
    'skill:office',
    'skill:remote-skill',
    'model:deepseek-v4',
    'preset:edge-collab-agent',
  ]) {
    assert.ok(byId.has(id), 'missing entry ' + id)
  }
  for (const e of res.items) {
    const v = validateCapabilityEntry(e)
    assert.equal(v.ok, true, e.sourceId + ' invalid: ' + JSON.stringify(v.issues))
  }
  const fsSearch = byId.get('plugin:@deepseek-ai/dsh-tool-fs-search')
  assert.equal(fsSearch.kind, 'plugin')
  assert.equal(fsSearch.package.version, '1.0.1')
  assert.deepEqual(fsSearch.provides.tools, ['glob', 'grep'])
  assert.equal(fsSearch.state, 'installed')
  assert.equal(fsSearch.compatibility.local, 'supported')
  assert.equal(fsSearch.executionSides.runtime, 'required')
  assert.equal(fsSearch.source, 'profile')
  const skill = byId.get('skill:archify')
  assert.equal(skill.kind, 'skill')
  assert.equal(skill.executionSides.skillOnly, true)
  assert.deepEqual(skill.provides.skills, ['archify'])
  assert.equal(skill.compatibility.local, 'supported')
  assert.ok(skill.hash && skill.hash.startsWith('sha256:'))
  const model = byId.get('model:deepseek-v4')
  assert.equal(model.kind, 'model-profile')
  assert.equal(model.state, 'installed')
  const preset = byId.get('preset:edge-collab-agent')
  assert.equal(preset.kind, 'preset')
  // readSkillFiles 注入生效
  assert.ok(byId.get('skill:remote-skill').skillFiles.some((f) => f.rel === 'SKILL.md'))
  // 文件哈希：content 计算
  const gen = byId.get('plugin:@local/dsh-gen')
  assert.equal(gen.hash, sha256Prefixed(canonicalJson([{ rel: 'index.mjs', sha256: sha256Prefixed('export default 1') }])))
})

test('M1 scan: broken 条目显因保留，不静默丢失', async () => {
  const res = await scanAll()
  const byId = new Map(res.items.map((e) => [e.sourceId, e]))
  const brokenVersion = byId.get('plugin:@local/dsh-broken')
  assert.equal(brokenVersion.state, 'broken')
  assert.equal(brokenVersion.compatibility.local, 'unsupported')
  assert.match(brokenVersion.compatibility.reason, /missing package version/)
  const explicit = byId.get('plugin:@local/dsh-broken-explicit')
  assert.equal(explicit.state, 'broken')
  assert.match(explicit.compatibility.reason, /corrupt package/)
  const badSkill = byId.get('skill:bad-skill')
  assert.equal(badSkill.state, 'broken')
  assert.match(badSkill.compatibility.reason, /skill files invalid/)
})

test('M1 scan: 缺 name 的坏记录也登记为 broken（合成 sourceId）', async () => {
  const entry = await normalizeHostCapability({ version: '1.0.0' }, 'plugin', { adapter: {}, platform: 'win32', hostVersion: '2.0.32' }, 7)
  assert.equal(entry.state, 'broken')
  assert.equal(entry.sourceId, 'plugin:invalid-7')
  assert.match(entry.compatibility.reason, /missing package name/)
  assert.equal(validateCapabilityEntry(entry).ok, true)
})

test('M1 兼容性：shell/web/子进程类工具与旗标判 requires-sandbox，不会本地放行', async () => {
  const res = await scanAll()
  const byId = new Map(res.items.map((e) => [e.sourceId, e]))
  for (const id of ['plugin:@deepseek-ai/dsh-tool-host-shell', 'plugin:@deepseek-ai/dsh-tool-web', 'plugin:@local/dsh-flag-sandbox']) {
    const e = byId.get(id)
    assert.equal(e.compatibility.local, 'requires-sandbox', id)
    assert.ok(e.compatibility.reason, id)
    assert.deepEqual(e.requires.runtime, ['cloud-sandbox'], id)
  }
  const safe = byId.get('plugin:@deepseek-ai/dsh-tool-fs')
  assert.equal(safe.compatibility.local, 'supported')
  assert.deepEqual(safe.requires.runtime, ['local', 'cloud-sandbox'])
  assert.equal(POPUP_PRONE_TOOL_RE.test('browser_click'), true)
  assert.equal(POPUP_PRONE_TOOL_RE.test('subagent_spawn'), true)
  assert.equal(POPUP_PRONE_TOOL_RE.test('read'), false)
  assert.equal(POPUP_PRONE_TOOL_RE.test('glob'), false)
  // 显式 requires.runtime 仅 cloud-sandbox
  const c = classifyCompatibility({ tools: ['safe'], requires: { runtime: ['cloud-sandbox'] } })
  assert.equal(c.local, 'requires-sandbox')
  assert.match(c.reason, /cloud-sandbox/)
})

test('M1 兼容性：OS/宿主版本不匹配判 unsupported 显因；满足则不误杀', async () => {
  const res = await scanAll()
  const byId = new Map(res.items.map((e) => [e.sourceId, e]))
  const linuxOnly = byId.get('plugin:@local/dsh-linux-only')
  assert.equal(linuxOnly.compatibility.local, 'unsupported')
  assert.match(linuxOnly.compatibility.reason, /requires OS linux/)
  const future = byId.get('plugin:@local/dsh-future-host')
  assert.equal(future.compatibility.local, 'unsupported')
  assert.match(future.compatibility.reason, /requires host >=3\.0\.0/)
  assert.equal(satisfiesHostRange('2.0.32-next', '>=2.0.0 <3.0.0'), true)
  assert.equal(satisfiesHostRange('2.0.32-next', '>=3.0.0'), false)
  assert.equal(satisfiesHostRange('2.0.32', '^2.0.0'), true)
  assert.equal(satisfiesHostRange('2.0.32', '~2.1.0'), false)
  assert.equal(satisfiesHostRange('2.0.32', '>=3.0.0 || >=2.0.0'), true)
  assert.equal(satisfiesHostRange('2.0.32', 'not-a-range'), true)
  // 显式标 supported 仍会被真实检查推翻（不可借显式声明绕过危险工具）
  const c = classifyCompatibility({ tools: ['host_shell'], explicit: { local: 'supported' } })
  assert.equal(c.local, 'requires-sandbox')
})

test('M1 哈希：bundle/条目哈希可重算且与输入顺序/键顺序无关', async () => {
  const adapter = makeAdapter()
  // 文件顺序打乱
  adapter.skills[0].files.reverse()
  const a = await scanAll(adapter)
  const b = await scanAll(makeAdapter())
  const ha = new Map(a.items.map((e) => [e.sourceId, e.hash]))
  const hb = new Map(b.items.map((e) => [e.sourceId, e.hash]))
  assert.equal(ha.get('skill:archify'), hb.get('skill:archify'))
  assert.equal(ha.get('skill:archify'), hb.get('skill:archify'))
  assert.equal(normalizeHash('ABCDEF' + '0'.repeat(58)), 'sha256:abcdef' + '0'.repeat(58))
  // canonicalJson 键序无关
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), canonicalJson({ a: { c: 3, d: 2 }, b: 1 }))
})

test('M1 查询：filter all/available/broken/assigned/kind 与 get', async () => {
  const adapter = makeAdapter()
  const reg = createCapabilityRegistry(adapter, { now: () => '2027-01-01T00:00:00.000Z' })
  const res = await reg.scan()
  assert.equal(res.ok, true)
  const all = reg.list()
  assert.equal(all.length, (await scanAll()).items.length)
  const broken = reg.list({ filter: 'broken' })
  assert.ok(broken.length >= 3)
  assert.ok(broken.every((e) => e.state === 'broken'))
  const avail = reg.list({ filter: 'available' })
  assert.equal(avail.length, all.length - broken.length)
  const assigned = reg.list({ filter: 'assigned', assignedSourceIds: ['skill:office', 'plugin:@local/dsh-edge-collab'] })
  assert.deepEqual(assigned.map((e) => e.sourceId).sort(), ['plugin:@local/dsh-edge-collab', 'skill:office'])
  const skills = reg.list({ kind: 'skill' })
  assert.ok(skills.length >= 4 && skills.every((e) => e.kind === 'skill'))
  assert.equal(reg.getCapability('skill:office').package.version, '2.1.0')
  assert.equal(reg.getCapability('nope:none'), null)
  const err = errOf(() => reg.getCapabilityOrThrow('nope:none'))
  assert.equal(err.code, 'CAPABILITY_NOT_FOUND')
  assert.equal(err.retryable, false)
  const badFilter = errOf(() => reg.list({ filter: 'weird' }))
  assert.equal(badFilter.code, 'PROFILE_INVALID')
})

test('M1 resolveForProfile：启用项解析工具/技能；停用跳过；本地拒需沙箱项', async () => {
  const res = await scanAll()
  const profile = makeProfile()
  const r = resolveForProfile(profile, res.items)
  assert.equal(r.ok, true, JSON.stringify(r.errors))
  assert.equal(r.profileId, 'edge-primary')
  assert.equal(r.target, 'local')
  assert.deepEqual(r.enabledSources.map((e) => e.sourceId).sort(), [
    'model:deepseek-v4',
    'plugin:@deepseek-ai/dsh-tool-fs',
    'plugin:@deepseek-ai/dsh-tool-fs-search',
    'plugin:@local/dsh-plugin-board',
    'skill:archify',
  ])
  assert.deepEqual(r.tools, ['glob', 'grep', 'read', 'read_image', 'write', 'edit'])
  assert.deepEqual(r.skills, ['archify'])
  assert.equal(r.errors.length, 0)
})

test('M1 resolveForProfile：缺项/损坏/需沙箱/不支持/版本冲突逐项报错不静默', async () => {
  const res = await scanAll()
  const byId = new Map(res.items.map((e) => [e.sourceId, e]))
  const base = makeProfile({ capabilities: [] })
  // 缺项
  let r = resolveForProfile({ ...base, capabilities: [{ sourceId: 'plugin:nope', enabled: true }] }, byId)
  assert.equal(r.ok, false)
  assert.equal(r.errors[0].code, 'CAPABILITY_NOT_FOUND')
  // broken
  r = resolveForProfile({ ...base, capabilities: [{ sourceId: 'plugin:@local/dsh-broken', enabled: true }] }, byId)
  assert.equal(r.errors[0].code, 'CAPABILITY_BROKEN')
  // 需沙箱本地拒绝
  r = resolveForProfile({ ...base, capabilities: [{ sourceId: 'plugin:@deepseek-ai/dsh-tool-host-shell', enabled: true }] }, byId)
  assert.equal(r.ok, false)
  assert.equal(r.errors[0].code, 'CAPABILITY_REQUIRES_SANDBOX')
  // 云目标放行需沙箱能力
  const rCloud = resolveForProfile(
    { ...base, runtime: { target: 'cloud-node', nodeId: 'node-1' }, capabilities: [{ sourceId: 'plugin:@deepseek-ai/dsh-tool-host-shell', enabled: true }] },
    byId,
  )
  assert.equal(rCloud.ok, true, JSON.stringify(rCloud.errors))
  assert.deepEqual(rCloud.tools, ['host_shell'])
  // 不支持本地
  r = resolveForProfile({ ...base, capabilities: [{ sourceId: 'plugin:@local/dsh-linux-only', enabled: true }] }, byId)
  assert.equal(r.errors[0].code, 'CAPABILITY_UNSUPPORTED_LOCAL')
  // pinned 冲突（capability 级）
  r = resolveForProfile({ ...base, capabilities: [{ sourceId: 'plugin:@deepseek-ai/dsh-tool-fs', enabled: true, pinnedVersion: '9.9.9' }] }, byId)
  assert.equal(r.errors[0].code, 'CAPABILITY_VERSION_CONFLICT')
  // pinned 冲突（profile.pinnedVersions 级）+ 版本一致通过
  r = resolveForProfile({ ...base, pinnedVersions: { 'plugin:@deepseek-ai/dsh-tool-fs': '0.0.1' }, capabilities: [{ sourceId: 'plugin:@deepseek-ai/dsh-tool-fs', enabled: true }] }, byId)
  assert.equal(r.errors[0].code, 'CAPABILITY_VERSION_CONFLICT')
  r = resolveForProfile({ ...base, pinnedVersions: { 'plugin:@deepseek-ai/dsh-tool-fs': '1.0.0' }, capabilities: [{ sourceId: 'plugin:@deepseek-ai/dsh-tool-fs', enabled: true }] }, byId)
  assert.equal(r.ok, true)
  // 停用项不解析、不报错
  r = resolveForProfile({ ...base, capabilities: [{ sourceId: 'plugin:nope', enabled: false }] }, byId)
  assert.equal(r.ok, true)
  // 非法 profile 走 PROFILE_INVALID
  r = resolveForProfile({ id: '' }, byId)
  assert.equal(r.ok, false)
  assert.equal(r.errors[0].code, 'PROFILE_INVALID')
})

test('M1 buildBundle：仅启用运行项；跳过纯 UI/模型；skillFiles 与哈希可重算；契约通过', async () => {
  const res = await scanAll()
  const profile = makeProfile({
    capabilities: [
      { sourceId: 'plugin:@deepseek-ai/dsh-tool-fs-search', enabled: true, config: { recursive: true } },
      { sourceId: 'plugin:@deepseek-ai/dsh-tool-fs', enabled: true, config: {} },
      { sourceId: 'skill:archify', enabled: true, config: { lang: 'zh' } },
      { sourceId: 'skill:office', enabled: false, config: {} },
      { sourceId: 'plugin:@local/dsh-plugin-board', enabled: true, config: {} },
      { sourceId: 'model:deepseek-v4', enabled: true, config: {} },
    ],
  })
  const bundle = buildBundle(profile, res.items, { now: '2027-01-01T00:00:00.000Z' })
  assert.equal(bundle.schemaVersion, 1)
  assert.equal(bundle.profileId, 'edge-primary')
  assert.deepEqual(bundle.items.map((i) => i.sourceId), [
    'plugin:@deepseek-ai/dsh-tool-fs',
    'plugin:@deepseek-ai/dsh-tool-fs-search',
    'skill:archify',
  ])
  // 纯 UI 插件、停用技能、model 不入包
  assert.equal(bundle.items.some((i) => i.sourceId === 'plugin:@local/dsh-plugin-board'), false)
  assert.equal(bundle.items.some((i) => i.sourceId === 'skill:office'), false)
  assert.equal(bundle.items.some((i) => i.sourceId === 'model:deepseek-v4'), false)
  const fsSearch = bundle.items.find((i) => i.sourceId === 'plugin:@deepseek-ai/dsh-tool-fs-search')
  assert.deepEqual(fsSearch.config, { recursive: true })
  assert.equal(fsSearch.version, '1.0.1')
  assert.equal(fsSearch.hash, H('b'))
  const archify = bundle.items.find((i) => i.sourceId === 'skill:archify')
  assert.deepEqual(archify.config, { lang: 'zh' })
  assert.deepEqual(
    bundle.skillFiles.map((f) => f.rel),
    ['SKILL.md', 'ref.md'],
  )
  assert.ok(bundle.skillFiles.every((f) => f.sourceId === 'skill:archify' && f.sha256.startsWith('sha256:')))
  // 契约 + 哈希可重算
  const bv = validateCapabilityBundle(bundle)
  assert.equal(bv.ok, true, JSON.stringify(bv.issues))
  assert.equal(computeBundleHash(bundle), bundle.bundleHash)
  assert.match(bundle.bundleHash, /^sha256:[0-9a-f]{64}$/)
  // profile 能力顺序打乱 → items/skillFiles 排序 → 哈希稳定
  const profileRev = makeProfile({ ...profile, capabilities: profile.capabilities.slice().reverse() })
  const bundle2 = buildBundle(profileRev, res.items)
  assert.equal(bundle2.bundleHash, bundle.bundleHash)
  // generatedAt 不进哈希
  const bundle3 = buildBundle(profile, res.items, { now: '2028-01-01T00:00:00.000Z' })
  assert.equal(bundle3.bundleHash, bundle.bundleHash)
  assert.notEqual(bundle3.generatedAt, bundle.generatedAt)
})

test('M1 buildBundle：缺哈希/损坏/版本冲突/缺项抛出 M0 统一错误体', async () => {
  const res = await scanAll()
  const byId = new Map(res.items.map((e) => [e.sourceId, e]))
  const base = makeProfile({ capabilities: [] })
  // 缺项
  let e = errOf(() => buildBundle({ ...base, capabilities: [{ sourceId: 'plugin:nope', enabled: true }] }, byId))
  assert.equal(e.code, 'CAPABILITY_NOT_FOUND')
  // broken
  e = errOf(() => buildBundle({ ...base, capabilities: [{ sourceId: 'plugin:@local/dsh-broken', enabled: true }] }, byId))
  assert.equal(e.code, 'CAPABILITY_BROKEN')
  // 版本冲突
  e = errOf(() => buildBundle({ ...base, capabilities: [{ sourceId: 'plugin:@deepseek-ai/dsh-tool-fs', enabled: true, pinnedVersion: '2.0.0' }] }, byId))
  assert.equal(e.code, 'CAPABILITY_VERSION_CONFLICT')
  // 缺哈希：skill 无文件/无 hash/无 content
  const e3 = await normalizeHostCapability({ id: 'nohash', name: 'nohash', version: '1.0.0' }, 'skill', { adapter: {}, platform: 'win32', hostVersion: '2.0.32' }, 0)
  assert.equal(e3.state, 'installed')
  assert.equal(e3.hash, undefined)
  const entriesWithNoHash = [...res.items, e3]
  e = errOf(() => buildBundle({ ...base, capabilities: [{ sourceId: 'skill:nohash', enabled: true }] }, entriesWithNoHash))
  assert.equal(e.code, 'CAPABILITY_BROKEN')
  assert.match(e.message, /损坏|缺版本/)
  assert.equal(e.details.reason, 'missing hash')
  // 非法 profile
  e = errOf(() => buildBundle({ id: '' }, byId))
  assert.equal(e.code, 'PROFILE_INVALID')
})

test('M1 离线新增插件：重扫后可见但未分配不自动入包（bundle 哈希不变）', async () => {
  const adapter = makeAdapter()
  let tick = 0
  const reg = createCapabilityRegistry(adapter, { now: () => '2027-01-01T00:00:0' + (tick++) + '.000Z' })
  await reg.scan()
  const profile = makeProfile()
  const before = reg.buildBundle(profile)
  // 离线期间本地安装新插件，重连/刷新扫描
  adapter.plugins.push({ name: '@local/dsh-new-installed', version: '1.0.0', hash: H('9'), tools: ['new_tool'], source: 'local' })
  const res = await reg.refresh()
  assert.equal(res.ok, true)
  const added = reg.getCapability('plugin:@local/dsh-new-installed')
  assert.ok(added)
  assert.equal(added.state, 'installed')
  // 新插件可见但未分配：不在 assigned 列表，不自动进入 bundle
  assert.equal(reg.list({ filter: 'assigned', assignedSourceIds: profile.capabilities.map((c) => c.sourceId) }).some((e) => e.sourceId === added.sourceId), false)
  const after = reg.buildBundle(profile)
  assert.equal(after.bundleHash, before.bundleHash)
  assert.deepEqual(after.items.map((i) => i.sourceId), before.items.map((i) => i.sourceId))
  // 显式分配后才进入 bundle 且哈希变化
  const profile2 = makeProfile({ capabilities: [...profile.capabilities, { sourceId: added.sourceId, enabled: true, config: {} }] })
  const assignedBundle = reg.buildBundle(profile2)
  assert.ok(assignedBundle.items.some((i) => i.sourceId === added.sourceId))
  assert.notEqual(assignedBundle.bundleHash, before.bundleHash)
})

test('M1 扫描失败：返回 CAPABILITY_SCAN_FAILED；保留上次快照并标 stale；恢复后清 stale', async () => {
  const adapter = makeAdapter()
  // 初始失败（adapter 无任何来源）
  let reg = createCapabilityRegistry({}, { now: () => '2027-01-01T00:00:00.000Z' })
  let res = await reg.scan()
  assert.equal(res.ok, false)
  assert.equal(res.error.code, 'CAPABILITY_SCAN_FAILED')
  assert.equal(res.stale, false)
  assert.equal(reg.list().length, 0)
  assert.equal(reg.status().error.code, 'CAPABILITY_SCAN_FAILED')
  // 成功 → 失败保留快照
  reg = createCapabilityRegistry(adapter, { now: () => '2027-01-01T00:00:00.000Z' })
  res = await reg.scan()
  assert.equal(res.ok, true)
  const snapshotCount = reg.list().length
  assert.ok(snapshotCount > 10)
  adapter.listPlugins = async () => { throw new Error('host registry unavailable') }
  res = await reg.refresh()
  assert.equal(res.ok, false)
  assert.equal(res.stale, true)
  assert.equal(res.error.code, 'CAPABILITY_SCAN_FAILED')
  assert.match(res.error.details.cause, /host registry unavailable/)
  assert.equal(reg.list().length, snapshotCount)
  assert.equal(reg.status().stale, true)
  assert.equal(reg.getCapability('skill:archify').state, 'installed')
  // 恢复：listPlugins 仍存在但数组路径被走 listPlugins；改为正常方法
  delete adapter.listPlugins
  // 上面失败因显式 listPlugins 方法；删掉后回到数组来源
  res = await reg.refresh()
  assert.equal(res.ok, true)
  assert.equal(res.stale, false)
  assert.equal(reg.status().error, null)
})

test('M1 适配器兼容：listCapabilities 混合列表 / 异步 listSkills / 去重保留完好条目', async () => {
  let calls = 0
  const adapter1 = {
    hostVersion: '2.0.32',
    platform: 'win32',
    async listCapabilities() {
      calls += 1
      return [
        { kind: 'plugin', name: '@x/a', version: '1.0.0', hash: H('a') },
        { kind: 'plugin', name: '@x/a', version: '1.0.0', hash: H('a') }, // 重复
        { kind: 'plugin', name: '@x/a', version: '1.0.0', state: 'broken', brokenReason: 'dup broken', hash: H('a') },
        { kind: 'skill', id: 's1', name: 's1', version: '1.0.0', hash: H('b') },
        { kind: 'model-profile', id: 'm1', version: '1.0.0' },
        { name: '@x/b', version: '2.0.0', hash: H('c') },
      ]
    },
  }
  const r1 = await scanCapabilities(adapter1)
  assert.equal(r1.ok, true)
  assert.equal(calls, 1)
  assert.equal(r1.items.filter((e) => e.sourceId === 'plugin:@x/a').length, 1)
  assert.equal(r1.items.find((e) => e.sourceId === 'plugin:@x/a').state, 'installed')
  assert.equal(r1.items.find((e) => e.sourceId === 'skill:s1').kind, 'skill')
  assert.equal(r1.items.find((e) => e.sourceId === 'model:m1').kind, 'model-profile')
  assert.equal(r1.items.find((e) => e.sourceId === 'plugin:@x/b').kind, 'plugin')

  const adapter2 = {
    platform: 'win32',
    listPlugins: async () => [{ name: '@y/p', version: '1.0.0', hash: H('d') }],
    listSkills: async () => [{ id: 'sk', name: 'sk', version: '1.0.0', hash: H('e') }],
  }
  const r2 = await scanCapabilities(adapter2)
  assert.equal(r2.ok, true)
  assert.equal(r2.items.length, 2)

  const adapter3 = { listPlugins: async () => 'not-array' }
  const r3 = await scanCapabilities(adapter3)
  assert.equal(r3.ok, false)
  assert.equal(r3.error.code, 'CAPABILITY_SCAN_FAILED')

  const adapter4 = { listPlugins: async () => { throw new Error('boom') } }
  const r4 = await scanCapabilities(adapter4)
  assert.equal(r4.ok, false)
  assert.equal(r4.error.code, 'CAPABILITY_SCAN_FAILED')
})

test('M1 纯读模块：无 node:fs / 写盘调用，仅依赖 M0 与 node:crypto', async () => {
  for (const rel of ['m1-capability-registry.mjs', 'm1-hash.mjs', 'm1-compat.mjs']) {
    const src = readFileSync(new URL('../lib/modules/' + rel, import.meta.url), 'utf8')
    assert.equal(/node:fs|writeFile|appendFile|mkdirSync|rmSync|unlink|renameSync/.test(src), false, rel + ' must not touch filesystem')
  }
  const main = readFileSync(new URL('../lib/modules/m1-capability-registry.mjs', import.meta.url), 'utf8')
  const imports = [...main.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
  assert.ok(imports.every((s) => s.startsWith('node:') || s.startsWith('../contracts/') || s.startsWith('./m1-')))
  // filterCapabilities 纯函数直接可调用
  assert.equal(filterCapabilities([], {}).length, 0)
})
