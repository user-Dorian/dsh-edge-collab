// 日志系统深化回归（2026-12-29）：
//   U1 logger 核心：error 级 stdout 路由 / 字段覆盖保护 / 中央脱敏截断 /
//      序列化 fail-open / setLevel 动态过滤；
//   U2 轮转可配（logMaxBytes/logRetention）与默认保留 1 份兼容；
//   U3 坏 JSON 行隔离（缺尾换行时自动补行再追加）；
//   U4 写盘失败节流重试（fileOk 恢复）；
//   PLUGIN boot 字段（pluginVer/selfDeviceId/displayName/dataDir/logLevel）与 logDir 覆盖；
//   PAIR 配对全链事件（keys/initiated/request_received/decided/confirmed/verify_failed/revoked/restore）；
//   APPROVAL 出卡→归并→决策→拒绝→TTL 清扫→对账→账本损坏；
//   DELIVERY flush 链（dispatch_attempt→dispatch_failed→peer_ack→dispatch_recovered→flush_summary）
//      + dispatch_skipped + inbound_persist_failed + delivered 仅写盘成功后；
//   DATAPLANE listen/http_request/auth_failed/body_invalid/payload_too_large/intake 5xx/stop；
//   DISCOVERY 无网卡/绑定/广播失败持续计数+恢复/peer_seen/peer_expired/bad_packet/组播配置失败；
//   LIFECYCLE reasonCode 机器可读 + closeThread 保存 closedReasonCode + 插件收口事件；
//   INDEX queued_local 字段 / a2a_block_missing+send_skipped / gate_summary+card_created 降噪 /
//     nudge_admitted / row_guard 结构化字段（contact_digest_injected scope=nudge 已随名单块退场）。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, unlinkSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN_VERSION = JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8')).version
const { createLogger } = await import('../lib/logger.mjs')
const { createPairing } = await import('../lib/pairing.mjs')
const { createApprovalEngine } = await import('../lib/approval-engine.mjs')
const { createDiscovery } = await import('../lib/discovery.mjs')
const { createDataplane } = await import('../lib/dataplane.mjs')
const { createEdgeServices } = await import('../lib/edge-services.mjs')
const {
  bumpIncomingRound, pollOutstanding, quietCloseCheck, closeThread, normalizeEntry,
  armOutstanding, DEFAULT_TTL_MS, MAX_UNKNOWN_GRACE_MS,
} = await import('../lib/lifecycle.mjs')
const { A2AEdgeCollabPlugin, recordThread } = await import('../lib/index.js')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let ORIG_USERPROFILE = null
const TEMPS = []
beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const d of TEMPS.splice(0)) { try { rmSync(d, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeTmp(prefix = 'a2a-log-') {
  const d = mkdtempSync(join(tmpdir(), prefix))
  TEMPS.push(d)
  return d
}

function makeHome() {
  const home = makeTmp('a2a-log-home-')
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  return home
}

function readEvents(dir) {
  const file = join(dir, 'a2a.log')
  if (!existsSync(file)) return []
  const out = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* 坏行跳过 */ }
  }
  return out
}

function codesOf(events) { return events.map((e) => e.code) }

// ── U1 logger 核心 ───────────────────────────────────────────────────────────
test('LOG-U1: error→console.error / 保留字段不可覆盖 / 中央脱敏截断 / fail-open / setLevel', () => {
  const dir = makeTmp()
  const origWarn = console.warn; const origError = console.error
  const warns = []; const errors = []
  console.warn = (...a) => { warns.push(a.join(' ')) }
  console.error = (...a) => { errors.push(a.join(' ')) }
  try {
    const log = createLogger({ logLevel: 'debug', logDir: dir })
    log.event('error', 'e_err', {
      ts: 'HACK-TS', level: 'HACK-LEVEL', code: 'HACK-CODE',
      token: 'tok-123', credential: 'cred-123', privateKey: 'priv-123', privKeyPem: 'pem-123',
      body: 'x'.repeat(50), fp: 'abcdef0123456789', note: 'n'.repeat(600),
    })
    assert.equal(errors.length, 1, 'error 级走 console.error')
    assert.equal(warns.length, 0, 'error 不重复走 console.warn')
    assert.match(errors[0], /^\[a2a-log\] /, '保持 [a2a-log] 前缀')
    const ev = readEvents(dir)[0]
    assert.notEqual(ev.ts, 'HACK-TS'); assert.notEqual(ev.level, 'HACK-LEVEL'); assert.notEqual(ev.code, 'HACK-CODE')
    assert.equal(ev.level, 'error'); assert.equal(ev.code, 'e_err')
    assert.equal(ev.token, '[REDACTED]'); assert.equal(ev.credential, '[REDACTED]')
    assert.equal(ev.privateKey, '[REDACTED]'); assert.equal(ev.privKeyPem, '[REDACTED]')
    assert.match(ev.body, /^\[redacted len=50\]$/, 'body 不落原文只留长度')
    assert.equal(ev.fp, 'abcdef01', 'fp 只留前 8 位')
    assert.ok(ev.note.length <= 401, 'note 截断上限')

    // info → console.warn
    log.event('info', 'i_info', { note: 'hello' })
    assert.equal(warns.length, 1)
    assert.match(warns[0], /"code":"i_info"/)

    // 序列化 fail-open：循环引用 / BigInt / getter 抛错都不允许冒泡
    const circ = { a: 1 }; circ.self = circ
    assert.doesNotThrow(() => log.event('info', 'circ', { nested: circ, big: 12n }))
    const circEv = readEvents(dir).find((e) => e.code === 'circ')
    assert.equal(circEv.nested.self, '[circular]')
    assert.equal(circEv.big, '12')
    const bad = { note: 'getter-boom' }
    Object.defineProperty(bad, 'boom', { enumerable: true, get() { throw new Error('boom') } })
    assert.doesNotThrow(() => log.event('info', 'badfields', bad))
    const badLine = readEvents(dir).find((e) => e.code === 'badfields')
    assert.ok(badLine, '序列化异常降级文本行仍落盘且可解析')
    assert.match(String(badLine.note), /serialization failed/)

    // setLevel 动态生效：stdout 过滤，文件仍写全级别（含 debug/info）
    assert.equal(log.setLevel('error'), 'error')
    const warnsBefore = warns.length
    log.event('info', 'suppressed_info', {})
    assert.equal(warns.length, warnsBefore, 'error 级过滤 info 的 stdout 输出')
    log.event('error', 'kept_error', {})
    const codes = codesOf(readEvents(dir))
    assert.ok(codes.includes('suppressed_info'), '文件写全级别：setLevel 不阻止 info 落盘')
    assert.ok(codes.includes('kept_error'), 'error 级保留 error')
    assert.equal(log.getLevel(), 'error')
  } finally {
    console.warn = origWarn; console.error = origError
  }
})

// ── U2 轮转可配 ──────────────────────────────────────────────────────────────
test('LOG-U2: 轮转阈值/保留份数可配；缺省保留 1 份 a2a.log.1 兼容', () => {
  const dir = makeTmp()
  const log = createLogger({ logLevel: 'info', logDir: dir, logMaxBytes: 160, logRetention: 2 })
  for (let i = 0; i < 12; i++) log.event('info', 'spin', { note: 'x'.repeat(80) + i })
  assert.ok(existsSync(join(dir, 'a2a.log')))
  assert.ok(existsSync(join(dir, 'a2a.log.1')))
  assert.ok(existsSync(join(dir, 'a2a.log.2')))
  assert.ok(!existsSync(join(dir, 'a2a.log.3')), '保留份数硬上限')

  const dir2 = makeTmp()
  const log2 = createLogger({ logLevel: 'info', logDir: dir2, logMaxBytes: 120 })
  for (let i = 0; i < 10; i++) log2.event('info', 'spin', { note: 'y'.repeat(70) + i })
  assert.ok(existsSync(join(dir2, 'a2a.log.1')), '缺省兼容 a2a.log.1')
  assert.ok(!existsSync(join(dir2, 'a2a.log.2')), '缺省只保留 1 份')
})

// ── U3 坏行隔离 ──────────────────────────────────────────────────────────────
test('LOG-U3: 文件尾部坏 JSON/缺换行不影响后续行隔离（先补换行再追加）', () => {
  const dir = makeTmp()
  writeFileSync(join(dir, 'a2a.log'), 'BROKEN-LINE-NO-NEWLINE')
  const log = createLogger({ logLevel: 'info', logDir: dir })
  log.event('info', 'after_bad', { note: 'ok' })
  const lines = readFileSync(join(dir, 'a2a.log'), 'utf8').split('\n').filter(Boolean)
  assert.equal(lines[0], 'BROKEN-LINE-NO-NEWLINE', '坏行原样保留不被吞/不粘连')
  const parsed = JSON.parse(lines[1])
  assert.equal(parsed.code, 'after_bad')
})

// ── U4 写失败节流重试恢复 ────────────────────────────────────────────────────
test('LOG-U4: 写盘失败不永久停写（节流重试，恢复后自动续写）', () => {
  const base = makeTmp()
  const blocker = join(base, 'as-file') // 先把目标目录占成文件 → mkdir/写失败
  writeFileSync(blocker, 'not-a-dir')
  const log = createLogger({ logLevel: 'info', logDir: blocker, logRetryIntervalMs: 10 })
  log.event('info', 'fail1', {})
  assert.equal(log.getFileStatus().fileOk, false, '首次写失败被记录')
  assert.ok(log.getFileStatus().failures >= 1)
  unlinkSync(blocker)
  mkdirSync(blocker)
  log._forceRetryNow()
  log.event('info', 'ok2', {})
  assert.equal(log.getFileStatus().fileOk, true, '恢复后 fileOk=true')
  const events = readEvents(blocker)
  assert.ok(events.some((e) => e.code === 'ok2'), '恢复后继续写盘')
})

// ── PLUGIN boot 字段 + logDir 覆盖 ───────────────────────────────────────────
test('LOG-PLUGIN: boot 事件带 pluginVer/selfDeviceId/displayName/dataDir/logLevel；logDir 可覆盖', async () => {
  const home = makeHome()
  const logDir = join(home, 'custom-logs')
  const cfg = {
    edgeServices: false, selfName: 'A', displayName: '对外智能体-A',
    dataDir: join(home, '.dsh'), logDir, logLevel: 'debug',
  }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  try {
    const events = readEvents(logDir)
    const boot = events.find((e) => e.code === 'boot')
    assert.ok(boot, 'boot 事件落自定义 logDir')
    assert.equal(boot.pluginVer, PLUGIN_VERSION, 'pluginVer 读 package.json')
    assert.match(boot.selfDeviceId, /^dev-/)
    assert.equal(boot.displayName, '对外智能体-A')
    assert.equal(boot.dataDir, join(home, '.dsh'))
    assert.equal(boot.logLevel, 'debug')
    assert.equal(plugin.log.getFileStatus().logDir, logDir)
  } finally { await plugin.stop() }
})

// ── PAIR 全链事件 ────────────────────────────────────────────────────────────
test('LOG-PAIR: 配对 initiate→request_received→decide→confirmed 事件链 + 验签失败/撤销/恢复/放弃', () => {
  const A = makeTmp(); const B = makeTmp()
  const logDirA = makeTmp(); const logDirB = makeTmp()
  const logA = createLogger({ logLevel: 'debug', logDir: logDirA })
  const logB = createLogger({ logLevel: 'debug', logDir: logDirB })
  const bus = { on() {}, emit() {} }
  const pa = createPairing({ keysFile: join(A, 'k.json'), pairingFile: join(A, 'p.json'), displayName: () => '边缘-A' }, bus, { log: logA, ensureDeviceId: () => DEV_A })
  const pb = createPairing({ keysFile: join(B, 'k.json'), pairingFile: join(B, 'p.json'), displayName: () => '边缘-B' }, bus, { log: logB, ensureDeviceId: () => DEV_B })
  pa.identity(); pb.identity()

  const init = pa.initiate(DEV_B, '测试协作')
  assert.equal(init.ok, true)
  const outReq = pa.listOutgoing()[0].request
  const ver = pb.verifyPairRequest(outReq)
  assert.equal(ver.ok, true)
  const dec = pb.decide(ver.request.requestId, true)
  assert.equal(dec.ok, true)
  const resp = pb.pendingResponseSends()[0].request
  const conf = pa.handlePairResponse(resp)
  assert.equal(conf.ok, true)

  // 验签失败 / unsolicited
  assert.equal(pb.verifyPairRequest({ ...outReq, sig: 'bad-sig' }).ok, false)
  assert.equal(pa.handlePairResponse({ type: 'pair_response', requestId: 'pair-nope' }).ok, false)

  const evA = readEvents(logDirA); const evB = readEvents(logDirB)
  assert.ok(codesOf(evA).includes('pair_keys_created'))
  assert.ok(evA.some((e) => e.code === 'pair_initiated' && e.ok === true && e.requestId === init.requestId && typeof e.durationMs === 'number'))
  assert.ok(evB.some((e) => e.code === 'pair_request_received' && e.requestId === ver.request.requestId && e.duplicate === false && String(e.fp).length === 8), 'fp 只落 8 位')
  assert.ok(evB.some((e) => e.code === 'pair_decided' && e.decision === 'approved' && e.trustBefore === 'unverified' && e.trustAfter === 'authorized' && e.actor === 'device-owner'))
  assert.ok(evA.some((e) => e.code === 'pair_confirmed' && e.deviceId === DEV_B && e.trustAfter === 'authorized'))
  assert.ok(evB.some((e) => e.code === 'pair_verify_failed' && /signature/.test(String(e.reason))))
  assert.ok(evA.some((e) => e.code === 'pair_unsolicited_response'))
  assert.ok(evA.some((e) => e.code === 'credential_dropped'), '批准/确认路径凭据缓存 drop 入 a2a.log')

  // 重启恢复进行态 → pair_state_restored（撤销前，decided 尚在）
  const logDirB2 = makeTmp()
  const logB2 = createLogger({ logLevel: 'info', logDir: logDirB2 })
  const pb2 = createPairing({ keysFile: join(B, 'k.json'), pairingFile: join(B, 'p.json') }, bus, { log: logB2, ensureDeviceId: () => DEV_B })
  pb2.start(); pb2.stop()
  assert.ok(readEvents(logDirB2).some((e) => e.code === 'pair_state_restored' && e.decidedCount >= 1))

  // 撤销 + 放弃 outgoing
  const rev = pa.revoke(DEV_B)
  assert.equal(rev.ok, true)
  const revEv = readEvents(logDirA).find((e) => e.code === 'trust_revoked')
  assert.ok(revEv && revEv.trustAfter === 'revoked')
  assert.ok(revEv.cleared && typeof revEv.cleared.pending === 'number' && typeof revEv.cleared.outgoing === 'number' && typeof revEv.cleared.decided === 'number')
  // 应答侧（pb）有 decided 记录：撤销清 decided 计数 >= 1 并记录事件
  const revB = pb.revoke(DEV_A)
  assert.equal(revB.ok, true)
  assert.ok(readEvents(logDirB).some((e) => e.code === 'trust_revoked' && e.cleared && e.cleared.decided >= 1))
  const paC = createPairing({ keysFile: join(makeTmp(), 'k.json'), pairingFile: join(makeTmp(), 'p.json') }, bus, { log: logA, ensureDeviceId: () => DEV_A })
  paC.initiate('dev-cccccccccccccccccccccccc')
  const ridC = paC.listOutgoing()[0].requestId
  paC.failOutgoing(ridC, 'deterministic failure')
  assert.ok(readEvents(logDirA).some((e) => e.code === 'pair_outgoing_abandoned' && e.requestId === ridC))
})

// ── APPROVAL 事件 ────────────────────────────────────────────────────────────
test('LOG-APPROVAL: 出卡/归并/决策/拒绝/TTL 清扫/对账/账本损坏均有结构化事件', () => {
  const dir = makeTmp()
  const logDir = makeTmp()
  const log = createLogger({ logLevel: 'debug', logDir })
  const ledgerFile = join(dir, 'a2a-approvals.json')
  const eng = createApprovalEngine({ ledgerFile, log })
  const env = (over = {}) => ({
    id: 'e-1', threadId: 't-1', from: '小北', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
    subject: '风险请求', body: '执行高风险动作', ts: new Date().toISOString(), ...over,
  })
  const v1 = eng.evaluateInboundEnvelope(env({ high_risk_op: true }), { threadInitiator: null })
  assert.equal(v1.action, 'hold'); assert.equal(v1.created, true)
  const v2 = eng.evaluateInboundEnvelope(env({ id: 'e-2', high_risk_op: true }), { threadInitiator: null })
  assert.equal(v2.action, 'hold'); assert.equal(v2.approvalId, v1.approvalId)
  const ok = eng.decide(v1.approvalId, 'approved', { via: 'ui' })
  assert.equal(ok.ok, true)
  assert.equal(eng.decide(v1.approvalId, 'rejected', { via: 'ui' }).ok, false)
  // 第二张卡走 TTL 过期
  const v3 = eng.evaluateInboundEnvelope(env({ id: 'e-3', body: '另一封风险请求', high_risk_op: true, threadId: 't-2' }), { threadInitiator: null })
  assert.equal(v3.action, 'hold')
  const swept = eng.sweepExpired(Date.now() + 1000 + 24 * 3600 * 1000)
  assert.ok(swept >= 1)

  const events = readEvents(logDir)
  assert.ok(events.some((e) => e.code === 'approval_card_created' && e.approvalId === v1.approvalId && e.envelopeId === 'e-1' && e.created === true))
  assert.ok(events.some((e) => e.code === 'approval_card_merged' && e.approvalId === v1.approvalId && e.arrival === 2))
  assert.ok(events.some((e) => e.code === 'approval_decided' && e.approvalId === v1.approvalId && e.from === 'pending' && e.to === 'approved' && e.approver === 'ui' && e.scope === 'high_risk_op' && typeof e.durationMs === 'number'))
  assert.ok(events.some((e) => e.code === 'approval_decide_rejected' && e.approvalId === v1.approvalId))
  assert.ok(events.some((e) => e.code === 'approval_sweep_expired' && e.count >= 1))

  // 对账：pairing 卡按 decidedMap 补迁移 / 无主卡过期
  const pc = eng.createPairingCard({ requestId: 'pair-x', deviceId: DEV_B, displayName: '小北', fp: 'a'.repeat(32), purpose: 'p' })
  assert.ok(pc.ok)
  const n = eng.expireOrphanPairingCards(['pair-x'], { 'pair-x': true })
  assert.equal(n, 1)
  assert.ok(readEvents(logDir).some((e) => e.code === 'approval_reconciled' && e.reconciled === 1))
  assert.ok(readEvents(logDir).some((e) => e.code === 'approval_card_created_pairing' && e.requestId === 'pair-x' && String(e.fp).length === 8))

  // 账本损坏 → approval_ledger_corrupt（备份后重建）
  writeFileSync(ledgerFile, '{broken-json')
  eng.listApprovals()
  assert.ok(readEvents(logDir).some((e) => e.code === 'approval_ledger_corrupt' && e.backupCorrupt === true))
  assert.ok(existsSync(ledgerFile + '.bak-corrupt'))
})

// ── DELIVERY 链 ──────────────────────────────────────────────────────────────
test('LOG-DELIVERY: dispatch_attempt→dispatch_failed→peer_ack→dispatch_recovered + flush_summary + skipped + 入站写失败', async () => {
  const home = makeHome()
  const dataDir = join(home, '.dsh')
  const logDir = makeTmp()
  const log = createLogger({ logLevel: 'debug', logDir })
  const peerDir = makeTmp()
  const peer = createPairing({ keysFile: join(peerDir, 'k.json'), pairingFile: join(peerDir, 'p.json') }, null, { ensureDeviceId: () => DEV_B })
  const idb = peer.identity()

  let delivered = 0
  const outboxEnv = { id: 'm-out-1', threadId: 't-out', from: 'A', fromDeviceId: DEV_A, to: 'B', toDeviceId: DEV_B, subject: 's', body: 'hello', ts: new Date().toISOString() }
  const skippedEnv = { id: 'm-out-2', threadId: 't-out2', from: 'A', fromDeviceId: DEV_A, to: 'C', toDeviceId: 'dev-cccccccccccccccccccccccc', subject: 's', body: 'x', ts: new Date().toISOString() }
  const io = {
    home: () => home,
    log,
    displayName: () => 'A',
    selfDeviceId: () => DEV_A,
    envelopeDirs: () => [],
    writeInboundEnvelope: () => { throw new Error('disk full') },
    listOutbox: () => [{ name: 'o1.json', envelope: outboxEnv }, { name: 'o2.json', envelope: skippedEnv }],
    onDelivered: () => { delivered += 1 },
    lastActivityOf: () => null,
    deliveredMarks: () => ({}),
    readEnvelope: () => null,
  }
  const edge = createEdgeServices({ dataDir, selfName: 'A', pluginVer: '0.1.0', log }, io)
  try {
    edge.pairing.identity()
    // 种子：DEV_B authorized 联系人（公钥来自 peer identity，trust=authorized）
    writeFileSync(join(dataDir, 'a2a-pairing.json'), JSON.stringify({
      schemaVer: 1,
      contacts: { [DEV_B]: { contactId: DEV_B, deviceId: DEV_B, displayName: 'B', pubKeyPem: idb.pubKeyPem, fp: idb.fp, trust: 'authorized', grants: ['message', 'file'] } },
    }))
    assert.ok(edge.pairing.credentialFor(DEV_B), '凭据可派生')

    let sends = 0
    edge.dataplane.sendEnvelope = async () => {
      sends += 1
      return sends === 1
        ? { ok: false, status: 503, retryable: true, reason: 'peer 503: overloaded' }
        : { ok: true, status: 200, body: '{"ok":true}' }
    }
    await edge.flushOutbox()
    assert.equal(delivered, 0, '失败不清 outbox/不标 delivered')
    await edge.flushOutbox()
    assert.equal(delivered, 1, '恢复后才 onDelivered')

    const ev = readEvents(logDir)
    assert.ok(ev.some((e) => e.code === 'dispatch_attempt' && e.envelopeId === 'm-out-1' && e.attempt === 1 && e.startAt))
    assert.ok(ev.some((e) => e.code === 'dispatch_failed' && e.envelopeId === 'm-out-1' && e.httpStatus === 503 && e.retryable === true && e.attempt === 1))
    assert.ok(ev.some((e) => e.code === 'peer_ack' && e.envelopeId === 'm-out-1' && e.httpStatus === 200 && e.retryable === false && typeof e.durationMs === 'number' && e.attempt === 2))
    assert.ok(ev.some((e) => e.code === 'dispatch_recovered' && e.envelopeId === 'm-out-1' && e.attempt === 2))
    assert.ok(ev.some((e) => e.code === 'dispatch_skipped' && e.envelopeId === 'm-out-2' && e.reason === 'untrusted'))
    assert.ok(ev.some((e) => e.code === 'flush_summary' && e.attempted >= 1 && e.failedCount >= 0))

    // 入站写盘失败 → inbound_persist_failed(error)，不伪造 delivered
    const msg = { role: 'agent', parts: [{ text: 'hi' }], messageId: 'm-in-1', contextId: 't-in', metadata: { a2a: { threadId: 't-in' } } }
    assert.throws(() => edge.handleEnvelopeIn(DEV_B, msg), /disk full/)
    const ev2 = readEvents(logDir)
    assert.ok(ev2.some((e) => e.code === 'inbound_persist_failed' && e.envelopeId === 'm-in-1' && e.level === 'error'))
    assert.ok(!ev2.some((e) => e.code === 'delivered' && e.envelopeId === 'm-in-1'), '写失败绝不伪造 delivered')

    // 写盘成功 → delivered；重复 id → inbound_duplicate_suppressed
    io.writeInboundEnvelope = () => {}
    edge.handleEnvelopeIn(DEV_B, msg)
    edge.handleEnvelopeIn(DEV_B, msg)
    const ev3 = readEvents(logDir)
    assert.ok(ev3.some((e) => e.code === 'delivered' && e.envelopeId === 'm-in-1' && e.ok === true))
    assert.ok(ev3.some((e) => e.code === 'inbound_duplicate_suppressed' && e.envelopeId === 'm-in-1'))
  } finally {
    try { edge.discovery.stop() } catch { /* not started */ }
    try { edge.dataplane.stop() } catch { /* not started */ }
    try { edge.pairing.stop() } catch { /* not started */ }
  }
})

// ── DATAPLANE 事件 ───────────────────────────────────────────────────────────
test('LOG-DATAPLANE: listen/http_request/auth_failed/body_invalid/intake 5xx/payload_too_large/stop', async () => {
  const logDir = makeTmp()
  const log = createLogger({ logLevel: 'debug', logDir })
  const filesRoot = makeTmp()
  let intakeCalls = 0
  const dp = createDataplane({ pairPort: 0, host: '127.0.0.1', filesRoot }, null, {
    log,
    resolveCredential: () => ({ credA: DEV_A }),
    agentCard: () => ({ name: 'A' }),
    handleMessageIn: async () => { intakeCalls += 1; return { ok: false, status: 503, reason: 'disk full' } },
  })
  const port = await dp.start()
  assert.ok(port > 0)
  try {
    const base = `http://127.0.0.1:${port}`
    const cardRes = await fetch(`${base}/.well-known/agent-card.json`)
    assert.equal(cardRes.status, 200)
    const authRes = await fetch(`${base}/a2a/message`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(authRes.status, 401)
    const badRes = await fetch(`${base}/a2a/message`, { method: 'POST', headers: { 'x-edge-credential': 'credA', 'content-type': 'application/json' }, body: '{bad' })
    assert.equal(badRes.status, 400)
    const msgRes = await fetch(`${base}/a2a/message`, {
      method: 'POST',
      headers: { 'x-edge-credential': 'credA', 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'agent', parts: [{ text: 'hi' }], messageId: 'm-dp-1' }),
    })
    assert.equal(msgRes.status, 503)
    assert.equal(intakeCalls, 1)

    // 超限（16MB 上限）：直走 _route + mock res，避免 fetch 端 socket 被 destroy 干扰
    const req = new PassThrough()
    req.method = 'POST'; req.url = '/a2a/message'
    req.headers = { 'x-edge-credential': 'credA', 'content-type': 'application/json' }
    req.socket = { remoteAddress: '127.0.0.1' }
    const res = { statusCode: 0, _a2aStatus: 0, _a2aContact: null, writeHead(s) { this.statusCode = s }, end() {} }
    const routeP = dp._route(req, res)
    req.end(Buffer.alloc(16 * 1024 * 1024 + 1, 0x61))
    await routeP
    assert.equal(res._a2aStatus, 413, '超限回 413')

    const ev = readEvents(logDir)
    assert.ok(ev.some((e) => e.code === 'dataplane_listen' && e.ok === true && e.port === port))
    assert.ok(ev.some((e) => e.code === 'http_request' && e.method === 'GET' && e.status === 200 && e.level === 'debug'), 'GET 成功为 debug')
    assert.ok(ev.some((e) => e.code === 'http_auth_failed' && e.reason === 'missing_credential' && e.level === 'warn'), '无凭据 warn 且不记凭据值')
    assert.ok(!JSON.stringify(ev).includes('credA'), '凭据值永不落日志')
    assert.ok(ev.some((e) => e.code === 'http_body_invalid' && /bad json/.test(String(e.reason))))
    assert.ok(ev.some((e) => e.code === 'dataplane_intake' && e.envelopeId === 'm-dp-1' && e.ok === false && e.httpStatus === 503 && e.level === 'error'))
    assert.ok(ev.some((e) => e.code === 'http_payload_too_large' && e.limit === 16 * 1024 * 1024 && e.size > e.limit))
    assert.ok(ev.some((e) => e.code === 'http_request' && e.status === 503 && e.level === 'error'))
  } finally {
    dp.stop()
  }
  assert.ok(readEvents(logDir).some((e) => e.code === 'dataplane_stop'))

  // listen 失败（端口被占）→ dataplane_listen_failed
  const logDir2 = makeTmp()
  const log2 = createLogger({ logLevel: 'info', logDir: logDir2 })
  const dp1 = createDataplane({ pairPort: 0, host: '127.0.0.1' }, null, { log: log2, agentCard: () => ({ name: 'A' }) })
  const busyPort = await dp1.start()
  const dp2 = createDataplane({ pairPort: busyPort, host: '127.0.0.1' }, null, { log: log2, agentCard: () => ({ name: 'A' }) })
  try {
    await assert.rejects(() => dp2.start())
    assert.ok(readEvents(logDir2).some((e) => e.code === 'dataplane_listen_failed' && e.level === 'error' && e.error))
  } finally { dp1.stop() }
})

// ── DISCOVERY 事件 ───────────────────────────────────────────────────────────
function makeFakeSocket(opts = {}) {
  const h = {}
  return {
    h, sendCb: null, bindCb: null,
    on(ev, fn) { h[ev] = fn },
    bind(port, cb) { this.port = port; this.bindCb = cb; if (opts.bindThrow) throw opts.bindThrow; cb() },
    close() { this.closed = true },
    send(buf, port, group, cb) { this.sendCb = cb },
    setMulticastTTL() { if (opts.ttlThrow) throw opts.ttlThrow },
    setMulticastInterface() { if (opts.ifaceThrow) throw opts.ifaceThrow },
    addMembership() { if (opts.membershipThrow) throw opts.membershipThrow },
    setMulticastLoopback() {},
  }
}

test('LOG-DISCOVERY: iface_missing/start/bind_ok/announce 失败持续计数与恢复/peer_seen/expired/bad_packet/stop/组播配置失败', async () => {
  const identity = () => ({ deviceId: 'dev-self-000000000000', displayName: 'Self', agentName: 'self', caps: [], pluginVer: '0.1.0', pairPort: 50000, fp: 'f'.repeat(32) })

  // ① 无网卡 → discovery_iface_missing(retryAttempt/retryInMs)
  const logDir1 = makeTmp()
  const log1 = createLogger({ logLevel: 'debug', logDir: logDir1 })
  const d1 = createDiscovery({ identity, selfDeviceId: 'dev-self-000000000000', retryIntervalMs: 5000 }, null, {
    log: log1, createSocket: () => makeFakeSocket(), pickLanInterface: () => null,
  })
  d1.start()
  d1.stop()
  const ev1 = readEvents(logDir1)
  assert.ok(ev1.some((e) => e.code === 'discovery_iface_missing' && e.retryAttempt === 1 && e.retryInMs === 5000))
  assert.ok(ev1.some((e) => e.code === 'discovery_start'))

  // ② 正常绑定 + 广播失败 4 次（持续计数，非前 3 次截断）+ 恢复 + peer 事件
  const logDir2 = makeTmp()
  const log2 = createLogger({ logLevel: 'debug', logDir: logDir2 })
  const sock = makeFakeSocket()
  const d2 = createDiscovery({ identity, selfDeviceId: 'dev-self-000000000000', peerTtlMs: 40, announceIntervalMs: 60_000 }, null, {
    log: log2, createSocket: () => sock, pickLanInterface: () => ({ name: 'eth0', ip: '10.0.0.2' }),
  })
  d2.start()
  try {
    assert.ok(readEvents(logDir2).some((e) => e.code === 'discovery_iface_bind' && e.ifaceName === 'eth0'))
    assert.ok(readEvents(logDir2).some((e) => e.code === 'discovery_bind_ok' && e.ok === true))
    for (let i = 1; i <= 4; i++) {
      d2._sendAnnounce()
      sock.sendCb(new Error('ENETUNREACH'))
    }
    const fails = readEvents(logDir2).filter((e) => e.code === 'discovery_announce_fail')
    assert.equal(fails.length, 4, '每次失败都有结构化事件（不截断前 3 次）')
    assert.deepEqual(fails.map((e) => e.consecutiveFailures), [1, 2, 3, 4])
    assert.deepEqual(fails.map((e) => e.totalFailures), [1, 2, 3, 4])
    d2._sendAnnounce()
    sock.sendCb(null)
    const recovered = readEvents(logDir2).find((e) => e.code === 'discovery_announce_recovered')
    assert.ok(recovered && recovered.previousFailures === 4 && typeof recovered.durationMs === 'number')

    // peer_seen（新/刷新）、bad_packet、peer_expired
    const announce = { protoVer: 1, deviceId: 'dev-peer-12345678', displayName: 'Peer-B', agentName: 'peer', caps: [], pluginVer: '0.1.0', pairPort: 51234, fp: 'abcdef0123456789abcdef0123456789', ts: new Date().toISOString() }
    sock.h.message(Buffer.from(JSON.stringify(announce)), { address: '10.0.0.9' })
    sock.h.message(Buffer.from(JSON.stringify(announce)), { address: '10.0.0.9' })
    sock.h.message(Buffer.from('not-json'), { address: '10.0.0.9' })
    await sleep(70)
    d2.listPeers() // 触发 sweepExpired
    const ev2 = readEvents(logDir2)
    const seen = ev2.filter((e) => e.code === 'discovery_peer_seen')
    assert.ok(seen.length >= 2)
    assert.equal(seen[0].isNew, true); assert.equal(seen[0].fp, 'abcdef01', 'fp 只落 8 位')
    assert.equal(seen[0].pairPort, 51234); assert.equal(seen[0].ip, '10.0.0.9')
    assert.equal(seen[1].isNew, false)
    assert.ok(ev2.some((e) => e.code === 'discovery_bad_packet' && e.reason === 'not-json'))
    assert.ok(ev2.some((e) => e.code === 'discovery_peer_expired' && e.deviceId === 'dev-peer-12345678'))
  } finally { d2.stop() }
  assert.ok(readEvents(logDir2).some((e) => e.code === 'discovery_stop'))

  // ③ 组播配置失败 → discovery_multicast_config_failed(which)
  const logDir3 = makeTmp()
  const log3 = createLogger({ logLevel: 'debug', logDir: logDir3 })
  const d3 = createDiscovery({ identity, selfDeviceId: 'dev-self-000000000000', retryIntervalMs: 5000 }, null, {
    log: log3, createSocket: () => makeFakeSocket({ ttlThrow: new Error('ttl-denied'), ifaceThrow: new Error('iface-denied'), membershipThrow: new Error('membership-denied') }),
    pickLanInterface: () => ({ name: 'eth0', ip: '10.0.0.2' }),
  })
  d3.start(); d3.stop()
  const ev3 = readEvents(logDir3)
  assert.ok(ev3.some((e) => e.code === 'discovery_multicast_config_failed' && e.which === 'setMulticastTTL'))
  assert.ok(ev3.some((e) => e.code === 'discovery_multicast_config_failed' && e.which === 'setMulticastInterface'))
  assert.ok(ev3.some((e) => e.code === 'discovery_multicast_config_failed' && e.which === 'addMembership'))
  assert.ok(ev3.some((e) => e.code === 'discovery_socket_error' && e.status === 'membership_failed'))
})

// ── LIFECYCLE reasonCode ─────────────────────────────────────────────────────
test('LOG-LIFECYCLE(unit): bump/pollOutstanding/quietClose 返回 reasonCode；closeThread 保存 closedReasonCode', () => {
  const base = { maxRounds: 1, ttlMs: 60_000, rounds: 1 }
  const bump = bumpIncomingRound({ ...base, state: 'open', lastActivityAt: '2026-12-29T00:00:00Z', taskStartedAt: '2026-12-29T00:00:00Z' })
  assert.equal(bump.expired, true); assert.equal(bump.reasonCode, 'max_rounds')

  const ttlEntry = { state: 'open', maxRounds: 3, ttlMs: 1000, taskStartedAt: '2026-12-29T00:00:00Z', outstanding: null, outstandingPolls: 0 }
  const ttl = pollOutstanding(ttlEntry, Date.parse('2026-12-29T00:00:01Z') + 500)
  assert.equal(ttl.expired, true); assert.equal(ttl.reasonCode, 'ttl')

  const armed = armOutstanding({ state: 'open', maxRounds: 1, ttlMs: 10 * 60_000, taskStartedAt: new Date().toISOString() }, { messageId: 'm-1', at: new Date().toISOString() }, Date.now())
  const idle = pollOutstanding(armed, Date.now() + 1000, { peerBusy: false, peerUnknown: false })
  assert.equal(idle.expired, true); assert.equal(idle.reasonCode, 'peer_idle')

  const oldIso = new Date(Date.now() - MAX_UNKNOWN_GRACE_MS - 1000).toISOString()
  const unknown = pollOutstanding({ ...armed, unknownSince: oldIso, unknownPolls: 1 }, Date.now(), { peerUnknown: true })
  assert.equal(unknown.expired, true); assert.equal(unknown.reasonCode, 'peer_unreachable')

  const quiet = quietCloseCheck({ state: 'open', lastActivityAt: '2026-12-29T00:00:00Z', taskStartedAt: '2026-12-29T00:00:00Z', outstanding: null }, Date.parse('2026-12-29T00:02:00Z'))
  assert.equal(quiet.close, true); assert.equal(quiet.reasonCode, 'quiet_close')

  const closed = closeThread({ state: 'open', maxRounds: 3 }, 'done', 'quiet done', Date.now(), 'quiet_close')
  assert.equal(closed.changed, true)
  assert.equal(closed.entry.closedReasonCode, 'quiet_close')
  assert.equal(normalizeEntry(closed.entry).closedReasonCode, 'quiet_close', 'normalizeEntry 保留 closedReasonCode')
  assert.equal(closeThread(closed.entry, 'expired', 'late', Date.now(), 'ttl').changed, false, '终态粘性')
})

// ── INDEX: dispatch / gate / nudge / row guard ──────────────────────────────
function makePlugin(cfgExtra = {}) {
  const home = makeHome()
  const logDir = join(home, 'logs')
  const cfg = { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', workspaceRoot: join(home, 'ws'), logDir, logLevel: 'debug', ...cfgExtra }
  const injected = {}
  const plugin = new A2AEdgeCollabPlugin({ inject: (keys, fn) => { injected[keys[0]] = fn } }, cfg)
  return { plugin, home, logDir, cfg }
}

test('LOG-INDEX: queued_local 带 trigger/rpcId/sessionId/flags/attachmentsCount/parentEnvelopeId；无 a2a 块记 a2a_block_missing+send_skipped', async () => {
  const { plugin, home, logDir } = makePlugin()
  try {
    const st = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-state.json'), 'utf8'))
    st.selfDeviceId = DEV_A
    writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify(st))
    writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({
      [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z' },
    }))
    plugin.edgeSessionId = 'session-pinned'
    plugin._lastIncoming = { threadId: 't-1', from: 'B', fromDeviceId: DEV_B, envelopeId: 'm-parent-1' }

    await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"hi","a2a_high_risk_op":true,"a2a_attachments":[{"name":"a.txt","size":3}]}\n```', 'session-pinned', { rpcId: 'rpc-test-1', trigger: 'nudge', threadId: 't-1' })
    const queued = readEvents(logDir).find((e) => e.code === 'queued_local')
    assert.ok(queued)
    assert.equal(queued.trigger, 'nudge')
    assert.equal(queued.rpcId, 'rpc-test-1')
    assert.equal(queued.sessionId, 'session-pinned')
    assert.equal(queued.parentEnvelopeId, 'm-parent-1')
    assert.deepEqual(queued.flags, ['high_risk_op'])
    assert.equal(queued.attachmentsCount, 1)

    // 无 a2a 块的置顶回合 → a2a_block_missing + send_skipped + turn_dispatch
    await plugin.dispatchTurnOnce('好的，我已经把任务发给 B 了。', 'session-pinned')
    const ev = readEvents(logDir)
    assert.ok(ev.some((e) => e.code === 'a2a_block_missing' && e.sessionId === 'session-pinned' && e.reason === 'no_a2a_block' && e.rpcId))
    assert.ok(ev.some((e) => e.code === 'send_skipped' && e.sessionId === 'session-pinned' && e.reason === 'no_a2a_block'))
    assert.ok(ev.some((e) => e.code === 'turn_dispatch' && e.sessionId === 'session-pinned'))
    assert.ok(ev.some((e) => e.code === 'reply_decided' && e.decision === 'none'))
  } finally { await plugin.stop() }
})

test('LOG-INDEX: gate_summary(info)+card_created 仅状态变化打 info（重复 tick 降噪 dedup:true）', async () => {
  const { plugin, home, logDir } = makePlugin({ approvalGate: 'on' })
  try {
    plugin.edgeSessionId = 'session-x'
    plugin.sessionController = {
      list: async () => ({ items: [{ sessionId: 'session-x', cwd: plugin.workspaceRoot }] }),
      create: async () => ({ sessionId: 'session-new' }),
      rename: async () => ({}),
      prompt: async () => ({ accepted: true }),
      inspect: async () => ({ events: [] }),
    }
    const st = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-state.json'), 'utf8'))
    st.selfDeviceId = DEV_A
    writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify(st))
    const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'B-risk.json'), JSON.stringify({
      id: 'm-risk-1', threadId: 't-risk', from: 'B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '危险请求', body: '请删除文件', high_risk_op: true, ts: new Date().toISOString(),
    }))
    plugin.seenInbox = null
    await plugin.pollInboxNudge()
    await plugin.pollInboxNudge()
    const ev = readEvents(logDir)
    const summaries = ev.filter((e) => e.code === 'gate_summary')
    assert.equal(summaries.length, 1, 'gate_summary 同状态不重复刷 info')
    assert.equal(summaries[0].level, 'info')
    assert.equal(summaries[0].action, 'hold')
    assert.deepEqual(summaries[0].exceptionFlags, ['high_risk_op'])
    assert.ok(summaries[0].approvalId)
    assert.ok(summaries[0].fromDeviceId === DEV_B)
    assert.equal(ev.filter((e) => e.code === 'approval_card_created').length, 1, '卡只建一次')
    assert.equal(ev.filter((e) => e.code === 'card_created' && e.level === 'info').length, 1, 'card_created info 仅出卡状态变化')
    assert.ok(ev.some((e) => e.code === 'card_created' && e.level === 'debug' && e.dedup === true), '重复 tick 降噪为 debug+dedup:true')
    assert.ok(ev.some((e) => e.code === 'nudge_skipped' && e.reason === 'pending_approval'))
  } finally { await plugin.stop() }
})

test('LOG-INDEX: 正常来信 nudge → gate_summary/nudge_admitted/injected_collab/envelope_settled', async () => {
  const { plugin, home, logDir } = makePlugin()
  try {
    plugin.edgeSessionId = 'session-x'
    const prompts = []
    plugin.sessionController = {
      list: async () => ({ items: [{ sessionId: 'session-x', cwd: plugin.workspaceRoot }] }),
      create: async () => ({ sessionId: 'session-new' }),
      rename: async () => ({}),
      prompt: async (req) => { prompts.push(req); return { accepted: true } },
      inspect: async () => ({ events: [] }),
    }
    const st = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-state.json'), 'utf8'))
    st.selfDeviceId = DEV_A
    writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify(st))
    writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({
      [DEV_B]: { deviceId: DEV_B, displayName: 'B', createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z' },
    }))
    recordThread('t-flow', 'session-x', 'peer', DEV_B, '问候', { peerDeviceId: DEV_B, peerName: 'B' })
    const inbox = join(home, '.dsh', 'a2a-data', 'inbox')
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'B-hi.json'), JSON.stringify({
      id: 'm-flow-1', threadId: 't-flow', from: 'B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '问候', body: '你好', ts: new Date().toISOString(),
    }))
    plugin.seenInbox = null
    await plugin.pollInboxNudge()
    await sleep(120)
    assert.equal(prompts.length, 1, 'nudge prompt 发出')
    assert.match(prompts[0].requestId, /^a2a-auto-/)
    const ev = readEvents(logDir)
    assert.ok(ev.some((e) => e.code === 'gate_summary' && e.action === 'nudge'))
    const admitted = ev.find((e) => e.code === 'nudge_admitted')
    assert.ok(admitted, 'nudge_admitted 事件')
    assert.equal(admitted.sessionId, 'session-x')
    assert.match(admitted.requestId, /^a2a-auto-/)
    assert.deepEqual(admitted.envelopeIds, ['m-flow-1'])
    assert.equal(admitted.threadId, 't-flow')
    assert.equal(typeof admitted.durationMs, 'number')
    assert.ok(ev.some((e) => e.code === 'injected_collab'), '兼容旧事件仍在')
    // contact_digest_injected（scope=nudge）已随名单块退场（2026-12-31 瘦身令②）：
    assert.ok(!ev.some((e) => e.code === 'contact_digest_injected' && e.scope === 'nudge'), 'nudge 名单块注入事件退场（排他格）')
    assert.ok(ev.some((e) => e.code === 'reply_received' && e.envelopeId === 'm-flow-1'))
    assert.ok(ev.some((e) => e.code === 'envelope_settled' && e.envelopeId === 'm-flow-1' && e.outcome === 'archived'))
  } finally { await plugin.stop() }
})

test('LOG-INDEX: 生命周期收口 thread_closed/thread_done/terminal_annotation 带 reasonCode；row guard 结构化字段', async () => {
  const { plugin, home, logDir } = makePlugin({ quietCloseMs: 90_000 })
  try {
    const st = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-state.json'), 'utf8'))
    st.selfDeviceId = DEV_A
    writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify(st))
    // 线程账本：老活跃时间 → 静默收口 done(quiet_close)；另种一条 TTL 过期(ttl)
    recordThread('t-quiet', 'session-q', 'self', DEV_A, '主题Q', { peerDeviceId: DEV_B, peerName: 'B' })
    recordThread('t-ttl', 'session-t', 'self', DEV_A, '主题T', { peerDeviceId: DEV_B, peerName: 'B' })
    const tf = join(home, '.dsh', 'a2a-threads.json')
    const doc = JSON.parse(readFileSync(tf, 'utf8'))
    const old = new Date(Date.now() - 2 * DEFAULT_TTL_MS).toISOString()
    const quietOld = new Date(Date.now() - 5 * 60_000).toISOString() // > 90s 静默窗且未超 10min TTL
    doc.threads['t-quiet'] = { ...doc.threads['t-quiet'], state: 'open', lastActivityAt: quietOld, taskStartedAt: quietOld, peerDeviceId: DEV_B, peerName: 'B' }
    doc.threads['t-ttl'] = {
      ...doc.threads['t-ttl'], state: 'open', lastActivityAt: old, taskStartedAt: old, peerDeviceId: DEV_B, peerName: 'B',
      outstanding: { messageId: 'm-wait-1', at: old, toDeviceId: DEV_B, toName: 'B' }, outstandingPolls: 0,
    }
    writeFileSync(tf, JSON.stringify(doc))
    plugin.sessionController = { list: async () => ({ items: [] }) }
    await plugin.pollThreadLifecycle(Date.now())
    const ev = readEvents(logDir)
    assert.ok(ev.some((e) => e.code === 'thread_done' && e.threadId === 't-quiet' && e.reasonCode === 'quiet_close' && e.reason), 'thread_done 带 reasonCode')
    assert.ok(ev.some((e) => e.code === 'thread_closed' && e.threadId === 't-quiet' && e.state === 'done' && e.reasonCode === 'quiet_close' && typeof e.durationMs === 'number'))
    assert.ok(ev.some((e) => e.code === 'terminal_annotation' && e.threadId === 't-quiet' && e.reasonCode === 'quiet_close' && e.state === 'done' && /^term-/.test(String(e.envelopeId))))
    assert.ok(ev.some((e) => e.code === 'thread_expired' && e.threadId === 't-ttl' && e.reasonCode === 'ttl'), 'TTL 过期带 reasonCode=ttl')
    assert.ok(ev.some((e) => e.code === 'thread_closed' && e.threadId === 't-ttl' && e.state === 'expired' && e.reasonCode === 'ttl'))
    assert.ok(ev.some((e) => e.code === 'lifecycle_watch' && e.level === 'debug'))
    // 终态标注信封已进 outbox（envelope id 可与后续 peer_ack 串联）
    const outboxDir = join(home, '.dsh', 'a2a-data', 'outbox')
    const outboxFiles = readdirSync(outboxDir).filter((n) => n.endsWith('.json'))
    assert.ok(outboxFiles.length >= 1, '终态标注落 outbox')
    const termEv = ev.find((e) => e.code === 'terminal_annotation' && e.threadId === 't-quiet')
    const outboxEnvs = outboxFiles.map((n) => JSON.parse(readFileSync(join(outboxDir, n), 'utf8')))
    assert.ok(outboxEnvs.some((env) => env.id === termEv.envelopeId), 'terminal_annotation.envelopeId 与 outbox 信封 id 一致（可串投递链）')

    // row guard：registry row 缺持久化条目 + attach 自愈 + 结构化写入者线索
    plugin.workspaceRegistry = {
      list: () => [{ id: 'ws-1', title: '对外工作区', path: plugin.workspaceRoot, sessionIds: [], attachSession: async () => {} }],
      archivedSessionIds: [],
    }
    plugin.workspaceRegistry.list = () => {
      const row = { id: 'ws-1', title: '对外工作区', path: plugin.workspaceRoot, sessionIds: [], attachSession: async (sid) => { row.sessionIds.push(String(sid)) } }
      plugin._rowRef = row
      return [row]
    }
    plugin.sessionController = { list: async () => ({ items: [{ sessionId: 'session-x', cwd: plugin.workspaceRoot }] }) }
    plugin.edgeSessionId = 'session-x'
    mkdirSync(join(home, '.dsh', 'storages'), { recursive: true })
    writeFileSync(join(home, '.dsh', 'storages', 'workspace.json'), JSON.stringify({ tables: { workspaces: { other: { id: 'other', path: 'D:/other', sessionIds: [] } } } }))
    await plugin.guardRowMembership()
    const ev2 = readEvents(logDir)
    assert.ok(ev2.some((e) => e.code === 'row_guard_heal' && e.sessionId === 'session-x' && e.source === 'attachSession'))
    const inc = ev2.find((e) => e.code === 'row_guard_incomplete')
    assert.ok(inc, 'row_guard_incomplete 事件')
    assert.equal(inc.wsId, 'ws-1')
    assert.deepEqual(inc.missingSids, ['session-x'])
    assert.equal(inc.attempt, 1)
    assert.ok(inc.backoffMs > 0)
    assert.equal(inc.writerPid, process.pid)
    assert.ok(String(inc.registryPath).endsWith('workspace.json'))
    assert.equal(typeof inc.fileMtimeMs, 'number')
    assert.ok(inc.fileSize > 0)
  } finally { await plugin.stop() }
})
