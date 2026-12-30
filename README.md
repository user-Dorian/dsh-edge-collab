# dsh-edge-collab（局域网智能体协作插件）

`@local/dsh-edge-collab` 是 DeepSeek Harness（dsh）的端侧协作插件：让同一局域网内的多台设备互相**发现、配对、协作**——UDP 组播发现、指纹校验（TOFU）配对、审批门（默认直通、例外出卡）、信箱式收发（outbox/inbox）与置顶协作线程 UI。单插件交付，安装即全功能。

GitHub 镜像仓库：<https://github.com/user-Dorian/dsh-edge-collab>（仓库根 = 插件根，分支 `main`）。

## 安装（三通道任选其一）

### ① DSH Desktop GUI（推荐 Desktop 用户）

1. 打开 Desktop 侧栏「**插件**」页 →「**添加插件**」。
2. 输入框填以下任一：
   - GitHub 地址：`https://github.com/user-Dorian/dsh-edge-collab`
   - 本地**绝对路径**（如 clone 后的插件目录）：`D:/path/to/dsh-edge-collab`
3. 确认安装。Desktop 会检查 `package.json` 与 `dsh.bundle` 声明并自动接入当前 profile。

注意事项：

- 路径必须是**盘符开头的绝对路径**（相对路径会被拒）。
- 市场搜索框**搜不到**本插件（未发布到市场），属预期；请直接粘贴地址/路径安装。
- 当前 profile 非 desktop 时会提示**重启后生效**；desktop profile 安装即热生效（patchReload）。

### ② CLI（dsh 原生 bundle 安装）

```bash
dsh plugin --profile web add "@local/dsh-edge-collab@file:<repo-root>"
```

- 必须 `name@file:` 形式，纯路径会被当包名拒掉。
- Windows Git Bash：`file:$PWD/...` 会被 MSYS 改写，用 `pwd -W` 取盘符路径；仍被改写时加 `MSYS_NO_PATHCONV=1`。确认系统 PATH 有 `pnpm`（缺失先 `npm i -g pnpm`）。
- 装完自查：profile 的 package.json `dsh.profile.bundles` 应含 `@local/dsh-edge-collab`。

### ③ 从 GitHub clone 后按 ① 或 ② 安装

```bash
git clone https://github.com/user-Dorian/dsh-edge-collab.git
```

然后按 ① 填本地绝对路径，或按 ② `file:` 指向 clone 出的目录。

## 启动即自动完成

安装后正常启动（无需任何旗标），插件自动完成：

- **预设注册**：运行时探测宿主能力自适应注册 `edge-collab-agent` 预设（新宿主 API 注册，旧 Desktop 2.0.4 文件式落盘）。
- **防火墙自动配置**（Windows）：首次启动自动补一条入站放行规则，弹一次 UAC 提权确认；`DSH_EDGE_FIREWALL_AUTO=0` 环境变量或配置 `firewallAutoConfig: false` 可关闭。
- **发现广播**：UDP 组播 `224.100.10.10:50311`（TTL=1，不出路由器），同网段设备互相可见。
- **工作区语义**：对外工作区专用（新建普通会话自动落默认工作区，绝不进对外工作区）；内部会话可用只读工具 `a2a_edge_workspace_info` 知晓其位置与用法（详见 [docs/isolation.md](docs/isolation.md)）。

## 配对与使用（快速指引）

1. 双端打开「智能体会话 → 资源中心 → 发现」，应看到对端。
2. 一侧点「配对」，另一侧工作台出现配对审批卡。
3. **逐字符比对指纹**一致后批准（TOFU）。
4. 双向 `authorized` 后，联系人簿互见，可在协作线程互发消息。

排障（发现不通、配对收不到、消息卡投递等）见 [deploy/bootstrap-remote.md](deploy/bootstrap-remote.md)（含防火墙手动放行、日志事件码表与逐跳定位流程）。
