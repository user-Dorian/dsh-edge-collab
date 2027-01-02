// turn→thread 归属查询（2026-01-01 真机 aggregate nudge wake 实锤）：同一线程的
// nudge/报告元数据（或 30 分钟窗内多次同线程 nudge）各自成条，旧「>1 条即 null」
// 让 inbound wake 回合解析不到 threadId → 多开线程 ambiguous → a2a_send
// thread_unbound 静音。收窄：同 threadId 归并取最新；不同 threadId 才判歧义。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)
installHomeIsolation()

const { A2AEdgeCollabPlugin } = await import('../lib/index.js')

test('INBOUND-LOCAL-OWNER: sender profile never selects local identity; replies require the bound peer', () => {
  const plugin = makePlugin(process.env.USERPROFILE)
  writeFileSync(plugin._paths.threadsFile, JSON.stringify({ schemaVer: 2, threads: { 't-work': { profileId: 'work', peerDeviceId: 'peer-a' } } }))
  assert.equal(plugin._inboundLocalProfile({ id: 'new', profileId: 'foreign-work', fromDeviceId: 'peer-a' }).profileId, 'edge-primary')
  assert.equal(plugin._inboundLocalProfile({ threadId: 't-work', profileId: 'their-primary', fromDeviceId: 'peer-a' }).profileId, 'work')
  assert.equal(plugin._inboundLocalProfile({ threadId: 't-work', fromDeviceId: 'peer-b' }).allow, false)
  assert.equal(plugin._inboundLocalProfile({ threadId: 't-work', targetProfileId: 'edge-primary', fromDeviceId: 'peer-a' }).allow, false)
  plugin.stop?.()
})

test('CLAIMED-TURN: actual claimed wake messages bind an agent; mixed threads and new user turns clear it', async () => {
  const plugin = makePlugin(process.env.USERPROFILE)
  plugin.sessionRoleOfServer = () => 'unknown'
  const agent = { session: { id: 's-agg' } }
  plugin._turnTaskByRequest.set('r-a', { sessionId: 's-agg', threadId: 't-a', requestId: 'r-a', wakeMsgId: 'w-a' })
  plugin._turnTaskByRequest.set('r-b', { sessionId: 's-agg', threadId: 't-b', requestId: 'r-b', wakeMsgId: 'w-b' })
  const gate = (messages, turn = 1, step = 1) => plugin.contactWindowTurnGate({ agent, messages, turn, step }, () => 'next')
  await gate([{ id: 'w-a', source: { kind: 'agent-message', rpcId: 'r-a' } }])
  assert.equal(plugin._claimedCollabTurns.get(agent)?.requestId, 'r-a')
  await gate([], 1, 2)
  assert.equal(plugin._claimedCollabTurns.get(agent)?.requestId, 'r-a')
  await gate([{ id: 'w-a' }, { id: 'w-b' }], 2)
  assert.equal(plugin._claimedCollabTurns.get(agent), undefined)
  await gate([{ id: 'w-b' }], 3)
  assert.equal(plugin._claimedCollabTurns.get(agent)?.requestId, 'r-b')
  await gate([{ id: 'human' }], 4)
  assert.equal(plugin._claimedCollabTurns.get(agent), undefined)
  plugin.stop?.()
})

function makePlugin(home) {
  const base = { on: () => () => {}, inject: () => {} }
  return new A2AEdgeCollabPlugin(base, { edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', logLevel: 'debug' })
}

test('LOOKUP-SAME-THREAD: 同会话同 threadId 多条元数据（nudge+report/多次 nudge）→ 单候选成立取最新', () => {
  const home = process.env.USERPROFILE
  const plugin = makePlugin(home)
  const now = Date.now()
  plugin._turnTaskByRequest.set('r1', { threadId: 't-same', sessionId: 's-agg', requestId: 'r1', at: now - 5000, kind: 'nudge' })
  plugin._turnTaskByRequest.set('r2', { threadId: 't-same', sessionId: 's-agg', requestId: 'r2', at: now - 1000, kind: 'report' })
  const hit = plugin._lookupTurnTask('s-agg', null)
  assert.ok(hit, '同线程多条目不再误判并发')
  assert.equal(hit.requestId, 'r2', '取最新一条')
  assert.equal(hit.threadId, 't-same', 'threadId 同源')
  plugin.stop?.()
})

test('LOOKUP-DIFF-THREAD: 同会话不同 threadId 并发（>1 条）→ 仍返回 null 不猜（防串线）', () => {
  const home = process.env.USERPROFILE
  const plugin = makePlugin(home)
  const now = Date.now()
  plugin._turnTaskByRequest.set('r1', { threadId: 't-a', sessionId: 's-agg', requestId: 'r1', at: now - 5000, kind: 'nudge' })
  plugin._turnTaskByRequest.set('r2', { threadId: 't-b', sessionId: 's-agg', requestId: 'r2', at: now - 1000, kind: 'nudge' })
  assert.equal(plugin._lookupTurnTask('s-agg', null), null, '不同线程并发 → null（不猜）')
  // rpcId 精确命中主通路不受影响
  assert.equal(plugin._lookupTurnTask('s-agg', 'r1')?.threadId, 't-a', 'rpcId 精确命中')
  assert.equal(plugin._lookupTurnTask('s-agg', 'r2')?.threadId, 't-b', 'rpcId 精确命中二')
  plugin.stop?.()
})

test('LOOKUP-SESSION-SCOPE: 他会话元数据不参与本会话归并', () => {
  const home = process.env.USERPROFILE
  const plugin = makePlugin(home)
  const now = Date.now()
  plugin._turnTaskByRequest.set('r1', { threadId: 't-1', sessionId: 's-other', requestId: 'r1', at: now, kind: 'nudge' })
  plugin._turnTaskByRequest.set('r2', { threadId: 't-2', sessionId: 's-mine', requestId: 'r2', at: now, kind: 'nudge' })
  assert.equal(plugin._lookupTurnTask('s-mine', null)?.threadId, 't-2', '只看本会话候选')
  plugin.stop?.()
})

test('WAKE-MSG-ID: 多线程 meta 并发时按 wakeMsgId 精确命中本回合来源（resolveTurnInfo）', async () => {
  const home = process.env.USERPROFILE
  const plugin = makePlugin(home)
  const now = Date.now()
  plugin._turnTaskByRequest.set('r-a', { threadId: 't-a', sessionId: 's-agg', requestId: 'r-a', at: now - 3000, kind: 'nudge', wakeMsgId: 'wake-a' })
  plugin._turnTaskByRequest.set('r-b', { threadId: 't-b', sessionId: 's-agg', requestId: 'r-b', at: now - 1000, kind: 'nudge', wakeMsgId: 'wake-b' })
  assert.equal(plugin._lookupTurnTask('s-agg', null), null, '前置：多线程并发单候选不成立')
  plugin.sessionController = {
    inspect: async () => ({ events: [
      { type: 'turn/start', data: { turn: 7 }, time: now },
      { type: 'user/message', data: { id: 'wake-a', role: 'user', content: [{ type: 'text', text: '【来自 X】' }], source: { kind: 'agent-message' } } },
    ] }),
  }
  const info = await plugin.resolveTurnInfo('s-agg')
  assert.equal(info?.rpcId, 'r-a', 'wakeMsgId 命中 r-a（不是最新 r-b、不靠 insertion 顺序）')
  const infoB = await (async () => {
    plugin.sessionController.inspect = async () => ({ events: [
      { type: 'turn/start', data: { turn: 8 }, time: now + 1 },
      { type: 'user/message', data: { id: 'wake-b', role: 'user', content: [{ type: 'text', text: '【来自 Y】' }], source: { kind: 'agent-message' } } },
    ] })
    return plugin.resolveTurnInfo('s-agg')
  })()
  assert.equal(infoB?.rpcId, 'r-b', 'wakeMsgId 命中 r-b')
  plugin.stop?.()
})

test('WAKE-RPC-ID: 宿主回传 agent-message.source.rpcId 时，多线程聚合会话精确命中本次 nudge', async () => {
  const home = process.env.USERPROFILE
  const plugin = makePlugin(home)
  const now = Date.now()
  plugin._turnTaskByRequest.set('nudge-a', { threadId: 't-a', sessionId: 's-agg', requestId: 'nudge-a', at: now - 3000, kind: 'nudge' })
  plugin._turnTaskByRequest.set('nudge-b', { threadId: 't-b', sessionId: 's-agg', requestId: 'nudge-b', at: now - 1000, kind: 'nudge' })
  plugin.sessionController = {
    inspect: async () => ({ events: [
      { type: 'turn/start', data: { turn: 9 }, time: now },
      { type: 'user/message', data: { id: 'wake-a', source: { kind: 'agent-message', rpcId: 'nudge-a' } } },
    ] }),
  }
  const info = await plugin.resolveTurnInfo('s-agg')
  assert.equal(info?.rpcId, 'nudge-a', '宿主 source.rpcId 命中精确 nudge，不依赖消息 ID 或时间窗')
  assert.equal(plugin._resolveTurnThreadId('s-agg', { rpcId: info.rpcId, nudgeMeta: plugin._lookupTurnTask('s-agg', info.rpcId) }).threadId, 't-a')
  plugin.stop?.()
})

