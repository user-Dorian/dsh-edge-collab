// 审批引擎回归（P1 of specs/002-2-edge-collab-impl，选型 5 + §2.6 网关预留；
// Rev.2.5l 本地化：收件箱=本地文件，身份字段=fromDeviceId/selfDeviceId）：
//   E1  分类矩阵（Rev.M1 旁路闭合）：peer 发起（noReply 完成通知也不例外）=
//       请求（hold+出卡）；noReply 免卡仅对本侧发起线程的回流成立（既有 A↔B
//       自动回信回路不受审批阻断）；
//   E2  状态机：pending→approved/rejected 合法、approved→rejected 非法、
//       已决信封再评估 drop（不再自动处理）；条目带 schemaVer（§2.6 #5）；
//   E3  TTL 到期 sweepExpired → expired，再评估 drop；
//   E4  poller 前置闸：pending 卡存在 → 本拍不 nudge（prompt 零调用）；批准后
//       下一拍恢复 nudge；拒绝后信封经 RPC 归档进 .processed；
//   E5  RPC 面：approvalList 出 pending/closed 与 badge；approvalDecide 校验
//       decision 枚举（非法值 ok:false 不落账）。
//   E6/F1（复审）冷启动混流：hold 拍不标记任何信已见——reject+归档后混流中的
//       flow 信下一拍仍被评估并 nudge（旧实现把非 held 信标已见=吞信）；
//   E7/F2（复审）>20 封积压：全量评估无 hold 不放行（旧实现前 20 评完即 nudge=
//       第 21 封起绕过审批），批准后统一放行。
// 每用例独立临时 HOME；引擎单例按调用时 USERPROFILE 读盘 → 用例间天然隔离。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, A2AContactsService, recordThread } = await import('../lib/index.js')
const { createApprovalEngine, APPROVAL_SCHEMA_VER, DEFAULT_APPROVAL_TTL_MS } = await import('../lib/approval-engine.mjs')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'

let ORIG_USERPROFILE = null
let HOMES = []

beforeEach(() => {
  ORIG_USERPROFILE = process.env.USERPROFILE
})
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'a2a-appr-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  return home
}

function ledgerPath() {
  return join(process.env.USERPROFILE, '.dsh', 'a2a-approvals.json')
}

function readLedger() {
  try { return JSON.parse(readFileSync(ledgerPath(), 'utf8')) } catch { return null }
}

function inboxDir() {
  return join(process.env.USERPROFILE, '.dsh', 'a2a-data', 'inbox')
}

function processedDir() {
  return join(inboxDir(), '.processed')
}

function jsonNames(dir) {
  try { return readdirSync(dir).filter((n) => n.endsWith('.json')) } catch { return [] }
}

/** 本地收件箱：把信封写成文件（Rev.2.5l 数据面）。 */
function seedInbox(files) {
  mkdirSync(inboxDir(), { recursive: true })
  for (const [name, env] of Object.entries(files)) {
    writeFileSync(join(inboxDir(), name), JSON.stringify(env))
  }
}

const envOf = (over = {}) => ({
  id: 'e1',
  threadId: 't-1',
  from: 'B',
  fromDeviceId: DEV_B,
  to: 'A',
  toDeviceId: DEV_A,
  subject: '帮我跑个基准',
  body: '请对样例仓库做一轮性能基准并回传结果。',
  ts: new Date().toISOString(),
  ...over,
})

// ── E1 分类矩阵 ──────────────────────────────────────────────────────────────

test('E1: peer 发起非 noReply = 请求 → hold + 落卡（schemaVer 在条目上）', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const v = eng.evaluateInboundEnvelope(envOf(), { threadInitiator: null })
  assert.equal(v.action, 'hold')
  assert.ok(v.approvalId?.startsWith('apr-'))
  const led = readLedger()
  assert.equal(led?.schemaVer, APPROVAL_SCHEMA_VER, '账本顶层带 schemaVer')
  const rec = led?.approvals?.[v.approvalId]
  assert.equal(rec?.schemaVer, APPROVAL_SCHEMA_VER, '条目带 schemaVer（§2.6 #5）')
  assert.equal(rec?.status, 'pending')
  assert.equal(rec?.fromDeviceId, DEV_B)
  // 幂等：同一信封再评估仍 hold 同一卡，不出第二张
  const v2 = eng.evaluateInboundEnvelope(envOf(), { threadInitiator: 'peer' })
  assert.equal(v2.action, 'hold')
  assert.equal(v2.approvalId, v.approvalId)
})

test('E1/M1 旁路: peer 发起 + noReply 完成通知 = 一律请求 → hold + 落卡（旁路闭合）', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const v = eng.evaluateInboundEnvelope(envOf({ noReply: true }), { threadInitiator: null })
  assert.equal(v.action, 'hold', 'peer 发起的信封 noReply 免卡不得成立（M1 前 = flow 直通 = 旁路）')
  assert.ok(v.approvalId?.startsWith('apr-'))
  assert.equal(eng.pendingCount(), 1)
})

test('E1/M1: 本侧发起线程的回流 = 放行——noReply true/false/缺省均不阻断', () => {
  makeHome()
  const eng = createApprovalEngine({})
  for (const noReply of [true, false, undefined]) {
    const v = eng.evaluateInboundEnvelope(envOf({ ...(noReply === undefined ? {} : { noReply }) }), { threadInitiator: 'self' })
    assert.equal(v.action, 'nudge', `self 回流 noReply=${String(noReply)} 应放行`)
    assert.equal(v.approvalId, null)
  }
  assert.equal(eng.pendingCount(), 0)
})

test('E8: 共享台账视角对账——行 initiator=self 但绝对发起者≠本侧 → request 出卡（B 线补验行为 2）', () => {
  makeHome()
  const eng = createApprovalEngine({})
  // 同机 A/B 共读一账本：A 发起线程写 initiator='self' + initiatorDeviceId=A；
  // B 读到该行时必须换算成自己视角的 peer-initiated → 审批拦截。
  const v = eng.evaluateInboundEnvelope(envOf(), {
    threadInitiator: 'self',
    rowInitiatorDeviceId: DEV_B + '-x',
    selfDeviceId: DEV_B,
  })
  assert.equal(v.action, 'hold')
  assert.ok(v.approvalId?.startsWith('apr-'))
  assert.equal(eng.pendingCount(), 1)
})

test('E8: 共享台账视角对账——绝对发起者=本侧 → 维持 flow（单实例与回流行为不变）', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const v = eng.evaluateInboundEnvelope(envOf(), {
    threadInitiator: 'self',
    rowInitiatorDeviceId: DEV_B,
    selfDeviceId: DEV_B,
  })
  assert.equal(v.action, 'nudge')
  assert.equal(eng.pendingCount(), 0)
  // 无 pin 的旧行（旧语义）不受影响
  const v2 = eng.evaluateInboundEnvelope(envOf({ id: 'legacy-row' }), { threadInitiator: 'self' })
  assert.equal(v2.action, 'nudge')
})

// ── E2 状态机 ────────────────────────────────────────────────────────────────

test('E2: pending→approved 合法且再评估放行；approved→rejected 非法被拒', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const { approvalId } = eng.evaluateInboundEnvelope(envOf(), { threadInitiator: null })
  const ok = eng.decide(approvalId, 'approved', { via: 'test' })
  assert.equal(ok.ok, true)
  assert.equal(ok.record.status, 'approved')
  assert.equal(ok.record.decidedVia, 'test')
  const v = eng.evaluateInboundEnvelope(envOf(), { threadInitiator: 'peer' })
  assert.equal(v.action, 'nudge', '已批准 → 自动车道恢复')
  const bad = eng.decide(approvalId, 'rejected', { via: 'test' })
  assert.equal(bad.ok, false, 'approved→rejected 不是合法迁移')
  assert.match(bad.reason, /cannot move/)
})

test('E2: pending→rejected 合法且再评估 drop（拒绝过的请求不再进自动车道）', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const { approvalId } = eng.evaluateInboundEnvelope(envOf(), { threadInitiator: null })
  const ok = eng.decide(approvalId, 'rejected', { via: 'test' })
  assert.equal(ok.ok, true)
  const v = eng.evaluateInboundEnvelope(envOf(), { threadInitiator: 'peer' })
  assert.equal(v.action, 'drop')
})

test('E2: decide 未知 id / 未知 decision → ok:false，账本不落任何变更', () => {
  makeHome()
  const eng = createApprovalEngine({})
  assert.equal(eng.decide('apr-nope', 'approved').ok, false)
  const before = readLedger()
  assert.equal(eng.decide('apr-x', 'quantum-leap').ok, false)
  const after = readLedger()
  assert.deepEqual(after, before)
})

// ── E3 TTL ───────────────────────────────────────────────────────────────────

test('E3: TTL 到期 sweepExpired → expired；再评估 drop；缺省 TTL 常量存在', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const { approvalId } = eng.evaluateInboundEnvelope(envOf(), { threadInitiator: null, ttlMs: 1 })
  assert.ok(DEFAULT_APPROVAL_TTL_MS > 0)
  const n = eng.sweepExpired(Date.now() + 10)
  assert.equal(n, 1)
  const led = readLedger()
  assert.equal(led.approvals[approvalId].status, 'expired')
  assert.equal(led.approvals[approvalId].reason, 'ttl')
  const v = eng.evaluateInboundEnvelope(envOf(), { threadInitiator: 'peer' })
  assert.equal(v.action, 'drop')
})

// ── E4 poller 前置闸（本地收件箱文件面）──────────────────────────────────────

async function makePlugin(cfgExtra = {}) {
  const home = makeHome()
  const cfg = { edgeServices: false, selfName: 'A', peer: { name: 'B' }, ...cfgExtra }
  const injected = {}
  const plugin = new A2AEdgeCollabPlugin({ inject: (keys, fn) => { injected[keys[0]] = fn } }, cfg)
  return { plugin, home, injected, cfg }
}

/** Atlas 专属会话存根：list 恒见 session-x（Rev.2.5n 钉存复用路径）。 */
function stubSessions(plugin, prompts) {
  plugin.atlasSessionId = 'session-x'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-x' }] }),
    create: async () => ({ sessionId: 'session-NEW' }),
    rename: async (r) => ({ title: r.title }),
    prompt: async (req) => { prompts.push(req); return { accepted: true } },
  }
  return plugin
}

test('E4: pending 卡存在 → 本拍不 nudge；批准后下一拍恢复 nudge（徽标联动数据源）', async () => {
  const { plugin } = await makePlugin()
  seedInbox({ 'B-e1.json': envOf() })
  const prompts = []
  stubSessions(plugin, prompts)
  plugin.seenInbox = null // 冷启动基线：来信在盘上
  await plugin.pollInboxNudge()
  assert.equal(prompts.length, 0, '有 pending 审批卡时本拍不得 nudge')
  const eng = createApprovalEngine({})
  const snap = eng.listApprovals()
  assert.equal(snap.pending.length, 1, '信封入卡')
  assert.equal(eng.pendingCount(), 1)
  // held 之外无他信 → seenInbox 保持未吞（held 信件保持未读态）
  assert.ok(plugin.seenInbox === null || ![...plugin.seenInbox].some((n) => n.includes('e1')), 'held 信件不得被标记已见')
  // 批准 → 下一拍恢复
  const ok = eng.decide(snap.pending[0].approvalId, 'approved', { via: 'test' })
  assert.equal(ok.ok, true)
  await plugin.pollInboxNudge()
  assert.equal(prompts.length, 1, '批准后下一拍恢复 auto-reply nudge')
  assert.equal(prompts[0].sessionId, 'session-x', 'nudge 落在 Atlas 专属会话（Rev.2.5n）')
  assert.match(String(prompts[0].content?.[0]?.text ?? ''), /帮我跑个基准/, '信封正文随 nudge 内联直达（本包无读信工具）')
})

test('E4: 拒绝 → 信封归档进 .processed（自动车道永不再见它）', async () => {
  const { plugin, cfg } = await makePlugin()
  seedInbox({ 'B-e1.json': envOf() })
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  const eng = createApprovalEngine({})
  const { approvalId } = eng.evaluateInboundEnvelope(envOf(), { threadInitiator: null })
  const r = await svc.approvalDecide(approvalId, 'rejected')
  assert.equal(r.ok, true)
  assert.equal(r.record.status, 'rejected')
  assert.equal(jsonNames(inboxDir()).length, 0, '拒绝须触发一次本地归档（信封离开 inbox 根）')
  assert.equal(jsonNames(processedDir()).length, 1, '信封落 .processed')
  // 归档后信封离开 inbox → 下一拍 fresh 为空，不 nudge
  const prompts = []
  stubSessions(plugin, prompts)
  plugin.sessionController.prompt = async () => { throw new Error('must not prompt') }
  plugin.seenInbox = new Set()
  await plugin.pollInboxNudge()
  assert.equal(prompts.length, 0)
})

// ── E5 RPC 面 ────────────────────────────────────────────────────────────────

test('E5: approvalList 出 badge/pending/closed；approvalDecide 校验 decision 枚举', async () => {
  const { plugin, cfg } = await makePlugin()
  try {
    const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
    const bad = await svc.approvalDecide('apr-x', 'maybe')
    assert.equal(bad.ok, false, '非法 decision 直接拒绝')
    const eng = createApprovalEngine({})
    const { approvalId } = eng.evaluateInboundEnvelope(envOf(), { threadInitiator: null })
    const list = await svc.approvalList()
    assert.equal(list.badge, 1)
    assert.equal(list.pending.length, 1)
    assert.equal(list.pending[0].approvalId, approvalId)
    assert.equal(list.pending[0].type, 'capability_call')
    assert.equal(list.closed.length, 0)
    await svc.approvalDecide(approvalId, 'approved')
    const list2 = await svc.approvalList()
    assert.equal(list2.badge, 0, '徽标联动：决策后 pending 数清零')
    assert.equal(list2.closed.length, 1)
    assert.equal(list2.closed[0].status, 'approved')
  } finally { await plugin.stop() }
})

// ── E6/F1 + E7/F2（实现复审必修边界）─────────────────────────────────────────

test('E6/F1: 冷启动混流——hold 拍不吞非 held 信，reject+归档后下一拍仍被评估', async () => {
  const { plugin, cfg } = await makePlugin()
  // M1 后 flow 仅对本侧发起线程成立：先给 y1 钉一条 self 发起的线程账本行
  recordThread('t-y1', 'session-x', 'self')
  const envX = envOf({ id: 'x1', threadId: 't-x1', subject: '协作请求X', body: '请帮我完成X' })
  const envY = envOf({ id: 'y1', threadId: 't-y1', noReply: true, subject: '完成通知Y', body: '任务已完成' })
  seedInbox({ 'B-x1.json': envX, 'B-y1.json': envY })
  const prompts = []
  stubSessions(plugin, prompts)
  plugin.seenInbox = null // 冷启动基线：两封混流信都在盘上
  await plugin.pollInboxNudge()
  assert.equal(prompts.length, 0, 'hold 拍不 nudge')
  const eng = createApprovalEngine({})
  const pending = eng.listApprovals().pending
  assert.equal(pending.length, 1, '只有请求 X 入卡（Y 是 self 发起线程的 noReply 回流，放行类）')
  // F1 核心断言：hold 拍不得把非 held 信标已见（旧实现此处 seenInbox 含 y1 → fail）
  assert.ok(!plugin.seenInbox?.has('B-y1.json'), 'hold 拍不得吞非 held 信')
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  const r = await svc.approvalDecide(pending[0].approvalId, 'rejected')
  assert.equal(r.ok, true)
  // 拒绝+归档后下一拍：y1（flow）仍可被评估并触发 nudge（旧实现 y1 已被标见 → 永不被评估）
  await plugin.pollInboxNudge()
  assert.equal(prompts.length, 1, 'reject+归档后，混流中的 flow 信下一拍仍被 nudge')
})

test('E7/F2: >20 封积压全量评估——无批准不放行，批准后统一 nudge', async () => {
  const { plugin } = await makePlugin()
  const files = {}
  for (let i = 1; i <= 25; i++) {
    files[`B-r${i}.json`] = envOf({ id: `r${i}`, threadId: `t-r${i}`, subject: `积压请求 ${i}`, body: '批量积压验证' })
  }
  seedInbox(files)
  const prompts = []
  stubSessions(plugin, prompts)
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  const eng = createApprovalEngine({})
  assert.equal(prompts.length, 0, '>20 封积压未经批准不得 nudge（旧实现前 20 评完即放行 → 第 21 封起绕过审批 → fail）')
  assert.equal(eng.listApprovals().pending.length, 25, '25 封全部评估入卡（评估不设本拍上限）')
  for (const card of eng.listApprovals().pending) eng.decide(card.approvalId, 'approved', { via: 'test' })
  await plugin.pollInboxNudge()
  assert.equal(prompts.length, 1, '全部批准后统一放行 nudge')
})
