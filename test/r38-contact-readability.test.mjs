// r38（0.2.21 / 0.2.22）联系人会话窗可读性核：
//   1. 模型纯收执/不回信回合折叠为弱化行「已收对端回执 · 无需回复」（0.2.22：回复原文一律隐藏
//      不可展开，点击只走宿主原生 turn-process；本机处理块右对齐=我方侧独立组；不删原消息）；
//      真实有内容的模型回复原样保留；判据保守（无需回信声明 + 回执语境 + 无问句 + 无夹带 + 无工具调用 + 有来信逐字行）。
//   2. 「处理轨迹 N 条」fold chip 样式留白（保留点击展开功能）。
//   3. 右栏联系窗摘要字段语义统一：线程主题 / 最近信件（来信·去信 · 预览截断）。
//   4. 审计历史等时间改本地时区（fmtTime）；工作台接收幽灵行根因（终态标注信封投影）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { register } from 'node:module'

register('./hooks-stub.mjs', import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const SERVER_SRC = readFileSync(join(HERE, '..', 'lib', 'index.js'), 'utf8')

// ── 迷你 DOM（够 applyContactReceiptFold 用）────────────────────────────────
function mkEl(tag) {
  const el = {
    tag, children: [], attrs: {}, listeners: {}, style: {}, parentElement: null, nodeType: 1,
    className: '', textContent: '', title: '', type: '',
    setAttribute(n, v) { this.attrs[n] = String(v) },
    getAttribute(n) { return n in this.attrs ? this.attrs[n] : null },
    hasAttribute(n) { return n in this.attrs },
    removeAttribute(n) { delete this.attrs[n] },
    appendChild(c) { c.parentElement = this; this.children.push(c); return c },
    insertBefore(c, ref) { const i = this.children.indexOf(ref); c.parentElement = this; if (i < 0) this.children.push(c); else this.children.splice(i, 0, c); return c },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentElement = null },
    remove() { if (this.parentElement) this.parentElement.removeChild(this) },
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] ?? []).push(fn) },
    click() { for (const fn of (this.listeners.click ?? [])) fn({ stopPropagation() { } }) },
    matches(sel) {
      const m = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(String(sel))
      if (!m) return false
      const v = this.attrs[m[1]]
      return v != null && (m[2] === undefined || v === m[2])
    },
    descendants() { const out = []; const walk = (n) => { for (const c of n.children) { out.push(c); walk(c) } }; walk(this); return out },
    querySelectorAll(sel) {
      const s = String(sel)
      if (s.startsWith(':scope > .')) {
        const cls = s.slice(':scope > .'.length)
        return this.children.filter((c) => String(c.className ?? '').split(/\s+/).includes(cls))
      }
      return this.descendants().filter((n) => matchGroup(n, s))
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null },
  }
  return el
}
function matchOne(n, part) {
  part = part.trim()
  if (part.startsWith('.')) return String(n.className ?? '').split(/\s+/).includes(part.slice(1))
  // [attr] / [attr="v"] 支持组合如 [data-chat-node-key][data-chat-flow-kind]
  const reqs = [...part.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)]
  if (!reqs.length) return false
  return reqs.every((m) => { const v = n.attrs?.[m[1]]; return v != null && (m[2] === undefined || v === m[2]) })
}
function matchGroup(n, sel) { return String(sel).split(',').some((p) => matchOne(n, p)) }

function loadClient(sid) {
  let loaded = null
  const lsStore = {}
  if (sid) lsStore['dsh.sessions.current'] = JSON.stringify({ sessionId: sid })
  const bootMain = mkEl('div'); bootMain.setAttribute('data-slot', 'main')
  const sandbox = {
    window: { __ModuleLoader__: { load: (m) => { loaded = m } }, addEventListener: () => { }, removeEventListener: () => { }, innerWidth: 1280 },
    document: {
      readyState: 'complete', createElement: (t) => mkEl(t),
      querySelector: (s) => (s === '[data-slot="main"]' ? bootMain : null),
      querySelectorAll: () => [], getElementById: () => null,
      body: { appendChild: () => { }, removeChild: () => { }, children: [], dataset: {}, setAttribute() { }, removeAttribute() { } },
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
    setTimeout, clearTimeout, setInterval, clearInterval, MutationObserver: class { observe() { } disconnect() { } },
  }
  vm.runInNewContext(CLIENT_SRC, sandbox, { filename: 'client.js' })
  assert.ok(loaded, 'loader.load 未被调用')
  return loaded.factory(sandbox.require).__ui
}

// ── 1. 纯收执判据 ────────────────────────────────────────────────────────────
test('r38 R1[predicate]: 纯收执/不回信声明判据保守——回执腔命中，真实内容/问句/夹带/超长不命中', () => {
  const ui = loadClient(null)
  const { isReceiptAckText } = ui
  const Q14 = '「对外智能体-B」已回复「联测-Q14-053518」：「在，联测-Q14-053518 已收到，确认收到。」\n\n这封回复属于收妥回执，已经由直达信道送达对方；我不需要再代发，也不需要回信，本轮没有回信。'
  assert.equal(isReceiptAckText(Q14), true, '0.2.20 真机实拍 Q14 冗余腔 → 命中')
  assert.equal(isReceiptAckText('「对外智能体-B」已确认收到「联测-N-151927」，对方收信正常，此条为收妥回执。这条联测已达成，属于回执通报，不需要回复，本轮没有回信。'), true, '回执通报形态')
  assert.equal(isReceiptAckText('「对外智能体-B」回了回执：已收到「审计历史实机-0147」，确认收到。\n\n这条只是回执，不需要回复，本轮也没有回信。'), true, '「本轮也没有回信」也字形态')
  assert.equal(isReceiptAckText('「直达复验-R36-0500」已由直达信道送达，「对外智能体-B」回了回执：对方确认已收到，确认收到。\n\n这条回执不需要再回，本轮没有回信。'), true, '不需要再回形态')
  assert.equal(isReceiptAckText('此前发出的「联测-Q6-025940-0」确认信（信封 m-54d5ab）已收到「对外智能体-B」回执：对方回复「在，已收到联测-Q6-025940-0，确认收到」。该条已完成往返确认，无需回信，本轮没有回信。'), true, '无需回信形态')
  // 负例：真实有内容/问句/夹带/无声明/超长/空
  assert.equal(isReceiptAckText('「对外智能体-B」已回复：「7×8=56，这是你要的答案。」'), false, '无「不回信」声明 → 不折（真实回复）')
  assert.equal(isReceiptAckText('对方确认收到。需要我继续追问吗？本轮没有回信。'), false, '含问句 → 在向用户征询，不折')
  assert.equal(isReceiptAckText('「对外智能体-B」回了回执：确认收到。本轮没有回信。另外「联测-Q-155657」仍在等待回执。'), false, '夹带其他事项 → 有内容，不折')
  assert.equal(isReceiptAckText('这封回信属于结果回报，已回复对端。'), false, '仅是汇报腔但没有不回信声明 → 不折')
  assert.equal(isReceiptAckText('回执已到。本轮没有回信。' + '补充说明'.repeat(150)), false, '超 500 字 → 不折')
  assert.equal(isReceiptAckText(''), false, '空文本不命中')
  assert.equal(isReceiptAckText(null), false, 'null 不命中')
})

test('r38 R1[fold]: 来信触发的本机回合=原生样式「本机处理」折叠块（0.2.24：来信触发的白底回复正文一律默认折叠/纯收执同样隐藏不可展开/点击统一走原生 turn-process）；本机处理块标记我方侧；非来信原生回复可见；直发回合不挂', () => {
  const ui = loadClient(null)
  const { localBarLabel, localBarText, RECEIPT_CHIP_LABEL } = ui
  // 纯函数：折叠栏文案
  assert.equal(localBarLabel('receipt', 0, 2), RECEIPT_CHIP_LABEL, '纯收执=本机处理 · 已收对端回执 · 无需回复')
  assert.equal(localBarLabel('content', 2, 4), '本机处理 · 处理轨迹 2 条 · 用时 4 秒', '有处理轨迹回合=本机处理 · 处理轨迹 N 条 · 用时 X 秒')
  assert.equal(localBarLabel('content', 0, 1), '本机处理 · 用时 1 秒', '无轨迹回合省略 N 条')
  assert.equal(localBarText('content', false, 2, 4), '本机处理 · 处理轨迹 2 条 · 用时 4 秒 ⌄', '折叠态角标 ⌄')
  assert.equal(localBarText('content', true, 2, 4), '本机处理 · 处理轨迹 2 条 · 用时 4 秒 ⌃', '展开态角标 ⌃')
  assert.ok(RECEIPT_CHIP_LABEL.includes('本机处理'), '折叠栏明确归属本机处理')

  const main = mkEl('div')
  const mkTurn = (turn, { text, letter = true, tool = false, toolCalls = 0, dur = '2秒' } = {}) => {
    const wrap = mkEl('div')
    const trigger = mkEl('div'); trigger.setAttribute('data-chat-node-key', 't' + turn); trigger.setAttribute('data-chat-flow-kind', 'turn-trigger'); trigger.setAttribute('data-chat-turn', String(turn))
    const trigNode = mkEl('div'); trigNode.setAttribute('data-slot', 'conversation.chat.node')
    if (letter) { const lr = mkEl('div'); lr.setAttribute('data-a2a-letter-in', '1'); trigNode.appendChild(lr) }
    trigger.appendChild(trigNode); wrap.appendChild(trigger)
    const proc = mkEl('div'); proc.setAttribute('data-chat-node-key', 'p' + turn); proc.setAttribute('data-chat-flow-kind', 'turn-process'); proc.setAttribute('data-chat-turn', String(turn))
    const procNode = mkEl('div'); procNode.setAttribute('data-slot', 'conversation.chat.node')
    const nativeBtn = mkEl('button'); nativeBtn.setAttribute('data-turn-process', String(turn))
    nativeBtn.setAttribute('data-turn-process-messages', '0'); nativeBtn.setAttribute('data-turn-process-tool-calls', String(toolCalls)); nativeBtn.setAttribute('data-turn-process-subagents', '0')
    nativeBtn.setAttribute('aria-expanded', 'false'); nativeBtn.textContent = '已完成，用时 ' + dur
    nativeBtn.nativeClicks = 0
    nativeBtn.addEventListener('click', () => { nativeBtn.nativeClicks += 1; const open = nativeBtn.getAttribute('aria-expanded') === 'true'; nativeBtn.setAttribute('aria-expanded', open ? 'false' : 'true') })
    procNode.appendChild(nativeBtn); proc.appendChild(procNode); wrap.appendChild(proc)
    if (tool) {
      const tc = mkEl('div'); tc.setAttribute('data-chat-node-key', 'tc' + turn); tc.setAttribute('data-chat-flow-kind', 'tool-call'); tc.setAttribute('data-chat-turn', String(turn))
      wrap.appendChild(tc)
    }
    const step = mkEl('div'); step.setAttribute('data-chat-node-key', 'a' + turn); step.setAttribute('data-chat-flow-kind', 'assistant-step'); step.setAttribute('data-chat-turn', String(turn))
    const nodeDiv = mkEl('div'); nodeDiv.setAttribute('data-slot', 'conversation.chat.node')
    const content = mkEl('div'); content.className = 'x_markdown'; content.textContent = text
    nodeDiv.appendChild(content)
    step.appendChild(nodeDiv); wrap.appendChild(step)
    main.appendChild(wrap)
    return { nodeDiv, content, proc, procNode, nativeBtn, step }
  }
  const Q14 = '「对外智能体-B」已回复「联测-Q14-053518」：「在，联测-Q14-053518 已收到，确认收到。」这封回复属于收妥回执，已经由直达信道送达对方；我不需要再代发，也不需要回信，本轮没有回信。'
  const a = mkTurn(1, { text: Q14 })
  const b = mkTurn(2, { text: '对端问了一个问题，我回答：7×8=56，并建议下一步核对基准数据。', dur: '3秒' })
  const c = mkTurn(3, { text: '我已整理结果并调用工具回复对端：三条要点如下。', tool: true, toolCalls: 2, dur: '4秒' })
  const d = mkTurn(4, { text: '', letter: false })
  ui.applyContactReceiptFold(main)
  // 1) 纯收执回合：折叠栏在原生 turn-process 栏位（本回合最上方），原生按钮隐藏；回复原文一律隐藏（不可展开）
  const barA = a.procNode.children.find((x) => x.className === 'a2a-local-bar')
  assert.ok(barA, '本机处理折叠栏已挂在本机回合原生栏位')
  assert.equal(barA.tag, 'button', '折叠栏=真实 button')
  assert.equal(barA.textContent, RECEIPT_CHIP_LABEL + ' ⌄', '纯收执弱化文案=本机处理 · 已收对端回执 · 无需回复 ⌄')
  assert.equal(a.procNode.children[0], barA, '折叠栏在对应我方内容上方（首子节点，原生栏位）')
  assert.equal(a.nativeBtn.getAttribute('data-a2a-local-native-btn'), '1', '原生「已完成，用时 N 秒」按钮隐藏（只留一个折叠栏）')
  assert.equal(a.nodeDiv.getAttribute('data-a2a-receipt-fold'), '1', '纯收执回复原文打折叠标记')
  assert.equal(a.nodeDiv.getAttribute('data-a2a-receipt-open'), null, '不再有「展开原文」状态（转述文本不可展开，防转发观感）')
  assert.ok(a.content.parentElement === a.nodeDiv, '原文节点保留在 DOM（禁止删除原消息）')
  assert.equal(a.content.textContent, Q14, '原文逐字未改')
  // 0.2.22 归属：本机处理块（turn-process）标记我方侧独立组
  assert.equal(a.proc.getAttribute('data-a2a-local-side'), 'own', '本机处理块=我方侧独立组')
  assert.equal(a.step.getAttribute('data-a2a-local-side'), null, '回复流件不误标为本机处理组')
  // 点击展开/收起（纯收执：统一触发宿主原生 turn-process 展开原生处理轨迹，零改写，不翻出转述原文）
  barA.click()
  assert.equal(a.nativeBtn.nativeClicks, 1, '点击折叠栏 → 触发宿主原生 turn-process 展开（纯收执同路径）')
  assert.equal(a.nativeBtn.getAttribute('aria-expanded'), 'true', '宿主原生处理轨迹展开')
  assert.equal(barA.getAttribute('aria-expanded'), 'true')
  assert.equal(barA.textContent, RECEIPT_CHIP_LABEL + ' ⌃', '展开态角标翻转')
  assert.equal(a.nodeDiv.getAttribute('data-a2a-receipt-fold'), '1', '展开原生轨迹后回复原文仍隐藏')
  assert.equal(a.nodeDiv.getAttribute('data-a2a-receipt-open'), null, '不产生「展开原文」状态')
  barA.click()
  assert.equal(a.nativeBtn.nativeClicks, 2, '再点 → 再次触发原生收起')
  assert.equal(a.nativeBtn.getAttribute('aria-expanded'), 'false', '宿主原生处理轨迹收起')
  assert.equal(barA.getAttribute('aria-expanded'), 'false')
  assert.equal(barA.textContent, RECEIPT_CHIP_LABEL + ' ⌄', '收起态角标复位')
  // 2) 来信触发的白底回复（0.2.24 用户令：白底无气泡=本机思考/结果，默认折叠；窗口主体=信件往来）：
  //    折叠栏「本机处理 · 用时 3 秒 ⌄」+ 回复正文默认折叠隐藏（DOM 保留，点击展开原生处理轨迹）
  const barB = b.procNode.children.find((x) => x.className === 'a2a-local-bar')
  assert.ok(barB, '真实内容回合同样有本机处理折叠栏')
  assert.equal(barB.textContent, '本机处理 · 用时 3 秒 ⌄', '无处理轨迹时省略条数只报用时')
  assert.equal(b.nodeDiv.getAttribute('data-a2a-receipt-fold'), '1', '0.2.24 来信触发的白底回复默认折叠（不占窗口正文）')
  assert.ok(b.content.parentElement === b.nodeDiv, '折叠只隐藏不删原文')
  // 点击 → 程序触发宿主原生 turn-process 按钮展开处理轨迹（原生 DOM，零改写）
  barB.click()
  assert.equal(b.nativeBtn.nativeClicks, 1, '点击折叠栏 → 触发宿主原生 turn-process 展开')
  assert.equal(b.nativeBtn.getAttribute('aria-expanded'), 'true', '宿主原生处理轨迹展开')
  assert.equal(barB.textContent, '本机处理 · 用时 3 秒 ⌃', '展开态角标翻转')
  barB.click()
  assert.equal(b.nativeBtn.getAttribute('aria-expanded'), 'false', '再点 → 原生收起')
  assert.equal(barB.textContent, '本机处理 · 用时 3 秒 ⌄', '收起态复位')
  // 3) 有工具调用回合（如 a2a_send 回信）：折叠栏含「处理轨迹 2 条 · 用时 4 秒」，白底回复同样默认折叠；展开走原生
  const barC = c.procNode.children.find((x) => x.className === 'a2a-local-bar')
  assert.equal(barC.textContent, '本机处理 · 处理轨迹 2 条 · 用时 4 秒 ⌄', '工具回合折叠栏=本机处理 · 处理轨迹 N 条 · 用时 X 秒')
  assert.equal(c.nodeDiv.getAttribute('data-a2a-receipt-fold'), '1', '0.2.24 工具回合白底回复同样默认折叠（我方去信由蓝气泡投影呈现）')
  barC.click()
  assert.equal(c.nativeBtn.nativeClicks, 1, '工具回合展开原生处理轨迹')
  assert.equal(c.nativeBtn.getAttribute('aria-expanded'), 'true')
  assert.equal(barC.textContent, '本机处理 · 处理轨迹 2 条 · 用时 4 秒 ⌃')
  // 4) 直发（非来信触发）回合不挂本机处理折叠块、原生栏不动、不留我方侧标记
  assert.equal(d.procNode.children.filter((x) => x.className === 'a2a-local-bar').length, 0, '直发回合不挂本机处理块')
  assert.equal(d.nativeBtn.getAttribute('data-a2a-local-native-btn'), null, '直发回合原生栏不隐藏')
  assert.equal(d.proc.getAttribute('data-a2a-local-side'), null, '直发回合不标我方侧组')
  // 4b) 无原生可展开按钮（disabled）的纯收执回合 → 不挂栏（原生最干净解），原文仍隐藏
  const e = mkTurn(5, { text: Q14 })
  e.nativeBtn.disabled = true
  ui.applyContactReceiptFold(main)
  assert.equal(e.procNode.children.filter((x) => x.className === 'a2a-local-bar').length, 0, '原生按钮不可展开 → 不挂折叠栏（无 ⌄ 假入口）')
  assert.equal(e.nodeDiv.getAttribute('data-a2a-receipt-fold'), '1', '纯收执回复原文仍打折叠标记（CSS 一律隐藏）')
  // 4b2) 无 turn-trigger 的历史纯收执回合（DOM 仅剩回复）+ 原生按钮可展开 → 同样隐藏原文并挂本机处理栏
  const f = mkTurn(6, { text: Q14, letter: false })
  ui.applyContactReceiptFold(main)
  const barF = f.procNode.children.find((x) => x.className === 'a2a-local-bar')
  assert.ok(barF, '无来信卡的历史纯收执回合同样挂本机处理栏')
  assert.equal(f.nodeDiv.getAttribute('data-a2a-receipt-fold'), '1', '历史纯收执回复原文隐藏（不再展示转述腔）')
  assert.equal(f.proc.getAttribute('data-a2a-local-side'), 'own', '历史纯收执本机处理栏同属我方侧组')
  barF.click()
  assert.equal(f.nativeBtn.nativeClicks, 1, '历史纯收执点击 → 原生 turn-process 展开')
  barF.click()
  // 4c) 原生处理轨迹成员（data-turn-process-member）随本机处理块同标我方侧
  const mem = mkEl('div'); mem.setAttribute('data-chat-node-key', 'm1'); mem.setAttribute('data-chat-flow-kind', 'assistant-step')
  mem.setAttribute('data-chat-turn', '1'); mem.setAttribute('data-chat-group-part', 'reasoning'); mem.setAttribute('data-turn-process-member', 'true')
  main.appendChild(mem)
  ui.applyContactReceiptFold(main)
  assert.equal(mem.getAttribute('data-a2a-local-side'), 'own', '展开的原生处理轨迹成员同属我方侧组')
  // 5) 幂等：再跑一遍不重复挂栏
  ui.applyContactReceiptFold(main)
  assert.equal(a.procNode.children.filter((x) => x.className === 'a2a-local-bar').length, 1, '重复清扫幂等（单折叠栏）')
  assert.equal(a.procNode.children[0].className, 'a2a-local-bar', '折叠栏仍在最上方')
  // 6) 纯收执文本变真实内容（仍是来信触发回合）→ 0.2.24 白底回复仍默认折叠，仅折叠栏标签转真实内容形态
  a.content.textContent = '新的真实回复：已把结果整理成三条。'
  ui.applyContactReceiptFold(main)
  assert.equal(a.nodeDiv.getAttribute('data-a2a-receipt-fold'), '1', '来信触发回合（非纯收执）仍默认折叠白底回复')
  assert.equal(a.proc.getAttribute('data-a2a-local-side'), 'own', '内容回合本机处理块仍属我方侧组')
  const barA2 = a.procNode.children.find((x) => x.className === 'a2a-local-bar')
  assert.equal(barA2.textContent, '本机处理 · 用时 2 秒 ⌄', '折叠栏标签转为真实内容形态（含用时）')
  assert.ok(a.content.parentElement === a.nodeDiv, '原文仍在 DOM')
  // 6b) 非来信触发回合的原生回复保持可见、不挂栏（用户直发/非唤醒回合原生形态）
  const g = mkTurn(7, { text: '用户直发后原生会话里的模型回复，不是来信触发。', letter: false })
  ui.applyContactReceiptFold(main)
  assert.equal(g.nodeDiv.getAttribute('data-a2a-receipt-fold'), null, '非来信回合原生回复不折叠')
  assert.equal(g.procNode.children.filter((x) => x.className === 'a2a-local-bar').length, 0, '非来信普通回合不挂本机处理栏')
  assert.equal(g.proc.getAttribute('data-a2a-local-side'), null, '非来信普通回合不标我方侧')
})

test('r38 R1[wire]: 联系窗本机处理块接入 + 原生样式锚 + 旧拍 worklog 毒标退场 + 处理轨迹 chip 保留', () => {
  assert.ok(CLIENT_SRC.includes('applyContactReceiptFold(mainEl);'), 'applyContactPolish 接入本机处理块')
  assert.ok(CLIENT_SRC.includes('[data-a2a-local-native-btn="1"]{display:none!important}'), '本机回合隐藏宿主原生「已完成」按钮（只留一个折叠栏）')
  assert.ok(CLIENT_SRC.includes('[data-a2a-receipt-fold="1"] > :not(.a2a-local-bar){display:none!important}'), '0.2.22 纯收执回复原文一律隐藏（折叠/展开都不显示）')
  assert.ok(CLIENT_SRC.includes('.a2a-local-bar{display:inline-flex;align-items:center;gap:4px;margin:0;padding:0;'), '本机处理折叠栏=原生样式（纯文字+角标、无边框无底色、弱化）')
  assert.ok(CLIENT_SRC.includes("let s = '本机处理';"), '折叠栏归属词=本机处理')
  // 用户反馈：分组间距统一 + 去冗余（仅联系窗）
  assert.ok(CLIENT_SRC.includes("mainEl.setAttribute('data-a2a-contact-window', '1')"), '联系窗作用域标记在锤（仅 contact 窗）')
  assert.ok(CLIENT_SRC.includes('[data-a2a-contact-window="1"] [data-chat-flow-kind="turn-tail"]{display:none!important}'), '联系窗隐藏宿主 turn-tail 用量/时间冗余行')
  assert.ok(CLIENT_SRC.includes('[data-a2a-contact-window="1"] [data-chat-flow-kind="turn-trigger"]{margin-top:20px!important}'), '0.2.22 对端来信卡组间 20px（异组拉开）')
  assert.ok(CLIENT_SRC.includes('[data-a2a-contact-window="1"] [data-chat-flow-kind="user"]{margin-top:8px!important}'), '0.2.22 本机处理栏贴紧我方去信气泡 8px（同组紧贴）')
  assert.ok(CLIENT_SRC.includes('[data-a2a-contact-window="1"] [data-chat-flow-kind="turn-process"]{margin-top:20px!important}'), '0.2.22 对端来信卡→本机处理组（我方侧独立组）组间 20px')
  assert.ok(CLIENT_SRC.includes('[data-a2a-contact-window="1"] [data-a2a-local-side="own"] .a2a-local-bar{display:flex!important;width:fit-content!important;margin-left:auto!important}'), '0.2.22 本机处理折叠栏右对齐=我方侧独立组，与对端来信卡分组')
  assert.ok(CLIENT_SRC.includes('[data-a2a-contact-window="1"] [data-a2a-local-side="own"] .PEgw2q_row{justify-content:flex-end!important}'), '0.2.22 展开的原生处理轨迹行内容右对齐紧跟本机处理栏（同一视觉块）')
  assert.ok(CLIENT_SRC.includes('.ZBoSVG_root[data-a2a-local-side="own"] .ZBoSVG_title{margin-left:auto!important}'), '0.2.22 原生处理组标题（已完成分析）右对齐归我方侧')
  assert.ok(CLIENT_SRC.includes(':has([data-a2a-receipt-fold="1"]){display:none!important}'), '纯收执回复流件整件隐藏（不留幽灵间距）')
  assert.ok(CLIENT_SRC.includes('nbNow.click(); // 原生展开/收起处理轨迹（零改写）'), '展开=程序触发宿主原生 turn-process（原生处理轨迹 DOM，纯收执/内容统一路径）')
  assert.ok(!CLIENT_SRC.includes("localBarKind = 'receipt'"), '无旧纯收执翻原文分支残留')
  // 旧拍 applyPinboard 把全部 assistant 行标 worklog 折进「处理轨迹」——0.2.21 已删该标记段
  const pinStart = CLIENT_SRC.indexOf('function applyPinboard(')
  const pinEnd = CLIENT_SRC.indexOf('function applyContactLetterRows(', pinStart)
  const pinBlock = CLIENT_SRC.slice(pinStart, pinEnd)
  assert.ok(!pinBlock.includes("body2.setAttribute('data-a2a-worklog', '1')"), 'applyPinboard 不再新产 assistant worklog 标记（模型回答原生显示）')
  assert.ok(CLIENT_SRC.includes("if (role === 'rail' || role === 'contact') return"), 'cleanTimelineNode worklog 短路仍在（r35-D 不回退）')
  // 处理轨迹 chip 功能保留（点击展开/收起 + 计数文案仍在）
  assert.ok(CLIENT_SRC.includes('处理轨迹 '), '「处理轨迹 N 条」chip 文案与机制保留')
  assert.ok(CLIENT_SRC.includes('.a2a-fold-chip{display:inline-flex;align-items:center;margin-top:6px;margin-bottom:2px;'), 'fold chip 上下留白（不贴边裁切）')
  assert.ok(CLIENT_SRC.includes('scroll-margin-top:12px'), 'fold chip 滚动定位留白')
})

test('r38 R6[self-identity]: 我的对外名归全局「我方身份」区（不选联系人也可见可改）；联系人详情只留对端信息', () => {
  assert.ok(CLIENT_SRC.includes("'data-a2a-self-identity': ''"), '全局我方身份区钩子在')
  assert.ok(CLIENT_SRC.includes("h('div', { className: 'a2a-card-title' }, '我方身份')"), '自身面板=我方身份卡')
  assert.ok(!CLIENT_SRC.includes('data-a2a-detail-selfname'), '联系人详情里不再有我的对外名入口')
  const hits = (CLIENT_SRC.match(/selfIdentity/g) || []).length
  assert.ok(hits >= 3, 'selfIdentity 定义+无联系人分支+有联系人分支都渲染（全局可达）')
  assert.ok(CLIENT_SRC.includes("h('span', null, '给 TA 的备注')"), '联系人详情备注语义=我对对端的备注（非我的自身设置）')
  assert.ok(CLIENT_SRC.includes("'data-a2a-selfname-input'") && CLIENT_SRC.includes("'setSelfDisplayName'"), '改名 RPC 保留')
  assert.ok(CLIENT_SRC.includes("'data-a2a-wb-self': ''"), '对外工作台（我方自身面板）身份行可改名，不选联系人也可见可改')
})

test('r38 R3[summary]: 右栏联系窗摘要=线程主题 + 最近信件（来信/去信 · 预览 30 字；旧服务端回落 lastDirectBody；缺字段整行不渲染）', () => {
  const ui = loadClient(null)
  const s1 = ui.dockSummaryLines({ subject: '回复：联测-Q14-053518', lastLetterBody: '在，联测-Q14-053518 已收到，确认收到。这是一段超过三十个字的回复正文用来验证截断行为是否正确', lastLetterDir: 'in', lastDirectBody: '请简单回一句确认收到' }, {})
  assert.equal(s1.subject, '线程主题：回复：联测-Q14-053518', '第一行=线程主题（不再叫「当前会话」）')
  assert.ok(s1.recent.startsWith('最近信件：来信 · 在，联测-Q14-053518'), '第二行=最近信件 + 方向 + 正文')
  assert.equal(s1.recent.replace('最近信件：来信 · ', '').length, 30, '正文截断 30 字')
  assert.ok(!s1.recent.startsWith('最近信件：去信'), '最近一条是来信 → 不误标去信')
  const s2 = ui.dockSummaryLines({ subject: '联测-Q13', lastLetterBody: '请立刻给对端发一封信', lastLetterDir: 'out' }, {})
  assert.equal(s2.recent, '最近信件：去信 · 请立刻给对端发一封信', '去信方向点名')
  const s3 = ui.dockSummaryLines({ subject: '旧行', lastDirectBody: '旧服务端最近直发原话' }, {})
  assert.equal(s3.recent, '最近信件：去信 · 旧服务端最近直发原话', '旧服务端缺 lastLetterBody → 回落 lastDirectBody（按去信）')
  const s4 = ui.dockSummaryLines(null, { subject: '新协作会话', title: '对外智能体-B', lastDirectBody: null })
  assert.equal(s4.subject, '线程主题：新协作会话', '草稿态主题回落 THREAD.subject')
  assert.equal(s4.recent, null, '无任何信件正文 → null（整行不渲染，零空占位）')
  const s5 = ui.dockSummaryLines({ subject: '', lastLetterBody: 'undefined', lastDirectBody: '' }, { title: '对外智能体-B' })
  assert.equal(s5.subject, '线程主题：对外智能体-B', '主题空退联系人名')
  assert.equal(s5.recent, null, '字面坏值/空串 → 不渲染')
  // 服务端数据位在锤（queueList + threadIndex 两处只读透出）
  assert.equal((SERVER_SRC.match(/lastLetterBody: String\(agg\?\.lastRow\?\.preview/g) ?? []).length, 2, 'queueList/threadIndex 均透出 lastLetterBody')
  assert.ok(SERVER_SRC.includes("lastLetterDir: agg?.lastRow ?"), 'lastLetterDir 方向位在锤')
})

// ── 4. 本地时区时间 + 接收幽灵行根因 ───────────────────────────────────────
test('r38 R4[time]: fmtTime 本地时区格式与宿主会话一致（同 Date 本地分量；非法值兜底不吐 Invalid Date）', () => {
  const ui = loadClient(null)
  const iso = '2026-12-31T12:35:11.000Z'
  const d = new Date(iso)
  const p2 = (n) => String(n).padStart(2, '0')
  const want = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds())
  assert.equal(ui.fmtTime(iso), want, 'fmtTime=本地时区分量（UTC+8 下 20:35:11 而非 12:35:11）')
  if (d.getTimezoneOffset() !== 0) assert.notEqual(ui.fmtTime(iso), '2026-12-31 12:35:11', '非 UTC 时区下不再显示 UTC 时刻')
  assert.equal(ui.fmtTime(''), '—', '空值 —')
  assert.equal(ui.fmtTime(null), '—', 'null —')
  assert.equal(ui.fmtTime('not-a-date'), 'not-a-date', '非法值原样截断兜底')
  assert.ok(CLIENT_SRC.includes("'data-a2a-audit-history-row'"), '审计历史行锚仍在')
  // 审计历史行/发送记录时间均走 fmtTime（本地时区）
  assert.ok(/data-a2a-audit-history-row[\s\S]{0,600}fmtTime\(r\.lastAt\)/.test(CLIENT_SRC), '审计历史行时间=fmtTime(r.lastAt)')
})

test('r38 R4[ghost]: 终态标注信封投影——已标注线程判终态（清工作台接收「处理中」幽灵行）；无标注不影响', async () => {
  const { terminalAnnotationStates } = await import('../lib/index.js')
  const tmp = mkdtempSync(join(tmpdir(), 'a2a-r38-'))
  try {
    const processed = join(tmp, 'processed')
    const inbox = join(tmp, 'inbox')
    mkdirSync(processed, { recursive: true }); mkdirSync(inbox, { recursive: true })
    writeFileSync(join(processed, 'b6efc5-term-836a58759f1f.json'), JSON.stringify({
      id: 'term-836a58759f1f', threadId: 't-cw-mybjoznb-17d7', ts: '2026-12-31T12:35:11.170Z',
      body: '[a2a-terminal] state=done reasonCode=quiet_close\n主题：联测-F-203335',
    }))
    writeFileSync(join(processed, 'b6efc5-m-normal.json'), JSON.stringify({
      id: 'm-normal', threadId: 't-normal', ts: '2026-12-31T12:33:40.891Z', body: '普通来信，不是终态标注',
    }))
    const st = terminalAnnotationStates({ processedDir: processed, inboxDir: inbox })
    assert.equal(st.get('t-cw-mybjoznb-17d7'), 'done', 'F-203335 终态标注 → done（receipt 处理中幽灵行移出）')
    assert.equal(st.has('t-normal'), false, '普通信封不入映射')
    writeFileSync(join(inbox, 'x-term-exp.json'), JSON.stringify({ id: 'term-exp', threadId: 't-exp', body: '[a2a-terminal] state=expired' }))
    const st2 = terminalAnnotationStates({ processedDir: processed, inboxDir: inbox })
    assert.equal(st2.get('t-exp'), 'expired', 'inbox 未消费标注同样投影为终态')
  } finally { try { rmSync(tmp, { recursive: true, force: true }) } catch { /* win handles */ } }
  // queueSnapshot 接线锚：terminalAnnotationStates 兜底 threadStateOf
  assert.ok(SERVER_SRC.includes('const annStates = (() => { try { return terminalAnnotationStates(P) } catch { return new Map() } })()'), 'queueSnapshot 接入终态标注投影')
  assert.ok(SERVER_SRC.includes("const st = annStates.get(k)"), 'threadStateOf 读标注投影判终态')
})

// ── 5. 直发状态 chip 同行 + Q15 无头回信归属 ───────────────────────────────
test('r38 R5[inline-chip]: 去信送达态=与时间同样式纯文字、位于时间左侧（无胶囊框/前缀），旧独立行 wrapper 自愈摘除', () => {
  assert.ok(CLIENT_SRC.includes('const actionsEl = el.querySelector?.(\'[class*="_actions"]\') ?? null;'), '挂进宿主用户行 actions 容器（时间/复制钮同行）')
  assert.ok(CLIENT_SRC.includes('actionsEl.insertBefore(chip, actionsEl.firstChild ?? null)'), '状态文字插在时间左侧（firstChild）')
  assert.ok(CLIENT_SRC.includes('oldWrap.remove?.();'), '旧版独立行 wrapper 自愈摘除（不占纵向高度）')
  assert.ok(CLIENT_SRC.includes('.a2a-direct-chip{display:inline;margin:0;padding:0;font-size:13px;line-height:24px;font-weight:400;color:var(--dsw-alias-label-tertiary, rgba(129,133,140,.92));background:none;border:none;border-radius:0;white-space:nowrap}'), '状态文字=与宿主时间同样式纯文字（13px/24px/同色、无背景边框圆角）')
  assert.ok(CLIENT_SRC.includes('const label = letterOutLabel(hit);'), '文案去掉「直达对端 · 」前缀（直接文字：已送达/已入队）')
  assert.ok(!CLIENT_SRC.includes("'直达对端 · ' +"), '不再拼「直达对端 · 」胶囊文案')
  assert.ok(!CLIENT_SRC.includes('letterOutState'), '「对方处理中…」等待态已按用户反馈撤销（不保留）')
})

test('r38 R5[letter-time]: 对端来信时间移到卡片下方左对齐、仅显示时间（与我方去信时间同样式）；卡头只留【来自】+主题；归属注记仍在卡内', () => {
  const ui = loadClient(null)
  const wrap = ui.renderWakeLetterRows([{ from: '对外智能体-B', subject: '回复：联测-Q15-054816', body: '在，联测-Q15-054816 已收到，确认收到。', originNote: '原请求由「对外智能体」会话发起，不在本窗（详见该会话任务）' }], '14:43')
  assert.equal(wrap.getAttribute('data-a2a-letter-rows'), '1', '来信行容器在')
  const row = wrap.children[0]
  const t = wrap.children[1]
  assert.equal(row.getAttribute('data-a2a-letter-in'), '1', '来信卡片第一子')
  assert.ok(t && t.getAttribute('data-a2a-letter-time') === '1', '时间行在卡片之后（wrap 第二子）')
  assert.equal(t.parentElement, wrap, '时间位于卡片外下方')
  assert.equal(t.textContent, '14:43', '只显示时间（无「已送达」前缀/无方向词）')
  assert.ok(t.style.cssText.includes('font-size:13px') && t.style.cssText.includes('line-height:24px') && t.style.cssText.includes('font-weight:400') && t.style.cssText.includes('rgba(129,133,140,.92)'), '字号/行高/字重/颜色与我方去信时间一致')
  assert.ok(!row.descendants().some((d) => d.tag === 'time' || d.getAttribute('data-a2a-letter-time') != null), '卡片内部不再包含时间（卡头行内时间退场）')
  const head = row.children[0]
  assert.equal(head.children.length, 1, '卡头只留【来自 对外智能体-B】')
  assert.equal(head.children[0].textContent, '【来自 对外智能体-B】')
  assert.equal(row.children[1].textContent, '主题：回复：联测-Q15-054816', '主题行保留')
  const org = row.children[2]
  assert.equal(org.getAttribute('data-a2a-letter-origin-note'), '1', 'Q15 归属注记仍在卡内')
  assert.ok(/原请求由「对外智能体」会话发起/.test(org.textContent), '归属注记文案不变')
  assert.equal(row.children[3].textContent, '在，联测-Q15-054816 已收到，确认收到。', '正文仍在卡内')
  // 无时间不渲染时间行
  const wrap2 = ui.renderWakeLetterRows([{ from: '对外智能体-B', subject: '', body: '正文' }], '')
  assert.equal(wrap2.children.length, 1, '无时间文本不渲染时间行')
  // 源码锚点
  assert.ok(CLIENT_SRC.includes("t.setAttribute('data-a2a-letter-time', '1')"), '时间行语义务实标记')
  assert.ok(!CLIENT_SRC.includes('head.appendChild(t)'), '卡头行内时间已移除')
  assert.ok(CLIENT_SRC.includes('margin:4px 0 0 2px;padding:0;font-size:13px;line-height:24px;font-weight:400'), '卡片下方左对齐时间样式锚')
})

test('r38 R5[attribution]: 回信原请求不在本窗时加归属注记（Q15 案例）；本窗直发的一来一往不加注', () => {
  const ui = loadClient(null)
  const { letterInOriginNote } = ui
  const OUTS = [
    { id: 'm-q13', subject: '联测-Q13-053451', body: '请简单回一句确认收到', dir: 'out' },
    { id: 'm-q14', subject: '联测-Q14-053518：在吗？请简单回一句确认收到。', body: '联测-Q14-053518：在吗？请简单回一句确认收到。', dir: 'out' },
    { id: 'm-q15', subject: '联测-Q15-054816', body: '请简单回一句确认收到', dir: 'out' },
  ]
  const visible = new Set(['联测-Q14-053518：在吗？请简单回一句确认收到。'])
  const n15 = letterInOriginNote({ subject: '回复：联测-Q15-054816', body: '已收到联测-Q15-054816，确认收到。' }, OUTS, visible)
  assert.ok(n15 && n15.includes('原请求由「对外智能体」会话发起') && n15.includes('不在本窗'), 'Q15 回信（rail 发起）→ 注记点明来源会话=对外智能体（rail），不出现无头回信')
  assert.ok(!n15.includes('联测-Q15-054816'), '注记不复述主题编号（避免与卡片主题重复）')
  const n13 = letterInOriginNote({ subject: '回复：联测-Q13-053451', body: '已收到联测-Q13-053451，确认收到。' }, OUTS, visible)
  assert.ok(n13 && n13.includes('原请求由「对外智能体」会话发起'), 'Q13 回信（rail 发起，虽同线程后标 contact-direct）→ 原请求气泡不在本窗 → 同样加注')
  assert.equal(letterInOriginNote({ subject: '回复：联测-Q14-053518', body: '在，联测-Q14-053518 已收到，确认收到。' }, OUTS, visible), null, 'Q14 回信原请求=本窗直发气泡 → 完整一来一往，不加注')
  assert.equal(letterInOriginNote({ subject: '初次问候', body: '你好' }, OUTS, visible), null, '对端主动来信无原请求 → 不加注（不误标）')
  assert.equal(letterInOriginNote({ subject: '', body: 'x' }, OUTS, visible), null, '无主题不误判')
  // 接线：信件行渲染注记 + 可见去信气泡收集
  assert.ok(CLIENT_SRC.includes("b.originNote = letterInOriginNote(b, LETTER_ENH.out, visibleOutBodies) ?? '';"), 'applyContactLetterRows 计算归属注记')
  assert.ok(CLIENT_SRC.includes("org.setAttribute('data-a2a-letter-origin-note', '1');"), '来信行渲染归属注记行')
  assert.ok(CLIENT_SRC.includes("const visibleOutBodies = new Set([...(mainEl.querySelectorAll?.('[data-chat-flow-kind=\"user\"] [class*=\"bubble\"]') ?? [])]"), '拉取本窗可见去信原话集合')
})

// ── 6. 0.2.24 工具去信蓝气泡投影（我方发出的信在联系窗可见+送达状态，直发去重）──────
test('r41 UI[out-proj]: 工具发出的信投影成我方蓝色去信气泡（带送达状态/发送时间）；直发原生气泡去重；幂等/清理', () => {
  const ui = loadClient(null)
  const ts = '2026-01-01T07:11:53.000Z'
  const out = [
    { id: 'm-direct', dir: 'out', status: 'sent', body: '请继续处理刚才的 selfcheck 文件', ts, threadId: 't-a' },
    { id: 'm-tool', dir: 'out', status: 'sent', body: '你好，对账结果如下：未办结 0 项。', ts, threadId: 'e2b740ea' },
    { id: 'm-queued', dir: 'out', status: 'queued', body: '排队中的新任务', ts: '2026-01-01T07:12:00.000Z', threadId: 't-b' },
    { id: 'm-empty', dir: 'out', status: 'sent', body: '   ', ts },
  ]
  const natives = new Set(['请继续处理刚才的 selfcheck 文件'])
  const plan = ui.planOutLetterProjection(out, natives, new Set())
  assert.equal(plan.add.length, 2, '仅工具发出且未在直发气泡呈现的信被投影（空正文/直发去重）')
  assert.equal(JSON.stringify(plan.add.map((x) => x.id)), JSON.stringify(['m-tool', 'm-queued']), '按发送时间升序')
  assert.equal(plan.add[0].status, '已送达', 'sent→已送达')
  assert.equal(plan.add[0].time, ui.shortClock(ts), '真实发送时间 HH:MM')
  assert.equal(plan.add[1].status, '已入队', 'queued→已入队')
  const plan2 = ui.planOutLetterProjection(out, natives, new Set(['m-tool', 'm-gone']))
  assert.equal(JSON.stringify(plan2.add.map((x) => x.id)), JSON.stringify(['m-queued']), '已投影 id 不重复')
  assert.equal(JSON.stringify(plan2.stale), JSON.stringify(['m-gone']), '不再存在的投影节点进清理列表')
  const row = ui.buildOutLetterBubble(plan.add[0])
  assert.ok(String(row.className).includes('a2a-mrow-self'), '我方侧右对齐行')
  assert.equal(row.getAttribute('data-a2a-letter-out-proj'), 'm-tool', '信封 id 幂等锚')
  const stack = row.children[0]
  const bubble = stack.children[0]
  assert.equal(bubble.className, 'a2a-bubble', '蓝色去信气泡样式（与直发同款）')
  assert.equal(bubble.children[0].textContent, plan.add[0].body, '正文逐字')
  const meta = stack.children[1]
  assert.equal(meta.textContent, '已送达 ' + ui.shortClock(ts), '状态+真实发送时间')
  assert.ok(CLIENT_SRC.includes('applyOutLetterProjection(mainEl, sid);'), 'applyContactPolish 接入去信投影')
  assert.ok(CLIENT_SRC.includes("row.setAttribute(OUT_PROJ_ATTR, String(item.id));"), '投影节点幂等锚在锤')
  assert.ok(CLIENT_SRC.includes("if (natives.has(body)) continue; // 直发原生气泡已呈现 → 去重"), '直发去重锚在锤')
  assert.ok(CLIENT_SRC.includes("const hitId = shortId.length >= 6 && tt.includes(shortId);"), '信封短 id 精确回查回合锚在锤')
  assert.ok(CLIENT_SRC.includes("if (!host) continue; // 对不上本窗回合 → 不投影（不堆末回合）"), '对不上回合不投影锚在锤')
})
