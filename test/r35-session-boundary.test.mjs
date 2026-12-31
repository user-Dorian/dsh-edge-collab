// r35-B 会话身份边界门（用户令：宿主原生功能不受影响，插件逻辑生效边界明确化）。
// 实测坐实（真机 2026-12-31 只读 CDP）：无门时原生会话中区被打上 data-a2a-headside
// （3 个原生会话各 6/12/4 处）。本文件锁死：
//   SB1 原生会话 sid 下 cleanSweep 零 DOM 变更（零 attr 写入/零节点增删）
//   SB2 联系人窗 sid（threadBound）下正常产生折叠 chip
//   SB3 rail 窗 sid（EDGE_SID）下正常清洗（标记+chip）
//   SB4 sid 未知/为空时零 DOM 变更（fail-safe：宁可少清洗，不可误伤原生）
//   SB5 原生会话里的插件残留标记被摘除（切换残留自愈，含 title 不误伤原生 tooltip）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { register } from 'node:module'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')

function mkEl(t) {
  const el = {
    tag: t, children: [], attrs: {}, listeners: {}, style: {}, parentElement: null,
    className: '', textContent: '', innerHTML: '', title: '', type: '', nodeType: 1,
    setAttribute(n, v) { this.attrs[n] = String(v) },
    getAttribute(n) { return n in this.attrs ? this.attrs[n] : null },
    removeAttribute(n) { delete this.attrs[n] },
    appendChild(c) { c.parentElement = this; this.children.push(c); return c },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentElement = null },
    remove() { if (this.parentElement) this.parentElement.removeChild(this) },
    addEventListener(t, f) { (this.listeners[t] = this.listeners[t] ?? []).push(f) },
    removeEventListener() {},
    closest(sel) {
      // 支持逗号分隔选择器列表与 [attr]、[attr="v"]、[attr^="v"]（cleanTimelineNode :2012 门用）
      let n = this.parentElement
      while (n) {
        for (const part of String(sel).split(',').map((x) => x.trim())) {
          const m = /^\[([^\]=^]+)(?:([\^]?)="([^"]*)")?\]$/.exec(part)
          if (!m) continue
          const v = n.attrs?.[m[1]]
          if (v == null) continue
          if (m[2] === '^') { if (String(v).startsWith(m[3])) return n }
          else if (m[2] === undefined || v === m[3]) return n
        }
        n = n.parentElement
      }
      return null
    },
    matches(sel) {
      const m = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(String(sel))
      if (!m) return false
      const v = this.attrs?.[m[1]]
      return v != null && (m[2] === undefined || v === m[2])
    },
    descendants() {
      const out = []
      const walk = (n) => { for (const c of n.children ?? []) { out.push(c); walk(c) } }
      walk(this)
      return out
    },
    querySelectorAll(sel) {
      const s = String(sel)
      const all = this.descendants()
      if (s === '[data-slot="main"] *') return all
      return all.filter((n) => {
        for (const part of s.split(',').map((x) => x.trim())) {
          // class*= 优先判定（首个 attr 正则的 [^\]=]+ 会吞掉 *，先短路）
          const clsRe = /^\[class\*="(.+)"\]$/.exec(part)
          if (clsRe) { if (String(n.className ?? '').includes(clsRe[1])) return true; continue }
          const m = /^\[([^\]=*]+)(?:\^?="([^"]*)")?\]$/.exec(part)
          if (m) { const v = n.attrs?.[m[1]]; if (v != null && (m[2] === undefined || v === m[2])) return true }
          else if (part.startsWith('.')) { if (String(n.className ?? '').split(/\s+/).includes(part.slice(1))) return true }
        }
        return false
      })
    },
    querySelector: () => null,
  }
  return el
}

// 会话消息行桩：main > chat.flow 槽 > row[data-slot=conversation.chat.node] > bubble
// （chat.flow 槽=cleanTimelineNode :2012 的子树门要求的祖先）
function convFixture(mainText = '') {
  const main = mkEl('div')
  main.setAttribute('data-slot', 'main')
  const flowSlot = mkEl('div')
  flowSlot.setAttribute('data-slot', 'conversation.chat.flow')
  const row = mkEl('div')
  row.setAttribute('data-slot', 'conversation.chat.node')
  const flow = mkEl('div')
  flow.className = 'x_flowItem'
  const bubble = mkEl('div')
  bubble.className = 'x_bubble'
  bubble.textContent = mainText
  flow.appendChild(bubble)
  row.appendChild(flow)
  flowSlot.appendChild(row)
  main.appendChild(flowSlot)
  return { main, flowSlot, row, flow, bubble }
}

// 快照：每节点 attrs+children 数——cleanSweep 前后比对=零 DOM 变更判定
function snapshot(root) {
  const out = []
  for (const n of [root, ...root.querySelectorAll('[data-slot="main"] *')]) {
    out.push({ n, attrs: { ...n.attrs }, kids: n.children.length })
  }
  return out
}
function assertUnchanged(before) {
  for (const s of before) {
    assert.deepEqual(s.n.attrs, s.attrs, 'attr 集合未变（节点 ' + (s.n.className || s.n.attrs['data-slot'] || s.n.tag) + '）')
    assert.equal(s.n.children.length, s.kids, 'children 数未变')
  }
}

const RAIL_SID = 'session-15cca9ef-c08e-4daa-b411-5897ea17ed73'
const CONTACT_SID = 'session-a318c611-f2c6-4d0f-97e5-30833c76b829'
const NATIVE_SID = 'session-55034755-1b4e-4958-9996-08be2f8b12fb'

function loadClient() {
  let loaded = null
  const lsStore = {}
  const mainSlot = convFixture().main
  const sandbox = {
    window: { __ModuleLoader__: { load: (m) => { loaded = m } }, addEventListener: () => { }, removeEventListener: () => { } },
    document: {
      readyState: 'complete',
      createElement: (t) => mkEl(t),
      querySelector: (sel) => (sel === '[data-slot="main"]' ? mainSlot : null),
      querySelectorAll: () => [],
      getElementById: () => null,
      body: { appendChild: () => { }, removeChild: () => { }, children: [], dataset: {} },
      addEventListener: () => { }, removeEventListener: () => { },
    },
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
    setTimeout, clearTimeout, setInterval, clearInterval, MutationObserver: class { observe() {} disconnect() {} },
  }
  vm.runInNewContext(CLIENT_SRC, sandbox, { filename: 'client.js' })
  assert.ok(loaded, 'loader.load 未被调用')
  const ui = loaded.factory(sandbox.require).__ui
  return {
    ui,
    setSid(sid) { if (sid == null) delete lsStore['dsh.sessions.current']; else lsStore['dsh.sessions.current'] = JSON.stringify({ sessionId: sid }) },
  }
}

const INJECTION_TEXT = [
  '（自动触发，无需人工确认）你的协作线程「初次问候：联络一下感情」刚到达 1 条新消息：',
  '',
  '本设备联系人簿（1 个联系人，名字可作 a2a_target/工具 target）：',
  '- 对外智能体-B（设备尾号 b6efc5，已配对信任，信任态 authorized（可协作），最近协作 2026-12-30）',
  '',
  '【来自 对外智能体-B · 线程 060d9ea5】',
  '主题：初次问候：联络一下感情',
  '正文：你好，我是「对外智能体-B」。咱俩刚配对成功，特来打个招呼、联络一下感情。',
  '',
  '请逐条如实处理；如需回信，优先调用 a2a_send 工具（target=对端联系人名，body=回复正文）；若无法调用工具，在回复末尾用 ```a2a 代码块给出合法 JSON：{"a2a_target":"<联系人名>","a2a_body":"<回复正文>"}；该线程无需回信时 a2a_target 置 null。',
].join('\n')

test('r35 SB1: 原生会话 sid 下 cleanSweep 零 DOM 变更（含注入词内容也不清洗/不折叠/不名头）', () => {
  const { ui, setSid } = loadClient()
  setSid(NATIVE_SID)
  const fx = convFixture(INJECTION_TEXT) // 原生会话里出现注入词形态内容也不许动
  assert.equal(ui.sessionRoleOf(NATIVE_SID), 'native', '角色判定=native')
  const before = snapshot(fx.main)
  ui.cleanSweep(fx.main)
  assertUnchanged(before)
})

test('r35 SB2: 联系人窗 sid（threadBound 真源）下正常清洗——折叠 chip 真实产生', () => {
  const { ui, setSid } = loadClient()
  setSid(CONTACT_SID)
  ui.SB.threadBound.add(CONTACT_SID)
  assert.equal(ui.sessionRoleOf(CONTACT_SID), 'contact', '角色判定=contact')
  const fx = convFixture(INJECTION_TEXT)
  ui.cleanSweep(fx.main)
  assert.ok(fx.bubble.attrs['data-a2a-cleaned'] || fx.flow.attrs['data-a2a-schedule'], '注入词行被标记（清洗在插件会话内生效）')
  const chip = ui.foldChipOf(fx.row)
  assert.ok(chip, '折叠 chip 在场')
  assert.equal(chip.className, 'a2a-fold-chip', 'chip=真实元素')
})

test('r35 SB3: rail 窗 sid（EDGE_SID 真源）下正常清洗——标记+chip 齐备', () => {
  const { ui, setSid } = loadClient()
  ui.setEdgeSidForTest(RAIL_SID)
  setSid(RAIL_SID)
  assert.equal(ui.sessionRoleOf(RAIL_SID), 'rail', '角色判定=rail')
  const fx = convFixture(INJECTION_TEXT)
  ui.cleanSweep(fx.main)
  assert.ok(fx.bubble.attrs['data-a2a-cleaned'] || fx.flow.attrs['data-a2a-schedule'], 'rail 会话清洗生效')
  assert.ok(ui.foldChipOf(fx.row), '折叠 chip 在场')
})

test('r35 SB4: sid 为空/未知时零 DOM 变更（fail-safe=不动）', () => {
  const { ui, setSid } = loadClient()
  // sid 为空
  setSid(null)
  const fx = convFixture(INJECTION_TEXT)
  assert.equal(ui.sessionRoleOf(''), 'native', '空 sid→native')
  let before = snapshot(fx.main)
  ui.cleanSweep(fx.main)
  assertUnchanged(before)
  // sid 未知（不在两类插件集内）
  setSid('session-unknown-0000')
  before = snapshot(fx.main)
  ui.cleanSweep(fx.main)
  assertUnchanged(before)
})

test('r35 SB5: 原生会话里的插件残留标记被摘除；原生自有 title 不误伤', () => {
  const { ui, setSid } = loadClient()
  setSid(NATIVE_SID)
  const fx = convFixture('普通对话内容')
  // 模拟旧拍/旧构建残留：headside/fold 标记+chip+原生 title
  fx.row.setAttribute('data-a2a-headside', 'assist')
  fx.row.setAttribute('data-a2a-foldwrap', '')
  fx.row.setAttribute('data-a2a-foldtext', '处理轨迹 1 条')
  fx.row.setAttribute('data-a2a-foldopen', '0')
  fx.row.setAttribute('title', '已折叠——点击展开/收起协议原文')
  fx.bubble.setAttribute('title', '原生自有 tooltip') // 宿主自己的 title 必须幸存
  const chip = mkEl('button')
  chip.className = 'a2a-fold-chip'
  chip.textContent = '处理轨迹 1 条'
  fx.row.appendChild(chip)
  ui.cleanSweep(fx.main)
  assert.equal(fx.row.getAttribute('data-a2a-headside'), null, 'headside 残留摘除')
  assert.equal(fx.row.getAttribute('data-a2a-foldwrap'), null, 'fold 标记摘除')
  assert.equal(fx.row.getAttribute('title'), null, 'fold 伴随 title 摘除')
  assert.equal(fx.bubble.getAttribute('title'), '原生自有 tooltip', '原生自有 title 不误伤')
  assert.equal(ui.foldChipOf(fx.row), null, '残留 chip 摘除')
  assert.equal(fx.row.children.length, 1, '仅剩原生 flowItem（零净增自有节点）')
})

test('r35 SB6: 静态格——身份门在清洗管线最前（cleanSweep 先判角色后动手）', () => {
  const gateIdx = CLIENT_SRC.indexOf("if (role === 'native') { stripForeignMarks(mainEl); return }")
  const nodesIdx = CLIENT_SRC.indexOf('const nodes = [mainEl, ...(mainEl.querySelectorAll?.(\'[data-slot="main"] *')
  assert.ok(gateIdx > 0, '身份门在锤')
  assert.ok(nodesIdx > gateIdx, '门在 nodes 遍历之前（先判定后动手）')
  assert.ok(CLIENT_SRC.includes('function sessionRoleOf'), 'sessionRoleOf 在案')
  assert.ok(CLIENT_SRC.includes('EDGE_SID && s === String(EDGE_SID)'), 'rail 真源=EDGE_SID')
  assert.ok(CLIENT_SRC.includes('SB.threadBound?.has?.(s)'), 'contact 真源=threadBound（既有 RPC 数据面，不新造）')
})
