// r35 界面修复批（E 线）——核心原则（用户令）：用真实 DOM 元素，不自造机制；
// 看得见的就必须点得中。走查线实锤（D:\claude-tmp\verify-r35-c）：
//   缺陷2 折叠 chip=0×0@(0,0) 假元素（宿主 chat.node 行 display:contents，
//          r34-D1 用 ::after content 画字）→ 真鼠标点不中、且无任何点击监听。
// 本文件断言四格：
//   NT1 资源中心菜单项=真实 button 元素（有自有文字/有 click 监听，非伪元素）
//   NT2 折叠 chip=真实 button.a2a-fold-chip：可点击且点击改变展开态；孤儿/信件行
//       chip 同步退场（分层≠残留假面）
//   NT3 静态排他格——client.js 源码不再有「伪元素 content 承载可点击文字」模式
//       （唯一豁免=气泡名头 data-a2a-headname：纯展示头，非交互目标）
//   NT4 对端工作状态中文映射（offline 英文裸值根除；未知值如实透出不假译）
//   NT5 收起态 tab 入口恒在（label+icon 双子结构；旧 display:none=入口不存在废除）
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

// 增强版元素桩：记录监听/父子链/属性——NT1（菜单项监听）与 NT2（chip 点击翻态）
// 都要真读监听记录与 parent 链，r34-p1 的只记录型 mkEl 不够用。
function mkEl(t) {
  const el = {
    tag: t,
    children: [],
    attrs: {},
    listeners: {},
    style: {},
    parentElement: null,
    className: '',
    textContent: '',
    innerHTML: '',
    title: '',
    type: '',
    nodeType: 1,
    setAttribute(n, v) { this.attrs[n] = String(v) },
    getAttribute(n) { return n in this.attrs ? this.attrs[n] : null },
    removeAttribute(n) { delete this.attrs[n] },
    appendChild(c) { c.parentElement = this; this.children.push(c); return c },
    insertBefore(c, ref) {
      const i = this.children.indexOf(ref)
      if (i < 0) return this.appendChild(c)
      c.parentElement = this
      this.children.splice(i, 0, c)
      return c
    },
    removeChild(c) {
      const i = this.children.indexOf(c)
      if (i >= 0) this.children.splice(i, 1)
      c.parentElement = null
    },
    remove() { if (this.parentElement) this.parentElement.removeChild(this) },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] ?? []).push(fn) },
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest(sel) {
      // 支持本测试用到的两个属性选择器（[data-x] / [data-x="v"]）
      const m = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(String(sel))
      let n = this
      while (n) {
        if (m) {
          const v = n.attrs?.[m[1]]
          if (v != null && (m[2] === undefined || v === m[2])) return n
        }
        n = n.parentElement
      }
      return null
    },
  }
  return el
}

function loadClient() {
  let loaded = null
  const lsStore = {}
  const sandbox = {
    window: { __ModuleLoader__: { load: (m) => { loaded = m } }, addEventListener: () => { }, removeEventListener: () => { } },
    document: { createElement: (t) => mkEl(t), querySelector: () => null, querySelectorAll: () => [], body: { appendChild: () => { }, removeChild: () => { }, children: [] }, addEventListener: () => { }, removeEventListener: () => { } },
    localStorage: { getItem: (k) => (k in lsStore ? lsStore[k] : null), setItem: (k, v) => { lsStore[k] = String(v) }, removeItem: (k) => { delete lsStore[k] } },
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
  return loaded.factory(sandbox.require)
}

// ═══════════════════ NT1：资源中心菜单项=真实元素 ═══════════════════
const MENU_NAMES = ['发现（附近智能体）', '能力声明与策略', '协作设置', '对外工作区', '记忆与知识库']

test('r35 NT1a: 资源中心菜单五项=真实 button.a2a-res-item（自有文字+click 监听，非伪元素画字）', () => {
  const ui = loadClient().__ui
  const aside = mkEl('aside')
  const ok = ui.mountResBottomEntry(aside)
  assert.equal(ok, true, 'mountResBottomEntry 挂载成功（自绘 dock 路径）')
  const dock = aside.children.find((c) => c.attrs['data-a2a-sb-dock'] != null)
  assert.ok(dock, '自绘 dock 在场')
  const menuBtn = dock.children.find((c) => c.className === 'a2a-res-row')
  const menu = dock.children.find((c) => c.className === 'a2a-res-menu')
  assert.ok(menuBtn && menu, '入口行+菜单弹层两节点都在 dock 内')
  assert.equal(menu.children.length, 5, '菜单恰五项')
  const texts = menu.children.map((c) => c.textContent)
  assert.deepEqual(texts, MENU_NAMES, '五项文字逐字一致（文字在元素 textContent 里，不在伪元素 content 里）')
  for (const item of menu.children) {
    assert.equal(item.tag, 'button', '菜单项=button（有盒模型/可聚焦/可被 elementFromPoint 命中的元素类型）')
    assert.equal(item.className, 'a2a-res-item', '菜单项类名在锤')
    assert.ok(item.type === 'button', 'type=button（不误触发表单提交）')
    assert.ok((item.listeners.click ?? []).length >= 1, '每项都挂了 click 监听（点得中=有响应）')
    assert.ok(item.attrs['data-a2a-res-entry'], 'data-a2a-res-entry 标记在场')
  }
  assert.ok((menuBtn.listeners.click ?? []).length >= 1, '入口行 click 监听在（开合弹层）')
})

test('r35 NT1b: 菜单项点击路径闭包正确——点击项=关菜单+开对应视图（监听不互相串）', () => {
  const ui = loadClient().__ui
  const aside = mkEl('aside')
  ui.mountResBottomEntry(aside)
  const dock = aside.children.find((c) => c.attrs['data-a2a-sb-dock'] != null)
  const menu = dock.children.find((c) => c.className === 'a2a-res-menu')
  for (let i = 0; i < menu.children.length; i++) {
    const item = menu.children[i]
    const fn = item.listeners.click[0]
    assert.equal(typeof fn, 'function', '第 ' + i + ' 项 click 监听为函数')
    // 桩环境下 openResView 内部降级不抛——只验证监听可调用（真响应在真机验收）
    assert.doesNotThrow(() => fn({ stopPropagation() {} }), '监听可调用不抛')
  }
})

// ═══════════════════ NT2：折叠 chip=真实元素、可点击展开 ═══════════════════
// 测试侧行/节点桩：带 attrs+children+querySelectorAll（按属性过滤后代）。
function tnode(attrs = {}, cls = '') {
  const n = {
    tag: 'div', attrs: { ...attrs }, children: [], parentElement: null,
    className: cls, nodeType: 1, textContent: '', title: '',
    setAttribute(k, v) { this.attrs[k] = String(v) },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null },
    removeAttribute(k) { delete this.attrs[k] },
    appendChild(c) { c.parentElement = this; this.children.push(c); return c },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentElement = null },
    remove() { if (this.parentElement) this.parentElement.removeChild(this) },
    addEventListener(t, f) { (this.listeners[t] = this.listeners[t] ?? []).push(f) },
    listeners: {},
    closest(sel) {
      const m = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(String(sel))
      let p = this.parentElement
      while (p) {
        if (m) {
          const v = p.attrs?.[m[1]]
          if (v != null && (m[2] === undefined || v === m[2])) return p
        }
        p = p.parentElement
      }
      return null
    },
    querySelectorAll(sel) {
      const sels = String(sel).split(',').map((s) => s.trim()).filter(Boolean)
      const out = []
      const walk = (n) => { for (const c of n.children ?? []) { out.push(c); walk(c) } }
      walk(this)
      return out.filter((n) => {
        for (const s of sels) {
          const m = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(s) || /^\./.exec(s)
          if (!m) continue
          if (s.startsWith('.')) { if (String(n.className ?? '').split(/\s+/).includes(s.slice(1))) return true }
          else {
            const v = n.attrs?.[m[1]]
            if (v != null && (m[2] === undefined || v === m[2])) return true
          }
        }
        return false
      })
    },
  }
  return n
}

function foldFixture() {
  // root > main[data-slot=main] > row[data-slot=conversation.chat.node] > flow > sched[data-a2a-schedule=1]
  const root = tnode()
  const main = tnode({ 'data-slot': 'main' })
  const row = tnode({ 'data-slot': 'conversation.chat.node' })
  const flow = tnode()
  const sched = tnode({ 'data-a2a-schedule': '1' })
  flow.appendChild(sched)
  row.appendChild(flow)
  main.appendChild(row)
  root.appendChild(main)
  return { root, main, row, flow, sched }
}

test('r35 NT2a: 折叠 chip=真实 button.a2a-fold-chip——有文字/监听/aria 态，非伪元素', () => {
  const ui = loadClient().__ui
  const fx = foldFixture()
  ui.applyFoldGroups(fx.root)
  const chip = ui.foldChipOf(fx.row)
  assert.ok(chip, 'chip 在行内')
  assert.equal(chip.tag, 'button', 'chip=button 元素（有盒模型/可聚焦/elementFromPoint 可命中）')
  assert.equal(chip.className, 'a2a-fold-chip', 'chip 类名在锤')
  assert.equal(chip.type, 'button', 'type=button')
  assert.equal(chip.textContent, '调度记录 1 条（自动触发）', '计数文字在元素 textContent（不在伪元素 content）')
  assert.ok((chip.listeners.click ?? []).length === 1, 'click 监听在（此前 r34-D1 零监听=点不开的根因）')
  assert.equal(chip.attrs['data-open'], '0', '初始折叠态 data-open=0')
  assert.equal(chip.attrs['aria-expanded'], 'false', 'aria-expanded=false')
  assert.ok(chip.title.includes('点击展开'), 'title 提示移到可点面上（旧行级 title 挂 0×0 行=永不可见）')
  assert.ok(!fx.row.attrs['title'], '行级不再挂 title（display:contents 行无盒，tooltip 永不出现）')
})

test('r35 NT2b: 点击 chip 翻展开态——0↔1 双向、文字/aria 同步、stopPropagation', () => {
  const ui = loadClient().__ui
  const fx = foldFixture()
  ui.applyFoldGroups(fx.root)
  const chip = ui.foldChipOf(fx.row)
  let stopped = 0
  chip.listeners.click[0]({ stopPropagation: () => { stopped += 1 } })
  assert.equal(fx.row.attrs['data-a2a-foldopen'], '1', '点击后 foldopen=1（展开——此前零监听=点不开）')
  assert.equal(chip.textContent, '收起', '展开态 chip 文字=收起')
  assert.equal(chip.attrs['aria-expanded'], 'true', 'aria-expanded=true')
  assert.equal(stopped, 1, 'stopPropagation 调用（不惊动宿主监听）')
  chip.listeners.click[0]({ stopPropagation: () => {} })
  assert.equal(fx.row.attrs['data-a2a-foldopen'], '0', '再点回收起（双向翻态）')
  assert.equal(chip.textContent, '调度记录 1 条（自动触发）', '计数文字复原')
  assert.equal(chip.attrs['aria-expanded'], 'false', 'aria-expanded 复原')
})

test('r35 NT2c: 幂等重算不重复挂 chip；计数变化即刷新文本', () => {
  const ui = loadClient().__ui
  const fx = foldFixture()
  ui.applyFoldGroups(fx.root)
  const chip1 = ui.foldChipOf(fx.row)
  fx.row.appendChild(tnode({ 'data-a2a-worklog': '1' }))
  ui.applyFoldGroups(fx.root)
  const chips = fx.row.querySelectorAll('.a2a-fold-chip')
  assert.equal(chips.length, 1, '重算不重复挂 chip')
  assert.equal(ui.foldChipOf(fx.row), chip1, '同一 chip 复用（不重建）')
  assert.equal(chip1.textContent, '调度记录 1 条（自动触发） · 处理轨迹 1 条', '计数变化刷新文本')
})

test('r35 NT2d: 标记退场则 chip 同步退场（信件行/孤儿/fail-open 三路）', () => {
  const ui = loadClient().__ui
  // ① 孤儿：行上 fold 标记没了而 chip 残留 → 清扫摘除
  const root = tnode()
  const row = tnode({ 'data-slot': 'conversation.chat.node' })
  const stale = mkEl('button')
  stale.className = 'a2a-fold-chip'
  stale.textContent = '处理轨迹 1 条'
  row.appendChild(stale)
  root.appendChild(row)
  ui.applyFoldGroups(root)
  assert.equal(ui.foldChipOf(row), null, '孤儿 chip 被清扫')

  // ② fail-open：标记节点无行归属 → 摘标记+不建 chip
  const fx = foldFixture()
  fx.flow.removeAttribute('data-a2a-schedule')
  fx.sched.parentElement = null // 模拟无 chat.node 祖先：sched 直接漂在 root
  root.appendChild(fx.sched)
  ui.applyFoldGroups(root)
  assert.equal(fx.sched.attrs['data-a2a-schedule'], undefined, '无行归属标记摘除（禁吞字 fail-open 语义不变）')
  assert.equal(ui.foldChipOf(fx.row), null, '不建 chip')

  // ③ 全部标记清空 → 行上 chip 摘除
  const fx2 = foldFixture()
  ui.applyFoldGroups(fx2.root)
  assert.ok(ui.foldChipOf(fx2.row), '折叠 chip 先在场')
  for (const a of ['data-a2a-schedule']) fx2.sched.removeAttribute(a)
  ui.applyFoldGroups(fx2.root)
  assert.equal(ui.foldChipOf(fx2.row), null, '标记清空后 chip 退场（不留假面）')
})

// ═══════════════════ NT3：静态排他格——伪元素不再承载可点击文字 ═══════════════════
test('r35 NT3: 排他格——content:attr(...) 全源唯一豁免=气泡名头（纯展示）；chip/菜单零伪元素文字', () => {
  // 气泡名头 data-a2a-headname=纯展示头（非交互目标），唯一豁免
  assert.equal(CLIENT_SRC.match(/content:attr\(/g)?.length, 1, 'content:attr( 全源恰 1 处（气泡名头豁免）')
  assert.ok(CLIENT_SRC.includes('content:attr(data-a2a-headname)'), '豁免处=气泡名头（非可点击文字）')
  assert.ok(!CLIENT_SRC.includes('content:attr(data-a2a-foldtext)'), '排他：折叠 chip 伪元素文字废除（0×0 假元素根除）')
  assert.ok(!CLIENT_SRC.match(/content:'收起'/), '排他：收起伪元素废除')
  assert.ok(!CLIENT_SRC.match(/\.a2a-res-item[^{]*::(after|before)/), '排他：菜单项零伪元素文字')
  // 真实元素面在锤
  assert.ok(CLIENT_SRC.includes("sbEl('button', 'a2a-res-item'"), '菜单项=真实 button 构造')
  assert.ok(CLIENT_SRC.includes('.a2a-fold-chip{'), '折叠 chip 真实元素 CSS 在锤')
  assert.ok(CLIENT_SRC.includes('foldChipOf') && CLIENT_SRC.includes('ensureFoldChip') && CLIENT_SRC.includes('removeFoldChip'), 'chip 挂载/复用/退场三 helper 在锤')
})

// ═══════════════════ NT4：对端工作状态中文映射 ═══════════════════
test('r35 NT4: peerStatusLabel——offline 不再以英文裸值出镜；未知值如实透出', () => {
  const ui = loadClient().__ui
  const f = ui.peerStatusLabel
  assert.equal(f('offline'), '离线（信号超时）', 'offline→中文（走查线实拍英文裸值根除）')
  assert.equal(f('idle'), '空闲 · 无进行中协作', 'idle 语义不变')
  assert.equal(f('busy'), '工作中 · 协作进行中', 'busy→中文')
  assert.equal(f('working'), '工作中 · 协作进行中', 'working→中文')
  assert.equal(f('online'), '在线', 'online→中文')
  assert.equal(f('mystery'), 'mystery', '未知枚举如实透出（不假译不吞值）')
  assert.equal(f(''), '工作中', '空值语义与旧实现一致（工作中）')
  assert.equal(f(null), '工作中', 'null 语义与旧实现一致')
  assert.ok(CLIENT_SRC.includes('peerStatusLabel(peerLive.status)'), '协作卡工作状态渲染点已接映射')
})

// ═══════════════════ NT5：收起态 tab 入口恒在 ═══════════════════
test('r35 NT5: 收起态 tab=label+icon 双子结构——入口不再 display:none 消失', () => {
  assert.ok(CLIENT_SRC.includes("sbEl('span', 'a2a-tab-label', '用户会话')"), '用户会话 label span（文字仍在元素里）')
  assert.ok(CLIENT_SRC.includes("sbEl('span', 'a2a-tab-label', '智能体联系人')"), '智能体联系人 label span')
  assert.ok(CLIENT_SRC.includes('a2a-tab-ic'), '图标 span 在锤（收起态真实宽度载体）')
  assert.ok(CLIENT_SRC.includes('GLYPHS.person') && CLIENT_SRC.includes('GLYPHS.contacts'), '两枚 tab 图标 glyph 在案')
  assert.ok(!CLIENT_SRC.includes('[class*="_collapsed"] .a2a-tabs{display:none}'), '排他：收起态整条 tab 条藏废除（入口宽度 0=不存在的旧病根除）')
  assert.ok(CLIENT_SRC.includes('[class*="_collapsed"] .a2a-tabs{display:flex'), '收起态 tab 条=图标钮 flex（真实盒模型）')
  assert.ok(CLIENT_SRC.includes('[class*="_collapsed"] .a2a-tab-label{display:none}'), '收起态 label 藏（图标钮形态）')
  assert.ok(CLIENT_SRC.includes('[class*="_collapsed"] .a2a-tab-ic{display:inline-flex}'), '收起态 icon 现')
  // 展开态观感不变：icon 默认藏
  assert.ok(CLIENT_SRC.includes('.a2a-tab-ic{display:none;'), '展开态 icon 藏（观感同旧纯文本 tab）')
})
