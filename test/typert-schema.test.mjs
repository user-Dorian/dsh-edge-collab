// TYPERT 宿主 schema 对账（审计 #1/#2/#3）：
// 用 host handler 的真实返回对象逐个跑 invocation result schema.parse，
// 确保 schema 与实现不漂移（重点：approvalList 配对/围栏卡 envelopeId=null、
// threadSend 返回 path、各 endpoint 必填/nullable 字段）。
// zod 在宿主 profile 树 hoist，裸单测用 test/zod-stub.mjs 做同语义结构校验。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)
register('./zod-hooks.mjs', import.meta.url)

const { TYPERT } = await import('../lib/typert.host.js')
const { A2AEdgeCollabPlugin, A2AContactsService } = await import('../lib/index.js')
const { createEdgeServices } = await import('../lib/edge-services.mjs')
installHomeIsolation()

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'

test('TYPERT 对账：所有 endpoint result 对 host 真实返回可 parse；参数 codec 逐项通过', async () => {
  const ORIG = process.env.USERPROFILE
  const home = mkdtempSync(join(tmpdir(), 'a2a-typert-'))
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  const cfg = { selfName: 'A', displayName: '本机', edgeServices: false }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  // 构造一套【不启动】的 edge services（不占端口/组播），供发现/配对/能力 handler 真实返回
  const edge = createEdgeServices({ selfName: 'A', pluginVer: '0.1.0', dataDir: join(home, '.dsh', 'edge-typert'), p3: {} }, {
    home: () => home, selfDeviceId: () => DEV_A, displayName: () => '本机',
    seedContact: () => {}, readEnvelope: null, envelopeDirs: () => [],
    writeInboundEnvelope: () => {}, onInboundActivity: () => {}, listOutbox: () => [],
    onDelivered: () => {}, lastActivityOf: () => null, deliveredMarks: () => ({}),
    createPairingCard: (payload) => plugin.approvals.createPairingCard(payload),
  })
  plugin.edge = edge
  const inv = new Map(TYPERT.invocations.map((i) => [i.method, i]))
  const seen = new Set()
  const validateParams = (method, values) => {
    const def = inv.get(method)
    assert.ok(def, `manifest 缺 ${method}`)
    assert.equal(def.parameters.length, values.length, `${method} 参数个数对账`)
    def.parameters.forEach((p, i) => { p.codec.schema.parse(values[i]) })
  }
  const validateResult = (method, result) => {
    const def = inv.get(method)
    assert.ok(def, `manifest 缺 ${method}`)
    def.result.schema.parse(result)
    seen.add(method)
    return result
  }
  try {
    // 会话面桩（不触宿主会话服务）
    plugin.ensureEdgeSession = async () => 'sess-edge-1'
    plugin.ensureThreadSession = async () => 'sess-thread-1'
    plugin.sessionController = { prompt: async () => ({ accepted: true }) }

    // ① threadSend：返回值必须带 path（审计 #2）
    const sendArgs = [DEV_B, 't-1', '你好，这是首封信', '小北']
    validateParams('threadSend', sendArgs)
    const sendRes = validateResult('threadSend', await svc.threadSend(...sendArgs))
    assert.equal(sendRes.ok, true)
    assert.equal(typeof sendRes.path, 'string')
    assert.ok(sendRes.path.length > 0, 'threadSend 返回 path（旧实现缺 path → 网关 result-invalid）')
    assert.throws(
      () => inv.get('threadSend').result.schema.parse({ ok: true, id: 'u-1', threadId: null }),
      /path/,
      'schema 必须拒绝缺 path 的 threadSend 返回（防再次漂移）',
    )
    // 种一封未读对端来信：覆盖 queueSnapshot inbound / threadIndex ledger-only 行形状
    const inboxDir = join(home, '.dsh', 'a2a-data', 'inbox')
    mkdirSync(inboxDir, { recursive: true })
    writeFileSync(join(inboxDir, 'B-in.json'), JSON.stringify({
      id: 'm-in-1', threadId: 't-in', from: '小北', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '来件主题', body: '请处理', role: 'agent', ts: new Date().toISOString(),
    }))

    // ② 简单/本地面
    validateResult('ping', await svc.ping())
    validateResult('uiConfig', await svc.uiConfig())
    validateResult('edgeSession', await svc.edgeSession())
    // r30：preset 兜底查询（registry 不可用的裸 ctx → {available:false, fallback:null}）
    validateResult('presetFallback', await svc.presetFallback())
    // 审计 #9：workspaceId 从 registry 真值派生（不再读死键恒 null）
    plugin.workspaceRegistry = { list: () => [{ id: 'ws-typert-1', title: '对外工作区', path: plugin.workspaceRoot }], archivedSessionIds: [] }
    const es2 = validateResult('edgeSession', await svc.edgeSession())
    assert.equal(es2.workspaceId, 'ws-typert-1', 'edgeSession.workspaceId=registry row id')
    validateParams('ensureThreadSession', ['t-1', { peerName: '小北', subject: '主题' }])
    validateParams('ensureThreadSession', ['t-1', { peerName: null, subject: null }])
    validateParams('ensureThreadSession', ['t-1', null])
    const nullOpts = await svc.ensureThreadSession('t-1', { peerName: null, subject: null })
    validateResult('ensureThreadSession', nullOpts)
    validateResult('directory', await svc.directory())
    validateParams('thread', [DEV_B])
    validateResult('thread', await svc.thread(DEV_B))
    validateResult('queueList', await svc.queueList())
    validateResult('queueSnapshot', await svc.queueSnapshot())
    validateResult('threadIndex', await svc.threadIndex())
    validateParams('peerActivity', [DEV_B])
    validateResult('peerActivity', await svc.peerActivity(DEV_B))
    validateParams('deliveryStatus', [DEV_B, ['u-1']])
    validateResult('deliveryStatus', await svc.deliveryStatus(DEV_B, ['u-1']))
    validateParams('pipelineStatus', [''])
    validateResult('pipelineStatus', await svc.pipelineStatus(''))

    // ③ 审批面：pending 同时含普通卡（envelopeId 字符串）、围栏卡与配对卡（envelopeId=null）
    plugin.approvals.raiseFenceCard({ threadId: 't-fence', sessionId: 's1', sample: 'x' })
    plugin.approvals.createPairingCard({ requestId: 'pair-req-1', deviceId: DEV_B, displayName: '小北', fp: 'a'.repeat(32), purpose: '联调', caps: [] })
    const normal = plugin.approvals.evaluateInboundEnvelope({
      id: 'e-env-1', threadId: 't-1', subject: '高风险任务', body: '执行...', high_risk_op: true,
      from: '小北', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A, ts: new Date().toISOString(),
    }, { threadInitiator: null })
    const list1 = await svc.approvalList()
    validateResult('approvalList', list1)
    assert.equal(list1.pending.length, 3)
    assert.equal(list1.pending.filter((p) => p.envelopeId === null).length, 2, '配对卡+围栏卡 envelopeId=null 必须被 schema 接受')
    validateParams('approvalDecide', [normal.approvalId, 'approved'])
    const decided = validateResult('approvalDecide', await svc.approvalDecide(normal.approvalId, 'approved'))
    assert.equal(decided.ok, true)
    validateResult('approvalDecide', await svc.approvalDecide('apr-none', 'maybe'))
    const list2 = validateResult('approvalList', await svc.approvalList())
    assert.equal(list2.closed.length, 1)
    assert.notEqual(list2.badge, undefined)

    // ④ 对外会话窗发送
    validateParams('edgePrompt', ['测试发送'])
    validateResult('edgePrompt', await svc.edgePrompt('测试发送'))

    // ⑤ 发现/配对/能力（edge services 已构造未启动：不占端口）
    validateResult('discoveryList', await svc.discoveryList())
    validateResult('capabilityCard', await svc.capabilityCard())
    const origGetPeer = edge.discovery.getPeer
    const origPost = edge.dataplane.postToPeer
    edge.discovery.getPeer = (id) => (String(id) === DEV_B ? { deviceId: DEV_B, ip: '127.0.0.1', pairPort: 12345 } : null)
    edge.dataplane.postToPeer = async () => ({ ok: true })
    try {
      validateParams('pairInitiate', [DEV_B, '联调'])
      const p1 = validateResult('pairInitiate', await svc.pairInitiate(DEV_B, '联调'))
      assert.equal(p1.ok, true)
      const p2 = validateResult('pairInitiate', await svc.pairInitiate(DEV_B, '联调'))
      assert.equal(p2.reused, true, '重复发起幂等复用（审计 #8）')
    } finally {
      edge.discovery.getPeer = origGetPeer
      edge.dataplane.postToPeer = origPost
    }

    // ⑥ markThreadRead 本地归档
    validateParams('markThreadRead', [DEV_B, ''])
    validateParams('markThreadRead', [DEV_B, null])
    const moved = validateResult('markThreadRead', await svc.markThreadRead(DEV_B, ''))
    assert.equal(moved.moved, 1, '未读来信归档 moved=1')

    // ⑦ r34-P2/P4 身份与设置面（详情聚合/备注/改名/收尾窗口设置）
    validateParams('contactDetail', [DEV_B])
    const cd = validateResult('contactDetail', await svc.contactDetail(DEV_B))
    assert.equal(cd.available, true, '种过联系人的设备详情可用')
    validateParams('setContactRemark', [DEV_B, '小北'])
    const rm = validateResult('setContactRemark', await svc.setContactRemark(DEV_B, '小北'))
    assert.equal(rm.ok, true, '备注写入 ok')
    const cd2 = validateResult('contactDetail', await svc.contactDetail(DEV_B))
    assert.equal(cd2.remark, '小北', '详情读回备注')
    validateParams('setSelfDisplayName', ['对外名甲'])
    const rn = validateResult('setSelfDisplayName', await svc.setSelfDisplayName('对外名甲'))
    assert.equal(rn.effective, '对外名甲', '改名生效名返回')
    validateParams('setQuietCloseMinutes', [10])
    const qc = validateResult('setQuietCloseMinutes', await svc.setQuietCloseMinutes(10))
    assert.equal(qc.ok, true)
    assert.equal(qc.quietCloseMs, 600_000, '分钟→秒换算')
    validateResult('setQuietCloseMinutes', await svc.setQuietCloseMinutes(0.5))

    // 0.3.0-next 阶段 A：M0 契约 RPC（方法名含点）由 test/m0-contracts / test/m-integration-rpc
    // 覆盖（含 TYPERT result schema parse）；此处只要求既有非点号 endpoint 全量对账。
    assert.deepEqual([...inv.keys()].filter((m) => !String(m).includes('.')).sort(), [...seen].sort(), 'manifest 每个既有 endpoint 均已做过 result schema.parse')
  } finally {
    try { await plugin.stop() } catch { /* best-effort */ }
    process.env.USERPROFILE = ORIG
    try { rmSync(home, { recursive: true, force: true }) } catch { /* win handles */ }
  }
})
