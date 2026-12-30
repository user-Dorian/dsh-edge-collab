# 第二台设备引导（bootstrap-remote）

目标：在局域网内第二台设备上从零装好 `@local/dsh-edge-collab`，与首台设备互相发现、配对、协作。全程只需本插件，无其他部署面（spec 002-2 选型 8：端侧产品=单插件交付）。

## 1. 前置

- 两台设备**同一局域网**（同网段；发现用 UDP 组播 224.100.10.10:50311，TTL=1 不出路由器）。
- **代理/虚拟网卡注意（r19，2026-12-30）**：Clash/Mihomo 等 TUN 虚拟网卡（`198.18.0.1`，RFC 2544 基准段）会排在系统网卡枚举首位——插件自动选卡已按名称（tun/tap/wintun/mihomo/clash/utun/loopback/vEthernet/Hyper-V/WSL/vmware/virtualbox/docker/tailscale…）与地址（`127.*` / `169.254.*` / `198.18.0.0/15`）双层排除，并优先 eth/wlan/wi-fi/以太网 物理网卡。全部候选被判定虚拟时回退旧口径并打 warn `discovery_iface_only_virtual`（列出候选与排除原因，不静默）；此时建议关闭代理 TUN 模式或用配置 `bindInterface: '<网卡名或IPv4>'` 显式指定物理网卡（显式配置优先于自动算法；`discovery_iface_bind` 事件携带完整排除清单/候选/显式标记）。
- 两台都装 dsh web profile（`dsh --profile web` 可启动）。
- 第二台设备已装 node ≥ 20（dsh 自带则免）。

## 2. 安装（dsh 原生 bundle，安装即生效）

### GUI 安装（推荐 Desktop 用户）

DSH Desktop「插件」页原生支持本地路径 / GitHub 仓库安装（inspect 只检查 `package.json` + `dsh.bundle`，不查 private）：

1. 打开 Desktop 侧栏「**插件**」页 →「**添加插件**」。
2. 输入框填以下任一：
   - **GitHub 镜像仓库地址**：`https://github.com/user-Dorian/dsh-edge-collab`（公开仓库，分支 `main`，仓库根 = 插件根）
   - **本地绝对路径**：clone 后的插件目录，如 `D:/path/to/dsh-edge-collab`
3. 确认安装，Desktop 自动落 profile 依赖并写 `dsh.profile.bundles`。

注意事项：

- 本地路径必须是**盘符开头的绝对路径**（相对路径会被拒）。
- 市场/搜索框**搜不到**本插件（未发布），属预期；直接粘贴地址/路径。
- 非 desktop profile 安装后会提示**重启后生效**；desktop profile 走 patchReload **即时热生效**。
- Desktop 走自带 dsh CLI 与依赖物化，装/启前确认 PATH 有 `pnpm`（同下方 CLI 注意）。

### CLI 安装

插件已带 `dsh.bundle` 声明（cordis.patch.yml），走 dsh 原生安装通道，**普通启动免任何旗标**：

```bash
# 第二台设备上（Git Bash）
git clone <本插件仓库地址> dsh-edge-collab
# 必须 name@file: 形式，纯路径会被当包名拒掉。
# Windows Git Bash 下不要写 file:$PWD/...（MSYS 会把 /d/... 改写成盘符混合路径，
# 实测报 ERR_PNPM_INVALID_DEPENDENCY_NAME）。用 pwd -W 拿 Windows 盘符路径：
REPO=$(cd dsh-edge-collab && pwd -W)
dsh plugin --profile web add "@local/dsh-edge-collab@file:$REPO/plugins/agents/dsh-edge-collab"
# 若仍被 MSYS 改写，显式关掉路径转换：
# MSYS_NO_PATHCONV=1 dsh plugin --profile web add "@local/dsh-edge-collab@file:<repo-root>/plugins/agents/dsh-edge-collab"
```

PowerShell（Windows 原生终端，推荐第二台设备用这个）：

```powershell
git clone <本插件仓库地址> dsh-edge-collab
$repo = (Resolve-Path .\dsh-edge-collab).Path -replace '\\', '/'
dsh plugin --profile web add "@local/dsh-edge-collab@file:$repo/plugins/agents/dsh-edge-collab"
# 或直接写绝对路径（正斜杠）：
# dsh plugin --profile web add "@local/dsh-edge-collab@file:<repo-root>/plugins/agents/dsh-edge-collab"
```

装完可自查：profile 的 package.json `dsh.profile.bundles` 应自动追加 `@local/dsh-edge-collab`（实测 plugtest2 验证：add 会自动追加；若你的 dsh 版本没追加，手工把包名补进 bundles 列表即可）；`dsh --profile web --dump-config` 应含 `id: edge-collab` 行。

> **Desktop 安装命令 / PATH pnpm 注意（2026-12-30）**：Desktop 2.0.18 / NEXT 2.0.29 走自带 dsh CLI 与 profile 依赖物化，装/启插件前确认系统 PATH 能找到 `pnpm`（缺失先 `npm i -g pnpm`，或把 Desktop 自带 runtime 目录加入 PATH）；Windows Git Bash 调 `dsh` 加 `MSYS_NO_PATHCONV=1`（见上）。命令同形：`dsh plugin --profile web add "@local/dsh-edge-collab@file:<repo-root>/plugins/agents/dsh-edge-collab"`（旧 Desktop 2.0.4 用其内置 CLI 同理）。安装后启动日志应出现 `host_capabilities` 行标明 `presetMode=register|file`。

## 3. 启动（单实例，免旗标）

```bash
dsh --profile web --host 127.0.0.1 --port 18971 --no-open
```

浏览器打开启动日志里的 `dsh web: http://127.0.0.1:18971/?token=…`。启动日志应出现 `[a2a-edge-collab]` / `[a2a-discovery]` / `[a2a-edge]` 行（= 插件已生效）。

**displayName 个体化（推荐每台不同）**：编辑该 profile 的用户层 `~/.dsh/profiles/web/cordis.patch.yml`（`DSH_HOME` 场景为 `$DSH_HOME/profiles/web/cordis.patch.yml`；没有就新建），按同 id 覆盖一行（patch 语义 = 整行 config 替换，键要写全需要的）：

```yaml
- insert:
    - id: edge-collab
      name: '@local/dsh-edge-collab'
      config:
        selfName: 'B'
        displayName: '对外智能体-B'
        approvalGate: 'on'
        peer:
          name: '小北'
```

双实例 / 临时覆盖场景仍可用 `--patch deploy/patch-fragment.yml` 临时层（内容同源）。

### 3.1 实例纪律（2026-12-29 协调者裁定，测试/调试必守）

工作区 registry 文件路径由宿主 `storage-json.root` 决定，缺省 `<DSH_HOME>/storages/workspace.json`（缺省 `DSH_HOME=~/.dsh`）。宿主 registry 的**内存表整文件 publish**：两进程共享同一个 `storage-json.root` 时，后写者以自己内存快照覆盖整个文件，会互删对方的「对外工作区」row（A/B 每 30s 互写实证）。因此双实例必须**按实例隔离 storage root**，本插件 `guardRowMembership` 也只做只读核对+退避告警，不再用 `setTitle` 强制整文件回写：

**统一口径（D4 定版）**：同机多实例**必须**每实例隔离 `storage-json.root` 与 `session-persistence-jsonl.root`（二者都在 profile/patch 的宿主行配置，key 位置见下方示例与 `deploy/instance-*.yml`）；共享默认 root **不受支持**。本插件 `guardRowMembership` 只读核对 + 退避告警（`row_guard_incomplete`），**绝不整文件回写 workspace.json**；启动自检：默认单实例布局或独立 `$DSH_HOME`（无共享冲突证据）不告警（仅记 `workspace_isolation_default` debug 事件）；仅当配置了隔离 root 但共享默认 registry 在 boot 后仍被写（`shared_registry_still_in_use`），或默认共享 registry 中已出现其它实例的对外工作区 row（`shared_default_root_conflict`）才打 `workspace_isolation_missing` warn（不阻塞）。

```yaml
# 同机双实例：每个实例使用自己的 <tag>（A/B/T），以下两行必须成对出现
- insert:
    - id: edge-collab
      name: '@local/dsh-edge-collab'
      config:
        selfName: 'A'
        displayName: '对外智能体-A'
        dataDir: 'C:/Users/<you>/.dsh-edge-a'
        workspaceRoot: 'C:/Users/<you>/.dsh-edge-a/a2a-workspace'
    - id: storage-json
      name: '@deepseek-ai/dsh-storage-json'
      config:
        root: 'C:/Users/<you>/.dsh-edge-a/storages'
    - id: session-persistence-jsonl
      name: '@deepseek-ai/dsh-session-persistence-jsonl'
      config:
        root: 'C:/Users/<you>/.dsh-edge-a/sessions'
```

要点：

1. 任何测试/调试实例必须用**专属 dataDir + 专属 storage root**（独立 `~/.dsh-<tag>/`，参考 `deploy/instance-a.yml` / `instance-b.yml` / `instance-t.yml`）：patch 里同时覆盖 `storage-json.root: <dataDir>/storages`（以及 `session-persistence-jsonl.root: <dataDir>/sessions`，避免会话存储串用），插件配置 `dataDir`/`workspaceRoot` 指向同一目录。`dataDir` 缺省为 `~/.dsh`；设置 `DSH_HOME` 时为 `$DSH_HOME`（宿主 `dsh-home-paths` 口径，P3 发现/配对/数据面与全部账本同根）。不许复用用户面 profile，也不许裸启动（裸启动且未设 `DSH_HOME` 时 dataDir=缺省 `~/.dsh`，测试会话直接落用户面）。
2. 「对外工作区」row 仍按 **resolved path 键控**（P1-8）：同 title 多 row 是合法状态，各实例只 adopt/capture 自己 `workspaceRoot` 路径的那一行（`resolveEdgeWorkspaceRow` 按 `normPathP(w.path) === normPathP(workspaceRoot)` 选择）。各实例独立 `storage-json.root` 后 workspace.json 不再共享，互删 row 的根因消除；`DSH_HOME` 环境变量可作整体数据根隔离（宿主 `dsh-home-paths` 的 `$DSH_HOME` 优先于 `~/.dsh`，但 profile 也随 `$DSH_HOME/profiles` 走，换根需同步 profile）。
3. 仍用共享 `DSH_HOME`/storage root 起多实例属于不受支持配置：插件不会互删（已撤销强制整文件回写），但宿主自身 attach/pin 仍是 last-writer-wins；同机多实例仍建议**错峰启动**（间隔 ≥10s）降低并发写窗。
4. row 里出现外来会话 id 时用宿主 API 清（row.detachSession），或停机后修持久文件；不许在实例运行中手改文件（内存不刷新=无效）。

### 3.2 会话 preset 自愈与宿主版本兼容（2026-12-30）

**宿主 blank 复用重置与插件自愈**：全新裸装（仅对外工作区一个工作区）打开浏览器 UI 时，web 客户端 `connectBlank` 会命中工作区内唯一 blank 会话（= 插件创建的置顶 edge 会话），并以宿主默认 preset（`standard`）调 `session-controller` 的 `reuseLive → presets.select`，把该会话 preset 重置为 `standard`（UI 中区显示「标准模式」，edge persona/bridge/a2a_send 全部丢失）。插件现在会在两条路径自愈，保持同一 `sessionId`、不弃钉、不锁频闸：

- 事件驱动（首选）：插件监听 `session/event` 的 `agent-preset/selected`；发现置顶/线程绑定会话被改成非 `edge-collab-agent` 时，立即经宿主公开服务 `agentPresets.select(liveAgent, 'edge-collab-agent')` 重新选回（`presets.select` 会 recompose 挂载 edge 预设并 append `agent-preset/selected= edge-collab-agent`，UI/模型立即按 edge 预设运行）。
- 巡检兜底（每 20s `ensureEdgeSession` / `ensureThreadSession`）：若事件未覆盖或会话为冷 blank，用 `sessionController.create({ sessionId, cwd, agentPreset: 'edge-collab-agent' })` 命名复用自愈（宿主 `claim` 路径对冷 blank 走 `reuseSetup` 重新挂载并记录 preset）。
- 仅当会话已开始回合（宿主 `agent-preset/locked`）、宿主明确拒绝命名复用且新建了替代会话，或宿主 API 不可用且无法恢复时才弃钉/清绑定；弃钉同时**重置 create 频闸**（旧实现弃钉后 5min `rate_limited` 锁死）。日志事件：`edge_preset_selfheal`（info，restored/replaced）、`edge_preset_selfheal_failed`（warn，locked/failed）、`edge_session_ensure.presetSelfHealed=true`。

**preset 自适应注册与兼容矩阵（方案 A，2026-12-30；源码实读，非猜）**：

静态 `preset-edge-collab` 声明行已从 `cordis.patch.yml` / `deploy/*.yml` 移除——旧 Desktop 只内置复数 `@deepseek-ai/dsh-agent-presets`，依赖单数 `@deepseek-ai/dsh-agent-preset` 的静态行会让整棵插件树加载失败。现在由插件在构造期做运行时能力探测自适应注册（`lib/index.js` `_initPresetRegistration` + `lib/preset-definition.mjs`），所有使用 `EDGE_PRESET_ID` 的路径（`ensureEdgeSession` / `ensureThreadSession` / `_selfHealEdgePreset`）先 `await this._presetReady`；`stop()` 释放 register disposer：

- **新宿主**（`agentPresets.register` 为函数）：`await agentPresets.register(modernDefinition())`；definition `{id:'edge-collab-agent', order:5, plugins:[...]}` 与旧静态行逐项一致（persona `prefix`、agent-instructions、time-context、edge-collab-bridge、tool-fs 四开关、command-goal、tool-goal、planning/compaction 组、tool-todo、present）。重复 register（`Duplicate agent preset`）按幂等处理；注册失败记 error `preset_register_failed`。
- **旧宿主**（无 `register`，有 `resolve`/`list`）：幂等原子写文件式 preset 到 `<DSH_HOME>/.agent-presets/edge-collab-agent/{preset.yml,agent.cordis.yml}`（模板随包 `presets/legacy-0.1/`，临时文件 + rename）；写后 `resolve/list` 复核，`broken`/写失败分别记 error `preset_file_verify_failed` / `preset_file_write_failed`。旧 0.1.2 包差异：dsh-persona 只认 `text`（不用 `prefix`）；无 `@deepseek-ai/dsh-tool-present`（剔除）；dsh-tool-fs 无 read/readImage/write/edit 开关（不写 config，总是全量）；其余包均在且同形。
- **两路皆不可用**：记结构化 error `preset_api_unavailable`（不假装成功；后续 create 会显式报 Unknown agent preset）。启动 `host_capabilities`（debug）记录 `presetMode=register|file|none`、`presetOk`、API 能力、`sidebarRight`、dsh/tools/registry/legacy 版本探测（只记录，不按版本号分支）。

| 宿主 | 内置 dsh / preset 机制 | 本插件实际注册路径 | 兼容性 |
|---|---|---|---|
| CLI / web profile `0.2.1-rc.5` | 单数 `dsh-agent-preset` + `dsh-agent-preset-registry`（`register`） | `register(modernDefinition())` | **兼容**；CLI 行为零变化（definition 与旧静态行等价） |
| Desktop `2.0.4`（内嵌 dsh `0.1.2-alpha.1`） | 仅复数 `dsh-agent-presets`（文件式 `$DSH_HOME/.agent-presets/<id>/{preset.yml,agent.cordis.yml}`；无 `register`） | 文件式 legacy preset（写 `$DSH_HOME/.agent-presets/edge-collab-agent/`，首次 session create 前完成） | **兼容（旧右栏降级+插件兜底 UI）**：无 `dsh-client-ui-sidebar-right` → 不渲染原生右栏三 tab，改由插件自有 fixed 抽屉承载：待审批卡（配对/例外，指纹+批准/拒绝）、发现/发起配对、联系人列表、队列/工作状态、能力声明；核心协作链与置顶/线程会话可用；整树不再因缺包启动失败 |
| Desktop `2.0.18`（内嵌 dsh `0.2.1-rc.2`） | `dsh-agent-preset-registry`（`register`） | `register(modernDefinition())` | **兼容**；入口行按 `_panelList` 结构探测适配新 hash 前缀（非硬编码），刷新/冷启动入口自愈 |
| Desktop NEXT `2.0.29-next`（dsh `0.3.0-rc.3`） | `dsh-agent-preset-registry`（`register`） | `register(modernDefinition())` | **兼容（待真机复验）**；入口/侧栏结构按后缀探测，兼容新 hash 前缀 |

> **旧 Desktop 2.0.4 兜底 UI 范围（2026-12-30 r19 FAIL-4 修复）**：`sidebarRightTabs`/`sidebarRight` 注入重试窗口（10s）后仍不可用时，插件启用自有兜底面板（`[data-a2a-fallback-panel]`，不依赖 sidebar-right 服务）+ 右下切换钮/徽标（`[data-a2a-fallback-toggle]`），并在无侧栏 nav 容器时挂左下浮动入口（`[data-a2a-fallback-entry]`）；有 `sidebarRight` 的新宿主完全走既有原生右栏路径，不启用兜底。兜底面板覆盖：**工作台**（待审批卡列表——含配对指纹/声明能力、批准/拒绝/重试显因；任务队列行点击进中区；工作状态；新待办自动展开+徽标）、**资源中心**（发现/发起配对/能力声明/联系人/对外工作区与记忆占位说明）、**联系人**（目录+线程索引，点击进中区会话）。原生右栏专属细节（产物/审批/审计三 tab 只读投影、资源 tab 的 Esc 行为按兜底面板口径）在旧 host 略有简化，但配对审批与例外审批可完整点击完成。

> 真机验证点（另派独立验证）：① 旧 Desktop 2.0.4 首次启动 `host_capabilities.presetMode=file`、`$DSH_HOME/.agent-presets/edge-collab-agent/` 两文件落盘且 `presetOk=true`（profile node_modules 需可解析 `@local/dsh-edge-collab` 与 `@deepseek-ai/*`）；② 新宿主 `presetMode=register` 且首条 create 不报 Unknown preset；③ 旧 Desktop 兜底面板：资源中心「发现」配对、对端批准/拒绝配对卡（含指纹）、例外审批卡点击完成、徽标可见；④ Desktop 2.0.18 / NEXT 多 hash 前缀入口行在冷启动/刷新后出现，点击进 pinned edge 会话；⑤ Desktop NEXT 0.3.0-rc.3 全链。未真机前以上格为单测过/真机待复验。

### 3.3 工作区语义（2026-12-30 用户裁定：对外工作区专用）

对外工作区（a2a-workspace，缺省 `<DSH_HOME>/a2a-workspace`，`workspaceRoot` 可配）**专用**——只允许 edge-collab 会话（置顶对外会话 + 协作线程）使用：

- **新建会话不落对外工作区**：宿主「新建会话」原生目标是「当前/最近工作区」；用户停在 edge 会话时点新建会把标准会话建进对外工作区（且该路径 create 失败=「新建会话失败」toast 的根因）。插件 client 在 `uiWorkspace` 服务上拦截 `startSession`（`lib/client.js` `armNewSessionGuard`）：仅当目标是对外工作区时改写为显式非对外工作区 id（宿主 recent 语义选默认工作区），其余情形零干预。日志事件 `ui_new_session_redirect`（改写）/`ui_new_session_no_default`（全是对外工作区可落，放行+warn）/`ui_new_session_guard_unarmed`（宿主服务未就绪，守卫未装上）。排障看到「新建会话失败」先查这三条与宿主 workspace registry 是否就绪。
- **内部智能体知晓对外工作区**：全局只读工具 `a2a_edge_workspace_info`（所有会话可见，非 preset 作用域）返回对外工作区绝对路径、用途说明、使用守则（协作在途产物勿删改；交换文件放本目录并在协作会话说明；普通任务用默认工作区）、可选 `list:true` 只读列顶层条目（硬上限 200）。注册/释放日志事件 `workspace_info_tool`（registered/no_service/register_failed）；查询打点 `workspace_info_query`（debug）。工具缺席（宿主无 tools 服务）= 如实缺席，不影响协作主链。
- 语义全文与隔离影响面见 [docs/isolation.md §1.5](../docs/isolation.md)。

## 4. 防火墙放行（发现不通时先查这里）

### 4.1 首次启动自动配置（Windows，2026-12-30）

插件在 edge services 启动后**异步触发一次**防火墙入站自动配置（`lib/firewall.mjs`，不阻塞启动）：

- **探测（detect）**：主通道 PowerShell `Get-NetFirewallRule -Direction Inbound -Action Allow` + `Get-NetFirewallApplicationFilter` / `Get-NetFirewallPortFilter` 输出 JSON（locale 无关）；超时上限 **30s**（r19：15s 在规则多的机器上会让逐规则 cmdlet 往返超时——真机 r18 实测 33.5s 双超时导致假阴性）。PowerShell 超时/失败/解析失败时**降级 netsh 文本解析**（r19）：`netsh advfirewall firewall show rule name=all verbose` 单进程快（真机 <1s），双语字段解析 zh-CN（规则名称/已启用/方向 入/操作 允许/配置文件 专用,公用/程序/协议 任何）与 en-US（Rule Name/Enabled/Direction/Action/Profile/Program/Protocol）；输出无法识别（未知本地化）= 中性结论，不据此判缺失。匹配条件=已启用 + 入站 + Allow + `Program` 规范化路径等于当前 `process.execPath`（大小写/斜杠/引号无关；只按 `execPath` 匹配——Windows 上即 `node.exe`，Electron 宿主下即 electron/dsh 可执行文件本身，不匹配 `argv[0]`）+ Profile 覆盖 **Private 且 Public**（或 `Any`）+ 协议 `Any`。已有规则直接跳过（`firewall_rule_present`，不改不删）。
- **补规则（add）**：缺失时执行
  `<netsh.exe> advfirewall firewall add rule name="dsh-edge-collab (<basename>)" dir=in action=allow program="<process.execPath>" enable=yes profile=private,public protocol=any`。
  - 管理员会话直接成功；
  - 失败（通常缺管理员）→ **弹一次 UAC 提权**：`powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Start-Process -FilePath 'netsh.exe' -ArgumentList '...' -Verb RunAs -Wait -WindowStyle Hidden"`；
  - 添加后**二次 detect 确认**（不轻信退出码）；成功记 info `firewall_rule_added`（`ruleName/program/profile/method/via`）；确认通道超时/失败但 add/提权已成功执行 → **中性 warn `firewall_rule_verify_timeout`**（r19：不断言缺失——规则很可能已生效，请按 §4.2 人工核验；真机 r18 曾因 15s 双超时把加成功的规则误报成 missing）；`firewall_rule_missing`（`reason/needsAdmin/program/error`）**仅在 add/提权明确失败或二次 detect 明确返回未命中时记**，绝不静默、不抛崩启动。
- **幂等**：已有同名或已覆盖规则不重复添加；不删改现有规则。
- **禁用开关**（任一即跳过）：
  - 配置 `cfg.firewallAutoConfig: false`；
  - 环境变量 `DSH_EDGE_FIREWALL_AUTO=0`（硬开关，压过配置 `true`；测试/无交互会话使用）；
  - `cfg.edgeServices: false`（纯账本模式不占端口，不配防火墙）；
  - `node --test`（`NODE_TEST_CONTEXT`）默认跳过，防止单测触发真实 netsh/UAC；单测需要时显式 `cfg.firewallAutoConfig: true` 并注入 `cfg._firewallService` / `cfg._firewallRunner`。
  显式 `cfg.firewallAutoConfig: true` 在非测试环境强制启用（仍受 env=0 与 edgeServices:false 约束）。
- **非 Windows**（macOS/Linux）：不执行任何系统命令，记 debug `firewall_rule_unsupported`；首次监听时按操作系统防火墙/UAC 提示手动放行入站 TCP/UDP。
- **本机已知症状（2026-12-30）**：旧 `node.exe` 入站规则只覆盖 Public 档，而 WLAN 当前为 Private → 同网段设备发现不到/配对卡收不到。自动配置补的是 `private,public` 双档（程序级、任意协议）；若 UAC 被取消，按下方手动命令补一条即可。

### 4.2 手动排查与放行

Windows 逐网络档位放行制（findings-p3-precheck §Q8 实测）：

```powershell
# ① 查当前网络档位（公用/专用/域）
netsh advfirewall monitor show currentprofile
# ② 查 node.exe 入站规则覆盖哪些档位
netsh advfirewall firewall show rule name=all dir=in | findstr /i "node"
# ③ 查自动配置写入的规则
netsh advfirewall firewall show rule name="dsh-edge-collab (node.exe)"
```

发现列表为空的常见原因 = 当前档位没有 node.exe 入站放行。手动补规则（本机执行；程序级放行任意协议，或端口收窄到 LocalSubnet 更稳）：

```powershell
# 与插件自动配置等价（Private+Public、任意协议、程序级）
netsh advfirewall firewall add rule name="dsh-edge-collab (node.exe)" dir=in action=allow program="C:\users\<you>\apps\nodejs\node.exe" enable=yes profile=private,public protocol=any
# 或按协议拆开、限制来源网段（旧口径）
netsh advfirewall firewall add rule name="node.exe LAN collab (UDP in)" dir=in action=allow program="C:\users\<you>\apps\nodejs\node.exe" protocol=udp remoteip=localsubnet
netsh advfirewall firewall add rule name="node.exe LAN collab (TCP in)" dir=in action=allow program="C:\users\<you>\apps\nodejs\node.exe" protocol=tcp remoteip=localsubnet
```

自查顺序：档位 → 规则 → 双端 `announceGroup/announcePort` 是否一致（缺省一致；覆盖键清单见 `deploy/patch-fragment.yml` 注释）→ 双端是否钉到同一物理网卡（启动日志 `[a2a-discovery] binding LAN interface …` 与 `discovery_iface_bind` 事件可见，事件携带**排除清单/候选/显式配置标记**——TUN/虚拟网卡（Clash/Mihomo 198.18.0.1 等）会被名称+地址双层排除，全虚拟时打 warn `discovery_iface_only_virtual` 并回退，此时用配置 `bindInterface` 显式指定；**「互相看不见」的头号线索就是这两行日志选了不同网卡**，findings §Q3）→ 日志出现 `firewall_rule_verify_timeout`（add 已执行、提权成功但确认超时，中性事件）时用上面 ③ 的命令人工核验规则是否已在。

## 5. 配对与协作

1. 双端都开「侧栏底部 **资源中心** → 发现（附近智能体）」：应看到对端（displayName/能力/版本/指纹）。
2. 一侧点行内「配对」；另一侧工作台待办出现**配对审批卡**。
3. **指纹带外比对（TOFU，必做）**：核对卡上「对端指纹」与对端「发现页本机指纹」逐字符一致——无误才批准。
4. 批准后双向 `authorized`，双方联系人簿互见，即可在协作线程互发消息。

### 5.0 撤销与线程收口时效（2026-12-30）

- **撤销（revoked）后停止投递重试**：对端撤销配对后，本侧（仍记 authorized）outbox 中的待投信封首次收到 HTTP 401/403（`invalid_credential`/`trust_revoked`/`unauthorized`）即按终态处理：同步标记该 peer `revoked`、清空其 outbox、记一条 `dispatch_rejected`（warn，`httpStatus/retryable=false/revoked`），不再按 `flushIntervalMs` 周期重试或刷 `dispatch_failed`/`http_auth_failed` 告警；网络错误与 5xx 仍按原策略重试（`retryable=true`）。对端撤销后本侧新发信也会因信任态 `revoked` 被拒投（`untrusted_target`）。
- **quiet_close 时效**：生命周期轮询自适应节拍——有 open 线程时短拍（`≤ half quietCloseMs`，上限 1s、下限 250ms），无 open 线程回退 20s 空闲拍；线程新建/活跃（入站/发信）即时切短拍。故默认 90s（`quietCloseMs` 可配，下限 1s）的静默收口在 `quietCloseMs + ~1–2s` 内完成，不再受固定 20s 轮询拖到 9–11s。

### 5.1 侧栏入口与资源中心位置（r26 定案，2026-12-30）

- **资源中心入口=侧栏底部常驻**（用户裁定 H6）：入口为侧栏底部 action 区的行式按钮（与宿主「更多」同容器同层：Desktop 2.0.18 结构探测 `_settingsArea`/`_footArea`，插在「更多」之上；旧宿主无该容器时以自绘 dock（`margin-top:auto`）钉在侧栏根底部）。点行=向上弹出资源菜单（发现/能力声明/对外工作区/记忆与知识库），菜单项=右栏资源视图。收起态=36×36 纯图标居中，同样贴底。树区/中区不放资源入口（智能体会话空态卡内有「侧栏底部资源中心」指引文案）。
- **edge 语境中心面**（当前会话=对外专属会话时）：新会话 hero 换为协作品牌面（标题「对外协作会话」+ 本侧身份 chip + 标语，composer 区轻度 accent 渐变 tint），宿主「探索未至之境/预览版/鱼 logo」与 工作区/预设 两个下拉（不可更改=不显示）、composer 权限选择器（对外预设权限固定）一并隐藏；标准会话全部原样。
- **对外工作区对用户 UI 隐藏**（受保护工作区）：新建会话工作区选择器等选择面不出现「对外工作区」选项（内部智能体经全局工具 `a2a_edge_workspace_info` 知晓并谨慎读写，见上文「内部智能体知晓对外工作区」；数据面另有新建守卫拦截 startSession 落点，双保险）。
- **右栏默认宽度收窄**：仅插件右栏面（对外工作台/联系人协作/资源中心）在场且宿主右栏宽度=出厂默认（视口×45%）时收窄 20% 给主会话让空间；用户拖拽调整过的宽度不干预（宿主分裂柄原样可用）。

### 5.2 审批门语义（Rev.2.11，默认直通 + 例外出卡）

`approvalGate: 'on'`（缺省）下，**一般任务全程零卡片**：智能体围栏内的对话/问答/任务执行/结果回复直接处理。仅三类例外出卡：
1. 信封显式携带例外旗（`gateExceptionFlags` 默认 `high_risk_op` / `destructive` / `outside_workspace_data`，a2a 块用 `a2a_<flag>: true`、裸 `<flag>: true` 别名或 `a2a_exception_flags` 声明；旗名须为标识符且不得是信封保留键 `id/from/to/threadId/attachments/noReply/ts` 等）；
2. 围栏拒绝事件转知情卡（`FS_SANDBOX_DENIED`，可视化非许可闸）；
3. 配对/信任变更（配对卡，永远人工裁决）。

未命中例外 = 零卡直通，这是产品设计初衷（减少人工审批量）。

## 6. approvalGate 开关（审批闸旁路）

端侧部署缺省 `approvalGate: 'on'`：按 Rev.2.11 语义=**默认全直通、例外清单命中才出卡**（见 §5.2；不是「外部请求一律审批」）。例外清单可用 `gateExceptionFlags` 按需增删（整行覆盖该键：显式数组**原样生效，不再与默认并集**；传 `[]` 即清空默认三类、全部直通）。未配置该键时才使用默认清单。

若某台设备的部署形态确定要走**完全自动应答**（连例外卡也不出、无人类在侧盯待办），在该设备用户层 cordis.patch.yml（或 --patch 覆盖层）的 `edge-collab` 行 config 里加一行：

```yaml
        approvalGate: 'off'
```

off = 审批闸旁路：一切 peer 信件不再出卡停靠（含例外旗信），回到既有自动应答行为（spec 选型 5 场景保持开关；信任建立/撤销不受此开关影响——pairing 仪式永远要人批准）。

## 7. 常见问题

| 症状 | 先查 |
|---|---|
| 发现列表空 | 第 4 节防火墙三步；启动日志 `firewall_rule_present/added/verify_timeout/missing`（`verify_timeout`=规则大概率已生效、按 §4.2 人工核验；missing 看 `needsAdmin`/`error`，UAC 取消则手动补或重启）；启动日志网卡绑定行（`discovery_iface_only_virtual`=只有虚拟网卡被回退使用，看排除清单并关代理 TUN 或设 `bindInterface`）；组播组/端口两端是否一致 |
| 配对按钮报「不在发现缓存」 | 对端 announce 过期（15s TTL），等下一拍或查对端进程是否存活 |
| 批准后仍收不到消息 | 双端信任态是否 `authorized`（发现页行内徽标）；对端 pairPort 是否被本机防火墙 TCP 拦（同第 4 节，TCP 规则也要） |
| 消息发出但时间线一直「已发出」 | outbox 待转发→数据面投递失败，看 `a2a.log` 中该 envelopeId 的 `dispatch_failed`（httpStatus/retryable/reason/attempt）与 `peer_send_failed` |
| 打开 UI 后中区显示「标准模式」/入口变成 standard 会话 | 宿主 blank 复用 `reuseLive` 把置顶会话 preset 重置为 standard；查 `a2a.log` 的 `edge_preset_selfheal`（restored/replaced）与 `edge_preset_selfheal_failed`；若持续失败看 `session_isolation_discard` 是否因非 blank/locked 触发重建（见 §3.2） |
| `preset_api_unavailable` / `preset_register_failed` / `preset_file_write_failed` | 运行时 preset 注册失败：查 `host_capabilities` 的 `presetMode`（none/register/file）与 `presetOk`；确认宿主有 `agentPresets` 服务（新宿主 `register`，旧 Desktop 2.0.4 为文件式）；旧宿主还需确认 profile node_modules 可解析 `@local/dsh-edge-collab` 与 `@deepseek-ai/*`。详见 §3.2 兼容矩阵 |

## 8. 排障（日志系统，2026-12-29 深化）

### 8.1 级别与配置

分级：`debug | info | warn | error`。文件写入策略：**全级别（含 `debug`）都落 `<logDir>/a2a.log`**；stdout 按配置级别过滤：`debug` 只落文件（默认 info 下不输出 stdout）；`info/warn` → `console.warn('[a2a-log] ' + 单行JSON)`；`error` → `console.error('[a2a-log] ' + 单行JSON)`。

| 配置键 | 缺省 | 说明 |
|---|---|---|
| `logLevel` | `'info'` | `debug\|info\|warn\|error`；`setLevel()` 运行期可改 |
| `logDir` | `<dataDir>/a2a-logs` | 日志目录（`a2a.log` 所在目录） |
| `logMaxBytes` | `5242880`（5MB） | 单文件轮转阈值 |
| `logRetention` | `1` | 轮转保留份数：`1`=仅 `a2a.log.1`（与旧版兼容）；`N`=保留 `.1..N`；`0`=不保留旧份 |
| `logRetryIntervalMs` | `5000` | 写盘失败后的节流重试间隔（失败后不再永久停写，恢复自动续写） |

文件路径 `<logDir>/a2a.log`；默认 `<dataDir>/a2a-logs/a2a.log`。轮转保留 `a2a.log` + `a2a.log.1`（兼容旧 `LOG_ROTATE_BYTES` 语义）。写失败时后续事件按 `logRetryIntervalMs` 节流重试；`logger.getFileStatus()` 暴露 `{fileOk, failures, writes, lastError}`。

**字段口径**（保留字段不可被 payload 覆盖；`ts/level/code` 恒由 logger 写入）：

`ts, level, code, traceId, envelopeId, parentEnvelopeId, threadId, requestId, sessionId, approvalId, deviceId, fromDeviceId, toDeviceId, peer, actor, step, ok, status, reason, reasonCode, durationMs, note`（+ 事件特定字段如 `httpStatus/attempt/trigger/rpcId/arrival/action/exceptionFlags/fp`）。

**中央脱敏/截断**：`body` → `[redacted len=N]`；`token/credential/privateKey/privKeyPem/pubKeyPem/sig/signature/authorization/password/secret` → `[REDACTED]`（永不落盘）；`fp` 只保留前 8 位；`note` 截断 400 字符；其它字符串截断 1000 字符；循环引用/BigInt 安全降级；序列化异常降级为文本 JSON 行（fail-open，日志永不抛入业务链路）。

### 8.2 事件码表

**启动/会话/工作区（index.js）**

| 码 | 级 | 关键字段 | 含义 |
|---|---|---|---|
| boot | info | pluginVer/selfDeviceId/displayName/dataDir/logLevel | 插件构造完成（生效配置快照） |
| edge_workspace_ensure | info/warn | ok/status/workspaceId/durationMs/attempt | 对外工作区 row 解析/创建/失败 |
| edge_session_ensure | debug/info/warn | ok/status(reuse/create/rate_limited/list_failed/create_failed)/source/sessionId/durationMs/presetSelfHealed | 置顶会话 ensure 决策（presetSelfHealed=true 表示先自愈选回 edge 预设后复用） |
| edge_session_ensure_failed | warn/error | status/reason | 置顶会话 ensure 失败（list/create/频控） |
| session_reuse / session_created | debug/info | sessionId | 兼容旧事件（仍保留） |
| session_isolation_discard | warn | sessionId/source/reason/preset/expectedPreset | pin 确实不可恢复被弃（含 preset 自愈 locked/failed/替代后弃旧钉；弃钉同步重置 create 频闸） |
| edge_preset_selfheal | info | sessionId/newSessionId/preset/expectedPreset/source/mode/status(restored/replaced) | 宿主 blank 复用重置 preset 后插件自愈选回 edge-collab-agent（presets_select / session_create_reuse） |
| edge_preset_selfheal_failed | warn | sessionId/reason/preset/expectedPreset/source/status(locked/failed) | 预设自愈失败（非 blank locked 或 API 异常） |
| thread_session_materialized | info | threadId/sessionId/durationMs/title | 线程协作会话首建物化 |
| thread_session_bind_cleared | info | threadId/sessionId/reason | 绑定会话被用户删/归档后清映射 |
| thread_session_create_failed | error | threadId/reason | 线程会话 create 失败/返回非法 id |
| attach_selfheal | info/warn | sessionId/workspaceId/source/ok | 会话向工作区 row attach 自愈 |
| row_guard_heal | info | sessionId/workspaceId/source | row 成员自愈（仅 attachSession host API / 盘上恢复完整；绝不整文件回写） |
| row_guard_incomplete | warn | wsId/missingSids/attempt/backoffMs/readError/writerPid/writerPort/registryPath/fileMtimeMs/fileSize/diffLines | workspace.json 不完整（只读核对，含跨实例写入者线索） |
| row_guard_failed | warn/error | workspaceId/sessionId/reason/attempt | 工作区 ensure/attach/守护失败 |
| thread_reconcile_rebound | info | threadId/sessionId | 注册行按标题尾段回绑会话 |
| workspace_isolation_missing | warn | reason(storageDir 隔离 root 仍被共享写 shared_registry_still_in_use / 默认共享 root 见他实例 row shared_default_root_conflict)/storageDir/isolatedRegistry/sharedRegistry/sharedRegistryExists/dataDir | 启动自检：确有共享 storage root 冲突证据才告警（默认单实例/独立 DSH_HOME 不告警） |
| workspace_isolation_default | debug | storageDir/registry/dataDir/dshHomeIsolated/workspaceRoot | 默认存储布局自检通过（无共享冲突证据，debug 可观测，不污染 warn） |
| edge_session_rename_failed | warn | sessionId/reason/durationMs | 置顶会话改名失败（best-effort） |
| thread_session_list_failed | warn | threadId/sessionId/reason/durationMs | 会话 list 失败，诚实返回原绑定值（不误杀） |
| contacts_service_unavailable | error | reason | 联系人簿读取/写入异常 |

**防火墙自动配置（firewall.mjs + index.js）**

| 码 | 级 | 关键字段 | 含义 |
|---|---|---|---|
| firewall_rule_present | info | ruleName/program/profile/matchRule/via(powershell\|netsh) | 已存在覆盖当前程序（入站 Allow + Private&Public/Any + 协议 Any）的规则，跳过添加（r19：PowerShell 超时时由 netsh 降级通道确认，via=netsh） |
| firewall_rule_added | info | ruleName/program/profile/method(direct\|elevated)/matchRule/via/durationMs | 已添加规则且二次 detect 确认成功（method=elevated 表示经一次 UAC 提权） |
| firewall_rule_verify_timeout | warn | ruleName/program/method/addedExitOk/elevatedOk/reason(detect_timeout\|detect_failed\|parse_failed)/via/error/durationMs | **中性事件（r19）**：add（或 UAC 提权）已成功执行但二次确认超时/失败——不断言缺失，规则很可能已生效；按 §4.2 ③ 命令人工核验即可，不触发 missing |
| firewall_rule_missing | warn | reason/needsAdmin/program/ruleName/error/via/durationMs | 自动配置确认规则**确实**缺失：add/提权明确失败（needsAdmin=true）或二次 detect 明确返回未命中（needsAdmin=false）；需手动放行，不静默不抛错（r19 起确认通道超时不再计入本事件） |
| firewall_rule_skipped | debug | reason(config_disabled\|env_disabled)/platform/program | 显式配置或环境变量禁用了自动配置（edgeServices:false 与测试上下文静默跳过） |
| firewall_rule_unsupported | debug | platform/program/ruleName | 非 Windows 平台不执行系统命令，需按 OS 防火墙/UAC 提示手动放行入站 |

**配对/信任（pairing.mjs + edge-services.mjs）**

| 码 | 级 | 关键字段 | 含义 |
|---|---|---|---|
| pair_keys_created | info | deviceId/fp8 | 首次生成设备密钥对 |
| pair_ledger_corrupt | warn | reason/backupCorrupt | 配对账本损坏（备份 `.bak-corrupt` 后重建） |
| pair_ledger_write_failed | error | reason | 配对账本写失败 |
| pair_state_restored | info | pendingCount/outgoingCount/decidedCount | 启动恢复进行态账本 |
| pair_initiated | info | requestId/deviceId/reused/durationMs/ok/reason | 发起配对（含幂等复用/拒绝原因） |
| pair_request_received | info | requestId/deviceId/displayName/fp8/duplicate | 收到验签通过的 pair_request（含幂等重发） |
| pair_verify_failed | warn | requestId/deviceId/reason | pair_request/pair_response 验签/TOFU/字段校验失败 |
| pair_decided | info/warn | requestId/deviceId/decision/actor/trustBefore/trustAfter/ok/reason | 人类裁决（approved/rejected/幂等/拒绝原因） |
| pair_confirmed | info | requestId/deviceId/trustBefore/trustAfter/fp8 | 对端 pair_response 批准 → 双向 authorized |
| pair_rejected_by_peer | info | requestId/deviceId/reason | 对端拒绝配对 |
| pair_unsolicited_response | warn | requestId/deviceId/reason | 无对应 outgoing 的 pair_response 被丢弃 |
| trust_revoked | info/warn | deviceId/trustBefore/trustAfter/cleared{pending,outgoing,decided} | 撤销信任（清进行态+吊销凭据）；对端 401/403 终态时本侧同步调用 revoke 标记 |
| credential_dropped | info | deviceId/cached | 凭据缓存删除（批准/确认/撤销路径） |
| pair_outgoing_abandoned | warn | requestId/deviceId/reason | 出站请求/响应确定性失败放弃 |
| pair_send_attempt | info/debug | requestId/deviceId/status(pair_request/pair_response)/attempt/startAt | pair-out 发送前打点（首次 info；重试降 debug） |
| pair_send_deferred | debug | requestId/deviceId/attempt/reason/httpStatus | 无路由/可重试失败入重试队列（无路由跳过空转尝试，仅记一次） |
| pair_send_sent | info | requestId/deviceId/attempt/durationMs/httpStatus | pair-out 对端受理 |
| pair_send_failed | warn/error | requestId/deviceId/reason/retryable | 确定性拒绝/TTL 耗尽/异常 |
| pair_send_retry_recovered | info | requestId/deviceId/attempt/durationMs | 重试后成功恢复 |
| pair_card_restore_failed | warn | requestId/deviceId/reason | 启动恢复补卡失败 |
| pair_card_create_failed | warn | requestId/deviceId/reason | 入站配对卡创建失败 |
| pair_state_restore_failed | error | reason | 启动恢复整体失败 |
| pairing_cards_reconciled | info | restoredCards/cardFailures/reconciledCount/outgoingRestored/responsesRestored | 启动恢复对账汇总 |

**审批（approval-engine.mjs + index.js）**

| 码 | 级 | 关键字段 | 含义 |
|---|---|---|---|
| gate_summary | info | envelopeId/threadId/fromDeviceId/action/approvalId/exceptionFlags | 审批门决策摘要（默认 info 可见；同状态变化才打） |
| gate_decision | debug | 同上 + merged/dedup | 逐封分类细节 |
| card_created | info/debug | envelopeId/approvalId/dedup/arrival/created | 出卡/归并（既有 pending 重评降噪 debug+dedup:true） |
| approval_card_created | info | approvalId/envelopeId/threadId/fromDeviceId/exceptionFlags/type | 新审批卡落账 |
| approval_card_merged | info | approvalId/envelopeId/arrival | 同逻辑请求归并（arrivals 增加） |
| approval_card_created_pairing | info/debug | approvalId/requestId/deviceId/fp8/dedup | 配对审批卡创建/去重 |
| fence_card_created | warn/debug | approvalId/threadId/sessionId/dedup | 围栏拒绝知情卡 |
| approval_decided | info | approvalId/envelopeId/decision/from/to/via/approver/actor/scope/durationMs | 决策状态迁移 |
| approval_decide_rejected | warn | approvalId/decision/reason/ok | 非法决策/未知 id/非法迁移（approval-engine 路径另带 actor/via/status/envelopeId/threadId） |
| approval_card_routing_failed | error | approvalId/decision/error/reason | 配对卡路由/状态回写失败 |
| approval_sweep_expired | info | count/approvalIds | TTL 清扫过期卡 |
| approval_reconciled | info | count/reconciled/expired | 启动按配对账本补迁移/清理陈旧卡 |
| approval_ledger_corrupt / approval_ledger_write_failed | warn/error | reason | 审批账本损坏/写失败 |
| envelope_settled | info | envelopeId/approvalId/outcome(rejected\|expired\|revoked\|archived\|cancelled)/reason | 信封归档/结算事件 |
| envelope_archive_failed | warn/error | envelopeId/approvalId/outcome/reason | 信封归档失败（留 inbox 重试） |
| approval_verdict_injected | info | envelopeId/approvalId/threadId/decision='approved'/decidedAt/sessionId/requestId | 审批结论（含 approvalId/时间/decision）写入 nudge prompt 的注入点 |
| approval_verdict_stale | warn | envelopeId/approvalId/threadId/sessionId/requestId/approvalStatus/reason | 审批记录缺失或非 approved → 本批 nudge 丢弃（信封归档/退回未读） |
| fence_denied | warn | threadId/approvalId | 围栏拒绝触发知情卡（兼容旧码） |

**发现（discovery.mjs）**

| 码 | 级 | 关键字段 | 含义 |
|---|---|---|---|
| discovery_start | info | retryAttempt/announceGroup/announcePort/multicastTTL | start 调用 |
| discovery_iface_bind | info | ifaceName/ifaceIp/retryAttempt/explicit/requested/excluded[]/candidates[] | 绑定所选网卡（r19：携带完整选卡决策——排除清单含逐条 name/ip/reason、显式配置标记） |
| discovery_iface_only_virtual | warn | ifaceName/ifaceIp/excluded[] | 全部候选被判定 TUN/虚拟网卡（名称+地址双层过滤后为空）→ 回退旧口径使用首个非内部 IPv4；不静默，建议关代理 TUN 或设 `bindInterface` 显式指定（r19） |
| discovery_iface_requested_missing | warn | requested | 配置 `bindInterface` 指定的网卡/IP 在本机不存在 → 回退自动选卡（r19） |
| discovery_iface_missing | warn | retryAttempt/retryInMs | 无可用物理网卡（退避重试） |
| discovery_bind_ok | info | ifaceName/ifaceIp/multicastInterfaceSet/multicastTTL | bind+membership 成功 |
| discovery_socket_error | warn | reason/status(socket_error\|bind_failed\|membership_failed)/retryInMs | socket 错误/绑定失败 |
| discovery_multicast_config_failed | warn | which(setMulticastTTL\|setMulticastInterface\|addMembership)/reason | 组播配置失败 |
| discovery_announce_fail | warn | consecutiveFailures/totalFailures/reason | 广播发送失败（持续计数，不限前 3 次） |
| discovery_announce_recovered | info | previousFailures/totalFailures/durationMs | 广播发送恢复（故障窗口恢复事件） |
| discovery_peer_seen | info(new)/debug(refresh) | deviceId/displayName/ip/pairPort/fp8/isNew | 发现对端 |
| discovery_peer_expired | info | deviceId/displayName/ip | 对端 TTL 过期移出缓存 |
| discovery_bad_packet | debug | reason | 坏包丢弃（非 JSON/字段冻结/proto/deviceId/port 等） |
| discovery_stop | info | — | 停止发现 |

**数据面（dataplane.mjs）**

| 码 | 级 | 关键字段 | 含义 |
|---|---|---|---|
| dataplane_listen | info | port/host | HTTP 服务监听成功 |
| dataplane_listen_failed | error | error/reason/host | 监听失败（已回收可重试） |
| dataplane_server_error | warn | reason | 已 settle 后的 server error |
| dataplane_stop | info | port | 服务停止 |
| http_request | error(≥500)/warn(4xx)/info(POST 2xx)/debug(GET 2xx) | status/httpStatus/method/path/durationMs/peer | HTTP 请求摘要 |
| http_auth_failed | warn | reason(missing_credential\|invalid_credential) | 凭据缺失/无效（凭据值永不记录） |
| http_body_invalid | warn | reason | 请求体非法 JSON / A2A Message 形状不合法 |
| http_payload_too_large | warn | limit/size | 体积超限（413） |
| http_pair_in_rejected | warn | path/requestId/reason/httpStatus | pair 端点上游拒绝 |
| dataplane_intake | info/error | envelopeId/threadId/peer/ok/status/reason/durationMs | /a2a/message 入站摄取结果（5xx 写盘失败为 error） |
| artifact_in / artifact_out | info | peer/sha8/size/deduped | 文件上传落盘（去重）/下载 |
| peer_send_attempt | debug | envelopeId/peer/attempt/startAt | 出站 HTTP 发送前 |
| peer_send_failed | warn(首次)/debug(重试) | envelopeId/peer/httpStatus/retryable/reason/attempt/durationMs | 出站 HTTP 失败（无路由/非 2xx/异常；同信封重试降 debug 防刷屏） |
| send_file | info/warn | peer/sha8/size/reason/httpStatus/durationMs | 文件上传结果 |

**投递（edge-services.mjs）**

| 码 | 级 | 关键字段 | 含义 |
|---|---|---|---|
| delivered | info | envelopeId/threadId/peer | 入站写盘成功后打点（写失败不伪造） |
| inbound_persist_failed | error | envelopeId/threadId/peer/reason | 入站写盘失败（数据面回 5xx） |
| inbound_duplicate_suppressed | debug | envelopeId/reason | 入站重复 messageId 抑制 |
| dispatch_attempt | info(首次)/debug(重试) | envelopeId/threadId/peer/attempt/startAt | outbox 投递前打点（替代旧 dispatched；重试降 debug 防刷屏） |
| peer_ack | info | envelopeId/httpStatus/durationMs/retryable/attempt | 对端 HTTP 200 受理 |
| dispatch_failed | warn(首次)/debug(重试) | envelopeId/httpStatus/retryable/reason/attempt/durationMs | 投递失败 |
| dispatch_rejected | warn | envelopeId/threadId/peer/httpStatus/attempt/durationMs/retryable=false/revoked/purged | 对端 401/403（凭据失效/信任撤销）终态：同步 revoked、清 outbox、停止重试（仅记一次） |
| dispatch_skipped | debug | envelopeId/reason(untrusted\|no_credential\|trust_revoked) | 信任未授权/无凭据留队；trust_revoked 清出 outbox |
| flush_summary | debug | attempted/sentCount/failedCount/skippedCount/pending/status | 每轮 flush 汇总 |
| dispatch_recovered | info | envelopeId/attempt/durationMs | 重试后投递成功恢复 |
| contact_renamed | info | deviceId/oldDisplayName/displayName | 发现公告改名联动联系人簿 |
| edges_started / edges_stopped / edges_start_failed | info/info/error | pairPort/announceGroup/reason | 边缘服务生命周期 |
| bus_handler_error | error | reason | 事件总线 handler 异常（隔离后继续） |
| outbox_purged | warn | envelopeId/threadId/peer/reason | 撤销信任后清理 outbox 中发往该对端的待投递信封 |
| outbox_expired | warn | envelopeId/threadId/peer/ageMs/outboxTtlMs | outbox 信封超 TTL（默认 24h，`outboxTtlMs` 可配）清理 |
| outbox_evicted | warn | envelopeId/threadId/peer/outboxMaxCount | outbox 超上限（默认 500，`outboxMaxCount` 可配）淘汰最旧信封 |
| outbox_purge_failed | warn | envelopeId/peer/reason | outbox 清理单封失败（保留待下一轮） |

**信封/线程/自动流（index.js）**

| 码 | 级 | 关键字段 | 含义 |
|---|---|---|---|
| queued_local | info | envelopeId/threadId/peer/parentEnvelopeId/sessionId/rpcId/trigger(trigger nudge/rpc/user-pinned)/flags/attachmentsCount | 信封落 SENT+outbox |
| reply_decided | info/debug/error | decision/reason/targetDeviceId/sessionId/rpcId/trigger | 回合后发送决策（queued/suppressed/rejected/none/failed） |
| a2a_block_missing | warn（声称已发）/debug | sessionId/threadId/rpcId/turnKey/turnId/trigger/reason/claimed | 回合文本无 ```a2a 块（只有声称已发才 warn，普通无块降噪 debug） |
| a2a_send_tool | info/error | envelopeId/threadId/peer/sessionId/rpcId/turnKey/turnId/trigger/status/ok | 模型经 a2a_send 工具真实出站（与 queued_local 同信封 id）；异常路径 error 带 reason |
| a2a_hallucination_guard | warn | sessionId/threadId/rpcId/trigger/requestId/ok/status | 模型声称已发无出站 → 回注可见纠正提示（要求调用 a2a_send 或如实说明未发） |
| a2a_protocol_injected | info | sessionId/scope/tool/protocol/ok/status | preset 运行时上下文注入 a2a 发送协议 + 工具指引 |
| send_skipped | info | sessionId/threadId/rpcId/turnKey/turnId/trigger/reason | 发送跳过原因（target_null/force_none/duplicate/terminal_thread 等） |
| turn_end | info | sessionId/threadId/rpcId/turnKey/turnId/turnNo/trigger/streamChars/finalChars/ok/status | 回合结束采集（事件驱动/补拍/tick 三路统一；原 `[a2a-diag] turn end` 结构化版） |
| turn_dispatch | info/debug/warn | sessionId/threadId/rpcId/turnKey/turnId/trigger/durationMs/status(envelopeId 仅 tool_sent_skip)/ok | 回合 dispatch 开始(started)/完成(done)/去重跳过(duplicate_skipped)/tool_sent_skip/force_none_skip/失败 |
| outbound_marked_delivered | info/warn | envelopeId/threadId/peer | SENT 副本 delivered 标记 |
| reply_received | info | envelopeId/threadId/peer/origin | 入站回信被 nudge（user-initiated/self-initiated 均记） |
| contact_digest_injected | info | count/version/contactsVersion/sessionId/threadId/requestId/scope | 联系人簿摘要注入（nudge 或 preset 运行时上下文；preset 注入带 scope 并节流） |
| nudge_admitted | info | threadId/sessionId/requestId/envelopeIds/count/durationMs | nudge 被会话受理（替代语义 `admitted`；同时保留 `injected_collab` 兼容） |
| injected_collab | info | 同上 | 兼容旧事件（协作会话注入） |
| nudge_skipped | info/warn | threadId/peer/reason(pending_approval\|thread_terminal\|thread_terminal_report_only\|session_unavailable)/status/count/envelopeIds | 本拍不 nudge（session_unavailable 为 warn；thread_terminal_report_only=终态线程回信已回报用户仅停 nudge；pending_approval=held 信封逐封跳过：envelopeIds 列出本拍 held 集合（≤10，按文件名排序），不注入/不标已见，其余信封与其他线程照常继续 nudge） |
| nudge_rejected / nudge_failed | warn | threadId/sessionId/requestId/reason/durationMs | ack 未受理 / prompt 抛错 |
| nudge_inflight_retry | info | threadId/sessionId/requestId/reason | 失败清 seenInbox、下一拍重试 |
| pinned_report | info/warn | threadId/sessionId/requestId/envelopeIds/ok | user-initiated 结果回报入置顶会话 |
| force_none_armed / force_none_cleared | info | threadId/reason | force-None 置位/清除 |
| inbox_wake | debug | reason(inbound_intake\|inbound_watch\|terminal_annotation_intake\|terminal_annotation_watch\|approval_decided\|inbox_wake)/ok/status | 入站活动即时唤醒收件箱处理（合并同拍多次请求；approval_decided=UI 裁决后即时重评 inbox） |
| terminal_annotation | info/warn/error | envelopeId/threadId/peer/state/outcome/approvalId/reasonCode/reason | 终态标注信封入 outbox（envelopeId 与投递链串联） |
| terminal_annotation_skipped / terminal_annotation_failed | warn/error | threadId/state/reasonCode/reason | 无对端/写 outbox 失败 |
| thread_terminal_annotation | info | envelopeId/threadId/peer/reasonCode/state/outcome/approvalId/peerReasonCode | 收到对端终态标注按标注收口（同线程仍有未消费信件时先延后） |
| terminal_annotation_deferred | info | envelopeId/threadId/peer/state/count | 同线程仍有未消费普通入站信封 → 终态标注暂缓（留 inbox、不标 seen；状态变化才重复打） |
| terminal_report_delivered | info | threadId/peer/state/envelopeIds/count/requestId | 终态线程的 user-initiated 回信已投递置顶会话回报（不 nudge，随后归档） |
| reply_dropped_terminal | warn | envelopeId/threadId/peer/state/origin | 终态线程回信无回报通道（或非 user-initiated）被丢弃归档，永不 nudge |
| thread_closed_without_report | warn | threadId/state/reasonCode/via | user-initiated 线程收口但全程无 reply_received/pinned_report（结果可能未送达用户） |
| thread_terminal_skip | info | threadId/state/count | 终态线程来信归档不 nudge |
| thread_closed | info | threadId/sessionId/peer/state/reasonCode/reason/durationMs/[outcome/approvalId/peerReasonCode/closedLocal/hadLocalRow] | 线程收口统一事件（done/expired/aborted）；审批拒绝侧无本地行时 note 带 `no_local_thread`、hadLocalRow=false |
| thread_expired / thread_done | warn/info | threadId/sessionId/reason/reasonCode | 兼容旧码（已带 reasonCode） |
| lifecycle_watch | debug | count | 生命周期轮询观测 |
| lifecycle_deferred_busy | debug | threadId/reasonCode/localBusy/pendingApproval/inboxMail | 到期/收口因忙/卡/未读信延后 |
| loop_guard_triggered | warn | threadId/outCount/threshold/pauseMs | 循环护栏触发 |
| dup_suppressed | debug | envelopeId/threadId/peer/reason | 入站纵深去重/出站单发闸 |
| terminal_send_rejected | warn | threadId/peer/status/reasonCode | 终态线程拒绝发信 |
| archived | info/warn | envelopeId/threadId | 兼容旧归档事件（与 envelope_settled 并行） |
| poll_tick_failed / lifecycle_poll_failed / pipeline_tick_failed | error/warn | reason | 定时轮询异常（持续可见） |

**绑定关系说明**：`gate_pass` 旧概念已拆为 `gate_summary`（info 决策摘要）+ `gate_decision`（debug 逐封细节）；`admitted` 正式事件码为 `nudge_admitted`（`injected_collab` 保留兼容）；`dispatched` 改为发前 `dispatch_attempt`（带 `attempt/startAt`）+ 成功后 `peer_ack`；`dispatch_deferred` 改为 `dispatch_failed`（含 `httpStatus/retryable/attempt`）。

### 8.3 定位流程（逐跳归因）

1. 复现前 patch 设 `logLevel: 'debug'`（默认 info 已含全部关键链路/失败/恢复事件）并重启实例。
2. 按身份串全链：
   - 按信封：`grep '"envelopeId":"m-xxxx"' ~/.dsh/a2a-logs/a2a.log`
   - 按配对：`grep '"requestId":"pair-xxxxxxxxxx"' ~/.dsh/a2a-logs/a2a.log`
   - 按会话：`grep '"sessionId":"session-…"' ~/.dsh/a2a-logs/a2a.log`
   - 按回合：`grep '"turnKey":"…"' ~/.dsh/a2a-logs/a2a.log`（`a2a_send_tool`/`turn_end`/`turn_dispatch`/`queued_local`/`reply_decided` 同回合共享 rpcId+turnKey+turnId）
   - 按审批卡：`grep '"approvalId":"apr-…"' ~/.dsh/a2a-logs/a2a.log`
   - 按 trace：事件同行可带 `traceId`，`grep '"traceId":"…"'` 串起跨跳（如手动注入 traceId 的场景）。
3. 对照 8.2 核对跳数，缺哪一跳=断点：
   - 发送侧：`queued_local` → `dispatch_attempt` → `peer_ack`；缺 `peer_ack` 看同 envelopeId 的 `dispatch_failed`（httpStatus/retryable/reason）+ `dispatch_skipped`（untrusted/no_credential）+ `peer_send_failed`（no route/超时/4xx）+ `flush_summary`（每轮聚合）。
   - 接收侧：`http_request`(POST /a2a/message → 200) → `dataplane_intake`(ok) → `delivered`（写盘成功）→ `gate_summary`/`gate_decision`（action=hold/nudge/drop）→ `card_created`/`approval_card_created`（出卡）→ `approval_decided`（人工批准）→ `approval_verdict_injected` → `nudge_admitted`（+ `injected_collab`）→ `envelope_settled`（消费归档）→ `turn_end` → `reply_decided` → `queued_local`。
   - 失败路径：`inbound_persist_failed`(error) 对应发送侧收到 5xx → `dispatch_failed`(retryable=true) → 下一轮 `dispatch_recovered`；写盘失败见 `*_write_failed`/`*_corrupt`。
   - 配对：`pair_initiated` → `pair_send_attempt` → `pair_send_sent`（或 `pair_send_deferred`/`pair_send_failed`/`pair_send_retry_recovered`）→ 对端 `pair_request_received` → `approval_card_created_pairing` → `pair_decided` → `pair_send_attempt`(pair_response) → 发起方 `pair_confirmed`（或 `pair_rejected_by_peer`/`pair_unsolicited_response`/`pair_verify_failed`）→ `credential_dropped`（批准/撤销）/ `trust_revoked`。
   - 审批结论异常：`approval_decided` 后 nudge 侧无 `approval_verdict_injected` 而出现 `approval_verdict_stale`(approvalStatus/reason，信封归档/退回未读) → 卡状态与账本不一致或未批准。
   - 线程收口：`lifecycle_watch` → `lifecycle_deferred_busy`（若延后）→ `thread_closed`(state/reasonCode/outcome?/approvalId?；审批拒绝侧无本地行看 `hadLocalRow=false` + note `no_local_thread`) → `terminal_annotation`(envelopeId=term-…) → 发送侧 `dispatch_attempt`/`peer_ack` → 对端 `thread_terminal_annotation`。对端收到标注但同线程仍有未消费信 → `terminal_annotation_deferred`(count)，清完后再收口。
   - 收口缺回报：user-initiated 线程收口出现 `thread_closed_without_report`(via/reasonCode) 说明全程无 `reply_received`/`pinned_report`；终态线程回信走 `terminal_report_delivered`（已回报置顶，`nudge_skipped` reason=`thread_terminal_report_only`）或 `reply_dropped_terminal`(origin，无回报通道)。快轮询发现新信/标注可看 `inbox_wake`(reason=inbound_watch/terminal_annotation_watch)。

## 9. 版本升级（从 GitHub 重装，r34 起，2026-12-30）

### 9.1 升级步骤（对端机）

1. **插件页重装 GitHub 地址**：打开 Desktop 侧栏「插件」页 →「添加插件」→ 输入 `https://github.com/user-Dorian/dsh-edge-collab`（分支 `main`，仓库根=插件根；覆盖安装同一路径，Desktop 自动落 profile 依赖并写 `dsh.profile.bundles`）。装前请对端先把本文件旧版步骤装过的本地路径条目移除（同一 bundle 名重复安装=覆盖，不产生双实例）。
2. **重启 Desktop**：desktop profile 虽有 `patchReload: live` 热生效，但 r34 涉及账本 schema 迁移（contacts v1→v2 / threads v2→v3，首写自动 `.bak` 备份）与 RPC manifest 变更，**必须完整重启**（退出 Desktop 进程再启动，不要只刷新窗口）。
3. **批 UAC**：重启后插件防火墙自动配置若弹一次 UAC 提权（`netsh` 添加入站规则），点批准；取消则按 §4.2 手动放行（日志 `firewall_rule_missing` 带 `needsAdmin` 即此因）。

### 9.2 版本兼容说明（单侧升级可跑）

- **发现/配对不受影响**：announce protoVer 冻结，新旧版本互相发现、配对、互发信件全程正常。
- **单侧新版（对端旧版）**：对端旧版不发送 `a2a_done` → 新版线程由 per-peer 兜底静默收尾（默认 600s；若配置显式回填 90s 则旧行为），线程照常收口，只是不提前；旧对端收到新版 `agent_done` 终态标注时按既有 done 语义收口（reasonCode 仅新增枚举、只作展示），不崩。
- **账本自动迁移，无需手工操作**：contacts v1→v2、threads v2→v3 双格式读，升级后首次写入自动落 `.bak-<ts>` 备份；回滚=还原备份文件（迁移三律，spec §7）。

### 9.3 升级后核验清单

| # | 核验项 | 方法/判据 |
|---|---|---|
| 1 | 发现绑定成功 | 日志（`<dataDir>/a2a-logs/a2a.log`）grep `"code":"discovery_bind_ok"`——`ifaceIp` 应为物理网卡 IP（非 `198.18.*`/`169.254.*`）；TUN 代理场景见 §4.1 排除规则 |
| 2 | 联系人列表互见 | 双端侧栏「智能体联系人」tab 各见对方 1 行，在线圆点绿（对端在 12s 内有宣告）；互发一条测试信件：气泡正文完整、无裸 ` ```a2a ` JSON、调度词折叠为「调度记录 N 条」 |
| 3 | （仅新版侧）r34 UI 面 | 右栏 3 tab=协作/详情/审批·审计；详情 tab 四分区（基础/设备与网络/连接记录/在线状态）有值；资源中心→设置区「对外协作最长静默收尾时间（分钟）」默认 10、可改即生效 |
| 4 | （双侧均已升级时）自主收尾 | 任务完成后日志出现 `thread_done` 且 `reasonCode=agent_done` 成对（双侧）；单侧新版时对端侧仍走 `quiet_close_fallback` 属预期（§9.2） |

核验不过先按 §8.3 逐跳定位；仍不过回滚：插件页移除后重装上一版（或还原 §9.2 所述 `.bak` 账本备份），发现/配对数据不受升级影响。
   - 置顶/用户会话无 a2a 块：`turn_end` → `a2a_block_missing`(sessionId/rpcId/turnKey/reason/claimed) → `send_skipped`；若模型自然语言声称已发，可在 `turn_end` 的 `turnId/rpcId/turnKey` 与前后 `nudge_admitted`/`a2a_send_tool`/`peer_ack` 间发现缺跳。回合 `turn_dispatch` 按 status 定位：duplicate_skipped=15s 同文本去重、tool_sent_skip=本回合已由 a2a_send 工具出站、force_none_skip=线程 force-None、failed/dispatch_threw=异常。
4. 一条任务全链示例（精简，按时间序）：
   ```
   boot            pluginVer=0.1.0 selfDeviceId=dev-A dataDir=… logLevel=debug
   queued_local    envelopeId=m-1 threadId=t-1 trigger=rpc rpcId=rpc-send-… sessionId=null
   dispatch_attempt envelopeId=m-1 attempt=1
   http_request    POST /a2a/message → 200 durationMs=12 peer=dev-B
   dataplane_intake envelopeId=m-1 threadId=t-1 peer=dev-A ok=true status=200
   delivered       envelopeId=m-1 threadId=t-1 peer=dev-A
   gate_summary    envelopeId=m-1 action=nudge exceptionFlags=[] approvalId=null
   nudge_admitted  threadId=t-1 sessionId=session-B requestId=a2a-auto-… envelopeIds=m-1 durationMs=35
   contact_digest_injected count=2 version=1a2b3c4d
   turn_end        sessionId=session-B threadId=t-1 rpcId=a2a-auto-… turnId=turn-…
   reply_decided   decision=queued targetDeviceId=dev-A envelopeId=m-2
   queued_local    envelopeId=m-2 threadId=t-1 trigger=nudge rpcId=a2a-auto-…
   dispatch_attempt envelopeId=m-2 attempt=1 → peer_ack httpStatus=200 durationMs=9
   ```
   队列面板与日志对照：`queueSnapshot` 每行 `lastEvent{code,label,at}` = 该线程最后真实事件；面板「排队中」若日志显示 `nudge_admitted`/`peer_ack`/`delivered` 齐全=真等待，缺跳即断点。
