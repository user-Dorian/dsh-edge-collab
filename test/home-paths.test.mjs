// 共享数据根路径口径回归（P1-1 / P2-1 / P2-2）：
//   1. resolver：空白/非字符串→未配置、~ 展开（USERPROFILE 可控）、绝对化、
//      去尾斜杠、DSH_HOME→home/.dsh 回落、home 不可用兜底；
//   2. index / edge-services / pairing / approval 四处统一调用；
//   3. edge-services 显式 dataDir 判定口径统一（''/空白/非字符串回落）与缺 io.home；
//   4. 构造期快照：构造后改 DSH_HOME 不影响既有实例（plugin 自检 / pairing / approval）；
//   5. 绝对化/去尾斜杠后 normPathP 归属匹配不误报 shared_default_root_conflict。
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep, resolve as pathResolve } from 'node:path'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const {
  userHome, resolveUserPath, resolveConfiguredPath, resolveDshRoot,
  isDshHomeConfigured, stripTrailingSeparators,
} = await import('../lib/home-paths.mjs')
const { A2AEdgeCollabPlugin } = await import('../lib/index.js')
const { createEdgeServices } = await import('../lib/edge-services.mjs')
const { createPairing } = await import('../lib/pairing.mjs')
const { createApprovalEngine, defaultLedgerFile } = await import('../lib/approval-engine.mjs')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
const DEV_C = 'dev-cccccccccccccccccccccccc'

const DIRS = []
afterEach(() => {
  for (const d of DIRS.splice(0)) { try { rmSync(d, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function tmp(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix))
  DIRS.push(d)
  return d
}

function readEvents(logDir) {
  const file = join(logDir, 'a2a.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => {
    try { return JSON.parse(l) } catch { return null }
  }).filter(Boolean)
}

// ── 1. resolver 规则 ─────────────────────────────────────────────────────────
test('HP-1: resolver——空白/非字符串未配置、~ 展开 USERPROFILE、绝对化、去尾斜杠、回落 ~/.dsh', () => {
  const homeA = tmp('hp-home-a-')
  const homeB = tmp('hp-home-b-')

  // USERPROFILE 可控入口（优先于 HOME）
  assert.equal(userHome({ env: { USERPROFILE: homeA, HOME: homeB } }), homeA, 'USERPROFILE 优先')
  assert.equal(userHome({ env: { HOME: homeB } }), homeB, '无 USERPROFILE 回落 HOME')
  assert.equal(userHome({ env: { USERPROFILE: `  ${homeA}  ` } }), homeA, '输入 trim')

  // 空白 / 非字符串 = 未配置
  for (const bad of ['', '   ', '\t\n', null, undefined, 123, {}, []]) {
    assert.equal(resolveConfiguredPath(bad), null, `resolveConfiguredPath(${JSON.stringify(bad)}) = null`)
  }
  assert.equal(resolveUserPath('   '), null)

  // 去尾斜杠 + 绝对化 + 相对路径按 cwd 解析
  assert.equal(stripTrailingSeparators(`${homeA}${sep}${sep}`), homeA, '去尾分隔符')
  assert.equal(resolveUserPath(`${homeA}${sep}child${sep}${sep}`), join(homeA, 'child'), '去尾斜杠')
  assert.equal(resolveUserPath('rel/sub/'), pathResolve('rel', 'sub'), '相对路径绝对化（cwd 基准）')

  // ~ 展开（/ 与 \ 两种写法；~ 单独）
  const envA = { USERPROFILE: homeA }
  assert.equal(resolveUserPath('~/tilde-dir/', { env: envA }), join(homeA, 'tilde-dir'), '~/ 展开 + 去尾斜杠')
  assert.equal(resolveUserPath('~\\tilde-dir\\', { env: envA }), join(homeA, 'tilde-dir'), '~\\ 展开')
  assert.equal(resolveUserPath('~', { env: envA }), homeA, '~ 单独展开')

  // DSH_HOME 优先；空白/缺失回落 <home>/.dsh
  assert.equal(resolveDshRoot({ env: { USERPROFILE: homeA, DSH_HOME: `${homeB}${sep}` } }), homeB, 'DSH_HOME 优先且去尾斜杠')
  assert.equal(resolveDshRoot({ env: { USERPROFILE: homeA, DSH_HOME: '   ' } }), join(homeA, '.dsh'), '空白 DSH_HOME 回落')
  assert.equal(resolveDshRoot({ env: { USERPROFILE: homeA } }), join(homeA, '.dsh'), '缺失 DSH_HOME 回落')
  assert.equal(resolveDshRoot({ env: { USERPROFILE: homeA, DSH_HOME: '~/dsh-rel/' } }), join(homeA, 'dsh-rel'), 'DSH_HOME 支持 ~')
  assert.equal(resolveDshRoot({ env: { USERPROFILE: homeA, DSH_HOME: 'rel-dsh/' } }), pathResolve('rel-dsh'), 'DSH_HOME 相对绝对化')
  assert.equal(isDshHomeConfigured({ DSH_HOME: '  ' }), false)
  assert.equal(isDshHomeConfigured({ DSH_HOME: 'x' }), true)

  // home 不可用（USERPROFILE/HOME/os.homedir 均空）→ 不抛错，兜底 cwd
  const noHome = { env: {}, home: () => '', homedir: () => '' }
  assert.equal(resolveUserPath('~/x', noHome), pathResolve('x'), 'home 不可用兜底 cwd')
  assert.equal(resolveDshRoot(noHome), pathResolve('.dsh'), 'home 不可用 DSH 根兜底 cwd/.dsh')
})

// ── 2. 四处统一调用（tilde + 尾斜杠）──────────────────────────────────────────
test('HP-2: index/edge-services/pairing/approval 统一采用 resolver（~ 展开 + 去尾斜杠）', () => {
  const userHomeDir = tmp('hp-user2-')
  const root = join(userHomeDir, 'dsh-tilde')
  process.env.USERPROFILE = userHomeDir
  process.env.DSH_HOME = '~/dsh-tilde///'

  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, { edgeServices: false, selfName: 'A', displayName: 'A', logLevel: 'debug' })
  try {
    assert.equal(plugin.workspaceRoot, join(root, 'a2a-workspace'), 'plugin workspaceRoot 绝对化')
    assert.ok(existsSync(join(root, 'a2a-state.json')), 'index state 落归一化根')
    assert.ok(existsSync(join(root, 'a2a-workspace')), 'workspace 落归一化根')
    assert.ok(existsSync(join(root, 'a2a-logs', 'a2a.log')), 'log 落归一化根')
  } finally { plugin.stop() }

  const svc = createEdgeServices({ selfName: 'A' }, { home: () => userHomeDir })
  try {
    svc.pairing.identity()
    assert.ok(existsSync(join(root, 'a2a-device-keys.json')), 'edge-services 缺省根归一化')
  } finally { svc.stop() }

  const pairing = createPairing({}, null, { ensureDeviceId: () => DEV_A })
  pairing.identity()
  assert.ok(existsSync(join(root, 'a2a-device-keys.json')), 'pairing 缺省根归一化')

  const eng = createApprovalEngine({})
  const card = eng.createPairingCard({ requestId: 'hp-2', deviceId: DEV_B, displayName: 'B', fp: 'a'.repeat(32), purpose: 'hp', caps: [] })
  assert.equal(card.ok, true)
  assert.ok(existsSync(join(root, 'a2a-approvals.json')), 'approval 缺省根归一化')

  assert.equal(existsSync(join(userHomeDir, '.dsh')), false, '~/.dsh 未被创建')
})

// ── 3. 相对 DSH_HOME 绝对化 ──────────────────────────────────────────────────
test('HP-3: 相对 DSH_HOME 绝对化（cwd 基准）——四处账本/workspace 不落相对路径', () => {
  const prevCwd = process.cwd()
  const base = tmp('hp-rel-cwd-')
  const userHomeDir = tmp('hp-rel-user-')
  process.chdir(base)
  try {
    process.env.USERPROFILE = userHomeDir
    process.env.DSH_HOME = './rel-dsh/'
    const root = join(base, 'rel-dsh')

    const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, { edgeServices: false, selfName: 'A', logLevel: 'debug' })
    try {
      assert.equal(plugin.workspaceRoot, join(root, 'a2a-workspace'), '相对 DSH_HOME → workspaceRoot 绝对')
      assert.ok(existsSync(join(root, 'a2a-state.json')), 'state 落绝对根')
      assert.ok(existsSync(join(root, 'a2a-workspace')), 'workspace 落绝对根')
      assert.ok(existsSync(join(root, 'a2a-logs', 'a2a.log')), 'log 落绝对根')
    } finally { plugin.stop() }

    const svc = createEdgeServices({ selfName: 'A' }, { home: () => userHomeDir })
    try {
      svc.pairing.identity()
      assert.ok(existsSync(join(root, 'a2a-device-keys.json')), 'edge-services 相对根绝对化')
    } finally { svc.stop() }

    const pairing = createPairing({}, null, { ensureDeviceId: () => DEV_A })
    pairing.identity()
    assert.ok(existsSync(join(root, 'a2a-device-keys.json')), 'pairing 相对根绝对化')

    const eng = createApprovalEngine({})
    const card = eng.createPairingCard({ requestId: 'hp-3', deviceId: DEV_B, displayName: 'B', fp: 'b'.repeat(32), purpose: 'hp', caps: [] })
    assert.equal(card.ok, true)
    assert.ok(existsSync(join(root, 'a2a-approvals.json')), 'approval 相对根绝对化')

    assert.equal(existsSync(join(base, 'a2a-device-keys.json')), false, '不产生 cwd 裸相对文件')
    assert.equal(existsSync(join(userHomeDir, '.dsh')), false, '~/.dsh 未被创建')
  } finally {
    process.chdir(prevCwd)
  }
})

// ── 4. edge-services dataDir 判定口径 ────────────────────────────────────────
test('HP-4: edge-services dataDir 判定统一（\'\'/空白/非字符串回落）+ 缺 io.home + 显式 dataDir 归一化', () => {
  const userHomeDir = tmp('hp-dir-user-')
  process.env.USERPROFILE = userHomeDir

  for (const bad of ['', '   ', 123, {}, [], null, undefined]) {
    const dshHome = tmp('hp-dir-dsh-')
    process.env.DSH_HOME = dshHome
    const svc = createEdgeServices({ selfName: 'A', dataDir: bad }, {})
    try {
      svc.pairing.identity()
      assert.ok(existsSync(join(dshHome, 'a2a-device-keys.json')), `dataDir=${JSON.stringify(bad)} 回落 DSH_HOME`)
      assert.equal(existsSync(join(userHomeDir, '.dsh', 'a2a-device-keys.json')), false, '不落 ~/.dsh')
      assert.equal(existsSync(join(process.cwd(), 'a2a-device-keys.json')), false, '不落相对 cwd')
    } finally { svc.stop() }
  }

  // 缺 io.home（io = {}）：回落 USERPROFILE/.dsh
  const userHome2 = tmp('hp-dir-user2-')
  process.env.USERPROFILE = userHome2
  process.env.DSH_HOME = '   '
  const noIo = createEdgeServices({ selfName: 'A' }, {})
  try {
    noIo.pairing.identity()
    assert.ok(existsSync(join(userHome2, '.dsh', 'a2a-device-keys.json')), '缺 io.home 回落 USERPROFILE/.dsh')
  } finally { noIo.stop() }
  const nullIo = createEdgeServices({ selfName: 'A' }, { home: () => null })
  try {
    nullIo.pairing.identity()
    assert.ok(existsSync(join(userHome2, '.dsh', 'a2a-device-keys.json')), 'io.home 返回 null 仍回落 USERPROFILE/.dsh')
  } finally { nullIo.stop() }

  // 显式 dataDir：~ 展开 + 去尾斜杠，优先于 DSH_HOME
  const userHome3 = tmp('hp-dir-user3-')
  const otherDsh = tmp('hp-dir-other-')
  process.env.USERPROFILE = userHome3
  process.env.DSH_HOME = otherDsh
  const explicitSvc = createEdgeServices({ selfName: 'A', dataDir: '~/edge-explicit///' }, {})
  try {
    explicitSvc.pairing.identity()
    assert.ok(existsSync(join(userHome3, 'edge-explicit', 'a2a-device-keys.json')), '显式 dataDir 展开 ~ + 去尾斜杠')
    assert.equal(existsSync(join(otherDsh, 'a2a-device-keys.json')), false, '显式 dataDir 优先于 DSH_HOME')
  } finally { explicitSvc.stop() }
})

// ── 5. 构造期快照：改 DSH_HOME 不影响既有实例 ─────────────────────────────────
test('HP-5: plugin 自检用构造期快照——构造后改 DSH_HOME 不换 registry/不误报冲突', async () => {
  const userHomeDir = tmp('hp-snap-user-')
  const dshA = tmp('hp-snap-a-')
  const dshB = tmp('hp-snap-b-')
  process.env.USERPROFILE = userHomeDir
  // A：本实例自身 row（带尾斜杠，验证 normPathP 归属匹配）
  mkdirSync(join(dshA, 'storages'), { recursive: true })
  writeFileSync(join(dshA, 'storages', 'workspace.json'), JSON.stringify({
    tables: { workspaces: { 'ws-own': { path: join(dshA, 'a2a-workspace') + '/', title: '对外工作区', sessionIds: [] } } },
  }))
  // B：他实例冲突 row（若自检实时读 env 会误报）
  mkdirSync(join(dshB, 'storages'), { recursive: true })
  writeFileSync(join(dshB, 'storages', 'workspace.json'), JSON.stringify({
    tables: { workspaces: { 'ws-peer': { path: 'D:/other/a2a-workspace', title: '对外工作区', sessionIds: [] } } },
  }))

  process.env.DSH_HOME = `${dshA}${sep}`
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, { edgeServices: false, selfName: 'A', logLevel: 'debug' })
  try {
    assert.equal(plugin.workspaceRoot, join(dshA, 'a2a-workspace'))
    process.env.DSH_HOME = dshB // 构造后改环境
    plugin._logWorkspaceIsolationSelfCheck()
    const ev = readEvents(join(dshA, 'a2a-logs'))
    assert.equal(ev.filter((e) => e.code === 'workspace_isolation_missing').length, 0, '自检不得读新 DSH_HOME 误报冲突')
    const def = ev.find((e) => e.code === 'workspace_isolation_default')
    assert.ok(def, '默认布局 debug 事件')
    assert.equal(def.registry, join(dshA, 'storages', 'workspace.json'), 'registry 使用构造期快照')
    assert.equal(def.workspaceRoot, join(dshA, 'a2a-workspace'), 'workspaceRoot 使用构造期快照')
    assert.equal(def.dshHomeIsolated, true, 'dshHomeIsolated 快照')
  } finally { await plugin.stop() }
})

test('HP-6: pairing 构造期解析默认路径——构造后改 DSH_HOME 仍写原根（keys/pending/trust）', () => {
  const userHomeDir = tmp('hp-pairsnap-user-')
  const dirA = tmp('hp-pairsnap-a-')
  const dirB = tmp('hp-pairsnap-b-')
  const peerDir = tmp('hp-pairsnap-peer-')
  process.env.USERPROFILE = userHomeDir
  process.env.DSH_HOME = `${dirA}${sep}`

  const pairing = createPairing({}, null, { ensureDeviceId: () => DEV_A })
  pairing.identity()
  assert.ok(existsSync(join(dirA, 'a2a-device-keys.json')), 'keys 落构造期根')

  // 变化环境后再做写路径操作
  process.env.DSH_HOME = dirB
  assert.equal(pairing.initiate(DEV_C, 'snapshot').ok, true)
  assert.ok(existsSync(join(dirA, 'a2a-pairing-pending.json')), 'pending 落构造期根')
  assert.equal(existsSync(join(dirB, 'a2a-pairing-pending.json')), false, '不写新 DSH_HOME')

  // 触发信任账本落盘（verify + decide）
  const peer = createPairing({ keysFile: join(peerDir, 'k.json'), pairingFile: join(peerDir, 'p.json') }, null, { ensureDeviceId: () => DEV_B })
  peer.identity()
  assert.equal(peer.initiate(DEV_A, 'snapshot').ok, true)
  const req = peer.listOutgoing()[0].request
  assert.equal(pairing.verifyPairRequest(req).ok, true)
  assert.equal(pairing.decide(req.requestId, true).ok, true)
  assert.ok(existsSync(join(dirA, 'a2a-pairing.json')), '信任账本落构造期根')
  assert.equal(existsSync(join(dirB, 'a2a-pairing.json')), false, '不写新 DSH_HOME')
  assert.equal(existsSync(join(dirB, 'a2a-device-keys.json')), false, '新根无任何产物')
  assert.equal(existsSync(join(userHomeDir, '.dsh')), false, '~/.dsh 未被创建')
})

test('HP-7: approval 构造期解析默认路径 + defaultLedgerFile 归一化——改 DSH_HOME 不影响既有引擎', () => {
  const userHomeDir = tmp('hp-apprsnap-user-')
  const dirA = tmp('hp-apprsnap-a-')
  const dirB = tmp('hp-apprsnap-b-')
  process.env.USERPROFILE = userHomeDir

  process.env.DSH_HOME = '~/hp-ledger///'
  assert.equal(defaultLedgerFile(), join(userHomeDir, 'hp-ledger', 'a2a-approvals.json'), 'defaultLedgerFile 走 resolver（~/ + 去尾斜杠）')

  process.env.DSH_HOME = `${dirA}${sep}`
  const eng = createApprovalEngine({})
  const c1 = eng.createPairingCard({ requestId: 'snap-1', deviceId: DEV_B, displayName: 'B', fp: 'c'.repeat(32), purpose: 'snap', caps: [] })
  assert.equal(c1.ok, true)
  assert.ok(existsSync(join(dirA, 'a2a-approvals.json')), '缺省 ledger 落构造期根')

  process.env.DSH_HOME = dirB
  assert.equal(eng.listApprovals().pending.length, 1, '改 DSH_HOME 后仍读原账本')
  const c2 = eng.createPairingCard({ requestId: 'snap-2', deviceId: DEV_C, displayName: 'C', fp: 'd'.repeat(32), purpose: 'snap2', caps: [] })
  assert.equal(c2.ok, true)
  const stored = JSON.parse(readFileSync(join(dirA, 'a2a-approvals.json'), 'utf8'))
  assert.equal(Object.keys(stored.approvals).length, 2, '后续写入仍落构造期根')
  assert.equal(existsSync(join(dirB, 'a2a-approvals.json')), false, '不写新 DSH_HOME')
  assert.equal(existsSync(join(userHomeDir, 'hp-ledger')), false, 'defaultLedgerFile 调用不产生副作用')
  assert.equal(existsSync(join(userHomeDir, '.dsh')), false, '~/.dsh 未被创建')
})
