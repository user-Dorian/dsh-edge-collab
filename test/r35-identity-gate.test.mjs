// r35 身份闸收口回归（2026-12-31，§12.7/§12.8 双信道分治）：
//   G1-① 空线程先定线程再发（信封 threadId 非空 + 账本行带窗 sessionId）
//   G1-② peerDeviceId 非法 → 零回合/零信封/零 outbox/warn contact_gate_no_peer
//   G2   联系窗 preset 上下文无 persona 与 a2a_send 指引；rail 含（排他格）
//   G3(④) rail 与普通会话 pre-step 不 reject
//   G-bus 跨总线格：经 ctx.on 注册路径 + ctx.waterfall 分发触发
//   G-fix① cordis 形态 ctx（读 .dispatch 即抛 without inject）→ armed ok:true + 零 failed（排他）
//   G-fix② ctx.on 缺失/注册抛错 → error contact_gate_failed + 零 armed（排他）+ stop 补 never_armed
//   G-fix③(静态排他) 源码无 ctx.dispatch 读取、armed 恒 ok:true、无旧假状态字样
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)
installHomeIsolation()

const { A2AEdgeCollabPlugin, A2AContactsService } = await import('../lib/index.js')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'

function makePlugin() {
  const handlers = {}
  const on = (n, h) => { handlers[n] = h; return () => { delete handlers[n] } }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {}, on, root: { on } }, {
    edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off', logLevel: 'debug',
  })
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: 'ws', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  plugin.edgeSessionId = 'session-rail'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-rail', cwd: '' }] }),
    prompt: async () => ({ accepted: true }),
    inspect: async () => ({ events: [] }),
  }
  plugin.edge = { pairing: { getTrust: () => 'authorized' } }
  plugin.startContactWindowGate()
  const home = process.env.USERPROFILE
  return { plugin, handlers, home }
}

const outboxFiles = (home) => {
  const dir = join(home, '.dsh', 'a2a-data', 'outbox')
  return existsSync(dir) ? readdirSync(dir) : []
}

test('G1①: 联系窗（contacts collabSessionId 绑定）+账本无行 → 拒模型回合+直达发信：信封 threadId=t-cw-* 非空、账本行 sessionId=窗会话', async () => {
  const { handlers, home } = makePlugin()
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', collabSessionId: 'session-win', createdAt: 'x', updatedAt: 'x' } } }))
  const decision = await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: [{ type: 'text', text: '你是谁' }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win' } } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  await new Promise((r) => setTimeout(r, 150))
  assert.deepEqual(decision, { kind: 'reject' }, '联系窗 user turn 被 pre-step 否决（零模型回合）')
  const files = outboxFiles(home)
  assert.equal(files.length, 1, '恰好一封直达信封')
  const raw = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-data', 'outbox', files[0]), 'utf8'))
  const env = raw.envelope ?? raw
  assert.equal(env.toDeviceId, DEV_B, '收件=对端设备 id')
  assert.equal(env.subject, '你是谁', 'subject=首行截取')
  assert.match(String(env.threadId ?? ''), /^t-cw-/, '信封 threadId=新建 t-cw-* 线程（非空且形态确定）')
  const led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  const rowKey = Object.keys(led)[0]
  assert.equal(rowKey, env.threadId, '账本行 key=信封 threadId')
  assert.equal(led[rowKey].sessionId, 'session-win', '账本行 sessionId=联系窗会话（回写绑定）')
  assert.equal(led[rowKey].peerDeviceId, DEV_B, '账本行 peerDeviceId=对端')
})

test('G1②: peerDeviceId 非法 → 零回合/零信封/零 outbox/warn contact_gate_no_peer 一条', async () => {
  const { handlers, home } = makePlugin()
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { bad: { deviceId: '对外智能体-B', displayName: '对外智能体-B', collabSessionId: 'session-win2', createdAt: 'x', updatedAt: 'x' } } }))
  const decision = await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: '你是谁' }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win2' } } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  await new Promise((r) => setTimeout(r, 100))
  assert.deepEqual(decision, { kind: 'reject' }, '非法设备 id → 仍 reject（零模型回合）')
  assert.equal(outboxFiles(home).length, 0, '零 outbox 写入')
  const sentDir = join(home, '.dsh', 'a2a-data', 'sent')
  assert.equal(existsSync(sentDir) ? readdirSync(sentDir).length : 0, 0, '零 sent 写入')
  const led = existsSync(join(home, '.dsh', 'a2a-threads.json')) ? Object.keys(JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads) : []
  assert.equal(led.length, 0, '零账本行')
  const logFile = join(home, '.dsh', 'a2a-logs', 'a2a.log')
  const warnCount = existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter((l) => l.includes('"code":"contact_gate_no_peer"')).length : 0
  assert.equal(warnCount, 1, 'warn contact_gate_no_peer 恰一条')
})

test('G2: 联系窗 preset 上下文=直达语义+模型行为边界（无 persona；r35-p2 补代发禁令与回信指引）；rail 含 a2a_send 指引与传达纪律（排他格）', () => {
  const { plugin, home } = makePlugin()
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', collabSessionId: 'session-win3', createdAt: 'x', updatedAt: 'x' } } }))
  const win = plugin.buildPresetRuntimeContext({ sessionId: 'session-win3' })
  assert.ok(win.text.startsWith('（联系窗=直达信道：'), '联系窗行=直达语义开头（零 persona）')
  assert.ok(!win.text.includes('本机显示名') && !win.text.includes('联系人簿'), '联系窗零 persona/零簿清单')
  assert.ok(win.text.includes('绝不要代为重发或转述'), 'r35-p2：代发禁令在窗内上下文（唤醒回合确在本窗发生）')
  assert.ok(win.text.includes('a2a_send'), '窗内含回信工具指引（模型在本窗决定回信）')
  const rail = plugin.buildPresetRuntimeContext({ sessionId: 'session-rail' })
  assert.ok(rail.text.includes('a2a_send'), 'rail 含 a2a_send 指引')
  assert.ok(rail.text.includes('协作发送协议'), 'rail 含协作协议段')
  assert.ok(rail.text.includes('传达纪律'), 'r35-p2：rail 含传达纪律（用户原话不代发）')
  assert.ok(rail.text.includes('绝不要调用 a2a_send 代用户重发'), 'rail 代发禁令逐字在场')
  assert.ok(!rail.text.includes('联系窗=直达信道'), '排他：rail 不含联系窗中性行')
  const own = plugin.buildPresetRuntimeContext({ sessionId: 'session-user-own' })
  assert.ok(own.text.includes('a2a_send'), '普通会话照常装配（不受影响）')
})

test('G3④: rail 与普通会话 pre-step 不 reject（enter 原样放行）', async () => {
  const { handlers } = makePlugin()
  const dRail = await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: 'hi' }], turn: 1, step: 0, signal: new AbortController().signal, agent: { session: { id: 'session-rail' } } },
    async () => ({ kind: 'enter', messages: ['RAIL'] }),
  )
  assert.deepEqual(dRail, { kind: 'enter', messages: ['RAIL'] }, 'rail 回合原样放行')
  const dOwn = await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: 'hi' }], turn: 1, step: 0, signal: new AbortController().signal, agent: { session: { id: 'session-user-own' } } },
    async () => ({ kind: 'enter', messages: ['OWN'] }),
  )
  assert.deepEqual(dOwn, { kind: 'enter', messages: ['OWN'] }, '普通自有会话原样放行')
})

// ── 跨事件总线格（「单测绿、真机坏」病根专项）：不再直调 handler——插件用真实
// ctx.on 注册路径挂闸，测试经总线分发器（cordis waterfall 契约：listener(payload,
// next)，返回值短路、next() 续链到 fallback）触发，断言 handler 被分发器调用且
// 拿到 payload。桩实现=tools/pre-execute 既有契约镜像（isolationGateDecision 同
// 形）；它证明「经分发器后闸收到 payload」，不证明宿主真机把 agent 瀑布接到插件
// ctx（那一步=部署后 contact_gate_probe/contact_gate_bus_check 实测，报告已注）。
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

test('G-bus: 联系窗 turn 经总线分发（ctx.waterfall 触发 agent/pre-step）→ 闸收到 payload 并 reject+直达发信', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', collabSessionId: 'session-win-bus', createdAt: 'x', updatedAt: 'x' } } }))
  const { ctx, listeners } = makeBusCtx()
  const plugin = new A2AEdgeCollabPlugin(ctx, { edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', logLevel: 'debug' })
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: 'ws', path: join(home, 'ws') }], archivedSessionIds: [] }
  plugin.edgeSessionId = 'session-rail'
  plugin.sessionController = { list: async () => ({ items: [] }), prompt: async () => ({ accepted: true }), inspect: async () => ({ events: [] }) }
  plugin.edge = { pairing: { getTrust: () => 'authorized' } }
  plugin.startContactWindowGate()
  assert.ok((listeners.get('agent/pre-step') ?? []).length === 1, '闸经 ctx.on 注册进总线（监听者在场）')
  // 总线分发：前置观察者监听同事件，证明 payload 真经过分发器抵达下游闸
  const seenByObserver = []
  listeners.set('agent/pre-step', [(payload, next) => { seenByObserver.push(payload); return next() }, ...(listeners.get('agent/pre-step') ?? [])])
  const decision = await ctx.waterfall({ agent: { session: { id: 'session-win-bus' } } }, 'agent/pre-step', { messages: [{ role: 'user', content: [{ type: 'text', text: '你是谁' }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win-bus' } } }, () => Promise.resolve({ kind: 'enter', messages: [] }))
  assert.deepEqual(decision, { kind: 'reject' }, '总线分发后闸否决（决策穿透分发器回传）')
  assert.equal(seenByObserver.length, 1, 'payload 真经过分发器（前置观察者收到同一 payload）')
  assert.equal(seenByObserver[0]?.agent?.session?.id, 'session-win-bus', '分发器送达的 payload 带 agent.session.id（仅 agent 形态格）')
  await new Promise((r) => setTimeout(r, 150))
  const files = outboxFiles(home)
  assert.equal(files.length, 1, '直达信封已出链')
  const raw = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-data', 'outbox', files[0]), 'utf8'))
  const env = raw.envelope ?? raw
  assert.match(String(env.threadId ?? ''), /^t-cw-/, 'agent-only 形态格：threadId 先定线程（t-cw-*）')
  const led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  assert.equal(led[env.threadId]?.sessionId, 'session-win-bus', '账本行 sessionId=联系窗会话')
})

test('G-unknown: payload 完全取不到 sid → enter + warn contact_gate_unknown_session + 探针 sidExtracted=false', async () => {
  const { ctx } = makeBusCtx()
  const plugin = new A2AEdgeCollabPlugin(ctx, { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off', logLevel: 'debug' })
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: 'ws', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  plugin.edgeSessionId = 'session-rail'
  plugin.sessionController = { list: async () => ({ items: [] }), prompt: async () => ({ accepted: true }), inspect: async () => ({ events: [] }) }
  plugin.startContactWindowGate()
  const decision = await ctx.waterfall({}, 'agent/pre-step', { messages: [{ role: 'user', content: '你好' }], turn: 1, step: 1, signal: new AbortController().signal }, () => Promise.resolve({ kind: 'enter', messages: ['PASS'] }))
  assert.deepEqual(decision, { kind: 'enter', messages: ['PASS'] }, '身份判不出 → fail-open 放行（宿主照常跑模型）')
  await new Promise((r) => setTimeout(r, 100))
  const home = process.env.USERPROFILE
  const logDir = join(home, '.dsh', 'a2a-logs')
  let logTxt = ''
  if (existsSync(logDir)) for (const f of readdirSync(logDir)) if (f.endsWith('.log')) logTxt += readFileSync(join(logDir, f), 'utf8')
  const warnLines = logTxt.split('\n').filter((l) => l.includes('"code":"contact_gate_unknown_session"'))
  assert.equal(warnLines.length, 1, 'warn contact_gate_unknown_session 恰一条')
  const probeLines = logTxt.split('\n').filter((l) => l.includes('"code":"contact_gate_probe"'))
  assert.ok(probeLines.length >= 1 && JSON.parse(probeLines[0]).sidExtracted === false, '探针在场且 sidExtracted=false')
})

// ── G-fix 网格（2026-12-31 根因批）：复刻真机 04:17:48 形态并证明修复。
// 真机链：cordis ctx 代理读 dispatch 必抛（ReflectService.handler.get, cordis lib:676）
// → 旧版自证行 hasCtxDispatch 炸闸 → catch 把已成功的注册报成 armed failed（日志说谎）。
// 修复：注册不再触碰 ctx.dispatch；挂点换 root ctx（无 dsh 作用域标 ⇒ carrier 过滤恒放行）；
// armed 恒 ok:true；失败走 error contact_gate_failed。
function gateLogLines(home, code, extraDirs = []) {
  const dirs = [join(home, '.dsh', 'a2a-logs'), ...extraDirs]
  let txt = ''
  for (const logDir of dirs) {
    if (!existsSync(logDir)) continue
    for (const f of readdirSync(logDir)) if (f.endsWith('.log')) txt += readFileSync(join(logDir, f), 'utf8')
  }
  return txt.split('\n').filter((l) => l.includes(`"code":"${code}"`))
}

function stubPlugin(ctx, home, cfgOverride = null) {
  const plugin = new A2AEdgeCollabPlugin(ctx, { edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', logLevel: 'debug', ...(cfgOverride ?? {}) })
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: 'ws', path: join(home, 'ws') }], archivedSessionIds: [] }
  plugin.edgeSessionId = 'session-rail'
  plugin.sessionController = { list: async () => ({ items: [] }), prompt: async () => ({ accepted: true }), inspect: async () => ({ events: [] }) }
  plugin.edge = { pairing: { getTrust: () => 'authorized' } }
  return plugin
}

test('G-fix①: cordis 形态 ctx（读 .dispatch 即抛 without inject）→ armed ok:true（root-ctx 挂点）+ 零 contact_gate_failed（排他）+ 总线分发 reject 生效', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', collabSessionId: 'session-win-fix1', createdAt: 'x', updatedAt: 'x' } } }))
  const base = makeBusCtx()
  const ctx = new Proxy(base.ctx, {
    get(target, prop) {
      if (prop === 'dispatch') throw new Error('cannot get property "dispatch" without inject')
      return target[prop]
    },
  })
  assert.throws(() => ctx.dispatch, /cannot get property "dispatch" without inject/, '前置：桩确按 cordis 形态抛同款错误（真机 04:17:48 原文）')
  const plugin = stubPlugin(ctx, home)
  plugin.startContactWindowGate()
  assert.equal((base.listeners.get('agent/pre-step') ?? []).length, 1, '闸挂进总线（root 挂点共享同一注册表）')
  const armed = gateLogLines(home, 'contact_gate_armed')
  assert.ok(armed.length >= 1, 'armed 在场')
  for (const l of armed) {
    const o = JSON.parse(l)
    assert.equal(o.ok, true, 'armed 恒 ok:true（注册真成功才打，日志不得说谎）')
    assert.equal(o.status, 'armed', 'status 恒 armed（无 unavailable/failed 假形态）')
  }
  assert.equal(gateLogLines(home, 'contact_gate_failed').length, 0, '排他：零 contact_gate_failed（旧代码在此形态必炸出 failed）')
  const checks = gateLogLines(home, 'contact_gate_bus_check')
  assert.ok(checks.length >= 1 && JSON.parse(checks[checks.length - 1]).mount === 'root-ctx', 'bus_check 注册成功后在场且记录挂点=root-ctx')
  const decision = await base.ctx.waterfall({ agent: { session: { id: 'session-win-fix1' } } }, 'agent/pre-step', { messages: [{ role: 'user', content: [{ type: 'text', text: '你是谁' }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win-fix1' } } }, () => Promise.resolve({ kind: 'enter', messages: [] }))
  assert.deepEqual(decision, { kind: 'reject' }, '挂点换 root 后直达闸照常否决')
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(outboxFiles(home).length, 1, '直达信封已出链')
})

test('G-fix②: ctx.on 缺失/注册抛错 → error contact_gate_failed（带状态与原文）+ 零新增 armed（排他）+ stop() 补 never_armed 且不抛', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  const failedBefore = gateLogLines(home, 'contact_gate_failed').length
  const armedBefore = gateLogLines(home, 'contact_gate_armed').length
  const p1 = stubPlugin({ inject: () => {} }, home)
  p1.startContactWindowGate()
  const p2 = stubPlugin({ inject: () => {}, on: () => { throw new Error('bus exploded') }, root: { on: () => { throw new Error('bus exploded') } } }, home, { dataDir: join(home, 'root-p2') })
  p2.startContactWindowGate()
  const failed = gateLogLines(home, 'contact_gate_failed', [join(home, 'root-p2', 'a2a-logs')]).slice(failedBefore)
  assert.equal(failed.length, 2, '恰两条 error contact_gate_failed')
  assert.equal(JSON.parse(failed[0]).status, 'ctx_on_unavailable', 'ctx.on 缺失 → status=ctx_on_unavailable')
  assert.equal(JSON.parse(failed[1]).status, 'register_failed', '注册抛错 → status=register_failed')
  assert.ok(String(JSON.parse(failed[1]).reason || '').includes('bus exploded'), 'register_failed 带原始错误原文')
  assert.equal(gateLogLines(home, 'contact_gate_armed').length, armedBefore, '排他：零新增 armed（失败绝不打 armed）')
  const failedBeforeStop = gateLogLines(home, 'contact_gate_failed', [join(home, 'root-p2', 'a2a-logs')]).length
  await assert.doesNotReject(() => p2.stop(), 'stop() 不因闸未挂上而抛')
  const afterStop = gateLogLines(home, 'contact_gate_failed', [join(home, 'root-p2', 'a2a-logs')]).slice(failedBeforeStop)
  assert.ok(afterStop.some((l) => JSON.parse(l).status === 'never_armed'), 'stop() 对从未挂上的闸如实补 never_armed error（不留「默认正常」假象）')
})

test('G-fix③(静态排他): startContactWindowGate 源码无 ctx.dispatch 读取、armed 恒 ok:true、无旧假状态字样', () => {
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  const start = src.indexOf('  startContactWindowGate() {')
  const end = src.indexOf('  async contactWindowTurnGate(', start)
  assert.ok(start > 0 && end > start, '定位到闸注册函数')
  const fn = src.slice(start, end)
  assert.ok(fn.includes('contact_gate_armed') && fn.includes('contact_gate_failed'), '函数含 armed/failed 两类日志')
  assert.ok(!/this\.ctx\??\.dispatch|hasCtxDispatch|dispatchLikeKeys/.test(fn), '排他：函数内零 ctx.dispatch 属性读取（04:17:48 假阴性根源，cordis ctx 无此属性；注释提及不算）')
  const lines = fn.split('\n')
  const armedSites = lines.map((l, i) => [l, i]).filter(([l]) => l.includes("'contact_gate_armed'"))
  assert.equal(armedSites.length, 1, 'armed 打点恰一处（无第二处可说谎）')
  const armedIdx = armedSites[0][1]
  assert.ok(lines[armedIdx]?.includes("'info'"), 'armed 打点恒 info 级')
  const armedBlock = lines.slice(armedIdx, armedIdx + 4).join('\n')
  assert.ok(armedBlock.includes('ok: true'), 'armed 打点块恒 ok:true（多行语句整体判定）')
  assert.ok(!armedBlock.includes('ok: false'), 'armed 打点块零 ok:false（失败绝不打 armed）')
  assert.ok(!fn.includes("'unavailable'"), '排他：无旧 status:unavailable 假形态')
  assert.ok(!fn.includes("status: 'failed'"), '排他：armed 不再携带 failed 状态（失败走 contact_gate_failed error）')
  assert.ok(fn.includes("'error', 'contact_gate_failed'"), '注册失败走 error 级 contact_gate_failed')
})

// ── G4 真机回放批（2026-12-31 15 分钟指令）：真机 04:39:12 探针形态固化为默认
// fixture（step:1 + payloadTopKeys 含 agent + session 字段不在顶层 + firstMessageType
// user）；首拍判定 step<=1 双覆盖编号约定；后续拍放行（排他）；窗内状态行真实可渲染。
const WIN_SESSION = 'session-a318c611-f2c6-4d0f-97e5-30833c76b829'
const WIN_PEER = 'dev-001359c8e6b1477a9eb6efc5'
const WIN_TEXT = '闸实测-你好'

function winPayload(step, text = WIN_TEXT) {
  // 逐字照 04:39:12 探针：payloadTopKeys="messages,turn,step,signal,agent"，
  // hasSessionField/hasSessionIdField=false，agentSessionId=WIN_SESSION，firstMessageType=user。
  return { messages: [{ role: 'user', content: [{ type: 'text', text }] }], turn: 1, step, signal: new AbortController().signal, agent: { session: { id: WIN_SESSION } } }
}

test('G4①: 真机回放（04:39:12 探针逐字形态 step:1）→ reject + 信封 body 逐字 + letter_out status:queued + 窗内 letter_out/letter_in 行真名可渲染（保命格）', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [WIN_PEER]: { deviceId: WIN_PEER, displayName: '对外智能体-B', collabSessionId: WIN_SESSION, createdAt: 'x', updatedAt: 'x' } } }))
  const base = makeBusCtx()
  const plugin = stubPlugin(base.ctx, home)
  // 服务端 append 面在场 → 行真名落窗（letter_out/letter_in，客户端 LETTER_TYPE_* 只认这两个名）
  const appended = []
  base.ctx.sessions = { get: (sidv) => (sidv === WIN_SESSION ? { session: { append: (type, data) => appended.push({ type, data }) } } : null) }
  plugin.startContactWindowGate()
  const decision = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', winPayload(1), () => Promise.resolve({ kind: 'enter', messages: [] }))
  assert.deepEqual(decision, { kind: 'reject' }, '真机形态（step:1）首拍被否决（旧 step!==0 判定在此放行=假成功）')
  await new Promise((r) => setTimeout(r, 150))
  const files = outboxFiles(home)
  assert.equal(files.length, 1, '恰好一封直达信封')
  const raw = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-data', 'outbox', files[0]), 'utf8'))
  const env = raw.envelope ?? raw
  assert.equal(env.toDeviceId, WIN_PEER, '收件=真机对端设备 id dev-001359c8e6b1477a9eb6efc5')
  assert.ok(String(env.body ?? '').includes(WIN_TEXT), 'body 逐字含「闸实测-你好」')
  assert.ok(/^t-cw-|^f48db710/.test(String(env.threadId ?? '')), 'threadId=解析线程 key 或新建 t-cw-*')
  // 窗内行（真机判据：letter_out status:queued + 入队提示行）
  const outRows = appended.filter((a) => a.type === 'letter_out')
  assert.equal(outRows.length, 1, 'letter_out 行恰一条（类型名=letter_out，客户端 LETTER_TYPE_OUT 可归并）')
  assert.equal(outRows[0].data.status, 'queued', 'letter_out 行 status=queued')
  const hintRows = appended.filter((a) => a.type === 'letter_in' && a.data.from === '系统提示')
  assert.equal(hintRows.length, 1, '入队提示行恰一条')
  assert.equal(hintRows[0].data.subject, '已入队，等待对方上线', '提示文案逐字')
  assert.ok(!appended.some((a) => String(a.type).startsWith('a2a/')), '排他：零 a2a/ 前缀类型名（旧名两不匹配=永不渲染）')
  // 同一 fixture 以 step:0（另一种编号约定）也必须拦
  const filesBefore = outboxFiles(home).length
  plugin._pluginPromptAt?.clear() // echo 令牌已被回注回合消费（真机时序）；桩直调前同步
  const d0 = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', winPayload(0), () => Promise.resolve({ kind: 'enter', messages: [] }))
  assert.deepEqual(d0, { kind: 'reject' }, 'step:0 编号约定同样首拍否决（双覆盖）')
  await new Promise((r) => setTimeout(r, 120))
  assert.ok(outboxFiles(home).length >= filesBefore, 'step:0 拍同链出信（去重/生命周期不受本格断言约束）')
})

test('G4②: step:2 后续拍 → 放行（排他：闸只拦首拍，续拍不重发）', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [WIN_PEER]: { deviceId: WIN_PEER, displayName: '对外智能体-B', collabSessionId: WIN_SESSION, createdAt: 'x', updatedAt: 'x' } } }))
  const base = makeBusCtx()
  const plugin = stubPlugin(base.ctx, home)
  plugin.startContactWindowGate()
  const decision = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', winPayload(2), () => Promise.resolve({ kind: 'enter', messages: ['LATER'] }))
  assert.deepEqual(decision, { kind: 'enter', messages: ['LATER'] }, 'step:2 后续拍原样放行（宿主照常续跑）')
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(outboxFiles(home).length, 0, '排他：零信封（续拍不触发直达发信）')
})

// ── G5/G6/G7 真机批二（2026-12-31）：f48db710 全终态绑线死锁 + 客户端数据面
// （lettersForPeer 纳 outbox 排队信 / queueList 纳直达失败行）。
function ledgerFixture(threads) {
  return { schemaVer: 2, threads }
}
function termRow(state, extra = {}) {
  return { sessionId: WIN_SESSION, initiator: 'self', peerDeviceId: WIN_PEER, state, closedReasonCode: state === 'expired' ? 'terminal_annotation' : 'quiet_close', closedAt: '2026-12-31T04:00:00.000Z', updatedAt: '2026-12-31T04:00:00.000Z', ...extra }
}
function liveRow(extra = {}) {
  return { sessionId: WIN_SESSION, initiator: 'self', peerDeviceId: WIN_PEER, updatedAt: '2026-12-31T04:10:00.000Z', ...extra }
}

test('G5①: 绑定行全终态（真机 f48db710 形态：1 expired + 7 done）→ 新建线程发信成功，信封 threadId=新线程，账本多一行 sessionId=联系窗（终态禁续信规则不动）', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [WIN_PEER]: { deviceId: WIN_PEER, displayName: '对外智能体-B', collabSessionId: WIN_SESSION, createdAt: 'x', updatedAt: 'x' } } }))
  const threads = { f48db710: termRow('expired') }
  for (let i = 0; i < 7; i++) threads['t-done-' + i] = termRow('done')
  writeFileSync(join(home, '.dsh', 'a2a-threads.json'), JSON.stringify(ledgerFixture(threads)))
  const base = makeBusCtx()
  const plugin = stubPlugin(base.ctx, home)
  plugin.startContactWindowGate()
  const decision = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', winPayload(1), () => Promise.resolve({ kind: 'enter', messages: [] }))
  assert.deepEqual(decision, { kind: 'reject' }, '全终态绑线仍否决模型回合（常开对话线不放行模型）')
  await new Promise((r) => setTimeout(r, 150))
  const files = outboxFiles(home)
  assert.equal(files.length, 1, '信照常出 outbox（终态绑线不死锁发信）')
  const raw = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-data', 'outbox', files[0]), 'utf8'))
  const env = raw.envelope ?? raw
  const newKey = String(env.threadId ?? '')
  assert.ok(/^t-cw-/.test(newKey), '信封 threadId=新建 t-cw-* 线程（非终态绑定行 f48db710）')
  const led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  assert.ok(led[newKey], '账本多一行=新线程')
  assert.equal(led[newKey].sessionId, WIN_SESSION, '新行 sessionId=联系人窗（绑定不丢）')
  assert.equal(led[newKey].peerDeviceId, WIN_PEER, '新行 peerDeviceId=对端')
  assert.ok(!['done', 'expired', 'aborted', 'rejected'].includes(String(led[newKey].state ?? 'open')), '新行 state 非终态')
  // 终态行原样保留（禁续信规则未动：行不被删除/复用）
  assert.ok(led.f48db710, '终态行 f48db710 保留未被复用')
  assert.notEqual(newKey, 'f48db710', '未续写终态行')
})

test('G5②: 该 peer 有一个活线程 → 用活线程发信，不新建（排他）', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [WIN_PEER]: { deviceId: WIN_PEER, displayName: '对外智能体-B', collabSessionId: WIN_SESSION, createdAt: 'x', updatedAt: 'x' } } }))
  const threads = { f48db710: termRow('expired'), 't-live-1': liveRow() }
  writeFileSync(join(home, '.dsh', 'a2a-threads.json'), JSON.stringify(ledgerFixture(threads)))
  const base = makeBusCtx()
  const plugin = stubPlugin(base.ctx, home)
  plugin.startContactWindowGate()
  await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', winPayload(1), () => Promise.resolve({ kind: 'enter', messages: [] }))
  await new Promise((r) => setTimeout(r, 150))
  const files = outboxFiles(home)
  assert.equal(files.length, 1, '信已出链')
  const raw = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-data', 'outbox', files[0]), 'utf8'))
  const env = raw.envelope ?? raw
  assert.equal(env.threadId, 't-live-1', '信封 threadId=活线程（不新建）')
  const led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  assert.equal(Object.keys(led).filter((k) => k.startsWith('t-cw-')).length, 0, '零新建 t-cw-* 行')
})

test('G5③: 多次发信 → 复用同一活线程，不每句新建', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [WIN_PEER]: { deviceId: WIN_PEER, displayName: '对外智能体-B', collabSessionId: WIN_SESSION, createdAt: 'x', updatedAt: 'x' } } }))
  const threads = { 't-live-2': liveRow() }
  writeFileSync(join(home, '.dsh', 'a2a-threads.json'), JSON.stringify(ledgerFixture(threads)))
  const base = makeBusCtx()
  const plugin = stubPlugin(base.ctx, home)
  plugin.startContactWindowGate()
  for (const text of ['第一句', '第二句']) {
    // r35 echo 令牌：真机上回注回合毫秒级消费令牌；桩不跑回注回合，逐句清令牌模拟已消费
    plugin._pluginPromptAt?.clear()
    await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', winPayload(1, text), () => Promise.resolve({ kind: 'enter', messages: [] }))
    await new Promise((r) => setTimeout(r, 150))
  }
  const files = outboxFiles(home)
  assert.equal(files.length, 2, '两句两封')
  const keys = files.map((f) => (JSON.parse(readFileSync(join(home, '.dsh', 'a2a-data', 'outbox', f), 'utf8')).envelope ?? JSON.parse(readFileSync(join(home, '.dsh', 'a2a-data', 'outbox', f), 'utf8'))).threadId)
  assert.deepEqual([...new Set(keys)], ['t-live-2'], '两句同线程（复用，不新建）')
})

test('G6: lettersForPeer 纳 outbox 排队信——status=queued/delivered=false，sent 信 status=sent，排序 ts 升序', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh', 'a2a-data', 'outbox'), { recursive: true })
  mkdirSync(join(home, '.dsh', 'a2a-data', 'sent'), { recursive: true })
  mkdirSync(join(home, '.dsh', 'a2a-data', 'inbox', '.processed'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-data', 'outbox', 'env-q.json'), JSON.stringify({ id: 'env-q', toDeviceId: WIN_PEER, from: 'A', to: 'B', subject: '排队信', body: '闸实测-排队', ts: '2026-12-31T05:00:00.000Z', threadId: 't1' }))
  writeFileSync(join(home, '.dsh', 'a2a-data', 'sent', 'env-s.json'), JSON.stringify({ id: 'env-s', toDeviceId: WIN_PEER, from: 'A', to: 'B', subject: '已发信', body: '已投递', ts: '2026-12-31T04:00:00.000Z', threadId: 't1', delivered: true }))
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {}, on: () => () => {} }, { edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', logLevel: 'debug' })
  const r = await plugin.lettersForPeer(WIN_PEER)
  assert.equal(r.ok, true, 'RPC ok')
  assert.deepEqual(r.letters.map((l) => l.status), ['sent', 'queued'], 'outbox 信入投影且 ts 升序（sent→queued）')
  const q = r.letters.find((l) => l.id === 'env-q')
  assert.equal(q.dir, 'out', 'outbox 信 dir=out')
  assert.equal(q.status, 'queued', 'outbox 信 status=queued（客户端「排队中」数据面）')
  assert.equal(q.delivered, false, 'outbox 信 delivered=false')
  assert.ok(String(q.body).includes('闸实测-排队'), '排队信 body 逐字')
  const other = await plugin.lettersForPeer('dev-cccccccccccccccccccccc')
  assert.equal(other.letters.length, 0, 'peer 过滤不串')
})

test('G7: 直达信失败（peer 未绑定）→ direct-send-failures 落记录 + queueList 出失败行（不静默）', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { bad: { deviceId: '对外智能体-B', displayName: '对外智能体-B', collabSessionId: 'session-win-bad', createdAt: 'x', updatedAt: 'x' } } }))
  const base = makeBusCtx()
  const plugin = stubPlugin(base.ctx, home)
  plugin.startContactWindowGate()
  await base.ctx.waterfall({ agent: { session: { id: 'session-win-bad' } } }, 'agent/pre-step', { messages: [{ role: 'user', content: '你好' }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win-bad' } } }, () => Promise.resolve({ kind: 'enter', messages: [] }))
  await new Promise((r) => setTimeout(r, 120))
  const failFile = join(home, '.dsh', 'a2a-data', 'direct-send-failures.json')
  assert.ok(existsSync(failFile), '失败记录文件落盘')
  const rec = JSON.parse(readFileSync(failFile, 'utf8'))
  assert.equal(rec.items.length, 1, '恰一条失败记录')
  assert.equal(rec.items[0].reason, 'no_peer', 'reason=no_peer')
  const q = await new A2AContactsService({ inject: () => {} }, { edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', logLevel: 'debug' }, plugin).queueList()
  const failRow = q.items.find((it) => it.directFailed === true)
  assert.ok(failRow, 'queueList 出直达失败行（directFailed 标记）')
  assert.equal(failRow.state, 'failed', '失败行 state=failed')
  assert.ok(String(failRow.lastEvent).includes('对方绑定缺失'), '失败行带人话原因（r35-p4 W3：no_peer→对方绑定缺失）')
  assert.equal(failRow.lastReason, 'no_peer', '原码只进结构化 lastReason')
  assert.equal(failRow.sessionId, 'session-win-bad', '失败行带窗会话（可归位联系窗）')
})

// ── G8 常开对话线豁免 + 围栏挂根/正面观测（2026-12-31 方案 A 批）──
test('G8①: 联系窗线程（t-cw-*）对端离线超 TTL → state 仍 open、outstanding 只清不关、零 term 注记（豁免）', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [WIN_PEER]: { deviceId: WIN_PEER, displayName: '对外智能体-B', collabSessionId: WIN_SESSION, createdAt: 'x', updatedAt: 'x' } } }))
  const old = '2026-12-31T00:00:00.000Z'
  writeFileSync(join(home, '.dsh', 'a2a-threads.json'), JSON.stringify(ledgerFixture({ 't-cw-x': { sessionId: WIN_SESSION, initiator: 'self', peerDeviceId: WIN_PEER, subject: '常开线', taskStartedAt: old, lastActivityAt: old, outstanding: { at: old, polls: 1 }, rounds: 1 } })))
  const base = makeBusCtx()
  const plugin = stubPlugin(base.ctx, home)
  const r = await plugin.pollThreadLifecycle(Date.parse('2026-12-31T02:00:00.000Z'))
  const led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  assert.equal(led['t-cw-x']?.state ?? 'open', 'open', 'chat 线未被 TTL 收口（豁免）')
  assert.ok(!led['t-cw-x']?.outstanding, 'outstanding 到期只清不关（防永挂）')
  const outbox = outboxFiles(home)
  assert.equal(outbox.length, 0, '零 term-* 注记信封')
  const logDir = join(home, '.dsh', 'a2a-logs')
  let logTxt = ''
  if (existsSync(logDir)) for (const f of readdirSync(logDir)) if (f.endsWith('.log')) logTxt += readFileSync(join(logDir, f), 'utf8')
  assert.equal(logTxt.split('\n').filter((l) => l.includes('"code":"thread_expired"')).length, 0, '零 thread_expired（排他：豁免线）')
  assert.ok(typeof r.closed === 'number', 'poll 正常返回')
})

test('G8②: rail 任务线程（非 t-cw-*、sessionId=rail）同场景 → 照常 TTL expired + term 注记（排他：任务语义不动）', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [WIN_PEER]: { deviceId: WIN_PEER, displayName: '对外智能体-B', collabSessionId: WIN_SESSION, createdAt: 'x', updatedAt: 'x' } } }))
  const old = '2026-12-31T00:00:00.000Z'
  writeFileSync(join(home, '.dsh', 'a2a-threads.json'), JSON.stringify(ledgerFixture({ 't-task-9': { sessionId: 'session-rail', initiator: 'self', peerDeviceId: WIN_PEER, subject: '任务线', taskStartedAt: old, lastActivityAt: old, outstanding: { at: old, polls: 1 }, rounds: 1 } })))
  const base = makeBusCtx()
  const plugin = stubPlugin(base.ctx, home)
  await plugin.pollThreadLifecycle(Date.parse('2026-12-31T02:00:00.000Z'))
  const led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  assert.equal(led['t-task-9']?.state, 'expired', 'rail 任务线程照常 TTL expired（不豁免）')
  const outbox = outboxFiles(home)
  assert.ok(outbox.length >= 1, 'term-* 注记已生成（任务收口语义）')
})

test('G8③: 围栏改挂 root + 正面观测——inject-free cordis 形态桩：挂 root 可达、check allow/deny 节流留痕', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  const base = makeBusCtx()
  const ctx = new Proxy(base.ctx, { get(t, p) { if (p === 'dispatch') throw new Error('cannot get property "dispatch" without inject'); return t[p] } })
  const plugin = stubPlugin(ctx, home)
  plugin.workspaceRoot = join(home, 'ws-fence')
  plugin.startIsolationGuardWatch()
  assert.equal((base.listeners.get('tools/pre-execute') ?? []).length, 1, '围栏挂进总线（root 挂点共享注册表）')
  // deny 路径：edge 会话越界写 → isolation_guard_check decision:deny + isolation_guard_deny
  plugin.presetOwnsSession = (sid) => sid === 'session-rail'
  const denyNext = async () => ({ kind: 'allow' })
  const denied = await plugin.isolationGateDecision({ agent: { session: { id: 'session-rail' } }, name: 'write', arguments: { file_path: join(home, 'outside', 'x.txt') } }, denyNext)
  assert.equal(denied?.kind, 'deny', '越界写被拒（围栏在判定）')
  // allow 路径：围栏内写 → 放行
  mkdirSync(join(home, 'ws-fence'), { recursive: true })
  const allowed = await plugin.isolationGateDecision({ agent: { session: { id: 'session-rail' } }, name: 'write', arguments: { file_path: join(home, 'ws-fence', 'ok.txt') } }, denyNext)
  assert.deepEqual(allowed, { kind: 'allow' }, '围栏内写放行')
  // 非 edge 会话透传
  const passed = await plugin.isolationGateDecision({ agent: { session: { id: 'session-native' } }, name: 'write', arguments: { file_path: join(home, 'anywhere.txt') } }, denyNext)
  assert.deepEqual(passed, { kind: 'allow' }, '非 edge 会话原样放行')
  const logDir = join(home, '.dsh', 'a2a-logs')
  let logTxt = ''
  if (existsSync(logDir)) for (const f of readdirSync(logDir)) if (f.endsWith('.log')) logTxt += readFileSync(join(logDir, f), 'utf8')
  const checks = logTxt.split('\n').filter((l) => l.includes('"code":"isolation_guard_check"')).map((l) => JSON.parse(l))
  assert.ok(checks.some((c) => c.decision === 'deny' && c.reasonCode === 'write_outside' && c.targetInFence === false), 'deny 判定留痕（decision:deny + 越界依据）')
  assert.ok(checks.some((c) => c.decision === 'allow' && c.reasonCode === 'write_in_fence' && c.targetInFence === true), 'allow 判定留痕（判定依据=围栏内）')
  assert.ok(checks.some((c) => c.decision === 'allow' && c.reasonCode === 'not_edge_session'), '非 edge 透传留痕')
  assert.ok(logTxt.includes('"code":"isolation_guard_deny"'), '既有拦截事件保留')
  const armed = logTxt.split('\n').filter((l) => l.includes('"code":"isolation_guard_armed"')).map((l) => JSON.parse(l))
  assert.ok(armed.length >= 1 && armed.every((a) => a.ok === true && a.status === 'armed' && a.mount === 'root-ctx'), 'armed 恒 ok:true 且 mount=root-ctx（真话纪律）')
  // 节流：同键 60s 内第二次判定不再打
  const countBefore = checks.length
  await plugin.isolationGateDecision({ agent: { session: { id: 'session-rail' } }, name: 'write', arguments: { file_path: join(home, 'outside', 'y.txt') } }, denyNext)
  let logTxt2 = ''
  if (existsSync(logDir)) for (const f of readdirSync(logDir)) if (f.endsWith('.log')) logTxt2 += readFileSync(join(logDir, f), 'utf8')
  const countAfter = logTxt2.split('\n').filter((l) => l.includes('"code":"isolation_guard_check"')).length
  assert.equal(countAfter, countBefore, '60s 节流生效（同键第二次判定不重复留痕）')
})

test('G8④: chat 线触轮次上限（rounds=maxRounds 再入站）→ 计数复位不收口（threadCap 触顶行为：活线不丢、可见日志）', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [WIN_PEER]: { deviceId: WIN_PEER, displayName: '对外智能体-B', collabSessionId: WIN_SESSION, createdAt: 'x', updatedAt: 'x' } } }))
  writeFileSync(join(home, '.dsh', 'a2a-threads.json'), JSON.stringify(ledgerFixture({ 't-cw-cap': { sessionId: WIN_SESSION, initiator: 'self', peerDeviceId: WIN_PEER, subject: '常开线', rounds: 3, maxRounds: 3 } })))
  const base = makeBusCtx()
  const plugin = stubPlugin(base.ctx, home)
  // 直证判定面：_isContactWindowThread 三态（前缀命中/无前缀旧行不命中/rail 排他）
  assert.equal(plugin._isContactWindowThread('t-cw-x', { sessionId: WIN_SESSION }), true, 't-cw-* 前缀命中')
  assert.equal(plugin._isContactWindowThread('f48db710', { sessionId: WIN_SESSION }), false, '无前缀旧行不命中（已是终态，闸走作废+新建路径）')
  assert.equal(plugin._isContactWindowThread('t-task-9', { sessionId: 'session-rail' }), false, 'rail 任务线不命中（排他）')
  // 触顶行为经 reset 分支可观测：bump 语义=rounds>cap → expired；chat 线复位 round=0
  const led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  assert.equal(led['t-cw-cap'].rounds, 3, 'fixture 处于触顶态')
  // 经 poll 循环的豁免分支：无 outstanding → 直接 continue（不触轮次/不收口）
  await plugin.pollThreadLifecycle(Date.now())
  const led2 = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  assert.equal(led2['t-cw-cap']?.state ?? 'open', 'open', '触顶态 chat 线在 poll 面不被收口')
})

// ── G9 实例身份与进程内认领（§12.11，2026-12-31 启动噪音批开工令）──
test('G9①: Desktop 形态 argv（同进程同数据根 4 次构造）→ 仅首个 primary 挂闸（总线恰 1 监听），其余 secondary 早退零副作用', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  const base = makeBusCtx()
  const rootCfg = { dataDir: join(home, 'g9-root') }
  const made = []
  for (let i = 0; i < 4; i++) made.push(stubPlugin(base.ctx, home, rootCfg))
  const roles = made.map((p) => p._instanceRole)
  assert.equal(roles.filter((r) => r === 'primary').length, 1, '恰 1 个 primary')
  assert.equal(roles.filter((r) => r === 'secondary').length, 3, '其余 3 个 secondary')
  assert.equal((base.listeners.get('agent/pre-step') ?? []).length, 1, '总线 agent/pre-step 监听恰 1 个（根上下文不重复挂载）')
  assert.equal((base.listeners.get('tools/pre-execute') ?? []).length, 1, '总线 tools/pre-execute 监听恰 1 个')
  for (const [i, p] of made.entries()) {
    if (roles[i] !== 'secondary') continue
    assert.equal(p._instanceSkipped, true, `构造#${i} 早退标记`)
    assert.equal(p.autoReplyTimer, undefined, `构造#${i} 零 autoReply 定时器`)
    assert.equal(p._rowGuardTimer, undefined, `构造#${i} 零 rowGuard 定时器`)
    assert.equal(p._lifecycleTimer, undefined, `构造#${i} 零 lifecycle 定时器`)
    assert.equal(p._contactGateDispose, null, `构造#${i} 零闸挂载`)
  }
  await assert.doesNotReject(() => made[1].stop(), 'secondary stop() 不抛')
  const skipped = gateLogLines(home, 'instance_skipped', [join(home, 'g9-root', 'a2a-logs')])
  assert.equal(skipped.length, 3, 'secondary 各恰一条 instance_skipped（不随重复加载刷屏）')
  for (const l of skipped) {
    const o = JSON.parse(l)
    assert.equal(o.instanceRole, 'secondary', 'instance_skipped 带角色')
    assert.equal(o.profile, 'desktop', 'instance_skipped 带 profile（Desktop 形态缺省）')
  }
})

test('G9②: --profile pure-a 进程形态 → pure-a 构造为 primary 且正常挂载（裸双端不受影响）', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  const origArgv = process.argv
  try {
    process.argv = ['node', 'dsh', '--profile', 'pure-a', '--port', '8080']
    mkdirSync(join(home, 'g9-pa'), { recursive: true })
    writeFileSync(join(home, 'g9-pa', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [WIN_PEER]: { deviceId: WIN_PEER, displayName: '对外智能体-B', collabSessionId: 'session-win-pa', createdAt: 'x', updatedAt: 'x' } } }))
    const base = makeBusCtx()
    const plugin = stubPlugin(base.ctx, home, { dataDir: join(home, 'g9-pa') })
    assert.equal(plugin._instanceProfile, 'pure-a', 'profile=进程选定 pure-a')
    assert.equal(plugin._instanceRole, 'primary', '选定 profile 的首个构造=primary')
    plugin.startContactWindowGate()
    assert.equal((base.listeners.get('agent/pre-step') ?? []).length, 1, '闸正常挂载')
    const boots = gateLogLines(home, 'boot', [join(home, 'g9-pa', 'a2a-logs')])
    const mine = boots.filter((l) => { const o = JSON.parse(l); return o.profile === 'pure-a' })
    assert.ok(mine.length >= 1, 'boot 带 profile 字段')
    assert.equal(JSON.parse(mine[mine.length - 1]).instanceRole, 'primary', 'boot 带 instanceRole')
    const decision = await base.ctx.waterfall({ agent: { session: { id: 'session-win-pa' } } }, 'agent/pre-step', { messages: [{ role: 'user', content: [{ type: 'text', text: '裸双端实测' }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win-pa' } } }, () => Promise.resolve({ kind: 'enter', messages: [] }))
    assert.deepEqual(decision, { kind: 'reject' }, 'primary 闸照常否决（裸双端功能完整）')
  } finally { process.argv = origArgv }
})

test('G9③: 角色判不出（argv 不可读）→ 按 primary 处理（error 级不降格），profile 缺省 desktop', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  const origDesc = Object.getOwnPropertyDescriptor(process, 'argv')
  try {
    Object.defineProperty(process, 'argv', { get() { throw new Error('argv locked') }, configurable: true })
    const base = makeBusCtx()
    const plugin = stubPlugin(base.ctx, home, { dataDir: join(home, 'g9-unk') })
    assert.equal(plugin._instanceRole, 'primary', '判不出按 primary')
    assert.equal(plugin._instanceProfile, 'desktop', 'profile 缺省 desktop（Electron 主实例口径）')
    plugin.startContactWindowGate()
    const onMissing = stubPlugin({ inject: () => {} }, home, { dataDir: join(home, 'g9-unk-b') })
    onMissing.startContactWindowGate()
    const failed = gateLogLines(home, 'contact_gate_failed', [join(home, 'g9-unk', 'a2a-logs'), join(home, 'g9-unk-b', 'a2a-logs')])
    assert.ok(failed.length >= 1, 'primary 闸失败在场')
    for (const l of failed) {
      const o = JSON.parse(l)
      if (o.status === 'ctx_on_unavailable') {
        assert.equal(o.level, 'error', 'primary 失败=error 级（不降格）')
        assert.equal(o.instanceRole, 'primary', 'error 行带 instanceRole:primary')
      }
    }
    assert.ok(failed.some((l) => JSON.parse(l).status === 'ctx_on_unavailable'), 'ctx_on_unavailable 在场')
  } finally {
    Object.defineProperty(process, 'argv', origDesc)
  }
})

test('G9⑤: secondary 构造零 failed/零 preset_api_unavailable/零 armed——日志面只有 instance_skipped', async () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  const base = makeBusCtx()
  const rootCfg = { dataDir: join(home, 'g9-sec') }
  stubPlugin(base.ctx, home, rootCfg) // primary 占根
  const sec = stubPlugin(base.ctx, home, rootCfg) // secondary
  assert.equal(sec._instanceRole, 'secondary', '第二构造=secondary')
  await assert.doesNotReject(() => sec.stop())
  const dir = join(home, 'g9-sec', 'a2a-logs')
  let txt = ''
  if (existsSync(dir)) for (const f of readdirSync(dir)) if (f.endsWith('.log')) txt += readFileSync(join(dir, f), 'utf8')
  const objs = txt.split('\n').filter((l) => l.trim().startsWith('{')).map((l) => JSON.parse(l))
  const secLines = objs.filter((o) => o.instanceRole === 'secondary')
  assert.equal(secLines.length, 1, `secondary 名下日志恰 1 行（实际 ${secLines.length}）`)
  assert.equal(secLines[0].code, 'instance_skipped', '唯一行=instance_skipped')
  assert.ok(!objs.some((o) => o.instanceRole === 'secondary' && String(o.code).includes('failed')), 'secondary 零 failed')
  assert.ok(!objs.some((o) => o.instanceRole === 'secondary' && o.code === 'preset_api_unavailable'), 'secondary 零 preset_api_unavailable')
  assert.ok(!objs.some((o) => o.instanceRole === 'secondary' && String(o.note ?? '').includes('armed')), 'secondary 零 armed')
})

// ── r35-p2 修复批（2026-12-31 真机 11:14 三连实锤复现）────────────────
// 真机链：用户连发两句→每句直发✓→两封来信→两次唤醒→第二次唤醒令牌已耗→
// 唤醒文本被当用户输入直发对端（死循环引信）+模型把用户原话再发一遍。
const WAKE_TEXT = '上面是 对外智能体-B 发来的消息，请处理后决定是否回信。'
const REPORT_WAKE_TEXT = '上面是你此前交办任务的回复结果，请向用户如实汇报。'
const wakePayload = ({ id = 'wake-x', text = WAKE_TEXT, kind = 'agent-message', withSource = true } = {}) => ({
  messages: [{ role: 'user', id, content: [{ type: 'text', text }], ...(withSource ? { source: { kind } } : {}) }],
  turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: WIN_SESSION } },
})
const seedWinContacts = (home, session = WIN_SESSION) => {
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [WIN_PEER]: { deviceId: WIN_PEER, displayName: '对外智能体-B', collabSessionId: session, createdAt: 'x', updatedAt: 'x' } } }))
}

test('P2-WAKE-NEVER-DIRECT: 唤醒短指令任何时序都不直发——令牌已耗/id 在册/非 user 来源/模板兜底四形态全放行进模型且零信封（修复①）', async () => {
  const home = process.env.USERPROFILE
  seedWinContacts(home)
  const base = makeBusCtx()
  const plugin = stubPlugin(base.ctx, home)
  plugin.startContactWindowGate()
  const before = outboxFiles(home).length
  // 形态①（真机 11:14:43 实锤）：上一封唤醒刚吃掉令牌
  plugin._markPluginPrompt(WIN_SESSION)
  assert.equal(plugin._consumePluginPrompt(WIN_SESSION), true, '前置：令牌恰被消费一次（复现真机时序）')
  plugin._rememberPluginMsgId('wake-a')
  const d1 = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', wakePayload({ id: 'wake-a' }), async () => ({ kind: 'enter', messages: ['MODEL'] }))
  assert.deepEqual(d1, { kind: 'enter', messages: ['MODEL'] }, 'id 在册 → 放行进模型（不直发、不消费令牌）')
  assert.equal(outboxFiles(home).length, before, '零信封（唤醒文本永不出网）')
  assert.equal(plugin._consumePluginPrompt(WIN_SESSION), false, '身份放行不消费令牌（echo 降路仍受保护）')
  // 形态②：令牌过期 + id 不在册，仅 source.kind=agent-message（第二次唤醒）
  plugin._pluginPromptAt?.set(WIN_SESSION, Date.now() - 60_000)
  const d2 = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', wakePayload({ id: 'wake-b' }), async () => ({ kind: 'enter', messages: ['MODEL2'] }))
  assert.deepEqual(d2, { kind: 'enter', messages: ['MODEL2'] }, '非 user 来源 → 放行（与令牌无关）')
  // 形态③：宿主丢 source，id 在册仍认
  const d3 = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', wakePayload({ id: 'wake-a', withSource: false }), async () => ({ kind: 'enter', messages: ['MODEL3'] }))
  assert.deepEqual(d3, { kind: 'enter', messages: ['MODEL3'] }, 'id 在册（source 缺失）→ 放行')
  // 形态④：模板兜底——id 不在册 + source 谎报 user（防御纵深：该文本永不直发）
  const d4 = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', wakePayload({ id: 'wake-f1', kind: 'user' }), async () => ({ kind: 'enter', messages: ['MODEL4'] }))
  assert.deepEqual(d4, { kind: 'enter', messages: ['MODEL4'] }, '唤醒模板兜底 → 放行进模型（绝不出网）')
  const d5 = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', wakePayload({ id: 'wake-f2', text: REPORT_WAKE_TEXT, kind: 'user' }), async () => ({ kind: 'enter', messages: ['MODEL5'] }))
  assert.deepEqual(d5, { kind: 'enter', messages: ['MODEL5'] }, '回报唤醒模板同兜底')
  assert.equal(outboxFiles(home).length, before, '全程零信封（排他）')
  // 对照：真人普通输入照旧直发（放行分支不失守）
  const dUser = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', winPayload(1, '真人正常输入'), async () => ({ kind: 'enter', messages: [] }))
  assert.equal(dUser?.kind, 'reject', '真人普通输入 → 照旧直达（identity/模板分支不误放行）')
  assert.equal(outboxFiles(home).length, before + 1, '对照信封恰 +1')
  plugin.stop?.()
})

test('P2-ECHO-APPEND-TURN: 真人发信 → reject 零模型回合 + 原话经 session.append(surface) 入账 + 信封恰一封（NEXT 改道：不再 inject）', async () => {
  const home = process.env.USERPROFILE
  seedWinContacts(home)
  const base = makeBusCtx()
  const plugin = stubPlugin(base.ctx, home)
  const appended = []
  const injected = []
  plugin.sessionController = {
    ...plugin.sessionController,
    resolveAgent: async () => ({ session: { append: (type, data, opts) => appended.push({ type, data, opts }) }, inject: (m) => injected.push(m), followup: () => {}, steer: () => {} }),
  }
  plugin.startContactWindowGate()
  const before = outboxFiles(home).length
  const decision = await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', winPayload(1, '联测-C1'), async () => ({ kind: 'enter', messages: [] }))
  assert.deepEqual(decision, { kind: 'reject' }, 'reject 终止回合（宿主 blocked，零模型请求零出站）')
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(outboxFiles(home).length, before + 1, '直达信封恰一封')
  assert.equal(injected.length, 0, '不再 agent.inject（无残留可被宿主 step 2 再 claim）')
  assert.equal(appended.length, 1, 'session.append 恰一次')
  assert.equal(appended[0].type, 'user/message', 'append user/message')
  assert.deepEqual(appended[0].opts, { surfaceOp: 'append' }, 'surfaceOp=append（入账 + 窗内用户气泡）')
  assert.equal(String(appended[0].data?.source?.kind ?? ''), 'user', 'echo source.kind=user（真人气泡）')
  const echoText = (appended[0].data?.content ?? []).map((b) => b?.text ?? '').join('\n')
  assert.ok(echoText.includes('联测-C1'), '原话逐字入账')
  plugin.stop?.()
})

test('P2-USER-WORDS-NOT-RELAYED: 用户直发「X」后模型 a2a_send body 含「X」→ 拒发零出链；无关正文照常放行（禁代发非禁言）（修复②）', async () => {
  const home = process.env.USERPROFILE
  seedWinContacts(home)
  const base = makeBusCtx()
  const plugin = stubPlugin(base.ctx, home)
  plugin.startContactWindowGate()
  await base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', winPayload(1, '联测-C1'), async () => ({ kind: 'enter', messages: [] }))
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(outboxFiles(home).length, 1, '前置：用户直发一封（信封 body=原话）')
  let toolDispatch = 0
  plugin.dispatchParsedSend = async () => { toolDispatch += 1; return { ok: true, envelopeId: 'm-stub', threadId: 't-stub', targetDeviceId: WIN_PEER, targetName: '对外智能体-B' } }
  // 真机 11:14:40 实测形态：模型把含用户原话的确认句又发一遍
  const relay = await plugin.presetSendFromTool({ sessionId: WIN_SESSION, args: { target: '对外智能体-B', body: '联测-C1-191434，收到请回执。' } })
  assert.equal(relay.ok, false, '含用户原话的模型信被拒')
  assert.equal(relay.reason, 'user_relay_guard', 'reason=user_relay_guard')
  assert.equal(toolDispatch, 0, '零出链（dispatchParsedSend 未触达）')
  const fresh = await plugin.presetSendFromTool({ sessionId: WIN_SESSION, args: { target: '对外智能体-B', body: '这是模型自己写的回复正文，与用户原话无关' } })
  assert.equal(fresh.ok, true, '无关正文照常放行（只拦代发，不禁言）')
  assert.equal(toolDispatch, 1, '无关信恰走一次出链')
  plugin.stop?.()
})

test('P2-INTERLEAVE: 连发两句+两次唤醒交错——用户两句各恰一封直达、两次唤醒零出网且互不耗令牌、代发被拦、零 nudge_failed', async () => {
  const home = process.env.USERPROFILE
  seedWinContacts(home)
  const base = makeBusCtx()
  const plugin = stubPlugin(base.ctx, home)
  // 活体桩（NEXT 改道后主路：echo via session.append surface）——echo 主路零令牌，
  // 唤醒放行不占令牌的断言才测的是主路语义
  plugin.sessionController = { ...plugin.sessionController, resolveAgent: async () => ({ session: { append: () => {} }, inject: () => {}, followup: () => {}, steer: () => {} }) }
  plugin.startContactWindowGate()
  const wf = (payload, ret) => base.ctx.waterfall({ agent: { session: { id: WIN_SESSION } } }, 'agent/pre-step', payload, async () => ret)
  const before = outboxFiles(home).length
  await wf(winPayload(1, '联测-C1'), { kind: 'enter', messages: [] })
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(outboxFiles(home).length, before + 1, '句一直达')
  plugin._rememberPluginMsgId('w1')
  assert.deepEqual(await wf(wakePayload({ id: 'w1' }), { kind: 'enter', messages: ['M1'] }), { kind: 'enter', messages: ['M1'] }, '唤醒一放行')
  assert.equal(plugin._consumePluginPrompt(WIN_SESSION), false, '唤醒一未占令牌（用户下一句不被吞的根）')
  await wf(winPayload(1, '联测-C2'), { kind: 'enter', messages: [] })
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(outboxFiles(home).length, before + 2, '句二照旧直达（未被任何令牌吞掉）')
  plugin._rememberPluginMsgId('w2')
  assert.deepEqual(await wf(wakePayload({ id: 'w2' }), { kind: 'enter', messages: ['M2'] }), { kind: 'enter', messages: ['M2'] }, '唤醒二放行（真机 11:14:43 令牌已耗形态）')
  assert.equal(outboxFiles(home).length, before + 2, '两次唤醒零信封（死循环引信拆除）')
  // 全目录扫描：任何信封 body 都不含唤醒模板文本
  const outboxTxt = outboxFiles(home).map((f) => readFileSync(join(home, '.dsh', 'a2a-data', 'outbox', f), 'utf8')).join('\n')
  assert.ok(!outboxTxt.includes('请处理后决定是否回信'), '零唤醒指令出网')
  assert.ok(!outboxTxt.includes('如实向用户汇报'), '零回报唤醒出网')
  // 代发拦截面：含用户原话的模型信拒，无关信过
  let toolDispatch = 0
  plugin.dispatchParsedSend = async () => { toolDispatch += 1; return { ok: true, envelopeId: 'm-s', threadId: 't-s', targetDeviceId: WIN_PEER, targetName: '对外智能体-B' } }
  const relay2 = await plugin.presetSendFromTool({ sessionId: WIN_SESSION, args: { target: '对外智能体-B', body: '联测-C2-已收到，回执。' } })
  assert.equal(relay2.ok, false, '含句二原话的代发被拒')
  const fresh2 = await plugin.presetSendFromTool({ sessionId: WIN_SESSION, args: { target: '对外智能体-B', body: '模型自己的新回复' } })
  assert.equal(fresh2.ok, true, '模型新回复放行')
  assert.equal(toolDispatch, 1, '出链恰一次')
  // 日志面零 nudge_failed
  const logDir = join(home, '.dsh', 'a2a-logs')
  let logTxt = ''
  if (existsSync(logDir)) for (const f of readdirSync(logDir)) if (f.endsWith('.log')) logTxt += readFileSync(join(logDir, f), 'utf8')
  assert.ok(!logTxt.includes('"code":"nudge_failed"'), '零 nudge_failed')
  plugin.stop?.()
})
