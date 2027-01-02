// M2 在线实况存储（阶段 A 收口，runtime-coexistence §2/§5）：
// 与持久配置（ProfileStore：profile 配置/revision/online 意图）分离。
// 每个 profile 独立目录 `<root>/profile-data/<profileId>/live/state.json`，原子写、互不串数据。
// 内容：运行端观测状态 observed{status,lastObservedAt,reason,blocker} + 权威租约 lease{epoch,holderRuntimeId,heldSince,leaseExpiresAt}。
// 纯 ESM：仅 node:fs/node:path + M0 契约。

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { SCHEMA_VERSION, ERRORS } from '../contracts/index.mjs'

export const OBSERVED_STATUSES = Object.freeze(['online', 'offline', 'unknown'])
export const STOP_REASONS = Object.freeze([
  'offline', 'not-running', 'lease-expired', 'revoked', 'environment-mismatch',
  'network-not-allowed', 'node-offline', 'node-pairing-required', 'visibility-denied', 'profile-not-found',
])

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)) }
function isoAt(t) { return new Date(t).toISOString() }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) }

export function liveStateDirFor(rootDir, profileId) {
  return join(rootDir, 'profile-data', profileId, 'live')
}

/** 每个 profile 一份 live/state.json：观测状态与租约；不存用户意图（意图在 profile 配置）。 */
export class LiveStateStore {
  /** opts: { rootDir, liveDir?, now?, onEvent? } */
  constructor(opts = {}) {
    this.rootDir = opts.rootDir
      ?? opts.store?.rootDir
      ?? join(String(opts.dataDir ?? '.'), '')
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now()
    this.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null
    this.liveDirOverride = opts.liveDir ?? null
    this.errors = []
  }

  _dir(profileId) {
    if (this.liveDirOverride) return join(this.liveDirOverride, profileId)
    return liveStateDirFor(this.rootDir, profileId)
  }

  fileFor(profileId) {
    return join(this._dir(profileId), 'state.json')
  }

  _recordError(entry) {
    this.errors.push({ ...entry, at: isoAt(this.now()) })
    if (this.errors.length > 100) this.errors.splice(0, this.errors.length - 100)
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

  _blank(profileId, now) {
    return {
      schemaVersion: SCHEMA_VERSION,
      profileId,
      observed: { status: 'offline', lastObservedAt: null, reason: 'offline', blocker: null },
      lease: null,
      updatedAt: isoAt(now),
    }
  }

  _validProfileId(profileId) {
    return typeof profileId === 'string' && PROFILE_ID_RE.test(profileId)
  }

  get(profileId) {
    if (!this._validProfileId(profileId)) {
      return { ok: false, error: { code: ERRORS.PROFILE_INVALID, message: 'profileId 不合法', details: { profileId: String(profileId) } } }
    }
    const file = this.fileFor(profileId)
    if (!existsSync(file)) return { ok: true, state: this._blank(profileId, this.now()), source: 'default' }
    let raw
    try { raw = readFileSync(file, 'utf8') } catch (err) {
      this._recordError({ file, profileId, reason: String(err?.message ?? err).slice(0, 200) })
      return { ok: true, state: this._blank(profileId, this.now()), source: 'error', errors: [...this.errors] }
    }
    let parsed
    try { parsed = JSON.parse(raw) } catch (err) {
      this._recordError({ file, profileId, reason: 'invalid JSON: ' + String(err?.message ?? err).slice(0, 160) })
      return { ok: true, state: this._blank(profileId, this.now()), source: 'error', errors: [...this.errors] }
    }
    if (!isObj(parsed) || parsed.profileId !== profileId || !isObj(parsed.observed)) {
      this._recordError({ file, profileId, reason: 'invalid live state shape' })
      return { ok: true, state: this._blank(profileId, this.now()), source: 'error', errors: [...this.errors] }
    }
    return { ok: true, state: parsed, source: 'store' }
  }

  /** 写观测状态（不改租约）。 */
  setObserved(profileId, observed = {}) {
    if (!this._validProfileId(profileId)) {
      return { ok: false, error: { code: ERRORS.PROFILE_INVALID, message: 'profileId 不合法', details: { profileId: String(profileId) } } }
    }
    const cur = this.get(profileId).state
    const now = isoAt(this.now())
    const prevObs = isObj(cur.observed) ? cur.observed : {}
    const status = OBSERVED_STATUSES.includes(observed.status) ? observed.status : prevObs.status ?? 'unknown'
    const nextObs = {
      status,
      lastObservedAt: observed.at !== undefined ? observed.at : now,
      reason: observed.reason !== undefined ? (observed.reason ?? null) : (prevObs.reason ?? null),
      blocker: observed.blocker !== undefined ? (observed.blocker ? clone(observed.blocker) : null) : (prevObs.blocker ?? null),
    }
    const next = { ...cur, profileId, observed: nextObs, updatedAt: now }
    this._atomicWrite(this.fileFor(profileId), next)
    this._emit(profileId, next)
    return { ok: true, state: next }
  }

  /** 写权威租约（null=释放）。 */
  setLease(profileId, lease) {
    if (!this._validProfileId(profileId)) {
      return { ok: false, error: { code: ERRORS.PROFILE_INVALID, message: 'profileId 不合法', details: { profileId: String(profileId) } } }
    }
    const cur = this.get(profileId).state
    const now = isoAt(this.now())
    const nextLease = lease ? {
      epoch: Number.isInteger(lease.epoch) ? lease.epoch : 0,
      holderRuntimeId: lease.holderRuntimeId ?? lease.runtimeId ?? null,
      heldSince: lease.heldSince ?? now,
      leaseExpiresAt: lease.leaseExpiresAt ?? null,
    } : null
    const next = { ...cur, profileId, lease: nextLease, updatedAt: now }
    this._atomicWrite(this.fileFor(profileId), next)
    this._emit(profileId, next)
    return { ok: true, state: next }
  }

  /** 一次性写观测 + 租约（上线/下线/过期/停止服务）。 */
  record(profileId, { observed, lease } = {}) {
    const base = this.get(profileId)
    if (!base.ok) return base
    const cur = base.state
    const now = isoAt(this.now())
    const prevObs = isObj(cur.observed) ? cur.observed : {}
    const nextObs = observed ? {
      status: OBSERVED_STATUSES.includes(observed.status) ? observed.status : (prevObs.status ?? 'unknown'),
      lastObservedAt: observed.at !== undefined ? observed.at : now,
      reason: observed.reason !== undefined ? (observed.reason ?? null) : (prevObs.reason ?? null),
      blocker: observed.blocker !== undefined ? (observed.blocker ? clone(observed.blocker) : null) : (prevObs.blocker ?? null),
    } : prevObs
    let nextLease = cur.lease ?? null
    if (lease !== undefined) {
      nextLease = lease ? {
        epoch: Number.isInteger(lease.epoch) ? lease.epoch : 0,
        holderRuntimeId: lease.holderRuntimeId ?? lease.runtimeId ?? null,
        heldSince: lease.heldSince ?? now,
        leaseExpiresAt: lease.leaseExpiresAt ?? null,
      } : null
    }
    const next = { ...cur, profileId, observed: nextObs, lease: nextLease, updatedAt: now }
    this._atomicWrite(this.fileFor(profileId), next)
    this._emit(profileId, next)
    return { ok: true, state: next }
  }

  /** 列多个 profile 的实况（缺文件返回 blank）。 */
  list(profileIds = []) {
    const states = []
    for (const id of profileIds) {
      const r = this.get(id)
      states.push(r.state)
    }
    return { ok: true, states, errors: [...this.errors] }
  }

  _emit(profileId, state) {
    try {
      if (this.onEvent) this.onEvent('profile/observed-changed', { profileId, live: clone(state) })
    } catch { /* listener errors never break store */ }
  }
}

export default LiveStateStore
