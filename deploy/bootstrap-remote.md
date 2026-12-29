# 第二台设备引导（bootstrap-remote）

目标：在局域网内第二台设备上从零装好 `@local/dsh-edge-collab`，与首台设备互相发现、配对、协作。全程只需本插件，无其他部署面（spec 002-2 选型 8：端侧产品=单插件交付）。

## 1. 前置

- 两台设备**同一局域网**（同网段；发现用 UDP 组播 224.100.10.10:50311，TTL=1 不出路由器）。
- 两台都装 dsh web profile（`dsh --profile web` 可启动）。
- 第二台设备已装 node ≥ 20（dsh 自带则免）。

## 2. 安装（dsh 原生 bundle，安装即生效）

插件已带 `dsh.bundle` 声明（cordis.patch.yml），走 dsh 原生安装通道，**普通启动免任何旗标**：

```bash
# 第二台设备上
git clone <本插件仓库地址> dsh-edge-collab
# 装进 profile（必须 name@file: 形式，纯路径会被当包名拒掉）
dsh plugin --profile web add "@local/dsh-edge-collab@file:$PWD/dsh-edge-collab/plugins/agents/dsh-edge-collab"
```

装完可自查：profile 的 package.json `dsh.profile.bundles` 应自动追加 `@local/dsh-edge-collab`（实测 plugtest2 验证：add 会自动追加；若你的 dsh 版本没追加，手工把包名补进 bundles 列表即可）；`dsh --profile web --dump-config` 应含 `id: edge-collab` 行。

## 3. 启动（单实例，免旗标）

```bash
dsh --profile web --host 127.0.0.1 --port 18971 --no-open
```

浏览器打开启动日志里的 `dsh web: http://127.0.0.1:18971/?token=…`。启动日志应出现 `[a2a-edge-collab]` / `[a2a-discovery]` / `[a2a-edge]` 行（= 插件已生效）。

**displayName 个体化（推荐每台不同）**：编辑该 profile 的用户层 `~/.dsh/profiles/web/cordis.patch.yml`（没有就新建），按同 id 覆盖一行（patch 语义 = 整行 config 替换，键要写全需要的）：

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

工作区 registry（`~/.dsh/storages/workspace.json`）是**全局单例文件**，所有实例共享一个「对外工作区」row：

1. 任何测试/调试实例必须用**专属 dataDir**（独立 `~/.dsh-<tag>/` + profile 配方，参考 `deploy/instance-a.yml` / `instance-b.yml`），不许复用用户面 profile，也不许裸启动（裸启动 dataDir=缺省 `~/.dsh`，测试会话直接落用户面）。
2. 全局 registry 单例文件**只允许用户面实例写**。测试实例自建的工作区/会话若与全局 row 撞 cwd，会被宿主自动记账进 row（污染用户会话树）。
3. 同机多实例**错峰启动**（间隔 ≥10s）：registry 表为进程内缓存，同秒并发 attach 是 last-writer-wins——后写者以陈旧读覆盖先写者，会丢另一实例的 pin（composer 复锁事故实证 2026-12-29）。
4. row 里出现外来会话 id 时用宿主 API 清（row.detachSession），或停机后修持久文件；不许在实例运行中手改文件（内存不刷新=无效）。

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

自查顺序：档位 → 规则 → 双端 `announceGroup/announcePort` 是否一致（缺省一致；覆盖键清单见 `deploy/patch-fragment.yml` 注释）→ 双端是否钉到同一物理网卡（启动日志 `[a2a-discovery] binding LAN interface …` 可见；**「互相看不见」的头号线索就是这两行日志选了不同网卡**，findings §Q3）。

## 5. 配对与协作

1. 双端都开「智能体会话 → 资源中心 → 发现（附近智能体）」：应看到对端（displayName/能力/版本/指纹）。
2. 一侧点行内「配对」；另一侧工作台待办出现**配对审批卡**。
3. **指纹带外比对（TOFU，必做）**：核对卡上「对端指纹」与对端「发现页本机指纹」逐字符一致——无误才批准。
4. 批准后双向 `authorized`，双方联系人簿互见，即可在协作线程互发消息（外部请求按 `approvalGate` 审批闸走卡）。

## 6. approvalGate 开关（审批闸旁路）

端侧部署缺省 `approvalGate: 'on'`（外部请求一律审批）。若某台设备的部署形态确定要走**自动应答**（无人类在侧盯待办），在该设备用户层 cordis.patch.yml（或 --patch 覆盖层）的 `edge-collab` 行 config 里加一行：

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

## 5. 排障（日志系统，2026-12-29）

分级：`debug | info | warn | error`，patch 配置键 `logLevel`（默认 `info`）。stdout 恒 info 及以上（`[a2a-log]` 前缀单行 JSON）；文件 `<dataDir>/a2a-logs/a2a.log` 全级别含 debug（5MB 滚动，保留 1 份 `.a2a.log.1`）。

**信封生命周期事件码**（每行带 ts/level/envelopeId/threadId/peer/note）：

| 码 | 含义 | 打点位置 |
|---|---|---|
| queued_local | 信封落 outbox+SENT 履历 | 发送侧 dispatchFromBlock / threadSend |
| dispatched | outbox 冲洗投递到数据面 | 发送侧 flushOutbox |
| peer_ack | 对端数据面 HTTP 200 受理 | 发送侧 flushOutbox |
| delivered | 对端收件写入 inbox | 接收侧数据面 intake |
| card_created / gate_decision | 审批门出卡 / 分类决策（gate_decision=debug） | 接收侧 pollInboxNudge |
| admitted→injected_collab | 批准后注入协作会话 | 接收侧 pollInboxNudge |
| pinned_report | user-initiated 结果回报注入置顶会话 | 接收侧 pollInboxNudge |
| reply_received | 我发起线程收到对端回复 | 接收侧 pollInboxNudge |

**决策点（debug 级）**：gate_decision（直通/出卡）、session_reuse / session_created / thread_session_materialized（会话决策+原因）、dup_suppressed（单发闸/去重拦截）、dispatch_deferred（投递暂缓原因）。fence_denied=warn（围栏拒绝知情卡）。

**定位流程**：①patch 改 `logLevel: 'debug'` 重启 → ②按 envelopeId 查文件：`grep <envelopeId> ~/.dsh/a2a-logs/a2a.log` → ③对照上表核对跳数——缺哪一跳断在哪（例：有 queued_local 无 peer_ack=投递未受理，看 dispatch_deferred 原因；有 delivered 无 injected_collab=卡审批门，看 card_created）。队列面板状态与日志对照：queueSnapshot 每行 `lastEvent{code,label,at}`=该线程最后真实事件，面板「排队中」若日志显示 admitted/delivered 齐全即真等待，缺跳即链路断点。
