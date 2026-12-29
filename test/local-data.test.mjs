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

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, A2AContactsService, EDGE_PRESET_ID, recordThread } = await import('../lib/index.js')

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
    const sid1 = await plugin.ensureEdgeSession()
    assert.equal(calls.create, 1, '首 ensure=create 一次')
    assert.equal(calls.renames.length, 1, '标题 rename 一次')
    assert.equal(calls.renames[0].title, '北岸工作站', '标题=displayName（R10）')
    assert.equal(sid1, 'session-atlas-1')
    const st = JSON.parse(readFileSync(d('a2a-state.json'), 'utf8'))
    assert.equal(st.edgeSessionId, 'session-atlas-1', 'sessionId 钉存账本')
    assert.equal(st.displayName, '北岸工作站')
    // 复用：不再 create，不再 rename
    const sid2 = await plugin.ensureEdgeSession()
    assert.equal(sid2, sid1)
    assert.equal(calls.create, 1, '存活复用不重复创建')
    assert.equal(calls.renames.length, 1, '标题未变不再重钉')
    // 跨重启：新实例（内存 pin 空）从账本 pin 复活，不 create；行带 cwd=
    // 对外工作区根（隔离守卫 2026-12-29：pin 复用必须 cwd 落点验证）
    const plugin2 = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
    const calls2 = { list: 0, create: 0, renames: [] }
    plugin2.sessionController = sessionsStub(calls2, { items: [{ sessionId: 'session-atlas-1', cwd: plugin2.workspaceRoot }] })
    try {
      const sid3 = await plugin2.ensureEdgeSession()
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
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: 'D:/edge-ws' }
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
    const sid = await plugin.ensureEdgeSession()
    assert.equal(sid, 'session-atlas-1')
    assert.deepEqual(calls.createdWith[0], { cwd: plugin.workspaceRoot, agentPreset: EDGE_PRESET_ID }, 'create cwd=对外工作区根（隔离：绝不落用户工作区）+ 会话级 preset 覆盖')
    const st = JSON.parse(readFileSync(d('a2a-state.json'), 'utf8'))
    assert.equal(st.edgeSessionCwd, undefined, '收敛单：工作区归属唯一真源=registry row，账本不再持 cwd 锚副本')
    // 跨重启：钉存会话死亡（list 不再含它）→ 重建仍落对外工作区根（归属稳定，
    // 不随 list 里出现的其他会话 cwd 漂移）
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
      const sid2 = await plugin2.ensureEdgeSession()
      assert.equal(sid2, 'session-atlas-1', '钉存会话不在了 → 重建（幂等 ensure）')
      assert.equal(calls2.create, 1)
      assert.deepEqual(calls2.createdWith[0], { cwd: plugin2.workspaceRoot, agentPreset: EDGE_PRESET_ID }, '重建落对外工作区根 + preset 覆盖（不随 list 漂移）')
    } finally { await plugin2.stop() }
  } finally { await plugin.stop() }
})

test('A1: 隔离守卫——陈旧 pin（cwd ≠ 对外工作区）弃钉重建并清理账本锚', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: 'D:/edge-ws' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const calls = { list: 0, create: 0, renames: [], createdWith: [] }
  // 前架构期遗产：pin 的会话活在用户工作区（cwd=D:/workbench/DSH）
  const staleRow = { sessionId: 'session-atlas-1', blank: false, cwd: 'D:/workbench/DSH', updatedAt: 1700000000000 }
  const stub = {
    state: { items: [staleRow], failList: false },
    list: async () => { calls.list += 1; return { items: stub.state.items } },
    create: async (req) => { calls.create += 1; calls.createdWith.push(req); return { sessionId: 'session-atlas-' + calls.create } },
    rename: async (r) => { calls.renames.push(r); return { title: r.title } },
    prompt: async () => ({ accepted: true }),
  }
  plugin.sessionController = stub
  plugin.edgeSessionId = 'session-atlas-1' // 模拟内存 pin（另一路径：账本 pin 同理）
  try {
    const sid = await plugin.ensureEdgeSession()
    assert.equal(sid, 'session-atlas-1', '陈旧 pin 弃钉 → create #1 新建（隔离守卫生效；stub 以 create 序号命名）')
    assert.equal(calls.create, 1, '守卫触发重建')
    assert.deepEqual(calls.createdWith[0], { cwd: plugin.workspaceRoot, agentPreset: EDGE_PRESET_ID }, '重建落对外工作区根')
    const st = JSON.parse(readFileSync(d('a2a-state.json'), 'utf8'))
    assert.equal(st.edgeSessionId, 'session-atlas-1', '账本重钉新会话')
    assert.equal(st.edgeWorkspaceId, undefined, '陈旧 edgeWorkspaceId 一并清理')
    assert.equal(st.edgeSessionCwd, undefined, '收敛单：edgeSessionCwd 不再写入（弃钉清理保留）')
  } finally { await plugin.stop() }
})

test('A1: 隔离守卫（归档死态）——pin 在对外工作区但落 registry 归档集 → 弃钉重建', async () => {
  // 机制（dsh-workspace/lib/index.js:506 archivedSessionIds getter + 宿主
  // archived-session-gate）：归档的对外会话 nudge 必死，且客户端 restoreSelection
  // 复活它会踩 released 循环把 composer 锁死在假空态——cwd 正确也必须弃钉。
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: 'D:/edge-ws' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const calls = { list: 0, create: 0, renames: [], createdWith: [] }
  const stub = {
    state: { items: [{ sessionId: 'session-atlas-1', blank: false, cwd: 'D:/edge-ws', updatedAt: 1700000000000 }], failList: false },
    list: async () => { calls.list += 1; return { items: stub.state.items } },
    create: async (req) => { calls.create += 1; calls.createdWith.push(req); return { sessionId: 'session-atlas-' + calls.create } },
    rename: async (r) => { calls.renames.push(r); return { title: r.title } },
    prompt: async () => ({ accepted: true }),
  }
  plugin.sessionController = stub
  plugin.workspaceRegistry = { archivedSessionIds: ['session-atlas-1'] } // registry 注入面；无 resolveByPath → 走 cwd 回退
  plugin.edgeSessionId = 'session-atlas-1'
  try {
    const sid = await plugin.ensureEdgeSession()
    assert.equal(sid, 'session-atlas-1', '归档死态 pin 弃钉 → create #1 重建（cwd 相同也拦）')
    assert.equal(calls.create, 1, '归档 pin 触发重建')
    assert.deepEqual(calls.createdWith[0], { cwd: plugin.workspaceRoot, agentPreset: EDGE_PRESET_ID }, '重建落对外工作区根')
    // 对照格：归档集不含 pin → 正常复用不重建
    plugin2_check: {
      const calls2 = { list: 0, create: 0, renames: [] }
      const stub2 = {
        state: { items: [{ sessionId: 'session-atlas-1', blank: false, cwd: 'D:/edge-ws', updatedAt: 1700000000000 }], failList: false },
        list: async () => { calls2.list += 1; return { items: stub2.state.items } },
        create: async () => { calls2.create += 1; return { sessionId: 'session-should-not-create' } },
        rename: async (r) => { calls2.renames.push(r); return { title: r.title } },
        prompt: async () => ({ accepted: true }),
      }
      const plugin2 = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
      plugin2.workspaceRegistry = { archivedSessionIds: [] }
      plugin2.sessionController = stub2
      try {
        const sid2 = await plugin2.ensureEdgeSession()
        assert.equal(sid2, 'session-atlas-1', '未归档 pin 正常复用')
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
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: 'D:/edge-ws' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: 'D:/edge-ws' }], archivedSessionIds: [] }
  const calls = { create: 0, createdWith: [], renames: [] }
  const stub = {
    state: { items: [], failList: false },
    list: async () => { return { items: stub.state.items } },
    create: async (req) => { calls.create += 1; calls.createdWith.push(req); return { sessionId: 'session-TH-' + calls.create } },
    rename: async (r) => { calls.renames.push(r); return { title: r.title } },
    prompt: async () => ({ accepted: true }),
  }
  plugin.sessionController = stub
  try {
    const s1 = await plugin.ensureThreadSession('t-x', { peerName: '对外智能体-B', subject: 'R1 主题' })
    assert.equal(s1, 'session-TH-1', '首建：物化线程会话')
    assert.deepEqual(calls.createdWith[0], { workspaceId: 'ws-1', agentPreset: EDGE_PRESET_ID }, '落对外工作区 registry 行 + edge preset')
    assert.equal(calls.renames[0]?.title, '对外智能体-B · R1 主题', '标题=「<对端名> · <主题>」')
    stub.state.items = [{ sessionId: 'session-TH-1', blank: false, cwd: 'D:/edge-ws' }] // 物化后存活（复用格前置）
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
    stub.state.items = [{ sessionId: 'session-TH-2', blank: false, cwd: 'D:/edge-ws' }] // TH-1 死了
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
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: 'D:/edge-ws', approvalGate: 'off' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: 'D:/edge-ws' }], archivedSessionIds: [] }
  const envOf = (id, tid, subject) => ({ id, threadId: tid, from: '对外智能体-B', fromDeviceId: 'dev-peer-99999999', to: 'A', toDeviceId: DEV_A, subject, body: subject + ' 正文', ts: new Date().toISOString() })
  writeFileSync(join(inbox, 'B-r1.json'), JSON.stringify(envOf('e-r1', 't-th-1', 'R1 主题')))
  writeFileSync(join(inbox, 'B-r2.json'), JSON.stringify(envOf('e-r2', 't-th-2', 'R2 主题')))
  // 联系人在簿（Rev.2.9 通讯簿元数据白名单在场的前提）
  writeFileSync(d('a2a-contacts.json'), JSON.stringify({ contacts: { 'dev-peer-99999999': { deviceId: 'dev-peer-99999999', displayName: '对外智能体-B', updatedAt: '2026-12-29T05:00:00.000Z' } } }), 'utf8')
  const prompts = []
  const created = []
  plugin.edgeSessionId = 'session-PIN'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-PIN', cwd: 'D:/edge-ws', blank: false }] }),
    create: async (req) => { created.push(req); return { sessionId: 'session-TH-' + created.length } },
    rename: async () => ({ title: 'x' }),
    prompt: async (req) => { prompts.push(req); return { accepted: true } },
    inspect: async () => ({ events: [] }),
  }
  try {
    await plugin.pollInboxNudge()
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(prompts.length, 2, '两线程各一拍注入')
    const sids = prompts.map((p) => p.sessionId)
    assert.ok(!sids.includes('session-PIN'), '置顶会话零协作流量')
    assert.notEqual(sids[0], sids[1], '两线程各落各自会话')
    assert.match(prompts[0].content[0].text, /R1 主题/, '线程上下文随注入')
    assert.match(prompts[1].content[0].text, /R2 主题/, '线程上下文随注入')
    // Rev.2.9 会话上下文隔离：线程 X 的注入不得含线程 Y 的消息正文/主题
    // （通讯簿元数据白名单=联系人摘要行，允许在场）
    assert.ok(!prompts[0].content[0].text.includes('R2 主题'), '线程 1 注入不含线程 2 主题')
    assert.ok(!prompts[1].content[0].text.includes('R1 主题'), '线程 2 注入不含线程 1 主题')
    assert.ok(!prompts[0].content[0].text.includes('R2 主题 正文'), '线程 1 注入不含线程 2 正文')
    assert.ok(!prompts[1].content[0].text.includes('R1 主题 正文'), '线程 2 注入不含线程 1 正文')
    assert.match(prompts[0].content[0].text, /联系人簿/, '通讯簿元数据白名单在场（允许）')
    const led = JSON.parse(readFileSync(d('a2a-threads.json'), 'utf8'))
    assert.equal(led.threads['t-th-1']?.sessionId, sids[0], '线程→会话绑定持久（t-th-1）')
    assert.equal(led.threads['t-th-2']?.sessionId, sids[1], '线程→会话绑定持久（t-th-2）')
    assert.deepEqual(created[0], { workspaceId: 'ws-1', agentPreset: EDGE_PRESET_ID }, '物化走对外工作区+edge preset')
  } finally { await plugin.stop() }
})

test('联系人感知——nudge 上下文注入联系人摘要；零联系人注入如实一行（只读，无写簿工具）', async () => {
  makeHome()
  const inbox = d(join('a2a-data', 'inbox'))
  mkdirSync(inbox, { recursive: true })
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: 'D:/edge-ws', approvalGate: 'off' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  plugin.workspaceRegistry = { list: () => [{ id: 'ws-1', title: '对外工作区', path: 'D:/edge-ws' }], archivedSessionIds: [] }
  const envOf = (id, tid, subject) => ({ id, threadId: tid, from: '对外智能体-B', fromDeviceId: 'dev-peer-99999999', to: 'A', toDeviceId: DEV_A, subject, body: subject + ' 正文', ts: new Date().toISOString() })
  writeFileSync(join(inbox, 'B-c1.json'), JSON.stringify(envOf('e-c1', 't-c1', '联系人感知')))
  const prompts = []
  plugin.edgeSessionId = 'session-PIN'
  plugin.sessionController = {
    list: async () => ({ items: [{ sessionId: 'session-PIN', cwd: 'D:/edge-ws', blank: false }] }),
    create: async () => ({ sessionId: 'session-TH-' + (prompts.length + 1) }),
    rename: async () => ({ title: 'x' }),
    prompt: async (req) => { prompts.push(req); return { accepted: true } },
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
    assert.match(text, /联系人簿（1 个已配对联系人/, '摘要注入')
    assert.match(text, /对外智能体-B（设备尾号 999999，已配对信任，最近协作 2026-12-29）/, '名称+尾号+信任+最近协作')
    // 零联系人：如实一行（新线程 id：上一段的 t-c1 已绑定死态会话，Rev.2.8③
    // 会走清映射路径不注入——换新线程直测零联系人分支）
    writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads: {} }), 'utf8')
    // F8① 归档闭环（2026-12-29）：nudge admit 后 poller 立即归档——不再手工
    // rename，直接断言信封已进 .processed（处理→归档闭环）
    assert.ok(existsSync(join(inbox, '.processed', 'B-c1.json')), 'F8①：已处理信封 poller 即归档（无需外部清理）')
    mkdirSync(join(inbox, '.processed'), { recursive: true })
    writeFileSync(join(inbox, 'B-c2.json'), JSON.stringify(envOf('e-c2', 't-c2', '联系人感知二')), 'utf8')
    const prompts2 = []
    const plugin2 = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
    plugin2.workspaceRegistry = plugin.workspaceRegistry
    plugin2.edgeSessionId = 'session-PIN'
    plugin2.sessionController = {
      list: async () => ({ items: [{ sessionId: 'session-PIN', cwd: 'D:/edge-ws', blank: false }] }),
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
      assert.match(String(prompts2[0].content?.[0]?.text ?? ''), /当前无已配对联系人/, '零联系人如实声明')
    } finally { await plugin2.stop() }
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
    assert.equal(s.sessionId, 'session-atlas-1')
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
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: 'D:/edge-ws' }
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
  const cfg = { edgeServices: false, selfName: 'A', peer: { name: 'B' }, workspaceRoot: 'D:/edge-ws' }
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
  const cfg = { edgeServices: false, selfName: 'A', workspaceRoot: 'D:/edge-ws', logLevel: 'debug' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  try {
    plugin.log.event('debug', 'gate_decision', { envelopeId: 'm-x', threadId: 't-x', note: 'action=nudge direct' })
    plugin.log.event('info', 'queued_local', { envelopeId: 'm-x', threadId: 't-x', peer: 'dev-b', note: 'via=test' })
    plugin.log.event('warn', 'fence_denied', { note: 'test warn' })
    const logFile = d(join('a2a-logs', 'a2a.log'))
    assert.ok(existsSync(logFile), '日志文件落 <dataDir>/a2a-logs/a2a.log')
    const lines = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const codes = lines.map((l) => l.code)
    assert.deepEqual(codes, ['boot', 'gate_decision', 'queued_local', 'fence_denied'], 'debug 级全量落文件（含 boot）')
    for (const l of lines) {
      assert.ok(l.ts, '每行带时间戳')
      assert.ok(l.level, '每行带级别')
    }
    const gate = lines.find((l) => l.code === 'gate_decision')
    assert.equal(gate.envelopeId, 'm-x', '生命周期行带 envelopeId')
    assert.equal(gate.threadId, 't-x', '生命周期行带 threadId')
  } finally { await plugin.stop() }

  // info 级：debug 事件整体缺席（不含噪音）——独立新 HOME（文件按数据根隔离）
  makeHome()
  const cfg2 = { edgeServices: false, selfName: 'A', workspaceRoot: 'D:/edge-ws' }
  const plugin2 = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg2)
  try {
    plugin2.log.event('debug', 'gate_decision', { envelopeId: 'm-y', note: 'should be suppressed' })
    plugin2.log.event('info', 'queued_local', { envelopeId: 'm-y', note: 'kept' })
    const logFile = d(join('a2a-logs', 'a2a.log'))
    const lines = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.ok(!lines.some((l) => l.code === 'gate_decision'), 'info 级不含 debug 决策点（无噪音）')
    assert.ok(lines.some((l) => l.code === 'queued_local'), 'info 级保留生命周期行')
    assert.ok(!lines.some((l) => l.level === 'debug'), 'info 级文件零 debug 行')
  } finally { await plugin2.stop() }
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

test('A-2: threadIndex reconcile——裸注册行按标题↔subjectHint 回绑；无绑定行标 needsBind', async () => {
  makeHome()
  const cfg = { edgeServices: false, selfName: 'A', displayName: '对外智能体' }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  plugin.edgeSessionId = 'session-x'
  try {
    // 裸注册行（sessionId 缺失，subjectHint 可匹配）+ 已绑定行 + 孤儿账本行
    writeFileSync(d('a2a-threads.json'), JSON.stringify({
      schemaVer: 2,
      threads: {
        't-bare': { initiator: 'peer', subjectHint: 'F15 回绑主题', updatedAt: '2026-12-29T09:00:00.000Z' },
        't-bound': { initiator: 'peer', sessionId: 'session-have', subjectHint: '已绑主题', updatedAt: '2026-12-29T09:00:00.000Z' },
      },
    }), 'utf8')
    mkdirSync(d(join('a2a-data', 'sent')), { recursive: true })
    writeFileSync(d(join('a2a-data', 'sent', 'p9-e-orphan.json')), JSON.stringify({ id: 'e-orphan', threadId: 't-orphan', from: 'A', fromDeviceId: DEV_A, to: '对外智能体-B', toDeviceId: 'dev-f8bbbbbbbbbbbbbbbb', subject: '孤儿线程', body: 'x', ts: '2026-12-29T09:05:00.000Z' }), 'utf8')
    // 活会话：一个标题可匹配裸行、一个已被 t-bound 认领
    plugin.sessionController = {
      list: async () => ({ items: [
        { sessionId: 'session-orphan-cand', title: '对外智能体-B · F15 回绑主题', cwd: 'D:/x' },
        { sessionId: 'session-have', title: '对外智能体-B · 已绑主题', cwd: 'D:/x' },
      ] }),
    }
    const idx = await svc.threadIndex()
    const led = JSON.parse(readFileSync(d('a2a-threads.json'), 'utf8'))
    assert.equal(led.threads['t-bare']?.sessionId, 'session-orphan-cand', '裸行按标题↔subjectHint 回绑（写账本）')
    assert.equal(led.threads['t-bound']?.sessionId, 'session-have', '已绑行不动（认领会话不被抢）')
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
