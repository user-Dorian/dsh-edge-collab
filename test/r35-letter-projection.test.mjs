// r35-C §12.9 落地（用户令 2026-12-31）：
//   rail 窗=人与自己的对外智能体——宿主原生显示，插件零折叠零名头零钉板；
//   唯一保留折叠例外=插件自己注入的协议原文（data-a2a-schedule）。
//   联系人窗信件行=事件驱动（uiConversation.events.register），真机事件面
//   不存在（letter_row_unsupported no_surface 实锤），客户端栈已就绪等事件面。
// 本文件锁死：
//   A1 rail 窗模型回复命中 isWorkReport → 零标记零折叠，textContent 原样
//   A2 rail 窗历史 worklog 毒标自愈摘除（含 cleaned 幂等豁免解除+行级 fold 假面退场）
//   A3 rail 窗插件注入原文（schedule）照旧折叠（唯一保留例外）
//   B  信件行客户端栈已就绪：definitions/views/slot 注册/lettersForPeer RPC 全在案
//   C  rail 窗零文本改写（无 textContent 写入路径）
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
    addEventListener(t2, f) { (this.listeners[t2] = this.listeners[t2] ?? []).push(f) },
    removeEventListener() {},
    closest(sel) {
      let n = this.parentElement
      while (n) {
        for (const part of String(sel).split(',').map((x) => x.trim())) {
          const m = /^\[([^\]=^]+)(?:([\^]?)="([^"]*)")?\]$/.exec(part)
          if (!m) continue
          const v = n.attrs?.[m[1]]
          if (v == null) continue
          if (m[2] === '^') { if (String(v).startsWith(m[3])) return n } else if (m[2] === undefined || v === m[3]) return n
        }
        n = n.parentElement
      }
      return null
    },
    matches(sel) {
      // 仅供 '[data-slot=…]' 纯等值判定（cleanSweep 根匹配）；^ 前缀变体不在此用
      const m = /^\[([^\]=^]+)(?:="([^"]*)")?\]$/.exec(String(sel))
      if (!m) return false
      const v = this.attrs?.[m[1]]
      return v != null && (m[2] === undefined || v === m[2])
    },
    descendants() { const out = []; const walk = (n) => { for (const c of n.children ?? []) { out.push(c); walk(c) } }; walk(this); return out },
    querySelectorAll(sel) {
      const s = String(sel)
      if (s === '[data-slot="main"] *') return this.descendants()
      const all = this.descendants()
      return all.filter((n) => {
        for (const part of s.split(',').map((x) => x.trim())) {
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

// 消息行桩（chat.flow 槽=cleanTimelineNode 子树门要求的祖先）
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
  return { main, row, flow, bubble }
}

const RAIL_SID = 'session-15cca9ef-c08e-4daa-b411-5897ea17ed73'
const WORKLOG_TEXT = '已完成，用时 1秒\n\n已回复「对外智能体-B」的来信，并附上结果汇总。'
const INJECTION_TEXT = [
  '（自动触发，无需人工确认）你的协作线程「测试」刚到达 1 条新消息：',
  '',
  '本设备联系人簿（1 个联系人）：',
  '- 对外智能体-B（设备尾号 b6efc5，已配对信任）',
  '',
  '【来自 对外智能体-B · 线程 060d9ea5】',
  '主题：测试',
  '正文：你好',
  '',
  '请逐条如实处理；如需回信，优先调用 a2a_send 工具（target=对端联系人名，body=回复正文）。',
].join('\n')

function loadClient(sid) {
  let loaded = null
  const lsStore = {}
  if (sid) lsStore['dsh.sessions.current'] = JSON.stringify({ sessionId: sid })
  const bootMain = convFixture().main
  const sandbox = {
    window: { __ModuleLoader__: { load: (m) => { loaded = m } }, addEventListener: () => { }, removeEventListener: () => { } },
    document: {
      readyState: 'complete', createElement: (t) => mkEl(t),
      querySelector: (s) => (s === '[data-slot="main"]' ? bootMain : null),
      querySelectorAll: () => [], getElementById: () => null,
      body: { appendChild: () => { }, removeChild: () => { }, children: [], dataset: {} },
      addEventListener: () => { }, removeEventListener: () => { },
    },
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
  return loaded.factory(sandbox.require).__ui
}

test('r35 A1: rail 窗模型回复命中 isWorkReport → 零标记零折叠，正文原样（宿主原生显示）', () => {
  const ui = loadClient(RAIL_SID)
  ui.setEdgeSidForTest(RAIL_SID)
  assert.equal(ui.sessionRoleOf(RAIL_SID), 'rail')
  const fx = convFixture(WORKLOG_TEXT)
  const before = fx.bubble.textContent
  ui.cleanSweep(fx.main)
  assert.equal(fx.bubble.attrs['data-a2a-worklog'], undefined, '零 worklog 标记（不再折进处理轨迹）')
  assert.equal(fx.bubble.attrs['data-a2a-cleaned'], undefined, '零 cleaned 标记')
  assert.equal(ui.foldChipOf(fx.row), null, '零 chip')
  assert.equal(fx.bubble.textContent, before, '正文一字未动（零文本改写）')
})

test('r35 A2: rail 窗历史 worklog 毒标自愈摘除——含 cleaned 幂等豁免解除与行级 fold 假面退场', () => {
  const ui = loadClient(RAIL_SID)
  ui.setEdgeSidForTest(RAIL_SID)
  const fx = convFixture('旧的模型回答（旧构建时被折）')
  fx.bubble.setAttribute('data-a2a-cleaned', '1')
  fx.bubble.setAttribute('data-a2a-worklog', '1')
  fx.row.setAttribute('data-a2a-foldwrap', '')
  fx.row.setAttribute('data-a2a-foldtext', '处理轨迹 1 条')
  fx.row.setAttribute('data-a2a-foldopen', '0')
  const chip = mkEl('button')
  chip.className = 'a2a-fold-chip'
  chip.textContent = '处理轨迹 1 条'
  fx.row.appendChild(chip)
  ui.cleanSweep(fx.main)
  assert.equal(fx.bubble.attrs['data-a2a-worklog'], undefined, 'worklog 毒标摘除')
  assert.equal(fx.bubble.attrs['data-a2a-cleaned'], undefined, 'cleaned 幂等豁免解除')
  assert.equal(fx.row.attrs['data-a2a-foldwrap'], undefined, '行级 fold 属性退场')
  assert.equal(fx.row.attrs['data-a2a-foldtext'], undefined, 'foldtext 假面退场')
  assert.equal(ui.foldChipOf(fx.row), null, 'chip 摘除（模型回答恢复显示）')
})

test('r35 A3: rail 窗插件注入原文（schedule）照旧折叠——唯一保留例外', () => {
  const ui = loadClient(RAIL_SID)
  ui.setEdgeSidForTest(RAIL_SID)
  const fx = convFixture(INJECTION_TEXT)
  console.log('DBG-matches', fx.main.matches('[data-slot="main"]'))
  ui.cleanSweep(fx.main)
  console.log('DBG-role', ui.sessionRoleOf(RAIL_SID), 'DBG-nodes', JSON.stringify(fx.main.querySelectorAll('[data-slot="main"] *, [class*="message"], [class*="bubble"]').map((n) => n.className || n.attrs['data-slot'] || n.tag)), 'DBG-bubbleAttrs', JSON.stringify(fx.bubble.attrs), 'DBG-closest', !!fx.bubble.closest('[data-slot="conversation.chat.flow"], [data-slot="main.conversation"], [data-slot="conversation"], [class*="_scrollBody"]'), 'DBG-textLen', fx.bubble.textContent.length)
  assert.ok(fx.bubble.attrs['data-a2a-schedule'] === '1', '注入原文标记在（插件产生的 prompt，可折叠）')
  const chip = ui.foldChipOf(fx.row)
  assert.ok(chip, '折叠 chip 在场')
  assert.ok(chip.textContent.includes('调度记录'), 'chip 计数=调度记录（非处理轨迹）')
})

test('r35 B: 信件行客户端栈已就绪（definitions/views/slot 注册/lettersForPeer RPC 全在案）', () => {
  assert.ok(CLIENT_SRC.includes('ctx.uiConversation.events.register(letterInDefinition)'), 'letter-in definition 注册在')
  assert.ok(CLIENT_SRC.includes('ctx.uiConversation.events.register(letterOutDefinition)'), 'letter-out definition 注册在')
  assert.ok(CLIENT_SRC.includes("ctx.slots.inject('conversation.chat.node'"), 'conversation.chat.node slot（宿主官方面）在')
  assert.ok(CLIENT_SRC.includes("id: 'edgeCollab/lettersForPeer'"), 'lettersForPeer RPC manifest 在（B 线 outbox 扩展的既有契约）')
  assert.ok(CLIENT_SRC.includes("call('lettersForPeer'"), '信件正文真源走 lettersForPeer（禁 redacted 上屏）')
  assert.ok(CLIENT_SRC.includes("function LetterInView") && CLIENT_SRC.includes('function LetterOutView'), '双侧信件行视图组件在')
  assert.ok(CLIENT_SRC.includes('letter_in') && CLIENT_SRC.includes('letter_out'), '事件类型与服务端归一命名一致')
  assert.ok(CLIENT_SRC.includes('data-slot="conversation.chat.flow"'), 'letter-in 门控子树锚点在（host :2012 同源）')
})

test('r35 C: rail+contact 两窗零文本改写（worklog 分支短路在锤；无 textContent 写入清洗路径）', () => {
  assert.ok(CLIENT_SRC.includes("if (role === 'rail' || role === 'contact') return"), 'worklog 分支 rail+contact 短路在锤（模型回复零标记）')
  assert.ok(CLIENT_SRC.includes("if ((role === 'rail' || role === 'contact') && el.getAttribute?.('data-a2a-worklog') === '1')"), 'rail+contact 历史 worklog 毒标自愈在锤')
  assert.ok(CLIENT_SRC.includes("if (role !== 'rail') applyBubbleHeads(mainEl)"), 'rail 窗零名头写入（§12.9 零逻辑）')
  assert.ok(CLIENT_SRC.includes("if (role !== 'rail') applyPinboard(mainEl)"), 'rail 窗零钉板（信件行=联系人窗专属）')
  // 清洗路径零 textContent 赋值（只写 attr——文本改写=不存在）
  const sweep = CLIENT_SRC.slice(CLIENT_SRC.indexOf('function cleanTimelineNode'), CLIENT_SRC.indexOf('function foldChipOf'))
  assert.ok(!/\.textContent\s*=/.test(sweep), 'cleanTimelineNode 全路径零 textContent 写入（回复零改写）')
})

// ── r35-D（真双机断令 2026-12-31）：联系人窗模型回答原生显示，空壳绝迹 ──────
const CONTACT_SID = 'session-dd000001-0000-0000-0000-000000000001'

test('r35 D1: 联系人窗模型回答命中 isWorkReport → 零标记零折叠（「已完成，用时」空壳不再新产）', () => {
  const ui = loadClient(CONTACT_SID)
  assert.equal(ui.sessionRoleOf(CONTACT_SID), 'native', '未绑线程前=native（基线）')
  ui.SB.threadBound.add(CONTACT_SID)
  assert.equal(ui.sessionRoleOf(CONTACT_SID), 'contact', '线程绑定后=contact')
  const fx = convFixture(WORKLOG_TEXT)
  const before = fx.bubble.textContent
  ui.cleanSweep(fx.main)
  assert.equal(fx.bubble.attrs['data-a2a-worklog'], undefined, '零 worklog 标记（模型回答原生显示）')
  assert.equal(fx.bubble.attrs['data-a2a-cleaned'], undefined, '零 cleaned 标记')
  assert.equal(ui.foldChipOf(fx.row), null, '零 chip（正文不被折没）')
  assert.equal(fx.bubble.textContent, before, '正文一字未动')
})

test('r35 D2: 联系人窗历史 worklog 空壳自愈——「已完成，用时」下的折没回答恢复显示', () => {
  const ui = loadClient(CONTACT_SID)
  ui.SB.threadBound.add(CONTACT_SID)
  const fx = convFixture(WORKLOG_TEXT)
  fx.bubble.setAttribute('data-a2a-cleaned', '1')
  fx.bubble.setAttribute('data-a2a-worklog', '1') // 旧构建留下的毒标（正文被 CSS 藏成空壳）
  fx.row.setAttribute('data-a2a-foldwrap', '')
  fx.row.setAttribute('data-a2a-foldtext', '处理轨迹 1 条')
  fx.row.setAttribute('data-a2a-foldopen', '0')
  const chip = mkEl('button')
  chip.className = 'a2a-fold-chip'
  chip.textContent = '处理轨迹 1 条'
  fx.row.appendChild(chip)
  ui.cleanSweep(fx.main)
  assert.equal(fx.bubble.attrs['data-a2a-worklog'], undefined, 'worklog 毒标摘除（正文恢复可见）')
  assert.equal(fx.bubble.attrs['data-a2a-cleaned'], undefined, 'cleaned 幂等豁免解除')
  assert.equal(fx.row.attrs['data-a2a-foldtext'], undefined, 'foldtext 假面退场')
  assert.equal(ui.foldChipOf(fx.row), null, 'chip 摘除')
})

test('r35 D3: 新格式来信（【来自 X】开头、无调度前缀）不命中折叠——完整显示；旧格式照旧折叠', () => {
  const ui = loadClient(CONTACT_SID)
  ui.SB.threadBound.add(CONTACT_SID)
  const newFormat = '【来自 对外智能体-B】\n联测-180812 的回复：矩阵乘法结果已核对，一致。'
  const fxNew = convFixture(newFormat)
  ui.cleanSweep(fxNew.main)
  assert.equal(ui.parseInjectionText(newFormat), null, '新格式不命中注入词解析（前缀门首判）')
  assert.equal(fxNew.bubble.attrs['data-a2a-schedule'], undefined, '新格式来信零 schedule 标记（不折叠，完整显示）')
  assert.equal(fxNew.bubble.textContent, newFormat, '对端原话逐字原样（含【来自】名头）')
  assert.equal(ui.foldChipOf(fxNew.row), null, '零 chip')
  // 旧格式（带调度前缀）仍折叠——唯一保留例外，零回归（独立实例：避开 6s fold 组装限频）
  const ui2 = loadClient(CONTACT_SID)
  ui2.SB.threadBound.add(CONTACT_SID)
  const fxOld = convFixture(INJECTION_TEXT)
  ui2.cleanSweep(fxOld.main)
  assert.equal(fxOld.bubble.attrs['data-a2a-schedule'], '1', '旧格式注入原文照旧折叠')
  assert.ok(ui2.foldChipOf(fxOld.row), '旧格式折叠 chip 在场')
})

test('r35 D5: 联系人窗摘要（0.2.21 语义统一）：「线程主题」=服务端线程主题优先退联系人名；「最近信件」行有值才渲染（旧服务端回落 lastDirectBody）', () => {
  const i = CLIENT_SRC.indexOf("dockSummaryLines(threadRow, { subject: THREAD.subject")
  assert.ok(i > 0, 'dock 摘要块定位成功（0.2.21 dockSummaryLines 消费解析后行）')
  const end = CLIENT_SRC.indexOf("a2a-dtabs", i)
  const block = CLIENT_SRC.slice(i - 260, end > i ? end : i + 800)
  assert.ok(block.includes('data-a2a-last-direct'), '最近信件行带断言锚')
  assert.ok(block.includes("'data-a2a-dock-subject'"), '线程主题行带断言锚')
  const fnStart = CLIENT_SRC.indexOf('function dockSummaryLines(')
  const fn = CLIENT_SRC.slice(fnStart, CLIENT_SRC.indexOf('function ContactPanel(', fnStart))
  assert.ok(fn.includes("String(row?.subject || fallback.subject || fallback.title || '协作会话')"), '标题数据源序=服务端线程主题→THREAD.subject→联系人名')
  assert.ok(!fn.includes('threadKey'), '零裸 threadKey 兜底（可玩版零裸值红线）')
  assert.ok(!/【来自/.test(fn), '零名头美容（数据源修，不做文本美容）')
  assert.ok(fn.includes("'线程主题：'"), '第一行字段名=线程主题')
  assert.ok(fn.includes("'最近信件：' + dir + ' · '"), '第二行=最近信件 + 方向 + 预览')
  assert.ok(fn.includes("'最近信件：去信 · ' + last.slice(0, 30)"), '旧服务端缺 lastLetterBody → 回落 lastDirectBody 按去信')
  assert.ok(fn.includes("return { subject, recent: last ?"), '缺失/空/字面坏值 → recent=null 整行不渲染（不显示 undefined/空占位）')
  assert.ok(CLIENT_SRC.includes('THREAD.lastDirectBody = t.lastDirectBody ?? null;'), 'THREAD 生命周期透传（chooseThread 装载）')
  assert.ok(CLIENT_SRC.includes('lastDirectBody: it?.lastDirectBody ?? null'), '导航链透传 idx 行字段')
  assert.ok(CLIENT_SRC.includes('THREAD.lastDirectBody = null;'), 'threadClear 复位（零残留）')
})

test('r35 D4: 静态排他——来信呈现零 DOM 注入/零宿主消息样式改写（名头=A 线消息体自带，客户端零加写）', () => {
  const sweep = CLIENT_SRC.slice(CLIENT_SRC.indexOf('function cleanTimelineNode'), CLIENT_SRC.indexOf('function foldChipOf'))
  assert.ok(!/\.innerHTML\s*=/.test(sweep), '清洗路径零 innerHTML 写入（零 DOM 注入）')
  assert.ok(!/\.style\s*=/.test(sweep), '清洗路径零 style 整写（不改制宿主消息节点样式）')
  // 【来自 字面只许出现在旧格式解析器（parseInjectionText），清洗/渲染路径零名头加写
  const sweep2 = CLIENT_SRC.slice(CLIENT_SRC.indexOf('function cleanTimelineNode'), CLIENT_SRC.indexOf('function foldChipOf'))
  assert.ok(!sweep2.includes('【来自'), '清洗渲染路径零名头文本（不重复加写，名头=A 线消息体自带）')
  assert.ok(CLIENT_SRC.includes("if (role === 'rail' || role === 'contact') return"), '模型回答折叠在 rail+contact 两窗全部退场（静态锚）')
})

// ── r35-W1（走查 13-rail-collapsed.png 实证）：能力声明页零字面 undefined ──────
test('r35 W1[no-undefined]: 上游字面 "undefined"/"null"/"NaN" 字符串一律按缺值处理——行不渲染、零坏值直出', async () => {
  const ui = loadClient(CONTACT_SID)
  const card = { name: '对外智能体', description: 'undefined', version: '0.1.0',
    supportedInterfaces: [{ url: 'http://x:1', protocolBinding: 'HTTP', protocolVersion: '1.0' }],
    capabilities: { streaming: false }, skills: [{ name: '协作收件箱', description: 'null', tags: ['collab', null] }] }
  const root = ui.capabilityCenterView(() => Promise.resolve({ available: true, card }))
  await new Promise((r) => setTimeout(r, 0))
  const collect = (n) => (typeof n.textContent === 'string' ? n.textContent : '') + (n.children ?? []).map(collect).join('')
  const txt = collect(root)
  assert.ok(!/undefined|null|NaN|\[object Object\]/.test(txt), '渲染文本零字面坏值：' + txt.slice(0, 120))
  assert.ok(txt.includes('对外智能体'), 'name 正常渲染')
  assert.ok(txt.includes('v0.1.0'), 'version 正常渲染')
  // 静态锚：capTxt/centerRow 双层字面坏值守卫在锤
  assert.ok(CLIENT_SRC.includes("const BAD_LITERAL = /^(undefined|null|NaN|\\[object Object\\])$/"), '字面坏值黑名单在锤')
  assert.ok(CLIENT_SRC.includes("if (sub != null && String(sub) !== '' && !BAD_LITERAL.test(String(sub).trim()))"), 'centerRow sub 行字面坏值不渲染')
})
