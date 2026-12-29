// R16 修复回归（2026-12-30 r16 run1）：
//   quietCloseCheck 增加 outbox 未决门禁——queued_local 后 outbox 仍有该线程待发
//   信封（未 ack/未终态/未过期）时不得 quiet_close；flush+ack 清 outbox 后按
//   quietCloseMs 正常收口 done；outbox 过期/被清/他线程/无 outbox 均不回归。
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register, syncBuiltinESMExports } from 'node:module'
import fs from 'node:fs'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin } = await import('../lib/index.js')
const { quietCloseCheck } = await import('../lib/lifecycle.mjs')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const HOMES = []
afterEach(() => {
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome(prefix = 'a2a-r16-') {
  const home = mkdtempSync(join(tmpdir(), prefix))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  return home
}
function d(file) { return join(process.env.USERPROFILE, '.dsh', file) }
function outboxDir() { return d(join('a2a-data', 'outbox')) }
function jsonIn(dir) {
  const out = {}
  let names = []
  try { names = readdirSync(dir) } catch { return out }
  for (const n of names) {
    if (!n.endsWith('.json') || n.startsWith('.')) continue
    try { out[n] = JSON.parse(readFileSync(join(dir, n), 'utf8')) } catch { /* skip */ }
  }
  return out
}
function threadsLedger() {
  try { return JSON.parse(readFileSync(d('a2a-threads.json'), 'utf8')) } catch { return null }
}

test('R16 unit: quietCloseCheck pendingOutboundCount>0 禁止静默收口；0/缺省不回归', () => {
  const base = Date.parse('2026-12-29T00:00:00.000Z')
  const e = { state: 'open', lastActivityAt: new Date(base).toISOString(), taskStartedAt: new Date(base).toISOString(), outstanding: null }
  const at = base + 10_000
  assert.equal(quietCloseCheck(e, at, { quietCloseMs: 2_000, pendingOutboundCount: 1 }).close, false, 'outbox 仍有未决待发 → 不得 quiet_close')
  assert.equal(quietCloseCheck(e, at, { quietCloseMs: 2_000, pendingOutboundCount: 2 }).close, false, '多条未决同样挡住')
  assert.equal(quietCloseCheck(e, at, { quietCloseMs: 2_000, pendingOutboundCount: 0 }).close, true, 'outbox 清空后按静默窗收口')
  assert.equal(quietCloseCheck(e, at, { quietCloseMs: 2_000 }).close, true, '未传 pendingOutboundCount 行为不回归')
  assert.equal(quietCloseCheck(e, base + 999, { quietCloseMs: 2_000, pendingOutboundCount: 0 }).close, false, '静默窗内仍不收口')
})

test('R16 race: quietCloseMs=2000 + 默认 flush=3000ms——queued_local 不提前收口，flush+ack 后按静默窗 done', async () => {
  const home = makeHome()
  const cfg = {
    edgeServices: false, selfName: '复验16-B', displayName: '复验16-B',
    workspaceRoot: join(home, 'ws'), approvalGate: 'off', quietCloseMs: 2_000,
    // 不设 flushIntervalMs：edge-services 默认 Math.max(1000, 3000) = 3000ms
  }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  try {
    writeFileSync(d('a2a-contacts.json'), JSON.stringify({ schemaVer: 1, contacts: {
      [DEV_B]: { deviceId: DEV_B, displayName: '复验16-A', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    } }), 'utf8')
    const oldIso = new Date(Date.now() - 140_000).toISOString()
    writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads: {
      't-r16': {
        sessionId: 'session-R16', state: 'open', initiator: 'peer', origin: 'peer-initiated',
        peerDeviceId: DEV_B, peerName: '复验16-A', taskStartedAt: oldIso, lastActivityAt: oldIso,
        outstanding: null, rounds: 1, updatedAt: oldIso,
      },
    } }, null, 2))
    plugin._inflight.clear()
    // peer-initiated 应答：queued_local 写 outbox + settleResponderEntry 刷新 lastActivityAt
    const r = await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"复验16-A","a2a_body":"应答回复：结果在此"}\n```', 'session-R16')
    assert.equal(r.ok, true)
    const row = threadsLedger().threads['t-r16']
    assert.equal(row.outstanding, null, 'peer-initiated 回信不挂 outstanding')
    const queued = jsonIn(outboxDir())
    assert.equal(Object.keys(queued).length, 1, 'queued_local 留下 outbox 待发信封')
    const base = Date.parse(row.lastActivityAt)
    assert.ok(Number.isFinite(base), 'lastActivityAt 可解析')
    // 2.16s：已过 quietCloseMs=2000 但早于默认 flush 3000ms → outbox 未决挡住收口
    let res = await plugin.pollThreadLifecycle(base + 2_160)
    assert.equal(res.closed, 0, 'outbox 未决期间不得 quiet_close（r16 run1 缺陷）')
    assert.equal(threadsLedger().threads['t-r16'].state, 'open')
    assert.equal(Object.keys(jsonIn(outboxDir())).length, 1, 'outbox 未 ack 前保留')
    // 模拟默认 3000ms flush → peer_ack → markOutboundDelivered 清 outbox
    for (const [name, env] of Object.entries(queued)) plugin.markOutboundDelivered(env, name)
    assert.equal(Object.keys(jsonIn(outboxDir())).length, 0, 'ack 后 outbox 清空')
    // 3.1s（flush+ack 后）：静默窗已过 → 正常 quiet_close done
    res = await plugin.pollThreadLifecycle(base + 3_100)
    assert.equal(res.closed, 1, 'outbox 清空后按 quiet 正常收口')
    const done = threadsLedger().threads['t-r16']
    assert.equal(done.state, 'done')
    assert.equal(done.closedReasonCode, 'quiet_close')
    assert.match(String(done.closedReason), /回执即收尾/)
  } finally {
    await sleep(10)
    await plugin.stop()
  }
})

test('R16 outbox: 过期/被清/他线程不永久阻塞；无 outbox 静默收口不回归', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off', quietCloseMs: 2_000 }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const base = Date.now()
  const oldIso = new Date(base - 140_000).toISOString() // > quietCloseMs 且 < 默认 10min TTL
  const putThread = (key) => {
    const doc = threadsLedger() ?? { schemaVer: 2, threads: {} }
    doc.threads[key] = {
      state: 'open', initiator: 'peer', peerDeviceId: DEV_B, peerName: 'B',
      taskStartedAt: oldIso, lastActivityAt: oldIso, outstanding: null, rounds: 0, updatedAt: oldIso,
    }
    writeFileSync(d('a2a-threads.json'), JSON.stringify(doc, null, 2))
  }
  const putOutbox = (name, env) => {
    mkdirSync(outboxDir(), { recursive: true })
    writeFileSync(join(outboxDir(), name), JSON.stringify(env))
  }
  try {
    // ① outbox 条目超 outboxTtlMs（默认 24h）→ 视为过期，不阻塞静默收口
    putThread('t-r16-exp')
    putOutbox('B-exp.json', {
      id: 'm-exp', threadId: 't-r16-exp', from: 'A', fromDeviceId: DEV_A, to: 'B', toDeviceId: DEV_B,
      subject: 's', body: 'old', ts: new Date(base - 25 * 3600_000).toISOString(),
    })
    let res = await plugin.pollThreadLifecycle(base)
    assert.equal(res.closed, 1, 'outbox 过期条目不永久阻塞 quiet_close')
    assert.equal(threadsLedger().threads['t-r16-exp'].state, 'done')
    for (const n of readdirSync(outboxDir())) { if (n === 'B-exp.json') unlinkSync(join(outboxDir(), n)) }

    // ② outbox 仍有未过期条目 → 挡住；被清（ack/撤销 purge）后立即按静默窗收口
    putThread('t-r16-clr')
    const pendingEnv = {
      id: 'm-clr', threadId: 't-r16-clr', from: 'A', fromDeviceId: DEV_A, to: 'B', toDeviceId: DEV_B,
      subject: 's', body: 'pending', ts: new Date(base).toISOString(),
    }
    putOutbox('B-clr.json', pendingEnv)
    res = await plugin.pollThreadLifecycle(base)
    assert.equal(res.closed, 0, '未过期 outbox 待发挡住 quiet_close')
    assert.equal(threadsLedger().threads['t-r16-clr'].state, 'open')
    unlinkSync(join(outboxDir(), 'B-clr.json'))
    res = await plugin.pollThreadLifecycle(base)
    assert.equal(res.closed, 1, 'outbox 被清理后正常收口')
    assert.equal(threadsLedger().threads['t-r16-clr'].state, 'done')

    // ③ 空 threadId 旧信封按 id=threadKey 归属，仍挡住
    putThread('m-legacy-thread')
    putOutbox('B-legacy.json', {
      id: 'm-legacy-thread', threadId: '', from: 'A', fromDeviceId: DEV_A, to: 'B', toDeviceId: DEV_B,
      subject: 's', body: 'legacy', ts: new Date(base).toISOString(),
    })
    res = await plugin.pollThreadLifecycle(base)
    assert.equal(res.closed, 0, '空 threadId 旧信封按 id 归属也挡住')
    unlinkSync(join(outboxDir(), 'B-legacy.json'))
    res = await plugin.pollThreadLifecycle(base)
    assert.equal(res.closed, 1, '旧信封被清后正常收口')
    assert.equal(threadsLedger().threads['m-legacy-thread'].state, 'done')

    // ④ 他线程 outbox 不阻塞本线程
    putThread('t-r16-other')
    putOutbox('B-other.json', {
      id: 'm-other', threadId: 't-different', from: 'A', fromDeviceId: DEV_A, to: 'B', toDeviceId: DEV_B,
      subject: 's', body: 'other', ts: new Date(base).toISOString(),
    })
    res = await plugin.pollThreadLifecycle(base)
    assert.equal(res.closed, 1, '他线程 outbox 不影响本线程收口')
    assert.equal(threadsLedger().threads['t-r16-other'].state, 'done')
    unlinkSync(join(outboxDir(), 'B-other.json'))

    // ⑤ 无 outbox → 静默收口行为不回归
    putThread('t-r16-plain')
    res = await plugin.pollThreadLifecycle(base)
    assert.equal(res.closed, 1, '无 outbox 静默收口不回归')
    assert.equal(threadsLedger().threads['t-r16-plain'].state, 'done')
    assert.equal(threadsLedger().threads['t-r16-plain'].closedReasonCode, 'quiet_close')
  } finally {
    await plugin.stop()
  }
})

// R16 终审 P2 覆盖：窄口径逐条断言（标注/撤销/坏目录/TTL=0/p3 配置一致）。
test('R16 outbox narrow: [a2a-terminal] 标注不计；revoked 不计；损坏/缺失/非目录 outbox fail-open', async () => {
  const home = makeHome()
  const base = Date.now()
  const oldIso = new Date(base - 140_000).toISOString()
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', quietCloseMs: 2_000 }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const putThread = (key) => {
    const doc = threadsLedger() ?? { schemaVer: 2, threads: {} }
    doc.threads[key] = {
      state: 'open', initiator: 'peer', peerDeviceId: DEV_B, peerName: 'B',
      taskStartedAt: oldIso, lastActivityAt: oldIso, outstanding: null, rounds: 0, updatedAt: oldIso,
    }
    writeFileSync(d('a2a-threads.json'), JSON.stringify(doc, null, 2))
  }
  const putOutboxRaw = (name, raw) => {
    mkdirSync(outboxDir(), { recursive: true })
    writeFileSync(join(outboxDir(), name), raw)
  }
  try {
    // ① [a2a-terminal] 终态标注信封不挡静默收口（控制面信号，非待发内容）
    putThread('t-r16-ann')
    putOutboxRaw('B-ann.json', JSON.stringify({
      id: 'm-ann', threadId: 't-r16-ann', from: 'A', fromDeviceId: DEV_A, to: 'B', toDeviceId: DEV_B,
      subject: 's', body: '[a2a-terminal] state=done', ts: new Date(base).toISOString(),
    }))
    let res = await plugin.pollThreadLifecycle(base)
    assert.equal(res.closed, 1, '[a2a-terminal] 标注不计入未决')
    assert.equal(threadsLedger().threads['t-r16-ann'].state, 'done')
    unlinkSync(join(outboxDir(), 'B-ann.json'))

    // ② 对端信任 revoked 的 outbox 信封属死信，不计（edge flush 会 purge）
    putThread('t-r16-rev')
    putOutboxRaw('B-rev.json', JSON.stringify({
      id: 'm-rev', threadId: 't-r16-rev', from: 'A', fromDeviceId: DEV_A, to: 'B', toDeviceId: DEV_B,
      subject: 's', body: 'dead', ts: new Date(base).toISOString(),
    }))
    plugin.edge = { pairing: { getTrust: (id) => (String(id) === DEV_B ? 'revoked' : 'authorized') } }
    res = await plugin.pollThreadLifecycle(base)
    assert.equal(res.closed, 1, 'revoked 信封信封不计入未决')
    assert.equal(threadsLedger().threads['t-r16-rev'].state, 'done')
    plugin.edge = null
    unlinkSync(join(outboxDir(), 'B-rev.json'))

    // ③ 损坏信封 JSON 忽略且不抛
    putThread('t-r16-corrupt')
    putOutboxRaw('B-corrupt.json', '{not valid json')
    res = await plugin.pollThreadLifecycle(base)
    assert.equal(res.closed, 1, '损坏信封忽略（fail-open）不阻塞收口')
    assert.equal(threadsLedger().threads['t-r16-corrupt'].state, 'done')
    unlinkSync(join(outboxDir(), 'B-corrupt.json'))

    // ④ outbox 移除（缺失）已由既有用例覆盖；outbox 路径非目录 → fail-open 不抛
    putThread('t-r16-notdir')
    rmSync(outboxDir(), { recursive: true, force: true })
    writeFileSync(outboxDir(), 'not a directory')
    res = await plugin.pollThreadLifecycle(base)
    assert.equal(res.closed, 1, 'outbox 非目录 fail-open 视作空')
    assert.equal(threadsLedger().threads['t-r16-notdir'].state, 'done')
  } finally {
    await sleep(10)
    await plugin.stop()
  }
})

test('R16 outbox TTL: outboxTtlMs=0 禁用过期（与 edge-services 同口径）；p3.outboxTtlMs 口径统一', async () => {
  const home = makeHome()
  const base = Date.now()
  const oldIso = new Date(base - 140_000).toISOString()
  const cfg = {
    edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off',
    quietCloseMs: 2_000, outboxTtlMs: 0,
  }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const putThread = (key) => {
    const doc = threadsLedger() ?? { schemaVer: 2, threads: {} }
    doc.threads[key] = {
      state: 'open', initiator: 'peer', peerDeviceId: DEV_B, peerName: 'B',
      taskStartedAt: oldIso, lastActivityAt: oldIso, outstanding: null, rounds: 0, updatedAt: oldIso,
    }
    writeFileSync(d('a2a-threads.json'), JSON.stringify(doc, null, 2))
  }
  try {
    // ① outboxTtlMs=0：25h 旧信封仍不算过期 → 挡住收口
    putThread('t-r16-ttl0')
    mkdirSync(outboxDir(), { recursive: true })
    writeFileSync(join(outboxDir(), 'B-ttl0.json'), JSON.stringify({
      id: 'm-ttl0', threadId: 't-r16-ttl0', from: 'A', fromDeviceId: DEV_A, to: 'B', toDeviceId: DEV_B,
      subject: 's', body: 'very old', ts: new Date(base - 25 * 3600_000).toISOString(),
    }))
    let res = await plugin.pollThreadLifecycle(base)
    assert.equal(res.closed, 0, 'outboxTtlMs=0 禁用过期 → 旧信封仍挡住 quiet_close')
    assert.equal(threadsLedger().threads['t-r16-ttl0'].state, 'open')
    unlinkSync(join(outboxDir(), 'B-ttl0.json'))
    res = await plugin.pollThreadLifecycle(base)
    assert.equal(res.closed, 1, '清掉后正常收口')
  } finally {
    await sleep(10)
    await plugin.stop()
  }

  // ② 只配 cfg.p3.outboxTtlMs：静默门禁与 edge flush 同口径（都按 1s 过期）
  const home2 = makeHome('a2a-r16-p3-')
  const cfg2 = {
    selfName: 'A', workspaceRoot: join(home2, 'ws'), approvalGate: 'off', quietCloseMs: 2_000,
    p3: { outboxTtlMs: 1_000 },
  }
  const plugin2 = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg2)
  const base2 = Date.now()
  const oldIso2 = new Date(base2 - 140_000).toISOString()
  try {
    const doc = { schemaVer: 2, threads: { 't-r16-p3': {
      state: 'open', initiator: 'peer', peerDeviceId: DEV_B, peerName: 'B',
      taskStartedAt: oldIso2, lastActivityAt: oldIso2, outstanding: null, rounds: 0, updatedAt: oldIso2,
    } } }
    writeFileSync(d('a2a-threads.json'), JSON.stringify(doc, null, 2))
    mkdirSync(outboxDir(), { recursive: true })
    writeFileSync(join(outboxDir(), 'B-p3-old.json'), JSON.stringify({
      id: 'm-p3-old', threadId: 't-r16-p3', from: 'A', fromDeviceId: DEV_A, to: 'B', toDeviceId: DEV_B,
      subject: 's', body: 'old 5s', ts: new Date(base2 - 5_000).toISOString(),
    }))
    assert.ok(plugin2.edge, 'edge services 可用（构造成功）')
    // 门禁：p3 的 1s TTL 视 5s 旧信封为过期 → 放行 quiet_close
    const res = await plugin2.pollThreadLifecycle(base2)
    assert.equal(res.closed, 1, 'p3.outboxTtlMs 门禁按 1s TTL 视旧信封过期')
    // flush：同一 p3 TTL 下旧信封被清理（布线未丢 p3 口径）
    writeFileSync(join(outboxDir(), 'B-p3-flush-old.json'), JSON.stringify({
      id: 'm-p3-flush-old', threadId: 't-other', from: 'A', fromDeviceId: DEV_A, to: 'B', toDeviceId: DEV_B,
      subject: 's', body: 'old 5s', ts: new Date(base2 - 5_000).toISOString(),
    }))
    writeFileSync(join(outboxDir(), 'B-p3-flush-new.json'), JSON.stringify({
      id: 'm-p3-flush-new', threadId: 't-other', from: 'A', fromDeviceId: DEV_A, to: 'B', toDeviceId: DEV_B,
      subject: 's', body: 'fresh', ts: new Date(base2).toISOString(),
    }))
    await plugin2.edge.flushOutbox()
    const left = readdirSync(outboxDir())
    assert.equal(left.includes('B-p3-flush-old.json'), false, 'p3.outboxTtlMs 透传到 edge flush：旧信封被清')
    assert.equal(left.includes('B-p3-flush-new.json'), true, '未过期信封保留')
  } finally {
    await sleep(10)
    await plugin2.stop()
  }
})

test('R16 perf: 多线程多信封每拍只扫一次 outbox；trust 每唯一 toDeviceId 只查一次', async () => {
  const home = makeHome()
  const base = Date.now()
  const oldIso = new Date(base - 140_000).toISOString()
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', quietCloseMs: 2_000 }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const threads = { schemaVer: 2, threads: {} }
  const T = 4
  const PER = 8
  for (let i = 0; i < T; i += 1) {
    threads.threads[`t-perf-${i}`] = {
      state: 'open', initiator: 'peer', peerDeviceId: DEV_B, peerName: 'B',
      taskStartedAt: oldIso, lastActivityAt: oldIso, outstanding: null, rounds: 0, updatedAt: oldIso,
    }
  }
  let trustCalls = 0
  let listCalls = 0
  let readCalls = 0
  const target = outboxDir()
  const origReaddir = fs.readdirSync
  const origReadFile = fs.readFileSync
  try {
    writeFileSync(d('a2a-threads.json'), JSON.stringify(threads, null, 2))
    mkdirSync(target, { recursive: true })
    for (let i = 0; i < T; i += 1) {
      for (let j = 0; j < PER; j += 1) {
        writeFileSync(join(target, `B-perf-${i}-${j}.json`), JSON.stringify({
          id: `m-perf-${i}-${j}`, threadId: `t-perf-${i}`, from: 'A', fromDeviceId: DEV_A,
          to: 'B', toDeviceId: DEV_B, subject: 's', body: 'pending', ts: new Date(base).toISOString(),
        }))
      }
    }
    plugin.edge = { pairing: { getTrust: (id) => { trustCalls += 1; return 'authorized' } } }
    fs.readdirSync = function (p, ...args) {
      if (String(p) === target) listCalls += 1
      return origReaddir.call(this, p, ...args)
    }
    fs.readFileSync = function (p, ...args) {
      if (String(p).startsWith(target)) readCalls += 1
      return origReadFile.call(this, p, ...args)
    }
    syncBuiltinESMExports()
    try {
      const res = await plugin.pollThreadLifecycle(base)
      assert.equal(res.closed, 0, '未决 outbox 挡住所有线程 quiet_close')
      assert.equal(listCalls, 1, `每拍只 listBox outbox 一次（实际 ${listCalls}，旧实现=${T}）`)
      assert.equal(readCalls, T * PER, `每信封只读一次（实际 ${readCalls}，旧实现=${T * T * PER}）`)
      assert.equal(trustCalls, 1, `唯一 toDeviceId 只查一次 trust（实际 ${trustCalls}，旧实现=${T * PER}）`)
    } finally {
      fs.readdirSync = origReaddir
      fs.readFileSync = origReadFile
      syncBuiltinESMExports()
    }
    assert.equal(plugin._pendingOutboxCountForThread('t-perf-0', base), PER, '单线程计数口径保留')
    assert.equal(plugin._pendingOutboxCountForThread('t-missing', base), 0, '无命中返回 0')
  } finally {
    fs.readdirSync = origReaddir
    fs.readFileSync = origReadFile
    syncBuiltinESMExports()
    await sleep(10)
    await plugin.stop()
  }
})
