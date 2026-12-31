// 第 7 轮真机定向复验修复批（主机侧 R7#1-#5）
//   R7#1 终态标注不得抢跑未消费回信：同拍先处理普通信封再应用标注；同线程仍有
//        未消费普通信封时暂缓关闭/归档；回信先 nudge/pinned_report，回信不被
//        terminal_skip 静默归档。
//   R7#2 任意入站信封即时唤醒（dataplane intake / watchUnread / approvalDecide）。
//   R7#3 两阶段终态 + 禁止吞回信：已转终态的 user-initiated 回信仍投递回报；
//        丢弃回信打 warn reply_dropped_terminal；无回报告警 thread_closed_without_report。
//   R7#4 拒绝路径补 thread_closed 日志（无本地账本行显式 no_local_thread，不造幽灵行）。
//   R7#5 置顶回报回合 turn_end 经归属表（kind=report）回查 threadId。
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
const { A2AEdgeCollabPlugin, A2AContactsService, recordThread } = await import('../lib/index.js')
const { buildTerminalAnnotation } = await import('../lib/lifecycle.mjs')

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
  const home = mkdtempSync(join(tmpdir(), 'a2a-r7-'))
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

function contactsA() {
  writeFileSync(join(process.env.USERPROFILE, '.dsh', 'a2a-contacts.json'), JSON.stringify({
    schemaVer: 1,
    contacts: { [DEV_A]: { deviceId: DEV_A, displayName: '对外智能体-A', createdAt: 'x', updatedAt: 'x' } },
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
  const cwd = plugin.cfg?.workspaceRoot ?? join(process.env.USERPROFILE, 'ws')
  plugin.edgeSessionId = opts.edgeSessionId ?? 'session-pin'
  plugin.sessionController = {
    list: async () => ({
      items: [
        { sessionId: plugin.edgeSessionId, cwd, running: false },
        ...created.map((c) => ({ sessionId: c.id, cwd, running: false })),
      ],
    }),
    create: async (req) => { const id = 'session-TH-' + (created.length + 1); created.push({ id, req }); return { sessionId: id } },
    rename: async (r) => ({ title: r?.title ?? '' }),
    prompt: async (req) => { prompts.push(req); return { accepted: true } },
    inspect: async () => ({ events: opts.events ?? [] }),
    projections: async () => ({ values: {} }),
  }
  return created
}

function threadsLedger(dataDir) {
  try { return JSON.parse(readFileSync(join(dataDir, 'a2a-threads.json'), 'utf8')) } catch { return {} }
}

function inboxIn(dataDir) {
  try { return readdirSync(join(dataDir, 'a2a-data', 'inbox')).filter((n) => n.endsWith('.json')) } catch { return [] }
}

async function waitUntil(fn, timeoutMs = 1200, stepMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return true
    await sleep(stepMs)
  }
  return false
}

// ── R7#1 ①：同拍回信 + 终态标注（标注文件名字典序在前）→ 回信先 nudge，线程后按标注收口 ─
test('R7#1①: 同拍回信与终态标注 → 回信先 nudge/pinned_report，后按标注关闭 done，回信不被 terminal_skip 归档', async () => {
  const { plugin, home, logDir } = makePlugin()
  contactsB()
  const prompts = []
  stubSessions(plugin, prompts)
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  recordThread('t-r7-reply', null, 'self', DEV_A, '算 17×23', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
  const ann = buildTerminalAnnotation({ state: 'done', reason: 'quiet_close', reasonCode: 'quiet_close', subjectHint: '算 17×23' })
  // 标注文件名排在回信前（旧实现按 readdir 顺序先应用标注 → 回信被 terminal_skip 归档）
  writeFileSync(join(inbox, 'aaa-term-r7.json'), JSON.stringify({
    id: 'term-r7-1', threadId: 't-r7-reply', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: ann.subject, body: ann.body, noReply: true, ts: new Date().toISOString(),
  }))
  writeFileSync(join(inbox, 'zzz-reply-r7.json'), JSON.stringify({
    id: 'm-r7-reply-1', threadId: 't-r7-reply', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: '结果', body: '17×23=391', ts: new Date().toISOString(),
  }))
  plugin.seenInbox = new Set()
  try {
    await plugin.pollInboxNudge()
    await sleep(180)
    const ev = readEventsAt(logDir)
    const admitted = ev.find((e) => e.code === 'nudge_admitted' && e.threadId === 't-r7-reply')
    assert.ok(admitted, '回信进入 nudge')
    assert.ok(admitted.envelopeIds.includes('m-r7-reply-1'), 'nudge_admitted 含回信 envelopeId')
    const injected = ev.find((e) => e.code === 'injected_collab' && e.threadId === 't-r7-reply')
    assert.ok(injected && injected.envelopeIds.includes('m-r7-reply-1'), 'injected_collab 含回信 envelopeId')
    assert.ok(ev.some((e) => e.code === 'reply_received' && e.envelopeId === 'm-r7-reply-1'), 'reply_received 触发')
    assert.ok(ev.some((e) => e.code === 'pinned_report_skip' && e.threadId === 't-r7-reply' && e.status === 'skipped' && e.reason === 'same_as_nudge'), '同会话 pinned_report_skip 触发（nudge 单条覆盖回报）')
    // r35：回信注入与结果回报均落线程家会话（物化后的绑定会话；rail 零流量）
    const ledR71 = JSON.parse(readFileSync(join(process.env.USERPROFILE, '.dsh', 'a2a-threads.json'), 'utf8'))
    const homeSidR71 = String(ledR71.threads?.['t-r7-reply']?.sessionId ?? '')
    assert.ok(homeSidR71 && homeSidR71 !== 'session-pin', '家会话已物化且非 rail')
    assert.ok(prompts.some((p) => p.sessionId === homeSidR71 && /17×23=391/.test(JSON.stringify(p.content))), '回信注入线程家会话（r35 直航）')
    assert.ok(prompts.some((p) => p.sessionId === homeSidR71 && /正文：17×23=391/.test(JSON.stringify(p.content))), '家会话收到结果回报（并入 nudge 单条 followup）')
    assert.ok(!ev.some((e) => e.code === 'thread_terminal_skip' && e.threadId === 't-r7-reply'), '回信不得被 thread_terminal_skip 归档')
    const replySettled = ev.find((e) => e.code === 'envelope_settled' && e.envelopeId === 'm-r7-reply-1')
    assert.ok(replySettled && replySettled.reason !== 'terminal_thread', '回信按 nudge_consumed 归档而非 terminal_thread')
    // r34-F3：标注道 reasonCode 透传对端真实 code（本例=quiet_close），不再硬码
    const closed = ev.find((e) => e.code === 'thread_closed' && e.threadId === 't-r7-reply' && e.reasonCode === 'quiet_close')
    assert.ok(closed && closed.state === 'done', '之后线程按标注关闭 done（reasonCode=对端真实 code）')
    const annEv = ev.find((e) => e.code === 'thread_terminal_annotation' && e.threadId === 't-r7-reply')
    assert.ok(annEv && annEv.state === 'done', '终态标注已应用')
    const iAdmit = ev.findIndex((e) => e.code === 'nudge_admitted' && e.threadId === 't-r7-reply')
    const iReport = ev.findIndex((e) => e.code === 'pinned_report_skip' && e.threadId === 't-r7-reply')
    const iAnn = ev.findIndex((e) => e.code === 'thread_terminal_annotation' && e.threadId === 't-r7-reply')
    assert.ok(iAdmit >= 0 && iReport > iAdmit, 'nudge 先于 pinned_report_skip（回报判定）')
    assert.ok(iAnn > iReport, 'nudge/回报判定完成后才应用终态标注（两阶段顺序）')
    assert.equal(threadsLedger(join(home, '.dsh')).threads?.['t-r7-reply']?.state, 'done', '线程账本 done')
    assert.ok(existsSync(join(inbox, '.processed', 'zzz-reply-r7.json')), '回信已消费归档')
    assert.ok(existsSync(join(inbox, '.processed', 'aaa-term-r7.json')), '标注已归档')
  } finally { await plugin.stop() }
})

// ── R7#1 ②：仅有标注无普通信 → 正常关闭；user-initiated 无回报关闭告警 ─────────
test('R7#1②: 仅有终态标注 → 正常收口归档不 nudge；user-initiated done 无回报关闭打 warn', async () => {
  const { plugin, home, logDir } = makePlugin()
  contactsB()
  const prompts = []
  stubSessions(plugin, prompts)
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  recordThread('t-r7-solo', null, 'self', DEV_A, '单独标注', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
  const ann = buildTerminalAnnotation({ state: 'done', reason: 'quiet_close', reasonCode: 'quiet_close', subjectHint: '单独标注' })
  writeFileSync(join(inbox, 'B-term-solo.json'), JSON.stringify({
    id: 'term-r7-solo', threadId: 't-r7-solo', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: ann.subject, body: ann.body, noReply: true, ts: new Date().toISOString(),
  }))
  plugin.seenInbox = new Set()
  try {
    await plugin.pollInboxNudge()
    await sleep(80)
    assert.equal(threadsLedger(join(home, '.dsh')).threads?.['t-r7-solo']?.state, 'done', '标注即收口')
    assert.equal(prompts.length, 0, '标注不进 nudge')
    const ev = readEventsAt(logDir)
    assert.ok(ev.some((e) => e.code === 'thread_terminal_annotation' && e.threadId === 't-r7-solo' && e.state === 'done'))
    assert.ok(!ev.some((e) => e.code === 'terminal_annotation_deferred'), '无普通信不暂缓')
    assert.ok(existsSync(join(inbox, '.processed', 'B-term-solo.json')), '标注归档')
    assert.ok(ev.some((e) => e.level === 'warn' && e.code === 'thread_closed_without_report' && e.threadId === 't-r7-solo'), 'user-initiated done 无回报关闭告警')
  } finally { await plugin.stop() }
})

// ── R8#1：拒绝/中止收口（非 done）不得误报 thread_closed_without_report ───────
test('R8#1: 拒绝标注收口 aborted 不打 thread_closed_without_report；expired 同样不打', async () => {
  const { plugin, home, logDir } = makePlugin()
  contactsB()
  const prompts = []
  stubSessions(plugin, prompts)
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  recordThread('t-r8-reject', null, 'self', DEV_A, '被拒任务', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
  recordThread('t-r8-expired', null, 'self', DEV_A, '过期任务', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
  const annRejected = buildTerminalAnnotation({ state: 'aborted', reason: '对端审批结论：rejected', approvalId: 'apr-r8', outcome: 'rejected', reasonCode: 'approval_rejected', subjectHint: '被拒任务' })
  writeFileSync(join(inbox, 'B-term-r8-reject.json'), JSON.stringify({
    id: 'term-r8-reject', threadId: 't-r8-reject', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: annRejected.subject, body: annRejected.body, noReply: true, ts: new Date().toISOString(),
  }))
  const annExpired = buildTerminalAnnotation({ state: 'expired', reason: 'task TTL exceeded', reasonCode: 'ttl', subjectHint: '过期任务' })
  writeFileSync(join(inbox, 'B-term-r8-expired.json'), JSON.stringify({
    id: 'term-r8-expired', threadId: 't-r8-expired', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: annExpired.subject, body: annExpired.body, noReply: true, ts: new Date().toISOString(),
  }))
  plugin.seenInbox = new Set()
  try {
    await plugin.pollInboxNudge()
    await sleep(80)
    const threads = threadsLedger(join(home, '.dsh')).threads
    assert.equal(threads?.['t-r8-reject']?.state, 'aborted', '拒绝标注收口 aborted')
    assert.equal(threads?.['t-r8-expired']?.state, 'expired', '过期标注收口 expired')
    const ev = readEventsAt(logDir)
    assert.ok(ev.some((e) => e.code === 'thread_closed' && e.threadId === 't-r8-reject' && e.state === 'aborted'), '拒绝有 thread_closed 日志')
    assert.ok(!ev.some((e) => e.code === 'thread_closed_without_report' && e.threadId === 't-r8-reject'), 'aborted 收口不得误报 thread_closed_without_report')
    assert.ok(!ev.some((e) => e.code === 'thread_closed_without_report' && e.threadId === 't-r8-expired'), 'expired 收口不得误报 thread_closed_without_report')
  } finally { await plugin.stop() }
})

// ── R7#1 ③：标注先到（旧 mtime/文件序在前）、普通信后到但已在 inbox 未处理 → 不丢信 ──
test('R7#1③: 标注先到、普通回信后到但已在 inbox → 暂缓标注，回信不丢', async () => {
  const { plugin, home, logDir } = makePlugin()
  contactsB()
  const prompts = []
  stubSessions(plugin, prompts)
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  recordThread('t-r7-late', null, 'self', DEV_A, '后到回信', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
  const ann = buildTerminalAnnotation({ state: 'done', reason: 'quiet_close', reasonCode: 'quiet_close', subjectHint: '后到回信' })
  const annPath = join(inbox, 'aaa-term-late.json')
  const replyPath = join(inbox, 'zzz-reply-late.json')
  writeFileSync(annPath, JSON.stringify({
    id: 'term-r7-late', threadId: 't-r7-late', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: ann.subject, body: ann.body, noReply: true, ts: new Date().toISOString(),
  }))
  writeFileSync(replyPath, JSON.stringify({
    id: 'm-r7-reply-late', threadId: 't-r7-late', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: '结果', body: '任务结果：17×23=391', ts: new Date().toISOString(),
  }))
  const old = new Date(Date.now() - 5000)
  utimesSync(annPath, old, old) // 标注更早到达
  plugin.seenInbox = new Set()
  try {
    await plugin.pollInboxNudge()
    await sleep(180)
    const ev = readEventsAt(logDir)
    assert.ok(ev.some((e) => e.code === 'terminal_annotation_deferred' && e.threadId === 't-r7-late'), '标注因未消费回信暂缓')
    assert.ok(ev.some((e) => e.code === 'nudge_admitted' && e.envelopeIds.includes('m-r7-reply-late')), '回信正常 nudge')
    assert.ok(ev.some((e) => e.code === 'reply_received' && e.envelopeId === 'm-r7-reply-late'), 'reply_received')
    assert.ok(ev.some((e) => e.code === 'pinned_report_skip' && e.threadId === 't-r7-late' && e.reason === 'same_as_nudge'), '同会话 pinned_report_skip（nudge 单条覆盖回报）')
    assert.ok(!ev.some((e) => e.code === 'thread_terminal_skip' && e.threadId === 't-r7-late'), '无 terminal_skip')
    assert.equal(threadsLedger(join(home, '.dsh')).threads?.['t-r7-late']?.state, 'done', '消费完后按标注关闭 done')
    assert.ok(existsSync(join(inbox, '.processed', 'zzz-reply-late.json')), '回信归档')
    assert.ok(existsSync(join(inbox, '.processed', 'aaa-term-late.json')), '标注归档')
  } finally { await plugin.stop() }
})

// ── R7#3：标注先到已让线程转终态，user-initiated 回信后到 → 仍投递回报不丢信 ───
test('R7#3: 线程已终态后 user-initiated 回信到达 → 仍投递 pinned_report（不 terminal_skip 静默归档）', async () => {
  const { plugin, home, logDir } = makePlugin()
  contactsB()
  const prompts = []
  stubSessions(plugin, prompts)
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  recordThread('t-r7-then', null, 'self', DEV_A, '先标注后回信', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
  const ann = buildTerminalAnnotation({ state: 'done', reason: 'quiet_close', reasonCode: 'quiet_close', subjectHint: '先标注后回信' })
  writeFileSync(join(inbox, 'B-term-then.json'), JSON.stringify({
    id: 'term-r7-then', threadId: 't-r7-then', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: ann.subject, body: ann.body, noReply: true, ts: new Date().toISOString(),
  }))
  plugin.seenInbox = new Set()
  try {
    await plugin.pollInboxNudge()
    await sleep(80)
    assert.equal(threadsLedger(join(home, '.dsh')).threads?.['t-r7-then']?.state, 'done', '先到的标注已收口线程')
    const before = prompts.length
    // 标注已消费后回信才到达（仍是未消费 inbox 信封）
    writeFileSync(join(inbox, 'B-reply-then.json'), JSON.stringify({
      id: 'm-r7-then', threadId: 't-r7-then', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '结果', body: '17×23=391（迟到结果）', ts: new Date().toISOString(),
    }))
    await plugin.pollInboxNudge()
    await sleep(150)
    const ev = readEventsAt(logDir)
    assert.ok(!ev.some((e) => e.code === 'thread_terminal_skip' && e.threadId === 't-r7-then'), '不对 user-initiated 回信做 terminal_skip 静默归档')
    assert.ok(ev.some((e) => e.code === 'reply_received' && e.envelopeId === 'm-r7-then'), '迟到回信记 reply_received')
    assert.ok(ev.some((e) => e.code === 'terminal_report_delivered' && e.threadId === 't-r7-then'), '终态线程回报投递日志')
    assert.ok(ev.some((e) => e.code === 'pinned_report' && e.threadId === 't-r7-then' && e.status === 'queued'), '置顶回报仍投递')
    assert.ok(prompts.length > before && prompts.some((p) => p.sessionId === 'session-pin' && /迟到结果/.test(JSON.stringify(p.content))), '置顶会话收到迟到结果')
    const settled = ev.find((e) => e.code === 'envelope_settled' && e.envelopeId === 'm-r7-then')
    assert.ok(settled && settled.reason === 'terminal_report_delivered', '归档原因=已回报')
    assert.ok(existsSync(join(inbox, '.processed', 'B-reply-then.json')), '回信归档')
  } finally { await plugin.stop() }
})

// ── R7#3：终态线程回信无法回报（非 user-initiated）→ warn reply_dropped_terminal ─
test('R7#3: 终态线程回信被丢弃时打 warn reply_dropped_terminal（envelopeId/threadId/state）', async () => {
  const { plugin, home, logDir } = makePlugin()
  contactsB()
  const prompts = []
  stubSessions(plugin, prompts)
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  recordThread('t-r7-drop', 'session-TH-1', 'peer', DEV_B, '对端线程', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
  const tf = join(home, '.dsh', 'a2a-threads.json')
  const doc = JSON.parse(readFileSync(tf, 'utf8'))
  doc.threads['t-r7-drop'] = { ...doc.threads['t-r7-drop'], state: 'done', initiator: 'peer', origin: 'peer-initiated', closedAt: new Date().toISOString(), closedReason: 'done', closedReasonCode: 'quiet_close' }
  writeFileSync(tf, JSON.stringify(doc, null, 2))
  writeFileSync(join(inbox, 'B-drop.json'), JSON.stringify({
    id: 'm-r7-drop', threadId: 't-r7-drop', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: '迟到请求', body: '请继续', ts: new Date().toISOString(),
  }))
  plugin.seenInbox = new Set()
  try {
    await plugin.pollInboxNudge()
    await sleep(80)
    const ev = readEventsAt(logDir)
    const drop = ev.find((e) => e.code === 'reply_dropped_terminal' && e.envelopeId === 'm-r7-drop')
    assert.ok(drop, 'reply_dropped_terminal warn 日志')
    assert.equal(drop.level, 'warn')
    assert.equal(drop.threadId, 't-r7-drop')
    assert.equal(drop.state, 'done')
    assert.ok(ev.some((e) => e.code === 'thread_terminal_skip' && e.threadId === 't-r7-drop'), 'peer-initiated 仍按 terminal_skip 归档')
    assert.equal(prompts.length, 0, '不 nudge')
    assert.ok(existsSync(join(inbox, '.processed', 'B-drop.json')), '归档')
  } finally { await plugin.stop() }
})

// ── R7#2：任意新入站信封（非标注）watchUnread 即时唤醒，<1s 处理 ─────────────
test('R7#2: 普通入站信封到达 → watchUnread 即时唤醒 poller，<1s 完成 nudge', async () => {
  const { plugin, home, logDir } = makePlugin()
  contactsB()
  const prompts = []
  stubSessions(plugin, prompts)
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  recordThread('t-r7-wake', null, 'peer', DEV_B, '唤醒测试', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
  plugin.seenInbox = new Set()
  try {
    await plugin.watchUnread() // baseline（空 inbox）
    const t0 = Date.now()
    writeFileSync(join(inbox, 'B-wake.json'), JSON.stringify({
      id: 'm-r7-wake', threadId: 't-r7-wake', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '唤醒', body: '请立刻处理', noReply: false, ts: new Date().toISOString(),
    }))
    await plugin.watchUnread()
    const done = await waitUntil(() => readEventsAt(logDir).some((e) => e.code === 'nudge_admitted' && e.envelopeIds.includes('m-r7-wake')), 1000, 5)
    const elapsed = Date.now() - t0
    assert.ok(done, '新入站信封被即时唤醒处理（不等 20s tick）')
    assert.ok(elapsed < 1000, `处理耗时 <1s（实测 ${elapsed}ms）`)
    const ev = readEventsAt(logDir)
    assert.ok(ev.some((e) => e.code === 'inbox_wake' && e.reason === 'inbound_watch'), 'inbox_wake reason=inbound_watch')
    assert.ok(ev.some((e) => e.code === 'reply_received' && e.envelopeId === 'm-r7-wake'), 'reply_received')
  } finally { await plugin.stop() }
})

// ── R7#2：approvalDecide 批准后唤醒 poller（批准→nudge ≤2s）──────────────────
test('R7#2: 批准后即时唤醒 poller → 批准→nudge <2s（脱离 20s 相位）', async () => {
  const { plugin, home, cfg, logDir } = makePlugin({ approvalGate: 'on' })
  contactsB()
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  const prompts = []
  stubSessions(plugin, prompts)
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  const env = {
    id: 'e-r7-appr', threadId: 't-r7-appr', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: '高风险请求', body: '请执行操作', high_risk_op: true, ts: new Date().toISOString(),
  }
  writeFileSync(join(inbox, 'B-e-r7-appr.json'), JSON.stringify(env))
  plugin.seenInbox = new Set()
  try {
    const v = plugin.approvals.evaluateInboundEnvelope(env, { threadInitiator: 'peer' })
    assert.equal(v.action, 'hold')
    const t0 = Date.now()
    const dec = await svc.approvalDecide(v.approvalId, 'approved')
    assert.equal(dec.ok, true)
    const nudged = await waitUntil(() => readEventsAt(logDir).some((e) => e.code === 'nudge_admitted' && e.threadId === 't-r7-appr'), 2000, 5)
    const elapsed = Date.now() - t0
    assert.ok(nudged, '批准后自动 nudge（无需等 20s 轮询）')
    assert.ok(elapsed < 2000, `批准→nudge <2s（实测 ${elapsed}ms）`)
    assert.ok(readEventsAt(logDir).some((e) => e.code === 'inbox_wake' && e.reason === 'approval_decided'), 'inbox_wake reason=approval_decided')
  } finally { await plugin.stop() }
})

// ── R7#4：拒绝路径补 thread_closed 日志（无本地账本行显式 no_local_thread，不造幽灵行）─
test('R7#4: 拒绝审批卡 → 日志 thread_closed aborted/approval_rejected + no_local_thread；不造本地线程行', async () => {
  const home = makeHome(DEV_B)
  const cfg = { edgeServices: false, selfName: 'B', displayName: '对外智能体-B', workspaceRoot: join(home, 'ws'), logLevel: 'debug', approvalGate: 'on' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  contactsA()
  try {
    const env = {
      id: 'e-r7-rej', threadId: 't-r7-rej', from: '对外智能体-A', fromDeviceId: DEV_A, to: 'B', toDeviceId: DEV_B,
      subject: '拒收任务', body: '请执行', high_risk_op: true, ts: new Date().toISOString(),
    }
    const v = plugin.approvals.evaluateInboundEnvelope(env, { threadInitiator: 'peer' })
    assert.equal(v.action, 'hold')
    const dec = await svc.approvalDecide(v.approvalId, 'rejected')
    assert.equal(dec.ok, true)
    const ev = readEventsAt(join(home, '.dsh', 'a2a-logs'))
    const tc = ev.find((e) => e.code === 'thread_closed' && e.threadId === 't-r7-rej')
    assert.ok(tc, '拒绝侧补 thread_closed 日志（与 A 对称）')
    assert.equal(tc.state, 'aborted')
    assert.equal(tc.reasonCode, 'approval_rejected')
    assert.equal(tc.closedLocal, false)
    assert.match(String(tc.note), /no_local_thread/, '无本地条目显式注 no_local_thread')
    assert.equal(threadsLedger(join(home, '.dsh')).threads?.['t-r7-rej'], undefined, '不补建账本行（避免 queueList 幽灵行）')
    // 终态标注仍正常发往 requester
    const outboxDir = join(home, '.dsh', 'a2a-data', 'outbox')
    const out = existsSync(outboxDir) ? readdirSync(outboxDir).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(readFileSync(join(outboxDir, n), 'utf8'))) : []
    assert.ok(out.some((e) => e.threadId === 't-r7-rej' && String(e.body ?? '').includes('state=aborted')), '终态标注仍发出')
  } finally { await plugin.stop() }
})

// ── R7#5：置顶回报回合 turn_end 带 threadId（经归属表 kind=report 回查）─────
test('R7#5: 置顶回报回合 turn_end 回查 threadId（事件驱动路径）', async () => {
  const { plugin, home, logDir } = makePlugin()
  contactsB()
  const prompts = []
  const now = Date.now()
  const events = [
    { type: 'turn/start', time: now - 500, data: { turn: 1 } },
    { type: 'user/message', time: now - 490, data: { id: 'm-rep-1', source: { kind: 'user', rpcId: 'rpc-report' } } },
    { type: 'assistant/message', time: now - 300, data: { message: { role: 'assistant', content: [{ type: 'text', text: '结果已汇报：17×23=391。' }] } } },
    { type: 'turn/end', time: now - 290, data: { turn: 1 } },
  ]
  stubSessions(plugin, prompts, { events })
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  recordThread('t-r7-pin', null, 'self', DEV_A, '置顶回报线程', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
  writeFileSync(join(inbox, 'B-pin-reply.json'), JSON.stringify({
    id: 'm-r7-pin', threadId: 't-r7-pin', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: '结果', body: '17×23=391', ts: new Date().toISOString(),
  }))
  plugin.seenInbox = new Set()
  try {
    await plugin.pollInboxNudge()
    await sleep(180)
    assert.ok(readEventsAt(logDir).some((e) => e.code === 'pinned_report_skip' && e.threadId === 't-r7-pin' && e.reason === 'same_as_nudge'), '同会话 pinned_report_skip（nudge 单条覆盖回报）')
    // r35 回报落任务的家：回报回合发生在线程家会话（物化后的绑定会话），非 rail
    const ledR75 = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8'))
    const homeSidR75 = String(ledR75.threads?.['t-r7-pin']?.sessionId ?? '')
    assert.ok(homeSidR75 && homeSidR75 !== 'session-pin', '家会话已物化且非 rail')
    await plugin.handleTurnEndEvent(homeSidR75, 1)
    const ev = readEventsAt(logDir)
    const te = ev.find((e) => e.code === 'turn_end' && e.sessionId === homeSidR75)
    assert.ok(te, '置顶回报回合 turn_end 落盘')
    assert.equal(te.threadId, 't-r7-pin', '回报回合 turn_end 带 threadId（归属回查仍成立）')
    assert.equal(te.trigger, 'turn', '同会话回报并入 nudge 回合后 trigger=turn（不再独立 user-pinned 回报回合）')
  } finally { await plugin.stop() }
})
