// M3 会话→Profile 绑定（阶段 A 收口，runtime-coexistence §2.1/§2.2）：
//   - 创建/复用 edge 会话时绑定 profileId、profileRevision、runtimeInstanceId、epoch；
//   - 子会话（header.parentSession / parentSessionId）继承父绑定并带 parentSessionId、child=true；
//   - 运行时上下文/工具装配/围栏统一经 resolve() 取同一份解析结果（profile + descriptor + policy + digest）；
//   - 缺绑定（严格模式）/策略不可用/过期 revision → 拒绝（M0 错误码 SESSION_NOT_BOUND / POLICY_UNAVAILABLE / PROFILE_OFFLINE）；
//   - 兼容模式（A2A_PROFILE_RUNTIME !== '1'）：已归属 edge 的旧会话首次解析自动绑定默认 profile 并刷新 revision，
//     保持 0.2.25 单身份行为不变。
// 纯 ESM：node:fs/node:path/node:crypto + M0 契约；不读宿主内部文件。

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import {
  SCHEMA_VERSION, ERRORS, makeError, validateSessionBinding,
} from '../contracts/index.mjs'
import { DEFAULT_PROFILE_ID } from './m2-agent-profile.mjs'

const SESSION_ID_RE = /^[A-Za-z0-9._:@-]{1,160}$/

function isoAt(t) { return new Date(t).toISOString() }
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)) }

/** 父会话 id 候选：宿主 header 字段名在不同版本可能为 parentSession / parentSessionId。 */
export function parentSessionOfHeader(header) {
  if (!header || typeof header !== 'object') return null
  for (const k of ['parentSession', 'parentSessionId', 'parentSessionID', 'parentId']) {
    const v = header[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return null
}

/** 权限策略摘要（会话绑定记 digest；策略变化→digest 变化，便于观测/重建）。 */
export function policyDigestOf(profile, policy) {
  const stable = {
    profileId: profile?.id ?? null,
    revision: profile?.revision ?? null,
    allowTools: Array.isArray(policy?.allowTools) ? policy.allowTools.slice().sort() : [],
    readRoots: Array.isArray(policy?.readRoots) ? policy.readRoots.slice() : [],
    writeRoots: Array.isArray(policy?.writeRoots) ? policy.writeRoots.slice() : [],
    workspaceRoot: policy?.workspaceRoot ?? null,
    readOnly: policy?.readOnly === true,
  }
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 16)
}

function errResult(code, message, details) {
  return { ok: false, code, error: makeError(code, message, details ?? {}) }
}

export class SessionBindingStore {
  /**
   * opts: { rootDir, store, activation, registry, assembler, now?, onEvent?, file? }
   * store/activation/registry/assembler 可后置注入（懒初始化）。
   */
  constructor(opts = {}) {
    this.rootDir = opts.rootDir ?? opts.store?.rootDir ?? '.'
    this.store = opts.store ?? null
    this.activation = opts.activation ?? null
    this.registry = opts.registry ?? null
    this.assembler = opts.assembler ?? null
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now()
    this.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null
    this.file = opts.file ?? join(this.rootDir, 'profile-data', 'session-bindings.json')
    /** @type {Map<string, object>} sessionId → SessionBinding */
    this._bindings = new Map()
    this.errors = []
    this._load()
  }

  attach({ store, activation, registry, assembler } = {}) {
    if (store) this.store = store
    if (activation) this.activation = activation
    if (registry) this.registry = registry
    if (assembler) this.assembler = assembler
    return this
  }

  _atomicWrite(data) {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = this.file + '.tmp-' + process.pid + '-' + randomUUID().slice(0, 8)
    try {
      writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
      renameSync(tmp, this.file)
    } catch (err) {
      try { if (existsSync(tmp)) unlinkSync(tmp) } catch { /* best-effort cleanup */ }
      throw err
    }
  }

  _load() {
    if (!existsSync(this.file)) return
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'))
      const items = raw && raw.bindings && typeof raw.bindings === 'object' ? raw.bindings : {}
      for (const [sid, b] of Object.entries(items)) {
        if (!b || typeof b !== 'object') continue
        const v = validateSessionBinding(b)
        if (v.ok) this._bindings.set(String(sid), clone(b))
        else this._recordError({ sessionId: sid, reason: 'invalid saved binding', issues: v.issues })
      }
    } catch (err) {
      this._recordError({ reason: 'session-bindings.json unreadable: ' + String(err?.message ?? err).slice(0, 160) })
    }
  }

  _recordError(entry) {
    this.errors.push({ ...entry, at: isoAt(this.now()) })
    if (this.errors.length > 100) this.errors.splice(0, this.errors.length - 100)
  }

  _persist() {
    const bindings = {}
    for (const [sid, b] of this._bindings) bindings[sid] = b
    this._atomicWrite({ schemaVersion: SCHEMA_VERSION, bindings, updatedAt: isoAt(this.now()) })
  }

  _emit(sessionId, binding) {
    try {
      if (this.onEvent) this.onEvent('session/binding-changed', { sessionId, profileId: binding?.profileId ?? null, profileRevision: binding?.profileRevision ?? null, binding: binding ? clone(binding) : null })
    } catch { /* listener errors never break binding */ }
  }

  _profileOf(profileId) {
    if (!this.store) return null
    try {
      const got = this.store.get(profileId)
      return got?.ok ? got.profile : null
    } catch { return null }
  }

  _leaseOf(profileId) {
    if (!this.activation) return { runtimeId: 'local', epoch: 0 }
    try {
      const st = this.activation.onlineStates?.({ profileId })?.states?.[0] ?? null
      if (st && st.online === true) return { runtimeId: String(st.runtimeId ?? 'local'), epoch: Number.isInteger(st.epoch) ? st.epoch : 0 }
      const serial = this.activation._loadFresh?.()?.states?.[profileId] ?? null
      if (serial) return { runtimeId: String(serial.runtimeId ?? 'local'), epoch: Number.isInteger(serial.epoch) ? serial.epoch : 0 }
      const live = this.activation.liveStore?.get?.(profileId)?.state?.lease ?? null
      return { runtimeId: 'local', epoch: Number.isInteger(live?.epoch) ? live.epoch : 0 }
    } catch { return { runtimeId: 'local', epoch: 0 } }
  }

  _build(sessionId, profile, { parentSessionId = null, child = false } = {}) {
    const lease = this._leaseOf(profile.id)
    const policy = null // digest computed by caller after assemble; initial build uses profile-only digest
    const binding = {
      sessionId,
      profileId: profile.id,
      profileRevision: Number.isInteger(profile.revision) ? profile.revision : 0,
      runtimeInstanceId: lease.runtimeId || 'local',
      epoch: lease.epoch ?? 0,
      runtimeTarget: profile.runtime?.target === 'cloud-node' ? 'cloud-node' : 'local',
      parentSessionId: parentSessionId ?? null,
      policyDigest: policyDigestOf(profile, policy),
      boundAt: isoAt(this.now()),
      child: child === true,
    }
    return binding
  }

  /** 显式绑定/重绑：sessionId → profile（默认 profile 兼容）。 */
  bind(sessionId, opts = {}) {
    const sid = String(sessionId ?? '')
    if (!SESSION_ID_RE.test(sid)) return errResult(ERRORS.PROFILE_INVALID, 'sessionId 不合法', { sessionId: sid })
    const profileId = String(opts.profileId ?? DEFAULT_PROFILE_ID)
    const profile = this._profileOf(profileId)
    if (!profile) return errResult(ERRORS.POLICY_UNAVAILABLE, '会话绑定的对外身份不存在或不可用', { sessionId: sid, profileId })
    const binding = this._build(sid, profile, { parentSessionId: opts.parentSessionId ?? null, child: opts.child === true })
    const v = validateSessionBinding(binding)
    if (!v.ok) return errResult(ERRORS.PROFILE_INVALID, 'invalid session binding', { issues: v.issues })
    this._bindings.set(sid, binding)
    try { this._persist() } catch (err) { this._recordError({ sessionId: sid, reason: 'persist failed: ' + String(err?.message ?? err).slice(0, 140) }) }
    this._emit(sid, binding)
    return { ok: true, binding: clone(binding) }
  }

  get(sessionId) {
    const b = this._bindings.get(String(sessionId ?? ''))
    return b ? clone(b) : null
  }

  list() { return [...this._bindings.values()].map(clone) }

  unbind(sessionId) {
    const sid = String(sessionId ?? '')
    const had = this._bindings.delete(sid)
    if (had) {
      try { this._persist() } catch { /* best-effort */ }
      this._emit(sid, null)
    }
    return { ok: true, removed: had }
  }

  /** 父会话链回溯（防环，最多 16 层）。 */
  _resolveAncestor(sessionId, header, getHeader) {
    const seen = new Set([String(sessionId)])
    let sid = String(sessionId)
    let hdr = header
    for (let i = 0; i < 16; i++) {
      const parent = parentSessionOfHeader(hdr)
      if (!parent) return null
      const existing = this._bindings.get(parent)
      if (existing) return { parentSessionId: parent, binding: existing }
      if (seen.has(parent)) return null
      seen.add(parent)
      sid = parent
      hdr = typeof getHeader === 'function' ? (getHeader(parent) ?? null) : null
    }
    return null
  }

  _assemble(profile) {
    if (!this.assembler) return { ok: false, error: makeError(ERRORS.POLICY_UNAVAILABLE, 'runtime assembler unavailable', { profileId: profile.id }) }
    try {
      return this.assembler.assemble(profile, null, { registry: this.registry })
    } catch (err) {
      return { ok: false, error: makeError(ERRORS.POLICY_UNAVAILABLE, String(err?.message ?? err).slice(0, 160), { profileId: profile.id }) }
    }
  }

  /**
   * 统一解析：工具围栏/运行时上下文/会话绑定 RPC 用同一份结果。
   * opts: { strict?: boolean, header?, getHeader?, owned?: (sid)=>boolean }
   * 返回 { ok:true, binding, profile, descriptor, policy, policyDigest, refreshed? }
   * 或 { ok:false, code, error }（never throws）。
   */
  resolve(sessionId, header = null, opts = {}) {
    try {
      const sid = String(sessionId ?? '')
      if (!SESSION_ID_RE.test(sid)) return errResult(ERRORS.SESSION_NOT_BOUND, '会话缺少有效标识，未绑定对外身份', { sessionId: sid })
      const strict = opts.strict === true
      let binding = this._bindings.get(sid) ?? null
      let refreshed = false

      // 子会话继承：自己未绑定但父会话已绑定 → 继承父 profile/revision
      if (!binding) {
        const anc = this._resolveAncestor(sid, header, opts.getHeader)
        if (anc) {
          const profile = this._profileOf(anc.binding.profileId)
          if (!profile) return errResult(ERRORS.POLICY_UNAVAILABLE, '父会话绑定的对外身份不可用', { sessionId: sid, profileId: anc.binding.profileId })
          const child = this._build(sid, profile, { parentSessionId: anc.parentSessionId, child: true })
          const v = validateSessionBinding(child)
          if (!v.ok) return errResult(ERRORS.POLICY_UNAVAILABLE, '子会话绑定校验失败', { issues: v.issues })
          this._bindings.set(sid, child)
          try { this._persist() } catch { /* best-effort */ }
          this._emit(sid, child)
          binding = child
        }
      }

      // 仍缺绑定：兼容模式对 owned 旧会话隐式绑默认 profile；严格模式拒绝
      if (!binding) {
        const owned = typeof opts.owned === 'function' ? Boolean(opts.owned(sid)) : false
        if (strict || !owned) {
          return errResult(ERRORS.SESSION_NOT_BOUND, '会话尚未绑定对外身份，已拒绝该操作', { sessionId: sid, strict })
        }
        const r = this.bind(sid, { profileId: DEFAULT_PROFILE_ID })
        if (!r.ok) return r
        binding = r.binding
      }

      let profile = this._profileOf(binding.profileId)
      if (!profile) {
        return errResult(ERRORS.POLICY_UNAVAILABLE, '会话绑定的对外身份不存在或策略不可用', { sessionId: sid, profileId: binding.profileId })
      }

      if ((profile.runtime?.target ?? 'local') === 'cloud-node') {
        return errResult(ERRORS.POLICY_UNAVAILABLE, '该对外身份运行位置为云沙箱（阶段 B），本地运行时不接管', { sessionId: sid, profileId: profile.id, runtimeTarget: 'cloud-node' })
      }

      // 严格模式：身份必须处于可对外服务状态（下线/撤权/环境不匹配/租约过期即拒绝）。
      // 先于 revision 检查：下线/撤权本身会推进 revision，须报出具体停服原因。
      if (strict && this.activation?.serviceStatus) {
        const svc = this.activation.serviceStatus(profile.id, opts.serviceCtx ?? {})
        if (svc && svc.ok && svc.serving !== true) {
          return {
            ok: false,
            code: ERRORS.PROFILE_OFFLINE,
            error: makeError(ERRORS.PROFILE_OFFLINE, '该对外身份当前未上线或已停止服务', { sessionId: sid, profileId: profile.id, reason: svc.reason ?? 'offline' }),
            service: svc,
          }
        }
      }

      const currentRevision = Number.isInteger(profile.revision) ? profile.revision : 0
      if (binding.profileRevision !== currentRevision) {
        if (strict) {
          return errResult(ERRORS.POLICY_UNAVAILABLE, '会话绑定的身份配置已过期，需重新装配会话后才能继续', { sessionId: sid, profileId: profile.id, bindingRevision: binding.profileRevision, currentRevision, reason: 'stale_binding' })
        }
        // 非严格兼容模式：旧会话跟随当前配置（0.2.25 行为不变）
        binding = { ...binding, profileRevision: currentRevision }
        refreshed = true
      }

      const asm = this._assemble(profile)
      if (!asm?.ok || !asm.descriptor?.toolPolicy) {
        const e = asm?.error ?? makeError(ERRORS.POLICY_UNAVAILABLE, { sessionId: sid, profileId: profile.id })
        return { ok: false, code: e.code ?? ERRORS.POLICY_UNAVAILABLE, error: e }
      }
      const policy = asm.descriptor.toolPolicy
      const digest = policyDigestOf(profile, policy)
      const lease = this._leaseOf(profile.id)
      const nextBinding = {
        ...binding,
        runtimeTarget: 'local',
        policyDigest: digest,
      }
      if ((strict || refreshed) && lease.epoch !== binding.epoch) nextBinding.epoch = lease.epoch
      if (strict) nextBinding.runtimeInstanceId = lease.runtimeId || binding.runtimeInstanceId || 'local'
      const changed = refreshed || nextBinding.policyDigest !== binding.policyDigest || nextBinding.epoch !== binding.epoch || nextBinding.profileRevision !== binding.profileRevision
        || (strict && nextBinding.runtimeInstanceId !== binding.runtimeInstanceId)
      if (changed) {
        const v = validateSessionBinding(nextBinding)
        if (!v.ok) return errResult(ERRORS.POLICY_UNAVAILABLE, '会话绑定刷新校验失败', { issues: v.issues })
        this._bindings.set(sid, nextBinding)
        try { this._persist() } catch { /* best-effort */ }
        this._emit(sid, nextBinding)
        binding = nextBinding
      }
      return { ok: true, binding: clone(binding), profile, descriptor: asm.descriptor, policy, policyDigest: digest, refreshed: changed }
    } catch (err) {
      return errResult(ERRORS.POLICY_UNAVAILABLE, '会话绑定解析异常：' + String(err?.message ?? err).slice(0, 140), { sessionId: String(sessionId ?? '') })
    }
  }

  /** 重新装配会话绑定（配置变更后调用）：用当前 revision/epoch 重绑。 */
  refresh(sessionId, opts = {}) {
    const cur = this._bindings.get(String(sessionId ?? ''))
    const profileId = opts.profileId ?? cur?.profileId ?? DEFAULT_PROFILE_ID
    return this.bind(sessionId, { profileId, parentSessionId: cur?.parentSessionId ?? null, child: cur?.child === true })
  }
}

export default SessionBindingStore
