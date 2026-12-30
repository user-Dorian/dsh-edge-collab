// r24 UI 缺陷修复回归（2026-12-30，只追加）：
//   SB-1 入口行 active 去加粗（对齐宿主 panelActive=400 仅背景高亮）；
//   SB-2 宿主 nav 行 active 清除链（layout.selectPanel(null) → 残留复查 →
//        原生重走 openSession reveal；hHd-Xa/bJOniG/OpoS0a 三前缀各跑一遍）；
//   SB-3 tab 条重挂统一过 sbApplyVisibility（重挂+页面切换压力循环，dimList
//        语义任何恢复路径不丢）；
//   DEF-1 资源视图 Esc 关闭快照形状容错（array/object/Map × mounted 形状 ×
//        记录自身 sessionId 关闭 × RES.view 复位 × ResViewHost 订阅重渲）；
//   SB-4 入口 glyph stroke 化（显式 per-shape stroke/fill，16×16 不变）；
//   SB-5 智能体树行标题与「N 会话」徽标间距（自有标记 span，零宿主前缀）。
// 兼容性硬约束：所有断言仅结构/后缀匹配，宿主 hash 前缀三版本参数化。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const { loadIsolated } = await import('./_r24-load.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ═══════════════ SB-1：入口行 active 不加粗 ═══════════════
test('r24 SB-1: 入口行 active 规则去掉 font-weight（对齐宿主 panelActive=400 仅背景高亮）', () => {
  const m = /\[data-a2a-edge-entry\]\[data-a2a-entry-active="1"\],\s*\n\[data-a2a-edge-entry\]\.a2a-entry-active\{([^}]*)\}/.exec(SRC)
  assert.ok(m, '入口行 active 规则存在')
  assert.ok(m[1].includes('background:var(--dsw-alias-interactive-bg-hover'), 'active=背景高亮保留')
  assert.ok(!m[1].includes('font-weight'), 'active 规则零 font-weight（宿主 panelActive 无加粗，同列表零特例行）')
})

// ═══════════════ SB-2：宿主 nav 行 active 清除链（三前缀参数化）═══════════════
for (const PREFIX of ['hHd-Xa', 'bJOniG', 'OpoS0a']) {
  test(`r24 SB-2[${PREFIX}]: selectPanel(null) 立即清；残留 300ms 复查 → 原生重走 openSession；宿主行零 DOM 手写`, async () => {
    const { ui, docRows, mkEl, cap } = loadIsolated(PREFIX)
    const calls = []
    ui.setLayoutSvc({ selectPanel: (id) => calls.push(['selectPanel', id]) })
    const opens = []
    ui.setUiWorkspaceSvc({ openSession: (sid) => opens.push(String(sid)) })
    // ① 无残留：立即 selectPanel(null)，复查拍不再 openSession
    ui.hostClearPanelActive('S-E')
    assert.deepEqual(calls, [['selectPanel', null]], '① 根 API layout.selectPanel(null) 立即调用')
    await sleep(340)
    assert.equal(opens.length, 0, '无残留 → 不重走 openSession')
    const touched = docRows.filter((r) => r.tag === 'button' && String(r.className).split(/\s+/).some((t) => t.endsWith('_panelRow')))
    assert.equal(touched.filter((r) => r.attrs?.['data-a2a-touched'] === '1').length, 0, '零插件 DOM 写宿主行（React 拥有 active class，清除只走 store API）')
    // ② 残留：宿主行带 panelActive → 复查拍重走 openSession(同 sid)
    const row = mkEl('button')
    row.className = `${PREFIX}_panelRow ${PREFIX}_panelActive`
    docRows.push(row)
    ui.hostClearPanelActive('S-E')
    assert.equal(calls.length, 2, '② 再次立即 selectPanel(null)')
    await sleep(340)
    assert.deepEqual(opens, ['S-E'], '残留 → 原生重走 openSession（replaceMain reveal 自清 selectPanel(null)）')
    await sleep(560)
    assert.equal(opens.length, 1, '二次复查不重复 openSession（重走仅一次）')
    assert.ok(cap.rows.warn.join('\n').includes('ui_nav_active_residue'), '二次复查仍亮 → 如实 warn（禁静默）')
  })
}

// ═══════════════ SB-3：tab 条重挂统一过 sbApplyVisibility（压力循环）═══════════════
test('r24 SB-3: 重挂恢复拍必过可见性派生——摘除→重挂×页面切换 20 轮 dimList 语义不丢', () => {
  const { ui, mkEl } = loadIsolated('bJOniG')
  const bar = mkEl('div')
  const tU = mkEl('button'); tU.className = 'a2a-tab'
  const tA = mkEl('button'); tA.className = 'a2a-tab'
  bar.appendChild(tU); bar.appendChild(tA)
  const ra = mkEl('div'); ra.className = 'bJOniG_regionArea'
  const wrap = mkEl('div'); wrap.appendChild(ra)
  ui.SB.tabBar = bar; ui.SB.regionArea = ra; ui.SB.tabUser = tU; ui.SB.tabAgent = tA
  // 基线：对外语境 dim=熄
  ui.SB.dimList = true
  ui.sbApplyVisibility()
  assert.equal(tU.attrs['data-active'], '0')
  assert.equal(tA.attrs['data-active'], '0')
  // 摘除 + 丢属性（恢复拍语义丢失的最坏形态）→ 重挂必恢复
  bar.connected = false
  delete tU.attrs['data-active']; delete tA.attrs['data-active']
  assert.equal(ui.sbRemountTabBar(), true, '重挂执行')
  bar.connected = true
  assert.equal(tU.attrs['data-active'], '0', '重挂恢复拍：user 熄（dim 语义回填）')
  assert.equal(tA.attrs['data-active'], '0', '重挂恢复拍：agent 熄（dim 语义回填）')
  // 压力循环：页面切换（sbSetTab=显式浏览）与对外语境 dim 交替 × 重挂 20 轮
  for (let i = 0; i < 20; i += 1) {
    const tab = i % 2 ? 'agent' : 'user'
    ui.sbSetTab(tab) // 用户点 tab（dimList=false，该 tab 亮）
    bar.connected = false
    assert.equal(ui.sbRemountTabBar(), true, `轮${i}：重挂`)
    bar.connected = true
    assert.equal((tab === 'agent' ? tA : tU).attrs['data-active'], '1', `轮${i}：浏览态亮保持`)
    assert.equal((tab === 'agent' ? tU : tA).attrs['data-active'], '0', `轮${i}：非活动 tab 熄`)
    ui.SB.dimList = true // 回对外语境（pinned 行/入口导航/语境泵等价拍）
    bar.connected = false
    ui.sbRemountTabBar()
    bar.connected = true
    assert.equal(tU.attrs['data-active'], '0', `轮${i}：dim 后 user 熄`)
    assert.equal(tA.attrs['data-active'], '0', `轮${i}：dim 后 agent 熄`)
  }
  // 宿主形态缺失：regionArea 无 parent → 重挂拒绝且不炸
  bar.connected = false
  ui.SB.regionArea = mkEl('div')
  assert.equal(ui.sbRemountTabBar(), false)
})

// ═══════════════ DEF-1：Esc 关闭快照形状容错（三形状参数化）═══════════════
for (const [NAME, makeTabs] of [
  ['array', () => [{ sessionId: 's9', kind: 'a2aRes', tabId: 7 }, { sessionId: 's9', kind: 'a2aEdge', tabId: 8 }]],
  ['object-map', () => ({ s9: [{ sessionId: 's9', kind: 'a2aRes', tabId: 7 }] })],
  ['Map', () => new Map([['s9', [{ sessionId: 's9', kind: 'a2aRes', tabId: 7 }]]])],
]) {
  test(`r24 DEF-1[${NAME}]: Esc 关自家 kind=记录自身 sessionId；RES.view 复位+通知；全程留痕`, async () => {
    const { ui, cap } = loadIsolated('bJOniG')
    const closed = []
    const svc = {
      closeIn: (sid, tabId) => closed.push([String(sid), tabId]),
      mounted: { getSnapshot: () => 'm1' }, // mounted=s9 之外的会话——旧实现按 mounted 匹配会漏关（r23 实证形态）
      openTabs: { getSnapshot: makeTabs },
    }
    ui.setRightSvc(svc)
    ui.RP.fallbackUi = false
    ui.RES.view = { name: '发现（附近智能体）' }
    let notified = 0
    ui.RES_SUBS.add(() => { notified += 1 })
    ui.resViewEscClose()
    assert.deepEqual(closed, [['s9', 7]], '只关 a2aRes；按记录自身 sessionId（不依赖 mounted 匹配）')
    assert.equal(ui.RES.view, null, '关闭成功 → RES.view 复位（恢复 tab/重开不残留旧入口）')
    assert.ok(notified >= 1, 'resNotify 通知已挂载 ResViewHost')
    await sleep(460)
    assert.ok(cap.rows.info.join('\n').includes('ui_res_esc_close'), '全程 uiLog 留痕（info）')
    // 复查拍：活动 tab 仍是资源 tab（stub 无 active()，openTabs 仍含记录）→ warn
    assert.ok(cap.rows.warn.join('\n').includes('ui_res_esc_close_failed'), '关闭未生效 → 如实 warn（禁静默）')
  })
}

test('r24 DEF-1[edge]: 对外语境下 Esc → 关闭 + 工作台 openTab 接管', async () => {
  const { ui, ls } = loadIsolated('bJOniG')
  const closed = []
  const opened = []
  ui.setRightSvc({
    closeIn: (sid, tabId) => closed.push([String(sid), tabId]),
    openTab: (kind) => opened.push(String(kind)),
    mounted: { getSnapshot: () => 'S-E' },
    openTabs: { getSnapshot: () => [{ sessionId: 'S-E', kind: 'a2aRes', tabId: 7 }] },
  })
  ui.RP.fallbackUi = false
  ui.RP.ready = true
  ui.setEdgePinSvc(() => { })
  ls.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'S-E' }))
  ui.ensureEdgePinned(() => Promise.resolve({ sessionId: 'S-E' }))
  await new Promise((r) => setTimeout(r, 30))
  ui.resViewEscClose()
  assert.deepEqual(closed, [['S-E', 7]], '资源 tab 关闭')
  assert.ok(opened.includes('a2aEdge'), '对外语境复位 → 工作台 tab 接管')
})

test('r24 DEF-1[degrade]: 无 res 记录 → rpCloseAll 兜底；探针纯函数三形状全读', () => {
  const { ui } = loadIsolated('bJOniG')
  const closedAll = []
  ui.setRightSvc({
    closeIn: (sid, tabId) => { closedAll.push([String(sid), tabId]) },
    mounted: { getSnapshot: () => 'm1' },
    openTabs: { getSnapshot: () => [{ sessionId: 'm1', kind: 'a2aEdge', tabId: 2 }, { sessionId: 'm1', kind: 'a2aContact', tabId: 3 }] },
  })
  ui.RP.fallbackUi = false
  assert.doesNotThrow(() => ui.resViewEscClose(), 'closeIn 在（但无 res 记录）→ closed=0 → rpCloseAll 兜底不炸')
  assert.deepEqual([...new Set(closedAll.map((x) => x.join(':')))].sort(), ['m1:2', 'm1:3'], '兜底关全部自有 kind（rpCloseAll+rpSync 双路径幂等重入，宿主侧 no-op）')
  const svcA = { openTabs: { getSnapshot: () => [{ sessionId: 'x', kind: 'k', tabId: 1 }] } }
  const svcO = { openTabs: { getSnapshot: () => ({ x: [{ sessionId: 'x', kind: 'k', tabId: 1 }] }) } }
  const svcM = { openTabs: { getSnapshot: () => new Map([['x', [{ sessionId: 'x', kind: 'k', tabId: 1 }]]]) } }
  for (const s of [svcA, svcO, svcM]) assert.equal(ui.sidebarRightTabRecords(s).length, 1, '形状容错读数一致')
  assert.equal(ui.sidebarRightMountedId({ mounted: { getSnapshot: () => 'sid1' } }), 'sid1', 'mounted=string')
  assert.equal(ui.sidebarRightMountedId({ mounted: { getSnapshot: () => ({ sessionId: 'sid2' }) } }), 'sid2', 'mounted=对象')
  assert.equal(ui.sidebarRightMountedId({ mounted: { getSnapshot: () => undefined } }), '', 'mounted=undefined → 空串')
  assert.equal(ui.sidebarRightMountedId({}), '', '无 mounted 探针 → 空串')
})

test('r24 DEF-1[host-sub]: ResViewHost 挂载订阅 RES.view 变更，卸载退订（恢复 tab 占位文案根因）', () => {
  const { ui, effectCleanups } = loadIsolated('bJOniG')
  assert.equal(ui.RES_SUBS.size, 0, '初始零订阅')
  ui.ResViewHost() // stub 的 useEffect 同步执行 → 挂载即订阅
  assert.equal(ui.RES_SUBS.size, 1, '挂载即订阅（恢复 tab/已开 tab 也能吃到入口变更）')
  assert.doesNotThrow(() => ui.resNotify(), '通知不抛')
  for (const fn of [...effectCleanups]) fn() // unmount
  assert.equal(ui.RES_SUBS.size, 0, '卸载退订（无泄漏）')
})

// ═══════════════ SB-4：入口 glyph stroke 化（静态结构断言）═══════════════
test('r24 SB-4: 入口 glyph=16×16 stroke currentColor + shape 级显式 stroke/fill', () => {
  const m = /glyph\.innerHTML = '(<svg [^']+)';/.exec(SRC)
  assert.ok(m, '入口 glyph 注入存在')
  const svg = m[1]
  assert.ok(svg.includes('width="16" height="16"'), '尺寸 16×16 不变')
  assert.ok(svg.includes('stroke="currentColor"'), 'currentColor stroke 风格')
  const shapes = svg.match(/<(circle|path)[^>]*>/g) ?? []
  assert.ok(shapes.length >= 4, '人形四 shape（头/肩/天线杆/天线点）')
  for (const s of shapes) {
    assert.ok(s.includes('stroke="currentColor"'), `shape 级显式 stroke：${s.slice(0, 60)}`)
    assert.ok(s.includes('fill="none"'), `shape 级显式 fill=none（防宿主 svg fill 覆盖翻色块）：${s.slice(0, 60)}`)
  }
})

// ═══════════════ SB-5：树行「N 会话」徽标间距 ═══════════════
test('r24 SB-5: 树行 meta 间距走自有标记（零宿主 hash 前缀选择器）', () => {
  assert.ok(SRC.includes('[data-a2a-contact] [data-a2a-row-meta]{margin-left:6px}'), 'CSS：自有标记 span 间距规则')
  assert.ok(SRC.includes('[data-a2a-contact] .a2a-badge{margin-left:6px}'), 'CSS：徽标间距规则')
  assert.ok(SRC.includes("agg.setAttribute('data-a2a-row-meta', '')"), 'renderRow：N 会话 span 打自有标记')
  // 兼容性硬约束：SB-5 新增两条规则零宿主 hash 前缀
  const cssBlock = '[data-a2a-contact] .a2a-badge{margin-left:6px}\n[data-a2a-contact] [data-a2a-row-meta]{margin-left:6px}'
  assert.ok(!/(hHd-Xa_|bJOniG_|OpoS0a_|YDXeBa_|bhn1Oq_|uV2eYG_|Sixlwa_|xzv4MW_|_7KE1Ra_|HFUGHq_|THMRvG_)/.test(cssBlock), '新增间距规则选择器零宿主前缀')
})
