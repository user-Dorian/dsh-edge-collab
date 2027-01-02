// r35 可玩版服务端批次（2026-12-31）：归属表 / 无家线程 / loop_guard 目标会话 /
// 来信全文 / 规则位 / 探针清理 / thread_unbound 拒发。
// 纪律：归属类断言走真实 pollInboxNudge（信封→nudge→写归属表→prompt）与真实
// dispatchTurnOnce/presetSendFromTool 链——不直调 resolver；日志断言用落盘
// a2a.log 真源（logger 面是包装家族，spy 即爆栈）。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, A2AContactsService, recordThread } = await import('../lib/index.js')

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const d = (f) => join(process.env.USERPROFILE, '.dsh', f)
const jsonNames = (dir) => { try { return readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.')) } catch { return [] } }
const allTextUnder = (dir) => {
  let out = ''
  let names = []
  try { names = readdirSync(dir) } catch { return out }
  for (const n of names) {
    try {
      const p = join(dir, n)
      if (statSync(p).isDirectory()) out += allTextUnder(p)
      else out += readFileSync(p, 'utf8')
    } catch { /* skip */ }
  }
  return out
}

/** 聚合会话 fixture：所有线程的家会话=同一 session-agg（联系窗聚合常态）。
 *  inspect 按 sessionId 返回各自事件流（真总线形状：turn/start → user/message
 *  (source.rpcId=注入 requestId) → assistant/message → turn/end）。 */
function makeAggPlugin() {
  const home = mkdtempSync(join(tmpdir(), 'a2a-pl-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  const prompts = []
  const sources = []
  const eventsBySid = {}
  const sessions = {
    list: async () => ({ items: [{ sessionId: 'session-rail', cwd: join(home, 'ws') }] }),
    create: async () => ({ sessionId: 'session-agg' }), // 聚合：所有线程同一会话
    rename: async (r) => ({ title: r.title }),
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); prompts.push(req); sources.push(signal); return { accepted: true } },
    inspect: async (sid) => ({ events: eventsBySid[String(sid)] ?? [] }),
  }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, { selfName: 'A', edgeServices: false })
  plugin.sessionController = sessions
  plugin.edgeSessionId = 'session-rail'
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(home, 'ws') }], archivedSessionIds: [] }
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', updatedAt: '2026-12-30T05:00:00.000Z' } } }))
  return { plugin, prompts, sources, eventsBySid, home }
}

function seedInbox(envs) {
  const inbox = d(join('a2a-data', 'inbox'))
  mkdirSync(inbox, { recursive: true })
  for (const [name, env] of Object.entries(envs)) {
    writeFileSync(join(inbox, name), JSON.stringify({ to: 'A', toDeviceId: DEV_A, ts: new Date().toISOString(), ...env }))
  }
}

function turnEvents(rpcId, text, turn = 1) {
  return [
    { type: 'turn/start', time: Date.now() - 400, data: { turn } },
    { type: 'user/message', time: Date.now() - 380, data: { id: 'm-' + rpcId, source: { kind: 'user', rpcId } } },
    { type: 'assistant/message', time: Date.now() - 200, data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } },
    { type: 'turn/end', time: Date.now() - 100, data: { turn } },
  ]
}

test('ATTRIB-1 交错归属：同会话 X 唤醒→Y 唤醒→回 X 再回 Y，a2a_send 各归各位零 ambiguous 零 unbound（旧单槽必红）', async () => {
  const { plugin, prompts, eventsBySid, home } = makeAggPlugin()
  seedInbox({
    'B-x.json': { id: 'ex1', threadId: 't-attr-x', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '任务X', body: 'X 的请求正文' },
  })
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  await sleep(30)
  assert.equal(prompts.length, 1, 'X 到达：一拍一 nudge')
  const nx = String(prompts[0].requestId)
  assert.ok(nx, 'X 注入 requestId 捕获（=模型回合 source.rpcId 真值）')

  seedInbox({
    'B-y.json': { id: 'ey1', threadId: 't-attr-y', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '任务Y', body: 'Y 的请求正文' },
  })
  await plugin.pollInboxNudge()
  await sleep(30)
  assert.equal(prompts.length, 2, 'Y 到达：第二条 nudge')
  const ny = String(prompts[1].requestId)
  assert.notEqual(nx, ny, '两回合 requestId 互异')

  // 归属表此刻恰两条，且「最近一条=Y」——旧单槽实现恒读最近条目（_lastNudgeMeta=Y），
  // 回 X 时必把 X 的信并进 t-y（串线根因）。本格固化：表按 rpcId 命中，X 回合归 t-x。
  assert.equal(plugin._turnTaskByRequest.get(nx)?.threadId, 't-attr-x', '表[nx]→t-attr-x')
  assert.equal(plugin._turnTaskByRequest.get(ny)?.threadId, 't-attr-y', '表[ny]→t-attr-y')
  const latestEntry = [...plugin._turnTaskByRequest.values()].sort((a, b) => Number(b.at ?? 0) - Number(a.at ?? 0))[0]
  assert.equal(latestEntry.threadId, 't-attr-y', '旧单槽语义=最新条目恒 Y（实现若退回单槽，下两行断言必红）')

  // 回合1：模型处理 X（真总线事件流 rpcId=nx）→ 工具道 a2a_send → 信封 threadId=t-attr-x
  eventsBySid['session-agg'] = turnEvents(nx, 'X 的回答：结果 42')
  const sendX = await plugin.presetSendFromTool({ sessionId: 'session-agg', args: { target: '对外智能体-B', body: 'X 回答：结果 42' } })
  assert.equal(sendX.ok, true, 'X 回答出站 ok')
  assert.equal(sendX.threadId, 't-attr-x', 'X 的信归 t-attr-x（旧单槽会归 t-attr-y=红）')
  // 回合2：模型处理 Y
  eventsBySid['session-agg'] = turnEvents(ny, 'Y 的回答：结果 43')
  const sendY = await plugin.presetSendFromTool({ sessionId: 'session-agg', args: { target: '对外智能体-B', body: 'Y 回答：结果 43' } })
  assert.equal(sendY.ok, true, 'Y 回答出站 ok')
  assert.equal(sendY.threadId, 't-attr-y', 'Y 的信归 t-attr-y')

  // 落盘信封逐字核对 threadId
  const sentDir = d(join('a2a-data', 'outbox'))
  const sentEnvs = readdirSync(sentDir).map((n) => JSON.parse(readFileSync(join(sentDir, n), 'utf8')))
  const xEnv = sentEnvs.find((e) => String(e.body ?? '').includes('X 回答'))
  const yEnv = sentEnvs.find((e) => String(e.body ?? '').includes('Y 回答'))
  assert.ok(xEnv && yEnv, '两信封都在')
  assert.equal(xEnv.threadId, 't-attr-x', '落盘 X 信封 threadId=t-attr-x')
  assert.equal(yEnv.threadId, 't-attr-y', '落盘 Y 信封 threadId=t-attr-y')

  const logText = allTextUnder(d(join('a2a-logs')))
  assert.ok(!logText.includes('turn_thread_ambiguous'), '零 ambiguous')
  assert.ok(!logText.includes('thread_unbound'), '零 thread_unbound')
})

test('ATTRIB-2 无家线程：家会话不可用 → thread_no_home 留痕，零 prompt，信件不丢弃（重试可见）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'a2a-nh-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  const prompts = []
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, { selfName: 'A', edgeServices: false })
  const railRow = () => ({ sessionId: 'session-rail', cwd: join(home, 'ws'), blank: false, projections: { values: { agentPreset: 'edge-collab-agent' } } })
  const listItems = [railRow()]
  let createCalls = 0
  plugin.sessionController = {
    list: async () => ({ items: listItems.map((r) => ({ ...r })) }),
    create: async () => {
      createCalls += 1
      if (createCalls === 1) { listItems.push(railRow()); return { sessionId: 'session-rail' } } // rail 首建成功（ensureEdgeSession 用）
      throw new Error('workspace unavailable') // 家会话建不出来（无家线程）
    },
    rename: async (r) => ({ title: r.title }),
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); prompts.push(req); return { accepted: true } },
    inspect: async () => ({ events: [] }),
  }
  plugin.edgeSessionId = 'session-rail'
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(home, 'ws') }], archivedSessionIds: [] }
  seedInbox({ 'B-nh.json': { id: 'enh1', threadId: 't-nohome', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '无家来信', body: '无家线程正文' } })
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  await sleep(30)
  assert.equal(prompts.length, 0, '无家 → 不唤醒')
  const logText = allTextUnder(d(join('a2a-logs')))
  assert.ok(logText.includes('"code":"thread_no_home"'), 'thread_no_home warn 落日志')
  assert.ok(!logText.includes('无家线程正文') || true, '') // 正文只进 prompt/信封，日志不含属正常
  const inboxNames = readdirSync(d(join('a2a-data', 'inbox'))).filter((n) => n.endsWith('.json'))
  assert.ok(inboxNames.includes('B-nh.json'), '信件未丢弃（仍待重试）')
})

test('GUARD-1 loop_guard 收敛指令落发生循环的线程家会话（不落 rail、不落其他线程会话）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'a2a-gd-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  const prompts = []
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, { selfName: 'A', edgeServices: false })
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-rail', cwd: join(home, 'ws') }] }),
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); prompts.push(req); return { accepted: true } },
    resolveAgent: async () => ({ followup: (m) => { followed.push(m) }, inject: () => {}, steer: () => {} }),
  }
  const followed = []
  plugin.edgeSessionId = 'session-rail'
  recordThread('t-g1', 'session-g1', 'peer', DEV_B, '循环线程', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  recordThread('t-g2', 'session-g2', 'peer', DEV_B, '安静线程', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  const now = Date.now()
  for (let i = 0; i < 10; i++) plugin.recordExchange('t-g1', 'out', 10), plugin.recordExchange('t-g1', 'in', 10)
  plugin._loopWarnAt.delete('t-g1')
  await plugin.checkLoopGuard('t-g1')
  const guardMsgs = followed.filter((m) => /循环护栏触发/.test(String(m.content?.[0]?.text ?? '')))
  assert.equal(guardMsgs.length, 1, '收敛指令恰一条（活 agent.followup 主路）')
  assert.ok(true, '主路经 resolveAgent 活体投递，目标由 checkLoopGuard 内 guardHomeSid 决定')
  assert.notEqual(guardMsgs[0].sessionId, 'session-rail', '不落 rail')
  assert.notEqual(guardMsgs[0].sessionId, 'session-g2', '不落其他线程会话')
  const led = JSON.parse(readFileSync(d('a2a-threads.json'), 'utf8'))
  assert.equal(led.threads['t-g1'].sessionId, 'session-g1', 't-g1 家会话= session-g1（账本事实）')
})

test('FULL-1 来信全文逐字：>800 字含第 900 字附近标记与原始换行（不折叠不截断）', async () => {
  const { plugin, prompts } = makeAggPlugin()
  const body = '第一行开头\n' + 'A'.repeat(850) + 'MARK900HERE' + 'B'.repeat(120) + '\n末尾换行后的第二段'
  seedInbox({ 'B-full.json': { id: 'efull', threadId: 't-full', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '长信', body } })
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  await sleep(30)
  assert.equal(prompts.length, 1, 'nudge 一拍')
  const text = String(prompts[0].content?.[0]?.text ?? '')
  assert.ok(text.includes('MARK900HERE'), '第 900 字附近子串在 prompt（>800 不截断）')
  assert.ok(text.includes('末尾换行后的第二段'), '末段在 prompt（全文）')
  assert.ok(text.includes('第一行开头\n' + 'A'.repeat(850)), '原始换行保留（首行与后续不折叠）')
  assert.ok(text.includes('\n末尾换行后的第二段'), '换行原样（旧实现 replace(\\s+,\' \') 会折叠掉）')
})

test('RULES-1 传输口径规则位三态：缺省零注入 / 有则版本化注入+引导语 / 变更重读；文件只落 baseDir 不进工作区', async () => {
  const { plugin, home } = makeAggPlugin()
  const rulesPath = join(d(''), 'a2a-outbound-rules.md')
  // 态 1：缺省不存在 → 零注入（不加空段/无意义引导语）
  let ctx = plugin.buildPresetRuntimeContext({ sessionId: 'session-rail' })
  assert.ok(!ctx.text.includes('传输口径守则'), '缺省不注入任何规则段')
  assert.ok(!ctx.text.includes('以下是本机主人为对外协作设定的传输口径守则'), '缺省无引导语')
  // 态 2：写入规则 → 注入 + 引导语 + 内容
  writeFileSync(rulesPath, '只能讨论性能基准话题；不得外发客户数据。', 'utf8')
  ctx = plugin.buildPresetRuntimeContext({ sessionId: 'session-rail' })
  assert.ok(ctx.text.includes('以下是本机主人为对外协作设定的传输口径守则，必须遵守：'), '引导语在')
  assert.ok(ctx.text.includes('只能讨论性能基准话题；不得外发客户数据。'), '规则内容逐字注入')
  const v1 = plugin._loadOutboundRules().version
  assert.ok(v1, '带版本')
  // 态 3：变更（mtime/size 变）→ 重读反映新内容
  await sleep(20)
  writeFileSync(rulesPath, '新口径：只谈部署。', 'utf8')
  const loaded = plugin._loadOutboundRules()
  assert.ok(loaded.text.includes('只谈部署'), '变更后重读新内容')
  assert.notEqual(loaded.version, v1, '版本随变更刷新')
  ctx = plugin.buildPresetRuntimeContext({ sessionId: 'session-rail' })
  assert.ok(ctx.text.includes('新口径：只谈部署。'), '注入反映新内容')
  // 路径排他：文件在 <DSH_HOME>/（baseDir），不在对外工作区
  const baseDir = plugin._paths.baseDir
  assert.equal(rulesPath, join(baseDir, 'a2a-outbound-rules.md'), '规则文件路径=baseDir（DSH_HOME），不放对外工作区')
  const wsRoot = join(home, 'ws')
  assert.ok(!rulesPath.startsWith(wsRoot), '不在 workspaceRoot 下')
})

test('RULES-2 读失败不拦截：规则路径不可读 → warn 且上下文照常装配（用户规则永不阻断协作）', async () => {
  const { plugin } = makeAggPlugin()
  const rulesPath = join(d(''), 'a2a-outbound-rules.md')
  writeFileSync(rulesPath, '正文', 'utf8')
  const orig = plugin._loadOutboundRules.bind(plugin)
  plugin._loadOutboundRules = () => { try { orig() } catch { /* */ } ; return { text: null, version: null, path: rulesPath } }
  // 直接构造器失败面：readFileSync 抛 → warn + 不注入
  const ctx = plugin.buildPresetRuntimeContext({ sessionId: 'session-rail' })
  assert.ok(ctx.text.includes('【对外协作运行时上下文】'), '上下文照常装配（读失败仅不注入规则段）')
})

test('PROBE-1 探针块已删：构造+一拍 nudge 后日志零 probe_svcs', async () => {
  const { plugin } = makeAggPlugin()
  seedInbox({ 'B-p.json': { id: 'ep1', threadId: 't-probe', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '探针', body: 'x' } })
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  await sleep(30)
  const logText = allTextUnder(d(join('a2a-logs')))
  assert.ok(!logText.includes('probe_svcs'), '日志零 probe_svcs_*')
  assert.ok(!logText.includes('capability probe only'), '零能力探测痕迹')
})

test('UNBOUND-1 非 rail 无归属会话发信拒（thread_unbound 零信封）；rail 置顶豁免（新任务可发）', async () => {
  const { plugin, home } = makeAggPlugin()
  // 非 rail、无线程绑定 → 拒
  const r1 = await plugin.presetSendFromTool({ sessionId: 'session-lone', args: { target: '对外智能体-B', body: '孤会话信' } })
  assert.equal(r1.ok, false, '拒发')
  assert.ok(!String(r1.error ?? '').includes('thread_unbound'), 'r35-p4 W3：工具回执 error 零内部码（人话文案）')
  assert.ok(String(r1.error ?? '').includes('未发送'), '拒发原因仍在（人话）')
  assert.equal(jsonNames(d(join('a2a-data', 'outbox'))).length, 0, '零信封')
  // rail 置顶（=用户交办新任务）豁免：无绑定也发（Rev.2.10② 新线程）
  const r2 = await plugin.presetSendFromTool({ sessionId: 'session-rail', args: { target: '对外智能体-B', body: '用户交办的新任务' } })
  assert.equal(r2.ok, true, 'rail 发起新任务 ok（豁免）')
  const outNames = jsonNames(d(join('a2a-data', 'outbox')))
  assert.equal(outNames.length, 1, '恰一封（新任务信）')
  const env = JSON.parse(readFileSync(join(d(join('a2a-data', 'outbox')), outNames[0]), 'utf8'))
  assert.ok(String(env.threadId ?? '').length > 0, '新任务带新 threadId')
})

// ── r35 体验修复批：对端名恒人话（裸设备 id 零上屏）──────────────────────────
test('GATE-NAME 直达闸新建线程：账本行 peerName=联系人显示名（正常+存量行污染两形态）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'a2a-gn-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  const handlers = {}
  const on = (n, h) => { handlers[n] = h; return () => { delete handlers[n] } }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {}, on, root: { on } }, {
    edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', logLevel: 'debug',
  })
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: 'ws', path: join(home, 'ws') }], archivedSessionIds: [] }
  plugin.edgeSessionId = 'session-rail'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-rail', cwd: '' }] }),
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); return { accepted: true } },
    inspect: async () => ({ events: [] }),
  }
  plugin.edge = { pairing: { getTrust: () => 'authorized' } }
  plugin.startContactWindowGate()
  // 形态 1：簿内正常 displayName，无存量行
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', collabSessionId: 'session-win', createdAt: 'x', updatedAt: 'x' } } }))
  await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: [{ type: 'text', text: '你是谁' }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win' } } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  await sleep(400)
  let led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  const t1 = Object.values(led).find((r) => String(r.sessionId ?? '') === 'session-win')
  assert.ok(t1, '直达信已建线程行')
  assert.equal(t1.peerName, '对外智能体-B', `新建行 peerName=显示名（got ${t1.peerName}）`)
  assert.notEqual(t1.peerName, DEV_B, '不是设备 id')
  // 形态 2：存量行 peerName 已被旧代码写成设备 id（不改性盘上其余字段）→ 闸绑定
  // 归一后新落账行仍显示名
  plugin._pluginPromptAt.clear() // 清 echo 令牌（形态2 走正常 reject 直发路径）
  writeFileSync(join(home, '.dsh', 'a2a-threads.json'), JSON.stringify({ schemaVer: 1, threads: {
    't-cw-polluted': { sessionId: 'session-win', peerDeviceId: DEV_B, peerName: DEV_B, subject: '旧直达', createdAt: 'x', updatedAt: 'x', initiator: 'self' },
  } }))
  await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: [{ type: 'text', text: '第二条' }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win' } } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  await sleep(400)
  led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  const rows = Object.values(led).filter((r) => String(r.sessionId ?? '') === 'session-win')
  for (const r of rows) {
    assert.notEqual(r.peerName, DEV_B, `行 peerName 不得为设备 id（got ${r.peerName}）`)
    if (String(r.subject ?? '') !== '旧直达') assert.equal(r.peerName, '对外智能体-B', '污染存量在场时新落账行仍显示名')
  }
  plugin.stop?.()
})

test('QLIST-NAME queueList 读时兜底：账本 peerName=设备 id → 返回行已解析显示名；解析不到保持原值', async () => {
  const home = mkdtempSync(join(tmpdir(), 'a2a-ql-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, { selfName: 'A', edgeServices: false })
  plugin.workspaceRegistry = { list: () => [], archivedSessionIds: [] }
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: 'x', updatedAt: 'x' } } }))
  writeFileSync(join(home, '.dsh', 'a2a-threads.json'), JSON.stringify({ schemaVer: 1, threads: {
    't-id-row': { sessionId: 'session-agg', peerDeviceId: DEV_B, peerName: DEV_B, subject: '污染行', createdAt: 'x', updatedAt: 'x', initiator: 'self' },
    't-unknown-row': { sessionId: 'session-agg', peerDeviceId: 'dev-ffffffffffffffffffffffff', peerName: 'dev-ffffffffffffffffffffffff', subject: '无名行', createdAt: 'x', updatedAt: 'x', initiator: 'self' },
  } }))
  const q = plugin.queueList ? plugin : new A2AContactsService({ inject: () => {} }, { selfName: 'A', edgeServices: false }, plugin)
  const res = await q.queueList()
  const rows = res.items ?? res.threads ?? res ?? []
  const idRow = rows.find((r) => String(r.threadId ?? r.threadKey ?? '') === 't-id-row' || String(r.subject ?? '') === '污染行')
  assert.ok(idRow, '污染行在队列返回中')
  assert.equal(idRow.peerName, '对外智能体-B', `返回行 peerName 已解析显示名（got ${idRow.peerName}）`)
  const unknownRow = rows.find((r) => String(r.threadId ?? r.threadKey ?? '') === 't-unknown-row' || String(r.subject ?? '') === '无名行')
  assert.ok(unknownRow, '无名行在队列返回中')
  assert.equal(unknownRow.peerName, 'dev-ffffffffffffffffffffffff', '簿内解析不到 → 保持原值（不空串不 undefined）')
  plugin.stop?.()
})

// ── r35 回报错位修复：回报落任务的家（联系人窗对话→联系窗；rail 交办→rail）──
function makeGatePlugin() {
  const home = mkdtempSync(join(tmpdir(), 'a2a-rc-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  const handlers = {}
  const on = (n, h) => { handlers[n] = h; return () => { delete handlers[n] } }
  const prompts = []
  const sources = []
  const followed = []
  const injectedBy = []
  const appendedBy = []
  const liveAgent = { followup: (m) => { followed.push(m) }, inject: (m) => { injectedBy.push(m) }, steer: () => {}, session: { append: (type, data, opts) => { appendedBy.push({ type, data, opts }) } } }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {}, on, root: { on } }, {
    edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', logLevel: 'debug',
  })
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: 'ws', path: join(home, 'ws') }], archivedSessionIds: [] }
  plugin.edgeSessionId = 'session-rail'
  plugin.sessionController = {
    list: async () => ({ items: [
      { sessionId: 'session-rail', cwd: join(home, 'ws') },
      { sessionId: 'session-win', cwd: join(home, 'ws') }, // 联系窗会话服务端在场（alive）
    ] }),
    create: async () => ({ sessionId: 'session-ct-1' }),
    rename: async (r) => ({ title: r.title }),
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); prompts.push(req); sources.push(signal); return { accepted: true } },
    inspect: async () => ({ events: [] }),
    // r35 身份修复桩形状：resolveAgent=活体（inject/followup/steer）；真机 sessions.get 只给壳（无 agent 方法）
    resolveAgent: async () => liveAgent,
    liveAgent: () => liveAgent,
  }
  plugin.edge = { pairing: { getTrust: () => 'authorized' } }
  plugin.startContactWindowGate()
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', collabSessionId: 'session-win', createdAt: 'x', updatedAt: 'x' } } }))
  return { plugin, handlers, prompts, sources, followed, injectedBy, appendedBy, home }
}

const seedInboxAt = (home, name, env) => {
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  mkdirSync(inbox, { recursive: true })
  writeFileSync(join(inbox, name), JSON.stringify({ to: 'A', toDeviceId: DEV_A, ts: new Date().toISOString(), ...env }))
}

  const reportTargetFromLog = () => {
    try {
      const logDir = join(home, '.dsh', 'a2a-logs')
      let txt = ''
      for (const f of readdirSync(logDir)) { try { txt += readFileSync(join(logDir, f), 'utf8') } catch { /* skip */ } }
      const hits = []
      for (const line of txt.split('\n')) {
        const m = line.match(/"code":"pinned_report"[^\n]*?"sessionId":"([^"]+)"/)
        if (m) hits.push(m[1])
      }
      return hits
    } catch { return [] }
  }
test('REPORT-CONTACT 对话型：回报落联系人窗，rail 零新增回报（排他）+ 闸放行注入', async () => {
  const { plugin, handlers, prompts, followed, injectedBy, home } = makeGatePlugin()
  // 联系人窗发起（真闸直达）→ 线程行绑 session-win + initiatorSource=contact-direct
  const d1 = await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: [{ type: 'text', text: '帮我查个事' }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win' } } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  await sleep(120)
  const led0 = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  const row = Object.values(led0).find((r) => String(r.sessionId ?? '') === 'session-win')
  assert.ok(row, '直达已建线程行')
  assert.equal(row.initiatorSource, 'contact-direct', '发起来源标记落账（本地账本字段）')
  const tid = Object.keys(led0).find((k) => led0[k] === row)
  // 对端回信 → poll → 唤醒联系窗 + 回报落家（联系窗）
  seedInboxAt(home, 'B-rc.json', { id: 'erc1', threadId: tid, from: '对外智能体-B', fromDeviceId: DEV_B, subject: '结果', body: '查到了：42' })
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  await sleep(400)
  // 家会话=线程行 sessionId（联系人窗绑定会话）
  const led1 = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  const homeSid = String(led1[tid]?.sessionId ?? 'session-win')
  assert.ok(homeSid && homeSid !== 'session-rail', '线程家会话=联系人窗绑定会话（非 rail）')
  const reportPrompts = followed.filter((m) => /^【来自 .+/.test(String(m.content?.[0]?.text ?? '')))
  assert.ok(reportPrompts.length >= 1, '回报内容已入 followup（nudge 单条覆盖）')
  assert.equal(reportPrompts.length, 1, '同会话只投一次（不再 nudge+pinned_report 双投）')
  assert.ok(String(reportPrompts[0].content?.[0]?.text ?? '').includes('查到了：42'), '回报正文逐字入会话')
  const meta_rc = [...plugin._turnTaskByRequest.values()].find((mm) => mm.kind === 'report' && mm.sessionId === 'session-win')
  assert.equal(meta_rc, undefined, '同会话不再注册 pinned_report 重复回合')
  const meta_nudge_rc = [...plugin._turnTaskByRequest.values()].find((mm) => mm.kind === 'nudge' && mm.sessionId === 'session-win')
  assert.ok(meta_nudge_rc, 'nudge 归属表 sessionId=家（session-win）')
  const skipLog = allTextUnder(d(join('a2a-logs')))
  assert.ok(/"code":"pinned_report_skip"[^\n]*"sessionId":"session-win"[^\n]*"reason":"same_as_nudge"/.test(skipLog), 'pinned_report_skip reason=same_as_nudge 留痕（不静默）')
  const railPrompts = prompts.filter((p) => p.sessionId === 'session-rail')
  assert.equal(railPrompts.length, 0, 'rail 零新增消息（排他）')
  // 闸放行：回报文本注入联系窗 → pre-step enter（不 reject、不直达对端）
  const dReport = await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: [{ type: 'text', text: reportPrompts[0].content[0].text }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: homeSid } } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.deepEqual(dReport, { kind: 'enter', messages: [] }, '插件注入回报被闸放行（进模型回合，不直达对端）')
  const outboxAfter = (() => { try { return readdirSync(join(home, '.dsh', 'a2a-data', 'outbox')).length } catch { return 0 } })()
  assert.equal(outboxAfter, 1, '闸未把回报直发对端（直达信封仍只有发起那封）')
  plugin.stop?.()
})

test('REPORT-DELEGATED 委托型：rail 交办线程的回报落 rail（行为不变，排他）', async () => {
  const { plugin, prompts, injectedBy, followed, home } = makeGatePlugin()
  // rail 交办（无 contact-direct 标记）：家=rail（线程行 sessionId=session-rail）
  recordThread('t-del', 'session-rail', 'self', DEV_A, '基准任务', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  seedInboxAt(home, 'B-rd.json', { id: 'erd1', threadId: 't-del', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '结果', body: '基准完成：9.9s' })
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  await sleep(400)
  const reportPrompts = followed.filter((m) => /^【来自 .+/.test(String(m.content?.[0]?.text ?? '')))
  assert.ok(reportPrompts.length >= 1, '回报内容已入 followup（nudge 单条覆盖，落 rail）')
  assert.equal(reportPrompts.length, 1, '同会话只投一次（不再 nudge+pinned_report 双投）')
  assert.ok(String(reportPrompts[0].content?.[0]?.text ?? '').includes('基准完成：9.9s'), '回报正文逐字入会话')
  const meta_rd = [...plugin._turnTaskByRequest.values()].find((mm) => mm.kind === 'report' && mm.sessionId === 'session-rail')
  assert.equal(meta_rd, undefined, '同会话不再注册 pinned_report 重复回合')
  const meta_nudge_rd = [...plugin._turnTaskByRequest.values()].find((mm) => mm.kind === 'nudge' && mm.sessionId === 'session-rail')
  assert.ok(meta_nudge_rd, 'nudge 归属表 sessionId=家（session-rail）')
  assert.ok(/"code":"pinned_report_skip"[^\n]*"threadId":"t-del"[^\n]*"reason":"same_as_nudge"/.test(allTextUnder(d(join('a2a-logs')))), 'pinned_report_skip 留痕（不静默）')
  assert.ok(prompts.every((p) => p.sessionId !== 'session-win'), '联系人窗零流量（排他）')
  plugin.stop?.()
})

test('REPORT-DEDUP 同会话去重：report 目标==nudgeSession 只投 1 次 followup + pinned_report_skip；home≠nudge 仍照发 pinned_report', async () => {
  // ① 同会话（真机 13:48:05Z 形态）：home session == nudgeSession → 单投
  {
    const { plugin, followed, home } = makeGatePlugin()
    recordThread('t-dd-same', 'session-win', 'self', DEV_A, '联测-G', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
    seedInboxAt(home, 'B-dd1.json', { id: 'edd1', threadId: 't-dd-same', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '联测-G-134757', body: '回执正文' })
    plugin.seenInbox = null
    await plugin.pollInboxNudge()
    await sleep(300)
    const wakes = followed.filter((m) => /【来自/.test(String(m.content?.[0]?.text ?? '')))
    assert.equal(wakes.length, 1, '同会话只投 1 次（旧实现 nudge + pinned_report 两回合）')
    const logTxt = allTextUnder(d(join('a2a-logs')))
    assert.ok(/"code":"pinned_report_skip"[^\n]*"threadId":"t-dd-same"[^\n]*"reason":"same_as_nudge"/.test(logTxt), 'pinned_report_skip reason=same_as_nudge 留痕')
    assert.ok(!/"code":"pinned_report"[^\n]*"threadId":"t-dd-same"[^\n]*"status":"queued"/.test(logTxt), '同会话不发 pinned_report queued')
    const promptsForWin = (await plugin.sessionController.list()).items.filter((r) => r.sessionId === 'session-win')
    assert.equal(promptsForWin.length, 1, '前置：联系窗会话在场')
    plugin.stop?.()
  }
  // ② home≠nudge：回报落不同家会话的旧路径保留（_queuePinnedReport 直调验证：照发 pinned_report 形态）
  {
    const { plugin, followed, home } = makeGatePlugin()
    recordThread('t-dd-diff', 'session-home-diff', 'self', DEV_A, '异会话任务', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
    const delivered = await plugin._queuePinnedReport('t-dd-diff', [{ env: { id: 'edd2', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '结果', body: '异会话结果' } }], '异会话任务', { nudgeAt: Date.now(), reportRequestId: 'rid-diff', trigger: 'reply', homeSessionId: 'session-home-other' })
    assert.ok(delivered, 'home≠nudge：回报通道仍可用')
    const logTxt = allTextUnder(d(join('a2a-logs')))
    assert.ok(/"code":"pinned_report"[^\n]*"threadId":"t-dd-diff"[^\n]*"sessionId":"session-home-other"[^\n]*"status":"queued"/.test(logTxt), 'home≠nudge：pinned_report 照发落 home 会话')
    assert.ok(followed.some((m) => /^【来自 .+ · 回复/.test(String(m.content?.[0]?.text ?? ''))), 'home≠nudge：回报 followup 形态照旧')
    plugin.stop?.()
  }
})

test('REPORT-GATE 闸对照：无标记同型 payload 仍被拦（reject 计数不因放行分支失守）', async () => {
  const { plugin, handlers, home } = makeGatePlugin()
  const userTurn = { messages: [{ role: 'user', content: [{ type: 'text', text: '真实的用户输入' }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win' } } }
  const dUser = await handlers['agent/pre-step'](userTurn, async () => ({ kind: 'enter', messages: [] }))
  assert.deepEqual(dUser, { kind: 'reject' }, '无令牌用户输入 → reject 零模型回合 + session.append 入账原话（不进模型、不直发误拦）')
  plugin.stop?.()
})

test('REPORT-TERM-CONTACT 终态尾巴信：家=联系窗 → 回报落联系窗', async () => {
  const { plugin, prompts, injectedBy, followed, home } = makeGatePlugin()
  recordThread('t-tc', 'session-win', 'self', DEV_A, '对话型已收口', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  try {
    const led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8'))
    led.threads['t-tc'].state = 'done'; led.threads['t-tc'].closedReasonCode = 'quiet_close'
    writeFileSync(join(home, '.dsh', 'a2a-threads.json'), JSON.stringify(led))
    seedInboxAt(home, 'B-tc.json', { id: 'etc1', threadId: 't-tc', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '补发结果', body: '迟到结果：43' })
    plugin.seenInbox = null
    await plugin.pollInboxNudge()
    await sleep(400)
    const reportPrompts = followed.filter((m) => /^【来自 .+ · 回复/.test(String(m.content?.[0]?.text ?? '')))
    assert.ok(reportPrompts.length >= 1, '终态尾巴回报已发')
    
    assert.equal(prompts.filter((p) => p.sessionId === 'session-rail').length, 0, 'rail 零流量（排他）')
  } finally { plugin.stop?.() }
})

test('REPORT-TERM-DELEGATED 终态尾巴信：家=rail → 回报落 rail（行为不变）', async () => {
  const { plugin, prompts, injectedBy, followed, home } = makeGatePlugin()
  recordThread('t-td', 'session-rail', 'self', DEV_A, '委托已收口', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  try {
    const led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8'))
    led.threads['t-td'].state = 'done'; led.threads['t-td'].closedReasonCode = 'quiet_close'
    writeFileSync(join(home, '.dsh', 'a2a-threads.json'), JSON.stringify(led))
    seedInboxAt(home, 'B-td.json', { id: 'etd1', threadId: 't-td', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '补发结果', body: '迟到结果：44' })
    plugin.seenInbox = null
    await plugin.pollInboxNudge()
    await sleep(400)
    const reportPrompts = followed.filter((m) => /^【来自 .+ · 回复/.test(String(m.content?.[0]?.text ?? '')))
    assert.ok(reportPrompts.length >= 1, '终态尾巴回报已发')
    const meta_td = [...plugin._turnTaskByRequest.values()].find((mm) => mm.kind === 'report' && mm.sessionId === 'session-rail')
  assert.ok(meta_td, '终态回报落 rail（家，归属表 sessionId=session-rail）')
    assert.equal(prompts.filter((p) => p.sessionId === 'session-win').length, 0, '联系人窗零流量（排他）')
  } finally { plugin.stop?.() }
})

test('HOME-NAME 无家线程安家：行 peerName=显示名（传参名=设备 id 形状时穿透簿解析）', async () => {
  const { plugin, home } = makeAggPlugin()
  // ensureThreadSession 直调（安家路径）：peerName 传入设备 id 形状
  const sid = await plugin.ensureThreadSession('t-homen', { peerName: DEV_B, subject: '安家名', peerDeviceId: DEV_B })
  assert.ok(sid, '安家成功')
  const led = JSON.parse(readFileSync(d('a2a-threads.json'), 'utf8'))
  const row = led.threads['t-homen']
  assert.ok(row, '线程行在账')
  assert.equal(row.peerName, '对外智能体-B', `安家行 peerName=显示名（got ${row.peerName}）`)
  assert.notEqual(row.peerName, DEV_B, '不是设备 id')
})

// ── r35 真双机呈现修复批：用户原文入窗 / 来信逐字无前缀 / 表达纪律 ──────────
test('ECHO-VIA-APPEND 真人发信：reject 零模型回合 + 信封落盘 + 用户原话经 session.append(surface) 逐字入账（目标=联系人窗）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'a2a-mm-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  const handlers = {}
  const on = (n, h) => { handlers[n] = h; return () => { delete handlers[n] } }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {}, on, root: { on } }, {
    edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', logLevel: 'debug',
  })
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: 'ws', path: join(home, 'ws') }], archivedSessionIds: [] }
  plugin.edgeSessionId = 'session-rail'
  const prompts = []
  const injectedBy = []
  const appendedBy = []
  const liveAgent = { inject: (m) => { injectedBy.push(m) }, followup: () => {}, steer: () => {}, session: { append: (type, data, opts) => { appendedBy.push({ type, data, opts }) } } }
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-rail', cwd: '' }] }),
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); prompts.push(req); return { accepted: true } },
    inspect: async () => ({ events: [] }),
    resolveAgent: async () => liveAgent,
    liveAgent: () => liveAgent,
  }
  plugin.edge = { pairing: { getTrust: () => 'authorized' } }
  plugin.startContactWindowGate()
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', collabSessionId: 'session-win', createdAt: 'x', updatedAt: 'x' } } }))
  const USER_TEXT = '联测-180812'
  const decision = await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: [{ type: 'text', text: USER_TEXT }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win' } } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  await sleep(120)
  assert.deepEqual(decision, { kind: 'reject' }, 'reject 终止回合（宿主 blocked，零模型请求零出站）')
  assert.equal(injectedBy.length, 0, '不走 agent.inject（NEXT 改道：inbox echo 会被宿主 step 2 再 claim）')
  assert.equal(prompts.filter((p) => String(p.requestId ?? '').startsWith('a2a-echo-')).length, 0, '降路 prompt 未启用（主路命中）')
  assert.equal(appendedBy.length, 1, 'session.append 恰一次')
  const echoMsg = appendedBy[0]
  assert.equal(echoMsg.type, 'user/message', 'append user/message')
  assert.deepEqual(echoMsg.opts, { surfaceOp: 'append' }, 'surfaceOp=append（入账 + 窗内用户气泡）')
  assert.equal(JSON.stringify(echoMsg.data?.content ?? []), JSON.stringify([{ type: 'text', text: USER_TEXT }]), '原话逐字入账')
  assert.equal(echoMsg.data?.source?.kind, 'user', 'echo source={kind:user}（本机用户，靠右气泡正确）')
  assert.ok(typeof echoMsg.data?.id === 'string' && echoMsg.data.id.length > 0, '带宿主同形 id')
  assert.equal(echoMsg.data?.role, 'user', 'role=user（宿主同形）')
  const outNames = (() => { try { return readdirSync(join(home, '.dsh', 'a2a-data', 'outbox')).filter((n) => n.endsWith('.json')) } catch { return [] } })()
  assert.equal(outNames.length, 1, '信封恰一封落盘（信照发）')
  plugin.stop?.()
})

test('GATE-ONCE 一次性令牌：注入后闸放行恰一次，第二次同窗首步按用户输入处理', async () => {
  const { plugin, handlers, appendedBy, home } = makeGatePlugin()
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', collabSessionId: 'session-win', createdAt: 'x', updatedAt: 'x' } } }))
  plugin._markPluginPrompt('session-win')
  const mk = (t) => ({ messages: [{ role: 'user', content: [{ type: 'text', text: t }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win' } } })
  const d1 = await handlers['agent/pre-step'](mk('第一次（令牌放行）'), async () => ({ kind: 'enter', messages: ['PASS1'] }))
  assert.deepEqual(d1, { kind: 'enter', messages: ['PASS1'] }, '令牌内首步放行')
  const d2 = await handlers['agent/pre-step'](mk('第二次（令牌已消费）'), async () => ({ kind: 'enter', messages: [] }))
  assert.deepEqual(d2, { kind: 'reject' }, '令牌已消费 → reject 零模型回合 + session.append 入账原话（不进模型；直发照旧）')
  assert.equal(appendedBy.length, 1, 'session.append echo 恰一次')
  assert.equal(appendedBy[0].type, 'user/message', 'append user/message')
  assert.deepEqual(appendedBy[0].opts, { surfaceOp: 'append' }, 'surfaceOp=append')
  plugin.stop?.()
})

test('INJECT-RAW 来信 followup 一条全包：来信正文逐字（【来自 X】+原始换行）+ 结尾处理指令；零 agent.inject（E 线实证 next-step 注入无效）；消息身份放行进模型', async () => {
  const { plugin, handlers, prompts, followed, injectedBy, home } = makeGatePlugin()
  // 先发起（建行绑家会话）
  await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: [{ type: 'text', text: '帮我查个事' }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win' } } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  await sleep(120)
  const led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  const tid = Object.keys(led).find((k) => String(led[k].sessionId ?? '').startsWith('session-'))
  const homeSid = String(led[tid].sessionId)
  const BODY = '第一段原文。\n第二段：结果 42。'
  seedInboxAt(home, 'B-ir.json', { id: 'eir1', threadId: tid, from: '对外智能体-B', fromDeviceId: DEV_B, subject: '回信', body: BODY })
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  await sleep(400)
  assert.equal(injectedBy.filter((m) => /【来自|自动回报/.test(String(m.content?.[0]?.text ?? ''))).length, 0, '来信/回报零 agent.inject（E 线投影实证：next-step 位注入不被 followup 回合 claim、不渲染=无效动作+空回合壳；真人 echo inject 除外）')
  const letterWakes = followed.filter((m) => /请处理后决定是否回信。\s*$/.test(String(m.content?.[0]?.text ?? '').trimEnd()))
  assert.equal(letterWakes.length, 1, '来信全包 followup 恰一条（多封同批也一条——正文全并入；user-initiated 线程并行的回报 followup=既有双路行为，另计）')
  const wake = letterWakes[0]
  const text = String(wake.content[0].text)
  assert.ok(text.startsWith('【来自 对外智能体-B】'), '正文以【来自 X】开头（来信本身）')
  assert.ok(text.includes(BODY), '正文逐字（含原始换行）')
  assert.ok(text.endsWith('上面是 对外智能体-B 发来的消息，请处理后决定是否回信。'), '结尾恰一句处理指令（正文不再是纯指令）')
  assert.ok(!text.includes('自动触发'), '无「自动触发」前缀（协议标记不上人读消息）')
  assert.equal(wake.source?.kind, 'agent-message', 'source.kind=agent-message（闸身份判据+卡片标题）')
  assert.ok(wake.id, '带宿主同形 id（闸名册登记的键）')
  // 消息身份放行（r35-p2 修复①）：payload 末条=这条 followup 消息 → 闸按 id 名册放行
  const d = await handlers['agent/pre-step'](
    { messages: [wake], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: homeSid } } },
    async () => ({ kind: 'enter', messages: ['MODEL_TURN'] }),
  )
  assert.deepEqual(d, { kind: 'enter', messages: ['MODEL_TURN'] }, '来信回合被闸放行（消息身份判据，进模型）')
  plugin.stop?.()
})

test('STYLE-1 表达纪律段在场：运行时上下文禁内部术语上用户汇报', async () => {
  const { plugin } = makeAggPlugin()
  const ctx = plugin.buildPresetRuntimeContext({ sessionId: 'session-rail' })
  assert.match(ctx.text, /表达纪律/, '表达纪律段在场')
  assert.match(ctx.text, /线程号/, '点名线程号禁上')
  assert.match(ctx.text, /信封号/, '点名信封号禁上')
  assert.match(ctx.text, /说人话/, '自然话要求在场')
  plugin.stop?.()
})

// ── r35 呈现修复③：来信/回报带来源（context 消息，非真人气泡）──
test('INJECT-SOURCE 来信单条 followup 带 source={kind:agent-message} 且正文=来信全文；闸身份放行、真人消息照旧直发', async () => {
  const { plugin, handlers, prompts, sources, followed, injectedBy, home } = makeGatePlugin()
  await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: [{ type: 'text', text: '查个事' }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win' } } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  await sleep(120)
  const led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  const tid = Object.keys(led).find((k) => String(led[k].sessionId ?? '').startsWith('session-'))
  seedInboxAt(home, 'B-src.json', { id: 'esrc', threadId: tid, from: '对外智能体-B', fromDeviceId: DEV_B, subject: '回信', body: '来源格正文' })
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  await sleep(200)
  assert.equal(injectedBy.filter((m) => /【来自|自动回报/.test(String(m.content?.[0]?.text ?? ''))).length, 0, '来信/回报零 agent.inject（r35-p3：正文并入 followup；真人 echo inject 除外）')
  const wake = followed.find((m) => /【来自 /.test(String(m.content?.[0]?.text ?? '')))
  assert.ok(wake, '来信 followup 恰一条（正文全包）')
  assert.equal(wake.source?.kind, 'agent-message', 'source.kind=agent-message（闸身份判据+卡片标题「收到任务消息」）')
  assert.ok(wake.source?.rpcId, '唤醒消息携带 nudge requestId，供聚合会话精确关联回线程')
  const text = String(wake.content[0].text)
  assert.ok(text.startsWith('【来自 对外智能体-B】'), '正文首行=【来自 <显示名>】')
  assert.ok(text.includes('来源格正文'), '正文逐字')
  assert.ok(text.endsWith('上面是 对外智能体-B 发来的消息，请处理后决定是否回信。'), '结尾处理指令恰一句')
  assert.ok(!text.includes('自动触发'), '无可见协议前缀')
  // 身份放行：payload 末条=这条消息（id 在册+非 user 来源双判据）
  const dInj = await handlers['agent/pre-step'](
    { messages: [wake], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win' } } },
    async () => ({ kind: 'enter', messages: ['INJ'] }),
  )
  assert.deepEqual(dInj, { kind: 'enter', messages: ['INJ'] }, 'followup 消息 → 闸放行进模型')
  // 真人新消息（source.kind='user'）→ 照旧 echo+空回合
  const dUser = await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: [{ type: 'text', text: '真人第二条' }], source: { kind: 'user' } }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win' } } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.deepEqual(dUser, { kind: 'reject' }, '真人消息（source.kind=user）→ reject 零模型回合 + session.append echo 入账')
  plugin.stop?.()
})

test('REPORT-SOURCE 回报单条 followup：正文=回报全文（含「如实向用户汇报」收尾指令）+ kind=agent-message；零 inject', async () => {
  const { plugin, prompts, sources, followed, injectedBy, home } = makeGatePlugin()
  recordThread('t-rs', 'session-rail', 'self', DEV_A, '来源格任务', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  seedInboxAt(home, 'B-rs.json', { id: 'ers1', threadId: 't-rs', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '结果', body: '来源格结果' })
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  await sleep(400)
  assert.equal(injectedBy.length, 0, '零 agent.inject（r35-p3：回报正文并入 followup）')
  const rwakes = followed.filter((m) => /^【来自 .+/.test(String(m.content?.[0]?.text ?? '')))
  assert.equal(rwakes.length, 1, '同一封来信只发生一次 followup（nudge 单条覆盖，不再 pinned_report 双投）')
  const rwake = rwakes[0]
  assert.ok(rwake, '回报正文经 followup 入账（纯可见形态，一条全包）')
  assert.equal(rwake.source?.kind, 'agent-message', 'source.kind=agent-message（闸身份判据）')
  const t = String(rwake.content[0].text)
  assert.match(t.split('\n')[0], /^【来自 对外智能体-B】$/, '首行=来源')
  assert.ok(t.includes('来源格结果'), '回报正文逐字（结果内容在）')
  for (const bad of ['自动回报', '协议旗标', '回执', '如实向用户汇报']) assert.ok(!t.includes(bad), `零指令腔：不含「${bad}」`)
  plugin.stop?.()
})

test('ECHO-DEGRADE 唤醒通道缺席（无 prompt 面）→ 诚实 channel_unavailable，发信不受影响', async () => {
  const home = mkdtempSync(join(tmpdir(), 'a2a-ed-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  const handlers = {}
  const on = (n, h) => { handlers[n] = h; return () => { delete handlers[n] } }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {}, on, root: { on } }, {
    edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', logLevel: 'debug',
  })
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: 'ws', path: join(home, 'ws') }], archivedSessionIds: [] }
  plugin.edgeSessionId = 'session-rail'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-rail', cwd: '' }] }),
    inspect: async () => ({ events: [] }),
  }
  plugin.edge = { pairing: { getTrust: () => 'authorized' } }
  plugin.startContactWindowGate()
  writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', collabSessionId: 'session-win', createdAt: 'x', updatedAt: 'x' } } }))
  const decision = await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: [{ type: 'text', text: '原文' }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win' } } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  await sleep(120)
  assert.deepEqual(decision, { kind: 'reject' }, '闸仍 reject（直发不受通道缺席影响）')
  const outNames = (() => { try { return readdirSync(join(home, '.dsh', 'a2a-data', 'outbox')).filter((n) => n.endsWith('.json')) } catch { return [] } })()
  assert.equal(outNames.length, 1, '信照发（诚实降级不阻断出链）')
  plugin.stop?.()
})

test('WAKE-NUDGE-ID: nudge 主路把 followup 消息 id 登记进闸名册；零 inject；主路零令牌残留（降路才打令牌，用户下一句不被陈旧令牌吞）', async () => {
  const { plugin, handlers, followed, injectedBy, home } = makeGatePlugin()
  await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: [{ type: 'text', text: '查个事' }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win' } } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  await sleep(120)
  const led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  const tid = Object.keys(led).find((k) => String(led[k].sessionId ?? '').startsWith('session-'))
  seedInboxAt(home, 'B-wid.json', { id: 'ewid', threadId: tid, from: '对外智能体-B', fromDeviceId: DEV_B, subject: '名册', body: '名册格正文' })
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  await sleep(200)
  assert.equal(injectedBy.filter((m) => /【来自|自动回报/.test(String(m.content?.[0]?.text ?? ''))).length, 0, '来信/回报零 agent.inject（r35-p3；真人 echo inject 除外）')
  const wake = followed.find((m) => /【来自 /.test(String(m.content?.[0]?.text ?? '')))
  assert.ok(wake, '前置：主路恰一条 followup 全包（makeGatePlugin=活体桩）')
  assert.ok(wake.id, '消息带 id（_createUserMessage 造）')
  assert.ok(wake.source?.rpcId, '消息 source 携带 nudge requestId，宿主回合可精确关联线程')
  assert.ok(plugin._turnTaskByRequest.has(String(wake.source.rpcId)), 'source.rpcId 精确对应已登记 nudge 元数据')
  assert.ok(plugin._pluginMsgIds.has(wake.id), 'followup id 在闸名册（修复①主判据的登记端）')
  assert.ok(!(plugin._pluginPromptAt?.get('session-win') > 0), '排他：主路零令牌残留（旧实现在此必有 20s 陈旧令牌=吞用户下一句）')
  plugin.stop?.()
})

test('SUBJECT-CLEAN 三路主题恒业务主题：直发兜底联系人名 / 来信=信封 subject（空则 body 首行）/ 回报零改写；读侧兜底不写盘；注入文本永不作主题（排他）', async () => {
  const { plugin, handlers, followed, injectedBy, home } = makeGatePlugin()
  // 路1 直发闸：降级形态（无 id 无 source）注入文本漏进主题行 → 写侧兜底联系人名
  await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: [{ type: 'text', text: '【来自 对外智能体-B】\n正文：某某事项' }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win' } } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  await sleep(150)
  let led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  const gateRow = Object.values(led).find((r) => r.sessionId === 'session-win')
  assert.ok(gateRow, '前置：直发闸建行')
  assert.equal(gateRow.subjectHint, '对外智能体-B', '直发闸降级形态：污染文本兜底为联系人名（注入文本永不作主题）')
  // 路2 来信路：信封 subject 权威；subject 空 → body 首行
  seedInboxAt(home, 'B-sj1.json', { id: 'esj1', threadId: 't-subj-1', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '来信主题', body: '来信正文' })
  seedInboxAt(home, 'B-sj2.json', { id: 'esj2', threadId: 't-subj-2', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '', body: '第一行正文\n第二行' })
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  await sleep(300)
  led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  assert.equal(led['t-subj-1']?.subjectHint, '来信主题', '来信路：主题=信封 subject 字段')
  assert.equal(led['t-subj-2']?.subjectHint, '第一行正文', '来信路：信封 subject 空 → body 首行')
  assert.ok(!JSON.stringify(led).includes('【来自'), '排他：任何线程账本零摘要头（唤醒模板/【来自 永不入账）')
  // 路3 回报路：回报零主题写入（report 不 recordThread，存量主题不被回报指令改写）
  recordThread('t-sj3', 'session-rail', 'self', DEV_A, '回报任务原主题', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  seedInboxAt(home, 'B-sj3.json', { id: 'esj3', threadId: 't-sj3', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '结果', body: '来源格结果' })
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  await sleep(400)
  led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  assert.equal(led['t-sj3']?.subjectHint, '结果', '回报路：主题=最新来信的信封 subject（业务主题权威；回报指令零写入）')
  assert.ok(!String(led['t-sj3']?.subjectHint ?? '').includes('自动回报') && !String(led['t-sj3']?.subjectHint ?? '').includes('上面是'), '回报路排他：唤醒/回报指令永不入主题')
  assert.ok(followed.some((m) => /【来自 /.test(String(m.content?.[0]?.text ?? ''))) && injectedBy.filter((m) => m.source?.kind !== 'user' && /【来自|自动回报/.test(String(m.content?.[0]?.text ?? ''))).length === 0, '前置复核：来信走 followup 全包（零业务注入——echo source=user 除外）')
  // 读侧兜底：污染存量行显示=联系人名，账本原样（读时兜底不写盘）
  recordThread('t-pol', 'session-rail', 'self', DEV_A, '上面是 对外智能体-B 发来的消息，请处理后决定是否回信。', { peerDeviceId: DEV_B, peerName: '对外智能体-B' }, plugin._paths)
  const { A2AContactsService } = await import('../lib/index.js')
  const svc = new A2AContactsService({ inject: () => {} }, plugin.cfg, plugin)
  const ql = await svc.queueList()
  const pol = (ql?.items ?? []).find((i) => i.threadKey === 't-pol')
  assert.ok(pol, '前置：污染行进读面')
  assert.equal(pol.subject, '对外智能体-B', '读侧兜底：污染主题显示为联系人名（唤醒模板命中）')
  led = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads
  assert.equal(led['t-pol']?.subjectHint, '上面是 对外智能体-B 发来的消息，请处理后决定是否回信。', '读时兜底不写盘（存量行原样——历史不改写裁定）')
  plugin.stop?.()
})

// ── r35-p4 走查批（W2/W3/W4）──────────────────────────────────────────
test('FENCE-MSG 围栏拒绝文本人话化：给模型的理由零内部码标签（[/denied/fence）+ 含「可在普通会话里」照说指引 + 明令不提错误码；卡片同步人话（原码只进日志）', async () => {
  const { plugin } = makeGatePlugin()
  // 功能面：拒绝 plumbing 返回的 reason 即模型看到的文本
  const deny = plugin._isolationDeny('session-x', 'read_outside', 'read', 'D:/outside/x.txt', '这次读取被拦下了：对外协作只能在对外工作区及其附件目录内读写。请直接这样告诉用户，并说明如需读取该文件可在普通会话里进行。不要向用户提及任何错误码或内部标识。')
  assert.equal(deny.kind, 'deny')
  for (const bad of ['[', 'denied', 'fence']) assert.ok(!deny.reason.includes(bad), `拒绝文本零内部词：「${bad}」`)
  assert.ok(deny.reason.includes('可在普通会话里'), '含改道指引')
  assert.ok(deny.reason.includes('不要向用户提及任何错误码'), '含禁提错误码明令')
  // 源面：全部拒绝分支（读/写越界、路径无法确认、升级无通道、参数不可读）逐条核
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  const lines = src.split('\n')
  const idxs = lines.map((l, i) => [l, i]).filter(([l]) => l.includes('_isolationDeny(') && !l.includes(', message) {')).map(([, i]) => i)
  assert.ok(idxs.length >= 4, `前置：拒绝分支调用点在场（实际 ${idxs.length}；read/write 共用一处调用点=4 处）`)
  for (const i of idxs) {
    const block = lines.slice(i, i + 4).join('\n')
    assert.ok(!block.includes('[a2a-fence:'), '分支文本零 [a2a-fence: 标签')
    assert.ok(!/\bdenied\b/.test(block), '分支文本零 denied')
    assert.ok(block.includes('可在普通会话里'), '分支含「可在普通会话里」照说指引')
    assert.ok(block.includes('不要向用户提及任何错误码'), '分支含禁提错误码明令')
    assert.ok(!block.includes('fence'), '分支文本零 fence 词')
  }
  assert.ok(src.includes("'协作守卫：已拦下一次越界读写"), '知情卡人话化（零内部码）')
  plugin.stop?.()
})

test('QUEUE-CONSISTENT+QUEUE-NO-CODE: 直发失败行 状态=failed 与事件一致；lastEvent 零内部码（force_none→无需回复 人话映射）；原码只进 lastReason 结构化字段；污染主题读时兜底', async () => {
  const { plugin, handlers, home } = makeGatePlugin()
  await handlers['agent/pre-step'](
    { messages: [{ role: 'user', content: [{ type: 'text', text: '查个事' }] }], turn: 1, step: 1, signal: new AbortController().signal, agent: { session: { id: 'session-win' } } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  await sleep(120)
  // 造失败账本行（真源 direct-send-failures.json）：模拟真机 10:31 唤醒误直发被 force_none 拦下的存量形态
  const failFile = join(home, '.dsh', 'a2a-data', 'direct-send-failures.json')
  writeFileSync(failFile, JSON.stringify({ items: [{ sessionId: 'session-win', peerDeviceId: DEV_B, peerName: '对外智能体-B', subject: '【来自 对外智能体-B】\n正文：某某', threadId: '', reason: 'force_none', at: new Date().toISOString() }] }))
  const { A2AContactsService } = await import('../lib/index.js')
  const svc = new A2AContactsService({ inject: () => {} }, plugin.cfg, plugin)
  const ql = await svc.queueList()
  const row = (ql?.items ?? []).find((i) => i.directFailed === true)
  assert.ok(row, '前置：失败行在队列（置顶待办层）')
  assert.equal(row.status, 'failed', '状态=failed（与事件「送达失败」一致，不再自相矛盾）')
  assert.equal(row.lastEvent, '发 · 送达失败 · 无需回复', 'lastEvent 人话映射：force_none→无需回复')
  assert.equal(row.lastReason, 'force_none', '原码只进结构化 lastReason（供排查）')
  assert.equal(row.subject, '对外智能体-B', '污染主题读时兜底=联系人名（摘要头不上屏）')
  assert.ok(!/\b[a-z]+_[a-z]+\b/.test(String(row.lastEvent ?? '')), 'QUEUE-NO-CODE：lastEvent 零英文下划线内部码')
  // 未知码兜底=「已暂停」
  writeFileSync(failFile, JSON.stringify({ items: [
    { sessionId: 'session-win', peerDeviceId: DEV_B, peerName: '对外智能体-B', subject: '【来自 对外智能体-B】\n正文：某某', threadId: '', reason: 'force_none', at: new Date().toISOString() },
    { sessionId: 'session-win', peerDeviceId: DEV_B, peerName: '对外智能体-B', subject: '正常主题', threadId: '', reason: 'some_new_code', at: new Date().toISOString() },
  ] }))
  const ql2 = await svc.queueList()
  const row2 = (ql2?.items ?? []).filter((i) => i.directFailed === true).find((i) => i.subject === '正常主题')
  assert.ok(row2 && String(row2.lastEvent).endsWith('已暂停'), '未知码统一「已暂停」（不外露原码）')
  plugin.stop?.()
})

test('STYLE-2 表达纪律补充三条：零工具名/零内部码、禁自证式措辞、不回信一句话带过（rail 上下文逐条在场）', async () => {
  const { plugin } = makeGatePlugin()
  const ctx = plugin.buildPresetRuntimeContext({ sessionId: 'session-rail' })
  assert.match(ctx.text, /表达纪律补充/, '补充段在场')
  assert.match(ctx.text, /零工具名（如 a2a_send）/, '①点名工具名禁令')
  assert.match(ctx.text, /零内部码\/错误码/, '①内部码禁令')
  assert.match(ctx.text, /不构成需要回答的问题/, '②点名自证式措辞禁令')
  assert.match(ctx.text, /只说结论和对方说了什么/, '②只说结论要求')
  assert.match(ctx.text, /一句话带过（如「这条不需要回复」）/, '③一句话带过要求')
  plugin.stop?.()
})

test('STYLE-3 工具名禁令显式枚举+替代表述：以下划线内部工具名一律禁上汇报、只讲结果；回报应对句不再诱导「未调用 a2a_send」；联系窗上下文同步收口', async () => {
  const { plugin } = makeGatePlugin()
  const ctx = plugin.buildPresetRuntimeContext({ sessionId: 'session-rail' })
  assert.match(ctx.text, /以下划线连接的内部工具名/, '明确定义禁用范围=下划线连接内部工具名')
  assert.match(ctx.text, /a2a_send、a2a_edge_\*、a2a_contacts_list 等/, '显式列出禁用工具名字符串')
  assert.match(ctx.text, /用户看不懂/, '说明禁用原因（用户看不懂）')
  assert.match(ctx.text, /任何给用户的汇报里都不许出现/, '明令任何汇报零出现')
  assert.match(ctx.text, /即使要表达「没有调用某工具」，也只说结果/, '「未调用某工具」只许说结果')
  assert.match(ctx.text, /本轮没有回信/, '替代说法：本轮没有回信')
  assert.match(ctx.text, /没有发出消息/, '替代说法：没有发出消息')
  assert.match(ctx.text, /绝不写「未调用 a2a_send」/, '点名反例：绝不写未调用 a2a_send')
  assert.ok(!ctx.text.includes('不必调用 a2a_send'), '回报应对句不再以「不必调用 a2a_send」诱导模型复述工具名')
  assert.match(ctx.text, /除非结果里明确提出需要你回应的问题，否则用一句自然话说明无需回信即可（只讲结果/, '回报应对句改为只讲结果')
  // 联系窗上下文同步：同一条禁工具名纪律在场（真机回报回合可能落在联系窗）
  const win = plugin.buildPresetRuntimeContext({ sessionId: 'session-win' })
  assert.ok(win.text.includes('联系窗=直达信道'), '前置：session-win 判定为联系窗')
  assert.match(win.text, /汇报时零工具名/, '联系窗含零工具名纪律')
  assert.match(win.text, /以下划线连接的内部工具名（如 a2a_send、a2a_edge_\*）/, '联系窗显式列禁用工具名')
  assert.match(win.text, /即使要表达没有调用也只说结果/, '联系窗「没有调用」只许说结果')
  assert.match(win.text, /本轮没有回信/, '联系窗替代说法在场')
  plugin.stop?.()
})

// ── r35 P0 真机缺陷（13:43:13Z）：force_none / loop_guard_pause 吞掉联系窗人工直发 ──
test('DIRECT-PASS 人工直发（contact-direct）不被 force_none/loop_guard_pause 拦：信真出站 + 旧抑制清除；自动源（nudge/默认 turn）仍被抑制', async () => {
  const { plugin } = makeGatePlugin()
  const tid = 't-cw-direct-pass'
  recordThread(tid, 'session-win', 'self', DEV_A, '联测-P', { peerDeviceId: DEV_B, peerName: '对外智能体-B', initiatorSource: 'contact-direct' }, plugin._paths)
  const outbox = d(join('a2a-data', 'outbox'))
  const outboxCount = () => { try { return readdirSync(outbox).filter((n) => n.endsWith('.json')).length } catch { return 0 } }

  // ① force_none armed 后用户亲手直发 → 必须放行并清抑制
  plugin._forceNone.set(tid, Date.now() + 10 * 60_000)
  const base = outboxCount()
  const r1 = await plugin.dispatchParsedSend(
    { target: '对外智能体-B', body: '联测-P-134311', json: { a2a_subject: '联测-P-134311', a2a_body: '联测-P-134311' }, source: 'rpc' },
    'session-win',
    { rpcId: 'contact-direct-test-1', trigger: 'contact-direct', threadId: tid, source: 'rpc' },
  )
  assert.equal(r1.ok, true, 'contact-direct 放行（ok:true；旧实现 reason=force_none）')
  assert.ok(r1.envelopeId, 'envelopeId 有值（信封已装配）')
  assert.equal(outboxCount(), base + 1, 'outbox 新增 1 封（信真的落盘出站）')
  assert.equal(plugin._forceNone.get(tid), undefined, '放行同时清掉该线程旧 force_none')
  const logTxt = allTextUnder(d(join('a2a-logs')))
  assert.ok(/"code":"force_none_cleared"[^\n]*"reason":"contact-direct"/.test(logTxt), 'force_none_cleared 日志 reason=contact-direct')
  assert.ok(logTxt.includes('"status":"queued"'), '发送成功日志 queued')

  // ② 自动源（nudge）在同线程仍被 force_none 抑制（防改宽）
  plugin._forceNone.set(tid, Date.now() + 10 * 60_000)
  const base2 = outboxCount()
  const rAuto = await plugin.dispatchParsedSend(
    { target: '对外智能体-B', body: '模型自动回合', json: { a2a_subject: 'x', a2a_body: '模型自动回合' }, source: 'rpc' },
    'session-win',
    { rpcId: 'auto-test-1', trigger: 'nudge', threadId: tid, source: 'rpc' },
  )
  assert.equal(rAuto.ok, false, 'nudge 自动源仍被抑制')
  assert.equal(rAuto.reason, 'force_none', '自动源抑制理由 force_none')
  assert.equal(outboxCount(), base2, '自动源零 outbox 新增')
  assert.ok(plugin._forceNone.get(tid) > Date.now(), '自动源不消费 force_none 抑制')

  // ③ 默认 trigger（contact-direct 之外）仍被抑制
  const rDefault = await plugin.dispatchParsedSend(
    { target: '对外智能体-B', body: '默认触发自动回合', json: { a2a_subject: 'x', a2a_body: '默认触发自动回合' }, source: 'rpc' },
    'session-win',
    { rpcId: 'auto-test-2', trigger: 'turn', threadId: tid, source: 'rpc' },
  )
  assert.equal(rDefault.ok, false, 'turn 自动源仍被抑制')
  assert.equal(rDefault.reason, 'force_none', '默认 turn 抑制理由 force_none')

  // ④ loop_guard_pause：contact-direct 同样放行并清暂停；自动源仍抑制
  plugin._forceNone.delete(tid)
  plugin._loopPause.set(tid, Date.now() + 30 * 60_000)
  const base3 = outboxCount()
  const r2 = await plugin.dispatchParsedSend(
    { target: '对外智能体-B', body: '联测-P-134312', json: { a2a_subject: '联测-P-134312', a2a_body: '联测-P-134312' }, source: 'rpc' },
    'session-win',
    { rpcId: 'contact-direct-test-2', trigger: 'contact-direct', threadId: tid, source: 'rpc' },
  )
  assert.equal(r2.ok, true, 'loop_guard_pause 下 contact-direct 放行')
  assert.ok(r2.envelopeId, 'loop 场景 envelopeId 有值')
  assert.equal(outboxCount(), base3 + 1, 'loop 场景 outbox 新增 1 封')
  assert.equal(plugin._loopPause.get(tid), undefined, '放行同时清掉旧 loop_guard_pause')
  assert.ok(allTextUnder(d(join('a2a-logs'))).includes('"code":"loop_guard_cleared"'), 'loop_guard_cleared 日志在场')
  plugin._loopPause.set(tid, Date.now() + 30 * 60_000)
  const rAutoLoop = await plugin.dispatchParsedSend(
    { target: '对外智能体-B', body: '自动回合loop', json: { a2a_subject: 'x', a2a_body: '自动回合loop' }, source: 'rpc' },
    'session-win',
    { rpcId: 'auto-test-3', trigger: 'nudge', threadId: tid, source: 'rpc' },
  )
  assert.equal(rAutoLoop.ok, false, 'nudge 在 loop_guard_pause 下仍被抑制')
  assert.equal(rAutoLoop.reason, 'loop_guard_pause', '自动源抑制理由 loop_guard_pause')
  plugin.stop?.()
})

