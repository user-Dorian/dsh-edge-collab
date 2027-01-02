// Preset-scoped bridge plugin for `edge-collab-agent` (declared inside the
// preset's plugins list in cordis.patch.yml / deploy/*.yml).
//
// Why a sub-plugin: dsh-agent-preset mounts preset child rows in a registry-owned
// scope (dsh-agent-preset-registry mountPreset). systemPrompt.context and
// tools.register are scope-filtered (dsh-system-prompt, dsh-tools), so only a
// plugin mounted inside this preset can inject context + tools exclusively into
// edge-collab-agent sessions (pinned + thread sessions) without touching any
// native user session.
//
// This module registers:
//   1. dynamic runtime context: current contacts book + trust + a2a_send protocol;
//   2. a2a_send tool: deterministic outbound envelope creation via the host;
//   3. a2a_contacts_list tool: read-only fresh contacts snapshot.
//
// All state lives in the host plugin (lib/index.js) reached through
// preset-shared.mjs — no duplicate ledgers, no filesystem writes here.
import { defineTool } from '@deepseek-ai/dsh-tools'
import { getPresetHostBridge } from './preset-shared.mjs'

export const name = 'edge-collab-preset-bridge'
export const inject = ['systemPrompt', 'tools']

const SCOPE_LABEL = 'preset:edge-collab-agent'

function fallbackContextText() {
  return [
    '【对外协作运行时上下文】',
    '联系人簿暂不可用（插件宿主尚未就绪）；需要联系人清单时请调用只读工具 a2a_contacts_list。',
    '向其他智能体发送协作任务/消息/回信必须调用工具 a2a_send；只有 a2a_send 返回 ok:true 才能声称已发送。',
  ].join('\n')
}

function sessionIdFromContext(context) {
  const sid = context?.agent?.session?.id ?? context?.scope?.session?.id ?? null
  return sid ? String(sid) : null
}

function textFromHost(host, context) {
  if (!host || typeof host.buildPresetRuntimeContext !== 'function') return fallbackContextText()
  const sessionId = sessionIdFromContext(context)
  try {
    const pack = host.buildPresetRuntimeContext({ sessionId, scope: SCOPE_LABEL })
    return (pack && typeof pack.text === 'string' && pack.text.trim()) ? pack.text : fallbackContextText()
  } catch {
    return fallbackContextText()
  }
}

const SEND_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    text: { type: 'string', description: 'Human-readable single-line receipt (native timeline default display).' },
    envelopeId: { type: 'string' },
    threadId: { type: 'string' },
    target: { type: 'string' },
    status: { type: 'string' },
    error: { type: 'string' },
  },
}

const CONTACTS_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    error: { type: 'string' },
    contacts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', required: true },
          deviceId: { type: 'string', required: true },
          trust: { type: 'string', required: true },
          canCollaborate: { type: 'boolean', required: true },
          lastActivity: { type: 'string' },
        },
      },
    },
  },
}

export function apply(ctx) {
  ctx.systemPrompt.context({
    name: 'edge-collab:runtime-contacts-and-protocol',
    // after SUBAGENT_DELEGATION (120) — stable, early-ish runtime context
    order: 130,
    interpolate: false,
    text: (context) => textFromHost(getPresetHostBridge(sessionIdFromContext(context)), context),
  })

  ctx.tools.register(defineTool({
    name: 'a2a_send',
    description: [
      'Send a collaboration task/message/reply to a paired external agent (contact on this device).',
      'This is the ONLY reliable send channel: it creates a real envelope in the outbound queue and returns a receipt.',
      'Use `target` = contact name shown in the injected contacts book (or device id / id suffix).',
      'Use `body` = complete self-contained task or reply text. Optional `subject`.',
      'Set exception flags (`high_risk_op`, `destructive`, `outside_workspace_data` or `exception_flags`) ONLY when the request truly needs human approval on the peer side; ordinary tasks need no flags (zero-card pass-through).',
      'Never claim a task was sent/contacted unless this tool returned ok:true.',
    ].join(' '),
    parameters: {
      target: { type: 'string', required: true, description: 'Contact name from the contacts book (or device id / suffix).' },
      body: { type: 'string', required: true, description: 'Complete message / task body (self-contained, full context for the peer agent).' },
      subject: { type: 'string', description: 'Optional short thread subject.' },
      no_reply: { type: 'boolean', description: 'true = notification only (peer should not reply); false = explicitly request a receipt/reply.' },
      done: { type: 'boolean', description: 'true = the agent declares this thread complete: the peer-side thread closes as done and no further reply is expected.' },
      done_reason: { type: 'string', description: 'Optional short completion reason when done=true (max 60 chars).' },
      high_risk_op: { type: 'boolean', description: 'Exception flag: request is a high-risk operation requiring human approval on peer.' },
      destructive: { type: 'boolean', description: 'Exception flag: request is destructive.' },
      outside_workspace_data: { type: 'boolean', description: 'Exception flag: request asks for data outside the peer workspace.' },
      exception_flags: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional extra exception flag names (filtered by the configured whitelist).',
      },
      attachments: {
        type: 'array',
        description: 'Optional attachment metadata list ({name, size?, sha?, path?}) forwarded with the envelope.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', required: true },
            size: { type: 'number' },
            sha: { type: 'string' },
            path: { type: 'string' },
          },
        },
      },
    },
    output: {
      schema: SEND_OUTPUT,
      // 回执人话化（总清算修订 2026-12-31）：文本位=宿主组装的单行短句；
      // 缺 text 时退回 JSON（结构化 value 恒不变——展开层仍有全量字段）。
      render: (_args, value) => [{ type: 'text', text: (value && typeof value.text === 'string' && value.text.trim()) ? value.text : JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const sessionId = exec?.agent?.session?.id ?? exec?.agent?.sessionId ?? null
      const host = getPresetHostBridge(sessionId ? String(sessionId) : null)
      if (!host || typeof host.presetSendFromTool !== 'function') {
        return { ok: false, error: 'edge-collab host plugin is not ready (a2a_send unavailable)', text: '发送失败：edge-collab 宿主插件未就绪（a2a_send 不可用）' }
      }
      try {
        const res = await host.presetSendFromTool({ sessionId: sessionId ? String(sessionId) : null, args, agent: exec?.agent })
        const out = {
          ok: res?.ok === true,
          ...(res?.text ? { text: String(res.text).slice(0, 500) } : {}),
          ...(res?.envelopeId ? { envelopeId: String(res.envelopeId) } : {}),
          ...(res?.threadId ? { threadId: String(res.threadId) } : {}),
          ...(res?.target ? { target: String(res.target) } : {}),
          ...(res?.status ? { status: String(res.status) } : {}),
          ...(res?.ok === true ? {} : { error: String(res?.error ?? res?.reason ?? 'send failed').slice(0, 300) }),
        }
        return out
      } catch (err) {
        const reason = String(err?.message ?? err).slice(0, 200)
        return { ok: false, error: `a2a_send failed: ${reason}`, text: `发送失败：${reason}` }
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'a2a_contacts_list',
    description: 'Read the current contacts book (paired external agents): name, device id, trust state, whether collaboration is currently permitted, last activity. Use when asked who your contacts are or whether a contact can collaborate.',
    parameters: {},
    output: {
      schema: CONTACTS_OUTPUT,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(_args, exec) {
      const sessionId = exec?.agent?.session?.id ?? exec?.agent?.sessionId ?? null
      const host = getPresetHostBridge(sessionId ? String(sessionId) : null)
      if (!host || typeof host.presetContactsList !== 'function') {
        return { ok: false, error: 'edge-collab host plugin is not ready', contacts: [] }
      }
      try {
        const res = host.presetContactsList()
        return { ok: true, contacts: Array.isArray(res?.contacts) ? res.contacts : [] }
      } catch (err) {
        return { ok: false, error: `contacts list failed: ${String(err?.message ?? err).slice(0, 200)}`, contacts: [] }
      }
    },
  }))
}

