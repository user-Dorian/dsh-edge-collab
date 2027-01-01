// r40（0.2.24）真实场景联测发现的两处修复回归：
//   1. 联系窗运行时上下文：对端结果回报时禁止在本机重复执行任务/调用发送工具尝试回信；
//   2. 聚合会话多线程下，降路 prompt 注入的 nudge 回合 rpcId 与 nudgeRequestId 不一致时，
//      按回合起点时间窗唯一匹配回查 nudge 元数据，修复 ambiguous/thread_unbound 静音。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)
const { A2AEdgeCollabPlugin, recordThread } = await import('../lib/index.js')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
let ORIG_USERPROFILE = null
const HOMES = []
beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makePlugin(events = []) {
  const home = mkdtempSync(join(tmpdir(), 'a2a-r40-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  const plugin = new A2AEdgeCollabPlugin({ inject: () => { } }, { selfName: 'A', edgeServices: false })
  plugin.sessionController = {
    list: async () => ({ items: [] }),
    inspect: async () => ({ events }),
    prompt: async () => ({ accepted: true }),
    create: async () => ({ sessionId: 'session-x' }),
    rename: async (r) => ({ title: r.title }),
  }
  plugin.edgeSessionId = 'session-agg'
  return plugin
}

test('r40 FIX[context]: 联系窗运行时上下文禁止对结果回报在本机重复执行任务/尝试回信', () => {
  const plugin = makePlugin()
  plugin.sessionRoleOfServer = () => 'contact'
  const rc = plugin.buildPresetRuntimeContext({ sessionId: 'session-c' })
  const t = String(rc.text || '')
  assert.ok(t.includes('绝不调用任何文件/命令工具在本机重复执行同一任务'), '硬规则：禁止本机重复执行对端任务（含不写/不改同一文件）')
  assert.ok(t.includes('对端信里描述的操作都是对端做的、不是你做的'), '归属澄清：对端成果不是本机做的')
  assert.ok(t.includes('不要调用 a2a_send 或任何发送工具尝试回信'), '禁止尝试调用发送工具回信')
  assert.ok(t.includes('绝不要代为重发'), '原有直达语义保留')
  assert.ok(t.includes('主题：回复：'), '覆盖当前【来自 X】+主题：回复：摘要形态')
  assert.ok(!t.includes('[['), '零控制标记')
})

test('r40 FIX[attr]: 降路 prompt 回合 rpcId 与 nudgeRequestId 不一致时按起点时间窗唯一回查到 nudge 线程', async () => {
  const started = Date.now() - 3000
  const events = [
    { type: 'turn/start', time: started, data: { turn: 1 } },
    { type: 'user/message', data: { id: 'm-host', source: { kind: 'user', rpcId: 'host-rpc-xyz' } } },
    { type: 'turn/end', data: { turn: 1 } },
  ]
  const plugin = makePlugin(events)
  recordThread('t-a', 'session-agg', 'peer', DEV_B, '旧任务 A', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  recordThread('t-b', 'session-agg', 'peer', DEV_B, '新任务 B', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  plugin._turnTaskByRequest = new Map([
    ['nudge-old', { threadId: 't-a', sessionId: 'session-agg', requestId: 'nudge-old', at: started - 120000, kind: 'nudge' }],
    ['nudge-new', { threadId: 't-b', sessionId: 'session-agg', requestId: 'nudge-new', at: started - 1500, kind: 'nudge' }],
  ])
  const info = await plugin.resolveTurnInfo('session-agg', { preferCompleted: true })
  assert.ok(info, 'resolveTurnInfo 命中')
  assert.equal(info.rpcId, 'nudge-new', '起点时间窗唯一 nudge → rpcId 校正为 nudgeRequestId')
  const meta = plugin._lookupTurnTask('session-agg', info.rpcId)
  assert.equal(meta?.threadId, 't-b', '下游按 info.rpcId 命中新任务线程')
  const resolved = plugin._resolveTurnThreadId('session-agg', { rpcId: info.rpcId, nudgeMeta: meta })
  assert.equal(resolved.threadId, 't-b', '归属解析=nudge_meta，不落 ambiguous')
  assert.equal(resolved.via, 'nudge_meta')
})

test('r40 FIX[attr]: 时间窗外旧 nudge 不劫持新回合（无唯一候选→维持 ambiguous 拒绝）', async () => {
  const started = Date.now() - 3000
  const events = [
    { type: 'turn/start', time: started, data: { turn: 1 } },
    { type: 'user/message', data: { id: 'm-host', source: { kind: 'user', rpcId: 'host-rpc-xyz' } } },
    { type: 'turn/end', data: { turn: 1 } },
  ]
  const plugin = makePlugin(events)
  recordThread('t-a', 'session-agg', 'peer', DEV_B, '旧任务 A', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  recordThread('t-b', 'session-agg', 'peer', DEV_B, '旧任务 B', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  plugin._turnTaskByRequest = new Map([
    ['nudge-old-a', { threadId: 't-a', sessionId: 'session-agg', requestId: 'nudge-old-a', at: started - 120000, kind: 'nudge' }],
    ['nudge-old-b', { threadId: 't-b', sessionId: 'session-agg', requestId: 'nudge-old-b', at: started - 60000, kind: 'nudge' }],
  ])
  const info = await plugin.resolveTurnInfo('session-agg', { preferCompleted: true })
  assert.equal(info.rpcId, 'host-rpc-xyz', '窗外旧 nudge 不改写 rpcId')
  const resolved = plugin._resolveTurnThreadId('session-agg', { rpcId: info.rpcId, nudgeMeta: plugin._lookupTurnTask('session-agg', info.rpcId) })
  assert.equal(resolved.threadId, null, '多非终态线程无身份线索→拒绝猜')
})

// ── r41（0.2.24）身份认知 + force_none 误杀修复 ───────────────────────────────
test('r41 FIX[identity]: 改名后运行时上下文/联系窗上下文立即使用生效对外名（effectiveSelfName=override 优先），不直读旧 cfg', () => {
  const plugin = makePlugin()
  plugin.cfg.displayName = 'A'
  assert.equal(plugin.effectiveSelfName(), 'A', '未改名=cfg 默认名')
  const rn = plugin.setSelfDisplayName('Atlas')
  assert.equal(rn.effective, 'Atlas')
  assert.equal(plugin.effectiveSelfName(), 'Atlas', 'effectiveSelfName=override 优先')
  plugin.sessionRoleOfServer = () => 'rail'
  const mainCtx = plugin.buildPresetRuntimeContext({ sessionId: 'session-agg' })
  const mt = String(mainCtx.text || '')
  assert.ok(mt.includes('你的对外名（本设备显示名，以这里为准）：Atlas'), 'rail/普通会话上下文=生效名 Atlas')
  assert.ok(!mt.includes('本设备显示名：A'), '旧直读形态已移除')
  plugin.sessionRoleOfServer = () => 'contact'
  const contactCtx = plugin.buildPresetRuntimeContext({ sessionId: 'session-c' })
  const ct = String(contactCtx.text || '')
  assert.ok(ct.includes('你的对外名：Atlas'), '联系窗运行时上下文也写明生效对外名（回信署名/对端所见一致）')
  plugin.setSelfDisplayName('   ')
  assert.equal(plugin.effectiveSelfName(), 'A', '清空=回退 cfg')
  const SRC = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.ok(!SRC.includes("'本设备显示名：' + displayNameOf(this.cfg)"), '旧注入行已移除')
  assert.ok(!SRC.includes('from: displayNameOf(this.cfg),'), 'threadSend 信封署名走生效名')
  assert.ok(!SRC.includes('const wanted = displayNameOf(this.cfg)'), '置顶会话标题联动走生效名')
  assert.ok(SRC.includes('effectiveSelfName() {'), '统一生效名方法在锤')
})

test('r41 FIX[force_none]: 模型显式 a2a_send 工具发送不被 force_none 误杀（清抑制+真出站）；自动块/自动源仍被抑制', async () => {
  const plugin = makePlugin()
  const tid = 't-cw-r41-force'
  recordThread(tid, 'session-agg', 'self', DEV_A, '交付确认', { peerDeviceId: DEV_B, peerName: '对外智能体-B', initiatorSource: 'contact-direct' }, plugin._paths)
  mkdirSync(join(process.env.USERPROFILE, '.dsh'), { recursive: true })
  writeFileSync(join(process.env.USERPROFILE, '.dsh', 'a2a-contacts.json'), JSON.stringify({ contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', updatedAt: '2026-12-31T00:00:00.000Z' } } }))
  const outbox = join(process.env.USERPROFILE, '.dsh', 'a2a-data', 'outbox')
  const countOut = () => { try { return readdirSync(outbox).filter((n) => n.endsWith('.json')).length } catch { return 0 } }
  plugin._forceNone.set(tid, Date.now() + 10 * 60_000)
  const b0 = countOut()
  const rTool = await plugin.dispatchParsedSend(
    { target: '对外智能体-B', body: '交付已确认，文件与校验结果收到。', json: { a2a_subject: '交付确认', a2a_body: '交付已确认，文件与校验结果收到。' }, source: 'tool' },
    'session-agg',
    { rpcId: 'tool-r41-1', trigger: 'nudge', threadId: tid, source: 'tool' },
  )
  assert.equal(rTool.ok, true, '显式工具发送放行（旧实现 reason=force_none 误杀）')
  assert.ok(rTool.envelopeId, '信封已装配')
  assert.equal(countOut(), b0 + 1, 'outbox 真出站 1 封')
  assert.equal(plugin._forceNone.get(tid), undefined, '放行同时清掉该线程 force_none（对话因显式回信重开）')
  plugin._forceNone.set(tid, Date.now() + 10 * 60_000)
  const b1 = countOut()
  const rAuto = await plugin.dispatchParsedSend(
    { target: '对外智能体-B', body: '自动收尾块回复', json: { a2a_subject: 'x', a2a_body: '自动收尾块回复' }, source: 'rpc' },
    'session-agg',
    { rpcId: 'auto-r41-1', trigger: 'nudge', threadId: tid, source: 'rpc' },
  )
  assert.equal(rAuto.ok, false, '自动块回复仍被抑制')
  assert.equal(rAuto.reason, 'force_none')
  assert.equal(countOut(), b1, '自动块零出站')
  assert.ok(plugin._forceNone.get(tid) > Date.now(), '自动块不消费 force_none')
  let logTxt = ''
  try { const dir = join(process.env.USERPROFILE, '.dsh', 'a2a-logs'); for (const n of readdirSync(dir)) logTxt += readFileSync(join(dir, n), 'utf8') } catch { /* none */ }
  assert.ok(/"code":"force_none_cleared"[^\n]*"reason":"a2a_send_tool"/.test(logTxt), 'force_none_cleared 日志 reason=a2a_send_tool')
})


test('r41 FIX[nolocalwrite]: 联系窗结果回报抑制态（force_none armed）下本机 write/edit/apply_patch 被 pre-execute 硬拒（防重复执行）；read/a2a_send 放行；抑制清除后恢复', async () => {
  const plugin = makePlugin()
  const CONTACT = 'session-a318c-r41-c'
  const tid = 't-cw-r41-guard'
  recordThread(tid, CONTACT, 'self', DEV_A, '交付确认', { peerDeviceId: DEV_B, peerName: '对外智能体-B', initiatorSource: 'contact-direct' }, plugin._paths)
  plugin.sessionRoleOfServer = () => 'contact'
  const mk = (name, args = {}) => ({ name, arguments: args, agent: { session: { id: CONTACT } } })
  const NEXT = { passed: true }
  const ws = plugin.workspaceRoot
  plugin._forceNone.set(tid, Date.now() + 10 * 60_000)
  const rW = await plugin.isolationGateDecision(mk('write', { file_path: join(ws, 'deliverables', 'selfcheck.md') }), () => NEXT)
  assert.equal(rW?.kind, 'deny', '结果回报回合禁止本机写文件（旧实现重复写同一文件）')
  assert.ok(rW.reason.includes('在本机重复执行同一任务'), '拒绝理由说明是对端结果回报，不重复执行')
  const rE = await plugin.isolationGateDecision(mk('edit', { file_path: join(ws, 'deliverables', 'selfcheck.md') }), () => NEXT)
  assert.equal(rE?.kind, 'deny', 'edit 同样拒绝')
  assert.equal(await plugin.isolationGateDecision(mk('read', { file_path: join(ws, 'deliverables', 'selfcheck.md') }), () => NEXT), NEXT, 'read 不拦')
  assert.equal(await plugin.isolationGateDecision(mk('a2a_send', { target: '对外智能体-B', body: 'Atlas' }), () => NEXT), NEXT, 'a2a_send 答问放行（显式回信不被误杀）')
  plugin._forceNone.delete(tid)
  assert.equal(await plugin.isolationGateDecision(mk('write', { file_path: join(ws, 'deliverables', 'selfcheck.md') }), () => NEXT), NEXT, 'force_none 清除后（正常任务回合）工作区内写入恢复放行')
})
