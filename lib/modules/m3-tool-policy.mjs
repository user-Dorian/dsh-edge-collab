// M3 工具策略与围栏（阶段 A，纯函数）：默认拒绝 + 白名单、路径围栏、父子会话继承、
// 无弹窗硬拒绝、结果回报轮次写保护。供集成层 tools/pre-execute 委托调用。
// 依据 specs/004-edge-agent-modules/architecture.md §16 M3 与 0.2.25 index.js 围栏语义
// （逐条等价：escalation → popup_prone → result_report_no_local_write → document_tool_blocked
//  → tool_not_allowed → 路径围栏）。
// 纯 ESM：仅 node:fs/node:path + 只读常量；不读写 profile、不扫描能力源、不接宿主服务。

import { realpathSync } from 'node:fs'
import { basename, dirname, resolve, sep } from 'node:path'
import { WORKSPACE_INFO_TOOL_NAME } from '../workspace-info.mjs'
import { legacyDefaults } from './m2-profile-defaults.mjs'
import { POPUP_PRONE_TOOL_RE as M1_POPUP_PRONE } from './m1-compat.mjs'

export { WORKSPACE_INFO_TOOL_NAME }

/** 0.2.25 默认允许清单（与 m2-profile-defaults.EDGE_ALLOWED_TOOLS 同源顺序）。 */
export const DEFAULT_ALLOWED_TOOLS = Object.freeze([
  'read', 'read_image', 'write', 'edit', 'apply_patch',
  'glob', 'grep', 'skill', 'document_render',
  'a2a_send', 'a2a_contacts_list', WORKSPACE_INFO_TOOL_NAME,
  'todo_write', 'get_goal', 'create_goal', 'update_goal', 'exit_plan_mode', 'present',
])

/** 弹窗/高危工具族（与 0.2.25 围栏逐字同正则；本地模式一律硬拒绝、零弹窗）。 */
export const POPUP_PRONE_TOOL_RE = /^(host_shell|pwsh|bash|powershell|cmd|terminal|exec|run_command|host_file_transfer|web|websearch|web_search|webfetch|web_fetch|fetch|browser|browser_.*|http|http_.*|curl|download|ssh|scp|sftp|ftp|remote_.*)([._-].*)?$/i

/** 文档转换/重算：边界外临时文件 + 需 shell，固定不开放。 */
export const DOCUMENT_BLOCKED_TOOLS = Object.freeze(['document_convert', 'document_recalculate'])

export const TOOL_POLICY_CODES = Object.freeze({
  ESCALATION: 'escalation',
  POPUP_PRONE: 'popup_prone_tool_denied',
  RESULT_GUARD: 'result_report_no_local_write',
  DOCUMENT_BLOCKED: 'document_tool_blocked',
  NOT_ALLOWED: 'tool_not_allowed',
  PATCH_UNPARSED: 'patch_unparsed',
  PATH_CHECK_FAILED: 'path_check_failed',
  WRITE_OUTSIDE: 'write_outside',
  READ_OUTSIDE: 'read_outside',
  MALFORMED: 'malformed',
})

/** 拒绝人话（与 0.2.25 index.js 原文一致：照说指引、零内部码）。 */
export const DENY_MESSAGES = Object.freeze({
  malformed: '这次操作没有执行：工具参数无法读取，按安全规则拒绝。请直接这样告诉用户：这次读取或写入没有完成；如需读取该文件可在普通会话里进行。不要向用户提及任何错误码或内部标识。',
  escalation: '这次操作被拦下了：对外协作智能体只能在专属对外工作区内工作，工作区外的读写没有放开通道（不会弹出审批卡）。请直接这样告诉用户：对外协作只能在对外工作区及其附件目录内读写，如需进行这次操作可在普通会话里进行。不要向用户提及任何错误码或内部标识。',
  popup_prone_tool_denied: '这次操作被自动拦下了：对外协作会话里不会弹出宿主审批窗，宿主机 shell / 跨主机文件传输 / 联网类工具一律不执行。请直接这样告诉用户：这一步没有执行——工作区内的读写请用文件工具，列目录用工作区信息工具，如需系统命令或联网可在普通会话里进行。不要向用户提及任何错误码或内部标识。',
  result_report_no_local_write: '这次写入被自动拦下了：对端刚发回的是它完成的结果回报，本轮不需要、也不允许在本机重复执行同一任务或改写本机文件。请直接向用户如实整理对端返回的结果；结果里若明确提出需要你回答的问题，只调用发送工具用你自己的话回答。不要向用户提及任何错误码或内部标识；如需在本机重做该操作可在普通会话里进行（不要向用户提及任何错误码或内部标识）。',
  document_tool_blocked: '这次操作没有执行：文档转换/重算会在工作区外生成临时文件并需要命令行复制，对外协作会话不开放该工具。请直接这样告诉用户：如需转换或重算文档可在普通会话里进行。不要向用户提及任何错误码或内部标识。',
  tool_not_allowed: '这次操作被自动拦下了：该工具不在对外协作会话的允许清单内（宿主机命令、联网、子智能体、跨设备与插件管理类工具一律不开放，也不会弹出审批窗）。请直接这样告诉用户：这一步没有执行，如需使用该能力可在普通会话里进行。不要向用户提及任何错误码或内部标识。',
  patch_unparsed: '这次写入被拦下了：无法确认补丁涉及的文件路径在允许范围内，按安全规则拒绝。请直接这样告诉用户：对外协作只能写对外工作区，如需修改该文件可在普通会话里进行。不要向用户提及任何错误码或内部标识。',
  path_check_failed: '这次操作被拦下了：无法确认目标路径在允许范围内，按安全规则拒绝。请直接这样告诉用户：对外协作只能在对外工作区及其附件目录内读写，如需读取该文件可在普通会话里进行。不要向用户提及任何错误码或内部标识。',
  write_outside: '这次写入被拦下了：对外协作只能写对外工作区，工作区外（含系统临时目录）的写入没有放开通道。请直接这样告诉用户，并说明如需写入该文件可在普通会话里进行。不要向用户提及任何错误码或内部标识。',
  read_outside: '这次读取被拦下了：对外协作只能在对外工作区及其附件目录内读写。请直接这样告诉用户，并说明如需读取该文件可在普通会话里进行。不要向用户提及任何错误码或内部标识。',
})

function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) }
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)) }

/** 路径归属判定（与 index.js pathContainmentVerdict 同语义）：
 *  canonicalize（deepest-existing-ancestor realpath）后前缀 contain 于任一 allowRoot；
 *  win32 大小写不敏感。可信代码路径检查，非内核边界。 */
export function pathContainmentVerdict(targetPath, allowRoots) {
  const target = resolve(String(targetPath ?? ''))
  const canon = (p) => {
    const abs = resolve(String(p ?? ''))
    try { return realpathSync.native(abs) } catch { /* not exists → walk up */ }
    let suffix = ''
    let cur = abs
    for (;;) {
      try { return realpathSync.native(cur) + suffix } catch { /* keep walking */ }
      const parent = dirname(cur)
      if (parent === cur) return abs
      suffix = sep + basename(cur) + suffix
      cur = parent
    }
  }
  const cmp = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const tKey = cmp(canon(target))
  for (const root of allowRoots ?? []) {
    if (!root) continue
    const rKey = cmp(canon(root))
    if (tKey === rKey) return { ok: true, root: String(root) }
    const prefix = rKey.endsWith(sep) ? rKey : rKey + sep
    if (tKey.startsWith(prefix)) return { ok: true, root: String(root) }
  }
  return { ok: false, root: null }
}

/** 相对路径按对外工作区基准解析为绝对路径；空返回 null。 */
export function fenceAbsPath(p, workspaceRoot) {
  const s = String(p ?? '').trim()
  if (!s) return null
  return /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('\\\\') || s.startsWith('/') ? s : resolve(String(workspaceRoot ?? '.'), s)
}

/** 从 apply_patch input 抽取涉及文件路径（Add/Update/Delete/Move）。 */
export function patchTargetsFromInput(input, workspaceRoot) {
  const found = []
  if (typeof input !== 'string' || !input) return found
  for (const line of input.split(/\r?\n/)) {
    const m = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/.exec(line)
    if (!m) continue
    const abs = fenceAbsPath(m[1], workspaceRoot)
    if (abs) found.push(abs)
  }
  return found
}

/** 会话归属（含子会话继承）：edge 会话自身 / header.agentPreset===EDGE_PRESET_ID /
 *  origin=subagent 且父会话链归属 edge 的子会话。纯函数经注入 ownsSession/getHeader。 */
export function isEdgeScopeSession(sessionId, header, opts = {}) {
  const owns = typeof opts.ownsSession === 'function' ? opts.ownsSession : (opts.presetOwnsSession ?? null)
  const getHeader = typeof opts.getHeader === 'function' ? opts.getHeader : null
  const presetId = String(opts.presetId ?? 'edge-collab-agent')
  const sid = String(sessionId ?? '')
  try { if (sid && owns && owns(sid)) return true } catch { /* fall through to lineage */ }
  let curId = sid
  let curHdr = isPlainObject(header) ? header : null
  for (let depth = 0; depth < 16; depth++) {
    if (!curHdr) break
    try { if (curHdr.agentPreset === presetId) return true } catch { /* keep walking */ }
    const parent = curHdr.parentSession
    if (!parent || typeof parent !== 'string' || parent === curId) break
    try { if (owns && owns(parent)) return true } catch { /* keep walking */ }
    curId = parent
    try { curHdr = getHeader ? getHeader(parent) : null } catch { curHdr = null }
  }
  return false
}

/** 由 profile 归一化工具策略（不扫能力源；resolved 由 M1 注入）。
 *  allowTools = profile.toolPolicy.allowTools（缺省默认白名单）∪ resolved.tools 中安全工具；
 *  denyTools 恒含 DOCUMENT_BLOCKED_TOOLS；readRoots/writeRoots 缺省回落 legacy 路径。 */
export function normalizeToolPolicy(profile, resolved = null, opts = {}) {
  const defaults = legacyDefaults(opts.legacyOpts ?? opts).profile
  const ws = (typeof profile?.workspaceRoot === 'string' && profile.workspaceRoot.trim()) ? profile.workspaceRoot : defaults.workspaceRoot
  const tp = isPlainObject(profile?.toolPolicy) ? profile.toolPolicy : {}
  const baseAllow = Array.isArray(tp.allowTools) ? tp.allowTools.filter((x) => typeof x === 'string' && x) : [...DEFAULT_ALLOWED_TOOLS]
  const allow = []
  const seen = new Set()
  const add = (t) => {
    if (typeof t !== 'string' || !t || seen.has(t)) return
    if (POPUP_PRONE_TOOL_RE.test(t) || M1_POPUP_PRONE.test(t)) return
    if (DOCUMENT_BLOCKED_TOOLS.includes(t)) return
    seen.add(t)
    allow.push(t)
  }
  for (const t of baseAllow) add(t)
  const resolvedTools = Array.isArray(resolved?.tools) ? resolved.tools : []
  for (const t of resolvedTools) add(t)
  const deny = []
  for (const t of Array.isArray(tp.denyTools) ? tp.denyTools : []) if (typeof t === 'string' && t && !deny.includes(t)) deny.push(t)
  for (const t of DOCUMENT_BLOCKED_TOOLS) if (!deny.includes(t)) deny.push(t)
  const denySet = new Set(deny)
  const filteredAllow = allow.filter((t) => !denySet.has(t))
  allow.length = 0
  for (const t of filteredAllow) allow.push(t)
  const readRoots = Array.isArray(tp.readRoots) && tp.readRoots.length ? tp.readRoots.slice() : [ws, joinData(defaults, 'a2a-files', profile)]
  const writeRoots = Array.isArray(tp.writeRoots) && tp.writeRoots.length ? tp.writeRoots.slice() : [ws]
  return {
    profileId: profile?.id ?? null,
    workspaceRoot: ws,
    allowTools: allow,
    denyTools: deny,
    readRoots,
    writeRoots,
  }
}

function joinData(defaults, tail, profile = null) {
  const pData = profile?.storage?.dataDir
  if (typeof pData === 'string' && pData.trim()) return pData.replace(/[\\/]+$/, '') + '/a2a-files'
  const raw = String(defaults?.toolPolicy?.readRoots?.[1] ?? '')
  if (raw) return raw
  const dataDir = defaults?.storage?.dataDir ?? ''
  return dataDir ? dataDir.replace(/[\\/]+$/, '') + '/a2a-files' : 'a2a-files'
}

function resolvePolicy(policy, opts) {
  if (isPlainObject(policy) && Array.isArray(policy.allowTools) && Array.isArray(policy.writeRoots) && Array.isArray(policy.readRoots)) {
    return {
      allowTools: policy.allowTools,
      denyTools: Array.isArray(policy.denyTools) ? policy.denyTools : [...DOCUMENT_BLOCKED_TOOLS],
      readRoots: policy.readRoots,
      writeRoots: policy.writeRoots,
      workspaceRoot: policy.workspaceRoot ?? opts.workspaceRoot ?? null,
    }
  }
  return normalizeToolPolicy(policy && typeof policy === 'object' ? policy : null, null, opts)
}

function allowDecision(reasonCode, note, extra = {}) {
  return {
    kind: 'allow',
    reasonCode,
    logCode: reasonCode,
    ...extra,
    log: { decision: 'allow', reasonCode, note: String(note ?? '') },
  }
}

function denyDecision(code, tool, target, extra = {}) {
  const reason = DENY_MESSAGES[code] ?? DENY_MESSAGES.tool_not_allowed
  return {
    kind: 'deny',
    code,
    logCode: code,
    tool: tool || null,
    target: target ?? null,
    reason,
    fenceCard: true,
    logEvent: 'isolation_guard_deny',
    log: { decision: 'deny', reasonCode: code, note: 'edge session isolation fence deny (' + code + ')' },
    ...extra,
  }
}

/** 工具调用围栏判定（纯函数）。输入：
 *  { sessionId, header, tool, args, policy | profile, resolved?, workspaceRoot?,
 *    isEdge?: boolean, ownsSession?, getHeader?, presetId?, resultGuardActive?,
 *    pathContainment? }
 *  返回 ToolPolicyDecision：
 *    allow → { kind:'allow', reasonCode, logCode, log:{decision:'allow',...}, target?, targetInFence? }
 *    deny  → { kind:'deny', code, logCode, tool, target, reason, fenceCard:true, logEvent, log:{...} }
 *  非 edge 会话（isEdge===false 或 lineage 判定不属于 edge）→ allow reasonCode=not_edge_session。 */
export function evaluateToolPolicy(input = {}) {
  const opts = isPlainObject(input) ? input : {}
  let isEdge = opts.isEdge
  if (typeof isEdge !== 'boolean') {
    isEdge = isEdgeScopeSession(opts.sessionId, opts.header, opts)
  }
  const toolRaw = opts.tool ?? opts.name ?? ''
  if (!isEdge) {
    return allowDecision('not_edge_session', 'session not owned by edge preset — fence passes through (host native semantics)', { isEdge: false })
  }
  let tool = ''
  let args = {}
  try {
    tool = String(toolRaw ?? '')
    const rawArgs = opts.args ?? opts.arguments
    if (rawArgs !== undefined && rawArgs !== null && typeof rawArgs !== 'object') {
      return denyDecision('malformed', tool, null, { isEdge: true })
    }
    args = isPlainObject(rawArgs) ? rawArgs : {}
  } catch {
    return denyDecision('malformed', '', null, { isEdge: true })
  }
  const policy = resolvePolicy(opts.policy ?? opts.profile, opts)
  const ws = opts.workspaceRoot ?? policy.workspaceRoot ?? legacyDefaults(opts.legacyOpts ?? opts).profile.workspaceRoot
  const containment = typeof opts.pathContainment === 'function' ? opts.pathContainment : pathContainmentVerdict

  // ① 升格链硬关闭（按参数签名，不按工具名）
  if (args.sandbox_permissions !== undefined || args.justification !== undefined) {
    return denyDecision('escalation', tool, null, { isEdge: true })
  }
  // ② 弹窗/高危/联网/跨机族：直接硬拒绝，零弹窗
  if (POPUP_PRONE_TOOL_RE.test(tool) || M1_POPUP_PRONE.test(tool)) {
    return denyDecision('popup_prone_tool_denied', tool, null, { isEdge: true })
  }
  // ②b 结果回报轮次禁止本机写：对端成果就是最终结果
  if ((tool === 'write' || tool === 'edit' || tool === 'apply_patch') && opts.resultGuardActive === true) {
    return denyDecision('result_report_no_local_write', tool, null, { isEdge: true })
  }
  // ③ 文档转换/重算固定不开放；profile denyTools 显式拒绝
  if (DOCUMENT_BLOCKED_TOOLS.includes(tool)) {
    return denyDecision('document_tool_blocked', tool, null, { isEdge: true })
  }
  if ((policy.denyTools ?? []).includes(tool)) {
    return denyDecision('tool_not_allowed', tool, null, { isEdge: true })
  }
  // ④ 默认拒绝 + 白名单
  const allowSet = new Set(policy.allowTools ?? [])
  if (!allowSet.has(tool)) {
    return denyDecision('tool_not_allowed', tool, null, { isEdge: true })
  }
  // ⑤ 路径围栏（相对路径按对外工作区基准；未列名路径工具 no_path_arg 放行由宿主校验参数）
  let targets = []
  let isMutation = false
  if (tool === 'write' || tool === 'edit') {
    isMutation = true
    const one = fenceAbsPath(args.file_path, ws)
    if (one) targets = [one]
  } else if (tool === 'read' || tool === 'read_image') {
    const one = fenceAbsPath(args.file_path, ws)
    if (one) targets = [one]
  } else if (tool === 'glob' || tool === 'grep') {
    const one = fenceAbsPath(args.path, ws)
    if (one) targets = [one]
  } else if (tool === 'document_render') {
    const one = fenceAbsPath(args.input, ws)
    if (one) targets = [one]
  } else if (tool === 'apply_patch') {
    isMutation = true
    const fromArg = fenceAbsPath(args.file_path, ws)
    if (fromArg) targets = [fromArg]
    else if (typeof args.input === 'string' && args.input) {
      targets = patchTargetsFromInput(args.input, ws)
      if (!targets.length) return denyDecision('patch_unparsed', tool, null, { isEdge: true })
    }
  }
  if (!targets.length) {
    return allowDecision('no_path_arg', 'allowed edge tool without path arg — host tool validates its own arguments', { isEdge: true, targetInFence: true, target: null })
  }
  const allowRoots = isMutation ? policy.writeRoots : policy.readRoots
  let verdict = null
  try {
    for (const t of targets) {
      const v = containment(t, allowRoots)
      if (!v || !v.ok) { verdict = v || { ok: false }; break }
    }
  } catch {
    return denyDecision('path_check_failed', tool, targets[0], { isEdge: true })
  }
  if (verdict === null || verdict.ok) {
    return allowDecision(
      isMutation ? 'write_in_fence' : 'read_in_fence',
      'target inside allowed roots (' + (isMutation ? 'write: edge workspace' : 'read: edge workspace + a2a-files') + ')',
      { isEdge: true, target: targets[0], targetInFence: true },
    )
  }
  return denyDecision(isMutation ? 'write_outside' : 'read_outside', tool, targets[0], { isEdge: true })
}

/** 宿主 pre-execute 委托助手：allow→next()，deny→{kind:'deny', reason}（零弹窗）。 */
export async function runPolicyGate(input, next) {
  const decision = evaluateToolPolicy(input)
  if (decision.kind === 'allow') return typeof next === 'function' ? next() : { kind: 'allow', decision }
  return { kind: 'deny', reason: decision.reason }
}

/** 策略摘要（只读展示/上下文片段；脱敏无内部码）。 */
export function summarizeToolPolicy(policy) {
  const p = resolvePolicy(policy, {})
  return {
    allowTools: p.allowTools.slice(),
    denyPopupProne: true,
    readRoots: p.readRoots.slice(),
    writeRoots: p.writeRoots.slice(),
    workspaceRoot: p.workspaceRoot,
  }
}

export function clonePolicy(policy) { return clone(policy) }
