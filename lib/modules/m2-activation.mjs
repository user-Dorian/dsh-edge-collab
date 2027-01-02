// M2 在线状态管理器（阶段 A，v2.2 多身份并存）：多个 profile 可同时在线；同一 profile 单活租约
// 依据 specs/004-edge-agent-modules/architecture.md §12/§14/§16 + v2.2 §19/§20/§21
// 与 lib/contracts/ 冻结契约：
//   - 不同 profile 可同时在线（不互斥）；每个 profile 独立 online 开关、环境绑定、
//     可见范围 announceScope（bound-environment|lan-only|paired-only）、身份标签 identityLabel/role；
//   - 同一 profile 仍单活（租约 + epoch fencing 防双活/防脑裂）；
//   - 进入环境 enterEnvironment 只自动上线绑定该环境的 profile（autoOnlineOnEnvironmentEnter /
//     environment.defaultProfileId），其它 profile 保持原状态/离线由用户手动 setOnline。
// 存储：profiles/active.json = { schemaVersion:1, states:{[profileId]: OnlineState},
//   epochs:{[profileId]:n}, lastOnline:{[profileId]:iso}, environments:{[envId]: ActivationState(旧视图)} }。
// 纯 ESM：仅 node:fs/node:path + M0 契约；ProfileStore 依赖注入。

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  SCHEMA_VERSION, ANNOUNCE_SCOPES, ERRORS, makeError,
  validateOnlineState, validateOnlineStates, validateActivationState, validateLease, validateEventEnvelope,
} from '../contracts/index.mjs'
import { LiveStateStore } from './m2-live-state.mjs'

export const DEFAULT_LEASE_TTL_MS = 90_000
export const DEFAULT_HEARTBEAT_MS = 30_000

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)) }
function isoAt(ms) { return new Date(ms).toISOString() }
function msOf(v) { const t = Date.parse(String(v ?? '')); return Number.isFinite(t) ? t : null }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) }

export class ActivationManager {
  /** opts: { store: ProfileStore, activeFile?, leaseTtlMs?, now?, deviceId?, onEvent?, isNodeOnline?, autoRenewLocalLeases?, localRuntimeId? } */
  constructor(opts = {}) {
    if (!opts.store) throw new Error('ActivationManager requires a ProfileStore')
    this.store = opts.store
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now()
    this.leaseTtlMs = Number.isInteger(opts.leaseTtlMs) && opts.leaseTtlMs > 0 ? opts.leaseTtlMs : DEFAULT_LEASE_TTL_MS
    this.deviceId = typeof opts.deviceId === 'string' ? opts.deviceId : null
    this.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null
    this.isNodeOnline = typeof opts.isNodeOnline === 'function' ? opts.isNodeOnline : null
    this.activeFile = opts.activeFile
      ?? (this.store.profilesDir ? join(this.store.profilesDir, 'active.json') : join(this.store.rootDir ?? '.', 'active.json'))
    // 在线实况与持久配置分离：每 profile 独立 live/state.json（观测状态 + 权威租约）
    this.liveStore = opts.liveStore ?? new LiveStateStore({ rootDir: this.store.rootDir ?? '.', now: this.now })
    this.trustOf = typeof opts.trustOf === 'function' ? opts.trustOf : null
    this.currentEnvironmentId = typeof opts.currentEnvironmentId === 'function' ? opts.currentEnvironmentId : null
    this.errors = []
    // Ownership is acquired by this manager, never inferred from persisted leases.
    this._ownedLocalLeases = new Map()
    this._pendingLocalRestores = new Map()
    this._localHeartbeatTimer = null
    this.localRuntimeId = opts.localRuntimeId ?? (opts.autoRenewLocalLeases === true ? `local-${process.pid}-${randomUUID()}` : 'local')
    if (opts.autoRenewLocalLeases === true) this.startLocalHeartbeat()
  }

  startLocalHeartbeat() {
    if (this._localHeartbeatTimer) return
    const interval = Math.max(1, Math.min(DEFAULT_HEARTBEAT_MS, Math.floor(this.leaseTtlMs / 3)))
    this._localHeartbeatTimer = setInterval(() => this.renewOwnedLocalLeases(), interval)
    this._localHeartbeatTimer.unref?.()
  }

  stopLocalHeartbeat({ release = false } = {}) {
    if (this._localHeartbeatTimer) clearInterval(this._localHeartbeatTimer)
    this._localHeartbeatTimer = null
    if (release) this.releaseOwnedLocalLeases()
    this._ownedLocalLeases.clear()
    this._pendingLocalRestores.clear()
  }

  releaseOwnedLocalLeases() {
    const { states, legacyEnv, epochs, lastOnline } = this._loadFresh()
    const released = []
    for (const [profileId, owner] of this._ownedLocalLeases) {
      const current = states[profileId]
      if (!current || current.runtimeTarget !== 'local' || current.epoch !== owner.epoch || current.runtimeId !== owner.runtimeId) continue
      delete states[profileId]
      released.push(profileId)
      this._liveRecord(profileId, { observed: { status: 'offline', reason: 'not-running', blocker: null }, lease: null })
    }
    if (released.length) this._save(states, legacyEnv, epochs, lastOnline)
    this._ownedLocalLeases.clear()
    return { ok: true, released }
  }

  restoreLocalOnlineIntents() {
    const restored = []
    const failed = []
    for (const profile of (this.store.list().profiles ?? [])) {
      if (profile.online !== true || profile.runtime?.target === 'cloud-node') continue
      const environmentId = this.currentEnvironmentId ? this.currentEnvironmentId() : undefined
      const r = this.setOnline(profile.id, true, { environmentId })
      if (r.ok) restored.push(profile.id)
      else {
        failed.push({ profileId: profile.id, error: r.error })
        if (r.error?.code === ERRORS.LEASE_CONFLICT) {
          const current = this._loadFresh().states[profile.id]
          if (current?.runtimeTarget === 'local') this._pendingLocalRestores.set(profile.id, { epoch: current.epoch, runtimeId: current.runtimeId })
        }
      }
    }
    return { ok: failed.length === 0, restored, failed }
  }

  renewOwnedLocalLeases() {
    const results = this.retryPendingLocalRestores()
    for (const [profileId, owner] of this._ownedLocalLeases) {
      try {
        const got = this.store.get(profileId)
        const status = this.serviceStatus(profileId)
        // Revocation, environment changes, expiry and explicit offline all stop
        // renewal. Never acquire a replacement epoch automatically.
        if (!got.ok || got.profile.online !== true || got.profile.runtime?.target === 'cloud-node' || !status.serving) {
          this._ownedLocalLeases.delete(profileId)
          results.push({ profileId, ok: false, reason: status.reason ?? 'not-serving' })
          continue
        }
        const result = this.renew(profileId, owner.epoch, { runtimeId: owner.runtimeId })
        if (!result.ok) this._ownedLocalLeases.delete(profileId)
        results.push({ profileId, ...result })
      } catch (err) {
        this._recordError({ code: 'LOCAL_HEARTBEAT_FAILED', profileId, reason: String(err?.message ?? err) })
        results.push({ profileId, ok: false, reason: 'renew-failed' })
      }
    }
    return results
  }

  retryPendingLocalRestores() {
    const results = []
    for (const [profileId, previous] of this._pendingLocalRestores) {
      try {
        const got = this.store.get(profileId)
        let environmentId
        if (this.currentEnvironmentId) environmentId = this.currentEnvironmentId()
        const trust = this.trustOf ? this.trustOf(profileId) : got.profile?.identity?.trust
        if (!got.ok || got.profile.online !== true || got.profile.runtime?.target === 'cloud-node' || trust === 'revoked' || (environmentId !== undefined && environmentId !== null && environmentId !== got.profile.environmentId)) {
          this._pendingLocalRestores.delete(profileId)
          results.push({ profileId, ok: false, reason: 'restore-cancelled' })
          continue
        }
        const current = this._loadFresh().states[profileId]
        if (current) {
          // Wait only for the original owner; a replacement epoch cancels this
          // startup request rather than chasing successive owners indefinitely.
          if (current.epoch !== previous.epoch || current.runtimeId !== previous.runtimeId) this._pendingLocalRestores.delete(profileId)
          continue
        }
        this._pendingLocalRestores.delete(profileId)
        results.push({ profileId, ...this.setOnline(profileId, true, { environmentId }) })
      } catch (err) {
        this._pendingLocalRestores.delete(profileId)
        this._recordError({ code: 'LOCAL_RESTORE_FAILED', profileId, reason: String(err?.message ?? err) })
        results.push({ profileId, ok: false, reason: 'restore-failed' })
      }
    }
    return results
  }

  setTrustChecker(fn) { this.trustOf = typeof fn === 'function' ? fn : null }
  setEnvironmentProvider(fn) { this.currentEnvironmentId = typeof fn === 'function' ? fn : null }

  _liveGet(profileId) {
    try { return this.liveStore.get(profileId).state ?? null } catch { return null }
  }

  _liveRecord(profileId, payload) {
    try { this.liveStore.record(profileId, payload) } catch { /* live state never breaks control flow */ }
  }

  _emit(type, payload) {
    const at = isoAt(this.now())
    const flat = { ...(payload && typeof payload === 'object' ? payload : {}), type, at }
    try { if (this.onEvent && validateEventEnvelope(flat).ok) this.onEvent(type, flat) } catch { /* never break */ }
  }

  _recordError(entry) {
    this.errors.push({ ...entry, at: isoAt(this.now()) })
    if (this.errors.length > 100) this.errors.splice(0, this.errors.length - 100)
  }

  _atomicWrite(data) {
    mkdirSync(dirname(this.activeFile), { recursive: true })
    const tmp = this.activeFile + '.tmp-' + process.pid + '-' + randomUUID().slice(0, 8)
    try {
      writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
      renameSync(tmp, this.activeFile)
    } catch (err) {
      try { if (existsSync(tmp)) unlinkSync(tmp) } catch { /* best-effort */ }
      throw err
    }
  }

  _profileOrNull(profileId) {
    try {
      const got = this.store.get(profileId)
      return got.ok ? got.profile : null
    } catch { return null }
  }

  _emptyActivation(environmentId, epoch = 0) {
    return { environmentId, activeProfileId: null, epoch, runtimeId: null, heldSince: null, leaseExpiresAt: null }
  }

  _announceOf(profile) {
    return ANNOUNCE_SCOPES.includes(profile?.announceScope) ? profile.announceScope : 'bound-environment'
  }

  _runtimeTargetOf(profile) {
    return profile?.runtime?.target === 'cloud-node' ? 'cloud-node' : 'local'
  }

  /** 读取 active.json：states（OnlineState 真源）；旧版仅 environments（ActivationState）自动迁移。 */
  _load() {
    const empty = { states: {}, legacyEnv: {}, epochs: {}, lastOnline: {} }
    if (!existsSync(this.activeFile)) return empty
    let raw
    try { raw = readFileSync(this.activeFile, 'utf8') } catch (err) {
      this._recordError({ file: this.activeFile, reason: String(err?.message ?? err).slice(0, 200), code: ERRORS.PROFILE_INVALID })
      return { ...empty, error: true }
    }
    let parsed
    try { parsed = JSON.parse(raw) } catch (err) {
      this._recordError({ file: this.activeFile, reason: 'invalid JSON: ' + String(err?.message ?? err).slice(0, 160), code: ERRORS.PROFILE_INVALID })
      return { ...empty, error: true }
    }
    const epochs = {}
    if (isObj(parsed?.epochs)) {
      for (const [pid, ep] of Object.entries(parsed.epochs)) if (Number.isInteger(ep) && ep >= 0) epochs[pid] = ep
    }
    const lastOnline = {}
    if (isObj(parsed?.lastOnline)) {
      for (const [pid, at] of Object.entries(parsed.lastOnline)) if (typeof at === 'string') lastOnline[pid] = at
    }
    const rawEnvs = isObj(parsed?.environments) ? parsed.environments : {}
    const legacyEnv = {}
    for (const [envId, st] of Object.entries(rawEnvs)) {
      const res = validateActivationState(st)
      if (!res.ok || st.environmentId !== envId) {
        this._recordError({ file: this.activeFile, environmentId: envId, reason: 'invalid ActivationState in active.json (environments)', code: ERRORS.PROFILE_INVALID })
        continue
      }
      legacyEnv[envId] = st
    }
    const states = {}
    if (isObj(parsed?.states)) {
      // v2.2：states 为真源（OnlineState）
      for (const [profileId, st] of Object.entries(parsed.states)) {
        const res = validateOnlineState(st)
        if (!res.ok || st.profileId !== profileId) {
          this._recordError({ file: this.activeFile, profileId, reason: 'invalid OnlineState in active.json: ' + res.issues.map((x) => x.path + ':' + x.message).join(';'), code: ERRORS.PROFILE_INVALID })
          continue
        }
        if (st.online !== true) continue
        const prof = this._profileOrNull(profileId)
        if (prof && st.environmentId && prof.environmentId !== st.environmentId) continue
        states[profileId] = st
        epochs[profileId] = Math.max(epochs[profileId] ?? 0, st.epoch ?? 0)
      }
      return { states, legacyEnv, epochs, lastOnline }
    }
    // 旧格式迁移：environments 里 active 的 profile → OnlineState（按 profile 真实环境校正、profile 去重）
    for (const [envId, st] of Object.entries(legacyEnv)) {
      const pid = st.activeProfileId
      if (!pid || states[pid]) continue
      const prof = this._profileOrNull(pid)
      if (!prof || prof.environmentId !== envId) continue
      const now = isoAt(this.now())
      const migrated = {
        profileId: pid,
        online: true,
        announceScope: this._announceOf(prof),
        environmentId: envId,
        runtimeTarget: this._runtimeTargetOf(prof),
        nodeId: prof.runtime?.nodeId ?? null,
        runtimeId: st.runtimeId,
        epoch: st.epoch,
        heldSince: st.heldSince,
        leaseExpiresAt: st.leaseExpiresAt,
        lastOnlineAt: st.heldSince ?? now,
        reason: null,
      }
      if (!validateOnlineState(migrated).ok) continue
      states[pid] = migrated
      epochs[pid] = Math.max(epochs[pid] ?? 0, st.epoch ?? 0)
    }
    return { states, legacyEnv, epochs, lastOnline, migrated: true }
  }

  /** 过期租约自动下线（states 删除，epoch 保留，lastOnline 记录）。 */
  _expireStates(states, lastOnline) {
    const now = this.now()
    const expired = []
    for (const [profileId, st] of Object.entries(states)) {
      const exp = msOf(st.leaseExpiresAt)
      if (exp !== null && exp <= now) {
        expired.push({ profileId, environmentId: st.environmentId, epoch: st.epoch, expiredAt: st.leaseExpiresAt })
        lastOnline[profileId] = st.heldSince ?? st.leaseExpiresAt ?? isoAt(now)
        delete states[profileId]
      }
    }
    return expired
  }

  /** 兼容旧读端：同环境主身份视图（同环境只写一个主身份；其余在线身份仍在 states）。 */
  _deriveEnvironments(states, prevEnvs = {}) {
    const envIds = new Set(Object.keys(prevEnvs))
    for (const st of Object.values(states)) if (st.environmentId) envIds.add(st.environmentId)
    const envs = {}
    for (const envId of envIds) {
      const prev = prevEnvs[envId]
      const online = Object.values(states).filter((s) => s.environmentId === envId)
      let primary = null
      if (prev?.activeProfileId && states[prev.activeProfileId]?.environmentId === envId) primary = states[prev.activeProfileId]
      else if (online.length) primary = online.sort((a, b) => String(a.profileId).localeCompare(String(b.profileId)))[0]
      if (primary) {
        envs[envId] = {
          environmentId: envId, activeProfileId: primary.profileId, epoch: primary.epoch ?? 0,
          runtimeId: primary.runtimeId ?? null, heldSince: primary.heldSince ?? null, leaseExpiresAt: primary.leaseExpiresAt ?? null,
        }
      } else {
        const maxEpoch = Math.max(prev?.epoch ?? 0, ...online.map((s) => s.epoch ?? 0), 0)
        envs[envId] = this._emptyActivation(envId, maxEpoch)
      }
    }
    return envs
  }

  _save(states, prevEnvs = {}, epochs = {}, lastOnline = {}) {
    const envs = this._deriveEnvironments(states, prevEnvs)
    this._atomicWrite({ schemaVersion: SCHEMA_VERSION, environments: envs, states, epochs, lastOnline })
    // 在线实况同步到每 profile 独立 live/state.json（原子写；不改 profile 配置）
    for (const st of Object.values(states)) {
      this._liveRecord(st.profileId, {
        observed: { status: 'online', reason: null, blocker: null },
        lease: {
          epoch: st.epoch, holderRuntimeId: st.runtimeId,
          heldSince: st.heldSince, leaseExpiresAt: st.leaseExpiresAt,
        },
      })
    }
    return envs
  }

  _loadFresh() {
    const { states, legacyEnv, epochs, lastOnline, error } = this._load()
    const expired = this._expireStates(states, lastOnline)
    if (expired.length) {
      this._save(states, legacyEnv, epochs, lastOnline)
      for (const e of expired) {
        const prof = this._profileOrNull(e.profileId)
        this._liveRecord(e.profileId, {
          observed: { status: 'offline', reason: 'lease-expired', blocker: { code: ERRORS.PROFILE_OFFLINE, reason: 'lease-expired' } },
          lease: null,
        })
        const offline = this._offlineState(e.profileId, prof, 'lease-expired', epochs, lastOnline)
        this._emit('profile/online-changed', offline)
      }
    }
    return { states, legacyEnv, epochs, lastOnline, expired, error: Boolean(error) }
  }

  _offlineState(profileId, profile, reason, epochs, lastOnline, runtimeId = null) {
    const st = {
      profileId,
      online: false,
      announceScope: this._announceOf(profile),
      environmentId: profile?.environmentId ?? null,
      runtimeTarget: this._runtimeTargetOf(profile),
      nodeId: profile?.runtime?.nodeId ?? null,
      runtimeId,
      epoch: epochs[profileId] ?? 0,
      heldSince: null,
      leaseExpiresAt: null,
      lastOnlineAt: lastOnline[profileId] ?? profile?.lastActiveAt ?? null,
      reason: reason ?? null,
    }
    return validateOnlineState(st).ok ? st : { ...st, environmentId: null, nodeId: null, runtimeId: null, lastOnlineAt: null, reason: 'invalid-profile' }
  }

  _activationView(st) {
    if (!st) return null
    return { environmentId: st.environmentId, activeProfileId: st.profileId, epoch: st.epoch ?? 0, runtimeId: st.runtimeId ?? null, heldSince: st.heldSince ?? null, leaseExpiresAt: st.leaseExpiresAt ?? null }
  }

  /** RPC profile.onlineStates：全部（或按环境/身份过滤）OnlineState 列表（在线真状态 + 离线意图）。 */
  onlineStates({ environmentId, profileId } = {}) {
    const { states, epochs, lastOnline } = this._loadFresh()
    let profiles = this.store.list({ environmentId }).profiles ?? []
    if (profileId) {
      const got = this.store.get(profileId)
      profiles = got.ok ? [got.profile] : []
    }
    const list = profiles.map((p) => {
      if (states[p.id]) return states[p.id]
      const live = this._liveGet(p.id)
      const liveReason = live?.observed?.status === 'offline' && live?.observed?.reason && live.observed.reason !== 'offline'
        ? live.observed.reason : 'offline'
      return this._offlineState(p.id, p, liveReason, epochs, lastOnline)
    })
    const v = validateOnlineStates(list)
    return { ok: v.ok, states: list, issues: v.issues, errors: [...this.errors] }
  }

  /** 更新 profile 字段（revision 匹配；失败返回统一错误体）。 */
  _updateProfile(profile, patch) {
    return this.store.update(profile.id, patch, profile.revision)
  }

  /** RPC profile.setOnline：开/关某 identity 在线（多身份并存；同身份单活租约/epoch）。 */
  setOnline(profileId, online, { announceScope, nodeId, runtimeId, leaseTtlMs, environmentId } = {}) {
    if (typeof online !== 'boolean') {
      return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'online must be boolean', { profileId }) }
    }
    const got = this.store.get(profileId)
    if (!got.ok) return got
    let profile = got.profile
    const envId = profile.environmentId
    if (!this.store.getEnvironment(envId)) {
      return { ok: false, error: makeError(ERRORS.ENVIRONMENT_NOT_FOUND, { environmentId: envId, profileId }) }
    }
    // 停服原因（撤销/环境不匹配）在开启在线前显式拒绝并记实况，不静默上线
    if (online === true) {
      if (environmentId !== undefined && environmentId !== envId) {
        const blocker = { code: ERRORS.PROFILE_OFFLINE, reason: 'environment-mismatch', environmentId, profileEnvironmentId: envId }
        this._liveRecord(profileId, { observed: { status: 'offline', reason: 'environment-mismatch', blocker }, lease: null })
        return { ok: false, error: makeError(ERRORS.PROFILE_OFFLINE, '当前网络环境与该身份绑定环境不匹配，已停止对外服务', { profileId, reason: 'environment-mismatch', ...blocker }) }
      }
      let trust = null
      try { if (this.trustOf) trust = this.trustOf(profileId) } catch { trust = null }
      if (trust === 'revoked') {
        const blocker = { code: ERRORS.PERMISSION_DENIED, reason: 'revoked' }
        this._liveRecord(profileId, { observed: { status: 'offline', reason: 'revoked', blocker }, lease: null })
        return { ok: false, error: makeError(ERRORS.PERMISSION_DENIED, '该对外身份的信任已撤销，已停止对外服务', { profileId, reason: 'revoked', ...blocker }) }
      }
    }
    const now = this.now()
    const { states, legacyEnv, epochs, lastOnline } = this._loadFresh()

    if (online === false) {
      this._ownedLocalLeases.delete(profileId)
      this._pendingLocalRestores.delete(profileId)
      const prev = states[profileId]
      if (!prev) {
        const upd = profile.online ? this._updateProfile(profile, { online: false }) : null
        if (upd && !upd.ok) return upd
        return { ok: true, state: this._offlineState(profileId, upd?.profile ?? profile, 'offline', epochs, lastOnline), deactivated: false, alreadyOffline: true }
      }
      lastOnline[profileId] = prev.heldSince ?? isoAt(now)
      delete states[profileId]
      const upd = this._updateProfile(profile, { online: false })
      if (!upd.ok) return upd
      profile = upd.profile
      this._save(states, legacyEnv, epochs, lastOnline)
      this._liveRecord(profileId, { observed: { status: 'offline', reason: 'offline', blocker: null }, lease: null })
      const offline = this._offlineState(profileId, profile, 'offline', epochs, lastOnline)
      this._emit('profile/online-changed', offline)
      this._emit('profile/activated', this._activationView(prev))
      return { ok: true, state: offline, deactivated: true, previousProfileId: profileId, remainingOnline: Object.keys(states) }
    }

    // online === true：可见范围前置校验
    if (announceScope !== undefined) {
      if (!ANNOUNCE_SCOPES.includes(announceScope)) {
        return { ok: false, error: makeError(ERRORS.PROFILE_VISIBILITY_DENIED, 'announceScope 不合法', { profileId, announceScope }) }
      }
    }
    if (profile.runtime?.target === 'cloud-node') {
      if (nodeId !== undefined && (typeof nodeId !== 'string' || !nodeId.trim())) {
        return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'nodeId 不合法', { profileId }) }
      }
      const node = nodeId ?? profile.runtime?.nodeId
      if (!node || !String(node).trim()) return { ok: false, error: makeError(ERRORS.NODE_PAIRING_REQUIRED, { profileId, environmentId: envId }) }
      try {
        if (this.isNodeOnline && this.isNodeOnline(String(node)) === false) {
          this._liveRecord(profileId, { observed: { status: 'offline', reason: 'node-offline', blocker: { code: ERRORS.NODE_OFFLINE, reason: 'node-offline', nodeId: String(node) } }, lease: null })
          return { ok: false, error: makeError(ERRORS.NODE_OFFLINE, { profileId, nodeId: String(node), reason: 'node-offline' }) }
        }
      } catch { /* checker failure never silently allows? treat as offline */ return { ok: false, error: makeError(ERRORS.NODE_OFFLINE, { profileId, nodeId: String(node) }) } }
    }
    const prev = states[profileId]
    const holder = String(runtimeId ?? (profile.runtime?.target === 'cloud-node' ? (nodeId ?? profile.runtime?.nodeId) : this.localRuntimeId) ?? '').trim()
    if (!holder) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'runtimeId unavailable for profile', { profileId }) }
    if (prev && prev.runtimeId !== holder) {
      const exp = msOf(prev.leaseExpiresAt)
      if (exp !== null && exp > now) {
        return { ok: false, error: makeError(ERRORS.LEASE_CONFLICT, '同身份正在另一运行位置激活', { profileId, environmentId: envId, holderRuntimeId: prev.runtimeId, requestedRuntimeId: holder, leaseExpiresAt: prev.leaseExpiresAt }) }
      }
    }
    if (prev && prev.runtimeId === holder && prev.environmentId === envId) {
      // 已在线：幂等报错 PROFILE_ALREADY_ONLINE（调用方用 renew 续租）
      return { ok: false, error: makeError(ERRORS.PROFILE_ALREADY_ONLINE, { profileId, environmentId: envId, epoch: prev.epoch }) }
    }
    // 持久化 profile：online=true + 可选 announceScope/nodeId
    const patch = { online: true }
    if (announceScope !== undefined) patch.announceScope = announceScope
    if (nodeId !== undefined && profile.runtime?.target === 'cloud-node') patch.runtime = { ...profile.runtime, nodeId: String(nodeId).trim() }
    const upd = this._updateProfile(profile, patch)
    if (!upd.ok) return upd
    profile = upd.profile
    const ttl = Number.isInteger(leaseTtlMs) && leaseTtlMs > 0 ? leaseTtlMs : this.leaseTtlMs
    const epoch = Math.max(prev?.epoch ?? 0, epochs[profileId] ?? 0) + 1
    epochs[profileId] = epoch
    const state = {
      profileId,
      online: true,
      announceScope: this._announceOf(profile),
      environmentId: envId,
      runtimeTarget: this._runtimeTargetOf(profile),
      nodeId: profile.runtime?.nodeId ?? null,
      runtimeId: holder,
      epoch,
      heldSince: isoAt(now),
      leaseExpiresAt: isoAt(now + ttl),
      lastOnlineAt: isoAt(now),
      reason: null,
    }
    const v = validateOnlineState(state)
    if (!v.ok) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'invalid OnlineState', { issues: v.issues }) }
    states[profileId] = state
    this._save(states, legacyEnv, epochs, lastOnline)
    if (state.runtimeTarget === 'local') this._ownedLocalLeases.set(profileId, { epoch: state.epoch, runtimeId: state.runtimeId })
    this._pendingLocalRestores.delete(profileId)
    const othersOnline = Object.keys(states).filter((id) => id !== profileId)
    this._emit('profile/online-changed', state)
    this._emit('profile/activated', this._activationView(state))
    return { ok: true, state, online: true, renewed: false, othersOnline }
  }

  /** RPC profile.setVisibility：改 announceScope（在线时同步租约可见范围并广播 visibility-changed）。 */
  setVisibility(profileId, announceScope) {
    if (!ANNOUNCE_SCOPES.includes(announceScope)) {
      return { ok: false, error: makeError(ERRORS.PROFILE_VISIBILITY_DENIED, 'announceScope 不合法', { profileId, announceScope }) }
    }
    const got = this.store.get(profileId)
    if (!got.ok) return got
    const profile = got.profile
    if (profile.online === false && !this.isProfileActive(profileId)) {
      // 离线也允许预置可见范围
    }
    const upd = this._updateProfile(profile, { announceScope })
    if (!upd.ok) return upd
    const { states, legacyEnv, epochs, lastOnline } = this._loadFresh()
    let state = null
    if (states[profileId]) {
      state = { ...states[profileId], announceScope }
      states[profileId] = state
      this._save(states, legacyEnv, epochs, lastOnline)
      this._emit('profile/online-changed', state)
    } else {
      state = this._offlineState(profileId, upd.profile, 'offline', epochs, lastOnline)
    }
    this._emit('profile/visibility-changed', { profile: upd.profile })
    return { ok: true, profile: upd.profile, state }
  }

  /** RPC profile.enterEnvironment：进入环境只自动上线绑定该环境的 profile；不强制下线其它已在线身份。 */
  enterEnvironment(environmentId) {
    const env = this.store.getEnvironment(environmentId)
    if (!env) return { ok: false, error: makeError(ERRORS.ENVIRONMENT_NOT_FOUND, { environmentId }) }
    const profiles = this.store.list({ environmentId }).profiles ?? []
    const bound = profiles.filter((p) => p.autoOnlineOnEnvironmentEnter === true || p.id === env.defaultProfileId)
    const activated = []
    const failed = []
    const alreadyOnline = []
    for (const p of bound) {
      if (this.isProfileActive(p.id)) { alreadyOnline.push(p.id); continue }
      const r = this.setOnline(p.id, true, { announceScope: p.announceScope })
      if (r.ok) activated.push(p.id)
      else failed.push({ profileId: p.id, code: r.error?.code ?? 'failed', message: r.error?.message ?? String(r.error) })
    }
    const online = this.onlineStates({ environmentId })
    return { ok: true, activated, alreadyOnline, failed, states: online.states }
  }

  /** 兼容别名：对全部环境（或指定环境）执行 enterEnvironment，返回合并结果。 */
  activateDefaults({ environmentId } = {}) {
    const envs = this.store.listEnvironments().environments ?? []
    const target = environmentId ? envs.filter((e) => e.environmentId === environmentId) : envs
    const activated = []
    const skipped = []
    const failed = []
    for (const env of target) {
      const r = this.enterEnvironment(env.environmentId)
      if (!r.ok) { skipped.push({ environmentId: env.environmentId, reason: r.error?.code ?? 'failed' }); continue }
      activated.push(...r.activated)
      for (const id of r.alreadyOnline) skipped.push({ environmentId: env.environmentId, reason: 'already-online', profileId: id })
      for (const f of r.failed) failed.push({ environmentId: env.environmentId, ...f })
    }
    return { ok: true, activated, skipped, failed }
  }

  /** 兼容别名（旧 profile.activate）：等于 setOnline(true)；同 runtime 已在线时续租。 */
  activate(profileId, { runtimeId, leaseTtlMs } = {}) {
    const got = this.store.get(profileId)
    if (!got.ok) return got
    const profile = got.profile
    const holder = String(runtimeId ?? (profile.runtime?.target === 'cloud-node' ? profile.runtime?.nodeId : this.localRuntimeId) ?? '').trim()
    const { states, legacyEnv, epochs, lastOnline } = this._loadFresh()
    const prev = states[profileId]
    if (prev && prev.environmentId === profile.environmentId && prev.runtimeId === holder) {
      const ttl = Number.isInteger(leaseTtlMs) && leaseTtlMs > 0 ? leaseTtlMs : this.leaseTtlMs
      const renewed = { ...prev, heldSince: prev.heldSince ?? isoAt(this.now()), leaseExpiresAt: isoAt(this.now() + ttl), lastOnlineAt: isoAt(this.now()) }
      states[profileId] = renewed
      this._save(states, legacyEnv, epochs, lastOnline)
      return { ok: true, state: renewed, renewed: true, online: true, previousProfileId: null, othersOnline: Object.keys(states).filter((id) => id !== profileId) }
    }
    const r = this.setOnline(profileId, true, { runtimeId })
    if (!r.ok) return r
    return { ok: true, state: r.state, renewed: false, online: true, previousProfileId: null, previousOffline: null, othersOnline: r.othersOnline ?? [] }
  }

  /** 兼容别名（旧下线路）：给 profileId 只下线该身份，否则下线该环境全部在线身份。 */
  deactivate(environmentId, { profileId } = {}) {
    const { states } = this._loadFresh()
    const targets = profileId
      ? (states[profileId]?.environmentId === environmentId ? [profileId] : [])
      : Object.values(states).filter((s) => s.environmentId === environmentId).map((s) => s.profileId)
    const deactivated = []
    for (const pid of targets) {
      const r = this.setOnline(pid, false)
      if (r.ok) deactivated.push(pid)
    }
    const { states: after, legacyEnv, epochs, lastOnline } = this._loadFresh()
    const envs = this._deriveEnvironments(after, legacyEnv)
    const primary = envs[environmentId] ?? this._emptyActivation(environmentId, epochs[targets[0]] ?? 0)
    return { ok: true, state: primary, previousProfileId: deactivated[0] ?? null, deactivated, remainingOnline: Object.keys(after), lastOnline }
  }

  /** RPC profile.activationState（旧读端兼容）：由 OnlineState 映射为 ActivationState 视图。 */
  getActivationState({ environmentId, profileId } = {}) {
    const { states, legacyEnv, epochs, lastOnline } = this._loadFresh()
    if (profileId) {
      const st = states[profileId]
      if (st) return { ok: true, state: this._activationView(st), online: true, profiles: [], errors: [...this.errors] }
      const prof = this._profileOrNull(profileId)
      const offline = this._offlineState(profileId, prof, 'offline', epochs, lastOnline)
      return { ok: true, state: { environmentId: prof?.environmentId ?? '', activeProfileId: null, epoch: offline.epoch, runtimeId: null, heldSince: null, leaseExpiresAt: null }, online: false, profiles: [], errors: [...this.errors] }
    }
    const envs = this._deriveEnvironments(states, legacyEnv)
    if (environmentId) {
      const envOnline = Object.values(states).filter((s) => s.environmentId === environmentId)
      const primary = envs[environmentId] ?? this._emptyActivation(environmentId)
      return { ok: true, state: primary, active: primary.activeProfileId !== null, profiles: envOnline.map((s) => this._activationView(s)), onlineProfiles: envOnline.map((s) => s.profileId), errors: [...this.errors] }
    }
    const list = Object.values(states).map((s) => this._activationView(s))
    const online = this._onlineEntries(states)
    return { ok: true, states: list, activeStates: list, environments: Object.values(envs), online, errors: [...this.errors] }
  }

  /** 在线身份摘要（给 UI/M3：身份标签 identityLabel/role、可见范围 announceScope、环境、OnlineState）。 */
  _onlineEntries(states) {
    const out = []
    for (const st of Object.values(states)) {
      const prof = this._profileOrNull(st.profileId)
      out.push({
        profileId: st.profileId,
        environmentId: st.environmentId,
        displayName: prof?.displayName ?? null,
        identityLabel: prof?.identityLabel ?? '',
        role: prof?.role ?? null,
        announceScope: st.announceScope,
        visibility: { networkScope: st.announceScope },
        identity: prof?.identity ?? null,
        runtime: { target: st.runtimeTarget ?? this._runtimeTargetOf(prof), runtimeId: st.runtimeId },
        state: clone(st),
      })
    }
    return out
  }

  /** 停止对外服务：下线该身份并记录原因（revoked/environment-mismatch/...）；可保留在线意图只清租约。 */
  stopServing(profileId, reason = 'revoked', { clearIntent = true, blocker = null, runtimeId } = {}) {
    const got = this.store.get(profileId)
    if (!got.ok) return got
    let profile = got.profile
    const { states, legacyEnv, epochs, lastOnline } = this._loadFresh()
    const prev = states[profileId]
    if (runtimeId !== undefined && prev && String(prev.runtimeId) !== String(runtimeId)) {
      return { ok: false, error: makeError(ERRORS.LEASE_CONFLICT, { profileId, holderRuntimeId: prev.runtimeId, requestedRuntimeId: runtimeId }) }
    }
    if (prev) {
      lastOnline[profileId] = prev.heldSince ?? isoAt(this.now())
      delete states[profileId]
    }
    if (clearIntent && profile.online !== false) {
      const upd = this._updateProfile(profile, { online: false })
      if (!upd.ok) return upd
      profile = upd.profile
    }
    this._save(states, legacyEnv, epochs, lastOnline)
    const blk = blocker ?? { reason, code: reason === 'revoked' ? ERRORS.PERMISSION_DENIED : ERRORS.PROFILE_OFFLINE }
    this._liveRecord(profileId, { observed: { status: 'offline', reason, blocker: blk }, lease: null })
    const offline = this._offlineState(profileId, profile, reason, epochs, lastOnline)
    this._emit('profile/online-changed', offline)
    return { ok: true, stopped: Boolean(prev), profileId, reason, blocker: blk, state: offline, onlineIntent: profile.online === true }
  }

  /** 对外服务状态（意图 vs 实况分离）：是否可对外收发/被发现 + 停服原因（offline/lease-expired/revoked/environment-mismatch/node-offline/...）。 */
  serviceStatus(profileId, ctx = {}) {
    const got = this.store.get(profileId)
    if (!got.ok) {
      return { ok: true, profileId, onlineIntent: false, serving: false, reason: 'profile-not-found', blocker: null, observed: null, lease: null, lastObservedAt: null }
    }
    const profile = got.profile
    const onlineIntent = profile.online === true
    const envNow = ctx.environmentId !== undefined ? ctx.environmentId : (this.currentEnvironmentId ? this.currentEnvironmentId() : undefined)
    let trust = ctx.trust ?? null
    if (trust === null) {
      try { if (this.trustOf) trust = this.trustOf(profileId) } catch { trust = null }
    }
    if (trust === null && profile.identity?.trust) trust = profile.identity.trust
    // 先触发过期清理（会把 lease-expired 写入实况），再读实况
    const { states } = this._loadFresh()
    const live = this._liveGet(profileId) ?? { observed: { status: 'offline', lastObservedAt: null, reason: 'offline', blocker: null }, lease: null }
    const st = states[profileId] ?? null
    let reason = null
    let blocker = live.observed?.blocker ?? null
    let serving = false
    if (trust === 'revoked') {
      reason = 'revoked'; blocker = { code: ERRORS.PERMISSION_DENIED, reason: 'revoked' }
    } else if (envNow !== undefined && envNow !== null && envNow !== profile.environmentId) {
      reason = 'environment-mismatch'; blocker = { code: ERRORS.PROFILE_OFFLINE, reason: 'environment-mismatch', environmentId: envNow, profileEnvironmentId: profile.environmentId }
    } else if (!onlineIntent) {
      reason = live.observed?.reason && live.observed.reason !== 'online' ? live.observed.reason : 'offline'
      if (reason === 'not-running') reason = 'offline'
    } else if (!st) {
      reason = live.observed?.reason && !['online', 'offline'].includes(live.observed.reason) ? live.observed.reason : 'not-running'
    } else if (live.observed?.reason && ['revoked', 'environment-mismatch', 'network-not-allowed', 'node-offline', 'node-pairing-required', 'visibility-denied'].includes(live.observed.reason)) {
      reason = live.observed.reason
    } else {
      const exp = msOf(st.leaseExpiresAt)
      if (exp !== null && exp <= this.now()) { reason = 'lease-expired'; blocker = { code: ERRORS.PROFILE_OFFLINE, reason: 'lease-expired' } }
      else serving = true
    }
    return {
      ok: true, profileId, onlineIntent, serving, reason, blocker,
      observed: clone(live.observed), lease: clone(live.lease ?? null),
      lastObservedAt: live.observed?.lastObservedAt ?? null,
      state: st ? clone(st) : null,
    }
  }

  /** 续租：校验 profile/epoch/runtime；过期或 epoch 不匹配返回 STALE_EPOCH。 */
  renew(profileId, epoch, { runtimeId, leaseTtlMs } = {}) {
    const { states, legacyEnv, epochs, lastOnline } = this._loadFresh()
    const st = states[profileId]
    if (!st) return { ok: false, error: makeError(ERRORS.STALE_EPOCH, '该身份当前未激活', { profileId, epoch }) }
    if (st.epoch !== epoch) return { ok: false, error: makeError(ERRORS.STALE_EPOCH, { profileId, environmentId: st.environmentId, epoch, currentEpoch: st.epoch }) }
    if (runtimeId !== undefined && runtimeId !== null && String(runtimeId) !== String(st.runtimeId)) {
      return { ok: false, error: makeError(ERRORS.LEASE_CONFLICT, { profileId, environmentId: st.environmentId, holderRuntimeId: st.runtimeId, requestedRuntimeId: runtimeId }) }
    }
    const now = this.now()
    const ttl = Number.isInteger(leaseTtlMs) && leaseTtlMs > 0 ? leaseTtlMs : this.leaseTtlMs
    const next = { ...st, heldSince: st.heldSince ?? isoAt(now), leaseExpiresAt: isoAt(now + ttl), lastOnlineAt: isoAt(now) }
    states[profileId] = next
    this._save(states, legacyEnv, epochs, lastOnline)
    return { ok: true, state: next }
  }

  /** 单活围栏校验：调用方（收发/写入）带 epoch+runtimeId 证明自己仍是该 profile 当前激活者。 */
  checkFence(profileId, { epoch, runtimeId } = {}) {
    const { states } = this._loadFresh()
    const st = states[profileId]
    if (!st) return { ok: false, error: makeError(ERRORS.STALE_EPOCH, '该身份当前未激活', { profileId }) }
    if (epoch !== undefined && st.epoch !== epoch) {
      return { ok: false, error: makeError(ERRORS.STALE_EPOCH, { profileId, environmentId: st.environmentId, epoch, currentEpoch: st.epoch }) }
    }
    if (runtimeId !== undefined && runtimeId !== null && String(runtimeId) !== String(st.runtimeId)) {
      return { ok: false, error: makeError(ERRORS.LEASE_CONFLICT, { profileId, environmentId: st.environmentId, holderRuntimeId: st.runtimeId, requestedRuntimeId: runtimeId }) }
    }
    return { ok: true, state: st }
  }

  isProfileActive(profileId) {
    const { states } = this._loadFresh()
    return Boolean(states[profileId])
  }

  /** 当前所有在线 profile 的租约（Lease 契约形状；多 profile 各自一条互不影响）。 */
  listLeases() {
    const { states } = this._load()
    const leases = []
    for (const st of Object.values(states)) {
      let deviceId = this.deviceId
      const prof = this._profileOrNull(st.profileId)
      if (prof?.identity?.deviceId) deviceId = prof.identity.deviceId
      const lease = {
        environmentId: st.environmentId,
        profileId: st.profileId,
        deviceId: deviceId || 'local',
        epoch: st.epoch,
        holderRuntimeId: st.runtimeId,
        expiresAt: st.leaseExpiresAt,
        renewedAt: st.heldSince ?? st.leaseExpiresAt,
      }
      const res = validateLease(lease)
      if (res.ok) leases.push(lease)
      else this._recordError({ file: this.activeFile, reason: 'lease shape invalid: ' + res.issues.map((x) => x.path + ':' + x.message).join(';'), code: ERRORS.PROFILE_INVALID })
    }
    return { ok: true, leases, errors: [...this.errors] }
  }
}

export default ActivationManager

