// r27 隔离围栏（2026-12-30 用户裁定「只能在专属对外工作区工作；不允许弹批准」）：
//   G1  pathContainmentVerdict 判定矩阵：工作区内/边界/大小写/未存在目标/兄弟目录/
//       附件目录白名单；win32 大小写不敏感与 8.3 realpath 归一同宿主语义等级。
//   G2  isolationGateDecision：非 edge 会话零干预；edge 会话
//       ①带 sandbox_permissions/justification 一律 deny（按参数签名，未来工具自动覆盖）
//       ②read/read_image 越界 deny（白名单=对外工作区+a2a-files）
//       ③write/edit/apply_patch 越界 deny（含系统临时目录——模型调用面收窄）
//       ④deny 产生结构化日志 + 围栏知情卡（thread 去重）。
//   G3  引擎 decide 硬拦：data_share / fence 卡 approved 迁移被拒（pending 不变），
//       rejected 合法；普通 capability_call 信封卡批准链路零回归。
//   G4  UI 卡面（ApprovalCard + fallbackApprovalCard 双渲染器）：noApprove 卡无
//       批准按钮、notice 在场、fence 拒绝钮=「知道了」、err 重试走 rejected；
//       普通卡批准按钮零回归。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { register } from 'node:module'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const { A2AEdgeCollabPlugin, pathContainmentVerdict } = await import('../lib/index.js')
const { createApprovalEngine } = await import('../lib/approval-engine.mjs')

let ORIG_USERPROFILE = null
const HOMES = []
beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome(prefix = 'a2a-r27-') {
  const home = mkdtempSync(join(tmpdir(), prefix))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  return home
}

const ROOT = (home) => join(home, '.dsh', 'a2a-workspace')
const FILES = (home) => join(home, '.dsh', 'a2a-files')

// ── G1：pathContainmentVerdict 判定矩阵 ──────────────────────────────────────

test('R27-G1: 路径归属判定矩阵——root 本体/子孙/大小写/未存在目标归一/越界/兄弟目录', () => {
  const home = makeHome()
  const ws = ROOT(home)
  mkdirSync(join(ws, 'sub'), { recursive: true })
  mkdirSync(FILES(home), { recursive: true })
  mkdirSync(join(home, '.dsh', 'other'), { recursive: true })
  const caseInsensitive = process.platform === 'win32'
  // root 本体
  assert.equal(pathContainmentVerdict(ws, [ws]).ok, true, 'root 本体=allow')
  // 子孙
  assert.equal(pathContainmentVerdict(join(ws, 'sub', 'a.txt'), [ws]).ok, true, '工作区内子孙=allow')
  // 未存在目标（写新文件常态）：最深存在祖先归一后仍 contain
  assert.equal(pathContainmentVerdict(join(ws, 'new', 'deep', 'f.txt'), [ws]).ok, true, '未存在目标走祖先归一=allow')
  // 大小写（win32 归一；非 win32 平台跳过该格）
  if (caseInsensitive) assert.equal(pathContainmentVerdict(ws.toUpperCase(), [ws]).ok, true, 'win32 大小写归一=allow')
  // 附件目录白名单第二根
  assert.equal(pathContainmentVerdict(join(FILES(home), 'abc123.bin'), [ws, FILES(home)]).ok, true, '附件目录=allow')
  // 越界：兄弟目录 / 上级 / 完全无关路径
  assert.equal(pathContainmentVerdict(join(home, '.dsh', 'other', 'x.txt'), [ws, FILES(home)]).ok, false, '兄弟目录=deny')
  assert.equal(pathContainmentVerdict(home, [ws]).ok, false, '父目录本体=deny')
  assert.equal(pathContainmentVerdict('C:/Windows/System32/drivers/etc/hosts', [ws]).ok, false, '系统路径=deny')
  // 前缀撞名（root-a vs root-ab）：词边界必须挡住
  const wsB = ws + '-b'
  mkdirSync(wsB, { recursive: true })
  assert.equal(pathContainmentVerdict(join(wsB, 'f.txt'), [ws]).ok, false, '同前缀兄弟目录词边界=deny')
})

// ── G2：isolationGateDecision（edge 会话判定经 edgeSessionId 钉存）───────────

function makePlugin(home) {
  const ctx = { get: () => undefined, inject: () => { }, on: () => () => { } }
  const plugin = new A2AEdgeCollabPlugin(ctx, { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', logLevel: 'error' })
  plugin.edgeSessionId = 'sess-edge' // 钉存判定（presetOwnsSession 记忆位）
  // fence 卡出卡需要 sessionController.inspect 存在（仅探测，不真读）
  plugin.sessionController = { inspect: async () => ({ events: [] }) }
  return plugin
}

const execOf = (name, args = {}, sid = 'sess-edge') => ({
  name,
  arguments: args,
  agent: { session: { id: sid } },
})

const NEXT = { passed: true }

test('R27-G2a: 非 edge 会话零干预——用户自己会话的升格/越界调用原样放行回宿主', async () => {
  const home = makeHome()
  const plugin = makePlugin(home)
  try {
    const r1 = await plugin.isolationGateDecision(execOf('write', { file_path: 'C:/Windows/x.txt', sandbox_permissions: 'danger-full-access', justification: 'x' }, 'sess-user'), () => NEXT)
    assert.equal(r1, NEXT, '非 edge 会话 → next()')
    const r2 = await plugin.isolationGateDecision(execOf('read', { file_path: 'C:/secret.txt' }, 'sess-user'), () => NEXT)
    assert.equal(r2, NEXT, '非 edge 读 → next()')
  } finally { await plugin.stop() }
})

test('R27-G2b: P0-1 升格链关闭——edge 会话带 sandbox_permissions/justification 一律 deny + 出围栏卡', async () => {
  const home = makeHome()
  const plugin = makePlugin(home)
  try {
    for (const [tool, args] of [
      ['write', { file_path: join(ROOT(home), 'a.txt'), sandbox_permissions: 'danger-full-access', justification: '需要写日志目录' }],
      ['edit', { file_path: join(ROOT(home), 'a.txt'), justification: '只要 justification 也算升格请求' }],
      ['read', { file_path: 'C:/x.txt', sandbox_permissions: 'workspace-write', justification: '读' }],
    ]) {
      const r = await plugin.isolationGateDecision(execOf(tool, args), () => NEXT)
      assert.equal(r?.kind, 'deny', `${tool} 升格请求=deny`)
      assert.match(r.reason, /只能在专属对外工作区内工作/, 'deny 文本=人话（r35-p4 W2：升格关闭分支）')
    assert.ok(!String(r.reason).includes('a2a-fence'), '拒绝文本零内部码标签（W2 排他）')
      assert.match(r.reason, /没有放开通道/, 'deny 文本写明无放开通道（r35-p4 W2 人话）')
    }
    // 带旗 deny 直接出围栏知情卡（thread 未知 → fence:unknown 键；引擎按 thread 去重）
    const ledger = JSON.parse(readFileSync(join(home, '.dsh', 'a2a-approvals.json'), 'utf8'))
    const cards = Object.values(ledger.approvals ?? {}).filter((r) => String(r.threadKey ?? '').startsWith('fence:'))
    assert.equal(cards.length, 1, '多次 deny 同 thread 恰一张 pending 知情卡（去重）')
    assert.equal(cards[0].status, 'pending')
    assert.match(cards[0].summary, /没有批准放行通道/, '卡面写明仅告知无批准通道')
  } finally { await plugin.stop() }
})

test('R27-G2c: P1-1 读围栏——read/read_image 白名单（工作区+附件目录），越界 deny；无 file_path 放行', async () => {
  const home = makeHome()
  const plugin = makePlugin(home)
  try {
    mkdirSync(ROOT(home), { recursive: true })
    mkdirSync(FILES(home), { recursive: true })
    assert.equal(await plugin.isolationGateDecision(execOf('read', { file_path: join(ROOT(home), 'doc.md') }), () => NEXT), NEXT, '读工作区=放行')
    assert.equal(await plugin.isolationGateDecision(execOf('read_image', { file_path: join(FILES(home), 'abc.bin') }), () => NEXT), NEXT, '读附件目录=放行')
    assert.equal(await plugin.isolationGateDecision(execOf('read', { file_path: join(ROOT(home), 'newdir', 'f.txt') }), () => NEXT), NEXT, '读工作区内未存在路径=放行')
    for (const [tool, p] of [
      ['read', 'C:/Windows/System32/drivers/etc/hosts'],
      ['read_image', join(home, '.dsh', 'a2a-state.json')],
      ['read', join(home, '.dsh', 'a2a-approvals.json')],
    ]) {
      const r = await plugin.isolationGateDecision(execOf(tool, { file_path: p }), () => NEXT)
      assert.equal(r?.kind, 'deny', `${tool} 越界=${p} → deny`)
      assert.match(r.reason, /这次读取被拦下了/, 'deny 文本=人话（r35-p4 W2：读越界分支）')
    assert.ok(!String(r.reason).includes('a2a-fence'), '拒绝文本零内部码标签（W2 排他）')
    }
    assert.equal(await plugin.isolationGateDecision(execOf('read', { offset: 1 }), () => NEXT), NEXT, '无 file_path → next()（工具自身校验）')
    assert.equal(await plugin.isolationGateDecision(execOf('read', { file_path: '' }), () => NEXT), NEXT, '空 file_path → next()')
  } finally { await plugin.stop() }
})

test('R27-G2d: P1-2 写收窄——write/edit/apply_patch 仅对外工作区（临时目录也 deny），工作区内外非围栏工具放行', async () => {
  const home = makeHome()
  const plugin = makePlugin(home)
  try {
    mkdirSync(ROOT(home), { recursive: true })
    assert.equal(await plugin.isolationGateDecision(execOf('write', { file_path: join(ROOT(home), 'out.md'), content: 'x' }), () => NEXT), NEXT, '写工作区=放行')
    assert.equal(await plugin.isolationGateDecision(execOf('edit', { file_path: join(ROOT(home), 'out.md') }), () => NEXT), NEXT, '编辑工作区=放行')
    assert.equal(await plugin.isolationGateDecision(execOf('apply_patch', { file_path: join(ROOT(home), 'out.md') }), () => NEXT), NEXT, 'apply_patch 工作区=放行')
    for (const [tool, p] of [
      ['write', join(tmpdir(), 'a2a-r27-should-deny.txt')],
      ['write', 'C:/Windows/temp/x.txt'],
      ['edit', join(home, '.dsh', 'a2a-state.json')],
      ['apply_patch', join(home, 'sibling.txt')],
    ]) {
      const r = await plugin.isolationGateDecision(execOf(tool, { file_path: p }), () => NEXT)
      assert.equal(r?.kind, 'deny', `${tool} 越界=${p} → deny（含平台临时目录收窄）`)
      assert.match(r.reason, /这次写入被拦下了/, 'deny 文本=人话（r35-p4 W2：写越界分支）')
    assert.ok(!String(r.reason).includes('a2a-fence'), '拒绝文本零内部码标签（W2 排他）')
      assert.match(r.reason, /没有放开通道/, '写 deny 文本写明无放开通道（r35-p4 W2 人话）')
    }
    // 非围栏工具（goal/todo 等无 file_path 语义）不拦
    assert.equal(await plugin.isolationGateDecision(execOf('todo_write', { items: [] }), () => NEXT), NEXT, '非 fs 工具 → next()')
  } finally { await plugin.stop() }
})

test('R27-G2e: 判定异常 fail-closed——edge 会话内围栏内部异常=deny（硬保证），非 edge 不受影响', async () => {
  const home = makeHome()
  const plugin = makePlugin(home)
  try {
    plugin._pathContainment = () => { throw new Error('stub-fs-blowup') }
    const r = await plugin.isolationGateDecision(execOf('read', { file_path: join(ROOT(home), 'x.txt') }), () => NEXT)
    assert.equal(r?.kind, 'deny', 'edge 会话内围栏异常=deny（fail-closed）')
    assert.match(r.reason, /无法确认目标路径在允许范围内/, 'deny 文本=校验失败显因（r35-p4 W2 人话）')
    assert.ok(!String(r.reason).includes('path check failed'), '零内部码标签（W2 排他）')
  } finally { await plugin.stop() }
})

test('R27-G2f: startIsolationGuardWatch——无 ctx.on 时静默跳过；dispose 落实例并在 stop 释放', async () => {
  const home = makeHome()
  let disposed = 0
  const ctx = { get: () => undefined, inject: () => { }, on: (evt, handler) => { assert.equal(evt, 'tools/pre-execute', '注册事件=tools/pre-execute'); return () => { disposed++ } } }
  const plugin = new A2AEdgeCollabPlugin(ctx, { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', logLevel: 'error' })
  try {
    assert.equal(typeof plugin._isolationGuardDispose, 'function', '守卫 disposer 落实例')
  } finally { await plugin.stop() }
  assert.equal(disposed, 1, 'stop 释放守卫恰好一次')
})

// ── G3：引擎 decide 硬拦（data_share / fence 卡无可批准态）──────────────────

test('R27-G3: data_share 卡批准被引擎硬拦（pending 不变），拒绝合法；普通信封卡批准零回归；fence 卡同拦', () => {
  const home = makeHome()
  const eng = createApprovalEngine({})
  // ① outside_workspace_data → data_share 卡
  const v = eng.evaluateInboundEnvelope({ id: 'r27-1', threadId: 't-1', fromDeviceId: 'dev-b', subject: 's', body: 'b', ts: new Date().toISOString(), outside_workspace_data: true }, { threadInitiator: null })
  assert.equal(v.action, 'hold')
  const approved = eng.decide(v.approvalId, 'approved')
  assert.equal(approved.ok, false, 'data_share approved=引擎硬拒')
  assert.match(String(approved.reason), /没有批准通道|仅可拒绝/, '拒绝原因=隔离裁定语义')
  const rec1 = eng.getApproval(v.approvalId)
  assert.equal(rec1.status, 'pending', '硬拦后卡保持 pending（无放行）')
  const rejected = eng.decide(v.approvalId, 'rejected')
  assert.equal(rejected.ok, true, 'data_share 拒绝=合法终态')
  assert.equal(eng.getApproval(v.approvalId).status, 'rejected')
  // ② fence 知情卡
  const f = eng.raiseFenceCard({ threadId: 't-fence', sessionId: 'sess-fence', sample: '[a2a-fence] read_outside' })
  assert.equal(f.ok, true)
  const fApproved = eng.decide(f.approvalId, 'approved')
  assert.equal(fApproved.ok, false, 'fence 卡 approved=引擎硬拒')
  assert.match(String(fApproved.reason), /仅承载知情/, '拒绝原因=知情卡语义')
  assert.equal(eng.getApproval(f.approvalId).status, 'pending', 'fence 卡批准被拒后保持 pending')
  assert.equal(eng.decide(f.approvalId, 'rejected').ok, true, 'fence 卡拒绝（知道了）=合法')
  // ③ 普通信封卡批准链路零回归（capability_call / high_risk_op 例外旗不变）
  const n = eng.evaluateInboundEnvelope({ id: 'r27-2', threadId: 't-2', fromDeviceId: 'dev-b', subject: 's2', body: 'b2', ts: new Date().toISOString(), high_risk_op: true }, { threadInitiator: null })
  assert.equal(n.action, 'hold')
  assert.equal(eng.decide(n.approvalId, 'approved').ok, true, '普通例外旗卡批准照旧（capability/high_risk 保留裁决权）')
  assert.equal(eng.getApproval(n.approvalId).status, 'approved')
})

// ── G4：UI 卡面双渲染器 ──────────────────────────────────────────────────────

function loadClient({ lsStore = {} } = {}) {
  let loaded = null
  // fallback 卡用 sbEl（document.createElement）——最小 DOM 桩（tag/attrs/children）
  const mkEl = (tag) => {
    const el = {
      tag, textContent: '', style: {}, attrs: {}, children: [], _ev: {},
      setAttribute(k, v) { this.attrs[k] = v },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null },
      hasAttribute(k) { return k in this.attrs },
      addEventListener(t, fn) { (this._ev[t] ||= []).push(fn) },
      appendChild(c) { this.children.push(c); return c },
      set className(v) { this._cls = String(v) },
      get className() { return this._cls ?? '' },
    }
    return el
  }
  const sandbox = {
    window: { __ModuleLoader__: { load: (m) => { loaded = m } }, addEventListener: () => { }, removeEventListener: () => { } },
    document: { createElement: (t) => mkEl(t), querySelector: () => null, querySelectorAll: () => [], body: { appendChild: () => { }, removeChild: () => { } }, addEventListener: () => { }, removeEventListener: () => { } },
    localStorage: {
      getItem: (k) => (k in lsStore ? lsStore[k] : null),
      setItem: (k, v) => { lsStore[k] = String(v) },
      removeItem: (k) => { delete lsStore[k] },
    },
    require: (name) => {
      if (name === 'react') return { createElement: (t, p, ...c) => ({ t, p, c: c.flat() }) }
      if (name === 'react-dom/client') return { createRoot: () => ({ render: () => { } }) }
      throw new Error('unexpected require: ' + name)
    },
    Symbol, Object, Array, JSON, Math, Date, Promise, console, Error, String, Number, Boolean, RegExp, Map, Set, Infinity, NaN,
    isFinite, parseInt, parseFloat, isNaN,
    setTimeout, clearTimeout, setInterval, clearInterval,
  }
  vm.runInNewContext(CLIENT_SRC, sandbox, { filename: 'client.js' })
  assert.ok(loaded, 'loader.load 未被调用')
  return loaded.factory(sandbox.require)
}

function walk(node, cb) {
  if (node === null || node === undefined) return
  cb(node)
  if (typeof node !== 'object') return
  const kids = Array.isArray(node.c) ? node.c : (node.c != null ? [node.c] : [])
  for (const c of kids) walk(c, cb)
}

function textsOf(node) {
  const out = []
  walk(node, (e) => { if (typeof e === 'string') out.push(e) })
  return out
}

const DATA_SHARE_CARD = { approvalId: 'apr-ds', type: 'data_share', risk: 'high', threadKey: 't-ds', fromDeviceId: 'dev-b', from: '小北', requestedAt: '2026-12-30T10:00:00Z', summary: '请求读取工作区外数据' }
const FENCE_CARD = { approvalId: 'apr-fc', type: 'high_risk_op', risk: 'high', threadKey: 'fence:t-x', from: 'fs-sandbox', requestedAt: '2026-12-30T10:00:00Z', summary: '围栏知情卡' }
const NORMAL_CARD = { approvalId: 'apr-n', type: 'high_risk_op', risk: 'high', threadKey: 't-n', fromDeviceId: 'dev-b', from: '小北', requestedAt: '2026-12-30T10:00:00Z', summary: '高风险请求' }

test('R27-G4a: ApprovalCard——data_share/fence 卡无批准按钮+notice 在场；fence 钮=知道了；普通卡批准零回归', () => {
  const { ApprovalCard } = loadClient().__ui
  const decisions = []
  const render = (a) => ApprovalCard({ a, busy: false, err: null, onDecide: (id, d) => decisions.push([id, d]) })
  // data_share
  const ds = render(DATA_SHARE_CARD)
  const dsText = textsOf(ds).join(' ')
  assert.match(dsText, /没有批准通道/, 'data_share notice 在场')
  let approveBtn = null
  let rejectBtn = null
  walk(ds, (e) => {
    if (e.t !== 'button') return
    const t = textsOf(e).join('')
    if (t === '批准' || t === '重试') approveBtn = e
    if (t === '拒绝') rejectBtn = e
  })
  assert.equal(approveBtn, null, 'data_share 卡无批准按钮')
  assert.ok(rejectBtn, 'data_share 拒绝按钮在场')
  assert.match(textsOf(rejectBtn.parent ?? ds).join(' ') + textsOf([rejectBtn]), /拒绝/, '拒绝钮文案=拒绝')
  rejectBtn.p.onClick()
  assert.deepEqual(decisions.at(-1), ['apr-ds', 'rejected'], 'data_share 点拒绝 → rejected')
  // fence
  const fc = render(FENCE_CARD)
  const fcText = textsOf(fc).join(' ')
  assert.match(fcText, /仅知情|没有批准放行通道/, 'fence notice 在场')
  let fcApprove = null
  let fcReject = null
  walk(fc, (e) => {
    if (e.t !== 'button') return
    const t = textsOf(e).join('')
    if (t === '批准' || t === '重试') fcApprove = e
    if (t === '知道了') fcReject = e
  })
  assert.equal(fcApprove, null, 'fence 卡无批准按钮')
  assert.ok(fcReject, 'fence 知道了按钮在场')
  fcReject.p.onClick()
  assert.deepEqual(decisions.at(-1), ['apr-fc', 'rejected'], '知道了 → rejected（归档语义）')
  assert.ok(!textsOf(fc).join(' ').includes('查看相关会话'), 'fence 卡无查看相关会话（原语义保留）')
  // 普通卡零回归
  const nn = render(NORMAL_CARD)
  let nnApprove = null
  walk(nn, (e) => { if (e.t === 'button' && textsOf(e).join('') === '批准') nnApprove = e })
  assert.ok(nnApprove, '普通卡批准按钮保留')
  nnApprove.p.onClick()
  assert.deepEqual(decisions.at(-1), ['apr-n', 'approved'], '普通卡批准照旧')
})

test('R27-G4b: ApprovalCard err 重试——noApprove 卡失败重试走 rejected（不再沿袭 approved）', () => {
  const { ApprovalCard } = loadClient().__ui
  const decisions = []
  const card = ApprovalCard({
    a: DATA_SHARE_CARD, busy: false,
    err: { reason: 'peer unreachable', decision: 'approved' },
    onDecide: (id, d) => decisions.push([id, d]),
  })
  let retryBtn = null
  walk(card, (e) => { if (e.t === 'button' && textsOf(e).join('').includes('重试')) retryBtn = e })
  assert.ok(retryBtn, '重试按钮在场')
  retryBtn.p.onClick()
  assert.deepEqual(decisions.at(-1), ['apr-ds', 'rejected'], 'data_share 重试=rejected（approved 无意义且被引擎硬拦）')
})

test('R27-G4c: fallbackApprovalCard——data_share/fence 同口径（无批准钮/知道了），普通卡零回归', () => {
  const ui = loadClient().__ui
  const FB = ui.fallbackApprovalCard
  assert.equal(typeof FB, 'function', 'fallbackApprovalCard 可调用')
  // fallback 卡的元素是 sbEl DOM 桩（tag/getAttribute/textContent 形状）
  const walkEl = (el, cb) => {
    if (!el || typeof el !== 'object') return
    cb(el)
    for (const c of el.children ?? []) walkEl(c, cb)
  }
  const analyze = (a) => {
    const els = []
    walkEl(FB(a), (el) => els.push(el))
    const buttons = els.filter((el) => String(el.tag).toLowerCase() === 'button')
    return {
      approve: buttons.filter((el) => el.getAttribute('data-a2a-fb-approve') != null),
      reject: buttons.filter((el) => el.getAttribute('data-a2a-fb-reject') != null),
      notice: els.filter((el) => el.getAttribute('data-a2a-noapprove') != null),
      buttons,
    }
  }
  // data_share：无 approve 钮、notice 在场、拒绝文案=拒绝
  const ds = analyze(DATA_SHARE_CARD)
  assert.equal(ds.approve.length, 0, 'fallback data_share 无批准钮')
  assert.equal(ds.notice.length, 1, 'fallback data_share notice 在场')
  assert.equal(ds.reject.length, 1, 'fallback 拒绝钮恰一')
  assert.equal((ds.reject[0].textContent || '').trim(), '拒绝', 'data_share 拒绝文案=拒绝')
  // fence：知道了、无批准
  const fc = analyze(FENCE_CARD)
  assert.equal(fc.approve.length, 0, 'fallback fence 无批准钮')
  assert.equal(fc.notice.length, 1, 'fallback fence notice 在场')
  assert.equal((fc.reject[0]?.textContent || '').trim(), '知道了', 'fence 拒绝文案=知道了')
  // 普通卡：批准保留（零回归）
  const nn = analyze(NORMAL_CARD)
  assert.equal(nn.approve.length, 1, 'fallback 普通卡批准钮保留')
  assert.equal(nn.notice.length, 0, '普通卡无 noApprove notice')
})

// ── r41（0.2.24）：无人值守零弹窗止血——宿主机 shell/跨主机传输/外网工具在 edge 会话直接拒绝 ──
test('R41-NOPOPUP: edge 会话 host_shell/host_file_transfer/web 类工具 tools/pre-execute 直接 deny（不走到宿主审批弹窗）；范围内文件工具照常放行', async () => {
  const home = makeHome()
  const plugin = makePlugin(home)
  try {
    for (const [tool, args] of [
      ['host_shell', { command: 'Get-ChildItem', description: 'list dir' }],
      ['pwsh', { command: 'Get-ChildItem' }],
      ['host_file_transfer', { direction: 'push', hostPath: join(home, '.dsh', 'a2a-workspace', 'a.txt'), vmPath: '/tmp/a.txt', description: 'push' }],
      ['web_search', { query: 'x' }],
    ]) {
      const r = await plugin.isolationGateDecision(execOf(tool, args), () => NEXT)
      assert.equal(r?.kind, 'deny', tool + ' → deny（不落宿主审批弹窗）')
      assert.ok(!String(r.reason).includes('[a2a-fence'), tool + ' 理由不露内部码')
    }
    const ROOT = (h) => join(h, '.dsh', 'a2a-workspace')
    assert.equal(await plugin.isolationGateDecision(execOf('read', { file_path: join(ROOT(home), 'deliverables', 'a.md') }), () => NEXT), NEXT, '工作区内读=放行')
    assert.equal(await plugin.isolationGateDecision(execOf('write', { file_path: join(ROOT(home), 'deliverables', 'b.md') }), () => NEXT), NEXT, '工作区内写=放行')
    assert.equal(await plugin.isolationGateDecision(execOf('a2a_edge_workspace_info', { list: true }), () => NEXT), NEXT, '工作区信息工具（列目录替代）=放行')
    assert.equal(await plugin.isolationGateDecision(execOf('a2a_send', { target: 'B', body: 'x' }), () => NEXT), NEXT, 'a2a_send=放行')
  } finally { await plugin.stop() }
})
