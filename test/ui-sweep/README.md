# ui-sweep：dsh-edge-collab 全界面扫查（测试资产）

可重复运行的只读界面扫查：逐个点击固定导航入口 → 稳定等待 → raw CDP 截图 → DOM 摘要，产出 `summary.json` + 每步 png + `report.md`。

## 纪律（脚本内建，人改脚本也必须遵守）

- 只点击导航类入口 + 截图 + 读 DOM。**不发送任何消息、不改设置、不切主题、不删除任何东西**。
- 「改名」「编辑备注」两个入口点击后立即点「取消」复位，验证编辑输入框已消失才算 OK；复位失败会把该入口判 FAIL，不留编辑态脏数据。
- 「右栏 tab 关闭按钮」关闭后自动重新打开联系人上下文复位；「全屏」「右栏收起」按钮点击后同按钮点回复位；「分栏」不靠再点按钮复位，而是关闭第二格 tab 让宿主自动 merge（见已知坑 14）；终态强制校验侧栏为展开态且 `right_split=false`。
- 只连真实例读态：CDP 附着，不改任何宿主/插件配置。

## 用法

```bash
# 默认：连 http://127.0.0.1:19255，输出 D:/claude-tmp/ui-sweep-<时间戳>/
python test/ui-sweep/sweep.py

# 指定输出目录 / CDP / 联系人行名
python test/ui-sweep/sweep.py --out D:/tmp/sweep1 --cdp http://127.0.0.1:19255 --contact "对外智能体-B"
```

依赖：`playwright`（`pip install playwright` 即可，浏览器走 CDP 附着不需要 `playwright install`）；Desktop 实例须已运行且 CDP 端口可达。

产出：

- `summary.json`：全部逐项 record（状态/命中定位器/失败原因/稳定条件结果/复位结果/耗时）+ pageerror 列表 + 统计。
- `NN-*.png`：每入口一张（含失败现场图）。
- `report.md`：Markdown 表格（入口/状态/截图/摘要），首部有统计行。

## 判定口径

| 状态 | 含义 |
|---|---|
| OK | 入口定位可见 → 点击成功 → 稳定条件满足 → 复位动作成功，全链过 |
| FAIL | 定位到了，但点击异常 / 稳定条件未满足 / 入口 disabled / 复位失败（原因在 record.error 与报告表内） |
| NOTFOUND | 全部候选定位器均无可见元素（入口不在场）。**NOTFOUND 永不计为 OK** |

宿主 chrome 例外（13/14，不点击）见已知坑 12/13；「入口存在但 disabled」记 FAIL 属宿主闸项（坑 12）。

稳定条件（expect）三类写法：

- `{'sel': '选择器'}`：点击后该元素须 4s 内可见；
- `{'sel': ..., 'attr': 'data-active=1'}`：可见且指定属性等于指定值；
- `{'absent': '选择器'}`：点击后该元素须消失（用于「关闭 tab」）。

## 入口清单增删方法

清单是 `sweep.py` 里 `build_entries()` 返回的一个列表，每项一条 dict：

```python
dict(id='33', name='新入口名', pre='home',
     cands=lambda pg: [('描述', pg.locator('[aria-label="xxx"]'))],
     wait_ms=800, expect=None, post=None),
```

- `id`：序号，也是截图文件名前缀，保持唯一。
- `pre`：前置稳定态，取值 `home`（Esc 回基准）/ `agentview`（对外智能体视图）/ `contacts`（联系人 sub-tab）/ `contact_open`（联系人会话+右栏）/ `contact_detail`（详情 tab）/ `res_menu`（资源中心菜单张开）/ `collapsed`（要求当前已收起）。新增前置态在 `Sweeper.pre_state` 加分支。
- `cands`：候选定位器列表，**按序取第一个可见且 enabled 者**；全部落空=NOTFOUND。优先用 aria-label / 插件自有 `data-a2a-*` 属性，禁用宿主 CSS Module 哈希类（`_tab_6nhg2_134` 这类，宿主换版本即碎）。
- `post`：复位动作，取值 `escape` / `click_same` / `restore_contact` / `expand_right` / `ensure_expanded` / `split_restore` / `cancel_selfname` / `cancel_remark`。新增在 `Sweeper.post_action` 加分支；凡点击会改变状态的入口必须配复位，复位失败判 FAIL。
- 增删后直接重跑全量即可；单项失败不影响后续项。

## 已知坑（四条实证，写选择器前必读）

1. **视图切换依赖**：先点「资源中心」等会切走视图的入口，联系人行 / 右栏 tab 元素就不在场，断言超时。扫查必须**按依赖排序**：每条路径从已知稳定态出发（`pre` 就是为此存在），或每步前重新回基准视图。收起态重走主入口的条目排在收起按钮之后、展开复位之前。
2. **同名文本多点匹配**：`get_by_text("资源中心", exact=True)` 同时命中左栏入口行和右栏 tab 标题（资源视图打开时），必须 `.first` / `.last` 或按容器限定。本脚本一律用 `[data-a2a-res-menu]`（插件自有属性）定位资源中心锚点，绕开文本歧义。
3. **文案与直觉不符**：右栏 tab 实际文案是「联系人详情」「联系人协作」「审批·审计」，`get_by_text("详情", exact=True)` 会超时；左栏「新会话」实际 aria-label 是「新建会话」；左栏「更多」行的按钮 aria-label 是「账号菜单」。定位器以实测 DOM 为准（探测方法：只读 evaluate 收集 `[aria-label],[title],button` 的标签与坐标）。
4. **Playwright 截图在 Desktop 下偶发超时**：截图一律走 raw CDP——`cdp = pg.context.new_cdp_session(pg)` 后 `cdp.send("Page.captureScreenshot")` 取 base64 写盘，本脚本已内建。
5. 附带：宿主按钮无 aria 时（如右栏宿主 tab 体）不要抓哈希类名，找同区域带 aria 的邻居按钮（新标签页/关闭/全屏/分栏/收起右侧边栏均有 aria-label）；真页面用 `b.contexts[0].pages` 里 url 含 `127.0.0.1:43120` 的那个，`compatibility-chrome.html` 是壳不算。
6. **右栏可能意外进入全屏态**（实测两次：全屏=右栏占满整窗、左栏整体卸载，之后所有左栏/侧栏入口全部失联，表现为一串 FAIL/NOTFOUND 级联）。脚本内建防御：每次 `home` 前置态用「`.a2a-res-menu-label` 是否还在 DOM」区分全屏（卸载）与收起（在场但隐藏），发现全屏即点含「全屏」aria 的按钮退出、失败再 Esc；终态安全网同样兜底。全屏退出次数记录在 summary.json 的 `recovered_fullscreen`。
7. **侧栏展开/收起按钮 aria 实测值**：左栏收起=「收起侧边栏」、展开=**「打开侧边栏」**（不是「展开侧边栏」）；右栏收起=「收起右侧边栏」。右栏展开按钮 aria 以运行期发现为准（`expand_right` 复位逻辑：读右半屏含「展开/打开」的可见按钮 aria 后用 locator 精确点击）。
8. **真实例上偶发点击 actionability 卡顿**（元素 resolved 但 click 超时；全屏过渡/布局抖动/窗口被其他程序占用都会触发）。按审计令（2026-12-31），退化支路已移除：**click 超时一律如实记 FAIL（原因=actionability timeout），禁止 dispatch_event/el.click/force=True**——程序化事件没有命中测试，会把 0×0 假元素误判成 OK，污染判定资产。卡顿表现为 FAIL 时看截图与当帧 DOM 判真伪。
9. **量盒模型必须在元素可见/展开态量**：隐藏/收起态元素天然 0×0，不能据此判假元素（独立走查线在此测错，把正常资源中心菜单判成假元素）。U2 扫描对 display:none 一律跳过。
10. **点击前必须先取元素真实坐标再点，禁止硬编码坐标**：硬编码坐标会点到下层按钮，把「自己点错」误判成「点击穿透」。本脚本所有点击都走 locator（运行期解析元素再下针），U4 拖拽的起点坐标也来自 `_find_dividers` 的运行期发现。
11. **U2 判定口径（主会话裁定 2026-12-31）**：display:contents 且伪元素 content 空/none=非交互包装跳过；display:contents 但伪元素承载文字（如旧构建折叠 chip `[data-a2a-foldwrap]::after{content:attr(data-a2a-foldtext)}`）=单列「伪元素承载文字」清单交人判——一律排除 contents 会漏掉这类真缺陷；非 contents 的 0×0 且伪元素/子孙可见文字=真假元素候选。**且只统计 rect 与视口相交的节点**（r35 教训：滚出视口上方的虚拟化历史行 rect=[312,-3830,460,0]、无伪元素画字，被误报成假元素——视口外一律不计；此视口过滤只加在「真假元素候选」分支，display:contents 分支的 rect 天然 0×0 不可用视口过滤）。
12. **分栏按钮有宿主最小宽度闸（r35 实证）**：真实例窗宽 1267 下点「分栏」如实报 disabled，tooltip「栏宽不足，拖宽侧边栏后再分栏」——窄窗口下禁用属正常产品态，不是缺陷。**「入口存在但禁用」判定口径**：记 **FAIL**（如实记录宿主闸，不算脚本问题也不吞掉）；report 表的 error 前缀固定为「入口存在但 disabled」，凭此前缀可与真缺陷区分。此口径经主会话认可后沿用。
13. **宿主 chrome 悬停/视口依赖控件不点击（r35 核实）**：右栏 tab 关闭钮（13）属 tab 条 chrome，点击被 tab 标题拦截（`_tabTitle_*` intercepts pointer events），悬停才交互——该步改为**真鼠标 hover tab 条 + 只读断言**（`[data-dockkit-tab-close]` 显现即过，命中测试结果记入 note），不点击；右栏新标签页钮（14）实测 rect=[1281,10,28,28]、窗宽 1267——**整体在视口外**（tab 条右缘=窗缘），hover tab 条也不移入——该步改为**只读 DOM 在场检查**（`[aria-label="新标签页"]` 在场即 OK，note 记录视口依赖；不在场才 NOTFOUND）。理由：强点这类钮要么产生假 FAIL（点击被拦截）要么改变 tab 态（新开标签），污染判定资产。
14. **宿主「分栏」按钮只分不合（r35 实证）**：`[aria-label="分栏"]` 只调用宿主 `sidebar.split(paneId)`，再点一次**不会**回到单 pane——两格时按钮直接变「已达两格上限」disabled。合法解除=`planSettle` 自动 merge：把非根 pane（第二格，`[data-dockkit-strip]` 中 `getBoundingClientRect().x > innerWidth*0.45` 的最后一个；须确认 DOM 上至少两条 strip，防只剩第一格时误关）里的 tab 逐个点它自己的关闭钮（`[data-dockkit-tab-close]`，`el.click()` 可触发；优先 `elementFromPoint` 命中 + `closest('[data-dockkit-tab-close]').click()`，命中被 tab 标题拦截时回退本体 `.click()`），关到第二格为空后宿主自动 merge 空 pane，`localStorage['dsh.sidebar-right.v1.<sid>'].bySession[sid].layout` 的 `root` 回到 `pane`。脚本内建：`Sweeper.split_restore` 做上述复位，步 16 的 `post='split_restore'` 与 `final_restore()` 的终态自愈共用；终态断言 `final_state.right_split: false`（True 在 report 标 ❌ 并写说明行），`right_panes` 记 pane 数（单 pane=1）；`run()` 开头若检测到残留 split 会先自愈并打印 `[自愈] 初始右栏为分栏态，已复位`。**主会话此前两次手工点回失败的原因**：①点了「分栏」按钮本体（只分不合，两格时已 disabled，点不动）；②点了 tab 条/标题（只是聚焦 tab，不会关 tab，也不 merge）。以后脚本自动处理，无需手工点回；也不要点「分栏」钮做测试（只在步 16 入口出现，disabled 时如实 FAIL）。

## U4 / U2 断言步骤

- **U4 真鼠标拖分栏线**（32 入口跑完后自动执行）：先回联系人会话态（contact_open——必须有 composer+正文行可测，空页无行可断），只读发现左/右分隔条（左栏右缘/右栏左缘 30px 窗口内宽≤12 且高≥40% 视口的竖条），`page.mouse.move/down/move×6/up` 真拖各一次（每帧 raw CDP 截图）。**逐帧断言用命中测试量法（r35 重写；不找 `[data-slot="main"]` 容器——它是 display:contents 类节点、自身无盒模型 rect 0×0，按可见筛选必然落空，曾致 12 帧全误报「容器不在场」）**：①composer（`[contenteditable="true"][data-placeholder*="发消息"]`）最右一列中点 `elementFromPoint` 须命中自身/子孙；②中区时间线可见正文行叶子（宽>4 高>8、无子元素、有文本，最近 40 行封顶）逐行最右列中点命中测试，被外物盖住即 FAIL 并报出遮挡物 `tagName.className`（r35 复核修正：叶子 rect 先按「裁剪后可见 rect」量——与各层 overflow 非 visible 祖先 rect + 视口求交，否则省略号截断的内联 span、height:0 折叠体里的隐藏节点、滚到固定头部下方的正文行都会产生假 FAIL）；③三栏布局连续：左栏右缘 < composer 左缘 < composer 右缘 ≤ 右栏左缘。失败帧 `why` 写具体哪项不满足（哪行被谁遮住）。拖完拖回原位并校验 railRight/panelLeft 回差≤8px。逐帧 PASS/FAIL 进 report.md，几何数据进 summary.json `u4_drag`。
- **U2 假元素扫描**（home 态+联系人态各一遍）：遍历插件作用域节点（class 含 `a2a`、带 `data-a2a-*` 属性、或位于插件面板/菜单/composer 内），挑出「自身盒模型宽或高 <2px、rect 与视口相交、且 ::before/::after content 非空或子孙有可见文本」的节点（视口外不计，见已知坑 11），BUTTON/A/role 类标 `button-ish`。清单进 report.md 与 summary.json `fake_elements`——这是给界面修复线当靶子的，逐条含选择器路径/伪元素 content/坐标。
- **终态安全网**：脚本收尾强制恢复初始态——Esc 关弹层、左栏展开（aria=打开侧边栏）、右栏展开（运行期发现含「展开/打开·右」的按钮 aria 后精确点击）、右栏分栏复位并断言 `right_split=false`（见已知坑 14）、停在新会话首页，各栏状态写 summary.json `final_state`。

## 覆盖清单（32 项）

- 基准态截图（不点击）
- 左栏：新会话 / 用户会话 / 对外智能体 / 插件 / 自动化任务 / 智能体联系人(sub-tab) / 联系人行 / 插件市场 / 远程控制 / 更多(账号菜单) / 资源中心菜单
- 右栏宿主条：tab 关闭（宿主 chrome：hover 显现断言，不点击）/ 新增 tab（宿主 chrome：视口依赖，DOM 在场即过，不点击）/ 全屏（点开点回）/ 分栏（点开→split_restore 关第二格 tab 由宿主 merge 复位；窄窗 disabled 时如实 FAIL，见坑 14）/ 收起右侧边栏（收后展开复位）
- 右栏插件三 tab：联系人协作 / 联系人详情 / 审批·审计（断言 data-active 排他）
- 详情编辑入口：改名 / 编辑备注（打开即取消，断言输入框消失）
- 资源中心菜单五项：发现（附近智能体）/ 能力声明与策略 / 协作设置 / 对外工作区 / 记忆与知识库（每项独立重开菜单，规避坑 1）
- 收起态：收起按钮 / 收起态-新会话 / 收起态-智能体联系人 / 收起态-资源中心菜单 / 展开按钮（终态强制展开校验）

未覆盖（已知，如实列出）：右栏宿主 tab 本体的选中切换（无 aria、哈希类名，抓不稳，风险见坑 5）；「远程控制」「更多」下拉菜单内的具体菜单项；左栏收起态下的图标 tooltip 走查。需要时按「入口清单增删方法」补。

## DOM 摘要口径

每步 evaluate 一段只读 JS，产出：页标题、可见气泡数（`[data-slot="conversation.chat.node"]`）、composer 在场与可见（`[data-a2a-composer]`）、可见 fixed 定位插件节点数（class 含 `a2a` 或带 `data-a2a-*` 属性且 position=fixed）、右栏插件 dtabs 列表与 active 位、联系人面板/资源视图/资源菜单张开态、侧栏收起态（`.a2a-res-menu-label` 不可见=收起）。
