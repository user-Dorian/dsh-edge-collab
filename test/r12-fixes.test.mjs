// R12 验收修复回归（2026-12-30）：
//   F1  零联系人问答误判幻觉——条件/将来句 + 「联系人/联系人簿」名物不触发 claimed；
//   B6  quiet_close 自适应生命周期节拍——活跃线程短拍收口、空闲回退 20s；
//   401/403 终态——撤销后探针停止重试/清 outbox/同步标记 revoked，5xx 仍重试。
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const { A2AEdgeCollabPlugin } = await import('../lib/index.js')
const { createEdgeServices } = await import('../lib/edge-services.mjs')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const HOMES = []
afterEach(() => {
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome(prefix = 'a2a-r12-') {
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
    edgeServices: false, selfName: 'A', displayName: '复验12-A',
    workspaceRoot: join(home, 'ws'), logLevel: 'debug', approvalGate: 'off', ...extra,
  }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  return { plugin, home, cfg, logDir: join(home, '.dsh', 'a2a-logs') }
}

// ── F1：r12 零联系人原回答文本不得误判 claimed / 注入纠正 ─────────────────────

const R12_ZERO_CONTACT_ANSWER = `当前联系人：无。

我刚刚用只读工具刷新了联系人簿，返回结果是空列表；运行时上下文也显示，本设备（显示名“复验12-A”）目前没有任何已配对联系人，因此暂时没有可以协作的智能体。

如何发现并配对：

我这边没有主动搜索或发起配对的能力，也没有“发现附近智能体”的工具，因此不能直接替你去搜索联系人。配对该走本机 GUI 中资源中心的「发现配对」流程：

在资源中心找到发现与配对入口，查看可发现的附近或局域网智能体；
选中目标设备发起配对，通常会生成配对请求，双方设备确认后即建立配对关系；
配对成功后，该设备会出现在我的联系人簿中，我可以按名称用 a2a_send 给它发协作任务，对方也能主动给我来信。

补充两点说明：

具体入口位置和按钮文案以你这台设备上的资源中心界面为准；我只能确认本机存在这套发现配对流程，无法凭空描述具体界面细节。
配对是双向的，对方也要确认；只靠单方操作不会产生联系人。

配对完成后，你回来说一声“再查一下联系人”，我会重新使用只读工具拉取最新清单并如实告诉你。`

test('F1: 零联系人问答（r12 原文）零 a2a_block_missing warn / 零 hallucination guard', async () => {
  const { plugin, logDir } = makePlugin()
  const prompts = []
  plugin.edgeSessionId = 'session-pinned'
  plugin.sessionController = {
    list: async () => ({ items: [] }),
    create: async () => ({ sessionId: 'session-new' }),
    rename: async () => ({}),
    prompt: async (req) => { prompts.push(req); return { accepted: true } },
    inspect: async () => ({ events: [] }),
  }
  try {
    const res = await plugin.dispatchFromBlock(R12_ZERO_CONTACT_ANSWER, 'session-pinned', { rpcId: 'r12-f1', trigger: 'user-pinned' })
    await sleep(40)
    assert.equal(res.claimed, false, '条件/将来句不得判 claimed')
    const ev = readEvents(logDir)
    assert.equal(
      ev.filter((e) => e.code === 'a2a_block_missing' && e.level === 'warn').length, 0,
      '零联系人问答不得产生 a2a_block_missing warn',
    )
    assert.equal(ev.filter((e) => e.code === 'a2a_hallucination_guard').length, 0, '不触发幻觉纠正 guard')
    assert.equal(prompts.length, 0, '不注入纠正回合')
    const miss = ev.find((e) => e.code === 'a2a_block_missing' && e.rpcId === 'r12-f1')
    assert.ok(miss && miss.claimed === false, '缺块事件仍记录但 claimed=false')
    assert.equal(miss.level, 'debug', '非声称缺块降 debug')
  } finally { await plugin.stop() }
})

test('F1: 真声称已发送仍触发 claimed + guard（防过度放宽）', async () => {
  const { plugin, logDir } = makePlugin()
  const prompts = []
  plugin.edgeSessionId = 'session-pinned'
  plugin.sessionController = {
    list: async () => ({ items: [] }),
    create: async () => ({ sessionId: 'session-new' }),
    rename: async () => ({}),
    prompt: async (req) => { prompts.push(req); return { accepted: true } },
    inspect: async () => ({ events: [] }),
  }
  try {
    await plugin.dispatchFromBlock('好的，我已经把任务发给对外智能体-B 了。', 'session-pinned', { rpcId: 'r12-f1-true', trigger: 'user-pinned' })
    await sleep(40)
    const ev = readEvents(logDir)
    assert.ok(ev.some((e) => e.code === 'a2a_block_missing' && e.rpcId === 'r12-f1-true' && e.claimed === true && e.level === 'warn'), '真声称仍 warn')
    assert.ok(ev.some((e) => e.code === 'a2a_hallucination_guard' && e.rpcId === 'r12-f1-true'), '真声称仍触发 guard')
    assert.equal(prompts.length, 1, '注入纠正 prompt')
  } finally { await plugin.stop() }
})

// ── B6：quietClose 自适应轮询节拍 ────────────────────────────────────────────

test('B6: 生命周期轮询——无 open 线程 20s 空闲拍；有 open 线程短拍（≤half quietCloseMs）并在窗口后收口', async () => {
  const { plugin, home, logDir } = makePlugin({ quietCloseMs: 1_000 })
  try {
    // 无 open 线程：空闲 20s
    assert.equal(plugin._lifecyclePollDelay(), 20_000, '空闲线程回退 20s')
    // 写入已静默 2s 的 open 线程（超过 quietCloseMs=1000）
    const past = new Date(Date.now() - 2_000).toISOString()
    writeFileSync(join(home, '.dsh', 'a2a-threads.json'), JSON.stringify({
      schemaVer: 2,
      threads: {
        't-quiet': {
          state: 'open', initiator: 'peer', peerDeviceId: DEV_B, peerName: '对外智能体-B',
          taskStartedAt: past, lastActivityAt: past, updatedAt: past,
        },
      },
    }))
    const delay = plugin._lifecyclePollDelay()
    assert.ok(delay <= 500, `有 open 线程短拍 ≤half quietCloseMs=500ms（实际 ${delay}ms）`)
    assert.equal(delay, 500, 'quietCloseMs=1000 → half=500ms')
    // 触发活跃 kick（初始计时器是 20s 空闲拍）→ 短拍在 ~500ms 内收口
    plugin._kickLifecyclePoll()
    const t0 = Date.now()
    let raw = null
    while (Date.now() - t0 < 1_500) {
      raw = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-threads.json'), 'utf8')).threads['t-quiet']
      if (raw?.state === 'done') break
      await sleep(100)
    }
    assert.equal(raw?.state, 'done', 'adaptive lifetime poll closes quiet thread within quietCloseMs+~1s')
    assert.equal(raw?.closedReasonCode, 'quiet_close')
    const ev = readEvents(logDir)
    assert.ok(ev.some((e) => e.code === 'thread_done' && e.reasonCode === 'quiet_close'), '记 thread_done quiet_close')
    // 线程收口后回退空闲 20s 拍
    assert.equal(plugin._lifecyclePollDelay(), 20_000, '收口后回退 20s')
  } finally { await plugin.stop() }
})

// ── 401/403 终态停投 + 清 outbox + 同步 revoked；5xx 仍重试 ───────────────────

function makeOutboxEdge() {
  const home = makeHome('a2a-r12-edge-')
  const outbox = [
    { name: 'B-1.json', envelope: { id: 'env-1', threadId: 't-1', toDeviceId: DEV_B, fromDeviceId: DEV_A, body: 'x', ts: new Date().toISOString() } },
    { name: 'B-2.json', envelope: { id: 'env-2', threadId: 't-1', toDeviceId: DEV_B, fromDeviceId: DEV_A, body: 'y', ts: new Date().toISOString() } },
  ]
  const delivered = []
  const events = []
  const io = {
    home: () => home,
    selfDeviceId: () => DEV_A,
    displayName: () => 'A',
    seedContact: () => {},
    readEnvelope: null,
    envelopeDirs: () => [],
    writeInboundEnvelope: () => {},
    onInboundActivity: () => {},
    listOutbox: () => outbox.map((x) => ({ name: x.name, envelope: x.envelope })),
    removeOutbox: (name) => { const i = outbox.findIndex((x) => x.name === name); if (i < 0) return false; outbox.splice(i, 1); return true },
    onDelivered: (env) => {
      delivered.push(env.id)
      const i = outbox.findIndex((x) => x.envelope.id === env.id)
      if (i >= 0) outbox.splice(i, 1)
    },
    lastActivityOf: () => null,
    deliveredMarks: () => ({}),
  }
  const log = { event: (level, code, fields) => events.push({ level, code, ...fields }) }
  const edge = createEdgeServices({ selfName: 'A', pluginVer: '0.1.0', dataDir: join(home, '.dsh', 'edge'), log, p3: { flushIntervalMs: 500 } }, io)
  return { edge, home, outbox, delivered, events }
}

test('REVOKE-401: 对端 401 终态——停重试、清 outbox、本侧标记 revoked，后续 flush 不再尝试', async () => {
  const { edge, outbox, delivered, events } = makeOutboxEdge()
  let trust = 'authorized'
  const revoked = []
  let attempts = 0
  try {
    edge.pairing.getTrust = () => trust
    edge.pairing.credentialFor = () => 'cred'
    edge.pairing.revoke = (id) => { revoked.push(id); trust = 'revoked'; return { ok: true } }
    edge.dataplane.sendEnvelope = async () => { attempts += 1; return { ok: false, status: 401, retryable: false, reason: 'peer 401: {"error":"missing or invalid credential header"}' } }
    await edge.flushOutbox()
    assert.equal(attempts, 1, '401 终态仅尝试一次（不逐个/不周期重试）')
    assert.deepEqual(revoked, [DEV_B], '本侧同步标记 revoked')
    assert.equal(outbox.length, 0, '该 peer 的 outbox 全部清空')
    assert.equal(delivered.length, 0, '不伪造 delivered')
    const rej = events.filter((e) => e.code === 'dispatch_rejected')
    assert.equal(rej.length, 1, '记一条 dispatch_rejected 终态事件')
    assert.equal(rej[0].level, 'warn')
    assert.equal(rej[0].httpStatus, 401)
    assert.equal(rej[0].retryable, false)
    assert.equal(rej[0].revoked, true)
    assert.equal(events.filter((e) => e.code === 'dispatch_failed').length, 0, '不再记 dispatch_failed 周期告警')
    // 再次 flush：trust 已 revoked，零尝试；（trust-revoked 分支按设计 debug/purge）
    await edge.flushOutbox()
    assert.equal(attempts, 1, '后续 flush 不得再向该 peer 发请求')
    assert.equal(events.filter((e) => e.code === 'dispatch_rejected').length, 1, '告警不累积')
  } finally { edge.stop() }
})

test('REVOKE-5xx: 5xx 仍保持可重试（不误判终态）', async () => {
  const { edge, outbox, delivered, events } = makeOutboxEdge()
  let attempts = 0
  try {
    edge.pairing.getTrust = () => 'authorized'
    edge.pairing.credentialFor = () => 'cred'
    edge.pairing.revoke = () => { throw new Error('must not revoke on 5xx') }
    edge.dataplane.sendEnvelope = async (toId, msg) => {
      attempts += 1
      if (attempts <= 2) return { ok: false, status: 503, retryable: true, reason: 'peer 503' }
      return { ok: true, status: 200 }
    }
    await edge.flushOutbox()
    assert.equal(attempts, 2, '5xx 保留重试（两封各尝试）')
    assert.equal(outbox.length, 2, '5xx 不清 outbox')
    assert.equal(events.filter((e) => e.code === 'dispatch_rejected').length, 0, '5xx 不判终态')
    assert.equal(events.filter((e) => e.code === 'dispatch_failed' && e.level === 'warn').length >= 1, true, '5xx 记 dispatch_failed')
    // 第二封 503，再 flush 成功清两封
    edge.dataplane.sendEnvelope = async () => ({ ok: true, status: 200 })
    await edge.flushOutbox()
    assert.equal(outbox.length, 0, '成功受理后清 outbox')
    assert.deepEqual(delivered.sort(), ['env-1', 'env-2'])
  } finally { edge.stop() }
})
