# 第二台设备引导（bootstrap-remote）

目标：在局域网内第二台设备上从零装好 `@local/dsh-edge-collab`，与首台设备互相发现、配对、协作。全程只需本插件，无其他部署面（spec 002-2 选型 8：端侧产品=单插件交付）。

## 1. 前置

- 两台设备**同一局域网**（同网段；发现用 UDP 组播 224.100.10.10:50311，TTL=1 不出路由器）。
- 两台都装 dsh web profile（`dsh --profile web` 可启动）。
- 第二台设备已装 node ≥ 20（dsh 自带则免）。

## 2. 安装

```bash
# 第二台设备上
git clone <本插件仓库地址> dsh-edge-collab
cd dsh-edge-collab/plugins/agents/dsh-edge-collab
# 投放到该设备的 dsh profile 插件目录
mkdir -p ~/.dsh/profiles/node_modules/@local
cp -r . ~/.dsh/profiles/node_modules/@local/dsh-edge-collab
```

首台设备的 patch 不用改；第二台按下面第 3 节起实例。

## 3. 启动（单实例）

用 `deploy/patch-fragment.yml` 起实例（改 `selfName`/`displayName` 为本机名字）：

```bash
dsh --profile web --patch deploy/patch-fragment.yml --host 127.0.0.1 --port 18971 --no-open
```

浏览器打开启动日志里的 `dsh web: http://127.0.0.1:18971/?token=…`。

## 4. 防火墙放行（发现不通时先查这里）

Windows 逐网络档位放行制（findings-p3-precheck §Q8 实测）：

```powershell
# ① 查当前网络档位（公用/专用/域）
netsh advfirewall monitor show currentprofile
# ② 查 node.exe 入站规则覆盖哪些档位
netsh advfirewall firewall show rule name=all dir=in | findstr /i "node"
```

发现列表为空的常见原因 = 当前档位没有 node.exe 入站放行。给规则（本机执行；端口收窄到 LocalSubnet 更稳，任何端口=程序级放行）：

```powershell
# 专用档放行（把 node 路径换成本机实际路径，where node 可查）
netsh advfirewall firewall add rule name="node.exe LAN collab (UDP in)" dir=in action=allow program="C:\users\<you>\apps\nodejs\node.exe" protocol=udp remoteip=localsubnet
netsh advfirewall firewall add rule name="node.exe LAN collab (TCP in)" dir=in action=allow program="C:\users\<you>\apps\nodejs\node.exe" protocol=tcp remoteip=localsubnet
```

自查顺序：档位 → 规则 → 双端 `deploy/patch-fragment.yml` 的 `announceGroup/announcePort` 是否一致 → 双端是否钉到同一物理网卡（启动日志 `[a2a-discovery] binding LAN interface …` 可见；**「互相看不见」的头号线索就是这两行日志选了不同网卡**，findings §Q3）。

## 5. 配对与协作

1. 双端都开「智能体会话 → 资源中心 → 发现（附近智能体）」：应看到对端（displayName/能力/版本/指纹）。
2. 一侧点行内「配对」；另一侧工作台待办出现**配对审批卡**。
3. **指纹带外比对（TOFU，必做）**：核对卡上「对端指纹」与对端「发现页本机指纹」逐字符一致——无误才批准。
4. 批准后双向 `authorized`，双方联系人簿互见，即可在协作线程互发消息（外部请求按 `approvalGate` 审批闸走卡）。

## 6. approvalGate 开关（审批闸旁路）

端侧部署缺省 `approvalGate: 'on'`（外部请求一律审批）。若某台设备的部署形态确定要走**自动应答**（无人类在侧盯待办），在它的 patch config 里加一行：

```yaml
        approvalGate: 'off'
```

off = 审批闸旁路：peer 信件不再出卡停靠，回到既有自动应答行为（spec 选型 5 场景保持开关；信任建立/撤销不受此开关影响——pairing 仪式永远要人批准）。

## 7. 常见问题

| 症状 | 先查 |
|---|---|
| 发现列表空 | 第 4 节防火墙三步；启动日志网卡绑定行；组播组/端口两端是否一致 |
| 配对按钮报「不在发现缓存」 | 对端 announce 过期（15s TTL），等下一拍或查对端进程是否存活 |
| 批准后仍收不到消息 | 双端信任态是否 `authorized`（发现页行内徽标）；对端 pairPort 是否被本机防火墙 TCP 拦（同第 4 节，TCP 规则也要） |
| 消息发出但时间线一直「已发出」 | outbox 待转发→数据面投递失败，看服务端日志 `[a2a-edge] outbox … delivery deferred` 的原因行 |
