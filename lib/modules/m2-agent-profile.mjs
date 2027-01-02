// M2 Profile / Manifest 存储（阶段 A）：多身份 Profile + Environment
// 依据 specs/004-edge-agent-modules/architecture.md v2 §12/§14/§16 与 lib/contracts/ 冻结契约。
// 职责：ProfileManifest/AgentProfile 校验、revision、原子存储（profiles/<id>.json +
// environments.json）、0.2.25 现状默认迁移、resetToLegacy、损坏回退（记录错误不静默）。
// 非职责：不解析宿主能力（M1）；不装配 preset/围栏（M3）；不执行迁移（M5）；不实现 UI。
// 纯 ESM：仅 node:fs/node:path + M0 契约 + home-paths 只读。

import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { resolveDshRoot, resolveUserPath } from '../home-paths.mjs'
import {
  SCHEMA_VERSION, ERRORS, makeError, validateProfile, validateEnvironment,
  normalizeRuntimeTarget, ISSUE_CODES,
} from '../contracts/index.mjs'
import {
  DEFAULT_PROFILE_ID, DEFAULT_ENVIRONMENT_ID, legacyDefaults, normalizeProfileDraft,
  describeIssues, diffAgainstLegacy,
} from './m2-profile-defaults.mjs'

const PROFILE_KEYS = new Set([
  'schemaVersion', 'id', 'displayName', 'environmentId', 'role', 'runtime', 'instruction',
  'capabilities', 'toolPolicy', 'preset', 'model', 'identity', 'storage', 'a2a', 'workspaceRoot',
  'pinnedVersions', 'schedules', 'resourceCaps', 'audit', 'legacyBaseline',
  'identityLabel', 'online', 'announceScope', 'autoOnlineOnEnvironmentEnter',
  'lastActiveAt', 'revision', 'updatedAt',
])
export const VISIBILITY_SCOPES = Object.freeze(['bound-environment', 'lan-only', 'paired-only'])
const PATCH_FORBIDDEN = new Set(['id', 'schemaVersion', 'revision', 'updatedAt'])
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const ENV_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)) }
function iso(t) { return new Date(typeof t === 'function' ? t() : t).toISOString() }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) }

function semanticIssues(profile) {
  const issues = []
  if (typeof profile?.id === 'string' && !PROFILE_ID_RE.test(profile.id)) {
    issues.push({ path: 'id', code: ISSUE_CODES.INVALID_VALUE, message: 'id must match ' + PROFILE_ID_RE })
  }
  if (typeof profile?.environmentId === 'string' && !ENV_ID_RE.test(profile.environmentId)) {
    issues.push({ path: 'environmentId', code: ISSUE_CODES.INVALID_VALUE, message: 'environmentId must match ' + ENV_ID_RE })
  }
  const rt = profile?.runtime
  if (isObj(rt) && normalizeRuntimeTarget(rt.target) === 'cloud-node') {
    if (typeof rt.nodeId !== 'string' || !rt.nodeId.trim()) {
      issues.push({ path: 'runtime.nodeId', code: ISSUE_CODES.REQUIRED, message: 'runtime.nodeId is required when target is cloud-node' })
    }
  }
  if ('identityLabel' in (profile ?? {}) && profile.identityLabel !== undefined && profile.identityLabel !== null) {
    if (typeof profile.identityLabel !== 'string' || profile.identityLabel.length > 20) {
      issues.push({ path: 'identityLabel', code: ISSUE_CODES.INVALID_VALUE, message: 'identityLabel must be a string (<=20 chars)' })
    }
  }
  if ('online' in (profile ?? {}) && profile.online !== undefined && typeof profile.online !== 'boolean') {
    issues.push({ path: 'online', code: ISSUE_CODES.INVALID_TYPE, message: 'online must be boolean' })
  }
  if ('announceScope' in (profile ?? {}) && profile.announceScope !== undefined && !VISIBILITY_SCOPES.includes(profile.announceScope)) {
    issues.push({ path: 'announceScope', code: ISSUE_CODES.INVALID_ENUM, message: 'announceScope must be one of: ' + VISIBILITY_SCOPES.join('|') })
  }
  if ('autoOnlineOnEnvironmentEnter' in (profile ?? {}) && profile.autoOnlineOnEnvironmentEnter !== undefined && typeof profile.autoOnlineOnEnvironmentEnter !== 'boolean') {
    issues.push({ path: 'autoOnlineOnEnvironmentEnter', code: ISSUE_CODES.INVALID_TYPE, message: 'autoOnlineOnEnvironmentEnter must be boolean' })
  }
  return issues
}

export class ProfileStore {
  /** opts: { rootDir?, dataDir?, profilesDir?, environmentsFile?, now?, onEvent?,
   *          legacy?: {dshRoot, home, env, workspaceRoot, displayName, deviceId, environmentId, profileId} } */
  constructor(opts = {}) {
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now()
    this.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null
    const explicitBase = resolveUserPath(opts.rootDir, opts) ?? resolveUserPath(opts.dataDir, opts)
    const dshRoot = resolveDshRoot(opts)
    const rootDir = explicitBase ?? join(dshRoot, 'a2a-data')
    this.rootDir = rootDir
    this.profilesDir = resolveUserPath(opts.profilesDir, opts) ?? join(rootDir, 'profiles')
    this.environmentsFile = resolveUserPath(opts.environmentsFile, opts) ?? join(rootDir, 'environments.json')
    this.legacyOpts = {
      ...(opts.legacy ?? {}),
      ...(opts.home !== undefined ? { home: opts.home } : {}),
      ...(explicitBase ? { dshRoot: explicitBase, dataDir: explicitBase } : { dshRoot }),
    }
    if (opts.legacy?.workspaceRoot) this.legacyOpts.workspaceRoot = opts.legacy.workspaceRoot
    this.errors = []
    this._isActive = null
  }

  setActiveChecker(fn) { this._isActive = typeof fn === 'function' ? fn : null }

  _emit(type, payload) {
    try {
      if (this.onEvent) this.onEvent(type, { type, at: iso(this.now), ...payload })
    } catch { /* listener errors never break store */ }
  }

  _recordError(entry) {
    this.errors.push({ ...entry, at: iso(this.now) })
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

  _readJson(file) {
    let raw
    try { raw = readFileSync(file, 'utf8') } catch (err) {
      if (err?.code === 'ENOENT') return { missing: true }
      this._recordError({ file, reason: String(err?.message ?? err).slice(0, 200), code: ERRORS.PROFILE_INVALID })
      return { error: true }
    }
    try { return { value: JSON.parse(raw) } } catch (err) {
      this._recordError({ file, reason: 'invalid JSON: ' + String(err?.message ?? err).slice(0, 160), code: ERRORS.PROFILE_INVALID })
      return { error: true }
    }
  }

  _profileFile(profileId) { return join(this.profilesDir, profileId + '.json') }

  /** 按 profileId 隔离的数据根：`<rootDir>/profile-data/<profileId>/`。
   *  默认 profile 保留 0.2.25 旧单身份路径做兼容映射（legacyCompat=true），
   *  非默认 profile 全部落在各自目录，联系人簿/账本/收发/凭证/工作区互不共享。 */
  profileDataDir(profileId) {
    if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) return null
    return join(this.rootDir, 'profile-data', profileId)
  }

  storagePathsFor(profileId) {
    if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) return null
    const base = this.profileDataDir(profileId)
    const isolated = {
      profileId,
      root: base,
      legacyCompat: false,
      configFile: this._profileFile(profileId),
      liveDir: join(base, 'live'),
      workspaceDir: join(base, 'workspace'),
      contactsFile: join(base, 'contacts.json'),
      ledgerDir: join(base, 'ledger'),
      stateFile: join(base, 'ledger', 'state.json'),
      threadsFile: join(base, 'ledger', 'threads.json'),
      approvalsFile: join(base, 'ledger', 'approvals.json'),
      auditDir: join(base, 'ledger', 'audit'),
      inboxDir: join(base, 'inbox'),
      processedDir: join(base, 'inbox', '.processed'),
      sentDir: join(base, 'sent'),
      outboxDir: join(base, 'outbox'),
      credentialsDir: join(base, 'credentials'),
      identityFile: join(base, 'credentials', 'identity.json'),
      pairingsFile: join(base, 'pairings.json'),
    }
    if (profileId !== DEFAULT_PROFILE_ID) return isolated
    // 默认 profile：旧单身份数据归类为默认 profile 所有（只读映射，不改旧文件位置）。
    const root = this.rootDir
    return {
      ...isolated,
      legacyCompat: true,
      workspaceDir: join(root, 'a2a-workspace'),
      contactsFile: join(root, 'a2a-contacts.json'),
      ledgerDir: root,
      stateFile: join(root, 'a2a-state.json'),
      threadsFile: join(root, 'a2a-threads.json'),
      approvalsFile: join(root, 'a2a-approvals.json'),
      auditDir: root,
      inboxDir: join(root, 'inbox'),
      processedDir: join(root, 'inbox', '.processed'),
      sentDir: join(root, 'sent'),
      outboxDir: join(root, 'outbox'),
    }
  }

  /** 建该 profile 的隔离目录；默认 profile 写一份旧数据归属标记（幂等）。 */
  ensureProfileStorage(profileId) {
    const paths = this.storagePathsFor(profileId)
    if (!paths) return null
    mkdirSync(paths.root, { recursive: true })
    for (const dir of [paths.liveDir, paths.credentialsDir]) mkdirSync(dir, { recursive: true })
    if (paths.legacyCompat) {
      const marker = join(paths.root, 'legacy-ownership.json')
      if (!existsSync(marker)) {
        this._atomicWrite(marker, {
          schemaVersion: SCHEMA_VERSION,
          profileId,
          legacyCompat: true,
          legacyDataDir: this.rootDir,
          ownedPaths: {
            workspaceDir: paths.workspaceDir,
            contactsFile: paths.contactsFile,
            stateFile: paths.stateFile,
            threadsFile: paths.threadsFile,
            approvalsFile: paths.approvalsFile,
            inboxDir: paths.inboxDir,
            processedDir: paths.processedDir,
            sentDir: paths.sentDir,
            outboxDir: paths.outboxDir,
          },
          migratedAt: iso(this.now),
        })
      }
      return paths
    }
    for (const dir of [paths.workspaceDir, paths.ledgerDir, paths.auditDir, paths.inboxDir, paths.processedDir, paths.sentDir, paths.outboxDir]) {
      mkdirSync(dir, { recursive: true })
    }
    return paths
  }

  /** 更新/读取身份凭证引用（仅本机 profile 隔离路径；不读取密钥内容）。 */
  setIdentityKeyRef(profileId, keyRef) {
    const cur = this.get(profileId)
    if (!cur.ok) return cur
    if (typeof keyRef !== 'string' || !keyRef.trim()) {
      return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'keyRef 不合法', { profileId }) }
    }
    const identity = { ...(cur.profile.identity ?? {}), keyRef: keyRef.trim() }
    return this.update(profileId, { identity }, cur.profile.revision)
  }

  _loadEnvironmentsRaw() {
    const r = this._readJson(this.environmentsFile)
    if (r.missing) return { items: {}, missing: true }
    if (r.error) return { items: {}, error: true }
    const v = r.value
    const rawItems = isObj(v?.environments) ? v.environments : (Array.isArray(v) ? v : {})
    const items = {}
    for (const [key, env] of Object.entries(rawItems)) {
      const res = validateEnvironment(env)
      if (!res.ok) {
        this._recordError({ file: this.environmentsFile, environmentId: key, reason: describeIssues(res.issues), code: ERRORS.PROFILE_INVALID })
        continue
      }
      if (env.environmentId !== key) {
        this._recordError({ file: this.environmentsFile, environmentId: key, reason: 'environmentId does not match key', code: ERRORS.PROFILE_INVALID })
        continue
      }
      items[key] = env
    }
    return { items }
  }

  _writeEnvironments(items) {
    this._atomicWrite(this.environmentsFile, { schemaVersion: SCHEMA_VERSION, environments: items })
  }

  _loadProfilesRaw() {
    const profiles = {}
    const corrupt = []
    if (!existsSync(this.profilesDir)) return { profiles, corrupt }
    let names = []
    try { names = readdirSync(this.profilesDir) } catch (err) {
      this._recordError({ file: this.profilesDir, reason: String(err?.message ?? err).slice(0, 200), code: ERRORS.PROFILE_INVALID })
      return { profiles, corrupt: [this.profilesDir] }
    }
    for (const name of names) {
      if (!name.endsWith('.json') || name === 'active.json' || name.includes('.tmp-')) continue
      const file = join(this.profilesDir, name)
      const r = this._readJson(file)
      if (r.missing || r.error) { corrupt.push(file); continue }
      const res = validateProfile(r.value)
      if (!res.ok) {
        this._recordError({ file, profileId: r.value?.id ?? null, reason: describeIssues(res.issues), code: ERRORS.PROFILE_INVALID })
        corrupt.push(file)
        continue
      }
      const expectedFile = basename(this._profileFile(r.value.id))
      if (name !== expectedFile) {
        this._recordError({ file, profileId: r.value.id, reason: 'profile id does not match filename ' + expectedFile, code: ERRORS.PROFILE_INVALID })
        corrupt.push(file)
        continue
      }
      profiles[r.value.id] = r.value
    }
    return { profiles, corrupt }
  }

  _legacyProfile(profileId = DEFAULT_PROFILE_ID) {
    const p = legacyDefaults({ ...this.legacyOpts, profileId, now: this.now() }).profile
    // revision 与 legacy 基准无关的字段保持默认；写盘前校验
    return p
  }

  _validateFull(profile) {
    const res = validateProfile(profile)
    const issues = [...res.issues, ...semanticIssues(profile)]
    return { ok: issues.length === 0, issues }
  }

  /** 首次初始化：建目录、默认环境、默认 profile（幂等）。 */
  init() {
    mkdirSync(this.profilesDir, { recursive: true })
    const out = { ok: true, createdProfile: false, createdEnvironment: false, errors: [] }
    const envRaw = this._loadEnvironmentsRaw()
    const profilesRaw = this._loadProfilesRaw()
    const envs = { ...envRaw.items }
    if (Object.keys(envs).length === 0) {
      const def = legacyDefaults({ ...this.legacyOpts, now: this.now() })
      envs[def.environment.environmentId] = def.environment
      this._writeEnvironments(envs)
      out.createdEnvironment = true
    }
    if (Object.keys(profilesRaw.profiles).length === 0) {
      const def = legacyDefaults({ ...this.legacyOpts, profileId: DEFAULT_PROFILE_ID, now: this.now() }).profile
      const v = this._validateFull(def)
      if (!v.ok) {
        out.ok = false
        out.errors = v.issues
        return out
      }
      this._atomicWrite(this._profileFile(def.id), def)
      out.createdProfile = true
      out.profile = def
      this.ensureProfileStorage(def.id)
    }
    out.errors = [...this.errors]
    return out
  }

  /** 0.2.25 现状迁移默认 profile（幂等；已有默认 profile 不覆盖）。 */
  migrateLegacyDefault() {
    mkdirSync(this.profilesDir, { recursive: true })
    const envRaw = this._loadEnvironmentsRaw()
    const profilesRaw = this._loadProfilesRaw()
    const existing = profilesRaw.profiles[DEFAULT_PROFILE_ID]
    if (existing) return { ok: true, created: false, profile: existing, errors: [...this.errors] }
    const def = legacyDefaults({ ...this.legacyOpts, profileId: DEFAULT_PROFILE_ID, now: this.now() })
    const envs = { ...envRaw.items }
    if (!envs[def.environment.environmentId]) {
      envs[def.environment.environmentId] = def.environment
      this._writeEnvironments(envs)
    }
    const v = this._validateFull(def.profile)
    if (!v.ok) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, describeIssues(v.issues), { issues: v.issues }), errors: [...this.errors] }
    this._atomicWrite(this._profileFile(def.profile.id), def.profile)
    this._emit('profile/changed', { profile: def.profile, cause: 'legacy-migration' })
    return { ok: true, created: true, profile: def.profile, errors: [...this.errors] }
  }

  /** 校验（不写盘；RPC profile.validate）：M0 字段级 + 语义。返回 {ok, issues}。 */
  validate(profile) {
    return this._validateFull(profile)
  }

  list({ environmentId } = {}) {
    const { profiles, corrupt } = this._loadProfilesRaw()
    let rows = Object.values(profiles)
    if (environmentId) rows = rows.filter((p) => p.environmentId === environmentId)
    rows.sort((a, b) => String(a.id).localeCompare(String(b.id)))
    return { ok: true, profiles: rows, corrupt, errors: [...this.errors] }
  }

  getEnvironment(environmentId) {
    const { items } = this._loadEnvironmentsRaw()
    return items[environmentId] ?? null
  }

  get(profileId, { fallback = false } = {}) {
    if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) {
      return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'profileId 不合法', { profileId: String(profileId) }) }
    }
    const file = this._profileFile(profileId)
    if (!existsSync(file)) {
      if (fallback) {
        const def = this._legacyProfile(profileId)
        return { ok: true, profile: def, source: 'legacy-fallback', errors: [...this.errors] }
      }
      return { ok: false, error: makeError(ERRORS.PROFILE_NOT_FOUND, { profileId }) }
    }
    const r = this._readJson(file)
    if (r.missing || r.error) {
      if (fallback) {
        const def = this._legacyProfile(profileId)
        return { ok: true, profile: def, source: 'legacy-fallback', errors: [...this.errors] }
      }
      return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, '配置文件损坏，无法读取；可 resetToLegacy 恢复或使用 legacy 回退', { profileId, file, errors: [...this.errors].slice(-3) }) }
    }
    const v = this._validateFull(r.value)
    if (!v.ok) {
      this._recordError({ file, profileId, reason: describeIssues(v.issues), code: ERRORS.PROFILE_INVALID })
      if (fallback) {
        const def = this._legacyProfile(profileId)
        return { ok: true, profile: def, source: 'legacy-fallback', errors: [...this.errors] }
      }
      return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, describeIssues(v.issues), { profileId, issues: v.issues }) }
    }
    return { ok: true, profile: r.value, source: 'store' }
  }

  create(draft) {
    if (!isObj(draft)) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'profile must be an object', { issues: [{ path: '', code: ISSUE_CODES.INVALID_TYPE, message: 'profile must be an object' }] }) }
    const unknown = Object.keys(draft).filter((k) => !PROFILE_KEYS.has(k))
    if (unknown.length) {
      const issues = unknown.map((k) => ({ path: k, code: ISSUE_CODES.INVALID_VALUE, message: 'unknown field: ' + k }))
      return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, describeIssues(issues), { issues }) }
    }
    const profile = normalizeProfileDraft(draft, { ...this.legacyOpts, now: this.now() })
    profile.revision = 1
    if (profile.id !== DEFAULT_PROFILE_ID && PROFILE_ID_RE.test(String(profile.id))) {
      // 非默认 profile 独立凭证引用/存储路径（不共享旧单身份文件）
      const paths = this.storagePathsFor(profile.id)
      const identity = { ...(profile.identity ?? {}) }
      if (!(isObj(draft.identity) && typeof draft.identity.keyRef === 'string' && draft.identity.keyRef.trim())) {
        identity.keyRef = paths.identityFile + '#deviceId'
      }
      profile.identity = identity
      const storage = isObj(profile.storage) ? { ...profile.storage } : {}
      if (!(isObj(draft.storage) && typeof draft.storage.contactsFile === 'string')) storage.contactsFile = paths.contactsFile
      if (!(isObj(draft.storage) && typeof draft.storage.ledgerDir === 'string')) storage.ledgerDir = paths.ledgerDir
      if (!(isObj(draft.storage) && typeof draft.storage.profileDataDir === 'string')) storage.profileDataDir = paths.root
      profile.storage = storage
    }
    if (typeof profile.id !== 'string' || !PROFILE_ID_RE.test(profile.id)) {
      const issues = [{ path: 'id', code: ISSUE_CODES.INVALID_VALUE, message: 'id must match ' + PROFILE_ID_RE }]
      return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'profile.id 不合法', { issues }) }
    }
    const v = this._validateFull(profile)
    if (!v.ok) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, describeIssues(v.issues), { issues: v.issues }) }
    if (!this.getEnvironment(profile.environmentId)) {
      return { ok: false, error: makeError(ERRORS.ENVIRONMENT_NOT_FOUND, { environmentId: profile.environmentId }) }
    }
    if (existsSync(this._profileFile(profile.id))) {
      return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'profile 已存在：' + profile.id, { profileId: profile.id }) }
    }
    mkdirSync(this.profilesDir, { recursive: true })
    this._atomicWrite(this._profileFile(profile.id), profile)
    this.ensureProfileStorage(profile.id)
    this._emit('profile/changed', { profile, cause: 'create' })
    return { ok: true, profile, storagePaths: this.storagePathsFor(profile.id) }
  }

  update(profileId, patch, expectedRevision) {
    const cur = this.get(profileId)
    if (!cur.ok) return cur
    if (!Number.isInteger(expectedRevision)) {
      return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'expectedRevision must be an integer', { issues: [{ path: 'expectedRevision', code: ISSUE_CODES.INVALID_TYPE, message: 'expectedRevision must be an integer' }] }) }
    }
    if (cur.profile.revision !== expectedRevision) {
      return { ok: false, error: makeError(ERRORS.PROFILE_REVISION_CONFLICT, { profileId, expectedRevision, currentRevision: cur.profile.revision }) }
    }
    if (!isObj(patch)) {
      return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'patch must be an object', { issues: [{ path: 'patch', code: ISSUE_CODES.INVALID_TYPE, message: 'patch must be an object' }] }) }
    }
    const bad = []
    for (const k of Object.keys(patch)) {
      if (!PROFILE_KEYS.has(k) || PATCH_FORBIDDEN.has(k)) {
        bad.push({ path: k, code: ISSUE_CODES.INVALID_VALUE, message: (PATCH_FORBIDDEN.has(k) ? 'field is immutable: ' : 'unknown field: ') + k })
      }
    }
    if (bad.length) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, describeIssues(bad), { issues: bad }) }
    const next = clone(cur.profile)
    for (const [k, v] of Object.entries(patch)) next[k] = clone(v)
    // 归一化：cloud 别名、改名时身份显示名跟随（除非 patch 显式给 identity）
    if (isObj(next.runtime)) {
      const t = normalizeRuntimeTarget(next.runtime.target)
      if (t) next.runtime.target = t
    }
    if ('displayName' in patch && !('identity' in patch) && isObj(next.identity)) {
      next.identity.displayName = next.displayName
    }
    if ('identityLabel' in patch && typeof next.identityLabel === 'string') next.identityLabel = next.identityLabel.trim()
    next.revision = cur.profile.revision + 1
    next.updatedAt = iso(this.now)
    const v = this._validateFull(next)
    if (!v.ok) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, describeIssues(v.issues), { issues: v.issues }) }
    if (next.environmentId !== cur.profile.environmentId && !this.getEnvironment(next.environmentId)) {
      return { ok: false, error: makeError(ERRORS.ENVIRONMENT_NOT_FOUND, { environmentId: next.environmentId }) }
    }
    this._atomicWrite(this._profileFile(next.id), next)
    this._emit('profile/changed', { profile: next, cause: 'update', previousRevision: cur.profile.revision })
    return { ok: true, profile: next }
  }

  remove(profileId, { confirm } = {}) {
    if (confirm !== true) {
      return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, '删除 profile 需要两步确认（confirm=true）', { profileId }) }
    }
    const cur = this.get(profileId)
    if (!cur.ok) return cur
    let active = false
    try { active = Boolean(this._isActive?.(profileId)) } catch { active = false }
    if (active) return { ok: false, error: makeError(ERRORS.PROFILE_IN_USE, { profileId }) }
    try { rmSync(this._profileFile(profileId), { force: true }) } catch (err) {
      return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, '删除失败：' + String(err?.message ?? err).slice(0, 120), { profileId }) }
    }
    this._emit('profile/changed', { profileId, cause: 'remove' })
    return { ok: true, removed: true, profileId, previousRevision: cur.profile.revision }
  }

  /** 重置为 0.2.25 legacy 默认值（默认 profile 或指定 id）；不触碰 a2a-state.json/cfg。 */
  resetToLegacy(profileId = DEFAULT_PROFILE_ID) {
    if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) {
      return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'profileId 不合法', { profileId: String(profileId) }) }
    }
    const prev = existsSync(this._profileFile(profileId)) ? this.get(profileId) : null
    if (prev && !prev.ok) this._recordError({ file: this._profileFile(profileId), reason: 'corrupt profile replaced by resetToLegacy', code: ERRORS.PROFILE_INVALID })
    const def = legacyDefaults({ ...this.legacyOpts, profileId, now: this.now() })
    const envRaw = this._loadEnvironmentsRaw()
    const envs = { ...envRaw.items }
    if (!envs[def.environment.environmentId]) {
      envs[def.environment.environmentId] = def.environment
      this._writeEnvironments(envs)
    }
    def.profile.revision = (prev?.ok ? prev.profile.revision : 0) + 1
    const v = this._validateFull(def.profile)
    if (!v.ok) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, describeIssues(v.issues), { issues: v.issues }) }
    mkdirSync(this.profilesDir, { recursive: true })
    this._atomicWrite(this._profileFile(profileId), def.profile)
    this._emit('profile/changed', { profile: def.profile, cause: 'resetToLegacy' })
    return { ok: true, profile: def.profile, previousRevision: prev?.ok ? prev.profile.revision : null }
  }

  /** dry-run：当前默认 profile 与 legacy 默认值逐字段对比（写前自检）。 */
  dryRunLegacy(profileId = DEFAULT_PROFILE_ID) {
    const cur = this.get(profileId, { fallback: true })
    return diffAgainstLegacy(cur.profile, { ...this.legacyOpts, profileId, now: this.now() })
  }

  // ── Environment 管理 ──────────────────────────────────────────────────
  listEnvironments() {
    const { items, missing, error } = this._loadEnvironmentsRaw()
    const environments = Object.values(items)
    return { ok: true, environments, missing: Boolean(missing), error: Boolean(error), errors: [...this.errors] }
  }

  upsertEnvironment(env) {
    const res = validateEnvironment(env)
    if (!res.ok) return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, describeIssues(res.issues), { issues: res.issues }) }
    if (!ENV_ID_RE.test(env.environmentId)) {
      const issues = [{ path: 'environmentId', code: ISSUE_CODES.INVALID_VALUE, message: 'environmentId must match ' + ENV_ID_RE }]
      return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, 'environmentId 不合法', { issues }) }
    }
    const { items } = this._loadEnvironmentsRaw()
    const prev = items[env.environmentId]
    const next = { ...env, createdAt: prev?.createdAt ?? env.createdAt ?? iso(this.now) }
    items[env.environmentId] = next
    this._writeEnvironments(items)
    this._emit('environment/changed', { environment: next, cause: prev ? 'update' : 'create' })
    return { ok: true, environment: next }
  }

  removeEnvironment(environmentId) {
    const { items } = this._loadEnvironmentsRaw()
    if (!items[environmentId]) return { ok: false, error: makeError(ERRORS.ENVIRONMENT_NOT_FOUND, { environmentId }) }
    const { profiles } = this._loadProfilesRaw()
    const refs = Object.values(profiles).filter((p) => p.environmentId === environmentId).map((p) => p.id)
    if (refs.length) {
      return { ok: false, error: makeError(ERRORS.PROFILE_IN_USE, '环境仍有 profile 使用，不能删除', { environmentId, profiles: refs }) }
    }
    delete items[environmentId]
    this._writeEnvironments(items)
    this._emit('environment/changed', { environmentId, cause: 'remove' })
    return { ok: true, removed: true, environmentId }
  }
}

export { DEFAULT_PROFILE_ID, DEFAULT_ENVIRONMENT_ID, legacyDefaults, normalizeProfileDraft, describeIssues, diffAgainstLegacy }
export default ProfileStore
