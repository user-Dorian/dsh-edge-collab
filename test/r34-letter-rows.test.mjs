import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const SRC = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf-8')

// vm sandbox 加载（与 r34-p1-render 同法）：取 __ui 测试钩子
function loadClient() {
  let loaded = null
  const mkEl = (t) => ({ tag: t, c: [], style: {}, attrs: {}, setAttribute(n, v) { this.attrs[n] = v }, getAttribute(n) { return this.attrs[n] ?? null }, appendChild(...k) { this.c.push(...k) }, removeChild() {}, classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [] })
  const lsStore = {}
  const sandbox = {
    window: { __ModuleLoader__: { load: (m) => { loaded = m } }, addEventListener: () => { }, removeEventListener: () => { } },
    document: { createElement: (t) => mkEl(t), querySelector: () => null, querySelectorAll: () => [], body: { appendChild: () => { }, removeChild: () => { } }, addEventListener: () => { }, removeEventListener: () => { } },
    localStorage: { getItem: (k) => (k in lsStore ? lsStore[k] : null), setItem: (k, v) => { lsStore[k] = String(v) }, removeItem: (k) => { delete lsStore[k] } },
    require: (name) => {
      if (name === 'react') return { createElement: (t, p, ...c) => ({ t, p, c }), useState: (v) => [typeof v === 'function' ? v() : v, () => { }], useEffect: () => { }, memo: (x) => x }
      if (name === 'react-dom/client') return { createRoot: () => ({ render: () => { } }) }
      if (name === 'react-dom') return { createPortal: () => null }
      return new Proxy({}, { get: () => () => null })
    },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => { },
    console: { log: () => { }, warn: () => { }, error: () => { }, info: () => { }, debug: () => { } },
    location: { href: 'http://localhost/' }, navigator: { userAgent: 'test' },
    Date, Math, JSON, Map, Set, Promise, Array, Object, String, Number, Boolean, RegExp, Error, Symbol,
  }
  sandbox.globalThis = sandbox
  const fn = new Function('require', 'window', 'document', 'localStorage', 'console', 'location', 'navigator', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', SRC)
  fn(sandbox.require, sandbox.window, sandbox.document, sandbox.localStorage, sandbox.console, sandbox.location, sandbox.navigator, sandbox.setTimeout, sandbox.clearTimeout, sandbox.setInterval, sandbox.clearInterval)
  return loaded ? loaded.factory(sandbox.require) : null
}

test('LETTER-1: ②信件行定义形制——两枚 conversationEvents 定义契约在场', () => {
  assert.ok(SRC.includes("kind: 'a2a-letter-in'"), 'letter-in kind 在锤')
  assert.ok(SRC.includes("kind: 'a2a-letter-out'"), 'letter-out kind 在锤')
  assert.ok(SRC.includes("target: 'chat'"), 'target=chat 在锤（宿主 compaction 同款）')
  assert.ok(SRC.includes('role: \'start\'') && SRC.includes("role: 'update'"), 'match 归并 role 在锤（start/update）')
  assert.ok(SRC.includes('update: (context, match)'), 'update(context, match) 折叠签名在锤')
  assert.ok(SRC.includes('anchorSeq'), 'anchorSeq 在锤（chatNode 形制）')
})

test('LETTER-2: letter-in 形制——正文走 RPC 真源，事件 body 不读（通道断点裁定）', () => {
  assert.ok(SRC.includes('【来自 '), '来自头粗体首行')
  assert.ok(SRC.includes('data-a2a-letter-in'), '自有节点标记在锤（零宿主 DOM 触碰）')
  assert.ok(SRC.includes('resolveLetterBody'), 'RPC 取正文函数在锤')
  assert.ok(SRC.includes("call('lettersForPeer'"), '既有 lettersForPeer RPC 在锤（零新造 RPC）')
  assert.ok(SRC.includes('LETTER_BODY_CACHE'), '正文缓存按 envelopeId 在锤')
  // letterInDefinition.start 不得读 event.data.body（日志恒 [redacted]）
  const defSrc = SRC.slice(SRC.indexOf('const letterInDefinition'), SRC.indexOf('const letterOutDefinition'))
  assert.ok(!/d\.body/.test(defSrc), '排他：letter-in 定义零 event.data.body 读取')
  assert.ok(defSrc.includes('reasonCode'), 'thread_closed reasonCode 终态映射在场')
})

test('LETTER-3: 诚实三态——加载占位/不可用+重试/逐字；禁 [redacted 与 undefined 上屏', () => {
  assert.ok(SRC.includes('正文加载中…'), '加载中占位（非空白非 redacted）')
  assert.ok(SRC.includes('正文不可用'), '取不到=正文不可用+重试')
  assert.ok(SRC.includes("'重试'"), '重试按钮在场')
  assert.ok(SRC.includes("raw.startsWith('[redacted')"), '[redacted 防御性拒渲染判定在场')
  // 渲染面排他：信件行视图段零 [redacted 字面渲染、零裸 undefined
  const viewSrc = SRC.slice(SRC.indexOf('const LetterInView'), SRC.indexOf('const LETTER_TYPE_IN'))
  assert.ok(!viewSrc.includes("'[redacted"), '排他：视图零 [redacted 上屏')
  assert.ok(!/\bundefined\b/.test(viewSrc.replace(/===\s*undefined|!==\s*undefined|typeof/g, '')), '排他：视图零 undefined 字面值渲染')
  // LETTER_BODY_CACHE 不缓存 redacted 形态
  assert.ok(!LETTER_BAD_CACHE())
  function LETTER_BAD_CACHE() { return /LETTER_BODY_CACHE\.set\([^)]*redacted/i.test(SRC) }
})

test('LETTER-4: resolveLetterBody 隔离实证——命中/未命中/RPC 失败/redacted 拒收', async () => {
  const ex = loadClient()
  assert.ok(ex?.__ui?.resolveLetterBody, '__ui.resolveLetterBody 测试钩子导出')
  ex.__ui.LETTER_BODY_CACHE.clear()
  const ok = await ex.__ui.resolveLetterBody(async (m, deviceId) => {
    assert.equal(m, 'lettersForPeer', '调既有 RPC 名')
    return { letters: [{ id: 'm-abc', body: '第一行\n第二行' }] }
  }, 'b6efc5', 'm-abc')
  assert.deepEqual(ok, { state: 'ok', body: '第一行\n第二行' }, '命中=逐字（换行保留=处理件真源）')
  const miss = await ex.__ui.resolveLetterBody(async () => ({ letters: [] }), 'b6efc5', 'm-none')
  assert.deepEqual(miss, { state: 'fail', body: '' }, '未命中=fail（诚实不可用）')
  const boom = await ex.__ui.resolveLetterBody(async () => { throw new Error('rpc down') }, 'b6efc5', 'm-dead')
  assert.deepEqual(boom, { state: 'fail', body: '' }, 'RPC 失败=fail 不抛穿')
  const red = await ex.__ui.resolveLetterBody(async () => ({ letters: [{ id: 'm-red', body: '[redacted len=42]' }] }), 'b6efc5', 'm-red')
  assert.deepEqual(red, { state: 'fail', body: '' }, '[redacted] 拒渲染=fail')
  const empty = await ex.__ui.resolveLetterBody(async () => ({ letters: [{ id: 'm-e', body: '' }] }), 'b6efc5', 'm-e')
  assert.deepEqual(empty, { state: 'fail', body: '' }, '空 body=fail（不渲染空字）')
  const cached = ex.__ui.LETTER_BODY_CACHE.get('m-abc')
  assert.deepEqual(cached, { state: 'ok', body: '第一行\n第二行' }, '缓存落键')
})

test('LETTER-5: letter-out 零正文 + 注册面 + 诚实降级', () => {
  const view = SRC.slice(SRC.indexOf('const LetterOutView'), SRC.indexOf('const LETTER_TYPE_IN'))
  assert.ok(!view.includes('d.body'), '排他：letter-out 视图零 body 读取')
  assert.ok(SRC.includes('我发给 '), '行首「我发给 <peer>：」在锤')
  const chip = SRC.match(/LETTER_CHIP_OUT = \{([^}]*)\}/)
  assert.ok(chip && /queued/.test(chip[1]) && /delivered/.test(chip[1]) && /expired/.test(chip[1]), '状态 chip 三态')
  assert.ok(SRC.includes('ctx.uiConversation.events.register(letterInDefinition)'), 'letter-in 定义注册')
  assert.ok(SRC.includes('ctx.uiConversation.events.register(letterOutDefinition)'), 'letter-out 定义注册')
  assert.ok((SRC.match(/name: 'conversation\.chat\.node', key: 'a2a-letter-/g) || []).length === 2, 'chat.node slot 两枚（key=kind）')
  assert.ok(SRC.includes("const inject = ['slots', 'remote', 'uiConversation']"), 'uiConversation 服务注入声明')
  assert.ok(SRC.includes('ui_letter_rows_skipped'), '服务缺席=诚实降级日志（禁静默降级）')
  assert.ok(SRC.includes('registerLetterRows(ctx, call)'), 'apply 注册调用带 call（RPC 通道注入）')
  assert.ok(/key: 'a2a-letter-in', inject: \(\) => \(\{ call \}\)/.test(SRC), 'letter-in 视图注入 call')
})
