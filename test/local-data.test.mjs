// 本地数据层 + Atlas 专属会话回归（Rev.2.5l / Rev.2.5n / R20261228-1）：
//   L1  threadSend → 本地落库（SENT 履历 + outbox 待转发）+ 联系人簿自动种条目
//       + 线程行（initiator='self'，first writer pins）；thread() 读回 = SENT
//       气泡（时间线上屏）；重载（新 service 实例）持久；
//   L2  threadIndex：树数据源 = 台账 ∪ 本地账本行，联系人树可见（E2E 前置）；
//   L3  身份字段全链 = 设备身份（fromDeviceId/selfDeviceId），a2a-state.json
//       schemaVer + selfDeviceId 跨实例稳定；
//   L4  线程账本 schemaVer:2：legacy flat map 首读备份 + 空账本重落地；
//   L5  markThreadRead 本地归档（inbox → .processed，两级线程语义）；
//   A1  Atlas 专属会话（Rev.2.5n）：首 ensure=create+钉存+标题 rename；
//       复用不再 create；跨重启（新实例）复用账本 pin，不重复创建；displayName
//       改名联动重钉标题；list 失败绝不 create（A5①）。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, A2AContactsService } = await import('../lib/index.js')

const DEV_A = 'dev-aaaaaaaaaaaaaaaaaaaaaaaa'

let ORIG_USERPROFILE = null
let HOMES = []

beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})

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
  const cfg = { edgeServices: false, selfName: 'A', displayName: 'Atlas' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  plugin.atlasSessionId = 'session-x'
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
    // 线程行：first writer pins direction=self
    const led = threadsLedger()
    assert.equal(led?.schemaVer, 2, '线程账本 schemaVer:2')
    assert.equal(led.threads['t-e2e']?.initiator, 'self')
    assert.equal(led.threads['t-e2e']?.initiatorDeviceId, DEV_A)
    assert.equal(led.threads['t-e2e']?.sessionId, 'session-x')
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
  plugin.atlasSessionId = 'session-x'
  try {
    const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'
    await svc.threadSend(DEV_B, 't-idx', '把结果回传。', '小北')
    const idx = await svc.threadIndex()
    assert.equal(idx.selfDeviceId, DEV_A)
    const row = idx.items.find((it) => it.threadKey === 't-idx')
    assert.ok(row, 'threadIndex 含 threadSend 线程（树可见）')
    assert.equal(row.initiator, 'self')
    assert.equal(row.peerDeviceId, DEV_B, '对端归属=联系人设备身份')
    assert.equal(idx.agentSessionIds.length, 1, 'agentSessionIds=Atlas 专属会话钉存')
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

// ── A1 Atlas 专属会话（Rev.2.5n）────────────────────────────────────────────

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
      return { sessionId: 'session-atlas-' + calls.create }
    },
    rename: async (r) => {
      calls.renames.push(r)
      return { title: r.title }
    },
    prompt: async () => ({ accepted: true }),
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
    const sid1 = await plugin.ensureAtlasSession()
    assert.equal(calls.create, 1, '首 ensure=create 一次')
    assert.equal(calls.renames.length, 1, '标题 rename 一次')
    assert.equal(calls.renames[0].title, '北岸工作站', '标题=displayName（R10）')
    assert.equal(sid1, 'session-atlas-1')
    const st = JSON.parse(readFileSync(d('a2a-state.json'), 'utf8'))
    assert.equal(st.atlasSessionId, 'session-atlas-1', 'sessionId 钉存账本')
    assert.equal(st.displayName, '北岸工作站')
    // 复用：不再 create，不再 rename
    const sid2 = await plugin.ensureAtlasSession()
    assert.equal(sid2, sid1)
    assert.equal(calls.create, 1, '存活复用不重复创建')
    assert.equal(calls.renames.length, 1, '标题未变不再重钉')
    // 跨重启：新实例（内存 pin 空）从账本 pin 复活，不 create
    const plugin2 = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
    const calls2 = { list: 0, create: 0, renames: [] }
    plugin2.sessionController = sessionsStub(calls2, { items: [{ sessionId: 'session-atlas-1' }] })
    try {
      const sid3 = await plugin2.ensureAtlasSession()
      assert.equal(sid3, 'session-atlas-1', '跨重启复用账本 pin（同一 sessionId）')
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
    await plugin.ensureAtlasSession()
    const sid = JSON.parse(readFileSync(d('a2a-state.json'), 'utf8')).atlasSessionId
    // R10 改名联动：displayName 变化 → 重钉标题
    plugin.cfg.displayName = '新名'
    // stub 的 list 让 pin 会话存活（reuse 分支）
    stub.state.items = [{ sessionId: sid }]
    await plugin.ensureAtlasSession()
    assert.equal(calls.create, 1, '改名校验不新建会话')
    assert.ok(calls.renames.some((r) => r.title === '新名'), '新 displayName 重钉标题')
    // A5①：list 失败 → 复用 pin，绝不 create
    stub.state.failList = true
    const sidFallback = await plugin.ensureAtlasSession()
    assert.equal(sidFallback, sid, 'list 失败复用钉存会话')
    assert.equal(calls.create, 1, 'list 失败不触发 create')
  } finally { await plugin.stop() }
})

test('A1: 会话工作区锚——create 沿最近活跃会话 cwd（UI 同组，openSession 可达）；账本钉存跨重启', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const calls = { list: 0, create: 0, renames: [], createdWith: [] }
  const stub = {
    state: { items: [
      { sessionId: 'session-u1', blank: false, cwd: 'D:/workbench/DSH', updatedAt: 1700000000000 },
      { sessionId: 'session-u2', blank: true, cwd: 'D:/elsewhere', updatedAt: 1700000009000 },
    ], failList: false },
    list: async () => { calls.list += 1; return { items: stub.state.items } },
    create: async (req) => { calls.create += 1; calls.createdWith.push(req); return { sessionId: 'session-atlas-' + calls.create } },
    rename: async (r) => { calls.renames.push(r); return { title: r.title } },
    prompt: async () => ({ accepted: true }),
  }
  plugin.sessionController = stub
  try {
    const sid = await plugin.ensureAtlasSession()
    assert.equal(sid, 'session-atlas-1')
    assert.deepEqual(calls.createdWith[0], { cwd: 'D:/workbench/DSH' }, 'create 带最近活跃非空白会话的 cwd（blank 草稿不参与锚定）')
    const st = JSON.parse(readFileSync(d('a2a-state.json'), 'utf8'))
    assert.equal(st.atlasSessionCwd, 'D:/workbench/DSH', '工作区锚钉存账本')
    // 跨重启：钉存会话死亡（list 不再含它）→ 重建时账本锚优先（list 里换成
    // 别的 cwd 也沿用旧锚——会话归属稳定）
    const plugin2 = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
    const calls2 = { list: 0, create: 0, renames: [], createdWith: [] }
    const stub2 = {
      state: { items: [{ sessionId: 'session-x2', blank: false, cwd: 'D:/other', updatedAt: 1700000000000 }], failList: false },
      list: async () => { calls2.list += 1; return { items: stub2.state.items } },
      create: async (req) => { calls2.create += 1; calls2.createdWith.push(req); return { sessionId: 'session-atlas-' + calls2.create } },
      rename: async (r) => { calls2.renames.push(r); return { title: r.title } },
      prompt: async () => ({ accepted: true }),
    }
    plugin2.sessionController = stub2
    try {
      const sid2 = await plugin2.ensureAtlasSession()
      assert.equal(sid2, 'session-atlas-1', '钉存会话不在了 → 重建（幂等 ensure）')
      assert.equal(calls2.create, 1)
      assert.deepEqual(calls2.createdWith[0], { cwd: 'D:/workbench/DSH' }, '重建沿用账本锚 cwd（不随 list 漂移）')
    } finally { await plugin2.stop() }
  } finally { await plugin.stop() }
})

test('A1: atlasSession RPC——sessionId/displayName/workspace（Q5 已结案：默认 <dataDir>/a2a-workspace，P3 bootstrap）', async () => {
  const home = makeHome()
  const cfg = { edgeServices: false, selfName: 'A', displayName: '北岸工作站' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const calls = { list: 0, create: 0, renames: [] }
  plugin.sessionController = sessionsStub(calls, { items: [] })
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  try {
    const s = await svc.atlasSession()
    assert.equal(s.sessionId, 'session-atlas-1')
    assert.equal(s.displayName, '北岸工作站')
    // Q5 结案（2026-12-28 协调者自决，用户授权全权执行期间）：默认
    // <dataDir>/a2a-workspace，config workspaceRoot 可覆盖；幂等 ensure。
    assert.equal(s.workspace, join(home, '.dsh', 'a2a-workspace'))
    assert.ok(existsSync(join(home, '.dsh', 'a2a-workspace')), 'workspace directory ensured on startup')
  } finally { await plugin.stop() }
})
