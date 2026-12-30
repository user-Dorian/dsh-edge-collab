# 辩证审查：r27 对外智能体工作区外读写硬隔离（升格链关闭 + 拒绝终态 + read fence）

## 状态：Accepted（2026-12-30 用户批准方案 P0-1/P0-2/P0-3/P1-1/P1-2/P2；本报告=批准前调研报告 docs/isolation.md 调研批注 + 本文件的正式化）

## 问题定义卡
- 谁/什么问题：用户裁定原话「它只能在专属的工作区工作，因此是绝对不允许访问其他工作区的，也不可以弹提示等待用户批准进行工作区外的读写，总之我们设计上是完全不允许的」——对外智能体的工作区外读/写/审批放行三条路径必须全部关闭。
- 验收标准一句话：edge 会话内任何「工作区外读写」无批准通道——升格参数被 deny、data_share/fence 卡无批准态、读越界被拒；围栏内操作零回归。
- 问题不存在=功能不该存在：若宿主已有 read fence 与无放行的拒绝语义，本改动不该存在（宿主没有，见调研 file:line）。

## 边界结论：管（适配层职责）
宿主 fs-sandbox 机制性无 read fence（$CLI/dsh-fs-sandbox/lib/index.js:73-75 三版本明文「Reads pass through untouched」）且升格放行是宿主产品语义（approveEscalation 出卡 allowed-once）。平台源码只读约束下，插件在宿主公开扩展点 `tools/pre-execute`（$CLI/dsh-tools/lib/index.js:3321，三版本均有）做会话级 deny 是适配层正当职责；不改宿主、不包装覆盖。

## 方案矩阵
| 方案 | 适用条件（证据） | 代价 | 调用方语义 | 冲突 | Steelman 反方 | 裁决 |
|---|---|---|---|---|---|---|
| A. pre-execute 会话级围栏（升格 deny + 路径 contain 读/写） | waterfall 三版本在（rc.5/rc.2/NEXT :3321/:1461）；edge 会话可判定（presetOwnsSession index.js:2647） | ~200 行插件代码；TOCTOU 与宿主 fence 同级 | 模型收到结构化 deny 文本，无批准卡 | 无（host fence 仍在，本层只收紧） | 宿主未来提供原生 read fence 时本层冗余 | **采用**（冗余≠错误：宿主无此配置位，等原生后可退化为空操作） |
| B. 仅 prompt 硬规则 + readImage:false | persona 可写（preset-definition.mjs:23-40）；readImage 开关在（tool-fs Config :1195） | 最小 | 模型可违反（非强制） | 违背用户「绝对不允许」硬语义 | 零代码最简单 | 否（软约束不满足硬保证；仅作 A 的辅助一行） |
| C. 等宿主合流期原生 read fence | 宿主无配置、无时间表 | 零 | — | 与「不能弹批准」裁定冲突窗口期无限延长 | 不引入插件复杂度 | 否（登记 roadmap：原生 read fence 落地后 A 的读路径部分可退役） |

被推荐方案 A 的 Drawbacks：①deny 文本与宿主 `[sandbox:]` 词汇不同源，模型可能先按宿主 hint 带旗空试一次再被本层 deny（1-2 跳浪费，无安全影响）；②路径判定用插件侧 realpath+contain，与宿主 fence 同为可信代码检查非内核边界（残余 TOCTOU 申报不变）；③legacy 0.1.2 无 waterfall=守卫不生效（降级申报）。

## 影响面全扫（四选一逐组件）
| 组件 | 判定 | 说明 |
|---|---|---|
| tool-fs read/read_image（模型工具） | 需适配 | 越界 deny（白名单=对外工作区+附件目录） |
| tool-fs write/edit(/apply_patch)（模型工具） | 需适配 | 越界 deny（含平台临时目录=模型调用面收窄；宿主 fence 原语义不变） |
| sandbox_permissions/justification 参数 | 需适配 | edge 会话带旗调用一律 deny（按参数签名不按工具名，未来工具自动覆盖） |
| approval-engine decide() | 需适配 | data_share / fence 卡 approved 硬拦（其余类型不变） |
| raiseFenceCard | 需适配 | 文案改「仅知情无批准通道」；guard deny 直接出卡（复用 thread 去重） |
| scanFenceDenials | 需适配 | 匹配扩展 a2a-fence 标记；抽 raiseFenceCardForSession 共用 |
| client.js ApprovalCard（:2974） | 需适配 | noApprove 卡隐藏批准按钮+文案 |
| client.js fallbackApprovalCard（:3778） | 需适配 | 同上（双轨债：两渲染器同步改，不根治但必须成对改） |
| poller gate/nudge（index.js:5152+） | 不相关 | data_share 永不 approved→永不进 approvalClauses（:5639 重读账本已兜底 stale） |
| 审批结论注入 approvalClauses | 不相关 | 逻辑不变（capability_call/high_risk_op 信封卡照常） |
| 拒绝侧对端终态标注（:1376-1420） | 需适配 | data_share 拒绝走既有 annMap=对端收到拒绝终态（期望行为，零改码，仅验收覆盖） |
| preset plugins 清单 | 不相关 | 成员不变（tool-fs 面已在） |
| persona 文案 | 需新增 | 追加一行隔离边界声明（软层辅助） |
| cordis.patch.yml / deploy/patch-fragment.yml | 需适配 | gateExceptionFlags 注释改「拒绝终态」语义（清单不动） |
| docs/isolation.md | 需适配 | §3.3 反事实申报改如实；§0/§1.2/§3.1/§3.2 同步 |
| specs acceptance-matrix | 需新增 | r27 判定行 |
| a2a_send/a2a_contacts_list/配对/发现/数据面 | 不相关 | 无路径/围栏交叠 |
| armNewSessionGuard/wsPickerRowsToHide（r26） | 不相关 | UI 落点语义独立，仅验收复验 |
| 单测（approval-engine/p2-client/r23 等） | 需适配 | 新增 r27 文件 + 既有批准路径用例更新 |

## 推演
- ×10：deny 是 O(1) 参数检查+O(深度) realpath，与宿主 fence 同量级；高频读不影响。
- 部分失败：guard 内 fs 异常 → edge 会话 fail-closed（deny+log），非 edge 会话 next() 放行（绝不影响用户会话）。
- 口径一致性：本层 deny 不冒用宿主 `[sandbox:]` 词汇，用 `[a2a-fence:]` 独立标记（审计可分摊归属）；两种标记都被 fence 卡扫描覆盖。
- Pre-mortem 三死因：①误伤用户会话（缓解=严格 presetOwnsSession 白名单+不确定即放行回宿主）；②白名单漏合法路径（缓解=附件目录入白名单+deny 文本写明允许范围）；③宿主未来加原生 read fence 后双围栏判定漂移（缓解=本层按语义实现、文档登记 roadmap 退役条件）。

## 用户问题对照
①服务器=沙箱=一张卡：不涉；②组件定位=适配层：pre-execute 是宿主公开点，相容；③分组收敛露出：不涉 UI 新区块；④禁静默降级：deny 显因文本+结构化日志+fence 卡，相容；⑤操作逻辑：卡片按钮减少=更符合「拒绝就是拒绝」，相容；⑥令牌不发明机制：无新凭据，相容；⑦keep/kill：data_share 卡保留（知情+拒绝面），批准面 kill——「删掉批准，谁受损？想放行工作区外数据的用户」=按裁定本就不该有受损者；⑧全量回归+真机硬门禁：纳入本轮；⑨术语纪律：统一「工作区外/无批准通道/知情卡」；⑩文档双写：isolation.md+acceptance-matrix 同步。

## 安全审问
- 攻击面变化：无新端点/凭据/数据流；收窄面（升格放行、越界读、模型 temp 写）=净减攻击面。
- 双部署形态：workspace-write 默认（ask）→ 升格卡原可达，本改动关闭；danger-full-access 部署 → 宿主 fence 失效时本层普通写 contain 仍生效（P1-2 一并覆盖）。
- 滥用闸：edge 会话高频越界尝试=每卡 thread 去重+状态上限已有（fenceWatermark/STATE_CAPS）。
- 最小权限：白名单精确到两目录（工作区+附件），不放大。

## 后果（含负面）
换来：三条工作区外路径全部无批准通道（硬）；负面：deny 文本词汇与宿主不同源（模型提示语需读两次）、legacy 降级、双渲染器维护成本。

## 非目标
不改宿主源码；不做内核级隔离；不给用户会话加围栏；不实现临时目录读写例外配置化。

## 回滚与迁移
纯插件层：git revert 即回滚；账本兼容（已有 data_share pending 卡在旧代码可批/新代码拒批——迁移无破坏，拒绝面单向收紧）；回滚触发=围栏内合法操作被误拒且白名单无法表达。

## 观测与验收
事件码 isolation_guard_deny（warn，tool/session/path/reason-code）、fence_denied 既有码复用；验收=单元矩阵 + 裸装实例 Playwright UI 实证（卡面/按钮）+ deny 文本工具结果；详见 acceptance-matrix r27 行。

## 验证计划
先单测（新 r27 文件+既有更新）→ 全量 node --test → 隔离 DSH_HOME 裸装实例真机走查（升格 deny 文本、卡面按钮、新建会话落点）→ 证据 D:/claude-tmp/verify-r27/。

## 先例
K8s PodSecurity admission（拒绝而非批准越权）；宿主自身 bash-sandbox fail-closed 语义（unavailable=拒绝）。差异：宿主 fs 侧无对应 read admission，本层补位。

## 未决问题
宿主未来原生 read fence 落地形态（届时本层读路径退役）；legacy 2.0.4 真机升格面未验证（本机无 0.1.2 实体）。

## 上轮根因
非返工：首轮实现。调研阶段发现 isolation.md §3.3「升格链路不闭合」为反事实申报（Desktop/NEXT 带客户端 UI 时 approval answerer 可达），本轮显式覆盖该错误认知（P2 重写）。

## 推荐+作废条件
选 A（含 P0-1/2/3+P1-1/2+P2）。作废条件：宿主提供原生 per-session read fence 或 read-confinement 配置位且默认可关 → 读路径部分退役重辩；presetOwnsSession 出现漏判真实案例 → 换 cwd 键控判定重辩。

## 自检
- [x] 方案数 ≥2（A/B/C 三案）
- [x] 用户对照 ≥8 条逐条写
- [x] 每方案代价有证据引用（宿主 file:line 均实测）
- [x] 反面模式自扫：无「维持现状占位」、无沉没成本、安全审问已过、kill 审问已过（批准面 kill）
