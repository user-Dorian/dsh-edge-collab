// Windows 防火墙入站自动配置（2026-12-30）：detect/ensure/UAC/幂等/禁用/非 win32 + 插件初始化接入。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const {
  createFirewallService,
  ensureWindowsFirewall,
  detectWindowsRule,
  resolveFirewallDecision,
  buildRuleName,
  buildAddArgs,
  buildElevateArgs,
  buildNetshCommandLine,
  parseRulesOutput,
  parseProfile,
  profileCoversPrivatePublic,
  ruleMatches,
  normalizeWinPath,
} = await import('../lib/firewall.mjs')
const { A2AEdgeCollabPlugin } = await import('../lib/index.js')

const EXEC = 'C:\\Users\\20664\\apps\\nodejs\\node.exe'
const DEV_A = 'dev-ffffffffffffffffffffffff'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

installHomeIsolation()

function makeHome(prefix = 'a2a-fw-') {
  const home = mkdtempSync(join(tmpdir(), prefix))
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  return home
}

function sampleRule(over = {}) {
  return {
    Name: 'dsh-edge-collab (node.exe)',
    DisplayName: 'dsh-edge-collab (node.exe)',
    Enabled: 'True',
    Direction: 'Inbound',
    Action: 'Allow',
    Profile: 'Private, Public',
    Program: EXEC,
    Protocol: 'Any',
    ...over,
  }
}

function classify(file, args) {
  const f = String(file).toLowerCase()
  if (f.includes('netsh')) return 'add'
  if (f.includes('powershell')) {
    const s = String(args?.[args.length - 1] ?? '')
    if (s.includes('Get-NetFirewallRule')) return 'detect'
    if (s.includes('Start-Process')) return 'elevate'
  }
  return 'other'
}

/** stateful mock runner：detect 返回 rules（或函数）；add/elevate 可按配置改变探测结果。 */
function makeRunner(opts = {}) {
  const calls = []
  let rules = opts.rules ?? []
  const runner = async (file, args, callOpts = {}) => {
    const kind = classify(file, args)
    calls.push({ kind, file, args: [...args], opts: callOpts })
    if (kind === 'detect') {
      const cur = typeof rules === 'function' ? rules(calls) : rules
      return { ok: true, code: 0, stdout: JSON.stringify(cur), stderr: '' }
    }
    if (kind === 'add') {
      const res = typeof opts.addResult === 'function' ? opts.addResult(calls) : (opts.addResult ?? { ok: true, code: 0, stdout: 'Ok.' })
      if ((res.ok === undefined ? (res.code ?? 0) === 0 : res.ok) && opts.onAdd) rules = opts.onAdd(rules, calls)
      return res
    }
    if (kind === 'elevate') {
      const res = typeof opts.elevateResult === 'function' ? opts.elevateResult(calls) : (opts.elevateResult ?? { ok: true, code: 0, stdout: '' })
      if ((res.ok === undefined ? (res.code ?? 0) === 0 : res.ok) && opts.onElevate) rules = opts.onElevate(rules, calls)
      return res
    }
    return { ok: false, code: 1, error: 'unexpected call' }
  }
  return { runner, calls }
}

function makeLog() {
  const events = []
  return { events, event(level, code, fields = {}) { events.push({ level, code, ...fields }) } }
}

// ── 1. detect：解析与匹配 ────────────────────────────────────────────────────

test('FW-1: detect 命中覆盖规则（Private+Public / Any / 大小写路径）→ present 且 ensure 不再 add', async () => {
  assert.equal(ruleMatches(parseRulesOutput(JSON.stringify(sampleRule({ Program: EXEC.toUpperCase(), Profile: 'Any' }))).rules[0], EXEC), true)
  for (const [profile, program] of [['Private, Public', EXEC], ['Any', EXEC.toLowerCase()], ['Domain, Private, Public', `"${EXEC}"`, ]]) {
    const { runner } = makeRunner({ rules: [sampleRule({ Profile: profile, Program: program })] })
    const det = await detectWindowsRule({ runner, execPath: EXEC })
    assert.equal(det.present, true, `应命中 profile=${profile}`)
    assert.equal(det.reason, 'present')
    assert.equal(det.matchRule.name, 'dsh-edge-collab (node.exe)')
  }
  const { runner, calls } = makeRunner({ rules: [sampleRule()] })
  const log = makeLog()
  const res = await ensureWindowsFirewall({ runner, execPath: EXEC, log })
  assert.equal(res.status, 'present')
  assert.equal(calls.filter((c) => c.kind === 'add').length, 0, '已存在规则不得重复 add')
  assert.equal(calls.filter((c) => c.kind === 'elevate').length, 0)
  assert.ok(log.events.some((e) => e.code === 'firewall_rule_present' && e.program === EXEC))
})

test('FW-2: detect 未命中：仅 Public / 不同程序 / TCP / 禁用 / 方向出站 → 不匹配并说明原因', async () => {
  const onlyPublic = [sampleRule({ Profile: 'Public' })]
  let r = makeRunner({ rules: onlyPublic })
  let det = await detectWindowsRule({ runner: r.runner, execPath: EXEC })
  assert.equal(det.present, false)
  assert.equal(det.reason, 'insufficient_profile')
  assert.equal(det.candidates.length, 1)

  for (const variant of [
    sampleRule({ Program: 'C:\\Other\\node.exe' }),
    sampleRule({ Protocol: 'TCP' }),
    sampleRule({ Enabled: 'False' }),
    sampleRule({ Direction: 'Outbound' }),
    sampleRule({ Action: 'Block' }),
  ]) {
    r = makeRunner({ rules: [variant] })
    det = await detectWindowsRule({ runner: r.runner, execPath: EXEC })
    assert.equal(det.present, false, '不满足覆盖条件不得判 present')
  }
  // 空输出 / 非 JSON / 命令失败
  const emptyDet = await detectWindowsRule({ runner: async () => ({ ok: true, code: 0, stdout: '' }), execPath: EXEC })
  assert.equal(emptyDet.present, false)
  assert.equal(emptyDet.reason, 'no_match')
  const badDet = await detectWindowsRule({ runner: async () => ({ ok: true, code: 0, stdout: 'not-json' }), execPath: EXEC })
  assert.equal(badDet.reason, 'parse_failed')
  const failDet = await detectWindowsRule({ runner: async () => ({ ok: false, code: 1, stderr: 'boom' }), execPath: EXEC })
  assert.equal(failDet.reason, 'detect_failed')
})

test('FW-3: 缺失 → netsh add 参数精确（name 含 basename/program=execPath/profile=private,public/dir=in/action=allow/protocol=any）→ 二次 detect 成功', async () => {
  const { runner, calls } = makeRunner({
    rules: [],
    onAdd: () => [sampleRule()],
  })
  const log = makeLog()
  const res = await ensureWindowsFirewall({ runner, execPath: EXEC, log })
  assert.equal(res.status, 'added')
  assert.equal(res.method, 'direct')
  const addCalls = calls.filter((c) => c.kind === 'add')
  assert.equal(addCalls.length, 1)
  const args = addCalls[0].args
  assert.equal(addCalls[0].file, 'netsh.exe')
  assert.deepEqual(args, [
    'advfirewall', 'firewall', 'add', 'rule',
    'name=dsh-edge-collab (node.exe)',
    'dir=in', 'action=allow',
    `program=${EXEC}`,
    'enable=yes', 'profile=private,public', 'protocol=any',
  ])
  assert.equal(buildRuleName(EXEC), 'dsh-edge-collab (node.exe)')
  assert.deepEqual(buildAddArgs(EXEC), args)
  // 顺序：detect → add → detect（二次确认）
  assert.deepEqual(calls.map((c) => c.kind), ['detect', 'add', 'detect'])
  assert.equal(calls.filter((c) => c.kind === 'elevate').length, 0, '直接成功无需提权')
  const added = log.events.find((e) => e.code === 'firewall_rule_added')
  assert.ok(added, 'info firewall_rule_added')
  assert.equal(added.ruleName, 'dsh-edge-collab (node.exe)')
  assert.equal(added.program, EXEC)
  assert.equal(added.profile, 'private,public')
  assert.equal(added.method, 'direct')
})

test('FW-4: 幂等——重复 ensure 第二次检测到已存在，不重复 add', async () => {
  const { runner, calls } = makeRunner({ rules: [], onAdd: () => [sampleRule()] })
  const a = await ensureWindowsFirewall({ runner, execPath: EXEC })
  const b = await ensureWindowsFirewall({ runner, execPath: EXEC })
  assert.equal(a.status, 'added')
  assert.equal(b.status, 'present')
  assert.equal(calls.filter((c) => c.kind === 'add').length, 1, '全程只 add 一次')
})

test('FW-5: 直接 add 失败 → 一次 UAC 提权（Start-Process -Verb RunAs）→ 二次确认成功记 added(method=elevated)', async () => {
  const { runner, calls } = makeRunner({
    rules: [],
    addResult: { ok: false, code: 1, stderr: 'The requested operation requires elevation.' },
    onElevate: () => [sampleRule()],
  })
  const log = makeLog()
  const res = await ensureWindowsFirewall({ runner, execPath: EXEC, log })
  assert.equal(res.status, 'added')
  assert.equal(res.method, 'elevated')
  assert.deepEqual(calls.map((c) => c.kind), ['detect', 'add', 'elevate', 'detect'])
  const elev = calls.find((c) => c.kind === 'elevate')
  assert.equal(elev.file, 'powershell.exe')
  assert.ok(elev.args.includes('-NoProfile'))
  assert.ok(elev.args.includes('-ExecutionPolicy'))
  const script = elev.args[elev.args.length - 1]
  assert.match(script, /Start-Process -FilePath 'netsh\.exe'/)
  assert.match(script, /-Verb RunAs -Wait -WindowStyle Hidden/)
  assert.match(script, /name="dsh-edge-collab \(node\.exe\)"/)
  assert.match(script, /program="C:\\Users\\20664\\apps\\nodejs\\node\.exe"/)
  assert.match(script, /profile=private,public/)
  assert.equal(res.method, 'elevated')
  assert.ok(log.events.some((e) => e.code === 'firewall_rule_added' && e.method === 'elevated'))
  // 单独核对提权命令行构造
  assert.equal(buildElevateArgs(EXEC).length, 6)
  assert.match(buildNetshCommandLine(EXEC), /profile=private,public protocol=any$/)
})

test('FW-6: add 失败且 UAC 提权失败/取消 → warn firewall_rule_missing（needsAdmin=true/program/error），不抛错', async () => {
  const { runner, calls } = makeRunner({
    rules: [],
    addResult: { ok: false, code: 1, stderr: 'Access is denied.' },
    elevateResult: { ok: false, code: 1, stderr: 'The operation was canceled by the user.' },
  })
  const log = makeLog()
  let res
  await assert.doesNotReject(async () => { res = await ensureWindowsFirewall({ runner, execPath: EXEC, log }) })
  assert.equal(res.status, 'missing')
  assert.equal(res.needsAdmin, true)
  assert.match(res.error, /elevate/i)
  assert.deepEqual(calls.map((c) => c.kind), ['detect', 'add', 'elevate', 'detect'])
  const warn = log.events.find((e) => e.code === 'firewall_rule_missing')
  assert.ok(warn, '必须打 warn firewall_rule_missing')
  assert.equal(warn.level, 'warn')
  assert.equal(warn.ok, false)
  assert.equal(warn.needsAdmin, true)
  assert.equal(warn.program, EXEC)
  assert.ok(warn.error && warn.error.length > 0)
  assert.ok(warn.reason)
})

test('FW-7: add 退出码成功但二次 detect 仍缺失 → warn missing（needsAdmin=false），不轻信退出码', async () => {
  const { runner } = makeRunner({ rules: [], addResult: { ok: true, code: 0, stdout: 'Ok.' } })
  const log = makeLog()
  const res = await ensureWindowsFirewall({ runner, execPath: EXEC, log })
  assert.equal(res.status, 'missing')
  assert.equal(res.needsAdmin, false)
  assert.ok(log.events.some((e) => e.code === 'firewall_rule_missing' && e.needsAdmin === false))
})

test('FW-8: 非 win32 不执行任何系统命令，记 firewall_rule_unsupported', async () => {
  const { runner, calls } = makeRunner({ rules: [] })
  const log = makeLog()
  const svc = createFirewallService({ platform: 'linux', runner, execPath: EXEC, log })
  const res = await svc.ensure()
  assert.equal(res.status, 'unsupported')
  assert.equal(calls.length, 0, '非 win32 零命令执行')
  const ev = log.events.find((e) => e.code === 'firewall_rule_unsupported')
  assert.ok(ev, '记 firewall_rule_unsupported')
  assert.equal(ev.platform, 'linux')
  assert.equal(ev.ruleName, 'dsh-edge-collab (node.exe)')
})

test('FW-9: 开关决策——edgeServices:false / firewallAutoConfig:false / env=0 禁用，默认启用，test 上下文默认跳过，显式 true 强制', () => {
  assert.deepEqual(resolveFirewallDecision({ edgeServices: false }, {}), { enabled: false, reason: 'edge_services_disabled' })
  assert.deepEqual(resolveFirewallDecision({}, {}), { enabled: true, reason: 'default' })
  assert.deepEqual(resolveFirewallDecision({}, { DSH_EDGE_FIREWALL_AUTO: '0' }), { enabled: false, reason: 'env_disabled' })
  assert.deepEqual(resolveFirewallDecision({ firewallAutoConfig: true }, { DSH_EDGE_FIREWALL_AUTO: '0' }), { enabled: false, reason: 'env_disabled' }, 'env=0 是硬开关')
  assert.deepEqual(resolveFirewallDecision({ firewallAutoConfig: false }, {}), { enabled: false, reason: 'config_disabled' })
  assert.deepEqual(resolveFirewallDecision({}, { NODE_TEST_CONTEXT: 'child-v8' }), { enabled: false, reason: 'test_context' })
  assert.deepEqual(resolveFirewallDecision({ firewallAutoConfig: true }, { NODE_TEST_CONTEXT: 'child-v8' }), { enabled: true, reason: 'config_enabled' })
  assert.deepEqual(resolveFirewallDecision({ firewallAutoConfig: true }, { DSH_EDGE_FIREWALL_AUTO: '1' }), { enabled: true, reason: 'config_enabled' })
  // 纯函数辅助
  assert.deepEqual(parseProfile('Private, Public'), ['private', 'public'])
  assert.equal(profileCoversPrivatePublic('Domain, Private, Public'), true)
  assert.equal(profileCoversPrivatePublic('Private'), false)
  assert.equal(profileCoversPrivatePublic('Any'), true)
  assert.equal(normalizeWinPath(' "C:/Users/A/Node.EXE" '), 'c:\\users\\a\\node.exe')
  const parsed = parseRulesOutput(JSON.stringify([sampleRule(), sampleRule({ Name: 'other' })]))
  assert.equal(parsed.rules.length, 2)
  assert.equal(parsed.error, null)
  assert.equal(parseRulesOutput('').rules.length, 0)
  assert.match(parseRulesOutput('{bad').error, /invalid_json/)
  // 提权脚本单引号转义（路径含 ' 不破坏 PS 单引号字符串）
  const script = buildElevateArgs("C:\\Users\\O'Brien\\node.exe").at(-1)
  assert.match(script, /C:\\Users\\O''Brien\\node\.exe/)
})

// ── 2. 插件初始化接入 ────────────────────────────────────────────────────────

function readEvents(logDir) {
  const file = join(logDir, 'a2a.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}

async function waitFor(fn, timeoutMs = 2000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return true
    await sleep(stepMs)
  }
  return false
}

const EDGE_UNIQUE = {
  pairPort: 0,
  announcePort: 55711,
  announceGroup: '239.255.42.61',
}

let ORIG_ENV
beforeEach(() => {
  ORIG_ENV = {
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    DSH_EDGE_FIREWALL_AUTO: Object.prototype.hasOwnProperty.call(process.env, 'DSH_EDGE_FIREWALL_AUTO') ? process.env.DSH_EDGE_FIREWALL_AUTO : undefined,
  }
})
afterEach(() => {
  process.env.USERPROFILE = ORIG_ENV.USERPROFILE
  process.env.HOME = ORIG_ENV.HOME
  if (ORIG_ENV.DSH_EDGE_FIREWALL_AUTO === undefined) delete process.env.DSH_EDGE_FIREWALL_AUTO
  else process.env.DSH_EDGE_FIREWALL_AUTO = ORIG_ENV.DSH_EDGE_FIREWALL_AUTO
})

test('FW-P1: 插件构造触发一次防火墙初始化（注入 fake service），重复调用不重复执行', async () => {
  const home = makeHome()
  const calls = []
  const fake = {
    async ensure() { calls.push('ensure'); return { status: 'present' } },
  }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {}, get: () => undefined }, {
    selfName: 'A', displayName: '对外智能体-A', logLevel: 'debug',
    workspaceRoot: join(home, 'ws'), logDir: join(home, 'logs'),
    firewallAutoConfig: true, _firewallService: fake,
    ...EDGE_UNIQUE,
  })
  try {
    await plugin._firewallPromise
    assert.equal(calls.length, 1, '构造期触发防火墙初始化恰一次')
    plugin._initFirewallAutoConfig()
    await Promise.resolve()
    assert.equal(calls.length, 1, '同实例重复触发幂等')
  } finally { await plugin.stop() }
})

test('FW-P2: firewallAutoConfig:false / env DSH_EDGE_FIREWALL_AUTO=0 时插件不触发（记 skipped 事件）', async () => {
  const home = makeHome()
  const calls = []
  const fake = { async ensure() { calls.push('ensure'); return { status: 'present' } } }
  const cfgBase = {
    selfName: 'A', displayName: '对外智能体-A', logLevel: 'debug',
    workspaceRoot: join(home, 'ws'), logDir: join(home, 'logs'), _firewallService: fake,
    ...EDGE_UNIQUE,
  }
  const p1 = new A2AEdgeCollabPlugin({ inject: () => {}, get: () => undefined }, { ...cfgBase, firewallAutoConfig: false })
  try {
    await sleep(50)
    assert.equal(calls.length, 0, 'config_disabled 不触发')
    const ev = readEvents(join(home, 'logs'))
    assert.ok(ev.some((e) => e.code === 'firewall_rule_skipped' && e.reason === 'config_disabled'), '记 firewall_rule_skipped(config_disabled)')
  } finally { await p1.stop() }

  process.env.DSH_EDGE_FIREWALL_AUTO = '0'
  A2AEdgeCollabPlugin._resetPrimaryClaimsForTests() // 模拟进程重启（§12.11）
  const p2 = new A2AEdgeCollabPlugin({ inject: () => {}, get: () => undefined }, { ...cfgBase, firewallAutoConfig: true })
  try {
    await sleep(50)
    assert.equal(calls.length, 0, 'env_disabled 压过显式 true，不触发')
    const ev = readEvents(join(home, 'logs'))
    assert.ok(ev.some((e) => e.code === 'firewall_rule_skipped' && e.reason === 'env_disabled'), '记 firewall_rule_skipped(env_disabled)')
  } finally { await p2.stop() }
})

test('FW-P3: edgeServices:false 时插件不触发防火墙（纯账本模式）', async () => {
  const home = makeHome()
  const calls = []
  const fake = { async ensure() { calls.push('ensure'); return { status: 'present' } } }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, {
    edgeServices: false, selfName: 'A', displayName: '对外智能体-A',
    workspaceRoot: join(home, 'ws'), logDir: join(home, 'logs'),
    firewallAutoConfig: true, _firewallService: fake,
  })
  try {
    await sleep(50)
    assert.equal(calls.length, 0, 'edgeServices:false 不触发防火墙')
  } finally { await plugin.stop() }
})
