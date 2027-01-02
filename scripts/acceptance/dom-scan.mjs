import { writeFileSync } from 'node:fs'
const PORT = process.argv[2] || '19255'
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && String(t.url).startsWith('dsh-app://'))
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let seq = 0; const pending = new Map()
ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } }
const send = (method, params = {}) => { const id = ++seq; return new Promise((res, rej) => { pending.set(id, (m) => m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result)); ws.send(JSON.stringify({ id, method, params })) }) }
const evalJs = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300)); return r.result.value }
const out = await evalJs(`(() => {
  const q = (s) => document.querySelectorAll(s).length
  const grab = (s, n) => [...document.querySelectorAll(s)].slice(0, n||8).map(e => ({ tag: e.tagName, cls: String(e.className).slice(0,60), txt: (e.textContent||'').trim().slice(0,30), attrs: [...e.attributes].map(a=>a.name+'='+a.value.slice(0,24)).slice(0,4).join(' ') }))
  return {
    wb: q('[data-a2a-workbench]'), m6: q('.a2a-m6-profile-section,[data-a2a-m6]'),
    sidebarRows: grab('[data-chat-node-key], .sidebar-row, [class*="session-item"], [class*="contact"]', 10),
    rightTabs: grab('[class*="tab"]', 12),
    buttons: grab('button', 20),
  }
})()`)
writeFileSync('dom-scan.json', JSON.stringify(out, null, 2))
console.log(JSON.stringify(out, null, 1).slice(0, 3000))
ws.close(); process.exit(0)
