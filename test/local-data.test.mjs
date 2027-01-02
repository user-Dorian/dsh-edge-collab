// 本地数据层 + 对外专属会话回归（Rev.2.5l / Rev.2.5n / R20261228-1）：
//   L1  threadSend → 本地落库（SENT 履历 + outbox 待转发）+ 联系人簿自动种条目
//       + 线程行（initiator='self'，first writer pins）；thread() 读回 = SENT
//       气泡（时间线上屏）；重载（新 service 实例）持久；
//   L2  threadIndex：树数据源 = 台账 ∪ 本地账本行，联系人树可见（E2E 前置）；
//   L3  身份字段全链 = 设备身份（fromDeviceId/selfDeviceId），a2a-state.json
//       schemaVer + selfDeviceId 跨实例稳定；
//   L4  线程账本 schemaVer:2：legacy flat map 首读备份 + 空账本重落地；
//   L5  markThreadRead 本地归档（inbox → .processed，两级线程语义）；
//   A1  对外专属会话（Rev.2.5n）：首 ensure=create+钉存+标题 rename；
//       复用不再 create；跨重启（新实例）复用账本 pin，不重复创建；displayName
//       改名联动重钉标题；list 失败绝不 create（A5①）。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, A2AContactsService, EDGE_PRESET_ID, recordThread, setP3SignalProvider } = await import('../lib/index.js')
const { quietCloseCheck, QUIET_CLOSE_MS } = await import('../lib/lifecycle.mjs')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'

let ORIG_USERPROFILE = null
let HOMES = []

beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE; A2AEdgeCollabPlugin?._resetPrimaryClaimsForTests?.() })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'a2a-loc-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: DEV_A }))
  return home
}

function d(file) {
  return join(process.env.USERPROFILE, '.dsh', file)
}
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

// ── L1/L2 threadSend → 时间线 → 持久 ────────────────────────────────────────

test('L1: threadSend 本地落库（SENT+outbox）+ 联系人簿种条目 + 线程行 self 方向', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', displayName: '对外智能体' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  plugin.edgeSessionId = 'session-x'
  try {
    const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
    const r = await svc.threadSend(DEV_B, 't-e2e', '请把这轮基准结果整理成表格。', '小北')
    assert.equal(r.ok, true)
    // 本地落库：SENT 履历 + outbox 待转发（P3 数据面前不伪造送达）
    const sent = jsonIn(d(join('a2a-data', 'sent')))
    const outbox = jsonIn(d(join('a2a-data', 'outbox')))
    assert.equal(Object.keys(sent).length, 1, 'SENT 履历恰一封')
    assert.equal(Object.keys(outbox).length, 1, 'outbox 待转发一份')
    const env = Object.values(sent)[0]
    assert.equal(env.fromDeviceId, DEV_A, '发件方=本侧设备身份')
    assert.equal(env.toDeviceId, DEV_B, '收件方=联系人设备身份')
    assert.equal(env.role, 'user', 'composer 发言=user 角色')
    // 联系人簿自动种条目（E2E 树可见）
    const book = JSON.parse(readFileSync(d('a2a-contacts.json'), 'utf8'))
    assert.equal(book.contacts[DEV_B]?.displayName, '小北', '联系人簿自动种条目带 displayName')
    // 线程行：first writer pins direction=self；Rev.2.7 绑定为空（自发起线程
    // 不绑置顶会话——线程协作会话由首封对端信件物化，会话域分离）
    const led = threadsLedger()
    assert.equal(led?.schemaVer, 2, '线程账本 schemaVer:2')
    assert.equal(led.threads['t-e2e']?.initiator, 'self')
    assert.equal(led.threads['t-e2e']?.initiatorDeviceId, DEV_A)
    assert.equal(led.threads['t-e2e']?.sessionId, undefined, 'Rev.2.7：自发起线程不绑置顶会话（绑定空待物化）')
    // 时间线上屏：thread() 读回 = SENT 气泡
    const t = await svc.thread(DEV_B)
    assert.equal(t.messages.length, 1, 'thread() 读回信封')
    assert.equal(t.messages[0].box, 'SENT', '本侧发言=SENT（右气泡）')
    assert.equal(t.messages[0].body, '请把这轮基准结果整理成表格。')
    // 重载持久：新 service 实例（同一 HOME）读回同一封
    const svc2 = new A2AContactsService({ inject: () => {} }, cfg, plugin)
    const t2 = await svc2.thread(DEV_B)
    assert.equal(t2.messages.length, 1, '重载后时间线仍在（本地文件持久）')
  } finally { await plugin.stop() }
})

test('L2: threadIndex 出树数据源——台账行 ∪ 本地账本行，联系人树可见', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  plugin.edgeSessionId = 'session-x'
  try {
    const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
    await svc.threadSend(DEV_B, 't-idx', '把结果回传。', '小北')
    const idx = await svc.threadIndex()
    assert.equal(idx.selfDeviceId, DEV_A)
    const row = idx.items.find((it) => it.threadKey === 't-idx')
    assert.ok(row, 'threadIndex 含 threadSend 线程（树可见）')
    assert.equal(row.initiator, 'self')
    assert.equal(row.peerDeviceId, DEV_B, '对端归属=联系人设备身份')
    assert.equal(idx.agentSessionIds.length, 1, 'agentSessionIds=对外专属会话钉存')
    // directory：联系人簿条目成卡
    const dir = await svc.directory()
    assert.equal(dir.contacts.length, 1)
    assert.equal(dir.contacts[0].deviceId, DEV_B)
    assert.equal(dir.contacts[0].displayName, '小北')
    assert.equal(dir.self.deviceId, DEV_A)
  } finally { await plugin.stop() }
})

test('L3: 身份字段全链=设备身份；a2a-state.json schemaVer + selfDeviceId 稳定', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  try {
    const st1 = JSON.parse(readFileSync(d('a2a-state.json'), 'utf8'))
    assert.equal(st1.selfDeviceId, DEV_A, 'ensureState 尊重钉存身份（不重生成）')
    assert.equal(st1.schemaVer, 1)
    // 无 state 文件的全新 HOME → 生成并钉存
    const home2 = mkdtempSync(join(tmpdir(), 'a2a-loc2-'))
    HOMES.push(home2)
    process.env.USERPROFILE = home2
    mkdirSync(join(home2, '.dsh'), { recursive: true })
    const plugin2 = new A2AEdgeCollabPlugin({ inject: () => {} }, { edgeServices: false, selfName: 'A' })
    try {
      const st2 = JSON.parse(readFileSync(join(home2, '.dsh', 'a2a-state.json'), 'utf8'))
      assert.match(st2.selfDeviceId, /^dev-[0-9a-f]{24}$/, '首次启用生成设备身份')
      const st2b = JSON.parse(readFileSync(join(home2, '.dsh', 'a2a-state.json'), 'utf8'))
      assert.equal(st2b.selfDeviceId, st2.selfDeviceId)
    } finally { await plugin2.stop() }
  } finally { await plugin.stop() }
})

test('L4: 线程账本 schemaVer:2——legacy flat map 首读备份 + 空账本重落地（旧行不迁移）', async () => {
  makeHome()
  // 预置 legacy flat map（旧包形态）
  writeFileSync(d('a2a-threads.json'), JSON.stringify({ 'old-thread': { sessionId: 'session-old', updatedAt: '2026-12-01T00:00:00.000Z' } }))
  const cfg = { edgeServices: false, selfName: 'A' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  try {
    const idx = await svc.threadIndex()
    assert.equal(idx.items.length, 0, '旧包行不迁移、不采用')
    const led = threadsLedger()
    assert.equal(led?.schemaVer, 2, 'schemaVer:2 账本已落地')
    assert.ok(existsSync(d('a2a-threads.json.bak-edge-local-20261228')), 'legacy 原件备份在案')
  } finally { await plugin.stop() }
})

test('L5: markThreadRead 本地归档——inbox → .processed，两级线程语义', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  try {
    const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
    const inbox = d(join('a2a-data', 'inbox'))
    mkdirSync(inbox, { recursive: true })
    const envOf = (id, tid) => ({ id, threadId: tid, from: 'B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A, subject: 's', body: 'b', ts: new Date().toISOString() })
    writeFileSync(join(inbox, 'B-a1.json'), JSON.stringify(envOf('a1', 't-1')))
    writeFileSync(join(inbox, 'B-a2.json'), JSON.stringify(envOf('a2', 't-2')))
    let r = await svc.markThreadRead(DEV_B, 't-1')
    assert.equal(r.moved, 1, 'threadId 过滤：只消费该线程')
    r = await svc.markThreadRead(DEV_B, '')
    assert.equal(r.moved, 1, '空 threadId=消费余下整联系人')
    const proc = jsonIn(d(join('a2a-data', 'inbox', '.processed')))
    assert.equal(Object.keys(proc).length, 2, '两封都落 .processed')
    assert.equal(jsonIn(inbox)['B-a1.json'], undefined, 'inbox 根已清空')
  } finally { await plugin.stop() }
})

// ── A1 对外专属会话（Rev.2.5n）────────────────────────────────────────────

function sessionsStub(calls, { items = null, failList = false } = {}) {
  const state = { items: items ?? [], failList: Boolean(failList) }
  const stub = {
    state, // 用例内可变（stub.state.items = [...] / stub.state.failList = true）
    list: async () => {
      calls.list += 1
      if (state.failList) throw new Error('list timeout')
      return { items: state.items }
    },
    create: async () => {
      calls.create += 1
      return { sessionId: 'session-edge-' + calls.create }
    },
    rename: async (r) => {
      calls.renames.push(r)
      return { title: r.title }
    },
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); return { accepted: true } },
  }
  return stub
}

test('A1: 首 ensure=create+钉存+标题=displayName；复用不再 create；跨重启复用账本 pin', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', displayName: '北岸工作站' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const calls = { list: 0, create: 0, renames: [] }
  plugin.sessionController = sessionsStub(calls, { items: [] })
  try {
    const sid1 = await plugin.ensureEdgeSession()
    assert.equal(calls.create, 1, '首 ensure=create 一次')
    assert.equal(calls.renames.length, 1, '标题 rename 一次')
    assert.equal(calls.renames[0].title, '北岸工作站', '标题=displayName（R10）')
    assert.equal(sid1, 'session-edge-1')
    const st = JSON.parse(readFileSync(d('a2a-state.json'), 'utf8'))
    assert.equal(st.edgeSessionId, 'session-edge-1', 'sessionId 钉存账本')
    assert.equal(st.displayName, '北岸工作站')
    // 复用：不再 create，不再 rename
    const sid2 = await plugin.ensureEdgeSession()
    assert.equal(sid2, sid1)
    assert.equal(calls.create, 1, '存活复用不重复创建')
    assert.equal(calls.renames.length, 1, '标题未变不再重钉')
    // 跨重启：新实例（内存 pin 空）从账本 pin 复活，不 create；行带 cwd=
    // 对外工作区根（隔离守卫 2026-12-29：pin 复用必须 cwd 落点验证）
    A2AEdgeCollabPlugin._resetPrimaryClaimsForTests() // 模拟进程重启（§12.11 认领表按进程）
  const plugin2 = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
    const calls2 = { list: 0, create: 0, renames: [] }
    plugin2.sessionController = sessionsStub(calls2, { items: [{ sessionId: 'session-edge-1', cwd: plugin2.workspaceRoot }] })
    try {
      const sid3 = await plugin2.ensureEdgeSession()
      assert.equal(sid3, 'session-edge-1', '跨重启复用账本 pin（同一 sessionId）')
      assert.equal(calls2.create, 0, '重启不重复创建')
    } finally { await plugin2.stop() }
  } finally { await plugin.stop() }
})

test('A1: displayName 改名联动重钉标题；list 失败绝不 create（A5①）', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', displayName: '旧名' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const calls = { list: 0, create: 0, renames: [] }
  const stub = sessionsStub(calls, { items: [] })
  plugin.sessionController = stub
  try {
    await plugin.ensureEdgeSession()
    const sid = JSON.parse(readFileSync(d('a2a-state.json'), 'utf8')).edgeSessionId
    // R10 改名联动：displayName 变化 → 重钉标题
    plugin.cfg.displayName = '新名'
    // stub 的 list 让 pin 会话存活（reuse 分支；行带 cwd=对外工作区根，
    // 隔离守卫 2026-12-29 要求 pin 复用必须 cwd 落点验证）
    stub.state.items = [{ sessionId: sid, cwd: plugin.workspaceRoot }]
    await plugin.ensureEdgeSession()
    assert.equal(calls.create, 1, '改名校验不新建会话')
    assert.ok(calls.renames.some((r) => r.title === '新名'), '新 displayName 重钉标题')
    // A5①：list 失败 → 复用 pin，绝不 create
    stub.state.failList = true
    const sidFallback = await plugin.ensureEdgeSession()
    assert.equal(sidFallback, sid, 'list 失败复用钉存会话')
    assert.equal(calls.create, 1, 'list 失败不触发 create')
  } finally { await plugin.stop() }
})

test('A1: 会话工作区锚（隔离契约 2026-12-29）——create 固定落对外工作区根，不从用户会话堆推导 cwd', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws') }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const calls = { list: 0, create: 0, renames: [], createdWith: [] }
  const stub = {
    state: { items: [
      { sessionId: 'session-u1', blank: false, cwd: join(process.env.USERPROFILE, 'legacy-user-workspace'), updatedAt: 1700000000000 },
      { sessionId: 'session-u2', blank: true, cwd: join(process.env.USERPROFILE, 'elsewhere'), updatedAt: 1700000009000 },
    ], failList: false },
    list: async () => { calls.list += 1; return { items: stub.state.items } },
    create: async (req) => { calls.create += 1; calls.createdWith.push(req); return { sessionId: 'session-edge-' + calls.create } },
    rename: async (r) => { calls.renames.push(r); return { title: r.title } },
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); return { accepted: true } },
  }
  plugin.sessionController = stub
  try {
    const sid = await plugin.ensureEdgeSession()
    assert.equal(sid, 'session-edge-1')
    assert.deepEqual(calls.createdWith[0], { cwd: plugin.workspaceRoot, agentPreset: EDGE_PRESET_ID }, 'create cwd=对外工作区根（隔离：绝不落用户工作区）+ 会话级 preset 覆盖')
    const st = JSON.parse(readFileSync(d('a2a-state.json'), 'utf8'))
    assert.equal(st.edgeSessionCwd, undefined, '收敛单：工作区归属唯一真源=registry row，账本不再持 cwd 锚副本')
    // 跨重启：钉存会话死亡（list 不再含它）→ 重建仍落对外工作区根（归属稳定，
    // 不随 list 里出现的其他会话 cwd 漂移）
    A2AEdgeCollabPlugin._resetPrimaryClaimsForTests() // 模拟进程重启（§12.11 认领表按进程）
    const plugin2 = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
    const calls2 = { list: 0, create: 0, renames: [], createdWith: [] }
    const stub2 = {
      state: { items: [{ sessionId: 'session-x2', blank: false, cwd: join(process.env.USERPROFILE, 'other'), updatedAt: 1700000000000 }], failList: false },
      list: async () => { calls2.list += 1; return { items: stub2.state.items } },
      create: async (req) => { calls2.create += 1; calls2.createdWith.push(req); return { sessionId: 'session-edge-' + calls2.create } },
      rename: async (r) => { calls2.renames.push(r); return { title: r.title } },
      prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); return { accepted: true } },
    }
    plugin2.sessionController = stub2
    try {
      const sid2 = await plugin2.ensureEdgeSession()
      assert.equal(sid2, 'session-edge-1', '钉存会话不在了 → 重建（幂等 ensure）')
      assert.equal(calls2.create, 1)
      assert.deepEqual(calls2.createdWith[0], { cwd: plugin2.workspaceRoot, agentPreset: EDGE_PRESET_ID }, '重建落对外工作区根 + preset 覆盖（不随 list 漂移）')
    } finally { await plugin2.stop() }
  } finally { await plugin.stop() }
})

test('A1: 隔离守卫——陈旧 pin（cwd ≠ 对外工作区）弃钉重建并清理账本锚', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws') }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const calls = { list: 0, create: 0, renames: [], createdWith: [] }
  // 前架构期遗产：pin 的会话活在用户工作区（cwd=<legacy-user-workspace>）
  const staleRow = { sessionId: 'session-edge-1', blank: false, cwd: join(process.env.USERPROFILE, 'legacy-user-workspace'), updatedAt: 1700000000000 }
  const stub = {
    state: { items: [staleRow], failList: false },
    list: async () => { calls.list += 1; return { items: stub.state.items } },
    create: async (req) => { calls.create += 1; calls.createdWith.push(req); return { sessionId: 'session-edge-' + calls.create } },
    rename: async (r) => { calls.renames.push(r); return { title: r.title } },
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); return { accepted: true } },
  }
  plugin.sessionController = stub
  plugin.edgeSessionId = 'session-edge-1' // 模拟内存 pin（另一路径：账本 pin 同理）
  try {
    const sid = await plugin.ensureEdgeSession()
    assert.equal(sid, 'session-edge-1', '陈旧 pin 弃钉 → create #1 新建（隔离守卫生效；stub 以 create 序号命名）')
    assert.equal(calls.create, 1, '守卫触发重建')
    assert.deepEqual(calls.createdWith[0], { cwd: plugin.workspaceRoot, agentPreset: EDGE_PRESET_ID }, '重建落对外工作区根')
    const st = JSON.parse(readFileSync(d('a2a-state.json'), 'utf8'))
    assert.equal(st.edgeSessionId, 'session-edge-1', '账本重钉新会话')
    assert.equal(st.edgeWorkspaceId, undefined, '陈旧 edgeWorkspaceId 一并清理')
    assert.equal(st.edgeSessionCwd, undefined, '收敛单：edgeSessionCwd 不再写入（弃钉清理保留）')
  } finally { await plugin.stop() }
})

test('A1: 隔离守卫（归档死态）——pin 在对外工作区但落 registry 归档集 → 弃钉重建', async () => {
  // 机制（dsh-workspace/lib/index.js:506 archivedSessionIds getter + 宿主
  // archived-session-gate）：归档的对外会话 nudge 必死，且客户端 restoreSelection
  // 复活它会踩 released 循环把 composer 锁死在假空态——cwd 正确也必须弃钉。
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws') }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const calls = { list: 0, create: 0, renames: [], createdWith: [] }
  const stub = {
    state: { items: [{ sessionId: 'session-edge-1', blank: false, cwd: join(process.env.USERPROFILE, 'ws'), updatedAt: 1700000000000 }], failList: false },
    list: async () => { calls.list += 1; return { items: stub.state.items } },
    create: async (req) => { calls.create += 1; calls.createdWith.push(req); return { sessionId: 'session-edge-' + calls.create } },
    rename: async (r) => { calls.renames.push(r); return { title: r.title } },
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); return { accepted: true } },
  }
  plugin.sessionController = stub
  plugin.workspaceRegistry = { archivedSessionIds: ['session-edge-1'] } // registry 注入面；无 resolveByPath → 走 cwd 回退
  plugin.edgeSessionId = 'session-edge-1'
  try {
    const sid = await plugin.ensureEdgeSession()
    assert.equal(sid, 'session-edge-1', '归档死态 pin 弃钉 → create #1 重建（cwd 相同也拦）')
    assert.equal(calls.create, 1, '归档 pin 触发重建')
    assert.deepEqual(calls.createdWith[0], { cwd: plugin.workspaceRoot, agentPreset: EDGE_PRESET_ID }, '重建落对外工作区根')
    // 对照格：归档集不含 pin → 正常复用不重建
    plugin2_check: {
      const calls2 = { list: 0, create: 0, renames: [] }
      const stub2 = {
        state: { items: [{ sessionId: 'session-edge-1', blank: false, cwd: join(process.env.USERPROFILE, 'ws'), updatedAt: 1700000000000 }], failList: false },
        list: async () => { calls2.list += 1; return { items: stub2.state.items } },
        create: async () => { calls2.create += 1; return { sessionId: 'session-should-not-create' } },
        rename: async (r) => { calls2.renames.push(r); return { title: r.title } },
        prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); return { accepted: true } },
      }
      const plugin2 = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
      plugin2.workspaceRegistry = { archivedSessionIds: [] }
      plugin2.sessionController = stub2
      try {
        const sid2 = await plugin2.ensureEdgeSession()
        assert.equal(sid2, 'session-edge-1', '未归档 pin 正常复用')
        assert.equal(calls2.create, 0, '未归档 pin 不重建')
      } finally { await plugin2.stop() }
    }
  } finally { await plugin.stop() }
})

test('回执单发闸——同 thread|target|body 60s 窗内重复 dispatch 被抑制（E2E 双回执根因修复）', async () => {
  makeHome()
  writeFileSync(d('a2a-contacts.json'), JSON.stringify({ 'dev-peer-99999999': { deviceId: 'dev-peer-99999999', displayName: '北岸' } }), 'utf8')
  const cfg = { edgeServices: false, selfName: 'A' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  plugin._lastIncoming = { threadId: 't-dup', from: '北岸', fromDeviceId: 'dev-peer-99999999' }
  try {
    // E2E 实证形态：watchTurnDispatch 补拍与 tickPipeline 迁移两路各 dispatch
    // 一次，文本源不同（follow 流截断 vs 落账全文）绕过 dispatchTurnOnce 签名
    // → 两个 id 的同内容回执。收口闸按 (thread|targetDevice|body) 拦截。
    const turn = '已批准。\n```a2a\n' + JSON.stringify({ a2a_target: '北岸', a2a_body: '已批准，开始执行基准任务。' }) + '\n```'
    await plugin.dispatchFromBlock(turn)
    assert.equal(Object.keys(jsonIn(d(join('a2a-data', 'outbox')))).length, 1, '首 dispatch 恰一出站信封')
    await plugin.dispatchFromBlock(turn) // 同路重放（同文本）
    await plugin.dispatchFromBlock('变体路前缀不同\n' + turn) // 异路文本变体
    assert.equal(Object.keys(jsonIn(d(join('a2a-data', 'outbox')))).length, 1, '同键 60s 窗内两路重放全部被收口单发闸抑制（outbox 恒一）')
  } finally { await plugin.stop() }
})

test('Rev.2.7 线程会话物化——首建绑定+复用零重建；死/归档同题重建（历史不保）；闸豁免', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws') }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const calls = { create: 0, createdWith: [], renames: [] }
  const stub = {
    state: { items: [], failList: false },
    list: async () => { return { items: stub.state.items } },
    create: async (req) => { calls.create += 1; calls.createdWith.push(req); return { sessionId: 'session-TH-' + calls.create } },
    rename: async (r) => { calls.renames.push(r); return { title: r.title } },
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); return { accepted: true } },
  }
  plugin.sessionController = stub
  try {
    const s1 = await plugin.ensureThreadSession('t-x', { peerName: '对外智能体-B', subject: 'R1 主题' })
    assert.equal(s1, 'session-TH-1', '首建：物化线程会话')
    assert.deepEqual(calls.createdWith[0], { workspaceId: 'ws-1', agentPreset: EDGE_PRESET_ID }, '落对外工作区 registry 行 + edge preset')
    assert.equal(calls.renames[0]?.title, '对外智能体-B · R1 主题', '标题=「<对端名> · <主题>」')
    stub.state.items = [{ sessionId: 'session-TH-1', blank: false, cwd: join(process.env.USERPROFILE, 'ws') }] // 物化后存活（复用格前置）
    const led = JSON.parse(readFileSync(d('a2a-threads.json'), 'utf8'))
    assert.equal(led.threads['t-x']?.sessionId, 'session-TH-1', '绑定持久进 threads 表')
    // 复用：绑定存活 → 零 create（①闸豁免面：线程路径不受 5min 闸限，连建两线程即证）
    const s1b = await plugin.ensureThreadSession('t-x', { peerName: '对外智能体-B', subject: 'R1 主题' })
    assert.equal(s1b, 'session-TH-1')
    assert.equal(calls.create, 1, '存活绑定零重建')
    const s2 = await plugin.ensureThreadSession('t-y', { peerName: '对外智能体-B', subject: 'R2 主题' })
    assert.equal(s2, 'session-TH-2', '第二线程立即物化（①5min 闸豁免面）')
    // Rev.2.8③：绑定死亡 = 用户显式删除（宿主误回收已查实排除）→ 清映射、
    // 不重建、账本不动；返回 null，下一拍来信走首建开新会话（社交软件删聊天）
    stub.state.items = [{ sessionId: 'session-TH-2', blank: false, cwd: join(process.env.USERPROFILE, 'ws') }] // TH-1 死了
    const s1c = await plugin.ensureThreadSession('t-x', { peerName: '对外智能体-B', subject: 'R1 主题' })
    assert.equal(s1c, null, '死绑定 → 清映射返回 null（不架构性重建盖历史）')
    assert.equal(calls.create, 2, '死亡路径零 create')
    const ledAfter = JSON.parse(readFileSync(d('a2a-threads.json'), 'utf8'))
    assert.equal(ledAfter.threads['t-x']?.sessionId, undefined, '映射已清（仅 sessionId 字段）')
    assert.ok(ledAfter.threads['t-x'] && typeof ledAfter.threads['t-x'] === 'object', '行本身保留（账本不动）')
    // 下一拍来信开新会话（③ 下半句）：绑定已清 → 首建路径
    const s1d = await plugin.ensureThreadSession('t-x', { peerName: '对外智能体-B', subject: 'R1 主题' })
    assert.equal(s1d, 'session-TH-3', '映射清除后下一拍来信开新会话（首建）')
    assert.equal(JSON.parse(readFileSync(d('a2a-threads.json'), 'utf8')).threads['t-x'].sessionId, 'session-TH-3', '新会话重绑')
    // 归档 = 同 ③ 路径（存活但落 registry 归档集）
    plugin.workspaceRegistry.archivedSessionIds = ['session-TH-3']
    const s1e = await plugin.ensureThreadSession('t-x', { peerName: '对外智能体-B', subject: 'R1 主题' })
    assert.equal(s1e, null, '归档绑定同 ③：清映射返回 null')
    assert.equal(calls.create, 3, '归档路径零 create')
    const s1f = await plugin.ensureThreadSession('t-x', { peerName: '对外智能体-B', subject: 'R1 主题' })
    assert.equal(s1f, 'session-TH-4', '归档清除后下一拍开新会话')
  } finally { await plugin.stop() }
})

test('Rev.2.7 poller 按线程路由——两线程信封注入各自协作会话，置顶会话零流量', async () => {
  makeHome()
  const inbox = d(join('a2a-data', 'inbox'))
  mkdirSync(inbox, { recursive: true })
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const envOf = (id, tid, subject) => ({ id, threadId: tid, from: '对外智能体-B', fromDeviceId: 'dev-peer-99999999', to: 'A', toDeviceId: DEV_A, subject, body: subject + ' 正文', ts: new Date().toISOString() })
  writeFileSync(join(inbox, 'B-r1.json'), JSON.stringify(envOf('e-r1', 't-th-1', 'R1 主题')))
  writeFileSync(join(inbox, 'B-r2.json'), JSON.stringify(envOf('e-r2', 't-th-2', 'R2 主题')))
  // 联系人在簿（Rev.2.9 通讯簿元数据白名单在场的前提）
  writeFileSync(d('a2a-contacts.json'), JSON.stringify({ contacts: { 'dev-peer-99999999': { deviceId: 'dev-peer-99999999', displayName: '对外智能体-B', updatedAt: '2026-12-29T05:00:00.000Z' } } }), 'utf8')
  const prompts = []
  const created = []
  plugin.edgeSessionId = 'session-PIN'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-PIN', cwd: join(process.env.USERPROFILE, 'ws'), blank: false }] }),
    create: async (req) => { created.push(req); return { sessionId: 'session-TH-' + created.length } },
    rename: async () => ({ title: 'x' }),
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); prompts.push(req); return { accepted: true } },
    inspect: async () => ({ events: [] }),
  }
  try {
    await plugin.pollInboxNudge()
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(prompts.length, 2, '两线程各一拍注入')
    const sids = prompts.map((p) => p.sessionId)
    // r35 可玩版①（协调线修正）：唤醒落线程家会话——两线程各自注入自己的绑定
    // 会话（session-TH-1/2），置顶 rail 零流量（rail 只承载用户对话/交办）。
    assert.ok(sids.includes('session-TH-1') && sids.includes('session-TH-2'), 'nudge 各落线程家会话（r35）')
    assert.ok(sids.every((s) => s !== 'session-PIN'), '置顶会话零流量（rail 不收协作注入）')
    assert.match(prompts[0].content[0].text, /R1 主题/, '线程上下文随注入')
    assert.match(prompts[1].content[0].text, /R2 主题/, '线程上下文随注入')
    // Rev.2.9 会话上下文隔离：线程 X 的注入不得含线程 Y 的消息正文/主题
    assert.ok(!prompts[0].content[0].text.includes('R2 主题'), '线程 1 注入不含线程 2 主题')
    assert.ok(!prompts[1].content[0].text.includes('R1 主题'), '线程 2 注入不含线程 1 主题')
    assert.ok(!prompts[0].content[0].text.includes('R2 主题 正文'), '线程 1 注入不含线程 2 正文')
    assert.ok(!prompts[1].content[0].text.includes('R1 主题 正文'), '线程 2 注入不含线程 1 正文')
    assert.ok(!prompts[0].content[0].text.includes('联系人簿'), '名单块每回合复读退场（2026-12-31 瘦身令②；名单在 preset 系统上下文版本化注入）')
    const led = JSON.parse(readFileSync(d('a2a-threads.json'), 'utf8'))
    assert.equal(led.threads['t-th-1']?.sessionId, 'session-TH-1', '线程→联系窗会话绑定持久（t-th-1；stub create 物化序）')
    assert.equal(led.threads['t-th-2']?.sessionId, 'session-TH-2', '线程→联系窗会话绑定持久（t-th-2）')
    assert.deepEqual(created[0], { workspaceId: 'ws-1', agentPreset: EDGE_PRESET_ID }, '物化走对外工作区+edge preset')
  } finally { await plugin.stop() }
})

test('联系人感知——nudge 条目名走 contacts v2 解析链；名单块退场（摘要只在 preset 系统上下文）', async () => {
  makeHome()
  const inbox = d(join('a2a-data', 'inbox'))
  mkdirSync(inbox, { recursive: true })
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const envOf = (id, tid, subject) => ({ id, threadId: tid, from: '对外智能体-B', fromDeviceId: 'dev-peer-99999999', to: 'A', toDeviceId: DEV_A, subject, body: subject + ' 正文', ts: new Date().toISOString() })
  writeFileSync(join(inbox, 'B-c1.json'), JSON.stringify(envOf('e-c1', 't-c1', '联系人感知')))
  const prompts = []
  plugin.edgeSessionId = 'session-PIN'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-PIN', cwd: join(process.env.USERPROFILE, 'ws'), blank: false }] }),
    create: async () => ({ sessionId: 'session-TH-' + (prompts.length + 1) }),
    rename: async () => ({ title: 'x' }),
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); prompts.push(req); return { accepted: true } },
    inspect: async () => ({ events: [] }),
  }
  try {
    // 有联系人：摘要带名称/设备尾号/信任状态
    writeFileSync(d('a2a-contacts.json'), JSON.stringify({ contacts: { 'dev-peer-99999999': { deviceId: 'dev-peer-99999999', displayName: '对外智能体-B', updatedAt: '2026-12-29T05:00:00.000Z' } } }), 'utf8')
    plugin.seenInbox = null
    await plugin.pollInboxNudge()
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(prompts.length, 1)
    const text = String(prompts[0].content?.[0]?.text ?? '')
    assert.match(text, /【来自 对外智能体-B】/, '条目名走 contacts v2 解析链（联系人感知保留在条目名）')
    assert.ok(!text.includes('联系人簿'), '名单块每回合复读退场（2026-12-31 瘦身令②）')
    // 零联系人：如实一行（新线程 id：上一段的 t-c1 已绑定死态会话，Rev.2.8③
    // 会走清映射路径不注入——换新线程直测零联系人分支）
    writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads: {} }), 'utf8')
    // F8① 归档闭环（2026-12-29）：nudge admit 后 poller 立即归档——不再手工
    // rename，直接断言信封已进 .processed（处理→归档闭环）
    assert.ok(existsSync(join(inbox, '.processed', 'B-c1.json')), 'F8①：已处理信封 poller 即归档（无需外部清理）')
    mkdirSync(join(inbox, '.processed'), { recursive: true })
    writeFileSync(join(inbox, 'B-c2.json'), JSON.stringify(envOf('e-c2', 't-c2', '联系人感知二')), 'utf8')
    const prompts2 = []
    A2AEdgeCollabPlugin._resetPrimaryClaimsForTests() // 模拟进程重启（§12.11 认领表按进程）
    const plugin2 = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
    plugin2.workspaceRegistry = plugin.workspaceRegistry
    plugin2.edgeSessionId = 'session-PIN'
    plugin2.sessionController = {
      list: async () => ({ items: [{ sessionId: 'session-PIN', cwd: join(process.env.USERPROFILE, 'ws'), blank: false }] }),
      create: async () => ({ sessionId: 'session-TH-x' }),
      rename: async () => ({ title: 'x' }),
      prompt: async (req) => { prompts2.push(req); return { accepted: true } },
      inspect: async () => ({ events: [] }),
    }
    try {
      writeFileSync(d('a2a-contacts.json'), JSON.stringify({ contacts: {} }), 'utf8')
      plugin2.seenInbox = null
      await plugin2.pollInboxNudge()
      await new Promise((r) => setTimeout(r, 120))
      assert.equal(prompts2.length, 1)
      // 零联系人：条目名回退信封 from 原始名（诚实降级）；名单块零联系人行不再注入
      assert.match(String(prompts2[0].content?.[0]?.text ?? ''), /【来自 对外智能体-B】/, '零联系人条目名回退原始 from')
      assert.ok(!String(prompts2[0].content?.[0]?.text ?? '').includes('当前无已配对联系人'), '名单块零联系人行随退场')
    } finally { await plugin2.stop() }
  } finally { await plugin.stop() }
})

test('letter_in 数据位——入站信确认入窗即发（body 逐字）；重拍幂等（envelopeId 恰好一次）', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const inbox = d(join('a2a-data', 'inbox'))
  mkdirSync(inbox, { recursive: true })
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const created = []; const prompts = []
  lifecycleStub(plugin, created, prompts)
  const readLetterIns = () => {
    const logFile = d(join('a2a-logs', 'a2a.log'))
    if (!existsSync(logFile)) return []
    return readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.code === 'letter_in')
  }
  try {
    writeFileSync(join(inbox, 'B-li.json'), JSON.stringify({
      id: 'li-1', threadId: 't-li', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '链路自检', body: '收到 ping-自检-005822，回执确认。\n第二行逐字在场。',
      ts: new Date().toISOString(),
    }))
    plugin.seenInbox = new Set()
    await plugin.pollInboxNudge()
    await new Promise((r) => setTimeout(r, 120))
    let events = readLetterIns()
    assert.equal(events.length, 1, 'letter_in 恰好一条')
    const ev = events[0]
    assert.equal(ev.level, 'info', 'level=info')
    assert.equal(ev.envelopeId, 'li-1', 'envelopeId 在场')
    assert.equal(ev.threadId, 't-li', 'threadId 在场')
    assert.equal(ev.peer, '对外智能体-B', 'peer=来信人名（与 letter_out 键对称）')
    assert.equal(ev.peerDeviceId, DEV_B, 'peerDeviceId 在场')
    assert.equal(ev.from, '对外智能体-B', 'from 别名在场（client d.peer ?? d.from 兜底链）')
    assert.equal(ev.subject, '链路自检', 'subject 在场')
    // body 键在场但日志通道按 logger 秘密卫生规则 redact（lib/logger.mjs body→[redacted len=N]）——
    // 逐字正文的真源=信封文件（.processed 处理件），client 行渲染按 envelopeId 取原文件，不取日志。
    assert.match(String(ev.body), /^\[redacted len=\d+\]$/, 'body 键在场（日志通道按秘密卫生 redact——真源=信封文件）')
    const processed = JSON.parse(readFileSync(join(inbox, '.processed', 'B-li.json'), 'utf8'))
    assert.equal(processed.body, '收到 ping-自检-005822，回执确认。\n第二行逐字在场。', '逐字正文真源=信封处理件（含换行，禁吞字）')
    assert.ok(ev.sessionId, 'sessionId=联系窗绑定会话在场')
    // 重拍幂等：信件回退未读重评（seenInbox 移除）→ 不重发
    plugin.seenInbox.delete('B-li.json')
    await plugin.pollInboxNudge()
    await new Promise((r) => setTimeout(r, 120))
    events = readLetterIns()
    assert.equal(events.filter((e) => e.envelopeId === 'li-1').length, 1, '重拍不重发（envelopeId 幂等恰好一次）')
  } finally { await plugin.stop() }
})

test('letter_in peerDeviceId 硬保证——①env 直取 ②账本回退 ③全缺=不发+warn（显示名绝不充当设备 id）', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const readLetterIns = () => {
    const logFile = d(join('a2a-logs', 'a2a.log'))
    if (!existsSync(logFile)) return []
    return readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.code === 'letter_in')
  }
  const readWarns = () => {
    const logFile = d(join('a2a-logs', 'a2a.log'))
    if (!existsSync(logFile)) return []
    return readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.code === 'letter_in_no_device')
  }
  try {
    // ① env.fromDeviceId 直取（真机形态 dev-+24hex）
    const ok1 = plugin._emitLetterIn({ id: 'pd-1', from: '对外智能体-B', fromDeviceId: DEV_B, subject: 's', body: 'b' }, 't-pd', 'session-win')
    assert.equal(ok1, true, '①fromDeviceId 在场 → 发')
    assert.equal(readLetterIns().find((e) => e.envelopeId === 'pd-1')?.peerDeviceId, DEV_B, '①peerDeviceId===env.fromDeviceId')
    // ② env 缺 fromDeviceId → 线程账本行 peerDeviceId 回退
    recordThread('t-pd-fb', null, 'peer', 'dev-aaaaaaaaaaaaaaaaaaaaaaaa', '主题', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
    const ok2 = plugin._emitLetterIn({ id: 'pd-2', from: '对外智能体-B', subject: 's', body: 'b' }, 't-pd-fb', 'session-win')
    assert.equal(ok2, true, '②账本回退 → 发')
    assert.equal(readLetterIns().find((e) => e.envelopeId === 'pd-2')?.peerDeviceId, DEV_B, '②peerDeviceId=账本行 peerDeviceId')
    // ②b contacts v2 按来信名回退（无账本行）
    writeFileSync(d('a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: 'x', updatedAt: 'x' } } }), 'utf8')
    const ok2b = plugin._emitLetterIn({ id: 'pd-2b', from: '对外智能体-B', subject: 's', body: 'b' }, 't-none', 'session-win')
    assert.equal(ok2b, true, '②b contacts 按名回退 → 发')
    assert.equal(readLetterIns().find((e) => e.envelopeId === 'pd-2b')?.peerDeviceId, DEV_B, '②b peerDeviceId=contacts deviceId')
    // ③ 全缺（无 fromDeviceId/无账本行/无名匹配）→ 不发 + letter_in_no_device warn
    const ok3 = plugin._emitLetterIn({ id: 'pd-3', from: '陌生来客', subject: 's', body: 'b' }, 't-none', 'session-win')
    assert.equal(ok3, false, '③全缺 → 不发事件')
    assert.equal(readLetterIns().filter((e) => e.envelopeId === 'pd-3').length, 0, '③零 letter_in（宁缺毋假）')
    assert.ok(readWarns().some((w) => w.envelopeId === 'pd-3' && w.level === 'warn'), '③letter_in_no_device warn 在场')
    // ③b 形状门：fromDeviceId 在场但非真机形态且无任何回退可解析 → 判无效不发
    const ok3b = plugin._emitLetterIn({ id: 'pd-3b', from: '陌生来客', fromDeviceId: '陌生来客', subject: 's', body: 'b' }, 't-none', 'session-win')
    assert.equal(ok3b, false, '③b 形状门：非真机形态且回退全缺 → 判无效不发')
    assert.equal(readLetterIns().filter((e) => e.envelopeId === 'pd-3b').length, 0, '③b 零 letter_in（宁缺毋假）')
    // ③c 形状门自愈：fromDeviceId 非真机形态但来信名命中 contacts → 用 contacts 真设备 id
    const ok3c = plugin._emitLetterIn({ id: 'pd-3c', from: '对外智能体-B', fromDeviceId: '对外智能体-B', subject: 's', body: 'b' }, 't-none', 'session-win')
    assert.equal(ok3c, true, '③c 形状无效但名可解析 → contacts 真设备 id 自愈')
    assert.equal(readLetterIns().find((e) => e.envelopeId === 'pd-3c')?.peerDeviceId, DEV_B, '③c peerDeviceId=contacts 真设备 id（显示名不入）')
  } finally { await plugin.stop() }
})

test('A1: edgeSession RPC——sessionId/displayName/workspace（Q5 已结案：默认 <dataDir>/a2a-workspace，P3 bootstrap）', async () => {
  const home = makeHome()
  const cfg = { edgeServices: false, selfName: 'A', displayName: '北岸工作站' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const calls = { list: 0, create: 0, renames: [] }
  plugin.sessionController = sessionsStub(calls, { items: [] })
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  try {
    const s = await svc.edgeSession()
    assert.equal(s.sessionId, 'session-edge-1')
    assert.equal(s.displayName, '北岸工作站')
    // Q5 结案（2026-12-28 协调者自决，用户授权全权执行期间）：默认
    // <dataDir>/a2a-workspace，config workspaceRoot 可覆盖；幂等 ensure。
    assert.equal(s.workspace, join(home, '.dsh', 'a2a-workspace'))
    assert.ok(existsSync(join(home, '.dsh', 'a2a-workspace')), 'workspace directory ensured on startup')
  } finally { await plugin.stop() }
})

// ── R2.12 任务队列快照（发/收 双列表；诚实降级无排队位数）────────────────────

test('R2.12: queueSnapshot 单请求粒度——outbound=我发的每个信封；inbound=inbox 到达序+处理中；死线程/已收口不出列', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws') }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  try {
    recordThread('t-out1', null, 'self', DEV_A, '基准任务')
    const inbox = d(join('a2a-data', 'inbox'))
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'b-m1.json'), JSON.stringify({ id: 'm1', threadId: 't-in1', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '第二顺位', body: 'b', ts: '2026-12-29T10:00:00Z' }))
    writeFileSync(join(inbox, 'b-m2.json'), JSON.stringify({ id: 'm2', threadId: 't-in2', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '第一顺位', body: 'a', ts: '2026-12-29T09:00:00Z' }))
    const sentDir = d(join('a2a-data', 'sent'))
    mkdirSync(sentDir, { recursive: true })
    writeFileSync(join(sentDir, 's1.json'), JSON.stringify({ id: 's1', threadId: 't-out1', fromDeviceId: DEV_A, toDeviceId: DEV_B, subject: '基准任务', body: '基准任务全文', ts: '2026-12-29T08:00:00Z' }))
    const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
    const snap = await svc.queueSnapshot()
    assert.ok(Array.isArray(snap.outbound) && Array.isArray(snap.inbound))
    // outbound：单信封行（s1），状态=已发出，带 envelopeId/sessionName/lastEvent
    const out1 = snap.outbound.find((r) => r.envelopeId === 's1')
    assert.ok(out1, '我发信封在 outbound（单请求粒度）')
    assert.equal(out1.status, '已发出')
    assert.equal(out1.subject, '基准任务')
    assert.equal(out1.threadKey, 't-out1')
    assert.ok(out1.lastEvent && out1.lastEvent.code === 'queued' && out1.lastEvent.label === '已发出', 'lastEvent=真实状态码+label+时间')
    assert.equal(out1.content, '基准任务全文', 'content=请求正文（队列行内容区，marquee 数据源）')
    assert.ok(!snap.inbound.some((r) => r.envelopeId === 's1'), '我发信封不入 inbound')
    // inbound：inbox 未读按 ts 到达序（m2 早于 m1），每信一行
    const inIds = snap.inbound.filter((r) => r.envelopeId === 'm1' || r.envelopeId === 'm2').map((r) => r.envelopeId)
    assert.deepEqual(inIds, ['m2', 'm1'], 'inbound 按到达序=预计处理序（无排队位数，诚实降级）')
    const m2 = snap.inbound.find((r) => r.envelopeId === 'm2')
    assert.equal(m2.status, '待处理')
    assert.equal(m2.peerName, '对外智能体-B')
    assert.equal(m2.content, 'a', 'inbound content=信封正文')
    assert.deepEqual(m2.lastEvent, { code: 'inbound_pending', label: '待处理', at: '2026-12-29T09:00:00Z' })
    // 已收口信封不出列：s2 发出后有更晚对端回信 r1
    writeFileSync(join(sentDir, 's2.json'), JSON.stringify({ id: 's2', threadId: 't-done', fromDeviceId: DEV_A, toDeviceId: DEV_B, subject: '已收口任务', ts: '2026-12-29T07:00:00Z' }))
    writeFileSync(join(inbox, 'b-r1.json'), JSON.stringify({ id: 'r1', threadId: 't-done', from: '对外智能体-B', fromDeviceId: DEV_B, subject: '结果回信', body: 'done', ts: '2026-12-29T07:30:00Z' }))
    const snap3 = await svc.queueSnapshot()
    assert.ok(!snap3.outbound.some((r) => r.envelopeId === 's2'), '已收口信封不进 outbound 队列')
  } finally { await plugin.stop() }
})

test('R2.11: 置顶发起的 dispatchFromBlock 新线程首记 origin=user-initiated（路由依据）', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', peer: { name: 'B' }, workspaceRoot: join(process.env.USERPROFILE, 'ws') }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  try {
    // 造联系人簿 + selfDeviceId（置顶会话路径：sessionId=null → threadId 无反查 → 新线程）
    const st = JSON.parse(readFileSync(d('a2a-state.json'), 'utf8'))
    st.selfDeviceId = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'
    writeFileSync(d('a2a-state.json'), JSON.stringify(st))
    writeFileSync(d('a2a-contacts.json'), JSON.stringify({ 'dev-bbbbbbbbbbbbbbbbbbbbbbbb': { deviceId: 'dev-bbbbbbbbbbbbbbbbbbbbbbbb', displayName: '对外智能体-B', createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z' } }))
    await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"用户从置顶会话直接发的任务"}\n```', null)
    const reg = JSON.parse(readFileSync(d('a2a-threads.json'), 'utf8'))
    const rows = Object.values(reg.threads ?? {})
    assert.equal(rows.length, 1, '新线程落账本')
    assert.equal(rows[0].origin, 'user-initiated', '置顶发起 outbound 首记 user-initiated（Rev.2.10① 路由依据）')
  } finally { await plugin.stop() }
})

// ── 日志系统（2026-12-29 用户点名）───────────────────────────────────────────

test('LOG: 分级日志——info 级无 debug 噪音；debug 级全量；双落点 stdout+滚动文件', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), logLevel: 'debug' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {}, on: () => () => {} }, cfg)
  try {
    plugin.log.event('debug', 'gate_decision', { envelopeId: 'm-x', threadId: 't-x', note: 'action=nudge direct' })
    plugin.log.event('info', 'queued_local', { envelopeId: 'm-x', threadId: 't-x', peer: 'dev-b', note: 'via=test' })
    plugin.log.event('warn', 'fence_denied', { note: 'test warn' })
    const logFile = d(join('a2a-logs', 'a2a.log'))
    assert.ok(existsSync(logFile), '日志文件落 <dataDir>/a2a-logs/a2a.log')
    const lines = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const codes = lines.map((l) => l.code)
    assert.deepEqual(codes, ['boot', 'edge_workspace_ensure', 'isolation_guard_armed', 'contact_gate_bus_check', 'contact_gate_armed', 'gate_decision', 'queued_local', 'fence_denied'], 'debug 级全量落文件（含 boot、构造期 workspace ensure 与围栏/直达闸挂载行——2026-12-31 根因批后 ctx.on 可用即如实挂载）')
    for (const l of lines) {
      assert.ok(l.ts, '每行带时间戳')
      assert.ok(l.level, '每行带级别')
    }
    const gate = lines.find((l) => l.code === 'gate_decision')
    assert.equal(gate.envelopeId, 'm-x', '生命周期行带 envelopeId')
    assert.equal(gate.threadId, 't-x', '生命周期行带 threadId')
  } finally { await plugin.stop() }

  // info 级：文件仍写全级别（含 debug）；仅 stdout 按级别过滤（debug 不出 stdout）
  makeHome()
  const cfg2 = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws') }
  const plugin2 = new A2AEdgeCollabPlugin({ inject: () => {}, on: () => () => {} }, cfg2)
  const origWarn = console.warn
  const stdoutWarns = []
  try {
    console.warn = (...a) => { stdoutWarns.push(a.join(' ')) }
    plugin2.log.event('debug', 'gate_decision', { envelopeId: 'm-y', note: 'file only' })
    plugin2.log.event('info', 'queued_local', { envelopeId: 'm-y', note: 'kept' })
    const logFile = d(join('a2a-logs', 'a2a.log'))
    const lines = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.ok(lines.some((l) => l.code === 'gate_decision' && l.level === 'debug'), 'info 级文件仍含 debug 行（文件写全级别）')
    assert.ok(lines.some((l) => l.code === 'queued_local'), 'info 级保留生命周期行')
    assert.ok(!stdoutWarns.some((s) => s.includes('"code":"gate_decision"')), 'info 级 stdout 过滤 debug（无噪音）')
    assert.ok(stdoutWarns.some((s) => s.includes('"code":"queued_local"')), 'info 级 stdout 保留 info 行')
  } finally { console.warn = origWarn }
  try { await plugin2.stop() } finally { /* */ }
})

// ── F1 RPC 契约（2026-12-29 车道 B）：ensureThreadSession ────────────────────

test('F1: ensureThreadSession RPC——成功 {sessionId}；不可绑定 throw；host 缺失/空键 throw', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', displayName: '对外智能体' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  try {
    // 成功路径：透传宿主（peerName/subject 原样传递），返回 { sessionId }
    plugin.ensureThreadSession = async (tk, opts) => {
      assert.equal(tk, 't-f1')
      assert.equal(opts.peerName, '小北')
      assert.equal(opts.subject, 'F1 契约')
      return 'session-f1abc-def'
    }
    const ok = await svc.ensureThreadSession('t-f1', { peerName: '小北', subject: 'F1 契约' })
    assert.deepEqual(ok, { sessionId: 'session-f1abc-def' })
    // 不可绑定（宿主 null：绑定已删/首建失败/list 失败）→ 可 catch 错误
    plugin.ensureThreadSession = async () => null
    await assert.rejects(() => svc.ensureThreadSession('t-dead', {}), /not bindable/)
    // host 缺失（插件未就绪）→ 可 catch 错误
    const svcNoHost = new A2AContactsService({ inject: () => {} }, cfg, null)
    await assert.rejects(() => svcNoHost.ensureThreadSession('t-x', {}), /host unavailable/)
    // 空键 → 参数错误
    await assert.rejects(() => svc.ensureThreadSession('', {}), /threadKey is required/)
  } finally { await plugin.stop() }
})

// ── F8②（2026-12-29 遍历 finding）：队列 inbound 状态真源化——处理中段带收口判据 ──

test('F8②: queueSnapshot 处理中段——已读未回=处理中一行；已回复=收口移出队列', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', displayName: '对外智能体' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  try {
    const t0 = '2026-12-29T09:00:00.000Z'
    const t1 = '2026-12-29T09:01:00.000Z'
    const t2 = '2026-12-29T09:02:00.000Z'
    mkdirSync(d(join('a2a-data', 'inbox', '.processed')), { recursive: true })
    mkdirSync(d(join('a2a-data', 'sent')), { recursive: true })
    // 已收口线程 t-f8r：对端信(T0) → 本侧回信(T1)——处理中不出现
    writeFileSync(d(join('a2a-data', 'inbox', '.processed', 'p9-e-p1.json')), JSON.stringify({ id: 'e-p1', threadId: 't-f8r', from: '对外智能体-B', fromDeviceId: 'dev-f8bbbbbbbbbbbbbbbb', to: 'A', toDeviceId: DEV_A, subject: '已回任务', body: '正文一', ts: t0 }), 'utf8')
    writeFileSync(d(join('a2a-data', 'sent', 'p9-m-r1.json')), JSON.stringify({ id: 'm-r1', threadId: 't-f8r', from: 'A', fromDeviceId: DEV_A, to: '对外智能体-B', toDeviceId: 'dev-f8bbbbbbbbbbbbbbbb', subject: 'Re: 已回任务', body: '回信正文', ts: t1 }), 'utf8')
    // in-flight 线程 t-f8i：对端信(T2) 已归档、本侧未回——处理中一行
    writeFileSync(d(join('a2a-data', 'inbox', '.processed', 'p9-e-p2.json')), JSON.stringify({ id: 'e-p2', threadId: 't-f8i', from: '对外智能体-B', fromDeviceId: 'dev-f8bbbbbbbbbbbbbbbb', to: 'A', toDeviceId: DEV_A, subject: '未回任务', body: '正文二', ts: t2 }), 'utf8')
    writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads: { 't-f8r': { initiator: 'peer', updatedAt: t1 }, 't-f8i': { initiator: 'peer', updatedAt: t2 } } }), 'utf8')
    const snap = await svc.queueSnapshot()
    const inb = snap.inbound ?? []
    const proc = inb.filter((r) => r.envelopeId === 'e-p1')
    assert.equal(proc.length, 0, '已回复信=收口，行移出队列（不复活为处理中）')
    const inflight = inb.find((r) => r.envelopeId === 'e-p2')
    assert.ok(inflight, '已读未回信=处理中一行')
    assert.equal(inflight.status, '处理中')
    assert.equal(inflight.threadKey, 't-f8i')
    assert.equal(inflight.lastEvent?.code, 'read')
    // 待处理段不受影响：inbox 根部新信=待处理
    mkdirSync(d(join('a2a-data', 'inbox')), { recursive: true })
    writeFileSync(d(join('a2a-data', 'inbox', 'p9-e-p3.json')), JSON.stringify({ id: 'e-p3', threadId: 't-f8n', from: '对外智能体-B', fromDeviceId: 'dev-f8bbbbbbbbbbbbbbbb', to: 'A', toDeviceId: DEV_A, subject: '未读任务', body: '正文三', ts: t2 }), 'utf8')
    const snap2 = await svc.queueSnapshot()
    const pending = (snap2.inbound ?? []).find((r) => r.envelopeId === 'e-p3')
    assert.ok(pending, '未读信=待处理一行')
    assert.equal(pending.status, '待处理')
  } finally { await plugin.stop() }
})

// ── A-2（F15 P0 注册表-账本口径，2026-12-29 遍历）：reconcile 回绑+needsBind ──

test('A-2: threadIndex reconcile——裸注册行按标题尾段严格相等回绑（限本工作区 cwd、排除置顶/已认领）；无绑定行标 needsBind', async () => {
  makeHome()
  const WS = join(process.env.USERPROFILE, 'ws')
  const cfg = { edgeServices: false, selfName: 'A', displayName: '对外智能体', workspaceRoot: WS }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  plugin.edgeSessionId = 'session-x'
  try {
    // 裸注册行（sessionId 缺失，subjectHint 可匹配）+ 已绑定行 + 孤儿账本行 + 短主题裸行
    writeFileSync(d('a2a-threads.json'), JSON.stringify({
      schemaVer: 2,
      threads: {
        't-bare': { initiator: 'peer', subjectHint: 'F15 回绑主题', updatedAt: '2026-12-29T09:00:00.000Z' },
        't-bound': { initiator: 'peer', sessionId: 'session-have', subjectHint: '已绑主题', updatedAt: '2026-12-29T09:00:00.000Z' },
        't-short': { initiator: 'peer', subjectHint: '对外', updatedAt: '2026-12-29T09:00:00.000Z' },
      },
    }), 'utf8')
    mkdirSync(d(join('a2a-data', 'sent')), { recursive: true })
    writeFileSync(d(join('a2a-data', 'sent', 'p9-e-orphan.json')), JSON.stringify({ id: 'e-orphan', threadId: 't-orphan', from: 'A', fromDeviceId: DEV_A, to: '对外智能体-B', toDeviceId: 'dev-f8bbbbbbbbbbbbbbbb', subject: '孤儿线程', body: 'x', ts: '2026-12-29T09:05:00.000Z' }), 'utf8')
    // 活会话：标题尾段严格相等匹配裸行；另有置顶会话、别 cwd、短主题可被包含命中的诱饵
    plugin.sessionController = {
      list: async () => ({ items: [
        { sessionId: 'session-x', title: '对外智能体-B · F15 回绑主题', cwd: WS },
        { sessionId: 'session-orphan-cand', title: '对外智能体-B · F15 回绑主题', cwd: WS },
        { sessionId: 'session-have', title: '对外智能体-B · 已绑主题', cwd: WS },
        { sessionId: 'session-other-ws', title: '对外智能体-B · 对外', cwd: join(process.env.USERPROFILE, 'other-ws') },
        { sessionId: 'session-short-decoy', title: '对外智能体-B · 对外说明', cwd: WS },
      ] }),
    }
    const idx = await svc.threadIndex()
    const led = JSON.parse(readFileSync(d('a2a-threads.json'), 'utf8'))
    assert.equal(led.threads['t-bare']?.sessionId, 'session-orphan-cand', '裸行按标题尾段严格相等回绑（置顶会话不被占用）')
    assert.equal(led.threads['t-bound']?.sessionId, 'session-have', '已绑行不动（认领会话不被抢）')
    assert.equal(led.threads['t-short']?.sessionId, undefined, '短 subjectHint 不做子串匹配（不误绑用户/别 workspace 会话）')
    const bare = idx.items.find((it) => it.threadKey === 't-bare')
    assert.equal(bare?.sessionId, 'session-orphan-cand', '索引行回显绑定')
    assert.equal(bare?.needsBind, undefined, '已绑行不标 needsBind')
    const orphan = idx.items.find((it) => it.threadKey === 't-orphan')
    assert.ok(orphan, '孤儿账本行仍出索引（ledger-only）')
    assert.equal(orphan?.sessionId, null)
    assert.equal(orphan?.needsBind, true, '无绑定行标 needsBind（车道 B 点击走 RPC 补绑）')
    // 每进程一次：二次调用不再重复 reconcile（幂等）
    const idx2 = await svc.threadIndex()
    assert.ok(Array.isArray(idx2.items))
  } finally { await plugin.stop() }
})

// ── P0-1：线程生命周期状态机接入（发信/入站/回执/轮询 + 持久化）──────────────

function lifecycleStub(plugin, created, prompts, renames = []) {
  plugin.edgeSessionId = 'session-PIN'
  plugin.sessionController = {
    list: async () => ({
      items: [
        { sessionId: 'session-PIN', cwd: join(process.env.USERPROFILE, 'ws'), blank: false },
        ...created.map((_, i) => ({ sessionId: 'session-TH-' + (i + 1), cwd: join(process.env.USERPROFILE, 'ws'), blank: false, running: false })),
      ],
    }),
    create: async (req) => { created.push(req); return { sessionId: 'session-TH-' + created.length } },
    rename: async (r) => { renames.push(r); return { title: r.title } },
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); prompts.push(req); return { accepted: true } },
    inspect: async () => ({ events: [] }),
  }
}

test('P0-1: 生命周期串通——发信 arm → 回执清 outstanding+计轮 → 静默收口 done（队列不再永挂 queued）', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  // r34：默认窗 600s（spec 003 §4）；taskTtlMs 抬到 1h 让 quiet_close 先于 TTL 兜底命中
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off', taskTtlMs: 3_600_000 }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const created = []; const prompts = []
  lifecycleStub(plugin, created, prompts)
  try {
    await svc.threadSend(DEV_B, 't-life', '请做任务\n第二行', '对外智能体-B')
    let led = threadsLedger().threads
    assert.equal(led['t-life'].state, 'open', '首记 state=open 落账本')
    assert.ok(led['t-life'].outstanding, '发信后 arm outstanding')
    assert.ok(led['t-life'].outstanding.messageId)
    assert.equal(led['t-life'].outstanding.toDeviceId, DEV_B)
    assert.equal(led['t-life'].peerDeviceId, DEV_B, 'recordThread 传 peer 落账本')
    assert.equal(led['t-life'].peerName, '对外智能体-B')
    assert.equal(led['t-life'].subjectHint, '请做任务', 'subjectHint=首行')
    // 入站回执：clear outstanding + rounds=1
    const inbox = d(join('a2a-data', 'inbox'))
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'b-r1.json'), JSON.stringify({
      id: 'r-life-1', threadId: 't-life', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '结果', body: '做完了', ts: new Date().toISOString(),
    }))
    plugin.seenInbox = new Set()
    await plugin.pollInboxNudge()
    await new Promise((r) => setTimeout(r, 120))
    led = threadsLedger().threads
    assert.equal(led['t-life'].outstanding, null, '回执到达清 outstanding')
    assert.equal(led['t-life'].rounds, 0, 'user-initiated 结果回报不计自动回信轮')
    assert.equal(led['t-life'].state, 'open')
    assert.ok(prompts.some((p) => /【来自 对外智能体-B】/.test(JSON.stringify(p.content))), '协作 nudge 在场（rail 改道后落 rail 会话，按内容判定 §12.7）')
    // 模拟模型回合完成（watchTurnDispatch 清在途登记）——审计 #1 在途期间不得收口
    plugin._inflight.clear()
    // R16：outbox 仍有该线程待发信封时不得静默收口——模拟 P3 数据面送达（peer ack 清 outbox）
    const queuedOut = jsonIn(d(join('a2a-data', 'outbox')))
    assert.equal(Object.keys(queuedOut).length, 1, '送达前 outbox 仍有 t-life 待发信封')
    for (const [name, env] of Object.entries(queuedOut)) plugin.markOutboundDelivered(env, name)
    assert.equal(Object.keys(jsonIn(d(join('a2a-data', 'outbox')))).length, 0, 'ack 后 outbox 清空')
    // 静默收口：spec 003 §4 默认窗 600s（cfg 未配 quietCloseMs；r34 用户裁定自主收尾）
    const res = await plugin.pollThreadLifecycle(Date.now() + 600_001)
    assert.equal(res.closed, 1)
    led = threadsLedger().threads
    assert.equal(led['t-life'].state, 'done', '静默收口 state=done 持久化')
    assert.ok(led['t-life'].closedAt)
    assert.match(String(led['t-life'].closedReason), /回执即收尾/)
    const q = await svc.queueList()
    const qrow = q.items.find((it) => it.threadKey === 't-life')
    assert.equal(qrow?.status, 'done', 'queueList 不再恒 queued')
    assert.equal(qrow?.state, 'done')
    const idx = await svc.threadIndex()
    assert.equal(idx.items.find((it) => it.threadKey === 't-life')?.state, 'done')
  } finally { await plugin.stop() }
})

test('P0-1: TTL 到期 → expired；maxRounds 超限 → expired 跳过 nudge 且终态线程不再 nudge', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off', taskTtlMs: 30_000, maxRounds: 1 }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const created = []; const prompts = []
  lifecycleStub(plugin, created, prompts)
  try {
    // ① TTL：发信 arm → 超 TTL 轮询 → expired
    await svc.threadSend(DEV_B, 't-ttl', '会超时的任务', '对外智能体-B')
    const started = Date.parse(threadsLedger().threads['t-ttl'].taskStartedAt)
    await plugin.pollThreadLifecycle(started + 30_001)
    assert.equal(threadsLedger().threads['t-ttl'].state, 'expired')
    const q = await svc.queueList()
    assert.equal(q.items.find((it) => it.threadKey === 't-ttl')?.status, 'expired', '队列行状态 expired')
    // ② maxRounds（审计 #3：轮次按 nudge 批次计）：第一批 2 封只计 1 轮（cap=1 未超）→ nudge；
    //    第二批再来 1 封计第 2 轮 → 超轮 expired 跳过 nudge 并归档。
    const inbox = d(join('a2a-data', 'inbox'))
    mkdirSync(inbox, { recursive: true })
    const envOf = (id) => ({ id, threadId: 't-cap', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A, subject: '连续来信 ' + id, body: '请处理 ' + id, ts: new Date().toISOString() })
    writeFileSync(join(inbox, 'B-cap1.json'), JSON.stringify(envOf('cap-1')))
    writeFileSync(join(inbox, 'B-cap2.json'), JSON.stringify(envOf('cap-2')))
    plugin.seenInbox = new Set()
    const before = prompts.length
    await plugin.pollInboxNudge()
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(prompts.length, before + 1, '第一批（2 封）按 1 轮计，cap=1 不超 → nudge 1 次')
    assert.equal(threadsLedger().threads['t-cap'].rounds, 1, '一批 N 封只计 1 轮')
    assert.equal(threadsLedger().threads['t-cap'].state, 'open', '未超轮仍 open')
    plugin._inflight.clear()
    writeFileSync(join(inbox, 'B-cap3.json'), JSON.stringify(envOf('cap-3')))
    plugin.seenInbox = new Set(['B-cap1.json', 'B-cap2.json'])
    const before2 = prompts.length
    await plugin.pollInboxNudge()
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(prompts.length, before2, '超轮上限：不得 nudge')
    const ledCap = threadsLedger().threads['t-cap']
    assert.equal(ledCap.state, 'expired', '超轮收口 expired 持久化')
    assert.match(String(ledCap.closedReason), /round cap/)
    assert.equal('B-cap3.json' in jsonIn(inbox), false, '超轮来信离开 inbox 根')
    assert.ok(existsSync(join(inbox, '.processed', 'B-cap3.json')), '超轮来信已归档')
    // ③ 终态线程后续来信：不再自动 nudge，仍归档
    writeFileSync(join(inbox, 'B-cap4.json'), JSON.stringify(envOf('cap-4')))
    plugin.seenInbox = new Set(['B-cap1.json', 'B-cap2.json', 'B-cap3.json'])
    await plugin.pollInboxNudge()
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(prompts.length, before2, '终态线程不再 nudge')
    assert.equal(threadsLedger().threads['t-cap'].state, 'expired', '终态保持（粘性）')
    assert.ok(existsSync(join(inbox, '.processed', 'B-cap4.json')), '终态线程来信归档不滞留')
  } finally { await plugin.stop() }
})

// ── P1-7：threadSend subject / recordThread peer / queueList 回退 / 接收端标题 ──

test('P1-7: threadSend 首行填 subject + peer 落账本；queueList 对端回退账本作者；接收端标题=对端名·主题', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const created = []; const prompts = []; const renames = []
  lifecycleStub(plugin, created, prompts, renames)
  try {
    const r = await svc.threadSend(DEV_B, 't-subj', '首行主题\n正文第二行', '小北')
    assert.equal(r.ok, true)
    const sent = Object.values(jsonIn(d(join('a2a-data', 'sent')))).find((e) => e.threadId === 't-subj')
    assert.equal(sent?.subject, '首行主题', 'threadSend 首封信 subject=正文首行（旧实现恒空）')
    const row = threadsLedger().threads['t-subj']
    assert.equal(row?.peerDeviceId, DEV_B)
    assert.equal(row?.peerName, '小北')
    // queueList：旧线程行无 peer 字段 → 从账本作者/目标回退
    recordThread('t-nopeer', null, 'self', DEV_A, '旧线程无归属')
    mkdirSync(d(join('a2a-data', 'sent')), { recursive: true })
    writeFileSync(d(join('a2a-data', 'sent', 'n-nopeer.json')), JSON.stringify({
      id: 'n1', threadId: 't-nopeer', from: 'A', fromDeviceId: DEV_A, to: '小北', toDeviceId: DEV_B,
      subject: '旧线程无归属', body: 'x', ts: new Date().toISOString(),
    }))
    const q = await svc.queueList()
    const rowQ = q.items.find((it) => it.threadKey === 't-nopeer')
    assert.equal(rowQ?.peerDeviceId, DEV_B, 'queueList peerDeviceId 回退账本目标（旧实现只看台账字段=空）')
    assert.equal(rowQ?.peerName, '小北', 'peerName 回退联系人簿')
    // 接收端会话标题=对端名 · 主题
    const inbox = d(join('a2a-data', 'inbox'))
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'B-rec.json'), JSON.stringify({
      id: 'rec-1', threadId: 't-recv', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '来件主题', body: '请处理', ts: new Date().toISOString(),
    }))
    plugin.seenInbox = new Set()
    await plugin.pollInboxNudge()
    await new Promise((r) => setTimeout(r, 120))
    assert.ok(renames.some((x) => x.title === '小北 · 来件主题'), '接收端物化会话标题=对端名·主题（r35：簿内真名权威，压过对端自称名）')
  } finally { await plugin.stop() }
})

// ── 审计 #5：queueList 与 threadIndex 对端回退口径一致（aggregateLedgerThreads）──

test('审计#5: queueList 与 threadIndex 对端归属同口径——首条已解析作者 + firstSelfTo/firstForeignTo', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', approvalGate: 'off' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  try {
    // 种联系人簿（threadSend 顺手种 DEV_B，供 threadIndex addrKnown 判定）
    await svc.threadSend(DEV_B, 't-seed', '种子消息', '小北')
    // 线程行无 peerDeviceId/peerName（旧数据形态），方向=peer
    recordThread('t-fb', 'session-fb', 'peer', null, '回退一致性主题')
    mkdirSync(d(join('a2a-data', 'inbox', '.processed')), { recursive: true })
    // 最早行：对端作者 DEV_B（to=self）；最新行：本侧回复（to=null）——
    // 仅 firstResolvedFrom 能定位对端（旧 queueList 自建 map 无此字段 → 对端空）
    writeFileSync(d(join('a2a-data', 'inbox', '.processed', 'B-mpeer.json')), JSON.stringify({
      id: 'm-peer', threadId: 't-fb', from: '小北', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '回退一致性主题', body: '对端首信', ts: '2026-01-01T00:00:01.000Z',
    }))
    mkdirSync(d(join('a2a-data', 'sent')), { recursive: true })
    writeFileSync(d(join('a2a-data', 'sent', 'n-self.json')), JSON.stringify({
      id: 'm-self', threadId: 't-fb', from: 'A', fromDeviceId: DEV_A, to: '小北',
      subject: '回退一致性主题', body: '本侧回复', ts: '2026-01-01T00:00:02.000Z',
    }))
    const q = await svc.queueList()
    const idx = await svc.threadIndex()
    const qRow = q.items.find((it) => it.threadKey === 't-fb')
    const iRow = idx.items.find((it) => it.threadKey === 't-fb')
    assert.ok(qRow && iRow, '两侧均返回该线程')
    assert.equal(qRow.peerDeviceId, DEV_B, 'queueList 经 firstResolvedFrom 回退到对端 DEV_B')
    assert.equal(iRow.peerDeviceId, DEV_B, 'threadIndex 同口径 DEV_B')
    assert.equal(qRow.peerName, iRow.peerName, 'peerName 口径一致')
    assert.equal(qRow.peerName, '小北', 'peerName 联系人簿回退')
    assert.equal(qRow.source, 'peer', '来源=首条已解析作者为对端')
  } finally { await plugin.stop() }
})

// ── P1-8：ensureThreadSession 按 path 键控选工作区 row ──────────────────────

test('P1-8: ensureThreadSession 按 path 键控选对外工作区 row（同 title 多 row 不串根）', async () => {
  makeHome()
  const rootB = join(process.env.USERPROFILE, 'edge-root-B')
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: rootB.replace(/\\/g, '/') }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const createdWith = []
  plugin.workspaceRegistry = {
    list: () => [
      { id: 'ws-A', title: '对外工作区', path: join(process.env.USERPROFILE, 'edge-root-A') },
      { id: 'ws-B', title: '对外工作区', path: rootB.replace(/\//g, '\\') }, // 反斜杠也要归一化命中
    ],
    archivedSessionIds: [],
  }
  plugin.sessionController = {
    list: async () => ({ items: [] }),
    create: async (req) => { createdWith.push(req); return { sessionId: 'session-B1' } },
    rename: async (r) => ({ title: r.title }),
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); return { accepted: true } },
  }
  try {
    const sid = await plugin.ensureThreadSession('t-ws', { peerName: 'B', subject: '主题' })
    assert.equal(sid, 'session-B1')
    assert.deepEqual(createdWith[0], { workspaceId: 'ws-B', agentPreset: EDGE_PRESET_ID }, '选 path 匹配的 ws-B，不取同 title 首行 ws-A')
  } finally { await plugin.stop() }
})

// ── P2-12：user-initiated 线程结果回报不再自动回执 + nudge 禁提问 ───────────

test('P2-12: user-initiated 结果回报 → force-None 抑制自动回执；nudge 提示词禁提问/要求 a2a_target=null', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const created = []; const prompts = []
  lifecycleStub(plugin, created, prompts)
  try {
    recordThread('t-ui', null, 'self', DEV_A, '用户任务', { peerDeviceId: DEV_B })
    const inbox = d(join('a2a-data', 'inbox'))
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'B-res.json'), JSON.stringify({
      id: 'res-1', threadId: 't-ui', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '用户任务', body: '任务结果：完成', ts: new Date().toISOString(),
    }))
    plugin.seenInbox = new Set()
    await plugin.pollInboxNudge()
    await new Promise((r) => setTimeout(r, 120))
    assert.ok(plugin._forceNone.get('t-ui') > Date.now(), 'user-initiated 结果回报置 force-None')
    const collabPrompt = prompts.find((p) => /【来自 /.test(String(p.content?.[0]?.text ?? '')))
    assert.ok(collabPrompt, '协作 nudge 仍注入（r35 直航线程家会话）')
    const txt = String(collabPrompt.content?.[0]?.text ?? '')
    assert.ok(!/无需向对端回信|请逐条如实处理/.test(txt), '§12.13：窗内消息体零协议指令（回信指引移运行时上下文）')
    assert.doesNotMatch(txt, /a2a_target/, '零协议教写（裸 JSON 上屏根因已拔）')
    assert.ok(!/禁止调用提问/.test(txt), '窗内消息体零无人值守指令（运行时上下文承载）')
    // r35 回报落任务的家：家=线程行 sessionId（物化后的绑定会话）
    const homeSidP212 = threadsLedger().threads['t-ui']?.sessionId
    assert.ok(homeSidP212 && prompts.some((p) => p.sessionId === homeSidP212 && /^【来自 .+/m.test(String(p.content?.[0]?.text ?? '')) && String(p.content?.[0]?.text ?? '').includes('任务结果：完成')), '结果回报落线程家会话（合并为单条 followup）')
    // 模型尝试再回执 → force-None 抑制，不落任何出站信封
    const sid = threadsLedger().threads['t-ui']?.sessionId
    assert.ok(sid, '线程会话已绑定')
    await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"收到结果"}\n```', sid)
    assert.equal(Object.keys(jsonIn(d(join('a2a-data', 'outbox')))).length, 0, '结果回报后不产生自动回执信封')
    assert.equal(Object.keys(jsonIn(d(join('a2a-data', 'sent')))).length, 0)
  } finally { await plugin.stop() }
})

// ── 静态审查修复回归（#1/#2/#3/#5/#14/#15/#16/#17/#18）─────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('#1/#3: 本侧回合在途/线程会话 running 时不得静默收口；收口发终态标注恰好一次', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off', quietCloseMs: 90_000 }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const created = []; const prompts = []
  lifecycleStub(plugin, created, prompts)
  try {
    const oldIso = new Date(Date.now() - 100_000).toISOString()
    writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads: {
      't-run': { sessionId: 'session-TH-1', state: 'open', initiator: 'self', peerDeviceId: DEV_B, peerName: 'B', taskStartedAt: oldIso, lastActivityAt: oldIso, outstanding: null, rounds: 0, updatedAt: oldIso },
    } }, null, 2))
    // ① 线程绑定会话 running → 跳过静默收口
    plugin.sessionController.list = async () => ({ items: [{ sessionId: 'session-TH-1', running: true, cwd: join(process.env.USERPROFILE, 'ws') }] })
    let res = await plugin.pollThreadLifecycle(Date.now())
    assert.equal(res.closed, 0)
    assert.equal(threadsLedger().threads['t-run'].state, 'open', 'running 会话不得静默收口')
    // ② idle 但本侧回合在途登记（nudge admit→dispatch 间）→ 仍不收口
    plugin.sessionController.list = async () => ({ items: [{ sessionId: 'session-TH-1', running: false, cwd: join(process.env.USERPROFILE, 'ws') }] })
    plugin._inflight.set('t-run', { sessionId: 'session-TH-1', at: Date.now(), deadline: Date.now() + 600_000 })
    res = await plugin.pollThreadLifecycle(Date.now())
    assert.equal(res.closed, 0)
    assert.equal(threadsLedger().threads['t-run'].state, 'open', '在途登记期间不得静默收口')
    // ③ 清在途 → done + 终态标注恰好一封
    plugin._inflight.clear()
    res = await plugin.pollThreadLifecycle(Date.now())
    assert.equal(res.closed, 1)
    assert.equal(threadsLedger().threads['t-run'].state, 'done')
    const terms = () => Object.values(jsonIn(d(join('a2a-data', 'sent')))).filter((e) => String(e.id).startsWith('term-'))
    assert.equal(terms().length, 1, '终态标注信封恰好一封')
    assert.match(String(terms()[0].body), /^\[a2a-terminal\] state=done/)
    assert.equal(terms()[0].noReply, true)
    assert.equal(terms()[0].threadId, 't-run')
    assert.equal(terms()[0].toDeviceId, DEV_B)
    await plugin.pollThreadLifecycle(Date.now() + 10_000)
    assert.equal(terms().length, 1, '终态粘性：不重复发标注')
  } finally { await plugin.stop() }
})

test('#2: nudge prompt 失败重试不重复计轮（仅 ack 成功持久化，不误触 maxRounds 过期）', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off', maxRounds: 2 }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const created = []; const prompts = []
  lifecycleStub(plugin, created, prompts)
  try {
    let attempts = 0
    plugin.sessionController.prompt = async (req) => { attempts += 1; prompts.push(req); return attempts <= 2 ? { accepted: false } : { accepted: true } }
    const inbox = d(join('a2a-data', 'inbox'))
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'B-fail.json'), JSON.stringify({
      id: 'f-1', threadId: 't-retry', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '重试主题', body: '请处理', ts: new Date().toISOString(),
    }))
    plugin.seenInbox = new Set()
    await plugin.pollInboxNudge(); await sleep(80)
    let row = threadsLedger().threads['t-retry']
    assert.ok(row, '线程注册行存在')
    assert.ok(row?.state === undefined || row?.state === 'open')
    assert.equal(row?.rounds ?? 0, 0, '失败拍未持久化轮次')
    await plugin.pollInboxNudge(); await sleep(80)
    row = threadsLedger().threads['t-retry']
    assert.ok(row?.state === undefined || row?.state === 'open')
    assert.equal(row?.rounds ?? 0, 0, '第二次失败仍不重复计轮')
    await plugin.pollInboxNudge(); await sleep(120)
    row = threadsLedger().threads['t-retry']
    assert.equal(row?.state, 'open', '3 次尝试 maxRounds=2 不得误过期')
    assert.equal(row?.rounds, 1, '仅 ack 成功持久化 1 轮')
    assert.equal(attempts, 3)
    assert.equal('B-fail.json' in jsonIn(inbox), false, 'ack 后归档')
  } finally { await plugin.stop() }
})

test('#3: TTL 从最近活跃刷新；终态发信显式拒绝（threadSend 抛错 / dispatch 抑制并记日志）', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off', taskTtlMs: 30_000 }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const created = []; const prompts = []
  lifecycleStub(plugin, created, prompts)
  try {
    await svc.threadSend(DEV_B, 't-ttl2', '任务首行', 'B')
    const st0 = Date.parse(threadsLedger().threads['t-ttl2'].taskStartedAt)
    await sleep(30)
    const inbox = d(join('a2a-data', 'inbox'))
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'B-r-ttl.json'), JSON.stringify({
      id: 'ttl-r1', threadId: 't-ttl2', from: 'B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '结果', body: '任务结果：完成', ts: new Date().toISOString(),
    }))
    plugin.seenInbox = new Set()
    await plugin.pollInboxNudge(); await sleep(120)
    plugin._inflight.clear()
    const st1 = Date.parse(threadsLedger().threads['t-ttl2'].taskStartedAt)
    assert.ok(st1 > st0, '入站活跃刷新 taskStartedAt（旧实现首次 open 后永不刷新）')
    // 旧起算点已超 TTL：新口径按最近活跃起算 → 不收口
    let res = await plugin.pollThreadLifecycle(st0 + 30_001)
    assert.equal(res.closed, 0, 'TTL 从最近活跃起算，不从首次 open')
    assert.equal(threadsLedger().threads['t-ttl2'].state, 'open')
    res = await plugin.pollThreadLifecycle(st1 + 30_001)
    assert.equal(res.closed, 1)
    assert.equal(threadsLedger().threads['t-ttl2'].state, 'expired')
    const term = Object.values(jsonIn(d(join('a2a-data', 'sent')))).find((e) => String(e.id).startsWith('term-'))
    assert.ok(term)
    assert.match(String(term.body), /state=expired/)
    // 终态发信显式拒绝（不静默发信后回信被归档）
    await assert.rejects(() => svc.threadSend(DEV_B, 't-ttl2', '继续发', 'B'), /terminal/)
    const sid = threadsLedger().threads['t-ttl2'].sessionId
    assert.ok(sid, '线程已绑定协作会话')
    plugin._forceNone.delete('t-ttl2')
    const beforeSent = Object.keys(jsonIn(d(join('a2a-data', 'sent')))).length
    await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"B","a2a_body":"终态回信应被拒"}\n```', sid)
    const afterSent = Object.values(jsonIn(d(join('a2a-data', 'sent'))))
    assert.equal(afterSent.filter((e) => e.body === '终态回信应被拒').length, 0, '终态线程 dispatch 不得发信')
    assert.equal(afterSent.length, beforeSent, 'no-send：SENT 不增')
    const logFile = d(join('a2a-logs', 'a2a.log'))
    assert.match(readFileSync(logFile, 'utf8'), /terminal_send_rejected/, '终态拒绝有显式日志（不静默）')
  } finally { await plugin.stop() }
})

test('#3: 收到终态标注 → 本侧线程按标注收口、归档且不再 nudge', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const created = []; const prompts = []
  lifecycleStub(plugin, created, prompts)
  try {
    recordThread('t-ann', null, 'self', DEV_A, '终态线程', { peerDeviceId: DEV_B, peerName: 'B' })
    const inbox = d(join('a2a-data', 'inbox'))
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'B-ann.json'), JSON.stringify({
      id: 'ann-1', threadId: 't-ann', from: 'B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '[a2a-terminal] 线程终态标注（expired）', body: '[a2a-terminal] state=expired\n主题：终态线程',
      noReply: true, ts: new Date().toISOString(),
    }))
    plugin.seenInbox = new Set()
    await plugin.pollInboxNudge(); await sleep(80)
    assert.equal(threadsLedger().threads['t-ann'].state, 'expired', '收到标注即收口本侧线程')
    assert.equal(prompts.length, 0, '终态标注不触发模型 nudge')
    assert.equal('B-ann.json' in jsonIn(inbox), false, '标注信离开 inbox')
    assert.ok(existsSync(d(join('a2a-data', 'inbox', '.processed', 'B-ann.json'))), '标注信归档进 .processed')
  } finally { await plugin.stop() }
})

test('#5: queueSnapshot 聚合接线程终态——expired/aborted 终态行移出队列；threadIndex/queueList 历史口径一致（R6#3）', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', displayName: '对外智能体' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  try {
    const now = new Date().toISOString()
    mkdirSync(d(join('a2a-data', 'sent')), { recursive: true })
    mkdirSync(d(join('a2a-data', 'inbox')), { recursive: true })
    writeFileSync(d(join('a2a-data', 'sent', 's-exp.json')), JSON.stringify({
      id: 's-exp', threadId: 't-exp', fromDeviceId: DEV_A, toDeviceId: DEV_B, subject: '过期任务', body: '正文', ts: now,
    }), 'utf8')
    writeFileSync(d(join('a2a-data', 'inbox', 'b-exp.json')), JSON.stringify({
      id: 'i-exp', threadId: 't-exp', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A, subject: '过期线程来信', body: '正文', ts: now,
    }), 'utf8')
    writeFileSync(d(join('a2a-data', 'sent', 's-abt.json')), JSON.stringify({
      id: 's-abt', threadId: 't-abt', fromDeviceId: DEV_A, toDeviceId: DEV_B, subject: '中止任务', body: '正文', ts: now,
    }), 'utf8')
    writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads: {
      't-exp': { state: 'expired', initiator: 'self', peerDeviceId: DEV_B, taskStartedAt: now, lastActivityAt: now, closedAt: now, closedReason: 'task TTL exceeded' },
      't-abt': { state: 'aborted', initiator: 'self', peerDeviceId: DEV_B, taskStartedAt: now, lastActivityAt: now, closedAt: now, closedReason: 'peer terminal annotation', closedReasonCode: 'terminal_annotation' },
    } }), 'utf8')
    // R6#3：队列视图只显示活跃/待处理；终态行（expired/aborted）三源状态派生一致，
    // 但 queueSnapshot 过滤出列（历史保留在 queueList/threadIndex/账本）。
    const snap = await svc.queueSnapshot()
    assert.equal(snap.outbound.find((r) => r.threadKey === 't-exp'), undefined, 'expired outbound 行不进队列')
    assert.equal(snap.inbound.find((r) => r.threadKey === 't-exp'), undefined, 'expired inbound 行不进队列')
    assert.equal(snap.outbound.find((r) => r.threadKey === 't-abt'), undefined, 'aborted outbound 行不进队列（不再残留「已中止」行）')
    const ql = await svc.queueList()
    assert.equal(ql.items.find((it) => it.threadKey === 't-exp')?.status, 'expired', 'queueList 保留历史终态状态')
    assert.equal(ql.items.find((it) => it.threadKey === 't-abt')?.status, 'aborted')
    const idx = await svc.threadIndex()
    assert.equal(idx.items.find((it) => it.threadKey === 't-exp')?.status, 'expired', 'threadIndex 保留历史终态状态')
    assert.equal(idx.items.find((it) => it.threadKey === 't-abt')?.state, 'aborted')
  } finally { await plugin.stop() }
})

test('#14: user-initiated 线程显式 noReply:false → 提示词允许回信且不置 force-None', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const created = []; const prompts = []
  lifecycleStub(plugin, created, prompts)
  try {
    writeFileSync(d('a2a-contacts.json'), JSON.stringify({ schemaVer: 1, contacts: {
      [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    } }), 'utf8')
    recordThread('t-m3', null, 'self', DEV_A, '用户任务', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
    const inbox = d(join('a2a-data', 'inbox'))
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'B-m3.json'), JSON.stringify({
      id: 'm3-1', threadId: 't-m3', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '结果确认', body: '请确认结果', noReply: false, ts: new Date().toISOString(),
    }))
    plugin.seenInbox = new Set()
    await plugin.pollInboxNudge(); await sleep(120)
    const collabPrompt = prompts.find((p) => /【来自 /.test(String(p.content?.[0]?.text ?? '')))
    assert.ok(collabPrompt, '协作 nudge 在场（rail 改道后按内容判定 §12.7）')
    const txt = String(collabPrompt.content?.[0]?.text ?? '')
    assert.ok(txt.includes('【来自 对外智能体-B】') || txt.includes('【来自 '), '来信原文条目在场（窗内可见=信体逐字）')
    assert.ok(!/如需回信，调用 a2a_send 工具/.test(txt), '§12.13：工具回信指引不进窗内消息体（运行时上下文承载）')
    assert.doesNotMatch(txt, /a2a_target/, '零协议教写')
    assert.equal(plugin._forceNone.get('t-m3'), undefined, '显式 noReply:false 不置 force-None')
    const sid = threadsLedger().threads['t-m3'].sessionId
    await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"对端要回执的确认"}\n```', sid)
    assert.ok(Object.values(jsonIn(d(join('a2a-data', 'sent')))).some((e) => e.body === '对端要回执的确认'), '回执实际可发出')
  } finally { await plugin.stop() }
})

test('#15: pollThreadLifecycle 跨 await 不覆盖并发账本写入（先收集信号再同步 re-read→write）', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  try {
    const now = new Date().toISOString()
    writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads: {
      't-wait': { state: 'open', initiator: 'self', peerDeviceId: DEV_B, taskStartedAt: now, lastActivityAt: now,
        outstanding: { messageId: 'm-w', at: now, toDeviceId: DEV_B, toName: 'B' }, maxRounds: 3, ttlMs: 600_000 },
    } }), 'utf8')
    let wrote = false
    setP3SignalProvider(() => ({
      peerSignalOf: () => {
        if (!wrote) { wrote = true; recordThread('t-par', null, 'self', DEV_A, '并发写入', { peerDeviceId: DEV_B }) }
        return { busy: false, unknown: true, online: false }
      },
    }))
    await plugin.pollThreadLifecycle(Date.now())
    const led = threadsLedger().threads
    assert.ok(led['t-par'], 'await 期间并发写入不被 pollThreadLifecycle 陈旧快照覆盖')
    assert.ok(led['t-wait'], '待轮询线程保留')
  } finally {
    setP3SignalProvider(null)
    await plugin.stop()
  }
})

test('#16: 已知离线联系人走 unknown 5min 宽限（不按 idle 约 60s 误判 expired）', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  try {
    const base = Date.now()
    const iso = new Date(base).toISOString()
    writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads: {
      't-grace': { state: 'open', initiator: 'self', peerDeviceId: DEV_B, taskStartedAt: iso, lastActivityAt: iso,
        outstanding: { messageId: 'm-g', at: iso, toDeviceId: DEV_B, toName: 'B' }, maxRounds: 3, ttlMs: 600_000 },
    } }), 'utf8')
    setP3SignalProvider(() => ({ peerSignalOf: () => ({ busy: false, unknown: true, online: false }) }))
    for (let i = 1; i <= 3; i++) {
      const r = await plugin.pollThreadLifecycle(base + i * 20_000)
      assert.equal(r.closed, 0, `第 ${i} 拍（${i * 20}s）未知宽限内不得 expired`)
      assert.equal(threadsLedger().threads['t-grace'].state, 'open')
    }
    // 5min 宽限过后（仍在 10min TTL 内）→ expired
    const r2 = await plugin.pollThreadLifecycle(base + 330_000)
    assert.equal(r2.closed, 1)
    assert.equal(threadsLedger().threads['t-grace'].state, 'expired')
    assert.match(String(threadsLedger().threads['t-grace'].closedReason), /peer unreachable/)
  } finally {
    setP3SignalProvider(null)
    await plugin.stop()
  }
})

test('#17: queueList/threadIndex 状态派生一致 + 无账本行按 initiator 判 source + peerName 回退联系人簿', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  try {
    const now = new Date().toISOString()
    writeFileSync(d('a2a-contacts.json'), JSON.stringify({ schemaVer: 1, contacts: {
      [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: now, updatedAt: now },
    } }), 'utf8')
    writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads: {
      't-nledger': { state: 'open', initiator: 'self', peerDeviceId: DEV_B, peerName: null, taskStartedAt: now, lastActivityAt: now,
        outstanding: { messageId: 'm-nl', at: now, toDeviceId: DEV_B, toName: null }, maxRounds: 3, ttlMs: 600_000 },
    } }), 'utf8')
    setP3SignalProvider(() => ({ peerSignalOf: () => ({ busy: true, unknown: false, online: true }) }))
    let ql = await svc.queueList()
    let idx = await svc.threadIndex()
    let qrow = ql.items.find((it) => it.threadKey === 't-nledger')
    let irow = idx.items.find((it) => it.threadKey === 't-nledger')
    assert.equal(qrow?.status, 'running')
    assert.equal(irow?.status, 'running', 'busy 分支两处一致（旧 threadIndex 缺 busy）')
    assert.equal(qrow?.source, 'self', '无 ledger 行时按 entry.initiator=self，不误标 peer')
    assert.equal(qrow?.peerName, '对外智能体-B', 'peerName 回退联系人簿')
    assert.equal(irow?.peerName, '对外智能体-B', 'threadIndex peerName 同回退')
    setP3SignalProvider(() => ({ peerSignalOf: () => ({ busy: false, unknown: true, online: false }) }))
    ql = await svc.queueList()
    idx = await svc.threadIndex()
    assert.equal(ql.items.find((it) => it.threadKey === 't-nledger')?.status, 'receipt', 'unknown → receipt')
    assert.equal(idx.items.find((it) => it.threadKey === 't-nledger')?.status, 'receipt', 'unknown 分支两处一致')
    setP3SignalProvider(() => ({ peerSignalOf: () => ({ busy: false, unknown: false, online: false }) }))
    ql = await svc.queueList()
    idx = await svc.threadIndex()
    assert.equal(ql.items.find((it) => it.threadKey === 't-nledger')?.status, 'queued')
    assert.equal(idx.items.find((it) => it.threadKey === 't-nledger')?.status, 'queued', 'idle 分支两处一致')
  } finally {
    setP3SignalProvider(null)
    await plugin.stop()
  }
})

test('#18: 工作区 row 改名后仍按 path 命中（guard/ensureThreadSession 不回落失配）', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'edge-root-R') }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const createdWith = []
  const attached = []
  const ws = {
    id: 'ws-renamed', title: '用户改名后的工作区', path: join(process.env.USERPROFILE, 'edge-root-R'), sessionIds: [],
    attachSession: async (sid) => { attached.push(sid); ws.sessionIds.push(sid) },
  }
  plugin.workspaceRegistry = { list: () => [ws], archivedSessionIds: [] }
  plugin.sessionController = {
    list: async () => ({ items: [] }),
    create: async (req) => { createdWith.push(req); return { sessionId: 'session-R1' } },
    rename: async (r) => ({ title: r.title }),
    prompt: async (req, signal) => { if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal.throwIfAborted is not a function'); return { accepted: true } },
  }
  try {
    const sid = await plugin.ensureThreadSession('t-ren', { peerName: 'B', subject: '改名主题' })
    assert.equal(sid, 'session-R1')
    assert.deepEqual(createdWith[0], { workspaceId: 'ws-renamed', agentPreset: EDGE_PRESET_ID }, '改名后仍按 path 选中 row（不回落 cwd）')
    // guardRowMembership 也按 path 命中并 attach
    plugin.edgeSessionId = 'session-PIN'
    plugin.sessionController.list = async () => ({ items: [{ sessionId: 'session-PIN', cwd: join(process.env.USERPROFILE, 'edge-root-R') }, { sessionId: 'session-R1', cwd: join(process.env.USERPROFILE, 'edge-root-R') }] })
    await plugin.guardRowMembership()
    assert.ok(attached.includes('session-PIN'), 'guardRowMembership 改名后仍 attach 置顶会话')
  } finally { await plugin.stop() }
})

// ── D2/P2-12：peer-initiated 线程回信不挂 outstanding（静默收口 done 而非 expired）──

test('D2/P2-12: peer-initiated 线程回信不挂 outstanding → 静默收口 done；self-initiated 仍 arm', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off', quietCloseMs: 90_000 }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const created = []; const prompts = []
  lifecycleStub(plugin, created, prompts)
  try {
    writeFileSync(d('a2a-contacts.json'), JSON.stringify({ schemaVer: 1, contacts: {
      [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    } }), 'utf8')
    const oldIso = new Date(Date.now() - 140_000).toISOString()
    writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads: {
      't-respond': { sessionId: 'session-TH-1', state: 'open', initiator: 'peer', origin: 'peer-initiated', peerDeviceId: DEV_B, peerName: '对外智能体-B', taskStartedAt: oldIso, lastActivityAt: oldIso, outstanding: null, rounds: 1, updatedAt: oldIso },
    } }, null, 2))
    plugin._inflight.clear()
    await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"应答方回信：结果在此"}\n```', 'session-TH-1')
    let row = threadsLedger().threads['t-respond']
    assert.equal(row.outstanding, null, 'peer-initiated 回信不挂 outstanding（应答方不等待回执）')
    assert.ok(Date.parse(row.lastActivityAt) > Date.now() - 5_000, '回信刷新 lastActivityAt')
    assert.ok(Date.parse(row.taskStartedAt) > Date.now() - 5_000, 'TTL 从回信起算')
    // R16：outbox 未决期间不得静默收口；模拟数据面送达（peer ack 清 outbox）后再收口
    const outRes = await plugin.pollThreadLifecycle(Date.now() + 90_001)
    assert.equal(outRes.closed, 0, 'outbox 待发信封挡住静默收口')
    assert.equal(threadsLedger().threads['t-respond'].state, 'open')
    for (const [name, env] of Object.entries(jsonIn(d(join('a2a-data', 'outbox'))))) plugin.markOutboundDelivered(env, name)
    const res = await plugin.pollThreadLifecycle(Date.now() + 90_001)
    assert.equal(res.closed, 1)
    row = threadsLedger().threads['t-respond']
    assert.equal(row.state, 'done', '静默窗口后收口 done（旧实现 outstanding 常驻 → 10min expired）')
    assert.match(String(row.closedReason), /回执即收尾/)
    // 对照：self-initiated 线程回信仍 arm outstanding（我方期待对方回复）
    recordThread('t-self', 'session-SELF', 'self', DEV_A, '我方任务', { peerDeviceId: DEV_B, peerName: '对外智能体-B' })
    await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"自发起线程回信"}\n```', 'session-SELF')
    const selfRow = threadsLedger().threads['t-self']
    assert.ok(selfRow.outstanding, 'self-initiated 线程回信挂 outstanding')
    assert.equal(selfRow.outstanding.toDeviceId, DEV_B)
    // threadSend 对 peer-initiated 线程同样不挂 outstanding
    recordThread('t-peer-send', 'session-PEER-SEND', 'peer', DEV_B, '对端来访')
    await svc.threadSend(DEV_B, 't-peer-send', '用户回复对端来访', '对外智能体-B')
    const sendRow = threadsLedger().threads['t-peer-send']
    assert.equal(sendRow.initiator, 'peer')
    assert.equal(sendRow.outstanding, null, 'threadSend 对 peer-initiated 线程不挂 outstanding')
  } finally { await plugin.stop() }
})

// ── D3：guardRowMembership row 丢失自愈（按 path 重建 + attach，幂等）──────────

test('D3: guardRowMembership row 被删后按 path 重建并 attach 本实例会话（幂等）', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'edge-selfheal') }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const rows = []
  const createdWith = []
  const attached = []
  const newRow = (id) => {
    const row = {
      id, title: '对外工作区', path: join(process.env.USERPROFILE, 'edge-selfheal'), sessionIds: [],
      attachSession: async (sid) => {
        attached.push([id, sid])
        if (!row.sessionIds.includes(sid)) row.sessionIds.push(sid)
      },
    }
    return row
  }
  const initial = newRow('ws-old')
  rows.push(initial)
  const reg = {
    list: () => rows.slice(),
    resolveByPath: async (p) => rows.find((r) => String(r.path).replace(/[\\/]+$/, '').toLowerCase() === String(p).replace(/[\\/]+$/, '').toLowerCase()) ?? null,
    create: async (path, title) => { createdWith.push([path, title]); const r = newRow('ws-rebuilt'); rows.push(r); return r },
    archivedSessionIds: [],
  }
  plugin.workspaceRegistry = reg
  plugin.edgeSessionId = 'session-PIN'
  recordThread('t-h', 'session-TH', 'peer', DEV_B, '主题')
  plugin.sessionController = {
    list: async () => ({ items: [
      { sessionId: 'session-PIN', cwd: join(process.env.USERPROFILE, 'edge-selfheal') },
      { sessionId: 'session-TH', cwd: join(process.env.USERPROFILE, 'edge-selfheal') },
      { sessionId: 'session-dead', cwd: join(process.env.USERPROFILE, 'edge-selfheal') },
    ] }),
  }
  try {
    // 对照：row 在场 → attach 活会话，不 create
    await plugin.guardRowMembership()
    assert.equal(createdWith.length, 0, 'row 在场不重建')
    assert.deepEqual(initial.sessionIds, ['session-PIN', 'session-TH'], 'guard attach 置顶+线程会话（死会话不 attach）')
    // 模拟跨实例陈旧写删除 row
    rows.length = 0
    attached.length = 0
    await plugin.guardRowMembership()
    assert.deepEqual(createdWith, [[join(process.env.USERPROFILE, 'edge-selfheal'), '对外工作区']], 'row 缺失 → 按 workspaceRoot 重建一次')
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0].sessionIds, ['session-PIN', 'session-TH'], '重建 row 后 attach 置顶+线程会话')
    assert.ok(attached.some(([, sid]) => sid === 'session-PIN'), '置顶会话已挂回 row')
    assert.ok(attached.some(([, sid]) => sid === 'session-TH'), '线程会话已挂回 row')
    assert.ok(!attached.some(([, sid]) => sid === 'session-dead'), '死会话不 attach')
    // 幂等：下一拍 row 已存在 → 不再 create
    await plugin.guardRowMembership()
    assert.equal(createdWith.length, 1, '幂等：不重复建同 path row')
    assert.equal(rows.length, 1)
  } finally { await plugin.stop() }
})

// ── D3/R3：guard 文件级 row 丢失自愈（内存 row 在场，持久化文件被跨实例写删）───

test('D3/R3: guard 检测持久化 workspace.json 缺失但绝不整文件回写（有界退避告警 + cwd 过滤）', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const WS = join(process.env.USERPROFILE, 'edge-selfheal-file')
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: WS }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const storagesDir = join(process.env.USERPROFILE, '.dsh', 'storages')
  const wsFile = join(storagesDir, 'workspace.json')
  mkdirSync(storagesDir, { recursive: true })
  const createdIso = new Date().toISOString()
  const otherRow = { path: join(process.env.USERPROFILE, 'other-ws'), title: '别家', sessionIds: ['session-other'], createdAt: createdIso, updatedAt: createdIso }
  const writeDisk = (rows) => writeFileSync(wsFile, JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: Object.keys(rows), archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: rows },
  }, null, 2), 'utf8')
  const setTitleCalls = []
  const attached = []
  const row = {
    id: 'ws-self', title: '对外工作区', path: WS, sessionIds: ['session-PIN', 'session-TH'],
    attachSession: async (sid) => { attached.push(sid); if (!row.sessionIds.includes(sid)) row.sessionIds.push(sid) },
    setTitle: async (t) => {
      setTitleCalls.push([t, [...row.sessionIds]])
      row.title = t
      writeDisk({ 'ws-self': { path: row.path, title: row.title, sessionIds: [...row.sessionIds], createdAt: createdIso, updatedAt: new Date().toISOString() }, 'ws-other': otherRow })
    },
  }
  const selfDiskRow = (sessionIds) => ({ path: row.path, title: row.title, sessionIds, createdAt: createdIso, updatedAt: createdIso })
  const rows = [row]
  const reg = {
    list: () => rows.slice(),
    resolveByPath: async (p) => rows.find((r) => String(r.path).replace(/[\\/]+$/, '').toLowerCase() === String(p).replace(/[\\/]+$/, '').toLowerCase()) ?? null,
    create: async () => { throw new Error('row 仍在内存：不应 create') },
    archivedSessionIds: [],
  }
  plugin.workspaceRegistry = reg
  plugin.edgeSessionId = 'session-PIN'
  recordThread('t-hf', 'session-TH', 'peer', DEV_B, '主题')
  plugin.sessionController = {
    list: async () => ({ items: [
      { sessionId: 'session-PIN', cwd: WS },
      { sessionId: 'session-TH', cwd: WS },
      { sessionId: 'session-OTHER-WS', cwd: join(process.env.USERPROFILE, 'other-ws') },
    ] }),
  }
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => { warns.push(args.join(' ')); }
  try {
    // ① 文件完整 → 不写盘，照常 attach；别 workspace 会话不被强 attach
    writeDisk({ 'ws-self': selfDiskRow(['session-PIN', 'session-TH']), 'ws-other': otherRow })
    await plugin.guardRowMembership()
    assert.equal(setTitleCalls.length, 0, '不触发任何整文件回写')
    assert.deepEqual(attached, ['session-PIN', 'session-TH'], '只 attach cwd==workspaceRoot 的活会话（别 workspace 会话被过滤）')
    // ② 模拟跨实例陈旧写：文件里本实例 row 整行被删 → 不 setTitle 互删，只告警一次
    writeDisk({ 'ws-other': otherRow })
    attached.length = 0
    await plugin.guardRowMembership()
    assert.equal(setTitleCalls.length, 0, '绝不用 setTitle 强制整文件回写（防双实例互删）')
    const disk = JSON.parse(readFileSync(wsFile, 'utf8'))
    assert.deepEqual(Object.keys(disk.tables.workspaces), ['ws-other'], '磁盘文件未被危险覆盖')
    assert.ok(warns.some((w) => w.includes('row guard') && w.includes('NOT force-overwriting')), '诚实记录宿主限制告警')
    assert.ok(!warns.some((w) => w.includes('self-heal') && w.includes('forced=')), '无强制回写日志')
    // ③ 退避：下一拍不重复刷告警（指数退避窗内）
    const countBefore = warns.filter((w) => w.includes('row guard')).length
    await plugin.guardRowMembership()
    assert.equal(warns.filter((w) => w.includes('row guard')).length, countBefore, '退避窗内不重复告警')
    // ④ row 在但 session 登记缺失 → 同样只告警不回写
    writeDisk({ 'ws-self': selfDiskRow(['session-PIN']), 'ws-other': otherRow })
    plugin._rowGuardBackoff = null
    await plugin.guardRowMembership()
    assert.equal(setTitleCalls.length, 0)
    assert.ok(warns.some((w) => w.includes('session-missing')), '持久化 session 缺登记告警')
  } finally { console.warn = origWarn; await plugin.stop() }
})

// ── R3：pending 审批卡未决时不得静默收口 done ─────────────────────────────────

test('R3: pending 审批卡阻塞 quiet-close；卡决/过期后按规则收口', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off', quietCloseMs: 90_000 }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  try {
    const oldIso = new Date(Date.now() - 140_000).toISOString()
    writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads: {
      't-pend': { state: 'open', initiator: 'self', peerDeviceId: DEV_B, peerName: 'B', taskStartedAt: oldIso, lastActivityAt: oldIso, outstanding: null, rounds: 0, updatedAt: oldIso },
    } }, null, 2))
    const ev = plugin.approvals.evaluateInboundEnvelope({
      id: 'env-pend-1', threadId: 't-pend', from: 'B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '高风险请求', body: '请执行', high_risk_op: true, ts: new Date().toISOString(),
    }, { threadInitiator: 'self' })
    assert.equal(ev.action, 'hold')
    assert.ok(ev.approvalId?.startsWith('apr-'))
    let res = await plugin.pollThreadLifecycle(Date.now())
    assert.equal(res.closed, 0, 'pending 卡未决 → 本拍不收口')
    assert.equal(threadsLedger().threads['t-pend'].state, 'open', '线程保持 open（延迟批准仍可处理）')
    // 延迟批准 → 卡 closed → 下一拍静默窗口已过 → 按规则收口 done
    const dec = plugin.approvals.decide(ev.approvalId, 'approved', { via: 'test' })
    assert.equal(dec.ok, true)
    res = await plugin.pollThreadLifecycle(Date.now())
    assert.equal(res.closed, 1)
    assert.equal(threadsLedger().threads['t-pend'].state, 'done')

    // 审批 TTL 过期同样解除阻塞（listApprovals 内 sweepExpired）
    const oldIso2 = new Date(Date.now() - 140_000).toISOString()
    writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads: {
      't-pend-ttl': { state: 'open', initiator: 'self', peerDeviceId: DEV_B, peerName: 'B', taskStartedAt: oldIso2, lastActivityAt: oldIso2, outstanding: null, rounds: 0, updatedAt: oldIso2 },
    } }, null, 2))
    const ev2 = plugin.approvals.evaluateInboundEnvelope({
      id: 'env-pend-2', threadId: 't-pend-ttl', from: 'B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '高风险请求2', body: '请执行2', high_risk_op: true, ts: new Date().toISOString(),
    }, { threadInitiator: 'self', ttlMs: 1 })
    assert.equal(ev2.action, 'hold')
    await sleep(10)
    res = await plugin.pollThreadLifecycle(Date.now())
    assert.equal(res.closed, 1, '审批 TTL 过期后不再阻塞收口')
    assert.equal(threadsLedger().threads['t-pend-ttl'].state, 'done')

    // 单测：quietCloseCheck 直接判据
    const base = Date.now()
    const e = { state: 'open', lastActivityAt: new Date(base - 999_999).toISOString(), outstanding: null }
    assert.equal(quietCloseCheck(e, base, { pendingApproval: true }).close, false, 'pendingApproval=true 即使静默超时也不收口')
    assert.equal(quietCloseCheck(e, base, { pendingApproval: false }).close, true, '无 pending 卡照常收口')
  } finally { await plugin.stop() }
})

// ── 审计 P1：pending 卡挡 TTL 过期；批准后等信封消费再收口（不吞批准信）────────

test('审计#1: pending 审批卡不挡 TTL 过期；批准后 inbox 未消费信挡住收口；消费后正常 done', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'on', taskTtlMs: 60_000, quietCloseMs: 1_000 }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const created = []; const prompts = []
  lifecycleStub(plugin, created, prompts)
  try {
    const oldIso = new Date(Date.now() - 60_000).toISOString()
    writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads: {
      't-ttl-card': { state: 'open', initiator: 'self', peerDeviceId: DEV_B, peerName: 'B', taskStartedAt: oldIso, lastActivityAt: oldIso, outstanding: null, rounds: 0, updatedAt: oldIso },
    } }, null, 2))
    const env = {
      id: 'env-ttl-card', threadId: 't-ttl-card', from: 'B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '超 TTL 审批', body: '请执行高风险动作', high_risk_op: true, ts: new Date().toISOString(),
    }
    const ev = plugin.approvals.evaluateInboundEnvelope(env, { threadInitiator: 'self' })
    assert.equal(ev.action, 'hold')
    // ① 卡 pending + TTL 已超：不得 expired
    let res = await plugin.pollThreadLifecycle(Date.now())
    assert.equal(res.closed, 0, 'pending 审批卡挡住 TTL expired 收口')
    assert.equal(threadsLedger().threads['t-ttl-card'].state, 'open')
    // ② 批准（信封仍在 inbox 未消费）：TTL/静默窗仍不得收口
    const inbox = d(join('a2a-data', 'inbox'))
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'B-ttlcard.json'), JSON.stringify(env))
    assert.equal(plugin.approvals.decide(ev.approvalId, 'approved', { via: 'test' }).ok, true)
    res = await plugin.pollThreadLifecycle(Date.now())
    assert.equal(res.closed, 0, '批准后 inbox 待消费批准信挡住收口（防批准结果被吞）')
    assert.equal(threadsLedger().threads['t-ttl-card'].state, 'open')
    // ③ poller 消费（nudge admit）→ 更新活跃并归档 → 之后才静默收口 done
    plugin.seenInbox = new Set()
    const before = prompts.length
    await plugin.pollInboxNudge()
    await sleep(120)
    assert.ok(prompts.length > before, '批准后 poller 正常 nudge（结果未被吞）')
    assert.equal(Object.keys(jsonIn(inbox)).includes('B-ttlcard.json'), false, '批准信已归档')
    plugin._inflight.clear()
    res = await plugin.pollThreadLifecycle(Date.now() + 2_000)
    assert.equal(res.closed, 1, '信封消费后按规则收口')
    assert.equal(threadsLedger().threads['t-ttl-card'].state, 'done')
  } finally { await plugin.stop() }
})

// ── 审计 #3：_forceNone 随新「要回执」来信 / threadSend / 新出站清除 ──────────

test('审计#3: 显式 noReply:false 来信 / threadSend / 新出站清除旧 _forceNone 抑制', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const created = []; const prompts = []
  lifecycleStub(plugin, created, prompts)
  try {
    writeFileSync(d('a2a-contacts.json'), JSON.stringify({ schemaVer: 1, contacts: {
      [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    } }), 'utf8')
    recordThread('t-fn', null, 'self', DEV_A, '结果任务', { peerDeviceId: DEV_B })
    // 旧 force-None（例如 10min 内先收了结果回报）
    plugin._forceNone.set('t-fn', Date.now() + 10 * 60_000)
    const inbox = d(join('a2a-data', 'inbox'))
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'B-fn.json'), JSON.stringify({
      id: 'fn-1', threadId: 't-fn', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '需回执的追问', body: '请确认结果', noReply: false, ts: new Date().toISOString(),
    }))
    plugin.seenInbox = new Set()
    await plugin.pollInboxNudge(); await sleep(120)
    assert.equal(plugin._forceNone.get('t-fn'), undefined, '显式 noReply:false 来信清除旧 force-None')
    const sid = threadsLedger().threads['t-fn'].sessionId
    assert.ok(sid)
    await plugin.dispatchFromBlock('```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"确认完成"}\n```', sid)
    assert.ok(Object.values(jsonIn(d(join('a2a-data', 'sent')))).some((e) => e.body === '确认完成'), '清除后回执可发出')
    // threadSend 也清除
    plugin._forceNone.set('t-fn-send', Date.now() + 600_000)
    await svc.threadSend(DEV_B, 't-fn-send', '人工追问', '对外智能体-B')
    assert.equal(plugin._forceNone.get('t-fn-send'), undefined, 'threadSend 清除旧 force-None')
  } finally { await plugin.stop() }
})

// ── 审计 #12：旧线程行缺 origin → 读侧派生，结果回报 force-None 不失效 ─────────

test('审计#12: 旧线程行 initiator=self 无 origin → 派生 user-initiated，force-None 与置顶回报生效', async () => {
  makeHome()
  const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: join(process.env.USERPROFILE, 'ws'), approvalGate: 'off' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: join(process.env.USERPROFILE, 'ws') }], archivedSessionIds: [] }
  const created = []; const prompts = []
  lifecycleStub(plugin, created, prompts)
  try {
    writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads: {
      't-old-origin': { state: 'open', initiator: 'self', peerDeviceId: DEV_B, peerName: 'B', taskStartedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(), outstanding: null, rounds: 0 },
    } }, null, 2))
    const inbox = d(join('a2a-data', 'inbox'))
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'B-old.json'), JSON.stringify({
      id: 'old-res-1', threadId: 't-old-origin', from: '对外智能体-B', fromDeviceId: DEV_B, to: 'A', toDeviceId: DEV_A,
      subject: '旧任务结果', body: '任务结果：完成', ts: new Date().toISOString(),
    }))
    plugin.seenInbox = new Set()
    await plugin.pollInboxNudge(); await sleep(120)
    assert.ok(plugin._forceNone.get('t-old-origin') > Date.now(), '旧行派生 user-initiated → 结果回报置 force-None')
    const homeSidA12 = threadsLedger().threads['t-old-origin']?.sessionId
    assert.ok(homeSidA12 && prompts.some((p) => p.sessionId === homeSidA12 && /^【来自 .+/m.test(String(p.content?.[0]?.text ?? '')) && String(p.content?.[0]?.text ?? '').includes('任务结果：完成')), '结果回报落线程家会话（旧行无标记按家路由，合并单条 followup）')
    assert.equal(threadsLedger().threads['t-old-origin'].origin, 'user-initiated', '账本 origin 补写')
  } finally { await plugin.stop() }
})

// ── D7：quietCloseMs 可配（cfg 覆盖 + 下限 1000ms + 默认 90s）──────────────────

test('D7: quietCloseMs 可配——cfg 覆盖生效、下限 1000ms 防误配、默认 90s 不变', async () => {
  const base = Date.parse('2026-12-29T00:00:00.000Z')
  const e = { state: 'open', lastActivityAt: new Date(base).toISOString(), taskStartedAt: new Date(base).toISOString(), outstanding: null }
  assert.equal(quietCloseCheck(e, base + QUIET_CLOSE_MS - 1).close, false, '默认 90s 内不收口')
  assert.equal(quietCloseCheck(e, base + QUIET_CLOSE_MS + 1).close, true, '默认 90s 后收口')
  assert.equal(quietCloseCheck(e, base + 1_001, { quietCloseMs: 1_000 }).close, true, 'cfg 覆盖 1000ms 生效')
  assert.equal(quietCloseCheck(e, base + 999, { quietCloseMs: 1_000 }).close, false, '覆盖窗口内不收口')
  assert.equal(quietCloseCheck(e, base + 2_000, { quietCloseMs: 500 }).close, false, '低于下限 1000ms → 回落默认 90s')
  assert.equal(quietCloseCheck(e, base + 2_000, { quietCloseMs: -1 }).close, false, '非法负值 → 回落默认 90s')

  // 集成：index 装配 lifecycle 时透传 cfg.quietCloseMs
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', quietCloseMs: 1_000 }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const oldIso = new Date(Date.now() - 2_000).toISOString()
  writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads: {
    't-q': { state: 'open', initiator: 'self', peerDeviceId: 'dev-bbbbbbbbbbbbbbbbbbbbbbbb', taskStartedAt: oldIso, lastActivityAt: oldIso, outstanding: null, rounds: 0, updatedAt: oldIso },
  } }, null, 2))
  try {
    const res = await plugin.pollThreadLifecycle(Date.now())
    assert.equal(res.closed, 1, 'cfg.quietCloseMs=1000 时 2s 静默即收口')
    assert.equal(threadsLedger().threads['t-q'].state, 'done')
  } finally { await plugin.stop() }
})

