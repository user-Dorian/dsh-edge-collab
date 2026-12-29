// ── pairing —— 配对与信任（specs/002-2 选型 2；contracts-p3 §2）────────────
// 设备密钥对生命周期、pair_request 签名/验签、TOFU 配对卡、信任态机
// （unverified → paired → authorized → revoked，design §4.2 f）、ECDH 凭据
// 本地派生（凭据永不上线，spec 选型 9 + 终审 N1）。
//
// 职责边界（契约）：不做网络传输——pair_request / pair_response 的承载在
// dataplane 的 pair 端点上（P3 实现期决定，接口已解耦）：本模块只 produce /
// consume 已签名的载荷对象，收发经 bus 事件与显式回调完成。
// 鉴权边界（契约 §2）：pairing 自身不做信任升级——verifyPairRequest 通过后
// 必须经 approval-engine 出 pairing 审批卡，decide() 是引擎回调的唯一入口。
//
// 密码学（Q10 一期定值）：单把 P-256 密钥对双用——ECDSA-SHA256 签名 + ECDH
// 凭据派生（sha256(sharedSecret) 截 48 hex 字符）。指纹 = 对端 PEM 文本原样
// sha256 摘要的前 32 hex 字符（两端各持同一份 PEM 文本，同值可复算；分组
// 展示交 UI）。私钥文件 0600。
//
// 账本：<数据根>/a2a-device-keys.json（本侧密钥，schemaVer 1）
//       <数据根>/a2a-pairing.json（信任账本，键=contactId==deviceId，schemaVer 1）
//       数据根 = $DSH_HOME 或 ~/.dsh（$DSH_HOME 未设置/空白时缺省 ~/.dsh）

import { createHash, createPrivateKey, createPublicKey, createSign, createVerify, diffieHellman, generateKeyPairSync } from 'node:crypto'
import { copyFileSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveConfiguredPath, resolveDshRoot } from './home-paths.mjs'

export const PAIRING_SCHEMA_VER = 1
export const TRUST_STATES = ['unverified', 'paired', 'authorized', 'revoked']
export const DEFAULT_GRANTS = ['message', 'file']

const nowIso = () => new Date().toISOString()

/** Canonical JSON: sorted-key JSON — the exact bytes that get signed/verified.
 *  Both sides must derive identical bytes: undefined-valued keys (e.g. the
 *  sig field stripped on the verify side via `{...body, sig: undefined}`) are
 *  dropped entirely, exactly as they are absent on the sign side. */
export function canonicalJson(obj) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return JSON.stringify(obj) ?? 'null'
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}'
}

export function fingerprintOf(pubKeyPem) {
  // 对 PEM 文本原样求摘要——两端各持同一份 PEM 文本，同值可复算
  return createHash('sha256').update(String(pubKeyPem), 'utf8').digest('hex').slice(0, 32)
}

export function createPairing(config = {}, bus, deps = {}) {
  const cfg = { ...config }
  const log = deps.log ?? null
  const emit = (level, code, fields = {}) => {
    try { log?.event?.(level, code, fields) } catch { /* logging never breaks pairing */ }
  }
  // 路径在构造期解析一次并快照：缺省根 = $DSH_HOME 或 ~/.dsh（共享 resolver，
  // ~ 展开/绝对化/去尾斜杠）；构造后改 DSH_HOME 不影响既有实例（stateLoaded
  // 缓存与 pending 文件路径同源，不会中途换账本）。
  const dshRoot = resolveDshRoot()
  const keysPath = resolveConfiguredPath(cfg.keysFile) ?? join(dshRoot, 'a2a-device-keys.json')
  const pairingPath = resolveConfiguredPath(cfg.pairingFile) ?? join(dshRoot, 'a2a-pairing.json')
  const pendingPath = resolveConfiguredPath(cfg.pendingFile) ?? join(dirname(pairingPath), 'a2a-pairing-pending.json')
  const fileOf = {
    keys: () => keysPath,
    pairing: () => pairingPath,
    pending: () => pendingPath,
  }

  let identityCache = null
  // pending pair requests keyed by requestId（验签通过、等人类裁决）
  const pending = new Map() // requestId → request
  // 本侧发起的配对（等对端 pair_response）
  const outgoing = new Map() // requestId → { deviceId, at, request }
  // 已裁决请求（幂等重发基础）：同一 requestId 的重复 pair_request 不再出第二张卡，
  // 而是自动重发已签名的 pair_response；跨重启从 pendingFile 恢复。
  const decided = new Map() // requestId → { requestId, deviceId, approved, response, at, responseSentAt }
  let stateLoaded = false
  // credential cache: deviceId → hex（revoked 时删除）
  const credCache = new Map()

  // ── 账本安全读写（契约 §0：损坏时备份坏文件 + warn + 重建空账本）────────
  function readJsonSafe(file, { backupCorrupt = false } = {}) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : null
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        if (backupCorrupt) {
          try { copyFileSync(file, file + '.bak-corrupt') } catch { /* best-effort */ }
          console.warn(`[a2a-pairing] corrupt ledger backed up: ${file}.bak-corrupt`)
        }
        emit('warn', 'pair_ledger_corrupt', {
          reason: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120),
          note: `corrupt ledger ${file}${backupCorrupt ? ' backed up → .bak-corrupt, rebuilding empty view' : ''}`,
          backupCorrupt: Boolean(backupCorrupt),
        })
      }
      return null
    }
  }

  function writeJsonSafe(file, obj, { mode = null } = {}) {
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify(obj, null, 2))
      if (mode) { try { chmodSync(file, mode) } catch { /* Windows: chmod is advisory */ } }
      return true
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)
      console.warn('[a2a-pairing] ledger write failed:', reason)
      emit('error', 'pair_ledger_write_failed', { reason, ok: false, note: `ledger write failed: ${file}` })
      return false
    }
  }

  // ── 配对进行态账本（pending / outgoing / decided；跨重启恢复）────────────
  // 旧实现只放内存：B 出 pending 卡后重启 → 批准时 pairing.decide 查不到请求
  // （日志 pairing decision routing failed），卡变已批准但信任不落、无回包。
  // 持久化后：启动恢复 pending（卡仍可批）+ 已签请求 outgoing（可重发）+
  // decided（重复 pair_request 幂等重发响应）。
  function loadPairState(force = false) {
    if (stateLoaded && !force) return
    stateLoaded = true
    const raw = readJsonSafe(fileOf.pending())
    if (!raw || typeof raw !== 'object') return
    for (const [id, req] of Object.entries(raw.pending ?? {})) {
      if (req && typeof req === 'object' && req.type === 'pair_request') pending.set(String(id), req)
    }
    for (const [id, out] of Object.entries(raw.outgoing ?? {})) {
      if (out && typeof out === 'object' && typeof out.deviceId === 'string') outgoing.set(String(id), out)
    }
    for (const [id, dec] of Object.entries(raw.decided ?? {})) {
      if (dec && typeof dec === 'object') decided.set(String(id), dec)
    }
    if (pending.size || outgoing.size || decided.size) {
      console.warn(`[a2a-pairing] pairing state restored: pending=${pending.size} outgoing=${outgoing.size} decided=${decided.size}`)
      emit('info', 'pair_state_restored', {
        ok: true, status: 'restored',
        note: `pairing state restored: pending=${pending.size} outgoing=${outgoing.size} decided=${decided.size}`,
        pendingCount: pending.size, outgoingCount: outgoing.size, decidedCount: decided.size,
      })
    }
  }

  function persistPairState() {
    return writeJsonSafe(fileOf.pending(), {
      schemaVer: PAIRING_SCHEMA_VER,
      pending: Object.fromEntries(pending),
      outgoing: Object.fromEntries(outgoing),
      decided: Object.fromEntries(decided),
      updatedAt: nowIso(),
    })
  }

  function ensureLoaded() {
    loadPairState(false)
  }

  // ── 本侧身份（契约 §2 identity()；keysFile schemaVer 1）──────────────────
  function identity() {
    if (identityCache) return identityCache
    const file = fileOf.keys()
    const stored = readJsonSafe(file)
    if (stored && typeof stored.privKeyPem === 'string' && typeof stored.pubKeyPem === 'string'
      && typeof stored.deviceId === 'string' && stored.deviceId.length >= 8) {
      identityCache = { deviceId: stored.deviceId, pubKeyPem: stored.pubKeyPem, privKeyPem: stored.privKeyPem, fp: stored.fp || fingerprintOf(stored.pubKeyPem) }
      return identityCache
    }
    // 首次启用生成（node:crypto 内置，零依赖；选型 2）
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const pubKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const privKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const deviceId = (typeof deps.ensureDeviceId === 'function' ? deps.ensureDeviceId() : null)
      ?? ('dev-' + createHash('sha256').update(pubKeyPem).digest('hex').slice(0, 24))
    const fp = fingerprintOf(pubKeyPem)
    identityCache = { deviceId, pubKeyPem, privKeyPem, fp }
    writeJsonSafe(file, { schemaVer: PAIRING_SCHEMA_VER, deviceId, pubKeyPem, privKeyPem, fp }, { mode: 0o600 })
    console.warn(`[a2a-pairing] device key pair created fp=${fp.slice(0, 8)}… (${file})`)
    emit('info', 'pair_keys_created', {
      deviceId, fp, ok: true, note: `device key pair created fp=${fp.slice(0, 8)}… (${file})`,
    })
    return identityCache
  }

  // ── 签名 / 验签（pair_request / pair_response 同一仪式）──────────────────
  function signPayload(payload, privKeyPem) {
    const sig = createSign('sha256')
    sig.update(canonicalJson(payload))
    return sig.sign(privKeyPem, 'base64')
  }

  function verifySignature(payload, pubKeyPem, sigB64) {
    try {
      const v = createVerify('sha256')
      v.update(canonicalJson(payload))
      return v.verify(pubKeyPem, Buffer.from(String(sigB64 ?? ''), 'base64'))
    } catch { return false }
  }

  // ── 信任账本（pairingFile schemaVer 1，键=contactId）─────────────────────
  function readTrustSafe() {
    const raw = readJsonSafe(fileOf.pairing(), { backupCorrupt: true })
    if (raw && raw.contacts && typeof raw.contacts === 'object') return { schemaVer: Number(raw.schemaVer) || PAIRING_SCHEMA_VER, contacts: raw.contacts }
    return { schemaVer: PAIRING_SCHEMA_VER, contacts: {} }
  }

  function writeTrustSafe(state) {
    return writeJsonSafe(fileOf.pairing(), state)
  }

  function getTrust(deviceId) {
    const c = readTrustSafe().contacts[String(deviceId ?? '')]
    return (c && typeof c.trust === 'string') ? c.trust : 'unverified'
  }

  function getContact(deviceId) {
    return readTrustSafe().contacts[String(deviceId ?? '')] ?? null
  }

  function listContacts() {
    return Object.entries(readTrustSafe().contacts).map(([contactId, c]) => ({ contactId, ...c }))
  }

  /** ECDH 凭据本地派生（选型 9：凭据永不上线）。两端各持对方公钥 → 同值。 */
  function deriveCredential(peerPubKeyPem) {
    const me = identity()
    const privKey = createPrivateKey(me.privKeyPem)
    const pubKey = createPublicKey(peerPubKeyPem)
    const shared = diffieHellman({ privateKey: privKey, publicKey: pubKey })
    return createHash('sha256').update(shared).digest('hex').slice(0, 48)
  }

  function credentialFor(deviceId) {
    const id = String(deviceId ?? '')
    const hit = credCache.get(id)
    if (hit) return hit
    const contact = getContact(id)
    if (!contact || typeof contact.pubKeyPem !== 'string') return null
    const trust = getTrust(id)
    if (trust === 'revoked') return null // 吊销即吊销凭据（选型 9）
    try {
      const cred = deriveCredential(contact.pubKeyPem)
      credCache.set(id, cred)
      return cred
    } catch { return null }
  }

  function dropCredential(deviceId) {
    const id = String(deviceId ?? '')
    const had = credCache.delete(id)
    emit('info', 'credential_dropped', {
      deviceId: id, peer: id, ok: true, note: `cached=${had}`, cached: had,
    })
  }

  // ── 配对仪式 ──────────────────────────────────────────────────────────────
  /** 本侧发起（契约 §2 initiate）。载荷构造 + 签名在此；发送经 bus
   *  'pair-out' 事件由承载方（wiring→dataplane）完成——本模块不做传输。 */
  function initiate(deviceId, purpose) {
    const startedAt = Date.now()
    ensureLoaded()
    sweepStale()
    const me = identity()
    const id = String(deviceId ?? '').trim()
    const fail = (reason) => {
      emit('info', 'pair_initiated', {
        deviceId: id, peer: id, reused: false, ok: false, reason,
        durationMs: Date.now() - startedAt, note: 'pair initiate rejected',
      })
      return { ok: false, reason }
    }
    if (!id || id.length < 8) return fail('malformed peer deviceId')
    if (id === me.deviceId) return fail('cannot pair with self')
    const trust = getTrust(id)
    if (trust === 'authorized' || trust === 'paired') return fail(`already ${trust}`)
    if (trust === 'revoked') return fail('peer was revoked — delete the contact record to re-pair')
    // 审计 #8：重复点「配对」幂等——同 deviceId 未决 outgoing 复用既有 requestId
    // （不生成新 requestId → 对端不出多张卡）；超过 24h 的陈旧 outgoing 视作失效
    // 替换。对端已有未决 pair_request 待本侧审批 → 明确拒绝，先处理既有卡。
    let staleOut = false
    let existingOut = null
    for (const [rid, o] of outgoing) {
      if (String(o?.deviceId) !== id) continue
      if (Date.now() - Number(o?.at ?? 0) > PENDING_TTL_MS) { outgoing.delete(rid); staleOut = true; continue }
      existingOut = rid
      break
    }
    if (staleOut) persistPairState()
    if (existingOut) {
      const out = outgoing.get(existingOut)
      if (out && out.request) {
        // 审计 #7：复用分支必须重新 emit/入队——旧实现只返回 reused:true，
        // 重试窗口耗尽或投递丢失后用户再点永远「复用但不发送」。resend 标记
        // 让承载层区分显式重发与重复事件（清掉该 rid 的失败记忆/重试窗口）。
        out.at = Date.now()
        persistPairState()
        bus?.emit?.('pair-out', { peer: { deviceId: id }, request: out.request, resend: true })
      }
      console.warn(`[a2a-pairing] pair_request to ${id.slice(-6)} already in flight (${existingOut}) — reusing requestId (idempotent, re-emitted)`)
      emit('info', 'pair_initiated', {
        requestId: existingOut, deviceId: id, peer: id, reused: true, ok: true,
        durationMs: Date.now() - startedAt, note: 'reused in-flight requestId (re-emitted)',
      })
      return { ok: true, requestId: existingOut, reused: true }
    }
    for (const r of pending.values()) {
      if (String(r?.deviceId) === id) {
        return fail('peer already sent a pending pairing request — decide the existing approval card first')
      }
    }
    const requestId = 'pair-' + createHash('sha256').update(id + String(Date.now()) + String(Math.random())).digest('hex').slice(0, 10)
    const payload = {
      type: 'pair_request',
      protoVer: 1,
      requestId,
      deviceId: me.deviceId,
      displayName: String((typeof cfg.displayName === 'function' ? cfg.displayName() : null) ?? me.deviceId).slice(0, 40),
      agentName: String((typeof cfg.selfName === 'function' ? cfg.selfName() : cfg.selfName) ?? '').slice(0, 40),
      pubKeyPem: me.pubKeyPem,
      fp: me.fp,
      purpose: String(purpose ?? 'agent collaboration on this LAN').slice(0, 200),
      caps: (Array.isArray(cfg.caps) ? cfg.caps : (typeof cfg.caps === 'function' ? cfg.caps() : [])).slice(0, 16),
      ts: nowIso(),
    }
    const request = { ...payload, sig: signPayload(payload, me.privKeyPem) }
    outgoing.set(requestId, { deviceId: id, at: Date.now(), request })
    persistPairState()
    bus?.emit?.('pair-out', { peer: { deviceId: id }, request })
    console.warn(`[a2a-pairing] pair_request sent ${requestId} → ${id.slice(-6)} (purpose: ${request.purpose.slice(0, 60)})`)
    emit('info', 'pair_initiated', {
      requestId, deviceId: id, peer: id, reused: false, ok: true,
      durationMs: Date.now() - startedAt, fp: me.fp,
      note: `pair_request → ${id.slice(-6)} purpose=${request.purpose.slice(0, 60)}`,
    })
    return { ok: true, requestId }
  }

  /** 对端发起入口（契约 §2 verifyPairRequest）：解析 + 验签 + 指纹自洽 +
   *  TOFU（发现缓存在场时比对广播 fp）。通过 ≠ 信任——必须经审批卡（契约
   *  §2 approval-engine 边界），pending 记录挂内存等 decide()。 */
  function verifyPairRequest(raw) {
    ensureLoaded()
    sweepStale()
    let body
    const fail = (reason, extra = {}) => {
      emit('warn', 'pair_verify_failed', {
        requestId: body && typeof body === 'object' ? String(body.requestId ?? '') : null,
        deviceId: body && typeof body === 'object' ? String(body.deviceId ?? '') : null,
        peer: body && typeof body === 'object' ? String(body.deviceId ?? '') : null,
        reason, ok: false, note: `pair_request rejected: ${reason}`, ...extra,
      })
      return { ok: false, reason }
    }
    try { body = (typeof raw === 'string') ? JSON.parse(raw) : raw } catch { return fail('payload is not JSON') }
    if (!body || typeof body !== 'object' || body.type !== 'pair_request') return fail('not a pair_request')
    const need = ['requestId', 'deviceId', 'displayName', 'pubKeyPem', 'fp', 'purpose', 'sig']
    for (const f of need) if (!(f in body)) return fail(`missing field '${f}'`)
    const pubKeyPem = String(body.pubKeyPem)
    const fp = fingerprintOf(pubKeyPem)
    if (fp !== String(body.fp)) return fail('fingerprint mismatch (payload fp ≠ sha256(pubKeyPem))')
    if (!verifySignature({ ...body, sig: undefined }, pubKeyPem, body.sig)) return fail('signature verification failed')
    const me = identity()
    if (String(body.deviceId) === me.deviceId) return fail('self-request loop')
    // TOFU：发现缓存有该设备的广播 fp 且不一致 → 伪造（A3 风险，最小对策）
    const seen = (typeof deps.discoveryFp === 'function') ? deps.discoveryFp(String(body.deviceId)) : null
    if (seen && seen !== String(body.fp)) return fail('TOFU mismatch: announce fp differs from request fp')
    if (getTrust(String(body.deviceId)) === 'revoked') return fail('peer is revoked on this side')
    const rid = String(body.requestId)
    // 幂等重发：已裁决 request 再次到达 → 不重新出卡，自动重发已签名响应
    // （pair_response 丢失/对端重启后的恢复路径）。
    const prior = decided.get(rid)
    if (prior && String(prior.deviceId) === String(body.deviceId)) {
      if (prior.response) {
        bus?.emit?.('pair-out', { peer: { deviceId: String(body.deviceId) }, request: prior.response })
        console.warn(`[a2a-pairing] duplicate pair_request ${rid} — re-sending stored pair_response (approved=${prior.approved === true})`)
      }
      emit('info', 'pair_request_received', {
        requestId: rid, deviceId: String(body.deviceId), peer: String(body.deviceId),
        displayName: String(body.displayName ?? '').slice(0, 40), fp: String(body.fp ?? '').slice(0, 8),
        duplicate: true, ok: true, note: `duplicate pair_request — re-sent stored response (approved=${prior.approved === true})`,
      })
      return { ok: true, duplicate: true, approved: prior.approved === true, request: prior.request ?? null }
    }
    // 同一 pending request 重复到达（对端重发）→ 归并 pending，但补发
    // pair-request-in（审计 #9：首次出卡失败/卡 TTL 过期后重发必须能重新出卡；
    // 引擎侧按 pending requestId 去重，不会出第二张卡）。
    const existing = pending.get(rid)
    if (existing && String(existing.deviceId) === String(body.deviceId)) {
      console.warn(`[a2a-pairing] duplicate pair_request ${rid} — pending request unchanged (re-emit pair-request-in; engine dedups)`)
      bus?.emit?.('pair-request-in', { request: existing, duplicate: true })
      emit('info', 'pair_request_received', {
        requestId: rid, deviceId: String(body.deviceId), peer: String(body.deviceId),
        displayName: String(body.displayName ?? '').slice(0, 40), fp: String(body.fp ?? '').slice(0, 8),
        duplicate: true, ok: true, note: 'duplicate pair_request — pending unchanged (engine dedups card)',
      })
      return { ok: true, duplicate: true, request: existing }
    }
    const request = { ...body, fp, receivedAt: nowIso() }
    pending.set(rid, request)
    persistPairState()
    bus?.emit?.('pair-request-in', { request })
    console.warn(`[a2a-pairing] pair_request VERIFIED ${body.requestId} from ${String(body.displayName ?? body.deviceId).slice(0, 24)} fp=${fp.slice(0, 8)}… — approval card required (契约 §2)`)
    emit('info', 'pair_request_received', {
      requestId: rid, deviceId: String(body.deviceId), peer: String(body.deviceId),
      displayName: String(body.displayName ?? '').slice(0, 40), fp,
      duplicate: false, ok: true, note: 'verified — approval card required',
    })
    return { ok: true, request }
  }

  /** 签好名的 pair_response 载荷（经 bus 'pair-out' 由承载方发送）。 */
  function buildPairResponse(req, approved, reason = null) {
    const me = identity()
    const payload = {
      type: 'pair_response',
      protoVer: 1,
      requestId: req.requestId,
      deviceId: me.deviceId,
      displayName: String((typeof cfg.displayName === 'function' ? cfg.displayName() : null) ?? me.deviceId).slice(0, 40),
      pubKeyPem: me.pubKeyPem,
      fp: me.fp,
      approved: approved === true,
      ts: nowIso(),
    }
    if (reason) payload.reason = String(reason).slice(0, 120)
    return { ...payload, sig: signPayload(payload, me.privKeyPem) }
  }

  /** 审批决定（契约 §2 decide：UI 审批卡回调的唯一入口）。approve → 双向写
   *  账本（本侧信任态 paired→authorized 记入 trustHistory）+ 派生凭据 +
   *  发 pair_response（经 bus 'pair-out'）。reject → 只回执拒绝，不写信任账本。 */
  function decide(requestId, approve) {
    ensureLoaded()
    sweepStale()
    const rid = String(requestId ?? '')
    const wantApprove = approve === true
    const req = pending.get(rid)
    const reject = (reason) => {
      emit('warn', 'pair_decided', {
        requestId: rid, decision: wantApprove ? 'approved' : 'rejected', actor: 'device-owner',
        ok: false, reason, note: `pair decide rejected: ${reason}`,
      })
      return { ok: false, reason }
    }
    if (!req) {
      // 幂等重试（审计 #12 崩溃窗口）：pairing 已裁决但审批卡迁移失败时，重试
      // decide 不得报 no pending——同结果返回 ok，审批卡可继续迁移。
      const prior = decided.get(rid)
      if (prior) {
        if (prior.approved === wantApprove) {
          const contactId = String(prior.deviceId)
          emit('info', 'pair_decided', {
            requestId: rid, deviceId: contactId, peer: contactId,
            decision: prior.approved ? 'approved' : 'rejected', actor: 'device-owner',
            ok: true, status: 'idempotent', note: 'idempotent re-decide',
          })
          return {
            ok: true,
            approved: prior.approved === true,
            idempotent: true,
            contactId,
            ...(prior.approved === true ? { trust: getTrust(contactId), credential: credentialFor(contactId) } : {}),
          }
        }
        return reject(`pair_request '${rid.slice(0, 24)}' already decided (${prior.approved ? 'approved' : 'rejected'})`)
      }
      return reject(`no pending pair request '${rid.slice(0, 24)}'`)
    }
    if (getTrust(String(req.deviceId)) === 'revoked') {
      pending.delete(rid)
      persistPairState()
      return reject('peer is revoked on this side — re-pair requires deleting the contact record')
    }
    pending.delete(rid)
    const trustBefore = getTrust(String(req.deviceId))
    if (!wantApprove) {
      const response = buildPairResponse(req, false, 'rejected by the device owner')
      decided.set(rid, { requestId: rid, deviceId: String(req.deviceId), approved: false, response, at: Date.now(), responseSentAt: null, request: req })
      persistPairState()
      bus?.emit?.('pair-out', { peer: { deviceId: req.deviceId }, request: response })
      console.warn(`[a2a-pairing] pair_request ${req.requestId} REJECTED by the device owner`)
      emit('info', 'pair_decided', {
        requestId: rid, deviceId: String(req.deviceId), peer: String(req.deviceId),
        decision: 'rejected', actor: 'device-owner',
        trustBefore, trustAfter: trustBefore, ok: true, note: 'rejected by the device owner',
      })
      return { ok: true, approved: false }
    }
    const state = readTrustSafe()
    const contactId = String(req.deviceId)
    const prev = state.contacts[contactId] ?? {}
    const now = nowIso()
    const history = Array.isArray(prev.trustHistory) ? prev.trustHistory.slice(-8) : []
    history.push({ state: 'paired', at: now }, { state: 'authorized', at: now })
    state.contacts[contactId] = {
      ...prev,
      contactId,
      deviceId: contactId,
      displayName: String(req.displayName ?? '').slice(0, 40) || (prev.displayName ?? null),
      pubKeyPem: req.pubKeyPem,
      fp: req.fp,
      trust: 'authorized', // 审批卡=显式授权仪式：批准即授权（HAP 语义；trustHistory 留 paired 轨迹）
      grants: Array.isArray(prev.grants) && prev.grants.length ? prev.grants : DEFAULT_GRANTS,
      purpose: String(req.purpose ?? '').slice(0, 200),
      pairedAt: prev.pairedAt ?? now,
      authorizedAt: now,
      trustHistory: history,
    }
    writeTrustSafe(state)
    dropCredential(contactId)
    const credential = deriveCredential(req.pubKeyPem)
    const response = buildPairResponse(req, true)
    decided.set(rid, { requestId: rid, deviceId: contactId, approved: true, response, at: Date.now(), responseSentAt: null, request: req })
    persistPairState()
    bus?.emit?.('pair-out', { peer: { deviceId: contactId }, request: response })
    bus?.emit?.('pair-decided', { contactId, trust: 'authorized', credential, approved: true, request: req })
    console.warn(`[a2a-pairing] pair_request ${req.requestId} APPROVED — trust=authorized (paired→authorized in history), credential derived locally (never transmitted)`)
    emit('info', 'pair_decided', {
      requestId: rid, deviceId: contactId, peer: contactId,
      decision: 'approved', actor: 'device-owner',
      trustBefore, trustAfter: 'authorized', fp: String(req.fp ?? '').slice(0, 8), ok: true,
      note: `trust ${trustBefore} → authorized; credential derived locally (never transmitted)`,
    })
    return { ok: true, approved: true, contactId, trust: 'authorized', credential }
  }

  /** 对端 pair_response（本侧发起流程的回执）。验签 + fp 自洽 + solicited
   *  校验（requestId 必须是本侧 initiate 发出的）；approved → 本侧信任账本
   *  同步 authorized（双向写账本完成）。 */
  function handlePairResponse(raw) {
    ensureLoaded()
    let body
    const fail = (reason, extra = {}) => {
      emit('warn', 'pair_verify_failed', {
        requestId: body && typeof body === 'object' ? String(body.requestId ?? '') : null,
        deviceId: body && typeof body === 'object' ? String(body.deviceId ?? '') : null,
        peer: body && typeof body === 'object' ? String(body.deviceId ?? '') : null,
        reason, ok: false, note: `pair_response rejected: ${reason}`, ...extra,
      })
      return { ok: false, reason }
    }
    try { body = (typeof raw === 'string') ? JSON.parse(raw) : raw } catch { return fail('payload is not JSON') }
    if (!body || typeof body !== 'object' || body.type !== 'pair_response') return fail('not a pair_response')
    const out = outgoing.get(String(body.requestId ?? ''))
    if (!out) {
      console.warn(`[a2a-pairing] unsolicited pair_response ${String(body.requestId ?? '').slice(0, 24)} — no matching outgoing request (dropped, trust unchanged)`)
      emit('warn', 'pair_unsolicited_response', {
        requestId: String(body.requestId ?? ''), deviceId: String(body.deviceId ?? ''), peer: String(body.deviceId ?? ''),
        reason: 'unsolicited pair_response (no matching outgoing request)', ok: false,
        note: 'dropped, trust unchanged',
      })
      return { ok: false, reason: 'unsolicited pair_response (no matching outgoing request)' }
    }
    for (const f of ['deviceId', 'pubKeyPem', 'fp', 'sig']) if (!(f in body)) return fail(`missing field '${f}'`)
    const pubKeyPem = String(body.pubKeyPem)
    const fp = fingerprintOf(pubKeyPem)
    if (fp !== String(body.fp)) return fail('fingerprint mismatch')
    if (!verifySignature({ ...body, sig: undefined }, pubKeyPem, body.sig)) return fail('signature verification failed')
    if (String(body.deviceId) !== out.deviceId) return fail('responder does not match the initiated peer')
    // 撤销优先（审计 #6）：revoked 后迟到的 pair_response 不得重新授权
    if (getTrust(String(body.deviceId)) === 'revoked') {
      outgoing.delete(String(body.requestId))
      persistPairState()
      return fail('peer is revoked on this side — late pair_response rejected')
    }
    outgoing.delete(String(body.requestId))
    // 仅 body.approved === true 算批准（审计 #6：缺失/字符串 "false"/其它值一律按拒绝）
    const approved = body.approved === true
    if (!approved) {
      persistPairState()
      bus?.emit?.('pair-failed', { deviceId: out.deviceId, reason: String(body.reason ?? 'rejected by peer') })
      console.warn(`[a2a-pairing] pair ${body.requestId} REJECTED by peer: ${String(body.reason ?? '').slice(0, 60)}`)
      emit('info', 'pair_rejected_by_peer', {
        requestId: String(body.requestId ?? ''), deviceId: out.deviceId, peer: out.deviceId,
        reason: String(body.reason ?? 'rejected by peer'), ok: false,
        note: `rejected by peer: ${String(body.reason ?? '').slice(0, 60)}`,
      })
      return { ok: true, approved: false, deviceId: out.deviceId, reason: String(body.reason ?? 'rejected') }
    }
    const state = readTrustSafe()
    const contactId = String(body.deviceId)
    const prev = state.contacts[contactId] ?? {}
    const trustBefore = getTrust(contactId)
    const now = nowIso()
    const history = Array.isArray(prev.trustHistory) ? prev.trustHistory.slice(-8) : []
    history.push({ state: 'paired', at: now }, { state: 'authorized', at: now })
    state.contacts[contactId] = {
      ...prev,
      contactId,
      deviceId: contactId,
      displayName: String(body.displayName ?? '').slice(0, 40) || (prev.displayName ?? null),
      pubKeyPem,
      fp,
      trust: 'authorized',
      grants: Array.isArray(prev.grants) && prev.grants.length ? prev.grants : DEFAULT_GRANTS,
      purpose: 'outbound pairing accepted by peer',
      pairedAt: prev.pairedAt ?? now,
      authorizedAt: now,
      trustHistory: history,
    }
    writeTrustSafe(state)
    dropCredential(contactId)
    persistPairState()
    bus?.emit?.('pair-confirmed', { contactId, trust: 'authorized', credential: deriveCredential(pubKeyPem), displayName: String(body.displayName ?? '') || null })
    console.warn(`[a2a-pairing] pair ${body.requestId} CONFIRMED by peer — trust=authorized both sides`)
    emit('info', 'pair_confirmed', {
      requestId: String(body.requestId ?? ''), deviceId: contactId, peer: contactId,
      trustBefore, trustAfter: 'authorized', fp: fp.slice(0, 8), ok: true,
      note: 'confirmed by peer — trust=authorized both sides',
    })
    return { ok: true, approved: true, contactId }
  }

  /** 撤销（选型 2：revoked 即吊销凭据）。同时清该设备全部进行态记录
   *  （审计 #6：旧实现只改 trust，pending 审批或迟到 pair_response 可重新授权）。 */
  function revoke(deviceId) {
    const id = String(deviceId ?? '')
    ensureLoaded()
    const state = readTrustSafe()
    const c = state.contacts[id]
    if (!c) {
      emit('warn', 'trust_revoked', { deviceId: id, peer: id, reason: 'contact not found', ok: false })
      return { ok: false, reason: 'contact not found' }
    }
    const trustBefore = c.trust ?? 'unverified'
    c.trust = 'revoked'
    c.revokedAt = nowIso()
    writeTrustSafe(state)
    dropCredential(id)
    const cleared = { pending: 0, outgoing: 0, decided: 0 }
    let pairStateChanged = false
    for (const [rid, req] of pending) {
      if (String(req?.deviceId) === id) { pending.delete(rid); pairStateChanged = true; cleared.pending += 1 }
    }
    for (const [rid, out] of outgoing) {
      if (String(out?.deviceId) === id) { outgoing.delete(rid); pairStateChanged = true; cleared.outgoing += 1 }
    }
    for (const [rid, dec] of decided) {
      if (String(dec?.deviceId) === id) { decided.delete(rid); pairStateChanged = true; cleared.decided += 1 }
    }
    if (pairStateChanged) persistPairState()
    bus?.emit?.('trust-revoked', { contactId: id })
    console.warn(`[a2a-pairing] contact ${id.slice(-6)} REVOKED — credential dropped, pending/outgoing/decided cleared, dataplane will 401 its requests`)
    emit('info', 'trust_revoked', {
      deviceId: id, peer: id, ok: true, trustBefore, trustAfter: 'revoked',
      cleared, clearedPending: cleared.pending, clearedOutgoing: cleared.outgoing, clearedDecided: cleared.decided,
      note: `credential dropped; cleared pending=${cleared.pending} outgoing=${cleared.outgoing} decided=${cleared.decided}`,
    })
    return { ok: true }
  }

  /** 局部授权收窄（R5 ContactGrant：只能收窄全局，不能扩大）。 */
  function setGrants(contactId, grants) {
    const id = String(contactId ?? '')
    const state = readTrustSafe()
    const c = state.contacts[id]
    if (!c) return { ok: false, reason: 'contact not found' }
    const list = (Array.isArray(grants) ? grants : []).map((g) => String(g).slice(0, 24)).filter((g) => DEFAULT_GRANTS.includes(g))
    c.grants = list
    writeTrustSafe(state)
    return { ok: true, grants: list }
  }

  /** m8（fresh 复审）：pending 的 TTL 清扫——审批卡 TTL（24h，对齐引擎
   *  DEFAULT_APPROVAL_TTL_MS）过期的 pair_request 兜底 GC，防长期运行下无界
   *  增长。outgoing 不做 GC（R1 复审裁决）：Map 只由 initiate/handlePairResponse
   *  用户显式驱动、天然有界；任何 TTL 都可能在「人类延迟批准」节奏下把未回的
   *  outgoing 记录清掉 → pair_response 到达查空被当 unsolicited 拒收。 */
  const PENDING_TTL_MS = 24 * 60 * 60 * 1000
  function sweepStale() {
    const now = Date.now()
    let changed = false
    for (const [id, req] of pending) {
      if (now - Date.parse(req.receivedAt ?? '') > PENDING_TTL_MS) { pending.delete(id); changed = true }
    }
    for (const [id, dec] of decided) {
      if (now - Number(dec.at ?? 0) > PENDING_TTL_MS) { decided.delete(id); changed = true }
    }
    if (changed) persistPairState()
  }

  let sweepTimer = null

  function reset() {
    identityCache = null
    stateLoaded = false
    pending.clear()
    outgoing.clear()
    decided.clear()
    credCache.clear()
  }

  /** 已裁决请求的响应是否已送达（供承载层在 HTTP 成功后落盘标记）。 */
  function markResponseSent(requestId) {
    ensureLoaded()
    const rid = String(requestId ?? '')
    const dec = decided.get(rid)
    if (!dec) return false
    dec.responseSentAt = Date.now()
    persistPairState()
    return true
  }

  /** 出站请求确定性失败：清 outgoing（防恢复路径无限重发）。 */
  function failOutgoing(requestId, reason = null) {
    ensureLoaded()
    const rid = String(requestId ?? '')
    const out = outgoing.get(rid)
    if (!out) return false
    out.failedAt = Date.now()
    out.failure = reason ? String(reason).slice(0, 160) : null
    outgoing.delete(rid)
    persistPairState()
    console.warn(`[a2a-pairing] outgoing ${rid} abandoned: ${out.failure ?? 'deterministic failure'}`)
    emit('warn', 'pair_outgoing_abandoned', {
      requestId: rid, deviceId: String(out.deviceId ?? ''), peer: String(out.deviceId ?? ''),
      reason: out.failure ?? 'deterministic failure', ok: false,
      note: `outgoing pair_request abandoned: ${out.failure ?? 'deterministic failure'}`,
    })
    return true
  }

  /** 响应确定性投递失败：标记放弃（不再由启动恢复重发）。 */
  function abandonResponseSend(requestId, reason = null) {
    ensureLoaded()
    const rid = String(requestId ?? '')
    const dec = decided.get(rid)
    if (!dec) return false
    dec.responseFailedAt = Date.now()
    dec.responseFailure = reason ? String(reason).slice(0, 160) : null
    persistPairState()
    emit('warn', 'pair_outgoing_abandoned', {
      requestId: rid, deviceId: String(dec.deviceId ?? ''), peer: String(dec.deviceId ?? ''),
      reason: dec.responseFailure ?? 'deterministic failure', ok: false, status: 'pair_response',
      note: `pair_response send abandoned: ${dec.responseFailure ?? 'deterministic failure'}`,
    })
    return true
  }

  return {
    start() {
      stateLoaded = false
      loadPairState(true) // 跨重启恢复 pending / outgoing / decided
      sweepStale() // 审计 #10：恢复后先清过期 pending/decided，再对外列 live
      identity() // 启动即确保密钥对（幂等）
      if (!sweepTimer) {
        sweepTimer = setInterval(sweepStale, 60_000)
        sweepTimer.unref?.()
      }
    },
    stop() {
      if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null }
      reset()
    },
    identity,
    initiate,
    verifyPairRequest,
    handlePairResponse,
    decide,
    getTrust,
    getContact,
    listContacts,
    setGrants,
    revoke,
    deriveCredential,
    credentialFor,
    signPayload,
    failOutgoing,
    abandonResponseSend,
    // 审计 #10：listPending 只返回未过期请求（启动恢复只对未过期出卡）
    listPending: () => {
      ensureLoaded()
      const now = Date.now()
      return [...pending.values()]
        .filter((r) => now - Date.parse(r.receivedAt ?? '') <= PENDING_TTL_MS)
        .map((r) => ({ ...r }))
    },
    listOutgoing: () => { ensureLoaded(); return [...outgoing.entries()].map(([requestId, o]) => ({ requestId, ...o })) },
    listDecided: () => {
      ensureLoaded()
      return [...decided.values()].map((d) => ({ requestId: d.requestId, deviceId: d.deviceId, approved: d.approved === true, at: d.at }))
    },
    pendingResponseSends: () => {
      ensureLoaded()
      const now = Date.now()
      return [...decided.values()]
        .filter((d) => d && d.response && !d.responseSentAt && !d.responseFailedAt && now - Number(d.at ?? 0) <= PENDING_TTL_MS)
        .map((d) => ({ requestId: d.requestId, deviceId: d.deviceId, request: d.response, at: d.at }))
    },
    markResponseSent,
    _pendingCount: () => { ensureLoaded(); return pending.size },
    _outgoingCount: () => { ensureLoaded(); return outgoing.size },
    _outgoingPeek: (id) => { ensureLoaded(); return outgoing.get(String(id ?? '')) ?? null },
  }
}
