// ── Windows 防火墙入站自动配置（2026-12-30）─────────────────────────────────
//
// 目的：插件首次启动即为本进程可执行文件（process.execPath）放行入站
// Private+Public 任意协议，避免「发现列表空 / 配对卡收不到」的隐形拦路。
//
// 平台无关接口 + win32 实现（可注入 runner 便于测试）：
//   - detect（win32）：PowerShell Get-NetFirewallRule + Get-NetFirewallApplicationFilter
//     输出 JSON（不依赖 netsh 本地化文本）；r19 起超时 30s，且 PowerShell 通道
//     超时/失败/解析失败时降级 `netsh advfirewall firewall show rule name=all
//     verbose` 文本解析（单进程快、双语字段 zh/en，见 parseNetshRulesOutput）。
//     匹配 入站 + Allow + Enabled +
//     program 规范化路径相等（大小写/斜杠/引号无关）+ profile 覆盖 Private 且
//     Public（或 Any）+ protocol Any。只按 process.execPath 匹配（Electron 宿主
//     下即 electron/dsh 可执行文件本身；argv[0] 可能是 node/包装器，不参与匹配）。
//   - ensure（win32）：已覆盖 → 跳过（firewall_rule_present）；缺失 → netsh add
//     规则 `dsh-edge-collab (<basename>)`；失败（通常缺管理员）→ 一次 UAC 提权
//     （powershell Start-Process -Verb RunAs -Wait -WindowStyle Hidden）；添加后
//     二次 detect 确认。成功 info `firewall_rule_added`；确认通道超时/失败但
//     add/提权已成功 → 中性 warn `firewall_rule_verify_timeout`（不断言缺失，
//     提示人工核验，r19）；`firewall_rule_missing` 仅在 add/提权明确失败或二次
//     detect 明确返回未命中时记（绝不静默、不抛崩启动）。
//   - 非 win32：不执行任何系统命令，记 debug `firewall_rule_unsupported`。
//   - 幂等：已有同名或已覆盖规则不重复添加；不删改现有规则。
//   - 开关：仅当 cfg.edgeServices !== false 且 cfg.firewallAutoConfig !== false
//     且 env DSH_EDGE_FIREWALL_AUTO !== '0' 时执行；node --test
//     （NODE_TEST_CONTEXT）默认跳过，除非 cfg.firewallAutoConfig === true 显式强制。
//   - 非阻塞：全异步 + 短超时，不创建定时器；插件 stop 不等待提权进程。
import { execFile } from 'node:child_process'
import { win32 as pathWin32 } from 'node:path'

export const RULE_PREFIX = 'dsh-edge-collab'
export const PROFILE_TARGET = 'private,public'
// r19：15s → 30s。真机（r18a-18981）Get-NetFirewallApplicationFilter 逐规则
// cmdlet 往返在规则多的机器上 >15s，首次+二次 detect 双超时 → 规则实际加成功
// 却误报 firewall_rule_missing（假阴性）。30s + 超时降级 netsh 文本解析兜底。
export const DETECT_TIMEOUT_MS = 30_000
export const ADD_TIMEOUT_MS = 15_000
export const ELEVATE_TIMEOUT_MS = 60_000

/** 规则名：`dsh-edge-collab (<basename>)`。 */
export function buildRuleName(execPath = process.execPath) {
  const base = pathWin32.basename(String(execPath ?? '')) || 'node.exe'
  return `${RULE_PREFIX} (${base})`
}

/** Windows 路径规范化：去空白/引号、/ → \、小写、折叠重复分隔符。 */
export function normalizeWinPath(p) {
  let s = String(p ?? '').trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1)
  s = s.trim().replace(/\//g, '\\')
  s = s.replace(/\\+/g, '\\').toLowerCase()
  return s
}

/** 解析 Profile 字段（"Private, Public" / "Any" / 数组）→ 小写 token 数组。 */
export function parseProfile(value) {
  if (Array.isArray(value)) return value.flatMap((v) => parseProfile(v))
  return String(value ?? '').toLowerCase().split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
}

/** profile 是否覆盖 Private 且 Public（或 Any）。 */
export function profileCoversPrivatePublic(value) {
  const set = new Set(parseProfile(value))
  return set.has('any') || (set.has('private') && set.has('public'))
}

function normBool(v) {
  if (typeof v === 'boolean') return v
  return String(v ?? '').trim().toLowerCase() === 'true'
}

/**
 * 解析 PowerShell 规则 JSON（支持单对象/数组/空输出）。
 * 返回 { rules, error }：空输出 = 无规则（error=null）；非空非法 JSON = error。
 */
export function parseRulesOutput(text) {
  const t = String(text ?? '').trim()
  if (!t) return { rules: [], error: null }
  let data
  try {
    data = JSON.parse(t)
  } catch (err) {
    return { rules: [], error: `invalid_json: ${String(err?.message ?? err).slice(0, 120)}` }
  }
  const arr = Array.isArray(data) ? data : [data]
  const rules = arr.filter((r) => r && typeof r === 'object').map((r) => {
    const profileRaw = r.Profile ?? r.profile ?? ''
    return {
      name: String(r.Name ?? r.name ?? ''),
      displayName: String(r.DisplayName ?? r.displayName ?? ''),
      enabled: normBool(r.Enabled ?? r.enabled),
      direction: String(r.Direction ?? r.direction ?? '').trim().toLowerCase(),
      action: String(r.Action ?? r.action ?? '').trim().toLowerCase(),
      profileRaw: Array.isArray(profileRaw) ? profileRaw.join(',') : String(profileRaw),
      profiles: parseProfile(profileRaw),
      program: normalizeWinPath(r.Program ?? r.program ?? ''),
      protocol: String(r.Protocol ?? r.protocol ?? 'any').trim().toLowerCase(),
    }
  })
  return { rules, error: null }
}

/** 规则是否满足：入站 Allow + Enabled + 同程序 + Private&Public + 任意协议。 */
export function ruleMatches(rule, execPath = process.execPath) {
  if (!rule || typeof rule !== 'object') return false
  if (rule.enabled !== true) return false
  if (rule.direction !== 'inbound') return false
  if (rule.action !== 'allow') return false
  if (!rule.program || rule.program !== normalizeWinPath(execPath)) return false
  if (!profileCoversPrivatePublic(rule.profileRaw ?? rule.profiles)) return false
  if (rule.protocol && rule.protocol !== 'any') return false
  return true
}

// ── netsh show rule 文本解析（r19 超时降级通道）────────────────────────────
// PowerShell 通道（Get-NetFirewallRule JSON）超时/失败时降级
// `netsh advfirewall firewall show rule name=all verbose`：单进程文本输出、
// 无逐规则 cmdlet 往返，通常 <2s。输出本地化（zh-CN/en-US），解析器双语字段：
//   en: Rule Name / Enabled / Direction / Action / Profile / Program / Protocol
//   zh: 规则名称(规则名) / 已启用(启用) / 方向 / 操作 / 配置文件(轮廓) / 程序 / 协议
// 值：Yes|No / 是|否；Inbound|Outbound / 入站|出站；Allow|Block / 允许|阻止；
//     Any / 任意|任何；Private|Public|Domain|Any / 专用|公用|域|所有。
// 规则块以「---」分隔线终止（netsh 固定格式）；解析不出任何已知字段 = error
// （未知本地化，调用方保持中性结论，不得据此断言 missing）。

const NETSH_FIELD_LABELS = [
  ['ruleName', /^(?:Rule Name|规则名称|规则名)\s*[：:]/i],
  ['enabled', /^(?:Enabled|已启用|启用)\s*[：:]/i],
  ['direction', /^(?:Direction|方向)\s*[：:]/i],
  ['action', /^(?:Action|操作)\s*[：:]/i],
  ['profile', /^(?:Profiles?|配置文件|轮廓)\s*[：:]/i],
  ['program', /^(?:Program|程序)\s*[：:]/i],
  ['protocol', /^(?:Protocol|协议)\s*[：:]/i],
]

function netshBool(v) {
  const s = String(v ?? '').trim().toLowerCase()
  if (['yes', '是', 'true', 'enabled'].includes(s)) return true
  if (['no', '否', 'false', 'disabled'].includes(s)) return false
  return false
}

function netshDirection(v) {
  const s = String(v ?? '').trim().toLowerCase()
  if (/^inbound|^入站|^入$/.test(s)) return 'inbound'
  if (/^outbound|^出站|^出$/.test(s)) return 'outbound'
  return s
}

function netshAction(v) {
  const s = String(v ?? '').trim().toLowerCase()
  if (/^allow|^允许/.test(s)) return 'allow'
  if (/^block|^阻止/.test(s)) return 'block'
  return s
}

function netshProtocol(v) {
  const s = String(v ?? '').trim().toLowerCase()
  if (['any', '任意', '任何'].includes(s)) return 'any'
  return s
}

/** zh 值 → 英文 token（profileCoversPrivatePublic 消费 'private'/'public'/'any'）。 */
function netshProfileToken(tok) {
  const t = String(tok ?? '').trim().toLowerCase()
  const map = { '专用': 'private', '公用': 'public', '域': 'domain', '所有': 'any', '任意': 'any', '任何': 'any' }
  return map[t] ?? t
}

/**
 * 解析 netsh `advfirewall firewall show rule name=all verbose` 文本输出。
 * 返回 { rules, error }（与 parseRulesOutput 同形）：空输出 = 无规则；
 * 非空但解析不出任何已知字段 = error（未知本地化 → 中性结论）。
 */
export function parseNetshRulesOutput(text) {
  const raw = String(text ?? '')
  const lines = raw.split(/\r?\n/)
  const rules = []
  let cur = null
  let recognized = false
  const flush = () => {
    if (!cur) return
    const profileTokens = (cur.profile ?? '').split(/[,\s、，]+/).map(netshProfileToken).filter(Boolean)
    rules.push({
      name: cur.ruleName ?? '',
      displayName: cur.ruleName ?? '',
      enabled: netshBool(cur.enabled),
      direction: netshDirection(cur.direction),
      action: netshAction(cur.action),
      // 归一为英文 token（ruleMatches/summarizeRule 消费 profileRaw；zh 值翻译）
      profileRaw: profileTokens.join(','),
      profiles: profileTokens,
      program: normalizeWinPath(cur.program),
      protocol: netshProtocol(cur.protocol),
    })
    cur = null
  }
  for (const line of lines) {
    if (/^\s*-{3,}\s*$/.test(line)) continue // 分隔线忽略——规则块以下一条 Rule Name 行分界
    if (/^\s*$/u.test(line)) continue
    let hit = false
    for (const [key, re] of NETSH_FIELD_LABELS) {
      const m = re.exec(line)
      if (!m) continue
      if (key === 'ruleName') flush() // 新块开始：先落上一块
      else if (!cur) { hit = true; break } // 块外散行（页眉等）忽略
      cur = cur ?? {}
      const value = line.slice(m[0].length)
      if (key === 'program') {
        const prog = value.trim()
        cur.program = (!prog || /^\(null\)$/.test(prog) || prog === '任何' || prog.toLowerCase() === 'any') ? '' : prog
      } else {
        cur[key] = value.trim()
      }
      recognized = true
      hit = true
      break
    }
    // 块内未知字段行（说明/本地端口/边缘遍历…）忽略
  }
  flush()
  if (rules.length === 0 && raw.trim() && !recognized) {
    return { rules: [], error: 'unrecognized_netsh_output' }
  }
  return { rules, error: null }
}

/** netsh 降级探测参数（一次调用拿全部规则，无逐规则 cmdlet 往返）。 */
export function buildNetshShowArgs() {
  return ['advfirewall', 'firewall', 'show', 'rule', 'name=all', 'verbose']
}

function summarizeRule(rule) {
  if (!rule) return null
  return {
    name: rule.name || rule.displayName || null,
    displayName: rule.displayName || null,
    profile: rule.profileRaw,
    program: rule.program,
    protocol: rule.protocol,
  }
}

// PowerShell 探测脚本：一次取全入站 Allow 规则的名称/启停/档位/程序/协议。
// -NonInteractive 防止挂起；$ErrorActionPreference='SilentlyContinue' 避免单 rule
// 查 filter 失败刷错；ConvertTo-Json -Compress 输出单行 JSON（单项=对象）。
const PS_DETECT_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'",
  'Get-NetFirewallRule -Direction Inbound -Action Allow | ForEach-Object {',
  '  $af = $_ | Get-NetFirewallApplicationFilter',
  '  $pf = $_ | Get-NetFirewallPortFilter',
  '  [pscustomobject]@{ Name=$_.Name; DisplayName=$_.DisplayName; Enabled=[string]$_.Enabled; Direction=[string]$_.Direction; Action=[string]$_.Action; Profile=[string]$_.Profile; Program=$af.Program; Protocol=$pf.Protocol }',
  '} | ConvertTo-Json -Compress -Depth 3',
].join('\n')

export function buildDetectArgs() {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_DETECT_SCRIPT]
}

/** netsh add 参数（spawn/execFile 逐项传递）。 */
export function buildAddArgs(execPath = process.execPath, ruleName = buildRuleName(execPath)) {
  return [
    'advfirewall', 'firewall', 'add', 'rule',
    `name=${ruleName}`,
    'dir=in',
    'action=allow',
    `program=${execPath}`,
    'enable=yes',
    `profile=${PROFILE_TARGET}`,
    'protocol=any',
  ]
}

/** 提权时的 netsh 命令行（带引号；供 Start-Process -ArgumentList 单字符串）。 */
export function buildNetshCommandLine(execPath = process.execPath, ruleName = buildRuleName(execPath)) {
  const q = (v) => `"${String(v).replace(/"/g, '')}"`
  return [
    'advfirewall', 'firewall', 'add', 'rule',
    `name=${q(ruleName)}`,
    'dir=in',
    'action=allow',
    `program=${q(execPath)}`,
    'enable=yes',
    `profile=${PROFILE_TARGET}`,
    'protocol=any',
  ].join(' ')
}

/** PowerShell 单引号字符串转义。 */
function psSingleQuote(s) {
  return String(s).replace(/'/g, "''")
}

/** UAC 提权命令：Start-Process netsh.exe -Verb RunAs -Wait -WindowStyle Hidden。 */
export function buildElevateArgs(execPath = process.execPath, ruleName = buildRuleName(execPath)) {
  const argLine = buildNetshCommandLine(execPath, ruleName)
  const script = `Start-Process -FilePath 'netsh.exe' -ArgumentList '${psSingleQuote(argLine)}' -Verb RunAs -Wait -WindowStyle Hidden`
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script]
}

function defaultRunner(file, args, { timeoutMs = DETECT_TIMEOUT_MS, maxBuffer = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer }, (err, stdout, stderr) => {
        const out = String(stdout ?? '')
        const errOut = String(stderr ?? '')
        if (!err) {
          resolve({ ok: true, code: 0, stdout: out, stderr: errOut, timedOut: false, error: null })
          return
        }
        const timedOut = Boolean(err.killed) || err.code === 'ETIMEDOUT' || /timed?\s*out/i.test(String(err.message ?? ''))
        resolve({
          ok: false,
          code: typeof err.code === 'number' ? err.code : -1,
          stdout: out,
          stderr: errOut,
          timedOut,
          error: timedOut ? `timeout ${timeoutMs}ms` : String(err.message ?? err),
        })
      })
    } catch (err) {
      resolve({ ok: false, code: -1, stdout: '', stderr: '', timedOut: false, error: String(err?.message ?? err) })
    }
  })
}

/** 归一化 runner 返回值（mock 可只给 {code,stdout} 或 {ok,stdout}），异常转失败不抛。 */
async function safeRun(runner, file, args, opts) {
  try {
    const r = await runner(file, args, opts)
    if (!r || typeof r !== 'object') return { ok: false, code: -1, stdout: '', stderr: '', timedOut: false, error: 'runner returned no result' }
    const code = typeof r.code === 'number' ? r.code : (r.ok === false ? 1 : 0)
    const ok = typeof r.ok === 'boolean' ? r.ok : code === 0
    return {
      ok: ok === true && code === 0,
      code,
      stdout: String(r.stdout ?? ''),
      stderr: String(r.stderr ?? ''),
      timedOut: Boolean(r.timedOut) || /timed?\s*out/i.test(String(r.error ?? '')),
      error: r.error ? String(r.error) : null,
    }
  } catch (err) {
    return { ok: false, code: -1, stdout: '', stderr: '', timedOut: false, error: String(err?.message ?? err) }
  }
}

function briefResult(res) {
  if (!res) return 'no result'
  const raw = [res.error, res.stderr, res.stdout].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
  if (!raw) return `exit=${res.code}`
  return `exit=${res.code}: ${raw.slice(0, 240)}`
}

/** 规则集匹配（PowerShell JSON 与 netsh 文本两通道共用）：细分未命中原因。
 *  via 仅作诊断字段（'powershell' | 'netsh'）。 */
function matchFromRules(rules, execPath, ruleName, via) {
  const matched = rules.filter((r) => ruleMatches(r, execPath))
  if (matched.length === 0) {
    // 细分未命中原因便于排障：同名但档位不足 / 同程序但仅单档 / 同程序但协议/方向不符
    const sameProgram = rules.filter((r) => r.program === normalizeWinPath(execPath))
    let reason = 'no_match'
    if (sameProgram.length > 0) {
      const partialProfile = sameProgram.some((r) => r.action === 'allow' && r.direction === 'inbound' && r.enabled)
      reason = partialProfile ? 'insufficient_profile' : 'rule_not_applicable'
    }
    return { present: false, ruleName, reason, candidates: sameProgram.map(summarizeRule), via }
  }
  const preferred = matched.find((r) => r.displayName === ruleName || r.name === ruleName) ?? matched[0]
  return { present: true, ruleName, reason: 'present', matchRule: summarizeRule(preferred), via }
}

/**
 * win32 探测：是否存在覆盖当前可执行文件的入站 Allow 规则。
 * 通道：PowerShell Get-NetFirewallRule JSON（主，locale 无关）→ 超时/失败/解析
 * 失败时降级 netsh show rule 文本解析（r19，快但本地化敏感）。两通道都拿不到
 * 确定性结论时返回 detect_timeout/detect_failed/parse_failed（中性——调用方
 * 不得据此断言 rule_missing）。
 * @returns {Promise<{present:boolean, matchRule?:object, ruleName:string, reason:string, via?:string}>}
 */
export async function detectWindowsRule({
  runner = defaultRunner,
  execPath = process.execPath,
  ruleName = buildRuleName(execPath),
  timeoutMs = DETECT_TIMEOUT_MS,
} = {}) {
  const res = await safeRun(runner, 'powershell.exe', buildDetectArgs(), { timeoutMs, kind: 'detect' })
  if (res.ok) {
    const { rules, error } = parseRulesOutput(res.stdout)
    if (!error) return matchFromRules(rules, execPath, ruleName, 'powershell')
  }
  // 降级：netsh 文本解析（单进程全量 dump；规则多的机器 maxBuffer 提到 16MB）
  const ns = await safeRun(runner, 'netsh.exe', buildNetshShowArgs(), {
    timeoutMs, kind: 'detect_netsh', maxBuffer: 16 * 1024 * 1024,
  })
  if (ns.ok) {
    const { rules: nsRules, error: nsError } = parseNetshRulesOutput(ns.stdout)
    if (!nsError) return matchFromRules(nsRules, execPath, ruleName, 'netsh')
  }
  // 两通道皆不确定 → 中性结论（保留主通道原因，附两通道诊断摘要）
  const reason = !res.ok ? (res.timedOut ? 'detect_timeout' : 'detect_failed') : 'parse_failed'
  return {
    present: false, ruleName, reason,
    detail: `powershell ${briefResult(res)}; netsh ${briefResult(ns)}`,
  }
}

/**
 * win32 补规则：detect → netsh add（必要时 UAC 提权一次）→ 二次 detect 确认。
 * 永不抛错；结果经 logger 结构化事件记录。
 */
export async function ensureWindowsFirewall({
  runner = defaultRunner,
  execPath = process.execPath,
  log = null,
  ruleName = buildRuleName(execPath),
  detectTimeoutMs = DETECT_TIMEOUT_MS,
  addTimeoutMs = ADD_TIMEOUT_MS,
  elevateTimeoutMs = ELEVATE_TIMEOUT_MS,
} = {}) {
  const startedAt = Date.now()
  const emit = (level, code, fields) => {
    try { log?.event?.(level, code, fields) } catch { /* logging never blocks */ }
  }
  const det = await detectWindowsRule({ runner, execPath, ruleName, timeoutMs: detectTimeoutMs })
  if (det.present) {
    emit('info', 'firewall_rule_present', {
      ok: true, status: 'present', ruleName, program: execPath, profile: PROFILE_TARGET,
      matchRule: det.matchRule,
      note: `firewall rule already covers ${execPath}`,
    })
    return { status: 'present', ruleName, program: execPath, matchRule: det.matchRule, durationMs: Date.now() - startedAt }
  }

  // 1) 直接尝试（管理员会话一次成功）
  const addArgs = buildAddArgs(execPath, ruleName)
  const addRes = await safeRun(runner, 'netsh.exe', addArgs, { timeoutMs: addTimeoutMs, kind: 'add' })
  let method = 'direct'
  let errorText = addRes.ok ? null : `add ${briefResult(addRes)}`
  let elevatedOk = false

  // 2) 失败 → 一次 UAC 提权（用户取消/超时 → 进入 warn）
  if (!addRes.ok) {
    method = 'elevated'
    const elevArgs = buildElevateArgs(execPath, ruleName)
    const elevRes = await safeRun(runner, 'powershell.exe', elevArgs, { timeoutMs: elevateTimeoutMs, kind: 'elevate' })
    elevatedOk = elevRes.ok === true
    if (!elevRes.ok) errorText = [errorText, `elevate ${briefResult(elevRes)}`].filter(Boolean).join('; ')
  }

  // 3) 二次 detect 确认（不轻信退出码）
  const after = await detectWindowsRule({ runner, execPath, ruleName, timeoutMs: detectTimeoutMs })
  if (after.present) {
    const durationMs = Date.now() - startedAt
    emit('info', 'firewall_rule_added', {
      ok: true, status: 'added', ruleName, program: execPath, profile: PROFILE_TARGET,
      method, matchRule: after.matchRule, via: after.via ?? null, durationMs,
      note: `firewall rule added (${method}) for ${execPath}`,
    })
    return { status: 'added', method, ruleName, program: execPath, matchRule: after.matchRule, durationMs }
  }

  // r19：确认通道超时/失败 ≠ 规则缺失。add（或提权）已明确成功执行、只是
  // 二次 detect 拿不到确定性结论（超时/命令失败/未知本地化解析失败）→ 中性
  // 事件 firewall_rule_verify_timeout，不断言 missing；用户按 §4.2 人工核验。
  const reason = after.reason ?? 'not_detected_after_add'
  const addDefinitelyFailed = !addRes.ok && !elevatedOk // add + 提权双明确失败
  if (['detect_timeout', 'detect_failed', 'parse_failed'].includes(reason) && !addDefinitelyFailed) {
    const durationMs = Date.now() - startedAt
    emit('warn', 'firewall_rule_verify_timeout', {
      ok: false, status: 'verify_timeout', ruleName, program: execPath, profile: PROFILE_TARGET,
      method, addedExitOk: addRes.ok, elevatedOk, reason, error: errorText, via: after.via ?? null, durationMs,
      note: `add executed${method === 'elevated' ? ' (UAC elevation succeeded)' : ''} but verify timed out/failed (${reason}) — rule is likely in effect; verify manually with §4.2: netsh advfirewall firewall show rule name="${ruleName}"`,
    })
    return { status: 'verify_timeout', reason, method, elevatedOk, ruleName, program: execPath, error: errorText, durationMs }
  }

  // 真缺失：add/提权明确失败（needsAdmin）或二次 detect 明确返回未命中。
  const needsAdmin = addDefinitelyFailed
  const error = errorText ?? `rule not detected after add (${reason})`
  emit('warn', 'firewall_rule_missing', {
    ok: false, status: 'missing', reason, needsAdmin,
    program: execPath, ruleName, error, via: after.via ?? null, durationMs: Date.now() - startedAt,
    note: `firewall rule missing for ${execPath}; allow inbound TCP/UDP manually or run as administrator`,
  })
  return { status: 'missing', reason, needsAdmin, ruleName, program: execPath, error }
}

/**
 * 防火墙服务工厂（平台分发 + 可注入 runner/platform/execPath）。
 * ensure() 永不抛错。
 */
export function createFirewallService({
  platform = process.platform,
  runner = defaultRunner,
  execPath = process.execPath,
  log = null,
  detectTimeoutMs = DETECT_TIMEOUT_MS,
  addTimeoutMs = ADD_TIMEOUT_MS,
  elevateTimeoutMs = ELEVATE_TIMEOUT_MS,
} = {}) {
  const ruleName = buildRuleName(execPath)
  return {
    platform,
    execPath,
    ruleName,
    detect() {
      if (platform !== 'win32') return Promise.resolve({ present: false, ruleName, reason: 'unsupported' })
      return detectWindowsRule({ runner, execPath, ruleName, timeoutMs: detectTimeoutMs })
    },
    async ensure() {
      if (platform !== 'win32') {
        try {
          log?.event?.('debug', 'firewall_rule_unsupported', {
            ok: true, status: 'unsupported', platform, program: execPath, ruleName,
            note: 'auto firewall config is Windows-only; on macOS/Linux allow inbound TCP/UDP manually (accept OS firewall/UAC prompt)',
          })
        } catch { /* logging never blocks */ }
        return { status: 'unsupported', platform, ruleName, program: execPath }
      }
      return ensureWindowsFirewall({
        runner, execPath, log, ruleName,
        detectTimeoutMs, addTimeoutMs, elevateTimeoutMs,
      })
    },
  }
}

/**
 * 是否启用自动配置（纯函数，便于测试）。
 * @returns {{enabled:boolean, reason:string}}
 */
export function resolveFirewallDecision(cfg = {}, env = process.env) {
  const c = cfg ?? {}
  const e = env ?? {}
  if (c.edgeServices === false) return { enabled: false, reason: 'edge_services_disabled' }
  const envVal = String(e.DSH_EDGE_FIREWALL_AUTO ?? '').trim().toLowerCase()
  if (['0', 'false', 'off', 'no'].includes(envVal)) return { enabled: false, reason: 'env_disabled' }
  if (c.firewallAutoConfig === false) return { enabled: false, reason: 'config_disabled' }
  if (c.firewallAutoConfig === true) return { enabled: true, reason: 'config_enabled' }
  if (['1', 'true', 'on', 'yes'].includes(envVal)) return { enabled: true, reason: 'env_enabled' }
  // node --test 子进程自动跳过，防单测触发真实 netsh/UAC；需要测试时显式
  // cfg.firewallAutoConfig:true + 注入 cfg._firewallService / cfg._firewallRunner。
  if (e.NODE_TEST_CONTEXT) return { enabled: false, reason: 'test_context' }
  return { enabled: true, reason: 'default' }
}

export default {
  createFirewallService,
  ensureWindowsFirewall,
  detectWindowsRule,
  resolveFirewallDecision,
  buildRuleName,
  buildAddArgs,
  buildElevateArgs,
  buildNetshCommandLine,
  buildDetectArgs,
  buildNetshShowArgs,
  parseRulesOutput,
  parseNetshRulesOutput,
  parseProfile,
  profileCoversPrivatePublic,
  ruleMatches,
  normalizeWinPath,
}
