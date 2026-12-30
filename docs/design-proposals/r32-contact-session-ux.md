# 辩证审查：联系人身份体系 + 按联系人聚合会话 + 线程自主收尾 + 对话呈现（r32）

## 状态：Accepted（支撑 specs/003-edge-collab-contact-session-ux/spec.md；实施前如推翻须标 Superseded）

## 问题定义卡
- 谁的问题（用户原话）：「每一轮都新建了一个会话…一个主题的内容，最好能在同一个会话里面持续对话，这个比较重要」；「我应该是有权利给我的对外智能体修改名字的…就像微信一样」；「这里面应该展示对方发过来的回复，也就是真实的智能体与智能体之间像聊天记录一样的会话内容」；「90 秒好像有点太短了…要让智能体有一些自主性…自己知道去收尾」。
- 验收标准：见 spec §0（同一对端恒一会话/身份三面/自主收尾+长兜底/聊天记录语义）。
- 问题不存在=功能不该存在：单联系人且从不多轮的场景，F1 无收益（F3/F4 仍独立成立）。

## 边界结论：管（统一暴露）
适配层职责三问：①身份展示/聚合/收尾语义全部落在 a2a 协议与自簿层=适配层地盘（宿主不涉联系人概念）；②调用方（用户/模型）要感知的只有名字与在线，聚合与清洗是透明层；③只读宿主约束下全部可做（sessionController.list/create/prompt + 自有 JSON 账本 + DOM 后处理）。「不做」选项：把聚合寄望宿主未来原生会话分组=roadmap 登记（无时间表、不解决当下），本轮不选但作为 rollback 语义兼容面。

## 方案矩阵（F1 会话粒度，最重决策）

| 维度 | 方案甲：按联系人聚合（推荐） | 方案乙：按主题聚合（threadId=hash(subject+peer)） | 方案丙：维持 1:1+UI 虚拟分组 |
|---|---|---|---|
| 适用条件 | 对端多轮交流语义=同一协作关系（r31 实测五轮全为新线程=模型不会守主题） | 模型可靠产出稳定 subject（E2 随机 id+对端每轮改题=实证不成立，标推测反面：强 prompt 后或可成立，未验证） | 不改物理层 |
| 代价 | threads v3 迁移+ensurePeerSession+树行「历史」组（~中，file:line 见 spec §7） | 仅 :7241 一行+prompt 引导（小） | 零物理改动，渲染聚合层（中） |
| 调用方语义 | 用户：一个联系人一个对话（微信同构，用户原话背书） | 用户：一个话题一个会话（与「多聊几轮=多轮同题」的模型行为不匹配） | 用户看到 1 行，点开仍是多会话拼接（心智二次跳转） |
| 冲突 | 与 Rev.2.7 置顶会话分离语义相容（置顶=用户↔自己） | 与用户裁定「按联系人」直接冲突（已拍板，此行仅存档辩证过程） | 与审批卡 thread 关联无冲突 |
| Steelman 反方 | 聚合后单会话 transcript 混多主题，回溯单话题要靠线程树筛选 | 保留话题边界，历史清晰 | 零迁移风险 |
| 被否理由 | transcript 混题由线程树行（主题行保留）+遥测 thread 维度补偿；用户已拍板 | 用户明示按联系人；且乙不解决存量 5 会话膨胀 | 虚拟分组=双层会话概念（违反一致性矩阵：同一实体两套列表语义）；kill 审问：虚拟分组删掉=用户直接看真会话，受损者=无 → 丙判 kill |

Drawbacks（甲，专节）：①单会话混多主题的检索成本上升（缓解：轨迹 tab+线程树保留主题行）；②迁移改写 threads.json 有损坏风险（缓解：bak+双格式读）；③对端删联后 collabSessionId 成悬挂（缓解：contacts 删除即失效，会话留历史）。

### F2 方案矩阵
- 甲：agent_done 显式信封+quietCloseMs 兜底（推荐）——适用：模型可产出结构化 done（a2a 块机制已有实证 parseA2aBlock）；代价=协议枚举+双侧消费（小）；语义=自主收尾即用户所裁；冲突=与 terminal 禁续语义相容（更早进入）；反方=双侧版本差时对端不识 done（缓解：兜底仍有效，降级安全）；被否理由=无（推荐）。
- 乙：只放宽 quiet_close 到固定大值——适用：不做协议扩展；代价=极小；反方=长任务上限仍死板、完成时刻不精确（用户明确要「自主性」，乙违背裁定）；被否。
- Drawbacks（甲）：done 误发（模型过早收尾）→ 缓解=persona 定义 done 判据+rounds 语义不变；done 与 quiet_close 竞争→先到先得+reasonCode 记录来源。

### F3 方案矩阵（身份传播）
- 甲：displayNameOverride 存插件自有 state（推荐）——适用：E7 displayName 运行期可变已实证；代价=state 字段+identity 回调改读链（小）；语义=改名≤一个 announce 周期生效；反方=宿主 config.displayName 与 override 双源（缓解：override 优先+详情页显示生效名）；被否理由=无。
- 乙：改宿主 config（cordis.patch cfg.displayName）——需要写 profile patch+重启或热载，违背零手动配置与不重启约束；被否。
- 备注：本侧 contacts v2 字段（唯一合理位，无第二方案——出网字段违反 §5 不变式，不作方案）。
- 详情面板数据源：discovery cache+pairing decided 复用（零新端点）；deviceType 缺=roadmap（安全审问见下）。

### F4 方案矩阵
- 甲：DOM 后处理清洗（推荐）——适用：注入面唯一（E10）；代价=observer 层脆弱性（已知竞态缓解：幂等标记+保底原文）；反方=宿主改 DOM 结构即失效（降级=清洗跳过+warn，不坏）；被否理由=无。
- 乙：等宿主提供 system 注入面——roadmap，不解决当下；被否（登记）。
- 丙：只做 prompt 瘦身不清洗——治标，JSON 模板与条款仍会漏出；被否（并入甲作 L2）。

## 2.5 影响面全扫（组件×判定）

| 组件 | 判定 | 说明 |
|---|---|---|
| 置顶会话路由（Rev.2.7） | 不相关 | F1 只改 peer 流量路由；置顶=用户↔自己语义不动 |
| ensureThreadSession（RPC） | 需适配 | 内部转 ensurePeerSession；RPC 契约（threadKey 参数）不变 |
| poller 入站路由（byThreadNudge） | 需适配 | nudge 目标会话=collabSessionId（byThread 分组保留） |
| dispatchParsedSend 反查 | 需适配 | sessionId 反查命中共享会话；新线程随机 id 逻辑保留（线程维度） |
| 置顶回报 _queuePinnedReport | 需适配 | threadId 元数据照旧；展示走 L1 清洗 |
| 审批引擎/审批卡 | 不相关 | approvalId/threadKey 维度不变；卡面渲染不动 |
| 线程树（智能体会话 tab） | 需适配 | 行=线程（主题）保留；增「历史」组；行首在线圆点（F3） |
| 通讯录/联系人卡 | 需新增 | 详情面板四分区；备注行内编辑；列表行圆点 |
| 资源中心 | 需适配 | 新增「我的对外名字」编辑入口 |
| discovery/pairing/数据面 | 不相关 | 载荷冻结不动；只读其缓存与账本 |
| threads 账本 | 需适配 | schemaVer 3：+peerKey；sessionId 降冗余 |
| contacts 账本 | 需适配 | schemaVer 2：+remark/collabSessionId/等 |
| a2a-state | 需适配 | +displayNameOverride |
| preset persona/replyClause | 需适配 | done 判据+汇报腔收敛（F2-L3） |
| 渲染层 client.js | 需新增 | L1 DOM 后处理层+开关 |
| CLI 形态（web 同源） | 不相关 | 渲染层在 client.js，web 与桌面同源生效 |
| 既有测试（r22/r23/r27 系列） | 需适配 | 路由/清洗相关断言按新契约更新 |

## 3. 推演
- ×10（50 联系人×50 线程）：per-peer 单会话 transcript 增长大→宿主会话存储承载（既有机制）；线程树行数=线性（虚拟滚动待宿主面，先触达再议）；清洗 observer 扫描量=消息增量（幂等标记防重扫）。
- 能力差异：旧版对端（不识 done/remark/新 protoVer）→ 全部降级安全（兜底/无备注/无新字段）。
- 部分失败：清洗抛错=保底原文+warn（D2）；迁移中断=bak 还原；announce 改名丢失=下周期重播（TTL 内自愈）。
- 口径一致性：「会话数」口径变更（per-peer）与宿主会话列表口径对齐=同一来源（sessionController.list）；线程数口径=threads 表行数，两口径并存且界面各自标注。
- Pre-mortem 三死因：①清洗层与宿主版本赛跑→缓解=开关+保底+降级 warn；②threads 迁移写坏账本→缓解=bak+双格式读+小步迁移；③done 误发泛滥（模型乱收尾）→缓解=persona 判据+遥测 agent_done 占比监控，异常即收紧定义。

## 4. 用户问题对照（≥8）
1. 「一个主题内容同一会话」→ F1 直接满足（按联系人聚合，主题行保留在树）——相容。
2. 「按联系人聚合=上下文固定，没有里面具体会话机制」→ 用户已认可；spec 以线程树保留主题维度作补偿——相容。
3. 「90 秒太短、要自主收尾」→ F2 全对口——相容。
4. 「测平均时间定兜底」→ §8 遥测 quiet_close_fallback/agent_done 采集，P4 先测后定默认——相容。
5. 「微信式真名/备注」→ F3 同构（备注本侧、真名双方可见）——相容。
6. 「详情面板四分区」→ §5.3 逐字段落地——相容。
7. 「在线状态双处显示」→ §5.4 列表圆点+详情——相容。
8. 「聊天记录=真实信件」→ F4 L1/L2——相容。
9. 「JSON 不该直接展现」→ L1 剥离 ```a2a 块+折叠调度词——相容。
10. 「对方安装 type 显示」（语音转写误解）→ 用户已明示忽略；spec 不含该项（存档）——相容（非目标）。

## 5. 安全审问
- 新攻击面：无新端点/新凭据；displayNameOverride 与 remark 均本地私有数据。
- 双部署形态：匿名/令牌形态行为一致（announce 本就无鉴权，LAN 面）。
- 滥用闸：备注永不出网（序列化白名单断言）；改名频率无闸=announce 固有速率（2.5s）天然限频；详情面板 IP 展示=本机已知信息（对端主动宣告），无枚举放大。
- 最小权限：清洗层只读 DOM 自有标记；迁移只写自有账本文件。
- 隐私注意：真名可见性=对端与我同构（我改的名对端可见，对端真名我可见）——微信同构，无越权。

## 后果（含负面）
换来：会话列表语义干净、身份可管理、收尾自主、聊天记录真实可读。付出：threads/contacts schema 迁移成本、渲染层维护面、done 误发风险。引入新问题：单会话混题检索（树行补偿）、清洗-宿主竞态（降级保底）。

## 非目标
不做宿主侧会话分组原生功能；不做 remark 出网（对端备注互见）；不做设备类型 protoVer 2（roadmap）；不动 announce 载荷冻结面；不做审批卡/队列渲染改动。

## 回滚与迁移
见 spec §7/§10（bak+双格式读+配置开关 renderClean/quietCloseMs；回滚触发=判定矩阵主路径格 FAIL）。

## 观测与验收
thread_done/agent_done_received/quiet_close_fallback/peer_session_routed/render_cleaned/render_clean_fallback/rename_applied（字段对齐 observability-logging-standard）；验收=spec §8 矩阵逐格实拍断言（acceptance-testing 判定矩阵先行）。

## 验证计划
先 P1（client 渲染，CLI web 台架快验+真机截图对照）→ P2（双端真机 C1-C3）→ P3（迁移 A1/A2+Rev.2.7 回归）→ P4（双端真实任务遥测→定 quietCloseMs→切默认 B1/B2）；每阶段全量 node --test 绿+真机定向复验→全量回归门。

## 先例
微信（真名/备注/在线/详情分区分层）——差异：无服务器中转，身份经 LAN announce 传播（TTL 自愈而非即时推送）；Slack/Intercom（thread vs channel 语义）——thread 降级为逻辑维度与本设计同构；K8s finalizer/GracefulShutdown（显式完成+兜底超时双轨）——agent_done+quiet_close 同构。

## 未决问题
①quietCloseMs 最终默认（P4 遥测定）；②旧会话壳处置（宿主无程序化 delete，用户手动或留历史组）；③发起新会话文案；④done 判据的 persona 措辞需实现批辩证细化；⑤置顶回报气泡化确认（默认是）。

## 推荐+作废条件
推荐：F1 甲+F2 甲+F3 甲（identity/state）+F4 甲（L1+L2+L3）。
作废条件：出现宿主原生 system 注入面/会话分组能力（F4-乙、F1 丙转正）；模型经强 prompt 可稳定守主题（F1 乙重辩）；done 误发率遥测超阈（F2 收紧为仅 quiet_close）。

## 自检
- [x] 方案数 ≥2（F1 三案/F2 两案/F3 两案/F4 三案，均非占位）
- [x] 用户对照 10 条逐条相容/冲突
- [x] 每方案代价有证据（file:line/实测/标注推测并给反面验证路径）
- [x] 反面模式自扫：无跳步、无单一方案、无沉没成本锚定、kill 审问已过（丙=kill）、安全审问已答
