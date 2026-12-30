// r34-P3 联系人级会话聚合（spec 003 §3；章程不变量=同一对端活跃协作会话数恒 1）：
//   AG1 对端已有活跃 collabSessionId → ensureThreadSession 早退复用：
//       返回该 sid + 线程行改绑（旧绑定清除）+ peer_session_routed 遥测 +
//       排他格：sc.create 零调用（聚合路径不新建）。
//   AG2 首建登记：无 collabSessionId → create 落对外工作区（agentPreset=edge）
//       → contacts.collabSessionId 登记 + 线程行 sessionId 落账本。
//   AG3 旧语义不回归：无 peerDeviceId 的线程 → 不碰联系人簿（逐线程会话照旧）。
//   AG4 同对端第二线程路由同会话（不变量实证：两线程同 sid、create 仍 0 次）。
//   AG5 collabSessionId 失效（被用户删/归档）→ 不复用，首建新会话并改登记。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { register } from 'node:module'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const { A2AEdgeCollabPlugin, EDGE_PRESET_ID } = await import('../lib/index.js')

const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'

let ORIG_USERPROFILE = null
let HOMES = []
beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

const d = (file) => join(process.env.USERPROFILE, '.dsh', file)

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'a2a-r34p3-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: 'dev-aaaaaaaaaaaaaaaaaaaaaaaa' }))
  return home
}

function writeContacts(contacts) {
  writeFileSync(d('a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts }, null, 2))
}
function writeThreads(threads) {
  writeFileSync(d('a2a-threads.json'), JSON.stringify({ schemaVer: 2, threads }, null, 2))
}
function readThreads() {
  try { return JSON.parse(readFileSync(d('a2a-threads.json'), 'utf8')).threads } catch { return null }
}
function readContacts() {
  try { return JSON.parse(readFileSync(d('a2a-contacts.json'), 'utf8')).contacts } catch { return null }
}

/** ensureThreadSession harness：sc list/create 可编程；workspace row stub。 */
function bootSessionHarness({ alive = [], archived = [], created = [] }) {
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, { edgeServices: false, selfName: 'A', displayName: '对外智能体' })
  const calls = { list: 0, create: [], rename: [] }
  plugin.sessionController = {
    list: async () => { calls.list++; return { items: alive.map((s) => ({ sessionId: s })) } },
    create: async (req) => { calls.create.push(req); return { sessionId: `session-new${calls.create.length}` } },
    rename: async (arg) => { calls.rename.push(arg); return { ok: true } },
  }
  plugin.workspaceRegistry = { archivedSessionIds: archived }
  plugin.resolveEdgeWorkspaceRow = () => ({ id: 'ws-edge', sessionIds: [], attachSession: async () => {} })
  plugin._waitPresetReady = async () => {}
  plugin._stopping = false
  return { plugin, calls, created }
}

test('AG1: 对端活跃 collabSessionId → 早退复用 + 线程行改绑 + create 零调用（排他）', async () => {
  makeHome()
  writeContacts({ [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', collabSessionId: 'session-collab' } })
  writeThreads({ 't-1': { threadKey: 't-1', peerDeviceId: DEV_B, peerName: '对外智能体-B', sessionId: 'session-stale-thread' } })
  const { plugin, calls } = bootSessionHarness({ alive: ['session-collab'] })
  const sid = await plugin.ensureThreadSession('t-1', { peerName: '对外智能体-B', peerDeviceId: DEV_B })
  assert.equal(sid, 'session-collab', '返回对端协作会话')
  const row = readThreads()['t-1']
  assert.equal(row.sessionId, 'session-collab', '线程行改绑到协作会话')
  assert.deepEqual(calls.create, [], '排他：聚合路径零新建（不变量=活跃协作会话数恒 1）')
  try { await plugin.stop() } catch { /* noop */ }
})

test('AG2: 首建登记——无 collabSessionId → create 带 edge preset → contacts 登记 + 线程行落 sessionId', async () => {
  makeHome()
  writeContacts({ [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B' } })
  const { plugin, calls } = bootSessionHarness({ alive: [] })
  const sid = await plugin.ensureThreadSession('t-first', { peerName: '对外智能体-B', subject: '基准核对', peerDeviceId: DEV_B })
  assert.equal(sid, 'session-new1', '首建新会话')
  assert.equal(calls.create.length, 1)
  assert.equal(calls.create[0].workspaceId, 'ws-edge', '落对外工作区')
  assert.equal(calls.create[0].agentPreset, EDGE_PRESET_ID, 'edge preset')
  const book = readContacts()
  assert.equal(book[DEV_B].collabSessionId, 'session-new1', '首建即登记 collabSessionId')
  const row = readThreads()['t-first']
  assert.equal(row.sessionId, 'session-new1', '线程行绑定新会话')
  assert.equal(row.peerDeviceId, DEV_B)
  assert.ok(calls.rename.length === 1 && String(calls.rename[0].title).includes('对外智能体-B'), '标题=对端名 · 主题')
  try { await plugin.stop() } catch { /* noop */ }
})

test('AG3: 无 peerDeviceId 线程 → 旧逐线程语义零回归（联系人簿不被碰）', async () => {
  makeHome()
  writeContacts({})
  const { plugin, calls } = bootSessionHarness({ alive: [] })
  const sid = await plugin.ensureThreadSession('t-noside', { peerName: '外部智能体' })
  assert.equal(sid, 'session-new1')
  assert.deepEqual(readContacts(), {}, '联系人簿零写入（聚合只对已知 peer 生效）')
  assert.equal(readThreads()['t-noside'].sessionId, 'session-new1')
  try { await plugin.stop() } catch { /* noop */ }
})

test('AG4: 聚合不变量实证——同对端第二线程路由同会话，create 仍零次', async () => {
  makeHome()
  writeContacts({ [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', collabSessionId: 'session-collab' } })
  writeThreads({ 't-1': { threadKey: 't-1', peerDeviceId: DEV_B, sessionId: 'session-collab' } })
  const { plugin, calls } = bootSessionHarness({ alive: ['session-collab'] })
  const s1 = await plugin.ensureThreadSession('t-1', { peerDeviceId: DEV_B })
  const s2 = await plugin.ensureThreadSession('t-2', { peerName: '对外智能体-B', peerDeviceId: DEV_B, subject: '新主题' })
  assert.equal(s1, 'session-collab')
  assert.equal(s2, 'session-collab', '第二线程路由同一活跃协作会话')
  assert.deepEqual(calls.create, [], '不变量：同对端两线程仍只有一个活跃协作会话')
  try { await plugin.stop() } catch { /* noop */ }
})

test('AG5: collabSessionId 失效（归档/删）→ 不复用，首建并改登记', async () => {
  makeHome()
  writeContacts({ [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', collabSessionId: 'session-dead' } })
  const { plugin, calls } = bootSessionHarness({ alive: ['session-other'], archived: ['session-dead'] })
  const sid = await plugin.ensureThreadSession('t-fresh', { peerName: '对外智能体-B', peerDeviceId: DEV_B, subject: '续聊' })
  assert.equal(sid, 'session-new1', '失效协作会话不复用')
  assert.equal(calls.create.length, 1)
  assert.equal(readContacts()[DEV_B].collabSessionId, 'session-new1', '登记改指新会话')
  assert.equal(readThreads()['t-fresh'].sessionId, 'session-new1')
  try { await plugin.stop() } catch { /* noop */ }
})
