// R11 裸装 P0 回归（2026-12-30）：默认无 cfg.dataDir 时 edge services 必须跟随
// $DSH_HOME（= resolvePaths baseDir），不得回落到 ~/.dsh——否则两实例共享设备
// 密钥/deviceId，B 验签判 self-request loop（pair_verify_failed）配对全断。
//   ① 默认无 dataDir + DSH_HOME：state/keys 落 $DSH_HOME，不落 ~/.dsh；
//   ② 两实例不同 DSH_HOME：密钥/deviceId 不同（各自独立）；
//   ③ 显式 cfg.dataDir 优先于 DSH_HOME；
//   ④ 模块直接调用（createEdgeServices / createPairing）的缺省根也认 DSH_HOME。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const { A2AEdgeCollabPlugin } = await import('../lib/index.js')
const { createEdgeServices } = await import('../lib/edge-services.mjs')
const { createPairing } = await import('../lib/pairing.mjs')
const { createApprovalEngine } = await import('../lib/approval-engine.mjs')

const DIRS = []
afterEach(() => {
  for (const d of DIRS.splice(0)) { try { rmSync(d, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function tmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  DIRS.push(dir)
  return dir
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

// 默认 edgeServices:true 的插件会异步 start（TCP + 组播）。测试显式等待
// start 落定再 stop，避免悬空端口/定时器副作用（start 幂等，重复 await 同一 Promise）。
async function bootPlugin(cfg) {
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  if (plugin.edge) {
    try { await plugin.edge.start() } catch { /* fail-open 路径也会 stop 清理 */ }
  }
  return plugin
}

test('R11-1: 默认无 dataDir + DSH_HOME → 设备身份/密钥落 $DSH_HOME，不落 ~/.dsh', async () => {
  const userHome = tmp('a2a-r11-user-')
  const dshHome = tmp('a2a-r11-dsh-a-')
  process.env.USERPROFILE = userHome
  process.env.DSH_HOME = dshHome
  const plugin = await bootPlugin({ selfName: 'A', displayName: '对外智能体-A' })
  try {
    assert.equal(plugin._paths.baseDir, dshHome, 'baseDir = $DSH_HOME')
    const ident = plugin.edge.pairing.identity()
    const stateFile = join(dshHome, 'a2a-state.json')
    const keysFile = join(dshHome, 'a2a-device-keys.json')
    assert.ok(existsSync(stateFile), 'a2a-state.json 落 $DSH_HOME')
    assert.ok(existsSync(keysFile), 'a2a-device-keys.json 落 $DSH_HOME')
    assert.equal(readJson(stateFile).selfDeviceId, ident.deviceId, 'pairing 设备身份与 $DSH_HOME 账本一致')
    // 行为断言：workspace/log/approvals 等其它写入点同样落 $DSH_HOME
    assert.equal(plugin.workspaceRoot, join(dshHome, 'a2a-workspace'), 'workspaceRoot 落 $DSH_HOME')
    assert.ok(existsSync(join(dshHome, 'a2a-workspace')), '对外工作区目录落 $DSH_HOME')
    assert.ok(existsSync(join(dshHome, 'a2a-logs', 'a2a.log')), '日志落 $DSH_HOME/a2a-logs')
    const card = plugin.approvals.createPairingCard({ requestId: 'pair-r11-1', deviceId: 'dev-bbbbbbbbbbbbbbbbbbbbbbbb', displayName: 'B', fp: 'a'.repeat(32), purpose: 'r11', caps: [] })
    assert.equal(card.ok, true)
    assert.ok(existsSync(join(dshHome, 'a2a-approvals.json')), '审批账本落 $DSH_HOME')
    const leakedState = join(userHome, '.dsh', 'a2a-state.json')
    const leakedKeys = join(userHome, '.dsh', 'a2a-device-keys.json')
    assert.equal(existsSync(leakedState), false, '~/.dsh 不得生成 a2a-state.json')
    assert.equal(existsSync(leakedKeys), false, '~/.dsh 不得生成 a2a-device-keys.json')
    assert.equal(existsSync(join(userHome, '.dsh', 'a2a-data')), false, '~/.dsh 不得生成 a2a-data')
    assert.equal(existsSync(join(userHome, '.dsh')), false, '~/.dsh 整个目录不得被创建（全写入点零泄漏）')
  } finally { await plugin.stop() }
})

test('R11-2: 两实例不同 DSH_HOME → 密钥/deviceId 不同（各自独立）', async () => {
  const userHome = tmp('a2a-r11-user2-')
  const dshA = tmp('a2a-r11-dsh-a2-')
  const dshB = tmp('a2a-r11-dsh-b2-')
  process.env.USERPROFILE = userHome

  async function boot(dir, selfName) {
    process.env.DSH_HOME = dir
    const plugin = await bootPlugin({ selfName, displayName: `对外智能体-${selfName}` })
    try {
      const ident = plugin.edge.pairing.identity()
      return {
        baseDir: plugin._paths.baseDir,
        workspaceRoot: plugin.workspaceRoot,
        deviceId: ident.deviceId,
        fp: ident.fp,
        keysFile: join(dir, 'a2a-device-keys.json'),
      }
    } finally { await plugin.stop() }
  }

  const a = await boot(dshA, 'A')
  const b = await boot(dshB, 'B')
  assert.equal(a.baseDir, dshA)
  assert.equal(b.baseDir, dshB)
  assert.equal(a.workspaceRoot, join(dshA, 'a2a-workspace'))
  assert.equal(b.workspaceRoot, join(dshB, 'a2a-workspace'))
  assert.ok(existsSync(a.keysFile) && existsSync(b.keysFile), '各 DSH_HOME 保留自己的密钥文件')
  assert.notEqual(a.deviceId, b.deviceId, '两实例 deviceId 不同')
  assert.notEqual(a.fp, b.fp, '两实例密钥指纹不同')
  assert.equal(readJson(a.keysFile).deviceId, a.deviceId)
  assert.equal(readJson(b.keysFile).deviceId, b.deviceId)
  assert.equal(existsSync(join(userHome, '.dsh', 'a2a-state.json')), false, '~/.dsh 未被打扰')
  assert.equal(existsSync(join(userHome, '.dsh', 'a2a-device-keys.json')), false, '~/.dsh 未被打扰')
  assert.equal(existsSync(join(userHome, '.dsh')), false, '~/.dsh 整目录未被打扰')
})

test('R11-3: 显式 cfg.dataDir 仍优先于 DSH_HOME', async () => {
  const userHome = tmp('a2a-r11-user3-')
  const dshHome = tmp('a2a-r11-dsh3-')
  const explicit = tmp('a2a-r11-explicit3-')
  process.env.USERPROFILE = userHome
  process.env.DSH_HOME = dshHome
  const plugin = await bootPlugin({ selfName: 'A', displayName: '对外智能体-A', dataDir: explicit })
  try {
    assert.equal(plugin._paths.baseDir, join(explicit, ''), 'baseDir = cfg.dataDir')
    const ident = plugin.edge.pairing.identity()
    assert.ok(existsSync(join(explicit, 'a2a-state.json')), 'state 落 cfg.dataDir')
    assert.ok(existsSync(join(explicit, 'a2a-device-keys.json')), 'keys 落 cfg.dataDir')
    assert.equal(readJson(join(explicit, 'a2a-state.json')).selfDeviceId, ident.deviceId)
    assert.equal(plugin.workspaceRoot, join(explicit, 'a2a-workspace'), 'workspaceRoot 落 cfg.dataDir')
    assert.ok(existsSync(join(explicit, 'a2a-workspace')), '对外工作区落 cfg.dataDir')
    assert.ok(existsSync(join(explicit, 'a2a-logs', 'a2a.log')), '日志落 cfg.dataDir')
    assert.equal(existsSync(join(dshHome, 'a2a-state.json')), false, '$DSH_HOME 未生成 state')
    assert.equal(existsSync(join(dshHome, 'a2a-device-keys.json')), false, '$DSH_HOME 未生成 keys')
    assert.equal(existsSync(join(dshHome, 'a2a-workspace')), false, '$DSH_HOME 未生成 workspace')
    assert.equal(existsSync(join(dshHome, 'a2a-logs')), false, '$DSH_HOME 未生成日志')
    assert.equal(existsSync(join(userHome, '.dsh')), false, '~/.dsh 整目录未被创建')
  } finally { await plugin.stop() }
})

test('R11-4: createEdgeServices/createPairing/defaultLedgerFile 缺省根跟随 DSH_HOME（keys/pairing/approvals）', () => {
  const userHome = tmp('a2a-r11-user4-')
  const dshHome = tmp('a2a-r11-dsh4-')
  process.env.USERPROFILE = userHome
  process.env.DSH_HOME = dshHome
  // 构造一个已签名的对端 pair_request（用于驱动 a2a-pairing.json 落盘）
  const peerDir = tmp('a2a-r11-peer4-')
  const peer = createPairing({ keysFile: join(peerDir, 'k.json'), pairingFile: join(peerDir, 'p.json') }, null, { ensureDeviceId: () => 'dev-bbbbbbbbbbbbbbbbbbbbbbbb' })
  peer.identity()
  assert.equal(peer.initiate('dev-cccccccccccccccccccccccc', 'r11 pairing ledger').ok, true)
  const req = peer.listOutgoing()[0].request
  // createEdgeServices 不传 dataDir：pairing 缺省根应随 DSH_HOME
  const svc = createEdgeServices({ selfName: 'A', pluginVer: '0.1.0' }, { home: () => userHome })
  try {
    const ident = svc.pairing.identity()
    assert.ok(ident.deviceId.length >= 8)
    assert.ok(existsSync(join(dshHome, 'a2a-device-keys.json')), 'createEdgeServices 缺省根 = $DSH_HOME')
    assert.equal(existsSync(join(userHome, '.dsh', 'a2a-device-keys.json')), false, '不落 ~/.dsh')
    assert.equal(svc.pairing.verifyPairRequest(req).ok, true, '真实 pair_request 验签通过')
    assert.equal(svc.pairing.decide(req.requestId, true).ok, true, '批准落信任账本')
    assert.ok(existsSync(join(dshHome, 'a2a-pairing.json')), 'createEdgeServices 信任账本落 $DSH_HOME')
    assert.equal(existsSync(join(userHome, '.dsh', 'a2a-pairing.json')), false, '信任账本不落 ~/.dsh')
    // 审批引擎缺省 ledgerFile 同口径（$DSH_HOME）
    const eng = createApprovalEngine({})
    const card = eng.createPairingCard({ requestId: 'pair-r11-4', deviceId: 'dev-bbbbbbbbbbbbbbbbbbbbbbbb', displayName: 'B', fp: 'a'.repeat(32), purpose: 'r11', caps: [] })
    assert.equal(card.ok, true)
    assert.ok(existsSync(join(dshHome, 'a2a-approvals.json')), '审批账本缺省根 = $DSH_HOME')
    assert.equal(existsSync(join(userHome, '.dsh', 'a2a-approvals.json')), false, '审批账本不落 ~/.dsh')
    assert.equal(existsSync(join(userHome, '.dsh')), false, '~/.dsh 整目录未被创建')
  } finally { svc.stop() }
  // createPairing 不传 keysFile：缺省根同样随 DSH_HOME
  const dshHome2 = tmp('a2a-r11-dsh4b-')
  process.env.DSH_HOME = dshHome2
  const pairing = createPairing({}, null, {})
  const ident2 = pairing.identity()
  assert.ok(ident2.deviceId.length >= 8)
  assert.ok(existsSync(join(dshHome2, 'a2a-device-keys.json')), 'createPairing 缺省根 = $DSH_HOME')
  assert.equal(existsSync(join(userHome, '.dsh', 'a2a-device-keys.json')), false, '不落 ~/.dsh')
  assert.equal(pairing.verifyPairRequest(req).ok, true, '默认 createPairing 验签通过')
  assert.equal(pairing.decide(req.requestId, true).ok, true)
  assert.ok(existsSync(join(dshHome2, 'a2a-pairing.json')), 'createPairing 信任账本落 $DSH_HOME')
  assert.equal(existsSync(join(userHome, '.dsh')), false, '~/.dsh 整目录未被创建')
})

test('R11-5: 空 DSH_HOME（未设置/空白）仍回落 ~/.dsh', () => {
  const userHome = tmp('a2a-r11-user5-')
  process.env.USERPROFILE = userHome
  process.env.DSH_HOME = '   '
  mkdirSync(join(userHome, '.dsh'), { recursive: true })
  const svc = createEdgeServices({ selfName: 'A' }, { home: () => userHome })
  try {
    svc.pairing.identity()
    assert.ok(existsSync(join(userHome, '.dsh', 'a2a-device-keys.json')), '空白 DSH_HOME 回落 ~/.dsh')
  } finally { svc.stop() }
})
