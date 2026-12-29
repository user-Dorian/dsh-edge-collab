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

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')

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
function loadClientWithDom() {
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
      insertBefore(node, ref) { if (ref === node) return node; const i = this.children.indexOf(ref); this.children.splice(i < 0 ? this.children.length : i, 0, node); node.parent = this; return node }, // R10（ref===node 时 no-op=真实 DOM 语义）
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
      replaceChildren(...nodes) { this.children = nodes.flatMap((n) => (n.tag === '#frag' ? n.children : [n])) },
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
        const toks = s.split(/[,\s.]+/).filter(Boolean) // '.a.b' 复合选择器按 . 拆
        return docRows.filter((r) => toks.every((t) => String(r.className).split(/\s+/).includes(t)))
      },
      querySelector: (sel) => {
        const s = String(sel)
        if (s === '[data-slot="main"]') return { parentElement: { getBoundingClientRect: () => ({ top: 0, left: 0, width: 800, height: 600 }) } }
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
      if (name === 'react') return { createElement: (t, p, ...c) => ({ t, p, c: c.flat() }) }
      if (name === 'react-dom/client') return { createRoot: () => ({ render: () => { } }) }
      throw new Error('unexpected require: ' + name)
    },
    Symbol, Object, Array, JSON, Math, Date, Promise, console, Error, String, Number, Boolean, RegExp, Map, Set,
    setTimeout, clearTimeout, setInterval, clearInterval,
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
  return { ui: mod.__ui, conn: mod.__conn, kd, fire, mvHost, bodyKids, body, mkEl, docRows, ls: lsStore, getTitle: () => documentTitle, setTitle: (v) => { documentTitle = String(v) } }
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
  const { ui, ls, docRows, mkEl, setTitle, body } = loadClientWithDom()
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
  // F1 回落派生：selection store 与缓存 sid 不一致时，中区 edge-collab-agent 预设 chip=亮
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'other' }))
  ui.OUR.label = '对外智能体-A'
  setTitle('对外智能体-A — DeepSeek Harness') // 重名标题不再触发（过宽弃用）
  ui.edgeEntrySync()
  assert.equal(row.attrs['data-a2a-entry-active'], '0', '标题重名不误亮（标题回落弃用）')
  body.textContent = '对外工作区 edge-collab-agent 描述你想要构建的内容'
  ui.edgeEntrySync()
  assert.equal(row.attrs['data-a2a-entry-active'], '1', '预设 chip 回落：中区 edge-collab-agent → 亮（F1）')
  body.textContent = '别的会话内容'
  ui.edgeEntrySync()
  assert.equal(row.attrs['data-a2a-entry-active'], '0', '非对外语境 → 本行熄（互斥）')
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
  assert.ok(SRC2.includes("useState('out')"), '发优先：默认 tab=发起')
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
