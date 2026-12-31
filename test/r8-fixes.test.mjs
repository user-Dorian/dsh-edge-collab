// 第 8 轮静态审查修复回归（主机侧 3 P1 + 9 P2）
//   P1-1 回报元数据按 requestId 入归属表（kind=report）/回合消费清空；多回报按 requestId 存表
//   P1-2 _queuePinnedReport accepted:false/同步 throw 失败分支；终态路径延迟归档重试
//   P1-3 persona 与默认直通审批门语义一致
//   P2-4 无身份 _toolSends marker 仅当前回合兜底；清理所有 session 旧 marker
//   P2-5 turnKey fallback 四路统一（别名集合同判同标）
//   P2-6 归档失败/线程外异常 seenInbox 不吞名；_applyTerminalAnnotationFile 返回真实归档态
//   P2-7 对端终态标注自动关闭 pending 卡；deferral/hold 日志状态变化才打
//   P2-8 重试日志降噪 + outbox TTL/上限 + 无路由退避
//   P2-9 logger 文件写全级别（含 debug），仅 stdout 按 level 过滤
//   P2-10 reply_received 补 origin 字段
//   P2-11 内存上限（状态表容量/过期裁剪）
//   P2-12 package files/peerDependencies + 本机绝对路径占位化
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, recordThread } = await import('../lib/index.js')
const { buildTerminalAnnotation } = await import('../lib/lifecycle.mjs')
const { createLogger } = await import('../lib/logger.mjs')
const { createEdgeServices } = await import('../lib/edge-services.mjs')
const { createDataplane } = await import('../lib/dataplane.mjs')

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
  const home = mkdtempSync(join(tmpdir(), 'a2a-r8-'))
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
    try { out.push(JSON.parse(line)) } catch { /* skip */ }
  }
  return out
}
function writeContacts() {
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
function stubSessions(plugin, prompts, opts = {}) {
  const created = opts.created ?? []
  const cwd = plugin.cfg?.workspaceRoot ?? '.'
  const state = { running: opts.running ?? false, events: opts.events ?? [] }
  plugin.edgeSessionId = opts.edgeSessionId ?? 'session-pin'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: plugin.edgeSessionId, cwd, running: state.running }, ...created.map((c) => ({ sessionId: c.id, cwd, running: false }))] }),
    create: async () => { const id = 'session-TH-' + (created.length + 1); created.push({ id }); return { sessionId: id } },
    rename: async (r) => ({ title: r?.title ?? '' }),
    prompt: async (req) => { prompts.push(req); return { accepted: true } },
    inspect: async () => ({ events: state.events }),
    projections: async () => ({ values: {} }),
  }
  return { created, state }
}

// ── P1-1：回报元数据按 requestId 入归属表 + 回合消费清空 + 不继承旧线程 ──────
test('R8-1: 回报元数据按 requestId 存表/回合消费清空，后续新任务不继承旧线程', async () => {
  const { plugin, logDir } = makePlugin()
  const prompts = []
  const now = Date.now()
  const events = [
    { type: 'turn/start', time: now - 500, data: { turn: 1 } },
    { type: 'user/message', time: now - 490, data: { id: 'm-1', source: { kind: 'user', rpcId: 'rep-1' } } },
    { type: 'assistant/message', time: now - 300, data: { message: { role: 'assistant', content: [{ type: 'text', text: '已汇报结果' }] } } },
    { type: 'turn/end', time: now - 290, data: { turn: 1 } },
  ]
  const stub = stubSessions(plugin, prompts, { events })
  plugin.watchTurnDispatch = () => {}
  try {
    const r1 = plugin._queuePinnedReport('t-old', [{ env: { id: 'm-old', from: 'B', body: 'ok' } }], '旧任务', { reportRequestId: 'rep-1', nudgeAt: now - 500 })
    await r1.promise
    assert.equal(plugin._turnTaskByRequest.get('rep-1')?.threadId, 't-old', '按 requestId 存表')
    // 多回报并存：按 requestId 精确区分
    const r2 = plugin._queuePinnedReport('t-b', [{ env: { id: 'm-b', from: 'B', body: 'b' } }], '任务B', { reportRequestId: 'rep-2', nudgeAt: now })
    await r2.promise
    assert.equal(plugin._resolveReportMeta('session-pin', { rpcId: 'rep-1', exactOnly: true })?.threadId, 't-old')
    assert.equal(plugin._resolveReportMeta('session-pin', { rpcId: 'rep-2', exactOnly: true })?.threadId, 't-b')
    await plugin.handleTurnEndEvent('session-pin', 1)
    assert.equal(plugin._turnTaskByRequest.has('rep-1'), false, '对应回合消费后清空 rep-1')
    assert.equal(plugin._turnTaskByRequest.has('rep-2'), true, '并发另一回报不被误清')
    // 新用户任务回合（非回报，startedAt 距 rep-2 已远）不继承旧 threadId
    stub.state.events = [
      { type: 'turn/start', time: now + 20_000, data: { turn: 2 } },
      { type: 'user/message', time: now + 20_010, data: { id: 'm-2', source: { kind: 'user', rpcId: 'user-new' } } },
      { type: 'assistant/message', time: now + 20_100, data: { message: { role: 'assistant', content: [{ type: 'text', text: '新任务已发出' }] } } },
      { type: 'turn/end', time: now + 20_200, data: { turn: 2 } },
    ]
    await plugin.handleTurnEndEvent('session-pin', 2)
    const ev = readEventsAt(logDir)
    const newTurn = ev.find((e) => e.code === 'turn_end' && e.rpcId === 'user-new')
    assert.ok(newTurn, '新回合 turn_end 存在')
    assert.equal(newTurn.threadId ?? null, null, '非回报回合不继承旧线程')
    assert.equal(plugin._turnTaskByRequest.get('rep-2')?.threadId, 't-b', '未消费的 rep-2 保留（未被新任务误吃）')
  } finally { plugin.stop() }
})

test('R8-1: dispatchTurnOnce 不继承旧回报条目（旧线程不会传给 dispatchParsedSend）', async () => {
  const { plugin } = makePlugin()
  plugin.edgeSessionId = 'session-pin'
  plugin.watchTurnDispatch = () => {}
  try {
    // 无对应 requestId 的旧回报元数据残留
    plugin._turnTaskByRequest.set('stale', { threadId: 't-stale', sessionId: 'session-pin', requestId: 'stale', at: Date.now() - 1000 })
    const sent = []
    plugin.dispatchFromBlock = async (text, sid, opts) => { sent.push(opts); return { ok: true } }
    await plugin.dispatchTurnOnce('新任务正文', 'session-pin', { rpcId: 'rpc-new-user', turnKey: 'rpc:rpc-new-user', trigger: 'user-pinned' })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].threadId ?? null, null, '非回报回合不继承旧 threadId')
  } finally { plugin.stop() }
})

// ── P1-2：_queuePinnedReport 失败分支 + 终态路径延迟归档重试 ───────────────────
test('R8-2: pinned report accepted:false / 同步 throw → 失败回滚+告警+不外泄', async () => {
  const { plugin, logDir } = makePlugin()
  plugin.edgeSessionId = 'session-pin'
  plugin.watchTurnDispatch = () => {}
  try {
    plugin.sessionController = { prompt: async () => ({ accepted: false }) }
    const r1 = await plugin._queuePinnedReport('t-fail', [{ env: { id: 'm-1', from: 'B', body: 'x' } }], '失败任务', { reportRequestId: 'rep-rej' })
    const res1 = await r1.promise
    await new Promise((r) => setTimeout(r, 60)) // r35 async 化：等失败 warn 落盘
    assert.equal(res1.ok, false, 'accepted:false 不算成功')
    assert.equal(plugin._reportedThreads.has('t-fail'), false, '失败回滚 reported 标记')
    assert.equal(plugin._turnTaskByRequest.has('rep-rej'), false, '失败移除回报元数据')
    let ev = readEventsAt(logDir)
    assert.ok(ev.some((e) => e.code === 'pinned_report' && e.threadId === 't-fail' && e.level === 'warn' && e.status === 'rejected'), '失败写 pinned_report warn')

    // prompt 同步 throw：_queuePinnedReport 不外泄（旧实现逃出 → 误记 nudge_failed/seenInbox=null）
    plugin.sessionController = { prompt: () => { throw new Error('sync boom') } }
    let r2 = null
    await assert.doesNotReject(async () => { r2 = await plugin._queuePinnedReport('t-sync', [{ env: { id: 'm-2', from: 'B', body: 'y' } }], '同步失败', { reportRequestId: 'rep-sync' }) })
    const res2 = await r2.promise
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(res2.ok, false)
    ev = readEventsAt(logDir)
    assert.ok(ev.some((e) => e.code === 'pinned_report' && e.threadId === 't-sync' && e.level === 'warn' && e.status === 'failed' && /sync boom/.test(String(e.reason))))
  } finally { plugin.stop() }
})

test('R8-2: 终态线程回报失败 → 延迟归档（信封留 inbox），恢复后重试成功并归档', async () => {
  const { plugin, home, logDir } = makePlugin()
  writeContacts()
  const prompts = []
  let accepted = false
  const stub = stubSessions(plugin, prompts)
  plugin.sessionController.prompt = async (req) => { prompts.push(req); return { accepted } }
  plugin.watchTurnDispatch = () => {}
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  recordThread('t-term-fail', 'session-TH-1', 'self', DEV_A, '终态回报失败', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
  const tf = join(home, '.dsh', 'a2a-threads.json')
  const doc = JSON.parse(readFileSync(tf, 'utf8'))
  doc.threads['t-term-fail'] = { ...doc.threads['t-term-fail'], state: 'done', origin: 'user-initiated', initiator: 'self', closedAt: new Date().toISOString(), closedReason: 'done', closedReasonCode: 'quiet_close' }
  writeFileSync(tf, JSON.stringify(doc, null, 2))
  writeFileSync(join(inbox, 'B-late-fail.json'), JSON.stringify({
    id: 'm-late-fail', threadId: 't-term-fail', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: '结果', body: '迟到结果 1', ts: new Date().toISOString(),
  }))
  plugin.seenInbox = new Set()
  try {
    await plugin.pollInboxNudge()
    await sleep(60)
    assert.ok(existsSync(join(inbox, 'B-late-fail.json')), '回报失败不归档（结果不丢）')
    assert.equal(plugin.seenInbox?.has('B-late-fail.json'), false, '失败后从 seenInbox 移除，下拍重试')
    assert.equal(plugin._reportedThreads.has('t-term-fail'), false, 'reported 标记未被污染')
    assert.ok(readEventsAt(logDir).some((e) => e.code === 'pinned_report' && e.level === 'warn' && e.status === 'rejected'))
    // 第二次 prompt 受理 → 回报并归档
    accepted = true
    plugin.seenInbox = new Set()
    await plugin.pollInboxNudge()
    await sleep(80)
    assert.ok(existsSync(join(inbox, '.processed', 'B-late-fail.json')), '恢复后归档')
    const ev = readEventsAt(logDir)
    assert.ok(ev.some((e) => e.code === 'terminal_report_delivered' && e.threadId === 't-term-fail'), '终态回报送达日志')
    void stub
  } finally { plugin.stop() }
})

// ── P1-3：persona 与默认直通审批门语义一致 ───────────────────────────────────
test('R8-3: persona 定义/模板按审批门结论执行，不再与默认零卡直通矛盾（静态 preset 行已迁运行时定义）', () => {
  const files = ['lib/preset-definition.mjs', 'presets/legacy-0.1/agent.cordis.yml']
  for (const rel of files) {
    const txt = readFileSync(join(HERE, '..', rel), 'utf8')
    assert.match(txt, /按审批门结论执行/, `${rel} 含审批门结论语义`)
    assert.match(txt, /已直通或已批准的请求直接执行/, `${rel} 默认直通直接执行`)
    assert.match(txt, /仅例外旗待批准时不得执行/, `${rel} 例外旗待批准不得执行`)
    assert.ok(!/未经批准的外部请求不得自动执行/.test(txt), `${rel} 不再写相反语义`)
  }
})

// ── P2-4：无身份 marker 仅当前回合兜底 + 清理所有 session 旧 marker ──────────
test('R8-4: 无身份 _toolSends marker 仅当回合兜底；跨回合/旧 marker 不吞真 block', async () => {
  const { plugin } = makePlugin()
  writeContacts()
  try {
    plugin.edgeSessionId = 'session-pin'
    plugin.sessionController = { inspect: async () => ({ events: [] }) }
    plugin.watchTurnDispatch = () => {}
    // 当前回合：无身份 marker at 新鲜 → 兜底压制 block
    plugin._toolSends.set('session-pin', { at: Date.now(), envelopeId: 'm-tool', threadId: 't-1' })
    const r1 = await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"dup"}\n```', 'session-pin', { rpcId: 'r1', turnKey: 'rpc:r1', turnId: 'turn-x' })
    assert.equal(r1.via, 'tool', '当前回合无身份 marker 兜底命中')

    // 旧无身份 marker（超兜底窗）→ 不压制，新 block 正常发送且旧 marker 清理
    plugin._toolSends.set('session-pin', { at: Date.now() - 120_000, envelopeId: 'm-old', threadId: 't-1' })
    const r2 = await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"real new reply"}\n```', 'session-pin', { rpcId: 'r2', turnKey: 'rpc:r2', turnId: 'turn-y' })
    assert.notEqual(r2.via, 'tool', '旧无身份 marker 不吞新回合 block')
    assert.equal(r2.ok, true, '真 block 正常入队')
    assert.equal(plugin._toolSends.has('session-pin'), false, '失配旧 marker 清理')

    // #4 清理所有 session（非 edgeSessionId）的无身份旧 marker
    const now = Date.now()
    plugin._toolSends.set('other-session', { at: now - 120_000, envelopeId: 'm-x' })
    plugin._toolSends.set('fresh-other', { at: now, envelopeId: 'm-y' })
    plugin._toolSends.set('with-id', { at: now - 120_000, envelopeId: 'm-z', turnKey: 'rpc:z' })
    plugin._pruneAllToolMarkers(now)
    assert.equal(plugin._toolSends.has('other-session'), false, '所有 session 无身份旧 marker 被清')
    assert.equal(plugin._toolSends.has('fresh-other'), true, '新鲜无身份 marker 保留')
    assert.equal(plugin._toolSends.has('with-id'), true, '有身份 marker 保留（TTL 内）')
  } finally { plugin.stop() }
})

// ── P2-5：turnKey fallback 四路统一（别名集合同判同标，同回合不双处理）────────
test('R8-5: 统一 turnKey fallback 与别名集合，同回合只落一次 turn_end', async () => {
  const { plugin, logDir } = makePlugin()
  const prompts = []
  const now = Date.now()
  const events = [
    { type: 'turn/start', time: now - 500, data: { turn: 5 } },
    { type: 'user/message', time: now - 490, data: { id: 'm-5', source: { kind: 'user', rpcId: 'rpc-5' } } },
    { type: 'assistant/message', time: now - 300, data: { message: { role: 'assistant', content: [{ type: 'text', text: '普通回复' }] } } },
    { type: 'turn/end', time: now - 290, data: { turn: 5 } },
  ]
  const stub = stubSessions(plugin, prompts, { events })
  plugin.sessionController.inspect = async () => ({ events })
  try {
    plugin._turnTaskByRequest.set('n5', { threadId: 't-1', sessionId: 'session-pin', requestId: 'n5', at: now, kind: 'nudge' })
    // 统一函数：信息缺失场景下 fallback 口径一致
    assert.equal(plugin._unifiedTurnKey(null, { turnNo: 5, nudgeMeta: { requestId: 'n5' } }), 'rpc:n5')
    assert.equal(plugin._unifiedTurnKey(null, { nudgeMeta: { requestId: 'n5' } }), 'rpc:n5')
    assert.deepEqual(plugin._unifiedTurnKey(null, { turnNo: 5, nudgeMeta: null }), 'turn:5')
    const aliases = plugin._turnAliases('session-pin', { turnKey: 'turn:5', turnId: 'turn-5-pin', rpcId: 'n5', turnNo: 5 })
    assert.ok(aliases.includes('session-pin|turn:5') && aliases.includes('session-pin|rpc:n5') && aliases.includes('session-pin|turn-5-pin'))
    // 事件驱动先处理；随后 tick 走同一回合不同 fallback → 不再双 turn_end
    await plugin.handleTurnEndEvent('session-pin', 5)
    stub.state.running = false
    plugin._pipeline = { phase: 'running', history: [] }
    await plugin._tickPipelineOnce()
    const ev = readEventsAt(logDir)
    assert.equal(ev.filter((e) => e.code === 'turn_end' && e.sessionId === 'session-pin').length, 1, '同回合只落一次 turn_end')
  } finally { plugin.stop() }
})

// ── P2-6：归档失败返回真实状态 + seenInbox 不吞名 ────────────────────────────
test('R8-6: _applyTerminalAnnotationFile 归档失败返回 false；恢复后重试成功', async () => {
  const { plugin, home } = makePlugin()
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  recordThread('t-arc', null, 'peer', DEV_B, '归档失败', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
  const ann = buildTerminalAnnotation({ state: 'done', reason: 'quiet_close', reasonCode: 'quiet_close', subjectHint: '归档失败' })
  writeFileSync(join(inbox, 'B-arc.json'), JSON.stringify({
    id: 'term-arc', threadId: 't-arc', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: ann.subject, body: ann.body, noReply: true, ts: new Date().toISOString(),
  }))
  // 阻塞 .processed：同名路径放一个文件 → rename 失败
  const processed = join(inbox, '.processed')
  writeFileSync(processed, 'blocker')
  try {
    const ok1 = plugin._applyTerminalAnnotationFile('B-arc.json', plugin._paths)
    assert.equal(ok1, false, '归档失败返回真实 false（旧实现 return true）')
    assert.ok(existsSync(join(inbox, 'B-arc.json')), '标注留 inbox 待重试')
    unlinkSync(processed)
    const ok2 = plugin._applyTerminalAnnotationFile('B-arc.json', plugin._paths)
    assert.equal(ok2, true, '恢复后归档成功返回 true')
    assert.ok(existsSync(join(inbox, '.processed', 'B-arc.json')))
  } finally { plugin.stop() }
})

test('R8-6: terminal_skip 归档失败从 seenInbox 移除（不永久滞留）', async () => {
  const { plugin, home } = makePlugin()
  writeContacts()
  const prompts = []
  stubSessions(plugin, prompts)
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  recordThread('t-skip-arc', 'session-TH-1', 'peer', DEV_B, '对端线程', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
  const tf = join(home, '.dsh', 'a2a-threads.json')
  const doc = JSON.parse(readFileSync(tf, 'utf8'))
  doc.threads['t-skip-arc'] = { ...doc.threads['t-skip-arc'], state: 'done', initiator: 'peer', origin: 'peer-initiated', closedAt: new Date().toISOString(), closedReason: 'done' }
  writeFileSync(tf, JSON.stringify(doc, null, 2))
  writeFileSync(join(inbox, 'B-skip-arc.json'), JSON.stringify({
    id: 'm-skip-arc', threadId: 't-skip-arc', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: '迟到', body: 'x', ts: new Date().toISOString(),
  }))
  const processed = join(inbox, '.processed')
  writeFileSync(processed, 'blocker')
  plugin.seenInbox = new Set()
  try {
    await plugin.pollInboxNudge()
    await sleep(40)
    assert.equal(plugin.seenInbox?.has('B-skip-arc.json'), false, '归档失败信从 seenInbox 移除')
    assert.ok(existsSync(join(inbox, 'B-skip-arc.json')), '信仍留 inbox')
  } finally { plugin.stop() }
})

// ── P2-7：对端终态标注自动关 pending 卡；deferral/hold 状态变化才打 ──────────
test('R8-7: 对端 expired 标注 → 自动关闭并归档 pending 卡 + 应用标注；hold 日志单次', async () => {
  const { plugin, home, logDir } = makePlugin({ approvalGate: 'on' })
  writeContacts()
  const prompts = []
  stubSessions(plugin, prompts)
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  recordThread('t-pend-term', 'session-TH-1', 'peer', DEV_B, '待批任务', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
  const env = {
    id: 'm-pend-term', threadId: 't-pend-term', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: '高风险', body: '执行', high_risk_op: true, ts: new Date().toISOString(),
  }
  writeFileSync(join(inbox, 'bb-m-pend-term.json'), JSON.stringify(env))
  const v = plugin.approvals.evaluateInboundEnvelope(env, { threadInitiator: 'peer' })
  assert.equal(v.action, 'hold')
  // 对端先 TTL 过期发 expired 标注
  const ann = buildTerminalAnnotation({ state: 'expired', reason: 'task TTL exceeded', reasonCode: 'ttl', subjectHint: '待批任务' })
  writeFileSync(join(inbox, 'B-term-pend.json'), JSON.stringify({
    id: 'term-pend', threadId: 't-pend-term', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: ann.subject, body: ann.body, noReply: true, ts: new Date().toISOString(),
  }))
  plugin.seenInbox = new Set()
  try {
    await plugin.pollInboxNudge()
    await sleep(60)
    assert.equal(plugin.approvals.getApproval(v.approvalId)?.status, 'expired', 'pending 卡被对端终态标注自动关闭')
    assert.ok(!readdirSync(inbox).includes('bb-m-pend-term.json'), '卡名下信封已归档')
    assert.ok(!readdirSync(inbox).includes('B-term-pend.json'), '标注已归档')
    const ev = readEventsAt(logDir)
    assert.ok(ev.some((e) => e.code === 'approval_auto_closed_by_annotation' && e.threadId === 't-pend-term'), '自动关卡日志')
    // 再跑一拍：hold 日志不重复（状态未变）
    const holdCount1 = readEventsAt(logDir).filter((e) => e.code === 'nudge_skipped' && e.reason === 'pending_approval').length
    await plugin.pollInboxNudge()
    const holdCount2 = readEventsAt(logDir).filter((e) => e.code === 'nudge_skipped' && e.reason === 'pending_approval').length
    assert.ok(holdCount1 <= 1, `hold 日志不刷屏（${holdCount1}）`)
    assert.equal(holdCount2, holdCount1, '重复 tick 不再打 hold 日志')
  } finally { plugin.stop() }
})

test('R8-7: 本地 sweepExpired 过期补发终态标注（approval_expired_notified + outbox）', async () => {
  const { plugin, home, logDir } = makePlugin({ approvalGate: 'on' })
  writeContacts()
  try {
    const env = {
      id: 'm-local-exp', threadId: 't-local-exp', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '本地过期', body: 'x', high_risk_op: true, ts: new Date().toISOString(),
    }
    const v = plugin.approvals.evaluateInboundEnvelope(env, { threadInitiator: 'peer', ttlMs: 1 })
    assert.equal(v.action, 'hold')
    await sleep(10)
    const n = plugin._notifyExpiredApprovals(plugin._paths)
    assert.equal(n, 1, '过期卡补发一次标注')
    assert.equal(plugin._notifyExpiredApprovals(plugin._paths), 0, '同卡不重复通知')
    const outbox = join(home, '.dsh', 'a2a-data', 'outbox')
    const out = existsSync(outbox) ? readdirSync(outbox).map((f) => JSON.parse(readFileSync(join(outbox, f), 'utf8'))) : []
    assert.ok(out.some((e) => e.threadId === 't-local-exp' && String(e.body).includes('state=expired')), 'outbox 有 expired 终态标注')
    assert.ok(readEventsAt(logDir).some((e) => e.code === 'approval_expired_notified' && e.threadId === 't-local-exp'))
  } finally { plugin.stop() }
})

// ── P2-8：重试日志降噪 + outbox TTL/上限 + 无路由退避 ─────────────────────────
test('R8-8: dispatch_attempt 首次 info/重试 debug；outbox TTL 与上限清理记事件', async () => {
  const home = makeHome()
  const logDir = join(home, 'logs')
  const log = createLogger({ logLevel: 'debug', logDir })
  const oldTs = new Date(Date.now() - 25 * 3600_000).toISOString()
  const entries = [
    { name: 'old.json', envelope: { id: 'm-old-ttl', threadId: 't-old', toDeviceId: DEV_B, ts: oldTs } },
    { name: 'a.json', envelope: { id: 'm-a', threadId: 't-a', toDeviceId: DEV_B, ts: new Date(Date.now() - 3000).toISOString() } },
    { name: 'b.json', envelope: { id: 'm-b', threadId: 't-b', toDeviceId: DEV_B, ts: new Date(Date.now() - 2000).toISOString() } },
    { name: 'c.json', envelope: { id: 'm-c', threadId: 't-c', toDeviceId: DEV_B, ts: new Date(Date.now() - 1000).toISOString() } },
  ]
  let removed = []
  let sends = 0
  const io = {
    home: () => home, displayName: () => 'A', selfDeviceId: () => DEV_A,
    listOutbox: () => entries.filter((e) => !removed.includes(e.name)),
    removeOutbox: (n) => { removed.push(n); return true },
    onDelivered: () => {}, lastActivityOf: () => null, deliveredMarks: () => ({}), readEnvelope: () => null,
    writeInboundEnvelope: () => {}, envelopeDirs: () => [],
  }
  // 用 fake pairing 简化：authorized + credential
  const edge = createEdgeServices({ selfName: 'A', pluginVer: '0.1.0', dataDir: join(home, 'edge'), log, outboxTtlMs: 24 * 3600_000, outboxMaxCount: 2 }, io)
  try {
    edge.pairing.getTrust = () => 'authorized'
    edge.pairing.credentialFor = () => 'cred'
    edge.dataplane.sendEnvelope = async () => {
      sends += 1
      return sends <= 4 ? { ok: false, status: 503, retryable: true, reason: 'peer 503' } : { ok: true, status: 200 }
    }
    await edge.flushOutbox()
    await edge.flushOutbox()
    await edge.flushOutbox()
    const ev1 = readEventsAt(logDir)
    assert.ok(ev1.some((e) => e.code === 'outbox_expired' && e.envelopeId === 'm-old-ttl'), 'TTL 过期清理事件')
    assert.ok(ev1.some((e) => e.code === 'outbox_evicted'), '超上限淘汰事件')
    assert.ok(removed.includes('old.json') && removed.includes('a.json'), '最旧信封被清（TTL/上限）')
    const attempts = ev1.filter((e) => e.code === 'dispatch_attempt' && e.envelopeId === 'm-b')
    assert.ok(attempts.length >= 2, '多次尝试')
    assert.equal(attempts[0].level, 'info', '首次尝试 info')
    assert.equal(attempts[1].level, 'debug', '重试降 debug')
    const fails = ev1.filter((e) => e.code === 'dispatch_failed' && e.envelopeId === 'm-b')
    assert.ok(fails.length >= 2, '多次失败')
    assert.equal(fails[0].level, 'warn')
    assert.equal(fails[1].level, 'debug')
  } finally { edge.stop() }
})

test('R8-8: dataplane peer_send_failed 首次 warn 后续 debug；无路由 flush 退避跳过', async () => {
  const logDir = makeTmpLog()
  const log = createLogger({ logLevel: 'debug', logDir })
  const dp = createDataplane({ filesRoot: join(logDir, 'files') }, null, { log, peerRoute: () => null })
  try {
    const r1 = await dp.postToPeer(DEV_B, '/a2a/message', { a: 1 }, { envelopeId: 'm-noroute' })
    const r2 = await dp.postToPeer(DEV_B, '/a2a/message', { a: 1 }, { envelopeId: 'm-noroute' })
    assert.equal(r1.ok, false); assert.equal(r2.ok, false)
    const ev = readEventsAt(logDir).filter((e) => e.code === 'peer_send_failed' && e.envelopeId === 'm-noroute')
    assert.equal(ev.length, 2)
    assert.equal(ev[0].level, 'warn', '首次失败 warn')
    assert.equal(ev[1].level, 'debug', '重复失败降 debug')
  } finally { dp.stop() }
})

function makeTmpLog() {
  const d = mkdtempSync(join(tmpdir(), 'a2a-r8-log-'))
  HOMES.push(d)
  return d
}

test('R8-8: 无路由 flush 退避跳过尝试；pair_send_attempt 重试降 debug', async () => {
  const home = makeHome()
  const logDir = join(home, 'logs')
  const log = createLogger({ logLevel: 'debug', logDir })
  const entries = [{ name: 'n.json', envelope: { id: 'm-nr', threadId: 't-nr', toDeviceId: DEV_B, ts: new Date().toISOString() } }]
  let sends = 0
  const io = {
    home: () => home, displayName: () => 'A', selfDeviceId: () => DEV_A,
    listOutbox: () => entries, removeOutbox: () => true, onDelivered: () => {},
    lastActivityOf: () => null, deliveredMarks: () => ({}), readEnvelope: () => null,
    writeInboundEnvelope: () => {}, envelopeDirs: () => [],
  }
  const edge = createEdgeServices({ selfName: 'A', pluginVer: '0.1.0', dataDir: join(home, 'edge'), log }, io)
  try {
    edge.pairing.getTrust = () => 'authorized'
    edge.pairing.credentialFor = () => 'cred'
    edge.dataplane.sendEnvelope = async () => { sends += 1; return { ok: false, retryable: true, reason: 'peer not reachable via discovery cache (no route)' } }
    await edge.flushOutbox()
    await edge.flushOutbox()
    assert.equal(sends, 1, '无路由退避：第二次 flush 跳过尝试')
    const ev = readEventsAt(logDir)
    assert.ok(ev.some((e) => e.code === 'dispatch_skipped' && e.reason === 'no_route_backoff'), '记录 no_route_backoff 跳过')
  } finally { edge.stop() }

  // pair_send_attempt：首次 info，重试 debug
  const logDir2 = join(home, 'logs2')
  const log2 = createLogger({ logLevel: 'debug', logDir: logDir2 })
  const io2 = {
    home: () => home, displayName: () => 'A', selfDeviceId: () => DEV_A, seedContact: () => {},
    readEnvelope: null, envelopeDirs: () => [], writeInboundEnvelope: () => {},
    onInboundActivity: () => {}, listOutbox: () => [], onDelivered: () => {},
    lastActivityOf: () => null, deliveredMarks: () => ({}),
  }
  const edge2 = createEdgeServices({ selfName: 'A', pluginVer: '0.1.0', dataDir: join(home, 'edge2'), log: log2, p3: { pairRetryIntervalMs: 60000, pairRetryTtlMs: 60000 } }, io2)
  try {
    edge2.discovery.getPeer = () => ({ ip: '127.0.0.1', pairPort: 1 })
    let posts = 0
    edge2.dataplane.postToPeer = async () => { posts += 1; return { ok: false, retryable: true, reason: 'EHOSTUNREACH' } }
    const init = edge2.pairInitiate(DEV_B, 'retry-log')
    assert.equal(init.ok, true)
    await sleep(30)
    await edge2._retryPairOut()
    await edge2._retryPairOut()
    assert.ok(posts >= 2, '重试确实发起')
    const atts = readEventsAt(logDir2).filter((e) => e.code === 'pair_send_attempt' && e.requestId === init.requestId)
    assert.ok(atts.length >= 2, 'pair_send_attempt 多次')
    assert.equal(atts[0].level, 'info', '首次 pair_send_attempt info')
    assert.equal(atts[1].level, 'debug', '重试 pair_send_attempt debug')
  } finally { edge2.stop() }
})

// ── P2-9：logger 文件写全级别，仅 stdout 按 level 过滤 ───────────────────────
test('R8-9: info 级 debug 落文件不进 stdout；error 级 info 落文件不进 stdout', () => {
  const dir = makeTmpLog()
  const origWarn = console.warn; const origErr = console.error
  const warns = []; const errors = []
  console.warn = (...a) => { warns.push(a.join(' ')) }
  console.error = (...a) => { errors.push(a.join(' ')) }
  try {
    const log = createLogger({ logLevel: 'info', logDir: dir })
    log.event('debug', 'dbg_only', { note: 'file only' })
    assert.equal(warns.length, 0, 'debug 不进 stdout')
    assert.ok(readEventsAt(dir).some((e) => e.code === 'dbg_only' && e.level === 'debug'), 'debug 落文件')
    log.event('info', 'info_out', {})
    assert.equal(warns.length, 1, 'info 进 stdout')
    log.setLevel('error')
    const before = warns.length
    log.event('warn', 'warn_now_file_only', {})
    assert.equal(warns.length, before, 'warn 被 stddown 过滤')
    assert.ok(readEventsAt(dir).some((e) => e.code === 'warn_now_file_only' && e.level === 'warn'), 'warn 仍落文件')
    log.event('error', 'err_out', {})
    assert.equal(errors.length, 1, 'error 走 console.error')
    assert.equal(warns.length, before, 'error 不重复走 console.warn')
  } finally { console.warn = origWarn; console.error = origErr }
})

// ── P2-10：reply_received 带 origin 字段 ─────────────────────────────────────
test('R8-10: reply_received 两条路径均带 origin 字段', async () => {
  const { plugin, home, logDir } = makePlugin()
  writeContacts()
  const prompts = []
  stubSessions(plugin, prompts, { created: [{ id: 'session-TH-1' }] })
  plugin.watchTurnDispatch = () => {}
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  recordThread('t-origin', 'session-TH-1', 'self', DEV_A, '来源测试', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
  writeFileSync(join(inbox, 'B-origin.json'), JSON.stringify({
    id: 'm-origin', threadId: 't-origin', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: '结果', body: '结果正文', ts: new Date().toISOString(),
  }))
  plugin.seenInbox = new Set()
  try {
    await plugin.pollInboxNudge()
    await sleep(80)
    const ev = readEventsAt(logDir)
    const rr = ev.find((e) => e.code === 'reply_received' && e.envelopeId === 'm-origin')
    assert.ok(rr, 'reply_received 存在')
    assert.ok('origin' in rr, '带 origin 字段')
    assert.equal(rr.origin, 'user-initiated', 'origin 取实际线程来源')
  } finally { plugin.stop() }
})

// ── P2-11：内存上限（容量裁剪 + 过期清理）────────────────────────────────────
test('R8-11: 状态表容量上限生效，过期项按时间裁剪', async () => {
  const { plugin } = makePlugin()
  try {
    const now = Date.now()
    // 直接灌满各表，调用统一裁剪
    for (let i = 0; i < 600; i++) {
      plugin._toolSends.set('s' + i, { at: now, envelopeId: 'e' + i, turnKey: 'rpc:' + i })
      plugin._guardState.set('g' + i, { windowStart: now, count: 0 })
      plugin._guardSentAt.set('g' + i, now)
      plugin._fenceScanWatermark.set('f' + i, 1)
      plugin._turnTaskByRequest.set('r' + i, { threadId: 't' + i, sessionId: 's', requestId: 'r' + i, at: now })
      plugin._presetInjected.set('p' + i, now)
      plugin._inboundSigs.set('i' + i, { name: 'n', at: now })
    }
    for (let i = 0; i < 2500; i++) {
      plugin._forceNone.set('t' + i, now + 60_000)
      plugin._exchanges.set('t' + i, [{ dir: 'in', len: 1, at: now }])
      plugin._loopWarnAt.set('t' + i, now)
      plugin._loopPause.set('t' + i, now + 60_000)
      plugin._reportedThreads.add('th' + i)
      plugin._outboundSigs.set('o' + i, now)
    }
    plugin._forceNone.set('expired-fn', now - 1)
    plugin._loopPause.set('expired-lp', now - 1)
    plugin._loopWarnAt.set('old-lw', now - 2 * 3600_000)
    plugin._toolSends.set('expired-ts', { at: now - 31 * 60_000, turnKey: 'rpc:x' })
    plugin._turnTaskByRequest.set('expired-rm', { threadId: 't', sessionId: 's', requestId: 'expired-rm', at: now - 31 * 60_000 })
    plugin._enforceMemoryCaps(now)
    assert.ok(plugin._toolSends.size <= 512, `_toolSends cap (${plugin._toolSends.size})`)
    assert.ok(!plugin._toolSends.has('expired-ts'), 'TTL 过期 toolSends 被清')
    assert.ok(plugin._guardState.size <= 512)
    assert.ok(plugin._guardSentAt.size <= 512)
    assert.ok(plugin._forceNone.size <= 2000 && !plugin._forceNone.has('expired-fn'))
    assert.ok(plugin._exchanges.size <= 2000)
    assert.ok(plugin._loopWarnAt.size <= 2000 && !plugin._loopWarnAt.has('old-lw'))
    assert.ok(plugin._loopPause.size <= 2000 && !plugin._loopPause.has('expired-lp'))
    assert.ok(plugin._reportedThreads.size <= 2000)
    assert.ok(plugin._fenceScanWatermark.size <= 512)
    assert.ok(plugin._turnTaskByRequest.size <= 512 && !plugin._turnTaskByRequest.has('expired-rm'))
    assert.ok(plugin._inboundSigs.size <= 500)
  } finally { plugin.stop() }
})

// ── P2-12：package files/peerDependencies + 宿主路径占位化 ─────────────────────
test('R8-12: package files 白名单/peerDependencies；deploy/docs 不再含本机绝对路径', () => {
  const pkg = JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8'))
  assert.ok(Array.isArray(pkg.files), 'files 白名单')
  for (const need of ['lib/', 'cordis.patch.yml', 'deploy/', 'docs/', 'package.json']) {
    assert.ok(pkg.files.includes(need), `files 含 ${need}`)
  }
  assert.ok(!pkg.files.some((f) => f.startsWith('test')), '测试不打进运行包')
  assert.equal(pkg.dependencies, undefined, '不新增需安装的 npm 依赖')
  assert.ok(pkg.peerDependencies?.['@deepseek-ai/dsh-tools'], 'peerDependencies 声明宿主 dsh-tools')
  assert.ok(pkg.peerDependencies?.['@deepseek-ai/dsh-typert-protocol'], 'peerDependencies 声明宿主 typert-protocol')
  assert.ok(pkg.peerDependencies?.['zod'], 'peerDependencies 声明 zod')
  // lib 外部 import 全部在 peerDependencies 内（或 node: 内置 / 相对路径）
  const ext = new Set()
  for (const f of ['lib/index.js', 'lib/typert.host.js', 'lib/preset-bridge.mjs']) {
    const src = readFileSync(join(HERE, '..', f), 'utf8')
    for (const m of src.matchAll(/^import\s.+from\s+['"]([^'"]+)['"]/gm)) {
      const spec = m[1]
      if (spec.startsWith('.') || spec.startsWith('node:')) continue
      ext.add(spec)
    }
  }
  for (const spec of ext) assert.ok(Object.prototype.hasOwnProperty.call(pkg.peerDependencies, spec), `外部依赖 ${spec} 已声明 peer`)
  // 本机绝对路径零残留
  for (const rel of ['deploy/instance-a.yml', 'deploy/instance-b.yml', 'deploy/instance-t.yml', 'deploy/bootstrap-remote.md', 'docs/isolation.md']) {
    const txt = readFileSync(join(HERE, '..', rel), 'utf8')
    assert.ok(!/C:\/Users\/20664|D:\/workbench|D:\\workbench|D:\/Software|D:\/edge-/.test(txt), `${rel} 不含本机绝对路径`)
  }
  assert.match(readFileSync(join(HERE, '..', 'deploy/instance-a.yml'), 'utf8'), /<your-data-dir>/)
  assert.match(readFileSync(join(HERE, '..', 'docs/isolation.md'), 'utf8'), /<dsh-install-root>/)
})
