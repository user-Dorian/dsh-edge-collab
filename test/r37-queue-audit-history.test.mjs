// r37（0.2.15）任务队列只留未结束任务 + 终态行进「审批·审计」审计历史。
// 用户裁定（2026-12-31）：
//   1. 队列只展示尚未结束的任务（此刻进行中）；
//   2. 已结束/已回报的任务不再展示「发起/接收」计数；
//   3. 已完成任务放「审批·审计」面板（审计历史），面板变成专门审计面板。
// 语义：已回报=线程终态且结果已通过回报通道交付用户（服务端 reported=true，或
// done+收口码 no_reply/agent_done/terminal_annotation）；已结束=终态但无回报交付
// （quiet_close/ttl/max_rounds/peer_unreachable/peer_idle/auto_round_cap/审批码 等）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const SERVER = readFileSync(join(HERE, '..', 'lib', 'index.js'), 'utf8')
const { loadIsolated } = await import('./_r24-load.mjs')

const ITEMS = [
  { threadKey: 't-run', source: 'self', status: 'receipt', subject: '等回执任务', peerName: '对外智能体-B', peerDeviceId: 'dev-b', lastAt: '2026-12-31T10:00:00Z', lastEvent: '发 · 已发出待回执' },
  { threadKey: 't-q', source: 'self', status: 'queued', subject: '排队任务', peerName: '对外智能体-B', peerDeviceId: 'dev-b', lastAt: '2026-12-31T09:00:00Z', lastEvent: '排队 · 待处理' },
  { threadKey: 't-done-rep', source: 'self', status: 'done', state: 'done', closedReasonCode: 'quiet_close', reported: true, subject: '已回报任务', peerName: '对外智能体-B', peerDeviceId: 'dev-b', lastAt: '2026-12-30T12:00:00Z', lastEvent: '收口 · 已完成' },
  { threadKey: 't-done-norep', source: 'self', status: 'done', state: 'done', closedReasonCode: 'quiet_close', reported: false, subject: '静默收口任务', peerName: '对外智能体-B', peerDeviceId: 'dev-b', lastAt: '2026-12-30T11:00:00Z', lastEvent: '收口 · 已完成' },
  { threadKey: 't-exp', source: 'self', status: 'expired', state: 'expired', closedReasonCode: 'ttl', reported: false, subject: '超时任务', peerName: '对外智能体-B', peerDeviceId: 'dev-b', lastAt: '2026-12-30T10:00:00Z', lastEvent: '收口 · 已过期' },
  { threadKey: 't-peer', source: 'peer', status: 'done', state: 'done', closedReasonCode: 'quiet_close', reported: true, subject: '对端来信线程', peerName: '对外智能体-B', peerDeviceId: 'dev-b', lastAt: '2026-12-30T09:00:00Z', lastEvent: '收口 · 已完成' },
  { threadKey: 'direct-fail-1', source: 'contact-window', status: 'failed', state: 'failed', directFailed: true, lastReason: 'recipient_refused', subject: '直达失败信', peerName: '对外智能体-B', peerDeviceId: 'dev-b', lastAt: '2026-12-30T08:00:00Z', lastEvent: '发 · 送达失败 · 已暂停' },
]

test('r37 AH[queue]: 任务队列只留未结束行（进行中/挂起中）；终态行（含直达失败）全部移出', () => {
  const { ui } = loadIsolated('bJOniG')
  const all = ui.outboundTaskRows(ITEMS.filter((it) => it.source !== 'peer' && !it.directFailed))
  assert.equal(all.length, 5, 'outboundTaskRows 仍返回全状态（供审计历史复用；旧契约不破坏）')
  const visible = ui.queueVisibleRows(all)
  assert.deepEqual(visible.map((r) => r.threadKey), ['t-run', 't-q'], '队列仅剩进行中/挂起中（终态 done/expired 被滤出）')
  const withFail = ui.queueVisibleRows(ui.outboundTaskRows(ITEMS))
  assert.ok(!withFail.some((r) => r.directFailed === true), '直达失败行不进队列（0.2.16：已结束无回报交付→归审计历史）')
  assert.ok(!withFail.some((r) => r.threadKey === 't-done-rep' || r.threadKey === 't-exp' || r.threadKey === 't-done-norep'), '已回报/已结束行不进队列')
  assert.equal(withFail.length, 2, '队列可见行=仅 2 条进行中')
  assert.equal(ui.queueVisibleRows([]).length, 0, '空列表不抛错')
  assert.equal(ui.queueVisibleRows(null).length, 0, 'null 不抛错')
})

test('r37 AH[verdict]: 已回报 vs 已结束判定（reported 标记 / 收口码 / 旧服务端兼容）', () => {
  const { ui } = loadIsolated('bJOniG')
  const row = (it) => ui.outboundTaskRows([it])[0]
  // 终态 + reported → 已回报
  const rep = ui.auditTerminalVerdict(row({ source: 'self', status: 'done', state: 'done', closedReasonCode: 'quiet_close', reported: true }))
  assert.equal(rep.kind, 'reported'); assert.equal(rep.label, '已回报'); assert.equal(rep.reasonCode, 'quiet_close')
  // 终态 + 未回报 → 已结束 + 人话原因
  const end = ui.auditTerminalVerdict(row({ source: 'self', status: 'done', state: 'done', closedReasonCode: 'quiet_close', reported: false }))
  assert.equal(end.kind, 'ended'); assert.equal(end.label, '已结束'); assert.equal(end.reasonCode, 'quiet_close'); assert.equal(end.reasonLabel, '静默收口')
  // done + 确认收口码（无 reported 字段也判已回报）
  for (const code of ['no_reply', 'agent_done', 'terminal_annotation']) {
    const v = ui.auditTerminalVerdict(row({ source: 'self', status: 'done', state: 'done', closedReasonCode: code, reported: false }))
    assert.equal(v.kind, 'reported', `done+${code} = 已回报（确认收口）`)
  }
  // expired/aborted 无回报 → 已结束（带原因）
  const ttl = ui.auditTerminalVerdict(row({ source: 'self', status: 'expired', state: 'expired', closedReasonCode: 'ttl', reported: false }))
  assert.equal(ttl.kind, 'ended'); assert.equal(ttl.reasonLabel, '任务超时'); assert.equal(ttl.reasonCode, 'ttl')
  const rej = ui.auditTerminalVerdict(row({ source: 'self', status: 'aborted', state: 'aborted', closedReasonCode: 'approval_rejected', reported: false }))
  assert.equal(rej.kind, 'ended'); assert.equal(rej.reasonLabel, '审批被拒')
  // 终态但 reported=true（结果已交付过）→ 已回报
  const expRep = ui.auditTerminalVerdict(row({ source: 'self', status: 'expired', state: 'expired', closedReasonCode: 'ttl', reported: true }))
  assert.equal(expRep.kind, 'reported', '终态且结果已交付用户=已回报')
  // 未结束（进行中/挂起中）→ null（不产生历史行）
  assert.equal(ui.auditTerminalVerdict(row({ source: 'self', status: 'receipt' })), null)
  assert.equal(ui.auditTerminalVerdict(row({ source: 'self', status: 'running' })), null)
  assert.equal(ui.auditTerminalVerdict(null), null)
  // 旧服务端无 reported 字段：done 无收口码 → 已回报兜底；有非回报码 → 已结束
  const legacy1 = ui.auditTerminalVerdict(row({ source: 'self', status: 'done', state: 'done' }))
  assert.equal(legacy1.kind, 'reported', '旧服务端 done 无码 → 兼容按已回报')
  const legacy2 = ui.auditTerminalVerdict(row({ source: 'self', status: 'done', state: 'done', closedReasonCode: 'auto_round_cap' }))
  assert.equal(legacy2.kind, 'ended'); assert.equal(legacy2.reasonLabel, '自动轮次上限')
  // 未知收口码不吞：原码透出 + 兜底人话
  const unk = ui.auditTerminalVerdict(row({ source: 'self', status: 'done', state: 'done', closedReasonCode: 'some_future_code', reported: false }))
  assert.equal(unk.kind, 'ended'); assert.equal(unk.reasonCode, 'some_future_code'); assert.equal(unk.reasonLabel, '无结果回报')
  // 直达失败行：已结束 + 原码 + 送达失败前缀（0.2.16）
  const df = ui.auditTerminalVerdict(row({ source: 'contact-window', status: 'failed', state: 'failed', directFailed: true, lastReason: 'recipient_refused' }))
  assert.equal(df.kind, 'ended'); assert.equal(df.reasonCode, 'recipient_refused'); assert.equal(df.reasonLabel, '送达失败 · 已暂停', '未知失败码统一人话「已暂停」+送达失败前缀')
  const df2 = ui.auditTerminalVerdict(row({ source: 'contact-window', status: 'failed', state: 'failed', directFailed: true, lastReason: 'force_none' }))
  assert.equal(df2.reasonLabel, '送达失败 · 无需回复')
})

test('r37 AH[history]: 审计历史=该联系人全部终态线程（发起/接收双向、已回报/已结束、按时间倒序）；进行中不进历史', () => {
  const { ui } = loadIsolated('bJOniG')
  const hist = ui.auditHistoryRows(ITEMS)
  assert.deepEqual(Array.from(hist, (r) => r.threadKey), ['t-done-rep', 't-done-norep', 't-exp', 't-peer', 'direct-fail-1'], '仅终态行、按 lastAt 倒序（t-run/t-q 进行中不在内）')
  assert.equal(hist.find((r) => r.threadKey === 't-done-rep').label, '已回报')
  assert.equal(hist.find((r) => r.threadKey === 't-done-norep').label, '已结束')
  assert.equal(hist.find((r) => r.threadKey === 't-done-norep').reasonCode, 'quiet_close')
  const peerRow = hist.find((r) => r.threadKey === 't-peer')
  assert.equal(peerRow.direction, 'in'); assert.equal(peerRow.dirLabel, '接收', 'source=peer 方向=接收')
  assert.equal(hist.find((r) => r.threadKey === 't-done-rep').direction, 'out')
  assert.equal(hist.find((r) => r.threadKey === 't-done-rep').dirLabel, '发起')
  assert.equal(ui.auditHistoryRows([]).length, 0, '空列表不抛错')
  assert.equal(ui.auditHistoryRows(null).length, 0, 'null 不抛错')
  // 与队列互补：队列可见 ∪ 历史 = 全部线程（直达失败行两边都在：队列待看 + 历史留痕）
  const vis = new Set(ui.queueVisibleRows(ui.outboundTaskRows(ITEMS)).map((r) => r.threadKey))
  const inHist = new Set(hist.map((r) => r.threadKey))
  for (const tk of ['t-run', 't-q', 't-done-rep', 't-done-norep', 't-exp', 't-peer']) {
    assert.ok(vis.has(tk) !== inHist.has(tk), `${tk} 恰在队列或历史一处（不重复、不漏）`)
  }
})

test('r37 AH[wire]: 接线断言——工作台/联系人卡只计未结束；review tab 审计历史区；服务端 queueList 透出判词字段', () => {
  // 工作台发起视图：queueVisibleRows 过滤 + 计数同源
  assert.ok(SRC.includes('const taskRows = queueVisibleRows(outboundTaskRows(olRaw?.items ?? olRaw?.rows ?? []));'), '工作台队列行=未结束过滤')
  assert.ok(SRC.includes("'data-a2a-out-empty': '' }, '没有进行中的任务。')"), '队列空态=没有进行中的任务')
  assert.ok(SRC.includes('仅显示进行中的任务 · 已回报/已结束在联系窗「审批·审计」历史'), '队列口径注释行')
  // 联系人卡：发起计数只计未结束 + 历史行来自同一份 queueList 订阅
  assert.ok(SRC.includes('const n = queueVisibleRows(outboundTaskRows(scoped)).length;'), '联系人卡发起计数=仅未结束')
  assert.ok(SRC.includes('setQHist(auditHistoryRows(scoped));'), '联系人卡审计历史=同一份 queueList 订阅投影')
  assert.ok(SRC.includes('暂无进行中的任务，也无待处理的请求。'), '联系人卡空态文案（仅进行中）')
  // review tab 审计历史区
  assert.ok(SRC.includes("'data-a2a-audit-history': ''"), '审计历史区锚点')
  assert.ok(SRC.includes("'data-a2a-audit-history-row': ''"), '审计历史行锚点')
  assert.ok(SRC.includes("'data-verdict': r.verdict, 'data-dir': r.direction"), '行带判词/方向断言属性')
  assert.ok(SRC.includes("' 条 · 已回报/已结束'"), '历史区计数说明')
  assert.ok(SRC.includes('暂无历史任务——已回报/已结束的任务会归档到这里。'), '历史空态文案')
  // 服务端 queueList 透出（只读字段）
  assert.ok(SERVER.includes('closedReasonCode: entry.closedReasonCode ?? null,'), '服务端 queueList 透出 closedReasonCode')
  assert.ok(SERVER.includes('reported: entry.reported === true || this.host?._reportedThreads?.has?.(String(threadKey)) === true,'), '服务端 queueList 透出 reported（台账持久判词 ∨ 插件实例内存集；0.2.18 修正：服务与插件不同实例，不能直接读 this._reportedThreads）')
  assert.ok(SERVER.includes('const reportedAtClose = entry.reported === true || this._reportedThreads?.has?.(String(threadKey)) === true'), '收口时刻把已回报判词持久化进台账（重启不丢）')
  assert.ok(SERVER.includes('closeThread({ ...entry, reported: reportedAtClose }, state, reason, now, reasonCode)'), '收口写 reported 进 entry')
})

test('r37 AH[persist]: 台账 normalizeEntry/closeThread 保留 reported 判词（重启后审计历史不误判）', async () => {
  const { normalizeEntry, closeThread } = await import('../lib/lifecycle.mjs')
  assert.equal(normalizeEntry({ state: 'open' }).reported, false, '旧行/缺字段缺省 false')
  assert.equal(normalizeEntry({ state: 'expired', reported: true }).reported, true, 'normalizeEntry 保留 reported=true')
  const closed = closeThread({ ...normalizeEntry({ state: 'open' }), reported: true }, 'expired', 'x', Date.now(), 'ttl')
  assert.equal(closed.entry.reported, true, 'closeThread 展开 entry 保留 reported')
  assert.equal(normalizeEntry(closed.entry).reported, true, '落盘→再读回 reported 仍在')
})
