// r19 真机缺陷修复回归（2026-12-30）：
//   缺陷1 P1 网卡误选虚拟 TUN——本机真机 discovery 绑定 Clash/Mihomo TUN（198.18.0.1，
//         枚举首位）→ 组播进 TUN、announced URL 对端不可达（证据 .dsh-bare-r18-a/a2a.log:7602）。
//   缺陷2 P2 防火墙 detect 超时假阴性——DETECT_TIMEOUT 15s 双超时 → 规则实际加成功却报
//         firewall_rule_missing（证据 .dsh-bare-r18-a/a2a.log:7622 durationMs=33507）。
// 全部为注入依赖的纯函数/桩 socket 测试：不起长驻实例、不写真实 ~/.dsh、不执行系统命令。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  pickLanInterface,
  resolveLanInterface,
  nameExclusionReason,
  addressExclusionReason,
} from '../lib/netif.mjs'
import { createDiscovery } from '../lib/discovery.mjs'
import { createCapability } from '../lib/capability.mjs'
import {
  DETECT_TIMEOUT_MS,
  detectWindowsRule,
  ensureWindowsFirewall,
  parseNetshRulesOutput,
  buildNetshShowArgs,
  ruleMatches,
} from '../lib/firewall.mjs'

const EXEC = 'C:\\Users\\20664\\apps\\nodejs\\node.exe'

// ── 缺陷1：网卡选择（lib/netif.mjs）────────────────────────────────────────

const TUN_FIRST = () => ({
  Mihomo: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
  'vEthernet (WSL)': [{ family: 'IPv4', address: '172.20.0.1', internal: false }],
  WLAN: [{ family: 'IPv4', address: '192.168.110.122', internal: false }],
})

test('NIF-1: TUN 虚拟网卡排首位+真实 WLAN 次位 → 选 WLAN，排除清单含 Mihomo/WSL，非 fallback', () => {
  const picked = pickLanInterface({ networkInterfaces: TUN_FIRST })
  assert.equal(picked.ip, '192.168.110.122')
  assert.equal(picked.name, 'WLAN')
  assert.equal(picked.fallback, false)
  const reasons = Object.fromEntries(picked.excluded.map((e) => [e.name, e.reason]))
  assert.equal(reasons['Mihomo'], 'benchmark_198_18', '198.18.0.0/15 基准段按地址排除')
  assert.match(reasons['vEthernet (WSL)'], /virtual_name/)
  assert.deepEqual(picked.candidates, [{ name: 'WLAN', ip: '192.168.110.122' }])
})

test('NIF-2: 名称排除——Mihomo 非 198.18 地址也按 virtual_name:mihomo 排除（tun/tap/wintun/clash/utun 关键词）', () => {
  assert.equal(nameExclusionReason('Mihomo'), 'virtual_name:mihomo')
  assert.equal(nameExclusionReason('Wintun Userspace Tunnel'), 'virtual_name:wintun')
  assert.equal(nameExclusionReason('Clash'), 'virtual_name:clash')
  assert.equal(nameExclusionReason('utun3'), 'virtual_name:utun')
  assert.equal(nameExclusionReason('TAP-Windows Adapter'), 'virtual_name:tap')
  assert.equal(nameExclusionReason('本地连接'), null)
  assert.equal(nameExclusionReason('以太网'), null)
  assert.equal(addressExclusionReason('198.19.255.255'), 'benchmark_198_18', '198.18.0.0/15 上界也排除')
  assert.equal(addressExclusionReason('198.17.0.1'), null, '段外不误伤')
  assert.equal(addressExclusionReason('127.0.0.1'), 'loopback_127')
  assert.equal(addressExclusionReason('169.254.3.4'), 'link_local_169254')
})

test('NIF-3: 只有虚拟网卡 → 回退旧行为（fallback=true）返回第一个非内部 IPv4 + 完整排除清单', () => {
  const picked = pickLanInterface({
    networkInterfaces: () => ({
      Mihomo: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
      'vEthernet (WSL)': [{ family: 'IPv4', address: '172.20.0.1', internal: false }],
    }),
  })
  assert.equal(picked.fallback, true, '全虚拟 = fallback 回退（不静默，调用方打 discovery_iface_only_virtual）')
  assert.equal(picked.ip, '198.18.0.1')
  assert.equal(picked.name, 'Mihomo')
  assert.equal(picked.candidates.length, 0)
  assert.equal(picked.excluded.length, 2, '候选与排除原因齐全')
})

test('NIF-4: 名称评分——物理提示名（eth/wlan/wi-fi/以太网）优先于枚举序靠前的普通名', () => {
  const picked = pickLanInterface({
    networkInterfaces: () => ({
      'Some Adapter': [{ family: 'IPv4', address: '10.0.0.9', internal: false }],
      '以太网': [{ family: 'IPv4', address: '192.168.1.50', internal: false }],
    }),
  })
  assert.equal(picked.name, '以太网')
  assert.equal(picked.ip, '192.168.1.50')
  assert.equal(picked.fallback, false)
})

test('NIF-5: internal/127/169.254 全排除；空表返回 null', () => {
  const picked = pickLanInterface({
    networkInterfaces: () => ({
      'Loopback Pseudo-Interface 1': [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
      '本地连接* 3': [{ family: 'IPv4', address: '169.254.10.2', internal: false }],
    }),
  })
  assert.equal(picked, null, '只剩回环/link-local → 无可用网卡')
  assert.equal(pickLanInterface({ networkInterfaces: () => ({}) }), null)
})

test('NIF-6: resolveLanInterface——显式名（大小写不敏感）/显式 IPv4 命中；未命中/auto 返回 null', () => {
  const hit = resolveLanInterface('wlan', { networkInterfaces: TUN_FIRST })
  assert.deepEqual(hit, { ip: '192.168.110.122', name: 'WLAN', requested: 'wlan' })
  const byIp = resolveLanInterface('172.20.0.1', { networkInterfaces: TUN_FIRST })
  assert.equal(byIp.name, 'vEthernet (WSL)')
  assert.equal(resolveLanInterface('ghost-nic', { networkInterfaces: TUN_FIRST }), null)
  assert.equal(resolveLanInterface('auto', { networkInterfaces: TUN_FIRST }), null)
  assert.equal(resolveLanInterface('', { networkInterfaces: TUN_FIRST }), null)
})

// ── 缺陷1：discovery 接线（显式覆盖 / only_virtual 事件 / bind 事件排除清单）──

function makeLog() {
  const events = []
  return { events, event(level, code, fields = {}) { events.push({ level, code, ...fields }) } }
}

function makeFakeSocket() {
  const h = {}
  return {
    h,
    on(ev, fn) { h[ev] = fn },
    bind(port, cb) { cb() },
    close() {},
    send(buf, port, group, cb) { cb(null) },
    setMulticastTTL() {},
    setMulticastInterface() {},
    addMembership() {},
    setMulticastLoopback() {},
  }
}

const identity = () => ({ deviceId: 'dev-r19-0000000000001', displayName: 'R19', agentName: 'r19', caps: [], pluginVer: '0', pairPort: 0, fp: 'f'.repeat(32) })

test('NIF-D1: bindInterface 显式网卡名优先于自动算法（discovery_iface_bind explicit=true）', () => {
  const log = makeLog()
  const d = createDiscovery({ identity, selfDeviceId: 'dev-r19-0000000000001', bindInterface: 'wlan' }, null, {
    log, createSocket: makeFakeSocket, networkInterfaces: TUN_FIRST,
  })
  d.start()
  const statusBeforeStop = d.getStatus().interface
  d.stop()
  const bind = log.events.find((e) => e.code === 'discovery_iface_bind')
  assert.ok(bind, 'discovery_iface_bind')
  assert.equal(bind.ifaceName, 'WLAN')
  assert.equal(bind.ifaceIp, '192.168.110.122')
  assert.equal(bind.explicit, true, '显式配置优先')
  assert.equal(bind.requested, 'wlan')
  assert.equal(statusBeforeStop.ip, '192.168.110.122')
})

test('NIF-D2: bindInterface 显式网卡不存在 → warn discovery_iface_requested_missing + 回退自动选卡', () => {
  const log = makeLog()
  const d = createDiscovery({ identity, selfDeviceId: 'dev-r19-0000000000001', bindInterface: 'ghost-nic' }, null, {
    log, createSocket: makeFakeSocket,
    networkInterfaces: TUN_FIRST,
    pickLanInterface: () => ({ name: 'ETH0', ip: '10.0.0.2', fallback: false, excluded: [], candidates: [{ name: 'ETH0', ip: '10.0.0.2' }] }),
  })
  d.start(); d.stop()
  const miss = log.events.find((e) => e.code === 'discovery_iface_requested_missing')
  assert.ok(miss, 'warn discovery_iface_requested_missing')
  assert.equal(miss.level, 'warn')
  assert.equal(miss.requested, 'ghost-nic')
  const bind = log.events.find((e) => e.code === 'discovery_iface_bind')
  assert.equal(bind.ifaceName, 'ETH0', '回退到自动算法结果')
  assert.equal(bind.explicit, false)
})

test('NIF-D3: 全虚拟回退 → warn discovery_iface_only_virtual（含排除清单）；discovery_iface_bind 记录排除结果', () => {
  const log = makeLog()
  const excluded = [
    { name: 'Mihomo', ip: '198.18.0.1', reason: 'benchmark_198_18' },
    { name: 'vEthernet (WSL)', ip: '172.20.0.1', reason: 'virtual_name:vethernet' },
  ]
  const d = createDiscovery({ identity, selfDeviceId: 'dev-r19-0000000000001' }, null, {
    log, createSocket: makeFakeSocket,
    pickLanInterface: () => ({ name: 'Mihomo', ip: '198.18.0.1', fallback: true, excluded, candidates: [] }),
  })
  d.start(); d.stop()
  const onlyVirt = log.events.find((e) => e.code === 'discovery_iface_only_virtual')
  assert.ok(onlyVirt, 'warn discovery_iface_only_virtual（不静默）')
  assert.equal(onlyVirt.level, 'warn')
  assert.equal(onlyVirt.ifaceName, 'Mihomo')
  assert.deepEqual(onlyVirt.excluded, excluded, '列出候选与排除原因')
  const bind = log.events.find((e) => e.code === 'discovery_iface_bind')
  assert.deepEqual(bind.excluded, excluded, 'discovery_iface_bind 记录排除结果')
})

test('NIF-D4: 自动选卡正常路径 → discovery_iface_bind 携带排除清单且无 only_virtual 事件', () => {
  const log = makeLog()
  const d = createDiscovery({ identity, selfDeviceId: 'dev-r19-0000000000001' }, null, {
    log, createSocket: makeFakeSocket, networkInterfaces: TUN_FIRST,
  })
  d.start(); d.stop()
  const bind = log.events.find((e) => e.code === 'discovery_iface_bind')
  assert.equal(bind.ifaceName, 'WLAN')
  assert.equal(bind.explicit, false)
  assert.equal(bind.excluded.length, 2)
  assert.ok(!log.events.some((e) => e.code === 'discovery_iface_only_virtual'), '物理网卡在 → 无回退 warn')
  assert.ok(!log.events.some((e) => e.code === 'discovery_iface_requested_missing'))
})

// ── 缺陷1：capability announced URL 与 discovery 同网卡 ─────────────────────

test('NIF-C1: capability deps.lanInterface 优先——announced URL 与 discovery 钉同一 IP（不再广播 TUN 地址）', () => {
  const cap = createCapability({ displayName: 'A', version: '1.0.0' }, null, {
    pairPort: 63552,
    lanInterface: () => ({ name: 'WLAN', ip: '192.168.110.122' }),
  })
  assert.equal(cap.agentCard().supportedInterfaces[0].url, 'http://192.168.110.122:63552')
  // lanInterface 返回 null（discovery 未启动）→ 回落本地 pickLanInterface 同一算法
  const cap2 = createCapability({ displayName: 'A', version: '1.0.0' }, null, {
    pairPort: 1,
    lanInterface: () => null,
  })
  const expectedIp = pickLanInterface()?.ip ?? null
  const url = cap2.agentCard().supportedInterfaces[0].url
  if (!expectedIp) assert.equal(url, null)
  else assert.equal(url, `http://${expectedIp}:1`)
})

// ── 缺陷2：防火墙 detect 通道与超时策略（lib/firewall.mjs）──────────────────

function netshSampleEnglish(withOurRule) {
  const blocks = [
    [
      'Rule Name:                            other-rule',
      '----------------------------------------------------------------------',
      'Description:                          other',
      'Enabled:                              Yes',
      'Profile:                              Domain',
      'Direction:                            Inbound',
      'Action:                               Allow',
      'Program:                              C:\\other\\app.exe',
      'Protocol:                             TCP',
      '',
    ],
  ]
  if (withOurRule) {
    blocks.push([
      'Rule Name:                            dsh-edge-collab (node.exe)',
      '----------------------------------------------------------------------',
      'Description:                          dsh-edge-collab inbound allow',
      'Enabled:                              Yes',
      'Profile:                              Private, Public',
      'Direction:                            Inbound',
      'Action:                               Allow',
      'Program:                              C:\\Users\\20664\\apps\\nodejs\\node.exe',
      'Protocol:                             Any',
      '',
    ])
  }
  return blocks.flat().join('\n')
}

const NETSH_SAMPLE_CHINESE = [
  '规则名称:                            dsh-edge-collab (node.exe)',
  '----------------------------------------------------------------------',
  '说明:                                协作发现入站放行',
  '已启用:                              是',
  '配置文件:                            专用, 公用',
  '方向:                                入站',
  '操作:                                允许',
  '程序:                                C:\\Users\\20664\\apps\\nodejs\\node.exe',
  '协议:                                任意',
  '',
].join('\n')

/** 分类 runner 调用：detect（PowerShell JSON）/ detect_netsh（show 文本）/ add / elevate。 */
function kindOf(file, args) {
  const f = String(file).toLowerCase()
  if (f.includes('netsh')) return args.includes('show') ? 'detect_netsh' : 'add'
  if (f.includes('powershell')) {
    const s = String(args?.[args.length - 1] ?? '')
    if (s.includes('Get-NetFirewallRule')) return 'detect'
    if (s.includes('Start-Process')) return 'elevate'
  }
  return 'other'
}

function makeRunner(opts = {}) {
  const calls = []
  let rules = opts.rules ?? []
  const runner = async (file, args, callOpts = {}) => {
    const kind = kindOf(file, args)
    calls.push({ kind, file, args: [...args] })
    if (kind === 'detect') {
      const behavior = typeof opts.detect === 'function' ? opts.detect(calls) : (opts.detect ?? { ok: true, code: 0, stdout: JSON.stringify(rules) })
      return behavior
    }
    if (kind === 'detect_netsh') {
      const behavior = typeof opts.detectNetsh === 'function' ? opts.detectNetsh(calls) : (opts.detectNetsh ?? { ok: true, code: 0, stdout: opts.netshText ?? '' })
      return behavior
    }
    if (kind === 'add') {
      const res = typeof opts.addResult === 'function' ? opts.addResult(calls) : (opts.addResult ?? { ok: true, code: 0, stdout: 'Ok.' })
      if (res.ok !== false && res.code !== 1 && opts.onAdd) rules = opts.onAdd(rules, calls)
      return res
    }
    if (kind === 'elevate') {
      const res = typeof opts.elevateResult === 'function' ? opts.elevateResult(calls) : (opts.elevateResult ?? { ok: true, code: 0, stdout: '' })
      if (res.ok !== false && res.code !== 1 && opts.onElevate) rules = opts.onElevate(rules, calls)
      return res
    }
    return { ok: false, code: 1, error: 'unexpected call' }
  }
  return { runner, calls }
}

const PS_TIMEOUT = { ok: false, code: -1, stdout: '', stderr: '', timedOut: true, error: 'timeout 30000ms' }
const NS_TIMEOUT = { ok: false, code: -1, stdout: '', stderr: '', timedOut: true, error: 'timeout 30000ms' }

test('FWV-0: detect 超时上限 15s → 30s（DETECT_TIMEOUT_MS）', () => {
  assert.equal(DETECT_TIMEOUT_MS, 30_000)
})

test('FWV-1: PowerShell 超时 → netsh 文本解析兜底命中 → present(via=netsh)，ensure 不 add', async () => {
  const { runner, calls } = makeRunner({ detect: PS_TIMEOUT, netshText: netshSampleEnglish(true) })
  const det = await detectWindowsRule({ runner, execPath: EXEC })
  assert.equal(det.present, true)
  assert.equal(det.reason, 'present')
  assert.equal(det.via, 'netsh')
  assert.equal(det.matchRule.name, 'dsh-edge-collab (node.exe)')
  const log = makeLog()
  const res = await ensureWindowsFirewall({ runner, execPath: EXEC, log })
  assert.equal(res.status, 'present')
  assert.equal(calls.filter((c) => c.kind === 'add').length, 0, 'netsh 兜底已确认存在 → 不重复 add')
  assert.ok(log.events.some((e) => e.code === 'firewall_rule_present'))
})

test('FWV-2: PowerShell 超时 + netsh 明确未命中 → add 后二次确认仍未命中 → firewall_rule_missing（明确未命中才记）', async () => {
  const { runner, calls } = makeRunner({ detect: PS_TIMEOUT, netshText: netshSampleEnglish(false) })
  const det = await detectWindowsRule({ runner, execPath: EXEC })
  assert.equal(det.present, false)
  assert.equal(det.reason, 'no_match')
  assert.equal(det.via, 'netsh', 'netsh 兜底给出确定性未命中')
  const log = makeLog()
  const res = await ensureWindowsFirewall({ runner, execPath: EXEC, log })
  assert.equal(res.status, 'missing')
  assert.equal(res.needsAdmin, false)
  // 本测试自身先做 1 次 detect（1 netsh）+ ensure 两次 detect（各 1 netsh）= 3
  assert.equal(calls.filter((c) => c.kind === 'detect_netsh').length, 3, '每次 PS 超时都降级 netsh')
  assert.ok(log.events.some((e) => e.code === 'firewall_rule_missing' && e.reason === 'no_match'))
  assert.ok(!log.events.some((e) => e.code === 'firewall_rule_verify_timeout'), '明确未命中 ≠ verify 超时')
})

test('FWV-3: add 成功但二次 detect 双通道超时 → 中性 firewall_rule_verify_timeout（不断言 missing）', async () => {
  const { runner } = makeRunner({ detect: PS_TIMEOUT, detectNetsh: NS_TIMEOUT })
  const log = makeLog()
  const res = await ensureWindowsFirewall({ runner, execPath: EXEC, log })
  assert.equal(res.status, 'verify_timeout')
  const ev = log.events.find((e) => e.code === 'firewall_rule_verify_timeout')
  assert.ok(ev, '中性事件')
  assert.equal(ev.level, 'warn')
  assert.equal(ev.reason, 'detect_timeout')
  assert.equal(ev.addedExitOk, true, '已执行 add（直接成功）')
  assert.equal(ev.elevatedOk, false)
  assert.match(ev.note, /verify manually/i)
  assert.ok(!log.events.some((e) => e.code === 'firewall_rule_missing'), '超时不得报 firewall_rule_missing')
})

test('FWV-4: 直接 add 失败 → UAC 提权成功 → 二次 detect 双超时 → verify_timeout（elevatedOk=true）', async () => {
  const { runner, calls } = makeRunner({
    detect: PS_TIMEOUT, detectNetsh: NS_TIMEOUT,
    addResult: { ok: false, code: 1, stderr: '请求的操作需要提升(作为管理员运行)。' },
  })
  const log = makeLog()
  const res = await ensureWindowsFirewall({ runner, execPath: EXEC, log })
  assert.equal(res.status, 'verify_timeout')
  assert.equal(res.method, 'elevated')
  assert.equal(res.elevatedOk, true)
  assert.deepEqual(calls.map((c) => c.kind), ['detect', 'detect_netsh', 'add', 'elevate', 'detect', 'detect_netsh'])
  const ev = log.events.find((e) => e.code === 'firewall_rule_verify_timeout')
  assert.equal(ev.method, 'elevated')
  assert.equal(ev.elevatedOk, true)
  assert.ok(!log.events.some((e) => e.code === 'firewall_rule_missing'))
})

test('FWV-5: add 失败且提权失败 → 即便二次确认也超时，仍记 firewall_rule_missing（add/提权明确失败）', async () => {
  const { runner } = makeRunner({
    detect: PS_TIMEOUT, detectNetsh: NS_TIMEOUT,
    addResult: { ok: false, code: 1, stderr: 'Access is denied.' },
    elevateResult: { ok: false, code: 1, stderr: 'The operation was canceled by the user.' },
  })
  const log = makeLog()
  const res = await ensureWindowsFirewall({ runner, execPath: EXEC, log })
  assert.equal(res.status, 'missing')
  assert.equal(res.needsAdmin, true)
  assert.ok(log.events.some((e) => e.code === 'firewall_rule_missing' && e.needsAdmin === true))
  assert.ok(!log.events.some((e) => e.code === 'firewall_rule_verify_timeout'))
})

test('FWV-6: PowerShell 主通道正常（JSON ok）→ 不触发 netsh 降级（calls 仅 1 次 detect）', async () => {
  const { runner, calls } = makeRunner({ rules: [] })
  const det = await detectWindowsRule({ runner, execPath: EXEC })
  assert.equal(det.present, false)
  assert.equal(det.reason, 'no_match')
  assert.equal(det.via, 'powershell')
  assert.equal(calls.length, 1, '主通道确定 → 零降级调用')
})

test('FWV-7: netsh 解析器——英文 verbose 样例（两规则块分界正确 + 逐字段）', () => {
  const { rules, error } = parseNetshRulesOutput(netshSampleEnglish(true))
  assert.equal(error, null)
  assert.equal(rules.length, 2, '两个规则块（分隔线后的字段不得并入上一块）')
  assert.deepEqual(rules[0], {
    name: 'other-rule', displayName: 'other-rule', enabled: true,
    direction: 'inbound', action: 'allow', profileRaw: 'domain', profiles: ['domain'],
    program: 'c:\\other\\app.exe', protocol: 'tcp',
  })
  assert.equal(rules[1].name, 'dsh-edge-collab (node.exe)')
  assert.equal(rules[1].profiles.join(','), 'private,public')
  assert.equal(ruleMatches(rules[1], EXEC), true, '英文样例规则满足覆盖条件')
  assert.equal(ruleMatches(rules[0], EXEC), false)
})

test('FWV-8: netsh 解析器——中文样例（规则名称/已启用/方向/操作/配置文件/程序/协议 双语值映射）', () => {
  const { rules, error } = parseNetshRulesOutput(NETSH_SAMPLE_CHINESE)
  assert.equal(error, null)
  assert.equal(rules.length, 1)
  assert.equal(rules[0].enabled, true, '是 → true')
  assert.equal(rules[0].direction, 'inbound', '入站 → inbound')
  assert.equal(rules[0].action, 'allow', '允许 → allow')
  assert.deepEqual(rules[0].profiles, ['private', 'public'], '专用/公用 → private/public')
  assert.equal(rules[0].program, 'c:\\users\\20664\\apps\\nodejs\\node.exe')
  assert.equal(rules[0].protocol, 'any', '任意 → any')
  assert.equal(ruleMatches(rules[0], EXEC), true, '中文样例规则满足覆盖条件')
  // 负样例：已启用 否 / 操作 阻止 / 程序 Any（任意程序不按路径匹配）
  const disabled = parseNetshRulesOutput(NETSH_SAMPLE_CHINESE.replace('已启用:                              是', '已启用:                              否'))
  assert.equal(ruleMatches(disabled.rules[0], EXEC), false)
  const blocked = parseNetshRulesOutput(NETSH_SAMPLE_CHINESE.replace('操作:                                允许', '操作:                                阻止'))
  assert.equal(blocked.rules[0].action, 'block')
  assert.equal(ruleMatches(blocked.rules[0], EXEC), false)
  const anyProgram = parseNetshRulesOutput(NETSH_SAMPLE_CHINESE.replace('C:\\Users\\20664\\apps\\nodejs\\node.exe', '任何'))
  assert.equal(anyProgram.rules[0].program, '', '任何/Any 程序 → 空（不匹配固定路径）')
  assert.equal(ruleMatches(anyProgram.rules[0], EXEC), false)
})

test('FWV-9: netsh 输出无法识别（未知本地化）→ error（中性，不得据此断言缺失）', () => {
  const bad = parseNetshRulesOutput('hello world, unrecognized localized output')
  assert.equal(bad.error, 'unrecognized_netsh_output')
  assert.equal(bad.rules.length, 0)
  const empty = parseNetshRulesOutput('')
  assert.equal(empty.error, null, '空输出 = 无规则')
  assert.equal(empty.rules.length, 0)
  // 主通道 parse 失败 + netsh 也无法识别 → 中性 parse_failed（含两通道诊断）
  const { runner } = makeRunner({
    detect: { ok: true, code: 0, stdout: 'not-json' },
    detectNetsh: { ok: true, code: 0, stdout: 'mystery localized text' },
  })
  return detectWindowsRule({ runner, execPath: EXEC }).then((det) => {
    assert.equal(det.present, false)
    assert.equal(det.reason, 'parse_failed')
    assert.match(det.detail, /powershell/)
    assert.match(det.detail, /netsh/)
  })
})

test('FWV-10: buildNetshShowArgs——降级通道参数固定（name=all verbose 一次拿全量）', () => {
  assert.deepEqual(buildNetshShowArgs(), ['advfirewall', 'firewall', 'show', 'rule', 'name=all', 'verbose'])
})
