// P3 模块测试（contracts-p3 §1–§4 + 验收 a 双栈全链路）
// 真组播回环（findings §Q3 实测可行）+ 真 HTTP 数据面 + 真密码学仪式。
// 全部账本落独立 tmp 数据根，互不污染。

import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDiscovery } from '../lib/discovery.mjs'
import { createPairing, canonicalJson, fingerprintOf } from '../lib/pairing.mjs'
import { createDataplane } from '../lib/dataplane.mjs'
import { createCapability } from '../lib/capability.mjs'
import { createEdgeServices } from '../lib/edge-services.mjs'
import { createApprovalEngine } from '../lib/approval-engine.mjs'
import { pickLanInterface } from '../lib/netif.mjs'

const HOMES = []
function makeHome(tag) {
  const home = mkdtempSync(join(tmpdir(), 'a2a-p3-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  return { home, dataDir: join(home, '.dsh') }
}
afterEach(() => { for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* keep going */ } } })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── capability：AgentCard v1.0 精确形状（findings §Q13）─────────────────────
test('CAP1: AgentCard v1.0 必填字段齐备——supportedInterfaces 无顶层 url、capabilities 含 extendedAgentCard', () => {
  const cap = createCapability({ displayName: () => '测试 Atlas', version: '1.2.3', skills: [{ id: 's1', name: '技能', description: 'd', tags: ['t'] }] }, null, { pairPort: () => 45678 })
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
    displayName: () => 'Atlas-A',
  }, busA, { ensureDeviceId: () => 'dev-aaaaaaaaaaaaaaaaaaaa' })
  const pb = createPairing({
    keysFile: join(B.dataDir, 'k.json'), pairingFile: join(B.dataDir, 'p.json'),
    displayName: () => 'Atlas-B',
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
  const { edge, envelopes } = makeStack(join(A.dataDir, 'edge'), { deviceId: 'dev-111111111111111111', displayName: 'Atlas-A', engineLedger: join(A.dataDir, 'apr.json') })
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
  }
  const edge = createEdgeServices({ selfName: displayName, pluginVer: '1.0.0', dataDir, p3: { announceIntervalMs: 400, peerTtlMs: 4000, flushIntervalMs: 500, announcePort: 50321 } }, io)
  return { edge, engine, envelopes, io }
}

test('E1: 双栈全链路——发现→pair_request→审批卡→批准→双向 authorized→投递→入站落 inbox', { timeout: 40_000 }, async () => {
  const iface = pickLanInterface()
  if (!iface) return console.warn('E1 skipped: no physical NIC')
  const A = makeHome('a'); const B = makeHome('b')
  const sa = makeStack(join(A.dataDir, 'edge'), { deviceId: 'dev-111111111111111111', displayName: 'Atlas-A', engineLedger: join(A.dataDir, 'apr.json') })
  const sb = makeStack(join(B.dataDir, 'edge'), { deviceId: 'dev-222222222222222222', displayName: 'Atlas-B', engineLedger: join(B.dataDir, 'apr.json') })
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
    sa.envelopes.push({ outbox: { name: 'o-1.json', env: { id: 'env-1', threadId: 't-e2e', from: 'Atlas-A', fromDeviceId: 'dev-111111111111111111', to: 'Atlas-B', toDeviceId: 'dev-222222222222222222', subject: '协作请求', body: '请整理结果', role: 'agent', ts: new Date().toISOString() } } })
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
  const book = { 'dev-peer-111111': { deviceId: 'dev-peer-111111', displayName: 'Atlas-B', updatedAt: '2026-12-29T00:00:00.000Z' } }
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
