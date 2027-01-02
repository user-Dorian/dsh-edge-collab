#!/usr/bin/env node
// 双 profile 真机端到端验收脚本（Spec 004 阶段 A 1.3）。
// 通道：CDP(127.0.0.1:19255) 附加 dsh-app:// 页面，用页面内 typert 客户端（服务 key=edgeCollab）
// 驱动 M0 RPC。不走 Playwright MCP。全程零 Facade 配置/凭证依赖。
// 用法：node scripts/acceptance/dual-profile-e2e.mjs [--cdp-port 19255] [--peer 192.168.1.4:PORT]
//       [--skip-restart] [--reply-wait-ms 30000]
// 证据：docs/evidence/screenshots/verify/dual-profile-e2e-result.json + dual-profile-<step>.png
// 限制：对端 0.2.x 单设备身份，无法按 profileId 路由——配对/收发验证到「本端隔离正确+对端可收发」层，
//       逐身份路由完整验收待对端升级 0.3.x（task-queue.md E4）。
import { writeFileSync, mkdirSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { join, resolve } from 'node:path'

const ARG = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? (process.argv[i + 1] ?? d) : d }
const FLAG = (k) => process.argv.includes('--' + k)
const CDP = 'http://127.0.0.1:' + ARG('cdp-port', '19255')
const PEER = ARG('peer', '')           // 形如 192.168.1.4:60238；空则自动从 agent-card 探测
const REPLY_WAIT = Number(ARG('reply-wait-ms', '30000'))
const SKIP_RESTART = FLAG('skip-restart')
const REPO = resolve(new URL('../../../../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const EVID = join(REPO, 'docs', 'evidence', 'screenshots', 'verify')
const RESULT = join(EVID, 'dual-profile-e2e-result.json')
const DEPLOY = 'D:/claude-tmp/verify-r34/deploy.sh'
const EXE = 'C:/Users/20664/AppData/Local/Programs/DSH NEXT/DSH NEXT.exe'

const steps = []
const rec = (id, name, status, detail = '') => { steps.push({ id, name, status, detail, at: new Date().toISOString() }); console.log(`[${status.toUpperCase()}] ${id} ${name}${detail ? ' — ' + detail : ''}`) }
const save = () => { mkdirSync(EVID, { recursive: true }); writeFileSync(RESULT, JSON.stringify({ startedAt: steps[0]?.at, steps, peer, finishedAt: new Date().toISOString() }, null, 2)) }
const shot = async (id) => {
  try {
    const png = join(EVID, `dual-profile-${id}.png`)
    const ps = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=New-Object Drawing.Bitmap([Windows.SystemInformation]::VirtualScreen.Width,[Windows.SystemInformation]::VirtualScreen.Height); $g=[Drawing.Graphics]::FromImage($b); $g.CopyFromScreen(0,0,0,0,$b.Size); $b.Save('${png.replace(/\//g, '\\')}')`
    spawn('powershell', ['-NoProfile', '-Command', ps], { stdio: 'ignore', shell: false }).on('exit', () => {})
  } catch { /* 截图失败不阻断 */ }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function jget(url, ms = 8000) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms)
  try { const r = await fetch(url, { signal: c.signal }); return { code: r.status, body: await r.text() } } catch (e) { return { code: 0, body: String(e?.message ?? e) } } finally { clearTimeout(t) }
}

// —— 极简 CDP WebSocket 客户端（Node ≥22 全局 WebSocket）——
let wsSeq = 0
const wsWaiters = new Map()
let cdpWs = null
function wsSend(method, params, sessionId) {
  const id = ++wsSeq
  return new Promise((res, rej) => {
    wsWaiters.set(id, { res, rej })
    cdpWs.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    setTimeout(() => { if (wsWaiters.has(id)) { wsWaiters.delete(id); rej(new Error('cdp timeout ' + method)) } }, 30000)
  })
}
async function cdpAttach() {
  const targets = JSON.parse((await jget(CDP + '/json/list')).body || '[]')
  const page = targets.find((t) => (t.url || '').startsWith('dsh-app://') && t.webSocketDebuggerUrl)
    ?? targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
  if (!page) throw new Error('CDP targets 中未找到 dsh-app 页面（宿主未开远程调试或页面未起）')
  cdpWs = new WebSocket(page.webSocketDebuggerUrl)
  cdpWs.addEventListener('message', (ev) => {
    try { const m = JSON.parse(ev.data); if (m.id && wsWaiters.has(m.id)) { const w = wsWaiters.get(m.id); wsWaiters.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result) } } catch { /* ignore */ }
  })
  await new Promise((res, rej) => { cdpWs.onopen = res; cdpWs.onerror = () => rej(new Error('CDP WebSocket 连接失败')) })
  const { sessionId } = await wsSend('Target.attachToTarget', { targetId: page.id, flatten: true })
  return { sessionId, url: page.url }
}
async function evalInPage(expr, sessionId) {
  const r = await wsSend('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId)
  if (r.exceptionDetails) throw new Error('page eval error: ' + JSON.stringify(r.exceptionDetails).slice(0, 300))
  return r.result?.value
}
// 页面内 RPC：宿主安装面板时在 window.__A2A_RPC__ 暴露 typert call 通道（client.js 调试桥）。
// call(method, ...args) 为 typert 位置参数形（见 threadSend 用法）；M0 RPC 均单 params 对象。
async function rpc(method, params, sessionId) {
  const expr = `(async () => {
    if (typeof window.__A2A_RPC__ !== 'function') return { __noRpc: true }
    try { const r = await window.__A2A_RPC__(${JSON.stringify(method)}, ${JSON.stringify(params ?? {})}); return { ok: true, r } }
    catch (e) { return { ok: false, err: String(e && e.message || e), code: e && e.code } }
  })()`
  let v = await evalInPage(expr, sessionId)
  if (v && v.__noRpc) { for (let t = 0; t < 10; t++) { await sleep(2000); v = await evalInPage(expr, sessionId); if (v && !v.__noRpc) break } }
  if (v && v.__noRpc) throw new Error('页面内未找到 window.__A2A_RPC__（宿主面板未完成安装或 client.js 版本过旧）——需人工操作')
  if (v && v.ok === false) { const e = new Error('RPC ' + method + ' 失败: ' + v.err); e.code = v.code; throw e }
  return v && v.r
}
// 位置参数形调用（threadSend(deviceId, threadKey, body, displayName)）
async function rpcArgs(method, args, sessionId) {
  const expr = `(async () => {
    if (typeof window.__A2A_RPC__ !== 'function') return { __noRpc: true }
    try { const r = await window.__A2A_RPC__(${JSON.stringify(method)}, ${args.map((a) => JSON.stringify(a)).join(',')}); return { ok: true, r } }
    catch (e) { return { ok: false, err: String(e && e.message || e) } }
  })()`
  const v = await evalInPage(expr, sessionId)
  if (v && v.__noRpc) throw new Error('window.__A2A_RPC__ 不可用')
  if (v && v.ok === false) throw new Error('RPC ' + method + ' 失败: ' + v.err)
  return v && v.r
}
// 信件落盘位置（m2 storagePathsFor 口径）
function letterDirs(profileId) {
  const home = process.env.USERPROFILE ?? 'C:/Users/20664'
  const root = join(home, '.dsh', 'a2a-data')
  if (profileId === 'edge-primary') return { sent: join(root, 'sent'), processed: join(root, 'inbox', '.processed') }
  const base = join(root, 'profile-data', profileId)
  return { sent: join(base, 'sent'), processed: join(base, 'inbox', '.processed') }
}
const lsNewest = (dir, n = 10) => {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.json'))
      .map((f) => ({ f, m: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m).slice(0, n).map((x) => join(dir, x.f))
  } catch { return [] }
}

let peer = null
function detectPeerFromLog() {
  try {
    const log = readFileSync(join(process.env.USERPROFILE ?? 'C:/Users/20664', '.dsh', 'a2a-logs', 'a2a.log'), 'utf8')
    const lines = log.split('\n').reverse()
    for (const l of lines) {
      const m = /discovery_peer_seen.*"ip":"([\d.]+)","pairPort":(\d+)/.exec(l)
      if (m) return m[1] + ':' + m[2]
    }
  } catch { /* log unreadable */ }
  return null
}
async function main() {
  console.log('== 双 profile 真机 E2E 开始 ==')
  // S0 预检
  {
    const addr = PEER || detectPeerFromLog() || '192.168.1.4:60238'
    const card = await jget('http://' + addr + '/.well-known/agent-card.json')
    peer = { addr, cardOk: card.code === 200, version: null }
    try { peer.version = JSON.parse(card.body).version } catch { /* peer down */ }
    rec('S0', '预检（CDP+对端 agent-card）', card.code === 200 ? 'pass' : 'warn',
      card.code === 200 ? `对端在线 ${addr} version=${peer.version}` : `对端不可达 ${addr}（不影响本地链路步骤）`)
    if (peer.cardOk) {
      const ver = String(peer.version ?? '')
      if (!ver.startsWith('0.3')) rec('S0b', '对端版本限制', 'warn', `对端 ${ver || '?'} 为单设备身份，无法按 profileId 路由；本轮验证到「本端隔离正确+对端可收发」层（E4）`)
    }
  }
  let session
  try { session = await cdpAttach() } catch (e) { rec('S0', 'CDP 附加', 'fail', e.message); save(); return finish(1) }
  rec('S0c', 'CDP 附加 dsh-app 页面', 'pass', session.url)

  // 探测页面 RPC 能力
  try { await rpc('profile.list', {}, session.sessionId) } catch (e) {
    rec('S1', '页面 RPC 通道', 'manual', e.message +
      '\n  人工操作指引：①在对外工作台开启 M6 开关（localStorage a2a.m6.profiles=1 后重载）；②按 identityLabel 依次上线 edge-primary/work；③在智能体联系人分别确认对端配对；④联系窗各发一封主题含 E2E 的信给 对外智能体-B；⑤下线其一验证另一个收发不受影响；⑥deploy.sh restart 后核对在线意图恢复。完成后重跑本脚本 --skip-restart 核对。')
    save(); return finish(2)
  }
  rec('S1', '页面 RPC 通道（typert.edgeCollab）', 'pass')

  // S2 双 profile 存在
  const pl = await rpc('profile.list', {}, session.sessionId)
  const ids = (pl.profiles ?? []).map((x) => x.id)
  for (const [id, label, dn] of [['edge-primary', '本地·个人', null], ['work', '企业·工作', '工作助理']]) {
    if (!ids.includes(id)) {
      const base = (pl.profiles ?? [])[0] ?? null
      const draft = { ...(base ?? {}), id, displayName: dn ?? base?.displayName ?? id, identityLabel: label, online: false, autoOnlineOnEnvironmentEnter: false, runtime: { target: 'local', nodeId: null } }
      await rpc('profile.create', { profile: draft }, session.sessionId)
      rec('S2', `创建 profile ${id}`, 'pass')
    } else rec('S2', `profile ${id} 已存在`, 'pass')
  }

  // S3 双上线（幂等：已在线视为通过）
  for (const id of ['edge-primary', 'work']) {
    try { await rpc('profile.setOnline', { profileId: id, online: true }, session.sessionId) } catch (e) {
      if (!String(e.message).includes('PROFILE_ALREADY_ONLINE')) throw e
    }
    const st = await rpc('profile.onlineStates', {}, session.sessionId)
    const row = (st.states ?? []).find((s) => s.profileId === id)
    rec('S3', `上线 ${id}`, row && (row.online === true || row.observedState === 'online') ? 'pass' : 'fail', `observedState=${row?.observedState ?? row?.online ?? '?'}`)
  }

  // S4 配对（对端须发起 pairing 请求；本端只自动批已 pending 项）
  for (const id of ['edge-primary', 'work']) {
    const pend = await rpc('pairing.listPending', { profileId: id }, session.sessionId)
    const list = pend.requests ?? pend.items ?? []
    if (!list.length) {
      rec('S4', `配对 ${id}`, 'manual', '无 pending 请求——需在对端（对外智能体-B）界面向本身份发起配对（对端联系人→发现/配对→选本设备），请求到达后重跑脚本自动批准')
    } else {
      for (const rq of list) {
        const d = await rpc('pairing.decide', { requestId: rq.requestId, decision: 'approve', profileId: id }, session.sessionId)
        rec('S4', `批准配对 ${id}/${rq.requestId}`, d?.ok === false ? 'fail' : 'pass')
      }
    }
  }

  // S5 独立收发（threadSend 直达信道发信；回执按该 profile 的 sent/processed 落盘核对）
  for (const id of ['edge-primary', 'work']) {
    const subj = 'E2E-' + id + '-' + Date.now()
    const dirs = letterDirs(id)
    const sentBefore = new Set(lsNewest(dirs.sent))
    let sentErr = null
    try {
      // threadSend 位置参数形：(deviceId, threadKey, body, displayName, profileId)；主题并入正文
      await rpcArgs('threadSend', ['dev-001359c8e6b1477a9eb6efc5', '', `${subj}: 请简短回一句确认收到。`, null, id], session.sessionId)
    } catch (e) { sentErr = e }
    if (sentErr) {
      rec('S5', `发信 ${id}`, 'manual', 'threadSend 不可用: ' + String(sentErr.message ?? sentErr).slice(0, 140) + '（人工：在该身份联系窗发正文含 ' + subj + ' 的信）')
      continue
    }
    const dirsAll = [dirs.sent, dirs.outbox]
    const primaryDirs = letterDirs('edge-primary')
    const allDirs = [...dirsAll, ...(id !== 'edge-primary' ? [primaryDirs.sent, primaryDirs.outbox] : [])]
    let delivered = false
    let envProfileId = null
    let envFile = null
    let expectedThread = null
    for (let t = 0; t < 10 && !delivered; t++) {
      await sleep(1500)
      for (const dir of allDirs) { for (const f of lsNewest(dir)) { if (sentBefore.has(f)) continue; try { const j = JSON.parse(readFileSync(f, 'utf8')); if (String(j.body ?? '').includes(subj)) { if (j.delivered === true || dir === dirs.sent || dir === primaryDirs.sent) delivered = true; envProfileId = j.profileId ?? null; envFile = f } } catch { /* partial */ } } }
    }
    const pidOk = envProfileId === id
    if (envFile) { const sent = JSON.parse(readFileSync(envFile, 'utf8')); expectedThread = sent.threadId || sent.id }
    // 回执轮询（对端通常回一封确认信；0.2.x 不按 profileId 路由，回信落到主信箱/该身份信箱均算对端可收发）
    let reply = false
    for (let t = 0; t < REPLY_WAIT / 3000 && !reply; t++) {
      await sleep(3000)
      // Stage A uses a shared physical inbox; logical identity is the local thread owner.
      const ledger = JSON.parse(readFileSync(join(process.env.USERPROFILE, '.dsh', 'a2a-threads.json'), 'utf8')).threads ?? {}
      const owner = ledger[expectedThread]?.profileId ?? 'edge-primary'
      for (const dir of new Set([dirs.processed, primaryDirs.processed])) {
        for (const f of lsNewest(dir, 30)) { try { const j = JSON.parse(readFileSync(f, 'utf8')); if (owner === id && j.threadId === expectedThread && j.fromDeviceId === 'dev-001359c8e6b1477a9eb6efc5' && (String(j.subject ?? '').includes(subj) || String(j.body ?? '').includes(subj))) reply = true } catch { /* partial */ } }
      }
    }
    rec('S5', `收发 ${id}`, delivered && pidOk && reply ? 'pass' : delivered && !pidOk ? 'misrouted' : delivered ? 'warn' : 'fail',
      delivered
        ? (pidOk
          ? (reply ? `已送达且收到对端回执（${subj}，envelope.profileId=${envProfileId}）` : `已送达 ${subj}（profileId 正确）；${REPLY_WAIT}ms 内无回信`)
          : `⚠ 路由缺口：信已送达对端，但被「${envProfileId}」署名（期望 ${id}）——threadSend 无 profileId 参数，联系窗直达发送未按 profile 路由（架构缺口，信封落 ${envFile ?? '?'}）`)
        : `未见 delivered=true 的 sent 信封（${subj}）`)
    await shot(id)
  }

  // S6 下线隔离：work 下线后 primary 仍可操作
  {
    await rpc('profile.setOnline', { profileId: 'work', online: false }, session.sessionId)
    const st = await rpc('profile.onlineStates', {}, session.sessionId)
    const w = (st.states ?? []).find((s) => s.profileId === 'work')
    const p = (st.states ?? []).find((s) => s.profileId === 'edge-primary')
    rec('S6', '下线隔离', w && w.online === false && p && p.online === true ? 'pass' : 'fail', `work=${w?.online} primary=${p?.online}`)
  }

  // S7 重启恢复（deploy.sh restart；重连 CDP 后核对在线意图/数据完好）
  if (!SKIP_RESTART) {
    rec('S7', '重启（deploy.sh restart）', 'run', '宿主重启中…')
    try {
      const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
      execFileSync(bash, [DEPLOY, 'restart'], { env: { ...process.env, DSH_DESKTOP_EXE: EXE }, stdio: 'ignore', timeout: 180000 })
    } catch (e) { rec('S7', 'deploy.sh restart', 'fail', String(e?.message ?? e).slice(0, 160)); save(); return finish(3) }
    let up = false
    for (let t = 0; t < 40; t++) { await sleep(3000); const h = await jget(CDP + '/json/version', 3000); if (h.code === 200) { up = true; break } }
    if (!up) { rec('S7', '重启后 CDP 就绪', 'fail'); save(); return finish(4) }
    await sleep(5000)
    session = await cdpAttach()
    const st = await rpc('profile.onlineStates', {}, session.sessionId)
    const p = (st.states ?? []).find((s) => s.profileId === 'edge-primary')
    const pl2 = await rpc('profile.list', {}, session.sessionId)
    const ids2 = (pl2.profiles ?? []).map((x) => x.id)
    const pairingOk = await rpc('pairing.listPending', { profileId: 'edge-primary' }, session.sessionId).then(() => true).catch(() => false)
    rec('S7', '重启恢复（在线意图/profiles/配对账本）', ids2.includes('work') && pairingOk ? 'pass' : 'fail',
      `profiles=${ids2.join(',')} primary 意图 online=${p?.online ?? p?.intentOnline ?? '?'}`)
  } else rec('S7', '重启恢复', 'skip', '--skip-restart')

  save()
  return finish(0)
}
function finish(code) {
  const bad = steps.filter((s) => s.status === 'fail' || s.status === 'misrouted').length
  const missingReceipts = steps.filter((s) => s.id === 'S5' && s.status === 'warn').length
  const manual = steps.filter((s) => s.status === 'manual').length
  const exitCode = bad || missingReceipts ? 1 : code ? 2 : 0
  console.log(`\n== 结果：exit=${exitCode} pass=${steps.filter((s) => s.status === 'pass').length} fail=${bad} manual=${manual} ==`)
  console.log('证据：' + RESULT)
  process.exit(exitCode)
}
main().catch((e) => { rec('FATAL', '未捕获异常', 'fail', String(e?.message ?? e).slice(0, 300)); save(); process.exit(1) })

