// D4/D5（Rev.2.6 符合性审计）回归：
//   D4 uiConfig——我方侧显示名 = config.displayName（缺省 对外智能体，trim+截断 20）；
//   D5 撤销——UI 决策面加 revoked：approved → revoked 合法迁移、撤销后再评估
//   = drop（自动车道关闭）、RPC approvalDecide('revoked') 全链路可走。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AContactsService, A2AEdgeCollabPlugin } = await import('../lib/index.js')
const { createApprovalEngine, APPROVAL_UI_DECISIONS } = await import('../lib/approval-engine.mjs')

const SBID_B = '01JZZZQ8V1WBKMA5W8TTTTTTTX'

let ORIG_USERPROFILE = null
let HOMES = []

beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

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

// ── P0-2：配对卡决策路由失败必须向上传播且保留 pending ──────────────────────

test('P0-2: approvalDecide(pairing)——路由失败返回 ok:false 且卡保持 pending；成功才迁移', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  try {
    const card = plugin.approvals.createPairingCard({
      requestId: 'pair-x1', deviceId: SBID_B, displayName: 'B', fp: 'f'.repeat(32), purpose: '测试', caps: [],
    })
    assert.equal(card.ok, true)
    // ① edge 缺席（服务未起）：失败传播，不得假装成功
    plugin.edge = null
    const r1 = await svc.approvalDecide(card.approvalId, 'approved')
    assert.equal(r1.ok, false, 'edge 不可用 → 决策失败')
    assert.match(String(r1.reason), /edge services unavailable/)
    assert.equal(plugin.approvals.getApproval(card.approvalId)?.status, 'pending', '失败后卡保留 pending')
    // ② pairing 路由失败（pending 丢失/重启前旧缺陷形态）：同上
    plugin.edge = { pairingDecision: () => ({ ok: false, reason: "no pending pair request 'pair-x1'" }) }
    const r2 = await svc.approvalDecide(card.approvalId, 'approved')
    assert.equal(r2.ok, false)
    assert.match(String(r2.reason), /no pending pair request/)
    assert.equal(plugin.approvals.getApproval(card.approvalId)?.status, 'pending', '路由失败卡仍 pending（可重试）')
    // ③ 路由成功 → 状态迁移
    let routed = null
    plugin.edge = { pairingDecision: (rec, dec) => { routed = { rec, dec }; return { ok: true } } }
    const r3 = await svc.approvalDecide(card.approvalId, 'approved')
    assert.equal(r3.ok, true)
    assert.equal(r3.record.status, 'approved')
    assert.equal(routed?.rec?.type, 'pairing')
    assert.equal(routed?.dec, 'approved')
    assert.equal(plugin.approvals.getApproval(card.approvalId)?.status, 'approved')
  } finally { await plugin.stop() }
})

test('#12: pairing 已路由成功但卡迁移失败——卡保持 pending，重试走 pairing idempotent 后成功迁移', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  try {
    const card = plugin.approvals.createPairingCard({
      requestId: 'pair-crash-window', deviceId: SBID_B, displayName: 'B', fp: 'f'.repeat(32), purpose: '崩溃窗口', caps: [],
    })
    // 模拟：pairing 侧已写信任（idempotent 返回 ok），但 approvals.decide 首次写失败
    let routed = 0
    plugin.edge = { pairingDecision: () => { routed += 1; return routed === 1 ? { ok: true, approved: true } : { ok: true, approved: true, idempotent: true } } }
    const origDecide = plugin.approvals.decide
    let failOnce = true
    plugin.approvals.decide = (...args) => {
      if (failOnce) { failOnce = false; return { ok: false, reason: 'transient ui write failure' } }
      return origDecide(...args)
    }
    const r1 = await svc.approvalDecide(card.approvalId, 'approved')
    assert.equal(r1.ok, false, '迁移失败向上报错')
    assert.equal(plugin.approvals.getApproval(card.approvalId)?.status, 'pending', '卡保持 pending 可重试')
    const r2 = await svc.approvalDecide(card.approvalId, 'approved')
    assert.equal(r2.ok, true, '重试成功（pairing idempotent 不报 no pending）')
    assert.equal(r2.record.status, 'approved')
    assert.equal(plugin.approvals.getApproval(card.approvalId)?.status, 'approved')
    assert.equal(routed, 2)
  } finally { await plugin.stop() }
})
