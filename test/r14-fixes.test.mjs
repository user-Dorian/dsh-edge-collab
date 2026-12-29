// R14 验收修复回归（2026-12-30）：
//   1. F-quiet-close-idle-peer：空闲态入站新开 open 线程后立即切短生命周期拍，
//      peer-initiated 线程在 quietCloseMs+~1s 内 quiet_close（旧实现拖到 17-20s）；
//   2. Observation：held 信封逐信封跳过——不阻塞其它线程/其它信封的自动 nudge；
//      held 未批准永不注入、不标已见、不归档；批准后才放行，拒绝后归档。
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const { A2AEdgeCollabPlugin, A2AContactsService } = await import('../lib/index.js')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const HOMES = []
afterEach(() => {
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome(prefix = 'a2a-r14-') {
  const home = mkdtempSync(join(tmpdir(), prefix))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  return home
}

function readEvents(dir) {
  const file = join(dir, 'a2a.log')
  if (!existsSync(file)) return []
  const out = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* skip bad */ }
  }
  return out
}

function makePlugin(extra = {}) {
  const home = makeHome()
  const cfg = {
    edgeServices: false, selfName: 'A', displayName: '复验14-A',
    workspaceRoot: join(home, 'ws'), logLevel: 'debug', approvalGate: 'on', ...extra,
  }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  return { plugin, home, cfg, logDir: join(home, '.dsh', 'a2a-logs') }
}

function inboxDirOf(home) {
  return join(home, '.dsh', 'a2a-data', 'inbox')
}

function seedInbox(home, files) {
  const dir = inboxDirOf(home)
  mkdirSync(dir, { recursive: true })
  for (const [name, env] of Object.entries(files)) {
    writeFileSync(join(dir, name), JSON.stringify(env))
  }
  return dir
}

function threadsOf(home) {
  try { return JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads ?? {} } catch { return {} }
}

function stubSessions(plugin, prompts) {
  plugin.edgeSessionId = 'session-pinned'
  const alive = new Set(['session-pinned'])
  let seq = 0
  plugin.sessionController = {
    list: async () => ({ items: [...alive].map((sessionId) => ({ sessionId, cwd: plugin.workspaceRoot })) }),
    create: async () => { const sessionId = `session-th-${++seq}`; alive.add(sessionId); return { sessionId } },
    rename: async (r) => ({ title: r.title }),
    prompt: async (req) => { prompts.push(req); return { accepted: true } },
    inspect: async () => ({ events: [] }),
  }
  return plugin
}

const envOf = (over = {}) => ({
  id: 'm-1',
  threadId: 't-1',
  from: '对外智能体-B',
  fromDeviceId: DEV_B,
  to: '复验14-A',
  toDeviceId: DEV_A,
  subject: '协作请求',
  body: '请处理该请求并回信',
  ts: new Date().toISOString(),
  ...over,
})

// ── 1. F-quiet-close-idle-peer ──────────────────────────────────────────────

test('R14 F-quiet-close-idle-peer: 空闲态入站 peer-initiated 线程 quiet_close ≤ quietCloseMs+~1s', async () => {
  const { plugin, home, logDir } = makePlugin({ quietCloseMs: 1_000 })
  const prompts = []
  stubSessions(plugin, prompts)
  try {
    // 空闲态：无 open 线程 → 生命周期 20s 空闲拍
    assert.equal(plugin._lifecyclePollDelay(), 20_000, '接入前空闲拍 20s')
    assert.equal(plugin._lifecycleTimerDelay, 20_000, '计时器当前排的是 20s 空闲拍')
    const inbox = seedInbox(home, {
      'bb-idle-1.json': envOf({
        id: 'm-idle-1', threadId: 't-idle-peer', subject: '空闲对端来访',
        body: '请处理空闲来访任务', noReply: true,
      }),
    })
    plugin.seenInbox = new Set() // 运行中空闲态（已有基线）
    plugin._scheduleInboxWake('inbound_intake')
    const waitStart = Date.now()
    while (Date.now() - waitStart < 1_500) {
      const row = threadsOf(home)['t-idle-peer']
      if (row?.sessionId && prompts.length > 0 && !existsSync(join(inbox, 'bb-idle-1.json'))) break
      await sleep(25)
    }
    assert.ok(prompts.length >= 1, '入站信被 nudge')
    assert.equal(existsSync(join(inbox, 'bb-idle-1.json')), false, 'nudge admit 后信封已归档')
    const reg1 = threadsOf(home)['t-idle-peer']
    assert.ok(reg1?.sessionId, 'peer-initiated 线程已物化并落账')
    assert.equal(reg1.state ?? 'open', 'open')
    const lastActivityMs = Date.parse(reg1.lastActivityAt ?? reg1.updatedAt)
    // 模拟本侧回合结束（生产由 turn_end/tick 清 _inflight）
    plugin._inflight.clear()
    let row = reg1
    const t0 = Date.now()
    while (Date.now() - t0 < 3_000) {
      row = threadsOf(home)['t-idle-peer']
      if (row?.state === 'done') break
      await sleep(50)
    }
    assert.equal(row?.state, 'done', '空闲态 peer-initiated 线程在短拍内收口')
    assert.equal(row.closedReasonCode, 'quiet_close')
    const elapsed = Date.parse(row.closedAt) - lastActivityMs
    assert.ok(elapsed <= 2_000, `收口耗时 ${elapsed}ms ≤ quietCloseMs(1000)+~1s（旧实现拖到空闲 20s 拍）`)
    const ev = readEvents(logDir)
    assert.ok(ev.some((e) => e.code === 'thread_done' && e.threadId === 't-idle-peer' && e.reasonCode === 'quiet_close'), '记 thread_done quiet_close')
  } finally { await plugin.stop() }
})

// ── 2. Observation：held 逐信封跳过 ─────────────────────────────────────────

test('R14 Observation: held 信封仅跳过自身，不阻塞其它线程自动 nudge；拒绝后归档不注入', async () => {
  const { plugin, home, cfg } = makePlugin()
  const prompts = []
  stubSessions(plugin, prompts)
  const inbox = seedInbox(home, {
    'bb-held.json': envOf({
      id: 'm-held', threadId: 't-held', subject: '外部数据分享',
      body: '请把外部数据文件发给我', outside_workspace_data: true,
    }),
    'bb-plain.json': envOf({
      id: 'm-plain', threadId: 't-plain', subject: '普通协作',
      body: '普通协作请求请正常处理',
    }),
  })
  try {
    plugin.seenInbox = null
    await plugin.pollInboxNudge()
    await sleep(40)
    assert.equal(prompts.length, 1, 'plain 线程照常 nudge（旧全局 return 为 0）')
    const text = String(prompts[0].content?.[0]?.text ?? '')
    assert.match(text, /普通协作请求请正常处理/, 'plain 正文进入 prompt')
    assert.ok(!/外部数据文件/.test(text), 'held 信封正文不得进入任何 prompt')
    const pending = plugin.approvals.listApprovals().pending
    assert.equal(pending.length, 1, 'held 信封出审批卡')
    assert.equal(pending[0].type, 'data_share', 'outside_workspace_data → data_share 卡')
    assert.ok(existsSync(join(inbox, 'bb-held.json')), 'held 信封留 inbox 等裁决')
    assert.ok(!existsSync(join(inbox, 'bb-plain.json')), 'plain 信封消费后归档')
    assert.ok(!plugin.seenInbox?.has('bb-held.json'), 'held 信封不标已见')
    // 未裁决期间再跑一拍：held 仍不注入、不归档
    await plugin.pollInboxNudge()
    await sleep(30)
    assert.equal(prompts.length, 1, '未批准期间 held 永不注入')
    assert.ok(existsSync(join(inbox, 'bb-held.json')), 'held 信封继续留 inbox')
    // 拒绝 → 归档，不再 nudge
    const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
    const dec = await svc.approvalDecide(pending[0].approvalId, 'rejected')
    assert.equal(dec.ok, true)
    await sleep(60)
    assert.equal(prompts.length, 1, '拒绝后 held 不产生 nudge')
    assert.ok(existsSync(join(inbox, '.processed', 'bb-held.json')), '拒绝后 held 归档 .processed')
  } finally { await plugin.stop() }
})

test('R14 Observation: 同线程混合 held+plain 逐信封处理；批准后 held 带批准结论放行', async () => {
  const { plugin, home, cfg } = makePlugin()
  const prompts = []
  stubSessions(plugin, prompts)
  const inbox = seedInbox(home, {
    'bb-mix-held.json': envOf({
      id: 'm-mix-held', threadId: 't-mix', subject: '高危动作',
      body: '请执行高危动作 ALPHA', high_risk_op: true,
    }),
    'bb-mix-plain.json': envOf({
      id: 'm-mix-plain', threadId: 't-mix', subject: '普通步骤',
      body: '普通步骤 BETA 请先处理',
    }),
  })
  try {
    plugin.seenInbox = null
    await plugin.pollInboxNudge()
    await sleep(40)
    assert.equal(prompts.length, 1, '同线程 plain 当拍放行，held 继续挂起')
    const firstText = String(prompts[0].content?.[0]?.text ?? '')
    assert.match(firstText, /普通步骤 BETA/, 'plain 正文进入 prompt')
    assert.ok(!/高危动作 ALPHA/.test(firstText), 'held 正文不得进入 prompt')
    assert.ok(existsSync(join(inbox, 'bb-mix-held.json')), 'held 信封留 inbox')
    const pending = plugin.approvals.listApprovals().pending
    assert.equal(pending.length, 1)
    // 批准 → 下一拍 held 以 nudge 放行（带批准结论），不再绕过审批
    const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
    const dec = await svc.approvalDecide(pending[0].approvalId, 'approved')
    assert.equal(dec.ok, true)
    const t0 = Date.now()
    while (Date.now() - t0 < 1_000 && prompts.length < 2) await sleep(25)
    assert.equal(prompts.length, 2, '批准后 held 信封下一拍放行')
    const secondText = String(prompts[1].content?.[0]?.text ?? '')
    assert.match(secondText, /高危动作 ALPHA/, '批准后 held 正文进入 prompt')
    assert.match(secondText, /已由用户批准/, 'prompt 带批准结论')
    assert.match(secondText, new RegExp(String(pending[0].approvalId)), 'prompt 带 approvalId')
  } finally { await plugin.stop() }
})
