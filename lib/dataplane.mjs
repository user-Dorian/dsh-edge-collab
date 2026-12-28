// ── dataplane —— LAN 信封数据面（specs/002-2 选型 9 + 选型 10；contracts-p3 §3）
// pairPort 自起 HTTP 服务（端口 OS 分配，bind 0）、per-contact 凭据头鉴权、
// A2A Message 信封收发、文件端点（SHA-256 去重，FILES_REGISTRY 语义）、
// AgentCard 端点。pair_request / pair_response 的 HTTP 承载也在本服务
// （契约 §2 注：pairing 不做传输，P3 实现期定 dataplane 承载）。
//
// 职责边界（契约）：不做风险判断（envelope-in 必须先经 approval-engine
// classify——wiring 收口）、不做信任管理（凭据吊销听 trust-revoked 事件）。
// 不宣称 A2A 合规 binding（findings §Q13：对象模型采用 ≠ 完整 binding）。
//
// HTTP 面（凭据头 x-edge-credential，AgentCard 与 pair 端点除外）：
//   GET  /.well-known/agent-card.json  能力声明（公开面，findings §Q13 IANA 路径）
//   POST /a2a/pair/request             pair_request（签名验签在上游 pairing）
//   POST /a2a/pair/response            pair_response（同上）
//   POST /a2a/message                  A2A Message（Content-Type application/a2a+json，A2A-Version 头）
//   POST /a2a/file                     文件上传（≤maxFileBytes，sha256 去重）
//   GET  /a2a/file/:sha8               文件下载
// 事件：envelope-in / artifact-in / pair-port-ready / pair-http-in

import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const HTTP_JSON_A2A = 'application/a2a+json'
const A2A_VERSION = '1.0'
const CRED_HEADER = 'x-edge-credential'
const MAX_BODY_BYTES = 16 * 1024 * 1024 // 信封 JSON 上限（文件另有 256MB 独立上限）

const nowIso = () => new Date().toISOString()

export function createDataplane(config = {}, bus, deps = {}) {
  const cfg = {
    pairPort: 0, // OS 分配（终审 N2）；经发现广播携带，同机双实例不冲突
    protoVer: A2A_VERSION,
    maxFileBytes: 268_435_456, // 256MB（选型 9）
    agentCardPath: '/.well-known/agent-card.json', // findings §Q13（IANA 注册）
    filesRoot: null, // 文件落盘根（SHA-256 去重）；缺省 <dataDir>/a2a-files 由 wiring 传
    host: '0.0.0.0',
    ...config,
  }

  let server = null
  let port = null
  let stopped = true

  function log(...args) { console.warn('[a2a-dataplane]', ...args) }

  // ── 鉴权（per-contact 凭据；来源解析唯一通道=deps.resolveCredential）──────
  // 返回 contactId | null。凭据表由 wiring 从 pairing 派生值构建，本模块
  // 不读信任账本（契约：不做信任管理）。
  function authorize(req) {
    const cred = String(req.headers[CRED_HEADER] ?? '')
    if (!cred) return null
    const resolve = deps.resolveCredential
    if (typeof resolve !== 'function') return null
    const table = resolve() // { credentialHex → contactId }
    for (const [hex, contactId] of Object.entries(table)) {
      try {
        const a = Buffer.from(hex)
        const b = Buffer.from(cred)
        if (a.length === b.length && timingSafeEqual(a, b)) return contactId
      } catch { continue }
    }
    return null
  }

  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (c) => {
        size += c.length
        if (size > limit) { reject(Object.assign(new Error('payload too large'), { statusCode: 413 })); req.destroy(); return }
        chunks.push(c)
      })
      req.on('end', () => resolve(Buffer.concat(chunks)))
      req.on('error', reject)
    })
  }

  function send(res, status, body, headers = {}) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    res.writeHead(status, { 'Content-Length': buf.length, ...headers })
    res.end(buf)
  }

  // ── 路由 ─────────────────────────────────────────────────────────────────
  async function route(req, res) {
    const url = String(req.url ?? '').split('?')[0]
    try {
      // AgentCard：能力声明是公开面（契约 §3 HTTP 面唯一免凭据端点）
      if (req.method === 'GET' && url === cfg.agentCardPath) {
        const card = (typeof deps.agentCard === 'function') ? deps.agentCard() : null
        if (!card) return send(res, 503, { error: 'agent card unavailable' })
        return send(res, 200, card, { 'Content-Type': HTTP_JSON_A2A, 'A2A-Version': cfg.protoVer })
      }
      // pair 承载端点：无凭据（配对前双方尚无凭据）；验签在 pairing 上游，
      // 本端点只做承载 + 体积上限（选型 2 防伪造链路：签名+指纹在 pairing）。
      if (req.method === 'POST' && (url === '/a2a/pair/request' || url === '/a2a/pair/response')) {
        const body = await readBody(req, 256 * 1024)
        let parsed
        try { parsed = JSON.parse(body.toString('utf8')) } catch { return send(res, 400, { error: 'bad json' }) }
        bus?.emit?.('pair-http-in', { path: url, body: parsed, ip: req.socket?.remoteAddress ?? null })
        return send(res, 200, { ok: true })
      }
      // 以下端点一律要求凭据（契约 §3）
      const contactId = authorize(req)
      if (!contactId) return send(res, 401, { error: 'missing or invalid credential header' })

      if (req.method === 'POST' && url === '/a2a/message') {
        const body = await readBody(req, MAX_BODY_BYTES)
        let message
        try { message = JSON.parse(body.toString('utf8')) } catch { return send(res, 400, { error: 'bad json' }) }
        // A2A Message 最小形状校验（role/parts/messageId——findings §Q13 v1.0）
        if (!message || typeof message !== 'object') return send(res, 400, { error: 'not an object' })
        if (!['agent', 'user'].includes(message.role)) return send(res, 400, { error: 'message.role must be ROLE_USER or ROLE_AGENT' })
        if (!Array.isArray(message.parts) || !message.parts.length) return send(res, 400, { error: 'message.parts[] required' })
        if (typeof message.messageId !== 'string' || !message.messageId) return send(res, 400, { error: 'message.messageId required' })
        bus?.emit?.('envelope-in', { contactId, message, ip: req.socket?.remoteAddress ?? null })
        return send(res, 200, { ok: true }, { 'Content-Type': HTTP_JSON_A2A, 'A2A-Version': cfg.protoVer })
      }
      if (req.method === 'POST' && url === '/a2a/file') {
        const body = await readBody(req, Number(cfg.maxFileBytes))
        if (!body.length) return send(res, 400, { error: 'empty body' })
        const sha = createHash('sha256').update(body).digest('hex')
        const root = cfg.filesRoot
        if (!root) return send(res, 503, { error: 'filesRoot not configured' })
        const path = join(root, sha + '.bin')
        const existedBefore = existsSync(path)
        if (!existedBefore) {
          mkdirSync(root, { recursive: true })
          writeFileSync(path, body)
        } // 去重：已存在即跳过写盘（FILES_REGISTRY 语义）
        bus?.emit?.('artifact-in', { contactId, sha8: sha.slice(0, 8), sha, size: body.length, deduped: existedBefore })
        return send(res, 200, { ok: true, sha8: sha.slice(0, 8), sha, size: body.length, deduped: existedBefore })
      }
      const fileGet = url.match(/^\/a2a\/file\/([0-9a-f]{8})$/)
      if (req.method === 'GET' && fileGet) {
        const root = cfg.filesRoot
        if (!root) return send(res, 503, { error: 'filesRoot not configured' })
        const sha8 = fileGet[1]
        // sha8 前缀解析：目录内唯一前缀命中（去重账本以完整 sha 命名）
        let hit = null
        try {
          mkdirSync(root, { recursive: true })
          hit = readdirSync(root).find((n) => n.endsWith('.bin') && n.slice(0, 8) === sha8) ?? null
        } catch { /* fallthrough to 404 */ }
        if (!hit) return send(res, 404, { error: 'unknown sha8' })
        const buf = readFileSync(join(root, hit))
        return send(res, 200, buf, { 'Content-Type': 'application/octet-stream', 'X-Content-SHA256': hit.replace(/\.bin$/, '') })
      }
      return send(res, 404, { error: 'not found' })
    } catch (err) {
      const status = Number(err?.statusCode) || 500
      if (status >= 500) log('request failed:', err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140))
      return send(res, status, { error: String(err?.message ?? 'internal error').slice(0, 160) })
    }
  }

  // ── 服务生命周期（契约 §0：stop 幂等）────────────────────────────────────
  function start() {
    if (!stopped) return Promise.resolve(port)
    stopped = false
    return new Promise((resolve, reject) => {
      server = createServer((req, res) => { route(req, res) })
      server.on('error', (err) => {
        log('server error:', err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140))
        if (!stopped && !port) reject(err)
      })
      server.listen(Number(cfg.pairPort) || 0, cfg.host, () => {
        port = server.address().port
        log(`pair service listening on ${cfg.host}:${port} (agent card at ${cfg.agentCardPath})`)
        bus?.emit?.('pair-port-ready', { port })
        resolve(port)
      })
    })
  }

  function stop() {
    if (stopped) return // 幂等
    stopped = true
    port = null
    try { server?.close() } catch { /* already closed */ }
    server = null
  }

  function getPairPort() { return port }

  // ── 出站（契约 §3 sendEnvelope / sendFile；路由=deps.peerRoute）──────────
  // peerRoute(contactId) → { ip, port } | null（wiring 从 discovery 缓存解析）
  async function postToPeer(contactId, path, body, { credential = null, contentType = HTTP_JSON_A2A, timeoutMs = 8000 } = {}) {
    const route2 = (typeof deps.peerRoute === 'function') ? deps.peerRoute(contactId) : null
    if (!route2?.ip || !route2?.port) return { ok: false, reason: 'peer not reachable via discovery cache (no route)' }
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const headers = { 'Content-Type': contentType, 'Content-Length': payload.length }
      if (credential) headers[CRED_HEADER] = credential
      const r = await fetch(`http://${route2.ip}:${route2.port}${path}`, { method: 'POST', headers, body: payload, signal: controller.signal })
      const text = await r.text().catch(() => '')
      if (!r.ok) return { ok: false, reason: `peer ${r.status}: ${text.slice(0, 120)}` }
      return { ok: true, status: r.status, body: text.slice(0, 2000) }
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120) }
    } finally { clearTimeout(timer) }
  }

  /** 信封发送（A2A Message JSON）。凭据由 wiring 从 pairing 取（本地派生）。 */
  async function sendEnvelope(contactId, a2aMessage, credential) {
    return postToPeer(contactId, '/a2a/message', a2aMessage, { credential })
  }

  /** 文件上传（≤maxFileBytes 超限拒绝，选型 9）。返回 {ok, sha8, reason?}。 */
  async function sendFile(contactId, filePath, credential) {
    let buf
    try { buf = readFileSync(filePath) } catch (err) { return { ok: false, reason: `read failed: ${String(err?.message ?? err).slice(0, 100)}` } }
    if (buf.length > Number(cfg.maxFileBytes)) return { ok: false, reason: `file exceeds the ${Math.floor(Number(cfg.maxFileBytes) / 1024 / 1024)}MB limit (选型 9)` }
    const sha = createHash('sha256').update(buf).digest('hex')
    const r = await postToPeer(contactId, '/a2a/file', buf, { credential, contentType: 'application/octet-stream', timeoutMs: 120_000 })
    return r.ok ? { ...r, sha8: sha.slice(0, 8), sha } : r
  }

  async function getPairFile(contactId, sha8, credential) {
    const route2 = (typeof deps.peerRoute === 'function') ? deps.peerRoute(contactId) : null
    if (!route2?.ip || !route2?.port) return { ok: false, reason: 'peer not reachable via discovery cache (no route)' }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 120_000)
    try {
      const r = await fetch(`http://${route2.ip}:${route2.port}/a2a/file/${String(sha8)}`, { headers: { [CRED_HEADER]: credential }, signal: controller.signal })
      if (!r.ok) return { ok: false, reason: `peer ${r.status}` }
      const buf = Buffer.from(await r.arrayBuffer())
      return { ok: true, buf, sha: createHash('sha256').update(buf).digest('hex') }
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120) }
    } finally { clearTimeout(timer) }
  }

  function agentCard() {
    return (typeof deps.agentCard === 'function') ? deps.agentCard() : null
  }

  return { start, stop, getPairPort, sendEnvelope, sendFile, getPairFile, postToPeer, agentCard, _route: route }
}

export { nowIso as dataplaneNowIso, HTTP_JSON_A2A, A2A_VERSION, CRED_HEADER }
