// D1（Rev.2.6 符合性审计；Rev.2.5l 本地化改版）：自动回信车道回归——
//   dispatchFromBlock（审批通过后的执行段）解析 ```a2a 块后把信封落到本地：
//   本侧 SENT 履历一份 + outbox 待转发一份（P3 数据面投递前不伪造送达），
//   信封身份字段 = fromDeviceId/toDeviceId。联系人解析走联系人簿（选型 7），
//   未知名/歧义/未知目标一律 no-send。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, recordThread } = await import('../lib/index.js')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'

let ORIG_USERPROFILE = null
let HOMES = []

beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'a2a-d1-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh', 'a2a-data', 'inbox'), { recursive: true })
  // 实体账本：本侧设备身份钉存（§2.6 #2，跨重启稳定——ensureState 尊重既有值）
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  // 联系人簿：B 已入簿（选型 7）
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({
    schemaVer: 1,
    contacts: { [DEV_B]: { deviceId: DEV_B, displayName: 'B', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } },
  }))
  return home
}

function readJsonDir(dir) {
  const out = {}
  let names = []
  try { names = readdirSync(dir) } catch { return out }
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    try { out[n] = JSON.parse(readFileSync(join(dir, n), 'utf8')) } catch { /* skip */ }
  }
  return out
}

function sentBox() { return join(process.env.USERPROFILE, '.dsh', 'a2a-data', 'sent') }
function outbox() { return join(process.env.USERPROFILE, '.dsh', 'a2a-data', 'outbox') }

test('D1: dispatchFromBlock（审批通过后的自动回信车道）→ SENT 履历 + outbox 待转发，身份字段=设备身份', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', peer: { name: 'B' } }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  try {
    plugin.edgeSessionId = 'session-x'
    // Rev.2.10②：threadId 只按 dispatch 源会话反查（_lastIncoming 回退已废止）——
    // 线程回信由 watchTurnDispatch(targetSession) 携线程会话 id 到达，账本绑定
    // 反查沿用原线程；置顶会话（sessionId=null/置顶）发起=新线程。
    recordThread('t-1', 'session-thread', 'peer', null, '基准')
    const turn = '好的，结果如下。\n```a2a\n{"a2a_target":"B","a2a_body":"基准结果：137×42=5754，反转 kcehc-etag-a2a ✓"}\n```'
    await plugin.dispatchFromBlock(turn, 'session-thread')
    const sent = readJsonDir(sentBox())
    const queued = readJsonDir(outbox())
    assert.equal(Object.keys(sent).length, 1, '本侧 SENT 履历恰一封（车道断链时为 0 + ReferenceError 被吞）')
    assert.equal(Object.keys(queued).length, 1, 'outbox 待转发队列同信封一份（P3 数据面投递）')
    const env = Object.values(sent)[0]
    assert.equal(env.toDeviceId, DEV_B, '投递目标 = 联系人簿中的 B 设备身份')
    assert.equal(env.fromDeviceId, DEV_A, '发起方 = 本侧设备身份（a2a-state.json 钉存）')
    assert.match(env.body, /5754/, '信封正文完整')
    assert.equal(env.threadId, 't-1', '回信沿用原线程（会话反查绑定）')
    assert.equal(Object.values(queued)[0].id, env.id, '队列副本与履历同一信封 id')
  } finally {
    await plugin.stop()
  }
})

test('D1: a2a_target=null / 未知目标 → no-send（本地不落任何信封）', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', peer: { name: 'B' } }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  try {
    plugin.edgeSessionId = 'session-x'
    plugin._lastIncoming = { threadId: 't-1' }
    await plugin.dispatchFromBlock('```a2a\n{"a2a_target":null,"a2a_body":"should not deliver"}\n```') // 不得抛、不得投
    await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"陌生人","a2a_body":"should not deliver"}\n```')
    assert.equal(Object.keys(readJsonDir(sentBox())).length, 0, 'no-send：SENT 履历为空')
    assert.equal(Object.keys(readJsonDir(outbox())).length, 0, 'no-send：outbox 为空')
  } finally {
    await plugin.stop()
  }
})

test('D1/R2.10: dispatchTurnOnce 透传 sessionId——watchTurnDispatch 补拍不得丢线程归属（回归钉）', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', peer: { name: 'B' } }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  try {
    plugin.edgeSessionId = 'session-x'
    recordThread('t-1', 'session-thread', 'peer', null, '基准')
    const turn = '```a2a\n{"a2a_target":"B","a2a_body":"补拍回信：结果确认。"}\n```'
    await plugin.dispatchTurnOnce(turn, 'session-thread')
    const sent = Object.values(readJsonDir(sentBox()))
    assert.equal(sent.length, 1)
    assert.equal(sent[0].threadId, 't-1', '补拍路径 sessionId 必须透传（2026-12-29 实测回归：漏传 → 回信 fork 新线程+origin 记错）')
  } finally {
    await plugin.stop()
  }
})
