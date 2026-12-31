// echo 消费回归（NEXT 2.0.32-next 串话 bug，2026-01-01 02:53 真机实锤续修）：
// ① 用户直发原话不再 inject 进 inbox，改直接 session.append('user/message',
//    msg, {surfaceOp:'append'}) 入账（窗内原生用户气泡），本回合 reject（宿主
//    blocked 终止，零模型请求零出站）。
// ② 残留 echo（旧版 inject 或宿主再 claim）在任何 step（含 step>=2）都必须被
//    reject 零模型回合消费——不得走 _isPluginMsg 放行进模型（自问自答）。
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

test('ECHO-CONSUMED: echo 消息 id 在 echo 名册 → 任意 step（含 step=2）reject 且不打 pass_injected、零出站', async () => {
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
  assert.deepEqual(decision, { kind: 'reject' }, 'echo 被 claim → 零模型回合消费（reject，非 next 放行）')
  assert.equal(outboxFiles(home).length, before, '零出站信封')
  // NEXT 真机形态：echo 在同一回合 step=2 才被 claim（后置 pre-step 监听已补上下文）
  const payload2 = { ...payload, step: 2, messages: [{ ...payload.messages[0], id: 'echo-2' }] }
  plugin._rememberEchoMsgId('echo-2')
  const decision2 = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', payload2, async () => ({ kind: 'enter', messages: ['MODEL', 'CTX'] }))
  assert.deepEqual(decision2, { kind: 'reject' }, 'step=2 claim echo → 仍零模型回合消费（reject，早于 step/role 早退）')
  const consumed = logLines(home, 'contact_gate_echo_consumed').filter((o) => o.sessionId === WIN_SESSION)
  assert.equal(consumed.length, 2, 'contact_gate_echo_consumed 每条一次')
  assert.equal(consumed[0].status, 'consumed', 'status=consumed')
  assert.equal(consumed[0].modelTurn, false, 'modelTurn=false')
  assert.equal(consumed[1].step, 2, 'step=2 命中带 step 数据位')
  assert.equal(outboxFiles(home).length, before, 'step=2 仍零出站信封')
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

test('ECHO-HOST-TURN: 直发→reject + session.append(surface append) 入账原话、不 inject 不唤醒、只出一封直达信', async () => {
  const home = process.env.USERPROFILE
  seedContacts(home)
  const { base, plugin } = makePlugin(home)
  const appended = []
  const injected = []
  plugin.sessionController = {
    ...plugin.sessionController,
    resolveAgent: async () => ({
      session: { append: (type, data, opts) => appended.push({ type, data, opts }) },
      inject: (m) => injected.push(m), followup: () => {}, steer: () => {},
    }),
  }
  plugin.startContactWindowGate()
  const before = outboxFiles(home).length
  const userPayload = {
    messages: [{ role: 'user', content: [{ type: 'text', text: '联测-Q-155658' }] }],
    turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: WIN_SESSION } },
  }
  const d1 = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', userPayload, async () => ({ kind: 'enter', messages: [] }))
  assert.deepEqual(d1, { kind: 'reject' }, '直发回合：reject（宿主 blocked 终止，零模型回合）')
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(outboxFiles(home).length, before + 1, '直达信封恰一封')
  assert.equal(injected.length, 0, '不再经 agent.inject 进 inbox（无残留可被宿主再 claim）')
  assert.equal(plugin._echoMsgIds.size, 0, 'echo 名册空（无 inject 即无 echo 登记）')
  assert.equal(appended.length, 1, 'session.append 恰一次')
  assert.equal(appended[0]?.type, 'user/message', 'append 类型 user/message')
  assert.deepEqual(appended[0]?.opts, { surfaceOp: 'append' }, 'surfaceOp=append（入账 + 窗内用户气泡）')
  assert.equal(String(appended[0]?.data?.source?.kind ?? ''), 'user', 'echo source.kind=user')
  const echoText = (appended[0]?.data?.content ?? []).map((b) => b?.text ?? '').join('\n')
  assert.ok(echoText.includes('联测-Q-155658'), '原话逐字入账')
  const echoed = logLines(home, 'contact_gate_user_echo').filter((o) => o.sessionId === WIN_SESSION)
  assert.equal(echoed.length, 1, 'contact_gate_user_echo 恰一条')
  assert.equal(echoed[0].via, 'session.append', 'via=session.append')
  // 残留防御：即便同一条（id 入 echo 名册）被宿主再 claim（step=2），reject 零出站
  plugin._rememberEchoMsgId(appended[0].data.id)
  const d2 = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', {
    messages: [appended[0].data], turn: 1, step: 2, signal: new AbortController().signal, agent: { session: { id: WIN_SESSION } },
  }, async () => ({ kind: 'enter', messages: ['MODEL', 'CTX'] }))
  assert.deepEqual(d2, { kind: 'reject' }, '残留 echo 被 claim → reject 零模型回合消费')
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(outboxFiles(home).length, before + 1, '仍只一封信封（零自动「回复」出站）')
  assert.equal(logLines(home, 'contact_gate_echo_consumed').filter((o) => o.sessionId === WIN_SESSION).length, 1, 'echo_consumed 恰一条')
  plugin.stop?.()
})

test('PROMPT-ECHO-RESIDUE: durable inbox 残留 rpcId=a2a-echo-* 消息（source 谎报 user）→ 任何 step reject 消费、不误当直发重发', async () => {
  const home = process.env.USERPROFILE
  seedContacts(home)
  const { base, plugin } = makePlugin(home)
  plugin.startContactWindowGate()
  const before = outboxFiles(home).length
  const payload = {
    messages: [{ role: 'user', id: 'stale-echo-9', content: [{ type: 'text', text: '联测-Q2-190445' }], source: { kind: 'user', rpcId: 'a2a-echo-mybxo0zo' } }],
    turn: 85, step: 1, signal: new AbortController().signal, agent: { session: { id: WIN_SESSION } },
  }
  assert.equal(plugin._isEchoMsg(payload.messages[0]), false, '前置：不在 echo 名册（prompt 降路产物）')
  const d = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', payload, async () => ({ kind: 'enter', messages: ['MODEL'] }))
  assert.deepEqual(d, { kind: 'reject' }, 'prompt 回声残留 → reject 零模型回合、零直发')
  assert.equal(outboxFiles(home).length, before, '零出站（不重发旧原话）')
  assert.equal(logLines(home, 'contact_gate_echo_consumed').filter((o) => o.sessionId === WIN_SESSION).length, 1, 'echo_consumed 恰一条')
  plugin.stop?.()
})

test('ECHO-NO-PROMPT-FALLBACK: append 面不可用 → 不调 sessionController.prompt、不打令牌（不产生 durable inbox 回声残留）', async () => {
  const home = process.env.USERPROFILE
  seedContacts(home)
  const { base, plugin } = makePlugin(home)
  let promptCalls = 0
  plugin.sessionController = { list: async () => ({ items: [] }), prompt: async () => { promptCalls += 1; return { accepted: true } }, inspect: async () => ({ events: [] }) }
  plugin.startContactWindowGate()
  const before = outboxFiles(home).length
  const payload = {
    messages: [{ role: 'user', content: [{ type: 'text', text: '联测-NP-1' }] }],
    turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: WIN_SESSION } },
  }
  const d = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', payload, async () => ({ kind: 'enter', messages: [] }))
  assert.deepEqual(d, { kind: 'reject' }, '直发回合 reject')
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(outboxFiles(home).length, before + 1, '直达信封恰一封（信照发）')
  assert.equal(promptCalls, 0, '零 prompt 降路调用')
  assert.equal(plugin._consumePluginPrompt(WIN_SESSION), false, '零令牌残留')
  const warns = logLines(home, 'contact_gate_user_echo').filter((o) => o.sessionId === WIN_SESSION && o.status === 'append_unavailable')
  assert.equal(warns.length, 1, 'append_unavailable 如实留痕')
  plugin.stop?.()
})
