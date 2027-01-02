// M1 真实宿主能力源适配器单测：真实目录/服务形状扫描、刷新重读、分类与目标不兼容定位、
// 未分配项不入包、读技能真实文件、offline 新装重连 diff。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import {
  validateCapabilityEntry,
  validateCapabilityBundle,
} from '../lib/contracts/index.mjs'
import {
  scanCapabilities,
  normalizeHostCapability,
  resolveForProfile,
  buildBundle,
  diffBundles,
  createCapabilityRegistry,
} from '../lib/modules/m1-capability-registry.mjs'
import {
  createHostAdapter,
  scanHostCapabilities,
  HOST_PACKAGE_CATALOG,
} from '../lib/modules/m1-host-adapter.mjs'

function writeJson(file, obj) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(obj, null, 2))
}

function writeText(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function mkProfileFixture() {
  const root = mkdtempSync(join(tmpdir(), 'm1-host-'))
  const profileDir = join(root, 'profiles', 'desktop')
  const dshRoot = join(root, '.dsh')
  const projectDir = join(root, 'project')
  writeJson(join(profileDir, 'package.json'), {
    name: 'dsh-profile-desktop',
    dependencies: {
      '@local/dsh-edge-collab': 'file:D:/workbench/sandbox-plugins/plugins/agents/dsh-edge-collab',
      '@tt-a1i/archify-dsh': '0.1.0',
      '@agents-anywhere/dsh-tokens-anywhere': '0.3.0',
    },
  })
  // 本机已装插件
  writeJson(join(profileDir, 'node_modules', '@local', 'dsh-edge-collab', 'package.json'), {
    name: '@local/dsh-edge-collab', version: '0.3.0-next', description: '对外协作插件', main: 'lib/index.js',
  })
  writeText(join(profileDir, 'node_modules', '@local', 'dsh-edge-collab', 'lib', 'index.js'), 'export default 1\n')
  // 第三方技能包：skills/archify/SKILL.md 真实布局
  const archifyDir = join(profileDir, 'node_modules', '@tt-a1i', 'archify-dsh')
  writeJson(join(archifyDir, 'package.json'), { name: '@tt-a1i/archify-dsh', version: '0.1.0', description: 'Archify skill' })
  writeText(join(archifyDir, 'skills', 'archify', 'SKILL.md'), '---\nname: archify\ndescription: Diagram skill\n---\n# Archify\n')
  writeJson(join(archifyDir, 'skills', 'archify', 'package.json'), { name: 'archify', version: '2.14.0' })
  writeText(join(archifyDir, 'skills', 'archify', 'ref.md'), 'ref-1')
  // 纯 UI 插件
  writeJson(join(profileDir, 'node_modules', '@agents-anywhere', 'dsh-tokens-anywhere', 'package.json'), { name: '@agents-anywhere/dsh-tokens-anywhere', version: '0.3.0' })
  // 技能根目录（项目/用户）
  writeText(join(projectDir, '.dsh', 'skills', 'ws-skill', 'SKILL.md'), '---\nname: ws-skill\ndescription: Workspace skill\n---\n# ws\n')
  writeText(join(dshRoot, 'skills', 'user-skill', 'SKILL.md'), '---\nname: user-skill\ndescription: User skill\n---\n# user\n')
  writeText(join(dshRoot, 'skills', '.system', 'hidden', 'SKILL.md'), '---\nname: hidden\n---\n')
  // 宿主 bundled office 技能真实目录（模拟运行时服务返回的 path）
  const officeDir = join(root, 'host-bundled', 'office')
  writeText(join(officeDir, 'SKILL.md'), '---\nname: office\ndescription: Office skill\n---\n# office\n')
  writeText(join(officeDir, 'scripts', 'render.md'), 'render')
  return { root, profileDir, dshRoot, projectDir, officeDir }
}

function mkCtx(fx) {
  const entries = [
    { entryId: 'tool-fs', moduleName: '@deepseek-ai/dsh-tool-fs', enabled: true, fiberPhase: 'active' },
    { entryId: 'tool-fs-search', moduleName: '@deepseek-ai/dsh-tool-fs-search', enabled: true, fiberPhase: 'active' },
    { entryId: 'tool-skill', moduleName: '@deepseek-ai/dsh-tool-skill', enabled: true, fiberPhase: 'active' },
    { entryId: 'tool-document', moduleName: '@deepseek-ai/dsh-tool-document', enabled: true, fiberPhase: 'active', meta: { title: '文档工具' } },
    { entryId: 'skill-office', moduleName: '@deepseek-ai/dsh-skill-office', enabled: true, fiberPhase: 'active' },
    { entryId: 'tool-pwsh', moduleName: '@deepseek-ai/dsh-tool-pwsh', enabled: true, fiberPhase: 'active' },
    { entryId: 'broken', moduleName: '@deepseek-ai/dsh-broken-mod', enabled: true, fiberPhase: 'failed', diagnostic: 'load boom' },
    { entryId: 'disabled', moduleName: '@deepseek-ai/dsh-tool-web', enabled: false, fiberPhase: 'active' },
    { entryId: 'group', moduleName: 'cordis:group', enabled: true, fiberPhase: 'active' },
    { entryId: 'disposed', moduleName: '@deepseek-ai/dsh-tool-todo', enabled: true, fiberPhase: 'disposed' },
  ]
  let skillsRows = [
    { name: 'office', description: 'Office skill', provider: 'dsh-office', path: join(fx.officeDir, 'SKILL.md'), resourceBase: { kind: 'directory', path: fx.officeDir } },
  ]
  const presets = [
    { id: 'edge-collab-agent', name: '对外协作智能体', description: 'edge preset', order: 5 },
    { id: 'standard', name: '标准', order: 1 },
    { id: 'broken-preset', name: '坏预设', broken: 'invalid config' },
  ]
  return {
    ctx: {
      get(name) {
        if (name === 'pluginInventory') return { async list() { return { entries } } }
        if (name === 'skills') return { async list() { return skillsRows } }
        if (name === 'agentPresets') return { async list() { return presets } }
        if (name === 'agentDefaultModel') return { currentSelection() { return { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' } } }
        return null
      },
    },
    mutate(fn) { fn({ entries, presets, setSkills: (rows) => { skillsRows = rows } }) },
  }
}

test('M1 真实宿主适配器：从 profile 真实安装目录 + 宿主服务清单扫描（非样例）', async () => {
  const fx = mkProfileFixture()
  try {
    const fake = mkCtx(fx)
    const res = await scanHostCapabilities({
      ctx: fake.ctx,
      profileDir: fx.profileDir,
      dshRoot: fx.dshRoot,
      projectDir: fx.projectDir,
      platform: 'win32',
      arch: 'x64',
      hostVersion: '2.0.32-next',
      nodeAbi: '130',
    })
    assert.equal(res.ok, true)
    const byId = new Map(res.items.map((e) => [e.sourceId, e]))
    for (const e of res.items) {
      const v = validateCapabilityEntry(e)
      assert.equal(v.ok, true, e.sourceId + ' ' + JSON.stringify(v.issues))
    }
    // 0.2.25 本地能力基线
    assert.deepEqual(byId.get('plugin:@deepseek-ai/dsh-tool-fs').provides.tools, ['read', 'read_image', 'write', 'edit', 'apply_patch'])
    assert.deepEqual(byId.get('plugin:@deepseek-ai/dsh-tool-fs-search').provides.tools, ['glob', 'grep'])
    assert.deepEqual(byId.get('plugin:@deepseek-ai/dsh-tool-skill').provides.tools, ['skill'])
    assert.deepEqual(byId.get('plugin:@deepseek-ai/dsh-tool-document').provides.tools, ['document_render', 'document_convert', 'document_recalculate'])
    assert.deepEqual(byId.get('plugin:@deepseek-ai/dsh-skill-office').provides.skills, ['office'])
    // 本机 profile 真实安装（含真实 package.json 版本/哈希）
    const local = byId.get('plugin:@local/dsh-edge-collab')
    assert.equal(local.package.version, '0.3.0-next')
    assert.ok(local.hash && local.hash.startsWith('sha256:'))
    assert.equal(local.source, 'profile-installed')
    // 第三方技能包 skills/archify/SKILL.md 真实扫描
    assert.deepEqual(byId.get('plugin:@tt-a1i/archify-dsh').provides.skills, ['archify'])
    const archifySkill = byId.get('skill:archify')
    assert.ok(archifySkill, 'skill:archify missing')
    assert.equal(archifySkill.package.version, '2.14.0')
    assert.equal(archifySkill.source, 'profile-installed')
    assert.ok(archifySkill.skillFiles.some((f) => f.rel === 'SKILL.md'))
    assert.ok(archifySkill.skillFiles.some((f) => f.rel === 'ref.md'))
    assert.ok(archifySkill.hash.startsWith('sha256:'))
    // 运行时服务返回的技能目录真实文件读取
    const officeSkill = byId.get('skill:office')
    assert.ok(officeSkill)
    assert.deepEqual(officeSkill.skillFiles.map((f) => f.rel).sort(), ['SKILL.md', 'scripts/render.md'])
    assert.ok(officeSkill.hash.startsWith('sha256:'))
    // 技能根目录扫描 + .system 跳过 + 去重
    assert.ok(byId.get('skill:ws-skill'))
    assert.ok(byId.get('skill:user-skill'))
    assert.equal(byId.has('skill:hidden'), false)
    // 预设/模型
    assert.equal(byId.get('preset:edge-collab-agent').state, 'installed')
    assert.equal(byId.get('preset:broken-preset').state, 'broken')
    assert.match(byId.get('preset:broken-preset').brokenReason, /invalid config/)
    assert.ok(byId.get('model:deepseek/deepseek-v4'))
    // Cordis 失败条目保留 broken 显因；禁用/group/disposed 不登记
    assert.equal(byId.get('plugin:@deepseek-ai/dsh-broken-mod').state, 'broken')
    assert.match(byId.get('plugin:@deepseek-ai/dsh-broken-mod').brokenReason, /load boom/)
    assert.equal(byId.has('plugin:@deepseek-ai/dsh-tool-web'), false)
    assert.equal(byId.has('plugin:cordis:group'), false)
    assert.equal(byId.has('plugin:@deepseek-ai/dsh-tool-todo'), false)
    // 类别区分：可本地加载 / 需沙箱 / 可在目标物化 / 不可导出 / 损坏
    assert.equal(byId.get('plugin:@deepseek-ai/dsh-tool-fs-search').materialization.localLoadable, true)
    assert.equal(byId.get('plugin:@deepseek-ai/dsh-tool-fs-search').materialization.exportable, true)
    assert.equal(byId.get('plugin:@deepseek-ai/dsh-tool-fs-search').materialization.cloudMaterializable, false) // host runtime 包无哈希，不可臆造
    assert.equal(byId.get('plugin:@deepseek-ai/dsh-tool-fs-search').materialization.code, 'missing_hash')
    const pwsh = byId.get('plugin:@deepseek-ai/dsh-tool-pwsh')
    assert.equal(pwsh.compatibility.local, 'requires-sandbox')
    assert.equal(pwsh.materialization.localLoadable, false)
    assert.equal(pwsh.materialization.requiresSandbox, true)
    assert.equal(byId.get('plugin:@agents-anywhere/dsh-tokens-anywhere').materialization.exportable, false)
    assert.equal(byId.get('plugin:@agents-anywhere/dsh-tokens-anywhere').materialization.code, 'ui_only')
    assert.equal(byId.get('plugin:@deepseek-ai/dsh-broken-mod').materialization.broken, true)
    // profile 本地安装且有哈希 → 可物化
    const localMat = local.materialization
    assert.equal(localMat.localLoadable, true)
    assert.equal(localMat.cloudMaterializable, true)
    assert.equal(HOST_PACKAGE_CATALOG['@deepseek-ai/dsh-tool-fs-search'].tools.includes('grep'), true)
  } finally {
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('M1 真实宿主适配器：refresh 重新读取真实磁盘/服务（新装插件与技能改动可见）', async () => {
  const fx = mkProfileFixture()
  try {
    const fake = mkCtx(fx)
    const adapter = createHostAdapter({
      ctx: fake.ctx,
      profileDir: fx.profileDir,
      dshRoot: fx.dshRoot,
      projectDir: fx.projectDir,
      platform: 'win32',
      arch: 'x64',
      hostVersion: '2.0.32-next',
    })
    let tick = 0
    const reg = createCapabilityRegistry(adapter, { now: () => '2027-01-01T00:00:0' + (tick++) + '.000Z' })
    await reg.scan()
    const profile = {
      schemaVersion: 1,
      id: 'edge-primary',
      environmentId: 'env-home',
      displayName: 'Atlas',
      runtime: { target: 'local', nodeId: null },
      capabilities: [
        { sourceId: 'plugin:@local/dsh-edge-collab', enabled: true, config: {} },
        { sourceId: 'skill:archify', enabled: true, config: {} },
      ],
      toolPolicy: { allowTools: ['glob', 'grep'], denyTools: [], readRoots: ['/ws'], writeRoots: ['/ws'] },
      revision: 1,
      pinnedVersions: {},
    }
    const before = reg.buildBundle(profile)
    assert.ok(before.items.some((i) => i.sourceId === 'skill:archify'))
    const archBefore = reg.getCapability('skill:archify').hash
    // 离线期间：用户在 profile 新装插件（真实写 package.json + node_modules 包）
    const pj = JSON.parse(readFileSync(join(fx.profileDir, 'package.json'), 'utf8'))
    pj.dependencies['@local/dsh-new-plugin'] = '1.0.0'
    writeJson(join(fx.profileDir, 'package.json'), pj)
    writeJson(join(fx.profileDir, 'node_modules', '@local', 'dsh-new-plugin', 'package.json'), { name: '@local/dsh-new-plugin', version: '1.0.0', description: 'new', tools: ['new_safe_tool'] })
    writeText(join(fx.profileDir, 'node_modules', '@local', 'dsh-new-plugin', 'index.js'), 'export const x = 1\n')
    const rr0 = await reg.refresh()
    assert.equal(rr0.ok, true)
    const added = reg.getCapability('plugin:@local/dsh-new-plugin')
    assert.ok(added, 'new plugin not visible after refresh')
    assert.equal(added.package.version, '1.0.0')
    assert.deepEqual(added.provides.tools, ['new_safe_tool'])
    // 未分配新插件：bundle 哈希不变、差异为空不触发运行时更新
    const afterUnassigned = reg.buildBundle(profile)
    assert.equal(afterUnassigned.bundleHash, before.bundleHash)
    const d0 = diffBundles(before, afterUnassigned)
    assert.equal(d0.needsRuntimeUpdate, false)
    assert.deepEqual(d0.added, [])
    // 技能内容变化（真实文件改动）+ 宿主服务技能列表新增一条 → 重扫重读
    writeText(join(fx.profileDir, 'node_modules', '@tt-a1i', 'archify-dsh', 'skills', 'archify', 'ref.md'), 'ref-2')
    fake.mutate(({ setSkills }) => setSkills([
      { name: 'office', description: 'Office skill', provider: 'dsh-office', path: join(fx.officeDir, 'SKILL.md') },
      { name: 'runtime-skill', description: 'Runtime skill', provider: 'dsh-extra', path: join(fx.officeDir, 'SKILL.md') },
    ]))
    const rr = await reg.refresh()
    assert.equal(rr.ok, true)
    assert.ok(reg.getCapability('skill:runtime-skill'))
    const archAfter = reg.getCapability('skill:archify').hash
    assert.notEqual(archAfter, archBefore)
    // 技能已分配且内容变化：bundle 哈希变化、diff 标 changed skill:archify
    const afterContent = reg.buildBundle(profile)
    assert.notEqual(afterContent.bundleHash, before.bundleHash)
    const d1 = diffBundles(afterUnassigned, afterContent)
    assert.equal(d1.needsRuntimeUpdate, true)
    assert.deepEqual(d1.changed, ['skill:archify'])
    // 显式分配新插件后才进入 bundle
    const assignedBundle = reg.buildBundle({ ...profile, capabilities: [...profile.capabilities, { sourceId: 'plugin:@local/dsh-new-plugin', enabled: true, config: {} }] })
    assert.ok(assignedBundle.items.some((i) => i.sourceId === 'plugin:@local/dsh-new-plugin'))
    const d2 = diffBundles(afterContent, assignedBundle)
    assert.deepEqual(d2.added, ['plugin:@local/dsh-new-plugin'])
    assert.equal(validateCapabilityBundle(assignedBundle).ok, true)
  } finally {
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('M1 目标不兼容定位：host 版本/OS/架构/Node ABI 字段与原因码逐项可查', async () => {
  const ctx = { adapter: {}, platform: 'win32', arch: 'x64', hostVersion: '2.0.32-next', nodeAbi: '130' }
  const arm = await normalizeHostCapability({ package: '@local/arm-plugin', version: '1.0.0', hash: 'sha256:' + 'a'.repeat(64), tools: ['x'], requires: { arch: ['arm64'], runtime: ['local'] } }, 'plugin', ctx, 0)
  assert.equal(arm.compatibility.local, 'unsupported')
  assert.equal(arm.compatibility.code, 'arch_mismatch')
  assert.match(arm.compatibility.reason, /requires arch arm64, current x64/)
  assert.equal(arm.compatibility.targets.local.code, 'arch_mismatch')
  assert.equal(arm.compatibility.targets['cloud-node'].supported, false)
  assert.deepEqual(arm.requires.arch, ['arm64'])
  assert.deepEqual(arm.compatibility.detail.requires.arch, ['arm64'])
  assert.equal(arm.compatibility.detail.arch, 'x64')
  assert.equal(arm.materialization.code, 'arch_mismatch')
  // Node ABI
  const abi = await normalizeHostCapability({ package: '@local/abi-plugin', version: '1.0.0', hash: 'sha256:' + 'b'.repeat(64), tools: ['x'], requires: { nodeAbi: '120', runtime: ['local'] } }, 'plugin', ctx, 0)
  assert.equal(abi.compatibility.code, 'node_abi_mismatch')
  assert.match(abi.compatibility.reason, /requires node ABI 120, current 130/)
  // 宿主版本
  const host = await normalizeHostCapability({ package: '@local/host-plugin', version: '1.0.0', hash: 'sha256:' + 'c'.repeat(64), tools: ['x'], requires: { hostRange: '>=9.0.0', runtime: ['local'] } }, 'plugin', ctx, 0)
  assert.equal(host.compatibility.code, 'host_version_mismatch')
  assert.equal(host.compatibility.detail.requires.hostRange, '>=9.0.0')
  // OS
  const os = await normalizeHostCapability({ package: '@local/os-plugin', version: '1.0.0', hash: 'sha256:' + 'd'.repeat(64), tools: ['x'], requires: { os: ['linux'], runtime: ['local'] } }, 'plugin', ctx, 0)
  assert.equal(os.compatibility.code, 'os_mismatch')
  // 满足条件：arch 对得上 → supported，且 target 详情可定位
  const ok = await normalizeHostCapability({ package: '@local/ok-plugin', version: '1.0.0', hash: 'sha256:' + 'e'.repeat(64), tools: ['x'], requires: { arch: ['x64', 'arm64'], os: ['win32'], hostRange: '>=2.0.0', runtime: ['local', 'cloud-sandbox'] } }, 'plugin', ctx, 0)
  assert.equal(ok.compatibility.local, 'supported')
  assert.equal(ok.compatibility.targets['cloud-node'].supported, true)
  assert.equal(ok.compatibility.detail.arch, 'x64')
  // resolveForProfile 云目标因架构不匹配显因（不是静默跳过）
  const profile = {
    schemaVersion: 1, id: 'edge-cloud', environmentId: 'env-ent', displayName: 'Atlas', runtime: { target: 'cloud-node', nodeId: 'n1' },
    capabilities: [{ sourceId: 'plugin:@local/arm-plugin', enabled: true, config: {} }],
    toolPolicy: { allowTools: ['x'], denyTools: [], readRoots: ['/ws'], writeRoots: ['/ws'] }, revision: 1, pinnedVersions: {},
  }
  const r = resolveForProfile(profile, [arm], { platform: 'win32', arch: 'x64' })
  assert.equal(r.ok, false)
  assert.equal(r.errors[0].code, 'CAPABILITY_UNSUPPORTED_LOCAL')
  assert.equal(r.errors[0].details.code, 'arch_mismatch')
  assert.match(r.errors[0].details.reason, /requires arch arm64/)
})

test('M1 适配器纯只读：不写宿主目录（扫描前后文件树/内容不变）', async () => {
  const fx = mkProfileFixture()
  try {
    const fake = mkCtx(fx)
    const snapshot = () => {
      const files = []
      const walk = (d, base) => {
        for (const ent of readdirSync(d, { withFileTypes: true })) {
          const abs = join(d, ent.name)
          const rel = base ? base + '/' + ent.name : ent.name
          if (ent.isDirectory()) walk(abs, rel)
          else files.push(rel + ':' + readFileSync(abs, 'utf8').length)
        }
      }
      walk(fx.root, '')
      return files.sort().join('|')
    }
    const before = snapshot()
    const adapter = createHostAdapter({ ctx: fake.ctx, profileDir: fx.profileDir, dshRoot: fx.dshRoot, projectDir: fx.projectDir, platform: 'win32', arch: 'x64', hostVersion: '2.0.32-next' })
    const reg = createCapabilityRegistry(adapter)
    await reg.scan()
    await reg.refresh()
    assert.equal(snapshot(), before)
    assert.equal(adapter.platform, 'win32')
    assert.equal(adapter.arch, 'x64')
    assert.equal(adapter.hostVersion, '2.0.32-next')
    // scanCapabilities 直接注入适配器也能返回同样条目
    const direct = await scanCapabilities(adapter)
    assert.equal(direct.ok, true)
    assert.ok(direct.items.some((e) => e.sourceId === 'skill:archify'))
  } finally {
    rmSync(fx.root, { recursive: true, force: true })
  }
})
