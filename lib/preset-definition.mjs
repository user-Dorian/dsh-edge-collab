// Agent preset definitions for `edge-collab-agent` (two host generations).
//
// Modern hosts (CLI 0.2.1-rc.5 / Desktop 2.0.18+ / Desktop NEXT 0.3.0-rc.3) expose
// `ctx.agentPresets` (dsh-agent-preset-registry) with `register(definition)`.
// The definition below mirrors the child plugin rows that used to live in
// cordis.patch.yml's static `preset-edge-collab` row (CLI behavior unchanged).
//
// Legacy hosts (Desktop 2.0.4 / embedded dsh 0.1.2-alpha.1) only ship the plural
// `@deepseek-ai/dsh-agent-presets` filesystem roster: a directory
// `$DSH_HOME/.agent-presets/<id>/{preset.yml,agent.cordis.yml}`. Those rows use
// the old package shapes (persona `text`, no `present` package, tool-fs has no
// read/write/edit switches) and are shipped verbatim under presets/legacy-0.1/.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const EDGE_PRESET_ID = 'edge-collab-agent'
export const EDGE_PRESET_ORDER = 5

// Persona prompt lines. YAML `>-` in the old static row folded these lines with
// single spaces; keeping the same line breaks + join(' ') preserves the exact
// prompt text across both host generations.
const PERSONA_LINES = [
  // r34-P1 L3（spec 003 §6）：汇报腔收敛——回执只给结论与证据。
  '回信只写结论、结果与证据（做了什么/成没成/产物在哪），不复述调度词或协议字段；给用户的汇报同样只说结果。',
  '你是本设备的对外协作智能体：通过局域网与已配对的外部智能体收发协作信件，',
  'a2a envelope 是协作内容与意图的唯一事实来源；按审批门结论执行：',
  '已直通或已批准的请求直接执行，仅例外旗待批准时不得执行；维护本侧能力声明的真实与克制。',
  '协作专业素养（Rev.2.10，2026-12-29）：你替用户发出的外部任务，要负责',
  '跟踪到底——等待对端结果、核对是否达成、结果回来后如实向用户汇报',
  '（含失败/超时，不粉饰）；任务未回音时在协作会话内说明在途状态。',
  '对端主动来访的消息按流程直接处理，不向用户另行播报；用户要看过程',
  '或结果，指引到智能体会话（协作线程）即可。',
  '协作线程全程无人值守（P0-4）：禁止向用户提问、禁止调用提问/等待确认类工具、禁止停下等待答复；信息缺口按现有内容直接给出最佳结果或明确说明无法完成。',
  '边界：不主动探查、汇总或泄露本机文件系统细节；协作任务需要的本机信息',
  '以信件正文与随信产物为准；本设备显示名以会话标题与配置为准（动态值，',
  '不写死在任何提示词里）。',
  '隔离边界（机制强制，2026-12-30）：你只能在专属对外工作区及其随信附件目录',
  '内读写文件；工作区外任何路径的读写都会被围栏直接拒绝且没有批准通道',
  '（不会弹出任何审批卡）——被拒时如实说明原因，不要换路径重试或尝试绕过。',
  '协作发送协议：运行时上下文会注入当前联系人簿；向其他智能体发起任务、发送消息或回信',
  '必须调用工具 a2a_send（target=联系人名，body=完整正文；只有返回 ok:true 才算已发送），',
  '未调用或失败时绝不声称已发出/已联系；查询联系人用只读工具 a2a_contacts_list，',
  '不得用本地文件读写代替协作发送；若收到系统校验纠正提示必须立即如实纠正。',
]
export const EDGE_PERSONA_TEXT = PERSONA_LINES.join(' ')

// YAML `>` keeps a trailing newline; modern dsh-plan-mode receives the same text.
const PLAN_SECTION_LINES = [
  'You are in plan mode. Stay in plan mode until the user approves your',
  'plan through exit_plan_mode or switches the session mode.',
  'Imperative language to implement changes means plan the',
  'implementation, not execute it.',
]
export const EDGE_PLAN_SECTION = PLAN_SECTION_LINES.join(' ') + '\n'

/** Modern (dsh-agent-preset-registry.register) definition object. */
export function modernDefinition() {
  return {
    id: EDGE_PRESET_ID,
    order: EDGE_PRESET_ORDER,
    plugins: [
      {
        id: 'persona',
        name: '@deepseek-ai/dsh-persona',
        config: { prefix: EDGE_PERSONA_TEXT },
      },
      {
        id: 'agent-instructions',
        name: '@deepseek-ai/dsh-agent-instructions',
        config: { maxBytes: 65536 },
      },
      { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
      // R4/D1/D2: preset-scoped bridge — dynamic contacts/protocol context +
      // a2a_send/a2a_contacts_list tools (edge-collab-agent sessions only).
      { id: 'edge-collab-bridge', name: '@local/dsh-edge-collab/preset-bridge' },
      // Isolation (docs/isolation.md): shell/search/skills/delegation/web rows
      // are intentionally absent; the only execution surface is tool-fs (fenced
      // writes to the edge workspace + platform temp).
      {
        id: 'tool-fs',
        name: '@deepseek-ai/dsh-tool-fs',
        config: { read: true, readImage: true, write: true, edit: true },
      },
      { id: 'command-goal', name: '@deepseek-ai/dsh-command-goal' },
      { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
      {
        id: 'planning',
        name: 'cordis:group',
        group: true,
        isolate: { planMode: true },
        config: [
          {
            id: 'plan-mode',
            name: '@deepseek-ai/dsh-plan-mode',
            config: { section: EDGE_PLAN_SECTION },
          },
        ],
      },
      {
        id: 'compaction',
        name: 'cordis:group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [
          { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
          { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
          {
            id: 'tool-result-pruner',
            name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
            config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
          },
        ],
      },
      {
        id: 'tool-todo',
        name: '@deepseek-ai/dsh-tool-todo',
        config: { allowParallelInProgress: true },
      },
      { id: 'present', name: '@deepseek-ai/dsh-tool-present' },
    ],
  }
}

/**
 * Legacy (dsh-agent-presets 0.1.x filesystem roster) definition shape.
 * Differences from modern, verified against Desktop 2.0.4's bundled packages:
 *   - dsh-persona 0.1.2 Config requires `text` (no `prefix`);
 *   - @deepseek-ai/dsh-tool-present is absent (dropped);
 *   - dsh-tool-fs 0.1.2 has no read/readImage/write/edit switches (always full
 *     suite, so no config block);
 *   - all other packages exist and keep the same row shape.
 */
export function legacyDefinition() {
  return {
    id: EDGE_PRESET_ID,
    name: '对外协作智能体',
    description: '局域网对外协作智能体（文件式 preset，兼容旧版 Desktop）',
    order: EDGE_PRESET_ORDER,
    plugins: [
      {
        id: 'persona',
        name: '@deepseek-ai/dsh-persona',
        config: { text: EDGE_PERSONA_TEXT },
      },
      {
        id: 'agent-instructions',
        name: '@deepseek-ai/dsh-agent-instructions',
        config: { maxBytes: 65536 },
      },
      { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
      { id: 'edge-collab-bridge', name: '@local/dsh-edge-collab/preset-bridge' },
      { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
      { id: 'command-goal', name: '@deepseek-ai/dsh-command-goal' },
      { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
      {
        id: 'planning',
        name: 'cordis:group',
        group: true,
        isolate: { planMode: true },
        config: [
          {
            id: 'plan-mode',
            name: '@deepseek-ai/dsh-plan-mode',
            config: { section: EDGE_PLAN_SECTION },
          },
        ],
      },
      {
        id: 'compaction',
        name: 'cordis:group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [
          { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
          { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
          {
            id: 'tool-result-pruner',
            name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
            config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
          },
        ],
      },
      {
        id: 'tool-todo',
        name: '@deepseek-ai/dsh-tool-todo',
        config: { allowParallelInProgress: true },
      },
    ],
  }
}

/** Directory holding the verbatim legacy roster files shipped with the package. */
export const LEGACY_PRESET_TEMPLATE_DIR = fileURLToPath(new URL('../presets/legacy-0.1/', import.meta.url))

/** Read the legacy preset template files (`preset.yml`, `agent.cordis.yml`). */
export function legacyPresetFiles() {
  return {
    'preset.yml': readFileSync(join(LEGACY_PRESET_TEMPLATE_DIR, 'preset.yml'), 'utf8'),
    'agent.cordis.yml': readFileSync(join(LEGACY_PRESET_TEMPLATE_DIR, 'agent.cordis.yml'), 'utf8'),
  }
}
