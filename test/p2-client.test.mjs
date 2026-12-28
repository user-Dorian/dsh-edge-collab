// Rev.3 净室重建客户端结构回归（specs/002-2-edge-collab-impl UI 净室轮）：
//   C1  dirPairOf 方向映射：我方侧=displayName（缺省 Atlas），信封 from 字面量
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

test('C1: dirPairOf——我方侧=D4 displayName（缺省 Atlas）/ 出站 to=联系人名 / from 缺失按方向回退', () => {
  const { dirPairOf } = loadClient().__ui
  const self = 'SELF123'
  const peer = 'PEER456'
  // 入站：to=我方沙箱 → to 侧=我方显示名（信封 from=B 保留为对端名）
  const inMsg = { from: 'B', fromDeviceId: peer, to: 'sandbox:' + self, toDeviceId: self }
  const inDir = dirPairOf(inMsg, self, '小北')
  assert.equal(inDir.from, 'B')
  assert.equal(inDir.to, 'Atlas')
  // 出站：我方侧一律 config displayName（from=selfName 字面量不透出）
  const outMsg = { from: 'A', fromDeviceId: self, to: 'sandbox:' + peer, toDeviceId: peer }
  const outDir = dirPairOf(outMsg, self, '小北')
  assert.equal(outDir.from, 'Atlas')
  assert.equal(outDir.to, '小北')
  // from 缺失：按 fromDeviceId 方向回退（出站=我方显示名）
  const noFrom = { fromDeviceId: self, toDeviceId: peer }
  assert.equal(dirPairOf(noFrom, self, '小北').from, 'Atlas')
  // contactTitle 缺失 → 对端兜底（裸 id 不上屏）
  assert.equal(dirPairOf(outMsg, self, null).to, '对端')
})

test('C2: Bubble——native chat 几何（Rev.2.5k：本侧右/对端左 mrow 类 + 气泡色类 + meta 行；禁邮件版式回潮）', () => {
  const { Bubble } = loadClient().__ui
  const sent = Bubble({
    m: { id: 'm1', box: 'SENT', body: '结果：137×42=5754', ts: '2026-12-28T09:30:00Z' },
    dir: { from: 'Atlas', to: '小北' },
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
  assert.match(txt, /Atlas → 小北/, '方向进 meta 行')
  assert.match(txt, /已读/, '投递状态进 meta 行')
  assert.ok(!txt.includes('对 小北 可见'), '信封可见范围文案（邮件版式）不再出现')
  assert.ok(!rowCls.includes('a2a-brow'), '旧 a2a-brow 全宽行类不回潮（Rev.2.5k 打回项）')
  // 对端镜像：入站=mrow-peer + peer 气泡类
  const recv = Bubble({
    m: { id: 'm2', box: 'UNREAD', body: '反转结果', ts: '2026-12-28T09:32:00Z' },
    dir: { from: '小北', to: 'Atlas' },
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

test('C7: Rev.2.5m 矩阵静态面——提示页/管理视图/Atlas 高亮面在案；置灰与提示条废弃；语境切换不抛', () => {
  const ui = loadClient().__ui
  // 提示页/管理视图/Atlas 高亮 = 矩阵行的实现面；右栏生命周期管理器（A2）在案
  for (const fn of ['mountCenterPrompt', 'unmountCenterPrompt', 'openCenterView', 'closeCenterView', 'applyAtlasSel', 'openAtlas', 'rpSync', 'rpCloseAll', 'openAtlasWorkbench']) {
    assert.equal(typeof ui[fn], 'function', fn + ' 在案')
  }
  assert.ok(typeof ui.RP.ready === 'boolean', 'RP.ready 注册竞速标志在案')
  // 源码静态契约：资源中心不再置灰（data-disabled 注入点已删）、提示条已废弃
  assert.ok(!SRC.includes("setAttribute('data-disabled', '1')"), '资源中心置灰态注入已删除（Rev.2.5m 裁决）')
  assert.ok(!SRC.includes('sbShowResNote'), '3.5s 提示条已废弃（改为中区管理视图）')
  assert.ok(SRC.includes('hHd-Xa_panelActive'), 'Atlas 高亮=真件选中 class')
  // 语境切换路径（stub DOM 下全走守卫分支）：切 tab/清选中/开视图均不抛
  const { sbSetTab, threadClear, chooseThread, openCenterView, closeCenterView, applyAtlasSel } = ui
  assert.doesNotThrow(() => { sbSetTab('agent'); sbSetTab('user'); threadClear(); chooseThread({ deviceId: 'P1', threadKey: 't1', displayName: 'x', subject: 's' }); threadClear(); openCenterView('a', 'b'); closeCenterView(); applyAtlasSel(true); applyAtlasSel(false) }, '语境切换全路径零抛错')
})
