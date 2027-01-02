// M3 运行时装配（阶段 A 本地后端 + 云适配器占位）
// 依据 specs/004-edge-agent-modules/architecture.md §16 M3：
//   RuntimeAssembler 同一接口（assemble/status/evaluateCall/getDescriptor/clear/listDescriptors）；
//   本地后端按 profile manifest + resolved capabilities 生成 preset 定义、工具策略与边界上下文；
//   云后端（阶段 B 未实现）返回明确错误/离线状态，不伪装成功。
// 多 profile 并存：各 profile 独立装配（缓存按 profileId 隔离，不共享策略对象/工具结果）。
// 纯 ESM：依赖 M0 契约 + M1 resolveForProfile（经注入/端口）+ M2 defaults + M3 preset/policy。

import {
  SCHEMA_VERSION, ERRORS, makeError, validateProfile, validateRuntimeStatus, normalizeRuntimeTarget,
} from '../contracts/index.mjs'
import { resolveForProfile } from './m1-capability-registry.mjs'
import { legacyDefaults } from './m2-profile-defaults.mjs'
import {
  EDGE_PRESET_ID, modernDefinitionFor, legacyDefinitionFor, buildPresetContext,
  toolsOfDisabledRows, disabledRowIds,
} from './m3-preset-from-profile.mjs'
import {
  normalizeToolPolicy, evaluateToolPolicy, summarizeToolPolicy,
} from './m3-tool-policy.mjs'

function isoAt(now) {
  const t = typeof now === 'function' ? now() : (now ?? Date.now())
  return new Date(t).toISOString()
}

function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) }
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)) }

function normalizeAssembleInput(profileOrInput, resolvedMaybe, optsMaybe) {
  if (isPlainObject(profileOrInput) && profileOrInput.profile && typeof profileOrInput.profile === 'object') {
    return { ...profileOrInput }
  }
  return { profile: profileOrInput, resolved: resolvedMaybe, ...(isPlainObject(optsMaybe) ? optsMaybe : {}) }
}

function targetOf(profile) {
  return normalizeRuntimeTarget(profile?.runtime?.target ?? 'local') ?? 'local'
}

function buildPolicy(profile, resolved, legacyOpts) {
  const policy = normalizeToolPolicy(profile, resolved, { legacyOpts })
  const disabledTools = toolsOfDisabledRows(profile)
  if (disabledTools.size) policy.allowTools = policy.allowTools.filter((t) => !disabledTools.has(t))
  return policy
}

/** 本地运行时后端：按 profile 独立装配 preset + 工具策略 + 边界上下文。 */
export class LocalRuntimeBackend {
  constructor(opts = {}) {
    this.legacyOpts = opts.legacyOpts ?? opts.legacy ?? {}
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now()
    this.hostGen = opts.hostGen === 'legacy' ? 'legacy' : 'modern'
    this._descriptors = new Map()
  }

  /** assemble({ profile, resolved?, entries? | registry?, hostGen? })
   *  entries/registry 端口注入 M1 解析结果；resolved 直接给出则不再扫描。 */
  assemble(profileOrInput, resolvedMaybe, optsMaybe) {
    const input = normalizeAssembleInput(profileOrInput, resolvedMaybe, optsMaybe)
    const profile = input.profile
    const pv = validateProfile(profile)
    if (!pv.ok) {
      return { ok: false, error: makeError(ERRORS.PROFILE_INVALID, { issues: pv.issues }), errors: [makeError(ERRORS.PROFILE_INVALID, { issues: pv.issues })] }
    }
    const target = targetOf(profile)
    if (target !== 'local') {
      return {
        ok: false,
        error: makeError(ERRORS.NODE_OFFLINE, '该对外身份配置为云沙箱运行位置（阶段 B），本地运行时不接管', { profileId: profile.id, target }, false),
      }
    }
    let resolved = input.resolved ?? null
    const errors = []
    if (!resolved) {
      if (input.entries !== undefined || input.registry !== undefined) {
        const entries = Array.isArray(input.entries) ? input.entries : null
        const reg = input.registry ?? null
        const listFn = reg && typeof reg.listCapabilities === 'function' ? () => reg.listCapabilities()
          : (reg && typeof reg.list === 'function' ? () => reg.list()
            : (reg && typeof reg.resolveForProfile === 'function' ? null : null))
        try {
          if (reg && typeof reg.resolveForProfile === 'function' && entries === null) {
            resolved = reg.resolveForProfile(profile, { target: 'local' })
          } else {
            const list = entries ?? (listFn ? listFn() : [])
            resolved = resolveForProfile(profile, list, { target: 'local' })
          }
        } catch (err) {
          return { ok: false, error: makeError(ERRORS.CAPABILITY_SCAN_FAILED, { reason: String(err?.message ?? err).slice(0, 160) }) }
        }
      } else {
        resolved = { ok: true, profileId: profile.id, target: 'local', enabledSources: [], tools: [], skills: [], errors: [] }
      }
    }
    if (Array.isArray(resolved?.errors)) errors.push(...resolved.errors)
    if (resolved && resolved.ok === false) {
      const first = errors[0] ?? makeError(ERRORS.CAPABILITY_NOT_FOUND, { profileId: profile.id })
      return { ok: false, error: first, errors }
    }
    const policy = buildPolicy(profile, resolved, this.legacyOpts)
    const hostGen = input.hostGen === 'legacy' ? 'legacy' : (input.hostGen === 'modern' ? 'modern' : this.hostGen)
    const definition = hostGen === 'legacy'
      ? legacyDefinitionFor(profile, resolved)
      : modernDefinitionFor(profile, resolved)
    const nowIso = isoAt(this.now)
    const status = {
      profileId: profile.id,
      target: 'local',
      nodeId: null,
      modeState: 'ready',
      epoch: Number.isInteger(profile.epoch) ? profile.epoch : 0,
      activeSince: input.activeSince ?? nowIso,
      reason: null,
    }
    const sv = validateRuntimeStatus(status)
    if (!sv.ok) {
      const error = makeError(ERRORS.PROFILE_INVALID, { issues: sv.issues })
      return { ok: false, error, errors: [error] }
    }
    const descriptor = {
      schemaVersion: SCHEMA_VERSION,
      profileId: profile.id,
      revision: profile.revision ?? null,
      target: 'local',
      hostGen,
      preset: { id: EDGE_PRESET_ID, definition },
      rows: definition.plugins.map((r) => r.id),
      disabledRows: [...disabledRowIds(profile)],
      toolPolicy: clone(policy),
      policySummary: summarizeToolPolicy(policy),
      tools: policy.allowTools.slice(),
      skills: Array.isArray(resolved?.skills) ? resolved.skills.slice() : [],
      contextText: buildPresetContext(profile, policy),
      status: { ...status },
    }
    this._descriptors.set(profile.id, descriptor)
    return { ok: true, descriptor, errors: [] }
  }

  getDescriptor(profileId) { return this._descriptors.get(String(profileId)) ?? null }
  clear(profileId) {
    if (profileId === undefined) this._descriptors.clear()
    else this._descriptors.delete(String(profileId))
  }
  listDescriptors() { return [...this._descriptors.values()] }

  /** 用已装配 profile 的策略判定工具调用（未装配回落输入 profile/policy）。 */
  evaluateCall(input = {}) {
    const sid = String(input.profileId ?? input.profile?.id ?? '')
    const cached = sid ? this._descriptors.get(sid) : null
    const policy = cached?.toolPolicy ?? (input.policy ?? input.profile)
    const workspaceRoot = cached?.toolPolicy?.workspaceRoot ?? input.workspaceRoot
    return evaluateToolPolicy({ ...input, policy, workspaceRoot })
  }

  status(profileOrId) {
    const id = typeof profileOrId === 'string' ? profileOrId : profileOrId?.id
    const d = this._descriptors.get(String(id ?? ''))
    if (d) return clone(d.status)
    return {
      profileId: String(id ?? ''),
      target: 'local',
      nodeId: null,
      modeState: 'offline',
      epoch: 0,
      activeSince: null,
      reason: 'not-assembled',
    }
  }
}

/** 云沙箱运行时适配器占位（阶段 B）：同接口，明确返回未实现错误，不伪装成功。 */
export class CloudRuntimeBackend {
  constructor(opts = {}) {
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now()
  }

  assemble(profileOrInput, resolvedMaybe, optsMaybe) {
    const input = normalizeAssembleInput(profileOrInput, resolvedMaybe, optsMaybe)
    const profile = input.profile
    const profileId = profile?.id ?? null
    const nodeId = profile?.runtime?.nodeId ?? null
    const error = makeError(ERRORS.NODE_OFFLINE, '云沙箱运行时为阶段 B 能力，当前本地阶段未实现', { profileId, target: 'cloud-node', nodeId }, false)
    return { ok: false, error, errors: [error] }
  }

  getDescriptor() { return null }
  clear() { /* no cache */ }
  listDescriptors() { return [] }
  evaluateCall(input = {}) {
    const error = makeError(ERRORS.NODE_OFFLINE, '云沙箱运行时为阶段 B 能力，当前本地阶段未实现', { profileId: input.profileId ?? input.profile?.id ?? null, target: 'cloud-node' }, false)
    return { kind: 'error', error }
  }
  status(profileOrId) {
    const id = typeof profileOrId === 'string' ? profileOrId : profileOrId?.id
    const nodeId = typeof profileOrId === 'object' ? (profileOrId?.runtime?.nodeId ?? null) : null
    return {
      profileId: String(id ?? ''),
      target: 'cloud-node',
      nodeId,
      modeState: 'offline',
      epoch: 0,
      activeSince: null,
      reason: 'cloud-runtime-not-implemented',
    }
  }
}

/** 统一装配服务：按 profile.runtime.target 路由到本地/云后端（同签名）。 */
export class RuntimeAssembler {
  constructor(opts = {}) {
    this.local = opts.local ?? new LocalRuntimeBackend(opts)
    this.cloud = opts.cloud ?? new CloudRuntimeBackend(opts)
  }

  backendFor(profile) {
    return targetOf(profile) === 'cloud-node' ? this.cloud : this.local
  }

  assemble(profileOrInput, resolvedMaybe, optsMaybe) {
    const input = normalizeAssembleInput(profileOrInput, resolvedMaybe, optsMaybe)
    return this.backendFor(input.profile).assemble(input)
  }

  getDescriptor(profileId) { return this.local.getDescriptor(profileId) }
  clear(profileId) { this.local.clear(profileId) }
  listDescriptors() { return this.local.listDescriptors() }
  status(profileOrId) { return this.backendFor(typeof profileOrId === 'string' ? { runtime: { target: 'local' } } : profileOrId).status(profileOrId) }

  evaluateCall(input = {}) {
    const target = input.target ?? input.profile?.runtime?.target ?? 'local'
    if (normalizeRuntimeTarget(target) === 'cloud-node') return this.cloud.evaluateCall(input)
    return this.local.evaluateCall(input)
  }

  /** 多 profile 并存装配：入参 [{profile, resolved?, entries?}] → 每项独立结果。 */
  assembleMany(items = []) {
    if (!Array.isArray(items)) return []
    return items.map((it) => ({ profileId: it?.profile?.id ?? null, result: this.assemble(it) }))
  }
}

export function createRuntimeAssembler(opts = {}) { return new RuntimeAssembler(opts) }

/** 一次性本地装配便捷入口。 */
export function assembleLocalRuntime(profile, opts = {}) {
  const local = new LocalRuntimeBackend(opts)
  return local.assemble(profile, opts.resolved ?? null, opts)
}

/** 默认 profile（0.2.25 等价）解耦展示用：返回 defaultProfile 与装配结果。 */
export function assembleLegacyDefault(opts = {}) {
  const profile = opts.profile ?? legacyDefaults(opts.legacyOpts ?? opts).profile
  return assembleLocalRuntime(profile, opts)
}

export default RuntimeAssembler
