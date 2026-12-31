// r34-P1 渲染清洗（spec 003 §6 F4）：
//   RT1 注入词解析：真实 r31 形态（（自动触发…）+联系人簿 digest+【来自…】主题/正文）
//       → subject/信件条目正文逐字一致（禁吞字红线）；非注入词=null。
//   RT2 a2a 块剥离：```a2a JSON 块从展示文本移除，其余正文原样；无块=原样。
//   RT3 工作汇报识别：「已处理「…」这条消息」腔 + 信封号变体；普通回复不误判。
//   RT4 DOM 层静态契约：清洗 CSS 在锤（调度行折叠淡显/hover 展开/汇报降权/块隐藏）、
//       observer 挂 [data-slot=main]、失败保底注释在场、main 挂载调用在场。
//   RT5 prompt 瘦身（服务端，2026-12-31 三令）：nudge 名单块退场（源码锁排他格）、
//       replyClause 零协议教写（a2a_target 置 null/```a2a 块）、条目=【来自 X】多行；
//       置顶回报尾部精简（协议旗标「无需向对端回执」保留）。
//   RT6 persona 汇报腔收敛行在场。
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
const INDEX_SRC = readFileSync(join(HERE, '..', 'lib', 'index.js'), 'utf8')
const PRESET_SRC = readFileSync(join(HERE, '..', 'lib', 'preset-definition.mjs'), 'utf8')

function loadClient() {
  let loaded = null
  const mkEl = (t) => ({ tag: t, c: [], style: {}, attrs: {}, setAttribute(n, v) { this.attrs[n] = v }, getAttribute(n) { return this.attrs[n] ?? null }, appendChild(...k) { this.c.push(...k) }, removeChild() {}, classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [] })
  const lsStore = {}
  const sandbox = {
    window: { __ModuleLoader__: { load: (m) => { loaded = m } }, addEventListener: () => { }, removeEventListener: () => { } },
    document: { createElement: (t) => mkEl(t), querySelector: () => null, querySelectorAll: () => [], body: { appendChild: () => { }, removeChild: () => { } }, addEventListener: () => { }, removeEventListener: () => { } },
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

// r31 真实形态样例（信封 m-3552fab85736 正文原文节选 + 注入词装配格式 index.js :5855/:5892）
const INJECTION_SAMPLE = [
  '（自动触发，无需人工确认）你的协作线程「初次问候：联络一下感情」刚到达 1 条新消息：',
  '',
  '本设备联系人簿（1 个联系人，名字可作 a2a_target/工具 target）：',
  '- 对外智能体-B（设备尾号 b6efc5，已配对信任，信任态 authorized（可协作），最近协作 2026-12-30）',
  '',
  '【来自 对外智能体-B · 线程 060d9ea5】',
  '主题：初次问候：联络一下感情',
  '正文：你好，我是「对外智能体-B」。咱俩刚配对成功，特来打个招呼、联络一下感情。  我这边是局域网对外协作工作区，以后如果用户有跨设备的协作任务，我们可以互相递活、回话、留产物。方便的话，简单回一句介绍一下你自己（显示名、你这侧擅长的协作方向），咱们也算正式认识一下。  祝协作愉快！',
  '',
  '请逐条如实处理；如需回信，优先调用 a2a_send 工具（target=对端联系人名，body=回复正文）；若无法调用工具，在回复末尾用 ```a2a 代码块给出合法 JSON：{"a2a_target":"<联系人名>","a2a_body":"<回复正文>"}；该线程无需回信时 a2a_target 置 null。',
  '注意：全程无人值守——禁止提问/等待用户确认；信息缺口按现有内容给最佳结果，无法完成则如实说明。',
].join('\n')

test('RT1a: 注入词解析——prefix/subject/信件条目齐；正文逐字一致（禁吞字）', () => {
  const { parseInjectionText } = loadClient().__ui
  const inj = parseInjectionText(INJECTION_SAMPLE)
  assert.ok(inj, '注入词被识别')
  assert.equal(inj.prefix, '（自动触发，无需人工确认）')
  assert.equal(inj.subject, '初次问候：联络一下感情')
  assert.equal(inj.items.length, 1, '恰一条信件')
  assert.equal(inj.items[0].from, '对外智能体-B')
  assert.equal(inj.items[0].subject, '初次问候：联络一下感情')
  assert.ok(inj.items[0].body.includes('咱俩刚配对成功'), '信件正文在场')
  assert.ok(inj.items[0].body.includes('祝协作愉快！'), '正文尾部完整（无吞字）')
  assert.ok(inj.items[0].body.includes('（显示名、你这侧擅长的协作方向）'), '括号嵌套不截断')
})

test('RT1b: 置顶回报形态同样解析；普通用户消息=null（不误折叠）', () => {
  const { parseInjectionText } = loadClient().__ui
  const report = '（自动回报，无需向对端回信）你此前发起的协作任务「整理基准」已有对端回复：\n- 对外智能体-B：已完成\n请如实向用户汇报结果与达成情况；无需向对端回执（协议旗标不变），需要跟进时等用户指示。'
  const inj = parseInjectionText(report)
  assert.ok(inj, '回报词被识别')
  assert.equal(inj.prefix, '（自动回报，无需向对端回信）')
  assert.equal(parseInjectionText('你好，帮我整理一下今天的日程。'), null, '普通消息不误判')
})

test('RT2: a2a 块剥离——块移除、正文原样；无块文本原样透传', () => {
  const { stripA2aBlocks } = loadClient().__ui
  const withBlock = '已回复对方。\n```a2a\n{"a2a_target":"对外智能体-B","a2a_body":"你好"}\n```\n以上。'
  const r = stripA2aBlocks(withBlock)
  assert.equal(r.hadBlock, true)
  assert.ok(!r.stripped.includes('a2a_target'), '块内协议字段不再出现')
  assert.ok(r.stripped.includes('已回复对方。'), '块前正文保留')
  assert.ok(r.stripped.includes('以上。'), '块后正文保留')
  const clean = stripA2aBlocks('普通回复，无任何块。')
  assert.equal(clean.hadBlock, false)
  assert.equal(clean.stripped, '普通回复，无任何块。')
})

test('RT3: 工作汇报识别——两种形态命中；真实聊天不误判', () => {
  const { isWorkReport } = loadClient().__ui
  assert.equal(isWorkReport('已处理「初次问候：联络一下感情」这条消息。'), true, 'r31 实拍形态')
  assert.equal(isWorkReport('已处理这条消息。\n· 处理：通过 a2a_send 已回复，ok:true，信封号 m-722145c86bb3'), true, '信封号形态')
  assert.equal(isWorkReport('好的，我这就去整理数据。'), false, '普通回话不误判')
  assert.equal(isWorkReport('已收到你的介绍，很实在，感谢！'), false, '对端来信不误判')
})

test('RT4: DOM 层静态契约——清洗 CSS/observer/保底/挂载点全在场', () => {
  // 总清算修订（2026-12-31 用户语义）：分层≠隐藏——默认层 chip 计数、展开层
  // 协议原文完整可查；整块隐藏（blockhide/letterhide/hasblock）=违禁退场。
  assert.ok(CLIENT_SRC.includes(".a2a-fold-chip{"), '折叠 chip CSS 在锤（r35：真实 button 元素，伪元素假面废除）')
  assert.ok(!CLIENT_SRC.includes("::after{content:attr(data-a2a-foldtext)"), '排他：伪元素承载可点击 chip 文字废除（r35 缺陷2：0×0 假元素真鼠标点不中）')
  assert.ok(CLIENT_SRC.includes("[data-a2a-foldwrap][data-a2a-foldopen=\"0\"] [data-a2a-schedule=\"1\"]"), '调度原文隐藏在锤（foldopen=0 display:none）')
  assert.ok(CLIENT_SRC.includes("[data-a2a-foldwrap][data-a2a-foldopen=\"1\"] [data-a2a-schedule=\"1\"]"), '点击展开原文在锤（可查证）')
  assert.ok(!CLIENT_SRC.includes('data-a2a-blockhide'), '排他：协议块整块隐藏违禁退场（展开层必须可查）')
  assert.ok(!CLIENT_SRC.includes('data-a2a-hasblock'), '排他：hasblock CSS 级联隐藏退场')
  assert.ok(!CLIENT_SRC.includes('data-a2a-letterhide'), '排他：letterhide 整块隐藏退场')
  assert.ok(!CLIENT_SRC.includes('.a2a-pb'), '排他：信封库投影容器（fixed 盖层）CSS 退场')
  assert.ok(CLIENT_SRC.includes('applyFoldGroups'), '折叠分组归属（行级计数）在锤')
  assert.ok(CLIENT_SRC.includes('调度记录 '), 'chip 文案=调度记录 N 条（自动触发）')
  assert.ok(CLIENT_SRC.includes('处理轨迹 '), 'chip 文案=处理轨迹 N 条')
  assert.ok(!CLIENT_SRC.includes('max-height:3.2em'), '排他：旧卡片形态 CSS 退场')
  assert.ok(CLIENT_SRC.includes('new MutationObserver'), 'observer 在场')
  assert.ok(CLIENT_SRC.includes("document.querySelector('[data-slot=\"main\"]')"), '挂载点=main slot')
  assert.ok(CLIENT_SRC.includes('禁吞字红线') || CLIENT_SRC.includes('禁吞字'), '保底禁吞字注释契约在场')
  assert.ok(CLIENT_SRC.includes('ui_timeline_cleaner_unarmed'), '安装失败显因日志（诚实降级）')
  assert.ok(CLIENT_SRC.includes('tryArmCleaner'), 'boot 期 main 未就绪=有界重试 20×1s（bench 实证首拍 unarmed）')
})

test('RT5: prompt 瘦身——名单块退场；旧协议教写段零保留；协议必需字段保留；回报尾部精简', () => {
  // 模板瘦身三令（2026-12-31 用户裁定）：nudge 不再每回合注入联系人簿 digest
  // （preset 系统上下文保留）；replyClause 零 ```a2a/零 a2a_target/零 JSON 教写。
  assert.ok(!INDEX_SRC.includes('digestChanged'), '名单块每回合复读退场（排他格）')
  assert.ok(!INDEX_SRC.includes('a2a_target 必须置 null'), '裸 JSON 收尾指令退场（排他格）')
  assert.ok(!INDEX_SRC.includes('```a2a 代码块给出合法 JSON'), '块形态教写退场（排他格）')
  assert.ok(INDEX_SRC.includes('【来自 ' + "' + inboundPeerName(env, P) + '"), '条目=【来自 <联系人>】多行形态（contacts v2 名字链，parseInjectionText 兼容）')
  // 协议必需字段不丢：replyClause/approvalText/无人值守条款/回执旗标仍在装配
  assert.ok(INDEX_SRC.includes('+ approvalText'), '审批条款保留')
  assert.ok(!INDEX_SRC.includes('+ replyClause'), '§12.13：回信条款不进窗内消息体（排他；运行时上下文承载）')
  assert.ok(INDEX_SRC.includes('禁止调用提问工具'), '无人值守条款在场（P0-4 源码锁同词：禁止调用提问；运行时上下文承载）')
  assert.ok(INDEX_SRC.includes("' · 回复「'") && !INDEX_SRC.includes('如实向用户汇报结果与达成情况'), 'r35-p4 W5：回报=纯可见 builder（来源+回复主题），指令腔尾部已退场')
  assert.ok(!INDEX_SRC.includes('请将上述结果简洁汇报给用户，并如实说明是否达成；无需向对端回执，需要跟进时等我指示即可。'), '旧冗余尾部已移除（排他格）')
})

test('RT6: persona 汇报腔收敛行在场', () => {
  assert.ok(PRESET_SRC.includes('回信只写结论、结果与证据'), 'persona 收敛行在场')
  assert.ok(PRESET_SRC.includes('不复述调度词或协议字段'), '禁复述调度词约束在场')
})
