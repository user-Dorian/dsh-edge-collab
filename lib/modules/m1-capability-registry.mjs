// M1 能力源注册表（阶段 A）
// 依据 specs/004-edge-agent-modules/architecture.md §1 M1 / §7 M1 / §15 / §16。
//
// 职责：从注入的宿主适配器（hostAdapter）扫描已装插件/技能/预设/模型配置，登记为单一仓库
// 条目 CapabilitySourceEntry[]；提供查询、按 profile 解析（resolveForProfile）与能力包导出
// （buildBundle → CapabilityBundle，供 M4 远端物化）。不复制宿主安装、不写盘、不做分配存储、
// 不做工具执行/围栏（M2/M3/M4 职责）。
//
// 纯 ESM：只依赖 node:crypto（经 m1-hash）与 M0 契约；宿主服务一律经 hostAdapter 参数注入。
//
// hostAdapter 形状（方法可同步或返回 Promise；缺省的方法按空列表处理）：
//   {
//     hostVersion?: '2.0.32', platform?: 'win32',
//     listPlugins?(), listSkills?(), listPresets?(), listModelProfiles?(),
//     listCapabilities?() -> 带 kind 的混合列表（可选，替代上面分列表）,
//     access：也可以直接给数组属性 plugins/skills/presets/modelProfiles,
//     readSkillFiles?(rawSkill) -> [{rel, content?|sha256?}],
//     hashPackage?(rawPlugin) -> 'sha256:...'
//   }

import {
  SCHEMA_VERSION,
  ERRORS,
  CAPABILITY_KINDS,
  CAPABILITY_STATES,
  makeError,
  validateCapabilityEntry,
  validateCapabilityBundle,
  validateProfile,
  normalizeRuntimeTarget,
} from '../contracts/index.mjs'
import {
  sha256Prefixed,
  normalizeHash,
  hashFileList,
  hashCanonical,
  canonicalValue,
  canonicalJson,
} from './m1-hash.mjs'
import {
  classifyCompatibility,
  normalizePlatform,
  normalizeOsList,
  normalizeArch,
  normalizeArchList,
  findPopupProneTools,
  findSandboxFlags,
} from './m1-compat.mjs'

export const M1_VERSION = 1

// ── 基础归一化 ──────────────────────────────────────────────────────────────

function str(v) {
  return typeof v === 'string' ? v.trim() : ''
}

function uniqueStrings(arr) {
  if (!Array.isArray(arr)) return []
  const out = []
  for (const x of arr) {
    if (typeof x !== 'string') continue
    const s = x.trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

function rawPackageName(raw, kind) {
  if (typeof raw?.package === 'string' && raw.package.trim()) return raw.package.trim()
  const cand = raw?.packageName ?? raw?.package?.name ?? raw?.pkg ?? raw?.id ?? raw?.name
  return str(cand)
}

function rawName(raw, fallback) {
  return str(raw?.displayName ?? raw?.title ?? raw?.label ?? raw?.name ?? raw?.id) || fallback
}

function rawVersion(raw) {
  return str(raw?.version ?? raw?.package?.version ?? raw?.pkg?.version)
}

function rawDeclaredHash(raw) {
  const cands = [raw?.hash, raw?.integrity, raw?.package?.integrity, raw?.pkg?.integrity]
  for (const c of cands) {
    const h = normalizeHash(c)
    if (h) return h
  }
  return null
}

function normalizeRawFile(f, idx) {
  if (typeof f === 'string') return { rel: f.trim(), sha256: null }
  if (!f || typeof f !== 'object') return { rel: '', sha256: null }
  const rel = str(f.rel ?? f.path ?? f.name ?? ('file-' + idx))
  let sha = normalizeHash(f.sha256 ?? f.hash)
  if (!sha && typeof f.content === 'string') sha = sha256Prefixed(f.content)
  if (!sha && f.sha256 === null) sha = null
  return { rel, sha256: sha }
}

function normalizeFilesList(list) {
  if (!Array.isArray(list)) return { files: [], bad: [] }
  const files = []
  const bad = []
  list.forEach((f, i) => {
    const n = normalizeRawFile(f, i)
    if (!n.rel) bad.push('file missing rel at index ' + i)
    else if (!n.sha256) bad.push('file missing hash: ' + n.rel)
    else files.push({ rel: n.rel, sha256: n.sha256 })
  })
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  return { files, bad }
}

function normalizeRequires(raw, tools, sandboxFlags) {
  const src = (raw?.requires && typeof raw.requires === 'object' && !Array.isArray(raw.requires)) ? raw.requires : {}
  const dangerous = findPopupProneTools(tools).length > 0 || sandboxFlags.length > 0
  let runtime = Array.isArray(src.runtime)
    ? src.runtime.filter((v) => v === 'local' || v === 'cloud-sandbox')
    : []
  if (Array.isArray(src.runtime) && src.runtime.some((v) => v === 'cloud' || v === 'cloud-node' || v === 'cloud-sandbox')) {
    if (!runtime.includes('cloud-sandbox')) runtime.push('cloud-sandbox')
  }
  if (runtime.length === 0) runtime = dangerous ? ['cloud-sandbox'] : ['local', 'cloud-sandbox']
  if (dangerous) runtime = ['cloud-sandbox']
  const out = {}
  const hostRange = str(src.hostRange ?? raw?.hostRange)
  if (hostRange) out.hostRange = hostRange
  const os = normalizeOsList(src.os ?? raw?.os)
  if (os.length) out.os = os
  const arch = normalizeArchList(src.arch ?? src.cpu ?? raw?.arch ?? raw?.cpu)
  if (arch.length) out.arch = arch
  const nodeAbi = str(src.nodeAbi ?? raw?.nodeAbi)
  if (nodeAbi) out.nodeAbi = nodeAbi
  out.runtime = runtime
  if (typeof src.python === 'boolean') out.python = src.python
  return out
}

function normalizeConfigSchema(raw) {
  const s = raw?.configSchema
  if (s && typeof s === 'object' && !Array.isArray(s)) return s
  return { type: 'object', properties: {} }
}

function normalizeDataDirs(raw) {
  if (!Array.isArray(raw?.dataDirs)) return []
  return uniqueStrings(raw.dataDirs)
}

function normalizeState(raw) {
  const s = raw?.state
  if (s === 'installed' || s === 'updating' || s === 'broken') return s
  return 'installed'
}

function brokenReasonOf(raw, kind, pkgName, version) {
  const explicit = str(raw?.brokenReason ?? raw?.error)
  if (explicit) return explicit
  if (raw?.state === 'broken') return 'marked broken by host adapter'
  if (raw?.state !== undefined && !CAPABILITY_STATES.includes(raw.state)) return 'unknown capability state: ' + String(raw.state)
  if (kind === 'plugin' && !pkgName) return 'missing package name'
  if (kind === 'plugin' && !version) return 'missing package version'
  return null
}

function makeBrokenEntry({ sourceId, kind, name, reason, raw }) {
  const entry = {
    sourceId,
    kind,
    name: name || sourceId,
    source: str(raw?.source ?? raw?.origin) || 'unknown',
    provides: { tools: [], skills: [], ui: false },
    executionSides: { ui: 'none', runtime: 'none', skillOnly: false },
    requires: { runtime: ['local', 'cloud-sandbox'] },
    configSchema: { type: 'object', properties: {} },
    dataDirs: [],
    state: 'broken',
    compatibility: {
      local: 'unsupported',
      reason: reason || 'broken',
      code: 'broken',
      targets: {
        local: { supported: false, local: 'unsupported', reason: reason || 'broken', code: 'broken' },
        'cloud-node': { supported: false, local: 'unsupported', reason: reason || 'broken', code: 'broken' },
      },
    },
    brokenReason: reason || 'broken',
  }
  entry.materialization = classifyMaterialization(entry)
  return entry
}

/** 能力可用面分类（runtime-coexistence §3/§5）：区分
 *  - localLoadable：可本地加载（非损坏且本地兼容 supported）
 *  - requiresSandbox：需沙箱（本地不可挂载，云目标可物化）
 *  - cloudMaterializable：可在目标物化（运行项 + 云目标兼容 + 有哈希）
 *  - exportable：可导出为能力包项（非 UI-only/model/preset）
 *  - broken：损坏
 *  附 code/reason 便于定位不兼容原因（host 版本/OS/架构/缺哈希等）。
 *  纯函数，不写宿主。 */
export function classifyMaterialization(entry) {
  const e = entry && typeof entry === 'object' ? entry : {}
  const broken = e.state === 'broken'
  const compat = e.compatibility && typeof e.compatibility === 'object' ? e.compatibility : {}
  const localT = compat.targets?.local
  const cloudT = compat.targets?.['cloud-node']
  const local = localT?.local ?? compat.local ?? 'unsupported'
  const sides = e.executionSides && typeof e.executionSides === 'object' ? e.executionSides : {}
  const kind = String(e.kind ?? '')
  const runtimeSide = sides.runtime === 'required' || sides.skillOnly === true || kind === 'skill'
  const exportable = !broken && runtimeSide && kind !== 'model-profile' && kind !== 'preset'
  let code = null
  let reason = null
  if (broken) {
    code = 'broken'
    reason = compat.reason ?? e.brokenReason ?? 'broken'
  } else if (!runtimeSide) {
    code = sides.ui === 'local' ? 'ui_only' : 'non_runtime'
    reason = code === 'ui_only' ? 'UI-only plugin; not materialized to runtime' : 'non-runtime capability; not exported'
  } else if (local === 'requires-sandbox') {
    code = localT?.code ?? 'requires_sandbox'
    reason = localT?.reason ?? compat.reason ?? 'requires sandbox'
  } else if (cloudT && cloudT.supported === false) {
    code = cloudT.code ?? 'cloud_target_unsupported'
    reason = cloudT.reason ?? 'target runtime incompatible'
  } else if (runtimeSide && !e.hash) {
    code = 'missing_hash'
    reason = 'missing capability hash; cannot materialize or export'
  }
  const localLoadable = !broken && local === 'supported'
  const cloudMaterializable = !broken && runtimeSide && kind !== 'model-profile' && kind !== 'preset'
    && (cloudT ? cloudT.supported !== false : true) && !!e.hash
  return {
    localLoadable,
    requiresSandbox: local === 'requires-sandbox',
    cloudMaterializable,
    exportable,
    broken,
    code,
    reason,
  }
}

// ── 各类记录归一化 ──────────────────────────────────────────────────────────

async function normalizePlugin(raw, ctx, index) {
  const pkgName = rawPackageName(raw, 'plugin')
  const version = rawVersion(raw)
  const sourceId = 'plugin:' + (pkgName || ('invalid-' + index))
  const name = rawName(raw, pkgName || sourceId)
  const broken = brokenReasonOf(raw, 'plugin', pkgName, version)
  if (broken && !pkgName) return makeBrokenEntry({ sourceId, kind: 'plugin', name, reason: broken, raw })

  const tools = uniqueStrings(raw?.tools ?? raw?.provides?.tools ?? raw?.capabilities?.tools)
  const skills = uniqueStrings(raw?.skills ?? raw?.provides?.skills)
  const uiFlag = raw?.ui === true || raw?.provides?.ui === true || raw?.executionSides?.ui === 'local' || raw?.hasUi === true
  const skillOnly = raw?.skillOnly === true || raw?.executionSides?.skillOnly === true
  const runtimeNone = raw?.uiOnly === true || raw?.executionSides?.runtime === 'none'
  const executionSides = { ui: uiFlag ? 'local' : 'none', runtime: runtimeNone ? 'none' : 'required', skillOnly }

  // 包文件哈希（如适配器提供 files/bundleFiles/content 或 hashPackage）
  let filesHash = null
  let filesBad = []
  if (Array.isArray(raw?.files) || Array.isArray(raw?.bundleFiles)) {
    const nf = normalizeFilesList(raw.files ?? raw.bundleFiles)
    filesBad = nf.bad
    filesHash = nf.files.length ? hashFileList(nf.files) : null
  }
  let declared = rawDeclaredHash(raw)
  if (!declared && typeof ctx.adapter.hashPackage === 'function') {
    try {
      declared = normalizeHash(await ctx.adapter.hashPackage(raw))
    } catch { /* adapter hash failure → 视为缺哈希，不崩溃整次扫描 */ }
  }
  const hash = declared ?? filesHash
  const brokenFiles = filesBad.length ? 'package files invalid: ' + filesBad[0] : null
  const sandboxFlags = findSandboxFlags(raw)
  const requires = normalizeRequires(raw, tools, sandboxFlags)
  const state = broken || brokenFiles ? 'broken' : normalizeState(raw)
  const compat = classifyCompatibility({
    tools,
    requires,
    state,
    brokenReason: broken || brokenFiles,
    platform: ctx.platform,
    hostVersion: ctx.hostVersion,
    arch: ctx.arch,
    nodeAbi: ctx.nodeAbi,
    explicit: raw?.compatibility && typeof raw.compatibility === 'object' ? raw.compatibility : null,
    sandboxFlags,
  })
  const entry = {
    sourceId,
    kind: 'plugin',
    name,
    source: str(raw?.source ?? raw?.origin) || 'unknown',
    package: { name: pkgName, ...(version ? { version } : {}) },
    provides: { tools, skills, ui: uiFlag },
    executionSides,
    requires,
    configSchema: normalizeConfigSchema(raw),
    dataDirs: normalizeDataDirs(raw),
    state,
    compatibility: compat,
  }
  if (hash) entry.hash = hash
  if (state === 'broken') entry.brokenReason = broken || brokenFiles
  entry.materialization = classifyMaterialization(entry)
  return entry
}

async function collectSkillFiles(raw, ctx) {
  let rawFiles = null
  if (Array.isArray(raw?.files)) rawFiles = raw.files
  if ((!rawFiles || rawFiles.length === 0) && typeof ctx.adapter.readSkillFiles === 'function') {
    const res = await ctx.adapter.readSkillFiles(raw)
    if (Array.isArray(res)) rawFiles = res
  }
  if (rawFiles) return { ...normalizeFilesList(rawFiles), raw: true }
  if (typeof raw?.content === 'string' && raw.content.length >= 0) {
    return { files: [{ rel: str(raw?.entryFile) || 'SKILL.md', sha256: sha256Prefixed(raw.content) }], bad: [], raw: true }
  }
  return { files: [], bad: [], raw: false }
}

async function normalizeSkill(raw, ctx, index) {
  const id = str(raw?.id ?? raw?.name ?? raw?.skill ?? raw?.slug)
  const sourceId = 'skill:' + (id || ('invalid-' + index))
  const name = rawName(raw, id || sourceId)
  let broken = brokenReasonOf(raw, 'skill', id, rawVersion(raw))
  if (!id) broken = broken || 'missing skill id'
  if (raw?.state === 'broken' && !str(raw?.brokenReason ?? raw?.error)) broken = broken || 'marked broken by host adapter'

  let files = []
  let fileBad = []
  let hasRawFiles = false
  if (!broken) {
    try {
      const cf = await collectSkillFiles(raw, ctx)
      files = cf.files
      fileBad = cf.bad
      hasRawFiles = cf.raw
    } catch (e) {
      broken = 'readSkillFiles failed: ' + String(e?.message ?? e).slice(0, 120)
    }
  }
  const filesHash = files.length && !fileBad.length ? hashFileList(files) : null
  const declared = rawDeclaredHash(raw) ?? (typeof raw?.content === 'string' ? sha256Prefixed(raw.content) : null)
  const hash = declared ?? filesHash
  const brokenReason = broken || (fileBad.length ? 'skill files invalid: ' + fileBad[0] : null)
  const tools = uniqueStrings(raw?.tools ?? raw?.provides?.tools)
  const sandboxFlags = findSandboxFlags(raw)
  const requires = normalizeRequires(raw, tools, sandboxFlags)
  const state = brokenReason ? 'broken' : normalizeState(raw)
  const compat = classifyCompatibility({
    tools,
    requires,
    state,
    brokenReason,
    platform: ctx.platform,
    hostVersion: ctx.hostVersion,
    arch: ctx.arch,
    nodeAbi: ctx.nodeAbi,
    explicit: raw?.compatibility && typeof raw.compatibility === 'object' ? raw.compatibility : null,
    sandboxFlags,
  })
  const version = rawVersion(raw)
  const pkgName = str(raw?.packageName ?? (typeof raw?.package === 'string' ? raw.package : raw?.package?.name))
  const entry = {
    sourceId,
    kind: 'skill',
    name,
    source: str(raw?.source ?? raw?.origin) || 'unknown',
    provides: { tools, skills: [id].filter(Boolean), ui: false },
    executionSides: { ui: 'none', runtime: 'none', skillOnly: true },
    requires,
    configSchema: normalizeConfigSchema(raw),
    dataDirs: normalizeDataDirs(raw),
    state,
    compatibility: compat,
    skillFiles: files.map((f) => ({ rel: f.rel, sha256: f.sha256 })),
  }
  if (pkgName || version) entry.package = { ...(pkgName ? { name: pkgName } : {}), ...(version ? { version } : {}) }
  if (hash) entry.hash = hash
  if (state === 'broken') entry.brokenReason = brokenReason
  entry.materialization = classifyMaterialization(entry)
  if (hasRawFiles && files.length === 0 && !brokenReason) {
    // 明确给了空文件表且无内容/哈希：保留条目但不生成哈希，bundle 阶段拒绝
  }
  return entry
}

function normalizeModelOrPreset(raw, kind, ctx, index) {
  const id = str(raw?.id ?? raw?.name ?? raw?.model?.id)
  const prefix = kind === 'model-profile' ? 'model:' : 'preset:'
  const sourceId = prefix + (id || ('invalid-' + index))
  const name = rawName(raw, id || sourceId)
  let broken = str(raw?.brokenReason ?? raw?.error) || null
  if (raw?.state === 'broken') broken = broken || 'marked broken by host adapter'
  if (raw?.state !== undefined && !CAPABILITY_STATES.includes(raw.state)) broken = broken || ('unknown capability state: ' + String(raw.state))
  if (!id && !broken) broken = 'missing id'
  const version = rawVersion(raw)
  const hash = rawDeclaredHash(raw)
  const requires = { runtime: ['local', 'cloud-sandbox'] }
  const state = broken ? 'broken' : normalizeState(raw)
  const compat = classifyCompatibility({
    tools: [],
    requires,
    state,
    brokenReason: broken,
    platform: ctx.platform,
    hostVersion: ctx.hostVersion,
    arch: ctx.arch,
    nodeAbi: ctx.nodeAbi,
    explicit: raw?.compatibility && typeof raw.compatibility === 'object' ? raw.compatibility : null,
  })
  const entry = {
    sourceId,
    kind,
    name,
    source: str(raw?.source ?? raw?.origin) || 'unknown',
    provides: { tools: [], skills: [], ui: false },
    executionSides: { ui: 'none', runtime: 'none', skillOnly: false },
    requires,
    configSchema: normalizeConfigSchema(raw),
    dataDirs: normalizeDataDirs(raw),
    state,
    compatibility: compat,
  }
  if (version) entry.package = { ...(str(raw?.packageName ?? raw?.package?.name) ? { name: str(raw?.packageName ?? raw?.package?.name) } : {}), version }
  if (hash) entry.hash = hash
  if (state === 'broken') entry.brokenReason = broken
  entry.materialization = classifyMaterialization(entry)
  return entry
}

/** 归一化单条宿主记录为 CapabilitySourceEntry（导出供测试与适配器复用）。 */
export async function normalizeHostCapability(raw, kind, ctx = {}, index = 0) {
  const context = {
    adapter: ctx.adapter ?? {},
    platform: normalizePlatform(ctx.platform ?? ctx.adapter?.platform),
    hostVersion: str(ctx.hostVersion ?? ctx.adapter?.hostVersion) || null,
    arch: normalizeArch(ctx.arch ?? ctx.adapter?.arch),
    nodeAbi: str(ctx.nodeAbi ?? ctx.adapter?.nodeAbi) || null,
  }
  const k = CAPABILITY_KINDS.includes(kind) ? kind : (CAPABILITY_KINDS.includes(raw?.kind) ? raw.kind : 'plugin')
  try {
    if (k === 'plugin') return await normalizePlugin(raw ?? {}, context, index)
    if (k === 'skill') return await normalizeSkill(raw ?? {}, context, index)
    return normalizeModelOrPreset(raw ?? {}, k, context, index)
  } catch (e) {
    const what = str(raw?.id ?? raw?.name ?? (typeof raw?.package === 'string' ? raw.package : raw?.package?.name)) || ('invalid-' + index)
    const sourceId = (k === 'skill' ? 'skill:' : k === 'model-profile' ? 'model:' : k === 'preset' ? 'preset:' : 'plugin:') + what
    return makeBrokenEntry({ sourceId, kind: k, name: what, reason: 'normalize failed: ' + String(e?.message ?? e).slice(0, 120), raw })
  }
}

// ── 宿主列表采集（端口注入） ────────────────────────────────────────────────

const KIND_METHODS = [
  ['listPlugins', 'plugin', 'plugins'],
  ['listSkills', 'skill', 'skills'],
  ['listPresets', 'preset', 'presets'],
  ['listModelProfiles', 'model-profile', 'modelProfiles'],
]

async function collectRawRecords(adapter) {
  if (!adapter || typeof adapter !== 'object') throw new Error('hostAdapter is required')
  const out = []
  let touched = false
  if (typeof adapter.listCapabilities === 'function') {
    const rows = await adapter.listCapabilities()
    if (!Array.isArray(rows)) throw new Error('hostAdapter.listCapabilities() must return an array')
    touched = true
    rows.forEach((raw, i) => out.push({ raw, kind: CAPABILITY_KINDS.includes(raw?.kind) ? raw.kind : 'plugin', index: i + out.length }))
    return out
  }
  for (const [method, kind, prop] of KIND_METHODS) {
    let rows = null
    if (typeof adapter[method] === 'function') {
      rows = await adapter[method]()
      touched = true
      if (!Array.isArray(rows)) throw new Error('hostAdapter.' + method + '() must return an array')
    } else if (Array.isArray(adapter[prop])) {
      rows = adapter[prop]
      touched = true
    }
    if (Array.isArray(rows)) {
      for (const raw of rows) out.push({ raw, kind, index: out.length })
    }
  }
  if (!touched) throw new Error('hostAdapter exposes no capability source (listPlugins/listSkills/listPresets/listModelProfiles/listCapabilities)')
  return out
}

// ── 扫描入口 ────────────────────────────────────────────────────────────────

/**
 * 纯扫描：从注入的 hostAdapter 扫描并归一化能力源条目。
 * 永不写宿主目录；失败返回 { ok:false, error:CAPABILITY_SCAN_FAILED }（不抛）。
 */
export async function scanCapabilities(hostAdapter, options = {}) {
  const nowIso = typeof options.now === 'function' ? options.now() : (options.now ?? new Date().toISOString())
  const platform = normalizePlatform(options.platform ?? hostAdapter?.platform)
  const hostVersion = str(options.hostVersion ?? hostAdapter?.hostVersion) || null
  const arch = normalizeArch(options.arch ?? hostAdapter?.arch)
  const nodeAbi = str(options.nodeAbi ?? hostAdapter?.nodeAbi) || null
  let rawList
  try {
    rawList = await collectRawRecords(hostAdapter)
  } catch (e) {
    return {
      ok: false,
      items: [],
      scannedAt: nowIso,
      error: makeError(ERRORS.CAPABILITY_SCAN_FAILED, { cause: String(e?.message ?? e).slice(0, 200) }),
    }
  }
  const ctx = { adapter: hostAdapter, platform, hostVersion, arch, nodeAbi }
  const byId = new Map()
  let i = 0
  for (const r of rawList) {
    const entry = await normalizeHostCapability(r.raw, r.kind, ctx, i++)
    if (entry && typeof entry.sourceId === 'string') {
      const prev = byId.get(entry.sourceId)
      // 重复 sourceId：保留非 broken 的；同为非 broken 保留先出现者
      if (!prev || (prev.state === 'broken' && entry.state !== 'broken')) byId.set(entry.sourceId, entry)
    }
  }
  return { ok: true, items: [...byId.values()], scannedAt: nowIso, platform, hostVersion, arch, nodeAbi }
}

// ── 查询 / 解析 / 打包（纯函数） ────────────────────────────────────────────

function toLookup(entries) {
  if (typeof entries === 'function') return entries
  if (entries instanceof Map) return (id) => entries.get(id) ?? null
  if (Array.isArray(entries)) {
    const m = new Map(entries.map((e) => [e?.sourceId, e]))
    return (id) => m.get(id) ?? null
  }
  if (entries && typeof entries === 'object') return (id) => entries[id] ?? null
  return () => null
}

/** 按过滤器查询条目。filter: all|available|broken|assigned。 */
export function filterCapabilities(entries, { filter = 'all', kind = null, assignedSourceIds = [] } = {}) {
  const list = Array.isArray(entries) ? entries : []
  const assigned = new Set(Array.isArray(assignedSourceIds) ? assignedSourceIds : [])
  let out
  if (filter === 'all') out = list.slice()
  else if (filter === 'available') out = list.filter((e) => e.state !== 'broken')
  else if (filter === 'broken') out = list.filter((e) => e.state === 'broken')
  else if (filter === 'assigned') out = list.filter((e) => assigned.has(e.sourceId))
  else throw makeError(ERRORS.PROFILE_INVALID, 'unknown capability filter: ' + String(filter), { filter })
  if (kind) out = out.filter((e) => e.kind === kind)
  return out
}

/** 按 profile 解析可用能力（供 M3 生成 preset / M4 物化）。
 *  返回 { ok, profileId, target, enabledSources, tools, skills, errors }；不抛业务错误。
 *  target: 'local'|'cloud-node'（默认取 profile.runtime.target）。 */
export function resolveForProfile(profile, entries, options = {}) {
  const target = normalizeRuntimeTarget(options.target ?? profile?.runtime?.target ?? 'local') ?? 'local'
  const lookup = toLookup(entries)
  const errors = []
  const enabledSources = []
  const tools = []
  const skills = []
  const pv = validateProfile(profile)
  if (!pv.ok) {
    return { ok: false, profileId: str(profile?.id) || null, target, enabledSources, tools, skills, errors: [makeError(ERRORS.PROFILE_INVALID, { issues: pv.issues })] }
  }
  for (const cap of profile.capabilities) {
    if (!cap || cap.enabled !== true) continue
    const sourceId = String(cap.sourceId)
    const entry = lookup(sourceId)
    if (!entry) {
      errors.push(makeError(ERRORS.CAPABILITY_NOT_FOUND, { sourceId }))
      continue
    }
    if (entry.state === 'broken') {
      errors.push(makeError(ERRORS.CAPABILITY_BROKEN, { sourceId, reason: entry.compatibility?.reason ?? entry.brokenReason ?? 'broken' }))
      continue
    }
    const version = entry.package?.version ?? null
    const pinned = cap.pinnedVersion ?? profile.pinnedVersions?.[sourceId] ?? null
    if (pinned && version && String(pinned) !== String(version)) {
      errors.push(makeError(ERRORS.CAPABILITY_VERSION_CONFLICT, { sourceId, pinnedVersion: String(pinned), version }))
      continue
    }
    const compat = entry.compatibility?.local
    if (target === 'local') {
      if (compat === 'requires-sandbox') {
        errors.push(makeError(ERRORS.CAPABILITY_REQUIRES_SANDBOX, { sourceId, reason: entry.compatibility?.reason ?? null }))
        continue
      }
      if (compat === 'unsupported') {
        errors.push(makeError(ERRORS.CAPABILITY_UNSUPPORTED_LOCAL, { sourceId, reason: entry.compatibility?.reason ?? null }))
        continue
      }
    } else {
      const cloudT = entry.compatibility?.targets?.['cloud-node']
      if (compat === 'unsupported' || cloudT?.supported === false) {
        errors.push(makeError(ERRORS.CAPABILITY_UNSUPPORTED_LOCAL, { sourceId, target, code: cloudT?.code ?? entry.compatibility?.code ?? null, reason: cloudT?.reason ?? entry.compatibility?.reason ?? null }))
        continue
      }
    }
    enabledSources.push(entry)
    for (const t of Array.isArray(entry.provides?.tools) ? entry.provides.tools : []) {
      if (!tools.includes(t)) tools.push(t)
    }
    for (const s of Array.isArray(entry.provides?.skills) ? entry.provides.skills : []) {
      if (!skills.includes(s)) skills.push(s)
    }
  }
  return { ok: errors.length === 0, profileId: String(profile.id), target, enabledSources, tools, skills, errors }
}

// ── 能力包导出（bundle） ────────────────────────────────────────────────────

function bundleItemFromEntry(entry, cap) {
  const item = {
    sourceId: entry.sourceId,
    kind: entry.kind,
    name: entry.name,
    hash: entry.hash,
    config: cap.config && typeof cap.config === 'object' && !Array.isArray(cap.config) ? cap.config : {},
    tools: Array.isArray(entry.provides?.tools) ? entry.provides.tools.slice() : [],
    skills: Array.isArray(entry.provides?.skills) ? entry.provides.skills.slice() : [],
    executionSides: entry.executionSides ? { ...entry.executionSides } : { ui: 'none', runtime: 'required', skillOnly: false },
  }
  if (entry.package?.version) item.version = entry.package.version
  if (entry.requires && typeof entry.requires === 'object') item.requires = canonicalValue(entry.requires)
  return item
}

function sortByKeys(arr, keys) {
  return arr.slice().sort((a, b) => {
    for (const k of keys) {
      const x = String(a?.[k] ?? '')
      const y = String(b?.[k] ?? '')
      if (x !== y) return x < y ? -1 : 1
    }
    return 0
  })
}

function bundleHashPayload(b) {
  return {
    schemaVersion: Number(b?.schemaVersion ?? SCHEMA_VERSION),
    profileId: String(b?.profileId ?? ''),
    target: 'cloud-node',
    items: sortByKeys(Array.isArray(b?.items) ? b.items : [], ['sourceId']),
    skillFiles: sortByKeys(Array.isArray(b?.skillFiles) ? b.skillFiles : [], ['sourceId', 'skill', 'rel']),
  }
}

/** 重算 bundle 哈希（与对象键/输入顺序无关；忽略 bundleHash/generatedAt）。 */
export function computeBundleHash(bundleLike) {
  return hashCanonical(bundleHashPayload(bundleLike))
}

/** 能力包差异（离线新装/重连增量判定用）：只按已启用并需运行时物化的项比较，
 *  未分配项不进入 bundle 也不产生差异；needsRuntimeUpdate=false 时运行端无需更新。 */
export function diffBundles(prev, next) {
  const a = new Map((Array.isArray(prev?.items) ? prev.items : []).map((i) => [i.sourceId, i]))
  const b = new Map((Array.isArray(next?.items) ? next.items : []).map((i) => [i.sourceId, i]))
  const added = []
  const removed = []
  const changed = []
  for (const id of b.keys()) {
    if (!a.has(id)) added.push(id)
    else if (a.get(id).hash !== b.get(id).hash || canonicalJson(a.get(id)) !== canonicalJson(b.get(id))) changed.push(id)
  }
  for (const id of a.keys()) if (!b.has(id)) removed.push(id)
  added.sort(); removed.sort(); changed.sort()
  const prevHash = prev?.bundleHash ?? null
  const nextHash = next?.bundleHash ?? null
  return {
    added,
    removed,
    changed,
    prevHash,
    nextHash,
    needsRuntimeUpdate: prevHash !== nextHash || added.length > 0 || removed.length > 0 || changed.length > 0,
  }
}

/**
 * 按 profile 生成能力包（仅含已启用、需物化到远端的项；不导出纯 UI 插件与非运行时配置项）。
 * 缺 sourceId 对应条目/损坏/锁定版本冲突/缺哈希 → 抛 M0 统一错误体（makeError 返回值）。
 * 返回经 validateCapabilityBundle 校验的 CapabilityBundle（schemaVersion=1）。
 */
export function buildBundle(profile, entries, options = {}) {
  const pv = validateProfile(profile)
  if (!pv.ok) throw makeError(ERRORS.PROFILE_INVALID, { issues: pv.issues })
  const lookup = toLookup(entries)
  const items = []
  const skillFiles = []
  const seen = new Set()
  for (const cap of profile.capabilities) {
    if (!cap || cap.enabled !== true) continue
    const sourceId = String(cap.sourceId)
    if (seen.has(sourceId)) continue
    seen.add(sourceId)
    const entry = lookup(sourceId)
    if (!entry) throw makeError(ERRORS.CAPABILITY_NOT_FOUND, { sourceId })
    if (entry.state === 'broken') {
      throw makeError(ERRORS.CAPABILITY_BROKEN, { sourceId, reason: entry.compatibility?.reason ?? entry.brokenReason ?? 'broken' })
    }
    const version = entry.package?.version ?? null
    const pinned = cap.pinnedVersion ?? profile.pinnedVersions?.[sourceId] ?? null
    if (pinned && version && String(pinned) !== String(version)) {
      throw makeError(ERRORS.CAPABILITY_VERSION_CONFLICT, { sourceId, pinnedVersion: String(pinned), version })
    }
    const sides = entry.executionSides ?? {}
    const isRuntime = sides.runtime === 'required' || sides.skillOnly === true || entry.kind === 'skill'
    // 纯 UI 插件 / 非运行时的 model-profile、preset 不物化到远端
    if (!isRuntime) continue
    const cloudT = entry.compatibility?.targets?.['cloud-node']
    if (cloudT && cloudT.supported === false) {
      throw makeError(ERRORS.CAPABILITY_UNSUPPORTED_LOCAL, { sourceId, target: 'cloud-node', code: cloudT.code ?? null, reason: cloudT.reason ?? null })
    }
    if (!entry.hash) throw makeError(ERRORS.CAPABILITY_BROKEN, { sourceId, reason: 'missing hash' })
    const item = bundleItemFromEntry(entry, cap)
    items.push(item)
    if (entry.kind === 'skill' && Array.isArray(entry.skillFiles)) {
      const skillName = (entry.provides?.skills ?? [])[0] ?? entry.name ?? entry.sourceId
      for (const f of entry.skillFiles) {
        skillFiles.push({ sourceId: entry.sourceId, skill: skillName, rel: f.rel, sha256: f.sha256 })
      }
    }
  }
  const sortedItems = sortByKeys(items, ['sourceId'])
  const sortedSkillFiles = sortByKeys(skillFiles, ['sourceId', 'skill', 'rel'])
  const payload = { schemaVersion: SCHEMA_VERSION, profileId: String(profile.id), target: 'cloud-node', items: sortedItems, skillFiles: sortedSkillFiles }
  const bundle = { ...payload, bundleHash: computeBundleHash(payload) }
  if (options.now !== undefined) {
    bundle.generatedAt = typeof options.now === 'function' ? options.now() : String(options.now)
  }
  const bv = validateCapabilityBundle(bundle)
  if (!bv.ok) throw makeError(ERRORS.PROFILE_INVALID, { issues: bv.issues, scope: 'capabilityBundle' })
  return bundle
}

// ── 状态化注册表（内存快照 + 失败保留上次快照） ─────────────────────────────

export class CapabilityRegistry {
  constructor(hostAdapter, options = {}) {
    this.adapter = hostAdapter
    this._options = options
    this._now = typeof options.now === 'function' ? options.now : () => new Date().toISOString()
    this._entries = []
    this._byId = new Map()
    this._scannedAt = null
    this._stale = false
    this._lastError = null
    this._scanCount = 0
  }

  /** 重新扫描。失败时保留上次快照并标 stale；首次失败返回空列表。 */
  async scan() {
    const res = await scanCapabilities(this.adapter, {
      now: this._now,
      platform: this._options.platform ?? this.adapter?.platform,
      hostVersion: this._options.hostVersion ?? this.adapter?.hostVersion,
      arch: this._options.arch ?? this.adapter?.arch,
      nodeAbi: this._options.nodeAbi ?? this.adapter?.nodeAbi,
    })
    this._scanCount += 1
    if (res.ok) {
      this._entries = res.items
      this._byId = new Map(res.items.map((e) => [e.sourceId, e]))
      this._scannedAt = res.scannedAt
      this._stale = false
      this._lastError = null
      return { ok: true, items: this.list(), scannedAt: this._scannedAt, stale: false }
    }
    const hadSnapshot = this._entries.length > 0
    this._stale = hadSnapshot
    this._lastError = res.error
    return { ok: false, items: this.list(), scannedAt: this._scannedAt, stale: hadSnapshot, error: res.error }
  }

  async refresh() { return this.scan() }

  status() {
    return {
      scannedAt: this._scannedAt,
      stale: this._stale,
      error: this._lastError,
      count: this._entries.length,
      scanCount: this._scanCount,
    }
  }

  list(opts = {}) {
    return filterCapabilities(this._entries, opts)
  }

  listCapabilities(opts = {}) { return this.list(opts) }

  getCapability(sourceId) {
    const id = String(sourceId ?? '')
    return this._byId.get(id) ?? null
  }

  getCapabilityOrThrow(sourceId) {
    const e = this.getCapability(sourceId)
    if (!e) throw makeError(ERRORS.CAPABILITY_NOT_FOUND, { sourceId: String(sourceId ?? '') })
    return e
  }

  resolveForProfile(profile, options = {}) {
    return resolveForProfile(profile, this._byId, options)
  }

  buildBundle(profile, options = {}) {
    return buildBundle(profile, this._byId, { now: this._now, ...options })
  }

  clear() {
    this._entries = []
    this._byId = new Map()
    this._scannedAt = null
    this._stale = false
    this._lastError = null
    this._scanCount = 0
  }
}

export function createCapabilityRegistry(hostAdapter, options = {}) {
  return new CapabilityRegistry(hostAdapter, options)
}

/** 供测试/集成断言条目符合 M0 契约。 */
export function assertEntryContract(entry) {
  return validateCapabilityEntry(entry)
}

export default CapabilityRegistry
