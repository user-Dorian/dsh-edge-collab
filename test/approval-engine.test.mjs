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
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, A2AContactsService, recordThread, EDGE_PRESET_ID } = await import('../lib/index.js')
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

test('R2.11: 默认全直通——peer 发起纯对话/任务信零卡 nudge；显式例外旗命中才出卡', () => {
  makeHome()
  const eng = createApprovalEngine({})
  // 默认直通：peer 来信（对话/任务/结果，无论 noReply 与否、线程见过与否）零卡
  const plain = eng.evaluateInboundEnvelope(envOf(), { threadInitiator: null })
  assert.equal(plain.action, 'nudge', 'Rev.2.11：默认全直通（围栏内没有需要人裁决的动作）')
  assert.equal(plain.approvalId, null)
  assert.equal(eng.pendingCount(), 0)
  const noReply = eng.evaluateInboundEnvelope(envOf({ id: 'e2', noReply: true }), { threadInitiator: null })
  assert.equal(noReply.action, 'nudge')
  // 例外①：信封显式标记才出卡（默认清单三项）
  const risky = eng.evaluateInboundEnvelope(envOf({ id: 'e3', high_risk_op: true }), { threadInitiator: null })
  assert.equal(risky.action, 'hold')
  assert.ok(risky.approvalId?.startsWith('apr-'))
  const led = readLedger()
  assert.equal(led?.schemaVer, APPROVAL_SCHEMA_VER, '账本顶层带 schemaVer')
  const rec = led?.approvals?.[risky.approvalId]
  assert.equal(rec?.schemaVer, APPROVAL_SCHEMA_VER, '条目带 schemaVer（§2.6 #5）')
  assert.equal(rec?.status, 'pending')
  assert.equal(rec?.type, 'high_risk_op', '例外旗 high_risk_op → 卡 type=high_risk_op')
  assert.equal(rec?.fromDeviceId, DEV_B)
  // 幂等：同一信封再评估仍 hold 同一卡，不出第二张
  const v2 = eng.evaluateInboundEnvelope(envOf({ id: 'e3', high_risk_op: true }), { threadInitiator: 'peer' })
  assert.equal(v2.action, 'hold')
  assert.equal(v2.approvalId, risky.approvalId)
})

test('R2.11: 例外旗映射——outside_workspace_data→data_share、destructive→high_risk_op；清单可配', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const v1 = eng.evaluateInboundEnvelope(envOf({ id: 'f1', outside_workspace_data: true }), { threadInitiator: null })
  assert.equal(v1.action, 'hold')
  assert.equal(readLedger()?.approvals?.[v1.approvalId]?.type, 'data_share')
  const v2 = eng.evaluateInboundEnvelope(envOf({ id: 'f2', threadId: 't-2', destructive: 'true' }), { threadInitiator: null })
  assert.equal(v2.action, 'hold', '字符串真值也命中')
  assert.equal(readLedger()?.approvals?.[v2.approvalId]?.type, 'high_risk_op')
  // 清单可配：换成自定义旗名后，默认旗不再出卡
  const eng2 = createApprovalEngine({})
  const v3 = eng2.evaluateInboundEnvelope(envOf({ id: 'f3', high_risk_op: true }), { threadInitiator: null, exceptionFlags: ['custom_flag'] })
  assert.equal(v3.action, 'nudge', '整行覆盖清单后默认旗不再命中')
  const v4 = eng2.evaluateInboundEnvelope(envOf({ id: 'f4', custom_flag: true }), { threadInitiator: null, exceptionFlags: ['custom_flag'] })
  assert.equal(v4.action, 'hold', '自定义旗命中出卡')
})

test('R2.11: raiseFenceCard——围栏拒绝转知情卡（可视化非许可闸），同 thread pending 去重', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const r1 = eng.raiseFenceCard({ threadId: 't-1', sessionId: 'session-t1', sample: 'cannot write "C:/Users/x/secret.txt": denied' })
  assert.equal(r1.ok, true)
  assert.equal(r1.deduped, false)
  const rec = readLedger()?.approvals?.[r1.approvalId]
  assert.equal(rec?.type, 'high_risk_op')
  assert.equal(rec?.status, 'pending')
  assert.match(rec?.summary ?? '', /FS_SANDBOX_DENIED/)
  // 同 thread pending 去重
  const r2 = eng.raiseFenceCard({ threadId: 't-1', sessionId: 'session-t1', sample: 'again' })
  assert.equal(r2.deduped, true)
  assert.equal(r2.approvalId, r1.approvalId)
  assert.equal(eng.pendingCount(), 1, '去重不出第二张')
  // decide 走既有状态机
  const ok = eng.decide(r1.approvalId, 'approved', { via: 'test' })
  assert.equal(ok.ok, true)
  const r3 = eng.raiseFenceCard({ threadId: 't-1', sessionId: 'session-t1', sample: 'post-decide' })
  assert.equal(r3.deduped, false, '已决后新拒绝可再出卡')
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

test('R2.11: E8 对账语义退役——绝对发起者≠本侧的 plain 信随默认直通放行（例外旗仍硬拦）', () => {
  makeHome()
  const eng = createApprovalEngine({})
  // Rev.2.11：M1/E8 防伪对账拦截退役（对端伪造线程归属在围栏内已无可窃取面）。
  // 历史语义：同机 A/B 共读一账本时行上 'self' 是 first writer 相对词——现按
  // 默认直通放行，不再对账出卡。
  const v = eng.evaluateInboundEnvelope(envOf(), {
    threadInitiator: 'self',
    rowInitiatorDeviceId: DEV_B + '-x',
    selfDeviceId: DEV_B,
  })
  assert.equal(v.action, 'nudge')
  assert.equal(eng.pendingCount(), 0)
  // 例外旗不因线程归属而豁免：伪造 self 线程 + 显式 high_risk_op 仍出卡
  const v2 = eng.evaluateInboundEnvelope(envOf({ id: 'spoof', high_risk_op: true }), {
    threadInitiator: 'self',
    rowInitiatorDeviceId: DEV_B + '-x',
    selfDeviceId: DEV_B,
  })
  assert.equal(v2.action, 'hold')
  assert.ok(v2.approvalId?.startsWith('apr-'))
})

test('E9: 对外 preset 声明齐备——bundle patch 行在场且不含门控成员（约定测试）', async () => {
  assert.equal(EDGE_PRESET_ID, 'edge-collab-agent')
  const { readFileSync: rf } = await import('node:fs')
  const { dirname: dn } = await import('node:path')
  const here = dn(fileURLToPath(import.meta.url))
  const patch = rf(join(here, '..', 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /id: preset-edge-collab/, 'bundle patch 声明 preset-edge-collab 行')
  assert.match(patch, /id: edge-collab-agent/, 'config.id = EDGE_PRESET_ID')
  const rowStart = patch.indexOf('- id: preset-edge-collab')
  const row = patch.slice(rowStart)
  for (const gated of ['tool-pwsh', 'tool-jobs', 'workflow-ptc', 'tool-workflow']) {
    assert.ok(!new RegExp(`^\\s*- id: ${gated}$`, 'm').test(row), `preset plugins 不得含门控成员 ${gated}`)
  }
  // 隔离收紧（docs/isolation.md）：shell/搜索/技能/委派/网络执行面整行剔除
  for (const pruned of ['tool-bash', 'tool-fs-search', 'skill-filesystem', 'tool-skill', 'delegation', 'tool-subagent', 'tool-web']) {
    assert.ok(!new RegExp(`^\\s*- id: ${pruned}$`, 'm').test(row), `preset plugins 不得含越界执行面 ${pruned}`)
  }
  assert.match(row, /dsh-tool-fs/, 'preset 含文件工具（协作任务最小能力）')
  // 与 deploy/patch-fragment.yml 同源：隔离剔除必须双侧一致
  const frag = rf(join(here, '..', 'deploy', 'patch-fragment.yml'), 'utf8')
  const fragRow = frag.slice(frag.indexOf('- id: preset-edge-collab'))
  for (const pruned of ['tool-bash', 'tool-fs-search', 'skill-filesystem', 'tool-skill', 'delegation', 'tool-subagent', 'tool-web']) {
    assert.ok(!new RegExp(`^\\s*- id: ${pruned}$`, 'm').test(fragRow), `patch-fragment 同步剔除 ${pruned}`)
  }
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
  const { approvalId } = eng.evaluateInboundEnvelope(envOf({ high_risk_op: true }), { threadInitiator: null })
  const ok = eng.decide(approvalId, 'approved', { via: 'test' })
  assert.equal(ok.ok, true)
  assert.equal(ok.record.status, 'approved')
  assert.equal(ok.record.decidedVia, 'test')
  const v = eng.evaluateInboundEnvelope(envOf({ high_risk_op: true }), { threadInitiator: 'peer' })
  assert.equal(v.action, 'nudge', '已批准 → 自动车道恢复')
  const bad = eng.decide(approvalId, 'rejected', { via: 'test' })
  assert.equal(bad.ok, false, 'approved→rejected 不是合法迁移')
  assert.match(bad.reason, /cannot move/)
})

test('E2: pending→rejected 合法且再评估 drop（拒绝过的请求不再进自动车道）', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const { approvalId } = eng.evaluateInboundEnvelope(envOf({ high_risk_op: true }), { threadInitiator: null })
  const ok = eng.decide(approvalId, 'rejected', { via: 'test' })
  assert.equal(ok.ok, true)
  const v = eng.evaluateInboundEnvelope(envOf({ high_risk_op: true }), { threadInitiator: 'peer' })
  assert.equal(v.action, 'drop')
})

// ── E2 状态机（Rev.2.11：卡片路径一律用显式例外旗信封驱动）──────────────────

test('E2: pending→rejected 合法且再评估 drop（拒绝过的请求不再进自动车道）', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const { approvalId } = eng.evaluateInboundEnvelope(envOf({ high_risk_op: true }), { threadInitiator: null })
  const ok = eng.decide(approvalId, 'rejected', { via: 'test' })
  assert.equal(ok.ok, true)
  const v = eng.evaluateInboundEnvelope(envOf({ high_risk_op: true }), { threadInitiator: 'peer' })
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
  const { approvalId } = eng.evaluateInboundEnvelope(envOf({ high_risk_op: true }), { threadInitiator: null, ttlMs: 1 })
  assert.ok(DEFAULT_APPROVAL_TTL_MS > 0)
  const n = eng.sweepExpired(Date.now() + 10)
  assert.equal(n, 1)
  const led = readLedger()
  assert.equal(led.approvals[approvalId].status, 'expired')
  assert.equal(led.approvals[approvalId].reason, 'ttl')
  const v = eng.evaluateInboundEnvelope(envOf({ high_risk_op: true }), { threadInitiator: 'peer' })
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

/** 对外专属会话存根：list 恒见 session-x（Rev.2.5n 钉存复用路径）；行带
 *  cwd=对外工作区根（隔离守卫 2026-12-29：pin 复用必须 cwd 落点验证）。 */
function stubSessions(plugin, prompts) {
  plugin.edgeSessionId = 'session-x'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-x', cwd: plugin.workspaceRoot }] }),
    create: async () => ({ sessionId: 'session-NEW' }),
    rename: async (r) => ({ title: r.title }),
    prompt: async (req) => { prompts.push(req); return { accepted: true } },
  }
  return plugin
}

test('E4/R2.11: 默认直通零卡直达；例外旗信 pending 卡 → 本拍不 nudge，批准后下一拍恢复', async () => {
  const { plugin } = await makePlugin()
  // 先证默认直通：plain 信零卡直达（同拍 nudge，pending 恒 0）
  seedInbox({ 'B-p1.json': envOf({ id: 'p1', threadId: 't-p1', subject: '纯对话', body: '聊两句' }) })
  const promptsPlain = []
  stubSessions(plugin, promptsPlain)
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  assert.equal(promptsPlain.length, 1, 'plain 信零卡直达（Rev.2.11 默认全直通）')
  assert.equal(createApprovalEngine({}).pendingCount(), 0, 'plain 信零卡')
  // 例外旗信：pending 卡 → 本拍不 nudge；批准后下一拍恢复
  const { plugin: p2 } = await makePlugin()
  seedInbox({ 'B-e1.json': envOf({ id: 'e1', high_risk_op: true }) })
  const prompts = []
  stubSessions(p2, prompts)
  p2.seenInbox = null
  await p2.pollInboxNudge()
  assert.equal(prompts.length, 0, '有 pending 审批卡时本拍不得 nudge')
  const eng = createApprovalEngine({})
  const snap = eng.listApprovals()
  assert.equal(snap.pending.length, 1, '例外旗信封入卡')
  assert.equal(eng.pendingCount(), 1)
  // held 之外无他信 → seenInbox 保持未吞（held 信件保持未读态）
  assert.ok(p2.seenInbox === null || ![...p2.seenInbox].some((n) => n.includes('e1')), 'held 信件不得被标记已见')
  // 批准 → 下一拍恢复
  const ok = eng.decide(snap.pending[0].approvalId, 'approved', { via: 'test' })
  assert.equal(ok.ok, true)
  await p2.pollInboxNudge()
  assert.equal(prompts.length, 1, '批准后下一拍恢复 auto-reply nudge')
  assert.equal(prompts[0].sessionId, 'session-NEW', 'nudge 落在该线程的协作会话（Rev.2.7 会话域分离；stub create 物化 session-NEW）')
  assert.match(String(prompts[0].content?.[0]?.text ?? ''), /帮我跑个基准/, '信封正文随 nudge 内联直达（本包无读信工具）')
})

test('E4: 拒绝 → 信封归档进 .processed（自动车道永不再见它）', async () => {
  const { plugin, cfg } = await makePlugin()
  seedInbox({ 'B-e1.json': envOf({ high_risk_op: true }) })
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  const eng = createApprovalEngine({})
  const { approvalId } = eng.evaluateInboundEnvelope(envOf({ high_risk_op: true }), { threadInitiator: null })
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

test('E4: 入站纵深去重——同 thread+同正文 120s 窗内第二封信不出第二张卡（E2E 双回执第二道防线）', async () => {
  const { plugin } = await makePlugin()
  // 对端重复生成/重投：两封独立信封文件（id 同、内容同）先后落 inbox（例外旗驱动出卡路径）
  seedInbox({ 'B-d1.json': envOf({ high_risk_op: true }), 'B-d2.json': envOf({ high_risk_op: true }) })
  const prompts = []
  stubSessions(plugin, prompts)
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  const eng = createApprovalEngine({})
  const snap = eng.listApprovals()
  assert.equal(snap.pending.length, 1, '重复信不出第二张卡（第二封被第二线闸拦截归档）')
  assert.equal(jsonNames(processedDir()).length, 1, '重复信直接归档（不滞留未读、不复活）')
  const ok = eng.decide(snap.pending[0].approvalId, 'approved', { via: 'test' })
  assert.equal(ok.ok, true)
  await plugin.pollInboxNudge()
  assert.equal(prompts.length, 1, '批准后恰一次 nudge——单次批准 ⇒ 恰一个回执')
})

// ── E5 RPC 面 ────────────────────────────────────────────────────────────────

test('E5: approvalList 出 badge/pending/closed；approvalDecide 校验 decision 枚举', async () => {
  const { plugin, cfg } = await makePlugin()
  try {
    const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
    const bad = await svc.approvalDecide('apr-x', 'maybe')
    assert.equal(bad.ok, false, '非法 decision 直接拒绝')
    const eng = createApprovalEngine({})
    const { approvalId } = eng.evaluateInboundEnvelope(envOf({ high_risk_op: true }), { threadInitiator: null })
    const list = await svc.approvalList()
    assert.equal(list.badge, 1)
    assert.equal(list.pending.length, 1)
    assert.equal(list.pending[0].approvalId, approvalId)
    assert.equal(list.pending[0].type, 'high_risk_op')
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
  // y1=self 发起线程（flow 类）；x1=例外旗信（R2.11 后唯一必卡的信件类）
  recordThread('t-y1', 'session-x', 'self')
  const envX = envOf({ id: 'x1', threadId: 't-x1', subject: '协作请求X', body: '请帮我完成X', high_risk_op: true })
  const envY = envOf({ id: 'y1', threadId: 't-y1', noReply: true, subject: '完成通知Y', body: '任务已完成' })
  seedInbox({ 'B-x1.json': envX, 'B-y1.json': envY })
  const prompts = []
  stubSessions(plugin, prompts)
  plugin.seenInbox = null // 冷启动基线：两封混流信都在盘上
  await plugin.pollInboxNudge()
  assert.equal(prompts.length, 0, 'hold 拍不 nudge')
  const eng = createApprovalEngine({})
  const pending = eng.listApprovals().pending
  assert.equal(pending.length, 1, '只有例外旗信 X 入卡（Y 是 self 发起线程的回流，直通类）')
  // F1 核心断言：hold 拍不得把非 held 信标已见（旧实现此处 seenInbox 含 y1 → fail）
  assert.ok(!plugin.seenInbox?.has('B-y1.json'), 'hold 拍不得吞非 held 信')
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  const r = await svc.approvalDecide(pending[0].approvalId, 'rejected')
  assert.equal(r.ok, true)
  // 拒绝+归档后下一拍：y1（flow）仍可被评估并触发 nudge（旧实现 y1 已被标见 → 永不被评估）
  await plugin.pollInboxNudge()
  // Rev.2.10：y1=t-y1（self 发起）的完成通知，admitted 时除协作会话 nudge 外，
  // 置顶会话追加一条紧凑结果回报（用户任务结果上报的机制保证）→ 共 2 条 prompt。
  assert.equal(prompts.length, 2, 'flow 信 nudge(协作会话) + self 线程结果回报(置顶)')
  assert.ok(prompts.some((p) => p.sessionId === 'session-x' && /自动回报/.test(String(p.content?.[0]?.text ?? ''))), '置顶回报在场（Rev.2.10 第 1 条）')
})

test('E7/F2: >20 封积压全量评估——例外旗信无批准不放行，批准后统一 nudge', async () => {
  const { plugin } = await makePlugin()
  const files = {}
  for (let i = 1; i <= 25; i++) {
    files[`B-r${i}.json`] = envOf({ id: `r${i}`, threadId: `t-r${i}`, subject: `积压请求 ${i}`, body: '批量积压验证', high_risk_op: true })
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
  assert.equal(prompts.length, 25, '全部批准后统一放行——Rev.2.7 按线程路由：25 线程各一拍注入各自协作会话')
})

// ── R2.10 会话报告语义（spec.md Rev.2.10，2026-12-29 用户裁定）────────────────

test('R2.10: threads origin 字段——first writer pins；peer 回复不翻转 user-initiated', () => {
  makeHome()
  recordThread('t-o1', null, 'self', DEV_A, '自建任务')
  recordThread('t-o2', null, 'peer', DEV_B, '来访线程')
  // 对端回信走 recordThread(…, 'peer', …)（poller bookkeeping 同形态）
  recordThread('t-o1', 'session-1', 'peer', DEV_B, '回信')
  const reg = JSON.parse(readFileSync(threadsPath(), 'utf8')).threads
  assert.equal(reg['t-o1'].origin, 'user-initiated', 'user 发起→user-initiated；peer 回复不得翻转')
  assert.equal(reg['t-o2'].origin, 'peer-initiated', 'peer 来访→peer-initiated')
  // 存量旧行（无 origin，initiator 已钉）按 initiator 推导补写
  recordThread('t-o3', null, null, null, '旧行')
  const raw3 = JSON.parse(readFileSync(threadsPath(), 'utf8'))
  raw3.threads['t-o3'].initiator = 'self'
  writeFileSync(threadsPath(), JSON.stringify(raw3))
  recordThread('t-o3', null, 'peer', DEV_B, '补写触发')
  const reg3 = JSON.parse(readFileSync(threadsPath(), 'utf8')).threads
  assert.equal(reg3['t-o3'].origin, 'user-initiated', '存量旧行按已钉 initiator 推导补写')
})

function threadsPath() {
  return join(process.env.USERPROFILE, '.dsh', 'a2a-threads.json')
}

test('R2.10: user-initiated 线程回复免卡直达（E1 既有矩阵）+ 置顶会话紧凑结果回报', async () => {
  const { plugin } = await makePlugin()
  // threadSend 首记同形态：用户自置顶会话发起任务 → origin=user-initiated。
  // initiatorDeviceId 不传（=真实 threadSend 传本机 selfDeviceId 的单机语义；
  // 传外部设备值会触发 E8 防伪规则 → 出卡，属另一条路径，不在本用例范围）。
  recordThread('t-1', null, 'self', null, '帮我跑个基准')
  seedInbox({ 'B-r1.json': envOf() }) // 对端结果回信落 inbox
  const prompts = []
  stubSessions(plugin, prompts)
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  // user-initiated 回流=noReply 免卡（E1 矩阵既有语义）→ 同拍直达
  const threadPrompts = prompts.filter((p) => p.sessionId === 'session-NEW')
  const pinnedPrompts = prompts.filter((p) => p.sessionId === 'session-x')
  assert.equal(threadPrompts.length, 1, '回复注入协作会话（Rev.2.7 不变）')
  assert.equal(pinnedPrompts.length, 1, 'user-initiated：置顶会话追加一条结果回报（Rev.2.10 第 1 条——挂监听的机制保证）')
  const report = String(pinnedPrompts[0].content?.[0]?.text ?? '')
  assert.match(report, /自动回报/, '回报=知情即可语义')
  assert.match(report, /帮我跑个基准/, '回报含线程主题')
  assert.match(report, /请对样例仓库做一轮性能基准/, '回报含回复正文摘要')
})

test('R2.10: peer-initiated 线程零播报置顶——plain 信零卡直达，nudge 只进协作会话', async () => {
  const { plugin } = await makePlugin()
  seedInbox({ 'B-n1.json': envOf({ id: 'n1', threadId: 't-9', subject: '对端来访' }) })
  const prompts = []
  stubSessions(plugin, prompts)
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  const eng = createApprovalEngine({})
  assert.equal(eng.pendingCount(), 0, 'R2.11：plain 信零卡直通')
  const pinnedPrompts = prompts.filter((p) => p.sessionId === 'session-x')
  assert.equal(prompts.length, 1, '只有协作会话 nudge')
  assert.equal(pinnedPrompts.length, 0, 'peer-initiated：置顶零播报（Rev.2.10 第 2 条）')
})

// ── 同信重复挂卡根治（2026-12-29 真机 finding：待办区同文×4，6 去重 24 条）──

test('同信归并：逻辑身份（threadKey+摘要）相同、envelopeId 不同的重发归并到既有 pending 卡', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const first = eng.evaluateInboundEnvelope(envOf({ id: 'e-dup-1', high_risk_op: true }), { threadInitiator: null })
  assert.equal(first.action, 'hold')
  const dup = eng.evaluateInboundEnvelope(envOf({ id: 'e-dup-2', ts: new Date(Date.now() + 5000).toISOString(), high_risk_op: true }), { threadInitiator: null })
  assert.equal(dup.action, 'hold', '重发仍 hold（闸不放行）')
  assert.equal(dup.approvalId, first.approvalId, '归并到既有卡——不出第二张')
  const led = readLedger()
  assert.equal(Object.keys(led.approvals).length, 1, '台账恰一张卡')
  const rec = led.approvals[first.approvalId]
  assert.equal(rec.arrivals, 2, 'arrivals 计数=2')
  assert.ok(rec.logicalKey, '记录带逻辑身份键')
  assert.ok(rec.lastArrivedAt >= rec.requestedAt, 'lastArrivedAt 刷新')
  // 第三次到达继续归并
  const dup3 = eng.evaluateInboundEnvelope(envOf({ id: 'e-dup-3', high_risk_op: true }), { threadInitiator: null })
  assert.equal(dup3.approvalId, first.approvalId)
  assert.equal(readLedger().approvals[first.approvalId].arrivals, 3)
})

test('同信归并边界：摘要不同=不同卡；closed 卡不归并（拒绝后重达=重新请求出新卡）', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const a = eng.evaluateInboundEnvelope(envOf({ id: 'e-a', high_risk_op: true }), { threadInitiator: null })
  const b = eng.evaluateInboundEnvelope(envOf({ id: 'e-b', subject: '换个任务：清理日志', high_risk_op: true }), { threadInitiator: null })
  assert.notEqual(b.approvalId, a.approvalId, '不同摘要=不同逻辑信=各开各卡')
  // 拒绝 a 后同文重达 → 新卡（closed 不归并）
  const d = eng.decide(a.approvalId, 'rejected', { via: 'ui' })
  assert.equal(d.ok, true)
  const again = eng.evaluateInboundEnvelope(envOf({ id: 'e-a2', high_risk_op: true }), { threadInitiator: null })
  assert.equal(again.action, 'hold')
  assert.notEqual(again.approvalId, a.approvalId, 'closed 不归并——重新请求人类再裁')
  const led = readLedger()
  assert.equal(Object.values(led.approvals).filter((r) => r.status === 'pending').length, 2)
})
