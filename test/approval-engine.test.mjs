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
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, A2AContactsService, recordThread, EDGE_PRESET_ID } = await import('../lib/index.js')
const { createApprovalEngine, APPROVAL_SCHEMA_VER, DEFAULT_APPROVAL_TTL_MS, MAX_MERGED_ENV_IDS, resolveExceptionFlags, sanitizeAttachments } = await import('../lib/approval-engine.mjs')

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
installHomeIsolation()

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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

test('R2.11/r27: raiseFenceCard——围栏拒绝转知情卡（仅告知无可批准态），同 thread pending 去重', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const r1 = eng.raiseFenceCard({ threadId: 't-1', sessionId: 'session-t1', sample: 'cannot write "C:/Users/x/secret.txt": denied' })
  assert.equal(r1.ok, true)
  assert.equal(r1.deduped, false)
  const rec = readLedger()?.approvals?.[r1.approvalId]
  assert.equal(rec?.type, 'high_risk_op')
  assert.equal(rec?.status, 'pending')
  assert.match(rec?.summary ?? '', /没有批准放行通道/, 'r27：卡面写明仅告知无批准通道')
  // 同 thread pending 去重
  const r2 = eng.raiseFenceCard({ threadId: 't-1', sessionId: 'session-t1', sample: 'again' })
  assert.equal(r2.deduped, true)
  assert.equal(r2.approvalId, r1.approvalId)
  assert.equal(eng.pendingCount(), 1, '去重不出第二张')
  // r27：fence 卡没有可批准态——approved 引擎硬拦（pending 不变），拒绝合法
  const blocked = eng.decide(r1.approvalId, 'approved', { via: 'test' })
  assert.equal(blocked.ok, false, 'r27：fence 卡批准被引擎硬拦')
  assert.equal(eng.getApproval(r1.approvalId).status, 'pending', '硬拦后保持 pending（无放行）')
  const rejected = eng.decide(r1.approvalId, 'rejected', { via: 'test' })
  assert.equal(rejected.ok, true, '拒绝（知道了）=合法终态')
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

test('E9: 对外 preset 定义齐备——静态 patch 行已移除；modern/legacy 定义不含门控成员（约定测试）', async () => {
  assert.equal(EDGE_PRESET_ID, 'edge-collab-agent')
  const { readFileSync: rf } = await import('node:fs')
  const { dirname: dn } = await import('node:path')
  const here = dn(fileURLToPath(import.meta.url))
  const { modernDefinition, legacyDefinition, EDGE_PERSONA_TEXT, legacyPresetFiles } = await import('../lib/preset-definition.mjs')
  // 静态 preset 行已移除（旧 Desktop 无单数 dsh-agent-preset，静态行会拖垮整树）。
  for (const rel of ['cordis.patch.yml', 'deploy/patch-fragment.yml', 'deploy/instance-a.yml', 'deploy/instance-b.yml', 'deploy/instance-t.yml']) {
    const yml = rf(join(here, '..', rel), 'utf8')
    assert.ok(!/^\s*- id: preset-edge-collab\s*$/m.test(yml), `${rel} 不得含静态 preset-edge-collab 行`)
    assert.ok(!/@deepseek-ai\/dsh-agent-preset'/.test(yml), `${rel} 不得静态引用单数 dsh-agent-preset`)
  }
  const modern = modernDefinition()
  assert.equal(modern.id, EDGE_PRESET_ID)
  assert.equal(modern.order, 5)
  const misc = ['tool-pwsh', 'tool-jobs', 'workflow-ptc', 'tool-workflow']
  // 0.2.25 用户拍板：现代宿主复用宿主已装插件/技能（技能目录/加载、glob/grep、文档渲染）——
  // 这些行只引用宿主已装包（不复制安装），调用仍由 tools/pre-execute 围栏放行/拒绝。
  const prunedModern = ['tool-bash', 'delegation', 'tool-subagent', 'tool-web', 'tool-ask-user', 'tool-plugin-manager', 'tool-plugin-market', 'tool-cordis']
  const prunedLegacy = ['tool-bash', 'tool-fs-search', 'skill-filesystem', 'tool-skill', 'tool-document', 'delegation', 'tool-subagent', 'tool-web', 'tool-ask-user']
  const modernIds = modern.plugins.map((r) => r.id)
  for (const gated of misc) assert.ok(!modernIds.includes(gated), `modern preset 不得含门控成员 ${gated}`)
  for (const row of prunedModern) assert.ok(!modernIds.includes(row), `modern preset 不得含越界/交互执行面 ${row}`)
  for (const row of ['tool-fs-search', 'skill-filesystem', 'tool-skill', 'tool-document']) assert.ok(modernIds.includes(row), `modern preset 复用宿主已装包行 ${row}`)
  assert.ok(modernIds.includes('tool-fs'), 'modern preset 含文件工具（协作任务最小能力）')
  assert.ok(modernIds.includes('edge-collab-bridge'), 'modern preset 含 preset 桥插件')
  assert.ok(modernIds.includes('present'), 'modern preset 保留 present（CLI 行为零变化）')
  const modernPersona = modern.plugins.find((r) => r.id === 'persona')
  assert.equal(modernPersona.config.prefix, EDGE_PERSONA_TEXT, 'modern persona 用 prefix 且与 YAML 折行文本一致')
  assert.match(modernPersona.config.prefix, /禁止向用户提问/, 'modern persona 含无人值守禁提问声明')
  const legacy = legacyDefinition()
  assert.equal(legacy.id, EDGE_PRESET_ID)
  const legacyIds = legacy.plugins.map((r) => r.id)
  for (const gated of misc) assert.ok(!legacyIds.includes(gated), `legacy preset 不得含门控成员 ${gated}`)
  for (const row of prunedLegacy) assert.ok(!legacyIds.includes(row), `legacy preset 不得含越界/交互执行面 ${row}`)
  assert.ok(legacyIds.includes('edge-collab-bridge'), 'legacy preset 含 preset 桥插件')
  assert.ok(!legacyIds.includes('present'), 'legacy preset 不含 0.1.2 缺失的 present 包')
  const legacyPersona = legacy.plugins.find((r) => r.id === 'persona')
  assert.equal(legacyPersona.config.text, EDGE_PERSONA_TEXT, 'legacy persona 用 text（旧 dsh-persona 只认 text）')
  assert.equal(Object.prototype.hasOwnProperty.call(legacyPersona.config, 'prefix'), false, 'legacy persona 不写 prefix')
  const legacyFs = legacy.plugins.find((r) => r.id === 'tool-fs')
  assert.equal(legacyFs.config, undefined, 'legacy tool-fs 不写 0.1.2 不认的 read/readImage/write/edit 开关')
  // 模板为运行时真相源：行与 persona 文本必须与 legacyDefinition 一致。
  const tpl = legacyPresetFiles()
  const cordisYml = tpl['agent.cordis.yml']
  for (const need of ['- id: persona', '    text: >-', '- id: edge-collab-bridge', '@local/dsh-edge-collab/preset-bridge', '必须调用工具 a2a_send', '绝不声称已发出', 'a2a_contacts_list', '- id: tool-fs']) {
    assert.ok(cordisYml.includes(need), `legacy agent.cordis.yml 含 ${need}`)
  }
  assert.ok(!/^\s*- id: tool-ask-user\s*$/m.test(cordisYml) && !/^\s*- id: present\s*$/m.test(cordisYml), 'legacy 模板不含 ask-user/present 行')
  assert.match(cordisYml, /^\s+text: >-/m)
  assert.ok(!/^\s+prefix:/m.test(cordisYml), 'legacy 模板 persona 不写 prefix')
  const fsRow = cordisYml.slice(cordisYml.indexOf('- id: tool-fs'))
  const fsRowBlock = fsRow.slice(0, fsRow.indexOf('- id: command-goal'))
  assert.ok(!/read:|readImage|write:|edit:/.test(fsRowBlock), 'legacy 模板 tool-fs 行不写开关')
  assert.match(tpl['preset.yml'], /^order: 5$/m, 'legacy preset.yml 声明 order')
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
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); prompts.push(req); return { accepted: true } },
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
  assert.notEqual(prompts[0].sessionId, 'session-x', 'rail 零流量（r35：nudge 直航线程家会话）')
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

test('E6/F1 (R14 逐信封跳过): 冷启动混流——held 信不阻塞非 held 信 nudge；held 保持未读，拒绝后归档', async () => {
  const { plugin, home, cfg } = await makePlugin()
  // y1=self 发起线程（flow 类）；x1=例外旗信（R2.11 后唯一必卡的信件类）
  recordThread('t-y1', 'session-x', 'self', null, null, { peerDeviceId: DEV_B })
  const envX = envOf({ id: 'x1', threadId: 't-x1', subject: '协作请求X', body: '请帮我完成X', high_risk_op: true })
  const envY = envOf({ id: 'y1', threadId: 't-y1', noReply: true, subject: '完成通知Y', body: '任务已完成' })
  seedInbox({ 'B-x1.json': envX, 'B-y1.json': envY })
  const prompts = []
  stubSessions(plugin, prompts)
  plugin.seenInbox = null // 冷启动基线：两封混流信都在盘上
  await plugin.pollInboxNudge()
  await sleep(40)
  // R14 观察：held 逐信封跳过，不再整拍 return——y1 当拍 nudge（协作会话 +
  // Rev.2.10 self 线程置顶回报共 2 条），x1 内容绝不进入任何 prompt。
  assert.equal(prompts.length, 1, '非 held 信当拍放行（nudge 单条覆盖结果回报，不再双投）')
  assert.ok(!prompts.some((p) => /请帮我完成X/.test(JSON.stringify(p.content))), 'held 信正文不得进入 prompt')
  const repE4 = prompts.find((p) => /^【来自 /m.test(String(p.content?.[0]?.text ?? '')))
  // 本格 fixture 家=rail 同 id（recordThread 't-y1','session-x'）——nudge 落家即落
  // session-x（家=rail 语义，非错位）；验证「落家」以账本行 sessionId 为准。
  const homeSidE6 = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads?.['t-y1']?.sessionId
  assert.ok(repE4 && String(repE4.sessionId) === String(homeSidE6 ?? ''), '单条 nudge/回报落线程家会话（r35 家会话裁定）')
  assert.ok(/任务已完成/.test(JSON.stringify(repE4?.content ?? '')), '回报正文逐字并入 nudge')
  const eng = createApprovalEngine({})
  const pending = eng.listApprovals().pending
  assert.equal(pending.length, 1, '只有例外旗信 X 入卡（Y 是 self 发起线程的回流，直通类）')
  assert.ok(!plugin.seenInbox?.has('B-x1.json'), 'held 信不得被标记已见（留未读态）')
  const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
  assert.ok(existsSync(join(inbox, 'B-x1.json')), 'held 信留 inbox 等裁决')
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  const r = await svc.approvalDecide(pending[0].approvalId, 'rejected')
  assert.equal(r.ok, true)
  await plugin.pollInboxNudge()
  await sleep(40)
  // 拒绝+归档后：held 永不进入自动车道，也不产生额外 nudge
  assert.equal(prompts.length, 1, '拒绝后 held 信归档，不再产生 nudge')
  assert.ok(existsSync(join(inbox, '.processed', 'B-x1.json')), '拒绝信归档 .processed')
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
  recordThread('t-1', null, 'self', null, '帮我跑个基准', { peerDeviceId: DEV_B })
  seedInbox({ 'B-r1.json': envOf() }) // 对端结果回信落 inbox
  const prompts = []
  stubSessions(plugin, prompts)
  plugin.seenInbox = null
  await plugin.pollInboxNudge()
  await new Promise((r) => setTimeout(r, 250)) // r35 回报 async 化：等回报分支落账
  // user-initiated 回流=noReply 免卡（E1 矩阵既有语义）→ 同拍直达；r35 起 nudge
  // 落线程家会话（任务的家=交代的会话；rail 零流量）；回报并入同一条 followup。
  assert.equal(prompts.length, 1, '回复 nudge（家会话）单条覆盖结果回报（不再双投）')
  const nudge = prompts.find((p) => /【来自 /.test(String(p.content?.[0]?.text ?? '')))
  const reportPrompts = prompts.filter((p) => /^【来自 /m.test(String(p.content?.[0]?.text ?? '')))
  assert.equal(reportPrompts.length, 1, '单条 nudge/回报恰一条')
  assert.equal(prompts.filter((p) => p.sessionId === 'session-x').length, 0, 'rail 零流量（排他）')
  const report = String(reportPrompts[0]?.content?.[0]?.text ?? '')
  assert.ok(nudge && nudge.sessionId !== 'session-x', '回复 nudge 注入线程家会话（r35）')
  assert.match(String(nudge?.content?.[0]?.text ?? ''), /帮我跑个基准/, 'nudge 含回复正文')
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
  assert.equal(prompts.length, 1, '只有 nudge（落线程家会话）')
  assert.equal(pinnedPrompts.length, 0, 'peer-initiated：rail 零流量（r35 家会话直航）')
  assert.ok(prompts[0].sessionId !== 'session-x', 'nudge 落线程家会话（r35）')
  assert.ok(!/ · 回复「/.test(String(prompts[0].content?.[0]?.text ?? '')), 'peer-initiated：置顶零播报（Rev.2.10 第 2 条——无回报壳）')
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

test('同信归并幂等（审计 #4）：已归并 envelopeId 重评不累加 arrivals、不刷新 TTL；新 id 才合并计数', async () => {
  makeHome()
  const eng = createApprovalEngine({})
  const first = eng.evaluateInboundEnvelope(envOf({ id: 'e-idem-1', high_risk_op: true }), { threadInitiator: null, ttlMs: 60_000 })
  const merged = eng.evaluateInboundEnvelope(envOf({ id: 'e-idem-2', high_risk_op: true }), { threadInitiator: null, ttlMs: 60_000 })
  assert.equal(merged.approvalId, first.approvalId)
  const snap1 = readLedger().approvals[first.approvalId]
  assert.equal(snap1.arrivals, 2, '新 envelopeId 首次归并计数')
  assert.deepEqual(snap1.mergedEnvIds, ['e-idem-1', 'e-idem-2'], '记录已归并 envIds')
  await new Promise((r) => setTimeout(r, 25))
  // poller 每 20s 重评：同一 envelope 重评（原信 + 已归并信）必须零副作用
  for (let i = 0; i < 2; i++) {
    const r1 = eng.evaluateInboundEnvelope(envOf({ id: 'e-idem-1', high_risk_op: true }), { threadInitiator: null, ttlMs: 60_000 })
    const r2 = eng.evaluateInboundEnvelope(envOf({ id: 'e-idem-2', high_risk_op: true }), { threadInitiator: null, ttlMs: 60_000 })
    assert.equal(r1.action, 'hold')
    assert.equal(r2.action, 'hold')
    assert.equal(r1.approvalId, first.approvalId)
    assert.equal(r2.approvalId, first.approvalId)
  }
  const snap2 = readLedger().approvals[first.approvalId]
  assert.equal(snap2.arrivals, 2, '重评不累加 arrivals')
  assert.equal(snap2.expiresAt, snap1.expiresAt, '重评不刷新 TTL（卡不会永不过期）')
  assert.equal(snap2.lastArrivedAt, snap1.lastArrivedAt, '重评不刷新 lastArrivedAt')
  // 新的 envelopeId 才归并 + 刷新
  const merged3 = eng.evaluateInboundEnvelope(envOf({ id: 'e-idem-3', high_risk_op: true }), { threadInitiator: null, ttlMs: 60_000 })
  assert.equal(merged3.approvalId, first.approvalId)
  const snap3 = readLedger().approvals[first.approvalId]
  assert.equal(snap3.arrivals, 3)
  assert.ok(snap3.expiresAt > snap1.expiresAt, '新归并信刷新 TTL')
  assert.deepEqual(snap3.mergedEnvIds, ['e-idem-1', 'e-idem-2', 'e-idem-3'])
})

test('同信归并 mergedEnvIds 有界（审计 #4）：连续归并不无界增长', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const first = eng.evaluateInboundEnvelope(envOf({ id: 'e-bound-0', high_risk_op: true }), { threadInitiator: null })
  const total = MAX_MERGED_ENV_IDS + 12
  for (let i = 1; i < total; i++) {
    eng.evaluateInboundEnvelope(envOf({ id: `e-bound-${i}`, high_risk_op: true }), { threadInitiator: null })
  }
  const rec = readLedger().approvals[first.approvalId]
  assert.ok(Array.isArray(rec.mergedEnvIds))
  assert.ok(rec.mergedEnvIds.length <= MAX_MERGED_ENV_IDS, `mergedEnvIds 有界（<= ${MAX_MERGED_ENV_IDS}）`)
  assert.equal(rec.arrivals, total, 'arrivals 仍按新信计数')
  // 仍在窗口内的最近 id 重评幂等
  const lastId = `e-bound-${total - 1}`
  const before = rec.arrivals
  eng.evaluateInboundEnvelope(envOf({ id: lastId, high_risk_op: true }), { threadInitiator: null })
  assert.equal(readLedger().approvals[first.approvalId].arrivals, before, '窗口内重评不累加')
})

test('审计#6: logicalKey 对完整 subject/body/flags/attachments/fromDeviceId 哈希——截断摘要相同但后文不同不归并', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const prefix = 'B'.repeat(220)
  const a = eng.evaluateInboundEnvelope(envOf({ id: 'e-prefix-1', subject: '同主题', body: prefix + '-TAIL-A', high_risk_op: true }), { threadInitiator: null })
  const b = eng.evaluateInboundEnvelope(envOf({ id: 'e-prefix-2', subject: '同主题', body: prefix + '-TAIL-B', high_risk_op: true }), { threadInitiator: null })
  assert.equal(a.action, 'hold')
  assert.equal(b.action, 'hold')
  assert.notEqual(b.approvalId, a.approvalId, '前 200 字相同、后文不同 → 不同逻辑请求，各自出卡（旧实现误归并放行）')
  // fromDeviceId / flags / attachments 差异同样不得归并
  const c = eng.evaluateInboundEnvelope(envOf({ id: 'e-prefix-3', subject: '同主题', body: prefix + '-TAIL-A', high_risk_op: true, fromDeviceId: 'dev-cccccccccccccccccccccccc' }), { threadInitiator: null })
  assert.notEqual(c.approvalId, a.approvalId, 'fromDeviceId 不同 → 不归并')
  const d = eng.evaluateInboundEnvelope(envOf({ id: 'e-prefix-4', subject: '同主题', body: prefix + '-TAIL-A', high_risk_op: true, destructive: true }), { threadInitiator: null })
  assert.notEqual(d.approvalId, a.approvalId, 'flags 不同 → 不归并')
  const e = eng.evaluateInboundEnvelope(envOf({ id: 'e-prefix-5', subject: '同主题', body: prefix + '-TAIL-A', high_risk_op: true, attachments: [{ name: 'a.txt', size: 1 }] }), { threadInitiator: null })
  assert.notEqual(e.approvalId, a.approvalId, 'attachments 不同 → 不归并')
  // 规范化全文完全一致才归并
  const a2 = eng.evaluateInboundEnvelope(envOf({ id: 'e-prefix-6', subject: '同主题', body: prefix + '-TAIL-A', high_risk_op: true }), { threadInitiator: null })
  assert.equal(a2.approvalId, a.approvalId, '全文一致才归并')
})

test('审计#2: 归并/过期/撤销/拒绝卡归档全部信封（mergedEnvIds 不止首个；drop 不滞留未读）', async () => {
  const { plugin, cfg } = await makePlugin()
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  try {
    // ① 归并：两个不同 envelopeId 同逻辑信落在同一张卡，决定后两封都归档
    seedInbox({ 'B-mg-1.json': envOf({ id: 'mg-1', high_risk_op: true }), 'B-mg-2.json': envOf({ id: 'mg-2', high_risk_op: true }) })
    const r1 = plugin.approvals.evaluateInboundEnvelope(envOf({ id: 'mg-1', high_risk_op: true }), { threadInitiator: null })
    const r2 = plugin.approvals.evaluateInboundEnvelope(envOf({ id: 'mg-2', high_risk_op: true }), { threadInitiator: null })
    assert.equal(r2.approvalId, r1.approvalId, '同逻辑信归并')
    assert.equal(r2.merged, true, '归并标记透出（调用方归档重复信封）')
    assert.equal(jsonNames(inboxDir()).length, 2)
    const dec = await svc.approvalDecide(r1.approvalId, 'rejected')
    assert.equal(dec.ok, true)
    assert.equal(jsonNames(inboxDir()).length, 0, '拒绝后原始+归并信封全部离开 inbox')
    assert.equal(jsonNames(processedDir()).length, 2, '两封都进 .processed')
    // ② 过期：TTL 到期（listApprovals sweep）后 archiveClosedApprovalEnvelopes 归档
    seedInbox({ 'B-exp-1.json': envOf({ id: 'exp-1', high_risk_op: true }) })
    const re = plugin.approvals.evaluateInboundEnvelope(envOf({ id: 'exp-1', high_risk_op: true }), { threadInitiator: null, ttlMs: 1 })
    await sleep(10)
    plugin.archiveClosedApprovalEnvelopes()
    assert.equal(jsonNames(inboxDir()).length, 0, '过期卡信封归档')
    assert.ok(jsonNames(processedDir()).includes('B-exp-1.json'), '过期信封落 .processed')
    // ③ 撤销：approved → revoked 同样归档名下信封
    seedInbox({ 'B-rev-1.json': envOf({ id: 'rev-1', subject: '撤销主题', high_risk_op: true }) })
    const rv = plugin.approvals.evaluateInboundEnvelope(envOf({ id: 'rev-1', subject: '撤销主题', high_risk_op: true }), { threadInitiator: null })
    assert.equal((await svc.approvalDecide(rv.approvalId, 'approved')).ok, true)
    const rv2 = await svc.approvalDecide(rv.approvalId, 'revoked')
    assert.equal(rv2.ok, true)
    assert.equal(jsonNames(inboxDir()).length, 0, '撤销后信封归档')
    assert.ok(jsonNames(processedDir()).includes('B-rev-1.json'))
    // ④ poller drop 路径：已过期卡的信封重评 drop → 归档，不被 seenInbox 吞掉
    seedInbox({ 'B-drp-1.json': envOf({ id: 'drp-1', subject: 'drop 主题', high_risk_op: true }) })
    plugin.approvals.evaluateInboundEnvelope(envOf({ id: 'drp-1', subject: 'drop 主题', high_risk_op: true }), { threadInitiator: null, ttlMs: 1 })
    await sleep(10)
    const prompts = []
    stubSessions(plugin, prompts)
    plugin.seenInbox = new Set()
    await plugin.pollInboxNudge()
    assert.equal(jsonNames(inboxDir()).length, 0, 'drop 路径归档信封')
    assert.ok(jsonNames(processedDir()).includes('B-drp-1.json'))
    assert.equal(prompts.length, 0, 'drop 不 nudge')
  } finally { await plugin.stop() }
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

// ── P0-2：配对卡 closed 不归并 + 启动陈旧卡清理 ─────────────────────────────

test('P0-2: pairing card——pending 同 request 幂等；closed 卡不命中，重发同一 request 出新 pending 卡', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const payload = { requestId: 'pair-r1', deviceId: DEV_B, displayName: 'B', fp: 'f'.repeat(32), purpose: 'x', caps: [] }
  const c1 = eng.createPairingCard(payload)
  assert.equal(c1.ok, true)
  const dup = eng.createPairingCard(payload)
  assert.equal(dup.existed, true, 'pending 卡按 requestId 去重')
  assert.equal(dup.approvalId, c1.approvalId)
  assert.equal(eng.decide(c1.approvalId, 'rejected', { via: 'test' }).ok, true)
  const c2 = eng.createPairingCard(payload)
  assert.equal(c2.ok, true)
  assert.equal(c2.existed, undefined, 'closed 卡不得命中——重发出新卡')
  assert.notEqual(c2.approvalId, c1.approvalId)
  assert.equal(eng.listApprovals().pending.length, 1, '新 pending 卡可被人类裁决')
})

test('P0-2: expireOrphanPairingCards——无 pending 请求对应的陈旧配对卡启动即过期', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const live = eng.createPairingCard({ requestId: 'pair-live', deviceId: DEV_B, displayName: 'B', fp: 'f'.repeat(32), purpose: 'x', caps: [] })
  const dead = eng.createPairingCard({ requestId: 'pair-dead', deviceId: DEV_B, displayName: 'B', fp: 'g'.repeat(32), purpose: 'x', caps: [] })
  const n = eng.expireOrphanPairingCards(['pair-live'])
  assert.equal(n, 1)
  assert.equal(eng.listApprovals().pending.length, 1)
  assert.equal(eng.listApprovals().pending[0].approvalId, live.approvalId)
  const rec = eng.getApproval(dead.approvalId)
  assert.equal(rec?.status, 'expired')
  assert.match(String(rec?.reason ?? ''), /stale pairing/)
  assert.equal(eng.getApproval(live.approvalId)?.status, 'pending', '有 pending 请求的卡保留')
})

// ── P0-4：协作 preset 去除交互型 ask-user + 无人值守禁提问声明 ───────────────

test('P0-4: 静态 yml/运行时 preset 定义均不含 tool-ask-user；persona 与 nudge 声明无人值守禁止提问', async () => {
  const { readFileSync: rf } = await import('node:fs')
  const { dirname: dn } = await import('node:path')
  const here = dn(fileURLToPath(import.meta.url))
  const ymls = [
    join(here, '..', 'cordis.patch.yml'),
    join(here, '..', 'deploy', 'patch-fragment.yml'),
    join(here, '..', 'deploy', 'instance-a.yml'),
    join(here, '..', 'deploy', 'instance-b.yml'),
    join(here, '..', 'deploy', 'instance-t.yml'),
  ]
  for (const f of ymls) {
    const txt = rf(f, 'utf8')
    assert.ok(!/tool-ask-user/.test(txt), `${f} 不得含 tool-ask-user`)
    assert.ok(!/dsh-tool-ask-user/.test(txt), `${f} 不得含 @deepseek-ai/dsh-tool-ask-user`)
  }
  const defs = rf(join(here, '..', 'lib', 'preset-definition.mjs'), 'utf8')
  assert.match(defs, /禁止向用户提问/, 'preset-definition 的 persona 含无人值守禁提问声明')
  assert.ok(!/dsh-tool-ask-user/.test(defs), 'preset-definition 不得引用 dsh-tool-ask-user')
  const legacyTpl = rf(join(here, '..', 'presets', 'legacy-0.1', 'agent.cordis.yml'), 'utf8')
  assert.match(legacyTpl, /禁止向用户提问/, 'legacy preset 模板 persona 含无人值守禁提问声明')
  assert.ok(!/dsh-tool-ask-user/.test(legacyTpl), 'legacy preset 模板不得引用 dsh-tool-ask-user')
  const idx = rf(join(here, '..', 'lib', 'index.js'), 'utf8')
  assert.match(idx, /禁止调用提问/, '无人值守禁提问声明在锤（§12.13 起位于 preset 运行时上下文，不再进窗内消息体）')
})

// ── 静态审查修复（#4 例外旗唯一 resolver / #12 decided 卡补迁移 / #13 脱敏）──

test('#4: 例外旗唯一 resolver——显式数组原样生效（含 []）、白名单拒绝保留键，引擎同口径', () => {
  assert.deepEqual(resolveExceptionFlags(undefined), ['high_risk_op', 'destructive', 'outside_workspace_data'], '未配置 → 默认三类')
  assert.deepEqual(resolveExceptionFlags(['custom_flag']), ['custom_flag'], '显式数组原样生效（不与默认并集）')
  assert.deepEqual(resolveExceptionFlags([]), [], '显式 [] 清空默认清单')
  assert.deepEqual(resolveExceptionFlags(['custom_flag', 'from', 'id', 'toDeviceId', 'bad name', 'custom_flag', '__proto__']), ['custom_flag'], '保留键/非法名/重复被拒')
  makeHome()
  const eng = createApprovalEngine({})
  // [] 生效：默认 high_risk_op 不再出卡
  const v0 = eng.evaluateInboundEnvelope(envOf({ id: 'ex-0', high_risk_op: true }), { threadInitiator: null, exceptionFlags: [] })
  assert.equal(v0.action, 'nudge', 'exceptionFlags=[] → 默认旗不命中，全直通')
  // 自定义清单生效且默认旗不命中
  const v1 = eng.evaluateInboundEnvelope(envOf({ id: 'ex-1', high_risk_op: true }), { threadInitiator: null, exceptionFlags: ['only_this'] })
  assert.equal(v1.action, 'nudge')
  const v2 = eng.evaluateInboundEnvelope(envOf({ id: 'ex-2', only_this: true }), { threadInitiator: null, exceptionFlags: ['only_this'] })
  assert.equal(v2.action, 'hold')
  assert.equal(readLedger()?.approvals?.[v2.approvalId]?.type, 'capability_call')
  // 未传 → 默认三类仍出卡
  const v3 = eng.evaluateInboundEnvelope(envOf({ id: 'ex-3', high_risk_op: true }), { threadInitiator: null })
  assert.equal(v3.action, 'hold')
})

test('#12: expireOrphanPairingCards 纳入 decidedMap——配对已裁决的 pending 卡补迁移而非误过期', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const a = eng.createPairingCard({ requestId: 'pair-ok', deviceId: DEV_B, displayName: 'B', fp: 'a'.repeat(32), purpose: 'x', caps: [] })
  const b = eng.createPairingCard({ requestId: 'pair-no', deviceId: DEV_B, displayName: 'B', fp: 'b'.repeat(32), purpose: 'x', caps: [] })
  const c = eng.createPairingCard({ requestId: 'pair-dead', deviceId: DEV_B, displayName: 'B', fp: 'c'.repeat(32), purpose: 'x', caps: [] })
  const n = eng.expireOrphanPairingCards(['pair-ok', 'pair-no'], { 'pair-ok': true, 'pair-no': false })
  assert.equal(n, 3, '3 张卡全部有变更')
  assert.equal(eng.getApproval(a.approvalId)?.status, 'approved', 'decided approved → 卡补 approved')
  assert.equal(eng.getApproval(a.approvalId)?.decidedVia, 'reconcile')
  assert.equal(eng.getApproval(b.approvalId)?.status, 'rejected', 'decided rejected → 卡补 rejected')
  assert.equal(eng.getApproval(c.approvalId)?.status, 'expired', '不在 live/decided → 才过期')
})

test('#13: sanitizeAttachments——白名单 {name,size,sha,path} + 数量/长度/大小钳制', () => {
  const raw = [
    { name: ' ok.txt ', size: 5, sha: 'abc123', path: ' /tmp/x ', extra: 'drop' },
    { name: '', size: 1 },
    { name: 'n'.repeat(300), size: 999999999999, sha: 'zz-not-hex' },
    null,
  ]
  const out = sanitizeAttachments(raw)
  assert.equal(out.length, 2)
  assert.deepEqual(out[0], { name: 'ok.txt', size: 5, sha: 'abc123', path: '/tmp/x' })
  assert.equal(out[1].name.length, 200)
  assert.equal(out[1].size, 268435456)
  assert.equal('sha' in out[1], false)
  const many = Array.from({ length: 30 }, (_, i) => ({ name: 'f' + i }))
  assert.equal(sanitizeAttachments(many).length, 20, '数量上限 20')
})

