// Typert host-face manifest for the A2A contacts service (hand-written to the
// dsh-typert-loader contract; data-only by design so it never binds to a
// specific dsh-typert-protocol build). Registered automatically when the
// plugin's loader entry mounts: a package exporting "./typert" gets its
// TYPERT manifest validated and registered into ctx.typert (dsh-typert-loader).
//
// Wire surface (namespace `edgeCollab`):
//   directory() -> { self, contacts[] }   — the agent directory for the sidebar
//   thread(deviceId) -> { messages[] }   — one contact's full envelope trail
//   queueList() -> { selfName, ledgerOk, ledgerReason, items } — 任务队列聚合视图
//     (2026-12-21): read-only per-thread queue rows for the 任务队列 panel
//   threadIndex() -> { selfName, selfDeviceId, ledgerOk, ledgerReason, items }
//     (specs/012 §1, 2026-12-22): per-thread direction index for the sidebar
//     智能体会话 inbox groups + contacts outbox filter

const PACKAGE = '@local/dsh-edge-collab'

// zod resolves from the profile tree (hoisted next to this package).
import z from 'zod'
// 0.3.0-next 阶段 A：M0 契约 RPC 方法清单（与 lib/contracts/rpc.mjs 同源）。
import { RPC_METHODS } from './contracts/rpc.mjs'

const contactSchema = z.object({
	deviceId: z.string(),
	name: z.string().nullable(),
	status: z.string(),
	kind: z.string(),
	template: z.string().nullable(),
	cpuCount: z.number().nullable(),
	memoryMB: z.number().nullable(),
	lastActivity: z.string().nullable(),
	relation: z.string(),
}).passthrough()

const messageSchema = z.object({
	id: z.string(),
	threadId: z.string().nullable(),
	from: z.string(),
	fromDeviceId: z.string().nullable(),
	to: z.string(),
	toDeviceId: z.string().nullable(),
	subject: z.string(),
	body: z.string(),
	role: z.string().nullable().optional(),
	replyTo: z.string().nullable().optional(),
	ts: z.string().nullable(),
	box: z.string(),
}).passthrough()

const directoryResult = z.object({
	self: contactSchema.nullable(),
	contacts: z.array(contactSchema),
}).passthrough()

const threadResult = z.object({
	selfDeviceId: z.string().nullable(),
	contactDeviceId: z.string(),
	messages: z.array(messageSchema),
}).passthrough()

// Codec contract is the intersection of three validators:
// - dsh-typert-loader: strict codec must have a create() factory
// - dsh-typert-registry validateCodec: strict codec must have schema.parse()
// - dsh-api-gateway decode()/parseInput(): calls codec.schema.parse directly
const codec = (schema, typeSymbol, jsonSchema) => ({
	mode: 'strict',
	typeSymbol,
	schema,
	create: () => schema,
	jsonSchema,
})

const RESULT_DIRECTORY_JSON = {
	type: 'object',
	properties: {
		self: { type: ['object', 'null'], additionalProperties: true },
		contacts: { type: 'array', items: { type: 'object', additionalProperties: true } },
	},
	required: ['contacts'],
	additionalProperties: true,
}

const RESULT_THREAD_JSON = {
	type: 'object',
	properties: {
		selfDeviceId: { type: ['string', 'null'] },
		contactDeviceId: { type: 'string' },
		messages: { type: 'array', items: { type: 'object', additionalProperties: true } },
	},
	required: ['contactDeviceId', 'messages'],
	additionalProperties: true,
}

export const TYPERT = {
	package: PACKAGE,
	face: 'host',
	schemas: [],
	model: {
		services: [
			{
				tags: [],
				description: 'A2A contacts face: the agent directory and per-contact envelope trails for the WebUI 通讯录 panel.',
				summary: 'A2A contacts face: agent directory + per-contact envelope trails.',
				jsDoc: '/** A2A contacts face: the agent directory and per-contact envelope trails for the WebUI 通讯录 panel. */',
				key: 'edgeCollab',
				exportName: 'default',
				members: [
					{
						kind: 'method',
						name: 'ping',
						signature: '@Remote async ping(): Promise<string>',
						summary: 'Liveness probe for the RPC channel (no I/O).',
					},
					{
						kind: 'method',
						name: 'uiConfig',
						signature: '@Remote async uiConfig(): Promise<{ displayName: string }>',
						summary: '端侧 UI 配置面 (D4): 我方侧显示名 = config.displayName（缺省 对外智能体）— 对外智能体首行/方向行/中区标题统一消费。',
					},
					{
						kind: 'method',
						name: 'contactDetail',
						signature: '@Remote async contactDetail(deviceId: string): Promise<{ available: boolean, realName?, remark?, ip?, pluginVer?, pairAt?, pairMethod?, fpTail?, online?, lastSeenText?, collabSessionId?, quietCloseMs? }>',
						summary: 'r34-P2: 联系人详情聚合——真名/备注/IP/插件版本/配对时间/指纹尾 8/在线 TTL 判定/per-peer 收尾窗口。',
					},
					{
						kind: 'method',
						name: 'setContactRemark',
						signature: '@Remote async setContactRemark(deviceId: string, remark: string): Promise<{ ok: boolean }>',
						summary: 'r34-P2: 备注编辑（仅本机联系人簿，永不出网——序列化白名单保证）。',
					},
					{
						kind: 'method',
						name: 'setSelfDisplayName',
						signature: '@Remote async setSelfDisplayName(name: string): Promise<{ ok: boolean, effective: string }>',
						summary: 'r34-P2: 我的对外名运行期改名（announce displayName 原生可变面传播，≤一个 announce 周期对端可见；空=回退 config）。',
					},
					{
						kind: 'method',
						name: 'setQuietCloseMinutes',
						signature: '@Remote async setQuietCloseMinutes(minutes: number): Promise<{ ok: boolean, quietCloseMs?: number, reason?: string }>',
						summary: 'r34-P4: 静默收尾兜底窗口（分钟制，最小 1，内部存秒；per-联系人独立计时）。',
					},
					{
						kind: 'method',
						name: 'presetFallback',
						signature: '@Remote async presetFallback(): Promise<{ available: boolean, default?: string, brokenDefault?: string, fallback: string | null }>',
						summary: 'r30 (2026-12-30 真机根因): 默认 preset 因宿主组合缺服务（Desktop @local/dsh-aios-sandbox 不可解析 → sandbox 缺位 → shell/ptcRuntime/workflowEngine 连锁 pending）校验失败 agent-preset/invalid 时，返回一个当前验证有效的非默认非对外 preset 供 UI 守卫自动重试；注册表健康时 fallback=null 零干预。只读，不写任何状态。',
					},
					{
						kind: 'method',
						name: 'edgeSession',
						signature: '@Remote async edgeSession(): Promise<{ sessionId, displayName, workspace, workspaceId }>',
						summary: '对外专属会话面 (Rev.2.5n): the pinned dedicated session (idempotent ensure, a2a-state.json) — the ONLY openSession target of the sidebar 对外智能体 row. workspace = 对外工作区真实路径（Q5 已结案：缺省 <dataDir>/a2a-workspace，幂等 ensure）; workspaceId = 对外工作区 registry id（归属「对外工作区」，用户裁定 2026-12-29）.',
					},
					{
						kind: 'method',
						name: 'ensureThreadSession',
						signature: '@Remote async ensureThreadSession(threadKey: string, opts?: { peerName?: string, subject?: string }): Promise<{ sessionId }>',
						summary: 'F1 (2026-12-29): 树行点击未绑定线程先补绑定再导航——物化/复用/重建该线程的协作会话并服务端登记（attachSession），返回 { sessionId }。不可绑定（绑定已被用户删除/首建失败/host 未就绪）时 throw，调用方 catch 后降级为仅同步右栏语境。',
					},
					{
						kind: 'method',
						name: 'directory',
						signature: '@Remote async directory(): Promise<{ self, contacts }>',
						summary: 'List every contact from the local contacts book (name, identity, relation).',
					},
					{
						kind: 'method',
						name: 'thread',
						signature: '@Remote async thread(deviceId: string): Promise<{ selfDeviceId, contactDeviceId, messages }>',
						summary: 'Render one contact\'s full A2A envelope trail (inbox + archived + sent, filtered to the contact, ts-sorted).',
					},
					{
						kind: 'method',
						name: 'markThreadRead',
						signature: '@Remote async markThreadRead(deviceId: string, threadId?: string): Promise<{ contactDeviceId, moved }>',
						summary: 'Archive every UNREAD envelope from this contact into .processed (panel-side read = agent-side consume semantics).',
					},
					{
						kind: 'method',
						name: 'peerActivity',
						signature: '@Remote async peerActivity(contactDeviceId: string): Promise<{ status, lastActivity, busy, recent }>',
						summary: 'Peer presence/activity signal (P3 转真): online state from the discovery cache + contact-book last-activity timestamp; honest unknown only when edge services are down.',
					},
					{
						kind: 'method',
						name: 'deliveryStatus',
						signature: '@Remote async deliveryStatus(contactDeviceId: string, ids: string[]): Promise<{ statuses }>',
						summary: 'Delivery status of OUR sent envelopes from the local SENT ledger delivered marks (LAN 数据面受理回执: peer HTTP 200 → delivered=true; read slot reserved, not forged).',
					},
					{
						kind: 'method',
						name: 'queueList',
						signature: '@Remote async queueList(): Promise<{ selfName, ledgerOk, ledgerReason, items }>',
						summary: '任务队列聚合视图 (2026-12-21): per-thread read-only queue rows (subject / source / status / last event) aggregated from the thread ledger + local envelope ledger + pipeline mirrors — pure aggregation, zero model calls.',
					},
					{
						kind: 'method',
						name: 'queueSnapshot',
						signature: '@Remote async queueSnapshot(): Promise<{ selfName, selfDeviceId, outbound, inbound }>',
						summary: '任务队列快照 (Rev.2.12, 2026-12-29): 发/收 双列表——outbound=我发起线程的已知状态链（已发出→已送达→处理中→已回复/失败，最近在前）；inbound=对端来信待处理（inbox 到达序=预计处理序）+ 处理中。诚实降级：无排队位数（对端队列深度需协议同步=P3 扩展）。Pure aggregation, zero model calls.',
					},
					{
						kind: 'method',
						name: 'threadIndex',
						signature: '@Remote async threadIndex(): Promise<{ selfName, selfDeviceId, ledgerOk, ledgerReason, agentSessionIds, items }>',
						summary: '双视角会话索引 (specs/012 §1, 2026-12-22): one row per thread with its direction (initiator self/peer), counterparty, subject and status — feeds the sidebar 智能体会话 inbox groups and the contacts outbox filter. Top-level agentSessionIds = the pinned 对外 session set (a2a-state.json); each row carries sessionOrigin a2a/user/null. Pure aggregation, zero model calls.',
					},
					{
						kind: 'method',
						name: 'approvalList',
						signature: '@Remote async approvalList(): Promise<{ selfName, badge, pending, closed }>',
						summary: '审批面 (P1 of 002-2, 选型 5): pending approval cards + closed history from $DSH_HOME 或 ~/.dsh 下的 a2a-approvals.json — the 待办 block\'s only data source (the single approve/reject surface). Pure aggregation, zero model calls.',
					},
					{
						kind: 'method',
						name: 'approvalDecide',
						signature: '@Remote async approvalDecide(approvalId: string, decision: string): Promise<{ ok, record?, reason? }>',
						summary: '审批决策 (P1): record a human approved/rejected verdict on one approval card; rejected envelopes are archived to .processed so the auto-reply lane never picks them up. Decisions live ONLY here + the engine (§2.6 鉴权单收口).',
					},
					{
						kind: 'method',
						name: 'edgePrompt',
						signature: '@Remote async edgePrompt(text: string): Promise<{ ok, sessionId?, reason? }>',
						summary: '对外会话窗发送 (P2.5 #5): relay the center-composer text into our own 对外 reply session via sessionController.prompt (same channel as the poller nudge — zero new protocol). Honest failure, never silent.',
					},
					{
						kind: 'method',
						name: 'threadSend',
						signature: '@Remote async threadSend(deviceId: string, threadKey: string, body: string, displayName?: string | null, profileId?: string | null): Promise<{ ok, id, threadId, path }>',
						summary: '联系人线程 composer 发送 (Rev.2.5k; 阶段A收尾+profileId 路由): append one user message to the thread ledger as a SENT-side envelope, signed by the given profile (default: thread owner, else primary). Local ledger only — peer forwarding stays behind the existing approval red line. Honest failure, never silent.',
					},
					{
						kind: 'method',
						name: 'discoveryList',
						signature: '@Remote async discoveryList(): Promise<{ available, self, group, port, interface, peers }>',
						summary: 'P3 发现页数据源 (contracts-p3 §1): LAN discovery cache snapshot — every live nearby device (displayName/caps/version/fingerprint/ip) plus per-device trust state. Unpaired devices appear ONLY here (UI collapsed count), never in the contacts book.',
					},
					{
						kind: 'method',
						name: 'pairInitiate',
						signature: '@Remote async pairInitiate(deviceId: string, purpose: string): Promise<{ ok, requestId?, reason?, reused? }>',
						summary: 'P3 发起配对 (contracts-p3 §2): send a signed pair_request to a discovered peer via the dataplane pair endpoint; the peer shows a pairing approval card with its device fingerprint for out-of-band TOFU comparison.',
					},
					{
						kind: 'method',
						name: 'capabilityCard',
						signature: '@Remote async capabilityCard(): Promise<{ available, card?, view? }>',
						summary: 'P3 能力声明 (contracts-p3 §4): our own AgentCard v1.0 (name/supportedInterfaces/capabilities/skills per findings §Q13) plus the resource-center ViewModel — the single data source behind the capability view and the discovery announce summary.',
					},
				],
				types: [],
			},
		],
		events: [],
		objects: [],
	},
	invocations: [
		{
			id: 'edgeCollab/ping',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'ping',
			description: 'Liveness probe: returns "pong" without any I/O.',
			invocation: { kind: 'direct' },
			parameters: [],
			result: codec(z.string(), PACKAGE + '#edgeCollab/ping:result', { type: 'string' }),
		},
		{
			id: 'edgeCollab/uiConfig',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'uiConfig',
			description: '端侧 UI 配置面 (D4): 我方侧显示名 = config.displayName（缺省 对外智能体）。',
			invocation: { kind: 'direct' },
			parameters: [],
			result: codec(z.object({ displayName: z.string() }), PACKAGE + '#edgeCollab/uiConfig:result', { type: 'object' }),
		},
		{
			id: 'edgeCollab/contactDetail',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'contactDetail',
			description: 'r34-P2: 联系人详情聚合（真名/备注/IP/pluginVer/配对方式+时间/指纹尾/在线 TTL 判定/最近可见/per-peer 收尾窗口）。',
			invocation: { kind: 'direct' },
			parameters: [
				{ name: 'deviceId', wire: 'deviceId', description: '联系人设备 id。', source: 'json', codec: codec(z.string(), PACKAGE + '#edgeCollab/contactDetail:parameter.deviceId', { type: 'string' }) },
			],
			result: codec(z.object({ available: z.boolean() }).passthrough(), PACKAGE + '#edgeCollab/contactDetail:result', { type: 'object', additionalProperties: true }),
		},
		{
			id: 'edgeCollab/setContactRemark',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'setContactRemark',
			description: 'r34-P2: 备注编辑（仅本机，永不出网）。',
			invocation: { kind: 'direct' },
			parameters: [
				{ name: 'deviceId', wire: 'deviceId', source: 'json', codec: codec(z.string(), PACKAGE + '#edgeCollab/setContactRemark:parameter.deviceId', { type: 'string' }) },
				{ name: 'remark', wire: 'remark', source: 'json', codec: codec(z.string(), PACKAGE + '#edgeCollab/setContactRemark:parameter.remark', { type: 'string' }) },
			],
			result: codec(z.object({ ok: z.boolean() }).passthrough(), PACKAGE + '#edgeCollab/setContactRemark:result', { type: 'object', additionalProperties: true }),
		},
		{
			id: 'edgeCollab/setSelfDisplayName',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'setSelfDisplayName',
			description: 'r34-P2: 我的对外名运行期改名（announce 原生传播；空=回退 config）。',
			invocation: { kind: 'direct' },
			parameters: [
				{ name: 'name', wire: 'name', source: 'json', codec: codec(z.string(), PACKAGE + '#edgeCollab/setSelfDisplayName:parameter.name', { type: 'string' }) },
			],
			result: codec(z.object({ ok: z.boolean() }).passthrough(), PACKAGE + '#edgeCollab/setSelfDisplayName:result', { type: 'object', additionalProperties: true }),
		},
		{
			id: 'edgeCollab/setQuietCloseMinutes',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'setQuietCloseMinutes',
			description: 'r34-P4: 静默收尾兜底窗口（分钟制最小 1，内部存秒；per-联系人独立计时）。',
			invocation: { kind: 'direct' },
			parameters: [
				{ name: 'minutes', wire: 'minutes', source: 'json', codec: codec(z.number(), PACKAGE + '#edgeCollab/setQuietCloseMinutes:parameter.minutes', { type: 'number' }) },
			],
			result: codec(z.object({ ok: z.boolean() }).passthrough(), PACKAGE + '#edgeCollab/setQuietCloseMinutes:result', { type: 'object', additionalProperties: true }),
		},
		{
			id: 'edgeCollab/presetFallback',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'presetFallback',
			description: 'r30 (2026-12-30 真机根因): 默认 preset 因宿主组合缺服务校验失败（agent-preset/invalid）时，返回一个当前验证有效的非默认非对外 preset（排除 edge-collab-agent——换 preset 破坏对外会话语义）供 UI 守卫自动重试一次；注册表健康（default 无 broken 诊断）时 fallback=null 零干预。只读注册表，不写任何状态。',
			invocation: { kind: 'direct' },
			parameters: [],
			result: codec(z.object({
				available: z.boolean(),
				default: z.string().optional(),
				brokenDefault: z.string().optional(),
				fallback: z.string().nullable(),
			}).passthrough(), PACKAGE + '#edgeCollab/presetFallback:result', {
				type: 'object',
				properties: { available: { type: 'boolean' }, default: { type: 'string' }, brokenDefault: { type: 'string' }, fallback: { type: ['string', 'null'] } },
				required: ['available', 'fallback'],
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/edgeSession',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'edgeSession',
			description: '对外专属会话面 (Rev.2.5n): the pinned dedicated session id (idempotent ensure, cross-restart stable) — the ONLY openSession target of the sidebar 对外智能体 row. displayName drives the session title (R10 linkage); workspace is the real 对外工作区 path (Q5 closed: default <dataDir>/a2a-workspace, idempotent ensure); workspaceId = its workspace-registry id (对外工作区归属, 用户裁定 2026-12-29 — client filters that folder node from the user-session tab).',
			invocation: { kind: 'direct' },
			parameters: [],
			result: codec(z.object({
				sessionId: z.string().nullable(),
				displayName: z.string(),
				workspace: z.string().nullable(),
				workspaceId: z.string().nullable(),
			}).passthrough(), PACKAGE + '#edgeCollab/edgeSession:result', {
				type: 'object',
				properties: { sessionId: { type: ['string', 'null'] }, displayName: { type: 'string' }, workspace: { type: ['string', 'null'] }, workspaceId: { type: ['string', 'null'] } },
				required: ['displayName'],
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/ensureThreadSession',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'ensureThreadSession',
			description: 'F1 (2026-12-29): 树行点击未绑定线程先补绑定再导航中区——物化/复用/重建该线程的协作会话（宿主 ensureThreadSession：复用活绑定/清理用户删除的死绑定/首建落对外工作区 path 键控行 + attachSession 服务端登记自愈），返回 { sessionId }。不可绑定 throw（调用方 catch 降级仅同步右栏语境）。',
			invocation: { kind: 'direct' },
			parameters: [
				{ name: 'threadKey', wire: 'threadKey', description: 'The thread ledger key to bind/materialize a collaboration session for.', source: 'json', codec: codec(z.string(), PACKAGE + '#edgeCollab/ensureThreadSession:parameter.threadKey', { type: 'string' }) },
				{ name: 'opts', wire: 'opts', description: 'Optional { peerName, subject } — titles the created session (peer display name + thread subject).', source: 'json', codec: codec(z.object({ peerName: z.string().nullable().optional(), subject: z.string().nullable().optional() }).passthrough().nullable().optional(), PACKAGE + '#edgeCollab/ensureThreadSession:parameter.opts', { type: ['object', 'null'] }) },
			],
			result: codec(z.object({
				sessionId: z.string(),
			}).passthrough(), PACKAGE + '#edgeCollab/ensureThreadSession:result', {
				type: 'object',
				properties: { sessionId: { type: 'string' } },
				required: ['sessionId'],
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/directory',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'directory',
			description: 'List every contact from the local contacts book for the 通讯录 sidebar panel.',
			invocation: { kind: 'direct' },
			parameters: [],
			result: codec(directoryResult, PACKAGE + '#edgeCollab/directory:result', RESULT_DIRECTORY_JSON),
		},
		{
			id: 'edgeCollab/thread',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'thread',
			description: 'One contact\'s full A2A envelope trail (inbox + archived + sent filtered to the contact, ts-sorted).',
			invocation: { kind: 'direct' },
			parameters: [
				{
					name: 'deviceId',
					wire: 'deviceId',
					description: 'The contact device whose envelopes to render.',
					source: 'json',
					// NOTE: parameter codecs decode args[wire] — the bare value
					// (dsh-api-gateway resolveParameter), NOT a {deviceId} wrapper.
					codec: codec(z.string(), PACKAGE + '#edgeCollab/thread:parameter.deviceId', { type: 'string' }),
				},
			],
			result: codec(threadResult, PACKAGE + '#edgeCollab/thread:result', RESULT_THREAD_JSON),
		},
		{
			id: 'edgeCollab/queueList',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'queueList',
			description: '任务队列聚合视图 (2026-12-21): one read-only row per thread from the thread ledger + the local envelope ledger + pipeline mirrors (status queued/running/receipt/done/expired/aborted/failed; source self/peer; last event + timestamp). Pure aggregation — never reorders or intervenes in execution.',
			invocation: { kind: 'direct' },
			parameters: [],
			result: codec(z.object({
				selfName: z.string(),
				ledgerOk: z.boolean(),
				ledgerReason: z.string().nullable(),
				items: z.array(z.object({
					threadKey: z.string(),
					subject: z.string(),
					source: z.string(),
					peerDeviceId: z.string().nullable(),
					peerName: z.string().nullable(),
					sessionId: z.string().nullable(),
					status: z.string(),
					lastEvent: z.string().nullable(),
					lastAt: z.string().nullable(),
				}).passthrough()),
			}).passthrough(), PACKAGE + '#edgeCollab/queueList:result', {
				type: 'object',
				properties: {
					selfName: { type: 'string' },
					ledgerOk: { type: 'boolean' },
					ledgerReason: { type: ['string', 'null'] },
					items: { type: 'array', items: { type: 'object', additionalProperties: true } },
				},
				required: ['items'],
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/queueSnapshot',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'queueSnapshot',
			description: '任务队列快照 (Rev.2.12, 2026-12-29): 发/收 双列表 for the right-rail 任务队列 tabs（发 tab 在前）——outbound rows {threadKey, subject, peerName, peerDeviceId, sessionId, status(已知状态链), lastAt}, inbound rows 同形（待处理=inbox 到达序 + 处理中段）。诚实降级：无排队位数。Pure aggregation.',
			invocation: { kind: 'direct' },
			parameters: [],
			result: codec(z.object({
				selfName: z.string(),
				selfDeviceId: z.string().nullable(),
				outbound: z.array(z.object({
					envelopeId: z.string(),
					threadKey: z.string(),
					subject: z.string(),
					content: z.string().optional(),
					sessionName: z.string().optional(),
					peerName: z.string().nullable(),
					peerDeviceId: z.string().nullable(),
					sessionId: z.string().nullable(),
					status: z.string(),
					lastEvent: z.object({
						code: z.string(),
						label: z.string(),
						at: z.string().nullable(),
					}).passthrough().optional(),
					lastAt: z.string().nullable(),
				}).passthrough()),
				inbound: z.array(z.object({
					envelopeId: z.string(),
					threadKey: z.string(),
					subject: z.string(),
					content: z.string().optional(),
					sessionName: z.string().optional(),
					peerName: z.string().nullable(),
					peerDeviceId: z.string().nullable(),
					sessionId: z.string().nullable(),
					activityText: z.string().nullable().optional(),
					tokens: z.number().nullable().optional(),
					status: z.string(),
					lastEvent: z.object({
						code: z.string(),
						label: z.string(),
						at: z.string().nullable(),
					}).passthrough().optional(),
					lastAt: z.string().nullable(),
				}).passthrough()),
			}).passthrough(), PACKAGE + '#edgeCollab/queueSnapshot:result', {
				type: 'object',
				properties: {
					selfName: { type: 'string' },
					selfDeviceId: { type: ['string', 'null'] },
					outbound: { type: 'array', items: { type: 'object', additionalProperties: true } },
					inbound: { type: 'array', items: { type: 'object', additionalProperties: true } },
				},
				required: ['outbound', 'inbound'],
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/threadIndex',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'threadIndex',
			description: '双视角会话索引 (specs/012 §1): one row per thread {threadKey, initiator self/peer, peerDeviceId, peerName, subject, status, lastEvent, lastAt, sessionId, sessionOrigin} — thread ledger ∪ local envelope ledger union; the sidebar inbox groups consume initiator=peer rows anchored on agentSessionIds (the pinned 对外 session set), the contacts panel filters its list to initiator=self counterparties. Pure aggregation.',
			invocation: { kind: 'direct' },
			parameters: [],
			result: codec(z.object({
				selfName: z.string(),
				selfDeviceId: z.string().nullable(),
				ledgerOk: z.boolean(),
				ledgerReason: z.string().nullable(),
				agentSessionIds: z.array(z.string()).optional(),
				items: z.array(z.object({
					threadKey: z.string(),
					initiator: z.string(),
					initiatorSource: z.string().nullable(),
					peerDeviceId: z.string().nullable(),
					peerName: z.string().nullable(),
					subject: z.string(),
					sessionId: z.string().nullable(),
					sessionOrigin: z.enum(['a2a', 'user']).nullable().optional(),
					state: z.string(),
					status: z.string(),
					lastEvent: z.string().nullable(),
					lastAt: z.string().nullable(),
				}).passthrough()),
			}).passthrough(), PACKAGE + '#edgeCollab/threadIndex:result', {
				type: 'object',
				properties: {
					selfName: { type: 'string' },
					selfDeviceId: { type: ['string', 'null'] },
					ledgerOk: { type: 'boolean' },
					ledgerReason: { type: ['string', 'null'] },
					agentSessionIds: { type: 'array', items: { type: 'string' } },
					items: { type: 'array', items: { type: 'object', additionalProperties: true } },
				},
				required: ['items'],
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/markThreadRead',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'markThreadRead',
			description: 'Archive UNREAD envelopes from this contact into .processed (panel-side read = agent-side consume semantics). With threadId, only THAT thread is consumed (two-level structure).',
			invocation: { kind: 'direct' },
			parameters: [
				{
					name: 'deviceId',
					wire: 'deviceId',
					description: 'The contact device whose unread envelopes to consume.',
					source: 'json',
					codec: codec(z.string(), PACKAGE + '#edgeCollab/markThreadRead:parameter.deviceId', { type: 'string' }),
				},
				{
					name: 'threadId',
					wire: 'threadId',
					description: 'Thread key to consume ("" = consume the whole contact).',
					source: 'json',
					codec: codec(z.string().nullable().optional(), PACKAGE + '#edgeCollab/markThreadRead:parameter.threadId', { type: ['string', 'null'] }),
				},
			],
			result: codec(z.object({ contactDeviceId: z.string(), moved: z.number() }).passthrough(), PACKAGE + '#edgeCollab/markThreadRead:result', {
				type: 'object',
				properties: { contactDeviceId: { type: 'string' }, moved: { type: 'number' } },
				required: ['contactDeviceId', 'moved'],
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/peerActivity',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'peerActivity',
			description: 'Peer execution-activity signal (progress visibility). The live peer channel lands with the P3 data plane — honest unknown until then.',
			invocation: { kind: 'direct' },
			parameters: [
				{ name: 'contactDeviceId', wire: 'contactDeviceId', description: 'The contact device to inspect.', source: 'json', codec: codec(z.string(), PACKAGE + '#edgeCollab/peerActivity:parameter.contactDeviceId', { type: 'string' }) },
			],
			result: codec(z.object({
				status: z.string(),
				lastActivity: z.string().nullable(),
				busy: z.boolean(),
				recent: z.array(z.object({ cmd: z.string(), at: z.string().nullable() }).passthrough()),
			}).passthrough(), PACKAGE + '#edgeCollab/peerActivity:result', {
				type: 'object',
				properties: {
					status: { type: 'string' },
					lastActivity: { type: ['string', 'null'] },
					busy: { type: 'boolean' },
					recent: { type: 'array', items: { type: 'object', properties: { cmd: { type: 'string' }, at: { type: ['string', 'null'] } }, required: ['cmd'], additionalProperties: true } },
				},
				required: ['status', 'busy', 'recent'],
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/deliveryStatus',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'deliveryStatus',
			description: 'Delivery status of OUR sent envelopes from the local SENT ledger delivered marks (LAN 数据面受理回执: peer HTTP 200 → delivered=true; read slot reserved, not forged).',
			invocation: { kind: 'direct' },
			parameters: [
				{ name: 'contactDeviceId', wire: 'contactDeviceId', description: 'The contact whose sent-to-them envelopes to look up.', source: 'json', codec: codec(z.string(), PACKAGE + '#edgeCollab/deliveryStatus:parameter.contactDeviceId', { type: 'string' }) },
				{ name: 'ids', wire: 'ids', description: 'Our sent envelope ids to look up (max 50).', source: 'json', codec: codec(z.array(z.string()), PACKAGE + '#edgeCollab/deliveryStatus:parameter.ids', { type: 'array', items: { type: 'string' } }) },
			],
			result: codec(z.object({ statuses: z.array(z.object({ id: z.string(), delivered: z.boolean(), read: z.boolean() }).passthrough()) }).passthrough(), PACKAGE + '#edgeCollab/deliveryStatus:result', {
				type: 'object',
				properties: {
					statuses: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, delivered: { type: 'boolean' }, read: { type: 'boolean' } }, required: ['id', 'delivered', 'read'], additionalProperties: true } },
				},
				required: ['statuses'],
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/approvalList',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'approvalList',
			description: '审批面 (P1 of 002-2, 选型 5): pending approval cards + closed history for the 待办 block. badge = pending count (sidebar 对外智能体 pin badge). Pure ledger aggregation, zero model calls.',
			invocation: { kind: 'direct' },
			parameters: [],
			result: codec(z.object({
				selfName: z.string(),
				badge: z.number(),
				pending: z.array(z.object({
					approvalId: z.string(),
					type: z.string(),
					risk: z.string(),
					status: z.string(),
					threadKey: z.string(),
					envelopeId: z.string().nullable(),
					fromDeviceId: z.string().nullable(),
					from: z.string().nullable(),
					summary: z.string().nullable(),
					requestedAt: z.string().nullable(),
					expiresAt: z.number().nullable(),
				}).passthrough()),
				closed: z.array(z.object({
					approvalId: z.string(),
					status: z.string(),
					summary: z.string().nullable(),
					requestedAt: z.string().nullable(),
					decidedAt: z.string().nullable(),
					decidedVia: z.string().nullable(),
					reason: z.string().nullable(),
				}).passthrough()),
			}).passthrough(), PACKAGE + '#edgeCollab/approvalList:result', {
				type: 'object',
				properties: {
					selfName: { type: 'string' },
					badge: { type: 'number' },
					pending: {
						type: 'array',
						items: {
							type: 'object',
							properties: {
								approvalId: { type: 'string' },
								type: { type: 'string' },
								risk: { type: 'string' },
								status: { type: 'string' },
								threadKey: { type: 'string' },
								envelopeId: { type: ['string', 'null'] },
								fromDeviceId: { type: ['string', 'null'] },
								from: { type: ['string', 'null'] },
								summary: { type: ['string', 'null'] },
								requestedAt: { type: ['string', 'null'] },
								expiresAt: { type: ['number', 'null'] },
							},
							additionalProperties: true,
						},
					},
					closed: { type: 'array', items: { type: 'object', additionalProperties: true } },
				},
				required: ['badge', 'pending', 'closed'],
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/approvalDecide',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'approvalDecide',
			description: '审批决策 (P1): record the human verdict (approved/rejected) on one approval card; rejected envelopes are archived to .processed (best-effort) so the auto-reply lane never auto-processes them.',
			invocation: { kind: 'direct' },
			parameters: [
				{ name: 'approvalId', wire: 'approvalId', description: 'The approval card id (apr-*).', source: 'json', codec: codec(z.string(), PACKAGE + '#edgeCollab/approvalDecide:parameter.approvalId', { type: 'string' }) },
				{ name: 'decision', wire: 'decision', description: "'approved' or 'rejected'.", source: 'json', codec: codec(z.string(), PACKAGE + '#edgeCollab/approvalDecide:parameter.decision', { type: 'string' }) },
			],
			result: codec(z.object({
				ok: z.boolean(),
				reason: z.string().nullable().optional(),
				record: z.any().nullable().optional(),
			}).passthrough(), PACKAGE + '#edgeCollab/approvalDecide:result', {
				type: 'object',
				properties: { ok: { type: 'boolean' }, reason: { type: ['string', 'null'] }, record: { additionalProperties: true } },
				required: ['ok'],
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/edgePrompt',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'edgePrompt',
			description: '对外会话窗发送 (P2.5 #5): relay the center-composer text into our own 对外 reply session via sessionController.prompt (same channel as the poller nudge — zero new protocol). Honest failure, never silent.',
			invocation: { kind: 'direct' },
			parameters: [
				{ name: 'text', wire: 'text', description: 'Composer text (trimmed, max 8000 chars).', source: 'json', codec: codec(z.string(), PACKAGE + '#edgeCollab/edgePrompt:parameter.text', { type: 'string' }) },
			],
			result: codec(z.object({
				ok: z.boolean(),
				sessionId: z.string().nullable().optional(),
				reason: z.string().nullable().optional(),
			}).passthrough(), PACKAGE + '#edgeCollab/edgePrompt:result', {
				type: 'object',
				properties: { ok: { type: 'boolean' }, sessionId: { type: ['string', 'null'] }, reason: { type: ['string', 'null'] } },
				required: ['ok'],
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/threadSend',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'threadSend',
			description: '联系人线程 composer 发送 (Rev.2.5k): write one user message (from=user-via-edge, role=user) into the local ledger (SENT-side envelope file + outbox pending forward) so thread() renders it as an own-side bubble; seeds the contacts book so the tree shows the thread. Peer forwarding lands with the P3 data plane. Honest failure: local write errors are thrown, never swallowed.',
			invocation: { kind: 'direct' },
			parameters: [
				{ name: 'deviceId', wire: 'deviceId', description: 'The contact device this message is addressed to.', source: 'json', codec: codec(z.string(), PACKAGE + '#edgeCollab/threadSend:parameter.deviceId', { type: 'string' }) },
				{ name: 'threadKey', wire: 'threadKey', description: 'Thread key to append to ("" = new unnamed thread).', source: 'json', codec: codec(z.string(), PACKAGE + '#edgeCollab/threadSend:parameter.threadKey', { type: 'string' }) },
				{ name: 'body', wire: 'body', description: 'Message text (trimmed, max 8000 chars).', source: 'json', codec: codec(z.string(), PACKAGE + '#edgeCollab/threadSend:parameter.body', { type: 'string' }) },
				{ name: 'displayName', wire: 'displayName', description: 'Optional contact display name to seed the contacts book with (shown in the tree).', source: 'json', codec: codec(z.string().nullable().optional(), PACKAGE + '#edgeCollab/threadSend:parameter.displayName', { type: ['string', 'null'] }) },
			],
			result: codec(z.object({
				ok: z.boolean(),
				id: z.string(),
				threadId: z.string().nullable(),
				path: z.string(),
			}).passthrough(), PACKAGE + '#edgeCollab/threadSend:result', {
				type: 'object',
				properties: { ok: { type: 'boolean' }, id: { type: 'string' }, threadId: { type: ['string', 'null'] }, path: { type: 'string' } },
				required: ['ok', 'id', 'path'],
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/pipelineStatus',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'pipelineStatus',
			description: 'Live processing-pipeline state for BOTH sides (pure in-process event mirror — zero model calls): phase queued/running/idle, durable queue depth, and the latest thinking/exec fragments from the session event stream.',
			invocation: { kind: 'direct' },
			parameters: [
				{ name: 'contactDeviceId', wire: 'contactDeviceId', description: 'The contact device whose mirrored pipeline file to read (peer side; P3).' , source: 'json', codec: codec(z.string(), PACKAGE + '#edgeCollab/pipelineStatus:parameter.contactDeviceId', { type: 'string' }) },
			],
			result: codec(z.object({
				self: z.any().nullable(),
				peer: z.any().nullable(),
			}).passthrough(), PACKAGE + '#edgeCollab/pipelineStatus:result', {
				type: 'object',
				properties: { self: {}, peer: {} },
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/discoveryList',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'discoveryList',
			description: 'P3 发现页数据源: LAN discovery cache snapshot with per-device trust state (unpaired devices appear ONLY here, never in the contacts book).',
			invocation: { kind: 'direct' },
			parameters: [],
			result: codec(z.object({
				available: z.boolean(),
				self: z.any().nullable(),
				peers: z.array(z.any()),
			}).passthrough(), PACKAGE + '#edgeCollab/discoveryList:result', {
				type: 'object',
				properties: { available: { type: 'boolean' }, self: { type: ['object', 'null'], additionalProperties: true }, peers: { type: 'array', items: { type: 'object', additionalProperties: true } } },
				required: ['available', 'peers'],
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/pairInitiate',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'pairInitiate',
			description: 'P3 发起配对: signed pair_request to a discovered peer (dataplane pair endpoint); the peer answers with a pairing approval card carrying its device fingerprint for out-of-band TOFU comparison.',
			invocation: { kind: 'direct' },
			parameters: [
				{ name: 'deviceId', wire: 'deviceId', description: 'The discovered peer device to pair with.', source: 'json', codec: codec(z.string(), PACKAGE + '#edgeCollab/pairInitiate:parameter.deviceId', { type: 'string' }) },
				{ name: 'purpose', wire: 'purpose', description: 'Human-readable purpose statement shown on the peer approval card.', source: 'json', codec: codec(z.string().optional(), PACKAGE + '#edgeCollab/pairInitiate:parameter.purpose', { type: 'string' }) },
			],
			result: codec(z.object({
				ok: z.boolean(),
				requestId: z.string().optional(),
				reason: z.string().optional(),
				reused: z.boolean().optional(),
			}).passthrough(), PACKAGE + '#edgeCollab/pairInitiate:result', {
				type: 'object',
				properties: { ok: { type: 'boolean' }, requestId: { type: 'string' }, reason: { type: 'string' }, reused: { type: 'boolean' } },
				required: ['ok'],
				additionalProperties: true,
			}),
		},
		{
			id: 'edgeCollab/capabilityCard',
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method: 'capabilityCard',
			description: 'P3 能力声明: our own AgentCard v1.0 + resource-center ViewModel (single data source behind the capability view and the discovery announce summary).',
			invocation: { kind: 'direct' },
			parameters: [],
			result: codec(z.object({
				available: z.boolean(),
				card: z.any().nullable(),
				view: z.any().nullable(),
			}).passthrough(), PACKAGE + '#edgeCollab/capabilityCard:result', {
				type: 'object',
				properties: { available: { type: 'boolean' }, card: { type: ['object', 'null'], additionalProperties: true }, view: { type: ['object', 'null'], additionalProperties: true } },
				required: ['available'],
				additionalProperties: true,
			}),
		},
	],
}

// ── 0.3.0-next 阶段 A：M0 契约 RPC（profile/capability/environment/runtime/
// pairing/sync/node/conflict/migration）。方法名含点，调用 service 原型同名
// 方法 → host.moduleRpc；参数为单个对象 params，结果为对象（错误经网关抛出）。
const M0_PARAM_JSON = { type: 'object', additionalProperties: true }
const M0_RESULT_JSON = { type: 'object', additionalProperties: true }
for (const method of RPC_METHODS) {
	if (!TYPERT.model.services[0].members.some((m) => m.name === method)) {
		TYPERT.model.services[0].members.push({
			kind: 'method',
			name: method,
			signature: '@Remote async ' + method + '(params?: Record<string, unknown>): Promise<Record<string, unknown>>',
			summary: '0.3.0-next M0 RPC ' + method + '（薄转发 host.moduleRpc；未支持项显因错误，不伪装成功）。',
		})
	}
	if (!TYPERT.invocations.some((i) => i.method === method)) {
		TYPERT.invocations.push({
			id: 'edgeCollab/' + method,
			service: 'edgeCollab',
			namespace: 'edgeCollab',
			method,
			description: 'M0 契约 RPC ' + method + '（阶段 A 集成：多身份/能力源/运行时/配对；未支持项显因错误）。',
			invocation: { kind: 'direct' },
			parameters: [{
				name: 'params', wire: 'params', description: 'M0 请求参数对象。', source: 'json',
				codec: codec(z.object({}).passthrough().optional(), PACKAGE + '#edgeCollab/' + method + ':parameter.params', M0_PARAM_JSON),
			}],
			result: codec(z.object({}).passthrough(), PACKAGE + '#edgeCollab/' + method + ':result', M0_RESULT_JSON),
		})
	}
}
