// r25 侧栏智能体会话空态 UI 修复回归（2026-12-30，只追加）：
//   SB-6 空态卡片自绘（bhn1Oq_sessionOverflowButton 真件 hash 跨版本死类 →
//        Desktop 2.0.18 实拍裸奔：文案无容器/溢出宽度/字号突兀）→ a2a-sb-empty
//        token 卡片（muted 居中/16px 内边距/圆角/word-break 不溢出）；
//        r26 H6 更新：卡文案内嵌「侧栏底部资源中心」指引（空态不放裸按钮）。
//   SB-7 同根因空态段其余裸奔面：发起新会话行（a2a-newthread-entry）+
//        陈旧帧尾注（a2a-stale-note）；
//   SB-8 资源中心入口（r26 H6 定案：移驻侧栏底部 action 区行式入口
//        a2a-res-row，行为零变化；菜单项=a2a-res-item 原样）。
// 兼容性硬约束：空态段渲染与新增 CSS 规则零宿主 hash 前缀；色值全走 token
// （var(--dsw-*/--a2a-*)，rgba/hex 只许 deepest fallback）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const { loadIsolated } = await import('./_r24-load.mjs')

const HASH_PREFIX = /(hHd-Xa_|bJOniG_|OpoS0a_|bhn1Oq_|YDXeBa_|uV2eYG_|Sixlwa_|xzv4MW_|_7KE1Ra_|HFUGHq_|THMRvG_)/
const findNodes = (root, pred, out = []) => {
  if (root && pred(root)) out.push(root)
  for (const c of (root?.children ?? [])) findNodes(c, pred, out)
  return out
}

// ═══════════════ SB-6：空态卡片（DOM 实渲染断言）═══════════════
test('r25 SB-6[empty]: 真空态 → a2a-sb-empty 卡片承载文案，类零宿主 hash', () => {
  const { ui, mkEl } = loadIsolated('bJOniG')
  ui.SB.tab = 'agent'
  ui.SB.listEl = mkEl('div')
  ui.sbRender({ items: [] }, { self: { deviceId: 'SELF' }, contacts: [] })
  const cards = findNodes(ui.SB.listEl, (n) => String(n.className) === 'a2a-sb-empty')
  assert.equal(cards.length, 1, '空态卡片恰一个（a2a-sb-empty）')
  assert.match(cards[0].textContent, /还没有外部智能体联系人——在侧栏底部「资源中心」可发现附近的智能体，被发现\/配对后也会出现在这里。/, '空态文案原样在场（r26 H6：内嵌底部资源中心指引）')
  assert.ok(!HASH_PREFIX.test(String(cards[0].className)), '卡片类零宿主 hash 前缀（死类根因不回归）')
})
test('r25 SB-6[unavail]: 数据面故障拍 → 同卡片承载「暂不可用」（禁静默降级语义保持）', () => {
  const { ui, mkEl } = loadIsolated('bJOniG')
  ui.SB.tab = 'agent'
  ui.SB.listEl = mkEl('div')
  ui.sbRender(null, null)
  const cards = findNodes(ui.SB.listEl, (n) => String(n.className) === 'a2a-sb-empty')
  assert.equal(cards.length, 1, '故障拍同样走 a2a-sb-empty 卡片（同一容器）')
  assert.equal(cards[0].textContent, '联系人暂不可用——稍后自动重试。', '故障文案原样在场（F2 判据不变）')
})

// ═══════════════ SB-7：发起新会话行 + 陈旧帧尾注（DOM 实渲染断言）═══════════════
test('r25 SB-7: 发起新会话行=自有类（入口/点击语义不变）；陈旧帧尾注=自有类', () => {
  const { ui, mkEl, ls } = loadIsolated('bJOniG')
  ui.SB.tab = 'agent'
  ui.SB.listEl = mkEl('div')
  ls.setItem('a2a-tree-expanded', JSON.stringify(['PEER456']))
  ui.sbRender(
    { items: [{ peerDeviceId: 'PEER456', threadKey: 't-old', subject: '旧线程', status: 'queued', state: 'open', lastAt: '2026-12-29T10:00:00Z' }] },
    { self: { deviceId: 'SELF' }, contacts: [{ deviceId: 'PEER456', displayName: '小北', relation: 'paired' }] },
    true,
  )
  const entries = findNodes(ui.SB.listEl, (n) => 'data-a2a-new-thread' in (n.attrs ?? {}))
  assert.equal(entries.length, 1, '发起新会话入口在场（P2 #9 语义不变）')
  assert.equal(String(entries[0].className), 'a2a-newthread-entry', '入口行=自有类（裸 hash 死类不回归）')
  assert.equal(entries[0].textContent, '发起新会话 →', '入口文案不变')
  assert.ok(!HASH_PREFIX.test(String(entries[0].className)), '入口行类零宿主 hash')
  const notes = findNodes(ui.SB.listEl, (n) => String(n.className) === 'a2a-stale-note')
  assert.equal(notes.length, 1, '陈旧帧尾注在场（a2a-stale-note）')
  assert.equal(notes[0].textContent, '联系人状态暂时不可用——自动重试中。', '尾注文案不变')
  assert.equal(notes[0].attrs['data-a2a-stale-note'], '1', '尾注防重标记不变（sbRefresh 单行判据）')
})

// ═══════════════ SB-8：资源中心底部行入口/菜单项自绘（r26 H6 结构升级，行为零变化）═══════════════
test('r25 SB-8 (r26 H6): 资源中心入口=侧栏底部行 a2a-res-row/菜单项=a2a-res-item，行为接线不变', () => {
  assert.ok(SRC.includes("sbEl('button', 'a2a-res-row')"), '底部入口=行式自有类（r26 H6：agentview 裸按钮位撤除）')
  assert.ok(!SRC.includes("sbEl('button', 'a2a-res-btn'"), '旧 agentview 裸按钮类不复存在（双入口不一致根因不回归）')
  assert.ok(SRC.includes("sbEl('button', 'a2a-res-item', en.name)"), '菜单项=自有类')
  assert.ok(!SRC.includes("sbEl('button', 'hHd-Xa_panelRow'"), '渲染调用零 hHd-Xa_ 裸 hash（跨版本死类根因不回归）')
  assert.ok(!SRC.includes("sbEl('div', 'bhn1Oq_sessionOverflowButton'"), '空态段渲染零 bhn1Oq_sessionOverflowButton 死类')
  // 挂载点：宿主底部 action 容器结构探测（_settingsArea/_footArea），fallback=自绘 dock 钉底
  assert.ok(SRC.includes('[class*="_settingsArea"]') && SRC.includes('[class*="_footArea"]'), '宿主底部 action 容器结构探测（与「更多」同层）')
  assert.ok(SRC.includes("data-a2a-sb-dock") || SRC.includes("'data-a2a-sb-dock'"), 'fallback 自绘 dock 锚点在案（margin-top:auto 钉底）')
  // 行为零变化：点行=菜单开合；菜单项=关菜单+右栏资源视图
  assert.ok(SRC.includes("menuBtn.addEventListener('click'"), '按钮点击接线在场')
  assert.ok(SRC.includes("item.addEventListener('click', () => { resMenuClose(); openResView(en); })"), '菜单项点击=关菜单+openResView（资源视图行为不变）')
  assert.ok(SRC.includes("menuBtn.setAttribute('data-a2a-res-menu', '')"), '收起态判定锚点 data-a2a-res-menu 不变')
  assert.ok(SRC.includes("sbEl('span', 'a2a-res-menu-label', '资源中心')"), 'label span 不变（收起态藏 label 规则依赖）')
  assert.ok(SRC.includes('menuIc.innerHTML = GLYPHS.resource;'), '图标 glyph 注入在场（图标+文字与宿主行一致）')
  // agentview 内不再创建资源块（r26 H6：树区只放会话内容）
  assert.ok(!/root\.appendChild\(res\)/.test(SRC), 'agentview root 不再 appendChild 资源块')
})
test('r25 SB-8[glyph]: resource glyph=shape 级显式 stroke currentColor + fill=none（SB-4 纪律）', () => {
  const m = /resource: '(<svg [^']+)',/.exec(SRC)
  assert.ok(m, 'GLYPHS.resource 存在')
  const shapes = m[1].match(/<rect[^>]*>/g) ?? []
  assert.equal(shapes.length, 4, '四宫格四 shape')
  for (const s of shapes) {
    assert.ok(s.includes('stroke="currentColor"'), `shape 级显式 stroke：${s.slice(0, 50)}`)
    assert.ok(s.includes('fill="none"'), `shape 级显式 fill=none：${s.slice(0, 50)}`)
  }
})

// ═══════════════ 新增 CSS 规则：样式在锤 + 明暗自适应 + 零宿主 hash ═══════════════
const cssRule = (sel) => {
  const i = SRC.indexOf(sel + '{')
  if (i < 0) return null
  return SRC.slice(i + sel.length + 1, SRC.indexOf('}', i))
}
for (const [name, sel, need] of [
  ['空态卡片', '.a2a-sb-empty', ['padding:16px', 'line-height:1.5', 'font-size:12px', 'text-align:center', 'word-break:break-word', 'border-radius:10px', 'box-sizing:border-box', 'color:var(--dsw-alias-label-caption', 'rgba(128,128,138']],
  ['发起新会话行', '.a2a-newthread-entry', ['width:100%', 'cursor:pointer', 'padding-left:calc(var(--dsh-workspace-indent', 'color:var(--dsw-alias-state-business-primary']],
  ['发起新会话行 hover', '.a2a-newthread-entry:hover', ['background:var(--dsw-alias-interactive-bg-hover']],
  ['陈旧尾注', '.a2a-stale-note', ['font-size:11px', 'text-align:center', 'border-top:.5px solid var(--dsw-alias-border-l3)']],
  ['底部入口行', '.a2a-res-row', ['width:100%', 'min-height:30px', 'border-radius:8px', 'text-align:left', 'color:var(--dsw-alias-label-secondary']],
  ['底部入口行 hover', '.a2a-res-row:hover', ['background:var(--dsw-alias-interactive-bg-hover', 'color:var(--dsw-alias-label-primary']],
  ['底部入口行 active', '.a2a-res-row:active', ['background:var(--dsw-alias-interactive-bg-active']],
  ['自绘 dock', '.a2a-sb-dock', ['margin-top:auto', 'flex:none']],
  ['资源菜单项', '.a2a-res-menu .a2a-res-item', ['width:100%', 'text-align:left', 'color:var(--dsw-alias-label-secondary']],
  ['资源菜单项 hover', '.a2a-res-menu .a2a-res-item:hover', ['background:var(--dsw-alias-interactive-bg-hover']],
]) {
  if (!sel) continue
  test(`r25 CSS[${name}]: 规则在锤、要素齐、色值走 token、零宿主 hash`, () => {
    const body = cssRule(sel)
    assert.ok(body != null, `规则存在：${sel}{…}`)
    for (const frag of need) assert.ok(body.includes(frag), `${sel} 含 ${frag}`)
    const colored = body.split(';').filter((d) => /(^|:)(color|background|border)/.test(d)
      && !/radius|transition|box-sizing/.test(d)
      && !/:(none|transparent)\s*$/.test(d.trim()))
    for (const d of colored) assert.ok(d.includes('var(--dsw-') || d.includes('var(--a2a-'), `色值声明走 token：${d.trim()}`)
    assert.ok(!HASH_PREFIX.test(sel + '{' + body + '}'), '选择器+声明零宿主 hash 前缀')
  })
}
test('r25 CSS[empty-card-muted]: 空态文案 muted 色=宿主 caption token→a2a subtle→rgba 三层回退', () => {
  const body = cssRule('.a2a-sb-empty')
  assert.ok(body.includes('color:var(--dsw-alias-label-caption,var(--a2a-subtle,rgba(128,128,138,.9)))'), 'muted 三层回退链原样（宿主弱化色优先，rgba 保底明暗可读）')
})
