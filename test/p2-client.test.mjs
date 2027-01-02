// Rev.3 净室重建客户端结构回归（specs/002-2-edge-collab-impl UI 净室轮）：
//   C1  dirPairOf 方向映射：我方侧=displayName（缺省 对外智能体），信封 from 字面量
//       不透出（D4 联动语义不变）；
//   C2  Bubble（Rev.2.5i chat 流）：out/in 对齐类 + meta 行（方向/投递/时间），
//       正文经 renderBody 上屏；无信封版式元素（禁 .a2a-who/.a2a-subj 回潮）；
//   C3  联系人面板注册面：CONTACT_TAB id/kind 常量与打开函数存在（原生 tab
//       注册路径的静态契约；DOM 行为走真浏览器验收）；
//   C4  选中态 store：chooseThread 三字段落地、threadClear 清零（Rev.2.5e 禁
//       陈旧残留的数据面）；切 user tab → threadClear 联动；
//   C5  净室约束静态面：GLYPHS 真件 svg 在案（folder/arrow/accountDots）、
//       SB 无 slotWrap/hideObs 字段（B/C 手法废弃的可执行证据）。
// 沿用 vm 工厂加载（桩 React createElement 返回可遍历元素树）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import { installHomeIsolation } from './_home-isolation.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
installHomeIsolation()

function loadClient() {
  let loaded = null
  const sandbox = {
    window: {
      __ModuleLoader__: { load: (m) => { loaded = m } },
      addEventListener: () => { },
      removeEventListener: () => { },
    },
    document: {
      querySelector: () => null,
      body: { appendChild: () => { }, removeChild: () => { } },
      addEventListener: () => { },
      removeEventListener: () => { },
    },
    require: (name) => {
      if (name === 'react') return { createElement: (t, p, ...c) => ({ t, p, c: c.flat() }) }
      if (name === 'react-dom/client') return { createRoot: () => ({ render: () => { } }) }
      throw new Error('unexpected require: ' + name)
    },
    Symbol, Object, Array, JSON, Math, Date, Promise, console, Error, String, Number, Boolean, RegExp, Map, Set,
    setTimeout, clearTimeout, setInterval, clearInterval,
  }
  vm.runInNewContext(SRC, sandbox, { filename: 'client.js' })
  assert.ok(loaded, 'loader.load 未被调用')
  return loaded.factory(sandbox.require)
}

const walk = (el, visit) => {
  if (!el || typeof el !== 'object') return
  if (el.t !== undefined || el.p !== undefined) visit(el)
  for (const c of (el.c ?? [])) walk(c, visit)
}
const textsOf = (el) => {
  const out = []
  const rec = (n) => {
    if (n == null) return
    if (typeof n === 'string' || typeof n === 'number') { out.push(String(n)); return }
    if (Array.isArray(n)) { n.forEach(rec); return }
    if (typeof n === 'object') (n.c ?? []).forEach(rec)
  }
  rec(el)
  return out
}

test('C1: dirPairOf——我方侧=D4 displayName（缺省 对外智能体）/ 出站 to=联系人名 / from 缺失按方向回退', () => {
  const { dirPairOf } = loadClient().__ui
  const self = 'SELF123'
  const peer = 'PEER456'
  // 入站：to=我方沙箱 → to 侧=我方显示名（信封 from=B 保留为对端名）
  const inMsg = { from: 'B', fromDeviceId: peer, to: 'sandbox:' + self, toDeviceId: self }
  const inDir = dirPairOf(inMsg, self, '小北')
  assert.equal(inDir.from, 'B')
  assert.equal(inDir.to, '对外智能体')
  // 出站：我方侧一律 config displayName（from=selfName 字面量不透出）
  const outMsg = { from: 'A', fromDeviceId: self, to: 'sandbox:' + peer, toDeviceId: peer }
  const outDir = dirPairOf(outMsg, self, '小北')
  assert.equal(outDir.from, '对外智能体')
  assert.equal(outDir.to, '小北')
  // from 缺失：按 fromDeviceId 方向回退（出站=我方显示名）
  const noFrom = { fromDeviceId: self, toDeviceId: peer }
  assert.equal(dirPairOf(noFrom, self, '小北').from, '对外智能体')
  // contactTitle 缺失 → 对端兜底（裸 id 不上屏）
  assert.equal(dirPairOf(outMsg, self, null).to, '对端')
})

test('C2: Bubble——native chat 几何（Rev.2.5k：本侧右/对端左 mrow 类 + 气泡色类 + meta 行；禁邮件版式回潮）', () => {
  const { Bubble } = loadClient().__ui
  const sent = Bubble({
    m: { id: 'm1', box: 'SENT', body: '结果：137×42=5754', ts: '2026-12-28T09:30:00Z' },
    dir: { from: '对外智能体', to: '小北' },
    delivery: 'read',
  })
  let rowCls = null
  let bubbleCls = null
  walk(sent, (e) => {
    const cn = e.p && typeof e.p.className === 'string' ? e.p.className : ''
    if (cn.includes('a2a-mrow')) rowCls = cn
    if (cn.includes('a2a-bubble')) bubbleCls = cn
  })
  assert.ok(rowCls?.includes('a2a-mrow-self'), '出站=mrow-self（右侧气泡行）')
  assert.ok(bubbleCls?.includes('a2a-bubble') && !bubbleCls.includes('a2a-bubble-peer'), '出站气泡=specific-bubble 主色（无 peer 修饰类）')
  const txt = textsOf(sent).join(' ')
  assert.match(txt, /5754/, '正文上屏')
  assert.match(txt, /对外智能体 → 小北/, '方向进 meta 行')
  assert.match(txt, /已读/, '投递状态进 meta 行')
  assert.ok(!txt.includes('对 小北 可见'), '信封可见范围文案（邮件版式）不再出现')
  assert.ok(!rowCls.includes('a2a-brow'), '旧 a2a-brow 全宽行类不回潮（Rev.2.5k 打回项）')
  // 对端镜像：入站=mrow-peer + peer 气泡类
  const recv = Bubble({
    m: { id: 'm2', box: 'UNREAD', body: '反转结果', ts: '2026-12-28T09:32:00Z' },
    dir: { from: '小北', to: '对外智能体' },
  })
  let rRow = null
  let rBubble = null
  walk(recv, (e) => {
    const cn = e.p && typeof e.p.className === 'string' ? e.p.className : ''
    if (cn.includes('a2a-mrow')) rRow = cn
    if (cn.includes('a2a-bubble')) rBubble = cn
  })
  assert.ok(rRow?.includes('a2a-mrow-peer'), '入站=mrow-peer（左侧气泡行）')
  assert.ok(rBubble?.includes('a2a-bubble-peer'), '入站气泡=peer 灰底类')
})

test('C6: ThreadComposer——原生 uV2eYG 结构照搬 + 发送钮 disabled↔enabled + Enter 语义（Rev.2.5k）', () => {
  const { ThreadComposer, CP_GLYPHS } = loadClient().__ui
  assert.ok(CP_GLYPHS.send.includes('M8.3125'), '发送钮=原生上箭头真件 path')
  assert.ok(CP_GLYPHS.whale.includes('_7KE1Ra_triggerIcon'), '模型图标=原生 whale 真件（带原生 class）')
  assert.ok(CP_GLYPHS.plus.includes('M8 2V14'), '＋钮=原生加号真件')
  assert.ok(CP_GLYPHS.chevron.includes('_7KE1Ra_chevron'), 'chevron=原生真件（带原生 class）')
  const base = { sandboxId: 'PEER456', threadKey: 't-1', sending: false, sendErr: null }
  // 空草稿 → 发送钮 disabled
  const empty = ThreadComposer({ ...base, draft: '', setDraft: () => { }, sendDraft: async () => { } })
  let sendBtn = null
  walk(empty, (e) => { if (e.p && typeof e.p['data-a2a-cp-send'] !== 'undefined') sendBtn = e.p })
  assert.ok(sendBtn, '发送钮在案（data-a2a-cp-send）')
  assert.equal(sendBtn.disabled, true, '空草稿=发送钮 disabled（与原生一致）')
  // 有草稿 → enabled
  const typed = ThreadComposer({ ...base, draft: '把结果回传', setDraft: () => { }, sendDraft: async () => { } })
  let sendBtn2 = null
  walk(typed, (e) => { if (e.p && typeof e.p['data-a2a-cp-send'] !== 'undefined') sendBtn2 = e.p })
  assert.equal(sendBtn2.disabled, false, '有草稿=发送钮 enabled')
  // 结构：原生 composer class 链 + 输入框占位=原生文案（placeholder 在 props）
  let ph = null
  walk(empty, (e) => { if (e.p && typeof e.p['data-a2a-cp-input'] !== 'undefined') ph = e.p.placeholder })
  assert.match(String(ph), /发消息或创建任务/, 'placeholder=原生文案')
  let hasNativeCard = false
  let hasModelTrigger = false
  walk(empty, (e) => {
    const cn = e.p && typeof e.p.className === 'string' ? e.p.className : ''
    if (cn.includes('uV2eYG_card')) hasNativeCard = true
    if (cn.includes('_7KE1Ra_trigger')) hasModelTrigger = true
  })
  assert.ok(hasNativeCard, '原生 uV2eYG_card 在案')
  assert.ok(hasModelTrigger, '原生 _7KE1Ra_trigger 模型行在案')
  // 发送失败 → 错误占位（禁静默）
  const failed = ThreadComposer({ ...base, draft: 'x', setDraft: () => { }, sendDraft: async () => { }, sendErr: 'local write failed: enoent' })
  assert.match(textsOf(failed).join(' '), /发送失败：local write failed/, '发送失败显因（禁静默降级）')
})

test('C3: 联系人面板注册面——CONTACT_TAB id/kind 与打开函数存在（原生 tab 静态契约）', () => {
  const ui = loadClient().__ui
  assert.equal(ui.CONTACT_TAB_ID, '@local/dsh-edge-collab/contact')
  assert.equal(ui.CONTACT_TAB_KIND, 'a2aContact')
  assert.equal(typeof ui.openContactPanel, 'function')
})

test('C4: 选中态 store——chooseThread 落地三字段 / threadClear 清零（禁陈旧残留）', () => {
  const { chooseThread, threadClear, THREAD } = loadClient().__ui
  chooseThread({ deviceId: 'PEER456', threadKey: 't-9', displayName: '小北', subject: '基准任务' })
  assert.equal(THREAD.deviceId, 'PEER456')
  assert.equal(THREAD.threadKey, 't-9')
  assert.equal(THREAD.displayName, '小北')
  assert.equal(THREAD.subject, '基准任务')
  threadClear()
  assert.equal(THREAD.deviceId, null)
  assert.equal(THREAD.threadKey, null)
  assert.equal(THREAD.displayName, null)
  assert.equal(THREAD.subject, null)
})

test('C5: 净室约束静态面——真件 glyph 在案；SB 无原生触碰字段', () => {
  const { GLYPHS, SB } = loadClient().__ui
  for (const k of ['accountDots', 'folder', 'arrow']) {
    assert.ok(GLYPHS[k]?.includes('<svg'), 'GLYPHS.' + k + ' 为真件 svg')
  }
  assert.ok(GLYPHS.arrow.includes('YDXeBa_arrow'), 'arrow glyph 携带原生箭头 class')
  assert.ok(!('slotWrap' in SB), 'SB.slotWrap 字段已废弃（B 手法证据）')
  assert.ok(!('hideObs' in SB), 'SB.hideObs 字段已废弃（C 手法证据）')
})

// C8 用富桩：真 listener 注册表 + 可创建元素 + main 列量测矩形（驱动 openCenterView 走真实挂载路径）
function loadClientWithDom(opts = {}) {
  let loaded = null
  const lsStore = { _m: {}, getItem(k) { return k in this._m ? this._m[k] : null }, setItem(k, v) { this._m[k] = String(v) }, removeItem(k) { delete this._m[k] } }
  const mkEl = (tag) => {
    const cls = new Set()
    const el = {
      tag, textContent: '', style: { display: '', setProperty(k, v) { this[k] = v } }, attrs: {}, children: [], connected: true, _ev: {},
      get isConnected() { return this.connected },
      get className() { return [...cls].join(' ') },
      set className(v) { cls.clear(); for (const t of String(v).split(/\s+/)) if (t) cls.add(t) },
      classList: {
        add: (c) => cls.add(c),
        remove: (c) => cls.delete(c),
        contains: (c) => cls.has(c),
        toggle: (c, f) => { const on = f === undefined ? !cls.has(c) : Boolean(f); if (on) cls.add(c); else cls.delete(c); return on },
      },
      setAttribute(k, v) { this.attrs[k] = v },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null },
      get previousElementSibling() { return this.parent ? this.parent.children[this.parent.children.indexOf(this) - 1] ?? null : null }, // R10 入口重挂幂等判定
      insertBefore(node, ref) { if (ref === node) return node; if (node.parent && node.parent.children) { const oi = node.parent.children.indexOf(node); if (oi >= 0) node.parent.children.splice(oi, 1); } const i = this.children.indexOf(ref); this.children.splice(i < 0 ? this.children.length : i, 0, node); node.parent = this; return node }, // R10（ref===node 时 no-op=真实 DOM 语义；移动已有节点先摘除）
      hasAttribute(k) { return k in this.attrs },
      removeAttribute(k) { delete this.attrs[k] },
      addEventListener(t, fn) { (this._ev[t] ||= []).push(fn) },
      click() { for (const f of (this._ev.click ?? [])) f() },
      querySelector(sel) {
        const s = String(sel)
        if (s.startsWith(':scope > [data-a2a-edge-badge]')) return this.children.find((c) => 'data-a2a-edge-badge' in c.attrs) ?? null
        if (s.startsWith(':scope > button.hHd-Xa_panelRow, :scope > span')) { // R10 入口挂载锚点=nav 首个子行
          return this.children.find((c) => c.tag === 'button' || c.tag === 'span') ?? null
        }
        if (s.startsWith('[data-row-key=')) {
          const key = s.slice('[data-row-key='.length).replace(/"|\]|\\/g, '')
          const walk = (n) => {
            if (n.attrs?.['data-row-key'] === key) return n
            for (const c of (n.children ?? [])) { const f = walk(c); if (f) return f }
            return null
          }
          return docRows.map(walk).find(Boolean) ?? null
        }
        return null
      },
      querySelectorAll(sel) {
        const s = String(sel)
        if (s.includes('[data-row-key]')) return this.children.filter((c) => 'data-row-key' in c.attrs)
        if (s.startsWith(':scope > [data-a2a-edge-entry]')) return this.children.filter((c) => 'data-a2a-edge-entry' in c.attrs) // R13 幻影清扫
        if (s.startsWith(':scope > button')) return this.children.filter((c) => c.tag === 'button') // R13 多标记认领
        return []
      },
      remove() { if (this.parent) { const i = this.parent.children.indexOf(this); if (i >= 0) this.parent.children.splice(i, 1); } this.connected = false; this.parent = null }, // R13 清扫删除（真实 DOM 语义）
      replaceChildren(...nodes) { for (const c of this.children) { c.connected = false; c.parent = null; } const flat = nodes.flatMap((n) => (n.tag === '#frag' ? n.children : [n])); for (const c of flat) c.parent = this; this.children = flat },
      closest(sel) {
        const s = String(sel)
        let n = this
        while (n) {
          if (s.startsWith('[data-row-key')) {
            const m = s.match(/data-row-key\^?="([^"]*)"/)
            const k = n.attrs?.['data-row-key'] ?? ''
            if (m && (m[1] ? k.startsWith(m[1]) : k !== undefined)) return n
          }
          n = n.parent
        }
        return null
      },
      appendChild(c) { this.children.push(c); c.parent = this; return c },
      
    }
    return el
  }
  const bodyKids = []
  // 宿主导航行注册表（C15 无线电矩阵用）：querySelectorAll 按 class token 惰性匹配
  const docRows = []
  let documentTitle = ''
  const body = {
    appendChild: (c) => { bodyKids.push(c); return c },
    removeChild: () => { },
    classList: { _s: new Set(), add(c) { this._s.add(c) }, remove(c) { this._s.delete(c) }, contains(c) { return this._s.has(c) } },
  }
  const kd = { capture: [], bubble: [], click: [] }
  const intervals = []
  // 中区主列 stub：edgeEntrySync 头部 chip 回落只读 [data-slot="main"] 首屏文本
  const mainStub = { innerText: '', textContent: '', parentElement: { getBoundingClientRect: () => ({ top: 0, left: 0, width: 800, height: 600 }) } }
  // React hooks 桩（ResViewHost 挂载/卸载生命周期测试）：useEffect 立即执行并记录 cleanup
  const effectCleanups = []
  const reactStub = {
    createElement: (t, p, ...c) => ({ t, p, c: c.flat() }),
    useRef: (v) => ({ current: v }),
    useReducer: (red, init) => [init, (a) => a], // ResViewHost resTick（订阅通知只验证副作用，不真重渲）
    useEffect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') effectCleanups.push(cleanup) },
  }
  const sandbox = {
    window: {
      __ModuleLoader__: { load: (m) => { loaded = m } },
      addEventListener: () => { },
      removeEventListener: () => { },
    },
    document: {
      createElement: (t) => mkEl(t),
      createDocumentFragment: () => mkEl('#frag'),
      querySelectorAll: (sel) => {
        const s = String(sel)
        if (s === '[data-row-key]') {
          const walk = (n, out) => { if ('data-row-key' in n.attrs) out.push(n); for (const c of (n.children ?? [])) walk(c, out); return out }
          return docRows.reduce((out, r) => walk(r, out), [])
        }
        // r19 多版本结构探测选择器（class 后缀/包含 + nav + aria-current）
        if (s === '[class*="_panelList"]') return docRows.filter((r) => String(r.className).split(/\s+/).some((t) => t.includes('_panelList')))
        if (s === '[class*="_panelActive"]') return docRows.filter((r) => String(r.className).split(/\s+/).some((t) => t.includes('_panelActive')))
        if (s === 'nav') return docRows.filter((r) => String(r.tag ?? '').toLowerCase() === 'nav')
        if (s === 'button[aria-current="page"]') return docRows.filter((r) => r.tag === 'button' && r.attrs?.['aria-current'] === 'page')
        if (s === '[data-a2a-edge-entry]') return docRows.find((r) => 'data-a2a-edge-entry' in r.attrs) ? [docRows.find((r) => 'data-a2a-edge-entry' in r.attrs)] : []
        const toks = s.split(/[,\s.]+/).filter(Boolean) // '.a.b' 复合选择器按 . 拆
        return docRows.filter((r) => toks.every((t) => String(r.className).split(/\s+/).includes(t)))
      },
      querySelector: (sel) => {
        const s = String(sel)
        if (s === '[data-slot="main"]') return mainStub
        if (s.includes('hHd-Xa_panelActive') || s.includes('aria-current="page"')) { // R13-A3 宿主激活面板行识别
          return docRows.find((r) => {
            if (r.tag !== 'button') return false
            const toks = String(r.className).split(/\s+/)
            if (!toks.includes('hHd-Xa_panelRow')) return false
            return toks.includes('hHd-Xa_panelActive') || r.attrs?.['aria-current'] === 'page'
          }) ?? null
        }
        if (s.startsWith('[data-a2a-edge-entry]')) return docRows.find((r) => 'data-a2a-edge-entry' in r.attrs) ?? null
        if (s === 'nav.hHd-Xa_panelList') return docRows.find((r) => r.attrs['data-a2a-nav'] === '1') ?? null // R10 入口挂载路径
        if (s.startsWith('[data-row-key=')) {
          const key = s.slice('[data-row-key='.length).replace(/"|\]|\\/g, '')
          const walk = (n) => {
            if (n.attrs?.['data-row-key'] === key) return n
            for (const c of (n.children ?? [])) { const f = walk(c); if (f) return f }
            return null
          }
          return docRows.map(walk).find(Boolean) ?? null
        }
        return null
      },
      body,
      get title() { return documentTitle },
      set title(v) { documentTitle = String(v) },
      localStorage: lsStore,
      addEventListener: (t, fn, o) => {
        if (t === 'keydown') (o === true ? kd.capture : kd.bubble).push(fn)
        if (t === 'click') kd.click.push(fn)
      },
      removeEventListener: (t, fn, o) => {
        if (t === 'keydown') {
          const arr = o === true ? kd.capture : kd.bubble
          const i = arr.indexOf(fn)
          if (i >= 0) arr.splice(i, 1)
        }
        if (t === 'click') {
          const i = kd.click.indexOf(fn)
          if (i >= 0) kd.click.splice(i, 1)
        }
      },
    },
    require: (name) => {
      if (name === 'react') return reactStub
      if (name === 'react-dom/client') return { createRoot: () => ({ render: () => { } }) }
      throw new Error('unexpected require: ' + name)
    },
    Symbol, Object, Array, JSON, Math, Date, Promise, console: opts.console ?? console, Error, String, Number, Boolean, RegExp, Map, Set,
    location: opts.location ?? { search: '' },
    setTimeout, clearTimeout,
    setInterval: (fn, ms, ...args) => { const h = setInterval(fn, ms, ...args); intervals.push({ fn, ms, handle: h }); return h },
    clearInterval,
    MutationObserver: class { constructor(cb) { this.cb = cb } observe() { } disconnect() { } takeRecords() { return [] } },
    localStorage: lsStore,
  }
  vm.runInNewContext(SRC, sandbox, { filename: 'client.js' })
  assert.ok(loaded, 'loader.load 未被调用')
  // 捕获相位先跑、stopPropagation 后的相位全跳——按真实 DOM 传播顺序模拟
  const fire = (init) => {
    const ev = { key: init.key, isComposing: Boolean(init.isComposing), stopped: false, stopPropagation() { this.stopped = true } }
    for (const fn of [...kd.capture]) { if (ev.stopped) break; fn(ev) }
    if (!ev.stopped) for (const fn of [...kd.bubble]) { if (ev.stopped) break; fn(ev) }
    return ev
  }
  const mvHost = () => bodyKids.filter((c) => 'data-a2a-center-view' in (c.attrs ?? {}) && c.attrs['data-open'] === '1').pop() ?? null
  const mod = loaded.factory(sandbox.require)
  return { ui: mod.__ui, conn: mod.__conn, kd, fire, mvHost, bodyKids, body, mkEl, docRows, ls: lsStore, intervals, location: sandbox.location, win: sandbox.window, getTitle: () => documentTitle, setTitle: (v) => { documentTitle = String(v) }, mainStub, effectCleanups }
}


// ── 收敛单 2026-12-29（原生机制 + 插件增量）────────────────────────────
// 中区覆盖层/语境状态机/出口钩/哨兵/boot 恢复全废（死刑清单已执行）。
// 入口=宿主原生 pinned 会话行；本组断言 = 收敛后插件侧数据面与只读派生。
test('R1: 启动锚定——ensureEdgePinned 缓存 sid + 幂等 pinSession（重复 ensure 不重复 pin）', async () => {
  const { ui } = loadClientWithDom()
  const pins = []
  ui.setEdgePinSvc((sid) => { pins.push(sid) })
  const call = (m) => Promise.resolve(m === 'edgeSession' ? { sessionId: 'S-E', workspaceId: null } : null)
  ui.ensureEdgePinned(call)
  await new Promise((r) => setTimeout(r, 30))
  assert.deepEqual(pins, ['S-E'], '首锚定：pinSession 以钉存 sid 调用一次')
  assert.equal(ui.EDGE_SID, 'S-E', 'EDGE_SID=数据缓存落位')
  ui.ensureEdgePinned(call)
  await new Promise((r) => setTimeout(r, 30))
  assert.deepEqual(pins, ['S-E'], '幂等：同 sid 二次 ensure 零重复 pin')
})

test('R2: tab 三态（回炉）——①点 tab=该 tab 亮；②点 pinned 行=进对外语境双 tab 熄（裁定 #5）；③再点 tab=亮回归；boot 语境=熄', async () => {
  const { ui, ls, mkEl, kd } = loadClientWithDom()
  const tU = mkEl('button'); const tA = mkEl('button')
  ui.SB.tabUser = tU; ui.SB.tabAgent = tA
  // 状态①：点智能体会话 tab → 该 tab 亮（EDGE_SID 未锚定也亮——修复「切 tab 全不高亮」回归）
  ui.sbSetTab('agent')
  assert.equal(tA.attrs['data-active'], '1', '①点 tab：agent 亮')
  assert.equal(tU.attrs['data-active'], '0', '①点 tab：user 熄')
  // 锚定 + 模拟点 pinned 行（捕获钩）→ 双 tab 熄（裁定 #5）
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-E' }))
  ui.setEdgePinSvc(() => {})
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  ui.pinClickHookArm()
  const hook = kd.click.at(-1)
  hook({ target: { closest: (s) => (s.includes('session:S-EDGE') ? { sel: s } : null) } })
  assert.equal(tU.attrs['data-active'], '0', '②点对外行：user 熄')
  assert.equal(tA.attrs['data-active'], '0', '②点对外行：agent 熄（裁定 #5）')
  // 状态③：再点 user tab → 亮回归（浏览列表不被对外语境压死）
  ui.sbSetTab('user')
  assert.equal(tU.attrs['data-active'], '1', '③浏览列表：user 亮（切 tab 高亮回归）')
  assert.equal(tA.attrs['data-active'], '0', '③浏览列表：agent 熄（单亮语义）')
})

test('R3: 右栏开合单判定——edge 当前→工作台 / 联系人选中→联系人面板 / 其余→全关；泵=零写状态', async () => {
  const { ui, ls } = loadClientWithDom()
  const opened = []; let closedCount = 0
  ui.setRightSvc({ openTab: (kind) => opened.push(kind), closeIn: () => { closedCount += 1; return true }, mounted: { getSnapshot: () => 'sess' }, openTabs: { getSnapshot: () => [{ sessionId: 'sess', kind: 'a2aEdge', tabId: 1 }] } })
  ui.RP.ready = true
  ui.setEdgePinSvc(() => {})
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-E' }))
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  ui.rpSync()
  assert.ok(opened.includes('a2aEdge'), '对外会话当前 → 工作台 tab')
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'other' }))
  ui.chooseThread({ deviceId: 'P1', threadKey: 't1', displayName: '小北', subject: 's' })
  assert.ok(opened.includes('a2aContact'), '联系人选中 → 联系人面板 tab')
  ui.threadClear()
  assert.ok(closedCount >= 1, '无选中 → 我方 tab 全关（rpCloseAll）')
})

test('R4: registry 派生——edgeWorkspaceId 改读宿主 workspace 快照（账本死键废除）', async () => {
  const { ui } = loadClientWithDom()
  ui.setUiWorkspaceSvc({ workspaces: { list: { getSnapshot: () => ({ items: [
    { workspaceId: 'WS-1', sessionIds: ['S-E'] },
    { workspaceId: 'WS-2', sessionIds: ['other'] },
  ] }) } } })
  ui.setEdgePinSvc(() => {})
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  ui.deriveEdgeWorkspaceId()
  assert.equal(ui.OUR.edgeWorkspaceId, 'WS-1', 'workspaceId=registry row 派生（sessionIds 含钉存 sid）')
})

test('R5: D2 徽标——入口合成行只读装饰注入（计数/隐藏随 LIVE.approvals；P0 裁定 badge 挂本行）', async () => {
  const { ui, conn, docRows, mkEl } = loadClientWithDom()
  const row = mkEl('button')
  row.setAttribute('data-a2a-edge-entry', '')
  docRows.push(row)
  ui.setEdgePinSvc(() => {})
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  conn.LIVE.approvals = { badge: 3 }
  ui.sbUpdatePinBadge()
  let b = row.children.find((c) => 'data-a2a-edge-badge' in c.attrs)
  assert.ok(b, '徽标 span 补挂到入口行（单一徽标面，树行不重复）')
  assert.equal(b.textContent, '3', '待办数口径=LIVE.approvals.badge')
  assert.equal(b.style.display, '', '有待办 → 可见')
  conn.LIVE.approvals = { badge: 0 }
  ui.sbUpdatePinBadge()
  assert.equal(b.style.display, 'none', '零待办 → 隐藏')
  conn.LIVE.approvals = { badge: 120 }
  ui.sbUpdatePinBadge()
  assert.equal(b.textContent, '99+', '99+ 封顶口径不变')
})

test('R10: 入口合成行（插件按钮上方常驻入口）——挂载位置、点击=openSession、active=只读派生、重挂幂等', async () => {
  const { ui, ls, docRows, mkEl, setTitle, body, mainStub } = loadClientWithDom()
  // 宿主 nav 结构 stub：NAV.hHd-Xa_panelList > button.hHd-Xa_panelRow(插件)
  const nav = mkEl('nav'); nav.setAttribute('data-a2a-nav', '1')
  const pluginBtn = mkEl('button'); nav.appendChild(pluginBtn)
  docRows.push(nav, pluginBtn)
  const opened = []
  ui.setUiWorkspaceSvc({ openSession: (sid) => { opened.push(sid) } })
  ui.setEdgePinSvc(() => {})
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  ui.edgeEntryMount()
  const row = nav.children[0]
  assert.ok(row && row.attrs['data-a2a-edge-entry'] !== undefined, '入口行插在 nav 首行（插件按钮上方）')
  assert.equal(row.tagName ?? row.tag, 'button', '行=button（宿主 nav 行同族）')
  // 重挂幂等：再 mount 不插第二行、位置不漂移
  ui.edgeEntryMount()
  assert.equal(nav.children.length, 2, '幂等：第二次 mount 零新增行')
  assert.equal(nav.children[0], row, '位置不漂移（仍在插件按钮上方）')
  // 点击=openSession(钉存 sid)——原生导航
  row.click()
  assert.deepEqual(opened, ['S-E'], '点击=uiWorkspace.openSession(EDGE_SID)')
  // active=只读派生：中区==sid → 亮（class+aria-current+data 三重落名，F1 可观测）
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-E' }))
  ui.edgeEntrySync()
  assert.equal(row.attrs['data-a2a-entry-active'], '1', '中区=钉存 sid → 本行亮')
  assert.ok(String(row.className).includes('a2a-entry-active'), '亮态 class 落名（真 DOM 可见）')
  assert.equal(row.attrs['aria-current'], 'true', '亮态 aria-current（可观测）')
  // r12 G2-N：入口 active 只认当前会话 sid / 中区头部预设 chip（仅 sid 未落账时回落），
  // 不再扫全 body——宿主新会话 hero 也渲染 edge-collab-agent 预设，全 body 扫描会误亮。
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'other' }))
  ui.OUR.label = '对外智能体-A'
  setTitle('对外智能体-A — DeepSeek Harness') // 重名标题不再触发（过宽弃用）
  ui.edgeEntrySync()
  assert.equal(row.attrs['data-a2a-entry-active'], '0', '标题重名不误亮（标题回落弃用）')
  body.textContent = '对外工作区 edge-collab-agent 描述你想要构建的内容'
  mainStub.innerText = '探索未至之境\n预览版\n对外工作区\nedge-collab-agent\n描述你想要构建的内容'
  ui.edgeEntrySync()
  assert.equal(row.attrs['data-a2a-entry-active'], '0', '已落账其他会话 sid：新会话 hero 含 edge-collab-agent 不误亮（r12 G2-N）')
  // selection store 尚未落账（sid 暂空）→ 中区头部预设 chip 回落亮（F1 兜底保留）
  ls.setItem('dsh.sessions.current', JSON.stringify({}))
  ui.edgeEntrySync()
  assert.equal(row.attrs['data-a2a-entry-active'], '1', 'sid 暂空 + 中区头部 edge-collab-agent chip → 亮（F1 回落）')
  mainStub.innerText = '别的会话内容'
  body.textContent = '别的会话内容 edge-collab-agent'
  ui.edgeEntrySync()
  assert.equal(row.attrs['data-a2a-entry-active'], '0', '仅 body 含 edge-collab-agent 不算（不扫全 body）')
  assert.ok(!String(row.className).includes('a2a-entry-active'), '熄态 class 摘除')
  assert.equal(row.attrs['aria-current'], 'false', '熄态 aria-current')
})

test('R6: 资源中心入口——菜单项 → 右栏资源 tab（RES_TAB_KIND）', async () => {
  const { ui } = loadClientWithDom()
  const opened = []
  ui.setRightSvc({ openTab: (kind) => opened.push(kind), closeIn: () => true, mounted: { getSnapshot: () => 'sess' }, openTabs: { getSnapshot: () => [] } })
  ui.RP.ready = true
  ui.openResView({ name: '发现（附近智能体）', make: () => ({ tag: 'div', children: [] }) })
  assert.deepEqual(opened, ['a2aRes'], '资源入口 → 右栏资源 tab（中区覆盖层已废）')
})

test('R7: 对稿重刻静态面——prototype-v2 视觉件类在案（dtabs/dtab/appr/qrow/artrow/apprrow/audrow/conn/dock/pill/chip/btn/dock-done）', () => {
  const { ui } = loadClientWithDom()
  assert.equal(typeof ui.chipEl, 'undefined', 'chipEl 不必导出（内部件）')
  const SRC2 = SRC
  for (const cls of ['a2a-dtabs', 'a2a-dtab', 'a2a-appr', 'a2a-qrow', 'a2a-artrow', 'a2a-apprrow', 'a2a-audrow', 'a2a-conn', 'a2a-dock', 'a2a-pill', 'a2a-chip s-', 'a2a-btn primary', 'a2a-btn danger']) {
    assert.ok(SRC2.includes(cls), '对稿件类在案: ' + cls)
  }
  assert.ok(SRC2.includes('发起'), 'Rev.2.12 收发分 tab：发起 tab 在案')
  assert.ok(SRC2.includes('接收'), 'Rev.2.12 收发分 tab：接收 tab 在案')
  assert.ok(SRC2.includes("initialQueueTab(localStorage)"), '发优先：默认 tab=发起（r26 D2：localStorage 恢复上次选择）')
  assert.ok(SRC2.includes("QUEUE_TAB_KEY = 'a2a.queue.tab'"), 'r26 D2：队列 tab 选择持久化键在案')
})

test('R8: 树=纯文件夹视图（2026-12-29 P0 再裁定）——folder 全藏（含自家 pinned 子行），顶层野行补藏，会话行不落工作区区', () => {
  const { ui, mkEl, docRows } = loadClientWithDom()
  const folder = mkEl('div')
  folder.setAttribute('data-row-key', 'workspace:WS-OWN')
  folder.className = 'YDXeBa_projectRow'
  folder.textContent = ''
  const pin = mkEl('div')
  pin.setAttribute('data-row-key', 'session:S-EDGE')
  const foreign = mkEl('div')
  foreign.setAttribute('data-row-key', 'session:S-FOREIGN')
  folder.appendChild(pin)
  folder.appendChild(foreign)
  const wsForeign = mkEl('div')
  wsForeign.setAttribute('data-row-key', 'workspace:WS-FOR')
  wsForeign.textContent = '对外工作区'
  const topWild = mkEl('div') // 宿主 pinned 区顶层独立渲染的野行（folder 窗口外）
  topWild.setAttribute('data-row-key', 'session:S-EDGE2') // 同 sid 渲染位=顶层
  docRows.push(folder, wsForeign, topWild) // 扁平注册（querySelectorAll 视角）；子行只在 folder 内
  ui.setEdgePinSvc(() => {})
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-EDGE2' }))
  return new Promise((resolve) => setTimeout(() => {
    ui.OUR.edgeWorkspaceId = 'WS-OWN'
    ui.filterEdgeWorkspaceRows() // 直调过滤（observer 同路径）
    assert.equal(folder.style.display, 'none', 'own folder 行整藏（树=纯文件夹视图，会话行不豁免）')
    assert.equal(pin.style.display, 'none', '自家 pinned 子行藏（与外来同等）')
    assert.equal(foreign.style.display, 'none', 'folder 内外来子行照藏')
    assert.equal(wsForeign.style.display, 'none', '外来 workspace 行照藏')
    assert.equal(topWild.style.display, 'none', '顶层 pinned 野行补藏（folder 窗口外的渲染位）')
    resolve()
  }, 30))
})

test('R9: pinGuard 自愈（2026-12-29 再裁定版）——入口行在=零动作；被宿主摘除=幂等重挂；树行隐藏=预期态不触发重 pin', async () => {
  const { ui, docRows, mkEl } = loadClientWithDom()
  const pins = []
  ui.setEdgePinSvc((sid) => { pins.push(sid) })
  // 宿主 nav 结构 stub（入口挂载点）
  const nav = mkEl('nav'); nav.setAttribute('data-a2a-nav', '1')
  const pluginBtn = mkEl('button'); nav.appendChild(pluginBtn)
  docRows.push(nav, pluginBtn)
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-G' }))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(ui.EDGE_SID, 'S-G', '锚定落位')
  const base = pins.length
  ui.edgeEntryMount()
  const row = nav.children[0]
  assert.ok(row && row.attrs['data-a2a-edge-entry'] !== undefined, '入口行在 nav 首位')
  ui.pinGuard() // 入口行在场 → 零动作（不重 pin、不重挂）
  assert.equal(pins.length, base, '树行隐藏=预期态：guard 不再因树行缺席重 pin')
  assert.equal(nav.children.length, 2, '入口行在场：零重挂')
  // 入口行被宿主重渲染摘除 → guard 幂等重挂
  nav.children.splice(0, 1); row.connected = false; row.parent = null
  ui.pinGuard() // 限幅窗口内第一次摘除 → 重挂
  assert.ok(nav.children[0] && nav.children[0].attrs['data-a2a-edge-entry'] !== undefined, '入口行被摘 → guard 幂等重挂（常驻入口不失效）')
})

test('R11: 五 finding 纠偏——收口态徽标真源（F3）/产物 sha 门（F4）/审批 tab 待办唯一（F5）/树行点击绑定路径（F1）', async () => {
  const { ui } = loadClientWithDom()
  // F3：state=台账收口态优先——已收口线程不再挂 排队中/等回执
  assert.equal(ui.statusLabelOf({ status: 'queued', state: 'done' }).label, '已回复', 'done → 已回复（不再排队中）')
  assert.equal(ui.statusLabelOf({ status: 'receipt', state: 'done' }).label, '已回复', 'done → 已回复（不再等回执）')
  assert.equal(ui.statusLabelOf({ status: 'queued', state: 'aborted' }).label, '已中止', 'aborted → 已中止')
  assert.equal(ui.statusLabelOf({ status: 'queued' }).label, '排队中', '未收口 → 排队中（真源未被误伤）')
  // F4：产物构建门=sha 在案（静态断言：构建循环含 sha 守卫）
  const src = (await import('node:fs')).readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(src.includes("if (!a || !String(a?.sha ?? '').trim()) continue"), '产物行 sha 门在案（信件/meta 不进产物 tab）')
  // F5：审批 tab 无 approvalsClosed 渲染路径
  assert.ok(!src.includes('approvalsClosed'), '已处理卡不再进审批 tab（只存台账）')
  // F1：树行点击绑定路径在案（ensureThreadSession 补绑定→openSession）
  assert.ok(src.includes("c('ensureThreadSession'"), '未绑定线程点击走 ensureThreadSession 补绑定')
})

test('R12: 遍历员两单——用户 tab 线程行排除（F1' + "'" + '，绑定 sid 真源）/联系人行点击 dock 补拍（F5' + "'" + '）', async () => {
  const { ui, docRows, mkEl } = loadClientWithDom()
  // F1'：绑定 sid ∈ SB.threadBound → 用户 tab 树该行隐藏；未绑定 sid 不误伤
  ui.SB.threadBound = new Set(['session-BOUND1'])
  const boundRow = mkEl('div'); boundRow.setAttribute('data-row-key', 'session:session-BOUND1')
  const userRow = mkEl('div'); userRow.setAttribute('data-row-key', 'session:session-USER1')
  const folder = mkEl('div'); folder.setAttribute('data-row-key', 'workspace:WS-X')
  folder.textContent = 'DSH'
  docRows.push(folder, boundRow, userRow)
  ui.filterEdgeWorkspaceRows()
  assert.equal(boundRow.style.display, 'none', '线程绑定 sid 行 → 用户 tab 隐藏（真源=threadIndex sessionId，不按标题猜）')
  assert.equal(userRow.style.display, '', '普通用户会话行不误伤')
  assert.equal(folder.style.display, '', '无关 folder 不动')
  // F5'：联系人行点击序列含 600ms 补拍（rpSync 双拍，源码断言）
  const src = (await import('node:fs')).readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(src.includes("setTimeout(() => { try { rpSync(); } catch { /* degrade */ } }, 600)"), '树行点击 600ms rpSync 补拍在案（dock 自动出现不依赖手动点 tab）')
})

test('R13: P0 幻影行三层防御——多标记认领 / 每拍清扫保唯一 / 补挂后仍唯一', async () => {
  const { ui, docRows, mkEl } = loadClientWithDom()
  const nav = mkEl('nav'); nav.setAttribute('data-a2a-nav', '1')
  const pluginBtn = mkEl('button'); nav.appendChild(pluginBtn)
  docRows.push(nav, pluginBtn)
  ui.setEdgePinSvc(() => {})
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-G' }))
  await new Promise((r) => setTimeout(r, 30))
  // 预置两条幻影（模拟多模块实例各挂一行：一条带标记、一条光杆同名）
  const ph1 = mkEl('button'); ph1.setAttribute('data-a2a-edge-entry', ''); ph1.textContent = '对外智能体'
  const ph2 = mkEl('button'); ph2.textContent = '对外智能体'
  nav.insertBefore(ph1, pluginBtn); nav.insertBefore(ph2, pluginBtn)
  ui.edgeEntryMount()
  const entryRows = nav.children.filter((c) => 'data-a2a-edge-entry' in c.attrs || c.textContent.trim() === '对外智能体')
  assert.equal(entryRows.length, 1, '任意时刻 nav 内入口行数=1（清扫+认领）')
  assert.equal(nav.children[0], entryRows[0], '保留行在插件按钮上方')
  // 守卫周期中途手动删行 → 补挂唯一
  const kept = entryRows[0]
  nav.children.splice(nav.children.indexOf(kept), 1); kept.connected = false; kept.parent = null
  ui.edgeEntryMount()
  const again = nav.children.filter((c) => 'data-a2a-edge-entry' in c.attrs || c.textContent.trim() === '对外智能体')
  assert.equal(again.length, 1, '删行后补挂仍唯一')
  // 再次 mount 连续拍不增殖
  ui.edgeEntryMount(); ui.edgeEntryMount()
  const final = nav.children.filter((c) => 'data-a2a-edge-entry' in c.attrs || c.textContent.trim() === '对外智能体')
  assert.equal(final.length, 1, '连续守卫拍零增殖')
})

test('R13-A3: 宿主激活面板行(aria-current=page)不被 pinGuard/edgeEntryMount 误删——只清插件幻影入口行', async () => {
  const { ui, ls, docRows, mkEl } = loadClientWithDom()
  const nav = mkEl('nav'); nav.setAttribute('data-a2a-nav', '1')
  // 宿主原生侧栏行：「插件」带 aria-current="page" + panelActive 类，另有「插件图标」行
  const hostPlugin = mkEl('button')
  hostPlugin.className = 'hHd-Xa_panelRow hHd-Xa_panelActive'
  hostPlugin.setAttribute('aria-current', 'page')
  hostPlugin.textContent = '插件'
  const hostPluginIcon = mkEl('button')
  hostPluginIcon.className = 'hHd-Xa_panelRow'
  hostPluginIcon.textContent = '插件图标'
  nav.appendChild(hostPlugin); nav.appendChild(hostPluginIcon)
  docRows.push(nav, hostPlugin, hostPluginIcon)
  ui.setEdgePinSvc(() => {})
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-A3' }))
  await new Promise((r) => setTimeout(r, 30))
  // 重复入口行：一条带插件自有标记 + 一条光杆同名幻影
  const e1 = mkEl('button'); e1.className = 'hHd-Xa_panelRow'
  e1.setAttribute('data-a2a-edge-entry', ''); e1.textContent = '对外智能体'
  const e2 = mkEl('button'); e2.className = 'hHd-Xa_panelRow'
  e2.textContent = '对外智能体'
  nav.insertBefore(e1, hostPlugin); nav.insertBefore(e2, hostPlugin)
  ui.pinGuard()
  assert.ok(nav.children.includes(hostPlugin), '宿主「插件」行保留（不被 pinGuard 误删）')
  assert.equal(hostPlugin.attrs['aria-current'], 'page', '宿主 aria-current 未被改写')
  assert.ok(hostPlugin.classList.contains('hHd-Xa_panelActive'), '宿主 active class 未被改写')
  assert.ok(nav.children.includes(hostPluginIcon), '宿主「插件图标」行保留')
  const entries = nav.children.filter((c) => 'data-a2a-edge-entry' in c.attrs || c.textContent.trim() === '对外智能体')
  assert.equal(entries.length, 1, '仅多余入口幻影行被清，入口行唯一')
  assert.equal(entries[0], e1, '保留带插件自有标记的入口行')
  // 高亮只在真对外语境亮：宿主面板激活时即使 current sid=EDGE_SID 也熄
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-A3' }))
  ui.edgeEntrySync()
  assert.equal(entries[0].attrs['data-a2a-entry-active'], '0', '宿主面板激活 → 入口不亮（互斥仲裁）')
  // 宿主退出面板激活 + current sid=EDGE_SID → 入口亮
  hostPlugin.classList.remove('hHd-Xa_panelActive')
  hostPlugin.removeAttribute('aria-current')
  ui.edgeEntrySync()
  assert.equal(entries[0].attrs['data-a2a-entry-active'], '1', '宿主面板未激活 + 对外会话 → 入口亮')
  // 非对外会话 → 入口熄
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-OTHER' }))
  ui.edgeEntrySync()
  assert.equal(entries[0].attrs['data-a2a-entry-active'], '0', '非对外会话 → 入口熄')
  assert.ok(nav.children.includes(hostPlugin) && nav.children.includes(hostPluginIcon), '宿主原生行全程保留')
})

test('R14: B-1/B-2——ensureThreadSession descriptor 登记 + 失败 toast + ledger-only 弱化', async () => {
  const { ui } = loadClientWithDom()
  const src = (await import('node:fs')).readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  // B-1：客户端 descriptor 登记在案（ns.ensureThreadSession 不再 undefined）
  assert.ok(src.includes("id: 'edgeCollab/ensureThreadSession'"), 'CLIENT_DESCRIPTORS 登记 ensureThreadSession')
  assert.ok(src.includes("method: 'ensureThreadSession'"), 'descriptor method 指向服务方法')
  // B-2：catch 不再静默——toast 可见提示
  assert.ok(src.includes('toastEdge('), 'toastEdge 可见提示在案')
  assert.ok(src.includes('会话绑定暂不可用'), '绑定失败文案（用户须知）')
  // B-2：ledger-only 行弱化标识 + tooltip
  assert.ok(src.includes('data-a2a-ghost'), 'ledger-only 行弱化标识')
  assert.ok(src.includes('历史线程，点击恢复绑定'), 'ghost tooltip 文案')
})

// ── P0-5 / P1-6 回归（2026-12-29 验收修复批）──────────────────────────────
test('T1: ThreadComposer Enter→sendDraft；IME 组合态 Enter 不误发', () => {
  const { ThreadComposer } = loadClient().__ui
  let sent = 0
  let prevented = 0
  const tree = ThreadComposer({ deviceId: 'P', threadKey: 't-1', draft: '你好', setDraft: () => { }, sending: false, sendErr: null, sendDraft: () => { sent += 1 } })
  let input = null
  walk(tree, (e) => { if (e.p && e.p['data-a2a-cp-input'] !== undefined) input = e.p })
  assert.ok(input, '输入框在案')
  input.onKeyDown({ key: 'Enter', shiftKey: false, isComposing: false, preventDefault() { prevented += 1 }, currentTarget: { blur() { } } })
  assert.equal(sent, 1, 'Enter → sendDraft')
  assert.equal(prevented, 1, 'Enter preventDefault（不换行）')
  input.onKeyDown({ key: 'Enter', shiftKey: false, isComposing: true, preventDefault() { prevented += 1 }, currentTarget: { blur() { } } })
  assert.equal(sent, 1, 'IME 组合态 Enter 不发送（中文输入法确认候选词）')
})

test('T2: 新会话中区布局——ThreadComposer 在中区渲染（Rev.2.14）；空态/气泡流均在中区', () => {
  const { ThreadDraftLayout, ThreadComposer, Bubble } = loadClient().__ui
  const base = { deviceId: 'PEER456', threadKey: 't-new', displayName: '小北', subject: '新协作会话', selfDeviceId: 'SELF', threadErr: null, draft: '', setDraft: () => { }, sending: false, sendErr: null, sendDraft: () => { } }
  const empty = ThreadDraftLayout({ ...base, messages: [] })
  let compNode = null
  walk(empty, (e) => { if (e.t === ThreadComposer) compNode = e })
  assert.ok(compNode, 'ThreadComposer 挂进中区布局')
  assert.equal(compNode.p.deviceId, 'PEER456', 'composer 绑定联系人 deviceId')
  assert.equal(compNode.p.threadKey, 't-new', 'composer 绑定草稿 threadKey（首封信落账键）')
  assert.match(textsOf(empty).join(' '), /新对话 · 小北/, '中区标题=联系人名（r34 对话语义）')
  assert.match(textsOf(empty).join(' '), /输入第一条消息/, '空态引导首封信')
  let bubbleCount = 0
  const withMsg = ThreadDraftLayout({ ...base, messages: [{ id: 'm1', box: 'SENT', body: '首封信', ts: '2026-12-29T10:00:00Z' }, { id: 'm2', box: 'UNREAD', body: '回复', ts: '2026-12-29T10:01:00Z' }] })
  walk(withMsg, (e) => { if (e.t === Bubble) bubbleCount += 1 })
  assert.equal(bubbleCount, 2, '线程已落账消息在中区渲染气泡（对话唯一承载=中区）')
})

test('T3: threadSend 调用路径——Enter 发送=threadSend(deviceId,threadKey,body,displayName,profileId)；空体/失败显因', async () => {
  const { sendThreadMessage } = loadClient().__ui
  const calls = []
  let onSent = 0
  const r = await sendThreadMessage(async (...args) => { calls.push(args); return { ok: true, id: 'u-1' } }, { deviceId: 'PEER456', threadKey: 't-new', displayName: '小北', body: '  把结果回传  ', profileId: 'work', onSent: () => { onSent += 1 } })
  assert.equal(r.ok, true)
  assert.deepEqual(calls[0], ['threadSend', 'PEER456', 't-new', '把结果回传', '小北', 'work'], '参数逐位对齐（body trim / displayName / profileId 透传）')
  assert.equal(onSent, 1, 'onSent 回调触发（清草稿+刷新）')
  const callsNoPid = []
  await sendThreadMessage(async (...args) => { callsNoPid.push(args); return { ok: true, id: 'u-2' } }, { deviceId: 'PEER456', threadKey: 't-new', displayName: '小北', body: 'x' })
  assert.deepEqual(callsNoPid[0], ['threadSend', 'PEER456', 't-new', 'x', '小北', null], '无 profileId → 显式 null（服务端按线程归属/默认，0.2.25 兼容）')
  const calls2 = []
  const empty = await sendThreadMessage(async (...a) => { calls2.push(a) }, { deviceId: 'PEER456', threadKey: 't-new', displayName: '小北', body: '   ' })
  assert.equal(empty.ok, false, '空消息返回失败')
  assert.equal(calls2.length, 0, '空消息不调用 threadSend')
  const failed = await sendThreadMessage(async () => { throw new Error('local write failed: enoent') }, { deviceId: 'PEER456', threadKey: 't-new', displayName: '小北', body: 'x' })
  assert.equal(failed.ok, false, '写入失败返回失败')
  assert.match(failed.error, /local write failed/, '失败原因原样返回（禁静默降级）')
})

test('T4: 联系人点击（无线程）→ 中区对话视图挂载（data-a2a-new-thread-view）/切 tab 藏/threadClear 卸载（r34 §4A：无人工入口，点联系人即开对话）', () => {
  const { ui, mkEl, bodyKids, ls } = loadClientWithDom()
  const opened = []
  ui.setRightSvc({ openTab: (kind) => opened.push(kind), closeIn: () => true, mounted: { getSnapshot: () => 'sess' }, openTabs: { getSnapshot: () => [] } })
  ui.RP.ready = true
  ui.SB.tab = 'agent'
  ui.SB.listEl = mkEl('div')
  ui.sbRender({ items: [] }, { self: { deviceId: 'SELF' }, contacts: [{ deviceId: 'PEER456', displayName: '小北', relation: 'paired' }] })
  const rows = findAllNodes(ui.SB.listEl, (n) => 'data-a2a-contact-row' in (n.attrs ?? {}))
  assert.equal(rows.length, 1, '单层联系人行在场')
  assert.equal(findAllNodes(ui.SB.listEl, (n) => 'data-a2a-new-thread' in (n.attrs ?? {})).length, 0, '排他：无人工新会话入口（r34 §4A）')
  rows[0].click()
  assert.equal(ui.THREAD.deviceId, 'PEER456', '选中联系人')
  assert.equal(ui.THREAD.newThread, true, '标记新会话语境')
  const host = bodyKids.find((c) => 'data-a2a-new-thread-view' in (c.attrs ?? {}))
  assert.ok(host, '中区发起视图挂载')
  assert.ok('data-a2a-center-view' in host.attrs, '中区视图标记 data-a2a-center-view')
  assert.equal(host.attrs['data-open'], '1', '智能体会话 tab 下可见')
  assert.ok(opened.includes('a2aContact'), '右栏同步联系人面板（三 tab 只读）')
  ui.sbSetTab('user')
  assert.equal(host.attrs['data-open'], '0', '切用户会话 tab → 中区发起视图隐藏')
  ui.threadClear()
  assert.equal(ui.THREAD.newThread, false, 'threadClear 清 newThread')
  assert.equal(host.isConnected, false, 'threadClear → 中区发起视图卸载（零残留）')
})

test('T5: openResView 无 mounted session——先打开钉存会话再开资源 tab（P1-6）', async () => {
  const { ui } = loadClientWithDom()
  ui.RP.ready = true
  let mounted = null
  const openedTabs = []
  ui.setRightSvc({
    openTab: (kind) => { if (!mounted) throw new Error('sidebarRight: no session surface is mounted'); openedTabs.push(kind) },
    closeIn: () => true,
    mounted: { getSnapshot: () => mounted },
    openTabs: { getSnapshot: () => [] },
  })
  const openedSessions = []
  ui.setUiWorkspaceSvc({ openSession: (sid) => { openedSessions.push(sid); mounted = sid } })
  ui.setEdgePinSvc(() => { })
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  ui.openResView({ name: '发现（附近智能体）', make: () => ({ tag: 'div', children: [] }) })
  assert.deepEqual(openedSessions, ['S-E'], '无会话面时先打开任一会话（钉存对外会话）')
  await new Promise((r) => setTimeout(r, 320))
  assert.deepEqual(openedTabs, ['a2aRes'], '会话面就绪后自动打开资源 tab（重试生效）')
})

test('T6: openResView 无会话且无法开会话——可见 toast 引导，不静默吞（P1-6）', () => {
  const { ui, bodyKids } = loadClientWithDom()
  ui.RP.ready = true
  ui.setRightSvc({
    openTab: () => { throw new Error('sidebarRight: no session surface is mounted') },
    closeIn: () => true,
    mounted: { getSnapshot: () => null },
    openTabs: { getSnapshot: () => [] },
  })
  const ret = ui.openResView({ name: '发现（附近智能体）', make: () => ({ tag: 'div', children: [] }) })
  assert.equal(ret, false, '无可开会话时返回 false')
  const host = bodyKids.find((c) => 'data-a2a-toasts' in (c.attrs ?? {}))
  assert.ok(host, 'toast 宿主可见')
  const hasToast = host.children.some((c) => 'data-a2a-toast' in (c.attrs ?? {}) && /需要先打开一个会话/.test(c.textContent))
  assert.ok(hasToast, 'toast 引导用户先打开会话（不是静默吞）')
})

test('T7: statusLabelOf 兜底——缺失/未知状态不硬编码排队中；ContactPanel 默认 tab=协作（联系人入口 tabHint=详情，r34-D4）', () => {
  const { ui } = loadClientWithDom()
  assert.equal(ui.statusLabelOf({}).label, '未知', '状态缺失→未知（不伪装排队中）')
  assert.equal(ui.statusLabelOf({ status: 'weird' }).label, 'weird', '未知状态词如实展示原值')
  assert.equal(ui.statusLabelOf({ state: 'done' }).label, '已回复', 'state=done 优先')
  assert.equal(ui.statusLabelOf({ status: 'queued' }).label, '排队中', '已知状态不变')
  assert.ok(!SRC.includes("useState('timeline')"), 'ContactPanel 默认 tab 不再停在已撤出的 timeline')
  assert.ok(SRC.includes("THREAD.tabHint === 'detail' ? 'detail' : 'collab'"), '默认 tab=协作；联系人点击入口=详情（D-4 右栏联动）')
  assert.ok(!SRC.includes("useState('artifacts')"), '排他：旧 artifacts 默认 tab 撤除')
})

// ── 主机侧适配回归（2026-12-29 host 车道接口变化）──────────────────────────
test('T8: P0-1 队列/树状态适配——state 终态→已回复/已过期/已中止；英文 status 兼容；未知不硬编码', () => {
  const { ui } = loadClientWithDom()
  assert.equal(ui.queueRowDisplay({ status: 'done', state: 'done' }).label, '已回复')
  assert.equal(ui.queueRowDisplay({ status: 'expired', state: 'expired' }).label, '已过期')
  assert.equal(ui.queueRowDisplay({ status: 'aborted', state: 'aborted' }).label, '已中止')
  assert.equal(ui.queueRowDisplay({ status: 'queued', state: 'open' }).label, '排队中')
  assert.equal(ui.queueRowDisplay({ status: '待处理', state: 'open' }).label, '待处理')
  assert.equal(ui.queueRowDisplay({ status: '已发出', state: 'open' }).label, '已发出')
  assert.equal(ui.queueRowDisplay({ status: 'weird', state: 'open' }).label, 'weird', '未知状态词如实显示')
  assert.equal(ui.queueRowDisplay({ status: 'done', state: 'done' }).kind, 'done')
  assert.equal(ui.queueRowDisplay({ status: 'aborted', state: 'aborted' }).kind, 'failed', '终态 aborted 用失败样式')
  assert.equal(ui.queueRowDisplay({ status: '处理中', state: 'open' }).isRun, true)
  assert.equal(ui.queueRowDisplay({ status: 'running', state: 'open' }).isRun, true, '英文 running 快档判据兼容')
  assert.ok(SRC.includes("'待处理', '处理中', 'pending', 'running'"), '队列轮询快档接受待处理/处理中/英文 running')
})

test('T9: P0-2 配对决定失败——卡内显因+保持待审批，重试沿用原 decision（不移出待办）', () => {
  const { ApprovalCard } = loadClient().__ui
  let retried = null
  const card = ApprovalCard({
    a: { approvalId: 'apr-p1', type: 'pairing', risk: 'medium', fromDeviceId: 'PEER456', from: '小北', requestedAt: '2026-12-29T10:00:00Z', summary: '请求配对', pairing: { fpGrouped: 'ABCD EFGH', caps: ['chat'] } },
    busy: false,
    err: { reason: 'peer unreachable', decision: 'approved' },
    onDecide: (id, d) => { retried = [id, d] },
  })
  const txt = textsOf(card).join(' ')
  assert.match(txt, /决策失败：peer unreachable/, '失败原因上卡')
  assert.match(txt, /卡保持待审批，可重试/, '明示卡未移出待办')
  let retryBtn = null
  walk(card, (e) => {
    if (e.t === 'button' && e.p && typeof e.p.onClick === 'function' && textsOf(e).join('').includes('重试')) retryBtn = e
  })
  assert.ok(retryBtn, '卡上重试按钮在场')
  retryBtn.p.onClick()
  assert.deepEqual(retried, ['apr-p1', 'approved'], '重试沿用失败前的 decision')
  // 无错误时不出错误行（卡持久可重试状态只由 err 驱动）
  const clean = ApprovalCard({ a: { approvalId: 'apr-p2', type: 'pairing', risk: 'medium', fromDeviceId: 'PEER456', requestedAt: '2026-12-29T10:00:00Z' }, busy: false, err: null, onDecide: () => { } })
  assert.ok(!textsOf(clean).join(' ').includes('决策失败'), '无错误不渲染错误行')
})

test('T10: P1-9 发现 announceStatus 诊断——空列表/发送失败展示原因，正常时给状态摘要', () => {
  const { announceStatusInfo } = loadClient().__ui
  const bad = announceStatusInfo({
    announceStatus: {
      socketReady: false, multicastInterfaceSet: false, interface: null,
      consecutiveFailures: 2, sendFailures: 5, lastError: 'ENETUNREACH', lastErrorAt: '2026-12-29T10:11:12.000Z',
    },
    interface: null,
  })
  assert.equal(bad.level, 'error')
  assert.match(bad.text, /组播 socket 未就绪/)
  assert.match(bad.text, /未设置组播出站网卡/)
  assert.match(bad.text, /announce 连续发送失败 2 次/)
  assert.match(bad.text, /ENETUNREACH/)
  assert.match(bad.text, /10:11:12/)
  const ok = announceStatusInfo({
    announceStatus: {
      socketReady: true, multicastInterfaceSet: true, interface: { name: '以太网', ip: '192.168.1.5' },
      lastSendOkAt: '2026-12-29T10:00:00.000Z', sendFailures: 0, consecutiveFailures: 0, lastError: null, multicastConfigError: null,
    },
  })
  assert.equal(ok.level, 'info')
  assert.match(ok.text, /socket=就绪/)
  assert.match(ok.text, /网卡=以太网 192\.168\.1\.5/)
  assert.match(ok.text, /最近成功发送=10:00:00/)
  const none = announceStatusInfo({})
  assert.equal(none.level, 'none')
  assert.equal(none.text, '')
  assert.ok(SRC.includes('data-a2a-discovery-diag'), '发现页诊断行在案（空列表/失败时渲染）')
  assert.ok(SRC.includes('announceStatus'), '消费宿主 announceStatus 字段')
})

// ── P2 静态审查修复回归（2026-12-29 终验批：#8–#14）───────────────────────
const findAllNodes = (root, pred) => {
  const out = []
  const rec = (n) => {
    if (!n || typeof n !== 'object') return
    if (pred(n)) out.push(n)
    for (const c of (n.children ?? [])) rec(c)
  }
  rec(root)
  return out
}

test('P2 #8: openQueueRow 路由收口——sessionId 直开中区并清 THREAD/draft；无 sessionId 走 ensureThreadSession', async () => {
  const { ui, bodyKids, ls } = loadClientWithDom()
  const opened = []
  ui.setRightSvc({ openTab: () => { }, closeIn: () => true, mounted: { getSnapshot: () => 'sess' }, openTabs: { getSnapshot: () => [] } })
  ui.RP.ready = true
  ui.setUiWorkspaceSvc({ openSession: (sid) => { opened.push(sid) } })
  ui.SB.tab = 'agent'
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-OLD' }))
  ui.chooseThread({ deviceId: 'P1', threadKey: 't-new', displayName: '小北', subject: '新协作会话', newThread: true })
  const draft = bodyKids.find((c) => 'data-a2a-new-thread-view' in (c.attrs ?? {}))
  assert.ok(draft, '草稿覆盖层已挂载')
  ui.openQueueRow({ sessionId: 'S-T', peerDeviceId: 'P1', threadKey: 't-bound', peerName: '小北', subject: '任务' })
  assert.deepEqual(opened, ['S-T'], '队列行有 sessionId → 原生中区导航')
  assert.equal(ui.THREAD.newThread, false, '主动导航清 draft 标记')
  assert.equal(draft.isConnected, false, 'draft 覆盖层卸载，不再盖新会话')
  assert.equal(ui.THREAD.deviceId, 'P1', '导航后绑定右栏语境')
  const calls = []
  ui.SB.call = (m, ...args) => { calls.push([m, ...args]); return Promise.resolve({ sessionId: 'S-NEW' }) }
  ui.openQueueRow({ peerDeviceId: 'P2', threadKey: 't-unbound', peerName: '小北', subject: '旧任务' })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(calls[0][0], 'ensureThreadSession', '无 sessionId 走 ensureThreadSession 补绑定')
  assert.ok(opened.includes('S-NEW'), '补绑定后导航中区')
  assert.ok(!SRC.includes('requestContactOpen'), 'pendingContact 死路由已删除')
  assert.ok(!SRC.includes('PANEL_ROUTE'), 'PANEL_ROUTE 死结构已删除')
})

test('P2 #9-r34: 有线程联系人也=单层一行；线程行与人工入口零残留（§5C-1/8 反转）', () => {
  const { ui, mkEl } = loadClientWithDom()
  ui.SB.tab = 'agent'
  ui.SB.listEl = mkEl('div')
  ui.sbRender({ items: [{ peerDeviceId: 'PEER456', threadKey: 't-old', subject: '旧线程', status: 'queued', state: 'open', lastAt: '2026-12-29T10:00:00Z' }] }, { self: { deviceId: 'SELF' }, contacts: [{ deviceId: 'PEER456', displayName: '小北', relation: 'paired' }] })
  const contactRows = findAllNodes(ui.SB.listEl, (n) => 'data-a2a-contact-row' in (n.attrs ?? {}))
  assert.equal(contactRows.length, 1, '联系人恒单层一行（有线程也不膨胀）')
  assert.equal(findAllNodes(ui.SB.listEl, (n) => 'data-a2a-session' in (n.attrs ?? {})).length, 0, '排他：线程行不可见（§5.0 单层）')
  assert.equal(findAllNodes(ui.SB.listEl, (n) => 'data-a2a-new-thread' in (n.attrs ?? {})).length, 0, '排他：人工入口不可见（§4A）')
  assert.ok(findAllNodes(ui.SB.listEl, (n) => 'data-a2a-avatar' in (n.attrs ?? {})).length >= 1, '圆徽在场')
})

test('P2 #10-r34: 未绑定线程打开失败显式 toast+可重试+可开新对话，不落右栏兜底', async () => {
  const { ui, mkEl, bodyKids, ls } = loadClientWithDom()
  const opened = []
  ui.setRightSvc({ openTab: () => { }, closeIn: () => true, mounted: { getSnapshot: () => 'sess' }, openTabs: { getSnapshot: () => [] } })
  ui.RP.ready = true
  ui.setUiWorkspaceSvc({ openSession: (sid) => { opened.push(sid) } })
  ui.SB.tab = 'agent'
  ui.SB.listEl = mkEl('div')
  ls.setItem('a2a-tree-expanded', JSON.stringify(['PEER456']))
  let n = 0
  ui.SB.call = (m) => { n += 1; assert.equal(m, 'ensureThreadSession'); return Promise.resolve(null) }
  ui.sbRender({ items: [{ peerDeviceId: 'PEER456', threadKey: 't-g', subject: '旧线程', status: 'queued', state: 'open', initiatorSource: 'ledger-only' }] }, { self: { deviceId: 'SELF' }, contacts: [{ deviceId: 'PEER456', displayName: '小北', relation: 'paired' }] })
  const row = findAllNodes(ui.SB.listEl, (x) => 'data-a2a-contact-row' in (x.attrs ?? {}))[0]
  assert.ok(row, '联系人行在（ghost 概念已随线程行撤除，r34）')
  row.click()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(n, 1, 'ghost 行也走 ensureThreadSession（不再静默）')
  assert.deepEqual(opened, [], '绑定失败不导航、不落右栏兜底')
  assert.equal(ui.THREAD.deviceId, null, 'THREAD 保持清空（右栏不充当兜底）')
  const toasts = bodyKids.filter((c) => 'data-a2a-toasts' in (c.attrs ?? {})).flatMap((h) => h.children)
  const toast = toasts.find((x) => 'data-a2a-toast' in (x.attrs ?? {}))
  assert.ok(toast, '失败显式 toast')
  assert.match(toast.textContent, /该线程尚未建立中区会话——可重试，或回联系人列表点开重开对话/)
  const actions = toast.children.map((b) => b.attrs?.['data-a2a-toast-action'])
  assert.ok(actions.includes('重试'), 'toast 带重试动作')
  assert.ok(actions.includes('发起新会话'), 'toast 带发起新会话引导')
  const retry = toast.children.find((b) => b.attrs?.['data-a2a-toast-action'] === '重试')
  retry.click()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(n, 2, '重试可再次触发绑定')
  ui.SB.call = () => Promise.reject(new Error('boom'))
  row.click()
  await new Promise((r) => setTimeout(r, 10))
  const allToasts = bodyKids.filter((c) => 'data-a2a-toasts' in (c.attrs ?? {})).flatMap((h) => h.children)
  assert.ok(allToasts.some((t) => /会话绑定暂不可用/.test(t.textContent ?? '')), '绑定异常显式提示')
})

test('P2 #11: 审批卡「查看相关会话」走中区导航链，不再仅切右栏; pairing 卡无入口', async () => {
  const { ui } = loadClientWithDom()
  const opened = []
  ui.setRightSvc({ openTab: () => { }, closeIn: () => true, mounted: { getSnapshot: () => 'sess' }, openTabs: { getSnapshot: () => [] } })
  ui.RP.ready = true
  ui.setUiWorkspaceSvc({ openSession: (sid) => { opened.push(sid) } })
  const calls = []
  ui.SB.call = (m, ...a) => { calls.push([m, ...a]); return Promise.resolve({ sessionId: 'S-APR' }) }
  const card = ui.ApprovalCard({ a: { approvalId: 'apr-x', type: 'capability_call', risk: 'medium', threadKey: 't-appr', fromDeviceId: 'PEER456', from: '小北', summary: '请求' }, busy: false, err: null, onDecide: () => { } })
  let btn = null
  walk(card, (e) => { if (e.t === 'button' && textsOf(e).join('').includes('查看相关会话')) btn = e })
  assert.ok(btn, '查看相关会话按钮在案')
  btn.p.onClick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(calls[0][0], 'ensureThreadSession', '经补绑定 RPC 进入中区链路')
  assert.equal(calls[0][1], 't-appr', 'threadKey 透传')
  assert.equal(calls[0][2].peerName, '小北', '联系人名透传')
  assert.equal(calls[0][2].subject, '请求', '主题透传')
  assert.deepEqual(opened, ['S-APR'], '按钮导航中区会话')
  assert.equal(ui.THREAD.threadKey, 't-appr', '右栏随选中绑定该线程元数据')
  const pairing = ui.ApprovalCard({ a: { approvalId: 'apr-p', type: 'pairing', risk: 'high', threadKey: 'req-1', fromDeviceId: 'PEER456', from: '小北', summary: '请求配对' }, busy: false, err: null, onDecide: () => { } })
  assert.ok(!textsOf(pairing).join(' ').includes('查看相关会话'), 'pairing 卡不提供线程会话入口')
})

test('P2 #12: pump 用真实当前 session 比较 + 抑制窗失效补一次 sync；资源开会话前清 THREAD/draft', async () => {
  const { ui, ls, bodyKids } = loadClientWithDom()
  const opened = []
  let closed = 0
  ui.setRightSvc({
    openTab: (kind) => opened.push(kind), closeIn: () => { closed += 1; return true },
    mounted: { getSnapshot: () => 'sess' },
    openTabs: { getSnapshot: () => [{ sessionId: 'sess', kind: 'a2aEdge', tabId: 1 }] },
  })
  ui.RP.ready = true
  ui.setEdgePinSvc(() => { })
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  ui.setUiWorkspaceSvc({ openSession: () => { } })
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-E' }))
  ui.rpPumpTick()
  assert.ok(opened.includes('a2aEdge'), '真实当前会话=edge → 工作台')
  ui.setRpResSuppressUntil(Date.now() + 4000)
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-OTHER' }))
  const beforeOpened = opened.length
  ui.rpPumpTick()
  assert.equal(opened.length, beforeOpened, '抑制窗内泵不动作')
  ui.setRpResSuppressUntil(Date.now() - 1)
  const beforeClosed = closed
  ui.rpPumpTick()
  assert.ok(closed > beforeClosed, '抑制窗失效后补一次 rpSync（语境变化 → 全关）')
  // THREAD 选中：真实当前会话变化也触发重同步（键含真实 sid）
  ui.chooseThread({ deviceId: 'P1', threadKey: 't1', displayName: '小北', subject: 's' })
  const contactBefore = opened.filter((k) => k === 'a2aContact').length
  ui.rpPumpTick()
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-REAL2' }))
  ui.rpPumpTick()
  assert.ok(opened.filter((k) => k === 'a2aContact').length > contactBefore, '真实当前会话变化触发重同步')
  // 资源中心：无会话面时先清 THREAD/draft 再打开对外会话
  ui.SB.tab = 'agent'
  ui.chooseThread({ deviceId: 'P1', threadKey: 't-new', displayName: '小北', subject: '新协作会话', newThread: true })
  const draft = bodyKids.find((c) => 'data-a2a-new-thread-view' in (c.attrs ?? {}))
  assert.ok(draft && draft.isConnected, 'draft 挂载')
  let mounted = null
  const tabs = []
  ui.setRightSvc({
    openTab: (kind) => { if (!mounted) throw new Error('sidebarRight: no session surface is mounted'); tabs.push(kind) },
    closeIn: () => true, mounted: { getSnapshot: () => mounted }, openTabs: { getSnapshot: () => [] },
  })
  ui.setUiWorkspaceSvc({ openSession: (sid) => { mounted = sid; ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: sid })) } })
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-OLD' }))
  ui.openResView({ name: '发现（附近智能体）', make: () => ({ tag: 'div', children: [] }) })
  assert.equal(ui.THREAD.newThread, false, '资源中心主动开对外会话前清 draft 标记')
  assert.equal(ui.THREAD.deviceId, null, '清 THREAD')
  assert.equal(draft.isConnected, false, 'draft 覆盖层卸载')
  await new Promise((r) => setTimeout(r, 320))
  assert.ok(tabs.includes('a2aRes'), '会话面就绪后资源 tab 打开')
})

test('P2 #13: 新会话 draft 卸载判据=真实会话选中变化；纯标题变化不打断输入', () => {
  const { ui, ls, bodyKids, setTitle } = loadClientWithDom()
  ui.setRightSvc({ openTab: () => { }, closeIn: () => true, mounted: { getSnapshot: () => 'sess' }, openTabs: { getSnapshot: () => [] } })
  ui.RP.ready = true
  ui.SB.tab = 'agent'
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-OLD' }))
  ui.chooseThread({ deviceId: 'P1', threadKey: 't-new', displayName: '小北', subject: '新协作会话', newThread: true })
  const draft = bodyKids.find((c) => 'data-a2a-new-thread-view' in (c.attrs ?? {}))
  assert.ok(draft && draft.isConnected, 'draft 挂载')
  setTitle('boot 补标题')
  ui.threadDraftGuard()
  assert.equal(draft.isConnected, true, '纯标题刷新不卸载 draft')
  assert.equal(ui.THREAD.newThread, true, '仍处发起语境')
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-NAV' }))
  ui.rpPumpTick()
  assert.equal(draft.isConnected, false, '真实会话选中变化 → draft 卸载')
  assert.equal(ui.THREAD.newThread, false, 'threadClear 清 newThread')
  assert.ok(SRC.includes('threadDraftGuard();'), '越界防线经 threadDraftGuard 校验真实语境')
  assert.ok(!SRC.includes('if (document.title !== TD_TITLE) threadClear();'), '旧判据（任何标题变化即卸载）已删除')
})

test('P2 #14: announceStatus 生命周期分层——初始化/停服不报红；仅 started 失败或近期错误报错', () => {
  const { ui } = loadClientWithDom()
  const init = ui.announceStatusInfo({ announceStatus: { socketReady: false, multicastInterfaceSet: false, interface: null } })
  assert.notEqual(init.level, 'error', 'bind 前初始化不报红')
  assert.match(init.text, /初始化中/)
  const stopped = ui.announceStatusInfo({ announceStatus: { socketReady: false, multicastInterfaceSet: true, interface: { name: '以太网' }, lastSendOkAt: '2026-12-29T10:00:00.000Z', sendFailures: 0, consecutiveFailures: 0, lastError: null } })
  assert.notEqual(stopped.level, 'error', '停服后不永久红')
  assert.match(stopped.text, /已停止/)
  const explicitInit = ui.announceStatusInfo({ announceStatus: { state: 'initializing', socketReady: false, multicastInterfaceSet: false } })
  assert.notEqual(explicitInit.level, 'error')
  const explicitStopped = ui.announceStatusInfo({ announceStatus: { state: 'stopped', socketReady: false } })
  assert.notEqual(explicitStopped.level, 'error')
  const stale = ui.announceStatusInfo({ announceStatus: { socketReady: true, multicastInterfaceSet: true, interface: { name: '以太网', ip: '192.168.1.5' }, lastSendOkAt: '2026-12-29T10:05:00.000Z', lastError: 'old ENETUNREACH', lastErrorAt: '2026-12-29T09:00:00.000Z', consecutiveFailures: 0, sendFailures: 1 } })
  assert.notEqual(stale.level, 'error', '成功之后残留旧 lastError 不误报')
  assert.ok(!stale.text.includes('最近错误'))
  const nowIso = new Date().toISOString()
  const recent = ui.announceStatusInfo({ announceStatus: { socketReady: true, multicastInterfaceSet: true, interface: { name: '以太网', ip: '192.168.1.5' }, lastSendOkAt: new Date(Date.now() - 60000).toISOString(), lastError: 'ENETUNREACH', lastErrorAt: nowIso, consecutiveFailures: 0, sendFailures: 1 } })
  assert.equal(recent.level, 'error', 'started + 近期 lastError → 报错')
  assert.match(recent.text, /最近错误：ENETUNREACH/)
  const startedFail = ui.announceStatusInfo({ announceStatus: { running: true, socketReady: false, multicastInterfaceSet: false, interface: null, consecutiveFailures: 1, lastError: 'x', lastErrorAt: '2020-01-01T00:00:00.000Z' } })
  assert.equal(startedFail.level, 'error', 'started + 连续失败 → 报错')
})

// ── 客户端侧二次静态审查修复回归（P2 #15–#16，2026-12-29）─────────────────
test('P2 #15: 绑定行经 ensureThreadSession 校验——失效绑定不导航、清 THREAD/draft，toast+重试重建后导航', async () => {
  const { ui, bodyKids } = loadClientWithDom()
  const opened = []
  ui.setRightSvc({ openTab: () => { }, closeIn: () => true, mounted: { getSnapshot: () => 'sess' }, openTabs: { getSnapshot: () => [] } })
  ui.RP.ready = true
  ui.setUiWorkspaceSvc({ openSession: (sid) => { opened.push(sid) } })
  ui.SB.tab = 'agent'
  const calls = []
  let next = { sessionId: null } // 宿主：旧绑定已失效，清理后本拍返回空
  ui.SB.call = (m, ...args) => { calls.push([m, ...args]); return Promise.resolve(m === 'ensureThreadSession' ? next : null) }
  ui.chooseThread({ deviceId: 'P1', threadKey: 't-bound', displayName: '小北', subject: '任务', newThread: true })
  const draft = bodyKids.find((c) => 'data-a2a-new-thread-view' in (c.attrs ?? {}))
  assert.ok(draft, '草稿覆盖层在')
  ui.openQueueRow({ sessionId: 'S-DEAD', peerDeviceId: 'P1', threadKey: 't-bound', peerName: '小北', subject: '任务' })
  assert.equal(calls.length, 1, '绑定行先经 ensureThreadSession 校验（不再直接导航死 sid）')
  assert.equal(calls[0][0], 'ensureThreadSession')
  assert.equal(calls[0][1], 't-bound')
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(opened, [], '失效绑定不打开空目标')
  assert.equal(ui.THREAD.deviceId, null, '清 THREAD（无陈旧右栏语境）')
  assert.equal(draft.isConnected, false, 'draft 覆盖层卸载')
  const toast = bodyKids.filter((c) => 'data-a2a-toasts' in (c.attrs ?? {})).flatMap((h) => h.children).find((x) => 'data-a2a-toast' in (x.attrs ?? {}))
  assert.ok(toast, '失效绑定显式 toast')
  assert.match(toast.textContent, /会话已失效/)
  const actions = toast.children.map((b) => b.attrs?.['data-a2a-toast-action'])
  assert.ok(actions.includes('重试'), 'toast 带重试')
  assert.ok(actions.includes('发起新会话'), 'toast 带发起新会话')
  // 重试：宿主清理旧绑定后重建会话（或下一拍已新建），返回新 sid → 导航
  next = { sessionId: 'S-NEW' }
  const retry = toast.children.find((b) => b.attrs?.['data-a2a-toast-action'] === '重试')
  retry.click()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(calls.length, 2, '重试再次校验/重建')
  assert.deepEqual(opened, ['S-NEW'], '重建后导航新会话（非旧死 sid）')
  assert.equal(ui.THREAD.threadKey, 't-bound', '选中线程元数据回填')
  // 绑定仍存活：校验返回原 sid → 正常导航
  opened.length = 0
  next = { sessionId: 'S-ALIVE' }
  ui.openQueueRow({ sessionId: 'S-ALIVE', peerDeviceId: 'P2', threadKey: 't-alive', peerName: '小南', subject: '在跑' })
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(opened, ['S-ALIVE'], '存活绑定校验通过后正常导航')
})

test('P2 #16: 发现页配对按钮——保持禁用态至状态变化/错误恢复，文案=已提交等待对端批准，幂等不重复出可点按钮', async () => {
  const { ui, intervals } = loadClientWithDom()
  const snapshot = {
    self: { displayName: '本机', fp: 'AAAABBBBCCCCDDDD' },
    group: '224.100.10.10', port: 50311,
    announceStatus: { state: 'stopped' },
    peers: [
      { deviceId: 'PEER-AAAA1111', displayName: '小北', trust: 'unverified', paired: false, ip: '192.168.1.9', pairPort: 50000, caps: ['chat'], pluginVer: '1.0', fp: '1234567890abcdef', seenMsAgo: 1000 },
      { deviceId: 'PEER-BBBB2222', displayName: '小南', trust: 'unverified', paired: false, ip: '192.168.1.10', pairPort: 50000, caps: [], pluginVer: '1.0', fp: 'abcdef1234567890', seenMsAgo: 1000 },
    ],
  }
  const pairCalls = []
  let resolveA = null
  let aMode = 'manual'
  let bResult = null
  const call = (m, ...a) => {
    if (m === 'discoveryList') return Promise.resolve(snapshot)
    if (m === 'pairInitiate') {
      pairCalls.push(a[0])
      if (a[0] === 'PEER-AAAA1111') {
        if (aMode === 'manual') return new Promise((res) => { resolveA = res })
        if (aMode === 'fail') return Promise.resolve({ ok: false, reason: 'already paired' })
        if (aMode === 'reject') return Promise.reject(new Error('boom'))
      }
      return Promise.resolve(bResult)
    }
    return Promise.resolve(null)
  }
  const root = ui.discoveryCenterView(call)
  await new Promise((r) => setTimeout(r, 10))
  const list = root.children[4]
  const status = root.children[5]
  const tickNow = async () => {
    list.children.length = 0 // 模拟真实 DOM textContent='' 摘除旧行
    const iv = intervals.filter((x) => x.ms === 3000).pop()
    assert.ok(iv, '发现页 3s tick 已注册')
    iv.fn()
    await new Promise((r) => setTimeout(r, 10))
  }
  const btnOf = (id) => findAllNodes(list, (n) => n.attrs?.['data-a2a-pair-btn'] === id && n.tag === 'button')
  const aBtns = btnOf('PEER-AAAA1111')
  assert.equal(aBtns.length, 1, '未配对行有配对按钮')
  const b1 = aBtns[0]
  b1.click()
  assert.equal(b1.disabled, true, '提交后立即禁用')
  assert.match(b1.textContent, /提交中/, '提交中态文案')
  assert.match(status.textContent, /正在向 小北 发送/, '提交中状态行')
  resolveA({ ok: true, requestId: 'pair-1' })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(b1.disabled, true, 'ok 后按钮保持禁用（请求仅入队）')
  assert.match(b1.textContent, /已提交/, '提交态按钮文案')
  assert.match(status.textContent, /已提交，等待对端批准/, '等待对端批准文案（不再谎报已送达）')
  assert.ok(!/已送达/.test(status.textContent), '不出现已送达')
  b1.click()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(pairCalls.length, 1, '重复点不再发起配对请求')
  // 3s 重绘后：仍为禁用提交态按钮，只有一枚、不可再点
  await tickNow()
  const aAfter = btnOf('PEER-AAAA1111')
  assert.equal(aAfter.length, 1, '重绘后不重复出配对按钮')
  assert.equal(aAfter[0].disabled, true, '重绘后仍保持禁用态')
  assert.match(aAfter[0].textContent, /已提交/)
  aAfter[0].click()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(pairCalls.length, 1, '重绘后的提交态按钮不再触发请求')
  // 配对状态变化（paired）→ 按钮消失；状态回退 unpaired → 恢复可点
  snapshot.peers[0].trust = 'paired'; snapshot.peers[0].paired = true
  await tickNow()
  assert.equal(btnOf('PEER-AAAA1111').length, 0, '已配对后配对按钮消失')
  assert.ok(findAllNodes(list, (n) => n.textContent === '已配对').length > 0, '显示已配对徽标')
  snapshot.peers[0].trust = 'unverified'; snapshot.peers[0].paired = false
  await tickNow()
  const aReset = btnOf('PEER-AAAA1111')
  assert.ok(aReset.length === 1 && aReset[0].disabled === false && aReset[0].textContent === '配对', '状态变化后按钮恢复')
  // 失败恢复：返回 ok:false → 显因 + 按钮恢复可点
  aMode = 'fail'
  aReset[0].click()
  await new Promise((r) => setTimeout(r, 10))
  const aFailBtn = btnOf('PEER-AAAA1111')
  assert.equal(aFailBtn.length, 1)
  assert.equal(aFailBtn[0].disabled, false, '错误返回后按钮恢复')
  assert.equal(aFailBtn[0].textContent, '配对')
  assert.match(status.textContent, /配对请求失败：already paired/)
  // 异常恢复
  aMode = 'reject'
  aFailBtn[0].click()
  await new Promise((r) => setTimeout(r, 10))
  const aRejBtn = btnOf('PEER-AAAA1111')
  assert.equal(aRejBtn[0].disabled, false, '异常后按钮恢复')
  assert.match(status.textContent, /配对请求失败：boom/)
  // host 幂等返回已有请求（duplicate/existing）→ 正确展示等待批准，不重复可点按钮
  bResult = { ok: true, requestId: 'pair-old', duplicate: true }
  const bInitial = btnOf('PEER-BBBB2222')
  assert.equal(bInitial.length, 1)
  bInitial[0].click()
  await new Promise((r) => setTimeout(r, 10))
  const bBtns = btnOf('PEER-BBBB2222')
  assert.equal(bBtns.length, 1, '幂等返回后仅一枚禁用态按钮')
  assert.equal(bBtns[0].disabled, true)
  assert.match(bBtns[0].textContent, /已提交/)
  assert.match(status.textContent, /等待对端批准/)
  await tickNow()
  const bAfter = btnOf('PEER-BBBB2222')
  assert.equal(bAfter.length, 1)
  assert.equal(bAfter[0].disabled, true, '幂等提交态经重绘仍禁用')
  bAfter[0].click()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(pairCalls.filter((id) => id === 'PEER-BBBB2222').length, 1, '幂等态不重复发起')
})

// ── 第 3 轮真机定向复验修复（item16：无会话挂载打开资源中心被 rpSync 泵切回工作台）──
function rightTabsStub(initialMounted = null) {
  let mounted = initialMounted
  let seq = 0
  let closed = 0
  const bySid = new Map()
  const opened = []
  const activeRec = () => {
    if (mounted == null) return undefined
    const arr = bySid.get(String(mounted)) ?? []
    return arr[arr.length - 1]
  }
  const svc = {
    openTab: (kind) => {
      if (mounted == null) throw new Error('sidebarRight: no session surface is mounted')
      opened.push(kind)
      const sid = String(mounted)
      const rec = { kind, tabId: ++seq, sessionId: sid }
      const arr = bySid.get(sid) ?? []
      arr.push(rec)
      bySid.set(sid, arr)
    },
    closeIn: (sid, tabId) => {
      closed += 1
      const arr = bySid.get(String(sid)) ?? []
      const i = arr.findIndex((t) => t.tabId === tabId)
      if (i >= 0) arr.splice(i, 1)
      return true
    },
    active: () => activeRec(),
    mounted: { getSnapshot: () => mounted },
    openTabs: { getSnapshot: () => [...bySid.values()].flat() },
  }
  return {
    svc, opened,
    get closed() { return closed },
    setMounted: (sid) => { mounted = sid },
    activeKind: () => activeRec()?.kind ?? null,
  }
}

test('P2 #17: 资源中心视图保持——无会话挂载打开发现页后，抑制窗失效多次泵不切回工作台', async () => {
  const { ui, ls } = loadClientWithDom()
  const rs = rightTabsStub()
  ui.setRightSvc(rs.svc)
  ui.RP.ready = true
  ui.setEdgePinSvc(() => {})
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-OLD' }))
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  const openedSessions = []
  ui.setUiWorkspaceSvc({ openSession: (sid) => { openedSessions.push(sid); rs.setMounted(sid); ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: sid })) } })
  ui.openResView({ name: '发现（附近智能体）', make: () => ({ tag: 'div', children: [] }) })
  assert.deepEqual(openedSessions, ['S-E'], '无会话面先打开钉存对外会话')
  await new Promise((r) => setTimeout(r, 320))
  assert.deepEqual(rs.opened, ['a2aRes'], '只打开资源 tab（未被工作台抢焦点）')
  assert.equal(rs.activeKind(), 'a2aRes', '右栏活动 tab=资源中心')
  // 真实时序：抑制窗内一泵拍记录 deferred，窗失效后补 sync（原缺陷触发路径）
  ui.rpPumpTick()
  ui.setRpResSuppressUntil(Date.now() - 1)
  for (let i = 0; i < 4; i += 1) ui.rpPumpTick()
  assert.equal(rs.activeKind(), 'a2aRes', '抑制窗失效后多次泵仍停留资源视图')
  assert.ok(!rs.opened.includes('a2aEdge'), '被动泵不再 openEdgeWorkbench 顶掉资源 tab')
})

test('P2 #18: 资源视图保持出口——显式入口行/选中线程/切会话后恢复工作台与联系人面板', async () => {
  const { ui, ls, mkEl, docRows } = loadClientWithDom()
  const rs = rightTabsStub('S-E')
  ui.setRightSvc(rs.svc)
  ui.RP.ready = true
  ui.setEdgePinSvc(() => {})
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-E' }))
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  ui.setUiWorkspaceSvc({ openSession: (sid) => { rs.setMounted(sid); ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: sid })) } })
  const nav = mkEl('nav'); nav.setAttribute('data-a2a-nav', '1')
  const pluginBtn = mkEl('button'); nav.appendChild(pluginBtn)
  docRows.push(nav, pluginBtn)
  ui.edgeEntryMount()
  const entryRow = nav.children[0]
  assert.ok(entryRow && entryRow.attrs['data-a2a-edge-entry'] !== undefined, '入口行已挂')
  // 1) 资源中心打开 → 点入口行 → 工作台（显式导航覆盖保持）
  ui.openResView({ name: '发现（附近智能体）', make: () => ({ tag: 'div', children: [] }) })
  assert.equal(rs.activeKind(), 'a2aRes', '资源 tab 当前活动')
  entryRow.click()
  assert.equal(rs.activeKind(), 'a2aEdge', '显式点入口行 → 工作台打开')
  // 2) 资源中心打开 → 显式选中联系人线程 → 联系人面板
  ui.openResView({ name: '能力声明与策略', make: () => ({ tag: 'div', children: [] }) })
  assert.equal(rs.activeKind(), 'a2aRes')
  ui.chooseThread({ deviceId: 'P1', threadKey: 't1', displayName: '小北', subject: 's' })
  assert.equal(rs.activeKind(), 'a2aContact', '显式选中线程 → 联系人面板')
  ui.threadClear()
  assert.equal(rs.activeKind(), 'a2aEdge', '清选中回对外语境 → 工作台')
  // 3) 资源中心打开 → 用户切到其他会话（上下文变化）→ 保持让位；回对外语境恢复工作台
  ui.openResView({ name: '发现（附近智能体）', make: () => ({ tag: 'div', children: [] }) })
  assert.equal(rs.activeKind(), 'a2aRes')
  rs.setMounted('S-OTHER')
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-OTHER' }))
  ui.rpPumpTick()
  assert.equal(rs.activeKind(), null, '切到其他会话后资源视图不再活动')
  rs.setMounted('S-E')
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-E' }))
  ui.rpPumpTick()
  assert.equal(rs.activeKind(), 'a2aEdge', '回对外语境 → 工作台恢复（保持已释放）')
})

// ── 客户端侧静态审查修复（P2 #7/#9/#10，2026-12-29）────────────────────────
test('P2 #7: 发现页配对提交态超时——确认窗后转「未确认，可重试」并恢复可点，重试仍走幂等 RPC', async () => {
  const { ui, intervals } = loadClientWithDom()
  const prevTtl = ui.PAIR_TUNING.confirmTtlMs
  ui.PAIR_TUNING.confirmTtlMs = 30
  try {
    const snapshot = {
      self: { displayName: '本机', fp: 'AAAABBBBCCCCDDDD' },
      group: '224.100.10.10', port: 50311,
      announceStatus: { state: 'stopped' },
      peers: [
        { deviceId: 'PEER-AAAA1111', displayName: '小北', trust: 'unverified', paired: false, ip: '192.168.1.9', pairPort: 50000, caps: ['chat'], pluginVer: '1.0', fp: '1234567890abcdef', seenMsAgo: 1000 },
      ],
    }
    const pairCalls = []
    let mode = 'ok'
    const call = (m, ...a) => {
      if (m === 'discoveryList') return Promise.resolve(snapshot)
      if (m === 'pairInitiate') {
        pairCalls.push(a[0])
        if (mode === 'ok') return Promise.resolve({ ok: true, requestId: 'pair-1' })
        if (mode === 'fail') return Promise.resolve({ ok: false, reason: 'peer rejected' })
        return Promise.resolve(null)
      }
      return Promise.resolve(null)
    }
    const root = ui.discoveryCenterView(call)
    await new Promise((r) => setTimeout(r, 10))
    const list = root.children[4]
    const status = root.children[5]
    const btnOf = (id) => findAllNodes(list, (n) => n.attrs?.['data-a2a-pair-btn'] === id && n.tag === 'button')
    const tickNow = async () => {
      list.children.length = 0
      const iv = intervals.filter((x) => x.ms === 3000).pop()
      assert.ok(iv, '发现页 3s tick 已注册')
      iv.fn()
      await new Promise((r) => setTimeout(r, 10))
    }
    const b1 = btnOf('PEER-AAAA1111')[0]
    assert.ok(b1, '未配对行有配对按钮')
    b1.click()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(b1.disabled, true, '提交后仍处「已提交」禁用态')
    assert.match(b1.textContent, /已提交/)
    // 超过确认窗 → 未确认，恢复可点
    await new Promise((r) => setTimeout(r, 50))
    await tickNow()
    const bU = btnOf('PEER-AAAA1111')
    assert.equal(bU.length, 1, '超时后仍只有一枚按钮')
    assert.equal(bU[0].disabled, false, '超时后按钮恢复可点（不再永久禁用）')
    assert.match(bU[0].textContent, /未确认，可重试/, '按钮文案明示未确认可重试')
    assert.match(status.textContent, /配对请求未确认/, '状态行明示未确认原因与重试')
    assert.equal(pairCalls.length, 1, '超时本身不自动重发')
    // 重试：再次点击走同一幂等 RPC
    mode = 'fail'
    bU[0].click()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(pairCalls.length, 2, '未确认态点击再次发起配对请求')
    const bFail = btnOf('PEER-AAAA1111')
    assert.equal(bFail[0].disabled, false, '重试失败后恢复可点')
    assert.match(status.textContent, /配对请求失败：peer rejected/)
    await tickNow()
    assert.equal(btnOf('PEER-AAAA1111')[0].textContent, '配对', '失败后重绘回到「配对」')
  } finally {
    ui.PAIR_TUNING.confirmTtlMs = prevTtl
  }
})

test('P2 #10: openResView 重试代际——等待期间切走上下文后旧重试不 openTab、不置 RP_RES_HOLD', async () => {
  const { ui, ls } = loadClientWithDom()
  ui.RP.ready = true
  let mounted = null
  const tabs = []
  ui.setRightSvc({
    openTab: (kind) => { if (!mounted) throw new Error('sidebarRight: no session surface is mounted'); tabs.push({ kind, sid: String(mounted) }) },
    closeIn: () => true,
    mounted: { getSnapshot: () => mounted },
    active: () => { const t = tabs.filter((x) => x.sid === String(mounted)).pop(); return t ? { kind: t.kind } : null },
    openTabs: { getSnapshot: () => tabs.map((t, i) => ({ kind: t.kind, sessionId: t.sid, tabId: i + 1 })) },
    openTabsEmpty: true,
  })
  ui.setEdgePinSvc(() => { })
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-OLD' }))
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  const openedSessions = []
  ui.setUiWorkspaceSvc({ openSession: (sid) => { openedSessions.push(sid); mounted = sid } })
  ui.openResView({ name: '发现（附近智能体）', make: () => ({ tag: 'div', children: [] }) })
  assert.deepEqual(openedSessions, ['S-E'], '无会话面先开钉存对外会话')
  // 等待 250ms 重试期间，用户切到其他会话
  mounted = 'S-OTHER'
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-OTHER' }))
  await new Promise((r) => setTimeout(r, 350))
  assert.equal(tabs.filter((t) => t.kind === 'a2aRes').length, 0, '旧重试不得打开资源 tab（覆盖用户当前会话右栏）')
  // 未被旧重试置 RP_RES_HOLD：回到对外语境后 rpSync 应正常开工作台
  mounted = 'S-E'
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-E' }))
  ui.rpSync()
  assert.ok(tabs.some((t) => t.kind === 'a2aEdge' && t.sid === 'S-E'), 'RP_RES_HOLD 未被旧重试污染，对外语境恢复工作台')
})

test('P2 #10b: 资源视图重试等待中显式点入口行——代际作废旧重试，工作台不被覆盖', async () => {
  const { ui, ls, mkEl, docRows } = loadClientWithDom()
  ui.RP.ready = true
  let mounted = null
  const tabs = []
  const svc = {
    openTab: (kind) => { if (!mounted) throw new Error('sidebarRight: no session surface is mounted'); tabs.push({ kind, sid: String(mounted) }) },
    closeIn: () => true,
    mounted: { getSnapshot: () => mounted },
    active: () => { const t = tabs.filter((x) => x.sid === String(mounted)).pop(); return t ? { kind: t.kind } : null },
    openTabs: { getSnapshot: () => tabs.map((t, i) => ({ kind: t.kind, sessionId: t.sid, tabId: i + 1 })) },
  }
  ui.setRightSvc(svc)
  ui.setEdgePinSvc(() => { })
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-OLD' }))
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  ui.setUiWorkspaceSvc({ openSession: (sid) => { mounted = sid; ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: sid })) } })
  const nav = mkEl('nav'); nav.setAttribute('data-a2a-nav', '1')
  const pluginBtn = mkEl('button'); nav.appendChild(pluginBtn)
  docRows.push(nav, pluginBtn)
  ui.edgeEntryMount()
  const entryRow = nav.children[0]
  assert.ok(entryRow && entryRow.attrs['data-a2a-edge-entry'] !== undefined, '入口行在案')
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-OLD' }))
  ui.openResView({ name: '发现（附近智能体）', make: () => ({ tag: 'div', children: [] }) })
  // openResView 已开会话面并挂起 250ms 重试；用户此刻显式点入口行回工作台
  entryRow.click()
  assert.ok(tabs.some((t) => t.kind === 'a2aEdge'), '入口行立即打开工作台')
  await new Promise((r) => setTimeout(r, 350))
  assert.equal(tabs.filter((t) => t.kind === 'a2aRes').length, 0, '旧资源重试已作废（上下文看似仍为目标也不得触发）')
  assert.equal(svc.active()?.kind, 'a2aEdge', '右栏最终停在对外工作台')
})

test('P2 #9: contactTitle/from 为 null 时 ensureThreadSession opts 省略 peerName（不发 null/undefined）', async () => {
  const { ui } = loadClientWithDom()
  const opened = []
  ui.setRightSvc({ openTab: () => { }, closeIn: () => true, mounted: { getSnapshot: () => 'sess' }, openTabs: { getSnapshot: () => [] } })
  ui.RP.ready = true
  ui.setUiWorkspaceSvc({ openSession: (sid) => { opened.push(sid) } })
  ui.SB.tab = 'agent'
  const calls = []
  ui.SB.call = (m, ...a) => { calls.push([m, ...a]); return Promise.resolve(m === 'ensureThreadSession' ? { sessionId: 'S-NULL' } : null) }
  const card = ui.ApprovalCard({
    a: { approvalId: 'apr-null', type: 'capability_call', risk: 'medium', threadKey: 't-null', fromDeviceId: 'PEER456', from: null, summary: null },
    busy: false, err: null, onDecide: () => { },
  })
  let btn = null
  walk(card, (e) => { if (e.t === 'button' && textsOf(e).join('').includes('查看相关会话')) btn = e })
  assert.ok(btn, '查看相关会话按钮在案')
  btn.p.onClick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(calls.length, 1, '走 ensureThreadSession 补绑定')
  const opts = calls[0][2]
  assert.equal(typeof opts, 'object')
  assert.ok(!('peerName' in opts), 'peerName 键省略（不传 null，也不传 undefined 被序列化丢失）')
  assert.ok(!Object.values(opts).some((v) => v == null), 'opts 无 null/undefined 值')
  assert.equal(opts.subject, '', 'subject 归一化为字符串')
  assert.deepEqual(opened, ['S-NULL'], '点击重绑路径稳定导航')
  // 队列行 peerName='' 同归一化为省略
  calls.length = 0
  ui.openQueueRow({ peerDeviceId: 'PEER456', threadKey: 't-empty', peerName: '', subject: '空主题' })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(calls.length, 1)
  assert.ok(!('peerName' in calls[0][2]), '空标题同样省略 peerName')
  assert.equal(calls[0][2].subject, '空主题')
})

// ── 客户端结构化日志（2026-12-29 日志系统单）──────────────────────────────
// uiLog: [a2a-ui] + 单行 JSON {ts,level,code,...}（与后端 [a2a-log] 对齐）；
// warn/error 恒输出；debug 默认静默由开关开启；凭据字段一律不落日志。
function makeCaptureConsole() {
  const lines = []
  const push = (stream, args) => lines.push({ stream, text: args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ') })
  return {
    lines,
    warn: (...a) => push('warn', a),
    error: (...a) => push('error', a),
    info: (...a) => push('info', a),
    debug: (...a) => push('debug', a),
    log: (...a) => push('log', a),
  }
}
const uiRecordsOf = (cap) => cap.lines
  .filter((l) => l.text.startsWith('[a2a-ui] '))
  .map((l) => ({ stream: l.stream, text: l.text, rec: JSON.parse(l.text.slice('[a2a-ui] '.length)) }))

test('L1: uiLog——[a2a-ui] 单行 JSON 结构 / 级别路由 / debug 开关 / 敏感字段拦截', () => {
  const cap = makeCaptureConsole()
  const { ui, win, ls } = loadClientWithDom({ console: cap })
  ui.uiLog('warn', 'ui_test_warn', { sid: 'S1', threadId: 't1', tab: 'agent', attempt: 2, error: 'boom', note: 'hello' })
  ui.uiLog('error', 'ui_test_error', { sid: 'S1', error: 'kaput' })
  const recs = uiRecordsOf(cap)
  assert.equal(recs.length, 2, 'warn/error 恒输出')
  assert.equal(recs[0].stream, 'warn', 'warn → console.warn')
  assert.equal(recs[1].stream, 'error', 'error → console.error')
  const w = recs[0].rec
  assert.equal(w.level, 'warn')
  assert.equal(w.code, 'ui_test_warn')
  assert.equal(w.sid, 'S1')
  assert.equal(w.threadId, 't1')
  assert.equal(w.tab, 'agent')
  assert.equal(w.attempt, 2)
  assert.equal(w.error, 'boom')
  assert.equal(w.note, 'hello')
  assert.match(w.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/, 'ts ISO 时间戳')
  assert.equal(recs[1].rec.level, 'error')
  assert.equal(recs[1].rec.code, 'ui_test_error')
  assert.ok(recs.every((r) => !r.text.includes('\n')), '单行 JSON 输出')
  // debug 默认静默；三种开关任一开启
  cap.lines.length = 0
  ui.uiLog('debug', 'ui_test_debug', { note: 'd' })
  assert.equal(uiRecordsOf(cap).length, 0, 'debug 默认静默')
  win.__A2A_UI_DEBUG__ = true
  ui.uiLog('debug', 'ui_test_debug', { note: 'd' })
  const dbg = uiRecordsOf(cap)
  assert.equal(dbg.length, 1, 'window.__A2A_UI_DEBUG__===true 开启 debug')
  assert.equal(dbg[0].stream, 'debug')
  win.__A2A_UI_DEBUG__ = false
  cap.lines.length = 0
  ls.setItem('a2a.uiDebug', '1')
  ui.uiLog('debug', 'ui_test_debug', { note: 'ls' })
  assert.equal(uiRecordsOf(cap).length, 1, "localStorage a2a.uiDebug='1' 开启 debug")
  ls.removeItem('a2a.uiDebug')
  const cap2 = makeCaptureConsole()
  const ctx2 = loadClientWithDom({ console: cap2, location: { search: '?a2aDebug=1' } })
  ctx2.ui.uiLog('debug', 'ui_test_debug', { note: 'url' })
  assert.equal(uiRecordsOf(cap2).length, 1, '?a2aDebug=1 开启 debug')
  // 凭据/敏感字段永不落日志
  cap.lines.length = 0
  ui.uiLog('warn', 'ui_test_redact', { token: 'secret-token-123', accessToken: 'atk', password: 'p@ss', authorization: 'Bearer xyz', safe: 'ok' })
  const rr = uiRecordsOf(cap)
  assert.equal(rr.length, 1)
  assert.equal(rr[0].rec.safe, 'ok')
  for (const k of ['token', 'accessToken', 'password', 'authorization']) {
    assert.ok(!(k in rr[0].rec), '敏感字段 ' + k + ' 不得进日志')
  }
  assert.ok(!rr[0].text.includes('secret-token-123') && !rr[0].text.includes('Bearer xyz'), '原始凭据不入输出')
})

test('L2: 关键失败路径产生结构化 code——threadSend / ensureThreadSession / openThreadCenter / openResView', async () => {
  const cap = makeCaptureConsole()
  const { ui, bodyKids } = loadClientWithDom({ console: cap })
  // threadSend 失败
  const r = await ui.sendThreadMessage(async () => { throw new Error('local write failed: enoent') }, { deviceId: 'PEER456', threadKey: 't-new', displayName: '小北', body: 'x' })
  assert.equal(r.ok, false)
  let recs = uiRecordsOf(cap)
  const send = recs.find((x) => x.rec.code === 'ui_thread_send_failed')
  assert.ok(send, 'threadSend 失败写日志')
  assert.equal(send.stream, 'error')
  assert.equal(send.rec.deviceId, 'PEER456')
  assert.equal(send.rec.threadId, 't-new')
  assert.match(send.rec.error, /local write failed/)
  // ensureThreadSession 抛错 → error 级
  cap.lines.length = 0
  ui.SB.call = () => Promise.reject(new Error('rpc down'))
  ui.openThreadCenter({ peerDeviceId: 'PEER1', threadKey: 't-err', subject: 's' })
  await new Promise((res) => setTimeout(res, 10))
  recs = uiRecordsOf(cap)
  const bindErr = recs.find((x) => x.rec.code === 'ui_ensure_thread_failed')
  assert.ok(bindErr, 'ensureThreadSession 抛错写日志')
  assert.equal(bindErr.stream, 'error')
  assert.equal(bindErr.rec.threadId, 't-err')
  assert.equal(bindErr.rec.error, 'rpc down')
  // ensureThreadSession 返回空（ghost/失效绑定）→ warn 级
  cap.lines.length = 0
  ui.SB.call = () => Promise.resolve(null)
  ui.openThreadCenter({ peerDeviceId: 'PEER1', threadKey: 't-ghost', subject: 's' })
  await new Promise((res) => setTimeout(res, 10))
  recs = uiRecordsOf(cap)
  const ghost = recs.find((x) => x.rec.code === 'ui_ensure_thread_failed')
  assert.ok(ghost, 'ghost/失效绑定写日志')
  assert.equal(ghost.stream, 'warn')
  assert.match(ghost.rec.note, /empty sessionId/)
  // 绑定成功但无会话服务 → open session failed
  cap.lines.length = 0
  ui.SB.call = () => Promise.resolve({ sessionId: 'S-1' })
  ui.openThreadCenter({ peerDeviceId: 'PEER1', threadKey: 't-open', subject: 's' })
  await new Promise((res) => setTimeout(res, 10))
  recs = uiRecordsOf(cap)
  const openFail = recs.find((x) => x.rec.code === 'ui_open_session_failed')
  assert.ok(openFail, 'openThreadCenter 无会话服务写日志')
  assert.equal(openFail.stream, 'warn')
  assert.equal(openFail.rec.sid, 'S-1')
  // openResView 无会话面且无法开会话 → 日志 + 原 toast 行为保持
  cap.lines.length = 0
  ui.SB.call = null
  ui.RP.ready = true
  ui.setRightSvc({
    openTab: () => { throw new Error('sidebarRight: no session surface is mounted') },
    closeIn: () => true,
    mounted: { getSnapshot: () => null },
    openTabs: { getSnapshot: () => [] },
  })
  ui.openResView({ name: '发现（附近智能体）', make: () => ({ tag: 'div', children: [] }) })
  recs = uiRecordsOf(cap)
  const resFail = recs.find((x) => x.rec.code === 'ui_open_session_failed' && x.rec.tab === 'a2aRes')
  assert.ok(resFail, 'openResView 失败路径写日志')
  assert.equal(resFail.stream, 'warn')
  assert.ok(bodyKids.some((c) => 'data-a2a-toasts' in (c.attrs ?? {})), 'toast 行为保持')
})

test('L3: 发现页配对失败/确认超时产生结构化 code（ui_pair_initiate_failed / ui_pair_initiate_timeout）', async () => {
  const cap = makeCaptureConsole()
  const { ui, intervals } = loadClientWithDom({ console: cap })
  const prevTtl = ui.PAIR_TUNING.confirmTtlMs
  ui.PAIR_TUNING.confirmTtlMs = 20
  try {
    const snapshot = {
      self: { displayName: '本机', fp: 'AAAABBBBCCCCDDDD' },
      group: '224.100.10.10', port: 50311,
      announceStatus: { state: 'stopped' },
      peers: [{ deviceId: 'PEER-X', displayName: '小北', trust: 'unverified', paired: false, ip: '192.168.1.9', pairPort: 50000, caps: [], pluginVer: '1.0', fp: 'abcdef1234567890', seenMsAgo: 1000 }],
    }
    let mode = 'ok'
    const call = (m, ...a) => {
      if (m === 'discoveryList') return Promise.resolve(snapshot)
      if (m === 'pairInitiate') {
        if (mode === 'fail') return Promise.resolve({ ok: false, reason: 'peer rejected' })
        if (mode === 'reject') return Promise.reject(new Error('network reset'))
        return Promise.resolve({ ok: true, requestId: 'p1' })
      }
      return Promise.resolve(null)
    }
    const root = ui.discoveryCenterView(call)
    await new Promise((r) => setTimeout(r, 10))
    const list = root.children[4]
    const btnOf = () => findAllNodes(list, (n) => n.attrs?.['data-a2a-pair-btn'] === 'PEER-X' && n.tag === 'button')
    // 成功提交 → 确认窗超时 → timeout 日志
    btnOf()[0].click()
    await new Promise((r) => setTimeout(r, 10))
    await new Promise((r) => setTimeout(r, 35))
    list.children.length = 0
    const iv = intervals.filter((x) => x.ms === 3000).pop()
    assert.ok(iv, '发现页 3s tick 已注册')
    iv.fn()
    await new Promise((r) => setTimeout(r, 10))
    let recs = uiRecordsOf(cap)
    const tmo = recs.find((x) => x.rec.code === 'ui_pair_initiate_timeout')
    assert.ok(tmo, '确认窗超时写日志')
    assert.equal(tmo.stream, 'warn')
    assert.equal(tmo.rec.deviceId, 'PEER-X')
    // ok:false → warn 级失败日志
    mode = 'fail'
    cap.lines.length = 0
    btnOf()[0].click()
    await new Promise((r) => setTimeout(r, 10))
    recs = uiRecordsOf(cap)
    const f1 = recs.find((x) => x.rec.code === 'ui_pair_initiate_failed')
    assert.ok(f1, 'pairInitiate ok:false 写日志')
    assert.equal(f1.stream, 'warn')
    assert.equal(f1.rec.error, 'peer rejected')
    // 抛错 → error 级失败日志
    mode = 'reject'
    cap.lines.length = 0
    btnOf()[0].click()
    await new Promise((r) => setTimeout(r, 10))
    recs = uiRecordsOf(cap)
    const f2 = recs.find((x) => x.rec.code === 'ui_pair_initiate_failed')
    assert.ok(f2, 'pairInitiate 抛错写日志')
    assert.equal(f2.stream, 'error')
    assert.equal(f2.rec.error, 'network reset')
  } finally {
    ui.PAIR_TUNING.confirmTtlMs = prevTtl
  }
})

test('P3-6: 队列轮询档位——待处理/处理中走 2s 快档；空闲/终态 30s', () => {
  const { queuePollIntervalMs } = loadClient().__ui
  // 拒绝审批卡后的真机缺陷：inbound「待处理」未纳入快判定，旧行滞留 30s
  assert.equal(queuePollIntervalMs({ inbound: [{ status: '待处理', state: 'open' }] }), 2000, 'inbound 待处理 → 2s 快档')
  assert.equal(queuePollIntervalMs({ outbound: [{ status: 'pending' }] }), 2000, 'outbound pending → 2s 快档')
  assert.equal(queuePollIntervalMs({ inbound: [{ status: 'x', state: 'pending' }] }), 2000, 'state=pending → 2s 快档')
  assert.equal(queuePollIntervalMs({ outbound: [{ status: '处理中' }] }), 2000, '处理中 → 2s 快档（既有行为保持）')
  assert.equal(queuePollIntervalMs({ outbound: [{ status: 'running' }] }), 2000, 'running → 2s 快档（既有行为保持）')
  assert.equal(queuePollIntervalMs({ outbound: [{ status: 'done', state: 'done' }], inbound: [] }), 30000, '终态 → 30s 慢档')
  assert.equal(queuePollIntervalMs({ outbound: [], inbound: [] }), 30000, '空队列 → 30s 慢档')
  assert.equal(queuePollIntervalMs(null), 30000, '无快照 → 30s 慢档')
  // 第 7 轮真机复验：A 发起行出站中间态/非终态（已发出/已送达/state=open）→ 2s 快档
  assert.equal(queuePollIntervalMs({ outbound: [{ status: '已发出', state: 'open' }] }), 2000, 'outbound 已发出(state=open) → 2s 快档')
  assert.equal(queuePollIntervalMs({ outbound: [{ status: '已送达', state: 'open' }] }), 2000, 'outbound 已送达(state=open) → 2s 快档')
  assert.equal(queuePollIntervalMs({ outbound: [{ state: 'open' }] }), 2000, 'outbound state=open → 2s 快档')
  assert.equal(queuePollIntervalMs({ outbound: [{ status: 'queued', state: 'open' }] }), 2000, 'outbound queued 兼容 → 2s 快档')
  assert.equal(queuePollIntervalMs({ inbound: [{ status: '已送达', state: 'open' }] }), 2000, 'inbound 已送达 → 2s 快档')
  // 终态仍 30s（含 state=open 误挂终态的旧宿主组合，防空转快轮询）
  for (const st of ['done', 'expired', 'aborted', 'replied', 'rejected', 'failed', '失败', '已回复']) {
    assert.equal(queuePollIntervalMs({ outbound: [{ status: st }], inbound: [] }), 30000, '终态 ' + st + ' → 30s 慢档')
    assert.equal(queuePollIntervalMs({ outbound: [{ status: st, state: 'open' }], inbound: [] }), 30000, '终态 ' + st + '(state=open) → 30s 慢档')
  }
  assert.equal(queuePollIntervalMs({ outbound: [{ status: 'x', state: 'expired' }] }), 30000, 'state=expired → 30s 慢档')
  assert.equal(queuePollIntervalMs({ outbound: [{ status: 'x', state: 'aborted' }] }), 30000, 'state=aborted → 30s 慢档')
})

test('P3-6: approvalDecide 成功触发立即队列刷新（刷新失败不打断裁定/不清旧队列）', async () => {
  const { approvalDecideFlow, refreshQueueNow } = loadClient().__ui
  const calls = []
  let snap = { outbound: [], inbound: [{ status: '待处理' }] }
  const call = (m, ...a) => {
    calls.push([m, ...a])
    if (m === 'approvalDecide') return Promise.resolve({ ok: true })
    if (m === 'queueSnapshot') return Promise.resolve(snap)
    return Promise.resolve(null)
  }
  const states = { busy: null, err: null }
  const setBusy = (v) => { states.busy = v }
  const setErrById = (updater) => { states.err = updater({ ID1: { reason: 'old' } }) }
  await approvalDecideFlow({
    call, id: 'ID1', decision: 'rejected', setBusy, setErrById,
    refreshQueue: () => refreshQueueNow(call, (q) => { snap = q }),
  })
  assert.deepEqual(calls.map((c) => c[0]), ['approvalDecide', 'queueSnapshot'], '裁定成功后立即拉 queueSnapshot（不等 30s 档）')
  assert.equal(states.busy, false, 'busy 复位')
  assert.equal(states.err.ID1, null, '成功清除该卡错误态')
  // 失败路径：不触发刷新，保留错误原因
  calls.length = 0
  await approvalDecideFlow({
    call: () => Promise.resolve({ ok: false, reason: 'stale' }),
    id: 'ID2', decision: 'approved', setBusy: () => { }, setErrById,
    refreshQueue: () => { calls.push(['refresh']) },
  })
  assert.deepEqual(calls, [], '裁定失败不触发队列刷新')
  assert.equal(states.err.ID2.reason, 'stale', '失败原因上屏')
  // refreshQueueNow 抛错：不向调用方冒泡，保留上一次队列数据
  let kept = { outbound: [{ status: '待处理' }] }
  const r = await refreshQueueNow(() => Promise.reject(new Error('rpc down')), (q) => { kept = q })
  assert.equal(r, null, '刷新失败吞为 null（不打断裁定成功路径）')
  assert.equal(kept.inbound?.[0]?.status ?? kept.outbound[0].status, '待处理', '刷新失败不清空旧队列（下一次轮询兜底）')
})

test('L4: 源码静态面——无裸 console.warn(\'[a2a]\') 残留，关键失败 code 在案', () => {
  assert.ok(!/console\.warn\(\s*['"]\[a2a\]/.test(SRC), '裸 [a2a] console.warn 已清零')
  assert.ok(!/console\.warn\(\s*['"]\[a2a-ui\]/.test(SRC), 'uiLog 统一入口（[a2a-ui] 前缀只在其内部拼装）')
  for (const code of [
    'ui_thread_send_failed', 'ui_draft_mount_failed', 'ui_draft_mount_skipped',
    'ui_pin_failed', 'ui_entry_row_absent', 'ui_open_session_failed',
    'ui_ensure_thread_failed', 'ui_workspace_row_absent',
    'ui_right_tab_inject_timeout', 'ui_right_tab_open_failed', 'ui_approval_decide_failed',
    'ui_queue_refresh_failed',
    'ui_tab_register_failed', 'ui_tab_body_register_failed', 'ui_right_tab_inject_unavailable',
    'ui_pair_initiate_failed', 'ui_pair_initiate_timeout', 'ui_discovery_list_failed',
  ]) {
    assert.ok(SRC.includes("'" + code + "'"), '失败 code 在案: ' + code)
  }
})

// ── r12 UI 侧修复回归（2026-12-30）：G1/G4-N/H3 双 tab 熄灭 · G2/G2-N 出口高亮 · G3 Esc 关闭 ──
test('UI-R12-1 (G1/G4-N/H3): 对外语境双 tab 熄灭——入口 click + ensureEdgePinned 每次派生 + 语境切换清 tab', async () => {
  const { ui, ls, docRows, mkEl } = loadClientWithDom()
  const nav = mkEl('nav'); nav.setAttribute('data-a2a-nav', '1')
  const pluginBtn = mkEl('button'); nav.appendChild(pluginBtn)
  docRows.push(nav, pluginBtn)
  const opened = []
  ui.setUiWorkspaceSvc({ openSession: (sid) => { opened.push(sid); ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: sid })) } })
  ui.setRightSvc({ openTab: () => { }, closeIn: () => true, mounted: { getSnapshot: () => 'S-E' }, openTabs: { getSnapshot: () => [] } })
  ui.RP.ready = true
  const tU = mkEl('button'); const tA = mkEl('button')
  ui.SB.tabUser = tU; ui.SB.tabAgent = tA
  ui.setEdgePinSvc(() => { })
  // 冷启动/回入口：ensureEdgePinned 每次 edgeCurrentNow() 均应用熄灭（不再仅 isNew）
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-E' }))
  ui.sbSetTab('user') // 显式浏览列表：user 亮
  assert.equal(tU.attrs['data-active'], '1', '前置：点 user tab 亮')
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(ui.SB.dimList, true, 'ensureEdgePinned：当前==对外 sid → dimList=true')
  assert.equal(tU.attrs['data-active'], '0', 'ensureEdgePinned：user tab 熄')
  assert.equal(tA.attrs['data-active'], '0', 'ensureEdgePinned：agent tab 熄')
  // 入口 click：显式进对外语境 → 双 tab 熄（与 pinClickHookArm 同口径）
  ui.sbSetTab('agent')
  assert.equal(tA.attrs['data-active'], '1', '前置：点 agent tab 亮')
  ui.edgeEntryMount()
  const row = nav.children[0]
  row.click()
  assert.deepEqual(opened, ['S-E'], '入口点击=openSession(S-E)')
  assert.equal(ui.SB.dimList, true, '入口点击：dimList=true')
  assert.equal(tU.attrs['data-active'], '0', '入口点击：user tab 熄')
  assert.equal(tA.attrs['data-active'], '0', '入口点击：agent tab 熄')
  // 非对外语境：ensureEdgePinned 不得凭空压掉浏览列表高亮
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-OTHER' }))
  ui.sbSetTab('user')
  assert.equal(tU.attrs['data-active'], '1', '前置：其他会话点 user tab 亮')
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(ui.SB.dimList, false, '当前!=对外 sid → ensure 不压列表态')
  assert.equal(tU.attrs['data-active'], '1', '其他会话 user tab 高亮保留')
})

test('UI-R12-2 (G2/G2-N): 宿主新会话出口——入口 active 只认当前 sid、不扫全 body；语境离开清 tab 残留', async () => {
  const { ui, ls, docRows, mkEl, body, mainStub } = loadClientWithDom()
  const nav = mkEl('nav'); nav.setAttribute('data-a2a-nav', '1')
  const pluginBtn = mkEl('button'); nav.appendChild(pluginBtn)
  docRows.push(nav, pluginBtn)
  const opened = []
  ui.setRightSvc({ openTab: (k) => opened.push(k), closeIn: () => true, mounted: { getSnapshot: () => 'sess' }, openTabs: { getSnapshot: () => [] } })
  ui.RP.ready = true
  ui.setEdgePinSvc(() => { })
  const tU = mkEl('button'); const tA = mkEl('button')
  ui.SB.tabUser = tU; ui.SB.tabAgent = tA
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-E' }))
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  ui.edgeEntryMount()
  const row = nav.children[0]
  ui.edgeEntrySync()
  assert.equal(row.attrs['data-a2a-entry-active'], '1', '对外会话：入口亮')
  // 泵记录当前语境=edge；用户点 agent tab 浏览列表 → agent 亮
  ui.rpPumpTick()
  ui.sbSetTab('agent')
  assert.equal(tA.attrs['data-active'], '1', '前置：点 agent tab 亮')
  // 点宿主新会话：current sid 变 S-NEW，中区 hero 仍含 edge-collab-agent（新会话 preset）
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-NEW' }))
  mainStub.innerText = '探索未至之境\n预览版\n对外工作区\nedge-collab-agent\n描述你想要构建的内容'
  body.textContent = '探索未至之境 预览版 对外工作区 edge-collab-agent 描述你想要构建的内容'
  ui.rpPumpTick()
  assert.equal(row.attrs['data-a2a-entry-active'], '0', '新会话出口：入口熄（不因 hero 预设 chip 误亮）')
  assert.ok(!String(row.className).includes('a2a-entry-active'), '新会话出口：active class 摘除')
  assert.equal(tU.attrs['data-active'], '0', '新会话路由变化：user tab 清残留')
  assert.equal(tA.attrs['data-active'], '0', '新会话路由变化：agent tab 清残留')
  assert.ok(opened.includes('a2aEdge'), '对外语境期间打开过工作台')
  // 非对外会话里点 tab 浏览：语境键未变，泵不顶掉
  ui.sbSetTab('user')
  assert.equal(tU.attrs['data-active'], '1', '非对外会话点 user tab 亮')
  ui.rpPumpTick()
  assert.equal(tU.attrs['data-active'], '1', '语境未变：浏览高亮不被泵顶掉')
})

test('UI-R12-3 (G3): 资源视图 Esc 关闭并复位工作台——ResViewHost 挂载注册 / 卸载解绑 / 幂等不叠监听', async () => {
  const { ui, ls, kd, fire, mkEl, effectCleanups } = loadClientWithDom()
  const rs = rightTabsStub('sess')
  ui.setRightSvc(rs.svc)
  ui.RP.ready = true
  ui.setEdgePinSvc(() => { })
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-E' }))
  rs.svc.openTab('a2aRes') // 资源中心打开（当前活动 tab=资源）
  assert.equal(rs.activeKind(), 'a2aRes', '前置：资源 tab 活动')
  const tU = mkEl('button'); const tA = mkEl('button')
  ui.SB.tabUser = tU; ui.SB.tabAgent = tA
  ui.sbSetTab('agent')
  assert.equal(tA.attrs['data-active'], '1', '前置：agent tab 残留亮')
  ui.ResViewHost() // 模拟挂载
  assert.equal(kd.capture.length, 1, 'ResViewHost 挂载注册 Escape 监听')
  ui.ResViewHost() // 再次挂载幂等
  assert.equal(kd.capture.length, 1, '重复挂载不叠监听')
  fire({ key: 'Escape' })
  assert.equal(rs.closed, 1, 'Escape 关闭资源 tab（closeIn）')
  assert.equal(rs.activeKind(), 'a2aEdge', 'Escape 后复位工作台（右栏活动=a2aEdge）')
  assert.equal(ui.SB.dimList, true, '复位对外语境：dimList=true')
  assert.equal(tU.attrs['data-active'], '0', '复位：user tab 熄')
  assert.equal(tA.attrs['data-active'], '0', '复位：agent tab 熄')
  // 活动 tab 已是工作台（非资源）→ Esc 不抢（不重复关闭）
  const openedN = rs.opened.length
  fire({ key: 'Escape' })
  assert.equal(rs.closed, 1, '非资源活动 tab：Esc 不触发关闭')
  assert.equal(rs.opened.length, openedN, '非资源活动 tab：Esc 不重复开 tab')
  // 卸载清理：cleanup 成对移除监听
  for (const fn of effectCleanups) fn()
  assert.equal(kd.capture.length, 0, 'ResViewHost 卸载清理监听（不泄漏）')
  fire({ key: 'Escape' })
  assert.equal(rs.closed, 1, '解绑后 Esc 零副作用')
})

test('UI-B6: 弃钉/重建换新 sid——宿主 unpinSession 同步取消旧 sid 与死 pin id（不动其他置顶）', async () => {
  const { ui } = loadClientWithDom()
  let pins = ['S-OLD', 'S-USER']
  const unpinned = []
  let sessionsSnap = { phase: 'ready', ids: ['S-OLD', 'S-NEW', 'S-USER'], byId: { 'S-OLD': {}, 'S-NEW': {}, 'S-USER': {} } }
  const svc = {
    pinSession: (sid) => { if (!pins.includes(sid)) pins = [sid, ...pins] },
    unpinSession: (sid) => { unpinned.push(sid); pins = pins.filter((x) => x !== sid); return Promise.resolve() },
    workspaces: { list: { getSnapshot: () => ({ items: [], pinnedSessionIds: [...pins], archivedSessionIds: [] }) } },
    sessions: { list: { getSnapshot: () => sessionsSnap } },
    openSession: () => { },
  }
  ui.setUiWorkspaceSvc(svc)
  ui.setRightSvc({ openTab: () => { }, closeIn: () => true, mounted: { getSnapshot: () => 'S-OLD' }, openTabs: { getSnapshot: () => [] } })
  ui.RP.ready = true
  // 首次锚定 S-OLD
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-OLD' }))
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(ui.EDGE_SID, 'S-OLD')
  assert.deepEqual(unpinned, [], '首次锚定不取消任何置顶')
  // 重建/弃钉换新会话 S-NEW → 旧 S-OLD 同步取消置顶（宿主 unpinSession）
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-NEW' }))
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(ui.EDGE_SID, 'S-NEW')
  assert.ok(unpinned.includes('S-OLD'), '换 sid：旧 sid 调宿主 unpinSession')
  assert.ok(pins.includes('S-NEW'), '新 sid 仍置顶')
  assert.ok(pins.includes('S-USER'), '用户其他置顶不动')
  // 宿主 pin 集残留死 sid（已删会话）→ 泵清理，只动死 id
  pins = ['S-DEAD', 'S-NEW', 'S-USER']
  sessionsSnap = { phase: 'ready', ids: ['S-NEW', 'S-USER'], byId: { 'S-NEW': {}, 'S-USER': {} } }
  unpinned.length = 0
  ui.rpPumpTick()
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(unpinned, ['S-DEAD'], '死 pin id（会话已删）被 unpin，且只动死 id')
  assert.ok(pins.includes('S-NEW') && pins.includes('S-USER'), '存活置顶保留')
  ui.rpPumpTick(); ui.rpPumpTick()
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(unpinned, ['S-DEAD'], '死 id 清理后幂等不重复调用')
  // sessions 列表未就绪 → 不误清
  pins = ['S-MAYBE']; unpinned.length = 0
  sessionsSnap = { phase: 'loading', ids: [], byId: {} }
  ui.rpPumpTick()
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(unpinned, [], '列表未就绪不误删置顶')
})

// ── r19 多版本兼容修复回归（2026-12-30）────────────────────────────────────
const textOfDom = (el) => {
  const out = []
  const rec = (n) => {
    if (!n) return
    if (typeof n === 'string' || typeof n === 'number') { out.push(String(n)); return }
    if (typeof n.textContent === 'string' && n.textContent) out.push(n.textContent)
    for (const c of (n.children ?? [])) rec(c)
  }
  rec(el)
  return out.join(' ')
}

test('R19-1a: 入口结构探测多 hash 前缀（CLI hHd-Xa / D18 bJOniG / NEXT OpoS0a）——不硬编码前缀、真实 nav 胜出、点击进钉存会话', async () => {
  assert.ok(!SRC.includes("querySelector('nav.hHd-Xa_panelList')"), '入口探测不再硬编码 CLI hash 类名')
  assert.ok(SRC.includes("querySelectorAll('[class*=\"_panelList\"]')"), '按 _panelList 后缀/包含匹配导航列表')
  for (const prefix of ['hHd-Xa', 'bJOniG', 'OpoS0a']) {
    const { ui, docRows, mkEl } = loadClientWithDom()
    // 诱饵：非 nav 的 panelList 候选（无 panelRow 行、无 nav 语义），真实侧栏应胜出
    const decoy = mkEl('div'); decoy.className = 'zzz_panelList'
    const decoyChild = mkEl('span'); decoyChild.textContent = '诱饵'; decoy.appendChild(decoyChild)
    const nav = mkEl('nav'); nav.className = `${prefix}_panelList`
    const pluginBtn = mkEl('button'); pluginBtn.className = `${prefix}_panelRow`; pluginBtn.textContent = '插件'
    nav.appendChild(pluginBtn)
    docRows.push(decoy, decoyChild, nav, pluginBtn)
    const opened = []
    const rs = rightTabsStub('S-E')
    ui.setRightSvc(rs.svc)
    ui.RP.ready = true
    ui.setUiWorkspaceSvc({ openSession: (sid) => { opened.push(sid) } })
    ui.setEdgePinSvc(() => {})
    ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
    await new Promise((r) => setTimeout(r, 30))
    ui.edgeEntryMount()
    const row = nav.children[0]
    assert.ok(row && row.attrs['data-a2a-edge-entry'] !== undefined, `${prefix}: 入口行插在真实 nav 首位（候选选择正确）`)
    assert.ok(String(row.className).includes(`${prefix}_panelRow`), `${prefix}: 行样式类沿用宿主 hash 前缀`)
    const titleNode = row.children.find((c) => String(c.className).includes(`${prefix}_panelTitle`))
    assert.ok(titleNode, `${prefix}: 标题用宿主同前缀 panelTitle`)
    assert.equal(decoy.children.some((c) => 'data-a2a-edge-entry' in (c.attrs ?? {})), false, `${prefix}: 诱饵容器不挂入口`)
    row.click()
    assert.deepEqual(opened, ['S-E'], `${prefix}: 点击入口=openSession(钉存 sid)`)
  }
})

test('R19-1b: 新 hash 宿主激活面板行后缀识别——入口互斥熄灭、宿主行不被删（R13-A3 不回归）', async () => {
  const prefix = 'OpoS0a'
  const { ui, ls, docRows, mkEl } = loadClientWithDom()
  const nav = mkEl('nav'); nav.className = `${prefix}_panelList`
  const hostPlugin = mkEl('button'); hostPlugin.className = `${prefix}_panelRow ${prefix}_panelActive`
  hostPlugin.setAttribute('aria-current', 'page'); hostPlugin.textContent = '插件'
  const hostIcon = mkEl('button'); hostIcon.className = `${prefix}_panelRow`; hostIcon.textContent = '插件图标'
  nav.appendChild(hostPlugin); nav.appendChild(hostIcon)
  docRows.push(nav, hostPlugin, hostIcon)
  const rs = rightTabsStub('S-N')
  ui.setRightSvc(rs.svc)
  ui.RP.ready = true
  ui.setEdgePinSvc(() => {})
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-N' }))
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-N' }))
  await new Promise((r) => setTimeout(r, 30))
  ui.edgeEntryMount()
  const entry = nav.children[0]
  assert.ok(entry && entry.attrs['data-a2a-edge-entry'] !== undefined, '入口行在案')
  ui.edgeEntrySync()
  assert.equal(entry.attrs['data-a2a-entry-active'], '0', '新 hash 宿主面板激活 → 入口熄（后缀匹配生效）')
  hostPlugin.className = `${prefix}_panelRow`
  hostPlugin.removeAttribute('aria-current')
  ui.edgeEntrySync()
  assert.equal(entry.attrs['data-a2a-entry-active'], '1', '宿主退出面板激活 → 入口亮')
  ui.pinGuard()
  assert.ok(nav.children.includes(hostPlugin) && nav.children.includes(hostIcon), '宿主原生行全程保留（只认插件自有标记）')
  const entries = nav.children.filter((c) => 'data-a2a-edge-entry' in (c.attrs ?? {}))
  assert.equal(entries.length, 1, '入口行唯一')
})

test('R20-1: NEXT Desktop DIV.panelEntry 行 + 末尾 SPAN 更多——入口插到首行（插件之前），不删改宿主行', async () => {
  // r20 真机：NEXT 侧栏行是 DIV.panelEntry（非 button/span），旧锚点误选末尾 SPAN.更多
  // → 入口落到 index=2。锚点必须取首个真实面板行，并排除「更多」与自有标记行。
  for (const rowCls of ['OpoS0a_panelEntry OpoS0a_panelEntryWide', 'panelEntry']) {
    const { ui, docRows, mkEl } = loadClientWithDom()
    const nav = mkEl('nav'); nav.className = 'OpoS0a_panelList'
    const pluginRow = mkEl('div'); pluginRow.className = rowCls; pluginRow.textContent = '插件'
    const autoRow = mkEl('div'); autoRow.className = rowCls; autoRow.textContent = '自动化任务'
    const more = mkEl('span'); more.className = 'vcKAfa_root OpoS0a_moreAnchor'; more.textContent = '更多'
    nav.appendChild(pluginRow); nav.appendChild(autoRow); nav.appendChild(more)
    docRows.push(nav, pluginRow, autoRow, more)
    ui.setUiWorkspaceSvc({ openSession: () => { } })
    ui.setEdgePinSvc(() => { })
    ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-NEXT' }))
    await new Promise((r) => setTimeout(r, 30))
    ui.edgeEntryMount()
    const entry = nav.children[0]
    assert.ok(entry && entry.attrs['data-a2a-edge-entry'] !== undefined, `${rowCls}: 入口在 nav 首行`)
    assert.equal(nav.children.length, 4, `${rowCls}: 宿主 3 行全保留`)
    assert.equal(nav.children[1], pluginRow, `${rowCls}: 插件行紧随入口`)
    assert.equal(nav.children[2], autoRow, `${rowCls}: 自动化任务行顺序不变`)
    assert.equal(nav.children[3], more, `${rowCls}: 更多仍居末尾`)
    assert.equal(nav.children.filter((c) => 'data-a2a-edge-entry' in (c.attrs ?? {})).length, 1, `${rowCls}: 入口唯一`)
    // 旧错位态（入口在 index=2）重挂后归位首行，仍只移动自有行
    nav.insertBefore(entry, more)
    assert.equal(nav.children.indexOf(entry), 2, `${rowCls}: 构造旧错位态`)
    ui.edgeEntryMount()
    assert.equal(nav.children[0], entry, `${rowCls}: 重挂归位首行`)
    assert.equal(nav.children.length, 4, `${rowCls}: 重挂不增删宿主行`)
    assert.equal(nav.children[3], more, `${rowCls}: 更多仍在末尾`)
  }
})

test('R19-2a: 无侧栏 nav 容器时兜底入口——立即可见可点进钉存会话、nav 恢复后回归 nav（不静默无入口）', async () => {
  const { ui, ls, bodyKids, docRows, mkEl } = loadClientWithDom()
  const opened = []
  const rs = rightTabsStub('S-STD')
  ui.setRightSvc(rs.svc)
  ui.RP.ready = true
  ui.setUiWorkspaceSvc({ openSession: (sid) => { opened.push(sid); ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: sid })) } })
  ui.setEdgePinSvc(() => {})
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-STD' })) // 刷新后宿主默认新建标准会话
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  ui.edgeEntryMount()
  const fbRow = bodyKids.find((e) => e.attrs && 'data-a2a-fallback-entry' in e.attrs)
  assert.ok(fbRow, '无 nav 时挂浮动兜底入口（data-a2a-edge-entry）')
  assert.ok('data-a2a-edge-entry' in fbRow.attrs, '兜底入口带统一入口标记')
  assert.equal(ui.edgeCurrentNow(), false, '刷新后停在标准会话')
  fbRow.click()
  assert.deepEqual(opened, ['S-E'], '点击兜底入口 → 进入钉存 edge 会话')
  assert.equal(ui.currentSessionIdNow(), 'S-E')
  ui.edgeEntrySync()
  assert.equal(fbRow.attrs['data-a2a-entry-active'], '1', '兜底入口同样只读派生 active')
  // 宿主侧栏稍后出现 → 下次挂载迁回 nav 并移除浮动入口
  const nav = mkEl('nav'); nav.className = 'bJOniG_panelList'
  const pluginBtn = mkEl('button'); pluginBtn.className = 'bJOniG_panelRow'; pluginBtn.textContent = '插件'
  nav.appendChild(pluginBtn); docRows.push(nav, pluginBtn)
  ui.edgeEntryMount()
  assert.ok(nav.children[0] && nav.children[0].attrs['data-a2a-edge-entry'] !== undefined, 'nav 出现后入口迁入 nav 首行')
  assert.equal(fbRow.isConnected, false, '浮动兜底入口退场（唯一入口）')
})

test('R19-4a: 旧 host 无 sidebarRight 兜底 UI——待办徽标/配对卡指纹/批准拒绝点击调用 approvalDecide', async () => {
  const { ui, conn, bodyKids } = loadClientWithDom()
  const calls = []
  const pending = [
    { approvalId: 'apr-pair', type: 'pairing', risk: 'high', from: '小北', fromDeviceId: 'PEER-1', requestedAt: '2026-12-30T01:00:00Z', summary: '请求与本设备配对', pairing: { fpGrouped: 'ABCD EFGH IJKL', caps: ['chat', 'files'] } },
    { approvalId: 'apr-exc', type: 'capability_call', risk: 'medium', from: '小南', fromDeviceId: 'PEER-2', threadKey: 't-1', requestedAt: '2026-12-30T01:01:00Z', summary: '调用 write_file' },
  ]
  const call = (m, ...a) => {
    calls.push([m, ...a])
    if (m === 'approvalList') return Promise.resolve({ pending: pending.slice(), badge: pending.length, closed: [] })
    if (m === 'approvalDecide') return Promise.resolve({ ok: true })
    if (m === 'queueSnapshot') return Promise.resolve({ outbound: [{ threadKey: 't-q', peerName: '小北', subject: '队列任务', status: 'queued', lastAt: '2026-12-30T01:02:00Z' }], inbound: [] })
    if (m === 'pipelineStatus') return Promise.resolve({ self: { phase: 'idle', queueDepth: 0 } })
    return Promise.resolve(null)
  }
  conn.LIVE.approvals = { pending: pending.slice(), badge: pending.length }
  const okEnable = ui.enableFallbackUi(call)
  assert.equal(okEnable, true, 'sidebarRight 不可用 → 启用兜底 UI')
  assert.equal(ui.RP.fallbackUi, true)
  const toggle = bodyKids.find((e) => e.attrs && 'data-a2a-fallback-toggle' in e.attrs)
  const host = bodyKids.find((e) => e.attrs && 'data-a2a-fallback-panel' in e.attrs)
  assert.ok(toggle && host, '兜底切换钮+抽屉容器已挂页面')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(host.attrs['data-open'], '1', '有待办自动展开工作台卡面（旧 host 可见）')
  const badge = findAllNodes(toggle, (n) => n.attrs?.['data-a2a-fallback-badge'] !== undefined)[0]
  assert.equal(badge.textContent, '2', '兜底钮徽标=待办数')
  assert.equal(badge.style.display, '', '有待办徽标可见')
  const cards = findAllNodes(ui.FB.body, (n) => n.attrs?.['data-a2a-fb-approval'] !== undefined)
  assert.equal(cards.length, 2, '待审批卡渲染（配对卡+例外卡）')
  const pairCard = cards.find((c) => c.attrs['data-approval-id'] === 'apr-pair')
  assert.ok(pairCard, '配对审批卡在案')
  assert.match(textOfDom(pairCard), /ABCD EFGH IJKL/, '配对卡展示对端指纹')
  assert.match(textOfDom(pairCard), /chat、files/, '配对卡展示声明能力')
  // 批准配对
  const approve = findAllNodes(pairCard, (n) => n.attrs?.['data-a2a-fb-approve'] !== undefined)[0]
  assert.ok(approve, '配对卡有批准按钮')
  approve.click()
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(calls.some((c) => c[0] === 'approvalDecide' && c[1] === 'apr-pair' && c[2] === 'approved'), '点击批准调用 approvalDecide(apr-pair, approved)')
  // 拒绝例外卡（重绘后重新取节点）
  const cards2 = findAllNodes(ui.FB.body, (n) => n.attrs?.['data-a2a-fb-approval'] !== undefined)
  const excCard = cards2.find((c) => c.attrs['data-approval-id'] === 'apr-exc')
  assert.ok(excCard, '例外审批卡在案')
  const reject = findAllNodes(excCard, (n) => n.attrs?.['data-a2a-fb-reject'] !== undefined)[0]
  assert.ok(reject, '例外卡有拒绝按钮')
  reject.click()
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(calls.some((c) => c[0] === 'approvalDecide' && c[1] === 'apr-exc' && c[2] === 'rejected'), '点击拒绝调用 approvalDecide(apr-exc, rejected)')
  assert.ok(findAllNodes(ui.FB.body, (n) => n.attrs?.['data-a2a-fb-queue-row'] !== undefined).length >= 1, '工作台队列行渲染')
  ui.disableFallbackUi()
  assert.equal(host.isConnected, false, '退出兜底 UI 清理页面')
})

test('R19-4b: 旧 host 兜底资源中心——发现页可点配对调用 pairInitiate、联系人列表可点击进会话', async () => {
  const { ui } = loadClientWithDom()
  const calls = []
  const opened = []
  const call = (m, ...a) => {
    calls.push([m, ...a])
    if (m === 'discoveryList') return Promise.resolve({
      self: { displayName: '本机', fp: 'AAAABBBBCCCCDDDD' },
      group: '224.100.10.10', port: 50311, announceStatus: { state: 'stopped' },
      peers: [{ deviceId: 'PEER-AAAA1111', displayName: '小北', trust: 'unverified', paired: false, ip: '192.168.1.9', pairPort: 50000, caps: ['chat'], pluginVer: '1.0', fp: '1234567890abcdef', seenMsAgo: 1000 }],
    })
    if (m === 'pairInitiate') return Promise.resolve({ ok: true, requestId: 'pair-r19' })
    if (m === 'directory') return Promise.resolve({ self: { deviceId: 'SELF' }, contacts: [{ deviceId: 'PEER-AAAA1111', displayName: '小北', relation: 'paired' }] })
    if (m === 'threadIndex') return Promise.resolve({ items: [{ peerDeviceId: 'PEER-AAAA1111', threadKey: 't-c1', sessionId: 'S-T1', subject: '协作一', status: 'queued', lastAt: '2026-12-30T01:00:00Z' }] })
    if (m === 'ensureThreadSession') return Promise.resolve({ sessionId: 'S-T1' })
    return Promise.resolve(null)
  }
  ui.setUiWorkspaceSvc({ openSession: (sid) => { opened.push(sid) } })
  ui.setEdgePinSvc(() => {})
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  ui.enableFallbackUi(call)
  // 资源中心菜单项 → 兜底资源视图（不再 toast「右栏尚未就绪」）
  const okRes = ui.openResView({ name: '发现（附近智能体）' })
  assert.equal(okRes, true, '兜底路径资源中心可打开')
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(findAllNodes(ui.FB.body, (n) => n.attrs?.['data-a2a-fb-resource'] !== undefined).length > 0, '兜底资源中心视图渲染')
  const disc = findAllNodes(ui.FB.body, (n) => n.attrs?.['data-a2a-discovery'] !== undefined)[0]
  assert.ok(disc, '发现页在兜底资源中心内渲染')
  const pairBtn = findAllNodes(disc, (n) => n.attrs?.['data-a2a-pair-btn'] === 'PEER-AAAA1111')[0]
  assert.ok(pairBtn, '未配对设备有配对按钮')
  pairBtn.click()
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(calls.some((c) => c[0] === 'pairInitiate' && c[1] === 'PEER-AAAA1111'), '点击配对调用 pairInitiate 完整参数')
  disc.connected = false // 停止发现轮询（测试清理）
  // 联系人 tab：目录+线程索引 → 行可点进中区会话
  ui.openFallbackPanel('contacts')
  await new Promise((r) => setTimeout(r, 20))
  const contactRow = findAllNodes(ui.FB.body, (n) => n.attrs?.['data-a2a-fb-contact'] === 'PEER-AAAA1111')[0]
  assert.ok(contactRow, '联系人行渲染')
  assert.match(textOfDom(contactRow), /小北/, '联系人显示名上屏')
  contactRow.click()
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(opened.includes('S-T1'), '点击联系人 → 中区打开其会话')
  ui.threadClear()
  ui.disableFallbackUi()
})

test('R19-4c: 旧 host 兜底 UI 默认不启用——有 sidebarRight 时既有路径完全不变', async () => {
  const { ui, ls } = loadClientWithDom()
  const rs = rightTabsStub('sess')
  ui.setRightSvc(rs.svc)
  ui.RP.ready = true
  const opened = []
  ui.setEdgePinSvc(() => {})
  ui.setUiWorkspaceSvc({ openSession: (sid) => { opened.push(sid) } })
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 20))
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-E' }))
  ui.openEdgeWorkbench()
  assert.deepEqual(rs.opened, ['a2aEdge'], '有sidebarRight：打开原生右栏工作台 tab')
  assert.equal(ui.enableFallbackUi(() => Promise.resolve(null)), false, 'sidebarRight 可用时不启用兜底 UI')
  assert.equal(ui.FB.enabled, false, '兜底 UI 未启用')
  assert.ok(!ui.RP.fallbackUi, 'RP.fallbackUi 未置位')
})

// ── r22 收起态窄轨（Desktop 2.0.18 真机实证 2026-12-30）────────────────
// 宿主收起态 class = <hash>_collapsed（CLI=hHd-Xa / Desktop 2.0.18=bJOniG）。
// 旧规则写死 .hHd-Xa_collapsed → 跨版本死规则：2.0.18 rail 里插件 tab 条文字
// 竖排残留（c2 实拍）、agentview fixed 覆盖层浮到主内容上（b1 实拍）、入口行
// title 残 12px「复」字残条（t6 实拍）。回归口径：全部收起态规则必须后缀匹配
// （[class*="_collapsed"]），禁止任何写死版本 hash 的收起态选择器回潮。
test('R22-C1: 收起态规则一律后缀匹配——禁止写死版本 hash 的收起态选择器（跨版本死规则回潮=红）', () => {
  const ruleLines = SRC.split('\n').filter((l) => l.includes('_collapsed') && l.includes('{'))
  assert.ok(ruleLines.length >= 7, `收起态规则应有 ≥7 条（tabs/agentview/res×2/入口×3），实得 ${ruleLines.length}`)
  for (const line of ruleLines) {
    assert.ok(line.includes('[class*="_collapsed"]'),
      `收起态选择器写死版本前缀=跨版本死规则回潮：${line.trim().slice(0, 90)}`)
  }
})

test('R22-C2: 收起态四组规则逐条在案——tab 条图标钮 / agentview 覆盖层藏（源序在 data-open 规则后）/ 入口行纯图标 / res 菜单 label 藏', () => {
  // ① tab 条收起态=图标钮模式（r35 轻微项2：入口恒在——旧 display:none=入口
  //    宽度 0 不存在，走查线实测 NOTFOUND；新法 label 藏、icon 现仍有真实宽度）
  assert.ok(!SRC.includes('[class*="_collapsed"] .a2a-tabs{display:none}'), '排他：tab 条收起态整条藏废除（入口不得消失）')
  assert.ok(SRC.includes('[class*="_collapsed"] .a2a-tabs{display:flex'), 'tab 条收起态图标钮模式在锤')
  assert.ok(SRC.includes('[class*="_collapsed"] .a2a-tab-label{display:none}'), 'tab label 收起藏')
  assert.ok(SRC.includes('[class*="_collapsed"] .a2a-tab-ic{display:inline-flex}'), 'tab icon 收起现（真实宽度）')
  // ② agentview fixed 覆盖层随收起整层藏；必须排在 [data-open="1"] 展开规则之后
  //    （同特异性按源序取胜——排前面会被展开规则反超，收起态仍浮层）
  const avOpenIdx = SRC.indexOf('.a2a-agentview[data-open="1"]{display:flex}')
  const avCollapsedIdx = SRC.indexOf('[class*="_collapsed"] [data-a2a-agentview]{display:none}')
  assert.ok(avOpenIdx > 0, 'agentview 展开规则在案')
  assert.ok(avCollapsedIdx > avOpenIdx, 'agentview 收起规则必须在展开规则之后（源序特异性）')
  // ③ 入口行收起=纯图标：居中 + title/badge 藏（宿主收起态规则不覆盖我方合成行）
  assert.ok(SRC.includes('[class*="_collapsed"] [data-a2a-edge-entry]{justify-content:center;padding-left:0;padding-right:0}'), '入口行收起居中')
  assert.ok(SRC.includes('[class*="_collapsed"] [data-a2a-edge-entry] [class*="_panelTitle"]{display:none}'), '入口 title 收起藏')
  assert.ok(SRC.includes('[class*="_collapsed"] [data-a2a-edge-entry] .a2a-badge{display:none}'), '入口 badge 收起藏')
  // ④ 资源中心行收起=单图标：label 藏 + 按钮居中
  assert.ok(SRC.includes('[class*="_collapsed"] [data-a2a-res-menu] .a2a-res-menu-label{display:none}'), 'res 菜单 label 收起藏')
  assert.ok(SRC.includes('[class*="_collapsed"] [data-a2a-res-menu]{justify-content:center;padding-left:0;padding-right:0}'), 'res 菜单按钮收起居中')
})

test('R22-C3: regionArea 探测后缀化——closest 写死 hHd-Xa_regionArea 回潮=红（2.0.18 上必回退 parentElement）', () => {
  assert.ok(!SRC.includes(".closest('.hHd-Xa_regionArea')"), '禁止 closest 写死 hHd-Xa_regionArea')
  assert.ok(SRC.includes("closest('[class*=\"_regionArea\"]')"), 'regionArea 用后缀探测')
})
