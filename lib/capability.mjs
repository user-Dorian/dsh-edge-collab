// ── capability —— 能力声明（specs/002-2 选型 10；contracts-p3 §4）──────────
// AgentCard v1.0 生成（findings §Q13 精确 schema，逐字段核对不凭记忆）：
//   必填 name / description / supportedInterfaces[] / version / capabilities{}
//       / defaultInputModes[] / defaultOutputModes[] / skills[]
//   v1.0 breaking：无顶层 url 字段（端点收敛进 supportedInterfaces[0]）；
//   extendedAgentCard 迁入 capabilities。
// 数据源单一化：本卡片 = dataplane 端点 + discovery 广播摘要 + 资源中心
// 「能力声明」视图的共同数据源（契约 §4）。
// 边界：声明面不触发审批；外部卡片的调用审批发生在 dataplane 信封入口。

import { pickLanInterface } from './netif.mjs'

const A2A_VERSION = '1.0'

export function createCapability(config = {}, bus, deps = {}) {
  const cfg = {
    agentDescription: '局域网端侧协作智能体（dsh-edge-collab 插件）：同网段发现、配对、经审批互协作。',
    skills: [], // AgentSkill[]：{id, name, description, tags[], examples?, inputModes?, outputModes?}
    version: '0.0.0', // 插件版本（wiring 从 package.json 传入）
    protocolVersion: A2A_VERSION,
    provider: null, // {organization, url}（可选）
    ...config,
  }

  /** AgentCard v1.0（每次现算——pairPort/LAN-URL 运行期就绪后随取随新）。
   *  pairPort 未就绪时 supportedInterfaces[0].url 仍按当前端口表述
   *  （OS 分配端口 start 后即稳定；未就绪=0 → url 置 null，端点侧 503）。
   *  r19：deps.lanInterface（edge-services 注入 = discovery 实际绑定的网卡）
   *  优先——announced URL 必须与 discovery 钉的网卡同 IP，否则对端拿到 TUN/
   *  虚拟地址不可达；未注入时回落本地 pickLanInterface（同一 r19 算法）。 */
  function agentCard() {
    const name = String((typeof cfg.displayName === 'function' ? cfg.displayName() : cfg.displayName) ?? '').slice(0, 40)
    const port = Number((typeof deps.pairPort === 'function' ? deps.pairPort() : deps.pairPort) ?? 0)
    const iface = (typeof deps.lanInterface === 'function') ? (deps.lanInterface() ?? pickLanInterface()) : pickLanInterface()
    const url = (port && iface) ? `http://${iface.ip}:${port}` : null
    const skills = (Array.isArray(cfg.skills) ? cfg.skills : []).map((s) => ({
      id: String(s?.id ?? '').slice(0, 64),
      name: String(s?.name ?? '').slice(0, 80),
      description: String(s?.description ?? '').slice(0, 300),
      tags: Array.isArray(s?.tags) ? s.tags.map((t) => String(t).slice(0, 32)).slice(0, 12) : [],
      examples: Array.isArray(s?.examples) ? s.examples.map((x) => String(x).slice(0, 200)).slice(0, 5) : [],
      inputModes: Array.isArray(s?.inputModes) ? s.inputModes : ['text'],
      outputModes: Array.isArray(s?.outputModes) ? s.outputModes : ['text'],
    }))
    const card = {
      name,
      description: String(cfg.agentDescription).slice(0, 500),
      supportedInterfaces: [{
        url,
        protocolBinding: 'HTTP+JSON',
        protocolVersion: cfg.protocolVersion,
      }],
      version: String(cfg.version),
      capabilities: {
        streaming: false,
        pushNotifications: false,
        extendedAgentCard: false,
        extensions: [],
      },
      defaultInputModes: ['text'],
      defaultOutputModes: ['text'],
      skills,
    }
    if (cfg.provider && typeof cfg.provider === 'object') card.provider = { ...cfg.provider }
    // 0.2.12 运行态诊断快照（可选）：仅运营态字段，无正文/主题/凭据。
    if (typeof cfg.diagnostics === 'function') {
      try {
        const diag = cfg.diagnostics()
        if (diag && typeof diag === 'object') card.diagnostics = diag
      } catch { /* diagnostics never break the card */ }
    }
    return card
  }

  function listSkills() {
    return agentCard().skills
  }

  /** 资源中心「能力声明与策略」视图 ViewModel（design §4.4）：卡片逐字段落
   *  成可读行——UI 直接渲染，不再自行解释 AgentCard 结构。 */
  function listView() {
    const card = agentCard()
    const url = card.supportedInterfaces?.[0]?.url ?? null
    return {
      name: card.name,
      description: card.description,
      version: card.version,
      protocolVersion: cfg.protocolVersion,
      endpoint: url,
      binding: card.supportedInterfaces?.[0]?.protocolBinding ?? 'HTTP+JSON',
      streaming: card.capabilities?.streaming === true,
      pushNotifications: card.capabilities?.pushNotifications === true,
      skills: card.skills.map((s) => ({ id: s.id, name: s.name, description: s.description, tags: s.tags })),
      updatedAt: new Date().toISOString(),
    }
  }

  return { agentCard, listSkills, listView }
}
