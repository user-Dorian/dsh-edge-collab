// net-profile-routing —— 阶段 A 收尾：网络层身份贯穿的集成层纯助手。
// 归属：集成层（与 lib/index.js 同一写入方），不改 lib/contracts 与 modules/m1-m3。
// 职责（runtime-coexistence §2/§5「M3 与现有网络集成」）：
//   1) 默认 profile 能力基线 = 0.2.25 白名单等价集（面板不再「已分配 0 项」）。
//   2) 入站信封按 profile 门禁：撤销/下线/环境不匹配 → 不消费（drop+显因日志）。
//   3) 出站署名按 profile：在线主身份 displayName（单端口多身份方案，见
//      runtime-coexistence §5 M3 注：announce 载荷 protoVer1 字段冻结不增字段，
//      设备级 announce 单包；身份选择在 agent-card / pairing targetProfileId /
//      信封 metadata.profileId 层完成；无在线 profile 时 announce 静默清零）。
//   4) 配对待确认列表合并（旧审批卡 + M2 IdentityPairingStore）。

export const DEFAULT_PROFILE_BASELINE_SOURCES = Object.freeze([
  'plugin:@deepseek-ai/dsh-tool-fs',
  'plugin:@deepseek-ai/dsh-tool-fs-search',
  'plugin:@deepseek-ai/dsh-skill-filesystem',
  'plugin:@deepseek-ai/dsh-tool-skill',
  'plugin:@deepseek-ai/dsh-tool-document',
  'plugin:@deepseek-ai/dsh-skill-office',
  'plugin:@deepseek-ai/dsh-tool-goal',
  'plugin:@deepseek-ai/dsh-tool-todo',
  'plugin:@deepseek-ai/dsh-tool-present',
  'plugin:@deepseek-ai/dsh-plan-mode',
  'plugin:@local/dsh-edge-collab',
])

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)) }

/** 默认 profile 能力基线 patch：capabilities 为空数组 → 0.2.25 等价集；已有任一项 → null（不动）。 */
export function applyDefaultCapabilityBaseline(profile) {
  if (!profile || profile.id !== 'edge-primary') return null
  const caps = Array.isArray(profile.capabilities) ? profile.capabilities : []
  if (caps.length > 0) return null
  return {
    capabilities: DEFAULT_PROFILE_BASELINE_SOURCES.map((sourceId) => ({ sourceId, enabled: true })),
  }
}

/**
 * 入站信封 profile 门禁。返回 { allow, profileId, reason }。
 * - 非严格（A2A_PROFILE_RUNTIME!==1）恒放行（0.2.25 兼容）。
 * - 严格：无 metadata.profileId → 归默认 profile 放行（旧对端兼容）；
 *   信任 revoked → drop('revoked')；该 profile 未在服务（下线/环境不匹配等）→ drop(reason)。
 * isServing(profileId) 由调用方注入（ActivationManager.serviceStatus().serving）。
 */
export function inboundProfileGate(env, { strict = false, defaultProfileId = 'edge-primary', isServing = null, trustOf = null } = {}) {
  const profileId = String(env?.metadata?.profileId ?? env?.profileId ?? defaultProfileId) || defaultProfileId
  if (!strict) return { allow: true, profileId, reason: null }
  if (profileId === defaultProfileId) return { allow: true, profileId, reason: null }
  const trust = (() => { try { return trustOf?.(profileId, env?.fromDeviceId) ?? null } catch { return null } })()
  if (trust === 'revoked') return { allow: false, profileId, reason: 'revoked' }
  let serving = null
  try { serving = isServing?.(profileId) } catch { serving = null }
  if (serving !== true) return { allow: false, profileId, reason: serving === false ? 'profile-offline' : 'profile-unknown' }
  return { allow: true, profileId, reason: null }
}

/**
 * announce 署名选择（单端口多身份）：优先默认 profile 在线，否则首个在线 profile；
 * 无在线 → null（调用方将 announce 静默：displayName 清零 + pairPort 0）。
 * onlineStates 形状：{ states: [{ profileId, online }] } 或数组。
 */
export function onlineAnnounceName(profiles = [], onlineStates = null, { defaultProfileId = 'edge-primary' } = {}) {
  const states = Array.isArray(onlineStates) ? onlineStates : (Array.isArray(onlineStates?.states) ? onlineStates.states : [])
  const onlineIds = new Set(states.filter((s) => s && s.online === true).map((s) => s.profileId))
  const list = Array.isArray(profiles) ? profiles : []
  const primary = list.find((p) => p?.id === defaultProfileId && onlineIds.has(p.id))
  if (primary?.displayName) return String(primary.displayName)
  const any = list.find((p) => onlineIds.has(p?.id) && p?.displayName)
  return any?.displayName ? String(any.displayName) : null
}

/** 配对待确认合并：旧审批卡记录 + M2 identity store 请求 → 统一形状（identity 优先去重）。 */
export function mergePairingPending(legacyRequests = [], identityRequests = []) {
  const byId = new Map()
  for (const r of Array.isArray(identityRequests) ? identityRequests : []) {
    if (!r?.requestId) continue
    byId.set(String(r.requestId), {
      requestId: String(r.requestId),
      source: 'identity-store',
      profileId: r.profileId ?? null,
      deviceId: r.deviceId ?? null,
      displayName: r.displayName ?? null,
      fp: '',
      fpGrouped: '',
      purpose: 'profile-pairing',
      caps: [],
      requestedAt: r.createdAt ?? null,
      expiresAt: null,
      environmentId: r.environmentId ?? null,
      targetIdentity: r.targetIdentity ?? null,
    })
  }
  for (const r of Array.isArray(legacyRequests) ? legacyRequests : []) {
    const id = String(r?.requestId ?? '')
    if (!id || byId.has(id)) continue
    byId.set(id, { ...clone(r), source: r?.source ?? 'approval-card' })
  }
  return [...byId.values()]
}
