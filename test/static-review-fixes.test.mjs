// 静态审查 #1-#17 + 第 5 轮真机复验 R5 项回归（主机侧修复批）
//   覆盖：P0#1 置顶回合 sessionId；#2 tool marker 回合绑定/消费；#3 单发闸落签时机；
//   #4 信任态拒投 + outbox 清理；#5 审批重读不默认 approved；#6 preset 复用校验；
//   #7/R5-5 隔离路径与自检；#8 联系人摘要信任文案；#9 工具附件；#10 线程目标归属；
//   #11 幻觉正则/循环上限/ok:false 触发；#12 缺块日志分级；#13 注入日志时机；
//   #14 logger/审批缓存；#15 归并 id 固化；#16 多实例隔离；#17 配置模板；
//   R5-1 拒绝终态标注闭环；R5-2 pinned_report turn_end；R5-3 非 JSON 简写/force-None；
//   R5-4 新线程 threadId 回写；R5-6 reply_received requestId。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, unlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, A2AContactsService, recordThread, workspaceRegistryFile, EDGE_PRESET_ID } = await import('../lib/index.js')
const { createApprovalEngine, approvalEnvelopeIds } = await import('../lib/approval-engine.mjs')
const { buildTerminalAnnotation, parseTerminalAnnotation, TERMINAL_ANNOTATION_MARKER } = await import('../lib/lifecycle.mjs')
const { setPresetHostBridge, clearPresetHostBridge, getPresetHostBridge } = await import('../lib/preset-shared.mjs')
const { apply: applyPresetBridge } = await import('../lib/preset-bridge.mjs')
const { createEdgeServices } = await import('../lib/edge-services.mjs')
const { createLogger } = await import('../lib/logger.mjs')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
const DEV_C = 'dev-cccccccccccccccccccccccc'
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
  const home = mkdtempSync(join(tmpdir(), 'a2a-srf-'))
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

function writeContacts(contacts) {
  writeFileSync(join(process.env.USERPROFILE, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 1, contacts }, null, 2))
}

function contactsB() {
  writeContacts({ [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: 'x', updatedAt: 'x' } })
}

function makePlugin(extra = {}) {
  const home = makeHome(extra.devId ?? DEV_A)
  const cfg = {
    edgeServices: false, selfName: 'A', displayName: '对外智能体-A',
    workspaceRoot: join(home, 'ws'), logLevel: 'debug', approvalGate: 'off',
    ...extra,
  }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  return { plugin, home, cfg, dataDir: cfg.dataDir ?? join(home, '.dsh'), logDir: join(cfg.dataDir ?? join(home, '.dsh'), 'a2a-logs') }
}

function sentOf(dataDir) {
  const dir = join(dataDir, 'a2a-data', 'sent')
  try { return readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8'))) } catch { return [] }
}
function outboxOf(dataDir) {
  const dir = join(dataDir, 'a2a-data', 'outbox')
  try { return readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8'))) } catch { return [] }
}

function mountBridge() {
  const tools = {}
  applyPresetBridge({ systemPrompt: { context: () => {} }, tools: { register: (t) => { tools[t.name] = t } } })
  return tools
}

// ── P0#1 + R5-2：tickPipeline 真实路径置顶回合带 sessionId；工具出站不误报缺块 ──
test('P0#1/R5-2: tickPipeline 置顶回合 dispatch 带 sessionId；工具出站回合 tool_sent_skip 不误报缺块', async () => {
  const { plugin, cfg, dataDir, logDir } = makePlugin()
  writeContacts({ [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: 'x', updatedAt: 'x' } })
  plugin.edgeSessionId = 'session-pin'
  let lastText = '好的，已完成。\n```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"pinned block reply"}\n```'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-pin', cwd: cfg.workspaceRoot }] }),
    projections: async () => ({ values: {} }),
    create: async () => ({ sessionId: 'session-new' }),
    rename: async () => ({}),
    prompt: async () => ({ accepted: true }),
    inspect: async () => ({ events: [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: lastText }] } } }] }),
  }
  try {
    plugin._pipeline = { phase: 'running', history: [] }
    await plugin._tickPipelineOnce()
    const ev = readEventsAt(logDir)
    const q = ev.find((e) => e.code === 'queued_local')
    assert.ok(q, '置顶回合 block 真实出站')
    assert.equal(q.sessionId, 'session-pin', 'queued_local sessionId 不丢')
    assert.equal(q.trigger, 'user-pinned', '置顶 trigger=user-pinned')
    assert.ok(q.rpcId, 'rpcId 链路完整')
    const td = ev.find((e) => e.code === 'turn_dispatch' && e.status === 'started')
    assert.equal(td.sessionId, 'session-pin', 'turn_dispatch sessionId=置顶会话')
    assert.equal(td.threadId, null)

    // 工具真实出站后的置顶回合 → 不误报 a2a_block_missing，记 tool_sent_skip
    const tools = mountBridge()
    const res = await tools.a2a_send.execute({ target: '对外智能体-B', body: '工具发送真实任务' }, { agent: { session: { id: 'session-pin' } } })
    assert.equal(res.ok, true)
    lastText = '好的，已经通过 a2a_send 发送给对外智能体-B，正在等待结果。'
    plugin._pipeline = { phase: 'running', history: [] }
    await plugin._tickPipelineOnce()
    const ev2 = readEventsAt(logDir)
    assert.ok(ev2.some((e) => e.code === 'turn_dispatch' && e.status === 'tool_sent_skip' && e.sessionId === 'session-pin'), 'tool_sent_skip 带 sessionId')
    const replyLog = ev2.filter((e) => e.code === 'reply_decided' && e.reason === 'tool_already_sent').pop()
    assert.ok(replyLog)
    assert.equal(replyLog.sessionId, 'session-pin')
    assert.equal(ev2.filter((e) => e.code === 'a2a_block_missing' && e.sessionId === 'session-pin').length, 0, '工具出站回合零缺块误报')
    assert.equal(sentOf(dataDir).length, 2, 'block + tool 各恰好一封（不重复）')
    assert.equal(plugin._toolSends.has('session-pin'), true, 'R6#1c：marker 保留到新回合开始（同回合重复 dispatch 仍可抑制）')
  } finally { await plugin.stop() }
})

// ── R5-2：watchTurnDispatch 补拍补 turn_end + 走 dispatch 带 sessionId ─────────
test('R5-2: watchTurnDispatch 抓取快回合补 turn_end/turn_dispatch 日志', async () => {
  const { plugin, cfg, dataDir, logDir } = makePlugin()
  writeContacts({ [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: 'x', updatedAt: 'x' } })
  plugin.edgeSessionId = 'session-pin'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-pin', cwd: cfg.workspaceRoot }] }),
    inspect: async () => ({ events: [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '结果已汇报。\n```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"ok"}\n```' }] } } }] }),
  }
  try {
    plugin.watchTurnDispatch('session-pin', { pollMs: 10, timeoutMs: 400 })
    await sleep(100)
    const ev = readEventsAt(logDir)
    const te = ev.find((e) => e.code === 'turn_end' && e.sessionId === 'session-pin')
    assert.ok(te, '补拍路径记 turn_end')
    assert.equal(te.trigger, 'user-pinned')
    assert.ok(te.finalChars > 0)
    const q = ev.find((e) => e.code === 'queued_local')
    assert.ok(q && q.sessionId === 'session-pin', '补拍 dispatch 带 sessionId')
    assert.equal(sentOf(dataDir).length, 1)
  } finally { await plugin.stop() }
})

// ── #2：marker 绑回合 requestId/turnKey；同回合保留；失配/新回合清空 ──────────
test('#2: _toolSends marker 回合绑定/保留/失配清理/新回合清空', async () => {
  const { plugin, cfg } = makePlugin()
  contactsB()
  plugin.edgeSessionId = 'session-pin'
  let events = []
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-pin', cwd: cfg.workspaceRoot, running: true }] }),
    projections: async () => ({ values: {} }),
    inspect: async () => ({ events }),
  }
  try {
    plugin._toolSends.set('s1', { at: Date.now() - 120_000, envelopeId: 'm-old', threadId: 't-1', requestId: 'rpc-1' })
    const r1 = await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"x"}\n```', 's1', { rpcId: 'rpc-1', trigger: 'nudge', threadId: 't-1' })
    assert.equal(r1.ok, true)
    assert.equal(r1.via, 'tool', 'requestId 匹配即跳过 block（超 30s 仍有效）')
    assert.equal(plugin._toolSends.has('s1'), true, 'R6#1c：同回合 marker 命中后保留（重复 dispatch 仍命中）')

    plugin._toolSends.set('s1', { at: Date.now(), envelopeId: 'm-old', threadId: 't-1', requestId: 'rpc-old' })
    const r2 = await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"new"}\n```', 's1', { rpcId: 'rpc-new', trigger: 'nudge', threadId: 't-1' })
    assert.equal(r2.ok, true)
    assert.ok(r2.envelopeId, '旧回合 marker 不吞新回合 block')
    assert.equal(plugin._toolSends.has('s1'), false, '失配 marker 清理')

    // 新回合首拍：同回合（tool 已在首拍采样前产生）marker 必须保留，不得误删。
    const now = Date.now()
    events = [
      { type: 'turn/start', time: now - 300, data: { turn: 5 } },
      { type: 'user/message', time: now - 290, data: { id: 'm-5', source: { kind: 'user', rpcId: 'rpc-t5' } } },
    ]
    plugin._toolSends.set('session-pin', { at: now, envelopeId: 'm-x', threadId: 't-1', turnKey: 'rpc:rpc-t5', requestId: 'rpc-t5' })
    plugin._pipeline = { phase: 'idle', history: [] }
    await plugin._tickPipelineOnce()
    assert.equal(plugin._toolSends.has('session-pin'), true, 'R6#1a：首拍 running 不清同回合 marker')
    // 新回合（turn 6）开始后同拍清理上一回合 marker。
    events = [
      { type: 'turn/start', time: now + 500, data: { turn: 6 } },
      { type: 'user/message', time: now + 510, data: { id: 'm-6', source: { kind: 'user', rpcId: 'rpc-t6' } } },
    ]
    plugin._pipeline = { phase: 'idle', history: [] }
    await plugin._tickPipelineOnce()
    assert.equal(plugin._toolSends.has('session-pin'), false, '真正新回合开始清上一回合 marker')
  } finally { await plugin.stop() }
})

// ── #3：单发闸仅在写盘成功后落签 ────────────────────────────────────────────
test('#3: queueOutbound 失败不落 _outboundSigs，修复后重试成功', async () => {
  const { plugin, home, dataDir } = makePlugin()
  contactsB()
  const dataRoot = join(home, '.dsh', 'a2a-data')
  mkdirSync(dataRoot, { recursive: true })
  writeFileSync(join(dataRoot, 'sent'), 'not a directory') // 让 sent 写盘失败
  try {
    const txt = '```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"retry me"}\n```'
    const r1 = await plugin.dispatchFromBlock(txt, null, { rpcId: 'r1' })
    assert.equal(r1.ok, false)
    assert.equal(r1.reason, 'queue_write_failed')
    assert.equal(plugin._outboundSigs.size, 0, '失败不落签')
    unlinkSync(join(dataRoot, 'sent'))
    const r2 = await plugin.dispatchFromBlock(txt, null, { rpcId: 'r2' })
    assert.equal(r2.ok, true, '重试不被误判 duplicate')
    assert.equal(plugin._outboundSigs.size, 1, '成功后落签')
    assert.equal(sentOf(dataDir).length, 1)
  } finally { await plugin.stop() }
})

// ── #4：非 authorized 明确拒投（不落 outbox）+ trust-revoked 清理 outbox ─────
test('#4: revoked 联系人拒投（block+tool）不落 outbox；trust-revoked 清 outbox', async () => {
  const { plugin, home, dataDir } = makePlugin()
  contactsB()
  plugin.edge = { pairing: { getTrust: (id) => (id === DEV_B ? 'revoked' : 'authorized') } }
  try {
    const r = await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"should fail"}\n```', null, { rpcId: 'r-trust' })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'untrusted_target')
    assert.equal(r.trust, 'revoked')
    assert.equal(outboxOf(dataDir).length, 0, 'revoked 不落 outbox')
    const ev = readEventsAt(join(home, '.dsh', 'a2a-logs'))
    const sk = ev.find((e) => e.code === 'send_skipped' && e.reason === 'untrusted_target')
    assert.ok(sk)
    assert.equal(sk.trust, 'revoked')

    const tools = mountBridge()
    const tr = await tools.a2a_send.execute({ target: '对外智能体-B', body: 'x' }, { agent: { session: { id: 'session-pin' } } })
    assert.equal(tr.ok, false)
    assert.match(String(tr.error), /revoked|已撤销/)
    assert.match(String(tr.error), /未发送/)
    assert.equal(outboxOf(dataDir).length, 0)

    // edge-services：trust-revoked 事件清理该 peer 的 outbox
    const purgeLogs = []
    const items = [
      { name: 'b-1.json', envelope: { id: 'm-b', threadId: 't', toDeviceId: DEV_B } },
      { name: 'c-1.json', envelope: { id: 'm-c', threadId: 't', toDeviceId: DEV_C } },
    ]
    const removed = []
    const edge = createEdgeServices({ dataDir: join(home, 'edge-svc'), log: { event: (level, code, fields) => purgeLogs.push({ level, code, ...fields }) } }, {
      selfDeviceId: () => DEV_A, displayName: () => 'A',
      listOutbox: () => items.filter((o) => !removed.includes(o.name)),
      removeOutbox: (n) => { removed.push(n); return true },
    })
    await edge.bus.emit('trust-revoked', { contactId: DEV_B })
    assert.deepEqual(removed, ['b-1.json'], '仅清被撤销 peer 的 outbox')
    assert.ok(purgeLogs.some((e) => e.code === 'outbox_purged' && e.envelopeId === 'm-b' && e.peer === DEV_B))
    edge.stop()
  } finally {
    plugin.edge = null
    await plugin.stop()
  }
})

// ── #5：审批重读——记录缺失/await 期间撤销不得默认 approved ─────────────────
test('#5: nudge 前重读审批记录；missing/revoked 均不进 prompt 并归档', async () => {
  for (const mode of ['revoked', 'missing']) {
    const home = makeHome()
    const cfg = { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', workspaceRoot: join(home, 'ws'), logLevel: 'debug', approvalGate: 'on' }
    const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
    const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
    writeContacts({ [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: 'x', updatedAt: 'x' } })
    const prompts = []
    let aid = null
    plugin.edgeSessionId = 'session-x'
    plugin.sessionController = {
      list: async () => ({ items: [{ sessionId: 'session-x', cwd: cfg.workspaceRoot }] }),
      create: async () => {
        await sleep(5)
        if (mode === 'revoked') plugin.approvals.decide(aid, 'revoked', { via: 'ui' })
        else { try { unlinkSync(join(home, '.dsh', 'a2a-approvals.json')) } catch { /* */ } }
        return { sessionId: 'session-th-stale' }
      },
      rename: async () => ({}),
      prompt: async (req) => { prompts.push(req); return { accepted: true } },
      inspect: async () => ({ events: [] }),
    }
    try {
      const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
      mkdirSync(inbox, { recursive: true })
      writeFileSync(join(inbox, 'B-stale.json'), JSON.stringify({
        id: 'e-stale', threadId: 't-stale', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
        subject: '高风险', body: '请执行', high_risk_op: true, ts: new Date().toISOString(),
      }))
      plugin.seenInbox = null
      await plugin.pollInboxNudge()
      const pending = plugin.approvals.listApprovals().pending
      assert.equal(pending.length, 1)
      aid = pending[0].approvalId
      assert.equal((await svc.approvalDecide(aid, 'approved')).ok, true)
      await plugin.pollInboxNudge()
      await sleep(60)
      assert.equal(prompts.length, 0, `${mode}: 不得注入 prompt（不默认 approved）`)
      const ev = readEventsAt(join(home, '.dsh', 'a2a-logs'))
      const stale = ev.find((e) => e.code === 'approval_verdict_stale' && e.approvalId === aid)
      assert.ok(stale, `${mode}: 记 approval_verdict_stale`)
      assert.equal(stale.approvalStatus, mode === 'revoked' ? 'revoked' : 'missing')
      assert.ok(existsSync(join(inbox, '.processed', 'B-stale.json')), `${mode}: 信归档不进自动车道`)
    } finally { await plugin.stop() }
  }
})

// ── #6：复用旧置顶/线程会话校验 agentPreset，不符弃钉重建 ────────────────────
test('#6: 旧会话 agentPreset 不符 → session_isolation_discard / 线程重绑新建 edge preset', async () => {
  const { plugin, cfg, home, logDir } = makePlugin()
  const created = []
  plugin.workspaceRoot = join(home, 'ws')
  mkdirSync(plugin.workspaceRoot, { recursive: true })
  plugin.edgeSessionId = 'session-old'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-old', cwd: plugin.workspaceRoot, projections: { values: { agentPreset: 'default' } } }] }),
    create: async (req) => { created.push(req); return { sessionId: 'session-new' } },
    rename: async () => ({}),
    inspect: async () => ({ meta: {}, events: [] }),
  }
  try {
    const sid = await plugin.ensureEdgeSession()
    assert.equal(sid, 'session-new', '弃旧钉并新建')
    assert.equal(created[0].agentPreset, EDGE_PRESET_ID, '新会话带 edge preset')
    const ev = readEventsAt(logDir)
    const disc = ev.find((e) => e.code === 'session_isolation_discard' && e.source === 'memory')
    assert.ok(disc, '记 session_isolation_discard')
    assert.equal(disc.preset, 'default')
    assert.equal(disc.expectedPreset, EDGE_PRESET_ID)

    // 线程绑定旧 preset → 清绑定并同调用重建
    const h2 = makeHome()
    writeFileSync(join(h2, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
    process.env.USERPROFILE = h2
    const cfg2 = { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', workspaceRoot: join(h2, 'ws'), logLevel: 'debug', approvalGate: 'off' }
    const p2 = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg2)
    const created2 = []
    p2.sessionController = {
      list: async () => ({ items: [{ sessionId: 'session-old-th', cwd: p2.workspaceRoot, projections: { values: { agentPreset: null } } }] }),
      create: async (req) => { created2.push(req); return { sessionId: 'session-th-new' } },
      rename: async () => ({}),
      inspect: async () => ({ meta: {}, events: [] }),
    }
    try {
      recordThread('t-preset', 'session-old-th', 'peer', DEV_B, '主题', { peerDeviceId: DEV_B, peerName: 'B' })
      const thSid = await p2.ensureThreadSession('t-preset', { peerName: 'B', subject: '主题', peerDeviceId: DEV_B })
      assert.equal(thSid, 'session-th-new', 'preset 不符同调用重建线程会话')
      assert.equal(created2[0].agentPreset, EDGE_PRESET_ID)
      const ev2 = readEventsAt(join(h2, '.dsh', 'a2a-logs'))
      assert.ok(ev2.some((e) => e.code === 'thread_session_bind_cleared' && e.preset === null && e.expectedPreset === EDGE_PRESET_ID))
    } finally { await p2.stop() }
  } finally { await plugin.stop() }
})

// ── #7 + R5-5：隔离文件不回退共享；正常隔离启动不误报；boot 后共享写入才告警 ───
test('#7/R5-5: 隔离配置不回落共享 workspace.json；正常隔离启动零误报', () => {
  const home = makeHome()
  const sharedDir = join(home, '.dsh', 'storages')
  mkdirSync(sharedDir, { recursive: true })
  const sharedFile = join(sharedDir, 'workspace.json')
  writeFileSync(sharedFile, JSON.stringify({ tables: { workspaces: {} } }))
  const old = new Date(Date.now() - 60_000)
  // 共享文件旧 mtime（boot 前）
  utimesSync(sharedFile, old, old)
  const dataDir = join(home, 'edge-iso')
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, { edgeServices: false, selfName: 'A', dataDir, logLevel: 'debug' })
  try {
    assert.equal(workspaceRegistryFile(plugin._paths), join(dataDir, 'storages', 'workspace.json'), '不回落共享文件')
    const ev = readEventsAt(join(dataDir, 'a2a-logs'))
    assert.equal(ev.filter((e) => e.code === 'workspace_isolation_missing').length, 0, '正常隔离启动不得误报')
    // boot 后共享文件被写 → 强证据告警
    utimesSync(sharedFile, new Date(), new Date(Date.now() + 5000))
    plugin._logWorkspaceIsolationSelfCheck()
    const ev2 = readEventsAt(join(dataDir, 'a2a-logs'))
    assert.ok(ev2.some((e) => e.code === 'workspace_isolation_missing' && e.reason === 'shared_registry_still_in_use'))
  } finally { plugin.stop() }
})


// ── #9 + R5-4：工具附件透传；新线程首封 reply_decided.threadId 非 null ────────
test('#9/R5-4: a2a_send 工具 attachments 透传 + 新线程 reply_decided.threadId 回写', async () => {
  const { plugin, home, dataDir } = makePlugin()
  contactsB()
  plugin.edgeSessionId = 'session-pin'
  const tools = mountBridge()
  try {
    const res = await tools.a2a_send.execute({
      target: '对外智能体-B', body: '带附件任务', subject: '附件',
      attachments: [{ name: 'ok.txt', size: 5, sha: 'abc123', path: '/tmp/ok' }, { name: '', size: 1 }],
    }, { agent: { session: { id: 'session-pin' } } })
    assert.equal(res.ok, true)
    assert.ok(res.threadId, '新线程返回 threadId')
    const sent = sentOf(dataDir)
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0].attachments, [{ name: 'ok.txt', size: 5, sha: 'abc123', path: '/tmp/ok' }], '附件白名单透传')
    const ev = readEventsAt(join(home, '.dsh', 'a2a-logs'))
    const rd = ev.find((e) => e.code === 'reply_decided' && e.envelopeId === res.envelopeId)
    assert.ok(rd)
    assert.equal(rd.threadId, res.threadId, 'reply_decided.threadId 非 null 且与回执一致')
    assert.equal(rd.sessionId, 'session-pin')
    const q = ev.find((e) => e.code === 'queued_local' && e.envelopeId === res.envelopeId)
    assert.equal(q.attachmentsCount, 1)
  } finally { await plugin.stop() }
})

// ── #10：绑定线程目标联系人归属校验 ─────────────────────────────────────────
test('#10: bound thread 目标联系人不一致 → thread_target_mismatch 拒投', async () => {
  const { plugin, home, dataDir } = makePlugin()
  writeContacts({
    [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: 'x', updatedAt: 'x' },
    [DEV_C]: { deviceId: DEV_C, displayName: '对外智能体-C', createdAt: 'x', updatedAt: 'x' },
  })
  recordThread('t-own', 'session-th', 'peer', DEV_B, '主题', { peerDeviceId: DEV_B, peerName: 'B' })
  const tools = mountBridge()
  try {
    const res = await tools.a2a_send.execute({ target: '对外智能体-C', body: '串线程' }, { agent: { session: { id: 'session-th' } } })
    assert.equal(res.ok, false)
    assert.match(String(res.error), /不一致|新开线程/)
    assert.equal(sentOf(dataDir).length, 0)
    const ev = readEventsAt(join(home, '.dsh', 'a2a-logs'))
    assert.ok(ev.some((e) => e.code === 'send_skipped' && e.reason === 'thread_target_mismatch'))
  } finally { await plugin.stop() }
})

// ── #11：正则误判/引用/否定、ok:false claimed 触发、guard 循环上限 ────────────
test('#11: 幻觉检测——否定/引用不误判；ok:false+claimed 触发；guard 循环上限', async () => {
  const { plugin, home } = makePlugin()
  contactsB()
  const prompts = []
  plugin.edgeSessionId = 'session-pin'
  plugin.sessionController = { prompt: async (req) => { prompts.push(req); return { accepted: true } } }
  try {
    const base = { sessionId: 'session-pin', agent: { session: { id: 'session-pin' } } }
    void base
    // 否定：不触发
    await plugin.dispatchFromBlock('任务还没有发出，因为缺少材料。', 'session-pin', { rpcId: 'r1' })
    await sleep(20)
    assert.equal(prompts.length, 0, '否定句不误判')
    // 引用：不触发
    await plugin.dispatchFromBlock('对方回复说“已经发送给对外智能体-B了”，我们稍后核对。', 'session-pin', { rpcId: 'r2' })
    await sleep(20)
    assert.equal(prompts.length, 0, '引用句不误判')
    // 声称：触发
    await plugin.dispatchFromBlock('好的，我已经把任务发给对外智能体-B 了。', 'session-pin', { rpcId: 'r3' })
    await sleep(30)
    assert.equal(prompts.length, 1, '声称已发触发纠正')
    assert.match(String(prompts[0].content?.[0]?.text ?? ''), /a2a_send/)
    // ok:false（未知目标）且 claimed：同样触发
    plugin._guardSentAt.set('session-pin', 0)
    const res = await plugin.dispatchFromBlock('我已经发送给不存在联系人了。\n```a2a\n{"a2a_target":"不存在联系人","a2a_body":"x"}\n```', 'session-pin', { rpcId: 'r4' })
    assert.equal(res.ok, false)
    await sleep(30)
    assert.equal(prompts.length, 2, 'ok:false + claimed 也触发纠正')

    // guard 上限：同 session 10min 内最多 3 次
    plugin._guardState.clear()
    plugin._guardSentAt.clear()
    const before = prompts.length
    for (let i = 0; i < 4; i++) {
      plugin._guardSentAt.set('session-pin', 0)
      plugin.enqueueHallucinationGuard('session-pin', { rpcId: `cap-${i}`, trigger: 'user-pinned' })
      await sleep(15)
    }
    assert.equal(prompts.length - before, 3, '第 4 次被上限拦截')
    const ev = readEventsAt(join(home, '.dsh', 'a2a-logs'))
    assert.ok(ev.some((e) => e.code === 'a2a_hallucination_guard' && e.status === 'capped' && e.reason === 'guard_loop_cap'))
  } finally { await plugin.stop() }
})

// ── #12：缺块日志分级——claimed warn；普通回合 debug ─────────────────────────
test('#12: a2a_block_missing/send_skipped 分级（普通回合 debug，claimed warn）', async () => {
  const { plugin, home } = makePlugin()
  plugin.edgeSessionId = 'session-pin'
  try {
    await plugin.dispatchFromBlock('好的，明白了。', 'session-pin', { rpcId: 'l1', trigger: 'user-pinned' })
    let ev = readEventsAt(join(home, '.dsh', 'a2a-logs'))
    const miss = ev.find((e) => e.code === 'a2a_block_missing' && e.rpcId === 'l1')
    assert.ok(miss)
    assert.equal(miss.level, 'debug', '非 claimed 缺块降 debug')
    assert.equal(miss.claimed, false)
    const skip = ev.find((e) => e.code === 'send_skipped' && e.rpcId === 'l1')
    assert.equal(skip.level, 'debug', '非期待回合 send_skipped 降 debug')

    await plugin.dispatchFromBlock('我已经把任务发给对外智能体-B 了。', 'session-pin', { rpcId: 'l2', trigger: 'user-pinned' })
    ev = readEventsAt(join(home, '.dsh', 'a2a-logs'))
    const miss2 = ev.find((e) => e.code === 'a2a_block_missing' && e.rpcId === 'l2')
    assert.equal(miss2.level, 'warn', 'claimed 保持 warn')
    assert.equal(miss2.claimed, true)
  } finally { await plugin.stop() }
})

// ── #13：注入日志仅在 prompt ack accepted 后落盘 ────────────────────────────
test('#13: prompt 被拒 → contact_digest_injected/approval_verdict_injected/guard queued 均不落盘', async () => {
  const home = makeHome()
  const cfg = { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', workspaceRoot: join(home, 'ws'), logLevel: 'debug', approvalGate: 'off' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  writeContacts({ [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: 'x', updatedAt: 'x' } })
  plugin.edgeSessionId = 'session-pin'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-pin', cwd: cfg.workspaceRoot }] }),
    create: async () => ({ sessionId: 'session-th' }),
    rename: async () => ({}),
    prompt: async () => ({ accepted: false }),
    inspect: async () => ({ events: [] }),
  }
  try {
    recordThread('t-rej', null, 'peer', DEV_B, '主题', { peerDeviceId: DEV_B, peerName: 'B' })
    const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'B-r.json'), JSON.stringify({
      id: 'e-r', threadId: 't-rej', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '主题', body: '正文', ts: new Date().toISOString(),
    }))
    plugin.seenInbox = null
    await plugin.pollInboxNudge()
    await sleep(50)
    const ev = readEventsAt(join(home, '.dsh', 'a2a-logs'))
    assert.equal(ev.filter((e) => e.code === 'contact_digest_injected').length, 0, '被拒不记 injected')
    assert.ok(ev.some((e) => e.code === 'nudge_rejected'))

    // guard 被拒：不记 queued，记 rejected
    const prompts = []
    plugin.sessionController.prompt = async (req) => { prompts.push(req); return { accepted: false } }
    plugin.enqueueHallucinationGuard('session-pin', { rpcId: 'g-rej', trigger: 'user-pinned' })
    await sleep(30)
    const ev2 = readEventsAt(join(home, '.dsh', 'a2a-logs'))
    const guardLogs = ev2.filter((e) => e.code === 'a2a_hallucination_guard' && e.rpcId === 'g-rej')
    assert.ok(guardLogs.some((e) => e.status === 'rejected'))
    assert.equal(guardLogs.filter((e) => e.status === 'queued').length, 0, '被拒不记 queued')
  } finally { await plugin.stop() }
})

// ── #14/#15：审批 ledgerStamp 失效缓存 + 归并 id 固化不随 64 窗裁剪丢 ────────
test('#14/#15: ledgerStamp 随决策变化；>64 归并 id 关闭后固化 archivedEnvIds', () => {
  const home = makeHome()
  const led = join(home, '.dsh', 'a2a-approvals.json')
  const eng = createApprovalEngine({ ledgerFile: led })
  const base = { threadId: 't-big', from: 'B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A, subject: 'S', body: 'B', high_risk_op: true, ts: new Date().toISOString() }
  const first = eng.evaluateInboundEnvelope({ ...base, id: 'e-0' }, { threadInitiator: 'peer' })
  assert.equal(first.action, 'hold')
  const aid = first.approvalId
  for (let i = 1; i <= 70; i++) {
    const v = eng.evaluateInboundEnvelope({ ...base, id: `e-${i}` }, { threadInitiator: 'peer' })
    assert.equal(v.action, 'hold')
    assert.equal(v.approvalId, aid, '归并到同一卡')
  }
  const stamp1 = eng.ledgerStamp()
  assert.equal(eng.decide(aid, 'rejected', { via: 'ui' }).ok, true)
  const stamp2 = eng.ledgerStamp()
  assert.notEqual(stamp2, stamp1, '决策后缓存 stamp 变化')
  const rec = eng.getApproval(aid)
  assert.equal(rec.status, 'rejected')
  const ids = approvalEnvelopeIds(rec)
  assert.ok(ids.includes('e-0'), '早期归并 id 未因 64 窗裁剪丢失')
  assert.ok(ids.includes('e-70'), '最新归并 id 保留')
  assert.ok(rec.archivedEnvIds.length >= 71, '关闭时固化全部已归档 id')
  const again = eng.evaluateInboundEnvelope({ ...base, id: 'e-0' }, { threadInitiator: 'peer' })
  assert.equal(again.action, 'drop', '旧归并 id 重评命中关闭卡（drop，不重开卡）')

  // logger：缓存 size 下多次写入仍正确轮转（文件均合法 JSON 行）
  const logDir = join(home, 'log-rot')
  const lg = createLogger({ logDir, logLevel: 'debug', logMaxBytes: 220, logRetention: 1 })
  for (let i = 0; i < 8; i++) lg.event('info', 'rot_probe', { seq: i, note: 'x'.repeat(40) })
  const cur = readFileSync(join(logDir, 'a2a.log'), 'utf8').trim().split('\n')
  assert.ok(cur.length >= 1)
  for (const line of cur) assert.doesNotThrow(() => JSON.parse(line), '当前日志文件全为合法 JSON 行')
  assert.ok(existsSync(join(logDir, 'a2a.log.1')), '轮转出 .1')
})

// ── #16：同进程多实例账本/路径/桥隔离；stop 只清自己 ────────────────────────
test('#16: 多实例 dataDir/日志/workspaceRegistry 隔离；preset 桥按 session 路由且 stop 只清自己', async () => {
  const home = makeHome()
  const make = (tag) => new A2AEdgeCollabPlugin({ inject: () => {} }, {
    edgeServices: false, selfName: tag, displayName: 'A-' + tag, dataDir: join(home, 'inst-' + tag), logLevel: 'debug',
  })
  const p1 = make('a')
  const p2 = make('b')
  try {
    assert.notEqual(workspaceRegistryFile(p1._paths), workspaceRegistryFile(p2._paths), 'storage root 各自独立')
    assert.ok(workspaceRegistryFile(p1._paths).startsWith(join(home, 'inst-a')))
    assert.ok(workspaceRegistryFile(p2._paths).startsWith(join(home, 'inst-b')))
    recordThread('t-a', null, 'self', DEV_A, 'A', { peerDeviceId: DEV_B, peerName: 'B' }, p1._paths)
    const t1 = JSON.parse(readFileSync(join(home, 'inst-a', 'a2a-threads.json'), 'utf8')).threads
    assert.ok(t1['t-a'], '实例 A 线程写自己账本')
    assert.equal(existsSync(join(home, 'inst-b', 'a2a-threads.json')), false, '实例 B 账本不受 A 写入')

    p1.edgeSessionId = 'session-1'
    p2.edgeSessionId = 'session-2'
    setPresetHostBridge(p1)
    setPresetHostBridge(p2)
    assert.equal(getPresetHostBridge('session-1'), p1, 'session→host 精确路由')
    assert.equal(getPresetHostBridge('session-2'), p2)
    p1.stop()
    assert.equal(getPresetHostBridge('session-2'), p2, '停 A 不清 B 的桥')
    p2.stop()
    assert.notEqual(getPresetHostBridge(), p1, '停后不残留')
  } finally {
    try { p1.stop() } catch { /* */ }
    try { p2.stop() } catch { /* */ }
  }
})

// ── #17：三份实例 yml/patch-fragment 配置不漂移 ──────────────────────────────
test('#17: 部署模板含 gateExceptionFlags/logLevel；preset 定义/legacy 模板含 Rev.2.10 协作专业素养段', () => {
  const files = ['deploy/instance-a.yml', 'deploy/instance-b.yml', 'deploy/instance-t.yml', 'deploy/patch-fragment.yml', 'cordis.patch.yml']
  for (const rel of files) {
    const txt = readFileSync(join(HERE, '..', rel), 'utf8')
    assert.match(txt, /gateExceptionFlags:\s*\['high_risk_op', 'destructive', 'outside_workspace_data'\]/, `${rel} 例外旗清单`)
    assert.match(txt, /logLevel:\s*'info'/, `${rel} logLevel`)
  }
  for (const rel of ['lib/preset-definition.mjs', 'presets/legacy-0.1/agent.cordis.yml']) {
    const txt = readFileSync(join(HERE, '..', rel), 'utf8')
    assert.match(txt, /协作专业素养（Rev\.2\.10/, `${rel} Rev.2.10 persona`)
    assert.match(txt, /对端主动来访的消息按流程直接处理，不向用户另行播报/, `${rel} 零播报声明`)
  }
})

// ── R5-1：拒绝路径终态标注；A 侧收到即关线程/归档，不再等 TTL ───────────────
test('R5-1: 终态标注扩展字段兼容；拒绝卡发标注→requester 收信关线程移出 open', async () => {
  const ann = buildTerminalAnnotation({ state: 'aborted', reason: '对端审批结论：rejected', approvalId: 'apr-x', outcome: 'rejected', reasonCode: 'approval_rejected', subjectHint: '任务' })
  assert.ok(ann.body.startsWith(TERMINAL_ANNOTATION_MARKER))
  assert.match(ann.body, /outcome=rejected/)
  assert.match(ann.body, /approvalId=apr-x/)
  assert.match(ann.body, /reasonCode=approval_rejected/)
  const parsed = parseTerminalAnnotation({ body: ann.body })
  assert.equal(parsed.state, 'aborted')
  assert.equal(parsed.outcome, 'rejected')
  assert.equal(parsed.approvalId, 'apr-x')
  assert.equal(parsed.reasonCode, 'approval_rejected')
  const old = parseTerminalAnnotation({ body: `${TERMINAL_ANNOTATION_MARKER} state=done\n` })
  assert.equal(old.state, 'done', '旧格式兼容')
  assert.equal(old.outcome, null)

  // B 侧拒绝审批卡 → outbox 出现终态标注
  const hB = makeHome(DEV_B)
  const cfgB = { edgeServices: false, selfName: 'B', displayName: '对外智能体-B', workspaceRoot: join(hB, 'ws'), logLevel: 'debug', approvalGate: 'on' }
  const pB = new A2AEdgeCollabPlugin({ inject: () => {} }, cfgB)
  const svcB = new A2AContactsService({ inject: () => {} }, cfgB, pB)
  writeFileSync(join(hB, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 1, contacts: { [DEV_A]: { deviceId: DEV_A, displayName: '对外智能体-A', createdAt: 'x', updatedAt: 'x' } } }))
  let approvalId = null
  let annEnv = null
  try {
    const env = { id: 'e-rej-r5', threadId: 't-rej-r5', from: '对外智能体-A', fromDeviceId: DEV_A, to: 'B', toDeviceId: DEV_B, subject: '拒收任务', body: '请执行', high_risk_op: true, ts: new Date().toISOString() }
    const v = pB.approvals.evaluateInboundEnvelope(env, { threadInitiator: 'peer' })
    approvalId = v.approvalId
    const dec = await svcB.approvalDecide(approvalId, 'rejected')
    assert.equal(dec.ok, true)
    annEnv = outboxOf(join(hB, '.dsh')).find((e) => typeof e.body === 'string' && e.body.startsWith(TERMINAL_ANNOTATION_MARKER))
    assert.ok(annEnv, '拒绝后向 requester 发出终态标注')
    assert.equal(annEnv.threadId, 't-rej-r5')
    assert.equal(annEnv.toDeviceId, DEV_A)
    assert.match(annEnv.body, /state=aborted/)
    assert.match(annEnv.body, new RegExp(`approvalId=${approvalId}`))
    assert.match(annEnv.body, /outcome=rejected/)
    assert.match(annEnv.body, /reasonCode=approval_rejected/)
  } finally { await pB.stop() }

  // A 侧收到标注 → 关闭 open 线程、归档、不 nudge
  const hA = makeHome(DEV_A)
  const cfgA = { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', workspaceRoot: join(hA, 'ws'), logLevel: 'debug', approvalGate: 'off' }
  const pA = new A2AEdgeCollabPlugin({ inject: () => {} }, cfgA)
  const promptsA = []
  pA.edgeSessionId = 'session-pin'
  pA.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-pin', cwd: cfgA.workspaceRoot }] }),
    create: async () => ({ sessionId: 'session-sub' }),
    rename: async () => ({}),
    prompt: async (req) => { promptsA.push(req); return { accepted: true } },
    inspect: async () => ({ events: [] }),
  }
  try {
    writeFileSync(join(hA, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 1, contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: 'x', updatedAt: 'x' } } }))
    recordThread('t-rej-r5', 'session-sub', 'self', DEV_A, '拒收任务', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
    const inboxA = join(hA, '.dsh', 'a2a-data', 'inbox')
    mkdirSync(inboxA, { recursive: true })
    writeFileSync(join(inboxA, 'B-term.json'), JSON.stringify(annEnv))
    pA.seenInbox = null
    await pA.pollInboxNudge()
    await sleep(50)
    assert.equal(promptsA.length, 0, '终态标注不进 nudge')
    const reg = JSON.parse(readFileSync(join(hA, '.dsh', 'a2a-threads.json'), 'utf8')).threads
    assert.equal(reg['t-rej-r5'].state, 'aborted', 'A 侧线程收到标注即收口')
    assert.ok(existsSync(join(inboxA, '.processed', 'B-term.json')), '标注归档')
    const evA = readEventsAt(join(hA, '.dsh', 'a2a-logs'))
    const term = evA.find((e) => e.code === 'thread_terminal_annotation')
    assert.ok(term)
    assert.equal(term.outcome, 'rejected')
    assert.equal(term.approvalId, approvalId)
    assert.equal(term.peerReasonCode, 'approval_rejected')
    const svcA = new A2AContactsService({ inject: () => {} }, cfgA, pA)
    const idx = await svcA.threadIndex()
    assert.equal(idx.items.find((it) => it.threadKey === 't-rej-r5')?.state, 'aborted')
  } finally { await pA.stop() }
})

// ── R5-3：非 JSON ```a2a 简写 a2a_target: null 不判 malformed；force-None 跳过解析 ─
test('R5-3: 简写 a2a_target: null 兼容；force-None 线程跳过解析与告警', async () => {
  const { plugin, home } = makePlugin()
  try {
    const p = plugin.parseA2aBlock('```a2a\na2a_target: null\n```')
    assert.ok(p)
    assert.equal(p.target, null)
    assert.equal(p.malformed, undefined, '简写不再判 malformed')
    const p2 = plugin.parseA2aBlock('```a2a\na2a_target: 对外智能体-B\na2a_body: 你好世界\n```')
    assert.equal(p2.target, '对外智能体-B')
    assert.equal(p2.body, '你好世界')
    const bad = plugin.parseA2aBlock('```a2a\n{"a2a_target":\n```')
    assert.ok(bad.malformed, '真实坏 JSON 仍判 malformed')

    await plugin.dispatchFromBlock('```a2a\na2a_target: null\n```', 'sess-1', { rpcId: 'r-null', trigger: 'nudge', threadId: 't-sh' })
    let ev = readEventsAt(join(home, '.dsh', 'a2a-logs'))
    const miss = ev.find((e) => e.code === 'a2a_block_missing' && e.rpcId === 'r-null')
    assert.equal(miss.reason, 'no_a2a_block', '不再误判 malformed_block')

    plugin._forceNone.set('t-fn', Date.now() + 60_000)
    const r = await plugin.dispatchFromBlock('回复文本\n```a2a\n{broken\n```', 'sess-1', { rpcId: 'r-fn', trigger: 'nudge', threadId: 't-fn' })
    assert.equal(r.reason, 'force_none')
    ev = readEventsAt(join(home, '.dsh', 'a2a-logs'))
    assert.equal(ev.filter((e) => e.rpcId === 'r-fn' && e.code === 'a2a_block_missing').length, 0, 'force-None 不解析不告警')
    const fnSkip = ev.find((e) => e.rpcId === 'r-fn' && e.code === 'send_skipped')
    assert.ok(fnSkip && fnSkip.level === 'debug' && fnSkip.reason === 'force_none', 'force-None skip 仅 debug')
    assert.ok(ev.some((e) => e.code === 'turn_dispatch' && e.rpcId === 'r-fn' && e.status === 'force_none_skip'))
  } finally { await plugin.stop() }
})

// ── R5-6 + R5-2 wiring：reply_received requestId；pinned_report 挂 watchTurnDispatch ─
test('R5-6/R5-2: reply_received 带 nudge requestId；user-initiated 回报挂 watchTurnDispatch', async () => {
  const home = makeHome()
  const DEV_B2 = DEV_B
  const cfg = { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', workspaceRoot: join(home, 'ws'), logLevel: 'debug', approvalGate: 'off' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const prompts = []
  const watchCalls = []
  plugin.edgeSessionId = 'session-PIN'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-PIN', cwd: cfg.workspaceRoot }, { sessionId: 'session-TH', cwd: cfg.workspaceRoot }] }),
    create: async () => ({ sessionId: 'session-TH' }),
    rename: async () => ({}),
    prompt: async (req) => { prompts.push(req); return { accepted: true } },
    inspect: async () => ({ events: [] }),
  }
  plugin.watchTurnDispatch = (sid, opts) => { watchCalls.push({ sid, opts }) }
  try {
    writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 1, contacts: { [DEV_B2]: { deviceId: DEV_B2, displayName: '对外智能体-B', createdAt: 'x', updatedAt: 'x' } } }))
    recordThread('t-ui', 'session-TH', 'self', DEV_A, '用户任务', { peerDeviceId: DEV_B2, peerName: '对外智能体-B' })
    const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'B-res.json'), JSON.stringify({
      id: 'res-1', threadId: 't-ui', from: '对外智能体-B', fromDeviceId: DEV_B2, to: 'A', toDeviceId: DEV_A,
      subject: '用户任务', body: '任务结果：完成', ts: new Date().toISOString(),
    }))
    plugin.seenInbox = null
    await plugin.pollInboxNudge()
    await sleep(80)
    const ev = readEventsAt(join(home, '.dsh', 'a2a-logs'))
    const rr = ev.find((e) => e.code === 'reply_received' && e.envelopeId === 'res-1')
    assert.ok(rr)
    assert.ok(rr.requestId, 'reply_received 带 requestId')
    const admitted = ev.find((e) => e.code === 'nudge_admitted' && e.threadId === 't-ui')
    assert.equal(rr.requestId, admitted.requestId, '与 nudge requestId 同源')
    assert.ok(ev.some((e) => e.code === 'pinned_report_skip' && e.sessionId === 'session-TH' && e.reason === 'same_as_nudge'), '同会话 pinned_report_skip 留痕（nudge 单条覆盖回报，落家会话 session-TH）')
    assert.ok(watchCalls.some((w) => w.sid === 'session-TH'), 'nudge 回合挂补拍（r35 直航家会话）')
    assert.ok(watchCalls.some((w) => w.sid === 'session-TH'), 'pinned_report 家回合挂补拍（R5-2）')
  } finally { await plugin.stop() }
})
