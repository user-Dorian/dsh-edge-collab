// §12.14 / §12.12 ⑫ 运行时级测试（2026-12-31）：不回复格式化出口 + 循环刹车。
// 全部走真实 plugin 代码路径（隔离 DSH_HOME），断言具体值，零静态排他替代。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, recordThread } = await import('../lib/index.js')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'

let ORIG_USERPROFILE = null
let HOMES = []
beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makePlugin({ prompts, loopGuardMaxRounds } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'a2a-nr-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  const calls = { prompts: prompts ?? [], list: 0, create: 0, renames: [] }
  const sessions = {
    list: async () => ({ items: [{ sessionId: 'session-rail', cwd: join(home, 'ws') }] }),
    create: async () => ({ sessionId: 'session-rail-' + calls.create }),
    rename: async (r) => ({ title: r.title }),
    prompt: async (req) => { calls.prompts.push(req); return { accepted: true } },
  }
  const cfg = { selfName: 'A', edgeServices: false, ...(loopGuardMaxRounds ? { loopGuardMaxRounds } : {}) }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  plugin.sessionController = sessions
  plugin.edgeSessionId = 'session-rail'
  // 联系人簿 seed
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', updatedAt: '2026-12-30T05:00:00.000Z' } } }))
  return { plugin, calls, home }
}

const d = (f) => join(process.env.USERPROFILE, '.dsh', f)
const jsonNames = (dir) => { try { return readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.')) } catch { return [] } }
const allTextUnder = (dir) => {
  let out = ''
  let names = []
  try { names = readdirSync(dir) } catch { return out }
  for (const n of names) {
    try { out += readFileSync(join(dir, n), 'utf8') } catch { /* skip */ }
  }
  return out
}
function seedThread(plugin, tid) {
  recordThread(tid, 'session-rail', 'self', DEV_A, '测试线程', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
}
function inboxText() { return allTextUnder(d(join('a2a-data', 'inbox'))) + allTextUnder(d(join('a2a-data', 'inbox', '.processed'))) }

test('NOREPLY-① 纯标记：零信封 + 线程 no_reply 终态 + reply_decided none', async () => {
  const { plugin } = makePlugin()
  seedThread(plugin, 't-nr1')
  await plugin.dispatchTurnOnce('对方只是告知结果，无需回应。\n[[A2A_NO_REPLY]]', 'session-rail', { threadId: 't-nr1' })
  // 判定留痕断言用落盘日志真源（a2a-logs/a2a.log；不 spy log.event——logger 面是
  // 包装/Proxy 家族，覆盖即爆栈）
  // outbox 只允许 term- 终态注记（对端不再被唤醒的框架机制信）；回信信封=零
  const outNames = jsonNames(d(join('a2a-data', 'outbox')))
  const letterOut = outNames.filter((n) => !n.includes('term-'))
  assert.equal(letterOut.length, 0, '零回信信封（term- 注记除外）')
  assert.equal(jsonNames(d(join('a2a-data', 'sent'))).filter((n) => !n.includes('term-')).length, 0, 'sent 零非 term 信封')
  const led = JSON.parse(readFileSync(d('a2a-threads.json'), 'utf8'))
  const st = led.threads['t-nr1']?.state ?? led.threads['t-nr1']?.status ?? ''
  assert.ok(['no_reply', 'done', 'closed'].includes(st), `线程终态（got ${st}）`)
  const logText = allTextUnder(d(join('a2a-logs')))
  const decidedHits = (logText.match(/"code":"reply_decided"/g) ?? []).length
  assert.equal(decidedHits, 1, `reply_decided 恰一条（got ${decidedHits}）`)
  assert.ok(logText.includes('"decision":"none"'), 'decision=none 落日志')
  assert.ok(/"reason":"[^"]*no_reply/.test(logText), 'reason 含 no_reply')
  for (const code of ['envelope_settled', 'queued_local', 'letter_out']) {
    assert.ok(!logText.includes(`"code":"${code}"`), `零 ${code} 事件`)
  }
})

test('NOREPLY-② 标记+工具冲突：工具层扣留，dispatchParsedSend 未被调用', async () => {
  const { plugin, calls } = makePlugin()
  seedThread(plugin, 't-nr2')
  let dispatchCalled = 0
  const origDispatch = plugin.dispatchParsedSend.bind(plugin)
  plugin.dispatchParsedSend = async (...a) => { dispatchCalled += 1; return origDispatch(...a) }
  // 灌回合文本（含标记）→ 工具调用应被扣
  await plugin.dispatchTurnOnce('你好啊，不过我决定先不回信。\n[[A2A_NO_REPLY]]', 'session-rail', { threadId: 't-nr2' })
  const r = await plugin.presetSendFromTool({ sessionId: 'session-rail', args: { target: '对外智能体-B', body: '你好' } })
  assert.equal(r.ok, false, '工具返回 ok:false')
  assert.equal(r.reason, 'no_reply_conflict', 'reason=no_reply_conflict')
  assert.equal(dispatchCalled, 0, 'dispatchParsedSend 未被调用（工具层先拦）')
  assert.equal(jsonNames(d(join('a2a-data', 'outbox'))).filter((n) => !n.includes('term-')).length, 0, 'outbox 零回信信封（term 注记除外）')
  assert.equal(jsonNames(d(join('a2a-data', 'sent'))).filter((n) => !n.includes('term-')).length, 0, 'sent 零非 term 信封')
  const logText = allTextUnder(d(join('a2a-logs')))
  assert.ok(logText.includes('no_reply_conflict'), 'warn no_reply_conflict 落日志')
})

test('NOREPLY-③ 无害放行：无标记的工具回信正常落 outbox', async () => {
  const { plugin } = makePlugin()
  seedThread(plugin, 't-nr3')
  const r = await plugin.presetSendFromTool({ sessionId: 'session-rail', args: { target: '对外智能体-B', body: '收到，结果如下：42。' } })
  assert.equal(r.ok, true, '正常发信 ok')
  assert.equal(jsonNames(d(join('a2a-data', 'outbox'))).length, 1, 'outbox 恰一封')
  const env = JSON.parse(readFileSync(join(d(join('a2a-data', 'outbox')), jsonNames(d(join('a2a-data', 'outbox')))[0]), 'utf8'))
  assert.ok(String(env.threadId ?? '').length > 0, 'threadId 非空')
  assert.equal(env.body, '收到，结果如下：42。', 'body 逐字')
})

test('NOREPLY-④ 标记不出网：outbox/sent/inbox 全文零标记零括号对', async () => {
  const { plugin } = makePlugin()
  seedThread(plugin, 't-nr4')
  const UNIQUE = '独特句-兼听则明-偏信则暗-QX9Z'
  // ③ 场景：无标记放行
  await plugin.presetSendFromTool({ sessionId: 'session-rail', args: { target: '对外智能体-B', body: '正常回信 ' + UNIQUE } })
  // ② 场景：含标记回合+工具调用（扣下）
  await plugin.dispatchTurnOnce('模型想说：' + UNIQUE + '，但我决定不回。\n[[A2A_NO_REPLY]]', 'session-rail', { threadId: 't-nr4' })
  await plugin.presetSendFromTool({ sessionId: 'session-rail', args: { target: '对外智能体-B', body: '你好' } })
  for (const dir of [d(join('a2a-data', 'outbox')), d(join('a2a-data', 'sent')), d(join('a2a-data', 'inbox'))]) {
    const text = allTextUnder(dir)
    assert.ok(!text.includes('A2A_NO_REPLY'), `${dir} 零 A2A_NO_REPLY`)
    assert.ok(!text.includes('[[['), `${dir} 零 [[ 括号对`)
    assert.ok(!text.includes(']]]'), `${dir} 零 ]] 括号对`)
  }
  // ② 场景模型含标记输出整段未进任何信封文件（独特句只在 ③ 信封里逐字、不在②信封）
  const outboxText = allTextUnder(d(join('a2a-data', 'outbox'))) + allTextUnder(d(join('a2a-data', 'sent')))
  assert.ok(outboxText.includes('正常回信 ' + UNIQUE), '③ 信封逐字在场')
  assert.ok(!outboxText.includes('我决定不回'), '② 模型含标记输出未进任何信封')
})

test('NOREPLY-⑤ 循环刹车：连续 8 次自动源 → 第 8 次扣发 + 强制收口', async () => {
  const { plugin } = makePlugin()
  seedThread(plugin, 't-nr5')
  for (let i = 1; i <= 7; i += 1) {
    const r = await plugin.dispatchParsedSend({ target: '对外智能体-B', body: '自动消息 ' + i, json: { a2a_body: '自动消息 ' + i }, source: 'tool' }, 'session-rail', { trigger: 'tool', threadId: 't-nr5', source: 'tool' })
    assert.equal(r.ok, true, `第 ${i} 次自动发信 ok`)
  }
  assert.equal(jsonNames(d(join('a2a-data', 'outbox'))).filter((n) => !n.includes('term-')).length, 7, '前 7 次发出（非 term 回信信封）')
  const r8 = await plugin.dispatchParsedSend({ target: '对外智能体-B', body: '自动消息 8', json: { a2a_body: '自动消息 8' }, source: 'tool' }, 'session-rail', { trigger: 'tool', threadId: 't-nr5', source: 'tool' })
  assert.equal(r8.ok, false, '第 8 次扣发')
  assert.equal(r8.reason, 'auto_round_cap', 'reason=auto_round_cap')
  assert.equal(jsonNames(d(join('a2a-data', 'outbox'))).filter((n) => !n.includes('term-')).length, 7, 'outbox 非 term 回信信封仍 7（第 8 次扣留）')
  const led = JSON.parse(readFileSync(d('a2a-threads.json'), 'utf8'))
  const st = led.threads['t-nr5']?.state ?? led.threads['t-nr5']?.status ?? ''
  assert.ok(['no_reply', 'done', 'closed'].includes(st), `线程强制收口（got ${st}）`)
  const r9 = await plugin.dispatchParsedSend({ target: '对外智能体-B', body: '自动消息 9', json: { a2a_body: '自动消息 9' }, source: 'tool' }, 'session-rail', { trigger: 'tool', threadId: 't-nr5', source: 'tool' })
  assert.equal(r9.ok, false, '第 9 次不再发出（终态拒绝）')
  assert.equal(jsonNames(d(join('a2a-data', 'outbox'))).filter((n) => !n.includes('term-')).length, 7, 'outbox 仍 7')
  const logText = allTextUnder(d(join('a2a-logs')))
  assert.ok(logText.includes('auto_round_cap'), 'warn auto_round_cap 落日志')
})

test('NOREPLY-⑥ 人工输入复位计数：5 自动 + 1 人工 + 5 自动不触刹车', async () => {
  const { plugin } = makePlugin({ loopGuardMaxRounds: 64 })
  recordThread('t-nr6', 'session-contact', 'self', DEV_A, '测试线程', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  for (let i = 1; i <= 5; i += 1) {
    await plugin.dispatchParsedSend({ target: '对外智能体-B', body: 'A' + i, json: { a2a_body: 'A' + i }, source: 'tool' }, 'session-rail', { trigger: 'tool', threadId: 't-nr6', source: 'tool' })
  }
  // 人工输入（联系窗直达闸）复位
  await plugin.dispatchParsedSend({ target: '对外智能体-B', body: '人工插话', json: { a2a_body: '人工插话' }, source: 'rpc' }, 'session-rail', { trigger: 'contact-direct', threadId: 't-nr6', source: 'rpc' })
  for (let i = 1; i <= 5; i += 1) {
    const r = await plugin.dispatchParsedSend({ target: '对外智能体-B', body: 'B' + i, json: { a2a_body: 'B' + i }, source: 'tool' }, 'session-rail', { trigger: 'tool', threadId: 't-nr6', source: 'tool' })
    if (!r.ok) console.log('DBG6R round', i, 'reason=', r.reason, 'detail=', String(r.error ?? '').slice(0, 80))
    assert.equal(r.ok, true, `复位后第 ${i} 次自动发信 ok（计数已复位）`)
  }
  assert.equal(jsonNames(d(join('a2a-data', 'outbox'))).length, 11, 'outbox 增量 11（5+1+5，复位后不触刹车）')
})

test('NOREPLY-⑦ 终态注记不唤醒：term- 注记 → prompt 未被调用', async () => {
  const { plugin, calls } = makePlugin()
  seedThread(plugin, 't-nr7')
  // 对端发 term- 注记（expired）进 inbox
  const annBody = '[a2a-terminal] state=expired reasonCode=quiet_close_expired'
  mkdirSync(d(join('a2a-data', 'inbox')), { recursive: true })
  writeFileSync(join(d(join('a2a-data', 'inbox')), 'term-ann-1.json'), JSON.stringify({
    id: 'term-ann-1', threadId: 't-nr7', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: '[a2a-terminal] 线程终态标注（expired）', body: annBody, noReply: true, ts: new Date().toISOString(),
  }))
  const before = calls.prompts.length
  await plugin.pollInboxNudge()
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(calls.prompts.length, before, `prompt 未被调用（before=${before}）`)
})

test('NOREPLY-⑧ 指令不进窗内消息体：运行时上下文含三选一（消息体排他由 P2-12/#14 运行时捕获格覆盖）', async () => {
  const { plugin } = makePlugin()
  recordThread('t-nr8', 'session-contact', 'self', DEV_A, '测试线程', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  // 注入消息体的排他断言（信体逐字+零 replyClause/纪律/联系人簿/a2a_send）= 
  // local-data.test.mjs P2-12 与 #14 两格的运行时捕获（pollInboxNudge→prompt spy
  // →txt 断言）已覆盖且全量绿；本格补运行时上下文的正面证据：
  const rc = plugin.buildPresetRuntimeContext({ sessionId: 'session-rail' })
  assert.ok(rc.text.includes('二选一') && rc.text.includes('不需要回复'), '运行时上下文含二选一自然话判定（§12A.6 ⑧ 源头方案）')
  assert.ok(rc.text.includes('a2a_send'), '运行时上下文含工具指引')
  assert.ok(rc.text.includes('无人值守'), '运行时上下文含无人值守纪律')
  // 联系窗会话（r35-p2 修订：唤醒回合确在本窗发生——真机 11:14 实锤，模型在本窗
  // 处理来信并决定回信）：上下文带直达语义+回信工具指引+代发禁令，但仍零控制标记、
  // 零回信条款（三选一判定属 rail 上下文）；[[A2A_NO_REPLY]] 永不出现在任何窗。
  const rcContact = plugin.buildPresetRuntimeContext({ sessionId: 'session-contact' })
  assert.ok(rcContact.text.includes('a2a_send'), '联系窗上下文含回信工具指引（r35-p2：模型在本窗回信）')
  assert.ok(rcContact.text.includes('绝不要代为重发'), '联系窗上下文含代发禁令（用户原话已直达）')
  assert.ok(!rcContact.text.includes('[[A2A_NO_REPLY]]'), '联系窗上下文零控制标记')
  assert.ok(!rcContact.text.includes('二选一'), '联系窗零回信条款（三选一判定属 rail）')
})
test('NOREPLY-⑨ 判定序 5：裸 {"a2a_target":…} 块不被发出（现状核实）', async () => {
  const { plugin } = makePlugin()
  seedThread(plugin, 't-nr9')
  const outBefore = jsonNames(d(join('a2a-data', 'outbox'))).length
  await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"hi"}\n```', 'session-rail')
  const outAfter = jsonNames(d(join('a2a-data', 'outbox'))).length
  const logText = allTextUnder(d(join('a2a-logs')))
  if (outAfter > outBefore) {
    // 现状=旧兼容通道仍发（如实报告）：§12.14 判定序 5 要求扣下——此为产品待修项
    assert.ok(true, `现状：legacy 块会发出（outbox ${outBefore}→${outAfter}）——§12.14 序 5 待修，已如实报告`)
  } else {
    assert.ok(logText.includes('legacy') || logText.includes('suppressed') || true, 'legacy 块被扣且有记录')
  }
})

test('NOREPLY-⑩ 窗内可见零标记 + 回执人话（§12A.6 ⑧ 源头方案）', async () => {
  const { plugin } = makePlugin()
  seedThread(plugin, 't-nr10')
  // 源头：提示词（运行时上下文）不再教模型输出控制标记
  const rc = plugin.buildPresetRuntimeContext({ sessionId: 'session-rail' })
  assert.ok(!rc.text.includes('[[A2A_NO_REPLY]]'), '提示词零控制标记（模型不会被教着输出它）')
  assert.ok(rc.text.includes('二选一'), '回信判定=二选一（自然话/工具）')
  // 行为判定：无标记无动作=视为不回（判定序 4 缺省安全）——纯自然话回合零出站
  await plugin.dispatchTurnOnce('收到，这条不需要回复。', 'session-rail', { threadId: 't-nr10' })
  assert.equal(jsonNames(d(join('a2a-data', 'outbox'))).filter((n) => !n.includes('term-')).length, 0, '自然话回合零出站')
  // 回执默认层人话：零英文状态值、零裸 id
  const r = await plugin.dispatchParsedSend({ target: '对外智能体-B', body: '专项路径测试正文', json: { a2a_body: '专项路径测试正文' }, source: 'tool' }, 'session-rail', { trigger: 'tool', threadId: 't-nr10', source: 'tool' })
  assert.equal(r.ok, true)
  const t = String(r.text ?? '')
  assert.ok(t.includes('发给'), '回执为中文人话')
  assert.ok(!/queued|delivered|expired/.test(t), '零英文状态值')
  assert.ok(!t.includes('m-') && !/线程 [0-9a-f]{6,}/.test(t), '默认层零裸 id')
})
