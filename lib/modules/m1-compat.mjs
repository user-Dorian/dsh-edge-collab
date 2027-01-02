// M1 能力源注册表辅助：宿主要求语义（OS/版本区间）与本地/沙箱兼容性分类。
// 纯模块：无 I/O、无宿主依赖；平台与宿主版本由注入上下文提供。

import { COMPAT_LOCAL } from '../contracts/index.mjs'

/** 会导致宿主原生审批弹窗 / 需要沙箱隔离的工具类别（本地模式不可直接挂载）。 */
export const POPUP_PRONE_TOOL_RE = /^(host_shell|shell|pwsh|bash|powershell|cmd|terminal|exec|run_command|spawn|spawn_process|process|host_file_transfer|scp|ssh|sftp|ftp|remote_.*|web|websearch|web_search|webfetch|web_fetch|fetch|browser|browser_.*|http|http_.*|curl|download|upload|mcp|mcp_.*|plugin|plugin_.*|install_plugin|uninstall_plugin|subagent|subagent_.*|delegate|delegate_.*|spawn_agent|agent_spawn|task_agent|ask_user|ask_question|ask_human|question|request_approval|approval_request)([._-].*)?$/i

/** 宿主原始记录上可声明的沙箱/外溢能力旗标。 */
export const SANDBOX_FLAGS = Object.freeze([
  'requiresSandbox',
  'sandboxOnly',
  'network',
  'networkAccess',
  'spawnsProcess',
  'spawnProcess',
  'subagent',
  'subagents',
  'popupProne',
  'needsApproval',
  'hostShell',
])

export function normalizePlatform(p) {
  const s = String(p ?? '').trim().toLowerCase()
  if (!s) return 'unknown'
  if (s === 'windows' || s === 'win' || s === 'win32') return 'win32'
  if (s === 'macos' || s === 'mac' || s === 'osx' || s === 'darwin') return 'darwin'
  if (s === 'linux') return 'linux'
  return s
}

export function normalizeOsList(os) {
  if (!Array.isArray(os)) return []
  const out = []
  for (const x of os) {
    if (typeof x !== 'string') continue
    const n = normalizePlatform(x)
    if (n && n !== 'unknown' && !out.includes(n)) out.push(n)
  }
  return out
}

const ARCH_ALIASES = Object.freeze({
  x64: 'x64', amd64: 'x64', x86_64: 'x64', x86_64_64: 'x64',
  arm64: 'arm64', aarch64: 'arm64',
  ia32: 'ia32', x86: 'ia32', i386: 'ia32',
  arm: 'arm', armv7l: 'arm',
})

export function normalizeArch(a) {
  const s = String(a ?? '').trim().toLowerCase()
  if (!s) return 'unknown'
  return ARCH_ALIASES[s] ?? s
}

export function normalizeArchList(arch) {
  if (!Array.isArray(arch)) return []
  const out = []
  for (const x of arch) {
    if (typeof x !== 'string') continue
    const n = normalizeArch(x)
    if (n && n !== 'unknown' && !out.includes(n)) out.push(n)
  }
  return out
}

/** 找出的沙箱/外溢旗标（为真的旗标名列表）。 */
export function findSandboxFlags(record) {
  if (!record || typeof record !== 'object') return []
  const out = []
  for (const k of SANDBOX_FLAGS) {
    if (record[k] === true) out.push(k)
  }
  return out
}

/** 命中的弹窗/沙箱类工具名。 */
export function findPopupProneTools(tools) {
  if (!Array.isArray(tools)) return []
  return tools.filter((t) => typeof t === 'string' && POPUP_PRONE_TOOL_RE.test(t))
}

function parseVersion(v) {
  if (typeof v !== 'string') return null
  const m = /^\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?\s*$/.exec(v)
  if (!m) return null
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)]
}

function cmpVersion(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  }
  return 0
}

function satisfiesComparator(ver, token) {
  const t = String(token ?? '').trim()
  if (!t || t === '*' || t === 'x' || t === 'latest') return true
  let op = '='
  let rest = t
  for (const cand of ['>=', '<=', '>', '<', '=', '==', '^', '~']) {
    if (t.startsWith(cand)) { op = cand; rest = t.slice(cand.length).trim(); break }
  }
  const target = parseVersion(rest)
  if (!target) return true // 区间无法解析：不误判为不兼容
  const c = cmpVersion(ver, target)
  if (op === '=' || op === '==') return c === 0
  if (op === '>=') return c >= 0
  if (op === '<=') return c <= 0
  if (op === '>') return c > 0
  if (op === '<') return c < 0
  if (op === '^') {
    if (c < 0) return false
    if (target[0] > 0) return ver[0] === target[0]
    if (target[1] > 0) return ver[0] === 0 && ver[1] === target[1]
    return ver[0] === 0 && ver[1] === 0 && ver[2] === target[2]
  }
  if (op === '~') {
    if (c < 0) return false
    return ver[0] === target[0] && ver[1] === target[1]
  }
  return true
}

/** 简化 semver 区间匹配：支持空格 AND、'||' OR、>= <= > < = ^ ~、'*'。
 *  宿主版本或区间缺失/不可解析时返回 true（不误杀）。 */
export function satisfiesHostRange(hostVersion, range) {
  if (typeof range !== 'string' || !range.trim()) return true
  const ver = parseVersion(hostVersion)
  if (!ver) return true
  const groups = range.split('||')
  for (const g of groups) {
    const tokens = g.trim().split(/\s+/).filter(Boolean)
    if (!tokens.length) continue
    let ok = true
    for (const tok of tokens) {
      // '>=2.0.0 <3.0.0' 形式；粘在一起的 >= 已由 split 处理
      if (!satisfiesComparator(ver, tok)) { ok = false; break }
    }
    if (ok) return true
  }
  return false
}

/** 目标兼容性分类（可定位原因）：
 *  - local ∈ COMPAT_LOCAL；cloud-node ∈ supported|unsupported
 *  - 每个目标带 code（稳定原因码，供 UI/日志定位）与 detail（期望/实际字段）
 *  - 分类顺序：broken → 显式 unsupported / requires-sandbox → OS → 宿主版本 → 架构 → Node ABI
 *    → 本地额外检查（requires runtime / 沙箱旗标 / 弹窗类工具）。
 *  返回 { local, reason, code, targets:{local, 'cloud-node'}, detail }。 */
export function classifyCompatibility({
  tools = [],
  requires = {},
  state = 'installed',
  brokenReason = null,
  platform = 'unknown',
  hostVersion = null,
  arch = 'unknown',
  nodeAbi = null,
  explicit = null,
  sandboxFlags = [],
} = {}) {
  const plat = normalizePlatform(platform)
  const arc = normalizeArch(arch)
  const abi = (typeof nodeAbi === 'string' && nodeAbi.trim()) ? nodeAbi.trim() : null
  const osList = normalizeOsList(requires?.os)
  const archList = normalizeArchList(requires?.arch)
  const hostRange = typeof requires?.hostRange === 'string' && requires.hostRange.trim() ? requires.hostRange.trim() : null
  const needAbi = typeof requires?.nodeAbi === 'string' && requires.nodeAbi.trim() ? requires.nodeAbi.trim() : null
  const rt = Array.isArray(requires?.runtime) ? requires.runtime : []
  const flagged = Array.isArray(sandboxFlags) ? sandboxFlags : []
  const dangerous = findPopupProneTools(tools)
  const detail = {
    hostVersion: hostVersion ?? null,
    platform: plat,
    arch: arc,
    nodeAbi: abi,
    requires: { ...(osList.length ? { os: osList } : {}), ...(archList.length ? { arch: archList } : {}), ...(hostRange ? { hostRange } : {}), ...(needAbi ? { nodeAbi: needAbi } : {}) },
  }
  const mk = (local, reason, code) => ({ local, reason, code: code ?? null, supported: local !== 'unsupported', detail })
  // 两类目标通用的硬阻塞
  if (state === 'broken') {
    const v = mk('unsupported', brokenReason || 'capability broken', 'broken')
    return { local: v.local, reason: v.reason, code: v.code, targets: { local: v, 'cloud-node': { ...v } }, detail }
  }
  if (explicit && typeof explicit === 'object' && explicit.local === 'unsupported') {
    const reason = typeof explicit.reason === 'string' && explicit.reason ? explicit.reason : 'marked unsupported'
    const v = mk('unsupported', reason, 'explicit_unsupported')
    return { local: v.local, reason: v.reason, code: v.code, targets: { local: v, 'cloud-node': { ...v } }, detail }
  }
  if (osList.length > 0 && plat !== 'unknown' && !osList.includes(plat)) {
    const v = mk('unsupported', 'requires OS ' + osList.join('/') + ', current ' + plat, 'os_mismatch')
    return { local: v.local, reason: v.reason, code: v.code, targets: { local: v, 'cloud-node': { ...v } }, detail }
  }
  if (hostRange && hostVersion && !satisfiesHostRange(hostVersion, hostRange)) {
    const v = mk('unsupported', 'requires host ' + hostRange + ', current ' + hostVersion, 'host_version_mismatch')
    return { local: v.local, reason: v.reason, code: v.code, targets: { local: v, 'cloud-node': { ...v } }, detail }
  }
  if (archList.length > 0 && arc !== 'unknown' && !archList.includes(arc)) {
    const v = mk('unsupported', 'requires arch ' + archList.join('/') + ', current ' + arc, 'arch_mismatch')
    return { local: v.local, reason: v.reason, code: v.code, targets: { local: v, 'cloud-node': { ...v } }, detail }
  }
  if (needAbi && abi && needAbi !== abi) {
    const v = mk('unsupported', 'requires node ABI ' + needAbi + ', current ' + abi, 'node_abi_mismatch')
    return { local: v.local, reason: v.reason, code: v.code, targets: { local: v, 'cloud-node': { ...v } }, detail }
  }
  const explicitSandbox = explicit && typeof explicit === 'object' && explicit.local === 'requires-sandbox'
    ? (typeof explicit.reason === 'string' && explicit.reason ? explicit.reason : 'marked requires-sandbox')
    : null
  // 云目标：允许 requires-sandbox 能力；仅明确 local-only 的运行时要求拒绝
  let cloud
  if (rt.length > 0 && rt.includes('local') && !rt.includes('cloud-sandbox')) {
    cloud = mk('unsupported', 'requires local runtime only', 'runtime_local_only')
  } else if (explicitSandbox) {
    cloud = { local: 'supported', reason: null, code: null, supported: true, detail }
  } else {
    cloud = { local: 'supported', reason: null, code: null, supported: true, detail }
  }
  // 本地目标：requires-sandbox 判定（runtime / 显式 / 旗标 / 弹窗类工具）
  let local
  if (rt.length > 0 && rt.includes('cloud-sandbox') && !rt.includes('local')) {
    local = mk('requires-sandbox', 'requires cloud-sandbox runtime', 'runtime_requires_sandbox')
  } else if (explicitSandbox) {
    local = mk('requires-sandbox', explicitSandbox, 'explicit_requires_sandbox')
  } else if (flagged.length > 0) {
    local = mk('requires-sandbox', 'capability requires sandbox: ' + flagged.join(','), 'sandbox_flags')
  } else if (dangerous.length > 0) {
    local = mk('requires-sandbox', 'popup-prone tools require sandbox: ' + dangerous.join(','), 'popup_prone_tools')
  } else {
    local = { local: 'supported', reason: null, code: null, supported: true, detail }
  }
  return {
    local: local.local,
    reason: local.reason,
    code: local.code,
    targets: {
      local: { supported: local.local !== 'unsupported', local: local.local, reason: local.reason, code: local.code, detail },
      'cloud-node': { supported: cloud.supported, local: cloud.local, reason: cloud.reason, code: cloud.code, detail },
    },
    detail,
  }
}
