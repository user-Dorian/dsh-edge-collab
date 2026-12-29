# dsh-edge-collab 隔离声明（isolation.md）

定版 2026-12-29 · 适用 dsh CLI 0.2.1-rc.5（本机运行版）。
证据源码根：`C:/Users/20664/apps/nodejs/node_modules/@deepseek-ai/dsh/`（下称 `$DSH`），
插件内文件以 `lib/`、`test/` 相对路径引用，行号为本仓库当前版本。

## 0. 结论一句话

外部协作智能体的全部执行面收敛为「对外工作区内的文件读写」：写/编辑有机制围栏
（fs-sandbox 按会话 cwd fence），读为 harness 现状的无边界（无配置可关，见 §3.1）；
shell、宿主搜索、技能加载、子智能体派生、网络抓取五个执行面整行不在预设。

## 1. 强制层（机制保证，不依赖模型服从）

### 1.1 工具面收敛（preset 剔除）

- `edge-collab-agent` 预设 plugins 最终成员：persona / agent-instructions / time-context /
  tool-fs / command-goal / tool-goal / planning 组 / compaction 组 / tool-ask-user /
  tool-todo / present（`cordis.patch.yml` preset-edge-collab 行；`deploy/patch-fragment.yml`
  同源；E9 约定测试对两份文件做一致性断言）。
- 整行剔除（原成员 → 理由）：

| 剔除成员 | 理由 |
| --- | --- |
| tool-bash | POSIX 平台即完整 shell（原行仅 `disabled: win32`）＝全盘读写+进程面 |
| tool-fs-search | 搜索根模型自选＝宿主元数据爬取面 |
| skill-filesystem + tool-skill | 加载用户本机 skills 内容进上下文＝隐私面+注入面 |
| delegation 组（tool-subagent-control / list-agents / tool-subagent spawn / fork） | 子智能体派生面；预设继承关系未收紧前不开放 |
| tool-web | 任意 URL fetch＝数据外传通道 |

- 剔除后模型剩余工具 = tool-fs 四件（read/read_image/write/edit）+ goal/todo/plan-mode/
  ask-user/present/compaction——全部为会话内状态或本地交互工具，无 shell、无网络、
  无派生执行体。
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
  `D:\workbench\DSH`、已归档、standard 预设）被守卫弃钉，新会话 CREATED 并钉存于对外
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

- 入站文件名 = 服务端自算 sha256 hex：lib/dataplane.mjs:126（digest('hex')）、:129
  （`join(root, sha + '.bin')`）——对端不控制任何路径分量，写盘只落 cfg.filesRoot。
- GET 文件读按目录枚举名匹配 8-hex 前缀（lib/dataplane.mjs:147-150），URL 不进入
  文件系统拼接。
- **审批决定 UI-only**：approvalDecide 是 typert RPC 面（lib/typert.host.js:486-494
  描述符），唯一调用方 = web UI（lib/client.js:1490）。模型工具面不含任何 RPC 方法名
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
- 插件未注册任何模型工具（`registerTool|tools:` 在 lib/ 零命中）：模型面 = preset tools。

## 2. 提示词层（非强制，模型可违反）

- persona prefix 边界声明：「不主动探查、汇总或泄露本机文件系统细节；协作任务需要的
  本机信息以信件正文与随信产物为准」（cordis.patch.yml / deploy/patch-fragment.yml
  persona prefix）。此为软约束；机制边界见 §1。提示词不写死显示名（动态值，用户可自定义）。
- **联系人簿摘要只读注入（2026-12-29 联系人感知单）**：每轮自动触发上下文（nudge）
  附联系人摘要（名称/设备尾号/信任状态/最近协作时间），零联系人也注入一行如实声明
  ——只读，插件不提供任何写簿工具；R5 联系人簿 UI 视图（用户侧）不受影响。

## 3. 残余风险与后续（如实申报）

1. **读无边界（harness 现状，无配置可关）**：SandboxedFileSystem 明文 "Reads pass
   through untouched: every mode permits reading"（`$DSH/.../dsh-fs-sandbox/lib/index.js:69-72`）。
   tool-fs read/read_image 与写围栏不同源，模型可读宿主任意绝对路径。缓解 = 已剔除
   search/skill/bash 等发现与执行放大面；彻底关闭需 harness 提供 read confinement
   ——**等合流期接入**。
2. **平台临时目录在写白名单内**（/tmp、os.tmpdir()，dsh-sandbox writableRoots）——
   原生语义（mkstemp 族工具依赖），不属本插件可收紧面。
3. **sandbox/mode 会话事件可升格**：sandbox-policy 支持 session override（sandbox/mode
   事件投影）与 escalation 提示；FS_SANDBOX_DENIED 映射层会向模型输出升级提示标记
   （dsh-tool-fs mapError），本预设未声明任何升格/审批插件成员去响应它，升格链路
   不闭合。若未来 harness 默认开放升格面需复核。
4. **TOCTOU 缝隙**：fs-sandbox 自述 containment 非 kernel 边界，祖先 symlink 竞态被
   缩窄但接受（`$DSH/.../dsh-fs-sandbox/lib/index.js:73-76`）——harness 威胁模型内，
   不在插件层修。
5. **同机多实例共享缺省 dataDir（~/.dsh）时的账本竞态**：多角色共享 a2a-state.json 为
   既定语义；本机 dev 环境曾出现多代实例并行写同一账本（含旧 keepalive-all.mjs 在
   端口空出时按旧配方重拉实例的行为），已清场并实测收敛。真实部署一机一实例，无此面。
6. **dataplane 配对端点免凭据**（/a2a/pair/*，仅发 bus 事件、无 fs/执行效果，
   lib/dataplane.mjs:100-106）；unsolicited pair_response 拒收有 warn。对端高频发包=
   资源面而非隔离面（限流留待后续批次）。
7. **协作会话历史不保（Rev.2.7，2026-12-29 用户裁定②③）**：线程协作会话死亡
   （宿主 blank 回收/用户手删）或落归档集 → 同题重建重挂，历史消息不迁移不保留
   ——a2a-threads 账本与信封账本才是真源；与置顶会话 blank-churn 已接受的自愈
   语义一致。

## 4. 验证记录（2026-12-29 本批）

- `node --test` 56/56（新增 A1 隔离守卫用例：陈旧 pin 弃钉重建+账本锚清理；E9 扩展
  越界执行面双侧断言；A1 工作区锚用例改断言「create 固定落对外工作区根」契约）。
- 裸启动（无 --patch，bundle 即装即生效）pure-a/pure-b 于 127.0.0.1:18981/18982：
  - 守卫实证：a17 日志 `ISOLATION: pinned session session-73b0d950… cwd ≠ 对外工作区
    — discarding stale ledger pin` → `edge session CREATED …(pinned in a2a-state.json)`；
  - 净场后 a19：零 ISOLATION、零 nudge failed、quiet reuse、双端口 LISTENING；
  - UI 实测（Playwright）：Atlas 入口点击 → 会话打开（页题 "Atlas — DeepSeek Harness"）、
    原生输入框在、控制台零 error。
- 部署三副本同步（repo + `~/.dsh/profiles/pure-a` + `~/.dsh/profiles/pure-b`，diff 一致）。
