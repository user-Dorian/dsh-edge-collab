// echo 消费回归（NEXT 2.0.32-next 串话 bug）：用户直发原话经 agent.inject 回注后
// 宿主自起回合 claim 该消息 → 闸必须零模型回合消费（enter+空 messages），不得
// 走 _isPluginMsg 放行进模型（否则模型看到用户原话后自问自答发出第二封「回复」）。
// 普通 _pluginMsgIds 消息（followup/report/guard）仍放行 next()。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)
installHomeIsolation()

const { A2AEdgeCollabPlugin } = await import('../lib/index.js')

const WIN_SESSION = 'session-echo-consume-0001'
const WIN_PEER = 'dev-001359c8e6b1477a9eb6efc5'

function makeBusCtx() {
  const listeners = new Map()
  const on = (name, handler) => {
    const arr = listeners.get(name) ?? []
    arr.push(handler)
    listeners.set(name, arr)
    return () => { listeners.set(name, (listeners.get(name) ?? []).filter((h) => h !== handler)) }
  }
  const ctx = {
    on,
    root: { on },
    inject: () => {},
    async waterfall(carrier, name, payload, ...rest) {
      const arr = [...(listeners.get(name) ?? [])]
      let i = -1
      const next = async () => {
        i += 1
        if (i < arr.length) return await arr[i](payload, next)
        const fallback = rest[0]
        return typeof fallback === 'function' ? await fallback() : undefined
      }
      return await next()
    },
  }
  return { ctx, listeners }
}

function seedContacts(home) {
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({
    schemaVer: 2,
    contacts: { [WIN_PEER]: { deviceId: WIN_PEER, displayName: '对外智能体-B', collabSessionId: WIN_SESSION, createdAt: 'x', updatedAt: 'x' } },
  }))
}

function makePlugin(home) {
  const base = makeBusCtx()
  const plugin = new A2AEdgeCollabPlugin(base.ctx, {
    edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', logLevel: 'debug',
  })
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: 'ws', path: join(home, 'ws') }], archivedSessionIds: [] }
  plugin.edgeSessionId = 'session-rail'
  plugin.sessionController = { list: async () => ({ items: [] }), prompt: async () => ({ accepted: true }), inspect: async () => ({ events: [] }) }
  plugin.edge = { pairing: { getTrust: () => 'authorized' } }
  return { base, plugin }
}

const outboxFiles = (home) => {
  const dir = join(home, '.dsh', 'a2a-data', 'outbox')
  return existsSync(dir) ? readdirSync(dir) : []
}

function logLines(home, code) {
  const dir = join(home, '.dsh', 'a2a-logs')
  let txt = ''
  if (existsSync(dir)) for (const f of readdirSync(dir)) if (f.endsWith('.log')) txt += readFileSync(join(dir, f), 'utf8')
  return txt.split('\n').filter((l) => l.includes(`"code":"${code}"`)).map((l) => JSON.parse(l))
}

test('ECHO-CONSUMED: echo 消息 id 在 echo 名册 → enter+空 messages 且不打 pass_injected、零出站', async () => {
  const home = process.env.USERPROFILE
  seedContacts(home)
  const { base, plugin } = makePlugin(home)
  plugin.startContactWindowGate()
  const before = outboxFiles(home).length
  plugin._rememberEchoMsgId('echo-1')
  assert.equal(plugin._isEchoMsg({ id: 'echo-1' }), true, 'echo id 在 echo 名册')
  assert.equal(plugin._pluginMsgIds.has('echo-1'), false, 'echo id 未登记 _pluginMsgIds（名册分离）')
  const payload = {
    messages: [{ role: 'user', id: 'echo-1', content: [{ type: 'text', text: '联测-Q' }], source: { kind: 'user' } }],
    turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: WIN_SESSION } },
  }
  const decision = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', payload, async () => ({ kind: 'enter', messages: ['MODEL'] }))
  assert.deepEqual(decision, { kind: 'enter', messages: [] }, 'echo 被 claim → 零模型回合消费（非 next 放行）')
  assert.equal(outboxFiles(home).length, before, '零出站信封')
  const consumed = logLines(home, 'contact_gate_echo_consumed').filter((o) => o.sessionId === WIN_SESSION)
  assert.equal(consumed.length, 1, 'contact_gate_echo_consumed 恰一条')
  assert.equal(consumed[0].status, 'consumed', 'status=consumed')
  assert.equal(consumed[0].modelTurn, false, 'modelTurn=false')
  assert.equal(logLines(home, 'contact_gate_pass_injected').filter((o) => o.sessionId === WIN_SESSION).length, 0, '排他：不打 pass_injected')
  plugin.stop?.()
})

test('PLUGIN-MSG-PASS: 普通 _pluginMsgIds 消息仍放行 next()（进入模型，不打 echo_consumed）', async () => {
  const home = process.env.USERPROFILE
  seedContacts(home)
  const { base, plugin } = makePlugin(home)
  plugin.startContactWindowGate()
  const before = outboxFiles(home).length
  plugin._rememberPluginMsgId('wake-1')
  const payload = {
    messages: [{ role: 'user', id: 'wake-1', content: [{ type: 'text', text: '上面是 对外智能体-B 发来的消息，请处理后决定是否回信。' }], source: { kind: 'user' } }],
    turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: WIN_SESSION } },
  }
  const decision = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', payload, async () => ({ kind: 'enter', messages: ['MODEL'] }))
  assert.deepEqual(decision, { kind: 'enter', messages: ['MODEL'] }, '普通插件消息 → next() 放行进模型')
  assert.equal(outboxFiles(home).length, before, '零出站信封')
  assert.equal(logLines(home, 'contact_gate_pass_injected').filter((o) => o.sessionId === WIN_SESSION).length, 1, 'pass_injected 恰一条')
  assert.equal(logLines(home, 'contact_gate_echo_consumed').filter((o) => o.sessionId === WIN_SESSION).length, 0, '排他：不打 echo_consumed')
  plugin.stop?.()
})

test('ECHO-HOST-TURN: 直发→inject 回注→宿主 claim 同条 echo → 只出一封直达信、不回注模型', async () => {
  const home = process.env.USERPROFILE
  seedContacts(home)
  const { base, plugin } = makePlugin(home)
  const injected = []
  plugin.sessionController = { ...plugin.sessionController, resolveAgent: async () => ({ inject: (m) => injected.push(m), followup: () => {}, steer: () => {} }) }
  plugin.startContactWindowGate()
  const before = outboxFiles(home).length
  const userPayload = {
    messages: [{ role: 'user', content: [{ type: 'text', text: '联测-Q-155658' }] }],
    turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: WIN_SESSION } },
  }
  const d1 = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', userPayload, async () => ({ kind: 'enter', messages: [] }))
  assert.deepEqual(d1, { kind: 'enter', messages: [] }, '直发回合：零模型回合')
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(outboxFiles(home).length, before + 1, '直达信封恰一封')
  assert.equal(injected.length, 1, 'echo 消息经 agent.inject 恰一次')
  assert.equal(String(injected[0]?.source?.kind ?? ''), 'user', 'echo source.kind=user')
  assert.equal(plugin._pluginMsgIds.has(injected[0]?.id), false, 'echo id 不在 _pluginMsgIds')
  assert.equal(plugin._echoMsgIds.has(injected[0]?.id), true, 'echo id 在 _echoMsgIds')
  // NEXT 宿主自起回合 claim 该 echo 消息
  const claimPayload = {
    messages: [injected[0]],
    turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: WIN_SESSION } },
  }
  const d2 = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', claimPayload, async () => ({ kind: 'enter', messages: ['MODEL'] }))
  assert.deepEqual(d2, { kind: 'enter', messages: [] }, '宿主 claim echo → 零模型回合消费（不自问自答）')
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(outboxFiles(home).length, before + 1, '仍只一封信封（零自动「回复」出站）')
  assert.equal(logLines(home, 'contact_gate_echo_consumed').filter((o) => o.sessionId === WIN_SESSION).length, 1, 'echo_consumed 恰一条')
  plugin.stop?.()
})
