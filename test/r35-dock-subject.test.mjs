// r35-E 联系人窗 dock 线程行解析（2026-12-31 真机实证 session-a318c611）：
//   中区 composer 直达发送新建线程 → THREAD.threadKey 仍停旧 top 线程 → 精确匹配
//   落空 → dock 回落过期 THREAD.subject（「Re: 联测-F-203335」）且「最近一条」
//   整行消失。修复：threadKey 未命中 → 回落该 peer 最新线程行（lastAt 降序）；
//   命中照旧用匹配行；新会话草稿态（newThread=true）不回落，沿用 THREAD.subject。
// 纪律：解析逻辑抽成导出纯函数（ContactPanel 内调用，行为不变）；另加源码级
// 接线锚（解析入参含 THREAD.newThread，dock 两行消费同一解析行）与排他格。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const { loadIsolated } = await import('./_r24-load.mjs')

const PEER = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
const STALE_KEY = 't-stale-gone'
const OLD_KEY = 't-old'
const NEW_KEY = 't-cw-mybm35oh-8a25'

const OLD = {
  peerDeviceId: PEER, threadKey: OLD_KEY, subject: 'Re: 联测-F-203335',
  lastDirectBody: null, lastAt: '2026-12-31T13:00:00Z', collabSessionId: 'session-a318c611', status: 'queued',
}
const NEW = {
  peerDeviceId: PEER, threadKey: NEW_KEY, subject: '联测-F-214035 更正回执',
  lastDirectBody: '这是我们更正后的回执原话', lastAt: '2026-12-31T13:40:00Z', collabSessionId: 'session-a318c611', status: 'queued',
}
const OTHER_PEER = {
  peerDeviceId: 'dev-other', threadKey: 't-other', subject: '别家线程', lastDirectBody: '别家原话',
  lastAt: '2026-12-31T14:00:00Z', collabSessionId: 'session-other', status: 'queued',
}

// ── ① threadKey 过期 → 回落该 peer 最新行（真机场景逐字段）───────────────────
test('r35-E1[stale]: threadKey 过期未命中 → 回落该 peer 最新行 subject 与 lastDirectBody（他 peer 更新行不抢）', () => {
  const { ui } = loadIsolated('bJOniG')
  assert.equal(typeof ui.resolveDockThreadRow, 'function', 'resolveDockThreadRow 导出')
  assert.equal(typeof ui.normalizeDockThreadRow, 'function', 'normalizeDockThreadRow 导出')
  const rows = [OLD, OTHER_PEER, NEW] // 乱序 + 他 peer 更新时间更晚
  const hit = ui.resolveDockThreadRow(rows, PEER, STALE_KEY, false)
  assert.ok(hit, '解析到该 peer 最新行')
  assert.equal(hit.threadKey, NEW_KEY, '选中=该 peer 最新线程（不是过期 key、不是他 peer）')
  assert.equal(hit.subject, '联测-F-214035 更正回执', 'subject=最新行主题（非旧 Re: 联测-F-203335）')
  assert.equal(hit.lastDirectBody, '这是我们更正后的回执原话', 'lastDirectBody=最新行原话（「最近一条」不再丢）')
  const norm = ui.normalizeDockThreadRow(hit, '对外智能体-B')
  assert.equal(norm.subject, '联测-F-214035 更正回执', '归一后主题仍=最新行')
  assert.equal(norm.lastDirectBody, '这是我们更正后的回执原话', '归一后原话仍=最新行')
  // dock 文案表达式（与组件内同式）落最新主题与原话
  const dockSubject = String(norm?.subject || OLD.subject || '对外智能体-B').slice(0, 30)
  assert.equal(dockSubject, '联测-F-214035 更正回执', 'dock「当前会话」=最新行主题')
  assert.equal(String(norm?.lastDirectBody ?? null).trim().slice(0, 30), '这是我们更正后的回执原话', 'dock「最近一条」=最新行原话')
})

// ── ② threadKey 正常命中 → 仍用匹配行（不因有新线程就抢走选中态）───────────
test('r35-E2[match]: threadKey 命中时仍用匹配行；同 peer 另有更新行也不抢', () => {
  const { ui } = loadIsolated('bJOniG')
  const hit = ui.resolveDockThreadRow([OLD, NEW, OTHER_PEER], PEER, OLD_KEY, false)
  assert.ok(hit, '命中旧线程行')
  assert.equal(hit.threadKey, OLD_KEY, '严格按 threadKey 命中')
  assert.equal(hit.subject, 'Re: 联测-F-203335', '主题=选中线程行主题（行为不变）')
  assert.equal(hit.lastDirectBody, null, '原话按匹配行取值（旧行无则 null，由归一置空串不渲染）')
  const norm = ui.normalizeDockThreadRow(hit, '对外智能体-B')
  assert.equal(norm.lastDirectBody, '', '匹配行缺 lastDirectBody → 归一为空串（不回落 THREAD/不显 undefined）')
})

// ── ③ 新会话草稿态（THREAD.newThread）不误回落 ───────────────────────────────
test('r35-E3[draft]: newThread 草稿态（临时 threadKey 不在 idx）→ null，不显示别的旧线程主题；线程真落账后正常命中', () => {
  const { ui } = loadIsolated('bJOniG')
  const draftKey = 't-tmp-draft-abc'
  const draftRow = ui.resolveDockThreadRow([OLD, NEW], PEER, draftKey, true)
  assert.equal(draftRow, null, '草稿态不回落最新行（否则 dock 错显旧线程主题/最近一条）')
  const normDraft = ui.normalizeDockThreadRow(draftRow, '对外智能体-B')
  assert.equal(normDraft, null, '草稿态归一仍 null → 组件走 THREAD.subject 兜底')
  // 与组件同式：草稿态标题=THREAD.subject（chooseThread 写入「新协作会话」），最近一条=THREAD.lastDirectBody(null) 不渲染
  const thread = { subject: '新协作会话', lastDirectBody: null }
  const title = '对外智能体-B'
  assert.equal(String(normDraft?.subject || thread.subject || title || '协作会话').slice(0, 30), '新协作会话', '草稿态 dock 标题=新协作会话')
  const last = normDraft?.lastDirectBody ?? thread.lastDirectBody ?? null
  assert.equal(last, null, '草稿态「最近一条」=null（整行不渲染）')
  // 首封落账后：服务端线程行出现且 key 一致（即使 newThread 仍为 true）→ 正常命中该行
  const landed = { ...NEW, threadKey: draftKey, subject: '新协作会话' }
  const hit = ui.resolveDockThreadRow([OLD, landed], PEER, draftKey, true)
  assert.ok(hit, '临时 key 已落账 → 精确命中')
  assert.equal(hit.threadKey, draftKey, '命中=新落账线程')
})

// ── ④ 空 key / 无行 / 缺字段边界 ────────────────────────────────────────────
test('r35-E4[edge]: threadKey 空（非草稿）回落最新行；无行/null items → null；缺 lastAt 排后', () => {
  const { ui } = loadIsolated('bJOniG')
  const hit = ui.resolveDockThreadRow([OLD, NEW, OTHER_PEER], PEER, '', false)
  assert.equal(hit?.threadKey, NEW_KEY, '空 key 非草稿 → 该 peer 最新行')
  assert.equal(ui.resolveDockThreadRow([OTHER_PEER], PEER, 't-x', false), null, '该 peer 无行 → null（不串他 peer）')
  assert.equal(ui.resolveDockThreadRow([], PEER, '', false), null, '空数组 → null')
  assert.equal(ui.resolveDockThreadRow(null, PEER, '', false), null, 'items null → null 不抛')
  assert.equal(ui.resolveDockThreadRow(undefined, PEER, '', false), null, 'items undefined → null 不抛')
  const noAt = { ...OLD, threadKey: 't-no-at', lastAt: undefined, subject: '缺时间行' }
  assert.equal(ui.resolveDockThreadRow([noAt, NEW], PEER, '', false)?.threadKey, NEW_KEY, '缺 lastAt 行排在有时间行之后')
})

// ── ⑤ 归一：解析到真实行时不再回落过期 THREAD.subject / THREAD.lastDirectBody ─
test('r35-E5[normalize]: 真实行缺主题/缺原话 → 用联系人名/空串，不回落过期 THREAD 字段', () => {
  const { ui } = loadIsolated('bJOniG')
  const staleThread = { subject: 'Re: 联测-F-203335', lastDirectBody: '旧线程原话' }
  const rowNoSubject = { ...NEW, subject: '', lastDirectBody: null }
  const norm = ui.normalizeDockThreadRow(rowNoSubject, '对外智能体-B')
  assert.equal(norm.subject, '对外智能体-B', '行缺主题 → 联系人名（THREAD.subject 被 || 右侧短路不触发）')
  assert.ok(norm.subject !== staleThread.subject, '不显示过期 THREAD.subject')
  assert.equal(norm.lastDirectBody, '', '行缺原话 → 空串占位')
  assert.equal(norm.lastDirectBody ?? staleThread.lastDirectBody, '', '?? 右侧不触发（不显示过期 THREAD.lastDirectBody）')
  assert.equal(String(norm.lastDirectBody).trim(), '', '空串走「空则整行不渲染」闸')
  assert.equal(ui.normalizeDockThreadRow({ ...NEW, subject: '   ' }, '')?.subject, '协作会话', '主题/联系人名皆空 → 协作会话（零裸值）')
  assert.equal(ui.normalizeDockThreadRow(null, 'X'), null, 'null 行归一为 null')
})

// ── ⑥ 接线锚 + 排他格（源码级）─────────────────────────────────────────────
test('r35-E6[wire]: ContactPanel 调 resolveDockThreadRow(idx, deviceId, threadKey, THREAD.newThread) 并归一；旧精确匹配内联式退场', () => {
  assert.ok(SRC.includes('function resolveDockThreadRow(items, deviceId, threadKey, newThread = false) {'), '纯函数定义在锤')
  assert.ok(SRC.includes('function normalizeDockThreadRow(row, title) {'), '归一函数定义在锤')
  assert.ok(SRC.includes('const threadRow = normalizeDockThreadRow(resolveDockThreadRow(idx?.items ?? [], deviceId, threadKey, THREAD.newThread), title);'), 'ContactPanel 接线：解析入参含 THREAD.newThread（草稿态门）')
  assert.ok(!SRC.includes('(idx?.items ?? []).find((it) => it.peerDeviceId === deviceId && it.threadKey === threadKey)'), '排他：旧内联精确匹配（无回落/无草稿门）已退场')
  assert.ok(SRC.includes("dockSummaryLines(threadRow, { subject: THREAD.subject, title, lastDirectBody: THREAD.lastDirectBody })"), '摘要两行消费解析后行（0.2.21 dockSummaryLines）')
  assert.ok(SRC.includes("String(row?.subject || fallback.subject || fallback.title || '协作会话')"), '线程主题消费解析后行（dockSummaryLines 内）')
  assert.ok(SRC.includes('const statusSt = statusLabelOf(threadRow);'), '状态徽标同源消费解析后行')
  assert.ok(SRC.includes("const centerSid = String(threadRow?.collabSessionId || threadRow?.sessionId || '');"), 'dock 中区会话 id 同源消费解析后行')
})
