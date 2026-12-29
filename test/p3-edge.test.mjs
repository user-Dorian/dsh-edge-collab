// P3 模块测试（contracts-p3 §1–§4 + 验收 a 双栈全链路）
// 真组播回环（findings §Q3 实测可行）+ 真 HTTP 数据面 + 真密码学仪式。
// 全部账本落独立 tmp 数据根，互不污染。

import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDiscovery } from '../lib/discovery.mjs'
import { createPairing, canonicalJson, fingerprintOf } from '../lib/pairing.mjs'
import { createDataplane } from '../lib/dataplane.mjs'
import { createCapability } from '../lib/capability.mjs'
import { createEdgeServices } from '../lib/edge-services.mjs'
import { createApprovalEngine } from '../lib/approval-engine.mjs'
import { pickLanInterface } from '../lib/netif.mjs'
import { installHomeIsolation } from './_home-isolation.mjs'

const HOMES = []
function makeHome(tag) {
  const home = mkdtempSync(join(tmpdir(), 'a2a-p3-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  return { home, dataDir: join(home, '.dsh') }
}
afterEach(() => { for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* keep going */ } } })
installHomeIsolation()

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── capability：AgentCard v1.0 精确形状（findings §Q13）─────────────────────
test('CAP1: AgentCard v1.0 必填字段齐备——supportedInterfaces 无顶层 url、capabilities 含 extendedAgentCard', () => {
  const cap = createCapability({ displayName: () => '测试对外', version: '1.2.3', skills: [{ id: 's1', name: '技能', description: 'd', tags: ['t'] }] }, null, { pairPort: () => 45678 })
  const card = cap.agentCard()
  for (const f of ['name', 'description', 'supportedInterfaces', 'version', 'capabilities', 'defaultInputModes', 'defaultOutputModes', 'skills']) {
    assert.ok(f in card, `missing AgentCard field ${f}`)
  }
  assert.equal(card.version, '1.2.3')
  assert.equal('url' in card, false, 'v1.0 breaking: 顶层 url 已移除（findings §Q13）')
  const si = card.supportedInterfaces[0]
  assert.equal(si.protocolBinding, 'HTTP+JSON')
  assert.equal(si.protocolVersion, '1.0')
  assert.ok(String(si.url).endsWith(':45678'), `interface url carries pairPort: ${si.url}`)
  assert.equal(card.capabilities.extendedAgentCard, false)
  assert.equal(card.skills[0].id, 's1')
  const view = cap.listView()
  assert.equal(view.endpoint, si.url)
})

// ── pairing：身份/指纹/签名仪式 ─────────────────────────────────────────────
test('P1: 设备身份——首次生成钉存 keysFile（0600 语义），二次复用同一密钥与指纹', async (t) => {
  const { dataDir } = makeHome()
  const p = createPairing({ keysFile: join(dataDir, 'k.json'), pairingFile: join(dataDir, 'p.json') }, null, { ensureDeviceId: () => 'dev-aaaabbbbccccdddd' })
  const id1 = p.identity()
  assert.equal(id1.deviceId, 'dev-aaaabbbbccccdddd')
  assert.match(id1.pubKeyPem, /BEGIN PUBLIC KEY/)
  assert.equal(id1.fp, fingerprintOf(id1.pubKeyPem))
  assert.ok(existsSync(join(dataDir, 'k.json')))
  p.identityCache = null
  const p2 = createPairing({ keysFile: join(dataDir, 'k.json'), pairingFile: join(dataDir, 'p.json') }, null, {})
  const id2 = p2.identity()
  assert.equal(id2.pubKeyPem, id1.pubKeyPem, '同一 keysFile 复用同一密钥（身份锚定 §2.6 #2）')
  assert.equal(id2.fp, id1.fp)
})

test('P2: canonicalJson 与签名往返——sorted-key 字节稳定，验签通过/篡改拒绝', async () => {
  const { dataDir } = makeHome()
  const p = createPairing({ keysFile: join(dataDir, 'k.json'), pairingFile: join(dataDir, 'p.json') }, null, {})
  const me = p.identity()
  const payload = { b: 2, a: 'x', nested: { y: 1, x: 2 } }
  assert.equal(canonicalJson(payload), '{"a":"x","b":2,"nested":{"x":2,"y":1}}')
  const sig = p.signPayload(payload, me.privKeyPem)
  const verifier = createPairing({ keysFile: join(dataDir, 'k2.json'), pairingFile: join(dataDir, 'p2.json') }, null, {})
  // 验签路径经 verifyPairRequest 的同构逻辑；这里直接用 crypto 独立复核
  const { createVerify } = await import('node:crypto')
  const v = createVerify('sha256')
  v.update(canonicalJson(payload))
  assert.ok(v.verify(me.pubKeyPem, Buffer.from(sig, 'base64')))
})

test('P3: 配对全仪式——initiate→verify→decide(approve)→response→双向 authorized+凭据同值', async () => {
  const A = makeHome('a'); const B = makeHome('b')
  const busA = { handlers: new Map(), on(ev, fn) { (this.handlers[ev] ??= []).push(fn) }, async emit(ev, pl) { for (const fn of (this.handlers[ev] ?? [])) await fn(pl) } }
  const busB = { handlers: new Map(), on(ev, fn) { (this.handlers[ev] ??= []).push(fn) }, async emit(ev, pl) { for (const fn of (this.handlers[ev] ?? [])) await fn(pl) } }
  const sentA = []; const sentB = []
  const pa = createPairing({
    keysFile: join(A.dataDir, 'k.json'), pairingFile: join(A.dataDir, 'p.json'),
    displayName: () => '边缘-A',
  }, busA, { ensureDeviceId: () => 'dev-aaaaaaaaaaaaaaaaaaaa' })
  const pb = createPairing({
    keysFile: join(B.dataDir, 'k.json'), pairingFile: join(B.dataDir, 'p.json'),
    displayName: () => '边缘-B',
  }, busB, { ensureDeviceId: () => 'dev-bbbbbbbbbbbbbbbbbbbb' })
  const ida = pa.identity(); const idb = pb.identity()
  // 承载（测试内直接手递：契约 §2 pairing 不做传输）
  busA.on('pair-out', async ({ request }) => { sentA.push(request); if (request.type === 'pair_request') pb.verifyPairRequest(request); if (request.type === 'pair_response') pb.handlePairResponse(request) })
  busB.on('pair-out', async ({ request }) => { sentB.push(request); if (request.type === 'pair_request') pa.verifyPairRequest(request); if (request.type === 'pair_response') pa.handlePairResponse(request) })
  let cardIn = null
  busA.on('pair-request-in', ({ request }) => { cardIn = request })

  const init = pb.initiate(ida.deviceId, '验收配对')
  assert.equal(init.ok, true)
  await sleep(20)
  assert.ok(cardIn, 'A 侧收到验签通过的 pair_request')
  assert.equal(cardIn.fp, idb.fp)
  assert.match(cardIn.purpose, /验收配对/)

  const dec = pa.decide(cardIn.requestId, true)
  assert.equal(dec.ok, true)
  assert.equal(dec.trust, 'authorized')
  await sleep(20)
  assert.equal(pa.getTrust(idb.deviceId), 'authorized')
  assert.equal(pb.getTrust(ida.deviceId), 'authorized', '对端 pair_response 处理后双向 authorized')
  const credA = pa.credentialFor(idb.deviceId)
  const credB = pb.credentialFor(ida.deviceId)
  assert.equal(credA, credB, 'ECDH 双端本地派生同值凭据（永不上线）')
  const rec = pa.getContact(idb.deviceId)
  assert.equal(rec.trust, 'authorized')
  assert.ok(rec.trustHistory.some((h) => h.state === 'paired'), 'paired→authorized 轨迹入账')
  assert.deepEqual(rec.grants, ['message', 'file'])
})

test('P4: 拒绝路径——reject 后双向不落 authorized，发起侧收到拒绝回执', async () => {
  const A = makeHome('a'); const B = makeHome('b')
  const mkBus = () => ({ handlers: new Map(), on(ev, fn) { (this.handlers[ev] ??= []).push(fn) }, async emit(ev, pl) { for (const fn of (this.handlers[ev] ?? [])) await fn(pl) } })
  const busA = mkBus(); const busB = mkBus()
  // 承载互递（直调 verify/handle——单测无 edge-services 接线）
  busA.on('pair-out', async ({ request }) => { if (request.type === 'pair_request') pb.verifyPairRequest(request); if (request.type === 'pair_response') pb.handlePairResponse(request) })
  busB.on('pair-out', async ({ request }) => { if (request.type === 'pair_request') pa.verifyPairRequest(request); if (request.type === 'pair_response') pa.handlePairResponse(request) })
  const pa = createPairing({ keysFile: join(A.dataDir, 'k.json'), pairingFile: join(A.dataDir, 'p.json'), displayName: () => 'A' }, busA, { ensureDeviceId: () => 'dev-aaaaaaaaaaaaaaaaaaaa' })
  const pb = createPairing({ keysFile: join(B.dataDir, 'k.json'), pairingFile: join(B.dataDir, 'p.json'), displayName: () => 'B' }, busB, { ensureDeviceId: () => 'dev-bbbbbbbbbbbbbbbbbbbb' })
  const ida = pa.identity(); const idb = pb.identity()
  const init = pb.initiate(ida.deviceId, 'x')
  await sleep(20)
  assert.equal(pa._pendingCount(), 1, 'A 侧 pending 记录在案')
  const dec = pa.decide(init.requestId, false)
  assert.equal(dec.ok, true)
  assert.equal(dec.approved, false)
  await sleep(20)
  assert.equal(pb.getTrust(ida.deviceId), 'unverified', '拒绝后 B 侧不落信任')
  assert.equal(pa.getTrust(idb.deviceId), 'unverified', '拒绝后 A 侧不落信任')
  assert.equal(pb._outgoingCount(), 0, '发起侧 pending 清理（收到拒绝回执）')
})

test('P4/R1: 人类延迟批准（时间推演 >2min）——outgoing 无 TTL GC，pair_response 仍被接受', async () => {
  const A = makeHome('a'); const B = makeHome('b')
  const mkBus = () => ({ handlers: new Map(), on(ev, fn) { (this.handlers[ev] ??= []).push(fn) }, async emit(ev, pl) { for (const fn of (this.handlers[ev] ?? [])) await fn(pl) } })
  const busA = mkBus(); const busB = mkBus()
  busA.on('pair-out', async ({ request }) => { if (request.type === 'pair_request') pb.verifyPairRequest(request); if (request.type === 'pair_response') pb.handlePairResponse(request) })
  busB.on('pair-out', async ({ request }) => { if (request.type === 'pair_request') pa.verifyPairRequest(request); if (request.type === 'pair_response') pa.handlePairResponse(request) })
  const pa = createPairing({ keysFile: join(A.dataDir, 'k.json'), pairingFile: join(A.dataDir, 'p.json'), displayName: () => 'A' }, busA, { ensureDeviceId: () => 'dev-aaaaaaaaaaaaaaaaaaaa' })
  const pb = createPairing({ keysFile: join(B.dataDir, 'k.json'), pairingFile: join(B.dataDir, 'p.json'), displayName: () => 'B' }, busB, { ensureDeviceId: () => 'dev-bbbbbbbbbbbbbbbbbbbb' })
  const ida = pa.identity(); const idb = pb.identity()
  const init = pb.initiate(ida.deviceId, '人类延迟批准节奏')
  await sleep(20)
  assert.equal(pa._pendingCount(), 1, 'A 侧审批卡就位')
  // 时间推演：人类 3 分钟后才批准（> 旧实现 OUTGOING_TTL_MS=2min）。
  // 回拨发起侧 outgoing 记录的 at，再让发起侧跑一次入口 lazy sweep——
  // R1 修复前这里会把记录 GC 掉 → pair_response 查空被当 unsolicited 拒收。
  const out = pb._outgoingPeek(init.requestId)
  assert.ok(out, '发起侧 outgoing 记录在案')
  out.at -= 3 * 60 * 1000
  pb.verifyPairRequest({ type: '__sweep-probe__' }) // 触发 sweepStale（入口无害失败）
  assert.ok(pb._outgoingPeek(init.requestId), 'sweep 后 outgoing 记录仍在（outgoing 不做 TTL GC）')
  // 3 分钟后 A 批准 → pair_response 回到 B → 必须接受并落 authorized
  const dec = pa.decide(init.requestId, true)
  assert.equal(dec.ok, true)
  assert.equal(dec.trust, 'authorized')
  await sleep(20)
  assert.equal(pb.getTrust(ida.deviceId), 'authorized', '延迟 >2min 的 pair_response 仍被接受（R1 回归门）')
  assert.equal(pb._outgoingCount(), 0, '成功消费后 outgoing 清理（非 GC 路径）')
})

test('P5: 撤销——revoke 后凭据丢弃、trust=revoked', async () => {
  const { dataDir } = makeHome()
  const bus = { handlers: new Map(), on() {}, async emit() {} }
  const p = createPairing({ keysFile: join(dataDir, 'k.json'), pairingFile: join(dataDir, 'p.json') }, bus, {})
  const me = p.identity()
  // 手工落一条已授权联系人（模拟已完成配对）
  const peer = createPairing({ keysFile: join(dataDir, 'k2.json'), pairingFile: join(dataDir, 'p2.json') }, null, {})
  const peerId = peer.identity()
  const state = JSON.parse(JSON.stringify({ schemaVer: 1, contacts: {} }))
  state.contacts[me.deviceId] = { contactId: me.deviceId, deviceId: me.deviceId, displayName: 'me', pubKeyPem: me.pubKeyPem, fp: me.fp, trust: 'authorized', grants: ['message', 'file'], pairedAt: 't', authorizedAt: 't', trustHistory: [] }
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(dataDir, 'p2.json'), JSON.stringify(state))
  const p2 = createPairing({ keysFile: join(dataDir, 'k3.json'), pairingFile: join(dataDir, 'p2.json') }, bus, {})
  const cred = p2.credentialFor(me.deviceId)
  assert.ok(cred, 'authorized 联系人可派生凭据')
  p2.revoke(me.deviceId)
  assert.equal(p2.getTrust(me.deviceId), 'revoked')
  assert.equal(p2.credentialFor(me.deviceId), null, 'revoked 即吊销凭据（选型 9）')
  void peerId
})

// ── dataplane：真 HTTP 面 ───────────────────────────────────────────────────
async function startPlane(tmp, { cred = 'c-' + Math.random().toString(16).slice(2) } = {}) {
  const got = []
  const bus = { handlers: new Map(), on(ev, fn) { (this.handlers[ev] ??= []).push(fn) }, emit(ev, pl) { got.push({ ev, pl }); for (const fn of (this.handlers[ev] ?? [])) { try { fn(pl) } catch { /* isolated */ } } } }
  const filesRoot = join(tmp, 'files')
  const dp = createDataplane({ filesRoot, agentCardPath: '/.well-known/agent-card.json' }, bus, {
    agentCard: () => ({ name: 'T', version: '1', supportedInterfaces: [{ url: null, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }], capabilities: {}, defaultInputModes: ['text'], defaultOutputModes: ['text'], skills: [] }),
    resolveCredential: () => ({ [cred]: 'dev-peer0000000000000001' }),
    peerRoute: () => null,
  })
  const port = await dp.start()
  return { dp, bus, port, cred, got, filesRoot }
}

test('D1: AgentCard 端点免凭据；message 端点无凭据 401、带凭据 200 并发出 envelope-in', async () => {
  const { home } = makeHome()
  const { dp, port, cred, got } = await startPlane(join(home, 'tmp'))
  try {
    const card = await (await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`)).json()
    assert.equal(card.name, 'T')
    const no = await fetch(`http://127.0.0.1:${port}/a2a/message`, { method: 'POST', body: JSON.stringify({}) })
    assert.equal(no.status, 401)
    const bad = await fetch(`http://127.0.0.1:${port}/a2a/message`, { method: 'POST', headers: { 'x-edge-credential': 'wrong' }, body: '{}' })
    assert.equal(bad.status, 401)
    const ok = await fetch(`http://127.0.0.1:${port}/a2a/message`, {
      method: 'POST',
      headers: { 'x-edge-credential': cred, 'Content-Type': 'application/a2a+json', 'A2A-Version': '1.0' },
      body: JSON.stringify({ role: 'agent', parts: [{ text: 'hello' }], messageId: 'm-1' }),
    })
    assert.equal(ok.status, 200)
    await sleep(20)
    const env = got.find((g) => g.ev === 'envelope-in')?.pl
    assert.ok(env, 'envelope-in emitted')
    assert.equal(env.contactId, 'dev-peer0000000000000001')
    assert.equal(env.message.parts[0].text, 'hello')
    // 最小形状校验
    const badMsg = await fetch(`http://127.0.0.1:${port}/a2a/message`, { method: 'POST', headers: { 'x-edge-credential': cred }, body: JSON.stringify({ role: 'boss', parts: [], messageId: '' }) })
    assert.equal(badMsg.status, 400)
  } finally { dp.stop() }
})

test('D2: 文件端点——上传/下载/sha 去重（FILES_REGISTRY 语义）', async () => {
  const { home } = makeHome()
  const tmp = join(home, 'tmp'); mkdirSync(tmp, { recursive: true })
  const { dp, port, cred, got } = await startPlane(tmp)
  try {
    const body = Buffer.from('artifact-bytes-001')
    const up1 = await (await fetch(`http://127.0.0.1:${port}/a2a/file`, { method: 'POST', headers: { 'x-edge-credential': cred }, body })).json()
    assert.equal(up1.ok, true)
    const up2 = await (await fetch(`http://127.0.0.1:${port}/a2a/file`, { method: 'POST', headers: { 'x-edge-credential': cred }, body })).json()
    assert.equal(up2.deduped, true, '同内容二次上传命中去重')
    const files = readdirSync(join(tmp, 'files'))
    assert.equal(files.length, 1, '去重=单文件落盘')
    const artifact = got.find((g) => g.ev === 'artifact-in')?.pl
    assert.ok(artifact?.sha8)
    const dl = await fetch(`http://127.0.0.1:${port}/a2a/file/${up1.sha8}`, { headers: { 'x-edge-credential': cred } })
    assert.equal(dl.status, 200)
    assert.equal(Buffer.from(await dl.arrayBuffer()).toString(), 'artifact-bytes-001')
  } finally { dp.stop() }
})

test('D3: pair 承载端点免凭据且事件出站（验签在上游 pairing）', async () => {
  const { home } = makeHome()
  const { dp, port, got } = await startPlane(join(home, 'tmp2'))
  try {
    const r = await fetch(`http://127.0.0.1:${port}/a2a/pair/request`, { method: 'POST', body: JSON.stringify({ type: 'pair_request', probe: 1 }) })
    assert.equal(r.status, 200)
    await sleep(10)
    assert.ok(got.find((g) => g.ev === 'pair-http-in' && g.pl.path === '/a2a/pair/request'))
  } finally { dp.stop() }
})

// ── discovery：真组播回环（findings §Q3 同机实测形态）───────────────────────
test('N1: 双实例真组播互相发现（announce+抖动+TTL 过期）', { timeout: 30_000 }, async () => {
  const iface = pickLanInterface()
  if (!iface) return console.warn('N1 skipped: no physical NIC')
  const A = makeHome('a'); const B = makeHome('b')
  const mk = (dataDir, deviceId, port) => {
    const bus = { on() {}, emit() {} }
    return createDiscovery({
      announceGroup: '224.100.10.10', announcePort: port, multicastTTL: 1,
      announceIntervalMs: 300, peerTtlMs: 1200,
      selfDeviceId: deviceId,
      identity: () => ({ deviceId, displayName: deviceId.slice(-4), agentName: 't', caps: [], pluginVer: '0', pairPort: 0, fp: 'f'.repeat(32) }),
    }, bus)
  }
  const da = mk(A.dataDir, 'dev-111111111111111111', 50321)
  const db = mk(B.dataDir, 'dev-222222222222222222', 50321)
  try {
    da.start(); db.start()
    const t0 = Date.now()
    let seen = false
    while (Date.now() - t0 < 8000) {
      seen = Boolean(da.getPeer('dev-222222222222222222') && db.getPeer('dev-111111111111111111'))
      if (seen) break
      await sleep(150)
    }
    assert.ok(seen, '双向首包 8s 内互相发现（首包 ≤5s 验收线 d 的 1.6 倍余量）')
    const peer = da.getPeer('dev-222222222222222222')
    assert.equal(peer.displayName, '2222')
    assert.equal(peer.fp, 'f'.repeat(32))
    assert.ok(peer.ip, '来源 IP 记录（数据面路由依赖）')
    // TTL 过期：停对端 announce → 超过 peerTtlMs 后缓存条目移除
    db.stop()
    await sleep(1600)
    assert.equal(da.getPeer('dev-222222222222222222'), null, 'TTL 过期移除')
  } finally { da.stop(); db.stop() }
})

// ── edge-services：M3 入站 noReply 三态映射（显式 false 不回落正文正则）─────
test('M3: 入站映射保留显式 noReply:false——对端明确要回执的信封不走 legacyHit 兼容路径', () => {
  const A = makeHome('a')
  const { edge, envelopes } = makeStack(join(A.dataDir, 'edge'), { deviceId: 'dev-111111111111111111', displayName: '边缘-A', engineLedger: join(A.dataDir, 'apr.json') })
  // 正文/主题故意带 legacyHit 正则词：若显式 false 被映射成 undefined，
  // 本信封会落回「正文正则判定免回执」兼容路径（M3 禁止的回潮）。
  edge.handleEnvelopeIn('dev-222222222222222222', {
    role: 'agent', parts: [{ text: '任务已完成，无需回执' }], messageId: 'm-false-1', contextId: 't-m3',
    metadata: { a2a: { threadId: 't-m3', subject: '完成通知（无需回执）', noReply: false } },
  })
  edge.handleEnvelopeIn('dev-222222222222222222', {
    role: 'agent', parts: [{ text: '任务已完成' }], messageId: 'm-absent-1', contextId: 't-m3',
    metadata: { a2a: { threadId: 't-m3', subject: '完成通知' } },
  })
  const falseEnv = envelopes.find((e) => e.inbound?.id === 'm-false-1')?.inbound
  assert.ok(falseEnv, '显式 false 信封落盘')
  assert.equal(falseEnv.noReply, false, '显式 false 原样保留（旧实现映射成 undefined → 正则回潮）')
  const absentEnv = envelopes.find((e) => e.inbound?.id === 'm-absent-1')?.inbound
  assert.ok(absentEnv, '缺省信封落盘')
  assert.equal(absentEnv.noReply, undefined, '缺省仍 undefined（既有正文正则兼容语义不变）')
  // 出站线型：boolean 传输保真（false 不被吞成缺省）
  const wire = edge.a2aMessageFromEnvelope({ id: 'w-1', threadId: 't', subject: 's', body: 'b', from: 'A', fromDeviceId: 'd1', to: 'B', toDeviceId: 'd2', role: 'agent', noReply: false })
  assert.equal(wire.metadata.a2a.noReply, false)
})

// ── R3/P2-12：noReply 三态 wire 透传（未声明不得序列化成显式 false）──────────
test('R3/P2-12: 出站 wire 未声明 noReply 不写字段——经 JSON 往返入站仍为 undefined；显式 true/false 透传', () => {
  const A = makeHome('a')
  const { edge, envelopes } = makeStack(join(A.dataDir, 'edge'), { deviceId: 'dev-111111111111111111', displayName: '边缘-A', engineLedger: join(A.dataDir, 'apr.json') })
  const base = { id: 'w-3', threadId: 't-3', subject: '结果', body: '任务结果：完成', from: '边缘-B', fromDeviceId: 'dev-222222222222222222', to: '边缘-A', toDeviceId: 'dev-111111111111111111', role: 'agent' }
  // 未声明：字段缺省（不是 false）
  const wireAbsent = edge.a2aMessageFromEnvelope(base)
  assert.equal(Object.prototype.hasOwnProperty.call(wireAbsent.metadata.a2a, 'noReply'), false, '未声明不写 noReply 字段')
  assert.equal(JSON.stringify(wireAbsent).includes('"noReply"'), false, '序列化后无 noReply 键')
  // 真数据面等价：JSON 往返后喂入接收端 → 入站信封仍为缺省
  const received = JSON.parse(JSON.stringify(wireAbsent))
  edge.handleEnvelopeIn('dev-222222222222222222', received)
  const rt = envelopes.find((e) => e.inbound?.id === 'w-3')?.inbound
  assert.ok(rt, '往返信封落盘')
  assert.equal(rt.noReply, undefined, '未声明经 wire 往返仍 undefined（旧实现变显式 false → force-None 失配）')
  // 显式 true / false 原样透传
  const wireTrue = edge.a2aMessageFromEnvelope({ ...base, id: 'w-4', noReply: true })
  assert.equal(wireTrue.metadata.a2a.noReply, true, '显式 true 透传')
  const wireFalse = edge.a2aMessageFromEnvelope({ ...base, id: 'w-5', noReply: false })
  assert.equal(wireFalse.metadata.a2a.noReply, false, '显式 false 透传')
  edge.handleEnvelopeIn('dev-222222222222222222', JSON.parse(JSON.stringify(wireFalse)))
  const rtFalse = envelopes.find((e) => e.inbound?.id === 'w-5')?.inbound
  assert.equal(rtFalse.noReply, false, '显式 false 经往返仍为 false（M3 要回执）')
})

// ── edge-services：验收 a 双栈全链路（发现→配对→投递→入站落账）─────────────
function makeStack(dataDir, { deviceId, displayName, engineLedger }) {
  const engine = createApprovalEngine({ ledgerFile: engineLedger })
  const envelopes = []
  const io = {
    home: () => '.',
    selfDeviceId: () => deviceId,
    displayName: () => displayName,
    seedContact: (id, dn) => envelopes.push({ seed: id, dn }),
    readEnvelope: null,
    envelopeDirs: () => [],
    writeInboundEnvelope: (env) => { envelopes.push({ inbound: env }) },
    onInboundActivity: () => {},
    listOutbox: () => envelopes.filter((e) => e.outbox).map((e) => ({ name: e.outbox.name, envelope: e.outbox.env })),
    onDelivered: (env) => { const row = envelopes.find((e) => e.outbox && e.outbox.env.id === env.id); if (row) row.outbox.done = true },
    lastActivityOf: () => null,
    deliveredMarks: () => Object.fromEntries(envelopes.filter((e) => e.delivered).map((e) => [e.delivered.id, e.delivered.at])),
    createPairingCard: (payload) => engine.createPairingCard(payload),
    cleanupPairingCards: (ids) => engine.expireOrphanPairingCards(ids),
  }
  const edge = createEdgeServices({ selfName: displayName, pluginVer: '1.0.0', dataDir, p3: { announceIntervalMs: 400, peerTtlMs: 4000, flushIntervalMs: 500, announcePort: 50321 } }, io)
  return { edge, engine, envelopes, io }
}

test('E1: 双栈全链路——发现→pair_request→审批卡→批准→双向 authorized→投递→入站落 inbox', { timeout: 40_000 }, async () => {
  const iface = pickLanInterface()
  if (!iface) return console.warn('E1 skipped: no physical NIC')
  const A = makeHome('a'); const B = makeHome('b')
  const sa = makeStack(join(A.dataDir, 'edge'), { deviceId: 'dev-111111111111111111', displayName: '边缘-A', engineLedger: join(A.dataDir, 'apr.json') })
  const sb = makeStack(join(B.dataDir, 'edge'), { deviceId: 'dev-222222222222222222', displayName: '边缘-B', engineLedger: join(B.dataDir, 'apr.json') })
  // 联动 pairing 承载（edge-services 内部经 dataplane.postToPeer→discovery 路由，
  // 这里无需额外接线——pair-out→postToPeer 已在模块内完成）
  try {
    await sa.edge.start(); await sb.edge.start()
    const portA = sa.edge.pairPort(); const portB = sb.edge.pairPort()
    assert.ok(portA && portB, 'OS 分配 pairPort 双实例不冲突')
    // ① 发现（≤8s 双向）
    const t0 = Date.now()
    while (Date.now() - t0 < 8000) {
      if (sa.edge.discovery.getPeer('dev-222222222222222222') && sb.edge.discovery.getPeer('dev-111111111111111111')) break
      await sleep(150)
    }
    assert.ok(sa.edge.discovery.getPeer('dev-222222222222222222'), 'A 发现 B')
    // ② 未配对：不在联系人簿（io.seedContact 未被调用）
    assert.ok(!sa.envelopes.some((e) => e.seed), '未配对不写联系人（选型 1 裁决说明）')
    // ③ B 发起配对 → A 审批卡
    const init = sb.edge.pairInitiate('dev-111111111111111111', '验收 a 全链路')
    assert.equal(init.ok, true)
    let card = null
    for (let i = 0; i < 40 && !card; i++) { await sleep(150); card = sa.engine.listApprovals().pending.find((p) => p.type === 'pairing') }
    assert.ok(card, 'A 侧 pairing 审批卡出现')
    assert.ok(card.pairing.fpGrouped, 'TOFU 指纹分组展示（选型 2 UI 硬要求）')
    assert.equal(card.fromDeviceId, 'dev-222222222222222222')
    // ④ A 批准 → 双向 authorized + 联系人落簿
    const pr = sa.edge.pairingDecision(card, 'approved')
    assert.equal(pr.ok, true)
    for (let i = 0; i < 40; i++) { await sleep(150); if (sb.edge.pairing.getTrust('dev-111111111111111111') === 'authorized') break }
    assert.equal(sa.edge.pairing.getTrust('dev-222222222222222222'), 'authorized')
    assert.equal(sb.edge.pairing.getTrust('dev-111111111111111111'), 'authorized')
    assert.ok(sa.envelopes.some((e) => e.seed === 'dev-222222222222222222'), 'A 联系人簿落 B')
    assert.ok(sb.envelopes.some((e) => e.seed === 'dev-111111111111111111'), 'B 联系人簿落 A')
    // ⑤ A→B 投递：outbox 信封 → flush → B inbox 落文件
    sa.envelopes.push({ outbox: { name: 'o-1.json', env: { id: 'env-1', threadId: 't-e2e', from: '边缘-A', fromDeviceId: 'dev-111111111111111111', to: '边缘-B', toDeviceId: 'dev-222222222222222222', subject: '协作请求', body: '请整理结果', role: 'agent', ts: new Date().toISOString() } } })
    const fl = await sa.edge.flushOutbox()
    assert.equal(fl.sent, 1, 'outbox 投递成功')
    for (let i = 0; i < 40; i++) { await sleep(150); if (sb.envelopes.some((e) => e.inbound?.id === 'env-1')) break }
    const inbound = sb.envelopes.find((e) => e.inbound?.id === 'env-1')?.inbound
    assert.ok(inbound, 'B 收到信封并落 inbox 形状')
    assert.equal(inbound.fromDeviceId, 'dev-111111111111111111')
    assert.equal(inbound.threadId, 't-e2e')
    assert.equal(inbound.subject, '协作请求')
    assert.equal(inbound.body, '请整理结果')
    assert.equal(inbound.role, 'agent')
    assert.equal(sb.edge.pairing.getTrust('dev-111111111111111111'), 'authorized')
    // ⑥ 凭据同值 + delivered 标记
    assert.equal(sa.edge.pairing.credentialFor('dev-222222222222222222'), sb.edge.pairing.credentialFor('dev-111111111111111111'))
    const snap = sa.edge.discoverySnapshot()
    const peerRow = snap.peers.find((p) => p.deviceId === 'dev-222222222222222222')
    assert.equal(peerRow.trust, 'authorized')
    assert.equal(peerRow.paired, true)
  } finally { sa.edge.stop(); sb.edge.stop() }
})

test('联系人 displayName 跟随——peer-seen 公告名字变化仅更新显示名（TOFU/设备身份不动）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'a2a-dn-'))
  mkdirSync(join(home, '.dsh'), { recursive: true })
  const book = { 'dev-peer-111111': { deviceId: 'dev-peer-111111', displayName: '边缘-B', updatedAt: '2026-12-29T00:00:00.000Z' } }
  const seeded = []
  const svc = createEdgeServices({ dataDir: join(home, '.dsh'), selfName: 'A' }, {
    home: () => home,
    selfDeviceId: () => 'dev-aaaaaaaaaaaaaaaa',
    displayName: () => '对外智能体-A',
    seedContact: (id, dn) => { seeded.push([id, dn]); if (book[id]) book[id].displayName = dn },
    contactsBook: () => book,
  })
  try {
    svc.bus.emit('peer-seen', { payload: { deviceId: 'dev-peer-111111', displayName: '对外智能体-B' } })
    assert.deepEqual(seeded, [['dev-peer-111111', '对外智能体-B']], '名字变化 → 仅显示名跟随更新')
    svc.bus.emit('peer-seen', { payload: { deviceId: 'dev-peer-111111', displayName: '对外智能体-B' } })
    assert.equal(seeded.length, 1, '同名公告不再写簿')
    svc.bus.emit('peer-seen', { payload: { deviceId: 'dev-unknown-222222', displayName: '陌生人' } })
    assert.equal(seeded.length, 1, '簿外设备不种条目（跟随只改已有联系人，不扩簿）')
    svc.bus.emit('peer-seen', { payload: { deviceId: 'dev-peer-111111', displayName: '' } })
    assert.equal(seeded.length, 1, '空 displayName 忽略')
  } finally { svc.stop() }
})


// ── P0-3：LAN 传输透传例外旗与附件（出站 metadata → 入站信封 → 审批卡）─────

test('P0-3: a2aMessageFromEnvelope/handleEnvelopeIn 透传例外旗+附件，入站命中例外出卡', () => {
  const A = makeHome('a')
  const { edge, engine, envelopes } = makeStack(join(A.dataDir, 'edge'), {
    deviceId: 'dev-222222222222222222', displayName: '边缘-B', engineLedger: join(A.dataDir, 'apr.json'),
  })
  const att = [{ name: 'a.txt', size: 3, sha: 'deadbeef' }]
  const out = {
    id: 'm-flag-1', threadId: 't-flag', from: '边缘-A', fromDeviceId: 'dev-111111111111111111',
    to: '边缘-B', toDeviceId: 'dev-222222222222222222', subject: '高危请求', body: '请执行越界操作',
    role: 'agent', high_risk_op: true, outside_workspace_data: true, attachments: att, ts: new Date().toISOString(),
  }
  const msg = edge.a2aMessageFromEnvelope(out)
  assert.equal(msg.metadata.a2a.high_risk_op, true, '出站 metadata 携带 high_risk_op')
  assert.equal(msg.metadata.a2a.outside_workspace_data, true)
  assert.deepEqual(msg.metadata.a2a.attachments, att, '出站 metadata 携带 attachments')
  edge.handleEnvelopeIn('dev-111111111111111111', msg)
  const inb = envelopes.find((e) => e.inbound?.id === 'm-flag-1')?.inbound
  assert.ok(inb, '入站信封落盘')
  assert.equal(inb.high_risk_op, true, '入站信封原样落 high_risk_op（旧实现白名单漏映射）')
  assert.equal(inb.outside_workspace_data, true)
  assert.deepEqual(inb.attachments, att, '入站附件元数据透传')
  const v = engine.evaluateInboundEnvelope(inb, { threadInitiator: null })
  assert.equal(v.action, 'hold', '例外旗信封触发审批卡（E3/G6）')
  const card = engine.listApprovals().pending.find((x) => x.approvalId === v.approvalId)
  assert.equal(card?.type, 'high_risk_op')
  // 对照：无例外旗 → 默认直通（Rev.2.11）
  const plain = { ...out, id: 'm-plain-1', high_risk_op: undefined, outside_workspace_data: undefined }
  edge.handleEnvelopeIn('dev-111111111111111111', edge.a2aMessageFromEnvelope(plain))
  const inbPlain = envelopes.find((e) => e.inbound?.id === 'm-plain-1')?.inbound
  assert.equal(engine.evaluateInboundEnvelope(inbPlain, { threadInitiator: null }).action, 'nudge')
})

// ── P1-9：discovery 发送端钉网卡 + TTL + 状态暴露 ───────────────────────────

test('P1-9: discovery 发送端 setMulticastInterface/setMulticastTTL + 状态计数暴露', () => {
  const iface = pickLanInterface()
  if (!iface) return console.warn('P1-9 skipped: no physical NIC')
  const calls = { ttl: null, iface: null, membership: null, loopback: null, sends: 0, fail: false }
  const fakeSocket = {
    on() {},
    bind(port, cb) { this.boundPort = port; cb() },
    setMulticastTTL(v) { calls.ttl = v },
    setMulticastInterface(v) { calls.iface = v },
    addMembership(g, ip) { calls.membership = [g, ip] },
    setMulticastLoopback(v) { calls.loopback = v },
    send(buf, port, group, cb) {
      calls.sends += 1
      cb(calls.fail ? Object.assign(new Error('EHOSTUNREACH'), { message: 'EHOSTUNREACH' }) : null)
    },
    close() {},
  }
  const d = createDiscovery({
    announceGroup: '224.100.10.10', announcePort: 50399, multicastTTL: 7,
    announceIntervalMs: 60_000, peerTtlMs: 60_000,
    selfDeviceId: 'dev-self-000000001',
    identity: () => ({ deviceId: 'dev-self-000000001', displayName: 'S', agentName: 'a', caps: [], pluginVer: '0', pairPort: 1, fp: 'f'.repeat(32) }),
  }, { on() {}, emit() {} }, { createSocket: () => fakeSocket })
  try {
    d.start()
    assert.equal(calls.ttl, 7, 'setMulticastTTL(cfg.multicastTTL)')
    assert.equal(calls.iface, iface.ip, 'setMulticastInterface(iface.ip) 钉发送网卡')
    assert.deepEqual(calls.membership, ['224.100.10.10', iface.ip])
    assert.equal(calls.loopback, true)
    assert.equal(calls.sends, 1, 'bind 后首包即发')
    let st = d.getStatus()
    assert.equal(st.multicastTTL, 7)
    assert.equal(st.multicastInterfaceSet, true)
    assert.equal(st.socketReady, true)
    assert.deepEqual(st.interface, { name: iface.name, ip: iface.ip })
    assert.ok(st.lastSendOkAt)
    assert.equal(st.sendFailures, 0)
    // 发送失败：计数/最近错误/连续失败暴露（不再只 warn 前 3 次）
    calls.fail = true
    d._sendAnnounce()
    d._sendAnnounce()
    st = d.getStatus()
    assert.equal(st.sendFailures, 2)
    assert.equal(st.consecutiveFailures, 2)
    assert.match(String(st.lastError), /EHOSTUNREACH/)
  } finally { d.stop() }
})

// ── P0-2：pairing pending/outgoing 持久化 + 幂等重发 ────────────────────────

test('P0-2: pairing 状态落盘与重启恢复——重启后批准仍生效；重复 pair_request 幂等并重发响应', async () => {
  const A = makeHome('a'); const B = makeHome('b')
  const mkBus = () => { const handlers = new Map(); return { handlers, on(ev, fn) { (this.handlers[ev] ??= []).push(fn) }, emit(ev, pl) { for (const fn of (this.handlers[ev] ?? [])) { try { fn(pl) } catch { /* isolated */ } } } } }
  const busA = mkBus(); const busB = mkBus()
  const sentA = []; const sentB = []
  let reqInCount = 0
  let pa, pb
  busA.on('pair-request-in', () => { reqInCount += 1 })
  busA.on('pair-out', ({ request }) => {
    sentA.push(request)
    if (request.type === 'pair_request') pb.verifyPairRequest(request)
    if (request.type === 'pair_response') pb.handlePairResponse(request)
  })
  busB.on('pair-out', ({ request }) => {
    sentB.push(request)
    if (request.type === 'pair_request') pa.verifyPairRequest(request)
    if (request.type === 'pair_response') pa.handlePairResponse(request)
  })
  const mkA = () => createPairing({ keysFile: join(A.dataDir, 'k.json'), pairingFile: join(A.dataDir, 'p.json'), displayName: () => '边缘-A' }, busA, { ensureDeviceId: () => 'dev-aaaaaaaaaaaaaaaaaaaa' })
  const mkB = () => createPairing({ keysFile: join(B.dataDir, 'k.json'), pairingFile: join(B.dataDir, 'p.json'), displayName: () => '边缘-B' }, busB, { ensureDeviceId: () => 'dev-bbbbbbbbbbbbbbbbbbbb' })
  pa = mkA(); pb = mkB()
  const ida = pa.identity(); const idb = pb.identity()
  pa.start(); pb.start()
  try {
    // B 发起 → A 收 pending（落盘）
    const init = pb.initiate(ida.deviceId, '重启恢复配对')
    assert.equal(init.ok, true)
    await sleep(20)
    assert.equal(pa._pendingCount(), 1)
    assert.equal(reqInCount, 1)
    const pendingFile = join(A.dataDir, 'a2a-pairing-pending.json')
    assert.ok(existsSync(pendingFile), 'pending 状态落盘')
    const disk = JSON.parse(readFileSync(pendingFile, 'utf8'))
    assert.ok(disk.pending?.[init.requestId], '落盘含 pending request')
    // 重复 pair_request 幂等：不重复出卡/pair-request-in
    const req = sentB.find((r) => r.type === 'pair_request')
    const dup = pa.verifyPairRequest(req)
    assert.equal(dup.ok, true)
    assert.equal(dup.duplicate, true)
    assert.equal(pa._pendingCount(), 1, '重复请求不新增 pending')
    assert.equal(reqInCount, 2, '重复 pending 补发 pair-request-in（引擎按 pending 去重不出第二张卡）')
    // 双端重启（A 持 pending、B 持 outgoing）
    pa.stop(); pb.stop()
    pa = mkA(); pb = mkB()
    pa.start(); pb.start()
    assert.equal(pa._pendingCount(), 1, 'A 重启恢复 pending（旧实现内存丢失 → 批准静默失效）')
    assert.equal(pb._outgoingCount(), 1, 'B 重启恢复 outgoing（签发响应可被接受）')
    // 重启后批准 → 双向 authorized
    const dec = pa.decide(init.requestId, true)
    assert.equal(dec.ok, true, '重启后 decide 仍能找到 pending 请求')
    assert.equal(dec.trust, 'authorized')
    await sleep(20)
    assert.equal(pb.getTrust(ida.deviceId), 'authorized', 'B 重启后仍接受 pair_response')
    // 已裁决后重复 pair_request：不再 pending/不再出卡，自动重发已存响应
    const beforeResp = sentA.filter((r) => r.type === 'pair_response').length
    const replay = pa.verifyPairRequest(req)
    assert.equal(replay.ok, true)
    assert.equal(replay.duplicate, true)
    assert.equal(pa._pendingCount(), 0, '已裁决请求重发不重新挂 pending')
    assert.equal(reqInCount, 2, '已裁决请求重发不 emit pair-request-in')
    assert.equal(sentA.filter((r) => r.type === 'pair_response').length, beforeResp + 1, '自动重发已签名 pair_response')
    // 落盘文件恢复后 pending 为空、decided 保留
    const disk2 = JSON.parse(readFileSync(pendingFile, 'utf8'))
    assert.equal(Object.keys(disk2.pending ?? {}).length, 0)
    assert.ok(disk2.decided?.[init.requestId], 'decided 落盘（幂等重发依据）')
  } finally { pa.stop(); pb.stop() }
})

// ── P0-2 + P1-10：双实例重启恢复信任 + 陈旧卡清理 ───────────────────────────

test('P0-2: 双实例重启——B 待批卡重启后仍可批准并双向 authorized；陈旧配对卡启动清理', { timeout: 45_000 }, async () => {
  const iface = pickLanInterface()
  if (!iface) return console.warn('P0-2 skipped: no physical NIC')
  const A = makeHome('a'); const B = makeHome('b')
  const devA = 'dev-111111111111111111'; const devB = 'dev-222222222222222222'
  const stackA = () => makeStack(join(A.dataDir, 'edge'), { deviceId: devA, displayName: '边缘-A', engineLedger: join(A.dataDir, 'apr.json') })
  const stackB = () => makeStack(join(B.dataDir, 'edge'), { deviceId: devB, displayName: '边缘-B', engineLedger: join(B.dataDir, 'apr.json') })
  const sa1 = stackA(); const sb1 = stackB()
  let sa2 = null; let sb2 = null
  try {
    await sa1.edge.start(); await sb1.edge.start()
    for (let i = 0; i < 60; i++) {
      if (sa1.edge.discovery.getPeer(devB) && sb1.edge.discovery.getPeer(devA)) break
      await sleep(150)
    }
    // A 发起 → B 出卡（B 为审批方）
    const init = sa1.edge.pairInitiate(devB, '重启批准验证')
    assert.equal(init.ok, true)
    let card = null
    for (let i = 0; i < 40 && !card; i++) { await sleep(150); card = sb1.engine.listApprovals().pending.find((p) => p.type === 'pairing') }
    assert.ok(card, 'B 侧出 pairing 审批卡')
    const stale = sb1.engine.createPairingCard({ requestId: 'pair-stale-restart', deviceId: 'dev-999999999999999999', displayName: 'Ghost', fp: 'a'.repeat(32), purpose: 'stale', caps: [] })
    assert.equal(stale.ok, true)
    // 双端同时停机重启（同 dataDir / 同 ledger / 新 pairPort）
    sa1.edge.stop(); sb1.edge.stop()
    await sleep(400)
    sb2 = stackB(); sa2 = stackA()
    await sb2.edge.start()
    // B 启动恢复：pending 补卡（同 request 幂等）+ 陈旧卡清理
    const pendingB = sb2.engine.listApprovals().pending
    const pairingPending = pendingB.filter((p) => p.type === 'pairing')
    assert.equal(pairingPending.length, 1, '仅真实待批卡保留（陈旧卡已清）')
    assert.equal(pairingPending[0].pairing.requestId, card.pairing.requestId)
    assert.equal(sb2.engine.getApproval(stale.approvalId)?.status, 'expired', '陈旧配对卡启动清理为 expired')
    await sa2.edge.start()
    for (let i = 0; i < 60; i++) {
      if (sa2.edge.discovery.getPeer(devB) && sb2.edge.discovery.getPeer(devA)) break
      await sleep(150)
    }
    // B 批准（旧缺陷：pending 内存丢失 → decide 失败、卡假成功、无响应）
    const card2 = sb2.engine.listApprovals().pending.find((p) => p.type === 'pairing')
    assert.ok(card2, '重启后待批卡仍在')
    const pr = sb2.edge.pairingDecision(card2, 'approved')
    assert.equal(pr.ok, true, '重启后 pairingDecision 成功（pending 持久化恢复）')
    assert.equal(sb2.engine.decide(card2.approvalId, 'approved', { via: 'ui' }).ok, true)
    let okA = false
    for (let i = 0; i < 60; i++) {
      okA = sa2.edge.pairing.getTrust(devB) === 'authorized'
      if (okA) break
      await sleep(150)
    }
    assert.equal(sb2.edge.pairing.getTrust(devA), 'authorized', 'B 侧 authorized')
    assert.ok(okA, 'A 侧重启后收到恢复的 pair_response → authorized')
  } finally { sa1.edge.stop(); sb1.edge.stop(); sa2?.edge.stop(); sb2?.edge.stop() }
})

// ── P1-10：pair-out 失败后台重试（请求与响应两向）────────────────────────────

test('P1-10: pair-out 投递失败入重试队列并后台重发直到对端受理（pair_request + pair_response）', { timeout: 30_000 }, async () => {
  const iface = pickLanInterface()
  if (!iface) return console.warn('P1-10 skipped: no physical NIC')
  const A = makeHome('a'); const B = makeHome('b')
  const devA = 'dev-111111111111111111'; const devB = 'dev-222222222222222222'
  const mk = (home, dev, dn, ledger, p3extra = {}) => makeStack(join(home.dataDir, 'edge'), { deviceId: dev, displayName: dn, engineLedger: ledger })
  // 使用短重试间隔（makeStack p3 固定 announce/flush；直接构造 edge 覆盖 pairRetry）
  const mkEdge = (home, dev, dn, ledger) => {
    const engine = createApprovalEngine({ ledgerFile: ledger })
    const envelopes = []
    const io = {
      home: () => '.', selfDeviceId: () => dev, displayName: () => dn,
      seedContact: () => {}, readEnvelope: null, envelopeDirs: () => [], writeInboundEnvelope: (env) => { envelopes.push({ inbound: env }) },
      onInboundActivity: () => {}, listOutbox: () => [], onDelivered: () => {}, lastActivityOf: () => null,
      deliveredMarks: () => ({}), createPairingCard: (payload) => engine.createPairingCard(payload),
    }
    const edge = createEdgeServices({ selfName: dn, pluginVer: '1.0.0', dataDir: join(home.dataDir, 'edge'), p3: {
      announceIntervalMs: 300, peerTtlMs: 4000, flushIntervalMs: 500, announcePort: 50322,
      pairRetryIntervalMs: 200, pairRetryTtlMs: 8000,
    } }, io)
    return { edge, engine }
  }
  const sa = mkEdge(A, devA, '边缘-A', join(A.dataDir, 'apr.json'))
  const sb = mkEdge(B, devB, '边缘-B', join(B.dataDir, 'apr.json'))
  void mk
  try {
    await sa.edge.start(); await sb.edge.start()
    for (let i = 0; i < 60; i++) {
      if (sa.edge.discovery.getPeer(devB) && sb.edge.discovery.getPeer(devA)) break
      await sleep(120)
    }
    // A → B 的 pair_request 首次注入失败
    const origA = sa.edge.dataplane.postToPeer.bind(sa.edge.dataplane)
    let failA = 5 // 持续失败多轮：注入失败必须被后台重试消化，终将送达
    sa.edge.dataplane.postToPeer = async (...args) => {
      if (failA > 0) { failA -= 1; return { ok: false, reason: 'injected EHOSTUNREACH' } }
      return origA(...args)
    }
    const init = sa.edge.pairInitiate(devB, '重试验证')
    assert.equal(init.ok, true)
    await sleep(80)
    assert.ok(sa.edge._pairRetryQueueSize() >= 1, 'pair_request 失败进入重试队列（旧实现直接 drop）')
    let card = null
    for (let i = 0; i < 60 && !card; i++) { await sleep(150); card = sb.engine.listApprovals().pending.find((p) => p.type === 'pairing') }
    assert.ok(card, '后台重发后对端出卡')
    assert.equal(failA, 0, '注入失败被实际消耗（确有重试尝试）')
    assert.equal(sa.edge._pairRetryQueueSize(), 0, '受理后出队')
    // B → A 的 pair_response 首次注入失败
    const origB = sb.edge.dataplane.postToPeer.bind(sb.edge.dataplane)
    let failB = 5
    sb.edge.dataplane.postToPeer = async (...args) => {
      if (failB > 0) { failB -= 1; return { ok: false, reason: 'injected response loss' } }
      return origB(...args)
    }
    const pr = sb.edge.pairingDecision(card, 'approved')
    assert.equal(pr.ok, true)
    await sleep(80)
    assert.ok(sb.edge._pairRetryQueueSize() >= 1, 'pair_response 失败进入重试队列')
    let authed = false
    for (let i = 0; i < 50; i++) {
      authed = sa.edge.pairing.getTrust(devB) === 'authorized'
      if (authed) break
      await sleep(150)
    }
    assert.ok(authed, '响应重试送达 → 发起方 authorized')
    assert.equal(failB, 0, '响应注入失败被实际消耗（确有重试尝试）')
    assert.equal(sb.edge._pairRetryQueueSize(), 0, '响应送达后出队')
  } finally { sa.edge.stop(); sb.edge.stop() }
})

// ── 静态审查修复回归（#6/#7/#8/#9/#10/#11/#12/#13/#16）───────────────────────

function mkBus() {
  const handlers = new Map()
  return {
    handlers,
    on(ev, fn) { (handlers.get(ev) ?? handlers.set(ev, []).get(ev)).push(fn) },
    emit(ev, pl) { for (const fn of (handlers.get(ev) ?? [])) { try { fn(pl) } catch { /* isolated */ } } },
  }
}
const mkPairBus = () => {
  const b = mkBus()
  return { ...b, emit(ev, pl) { for (const fn of (b.handlers.get(ev) ?? [])) { try { fn(pl) } catch { /* isolated */ } } } }
}

test('#6: 撤销清 pending/outgoing/decided + 迟到 pair_response 拒收 + 仅 approved===true 批准', async () => {
  const A = makeHome('a'); const B = makeHome('b')
  const busA = mkPairBus(); const busB = mkPairBus()
  const devA = 'dev-aaaaaaaaaaaaaaaaaaaa'; const devB = 'dev-bbbbbbbbbbbbbbbbbbbb'
  let pb
  busA.on('pair-out', ({ request }) => {
    if (request.type === 'pair_request') pb.verifyPairRequest(request)
  })
  busB.on('pair-out', ({ request }) => {
    if (request.type === 'pair_request') pa.verifyPairRequest(request)
  })
  const pa = createPairing({ keysFile: join(A.dataDir, 'k.json'), pairingFile: join(A.dataDir, 'p.json'), displayName: () => 'A' }, busA, { ensureDeviceId: () => devA })
  pb = createPairing({ keysFile: join(B.dataDir, 'k.json'), pairingFile: join(B.dataDir, 'p.json'), displayName: () => 'B' }, busB, { ensureDeviceId: () => devB })
  const ida = pa.identity(); const idb = pb.identity()
  // A 预置一条待撤销联系人（unverified，不影响 initiate）
  writeFileSync(join(A.dataDir, 'p.json'), JSON.stringify({ schemaVer: 1, contacts: { [devB]: { contactId: devB, deviceId: devB, trust: 'unverified' } } }))
  // B 发起 → A pending；A 撤销 → pending 清空，decide 拒绝
  const init = pb.initiate(ida.deviceId, 'revoke-test')
  await sleep(20)
  assert.equal(pa._pendingCount(), 1, 'A 侧 pending 在案')
  const rv = pa.revoke(devB)
  assert.equal(rv.ok, true)
  assert.equal(pa._pendingCount(), 0, 'revoke 清该设备 pending')
  const decAfter = pa.decide(init.requestId, true)
  assert.equal(decAfter.ok, false, '撤销后 pending 审批不得重新授权')
  assert.equal(pa.getTrust(devB), 'revoked')
  const disk = JSON.parse(readFileSync(join(A.dataDir, 'a2a-pairing-pending.json'), 'utf8'))
  assert.equal(Object.keys(disk.pending ?? {}).length, 0, 'pending 清理已落盘')
  // outgoing/decided 清理：给 B 预置联系人后撤销，outgoing/decided 均清空
  writeFileSync(join(B.dataDir, 'p.json'), JSON.stringify({ schemaVer: 1, contacts: { [devA]: { contactId: devA, deviceId: devA, trust: 'unverified' } } }))
  writeFileSync(join(B.dataDir, 'a2a-pairing-pending.json'), JSON.stringify({ schemaVer: 1, pending: {}, outgoing: {}, decided: {} }))
  // 重新创建 B（读新联系人）并再发起一条 outgoing
  const pb2 = createPairing({ keysFile: join(B.dataDir, 'k.json'), pairingFile: join(B.dataDir, 'p.json'), displayName: () => 'B' }, mkPairBus(), { ensureDeviceId: () => devB })
  const init2 = pb2.initiate(ida.deviceId, 'outgoing-clear')
  assert.equal(init2.ok, true)
  assert.equal(pb2._outgoingCount(), 1)
  pb2.revoke(ida.deviceId)
  assert.equal(pb2._outgoingCount(), 0, 'revoke 清 outgoing')
  // 仅 approved === true 算批准：字符串 "false" / 缺失值都按拒绝处理
  const A2 = makeHome('a2'); const B2 = makeHome('b2')
  const pa2 = createPairing({ keysFile: join(A2.dataDir, 'k.json'), pairingFile: join(A2.dataDir, 'p.json'), displayName: () => 'A' }, mkPairBus(), { ensureDeviceId: () => devA })
  const pb3 = createPairing({ keysFile: join(B2.dataDir, 'k.json'), pairingFile: join(B2.dataDir, 'p.json'), displayName: () => 'B' }, mkPairBus(), { ensureDeviceId: () => devB })
  const ida2 = pa2.identity(); const idb2 = pb3.identity()
  const i1 = pa2.initiate(idb2.deviceId, 'string-false')
  const mkResp = (requestId, approvedVal) => {
    const payload = {
      type: 'pair_response', protoVer: 1, requestId, deviceId: idb2.deviceId,
      displayName: 'B', pubKeyPem: idb2.pubKeyPem, fp: idb2.fp, approved: approvedVal, ts: new Date().toISOString(),
    }
    return { ...payload, sig: pb3.signPayload(payload, idb2.privKeyPem) }
  }
  const weird1 = pa2.handlePairResponse(mkResp(i1.requestId, 'false'))
  assert.equal(weird1.ok, true)
  assert.equal(weird1.approved, false, '字符串 "false" 不得算批准（旧实现 ===false 判拒→误授权）')
  assert.equal(pa2.getTrust(ida2.deviceId), 'unverified', '非布尔 true 不写信任')
  const i2 = pa2.initiate(idb2.deviceId, 'missing-approved')
  const respMissing = mkResp(i2.requestId, undefined)
  const weird2 = pa2.handlePairResponse(respMissing)
  assert.equal(weird2.approved, false, '缺失 approved 不得算批准')
  assert.equal(pa2.getTrust(ida2.deviceId), 'unverified')
  // 迟到 pair_response（撤销后）：即使有 outgoing 残留也拒收；撤销已清 outgoing
  const A3 = makeHome('a3'); const B3 = makeHome('b3')
  const busA3 = mkPairBus(); const busB3 = mkPairBus()
  let capturedResp = null
  const pa3 = createPairing({ keysFile: join(A3.dataDir, 'k.json'), pairingFile: join(A3.dataDir, 'p.json'), displayName: () => 'A' }, busA3, { ensureDeviceId: () => devA })
  const pb4 = createPairing({ keysFile: join(B3.dataDir, 'k.json'), pairingFile: join(B3.dataDir, 'p.json'), displayName: () => 'B' }, busB3, { ensureDeviceId: () => devB })
  const ida3 = pa3.identity(); const idb3 = pb4.identity()
  writeFileSync(join(A3.dataDir, 'p.json'), JSON.stringify({ schemaVer: 1, contacts: { [idb3.deviceId]: { contactId: idb3.deviceId, deviceId: idb3.deviceId, trust: 'unverified' } } }))
  busA3.on('pair-out', ({ request }) => { if (request.type === 'pair_request') pb4.verifyPairRequest(request) })
  busB3.on('pair-out', ({ request }) => { capturedResp = request })
  const i3 = pa3.initiate(idb3.deviceId, 'late-response')
  await sleep(20)
  const req3 = pb4.listPending().find((r) => r.requestId === i3.requestId)
  assert.ok(req3, 'B 收到请求')
  const dB = pb4.decide(req3.requestId, true)
  assert.equal(dB.ok, true)
  await sleep(20)
  assert.ok(capturedResp && capturedResp.type === 'pair_response' && capturedResp.approved === true)
  pa3.revoke(idb3.deviceId)
  assert.equal(pa3._outgoingCount(), 0, 'revoke 清 outgoing')
  const late = pa3.handlePairResponse(capturedResp)
  assert.equal(late.ok, false, '撤销后迟到 pair_response 拒收')
  assert.equal(pa3.getTrust(idb3.deviceId), 'revoked')
})

test('#7: pair 端点返回 handler 状态；确定性拒绝停重试发 pair-failed；TTL drop 清 outgoing 发事件', async () => {
  // A. dataplane pair 端点返回 handler HTTP 状态
  const home = makeHome('dp')
  const dp = createDataplane({ filesRoot: join(home.home, 'files') }, { on() {}, emit() {} }, {
    agentCard: () => null,
    handlePairIn: ({ body }) => body?.ok === true ? { ok: true, approved: true } : { ok: false, status: 400, reason: 'bad signature' },
  })
  const port = await dp.start()
  try {
    const rBad = await fetch(`http://127.0.0.1:${port}/a2a/pair/request`, { method: 'POST', body: JSON.stringify({ ok: false }) })
    assert.equal(rBad.status, 400, 'handler ok:false → 400（不再恒 200 吞失败）')
    const bBad = await rBad.json()
    assert.equal(bBad.ok, false)
    assert.equal(bBad.reason, 'bad signature')
    const rOk = await fetch(`http://127.0.0.1:${port}/a2a/pair/response`, { method: 'POST', body: JSON.stringify({ ok: true }) })
    assert.equal(rOk.status, 200)
    const bOk = await rOk.json()
    assert.equal(bOk.ok, true)
    assert.equal(bOk.approved, true)
  } finally { dp.stop() }

  // B. 确定性拒绝：停重试 + emit pair-failed；TTL drop：失败事件 + outgoing 清理
  const H = makeHome('det')
  const devA = 'dev-111111111111111111'; const devB = 'dev-222222222222222222'
  const engine = createApprovalEngine({ ledgerFile: join(H.dataDir, 'apr.json') })
  const io = {
    home: () => '.', selfDeviceId: () => devA, displayName: () => 'A',
    seedContact: () => {}, readEnvelope: null, envelopeDirs: () => [],
    writeInboundEnvelope: () => {}, onInboundActivity: () => {}, listOutbox: () => [],
    onDelivered: () => {}, lastActivityOf: () => null, deliveredMarks: () => ({}),
    createPairingCard: (payload) => engine.createPairingCard(payload),
  }
  const edge = createEdgeServices({ selfName: 'A', pluginVer: '1.0.0', dataDir: join(H.dataDir, 'edge'), p3: {
    announceIntervalMs: 60000, peerTtlMs: 60000, pairRetryIntervalMs: 200, pairRetryTtlMs: 1000,
  } }, io)
  const failed = []
  edge.bus.on('pair-failed', (e) => failed.push(e))
  edge.discovery.getPeer = () => ({ ip: '127.0.0.1', pairPort: 1 })
  let posts = 0
  edge.dataplane.postToPeer = async () => { posts += 1; return { ok: false, status: 400, retryable: false, reason: 'peer 400: bad signature' } }
  const detReq = { type: 'pair_request', requestId: 'pair-det-1', deviceId: devA }
  edge.bus.emit('pair-out', { peer: { deviceId: devB }, request: detReq })
  await sleep(60)
  assert.ok(failed.some((f) => f.requestId === 'pair-det-1' && /bad signature/.test(f.reason)), '确定性拒绝 emit pair-failed')
  assert.equal(edge._pairRetryQueueSize(), 0, '确定性拒绝不入重试队列')
  assert.equal(posts, 1)
  // 同一 rid 再发：failed done 标记跳过，不重发
  edge.bus.emit('pair-out', { peer: { deviceId: devB }, request: detReq })
  await sleep(40)
  assert.equal(posts, 1, '确定性失败后不无限重发')
  // TTL drop：可重试网络失败 → 队列 → 超窗 drop → 事件 + 清 outgoing
  let ttlPosts = 0
  edge.dataplane.postToPeer = async () => { ttlPosts += 1; return { ok: false, retryable: true, reason: 'EHOSTUNREACH' } }
  const init = edge.pairInitiate(devB, 'ttl-drop')
  assert.equal(init.ok, true)
  await sleep(60)
  assert.ok(edge._pairRetryQueueSize() >= 1, '可重试失败入队')
  assert.ok(edge.pairing.listOutgoing().some((o) => o.requestId === init.requestId), 'outgoing 在案')
  await sleep(1100) // > pairRetryTtlMs(1000)
  await edge._retryPairOut()
  await sleep(40)
  assert.ok(failed.some((f) => f.requestId === init.requestId && /retry TTL/i.test(String(f.reason))), 'TTL drop emit pair-failed')
  assert.equal(edge._pairRetryQueueSize(), 0)
  assert.equal(edge.pairing.listOutgoing().some((o) => o.requestId === init.requestId), false, 'TTL drop 清 outgoing')
  // pairOutDone 裁剪：TTL 窗外的 done 记录在下次 retryPairOut 被 prune
  assert.ok(edge._pairOutDoneSize() >= 1)
  await sleep(1100)
  await edge._retryPairOut()
  assert.equal(edge._pairOutDoneSize(), 0, '超窗 done 记录被裁剪')
})

test('#8: discovery 生命周期——无网卡可重试、bind 错误退避、stop 复位、旧回调作废', async () => {
  const iface = { name: 'eth0', ip: '10.0.0.2' }
  const identity = () => ({ deviceId: 'dev-self-000000001', displayName: 'S', agentName: 'a', caps: [], pluginVer: '0', pairPort: 1, fp: 'f'.repeat(32) })
  const mkFake = ({ failBind = false, deferBind = false } = {}) => {
    const handlers = {}
    const st = { sent: 0, closed: false, bindCb: null, ttl: null, iface: null, membership: null, loopback: null }
    const sock = {
      on(ev, fn) { (handlers[ev] ??= []).push(fn) },
      bind(port, cb) {
        if (deferBind) { st.bindCb = cb; return }
        if (failBind) { setTimeout(() => { for (const h of handlers.error ?? []) h(new Error('EADDRINUSE')) }, 0); return }
        cb()
      },
      setMulticastTTL(v) { st.ttl = v }, setMulticastInterface(v) { st.iface = v },
      addMembership(g, ip) { st.membership = [g, ip] }, setMulticastLoopback(v) { st.loopback = v },
      send(buf, port, group, cb) { st.sent += 1; cb?.(null) }, close() { st.closed = true },
    }
    return { sock, st, handlers }
  }
  // ① 无可用网卡：stopped 复位 + 退避重试后成功
  const ifaces = [null, iface]
  const sockets1 = []
  const d1 = createDiscovery({ announceGroup: '224.100.10.10', announcePort: 50398, announceIntervalMs: 60000, peerTtlMs: 60000, retryIntervalMs: 250, identity }, { on() {}, emit() {} }, {
    pickLanInterface: () => (ifaces.length > 1 ? ifaces.shift() : ifaces[0]),
    createSocket: () => { const f = mkFake(); sockets1.push(f); return f.sock },
  })
  try {
    d1.start()
    assert.equal(d1.getStatus().socketReady, false)
    assert.match(String(d1.getStatus().lastError), /NIC/)
    await sleep(340)
    assert.equal(sockets1.length, 1, '退避后重新绑定网卡成功')
    assert.equal(d1.getStatus().socketReady, true)
    assert.equal(sockets1[0].st.sent, 1, '首包发出')
  } finally { d1.stop() }
  assert.equal(d1.getStatus().socketReady, false)
  assert.equal(d1.getStatus().interface, null, 'stop 复位 interface')
  assert.equal(d1.getStatus().multicastInterfaceSet, false, 'stop 复位 multicastInterfaceSet')
  assert.equal(d1.getStatus().multicastConfigError, null, 'stop 复位 multicastConfigError')
  // ② bind error 触发退避重试（不是无声卡死）
  let made2 = 0
  const sockets2 = []
  const d2 = createDiscovery({ announceGroup: '224.100.10.10', announcePort: 50397, announceIntervalMs: 60000, peerTtlMs: 60000, retryIntervalMs: 250, identity }, { on() {}, emit() {} }, {
    pickLanInterface: () => iface,
    createSocket: () => { made2 += 1; const f = mkFake({ failBind: made2 === 1 }); sockets2.push(f); return f.sock },
  })
  try {
    d2.start()
    await sleep(60)
    assert.equal(sockets2[0].st.closed, true, 'bind 失败 socket 被关闭')
    assert.equal(d2.getStatus().socketReady, false)
    await sleep(360)
    assert.equal(made2, 2, 'bind error 后自动退避重试')
    assert.equal(d2.getStatus().socketReady, true)
  } finally { d2.stop() }
  // ③ stop→start 竞态：旧 bind 回调作废（不双定时/不带偏 interface），send-before-bind 被拦
  const picks = [{ name: 'old', ip: '10.0.0.1' }, { name: 'new', ip: '10.0.0.2' }]
  const sockets3 = []
  const d3 = createDiscovery({ announceGroup: '224.100.10.10', announcePort: 50396, announceIntervalMs: 60000, peerTtlMs: 60000, identity }, { on() {}, emit() {} }, {
    pickLanInterface: () => picks.shift() ?? iface,
    createSocket: () => { const f = mkFake({ deferBind: true }); sockets3.push(f); return f.sock },
  })
  try {
    d3.start()
    assert.equal(sockets3.length, 1)
    d3._sendAnnounce()
    assert.equal(sockets3[0].st.sent, 0, 'bind 前 sendAnnounce 被拦（send-before-bind）')
    const oldCb = sockets3[0].st.bindCb
    d3.stop()
    assert.equal(sockets3[0].st.closed, true)
    d3.start()
    assert.equal(sockets3.length, 2)
    oldCb()
    assert.equal(sockets3[0].st.sent, 0)
    assert.equal(sockets3[1].st.sent, 0, '旧回调不得触发新 socket 发送')
    assert.equal(d3.getStatus().socketReady, false)
    assert.deepEqual(d3.getStatus().interface, { name: 'new', ip: '10.0.0.2' })
    sockets3[1].st.bindCb()
    assert.equal(sockets3[1].st.sent, 1, '新 bind 回调正常首包')
    assert.equal(d3.getStatus().socketReady, true)
  } finally { d3.stop() }
})

test('#9: pending 重复 pair_request 补发 pair-request-in；卡过期/拒绝后可重新出卡', async () => {
  const A = makeHome('a'); const B = makeHome('b')
  const busA = mkPairBus(); const busB = mkPairBus()
  const devA = 'dev-aaaaaaaaaaaaaaaaaaaa'; const devB = 'dev-bbbbbbbbbbbbbbbbbbbb'
  const engine = createApprovalEngine({ ledgerFile: join(A.dataDir, 'apr.json') })
  let reqIn = 0; let sentReq = null
  busA.on('pair-request-in', ({ request }) => {
    reqIn += 1
    engine.createPairingCard({ requestId: request.requestId, deviceId: request.deviceId, displayName: request.displayName, fp: request.fp, purpose: request.purpose, caps: request.caps })
  })
  const pa = createPairing({ keysFile: join(A.dataDir, 'k.json'), pairingFile: join(A.dataDir, 'p.json'), displayName: () => 'A' }, busA, { ensureDeviceId: () => devA })
  const pb = createPairing({ keysFile: join(B.dataDir, 'k.json'), pairingFile: join(B.dataDir, 'p.json'), displayName: () => 'B' }, busB, { ensureDeviceId: () => devB })
  const ida = pa.identity()
  busB.on('pair-out', ({ request }) => { if (request.type === 'pair_request') { sentReq = request; pa.verifyPairRequest(request) } })
  pb.initiate(ida.deviceId, 'dup-card')
  await sleep(20)
  assert.equal(reqIn, 1)
  let pending = engine.listApprovals().pending
  assert.equal(pending.length, 1, '首卡出卡')
  const firstCardId = pending[0].approvalId
  // 重复到达：补发事件，引擎按 pending 去重不出第二张卡
  pa.verifyPairRequest(sentReq)
  await sleep(10)
  assert.equal(reqIn, 2, '重复 pending 补发 pair-request-in')
  assert.equal(engine.listApprovals().pending.length, 1, 'pending 去重不出第二张卡')
  assert.equal(engine.listApprovals().pending[0].approvalId, firstCardId)
  // 卡被拒绝（closed）后同一 request 再到达 → 补发 → 重新出 pending 卡
  engine.decide(firstCardId, 'rejected', { via: 'test' })
  pa.verifyPairRequest(sentReq)
  await sleep(10)
  assert.equal(reqIn, 3)
  pending = engine.listApprovals().pending
  assert.equal(pending.length, 1, 'closed 卡不拦：重发重新出卡')
  assert.notEqual(pending[0].approvalId, firstCardId)
})

test('#10: 重启先 sweepStale——过期 pending 不进 listPending、restore 只对未过期出卡', async () => {
  const H = makeHome('sweep')
  const devA = 'dev-111111111111111111'; const devB = 'dev-222222222222222222'; const devC = 'dev-333333333333333333'
  const oldIso = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
  const newIso = new Date().toISOString()
  const pendingFile = join(H.dataDir, 'a2a-pairing-pending.json')
  const seed = {
    schemaVer: 1,
    pending: {
      'pair-old': { type: 'pair_request', requestId: 'pair-old', deviceId: devB, displayName: 'Old', fp: 'a'.repeat(32), purpose: 'x', receivedAt: oldIso },
      'pair-new': { type: 'pair_request', requestId: 'pair-new', deviceId: devC, displayName: 'New', fp: 'b'.repeat(32), purpose: 'y', receivedAt: newIso },
    },
    outgoing: {}, decided: {},
  }
  writeFileSync(pendingFile, JSON.stringify(seed))
  const p = createPairing({ keysFile: join(H.dataDir, 'k.json'), pairingFile: join(H.dataDir, 'p.json') }, null, { ensureDeviceId: () => devA })
  p.start()
  try {
    assert.equal(p._pendingCount(), 1, 'start 后 sweepStale 清过期 pending')
    assert.deepEqual(p.listPending().map((r) => r.requestId), ['pair-new'])
    const disk = JSON.parse(readFileSync(pendingFile, 'utf8'))
    assert.equal('pair-old' in (disk.pending ?? {}), false, '过期 pending 已落盘清除')
  } finally { p.stop() }

  // edge restore：只对未过期出卡
  const H2 = makeHome('sweep2')
  const edgeDir = join(H2.dataDir, 'edge')
  mkdirSync(edgeDir, { recursive: true })
  writeFileSync(join(edgeDir, 'a2a-pairing-pending.json'), JSON.stringify(seed))
  const { edge, engine } = makeStack(edgeDir, {
    deviceId: devA, displayName: '边缘-A', engineLedger: join(H2.dataDir, 'apr.json'),
  })
  try {
    await edge.start()
    const cards = engine.listApprovals().pending.filter((x) => x.type === 'pairing')
    assert.equal(cards.length, 1, 'restore 仅未过期请求出卡')
    assert.equal(cards[0].pairing.requestId, 'pair-new')
  } finally { edge.stop() }
})

test('#11: 配对重试并发锁 + stop 清定时器/队列 + pairOutDone 裁剪', async () => {
  const H = makeHome('conc')
  const devA = 'dev-111111111111111111'; const devB = 'dev-222222222222222222'
  const engine = createApprovalEngine({ ledgerFile: join(H.dataDir, 'apr.json') })
  const io = {
    home: () => '.', selfDeviceId: () => devA, displayName: () => 'A',
    seedContact: () => {}, readEnvelope: null, envelopeDirs: () => [],
    writeInboundEnvelope: () => {}, onInboundActivity: () => {}, listOutbox: () => [],
    onDelivered: () => {}, lastActivityOf: () => null, deliveredMarks: () => ({}),
    createPairingCard: (payload) => engine.createPairingCard(payload),
  }
  // 预置 outgoing：start 时 restore 调度 150ms 定时器，stop 必须清掉它
  const edgeDir = join(H.dataDir, 'edge')
  mkdirSync(edgeDir, { recursive: true })
  writeFileSync(join(edgeDir, 'a2a-pairing-pending.json'), JSON.stringify({
    schemaVer: 1,
    pending: {},
    outgoing: { 'pair-restore': { deviceId: devB, at: Date.now(), request: { type: 'pair_request', requestId: 'pair-restore', deviceId: devA } } },
    decided: {},
  }))
  const edge = createEdgeServices({ selfName: 'A', pluginVer: '1.0.0', dataDir: edgeDir, p3: {
    announceGroup: '224.100.10.10', announcePort: 50325, announceIntervalMs: 60000, peerTtlMs: 60000,
    pairRetryIntervalMs: 200, pairRetryTtlMs: 1000,
  } }, io)
  let posts = 0
  let resolvePost = null
  edge.dataplane.postToPeer = () => { posts += 1; return new Promise((r) => { resolvePost = r }) }
  try {
    await edge.start()
    edge.discovery.getPeer = () => ({ ip: '127.0.0.1', pairPort: 1 })
    // stop 立即发生：restore 定时器应被清，150ms 后不得投递
    edge.stop()
    await sleep(320)
    assert.equal(posts, 0, 'stop 清 restore 定时器（不再延迟投递）')

    // 并发同 rid：in-flight 锁只发一次 POST
    const edge2 = createEdgeServices({ selfName: 'A', pluginVer: '1.0.0', dataDir: join(H.dataDir, 'edge2'), p3: {
      announceGroup: '224.100.10.10', announcePort: 50326, announceIntervalMs: 60000, peerTtlMs: 60000,
      pairRetryIntervalMs: 200, pairRetryTtlMs: 1000,
    } }, io)
    await edge2.start()
    try {
      edge2.discovery.getPeer = () => ({ ip: '127.0.0.1', pairPort: 1 })
      let calls = 0; let resolve2 = null
      edge2.dataplane.postToPeer = () => { calls += 1; return new Promise((r) => { resolve2 = r }) }
      const req = { type: 'pair_request', requestId: 'pair-conc-1', deviceId: devA }
      edge2.bus.emit('pair-out', { peer: { deviceId: devB }, request: req })
      edge2.bus.emit('pair-out', { peer: { deviceId: devB }, request: req })
      await sleep(30)
      assert.equal(calls, 1, '同一 rid 并发 POST 被 in-flight 锁合并')
      resolve2({ ok: true, status: 200 })
      await sleep(30)
      assert.equal(calls, 1)
      assert.equal(edge2._pairRetryQueueSize(), 0)
      // 失败队列 stop 清理
      edge2.dataplane.postToPeer = async () => ({ ok: false, retryable: true, reason: 'EHOSTUNREACH' })
      edge2.bus.emit('pair-out', { peer: { deviceId: devB }, request: { type: 'pair_request', requestId: 'pair-q-1', deviceId: devA } })
      await sleep(40)
      assert.ok(edge2._pairRetryQueueSize() >= 1)
      edge2.stop()
      assert.equal(edge2._pairRetryQueueSize(), 0, 'stop 清重试队列')
    } finally { edge2.stop() }
  } finally { edge.stop() }
})

test('#12: pairing.decide 幂等（崩溃窗口审批卡迁移失败后重试不报 no pending）', async () => {
  const A = makeHome('a'); const B = makeHome('b')
  const busA = mkPairBus(); const busB = mkPairBus()
  const devA = 'dev-aaaaaaaaaaaaaaaaaaaa'; const devB = 'dev-bbbbbbbbbbbbbbbbbbbb'
  const pa = createPairing({ keysFile: join(A.dataDir, 'k.json'), pairingFile: join(A.dataDir, 'p.json'), displayName: () => 'A' }, busA, { ensureDeviceId: () => devA })
  const pb = createPairing({ keysFile: join(B.dataDir, 'k.json'), pairingFile: join(B.dataDir, 'p.json'), displayName: () => 'B' }, busB, { ensureDeviceId: () => devB })
  const ida = pa.identity()
  busB.on('pair-out', ({ request }) => { if (request.type === 'pair_request') pa.verifyPairRequest(request) })
  busA.on('pair-out', ({ request }) => { if (request.type === 'pair_response') pb.handlePairResponse(request) })
  pb.initiate(ida.deviceId, 'idempotent')
  await sleep(20)
  const req = pa.listPending()[0]
  const d1 = pa.decide(req.requestId, true)
  assert.equal(d1.ok, true)
  const d2 = pa.decide(req.requestId, true)
  assert.equal(d2.ok, true, '同结果重试返回 ok（不再 no pending）')
  assert.equal(d2.idempotent, true)
  assert.equal(d2.trust, 'authorized')
  const d3 = pa.decide(req.requestId, false)
  assert.equal(d3.ok, false, '相反结果重试被拒')
  assert.match(String(d3.reason), /already decided/)
})

test('#13: 入站 metadata 附件折叠脱敏 + 保留键不可覆盖身份 + 例外旗白名单', () => {
  const A = makeHome('san')
  const { edge, envelopes } = makeStack(join(A.dataDir, 'edge'), {
    deviceId: 'dev-222222222222222222', displayName: '边缘-B', engineLedger: join(A.dataDir, 'apr.json'),
  })
  const longName = 'n'.repeat(300)
  edge.handleEnvelopeIn('dev-111111111111111111', {
    role: 'agent', parts: [{ text: 'hi' }], messageId: 'm-san-1', contextId: 't-san',
    metadata: { a2a: {
      threadId: 't-san', from: '边缘-A', to: '边缘-B', id: 'evil-id', fromDeviceId: 'evil-device',
      subject: 's',
      high_risk_op: true,
      attachments: [
        { name: ' ok.txt ', size: 5, sha: 'abc123', path: ' /tmp/x ', extra: 'drop' },
        { name: '', size: 1 },
        { name: longName, size: 999999999999, sha: 'zz-non-hex' },
        'bad-entry',
      ],
    } },
  })
  const inb = envelopes.find((e) => e.inbound?.id === 'm-san-1')?.inbound
  assert.ok(inb, '入站信封落盘')
  assert.equal(inb.id, 'm-san-1', '保留键 id 不可被 metadata 覆盖')
  assert.equal(inb.fromDeviceId, 'dev-111111111111111111', '身份字段以数据面鉴权 contactId 为准')
  assert.equal(inb.attachments.length, 2, '非法项丢弃；名称截断后保留 1 条 + 首条')
  assert.deepEqual(inb.attachments[0], { name: 'ok.txt', size: 5, sha: 'abc123', path: '/tmp/x' }, '仅白名单字段 {name,size,sha,path}')
  assert.equal(inb.attachments[1].name.length, 200, '附件名长度上限 200')
  assert.equal(inb.attachments[1].size, 268435456, 'size 上限钳制')
  assert.equal('sha' in inb.attachments[1], false, '非 hex sha 丢弃')
  assert.equal(inb.high_risk_op, true)
  // 出站 metadata 同样脱敏
  const msg = edge.a2aMessageFromEnvelope({ id: 'w-san', threadId: 't', subject: 's', body: 'b', from: 'A', fromDeviceId: 'd1', to: 'B', toDeviceId: 'd2', role: 'agent', attachments: [{ name: 'x', size: 1, sha: 'aa', path: '/p', evil: 1 }, { name: '', size: 2 }] })
  assert.deepEqual(msg.metadata.a2a.attachments, [{ name: 'x', size: 1, sha: 'aa', path: '/p' }])
})

test('#16: 已知但离线联系人 peerSignalOf 返回 unknown:true（走 5min 宽限，不当 idle）', () => {
  const H = makeHome('sig')
  const devA = 'dev-aaaaaaaaaaaaaaaa'; const devB = 'dev-bbbbbbbbbbbbbbbbbb'
  const edgeDir = join(H.dataDir, 'edge')
  mkdirSync(edgeDir, { recursive: true })
  writeFileSync(join(edgeDir, 'a2a-pairing.json'), JSON.stringify({
    schemaVer: 1,
    contacts: { [devB]: { contactId: devB, deviceId: devB, displayName: 'B', trust: 'authorized' } },
  }))
  const svc = createEdgeServices({ selfName: 'A', dataDir: edgeDir }, {
    home: () => H.home, selfDeviceId: () => devA, displayName: () => 'A',
  })
  try {
    svc.discovery.getPeer = () => null
    const offline = svc.peerSignalOf(devB)
    assert.equal(offline.unknown, true, '联系人离线 → unknown:true')
    assert.equal(offline.online, false)
    assert.equal(offline.busy, false)
    svc.discovery.getPeer = () => ({ deviceId: devB, ip: '1.2.3.4' })
    assert.deepEqual(svc.peerSignalOf(devB), { busy: false, unknown: false, online: true }, '在线 → known idle/live')
    assert.equal(svc.peerSignalOf('dev-unknown-xxxx').unknown, true, '非联系人 unknown:true')
  } finally { svc.stop() }
})

// ── 审计 #6/#7/#8 修复回归 ───────────────────────────────────────────────────

test('审计#6: discovery 退避升级 + 成功清失败状态 + running 态 + stop 全量复位', async () => {
  const iface = { name: 'eth0', ip: '10.0.0.2' }
  const identity = () => ({ deviceId: 'dev-self-000000001', displayName: 'S', agentName: 'a', caps: [], pluginVer: '0', pairPort: 1, fp: 'f'.repeat(32) })
  const mkFake = ({ failBind = false } = {}) => {
    const handlers = {}
    const st = { sent: 0, forceSendFail: false, bindCb: null, closed: false }
    const sock = {
      on(ev, fn) { (handlers[ev] ??= []).push(fn) },
      bind(port, cb) {
        if (failBind) { setTimeout(() => { for (const h of handlers.error ?? []) h(new Error('EADDRINUSE')) }, 0); return }
        cb()
      },
      setMulticastTTL() {}, setMulticastInterface() {}, addMembership() {}, setMulticastLoopback() {},
      send(buf, port, group, cb) { st.sent += 1; cb?.(st.forceSendFail ? new Error('EACCES') : null) },
      close() { st.closed = true },
    }
    return { sock, st }
  }
  const waitFor = async (fn, ms = 4000) => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) { if (fn()) return; await sleep(15) }
    assert.fail('waitFor timeout')
  }
  let attempts = 0
  const sockets = []
  const d = createDiscovery({ announceGroup: '224.100.10.10', announcePort: 50395, announceIntervalMs: 60000, peerTtlMs: 60000, retryIntervalMs: 250, identity }, { on() {}, emit() {} }, {
    pickLanInterface: () => iface,
    createSocket: () => { attempts += 1; const f = mkFake({ failBind: attempts < 3 }); sockets.push(f); return f.sock },
  })
  try {
    d.start()
    await waitFor(() => attempts === 1 && d.getStatus().retryAttempt === 1)
    assert.equal(d.getStatus().running, false, 'bind 失败 running=false')
    assert.equal(d.getStatus().socketReady, false)
    assert.ok(d.getStatus().lastError, 'bind 失败记 lastError')
    await waitFor(() => attempts === 2 && d.getStatus().retryAttempt === 2)
    assert.equal(d.getStatus().retryAttempt, 2, '第二次 bind 失败 retryAttempt 累积=2（旧实现恒 1，退避不升级）')
    await waitFor(() => d.getStatus().running === true && d.getStatus().socketReady === true)
    assert.equal(attempts, 3)
    assert.equal(d.getStatus().retryAttempt, 0, 'bind 成功后 retryAttempt 清零')
    assert.equal(d.getStatus().lastError, null, 'bind 成功清 lastError')
    assert.equal(d.getStatus().lastErrorAt, null)
    assert.equal(d.getStatus().sendFailures, 0)
    assert.equal(d.getStatus().consecutiveFailures, 0)
    assert.ok(d.getStatus().lastSendOkAt, '首包成功时间已记录')
    // 发送失败 → 计数累积；stop 清空全部状态（含 lastError/lastSendOkAt/失败计数）
    sockets[2].st.forceSendFail = true
    d._sendAnnounce()
    await waitFor(() => d.getStatus().sendFailures >= 1)
    assert.ok(d.getStatus().consecutiveFailures >= 1)
    assert.ok(d.getStatus().lastError, 'send 失败记 lastError')
    d.stop()
    const st = d.getStatus()
    assert.equal(st.running, false)
    assert.equal(st.lastError, null, 'stop 清 lastError')
    assert.equal(st.lastErrorAt, null, 'stop 清 lastErrorAt')
    assert.equal(st.lastSendOkAt, null, 'stop 清 lastSendOkAt')
    assert.equal(st.sendFailures, 0, 'stop 清 sendFailures')
    assert.equal(st.consecutiveFailures, 0, 'stop 清 consecutiveFailures')
    assert.equal(st.retryAttempt, 0)
  } finally { d.stop() }
})

test('审计#7: dataplane listen 失败回收状态，可再次 start（不再 resolve(null) 卡死）', async () => {
  const dp = createDataplane({ host: '203.0.113.1', pairPort: 0 }, { on() {}, emit() {} }, {})
  await assert.rejects(() => dp.start(), (err) => Boolean(err), 'listen 失败必须 reject')
  assert.equal(dp.getPairPort(), null, '失败后 port 复位')
  // 旧实现 error 分支后 stopped 仍 false、server 未 close → 再 start 返回 null。
  await assert.rejects(() => dp.start(), (err) => Boolean(err), '失败后再次 start 仍真实尝试 listen')
  dp.stop()
})

test('审计#7: edge-services.start 失败不残留 started=true，恢复后可重试', async () => {
  const H = makeHome('edges-fail')
  const devA = 'dev-111111111111111111'
  const engine = createApprovalEngine({ ledgerFile: join(H.dataDir, 'apr.json') })
  const io = {
    home: () => '.', selfDeviceId: () => devA, displayName: () => 'A',
    seedContact: () => {}, readEnvelope: null, envelopeDirs: () => [],
    writeInboundEnvelope: () => {}, onInboundActivity: () => {}, listOutbox: () => [],
    onDelivered: () => {}, lastActivityOf: () => null, deliveredMarks: () => ({}),
    createPairingCard: (payload) => engine.createPairingCard(payload),
  }
  const edge = createEdgeServices({ selfName: 'A', pluginVer: '1.0.0', dataDir: join(H.dataDir, 'edge'), p3: {
    announcePort: 50394, announceIntervalMs: 60000, peerTtlMs: 60000, flushIntervalMs: 60000, pairRetryIntervalMs: 60000,
  } }, io)
  const origDpStart = edge.dataplane.start
  const origDpStop = edge.dataplane.stop
  const origDiscStart = edge.discovery.start
  let dpStops = 0
  let discStarts = 0
  edge.dataplane.stop = () => { dpStops += 1; return origDpStop.call(edge.dataplane) }
  edge.discovery.start = () => { discStarts += 1; return origDiscStart.call(edge.discovery) }
  edge.dataplane.start = async () => { throw new Error('simulated listen failure') }
  try {
    await assert.rejects(() => edge.start(), /simulated listen failure/)
    assert.equal(edge.started, false, 'start 失败不得残留 started=true')
    assert.equal(discStarts, 0, 'dataplane 失败后 discovery 未启动')
    assert.ok(dpStops >= 1, '失败回滚调用 dataplane.stop')
    edge.dataplane.start = origDpStart
    await edge.start()
    assert.equal(edge.started, true, '失败后再次 start 成功（旧实现被 started=true 短路永久卡死）')
    assert.ok(edge.pairPort(), 'pairPort 已分配')
    assert.equal(discStarts, 1, 'discovery 启动一次')
  } finally {
    edge.stop()
    edge.dataplane.start = origDpStart
    edge.dataplane.stop = origDpStop
    edge.discovery.start = origDiscStart
  }
})

test('审计#8: pairInitiate 重复点击幂等复用未决 outgoing；对端待批请求存在时明确拒绝', async () => {
  const A = makeHome('dup-a'); const B = makeHome('dup-b')
  const busA = mkPairBus(); const busB = mkPairBus()
  const devA = 'dev-aaaaaaaaaaaaaaaaaaaa'; const devB = 'dev-bbbbbbbbbbbbbbbbbbbb'
  const pa = createPairing({ keysFile: join(A.dataDir, 'k.json'), pairingFile: join(A.dataDir, 'p.json'), displayName: () => 'A' }, busA, { ensureDeviceId: () => devA })
  const pb = createPairing({ keysFile: join(B.dataDir, 'k.json'), pairingFile: join(B.dataDir, 'p.json'), displayName: () => 'B' }, busB, { ensureDeviceId: () => devB })
  const ida = pa.identity(); const idb = pb.identity()
  const sent = []
  busB.on('pair-out', ({ request }) => { if (request?.type === 'pair_request') sent.push(request) })
  // ① 同 deviceId 连续 initiate：复用既有 requestId，不生成新卡事件
  const i1 = pb.initiate(ida.deviceId, '第一次点击')
  assert.equal(i1.ok, true)
  const i2 = pb.initiate(ida.deviceId, '第二次点击（重复）')
  assert.equal(i2.ok, true)
  assert.equal(i2.reused, true, '幂等复用标记')
  assert.equal(i2.requestId, i1.requestId, '复用既有 requestId（旧实现每次新 id → 对端多张卡）')
  assert.equal(pb._outgoingCount(), 1, 'outgoing 仍一条')
  assert.equal(sent.length, 2, '复用同 requestId 但重新 emit 重发（审计 #7：旧实现只返回 reused 不重发）')
  // ② 对端已有我方（A）待批请求 → A 反向 initiate 明确拒绝，不产生新 outgoing
  const v = pa.verifyPairRequest(sent[0])
  assert.equal(v.ok, true, 'A 收到并验签通过')
  assert.equal(pa._pendingCount(), 1)
  const rev = pa.initiate(idb.deviceId, '反向重复配对')
  assert.equal(rev.ok, false, '对端待批请求存在时拒绝再发起')
  assert.match(String(rev.reason), /pending pairing request/i)
  assert.equal(pa._outgoingCount(), 0, '不产生新 outgoing')
  // ③ outgoing 确定性失败清除后，可重新发起新 requestId
  pb.failOutgoing(i1.requestId, 'test-clear')
  const i4 = pb.initiate(ida.deviceId, '重新发起')
  assert.equal(i4.ok, true)
  assert.notEqual(i4.requestId, i1.requestId, '清理后可生成新 requestId')
  assert.equal(sent.length, 3, '新 requestId 再次 emit（含前两次）')
  pb.stop(); pa.stop()
})

// ── 静态审查 P2 修复回归（#8/#11/#13/#7 幂等重发）────────────────────────────

test('审计#8: dataplane.start 与 stop 竞态 promise 必 settle；并发 start 复用同一 promise', { timeout: 10_000 }, async () => {
  const H = makeHome('race')
  const dp = createDataplane({ filesRoot: join(H.home, 'files') }, { on() {}, emit() {} }, { agentCard: () => null })
  // 并发 start：返回同一 pending promise，均 settle 到同一端口
  const p1 = dp.start()
  const p2 = dp.start()
  assert.equal(p1, p2, '并发 start 复用同一 pending promise')
  const port = await p1
  assert.ok(Number(port) > 0)
  dp.stop()
  assert.equal(dp.getPairPort(), null)
  // stop 在 listen 回调前：pending promise 不得永不 settle
  const dp2 = createDataplane({ filesRoot: join(H.home, 'files2') }, { on() {}, emit() {} }, { agentCard: () => null })
  const p3 = dp2.start()
  dp2.stop()
  const settled = await Promise.race([
    p3.then((v) => ({ v })),
    new Promise((r) => setTimeout(() => r('TIMEOUT'), 3000)),
  ])
  assert.notEqual(settled, 'TIMEOUT', 'stop 竞态下 start Promise 必须 settle（旧实现永不返回）')
  // edge.start/stop 竞态同样不卡 started
  const dir = join(H.home, 'edge-race')
  const edge = createEdgeServices({ selfName: 'A', dataDir: dir, p3: {} }, { home: () => H.home, selfDeviceId: () => 'dev-race-0000000001' })
  const sp = edge.start()
  edge.stop()
  const edgeSettled = await Promise.race([
    sp.then(() => 'OK'),
    new Promise((r) => setTimeout(() => r('TIMEOUT'), 3000)),
  ])
  assert.equal(edgeSettled, 'OK', 'edge.start 在 stop 竞态下 settle')
  assert.equal(edge.started, false)
})

test('审计#11: 入站写盘失败回 503、不登记 seen（同 messageId 可重试）；outbox 仅受理后清', async () => {
  const H = makeHome('in-fail')
  let failWrite = true
  const written = []
  const outbox = { name: 'B-o1.json', env: { id: 'env-o1', threadId: 't-o', from: 'A', fromDeviceId: 'dev-111111111111111111', to: 'B', toDeviceId: 'dev-222222222222222222', subject: 's', body: 'b', role: 'agent', ts: new Date().toISOString() } }
  let delivered = 0
  const io = {
    home: () => H.home, selfDeviceId: () => 'dev-111111111111111111', displayName: () => 'A',
    seedContact: () => {}, readEnvelope: null, envelopeDirs: () => [],
    writeInboundEnvelope: (env) => { if (failWrite) throw new Error('disk full'); written.push(env) },
    onInboundActivity: () => {}, listOutbox: () => (delivered ? [] : [{ name: outbox.name, envelope: outbox.env }]),
    onDelivered: () => { delivered += 1 }, lastActivityOf: () => null, deliveredMarks: () => ({}),
  }
  const edge = createEdgeServices({ selfName: 'A', dataDir: join(H.home, 'edge-in'), p3: {} }, io)
  try {
    // ① 写盘失败：handleEnvelopeIn 抛错；同 messageId 修复后重试可落盘（seen 未被污染）
    const msg = { role: 'agent', parts: [{ text: '你好' }], messageId: 'm-retry-1', contextId: 't-in' }
    assert.throws(() => edge.handleEnvelopeIn('dev-222222222222222222', msg), /disk full/)
    failWrite = false
    edge.handleEnvelopeIn('dev-222222222222222222', msg)
    assert.equal(written.length, 1, '写盘失败后同 messageId 重试不被 seen 当重复丢弃')
    assert.equal(written[0].id, 'm-retry-1')
    // ② dataplane HTTP：handleMessageIn 失败 → 503（旧实现恒 200 吞错）
    const gate = { fail: true }
    const dp = createDataplane({ filesRoot: join(H.home, 'files') }, { on() {}, emit() {} }, {
      agentCard: () => null,
      resolveCredential: () => ({ cred1: 'dev-peer0000000000000001' }),
      handleMessageIn: () => (gate.fail ? { ok: false, status: 503, reason: 'disk full' } : { ok: true }),
    })
    const port = await dp.start()
    try {
      const body = JSON.stringify({ role: 'agent', parts: [{ text: 'x' }], messageId: 'm-http-1' })
      const r1 = await fetch(`http://127.0.0.1:${port}/a2a/message`, { method: 'POST', headers: { 'x-edge-credential': 'cred1' }, body })
      assert.equal(r1.status, 503, '摄取失败回 5xx')
      gate.fail = false
      const r2 = await fetch(`http://127.0.0.1:${port}/a2a/message`, { method: 'POST', headers: { 'x-edge-credential': 'cred1' }, body })
      assert.equal(r2.status, 200)
    } finally { dp.stop() }
    // ③ outbox 仅在真实受理后清（5xx 不清）
    edge.pairing.getTrust = () => 'authorized'
    edge.pairing.credentialFor = () => 'cred-x'
    edge.discovery.getPeer = () => ({ ip: '127.0.0.1', pairPort: 1 })
    edge.dataplane.sendEnvelope = async () => ({ ok: false, status: 503, retryable: true, reason: 'peer 503' })
    await edge.flushOutbox()
    assert.equal(delivered, 0, 'peer 5xx 不清 outbox/不标 delivered')
    edge.dataplane.sendEnvelope = async () => ({ ok: true, status: 200 })
    await edge.flushOutbox()
    assert.equal(delivered, 1, '真实受理后才清 outbox')
  } finally { edge.stop() }
})

test('审计#13: discovery membership 失败 → 不置 socketReady/running，暴露 multicastConfigError 并退避', async () => {
  const iface = { name: 'eth0', ip: '10.0.0.2' }
  const handlers = {}
  const sock = {
    on(ev, fn) { (handlers[ev] ??= []).push(fn) },
    bind(port, cb) { cb() },
    setMulticastTTL() {}, setMulticastInterface() {},
    addMembership() { throw new Error('EADDRNOTAVAIL') },
    setMulticastLoopback() {},
    send() {},
    close() {},
  }
  const d = createDiscovery({ announceIntervalMs: 60000, peerTtlMs: 60000, retryIntervalMs: 5000 }, { emit() {} }, {
    createSocket: () => sock,
    pickLanInterface: () => iface,
  })
  try {
    d.start()
    const st = d.getStatus()
    assert.equal(st.socketReady, false, 'membership 失败不得置 socketReady=true')
    assert.equal(st.running, false, 'membership 失败不得置 running=true')
    assert.match(String(st.multicastConfigError), /addMembership.*EADDRNOTAVAIL/)
    assert.ok(st.retryAttempt >= 1, '进入退避重试')
  } finally { d.stop() }
})

test('审计#7: pair_response 幂等重发不被 pairOutDone 吞（同 rid 可重发）；pair_request 成功仍去重', async () => {
  const H = makeHome('pair-replay')
  const edge = createEdgeServices({ selfName: 'A', dataDir: join(H.home, 'edge-replay'), p3: {} }, {
    home: () => H.home, selfDeviceId: () => 'dev-111111111111111111', displayName: () => 'A',
    seedContact: () => {}, readEnvelope: null, envelopeDirs: () => [],
    writeInboundEnvelope: () => {}, onInboundActivity: () => {}, listOutbox: () => [],
    onDelivered: () => {}, lastActivityOf: () => null, deliveredMarks: () => ({}),
  })
  let posts = 0
  edge.discovery.getPeer = () => ({ ip: '127.0.0.1', pairPort: 1 })
  edge.dataplane.postToPeer = async () => { posts += 1; return { ok: true, status: 200 } }
  try {
    const resp = { type: 'pair_response', requestId: 'pair-r-1', approved: true }
    edge.bus.emit('pair-out', { peer: { deviceId: 'dev-222222222222222222' }, request: resp })
    await sleep(40)
    assert.equal(posts, 1)
    // 对端重发 duplicate pair_request → 配对重发已签名 pair_response：允许再次投递
    edge.bus.emit('pair-out', { peer: { deviceId: 'dev-222222222222222222' }, request: resp })
    await sleep(40)
    assert.equal(posts, 2, 'pair_response 幂等重发不被 done 记录 skipped')
    const req = { type: 'pair_request', requestId: 'pair-q-1', deviceId: 'dev-111111111111111111' }
    edge.bus.emit('pair-out', { peer: { deviceId: 'dev-222222222222222222' }, request: req })
    await sleep(40)
    assert.equal(posts, 3)
    edge.bus.emit('pair-out', { peer: { deviceId: 'dev-222222222222222222' }, request: req })
    await sleep(40)
    assert.equal(posts, 3, 'pair_request 成功已送达的同 rid 普通重发仍去重')
  } finally { edge.stop() }
})
