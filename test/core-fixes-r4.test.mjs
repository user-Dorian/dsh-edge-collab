// 第 4 轮核心协作链修复回归（D1–D5，2026-12-29）：
//   R4-D1/D2  置顶会话 preset 作用域动态联系人+协议上下文；a2a_send 工具确定性
//             真实出站；a2a_contacts_list；动态联系人更新；注入日志；
//   R4-D2     幻觉防护：声称已发无出站 → a2a_block_missing(claimed)+纠正提示；
//             工具已出站回合不误报缺失；
//   R4-D3     高风险批准结论写入 nudge prompt + approval_verdict_injected；
//   R4-D5     拒绝卡信封归档后 queueSnapshot 不残留幽灵行；
//   R4-D4     per-instance storage root 解析/自检/部署模板隔离键/桥插件声明。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, A2AContactsService, recordThread, workspaceRegistryFile, EDGE_PRESET_ID } = await import('../lib/index.js')
const { getPresetHostBridge } = await import('../lib/preset-shared.mjs')
const { apply: applyPresetBridge } = await import('../lib/preset-bridge.mjs')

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

function makeHome(prefix = 'a2a-r4-') {
  const home = mkdtempSync(join(tmpdir(), prefix))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  return home
}

function writeContacts(contacts) {
  writeFileSync(join(process.env.USERPROFILE, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 1, contacts }, null, 2))
}

function readEvents(home) {
  const file = join(home, '.dsh', 'a2a-logs', 'a2a.log')
  if (!existsSync(file)) return []
  const out = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* bad line skipped */ }
  }
  return out
}

function sentEnvelopes() {
  const dir = join(process.env.USERPROFILE, '.dsh', 'a2a-data', 'sent')
  const out = []
  let names = []
  try { names = readdirSync(dir) } catch { return out }
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    try { out.push(JSON.parse(readFileSync(join(dir, n), 'utf8'))) } catch { /* skip */ }
  }
  return out
}

function mountBridge() {
  const contexts = {}
  const tools = {}
  applyPresetBridge({
    systemPrompt: { context: (def) => { contexts[def.name] = def } },
    tools: { register: (tool) => { tools[tool.name] = tool } },
  })
  return { contexts, tools }
}

function makePlugin(extra = {}) {
  const home = makeHome()
  const cfg = { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', workspaceRoot: join(home, 'ws'), logLevel: 'debug', ...extra }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  return { plugin, home, cfg }
}

// ── R4-D1/D2：preset 桥插件——动态联系人/协议上下文 + a2a_send/a2a_contacts_list ──

test('R4-D1/D2: preset 作用域上下文含联系人+信任态+协议；a2a_send 真实出站并回执；a2a_contacts_list 只读', async () => {
  const { plugin, home } = makePlugin()
  plugin.edge = { pairing: { getTrust: (id) => (id === DEV_B ? 'authorized' : null) } }
  plugin.edgeSessionId = 'session-pinned'
  writeContacts({
    [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z' },
  })
  try {
    assert.equal(getPresetHostBridge(), plugin, '宿主桥已注册')
    const { contexts, tools } = mountBridge()
    assert.ok(contexts['edge-collab:runtime-contacts-and-protocol'], '注册 preset 作用域 context')
    assert.ok(tools.a2a_send, '注册 a2a_send 工具')
    assert.ok(tools.a2a_contacts_list, '注册 a2a_contacts_list 工具')
    const ctxDef = contexts['edge-collab:runtime-contacts-and-protocol']
    assert.equal(ctxDef.interpolate, false, 'contacts digest 文本不参与 {{}} 插值（防名字注入）')
    const text = ctxDef.text({ agent: { session: { id: 'session-pinned' } } })
    assert.match(text, /对外智能体-B/, '上下文含联系人名')
    assert.match(text, /信任态 authorized（可协作）/, '上下文含信任态/可协作')
    assert.match(text, /a2a_send/, '上下文含 a2a_send 协议')
    assert.match(text, /只有 a2a_send 返回 ok:true 才算发送成功/, '明确禁止无工具声称已发')
    assert.match(text, /a2a_contacts_list/, '指引联系人查询工具')
    assert.match(text, /绝对不能向用户或对端声称/, '明确禁止无工具声称已发')
    const ev1 = readEvents(home)
    assert.ok(ev1.some((e) => e.code === 'contact_digest_injected' && e.sessionId === 'session-pinned' && e.count === 1 && e.scope === 'preset:edge-collab-agent'), 'preset 注入 contact_digest_injected 带 scope')
    assert.ok(ev1.some((e) => e.code === 'a2a_protocol_injected' && e.sessionId === 'session-pinned' && e.scope === 'preset:edge-collab-agent' && e.tool === 'a2a_send'), 'a2a_protocol_injected 打点')

    // 工具只读清单：trust/canCollaborate 来自 pairing 真值
    const listRes = await tools.a2a_contacts_list.execute({}, { agent: { session: { id: 'session-pinned' } } })
    assert.equal(listRes.ok, true)
    assert.equal(listRes.contacts.length, 1)
    assert.equal(listRes.contacts[0].name, '对外智能体-B')
    assert.equal(listRes.contacts[0].trust, 'authorized')
    assert.equal(listRes.contacts[0].canCollaborate, true)

    // a2a_send：置顶会话工具调用 → 真实 SENT+outbox 信封 + 回执 + 全链日志
    const sendRes = await tools.a2a_send.execute(
      { target: '对外智能体-B', body: '请计算 17×23 并把结果回报给我', subject: '计算任务' },
      { agent: { session: { id: 'session-pinned' } } },
    )
    assert.equal(sendRes.ok, true, 'a2a_send 回执 ok:true')
    assert.ok(String(sendRes.envelopeId).startsWith('m-'), '回执含 envelopeId')
    assert.ok(sendRes.threadId, '回执含 threadId')
    const sent = sentEnvelopes()
    assert.equal(sent.length, 1, '真实落 SENT 信封')
    assert.equal(sent[0].toDeviceId, DEV_B)
    assert.equal(sent[0].fromDeviceId, DEV_A)
    assert.match(sent[0].body, /17×23/)
    assert.equal(sent[0].subject, '计算任务')
    const ev2 = readEvents(home)
    assert.ok(ev2.some((e) => e.code === 'a2a_send_tool' && e.envelopeId === sendRes.envelopeId && e.sessionId === 'session-pinned' && e.trigger === 'user-pinned' && e.ok === true), 'a2a_send_tool 日志')
    const ql = ev2.find((e) => e.code === 'queued_local' && e.envelopeId === sendRes.envelopeId)
    assert.ok(ql, 'queued_local 与工具回执同 envelopeId')
    assert.equal(ql.trigger, 'user-pinned', '置顶会话工具出站 trigger=user-pinned')
    assert.equal(ql.sessionId, 'session-pinned')
    assert.ok(ql.rpcId, 'queued_local 带 rpcId')
    const reg = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
    assert.equal(reg[sendRes.threadId]?.origin, 'user-initiated', '置顶发起线程 origin=user-initiated')

    // 协作线程会话内工具调用：threadId 绑定原线程 + trigger=nudge
    recordThread('t-th1', 'session-th1', 'peer', DEV_B, '既有主题', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
    const replyRes = await tools.a2a_send.execute(
      { target: '对外智能体-B', body: '线程内回复正文', no_reply: true },
      { agent: { session: { id: 'session-th1' } } },
    )
    assert.equal(replyRes.ok, true)
    assert.equal(replyRes.threadId, 't-th1', '线程会话工具回信沿用绑定线程')
    const ql2 = readEvents(home).find((e) => e.code === 'queued_local' && e.envelopeId === replyRes.envelopeId)
    assert.equal(ql2.trigger, 'nudge')
    assert.equal(ql2.sessionId, 'session-th1')

    // 联系人变化（新增 C/trust 变化）→ 上下文动态更新（无需重启）
    writeContacts({
      [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z' },
      [DEV_C]: { deviceId: DEV_C, displayName: '对外智能体-C', createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z' },
    })
    plugin.edge = { pairing: { getTrust: (id) => (id === DEV_B ? 'authorized' : (id === DEV_C ? 'revoked' : null)) } }
    const text2 = ctxDef.text({ agent: { session: { id: 'session-pinned' } } })
    assert.match(text2, /对外智能体-C/, '新配对联系人即时进入上下文')
    assert.match(text2, /信任态 revoked（已撤销，不可协作）/, '信任态变化即时反映')

    // 零联系人如实声明
    writeContacts({})
    const text3 = ctxDef.text({ agent: { session: { id: 'session-pinned' } } })
    assert.match(text3, /当前无已配对联系人/, '零联系人如实声明')
  } finally {
    plugin.edge = null
    await plugin.stop()
  }
})

test('R4-D1: 未知目标/空正文 → 工具回执 ok:false（不落信封、不假成功）', async () => {
  const { plugin } = makePlugin()
  writeContacts({
    [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: 'x', updatedAt: 'x' },
  })
  try {
    const { tools } = mountBridge()
    const bad1 = await tools.a2a_send.execute({ target: '不存在的人', body: 'hi' }, { agent: { session: { id: 'session-pinned' } } })
    assert.equal(bad1.ok, false)
    assert.match(String(bad1.error), /不在联系人簿/)
    assert.match(String(bad1.error), /对外智能体-B/, '错误提示带可选联系人')
    const bad2 = await tools.a2a_send.execute({ target: '对外智能体-B', body: '   ' }, { agent: { session: { id: 'session-pinned' } } })
    assert.equal(bad2.ok, false)
    assert.equal(sentEnvelopes().length, 0, '失败不产生任何出站信封')
  } finally { await plugin.stop() }
})

// ── R4-D2：幻觉防护 + 工具出站回合不误报缺失 ─────────────────────────────────

test('R4-D2: 声称已发无出站 → a2a_block_missing(claimed)+纠正提示；工具已出站回合不误报', async () => {
  const { plugin, home } = makePlugin()
  writeContacts({
    [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: 'x', updatedAt: 'x' },
  })
  plugin.edgeSessionId = 'session-pinned'
  const prompts = []
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-pinned', cwd: plugin.workspaceRoot }] }),
    create: async () => ({ sessionId: 'session-new' }),
    rename: async () => ({}),
    prompt: async (req) => { prompts.push(req); return { accepted: true } },
    inspect: async () => ({ events: [] }),
  }
  try {
    // ① 无工具/无 block，自然语言声称已发 → claimed + guard 提示
    await plugin.dispatchTurnOnce('好的，我已经把任务发给对外智能体-B 了，正在等待对端回复。', 'session-pinned')
    await sleep(30)
    const ev1 = readEvents(home)
    const missing = ev1.find((e) => e.code === 'a2a_block_missing')
    assert.ok(missing, '记 a2a_block_missing')
    assert.equal(missing.claimed, true, '标 claimed=true')
    assert.equal(missing.reason, 'no_a2a_block')
    assert.ok(ev1.some((e) => e.code === 'a2a_hallucination_guard' && e.sessionId === 'session-pinned' && e.status === 'queued'), '回注纠正提示日志')
    assert.equal(prompts.length, 1, '纠正 prompt 已入队')
    assert.equal(prompts[0].sessionId, 'session-pinned')
    assert.match(String(prompts[0].content?.[0]?.text ?? ''), /a2a_send/, '纠正提示要求调用 a2a_send')
    assert.match(String(prompts[0].content?.[0]?.text ?? ''), /没有发出/, '纠正提示明确未发出')
    assert.equal(sentEnvelopes().length, 0, '未产生出站信封')

    // ② 工具真实出站后，回合结束无 block → 不误报缺失
    const { tools } = mountBridge()
    const res = await tools.a2a_send.execute({ target: '对外智能体-B', body: '真实发出的任务' }, { agent: { session: { id: 'session-pinned' } } })
    assert.equal(res.ok, true)
    const missingBefore = readEvents(home).filter((e) => e.code === 'a2a_block_missing').length
    await plugin.dispatchTurnOnce('已通过 a2a_send 发送给对外智能体-B，等待结果。', 'session-pinned')
    const ev2 = readEvents(home)
    assert.equal(ev2.filter((e) => e.code === 'a2a_block_missing').length, missingBefore, '工具出站回合不再记 a2a_block_missing')
    assert.ok(ev2.some((e) => e.code === 'turn_dispatch' && e.status === 'tool_sent_skip'), '记录 tool_sent_skip')
    assert.equal(sentEnvelopes().length, 1, '仍恰一封出站信封')
  } finally { await plugin.stop() }
})

// ── R4-D3：批准结论进 prompt + approval_verdict_injected ─────────────────────

test('R4-D3: 高风险批准后 nudge prompt 含「已由用户批准」+ approvalId；日志 approval_verdict_injected', async () => {
  const home = makeHome()
  const cfg = { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', workspaceRoot: join(home, 'ws'), logLevel: 'debug', approvalGate: 'on' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  writeContacts({
    [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: 'x', updatedAt: 'x' },
  })
  const prompts = []
  plugin.edgeSessionId = 'session-x'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-x', cwd: plugin.workspaceRoot }] }),
    create: async () => ({ sessionId: 'session-th-1' }),
    rename: async () => ({ title: 'x' }),
    prompt: async (req) => { prompts.push(req); return { accepted: true } },
    inspect: async () => ({ events: [] }),
  }
  try {
    const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'B-risk-r4.json'), JSON.stringify({
      id: 'e-risk-r4', threadId: 't-risk-r4', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '高风险回执', body: '请执行高风险操作并回复 OK-RISK', high_risk_op: true, ts: new Date().toISOString(),
    }))
    plugin.seenInbox = null
    await plugin.pollInboxNudge()
    await sleep(50)
    assert.equal(prompts.length, 0, '未批准不出 nudge')
    const pending = plugin.approvals.listApprovals().pending
    assert.equal(pending.length, 1)
    const approvalId = pending[0].approvalId
    const dec = await svc.approvalDecide(approvalId, 'approved')
    assert.equal(dec.ok, true)
    await plugin.pollInboxNudge()
    await sleep(120)
    assert.equal(prompts.length, 1, '批准后 nudge 放行')
    const p = String(prompts[0].content?.[0]?.text ?? '')
    assert.match(p, new RegExp(approvalId), 'prompt 含 approvalId')
    assert.match(p, /已由用户批准/, 'prompt 明确已批准')
    assert.match(p, /审批结论/, 'prompt 有审批结论段')
    assert.match(p, /不要声称未获批准/, '禁止称未批准')
    const ev = readEvents(home)
    const injected = ev.find((e) => e.code === 'approval_verdict_injected')
    assert.ok(injected, 'approval_verdict_injected 打点')
    assert.equal(injected.approvalId, approvalId)
    assert.equal(injected.decision, 'approved')
    assert.equal(injected.envelopeId, 'e-risk-r4')
    assert.equal(injected.sessionId, 'session-th-1', '注入落线程家会话（r35：唤醒回任务上下文，不再改道 rail）')
    assert.ok(injected.decidedAt, '带决定时间')
  } finally { await plugin.stop() }
})

// ── R4-D5：拒绝卡归档后 queueSnapshot 不残留幽灵行 ──────────────────────────

test('R4-D5: 高风险卡拒绝归档后 queueSnapshot inbound 不含幽灵行；queueList 一致', async () => {
  const home = makeHome()
  const cfg = { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', workspaceRoot: join(home, 'ws'), logLevel: 'debug', approvalGate: 'on' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  writeContacts({
    [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: 'x', updatedAt: 'x' },
  })
  try {
    const env = {
      id: 'e-rej-r4', threadId: 't-rej-r4', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '高风险拒绝', body: '请执行被拒操作', high_risk_op: true, ts: new Date().toISOString(),
    }
    const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'B-e-rej-r4.json'), JSON.stringify(env))
    const v = plugin.approvals.evaluateInboundEnvelope(env, { threadInitiator: 'peer' })
    assert.equal(v.action, 'hold')
    const before = await svc.queueSnapshot()
    assert.ok(before.inbound.some((r) => r.envelopeId === 'e-rej-r4'), '拒绝前在待处理队列')
    const dec = await svc.approvalDecide(v.approvalId, 'rejected')
    assert.equal(dec.ok, true)
    assert.ok(existsSync(join(inbox, '.processed', 'B-e-rej-r4.json')), '信封归档 .processed')
    const after = await svc.queueSnapshot()
    assert.ok(!after.inbound.some((r) => r.envelopeId === 'e-rej-r4'), '拒绝后 inbound 无幽灵行')
    assert.ok(!after.inbound.some((r) => r.threadKey === 't-rej-r4'), '同线程不残留处理中行')
    const ql = await svc.queueList()
    assert.ok(!ql.items.some((it) => it.threadKey === 't-rej-r4'), 'queueList 不含被拒线程')
    const idx = await svc.threadIndex()
    assert.ok(!idx.items.some((it) => it.threadKey === 't-rej-r4'), 'threadIndex 不产生被拒信封幽灵线程行')
    const ev = readEvents(home)
    assert.ok(ev.some((e) => e.code === 'envelope_settled' && e.envelopeId === 'e-rej-r4' && e.outcome === 'rejected'), 'envelope_settled 终态日志')
    // 其余（未关闭）处理中行为不被误伤：构造一封已读未回、无审批卡的来信 → 仍显示处理中
    const inbox2 = join(home, '.dsh', 'a2a-data', 'inbox')
    const proc = join(inbox2, '.processed')
    writeFileSync(join(proc, 'B-e-proc-r4.json'), JSON.stringify({ ...env, id: 'e-proc-r4', threadId: 't-proc-r4', high_risk_op: false }))
    const snap2 = await svc.queueSnapshot()
    assert.ok(snap2.inbound.some((r) => r.envelopeId === 'e-proc-r4' && r.status === '处理中'), '无审批卡的已读未回仍为处理中')
  } finally { await plugin.stop() }
})

// ── R4-D4：storage 隔离解析/自检/部署模板/桥声明 ─────────────────────────────

test('R4-D4: storageDir/dataDir 隔离 root 解析 + workspace_isolation_missing 自检', () => {
  const home = makeHome()
  // ① cfg.storageDir 显式 → workspaceRegistryFile 指向隔离 root
  const iso = join(home, 'edge-a', 'storages')
  const p1 = new A2AEdgeCollabPlugin({ inject: () => {} }, { edgeServices: false, selfName: 'A', storageDir: iso, dataDir: join(home, 'edge-a') })
  try {
    assert.equal(workspaceRegistryFile(p1._paths), join(iso, 'workspace.json'), 'storageDir 覆盖 workspaceRegistryFile')
  } finally { p1.stop() }
  // ② cfg.dataDir → 默认派生 <dataDir>/storages
  const dataA = join(home, 'edge-a2')
  const p2 = new A2AEdgeCollabPlugin({ inject: () => {} }, { edgeServices: false, selfName: 'A', dataDir: dataA })
  try {
    assert.equal(workspaceRegistryFile(p2._paths), join(dataA, 'storages', 'workspace.json'), 'dataDir 派生隔离 storages root')
  } finally { p2.stop() }

  // ③ 配置了隔离 root 但共享默认 workspace.json 仍在且隔离文件缺失 → shared_registry_still_in_use
  const home2 = makeHome('a2a-r4-iso-')
  const sharedDir = join(home2, '.dsh', 'storages')
  mkdirSync(sharedDir, { recursive: true })
  writeFileSync(join(sharedDir, 'workspace.json'), JSON.stringify({ tables: { workspaces: {} } }))
  const p3 = new A2AEdgeCollabPlugin({ inject: () => {} }, { edgeServices: false, selfName: 'A', dataDir: join(home2, 'edge-b'), logLevel: 'debug' })
  try {
    // P3-5：仅「隔离配置生效但共享 workspace.json 在 boot 后仍被写」才视为强证据；
    // 构造前已有旧文件不再误报。模拟 host 在实例启动后继续写共享 registry。
    utimesSync(join(sharedDir, 'workspace.json'), new Date(), new Date(Date.now() + 5000))
    p3._logWorkspaceIsolationSelfCheck()
    const logFile3 = join(home2, 'edge-b', 'a2a-logs', 'a2a.log')
    const ev = existsSync(logFile3)
      ? readFileSync(logFile3, 'utf8').trim().split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
      : []
    assert.ok(ev.some((e) => e.code === 'workspace_isolation_missing' && e.reason === 'shared_registry_still_in_use'), '共享默认 registry 仍在使用 → 自检警告')
  } finally { p3.stop() }

  // ④ 无任何隔离配置（默认单实例 / DSH_HOME 独立布局）→ 不误报 warn；
  //    仅在共享默认 root 确有冲突证据（别的实例对外工作区 row）时告警。
  const home3 = makeHome('a2a-r4-iso2-')
  const p4 = new A2AEdgeCollabPlugin({ inject: () => {} }, { edgeServices: false, selfName: 'A', logLevel: 'debug' })
  try {
    p4._logWorkspaceIsolationSelfCheck()
    const ev = readEvents(home3)
    assert.equal(ev.filter((e) => e.code === 'workspace_isolation_missing').length, 0, '默认单实例布局不得误报 warn')
    assert.ok(ev.some((e) => e.code === 'workspace_isolation_default' && e.status === 'default_layout'), '默认布局记 debug 可观测事件')
    // 共享默认 registry 中出现另一实例的对外工作区 row → 强证据告警
    const sharedWs = join(home3, '.dsh', 'storages')
    mkdirSync(sharedWs, { recursive: true })
    writeFileSync(join(sharedWs, 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      tables: { workspaces: { 'ws-other': { path: 'D:/other-instance/a2a-workspace', title: '对外工作区', sessionIds: [] } } },
    }))
    p4._logWorkspaceIsolationSelfCheck()
    const ev2 = readEvents(home3)
    assert.ok(ev2.some((e) => e.code === 'workspace_isolation_missing' && e.reason === 'shared_default_root_conflict'), '共享默认 root 有他实例行 → 告警')
  } finally { p4.stop() }
})

test('R4-D1/D4 部署模板：preset 定义/模板含桥插件+协议声明；双实例 yml 含两处隔离键；静态 preset 行已移除', async () => {
  const { readFileSync: rf } = await import('node:fs')
  const defs = rf(join(HERE, '..', 'lib', 'preset-definition.mjs'), 'utf8')
  const legacyTpl = rf(join(HERE, '..', 'presets', 'legacy-0.1', 'agent.cordis.yml'), 'utf8')
  for (const [label, txt] of [['preset-definition.mjs', defs], ['presets/legacy-0.1/agent.cordis.yml', legacyTpl]]) {
    assert.match(txt, /edge-collab-bridge/, `${label} 含 preset 桥插件行`)
    assert.match(txt, /@local\/dsh-edge-collab\/preset-bridge/, `${label} 桥插件包名正确`)
    assert.match(txt, /必须调用工具 a2a_send/, `${label} persona 含 a2a_send 协议`)
    assert.match(txt, /绝不声称已发出/, `${label} persona 禁止无工具声称已发`)
    assert.match(txt, /a2a_contacts_list/, `${label} persona 含联系人查询工具`)
    assert.match(txt, /edge-collab-agent/, `${label} 仍声明 edge-collab-agent`)
  }
  for (const rel of ['cordis.patch.yml', 'deploy/patch-fragment.yml', 'deploy/instance-a.yml', 'deploy/instance-b.yml', 'deploy/instance-t.yml']) {
    const txt = rf(join(HERE, '..', rel), 'utf8')
    assert.ok(!/^\s*- id: preset-edge-collab\s*$/m.test(txt), `${rel} 静态 preset 行已移除（运行时自适应注册）`)
  }
  for (const rel of ['deploy/instance-a.yml', 'deploy/instance-b.yml', 'deploy/instance-t.yml']) {
    const txt = rf(join(HERE, '..', rel), 'utf8')
    assert.match(txt, /- id: storage-json[\s\S]*?root: '<your-data-dir>\/\.dsh-edge-[abt]\/storages'/, `${rel} storage-json.root 按实例隔离（占位符不绑本机路径）`)
    assert.match(txt, /- id: session-persistence-jsonl[\s\S]*?root: '<your-data-dir>\/\.dsh-edge-[abt]\/sessions'/, `${rel} session-persistence-jsonl.root 按实例隔离（占位符不绑本机路径）`)
    assert.ok(!/C:\/Users\/20664|D:\/workbench/.test(txt), `${rel} 不包含本机绝对路径`)
  }
  const frag = rf(join(HERE, '..', 'deploy', 'patch-fragment.yml'), 'utf8')
  assert.match(frag, /storage-json/, 'patch-fragment 明确 storage-json 隔离键位置')
  assert.match(frag, /session-persistence-jsonl/, 'patch-fragment 明确 session-persistence-jsonl 隔离键位置')
  const pkg = JSON.parse(rf(join(HERE, '..', 'package.json'), 'utf8'))
  assert.equal(pkg.exports['./preset-bridge'], './lib/preset-bridge.mjs', 'package exports 提供 preset-bridge 子路径')
  assert.ok(pkg.files.includes('presets/'), 'package files 含 presets/（模板随包分发）')
  assert.equal(EDGE_PRESET_ID, 'edge-collab-agent')
})
