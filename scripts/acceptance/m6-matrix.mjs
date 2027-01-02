// M6 完整实拍驱动（task-queue 1.4）。前置：宿主经 deploy.sh restart 且 A2A_PROFILE_RUNTIME=1 strict boot。
// 裸 CDP 直连 dsh-app:// target（Playwright MCP 挂不上是其限制，/json/list 有 webSocketDebuggerUrl）。
// 流程：设 localStorage 开关 → reload → 点侧栏 Atlas 入口行开对外工作台 → 断言 M6 区 →
//       驱动 RPC 检查（profile.list/observations 经前端 fetch 不可达，改 DOM 断言+console 采样）→
//       亮/暗 × 1280/430/320 截图 → 双 profile 在线切换（DOM 开关点击）→ 恢复开关默认关。
import { writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const argOf = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d }
const PORT = String(argOf('--port', '19255'))
const OUT = argOf('--out', join(dirname(fileURLToPath(import.meta.url)), '../../../docs/evidence/screenshots/m6'))
mkdirSync(OUT, { recursive: true })

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && String(t.url).startsWith('dsh-app://'))
if (!page) { console.error('NO_DSH_APP_TARGET'); process.exit(1) }
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let seq = 0; const pending = new Map()
ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } }
const send = (method, params = {}) => { const id = ++seq; return new Promise((res, rej) => { pending.set(id, (m) => m.error ? rej(new Error(method + ':' + JSON.stringify(m.error))) : res(m.result)); ws.send(JSON.stringify({ id, method, params })) }) }
const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true })
  if (r.exceptionDetails) throw new Error('EVAL: ' + JSON.stringify(r.exceptionDetails).slice(0, 300))
  return r.result.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const step = async (name, fn) => {
  try { const v = await fn(); results.push({ name, ok: true, value: v }); console.log('OK', name, v === undefined ? '' : JSON.stringify(v).slice(0, 220)) }
  catch (e) { results.push({ name, ok: false, error: String(e).slice(0, 260) }); console.log('FAIL', name, String(e).slice(0, 200)) }
}
const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(OUT, name + '.png'), Buffer.from(r.data, 'base64')) }
const openWorkbench = async () => {
  await ev(`(()=>{const c=[...document.querySelectorAll('span,div')].filter(e=>e.children.length===0&&(e.textContent||'').trim()==='Atlas');const row=c.map(e=>e.closest('[data-id],[class*=row],[class*=item],[class*=session],li,div')).filter(Boolean).find(e=>/row|item|session/i.test(String(e.className))||(e.getAttribute('data-id')||'').includes('session'));if(row){row.click();return true}return false})()`)
  await sleep(3500)
  return ev(`({wb:document.querySelectorAll('[data-a2a-workbench]').length, m6:document.querySelectorAll('[class*="a2a-m6"]').length})`)
}

await send('Page.enable'); await send('Runtime.enable')

// 1) 开关 + reload + 打开工作台
await step('enable-flag', async () => {
  await ev(`localStorage.setItem('a2a.m6.profiles','1')`)
  await send('Page.reload'); await sleep(4500)
  return openWorkbench()
})

// 2) M6 区断言：身份行/在线徽标/能力区/运行位置
await step('m6-dom-audit', () => ev(`(()=>{
  const rows=[...document.querySelectorAll('.a2a-m6-row')]
  const sec=document.querySelector('[data-a2a-m6],.a2a-m6-profile-section')
  return { secPresent: !!sec, secTxt: sec?(sec.textContent||'').slice(0,160):null,
    rows: rows.map(r=>({txt:(r.textContent||'').trim().slice(0,60), online:r.getAttribute('data-a2a-local-online'), pid:r.getAttribute('data-a2a-profile-id')})),
    allM6Classes:[...new Set([...document.querySelectorAll('[class*="a2a-m6"]')].flatMap(e=>String(e.className).split(/\\s+/).filter(c=>c.includes('a2a-m6'))))].slice(0,20) }
})()`))

// 3) 切换查看不改在线
await step('switch-view', () => ev(`(async()=>{
  const rows=[...document.querySelectorAll('.a2a-m6-row')]
  if(rows.length<2) return {skipped:'rows<2', n:rows.length}
  const b0=rows[0].getAttribute('data-a2a-local-online')
  rows[1].click(); await new Promise(r=>setTimeout(r,900))
  const a0=rows[0].getAttribute('data-a2a-local-online')
  rows[0].click(); await new Promise(r=>setTimeout(r,600))
  return {b0,a0,kept:b0===a0}
})()`))

// 4) 双 profile 在线切换（点行内在线开关；RPC 结果经开关后的徽标/原因态观测）
await step('online-toggle-work', () => ev(`(async()=>{
  const rows=[...document.querySelectorAll('.a2a-m6-row')]
  const work=rows.find(r=>(r.textContent||'').includes('工作'))
  if(!work) return {skipped:'work row not found', n:rows.length}
  const btn=work.querySelector('.a2a-m6-pill-btn,button')
  if(!btn) return {skipped:'no toggle btn'}
  const before=(work.textContent||'').trim().slice(0,60)
  btn.click(); await new Promise(r=>setTimeout(r,2500))
  const after=(work.textContent||'').trim().slice(0,60)
  return {before, after}
})()`))

// 5) 实拍矩阵 亮/暗 × 1280/430/320（M6 面板打开态）
for (const theme of ['light', 'dark']) {
  for (const w of [1280, 430, 320]) {
    await step(`shot-${theme}-${w}`, async () => {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: false })
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
      await sleep(1200)
      await shot(`${theme}-${w}`)
      return 'saved'
    })
  }
}
await send('Emulation.clearDeviceMetricsOverride')
await send('Emulation.setEmulatedMedia', { features: [] })

// 6) 恢复开关默认关 + reload
await step('restore-off', async () => {
  await ev(`localStorage.removeItem('a2a.m6.profiles')`)
  await send('Page.reload'); await sleep(3500)
  return { flag: await ev(`localStorage.getItem('a2a.m6.profiles')`), m6: await ev(`document.querySelectorAll('[class*="a2a-m6"]').length`) }
})

writeFileSync(join(OUT, 'results.json'), JSON.stringify(results, null, 2))
console.log('DONE', OUT)
ws.close(); process.exit(0)
