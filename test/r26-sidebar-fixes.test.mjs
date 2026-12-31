// r26 侧栏/右栏/中心面修复批回归（2026-12-30，只追加）。修复输入=r25 上扫 FAIL 格：
//   D1 收起→展开「智能体会话」tab 亮但树视图不还原（sbPlaceView 收起动画期
//      rect<60 摘 data-open，展开沿无人重放 sbApplyVisibility）→ placement 携带
//      开合语义（矩形有效且 tab=agent 即置回，ro/resize/mutation 每拍自愈）；
//   D2 队列收发 tab 选择随右栏 slot 卸载重置 → localStorage 持久化+恢复
//      （SESSIONS_TAB_KEY 先例，纯函数抽缝）；
//   D3 能力声明卡渲染字面「undefined」（拼接链缺空值兜底）→ 逐字段兜底+渲染
//      输出零「undefined」断言；
//   H6 资源中心入口=侧栏底部 action 区行式入口常驻贴底（宿主 settingsArea/
//      footArea 结构探测，fallback 自绘 dock margin-top:auto），agentview 裸按钮
//      位撤除，空态卡撤按钮改内嵌指引文案；
//   右栏默认宽度收窄 20%（仅插件右栏面在场且宿主宽度=未触碰默认值；r35 修订：
//      覆盖层废除，改走宿主 layout.panels.setRightbar——pane 宽度源=宿主内存态
//      而非 grid 轨，覆盖轨宽只会制造 ~115px 重叠，用户拖拽过不干预）；
//   工作区选择面过滤（对外工作区=受保护工作区，选择面零可选项；词谓词与
//      workspace-info.mjs isEdgeWorkspaceRowLike 同词；armNewSessionGuard 双保险）；
//   edge 语境中心面（hero 品牌化「对外协作会话」+标语+tint；工作区/预设两下拉
//      随 hero 撤下；权限选择器隐藏——对外预设权限固定）；
//   顺带：badge >99=「99+」（三处口径一致）、审批 tab 空态「前往工作台待办」
//      弱化引导行、队列/审批 warnline「重试」小按钮、入口行 hover/active 分档。
// 兼容性硬约束：新增选择器零宿主 hash 前缀；色值全走 token（rgba/hex 只许
// deepest fallback）；收起态规则一律 [class*="_collapsed"] 后缀匹配。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const { loadIsolated } = await import('./_r24-load.mjs')

const HASH_PREFIX = /(hHd-Xa_|bJOniG_|OpoS0a_|bhn1Oq_|YDXeBa_|uV2eYG_|Sixlwa_|xzv4MW_|_7KE1Ra_|HFUGHq_|THMRvG_|MnhYfG_|_6nhg2_|_7JJQrq_|_727C8a_|WBG7Rq_|ofTiQG_|VERcba_|RcjDeq_|tklpSG_)/
const cssRule = (sel) => {
  const i = SRC.indexOf(sel + '{')
  if (i < 0) return null
  return SRC.slice(i + sel.length + 1, SRC.indexOf('}', i))
}
// stub DOM 的 textContent 是平属性（不随 children 聚合）——渲染文本断言统一走
// 本收集器（子树全文本，语义等价 DOM textContent）。
const collectText = (n) => {
  const own = typeof n.textContent === 'string' ? n.textContent : ''
  return own + (n.children ?? []).map(collectText).join('')
}
// mini DOM（仅本文件）：支持 class/attr 后代查询，够 mountResBottomEntry /
// filterWorkspacePickerRows / edgeHeroSync 结构断言用。
const colorDecls = (body) => body.split(';').filter((d) => /(^|:)(color|background|border)/.test(d)
  && !/radius|transition|box-sizing/.test(d)
  && !/:(none|transparent)\s*$/.test(d.trim()))
const assertTokenColors = (sel, body) => {
  for (const d of colorDecls(body)) {
    assert.ok(d.includes('var(--dsw-') || d.includes('var(--a2a-'), `${sel} 色值声明走 token：${d.trim()}`)
  }
  assert.ok(!HASH_PREFIX.test(sel + '{' + body + '}'), `${sel} 零宿主 hash 前缀`)
}
function mkNode(tag, cls) {
  let _text = ''
  const el = {
    tag, style: { display: '', setProperty(k, v) { this[k] = v } }, attrs: {}, children: [], connected: true, parent: null, _ev: {},
    get isConnected() { return this.connected },
    get className() { return this._cls ?? '' },
    set className(v) { this._cls = String(v) },
    setAttribute(k, v) { this.attrs[k] = v },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null },
    hasAttribute(k) { return k in this.attrs },
    removeAttribute(k) { delete this.attrs[k] },
    appendChild(c) { this.children.push(c); c.parent = this; return c },
    insertBefore(node, ref) {
      if (ref === node) return node
      const i = this.children.indexOf(ref)
      this.children.splice(i < 0 ? this.children.length : i, 0, node)
      node.parent = this
      return node
    },
    remove() { if (this.parent) { const i = this.parent.children.indexOf(this); if (i >= 0) this.parent.children.splice(i, 1) } this.connected = false },
    addEventListener(t, fn) { (this._ev[t] ||= []).push(fn) },
    click() { for (const f of (this._ev.click ?? [])) f() },
    get firstChild() { return this.children[0] ?? null },
    contains(node) { let n = node; while (n) { if (n === this) return true; n = n.parent } return false },
    get parentElement() { return this.parent ?? null },
    get nextSibling() { const s = this.parent?.children ?? []; const i = s.indexOf(this); return i >= 0 ? s[i + 1] ?? null : null },
    // DOM textContent 语义：getter 聚合子树（stub 平属性不够行文本判定）
    get textContent() { return _text + (this.children ?? []).map((c) => c.textContent).join('') },
    set textContent(v) { _text = String(v) },
    getBoundingClientRect() { return { top: 800, left: 10, width: 256, height: 32, right: 266, bottom: 832 } },
    title: '',
    closest(sel) {
      const m = /^\[class\*="([^"]+)"\]$/.exec(String(sel))
      let n = this
      while (n) {
        if (m && String(n.className).includes(m[1])) return n
        if (sel === '.a2a-scope' && String(n.className).split(/\s+/).includes('a2a-scope')) return n
        n = n.parent
      }
      return null
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null },
    querySelectorAll(sel) {
      const s = String(sel)
      const scoped = s.startsWith(':scope')
      const body = scoped ? s.replace(/^:scope\s*>?\s*/, '') : s
      const direct = scoped && s.includes(':scope >')
      const alts = body.split(',').map((x) => x.trim()).filter(Boolean)
      const out = []
      const walk = (n) => {
        for (const c of (n.children ?? [])) {
          if (alts.some((r) => matches(c, r))) out.push(c)
          if (!direct) walk(c)
        }
      }
      const matches = (n, r) => {
        const cm = /^\[class\*="([^"]+)"\]$/.exec(r)
        if (cm) return String(n.className).includes(cm[1])
        const av = /^\[([a-zA-Z0-9-]+)="([^"]*)"\]$/.exec(r)
        if (av) return (n.attrs ?? {})[av[1]] === av[2]
        const am = /^\[([a-zA-Z0-9-]+)\]$/.exec(r)
        if (am) return am[1] in n.attrs
        if (r === 'button') return n.tag === 'button'
        return false
      }
      walk(this)
      return out
    },
  }
  if (cls) el.className = cls
  return el
}

// ═══════════════ D1：收起→展开树视图还原（placement 携带开合语义）═══════════════
test('r26 D1[restore]: 收起动画期 rect<60 摘 data-open，展开沿重放量测即还原（tab=agent）', () => {
  const { ui, mkEl } = loadIsolated('bJOniG')
  const view = mkEl('div')
  const ra = mkEl('div')
  let rect = { top: 275, left: 8, width: 272, height: 483 }
  ra.getBoundingClientRect = () => rect
  ui.SB.tab = 'agent'
  ui.SB.view = view
  ui.SB.regionArea = ra
  // 展开基线：placement 置 open + 矩形四边就位
  assert.equal(ui.sbPlaceView(), true, '矩形有效 → placed')
  assert.equal(view.attrs['data-open'], '1', '展开态 data-open=1')
  assert.equal(view.style.top, '275px', '矩形 top 回填')
  assert.equal(view.style.width, '272px', '矩形 width 回填')
  // 收起动画期：regionArea rect=0（r25 B7b 缺陷触发拍）→ 摘 open（视图藏）
  rect = { top: 0, left: 0, width: 0, height: 0 }
  assert.equal(ui.sbPlaceView(), false, '收起动画期矩形无效 → not placed')
  assert.ok(!('data-open' in view.attrs), '收起动画期 data-open 摘除（覆盖层不浮出）')
  // 展开沿：宿主重渲染/ro/resize 重放量测 → 矩形恢复即还原（无需 sbApplyVisibility）
  rect = { top: 275, left: 8, width: 272, height: 483 }
  assert.equal(ui.sbPlaceView(), true, '展开沿重放量测 → placed')
  assert.equal(view.attrs['data-open'], '1', 'r26 D1 核心：展开沿 data-open 还原（不再依赖 sbRemountTabBar 分支）')
})
test('r26 D1[user-tab]: tab=user 时 placement 不置 open；sbApplyVisibility 双分支一致', () => {
  const { ui, mkEl } = loadIsolated('bJOniG')
  const view = mkEl('div')
  const ra = mkEl('div')
  ra.getBoundingClientRect = () => ({ top: 0, left: 0, width: 272, height: 483 })
  ui.SB.view = view
  ui.SB.regionArea = ra
  ui.SB.tab = 'agent'
  ui.sbPlaceView()
  assert.equal(view.attrs['data-open'], '1', 'agent 基线 open')
  ui.SB.tab = 'user'
  ui.sbPlaceView()
  assert.ok(!('data-open' in view.attrs), 'user tab：placement 摘 open（视图让位原生树）')
  // sbApplyVisibility 路径同口径
  ui.SB.tab = 'agent'
  ui.sbApplyVisibility()
  assert.equal(view.attrs['data-open'], '1', 'apply(agent)：open')
  ui.SB.tab = 'user'
  ui.sbApplyVisibility()
  assert.ok(!('data-open' in view.attrs), 'apply(user)：open 摘除')
})
test('r26 D1[no-phantom]: rect 无效时 sbApplyVisibility 不留幻影 open（收起中态）', () => {
  const { ui, mkEl } = loadIsolated('bJOniG')
  const view = mkEl('div')
  const ra = mkEl('div')
  ra.getBoundingClientRect = () => ({ top: 0, left: 0, width: 0, height: 0 })
  ui.SB.view = view
  ui.SB.regionArea = ra
  ui.SB.tab = 'agent'
  view.setAttribute('data-open', '1')
  ui.sbApplyVisibility()
  assert.ok(!('data-open' in view.attrs), '矩形无效 + apply → open 摘除（不再无条件置 1）')
})

// ═══════════════ D2：队列收发 tab 持久化═══════════════
test('r26 D2[helpers]: initialQueueTab/persistQueueTab——默认发起、跨卸载恢复、非法值归一发', () => {
  const { ui, ls } = loadIsolated('bJOniG')
  assert.equal(ui.initialQueueTab(null), 'out', '无存储 → 默认发起（发优先不变）')
  assert.equal(ui.initialQueueTab(ls), 'out', '空存储 → 默认发起')
  assert.equal(ui.persistQueueTab(ls, 'in'), 'in', '写入接收 → 归一 in')
  assert.equal(ls.getItem('a2a.queue.tab'), 'in', '持久化键 a2a.queue.tab 落值')
  assert.equal(ui.initialQueueTab(ls), 'in', '右栏 slot 卸载重挂 → 恢复上次选择（r25 G4 FAIL 根因消除）')
  assert.equal(ui.persistQueueTab(ls, 'bogus'), 'out', '非法值归一 out（词谓词收口）')
  assert.equal(ui.initialQueueTab(ls), 'out', '恢复读数同步归一')
})
test('r26 D2[wiring]: EdgeWorkbench 接线——惰性初始化+写入同一键（React 卸载不丢）', () => {
  assert.ok(SRC.includes('React.useState(() => initialQueueTab(localStorage))'), 'useState 惰性初始化（重挂读存储）')
  assert.ok(SRC.includes('setQTabState(persistQueueTab(localStorage, v))'), 'setQTab 每次点击持久化（SESSIONS_TAB_KEY 同先例）')
})

// ═══════════════ D3：能力声明卡零「undefined」═══════════════
test('r26 D3[render]: 稀疏 AgentCard 渲染输出零字面 undefined，缺失字段回落占位', async () => {
  const { ui } = loadIsolated('bJOniG')
  const root = ui.capabilityCenterView(() => Promise.resolve({ available: true, card: { name: '复验25-桌面' } }))
  await new Promise((r) => setTimeout(r, 0))
  const text = collectText(root)
  assert.ok(!text.includes('undefined'), `渲染输出零字面 undefined（r25 DEF FAIL 不回归）：${text.slice(0, 80)}`)
  assert.ok(text.includes('复验25-桌面'), '在场字段原样渲染')
  assert.ok(!text.includes('undefined'), 'description/skills 缺省=空（不拼 undefined）')
  assert.ok(text.includes('v?'), 'version 缺省 v?')
  assert.ok(text.includes('（pairPort 未就绪）'), 'endpoint 缺省占位')
  assert.ok(text.includes('服务端点') && text.includes('传输能力'), '行结构保持')
  // 全空 card：name 也缺 → 占位回落（不直出 undefined）
  const root3 = ui.capabilityCenterView(() => Promise.resolve({ available: true, card: {} }))
  await new Promise((r) => setTimeout(r, 0))
  const t3 = collectText(root3)
  assert.ok(t3.includes('（未命名智能体）'), 'name 缺省回落占位')
  assert.ok(!t3.includes('undefined'), `全空 card 渲染零 undefined：${t3.slice(0, 80)}`)
})
test('r26 D3[null-card]: available=false / card 缺失 → 诚实不可用文案（零 undefined）', async () => {
  const { ui } = loadIsolated('bJOniG')
  const root = ui.capabilityCenterView(() => Promise.resolve({ available: false }))
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(collectText(root), '能力声明（本侧 AgentCard · A2A v1.0）能力声明不可用（edge services 未启动）。', '不可用文案原样（head+body）')
  const root2 = ui.capabilityCenterView(() => Promise.reject(new Error('boom')))
  await new Promise((r) => setTimeout(r, 0))
  const t2 = collectText(root2)
  assert.ok(t2.includes('能力声明读取失败：boom') && !t2.includes('undefined'), '失败显因 + 零 undefined')
})
test('r26 D3[harden]: centerRow/centerBadge 非 String 入参零 undefined 直出（结构兜底）', () => {
  assert.ok(SRC.includes('main == null ? \'\' : String(main)'), 'centerRow main 空值兜底')
  assert.ok(SRC.includes('sub != null && String(sub) !== \'\''), 'centerRow sub 空值不渲染')
  assert.ok(SRC.includes('text == null ? \'\' : String(text)'), 'centerBadge 空值兜底')
  assert.ok(SRC.includes("const capTxt = (v, fb) => { const s = v == null ? '' : String(v).trim(); return (s === '' || BAD_LITERAL.test(s)) ? String(fb ?? '') : s; }"), 'capability 渲染逐字段兜底缝在案（r35-W1 加固：字面 undefined/null/NaN 坏值字符串同按缺值）')
  assert.ok(SRC.includes("s.tags.filter((t) => t != null).map(String).join('、')"), 'tags 数组元素空值过滤（join 不产 undefined）')
})

// ═══════════════ H6：底部资源中心入口═══════════════
// 行内查找（stub querySelector 有限）——按属性在子树收集。
const findAllBy = (root, pred, out = []) => {
  if (root && pred(root)) out.push(root)
  for (const c of (root?.children ?? [])) findAllBy(c, pred, out)
  return out
}
test('r26 H6[mount-dock]-r34: 无宿主底部容器 → 自绘 dock 钉底装载（行+菜单五项，幂等不重复）', () => {
  const { ui } = loadIsolated('bJOniG')
  const aside = mkNode('div')
  aside.className = 'bJOniG_root bJOniG_quietBars'
  const ok = ui.mountResBottomEntry(aside)
  assert.equal(ok, true, 'fallback dock 挂载成功')
  const dock = findAllBy(aside, (n) => 'data-a2a-sb-dock' in n.attrs)[0]
  assert.ok(dock, '自绘 dock 在案（aside 最后子元素）')
  assert.equal(dock.attrs['data-a2a-sb-dock'], '', 'dock 锚点属性')
  const row = findAllBy(dock, (n) => 'data-a2a-res-row' in n.attrs)[0]
  assert.ok(row, '入口行在 dock 内')
  assert.equal(String(row.className), 'a2a-res-row', '行=自有类 a2a-res-row（零 hash）')
  assert.equal(row.attrs['data-a2a-res-menu'], '', '收起态规则锚点 data-a2a-res-menu 保持')
  const label = findAllBy(row, (n) => String(n.className).includes('a2a-res-menu-label'))[0]
  assert.equal(label?.textContent, '资源中心', 'label 文案')
  const ic = findAllBy(row, (n) => String(n.className).includes('a2a-res-menu-ic'))[0]
  assert.ok(String(ic?.innerHTML ?? '').includes('stroke="currentColor"'), '图标 glyph stroke=currentColor（随文字变色）')
  const menu = dock.children.find((c) => String(c.className).includes('a2a-res-menu'))
  assert.ok(menu, '菜单在 dock 内')
  const items = findAllBy(menu, (n) => 'data-a2a-res-entry' in n.attrs)
  assert.equal(items.length, 5, '五菜单项（发现/能力声明/协作设置/对外工作区/记忆与知识库；r34 +协作设置）')
  // 幂等：重复挂载不产生第二行
  assert.equal(ui.mountResBottomEntry(aside), true, '重复挂载返回成功')
  assert.equal(findAllBy(aside, (n) => 'data-a2a-res-row' in n.attrs).length, 1, '入口行恒一（幂等）')
  // 菜单开合行为零变化：点行开、再点关
  row.click()
  assert.equal(menu.attrs['data-open'], '1', '点行=菜单开')
  row.click()
  assert.ok(!('data-open' in menu.attrs), '再点=菜单关')
})
test('r26 H6[mount-host]: 宿主 settingsArea 在场 → 插入同容器首位（与「更多」同层）', () => {
  const { ui } = loadIsolated('bJOniG')
  const aside = mkNode('div')
  aside.className = 'bJOniG_root'
  const foot = mkNode('div')
  foot.className = 'bJOniG_footArea'
  const settings = mkNode('div')
  settings.className = 'bJOniG_settingsArea'
  const more = mkNode('div')
  more.className = 'tklpSG_wrapper'
  more.attrs['data-host-more'] = ''
  settings.appendChild(more)
  foot.appendChild(settings)
  aside.appendChild(foot)
  assert.equal(ui.mountResBottomEntry(aside), true, '宿主容器挂载成功')
  const row = findAllBy(settings, (n) => 'data-a2a-res-row' in n.attrs)[0]
  assert.ok(row, '入口行进 settingsArea（「更多」同容器）')
  assert.equal(settings.children[0], row, '插入首位（旧版层级：资源中心在更多之上）')
  assert.equal(findAllBy(aside, (n) => 'data-a2a-sb-dock' in n.attrs).length, 0, '不自绘 dock（宿主容器优先）')
  const menu = findAllBy(settings, (n) => String(n.className).includes('a2a-res-menu'))[0]
  assert.ok(menu, '菜单与行同容器（贴底弹层锚点不变）')
  assert.ok(settings.children.includes(more), '宿主「更多」行原样保留（零触碰）')
})
test('r26 H6[css]: 底部入口行样式——30px 行高/14px 图标/hover 浅一档/active 再一档/收起态 36×36 纯图标', () => {
  const row = cssRule('.a2a-res-row')
  assert.ok(row != null, '.a2a-res-row 规则在锤')
  assert.ok(row.includes('min-height:30px') && row.includes('width:100%'), '行式入口：全宽 ≥30px（30-32px 区间）')
  assert.ok(row.includes('font-size:13px'), '行字号与宿主 nav 行一致')
  assertTokenColors('.a2a-res-row', row)
  const ic = cssRule('.a2a-res-row .a2a-res-menu-ic')
  assert.ok(ic != null && ic.includes('width:14px;height:14px'), '图标 14px')
  const icSvg = cssRule('.a2a-res-row .a2a-res-menu-ic svg')
  assert.ok(icSvg != null && icSvg.includes('width:14px;height:14px'), 'svg 面积 14px（stroke=currentColor 由 shape 级携带）')
  const hover = cssRule('.a2a-res-row:hover')
  assert.ok(hover.includes('interactive-bg-hover'), 'hover=interactive-bg-hover（浅一档）')
  assertTokenColors('.a2a-res-row:hover', hover)
  const active = cssRule('.a2a-res-row:active')
  assert.ok(active.includes('interactive-bg-active'), 'active=interactive-bg-active（再一档，hover/active 分档落实）')
  const collapsed = cssRule('[class*="_collapsed"] .a2a-res-row')
  assert.ok(collapsed != null, '收起态规则在锤')
  assert.ok(collapsed.includes('min-width:36px;min-height:36px'), '收起态 36×36 纯图标')
  assert.ok(collapsed.includes('justify-content:center;padding-left:0;padding-right:0'), '收起态图标居中')
  assert.ok(collapsed.includes('position:absolute;left:10px;bottom:52px'), 'r30 收起态钉位（真实例实证：宿主 settingsArea 收起态居中溢出 x=-8 会把行带出视口——绝对钉回 rail 列，宿主 更多/账号 对子回归原生排布）')
  assert.ok(cssRule('[class*="_collapsed"][class*="_railIn"]') != null, 'r30 rail 根定位锚（absolute 包含块=rail root，不依赖宿主居中容器的漂移 x）')
  const dock = cssRule('.a2a-sb-dock')
  assert.ok(dock != null && dock.includes('margin-top:auto') && dock.includes('flex:none'), 'fallback dock margin-top:auto（flex 列下钉底常驻）')
  assert.ok(SRC.includes("sbEl('button', 'a2a-res-row')"), '入口=行式按钮（无框裸按钮位撤除）')
})
test('r26 H6[empty-card]: 空态卡内嵌指引文案，资源块不再进 agentview', () => {
  assert.ok(SRC.includes('还没有外部智能体联系人——在侧栏底部「资源中心」可发现附近的智能体'), '空态卡内嵌指引（撤按钮改文案）')
  assert.ok(!SRC.includes("root.appendChild(res)"), 'agentview 不再挂资源块（树区只放会话内容）')
  assert.ok(SRC.includes('mountResBottomEntry(SB.aside'), '兜位 observer 每拍自查重挂（宿主重渲染摘除→归位）')
})

// ═══════════════ 右栏默认宽度收窄═══════════════
test('r26 RW[decision]: 内联三列解析——未触碰默认收窄 20%，用户拖拽/关闭/异形零干预', () => {
  const { ui } = loadIsolated('bJOniG')
  // 1280 视口默认= max(300, round(1280*.45))=576（真机实证值）
  assert.equal(ui.rightbarDefaultFor(1280), 576, '宿主默认 576@1280（RIGHTBAR_DEFAULT_RATIO=.45 只读复刻）')
  const d = ui.rightbarNarrowDecision('grid-template-columns: 280px minmax(400px, 1fr) minmax(0px, 576px);', 1280)
  assert.equal(d?.sidebar, '280px', '未触碰默认 → sidebar 列原样回填')
  assert.equal(d?.rightbar, ui.rightbarNarrowedFor(576), '未触碰默认 → 第三列收窄')
  assert.equal(ui.rightbarNarrowedFor(576), 461, '576×0.8=461（比宿主默认窄 20%，15-25% 区间）')
  assert.equal(ui.rightbarNarrowDecision('grid-template-columns: 280px minmax(400px, 1fr) minmax(0px, 500px);', 1280), null, '用户拖拽过（≠默认）→ 不干预')
  assert.equal(ui.rightbarNarrowDecision('grid-template-columns: 0px minmax(0px, 1fr) minmax(0px, 0px);', 1280), null, '右栏关/收起异形 → 零干预')
  assert.equal(ui.rightbarNarrowDecision('display:flex', 1280), null, '非目标元素 → 零干预')
  assert.equal(ui.rightbarNarrowDecision(null, 1280), null, '无内联样式 → 零干预')
  const d2 = ui.rightbarNarrowDecision('grid-template-columns: 0px minmax(400px, 1fr) minmax(0px, 461px);', 1024)
  assert.equal(d2?.sidebar, '0px', '收起侧栏（0px 列）原样回填')
  assert.equal(d2?.rightbar, ui.rightbarNarrowedFor(461), '收起侧栏 +默认右栏 → 仍收窄第三列')
  assert.equal(ui.rightbarDefaultFor(1024), 461, '1024 视口默认 461')
})
test('r26 RW[css+scope] → r35 修订: 覆盖层废除（宿主 pane 宽度≠grid 轨，覆盖只会制造重叠），改走宿主 setRightbar', () => {
  // r35 真机实证（1278 视口）：r26 CSS 覆盖只改轨宽（computed 460），pane 仍按宿主
  // 内存态默认 575 右锚绘制 → 中区扩到 816 却被 pane 从 703 盖住 113px。覆盖层
  // （CSS 规则+data-a2a-rp-narrow 标记+CSS 变量回填）全部撤除，零残留。
  assert.equal(cssRule('body[data-a2a-rp-narrow="1"] [style*="minmax(400px, 1fr)"]'), null, 'r26 宽度覆盖规则已废除')
  assert.ok(!SRC.includes('data-a2a-rp-narrow') || !SRC.includes("body[data-a2a-rp-narrow="), 'rp-narrow 标记零残留（仅注释可提）')
  assert.ok(!SRC.includes("setProperty('--a2a-frame-rightbar-w'"), 'CSS 变量回填撤除')
  assert.ok(SRC.includes("document.querySelector('[style*=\"minmax(400px, 1fr)\"]')"), '同源结构内联特征选择器仍在（决策输入）')
})
test('r26 RW[flag] → r35 修订: 插件右栏面在场才收窄；写入=宿主 sanctioned action（非覆盖层）', () => {
  const { ui } = loadIsolated('bJOniG')
  assert.equal(ui.pluginRightPanelVisible(), false, '无插件右栏面 → false（harness 无 DOM 命中）')
  assert.ok(SRC.includes("document.querySelector('[data-a2a-workbench],[data-a2a-contact-panel],[data-a2a-resview]')"), '在场判定=三插件 tab 载体（宿主自有内容不计）')
  assert.ok(SRC.includes('layoutSvc?.panels?.setRightbar'), '写入=layout.panels.setRightbar（与分裂柄拖拽同一 store action，dsh-client-ui-layout :297/:428）')
  assert.ok(SRC.includes("if (typeof act === 'function') act.call(layoutSvc.panels, d.rightbar)"), '宿主 action 存在性守卫（不可用=静默降级为宿主默认宽度，布局恒一致）')
})

// ═══════════════ 工作区选择面过滤（对外工作区=受保护工作区）═══════════════
test('r26 WSP[predicate]: 词谓词与 workspace-info.mjs isEdgeWorkspaceRowLike 标题子句同词', () => {
  const { ui } = loadIsolated('bJOniG')
  assert.equal(ui.isEdgeWorkspaceRowText(' 对外工作区 '), true, '标题词命中（trim 后等值）')
  assert.equal(ui.isEdgeWorkspaceRowText('复验25-桌面0'), false, '普通行不命中')
  assert.equal(ui.isEdgeWorkspaceRowText(''), false, '空文本不命中')
  assert.ok(SRC.includes("isEdgeWorkspaceRowText(t) { return String(t ?? '').trim() === '对外工作区'"), '谓词=标题词等值（同词真源注释在案）')
})
test('r26 WSP[scope]: 过滤只打宿主弹层叶子行——资源中心菜单/插件自有面排除，display 翻转零删除', () => {
  assert.ok(SRC.includes("document.querySelectorAll('[role=\"menu\"],[role=\"listbox\"],[role=\"dialog\"],[class*=\"_popover\"],[class*=\"_dropdown\"],[class*=\"_menuContent\"],[class*=\"_menu\"]')"), '弹层载体选择器（menu/listbox/dialog/popover 族）')
  assert.ok(SRC.includes("if (cls.includes('a2a-')) continue"), '插件自有面（资源中心菜单）排除')
  assert.ok(SRC.includes("if (el.querySelector('[role=\"menuitem\"],[role=\"option\"],button')) continue"), '只藏叶子行（结构角色判定——类名子串会误命中行内 label span，真机 r26 修）')
  assert.ok(SRC.includes('el.style.display = \'none\''), 'display 翻转（零节点删除，菜单关即还原集清空）')
  assert.ok(SRC.includes("for (const el of WS_PICKER_HIDDEN) { if (el.isConnected) el.style.display = ''; }"), '重过滤先还原旧藏（零残留）')
  assert.ok(SRC.includes('armWorkspacePickerFilter()'), 'boot 装配独立 observer（菜单开合即重过滤）')
  assert.ok(SRC.includes("WS_PICKER_OBS.observe(document.body, { childList: true, subtree: true })"), 'document.body childList 观察（display 写入不触发=无回环）')
})
test('r26 WSP[core]: 过滤决策核——真机菜单形状（_item 行内 label span）命中、容器/自有面/普通行不碰', () => {
  const { ui } = loadIsolated('bJOniG')
  const mk = (tag, cls, txt, attrs) => { const n = mkNode(tag); if (cls) n.className = cls; if (txt != null) n.textContent = txt; for (const [k, v] of Object.entries(attrs ?? {})) n.setAttribute(k, v); return n }
  // 真机形状（v9 实拍）：menu[role=menu]._surface > itemWrap > menuitem._item 对外工作区（内含 span._itemLabel）
  const menu = mk('div', '_surface_ri079_1 _list_4ub78_7', '', { role: 'menu' })
  const wsRow = mk('div', '_item_4ub78_90 _selected_4ub78_216', '', { role: 'menuitem' })
  const wsLabel = mk('span', '_itemLabel_4ub78_90', '对外工作区')
  wsRow.appendChild(wsLabel)
  const addRow = mk('div', '_item_4ub78_90', '', { role: 'menuitem' })
  addRow.appendChild(mk('span', '_itemLabel_4ub78_90', '添加工作区…'))
  const wrap = mk('div', '_itemWrap_4ub78_90')
  wrap.appendChild(wsRow); wrap.appendChild(addRow)
  menu.appendChild(wrap)
  // 插件自有面（a2a-res-menu）：同名行不许被碰
  const own = mk('div', 'a2a-res-menu')
  own.appendChild(mk('button', 'a2a-res-item', '对外工作区', { 'data-a2a-res-entry': '对外工作区' }))
  // 容器行（行内含结构子行 button）不藏——只藏叶子（真实菜单不存在此形态，
  // 决策核防御位；叶子判定源串断言见 WSP[scope]）
  const scopes = [menu, own]
  const hide = ui.wsPickerRowsToHide(scopes)
  assert.equal(hide.length, 1, '恰藏一行（真机 _item 行）')
  assert.ok(hide.includes(wsRow), '对外工作区叶子行命中（label span 不再挡刀——真机 v9 失效形态回归锁）')
  // 普通行/自有面/行内 label 原样
  assert.equal(wsLabel.style.display, '', '行内 label 不动（父行入选→label 由父行连带隐藏，恢复集零冗余）')
  assert.equal(addRow.style.display, '', '普通行不动')
  assert.equal(own.querySelectorAll('button')[0].style.display, '', '插件自有面行不动（资源中心菜单=视图入口）')
})
test('r26 WSP[guard]: 数据面兜底守卫仍在（双保险：UI 藏了也拦 startSession 落点）', () => {
  assert.ok(SRC.includes('function armNewSessionGuard(svc)'), 'startSession 拦截守卫在案（r26 不弱化）')
  assert.ok(SRC.includes('function newSessionWorkspaceId(input)'), '改写决策核在案')
  assert.ok(SRC.includes('function isEdgeWorkspaceRowLike(w, edgeWsId)'), 'own-id/path 尾段/标题三词谓词在案（与 workspace-info.mjs 同词）')
})

// ═══════════════ edge 语境中心面（hero 品牌化 + 两下拉撤下 + 权限选择器隐藏）═══
test('r26 EDGE[ctx]: body 标记=对外语境派生（rpPumpTick 每拍 + rpSync 即时）', () => {
  assert.ok(SRC.includes("document.body?.setAttribute?.('data-a2a-edge-ctx', '1')"), '语境标记开')
  assert.ok(SRC.includes("document.body?.removeAttribute?.('data-a2a-edge-ctx')"), '语境标记关（标准语境零残留）')
  assert.ok(SRC.includes('try { edgeContextSync(); } catch { /* r26 center ctx degrades */ } // edge 语境中心面+右栏宽度（每拍派生，先于早退）'), 'rpPumpTick 每拍派生（先于 cur===RP_LAST 早退）')
  assert.ok(SRC.includes('try { lit = edgeCurrentNow(); } catch { lit = false; }'), '标记=只读派生 edgeCurrentNow（当前会话==钉存 sid）')
})
test('r26 EDGE[hero]: edge 语境宿主 hero+两下拉撤下，插件协作 hero（标题+chip+标语）注入', () => {
  // 标记打在 composerStack（data-* 非 React 管理面，重渲染不掉）
  assert.ok(SRC.includes("stack.setAttribute('data-a2a-edge-hero-scope', '1')"), 'composerStack 标记')
  assert.ok(SRC.includes("stack.querySelector(':scope > [data-a2a-edge-hero]')"), '注入幂等守卫（每拍补挂）')
  // 宿主面隐藏=结构后缀选择器（零 hash）：hero 根（鱼 logo/标题/预览版）+ 下拉行
  const hideHero = cssRule('[data-a2a-edge-hero-scope] > [class*="_root"]:has([class*="_titleGroup"])')
  assert.ok(hideHero != null && hideHero.includes('display:none'), '宿主 hero 根隐藏（探索未至之境/预览版/鱼 logo 整体让位）')
  const hideRow = cssRule('[data-a2a-edge-hero-scope] > [class*="_heroWorkspaceRow"]')
  assert.ok(hideRow != null && hideRow.includes('display:none'), '工作区/预设两下拉行隐藏（不可更改=不显示优先方案）')
  // 注入块：标题「对外协作会话」+ 身份 chip + 标语
  assert.ok(SRC.includes("const EDGE_HERO_TITLE = '对外协作会话'"), '协作标题在案')
  assert.ok(SRC.includes("const EDGE_HERO_SLOGAN = '与已配对的外部智能体协作：任务、结果与文件在此交换。'"), '标语在案')
  assert.ok(SRC.includes("title.appendChild(sbEl('span', 'a2a-edge-hero-chip', OUR.label || '对外智能体'))"), '身份 chip=OUR.label 单一真源')
  assert.ok(SRC.includes("stack.insertBefore(hero, stack.firstChild ?? null)"), '注入宿主面之前（hero 位）')
  // tint：composerStack 轻度 accent 渐变（一眼可辨）
  const tint = cssRule('[data-a2a-edge-hero-scope]')
  assert.ok(tint != null && tint.includes('linear-gradient'), 'composerStack tint=accent 渐变')
  assert.ok(tint.includes('color-mix(in srgb,var(--dsw-alias-state-business-primary) 6%,transparent)'), 'tint 轻度（6% accent）token 化')
  assertTokenColors('[data-a2a-edge-hero-scope]', tint)
  for (const sel of ['.a2a-edge-hero', '.a2a-edge-hero-title', '.a2a-edge-hero-chip', '.a2a-edge-hero-slogan']) {
    const r = cssRule(sel)
    assert.ok(r != null, `${sel} 规则在锤`)
    assertTokenColors(sel, r ?? '')
  }
})
test('r26 EDGE[cleanup]: 语境退出 hero 标记/注入零残留；无 hero 面（会话时间线）no-op', () => {
  assert.ok(SRC.includes("for (const el of document.querySelectorAll('[data-a2a-edge-hero-scope]')) el.removeAttribute('data-a2a-edge-hero-scope')"), '退出清标记')
  assert.ok(SRC.includes("for (const el of document.querySelectorAll('[data-a2a-edge-hero]')) { try { el.remove(); } catch { /* already gone */ } }"), '退出撤注入')
  assert.ok(SRC.includes("if (!stack) return;"), '无 hero 面 no-op（会话时间线不受影响）')
  assert.ok(SRC.includes("main?.querySelector?.('[class*=\"_composerHero\"]') ?? null"), 'hero 载体后缀探测（零 hash）')
})
test('r26 EDGE[perm]: 权限选择器仅 edge 语境隐藏（aria 前缀锚点；标准会话原样）', () => {
  const rule = cssRule('body[data-a2a-edge-ctx="1"] [aria-label^="访问模式"]')
  assert.ok(rule != null && rule.includes('display:none'), '权限选择器 edge 语境隐藏（对外预设权限固定：只限专属工作区、无批准放行）')
  assert.ok(!HASH_PREFIX.test('body[data-a2a-edge-ctx="1"] [aria-label^="访问模式"]{' + rule + '}'), 'aria 锚点零 hash')
  assert.ok(!SRC.includes('body [aria-label^="访问模式"]{'), '无全局隐藏（标准会话不受影响）')
})

// ═══════════════ 顺带项：badge 99+ / E3 空态引导 / warnline 重试 ═══════════════
test('r26 B[99+]: badge 三处渲染口径一致——>99 显示 99+', () => {
  assert.ok(SRC.includes("r.pending > 99 ? '99+' : r.pending"), '树行徽标 99+')
  assert.ok(SRC.includes("const txt = n > 99 ? '99+' : String(n);"), '入口行徽标 99+')
  assert.ok(SRC.includes('const txt = count > 99 ? \'99+\' : String(count);'), '兜底徽标 99+')
})
test('r26 B[e3-link]: 审批 tab 空态「前往工作台待办」弱化引导行（r25 E3b FAIL 消除）', () => {
  assert.ok(SRC.includes("'data-a2a-goto-workbench': ''"), '引导行锚点')
  assert.ok(SRC.includes("onClick: () => { openEdgeWorkbench(); } }, '前往工作台待办 →'"), '点击=工作台（唯一操作面口径）')
  const golink = cssRule('.a2a-golink')
  assert.ok(golink != null && golink.includes('font-size:12px'), '弱化行 12px')
  assertTokenColors('.a2a-golink', golink ?? '')
  const golinkHover = cssRule('.a2a-golink:hover')
  assert.ok(golinkHover != null && golinkHover.includes('state-business-primary'), 'hover 显 business 色')
})
test('r26 B[retry]: 队列/审批 warnline 显因+重试小按钮（r25 G5 错误态缺口补齐）', () => {
  assert.ok(SRC.includes("'data-a2a-ap-error': ''"), '审批面读取失败 warnline 锚点')
  assert.ok(SRC.includes("'审批面读取失败：' + String(apError).slice(0, 120), retryBtn(retryApprovals)"), '审批 warnline 带重试（重启 LIVE 轮询器——退避到顶 lost 后仅显式重启可恢复）')
  assert.ok(SRC.includes("const [qsErr, setQsErr] = React.useState(null)"), '队列失败态（禁静默吞成永久「载入中」）')
  assert.ok(SRC.includes("'队列读取失败：' + String(qsErr).slice(0, 120), retryBtn(retryQueue)"), '队列 warnline 带重试（单拍立即重读）')
  assert.ok(SRC.includes("onFail: (msg) => { setQs(null); setQsErr(String(msg ?? '读取失败')); }"), '轮询失败显因')
  assert.ok(!SRC.includes("!qs ? h('div', { className: 'a2a-dock' }, '载入中…') : null,\n\t\t\t\t\tqs &&"), '载入中不再与错误态并存抢位')
  const retry = cssRule('.a2a-retrybtn')
  assert.ok(retry != null && retry.includes('min-height:20px'), '重试小按钮 20px（warnline 行内）')
  assertTokenColors('.a2a-retrybtn', retry ?? '')
})

// ═══════════════ 兼容性硬约束横切 ═══════════════
test('r26 X[hash]: 本批新增选择器零宿主 hash 前缀；收起态规则一律 [class*="_collapsed"]', () => {
  for (const sel of ['.a2a-res-row', '.a2a-sb-dock', '.a2a-edge-hero', '.a2a-golink', '.a2a-retrybtn']) {
    assert.ok(!HASH_PREFIX.test(sel), `零 hash：${sel}`)
  }
  const ruleLines = SRC.split('\n').filter((l) => l.includes('_collapsed') && l.includes('{'))
  assert.ok(ruleLines.length >= 8, `收起态规则 ≥8 条（r26 新增 res-row 一条），实得 ${ruleLines.length}`)
  for (const line of ruleLines) {
    assert.ok(line.includes('[class*="_collapsed"]'), `收起态选择器后缀匹配（跨版本）：${line.trim().slice(0, 90)}`)
  }
})
test('r26 X[normal-session]: 标准会话不受影响——edge 规则全部收口在语境标记/hook 下', () => {
  // 权限选择器/hero 隐藏规则必须带 body[data-a2a-edge-ctx] 或 [data-a2a-edge-hero-scope] 前缀
  for (const line of SRC.split('\n')) {
    if (!line.includes('{') || !line.includes('访问模式') && !line.includes('_heroWorkspaceRow') && !line.includes('_titleGroup')) continue
    assert.ok(line.includes('data-a2a-edge-ctx') || line.includes('data-a2a-edge-hero-scope'), `edge 专属规则必须语境收口：${line.trim().slice(0, 90)}`)
  }
  // 右栏宽度写入只走宿主 action（r35 修订：覆盖层废除）——样式表零 grid 覆盖规则
  assert.ok(!SRC.includes('grid-template-columns:var(--a2a-frame-sidebar-w'), 'r26 CSS 覆盖规则零残留（写入=宿主 setRightbar，见 RW[css+scope] 修订）')
})
