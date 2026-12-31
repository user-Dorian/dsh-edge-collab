// r34-P2 身份体系（spec 003 §5；2026-12-30）：
//   ID1 contacts v1→v2 迁移三律：首写前 .bak-r34 备份（内容=原文件字节级）；
//       schemaVer 落 2；v1 原字段零丢失；双格式读（v1 包装形态/bare map 照常跑）。
//   ID2 备注本机闭环：setContactRemark 写读回一致；空备注=清除（键删除非空串）。
//   ID3 序列化白名单（红线）：带备注联系人 threadSend 出站 → 落盘信封全文
//       grep 不到备注值（排他格）+ 深走键无 remark 键；正文原样在场。
//   ID4 运行期改名：setSelfDisplayName → state.displayNameOverride 落盘 →
//       _selfNameOverride 生效 → 清空回退 cfg 名；announce 面（discovery
//       displayName getter）源码锁引用 override。
//   ID5 contactDetail 聚合形状：真名/备注/在线 TTL 判定/配对时间/指纹尾 8/
//       未知设备诚实拒绝/收尾窗口下限闸。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { register } from 'node:module'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const INDEX_SRC = readFileSync(join(HERE, '..', 'lib', 'index.js'), 'utf8')
const CLIENT_SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const { A2AEdgeCollabPlugin, A2AContactsService } = await import('../lib/index.js')

const DEV_B = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'

let ORIG_USERPROFILE = null
let HOMES = []

beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'a2a-r34p2-'))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  writeFileSync(join(home, '.dsh', 'a2a-state.json'), JSON.stringify({ schemaVer: 1, selfDeviceId: 'dev-aaaaaaaaaaaaaaaaaaaaaaaa' }))
  return home
}

const d = (file) => join(process.env.USERPROFILE, '.dsh', file)

function writeContactsV1(extra = {}) {
  writeFileSync(d('a2a-contacts.json'), JSON.stringify({
    schemaVer: 1,
    contacts: { [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B', createdAt: '2026-12-30T08:00:00.000Z', updatedAt: '2026-12-30T08:30:00.000Z', ...extra } },
  }, null, 2))
}

const cleanup = () => { /* afterEach 统一清 HOMES；保留调用点为可读性 */ }

async function boot(cfgExtra = {}) {
  const home = makeHome()
  const cfg = { edgeServices: false, selfName: 'A', displayName: '对外智能体', ...cfgExtra }
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, cfg)
  const svc = new A2AContactsService({ inject: () => {} }, cfg, plugin)
  plugin.edgeSessionId = 'session-x'
  return { home, plugin, svc }
}


test('ID1: contacts v1 文件 → 首写 .bak-r34（内容=原件）→ schemaVer:2 → v1 原字段零丢失', async () => {
  // 本文件首个 contacts 写入（_contactsBakDone 进程级一次；测试顺序即语义）
  await boot()
  writeContactsV1()
  const v1Raw = readFileSync(d('a2a-contacts.json'), 'utf8')
  const plugin = new A2AEdgeCollabPlugin({ inject: () => {} }, { edgeServices: false, selfName: 'A' })
  const r = plugin.setContactRemark(DEV_B, '小北')
  assert.equal(r.ok, true, '备注写入成功')
  assert.ok(existsSync(d('a2a-contacts.json.bak-r34')), '首写前 .bak-r34 备份存在')
  assert.equal(readFileSync(d('a2a-contacts.json.bak-r34'), 'utf8'), v1Raw, '备份内容=原 v1 文件字节级一致')
  const after = JSON.parse(readFileSync(d('a2a-contacts.json'), 'utf8'))
  assert.equal(after.schemaVer, 2, '写后 schemaVer=2')
  const c = after.contacts[DEV_B]
  assert.equal(c.displayName, '对外智能体-B', 'v1 原字段零丢失')
  assert.equal(c.createdAt, '2026-12-30T08:00:00.000Z', 'createdAt 保留')
  assert.equal(c.remark, '小北', '备注落盘')
  cleanup()
})

test('ID1b: 双格式读——v1 包装形态与 bare map 形态 directory() 都能出卡', async () => {
  await boot()
  writeContactsV1()
  const mk = () => new A2AContactsService({ inject: () => {} }, { edgeServices: false, selfName: 'A' }, new A2AEdgeCollabPlugin({ inject: () => {} }, { edgeServices: false, selfName: 'A' }))
  {
    const dir = await mk().directory()
    assert.equal(dir.contacts.length, 1, 'v1 包装形态读出')
    assert.equal(dir.contacts[0].displayName, '对外智能体-B')
  }
  // bare map（手改容错路径）
  writeFileSync(d('a2a-contacts.json'), JSON.stringify({ [DEV_B]: { deviceId: DEV_B, displayName: '对外智能体-B' } }, null, 2))
  {
    const dir = await mk().directory()
    assert.equal(dir.contacts.length, 1, 'bare map 形态读出（手改容错）')
    assert.equal(dir.contacts[0].displayName, '对外智能体-B')
  }
  cleanup()
})

test('ID2: 备注本机闭环——写读回一致；空备注=键删除', async () => {
  const { plugin, svc } = await boot()
  writeContactsV1()
  const w = plugin.setContactRemark(DEV_B, '  机密小名  ')
  assert.equal(w.ok, true)
  const det = await svc.contactDetail(DEV_B)
  assert.equal(det.remark, '机密小名', 'trim 后读回一致')
  assert.ok(det.remarkUpdatedAt, 'remarkUpdatedAt 在场')
  const c1 = JSON.parse(readFileSync(d('a2a-contacts.json'), 'utf8')).contacts[DEV_B]
  assert.equal(c1.remark, '机密小名')
  // 清除：空串 → 键删除（非空串占位）
  plugin.setContactRemark(DEV_B, '')
  const c2 = JSON.parse(readFileSync(d('a2a-contacts.json'), 'utf8')).contacts[DEV_B]
  assert.equal('remark' in c2, false, '空备注=键删除（undefined 不落 JSON）')
  const det2 = await svc.contactDetail(DEV_B)
  assert.equal(det2.remark, null, '详情读回 null')
  cleanup()
})

test('ID3: 序列化白名单（红线）——备注值不出网，信封深走无 remark 键；正文原样在场', async () => {
  const { plugin, svc } = await boot()
  writeContactsV1()
  plugin.setContactRemark(DEV_B, '代号夜莺9x7q')
  const r = await svc.threadSend(DEV_B, 't-wl', '请把基准结果整理成表格。', '小北')
  assert.equal(r.ok, true, 'threadSend 成功')
  const sentDir = d(join('a2a-data', 'sent'))
  const names = readdirSync(sentDir).filter((n) => n.endsWith('.json'))
  assert.equal(names.length, 1, 'SENT 履历恰一封')
  const env = JSON.parse(readFileSync(join(sentDir, names[0]), 'utf8'))
  const envText = JSON.stringify(env)
  assert.ok(!envText.includes('代号夜莺9x7q'), '排他：备注值在信封全文零出现')
  const walkKeys = (o, acc = []) => {
    if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { acc.push(k); walkKeys(v, acc) }
    return acc
  }
  assert.ok(!walkKeys(env).includes('remark'), '深走全键：无 remark 键')
  assert.ok(!walkKeys(env).includes('remarkUpdatedAt'), '深走全键：无 remarkUpdatedAt 键')
  assert.equal(env.body, '请把基准结果整理成表格。', '正文原样在场（白名单不吞正文）')
  assert.equal(env.from, '对外智能体', 'from=本侧 displayName')
  assert.equal(env.toDeviceId, DEV_B)
  cleanup()
})

test('ID4: 运行期改名——override 落 state、生效、清空回退 cfg；announce 面源码锁', async () => {
  const { plugin } = await boot()
  const r1 = plugin.setSelfDisplayName('小铃铛')
  assert.equal(r1.ok, true)
  assert.equal(r1.effective, '小铃铛', '生效名=override')
  assert.equal(plugin._selfNameOverride(), '小铃铛')
  const st = JSON.parse(readFileSync(d('a2a-state.json'), 'utf8'))
  assert.equal(st.displayNameOverride, '小铃铛', 'state 落盘（announce 原生可变面消费）')
  // 超长截断 40
  plugin.setSelfDisplayName('长'.repeat(50))
  assert.equal(JSON.parse(readFileSync(d('a2a-state.json'), 'utf8')).displayNameOverride, '长'.repeat(40), '40 字截断')
  // 清空回退 cfg
  const r2 = plugin.setSelfDisplayName('   ')
  assert.equal(r2.effective, '对外智能体', '清空回退 cfg.displayName')
  assert.equal(plugin._selfNameOverride(), null)
  assert.equal('displayNameOverride' in JSON.parse(readFileSync(d('a2a-state.json'), 'utf8')), false, '清空=键删除')
  // 源码锁：announce/discovery 面 getter 引用 override（传播面在 discover，不在信封）
  assert.ok(INDEX_SRC.includes('this._selfNameOverride() ?? displayNameOf(this.cfg)'), 'announce displayName getter 引用 override（源码锁）')
  assert.ok(INDEX_SRC.includes('rename_applied'), 'rename_applied 遥测源码锁')
  assert.ok(INDEX_SRC.includes('return { displayName: this.host?._selfNameOverride?.() ?? displayNameOf(this.cfg) }'), 'uiConfig=service 层委托 host override（重启后详情显示运行期名）')
  cleanup()
})

test('ID5: contactDetail 聚合形状——真名/备注/在线 TTL/配对时间/指纹尾 8/未知设备拒绝', async () => {
  const { plugin, svc } = await boot()
  writeContactsV1()
  plugin.setContactRemark(DEV_B, '备注甲')
  // pairAt 双源：应答侧=pairing-pending.decided.at（ms）；发起侧=a2a-pairing.json
  // contacts[].pairedAt（ISO，bench 实证发起侧 decided 恒空）。此处只种发起侧
  // 真源（decided 留给他机），断言回退链真实生效。
  const at = Date.now() - 60_000
  writeFileSync(d('a2a-pairing.json'), JSON.stringify({ contacts: { k2: { deviceId: DEV_B, pairedAt: new Date(at).toISOString() } } }, null, 2))
  // 在线：seenMsAgo=3s ≤ ttl(12s 默认)
  plugin.edge = { discoverySnapshot: () => ({ peers: [{ deviceId: DEV_B, ip: '192.168.1.9', pluginVer: '0.2.1', fp: 'abcdef1234567890', seenMsAgo: 3000 }] }) }
  const det = await svc.contactDetail(DEV_B)
  assert.equal(det.available, true)
  assert.equal(det.realName, '对外智能体-B', '真名')
  assert.equal(det.remark, '备注甲', '备注')
  assert.equal(det.online, true, 'TTL 内=在线')
  assert.equal(det.lastSeenText, '刚刚')
  assert.equal(det.ip, '192.168.1.9')
  assert.equal(det.pluginVer, '0.2.1', '真实版本')
  assert.equal(det.fpTail, '1234567890'.slice(-8), '指纹尾 8')
  assert.equal(det.pairAt, new Date(at).toISOString(), '配对时间=发起侧 pairedAt（回退链）')
  assert.equal(det.pairMethod, '局域网组播发现 + 数据面配对')
  assert.ok(det.quietCloseMs >= 60_000, '收尾窗口下限闸')
  // 离线：seenMsAgo 超 TTL
  plugin.edge = { discoverySnapshot: () => ({ peers: [{ deviceId: DEV_B, seenMsAgo: 600_000 }] }) }
  const det2 = await svc.contactDetail(DEV_B)
  assert.equal(det2.online, false, 'TTL 外=离线（诚实态）')
  assert.equal(det2.lastSeenText, '600 秒前')
  assert.equal(det2.ip, null, '快照行无 ip → null（不编造）')
  // 无快照
  plugin.edge = null
  const det3 = await svc.contactDetail(DEV_B)
  assert.equal(det3.online, false)
  assert.equal(det3.lastSeenText, null)
  // 未知设备：诚实拒绝
  const bad = await svc.contactDetail('dev-nonexistent0000000')
  assert.deepEqual(bad, { available: false })
  cleanup()
})

test('UI1: 侧栏单层联系人行——圆徽/圆点/徽标；线程树+人工新会话入口撤出（排他）', () => {
  assert.ok(CLIENT_SRC.includes("sbEl('span', 'a2a-tab-label', '智能体联系人')"), 'tab 名=智能体联系人（§5.0；r35 label span 双子结构，收起态图标钮载体）')
  assert.ok(!CLIENT_SRC.includes("'智能体会话'"), '排他：旧 tab 名零残留')
  assert.ok(CLIENT_SRC.includes('data-a2a-contact-row'), '单层联系人行标记')
  assert.ok(CLIENT_SRC.includes("sbEl('span', 'a2a-avatar'"), '字母圆徽在列表行（mock 头像组件，用户点名保留）')
  assert.ok(CLIENT_SRC.includes("sbEl('span', 'a2a-dot')"), '在线圆点在列表行')
  assert.ok(CLIENT_SRC.includes('seenMsAgo') && CLIENT_SRC.includes('12_000'), '圆点 TTL 判定=seenMsAgo≤12s（§5.4）')
  assert.ok(CLIENT_SRC.includes('最近可见'), '悬浮/文案=最近可见 x 前（离线诚实态，禁幽灵在线）')
  assert.ok(CLIENT_SRC.includes("SB.call('discoveryList')"), '发现快照喂圆点（sbRefresh 链）')
  // 排他：文件夹树/线程行/人工入口零残留（§4A 上下文自治+§5C-1/8）
  assert.ok(!CLIENT_SRC.includes('renderSessionRow'), '线程行渲染函数撤除')
  assert.ok(!CLIENT_SRC.includes('sessionRowsOf'), '线程行集函数撤除')
  assert.ok(!CLIENT_SRC.includes('a2a-newthread-entry'), '人工「发起新会话」入口撤除')
  assert.ok(!CLIENT_SRC.includes('expandedSet'), '文件夹展开态记忆撤除（单层化）')
  // 点击路由：聚合会话原生导航 / 无线程=composer 就绪（§4A）
  assert.ok(CLIENT_SRC.includes('openThreadCenter({ peerDeviceId: r.id'), '联系人点击→中区原生导航')
  assert.ok(CLIENT_SRC.includes("'新对话 · ' + title"), 'composer 标题=新对话语义')
})

test('UI2: 右栏 3tab（联系人协作/联系人详情/审批·审计）+详情四分区卡片+备注与对外名编辑面', () => {
  // r34-D13/D-5：tab 命名对齐 mock；详情四分区卡片容器化。
  assert.ok(CLIENT_SRC.includes("{ collab: '联系人协作', detail: '联系人详情', review: '审批·审计' }"), '3tab 映射（mock r33 命名）')
  assert.ok(!CLIENT_SRC.includes("{ artifacts: '产物', approvals: '审批', audit: '审计' }"), '排他：旧产物/审批/审计 tab 撤除')
  for (const k of ['data-a2a-detail-base', 'data-a2a-detail-net', 'data-a2a-detail-conn', 'data-a2a-detail-online']) {
    assert.ok(CLIENT_SRC.includes(k), '详情四分区钩子：' + k)
  }
  assert.ok(CLIENT_SRC.includes('a2a-card'), '详情卡片容器（mock 圆角卡）')
  assert.ok(CLIENT_SRC.includes('data-a2a-queue-card') && CLIENT_SRC.includes('data-a2a-work-card'), '协作 tab 任务队列卡+工作状态卡（D-7）')
  assert.ok(CLIENT_SRC.includes('data-a2a-detail-realname') && CLIENT_SRC.includes('data-a2a-detail-fp'), '真名+指纹尾8 字段')
  assert.ok(CLIENT_SRC.includes('data-a2a-remark-input') && CLIENT_SRC.includes("'setContactRemark'"), '备注行内编辑→RPC')
  assert.ok(CLIENT_SRC.includes('data-a2a-selfname-input') && CLIENT_SRC.includes("'setSelfDisplayName'"), '我的对外名改名→RPC')
  assert.ok(CLIENT_SRC.includes('data-a2a-policy-note'), '上下文策略说明行（§4A）')
  assert.ok(CLIENT_SRC.includes("call('contactDetail'"), '详情数据源=contactDetail RPC')
  assert.ok(CLIENT_SRC.includes("k === 'review' && threadPending.length"), '待办 ● 徽标挂 review tab')
  assert.ok(CLIENT_SRC.includes('data-a2a-cp-head') && CLIENT_SRC.includes('a2a-avatar'), '面板头部复用圆徽')
  assert.ok(CLIENT_SRC.includes('!peerOnlineLive && threadRow'), 'D-9：在线/收口态徽标互斥（TTL 单一判定源）')
})
