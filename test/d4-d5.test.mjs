// D4/D5（Rev.2.6 符合性审计）回归：
//   D4 uiConfig——我方侧显示名 = config.displayName（缺省 'Atlas'，trim+截断 20）；
//   D5 撤销——UI 决策面加 revoked：approved → revoked 合法迁移、撤销后再评估
//   = drop（自动车道关闭）、RPC approvalDecide('revoked') 全链路可走。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AContactsService } = await import('../lib/index.js')
const { createApprovalEngine, APPROVAL_UI_DECISIONS } = await import('../lib/approval-engine.mjs')

const SBID_B = '01JZZZQ8V1WBKMA5W8TTTTTTTX'

let ORIG_USERPROFILE = null
let HOMES = []

beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'a2a-d45-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  return home
}

function ledgerPath() {
  return join(process.env.USERPROFILE, '.dsh', 'a2a-approvals.json')
}

function envOf(over = {}) {
  return {
    id: 'e1', threadId: 't-1', from: 'B', fromDeviceId: SBID_B,
    to: 'A', toDeviceId: 'dev-aaaaaaaaaaaaaaaaaaaaaaaa', subject: '帮我跑个基准', body: '请做一轮基准并回传。',
    ts: new Date().toISOString(), ...over,
  }
}

// ── D4 ───────────────────────────────────────────────────────────────────────

test('D4: uiConfig 读 config.displayName；缺省 对外智能体；trim + 20 字符截断', async () => {
  const svc = new A2AContactsService({ inject: () => {} }, { displayName: '北岸工作站' }, null)
  assert.deepEqual(await svc.uiConfig(), { displayName: '北岸工作站' })
  const def = new A2AContactsService({ inject: () => {} }, {}, null)
  assert.deepEqual(await def.uiConfig(), { displayName: '对外智能体' }, '缺省 对外智能体（旧配置无此 key）')
  const spaced = new A2AContactsService({ inject: () => {} }, { displayName: '  洋红色信使  ' }, null)
  assert.deepEqual(await spaced.uiConfig(), { displayName: '洋红色信使' }, 'trim 生效')
  const long = new A2AContactsService({ inject: () => {} }, { displayName: '一二三四五六七八九十一二三四五六七八九十一二三四五' }, null)
  assert.equal((await long.uiConfig()).displayName.length, 20, '超长截断 20 字符')
})

// ── D5 ───────────────────────────────────────────────────────────────────────

test('D5: UI 决策集含 revoked；approved → revoked 合法；撤销后再评估 = drop', () => {
  makeHome()
  assert.ok(APPROVAL_UI_DECISIONS.includes('revoked'), '决策集加 revoke（RPC 校验面同步放宽）')
  const eng = createApprovalEngine({})
  const { approvalId } = eng.evaluateInboundEnvelope(envOf({ high_risk_op: true }), { threadInitiator: 'peer' })
  assert.equal(eng.decide(approvalId, 'approved', { via: 'test' }).ok, true)
  const rv = eng.decide(approvalId, 'revoked', { via: 'test' })
  assert.equal(rv.ok, true, 'approved → revoked 既有合法迁移，UI 现在可达')
  assert.equal(rv.record.status, 'revoked')
  const v = eng.evaluateInboundEnvelope(envOf({ high_risk_op: true }), { threadInitiator: 'peer' })
  assert.equal(v.action, 'drop', '撤销过的请求不再进自动车道')
  const led = JSON.parse(readFileSync(ledgerPath(), 'utf8'))
  assert.equal(led.approvals[approvalId].status, 'revoked')
})

test('D5: pending → revoked 非法（撤销只对已批准卡有意义）', () => {
  makeHome()
  const eng = createApprovalEngine({})
  const { approvalId } = eng.evaluateInboundEnvelope(envOf({ high_risk_op: true }), { threadInitiator: 'peer' })
  const r = eng.decide(approvalId, 'revoked', { via: 'test' })
  assert.equal(r.ok, false)
  assert.match(r.reason, /cannot move/)
})
