// r24 UI 缺陷修复测试加载器（非测试文件；与 p2-client.test.mjs loadClientWithDom
// 同一 vm+stub 语义的最小同构副本——p2 顶层执行整份用例，不能被 import 复用）。
// 差异点：宿主 hash 前缀参数化（hHd-Xa/bJOniG/OpoS0a 三版本硬约束）。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')

export function loadIsolated(prefix = 'bJOniG') {
  let loaded = null
  const lsStore = { _m: {}, getItem(k) { return k in this._m ? this._m[k] : null }, setItem(k, v) { this._m[k] = String(v) }, removeItem(k) { delete this._m[k] } }
  const mkEl = (tag) => {
    const cls = new Set()
    const el = {
      tag, textContent: '', style: { display: '', setProperty(k, v) { this[k] = v } }, attrs: {}, children: [], connected: true, _ev: {},
      get isConnected() { return this.connected },
      get className() { return [...cls].join(' ') },
      set className(v) { cls.clear(); for (const t of String(v).split(/\s+/)) if (t) cls.add(t) },
      classList: {
        add: (c) => cls.add(c),
        remove: (c) => cls.delete(c),
        contains: (c) => cls.has(c),
        toggle: (c, f) => { const on = f === undefined ? !cls.has(c) : Boolean(f); if (on) cls.add(c); else cls.delete(c); return on },
      },
      setAttribute(k, v) { this.attrs[k] = v },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null },
      hasAttribute(k) { return k in this.attrs },
      removeAttribute(k) { delete this.attrs[k] },
      get previousElementSibling() { return this.parent ? this.parent.children[this.parent.children.indexOf(this) - 1] ?? null : null },
      get parentElement() { return this.parent ?? null },
      insertBefore(node, ref) {
        if (ref === node) return node
        if (node.parent && node.parent.children) { const oi = node.parent.children.indexOf(node); if (oi >= 0) node.parent.children.splice(oi, 1) }
        const i = this.children.indexOf(ref)
        this.children.splice(i < 0 ? this.children.length : i, 0, node)
        node.parent = this
        return node
      },
      addEventListener(t, fn) { (this._ev[t] ||= []).push(fn) },
      removeEventListener(t, fn) { const arr = this._ev[t]; if (arr) { const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1) } },
      click() { for (const f of (this._ev.click ?? [])) f() },
      querySelector(sel) {
        const s = String(sel)
        if (s.startsWith(':scope > [data-a2a-edge-badge]')) return this.children.find((c) => 'data-a2a-edge-badge' in c.attrs) ?? null
        return null
      },
      querySelectorAll() { return [] },
      remove() { if (this.parent) { const i = this.parent.children.indexOf(this); if (i >= 0) this.parent.children.splice(i, 1); } this.connected = false; this.parent = null },
      // r25 SB-6：sbRender 整帧替换路径（与 p2-client mkEl 同语义的最小同构）
      replaceChildren(...nodes) { for (const c of this.children) { c.connected = false; c.parent = null } const flat = nodes.flatMap((n) => (n.tag === '#frag' ? n.children : [n])); for (const c of flat) c.parent = this; this.children = flat },
      appendChild(c) { this.children.push(c); c.parent = this; return c },
      closest(sel) {
        const s = String(sel)
        let n = this
        while (n) {
          if (s.startsWith('[class*="_regionArea"]') && String(n.className).split(/\s+/).some((t) => t.includes('_regionArea'))) return n
          if (s.startsWith('[data-row-key')) {
            const m = s.match(/data-row-key\^?="([^"]*)"/)
            const k = n.attrs?.['data-row-key'] ?? ''
            if (m && (m[1] ? k.startsWith(m[1]) : k !== undefined)) return n
          }
          n = n.parent
        }
        return null
      },
      getBoundingClientRect() { return { top: 0, left: 0, width: 260, height: 400 } },
      title: '',
    }
    return el
  }
  const docRows = []
  const bodyKids = []
  const kd = { capture: [], bubble: [], click: [] }
  const cap = { rows: { info: [], warn: [], error: [], debug: [], log: [] } }
  const mkLog = (k) => (...a) => cap.rows[k].push(a.map((x) => String(x)).join(' '))
  const body = {
    appendChild: (c) => { bodyKids.push(c); return c },
    removeChild: () => { },
    querySelector: () => null,
    classList: { _s: new Set(), add(c) { this._s.add(c) }, remove(c) { this._s.delete(c) }, contains(c) { return this._s.has(c) } },
  }
  const effectCleanups = []
  const reactStub = {
    createElement: (t, p, ...c) => ({ t, p, c: c.flat() }),
    useRef: (v) => ({ current: v }),
    useReducer: (red, init) => [init, (a) => a],
    useEffect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') effectCleanups.push(cleanup) },
  }
  const mainStub = { innerText: '', textContent: '', parentElement: { getBoundingClientRect: () => ({ top: 0, left: 0, width: 800, height: 600 }) } }
  const wsSlot = mkEl('div')
  wsSlot.className = prefix + '_regionArea'
  const wsWrap = mkEl('div')
  wsWrap.appendChild(wsSlot)
  const sandbox = {
    window: {
      __ModuleLoader__: { load: (m) => { loaded = m } },
      addEventListener: () => { },
      removeEventListener: () => { },
      innerWidth: 1440,
    },
    document: {
      createElement: (t) => mkEl(t),
      createDocumentFragment: () => mkEl('#frag'),
      querySelectorAll: (sel) => {
        const s = String(sel)
        if (s === '[data-row-key]') {
          const walk = (n, out) => { if ('data-row-key' in n.attrs) out.push(n); for (const c of (n.children ?? [])) walk(c, out); return out }
          return docRows.reduce((out, r) => walk(r, out), [])
        }
        if (s === '[class*="_panelList"]') return docRows.filter((r) => String(r.className).split(/\s+/).some((t) => t.includes('_panelList')))
        if (s === '[class*="_panelActive"]') return docRows.filter((r) => String(r.className).split(/\s+/).some((t) => t.includes('_panelActive')))
        if (s === 'nav') return docRows.filter((r) => String(r.tag ?? '').toLowerCase() === 'nav')
        if (s === 'button[aria-current="page"]') return docRows.filter((r) => r.tag === 'button' && r.attrs?.['aria-current'] === 'page')
        if (s === '[data-a2a-edge-entry]') return docRows.find((r) => 'data-a2a-edge-entry' in r.attrs) ? [docRows.find((r) => 'data-a2a-edge-entry' in r.attrs)] : []
        const toks = s.split(/[,\s.]+/).filter(Boolean)
        return docRows.filter((r) => toks.every((t) => String(r.className).split(/\s+/).includes(t)))
      },
      querySelector: (sel) => {
        const s = String(sel)
        if (s === '[data-slot="main"]') return mainStub
        if (s === '[data-slot="sidebar.workspaces"]') return wsSlot
        if (s.startsWith('[data-row-key=')) {
          const key = s.slice('[data-row-key='.length).replace(/"|\]|\\/g, '')
          const walk = (n) => { if (n.attrs?.['data-row-key'] === key) return n; for (const c of (n.children ?? [])) { const f = walk(c); if (f) return f } return null }
          return docRows.map(walk).find(Boolean) ?? null
        }
        return null
      },
      documentElement: { hasAttribute: () => false },
      body,
      title: '',
      localStorage: lsStore,
      addEventListener: (t, fn, o) => {
        if (t === 'keydown') (o === true ? kd.capture : kd.bubble).push(fn)
        if (t === 'click') kd.click.push(fn)
      },
      removeEventListener: (t, fn, o) => {
        if (t === 'keydown') { const arr = o === true ? kd.capture : kd.bubble; const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1) }
        if (t === 'click') { const i = kd.click.indexOf(fn); if (i >= 0) kd.click.splice(i, 1) }
      },
    },
    require: (name) => {
      if (name === 'react') return reactStub
      if (name === 'react-dom/client') return { createRoot: () => ({ render: () => { } }) }
      throw new Error('unexpected require: ' + name)
    },
    Symbol, Object, Array, JSON, Math, Date, Promise, console: { info: mkLog('info'), warn: mkLog('warn'), error: mkLog('error'), debug: mkLog('debug'), log: mkLog('log') }, Error, String, Number, Boolean, RegExp, Map, Set,
    location: { search: '' },
    setTimeout, clearTimeout,
    setInterval: (fn, ms, ...args) => setInterval(fn, ms, ...args),
    clearInterval,
    MutationObserver: class { constructor(cb) { this.cb = cb } observe() { } disconnect() { } takeRecords() { return [] } },
    ResizeObserver: class { observe() { } disconnect() { } },
    localStorage: lsStore,
  }
  vm.runInNewContext(SRC, sandbox, { filename: 'client.js' })
  assertLoaded(loaded)
  const mod = loaded.factory(sandbox.require)
  return { ui: mod.__ui, docRows, bodyKids, kd, ls: lsStore, cap, mkEl, effectCleanups, wsSlot, wsWrap, mainStub }
}
function assertLoaded(x) { if (!x) throw new Error('loader.load 未被调用') }
