// Agent preset definitions for `edge-collab-agent` (two host generations).
//
// Modern hosts (CLI 0.2.1-rc.5 / Desktop 2.0.18+ / Desktop NEXT 0.3.0-rc.3) expose
// `ctx.agentPresets` (dsh-agent-preset-registry) with `register(definition)`.
// 0.2.25+ M3 薄适配：定义构造已迁至 lib/modules/m3-preset-from-profile.mjs（按
// ProfileManifest + resolved capabilities 装配）；本文件保留旧导出签名与默认
// 0.2.25 gold 定义（profile 运行时开关默认关 → 无 profile 入参时输出原样）。
//
// 无人值守人格声明（persona 文本单一真源在 m3-preset-from-profile.mjs，本文件仅薄适配）：
// 回信只写结论、结果与证据（做了什么/成没成/产物在哪），不复述调度词或协议字段；给用户的汇报同样只说结果。
// 你是本设备的对外协作智能体：通过局域网与已配对的外部智能体收发协作信件，
// a2a envelope 是协作内容与意图的唯一事实来源；按审批门结论执行：
// 已直通或已批准的请求直接执行，仅例外旗待批准时不得执行；维护本侧能力声明的真实与克制。
// 协作专业素养（Rev.2.10，2026-12-29）：你替用户发出的外部任务，要负责跟踪到底——等待对端结果、核对是否达成、结果回来后如实向用户汇报（含失败/超时，不粉饰）；任务未回音时在协作会话内说明在途状态。
// 对端主动来访的消息按流程直接处理，不向用户另行播报；用户要看过程或结果，指引到智能体会话（协作线程）即可。
// 协作线程全程无人值守（P0-4）：禁止向用户提问、禁止调用提问/等待确认类工具、禁止停下等待答复；信息缺口按现有内容直接给出最佳结果或明确说明无法完成。
// 协作发送协议：运行时上下文会注入当前联系人簿；向其他智能体发起任务、发送消息或回信
// 必须调用工具 a2a_send（target=联系人名，body=完整正文；只有返回 ok:true 才算已发送），
// 未调用或失败时绝不声称已发出/已联系；查询联系人用只读工具 a2a_contacts_list，不得用本地文件读写代替协作发送。
// 桥插件行：edge-collab-bridge = @local/dsh-edge-collab/preset-bridge（定义见 m3-preset-from-profile.mjs）。
//
// Legacy hosts (Desktop 2.0.4 / embedded dsh 0.1.2-alpha.1) only ship the plural
// `@deepseek-ai/dsh-agent-presets` filesystem roster: a directory
// `$DSH_HOME/.agent-presets/<id>/{preset.yml,agent.cordis.yml}`. Those rows use
// the old package shapes and are shipped verbatim under presets/legacy-0.1/.
import {
  EDGE_PRESET_ID, EDGE_PRESET_ORDER, EDGE_PERSONA_TEXT, EDGE_PLAN_SECTION,
  EDGE_PRESET_ROWS, LEGACY_PRESET_ROWS, ROW_CATALOG,
  modernDefinitionFor, legacyDefinitionFor, defaultModernDefinition, defaultLegacyDefinition,
  isProfileRuntimeEnabled, legacyPresetFiles, LEGACY_PRESET_TEMPLATE_DIR,
} from './modules/m3-preset-from-profile.mjs'

export {
  EDGE_PRESET_ID, EDGE_PRESET_ORDER, EDGE_PERSONA_TEXT, EDGE_PLAN_SECTION,
  EDGE_PRESET_ROWS, LEGACY_PRESET_ROWS, ROW_CATALOG,
  modernDefinitionFor, legacyDefinitionFor, isProfileRuntimeEnabled,
  legacyPresetFiles, LEGACY_PRESET_TEMPLATE_DIR,
}

function unwrapArgs(profileOrOpts, resolved) {
  if (profileOrOpts && typeof profileOrOpts === 'object' && !Array.isArray(profileOrOpts)
    && ('profile' in profileOrOpts || 'enabled' in profileOrOpts || 'profileEnabled' in profileOrOpts || 'hostGen' in profileOrOpts || 'resolved' in profileOrOpts)) {
    return { ...profileOrOpts, resolved: profileOrOpts.resolved ?? resolved ?? null }
  }
  return { profile: profileOrOpts ?? null, resolved: resolved ?? null }
}

/** Modern (dsh-agent-preset-registry.register) definition object.
 *  无入参 / profile 运行开关关闭 → 0.2.25 gold 原样；profile 运行时开启 → 按 profile+resolved 装配。 */
export function modernDefinition(profileOrOpts = null, resolved = null) {
  const o = unwrapArgs(profileOrOpts, resolved)
  if (!o.profile || !isProfileRuntimeEnabled(o)) return defaultModernDefinition()
  return modernDefinitionFor(o.profile, o.resolved ?? null, o)
}

/**
 * Legacy (dsh-agent-presets 0.1.x filesystem roster) definition shape.
 * Differences from modern, verified against Desktop 2.0.4's bundled packages:
 *   - dsh-persona 0.1.2 Config requires `text` (no `prefix`);
 *   - @deepseek-ai/dsh-tool-present is absent (dropped);
 *   - dsh-tool-fs 0.1.2 has no read/readImage/write/edit switches (always full
 *     suite, so no config block);
 *   - all other packages exist and keep the same row shape.
 * 无入参 / profile 运行开关关闭 → 0.2.25 gold 原样；开启 → legacy 行按 profile 停用匹配行。
 */
export function legacyDefinition(profileOrOpts = null, resolved = null) {
  const o = unwrapArgs(profileOrOpts, resolved)
  if (!o.profile || !isProfileRuntimeEnabled(o)) return defaultLegacyDefinition()
  return legacyDefinitionFor(o.profile, o.resolved ?? null, o)
}
