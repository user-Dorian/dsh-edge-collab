// M2 公告与配对按环境/身份隔离（阶段 A 收口，runtime-coexistence §2/§5）：
//   - 公告包按 profileId 分配：announceScope（bound-environment|lan-only|paired-only）+
//     环境匹配 + 在线实况共同决定是否广播；同名不同 profile 各自独立条目（profileId 主键）。
//   - 配对请求绑定 profileId/环境/目标身份，强制用户确认或已有信任；不自动建立信任。
//   - 联系人/配对存储按 profileId 独立文件（ProfileStore.storagePathsFor），两同名身份互不串。
// 纯 ESM：仅 node:fs/node:path + M0 契约 + m2-live-state。

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  SCHEMA_VERSION, ERRORS, makeError, ANNOUNCE_SCOPES, PAIRING_DECISIONS,
  validatePairingRequest,
} from '../contracts/index.mjs'
import { liveStateDirFor } from './m2-live-state.mjs'

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)) }
function isoAt(t) { return new Date(t).toISOString() }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) }

function scopeOf(profile) {
  return ANNOUNCE_SCOPES.includes(profile?.announceScope) ? profile.announceScope : 'bound-environment'
}

/** 单个 profile 的公告判定：是否广播发现 + 原因 + 身份载荷（profileId 为主键）。 */
export function announceDecisionFor(profile, liveState, ctx = {}) {
  const profileId = profile?.id ?? null
  const scope = scopeOf(profile)
  const base = {
    profileId,
    environmentId: profile?.environmentId ?? null,
    announceScope: scope,
    displayName: profile?.displayName ?? null,
    identityLabel: profile?.identityLabel ?? '',
    deviceId: profile?.identity?.deviceId ?? null,
    keyRef: profile?.identity?.keyRef ?? null,
    announced: false,
    reason: null,
    directOnly: false,
  }
  if (!profile) return { ...base, reason: 'profile-not-found' }
  const onlineIntent = profile.online === true
  const liveObserved = liveState?.observed ?? null
  const liveOnline = liveObserved?.status === 'online' || liveState?.observed?.status === 'online'
  if (!onlineIntent) return { ...base, reason: 'offline' }
  if (!liveOnline) {
    return { ...base, reason: liveObserved?.reason && liveObserved.reason !== 'offline' ? liveObserved.reason : 'not-running' }
  }
  const revoked = ctx.trustOf ? safeTrust(ctx.trustOf, profileId) === 'revoked' : profile?.identity?.trust === 'revoked'
  if (revoked) return { ...base, reason: 'revoked' }
  if (liveObserved?.reason && ['revoked', 'environment-mismatch', 'network-not-allowed', 'node-offline', 'visibility-denied'].includes(liveObserved.reason)) {
    return { ...base, reason: liveObserved.reason }
  }
  if (scope === 'paired-only') {
    return { ...base, announced: false, directOnly: true, reason: 'paired-only' }
  }
  if (scope === 'bound-environment') {
    if (ctx.environmentId && ctx.environmentId !== profile.environmentId) {
      return { ...base, reason: 'environment-mismatch' }
    }
    return { ...base, announced: true }
  }
  // lan-only：仅限定局域网内可发现，不跨网
  const allowed = Array.isArray(profile.allowedNetworkIds) ? profile.allowedNetworkIds : null
  const net = ctx.networkId ?? ctx.environmentId ?? null
  if (!net) return { ...base, reason: 'environment-mismatch' }
  if (allowed && allowed.length) {
    if (!allowed.includes(net)) return { ...base, reason: 'network-not-allowed' }
    return { ...base, announced: true }
  }
  if (profile.environmentId && net !== profile.environmentId) return { ...base, reason: 'network-not-allowed' }
  return { ...base, announced: true }
}

function safeTrust(fn, profileId) {
  try { return fn(profileId) } catch { return null }
}

/** 多 profile 公告计划：每个 discoverable profile 一个独立包，按 profileId 索引；同名不合并。 */
export function buildAnnouncePlan(profiles = [], liveStates = {}, ctx = {}) {
  const byId = new Map()
  for (const st of Array.isArray(liveStates) ? liveStates : Object.values(liveStates ?? {})) {
    if (st && st.profileId) byId.set(st.profileId, st)
  }
  const decisions = []
  const packets = []
  for (const profile of profiles) {
    const live = byId.get(profile.id) ?? (liveStates?.[profile.id] ?? null)
    const d = announceDecisionFor(profile, live, ctx)
    decisions.push(d)
    if (d.announced) {
      packets.push({
        kind: 'announce',
        profileId: d.profileId,
        environmentId: d.environmentId,
        displayName: d.displayName,
        identityLabel: d.identityLabel,
        deviceId: d.deviceId,
        keyRef: d.keyRef,
        announceScope: d.announceScope,
        announcedAt: isoAt(ctx.now ?? Date.now()),
      })
    }
  }
  return { ok: true, packets, decisions }
}

/** 已配对/信任对端直连资格（paired-only 或在线状态均走此判定）。 */
export function directAccessDecision(profile, liveState, { peerDeviceId, trustOf } = {}) {
  const base = announceDecisionFor(profile, liveState, { trustOf })
  if (!peerDeviceId) return { ...base, allowed: false, reason: base.reason ?? 'peer-missing' }
  if (base.reason === 'revoked') return { ...base, allowed: false }
  if (base.reason === 'offline' || base.reason === 'not-running' || base.reason === 'lease-expired') return { ...base, allowed: false }
  const trusted = trustOf ? safeTrust(trustOf, profile?.id, peerDeviceId) : null
  if (trusted === 'authorized') return { ...base, allowed: true, peerDeviceId, trust: 'authorized' }
  return { ...base, allowed: false, peerDeviceId, reason: 'pairing-pending-confirmation' }
}

/** 每个 profile 独立的配对/联系人存储。 */
export class IdentityPairingStore {
  /** opts: { rootDir, dataDir?, profilesDir?, profilePaths?, now?, onEvent? } */
  constructor(opts = {}) {
    this.rootDir = opts.rootDir ?? opts.store?.rootDir ?? opts.dataDir ?? '.'
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now()
    this.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null
    this.errors = []
  }

  _paths(profileId) {
    const base = join(this.rootDir, 'profile-data', profileId)
    return {
      pairingsFile: join(base, 'pairings.json'),
      contactsFile: join(base, 'contacts.json'),
      liveDir: liveStateDirFor(this.rootDir, profileId),
    }
  }

  _valid(profileId) { return typeof profileId === 'string' && PROFILE_ID_RE.test(profileId) }

  _read(file, fallback) {
    if (!existsSync(file)) return fallback
    try {
      const raw = readFileSync(file, 'utf8')
      const v = JSON.parse(raw)
      return isObj(v) ? v : fallback
    } catch (err) {
      this.errors.push({ file, reason: String(err?.message ?? err).slice(0, 160), at: isoAt(this.now()) })
      return fallback
    }
  }

  _atomicWrite(file, data) {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = file + '.tmp-' + process.pid + '-' + randomUUID().slice(0, 8)
    try {
      writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
      renameSync(tmp, file)
    } catch (err) {
      try { if (existsSync(tmp)) unlinkSync(tmp) } catch { /* best-effort cleanup */ }
      throw err
    }
  }

  _loadPairings(profileId) {
    const p = this._paths(profileId)
    const data = this._read(p.pairingsFile, { schemaVersion: SCHEMA_VERSION, profileId, requests: {}, trust: {} })
    return {
      schemaVersion: SCHEMA_VERSION,
      profileId,
      requests: isObj(data.requests) ? data.requests : {},
      trust: isObj(data.trust) ? data.trust : {},
    }
  }

  _savePairings(profileId, data) {
    this._atomicWrite(this._paths(profileId).pairingsFile, data)
  }

  contactsFileFor(profileId) {
    return this._valid(profileId) ? this._paths(profileId).contactsFile : null
  }

  pairingsFileFor(profileId) {
    return this._valid(profileId) ? this._paths(profileId).pairingsFile : null
  }

  /** 从存储读信任态。 */
  trustOf(profileId, deviceId) {
    if (!this._valid(profileId) || !deviceId) return null
    const data = this._loadPairings(profileId)
    return data.trust[String(deviceId)]?.trust ?? null
  }

  /** 读取某 profile 联系人簿（独立文件，按对端 deviceId；同名不同 profile 不串）。 */
  listContacts(profileId) {
    if (!this._valid(profileId)) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, { profileId }) }
    const data = this._read(this._paths(profileId).contactsFile, { schemaVersion: SCHEMA_VERSION, profileId, contacts: {} })
    return { ok: true, profileId, contacts: isObj(data.contacts) ? data.contacts : {} }
  }

  setContact(profileId, deviceId, patch = {}) {
    if (!this._valid(profileId) || !deviceId) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, { profileId, deviceId }) }
    const file = this._paths(profileId).contactsFile
    const data = this._read(file, { schemaVersion: SCHEMA_VERSION, profileId, contacts: {} })
    const contacts = { ...(isObj(data.contacts) ? data.contacts : {}) }
    const prev = isObj(contacts[String(deviceId)]) ? contacts[String(deviceId)] : {}
    contacts[String(deviceId)] = { ...prev, ...clone(patch), deviceId: String(deviceId), profileId, updatedAt: isoAt(this.now()) }
    this._atomicWrite(file, { schemaVersion: SCHEMA_VERSION, profileId, contacts })
    return { ok: true, profileId, deviceId: String(deviceId), contact: contacts[String(deviceId)] }
  }

  /** 陌生配对待确认请求：绑定 profileId/环境/目标身份；已有信任直接 approved，否则 pending 等用户确认。 */
  requestPairing({ profileId, environmentId, deviceId, displayName, targetIdentity, requestId } = {}) {
    if (!this._valid(profileId)) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'profileId 不合法', { profileId }) }
    if (typeof deviceId !== 'string' || !deviceId.trim()) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'deviceId 必填', { profileId }) }
    if (!environmentId) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'environmentId 必填', { profileId }) }
    if (!targetIdentity) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'targetIdentity 必填（目标身份绑定）', { profileId }) }
    const data = this._loadPairings(profileId)
    const existing = data.trust[String(deviceId)]
    if (existing?.trust === 'authorized') {
      return { ok: true, profileId, status: 'approved', requiresConfirmation: false, existingTrust: true, request: null }
    }
    const rid = typeof requestId === 'string' && requestId.trim()
      ? requestId.trim()
      : 'pair-' + profileId + '-' + randomUUID().slice(0, 8)
    const req = {
      requestId: rid,
      deviceId: String(deviceId),
      profileId,
      displayName: typeof displayName === 'string' ? displayName.slice(0, 40) : '',
      environmentId: String(environmentId),
      targetIdentity: clone(targetIdentity),
      status: 'pending',
      requiresConfirmation: true,
      createdAt: isoAt(this.now()),
      decidedAt: null,
    }
    const v = validatePairingRequest(req)
    if (!v.ok) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'pairing request invalid', { issues: v.issues }) }
    data.requests[rid] = req
    this._savePairings(profileId, data)
    this._emit('pairing/requested', req)
    return { ok: true, profileId, status: 'pending', requiresConfirmation: true, existingTrust: false, request: req, error: makeError(ERRORS.PAIRING_PENDING_CONFIRMATION, { requestId: rid, profileId }) }
  }

  listPending(profileId) {
    if (!this._valid(profileId)) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, { profileId }) }
    const data = this._loadPairings(profileId)
    const requests = Object.values(data.requests).filter((r) => r.status === 'pending' && r.profileId === profileId)
    return { ok: true, profileId, requests }
  }

  /** 用户确认/拒绝（approve|reject）；仅该 profile 的请求可被处理，同名身份不串。 */
  decide({ profileId, requestId, decision, decidedBy = 'user', environmentId } = {}) {
    if (!this._valid(profileId)) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, { profileId }) }
    if (!PAIRING_DECISIONS.includes(decision)) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'decision 必须为 approve|reject', { profileId, decision }) }
    const data = this._loadPairings(profileId)
    const req = data.requests[requestId]
    if (!req || req.profileId !== profileId) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'pairing request 不存在或不属于该身份', { profileId, requestId }) }
    if (req.status !== 'pending') return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'pairing request 已处理', { profileId, requestId, status: req.status }) }
    if (environmentId && req.environmentId !== environmentId) {
      return { ok: false, error: makeError(ERRORS.PROFILE_VISIBILITY_DENIED, '配对请求环境不匹配', { profileId, requestId, environmentId, requestEnvironmentId: req.environmentId }) }
    }
    const now = isoAt(this.now())
    if (decision === 'approve') {
      req.status = 'approved'
      req.decision = 'approve'
      req.decidedAt = now
      req.decidedBy = String(decidedBy)
      data.trust[req.deviceId] = {
        profileId,
        deviceId: req.deviceId,
        environmentId: req.environmentId,
        targetIdentity: clone(req.targetIdentity),
        trust: 'authorized',
        approvedAt: now,
        requestId,
      }
    } else {
      req.status = 'rejected'
      req.decision = 'reject'
      req.decidedAt = now
      req.decidedBy = String(decidedBy)
      data.trust[req.deviceId] = {
        profileId,
        deviceId: req.deviceId,
        environmentId: req.environmentId,
        trust: 'revoked',
        rejectedAt: now,
        requestId,
      }
    }
    data.requests[requestId] = req
    this._savePairings(profileId, data)
    return { ok: true, profileId, requestId, status: req.status, decision, trust: clone(data.trust[req.deviceId]), request: req }
  }

  /** 撤销已有信任（该 profile 专属）；撤销后公告/直连/在线服务都应按 revoked 停止。 */
  revokeTrust(profileId, deviceId) {
    if (!this._valid(profileId) || !deviceId) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, { profileId, deviceId }) }
    const data = this._loadPairings(profileId)
    const prev = data.trust[String(deviceId)]
    if (!prev) return { ok: false, error: makeError(ERRORS.PROFILE_NOT_FOUND, { profileId, deviceId: String(deviceId) }) }
    data.trust[String(deviceId)] = { ...prev, trust: 'revoked', revokedAt: isoAt(this.now()) }
    this._savePairings(profileId, data)
    return { ok: true, profileId, deviceId: String(deviceId), trust: 'revoked' }
  }

  /** 信任校验器（可传给 ActivationManager.setTrustChecker）：某 profile 身份被撤销返回 revoked。 */
  trustCheckerFor(profileId) {
    return (pid, deviceId) => {
      if (pid !== profileId) return null
      if (deviceId) return this.trustOf(profileId, deviceId)
      const data = this._loadPairings(profileId)
      const anyRevoked = Object.values(data.trust).some((t) => t?.trust === 'revoked') && Object.keys(data.trust).length > 0
      const anyAuthorized = Object.values(data.trust).some((t) => t?.trust === 'authorized')
      if (anyRevoked && !anyAuthorized) return 'revoked'
      return anyAuthorized ? 'authorized' : null
    }
  }

  _emit(type, payload) {
    try { if (this.onEvent) this.onEvent(type, { type, at: isoAt(this.now()), ...payload }) } catch { /* never break */ }
  }
}

export default IdentityPairingStore
