# dsh-edge-collab 隔离声明（isolation.md）

定版 2026-12-29 · 适用 dsh CLI 0.2.1-rc.5（本机运行版）。
证据源码根：`<dsh-install-root>/node_modules/@deepseek-ai/dsh/`（下称 `$DSH`），
插件内文件以 `lib/`、`test/` 相对路径引用，行号为本仓库当前版本。

## 0. 结论一句话

外部协作智能体的执行面 = 「对外工作区内的文件读写/搜索 + 复用宿主已装插件技能与白名单工具」：
0.2.25 用户拍板后，现代宿主 preset 复用本体已装包行（tool-fs-search 的 glob/grep、
skill-filesystem + tool-skill 的技能目录/加载、tool-document 的 document_render），
单份安装不复制；所有工具调用经插件层 `tools/pre-execute` 守卫**默认拒绝 + 白名单**放行，
路径类参数按「对外工作区 + 随信附件目录」围栏；未列名工具（宿主机 shell/终端/后台、
联网、子智能体、跨机代理、插件管理/市场、cordis 自省、交互提问）一律拒绝且零审批弹窗。
`tools/pre-execute` 的会话归属含 header.agentPreset / 父会话链继承，子会话同样受围栏约束。
工作区外读写没有任何「批准放行」路径（sandbox_permissions 升格链硬关闭）。

## 1. 强制层（机制保证，不依赖模型服从）

### 1.1 工具面收敛（preset 剔除）

- `edge-collab-agent` 预设 plugins 最终成员（0.2.25 modern）：persona / agent-instructions /
  time-context / edge-collab-bridge（`@local/dsh-edge-collab/preset-bridge`，preset 作用域桥：
  动态联系人/协议上下文 + `a2a_send` / `a2a_contacts_list` 工具）/ tool-fs /
  tool-fs-search（glob/grep，path 围栏）/ skill-filesystem + tool-skill（复用宿主已装技能，
  单份安装）/ tool-document（document_render 围栏；convert/recalculate 守卫拒绝）/
  command-goal / tool-goal / planning 组 / compaction 组 / tool-todo / present。
  legacy 旧宿主保持原最小面（不追加新行）。
- 0.2.25 守卫策略（`isolationGateDecision`）：①升格参数 deny；②弹窗倾向工具（宿主机 shell/
  终端/跨主机传输/联网）deny；③结果回报回合禁本机写；④白名单 allowlist（read/read_image/
  write/edit/apply_patch、glob/grep、skill、document_render、a2a_*、workspace_info、
  goal/todo/plan/present）之外的任何工具默认 deny；⑤路径围栏：读写按对外工作区（读含
  a2a-files），glob/grep 的 path（相对按工作区解析）、document_render 的 input、
  apply_patch input 内 Add/Update/Delete/Move 路径逐一 containment，越界/fail-closed deny。
  拒绝全部走 deny（人话理由、结构化日志 isolation_guard_deny、零 approval/request）。
  **声明源（2026-12-30 方案 A）**：静态 `preset-edge-collab` patch 行已从 `cordis.patch.yml` /
  `deploy/*.yml` 移除，改由插件运行时自适应注册——新宿主经 `agentPresets.register`
  登记 `lib/preset-definition.mjs` 的 modern definition；旧 Desktop 2.0.4（dsh 0.1.2）写文件式
  `$DSH_HOME/.agent-presets/edge-collab-agent/{preset.yml,agent.cordis.yml}`（模板
  `presets/legacy-0.1/`）。旧宿主降级差异：无 `dsh-tool-present`（剔除 present 行，模型少一个
  present 工具）；`dsh-persona` 用 `text` 等价提示词；`dsh-tool-fs` 0.1.2 无
  read/readImage/write/edit 开关（恒全量 read/write/edit，故不写 config）——legacy 老宿主
  维持 0.2.24 最小面（不含 0.2.25 新增的搜索/技能/文档行）；modern 宿主的 0.2.25 复用行
  仍受同一 pre-execute 默认拒绝+路径围栏约束（见下 §1.1 守卫策略）。
- 整行剔除（原成员 → 理由）：

| 剔除成员（modern；legacy 仍全部剔除） | 理由 |
| --- | --- |
| tool-bash / tool-pwsh / tool-terminal | 完整 shell／终端＝全盘读写+进程面+审批弹窗来源 |
| delegation 组（tool-subagent-control / list-agents / tool-subagent spawn / fork / agent-team） | 子智能体派生面（子会话继承 preset 已纳入围栏，但工具本身仍禁止暴露） |
| tool-web | 任意 URL fetch＝数据外传通道 |
| tool-ask-user | 协作线程无人值守，禁止向用户提问（P0-4） |
| plugin-manager / plugin-market / tool-cordis | 改宿主配置/装插件/运行时自省 |
| aios-sandbox host_shell / host_file_transfer / sandbox_shell | 宿主机命令/跨主机传输 |
| tool-fs-search / skill-filesystem + tool-skill / tool-document（仅 modern 0.2.25 复用） | 复用本体已装包（不复制）；glob/grep path、document_render input 经路径围栏，document_convert/recalculate 仍拒绝 |

- 剔除后模型剩余工具 = tool-fs 四件（read/read_image/write/edit）+ 协作专用两件
  （`a2a_send` / `a2a_contacts_list`，均经 preset 作用域桥只触达插件本地协作信封/联系人簿，
  无 shell、无网络、无任意文件路径）+ goal/todo/plan-mode/present/compaction——全部为会话内
  状态、本地交互或插件受控协作通道，无 shell、无网络、无派生执行体。桥插件只在 preset
  作用域注册（`dsh-system-prompt` / `dsh-tools` 按 scope 过滤），用户原生会话零注入。
- 申报：剔除同时关闭的执行面 = shell 执行、宿主搜索、技能注入、子智能体派生、网络
  fetch。协作收发本身不依赖其中任何一项（走插件 RPC 与数据面，非模型工具）。

### 1.2 写围栏（fs-sandbox 机制强制）

- `ctx.fs` = SandboxedFileSystem：`$DSH/node_modules/@deepseek-ai/dsh-base/cordis.patch.yml:518-520`
  （fs-sandbox host 行）；`$DSH/.../@deepseek-ai/dsh-fs-sandbox/lib/index.js:68-76`
  "Registers as ctx.fs … loading it INSTEAD OF dsh-fs-local, together with a
  ctx.sandboxPolicy, is the whole swap"。
- 三模式 read-only / workspace-write / danger-full-access（dsh-sandbox-policy
  SANDBOX_MODES）；dsh-base 缺省 `mode: workspace-write`、`workspaceRoot: process.cwd()`
  （`$DSH/.../dsh-base/cordis.patch.yml:243-247`）。
- 会话级解析：`resolve()` 返回 `workspaceRoot: session.header.cwd ?? 配置根`
  （dsh-sandbox-policy resolve）。本插件 create 一律带 `workspaceId=对外工作区 registry id`
  （lib/index.js ensureEdgeSession create 落点段；dsh-workspace attach 校验
  session cwd === workspace.path），故 workspace-write 的写边界 = 对外工作区目录。
- per-call fence：tool-fs 的 write/edit 每次调用先 `resolvePolicy` 再把 sandboxPolicy
  传入 `ctx.fs.writeText/editText`（`$DSH/.../dsh-tool-fs/lib/index.js:605-610, 749-758`）；
  fs-sandbox `checkedTarget` 做 canonicalize-then-contain，拒绝抛结构化
  `FS_SANDBOX_DENIED`（`$DSH/.../dsh-fs-sandbox/lib/index.js:149-166`）；
  `writableRoots = {policy.workspaceRoot, /tmp, os.tmpdir()}`（`$DSH/.../dsh-sandbox/lib/index.js:166-174`）。
- 结论：模型写/编辑只能落在「对外工作区 + 平台临时目录」；越界写返回模型可见的
  `[sandbox: …]` 拒绝标记（tool-fs mapError，`$DSH/.../dsh-tool-fs/lib/index.js:1158-1174`）。

### 1.3 会话落点守卫（插件层强制，本批新增）

- **pin 复用必须 cwd 落点验证**：ensureEdgeSession 复用（内存 pin 与账本 pin 两路）前，
  比对会话 cwd 与实际对外工作区 path——path 键控语义下 = 本实例自己的 registry
  行 path（workspaceRoot 同根），而非任何同名外来行（lib/index.js 隔离守卫段；
  2026-12-29 裁定升级：workspace 身份按 resolved path 键控，同 title 多行共存合法）。
  list 行自带 cwd（`$DSH/.../dsh-api-session-controller/lib/index.js:2127-2132` listFields），
  零额外开销。不匹配 → 弃钉并连带清 edgeWorkspaceId/edgeSessionCwd（防回退链继承外来
  工作区锚），大声 warn `ISOLATION: … discarding stale … pin`，随后重建于对外工作区。
- **cwd 回退收紧**：回退链不再从用户会话堆推导 cwd（uiWorkspaceCwdOf 已移除），只认
  registry 锚、账本钉存 edgeSessionCwd、workspaceRoot 三者（lib/index.js create 落点段）。
- 本机实证（pure-a 裸启动，2026-12-29）：前架构期遗产 pin（session-73b0d950…，cwd=
  `<legacy-user-workspace>`、已归档、standard 预设）被守卫弃钉，新会话 CREATED 并钉存于对外
  工作区（pure-a17 日志）；净场后 a19 重启零 ISOLATION、零 nudge failed、quiet reuse。
- 预设声明面由 E9 约定测试固化：断言预设不含 4 个 shell 门控成员 + 上表全部越界
  执行面，且 deploy/patch-fragment.yml 双侧一致（test/approval-engine.test.mjs E9）。

### 1.4 数据面（对端不可控路径）

- **线程会话 create 闸豁免面（Rev.2.7，2026-12-29 用户裁定①）**：A5② 5min create
  闸只护 ensureEdgeSession 置顶路径（防 blank-reap 循环）；ensureThreadSession
  自建路由豁免——该路径为自管理生命周期（首封建、后续复用），只能被插件自身的
  协作信封到达路径触达，模型无任何工具可主动调用它；豁免面窄且可审计。
- **置顶会话结果回报注入面（Rev.2.10，2026-12-29 用户裁定）**：user-initiated
  线程的回复信封 admitted（审批门后）时，插件向置顶会话 queue 一条紧凑结果回报
  （线程主题+回复摘要，「知情即可」语义）。触发条件=对端来信+本侧发起线程+审批
  流走完，全部为对端/用户行为驱动的被动路径；peer-initiated 流量零播报置顶
  （spec Rev.2.10 第 2 条）。注入内容仅含信封正文摘要（≤300 字/封），不携带
  账本/簿内其他数据。

- 入站文件名 = 服务端自算 sha256 hex：lib/dataplane.mjs:208（digest('hex')）、:211
  （`join(root, sha + '.bin')`）——对端不控制任何路径分量，写盘只落 cfg.filesRoot。
- GET 文件读按目录枚举名匹配 8-hex 前缀（lib/dataplane.mjs:229-237），URL 不进入
  文件系统拼接。
- **审批决定 UI-only**：approvalDecide 是 typert RPC 面（lib/typert.host.js:596-603
  描述符），唯一调用方 = web UI（lib/client.js:2395 approvalDecideFlow；CLIENT_DESCRIPTORS
  登记 :3412-3415）。模型工具面不含任何 RPC 方法名
  入口；tool-web 剔除后模型无网络面，无法触达 gateway——「会话内模型自批」不可达。
- **审批门语义=知情可视化+例外裁决，非全量许可闸（Rev.2.11，2026-12-29 用户裁定
  「特殊情况再批准，基本操作不弹批准」）**：默认全直通——智能体在沙箱围栏内能满足
  的请求（对话/问答/计算/读写对外工作区/任务执行/回复）零卡直接处理，围栏内没有
  需要人裁决的动作。卡片仅剩三类例外：①信封显式标记（high_risk_op/destructive/
  outside_workspace_data，`gateExceptionFlags` yml 可配）；②围栏拒绝转知情卡
  （FS_SANDBOX_DENIED→raiseFenceCard：只承载知情，批准/拒绝不改变任何执行结果，
  围栏本身才是强制）；③配对/信任变更（pair 服务自带卡片）。直通≠放权：直通类
  信件的处理面无执行工具（tool-bash/skill/delegation/web 仍整行剔除，见 preset
  申报），写面仍被 fs-sandbox fence 锁死在对外工作区+临时目录——围栏是唯一强制，
  审批门只做例外裁决与知情可视化。M1/E8 noReply 收窄与绝对发起者对账拦截随默认
  直通退役（对端伪造线程归属在围栏内已无可窃取面；例外旗仍硬拦）。
- 插件**模型工具面收敛**（D1/D2，2026-12-29 第 4 轮修复；2026-12-30 工作区新语义
  修订一处）：全局插件原本零 `tools.register`；工作区新语义后新增唯一例外——全局
  只读信息工具 `a2a_edge_workspace_info`（见 §1.5，无 shell/网络/写面，语义=内部
  会话知情）。预设作用域工具面不变：`edge-collab-agent` 经 `lib/preset-bridge.mjs`
  注册两件受控工具——`a2a_send`（参数 target/body/可选 subject/no_reply/例外旗；
  执行走 `dispatchParsedSend` 同一信封装配/去重/生命周期/日志链，只写本插件
  SENT+outbox 信封文件）与 `a2a_contacts_list`（只读联系人簿 + 信任态）。
  二者不暴露任意文件路径/shell/网络；`a2a_edge_workspace_info` 对外部智能体
  执行面零影响（对端沙箱内预设不含它，见 §1.5 收尾）。

### 1.5 对外工作区专用语义（2026-12-30 用户裁定，工作区新语义）

裁定两点：**A. 新建会话的工作区不准是对外工作区**（专用——只允许 edge-collab
会话用它）；**B. 内部智能体（用户普通会话）应知晓对外工作区的位置、作用、用法，
谨慎使用**。

- **A 的落点 = client 侧原生拦截（非覆盖式合成）**：宿主 `uiWorkspace.startSession`
  的原生目标解析序为 `workspaceId ?? currentWorkspaceId ?? recentWorkspace`
  （`$DSH/.../@deepseek-ai/dsh-client-ui-workspace/lib/client.js:1500-1532`）——用户在
  edge 会话（当前工作区=对外工作区）点「新建会话」时 target=对外工作区，标准会话
  会落进对外工作区（r12 G2/r13 实证），且该路径 create 失败正是「新建会话失败」
  toast 的来源（`openWorkspaceSession` catch → `createFailed` →
  `toast.createFailed`「新建会话失败：{message}」，同文件 :1484/:4654/:4836）。
  插件 client（`lib/client.js`）在 `uiWorkspace` 服务实例上包装 `startSession`
  （`armNewSessionGuard`；侧栏按钮/快捷键 session.new/工作区浏览器全部经实例属性
  调用同一方法，一处拦截全覆盖），**仅当宿主将命中的 target 是对外工作区时**改写为
  显式非对外工作区 id（判定口径：own registry id / path 尾段 `a2a-workspace` /
  title「对外工作区」，与 `lib/workspace-info.mjs isEdgeWorkspaceRow` 同词）；
  默认工作区按宿主 recentWorkspace 语义（updatedAt 最新，回退 createdAt）在非对外
  行里选。其余情形零干预（原生行为原样）；registry 未就绪/只有对外工作区可落时
  放行并如实 warn（`ui_new_session_no_default`），改写打点
  `ui_new_session_redirect`。包装不触 `openSession`（入口熄灯/回 edge 语义 r22
  口径零回归）；改写走原生 API（显式 workspaceId 直传 startSession），不自建会话、
  不换导航链。**诚实申报**：这是 UI/插件层拦截，非宿主机制强制——宿主无
  「工作区黑名单」配置位；机制保证仍是 §1.2/§1.3（edge 会话由插件 create 于对外
  工作区并 cwd 校验，普通会话由本守卫不再路由进去）。
- **B 的落点 = 全局只读信息工具 `a2a_edge_workspace_info`**（`lib/index.js`
  defineTool 经宿主 dsh-tools 全局注册，非 preset 作用域；语义真源
  `lib/workspace-info.mjs`）：返回对外工作区绝对路径（`workspaceRoot` 按
  home-paths 口径归一，$DSH_HOME 优先）、用途说明、使用守则（协作在途产物勿删改、
  交换文件放本目录并在协作会话说明、普通任务用默认工作区）、谨慎使用声明；可选
  `list:true` 只读列目录顶层条目（深度 1、条目硬上限 200、零写入零删除；不可读
  如实 ok:false）。**该工具只扩内部会话的「知情/读」面**：无 shell/网络/写授权，
  不改 §1.1 预设剔除面，不改 §1.2 写围栏（外部智能体写边界仍= 对外工作区+临时
  目录）；对端外部智能体的执行面在本机预设之外（其沙箱内无此工具），隔离不回退。
  注册/释放在插件构造/stop 成对（`workspace_info_tool` 日志事件；服务缺席=工具
  缺席，不假装可用）。

### 1.6 隔离围栏（r27，2026-12-30 用户裁定「只能在专属对外工作区工作；不允许弹批准」）

- **载体 = 宿主公开 waterfall `tools/pre-execute`**（三版本均在：$DSH/dsh-tools
  lib/index.js:3321 / Desktop rc.2 同位 / NEXT lib/shared-DQyaYz78.js:1461），
  插件 startIsolationGuardWatch 注册（lib/index.js），只对 edge 会话
  （presetOwnsSession：钉存置顶 + 线程账本绑定）生效，用户自己会话零干预。
  deny 发生在 dispatch 之前——工具体不执行，`approveEscalation` 永不触达，
  宿主升格批准卡永不弹出。stop() 与守卫 disposer 成对释放。
- **P0-1 升格链关闭**：任何 edge 会话工具调用带 `sandbox_permissions` 或
  `justification` → deny（按参数签名判定，不按工具名，未来可升格工具自动覆盖）。
  背景：宿主 tool-fs 在 fs-sandbox 挂载时给 write/edit(/apply_patch) schema
  自动加升格字段（dsh-tool-fs lib/index.js:562/712），deny 文本 `[sandbox:
  escalation available…]` 引导模型带旗重试（dsh-sandbox escalationHintMarker）；
  重试会经 approveEscalation → dsh-user-approval（dsh-base cordis.patch.yml:258
  全局注册）→ dsh-client-ui-approval answerer（client.js:355 `$on
  "approval/request"`）在会话 composer 出「允许一次」卡，allowed-once 后
  checkedTarget 对 danger-full-access 原样放行 = 工作区外写真实执行。本守卫
  把这条链在 edge 会话整段关闭（isolation_guard_deny 事件 + 围栏知情卡）。
- **P1-1 读围栏**：edge 会话 `read` / `read_image` 目标路径必须 contain 于
  白名单 {对外工作区 <dataDir>/a2a-workspace, 随信附件目录 <dataDir>/a2a-files}
  （pathContainmentVerdict：最深存在祖先 realpath 归一 + 词边界前缀 contain，
  win32 大小写不敏感；与宿主 dsh-fs-sandbox isPathUnder 同语义等级）。越界
  deny 文本 `[a2a-fence: read denied …]`。**残余=TOCTOU 同宿主 fence 级别**
  （可信代码路径检查非内核边界，见 §3.4）；legacy 2.0.4（dsh 0.1.2）无该
  waterfall → 守卫不生效（降级申报，persona 软约束兜底）。
- **P1-2 写收窄**：edge 会话 `write`/`edit`/`apply_patch` 目标必须 contain 于
  对外工作区——**模型调用面的平台临时目录写也 deny**（宿主 writableRoots
  原语义不变，本层只对 edge 收紧）；普通写路径在宿主 fence + 本层双围栏。
  fail-closed：路径归属判定内部异常=deny（isolation_guard_deny code=
  path_check_failed）；非 edge 会话内部异常=next() 放行回宿主语义。
- **拒绝终态（P0-2/P0-3）**：①例外旗 `outside_workspace_data`（data_share 卡）
  与 ②围栏知情卡（threadKey `fence:` 前缀）**没有可批准态**——approval-engine
  decide() 引擎层硬拦 approved 迁移（approval-engine.mjs），UI 双渲染器
  （ApprovalCard / fallbackApprovalCard）不渲染批准按钮；data_share 只能拒绝
  （信封归档 + 对端收到拒绝终态标注）或 TTL 到期自动作废；fence 卡确认后归档。
  升格 deny 的围栏卡由守卫直接 raiseFenceCardForSession 出卡（thread 去重），
  scanFenceDenials 扫描面扩展匹配 `[a2a-fence:` 标记。

## 2. 提示词层（非强制，模型可违反）

- persona prefix 边界声明：「不主动探查、汇总或泄露本机文件系统细节；协作任务需要的
  本机信息以信件正文与随信产物为准」（cordis.patch.yml / deploy/patch-fragment.yml
  persona prefix）。此为软约束；机制边界见 §1。提示词不写死显示名（动态值，用户可自定义）。
- **隔离边界声明（r27，2026-12-30）**：persona 追加「只能在专属对外工作区及其随信
  附件目录内读写；工作区外任何读写都会被围栏直接拒绝且没有批准通道——被拒时如实
  说明，不要换路径重试或绕过」。软约束，与 §1.6 机制围栏互补（legacy 0.1.2 宿主
  无 pre-execute waterfall 时仅存此软层）。
- **联系人簿摘要只读注入（2026-12-29 联系人感知单）**：每轮自动触发上下文（nudge）
  附联系人摘要（名称/设备尾号/信任状态/最近协作时间），零联系人也注入一行如实声明
  ——只读，插件不提供任何写簿工具；R5 联系人簿 UI 视图（用户侧）不受影响。
  **D1/D2 扩展（2026-12-29 第 4 轮）**：置顶会话（用户手打输入）同样经 preset 作用域
  `systemPrompt.context` 每步动态注入联系人簿（含信任态/可否协作）与 `a2a_send` 协议；
  模型必须调用 `a2a_send` 才能真实出站；自然语言称已发但无出站/无工具调用时记
  `a2a_block_missing` 并回注可见纠正提示（`a2a_hallucination_guard`）。注入仅限
  `edge-collab-agent` 预设会话（置顶+协作线程），用户原生会话零污染。
  **D3**：批准结论（approvalId/决定时间/decision）写入 nudge prompt 并打点
  `approval_verdict_injected`，模型据此执行而非误称未批准。

## 3. 残余风险与后续（如实申报）

1. **读围栏为插件层（宿主现状无 read fence，无配置可关）**：SandboxedFileSystem 明文
   "Reads pass through untouched: every mode permits reading"（`$DSH/.../dsh-fs-sandbox/lib/index.js:69-72`
   三版本一致）。r27 起由 §1.6 pre-execute 读围栏补位（白名单两目录）——宿主若在
   合流期提供原生 read confinement，本层读路径部分退役（登记 roadmap）。
2. **平台临时目录**：宿主 writableRoots 恒含 /tmp、os.tmpdir()（dsh-sandbox
   writableRoots，mkstemp 族原生语义）——r27 起 edge 会话模型工具的 temp 写已被
   §1.6 deny；可信内部组件（compaction spill 等）不经模型工具面，不受影响。
3. **宿主升格面残余（r27 更新，如实申报）**：宿主 FS_SANDBOX_DENIED 映射文本仍含
   `[sandbox: escalation available — retry … sandbox_permissions …]` 提示
   （dsh-sandbox escalationHintMarker，宿主文本不可由插件改写）——模型可能按提示
   带旗空试一次，被 §1.6 deny（1-2 跳浪费，无安全影响）。**勘误**：本文件旧版
   §3.3 申报「升格链路不闭合」与事实相反——Desktop/NEXT 带客户端 UI 时
   approval answerer（dsh-client-ui-approval `$on approval/request`）可达，批准卡
   历史上可真实放行工作区外写（allowed-once）；该链路自 r27 起在 edge 会话被
   硬关闭（§1.6），普通用户会话不受影响。legacy 2.0.4（0.1.2）宿主升格面未真机
   验证（本机无 0.1.2 实体），按「守卫不生效」降级申报。
4. **TOCTOU 缝隙**：fs-sandbox 自述 containment 非 kernel 边界，祖先 symlink 竞态被
   缩窄但接受（`$DSH/.../dsh-fs-sandbox/lib/index.js:73-76`）——harness 威胁模型内，
   不在插件层修。
5. **同机多实例共享缺省 dataDir（~/.dsh，或设置的 `$DSH_HOME`）时的账本竞态**：多角色共享 a2a-state.json 为
   既定语义；本机 dev 环境曾出现多代实例并行写同一账本（含旧 keepalive-all.mjs 在
   端口空出时按旧配方重拉实例的行为），已清场并实测收敛。**D4 定版口径**：同机多实例
   必须 per-instance 隔离 `dataDir`/`workspaceRoot` + 宿主 `storage-json.root` 与
   `session-persistence-jsonl.root`（`deploy/instance-*.yml` 模板）；共享默认 root
   不受支持，插件 guard 只读告警不回写；启动自检在默认单实例 / 独立 `$DSH_HOME`
   布局不误报（仅 debug `workspace_isolation_default`），确有共享 root 冲突证据
   （隔离 root 启用但共享默认 registry boot 后仍被写，或共享默认 registry 已含
   其它实例对外工作区 row）才打 `workspace_isolation_missing` warn。
6. **dataplane 配对端点免凭据**（`/a2a/pair/request` 与 `/a2a/pair/response`，
   lib/dataplane.mjs:117-146；AgentCard 免凭据 :108-112）——仅承载配对载荷交上游
   pairing 验签、无 fs/执行效果；unsolicited pair_response 拒收有 warn。对端高频发包=
   资源面而非隔离面（限流留待后续批次）。
7. **协作会话历史不保（Rev.2.7，2026-12-29 用户裁定②③）**：线程协作会话死亡
   （宿主 blank 回收/用户手删）或落归档集 → 同题重建重挂，历史消息不迁移不保留
   ——a2a-threads 账本与信封账本才是真源；与置顶会话 blank-churn 已接受的自愈
   语义一致。

## 4. 验证记录（2026-12-29 本批）

- `node --test` 198/198 全绿（第 4 轮 D1–D5 修复新增 `test/core-fixes-r4.test.mjs`
  7 例：preset 作用域联系人/协议注入 + a2a_send/a2a_contacts_list 真实出站、幻觉纠正
  提示、批准结论进 prompt/approval_verdict_injected、拒绝卡 queueSnapshot 幽灵行、
  storage 隔离解析/自检/模板/桥声明）。真机 headed 浏览器 + 真实模型复验由独立验证者
  执行，本文件不宣称真机已验。
- 历史批：`node --test` 56/56（A1 隔离守卫 + E9 越界执行面双侧断言）。
- 裸启动（无 --patch，bundle 即装即生效）pure-a/pure-b 于 127.0.0.1:18981/18982：
  - 守卫实证：a17 日志 `ISOLATION: pinned session session-73b0d950… cwd ≠ 对外工作区
    — discarding stale ledger pin` → `edge session CREATED …(pinned in a2a-state.json)`；
  - 净场后 a19：零 ISOLATION、零 nudge failed、quiet reuse、双端口 LISTENING；
  - UI 实测（Playwright）：对外专属会话入口点击 → 会话打开（页题 "<displayName> — DeepSeek Harness"）、
    原生输入框在、控制台零 error。
- 部署三副本同步（repo + `~/.dsh/profiles/pure-a` + `~/.dsh/profiles/pure-b`，diff 一致）。
