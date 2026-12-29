// 发布终审修复回归（R15，2026-12-30）：
//   P1-1 静态防回归：test 源不得出现盘符绝对 workspaceRoot 字面量（全部用临时目录）；
//   P2-4 入站 120s 去重不参与 held/closed 卡：拒绝归档后同 thread/from/body 新文件名
//        120s 内重达 → 出新卡、不归档、held 不注入；批准后放行；
//   P2-5 merged dup 归档后移出 heldNames：nudge_skipped count 如实、首信仍 held 不注入。
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, A2AContactsService } = await import('../lib/index.js')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const HOMES = []
afterEach(() => {
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome(prefix = 'a2a-r15-') {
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
    edgeServices: false, selfName: 'A', displayName: '复验15-A',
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
  to: '复验15-A',
  toDeviceId: DEV_A,
  subject: '协作请求',
  body: '请处理该请求并回信',
  ts: new Date().toISOString(),
  ...over,
})

// ── P1-1 静态防回归 ─────────────────────────────────────────────────────────

test('R15 P1-1: test 源不得含盘符绝对 workspaceRoot 字面量/本机绝对路径（一律临时目录）', () => {
  const bad = []
  for (const f of readdirSync(HERE)) {
    if (!f.endsWith('.mjs')) continue
    const src = readFileSync(join(HERE, f), 'utf8')
    src.split('\n').forEach((line, i) => {
      const isComment = /^\s*\/\//.test(line)
      if (isComment) return
      if (/workspaceRoot\s*:\s*['"][A-Za-z]:[\\/]/.test(line)) bad.push(`${f}:${i + 1}: workspaceRoot 盘符绝对字面量`)
      if (/\.workspaceRoot\s*\?\?/.test(line) && /['"][A-Za-z]:[\\/]/.test(line)) bad.push(`${f}:${i + 1}: workspaceRoot 回退盘符绝对字面量`)
      if (/['"][A-Za-z]:[\\/](edge-|workbench|Software|Users[\\/]20664)/.test(line)) bad.push(`${f}:${i + 1}: 测试源码残留本机/edge 盘符路径`)
    })
  }
  assert.deepEqual(bad, [], '测试源码不得直写盘符绝对 workspaceRoot（应 join 临时 home）')
})

// ── P2-4 closed 卡重达不进 120s 入站去重窗 ──────────────────────────────────

test('R15 P2-4: 拒绝归档后同 thread/from/body 新文件 120s 内重达 → 出新卡、不归档、held 不注入', async () => {
  const { plugin, home, cfg } = makePlugin()
  const prompts = []
  stubSessions(plugin, prompts)
  const inbox = seedInbox(home, {
    'bb-rej1.json': envOf({ id: 'm-rej1', threadId: 't-rej', body: '请审批高危动作 X', high_risk_op: true }),
  })
  try {
    plugin.seenInbox = new Set()
    await plugin.pollInboxNudge()
    await sleep(40)
    const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
    let pending = plugin.approvals.listApprovals().pending
    assert.equal(pending.length, 1, '首信出卡')
    assert.equal(prompts.length, 0, 'held 不注入')
    const firstId = pending[0].approvalId
    const dec = await svc.approvalDecide(firstId, 'rejected')
    assert.equal(dec.ok, true)
    await sleep(60)
    assert.ok(existsSync(join(inbox, '.processed', 'bb-rej1.json')), '拒绝后原信归档')
    // 120s 窗内：同 thread+from+body，新文件名（新 envelopeId）重达
    writeFileSync(join(inbox, 'bb-rej2.json'), JSON.stringify(
      envOf({ id: 'm-rej2', threadId: 't-rej', body: '请审批高危动作 X', high_risk_op: true })
    ))
    await plugin.pollInboxNudge()
    await sleep(40)
    pending = plugin.approvals.listApprovals().pending
    assert.equal(pending.length, 1, 'closed 卡重达 → 重新出卡（不得被 120s 去重当重复信归档）')
    assert.notEqual(pending[0].approvalId, firstId, '新卡 approvalId 与原拒绝卡不同')
    assert.ok(existsSync(join(inbox, 'bb-rej2.json')), '新信留 inbox 等裁决（未被归档）')
    assert.ok(!existsSync(join(inbox, '.processed', 'bb-rej2.json')), '新信不得进 .processed')
    assert.equal(prompts.length, 0, '未批准新卡 → held 仍不注入')
    // 批准新卡 → 下一拍放行
    const dec2 = await svc.approvalDecide(pending[0].approvalId, 'approved')
    assert.equal(dec2.ok, true)
    const t0 = Date.now()
    while (Date.now() - t0 < 1_000 && prompts.length < 1) await sleep(25)
    assert.ok(prompts.length >= 1, '批准后新信放行 nudge')
    assert.match(JSON.stringify(prompts.map((p) => p.content)), /请审批高危动作 X/, '批准后正文进入 prompt')
  } finally { await plugin.stop() }
})

// ── P2-5 merged dup 归档后移出 heldNames ────────────────────────────────────

test('R15 P2-5: merged dup 归档后不计入 heldNames（nudge_skipped count 如实），首信 held 不注入', async () => {
  const { plugin, home, logDir } = makePlugin()
  const prompts = []
  stubSessions(plugin, prompts)
  const inbox = seedInbox(home, {
    'bb-mrg1.json': envOf({ id: 'm-mrg1', threadId: 't-mrg', body: '同一审批请求 M', high_risk_op: true }),
  })
  try {
    plugin.seenInbox = new Set()
    await plugin.pollInboxNudge()
    await sleep(40)
    let pending = plugin.approvals.listApprovals().pending
    assert.equal(pending.length, 1, '首信出 pending 卡')
    assert.ok(existsSync(join(inbox, 'bb-mrg1.json')), '首信留 inbox 等裁决')
    // 模拟 120s 签名窗已过/签名被淘汰（卡仍 pending）：让本拍仅评估新到的同逻辑信
    // （首信仍留 inbox 未归档，仅跳过本拍重评）→ 命中 engine 归并分支（merged dup 归档）
    plugin._inboundSigs.clear()
    plugin.seenInbox = new Set(['bb-mrg1.json'])
    writeFileSync(join(inbox, 'bb-mrg2.json'), JSON.stringify(
      envOf({ id: 'm-mrg2', threadId: 't-mrg', body: '同一审批请求 M', high_risk_op: true })
    ))
    await plugin.pollInboxNudge()
    await sleep(40)
    pending = plugin.approvals.listApprovals().pending
    assert.equal(pending.length, 1, '同逻辑信归并同一 pending 卡')
    assert.ok(existsSync(join(inbox, 'bb-mrg1.json')), '首信留 inbox 等裁决')
    assert.ok(existsSync(join(inbox, '.processed', 'bb-mrg2.json')), 'merged dup 即时归档')
    assert.ok(!existsSync(join(inbox, 'bb-mrg2.json')))
    assert.equal(prompts.length, 0, 'held 与 merged dup 均不注入')
    const ev = readEvents(logDir)
    assert.ok(ev.some((e) => e.code === 'envelope_settled' && e.reason === 'merged_duplicate'), 'merged dup 走归并归档路径')
    const skip = ev.filter((e) => e.code === 'nudge_skipped' && e.reason === 'pending_approval')
    assert.equal(skip.length, 1, '仅状态变化打一次 nudge_skipped')
    assert.equal(skip[0].count, 1, 'merged dup 归档后不计 held count（旧实现偏大=2）')
    assert.deepEqual(skip[0].envelopeIds, ['bb-mrg1.json'], 'held 集合仅剩未归档首信')
    // 再跑一拍（held 仍 pending）不重复出卡/不注入/不归档首信
    await plugin.pollInboxNudge()
    await sleep(30)
    assert.equal(plugin.approvals.listApprovals().pending.length, 1, '多拍幂等：仍一张 pending 卡')
    assert.ok(existsSync(join(inbox, 'bb-mrg1.json')), '首信仍未归档')
    assert.equal(prompts.length, 0, '多拍仍不注入')
  } finally { await plugin.stop() }
})
