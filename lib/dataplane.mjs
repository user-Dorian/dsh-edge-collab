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
import { createServer, request as httpRequest } from 'node:http'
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
  const logObj = deps.log ?? null
  const emit = (level, code, fields = {}) => {
    try { logObj?.event?.(level, code, fields) } catch { /* logging never breaks dataplane */ }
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
        if (size > limit) { reject(Object.assign(new Error('payload too large'), { statusCode: 413, limit, size })); req.destroy(); return }
        chunks.push(c)
      })
      req.on('end', () => resolve(Buffer.concat(chunks)))
      req.on('error', reject)
    })
  }

  function send(res, status, body, headers = {}) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    res._a2aStatus = status
    res.writeHead(status, { 'Content-Length': buf.length, ...headers })
    res.end(buf)
  }

  // ── 路由 ─────────────────────────────────────────────────────────────────
  async function route(req, res) {
    const url = String(req.url ?? '').split('?')[0]
    const method = String(req.method ?? '')
    const startedAt = Date.now()
    res._a2aContact = null
    res._a2aStatus = null
    let payloadTooLarge = false
    const badBody = (reason, path = url) => {
      emit('warn', 'http_body_invalid', {
        reason, ok: false, status: 'bad_body', note: `${method} ${path} invalid body: ${reason}`,
      })
    }
    try {
      // AgentCard：能力声明是公开面（契约 §3 HTTP 面唯一免凭据端点）
      if (method === 'GET' && url === cfg.agentCardPath) {
        const card = (typeof deps.agentCard === 'function') ? deps.agentCard() : null
        if (!card) return send(res, 503, { error: 'agent card unavailable' })
        return send(res, 200, card, { 'Content-Type': HTTP_JSON_A2A, 'A2A-Version': cfg.protoVer })
      }
      // pair 承载端点：无凭据（配对前双方尚无凭据）；验签在 pairing 上游，
      // 本端点只做承载 + 体积上限（选型 2 防伪造链路：签名+指纹在 pairing）。
      // 审计 #7：不再恒 200 {ok:true}——返回 handler 结果/HTTP 状态，确定性拒绝
      // 由发送侧识别并停重试。
      if (method === 'POST' && (url === '/a2a/pair/request' || url === '/a2a/pair/response')) {
        const body = await readBody(req, 256 * 1024)
        let parsed
        try { parsed = JSON.parse(body.toString('utf8')) } catch { badBody('bad json'); return send(res, 400, { ok: false, error: 'bad json', reason: 'bad json' }) }
        let result
        if (typeof deps.handlePairIn === 'function') {
          try {
            result = await deps.handlePairIn({ path: url, body: parsed, ip: req.socket?.remoteAddress ?? null })
          } catch (err) {
            result = { ok: false, reason: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160) }
          }
        } else {
          bus?.emit?.('pair-http-in', { path: url, body: parsed, ip: req.socket?.remoteAddress ?? null })
          result = { ok: true }
        }
        const ok = result?.ok !== false
        const status = Number(result?.status) || (ok ? 200 : 400)
        if (!ok) {
          emit('warn', 'http_pair_in_rejected', {
            path: url, requestId: String(parsed?.requestId ?? ''), reason: String(result?.reason ?? 'rejected').slice(0, 160),
            ok: false, httpStatus: status, note: `${url} rejected: ${String(result?.reason ?? '').slice(0, 120)}`,
          })
        }
        return send(res, status, {
          ok,
          ...(result?.duplicate ? { duplicate: true } : {}),
          ...(typeof result?.approved === 'boolean' ? { approved: result.approved } : {}),
          ...(result?.reason ? { reason: String(result.reason).slice(0, 200) } : {}),
        }, { 'Content-Type': HTTP_JSON_A2A })
      }
      // 以下端点一律要求凭据（契约 §3）
      const contactId = authorize(req)
      if (!contactId) {
        const hasCred = Boolean(String(req.headers[CRED_HEADER] ?? ''))
        emit('warn', 'http_auth_failed', {
          reason: hasCred ? 'invalid_credential' : 'missing_credential', ok: false, httpStatus: 401,
          note: `${method} ${url} rejected: ${hasCred ? 'invalid credential header' : 'missing credential header'} (credential never logged)`,
        })
        return send(res, 401, { error: 'missing or invalid credential header' })
      }
      res._a2aContact = contactId

      if (method === 'POST' && url === '/a2a/message') {
        const body = await readBody(req, MAX_BODY_BYTES)
        let message
        try { message = JSON.parse(body.toString('utf8')) } catch { badBody('bad json'); return send(res, 400, { error: 'bad json' }) }
        // A2A Message 最小形状校验（role/parts/messageId——findings §Q13 v1.0）
        if (!message || typeof message !== 'object') { badBody('not an object'); return send(res, 400, { error: 'not an object' }) }
        if (!['agent', 'user'].includes(message.role)) { badBody('message.role must be ROLE_USER or ROLE_AGENT'); return send(res, 400, { error: 'message.role must be ROLE_USER or ROLE_AGENT' }) }
        if (!Array.isArray(message.parts) || !message.parts.length) { badBody('message.parts[] required'); return send(res, 400, { error: 'message.parts[] required' }) }
        if (typeof message.messageId !== 'string' || !message.messageId) { badBody('message.messageId required'); return send(res, 400, { error: 'message.messageId required' }) }
        // 审计 #11：摄取结果必须可回传——写盘失败不得回 200（否则发送侧删
        // outbox 标 delivered，收件箱实际无信）。wiring 提供 handleMessageIn
        // 时按真实结果回 5xx；未提供（纯单测/旧接线）退回 bus 事件兼容路径。
        if (typeof deps.handleMessageIn === 'function') {
          const startedIntake = Date.now()
          let result
          try {
            result = await deps.handleMessageIn({ contactId, message, ip: req.socket?.remoteAddress ?? null })
          } catch (err) {
            result = { ok: false, status: 503, reason: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160) }
          }
          if (result && result.ok === false) {
            const status = Number(result.status) >= 400 ? Number(result.status) : 503
            const reason = String(result.reason ?? 'unknown').slice(0, 160)
            log('message intake failed:', reason.slice(0, 140))
            emit('error', 'dataplane_intake', {
              envelopeId: String(message.messageId ?? ''), threadId: String(message.contextId ?? ''),
              peer: String(contactId), ok: false, status, reason, httpStatus: status,
              durationMs: Date.now() - startedIntake,
              note: `message intake failed — returning ${status}`,
            })
            return send(res, status, { ok: false, error: String(result.reason ?? 'message intake failed').slice(0, 200) }, { 'Content-Type': HTTP_JSON_A2A })
          }
          emit('info', 'dataplane_intake', {
            envelopeId: String(message.messageId ?? ''), threadId: String(message.contextId ?? ''),
            peer: String(contactId), ok: true, status: 200, httpStatus: 200,
            durationMs: Date.now() - startedIntake, note: 'message accepted into inbox',
          })
          return send(res, 200, { ok: true }, { 'Content-Type': HTTP_JSON_A2A, 'A2A-Version': cfg.protoVer })
        }
        bus?.emit?.('envelope-in', { contactId, message, ip: req.socket?.remoteAddress ?? null })
        emit('info', 'dataplane_intake', {
          envelopeId: String(message.messageId ?? ''), threadId: String(message.contextId ?? ''),
          peer: String(contactId), ok: true, status: 200, httpStatus: 200, note: 'message accepted (bus path)',
        })
        return send(res, 200, { ok: true }, { 'Content-Type': HTTP_JSON_A2A, 'A2A-Version': cfg.protoVer })
      }
      if (method === 'POST' && url === '/a2a/file') {
        const body = await readBody(req, Number(cfg.maxFileBytes))
        if (!body.length) { badBody('empty body'); return send(res, 400, { error: 'empty body' }) }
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
        emit('info', 'artifact_in', {
          peer: String(contactId), deviceId: String(contactId), status: 'stored',
          sha8: sha.slice(0, 8), size: body.length, deduped: existedBefore, ok: true,
          note: `file ${sha.slice(0, 8)} size=${body.length}${existedBefore ? ' deduped' : ''}`,
        })
        return send(res, 200, { ok: true, sha8: sha.slice(0, 8), sha, size: body.length, deduped: existedBefore })
      }
      const fileGet = url.match(/^\/a2a\/file\/([0-9a-f]{8})$/)
      if (method === 'GET' && fileGet) {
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
        emit('info', 'artifact_out', {
          peer: String(contactId), deviceId: String(contactId), sha8, size: buf.length, ok: true, status: 200,
          note: `file ${sha8} served (${buf.length} bytes)`,
        })
        return send(res, 200, buf, { 'Content-Type': 'application/octet-stream', 'X-Content-SHA256': hit.replace(/\.bin$/, '') })
      }
      return send(res, 404, { error: 'not found' })
    } catch (err) {
      const status = Number(err?.statusCode) || 500
      if (status === 413) {
        payloadTooLarge = true
        emit('warn', 'http_payload_too_large', {
          limit: err?.limit ?? null, size: err?.size ?? null, reason: 'payload too large',
          ok: false, httpStatus: 413, note: `${method} ${url} payload exceeds limit ${err?.limit ?? '?'} (size=${err?.size ?? '?'})`,
        })
      }
      if (status >= 500) log('request failed:', err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140))
      return send(res, status, { error: String(err?.message ?? 'internal error').slice(0, 160) })
    } finally {
      try {
        const status = res._a2aStatus ?? res.statusCode ?? 500
        const durationMs = Date.now() - startedAt
        const level = status >= 500 ? 'error' : (status >= 400 ? 'warn' : (method === 'GET' ? 'debug' : 'info'))
        emit(level, 'http_request', {
          status, httpStatus: status, method, reason: status >= 400 ? `http_${status}` : null,
          ok: status < 400, durationMs, peer: res._a2aContact ?? null,
          path: url, note: `${method} ${url} → ${status} (${durationMs}ms)`,
        })
      } catch { /* logging never breaks the response */ }
      void payloadTooLarge
    }
  }

  // ── 服务生命周期（契约 §0：stop 幂等）────────────────────────────────────
  // 审计 #8：并发 start 复用同一 pending promise；stop 在 listen 回调前执行
  // 时必须 settle pending promise（resolve(null)），否则调用方（edge.start）
  // await 永不返回、starting 永不清。
  let pendingStart = null
  let startResolve = null
  let startReject = null
  function start() {
    if (pendingStart) return pendingStart
    if (!stopped) return Promise.resolve(port)
    stopped = false
    const srv = createServer((req, res) => { route(req, res) })
    server = srv
    let settled = false
    const p = new Promise((resolve, reject) => {
      startResolve = resolve
      startReject = reject
    })
    pendingStart = p
    const settle = (err, value) => {
      if (settled) return
      settled = true
      if (pendingStart === p) pendingStart = null
      const res = startResolve
      const rej = startReject
      startResolve = null
      startReject = null
      if (err) rej?.(err)
      else res?.(value)
    }
    const fail = (err) => {
      if (settled) return
      // 审计 #7：listen 失败必须回收——复位 stopped/server/port，允许再次 start()
      if (server === srv) server = null
      port = null
      stopped = true
      try { srv.close() } catch { /* already closed */ }
      const reason = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)
      emit('error', 'dataplane_listen_failed', {
        reason, error: reason,
        ok: false, status: 'listen_failed', host: cfg.host, note: `pair service listen failed on ${cfg.host}:${cfg.pairPort}`,
      })
      settle(err)
    }
    srv.on('error', (err) => {
      const msg = err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140)
      log('server error:', msg)
      if (!settled && !stopped && !port) fail(err)
      else emit('warn', 'dataplane_server_error', { reason: msg, ok: false, status: 'server_error', note: `server error: ${msg}` })
    })
    try {
      srv.listen(Number(cfg.pairPort) || 0, cfg.host, () => {
        if (settled) {
          if (server !== srv) { try { srv.close() } catch { /* already closed */ } }
          return
        }
        if (stopped || server !== srv) {
          try { srv.close() } catch { /* already closed */ }
          settle(null, null)
          return
        }
        const addr = srv.address()
        port = addr && typeof addr === 'object' ? addr.port : null
        log(`pair service listening on ${cfg.host}:${port} (agent card at ${cfg.agentCardPath})`)
        emit('info', 'dataplane_listen', {
          ok: true, status: 'listening', port, host: cfg.host,
          note: `pair service listening on ${cfg.host}:${port} (agent card at ${cfg.agentCardPath})`,
        })
        bus?.emit?.('pair-port-ready', { port })
        settle(null, port)
      })
    } catch (err) {
      fail(err)
    }
    return p
  }

  function stop() {
    if (stopped) return // 幂等
    stopped = true
    const wasPort = port
    port = null
    const srv = server
    server = null
    // settle pending start before closing so awaiting callers never hang
    if (pendingStart && startResolve) {
      pendingStart = null
      const res = startResolve
      startResolve = null
      startReject = null
      res(null)
    }
    try { srv?.close() } catch { /* already closed */ }
    emit('info', 'dataplane_stop', { ok: true, status: 'stopped', port: wasPort, note: `pair service stopped (port=${wasPort})` })
  }

  function getPairPort() { return port }

  // ── 出站（契约 §3 sendEnvelope / sendFile；路由=deps.peerRoute）──────────
  // 失败日志限流：同 envelope/peer+path 首次失败 warn，后续降 debug（防离线
  // peer 每 3s flush 造成日志风暴）；成功即清计数。上限防止 Map 无限增长。
  const peerFailureState = new Map()
  const PEER_FAILURE_MAX = 512
  function failureLevelFor(key) {
    const prev = peerFailureState.get(key)
    const count = (prev?.count ?? 0) + 1
    peerFailureState.set(key, { count, at: Date.now() })
    if (peerFailureState.size > PEER_FAILURE_MAX) {
      const oldest = peerFailureState.keys().next().value
      peerFailureState.delete(oldest)
    }
    return { level: count === 1 ? 'warn' : 'debug', count }
  }
  function clearPeerFailure(key) { peerFailureState.delete(key) }

  /** 对端直连 HTTP（0.2.13）：LAN 数据面出站禁止走 fetch 全局代理渠道——对端
   *  宿主若启用系统代理，fetch 会把 192.168.x 请求交给代理并收到 502（真机
   *  诊断实证：对端 card diagnostics 持续 peer_send_failed reason 'peer 502: '，
   *  本机 dataplane 零 http_request）。node:http.request 不读 HTTP_PROXY 环境
   *  也不受宿主 fetch dispatcher 影响，直连对端 IP:pairPort。 */
  function httpDirect(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 8000 } = {}) {
    return new Promise((resolve, reject) => {
      let u
      try { u = new URL(urlStr) } catch (err) { reject(err); return }
      if (u.protocol !== 'http:') { reject(new Error(`unsupported protocol: ${u.protocol}`)); return }
      const req = httpRequest({
        hostname: u.hostname, port: Number(u.port || 80), path: u.pathname + u.search, method, headers: { ...headers },
      }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: Number(res.statusCode) || 0, buf: Buffer.concat(chunks) }))
        res.on('error', reject)
      })
      req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')))
      req.on('error', reject)
      if (body) req.write(body)
      req.end()
    })
  }

  // peerRoute(contactId) → { ip, port } | null（wiring 从 discovery 缓存解析）
  async function postToPeer(contactId, path, body, { credential = null, contentType = HTTP_JSON_A2A, timeoutMs = 8000, envelopeId = null } = {}) {
    const startedAt = Date.now()
    const peerId = String(contactId ?? '')
    const failKey = envelopeId ? `env:${String(envelopeId)}` : `${peerId}|${path}`
    emit('debug', 'peer_send_attempt', {
      envelopeId, peer: peerId, deviceId: peerId, attempt: 1,
      startAt: new Date(startedAt).toISOString(), ok: null,
      note: `POST ${path} → ${peerId.slice(-6)}`,
    })
    const route2 = (typeof deps.peerRoute === 'function') ? deps.peerRoute(contactId) : null
    if (!route2?.ip || !route2?.port) {
      const fl = failureLevelFor(failKey)
      emit(fl.level, 'peer_send_failed', {
        envelopeId, peer: peerId, deviceId: peerId, reason: 'peer not reachable via discovery cache (no route)',
        retryable: true, ok: false, attempt: fl.count, durationMs: Date.now() - startedAt,
        note: `POST ${path} → ${peerId.slice(-6)} failed: no route` + (fl.count > 1 ? ` (retry ${fl.count})` : ''),
      })
      return { ok: false, retryable: true, reason: 'peer not reachable via discovery cache (no route)' }
    }
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    try {
      const headers = { 'Content-Type': contentType, 'Content-Length': payload.length }
      if (credential) headers[CRED_HEADER] = credential
      const r = await httpDirect(`http://${route2.ip}:${route2.port}${path}`, { method: 'POST', headers, body: payload, timeoutMs })
      const text = r.buf.toString('utf8')
      if (r.status < 200 || r.status >= 300) {
        // 审计 #7：只对可重试网络/瞬时错误重试；4xx 确定性拒绝不可重试
        const retryable = r.status >= 500 || r.status === 408 || r.status === 429
        const reason = `peer ${r.status}: ${text.slice(0, 120)}`
        const fl = failureLevelFor(failKey)
        emit(fl.level, 'peer_send_failed', {
          envelopeId, peer: peerId, deviceId: peerId, httpStatus: r.status, retryable,
          reason, ok: false, attempt: fl.count, durationMs: Date.now() - startedAt,
          note: `POST ${path} → ${peerId.slice(-6)} failed: ${reason.slice(0, 120)}` + (fl.count > 1 ? ` (retry ${fl.count})` : ''),
        })
        return { ok: false, status: r.status, retryable, reason }
      }
      clearPeerFailure(failKey)
      return { ok: true, status: r.status, body: text.slice(0, 2000) }
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)
      const fl = failureLevelFor(failKey)
      emit(fl.level, 'peer_send_failed', {
        envelopeId, peer: peerId, deviceId: peerId, retryable: true, reason, ok: false,
        attempt: fl.count, durationMs: Date.now() - startedAt,
        note: `POST ${path} → ${peerId.slice(-6)} failed: ${reason}` + (fl.count > 1 ? ` (retry ${fl.count})` : ''),
      })
      return { ok: false, retryable: true, reason }
    }
  }

  /** 信封发送（A2A Message JSON）。凭据由 wiring 从 pairing 取（本地派生）。 */
  async function sendEnvelope(contactId, a2aMessage, credential) {
    return postToPeer(contactId, '/a2a/message', a2aMessage, { credential, envelopeId: String(a2aMessage?.messageId ?? '') || null })
  }

  /** 文件上传（≤maxFileBytes 超限拒绝，选型 9）。返回 {ok, sha8, reason?}。 */
  async function sendFile(contactId, filePath, credential) {
    const startedAt = Date.now()
    const peerId = String(contactId ?? '')
    let buf
    try { buf = readFileSync(filePath) } catch (err) {
      const reason = `read failed: ${String(err?.message ?? err).slice(0, 100)}`
      emit('warn', 'send_file', { peer: peerId, deviceId: peerId, reason, ok: false, status: 'read_failed', note: reason })
      return { ok: false, reason }
    }
    if (buf.length > Number(cfg.maxFileBytes)) {
      const reason = `file exceeds the ${Math.floor(Number(cfg.maxFileBytes) / 1024 / 1024)}MB limit (选型 9)`
      emit('warn', 'send_file', { peer: peerId, deviceId: peerId, reason, ok: false, status: 'too_large', size: buf.length, note: reason })
      return { ok: false, reason }
    }
    const sha = createHash('sha256').update(buf).digest('hex')
    const r = await postToPeer(contactId, '/a2a/file', buf, { credential, contentType: 'application/octet-stream', timeoutMs: 120_000 })
    if (r.ok) {
      emit('info', 'send_file', {
        peer: peerId, deviceId: peerId, ok: true, status: 'sent',
        sha8: sha.slice(0, 8), size: buf.length, durationMs: Date.now() - startedAt,
        note: `file ${sha.slice(0, 8)} sent (${buf.length} bytes)`,
      })
      return { ...r, sha8: sha.slice(0, 8), sha }
    }
    emit('warn', 'send_file', {
      peer: peerId, deviceId: peerId, ok: false, status: 'failed',
      httpStatus: r.status ?? null, retryable: r.retryable !== false,
      reason: String(r.reason ?? '').slice(0, 160), size: buf.length, durationMs: Date.now() - startedAt,
      note: `file send failed: ${String(r.reason ?? '').slice(0, 120)}`,
    })
    return r
  }

  async function getPairFile(contactId, sha8, credential) {
    const startedAt = Date.now()
    const peerId = String(contactId ?? '')
    const failKey = `file:${peerId}:${String(sha8)}`
    const route2 = (typeof deps.peerRoute === 'function') ? deps.peerRoute(contactId) : null
    if (!route2?.ip || !route2?.port) {
      const reason = 'peer not reachable via discovery cache (no route)'
      const fl = failureLevelFor(failKey)
      emit(fl.level, 'peer_send_failed', { peer: peerId, deviceId: peerId, reason, retryable: true, ok: false, attempt: fl.count, note: `GET /a2a/file/${sha8} failed: no route` })
      return { ok: false, reason }
    }
    try {
      const r = await httpDirect(`http://${route2.ip}:${route2.port}/a2a/file/${String(sha8)}`, {
        method: 'GET', headers: { [CRED_HEADER]: credential }, timeoutMs: 120_000,
      })
      if (r.status < 200 || r.status >= 300) {
        const reason = `peer ${r.status}`
        const fl = failureLevelFor(failKey)
        emit(fl.level, 'peer_send_failed', {
          peer: peerId, deviceId: peerId, httpStatus: r.status, reason, retryable: r.status >= 500, ok: false, attempt: fl.count,
          durationMs: Date.now() - startedAt, note: `GET /a2a/file/${sha8} failed: ${reason}`,
        })
        return { ok: false, reason }
      }
      clearPeerFailure(failKey)
      const buf = r.buf
      return { ok: true, buf, sha: createHash('sha256').update(buf).digest('hex') }
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)
      const fl = failureLevelFor(failKey)
      emit(fl.level, 'peer_send_failed', {
        peer: peerId, deviceId: peerId, reason, retryable: true, ok: false, attempt: fl.count,
        durationMs: Date.now() - startedAt, note: `GET /a2a/file/${sha8} failed: ${reason}`,
      })
      return { ok: false, reason }
    }
  }

  function agentCard() {
    return (typeof deps.agentCard === 'function') ? deps.agentCard() : null
  }

  return { start, stop, getPairPort, sendEnvelope, sendFile, getPairFile, postToPeer, agentCard, _route: route }
}

export { nowIso as dataplaneNowIso, HTTP_JSON_A2A, A2A_VERSION, CRED_HEADER }
