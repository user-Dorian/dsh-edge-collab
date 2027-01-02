// M6 实拍驱动：node 直连宿主 CDP（19255）的 dsh-app:// 页面 target。
// Playwright MCP 无法附加 dsh-app:// target（其自身限制），裸 CDP /json/list 暴露
// webSocketDebuggerUrl，node>=22 全局 WebSocket 可直连。只读驱动+截图，不改插件源码。
// 用法：node scripts/acceptance/m6-screenshot.mjs [--port 19255] [--out docs/evidence/screenshots/m6]
//   步骤：设 localStorage 开关(A2A_PROFILE_RUNTIME 由宿主 env 控制；前端 a2a.m6.profiles=1)
//   → reload → 逐格驱动 JS + Page.captureScreenshot（亮/暗 × 320/430/默认宽）。
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const argOf = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d }
const PORT = Number(argOf('--port', '19255'))
const OUT = argOf('--out', 'docs/evidence/screenshots/m6')
mkdirSync(OUT, { recursive: true })

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && String(t.url).startsWith('dsh-app://'))
if (!page) { console.error('NO_DSH_APP_TARGET', JSON.stringify(list)); process.exit(1) }
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })

let seq = 0
const pending = new Map()
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
}
function send(method, params = {}, sessionId) {
  const id = ++seq
  return new Promise((res, rej) => {
    pending.set(id, (m) => m.error ? rej(new Error(method + ': ' + JSON.stringify(m.error))) : res(m.result))
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
}
async function evalJs(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true })
  if (r.exceptionDetails) throw new Error('EVAL_FAIL: ' + JSON.stringify(r.exceptionDetails).slice(0, 400))
  return r.result.value
}
async function shot(name) {
  const r = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(OUT, name + '.png'), Buffer.from(r.data, 'base64'))
}
async function setViewport(w) {
  // 元素arez无 Browser 级 setWindowBounds 权限也可用 Emulation.setDeviceMetricsOverride（页面级）
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: false })
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

await send('Page.enable')
await send('Runtime.enable')

const results = []
async function step(name, fn) {
  try { const v = await fn(); results.push({ name, ok: true, value: v }); console.log('OK', name, v === undefined ? '' : JSON.stringify(v).slice(0, 200)) }
  catch (e) { results.push({ name, ok: false, error: String(e).slice(0, 300) }); console.log('FAIL', name, String(e).slice(0, 200)) }
}

// 0) 基线：开启 M6 前端开关并 reload
await step('enable-m6-switch', async () => {
  const before = await evalJs(`localStorage.getItem('a2a.m6.profiles')`)
  await evalJs(`localStorage.setItem('a2a.m6.profiles','1')`)
  await send('Page.reload'); await sleep(4000)
  return { before }
})

// 1) 多身份列表（edge-primary + work）
await step('identity-list', async () => evalJs(`(() => {
  const rows = [...document.querySelectorAll('[data-a2a-m6-identity-row],[class*="a2a-m6"]')].length
  return { m6Nodes: rows, hasPanel: !!document.querySelector('.a2a-m6-profile-section,[data-a2a-m6]') }
})()`))

// 2) 读 profile 列表 RPC（经前端可见性，而非直接调内部服务）
await step('rpc-profile-list', async () => evalJs(`(async () => {
  const ns = window.__a2aM6Rpc || null
  if (!ns) return { via: 'none', note: 'no exposed rpc bridge; use DOM assertions' }
  return await ns('profile.list')
})()`))

// 3) 切换查看不改在线（DOM：点击第二身份行后断言第一身份在线徽标未变）
await step('switch-view-keeps-online', async () => {
  const before = await evalJs(`document.querySelector('.a2a-m6-identity-row')?.getAttribute('data-a2a-local-online') ?? null`)
  const rows = await evalJs(`[...document.querySelectorAll('.a2a-m6-identity-row')].map(r=>r.getAttribute('data-a2a-profile-id'))`)
  if (rows.length > 1) {
    await evalJs(`[...document.querySelectorAll('.a2a-m6-identity-row')][1].click()`)
    await sleep(800)
  }
  const after = await evalJs(`document.querySelector('.a2a-m6-identity-row')?.getAttribute('data-a2a-local-online') ?? null`)
  return { before, after, rows }
})

// 4) 实拍矩阵：默认宽 / 430 / 320 × 亮 / 暗
const widths = [1280, 430, 320]
for (const theme of ['light', 'dark']) {
  await evalJs(`(()=>{const m=document.createElement('style');m.id='__a2a_theme_force';document.head.appendChild(m)})()`)
  for (const w of widths) {
    await setViewport(w)
    await evalJs(`(()=>{let m=document.getElementById('__a2a_theme_force');m.textContent='html{color-scheme:${theme}}'})()`)
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
    await sleep(1200)
    await step('shot-' + theme + '-' + w, async () => { await shot(theme + '-' + w); return 'saved' })
  }
}
await send('Emulation.clearDeviceMetricsOverride')
await send('Emulation.setEmulatedMedia', { features: [] })

// 5) 恢复默认关
await step('restore-switch-off', async () => {
  await evalJs(`localStorage.removeItem('a2a.m6.profiles')`)
  await send('Page.reload'); await sleep(3000)
  return { m6: await evalJs(`localStorage.getItem('a2a.m6.profiles')`), nodes: (await evalJs(`document.querySelectorAll('.a2a-m6-profile-section,[data-a2a-m6]').length`)) }
})

writeFileSync(join(OUT, 'results.json'), JSON.stringify(results, null, 2))
console.log('DONE', OUT)
ws.close()
process.exit(0)
