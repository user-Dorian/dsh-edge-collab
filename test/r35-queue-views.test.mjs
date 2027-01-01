// r35 队列两视图回归（2026-12-31，§12A.7.1 用户裁定 +「可玩」的准确含义返工）。
// 裁定原话：「发起视图可以按照任务，接收队列应该只是按照请求了……直到我恢复了
// 那个请求，接收的任务算是完成。」用户纠正：「可玩版并不是做出来像个玩具，而恰恰
// 代表了做出来要可用，有优质的体验」→ 推论（spec :345）：界面数据变了才刷新
// （订阅既有事件），不新增定时轮询；同一数据不重复请求。
// 刷新机制（返工后）：
//   queueList 唯一定时来源=全局 LIVE 队列 30s 车道（boot 既有，:2557 起）；右栏
//   两视图经 subscribeQueueList 订阅同一份结果（零新增轮询零重复请求）；进入面板/
//   切 tab 时 ensureQueueList 立即取一次（在飞单飞去重）。queueSnapshot 车道沿用
//   工作台既有 P3-6 快慢档轮询（改动前即在），接收视图吃同一份 qs。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const { loadIsolated } = await import('./_r24-load.mjs')

// ── ① 两视图各自计数来自各自数据源（数值关系逐条断言）─────────────────────
test('r35 QV[units]: 发起=线程任务（过滤对端发起），接收=来信信封（passthrough）——数值关系逐条断言', () => {
  const { ui } = loadIsolated('bJOniG')
  const qlItems = [
    { threadKey: 't-a', source: 'self', status: 'receipt', subject: '问 B 数据格式', peerName: '对外智能体-B', sessionId: 's-1', lastAt: '2026-12-31T10:00:00Z', lastEvent: '发 · 已发出待回执' },
    { threadKey: 't-b', source: 'self', status: 'queued', subject: '盘点能力', peerName: '对外智能体-B', sessionId: 's-2', lastAt: '2026-12-31T09:00:00Z', lastEvent: '排队 · 待处理' },
    { threadKey: 't-c', source: 'peer', status: 'queued', subject: '对端来的任务', peerName: '对外智能体-C', sessionId: 's-3', lastAt: '2026-12-31T08:00:00Z', lastEvent: '排队 · 待处理' },
    { threadKey: 't-d', source: 'self', status: 'done', state: 'done', subject: '已回报任务', peerName: '对外智能体-B', sessionId: 's-1', lastAt: '2026-12-30T09:00:00Z', lastEvent: '收口 · 已完成' },
    { threadKey: 't-e', source: 'self', status: 'expired', state: 'expired', subject: '过期任务', peerName: '对外智能体-B', sessionId: 's-4', lastAt: '2026-12-29T09:00:00Z', lastEvent: '收口 · 已过期' },
  ]
  const tasks = ui.outboundTaskRows(qlItems)
  assert.equal(tasks.length, 4, '发起视图=我方任务 4 条（t-c source=peer 被滤出：4=5−1）')
  assert.ok(!tasks.some((t) => t.threadKey === 't-c'), '对端发起线程不进发起视图')
  assert.equal(tasks.filter((t) => t.stateLabel === '挂起中').length, 1, 'receipt=挂起中恰 1（已派发等回执）')
  assert.equal(tasks.filter((t) => t.stateLabel === '进行中').length, 1, 'queued=进行中恰 1')
  assert.equal(tasks.filter((t) => t.stateLabel === '已回报').length, 1, 'done=已回报恰 1')
  assert.equal(tasks.filter((t) => t.stateLabel === '已结束').length, 1, 'expired=已结束恰 1')
  assert.equal(tasks[0].threadKey, 't-a', '活跃任务排前（挂起中 > 已回报）')
  assert.equal(tasks[3].threadKey, 't-e', '收口按 lastAt 倒序殿后')
  const snap = { inbound: [
    { envelopeId: 'e-1', threadKey: 't-x', subject: '帮我查口径', peerName: '对外智能体-B', peerDeviceId: 'dev-b', sessionId: 's-9', lastEvent: { code: 'inbound_pending', label: '待处理', at: '2026-12-31T11:00:00Z' }, lastAt: '2026-12-31T11:00:00Z' },
    { envelopeId: 'e-2', threadKey: 't-y', subject: '第二条', peerName: '对外智能体-C', peerDeviceId: 'dev-c', sessionId: null, lastEvent: { code: 'read', label: '处理中', at: '2026-12-31T12:00:00Z' }, lastAt: '2026-12-31T12:00:00Z' },
  ] }
  const reqs = ui.inboundRequestRows(snap)
  assert.equal(reqs.length, 2, '接收视图=来信请求 2 条（passthrough inbound）')
  assert.equal(reqs.length, snap.inbound.length, '接收计数=queueSnapshot.inbound 行数（同源同数）')
  assert.equal(ui.inboundRequestRows(null).length, 0, '无快照 → 接收 0（不抛错）')
  // 数字与列表一致（体验断言②）：tab 计数与列表行同一数组派生（同源同值）
  // 0.2.15：发起视图只取未结束行（queueVisibleRows 过滤；终态行进审批·审计历史），计数同源
  assert.ok(SRC.includes('const taskRows = queueVisibleRows(outboundTaskRows(olRaw?.items ?? olRaw?.rows ?? []));'), '发起行数组=tab 计数真源（同源，仅未结束）')
  assert.ok(SRC.includes("const qRows = (qs?.inbound ?? []);"), '接收行数组=tab 计数真源（同源）')
  assert.ok(SRC.includes("dir === 'out' ? (olRaw ? String(taskRows.length) : '…') : (qs ? String(qRows.length) : '…')"), 'tab 计数=各视图行数；未加载显「…」不显 0')
  assert.ok(SRC.includes("'仅显示进行中的任务 · 已回报/已结束在联系窗「审批·审计」历史'"), '视图标题处写明口径（仅进行中；终态进审计历史）')
})

// ── ②③ 空态文案（不谎报；载入中≠0）────────────────────────────────────────
test('r35 QV[empty]: 发起空=「没有进行中的任务」接收空=「没有待处理的请求」；旧「队列为空。」撤除', () => {
  assert.ok(SRC.includes("没有进行中的任务。"), '发起视图空态文案在锤')
  assert.ok(SRC.includes("'data-a2a-out-empty': ''"), '发起空态带断言锚')
  assert.ok(SRC.includes("没有待处理的请求。"), '接收视图空态文案在锤')
  assert.ok(SRC.includes("'data-a2a-in-empty': ''"), '接收空态带断言锚')
  assert.ok(!SRC.includes("'队列为空。'"), '旧混数空态「队列为空。」零残留')
  assert.ok(SRC.includes('暂无进行中的任务，也无待处理的请求。'), '联系人卡双零=按两视图如实分句（0.2.15：仅进行中）')
  assert.ok(SRC.includes('olRaw && taskRows.length === 0'), '发起空态=数据在场且 0（载入中不误报空）')
  assert.ok(SRC.includes('qs && qRows.length === 0'), '接收空态=数据在场且 0')
})

// ── ④ 状态值全中文、零裸英文枚举 ──────────────────────────────────────────
test('r35 QV[zh]: 发起四态全中文；未知状态归进行中不裸吐英文枚举', () => {
  const { ui } = loadIsolated('bJOniG')
  const zh = (s) => /^[一-龥]+$/.test(String(s))
  for (const [k, v] of Object.entries(ui.OUTBOUND_TASK_LABEL)) assert.ok(zh(v), `状态词 ${k}→${v} 全中文`)
  for (const k of ['queued', 'running', 'receipt', 'done', 'expired', 'aborted', 'failed']) {
    assert.ok(k in ui.OUTBOUND_TASK_LABEL, `queueList 状态枚举 ${k} 有中文映射`)
  }
  assert.equal(ui.OUTBOUND_TASK_LABEL.receipt, '挂起中', 'receipt（outstanding 已送达待回执）=挂起中')
  const weird = ui.outboundTaskRows([{ threadKey: 't-z', source: 'self', status: 'some_new_enum', subject: 'x' }])
  assert.equal(weird[0].stateLabel, '进行中', '未知状态不裸吐英文——归进行中（原词留 title）')
  const r = ui.inboundRequestRows({ inbound: [{ envelopeId: 'e-9', threadKey: 't', subject: 'x' }] })
  assert.equal(r[0].stateLabel, '待处理', '无 label/status → 中文缺省「待处理」')
})

// ── ⑤ 首帧即时：进入即请求 + 在飞去重 + 切 tab 补取 ────────────────────────
test('r35 QV[instant]: ensureQueueList 挂载即取一次；在飞单飞（并发命中同一 Promise 恰一次底层请求）；订阅者收同一份结果', async () => {
  const { ui } = loadIsolated('bJOniG')
  let calls = 0
  const result = { selfName: 'self', items: [{ threadKey: 't-1', source: 'self', status: 'receipt', subject: 'x' }] }
  const call = (rpc) => { calls += 1; assert.equal(rpc, 'queueList'); return Promise.resolve(result) }
  const got = []
  const off = ui.subscribeQueueList((r) => got.push(r))
  const [p1, p2] = [ui.ensureQueueList(call), ui.ensureQueueList(call)] // 并发两个消费者（工作台挂载+联系人卡订阅触发）
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(calls, 1, '同一数据不重复请求：并发两消费 → 底层恰 1 次 queueList')
  assert.equal(r1, result, '首个消费者拿到同一份结果对象')
  assert.equal(r2, result, '第二个消费者命中同一在飞 Promise')
  assert.equal(got.length, 1, '订阅者被通知恰 1 次')
  assert.equal(got[0], result, '订阅者收到与 LIVE 轮询同源的同一份结果（数据变化即刷新通道）')
  off()
  await ui.ensureQueueList(call) // 在飞已清 → 允许再次取（下一次轮询/切 tab）
  assert.equal(calls, 2, '在飞清空后可再取（30s 车道下一拍/切 tab 补取通道在）')
  assert.equal(got.length, 1, '退订后不再通知（零泄漏）')
  // 信号接线（源码级）：全局 LIVE 队列 30s 车道走同一通道；工作台挂载即取；切发起 tab 无数据即补取
  assert.ok(SRC.includes('fn: () => ensureQueueList(call), // r35：走同一在飞单飞通道'), 'LIVE 30s 车道=queueList 唯一定时来源且经单飞通道')
  assert.ok(SRC.includes('Promise.resolve(ensureQueueList(call)).catch'), '工作台挂载/切 tab 即时取一次')
  assert.ok(SRC.includes("if (v === 'out' && !olRaw && !queueListInflight)"), '切到发起 tab 尚无数据 → 立即补取（首帧即时，不等轮询）')
  assert.ok(SRC.includes('React.useEffect(() => subscribeQueueList((r) => { if (r) { setOlRaw(r); setOlErr(null); } }), []);'), '发起视图订阅既有 LIVE 结果回调（数据变化即刷新）')
  assert.ok(SRC.includes('React.useEffect(() => subscribeQueueList((q) => {'), '联系人卡发起计数=订阅同一份 queueList 结果（零重复请求）')
})

// ── ⑥⑦ 静态排他格 + 未加载不显 0 ──────────────────────────────────────────
test('r35 QV[static]: r35 新增段零 startPollLoop/setTimeout/Interval/MutationObserver/fixed（既有车道除外，逐段判定）', () => {
  const strip = (s) => s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
  // 段 1=两视图纯函数+queueList 数据通道；段 2=工作台数据面（含挂载即取/订阅/切 tab）
  const s1 = SRC.indexOf('r35 队列两视图（§12A.7.1')
  const e1 = SRC.indexOf('F7 待办去重', s1)
  assert.ok(s1 > 0 && e1 > s1, '纯函数+数据通道段定位成功')
  const b1 = strip(SRC.slice(s1, e1))
  const s2 = SRC.indexOf('r35 两视图数据面（§12A.7.1 事件驱动')
  const e2 = SRC.indexOf('r26：warnline 重试小按钮', s2)
  assert.ok(s2 > 0 && e2 > s2, '工作台数据面段定位成功')
  const b2 = strip(SRC.slice(s2, e2))
  for (const [name, b] of [['纯函数+通道段', b1], ['工作台数据面段', b2]]) {
    assert.ok(!/setTimeout|setInterval/.test(b), `${name}零裸定时器`)
    assert.ok(!b.includes('startPollLoop'), `${name}零 startPollLoop（新增轮询禁令；queueList  ride 全局既有 30s 车道）`)
    assert.ok(!b.includes('new MutationObserver'), `${name}零 MutationObserver`)
    assert.ok(!/position:\s*fixed/.test(b), `${name}零 fixed 盖层`)
    assert.ok(!/document\.createElement|appendChild/.test(b), `${name}零 DOM 注入`)
  }
  // 段 3=联系人卡（保留 r34-D7 既有轮询车道，但只许单腿 queueSnapshot——queueList 腿改走订阅）
  const s3 = SRC.indexOf('r34-D7 → r35 两视图对齐')
  const e3 = SRC.indexOf('const refresh = React.useCallback', s3)
  assert.ok(s3 > 0 && e3 > s3, '联系人卡段定位成功')
  const b3 = strip(SRC.slice(s3, e3))
  const splCalls = (b3.match(/startPollLoop\(/g) ?? []).length
  assert.equal(splCalls, 1, '联系人卡段仅保留既有 1 个轮询车道（r34-D7 原有，未新增）')
  assert.ok(b3.includes("call('queueSnapshot')"), '保留车道只拉 queueSnapshot（接收腿）')
  assert.ok(!/call\('queueList'\)/.test(b3.replace("call('queueSnapshot')", '')), 'queueList 腿零直接调用（改走订阅同一份全局结果）')
  assert.ok(!/setTimeout|setInterval/.test(b3), '联系人卡段零裸定时器')
  assert.ok(!b3.includes('new MutationObserver') && !/position:\s*fixed/.test(b3), '联系人卡段零 observer/fixed')
  // ⑦ 未加载完成不显示 0：tab 计数「…」+ 空态仅在数据在场时出现（①已锚源码，此处双保险）
  assert.ok(SRC.includes("olRaw ? String(taskRows.length) : '…'"), '发起计数未加载显「…」不显 0')
  assert.ok(SRC.includes("qs ? String(qRows.length) : '…'"), '接收计数未加载显「…」不显 0')
})

// ── lastEvent 恒单份（真机实证修：跑马灯双份画法在短状态语上两份全露）────────
test('r35 QV[single]: 发起任务行 lastEvent 恰渲染一次——零跑马灯双份拼接，短语不滚', () => {
  const s = SRC.indexOf('r35 队列两视图（§12A.7.1')
  const taskRowStart = SRC.indexOf("taskRows.map((t, i) => h('div', {")
  assert.ok(taskRowStart > s, '任务行渲染块定位成功')
  const block = SRC.slice(taskRowStart, SRC.indexOf('] : [', taskRowStart))
  assert.ok(!block.includes("String(t.lastEvent) + '　　' + String(t.lastEvent)"), '零跑马灯双份拼接（text+全角空格+text 画法只许给长正文行）')
  assert.equal((block.match(/h\('span', null, String\(t\.lastEvent\)\)/g) ?? []).length, 1, 'lastEvent 恰渲染一次')
  assert.ok(block.includes("className: 'a2a-qmarq', 'data-scroll': '0', title: String(t.lastEvent)"), 'lastEvent 行 data-scroll=0（状态语不滚动，静态单份）')
  // 对照：接收视图长正文行保留跑马灯（行为区分有据，非同一 slot 双画）
  const inStart = SRC.indexOf('qRows.map((it, i) => {')
  const inBlock = SRC.slice(inStart, SRC.indexOf('])', inStart))
  assert.ok(inBlock.includes("shown + '　　' + shown + '　　'"), '接收长正文行跑马灯双份保留（内容区滚动语义不变）')
})
