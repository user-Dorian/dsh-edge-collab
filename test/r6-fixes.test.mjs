// 第 6 轮真机定向复验修复批（主机侧 R6#1-#4）
//   R6#1 P0 竞态：tool 出站发生在首个 running tick 之前 → marker 绑定 turnKey 保留、
//        回合结束 tool_sent_skip、零 a2a_block_missing 误报/零幻觉纠正/零重复发信；
//        a2a_send_tool / queued_local / turn_end / turn_dispatch 同 rpcId+turnKey 串链。
//   R6#2 终态标注即时唤醒：intake/_scheduleInboxWake 与 watchUnread 快扫均秒级收敛。
//   R6#4 快置顶回合事件驱动：follow turn/end → turn_end/turn_dispatch 带
//        sessionId/trigger/rpcId/turnId/turnKey；catch-up 路径补齐 rpcId/threadId。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, recordThread } = await import('../lib/index.js')
const { buildTerminalAnnotation } = await import('../lib/lifecycle.mjs')
const { apply: applyPresetBridge } = await import('../lib/preset-bridge.mjs')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let ORIG_USERPROFILE = null
const HOMES = []
beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome(devId = DEV_A) {
  const home = mkdtempSync(join(tmpdir(), 'a2a-r6-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: devId }))
  return home
}

function readEventsAt(logDir) {
  const file = join(logDir, 'a2a.log')
  if (!existsSync(file)) return []
  const out = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* skip bad */ }
  }
  return out
}

function contactsB() {
  writeFileSync(join(process.env.USERPROFILE, '.dsh', 'a2a-contacts.json'), JSON.stringify({
    schemaVer: 1,
    contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: 'x', updatedAt: 'x' } },
  }, null, 2))
}

function makePlugin(extra = {}) {
  const home = makeHome(extra.devId ?? DEV_A)
  const cfg = {
    edgeServices: false, selfName: 'A', displayName: '对外智能体-A',
    workspaceRoot: join(home, 'ws'), logLevel: 'debug', approvalGate: 'off',
    ...extra,
  }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const dataDir = cfg.dataDir ?? join(home, '.dsh')
  return { plugin, home, cfg, dataDir, logDir: join(dataDir, 'a2a-logs') }
}

function sentOf(dataDir) {
  const dir = join(dataDir, 'a2a-data', 'sent')
  try { return readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8'))) } catch { return [] }
}

function mountBridge() {
  const tools = {}
  applyPresetBridge({ systemPrompt: { context: () => {} }, tools: { register: (t) => { tools[t.name] = t } } })
  return tools
}

async function waitUntil(fn, timeoutMs = 1200, stepMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return true
    await sleep(stepMs)
  }
  return false
}

// ── R6#1：P0 竞态——工具出站在首拍 running 之前，marker 不得被误删 ─────────────
test('R6#1: tool 出站早于首个 running tick → marker 保留、tool_sent_skip、零误报零重复；日志同回合串链', async () => {
  const { plugin, cfg, dataDir, logDir } = makePlugin()
  contactsB()
  plugin.edgeSessionId = 'session-pin'
  const T0 = Date.now() - 2000
  const assistantText = '好的，已通过 a2a_send 发送给对外智能体-B，等待结果。'
  const events = [
    { type: 'turn/start', time: T0, data: { turn: 2 } },
    { type: 'user/message', time: T0 + 10, data: { id: 'msg-user-2', source: { kind: 'user', rpcId: 'rpc-user-2' } } },
    { type: 'tool/call', time: T0 + 100, data: { turn: 2, name: 'a2a_send' } },
    { type: 'tool/result', time: T0 + 120, data: { turn: 2 } },
    { type: 'assistant/message', time: T0 + 200, data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: assistantText }] } } },
    { type: 'turn/end', time: T0 + 210, data: { turn: 2 } },
  ]
  let running = true
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-pin', cwd: cfg.workspaceRoot, running }] }),
    projections: async () => ({ values: {} }),
    inspect: async () => ({ events }),
  }
  const tools = mountBridge()
  try {
    // ① 模型在首个 running tick 采样前已调用 a2a_send（真机 15:38:32.856 时序）
    const res = await tools.a2a_send.execute({ target: '对外智能体-B', body: '请计算 17×23' }, { agent: { session: { id: 'session-pin' } } })
    assert.equal(res.ok, true)
    const marker = plugin._toolSends.get('session-pin')
    assert.ok(marker, 'marker 已写入')
    assert.equal(marker.turnKey, 'rpc:rpc-user-2', 'marker 绑定本轮 turnKey（置顶 requestId 不空时取 user rpcId）')
    assert.equal(marker.rpcId, 'rpc-user-2', '工具出站统一用户回合 rpcId')

    // ② 首个 running tick：同回合 marker 必须保留（旧实现此处 delete → 假 warn）
    plugin._pipeline = { phase: 'idle', history: [] }
    await plugin._tickPipelineOnce()
    assert.equal(plugin._toolSends.has('session-pin'), true, '首拍 running 不删同回合 marker')

    // ③ 回合结束 tick：tool_sent_skip；零 a2a_block_missing warn；零幻觉纠正；恰 1 信封
    running = false
    plugin._pipeline = { phase: 'running', history: [] }
    await plugin._tickPipelineOnce()
    const ev = readEventsAt(logDir)
    assert.ok(ev.some((e) => e.code === 'turn_dispatch' && e.status === 'tool_sent_skip' && e.rpcId === 'rpc-user-2'), '回合结束走 tool_sent_skip')
    assert.equal(ev.filter((e) => e.code === 'a2a_block_missing' && e.level === 'warn').length, 0, '零 a2a_block_missing 误报')
    assert.equal(ev.filter((e) => e.code === 'a2a_hallucination_guard').length, 0, '零幻觉纠正注入')
    assert.equal(sentOf(dataDir).length, 1, '恰 1 封出站信封')

    // ④ 同回合重复 dispatch（含文本 a2a block）不得再发
    const dup = await plugin.dispatchFromBlock('好的，已发送。\n```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"重复块"}\n```', 'session-pin', { rpcId: 'rpc-user-2', turnKey: 'rpc:rpc-user-2', trigger: 'user-pinned' })
    assert.equal(dup.via, 'tool', '同回合重复 dispatch 仍命中 tool_sent_skip')
    assert.equal(sentOf(dataDir).length, 1, '重复 dispatch 零新增信封')
    assert.equal(plugin._toolSends.has('session-pin'), true, 'marker 保留到新回合开始')

    // ⑤ 日志串链：a2a_send_tool / queued_local / turn_end / turn_dispatch 同 rpcId + turnKey
    const st = ev.find((e) => e.code === 'a2a_send_tool')
    const ql = ev.find((e) => e.code === 'queued_local')
    const te = ev.find((e) => e.code === 'turn_end')
    const td = ev.find((e) => e.code === 'turn_dispatch' && e.status === 'started')
    assert.ok(st && ql && te && td, '四类链路日志均在')
    assert.equal(st.rpcId, 'rpc-user-2')
    assert.equal(ql.rpcId, 'rpc-user-2')
    assert.equal(te.rpcId, 'rpc-user-2')
    assert.equal(td.rpcId, 'rpc-user-2')
    assert.equal(st.turnKey, 'rpc:rpc-user-2')
    assert.equal(ql.turnKey, 'rpc:rpc-user-2')
    assert.equal(te.turnKey, 'rpc:rpc-user-2')
    assert.equal(td.turnKey, 'rpc:rpc-user-2')
    assert.ok(te.turnId && td.turnId, 'turn_end/turn_dispatch 带 turnId')
    assert.ok(ql.turnId, 'queued_local 带 turnId')
  } finally { await plugin.stop() }
})

// ── R6#4：事件驱动快回合（UI 直输 ~1s 回合）────────────────────────────────
test('R6#4: 置顶快回合事件驱动 turn_end/turn_dispatch（含 sessionId/trigger/rpcId/turnId/turnKey）', async () => {
  const { plugin, cfg, logDir } = makePlugin()
  contactsB()
  plugin.edgeSessionId = 'session-pin'
  const now = Date.now()
  const events = [
    { type: 'turn/start', time: now - 500, data: { turn: 1 } },
    { type: 'user/message', time: now - 490, data: { id: 'm-1', source: { kind: 'user', rpcId: 'rpc-fast' } } },
    { type: 'assistant/message', time: now - 300, data: { message: { role: 'assistant', content: [{ type: 'text', text: '当前共有 1 个联系人：对外智能体-B。' }] } } },
    { type: 'turn/end', time: now - 290, data: { turn: 1 } },
  ]
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-pin', cwd: cfg.workspaceRoot }] }),
    projections: async () => ({ values: {} }),
    inspect: async () => ({ events }),
    follow: async function* () {
      yield { type: 'snapshot', records: [] }
      await sleep(15)
      yield { type: 'event', event: { type: 'turn/end', time: now, data: { turn: 1 } } }
      await sleep(60)
    },
  }
  try {
    plugin.startTurnEventWatch()
    await waitUntil(() => readEventsAt(logDir).some((e) => e.code === 'turn_end' && e.sessionId === 'session-pin'), 1200)
    const ev = readEventsAt(logDir)
    const te = ev.find((e) => e.code === 'turn_end' && e.sessionId === 'session-pin')
    assert.ok(te, '快回合事件驱动落 turn_end（tick 2s 采样漏拍不再丢）')
    assert.equal(te.trigger, 'user-pinned')
    assert.equal(te.rpcId, 'rpc-fast', 'turn_end rpcId=用户回合 rpcId')
    assert.equal(te.turnKey, 'rpc:rpc-fast')
    assert.match(String(te.turnId), /^turn-1-/, 'turnId 稳定可关联')
    const td = ev.find((e) => e.code === 'turn_dispatch' && e.status === 'started')
    assert.ok(td, 'turn_dispatch 落盘')
    assert.equal(td.sessionId, 'session-pin')
    assert.equal(td.rpcId, 'rpc-fast')
    assert.equal(td.turnKey, 'rpc:rpc-fast')
    assert.equal(td.turnId, te.turnId)
    assert.ok(ev.some((e) => e.code === 'a2a_block_missing' && e.level === 'debug'), '非声称无块回合仅 debug 噪音')
  } finally { await plugin.stop() }
})

// ── R6#4：宿主 ctx.on('session/event') 优先路径（follow 不可用也能事件驱动）────
test('R6#4: ctx.on(session/event) 事件驱动 turn_end（无 follow 依赖；stop 退订）', async () => {
  const home = makeHome()
  const cfg = { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', workspaceRoot: join(home, 'ws'), logLevel: 'debug', approvalGate: 'off' }
  const handlers = new Map()
  const ctx = { inject: () => {}, on: (ev, fn) => { handlers.set(ev, fn); return () => handlers.delete(ev) } }
  const plugin = new A2AEdgeCollabPlugin(ctx, cfg)
  const logDir = join(home, '.dsh', 'a2a-logs')
  contactsB()
  plugin.edgeSessionId = 'session-pin'
  const now = Date.now()
  plugin.sessionController = {
    inspect: async () => ({ events: [
      { type: 'turn/start', time: now - 200, data: { turn: 4 } },
      { type: 'user/message', time: now - 190, data: { id: 'm-4', source: { kind: 'user', rpcId: 'rpc-ctx' } } },
      { type: 'assistant/message', time: now - 50, data: { message: { role: 'assistant', content: [{ type: 'text', text: '好的。' }] } } },
      { type: 'turn/end', time: now - 40, data: { turn: 4 } },
    ] }),
  }
  try {
    plugin.startTurnEventWatch()
    assert.ok(handlers.has('session/event'), '订阅 session/event（不依赖 follow）')
    handlers.get('session/event')({ id: 'session-other' }, { type: 'turn/end', data: { turn: 9 } })
    handlers.get('session/event')({ id: 'session-pin' }, { type: 'turn/end', data: { turn: 4 } })
    await waitUntil(() => readEventsAt(logDir).some((e) => e.code === 'turn_end' && e.sessionId === 'session-pin'), 1000)
    const ev = readEventsAt(logDir)
    const te = ev.find((e) => e.code === 'turn_end' && e.sessionId === 'session-pin')
    assert.ok(te, 'ctx.on 路径落 turn_end')
    assert.equal(te.rpcId, 'rpc-ctx')
    assert.equal(te.turnKey, 'rpc:rpc-ctx')
    assert.match(String(te.turnId), /^turn-4-/)
    assert.equal(ev.filter((e) => e.code === 'turn_end').length, 1, '别的会话 turn/end 不串入')
  } finally {
    await plugin.stop()
    assert.equal(handlers.has('session/event'), false, 'stop 退订 session/event')
  }
})

// ── R6#4：catch-up turn_end 补齐 rpcId/threadId/turnId/turnKey ───────────────
test('R6#4: watchTurnDispatch 补拍 turn_end 带 threadId/rpcId/turnId/turnKey', async () => {
  const { plugin, cfg, logDir } = makePlugin()
  contactsB()
  plugin.edgeSessionId = 'session-pin'
  recordThread('t-th-catch', 'session-catch', 'peer', DEV_B, '主题', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
  const now = Date.now()
  const events = [
    { type: 'turn/start', time: now - 300, data: { turn: 3 } },
    { type: 'user/message', time: now - 290, data: { id: 'm-c', source: { kind: 'user', rpcId: 'rpc-catch' } } },
    { type: 'assistant/message', time: now - 100, data: { message: { role: 'assistant', content: [{ type: 'text', text: '已处理完成。' }] } } },
    { type: 'turn/end', time: now - 90, data: { turn: 3 } },
  ]
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-catch', cwd: cfg.workspaceRoot }] }),
    inspect: async () => ({ events }),
  }
  try {
    plugin.watchTurnDispatch('session-catch', { pollMs: 10, timeoutMs: 500 })
    await waitUntil(() => readEventsAt(logDir).some((e) => e.code === 'turn_end' && e.sessionId === 'session-catch'), 600)
    const ev = readEventsAt(logDir)
    const te = ev.find((e) => e.code === 'turn_end' && e.sessionId === 'session-catch')
    assert.ok(te, '补拍 turn_end 存在')
    assert.equal(te.threadId, 't-th-catch', 'catch-up turn_end 补 threadId')
    assert.equal(te.rpcId, 'rpc-catch', 'catch-up turn_end 补 rpcId')
    assert.equal(te.turnKey, 'rpc:rpc-catch')
    assert.match(String(te.turnId), /^turn-3-/)
    const td = ev.find((e) => e.code === 'turn_dispatch' && e.status === 'started' && e.sessionId === 'session-catch')
    assert.ok(td)
    assert.equal(td.threadId, 't-th-catch')
    assert.equal(td.rpcId, 'rpc-catch')
  } finally { await plugin.stop() }
})

// ── R6#2：终态标注即时唤醒（intake 触发 + watchUnread 快扫）────────────────────
test('R6#2: 终态标注即时醒 → <1s 关线程移出队列；watchUnread 新文件快扫同效', async () => {
  const { plugin, home, cfg, logDir } = makePlugin()
  contactsB()
  const prompts = []
  plugin.edgeSessionId = 'session-pin'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-pin', cwd: cfg.workspaceRoot }] }),
    create: async () => ({ sessionId: 'session-sub' }),
    rename: async () => ({}),
    prompt: async (req) => { prompts.push(req); return { accepted: true } },
    inspect: async () => ({ events: [] }),
  }
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  const threadsFile = join(home, '.dsh', 'a2a-threads.json')
  const threadState = (tk) => {
    try { return JSON.parse(readFileSync(threadsFile, 'utf8')).threads?.[tk]?.state } catch { return undefined }
  }
  try {
    // ① intake 回调路径（数据面写入后 onInboundActivity → _scheduleInboxWake）
    recordThread('t-fast-ann', 'session-sub', 'self', DEV_A, '快收敛', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
    const ann = buildTerminalAnnotation({ state: 'aborted', reason: '对端审批结论：rejected', approvalId: 'apr-r6', outcome: 'rejected', reasonCode: 'approval_rejected', subjectHint: '快收敛' })
    writeFileSync(join(inbox, 'B-term-r6.json'), JSON.stringify({
      id: 'term-r6-1', threadId: 't-fast-ann', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: ann.subject, body: ann.body, noReply: true, ts: new Date().toISOString(),
    }))
    plugin.seenInbox = null
    const t0 = Date.now()
    plugin._scheduleInboxWake('terminal_annotation_intake')
    const closedFast = await waitUntil(() => threadState('t-fast-ann') === 'aborted', 1000, 10)
    const elapsed = Date.now() - t0
    assert.ok(closedFast, '即时唤醒秒级关线程')
    assert.ok(elapsed < 1000, `收敛耗时 <1s（实测 ${elapsed}ms；旧实现 15–18s）`)
    assert.equal(prompts.length, 0, '终态标注不触发 nudge')
    assert.ok(existsSync(join(inbox, '.processed', 'B-term-r6.json')), '标注信归档 .processed')
    const ev = readEventsAt(logDir)
    assert.ok(ev.some((e) => e.code === 'thread_terminal_annotation' && e.threadId === 't-fast-ann' && e.state === 'aborted'))
    assert.ok(ev.some((e) => e.code === 'inbox_wake' && e.reason === 'terminal_annotation_intake'), 'inbox_wake 打点')

    // ② watchUnread 1.5s 快扫路径（本地落盘新标注）：基线后再写新文件 → 发现并唤醒
    await plugin.watchUnread()
    recordThread('t-watch-ann', 'session-sub', 'self', DEV_A, '快扫收敛', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
    const ann2 = buildTerminalAnnotation({ state: 'aborted', reason: '对端审批结论：rejected', approvalId: 'apr-r6-2', outcome: 'rejected', reasonCode: 'approval_rejected', subjectHint: '快扫收敛' })
    writeFileSync(join(inbox, 'C-term-r6-2.json'), JSON.stringify({
      id: 'term-r6-2', threadId: 't-watch-ann', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: ann2.subject, body: ann2.body, noReply: true, ts: new Date().toISOString(),
    }))
    await plugin.watchUnread()
    const closedWatch = await waitUntil(() => threadState('t-watch-ann') === 'aborted', 1000, 10)
    assert.ok(closedWatch, 'watchUnread 发现新终态标注并唤醒处理')
    const ev2 = readEventsAt(logDir)
    assert.ok(ev2.some((e) => e.code === 'inbox_wake' && e.reason === 'terminal_annotation_watch'), 'watch 路径 inbox_wake 打点')
    assert.equal(prompts.length, 0, '快扫路径同样不触发 nudge')
  } finally { await plugin.stop() }
})
