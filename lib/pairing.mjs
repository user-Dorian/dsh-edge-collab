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
// 账本：~/.dsh/a2a-device-keys.json（本侧密钥，schemaVer 1）
//       ~/.dsh/a2a-pairing.json（信任账本，键=contactId==deviceId，schemaVer 1）

import { createHash, createPrivateKey, createPublicKey, createSign, createVerify, diffieHellman, generateKeyPairSync } from 'node:crypto'
import { copyFileSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import { dirname, join } from 'node:path'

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

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || '.'
}

function defaultKeysFile() { return join(homeDir(), '.dsh', 'a2a-device-keys.json') }
function defaultPairingFile() { return join(homeDir(), '.dsh', 'a2a-pairing.json') }

export function createPairing(config = {}, bus, deps = {}) {
  const cfg = { ...config }
  const fileOf = {
    keys: () => cfg.keysFile ?? defaultKeysFile(),
    pairing: () => cfg.pairingFile ?? defaultPairingFile(),
  }

  let identityCache = null
  // pending pair requests keyed by requestId（验签通过、等人类裁决）
  const pending = new Map() // requestId → request
  // 本侧发起的配对（等对端 pair_response）
  const outgoing = new Map() // requestId → { deviceId, at }
  // credential cache: deviceId → hex（revoked 时删除）
  const credCache = new Map()

  // ── 账本安全读写（契约 §0：损坏时备份坏文件 + warn + 重建空账本）────────
  function readJsonSafe(file, { backupCorrupt = false } = {}) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : null
    } catch (err) {
      if (err?.code !== 'ENOENT' && backupCorrupt) {
        try { copyFileSync(file, file + '.bak-corrupt') } catch { /* best-effort */ }
        console.warn(`[a2a-pairing] corrupt ledger backed up: ${file}.bak-corrupt`)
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
      console.warn('[a2a-pairing] ledger write failed:', err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120))
      return false
    }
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

  function dropCredential(deviceId) { credCache.delete(String(deviceId ?? '')) }

  // ── 配对仪式 ──────────────────────────────────────────────────────────────
  /** 本侧发起（契约 §2 initiate）。载荷构造 + 签名在此；发送经 bus
   *  'pair-out' 事件由承载方（wiring→dataplane）完成——本模块不做传输。 */
  function initiate(deviceId, purpose) {
    sweepStale()
    const me = identity()
    const id = String(deviceId ?? '').trim()
    if (!id || id.length < 8) return { ok: false, reason: 'malformed peer deviceId' }
    if (id === me.deviceId) return { ok: false, reason: 'cannot pair with self' }
    const trust = getTrust(id)
    if (trust === 'authorized' || trust === 'paired') return { ok: false, reason: `already ${trust}` }
    if (trust === 'revoked') return { ok: false, reason: 'peer was revoked — delete the contact record to re-pair' }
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
    outgoing.set(requestId, { deviceId: id, at: Date.now() })
    bus?.emit?.('pair-out', { peer: { deviceId: id }, request })
    console.warn(`[a2a-pairing] pair_request sent ${requestId} → ${id.slice(-6)} (purpose: ${request.purpose.slice(0, 60)})`)
    return { ok: true, requestId }
  }

  /** 对端发起入口（契约 §2 verifyPairRequest）：解析 + 验签 + 指纹自洽 +
   *  TOFU（发现缓存在场时比对广播 fp）。通过 ≠ 信任——必须经审批卡（契约
   *  §2 approval-engine 边界），pending 记录挂内存等 decide()。 */
  function verifyPairRequest(raw) {
    sweepStale()
    let body
    try { body = (typeof raw === 'string') ? JSON.parse(raw) : raw } catch { return { ok: false, reason: 'payload is not JSON' } }
    if (!body || typeof body !== 'object' || body.type !== 'pair_request') return { ok: false, reason: 'not a pair_request' }
    const need = ['requestId', 'deviceId', 'displayName', 'pubKeyPem', 'fp', 'purpose', 'sig']
    for (const f of need) if (!(f in body)) return { ok: false, reason: `missing field '${f}'` }
    const pubKeyPem = String(body.pubKeyPem)
    const fp = fingerprintOf(pubKeyPem)
    if (fp !== String(body.fp)) return { ok: false, reason: 'fingerprint mismatch (payload fp ≠ sha256(pubKeyPem))' }
    if (!verifySignature({ ...body, sig: undefined }, pubKeyPem, body.sig)) return { ok: false, reason: 'signature verification failed' }
    const me = identity()
    if (String(body.deviceId) === me.deviceId) return { ok: false, reason: 'self-request loop' }
    // TOFU：发现缓存有该设备的广播 fp 且不一致 → 伪造（A3 风险，最小对策）
    const seen = (typeof deps.discoveryFp === 'function') ? deps.discoveryFp(String(body.deviceId)) : null
    if (seen && seen !== String(body.fp)) return { ok: false, reason: 'TOFU mismatch: announce fp differs from request fp' }
    if (getTrust(String(body.deviceId)) === 'revoked') return { ok: false, reason: 'peer is revoked on this side' }
    const request = { ...body, fp, receivedAt: nowIso() }
    pending.set(String(body.requestId), request)
    bus?.emit?.('pair-request-in', { request })
    console.warn(`[a2a-pairing] pair_request VERIFIED ${body.requestId} from ${String(body.displayName ?? body.deviceId).slice(0, 24)} fp=${fp.slice(0, 8)}… — approval card required (契约 §2)`)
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
    sweepStale()
    const req = pending.get(String(requestId ?? ''))
    if (!req) return { ok: false, reason: `no pending pair request '${String(requestId ?? '').slice(0, 24)}'` }
    pending.delete(String(requestId))
    if (!approve) {
      bus?.emit?.('pair-out', { peer: { deviceId: req.deviceId }, request: buildPairResponse(req, false, 'rejected by the device owner') })
      console.warn(`[a2a-pairing] pair_request ${req.requestId} REJECTED by the device owner`)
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
    bus?.emit?.('pair-out', { peer: { deviceId: contactId }, request: buildPairResponse(req, true) })
    bus?.emit?.('pair-decided', { contactId, trust: 'authorized', credential, approved: true, request: req })
    console.warn(`[a2a-pairing] pair_request ${req.requestId} APPROVED — trust=authorized (paired→authorized in history), credential derived locally (never transmitted)`)
    return { ok: true, approved: true, contactId, trust: 'authorized', credential }
  }

  /** 对端 pair_response（本侧发起流程的回执）。验签 + fp 自洽 + solicited
   *  校验（requestId 必须是本侧 initiate 发出的）；approved → 本侧信任账本
   *  同步 authorized（双向写账本完成）。 */
  function handlePairResponse(raw) {
    let body
    try { body = (typeof raw === 'string') ? JSON.parse(raw) : raw } catch { return { ok: false, reason: 'payload is not JSON' } }
    if (!body || typeof body !== 'object' || body.type !== 'pair_response') return { ok: false, reason: 'not a pair_response' }
    const out = outgoing.get(String(body.requestId ?? ''))
    if (!out) { console.warn(`[a2a-pairing] unsolicited pair_response ${String(body.requestId ?? '').slice(0, 24)} — no matching outgoing request (dropped, trust unchanged)`); return { ok: false, reason: 'unsolicited pair_response (no matching outgoing request)' } }
    for (const f of ['deviceId', 'pubKeyPem', 'fp', 'sig']) if (!(f in body)) return { ok: false, reason: `missing field '${f}'` }
    const pubKeyPem = String(body.pubKeyPem)
    const fp = fingerprintOf(pubKeyPem)
    if (fp !== String(body.fp)) return { ok: false, reason: 'fingerprint mismatch' }
    if (!verifySignature({ ...body, sig: undefined }, pubKeyPem, body.sig)) return { ok: false, reason: 'signature verification failed' }
    if (String(body.deviceId) !== out.deviceId) return { ok: false, reason: 'responder does not match the initiated peer' }
    outgoing.delete(String(body.requestId))
    if (body.approved === false) {
      bus?.emit?.('pair-failed', { deviceId: out.deviceId, reason: String(body.reason ?? 'rejected by peer') })
      console.warn(`[a2a-pairing] pair ${body.requestId} REJECTED by peer: ${String(body.reason ?? '').slice(0, 60)}`)
      return { ok: true, approved: false, deviceId: out.deviceId, reason: String(body.reason ?? 'rejected') }
    }
    const state = readTrustSafe()
    const contactId = String(body.deviceId)
    const prev = state.contacts[contactId] ?? {}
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
    bus?.emit?.('pair-confirmed', { contactId, trust: 'authorized', credential: deriveCredential(pubKeyPem), displayName: String(body.displayName ?? '') || null })
    console.warn(`[a2a-pairing] pair ${body.requestId} CONFIRMED by peer — trust=authorized both sides`)
    return { ok: true, approved: true, contactId }
  }

  /** 撤销（选型 2：revoked 即吊销凭据）。 */
  function revoke(deviceId) {
    const id = String(deviceId ?? '')
    const state = readTrustSafe()
    const c = state.contacts[id]
    if (!c) return { ok: false, reason: 'contact not found' }
    c.trust = 'revoked'
    c.revokedAt = nowIso()
    writeTrustSafe(state)
    dropCredential(id)
    bus?.emit?.('trust-revoked', { contactId: id })
    console.warn(`[a2a-pairing] contact ${id.slice(-6)} REVOKED — credential dropped, dataplane will 401 its requests`)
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
    for (const [id, req] of pending) {
      if (now - Date.parse(req.receivedAt ?? '') > PENDING_TTL_MS) pending.delete(id)
    }
  }

  let sweepTimer = null

  function reset() {
    identityCache = null
    pending.clear()
    outgoing.clear()
    credCache.clear()
  }

  return {
    start() {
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
    _pendingCount: () => pending.size,
    _outgoingCount: () => outgoing.size,
    _outgoingPeek: (id) => outgoing.get(String(id ?? '')) ?? null,
  }
}
