// r35 布局缺陷修复回归（2026-12-31，E 线）。缺陷=用户原话「中间的会话窗显示不兼容，
// 总是需要滑动两下侧边栏才吸附自适应，初始状态不缩放会显示不全」。
// 根因（真机 1278×1355 实证 + dsh-client-ui-layout 源码只读复刻）：
//   宿主 AppFrame 把 layoutInfo.rightbar（内存态 px 偏好）同时喂三处——内联
//   grid-template-columns 轨宽（宿主源 :321）、右栏槽位内容 width（:339-342
//   renderSlot width=normal.rightbar）、分裂柄位置（:368）。r26 的 CSS !important
//   覆盖只改得了轨宽（computed 460），pane 仍按宿主内存态默认 575 右锚绘制 →
//   中区扩到 816 却被 pane 从 703 盖住 ~113px（正文截断/composer 发送钮被盖）；
//   用户拖分栏=宿主 actions.setRightbar 把内存态改掉后三者才一致（「拖两下吸附」）。
// 修复=覆盖层废除（CSS 规则+data-a2a-rp-narrow 标记+CSS 变量回填撤除），改走
//   宿主 sanctioned 写入路径 layout.panels.setRightbar（与分裂柄同一 store action，
//   宿主源 :297/:428）——轨宽+pane+手柄由宿主自己同步重算，中区可见宽度恒等于
//   容器宽−右栏宽，零覆盖层/零定时器/零 observer。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')

const cssRule = (sel) => {
  const i = SRC.indexOf(sel + '{')
  if (i < 0) return null
  return SRC.slice(i + sel.length + 1, SRC.indexOf('}', i))
}

// ── 本文件专用 vm 装载器（同 _r24-load.mjs 语义，加两个可控选择器分支）──────
// document.querySelector 支持：
//   '[data-a2a-workbench],[data-a2a-contact-panel],[data-a2a-resview]' → state.panelEl
//   '[style*="minmax(400px, 1fr)"]' → state.frameEl（attrs.style=内联 gtc）
function loadR35() {
  let loaded = null
  const lsStore = { _m: {}, getItem(k) { return k in this._m ? this._m[k] : null }, setItem(k, v) { this._m[k] = String(v) }, removeItem(k) { delete this._m[k] } }
  const state = { panelEl: null, frameEl: null } // 可控右栏在场/内联形状
  const mkEl = (tag) => {
    const el = {
      tag, textContent: '', style: { display: '', setProperty(k, v) { this[k] = v } }, attrs: {}, children: [], connected: true, _ev: {},
      get isConnected() { return this.connected },
      className: '',
      setAttribute(k, v) { this.attrs[k] = v },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null },
      hasAttribute(k) { return k in this.attrs },
      removeAttribute(k) { delete this.attrs[k] },
      addEventListener() { }, removeEventListener() { },
      appendChild(c) { this.children.push(c); return c },
      remove() { this.connected = false },
    }
    return el
  }
  const body = { appendChild: (c) => c, removeChild: () => { }, querySelector: () => null, classList: { add() { }, remove() { }, contains: () => false } }
  const cap = { rows: { info: [], warn: [], error: [], debug: [], log: [] } }
  const mkLog = (k) => (...a) => cap.rows[k].push(a.map((x) => String(x)).join(' '))
  const reactStub = {
    createElement: (t, p, ...c) => ({ t, p, c: c.flat() }),
    useRef: (v) => ({ current: v }),
    useReducer: (red, init) => [init, (a) => a],
    useEffect: (fn) => { const cleanup = fn(); return cleanup },
  }
  const sandbox = {
    window: {
      __ModuleLoader__: { load: (m) => { loaded = m } },
      addEventListener: () => { }, removeEventListener: () => { },
      innerWidth: 1278, // 真机视口（缺陷取证值：默认右栏 575）
    },
    document: {
      createElement: (t) => mkEl(t),
      createDocumentFragment: () => mkEl('#frag'),
      querySelector(sel) {
        const s = String(sel)
        if (s === '[data-a2a-workbench],[data-a2a-contact-panel],[data-a2a-resview]') return state.panelEl
        if (s === '[style*="minmax(400px, 1fr)"]') return state.frameEl
        return null
      },
      querySelectorAll: () => [],
      documentElement: { style: { setProperty() { }, removeProperty() { } }, hasAttribute: () => false },
      body,
      title: '',
      localStorage: lsStore,
      addEventListener() { }, removeEventListener() { },
    },
    require: (name) => {
      if (name === 'react') return reactStub
      if (name === 'react-dom/client') return { createRoot: () => ({ render: () => { } }) }
      throw new Error('unexpected require: ' + name)
    },
    Symbol, Object, Array, JSON, Math, Date, Promise, console: { info: mkLog('info'), warn: mkLog('warn'), error: mkLog('error'), debug: mkLog('debug'), log: mkLog('log') }, Error, String, Number, Boolean, RegExp, Map, Set,
    location: { search: '' },
    setTimeout, clearTimeout, setInterval, clearInterval,
    MutationObserver: class { observe() { } disconnect() { } takeRecords() { return [] } },
    ResizeObserver: class { observe() { } disconnect() { } },
    localStorage: lsStore,
  }
  vm.runInNewContext(SRC, sandbox, { filename: 'client.js' })
  if (!loaded) throw new Error('loader.load 未被调用')
  const mod = loaded.factory(sandbox.require)
  return { ui: mod.__ui, state, mkEl }
}

const DEFAULT_GTC_1278 = 'grid-template-columns: 280px minmax(400px, 1fr) minmax(0px, 575px);' // 真机取证：宿主未触碰默认（1278×.45=575）
const NARROWED_GTC_1278 = 'grid-template-columns: 280px minmax(400px, 1fr) minmax(0px, 460px);' // 宿主 setRightbar(460) 后自己写回的内联

// ═══════════════ G1 几何关系（数值断言，非「不为空」）═══════════════
test('r35 G1[geometry]: 收窄决策核数值链——460=575×0.8，中区=1278−280−460=538（真机视口逐数）', () => {
  const { ui } = loadR35()
  assert.equal(ui.rightbarDefaultFor(1278), 575, '宿主默认=max(300, round(1278×.45))=575（真机取证值）')
  const d = ui.rightbarNarrowDecision(DEFAULT_GTC_1278, 1278)
  assert.ok(d, '未触碰默认 → 决策命中')
  assert.equal(d.sidebar, '280px', 'sidebar 列原样（用户侧栏宽度不干预）')
  assert.equal(d.rightbar, 460, '收窄=460（80% 区间）')
  assert.equal(d.rightbar, ui.rightbarNarrowedFor(575), '决策值=rightbarNarrowedFor(575)')
  assert.equal(Math.max(300, Math.round(575 * 0.8)), 460, '575×0.8=460（80% 收窄比复算）')
  // 几何关系闭包：写入走宿主单一数据源（layoutInfo.rightbar 同时驱动轨宽+pane+手柄），
  // 故中区可见宽度恒 = 视口 − sidebar − 右栏，不再出现「排到 816、可见只到 703」的分裂。
  const centerVisible = 1278 - 280 - d.rightbar
  assert.equal(centerVisible, 538, '中区可见宽度=1278−280−460=538（真机取证：修复前 pane 盖住 703..816 共 113px）')
  assert.equal(ui.rightbarNarrowDecision(NARROWED_GTC_1278, 1278), null, '已收窄（内联 460≠默认 575）→ 决策不再命中（泵幂等停手）')
  assert.equal(ui.rightbarNarrowDecision('grid-template-columns: 280px minmax(400px, 1fr) minmax(0px, 500px);', 1278), null, '用户已拖拽（≠默认）→ 零干预')
  assert.equal(ui.rightbarNarrowDecision('grid-template-columns: 280px minmax(400px, 1fr) minmax(0px, 0px);', 1278), null, '右栏关 → 零干预')
})

// ═══════════════ G2 机制=宿主 sanctioned action（行为级）═══════════════
test('r35 G2[mechanism]: 写入=layout.panels.setRightbar 单值写入（轨宽/pane/手柄同源），泵幂等不重复写', () => {
  const { ui, state } = loadR35()
  const calls = []
  ui.setLayoutSvc({ panels: { setRightbar: (px) => { calls.push(px) } } })
  const frameEl = { attrs: {}, getAttribute(k) { return k in this.attrs ? this.attrs[k] : null }, setAttribute(k, v) { this.attrs[k] = v } }
  frameEl.setAttribute('style', DEFAULT_GTC_1278)
  state.frameEl = frameEl
  state.panelEl = { attrs: {}, getAttribute() { return null }, hasAttribute: () => true, connected: true, get isConnected() { return this.connected } }
  ui.syncRightbarNarrow()
  assert.deepEqual(calls, [460], '右栏面在场+宿主未触碰默认 → setRightbar(460) 恰一次')
  // 泵幂等：宿主写回内联后（460≠默认）每拍自检不再写——用户拖拽窗口不被泵抢占
  frameEl.setAttribute('style', NARROWED_GTC_1278)
  ui.syncRightbarNarrow()
  assert.equal(calls.length, 1, '已收窄 → 不重复写（泵幂等停手，拖拽能力归宿主）')
  // 机制断言：写入路径=宿主 store action（源码级）
  assert.ok(SRC.includes('layoutSvc?.panels?.setRightbar'), '写入=layout.panels.setRightbar（与分裂柄拖拽同一 action，dsh-client-ui-layout :297/:428）')
  assert.ok(SRC.includes("if (typeof act === 'function') act.call(layoutSvc.panels, d.rightbar)"), 'action 存在性守卫（缺失=静默降级为宿主默认宽度）')
  // 覆盖层零残留：样式表不再有任何 grid 覆盖规则/CSS 变量/标记
  assert.equal(cssRule('body[data-a2a-rp-narrow="1"] [style*="minmax(400px, 1fr)"]'), null, 'r26 CSS 覆盖规则已废除（轨宽与 pane 分裂的根源）')
  assert.ok(!SRC.includes("setProperty('--a2a-frame-rightbar-w'"), 'CSS 变量回填撤除')
  assert.ok(!SRC.includes("setAttribute?.('data-a2a-rp-narrow'"), 'data-a2a-rp-narrow 标记写入撤除')
})

// ═══════════════ G3 右栏关闭=零写入（中区原生恢复）═══════════════
test('r35 G3[close]: 面板不在场 → 零写入；右栏开合归宿主（关后中区原生恢复宿主态）', () => {
  const { ui, state } = loadR35()
  const calls = []
  ui.setLayoutSvc({ panels: { setRightbar: (px) => { calls.push(px) } } })
  const frameEl = { attrs: {}, getAttribute(k) { return k in this.attrs ? this.attrs[k] : null }, setAttribute(k, v) { this.attrs[k] = v } }
  frameEl.setAttribute('style', DEFAULT_GTC_1278)
  state.frameEl = frameEl
  state.panelEl = null // 右栏关（宿主自有右栏/无面板）
  ui.syncRightbarNarrow()
  assert.deepEqual(calls, [], '面板不在场 → 不写（宿主自有右栏内容零干预，关后中区由宿主自己恢复）')
  assert.equal(ui.pluginRightPanelVisible(), false, '在场判定=false')
})

// ═══════════════ G4 降级路径（宿主 action 缺失/异常不抛错）═══════════════
test('r35 G4[degrade]: 宿主 action 缺失/异常 → 静默降级为宿主默认宽度（布局恒一致，不抛错）', () => {
  const { ui, state } = loadR35()
  const frameEl = { attrs: {}, getAttribute(k) { return k in this.attrs ? this.attrs[k] : null }, setAttribute(k, v) { this.attrs[k] = v } }
  frameEl.setAttribute('style', DEFAULT_GTC_1278)
  state.frameEl = frameEl
  state.panelEl = { attrs: {}, getAttribute() { return null }, hasAttribute: () => true, connected: true, get isConnected() { return this.connected } }
  ui.setLayoutSvc(null)
  assert.doesNotThrow(() => ui.syncRightbarNarrow(), 'layoutSvc=null → 不抛错')
  ui.setLayoutSvc({})
  assert.doesNotThrow(() => ui.syncRightbarNarrow(), 'panels 缺失 → 不抛错')
  ui.setLayoutSvc({ panels: {} })
  assert.doesNotThrow(() => ui.syncRightbarNarrow(), 'setRightbar 缺失 → 不抛错')
  ui.setLayoutSvc({ panels: { setRightbar: () => { throw new Error('host boom') } } })
  assert.doesNotThrow(() => ui.syncRightbarNarrow(), 'action 抛错 → 捕获静默（布局保持宿主默认=一致态）')
})

// ═══════════════ G5 静态排他格 ════════════════
test('r35 G5[static]: 收窄代码块零 setTimeout/Interval/MutationObserver/position:fixed/覆盖规则', () => {
  const start = SRC.indexOf('── r26 右栏默认宽度收窄')
  const end = SRC.indexOf('── r26 工作区选择面过滤')
  assert.ok(start > 0 && end > start, '收窄代码块定位成功')
  const block = SRC.slice(start, end)
    .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n') // 只扫代码行（注释提及不算）
  assert.ok(!/setTimeout|setInterval/.test(block), '零定时器（重算归宿主响应式驱动，不靠轮询）')
  assert.ok(!block.includes('new MutationObserver'), '零 MutationObserver 状态机')
  assert.ok(!/position:\s*fixed/.test(block), '零 fixed 盖层')
  assert.ok(!block.includes('grid-template-columns:var('), '零 CSS 覆盖规则（写入=宿主 action）')
  assert.ok(!block.includes('!important'), '零 !important 覆盖')
  assert.ok(!/(?:setAttribute|removeAttribute)[^\n]*data-a2a-rp-narrow/.test(block), '零 rp-narrow 标记写入（注释提及不算）')
})

// ── r35-W9（走查实证：右栏分栏 ~350px 半宽）容器查询窄宽自适应 ──────────────
test('r35 W9[narrow]: 分栏半宽下详情卡 kv 上下堆叠、长值换行不截断、按钮不折行——容器查询纯样式', () => {
  assert.ok(SRC.includes('.a2a-cp{height:100%;display:flex;flex-direction:column;overflow:hidden;background:var(--a2a-surface);color:var(--a2a-ink);font-size:13px;container-type:inline-size}'), '详情卡容器开 inline-size 容器查询（原样式逐字保留+追加）')
  assert.ok(SRC.includes('@container (max-width: 440px) {'), '窄宽容器查询块在锤')
  assert.ok(SRC.includes('.a2a-cp .a2a-kv{flex-direction:column;align-items:flex-start;gap:2px}'), '≤440px kv 行上下堆叠（标签一行值一行）')
  assert.ok(SRC.includes('.a2a-cp .a2a-kv > b{text-align:left;white-space:normal;overflow:visible;text-overflow:clip;overflow-wrap:anywhere}'), '长值换行不省略号截断')
  assert.ok(SRC.includes('.a2a-cp .a2a-kv > b .a2a-btn{white-space:nowrap}'), '内嵌按钮不折行')
  // 排他：规则只活在容器查询块内、窄宽才生效；全宽基础样式逐字不变
  const block = SRC.slice(SRC.indexOf('@container (max-width: 440px) {'), SRC.indexOf('}', SRC.indexOf('.a2a-cp .a2a-kv > b .a2a-btn')) + 1)
  assert.ok(!/position:\s*fixed|setTimeout|MutationObserver|pointer-events/i.test(block), '容器查询块零 fixed/定时器/observer/pointer-events')
  assert.ok(SRC.includes('.a2a-kv > b{font-weight:500;color:var(--dsw-alias-label-primary,var(--a2a-ink));text-align:right;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'), '全宽基础样式逐字不变（宽态观感零回归）')
})
