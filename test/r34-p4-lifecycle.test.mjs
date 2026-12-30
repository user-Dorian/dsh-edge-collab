// r34-P4 生命周期（spec 003 §4 双侧自主收尾 + per-peer 兜底窗口）：
//   LC1 双侧 agent_done 链源码锁：出站 a2a_done 旗标装配（条件 spread，protoVer
//       零变更）+ 出站即时终态（agent_done_sent）+ 入站终态（agent_done_received）
//       + reasonCode='agent_done' 两处 closeAndAnnotate。
//   LC2 per-peer 兜底窗口三级优先：state.settings.quietCloseMs(≥60s) > cfg >
//       600_000 下限；quietCloseCheck 调用点消费 entry.peerDeviceId（源码锁）。
//   LC3 setQuietCloseMinutes：分钟输入 min 1 钳制；10 分钟=600_000 落
//       state.settings；写后 _peerQuietCloseMs 生效。
//   LC4 遥测源码锁：quiet_close_fallback warn（elapsedMs/quietCloseMs 在场）。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { register } from 'node:module'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const INDEX_SRC = readFileSync(join(HERE, '..', 'lib', 'index.js'), 'utf8')
const CLIENT_SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const { A2AEdgeCollabPlugin } = await import('../lib/index.js')
const { quietCloseCheck } = await import('../lib/lifecycle.mjs')
const { createEdgeServices } = await import('../lib/edge-services.mjs')

let ORIG_USERPROFILE = null
let HOMES = []
beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome(stateExtra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'a2a-r34p4-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: 'dev-aaaaaaaaaaaaaaaaaaaaaaaa', ...stateExtra }))
  return home
}

const d = (file) => join(process.env.USERPROFILE, '.dsh', file)
const stateJson = () => JSON.parse(readFileSync(d('a2a-state.json'), 'utf8'))

function boot(cfgExtra = {}) {
  const cfg = { edgeServices: false, selfName: 'A', quietCloseMs: 90_000, ...cfgExtra }
  return new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
}

test('LC1: 双侧 agent_done 链源码锁——出站旗标装配/出站终态/入站终态/reasonCode=agent_done', () => {
  // 出站装配：a2a_done:true → agentDone 信封字段（条件 spread，缺省零新增键=protoVer 冻结）
  assert.ok(INDEX_SRC.includes("parsed.json?.a2a_done === true ? { agentDone: true"), '出站 a2a_done→agentDone 条件装配')
  assert.ok(INDEX_SRC.includes('agentDoneReason: String(parsed.json.a2a_done_reason).slice(0, 60)'), 'reason 截断 60')
  // 出站即时终态
  assert.ok(INDEX_SRC.includes('if (envelope.agentDone === true && threadId)'), '出站 agentDone 即终态分支')
  assert.ok(INDEX_SRC.includes("'agent declared completion (a2a_done) — thread closed by the agent itself'"), '出站收尾语义注记')
  assert.ok(INDEX_SRC.includes("'agent_done_sent'"), '出站遥测')
  assert.ok(INDEX_SRC.includes("'agent_done_received'"), '入站遥测')
  // 入站判定：任一来信带旗标且线程非终态 → 立即终态
  assert.ok(INDEX_SRC.includes('envs.some(({ env }) => env?.agentDone === true)'), '入站旗标判定')
  assert.ok(INDEX_SRC.includes("closeAndAnnotate(tid, doneEntry, 'done', 'peer agent declared completion (agentDone envelope)', null, 'agent_done')"), '入站 reasonCode=agent_done')
  assert.ok(INDEX_SRC.includes("closeAndAnnotate(threadId, entryNow, 'done', 'agent declared completion (a2a_done) — thread closed by the agent itself', null, 'agent_done')"), '出站 reasonCode=agent_done')
  // 兜底链完好（单侧旧版降级面）：agent_done 关闭失败 → quiet_close 兜底仍在
  assert.ok(INDEX_SRC.includes('quiet_close fallback remains'), '单侧旧版降级=quiet_close 兜底注记')
})

test('LC2: per-peer 兜底窗口三级优先——settings(≥60s) > cfg > 600_000 下限', async () => {
  makeHome({ settings: { quietCloseMs: 300_000 } })
  const p1 = boot({ quietCloseMs: 90_000 })
  assert.equal(p1._peerQuietCloseMs(DEV), 300_000, '①全局设置优先')
  try { await p1.stop() } catch { /* noop */ }

  // 设置低于下限（30s）→ 视为无效 → 落 cfg
  makeHome({ settings: { quietCloseMs: 30_000 } })
  const p2 = boot({ quietCloseMs: 90_000 })
  assert.equal(p2._peerQuietCloseMs(DEV), 90_000, '②设置无效回退 cfg')
  try { await p2.stop() } catch { /* noop */ }

  // cfg 亦缺 → 600_000 地板
  makeHome({})
  const p3 = boot({})
  delete p3.cfg?.quietCloseMs
  assert.equal(p3._peerQuietCloseMs(DEV), 600_000, '③cfg 缺省=600_000 地板（r34 新默认）')
  try { await p3.stop() } catch { /* noop */ }

  // 消费点源码锁：quietCloseCheck 带 entry.peerDeviceId（per-peer 生效面）
  assert.ok(INDEX_SRC.includes('quietCloseMs: this._peerQuietCloseMs(entry.peerDeviceId)'), 'quietCloseCheck 消费 per-peer 窗口（源码锁）')
})

test('LC3: setQuietCloseMinutes——min 1 钳制；10 分钟=600_000 落 settings；写后生效', async () => {
  makeHome({})
  const plugin = boot({})
  const bad = plugin.setQuietCloseMinutes(0.5)
  assert.deepEqual(bad, { ok: false, reason: 'min-1-minute' }, '低于 1 分钟拒绝')
  const bad2 = plugin.setQuietCloseMinutes('abc')
  assert.equal(bad2.ok, false, '非数拒绝')
  const ok = plugin.setQuietCloseMinutes(10)
  assert.deepEqual(ok, { ok: true, quietCloseMs: 600_000 }, '10 分钟=600_000')
  const st = stateJson()
  assert.equal(st.settings.quietCloseMs, 600_000, 'settings 落盘')
  assert.ok(st.settings.quietCloseUpdatedAt, 'updatedAt 在场')
  assert.equal(plugin._peerQuietCloseMs(DEV), 600_000, '写后 per-peer 读回一致')
  // 1 分钟边界（min 1 = 60_000 ≥ 下限闸）
  plugin.setQuietCloseMinutes(1)
  assert.equal(plugin._peerQuietCloseMs(DEV), 60_000, '1 分钟=60_000 恰好过下限闸')
  try { await plugin.stop() } catch { /* noop */ }
})

test('LC4: quiet_close_fallback 遥测源码锁——warn 级 + elapsedMs/quietCloseMs 字段在场', () => {
  assert.ok(INDEX_SRC.includes("'quiet_close_fallback'"), '事件码在场')
  const m = INDEX_SRC.match(/this\.log\.event\('warn', 'quiet_close_fallback', \{([\s\S]{0,400}?)\}\)/)
  assert.ok(m, 'warn 级 quiet_close_fallback 块')
  const block = m[1]
  assert.ok(block.includes('elapsedMs'), 'elapsedMs 字段')
  assert.ok(block.includes('quietCloseMs'), 'quietCloseMs 字段')
  assert.ok(block.includes('peer') || block.includes('threadId'), '归属字段在场')
})

const DEV = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'

test('LC5: quietCloseCheck 与 r34 窗口语义相容——超窗即收口、pendingApproval 抑制不回归', () => {
  // 既有 lifecycle 纯函数在 per-peer 窗口下的行为核对（r34 不改判定，只换窗口值）
  const base = Date.now()
  const e = { state: 'open', lastActivityAt: new Date(base - 600_000).toISOString(), outstanding: null }
  assert.equal(quietCloseCheck(e, base - 1, { quietCloseMs: 600_000 }).close, false, '600s 窗口内不收口')
  assert.equal(quietCloseCheck(e, base + 1, { quietCloseMs: 600_000 }).close, true, '600s 超窗收口')
  assert.equal(quietCloseCheck(e, base + 1, { quietCloseMs: 600_000, pendingApproval: true }).close, false, 'pending 卡抑制收口不回归')
  assert.equal(quietCloseCheck(e, base + 1, { quietCloseMs: 600_000 }).reasonCode, 'quiet_close', 'reasonCode=quiet_close（遥测源）')
})

test('LC6: 资源中心「协作设置」——分钟输入→setQuietCloseMinutes，min1 显因，默认 600s 说明', () => {
  assert.ok(CLIENT_SRC.includes('function collabSettingsView'), '设置视图在锤（§5C-6）')
  assert.ok(CLIENT_SRC.includes("{ name: '协作设置', make: () => collabSettingsView(SB.call) }"), '资源中心菜单项')
  assert.ok(CLIENT_SRC.includes("data-a2a-qc-minutes") && CLIENT_SRC.includes("data-a2a-qc-save"), '分钟输入+保存钩子')
  assert.ok(CLIENT_SRC.includes("call('setQuietCloseMinutes', v)"), '保存→RPC（分钟值直传）')
  assert.ok(CLIENT_SRC.includes("'最小 1 分钟'"), 'min-1-minute 显因文案')
  assert.ok(CLIENT_SRC.includes('默认 10 分钟（600 秒）'), '默认 600s 说明在场')
  assert.ok(CLIENT_SRC.includes('input.min = \'1\''), '输入框 min=1 前置闸')
  assert.ok(CLIENT_SRC.includes('对每个联系人独立计时'), 'per-peer 计时说明')
})

test('LC7: 线协议 agentDone 透传（metadata 扩展；protoVer 零变更）——bench 实证 mapper 白名单曾剥旗标', () => {
  const home = mkdtempSync(join(tmpdir(), 'a2a-lc7-'))
  HOMES.push(home)
  const ioStub = {
    home: () => home, selfDeviceId: () => 'dev-a', displayName: () => 'A',
    seedContact: () => {}, readEnvelope: null, envelopeDirs: () => [],
    writeInboundEnvelope: () => {}, onInboundActivity: () => {}, listOutbox: () => [],
    onDelivered: () => {}, lastActivityOf: () => null, deliveredMarks: () => ({}),
    createPairingCard: () => ({}),
  }
  const edge = createEdgeServices({ selfName: 'A', pluginVer: '0', dataDir: join(home, 'edge-lc7'), p3: {} }, ioStub)
  const env = { id: 'm-x', threadId: 't-1', from: 'B', fromDeviceId: 'dev-b', to: 'A', toDeviceId: 'dev-a', subject: '完成', body: '完成。', role: 'agent', agentDone: true, agentDoneReason: 'x'.repeat(80), ts: new Date().toISOString() }
  const wire = edge.a2aMessageFromEnvelope(env)
  const meta = wire.metadata?.a2a ?? {}
  assert.equal(meta.agentDone, true, '出站 metadata.a2a.agentDone 在场')
  assert.equal(meta.agentDoneReason, 'x'.repeat(60), 'reason 截断 60')
  // 缺省零新增键（protoVer 冻结面）
  const plain = edge.a2aMessageFromEnvelope({ ...env, agentDone: undefined, agentDoneReason: undefined })
  assert.ok(!('agentDone' in (plain.metadata?.a2a ?? {})), '缺省零新增键')
  // 入站反向映射落回信封字段（源码锁）
  const EDGE_SRC = readFileSync(join(HERE, '..', 'lib', 'edge-services.mjs'), 'utf8')
  assert.ok(EDGE_SRC.includes('meta.agentDone === true ? { agentDone: true'), '入站反向映射在场')
})

