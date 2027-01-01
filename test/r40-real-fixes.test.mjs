// r40（0.2.24）真实场景联测发现的两处修复回归：
//   1. 联系窗运行时上下文：对端结果回报时禁止在本机重复执行任务/调用发送工具尝试回信；
//   2. 聚合会话多线程下，降路 prompt 注入的 nudge 回合 rpcId 与 nudgeRequestId 不一致时，
//      按回合起点时间窗唯一匹配回查 nudge 元数据，修复 ambiguous/thread_unbound 静音。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)
const { A2AEdgeCollabPlugin, recordThread } = await import('../lib/index.js')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
let ORIG_USERPROFILE = null
const HOMES = []
beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makePlugin(events = []) {
  const home = mkdtempSync(join(tmpdir(), 'a2a-r40-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  const plugin = new A2AEdgeCollabPlugin({ inject: () => { } }, { selfName: 'A', edgeServices: false })
  plugin.sessionController = {
    list: async () => ({ items: [] }),
    inspect: async () => ({ events }),
    prompt: async () => ({ accepted: true }),
    create: async () => ({ sessionId: 'session-x' }),
    rename: async (r) => ({ title: r.title }),
  }
  plugin.edgeSessionId = 'session-agg'
  return plugin
}

test('r40 FIX[context]: 联系窗运行时上下文禁止对结果回报在本机重复执行任务/尝试回信', () => {
  const plugin = makePlugin()
  plugin.sessionRoleOfServer = () => 'contact'
  const rc = plugin.buildPresetRuntimeContext({ sessionId: 'session-c' })
  const t = String(rc.text || '')
  assert.ok(t.includes('不要在本机重复执行已交给对端的任务'), '禁止本机重复执行对端任务')
  assert.ok(t.includes('不要调用 a2a_send 或任何发送工具尝试回信'), '禁止尝试调用发送工具回信')
  assert.ok(t.includes('绝不要代为重发'), '原有直达语义保留')
  assert.ok(t.includes('主题：回复：'), '覆盖当前【来自 X】+主题：回复：摘要形态')
  assert.ok(!t.includes('[['), '零控制标记')
})

test('r40 FIX[attr]: 降路 prompt 回合 rpcId 与 nudgeRequestId 不一致时按起点时间窗唯一回查到 nudge 线程', async () => {
  const started = Date.now() - 3000
  const events = [
    { type: 'turn/start', time: started, data: { turn: 1 } },
    { type: 'user/message', data: { id: 'm-host', source: { kind: 'user', rpcId: 'host-rpc-xyz' } } },
    { type: 'turn/end', data: { turn: 1 } },
  ]
  const plugin = makePlugin(events)
  recordThread('t-a', 'session-agg', 'peer', DEV_B, '旧任务 A', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  recordThread('t-b', 'session-agg', 'peer', DEV_B, '新任务 B', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  plugin._turnTaskByRequest = new Map([
    ['nudge-old', { threadId: 't-a', sessionId: 'session-agg', requestId: 'nudge-old', at: started - 120000, kind: 'nudge' }],
    ['nudge-new', { threadId: 't-b', sessionId: 'session-agg', requestId: 'nudge-new', at: started - 1500, kind: 'nudge' }],
  ])
  const info = await plugin.resolveTurnInfo('session-agg', { preferCompleted: true })
  assert.ok(info, 'resolveTurnInfo 命中')
  assert.equal(info.rpcId, 'nudge-new', '起点时间窗唯一 nudge → rpcId 校正为 nudgeRequestId')
  const meta = plugin._lookupTurnTask('session-agg', info.rpcId)
  assert.equal(meta?.threadId, 't-b', '下游按 info.rpcId 命中新任务线程')
  const resolved = plugin._resolveTurnThreadId('session-agg', { rpcId: info.rpcId, nudgeMeta: meta })
  assert.equal(resolved.threadId, 't-b', '归属解析=nudge_meta，不落 ambiguous')
  assert.equal(resolved.via, 'nudge_meta')
})

test('r40 FIX[attr]: 时间窗外旧 nudge 不劫持新回合（无唯一候选→维持 ambiguous 拒绝）', async () => {
  const started = Date.now() - 3000
  const events = [
    { type: 'turn/start', time: started, data: { turn: 1 } },
    { type: 'user/message', data: { id: 'm-host', source: { kind: 'user', rpcId: 'host-rpc-xyz' } } },
    { type: 'turn/end', data: { turn: 1 } },
  ]
  const plugin = makePlugin(events)
  recordThread('t-a', 'session-agg', 'peer', DEV_B, '旧任务 A', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  recordThread('t-b', 'session-agg', 'peer', DEV_B, '旧任务 B', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  plugin._turnTaskByRequest = new Map([
    ['nudge-old-a', { threadId: 't-a', sessionId: 'session-agg', requestId: 'nudge-old-a', at: started - 120000, kind: 'nudge' }],
    ['nudge-old-b', { threadId: 't-b', sessionId: 'session-agg', requestId: 'nudge-old-b', at: started - 60000, kind: 'nudge' }],
  ])
  const info = await plugin.resolveTurnInfo('session-agg', { preferCompleted: true })
  assert.equal(info.rpcId, 'host-rpc-xyz', '窗外旧 nudge 不改写 rpcId')
  const resolved = plugin._resolveTurnThreadId('session-agg', { rpcId: info.rpcId, nudgeMeta: plugin._lookupTurnTask('session-agg', info.rpcId) })
  assert.equal(resolved.threadId, null, '多非终态线程无身份线索→拒绝猜')
})
