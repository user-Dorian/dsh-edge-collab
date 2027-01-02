// M1 真实宿主能力源适配器（阶段 A 收口）
// 依据 specs/004-edge-agent-next-gen/design/runtime-coexistence.md §3/§5、architecture.md §16(M1)。
//
// 数据来源全部来自真实宿主（只读，不安装、不写宿主）：
//   1) 宿主运行时服务（可选 ctx）：ctx.get('pluginInventory').list() 已加载 Cordis 条目与预设组合、
//      ctx.get('skills').list({cwd}) 技能目录、ctx.get('agentPresets').list() 预设、
//      ctx.get('agentDefaultModel').currentSelection() 默认模型。
//   2) 本机 profile 目录（profileDir）：package.json 依赖 + node_modules/<pkg>/package.json 实际安装清单，
//      以及包内 skills/<id>/SKILL.md 技能目录。
//   3) 技能根目录（skillRoots 或默认：项目 .dsh/skills、.agents/skills；用户 ~/.dsh/skills、~/.agents/skills）。
// 每次 list/refresh 都重新读取（无内部缓存），离线新装插件重扫即见，未分配项不触发运行时更新（见 buildBundle/diffBundles）。
//
// 纯只读适配器：可注入任意目录与服务，便于单测与集成层接线。

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, basename, relative, sep, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { scanCapabilities } from './m1-capability-registry.mjs'

export const M1_HOST_ADAPTER_VERSION = 1

/** 宿主已装插件能力目录（真实宿主包名 → 模型工具/技能/运行要求）。
 *  只映射真实宿主提供的插件；未列出的包按 package.json 实际内容扫描，不臆造工具。 */
export const HOST_PACKAGE_CATALOG = Object.freeze({
  // 0.2.25 本地能力基线（复用宿主单份安装）
  '@deepseek-ai/dsh-tool-fs': { label: '文件读写', tools: ['read', 'read_image', 'write', 'edit', 'apply_patch'] },
  '@deepseek-ai/dsh-tool-fs-search': { label: '搜索工具', tools: ['glob', 'grep'] },
  '@deepseek-ai/dsh-skill-filesystem': { label: '技能目录发现', tools: [] },
  '@deepseek-ai/dsh-tool-skill': { label: '技能加载', tools: ['skill'] },
  '@deepseek-ai/dsh-tool-document': { label: '文档工具', tools: ['document_render', 'document_convert', 'document_recalculate'] },
  '@deepseek-ai/dsh-skill-office': { label: 'Office 技能', tools: [], skills: ['office'] },
  '@deepseek-ai/dsh-skill': { label: '技能注册表', tools: [] },
  '@deepseek-ai/dsh-tool-goal': { label: '目标工具', tools: ['get_goal', 'create_goal', 'update_goal'] },
  '@deepseek-ai/dsh-tool-todo': { label: '待办工具', tools: ['todo_write'] },
  '@deepseek-ai/dsh-tool-present': { label: '展示工具', tools: ['present'] },
  '@deepseek-ai/dsh-plan-mode': { label: '计划模式', tools: ['exit_plan_mode'] },
  // 本插件与本地已装技能包
  '@local/dsh-edge-collab': { label: '对外协作', tools: ['a2a_send', 'a2a_contacts_list', 'a2a_edge_workspace_info'], ui: true },
  '@tt-a1i/archify-dsh': { label: 'Archify 架构图技能', tools: [], skills: ['archify'], skillOnly: true },
  // 需沙箱 / 弹窗来源 / 外泄面（本地禁用，分类由 m1-compat 决定）
  '@deepseek-ai/dsh-tool-pwsh': { label: 'PowerShell 宿主 shell', tools: ['pwsh', 'host_shell'] },
  '@deepseek-ai/dsh-tool-bash': { label: 'Bash 宿主 shell', tools: ['bash', 'host_shell'] },
  '@deepseek-ai/dsh-tool-terminal': { label: '终端', tools: ['terminal'] },
  '@deepseek-ai/dsh-tool-schedule': { label: '定时任务', tools: ['schedule_create', 'schedule_list', 'schedule_delete'] },
  '@deepseek-ai/dsh-tool-jobs': { label: '后台任务', tools: ['job_list', 'job_output', 'job_kill'] },
  '@deepseek-ai/dsh-tool-web': { label: '联网搜索/抓取', tools: ['web_search', 'web_fetch'] },
  '@deepseek-ai/dsh-tool-subagent': { label: '子智能体', tools: ['subagent'] },
  '@deepseek-ai/dsh-tool-subagent-control': { label: '子智能体控制', tools: ['subagent_control'] },
  '@deepseek-ai/dsh-agent-team': { label: '代理团队', tools: ['team_create', 'team_send', 'team_wait'] },
  '@deepseek-ai/dsh-tool-ask-user': { label: '交互提问', tools: ['ask_user_question'] },
  '@deepseek-ai/dsh-plugin-manager': { label: '插件管理', tools: ['plugin_install', 'plugin_uninstall', 'plugin_list'] },
  '@local/dsh-aios-sandbox': { label: 'AIOS 沙箱', tools: ['host_shell', 'host_file_transfer', 'sandbox_shell'] },
  // 纯 UI 插件（无模型工具）
  '@agents-anywhere/dsh-tokens-anywhere': { label: 'Tokens Anywhere', tools: [], uiOnly: true },
  '@deepseek-ai/dsh-experimental-plugin-market-bundle': { label: '插件市场', tools: [], uiOnly: true },
  '@deepseek-ai/dsh-client-ui-plugin-manager': { label: '插件管理 UI', tools: [], uiOnly: true },
})

function str(v) {
  return typeof v === 'string' ? v.trim() : ''
}

function safeReadJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function serviceOf(ctx, name) {
  if (!ctx) return null
  try {
    if (typeof ctx.get === 'function') return ctx.get(name) ?? null
    if (ctx[name] !== undefined) return ctx[name]
  } catch { /* unavailable service → null */ }
  return null
}

function packageDirOf(profileDir, name) {
  if (!profileDir || !name) return null
  const parts = String(name).split('/')
  const dir = join(profileDir, 'node_modules', ...parts)
  try {
    if (existsSync(join(dir, 'package.json'))) return dir
  } catch { /* ignore */ }
  return null
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

function listFilesBounded(rootDir, { maxFiles = 500, maxBytes = 32 * 1024 * 1024 } = {}) {
  const out = []
  let total = 0
  const visited = new Set()
  const walk = (dir, relBase) => {
    if (out.length >= maxFiles || total > maxBytes) return
    let st
    try { st = statSync(dir) } catch { return }
    let real = dir
    try { real = resolve(dir) } catch { /* ignore */ }
    if (visited.has(real)) return
    visited.add(real)
    for (const ent of safeReaddir(dir)) {
      if (out.length >= maxFiles || total > maxBytes) return
      if (ent.name === 'node_modules' || ent.name === '.git') continue
      const abs = join(dir, ent.name)
      const rel = relBase ? relBase + '/' + ent.name : ent.name
      let st2
      try { st2 = statSync(abs) } catch { continue }
      if (st2.isDirectory()) walk(abs, rel)
      else if (st2.isFile()) {
        if (st2.size > 8 * 1024 * 1024) continue
        out.push({ abs, rel, size: st2.size })
        total += st2.size
      }
    }
  }
  if (existsSync(rootDir)) walk(rootDir, '')
  return out
}

function sha256Buf(buf) {
  return 'sha256:' + createHash('sha256').update(buf).digest('hex')
}

function parseFrontmatter(text) {
  const m = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(String(text ?? ''))
  if (!m) return {}
  const out = {}
  for (const line of m[1].split(/\r?\n/)) {
    const mm = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line.trim())
    if (!mm) continue
    let val = mm[2].trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1)
    out[mm[1]] = val
  }
  return out
}

/** 读取技能目录里的 SKILL.md 头信息（真实文件）。 */
export function readSkillMeta(skillDir) {
  const md = join(skillDir, 'SKILL.md')
  if (!existsSync(md)) return null
  let text = ''
  try { text = readFileSync(md, 'utf8') } catch { return null }
  const fm = parseFrontmatter(text)
  const pkg = safeReadJson(join(skillDir, 'package.json'))
  const id = str(fm.name) || str(pkg?.name) || basename(skillDir)
  const version = str(pkg?.version) || str(fm.version) || str(fm['metadata.version']) || null
  return {
    id,
    name: id,
    description: str(fm.description).slice(0, 300),
    version,
    path: md,
    skillDir,
  }
}

function detectSkillDirs(pkgDir) {
  const out = []
  if (!pkgDir) return out
  const skillsRoot = join(pkgDir, 'skills')
  if (!existsSync(skillsRoot)) return out
  // 直接子目录含 SKILL.md（archify / office 布局）
  for (const ent of safeReaddir(skillsRoot)) {
    if (!ent.isDirectory()) continue
    const dir = join(skillsRoot, ent.name)
    const meta = readSkillMeta(dir)
    if (meta) out.push(meta)
  }
  // skills 根本身即单个技能
  if (out.length === 0) {
    const meta = readSkillMeta(skillsRoot)
    if (meta) out.push(meta)
  }
  return out
}

function scanSkillRoot(root, source) {
  const out = []
  if (!root || !existsSync(root)) return out
  for (const ent of safeReaddir(root)) {
    if (!ent.isDirectory()) continue
    if (ent.name === '.system' || ent.name.startsWith('_')) continue
    const dir = join(root, ent.name)
    const meta = readSkillMeta(dir)
    if (meta) out.push({ ...meta, source, provider: 'skill-filesystem' })
  }
  const self = readSkillMeta(root)
  if (out.length === 0 && self) out.push({ ...self, source, provider: 'skill-filesystem' })
  return out
}

function catalogRecordFor(packageName, manifest, source) {
  const cat = HOST_PACKAGE_CATALOG[packageName] || null
  const tools = Array.isArray(manifest?.tools) ? manifest.tools.slice() : (cat?.tools ? cat.tools.slice() : [])
  const skills = Array.isArray(manifest?.skills) ? manifest.skills.slice() : (cat?.skills ? cat.skills.slice() : [])
  const rec = {
    package: packageName,
    name: cat?.label || str(manifest?.displayName) || str(manifest?.description).slice(0, 40) || packageName,
    source,
    tools,
    skills,
  }
  if (manifest?.version) rec.version = String(manifest.version)
  else if (cat) rec.version = 'bundled'
  if (cat?.ui) rec.ui = true
  if (cat?.uiOnly) { rec.ui = true; rec.uiOnly = true }
  if (cat?.skillOnly) rec.skillOnly = true
  const os = manifest?.os || manifest?.requires?.os
  if (Array.isArray(os) && os.length) rec.requires = { ...(rec.requires || {}), os, ...(manifest?.requires?.runtime ? { runtime: manifest.requires.runtime } : {}) }
  const cpu = manifest?.cpu || manifest?.requires?.arch
  if (Array.isArray(cpu) && cpu.length) rec.arch = cpu
  if (manifest?.requires?.hostRange) rec.requires = { ...(rec.requires || {}), hostRange: manifest.requires.hostRange }
  if (manifest?.nodeAbi) rec.nodeAbi = String(manifest.nodeAbi)
  if (manifest?.peerDependencies || manifest?.bundleDependencies) { /* 不臆造 */ }
  return rec
}

/**
 * 创建真实宿主能力源适配器。
 * @param {object} options
 * @param {object} [options.ctx] 宿主上下文（Cordis ctx：提供 get('pluginInventory'|'tools'|'skills'|'agentPresets'|'agentDefaultModel')）
 * @param {string} [options.profileDir] DSH profile 目录（含 package.json 与 node_modules；默认从 DSH_HOME/profiles/desktop 探测）
 * @param {string} [options.dshRoot] DSH 根（默认 process.env.DSH_HOME 或 ~/.dsh）
 * @param {string} [options.projectDir] 项目/工作区目录（技能根 .dsh/skills、.agents/skills）
 * @param {Array<string|{path:string,source?:string}>} [options.skillRoots] 额外/覆盖技能根
 * @param {string} [options.hostVersion] 宿主运行时版本
 * @param {string} [options.platform] 默认 process.platform
 * @param {string} [options.arch] 默认 process.arch
 * @param {string} [options.nodeAbi] 默认 process.versions.modules
 * @param {Array|Function} [options.modelProfiles] 模型配置来源（可选）
 */
export function createHostAdapter(options = {}) {
  const dshRoot = options.dshRoot || process.env.DSH_HOME || join(homedir(), '.dsh')
  const profileDir = options.profileDir !== undefined
    ? options.profileDir
    : (options.ctx ? null : (existsSync(join(dshRoot, 'profiles', 'desktop', 'package.json')) ? join(dshRoot, 'profiles', 'desktop') : null))
  const projectDir = options.projectDir || process.cwd()
  const platform = options.platform || process.platform
  const arch = options.arch || process.arch
  const hostVersion = str(options.hostVersion) || str(process.env.DSH_HOST_VERSION) || null
  const nodeAbi = str(options.nodeAbi) || str(process.versions?.modules) || null
  const ctx = options.ctx || null

  function profilePackageNames() {
    if (!profileDir) return []
    const pkg = safeReadJson(join(profileDir, 'package.json'))
    const deps = (pkg && pkg.dependencies && typeof pkg.dependencies === 'object') ? Object.keys(pkg.dependencies) : []
    return deps
  }

  function readProfilePackages() {
    const out = []
    for (const dep of profilePackageNames()) {
      const dir = packageDirOf(profileDir, dep)
      const manifest = dir ? safeReadJson(join(dir, 'package.json')) : null
      if (!manifest) continue
      const rec = catalogRecordFor(dep, manifest, 'profile-installed')
      if (manifest.version) rec.version = String(manifest.version)
      rec.packageDir = dir
      // 包内技能目录真实扫描
      const skillDirs = detectSkillDirs(dir)
      if (skillDirs.length) {
        rec.skills = [...new Set([...(rec.skills || []), ...skillDirs.map((s) => s.id)])]
        rec._skillDirs = skillDirs
      }
      // 包名/描述等展示字段
      if (manifest.description) rec.description = String(manifest.description).slice(0, 120)
      out.push(rec)
    }
    return out
  }

  async function readRuntimeInventory() {
    const inv = serviceOf(ctx, 'pluginInventory')
    if (!inv || typeof inv.list !== 'function') return []
    let snap = null
    try { snap = await inv.list() } catch { return [] }
    const entries = Array.isArray(snap?.entries) ? snap.entries : []
    const out = []
    for (const e of entries) {
      const mod = str(e?.moduleName)
      if (!mod || mod.startsWith('cordis:') || mod.startsWith('group:')) continue
      if (e.enabled === false) continue
      if (e.fiberPhase === null || e.fiberPhase === 'disposed' || e.fiberPhase === 'unloading') continue
      const pkgDir = packageDirOf(profileDir, mod)
      const manifest = pkgDir ? safeReadJson(join(pkgDir, 'package.json')) : null
      const rec = catalogRecordFor(mod, manifest, 'host-runtime')
      if (!manifest?.version && e?.meta?.version) rec.version = String(e.meta.version)
      else if (manifest?.version) rec.version = String(manifest.version)
      else if (!rec.version) rec.version = hostVersion || null
      if (e?.meta && typeof e.meta === 'object') {
        if (str(e.meta.title)) rec.name = str(e.meta.title)
        if (str(e.meta.description)) rec.description = str(e.meta.description).slice(0, 120)
        if (str(e.meta.integrity)) rec.integrity = str(e.meta.integrity)
        else if (str(e.meta.hash)) rec.hash = str(e.meta.hash)
        if (str(e.meta.version)) rec.version = str(e.meta.version)
      }
      if (e.fiberPhase === 'failed') {
        rec.state = 'broken'
        rec.brokenReason = str(e.diagnostic) || 'Cordis fiber failed'
      }
      if (pkgDir) rec.packageDir = pkgDir
      if (pkgDir) {
        const skillDirs = detectSkillDirs(pkgDir)
        if (skillDirs.length) {
          rec.skills = [...new Set([...(rec.skills || []), ...skillDirs.map((s) => s.id)])]
          rec._skillDirs = skillDirs
        }
      }
      // 预设组合内的模块行（inventory.agentPresets[].rows）也算已加载清单的来源之一
      rec._loadedEntryId = str(e.entryId) || undefined
      out.push(rec)
    }
    // 预设组合：只登记 preset 自身能力（不把组合行重复算作顶层插件；若顶层无该模块，可补一条 preset 行说明）
    return out
  }

  async function listPlugins() {
    const runtime = await readRuntimeInventory()
    const installed = readProfilePackages()
    const byPkg = new Map()
    for (const r of installed) byPkg.set(r.package, r)
    for (const r of runtime) {
      const prev = byPkg.get(r.package)
      if (prev) {
        byPkg.set(r.package, {
          ...prev,
          ...r,
          tools: [...new Set([...(prev.tools || []), ...(r.tools || [])])],
          skills: [...new Set([...(prev.skills || []), ...(r.skills || [])])],
          _skillDirs: [...(prev._skillDirs || []), ...(r._skillDirs || [])],
          packageDir: r.packageDir || prev.packageDir,
          // runtime 状态优先
          ...(r.state ? { state: r.state } : {}),
          ...(r.brokenReason ? { brokenReason: r.brokenReason } : {}),
        })
      } else byPkg.set(r.package, r)
    }
    return [...byPkg.values()]
  }

  function defaultSkillRoots() {
    if (Array.isArray(options.skillRoots)) {
      return options.skillRoots.map((r) => (typeof r === 'string' ? { path: r, source: 'skill-root' } : { path: r?.path, source: r?.source || 'skill-root' })).filter((r) => r.path)
    }
    const roots = []
    const home = process.env.USERPROFILE || process.env.HOME || homedir()
    roots.push({ path: join(projectDir, '.dsh', 'skills'), source: 'project-dsh' })
    roots.push({ path: join(projectDir, '.agents', 'skills'), source: 'project-agents' })
    roots.push({ path: join(dshRoot, 'skills'), source: 'user-dsh' })
    roots.push({ path: join(home, '.agents', 'skills'), source: 'user-agents' })
    if (str(process.env.DSH_BUNDLED_SKILL_DIR)) roots.push({ path: str(process.env.DSH_BUNDLED_SKILL_DIR), source: 'host-bundled' })
    return roots
  }

  async function listSkills() {
    const out = []
    const seen = new Set()
    // 本机 profile 已装包内 skills/<id>/SKILL.md（如 archify-dsh）真实扫描
    for (const rec of readProfilePackages()) {
      for (const meta of rec._skillDirs || []) {
        if (!meta?.id || seen.has(meta.id)) continue
        seen.add(meta.id)
        out.push({
          id: meta.id,
          name: meta.name || meta.id,
          description: meta.description || '',
          version: meta.version || null,
          source: rec.source || 'profile-installed',
          provider: rec.package || null,
          path: meta.path,
          skillDir: meta.skillDir,
        })
      }
    }
    const skillsSvc = serviceOf(ctx, 'skills')
    if (skillsSvc && typeof skillsSvc.list === 'function') {
      let rows = []
      try { rows = await skillsSvc.list({ cwd: projectDir }) } catch { rows = [] }
      for (const s of Array.isArray(rows) ? rows : []) {
        const id = str(s?.name)
        if (!id || seen.has(id)) continue
        seen.add(id)
        const skillDir = s?.path ? dirname(String(s.path)) : (s?.resourceBase?.kind === 'directory' ? String(s.resourceBase.path) : null)
        const meta = skillDir ? readSkillMeta(skillDir) : null
        out.push({
          id,
          name: id,
          description: str(s?.description).slice(0, 300),
          version: str(meta?.version) || null,
          source: str(s?.provider) ? ('host-skill:' + str(s.provider)) : 'host-skill',
          provider: str(s?.provider) || null,
          path: s?.path ? String(s.path) : (meta?.path || null),
          skillDir: skillDir || null,
        })
      }
    }
    for (const root of defaultSkillRoots()) {
      for (const s of scanSkillRoot(root.path, root.source)) {
        if (seen.has(s.id)) continue
        seen.add(s.id)
        out.push({
          id: s.id,
          name: s.id,
          description: s.description,
          version: s.version,
          source: s.source,
          provider: s.provider,
          path: s.path,
          skillDir: s.skillDir,
        })
      }
    }
    return out
  }

  async function listPresets() {
    const svc = serviceOf(ctx, 'agentPresets')
    if (!svc || typeof svc.list !== 'function') return []
    let rows = []
    try { rows = await svc.list() } catch { return [] }
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      id: str(r?.id),
      name: str(r?.name) || str(r?.id),
      description: str(r?.description),
      order: typeof r?.order === 'number' ? r.order : undefined,
      source: 'host-preset',
      ...(r?.broken ? { state: 'broken', brokenReason: typeof r.broken === 'string' ? r.broken : 'preset broken' } : {}),
    }))
  }

  async function listModelProfiles() {
    if (typeof options.modelProfiles === 'function') {
      const rows = await options.modelProfiles()
      return Array.isArray(rows) ? rows : []
    }
    if (Array.isArray(options.modelProfiles)) return options.modelProfiles
    const out = []
    const dm = serviceOf(ctx, 'agentDefaultModel')
    if (dm && typeof dm.currentSelection === 'function') {
      try {
        const cur = await dm.currentSelection()
        if (cur && (cur.model || cur.provider)) {
          out.push({
            id: [cur.provider, cur.model].filter(Boolean).join('/'),
            name: cur.model ? String(cur.model) : String(cur.provider),
            provider: cur.provider ? String(cur.provider) : undefined,
            model: cur.model ? String(cur.model) : undefined,
            source: 'host-default-model',
          })
        }
      } catch { /* ignore */ }
    }
    const modelsSvc = serviceOf(ctx, 'models')
    if (modelsSvc && typeof modelsSvc.list === 'function') {
      try {
        const rows = await modelsSvc.list()
        for (const m of Array.isArray(rows) ? rows : []) {
          const id = str(m?.id ?? m?.model ?? m?.name)
          if (id && !out.some((x) => x.id === id)) out.push({ id, name: str(m?.name) || id, version: str(m?.version) || undefined, source: 'host-model' })
        }
      } catch { /* ignore */ }
    }
    return out
  }

  async function readSkillFiles(raw) {
    const dir = raw?.skillDir || (raw?.path ? dirname(String(raw.path)) : null)
    if (!dir) return []
    if (!existsSync(dir)) return []
    const files = listFilesBounded(dir, { maxFiles: 300, maxBytes: 16 * 1024 * 1024 })
    const out = []
    for (const f of files) {
      try {
        const buf = readFileSync(f.abs)
        out.push({ rel: f.rel, sha256: sha256Buf(buf) })
      } catch { /* skip unreadable single file */ }
    }
    return out
  }

  async function hashPackage(raw) {
    const dir = raw?.packageDir
    if (!dir || !existsSync(dir)) return null
    const files = listFilesBounded(dir, { maxFiles: 600, maxBytes: 32 * 1024 * 1024 })
    if (!files.length) return null
    const rows = []
    for (const f of files) {
      try {
        rows.push({ rel: f.rel, sha256: sha256Buf(readFileSync(f.abs)) })
      } catch { /* skip */ }
    }
    if (!rows.length) return null
    rows.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
    return sha256Buf(JSON.stringify(rows))
  }

  return {
    platform,
    arch,
    nodeAbi,
    hostVersion,
    nodeVersion: process.versions?.node || null,
    profileDir,
    dshRoot,
    projectDir,
    listPlugins,
    listSkills,
    listPresets,
    listModelProfiles,
    readSkillFiles,
    hashPackage,
  }
}

/** 便捷入口：创建真实宿主适配器并扫描（等价 scanCapabilities(createHostAdapter(opts), opts)）。 */
export async function scanHostCapabilities(options = {}) {
  const adapter = createHostAdapter(options)
  const res = await scanCapabilities(adapter, options)
  return { ...res, adapter }
}
