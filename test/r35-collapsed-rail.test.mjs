// r35 收起态窄视口入口修复回归（2026-12-31，真机 Desktop 634×657 双轮实证）。
// 缺陷链（主会话真机复核+源码只读复刻）：
//   ①宿主 <768px 自动派生 rightbar-fullscreen（SidebarRight.js:1461「autoFullscreen
//   = viewportWidth < 768」，面板 width=100vw :1406）盖过收起栏；
//   ②插件被动泵（rpSync）在语境命中时无条件 openTab → 单边把用户刚收起的面板
//   拉回（surface expanded=true 与 layout 轨道=关 desync，真机 data-sidebar-right-
//   open 在场+data-rightbar-collapsed=true 同帧实证）→ 全屏满幅面板盖住全窗；
//   ③rail 自绘 tab 条透在面板下面「看得见点不中」（elementFromPoint 打在面板内容）。
// 修复（用户意志原则：收起=意志，插件不顶回）：
//   ①被动泵两腿 implicit=true，面板收起（sidebarRightSvc.isExpanded()===false，
//   宿主公开面 :2244）时静默跳过 openTab——不重试不 toast；显式入口（待办钮/
//   兜底视图切换/入口行/联系人行）不带 implicit 不拦；面板收起后由宿主把内容
//   移出 100vw（:1143 translateX+visibility），全窗恢复可点；
//   ②rail tab 条只在「fullscreen 且面板展开」时隐藏（:has 锚 data-sidebar-right-
//   open）——消除视觉欺骗；面板收起时必须显示（收起态唯一 rail 入口）；
//   ③图标钮 title+aria-label 恒补；④>768/非 fullscreen 两态 r30 规则零回归。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const HASH_PREFIX = /(hHd-Xa_|bJOniG_|OpoS0a_|bhn1Oq_|YDXeBa_|uV2eYG_|Sixlwa_|xzv4MW_|_7KE1Ra_|HFUGHq_|THMRvG_|MnhYfG_|_6nhg2_|_7JJQrq_|_727C8a_|WBG7Rq_|ofTiQG_|VERcba_|RcjDeq_|tklpSG_)/
const cssRule = (sel) => {
  const i = SRC.indexOf(sel + '{')
  if (i < 0) return null
  return SRC.slice(i + sel.length + 1, SRC.indexOf('}', i))
}

test('r35 CR[pump-gate]: 被动泵两腿 implicit=true；面板收起（isExpanded()===false）静默跳过 openTab——不重试不 toast', () => {
  assert.ok(SRC.includes('return sidebarRightSvc?.isExpanded?.() === false;') && SRC.includes('function rpPanelCollapsedNow()'), '收起判定=isExpanded()===false（宿主公开开合面，dsh-client-ui-sidebar-right :2244）')
  assert.ok(SRC.includes('if (THREAD.deviceId && THREAD.threadKey) { RP_RES_HOLD = false; if (!rpPanelCollapsedNow()) openContactPanel(THREAD.deviceId, 0, true); return; }'), '泵 THREAD 腿=implicit（收起时跳过）')
  assert.ok(SRC.includes("if (edgeCurrentNow()) { if (!rpPanelCollapsedNow()) openEdgeWorkbench(0, true); return; }"), '泵 edge 腿=implicit（收起时跳过）')
  assert.ok(SRC.includes('function openEdgeWorkbench(attempt = 0, implicit = false)'), '工作台开启器带 implicit 位')
  assert.ok(SRC.includes('function openContactPanel(deviceId, attempt = 0, implicit = false)'), '联系人面板开启器带 implicit 位')
  assert.equal((SRC.match(/if \(implicit && rpPanelCollapsedNow\(\)\) return true;/g) ?? []).length, 2, '两开启器各有恰好一处收起门（静默跳过：不重试不 toast）')
  // 显式入口不被拦：面板内按钮/兜底视图切换不带 implicit（用户意图直达）
  assert.ok(SRC.includes("onClick: () => { openEdgeWorkbench(); }"), '待办钮显式入口原样（零参数=非 implicit）')
  assert.ok(SRC.includes("if (view === 'workbench') return openEdgeWorkbench();"), '兜底视图切换显式入口原样')
  // 宿主开合面出处注释在案（可追溯）
  assert.ok(SRC.includes('dsh-client-ui-sidebar-right :2244'), 'isExpanded 出处注释在案')
})

test('r35 CR[fullscreen-hide]: 仅「fullscreen 且面板展开」隐藏 rail tab 条；fullscreen+收起必须显示（:has 排他）', () => {
  const sel = '[data-rightbar-fullscreen="true"]:has([data-sidebar-right-open]) [data-a2a-tabs]'
  const body = cssRule(sel)
  assert.ok(body != null && body.trim() === 'display:none', '收窄后的隐藏规则在锤（display:none）')
  assert.ok(!HASH_PREFIX.test(sel + '{' + body + '}'), '零宿主 hash（结构/属性锚）')
  assert.ok(!SRC.includes('\n[data-rightbar-fullscreen="true"] [data-a2a-tabs]{display:none}'), '无条件旧规则零残留（收起态误藏已修）')
  // 两格排他语义：:has([data-sidebar-right-open]) 在场才命中——面板收起（宿主移出 100vw，
  // SidebarRight.js:1143 translateX+visibility:hidden）rail 可点，tab 条显示
  assert.ok(sel.includes(':has([data-sidebar-right-open])'), '排他锚=面板 open 属性（展开才藏）')
  assert.ok(SRC.includes('data-sidebar-right-open=SidebarRight.js:1416'), '锚出处注释在案')
  assert.ok(SRC.includes(':1143 translateX+visibility') || SRC.includes('translateX+visibility'), '宿主收起位移机制注释在案（面板收起=rail 可点的依据）')
  // 根因注释在案（<768 派生 fullscreen）
  assert.ok(SRC.includes('autoFullscreen =') || SRC.includes('autoFullscreen'), '宿主 <768 派生 fullscreen 根因注释在案（:1461）')
})

test('r35 CR[a11y]: 图标钮 title+aria-label 恒补（收起态纯图标也无障碍名）', () => {
  assert.ok(SRC.includes("[[SB.tabUser, '用户会话'], [SB.tabAgent, '智能体联系人']]"), '两钮无障碍名循环在锤')
  assert.ok(SRC.includes("el.title = name; el.setAttribute('aria-label', name)"), 'title+aria-label 双补')
  const loop = SRC.indexOf("for (const [el, name] of [[SB.tabUser, '用户会话']")
  const reattach = SRC.indexOf("tabBar.querySelector('.a2a-tab:nth-child(2)')")
  const mount = SRC.indexOf('regionArea.parentElement.insertBefore(tabBar, regionArea)')
  assert.ok(loop > reattach && loop > mount, '补名循环在挂载/重挂合流之后（两条路径都生效）')
})

test('r35 CR[entry]: >768/非 fullscreen 收起态图标钮入口原样（r30 规则零回归）', () => {
  const collapsedTabs = cssRule('[class*="_collapsed"] .a2a-tabs')
  assert.ok(collapsedTabs != null && collapsedTabs.includes('display:flex'), '收起态 tab 条规则在锤（r30 原样）')
  const collapsedTab = cssRule('[class*="_collapsed"] .a2a-tab')
  assert.ok(collapsedTab != null && collapsedTab.includes('min-width:24px;min-height:24px'), '收起态 24×24 图标钮在锤（r30 原样）')
  assert.ok(cssRule('[class*="_collapsed"] .a2a-tab-label') != null, '收起态 label 隐藏在锤')
  assert.ok(!SRC.includes('[class*="_collapsed"] [data-a2a-tabs]{display:none'), '收起态不连带隐藏')
  assert.ok(SRC.includes("tUser.addEventListener('click', () => sbSetTab('user'))"), '用户会话钮点击链原样')
  assert.ok(SRC.includes("tAgent.addEventListener('click', () => sbSetTab('agent'))"), '智能体联系人钮点击链原样')
})

test('r35 CR[static]: 新增段零 position:fixed/MutationObserver/setTimeout/pointer-events 改写；展开态观感零回归', () => {
  const strip = (s) => s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
  // 段 1=泵门（rpPanelCollapsedNow+rpSync 两腿）
  const i1 = SRC.indexOf('r35：用户收起右栏=意志，被动泵不得顶回')
  const j1 = SRC.indexOf('function rpSync', i1)
  assert.ok(i1 > 0 && j1 > i1, '泵门注释段定位成功')
  const b1 = strip(SRC.slice(i1, SRC.indexOf('catch { /* never break the host sidebar */ }', j1)))
  // 段 2=fullscreen 隐藏规则（CSS）
  const i2 = SRC.indexOf('r35 收起态窄视口（真机 634×657 实证）')
  const ruleEnd = SRC.indexOf('[data-rightbar-fullscreen="true"]:has([data-sidebar-right-open]) [data-a2a-tabs]{display:none}')
  assert.ok(i2 > 0 && ruleEnd > i2, 'CSS 段定位成功')
  const b2 = strip(SRC.slice(i2, ruleEnd + ruleEnd.length + 0))
  // 段 3=两开启器的 implicit 门行（各自带「收起」注释就近锚）
  const gateLines = [...SRC.matchAll(/if \(implicit && rpPanelCollapsedNow\(\)\) return true;/g)].map((m) => m.index)
  assert.equal(gateLines.length, 2, '两开启器门行恰两处')
  const gateSnippets = gateLines.map((idx) => SRC.slice(Math.max(0, idx - 260), idx))
  for (const [name, b] of [['泵门段', b1], ['CSS 段', b2], ...gateSnippets.map((g, i) => [`门行${i + 1}`, g])]) {
    assert.ok(!/setTimeout|setInterval/.test(b), `${name}零裸定时器`)
    assert.ok(!b.includes('startPollLoop'), `${name}零 startPollLoop`)
    assert.ok(!b.includes('new MutationObserver'), `${name}零 MutationObserver`)
    assert.ok(!/position:\s*fixed/.test(b), `${name}零 fixed 盖层`)
    assert.ok(!/pointer-events/i.test(b), `${name}零 pointer-events 改写（不与面板争命中）`)
    assert.ok(!/document\.createElement|appendChild/.test(b), `${name}零 DOM 注入`)
  }
  assert.ok(SRC.includes('.a2a-tabs{display:flex;justify-content:center;gap:16px;padding:6px 8px 0 8px;width:100%;box-sizing:border-box}'), '展开态 tab 条基础样式逐字不变')
  assert.ok(SRC.includes('.a2a-tab[data-active="1"]{color:var(--dsw-alias-state-business-primary)}'), '展开态 active 高亮逐字不变')
})
