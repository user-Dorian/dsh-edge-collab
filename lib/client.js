// 通讯录 — A2A contacts panel for the dsh WebUI (browser half).
// Pure plugin contribution: sidebar 常驻按钮 (sidebar.panellist slot) + a global
// main panel (main slot). Data comes from the host half's typert service
// (ctx.remote.edgeCollab, manifest in lib/typert.host.js). Uninstalling this
// plugin removes everything here — dsh core carries zero contacts code.
//
// Panel behaviours (2026-12-11 user polish round):
//   - chat-style bubbles: incoming left / outgoing right, FULL body text with
//     fenced-code blocks rendered as <pre>, newline-preserving;
//   - 进行中 section: contacts active in the last 5 min pinned on top with a
//     breathing dot; all cards sorted by last activity;
//   - unread badge (UNREAD envelopes in MY inbox from that contact), cleared
//     by opening the contact via markThreadRead (the consume path,
//     .processed archive);
//   - new-envelope flash (2s highlight; prefers-reduced-motion degrades to a
//     static tint) + panel toast; refresh on open + 30s light polling;
//   - 任务队列 global panel (2026-12-21): read-only per-thread queue rows
//     (subject / source / status / last event) from the host queueList RPC —
//     30s polling, sidebar badge = queued+running count, click routes to the
//     contact conversation (peer) or the owning dsh session (human/self).
//
// Bundle form: the loader's CJS factory wrapper (mirrors shipped client.js
// bundles); React resolves through the loader's shared module table.
window.__ModuleLoader__.load({
	id: '@local/dsh-edge-collab',
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
		const React = require('react');
		const ReactDOMClient = require('react-dom/client');

		// ── 客户端结构化日志（2026-12-29 日志系统单）───────────────────────────
		// 统一前缀 [a2a-ui] + 单行 JSON（与后端 a2a-log 对齐：{ts, level, code, ...}），
		// 便于与 <dataDir>/a2a-logs/a2a.log 对照排障。warn/error 恒输出；debug 默认
		// 静默，由 window.__A2A_UI_DEBUG__===true / ?a2aDebug=1 / localStorage
		// 'a2a.uiDebug'='1' 任一开启。凭据类字段一律不落日志；日志异常永不上抛。
		const UI_LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
		const UI_LOG_REDACT_RE = /(token|secret|password|passwd|authorization|cookie|credential|apikey|api_key|bearer)/i;
		function uiErrMsg(e, max = 160) {
			try {
				const s = e && typeof e === 'object' && 'message' in e ? String(e.message) : String(e);
				const n = Math.max(20, Number(max) || 160);
				return s.length > n ? s.slice(0, n) : s;
			} catch { return 'unknown'; }
		}
		function uiDebugOn() {
			try {
				if (typeof window !== 'undefined' && window.__A2A_UI_DEBUG__ === true) return true;
				if (typeof location !== 'undefined' && typeof location.search === 'string' && /[?&]a2aDebug=1(?:&|$|#)/.test(location.search)) return true;
				if (typeof localStorage !== 'undefined' && localStorage.getItem('a2a.uiDebug') === '1') return true;
			} catch { /* storage/location blocked */ }
			return false;
		}
		function uiLogFieldValue(v) {
			if (v === undefined || v === null) return undefined;
			if (typeof v === 'string') return v.length > 240 ? v.slice(0, 240) : v;
			if (typeof v === 'number' || typeof v === 'boolean') return v;
			if (typeof v === 'object') {
				if (typeof v.message === 'string') return uiErrMsg(v);
				try { const s = JSON.stringify(v); return s == null ? undefined : s.slice(0, 240); } catch { return String(v).slice(0, 240); }
			}
			return String(v).slice(0, 240);
		}
		function uiLog(level, code, fields) {
			try {
				const lvl = Object.prototype.hasOwnProperty.call(UI_LOG_LEVELS, String(level)) ? String(level) : 'info';
				if (lvl === 'debug' && !uiDebugOn()) return;
				const rec = { ts: new Date().toISOString(), level: lvl, code: String(code ?? '') };
				if (fields && typeof fields === 'object') {
					for (const k of Object.keys(fields)) {
						if (k === 'ts' || k === 'level' || k === 'code') continue;
						if (UI_LOG_REDACT_RE.test(k)) continue; // 凭据/敏感字段永不序列化
						const v = uiLogFieldValue(fields[k]);
						if (v !== undefined) rec[k] = v;
					}
				}
				const line = '[a2a-ui] ' + JSON.stringify(rec);
				const sink = lvl === 'error' ? console.error : lvl === 'warn' ? console.warn : lvl === 'debug' ? console.debug : console.info;
				(typeof sink === 'function' ? sink : console.log).call(console, line);
			} catch { /* logging never breaks UI */ }
		}

		// P2.5 (#2/#6): 对外智能体原生侧栏按钮 id（panellist 挂载）。旧通讯录/队列面板
		// 已随 #3 旧 UI 下线摘除（D6 死代码清理：PANEL_ID/QUEUE_PANEL_ID/
		// CENTER_PANEL_ID 常量与其 exports 一并删除）。
		const EDGE_ENTRY_ID = 'a2a-edge';

		// ── 断连退避与连接态（2026-12-23 D3/F19 稳定性车道）────────────────────
		// 现象（D3）：轮询循环失败后按固定周期无限重试（1.5s/2.5s/30s 风暴式），
		// 连接态无任何指示；（F19）任务队列在异常态静默消失，401 后带病无限重试。
		// 修法：指数退避 + 抖动 + 连续失败上限（到顶停手，绝不无限重试，恢复走
		// 显式「重试」）；会话过期（401/SESSION_EXPIRED）一次性处理——全部轮询
		// 停手 + 只剩原因与恢复操作（不带病重试）；连接态跨面板共享（数据+操作，
		// 不写解释文案），失败原因如实呈现，不吞成空态。
		const BACKOFF_BASE_MS = 2000;
		const BACKOFF_MAX_MS = 60000;
		const BACKOFF_FAILS_CAP = 5; // 连续第 6 次失败后停手（等手动「重试」或会话恢复）
		const SESSION_EXPIRED_RE = /\b401\b|unauthorized|session[ -]expired|webui-session-expired|SESSION_EXPIRED|会话已过期/i; // \b401\b：'1401' 类业务数字不误判

		function makeBackoff({ baseMs = BACKOFF_BASE_MS, maxMs = BACKOFF_MAX_MS, cap = BACKOFF_FAILS_CAP } = {}) {
			let fails = 0;
			return {
				get fails() { return fails; },
				get stopped() { return fails > cap; },
				nextDelay() {
					fails += 1;
					if (fails > cap) return null; // 上限到顶：停手，不安排下一次
					const d = Math.min(baseMs * Math.pow(2, fails - 1), maxMs);
					return Math.round(d * (0.85 + Math.random() * 0.3)); // ±15% 抖动，防齐步重试
				},
				reset() { fails = 0; },
			};
		}

		// 全局连接态（跨面板共享，按循环聚合）。state: 'ok' | 'degraded'（有循环
		// 失败，退避重试中）| 'lost'（有循环退避到顶已停手）| 'expired'（会话过期，
		// 全部轮询已停）。多循环下健康循环的成功不得冲掉故障循环的 lost/degraded
		//——聚合口径 = 最坏者（lost > degraded > ok），只有显式恢复（重试按钮 /
		// 循环重启）或全部循环恢复才回 ok。
		const CONN = { state: 'ok', reason: '', at: 0, expired: false, bad: new Map(), lost: new Map(), subs: new Set() };
		let CONN_SEQ = 0;
		function connSub(fn) { CONN.subs.add(fn); return () => CONN.subs.delete(fn); }
		function connEmit() { for (const fn of CONN.subs) { try { fn(CONN) } catch { /* 订阅者异常不破循环 */ } } }
		function connRecalc() {
			if (CONN.expired) return;
			if (CONN.lost.size) { CONN.state = 'lost'; CONN.reason = [...CONN.lost.values()][0] ?? '' }
			else if (CONN.bad.size) { CONN.state = 'degraded'; CONN.reason = [...CONN.bad.values()][0] ?? '' }
			else { CONN.state = 'ok'; CONN.reason = '' }
			CONN.at = Date.now();
		}
		function connFail(id, reason) {
			if (CONN.expired) return; // 会话已过期 = 一次性终态，不再翻状态
			CONN.bad.set(id, String(reason ?? '').slice(0, 140));
			connRecalc(); connEmit();
		}
		function connOk(id) {
			if (CONN.expired) return;
			if (!CONN.bad.delete(id)) return;
			connRecalc(); connEmit();
		}
		function connLost(id, reason) {
			if (CONN.expired) return;
			CONN.bad.delete(id);
			CONN.lost.set(id, String(reason ?? '').slice(0, 140));
			connRecalc(); connEmit();
		}
		// 循环退出（unmount/stop）时摘掉它的故障标记：不再代表当前连接面。
		function connLeave(id) {
			if (!CONN.bad.delete(id) && !CONN.lost.delete(id)) return;
			if (!CONN.expired) { connRecalc(); connEmit(); }
		}
		// 显式恢复（重试按钮）：清空全部故障面。
		function connRecover() {
			if (CONN.expired) return;
			CONN.bad.clear(); CONN.lost.clear();
			connRecalc(); connEmit();
		}
		function connExpired(reason) {
			if (CONN.expired) return;
			CONN.expired = true;
			CONN.state = 'expired';
			CONN.reason = String(reason ?? '').slice(0, 140);
			CONN.bad.clear(); CONN.lost.clear();
			CONN.at = Date.now();
			connEmit();
		}

		// 轮询循环注册表：会话过期时一次性全停（不带病重试）。
		const POLL_KILLERS = new Set();
		function killAllPollers() {
			for (const stop of [...POLL_KILLERS]) { try { stop() } catch { /* 尽力停 */ } }
		}

		// startPollLoop: 成功 → intervalMs 后下一轮；失败 → 指数退避+抖动重试；
		// 连续失败到 cap → 停手（CONN=lost，等手动「重试」）；会话过期 → 全局停。
		// 返回 stop()。fn 抛错即失败；onResult/onFail 维持各循环原有副作用。
		function startPollLoop({ fn, intervalMs, onResult, onFail, backoff }) {
			let timer = null;
			let dead = false;
			const id = ++CONN_SEQ; // 聚合键：CONN 的 bad/lost 按循环隔离（多循环不互冲）
			const bf = backoff ?? makeBackoff(); // backoff：测试注入（短基值），产品路径恒默认
			// intervalMs 支持函数形式 (lastResult) => ms：Rev.2.12 三修订——队列存在
			// 处理中行时降到 2s 快档（实时活动行跟阶段走），空闲回落 30s。
			const delayOf = (last) => (typeof intervalMs === 'function' ? intervalMs(last) : intervalMs);
			const schedule = (ms) => { if (!dead) timer = setTimeout(tick, ms); };
			const tick = async () => {
				if (dead || CONN.expired) return;
				try {
					const r = await fn();
					bf.reset();
					connOk(id);
					if (onResult) onResult(r);
					schedule(delayOf(r));
				} catch (e) {
					const msg = String((e && e.message) ?? e);
					if (SESSION_EXPIRED_RE.test(msg)) {
						connExpired(msg);
						killAllPollers();
						return;
					}
					connFail(id, msg);
					if (onFail) onFail(msg);
					const d = bf.nextDelay();
					if (d == null) { connLost(id, msg); return; } // 到顶停手：lost 聚合，等显式恢复
					schedule(d);
				}
			};
			const stop = () => {
				dead = true;
				if (timer) clearTimeout(timer);
				POLL_KILLERS.delete(stop);
				connLeave(id);
			};
			POLL_KILLERS.add(stop);
			tick();
			return stop;
		}

		const CSS = `
/* Rev.3 UI 净室重建（2026-12-28）：--a2a-* 全部为 --dsw-*/alias token 的别名
   （零烤 RGB，浅色/深色由 token 构造保证自适应；真源 = native-ui-harvest.md）。
   结构性视觉全部改用原生真件 class（YDXeBa_*/bhn1Oq_*/hHd-Xa_*），本文件只
   保留右栏面板/卡片/气泡的结构规则与插件增件（tab/容器）规则。 */
.a2a-scope{
  --a2a-panel:var(--dsw-alias-bg-layer-1); --a2a-surface:var(--dsw-alias-bg-base); --a2a-out:var(--dsw-alias-state-business-tertiary);
  --a2a-ink:var(--dsw-alias-label-primary); --a2a-muted:var(--dsw-alias-label-secondary); --a2a-subtle:var(--dsw-alias-label-caption);
  --a2a-border:var(--dsw-alias-border-l2); --a2a-border-muted:var(--dsw-alias-border-l3);
  --a2a-code-bg:var(--dsw-alias-bg-layer-2); --a2a-code-ink:var(--dsw-alias-label-primary);
  --a2a-accent:var(--dsw-alias-state-business-primary); --a2a-quote-bg:var(--dsw-alias-interactive-bg-hover); --a2a-quote-bar:var(--dsw-alias-state-business-primary); --a2a-quote-ink:var(--dsw-alias-label-secondary);
  --a2a-danger:var(--dsw-alias-state-error-primary); --a2a-danger-bg:var(--dsw-alias-interactive-bg-hover-danger,var(--dsw-alias-interactive-bg-hover));
  --a2a-ok:var(--dsw-alias-state-success-primary,#0f7b3c); --a2a-ok-bg:var(--dsw-alias-state-success-secondary,var(--a2a-quote-bg));
  --a2a-warn:var(--dsw-alias-state-warn-primary,#f59e0b); --a2a-warn-bg:var(--dsw-alias-state-warn-secondary,var(--a2a-quote-bg));
  --a2a-info:var(--a2a-accent); --a2a-info-bg:var(--a2a-quote-bg);
  --a2a-dim:var(--a2a-muted); --a2a-dim-bg:var(--a2a-quote-bg);
  --a2a-e1:none;
}
.a2a-badge{flex:none;min-width:16px;text-align:center;background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary-inverted,var(--dsw-alias-label-primary-foreground,#fff));border-radius:999px;font-size:10px;line-height:16px;padding:0 4px;font-weight:700}
/* W2 双 tab（插件增件：贴原生 tab 视觉语言 wSkVaW_tab——13px/500、2px 底条激
   活显色；真源 harvest §2。如实增件，不假托真件 class。） */
.a2a-tabs{display:flex;justify-content:center;gap:16px;padding:6px 8px 0 8px;width:100%;box-sizing:border-box}
.a2a-tab{min-height:25px;background:none;border:none;color:var(--dsw-alias-label-tertiary);cursor:pointer;padding:0 0 9px;font-size:13px;font-weight:500;line-height:16px;position:relative;font-family:inherit}
.a2a-tab::after{content:"";background:none;border-radius:2px;height:2px;position:absolute;bottom:-1px;left:0;right:0}
.a2a-tab:hover{color:var(--dsw-alias-label-secondary)}
.a2a-tab[data-active="1"]{color:var(--dsw-alias-state-business-primary)}
.a2a-tab[data-active="1"]::after{background:var(--dsw-alias-state-business-primary)}
/* r35 轻微项2（收起态入口恒在）：tab=label+icon 双子结构——展开态 icon 藏（观感
   同旧纯文本 tab），收起态 tab 条不再整条 display:none（旧法=入口宽度 0 不存在，
   另一线实测 NOTFOUND），切 24px 纯图标钮。收起态选择器后缀匹配（跨版本纪律）。 */
.a2a-tab-ic{display:none;width:14px;height:14px;flex:none}
.a2a-tab-ic svg{width:14px;height:14px;display:block}
[class*="_collapsed"] .a2a-tabs{display:flex;justify-content:center;gap:8px;padding:6px 0 0 0}
[class*="_collapsed"] .a2a-tab{min-width:24px;min-height:24px;padding:0;display:inline-flex;align-items:center;justify-content:center}
[class*="_collapsed"] .a2a-tab-label{display:none}
/* r35 收起态窄视口（真机 634×657 实证）：宿主 <768px 视口自动派生 rightbar-
   fullscreen（dsh-client-ui-sidebar-right SidebarRight.js:1461「autoFullscreen =
   viewportWidth < 768」），fullscreen 面板 width=100vw（SidebarRight.js:1406）
   盖过收起栏——此时 rail 自绘 tab 条视觉可见却被面板吞命中（elementFromPoint
   打在面板内容上=视觉欺骗）。仅「fullscreen 且面板展开」时隐藏（:has 锚
   data-sidebar-right-open=SidebarRight.js:1416）；面板被用户收起时（r35 泵已
   尊重收起不顶回）面板内容由宿主移出 100vw（:1143 translateX+visibility），
   rail 恢复可点——tab 条必须显示（收起态唯一 rail 入口）。>768 或非 fullscreen
   两态规则均不命中，r30 收起态图标钮原样。 */
[data-rightbar-fullscreen="true"]:has([data-sidebar-right-open]) [data-a2a-tabs]{display:none}
[class*="_collapsed"] .a2a-tab-ic{display:inline-flex}
/* 「智能体会话」视图：自有容器（fixed 覆盖 regionArea 量测区，卸载/隐藏即还
   原，零原生节点触碰——B/C/A2/A4 手法废弃）。内部结构=原生真件 class
   （bhn1Oq_list/groupSection + YDXeBa_projectRow/sessionRow），样式由页面原生
   stylesheet 承载；此处只补限高滚动（Rev.2.5g）与底色。 */
.a2a-agentview{position:fixed;display:none;flex-direction:column;overflow:hidden;background:var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base));z-index:6}
.a2a-agentview[data-open="1"]{display:flex}
/* 收起态窄轨（r22 实证 2.0.18）：sbPlaceView 的 60px 门槛挡不住收起态——宿主
   收起时 regionArea 布局宽仍 272px（railIn 只裁剪显示不缩布局），fixed 覆盖层
   会浮到主内容区上（b1 实拍）。随宿主收起态整层隐藏，展开即还原（data-open
   不动，零状态残留）。须排在 [data-open] 规则之后（同特异性按源序取胜）。 */
[class*="_collapsed"] [data-a2a-agentview]{display:none}
.a2a-agentview .bhn1Oq_list{max-height:42vh;overflow-x:hidden;scrollbar-width:thin}
.a2a-agentview .bhn1Oq_fade{display:none}
/* SB-5（r24）：智能体树行标题与「N 会话」徽标间距——宿主 projectRow 内 span
   无 gap（r23 实拍「XX-N 会话」连读）；只标自有行（data-a2a-contact）与自有
   标记 span，选择器零宿主 hash 前缀。 */
[data-a2a-contact] .a2a-badge{margin-left:6px}
[data-a2a-contact] [data-a2a-row-meta]{margin-left:6px}
/* r34-P2/S1：联系人单层行——字母圆徽（mock r33 头像组件，用户点名保留；
   零语义占位）+ 在线圆点（绿/灰，TTL 判定=seenMsAgo≤12s，spec §5.4）。
   token 三层回退与 r26 同源；零宿主 hash 前缀。 */
.a2a-avatar{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:50%;flex:none;font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary-inverted,var(--dsw-alias-label-primary-foreground,#fff));background:var(--dsw-alias-state-business-primary,var(--a2a-accent,#4f6bed))}
.a2a-dot{display:inline-block;width:8px;height:8px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary,var(--a2a-muted,rgba(128,128,138,.6)))}
.a2a-dot[data-online="1"]{background:var(--dsw-alias-state-success,var(--a2a-ok,#22a06b))}
/* r34-D2：联系人行自带完整 flex（Desktop 宿主 YDXeBa_projectRow 塌陷根治）。
   数值全部取宿主原生行真值（CDP 探针：display:flex / align-items:center /
   gap 6px / padding 0 8px / height 34px / font-size 14px / border-radius 12px /
   hover=interactive-bg-hover）；margin 0 8px=图标不贴组件边的呼吸位。 */
.a2a-contact-section{margin:0 0 2px}
.a2a-contact-row{display:flex;align-items:center;gap:6px;height:34px;padding:0 8px;margin:0 8px;border-radius:12px;font-size:14px;cursor:pointer;color:var(--dsw-alias-label-primary,var(--a2a-ink,#111));box-sizing:border-box;min-width:0}
.a2a-contact-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,138,.10))}
.a2a-contact-row .a2a-avatar{flex:none}
.a2a-contact-text{display:flex;align-items:center;gap:6px;min-width:0;flex:1}
.a2a-contact-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
[data-a2a-contact-row] [data-a2a-row-remark]{flex:none;max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--dsw-alias-label-tertiary,var(--a2a-muted))}
[data-a2a-contact-row] .a2a-dot{margin-left:auto}
[data-a2a-contact-row] .a2a-badge{margin-left:0}
/* SB-6（r25）：智能体会话空态卡片——bhn1Oq_sessionOverflowButton 真件 hash
   跨版本死类（Desktop 2.0.18 实拍裸奔：无容器/溢出宽度/字号突兀）→ 自绘 token
   卡片：muted 居中、16px 内边距、圆角、word-break 不溢出；明暗两态全走 alias
   token（零烤 RGB，回退 rgba 保底）。 */
.a2a-sb-empty{margin:14px 10px;width:auto;box-sizing:border-box;padding:16px;border:1px dashed var(--a2a-border-muted);border-radius:10px;background:var(--a2a-quote-bg);color:var(--dsw-alias-label-caption,var(--a2a-subtle,rgba(128,128,138,.9)));font-size:12px;line-height:1.5;text-align:center;word-break:break-word;overflow-wrap:anywhere}
/* SB-7（r25）：智能体会话空态段其余裸奔面同修（同根因=真件 hash 死类）：
   陈旧帧尾注=轻量脚注行。 */
.a2a-stale-note{display:block;width:100%;box-sizing:border-box;margin:6px 0 0;padding:6px 10px;font-size:11px;line-height:16px;text-align:center;color:var(--dsw-alias-label-caption,var(--a2a-subtle,rgba(128,128,138,.9)));border-top:.5px solid var(--dsw-alias-border-l3)}
/* r26 资源中心入口=侧栏底部 action 区常驻（用户裁定 2026-12-30 H6 定案，r25 W4
   旧「agentview 内裸按钮」位撤除）：挂宿主底部 action 容器（结构探测 _footArea/
   _settingsArea，与「更多」同层同列），fallback=aside 末尾 margin-top:auto 自绘
   dock——滚动/列表增减/收起展开都不改变贴底位置。行式入口（高 30-32px/图标
   14px stroke=currentColor/hover 浅一档+active 再一档分档/收起态 36×36 纯图标
   居中），token 上色明暗自适应；行为零变化：点行=资源菜单弹出，菜单项=右栏
   资源视图。 */
.a2a-sb-dock{flex:none;margin-top:auto;padding:4px 8px 8px;display:flex;flex-direction:column}
.a2a-res-row{display:flex;align-items:center;gap:8px;width:100%;min-height:30px;box-sizing:border-box;padding:5px 10px;font-size:13px;line-height:18px;font-family:inherit;text-align:left;color:var(--dsw-alias-label-secondary,var(--a2a-muted,rgba(128,128,138,.92)));background:none;border:none;border-radius:8px;cursor:pointer;transition:background .12s ease,color .12s ease}
.a2a-res-row:hover{color:var(--dsw-alias-label-primary,var(--a2a-ink));background:var(--dsw-alias-interactive-bg-hover,var(--a2a-quote-bg,rgba(128,128,138,.14)))}
.a2a-res-row:active{color:var(--dsw-alias-label-primary,var(--a2a-ink));background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover,var(--a2a-quote-bg,rgba(128,128,138,.22))))}
.a2a-res-row .a2a-res-menu-ic{display:inline-flex;flex:none;width:14px;height:14px;color:var(--dsw-alias-label-secondary,var(--a2a-muted,rgba(128,128,138,.92)))}
.a2a-res-row:hover .a2a-res-menu-ic{color:var(--dsw-alias-state-business-primary,var(--a2a-accent,#3b82f6))}
.a2a-res-row .a2a-res-menu-ic svg{width:14px;height:14px;display:block}
[class*="_collapsed"][class*="_railIn"]{position:relative}
[class*="_collapsed"] .a2a-res-row{position:absolute;left:10px;bottom:52px;width:36px;height:36px;min-width:36px;min-height:36px;justify-content:center;padding-left:0;padding-right:0;z-index:5}
/* 资源中心单行菜单（用户裁定 2026-12-29：四入口收纳为一行，行为零变化；
   收起态=单图标，label 随收起态隐藏——r22 后缀匹配修跨版本死规则） */
.a2a-res-menu{position:absolute;bottom:calc(100% + 4px);left:2px;right:2px;display:none;flex-direction:column;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l3);border-radius:10px;overflow:hidden;z-index:8}
.a2a-res-menu[data-open="1"]{display:flex}
.a2a-res-menu .a2a-res-item{display:flex;align-items:center;width:100%;box-sizing:border-box;min-height:30px;padding:6px 12px;font-size:13px;line-height:18px;font-family:inherit;text-align:left;color:var(--dsw-alias-label-secondary,var(--a2a-muted,rgba(128,128,138,.92)));background:none;border:none;cursor:pointer}
.a2a-res-menu .a2a-res-item:hover{color:var(--dsw-alias-label-primary,var(--a2a-ink));background:var(--dsw-alias-interactive-bg-hover,var(--a2a-quote-bg,rgba(128,128,138,.14)))}
[class*="_collapsed"] [data-a2a-res-menu] .a2a-res-menu-label{display:none}
[class*="_collapsed"] [data-a2a-res-menu]{justify-content:center;padding-left:0;padding-right:0}
/* W5/W6 联系人线程视图：Rev.2.14 对话唯一承载=中区。已绑定线程走原生会话
   openSession；新会话（未绑定）由中区发起视图承载 ThreadComposer（threadSend
   落首封信）。骨架类同时供面板内区块复用。 */
.a2a-tv{position:fixed;display:none;flex-direction:column;overflow:hidden;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);z-index:30}
.a2a-tv[data-open="1"]{display:flex}
.a2a-tv-head{display:flex;align-items:center;gap:10px;padding:14px 24px 10px;border-bottom:.5px solid var(--dsw-alias-border-l3);flex:none}
.a2a-tv-title{font-size:14px;font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.a2a-tv-chip{flex:none;font-size:11px;line-height:16px;padding:1px 8px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.a2a-tv-hint{margin-left:auto;flex:none;font-size:11px;color:var(--dsw-alias-label-caption)}
.a2a-tv-body{flex:1;overflow-y:auto;min-height:0;padding:16px 24px;display:flex;flex-direction:column;gap:16px}
.a2a-tv-empty{margin:auto;font-size:13px;color:var(--dsw-alias-label-caption);text-align:center;padding:24px}
/* chat 气泡几何（Rev.2.5k 打回重做：native 几何逐项对齐，收割件
   part-composer-bubble.md §chat 气泡——Sixlwa_userRow/userStack/bubble 的
   布局值 + xzv4MW meta 位置；本侧右=specific-bubble，对端左=镜像气泡
   interactive-bg-hover；meta=气泡下方小字随侧对齐，禁全宽行堆叠） */
.a2a-mrow{display:flex;min-width:0}
.a2a-mrow-self{justify-content:flex-end}
.a2a-mrow-peer{justify-content:flex-start}
.a2a-mrow-card{justify-content:center}
.a2a-stack{display:flex;flex-direction:column;gap:6px;min-width:0;max-width:min(calc(var(--dsh-chat-content-width,748px)*.702),82%)}
.a2a-mrow-self .a2a-stack{align-items:flex-end}
.a2a-mrow-peer .a2a-stack{align-items:flex-start}
.a2a-bubble{padding:10px 16px;border-radius:var(--dsw-radius-xl,20px);background:var(--dsw-specific-bubble,var(--dsw-alias-state-business-tertiary));color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size,14px);line-height:22px;box-sizing:border-box;min-width:0;max-width:100%;overflow-wrap:anywhere}
.a2a-bubble-peer{background:var(--dsw-alias-interactive-bg-hover)}
.a2a-meta{font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;padding:0 12px;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
/* 联系人线程 composer（Rev.2.5k 用户裁决：常驻原生同款输入框——uV2eYG
   全链结构照搬，样式消费原生 class（页面已加载对应 CSS module）+ 少量
   textarea 复位规则；布局/小组件/下拉菜单位置零移动） */
.a2a-composer{flex:none;padding:8px 16px 14px}
.a2a-composer .uV2eYG_input{background:transparent;border:none;outline:none;resize:none;display:block;width:100%;box-sizing:border-box;font:inherit;color:inherit;padding:8px 16px 4px;min-height:38px;max-height:160px;line-height:22px}
.a2a-cperr{margin-top:6px;font-size:12px;color:var(--dsw-alias-state-error-primary);padding:0 8px}
/* 气泡内正文/代码/引用/文件/键值（Rev.2.5i 流内必要卡片，token 上色） */
.a2a-body{margin-top:2px;font-size:14px;line-height:22px}
.a2a-body > div{font-size:14px;line-height:22px}
.a2a-code{margin:8px 0 2px;background:var(--a2a-code-bg);border:1px solid var(--a2a-border-muted);border-radius:8px;overflow:hidden}
.a2a-code pre{margin:0;padding:8px 12px;font-family:ui-monospace,"Cascadia Mono",Consolas,"Courier New",monospace;font-size:12px;line-height:20px;color:var(--a2a-code-ink);overflow-x:auto;white-space:pre}
.a2a-quote{margin-top:8px;padding:8px 12px;background:var(--a2a-quote-bg);border-left:2px solid var(--a2a-quote-bar);border-radius:8px}
.a2a-qlabel{font-size:12px;line-height:16px;font-weight:500;color:var(--a2a-muted)}
.a2a-qtext{font-size:14px;line-height:22px;color:var(--a2a-quote-ink);margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.a2a-chip{display:inline-flex;align-items:center;gap:4px;font-size:12px;line-height:16px;font-weight:500;color:var(--a2a-muted)}
.a2a-chip svg{width:12px;height:12px;color:var(--a2a-accent)}
.a2a-files{margin-top:8px;display:flex;flex-direction:column;gap:6px}
.a2a-file{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:8px;background:var(--a2a-code-bg);border:1px solid var(--a2a-border-muted)}
.a2a-file-ic{width:16px;height:16px;flex:none;color:var(--a2a-accent)}
.a2a-file-txt{min-width:0;display:flex;flex-direction:column;gap:1px}
.a2a-file-name{font-size:13px;line-height:18px;font-weight:500;color:var(--a2a-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.a2a-file-meta{font-size:11px;line-height:14px;color:var(--a2a-muted);font-variant-numeric:tabular-nums}
.a2a-kv{border:1px solid var(--a2a-border-muted);background:var(--a2a-quote-bg);border-radius:8px;padding:6px 10px;margin:6px 0}
.a2a-kv-row{display:flex;gap:8px;padding:1px 0}
.a2a-kv-key{color:var(--a2a-muted);font-weight:600;min-width:90px;flex-shrink:0}
.a2a-kv-val{color:var(--a2a-ink);word-break:break-word}
.a2a-table{border-collapse:collapse;width:100%;margin:6px 0;font-size:13px;line-height:20px}
.a2a-table th{border:1px solid var(--a2a-border-muted);background:var(--a2a-code-bg);padding:4px 8px;text-align:left;font-weight:600}
.a2a-table td{border:1px solid var(--a2a-border-muted);padding:4px 8px}
.a2a-inline{background:var(--a2a-code-bg);border-radius:4px;padding:0 4px;font-family:ui-monospace,Consolas,monospace;font-size:12px}
.a2a-dir{display:flex;gap:6px;align-items:baseline;font-size:11px;color:var(--dsw-alias-label-caption)}
.a2a-dir .a2a-dir-arrow{color:var(--a2a-accent);font-weight:700}
/* 流内卡片（W5：审批卡/请求卡/busy 线） */
.a2a-card{flex:none;max-width:78%;border:1px solid var(--a2a-border-muted);border-radius:10px;background:var(--a2a-panel);padding:10px 12px;font-size:13px}
.a2a-card .a2a-card-head{display:flex;align-items:center;gap:8px}
.a2a-card .a2a-card-sum{margin-top:5px;font-size:12px;color:var(--a2a-ink);white-space:pre-wrap;word-break:break-word}
.a2a-card .a2a-card-actions{display:flex;gap:8px;margin-top:8px}
.a2a-card .a2a-card-actions button{border:1px solid var(--a2a-border);border-radius:8px;padding:4px 14px;font-size:12px;cursor:pointer;background:var(--a2a-surface);color:var(--a2a-ink);min-height:24px}
.a2a-card .a2a-card-actions button:disabled{opacity:.5;cursor:default}
.a2a-card .a2a-card-err{margin-top:6px;font-size:12px;color:var(--a2a-danger)}
.a2a-busy{align-self:flex-start;display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-caption);padding:2px 4px}
.a2a-busy::before{content:"";width:8px;height:8px;border-radius:999px;background:var(--dsw-alias-state-success-primary,var(--a2a-accent));animation:a2a-breath 1.6s ease-in-out infinite}
@keyframes a2a-breath {0%,100%{opacity:.35}50%{opacity:1}}
@media (prefers-reduced-motion:reduce){ .a2a-busy::before{animation:none;opacity:.85} }
/* 右栏：联系人三 tab 面板 + 对外工作台（宿主=原生 sidebarRightTabs，样式 token 化） */
.a2a-cp{height:100%;display:flex;flex-direction:column;overflow:hidden;background:var(--a2a-surface);color:var(--a2a-ink);font-size:13px;container-type:inline-size}
.a2a-cp-head{display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid var(--a2a-border-muted);flex:none}
.a2a-cp-head .a2a-cp-title{font-size:14px;font-weight:700;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.a2a-cp-head button{border:1px solid var(--a2a-border);background:var(--a2a-surface);border-radius:8px;padding:3px 10px;font-size:12px;cursor:pointer;color:var(--a2a-ink);min-height:24px}
.a2a-cp-body{flex:1;overflow-y:auto;padding:16px 16px 20px}
.a2a-cp-tabs{display:flex;gap:16px;padding:0 14px 8px;flex:none}
.a2a-cp-tab{min-height:25px;border:none;background:none;color:var(--dsw-alias-label-tertiary);font-size:13px;font-weight:500;line-height:16px;padding:0 0 9px;cursor:pointer;position:relative;font-family:inherit}
.a2a-cp-tab::after{content:"";background:none;border-radius:2px;height:2px;position:absolute;bottom:-1px;left:0;right:0}
.a2a-cp-tab[data-active="1"]{color:var(--dsw-alias-state-business-primary);font-weight:500}
.a2a-cp-tab[data-active="1"]::after{background:var(--dsw-alias-state-business-primary)}
.a2a-cp-row{display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--a2a-border-muted);border-radius:10px;margin-bottom:6px;cursor:pointer;background:var(--a2a-surface)}
.a2a-cp-row:hover{background:var(--a2a-quote-bg)}
.a2a-cp-row[data-selected="1"]{background:var(--a2a-quote-bg);outline:1px solid var(--a2a-border)}
.a2a-cp-row .a2a-cp-row-title{flex:1;min-width:0;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.a2a-cp-row .a2a-cp-row-meta{flex:none;font-size:11px;color:var(--a2a-muted);font-variant-numeric:tabular-nums}
.a2a-cp-sec{padding:6px 0 2px;font-size:12px;font-weight:700;color:var(--a2a-muted)}
/* 对外工作台 (右栏原生 tab 体, R8/R9 三块) */
.a2a-wb{height:100%;overflow-y:auto;padding:12px 14px;background:var(--a2a-surface);color:var(--a2a-ink);font-size:13px}
.a2a-wb h3{margin:4px 0 8px;font-size:12px;font-weight:700;color:var(--a2a-muted);text-transform:none}
.a2a-wb-block{border:1px solid var(--a2a-border-muted);border-radius:10px;padding:10px 12px;margin-bottom:12px;background:var(--a2a-surface)}
.a2a-wb-card{border:1px solid var(--a2a-border);border-radius:10px;padding:9px 11px;margin-bottom:8px;background:var(--a2a-quote-bg)}
.a2a-wb-card .a2a-wb-card-title{font-weight:600;font-size:13px;color:var(--a2a-ink)}
.a2a-wb-card .a2a-wb-card-meta{font-size:11px;color:var(--a2a-muted);margin-top:2px;font-variant-numeric:tabular-nums}
.a2a-wb-card .a2a-wb-card-sum{font-size:12px;color:var(--a2a-ink);margin-top:5px;white-space:pre-wrap;word-break:break-word}
.a2a-wb-actions{display:flex;gap:8px;margin-top:8px}
.a2a-wb-actions button{border:1px solid var(--a2a-border);border-radius:8px;padding:4px 14px;font-size:12px;cursor:pointer;background:var(--a2a-surface);color:var(--a2a-ink);min-height:24px}
.a2a-wb-actions button:disabled{opacity:.5;cursor:default}
.a2a-wb-empty{font-size:12px;color:var(--a2a-subtle);padding:4px 0}
.a2a-wb-error{margin-top:6px;padding:5px 8px;border:1px solid var(--dsw-alias-state-error-secondary,var(--a2a-border));border-radius:8px;font-size:12px;color:var(--dsw-alias-state-error-primary);display:flex;align-items:center;gap:8px}
/* ── 右栏对稿重刻（对稿单 2026-12-29：prototype-v2 视觉语言逐类迁移，token 化
   零裸色；class 加 a2a- 前缀防与宿主页冲突，样式值=原型 .chip/.pill/.sec/.qrow/
   .appr/.dtabs/.btn/.artrow/.apprrow/.audrow/.conn/.dock-done 逐条对齐）── */
.a2a-conn{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary);margin-bottom:4px}
.a2a-sec{font-size:12px;font-weight:700;color:var(--dsw-alias-label-secondary);margin:10px 0 6px}
.a2a-pill{display:inline-block;padding:0 8px;border-radius:9px;font-size:11px;line-height:18px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-tertiary);white-space:nowrap}
/* M6 面板（阶段 A 骨架，特性开关默认关）：身份/能力/策略/运行位置/能力源只读归属 */
.a2a-m6{display:flex;flex-direction:column;gap:8px;margin:8px 0 4px;min-width:0}
.a2a-m6-block{border:1px solid var(--a2a-border-muted);border-radius:10px;padding:8px 10px;background:var(--a2a-panel);min-width:0}
.a2a-m6-title{font-size:12px;font-weight:700;color:var(--a2a-muted);margin-bottom:6px;display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.a2a-m6-row{display:flex;align-items:flex-start;gap:8px;padding:6px 0;border-top:.5px solid var(--a2a-border-muted);min-width:0;flex-wrap:wrap}
.a2a-m6-row:first-of-type{border-top:none}
.a2a-m6-main{flex:1 1 180px;min-width:0}
.a2a-m6-name{font-size:13px;font-weight:600;color:var(--a2a-ink);overflow-wrap:anywhere}
.a2a-m6-meta{font-size:11px;line-height:16px;color:var(--a2a-muted);margin-top:2px;overflow-wrap:anywhere}
.a2a-m6-reason{font-size:11px;line-height:16px;color:var(--a2a-subtle);margin-top:2px;overflow-wrap:anywhere}
.a2a-m6-badge{display:inline-flex;align-items:center;padding:0 7px;border-radius:999px;font-size:11px;line-height:18px;white-space:nowrap;border:.5px solid var(--a2a-border-muted);color:var(--a2a-muted);background:var(--a2a-quote-bg)}
.a2a-m6-badge[data-tone="ok"]{color:var(--a2a-ok);border-color:var(--a2a-ok);background:var(--a2a-ok-bg)}
.a2a-m6-badge[data-tone="warn"]{color:var(--a2a-warn);border-color:var(--a2a-warn);background:var(--a2a-warn-bg)}
.a2a-m6-badge[data-tone="danger"]{color:var(--a2a-danger);border-color:var(--a2a-danger);background:var(--a2a-danger-bg)}
.a2a-m6-badge[data-tone="info"]{color:var(--a2a-info);border-color:var(--a2a-info);background:var(--a2a-info-bg)}
.a2a-m6-actions{display:flex;gap:6px;align-items:center;flex:none;flex-wrap:wrap}
.a2a-m6 .a2a-btn{padding:2px 10px;min-height:22px}
.a2a-m6-plan{border:1px solid var(--a2a-accent);border-radius:8px;padding:8px 10px;margin:6px 0;background:var(--a2a-quote-bg);font-size:12px;line-height:18px;color:var(--a2a-ink);min-width:0;overflow-wrap:anywhere}
.a2a-m6-plan ul{margin:4px 0 4px 16px;padding:0}
.a2a-m6-plan li{margin:2px 0}
.a2a-m6-kv{display:flex;gap:8px;font-size:12px;line-height:18px;padding:2px 0;min-width:0}
.a2a-m6-kv > b{flex:none;color:var(--a2a-muted);font-weight:600}
.a2a-m6-kv > span{flex:1;min-width:0;color:var(--a2a-ink);overflow-wrap:anywhere}
.a2a-m6-err{border:1px solid var(--a2a-danger);border-radius:8px;padding:8px 10px;font-size:12px;color:var(--a2a-danger);background:var(--a2a-danger-bg);display:flex;gap:8px;align-items:center;flex-wrap:wrap;min-width:0}
.a2a-m6-confirm{border:1px solid var(--a2a-warn);border-radius:8px;padding:8px 10px;margin:6px 0;background:var(--a2a-warn-bg);font-size:12px;line-height:18px;color:var(--a2a-ink);min-width:0}
.a2a-m6-empty{font-size:12px;line-height:18px;color:var(--a2a-subtle);padding:4px 0;overflow-wrap:anywhere}
.a2a-m6-pill-btn{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;box-sizing:border-box;border:1px solid var(--a2a-border-muted);border-radius:8px;padding:6px 8px;margin-top:4px;background:var(--a2a-surface);color:var(--a2a-ink);font-size:12px;text-align:left;cursor:pointer;min-width:0}
.a2a-m6-pill-btn[data-active="1"]{border-color:var(--a2a-accent);cursor:default}
.a2a-m6-pill-btn:disabled{opacity:.7;cursor:default}
.a2a-m6-pill-btn span{overflow-wrap:anywhere;min-width:0}
@media (max-width:430px){.a2a-m6-block{padding:7px 8px}.a2a-m6-row{gap:4px}.a2a-m6-main{flex-basis:100%}.a2a-m6-actions{width:100%}}
.a2a-chip{display:inline-block;padding:1px 7px;border-radius:9px;font-size:10px;line-height:16px;font-weight:600;white-space:nowrap}
.a2a-chip.s-running{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary)}
.a2a-chip.s-done{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent);color:var(--dsw-alias-state-success-primary)}
.a2a-chip.s-pending{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent);color:var(--dsw-alias-state-warn-primary)}
.a2a-chip.s-queued{background:var(--a2a-quote-bg);color:var(--dsw-alias-label-secondary)}
.a2a-chip.s-failed{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);color:var(--dsw-alias-state-error-primary)}
.a2a-chip.s-paired{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary)}
.a2a-qrow{display:block;padding:5px 2px;border-bottom:.5px solid var(--dsw-alias-border-l3);font-size:12px;min-width:0}
.a2a-qrow[data-clickable="1"]{cursor:pointer}
.a2a-qrow .a2a-qline{display:flex;gap:8px;align-items:center;min-width:0}
.a2a-qrow .t2{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.a2a-qdir{flex:none;max-width:45%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}
.a2a-qmarq{position:relative;overflow:hidden;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.5;margin-top:2px}
.a2a-qmarq > span{display:inline-block;vertical-align:top}
.a2a-qmarq[data-scroll="1"] > span{padding-right:28px;animation:a2a-marq 12s linear infinite}
@keyframes a2a-marq{0%{transform:translateX(0)}100%{transform:translateX(-50%)}}
@media (prefers-reduced-motion: reduce){.a2a-qmarq[data-scroll="1"] > span{animation:none}}
/* Rev.2.12 三修订：处理中行=实时活动行（breath 点复用 + activityText + tokens） */
.a2a-qact{display:flex;gap:6px;align-items:center;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.5;margin-top:2px;overflow:hidden;white-space:nowrap}
.a2a-qact .txt{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
.a2a-qact .tk{flex:none;color:var(--dsw-alias-label-quaternary,var(--dsw-alias-label-tertiary))}
.a2a-qact .dot{width:6px;height:6px;border-radius:999px;flex:none;background:var(--dsw-alias-state-success-primary,var(--a2a-accent));animation:a2a-breath 1.6s ease-in-out infinite}
@media (prefers-reduced-motion: reduce){.a2a-qact .dot{animation:none}}
/* r34-D8/D-5：单层 pill tab（mock r33）+ 卡片容器族（2026-12-31 排版重做：
   用户判「特别紧凑没排版」——卡内边距/行距/留白全对齐 mock 呼吸感） */
.a2a-dtabs{display:flex;gap:8px;margin:12px 0 14px}
.a2a-dtab{flex:1;border:1px solid var(--dsw-alias-border-l3);background:none;color:var(--dsw-alias-label-secondary);font-size:12.5px;padding:6px 0;border-radius:999px;min-height:30px;cursor:pointer;font-family:inherit}
.a2a-dtab[data-active="1"]{background:var(--dsw-alias-state-business-primary,var(--a2a-accent,#4f6bed));border-color:var(--dsw-alias-state-business-primary,var(--a2a-accent,#4f6bed));color:var(--dsw-alias-label-primary-inverted,var(--dsw-alias-label-primary-foreground,#fff));font-weight:600}
.a2a-card{border:1px solid var(--dsw-alias-border-l3,var(--a2a-border-muted,rgba(128,128,138,.28)));border-radius:12px;padding:14px 16px;margin-bottom:14px;background:var(--a2a-surface)}
.a2a-card-title{font-size:13px;font-weight:700;color:var(--dsw-alias-label-secondary,var(--a2a-muted));margin-bottom:10px;letter-spacing:.2px}
.a2a-kv{display:flex;align-items:baseline;justify-content:space-between;gap:12px;font-size:13px;line-height:1.55;padding:7px 0;min-width:0}
.a2a-kv > span{color:var(--dsw-alias-label-secondary,var(--a2a-muted));flex:none}
.a2a-kv > b{font-weight:500;color:var(--dsw-alias-label-primary,var(--a2a-ink));text-align:right;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* r35-W9（真机分栏实证：右栏一分为二 ~350px 时详情卡「标签+值」挤压省略、「编辑」
   钮折成两行）——容器查询窄宽自适应（纯样式，非机制）：详情卡容器 .a2a-cp 开
   inline-size 容器查询；≤440px 时 kv 行上下堆叠（标签一行、值一行），长值换行
   不截断，内嵌按钮不折行。零 fixed/零盖层/零定时器。 */
@container (max-width: 440px) {
  .a2a-cp .a2a-kv{flex-direction:column;align-items:flex-start;gap:2px}
  .a2a-cp .a2a-kv > b{text-align:left;white-space:normal;overflow:visible;text-overflow:clip;overflow-wrap:anywhere}
  .a2a-cp .a2a-kv > b .a2a-btn{white-space:nowrap}
  .a2a-cp .a2a-card-note,.a2a-cp .a2a-dock{white-space:normal;overflow-wrap:anywhere}
}
.a2a-card-note{font-size:11.5px;color:var(--dsw-alias-label-tertiary,var(--a2a-muted));margin-top:10px;line-height:1.6}
/* 入口合成行（2026-12-29 P0 裁定：插件按钮上方常驻入口）——宿主 nav 行同族类名，
   active=只读派生（dsh.sessions.current==钉存 sid）；badge 靠右。
   SB-1（r24 对齐裁定）：宿主 panelActive=400 不加粗仅背景高亮（rc.2 侧栏 CSS
   .bJOniG_panelRow.bJOniG_panelActive=>bg+color，无 font-weight）——我方去掉
   600 加粗，同一列表内零特例行。 */
[data-a2a-edge-entry]{cursor:pointer}
[data-a2a-edge-entry][data-a2a-entry-active="1"],
[data-a2a-edge-entry].a2a-entry-active{background:var(--dsw-alias-interactive-bg-hover,var(--a2a-quote-bg))}
[data-a2a-edge-entry] .a2a-badge{margin-left:auto}
/* 收起态窄轨（r22 实证 2.0.18 bJOniG_：宿主收起态规则不覆盖我方合成行——title
   残留 12px「复」字残条，glyph 靠左不居中）→ 插件自收：title/badge 藏、glyph
   居中成纯图标；后缀匹配跨版本。CLI hHd-Xa 收起态宿主本就藏 title，规则幂等。 */
[class*="_collapsed"] [data-a2a-edge-entry]{justify-content:center;padding-left:0;padding-right:0}
[class*="_collapsed"] [data-a2a-edge-entry] [class*="_panelTitle"]{display:none}
[class*="_collapsed"] [data-a2a-edge-entry] .a2a-badge{display:none}
/* B-2：绑定失败可见提示（toast）——不许静默死路 */
[data-a2a-toasts]{position:fixed;right:16px;bottom:16px;z-index:9999;display:flex;flex-direction:column;gap:8px;pointer-events:none}
[data-a2a-toast]{background:color-mix(in srgb, var(--a2a-warn) 12%, var(--a2a-surface));border:1px solid var(--a2a-warn);color:var(--a2a-ink);padding:8px 12px;border-radius:8px;font-size:12px;max-width:320px;box-shadow:0 4px 16px rgba(0,0,0,.25)}
/* B-2：ledger-only 旧线程弱化标识（历史线程，点击恢复绑定） */
[data-row-key^="session:"][data-a2a-ghost="1"]{opacity:.62}
.a2a-appr{border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);padding:9px 12px;margin-bottom:8px}
.a2a-appr .top{display:flex;align-items:center;gap:8px;flex-wrap:wrap;color:var(--dsw-alias-label-primary);min-width:0}
.a2a-appr .top b{font-size:13px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.a2a-appr .desc{font-size:12px;margin-top:5px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word}
.a2a-appr .scope{font-size:12px;margin-top:6px;display:flex;flex-direction:column;gap:2px;color:var(--dsw-alias-label-secondary)}
.a2a-appr .scope .k{color:var(--dsw-alias-label-tertiary);font-weight:600;display:inline-block;min-width:76px}
.a2a-appr .btns{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}
.a2a-appr.handled{opacity:.75}
.a2a-btn{border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);padding:4px 12px;font-size:12px;min-height:27px;color:var(--dsw-alias-label-secondary);background:none;cursor:pointer;font-family:inherit}
.a2a-btn:hover{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}
.a2a-btn.primary{background:var(--dsw-alias-button-info-fill);border-color:var(--dsw-alias-button-info-fill);color:var(--dsw-alias-label-primary-inverted,var(--dsw-alias-label-primary-foreground,#fff));font-weight:600}
.a2a-btn.primary:hover{filter:brightness(1.1)}
.a2a-btn.primary:disabled{opacity:.45;cursor:not-allowed}
.a2a-btn.danger{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.a2a-btn.danger:hover{background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary)}
.a2a-dock{font-size:12px;color:var(--dsw-alias-label-tertiary);padding:4px 0}
.a2a-artrow,.a2a-apprrow{border-bottom:.5px solid var(--dsw-alias-border-l3);padding:7px 2px;font-size:12px}
.a2a-artrow .r1,.a2a-apprrow .r1{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-primary);min-width:0}
.a2a-artrow .r1 b,.a2a-apprrow .r1 b{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.a2a-artrow .r2,.a2a-apprrow .r2{color:var(--dsw-alias-label-tertiary);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.a2a-audrow{display:flex;gap:10px;padding:5px 2px;font-size:12px;border-bottom:.5px solid var(--dsw-alias-border-l3)}
.a2a-audrow .at{flex:none;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.a2a-audrow .sm{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}
.a2a-warnline{font-size:12px;margin-top:6px;color:var(--dsw-alias-state-warn-primary)}
/* 入口行通用类（无宿主 hash 前缀可继承时兜底外观；有前缀时用宿主的 panelRow 同族类） */
.a2a-panelRow{display:flex;align-items:center;gap:8px;width:100%;min-height:32px;padding:0 10px;background:none;border:none;color:inherit;cursor:pointer;font:inherit;text-align:left;border-radius:8px}
.a2a-panelRow:hover{background:var(--dsw-alias-interactive-bg-hover,var(--a2a-quote-bg))}
.a2a-panelGlyph{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:none}
.a2a-panelTitle{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}
/* ── r26 edge 语境中心面（用户裁定 2026-12-30 三项）──────────────────────
   ① edge 会话权限选择器隐藏（对外预设权限固定：只限专属工作区、无批准放行
   ——选择无意义，隐藏整个触发器；标准会话原样）。aria 前缀锚点零 hash：
   zh 宿主=「访问模式」前缀；r28 补 CLI web en 宿主=「Access mode」前缀
   （「Access mode, current: Workspace Write」，hHd-Xa/iWlSmW 族实测）。
   ② edge 新会话 hero 品牌化：宿主「探索未至之境/预览版/鱼 logo」+ 工作区/
   预设两下拉整体撤下（data-a2a-edge-hero-scope 打在 composerStack 上，结构
   后缀选择器命中宿主 hero 根与下拉行），插件注入协作 hero（标题+身份 chip+
   标语）；composerStack 轻度 accent 渐变 tint——一眼可辨与普通会话不同。
   ③ 右栏默认宽度收窄：r26 的 CSS 覆盖层已废除（r35 真机实证：宿主右栏 pane
   宽度源自 layoutInfo.rightbar 内存态而非 grid 轨，覆盖轨宽只会让 pane 盖住
   被扩宽的中区 ~115px）——现走宿主 sanctioned 写入路径 layout.panels.setRightbar
   （与分裂柄拖拽同一 store action），见 syncRightbarNarrow 注。 */
body[data-a2a-edge-ctx="1"] [aria-label^="访问模式"]{display:none}
body[data-a2a-edge-ctx="1"] [aria-label^="Access mode"]{display:none}
[data-a2a-edge-hero-scope]{background:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 6%,transparent),transparent 62%);border-radius:16px}
/* r29：edge 语境中区背景差异化（用户 16:07 反馈「背景依旧空白」——scope 级 tint
   被宿主卡片背景盖住不可感知，升到中区容器级；data-slot 结构锚点零 hash；
   6%→5% 顶点更轻，明暗两态皆由 token 混合自适配；标准语境零规则命中） */
body[data-a2a-edge-ctx="1"] [data-slot="main"]{background:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 5%,transparent),transparent 46%)}
[data-a2a-edge-hero-scope] > [class*="_root"]:has([class*="_titleGroup"]){display:none}
[data-a2a-edge-hero-scope] > [class*="_heroWorkspaceRow"]{display:none}
.a2a-edge-hero{display:flex;flex-direction:column;align-items:center;gap:4px;padding:10px 8px 2px;text-align:center}
.a2a-edge-hero-title{display:flex;align-items:center;gap:7px;font-size:16px;line-height:24px;font-weight:600;color:var(--dsw-alias-label-primary,var(--a2a-ink))}
.a2a-edge-hero-chip{font-size:10px;line-height:16px;padding:0 7px;border-radius:999px;font-weight:500;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary);white-space:nowrap}
.a2a-edge-hero-slogan{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,var(--a2a-muted,rgba(128,128,138,.9)))}
/* r26 审批 tab 空态引导行（弱化链接行）+ 队列/审批 warnline 重试小按钮 */
.a2a-golink{display:inline-flex;align-items:center;gap:4px;margin-top:4px;padding:2px 6px;font-size:12px;line-height:18px;font-family:inherit;color:var(--dsw-alias-label-tertiary,var(--a2a-muted,rgba(128,128,138,.9)));background:none;border:none;border-radius:6px;cursor:pointer}
.a2a-golink:hover{color:var(--dsw-alias-state-business-primary,var(--a2a-accent,#3b82f6));background:var(--dsw-alias-interactive-bg-hover,var(--a2a-quote-bg,rgba(128,128,138,.12)))}
.a2a-retrybtn{margin-left:8px;flex:none;padding:1px 10px;min-height:20px;font-size:12px;line-height:18px;font-family:inherit;color:var(--dsw-alias-label-secondary,var(--a2a-muted,rgba(128,128,138,.92)));background:none;border:.5px solid var(--dsw-alias-border-l3);border-radius:6px;cursor:pointer}
.a2a-retrybtn:hover{color:var(--dsw-alias-state-business-primary,var(--a2a-accent,#3b82f6));border-color:var(--dsw-alias-state-business-primary,var(--a2a-accent,#3b82f6))}
/* 旧宿主（无 dsh-client-ui-sidebar-right）兜底入口与抽屉面板（2026-12-30） */
.a2a-fallback-entry{position:fixed;left:14px;bottom:14px;z-index:9998;display:inline-flex;align-items:center;gap:6px;min-height:32px;padding:4px 12px;border:1px solid var(--dsw-alias-border-l3,#d0d4da);border-radius:10px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#111);font-size:12px;font-weight:600;cursor:pointer;box-shadow:0 4px 16px rgba(0,0,0,.18)}
.a2a-fallback-entry .a2a-badge,.a2a-fallback-toggle .a2a-badge{margin-left:4px}
.a2a-fallback-toggle{position:fixed;right:14px;bottom:14px;z-index:9998;display:inline-flex;align-items:center;gap:6px;min-height:32px;padding:4px 12px;border:1px solid var(--dsw-alias-border-l3,#d0d4da);border-radius:10px;background:var(--dsw-alias-button-info-fill,var(--dsw-alias-state-business-primary,#2f6fed));color:var(--dsw-alias-label-primary-inverted,#fff);font-size:12px;font-weight:600;cursor:pointer;box-shadow:0 4px 16px rgba(0,0,0,.18)}
.a2a-fallback{position:fixed;top:12px;right:12px;bottom:12px;width:min(400px,calc(100vw - 24px));display:none;flex-direction:column;overflow:hidden;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#111);border:1px solid var(--dsw-alias-border-l3,#d0d4da);border-radius:12px;z-index:9997;box-shadow:0 8px 32px rgba(0,0,0,.28)}
.a2a-fallback[data-open="1"]{display:flex}
.a2a-fallback-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l3,#d0d4da);flex:none}
.a2a-fallback-title{font-size:14px;font-weight:700;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.a2a-fallback-tabs{margin:8px 10px 0}
.a2a-fallback-body{flex:1;min-height:0;overflow:auto;padding:10px 12px}
.a2a-fb-view{display:flex;flex-direction:column;gap:2px}
.a2a-fb-resnav{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px}
.a2a-fb-resentry[data-active="1"]{border-color:var(--dsw-alias-state-business-primary,#2f6fed);color:var(--dsw-alias-state-business-primary,#2f6fed);font-weight:600}
`;

		// ── state helpers ────────────────────────────────────────────────────
		const h = React.createElement;
		function badge(text, style) {
			return h('span', {
				style: {
					display: 'inline-block', padding: '1px 8px', borderRadius: 10,
					fontSize: 12, lineHeight: '18px', background: style.bg, color: style.fg,
				},
			}, text);
		}

		// 0.2.21 可读性核：本地时区格式（与会话时间线/宿主 <time> 一致）。
		// 旧实现直接切 ISO 串 = UTC 时刻上屏（审计历史 12:35 vs 会话 13:35 差 8h）。
		// 非法值原样切串兜底（不显示 Invalid Date）；输出形状保持 YYYY-MM-DD HH:MM:SS
		// （既有 slice(5,16) 消费方零改动）。
		function fmtTime(ts) {
			if (!ts) return '—';
			const s = String(ts);
			const d = new Date(s);
			if (Number.isNaN(d.getTime())) return s.replace('T', ' ').slice(0, 19);
			const p2 = (n) => String(n).padStart(2, '0');
			return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
		}

		// 展示名（2026-12-22 名字纪律：联系人不得一律显示「对端智能体」，裸 id
		// 也不上屏）：displayName（沙箱系统/registry 下发，插件只消费不自报）→
		// registry 代号（c.name）→ 可读模板名 → 「agent-<沙箱尾6>」。内部 id
		// （沙箱尾码 / 引擎模板 id）不上标题行。昵称截断至 20 字符防卡片撑爆。
		// 纯显示层：缺字段时逐级回退，不触碰目录/寻址/消息逻辑。
		// D4: 我方侧显示名（config displayName，缺省 '对外智能体'）——uiConfig RPC
		// 启动拉取落到 OUR.label；此前渲染一律用缺省值。
		const OUR = { label: '对外智能体', edgeWorkspaceId: null };
		function displayTitle(c) {
			const nick = c?.displayName ? String(c.displayName).trim().slice(0, 20) : '';
			if (nick) return nick;
			const name = c?.name ? String(c.name).trim().slice(0, 20) : '';
			if (name) return name;
			const tpl = (typeof c?.template === 'string' && c.template.trim()) ? c.template.trim() : '';
			// 16+ 连续字母数字无分隔符 = 引擎模板 id（ULID 形态），不是可读名
			if (tpl && !/^[0-9a-z]{16,}$/i.test(tpl)) return tpl.slice(0, 20);
			const id = String(c?.deviceId ?? '').trim();
			if (id) return 'agent-' + id.slice(-6);
			return '对端智能体';
		}

		function toMs(ts) {
			return Date.parse(String(ts ?? '').replace(' ', 'T'));
		}

		// r34-F8：头像字母清洗——只收可读字符（字母/数字/汉字），首字异常字形
		// （实拍「Э」）回退次字；全异常回退「?」。数字开头取尾号数字更可读。
		function avatarChar(name) {
			const s = String(name ?? '').trim();
			if (!s) return '?';
			const m = s.match(/[0-9A-Za-z\u4e00-\u9fff]/g);
			if (!m || !m.length) return '?';
			return (/^[0-9]/.test(m[0]) ? m[0] : m[0].toUpperCase());
		}

		function isRecent(lastActivity, windowMs = 5 * 60 * 1000) {
			const t = toMs(lastActivity);
			return Number.isFinite(t) && (Date.now() - t) < windowMs;
		}

		// Envelope body renderer (structured-output display ruling 2026-12-12):
		// fenced ``` blocks stay <pre>; plain segments get structured rendering —
		// whole-segment JSON pretty-printed, markdown headings/tables/lists,
		// consecutive key:value lines as label cards. EVERYTHING renders through
		// React text children (auto-escaped) — no innerHTML anywhere.
		function mdInline(text, keyBase) {
			const out = []; let rest = String(text); let k = 0;
			const re = /`([^`]+)`|\*\*([^*]+)\*\*/;
			while (rest) {
				const m = re.exec(rest);
				if (!m) { out.push(rest); break; }
				if (m.index > 0) out.push(rest.slice(0, m.index));
				if (m[1] !== undefined) out.push(h('code', { key: keyBase + 'c' + k, className: 'a2a-inline' }, m[1]));
				else out.push(h('strong', { key: keyBase + 'b' + k }, m[2]));
				k += 1;
				rest = rest.slice(m.index + m[0].length);
			}
			return out;
		}
		function renderRich(seg, keyBase) {
			const t = String(seg ?? '').replace(/^\n+|\n+$/g, '');
			if (!t) return null;
			// whole-segment JSON (object/array): pretty-print in a tinted card
			if (/^[\[{]/.test(t.trim())) {
				try {
					const j = JSON.parse(t);
					return h('div', { key: keyBase + 'json', className: 'a2a-code' }, h('pre', null, JSON.stringify(j, null, 2)));
				} catch { /* not JSON — markdown path below */ }
			}
			const lines = t.split('\n');
			const out = [];
			let kv = []; // buffered key:value rows → one card
			const flushKv = (key) => {
				if (!kv.length) return;
				if (kv.length >= 2) {
					out.push(h('div', { key, className: 'a2a-kv' },
						kv.map(([kk, vv], j) => h('div', { key: 'r' + j, className: 'a2a-kv-row' },
							h('span', { className: 'a2a-kv-key' }, kk),
							h('span', { className: 'a2a-kv-val' }, vv)))));
				} else {
					const [kk, vv] = kv[0];
					out.push(h('div', { key }, kk + '：' + vv));
				}
				kv = [];
			};
			for (let i = 0; i < lines.length; i += 1) {
				const line = lines[i];
				const s = line.trim();
				if (!s) { flushKv(keyBase + 'kv' + out.length); continue; }
				// markdown table: |a|b| rows with a --- separator second line
				if (s.startsWith('|') && i + 1 < lines.length && /^\|?[\s:|-]+\|?$/.test(lines[i + 1].trim()) && lines[i + 1].includes('-')) {
					flushKv(keyBase + 'kv' + out.length);
					const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((x) => x.trim());
					const header = cells(s);
					const rows = [];
					let j = i + 2;
					while (j < lines.length && lines[j].trim().startsWith('|')) { rows.push(cells(lines[j])); j += 1; }
					i = j - 1;
					out.push(h('table', { key: 'tb' + out.length, className: 'a2a-table' },
						h('tr', null, header.map((c, cx) => h('th', { key: cx }, c))),
						rows.map((r, rx) => h('tr', { key: rx }, r.map((c, cx) => h('td', { key: cx }, mdInline(c, 't' + rx + cx)))))),
					);
					continue;
				}
				// headings
				const hm = /^(#{1,4})\s+(.*)$/.exec(s);
				if (hm) {
					flushKv(keyBase + 'kv' + out.length);
					const lvl = hm[1].length;
					out.push(h('div', { key: 'h' + out.length, style: { fontWeight: 700, fontSize: lvl <= 2 ? 14.5 : 13.5, margin: lvl <= 2 ? '8px 0 3px' : '6px 0 2px' } }, mdInline(hm[2], 'h' + out.length)));
					continue;
				}
				// list items (- / * / • / 1. )
				const lm = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/.exec(line);
				if (lm) {
					flushKv(keyBase + 'kv' + out.length);
					const indent = Math.floor(lm[1].replace(/\t/g, '  ').length / 2) * 16;
					out.push(h('div', { key: 'li' + out.length, style: { display: 'flex', gap: 6, padding: '1px 0', paddingLeft: indent } },
						h('span', { style: { color: 'var(--a2a-muted)', flexShrink: 0 } }, lm[2] === '-' || lm[2] === '*' || lm[2] === '•' ? '·' : lm[2]),
						h('span', { style: { wordBreak: 'break-word' } }, mdInline(lm[3], 'l' + out.length))));
					continue;
				}
				// key:value candidate rows — a CARD only when ≥2 consecutive matches
				// (a lone "X：Y" line is ordinary prose with a colon, not structure)
				const km = /^([^：:]{1,24})[：:]\s*(.{1,120})$/.exec(s);
				if (km && !s.startsWith('|')) { kv.push([km[1], km[2]]); continue; }
				flushKv(keyBase + 'kv' + out.length);
				out.push(h('div', { key: 'p' + out.length, style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, mdInline(line, 'p' + out.length)));
			}
			flushKv(keyBase + 'kv' + out.length);
			return out;
		}
		function renderBody(body) {
			const parts = String(body ?? '').split('```');
			return parts.map((part, i) => {
				if (i % 2 === 1) {
					const stripped = part.replace(/^[A-Za-z0-9_-]*\r?\n/, '').replace(/\n$/, '');
					return h('div', { key: i, className: 'a2a-code' }, h('pre', null, stripped));
				}
				return renderRich(part, 's' + i);
			});
		}

		// ── attachment cards (§13.14, 2026-12-12): name/size/sha8 metadata card
		// inside the bubble; title tooltip carries the full source path + SHA
		function renderAttachments(m) {
			const atts = Array.isArray(m?.attachments) ? m.attachments : [];
			if (!atts.length) return null;
			const fmtSize = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + 'MB' : Math.max(1, Math.round(n / 1024)) + 'KB');
			return h('div', { className: 'a2a-files' }, atts.map((a, i) => h('div', {
				key: i, className: 'a2a-file',
				title: String(a?.path ?? '') + '  ·  sha256 ' + String(a?.sha ?? ''),
			},
				h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true, className: 'a2a-file-ic' },
					h('path', { d: 'M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7A1.5 1.5 0 0 0 13 12.5V5.5L9.5 2Z', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round' }),
					h('path', { d: 'M9.5 2v3.5H13', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round' })),
				h('div', { className: 'a2a-file-txt' },
					h('div', { className: 'a2a-file-name' }, String(a?.name ?? 'file')),
					h('div', { className: 'a2a-file-meta' }, fmtSize(Number(a?.size ?? 0)) + ' · sha ' + String(a?.sha ?? '').slice(0, 8))),
			)));
		}

		// R2 方向对计算 (P2 of 002-2): 协作时间线每封显式渲染 from → to + 可见范围。
		// to 侧=我方（toDeviceId===selfDeviceId）显示我方侧显示名（D4 OUR.label），
		// 否则用联系人展示名
		// （displayTitle 回退链）；可见范围固定文案「对 <to侧> 可见」（design 4.2 a）。
		function dirPairOf(m, selfDeviceId, contactTitle) {
			const toIsSelf = m?.toDeviceId && selfDeviceId && String(m.toDeviceId) === String(selfDeviceId)
			const fromIsSelf = m?.fromDeviceId && selfDeviceId && String(m.fromDeviceId) === String(selfDeviceId)
			// D4: 我方侧（from/to 任一为本侧沙箱）一律显示 config displayName——
			// 信封携带的 from=selfName 字面量只用于对端缺省，不做我方侧显示。
			const from = fromIsSelf ? OUR.label : String(m?.from ?? '对端')
			const to = toIsSelf ? OUR.label : String(contactTitle || '对端')
			return { from, to }
		}

		// ── chat bubble（Rev.2.5k 打回重做：native 几何逐项对齐——本侧=右气泡
		// specific-bubble/radius-xl/pad10-16，对端=左镜像气泡 interactive-bg-hover，
		// max-width=min(748px*.702,82%)，左右交替；meta（方向/送达态/时间）=气泡
		// 下方小字随气泡侧对齐；禁全宽行/邮件版式回潮。收割件 part-composer-bubble.md）──
		function Bubble({ m, delivery, dir }) {
			const sent = m.box === 'SENT';
			const chip = delivery === 'read'
				? '已读'
				: delivery === 'delivered' ? '已送达'
					: delivery === 'unknown' ? '不可达' : null;
			const metaBits = [];
			if (dir) metaBits.push(String(dir.from) + ' → ' + String(dir.to));
			if (chip) metaBits.push(chip);
			metaBits.push(fmtTime(m.ts));
			return h('div', {
				id: 'a2a-msg-' + m.id,
				className: 'a2a-mrow ' + (sent ? 'a2a-mrow-self' : 'a2a-mrow-peer'),
			},
				h('div', { className: 'a2a-stack' },
					h('div', { className: 'a2a-bubble' + (sent ? '' : ' a2a-bubble-peer') },
						h('div', { className: 'a2a-body' }, ...renderBody(m.body)),
						renderAttachments(m),
					),
					h('div', { className: 'a2a-meta', 'data-a2a-meta': '' }, metaBits.join(' · ')),
				),
			);
		}

		// ── 联系人线程 composer（Rev.2.5k：原生 uV2eYG 全链结构照搬——模型行/
		// 输入区/底行、＋钮与发送钮真 SVG（live 收割件 part-composer-bubble.md），
		// 样式消费原生 class + 少量 textarea 复位；布局、小组件、下拉菜单位置
		// 零移动。模型触发器=原生同款视觉（本期内不接下拉交互，登记回执）。──
		const CP_GLYPHS = {
			whale: '<svg width="16" height="16" class="_7KE1Ra_triggerIcon" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" stroke-width="1"><path d="M7.8667 0.349609C8.96906 0.349634 10.0601 0.481272 11.0317 0.735352C11.9973 0.987845 12.8453 1.362 13.4644 1.84766C14.0744 2.32629 14.507 2.95539 14.5161 3.69336H14.5171V8.53516C14.0843 8.32076 13.6108 8.17679 13.1108 8.11816C13.1831 7.96848 13.2162 7.82856 13.2163 7.70312V5.76758C12.6269 6.16618 11.8739 6.47995 11.0317 6.7002C10.0602 6.95423 8.96896 7.08494 7.8667 7.08496C6.76461 7.08493 5.67411 6.95415 4.70264 6.7002C3.85994 6.48006 3.10694 6.1662 2.51709 5.76758V7.70312L2.521 7.78418C2.56374 8.19554 2.93361 8.74414 3.91357 9.23145C4.9281 9.73585 6.35004 10.0371 7.8667 10.0371C8.26373 10.0371 8.6543 10.0141 9.03271 9.97461C8.75596 10.3799 8.54664 10.8349 8.42041 11.3232C8.23666 11.3313 8.0518 11.3369 7.8667 11.3369C6.20108 11.3369 4.57025 11.01 3.33447 10.3955C3.04163 10.2499 2.76658 10.0836 2.51709 9.90039V11.6738C2.51728 12.1379 2.88589 12.7556 3.92236 13.292C4.93457 13.8157 6.35342 14.1289 7.8667 14.1289C8.12318 14.1289 8.37694 14.1161 8.62646 14.0986C8.82021 14.5535 9.08999 14.9682 9.41943 15.3271C8.91285 15.3934 8.39149 15.4287 7.8667 15.4287C6.19761 15.4287 4.56379 15.0869 3.32568 14.4463C2.11244 13.8185 1.21649 12.8562 1.21631 11.6738V3.76367C1.21595 3.74853 1.21438 3.733 1.21436 3.71777C1.21436 2.96917 1.65103 2.33053 2.26807 1.84668C2.88747 1.36112 3.73675 0.987685 4.70264 0.735352C5.67413 0.481376 6.76457 0.349636 7.8667 0.349609ZM7.8667 1.65039C6.86269 1.65042 5.88326 1.77028 5.03076 1.99316C4.17183 2.2176 3.50421 2.52956 3.06982 2.87012C2.65043 3.19909 2.52622 3.48898 2.51709 3.69336V3.74414C2.52719 3.94845 2.65185 4.23772 3.06982 4.56543C3.50425 4.90601 4.17172 5.21795 5.03076 5.44238C5.88326 5.66527 6.8627 5.78513 7.8667 5.78516C8.8707 5.78513 9.85015 5.66525 10.7026 5.44238C11.5611 5.21787 12.2286 4.9049 12.6626 4.56445C13.0982 4.22252 13.2163 3.9231 13.2163 3.71777L13.2104 3.63574C13.1818 3.43623 13.044 3.16941 12.6626 2.87012C12.2286 2.52957 11.5614 2.21773 10.7026 1.99316C9.85009 1.77025 8.8708 1.65041 7.8667 1.65039Z" fill="currentColor"></path><path d="M12.8936 10.0361L13.2061 10.5566C13.2296 10.5959 13.2651 10.6562 13.3027 10.707C13.3469 10.7666 13.4148 10.8431 13.5195 10.9023C13.6244 10.9617 13.725 10.9801 13.7988 10.9873C13.8619 10.9934 13.9318 10.9932 13.9775 10.9932H14.6162L14.8896 11.4502L14.5947 11.9443C14.5698 11.9859 14.5312 12.0483 14.5029 12.1084C14.4781 12.1611 14.4514 12.2312 14.4395 12.3164L14.4326 12.4072L14.4395 12.4971C14.4514 12.5825 14.4781 12.6532 14.5029 12.7061C14.5312 12.7661 14.5689 12.8287 14.5938 12.8701L14.8896 13.3633L14.6162 13.8213H13.9775C13.9318 13.8213 13.8619 13.821 13.7988 13.8271C13.7433 13.8326 13.6728 13.8442 13.5967 13.875L13.5195 13.9121C13.4148 13.9714 13.3469 14.0478 13.3027 14.1074C13.265 14.1583 13.2296 14.2186 13.2061 14.2578L12.8936 14.7783H12.3115L11.999 14.2578C11.9755 14.2186 11.9401 14.1583 11.9023 14.1074C11.8693 14.0628 11.823 14.0083 11.7578 13.959L11.6855 13.9121L11.6074 13.875C11.5316 13.8445 11.4615 13.8325 11.4062 13.8271C11.3432 13.821 11.2733 13.8213 11.2275 13.8213H10.5889L10.3135 13.3633L10.6104 12.8701C10.6352 12.8287 10.6739 12.7661 10.7021 12.7061C10.7352 12.6357 10.7724 12.534 10.7725 12.4072C10.7724 12.2804 10.7352 12.1788 10.7021 12.1084C10.6739 12.0483 10.6353 11.9859 10.6104 11.9443L10.3135 11.4502L10.5889 10.9932H11.2275C11.2733 10.9932 11.3432 10.9934 11.4062 10.9873C11.4801 10.9801 11.5808 10.9616 11.6855 10.9023C11.7903 10.843 11.8582 10.7666 11.9023 10.707C11.94 10.6562 11.9755 10.5959 11.999 10.5566L12.3115 10.0361H12.8936Z" stroke="currentColor" stroke-miterlimit="10"></path></svg>',
			send: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z" fill="currentColor"></path></svg>',
			plus: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" stroke-width="1.3"><path d="M8 2V14" stroke="currentColor"></path><path d="M2 8H14" stroke="currentColor"></path></svg>',
			chevron: '<svg width="14" height="14" class="_7KE1Ra_chevron" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" stroke-width="1"><path d="M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6" stroke="currentColor"></path></svg>',
		};
		function ThreadComposer({ call, deviceId, threadKey, draft, setDraft, sending, sendErr, sendDraft }) {
			const disabled = !String(draft).trim() || sending;
			return h('div', { className: 'a2a-scope a2a-composer', 'data-a2a-composer': '' },
				h('div', { className: 'uV2eYG_root' },
					h('div', { className: 'uV2eYG_card', 'data-composer-card': 'true' },
						h('div', { className: 'uV2eYG_scroll' },
							h('div', { className: 'uV2eYG_grow' },
								h('textarea', {
									className: 'uV2eYG_input a2a-cpinput',
									'data-a2a-cp-input': '',
									placeholder: '发消息或创建任务, / 调用指令, @ 文件或对话',
									'aria-label': '发消息或创建任务, / 调用指令, @ 文件或对话',
									rows: 1,
									value: draft,
									onChange: (e) => setDraft(e.target.value),
									onKeyDown: (e) => {
									// 输入法组合态（isComposing）Enter 是确认候选词，不发送
									if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendDraft(); return; }
									// 输入态 Esc：第一按=退出输入焦点（原生输入框惯例），焦点
									// 离开输入框后的下一按才命中文档级「清除选中」监听。
									if (e.key === 'Escape' && !e.isComposing) { e.currentTarget.blur(); }
								},
								}),
							),
						),
						h('div', { className: 'uV2eYG_row' },
							h('div', { className: 'uV2eYG_tools' },
								h('button', { className: 'uV2eYG_add', type: 'button', 'aria-label': '添加文件或调用指令', title: '随 P3 交付（附件随信封收发）', onClick: () => { /* 附件通道随 P3 */ } },
									h('span', { style: { display: 'contents' }, dangerouslySetInnerHTML: { __html: CP_GLYPHS.plus } })),
								h('div', { className: 'uV2eYG_modes' }),
							),
							h('div', { className: 'uV2eYG_trailing' },
								h('div', { className: 'uV2eYG_standardControls' },
									h('div', { className: '_7KE1Ra_root', 'data-a2a-cp-model': '' },
										h('button', { className: '_7KE1Ra_trigger', type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', title: '承办方模型 · 由对外智能体决定', onClick: () => { /* 模型选择由承办方 对外智能体侧决定（契约阶段定交互） */ } },
											h('span', { style: { display: 'contents' }, dangerouslySetInnerHTML: { __html: CP_GLYPHS.whale } }),
											h('span', { className: '_7KE1Ra_triggerLabel' },
												h('span', { className: '_1C9Wka_label' },
													h('span', null, '承办方模型'),
													h('span', { className: '_tag_brmue_4', 'data-tone': 'info' }, 'A2A'),
												),
											),
											h('span', { style: { display: 'contents' }, dangerouslySetInnerHTML: { __html: CP_GLYPHS.chevron } }),
										),
									),
									h('button', {
										className: 'uV2eYG_primary', type: 'button', 'aria-label': '发送消息',
										'data-a2a-cp-send': '', disabled, title: 'Enter 发送',
										onClick: sendDraft,
									}, h('span', { style: { display: 'contents' }, dangerouslySetInnerHTML: { __html: CP_GLYPHS.send } })),
								),
							),
						),
					),
				),
				sendErr ? h('div', { className: 'a2a-cperr', 'data-a2a-cp-error': '' }, '发送失败：' + sendErr) : null,
			);
		}

		// ── 线程首信发送（P0-5）：抽取纯异步步骤，供新会话中区 composer 与单测
		// 共用同一调用路径——Enter/发送钮 → threadSend（deviceId, threadKey,
		// body, displayName, profileId）。空体不发；失败原样返回 error（禁静默降级）。
		// profileId=当前视图所属对外身份（联系窗/工作台 contact 行 ownerProfileId；
		// 缺省 null → 服务端按线程归属/默认 profile，0.2.25 兼容）。
		async function sendThreadMessage(call, { deviceId, threadKey, displayName, body, profileId, onSent }) {
			const text = String(body ?? '').trim();
			if (!text || !deviceId) return { ok: false, error: '消息不能为空' };
			try {
				const r = await call('threadSend', deviceId, String(threadKey ?? ''), text, displayName ?? null, (typeof profileId === 'string' && profileId.trim()) ? profileId.trim() : null);
				if (typeof onSent === 'function') { try { onSent(r); } catch { /* degrade */ } }
				return { ok: true, result: r };
			} catch (e) {
				uiLog('error', 'ui_thread_send_failed', { threadId: String(threadKey ?? '') || undefined, deviceId: String(deviceId ?? ''), error: uiErrMsg(e), note: 'threadSend' });
				return { ok: false, error: String(e?.message ?? e) };
			}
		}

		// 新会话中区布局（纯展示，可直调单测）：对话流+composer 只在中区（Rev.2.14）。
		// 注意：右栏联系人三 tab 仍只读（产物/审批/审计），不回归气泡流。
		function ThreadDraftLayout({ call, deviceId, threadKey, displayName, subject, selfDeviceId, threadErr, messages, draft, setDraft, sending, sendErr, sendDraft }) {
			const title = displayName ?? (deviceId ? 'agent-' + String(deviceId).slice(-6) : '');
			const list = Array.isArray(messages) ? messages : [];
			return h('div', { className: 'a2a-scope', 'data-a2a-draft-layout': '', style: { display: 'flex', flexDirection: 'column', height: '100%' } },
				h('div', { className: 'a2a-tv-head' },
					h('span', { className: 'a2a-tv-title', 'data-a2a-center-title': '' }, '新对话 · ' + title + (subject ? ' · ' + String(subject).slice(0, 40) : '')),
					h('span', { className: 'a2a-tv-hint' }, 'Esc 返回'),
				),
				h('div', { className: 'a2a-tv-body', 'data-a2a-new-thread-stream': '' },
					threadErr ? h('div', { className: 'a2a-tv-empty' }, '消息读取失败：' + threadErr) : null,
					list.length === 0 ? h('div', { className: 'a2a-tv-empty' }, '输入第一条消息，Enter 发送给 ' + title + '。') : null,
					...list.map((m, i) => h(Bubble, {
						key: String(m?.id ?? i),
						m,
						dir: dirPairOf(m, selfDeviceId ?? null, title),
						delivery: null,
					})),
				),
				h(ThreadComposer, { call, deviceId, threadKey, draft, setDraft, sending, sendErr, sendDraft }),
			);
		}

		// 新会话中区宿主（hooks 容器）：状态=草稿/发送中/错误 + 已落账线程消息。
		function ThreadDraftView({ call }) {
			const deviceId = THREAD.deviceId;
			const threadKey = THREAD.threadKey;
			const displayName = THREAD.displayName;
			const subject = THREAD.subject;
			const [draft, setDraft] = React.useState('');
			const [sending, setSending] = React.useState(false);
			const [sendErr, setSendErr] = React.useState(null);
			const [thread, setThread] = React.useState(null);
			const [threadErr, setThreadErr] = React.useState(null);
			const refresh = React.useCallback(() => {
				if (!deviceId || !call) return;
				call('thread', deviceId)
					.then((t) => { setThread(t); setThreadErr(null); })
					.catch((e) => setThreadErr(String(e?.message ?? e)));
			}, [deviceId, call]);
			React.useEffect(() => {
				refresh();
				return startPollLoop({ intervalMs: 30000, fn: async () => { refresh(); } });
			}, [refresh]);
			const allMessages = (thread?.messages ?? []).slice()
				.sort((a, b) => String(a.ts ?? '').localeCompare(String(b.ts ?? '')));
			const messages = threadKey
				? allMessages.filter((m) => (typeof m.threadId === 'string' && m.threadId ? m.threadId : String(m.id ?? '')) === threadKey)
				: [];
			const sendDraft = React.useCallback(async () => {
				if (sending) return;
				const text = String(draft).trim();
				if (!text || !deviceId) return;
				setSending(true);
				setSendErr(null);
				const r = await sendThreadMessage(call, {
					deviceId, threadKey, displayName, body: text,
					onSent: () => { setDraft(''); refresh(); try { sbRefresh(); } catch { /* degrade */ } },
				});
				if (!r.ok) setSendErr(r.error);
				setSending(false);
			}, [draft, sending, deviceId, threadKey, displayName, call, refresh]);
			return h(ThreadDraftLayout, {
				call, deviceId, threadKey, displayName, subject,
				selfDeviceId: thread?.selfDeviceId ?? null,
				threadErr, messages, draft, setDraft, sending, sendErr, sendDraft,
			});
		}



		const LIVE = { unread: null, prevTotal: null, subs: new Set(), stopLive: null, stopQueue: null, stopApprovals: null, queue: null, queueSig: null, queueError: null, approvals: null, approvalsSig: null, approvalsError: null };
		// 审批面轮询 (P1 of 002-2): 5s 轻轮询 approvalList——置顶条目徽标（待办数）
		// 与工作台待办块的唯一数据通道，面板关着也保持活跃（与未读徽标同机制）。
		function liveSubscribe(fn) {
			LIVE.subs.add(fn);
			return () => LIVE.subs.delete(fn);
		}
		function liveEmit(ev) { for (const fn of LIVE.subs) { try { fn(LIVE.unread, ev) } catch { /* subscriber errors never break the loop */ } } }
		// ── 选中态 store（Rev.2.5e 语境纯函数的数据面；Rev.3 净室重建）──────────
		// THREAD = 当前选中的联系人会话（null = 无选中，中区=原生本体零触碰）。
		// 真件 glyph（live-glyphs.json 原文，native-ui-harvest §1/树行）。
		const GLYPHS = {
			accountDots: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" stroke-width="1.3"><path d="M3 9C3.55228 9 4 8.55228 4 8C4 7.44772 3.55228 7 3 7C2.44772 7 2 7.44772 2 8C2 8.55228 2.44772 9 3 9Z" fill="currentColor"></path><path d="M8 9C8.55228 9 9 8.55228 9 8C9 7.44772 8.55228 7 8 7C7.44772 7 7 7.44772 7 8C7 8.55228 7.44772 9 8 9Z" fill="currentColor"></path><path d="M13 9C13.5523 9 14 8.55228 14 8C14 7.44772 13.5523 7 13 7C12.4477 7 12 7.44772 12 8C12 8.55228 12.4477 9 13 9Z" fill="currentColor"></path></svg>',
			folder: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" stroke-width="1"><path d="M1.50439 3.11059C1.50439 2.55831 1.95211 2.1106 2.50439 2.1106H5.43389C5.67773 2.1106 5.91318 2.19969 6.09593 2.36113L7.71649 3.79265C7.89924 3.95409 8.1347 4.04319 8.3785 4.04319H13.4958C14.0481 4.04319 14.4958 4.4909 14.4958 5.04319V12.8894C14.4958 13.4417 14.0481 13.8894 13.4958 13.8894H2.50439C1.95211 13.8894 1.50439 13.4417 1.50439 12.8894V4.04319V3.11059Z" stroke="currentColor"></path><path d="M3.63501 7.66614H12.3647" stroke="currentColor"></path></svg>',
			arrow: '<svg width="14" height="14" class="YDXeBa_arrow" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" stroke-width="1"><path d="M5.5 4.5C5.5 4.40714 5.52586 4.31612 5.57467 4.23713C5.62349 4.15815 5.69334 4.09431 5.77639 4.05279C5.85945 4.01126 5.95242 3.99368 6.0449 4.00202C6.13738 4.01036 6.22572 4.04429 6.3 4.1L10.967 7.6C11.0291 7.64657 11.0795 7.70697 11.1142 7.77639C11.1489 7.84582 11.167 7.92238 11.167 8C11.167 8.07762 11.1489 8.15418 11.1142 8.22361C11.0795 8.29303 11.0291 8.35343 10.967 8.4L6.3 11.9C6.22572 11.9557 6.13738 11.9896 6.0449 11.998C5.95242 12.0063 5.85945 11.9887 5.77639 11.9472C5.69334 11.9057 5.62349 11.8419 5.57467 11.7629C5.52586 11.6839 5.5 11.5929 5.5 11.5V4.5Z" fill="currentColor"></path></svg>',
			// SB-8（r25）：资源中心入口 glyph（网格四点面=资源/中心语义；SB-4 纪律：
			// shape 级显式 stroke currentColor + fill=none，防宿主 svg fill 覆盖翻色块）。
			resource: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" stroke="currentColor" stroke-width="1.3"><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" stroke="currentColor" fill="none"></rect><rect x="9" y="2.5" width="4.5" height="4.5" rx="1" stroke="currentColor" fill="none"></rect><rect x="2.5" y="9" width="4.5" height="4.5" rx="1" stroke="currentColor" fill="none"></rect><rect x="9" y="9" width="4.5" height="4.5" rx="1" stroke="currentColor" fill="none"></rect></svg>',
			// r35 轻微项2：收起态 tab 图标（SB-4 纪律：stroke currentColor + fill none）。
			person: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" stroke="currentColor" stroke-width="1.3"><circle cx="8" cy="5.2" r="2.6" stroke="currentColor" fill="none"></circle><path d="M2.8 13.4a5.2 5.2 0 0 1 10.4 0" stroke="currentColor" fill="none" stroke-linecap="round"></path></svg>',
			contacts: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" stroke="currentColor" stroke-width="1.3"><circle cx="5.4" cy="5.6" r="2.1" stroke="currentColor" fill="none"></circle><circle cx="10.9" cy="6.6" r="1.6" stroke="currentColor" fill="none"></circle><path d="M1.8 12.6a3.7 3.7 0 0 1 7.2-1.2" stroke="currentColor" fill="none" stroke-linecap="round"></path><path d="M9.9 12.6a3 3 0 0 1 4.4-2.3" stroke="currentColor" fill="none" stroke-linecap="round"></path></svg>',
		};
		const THREAD = { deviceId: null, threadKey: null, displayName: null, subject: null, newThread: false, lastDirectBody: null };
		// 新会话中区 composer 宿主（P0-5）：THREAD.newThread=true 时挂载在主列矩形上。
		// 仅此语境使用覆盖层（已绑定线程仍走宿主原生会话 openSession），零平行状态机。
		let TD_HOST = null;
		let TD_ROOT = null;
		let TD_ESC = null;
		let TD_TITLE_OBS = null;
		let TD_TITLE = null;
		let TD_START_SID = null; // 发起新会话时的真实当前会话（退出判据：选中真的变了）
		let TD_RO = null;
		let TD_CALL = null;
		function mainColRect() {
			try {
				const mainSlot = document.querySelector('[data-slot="main"]');
				const col = mainSlot?.parentElement;
				if (!col) return null;
				const r = col.getBoundingClientRect?.();
				if (!r || r.width < 120 || r.height < 120) return null;
				return r;
			} catch { return null; }
		}
		function tdPlace() {
			if (!TD_HOST) return;
			const r = mainColRect();
			if (!r) { try { TD_HOST.style.display = 'none'; } catch { /* degrade */ } return; }
			try { TD_HOST.style.display = ''; } catch { /* degrade */ }
			TD_HOST.style.top = Math.round(r.top) + 'px';
			TD_HOST.style.left = Math.round(r.left) + 'px';
			TD_HOST.style.width = Math.round(r.width) + 'px';
			TD_HOST.style.height = Math.round(r.height) + 'px';
		}
		function threadDraftVisibility() {
			if (!TD_HOST) return;
			const show = SB.tab === 'agent' && THREAD.deviceId && THREAD.threadKey && THREAD.newThread;
			try { TD_HOST.setAttribute('data-open', show ? '1' : '0'); } catch { /* degrade */ }
			if (show) tdPlace();
		}
		// P2 #13：挂载越界防线——只在「真实会话选中/发起语境」真的变了才退，
		// 纯标题刷新（boot 补标题/路由重绘）不再打断输入。
		function threadDraftGuard() {
			if (!TD_HOST || !THREAD.newThread) return;
			const stillLaunch = SB.tab === 'agent' && THREAD.deviceId && THREAD.threadKey;
			if (!stillLaunch) { threadClear(); return; }
			const curSid = currentSessionIdNow();
			if (curSid === TD_START_SID) return;
			threadClear();
		}
		function unmountThreadDraft() {
			if (TD_ESC) { try { document.removeEventListener('keydown', TD_ESC); } catch { /* already gone */ } TD_ESC = null; }
			if (TD_TITLE_OBS) { try { TD_TITLE_OBS.disconnect(); } catch { /* already gone */ } TD_TITLE_OBS = null; }
			TD_TITLE = null;
			TD_START_SID = null;
			if (TD_RO) { try { TD_RO.disconnect(); } catch { /* already gone */ } TD_RO = null; }
			try { window.removeEventListener('resize', tdPlace); } catch { /* degrade */ }
			if (TD_ROOT) { try { TD_ROOT.unmount?.(); } catch { /* already gone */ } TD_ROOT = null; }
			if (TD_HOST) { try { TD_HOST.remove(); } catch { /* already gone */ } TD_HOST = null; }
			TD_CALL = null;
		}
		function mountThreadDraft() {
			unmountThreadDraft();
			try {
				if (typeof document?.createElement !== 'function' || !document.body) return;
				const r = mainColRect();
				if (!r) {
					uiLog('warn', 'ui_draft_mount_skipped', { sid: currentSessionIdNow() || undefined, threadId: THREAD.threadKey || undefined, deviceId: THREAD.deviceId ? String(THREAD.deviceId) : undefined, tab: SB.tab, note: 'main column not measurable' });
					toastEdge('会话窗口尚未就绪——请稍后重试发起新会话。');
					return;
				}
				TD_CALL = SB.call;
				TD_HOST = sbEl('div', 'a2a-scope a2a-tv');
				TD_HOST.setAttribute('data-a2a-center-view', '');
				TD_HOST.setAttribute('data-a2a-new-thread-view', '');
				TD_HOST.setAttribute('data-open', SB.tab === 'agent' ? '1' : '0');
				tdPlace();
				document.body.appendChild(TD_HOST);
				try {
					TD_ROOT = ReactDOMClient.createRoot(TD_HOST);
					TD_ROOT.render(h(ThreadDraftView, { call: TD_CALL }));
				} catch (e) { uiLog('error', 'ui_draft_mount_failed', { sid: currentSessionIdNow() || undefined, threadId: THREAD.threadKey || undefined, deviceId: THREAD.deviceId ? String(THREAD.deviceId) : undefined, tab: SB.tab, error: uiErrMsg(e) }); }
				try {
					TD_RO = new ResizeObserver(() => tdPlace());
					const mainSlot = document.querySelector('[data-slot="main"]');
					if (mainSlot?.parentElement) TD_RO.observe(mainSlot.parentElement);
				} catch { /* resize fallback below */ }
				try { window.addEventListener('resize', tdPlace); } catch { /* degrade */ }
				TD_ESC = (e) => {
					if (e.key !== 'Escape' || e.isComposing) return;
					const tag = String(e.target?.tagName ?? '').toLowerCase();
					if (tag === 'input' || tag === 'textarea' || e.target?.isContentEditable) return; // 输入态 Esc 不抢
					threadClear();
				};
				try { document.addEventListener('keydown', TD_ESC); } catch { /* degrade */ }
				// 挂载越界防线（P2 #13）：标题变化只作触发器，是否退出由
				// threadDraftGuard 校验真实会话选中/发起语境——boot 补标题/路由重绘
				// 不再卸载草稿视图打断输入。
				TD_START_SID = currentSessionIdNow();
				TD_TITLE = typeof document.title === 'string' ? document.title : '';
				try {
					TD_TITLE_OBS = new MutationObserver(() => {
						if (document.title === TD_TITLE) return;
						TD_TITLE = document.title;
						threadDraftGuard();
					});
					const headEl = document.querySelector('head > title') ?? document.head;
					if (headEl) TD_TITLE_OBS.observe(headEl, { childList: true, characterData: true, subtree: true });
				} catch { /* observer degrade */ }
			} catch (e) { uiLog('error', 'ui_draft_mount_failed', { sid: currentSessionIdNow() || undefined, threadId: THREAD.threadKey || undefined, deviceId: THREAD.deviceId ? String(THREAD.deviceId) : undefined, tab: SB.tab, error: uiErrMsg(e), note: 'outer mount' }); }
		}
		// 对外智能体 原生会话窗打开态（Rev.2.5m）：true=中区由原生 对外专属会话承载，
		// 提示页让位；任何选中/切 tab 复位。
		// ── 收敛单 2026-12-29（原生机制 + 插件增量，overlay 状态机全废）────────
		// 入口=宿主原生 pinned 会话行（workspace-controller pinSession/unpinSession，
		// UI locale「置顶会话/取消置顶」实证）；点击导航/选中高亮/radio 互斥/boot
		// 恢复全部宿主原生。插件保留数据缓存 EDGE_SID（edgeSession RPC 的返回，
		// 非语境状态）与只读派生 edgeCurrentNow()。
		let EDGE_SID = null; // 钉存对外专属会话 id（数据缓存；真源=a2a-state.json）
		let EDGE_PIN_SVC = null; // 测试缝：注入后替代 uiWorkspaceSvc.pinSession 直调
		// 只读派生（D3 裁定语义）：当前原生会话==钉存对外会话。零写状态、零平行
		// 变量——tab 熄灭/右栏工作台开合皆由它派生（读 dsh.sessions.current）。
		function currentSessionIdNow() {
			// 真实当前会话 id（selection store 只读；宿主路由/选中的唯一真源）。
			try {
				return String(JSON.parse(localStorage.getItem('dsh.sessions.current') ?? '{}').sessionId ?? '');
			} catch { return ''; }
		}
		function edgeCurrentNow() {
			if (!EDGE_SID) return false;
			return currentSessionIdNow() === String(EDGE_SID);
		}
		// 启动锚定：edgeSession（幂等 ensure 的钉存会话）→ 缓存 sid → 原生
		// pinSession（幂等：宿主 workspaces 服务，已置顶重复调用无害）。
		// 失败有界重试（宿主服务注入窗口），到顶如实 warn 不静默。
		function pinOnce(sid, attempt) {
			try {
				const r = EDGE_PIN_SVC ? EDGE_PIN_SVC(sid)
					: (typeof uiWorkspaceSvc?.pinSession === 'function' ? uiWorkspaceSvc.pinSession(sid) : null);
				if (r && typeof r.catch === 'function') r.catch(() => retryPin(sid, attempt));
				return;
			} catch { /* 注入窗口内未就绪 */ }
			retryPin(sid, attempt);
		}
		function retryPin(sid, attempt) {
			if ((attempt ?? 0) >= 5) { uiLog('warn', 'ui_pin_failed', { sid: String(sid ?? ''), attempt: attempt ?? 0, note: 'pinSession unavailable (registration window elapsed)' }); return; }
			setTimeout(() => pinOnce(sid, (attempt ?? 0) + 1), 2000);
		}
		// 常驻置顶硬约束（design.md:49「用户会话里面应该有一个常驻的置顶」）：
		// 树首排序——把钉存 sid 顶到 pinnedSessionIds 首位（幂等：已在首位即
		// no-op）。pinSessionOrder 签名运行时探测，不可用即降级（pin 本身仍在，
		// 只是次序随宿主默认）。
		function orderPinFirst(sid) {
			try {
				const svc = uiWorkspaceSvc;
				if (typeof svc?.pinSessionOrder !== 'function') return;
				const snap = svc?.workspaces?.list?.getSnapshot?.();
				const cur = (snap?.pinnedSessionIds ?? []).map(String);
				if (!cur.length || cur[0] === String(sid)) return;
				svc.pinSessionOrder([String(sid)].concat(cur.filter((x) => x !== String(sid))));
			} catch { /* order degrades */ }
		}
		// ── B6（2026-12-30）：宿主 pinned 残留清理 ──────────────────────────
		// 重建/弃钉换新会话后，宿主 workspace.json.pinnedSessionIds 仍可能留旧已删
		// sid。宿主公开面提供 uiWorkspace.unpinSession(sid)（Host-confirmed 完整置顶
		// 集，见 host ui-workspace client.js:1557）；无 unpinSessionOrder 公开等价
		// 方法（本地顺序由 reconcileManualOrder 自动剔除非成员）。这里在换 sid 与
		// 每拍泵里同步取消：①换 sid 的旧 sid ②已不在 sessions 列表里的死 pin id。
		// 仅动弹宿主确认已就绪的快照，绝不动用户其他置顶。
		const UNPIN_INFLIGHT = new Set();
		function pinnedIdsNow() {
			try {
				const snap = uiWorkspaceSvc?.workspaces?.list?.getSnapshot?.();
				return Array.isArray(snap?.pinnedSessionIds) ? snap.pinnedSessionIds.map(String) : null;
			} catch { return null; }
		}
		function hostUnpinOnce(sid, note) {
			const id = String(sid ?? '');
			if (!id || UNPIN_INFLIGHT.has(id)) return false;
			try {
				if (typeof uiWorkspaceSvc?.unpinSession !== 'function') return false;
				const r = uiWorkspaceSvc.unpinSession(id);
				UNPIN_INFLIGHT.add(id);
				const done = () => { try { UNPIN_INFLIGHT.delete(id); } catch { /* degrade */ } };
				if (r && typeof r.then === 'function') {
					r.then(done, (e) => { done(); uiLog('warn', 'ui_unpin_failed', { sid: id, error: uiErrMsg(e), note }); });
				} else done();
				return true;
			} catch (e) {
				try { UNPIN_INFLIGHT.delete(id); } catch { /* degrade */ }
				uiLog('warn', 'ui_unpin_failed', { sid: id, error: uiErrMsg(e), note: String(note ?? '') + ' (threw)' });
				return false;
			}
		}
		function unpinOldEdgeSid(oldSid, note) {
			const id = String(oldSid ?? '');
			if (!id) return false;
			const pins = pinnedIdsNow();
			if (pins && !pins.includes(id)) return false; // 已不在置顶集 → no-op
			return hostUnpinOnce(id, note);
		}
		// 死 pin 清理：sessions 列表就绪后，pinnedSessionIds 里不存在于会话集的 sid
		// （已删会话）逐个 unpin。列表未就绪/无快照一律跳过，避免误伤。
		function pruneStalePinnedIds() {
			try {
				if (typeof uiWorkspaceSvc?.unpinSession !== 'function') return 0;
				const pins = pinnedIdsNow();
				if (!pins || !pins.length) return 0;
				const sl = uiWorkspaceSvc?.sessions?.list?.getSnapshot?.();
				if (!sl) return 0;
				if (sl.phase && sl.phase !== 'ready') return 0;
				const ids = Array.isArray(sl.ids) ? sl.ids.map(String) : null;
				const byId = sl.byId && typeof sl.byId === 'object' ? sl.byId : null;
				if (!ids && !byId) return 0;
				const exists = (id) => (ids ? ids.includes(id) : false) || (byId ? Object.prototype.hasOwnProperty.call(byId, id) : false);
				let n = 0;
				for (const id of pins) {
					if (!id || exists(id)) continue;
					if (hostUnpinOnce(id, 'stale pinned session id pruned (session absent from sessions list)')) n += 1;
				}
				return n;
			} catch { return 0; }
		}
		// ── 宿主侧栏结构探测（2026-12-30 r19 多版本兼容）──────────────────────
		// 宿主 nav/侧栏使用 CSS Module hash 前缀，各版本不同（CLI hHd-Xa /
		// Desktop 2.0.18 bJOniG / NEXT OpoS0a），禁止硬编码前缀。一律按结构+
		// 类名后缀探测：navList 以 `_panelList` 结尾，面板行/激活态以 `_panelRow`/
		// `_panelActive` 结尾；取真实侧栏面板列表（排除会话树行候选），找不到再走
		// 通用 <nav> 插入点，仍找不到由 edgeEntryMount 挂浮动兜底入口（绝不静默）。
		function classTokensOf(el) {
			try {
				const cn = el?.className;
				const s = typeof cn === 'string' ? cn : String(cn?.baseVal ?? cn ?? '');
				return s.trim() ? s.trim().split(/\s+/) : [];
			} catch { return []; }
		}
		function hasClassSuffix(el, suffix) {
			return classTokensOf(el).some((t) => t.endsWith(suffix));
		}
		function classPrefixOf(el, suffix) {
			for (const t of classTokensOf(el)) {
				if (t.length > suffix.length && t.endsWith(suffix)) return t.slice(0, t.length - suffix.length);
			}
			return '';
		}
		function tagOfEl(el) { return String(el?.tagName ?? el?.tag ?? '').toLowerCase(); }
		function directChildEls(el) {
			const out = [];
			try {
				const kids = el?.children;
				if (kids) for (let i = 0; i < kids.length; i += 1) { const c = kids[i]; if (c) out.push(c); }
			} catch { /* non-DOM */ }
			return out;
		}
		function navCandidateScore(el) {
			let score = 0;
			const toks = classTokensOf(el);
			if (toks.some((t) => t.endsWith('_panelList'))) score += 10;
			else if (toks.some((t) => t.includes('_panelList'))) score += 6;
			if (tagOfEl(el) === 'nav') score += 8;
			const kids = directChildEls(el);
			const rowKids = kids.filter((k) => ['button', 'span', 'a'].includes(tagOfEl(k)));
			if (rowKids.length) score += 4;
			if (kids.some((k) => hasClassSuffix(k, '_panelRow'))) score += 6;
			if (kids.some((k) => hasClassSuffix(k, '_panelActive'))) score += 2;
			if (kids.some((k) => k.hasAttribute?.('aria-current'))) score += 2;
			// 会话树候选（children 带 data-row-key）不是面板列表
			if (kids.some((k) => k.hasAttribute?.('data-row-key'))) score -= 20;
			const texts = kids.map((k) => String(k.textContent ?? '').trim()).filter(Boolean);
			if (texts.some((t) => ['插件', '自动化任务', '更多', '设置'].includes(t))) score += 5;
			try {
				const r = el.getBoundingClientRect?.();
				if (r && r.width > 0 && r.height > 0) score += 2;
			} catch { /* unmeasurable */ }
			return score;
		}
		function findSidebarNav() {
			const cands = [];
			const seen = new Set();
			const push = (el) => { if (el && !seen.has(el)) { seen.add(el); cands.push(el); } };
			try {
				if (typeof document.querySelectorAll === 'function') {
					for (const el of document.querySelectorAll('[class*="_panelList"]')) push(el);
				}
			} catch { /* selector unsupported */ }
			// 无 panelList 类名时退到通用 nav 结构（有直接行子元素才算）
			if (!cands.length) {
				try {
					if (typeof document.querySelectorAll === 'function') {
						for (const el of document.querySelectorAll('nav')) push(el);
					}
				} catch { /* selector unsupported */ }
			}
			let best = null;
			let bestScore = -1;
			for (const el of cands) {
				if (!directChildEls(el).length) continue;
				const sc = navCandidateScore(el);
				if (sc > bestScore) { best = el; bestScore = sc; }
			}
			return bestScore >= 4 ? best : null;
		}
		function navStylePrefix(nav) {
			const p = classPrefixOf(nav, '_panelList');
			if (p) return p;
			for (const c of directChildEls(nav)) {
				const pr = classPrefixOf(c, '_panelRow');
				if (pr) return pr;
			}
			return '';
		}
		function hostPanelActiveNow() {
			try {
				const sels = ['[class*="_panelActive"]', 'button[aria-current="page"]'];
				for (const sel of sels) {
					if (typeof document.querySelectorAll !== 'function') continue;
					for (const el of document.querySelectorAll(sel)) {
						const row = hasClassSuffix(el, '_panelRow') || tagOfEl(el) === 'button';
						const active = hasClassSuffix(el, '_panelActive') || el.getAttribute?.('aria-current') === 'page';
						if (row && active) return true;
					}
				}
			} catch { /* degrade */ }
			return false;
		}
		// 入口自愈（2026-12-29 P0 再裁定版）：入口=合成行唯一，树 pinned 行隐藏
		// =预期态（不再作为异常触发重 pin）。guard 职责=入口行在场自愈（宿主
		// 重渲染摘除→幂等重挂）+ 徽标重挂。每 boot 有界（10 轮），打满如实 warn。
		let PIN_GUARD_LAST = 0;
		let PIN_GUARD_FAILS = 0;
		function pinGuard() {
			if (!EDGE_SID || CONN.expired) return;
			// 入口重挂不受限幅（幂等且廉价）——宿主重渲染摘除后最迟下一拍归位
			try { edgeEntryMount(); } catch { /* entry degrades */ }
			const now = Date.now();
			if (now - PIN_GUARD_LAST < 29000) return;
			PIN_GUARD_LAST = now;
			let entry = null;
			try { entry = (ENTRY_ROW && ENTRY_ROW.isConnected) ? ENTRY_ROW : document.querySelector('[data-a2a-edge-entry]'); } catch { return; }
			if (entry && entry.isConnected) {
				PIN_GUARD_FAILS = 0;
				orderPinFirst(EDGE_SID);
				return;
			}
			if (PIN_GUARD_FAILS >= 10) return;
			PIN_GUARD_FAILS += 1;
			if (PIN_GUARD_FAILS === 10) {
				uiLog('warn', 'ui_entry_row_absent', { sid: EDGE_SID ? String(EDGE_SID) : undefined, attempt: PIN_GUARD_FAILS, note: 'edge entry row absent after 10 guard rounds — nav mount point not found (sidebar structure changed?)' });
				return;
			}
			try { sbUpdatePinBadge(); } catch { /* degrade */ }
		}
		// ── 入口合成行（2026-12-29 P0 裁定回归：插件按钮上方常驻入口；r19 多版本）──
		// 位置=结构探测到的侧栏面板列表首行（沿用宿主同 hash 前缀 panelRow/
		// panelGlyph/panelTitle，与 插件/自动化任务/更多 并列观感）；点击=
		// uiWorkspace.openSession(钉存 sid)（原生导航，宿主路由管互斥/高亮）；
		// active=只读派生（edgeCurrentNow）。无匹配侧栏容器时挂浮动兜底入口
		// （仍只影响对外语境、不破坏宿主）并继续有界重试寻找 nav 插入点。
		// 常驻=pinGuard 同循环自愈（宿主重渲染摘除→幂等重挂）。badge 挂本行。
		let ENTRY_ROW = null;
		let FALLBACK_ENTRY = null;
		let EDGE_CALL = null;
		// ── SB-2（r24）：宿主 nav 行 active 清除链（多版本降级，失败不炸）────
		// 真源（宿主源码调研 rc.2/rc.5 一致）：侧栏 PanelRow active = usePanelInfo
		// 派生 panelInfo.activePanelId===id（dsh-client-ui-sidebar client.js:175），
		// 清除 API = layout.selectPanel(null)（LayoutController：null 合法、写
		// store）。且 uiWorkspace.openSession→replaceMain(...,'reveal') 本身就以
		// selectPanel(null) 收尾（dsh-client-ui-workspace client.js:1673）——宿主
		// vintage 完整时 open 后已自清，本链全部 no-op；r23 实证 2.0.18 残留
		// （双行同亮）即该 vintage 未走到自清。降级链：
		// ① layout.selectPanel(null)（根 API）
		// ② 300ms 复查（selection store 异步落账后的 DOM 真派生）仍亮 → 原生重走
		//    openSession(同 sid)（replaceMain('reveal') 幂等）；
		// ③ 再 500ms 复查仍亮 → 如实 warn（绝不手改宿主 DOM class——React 拥有
		//    该 class，手写必被下一次渲染回写）。
		let NAV_CLEAR_TIMER = null;
		function hostClearPanelActive(sid) {
			try {
				if (typeof layoutSvc?.selectPanel === 'function') layoutSvc.selectPanel(null);
			} catch { /* degrade: conversation not selectable */ }
			try { if (NAV_CLEAR_TIMER) clearTimeout(NAV_CLEAR_TIMER); } catch { /* degrade */ }
			NAV_CLEAR_TIMER = setTimeout(() => {
				try {
					if (!hostPanelActiveNow()) return;
					uiLog('info', 'ui_nav_active_residue', { sid: String(sid ?? ''), note: 'host nav panelActive residue after selectPanel(null) — re-walking openSession reveal' });
					const reopen = typeof uiWorkspaceSvc?.openSession === 'function' ? (x) => uiWorkspaceSvc.openSession(x)
						: typeof sessionsSvc?.open === 'function' ? (x) => sessionsSvc.open(x)
							: null;
					if (reopen && sid) { try { reopen(String(sid)); } catch { /* degrade */ } }
					setTimeout(() => {
						try {
							if (hostPanelActiveNow()) uiLog('warn', 'ui_nav_active_residue', { sid: String(sid ?? ''), note: 'host nav panelActive residue persists after clear chain (selectPanel + openSession reveal) — host vintage may keep nav selection' });
						} catch { /* degrade */ }
					}, 500);
				} catch { /* degrade */ }
			}, 300);
		}
		function ensureEdgeWorkbenchExplicit(attempt = 0) {
			if (RP.fallbackUi) return;
			if (edgeCurrentNow()) {
				try { openEdgeWorkbench(0, false); } catch { /* degrade */ }
				return;
			}
			if (attempt < 12) setTimeout(() => ensureEdgeWorkbenchExplicit(attempt + 1), 250);
		}
		function navigateToEdge(sid) {
			const id = String(sid ?? '');
			if (!id) return false;
			try {
				const open = typeof uiWorkspaceSvc?.openSession === 'function' ? (x) => uiWorkspaceSvc.openSession(x)
					: typeof sessionsSvc?.open === 'function' ? (x) => sessionsSvc.open(x)
						: null;
				if (open) {
					RP_RES_HOLD = false; // 显式入口导航优先于资源视图保持
					cancelResOpenRetry(); // 取消待定资源视图打开重试，避免覆盖工作台
					open(id);
					hostClearPanelActive(id); // SB-2：清宿主 nav 行 active（多版本降级链）
					// r12 G1/G4-N/H3（2026-12-30）：入口点击=显式进对外语境 → 双 tab
					// 熄灭（与 pinClickHookArm 同口径；此前漏设 dimList，点过 tab
					// 后回入口仍残留 user/agent 高亮）。
					SB.dimList = true;
					try { sbApplyVisibility(); } catch { /* degrade */ }
					// F6（2026-12-29 终验 P0）：入口导航后右栏工作台必须随启——
					// ①threadClear（显式入口=边语境清联系人选中，rpSync 首分支
					// 否则被 THREAD 抢走）②立即 rpSync ③600ms 补拍（宿主
					// selection store 异步落账，晚拍兜住）。
					try { threadClear(); } catch { /* degrade */ }
					try { rpSync(); } catch { /* degrade */ }
					try { ensureEdgeWorkbenchExplicit(); } catch { /* degrade */ }
					setTimeout(() => { try { rpSync(); } catch { /* degrade */ } }, 600);
					if (RP.fallbackUi) { try { openFallbackPanel('workbench'); } catch { /* degrade */ } }
					return true;
				}
				uiLog('warn', 'ui_open_session_failed', { sid: id, note: 'uiWorkspace.openSession unavailable — entry click degraded' });
			} catch (e) { uiLog('error', 'ui_open_session_failed', { sid: id, error: uiErrMsg(e), note: 'entry click openSession' }); }
			return false;
		}
		function edgeEntryClick() {
			if (EDGE_SID) { navigateToEdge(EDGE_SID); return; }
			const call = EDGE_CALL;
			if (typeof call === 'function') {
				Promise.resolve(call('edgeSession')).then((s) => {
					const sid = s?.sessionId ?? null;
					if (!sid) { uiLog('warn', 'ui_open_session_failed', { note: 'entry click: edgeSession returned no sessionId' }); return; }
					EDGE_SID = String(sid);
					try { pinOnce(sid, 0); } catch { /* degrade */ }
					navigateToEdge(sid);
				}).catch((e) => { uiLog('error', 'ui_open_session_failed', { error: uiErrMsg(e), note: 'entry click edgeSession' }); });
				return;
			}
			uiLog('warn', 'ui_open_session_failed', { note: 'entry click: edge session id unavailable' });
		}
		function ensureFallbackEntry() {
			if (FALLBACK_ENTRY && FALLBACK_ENTRY.isConnected) return FALLBACK_ENTRY;
			FALLBACK_ENTRY = null;
			try {
				const row = document.createElement('button');
				row.type = 'button';
				row.className = 'a2a-scope a2a-fallback-entry';
				row.setAttribute('data-a2a-edge-entry', '');
				row.setAttribute('data-a2a-fallback-entry', '');
				row.setAttribute('aria-label', '对外智能体入口');
				row.setAttribute('title', '进入对外智能体会话');
				const title = document.createElement('span');
				title.className = 'a2a-fallback-entry-label';
				title.textContent = OUR.label || '对外智能体';
				row.appendChild(title);
				const badge = document.createElement('span');
				badge.className = 'a2a-badge';
				badge.setAttribute('data-a2a-edge-badge', '');
				badge.style.display = 'none';
				row.appendChild(badge);
				row.addEventListener('click', () => edgeEntryClick());
				if (document.body && typeof document.body.appendChild === 'function') document.body.appendChild(row);
				FALLBACK_ENTRY = row;
				ENTRY_ROW = row;
				try { sbUpdatePinBadge(); } catch { /* degrade */ }
				return row;
			} catch { return null; }
		}
		function removeFallbackEntry() {
			if (!FALLBACK_ENTRY) return;
			try { FALLBACK_ENTRY.remove(); } catch { /* already gone */ }
			if (ENTRY_ROW === FALLBACK_ENTRY) ENTRY_ROW = null;
			FALLBACK_ENTRY = null;
		}
		function edgeEntryMount(attempt = 0) {
			try {
				const nav = findSidebarNav();
				if (!nav) {
					// 无匹配侧栏容器：立即可发现兜底入口（浮动按钮，仍只影响对外语境）
					ensureFallbackEntry();
					if (attempt < 40) setTimeout(() => edgeEntryMount(attempt + 1), 500);
					return;
				}
				removeFallbackEntry();
				const prefix = navStylePrefix(nav);
				const rowCls = prefix ? prefix + '_panelRow' : 'a2a-panelRow';
				const glyphCls = prefix ? prefix + '_panelGlyph' : 'a2a-panelGlyph';
				const titleCls = prefix ? prefix + '_panelTitle ' + prefix + '_wide' : 'a2a-panelTitle';
				const direct = directChildEls(nav);
				// 层2（P0 幻影行 2026-12-29 终验）：每拍清扫——nav 内入口标记行 >1
				// 时保留首个（带 active 类优先），其余删除。只认插件自有标记；光杆
				// 同名幻影仅在同容器已有插件标记行时归并（R13/R13-A3：绝不删宿主行）。
				const isMarkedEntry = (r) => r.hasAttribute('data-a2a-edge-entry')
					|| r.hasAttribute('data-a2a-entry-active')
					|| r.classList.contains('a2a-entry-active');
				const isHostActiveRow = (r) => r.getAttribute('aria-current') === 'page' || hasClassSuffix(r, '_panelActive');
				const markedRows = direct.filter(isMarkedEntry);
				const hasMarked = markedRows.length > 0;
				const isEntryRow = (r) => {
					if (isMarkedEntry(r)) return true;
					if (!hasMarked) return false;
					if (isHostActiveRow(r)) return false;
					return tagOfEl(r) === 'button' && String(r.textContent ?? '').trim() === (OUR.label || '对外智能体');
				};
				const all = direct.filter((r) => isEntryRow(r) && (tagOfEl(r) === 'button' || isMarkedEntry(r)));
				if (all.length > 1) {
					const keep = all.find((r) => r.classList.contains('a2a-entry-active')) ?? all.find((r) => r.hasAttribute('data-a2a-edge-entry')) ?? all[0];
					for (const r of all) if (r !== keep) r.remove();
				}
				// 插入锚点（2026-12-30 r20 NEXT 修复）：首选真实面板行（`_panelRow`/
				// `_panelEntry`，NEXT 行是 DIV 而非 button/span），排除末尾「更多」菜单与
				// 插件自有标记行；无面板行再退 button/span/首个直接子元素。
				const isPanelRowEl = (c) => classTokensOf(c).some((t) => t.endsWith('_panelRow') || t === 'panelRow' || t.endsWith('_panelEntry') || t === 'panelEntry');
				const isMoreMenuEl = (c) => tagOfEl(c) === 'span' && String(c.textContent ?? '').trim() === '更多';
				// 清理幻影后重取直接子元素：direct 快照可能含已移除的镜像行
				const current = directChildEls(nav);
				const unmarkedRows = current.filter((c) => !isMarkedEntry(c));
				const hostRows = unmarkedRows.filter((c) => !isMoreMenuEl(c));
				const first = hostRows.find(isPanelRowEl)
					?? hostRows.find((c) => ['button', 'span'].includes(tagOfEl(c)))
					?? hostRows[0]
					?? unmarkedRows[0]
					?? null;
				// 层1：存在性检测多标记——本模块引用断线/他模块先挂都认账：标记行
				// 一律认领为 ENTRY_ROW（点击线由创建方模块保留），不再新建。
				let found = markedRows[0] ?? null;
				if (found && found.hasAttribute('data-a2a-fallback-entry')) {
					try { found.remove(); } catch { /* already gone */ }
					found = null;
				}
				if (found) {
					ENTRY_ROW = found;
					if (first && first !== found && found.previousElementSibling !== first) nav.insertBefore(found, first);
					if (!found.querySelector(':scope > [data-a2a-edge-badge]')) sbUpdatePinBadge();
					return;
				}
				const row = document.createElement('button');
				row.type = 'button';
				row.className = rowCls;
				row.setAttribute('data-a2a-edge-entry', '');
				row.setAttribute('aria-label', '对外智能体入口');
				const glyph = document.createElement('span');
				glyph.className = glyphCls;
				glyph.setAttribute('aria-hidden', 'true');
				// SB-4（r24 CHECK 结案）：stroke 化对齐宿主 currentColor 风格——真件
				// panelRow glyph（live-glyphs.json「插件」）= 16×16 / fill=none /
				// stroke-width=1 / stroke=currentColor；人形各 shape 显式携带
				// stroke/fill 属性（防宿主级 svg fill 覆盖把线稿翻成色块）。
				glyph.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" stroke-width="1" stroke="currentColor"><circle cx="8" cy="8.6" r="2.1" fill="none" stroke="currentColor"></circle><path d="M3.6 12.8a6.2 6.2 0 0 1 8.8 0" fill="none" stroke="currentColor"></path><path d="M8 2.2v2.6" fill="none" stroke="currentColor"></path><circle cx="8" cy="1.6" r="0.8" fill="none" stroke="currentColor"></circle></svg>';
				const title = document.createElement('span');
				title.className = titleCls;
				// 层3：标签唯一真源=OUR.label（displayName 配置），缺省「对外智能体」
				// ——无第二条派生路径。
				title.textContent = OUR.label || '对外智能体';
				row.appendChild(glyph);
				row.appendChild(title);
				const badge = document.createElement('span');
				badge.className = 'a2a-badge';
				badge.setAttribute('data-a2a-edge-badge', '');
				badge.style.display = 'none';
				row.appendChild(badge);
				row.addEventListener('click', () => edgeEntryClick());
				ENTRY_ROW = row;
				if (first) nav.insertBefore(row, first);
				else if (typeof nav.appendChild === 'function') nav.appendChild(row);
				sbUpdatePinBadge();
			} catch { /* never break the host sidebar */ }
		}
		// 中区头部预设 chip 回落（仅 selection store 尚未落账、当前 sid 暂空时用）：
		// 只读中区主列 [data-slot="main"] 的首屏头部窗口，不扫全 body——宿主新会话
		// hero 也渲染 edge-collab-agent 预设选择器，全 body 扫描会误亮入口（r12 G2-N）。
		function edgeHeaderPresetNow() {
			try {
				const main = document.querySelector('[data-slot="main"]');
				if (!main) return false;
				const txt = String(main.innerText ?? main.textContent ?? '');
				return /\bedge-collab-agent\b/.test(txt.slice(0, 300));
			} catch { return false; }
		}
		function edgeEntrySync() {
			// 只读派生 active（裁定 #2：本行亮 ⇔ 对外语境；宿主导航亮则本行不亮）。
			// r12 G2/G2-N（2026-12-30）：入口 active 只认当前会话 sid（selection store）；
			// 仅当 sid 尚未落账（空）时回落中区头部预设 chip。宿主已落账到新会话 sid
			// （即使中区 hero 仍显示 edge-collab-agent 预设）一律不回落 → 新会话出口熄。
			// 亮态三重落名：data 属性 + class + aria-current（可观测、可测真 DOM）。
			if (!ENTRY_ROW || !ENTRY_ROW.isConnected) return;
			let lit = false;
			try { lit = edgeCurrentNow(); } catch { lit = false; }
			if (!lit) {
				let sidNow = '';
				try { sidNow = currentSessionIdNow(); } catch { sidNow = ''; }
				if (!sidNow) {
					try { lit = edgeHeaderPresetNow(); } catch { lit = false; }
				}
			}
			try {
				// 互斥仲裁（F1 终验口径「点插件→宿主行亮、入口行熄」）：宿主任一
				// nav 行 active（*_panelActive / aria-current=page）→ 入口行
				// 无条件熄——面板语境优先于会话语境。后缀匹配兼容各版本 hash。
				if (hostPanelActiveNow()) lit = false;
			} catch { /* degrade */ }
			try {
				ENTRY_ROW.setAttribute('data-a2a-entry-active', lit ? '1' : '0');
				ENTRY_ROW.setAttribute('aria-current', lit ? 'true' : 'false');
				ENTRY_ROW.classList.toggle('a2a-entry-active', lit);
			} catch { /* degrade */ }
		}
		function ensureEdgePinned(call, attempt = 0) {
			EDGE_CALL = call;
			// 验收/调试桥（与 __A2A_LIVE 同级调试面）：暴露宿主 typert call 通道，
			// 供 scripts/acceptance/dual-profile-e2e.mjs 经 CDP 驱动 M0 RPC（零新权限面）。
			try { if (typeof window !== 'undefined') window.__A2A_RPC__ = (m, ...rest) => (typeof EDGE_CALL !== 'function' ? Promise.reject(new Error('EDGE_CALL unavailable')) : rest.length <= 1 && (rest[0] === undefined || (rest[0] && typeof rest[0] === 'object' && !Array.isArray(rest[0]))) ? EDGE_CALL(String(m), rest[0] ?? {}) : EDGE_CALL(String(m), ...rest)); } catch { /* non-DOM */ }
			call('edgeSession').then((s) => {
				const sid = s?.sessionId ?? null;
				if (!sid) { if (attempt < 10) setTimeout(() => ensureEdgePinned(call, attempt + 1), 1000); return; }
				const prevSid = EDGE_SID ? String(EDGE_SID) : null;
				const nextSid = String(sid);
				const isNew = prevSid !== nextSid;
				if (isNew && prevSid) {
					// B6：弃钉/重建换新 sid → 先取消旧 sid 的宿主 pin（避免 pinnedSessionIds 留死 id）
					try { unpinOldEdgeSid(prevSid, 'edge session switched: unpin previous sid'); } catch { /* degrade */ }
				}
				EDGE_SID = nextSid;
				if (isNew) {
					deriveEdgeWorkspaceId(); pinOnce(sid, 0);
					try { rpSync(); } catch { /* panel degrades */ }
				}
				// r12 G1/G4-N/H3：每次 ensure 均按「当前会话==钉存 sid」派生双 tab 熄灭——
				// 不再只在 isNew 时生效（冷启动/回入口漏熄导致 user/agent 残留高亮）。
				try { if (edgeCurrentNow()) { SB.dimList = true; sbApplyVisibility(); } } catch { /* dim degrades */ }
				// B6：清理宿主 pinned 集里的死 sid（已删会话仍留 pin 的残留）
				try { pruneStalePinnedIds(); } catch { /* degrade */ }
			}).catch(() => { if (attempt < 10) setTimeout(() => ensureEdgePinned(call, attempt + 1), 1000); });
		}
		// 对外工作区 registry id（收敛单：账本键 edgeWorkspaceId 已废——归属真源=
		// 宿主 registry row）。只读派生：workspaces list 快照里找 sessionIds 含
		// 钉存 sid 的行，取其 workspaceId。registry 未就绪时 title 兜底过滤仍在。
		function deriveEdgeWorkspaceId() {
			try {
				if (!EDGE_SID) return;
				const snap = uiWorkspaceSvc?.workspaces?.list?.getSnapshot?.();
				for (const w of (snap?.items ?? [])) {
					if (Array.isArray(w?.sessionIds) && w.sessionIds.map(String).includes(String(EDGE_SID))) {
						const id = String(w.workspaceId ?? '');
						if (id && id !== OUR.edgeWorkspaceId) { OUR.edgeWorkspaceId = id; filterEdgeWorkspaceRows(); }
						return;
					}
				}
			} catch { /* registry 未就绪：不猜 */ }
		}
		// ── 新建会话工作区守卫（2026-12-30 用户裁定 A）────────────────────────
		// 「新建会话的工作区不准是对外工作区」：宿主 uiWorkspace.startSession 的
		// 原生解析序 = workspaceId ?? currentWorkspaceId ?? recentWorkspace——用户在
		// edge 会话（当前工作区=对外工作区）点「新建会话」时 target=对外工作区，
		// 标准会话会落进对外工作区（r12 G2/r13 实证），且在 edge workspace 上下文
		// create 正是「新建会话失败」toast 的失败路径（宿主 openWorkspaceSession
		// catch → createFailed → 「新建会话失败：{message}」）。
		// 修法=原生 API：拦截宿主新建入口（uiWorkspace 服务实例上的 startSession——
		// 侧栏按钮/快捷键 session.new/工作区浏览器全部经它，一处拦截全覆盖），
		// 仅当宿主将命中的 target 是对外工作区时改为显式传非对外工作区的
		// workspaceId；其余情形零干预（宿主原生行为原样）。无覆盖式合成、不自建
		// 会话；入口熄灯/回 edge（r22 口径）走既有派生链不受影响。
		// 判定口径与 lib/workspace-info.mjs isEdgeWorkspaceRow 同词（browser half
		// 不走 ES import，两侧手改须同步）：own id 等值 / path 尾段 a2a-workspace /
		// title=对外工作区。
		function isEdgeWorkspaceRowLike(w, edgeWsId) {
			if (!w || typeof w !== 'object') return false;
			if (edgeWsId != null && String(w.workspaceId ?? '') === String(edgeWsId)) return true;
			const p = String(w.path ?? '').replace(/\\/g, '/');
			if (p.replace(/\/+$/, '').toLowerCase().endsWith('/a2a-workspace')) return true;
			if (String(w.title ?? '') === '对外工作区') return true;
			return false;
		}
		// 宿主 recentWorkspace 语义（client-ui-workspace client.js:1695 只读复刻，
		// 对入参 items 逐行算最新——不做任何排除；排除由调用方传集合时完成）：
		// 会话 updatedAt 最新者，无会话行回退 createdAt，并列按入参顺序。
		function recentWorkspaceIdOf(items, byId) {
			let selected = null;
			let selectedTime = -Infinity;
			for (const w of (Array.isArray(items) ? items : [])) {
				let latest = -Infinity;
				for (const sid of (Array.isArray(w?.sessionIds) ? w.sessionIds : [])) {
					const s = byId ? byId[sid] : undefined;
					if (s !== void 0 && typeof s?.updatedAt === 'number') latest = Math.max(latest, s.updatedAt);
				}
				if (latest === -Infinity) { const t = Date.parse(String(w?.createdAt ?? '')); if (Number.isFinite(t)) latest = t; }
				if (selected === null || latest > selectedTime) { selected = String(w?.workspaceId ?? ''); selectedTime = latest; }
			}
			return selected || null;
		}
		// 纯决策核（单测缝）：返回需改写的显式 workspaceId，null=放行宿主原生行为。
		function newSessionWorkspaceId(input) {
			const { workspaceId, items, byId, currentSessionId, edgeWorkspaceId } = input ?? {};
			if (!Array.isArray(items) || items.length === 0) return null; // registry 未就绪：不猜
			const edgeRows = items.filter((w) => isEdgeWorkspaceRowLike(w, edgeWorkspaceId));
			if (edgeRows.length === 0) return null; // 无对外工作区：零干预
			let targetRow = null;
			if (workspaceId !== void 0 && workspaceId !== null) {
				targetRow = items.find((w) => String(w?.workspaceId ?? '') === String(workspaceId)) ?? null;
				if (!targetRow) return null; // 未知 workspace：宿主原生报错路径，不截胡
			} else {
				const cur = currentSessionId ? String(currentSessionId) : '';
				targetRow = (cur && items.find((w) => Array.isArray(w?.sessionIds) && w.sessionIds.map(String).includes(cur))) ?? null;
				if (!targetRow) {
					const recentId = recentWorkspaceIdOf(items, byId); // 对齐宿主 recent 判定（全行）
					targetRow = items.find((w) => String(w?.workspaceId ?? '') === String(recentId)) ?? null;
				}
			}
			if (!targetRow || !isEdgeWorkspaceRowLike(targetRow, edgeWorkspaceId)) return null; // 目标本就非对外
			const rest = items.filter((w) => !isEdgeWorkspaceRowLike(w, edgeWorkspaceId));
			if (rest.length === 0) return null; // 只有对外工作区可落：放行并如实 warn（见 armNewSessionGuard）
			return recentWorkspaceIdOf(rest, byId) ?? (String(rest[0].workspaceId ?? '') || null);
		}
		// 拦截安装：包装 uiWorkspace 服务实例的 startSession（调用点全是实例属性
		// 查找——侧栏 injectProps / 快捷键 installWorkspaceShortcuts / 工作区浏览器
		// 同一实例，一处包装全覆盖）。幂等（__a2aNewSessionGuard 标记）；包装永不
		// 抛错——守卫失败=宿主原生行为原样。
		function armNewSessionGuard(svc) {
			if (!svc || typeof svc.startSession !== 'function') return false;
			if (svc.__a2aNewSessionGuard === true) return true;
			const orig = svc.startSession.bind(svc);
			const guarded = function guardedStartSession(workspaceId, options) {
				let passId = workspaceId;
				// r30（2026-12-30 真机实证）：默认 preset 因宿主组合缺服务而校验失败
				// （agent-preset/invalid）时原生新建会话全路径失败。守卫失败分支自动向
				// 插件查询一个当前有效的非默认、非对外 preset，带 agentPreset 重试一次。
				// 对外流程自带 edge preset（options.agentPreset=edge-collab-agent）不兜底
				// ——换 preset 会破坏对外会话语义。查询失败/无可用兜底=原错误原样上抛。
				function presetRetry(err) {
					const msg = String(err?.message ?? err);
					if (!msg.includes('agent-preset/invalid')) throw err;
					if (options?.agentPreset === 'edge-collab-agent') throw err;
					const call = EDGE_CALL;
					if (typeof call !== 'function') throw err;
					return call('presetFallback').then((fb) => {
						const to = fb && typeof fb.fallback === 'string' && fb.fallback ? fb.fallback : null;
						if (!to) throw err;
						uiLog('warn', 'ui_new_session_preset_fallback', { from: String(fb?.default ?? ''), to, note: 'default agent preset invalid in this host composition — new session retried with a valid preset' });
						return orig(passId, Object.assign({}, options ?? {}, { agentPreset: to }));
					}, () => { throw err; });
				}
				try {
					const items = svc.workspaces?.list?.getSnapshot?.()?.items;
					const byId = svc.sessions?.list?.getSnapshot?.()?.byId;
					const resolved = newSessionWorkspaceId({ workspaceId, items, byId, currentSessionId: currentSessionIdNow(), edgeWorkspaceId: OUR.edgeWorkspaceId });
					if (resolved != null) {
						passId = resolved;
						uiLog('info', 'ui_new_session_redirect', { to: String(resolved), note: 'new session redirected out of the edge workspace (workspace dedicated ruling)' });
					} else if (workspaceId === void 0 && Array.isArray(items) && items.length > 0) {
						const cur = currentSessionIdNow();
						const targetRow = (cur && items.find((w) => Array.isArray(w?.sessionIds) && w.sessionIds.map(String).includes(cur))) ?? null;
						if (isEdgeWorkspaceRowLike(targetRow, OUR.edgeWorkspaceId) && items.every((w) => isEdgeWorkspaceRowLike(w, OUR.edgeWorkspaceId))) {
							uiLog('warn', 'ui_new_session_no_default', { note: 'every workspace is an edge workspace — new session cannot be redirected' });
						}
					}
				} catch { /* 守卫永不破坏新建入口 */ }
				let r;
				try {
					r = orig(passId, options);
				} catch (e) {
					return presetRetry(e); // 同步抛错型实现同样兜底
				}
				return (r && typeof r.catch === 'function') ? r.catch(presetRetry) : r; // 非 promise 返回值原样透传
			};
			try { Object.defineProperty(guarded, 'name', { value: 'startSession', configurable: true }); } catch { /* cosmetic */ }
			try { svc.startSession = guarded; svc.__a2aNewSessionGuard = true; } catch { return false; }
			return true;
		}
		// r30 测试钩子：vm 级单测注入 EDGE_CALL（生产路径由安装闭包原生赋值）。
		function __a2aSetEdgeCall(fn) { EDGE_CALL = typeof fn === 'function' ? fn : null; }
		// ── r30 会话创建面守卫（收口层）────────────────────────────────────
		// 真机实证（2026-12-30）：uiWorkspace.startSession 实例包装只覆盖「实例属性
		// 查找」型调用点（rc.2 Desktop :5184 browserInjected）；rc.5 web 的快捷键/
		// 侧栏按钮走 navigation/闭包内联路径，绕过实例包装（bench A 实证 toast 直出
		// 零守卫日志）。所有新建路径的真正收口=『sessions』服务 create(opts)——
		// 宿主全部入口最终都调它，且 opts.agentPreset 透传（rc.5
		// dsh-api-session-controller :3321-3332）。在此装：①工作区重定向（与
		// startSession 守卫同规则，幂等——重定向后第二次判定 no-op）②默认 preset
		// 失效（agent-preset/invalid）自动换有效 preset 重试一次（PF2 同语义）。
		function armSessionCreateGuard(sessionsSvc) {
			if (!sessionsSvc || typeof sessionsSvc.create !== 'function') return false;
			if (sessionsSvc.__a2aCreateGuard === true) return true;
			const orig = sessionsSvc.create.bind(sessionsSvc);
			function createRetry(err, opts) {
				const msg = String(err?.message ?? err);
				if (!msg.includes('agent-preset/invalid')) throw err;
				if (opts?.agentPreset === 'edge-collab-agent') throw err; // 对外流程自带 preset：不兜底
				const call = EDGE_CALL;
				if (typeof call !== 'function') throw err;
				return call('presetFallback').then((fb) => {
					const to = fb && typeof fb.fallback === 'string' && fb.fallback ? fb.fallback : null;
					if (!to) throw err;
					uiLog('warn', 'ui_session_create_preset_fallback', { from: String(fb?.default ?? ''), to, note: 'default agent preset invalid in this host composition — session create retried with a valid preset' });
					return orig(Object.assign({}, opts ?? {}, { agentPreset: to }));
				}, () => { throw err; });
			}
			const guarded = function guardedCreate(opts) {
				let passOpts = opts;
				try {
					const o = (opts && typeof opts === 'object') ? opts : {};
					const items = svcWorkspacesListSnapshot();
					const byId = svcSessionsListSnapshot();
					const resolved = newSessionWorkspaceId({ workspaceId: o.workspaceId, items, byId, currentSessionId: currentSessionIdNow(), edgeWorkspaceId: OUR.edgeWorkspaceId });
					if (resolved != null) {
						passOpts = Object.assign({}, o, { workspaceId: resolved });
						uiLog('info', 'ui_session_create_redirect', { to: String(resolved), note: 'session create redirected out of the edge workspace (workspace dedicated ruling)' });
					}
				} catch { /* 守卫永不破坏创建入口 */ }
				let r;
				try { r = orig(passOpts); } catch (e) { return createRetry(e, passOpts); }
				return (r && typeof r.catch === 'function') ? r.catch((e) => createRetry(e, passOpts)) : r;
			};
			try { Object.defineProperty(guarded, 'name', { value: 'create', configurable: true }); } catch { /* cosmetic */ }
			try { sessionsSvc.create = guarded; sessionsSvc.__a2aCreateGuard = true; } catch { return false; }
			return true;
		}
		// 快照读取助手：任何服务缺席=undefined（判定函数按「registry 未就绪：不猜」处理）。
		function svcWorkspacesListSnapshot() {
			try { return uiWorkspaceSvc?.workspaces?.list?.getSnapshot?.()?.items; } catch { return undefined; }
		}
		function svcSessionsListSnapshot() {
			try { return sessionsSvc?.list?.getSnapshot?.()?.byId; } catch { return undefined; }
		}
		// 右栏开合泵（收敛单 S4：开合由「当前会话==对外 sid」单判定驱动，零写状态）。
		// 2s 轻读 dsh.sessions.current，派生语境变化才 rpSync；RP_LAST=上次已施加
		// 语境的操作缓存（非语境状态——手动关掉的 tab 不被泵顶回来，用户意图优先）。
		let RP_PUMP = null;
		let RP_LAST = null;
		let RP_PUMP_DEFERRED = null; // 抑制窗期间真实语境快照（窗失效后补一次 sync）
		function rpContextKey() {
			// P2 #12：以真实当前会话 id 参与比较（不再只看 THREAD 优先级）——
			// 宿主切会话即触发重同步；THREAD 选中仍在键内，确保选中/取消都可见。
			const sid = currentSessionIdNow();
			if (THREAD.deviceId && THREAD.threadKey) {
				return 'thread:' + String(THREAD.deviceId) + ':' + String(THREAD.threadKey) + ':' + String(sid);
			}
			if (EDGE_SID && sid && sid === String(EDGE_SID)) return 'edge:' + sid;
			return 'none:' + String(sid);
		}
		// 语境切换（进出对外语境）时清 tab 残留：进入/离开对外会话一律双 tab 熄灭。
		// 仅真实语境变化才触发（用户点 tab 浏览列表时语境键不变，不被顶掉）。r12 G2/G2-N。
		function rpDimOnContextChange(prev, cur) {
			try {
				const isEdgeCtx = (k) => String(k ?? '').startsWith('edge:');
				if (isEdgeCtx(cur) || isEdgeCtx(prev)) {
					SB.dimList = true;
					sbApplyVisibility();
				}
			} catch { /* degrade */ }
		}
		function rpPumpTick() {
			let cur;
			try { cur = rpContextKey(); } catch { return; }
			try { edgeEntrySync(); } catch { /* entry active degrades */ } // 入口行 active 只读派生（2s 跟手）
			try { edgeContextSync(); } catch { /* r26 center ctx degrades */ } // edge 语境中心面+右栏宽度（每拍派生，先于早退）
			try { pruneStalePinnedIds(); } catch { /* B6: stale pin cleanup degrades */ } // 死 pin id 清理（就绪后首个可达拍）
			try { threadDraftGuard(); } catch { /* draft guard degrades */ } // 真实会话选中变化 → 退出草稿视图
			// 资源视图主动打开会话后的竞态窗口：窗内只记录真实语境，不抢用户刚点的资源
			// tab；窗失效后若语境有变化补一次 sync（不再把错误 cur 写进 RP_LAST）。
			if (RP_RES_SUPPRESS_UNTIL) {
				if (Date.now() < RP_RES_SUPPRESS_UNTIL) { RP_PUMP_DEFERRED = cur; return; }
				RP_RES_SUPPRESS_UNTIL = 0;
				const pending = RP_PUMP_DEFERRED;
				RP_PUMP_DEFERRED = null;
				if (pending == null) return;
				if (pending === RP_LAST) return;
				const prevPending = RP_LAST;
				RP_LAST = pending;
				rpDimOnContextChange(prevPending, pending);
				try { rpSync(); } catch { /* pump degrade */ }
				return;
			}
			if (cur === RP_LAST) return;
			const prev = RP_LAST;
			RP_LAST = cur;
			rpDimOnContextChange(prev, cur);
			try { rpSync(); } catch { /* pump degrade */ }
		}
		function startRpPump() {
			if (RP_PUMP) return;
			RP_PUMP = setInterval(rpPumpTick, 2000);
			try { RP_PUMP.unref?.(); } catch { /* browser timers lack unref */ }
		}
		function threadClear() {
			THREAD.deviceId = null; THREAD.threadKey = null; THREAD.displayName = null; THREAD.subject = null; THREAD.newThread = false; THREAD.lastDirectBody = null;
			try { unmountThreadDraft(); } catch { /* degrade */ }
			rpSync();
		}
		// ── 右栏生命周期管理器（Rev.2.5m 矩阵逐格验收，A2 修复 F1/F3/F4）──────
		// 仅两个语境拥有我方右栏 tab：对外智能体语境 = 工作台；线程语境 = 联系人
		// 三 tab。其余语境（提示页 / 用户会话原生会话 / 中区管理视图）一律全关
		// ——顶部原生 tab 条的 chip 一并不残留。语境切换钩子统一收口到 rpSync。
		const RP = { ready: false }; // 右栏 tab 类型+body 注册完成（注入竞速窗口内为 false）
		function rpCloseAll() {
			try {
				if (RP.fallbackUi) { if (FB.open) closeFallbackPanel(); return true; }
				const svc = sidebarRightSvc;
				if (!svc || typeof svc.closeIn !== 'function') return false;
				const sessionId = typeof svc.mounted?.getSnapshot === 'function' ? svc.mounted.getSnapshot() : null;
				if (!sessionId) return false;
				const tabs = typeof svc.openTabs?.getSnapshot === 'function' ? svc.openTabs.getSnapshot() : [];
				let closed = 0;
				for (const t of (Array.isArray(tabs) ? tabs : [])) {
					if (t?.sessionId !== sessionId) continue;
					if (t?.kind === EDGE_TAB_KIND || t?.kind === CONTACT_TAB_KIND || t?.kind === RES_TAB_KIND) {
						try { svc.closeIn(sessionId, t.tabId); closed += 1; } catch { /* single-tab failure keeps others */ }
					}
				}
				return closed > 0;
			} catch { return false; }
		}
		// 右栏当前活动 tab 的 kind（宿主 sidebarRight.active() 同步读）；宿主未
		// 暴露 active() 的旧桩回退扫 openTabs 快照（只看 mounted 会话）。
		function rpActiveTabKind() {
			try {
				if (RP.fallbackUi) return FB.open ? (FB.view === 'resource' ? RES_TAB_KIND : FB.view === 'contacts' ? CONTACT_TAB_KIND : EDGE_TAB_KIND) : null;
				const svc = sidebarRightSvc;
				if (!svc) return null;
				if (typeof svc.active === 'function') {
					const a = svc.active();
					return a && a.kind != null ? String(a.kind) : null;
				}
				const tabs = typeof svc.openTabs?.getSnapshot === 'function' ? svc.openTabs.getSnapshot() : null;
				if (Array.isArray(tabs)) {
					const sid = typeof svc.mounted?.getSnapshot === 'function' ? svc.mounted.getSnapshot() : null;
					const mine = sid == null ? tabs : tabs.filter((t) => String(t?.sessionId ?? '') === String(sid));
					if (mine.some((t) => t?.kind === RES_TAB_KIND)) return RES_TAB_KIND;
				}
			} catch { /* active probe degrades */ }
			return null;
		}
		// r35：用户收起右栏=意志，被动泵不得顶回（真机 634×657 实证：面板 surface
		// expanded=true 与 layout 轨道=关 desync，泵 openTab 单边把用户刚收起的面板
		// 拉回全屏满幅盖住全窗）。宿主 sanctioned 开合面=sidebarRightSvc.isExpanded()
		// （dsh-client-ui-sidebar-right :2244「true while expanded; false while
		// collapsed」）。被动泵（rpSync 两腿）在面板收起时跳过 openTab；显式入口
		// （入口行/联系人行/待办钮/兜底视图切换=用户意图）不带 implicit，不拦。
		function rpPanelCollapsedNow() {
			try { return sidebarRightSvc?.isExpanded?.() === false; } catch { return false; }
		}
		function rpSync() {
			try {
				// 输入=只读派生（收敛单 S4），显式选中优先于被动语境：
				// 联系人会话选中（用户显式点击）=联系人面板（含「会话」时间线）；
				// 当前会话==钉存对外会话（原生 pinned 行导航，被动语境）=工作台；
				// 其余=全关。冲突时显式选中赢——回点 pinned 行即清 THREAD（见下）。
				// r35：implicit=true 的被动调用在面板被用户收起时静默跳过（不重试不
				// toast），重开面板只由用户显式入口触发。
				if (THREAD.deviceId && THREAD.threadKey) { RP_RES_HOLD = false; if (!rpPanelCollapsedNow()) openContactPanel(THREAD.deviceId, 0, true); return; }
				// 用户显式打开资源中心（发现/能力声明等）后，右栏活动 tab=资源视图：
				// 被动同步（开合泵/钉存刷新）不得切回工作台或关闭它，直到用户显式
				// 导航（点入口/线程/pinned 行会先清 RP_RES_HOLD）或切走上下文。
				if (RP_RES_HOLD && rpActiveTabKind() === RES_TAB_KIND) return;
				RP_RES_HOLD = false;
				if (edgeCurrentNow()) { if (!rpPanelCollapsedNow()) openEdgeWorkbench(0, true); return; }
				rpCloseAll();
			} catch { /* never break the host sidebar */ }
			try { edgeContextSync(); } catch { /* r26 center ctx degrades */ }
		}
		// ── r26 edge 语境中心面（用户裁定 2026-12-30 三项，rpPumpTick 2s 派生）──
		// ① body[data-a2a-edge-ctx]：对外语境（当前会话==钉存 sid）标记——CSS 据此
		//    隐藏 composer 权限选择器（[aria-label^=访问模式]；对外预设权限固定：
		//    只限专属对外工作区、无批准放行，选择无意义；标准会话原样）。
		// ② hero 品牌化：edge 语境下的新会话 hero（探索未至之境/预览版/鱼 logo +
		//    工作区/预设两下拉）整体让位插件协作 hero（标题+身份 chip+标语），
		//    composerStack 轻度 accent 渐变 tint——一眼可辨与普通会话不同；标记打
		//    在 composerStack（data-* 属性非 React 管理面，重渲染不掉），宿主 hero
		//    与两下拉走结构后缀选择器隐藏，零 hash 前缀。标准语境宿主 hero 原样。
		// ③ 右栏默认宽度收窄：见 syncRightbarNarrow 注。
		const EDGE_HERO_TITLE = '对外协作会话';
		const EDGE_HERO_SLOGAN = '与已配对的外部智能体协作：任务、结果与文件在此交换。';
		function edgeContextSync() {
			let lit = false;
			try { lit = edgeCurrentNow(); } catch { lit = false; }
			try { if (lit) document.body?.setAttribute?.('data-a2a-edge-ctx', '1'); else document.body?.removeAttribute?.('data-a2a-edge-ctx'); } catch { /* ctx marker degrades */ }
			try { edgeHeroSync(lit); } catch { /* hero degrades */ }
			try { syncRightbarNarrow(); } catch { /* rightbar width degrades */ }
		}
		// r29 决策核（可测缝）：中区时间线是否已有消息（=hero 应让位）。
		// 探测=消息容器 class 子串家族（宿主 chat 面跨版本共有的 assistant/
		// message/bubble 词根；零 hash、多词根并集降漏判）。主区不存在=无消息。
		function edgeTimelineHasMessages(main) {
			try {
				if (!main) return false;
				return Boolean(main.querySelector('[class*="assistant"], [class*="message"], [class*="bubble"], [class*="turn"]'));
			} catch { return false; }
		}
		function edgeHeroSync(lit) {
			if (!lit) {
				// 语境退出/hero 面消失：摘标记+撤注入+断开中区 mutation 拍（零残留）。
				try { for (const el of document.querySelectorAll('[data-a2a-edge-hero-scope]')) el.removeAttribute('data-a2a-edge-hero-scope'); } catch { /* degrade */ }
				try { for (const el of document.querySelectorAll('[data-a2a-edge-hero]')) { try { el.remove(); } catch { /* already gone */ } } } catch { /* degrade */ }
					return;
			}
			const main = document.querySelector('[data-slot="main"]');
			// r29c 闭环（首过渡失效根因）：宿主首回合后会把 composer 首面换掉
			//（_composerHero 类撤除）→ stack=null 早退发生在抑制之前 → 空白期注入
			// 的 hero 成孤儿永不被撤（17:26 真机帧实证）。抑制提到载体查找之前，
			// 撤除范围=main 全域（不再依赖载体存活）；scope 标记保留（宿主面
			// 不回闪）。
			if (edgeTimelineHasMessages(main)) {
				try { for (const el of (main?.querySelectorAll('[data-a2a-edge-hero]') ?? [])) { try { el.remove(); } catch { /* already gone */ } } } catch { /* degrade */ }
				return;
			}
			// hero 载体=新会话 composerStack（_composerHero 后缀探测）；无 hero 面
			// （会话时间线已挂）即 no-op。
			const stack = main?.querySelector?.('[class*="_composerHero"]') ?? null;
			if (!stack) return;
			try { if (stack.getAttribute('data-a2a-edge-hero-scope') !== '1') stack.setAttribute('data-a2a-edge-hero-scope', '1'); } catch { /* marker degrades */ }
			try {
				if (!stack.querySelector(':scope > [data-a2a-edge-hero]')) {
					const hero = sbEl('div', 'a2a-scope a2a-edge-hero');
					hero.setAttribute('data-a2a-edge-hero', '');
					const title = sbEl('div', 'a2a-edge-hero-title');
					title.appendChild(sbEl('span', null, EDGE_HERO_TITLE));
					title.appendChild(sbEl('span', 'a2a-edge-hero-chip', OUR.label || '对外智能体'));
					hero.appendChild(title);
					hero.appendChild(sbEl('div', 'a2a-edge-hero-slogan', EDGE_HERO_SLOGAN));
					stack.insertBefore(hero, stack.firstChild ?? null);
				}
			} catch { /* hero inject degrades */ }
		}
		// ── r34 P1 渲染清洗（聊天记录语义，spec 003 §6 F4）──────────────────
		// 纯函数层（vm 级单测覆盖）：解析注入词/剥离 a2a 块/识别工作汇报。
		// DOM 层（armTimelineCleaner）只做搬移与折叠，任何解析失败=保底原文
		// （禁吞字：对端正文原文永不丢失——红线）。
		const A2A_SCHED_PREFIXES = ['（自动触发，无需人工确认）', '（自动回报，无需向对端回信）']
		// r34-P1：注入词→结构（线程 subject / 信件条目[{from,subject,body}] / 是否调度词）。
		// digest 行形态=【来自 X · 线程 T】\n主题：S\n正文：B（index.js :5855 装配）。
		function parseInjectionText(text) {
			const raw = String(text ?? '')
			const prefix = A2A_SCHED_PREFIXES.find((p) => raw.startsWith(p)) ?? null
			if (!prefix) return null
			const subject = (raw.match(/协作线程「([^」]{0,80})」/) ?? [])[1] ?? null
			const items = []
			const re = /【来自 ([^·\]]{1,40}?)(?: · 线程 ([0-9a-f]{1,16}))?】(?:\n主题：([^\n]{0,120}))?\n正文：([\s\S]*?)(?=\n【来自 |$)/g
			let m
			while ((m = re.exec(raw)) !== null) {
				const body = String(m[4] ?? '').trim()
				if (body) items.push({ from: String(m[1] ?? '').trim(), thread: String(m[2] ?? '').trim(), subject: String(m[3] ?? '').trim(), body })
			}
			return { prefix, subject, items, raw }
		}
		// r34-P1：剥离 ```a2a 块（展示层禁裸 JSON；发送链 parseA2aBlock 不受影响）。
		function stripA2aBlocks(text) {
			const raw = String(text ?? '')
			const stripped = raw.replace(/```a2a[\s\S]*?```/g, '').replace(/\n{3,}/g, '\n\n').trim()
			return { stripped, hadBlock: stripped !== raw }
		}
		// r34-P1：工作汇报识别（模型「已处理…这条消息」腔，r31 实证形态）。
		// r34 钉板：我方智能体对来去信的转述腔（「已回复…的来信」「回执 envelopeId」）
		// 同属处理轨迹——绝不允许以正文气泡出现在转录里。
		function isWorkReport(text) {
			const t = String(text ?? '')
			return /已处理[「"][^\n]{1,80}[」"]这条消息/.test(t) || ((/^已处理/).test(t.trim()) && /信封号 m-/.test(t))
				|| /已回复[「"][^\n]{1,40}[」"]的来信/.test(t) || /回执 envelopeId m-/.test(t)
				|| /发来了?[^，\n]{0,12}回信（线程/.test(t) || /这封回信属于结果回报/.test(t)
		}
		// 0.2.21 联系窗「纯收执/不回信」回合判据（保守，可读性核）：
		// 现象（0.2.20 真机）：来信逐字行下面紧接一大段模型腔——「X 已回复「…」：…
		// 这封回复属于收妥回执，已经由直达信道送达对方；我不需要再代发，也不需要
		// 回信，本轮没有回信。」——纯声明，无信息增量。
		// 判据必须同时满足（缺一不折，宁可多显原文）：
		//   ① 明确不回信声明：本轮（也）没有回信 / 不需要（再）回信|回复|再发|代发|发信 /
		//      无需（再）回信|回复|再发|代发|发信 / 不必（再）回信|回复 / 没有必要回信；
		//   ② 回执语境：回执 / 收妥 / 收受 / 已回复 / 已确认收到 / 确认收到 / 已收到 / 收信正常；
		//   ③ 无问句（?/？）——含问句=在向用户征询，按有内容保留；
		//   ④ 不含夹带话题/请求词（另外/此外/但是/不过/仍在等/还在等/待处理/请你/
		//      建议你/需要你）——夹带其他事项=有内容，原样保留；
		//   ⑤ 长度 ≤ 500 字（长文本可能夹带真实内容）；
		//   ⑥ 调用方另验：该回合已渲染来信逐字行（data-a2a-letter-in / data-a2a-letter-rows）
		//      且回合内无工具调用（data-chat-flow-kind="tool-call"）。
		// 0.2.21 用户反馈对齐宿主原生：纯收执本地回合默认只留一个原生样式折叠栏
		// （文字+角标，无边框无底色），位于原文上方、明确归属「本机处理」；宿主原生
		// 「已完成，用时 N 秒」栏在这个回合隐藏（避免被误读成对端的思考过程）。
		const RECEIPT_CHIP_LABEL = '本机处理 · 已收对端回执 · 无需回复';
		function isReceiptAckText(text) {
			const t = String(text ?? '').replace(/\s+/g, ' ').trim();
			if (!t || t.length > 500) return false;
			if (/[?？]/.test(t)) return false;
			if (/(另外|此外|但是|不过|仍在等|还在等|待处理|请你|建议你|需要你)/.test(t)) return false;
			const noReply = /(本轮(也)?没有回信|不需要(再)?(回信|回复|再发|代发|发信)|无需(再)?(回信|回复|再发|代发|发信)|不必(再)?(回信|回复)|没有(需要|必要)回信)/.test(t);
			if (!noReply) return false;
			return /(回执|收妥|收受|已回复|已确认收到|确认收到|已收到|收信正常)/.test(t);
		}
		// r34-P1：DOM 层——观察 [data-slot=main]，清洗注入词/汇报气泡。
		// 幂等标记 data-a2a-cleaned；失败=元素原样保留（禁吞字）。
		// r34-D1（裁决 2026-12-30）：卡片形态彻底退场——调度/工作汇报原文整体
		// 隐藏，行级伪元素 chip「调度记录 N 条（自动触发）」承载计数，点击展开
		// 原文；裸 a2a JSON 代码块（pre/code/md-code-block）整块隐藏。
		function cleanTimelineNode(el, role) {
			try {
				if (!el) return
				// r35-C（§12.9 用户令：rail 窗原生显示，不加逻辑）+ r35-D（2026-12-31
				// 真双机实锤断令：联系人窗「已完成，用时 1 秒」空壳=旧拍把模型回答整条
				// 折没的存量；用户裁定「对方原始回答/我方思考过程原生显示」）——历史
				// worklog 毒标自愈摘除扩到 rail+联系人窗两窗（旧拍折掉的模型回答恢复
				// 显示），必须在 cleaned 幂等豁免之前（带 worklog 的节点同时带 cleaned，
				// 晚于此永远走不到）。schedule 标记（插件注入原文）不受影响，照旧折叠。
				if ((role === 'rail' || role === 'contact') && el.getAttribute?.('data-a2a-worklog') === '1') {
					el.removeAttribute('data-a2a-worklog')
					el.removeAttribute('data-a2a-cleaned') // 解除幂等豁免，节点恢复原生渲染
				}
				if (el.getAttribute?.('data-a2a-cleaned') === '1') return
				// r34-D17b（P0-1）：清洗只准作用于会话时间线子树——宿主其它页
				// （插件/自动化/发现）的容器一律不标（此前插件卡容器被误标毒隐藏）。
				if (!el.closest?.('[data-slot="conversation.chat.flow"], [data-slot="main.conversation"], [data-slot="conversation"], [class*="_scrollBody"]')) return
				const text = (el.innerText ?? el.textContent ?? '')
				if (!text) return
				// r34-D14（用户实锤 2026-12-31）：容器禁标——宿主结构变异时调度/
				// 汇报文本会直挂会话容器下，标容器=折叠 CSS 级联隐藏整条时间线
				// （中区只剩一颗 chip，用户被迫先点「收起/展开」才能看）。凡槽容器
				// 或含消息行的元素一律不标，标记只落叶子。
				if (el.matches?.('[data-slot]') || el.querySelector?.('[data-slot="conversation.chat.node"], [data-slot="main"], [data-slot^="main."], [data-slot^="conversation"]')) return
				// 最内层原则：容器与气泡同文时只标最内层（bench 实证外层容器
				// （scroll/column 等）文本同含前缀——标外层会把整条时间线折叠）。
				const hasInner = (test) => {
					for (const c of (el.querySelectorAll?.('[class*="message"], [class*="bubble"], [class*="turn"]') ?? [])) {
						if (c !== el && test(String(c.innerText ?? c.textContent ?? ''))) return true
					}
					return false
				}
				const inj = parseInjectionText(text)
				if (inj) {
					if (hasInner((t) => parseInjectionText(t) != null)) return
					el.setAttribute('data-a2a-cleaned', '1')
					el.setAttribute('data-a2a-schedule', '1')
					return // 呈现交折叠 chip（applyFoldGroups），原文保留在 DOM（点开展开）
				}
				if (isWorkReport(text)) {
					// r35-C（§12.9）：rail 窗不再把「汇报腔」折进处理轨迹——模型回复
					// （思考/工具/回答）宿主怎么渲染就怎么显示，零改写。
					// r35-D（真双机断令）：联系人窗同理——对端原话与本机模型回答都
					// 原生完整显示（用户：「看到对方回复的消息应该就是对方模型的原始
					// 回答」「我方的思考过程原生显示，不需要多加任何逻辑」），空壳不再
					// 新产；调度折叠只属旧格式注入原文（A2A_SCHED_PREFIXES 门），不受此影响。
					if (role === 'rail' || role === 'contact') return
					if (hasInner((t) => isWorkReport(t))) return
					el.setAttribute('data-a2a-cleaned', '1')
					el.setAttribute('data-a2a-worklog', '1')
					return
				}
	} catch { /* 保底：清洗失败=原样显示（禁吞字红线） */ }
		}
		// r34-D1：折叠分组——把标记节点归属到消息行（chat.node），行级 chip 计数。
		// r35 缺陷2 修订（用户令：看得见就必须点得中；伪元素=0×0 假元素真鼠标点不
		// 中，走查线实拍穿透）：chip 改为真实 button.a2a-fold-chip 挂行尾（有盒模型/
		// 可聚焦/elementFromPoint 可命中），点击翻 data-a2a-foldopen。宿主 chat.node
		// 行 display:contents（真机实测），行自身零盒——chip 是行内唯一真实可点面。
		// childList 触碰面=仅自有 chip 一个节点；宿主 React 重渲染摘除→cleanSweep
		// 下一拍幂等重挂（既有 observer 自愈路径，非新增状态机）。
		function foldChipOf(row) {
			try {
				const kids = row?.children;
				if (kids) for (const c of kids) {
					const cls = typeof c.className === 'string' ? c.className : String(c.className ?? '');
					if (cls.split(/\s+/).includes('a2a-fold-chip')) return c;
				}
			} catch { /* stub degrade */ }
			return null;
		}
		function removeFoldChip(row) {
			try {
				const chip = foldChipOf(row);
				if (!chip) return;
				if (chip.parentElement === row && typeof row.removeChild === 'function') row.removeChild(chip);
				else if (typeof chip.remove === 'function') chip.remove();
				else if (typeof chip.parentElement?.removeChild === 'function') chip.parentElement.removeChild(chip);
			} catch { /* best-effort */ }
		}
		function ensureFoldChip(row, text) {
			let chip = foldChipOf(row);
			if (!chip) {
				chip = document.createElement('button');
				chip.type = 'button';
				chip.className = 'a2a-fold-chip';
				chip.addEventListener('click', (e) => {
					try {
						e.stopPropagation();
						const r = (typeof chip.closest === 'function' && chip.closest('[data-a2a-foldwrap]')) || row;
						const open = r.getAttribute('data-a2a-foldopen') === '1';
						const next = open ? '0' : '1';
						r.setAttribute('data-a2a-foldopen', next);
						chip.setAttribute('data-open', next);
						chip.setAttribute('aria-expanded', next === '1' ? 'true' : 'false');
						chip.textContent = next === '1' ? '收起' : (r.getAttribute('data-a2a-foldtext') || text);
					} catch { /* chip toggle never throws */ }
				});
				row.appendChild(chip); // 行尾插入（display:contents 行内=flowItem 流末，视觉同旧 ::after 位）
			}
			const open = row.getAttribute('data-a2a-foldopen') === '1';
			chip.setAttribute('data-open', open ? '1' : '0');
			chip.setAttribute('aria-expanded', open ? 'true' : 'false');
			chip.title = '已折叠——点击展开/收起协议原文';
			chip.textContent = open ? '收起' : text;
			return chip;
		}
		function applyFoldGroups(rootEl) {
			try {
				const rows = new Set()
				// r34-D14：毒标清扫——容器级 fold/schedule/worklog 标记退场（历史
				// 毒 DOM 自愈；行级标记 chat.node 不受影响）。
				for (const bad of (rootEl.querySelectorAll?.('[data-slot][data-a2a-foldwrap]:not([data-slot="conversation.chat.node"]), [data-slot][data-a2a-schedule="1"]:not([data-slot="conversation.chat.node"]), [data-slot][data-a2a-worklog="1"]:not([data-slot="conversation.chat.node"])') ?? [])) {
					for (const a of ['data-a2a-foldwrap', 'data-a2a-foldtext', 'data-a2a-foldopen', 'data-a2a-schedule', 'data-a2a-worklog', 'title']) bad.removeAttribute(a)
					for (const c of (bad.querySelectorAll?.('.a2a-fold-chip') ?? [])) { try { if (typeof c.remove === 'function') c.remove(); } catch { /* sweep never throws */ } }
				}
				for (const n of (rootEl.querySelectorAll?.('[data-a2a-schedule="1"], [data-a2a-worklog="1"]') ?? [])) {
					// r34-D14：无行归属=fail-open 显示原文（禁吞字红线）——不再兜底
					// 抬升容器（旧 `?? n.parentElement ?? n` 会把 foldopen=0 抬上会话
					// 容器，CSS 级联隐藏全部行）。
					const row = n.closest?.('[data-slot="conversation.chat.node"]')
					if (!row || row.nodeType !== 1) {
						n.removeAttribute('data-a2a-schedule')
						n.removeAttribute('data-a2a-worklog')
						const orphanWrap = n.closest?.('[data-a2a-foldwrap]')
						if (orphanWrap) removeFoldChip(orphanWrap) // r35：标记退场则 chip 同步退场
						continue
					}
					rows.add(row)
				}
				for (const row of rows) {
					const schedRoots = [...(row.querySelectorAll?.('[data-a2a-schedule="1"]') ?? [])].filter((n) => !(n.parentElement?.closest?.('[data-a2a-schedule="1"]')))
					const workRoots = [...(row.querySelectorAll?.('[data-a2a-worklog="1"]') ?? [])].filter((n) => !(n.parentElement?.closest?.('[data-a2a-worklog="1"]')))
					const parts = []
					if (schedRoots.length) parts.push('调度记录 ' + schedRoots.length + ' 条（自动触发）')
					if (workRoots.length) parts.push('处理轨迹 ' + workRoots.length + ' 条')
					if (!parts.length) {
						// r35-C：标记清空的行连 fold 属性一起退场（rail 窗摘 worklog 后，
						// 旧折行整行恢复原生显示，不留 stale foldtext/foldopen 假面）。
						for (const a of ['data-a2a-foldwrap', 'data-a2a-foldtext', 'data-a2a-foldopen', 'title']) row.removeAttribute(a)
						removeFoldChip(row)
						continue
					}
					if (!row.getAttribute('data-a2a-foldtext')) row.setAttribute('data-a2a-foldopen', '0')
					row.setAttribute('data-a2a-foldwrap', '')
					row.setAttribute('data-a2a-foldtext', parts.join(' · '))
					ensureFoldChip(row, parts.join(' · ')) // r35：真实可点 chip（计数变化即刷新文本）
				}
				// r35：孤儿 chip 清扫——行级 fold 标记已退场（信件行/fail-open/宿主重渲染）
				// 而 chip 残留的行，摘 chip（分层≠残留假面）。
				for (const chip of (rootEl.querySelectorAll?.('.a2a-fold-chip') ?? [])) {
					try {
						const owner = typeof chip.closest === 'function' ? chip.closest('[data-a2a-foldwrap]') : null
						const holder = owner ?? chip.parentElement
						if (!holder) { if (typeof chip.remove === 'function') chip.remove(); continue }
						const alive = owner?.getAttribute?.('data-a2a-foldtext')
							&& (owner.querySelectorAll?.('[data-a2a-schedule="1"], [data-a2a-worklog="1"]') ?? []).length > 0
						if (!alive) removeFoldChip(holder)
					} catch { /* sweep never throws */ }
				}
				// r35-C：stale fold 行清扫——行上有 fold 属性而标记已清空（rail 摘
				// worklog/信件行退场），连属性带 chip 整体退场（不留假面）。
				for (const row of (rootEl.querySelectorAll?.('[data-a2a-foldwrap]') ?? [])) {
					try {
						if ((row.querySelectorAll?.('[data-a2a-schedule="1"], [data-a2a-worklog="1"]') ?? []).length > 0) continue
						if (row.getAttribute?.('data-a2a-schedule') === '1' || row.getAttribute?.('data-a2a-worklog') === '1') continue // 行级自身标记（非 chat.node 容器，毒标清扫另管）
						for (const a of ['data-a2a-foldwrap', 'data-a2a-foldtext', 'data-a2a-foldopen', 'title']) row.removeAttribute(a)
						removeFoldChip(row)
					} catch { /* sweep never throws */ }
				}
			} catch { /* fold best-effort */ }
		}
		// r34-D6：气泡头部（mock 语义）——圆徽头像+名头。只写属性，零 childList；
		// 呈现全交 CSS 伪元素。侧=宿主 userStack 判自我；其余=对端。
		const A2A_HEAD_STATE = { peerName: '对外智能体' }
		function applyBubbleHeads(rootEl) {
			try {
				// r34-D6（真机实测修）：对端正文容器=markdown root（无 bubble 类）——
				// 改按消息条目（flowItem/chat.node）扫描：side 由 userStack 判定，
				// 名头挂正文体（bubble ∪ markdown 容器），圆徽挂条目。
				const main = rootEl.matches?.('[data-slot="main"]') ? rootEl : (rootEl.closest?.('[data-slot="main"]') ?? rootEl)
				const items = main.querySelectorAll?.('[class*="flowItem"], [data-slot="conversation.chat.node"]') ?? []
				for (const item of items) {
					const isUser = Boolean(item.querySelector?.('[class*="userStack"], [class*="userRow"]'))
					const name = isUser ? String(OUR.label || '我') : (String(THREAD.displayName ?? '').trim() || A2A_HEAD_STATE.peerName || '对外智能体')
					const body = item.querySelector?.('[class*="bubble"]')
						|| item.querySelector?.('[class*="markdown"]')?.closest('[class*="_root"], [class*="body"], div')
					if (!body || body === item) continue
					// r34 用户新令（2026-12-31）：气泡内不放头像圆徽。
					// r34 用户微调令（2026-12-31）：我方气泡零名头——右对齐+配色已
					// 足区分；只对端来信挂「对端名」头。历史毒 attr 自愈清除。
					if (isUser) {
						item.setAttribute('data-a2a-headside', 'self')
						if (body.getAttribute('data-a2a-head') || body.getAttribute('data-a2a-headname')) {
							body.removeAttribute('data-a2a-head')
							body.removeAttribute('data-a2a-headname')
						}
						continue
					}
					// r34 用户微调令补充（2026-12-31 真机归因）：非用户行=我方智能体
					// 的转述/应答声——真对端来信只以引文活在转述内（无独立气泡），
					// 挂对端名=把我方的话署对方的名（用户实锤的错位归属）。故零名头。
					item.setAttribute('data-a2a-headside', 'assist')
					if (body.getAttribute('data-a2a-head') || body.getAttribute('data-a2a-headname')) {
						body.removeAttribute('data-a2a-head')
						body.removeAttribute('data-a2a-headname')
					}
				}
			} catch { /* head best-effort */ }
		}
		// r34-D17b（用户令 2026-12-31「都属于废话」）：上下文策略注记整体退场，
		// 存量节点自愈摘除。
		function applyComposerNote(rootEl) {
			try {
				const note0 = document.getElementById('a2a-ctx-note')
				if (note0) note0.remove()
			} catch { /* note best-effort */ }
		}
		let CLEAN_MO = null
		let CLEAN_DEBOUNCE = null
		// r34-D15 钉板转录就地呈现（协调线验收格 2026-12-31）：联系人会话中区=
		// 信件转录为主——对端来信行（【来自 X · 线程 T】主题：…正文：…）就地
		// 转对端气泡呈现（左对齐+对端名头，永不折叠）；我方模型转述/汇报行（assistant 行正文）全
		// 部折进处理轨迹 chip，绝不以正文露面。门控=仅协作会话（threadBound）。
		// 零宿主 React 结构假设：只拆纯文本节点+写 attr，宿主重渲染即自愈重拆。
		function applyPinboard(rootEl) {
			try {
				const mainEl = rootEl.matches?.('[data-slot="main"]') ? rootEl : (rootEl.closest?.('[data-slot="main"]') ?? rootEl)
				if (!mainEl) return
				const curSid = (() => { try { return String(currentSessionIdNow() ?? '') } catch { return '' } })()
				if (!curSid || !(SB.threadBound?.has?.(curSid))) return
				const rows = [...(mainEl.querySelectorAll?.('[data-slot="conversation.chat.node"]') ?? [])]
				const rowCount = rows.length
				if (!rowCount) return
				// r34-D17 分帧：行游标预算 60/tick（textContent 全文正则+innerText
				// 行走查都是重操作，大会话必须渐进完成）
				for (let k = 0; k < Math.min(60, rowCount); k++) {
					const row = rows[PIN_CUR % rowCount]
					PIN_CUR++
					const parsed = parseInjectionText(String(row.textContent ?? ''))
					if (parsed && parsed.items?.length) {
						// 信件行：退场一切折叠，就地转对端信件气泡。
						for (const a of ['data-a2a-foldwrap', 'data-a2a-foldtext', 'data-a2a-foldopen', 'title']) row.removeAttribute(a)
						removeFoldChip(row) // r35：折叠 chip 同步退场（信件行永不折叠）
						row.setAttribute('data-a2a-letter', 'peer')
						row.setAttribute('data-a2a-headside', 'peer')
						const fromName = String(parsed.items[0]?.from || THREAD.displayName || '对外智能体').slice(0, 24)
						const body = row.querySelector('[class*="bubble"]')
							|| row.querySelector('[class*="markdown"]')?.closest('[class*="_root"], [class*="body"], div') || row
						body.setAttribute('data-a2a-head', 'peer')
						body.setAttribute('data-a2a-headname', fromName)
						// 折标退场（信件行显示权归投影容器；RPC 失败兜底时此行整行可见）
						for (const m of (row.querySelectorAll('[data-a2a-schedule="1"], [data-a2a-worklog="1"]') ?? [])) {
							m.removeAttribute('data-a2a-schedule')
							m.removeAttribute('data-a2a-worklog')
						}
						// r34-D16b 安全修正：禁拆宿主 React 文本节点——D16 首版在
						// _plainRun_ 叶子里拆 wrapper/lettercore，宿主重渲染撞注入
						// span 抛错→React 整页恢复重载→webview 导航循环（真机实锤）。
						// 投影容器已盖住时间线，行内 wrapper 噪音仅在 RPC 失败兜底可见。
						continue
					}
					// 0.2.21 可读性核修订（r38）：旧拍这里把联系人窗全部 assistant 行
					// 一律标 worklog 折进「处理轨迹 N 条」chip——与 r35-D「本机模型回答
					// 原生完整显示」冲突（真机 2026-01-01 实锤：Q14 等近 8 条模型回答被
					// 折成 chip 未露面）。现改为零新标记：纯收执/不回信回合由
					// applyContactReceiptFold 折成专用弱化行「已收对端回执 · 无需回复」
					// （原文保留可展开），真实有内容的模型回复原样显示。历史毒标由
					// cleanTimelineNode 的 rail/contact 自愈分支摘除。
				}
			} catch { /* pinboard best-effort */ }
		}
		// ── r36 联系人窗直接对话增强（Next flow DOM，0.2.14）────────────────────
		// 背景：Next 宿主把直发/来信渲染为原生 flow item（user/turn-process/turn-trigger），
		// 0.2.9 起服务端不再写 letter_out/letter_in 会话事件，客户端 letter 行不生效。
		// 本增强只作用联系人窗（role==='contact'），只写自有追加节点/自有 attr，
		// 不拆宿主 React 文本节点（D16 教训）、解析失败不隐藏宿主节点（不吞字）。
		// ① 直发空 blocked 回合：user 气泡同 turn 若只有「已完成，用时 N 秒」脚注、
		//    无模型内容（assistant-step 非空 / tool-call）→ 隐藏该 turn-process 空壳。
		// ② 直发状态文字：user 气泡文本精确匹配 lettersForPeer out 信件 body 且该 turn
		//    无模型回复 → 在时间左侧追加与时间同样式的纯文字「已入队/已送达」。
		// ③ 来信 wake 卡：展开读 pre[data-context-text] 的【来自 X】主题/正文块，渲染自有
		//    逐字信件行（data-a2a-letter-in），隐藏宿主通用折叠卡；解析不出则保持原样。
		const LETTER_ENH = { dev: '', at: 0, pending: false, sig: '', out: [], ok: false };
		function contactDeviceForSid(sid) {
			try {
				const idx = SB.lastIdx;
				const items = Array.isArray(idx?.items) ? idx.items : (Array.isArray(idx) ? idx : []);
				const s = String(sid ?? '');
				const hit = items.find((it) => String(it?.collabSessionId ?? '') === s || String(it?.sessionId ?? '') === s);
				const dev = String(hit?.peerDeviceId ?? hit?.deviceId ?? hit?.fromDeviceId ?? '');
				if (dev) return dev;
			} catch { /* fallthrough */ }
			try { if (THREAD?.deviceId) return String(THREAD.deviceId) } catch { /* none */ }
			return '';
		}
		function letterOutLabel(l) {
			if (String(l?.status ?? '') === 'queued') return LETTER_CHIP_OUT.queued;
			return LETTER_CHIP_OUT.delivered;
		}
		function parseWakeLetterText(text) {
			// 两种宿主 wake 文本：A=长信【来自 X】/主题：/正文：；B=回复回执
			// 【来自 X · 回复「主题」】+ 正文。尾随「上面是 X 发来的消息…」指令剥掉。
			let src = String(text ?? '').replace(/\r\n/g, '\n');
			src = src.replace(/\n\s*上面是 [^\n]{0,160}发来的消息[^\n]*$/, '');
			const out = [];
			for (const raw of src.split(/(?=【来自 )/)) {
				const seg = String(raw).trim();
				if (!seg.startsWith('【来自 ')) continue;
				let m = /^【来自 ([^】\n·]{1,80})】\n(?:主题：([^\n]*)\n)?正文：([\s\S]+)$/.exec(seg);
				let from = '', subject = '', body = '';
				if (m) { from = m[1].trim(); subject = String(m[2] ?? '').trim(); body = m[3]; }
				else {
					m = /^【来自 ([^】\n·]{1,80})\s*·\s*回复「([\s\S]*?)」】\n([\s\S]+)$/.exec(seg);
					if (m) { from = m[1].trim(); subject = m[2].trim(); body = m[3]; }
				}
				body = String(body ?? '').replace(/\s+$/, '');
				if (!from || !body) return [];
				out.push({ from, subject, body });
			}
			return out;
		}
		// 0.2.21（用户反馈 Q15 无头回信）：来信归属提示纯函数。
		// 背景：联系人会话是「同对端全线程聚合窗」（r34-P3），rail（对外智能体会话）
		// 里 a2a_send 发起的任务线程（如 e6342b19 / 联测-Q15-054816）对端回信唤醒到
		// 聚合会话，联系窗里没有对应去信气泡 → 看起来像无头回信。
		// 判据：回信主题去掉「回复：/Re:」前缀得 base → 在去信集合里找原请求
		// （主题精确=base 优先，其后前缀匹配）；若原请求正文在联系窗用户气泡里可见
		// （=本窗直发），则属完整一来一往，不加注；不可见 → 返回归属注记
		// 「回复原请求「…」· 该请求由「对外智能体」会话发出，不在本窗」。
		function stripReplySubject(s) {
			return String(s ?? '').replace(/^\s*(回复|Re|RE)\s*[:：]\s*/i, '').trim();
		}
		function letterInOriginNote(block, outLetters, visibleBodies) {
			const subj = String(block?.subject ?? '').trim();
			if (!subj) return null;
			const base = stripReplySubject(subj).slice(0, 40);
			if (!base) return null;
			const outs = Array.isArray(outLetters) ? outLetters : [];
			const byExact = outs.filter((l) => String(l?.subject ?? '').trim() === base);
			const byPrefix = outs.filter((l) => {
				const os = String(l?.subject ?? '').trim();
				return os !== base && os.startsWith(base);
			});
			const hit = (byExact.length ? byExact : byPrefix).slice(-1)[0] ?? null;
			if (!hit) return null;
			const body = String(hit.body ?? '').trim();
			if (body && visibleBodies && typeof visibleBodies.has === 'function' && visibleBodies.has(body)) return null;
			return '原请求由「对外智能体」会话发起，不在本窗（详见该会话任务）';
		}
		function renderWakeLetterRows(blocks, timeText) {
			const wrap = document.createElement('div');
			wrap.setAttribute('data-a2a-letter-rows', '1');
			for (const b of blocks) {
				const row = document.createElement('div');
				row.setAttribute('data-a2a-letter-in', '1');
				if (b.originNote) row.setAttribute('data-a2a-letter-origin', '1');
				row.style.cssText = 'margin:6px 0 0;padding:8px 12px;border-radius:10px;background:var(--dsw-alias-quote-bg, rgba(128,128,138,.12));max-width:86%;font-size:13.5px;line-height:1.55;box-sizing:border-box;';
				const head = document.createElement('div');
				head.style.cssText = 'display:flex;align-items:baseline;gap:6px;font-weight:600;font-size:12.5px;color:var(--dsw-alias-label-primary, var(--a2a-ink, #1a1a1e));margin-bottom:2px;';
				const fromEl = document.createElement('span');
				fromEl.textContent = '【来自 ' + String(b.from).slice(0, 24) + '】';
				head.appendChild(fromEl);
				// 0.2.23 用户样式令：对端来信时间不放卡片头部行内，移到卡片下方左对齐，
				// 格式/字号/颜色与我方去信下方时间（「已送达 14:43」去掉「已送达」）一致。
				row.appendChild(head);
				if (b.subject) {
					const sub = document.createElement('div');
					sub.style.cssText = 'font-size:12.5px;color:var(--dsw-alias-label-tertiary, rgba(128,128,138,.8));margin-bottom:4px;';
					sub.textContent = '主题：' + b.subject;
					row.appendChild(sub);
				}
				if (b.originNote) {
					// 0.2.21（用户反馈 Q15 无头回信）：回信原请求不在本窗直发气泡时，
					// 明示原请求主题与来源会话，不出现「不知道回的是哪条」的无头回信。
					const org = document.createElement('div');
					org.setAttribute('data-a2a-letter-origin-note', '1');
					org.style.cssText = 'font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-tertiary, rgba(128,128,138,.78));margin-bottom:4px;';
					org.textContent = b.originNote;
					row.appendChild(org);
				}
				const bodyEl = document.createElement('div');
				bodyEl.style.cssText = 'white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-primary, var(--a2a-ink, #1a1a1e));';
				bodyEl.textContent = b.body;
				row.appendChild(bodyEl);
				wrap.appendChild(row);
				if (timeText) {
					const t = document.createElement('div');
					t.setAttribute('data-a2a-letter-time', '1');
					t.style.cssText = 'display:block;margin:4px 0 0 2px;padding:0;font-size:13px;line-height:24px;font-weight:400;color:var(--dsw-alias-label-tertiary, rgba(129,133,140,.92));white-space:nowrap;';
					t.textContent = timeText;
					wrap.appendChild(t);
				}
			}
			return wrap;
		}
		function applyContactLetterRows(mainEl) {
			try {
				const cards = mainEl.querySelectorAll?.('[data-chat-flow-kind="turn-trigger"] section[data-turn-trigger]') ?? [];
				// 本窗可见的去信原话（用户气泡）集合——归属注记判「原请求是否在本窗可见」
				const visibleOutBodies = new Set([...(mainEl.querySelectorAll?.('[data-chat-flow-kind="user"] [class*="bubble"]') ?? [])]
					.map((b) => String(b?.innerText ?? b?.textContent ?? '').trim()).filter(Boolean));
				let budget = 40;
				for (const section of cards) {
					if (budget-- <= 0) break;
					const nodeDiv = section.closest?.('[data-slot="conversation.chat.node"]') ?? section.parentElement;
					if (!nodeDiv) continue;
					// 0.2.19 修复（真机 05:35 实锤）：同一 flowItem 出现重复逐字信件行——
					// 宿主重渲染/多 section 复审时旧 wrap 可能不在 :scope 直系（或换位），
					// 旧清理只删 :scope > 漏删 → 每拍再 append 一份。改为子树全量收集 +
					// 同内容幂等（已有同文 wrap 只隐藏 section，不追加）。
					const existingWraps = [...(nodeDiv.querySelectorAll?.('[data-a2a-letter-rows]') ?? [])];
					if (section.getAttribute('data-a2a-wake-hidden') === '1') {
						if (existingWraps.length > 1) {
							const seen = new Set();
							for (const w of existingWraps) {
								const t = String(w.textContent ?? '');
								if (seen.has(t)) w.remove(); else seen.add(t);
							}
						}
						continue;
					}
					const btn = section.querySelector?.('button[aria-controls]') ?? section.querySelector?.('button');
					const expanded = btn?.getAttribute?.('aria-expanded') === 'true';
					if (!expanded) {
						if (section.getAttribute('data-a2a-wake-click') !== '1') {
							section.setAttribute('data-a2a-wake-click', '1');
							try { btn?.click?.(); } catch { /* expand best-effort */ }
						}
						continue;
					}
					const pre = section.querySelector?.('[data-context-text]') ?? section.querySelector?.('pre');
					const text = String(pre?.textContent ?? '');
					if (!text.trim()) continue;
					const blocks = parseWakeLetterText(text);
					if (!blocks.length) { section.setAttribute('data-a2a-wake-parsefail', '1'); continue; }
					for (const b of blocks) {
						try { b.originNote = letterInOriginNote(b, LETTER_ENH.out, visibleOutBodies) ?? ''; } catch { b.originNote = ''; }
					}
					section.removeAttribute('data-a2a-wake-parsefail');
					const timeText = String(section.querySelector?.('time')?.textContent ?? '').trim();
					const rowsWrap = renderWakeLetterRows(blocks, timeText);
					const sameText = String(rowsWrap.textContent ?? '');
					const dup = existingWraps.find((w) => w.isConnected !== false && String(w.textContent ?? '') === sameText);
					if (dup) {
						for (const old of existingWraps) if (old !== dup) old.remove();
						section.setAttribute('data-a2a-wake-hidden', '1');
						continue;
					}
					for (const old of existingWraps) old.remove();
					nodeDiv.appendChild(rowsWrap);
					section.setAttribute('data-a2a-wake-hidden', '1');
				}
			} catch { /* letter rows best-effort */ }
		}
		function applyDirectLetterStatus(mainEl, sid) {
			try {
				const items = [...(mainEl.querySelectorAll?.('[data-chat-node-key][data-chat-flow-kind]') ?? [])];
				if (!items.length) return;
				const byTurn = new Map();
				for (const el of items) {
					const t = el.getAttribute('data-chat-turn');
					if (!t) continue;
					const kind = el.getAttribute('data-chat-flow-kind');
					let rec = byTurn.get(t);
					if (!rec) { rec = { proc: null, model: false }; byTurn.set(t, rec); }
					if (kind === 'turn-process') rec.proc = el;
					// 0.2.21：模型内容判定用 textContent（纯收执折叠用 CSS 隐藏原文后
					// innerText 为空 → 旧判据把有模型回复的回合误判空壳，连本机处理栏
					// 一起 display:none——真机实拍实锤，改读 textContent 不受显隐影响）
					if (kind === 'assistant-step') { if (String(el.textContent ?? el.innerText ?? '').trim()) rec.model = true; }
					if (kind === 'tool-call') rec.model = true;
				}
				for (const rec of byTurn.values()) {
					if (rec.proc) {
						if (!rec.model) rec.proc.setAttribute('data-a2a-empty-turn', '1');
						else rec.proc.removeAttribute('data-a2a-empty-turn');
					}
				}
				// 直发状态 chip：需 lettersForPeer out 信件集
				const dev = contactDeviceForSid(sid);
				if (!dev || dev.length < 8) return;
				const now = Date.now();
				if (LETTER_ENH.dev !== dev || now - LETTER_ENH.at > 2500) {
					if (!LETTER_ENH.pending) {
						LETTER_ENH.pending = true;
						const devReq = dev;
						Promise.resolve().then(() => SB.call('lettersForPeer', devReq)).then((r) => {
							const letters = Array.isArray(r?.letters) ? r.letters : [];
							const out = letters.filter((l) => l && l.dir === 'out');
							const sig = out.map((l) => String(l.id) + ':' + String(l.status)).join('|');
							LETTER_ENH.dev = devReq;
							LETTER_ENH.at = Date.now();
							LETTER_ENH.out = out;
							LETTER_ENH.ok = Boolean(r?.ok);
							if (sig !== LETTER_ENH.sig) { LETTER_ENH.sig = sig; try { scheduleCleanBeat(); } catch { /* next beat */ } }
						}).catch(() => { LETTER_ENH.dev = devReq; LETTER_ENH.at = Date.now(); }).finally(() => { LETTER_ENH.pending = false; });
					}
					if (!LETTER_ENH.out.length) return;
				}
				if (LETTER_ENH.dev !== dev || !LETTER_ENH.out.length) return;
				for (const el of items) {
					if (el.getAttribute('data-chat-flow-kind') !== 'user') continue;
					const t = el.getAttribute('data-chat-turn');
					const rec = t ? byTurn.get(t) : null;
					if (rec && rec.model) continue; // 真实模型回合不是直发
					const bubble = el.querySelector?.('[class*="bubble"]');
					const txt = String(bubble?.innerText ?? '').trim();
					if (!txt) continue;
					let hit = null;
					for (const l of LETTER_ENH.out) {
						if (String(l.body ?? '').trim() === txt) hit = l;
					}
					if (!hit) continue;
					const outKey = hit.status === 'queued' ? 'queued' : 'delivered';
					// 0.2.21 用户样式令：纯文字、与时间同样式，放在时间左侧（如「已送达 13:35」）；
					// 去掉「直达对端 · 」前缀与胶囊框/背景/边框。
					const label = letterOutLabel(hit);
					const nodeDiv = el.querySelector?.('[data-slot="conversation.chat.node"]') ?? (el.matches?.('[data-slot="conversation.chat.node"]') ? el : null);
					if (!nodeDiv) continue;
					// 0.2.21（用户反馈）：「直达对端 · 已送达」不单独占一行——挂进宿主用户行
					// actions 容器与时间/复制钮同一行（时间右侧），纵向高度不增。旧版独立行
					// wrapper 自愈摘除；宿主无 actions 容器时回落旧形态。
					const actionsEl = el.querySelector?.('[class*="_actions"]') ?? null;
					let chip = el.querySelector?.('.a2a-direct-chip') ?? null;
					const oldWrap = nodeDiv.querySelector?.(':scope > [data-a2a-direct-chip]') ?? null;
					if (oldWrap) {
						if (!chip) { const c2 = oldWrap.querySelector?.('.a2a-direct-chip'); if (c2) chip = c2; }
						oldWrap.remove?.();
					}
					if (actionsEl) {
						if (!chip) { chip = document.createElement('span'); chip.className = 'a2a-direct-chip'; }
						if (chip.parentElement !== actionsEl || actionsEl.firstChild !== chip) {
							if (typeof actionsEl.insertBefore === 'function') actionsEl.insertBefore(chip, actionsEl.firstChild ?? null);
							else actionsEl.appendChild(chip);
						}
					} else if (!chip) {
						const chipWrap = document.createElement('div');
						chipWrap.setAttribute('data-a2a-direct-chip', outKey);
						chipWrap.style.cssText = 'display:flex;justify-content:flex-end;margin-top:2px;';
						chip = document.createElement('span');
						chip.className = 'a2a-direct-chip';
						chipWrap.appendChild(chip);
						nodeDiv.appendChild(chipWrap);
					}
					if (chip.getAttribute?.('data-a2a-letter-out-chip') !== outKey) chip.setAttribute('data-a2a-letter-out-chip', outKey);
					if (actionsEl) chip.setAttribute('data-a2a-direct-chip', outKey);
					if (chip.textContent !== label) chip.textContent = label;
				}
			} catch { /* direct polish best-effort */ }
		}
		// 0.2.22 联系窗纯收执回合（只作用联系人窗；不删原文）：
		// 条件：同回合（data-chat-turn）已有来信逐字行（turn-trigger 内 data-a2a-letter-in/
		// data-a2a-letter-rows）+ 无工具调用（无 data-chat-flow-kind="tool-call"）+
		// assistant 正文命中 isReceiptAckText（保守判据见上）。
		// 表现：我方回复原文（data-a2a-receipt-fold="1"）一律隐藏——折叠/展开都不显示
		// （DOM 原样保留不删；用户反馈「展开是转述对端回复=转发」，0.2.22 起不可展开）；
		// 纯收执回合唯一入口=本机处理折叠栏，点击只触发宿主原生 turn-process 展开原生
		// 处理轨迹（与有内容回合同路径，零改写），不再翻出回复原文。
		// 条件不再满足（文本变化/出现工具调用/非来信回合）→ 自愈摘除自有标记与栏。
		function receiptRowText(nodeDiv) {
			let out = '';
			for (const c of (nodeDiv?.children ?? [])) {
				const cls = String(c?.className ?? '');
				if (cls.split(/\s+/).includes('a2a-receipt-chip') || cls.split(/\s+/).includes('a2a-fold-chip')) continue;
				out += ' ' + String(c?.textContent ?? '');
			}
			return out.replace(/\s+/g, ' ').trim();
		}
		// 0.2.21/0.2.22 本机处理块（用户原则：对端只传结果；我方模型思考/工具/处理过程仅本机
		// 可见，界面样式/折叠/位置还原宿主原生，只换位置）：
		//   - 触发：联系窗里因收到对端来信而起的本地模型回合（同 data-chat-turn 的
		//     turn-trigger 内有来信逐字行）。
		//   - 归属（0.2.22 用户反馈「本机处理块放到对方会话下面」）：本机处理块=我方侧独立组，
		//     折叠栏与展开的原生处理轨迹右对齐（与去信气泡同侧），数据属性
		//     data-a2a-local-side="own" 按回目标记；对端来信卡单独成组（组间 16px）。
		//   - 表现：该回合原生 turn-process 栏（「已完成，用时 N 秒」）隐藏，原位（处理
		//     轨迹/工具/思考原文的上方，该回合最上方）挂自有同款原生样式折叠栏：
		//     有实质内容/工具 →「本机处理 · 处理轨迹 N 条 · 用时 X 秒 ⌄」；
		//     纯收执/无实质内容（isReceiptAckText 且无工具调用）→「本机处理 · 已收对端回执 · 无需回复 ⌄」。
		//   - 展开：点击折叠栏 → 程序触发宿主原生 turn-process 按钮（原生展开
		//     reasoning/tool/context 处理轨迹，零改写宿主 DOM）；再点收起。
		//   - 无可展开的原生按钮（nativeBtn 缺失/禁用）→ 不挂栏（取原生最干净解）。
		//   - 有实质内容回合：折叠栏下方=我方最终回复正文原样可见（不折）。
		//   - 对端来信结果行（turn-trigger）只代表对端结果，不含任何我方处理内容。
		function localBarLabel(kind, count, durSec) {
			if (kind === 'receipt') return RECEIPT_CHIP_LABEL;
			let s = '本机处理';
			if (Number(count) > 0) s += ' · 处理轨迹 ' + Number(count) + ' 条';
			if (durSec != null && String(durSec) !== '') s += ' · 用时 ' + String(durSec) + ' 秒';
			return s;
		}
		function localBarText(kind, open, count, durSec) { return localBarLabel(kind, count, durSec) + (open ? ' ⌃' : ' ⌄'); }
		function applyContactReceiptFold(mainEl) {
			try {
				const items = [...(mainEl.querySelectorAll?.('[data-chat-node-key][data-chat-flow-kind]') ?? [])];
				if (!items.length) return;
				const turns = new Map();
				for (const el of items) {
					const t = el.getAttribute('data-chat-turn');
					if (!t) continue;
					let rec = turns.get(t);
					if (!rec) { rec = { hasLetter: false, hasTool: false, toolCount: 0, responses: [], procs: [], members: [], groups: [], items: [] }; turns.set(t, rec); }
					rec.items.push(el);
					if (el.getAttribute('data-turn-process-member') === 'true') rec.members.push(el);
					const kind = el.getAttribute('data-chat-flow-kind');
					if (kind === 'turn-trigger' && el.querySelector?.('[data-a2a-letter-in], [data-a2a-letter-rows]')) rec.hasLetter = true;
					if (kind === 'tool-call') { rec.hasTool = true; rec.toolCount += 1; }
					if (kind === 'turn-process') rec.procs.push(el);
					if (kind === 'assistant-step') {
						if (el.getAttribute('data-chat-group-part') === 'reasoning') continue; // 推理折叠件不参与
						const nodeDiv = el.querySelector?.('[data-slot="conversation.chat.node"]') ?? (el.matches?.('[data-slot="conversation.chat.node"]') ? el : null);
						if (nodeDiv) rec.responses.push(nodeDiv);
					}
				}
				// 0.2.22 原生「已完成分析」处理组容器（ZBoSVG_root[data-step-process]）：它包着展开的
				// 原生处理轨迹件（context/reasoning/tool-call flowItem 是其子孙），按回目标记归属。
				for (const g of [...(mainEl.querySelectorAll?.('[data-step-process="true"][data-chat-turn]') ?? [])]) {
					const rec = turns.get(String(g.getAttribute('data-chat-turn') ?? ''));
					if (rec) rec.groups.push(g);
				}
				const isOwnBar = (b) => String(b?.className ?? '').split(/\s+/).includes('a2a-local-bar');
				for (const rec of turns.values()) {
					// 旧版中间态残留自愈：chip 曾挂在回复节点内 → 现统一搬 turn-process 栏位
					for (const nodeDiv of rec.responses) {
						for (const c of [...(nodeDiv.querySelectorAll?.(':scope > .a2a-receipt-chip') ?? [])]) { try { c.remove?.(); } catch { /* sweep never throws */ } }
					}
					// 0.2.24 用户语义（白底无气泡=我方本机思考/结果，给人类看，非信件往来）：
					// 联系窗主体只展示信件往来（蓝=我方去信气泡、灰=对端来信卡）；来信触发
					// 的本机回合（rec.hasLetter）的白色回复正文一律默认折叠隐藏（只留本机处理
					// 折叠栏，点击展开原生处理轨迹）；非来信回合（用户直发等原生回复）保持原样，
					// 仅历史纯收执回合（无 turn-trigger 也无工具）继续按收执判据折叠。
					const receiptSet = new Set();
					for (const nodeDiv of rec.responses) {
						const isRec = !rec.hasTool && isReceiptAckText(receiptRowText(nodeDiv));
						if (isRec) receiptSet.add(nodeDiv);
						const foldIt = rec.hasLetter || isRec;
						if (foldIt) {
							if (nodeDiv.getAttribute('data-a2a-receipt-fold') !== '1') nodeDiv.setAttribute('data-a2a-receipt-fold', '1');
							if (nodeDiv.getAttribute('data-a2a-receipt-open') != null) nodeDiv.removeAttribute('data-a2a-receipt-open');
						} else if (nodeDiv.getAttribute('data-a2a-receipt-fold') === '1') {
							nodeDiv.removeAttribute('data-a2a-receipt-fold');
							nodeDiv.removeAttribute('data-a2a-receipt-open');
						}
					}
					const anyReceipt = receiptSet.size > 0;
					if (!rec.hasLetter && !anyReceipt) {
						// 非来信触发、也不是纯收执回合（用户直发等）：不留本机处理块自有改标（原生恢复）
						for (const el of [...rec.items, ...rec.groups]) el.removeAttribute?.('data-a2a-local-side');
						for (const proc of rec.procs) {
							proc.removeAttribute?.('data-a2a-receipt-proc');
							const nb = proc.querySelector?.('button[data-turn-process]') ?? [...(proc.querySelectorAll?.('button') ?? [])].find((b) => !isOwnBar(b)) ?? null;
							if (nb?.removeAttribute) nb.removeAttribute('data-a2a-local-native-btn');
							const pn = proc.querySelector?.('[data-slot="conversation.chat.node"]') ?? proc;
							for (const b of [...(pn?.querySelectorAll?.(':scope > .a2a-local-bar') ?? [])]) { try { b.remove?.(); } catch { /* sweep never throws */ } }
						}
						for (const nodeDiv of rec.responses) {
							if (nodeDiv.getAttribute('data-a2a-receipt-fold') === '1') nodeDiv.removeAttribute('data-a2a-receipt-fold');
							if (nodeDiv.getAttribute('data-a2a-receipt-open') != null) nodeDiv.removeAttribute('data-a2a-receipt-open');
							for (const b of [...(nodeDiv.querySelectorAll?.(':scope > .a2a-local-bar') ?? [])]) { try { b.remove?.(); } catch { /* sweep never throws */ } }
						}
						continue;
					}
					// 0.2.22 归属：本机处理块（turn-process 栏 + 展开的原生处理轨迹）=我方侧独立组
					for (const el of [...rec.procs, ...rec.members, ...rec.groups]) el.setAttribute?.('data-a2a-local-side', 'own');
					const kind = anyReceipt ? 'receipt' : 'content';
					for (const proc of rec.procs) {
						proc.removeAttribute?.('data-a2a-receipt-proc'); // 旧中间态整行隐藏标记自愈（否则连带本机处理栏一起藏掉）
						const procNode = proc.querySelector?.('[data-slot="conversation.chat.node"]') ?? proc;
						if (!procNode) continue;
						const findNative = (scope) => scope?.querySelector?.('button[data-turn-process]')
							?? [...(scope?.querySelectorAll?.('button') ?? [])].find((b) => !isOwnBar(b))
							?? null;
						const nativeBtn = findNative(proc);
						let bar = null;
						for (const b of (procNode.querySelectorAll?.(':scope > .a2a-local-bar') ?? [])) { bar = b; break; }
						const expandable = Boolean(nativeBtn && !nativeBtn.disabled);
						if (!expandable) {
							// 0.2.22 无原生可展开按钮 → 不挂栏（纯收执回复原文仍由 CSS 一律隐藏）
							if (bar) { try { bar.remove?.(); } catch { /* sweep never throws */ } }
							if (nativeBtn?.removeAttribute) nativeBtn.removeAttribute('data-a2a-local-native-btn');
							continue;
						}
						if (nativeBtn?.setAttribute) nativeBtn.setAttribute('data-a2a-local-native-btn', '1');
						// 计数/用时：优先宿主原生 data-turn-process-* 属性与按钮文案；缺失回落回合 tool-call 数
						let count = 0;
						let durSec = null;
						{
							const nsum = ['data-turn-process-messages', 'data-turn-process-tool-calls', 'data-turn-process-subagents']
								.map((a) => Number(nativeBtn.getAttribute(a) ?? 0) || 0).reduce((x, y) => x + y, 0);
							count = nsum;
							const dm = /用时\s*([0-9]+(?:\.[0-9]+)?)\s*秒/.exec(String(nativeBtn.innerText ?? nativeBtn.textContent ?? ''));
							if (dm) durSec = dm[1];
						}
						if (count === 0 && rec.toolCount > 0) count = rec.toolCount;
						if (!bar) {
							bar = document.createElement('button');
							bar.type = 'button';
							bar.className = 'a2a-local-bar';
							bar.setAttribute('data-a2a-local-bar', '1');
							bar.addEventListener('click', (e) => {
								try {
									e.stopPropagation();
									const k = bar.getAttribute('data-a2a-local-kind') || 'content';
									// 0.2.22：纯收执与内容回合统一走宿主原生 turn-process 展开/收起；
									// 点击时现查当前原生按钮（React 重渲染后闭包引用可能失效）。
									const procNow = bar.closest?.('[data-chat-flow-kind="turn-process"]');
									const nbNow = procNow ? findNative(procNow) : nativeBtn;
									let next = false;
									if (nbNow && typeof nbNow.click === 'function' && !nbNow.disabled) {
										next = nbNow.getAttribute?.('aria-expanded') !== 'true';
										nbNow.click(); // 原生展开/收起处理轨迹（零改写）
									} else {
										next = bar.getAttribute('data-a2a-local-open') !== '1';
									}
									bar.setAttribute('data-a2a-local-open', next ? '1' : '0');
									bar.setAttribute('aria-expanded', next ? 'true' : 'false');
									bar.textContent = localBarText(k, next, bar.getAttribute('data-a2a-local-count') || 0, bar.getAttribute('data-a2a-local-dur') || '');
								} catch { /* toggle never throws */ }
							});
							// 折叠栏在对应我方内容上方（原生 turn-process 栏位）
							const first = procNode.children?.[0] ?? null;
							if (typeof procNode.insertBefore === 'function' && first) procNode.insertBefore(bar, first);
							else procNode.appendChild(bar);
						}
						const open = nativeBtn?.getAttribute?.('aria-expanded') === 'true';
						const durStr = durSec == null ? '' : String(durSec);
						// 自愈：宿主原生按钮晚挂载时旧回落选择器可能误命自有栏 → 摘掉误标（否则被隐藏）
						if (bar.hasAttribute?.('data-a2a-local-native-btn')) bar.removeAttribute('data-a2a-local-native-btn');
						bar.setAttribute('data-a2a-local-kind', kind);
						bar.setAttribute('data-a2a-local-open', open ? '1' : '0');
						bar.setAttribute('aria-expanded', open ? 'true' : 'false');
						bar.setAttribute('data-a2a-local-count', String(count));
						bar.setAttribute('data-a2a-local-dur', durStr);
						bar.title = '本机处理折叠栏（我方模型处理过程仅本机可见）——点击展开/收起';
						const bt = localBarText(kind, open, count, durStr);
						if (bar.textContent !== bt) bar.textContent = bt;
					}
				}
			} catch { /* receipt fold best-effort */ }
		}
		// 0.2.24（用户反馈：我方经工具发出的信在对端可见、本窗却看不到，只见白底「已回信」）：
		// 模型经 a2a_send 工具发出的信（outbox/sent 真源，lettersForPeer out）投影成联系窗
		// 我方蓝色去信气泡（.a2a-mrow-self/.a2a-bubble）+ 送达状态/真实发送时间。
		//  - 去重：正文与本窗原生 user 气泡（直发）精确匹配的 out 信件=已由直发路径呈现（带
		//    状态文字），不再重复投影；同一信封 id 投影节点幂等（data-a2a-letter-out-proj）。
		//  - 定位：按信封短 id（m-xxxxxx，回执/最终回复里的「信封 m-xxxx」）在回合文本中精确命中（线程短号不做匹配：t-cw- 前缀会撞号），挂到该回合的
		//    turn-trigger 来信卡节点（灰卡之后、本机处理折叠栏之前），构成 灰来信卡 →
		//    蓝去信气泡 → 本机处理 的一来一往；对不上任何回合的旧信件不投影（不堆末回合）。
		const OUT_PROJ_ATTR = 'data-a2a-letter-out-proj';
		function shortClock(ts) {
			const d = new Date(String(ts ?? ''));
			if (Number.isNaN(d.getTime())) return '';
			const p2 = (n) => String(n).padStart(2, '0');
			return p2(d.getHours()) + ':' + p2(d.getMinutes());
		}
		function outLetterProjStatus(l) {
			return String(l?.status ?? '') === 'queued' ? LETTER_CHIP_OUT.queued : LETTER_CHIP_OUT.delivered;
		}
		function planOutLetterProjection(outLetters, nativeBodies, existingIds) {
			const outs = Array.isArray(outLetters) ? outLetters : [];
			const natives = nativeBodies instanceof Set ? nativeBodies : new Set(Array.isArray(nativeBodies) ? nativeBodies : []);
			const existing = existingIds instanceof Set ? existingIds : new Set(Array.isArray(existingIds) ? existingIds : []);
			const stale = [...existing];
			const seen = new Set();
			const add = [];
			for (const l of outs) {
				const id = String(l?.id ?? '');
				if (!id) continue;
				const body = String(l?.body ?? '').trim();
				if (!body) continue;
				if (natives.has(body)) continue; // 直发原生气泡已呈现 → 去重
				if (seen.has(id)) continue;
				seen.add(id);
				const si = stale.indexOf(id);
				if (existing.has(id)) { if (si >= 0) stale.splice(si, 1); continue; }
				add.push({ id, body, status: outLetterProjStatus(l), time: shortClock(l.ts), ts: String(l?.ts ?? ''), threadId: String(l?.threadId ?? '') });
			}
			add.sort((a, b) => String(a.ts).localeCompare(String(b.ts)) || a.id.localeCompare(b.id));
			return { add, stale };
		}
		function buildOutLetterBubble(item) {
			const row = document.createElement('div');
			row.className = 'a2a-mrow a2a-mrow-self';
			row.setAttribute(OUT_PROJ_ATTR, String(item.id));
			row.style.cssText = 'margin:6px 0 0;';
			const stack = document.createElement('div'); stack.className = 'a2a-stack';
			const bubble = document.createElement('div'); bubble.className = 'a2a-bubble';
			const body = document.createElement('div'); body.className = 'a2a-body';
			body.style.cssText = 'white-space:pre-wrap;word-break:break-word;';
			body.textContent = String(item.body ?? '');
			bubble.appendChild(body); stack.appendChild(bubble);
			const meta = document.createElement('div'); meta.className = 'a2a-meta'; meta.setAttribute('data-a2a-meta', '');
			meta.textContent = String(item.status) + (item.time ? ' ' + item.time : '');
			stack.appendChild(meta); row.appendChild(stack);
			return row;
		}
		function applyOutLetterProjection(mainEl, sid) {
			try {
				if (String(mainEl?.getAttribute?.('data-a2a-contact-window') ?? '') !== '1') return;
				const dev = contactDeviceForSid(sid);
				if (!dev || dev.length < 8) return;
				if (LETTER_ENH.dev !== dev || !Array.isArray(LETTER_ENH.out)) return;
				const nativeBodies = new Set([...(mainEl.querySelectorAll?.('[data-chat-flow-kind="user"] [class*="bubble"]') ?? [])]
					.map((b) => String(b?.innerText ?? b?.textContent ?? '').trim()).filter(Boolean));
				const existingEls = new Map();
				for (const el of [...(mainEl.querySelectorAll?.('[' + OUT_PROJ_ATTR + ']') ?? [])]) existingEls.set(String(el.getAttribute(OUT_PROJ_ATTR)), el);
				const plan = planOutLetterProjection(LETTER_ENH.out, nativeBodies, new Set());
				// 只按「本窗真实回合的回复/工具调用文本」回查信封短 id（m-xxxxxx）；来信卡/
				// 已投影节点自身不算（否则会把别的信误匹配到自己身上）。
				const turnText = new Map();
				const turnNode = new Map();
				const triggerOf = new Map();
				for (const el of [...(mainEl.querySelectorAll?.('[data-chat-flow-kind][data-chat-turn]') ?? [])]) {
					const t = String(el.getAttribute('data-chat-turn') ?? '');
					if (!t) continue;
					const kind = String(el.getAttribute('data-chat-flow-kind') ?? '');
					const nd = el.querySelector?.('[data-slot="conversation.chat.node"]') ?? el;
					if (kind === 'turn-trigger' && !triggerOf.has(t)) triggerOf.set(t, nd);
					if (!turnNode.has(t)) turnNode.set(t, nd);
					if (kind !== 'assistant-step' && kind !== 'tool-call') continue;
					const prev = turnText.get(t) ?? '';
					turnText.set(t, (prev + ' ' + String(el.textContent ?? '')).slice(0, 20000));
				}
				const turnsOrder = [...turnText.keys()].sort((a, b) => Number(a) - Number(b));
				const usedTurns = new Set();
				const targets = new Map(); // envelope id → host nodeDiv
				for (const item of plan.add) {
					const shortId = String(item.id ?? '').slice(0, 8);
					let host = null;
					for (const t of turnsOrder) {
						if (usedTurns.has(t)) continue;
						const tt = turnText.get(t) ?? '';
						const hitId = shortId.length >= 6 && tt.includes(shortId);
						if (hitId) { usedTurns.add(t); host = triggerOf.get(t) ?? turnNode.get(t) ?? null; break; }
					}
					if (!host) continue; // 对不上本窗回合 → 不投影（不堆末回合）
					targets.set(String(item.id), host);
					item._host = host;
				}
				// 对账：错位/失效的旧投影自愈清理（含旧版误挂末回合的残留）
				for (const [id, el] of existingEls) {
					const host = targets.get(id);
					if (!host || el.parentElement !== host) { try { el.remove?.(); } catch { /* sweep never throws */ } }
				}
				for (const item of plan.add) {
					if (!targets.has(String(item.id))) continue;
					const have = existingEls.get(String(item.id));
					if (have && have.parentElement === item._host) continue;
					item._host.appendChild(buildOutLetterBubble(item));
				}
			} catch { /* out-letter projection best-effort */ }
		}
		function applyContactPolish(mainEl) {
			applyContactLetterRows(mainEl);
			applyContactReceiptFold(mainEl);
			let sid = '';
			try { sid = String(currentSessionIdNow() ?? '') } catch { sid = ''; }
			applyDirectLetterStatus(mainEl, sid);
			applyOutLetterProjection(mainEl, sid);
		}
		// r34-D17 启动门控+分帧预算（生产 BLOCKER 修复 2026-12-31 真机实锤）：
		// 大会话（190K tok/数千节点）上启动期全量 innerText 走查=主线程饱和→
		// 「界面未能自动恢复 / renderer recovery timeout」循环。三改：
		// ①boot 门控：document readyState=complete 且 main 挂载前零清洗零扫描
		//（boot 先让人进来）；②清洗分帧：节点游标预算 120/tick，大会话多 tick
		// 渐进完成（旋转轮转=全量覆盖，旧 400 截断的漏标问题由轮转根治）；
		// ③重子过程（fold/heads/note/route）6s 限频；MutationObserver 只置脏
		// 标记（新行=尾部优先），零同步 sweep。
		function bootReady() {
			try { return document.readyState === 'complete' && Boolean(document.querySelector('[data-slot="main"]')) } catch { return false }
		}
		let CLEAN_CUR = 0
		let CLEAN_PENDING = false
		let SUB_AT = 0
		let PIN_CUR = 0
		// ── r35-B 会话身份门（用户令 2026-12-31：宿主原生功能不受影响，插件逻辑
		// 生效边界明确化）──────────────────────────────────────────────
		// 实测坐实（真机 2026-12-31 只读 CDP，3 原生会话 vs 2 插件会话）：清洗管线
		// 无身份判定时，原生会话中区被打上 data-a2a-headside（6/12/4 处）——真缺陷。
		// 门控=两类插件会话才生效：rail 窗（EDGE_SID，edgeSession RPC 真源）与联系人
		// 窗（SB.threadBound，threadIndex RPC 真源，沿用 applyPinboard 既有门）。
		// 判定不出（sid 空/未知/数据面未就绪）一律按原生处理=零写入（fail-safe：
		// 宁可少清洗，不可误伤原生会话）。原生会话只跑残留摘除（stripForeignMarks）：
		// 旧拍/旧构建写进原生的插件 attr 自愈清场，不写任何新标记。
		function sessionRoleOf(sid) {
			const s = String(sid ?? '');
			if (!s) return 'native';
			if (EDGE_SID && s === String(EDGE_SID)) return 'rail';
			try { if (SB.threadBound?.has?.(s)) return 'contact'; } catch { /* degrade */ }
			return 'native';
		}
		const FOREIGN_MARKS = ['data-a2a-foldwrap', 'data-a2a-foldtext', 'data-a2a-foldopen', 'data-a2a-schedule', 'data-a2a-worklog', 'data-a2a-cleaned', 'data-a2a-letter', 'data-a2a-lettercore', 'data-a2a-head', 'data-a2a-headname', 'data-a2a-headside'];
		function stripForeignMarks(rootEl) {
			try {
				const hit = rootEl?.querySelectorAll?.('[' + FOREIGN_MARKS.join('],[') + ']') ?? [];
				for (const el of hit) {
					const hadFold = el.getAttribute?.('data-a2a-foldtext') != null;
					for (const a of FOREIGN_MARKS) el.removeAttribute?.(a);
					if (hadFold) el.removeAttribute?.('title'); // title 只随 fold 标记摘（不碰原生自有 tooltip）
					if (foldChipOf(el)) removeFoldChip(el); // 残留 chip=自有节点，摘除
				}
			} catch { /* strip never throws */ }
		}
		function cleanSweep(rootEl) {
			try {
				if (!bootReady()) return
				const mainEl = rootEl && rootEl.matches?.('[data-slot="main"]') ? rootEl : (rootEl?.closest?.('[data-slot="main"]') ?? document.querySelector('[data-slot="main"]'))
				if (!mainEl) return
				// r35-B 身份门（先于一切写入）：原生会话=只摘残留，零新写入。
				let gateSid = ''
				try { gateSid = String(currentSessionIdNow() ?? '') } catch { gateSid = '' }
				const role = sessionRoleOf(gateSid)
				// 0.2.21 联系窗分组间距/去冗余 CSS 作用域标记（仅 contact 窗；其它角色摘除）
				try {
					if (role === 'contact') mainEl.setAttribute('data-a2a-contact-window', '1')
					else if (mainEl.getAttribute?.('data-a2a-contact-window')) mainEl.removeAttribute('data-a2a-contact-window')
				} catch { /* marker best-effort */ }
				if (role === 'native') { stripForeignMarks(mainEl); return }
				const nodes = [mainEl, ...(mainEl.querySelectorAll?.('[data-slot="main"] *, [class*="message"], [class*="bubble"]') ?? [])]
				const nAll = nodes.length
				if (nAll) {
					if (CLEAN_PENDING) { CLEAN_PENDING = false; CLEAN_CUR = Math.max(0, nAll - 120) } // 新行尾部优先
					for (let k = 0; k < Math.min(120, nAll); k++) {
						cleanTimelineNode(nodes[CLEAN_CUR % nAll], role) // r35-C：role 入参——rail 窗模型回复原生显示（§12.9）
						CLEAN_CUR++
					}
				}
				const now = Date.now()
				if (now - SUB_AT >= 6000) {
					SUB_AT = now
					applyFoldGroups(mainEl)
					// r35-C（§12.9）：rail 窗零名头逻辑（气泡名头系只属联系人窗钉板语境；
					// rail=宿主原生显示，headside/头系标记一并不再写入）。
					if (role !== 'rail') applyBubbleHeads(mainEl)
					applyComposerNote(mainEl)
					if (role !== 'rail') applyPinboard(mainEl) // rail 窗无钉板（信件行=联系人窗专属）
				}
				if (role === 'contact') applyContactPolish(mainEl) // r36：联系人窗直发/来信增强（每拍轻扫）
			} catch { /* sweep 永不破坏渲染 */ }
		}
		function armTimelineCleaner() {
			try {
				// 总清算（2026-12-31）：无 2s tick 轮询、无 capture 点击钩——body 级单
				// MutationObserver 永挂（宿主整换 main 不再产生观察死区），mutation
				// 到来才防抖 600ms 一拍；每拍 cleanSweep 分帧预算消费，清完即停，
				// 宿主 idle 零开销。折叠 chip 点击=非捕获委托（分层≠隐藏：默认层
				// chip 计数，展开层协议原文完整可查）。
				if (!CLEAN_MO && typeof MutationObserver === 'function' && document.body) {
					CLEAN_MO = new MutationObserver(() => {
						try { CLEAN_PENDING = true; scheduleCleanBeat(); } catch { /* observer 永不抛 */ }
					})
					CLEAN_MO.observe(document.body, { childList: true, subtree: true })
				}
				return Boolean(CLEAN_MO)
			} catch { return false }
		}
		function scheduleCleanBeat() {
			try {
				if (CLEAN_DEBOUNCE) return
				CLEAN_DEBOUNCE = setTimeout(() => {
					CLEAN_DEBOUNCE = null
					try {
						if (!bootReady()) return
						const m2 = document.querySelector('[data-slot="main"]')
						if (m2) {
							// 会话切换豁免 6s 限频：旧会话 fold/pin 标记不得残留进新会话
							let sid = ''
							try { sid = String(currentSessionIdNow() ?? '') } catch { sid = '' }
							if (document.body.dataset.a2aCurSid !== sid) SUB_AT = 0
							try { document.body.dataset.a2aCurSid = sid } catch { /* debug */ }
							cleanSweep(m2)
						}
					} catch { /* beat 永不抛 */ }
				}, 600)
			} catch { /* degrade */ }
		}
		// r34-D1 清洗样式（r35 缺陷2 修订：伪元素 chip → 真实 button.a2a-fold-chip，
		// 见 applyFoldGroups 处注）；裸 a2a JSON 块整块隐藏；卡片形态 CSS 全删。
		const CLEAN_CSS = `/* r34-D15 钉板转录就地呈现：信件行=对端气泡（左对齐+quote 底+名头由 data-a2a-head 系呈现） */
[data-a2a-letter="peer"] [class*="userRow"],[data-a2a-letter="peer"] [class*="userStack"]{align-items:flex-start!important}
[data-a2a-letter="peer"] [class*="bubble"]{background:var(--dsw-alias-quote-bg,var(--a2a-quote-bg,rgba(128,128,138,.14)))!important;color:var(--dsw-alias-label-primary,var(--a2a-ink))!important}
[data-a2a-lettercore="1"]{white-space:pre-wrap}
[data-a2a-foldwrap][data-a2a-foldopen="0"] [data-a2a-schedule="1"],[data-a2a-foldwrap][data-a2a-foldopen="0"] [data-a2a-worklog="1"]{display:none!important}
[data-a2a-foldwrap][data-a2a-foldopen="1"] [data-a2a-schedule="1"],[data-a2a-foldwrap][data-a2a-foldopen="1"] [data-a2a-worklog="1"]{display:block;opacity:.72;font-size:12px;color:var(--dsw-alias-label-secondary,var(--a2a-muted));white-space:pre-wrap}
/* r35 缺陷2（用户令：默认折叠、点击展开；看得见就必须点得中）：chip=真实
   button.a2a-fold-chip（有盒模型/可聚焦/elementFromPoint 可命中），替代 r34-D1
   的 ::after content 假元素（宿主 chat.node 行 display:contents → 行盒 0×0@(0,0)，
   假元素真鼠标点不中、走查线实测穿透）。形制照旧 pill；token 三层回退与 r26 同源。 */
/* 0.2.21 可读性核：上/下留白 + scroll-margin-top——chip 独立成行时不再贴边（旧拍
   顶部「处理轨迹 N 条」在滚动停靠边界被上边缘切半）；功能（点击展开/收起）不变。 */
.a2a-fold-chip{display:inline-flex;align-items:center;margin-top:6px;margin-bottom:2px;min-height:22px;padding:0 10px;font-size:12px;line-height:20px;font-family:inherit;text-align:left;scroll-margin-top:12px;box-sizing:border-box;color:var(--dsw-alias-label-secondary,var(--a2a-muted,rgba(128,128,138,.92)));background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,138,.10));border:1px solid var(--dsw-alias-border-l3,rgba(128,128,138,.22));border-radius:999px;cursor:pointer}
/* 0.2.22 本机处理块（用户原则：对端只传结果；我方处理过程仅本机可见；界面还原宿主原生，
   只换位置）：① 原生「已完成，用时 N 秒」按钮隐藏（data-a2a-local-native-btn=1），由同款
   原生样式折叠栏 .a2a-local-bar 占据该回合最上方（处理轨迹/回复内容上方）；② 纯收执回合
   回复原文（data-a2a-receipt-fold=1）一律隐藏——折叠/展开都不显示（展开是转述对端回复=
   转发，用户反馈 0.2.22 改掉），DOM 保留不删；③ 有内容/工具回合折叠栏下方=我方最终回复
   正文原样可见；④ 折叠栏点击统一触发宿主原生 turn-process 展开原生处理轨迹。 */
[data-a2a-local-native-btn="1"]{display:none!important}
[data-a2a-receipt-fold="1"] > :not(.a2a-local-bar){display:none!important}
.a2a-local-bar{display:inline-flex;align-items:center;gap:4px;margin:0;padding:0;min-height:25px;font-size:14px;line-height:25px;font-family:inherit;text-align:left;color:var(--dsw-alias-label-tertiary,var(--a2a-muted,rgba(129,133,140,.92)));background:none;border:none;border-radius:0;cursor:pointer}
.a2a-local-bar:hover{color:var(--dsw-alias-label-secondary,var(--a2a-muted))}
.a2a-local-bar:focus-visible{outline:1px solid var(--dsw-alias-state-business-primary,var(--a2a-accent,#4f6bed));outline-offset:2px}
/* 旧中间态类名兜底（历史 DOM 自愈前的瞬时样式） */
[data-a2a-receipt-proc="1"]{display:none!important}

/* r34-D6（2026-12-31 修订）：气泡头=名头一行（用户令：气泡内不放头像圆徽；
   谁发的靠对齐方向+名头分辨；侧栏联系人行圆徽保留不受影响） */
[class*="bubble"][data-a2a-head]{position:relative}
[class*="bubble"][data-a2a-head]::before{content:attr(data-a2a-headname);display:block;font-size:12px;font-weight:600;margin-bottom:4px;color:var(--dsw-alias-label-secondary,var(--a2a-muted))}
/* r36 联系人窗增强：空 blocked 回合隐藏；直达去信状态 chip；hide 已转写的宿主 wake 卡 */
[data-a2a-empty-turn="1"]{display:none!important}
[data-a2a-wake-hidden="1"]{display:none!important}
/* 0.2.21 用户反馈（分组/间距统一 + 去冗余，仅联系窗 data-a2a-contact-window=1）：
   ① 隐藏宿主 turn-tail（用量 token+时间行）——时间已在来信卡片/去信同行，用量属冗余，
      且其贴近下一条消息造成分组错乱；② 纯收执折叠态回复流件整件隐藏（不留零高
      占位/幽灵间距）；③ 统一节奏：组间（来信结果组/去信气泡）16px，组内（结果行→
      本机处理栏）10px、栏→展开内容/回复 8px。 */
[data-a2a-contact-window="1"] [data-chat-flow-kind="turn-tail"]{display:none!important}
[data-a2a-contact-window="1"] [data-chat-flow-kind="assistant-step"]:has([data-a2a-receipt-fold="1"]){display:none!important}
/* 0.2.22 用户微调（同组紧贴、异组拉开）：对端来信卡组间 20px；本机处理栏/原生处理组贴紧我方
   去信气泡（去信 user 仅 8px）；栏→展开件 4px 同一视觉块。 */
[data-a2a-contact-window="1"] [data-chat-flow-kind="turn-trigger"]{margin-top:20px!important}
[data-a2a-contact-window="1"] [data-chat-flow-kind="user"]{margin-top:8px!important}
[data-a2a-contact-window="1"] [data-chat-flow-kind="turn-process"]{margin-top:20px!important}
[data-a2a-contact-window="1"] [data-chat-flow-kind="assistant-step"]{margin-top:8px!important}
/* 0.2.22 用户反馈（本机处理块放到对方会话下面、归属不清）：本机处理块（折叠栏+展开的原生
   处理轨迹）右对齐=我方侧独立组（与去信气泡同侧），对端来信卡单独成组（组间 16px）。
   实现：折叠栏 margin-left:auto 靠右；原生处理组（ZBoSVG_root 标题 + 其内 context/reasoning/
   tool-call 件）保持宿主自然全宽布局，仅把行内容 justify-content:flex-end 靠右（不压窄、
   不溢出，展开件紧跟栏下方同一视觉块）。 */
[data-a2a-contact-window="1"] [data-a2a-local-side="own"]{display:block!important;width:auto!important;max-width:100%!important;margin-left:0!important}
[data-a2a-contact-window="1"] [data-a2a-local-side="own"] .a2a-local-bar{display:flex!important;width:fit-content!important;margin-left:auto!important}
[data-a2a-contact-window="1"] .ZBoSVG_root[data-a2a-local-side="own"] .ZBoSVG_title{margin-left:auto!important}
[data-a2a-contact-window="1"] [data-a2a-local-side="own"] .PEgw2q_row{justify-content:flex-end!important}
[data-a2a-contact-window="1"] .ZBoSVG_root[data-a2a-local-side="own"]{margin-top:4px!important}
[data-a2a-contact-window="1"] [data-a2a-local-side="own"][data-chat-flow-kind="context"],[data-a2a-contact-window="1"] [data-a2a-local-side="own"][data-chat-flow-kind="tool-call"],[data-a2a-contact-window="1"] [data-a2a-local-side="own"][data-chat-flow-kind="assistant-step"]{margin-top:4px!important}
/* 0.2.21 用户样式令：去信送达态=与时间同样式的纯文字（时间左侧），无胶囊框/背景/边框 */
.a2a-direct-chip{display:inline;margin:0;padding:0;font-size:13px;line-height:24px;font-weight:400;color:var(--dsw-alias-label-tertiary, rgba(129,133,140,.92));background:none;border:none;border-radius:0;white-space:nowrap}`


		// ── r26 右栏默认宽度收窄（用户裁定 2026-12-30：给主会话让空间）────────
		// r35 重写（2026-12-31 E 线真机实证后废除覆盖层）：宿主右栏 pane 宽度不
		// 来自 grid 轨——dsh-client-ui-layout AppFrame 把 layoutInfo.rightbar（内存
		// 态 px 偏好，默认=max(300, round(viewport*.45))）同时喂三处：内联
		// grid-template-columns 轨宽（宿主源 :321）、右栏槽位内容 width
		// （:339-342 renderSlot width=normal.rightbar）、分裂柄位置（:368）。r26 的
		// CSS !important 覆盖只改得了轨宽：pane 仍按宿主内存态默认右锚绘制，
		// 中区被扩宽却多被 pane 盖住 ~115px（真机 1278 视口：中区排到 816、pane
		// 从 703 起，正文截断/composer 发送钮被盖）——用户「拖两下才吸附」即拖拽
		// 走宿主 actions.setRightbar 把内存态改掉后三者才一致。故覆盖层废除
		// （CSS 规则+data-a2a-rp-narrow 标记+CSS 变量回填全部撤除），改走宿主
		// sanctioned 写入路径 layout.panels.setRightbar（与分裂柄拖拽同一 store
		// action，宿主源 :297/:428），轨宽+pane+手柄由宿主自己同步重算，零覆盖层、
		// 零定时器、零 observer。宿主 action 不可用=静默降级为宿主默认宽度
		// （布局恒一致，无重叠风险）。决策核不变：仅插件右栏面（工作台/联系人/
		// 资源视图）在场、且宿主右栏=未触碰默认时收窄为 80%（15-25% 区间）；
		// 收窄后内联≠默认 → 泵每拍自检自然幂等停手；用户拖拽过/右栏关/异形零干预。
		const RIGHTBAR_DEFAULT_RATIO = 0.45;
		const RIGHTBAR_NARROW_RATIO = 0.8;
		function rightbarDefaultFor(viewportW) { return Math.max(300, Math.round(Number(viewportW) * RIGHTBAR_DEFAULT_RATIO)); }
		function rightbarNarrowedFor(px) { return Math.max(300, Math.round(Number(px) * RIGHTBAR_NARROW_RATIO)); }
		function rightbarNarrowDecision(inlineGtc, viewportW) {
			// 输入=frame 完整 style 属性文本（getAttribute('style')）——非锚定搜索
			// 三列特征；命中即 AppFrame 内联形状（收起/全屏/旧版形状不命中→零干预）。
			const m = /(\d+(?:\.\d+)?)px\s+minmax\((\d+)px,\s*1fr\)\s+minmax\(0(?:\.0+)?px,\s*(\d+)px\)/.exec(String(inlineGtc ?? ''));
			if (!m) return null; // 形状不认识（收起/全屏/旧版）：零干预
			const rightbar = Math.round(Number(m[3]));
			if (!Number.isFinite(rightbar) || rightbar <= 0) return null; // 右栏关：零干预
			if (rightbar !== rightbarDefaultFor(viewportW)) return null; // 用户已拖拽：尊重，不改
			return { sidebar: m[1] + 'px', rightbar: rightbarNarrowedFor(rightbar) };
		}
		function pluginRightPanelVisible() {
			try { return Boolean(document.querySelector('[data-a2a-workbench],[data-a2a-contact-panel],[data-a2a-resview]')); } catch { return false; }
		}
		function syncRightbarNarrow() {
			if (!pluginRightPanelVisible()) return; // 宿主自有右栏内容不干预
			const frame = document.querySelector('[style*="minmax(400px, 1fr)"]');
			const d = rightbarNarrowDecision(frame?.getAttribute?.('style'), typeof window !== 'undefined' ? window.innerWidth : 1280);
			if (!d) return; // 已收窄（内联≠默认）/用户已拖拽/右栏关/异形：零干预
			try {
				const act = layoutSvc?.panels?.setRightbar;
				if (typeof act === 'function') act.call(layoutSvc.panels, d.rightbar); // 宿主自己重算轨宽+pane+手柄
			} catch { /* host action 不可用 → 宿主默认宽度原样，布局恒一致 */ }
		}
		// ── r26 工作区选择面过滤（用户裁定 2026-12-30：对外工作区对用户 UI 隐藏）──
		// 新建会话工作区选择器/工作区浏览器等一切用户可见选择面不出现「对外工作区」
		// 选项（受保护工作区：内部智能体经 a2a_edge_workspace_info 知晓并谨慎读写，
		// UI 不显式暴露给用户去选）。宿主渲染处无过滤钩子 → 插件层 DOM 过滤
		// （filterEdgeWorkspaceRows 同一手法家族，display 翻转零节点删除）；词谓词与
		// lib/workspace-info.mjs isEdgeWorkspaceRowLike 同词（title=「对外工作区」
		// 缺省标题）。数据面兜底=armNewSessionGuard（startSession 拦截改写）双保险。
		// 资源中心菜单（a2a-res-menu）是视图入口不是工作区选择面，不在过滤列。
		const WS_PICKER_HIDDEN = new Set();
		function isEdgeWorkspaceRowText(t) { return String(t ?? '').trim() === '对外工作区'; }
		// 过滤决策核（可测缝）：入参=弹层载体集合，出参=需隐藏的最外层行。
		function wsPickerRowsToHide(scopes) {
			const picked = [];
			for (const sc of (scopes ?? [])) {
				const cls = String(sc?.className ?? '');
				if (cls.includes('a2a-')) continue; // 插件自有面（资源中心菜单等）不碰
				const rows = sc.querySelectorAll('[role="menuitem"],[role="option"],button,[class*="_item"]');
				for (const el of rows) {
					if (!el.isConnected || el.style.display === 'none') continue;
					if (!isEdgeWorkspaceRowText(el.textContent)) continue;
					// 只藏叶子行（行内无结构子行）。判定只用结构角色/按钮——
					// 类名子串会误命中行内 label span（真机 _item_ 行内
					// _itemLabel 命中 _item → 整行被跳过 = 过滤失效，r26 真机修）。
					if (el.querySelector('[role="menuitem"],[role="option"],button')) continue;
					if (String(el?.className ?? '').includes('a2a-')) continue;
					// 行内 label span 也会命中 [class*=_item]（_itemLabel 子串）——
					// 祖先已入选即跳过（只藏最外层入选行，恢复集零冗余）。
					// 注意不可按「祖先文本同词」判覆盖——wrapper 链（itemWrap）
					// 聚合文本与行相同，会把真行误判成被覆盖（真机 v10 复训）。
					if (picked.some((p) => { try { return p.contains(el); } catch { return false; } })) continue;
					picked.push(el);
				}
			}
			return picked;
		}
		function filterWorkspacePickerRows() {
			try {
				for (const el of WS_PICKER_HIDDEN) { if (el.isConnected) el.style.display = ''; }
				WS_PICKER_HIDDEN.clear();
				if (!document.body || typeof document.querySelectorAll !== 'function') return;
				// 弹层载体：menu/listbox/dialog + 常见 popover/菜单类名后缀。
				const scopes = document.querySelectorAll('[role="menu"],[role="listbox"],[role="dialog"],[class*="_popover"],[class*="_dropdown"],[class*="_menuContent"],[class*="_menu"]');
				for (const el of wsPickerRowsToHide(scopes)) {
					el.style.display = 'none';
					WS_PICKER_HIDDEN.add(el);
				}
			} catch { /* degrade */ }
		}
		let WS_PICKER_OBS = null;
		let WS_PICKER_TIMER = null;
		function armWorkspacePickerFilter() {
			if (WS_PICKER_OBS) return;
			try {
				WS_PICKER_OBS = new MutationObserver(() => {
					// 只看 childList（display 写入不触发，无回环）；菜单开合/宿主渲染
					// → 250ms 去抖重过滤（有界频率）。
					if (WS_PICKER_TIMER != null) return;
					WS_PICKER_TIMER = setTimeout(() => { WS_PICKER_TIMER = null; try { filterWorkspacePickerRows(); } catch { /* degrade */ } }, 250);
					try { WS_PICKER_TIMER.unref?.(); } catch { /* browser timers lack unref */ }
				});
				WS_PICKER_OBS.observe(document.body, { childList: true, subtree: true });
				filterWorkspacePickerRows();
			} catch { WS_PICKER_OBS = null; }
		}
		// 回点自家 pinned 行 = 回到对外语境：显式动作 → 清联系人选中（真件行上
		// 的只读伴随监听，只认自家 sid 行，零宿主触碰）。
		let PIN_CLICK_HOOK = null;
		function pinClickHookArm() {
			if (PIN_CLICK_HOOK) return;
			PIN_CLICK_HOOK = (e) => {
				if (!EDGE_SID) return;
				try {
					const hit = e.target?.closest?.('[data-row-key="session:' + EDGE_SID.replace(/"/g, '\\"') + '"]');
					if (!hit) return;
					SB.dimList = true; // 点对外行=进对外语境 → 双 tab 熄（裁定 #5）
					RP_RES_HOLD = false; // 显式点对外行=清资源视图保持，回工作台
					cancelResOpenRetry(); // 显式导航取消待定资源视图重试
					if (THREAD.deviceId || THREAD.threadKey) threadClear();
					else { try { rpSync(); } catch { /* degrade */ } }
					sbApplyVisibility();
				} catch { /* never break host */ }
			};
			document.addEventListener('click', PIN_CLICK_HOOK, true);
		}
		function startLivePolling(call) {
			if (LIVE.stopLive || LIVE.stopQueue || LIVE.stopApprovals) return;
			try { window.__A2A_LIVE = LIVE } catch { /* non-DOM harness */ }
			// D3（2026-12-23）：固定周期无限轮询 → 指数退避+抖动+上限；会话过期一次性
			// 全停；失败原因进 CONN（跨面板连接态），不再静默吞成空态。
			LIVE.stopLive = startPollLoop({
				intervalMs: 1500,
				fn: () => call('pipelineStatus', ''),
				onResult: (r) => {
					const unread = r?.unread ?? null;
					if (!unread) return;
					const rose = LIVE.prevTotal !== null && unread.total > LIVE.prevTotal;
					LIVE.prevTotal = unread.total;
					const changed = !LIVE.unread || LIVE.unread.total !== unread.total;
					LIVE.unread = unread;
					if (changed) liveEmit();
					if (rose) liveEmit('rose');
				},
			});
			// 任务队列轮询 (2026-12-21): 30s（与通讯录面板同周期）——驱动侧边栏
			// badge（排队中+处理中之和），面板关着也保持活跃。状态签名变化才广播。
			// 失败不再静默：LIVE.queueError 带原因给队列面板（F19：任务队列异常态
			// 如实显示），重试中/已停手也如实区分。
			LIVE.stopQueue = startPollLoop({
				intervalMs: 30000,
				fn: () => ensureQueueList(call), // r35：走同一在飞单飞通道，结果同步广播给订阅视图（零重复请求）
				onResult: (r) => {
					const items = Array.isArray(r?.items) ? r.items : [];
					const sig = JSON.stringify(items.map((it) => [it?.threadKey, it?.status]));
					const hadError = Boolean(LIVE.queueError);
					LIVE.queue = r; // 全量响应（含 ledgerOk/ledgerReason，队列面板离线视图用）
					LIVE.queueError = null;
					if (sig !== LIVE.queueSig || hadError) { LIVE.queueSig = sig; liveEmit(); }
				},
				onFail: (msg) => {
					LIVE.queueError = msg;
					liveEmit();
				},
			});
			// 审批面 (P1): 5s 轮询 approvalList——徽标（badge=pending 数）+ 待办块数据。
			// 失败不静默：LIVE.approvalsError 带原因（工作台待办块显因）。
			LIVE.stopApprovals = startPollLoop({
				intervalMs: 5000,
				fn: () => call('approvalList'),
				onResult: (r) => {
					const sig = JSON.stringify([
						r?.badge ?? 0,
						(r?.pending ?? []).map((a) => [a?.approvalId, a?.status]),
						(r?.closed ?? []).slice(0, 20).map((a) => [a?.approvalId, a?.status]),
					]);
					const hadError = Boolean(LIVE.approvalsError);
					LIVE.approvals = r;
					LIVE.approvalsError = null;
					if (sig !== LIVE.approvalsSig || hadError) { LIVE.approvalsSig = sig; liveEmit(); }
				},
				onFail: (msg) => {
					LIVE.approvalsError = msg;
					liveEmit();
				},
			});
			liveEmit();
		}
		// 会话过期一次性恢复操作：全新轮询器（stop 后重新拉起；CONN.expired 由
		// 页面级「重新打开」解除，这里只负责把循环再次跑起来）。
		function restartLivePolling(call) {
			LIVE.stopLive?.(); LIVE.stopQueue?.(); LIVE.stopApprovals?.();
			LIVE.stopLive = null; LIVE.stopQueue = null; LIVE.stopApprovals = null;
			startLivePolling(call);
		}



		function useConn() {
			const [conn, setConn] = React.useState({ state: CONN.state, reason: CONN.reason, expired: CONN.expired, at: CONN.at });
			React.useEffect(() => connSub((c) => setConn({ state: c.state, reason: c.reason, expired: c.expired, at: c.at })), []);
			return conn;
		}

		// 连接态行（数据 + 操作，不写解释文案）：状态徽标 + 失败原因 + 重试/重新打开。
		// m4（fresh 复审）：色值走 :root 原生 token（暗色自适应），不再烤死 hex。
		const CONN_STYLE = {
			ok: { bg: 'color-mix(in srgb, var(--a2a-ok) 12%, transparent)', fg: 'var(--a2a-ok)', label: '已连接' },
			degraded: { bg: 'color-mix(in srgb, var(--a2a-warn) 12%, transparent)', fg: 'var(--a2a-warn)', label: '重连中' },
			lost: { bg: 'color-mix(in srgb, var(--a2a-danger) 12%, transparent)', fg: 'var(--a2a-danger)', label: '已断开' },
			expired: { bg: 'color-mix(in srgb, var(--a2a-danger) 12%, transparent)', fg: 'var(--a2a-danger)', label: '会话已过期' },
		};
		function ConnBanner({ call, onRetry }) {
			const conn = useConn();
			if (conn.state === 'ok') return null;
			const st = CONN_STYLE[conn.state] ?? CONN_STYLE.lost;
			const retry = () => {
				if (conn.expired) { location.reload(); return; } // 会话过期：重新打开（宿主出可读引导页）
				restartLivePolling(call);
				connRecover(); // 显式恢复：清空 bad/lost 聚合面
				if (onRetry) onRetry();
			};
			return h('div', {
				style: { margin: '10px 16px 0', border: '1px solid ' + (conn.state === 'ok' ? 'transparent' : 'var(--a2a-border-muted)'), background: conn.expired || conn.state === 'lost' ? 'var(--a2a-danger-bg)' : 'var(--a2a-dim-bg)', borderRadius: 10, padding: '6px 12px', fontSize: 12, display: 'flex', alignItems: 'center', gap: 8 },
			},
				badge(st.label, st),
				h('span', { style: { color: 'var(--a2a-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 } }, String(conn.reason || '')),
				h('button', {
					onClick: retry,
					style: { flexShrink: 0, border: '1px solid var(--a2a-border)', background: 'var(--a2a-surface)', borderRadius: 8, padding: '2px 10px', cursor: 'pointer', fontSize: 12, color: 'var(--a2a-ink)' },
				}, conn.expired ? '重新打开' : '重试'),
			);
		}

		// ── plugin body ──────────────────────────────────────────────────────
		// Client-side descriptor set (src-json results; strict passthrough input
		// codecs — the HOST manifest in lib/typert.host.js owns real validation).
		// ── 任务队列面板 (2026-12-21) ─────────────────────────────────────────
		// a2a 收发任务的只读视图: 每线程一行（主题/来源/状态/最近事件），按最近
		// 活动倒序。只读——不干预执行顺序，无重排无取消无介入按钮。
		// 待办优先 (2026-12-21): 面板=待办队列——排队中/处理中/等回执/投递卡住
		// 默认展示；终态（已完成/已过期/已中止/失败）默认折叠成「已收口 N」一行，
		// 点开才展开、最多渲染最近 10 条，更早的弱提示一行（2026-12-22 终态收敛）。
		// 未知状态词不折叠（不静默藏行）。
		const QUEUE_STATE_STYLE = {
			// 对比度热修（用户三抓 2026-12-29）：宿主主题的 *-secondary 是浓填充非浅
			// tint，饱和字叠浓底必糊。确定性方案=bg=fg 色 12% 浅 tint（color-mix，
			// Chromium 支持），fg=同族 primary——不赌宿主 token 语义。
			queued: { bg: 'color-mix(in srgb, var(--a2a-warn) 12%, transparent)', fg: 'var(--a2a-warn)', label: '排队中' },
			running: { bg: 'color-mix(in srgb, var(--a2a-info) 12%, transparent)', fg: 'var(--a2a-info)', label: '处理中' },
			receipt: { bg: 'color-mix(in srgb, var(--a2a-warn) 12%, transparent)', fg: 'var(--a2a-warn)', label: '等回执' },
			done: { bg: 'color-mix(in srgb, var(--a2a-ok) 12%, transparent)', fg: 'var(--a2a-ok)', label: '已完成' },
			expired: { bg: 'color-mix(in srgb, var(--a2a-warn) 12%, transparent)', fg: 'var(--a2a-warn)', label: '已过期' },
			aborted: { bg: 'color-mix(in srgb, var(--a2a-danger) 12%, transparent)', fg: 'var(--a2a-danger)', label: '已中止' },
			failed: { bg: 'color-mix(in srgb, var(--a2a-danger) 12%, transparent)', fg: 'var(--a2a-danger)', label: '失败' },
		};
		const QUEUE_TODO_STATES = new Set(['queued', 'running', 'receipt']);
		const QUEUE_CLOSED_STATES = new Set(['done', 'expired', 'aborted', 'failed']);
		const SOURCE_HUMAN_STYLE = { bg: 'var(--a2a-dim-bg)', fg: 'var(--a2a-dim)' };
		const SOURCE_PEER_STYLE = { bg: 'color-mix(in srgb, var(--a2a-info) 12%, transparent)', fg: 'var(--a2a-info)' };
		// 树行/面板状态徽标真源（F3 2026-12-29：树行「排队中/等回执」永挂过期）：
		// threadIndex 行 state=台账收口态（done/expired/aborted）优先于 status——
		// status 由 outstanding/queued 派生，已收口线程会被误挂 排队中。
		const CLOSED_TREE_STATE = { done: '已回复', expired: '已过期', aborted: '已中止' };
		function statusLabelOf(it) {
			const statusKey = String(it?.status ?? '');
			const base = QUEUE_STATE_STYLE[statusKey] ?? null;
			const stateKey = String(it?.state ?? '');
			const closed = CLOSED_TREE_STATE[stateKey];
			if (closed) {
				const style = base ?? QUEUE_STATE_STYLE[stateKey] ?? { bg: 'var(--a2a-dim-bg)', fg: 'var(--a2a-dim)' };
				return { bg: style.bg, fg: style.fg, label: closed };
			}
			if (base) return base;
			if (stateKey && QUEUE_STATE_STYLE[stateKey]) return QUEUE_STATE_STYLE[stateKey];
			// 未知/缺失状态如实显示 RPC 原值（或明确「未知」）——不硬编码「排队中」。
			return { bg: 'var(--a2a-dim-bg)', fg: 'var(--a2a-dim)', label: statusKey || stateKey || '未知' };
		}
		// P0-1：queueList/queueSnapshot 兼容层——新宿主终态行带 state=done/expired/
		// aborted（status 同步英文词），旧宿主 outbound 用中文状态链。统一由
		// statusLabelOf 出文案（closed state 优先：已回复/已过期/已中止），kind 只
		// 供 chip 样式；未知状态绝不硬编码成「排队中」。
		function queueRowDisplay(it) {
			const info = statusLabelOf(it);
			const raw = String(it?.status ?? '');
			const stateKey = String(it?.state ?? '');
			let kind = 'queued';
			if (CLOSED_TREE_STATE[stateKey]) kind = stateKey === 'done' ? 'done' : 'failed';
			else if (raw === '待处理' || raw === 'pending') kind = 'pending';
			else if (raw === '处理中' || raw === 'running') kind = 'running';
			else if (raw === '已回复' || raw === '已送达' || raw === 'replied' || raw === 'done') kind = 'done';
			else if (raw === '失败' || raw === 'failed') kind = 'failed';
			else if (raw === '已发出' || raw === 'queued' || raw === 'sent') kind = 'queued';
			return { label: info.label, kind, isRun: kind === 'running' };
		}
		// ── r35 队列两视图（§12A.7.1 用户裁定 2026-12-31「发起视图可以按照任务，
		// 接收队列应该只是按照请求……直到我恢复了那个请求，接收的任务算是完成」）──
		// 发起=任务（线程为单位，我方发起；一任务可含多封信/多次派发）；接收=请求
		// （对端来信信封，我方回复即移出）。数据源（服务端零改动，字段全在案）：
		// 发起=queueList items 线程行（source!=='peer' 过滤我方发起；status 派生
		// 见 index.js deriveThreadStatus :989——receipt=outstanding 已送达待回执=
		// 挂起中，done/expired/aborted/failed=收口终态）；接收=queueSnapshot inbound
		// （单信封一行 待处理/处理中；「该信之后本侧已回→已回复收口不进队列」
		// index.js :1953-1956，正合「我方回复了该请求即移出」）。此前三处矛盾数
		// （工作台 tab=信封数、联系人卡=线程活跃数+审批卡数、盘上原始信封数）即
		// 单位混数之因——现两视图各按各的单位计数。
		const OUTBOUND_TASK_LABEL = { queued: '进行中', running: '进行中', receipt: '挂起中', done: '已回报', expired: '已结束', aborted: '已结束', failed: '已结束' };
		// 0.2.15（用户裁定 2026-12-31）：任务队列只展示「此刻未结束」的任务（进行中/
		// 挂起中，外加直达失败待用户看的 failed 行）；已回报/已结束终态行移出队列，
		// 统一进联系窗「审批·审计」面板的审计历史（只读）。语义定义：
		//   已回报 = 线程终态且结果已通过回报通道交付用户——服务端 queueList 行带
		//            reported=true（reply_received/pinned_report 已投递，与 index.js
		//            _warnCloseWithoutReport 同一判据），或持久化收口码确认收口
		//            （no_reply=模型声明不回 / agent_done=完成确认 / terminal_annotation
		//            =对端终态标注）且终态为 done；
		//   已结束 = 线程终态但无回报交付（quiet_close/ttl/max_rounds/peer_unreachable/
		//            peer_idle/auto_round_cap/审批拒绝取消过期 等；或 reported 缺失）。
		// 旧服务端无 reported 字段（undefined）：done 且无收口码按已回报兜底（旧语义）。
		const OUTBOUND_TERMINAL_STATUS = new Set(['done', 'expired', 'aborted', 'failed']);
		const REPORTED_CLOSE_CODES = new Set(['no_reply', 'agent_done', 'terminal_annotation']);
		const CLOSE_REASON_LABEL = {
			quiet_close: '静默收口', ttl: '任务超时', max_rounds: '轮次上限', peer_unreachable: '对端不可达', peer_idle: '对端未回',
			auto_round_cap: '自动轮次上限', no_reply: '模型声明不回', agent_done: '完成确认', terminal_annotation: '对端终态标注',
			approval_rejected: '审批被拒', approval_cancelled: '审批取消', approval_expired: '审批过期', approval_revoked: '审批撤销', approval_closed: '审批关闭',
			force_none: '无需回复', terminal_thread: '该对话已收口', thread_unbound: '未归属任何对话', loop_guard_pause: '循环护栏暂停中', duplicate_reply: '重复内容已抑制',
		};
		function taskRowOf(it) {
			const st = String(it?.status ?? '');
			const stateLabel = OUTBOUND_TASK_LABEL[st] ?? OUTBOUND_TASK_LABEL[String(it?.state ?? '')] ?? '进行中'; // 未知状态不静默——归进行中并保留 RPC 原词于行 title
			return {
				threadKey: String(it?.threadKey ?? ''),
				title: String(it?.subject ?? '').replace(/\s+/g, ' ').trim() || '(无主题)',
				peerName: String(it?.peerName ?? '对端'),
				peerDeviceId: it?.peerDeviceId ?? null,
				sessionId: it?.sessionId ?? null,
				source: String(it?.source ?? 'self'),
				lastEvent: it?.lastEvent ?? null,
				lastAt: it?.lastAt ?? null,
				rawStatus: st,
				state: String(it?.state ?? ''),
				closedReasonCode: it?.closedReasonCode ?? null,
				reported: typeof it?.reported === 'boolean' ? it.reported : undefined,
				directFailed: it?.directFailed === true,
				lastReason: it?.lastReason ?? null,
				stateLabel,
				active: stateLabel === '进行中' || stateLabel === '挂起中',
			};
		}
		function outboundTaskRows(items) {
			const rows = (items ?? [])
				.filter((it) => String(it?.source ?? 'self') !== 'peer') // 对端发起的线程归接收视角，不进发起
				.map(taskRowOf);
			rows.sort((a, b) => (Number(b.active) - Number(a.active)) || String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? '')));
			return rows;
		}
		// 任务队列展示口径：仅未结束行（进行中/挂起中）；终态行归审计历史。
		// 0.2.16（0.2.15 真机复验修正）：直达发送失败行（state/status=failed）同样是
		// 「已结束但无回报交付」的终态——不再常驻队列（用户裁定队列只展示此刻未结束
		// 的任务，失败行挂着「已结束」chip 混在队列里自相矛盾）；改由审计历史
		// 「已结束 · 送达失败 · 原因」留痕，不静默丢（记录 7 天龄出，审计期内可见）。
		function queueVisibleRows(rows) {
			return (rows ?? []).filter((r) => r && r.active === true);
		}
		// 终态判词（审计历史用）：非终态返回 null；终态返回 { kind:'reported'|'ended', label, reasonCode, reasonLabel }。
		function auditTerminalVerdict(row) {
			if (!row) return null;
			const st = String(row.rawStatus ?? row.status ?? '');
			const state = String(row.state ?? '');
			const terminal = OUTBOUND_TERMINAL_STATUS.has(st) || OUTBOUND_TERMINAL_STATUS.has(state);
			if (!terminal) return null;
			const rawCode = row.closedReasonCode ?? (row.directFailed ? (row.lastReason ?? null) : null) ?? null;
			const code = rawCode == null || String(rawCode) === '' ? null : String(rawCode);
			const done = st === 'done' || state === 'done';
			const reported = row.reported === true
				|| (row.reported === undefined && done && (code == null || REPORTED_CLOSE_CODES.has(code)))
				|| (done && code != null && REPORTED_CLOSE_CODES.has(code));
			const baseReason = code ? (CLOSE_REASON_LABEL[code] ?? (row.directFailed ? '已暂停' : '无结果回报')) : (reported ? '结果已交付' : '无结果回报');
			const reasonLabel = row.directFailed ? ('送达失败 · ' + baseReason) : baseReason;
			return reported
				? { kind: 'reported', label: '已回报', reasonCode: code, reasonLabel }
				: { kind: 'ended', label: '已结束', reasonCode: code ?? (st || state || null), reasonLabel };
		}
		// 审计历史行（该联系人全部历史线程：含已回报/已结束；发起/接收方向按 source 判定）——只读投影，数据同源 queueList。
		function auditHistoryRows(items) {
			const rows = [];
			for (const it of (items ?? [])) {
				const t = taskRowOf(it);
				const verdict = auditTerminalVerdict(t);
				if (!verdict) continue;
				rows.push({
					threadKey: t.threadKey,
					title: t.title,
					peerName: t.peerName,
					peerDeviceId: t.peerDeviceId,
					sessionId: t.sessionId,
					direction: t.source === 'peer' ? 'in' : 'out',
					dirLabel: t.source === 'peer' ? '接收' : '发起',
					verdict: verdict.kind,
					label: verdict.label,
					reasonCode: verdict.reasonCode,
					reasonLabel: verdict.reasonLabel,
					lastAt: t.lastAt,
					lastEvent: t.lastEvent,
				});
			}
			rows.sort((a, b) => String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? '')));
			return rows;
		}
		function inboundRequestRows(snapshot) {
			return (snapshot?.inbound ?? []).map((it) => ({
				envelopeId: String(it?.envelopeId ?? ''),
				threadKey: String(it?.threadKey ?? ''),
				title: String(it?.subject ?? '').replace(/\s+/g, ' ').trim() || '(无主题)',
				peerName: String(it?.peerName ?? '对端'),
				sessionId: it?.sessionId ?? null,
				lastAt: it?.lastAt ?? null,
				stateLabel: String(it?.lastEvent?.label ?? it?.status ?? '待处理'),
			}));
		}
		// ── r35 queueList 数据通道（事件驱动，§12A.7.1「界面数据变了才刷新/同一数据
		// 不重复请求」）：全局 LIVE 队列 30s 轮询（boot :2557 既有车道）是 queueList
		// 的唯一定时来源——本通道让右栏两视图订阅同一份结果（零新增轮询、零重复请
		// 求），并暴露 ensureQueueList 供「进入面板/切 tab」即时取一次（在飞单飞：同
		// 一时刻至多一个在途请求，轮询与组件命中同一条 Promise）。queueSnapshot 车道
		// 沿用工作台既有 P3-6 快慢档轮询（改动前即在），接收视图吃同一份 qs。
		let queueListInflight = null;
		const queueListSubs = new Set();
		function notifyQueueList(r) { for (const fn of [...queueListSubs]) { try { fn(r); } catch { /* subscriber degrades */ } } }
		function subscribeQueueList(fn) {
			if (typeof fn !== 'function') return () => { };
			queueListSubs.add(fn);
			return () => queueListSubs.delete(fn);
		}
		function ensureQueueList(call) {
			if (queueListInflight) return queueListInflight; // 在飞单飞：不重复请求
			queueListInflight = Promise.resolve().then(() => call('queueList'))
				.then((r) => {
					queueListInflight = null; // 先清在飞再通知，订阅方触发的补取不被吞
					notifyQueueList(r ?? null);
					return r;
				})
				.catch((e) => {
					queueListInflight = null;
					notifyQueueList(null);
					throw e;
				});
			return queueListInflight;
		}
		// F7 待办去重（按 threadKey+summary 归并，保留最新）：同一信×N 的重复卡
		// 在面板渲染层归并；引擎侧根治属车道 B。徽标/工作台/联系人 tab 同一口径。
		function dedupePending(list) {
			const m = new Map();
			for (const a of (list ?? [])) {
				const k = String(a?.threadKey ?? '') + '|' + String(a?.summary ?? '').trim();
				const prev = m.get(k);
				if (!prev || String(a?.createdAt ?? a?.ts ?? '') >= String(prev.createdAt ?? prev.ts ?? '')) m.set(k, a);
			}
			return [...m.values()];
		}

		// P2 #8/#11/#12（2026-12-29）：队列行/树行/审批卡共用同一条中区导航链；
		// 旧 pendingContact 死路由（subs 全文件无订阅者）已删除。
		let sidebarRightSvc = null; // dsh 原生右栏导航面（openTab/closeIn）
		let layoutSvc = null;
		let sessionsSvc = null;
		let uiWorkspaceSvc = null; // dsh 原生会话导航 (uiWorkspace.openSession)
		function openSessionView(sessionId) {
			try { (window.__a2aNavLog = window.__a2aNavLog || []).push({ at: Date.now(), fn: 'openSessionView', sid: String(sessionId ?? '') }); } catch { /* debug hook */ }
			try {
				if (!sessionId) return false;
				// uiWorkspace.openSession = dsh 原生「选中会话并展示其 Conversation」
				// 导航动作(与用户点会话树同一行为); sessions.open 为旧通道兜底
				if (uiWorkspaceSvc?.openSession) {
					uiWorkspaceSvc.openSession(sessionId);
					hostClearPanelActive(sessionId); // SB-2：同 navigateToEdge 口径
					return true;
				}
				if (sessionsSvc?.open) {
					sessionsSvc.open(sessionId);
					hostClearPanelActive(sessionId); // SB-2：同 navigateToEdge 口径
					return true;
				}
				return false;
			} catch (e) {
				uiLog('error', 'ui_open_session_failed', { sid: String(sessionId ?? ''), error: uiErrMsg(e), note: 'openSessionView' });
				return false;
			}
		}

		// 中区线程导航唯一链路（P2 #8/#11/#12）：主动导航前 threadClear（清选中
		// + 卸 draft 覆盖层），已绑定行同样经 ensureThreadSession 校验（宿主侧
		// 检查会话仍存活；失效绑定会清理并返回 0/抛错，下一拍/重试再重建）；
		// 未绑定=ensureThreadSession 补绑定后导航；失败显式 toast（可重试/可发起
		// 新会话），保留中区当前会话，绝不把右栏只读面板当兜底（Rev.2.14 对话
		// 唯一承载=中区）。
		function openThreadCenter(it, contactTitle) {
			const thKey = String(it?.threadKey ?? '');
			const deviceId = it?.peerDeviceId ?? it?.fromDeviceId ?? null;
			const title = contactTitle ?? it?.peerName ?? it?.from ?? null;
			const subject = String(it?.subject ?? '');
			const rebind = () => openThreadCenter(it, contactTitle);
			const openNewThread = () => {
				if (!deviceId) return;
				const key = 't-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
				chooseThread({ deviceId, threadKey: key, displayName: title, subject: '新协作会话', newThread: true });
			};
			const failActions = () => [
				{ label: '重试', onClick: rebind },
				...(deviceId ? [{ label: '发起新会话', onClick: openNewThread }] : []),
			];
			const clearThreadSafe = () => { try { threadClear(); } catch { /* degrade */ } };
			const go = (sid) => {
				const id = String(sid ?? '');
				if (!id) return false;
				cancelResOpenRetry(); // 显式中区导航优先于资源视图重试
				clearThreadSafe();
				const opened = openSessionView(id);
				try { (window.__a2aNavLog = window.__a2aNavLog || []).push({ at: Date.now(), fn: 'go', id: String(id), opened }); } catch { /* debug hook */ }
				if (!opened) {
					uiLog('warn', 'ui_open_session_failed', { sid: id, threadId: thKey || undefined, deviceId: deviceId ? String(deviceId) : undefined, tab: SB.tab, note: 'openThreadCenter session view unavailable' });
					toastEdge('会话窗口尚未就绪——请稍后重试。', [{ label: '重试', onClick: rebind }]);
					return false;
				}
				if (deviceId && thKey) {
					try { chooseThread({ deviceId, threadKey: thKey, displayName: title, subject, lastDirectBody: it?.lastDirectBody ?? null }); } catch { /* degrade */ }
				}
				try { rpSync(); } catch { /* degrade */ }
				setTimeout(() => { try { rpSync(); } catch { /* degrade */ } }, 600);
				return true;
			};
			const c = SB.call;
			const bindAndGo = (emptyMsg) => {
				if (!c) {
					uiLog('warn', 'ui_ensure_thread_failed', { threadId: thKey || undefined, deviceId: deviceId ? String(deviceId) : undefined, tab: SB.tab, note: 'rpc unavailable (no call)' });
					clearThreadSafe();
					toastEdge('会话绑定暂不可用——该历史线程稍后将自动恢复绑定。', failActions());
					return false;
				}
				// P2 #9：contactTitle / a.from 可为 null——schema 要求 string，
				// 无标题时省略 peerName 键（不传 undefined 被 JSON 丢弃，也不传
				// null 让旧 schema 拒收；host 改 nullable 后同样兼容）。
				const bindOpts = { subject };
				if (title != null && String(title) !== '') bindOpts.peerName = String(title);
				Promise.resolve(c('ensureThreadSession', thKey, bindOpts)).then((res) => {
					const sid = typeof res === 'string' ? res : String(res?.sessionId ?? '');
					if (sid) { go(sid); return; }
					uiLog('warn', 'ui_ensure_thread_failed', { threadId: thKey || undefined, deviceId: deviceId ? String(deviceId) : undefined, tab: SB.tab, note: 'empty sessionId (ghost or expired binding)' });
					// P2 #10：ghost/失效绑定不再静默——清旧选中并显式 toast + 重试 +
					// 发起新会话入口（不打开空目标）。
					clearThreadSafe();
					toastEdge(emptyMsg, failActions());
				}).catch((err) => {
					uiLog('error', 'ui_ensure_thread_failed', { threadId: thKey || undefined, deviceId: deviceId ? String(deviceId) : undefined, tab: SB.tab, error: uiErrMsg(err), note: 'ensureThreadSession' });
					clearThreadSafe();
					toastEdge('会话绑定暂不可用——该历史线程稍后将自动恢复绑定。', failActions());
				});
				return true;
			};
			const sid0 = String(it?.sessionId ?? '');
			const csid = String(it?.collabSessionId ?? '');
			try { (window.__a2aNavLog = window.__a2aNavLog || []).push({ at: Date.now(), fn: 'openThreadCenter', csid, sid0, thKey, deviceId: String(deviceId ?? '') }); } catch { /* debug hook */ }
			if (csid) {
				// r34 生产实锤修复：聚合会话导航直开——不经 ensureThreadSession
				// （旧线程行绑定可能指旧壳，rebind 会把中区拽回旧壳）。
				// collabSessionId=导航真源（spec F1 聚合：一联系人恒一活跃会话）。
				return go(csid);
			}
			if (sid0) {
				// 绑定行先经宿主校验（会话可能已被用户删除/归档）：thKey 且 RPC
				// 可用时必走 ensureThreadSession；RPC 尚未就绪（无连接）无法校验，
				// 保留直开兼容路径。
				if (thKey && c) {
					return bindAndGo('该线程会话已失效（可能已被删除或归档）——可重试，或回联系人列表点开重开对话。');
				}
				return go(sid0);
			}
			if (!thKey) {
				uiLog('warn', 'ui_open_session_failed', { deviceId: deviceId ? String(deviceId) : undefined, tab: SB.tab, note: 'missing threadKey' });
				toastEdge('该条目尚未关联协作会话——请稍后重试。', failActions());
				return false;
			}
			return bindAndGo('该线程尚未建立中区会话——可重试，或回联系人列表点开重开对话。');
		}
		// 队列行 → 中区（P2 #8：旧实现仅 sessionId→openSession / 否则 pendingContact
		// 死路由）。统一走 openThreadCenter：有 sessionId 直开并清 THREAD/draft；
		// 无 sessionId 走 ensureThreadSession 补绑定；失败 toast 不静默。
		function openQueueRow(it) {
			if (!it || typeof it !== 'object') return false;
			return openThreadCenter({
				peerDeviceId: it.peerDeviceId ?? null,
				threadKey: it.threadKey ?? '',
				sessionId: it.sessionId ?? '',
				subject: it.subject ?? '',
				peerName: it.peerName ?? '',
			}, it.peerName ?? null);
		}

		// 审批面 (P1): LIVE.approvals = {selfName, badge, pending[], closed[]}。
		// 消费者：置顶条目徽标（DOM，经 liveSubscribe 直读）与工作台待办块（本 hook）。
		function useApprovals() {
			const [data, setData] = React.useState(LIVE.approvals);
			React.useEffect(() => liveSubscribe(() => setData(LIVE.approvals)), []);
			return { data, error: LIVE.approvalsError };
		}

		// 审批状态中文标签（词汇 = design §4.2 d 状态机的固定英文词,展示层配中文标签,
		// 与任务/投递词汇同风格; 不新增任务层词汇）。
		const APPROVAL_STATUS_STYLE = {
			// 对比度热修：同 QUEUE_STATE_STYLE——bg=fg 12% tint，fg=同族 primary
			pending: { bg: 'color-mix(in srgb, var(--a2a-warn) 12%, transparent)', fg: 'var(--a2a-warn)', label: '待审批' },
			approved: { bg: 'color-mix(in srgb, var(--a2a-ok) 12%, transparent)', fg: 'var(--a2a-ok)', label: '已批准' },
			rejected: { bg: 'color-mix(in srgb, var(--a2a-danger) 12%, transparent)', fg: 'var(--a2a-danger)', label: '已拒绝' },
			expired: { bg: 'var(--a2a-dim-bg)', fg: 'var(--a2a-dim)', label: '已过期' },
			cancelled: { bg: 'var(--a2a-dim-bg)', fg: 'var(--a2a-dim)', label: '已取消' },
			revoked: { bg: 'color-mix(in srgb, var(--a2a-danger) 12%, transparent)', fg: 'var(--a2a-danger)', label: '已撤销' },
		};
		const APPROVAL_TYPE_LABEL = { capability_call: '能力调用', data_share: '数据共享', high_risk_op: '高风险操作', retry: '重试', pairing: '配对' };

		// ── plugin body ──────────────────────────────────────────────────────
		// Client-side descriptor set (src-json results; strict passthrough input
		// codecs — the HOST manifest in lib/typert.host.js owns real validation).

		// 队列行/工作台行 → 中区路由（P2.5 #9 迁移后）：对端来源=开该联系人的右栏
		// tab + 中区会话态（CENTER 路由）；人类/本侧来源=dsh session 跳转（台账有
		// sessionId 时）。旧通讯录面板 pending 路由随面板摘除（#3）。
		// ── 侧边栏「智能体会话」(specs/012 §1, 2026-12-22; 交互口径修正同日) ────
		// 收件箱视角: 外部智能体发起的会话 = 真实 dsh 会话(回复本就「沿用会话 id」
		// 落在原生 session 上), 按联系人分组列在这里; 行点击 = sessions.open 打开
		// 原生会话视图(时间线+输入框全套), 与用户点开自己会话完全同一套——不路由
		// 到通讯录面板。通讯录保持发件箱视角(我们对别人的联系人面板), 两视角互
		// 不替代。「用户会话」tab 下排除这些智能体会话(此前混在用户列表里, 用户
		// 明确指出是问题)。
		// dsh 的 sidebar.workspaces slot 是 single 占位(已被 ui-workspace 的
		/* 侧栏「智能体会话」增件（Rev.3 净室重建）：自有 tab 条 + 自有树容器
		   （真件 bhn1Oq/YDXeBa class），零原生节点触碰——原生树在「用户会话」tab
		   下完全原样可见可用；「智能体会话」tab = 自有视图以 fixed 覆盖原生树区
		   域的量测矩形（隐藏即还原）。B（display 翻转）/C（行清扫）手法废弃。 */
		const SESSIONS_TAB_KEY = 'a2a.sessions.tab';
		// r26 D2（r25 G4 FAIL 定案）：队列收发 tab 选择随右栏 slot 卸载丢失——
		// 与 SESSIONS_TAB_KEY 同先例落 localStorage 持久化+恢复（纯函数抽缝可测，
		// React 卸载不丢用户上次选择）。
		const QUEUE_TAB_KEY = 'a2a.queue.tab';
		function initialQueueTab(ls) {
			try { return ls?.getItem?.(QUEUE_TAB_KEY) === 'in' ? 'in' : 'out'; } catch { return 'out'; }
		}
		function persistQueueTab(ls, v) {
			try { ls?.setItem?.(QUEUE_TAB_KEY, v === 'in' ? 'in' : 'out'); } catch { /* private mode */ }
			return v === 'in' ? 'in' : 'out';
		}
		const SB = {
			call: null, tab: 'user', tabUser: null, tabAgent: null,
			view: null, listEl: null, regionArea: null, tabBar: null, busy: false,
			aside: null, // r26 H6：侧栏根（底部资源入口挂载/兜位观察用）
			lastIdx: null, lastDir: null,
			dimList: false, // 三态 tab（回炉 2026-12-29）：对外语境参与→熄；点 tab→亮
			wsAbsentWarned: false, // folder 整棵缺席诊断：每 boot 一次（pinGuard 配套）
			threadBound: new Set(), // F1'：线程绑定 sid 集（threadIndex sessionId）——用户 tab 树排除协作线程行
			obs: null, ro: null,
			agentIds: new Set(), // 保留：队列路由/徽标口径消费（不触碰原生树）
		};
		function sbEl(tag, cls, text) {
			const el = document.createElement(tag);
			if (cls) el.className = cls;
			if (text != null) el.textContent = text;
			return el;
		}
		// B-2（遍历员 2026-12-29）：绑定失败可见提示——catch 不许静默，行 toast。
		// P2 #10：可选 actions = [{label, onClick}]——失败提示可重试/可引导发起新会话。
		function toastEdge(msg, actions) {
			try {
				let host = document.querySelector('[data-a2a-toasts]');
				if (!host) {
					for (const el of (document.body?.children ?? [])) {
						if (el && typeof el.getAttribute === 'function' && el.getAttribute('data-a2a-toasts') !== null) { host = el; break; }
					}
				}
				if (!host) {
					host = document.createElement('div');
					host.setAttribute('data-a2a-toasts', '');
					document.body.appendChild(host);
				}
				const t = document.createElement('div');
				t.className = 'a2a-scope';
				t.setAttribute('data-a2a-toast', '');
				t.textContent = msg;
				if (Array.isArray(actions)) {
					for (const act of actions) {
						if (!act || typeof act.onClick !== 'function') continue;
						const btn = document.createElement('button');
						btn.type = 'button';
						btn.className = 'a2a-btn';
						btn.setAttribute('data-a2a-toast-action', String(act.label ?? '重试'));
						btn.textContent = String(act.label ?? '重试');
						btn.addEventListener('click', (ev) => {
							try { ev?.stopPropagation?.(); } catch { /* degrade */ }
							try { t.remove(); } catch { /* already gone */ }
							try { act.onClick(); } catch { /* action degrade */ }
						});
						t.appendChild(btn);
					}
				}
				host.appendChild(t);
				setTimeout(() => t.remove(), 5000);
			} catch { /* degrade */ }
		}
		function sbSetTab(tab) {
			SB.tab = tab === 'agent' ? 'agent' : 'user';
			SB.dimList = false; // 回炉三态（用户报 2026-12-29）：点任一 tab=显式看列表 → 高亮回归（裁定 #5 熄灭仅在对外语境参与时）
			try { localStorage.setItem(SESSIONS_TAB_KEY, SB.tab); } catch { /* private mode */ }
			// 用户裁定 2026-12-29 #3：切 tab 只切左侧列表内容，不算模式生效——
			// 右栏面板保持原状不动；面板迁移一律由选中态变化驱动。
			sbApplyVisibility();
			try { threadDraftVisibility(); } catch { /* degrade */ }
			if (SB.tab === 'agent') sbRefresh();
		}
		function sbApplyVisibility() {
			try {
				// 三态模型（回炉 2026-12-29）：dim=动作驱动的列表熄灭态——点 pinned 行
				// /boot 语境恢复 → 熄（裁定 #5）；点任一 tab → 该 tab 亮（状态①②）。
				// 纯只读派生（当前==sid 恒熄）会把「浏览列表」误压成 0/0——废除。
				const dim = SB.dimList === true;
				if (SB.tabUser) SB.tabUser.setAttribute('data-active', !dim && SB.tab === 'user' ? '1' : '0');
				if (SB.tabAgent) SB.tabAgent.setAttribute('data-active', !dim && SB.tab === 'agent' ? '1' : '0');
				if (SB.view) {
					if (SB.tab === 'agent') sbPlaceView(); // r26 D1：placement 携带开合（矩形无效即摘，见 sbPlaceView 注）
					else SB.view.removeAttribute('data-open');
				}
			} catch { /* never break the host sidebar */ }
		}
		// 「用户会话」tab 滤掉对外工作区文件夹节点（用户裁定 2026-12-29 #2/#4）：
		// 原生树会把每个 workspace 渲染成文件夹（含对端实例的对外工作区），而
		// registry 无 workspace 隐藏位——退路=插件层渲染过滤（裁定明示允许）。
		// 只动 display，不删节点不碰数据；title 命中「对外工作区」即隐藏（own-id
		// 等值为兜底），工作区不存在时全部还原（零残留）。
		SB.hiddenRows = new Set();
		function filterEdgeWorkspaceRows() {
			try {
				for (const el of SB.hiddenRows) { if (el.isConnected) el.style.display = ''; }
				SB.hiddenRows = new Set();
				// 用户裁定 2026-12-29 #4：不限自家 id——用户会话 tab 下隐藏一切 title
				// 为「对外工作区」的 workspace 行及其子行（实测 18981 能看到对端实例
				// 的对外工作区文件夹 a6c66ecb）。own-id 等值保留为兜底（title 缺失
				// 时仍按自家 id 命中）。
				const rows = document.querySelectorAll('[data-row-key]');
				// 2026-12-29 P0 再裁定（用户抓「侧边栏列表不对」）：树=纯文件夹视图
				// （DSH/未分组，外来工作区隐藏），任何会话行不落在工作区区顶层——
				// 自家 pinned 树行与外来行同等隐藏（原豁免撤销：入口=上方合成行唯一，
				// 树行重复且形态错误）。pinSession 机制保留（sid 持久），仅 UI 不渲染。
				const ownPinKey = EDGE_SID ? 'session:' + EDGE_SID : null;
				let hiding = false;
				for (const row of rows) {
					const key = row.getAttribute('data-row-key') ?? '';
					const isEdgeWs = (OUR.edgeWorkspaceId && key === 'workspace:' + OUR.edgeWorkspaceId)
						|| (key.startsWith('workspace:') && row.textContent.includes('对外工作区'));
					if (isEdgeWs) {
						row.style.display = 'none';
						SB.hiddenRows.add(row);
						hiding = true; // 其后的兄弟行 = 该组子行（会话/溢出），直到下一个组
						continue;
					}
					// F1'（2026-12-29 终验）：用户 tab 泄漏协作线程行——线程绑定会话
					// （ensureThreadSession 物化的 sid，真源=threadIndex 行 sessionId，
					// 不按标题猜）不进用户会话树（Rev.2.7 会话域分离）；智能体会话
					// tab（threadIndex 驱动的自有视图）不受影响——单一过滤函数两处
					// 共用一套口径。
					if (!hiding && SB.threadBound?.size && key.startsWith('session:') && SB.threadBound.has(key.slice(8))) {
						row.style.display = 'none';
						SB.hiddenRows.add(row);
						continue;
					}
					if (hiding) {
						if (key.startsWith('workspace:')) { hiding = false; continue; }
						if (key.startsWith('session:') || key.startsWith('overflow:')) {
							row.style.display = 'none';
							SB.hiddenRows.add(row);
						}
					}
				}
				// folder 整棵缺席诊断（18981 现场 2026-12-29：workspace list 内存态
				// 不含对外工作区——不是 display:none，树里就没渲染）。宿主内存态缺口
				// 如实 warn 一次，配合车道 A state 作用域修复定位。
				if (OUR.edgeWorkspaceId && !SB.wsAbsentWarned) {
					const hasFolder = document.querySelector('[data-row-key="workspace:' + String(OUR.edgeWorkspaceId).replace(/"/g, '\\"') + '"]');
					if (!hasFolder) {
						SB.wsAbsentWarned = true;
						uiLog('warn', 'ui_workspace_row_absent', { workspaceId: String(OUR.edgeWorkspaceId ?? ''), sid: EDGE_SID ? String(EDGE_SID) : undefined, tab: SB.tab, note: 'edge workspace row absent from session tree (workspace list memory vs registry mismatch)' });
					}
				}
				// 宿主 pinned 区顶层野行补藏（folder 窗口覆盖不到的渲染位）：自家
				// pinned 会话行在树顶层独立渲染时与文件夹同级——与外来行同等隐藏。
				if (ownPinKey) {
					const pin = document.querySelector('[data-row-key="' + ownPinKey.replace(/"/g, '\\"') + '"]');
					if (pin && pin.isConnected && pin.style.display !== 'none') {
						pin.style.display = 'none';
						SB.hiddenRows.add(pin);
					}
				}
			} catch { /* never break the host sidebar */ }
		}
		// 量测原生树区域矩形 → 自有 fixed 容器就位（只读量测，零原生写入）。
		// r26 D1（r25 B7b FAIL 定案）：收起动画期 regionArea rect<60 摘 data-open
		// 后，展开沿无人重放 sbApplyVisibility（bar 仍连着→sbRemountTabBar 不触发）
		// =「tab 亮但树视图不还原」。修=placement 本身携带开合语义：tab=agent 且
		// 矩形有效 → 置 data-open；矩形无效 → 摘。ro/resize/mutation 每拍重放量测，
		// 展开沿最迟下一拍自愈（幂等，零状态残留）。
		function sbPlaceView() {
			if (!SB.view) return false;
			const want = SB.tab === 'agent';
			const ra = SB.regionArea;
			if (!ra || !want) { SB.view.removeAttribute('data-open'); return false; }
			const r = ra.getBoundingClientRect();
			if (r.width < 60 || r.height < 60) { SB.view.removeAttribute('data-open'); return false; }
			SB.view.style.top = Math.round(r.top) + 'px';
			SB.view.style.left = Math.round(r.left) + 'px';
			SB.view.style.width = Math.round(r.width) + 'px';
			SB.view.style.height = Math.round(r.height) + 'px';
			SB.view.setAttribute('data-open', '1');
			return true;
		}
		// r34-RC-5（B 线实拍⑤）：旧线程壳会话打开 → 自动路由聚合会话视图
		// （线程作为上下文标注由联系人面板承载），旧壳不再以裸会话形态出现。
		// 判定=当前会话 ∉ threadIndex 绑定集 且 标题含某 peer 线程 subject。
		SB.routedShells = new Set();
		function sbRender(idx, dir, stale = false) {
			if (!SB.listEl) return;
			const list = SB.listEl;
			// 稳定性单（用户裁定 2026-12-29「文件夹时有时无」）：一次性构建→整帧
			// 替换（消灭清空与重绘间的异步空窗闪烁）；RPC 失败拍=陈旧优于空白。
			const frag = document.createDocumentFragment();
			// 「智能体会话」视图 = 联系人树（真件 class：groupSection/projectRow/
			// sessionRow）。联系人=文件夹（展开显示会话条目，Rev.2.5g 记忆展开）；
			// 点会话条目 → 中区线程视图 + 右栏三 tab（Rev.2.5f）。数据源 =
			// directory(排除 self) ∪ threadIndex 的 peer 集。
			const selfId = dir?.self?.deviceId ?? null;
			const contacts = new Map((dir?.contacts ?? []).filter((c) => c.relation !== 'self').map((c) => [c.deviceId, c]));
			const perPeer = new Map();
			for (const it of idx?.items ?? []) {
				const peer = it.peerDeviceId;
				if (!peer || (selfId && peer === selfId)) continue;
				const agg = perPeer.get(peer) ?? { total: 0, active: 0, lastAt: '' };
				agg.total += 1;
				if (!QUEUE_CLOSED_STATES.has(it.status)) agg.active += 1;
				if (String(it.lastAt ?? '') > agg.lastAt) agg.lastAt = String(it.lastAt ?? '');
				perPeer.set(peer, agg);
			}
			const pendingBy = new Map();
			for (const a of (LIVE.approvals?.pending ?? [])) {
				if (a?.fromDeviceId) pendingBy.set(a.fromDeviceId, (pendingBy.get(a.fromDeviceId) ?? 0) + 1);
			}
			const ids = new Set([...contacts.keys(), ...perPeer.keys()]);
			if (!ids.size) {
				// F2（P2.5 审查）：空态判据以 idx 为准——数据面故障 ≠ 真空态（禁静默降级）。
				SB.hasRenderedContacts = false;
				// SB-6（r25）：空态卡片自绘（bhn1Oq_sessionOverflowButton 真件 hash
				// 跨版本死类 → Desktop 裸奔实拍；a2a-sb-empty token 卡片零 hash 依赖）。
				// r26 H6：空态卡不放裸按钮——资源入口移驻侧栏底部 action 区后，指引
				// 以内嵌文案随卡给出（用户裁定：内嵌一句指引文案）。
				frag.appendChild(sbEl('div', 'a2a-sb-empty', idx ? '还没有外部智能体联系人——在侧栏底部「资源中心」可发现附近的智能体，被发现/配对后也会出现在这里。' : '联系人暂不可用——稍后自动重试。'));
				list.replaceChildren(frag);
				return;
			}
			const rows = [];
			for (const id of ids) {
				const c = contacts.get(id) ?? { deviceId: id };
				const agg = perPeer.get(id) ?? null;
				// 稳定性单：删除自动归档分类（社交软件模型 Rev.2.8——联系人列表=
				// 好友列表，配对即固定）——联系人不再按活跃度自动挪组，主列表按
				// lastAt 稳定排序常驻；归档只允许用户显式动作（一期未提供）。
				rows.push({ id, c, agg, pending: pendingBy.get(id) ?? 0, lastAt: agg?.lastAt ?? String(c.lastActivity ?? '') });
			}
			rows.sort((a, b) => String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? '')));
			// r34-P2/S1（spec 003 §5.0/§5C-1/§4A）：联系人单层列表——文件夹树/线程行/
			// 人工「发起新会话」入口全部撤出（上下文自治）。行=字母圆徽+名+备注+
			// 在线圆点（绿/灰，TTL=peerTtlMs 12s）+待审批徽标。点击联系人=中区
			// 聚合会话原生导航（P3 collabSessionId 唯一活跃）+右栏联系人三 tab。
			const renderRow = (r, target) => {
				const title = displayTitle(r.c);
				// r34-D2（B 线实桥：Desktop 宿主 YDXeBa_projectRow 非行内 flex → 徽/名/点
				// 纵向塌陷）：行结构全部改自有类+自带 flex 布局，不依赖宿主类；
				// 间距=宿主原生行真值（探针 2026-12-30：pad 0 8px / gap 6px / h34 /
				// fs14 / radius12），贴边留白=margin 0 8px。
				const section = sbEl('div', 'a2a-contact-section');
				const row = sbEl('div', 'a2a-contact-row');
				row.setAttribute('role', 'treeitem');
				row.setAttribute('data-a2a-contact', r.id);
				row.setAttribute('data-a2a-contact-row', '');
				const m6RowOwner = m6FeatureEnabled() ? m6ContactOwner(r.c, SB.m6Profiles) : { known: false, profileId: null, label: '' };
				if (m6RowOwner.label) row.setAttribute('data-a2a-m6-contact-owner', m6RowOwner.profileId ?? '');
				// 在线判定（spec §5.4）：seenMsAgo ≤ peerTtlMs（默认 12s，announce
				// 间隔 2.5s）；离线=最近可见诚实态（禁幽灵在线），数据源=discoveryList。
				const peer = (SB.disc?.peers ?? []).find((x) => String(x?.deviceId ?? '') === String(r.id)) ?? null;
				const seenMs = Number(peer?.seenMsAgo ?? NaN);
				const online = peer != null && Number.isFinite(seenMs) && seenMs <= 12_000;
				row.setAttribute('data-online', online ? '1' : '0');
				row.title = title
					+ (r.c?.remark ? ' · ' + String(r.c.remark) : '')
					+ (online ? ' · 在线' : (peer != null && Number.isFinite(seenMs) ? ' · 最近可见 ' + Math.max(1, Math.round(seenMs / 1000)) + ' 秒前' : ' · 离线'))
					+ (r.agg ? ' · ' + r.agg.total + ' 条协作' : '');
				// 字母圆徽（自造仅限零语义占位；真实名首字符）
				const avatar = sbEl('span', 'a2a-avatar', avatarChar(title));
				avatar.setAttribute('data-a2a-avatar', '');
				row.appendChild(avatar);
				const text = sbEl('span', 'a2a-contact-text');
				text.appendChild(sbEl('span', 'a2a-contact-name', title));
				if (r.c?.remark) {
					const rk = sbEl('span', 'a2a-contact-remark', String(r.c.remark));
					rk.setAttribute('data-a2a-row-remark', '');
					text.appendChild(rk);
				}
				row.appendChild(text);
				if (m6RowOwner.label) {
					const own = sbEl('span', 'a2a-m6-badge', '对外身份：' + m6RowOwner.label);
					own.setAttribute('data-tone', 'info');
					own.setAttribute('data-a2a-m6-contact-owner-label', m6RowOwner.profileId ?? '');
					row.appendChild(own);
				}
				const dot = sbEl('span', 'a2a-dot');
				dot.setAttribute('data-a2a-dot', '');
				dot.setAttribute('data-online', online ? '1' : '0');
				row.appendChild(dot);
				if (r.pending > 0) row.appendChild(sbEl('span', 'a2a-badge', String(r.pending > 99 ? '99+' : r.pending)));
				row.addEventListener('click', () => {
					// 联系人点击=打开对话：有聚合会话→中区原生导航；无线程→
					// composer 就绪（首封消息自动开线程，§4A 零人工入口语义）。
					// r34-D4：右栏联动=联系人详情面（mock 语义）。
					try { THREAD.tabHint = 'detail'; } catch { /* degrade */ }
					const items = ((idx?.items ?? [])).filter((it) => it.peerDeviceId === r.id)
						.slice().sort((a, b) => String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? '')));
					const top = items[0] ?? null;
					const sid = items.map((it) => String(it?.collabSessionId ?? it?.sessionId ?? '')).find(Boolean) ?? null;
					if (top) {
						openThreadCenter({ peerDeviceId: r.id, threadKey: top.threadKey ?? '', sessionId: sid, collabSessionId: String(top?.collabSessionId ?? '') || sid, subject: top.subject ?? '' }, title);
					} else {
						chooseThread({ deviceId: r.id, threadKey: 't-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8), displayName: title, subject: '新协作会话', newThread: true });
					}
				});
				section.appendChild(row);
				target.appendChild(section);
			};
			for (const r of rows) renderRow(r, frag);
			if (stale) {
				// RPC 失败拍：展示的是上一帧陈旧数据——尾部一行轻量状态（不占主视觉）
				const note = sbEl('div', 'a2a-stale-note', '联系人状态暂时不可用——自动重试中。');
				note.setAttribute('data-a2a-stale-note', '1');
				frag.appendChild(note);
			}
			list.replaceChildren(frag);
			SB.hasRenderedContacts = true;
		}
		async function sbRefresh() {
			if (!SB.call || SB.busy) return;
			SB.busy = true;
			try {
				const [idx, dir] = await Promise.all([
					SB.call('threadIndex').catch(() => null),
					SB.call('directory').catch(() => null),
					m6FeatureEnabled() ? Promise.resolve().then(() => SB.call('profile.list', {})).then((r) => {
						const list = Array.isArray(r?.profiles) ? r.profiles : (Array.isArray(r?.items) ? r.items : (Array.isArray(r) ? r : []));
						SB.m6Profiles = list;
						return list;
					}).catch(() => null) : Promise.resolve(null),
				]);
				// 稳定性单（用户裁定 2026-12-29「文件夹时有时无」）：陈旧优于空白——
				// RPC 失败拍不清列表不重建：上一帧有联系人就原帧保留，只在尾部补
				// 一行轻量状态；上一帧为空/从未成功过才走「暂不可用」渲染。
				const stale = !idx;
				if (idx) {
					SB.lastIdx = idx; SB.lastDir = dir ?? SB.lastDir;
					// F1'：绑定 sid 集（真源=threadIndex 行 sessionId）→ 用户 tab 树过滤
					// r34：聚合会话优先（旧壳不在绑定集 → RC-5 可路由）
					try { SB.threadBound = new Set((idx.items ?? []).map((it) => String(it?.collabSessionId ?? it?.sessionId ?? '')).filter(Boolean)); } catch { /* keep prev */ }
				// r34-P2/S1：发现快照喂在线圆点（peerTtlMs 12s 判定；不可用=灰点，
				// 零静默降级——点态诚实）。
				SB.call('discoveryList').then((snap) => {
					SB.disc = snap ?? null;
					try {
						for (const rowEl of (SB.listEl?.querySelectorAll?.('[data-a2a-contact-row]') ?? [])) {
							const dev = rowEl.getAttribute('data-a2a-contact');
							const px = (snap?.peers ?? []).find((x) => String(x?.deviceId ?? '') === String(dev)) ?? null;
							const sn = Number(px?.seenMsAgo ?? NaN);
							const on = px != null && Number.isFinite(sn) && sn <= 12_000;
							rowEl.setAttribute('data-online', on ? '1' : '0');
							const d2 = rowEl.querySelector('[data-a2a-dot]');
							if (d2) d2.setAttribute('data-online', on ? '1' : '0');
						}
					} catch { /* dot refresh best-effort */ }
				}).catch(() => { /* discovery unavailable → dots stay gray (honest) */ });
				}
				if (SB.tab !== 'agent') return;
				if (stale && SB.lastIdx && SB.hasRenderedContacts) {
					if (!SB.listEl.querySelector('[data-a2a-stale-note]')) {
						const note = sbEl('div', 'a2a-stale-note', '联系人状态暂时不可用——自动重试中。');
						note.setAttribute('data-a2a-stale-note', '1');
						SB.listEl.appendChild(note);
					}
					return;
				}
				sbRender(SB.lastIdx, SB.lastDir, stale);
				// F1'：threadIndex 到达后重跑用户 tab 树过滤（绑定 sid 集已更新——
				// 宿主树重渲染的协作线程行在本拍内归位，单一过滤函数同一口径）。
				try { filterEdgeWorkspaceRows(); } catch { /* degrade */ }
			} finally {
				SB.busy = false;
			}
		}
		// （资源中心 3.5s 提示条已随 Rev.2.5m 裁决移除——条目点击=右栏资源视图）

		// 对外智能体徽标（收敛单 D2 批准保留：原生 pinned 行上的只读装饰注入，
		// 无状态机）。落点=宿主会话树里钉存 sid 的原生行 [data-row-key="session:<sid>"]；
		// 数据 = LIVE.approvals（5s 轮询）；行由宿主渲染，徽标 span 缺失即补挂
		// （侧栏 observer + liveSubscribe 双触发），只写自有 span 不碰原生行其它部分。
		function sbUpdatePinBadge() {
			if (!EDGE_SID) return;
			try {
				// 徽标落点=入口合成行（2026-12-29 P0 裁定「badge 挂本行」）——
				// 单一徽标面，树行不再重复挂。
				const row = (ENTRY_ROW && ENTRY_ROW.isConnected) ? ENTRY_ROW
					: document.querySelector('[data-a2a-edge-entry]');
				if (!row) return;
				let badge = row.querySelector(':scope > [data-a2a-edge-badge]');
				if (!badge) {
					badge = sbEl('span', 'a2a-badge');
					badge.setAttribute('data-a2a-edge-badge', '');
					badge.style.display = 'none';
					row.appendChild(badge);
				}
				const n = LIVE.approvals?.pending ? dedupePending(LIVE.approvals.pending).length : Number(LIVE.approvals?.badge ?? 0);
				const txt = n > 99 ? '99+' : String(n);
				try { fallbackApplyBadge(n); } catch { /* degrade */ }
				if (badge.textContent === txt && (n > 0) === (badge.style.display !== 'none')) return;
				badge.textContent = txt;
				badge.style.display = n > 0 ? '' : 'none';
			} catch { /* never break the host sidebar */ }
		}

		// ── SB-3（r24）：tab 条重挂统一收口 ──────────────────────────────────
		// 宿主 React 重渲染摘走自有 tab 条后重挂。此前重挂只 insertBefore 不重放
		// 可见性——任何「恢复/重挂」路径若绕过 sbApplyVisibility，dimList 语义
		// （对外语境双 tab 熄灭）就可能在恢复拍丢失 =「智能体会话」间歇性复亮。
		// 收口：重挂成功后必过 sbApplyVisibility（幂等、只读派生，幂等重放零副
		// 作用）；observer 与测试共用同一路径。
		function sbRemountTabBar() {
			const bar = SB.tabBar;
			if (!bar || bar.isConnected) return false;
			const ra = SB.regionArea;
			if (!ra?.parentElement) return false;
			ra.parentElement.insertBefore(bar, ra);
			sbApplyVisibility(); // 重挂恢复路径统一过可见性派生（dimList 语义不丢）
			return true;
		}
		// ── r26 H6（用户裁定定案）：资源中心入口=侧栏底部 action 区行式入口 ──
		// 位置=宿主底部 action 容器（结构探测：_settingsArea/_footArea——Desktop
		// 2.0.18 bJOniG 实证 footArea=[footerActions, settingsArea(更多)]，插入
		// settingsArea 首位=与「更多」同容器同层常驻贴底；regionArea flex:1 故
		// 底部位置不随列表增减/滚动变化）。旧宿主无 footArea → aside 末尾自绘
		// dock（margin-top:auto，flex 列布局下同样钉底）。行结构/菜单行为与 r25
		// SB-8 版本零变化（data-a2a-res-menu 锚点/label 类/四菜单项原样），仅
		// 载体从 agentview 内裸按钮换为底部行。幂等重挂：SB.obs 兜底 observer
		// 每拍自查（宿主 React 重渲染摘除 → 下一拍归位）。
		function mountResBottomEntry(aside) {
			try {
				if (!aside || typeof aside.appendChild !== 'function') return false;
				// 宿主底部 action 容器：settingsArea 优先（更多所在行容器），退
				// footArea，再退自绘 dock（aside 最后子元素，margin-top:auto 钉底）。
				let host = null;
				try { host = aside.querySelector(':scope [class*="_settingsArea"]') ?? aside.querySelector(':scope [class*="_footArea"]'); } catch { host = null; }
				if (!host) {
					host = null;
					try { host = aside.querySelector(':scope > [data-a2a-sb-dock]'); } catch { host = null; }
					if (!host) {
						host = sbEl('div', 'a2a-scope a2a-sb-dock');
						host.setAttribute('data-a2a-sb-dock', '');
						aside.appendChild(host);
					}
				}
				// 幂等：已在场（含宿主重渲染后幸存）→ 只补引用不重建。在场扫描用
				// getAttribute 兜 attrs（真实 DOM/测试 stub 双兼容，querySelector 桩
				// 有限——手写子树扫描，不依赖宿主查询能力）。
				let existing = null;
				const scan = (n) => {
					if (existing || !n) return;
					let hit = false;
					try { hit = typeof n.getAttribute === 'function' ? n.getAttribute('data-a2a-res-row') != null : false; } catch { hit = false; }
					if (!hit && n.attrs && 'data-a2a-res-row' in n.attrs) hit = true;
					if (hit) { existing = n; return; }
					const kids = n.children;
					if (kids) for (const c of kids) scan(c);
				};
				scan(host);
				if (existing) return true;
				const menuBtn = sbEl('button', 'a2a-res-row');
				menuBtn.type = 'button';
				menuBtn.setAttribute('data-a2a-res-row', '');
				menuBtn.setAttribute('data-a2a-res-menu', ''); // 收起态规则锚点（r22 口径不变）
				menuBtn.setAttribute('aria-label', '资源中心');
				menuBtn.title = '资源中心——发现附近智能体、能力声明、对外工作区、记忆库';
				const menuIc = sbEl('span', 'a2a-res-menu-ic');
				menuIc.innerHTML = GLYPHS.resource;
				menuBtn.appendChild(menuIc);
				menuBtn.appendChild(sbEl('span', 'a2a-res-menu-label', '资源中心'));
				const menu = sbEl('div', 'a2a-res-menu');
				const entries = [
					// P3 转真：发现页=真实发现列表+配对操作；能力声明页=本侧
					// AgentCard。对外工作区/记忆与知识库仍=诚实空态页（P3 未含，
					// 禁假数据）。
					{ name: '发现（附近智能体）', make: () => discoveryCenterView(SB.call) },
					...(m6FeatureEnabled() ? [{ name: '插件与技能（能力源）', make: () => m6CapabilitySourceView(SB.call) }] : []),
					{ name: '能力声明与策略', make: () => capabilityCenterView(SB.call) },
					{ name: '协作设置', make: () => collabSettingsView(SB.call) },
					{ name: '对外工作区', body: '对外工作区随 P3 后续批次交付。当前工作区已随插件启用创建（本地目录），视图载体随后续批次接入。' },
					{ name: '记忆与知识库', body: '协作记忆库视图随 P3 后续批次交付。' },
				];
				for (const en of entries) {
					const item = sbEl('button', 'a2a-res-item', en.name);
					item.type = 'button';
					item.setAttribute('data-a2a-res-entry', en.name);
					item.addEventListener('click', () => { resMenuClose(); openResView(en); });
					menu.appendChild(item);
				}
				const resMenuClose = () => {
					menu.removeAttribute('data-open');
					document.removeEventListener('keydown', resMenuEsc, true);
					document.removeEventListener('mousedown', resMenuOutside, true);
				};
				const resMenuEsc = (e) => { if (e.key === 'Escape' && !e.isComposing) resMenuClose(); };
				const resMenuOutside = (e) => { if (!menu.contains(e.target) && !menuBtn.contains(e.target)) resMenuClose(); };
				menuBtn.addEventListener('click', () => {
					if (menu.getAttribute('data-open') === '1') { resMenuClose(); return; }
					menu.setAttribute('data-open', '1');
					// fixed 锚定弹层：按行矩形现场换算 viewport 坐标，向上弹出
					// （资源行在侧栏底部），宽度随行宽（≥200px）。
					const rr = menuBtn.getBoundingClientRect();
					menu.style.position = 'fixed';
					menu.style.left = Math.round(rr.left) + 'px';
					menu.style.width = Math.round(Math.max(rr.width, 200)) + 'px';
					menu.style.bottom = Math.round(window.innerHeight - rr.top + 4) + 'px';
					menu.style.zIndex = '40';
					document.addEventListener('keydown', resMenuEsc, true);
					document.addEventListener('mousedown', resMenuOutside, true);
				});
				// 插入：宿主 settingsArea 首位（「更多」之前=旧版资源中心在更多之上的层级）；
				// 自绘 dock 直接装载。
				if (host.getAttribute?.('data-a2a-sb-dock') != null) {
					host.appendChild(menuBtn);
					host.appendChild(menu);
				} else if (typeof host.insertBefore === 'function' && host.firstChild) {
					host.insertBefore(menuBtn, host.firstChild);
					host.insertBefore(menu, menuBtn.nextSibling);
				} else {
					host.appendChild(menuBtn);
					host.appendChild(menu);
				}
				return true;
			} catch { return false; }
		}

		// 侧栏父容器为 CSS grid 时（NEXT 宿主），把 tab 条放进最宽列轨并拉伸，
		// 避免 grid item 自动落进 4px 窄列被压扁；非 grid 宿主清零内联样式零影响。
		function fitTabBarGrid(tabBar) {
			try {
				const parent = tabBar?.parentElement;
				if (!parent) return;
				const cs = getComputedStyle(parent);
				if (cs.display !== 'grid' && cs.display !== 'inline-grid') {
					if (tabBar.style.gridColumn) tabBar.style.gridColumn = '';
					if (tabBar.style.justifySelf) tabBar.style.justifySelf = '';
					if (tabBar.style.gridRow) tabBar.style.gridRow = '';
					if (tabBar.style.alignSelf) tabBar.style.alignSelf = '';
					tabBar.__a2aGridParent = null;
					tabBar.__a2aGridCol = null;
					return;
				}
				const cols = String(cs.gridTemplateColumns || '').trim().split(/\s+/);
				let best = -1;
				let bestW = 0;
				for (let i = 0; i < cols.length; i++) {
					const m = /^(\d+(?:\.\d+)?)px$/.exec(cols[i]);
					// 非 px 值（auto/fr 等）按 0 处理
					const w = m ? parseFloat(m[1]) : 0;
					if (w > bestW) { bestW = w; best = i; }
				}
				if (best >= 0 && bestW >= 120) {
					tabBar.style.gridColumn = String(best + 1);
					tabBar.style.justifySelf = 'stretch';
					tabBar.__a2aGridParent = parent;
					tabBar.__a2aGridCol = best + 1;
				}
				// NEXT 宿主：tabBar 自动落位到隐式行、跑到 regionArea 下方。
				// 布局已正确（tabBar 可见且在 region 正上方）时不重复写（幂等）。
				const region = tabBar.nextElementSibling;
				if (!region) return;
				try {
					const tbRect = tabBar.getBoundingClientRect();
					const rgRect = region.getBoundingClientRect();
					if (tbRect.top > 0 && rgRect.top >= tbRect.bottom - 1) return;
				} catch { /* 量测失败继续补丁 */ }
				try {
					// 不写 parent 行模板：把 tabBar 放进 region 当前行，region 及后续行顺移一行
					// （隐式行高度=内容高度，天然够用；宿主重渲染后重新执行本步）。
					const rr = parseInt(getComputedStyle(region).gridRow, 10);
					if (!(rr >= 1)) return;
					tabBar.style.gridRow = String(rr);
					tabBar.style.alignSelf = 'start';
					for (const el of parent.children) {
						if (el === tabBar) continue;
						try {
							const g = parseInt(getComputedStyle(el).gridRow, 10);
							if (g >= rr) el.style.gridRow = String(g + 1);
						} catch { /* 单个子元素失败忽略 */ }
					}
				} catch { /* 静默降级 */ }
			} catch { /* 静默降级 */ }
		}

		function injectSidebarSessions(call) {
			// Rev.3 净室重建：自有 tab 条（additive 插在原生树区上方）+ 自有树容器
			// （fixed 覆盖量测区，隐藏即还原）+ 资源中心置底。零原生节点触碰：
			// 不藏原生树、不扫原生行、不改原生样式；observer 只护自有节点。
			SB.call = call;
			try { SB.tab = localStorage.getItem(SESSIONS_TAB_KEY) === 'agent' ? 'agent' : 'user'; } catch { /* default */ }
			let tries = 0;
			const attach = () => {
				tries += 1;
				try {
					const slotWrap = document.querySelector('[data-slot="sidebar.workspaces"]');
					// r22（2.0.18 实证）：regionArea 真 class hash 跨版本不同（CLI=hHd-Xa /
					// Desktop 2.0.18=bJOniG）——写死前缀必死，改后缀探测 _regionArea，
					// 找不到再退 parentElement（旧行为兜底）。
					const regionArea = slotWrap?.closest('[class*="_regionArea"]') ?? slotWrap?.parentElement;
					if (!regionArea || !slotWrap) return false;
					SB.regionArea = regionArea;
					// tab 条：原生树区上方（additive 兄弟节点，宿主重渲染摘除后重挂）
					let tabBar = regionArea.parentElement.querySelector(':scope > [data-a2a-tabs]');
					if (!tabBar) {
						tabBar = sbEl('div', 'a2a-scope a2a-tabs');
						tabBar.setAttribute('data-a2a-tabs', '');
						// r35 轻微项2：tab=label+icon 双子结构（textContent 语义不变——
						// label span 承载文字；收起态 CSS 切纯图标钮，入口恒在）。
						const tUser = sbEl('button', 'a2a-tab');
						// r34-P2（spec 003 §5.0）：联系人语义收敛——tab 名随单层联系人列表
						const tAgent = sbEl('button', 'a2a-tab');
						tUser.appendChild(sbEl('span', 'a2a-tab-label', '用户会话'));
						tAgent.appendChild(sbEl('span', 'a2a-tab-label', '智能体联系人'));
						const tUserIc = sbEl('span', 'a2a-tab-ic');
						tUserIc.innerHTML = GLYPHS.person;
						const tAgentIc = sbEl('span', 'a2a-tab-ic');
						tAgentIc.innerHTML = GLYPHS.contacts;
						tUser.appendChild(tUserIc);
						tAgent.appendChild(tAgentIc);
						tUser.type = 'button'; tAgent.type = 'button';
						tUser.addEventListener('click', () => sbSetTab('user'));
						tAgent.addEventListener('click', () => sbSetTab('agent'));
						tabBar.appendChild(tUser);
						tabBar.appendChild(tAgent);
						SB.tabUser = tUser;
						SB.tabAgent = tAgent;
						regionArea.parentElement.insertBefore(tabBar, regionArea);
					} else {
						SB.tabUser = tabBar.querySelector('.a2a-tab:nth-child(1)');
						SB.tabAgent = tabBar.querySelector('.a2a-tab:nth-child(2)');
					}
					// 每次 attach 都校正：宿主重渲染可能摘除重挂 tabBar 或替换父容器
					fitTabBarGrid(tabBar);
					// r35：图标钮无障碍名——收起态只剩图标（label span 被 CSS 隐藏），
					// title+aria-label 恒补（真机实证两钮两者皆空）。
					for (const [el, name] of [[SB.tabUser, '用户会话'], [SB.tabAgent, '智能体联系人']]) {
						try { el.title = name; el.setAttribute('aria-label', name); } catch { /* degrade */ }
					}
					SB.tabBar = tabBar;
					// 智能体视图：自有 fixed 容器（真件 bhn1Oq/YDXeBa 结构）
					let view = document.body.querySelector(':scope > [data-a2a-agentview]');
					if (!view) {
						view = sbEl('div', 'a2a-scope a2a-agentview');
						view.setAttribute('data-a2a-agentview', '');
						const root = sbEl('div', 'bhn1Oq_root');
						const listArea = sbEl('div', 'bhn1Oq_listArea');
						const treeBody = sbEl('div', 'bhn1Oq_treeBody bhn1Oq_wide');
						const list = sbEl('div', 'bhn1Oq_list');
						treeBody.appendChild(list);
						listArea.appendChild(treeBody);
						root.appendChild(listArea);
						// W4/r26 H6：资源中心入口不再进 agentview（树区底裸按钮位撤除）——
						// 移驻侧栏底部 action 区常驻（mountResBottomEntry，见下）。
						view.appendChild(root);
						SB.view = view;
						SB.listEl = list;
						document.body.appendChild(view); // fixed 定位挂 body（不进原生容器）
					} else {
						SB.view = view;
						SB.listEl = view.querySelector('.bhn1Oq_list');
					}
					// 兜位 observer：只护自有 tab 条（宿主 React 重渲染摘除后重挂）+
					// 底部资源入口（r26 H6：同兜底语义）+ 对外工作区文件夹过滤（子树
					// 行集变化即重过滤；display 写入不触发 childList，无回环）。除过滤
					// 的 display 外零原生写。
					SB.aside = regionArea.closest('[class*="_root"]') ?? regionArea.parentElement;
					mountResBottomEntry(SB.aside); // 底部 action 区入口（幂等，见函数注）
					SB.obs?.disconnect();
					SB.obs = new MutationObserver(() => {
						try {
							sbRemountTabBar(); // SB-3：重挂统一收口（重挂后必过 sbApplyVisibility）
							sbPlaceView();
							try { mountResBottomEntry(SB.aside ?? regionArea.closest('[class*="_root"]')); } catch { /* res row degrades */ }
							filterEdgeWorkspaceRows();
							sbUpdatePinBadge(); // 宿主重渲染重建树行 → 徽标补挂（D2）
						} catch { /* stay quiet */ }
					});
					SB.obs.observe(regionArea.parentElement, { childList: true, subtree: true });
					// r26 H6：底部 action 区在 aside 根下（nav 兜位观察覆盖不到）——
					// 同一 observer 加挂 aside 根（回调全幂等，无回环）。
					if (SB.aside && SB.aside !== regionArea.parentElement) SB.obs.observe(SB.aside, { childList: true, subtree: true });
					// 量测跟随：原生树区尺寸变化 → 重放自有视图矩形（只读量测）
					SB.ro?.disconnect();
					try {
						SB.ro = new ResizeObserver(() => sbPlaceView());
						SB.ro.observe(regionArea);
					} catch { /* older engine: window resize fallback below */ }
					window.addEventListener('resize', sbPlaceView);
					sbApplyVisibility();
					filterEdgeWorkspaceRows();
					sbUpdatePinBadge(); // 原生 pinned 行徽标随重渲染补挂（收敛单 D2）
					return true;
				} catch { return false; }
			};
			if (!attach()) {
				const t = setInterval(() => { if (attach() || tries > 40) clearInterval(t); }, 500);
				try { t.unref?.(); } catch { /* browser timers lack unref */ }
			}
			sbRefresh(); // 首刷：容器就绪后立即渲染（否则要等 30s 轮询）
			liveSubscribe((_u, ev) => { if (ev === 'rose') sbRefresh(); });
			SB.stop = startPollLoop({ intervalMs: 30000, fn: async () => { sbRefresh(); pinGuard(); sbUpdatePinBadge(); } });
			liveSubscribe(() => sbUpdatePinBadge());
			sbUpdatePinBadge();
		}

		function QueueRow({ it, onOpen }) {
			const st = statusLabelOf(it);
			const peer = it?.source === 'peer';
			const sourceLabel = peer ? (it.peerName || '对端') : '人类';
			return h('div', {
				onClick: onOpen,
				style: {
					padding: '10px 12px', borderRadius: 10, cursor: 'pointer',
					border: '1.5px solid transparent', background: 'transparent',
					display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 6,
				},
			},
				h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minHeight: 20 } },
					h('span', { style: { fontWeight: 600, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, String(it?.subject ?? it?.threadKey ?? '(无主题)')),
					badge(sourceLabel, peer ? SOURCE_PEER_STYLE : SOURCE_HUMAN_STYLE),
					h('span', { style: { marginLeft: 'auto', flexShrink: 0 } }, badge(st.label, st)),
				),
				h('div', { style: { fontSize: 12, color: 'var(--a2a-muted)', fontVariantNumeric: 'tabular-nums', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
					fmtTime(it?.lastAt) + ' · ' + String(it?.lastEvent ?? '')),
			);
		}

		function openEdgeWorkbench(attempt = 0, implicit = false) {
			// 显式进入工作台（入口行/导航/待办按钮）→ 释放资源视图保持。
			RP_RES_HOLD = false;
			if (RP.fallbackUi) return openFallbackPanel('workbench');
			// r35：被动调用（泵 rpSync）在面板被用户收起时静默跳过——不重试不 toast
			// （收起=用户意志；重开只由显式入口触发）。
			if (implicit && rpPanelCollapsedNow()) return true;
			// F2（冷态首点空面板）：右栏 tab 类型与 body 的注入是异步竞速——
			// openTab 先到而 body 未注册 = 空面板。等 RP.ready（两段注册都完成）
			// 再 openTab，有界重试兜住注入窗口。
			if (!RP.ready || !sidebarRightSvc?.openTab) {
				if (attempt < 40) { setTimeout(() => openEdgeWorkbench(attempt + 1), 250); return true; }
				uiLog('warn', 'ui_right_tab_inject_timeout', { tab: EDGE_TAB_KIND, attempt, sid: currentSessionIdNow() || undefined, note: 'edge workbench tab unavailable (registration window elapsed)' });
				toastEdge('对外工作台暂不可用——右侧面板尚未就绪，请稍后重试。');
				return false;
			}
			try {
				sidebarRightSvc.openTab(EDGE_TAB_KIND);
				return true;
			} catch (e) {
				if (attempt < 40) { setTimeout(() => openEdgeWorkbench(attempt + 1), 250); return true; }
				const msg = String(e?.message ?? e).slice(0, 120);
				uiLog('error', 'ui_right_tab_open_failed', { tab: EDGE_TAB_KIND, attempt, sid: currentSessionIdNow() || undefined, error: msg, note: 'openEdgeWorkbench openTab' });
				toastEdge('对外工作台打开失败：' + msg);
			}
			return false;
		}

		// 状态 → 原型 chip 语义类（prototype-v2 .chip 变体；视觉对稿用）
		const STATUS_KIND = {
			running: 'running', queued: 'queued', receipt: 'done', done: 'done', active: 'done',
			approved: 'done', authorized: 'done', paired: 'paired',
			pending: 'pending', pending_approval: 'pending',
			expired: 'failed', failed: 'failed', aborted: 'failed', rejected: 'failed', revoked: 'failed', terminated: 'failed',
			unverified: 'queued', archived: 'queued', paused: 'queued',
		};
		function chipEl(state, label) {
			return h('span', { className: 'a2a-chip s-' + (STATUS_KIND[String(state)] ?? 'queued') }, String(label));
		}
		const RISK_KIND = { high: 'failed', medium: 'pending', low: 'queued' };
		function ApprovalCard({ a, busy, err, onDecide }) {
			// 对稿重刻（prototype-v2 todoCardsHTML 卡面）：top=风险 chip+标题+pill(时间·来自)；
			// desc=summary；scope kv 行（类型/线程/指纹/能力）；btns=批准 primary/拒绝 danger/
			// 查看相关会话。F5 错误行=warnline 保留显因+重试。
			// r27（2026-12-30 用户裁定「拒绝就是拒绝，无批准放行通道」）：两类卡没有
			// 可批准态（引擎 decide() 硬拦对应，lib/approval-engine.mjs）——①fence 知情卡
			// （越界尝试已被拦截，仅告知）；②data_share（outside_workspace_data：涉及
			// 工作区外数据的请求）。noApprove 卡不渲染批准按钮，错误重试也走拒绝。
			const typeLabel = APPROVAL_TYPE_LABEL[a?.type] ?? String(a?.type ?? '请求');
			const isPairing = a?.type === 'pairing';
			const retry = a?.type === 'retry';
			const isFence = String(a?.threadKey ?? '').startsWith('fence:');
			const noApprove = isFence || a?.type === 'data_share';
			const scopeRows = [];
			scopeRows.push(['类型', typeLabel]);
			if (a?.threadKey) scopeRows.push(['线程', String(a.threadKey).slice(0, 24)]);
			if (isPairing && a?.pairing?.fpGrouped) scopeRows.push(['对端指纹', String(a.pairing.fpGrouped)]);
			if (isPairing && (a?.pairing?.caps?.length ?? 0) > 0) scopeRows.push(['声明能力', a.pairing.caps.join('、')]);
			const headerText = isFence
				? '围栏知情：越界读写尝试已被拦截（未执行）'
				: String(a?.from ?? a?.fromDeviceId ?? '外部智能体') + (isPairing ? ' 请求与本设备配对' : ' 的协作请求');
			const noticeText = isFence
				? '本卡仅知情——越界尝试已被围栏拦截未执行；没有批准放行通道，确认后归档。'
				: (a?.type === 'data_share'
					? '该请求声明涉及工作区外数据——按隔离裁定没有批准通道，仅可拒绝；拒绝后信封归档并对端收到拒绝终态。'
					: null);
			return h('div', { className: 'a2a-appr a2a-scope', 'data-approval-id': a?.approvalId ?? '' },
				h('div', { className: 'top' },
					chipEl(RISK_KIND[a?.risk] ?? 'queued', a?.risk === 'high' ? '高风险' : a?.risk === 'medium' ? '中风险' : '低风险'),
					h('b', null, headerText),
					h('span', { className: 'a2a-pill' }, fmtTime(a?.requestedAt) + ' · 来自 ' + String(a?.from ?? a?.fromDeviceId ?? '?')),
				),
				a?.summary ? h('div', { className: 'desc' }, String(a.summary)) : null,
				noticeText ? h('div', { className: 'a2a-warnline', 'data-a2a-noapprove': '' }, noticeText) : null,
				h('div', { className: 'scope' },
					scopeRows.map(([k, v], i) => h('div', { key: 's' + i }, h('span', { className: 'k' }, k), String(v))),
				),
				err ? h('div', { className: 'a2a-warnline', 'data-a2a-approval-error': '' },
					'⚠ 决策失败：' + String(err?.reason ?? err) + '（卡保持待审批，可重试）',
					h('button', { onClick: () => onDecide(a?.approvalId, noApprove ? 'rejected' : (err?.decision ?? 'approved')), className: 'a2a-btn', style: { marginLeft: 8, padding: '1px 8px', minHeight: 20 } }, '重试'),
				) : null,
				h('div', { className: 'btns' },
					!noApprove ? h('button', {
						className: 'a2a-btn primary', disabled: busy,
						onClick: () => onDecide(a?.approvalId, 'approved'),
						title: isPairing
							? '指纹比对无误后批准——双向建立信任并本地派生凭据（凭据永不上线）'
							: '批准后自动应答车道恢复，智能体将读取并处理该请求',
					}, retry ? '重试' : '批准') : null,
					h('button', {
						className: 'a2a-btn danger', disabled: busy,
						onClick: () => onDecide(a?.approvalId, 'rejected'),
						title: isPairing
							? '拒绝配对——对端会收到拒绝回执'
							: (isFence
								? '确认知情——本卡归档（围栏拦截已在，无需放行）'
								: (a?.type === 'data_share'
									? '拒绝——该信封归档，自动车道不再处理它，对端收到拒绝终态'
									: '拒绝后该信封归档，自动车道不再处理它')),
					}, isFence ? '知道了' : (retry ? '放弃' : '拒绝')),
					a?.threadKey && !isPairing && !isFence ? h('button', {
						className: 'a2a-btn',
						onClick: () => {
							// P2 #11：复用树行点击链路（ensureThreadSession → openSession 中区），
							// 不再只切右栏只读 tab（对话唯一承载=中区）。
							try {
								openThreadCenter({
									peerDeviceId: a.fromDeviceId,
									threadKey: a.threadKey,
									sessionId: a.sessionId ?? '',
									subject: a?.summary ?? '',
								}, a?.from ?? null);
							} catch { /* degrade */ }
						},
						title: '在中区打开该请求所属协作会话',
					}, '查看相关会话') : null,
				),
			);
		}

		// P3-6：队列快轮询档位判定——存在活动行（待处理/处理中/出站中间态）走
		// 2s 快档；空闲 30s。旧判定只看「处理中」，导致拒绝审批卡后「待处理」
		// 旧行要等 30s 慢档才收敛（真机复验 E-7/F-1）。第 7 轮真机复验：A 侧
		// 发起行出站实际 status=已送达/已发出、state=open，旧判定未纳 → 拒绝后
		// UI 行残留最长 30s；故终态黑名单优先，其余非终态活动词（含 open）均快档。
		function queuePollIntervalMs(r) {
			const rows = [...(r?.outbound ?? []), ...(r?.inbound ?? [])];
			const terminal = new Set([
				'done', 'expired', 'aborted', 'replied', 'rejected', 'failed', 'closed',
				'cancelled', 'canceled', 'revoked', 'terminated',
				'已完成', '已过期', '已中止', '已回复', '已拒绝', '已取消', '已关闭', '已撤销', '失败', '送达失败',
			]);
			const activeStatus = new Set(['待处理', '处理中', 'pending', 'running', '已发出', '已送达', 'sent', 'delivered', 'queued', 'read']);
			const activeState = new Set(['pending', 'running', 'open', 'queued', 'sent', 'delivered']);
			const active = rows.some((x) => {
				const st = String(x?.status ?? '').trim();
				const state = String(x?.state ?? '').trim();
				// 终态优先：state=open 但 status 已终态的旧宿主行不得误判活跃（避免空转快轮询）。
				if (terminal.has(st) || terminal.has(state)) return false;
				return activeStatus.has(st) || activeState.has(state);
			});
			return active ? 2000 : 30000;
		}
		// P3-6：审批裁定成功后立即刷新队列快照（不等下一轮轮询）；刷新失败
		// 记 warn 并按既有轮询节奏兜底，不清空旧 UI（避免闪空）。
		function refreshQueueNow(call, setQs) {
			try {
				return Promise.resolve(call('queueSnapshot'))
					.then((r) => { setQs(r ?? null); return r; })
					.catch((e) => {
						uiLog('warn', 'ui_queue_refresh_failed', { error: uiErrMsg(e), note: 'approval decide queue refresh' });
						return null;
					});
			} catch (e) {
				uiLog('warn', 'ui_queue_refresh_failed', { error: uiErrMsg(e), note: 'approval decide queue refresh' });
				return Promise.resolve(null);
			}
		}
		// P3-6：审批裁定动作（工作台卡片）。成功 → 立即刷新队列；失败保留卡片显因。
		function approvalDecideFlow({ call, id, decision, setBusy, setErrById, refreshQueue }) {
			if (!id) return Promise.resolve();
			setBusy(true);
			return call('approvalDecide', id, decision)
				.then((r) => {
					if (r && r.ok === false) {
						uiLog('warn', 'ui_approval_decide_failed', { approvalId: String(id), decision: String(decision ?? ''), error: String(r.reason ?? '决策未被接受'), note: 'approvalDecide rejected' });
						setErrById((prev) => ({ ...prev, [id]: { reason: String(r.reason ?? '决策未被接受'), decision } }));
					} else {
						setErrById((prev) => ({ ...prev, [id]: null }));
						refreshQueue(); // P3-6：裁定成功 → 队列行立即收敛
					}
				})
				.catch((e) => {
					uiLog('error', 'ui_approval_decide_failed', { approvalId: String(id), decision: String(decision ?? ''), error: uiErrMsg(e), note: 'approvalDecide threw' });
					setErrById((prev) => ({ ...prev, [id]: { reason: String(e?.message ?? e).slice(0, 140), decision } }));
				})
				.finally(() => setBusy(false));
		}

		// r35 轻微项1（用户令：界面全中文，无英文裸值）：对端工作状态映射——
		// peerActivity.status 的已知枚举给中文；未知值如实透出（不假译不吞值）。
		function peerStatusLabel(st) {
			const s = String(st ?? '').trim();
			if (s === 'idle') return '空闲 · 无进行中协作';
			if (s === 'offline') return '离线（信号超时）';
			if (s === 'busy' || s === 'working') return '工作中 · 协作进行中';
			if (s === 'online') return '在线';
			return s || '工作中';
		}
		// ── M6 前端面板（阶段 A 骨架；architecture.md v2 §1 M6 / §15 M0 契约，v3 多身份并存）──
		// 仅经 M0 RPC 读写，不直读 profile 文件/宿主内部；不触碰联系人详情与联系窗。
		// 特性开关默认关（A2A_M6_PROFILES）：关闭时 0.2.25 既有工作台/资源中心零变化。
		// 多对外智能体可并存（多个助理）：每项显示身份标签（环境·角色）、显示名、在线开关
		// （用户可控）、运行位置与状态徽标；切换只是切换查看对象，不让其它身份下线；
		// 同时在线不是冲突错误。默认仅环境绑定（首个/激活）身份在线，其余默认未上线。
		// 数据缺省（无 profiles/接口未启用）回退 0.2.25 现状默认展示，不伪造成功。
		// 改动走「diff 预览 → 确认」占位：确认只调 profile.update(expectedRevision)；
		// 云沙箱物化/同步/迁移向导属阶段 B，本阶段仅展示状态与显因，不做真实物化。
		const M6_FLAG_KEY = 'a2a.m6.profiles';
		const M6_RPC = Object.freeze({
			ENVIRONMENT_LIST: 'environment.list', ENVIRONMENT_UPSERT: 'environment.upsert', ENVIRONMENT_REMOVE: 'environment.remove',
			PROFILE_LIST: 'profile.list', PROFILE_GET: 'profile.get', PROFILE_CREATE: 'profile.create', PROFILE_UPDATE: 'profile.update', PROFILE_REMOVE: 'profile.remove', PROFILE_ACTIVATE: 'profile.activate', PROFILE_ACTIVATION_STATE: 'profile.activationState',
			PROFILE_SET_ONLINE: 'profile.setOnline', PROFILE_SET_VISIBILITY: 'profile.setVisibility', PROFILE_ONLINE_STATES: 'profile.onlineStates', PROFILE_ENTER_ENVIRONMENT: 'profile.enterEnvironment',
			PROFILE_OBSERVATIONS: 'profile.observations', SESSION_BINDING: 'session.binding',
			PROFILE_VALIDATE: 'profile.validate', PROFILE_RESET_TO_LEGACY: 'profile.resetToLegacy',
			CAPABILITY_LIST: 'capability.list', CAPABILITY_GET: 'capability.get', CAPABILITY_REFRESH: 'capability.refresh', CAPABILITY_PLAN_ASSIGN: 'capability.planAssign',
			RUNTIME_STATUS: 'runtime.status', RUNTIME_SET_TARGET: 'runtime.setTarget', SYNC_STATUS: 'sync.status', SYNC_RETRY: 'sync.retry', SYNC_DIFF: 'sync.diff',
			NODE_LIST: 'node.list', NODE_PAIR: 'node.pair', NODE_REMOVE: 'node.remove', NODE_HEARTBEAT_STATUS: 'node.heartbeatStatus',
			PAIRING_LIST_PENDING: 'pairing.listPending', PAIRING_DECIDE: 'pairing.decide',
			CONFLICT_LIST: 'conflict.list', CONFLICT_RESOLVE: 'conflict.resolve',
			MIGRATION_PREFLIGHT: 'migration.preflight', MIGRATION_START: 'migration.start', MIGRATION_STATUS: 'migration.status', MIGRATION_CANCEL: 'migration.cancel', MIGRATION_ROLLBACK: 'migration.rollback',
		});
		const M6_RPC_METHODS = Object.freeze(Object.values(M6_RPC));
		const M6_STATE = Object.freeze({
			UNASSIGNED: 'unassigned', ENABLED: 'enabled', DISABLED: 'disabled', REQUIRES_SANDBOX: 'requires-sandbox',
			LOCAL_UNSUPPORTED: 'local-unsupported', BROKEN: 'broken', PENDING: 'pending', SYNCING: 'syncing', FAILED: 'failed', REBUILD: 'rebuild',
		});
		const M6_STATE_LABEL = Object.freeze({
			unassigned: '已装未分配', enabled: '已分配 · 启用', disabled: '已分配 · 停用',
			'requires-sandbox': '需云沙箱不可用', 'local-unsupported': '本地不支持', broken: '能力损坏',
			pending: '待物化', syncing: '物化中', failed: '失败可重试', rebuild: '需重建生效',
		});
		const M6_LEGACY_POLICY = Object.freeze({
			allowTools: Object.freeze(['read', 'read_image', 'write', 'edit', 'glob', 'grep', 'skill', 'document_render']),
			readRoots: Object.freeze(['对外工作区', '随信附件目录']),
			writeRoots: Object.freeze(['对外工作区']),
			denyTools: Object.freeze(['host_shell', 'pwsh', 'web', 'browser', 'host_file_transfer', 'subagent']),
		});
		const M6_ERR_TEXT = Object.freeze({
			PROFILE_REVISION_CONFLICT: '配置已在别处更新，请刷新后重试。',
			PROFILE_NOT_FOUND: '未找到该对外身份，可能已被删除。',
			PROFILE_INVALID: '配置校验未通过，请检查后重试。',
			PROFILE_IN_USE: '该对外身份正在使用中，暂不能执行此操作。',
			ENVIRONMENT_NOT_FOUND: '未找到对应环境。',
			CAPABILITY_NOT_FOUND: '该能力条目已不存在，请刷新能力列表。',
			CAPABILITY_BROKEN: '能力包损坏，无法使用。',
			CAPABILITY_UNSUPPORTED_LOCAL: '当前本地模式不支持该能力。',
			CAPABILITY_REQUIRES_SANDBOX: '该能力需要云沙箱运行，本地模式不可启用。',
			CAPABILITY_VERSION_CONFLICT: '能力版本与锁定版本冲突，请先处理版本再试。',
			CAPABILITY_SCAN_FAILED: '宿主能力扫描失败，请稍后重试。',
			NODE_PAIRING_REQUIRED: '需先配对云沙箱节点。',
			NODE_OFFLINE: '云沙箱节点离线，请检查节点连接。',
			NODE_VERSION_MISMATCH: '云沙箱节点版本不兼容。',
			SYNC_PENDING: '存在待物化变更，尚未同步到云沙箱。',
			SYNC_FAILED: '同步到云沙箱失败，可重试。',
			LEASE_CONFLICT: '该身份已有活跃运行实例。',
			STALE_EPOCH: '旧实例回执已过期，操作被拒绝。',
			CONFLICT_UNRESOLVED: '存在未处理的冲突，请先解决。',
			MIGRATION_NOT_READY: '迁移条件尚未就绪。',
			MIGRATION_FROZEN: '迁移已冻结，暂时无法操作。',
			MIGRATION_TRANSFER_FAILED: '迁移传输失败，当前运行位置未切换。',
			MIGRATION_VERIFY_FAILED: '迁移校验失败，当前运行位置未切换。',
			MIGRATION_ROLLBACK_FAILED: '回滚失败，请查看迁移任务状态。',
			SNAPSHOT_INVALID: '迁移快照校验失败。',
			PROFILE_OFFLINE: '该身份当前未上线，请先打开在线开关后再试。',
			PROFILE_ALREADY_ONLINE: '该身份已经在线。',
			PROFILE_VISIBILITY_DENIED: '当前可见范围不允许该操作。',
			PAIRING_PENDING_CONFIRMATION: '存在待你确认的配对请求，请先处理。',
			NOT_SUPPORTED: '该功能在当前版本尚未支持。',
			SESSION_NOT_BOUND: '当前会话尚未绑定对外身份，操作已拒绝。',
			POLICY_UNAVAILABLE: '当前对外身份的策略暂不可用，操作已拒绝，请稍后重试。',
			PERMISSION_DENIED: '该操作不在当前对外身份的权限范围内。',
		});
		// M0 收口（runtime-coexistence §2.4）：用户上线意图与运行端观测分开显示。
		const M6_OBS_STATE_LABEL = Object.freeze({
			closed: '已关闭', online: '已上线', unknown: '状态未知（无法确认运行端）',
			'deploy-failed': '部署失败', unsupported: '功能未支持（当前版本）',
		});
		const M6_OBS_STATE_TONE = Object.freeze({
			closed: 'muted', online: 'ok', unknown: 'warn', 'deploy-failed': 'danger', unsupported: 'muted',
		});
		const M6_BLOCK_TEXT = Object.freeze({
			'user-off': '用户已关闭上线', 'node-offline': '云沙箱节点离线', 'node-pairing-required': '未配对云沙箱节点',
			'environment-mismatch': '当前环境与身份绑定环境不匹配', 'lease-conflict': '该身份已有活跃运行实例',
			'policy-unavailable': '身份策略不可用', 'session-unbound': '会话未绑定对外身份', 'stale-binding': '会话绑定已过期',
			'deploy-failed': '部署失败', 'experimental-unsupported': '实验功能未支持', 'profile-invalid': '身份配置无效',
		});
		function m6AnnounceScopeLabel(scope) {
			const s = String(scope ?? '');
			if (s === 'bound-environment') return '仅绑定环境可见';
			if (s === 'lan-only') return '当前局域网可见';
			if (s === 'paired-only') return '仅已配对可见';
			return s || '仅绑定环境可见';
		}
		function m6FeatureEnabled() {
			try {
				if (typeof window !== 'undefined' && window && window.__A2A_M6_PROFILES__ === true) return true;
				if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.getItem === 'function') return localStorage.getItem(M6_FLAG_KEY) === '1';
			} catch { /* 无存储/沙箱环境按关闭处理 */ }
			return false;
		}
		function m6ErrCode(err) {
			const direct = err && (err.code ?? err.error?.code);
			if (direct) return String(direct);
			const m = /[A-Z][A-Z0-9_]{3,}/.exec(String(err?.message ?? err ?? ''));
			return m ? m[0] : '';
		}
		function m6ErrText(err) {
			const code = m6ErrCode(err);
			if (code && M6_ERR_TEXT[code]) return M6_ERR_TEXT[code];
			const raw = String(err?.message ?? err ?? '').trim();
			return raw ? raw.slice(0, 160) : '读取失败，请重试。';
		}
		function m6ObservedStateLabel(state) {
			const s = String(state ?? '');
			return M6_OBS_STATE_LABEL[s] ?? (s || '状态未知（无法确认运行端）');
		}
		function m6ObservedStateTone(state) {
			const s = String(state ?? '');
			return M6_OBS_STATE_TONE[s] ?? 'muted';
		}
		function m6BlockReasonText(code, blockingMessage) {
			const msg = String(blockingMessage ?? '').trim();
			if (msg) return msg;
			const c = String(code ?? '');
			if (!c) return '';
			return M6_BLOCK_TEXT[c] ?? c;
		}
		function m6IsUnsupportedError(err) {
			const code = m6ErrCode(err);
			if (code === 'NOT_SUPPORTED') return true;
			return Boolean(err && typeof err === 'object' && err.details && err.details.experimental === true && err.details.method);
		}
		function m6UnsupportedLabel(method) {
			return String(method || '该功能') + '：功能未支持（当前版本尚未提供）。';
		}
		function m6IsRpc(method) { return M6_RPC_METHODS.includes(String(method)); }
		function m6Rpc(call, method, params) {
			if (!m6IsRpc(method)) return Promise.reject(Object.assign(new Error('未知的 M6 RPC 方法：' + String(method)), { code: 'M6_RPC_UNKNOWN' }));
			if (typeof call !== 'function') return Promise.reject(new Error('RPC 通道不可用'));
			return Promise.resolve().then(() => call(method, params === undefined ? {} : params)).then((r) => {
				// M0 收口：列表/未支持返回 {ok:false,error} 时不得当空数据消费，转成错误显因。
				if (r && typeof r === 'object' && r.ok === false && r.error) {
					const e = r.error;
					if (typeof e === 'object') throw Object.assign(new Error(String(e.message ?? e.code ?? 'rpc failed')), { code: e.code, details: e.details, retryable: e.retryable });
					throw Object.assign(new Error(String(e)), { code: String(e) });
				}
				return r;
			});
		}
		function m6CheckRevision(profile, expectedRevision) {
			const cur = profile && typeof profile === 'object' ? profile.revision : undefined;
			const want = expectedRevision;
			if (want == null || cur == null) return { ok: true, currentRevision: cur ?? null };
			return { ok: Number(cur) === Number(want), currentRevision: cur };
		}
		function m6PlanVisibility(profile, nextScope) {
			const valid = ['bound-environment', 'lan-only', 'paired-only'];
			const scope = valid.includes(String(nextScope)) ? String(nextScope) : null;
			const name = String(profile?.displayName ?? profile?.id ?? '该身份');
			const curScope = String(profile?.visibility?.announceScope ?? profile?.announceScope ?? 'bound-environment');
			const changes = [];
			const warnings = [];
			const blockers = [];
			if (!scope) blockers.push('可见范围取值无效，无法生成变更预览。');
			else if (scope === curScope) blockers.push('可见范围未变化。');
			else {
				changes.push({ kind: 'visibility', text: '可见范围：「' + m6AnnounceScopeLabel(curScope) + '」→「' + m6AnnounceScopeLabel(scope) + '」' });
				if (scope === 'paired-only') warnings.push('不主动广播，仅已配对对端可点对点通信。');
				else if (scope === 'lan-only') warnings.push('仅当前局域网内可被发现；离开该网络后停止公告。');
				else warnings.push('仅在绑定环境内公告；跨环境不可发现。');
			}
			return {
				ok: blockers.length === 0 && changes.length > 0, profileId: String(profile?.id ?? ''), title: name,
				action: 'visibility', nextScope: scope, currentScope: curScope, revision: profile?.revision ?? null,
				changes, warnings, blockers, effect: 'local-immediate',
				effectLabel: '保存后立即生效（仅影响该身份的可见范围）。', confirmLabel: '确认更改可见范围',
			};
		}
		function m6ContactOwner(contact, profiles) {
			const raw = contact && typeof contact === 'object' ? contact : null;
			if (!raw) return { known: false, profileId: null, tag: '', displayName: '', label: '' };
			const pid = raw.ownerProfileId ?? raw.profileId ?? raw.identityProfileId ?? null;
			if (!pid) return { known: false, profileId: null, tag: '', displayName: '', label: '' };
			const list = Array.isArray(profiles) ? profiles.filter((p) => p && p.id) : [];
			const p = list.find((x) => String(x.id) === String(pid)) ?? null;
			if (!p) return { known: false, profileId: String(pid), tag: '', displayName: '', label: '身份 ' + String(pid).slice(0, 12) };
			const tag = m6IdentityTag(p, null);
			const name = String(p.displayName ?? p.identity?.displayName ?? p.id);
			return { known: true, profileId: String(p.id), tag, displayName: name, label: tag + ' · ' + name };
		}
		function m6SelectableIdentities(profiles) {
			const list = Array.isArray(profiles) ? profiles.filter((p) => p && p.id) : [];
			return list.map((p) => ({
				profileId: String(p.id), displayName: String(p.displayName ?? p.identity?.displayName ?? p.id),
				tag: m6IdentityTag(p, null), label: '[' + m6IdentityTag(p, null) + '] ' + String(p.displayName ?? p.identity?.displayName ?? p.id),
				online: m6ProfileOnline(p, null, 0),
			}));
		}
		function m6EnvKindLabel(kind) {
			const k = String(kind ?? '');
			if (k === 'local-lan') return '本地局域网';
			if (k === 'community') return '社区';
			if (k === 'enterprise') return '企业';
			return k || '环境';
		}
		function m6RuntimeStateLabel(state) {
			const s = String(state ?? '');
			if (s === 'ready') return '就绪';
			if (s === 'starting') return '启动中';
			if (s === 'frozen') return '已冻结（收发暂停）';
			if (s === 'offline') return '离线';
			if (s === 'error') return '异常';
			return s || '就绪';
		}
		function m6NodeStatusLabel(status) {
			const s = String(status ?? '');
			if (s === 'paired') return '已配对';
			if (s === 'online') return '在线';
			if (s === 'offline') return '离线';
			if (s === 'incompatible') return '不兼容';
			return s || '未知';
		}
		function m6RuntimeTarget(profile) {
			const raw = String(profile?.runtime?.target ?? 'local');
			return (raw === 'cloud' || raw === 'cloud-node') ? 'cloud-node' : 'local';
		}
		function m6AssignmentOf(profile, sourceId) {
			const list = Array.isArray(profile?.capabilities) ? profile.capabilities : [];
			for (const c of list) { if (c && String(c.sourceId ?? '') === String(sourceId ?? '')) return c; }
			return null;
		}
		function m6RequiresSandbox(entry) {
			try {
				if (entry?.compatibility?.local === 'requires-sandbox') return true;
				const rt = entry?.requires?.runtime;
				return Array.isArray(rt) && rt.includes('cloud-sandbox') && !rt.includes('local');
			} catch { return false; }
		}
		// 在线判定（v3 多身份可同时在线）：显式 online 字段优先 → active 字段 → 激活列表
		// → 默认仅「环境绑定」身份（首个/激活 id）在线，其余默认未上线。
		function m6ProfileOnline(profile, activation, index) {
			if (!profile) return false;
			if (typeof profile.online === 'boolean') return profile.online;
			if (typeof profile.active === 'boolean') return profile.active;
			const a = activation && typeof activation === 'object' ? activation : null;
			if (a && Array.isArray(a.onlineProfileIds)) return a.onlineProfileIds.map(String).includes(String(profile.id));
			if (a && a.activeProfileId != null) return String(a.activeProfileId) === String(profile.id);
			return index === 0;
		}
		function m6RoleLabel(profile) {
			const r = String(profile?.role ?? profile?.identity?.role ?? '').trim();
			if (r === 'work' || r === '工作') return '工作';
			if (r === 'personal' || r === '个人') return '个人';
			if (r === 'community' || r === '社区') return '社区';
			if (r) return r.slice(0, 8);
			const kind = String(profile?.environmentKind ?? '');
			if (kind === 'enterprise') return '工作';
			return '个人';
		}
		function m6IdentityTag(profile, env) {
			const tag = String(profile?.tag ?? profile?.label ?? '').trim();
			if (tag) return tag.slice(0, 16);
			const kind = String(env?.kind ?? profile?.environmentKind ?? '');
			const envLabel = kind === 'enterprise' ? '企业' : kind === 'community' ? '社区' : '本地';
			return envLabel + '·' + m6RoleLabel(profile);
		}
		function m6PlanOnlineToggle(profile, nextOnline, env, expectedRevision) {
			const willOnline = nextOnline === true;
			const name = String(profile?.displayName ?? profile?.identity?.displayName ?? profile?.id ?? '该身份');
			const tag = m6IdentityTag(profile, env);
			const target = m6RuntimeTarget(profile);
			const changes = [{ kind: willOnline ? 'online' : 'offline', text: (willOnline ? '上线' : '下线') + '「' + name + '」（' + tag + '）' }];
			const warnings = [];
			if (willOnline) {
				if (target === 'cloud-node') warnings.push('上线后该身份将在云沙箱节点对协作对端可见。');
				else warnings.push('上线后该身份会在当前局域网广播，可能收到发现/配对请求；只有你确认的配对可使用。');
			} else {
				warnings.push('下线后对端将暂时看不到该身份，进行中的线程暂停，可随时重新上线。');
			}
			return {
				ok: true, profileId: String(profile?.id ?? ''), action: willOnline ? 'online' : 'offline', nextOnline: willOnline,
				revision: expectedRevision ?? profile?.revision ?? null,
				title: name, tag, changes, warnings, blockers: [],
				effect: 'local-immediate', effectLabel: '保存后立即生效（仅影响该身份，不影响其它身份在线状态）。', confirmLabel: willOnline ? '确认上线' : '确认下线',
			};
		}
		function m6OnlineTogglePatch(nextOnline) { return { online: nextOnline === true }; }
		function m6CapabilityState(entry, profile, runtime, sync) {
			if (!entry || typeof entry !== 'object') return { state: M6_STATE.BROKEN, reason: '能力条目缺失或损坏。' };
			if (entry.state === 'broken') return { state: M6_STATE.BROKEN, reason: String(entry.reason ?? entry.compatibility?.reason ?? '能力包损坏，无法使用。') };
			const assign = m6AssignmentOf(profile, entry.sourceId);
			const compat = String(entry.compatibility?.local ?? '');
			if (!assign) {
				if (m6RequiresSandbox(entry)) return { state: M6_STATE.REQUIRES_SANDBOX, reason: '需云沙箱运行；本地模式不可启用。' };
				return { state: M6_STATE.UNASSIGNED, reason: '' };
			}
			if (assign.enabled !== true) return { state: M6_STATE.DISABLED, reason: '已分配但停用，运行时不会装配该能力。' };
			const target = m6RuntimeTarget(profile);
			if (m6RequiresSandbox(entry)) {
				if (target !== 'cloud-node') return { state: M6_STATE.REQUIRES_SANDBOX, reason: '该能力需要云沙箱运行，本地模式不可用。' };
			} else if (compat === 'unsupported') {
				return { state: M6_STATE.LOCAL_UNSUPPORTED, reason: String(entry.compatibility?.reason ?? '当前运行环境不支持该能力。') };
			}
			const syncStatus = String(sync?.status ?? '').toLowerCase();
			const items = Array.isArray(sync?.items) ? sync.items : [];
			const item = items.find((it) => it && String(it.sourceId ?? '') === String(entry.sourceId ?? '')) ?? null;
			const itemState = String(item?.state ?? '').toLowerCase();
			if (itemState === 'incompatible' || syncStatus === 'incompatible') return { state: M6_STATE.LOCAL_UNSUPPORTED, reason: String(item?.error ?? '目标云沙箱节点不兼容该能力。') };
			if (itemState === 'failed' || syncStatus === 'failed') return { state: M6_STATE.FAILED, reason: String(item?.error ?? sync?.error ?? '同步失败，可重试。') };
			if (itemState === 'rebuild' || sync?.needsRebuild === true) return { state: M6_STATE.REBUILD, reason: '能力版本已变化，需重启/重建运行时后生效。' };
			if (target === 'cloud-node') {
				if (syncStatus === 'syncing' || itemState === 'syncing') return { state: M6_STATE.SYNCING, reason: String(sync?.reason ?? '正在同步到云沙箱节点。') };
				if (syncStatus === 'pending' || itemState === 'pending' || !sync) return { state: M6_STATE.PENDING, reason: String(sync?.reason ?? '等待同步到云沙箱节点。') };
			}
			return { state: M6_STATE.ENABLED, reason: '' };
		}
		function m6CapabilityPresentation(state, opts) {
			const target = String(opts?.target ?? 'local');
			const label = M6_STATE_LABEL[state] ?? String(state ?? '');
			if (state === M6_STATE.ENABLED) return { label, tone: 'ok', detail: target === 'cloud-node' ? '云沙箱运行中' : '本地可用 · 已装配', actionLabel: '停用', actionKind: 'disable', canAct: true, reason: '' };
			if (state === M6_STATE.DISABLED) return { label, tone: 'muted', detail: '不装配、不注册', actionLabel: '启用', actionKind: 'enable', canAct: true, reason: '' };
			if (state === M6_STATE.UNASSIGNED) {
				const needSandbox = m6RequiresSandbox(opts?.entry);
				return { label, tone: needSandbox ? 'warn' : 'muted', detail: needSandbox ? '需云沙箱' : '可分配', actionLabel: '分配', actionKind: 'assign', canAct: !needSandbox, reason: needSandbox ? '需云沙箱运行；本地模式不可启用。' : '' };
			}
			if (state === M6_STATE.REQUIRES_SANDBOX) return { label, tone: 'warn', detail: '本地不可启用', actionLabel: '查看运行位置', actionKind: null, canAct: false, reason: '该能力需要云沙箱运行，本地模式不可用。' };
			if (state === M6_STATE.LOCAL_UNSUPPORTED) return { label, tone: 'warn', detail: '当前环境不兼容', actionLabel: null, actionKind: null, canAct: false, reason: '当前运行环境不支持该能力。' };
			if (state === M6_STATE.BROKEN) return { label, tone: 'danger', detail: '需修复或重装', actionLabel: null, actionKind: null, canAct: false, reason: '能力包损坏，无法使用。' };
			if (state === M6_STATE.PENDING) return { label, tone: 'info', detail: '等待同步', actionLabel: null, actionKind: null, canAct: false, reason: '等待同步到云沙箱节点。' };
			if (state === M6_STATE.SYNCING) return { label, tone: 'info', detail: '正在物化', actionLabel: null, actionKind: null, canAct: false, reason: '正在同步到云沙箱节点。' };
			if (state === M6_STATE.FAILED) return { label, tone: 'danger', detail: '同步失败', actionLabel: '重试', actionKind: 'retry-sync', canAct: true, reason: '同步失败，可重试。' };
			if (state === M6_STATE.REBUILD) return { label, tone: 'warn', detail: '待重建', actionLabel: '重建（待接入）', actionKind: 'rebuild', canAct: false, reason: '需重启/重建运行时后生效。' };
			return { label, tone: 'muted', detail: '', actionLabel: null, actionKind: null, canAct: false, reason: '' };
		}
		function m6ConfigSummary(config) {
			if (!config || typeof config !== 'object') return '';
			const keys = Object.keys(config);
			if (!keys.length) return '';
			const out = [];
			for (const k of keys) {
				let v = config[k];
				if (v && typeof v === 'object') { try { v = JSON.stringify(v); } catch { v = '[对象]'; } }
				out.push(String(k) + '=' + String(v));
			}
			const s = out.join('，');
			return s.length > 80 ? s.slice(0, 77) + '…' : s;
		}
		function m6PlanAssign(profile, entry, action, opts) {
			const target = String(opts?.target ?? m6RuntimeTarget(profile) ?? 'local');
			const sourceId = String(entry?.sourceId ?? '');
			const name = String(entry?.name ?? sourceId ?? '能力');
			const changes = [];
			const warnings = [];
			const blockers = [];
			const act = String(action ?? '');
			if (!entry || !sourceId) return { ok: false, action: act, sourceId, title: name, changes, warnings, blockers: ['能力条目不存在，无法处理。'], effect: 'none', effectLabel: '', confirmLabel: '确认应用' };
			if (act === 'assign') {
				if (entry.state === 'broken') blockers.push('能力包损坏，无法分配。');
				if (m6RequiresSandbox(entry) && target !== 'cloud-node') blockers.push('该能力需要云沙箱运行，本地模式不可启用。');
				changes.push({ kind: 'add', text: '新增分配「' + name + '」' + (entry.package?.version ? '（版本 ' + entry.package.version + '）' : '') });
			} else if (act === 'disable') {
				changes.push({ kind: 'disable', text: '停用「' + name + '」' });
				warnings.push('停用后运行时不再装配该能力；已分配配置保留，可随时重新启用。');
			} else if (act === 'enable') {
				if (m6RequiresSandbox(entry) && target !== 'cloud-node') blockers.push('该能力需要云沙箱运行，本地模式不可启用。');
				changes.push({ kind: 'enable', text: '启用「' + name + '」' });
			} else if (act === 'config') {
				changes.push({ kind: 'config', text: '更新「' + name + '」配置' + (opts?.config ? '：' + m6ConfigSummary(opts.config) : '') });
			} else {
				blockers.push('未知操作，无法生成变更预览。');
			}
			let effect = 'none';
			let effectLabel = '无需变更';
			if (!blockers.length && changes.length) {
				if (target === 'cloud-node') {
					effect = 'cloud-pending';
					effectLabel = '保存后标记为待物化；云沙箱同步完成后生效（阶段 B 接入真实物化）。';
					warnings.push('云沙箱同步/物化在阶段 B 实现；当前仅保存配置并显示待物化状态。');
				} else {
					effect = 'local-immediate';
					effectLabel = '本地即时生效（重新挂载运行时）。';
				}
			}
			return { ok: blockers.length === 0, action: act, sourceId, title: name, changes, warnings, blockers, effect, effectLabel, confirmLabel: '确认应用' };
		}
		function m6ApplyPlanToCapabilities(profile, entry, action, config) {
			const sourceId = String(entry?.sourceId ?? '');
			const list = Array.isArray(profile?.capabilities) ? profile.capabilities.map((c) => ({ ...c, ...(c && c.config && typeof c.config === 'object' ? { config: { ...c.config } } : {}) })) : [];
			if (!sourceId) return list;
			const idx = list.findIndex((c) => c && String(c.sourceId ?? '') === sourceId);
			if (action === 'assign') {
				if (idx < 0) list.push({ sourceId, enabled: true, config: (config && typeof config === 'object') ? { ...config } : {} });
				else { list[idx] = { ...list[idx], enabled: true, ...(config && typeof config === 'object' ? { config: { ...config } } : {}) }; }
			} else if (action === 'enable') { if (idx >= 0) list[idx] = { ...list[idx], enabled: true }; }
			else if (action === 'disable') { if (idx >= 0) list[idx] = { ...list[idx], enabled: false }; }
			else if (action === 'config') { if (idx >= 0) list[idx] = { ...list[idx], config: { ...(list[idx].config ?? {}), ...(config ?? {}) } }; }
			return list;
		}
		function m6PolicySummary(profile) {
			const tp = profile && profile.toolPolicy && typeof profile.toolPolicy === 'object' ? profile.toolPolicy : null;
			const src = tp ?? M6_LEGACY_POLICY;
			const show = (arr) => (Array.isArray(arr) && arr.length ? arr.map(String).join('、') : '—');
			return {
				legacy: !tp,
				rows: [
					{ key: 'allowTools', label: '允许工具', value: show(src.allowTools) },
					{ key: 'readRoots', label: '只读范围', value: show(src.readRoots) },
					{ key: 'writeRoots', label: '写入范围', value: show(src.writeRoots) },
					{ key: 'denyTools', label: '禁止项', value: show(src.denyTools) },
				],
			};
		}
		function m6RuntimeLocation(profile, runtime, nodes) {
			const raw = runtime?.target ?? profile?.runtime?.target ?? 'local';
			const target = (raw === 'cloud' || raw === 'cloud-node') ? 'cloud-node' : 'local';
			const nodeId = runtime?.nodeId ?? profile?.runtime?.nodeId ?? null;
			const list = Array.isArray(nodes) ? nodes : [];
			const node = nodeId ? (list.find((n) => n && String(n.nodeId ?? '') === String(nodeId)) ?? null) : null;
			const state = String(runtime?.modeState ?? (target === 'local' ? 'ready' : 'offline'));
			const stateLabel = m6RuntimeStateLabel(state);
			if (target === 'local') {
				return { target, targetLabel: '本地进程', state, stateLabel, detail: '运行在本机对外工作区（当前设备）', nodeId: null, nodeName: null, canMigrate: false, migrationReason: '需先配对云沙箱节点。' };
			}
			const nodeName = node ? String(node.name ?? node.nodeId ?? '云沙箱节点') : (nodeId ? String(nodeId) : null);
			const detail = node ? nodeName + ' · ' + m6NodeStatusLabel(node.status) : (nodeName ? '节点 ' + nodeName + '（未注册）' : '未绑定云沙箱节点');
			return { target, targetLabel: '云沙箱', state, stateLabel, detail, nodeId, nodeName, canMigrate: false, migrationReason: node ? '迁移向导在阶段 B 开放。' : '需先配对云沙箱节点。' };
		}
		function m6LegacyDefaultView(name) {
			const policy = m6PolicySummary(null);
			return {
				legacy: true, current: null,
				identity: { profileId: null, displayName: String(name ?? '').trim() || '对外智能体', tag: '本地·默认', environmentName: '本地局域网', environmentKindLabel: '本地局域网', online: true, onlineLabel: '在线', statusTone: 'ok', visibility: '沿用默认', revision: null, onlineIntent: true, intentLabel: '上线意图：已开启', observedState: null, observedLabel: '', observedTone: '', lastObservedAt: null, blockingCode: null, blockingReason: '' },
				switcher: [], onlineCount: 1, onlineSummary: '沿用 0.2.25 单身份默认', noneOnline: false,
				assigned: [], available: [], policy,
				runtimeLocation: { target: 'local', targetLabel: '本地进程', state: 'ready', stateLabel: '就绪', detail: '沿用 0.2.25 默认（本机对外工作区）', nodeId: null, nodeName: null, canMigrate: false, migrationReason: '需先配对云沙箱节点。' },
				migration: { available: false, reason: '需先配对云沙箱节点。' },
				nodeListUnsupported: false, observationsUnsupported: false,
				note: '沿用 0.2.25 默认配置（未启用多身份 manifest）。',
			};
		}
		function m6KindLabel(kind) {
			const k = String(kind ?? '');
			if (k === 'plugin') return '插件';
			if (k === 'skill') return '技能';
			if (k === 'model-profile') return '模型配置';
			if (k === 'preset') return '预设';
			return k || '能力';
		}
		function m6ProvidesSummary(entry) {
			const tools = Array.isArray(entry?.provides?.tools) ? entry.provides.tools : [];
			const skills = Array.isArray(entry?.provides?.skills) ? entry.provides.skills : [];
			const parts = [];
			if (tools.length) parts.push('工具 ' + tools.join('、'));
			if (skills.length) parts.push('技能 ' + skills.join('、'));
			return parts.join(' · ');
		}
		function m6CapabilityRows(profile, capabilities, runtime, sync) {
			const target = m6RuntimeTarget(profile);
			const entries = Array.isArray(capabilities) ? capabilities.filter((e) => e && e.sourceId) : [];
			const byId = new Map(entries.map((e) => [String(e.sourceId), e]));
			const assigned = [];
			const seen = new Set();
			const profileCaps = Array.isArray(profile?.capabilities) ? profile.capabilities : [];
			for (const a of profileCaps) {
				if (!a || !a.sourceId) continue;
				const sid = String(a.sourceId);
				seen.add(sid);
				const entry = byId.get(sid) ?? null;
				const st = m6CapabilityState(entry, profile, runtime, sync);
				const pres = m6CapabilityPresentation(st.state, { target, entry });
				assigned.push({
					sourceId: sid, name: String(entry?.name ?? sid), kind: String(entry?.kind ?? ''), kindLabel: m6KindLabel(entry?.kind),
					version: String(entry?.package?.version ?? '—'), provides: m6ProvidesSummary(entry),
					state: st.state, reason: st.reason || pres.reason, assignment: a, configSummary: m6ConfigSummary(a.config), presentation: pres, entry,
				});
			}
			const available = [];
			for (const e of entries) {
				const sid = String(e.sourceId);
				if (seen.has(sid)) continue;
				const st = m6CapabilityState(e, profile, runtime, sync);
				const pres = m6CapabilityPresentation(st.state, { target, entry: e });
				available.push({
					sourceId: sid, name: String(e.name ?? sid), kind: String(e.kind ?? ''), kindLabel: m6KindLabel(e.kind),
					version: String(e.package?.version ?? '—'), provides: m6ProvidesSummary(e),
					state: st.state, reason: st.reason || pres.reason, assignment: null, configSummary: '', presentation: pres, entry: e,
				});
			}
			return { assigned, available, target };
		}
		function m6BuildView(payload) {
			const profiles = Array.isArray(payload?.profiles) ? payload.profiles.filter((p) => p && p.id) : [];
			const environments = Array.isArray(payload?.environments) ? payload.environments : [];
			const activation = payload?.activation && typeof payload.activation === 'object' ? payload.activation : null;
			const observations = Array.isArray(payload?.observations) ? payload.observations : [];
			const obsOf = (p) => observations.find((o) => o && String(o.profileId ?? '') === String(p?.id ?? '')) ?? null;
			const obsFields = (p) => {
				const obs = obsOf(p);
				if (!obs) return { observedState: null, observedLabel: '', observedTone: '', lastObservedAt: null, blockingCode: null, blockingMessage: null, blockingReason: '', runtimeInstanceId: null, epoch: null };
				const code = obs.blockingCode ?? null;
				const reason = m6BlockReasonText(code, obs.blockingMessage);
				return {
					observedState: String(obs.observedState ?? ''), observedLabel: m6ObservedStateLabel(obs.observedState),
					observedTone: m6ObservedStateTone(obs.observedState), lastObservedAt: obs.lastObservedAt ?? null,
					blockingCode: code, blockingMessage: obs.blockingMessage ?? null, blockingReason: reason,
					runtimeInstanceId: obs.runtimeInstanceId ?? null, epoch: obs.epoch ?? null,
				};
			};
			const currentId = payload?.viewProfileId ?? payload?.currentProfileId ?? activation?.activeProfileId ?? (profiles[0]?.id ?? null);
			const current = profiles.find((p) => String(p.id) === String(currentId)) ?? profiles[0] ?? null;
			if (!current) return m6LegacyDefaultView(payload?.legacyName);
			const envOf = (p) => environments.find((e) => String(e.environmentId ?? e.id ?? '') === String(p.environmentId ?? '')) ?? null;
			const env = envOf(current);
			const runtimeRaw = payload?.runtime && typeof payload.runtime === 'object' ? payload.runtime : null;
			const runtime = runtimeRaw && (!runtimeRaw.profileId || String(runtimeRaw.profileId) === String(current.id))
				? runtimeRaw
				: { profileId: current.id, target: m6RuntimeTarget(current), nodeId: current.runtime?.nodeId ?? null, modeState: m6ProfileOnline(current, activation, profiles.indexOf(current)) ? 'ready' : 'offline' };
			const runtimeForView = { ...runtime, target: runtime.target ?? m6RuntimeTarget(current) };
			const sync = payload?.sync && typeof payload.sync === 'object' && String(payload.sync.profileId ?? current.id) === String(current.id) ? payload.sync : null;
			const rows = m6CapabilityRows(current, payload?.capabilities, runtimeForView, sync);
			const runtimeLocation = m6RuntimeLocation(current, runtimeForView, payload?.nodes);
			const policy = m6PolicySummary(current);
			const displayName = String(current.displayName ?? current.identity?.displayName ?? '').trim() || '对外智能体';
			const switcher = profiles.map((p, i) => {
				const pe = envOf(p);
				const online = m6ProfileOnline(p, activation, i);
				const target = m6RuntimeTarget(p);
				const of = obsFields(p);
				// 观测状态优先决定状态点色调；无观测时回退上线意图。
				const statusTone = of.observedState ? of.observedTone : (online ? 'ok' : 'muted');
				return {
					profileId: String(p.id), displayName: String(p.displayName ?? p.identity?.displayName ?? p.id),
					tag: m6IdentityTag(p, pe), environmentName: String(pe?.name ?? p.environmentName ?? '未绑定环境'),
					environmentKindLabel: m6EnvKindLabel(pe?.kind ?? p.environmentKind),
					runtimeLabel: target === 'cloud-node' ? '云沙箱' : '本地',
					online, onlineLabel: online ? '在线' : '未上线', onlineIntent: online,
					intentLabel: '上线意图：' + (online ? '已开启' : '已关闭'),
					statusTone,
					...of,
					viewing: String(p.id) === String(current.id),
					revision: p.revision ?? null,
					profile: p, env: pe,
				};
			});
			const onlineCount = switcher.filter((s) => s.online).length;
			const currentOnline = m6ProfileOnline(current, activation, profiles.indexOf(current));
			const currentObs = obsFields(current);
			const tag = m6IdentityTag(current, env);
			const observationsUnsupported = payload?.observationsUnsupported === true;
			const nodeListUnsupported = payload?.nodeListUnsupported === true;
			return {
				legacy: false, current,
				identity: {
					profileId: String(current.id), displayName, tag,
					environmentName: String(env?.name ?? current.environmentName ?? '未绑定环境'),
					environmentKindLabel: m6EnvKindLabel(env?.kind ?? current.environmentKind),
					online: currentOnline, onlineLabel: currentOnline ? '在线' : '未上线',
					onlineIntent: currentOnline, intentLabel: '上线意图：' + (currentOnline ? '已开启' : '已关闭'),
					statusTone: currentObs.observedState ? currentObs.observedTone : (currentOnline ? 'ok' : 'muted'),
					...currentObs,
					visibility: m6AnnounceScopeLabel(current?.visibility?.announceScope ?? current?.announceScope ?? 'bound-environment'),
					visibilityScope: String(current?.visibility?.announceScope ?? current?.announceScope ?? 'bound-environment'),
					revision: current.revision ?? null,
				},
				switcher, onlineCount, onlineSummary: onlineCount > 0 ? (onlineCount + ' 个身份在线（可同时存在）') : '所有对外身份均未上线',
				noneOnline: onlineCount === 0,
				assigned: rows.assigned, available: rows.available, policy, runtimeLocation,
				migration: { available: false, reason: runtimeLocation.migrationReason },
				syncStatus: String(sync?.status ?? payload?.syncStatus ?? ''),
				nodeListUnsupported, observationsUnsupported,
			};
		}
		function m6CapabilitySourceRows(capabilities, profiles, opts) {
			const entries = Array.isArray(capabilities) ? capabilities.filter((e) => e && e.sourceId) : [];
			const profs = Array.isArray(profiles) ? profiles.filter((p) => p && p.id) : [];
			const legacy = opts?.legacy === true || !profs.length;
			return entries.map((e) => {
				const owners = [];
				for (const p of profs) {
					const a = m6AssignmentOf(p, e.sourceId);
					if (a) owners.push({ profileId: String(p.id), displayName: String(p.displayName ?? p.id), enabled: a.enabled === true });
				}
				const needSandbox = m6RequiresSandbox(e);
				let assignmentLabel = '';
				let tone = 'muted';
				if (legacy) { assignmentLabel = '沿用 0.2.25 默认'; tone = 'muted'; }
				else if (needSandbox && !owners.length) { assignmentLabel = '需云沙箱（本地不分配）'; tone = 'warn'; }
				else if (owners.length) { assignmentLabel = '已分配给 ' + owners.map((o) => o.displayName + (o.enabled ? '' : '（停用）')).join('、'); tone = owners.some((o) => o.enabled) ? 'ok' : 'muted'; }
				else { assignmentLabel = '未分配'; tone = 'muted'; }
				const compat = String(e.compatibility?.local ?? '');
				return {
					sourceId: String(e.sourceId), name: String(e.name ?? e.sourceId), kindLabel: m6KindLabel(e.kind),
					version: String(e.package?.version ?? '—'), provides: m6ProvidesSummary(e),
					broken: e.state === 'broken', requiresSandbox: needSandbox,
					compatLabel: compat === 'requires-sandbox' ? '需云沙箱' : compat === 'unsupported' ? '本地不支持' : compat === 'supported' ? '本地可用' : '—',
					owners, assignmentLabel, tone,
				};
			});
		}

		const M6ProfileSection = function M6ProfileSection({ call }) {
			const [phase, setPhase] = React.useState('loading');
			const [data, setData] = React.useState(null);
			const [err, setErr] = React.useState(null);
			const [viewProfileId, setViewProfileId] = React.useState(null); // 仅切换查看对象，不改在线状态
			const [pendingPlan, setPendingPlan] = React.useState(null);
			const [pendingOnline, setPendingOnline] = React.useState(null);
			const [pendingVisibility, setPendingVisibility] = React.useState(null);
			const [actionErr, setActionErr] = React.useState(null);
			const [busy, setBusy] = React.useState(false);
			const seqRef = React.useRef(0);
			const load = React.useCallback(async () => {
				const seq = ++seqRef.current;
				setPhase('loading');
				setErr(null);
				try {
					const [pl, env, act, caps, rt] = await Promise.all([
						m6Rpc(call, M6_RPC.PROFILE_LIST, {}),
						m6Rpc(call, M6_RPC.ENVIRONMENT_LIST, {}),
						m6Rpc(call, M6_RPC.PROFILE_ACTIVATION_STATE, {}),
						m6Rpc(call, M6_RPC.CAPABILITY_LIST, { filter: 'all' }),
						m6Rpc(call, M6_RPC.RUNTIME_STATUS, {}),
					]);
					const profiles = Array.isArray(pl?.profiles) ? pl.profiles : (Array.isArray(pl?.items) ? pl.items : (Array.isArray(pl) ? pl : []));
					const environments = Array.isArray(env?.environments) ? env.environments : (Array.isArray(env?.items) ? env.items : (Array.isArray(env) ? env : []));
					const activation = act?.activation ?? act ?? null;
					const capabilities = Array.isArray(caps?.items) ? caps.items : (Array.isArray(caps) ? caps : []);
					const runtime = rt?.runtime ?? rt ?? null;
					let observations = [];
					let observationsUnsupported = false;
					try {
						const ob = await m6Rpc(call, M6_RPC.PROFILE_OBSERVATIONS, {});
						observations = Array.isArray(ob?.observations) ? ob.observations : (Array.isArray(ob?.items) ? ob.items : (Array.isArray(ob) ? ob : []));
					} catch (e) { if (m6IsUnsupportedError(e)) observationsUnsupported = true; }
					let nodes = [];
					let nodeListUnsupported = false;
					try {
						const nd = await m6Rpc(call, M6_RPC.NODE_LIST, {});
						nodes = Array.isArray(nd?.nodes) ? nd.nodes : (Array.isArray(nd) ? nd : []);
					} catch (e) { if (m6IsUnsupportedError(e)) nodeListUnsupported = true; else nodes = []; }
					let sync = null;
					if (profiles.length) {
						const curId = viewProfileId ?? activation?.activeProfileId ?? profiles[0]?.id ?? null;
						const cur = profiles.find((p) => p && String(p.id) === String(curId)) ?? null;
						if (cur && m6RuntimeTarget(cur) === 'cloud-node') {
							try { const sy = await m6Rpc(call, M6_RPC.SYNC_STATUS, { profileId: cur.id }); sync = sy?.sync ?? sy ?? null; } catch (e) { if (m6IsUnsupportedError(e)) sync = { status: 'unsupported', unsupported: true }; else sync = null; }
						}
					}
					if (seq === seqRef.current) setData({ profiles, environments, activation, capabilities, runtime, nodes, sync, observations, observationsUnsupported, nodeListUnsupported, legacyName: OUR.label });
				} catch (e) {
					if (seq === seqRef.current) setErr({ text: m6ErrText(e), code: m6ErrCode(e) });
				} finally {
					if (seq === seqRef.current) setPhase('ready');
				}
			}, [call, viewProfileId]);
			React.useEffect(() => { load(); }, [load]);
			const view = React.useMemo(() => {
				if (!data) return null;
				try { return m6BuildView({ ...data, viewProfileId }); } catch { return m6LegacyDefaultView(OUR.label); }
			}, [data, viewProfileId]);
			const retry = () => { setActionErr(null); load(); };
			const fetchFreshProfile = async (profileId) => {
				const g = await m6Rpc(call, M6_RPC.PROFILE_GET, { profileId });
				return g?.profile ?? g ?? null;
			};
			const openPlan = async (profile, row, action) => {
				if (!profile) return;
				setActionErr(null);
				const target = view?.runtimeLocation?.target ?? 'local';
				let plan = null;
				// 后端生成计划（含 revision）；失败显因，不静默伪造成功。
				if (action === 'assign' || action === 'enable') {
					try {
						const r = await m6Rpc(call, M6_RPC.CAPABILITY_PLAN_ASSIGN, { profileId: profile.id, sourceId: row.entry?.sourceId, ...(row.assignment?.config ? { config: row.assignment.config } : {}) });
						const bp = r?.plan ?? null;
						if (bp && typeof bp === 'object') {
							plan = {
								ok: true, action, sourceId: String(row.entry?.sourceId ?? bp.sourceId ?? ''), title: String(row.entry?.name ?? bp.sourceId ?? '能力'),
								revision: bp.revision ?? r?.revision ?? profile.revision ?? null,
								changes: Array.isArray(bp.changes) && bp.changes.length ? bp.changes : [{ kind: action, text: (action === 'assign' ? '分配' : '启用') + '「' + String(row.entry?.name ?? row.entry?.sourceId ?? '能力') + '」' }],
								warnings: Array.isArray(bp.warnings) ? bp.warnings : [], blockers: [],
								effect: bp.effect ?? (target === 'cloud-node' ? 'cloud-pending' : 'local-immediate'),
								effectLabel: bp.effectLabel ?? (target === 'cloud-node' ? '保存后标记为待物化；云沙箱同步完成后生效。' : '本地即时生效（重新挂载运行时）。'),
								confirmLabel: '确认应用', backend: true,
							};
						}
					} catch (e) {
						setActionErr({ text: m6ErrText(e), code: m6ErrCode(e) });
						return;
					}
				}
				if (!plan) plan = m6PlanAssign(profile, row.entry, action, { target, config: row.assignment?.config });
				if (plan && plan.revision == null) plan = { ...plan, revision: profile.revision ?? null };
				setPendingPlan({ profileId: String(profile.id), revision: plan.revision ?? profile.revision, entry: row.entry, row, action, plan });
			};
			const confirmPlan = async () => {
				if (!pendingPlan || busy) return;
				const cur = (data?.profiles ?? []).find((p) => p && String(p.id) === pendingPlan.profileId);
				if (!cur) { setActionErr({ text: '未找到该对外身份，请刷新后重试。', code: 'PROFILE_NOT_FOUND' }); return; }
				setBusy(true); setActionErr(null);
				try {
					// 应用前核对 revision：配置已被别处更新则拒绝并提示刷新。
					let fresh = null;
					try { fresh = await fetchFreshProfile(cur.id); } catch { fresh = null; }
					if (fresh) {
						const chk = m6CheckRevision(fresh, pendingPlan.revision);
						if (!chk.ok) {
							setActionErr({ text: m6ErrText({ code: 'PROFILE_REVISION_CONFLICT' }), code: 'PROFILE_REVISION_CONFLICT' });
							setPendingPlan(null);
							await load();
							return;
						}
					}
					if (pendingPlan.action === 'retry-sync') {
						await m6Rpc(call, M6_RPC.SYNC_RETRY, { profileId: cur.id });
					} else {
						const base = fresh ?? cur;
						const nextCaps = m6ApplyPlanToCapabilities(base, pendingPlan.entry, pendingPlan.action, pendingPlan.row?.assignment?.config);
						await m6Rpc(call, M6_RPC.PROFILE_UPDATE, { profileId: cur.id, patch: { capabilities: nextCaps }, expectedRevision: pendingPlan.revision });
					}
					setPendingPlan(null);
					await load();
				} catch (e) {
					setActionErr({ text: m6ErrText(e), code: m6ErrCode(e) });
				} finally { setBusy(false); }
			};
			const openOnlinePlan = async (s) => {
				if (!s || !s.profile) return;
				setActionErr(null);
				let fresh = s.profile;
				try { fresh = (await fetchFreshProfile(s.profileId)) ?? s.profile; } catch { /* 取新鲜版本失败则用当前缓存，确认前仍会核对 revision */ }
				const nextOnline = !s.online;
				const rev = fresh.revision ?? s.profile.revision ?? null;
				setPendingOnline({ ...s, profile: fresh, nextOnline, revision: rev, plan: m6PlanOnlineToggle(fresh, nextOnline, s.env, rev) });
			};
			const confirmOnline = async () => {
				if (!pendingOnline || busy) return;
				const cur = (data?.profiles ?? []).find((p) => p && String(p.id) === pendingOnline.profileId);
				if (!cur) { setActionErr({ text: '未找到该对外身份，请刷新后重试。', code: 'PROFILE_NOT_FOUND' }); return; }
				setBusy(true); setActionErr(null);
				try {
					let fresh = null;
					try { fresh = await fetchFreshProfile(cur.id); } catch { fresh = null; }
					if (fresh) {
						const chk = m6CheckRevision(fresh, pendingOnline.revision);
						if (!chk.ok) {
							setActionErr({ text: m6ErrText({ code: 'PROFILE_REVISION_CONFLICT' }), code: 'PROFILE_REVISION_CONFLICT' });
							setPendingOnline(null);
							await load();
							return;
						}
					}
					// M0 v2.2：在线状态用户可控开关（每个身份独立；同时在线不是冲突）
					await m6Rpc(call, M6_RPC.PROFILE_SET_ONLINE, { profileId: cur.id, online: pendingOnline.nextOnline === true });
					setPendingOnline(null);
					await load();
				} catch (e) {
					setActionErr({ text: m6ErrText(e), code: m6ErrCode(e) });
				} finally { setBusy(false); }
			};
			const openVisibilityPlan = (nextScope) => {
				if (!profile) return;
				setActionErr(null);
				const plan = m6PlanVisibility(profile, nextScope);
				setPendingVisibility({ profileId: String(profile.id), revision: profile.revision ?? null, plan });
			};
			const confirmVisibility = async () => {
				if (!pendingVisibility || busy) return;
				const cur = (data?.profiles ?? []).find((p) => p && String(p.id) === pendingVisibility.profileId);
				if (!cur) { setActionErr({ text: '未找到该对外身份，请刷新后重试。', code: 'PROFILE_NOT_FOUND' }); return; }
				setBusy(true); setActionErr(null);
				try {
					let fresh = null;
					try { fresh = await fetchFreshProfile(cur.id); } catch { fresh = null; }
					if (fresh) {
						const chk = m6CheckRevision(fresh, pendingVisibility.revision);
						if (!chk.ok) {
							setActionErr({ text: m6ErrText({ code: 'PROFILE_REVISION_CONFLICT' }), code: 'PROFILE_REVISION_CONFLICT' });
							setPendingVisibility(null);
							await load();
							return;
						}
					}
					await m6Rpc(call, M6_RPC.PROFILE_SET_VISIBILITY, { profileId: cur.id, announceScope: pendingVisibility.plan.nextScope });
					setPendingVisibility(null);
					await load();
				} catch (e) {
					setActionErr({ text: m6ErrText(e), code: m6ErrCode(e) });
				} finally { setBusy(false); }
			};
			const refreshCaps = async () => {
				setActionErr(null);
				try { await m6Rpc(call, M6_RPC.CAPABILITY_REFRESH, {}); } catch (e) { setActionErr({ text: m6ErrText(e), code: m6ErrCode(e) }); }
				await load();
			};
			if (phase === 'loading' && !data && !err) {
				return h('div', { className: 'a2a-m6', 'data-a2a-m6': '', 'data-a2a-m6-phase': 'loading' },
					h('div', { className: 'a2a-m6-block' }, h('div', { className: 'a2a-m6-title' }, '对外身份与能力'), h('div', { className: 'a2a-m6-empty' }, '载入中…')));
			}
			if (err) {
				return h('div', { className: 'a2a-m6', 'data-a2a-m6': '', 'data-a2a-m6-phase': 'error' },
					h('div', { className: 'a2a-m6-block' },
						h('div', { className: 'a2a-m6-title' }, '对外身份与能力'),
						h('div', { className: 'a2a-m6-err', 'data-a2a-m6-error': '' },
							h('span', null, '读取失败：' + err.text),
							h('button', { type: 'button', className: 'a2a-btn', 'data-a2a-m6-retry': '', onClick: retry }, '重试'))));
			}
			if (!view) return null;
			const profile = view.current;
			const badge = (text, tone) => h('span', { className: 'a2a-m6-badge', 'data-tone': tone || 'muted' }, text);
			const plan = pendingPlan?.plan;
			return h('div', { className: 'a2a-m6', 'data-a2a-m6': '', 'data-a2a-m6-phase': 'ready', 'data-a2a-m6-legacy': view.legacy ? '1' : '0' },
				// ① 身份区：多对外身份并存列表（标签/显示名/在线开关/运行位置/状态），点击切换查看
				h('div', { className: 'a2a-m6-block', 'data-a2a-m6-identity': '' },
					h('div', { className: 'a2a-m6-title' }, '对外身份',
						badge(view.identity.tag, 'info'),
						badge(view.identity.intentLabel ?? ('上线意图：' + (view.identity.online ? '已开启' : '已关闭')), view.identity.online ? 'info' : 'muted'),
						view.identity.observedState ? badge('运行端观测：' + view.identity.observedLabel, view.identity.observedTone || view.identity.statusTone) : null,
						h('span', { className: 'a2a-m6-meta', 'data-a2a-m6-online-summary': '' }, view.onlineSummary)),
					h('div', { className: 'a2a-m6-kv' }, h('b', null, '当前查看'), h('span', { 'data-a2a-m6-current-name': '' }, view.identity.displayName + ' · ' + view.identity.environmentName + ' · ' + view.identity.environmentKindLabel)),
					h('div', { className: 'a2a-m6-kv' }, h('b', null, '运行端观测'), h('span', { 'data-a2a-m6-observed': '' },
						view.observationsUnsupported ? '功能未支持（当前版本尚未提供运行端观测）。'
							: (view.identity.observedState ? (view.identity.observedLabel + (view.identity.lastObservedAt ? ' · 最后观测 ' + String(view.identity.lastObservedAt) : '')) : '暂无运行端观测（仅显示上线意图）。'))),
					view.identity.blockingReason || view.identity.blockingCode ? h('div', { className: 'a2a-m6-kv' }, h('b', null, '阻塞原因'), h('span', { 'data-a2a-m6-blocking': '' }, (view.identity.blockingReason || view.identity.blockingCode) + (view.identity.blockingCode ? '（' + view.identity.blockingCode + '）' : ''))) : null,
					h('div', { className: 'a2a-m6-kv' }, h('b', null, '可见范围'), h('span', { 'data-a2a-m6-visibility': '' }, view.identity.visibility),
						!view.legacy ? h('span', { 'data-a2a-m6-visibility-actions': '', style: { display: 'inline-flex', gap: 4, marginLeft: 8, flexWrap: 'wrap' } },
							[['bound-environment', '绑定环境'], ['lan-only', '当前局域网'], ['paired-only', '仅已配对']].map(([sc, label]) => h('button', {
								key: sc, type: 'button', className: 'a2a-btn', 'data-a2a-m6-visibility-set': sc,
								disabled: busy || (view.identity.visibilityScope ?? 'bound-environment') === sc,
								onClick: () => openVisibilityPlan(sc),
							}, label))) : null),
					pendingVisibility ? h('div', { className: 'a2a-m6-confirm', 'data-a2a-m6-visibility-confirm': pendingVisibility.profileId },
						h('div', null, h('b', null, '可见范围变更预览 · ' + pendingVisibility.plan.title)),
						pendingVisibility.plan.changes?.length ? plan_text_list(pendingVisibility.plan.changes) : null,
						pendingVisibility.plan.blockers?.length ? plan_text_list(pendingVisibility.plan.blockers, 'warn', 'data-a2a-m6-visibility-blockers') : null,
						plan_text_list(pendingVisibility.plan.warnings, 'warn', 'data-a2a-m6-visibility-warnings'),
						h('div', { className: 'a2a-m6-meta' }, '生效方式：' + pendingVisibility.plan.effectLabel),
						h('div', { className: 'a2a-m6-actions', style: { marginTop: 6 } },
							h('button', { type: 'button', className: 'a2a-btn primary', 'data-a2a-m6-visibility-ok': '', disabled: busy || !pendingVisibility.plan.ok, onClick: confirmVisibility }, pendingVisibility.plan.confirmLabel),
							h('button', { type: 'button', className: 'a2a-btn', 'data-a2a-m6-visibility-cancel': '', disabled: busy, onClick: () => setPendingVisibility(null) }, '取消'))) : null,
					view.noneOnline ? h('div', { className: 'a2a-m6-confirm', 'data-a2a-m6-none-online': '' }, '所有对外身份均未上线：对端暂时看不到本设备的任何身份。可按需打开下方某个身份的在线开关。') : null,
					view.legacy ? h('div', { className: 'a2a-m6-empty', 'data-a2a-m6-legacy-note': '' }, view.note) : null,
					view.switcher.length ? view.switcher.map((s) => h('div', { key: s.profileId, className: 'a2a-m6-pill-btn', 'data-a2a-m6-profile': s.profileId, 'data-a2a-m6-viewing': s.viewing ? '1' : '0', 'data-a2a-m6-online': s.online ? '1' : '0', 'data-a2a-m6-observed-state': s.observedState ?? '', role: 'group' },
						h('button', { type: 'button', className: 'a2a-btn', 'data-a2a-m6-view': s.profileId, 'aria-pressed': s.viewing ? 'true' : 'false', disabled: busy, style: { flex: '1 1 auto', minWidth: 0, textAlign: 'left', border: s.viewing ? '1px solid var(--a2a-accent)' : undefined }, onClick: () => { setPendingPlan(null); setPendingVisibility(null); setViewProfileId(s.profileId); } },
							h('span', { 'data-a2a-m6-tag': '' }, '[' + s.tag + '] ' + s.displayName + ' · ' + s.environmentName + ' · ' + s.runtimeLabel)),
						badge(s.intentLabel ?? ('上线意图：' + (s.online ? '已开启' : '已关闭')), s.online ? 'info' : 'muted'),
						s.observedState ? badge('观测：' + s.observedLabel, s.observedTone) : null,
						s.blockingReason ? h('span', { className: 'a2a-m6-meta', 'data-a2a-m6-profile-block': s.profileId, title: s.blockingReason }, '阻塞：' + s.blockingReason) : null,
						s.lastObservedAt ? h('span', { className: 'a2a-m6-meta', 'data-a2a-m6-profile-observed-at': s.profileId }, '最后观测 ' + String(s.lastObservedAt)) : null,
						h('button', { type: 'button', className: 'a2a-btn' + (s.online ? '' : ' primary'), 'data-a2a-m6-online-toggle': s.profileId, 'data-next-online': s.online ? '0' : '1', disabled: busy, title: s.online ? '点击下线（仅影响该身份）' : '点击上线（仅影响该身份）', onClick: () => openOnlinePlan(s) }, s.online ? '下线' : '上线'))) : null,
					pendingOnline ? h('div', { className: 'a2a-m6-confirm', 'data-a2a-m6-online-confirm': pendingOnline.profileId },
						h('div', null, h('b', null, '上线状态变更预览 · ' + pendingOnline.plan.title + '（' + pendingOnline.plan.tag + '）'), pendingOnline.revision != null ? h('span', { className: 'a2a-m6-meta', 'data-a2a-m6-online-revision': '' }, ' · 配置版本 v' + String(pendingOnline.revision)) : null),
						(plan_text_list(pendingOnline.plan.changes)),
						(plan_text_list(pendingOnline.plan.warnings, 'warn', 'data-a2a-m6-online-warnings')),
						h('div', { className: 'a2a-m6-meta' }, '生效方式：' + pendingOnline.plan.effectLabel + (pendingOnline.revision != null ? ' 应用前核对配置版本 v' + String(pendingOnline.revision) + '。' : '')),
						h('div', { className: 'a2a-m6-actions', style: { marginTop: 6 } },
							h('button', { type: 'button', className: 'a2a-btn primary', 'data-a2a-m6-online-ok': '', disabled: busy, onClick: confirmOnline }, pendingOnline.plan.confirmLabel),
							h('button', { type: 'button', className: 'a2a-btn', 'data-a2a-m6-online-cancel': '', disabled: busy, onClick: () => setPendingOnline(null) }, '取消'))) : null),
				// ② 能力区：已分配 + 可分配；状态徽标/原因/配置；改动 diff 预览→确认
				h('div', { className: 'a2a-m6-block', 'data-a2a-m6-capabilities': '' },
					h('div', { className: 'a2a-m6-title' }, '能力区',
						h('span', { className: 'a2a-m6-meta' }, (view.legacy ? '沿用默认能力集' : '已分配 ' + String(view.assigned.length) + ' 项 · 可分配 ' + String(view.available.length) + ' 项')),
						h('button', { type: 'button', className: 'a2a-btn', 'data-a2a-m6-cap-refresh': '', disabled: busy, onClick: refreshCaps }, '刷新能力源')),
					actionErr ? h('div', { className: 'a2a-m6-err', 'data-a2a-m6-action-error': '' },
						h('span', null, actionErr.text + (actionErr.code ? '（' + actionErr.code + '）' : '')),
						h('button', { type: 'button', className: 'a2a-btn', 'data-a2a-m6-action-retry': '', onClick: retry }, '刷新')) : null,
					view.legacy && !view.assigned.length ? h('div', { className: 'a2a-m6-empty', 'data-a2a-m6-cap-empty': '' }, '尚未启用多身份配置，当前沿用 0.2.25 默认能力集；启用后在此管理能力分配与配置。') : null,
					!view.legacy && !view.assigned.length && !view.available.length ? h('div', { className: 'a2a-m6-empty', 'data-a2a-m6-cap-empty': '' }, '尚未扫描到宿主已装能力；确认宿主已加载插件与技能后点击「刷新能力源」。') : null,
					view.assigned.map((row) => h('div', { key: 'as-' + row.sourceId, className: 'a2a-m6-row', 'data-a2a-m6-cap': row.sourceId, 'data-a2a-m6-state': row.state },
						h('div', { className: 'a2a-m6-main' },
							h('div', { className: 'a2a-m6-name' }, row.name + ' ', h('span', { className: 'a2a-m6-meta' }, row.kindLabel + (row.version && row.version !== '—' ? ' · v' + row.version : ''))),
							row.provides || row.configSummary ? h('div', { className: 'a2a-m6-meta' }, [row.provides, row.configSummary ? '配置：' + row.configSummary : ''].filter(Boolean).join(' · ')) : null,
							row.reason ? h('div', { className: 'a2a-m6-reason', 'data-a2a-m6-reason': '' }, row.reason) : null),
						h('div', { className: 'a2a-m6-actions' },
							badge(row.presentation.label + (row.presentation.detail ? ' · ' + row.presentation.detail : ''), row.presentation.tone),
							row.presentation.actionLabel && !view.legacy ? h('button', {
								type: 'button', className: 'a2a-btn', 'data-a2a-m6-act': row.presentation.actionKind, disabled: busy || !row.presentation.canAct,
								title: !row.presentation.canAct ? (row.reason || row.presentation.reason || '当前不可操作') : '',
								onClick: () => openPlan(profile, row, row.presentation.actionKind),
							}, row.presentation.actionLabel) : null))),
					!view.legacy && view.available.length ? h('div', { className: 'a2a-m6-meta', style: { margin: '8px 0 2px' } }, '可分配（宿主已装 · 单份引用不复制）') : null,
					view.available.map((row) => h('div', { key: 'av-' + row.sourceId, className: 'a2a-m6-row', 'data-a2a-m6-avail': row.sourceId, 'data-a2a-m6-state': row.state },
						h('div', { className: 'a2a-m6-main' },
							h('div', { className: 'a2a-m6-name' }, row.name + ' ', h('span', { className: 'a2a-m6-meta' }, row.kindLabel + (row.version && row.version !== '—' ? ' · v' + row.version : ''))),
							row.provides ? h('div', { className: 'a2a-m6-meta' }, row.provides) : null,
							row.reason ? h('div', { className: 'a2a-m6-reason', 'data-a2a-m6-reason': '' }, row.reason) : null),
						h('div', { className: 'a2a-m6-actions' },
							badge(row.presentation.label + (row.presentation.detail ? ' · ' + row.presentation.detail : ''), row.presentation.tone),
							h('button', {
								type: 'button', className: 'a2a-btn', 'data-a2a-m6-act': 'assign', disabled: busy || !row.presentation.canAct,
								title: !row.presentation.canAct ? (row.reason || row.presentation.reason || '当前不可分配') : '',
								onClick: () => openPlan(profile, row, 'assign'),
							}, '分配')))),
					pendingPlan ? h('div', { className: 'a2a-m6-plan', 'data-a2a-m6-plan': pendingPlan.action, 'data-a2a-m6-plan-source': pendingPlan.plan.sourceId },
						h('div', null, h('b', null, '变更预览 · ' + pendingPlan.plan.title), pendingPlan.revision != null ? h('span', { className: 'a2a-m6-meta', 'data-a2a-m6-plan-revision': '' }, ' · 配置版本 v' + String(pendingPlan.revision)) : null),
						plan.changes?.length ? h('ul', null, plan.changes.map((c, i) => h('li', { key: 'c' + i, 'data-diff-kind': c.kind }, c.text))) : null,
						plan.blockers?.length ? h('ul', { 'data-a2a-m6-blockers': '' }, plan.blockers.map((b, i) => h('li', { key: 'b' + i, style: { color: 'var(--a2a-danger)' } }, b))) : null,
						plan.warnings?.length ? h('ul', { 'data-a2a-m6-warnings': '' }, plan.warnings.map((w, i) => h('li', { key: 'w' + i, style: { color: 'var(--a2a-warn)' } }, w))) : null,
						h('div', { className: 'a2a-m6-meta', 'data-a2a-m6-effect': plan.effect }, '生效方式：' + plan.effectLabel + (pendingPlan.revision != null ? ' 应用前核对配置版本 v' + String(pendingPlan.revision) + '。' : '')),
						pendingPlan.action !== 'retry-sync'
							? h('div', { className: 'a2a-m6-actions', style: { marginTop: 6 } },
								h('button', { type: 'button', className: 'a2a-btn primary', 'data-a2a-m6-plan-confirm': '', disabled: busy || !plan.ok, title: !plan.ok ? (plan.blockers?.[0] ?? '') : '', onClick: confirmPlan }, plan.confirmLabel),
								h('button', { type: 'button', className: 'a2a-btn', 'data-a2a-m6-plan-cancel': '', disabled: busy, onClick: () => setPendingPlan(null) }, '取消'))
							: h('div', { className: 'a2a-m6-actions', style: { marginTop: 6 } },
								h('button', { type: 'button', className: 'a2a-btn primary', 'data-a2a-m6-plan-confirm': '', disabled: busy, onClick: confirmPlan }, '重试同步'),
								h('button', { type: 'button', className: 'a2a-btn', 'data-a2a-m6-plan-cancel': '', disabled: busy, onClick: () => setPendingPlan(null) }, '取消'))) : null),
				// ③ 策略摘要（只读）
				h('div', { className: 'a2a-m6-block', 'data-a2a-m6-policy': '' },
					h('div', { className: 'a2a-m6-title' }, '策略摘要', h('span', { className: 'a2a-m6-meta' }, view.policy.legacy ? '只读 · 沿用默认' : '只读')),
					view.policy.rows.map((r) => h('div', { key: r.key, className: 'a2a-m6-kv', 'data-a2a-m6-policy-row': r.key }, h('b', null, r.label), h('span', null, r.value)))),
				// ④ 运行位置 + 迁移中心入口（阶段 A：本地；云/迁移占位显因，不伪造可用）
				h('div', { className: 'a2a-m6-block', 'data-a2a-m6-runtime': '' },
					h('div', { className: 'a2a-m6-title' }, '运行位置',
						badge(view.runtimeLocation.targetLabel, view.runtimeLocation.target === 'local' ? 'ok' : 'info'),
						badge(view.runtimeLocation.stateLabel, view.runtimeLocation.state === 'error' ? 'danger' : view.runtimeLocation.state === 'offline' ? 'warn' : 'ok')),
					h('div', { className: 'a2a-m6-kv' }, h('b', null, '位置'), h('span', { 'data-a2a-m6-runtime-detail': '' }, view.runtimeLocation.detail)),
					view.nodeListUnsupported ? h('div', { className: 'a2a-m6-kv' }, h('b', null, '云节点列表'), h('span', { 'data-a2a-m6-nodes-unsupported': '' }, m6UnsupportedLabel('节点列表'))) : null,
					view.syncStatus === 'unsupported' ? h('div', { className: 'a2a-m6-kv' }, h('b', null, '同步状态'), h('span', { 'data-a2a-m6-sync-unsupported': '' }, m6UnsupportedLabel('云沙箱同步'))) : null,
					h('div', { className: 'a2a-m6-kv' }, h('b', null, '迁移'), h('span', null,
						h('button', { type: 'button', className: 'a2a-btn', 'data-a2a-m6-migrate': '', disabled: true, title: view.migration.reason }, '迁移向导'),
						' ', h('span', { className: 'a2a-m6-meta', 'data-a2a-m6-migrate-reason': '' }, view.migration.reason)))));
		};
		function plan_text_list(items, kind, attr) {
			const props = { style: { margin: '4px 0 0 16px', padding: 0 } };
			if (attr) props[attr] = '';
			return h('ul', props, (items ?? []).map((t, i) => h('li', { key: (kind || 't') + i, style: kind === 'warn' ? { color: 'var(--a2a-warn)' } : undefined }, String(t))));
		}

		// 资源中心「插件与技能」视图（只读能力源 + 对外智能体归属；安装/管理仍归宿主）。
		function m6CapabilitySourceView(call) {
			const root = centerViewShell();
			root.setAttribute('data-a2a-m6-source', '');
			const head = sbEl('div', null, '插件与技能（宿主能力源 · 对外智能体归属只读）');
			head.style.cssText = 'font-weight:600;font-size:13px;margin-bottom:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap';
			root.appendChild(head);
			const body = sbEl('div');
			body.setAttribute('data-a2a-m6-source-body', '');
			body.textContent = '载入中…';
			root.appendChild(body);
			let seq = 0;
			const render = (payload) => {
				body.textContent = '';
				const model = m6CapabilitySourceRows(payload?.capabilities, payload?.profiles, { legacy: payload?.legacy });
				if (!model.length) {
					const empty = sbEl('div', 'a2a-m6-empty', '尚未扫描到宿主已装插件或技能。请确认宿主已加载插件与技能后重试。');
					empty.setAttribute('data-a2a-m6-source-empty', '');
					body.appendChild(empty);
					return;
				}
				for (const row of model) {
					const wrap = sbEl('div', 'a2a-m6-row');
					wrap.setAttribute('data-a2a-m6-source-row', row.sourceId);
					wrap.setAttribute('data-a2a-m6-assign', row.assignmentLabel);
					const main = sbEl('div', 'a2a-m6-main');
					const name = sbEl('div', 'a2a-m6-name', row.name + ' ');
					const meta = sbEl('span', 'a2a-m6-meta', row.kindLabel + (row.version && row.version !== '—' ? ' · v' + row.version : ''));
					name.appendChild(meta);
					main.appendChild(name);
					if (row.provides) { const p = sbEl('div', 'a2a-m6-meta', row.provides); main.appendChild(p); }
					wrap.appendChild(main);
					const badge = sbEl('span', 'a2a-m6-badge', row.assignmentLabel);
					badge.setAttribute('data-tone', row.tone);
					wrap.appendChild(badge);
					const compat = sbEl('span', 'a2a-m6-badge', row.compatLabel);
					compat.setAttribute('data-tone', row.broken ? 'danger' : row.requiresSandbox ? 'warn' : row.compatLabel === '本地可用' ? 'ok' : 'muted');
					wrap.appendChild(compat);
					body.appendChild(wrap);
				}
			};
			const tick = async () => {
				const my = ++seq;
				body.textContent = '载入中…';
				try {
					const [caps, pl] = await Promise.all([
						m6Rpc(call, M6_RPC.CAPABILITY_LIST, { filter: 'all' }),
						m6Rpc(call, M6_RPC.PROFILE_LIST, {}),
					]);
					if (my !== seq) return;
					const capabilities = Array.isArray(caps?.items) ? caps.items : (Array.isArray(caps) ? caps : []);
					const profiles = Array.isArray(pl?.profiles) ? pl.profiles : (Array.isArray(pl?.items) ? pl.items : (Array.isArray(pl) ? pl : []));
					render({ capabilities, profiles, legacy: !profiles.length });
				} catch (e) {
					if (my !== seq) return;
					body.textContent = '';
					const box = sbEl('div', 'a2a-m6-err');
					box.setAttribute('data-a2a-m6-source-error', '');
					box.appendChild(sbEl('span', null, '能力源读取失败：' + m6ErrText(e)));
					const btn = sbEl('button', 'a2a-btn', '重试');
					btn.type = 'button';
					btn.setAttribute('data-a2a-m6-source-retry', '');
					btn.addEventListener('click', () => { tick(); });
					box.appendChild(btn);
					body.appendChild(box);
				}
			};
			const refreshBtn = sbEl('button', 'a2a-btn', '刷新');
			refreshBtn.type = 'button';
			refreshBtn.setAttribute('data-a2a-m6-source-refresh', '');
			refreshBtn.addEventListener('click', () => { m6Rpc(call, M6_RPC.CAPABILITY_REFRESH, {}).catch(() => {}).then(() => tick()); });
			head.appendChild(refreshBtn);
			tick();
			return root;
		}

		function EdgeWorkbench({ call }) {
			// 对稿重刻（prototype-v2 workbenchHTML）：conn 身份行 + 待办 sec（pill 计数；
			// pending 卡=ApprovalCard；已处理=dock+handled 卡）+ 工作状态 sec（breath+
			// 信号行）+ 任务队列 sec（Rev.2.12 收发分 tab，发优先；qrow=chip+主题+pill）。
			// 队列真源=queueSnapshot RPC（联调 2026-12-29：UI 忠实渲染字段，零本地
			// 状态默认值——「排队中」类标签只来自 RPC status 字段）。
			const { data: ap, error: apError } = useApprovals();
			const [qs, setQs] = React.useState(null);
			const [qsErr, setQsErr] = React.useState(null); // r26：队列读取失败显因（禁静默吞成永久「载入中」）
			const [pipe, setPipe] = React.useState(null);
			const [busy, setBusy] = React.useState(false);
			const [qTab, setQTabState] = React.useState(() => initialQueueTab(localStorage)); // Rev.2.12：收发分 tab，发优先；r26 D2 恢复上次选择
			const setQTab = (v) => setQTabState(persistQueueTab(localStorage, v));
			const [errById, setErrById] = React.useState({}); // approvalId → 失败原因（F5 显因+重试）
			// 0.2.24 用户归属订正：对外工作台=我方自身面板，对外身份行直接可改名（不选联系人也可见可改）。
			const [selfNameDraft, setSelfNameDraft] = React.useState(null);
			const [selfCfgName, setSelfCfgName] = React.useState(null);
			React.useEffect(() => { call('uiConfig').then((r) => setSelfCfgName(String(r?.displayName ?? '') || null)).catch(() => { /* 缺席=回退 OUR.label */ }); }, [call]);
			const saveSelfName = React.useCallback(async () => {
				if (selfNameDraft === null) return;
				try {
					const r = await call('setSelfDisplayName', String(selfNameDraft ?? ''));
					if (r && r.ok === false) return;
					const eff = (r && typeof r.effective === 'string') ? r.effective : String(selfNameDraft ?? '').trim();
					if (eff) { try { OUR.label = eff; } catch { /* best-effort */ } }
					setSelfCfgName(eff || null);
					setSelfNameDraft(null);
				} catch { /* keep edit state on failure */ }
			}, [selfNameDraft, call]);
			React.useEffect(() => startPollLoop({
				intervalMs: 3000,
				fn: () => call('pipelineStatus', ''),
				onResult: (r) => setPipe(r?.self ?? null),
				onFail: () => setPipe(null),
			}), [call]);
			React.useEffect(() => startPollLoop({
				// P3-6：存在 待处理/处理中 活动行 → 2s 快档；空闲 30s。
				intervalMs: queuePollIntervalMs,
				fn: () => call('queueSnapshot'),
				onResult: (r) => { setQs(r ?? null); setQsErr(null); },
				onFail: (msg) => { setQs(null); setQsErr(String(msg ?? '读取失败')); },
			}), [call]);
			// r35 两视图数据面（§12A.7.1 事件驱动，不新增轮询）：发起=任务（线程）——
			// 订阅全局 LIVE 队列的同一份 queueList 结果（boot :2557 既有 30s 车道）+
			// 挂载即取一次（ensureQueueList 在飞单飞）；切到发起 tab 尚无数据时立即补
			// 取——首帧即时，不等轮询。接收=请求（信封）——沿用工作台既有 queueSnapshot
			// 轮询（P3-6 快慢档，改动前即在）。失败保留旧数据行（stale-while-error）+
			// 显因重试；未加载完成 tab 计数显「…」不显 0。
			const [olRaw, setOlRaw] = React.useState(null);
			const [olErr, setOlErr] = React.useState(null);
			React.useEffect(() => subscribeQueueList((r) => { if (r) { setOlRaw(r); setOlErr(null); } }), []);
			React.useEffect(() => {
				let dead = false;
				Promise.resolve(ensureQueueList(call)).catch((e) => { if (!dead) setOlErr(String(e?.message ?? '读取失败')); });
				return () => { dead = true; };
			}, [call]);
			const switchQTab = (v) => {
				setQTab(v);
				if (v === 'out' && !olRaw && !queueListInflight) {
					Promise.resolve(ensureQueueList(call)).catch((e) => setOlErr(String(e?.message ?? '读取失败')));
				}
			};
			// r26：warnline 重试小按钮（toastEdge actions 先例的面内版本）——队列=单拍
			// 立即重读（轮询循环继续按原节奏）；审批=重启 LIVE 轮询器（退避到顶 lost
			// 后循环已停，只有显式重启能恢复）。
			const retryQueue = () => {
				setQsErr(null);
				setOlErr(null);
				Promise.resolve(call('queueSnapshot')).then((r) => { setQs(r ?? null); }).catch((e) => setQsErr(String(e?.message ?? e)));
				Promise.resolve(ensureQueueList(call)).catch((e) => setOlErr(String(e?.message ?? e))); // 在飞单飞：与全局轮询/其它视图命中同一请求
			};
			const retryApprovals = () => { try { restartLivePolling(call); } catch (e) { setQsErr(String(e?.message ?? e)); } };
			const retryBtn = (fn) => h('button', { className: 'a2a-retrybtn', type: 'button', onClick: fn }, '重试');
			const decide = (id, decision) => approvalDecideFlow({
				call, id, decision, setBusy, setErrById,
				refreshQueue: () => refreshQueueNow(call, setQs),
			});
			// P2 #8：队列行路由收口到模块级 openQueueRow（openThreadCenter 链路），
			// 旧 pendingContact 死路由已删除。

			// F7：待办去重（dedupePending，见上）——计数与卡片同一口径。
			const pending = dedupePending(ap?.pending ?? []);
			const phaseLabel = pipe?.phase === 'running' ? '执行中 · 本侧管线 busy' : pipe?.phase === 'queued' ? '排队中' : '空闲 · 无进行中协作';
			// Rev.2.12 真源 → r35 两视图（§12A.7.1）：发起视图=任务行（线程，我方发起，
			// 仅未结束 进行中/挂起中）；接收视图=请求行（对端来信信封，
			// 我方回复即移出）。计数各按各的单位——不再同数混用；数据未到显「…」
			// 不显 0（不谎报）。0.2.15：终态（已回报/已结束）行不进队列——归联系窗
			// 「审批·审计」面板的审计历史（queueVisibleRows 过滤，计数同源）。
			const taskRows = queueVisibleRows(outboundTaskRows(olRaw?.items ?? olRaw?.rows ?? []));
			const qRows = (qs?.inbound ?? []); // 接收视图=单请求信封行（content/activity 渲染沿用）
			const qCount = (dir) => dir === 'out' ? (olRaw ? String(taskRows.length) : '…') : (qs ? String(qRows.length) : '…');
			return h('div', { className: 'a2a-wb a2a-scope', 'data-a2a-workbench': '' },
				h(ConnBanner, { call }),
				h('div', { className: 'a2a-conn', 'data-a2a-wb-self': '' },
					'👤 对外身份：',
					selfNameDraft === null ? h('b', { 'data-a2a-self-name': '' }, selfCfgName || OUR.label || '对外智能体') : null,
					selfNameDraft === null ? h('button', { type: 'button', className: 'a2a-btn', style: { padding: '1px 10px', minHeight: 20, marginLeft: 6 }, 'data-a2a-selfname-edit': '', onClick: () => setSelfNameDraft(selfCfgName || OUR.label || '') }, '改名') : null,
					selfNameDraft !== null ? h('input', { value: selfNameDraft, maxLength: 40, 'data-a2a-selfname-input': '', onChange: (e) => setSelfNameDraft(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter') saveSelfName(); }, placeholder: '最多 40 字', style: { width: 140, minHeight: 22, marginLeft: 6 } }) : null,
					selfNameDraft !== null ? h('button', { type: 'button', className: 'a2a-btn primary', style: { padding: '1px 10px', minHeight: 20, marginLeft: 4 }, 'data-a2a-selfname-save': '', onClick: saveSelfName }, '保存') : null,
					selfNameDraft !== null ? h('button', { type: 'button', className: 'a2a-btn', style: { padding: '1px 10px', minHeight: 20, marginLeft: 4 }, 'data-a2a-selfname-cancel': '', onClick: () => setSelfNameDraft(null) }, '取消') : null,
				),
				// M6 多身份/能力区/策略摘要/运行位置（特性开关默认关；关闭时零变化）
				m6FeatureEnabled() ? h(M6ProfileSection, { call }) : null,
				// ① 待办（R7/R8: 唯一审批操作面）。用户裁定 2026-12-29：决定即消失——
				// 批准/拒绝/撤销/过期/取消不渲染「已处理」区（审计真源=a2a-approvals.json
				// 账本+日志）；撤销无面板入口（引擎态保留，面板零入口）。
				h('div', { 'data-a2a-todo': '' },
					h('div', { className: 'a2a-sec' }, '待办 ', h('span', { className: 'a2a-pill' }, String(pending.length) + ' 项 · 唯一审批操作面')),
					apError ? h('div', { className: 'a2a-warnline', 'data-a2a-ap-error': '' }, '审批面读取失败：' + String(apError).slice(0, 120), retryBtn(retryApprovals)) : null,
					!ap && !apError ? h('div', { className: 'a2a-dock' }, '载入中…') : null,
					ap && pending.length === 0 ? h('div', { className: 'a2a-dock' }, '✓ 没有待处理事项——新请求到达时会停在这里。') : null,
					pending.map((a) => h(ApprovalCard, { key: a?.approvalId ?? Math.random(), a, busy, err: errById[a?.approvalId] ?? null, onDecide: decide })),
				),
				// ② 工作状态
				h('div', { className: 'a2a-sec' }, '工作状态'),
				h('div', { style: { fontSize: 12, display: 'flex', flexDirection: 'column', gap: 3 } },
					pipe
						? h('div', null,
							pipe.phase === 'running' ? h('span', { className: 'breath' }) : null,
							h('span', { style: { color: pipe.phase === 'running' ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-label-secondary)' } }, (pipe.phase === 'running' ? ' ' : '') + phaseLabel),
							h('span', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, ' · 队列深度 ' + String(pipe.queueDepth ?? 0)),
						)
						: h('div', null, h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, phaseLabel)),
					h('div', { className: 'a2a-dock' }, pipe?.snippet ? String(pipe.snippet).slice(0, 80) : '对端信号：—'),
				),
				// ③ 任务队列（r35 两视图，§12A.7.1：发起=任务/接收=请求；真源分立）
				h('div', { 'data-a2a-queue': '' },
					h('div', { className: 'a2a-sec' }, '任务队列'),
					h('div', { className: 'a2a-dtabs' },
						[['out', '发起'], ['in', '接收']].map(([v, label]) => h('button', {
							key: v, className: 'a2a-dtab', 'data-active': qTab === v ? '1' : '0',
							onClick: () => switchQTab(v),
						}, label + ' ' + qCount(v))),
					),
					qTab === 'out' ? [
						h('div', { className: 'a2a-dock', 'data-a2a-out-note': '' }, '仅显示进行中的任务 · 已回报/已结束在联系窗「审批·审计」历史'),
						olErr ? h('div', { className: 'a2a-warnline', 'data-a2a-queue-error': '' }, '任务读取失败：' + String(olErr).slice(0, 120), retryBtn(retryQueue)) : null,
						!olRaw && !olErr ? h('div', { className: 'a2a-dock' }, '载入中…') : null,
						olRaw && taskRows.length === 0 ? h('div', { className: 'a2a-dock', 'data-a2a-out-empty': '' }, '没有进行中的任务。') : null,
						taskRows.map((t, i) => h('div', {
							key: (t.threadKey || 'task') + '-' + i, className: 'a2a-qrow', 'data-clickable': '1', 'data-a2a-task-row': '',
							onClick: () => openQueueRow(t),
							title: t.title + ' · ' + t.stateLabel + (t.rawStatus && OUTBOUND_TASK_LABEL[t.rawStatus] !== t.stateLabel ? '（' + t.rawStatus + '）' : ''),
						},
							h('div', { className: 'a2a-qline' },
								h('span', { className: 'a2a-qdir' }, '发送至 ' + t.peerName),
								h('span', { className: 't2' }, t.title),
								chipEl(t.stateLabel === '挂起中' ? 'receipt' : t.stateLabel === '已回报' ? 'done' : t.stateLabel === '已结束' ? 'failed' : 'running', t.stateLabel),
								h('span', { className: 'a2a-pill' }, fmtTime(t.lastAt).slice(5, 16)),
							),
							t.lastEvent && typeof t.lastEvent === 'string' && String(t.lastEvent).trim() ? h('div', {
								className: 'a2a-qmarq', 'data-scroll': '0', title: String(t.lastEvent),
							}, h('span', null, String(t.lastEvent))) : null, // r35 修：lastEvent 恒单份——跑马灯双份画法（text+'　　'+text）是给长正文滚动画的，短状态语在宽容器里两份全露（真机「收口 · 已到期」画两遍），状态语不滚、只画一次
						)),
					] : [
						qsErr ? h('div', { className: 'a2a-warnline', 'data-a2a-queue-error': '' }, '队列读取失败：' + String(qsErr).slice(0, 120), retryBtn(retryQueue)) : null,
						!qs && !qsErr ? h('div', { className: 'a2a-dock' }, '载入中…') : null,
						qs && qRows.length === 0 ? h('div', { className: 'a2a-dock', 'data-a2a-in-empty': '' }, '没有待处理的请求。') : null,
						qRows.map((it, i) => {
						const disp = queueRowDisplay(it);
						const stLabel = disp.label;
						const kind = disp.kind;
						// Rev.2.12 最终版+三修订（2026-12-29 用户裁定）：单请求粒度行 =
						// 对象名+会话名+状态+时间+内容区。内容区三态随阶段切换：
						// 处理前=请求正文（长文本 marquee 滚动，reduced-motion 降级截断；
						// 短文本静态）；处理中=实时活动行（breath 点+activityText+tokens）；
						// 处理后=结果摘要。F9：会话名升为可见字段（t2 位），subject 退
						// title 提示；sessionName 缺席回落 subject/threadKey。
						const isRun = disp.isRun;
						const pre = String(it?.content ?? '').trim();
						const act = String(it?.activityText ?? '').trim();
						const post = String(it?.result ?? '').trim();
						const shown = isRun ? (act || '处理中…')
							: (stLabel === '已回复' || stLabel === '已送达' || stLabel === '已完成') ? (post || pre)
							: pre;
						const sessName = String(it?.sessionName ?? '').trim() || String(it?.subject ?? it?.threadKey ?? '(无主题)');
						return h('div', {
							key: String(it?.threadKey ?? i) + '-' + i, className: 'a2a-qrow', 'data-clickable': '1',
							onClick: () => openQueueRow(it), title: String(it?.subject ?? sessName) + ' · ' + stLabel,
						},
							h('div', { className: 'a2a-qline' },
								h('span', { className: 'a2a-qdir' }, '来自 ' + String(it?.peerName ?? '对端')),
								h('span', { className: 't2' }, sessName),
								chipEl(kind === 'queued' ? 'queued' : kind === 'pending' ? 'pending' : kind, stLabel || '未知'),
								h('span', { className: 'a2a-pill' }, fmtTime(it?.lastAt).slice(5, 16)),
							),
							!shown ? null : isRun ? h('div', { className: 'a2a-qact' },
								h('span', { className: 'dot' }),
								h('span', { className: 'txt' }, shown),
								(it?.tokens ?? null) != null ? h('span', { className: 'tk' }, String(it.tokens) + ' tok') : null,
							) : h('div', {
								className: 'a2a-qmarq', 'data-scroll': shown.length > 24 ? '1' : '0', title: shown,
							}, h('span', null, shown + '　　' + shown + '　　')),
						);
					}),
					]),
			);
		}
		// ── 联系人态上下文面板 (P2 of 002-2, 设计 4.1/4.4 M5, R8) ─────────────
		// 右栏第二个原生 tab 类型：选中联系人 → 面板 = 其协作会话组（1:N）→ 点
		// 会话进详情（时间线[from→to]/产物/审批[只读+去工作台处理]/审计）。两级
		// 导航在面板内部完成（R7 两级投影）；审批操作面仍唯一在工作台待办块
		// （R7/R8 单一真源——这里只有只读视图 + 跳转）。数据源 = directory ∪
		// threadIndex ∪ thread ∪ deliveryStatus ∪ approvalList，全部既有 RPC。
		const CONTACT_TAB_ID = '@local/dsh-edge-collab/contact';
		const CONTACT_TAB_KIND = 'a2aContact';
		// 右栏上下文工具面板的 对外智能体态 = dsh 原生右侧栏的一个 tab 类型（扩展点
		// 路径：sidebarRightTabs.register + 'sidebar.right.pane.tab' keyed slot，
		// 与 dsh-client-ui-subagent/schedule 同一公开两段式注册）。R9 收敛三块：
		// ①待办（唯一批准/拒绝操作面，approval-engine 喂数据）②工作状态
		// ③任务队列（词汇逐字对齐既有 queued/running/receipt/…）。
		// 开合/收起/可见性由 dsh 原生右侧栏框架承载：tab 关着 = 右栏无本内容。
		const EDGE_TAB_ID = '@local/dsh-edge-collab/edge';
		const EDGE_TAB_KIND = 'a2aEdge';
		function openContactPanel(deviceId, attempt = 0, implicit = false) {
			if (!deviceId) return false;
			RP_RES_HOLD = false; // 显式联系人面板优先于资源视图保持
			cancelResOpenRetry(); // 显式联系人面板导航取消待定资源视图重试
			if (RP.fallbackUi) {
				FB.focusContact = String(deviceId);
				return openFallbackPanel('contacts');
			}
			// r35：被动调用（泵 rpSync THREAD 腿）在面板被用户收起时静默跳过——收起=
			// 用户意志，重开只由显式入口（联系人行/队列行点击）触发。
			if (implicit && rpPanelCollapsedNow()) return true;
			// 同 F2：body 未注册就 openTab = 空面板——等 RP.ready 再开（有界重试）。
			if (!RP.ready || !sidebarRightSvc?.openTab) {
				if (attempt < 40) { setTimeout(() => openContactPanel(deviceId, attempt + 1), 250); return true; }
				uiLog('warn', 'ui_right_tab_inject_timeout', { tab: CONTACT_TAB_KIND, deviceId: String(deviceId ?? ''), attempt, sid: currentSessionIdNow() || undefined, note: 'contact panel tab unavailable (registration window elapsed)' });
				toastEdge('联系人协作面板暂不可用——右侧面板尚未就绪，请稍后重试。');
				return false;
			}
			try {
				sidebarRightSvc.openTab(CONTACT_TAB_KIND, { params: { deviceId } });
				return true;
			} catch (e) {
				if (attempt < 40) { setTimeout(() => openContactPanel(deviceId, attempt + 1), 250); return true; }
				const msg = String(e?.message ?? e).slice(0, 120);
				uiLog('error', 'ui_right_tab_open_failed', { tab: CONTACT_TAB_KIND, deviceId: String(deviceId ?? ''), attempt, sid: currentSessionIdNow() || undefined, error: msg, note: 'openContactPanel openTab' });
				toastEdge('联系人协作面板打开失败：' + msg);
			}
			return false;
		}

		const APPROVAL_TAB_LABELS = { timeline: '消息', artifacts: '产物', approvals: '审批', audit: '审计' };

		// r35-E（2026-12-31 真机实证）：联系人窗 dock 的线程行解析——纯函数（测试直调）。
		// 现象：中区 composer 直达发送新建线程后，THREAD.threadKey 仍停在旧 top 线程，
		// 精确匹配落空 → dock 回落过期 THREAD.subject 且「最近一条」整行消失。
		// 优先级：① threadKey 命中同 peer 行（选中线程仍在）→ 用该行；② 未命中
		// （服务端新建线程/旧 key 过期/threadKey 空）→ 回落该 peer 最新线程行
		// （idx.items 按 peerDeviceId 过滤、lastAt 降序取首）；③ 新会话草稿态
		// （newThread=true，threadKey 为客户端临时键、尚无线程行）→ 返回 null，
		// 不回落（否则 dock 会错显别的旧线程主题/最近一条），调用方沿用 THREAD。
		function resolveDockThreadRow(items, deviceId, threadKey, newThread = false) {
			const did = String(deviceId ?? '');
			const rows = (Array.isArray(items) ? items : []).filter((it) => String(it?.peerDeviceId ?? '') === did);
			const tk = String(threadKey ?? '');
			if (tk) {
				const hit = rows.find((it) => String(it?.threadKey ?? '') === tk);
				if (hit) return hit;
			}
			if (newThread) return null;
			if (!rows.length) return null;
			const sorted = rows.slice().sort((a, b) => String(b?.lastAt ?? '').localeCompare(String(a?.lastAt ?? '')));
			return sorted[0] ?? null;
		}
		// 解析到真实行时的 dock 字段归一：主题缺失用联系人名兜底（绝不再让过期
		// THREAD.subject 顶上）；最近一条字段缺失置 ''（非 nullish → 不触发
		// THREAD.lastDirectBody 回落，空串走下方「空则整行不渲染」闸）。
		function normalizeDockThreadRow(row, title) {
			if (!row) return null;
			return {
				...row,
				subject: String(row.subject ?? '').trim() || String(title ?? '').trim() || '协作会话',
				lastDirectBody: row.lastDirectBody ?? '',
			};
		}
		// 0.2.21 可读性核：右栏联系窗摘要字段语义统一（纯函数，测试直调）。
		// 0.2.20 真机反馈：「当前会话：回复：联测-Q13-053451 / 最近一条：请简单回一句
		// 确认收到」——第一行其实是线程主题（不是当前会话名）、第二行其实是最近一次
		// 我方直发原话（看着像对端刚说的话）→ 语义绕。统一为：
		//   ① 线程主题：该线程主题（threadRow.subject → THREAD.subject → 联系人名/协作会话）；
		//   ② 最近信件：最近一条来信/去信正文截断 30 字（服务端 lastLetterBody +
		//      lastLetterDir，来信/去信方向点名）；旧服务端缺 lastLetterBody 时回落
		//      lastDirectBody（按去信呈现）；两者皆缺=null（整行不渲染，零空占位）。
		function dockSummaryLines(row, fallback = {}) {
			const subj = String(row?.subject || fallback.subject || fallback.title || '协作会话').trim() || '协作会话';
			const subject = '线程主题：' + subj.slice(0, 30);
			const clean = (v) => {
				if (v == null) return '';
				const s = String(v).replace(/\s+/g, ' ').trim();
				return (s === '' || /^(undefined|null|NaN|\[object Object\])$/.test(s)) ? '' : s;
			};
			const lb = clean(row?.lastLetterBody);
			if (lb) {
				const dir = String(row?.lastLetterDir ?? '') === 'out' ? '去信' : '来信';
				return { subject, recent: '最近信件：' + dir + ' · ' + lb.slice(0, 30) };
			}
			const last = clean(row?.lastDirectBody) || clean(fallback.lastDirectBody);
			return { subject, recent: last ? ('最近信件：去信 · ' + last.slice(0, 30)) : null };
		}

		function ContactPanel({ call }) {
			// r34-P2/S2（spec 003 §5.0/§5C-2/3）：右栏=联系人级三 tab（协作/详情/
			// 审批·审计）只读投影+详情四分区可编辑面。无对话流/composer（对话唯一
			// 承载=中区）。数据面 = thread/contactDetail/deliveryStatus/approvalList/
			// peerActivity（轮询）。驱动 = THREAD.deviceId（联系人点击设置；
			// threadKey 可空=尚无线程的新联系人）。
			const deviceId = THREAD.deviceId;
			const threadKey = THREAD.threadKey;
			const displayName = THREAD.displayName;
			const [thread, setThread] = React.useState(null);
			const [threadErr, setThreadErr] = React.useState(null);
			// r34-D4：入口语义 tab——联系人点击（tabHint=detail）→ 默认落联系人详情
			const [detailTab, setDetailTab] = React.useState(THREAD.tabHint === 'detail' ? 'detail' : 'collab');
			const [deliveryMap, setDeliveryMap] = React.useState({});
			const [idx, setIdx] = React.useState(null);
			const { data: ap } = useApprovals();
			// H4 联动（P3）：对端在线状态 = 发现缓存真值（peerActivity RPC），10s 轻轮询只喂头一枚 chip。
			const [peerLive, setPeerLive] = React.useState(null);
			React.useEffect(() => {
				if (!deviceId) { setPeerLive(null); return; }
				return startPollLoop({ intervalMs: 10000, fn: () => call('peerActivity', deviceId), onResult: (r) => setPeerLive(r ?? null), onFail: () => setPeerLive(null) });
			}, [deviceId, call]);
			// r34-P2/S3：contactDetail 四分区数据面 + 备注/对外名行内编辑态
			const [cd, setCd] = React.useState(null);
			const [cdErr, setCdErr] = React.useState(null);
			// M6 阶段 A 收口：联系人/对话所属对外身份（仅按后端可用字段标明；缺字段回退现状不伪造）。
			const [m6Profiles, setM6Profiles] = React.useState(() => (Array.isArray(SB.m6Profiles) ? SB.m6Profiles : []));
			React.useEffect(() => {
				if (!m6FeatureEnabled()) return;
				Promise.resolve(call('profile.list', {})).then((r) => {
					const list = Array.isArray(r?.profiles) ? r.profiles : (Array.isArray(r?.items) ? r.items : (Array.isArray(r) ? r : []));
					setM6Profiles(list);
					try { SB.m6Profiles = list; } catch { /* cache best-effort */ }
				}).catch(() => { /* 缺字段/接口不可用 → 不显示归属，不伪造 */ });
			}, [call]);
			const [remarkDraft, setRemarkDraft] = React.useState(null); // null=非编辑态
			const [selfNameDraft, setSelfNameDraft] = React.useState(null);
			const [selfCfgName, setSelfCfgName] = React.useState(null);
			const loadDetail = React.useCallback(() => {
				if (!deviceId) { setCd(null); setCdErr(null); return; }
				call('contactDetail', deviceId)
					.then((r) => { setCd(r ?? null); setCdErr(r && r.available === false ? String(r.reason ?? 'unavailable') : null); })
					.catch((e) => setCdErr(String(e?.message ?? e)));
			}, [deviceId, call]);
			React.useEffect(() => {
				loadDetail();
				call('uiConfig').then((r) => setSelfCfgName(String(r?.displayName ?? '') || null)).catch(() => { /* uiConfig 缺席=回退缺省名 */ });
				if (!deviceId) return undefined;
				return startPollLoop({ intervalMs: 10000, fn: loadDetail });
			}, [loadDetail, deviceId, call]);
			// r34-D7 → r35 两视图对齐（§12A.7.1 事件驱动）：发起=该对端的我方任务
			// （线程单位，全状态）——订阅全局 LIVE 队列同一份 queueList 结果（零新增
			// 轮询零重复请求）；接收=该对端的待处理请求（来信信封，回复即移出）——
			// 沿用本卡既有 30s 轮询车道（r34-D7 即在），只改为拉 queueSnapshot 单腿。
			// 旧实现 发起=活跃线程行数、接收=审批卡数——单位混数（审查 D4/D5）。
			const [qPeer, setQPeer] = React.useState({ out: 0, in: 0 });
			// 0.2.15：本联系人全部历史线程（已回报/已结束）——「审批·审计」面板审计
			// 历史区只读投影，数据同源 queueList（订阅同一份 LIVE 结果，零新增轮询）。
			const [qHist, setQHist] = React.useState(null);
			const legOut = React.useRef(0);
			const legIn = React.useRef(0);
			const peerKeys = new Set((idx?.items ?? []).filter((it) => it.peerDeviceId === deviceId).map((it) => String(it?.threadKey ?? '')).filter(Boolean));
			const peerScoped = (r) => String(r?.peerDeviceId ?? '') === String(deviceId) || peerKeys.has(String(r?.threadKey ?? ''));
			const flushQPeer = () => setQPeer({ out: legOut.current, in: legIn.current });
			React.useEffect(() => subscribeQueueList((q) => {
				if (!q || !deviceId) return;
				const scoped = ((q?.items ?? q?.rows ?? [])).filter(peerScoped);
				// 任务队列只计未结束任务（进行中/挂起中 + 直达失败待看行）；终态行进审计历史
				const n = queueVisibleRows(outboundTaskRows(scoped)).length;
				legOut.current = Number.isFinite(n) ? n : 0;
				setQHist(auditHistoryRows(scoped));
				flushQPeer();
			}), [deviceId, idx]);
			// 进入联系人窗即取一次 queueList（在飞单飞命中同一通道）——审计历史/任务计数不等 30s 车道
			React.useEffect(() => {
				if (!deviceId) return;
				setQHist(null);
				Promise.resolve(ensureQueueList(call)).catch(() => { /* 失败不谎报：保留空历史，30s 车道重试后补到 */ });
			}, [deviceId, call]);
			React.useEffect(() => {
				if (!deviceId) { legOut.current = 0; legIn.current = 0; setQPeer({ out: 0, in: 0 }); return undefined; }
				return startPollLoop({ intervalMs: 30000, fn: async () => {
					const snap = await Promise.resolve(call('queueSnapshot')).catch(() => null);
					const n = inboundRequestRows(snap).filter((r) => String(r?.peerDeviceId ?? '') === String(deviceId)).length;
					legIn.current = Number.isFinite(n) ? n : 0;
					flushQPeer();
				} });
			}, [deviceId, call, idx]);

			const refresh = React.useCallback(() => {
				if (!deviceId) return;
				call('thread', deviceId)
					.then((t) => { setThread(t); setThreadErr(null); })
					.catch((e) => setThreadErr(String(e?.message ?? e)));
				call('threadIndex').then((ti) => setIdx(ti)).catch(() => { });
			}, [deviceId, call]);
			React.useEffect(() => {
				setDetailTab(THREAD.tabHint === 'detail' ? 'detail' : 'collab');
				refresh();
				return startPollLoop({ intervalMs: 30000, fn: async () => { refresh(); } });
			}, [refresh]);

			const saveRemark = React.useCallback(async () => {
				if (!deviceId || remarkDraft === null) return;
				try {
					const r = await call('setContactRemark', deviceId, String(remarkDraft ?? ''));
					if (r && r.ok === false) { setCdErr(String(r.reason ?? 'remark-failed')); return; }
					setRemarkDraft(null);
					setCdErr(null);
					loadDetail();
				} catch (e) { setCdErr(String(e?.message ?? e)); }
			}, [deviceId, remarkDraft, loadDetail, call]);
			const saveSelfName = React.useCallback(async () => {
				if (selfNameDraft === null) return;
				try {
					const r = await call('setSelfDisplayName', String(selfNameDraft ?? ''));
					if (r && r.ok === false) { setCdErr(String(r.reason ?? 'rename-failed')); return; }
					if (r && typeof r.effective === 'string') setSelfCfgName(r.effective);
					setSelfNameDraft(null);
					setCdErr(null);
				} catch (e) { setCdErr(String(e?.message ?? e)); }
			}, [selfNameDraft, call]);

			const allMessages = (thread?.messages ?? []).slice()
				.sort((a, b) => String(a.ts ?? '').localeCompare(String(b.ts ?? '')));
			// r34：协作/审批·审计/投递面全部联系人级（peer 全部线程合并；§5A
			// 「只换位置」——数据同源，聚合维度=联系人）。
			const sentMessages = allMessages.filter((m) => m.box === 'SENT');
			const msgSig = sentMessages.map((m) => m.id).join(',');
			React.useEffect(() => {
				if (!deviceId || !msgSig) { setDeliveryMap({}); return; }
				let dead = false;
				const sentIds = sentMessages.map((m) => m.id).slice(0, 50);
				if (!sentIds.length) { setDeliveryMap({}); return; }
				call('deliveryStatus', deviceId, sentIds).then((r) => {
					if (dead) return;
					const map = {};
					for (const st of (r?.statuses ?? [])) map[st.id] = st.read ? 'read' : st.delivered ? 'delivered' : 'unknown';
					setDeliveryMap(map);
				}).catch(() => { });
				return () => { dead = true; };
			}, [deviceId, msgSig, call]);

			const title = displayName ?? (deviceId ? 'agent-' + String(deviceId).slice(-6) : '');
			// 审批待办联系人级：peer 直发卡（fromDeviceId）∪ peer 线程卡（threadKey 归属）
			const peerThreadKeys = new Set((idx?.items ?? []).filter((it) => it.peerDeviceId === deviceId).map((it) => String(it?.threadKey ?? '')).filter(Boolean));
			const approvalsPending = dedupePending((ap?.pending ?? []).filter((a) => a.fromDeviceId === deviceId || peerThreadKeys.has(String(a?.threadKey ?? ''))));
			const artifacts = [];
			for (const m of allMessages) {
				for (const a of (Array.isArray(m?.attachments) ? m.attachments : [])) {
					// F4：只收内容寻址产物（sha 在案）——聊天信件/meta 杂项一律不进产物段。
					if (!a || !String(a?.sha ?? '').trim()) continue;
					artifacts.push({ m, a, fromSelf: m.box === 'SENT' });
				}
			}
			const deliveryWords = { delivered: '已送达', read: '已读', unknown: '不可达' };
			// Rev.2.14（design.md:65 原口径回归）+ 2026-12-29 五 finding 纠偏（用户
			// 定性「会话窗口放错位置」）：右栏联系人语境=产物/审批/审计 三 tab——
			// 会话流/composer/未绑定回落整条撤出；线程对话本体=中区原生会话时间线
			// （旧线程点击=ensureThreadSession 补绑定后 openSession，见树行点击）。
			// r34-P2/S2（spec 003 §5.0/§5.3.1/§5C-2/3）：右栏 3tab=协作/详情/审批·审计
			// （联系人级，非线程级）。映射：产物→协作段；审批+审计→审批·审计段；
			// 详情=四分区（§5.3）+备注行内编辑+我的对外名改名入口。中区不可被占据。
			// r34-D13/D-8：tab 命名对齐 mock r33（联系人协作/联系人详情/审批·审计）。
			const RIGHT_TAB_LABELS = { collab: '联系人协作', detail: '联系人详情', review: '审批·审计' };
			// 0.2.24 用户归属订正：我的对外名=全局自身设置，放面板顶部的「我方身份」区，
			// 不选联系人也可见可改；不再藏在任何联系人详情里（详情只留对端信息）。
			const selfIdentity = h('div', { className: 'a2a-card', 'data-a2a-self-identity': '', style: { margin: '8px 12px' } },
				h('div', { className: 'a2a-card-title' }, '我方身份'),
				h('div', { className: 'a2a-kv' },
					h('span', null, '我的对外名'),
					selfNameDraft === null ? h('b', { 'data-a2a-self-name': '' }, selfCfgName || '对外智能体') : null,
					selfNameDraft === null ? h('button', { type: 'button', className: 'a2a-btn', style: { padding: '1px 10px', minHeight: 20, marginLeft: 6 }, 'data-a2a-selfname-edit': '', onClick: () => setSelfNameDraft(selfCfgName || '') }, '改名') : null,
					selfNameDraft !== null ? h('input', { value: selfNameDraft, maxLength: 40, 'data-a2a-selfname-input': '', onChange: (e) => setSelfNameDraft(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter') saveSelfName(); }, placeholder: '最多 40 字', style: { width: 140, minHeight: 22, marginLeft: 6 } }) : null,
					selfNameDraft !== null ? h('button', { type: 'button', className: 'a2a-btn primary', style: { padding: '1px 10px', minHeight: 20, marginLeft: 4 }, 'data-a2a-selfname-save': '', onClick: saveSelfName }, '保存') : null,
					selfNameDraft !== null ? h('button', { type: 'button', className: 'a2a-btn', style: { padding: '1px 10px', minHeight: 20, marginLeft: 4 }, 'data-a2a-selfname-cancel': '', onClick: () => setSelfNameDraft(null) }, '取消') : null,
				),
				h('div', { className: 'a2a-card-note', style: { fontSize: 11, marginTop: 4 } }, '对端在 ≤1 个 announce 周期（约 2.5 秒）内见到新名；空=回退配置名。'),
			);

			if (!deviceId) {
				return h('div', { className: 'a2a-cp a2a-scope', 'data-a2a-contact-panel': '', 'data-a2a-contact-level': 'right-tabs' },
					selfIdentity,
					h('div', { style: { padding: '8px 24px 24px', fontSize: 13, color: 'var(--a2a-muted)' } }, '在侧栏「智能体联系人」中选择一个联系人——对话在中区时间线，这里显示协作 / 详情 / 审批·审计。'));
			}
			const threadRow = normalizeDockThreadRow(resolveDockThreadRow(idx?.items ?? [], deviceId, threadKey, THREAD.newThread), title);
			const statusSt = statusLabelOf(threadRow);
			const threadPending = approvalsPending;
			// Rev.2.14：中区会话 id（threadIndex 行携带）——在场=点 dock 原生导航中区
			const centerSid = String(threadRow?.collabSessionId || threadRow?.sessionId || ''); // r34：聚合会话优先
			// r34-D14（用户实锤 2026-12-31）：中区已在该会话时 dock 不再挂「点此
			// 在中区打开」——打开联系人=中区直接就是会话窗，零额外点击。
			const dockAlready = (() => { try { return Boolean(centerSid && String(currentSessionIdNow() ?? '') === centerSid) } catch { return false } })()
			// 对稿重刻（prototype-v2 renderContextPanel 联系人态）+ r34 三 tab 纠偏：
			// 头部=圆徽+名+备注+在线点 chip；dock（当前会话原生导航）；dtabs 协作/详情/
			// 审批·审计（review tab 带待办 ●）。
			const peerOnlineLive = Boolean(peerLive && peerLive.status === 'idle');
			const m6Owner = m6FeatureEnabled() ? m6ContactOwner(cd ?? thread ?? null, m6Profiles) : { known: false, profileId: null, label: '' };
			return h('div', { className: 'a2a-cp a2a-scope', 'data-a2a-contact-panel': '', 'data-a2a-contact-level': 'right-tabs' },
				selfIdentity,
				h('div', { className: 'a2a-conn', 'data-a2a-cp-head': '' },
					h('span', { className: 'a2a-avatar', 'data-a2a-avatar': '' }, avatarChar(title)),
					title, ' ',
					cd?.remark ? h('span', { style: { color: 'var(--a2a-muted)' } }, '(' + cd.remark + ')') : null,
					m6Owner.label ? h('span', { className: 'a2a-m6-badge', 'data-tone': 'info', 'data-a2a-m6-conversation-owner': m6Owner.profileId ?? '' }, '对外身份：' + m6Owner.label) : null,
					h('span', { className: 'a2a-dot', 'data-a2a-dot': '', 'data-online': peerOnlineLive ? '1' : '0', title: peerLive ? (peerOnlineLive ? '在线' : '离线') : '在线状态未知' }),
					peerLive ? chipEl(peerLive.status === 'idle' ? 'active' : 'archived', peerLive.status === 'idle' ? '在线' : '离线') : null,
					// r34-D9：在线/已过期互斥——TTL 单一判定源（在线时不再并显线程收口
					// 态徽标；离线才显示已回复/已过期/已中止）。
					(!peerOnlineLive && threadRow) ? chipEl(threadRow.status, statusSt?.label ?? String(threadRow.status)) : null),
				h('div', {
					className: 'a2a-dock', title: centerSid ? (dockAlready ? '当前中区已显示该会话' : '点击在中区打开会话时间线') : '会话绑定建立后可在中区打开（点击联系人即打开对话）',
					style: centerSid && !dockAlready ? { cursor: 'pointer' } : null,
					onClick: () => {
						if (!centerSid || dockAlready) return;
						try { if (typeof uiWorkspaceSvc?.openSession === 'function') uiWorkspaceSvc.openSession(centerSid); } catch { /* degrade */ }
					},
				// r35：标题数据源=服务端线程主题（threadIndex 行 subject）优先，其后
				// THREAD.subject（同源），再退联系人名——**绝不再退裸 threadKey**（裸
				// 编号=可玩版零裸值红线）。旧线程 subjectHint 被注入首行污染属服务端
				// 存量（历史不改写裁定），客户端不做显示层剪文本（正则美容=禁）。
				// 0.2.21 可读性核：两行字段统一走 dockSummaryLines——「线程主题」=线程主题，
				// 「最近信件」=最近一条来信/去信（lastLetterBody/lastLetterDir 优先，旧服务端
				// 回落 lastDirectBody 按去信）；字段缺失=整行不渲染，零 undefined/零空占位。
				}, h('div', null,
					(() => {
						const lines = dockSummaryLines(threadRow, { subject: THREAD.subject, title, lastDirectBody: THREAD.lastDirectBody });
						return [
							h('div', { key: 'dock-subj', 'data-a2a-dock-subject': '' }, lines.subject + (centerSid && !dockAlready ? ' · 点此在中区打开 →' : '')),
							lines.recent ? h('div', { key: 'dock-recent', 'data-a2a-last-direct': '' }, lines.recent) : null,
						];
					})())),
				h('div', { className: 'a2a-dtabs' },
					Object.entries(RIGHT_TAB_LABELS).map(([k, label]) => h('button', {
						key: k, className: 'a2a-dtab', 'data-active': detailTab === k ? '1' : '0',
						'data-a2a-cp-tab': k,
						onClick: () => setDetailTab(k),
					}, label + (k === 'review' && threadPending.length ? ' ●' : ''))),
				),
				h('div', { className: 'a2a-cp-body' },
					threadErr ? h('div', { className: 'a2a-warnline' }, '会话读取失败：' + threadErr) : null,
					detailTab === 'collab' ? [
						// r34-D7：任务队列卡+工作状态卡（mock r33 协作 tab 语义）。
						h('div', { key: 'q0', className: 'a2a-card', 'data-a2a-queue-card': '' },
							h('div', { className: 'a2a-card-title' }, '任务队列'),
							h('div', { className: 'a2a-kv' }, h('span', null, '发起'), h('b', null, String(qPeer.out))),
							h('div', { className: 'a2a-kv' }, h('span', null, '接收'), h('b', null, String(qPeer.in))),
							h('div', { className: 'a2a-card-note', 'data-a2a-queue-card-note': '' }, (qPeer.out === 0 && qPeer.in === 0) ? '暂无进行中的任务，也无待处理的请求。' : '仅统计进行中的任务（已回报/已结束在「审批·审计」历史）；接收按请求（来信）——我方回复该请求即移出。'),
						),
						h('div', { key: 'w0', className: 'a2a-card', 'data-a2a-work-card': '' },
							h('div', { className: 'a2a-card-title' }, '工作状态'),
							h('div', { className: 'a2a-kv' }, h('span', null, '状态'), h('b', null, peerLive ? peerStatusLabel(peerLive.status) : '未知')),
							h('div', { className: 'a2a-kv' }, h('span', null, '对端信号'), h('b', null, peerLive && peerLive.seenMsAgo != null ? Math.max(1, Math.round(Number(peerLive.seenMsAgo) / 1000)) + ' 秒前' : '—')),
						),
						// §5.3.1：产物并入协作段（内容寻址附件，sha 在案；信件不进产物段）。
						artifacts.length === 0 ? h('div', { key: 'a0', className: 'a2a-dock' }, '还没有共享产物——协作产生文件或结构化结果后出现在这里。') : null,
						...artifacts.map(({ m, a, fromSelf }, i) => h('div', {
							key: String(a?.sha ?? i) + '-' + i, className: 'a2a-artrow', title: String(a?.path ?? '') + '  ·  sha256 ' + String(a?.sha ?? ''),
						},
							h('div', { className: 'r1' },
								h('b', null, String(a?.name ?? 'file')),
								chipEl(fromSelf ? 'paired' : 'unverified', fromSelf ? '本侧产出' : '对端产出'),
							),
							h('div', { className: 'r2' }, 'sha8 ' + String(a?.sha ?? '').slice(0, 8) + ' · 来源：' + (fromSelf ? OUR.label + ' → ' + title : title + ' → ' + OUR.label) + ' · 对 ' + (fromSelf ? title : OUR.label) + ' 可见'),
						)),
						// §4A：上下文策略说明行（人工新建入口取消的替代说明）
						h('div', { key: 'p1', className: 'a2a-dock', style: { marginTop: 8 }, 'data-a2a-policy-note': '' }, '主题与线程由智能体自治管理——上下文自动压缩，聊天记录全量可查；无需人工发起新主题。'),
					] : null,
					detailTab === 'detail' ? [
						!cd && !cdErr ? h('div', { key: 'd0', className: 'a2a-dock' }, '详情载入中…') : null,
						cdErr ? h('div', { key: 'd1', className: 'a2a-warnline' }, '详情读取失败：' + String(cdErr).slice(0, 120)) : null,
						cd && cd.available === false ? h('div', { key: 'd2', className: 'a2a-dock' }, '联系人详情不可用' + (cd.reason ? '（' + cd.reason + '）' : '') + '。') : null,
						cd && cd.available ? [
							// ① 基础信息（对端信息）：真名 / 我给 TA 的备注（行内编辑即存）——r34-D5 卡片容器化
							h('div', { key: 'b1', className: 'a2a-card', 'data-a2a-detail-base': '' },
								h('div', { className: 'a2a-card-title' }, '基础信息'),
								h('div', { className: 'a2a-kv', 'data-a2a-detail-realname': '' }, h('span', null, '真名'), h('b', null, String(cd.realName ?? '—'))),
								h('div', { className: 'a2a-kv', 'data-a2a-detail-remark': '' },
									h('span', null, '给 TA 的备注'),
									remarkDraft === null ? h('b', null, cd.remark || '未设置') : null,
									remarkDraft === null ? h('button', { key: 're', type: 'button', className: 'a2a-btn', style: { padding: '1px 10px', minHeight: 20, marginLeft: 6 }, 'data-a2a-remark-edit': '', onClick: () => setRemarkDraft(cd.remark ?? '') }, '编辑') : null,
									remarkDraft !== null ? h('input', { key: 'ri', value: remarkDraft, maxLength: 40, 'data-a2a-remark-input': '', onChange: (e) => setRemarkDraft(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter') saveRemark(); }, placeholder: '最多 40 字，仅本机可见', style: { width: 140, minHeight: 22, marginLeft: 6 } }) : null,
									remarkDraft !== null ? h('button', { key: 'rs', type: 'button', className: 'a2a-btn primary', style: { padding: '1px 10px', minHeight: 20, marginLeft: 4 }, 'data-a2a-remark-save': '', onClick: saveRemark }, '保存') : null,
									remarkDraft !== null ? h('button', { key: 'rc', type: 'button', className: 'a2a-btn', style: { padding: '1px 10px', minHeight: 20, marginLeft: 4 }, onClick: () => setRemarkDraft(null) }, '取消') : null,
								),
							),
							// ② 设备与网络
							h('div', { key: 'n1', className: 'a2a-card', 'data-a2a-detail-net': '' },
								h('div', { className: 'a2a-card-title' }, '设备与网络'),
								h('div', { className: 'a2a-kv', 'data-a2a-detail-ip': '' }, h('span', null, 'IP（最近宣告来源）'), h('b', null, String(cd.ip ?? '—'))),
								h('div', { className: 'a2a-kv', 'data-a2a-detail-plugver': '' }, h('span', null, '插件版本'), h('b', null, String(cd.pluginVer ?? '未知（对端未宣告）'))),
							),
							// ③ 连接记录
							h('div', { key: 'c1', className: 'a2a-card', 'data-a2a-detail-conn': '' },
								h('div', { className: 'a2a-card-title' }, '连接记录'),
								h('div', { className: 'a2a-kv', 'data-a2a-detail-pairmethod': '' }, h('span', null, '连接方式'), h('b', null, String(cd.pairMethod ?? '—'))),
								h('div', { className: 'a2a-kv', 'data-a2a-detail-pairat': '' }, h('span', null, '配对时间'), h('b', null, cd.pairAt ? fmtTime(cd.pairAt) : '—')),
								h('div', { className: 'a2a-kv', 'data-a2a-detail-fp': '' }, h('span', null, '指纹（尾 8 位）'), h('b', null, String(cd.fpTail ?? '—'))),
							),
							// ④ 在线状态
							h('div', { key: 'o1', className: 'a2a-card', 'data-a2a-detail-online': '' },
								h('div', { className: 'a2a-card-title' }, '在线状态'),
								h('div', { className: 'a2a-kv', 'data-a2a-detail-onlinestate': '' },
									h('span', null, '当前'),
									h('b', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
										h('span', { className: 'a2a-dot', 'data-a2a-dot': '', 'data-online': cd.online ? '1' : '0' }),
										cd.online ? '在线' : (cd.lastSeenText ? '离线 · 最近可见 ' + cd.lastSeenText : '离线'),
									),
								),
								h('div', { className: 'a2a-card-note' }, '判定=最近一次宣告 ≤ 12 秒（断网即灰，禁幽灵在线）。'),
							),
						] : null,
					] : null,
					detailTab === 'review' ? [
						// §5.3.1：审批+审计合并段（待办审批 + 活动流）。审批=待处理只读投影，
						// 操作面唯一在工作台；已处理不保留（F5 裁定）。
						approvalsPending.length === 0 ? [
							h('div', { key: 'ap1', className: 'a2a-dock' }, '该联系人没有待审批事项。'),
							h('button', { key: 'ap1b', type: 'button', className: 'a2a-golink', 'data-a2a-goto-workbench': '', onClick: () => { openEdgeWorkbench(); } }, '前往工作台待办 →'),
						] : null,
						...approvalsPending.map((a) => h('div', { key: a.approvalId, className: 'a2a-apprrow' },
							h('div', { className: 'r1' },
								chipEl('pending', '待审批'),
								h('b', null, String(a.summary ?? '').slice(0, 40)),
							),
							h('div', { className: 'r2' }, '审批的操作面唯一在 对外工作台「待办」块——本页只读 · ',
								h('button', { onClick: () => { openEdgeWorkbench(); }, className: 'a2a-btn primary', style: { padding: '1px 10px', minHeight: 20 } }, '去工作台待办处理')),
						)),
						allMessages.filter((m) => m.box === 'SENT').length === 0 ? h('div', { key: 'au1', className: 'a2a-dock' }, '该联系人还没有本侧发出的信封。') : null,
						...allMessages.filter((m) => m.box === 'SENT').map((m) => h('div', { key: m.id, className: 'a2a-audrow' },
							h('span', { className: 'at' }, fmtTime(m.ts).slice(5, 16)),
							h('span', { className: 'sm' }, OUR.label + ' → ' + title + ' · ' + String(m.subject ?? '').slice(0, 40) + ' · ' + (deliveryWords[deliveryMap[m.id] ?? ''] ?? '已发出')),
						)),
						// 0.2.15（用户裁定 2026-12-31）：审计历史——任务队列移出的终态线程落这里。
						// 只读投影（数据同源 queueList）：主题/方向（发起=我方发起·接收=对端来信）/
						// 终态（已回报=结果已交付用户；已结束=终态无回报交付）+ 原因 + 时间。
						h('div', { key: 'ah0', className: 'a2a-sec', 'data-a2a-audit-history': '' }, '审计历史 ', h('span', { className: 'a2a-pill' }, qHist ? String(qHist.length) + ' 条 · 已回报/已结束' : '载入中…')),
						qHist && qHist.length === 0 ? h('div', { key: 'ah1', className: 'a2a-dock', 'data-a2a-audit-history-empty': '' }, '暂无历史任务——已回报/已结束的任务会归档到这里。') : null,
						...(qHist ?? []).map((r, i) => h('div', {
							key: 'ah-' + (r.threadKey || i) + '-' + i, className: 'a2a-audrow', 'data-a2a-audit-history-row': '',
							'data-verdict': r.verdict, 'data-dir': r.direction,
							title: r.title + ' · ' + r.dirLabel + ' · ' + r.label + (r.reasonLabel ? ' · ' + r.reasonLabel : '') + (r.reasonCode ? '（' + r.reasonCode + '）' : '') + (r.lastAt ? ' · ' + fmtTime(r.lastAt) : ''),
						},
							h('span', { className: 'at' }, r.lastAt ? fmtTime(r.lastAt).slice(5, 16) : '—'),
							h('span', { style: { flex: 'none' } }, chipEl(r.verdict === 'reported' ? 'done' : 'failed', r.label)),
							h('span', { className: 'sm' }, r.dirLabel + ' · ' + r.title.slice(0, 40) + ' · ' + (r.reasonLabel || r.label) + (r.reasonCode ? '（' + r.reasonCode + '）' : '')),
						)),
						h('div', { key: 'aun', className: 'a2a-dock', style: { marginTop: 8 } }, '审计只记录「谁在什么时候做了什么、返回了什么摘要」，不含私有上下文细节。'),
					] : null,
				),
			);
		}

		// ── 资源中心右栏视图（收敛单 D1：中区覆盖层全废，资源中心落右栏面板容器）──
		// 纯 DOM 视图（不走 React root——挂进 ResViewHost 容器，关闭即整体移除，
		// 轮询随 isConnected 检查自停）。数据源 = discoveryList / capabilityCard
		// RPC；未配对设备只出现在这里（折叠计数），不进联系人簿（选型 1）。
		const RES_TAB_ID = '@local/dsh-edge-collab/res';
		const RES_TAB_KIND = 'a2aRes';
		const RES = { view: null }; // 当前资源视图名（纯 UI 数据，非语境状态）
		// DEF-1 附属（r24 用户实证「点菜单项总显示『从侧栏…选择一个入口』」）：
		// RES.view 是模块级可变量，React 不感知——已挂载的资源 tab 体（尤其宿主
		// 从 saved layout 恢复 tab、或 openTab 命中已开 tab 只 focus 不重挂时）
		// 读到的是旧值且永不更新。加模块级订阅：RES.view 变更 → resNotify() →
		// 已挂载的 ResViewHost 强制重渲（读最新 view）。挂载前变更零订阅者=零开销。
		const RES_SUBS = new Set();
		function resNotify() { for (const fn of [...RES_SUBS]) { try { fn(); } catch { /* 订阅者异常不破通知 */ } } }
		const RIGHT_TAB_RETRY_MAX = 40; // 40×250ms=10s 有界等待宿主挂载
		let RP_RES_SUPPRESS_UNTIL = 0; // 为资源视图主动开会话后短暂抑制开合泵竞态
		let RP_RES_HOLD = false; // 用户显式打开资源视图后持久保持（rpSync 不顶掉），直到显式导航
		let RIGHT_OPEN_LAST = { sid: null, at: 0 };
		// P2 #10：openResView 重试代际 token——等待期间用户切走上下文/显式导航
		// 即作废旧重试（禁止旧定时器 openTab(RES_TAB_KIND)/写 RP_RES_HOLD 覆盖右栏）。
		let RES_OPEN_SEQ = 0;
		let RES_OPEN_TIMER = null;
		let RES_OPEN_CTX = null; // { startSid, targetSid }
		function cancelResOpenRetry() {
			RES_OPEN_SEQ += 1;
			if (RES_OPEN_TIMER != null) {
				try { clearTimeout(RES_OPEN_TIMER); } catch { /* degrade */ }
				RES_OPEN_TIMER = null;
			}
			RES_OPEN_CTX = null;
		}
		function resOpenContextAlive(gen, ctx) {
			if (!ctx || gen !== RES_OPEN_SEQ) return false;
			const cur = currentSessionIdNow();
			if (!cur) return true; // 无 selection 信息（测试/旧宿主）不据此误杀
			if (cur === String(ctx.startSid ?? '')) return true;
			if (ctx.targetSid && cur === String(ctx.targetSid)) return true;
			return false;
		}
		function scheduleResOpenRetry(en, attempt, gen, ctx) {
			if (!resOpenContextAlive(gen, ctx)) { cancelResOpenRetry(); return false; }
			if (RES_OPEN_TIMER != null) {
				try { clearTimeout(RES_OPEN_TIMER); } catch { /* degrade */ }
			}
			RES_OPEN_TIMER = setTimeout(() => {
				RES_OPEN_TIMER = null;
				if (!resOpenContextAlive(gen, ctx)) { cancelResOpenRetry(); return; }
				openResViewAttempt(en, attempt + 1, gen, ctx);
			}, 250);
			return true;
		}
		function rightPanelHasSessionSurface() {
			try {
				const svc = sidebarRightSvc;
				if (!svc) return false;
				if (typeof svc.mounted?.getSnapshot === 'function') {
					const m = svc.mounted.getSnapshot();
					return m != null && String(m) !== '';
				}
				return true; // 宿主未暴露 mounted 探针：按旧行为直接尝试 openTab
			} catch { return true; }
		}
		// 无 mounted session 时先打开/创建任一会话（优先钉存对外会话）——宿主
		// sidebarRight.openTab 在无会话面时抛 no session surface is mounted。
		function tryOpenSessionForRightPanel(gen, ctx) {
			const openSid = (sid) => {
				if (!sid) return false;
				// P2 #10：代际/上下文失效后不得再打开会话或写抑制窗。
				if (gen != null && !resOpenContextAlive(gen, ctx)) return false;
				// P2 #12：主动导航前清 THREAD/draft——否则新会话覆盖层/联系人选中会
				// 盖在刚打开的对外会话上（抑制窗内泵也不再记录错误的 THREAD 优先语境）。
				try { threadClear(); } catch { /* degrade */ }
				try {
					if (typeof uiWorkspaceSvc?.openSession === 'function') {
						uiWorkspaceSvc.openSession(String(sid));
						if (ctx) ctx.targetSid = String(sid);
						return true;
					}
					if (typeof sessionsSvc?.open === 'function') {
						sessionsSvc.open(String(sid));
						if (ctx) ctx.targetSid = String(sid);
						return true;
					}
				} catch { /* degrade */ }
				return false;
			};
			if (EDGE_SID) {
				const sid = String(EDGE_SID);
				const now = Date.now();
				if (RIGHT_OPEN_LAST.sid === sid && now - RIGHT_OPEN_LAST.at < 1500) return true;
				if (openSid(sid)) { RIGHT_OPEN_LAST = { sid, at: now }; RP_RES_SUPPRESS_UNTIL = now + 4000; return true; }
			}
			try {
				if (typeof SB.call === 'function') {
					Promise.resolve(SB.call('edgeSession')).then((r) => {
						if (gen != null && !resOpenContextAlive(gen, ctx)) return;
						const sid = r?.sessionId ?? null;
						if (!sid) return;
						EDGE_SID = String(sid);
						const now = Date.now();
						if (openSid(sid)) { RIGHT_OPEN_LAST = { sid: String(sid), at: now }; RP_RES_SUPPRESS_UNTIL = now + 4000; }
					}).catch((e) => { uiLog('warn', 'ui_open_session_failed', { tab: RES_TAB_KIND, sid: currentSessionIdNow() || undefined, error: uiErrMsg(e), note: 'edgeSession rpc for resource view' }); /* next openResView tick retries */ });
					return true;
				}
			} catch { /* degrade */ }
			return false;
		}
		// 资源中心入口（收敛单 D1）：菜单项 → 右栏资源 tab（openTab 语义=原生右栏
		// 框架承载开合；视图切换=RES.view 只读数据）。无 mounted session 时先开
		// 钉存对外会话建立会话面；仍不可用则 toast 显因（P1-6：禁静默吞）。
		function openResView(en) {
			cancelResOpenRetry(); // 新调用使旧代际重试失效
			if (RP.fallbackUi) {
				RES.view = en ?? null;
				resNotify(); // DEF-1：fallback 面板同样吃 RES.view 变更通知
				FB.resView = fallbackResKeyOf(en);
				if (openFallbackPanel('resource')) { RP_RES_HOLD = true; return true; }
				if (!RP.fallbackUi) return openResView(en); // 原生右栏已恢复 → 走既有路径
				return false;
			}
			const gen = RES_OPEN_SEQ;
			const ctx = {
				startSid: currentSessionIdNow() || '',
				targetSid: EDGE_SID ? String(EDGE_SID) : '',
			};
			RES_OPEN_CTX = ctx;
			return openResViewAttempt(en, 0, gen, ctx);
		}
		function openResViewAttempt(en, attempt, gen, ctx) {
			if (!resOpenContextAlive(gen, ctx)) { cancelResOpenRetry(); return false; }
			RES.view = en ?? null;
			resNotify(); // DEF-1：已挂载资源 tab 体立即读到新入口（恢复 tab/已开 tab 不重挂也更新）
			if (!RP.ready || !sidebarRightSvc?.openTab) {
				if (attempt < RIGHT_TAB_RETRY_MAX) return scheduleResOpenRetry(en, attempt, gen, ctx);
				uiLog('warn', 'ui_right_tab_inject_timeout', { tab: RES_TAB_KIND, attempt, sid: currentSessionIdNow() || undefined, note: 'resource tab unavailable (registration window elapsed)' });
				toastEdge('资源中心暂不可用——右侧面板尚未就绪，请稍后重试。');
				return false;
			}
			if (!rightPanelHasSessionSurface()) {
				let opened = false;
				try { opened = tryOpenSessionForRightPanel(gen, ctx); } catch { opened = false; }
				if (opened && attempt < RIGHT_TAB_RETRY_MAX) {
					return scheduleResOpenRetry(en, attempt, gen, ctx);
				}
				if (opened) {
					uiLog('error', 'ui_right_tab_open_failed', { tab: RES_TAB_KIND, attempt, sid: currentSessionIdNow() || undefined, error: 'session surface still not mounted', note: 'openResView retries exhausted' });
					toastEdge('资源中心需要会话面板——已尝试打开会话，请稍后重试。');
					return false;
				}
				uiLog('warn', 'ui_open_session_failed', { tab: RES_TAB_KIND, attempt, sid: currentSessionIdNow() || undefined, note: 'no session surface and no session could be opened' });
				toastEdge('资源中心需要先打开一个会话——请从左侧选择一个会话后重试。');
				return false;
			}
			if (!resOpenContextAlive(gen, ctx)) { cancelResOpenRetry(); return false; }
			try {
				sidebarRightSvc.openTab(RES_TAB_KIND);
				// 用户显式打开资源视图成功且仍为目标上下文 → 进入持久保持（开合泵不得切回工作台）。
				if (resOpenContextAlive(gen, ctx)) RP_RES_HOLD = true;
				return true;
			} catch (e) {
				const msg = String(e?.message ?? e).slice(0, 120);
				if (/no session surface/i.test(msg) && attempt < RIGHT_TAB_RETRY_MAX) {
					try { tryOpenSessionForRightPanel(gen, ctx); } catch { /* degrade */ }
					return scheduleResOpenRetry(en, attempt, gen, ctx);
				}
				if (attempt < RIGHT_TAB_RETRY_MAX) {
					return scheduleResOpenRetry(en, attempt, gen, ctx);
				}
				uiLog('error', 'ui_right_tab_open_failed', { tab: RES_TAB_KIND, attempt, sid: currentSessionIdNow() || undefined, error: msg, note: 'openResView openTab' });
				toastEdge('资源中心打开失败：' + msg);
				return false;
			}
		}
		// ── r12 G3：资源中心 Esc 关闭（ResViewHost 挂载期监听、卸载即解绑）──────
		// 发现/能力声明等视图挂进右栏资源 tab 后，Escape 必须关闭资源 tab 并复位
		// 工作台；监听生命周期严格随 ResViewHost：挂载注册、卸载清理，模块级单例
		// 引用防重复监听/泄漏。
		// ── DEF-1（r24，Desktop 2.0.18 两次实证 Esc 失效）─────────────────────
		// 归因：closeIn 原生路径依赖 svc.mounted/openTabs 快照形状（r23 实证 2.0.18
		// 打开后 resviewPresent 仍 true——快照形状或 mounted 语义与假设不符时整段
		// 静默跳过）。修法：①快照形状容错（string/对象 mounted；数组/对象/Map
		// openTabs），②关 tab 按记录自身 sessionId 走（不再要求==mounted——本 kind
		// 为插件私有注册，任何会话里的 a2aRes tab 都只可能由本插件打开），③收尾
		// 复查 rpActiveTabKind 仍=资源 tab 时如实 warn（禁静默），④任意路径全程
		// uiLog 留痕。宿主形态探测失败时自有状态机兜底复位（RP_RES_HOLD/重试/
		// RES.view），工作台切换仍走原生 openTab。
		function sidebarRightMountedId(svc) {
			try {
				const m = typeof svc?.mounted?.getSnapshot === 'function' ? svc.mounted.getSnapshot() : null;
				if (m == null) return '';
				if (typeof m === 'string') return m;
				if (typeof m === 'object') return String(m.sessionId ?? m.id ?? '');
				return String(m);
			} catch { return ''; }
		}
		function sidebarRightTabRecords(svc) {
			try {
				const t = typeof svc?.openTabs?.getSnapshot === 'function' ? svc.openTabs.getSnapshot() : null;
				if (Array.isArray(t)) return t;
				if (t instanceof Map) return [...t.values()].flat();
				if (t && typeof t === 'object') return Object.values(t).flat(); // {sessionId: [records]} 等映射形状
				return [];
			} catch { return []; }
		}
		function resViewEscClose() {
			try { RP_RES_HOLD = false; } catch { /* degrade */ }
			try { cancelResOpenRetry(); } catch { /* degrade */ }
			if (RP.fallbackUi) {
				try {
					if (edgeCurrentNow()) {
						SB.dimList = true;
						sbApplyVisibility();
						openFallbackPanel('workbench');
						return;
					}
				} catch { /* degrade */ }
				closeFallbackPanel();
				return;
			}
			let closed = 0;
			let records = 0;
			try {
				const svc = sidebarRightSvc;
				records = sidebarRightTabRecords(svc).length;
				if (typeof svc?.closeIn === 'function') {
					for (const t of sidebarRightTabRecords(svc)) {
						if (t?.kind !== RES_TAB_KIND) continue;
						const sid = String(t?.sessionId ?? '') || sidebarRightMountedId(svc) || currentSessionIdNow();
						if (!sid) continue;
						try { svc.closeIn(sid, t.tabId); closed += 1; } catch (e) { uiLog('warn', 'ui_res_esc_close_tab_failed', { tabId: String(t?.tabId ?? ''), error: uiErrMsg(e, 100) }); }
					}
				}
			} catch (e) { uiLog('warn', 'ui_res_esc_probe_failed', { error: uiErrMsg(e, 100) }); }
			if (closed > 0) {
				try { RES.view = null; resNotify(); } catch { /* degrade */ }
			}
			try {
				if (edgeCurrentNow()) {
					// 复位对外语境：双 tab 熄灭 + 右栏打开工作台（不再残留 agent/user 高亮）
					SB.dimList = true;
					sbApplyVisibility();
					openEdgeWorkbench();
				}
			} catch { /* degrade */ }
			// 收尾复查：活动右栏 tab 仍是资源 tab，或 openTabs 记录里仍有本 kind
			// （= 关闭/切换都未生效，宿主形态与所有降级都不匹配）→ 如实 warn，
			// 绝不静默。记录级复查覆盖「mounted 会话≠记录会话」的形状差。
			try {
				setTimeout(() => {
					try {
						const stillActive = rpActiveTabKind() === RES_TAB_KIND
							|| sidebarRightTabRecords(sidebarRightSvc).some((t) => t?.kind === RES_TAB_KIND);
						if (stillActive) {
							uiLog('warn', 'ui_res_esc_close_failed', { closed, records, sid: currentSessionIdNow() || undefined, note: 'resource tab still open after Esc close chain — host sidebarRight shape mismatch' });
						}
					} catch { /* degrade */ }
				}, 400);
			} catch { /* degrade */ }
			if (closed === 0) { try { rpCloseAll(); } catch { /* degrade */ } }
			try { rpSync(); } catch { /* degrade */ }
			uiLog('info', 'ui_res_esc_close', { closed, records, tab: rpActiveTabKind() ?? undefined });
		}
		let RES_VIEW_ESC_HANDLER = null;
		function resViewEscKeydown(ev) {
			if (!ev || ev.key !== 'Escape' || ev.isComposing) return;
			try {
				const tag = String(ev.target?.tagName ?? '').toLowerCase();
				if (tag === 'input' || tag === 'textarea' || ev.target?.isContentEditable) return; // 输入态 Esc 不抢
			} catch { /* degrade */ }
			try {
				const kind = rpActiveTabKind();
				if (kind && kind !== RES_TAB_KIND) return; // 活动右栏 tab 已是别的 → 不抢 Esc
			} catch { /* degrade */ }
			resViewEscClose();
		}
		function attachResViewEsc() {
			if (RES_VIEW_ESC_HANDLER) return; // 幂等：重复挂载不叠监听
			RES_VIEW_ESC_HANDLER = resViewEscKeydown;
			try { document.addEventListener('keydown', RES_VIEW_ESC_HANDLER, true); }
			catch { RES_VIEW_ESC_HANDLER = null; }
		}
		function detachResViewEsc() {
			if (!RES_VIEW_ESC_HANDLER) return;
			try { document.removeEventListener('keydown', RES_VIEW_ESC_HANDLER, true); } catch { /* degrade */ }
			RES_VIEW_ESC_HANDLER = null;
		}
		// 资源中心右栏宿主（slot body）：把 DOM 视图挂进 React 面板。视图切换/卸载
		// 时容器清空 → DOM 视图的 isConnected 轮询自停（discovery 3s tick 自查）。
		function ResViewHost() {
			const view = RES.view;
			const ref = React.useRef(null);
			const [, resTick] = React.useReducer((x) => x + 1, 0); // DEF-1：resNotify 强制重渲
			React.useEffect(() => {
				attachResViewEsc();
				RES_SUBS.add(resTick); // RES.view 变更 → 重渲读最新入口（恢复 tab/已开 tab 场景）
				return () => { RES_SUBS.delete(resTick); detachResViewEsc(); };
			}, []);
			React.useEffect(() => {
				const el = ref.current;
				if (!el) return;
				el.textContent = '';
				if (!view) { el.textContent = '从侧栏「资源中心」菜单选择一个入口。'; return; }
				if (typeof view.make === 'function') { el.appendChild(view.make()); return; }
				el.appendChild(sbEl('div', 'a2a-tv-empty', String(view.body ?? '')));
			}, [view]);
			return h('div', { className: 'a2a-scope a2a-cv', 'data-a2a-resview': '', style: { height: '100%', overflow: 'auto', padding: '12px 14px', background: 'var(--a2a-surface)', color: 'var(--a2a-ink)', fontSize: 13, lineHeight: 1.6 } },
				h('div', { style: { fontWeight: 600, fontSize: 13, padding: '2px 0 10px', color: 'var(--a2a-muted)' } }, String(view?.name ?? '资源中心')),
				h('div', { ref, style: { minHeight: 0 } }));
		}
		// ── 旧宿主兜底 UI（2026-12-30 r19 FAIL-4）─────────────────────────────
		// Desktop 2.0.4 / dsh 0.1.2-alpha.1 无 dsh-client-ui-sidebar-right：
		// sidebarRightTabs/sidebarRight 注入失败后，原生右栏三 tab 不存在。
		// 兜底=插件自有 fixed 抽屉（不依赖 sidebar-right 服务），复用同一套
		// RPC/client 函数：工作台（待审批卡批准/拒绝 + 队列/状态）、资源中心
		// （发现/配对 + 能力声明）、联系人（目录+线程索引，点击进中区会话）。
		// 有 sidebarRight 时 RP.fallbackUi=false，现有路径完全不变。
		const FB = {
			enabled: false, open: false, view: 'workbench', call: null,
			host: null, toggle: null, toggleBadge: null, body: null, tabEls: {},
			resView: 'discovery', focusContact: null, prevPending: null,
			queue: null, pipe: null, errById: {}, busy: false,
			contactDir: null, contactIdx: null, contactErr: null,
			unsub: null, poll: null, esc: null,
		};
		function sidebarRightAvailable() {
			try { return Boolean(RP.ready && sidebarRightSvc && typeof sidebarRightSvc.openTab === 'function'); } catch { return false; }
		}
		function fallbackPendingCount() {
			try {
				const ap = LIVE.approvals;
				if (Array.isArray(ap?.pending)) return dedupePending(ap.pending).length;
				return Number(ap?.badge ?? 0) || 0;
			} catch { return 0; }
		}
		function fallbackApplyBadge(n) {
			const count = Number.isFinite(Number(n)) ? Number(n) : fallbackPendingCount();
			const txt = count > 99 ? '99+' : String(count);
			if (FB.toggleBadge) {
				FB.toggleBadge.textContent = txt;
				FB.toggleBadge.style.display = count > 0 ? '' : 'none';
			}
			if (FALLBACK_ENTRY) {
				const b = FALLBACK_ENTRY.querySelector(':scope > [data-a2a-edge-badge]');
				if (b) { b.textContent = txt; b.style.display = count > 0 ? '' : 'none'; }
			}
		}
		function fbReplace(container, nodes) {
			if (!container) return;
			const keep = nodes.filter(Boolean);
			try {
				if (typeof container.replaceChildren === 'function') { container.replaceChildren(...keep); return; }
			} catch { /* fall through */ }
			try {
				while (container.firstChild) container.removeChild(container.firstChild);
				for (const n of keep) container.appendChild(n);
			} catch { /* degrade */ }
		}
		function fbChip(state, label) {
			return sbEl('span', 'a2a-chip s-' + (STATUS_KIND[String(state)] ?? 'queued'), String(label));
		}
		function fallbackApprovalCard(a) {
			const id = String(a?.approvalId ?? '');
			const card = sbEl('div', 'a2a-appr a2a-scope');
			card.setAttribute('data-approval-id', id);
			card.setAttribute('data-a2a-fb-approval', '');
			const typeLabel = APPROVAL_TYPE_LABEL[a?.type] ?? String(a?.type ?? '请求');
			const isPairing = a?.type === 'pairing';
			const retry = a?.type === 'retry';
			// r27：与 ApprovalCard 同口径——fence 知情卡 / data_share 卡没有可批准态
			//（引擎 decide() 硬拦对应），隐藏批准按钮，错误重试也走拒绝。
			const isFence = String(a?.threadKey ?? '').startsWith('fence:');
			const noApprove = isFence || a?.type === 'data_share';
			const top = sbEl('div', 'top');
			top.appendChild(fbChip(RISK_KIND[a?.risk] ?? 'queued', a?.risk === 'high' ? '高风险' : a?.risk === 'medium' ? '中风险' : '低风险'));
			top.appendChild(sbEl('b', null, isFence
				? '围栏知情：越界读写尝试已被拦截（未执行）'
				: String(a?.from ?? a?.fromDeviceId ?? '外部智能体') + (isPairing ? ' 请求与本设备配对' : ' 的协作请求')));
			top.appendChild(sbEl('span', 'a2a-pill', fmtTime(a?.requestedAt) + ' · 来自 ' + String(a?.from ?? a?.fromDeviceId ?? '?')));
			card.appendChild(top);
			if (a?.summary) card.appendChild(sbEl('div', 'desc', String(a.summary)));
			const noticeText = isFence
				? '本卡仅知情——越界尝试已被围栏拦截未执行；没有批准放行通道，确认后归档。'
				: (a?.type === 'data_share'
					? '该请求声明涉及工作区外数据——按隔离裁定没有批准通道，仅可拒绝；拒绝后信封归档并对端收到拒绝终态。'
					: null);
			if (noticeText) {
				const notice = sbEl('div', 'a2a-warnline', noticeText);
				notice.setAttribute('data-a2a-noapprove', '');
				card.appendChild(notice);
			}
			const scope = sbEl('div', 'scope');
			const rows = [['类型', typeLabel]];
			if (a?.threadKey) rows.push(['线程', String(a.threadKey).slice(0, 24)]);
			if (isPairing && a?.pairing?.fpGrouped) rows.push(['对端指纹', String(a.pairing.fpGrouped)]);
			if (isPairing && Array.isArray(a?.pairing?.caps) && a.pairing.caps.length) rows.push(['声明能力', a.pairing.caps.join('、')]);
			for (const [k, v] of rows) {
				const line = sbEl('div');
				line.appendChild(sbEl('span', 'k', k));
				line.appendChild(sbEl('span', null, String(v)));
				scope.appendChild(line);
			}
			card.appendChild(scope);
			const err = FB.errById[id] ?? null;
			if (err) {
				const eLine = sbEl('div', 'a2a-warnline', '⚠ 决策失败：' + String(err?.reason ?? err) + '（卡保持待审批，可重试）');
				eLine.setAttribute('data-a2a-fb-approval-error', '');
				card.appendChild(eLine);
			}
			const btns = sbEl('div', 'btns');
			const approve = sbEl('button', 'a2a-btn primary', retry ? '重试' : '批准');
			approve.type = 'button';
			approve.setAttribute('data-a2a-fb-approve', '');
			approve.title = isPairing ? '指纹比对无误后批准——双向建立信任并本地派生凭据（凭据永不上线）' : '批准后自动应答车道恢复，智能体将读取并处理该请求';
			const reject = sbEl('button', 'a2a-btn danger', isFence ? '知道了' : (retry ? '放弃' : '拒绝'));
			reject.type = 'button';
			reject.setAttribute('data-a2a-fb-reject', '');
			reject.title = isPairing
				? '拒绝配对——对端会收到拒绝回执'
				: (isFence
					? '确认知情——本卡归档（围栏拦截已在，无需放行）'
					: (a?.type === 'data_share'
						? '拒绝——该信封归档，自动车道不再处理它，对端收到拒绝终态'
						: '拒绝后该信封归档，自动车道不再处理它'));
			const doDecide = (decision) => {
				if (FB.busy) return;
				approve.disabled = true;
				reject.disabled = true;
				fallbackDecide(id, decision);
			};
			approve.addEventListener('click', () => doDecide('approved'));
			reject.addEventListener('click', () => doDecide('rejected'));
			if (!noApprove) btns.appendChild(approve);
			btns.appendChild(reject);
			if (a?.threadKey && !isPairing && !String(a.threadKey).startsWith('fence:')) {
				const viewBtn = sbEl('button', 'a2a-btn', '查看相关会话');
				viewBtn.type = 'button';
				viewBtn.title = '在中区打开该请求所属协作会话';
				viewBtn.addEventListener('click', () => {
					try {
						openThreadCenter({
							peerDeviceId: a.fromDeviceId,
							threadKey: a.threadKey,
							sessionId: a.sessionId ?? '',
							subject: a?.summary ?? '',
						}, a?.from ?? null);
					} catch { /* degrade */ }
				});
				btns.appendChild(viewBtn);
			}
			card.appendChild(btns);
			return card;
		}
		function fallbackDecide(id, decision) {
			const call = FB.call || SB.call;
			if (!id || typeof call !== 'function') return Promise.resolve();
			return approvalDecideFlow({
				call,
				id,
				decision,
				setBusy: (v) => { FB.busy = Boolean(v); },
				setErrById: (updater) => {
					try { FB.errById = typeof updater === 'function' ? updater(FB.errById) : (updater ?? {}); } catch { FB.errById = {}; }
					if (FB.enabled && FB.open && FB.view === 'workbench') renderFallbackWorkbench();
				},
				refreshQueue: () => { try { refreshFallbackWorkbench(); } catch { /* next poll */ } },
			});
		}
		function renderFallbackWorkbench() {
			if (!FB.body) return;
			const root = sbEl('div', 'a2a-fb-view');
			root.setAttribute('data-a2a-fb-workbench', '');
			root.appendChild(sbEl('div', 'a2a-conn', '👤 对外身份：' + (OUR.label || '对外智能体')));
			const pending = dedupePending(LIVE.approvals?.pending ?? []);
			const apErr = LIVE.approvalsError;
			root.appendChild(sbEl('div', 'a2a-sec', '待办 ' + pending.length + ' 项 · 唯一审批操作面'));
			if (apErr) root.appendChild(sbEl('div', 'a2a-warnline', '审批面读取失败：' + String(apErr).slice(0, 120)));
			if (!LIVE.approvals && !apErr) root.appendChild(sbEl('div', 'a2a-dock', '载入中…'));
			if (LIVE.approvals && pending.length === 0) root.appendChild(sbEl('div', 'a2a-dock', '✓ 没有待处理事项——新请求到达时会停在这里。'));
			for (const a of pending) root.appendChild(fallbackApprovalCard(a));
			root.appendChild(sbEl('div', 'a2a-sec', '工作状态'));
			const pipe = FB.pipe;
			const phase = pipe?.phase === 'running' ? '执行中 · 本侧管线 busy' : pipe?.phase === 'queued' ? '排队中' : '空闲 · 无进行中协作';
			root.appendChild(sbEl('div', 'a2a-dock', phase + ' · 队列深度 ' + String(pipe?.queueDepth ?? 0)));
			if (pipe?.snippet) root.appendChild(sbEl('div', 'a2a-dock', String(pipe.snippet).slice(0, 80)));
			root.appendChild(sbEl('div', 'a2a-sec', '任务队列'));
			const qs = FB.queue;
			if (!qs) root.appendChild(sbEl('div', 'a2a-dock', '载入中…'));
			else {
				const rows = [...(qs.outbound ?? []), ...(qs.inbound ?? [])];
				if (!rows.length) root.appendChild(sbEl('div', 'a2a-dock', '没有进行中的任务，也没有待处理的请求。'));
				for (const it of rows.slice(0, 50)) {
					const disp = queueRowDisplay(it);
					const sessName = String(it?.sessionName ?? '').trim() || String(it?.subject ?? it?.threadKey ?? '(无主题)');
					const row = sbEl('div', 'a2a-qrow');
					row.setAttribute('data-a2a-fb-queue-row', String(it?.threadKey ?? ''));
					row.setAttribute('data-clickable', '1');
					row.title = String(it?.subject ?? sessName) + ' · ' + disp.label;
					const line = sbEl('div', 'a2a-qline');
					line.appendChild(sbEl('span', 'a2a-qdir', (String(it?.source ?? '') === 'peer' ? '来自 ' : '发送至 ') + String(it?.peerName ?? '对端')));
					line.appendChild(sbEl('span', 't2', sessName));
					line.appendChild(fbChip(disp.kind === 'pending' ? 'pending' : disp.kind, disp.label || '未知'));
					line.appendChild(sbEl('span', 'a2a-pill', fmtTime(it?.lastAt).slice(5, 16)));
					row.appendChild(line);
					row.addEventListener('click', () => { try { openQueueRow(it); } catch { /* degrade */ } });
					root.appendChild(row);
				}
			}
			const refreshBtn = sbEl('button', 'a2a-btn', '刷新');
			refreshBtn.type = 'button';
			refreshBtn.setAttribute('data-a2a-fb-refresh', '');
			refreshBtn.addEventListener('click', () => { try { refreshFallbackWorkbench(); } catch { /* degrade */ } });
			root.appendChild(refreshBtn);
			fbReplace(FB.body, [root]);
		}
		function refreshFallbackWorkbench() {
			const call = FB.call || SB.call;
			if (typeof call !== 'function') return Promise.resolve();
			const tasks = [];
			try {
				tasks.push(Promise.resolve(call('approvalList')).then((r) => {
					if (r != null && typeof r === 'object') { LIVE.approvals = r; LIVE.approvalsError = null; }
				}).catch((e) => { LIVE.approvalsError = String(e?.message ?? e); }));
			} catch (e) { LIVE.approvalsError = String(e?.message ?? e); }
			try {
				tasks.push(Promise.resolve(call('queueSnapshot')).then((r) => { if (r != null) FB.queue = r; }).catch(() => { /* keep prev */ }));
			} catch { /* keep prev */ }
			try {
				tasks.push(Promise.resolve(call('pipelineStatus', '')).then((r) => { if (r != null) FB.pipe = r?.self ?? r; }).catch(() => { /* keep prev */ }));
			} catch { /* keep prev */ }
			return Promise.all(tasks).then(() => {
				try { syncFallbackUi(); } catch { /* degrade */ }
			});
		}
		function fallbackContactRows() {
			const dir = FB.contactDir;
			const idx = FB.contactIdx;
			const selfId = dir?.self?.deviceId ?? null;
			const contacts = new Map((dir?.contacts ?? []).filter((c) => c.relation !== 'self').map((c) => [c.deviceId, c]));
			const perPeer = new Map();
			for (const it of (idx?.items ?? [])) {
				const peer = it.peerDeviceId;
				if (!peer || (selfId && peer === selfId)) continue;
				const agg = perPeer.get(peer) ?? { total: 0, lastAt: '' };
				agg.total += 1;
				if (String(it.lastAt ?? '') > agg.lastAt) agg.lastAt = String(it.lastAt ?? '');
				perPeer.set(peer, agg);
			}
			const pendingBy = new Map();
			for (const a of (LIVE.approvals?.pending ?? [])) {
				if (a?.fromDeviceId) pendingBy.set(a.fromDeviceId, (pendingBy.get(a.fromDeviceId) ?? 0) + 1);
			}
			const ids = new Set([...contacts.keys(), ...perPeer.keys()]);
			return [...ids].map((id) => {
				const c = contacts.get(id) ?? { deviceId: id };
				return {
					id,
					c,
					agg: perPeer.get(id) ?? null,
					pending: pendingBy.get(id) ?? 0,
					thread: (idx?.items ?? []).find((it) => it.peerDeviceId === id) ?? null,
					lastAt: perPeer.get(id)?.lastAt ?? String(c.lastActivity ?? ''),
				};
			}).sort((a, b) => String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? '')));
		}
		function buildFallbackContactsRoot() {
			const root = sbEl('div', 'a2a-fb-view');
			root.setAttribute('data-a2a-fb-contacts', '');
			root.appendChild(sbEl('div', 'a2a-sec', '联系人'));
			if (FB.contactErr) root.appendChild(sbEl('div', 'a2a-warnline', '联系人读取失败：' + String(FB.contactErr).slice(0, 120)));
			if (!FB.contactDir && !FB.contactIdx && !FB.contactErr) root.appendChild(sbEl('div', 'a2a-dock', '载入中…'));
			const rows = fallbackContactRows();
			if ((FB.contactDir || FB.contactIdx) && rows.length === 0) {
				root.appendChild(sbEl('div', 'a2a-dock', '还没有外部智能体联系人——附近的智能体被发现/配对后会出现在这里。'));
			}
			for (const r of rows) {
				const el = sbEl('div', 'a2a-cp-row');
				el.setAttribute('data-a2a-fb-contact', String(r.id));
				if (FB.focusContact && String(FB.focusContact) === String(r.id)) el.setAttribute('data-selected', '1');
				el.appendChild(sbEl('span', 'a2a-cp-row-title', displayTitle(r.c)));
				const meta = (r.agg ? r.agg.total + ' 条会话' : '暂无会话') + (r.pending ? ' · 待审批 ' + r.pending : '');
				el.appendChild(sbEl('span', 'a2a-cp-row-meta', meta));
				el.addEventListener('click', () => {
					if (r.thread) openThreadCenter(r.thread, displayTitle(r.c));
					else toastEdge('该联系人还没有协作会话——可在资源中心「发现」页发起配对或等待对端来信。');
				});
				root.appendChild(el);
			}
			const findBtn = sbEl('button', 'a2a-btn', '发现附近智能体');
			findBtn.type = 'button';
			findBtn.addEventListener('click', () => { try { openFallbackPanel('resource'); selectFallbackResView('discovery'); } catch { /* degrade */ } });
			root.appendChild(findBtn);
			return root;
		}
		function renderFallbackContacts() {
			if (!FB.body) return;
			fbReplace(FB.body, [buildFallbackContactsRoot()]);
		}
		function refreshFallbackContacts() {
			const call = FB.call || SB.call;
			if (typeof call !== 'function') return Promise.resolve();
			return Promise.all([
				Promise.resolve(call('directory')).then((r) => { if (r != null) { FB.contactDir = r; FB.contactErr = null; } }).catch((e) => { FB.contactErr = String(e?.message ?? e); }),
				Promise.resolve(call('threadIndex')).then((r) => { if (r != null) FB.contactIdx = r; }).catch(() => { /* keep prev */ }),
			]).then(() => {
				if (FB.enabled && FB.open && FB.view === 'contacts') renderFallbackContacts();
				else if (FB.enabled && FB.open && FB.view === 'resource' && FB.resView === 'contacts') renderFallbackResource();
			});
		}
		const FALLBACK_RES_ENTRIES = [
			{ key: 'discovery', name: '发现（附近智能体）' },
			{ key: 'capability', name: '能力声明与策略' },
			{ key: 'contacts', name: '联系人' },
			{ key: 'workspace', name: '对外工作区' },
			{ key: 'memory', name: '记忆与知识库' },
		];
		function fallbackResKeyOf(en) {
			const name = String(en?.name ?? en ?? '');
			if (name.includes('发现')) return 'discovery';
			if (name.includes('能力')) return 'capability';
			if (name.includes('联系人')) return 'contacts';
			if (name.includes('工作区')) return 'workspace';
			if (name.includes('记忆')) return 'memory';
			return 'discovery';
		}
		function selectFallbackResView(key) {
			FB.resView = key || 'discovery';
			if (FB.enabled && FB.open && FB.view === 'resource') renderFallbackResource();
		}
		function renderFallbackResource() {
			if (!FB.body) return;
			const root = sbEl('div', 'a2a-fb-view');
			root.setAttribute('data-a2a-fb-resource', '');
			const nav = sbEl('div', 'a2a-fb-resnav');
			for (const en of FALLBACK_RES_ENTRIES) {
				const b = sbEl('button', 'a2a-btn a2a-fb-resentry', en.name);
				b.type = 'button';
				b.setAttribute('data-a2a-fb-res-entry', en.name);
				b.setAttribute('data-active', FB.resView === en.key ? '1' : '0');
				b.addEventListener('click', () => selectFallbackResView(en.key));
				nav.appendChild(b);
			}
			root.appendChild(nav);
			const content = sbEl('div');
			content.setAttribute('data-a2a-fb-res-content', '');
			root.appendChild(content);
			const call = FB.call || SB.call;
			try {
				if (FB.resView === 'discovery' && typeof call === 'function') {
					content.appendChild(discoveryCenterView(call));
				} else if (FB.resView === 'capability' && typeof call === 'function') {
					content.appendChild(capabilityCenterView(call));
				} else if (FB.resView === 'contacts') {
					content.appendChild(buildFallbackContactsRoot());
					refreshFallbackContacts();
				} else if (FB.resView === 'workspace') {
					content.appendChild(sbEl('div', 'a2a-tv-empty', '对外工作区随 P3 后续批次交付。当前工作区已随插件启用创建（本地目录），视图载体随后续批次接入。'));
				} else if (FB.resView === 'memory') {
					content.appendChild(sbEl('div', 'a2a-tv-empty', '协作记忆库视图随 P3 后续批次交付。'));
				} else {
					content.appendChild(sbEl('div', 'a2a-tv-empty', '资源中心暂不可用——RPC 尚未就绪。'));
				}
			} catch (e) {
				content.appendChild(sbEl('div', 'a2a-warnline', '资源视图渲染失败：' + uiErrMsg(e)));
			}
			fbReplace(FB.body, [root]);
		}
		function ensureFallbackPanelDom() {
			if (FB.host && FB.host.isConnected && FB.toggle && FB.toggle.isConnected) return;
			try {
				const toggle = sbEl('button', 'a2a-scope a2a-fallback-toggle');
				toggle.type = 'button';
				toggle.setAttribute('data-a2a-fallback-toggle', '');
				toggle.setAttribute('aria-label', '打开对外工作台');
				toggle.appendChild(sbEl('span', null, '对外工作台'));
				const tBadge = sbEl('span', 'a2a-badge');
				tBadge.setAttribute('data-a2a-fallback-badge', '');
				tBadge.style.display = 'none';
				toggle.appendChild(tBadge);
				toggle.addEventListener('click', () => {
					if (FB.open) closeFallbackPanel();
					else openFallbackPanel(FB.view || 'workbench');
				});
				const host = sbEl('div', 'a2a-scope a2a-fallback');
				host.setAttribute('data-a2a-fallback-panel', '');
				host.setAttribute('data-open', '0');
				const head = sbEl('div', 'a2a-fallback-head');
				head.appendChild(sbEl('div', 'a2a-fallback-title', '对外工作台'));
				const close = sbEl('button', 'a2a-btn', '关闭');
				close.type = 'button';
				close.setAttribute('data-a2a-fallback-close', '');
				close.addEventListener('click', () => closeFallbackPanel());
				head.appendChild(close);
				host.appendChild(head);
				const tabs = sbEl('div', 'a2a-dtabs a2a-fallback-tabs');
				FB.tabEls = {};
				for (const [key, label] of [['workbench', '工作台'], ['resource', '资源中心'], ['contacts', '联系人']]) {
					const b = sbEl('button', 'a2a-dtab', label);
					b.type = 'button';
					b.setAttribute('data-a2a-fallback-tab', key);
					b.setAttribute('data-active', key === FB.view ? '1' : '0');
					b.addEventListener('click', () => openFallbackPanel(key));
					tabs.appendChild(b);
					FB.tabEls[key] = b;
				}
				host.appendChild(tabs);
				const body = sbEl('div', 'a2a-fallback-body');
				body.setAttribute('data-a2a-fallback-body', '');
				host.appendChild(body);
				if (document.body && typeof document.body.appendChild === 'function') {
					document.body.appendChild(toggle);
					document.body.appendChild(host);
				}
				FB.toggle = toggle;
				FB.toggleBadge = tBadge;
				FB.host = host;
				FB.body = body;
				FB.esc = (e) => { if (e?.key === 'Escape' && !e.isComposing) closeFallbackPanel(); };
				try { document.addEventListener('keydown', FB.esc, true); } catch { /* degrade */ }
			} catch (e) { uiLog('error', 'ui_fallback_ui_failed', { error: uiErrMsg(e), note: 'build fallback panel' }); }
		}
		function syncFallbackUi() {
			if (!FB.enabled) return;
			const n = fallbackPendingCount();
			fallbackApplyBadge(n);
			if (n > 0 && !FB.open && (FB.prevPending === null || n > FB.prevPending)) {
				// 新待办到达 → 自动展开工作台卡面，旧宿主用户不会错过审批
				try { openFallbackPanel('workbench'); } catch { /* degrade */ }
			}
			FB.prevPending = n;
			if (FB.open) {
				if (FB.view === 'workbench') renderFallbackWorkbench();
				else if (FB.view === 'contacts') renderFallbackContacts();
			}
		}
		function enableFallbackUi(call) {
			if (call) FB.call = call;
			else if (!FB.call) FB.call = SB.call;
			if (sidebarRightAvailable()) return false;
			if (FB.enabled) { ensureFallbackPanelDom(); syncFallbackUi(); return true; }
			RP.fallbackUi = true;
			FB.enabled = true;
			ensureFallbackPanelDom();
			if (!FB.host) { RP.fallbackUi = false; FB.enabled = false; return false; }
			try {
				FB.unsub = liveSubscribe(() => { try { syncFallbackUi(); } catch { /* degrade */ } });
				FB.poll = setInterval(() => {
					if (!FB.enabled || !FB.open) return;
					try {
						if (FB.view === 'workbench') refreshFallbackWorkbench();
						else if (FB.view === 'contacts') refreshFallbackContacts();
					} catch { /* next tick */ }
				}, 5000);
				FB.poll?.unref?.();
			} catch { /* degrade */ }
			try { uiLog('info', 'ui_fallback_ui_enabled', { note: 'sidebarRight unavailable — plugin fallback panel active' }); } catch { /* degrade */ }
			try { sbUpdatePinBadge(); } catch { /* degrade */ }
			syncFallbackUi();
			return true;
		}
		function disableFallbackUi() {
			if (!FB.enabled && !RP.fallbackUi) return;
			FB.enabled = false;
			FB.open = false;
			RP.fallbackUi = false;
			try { FB.unsub?.(); } catch { /* degrade */ }
			FB.unsub = null;
			if (FB.poll != null) { try { clearInterval(FB.poll); } catch { /* degrade */ } FB.poll = null; }
			try { if (FB.esc) document.removeEventListener('keydown', FB.esc, true); } catch { /* degrade */ }
			FB.esc = null;
			try { FB.host?.remove(); } catch { /* degrade */ }
			try { FB.toggle?.remove(); } catch { /* degrade */ }
			FB.host = null; FB.toggle = null; FB.toggleBadge = null; FB.body = null; FB.tabEls = {};
		}
		function openFallbackPanel(view) {
			if (!FB.enabled) { if (!enableFallbackUi(FB.call || SB.call)) return false; }
			if (sidebarRightAvailable()) {
				// 原生右栏后来就绪 → 退回既有路径（兜底 UI 退场）
				disableFallbackUi();
				if (view === 'workbench') return openEdgeWorkbench();
				if (view === 'contacts' && (THREAD.deviceId || FB.focusContact)) return openContactPanel(THREAD.deviceId || FB.focusContact);
				return false;
			}
			FB.open = true;
			FB.view = view === 'resource' || view === 'contacts' ? view : 'workbench';
			try { FB.host?.setAttribute('data-open', '1'); } catch { /* degrade */ }
			try { FB.toggle?.setAttribute('aria-expanded', 'true'); } catch { /* degrade */ }
			for (const [k, b] of Object.entries(FB.tabEls)) {
				try { b.setAttribute('data-active', k === FB.view ? '1' : '0'); } catch { /* degrade */ }
			}
			if (FB.view === 'workbench') {
				renderFallbackWorkbench();
				refreshFallbackWorkbench();
			} else if (FB.view === 'resource') {
				renderFallbackResource();
			} else if (FB.view === 'contacts') {
				renderFallbackContacts();
				refreshFallbackContacts();
			}
			return true;
		}
		function closeFallbackPanel() {
			FB.open = false;
			try { FB.host?.setAttribute('data-open', '0'); } catch { /* degrade */ }
			try { FB.toggle?.setAttribute('aria-expanded', 'false'); } catch { /* degrade */ }
			if (FB.view === 'resource') { try { RP_RES_HOLD = false; } catch { /* degrade */ } }
		}

		// ── P3 资源中心真实视图（发现/能力声明）──────────────────────────────
		// 纯 DOM 视图（不走 React root——挂进 ResViewHost 容器，关闭即整体移除，
		// 轮询随 isConnected 检查自停）。数据源 = discoveryList / capabilityCard
		// RPC；未配对设备只出现在这里（折叠计数），不进联系人簿（选型 1）。
		const TRUST_LABEL = { unverified: '未配对', paired: '已配对', authorized: '已授权', revoked: '已撤销' };
		// r35-W1：字面坏值黑名单——上游序列化把 undefined/null/NaN 落成字符串时，
		// 渲染层一律按缺值处理（任何面板任何行零字面 undefined/null/NaN/[object Object]）。
		const BAD_LITERAL = /^(undefined|null|NaN|\[object Object\])$/;
		function centerViewShell() {
			const root = sbEl('div', 'a2a-scope a2a-cv');
			root.style.cssText = 'flex:1;min-height:0;overflow:auto;padding:16px 24px;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-primary)';
			return root;
		}
		function centerRow(main, sub, right) {
			const row = sbEl('div', 'a2a-cv-row');
			row.style.cssText = 'display:flex;align-items:center;gap:10px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l3);border-radius:10px;margin-bottom:8px;background:var(--dsw-alias-bg-elevated, transparent)';
			const left = sbEl('div');
			left.style.cssText = 'flex:1;min-width:0';
			// r26 D3：main/sub 一律 String 化 + 空值兜底——拼接链缺兜底时字面
			// 「undefined」直出（r25 实拍）不再可能从本行发生。
			const m = sbEl('div', null, main == null ? '' : String(main));
			m.style.cssText = 'font-weight:600';
			left.appendChild(m);
			if (sub != null && String(sub) !== '' && !BAD_LITERAL.test(String(sub).trim())) { const s = sbEl('div', null, String(sub)); s.style.cssText = 'font-size:12px;color:var(--dsw-alias-label-tertiary, #8a8f98)'; left.appendChild(s); }
			row.appendChild(left);
			if (right) row.appendChild(right);
			return row;
		}
		function centerBadge(text, bg, fg) {
			const b = sbEl('span', null, text == null ? '' : String(text));
			b.style.cssText = `flexShrink:0;padding:2px 8px;border-radius:999px;font-size:11px;background:${bg};color:${fg}`;
			return b;
		}
		// P1-9 发现状态诊断：把宿主 announceStatus（socketReady/网卡/组播/最近错误/
		// 失败计数）翻译成可读诊断行；发现列表为空或发送失败时展示原因（禁静默）。
		// P2 #14（2026-12-29）：区分 初始化中 / 已启动 / 已停止——bind 前与停服后
		// 不再永久红；仅 started 且 consecutiveFailures>0 或有 recent lastError 才报错
		// （host 旧版成功后不清 lastError 时客户端防御：成功发送晚于错误即视为陈旧）。
		const LAST_ERROR_FRESH_MS = 120000;
		function isRecentLastError(ann, now) {
			if (!ann?.lastError) return false;
			if (ann.lastSendOkAt && String(ann.lastSendOkAt) >= String(ann.lastErrorAt ?? '')) return false;
			const at = Date.parse(String(ann.lastErrorAt ?? ''));
			if (!Number.isFinite(at)) return false;
			return (now - at) <= LAST_ERROR_FRESH_MS;
		}
		function announceStateOf(ann, now) {
			const raw = String(ann?.state ?? ann?.lifecycle ?? ann?.phase ?? '').toLowerCase();
			if (['stopped', 'stopping', 'idle', 'off', 'inactive'].includes(raw)) return 'stopped';
			if (['starting', 'initializing', 'init', 'booting'].includes(raw)) return 'initializing';
			if (['started', 'running', 'active', 'ready'].includes(raw)) return 'started';
			if (ann?.running === false || ann?.started === false) return 'stopped';
			if (ann?.running === true || ann?.started === true) return 'started';
			if (ann?.socketReady === true) return 'started';
			// 已尝试发送且连续失败 → 已启动但降级（T10 失败场景归此类）
			if (Number(ann?.consecutiveFailures ?? 0) > 0) return 'started';
			if (isRecentLastError(ann, now)) return 'started';
			// 曾成功发送、现 socket 未就绪且无新失败 → 已停服
			if (ann?.lastSendOkAt) return 'stopped';
			// socket 未起且无任何活动/错误：bind 前窗口，按初始化处理不报红
			return 'initializing';
		}
		function announceStatusInfo(snap) {
			const ann = snap?.announceStatus ?? null;
			if (!ann || typeof ann !== 'object') return { level: 'none', text: '' };
			const iface = ann.interface ?? snap?.interface ?? null;
			const ifaceLabel = typeof iface === 'string' ? iface
				: (iface ? [iface.name, iface.ip].filter(Boolean).join(' ') : '未识别');
			const now = Date.now();
			const state = announceStateOf(ann, now);
			if (state === 'initializing') return { level: 'info', text: '发现状态：初始化中（组播 socket 尚未就绪）' };
			if (state === 'stopped') return { level: 'info', text: '发现状态：已停止（组播发现未运行）' };
			const failN = Number(ann.consecutiveFailures ?? 0);
			const failing = failN > 0;
			const recentErr = isRecentLastError(ann, now);
			if (failing || recentErr) {
				const issues = [];
				if (ann.socketReady === false) issues.push('组播 socket 未就绪');
				if (ann.multicastConfigError) issues.push('组播配置失败：' + String(ann.multicastConfigError).slice(0, 120));
				if (ann.multicastInterfaceSet === false) issues.push('未设置组播出站网卡（网卡 ' + ifaceLabel + '）');
				if (failing) issues.push('announce 连续发送失败 ' + failN + ' 次');
				if (ann.lastError) issues.push('最近错误：' + String(ann.lastError).slice(0, 140) + (ann.lastErrorAt ? '（' + String(ann.lastErrorAt).slice(11, 19) + '）' : ''));
				return { level: 'error', text: '发现异常：' + issues.join('；') };
			}
			const parts = [
				'socket=' + (ann.socketReady ? '就绪' : '未就绪'),
				'网卡=' + ifaceLabel,
				'组播接口=' + (ann.multicastInterfaceSet ? '已设置' : '未设置'),
				'最近成功发送=' + (ann.lastSendOkAt ? String(ann.lastSendOkAt).slice(11, 19) : '无'),
			];
			if (Number(ann.sendFailures ?? 0) > 0) parts.push('累计失败=' + Number(ann.sendFailures));
			return { level: 'info', text: '发现状态：' + parts.join(' · ') };
		}
		// P2 #7：配对提交后确认窗口——host 目前无 pair-failed 客户端事件/状态字段，
		// 超时后转入「未确认，可重试」恢复按钮，避免对端拒绝/投递失败后永久禁用。
		const PAIR_TUNING = { confirmTtlMs: 60000 };
		function discoveryCenterView(call) {
			const root = centerViewShell();
			root.setAttribute('data-a2a-discovery', '');
			const head = sbEl('div', null, '附近的智能体（UDP 组播发现，同网段可见）');
			head.style.cssText = 'font-weight:600;margin-bottom:10px';
			root.appendChild(head);
			const selfRow = sbEl('div'); const countRow = sbEl('div'); const diagRow = sbEl('div'); const list = sbEl('div'); const status = sbEl('div');
			countRow.style.cssText = 'font-size:12px;color:var(--dsw-alias-label-tertiary, #8a8f98);margin:4px 0 10px';
			diagRow.setAttribute('data-a2a-discovery-diag', '');
			diagRow.style.cssText = 'font-size:12px;color:var(--dsw-alias-label-tertiary, #8a8f98);margin:0 0 10px;white-space:pre-wrap';
			status.style.cssText = 'font-size:12px;color:var(--dsw-alias-label-tertiary, #8a8f98);margin-top:10px;min-height:18px';
			root.appendChild(selfRow); root.appendChild(countRow); root.appendChild(diagRow); root.appendChild(list); root.appendChild(status);
			let stop = false;
			// 配对提交态（deviceId → { st: 'sending'|'submitted'|'unconfirmed', at }）：
			// pairInitiate 返回 ok 只代表请求已入队（非对端已收到/已批准），按钮保持
			// 禁用直到配对状态变化（paired/revoked）或返回错误才恢复；tick 重绘按此态
			// 渲染禁用按钮，避免每 3s 重绘后重复出现可点「配对」按钮。host 无
			// pair-failed 客户端接口时，超过 PAIR_TUNING.confirmTtlMs 仍未确认 →
			// 'unconfirmed'（显示「未确认，可重试」并恢复可点；重试走同一幂等 RPC）。
			const pairStates = new Map();
			const PAIR_BTN_STYLE = 'flexShrink:0;padding:4px 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-base);cursor:pointer;color:inherit';
			const applyPairBtn = (btn, st) => {
				if (!btn) return;
				const blocked = st === 'sending' || st === 'submitted';
				btn.disabled = blocked;
				btn.textContent = st === 'sending' ? '提交中…' : st === 'submitted' ? '已提交，等待批准' : st === 'unconfirmed' ? '未确认，可重试' : '配对';
				if (st) btn.setAttribute('data-a2a-pair-state', st);
				else { try { btn.removeAttribute('data-a2a-pair-state'); } catch { /* degrade */ } }
				btn.style.cssText = PAIR_BTN_STYLE + (blocked ? ';opacity:0.6;cursor:default' : '');
			};
			const tick = () => {
				if (stop || !root.isConnected) return;
				call('discoveryList').then((snap) => {
					if (stop) return;
					if (snap?.available === false) { countRow.textContent = '发现服务不可用：' + String(snap.reason ?? ''); diagRow.textContent = ''; list.textContent = ''; return }
					selfRow.textContent = '本机：' + String(snap?.self?.displayName ?? '') + ' · 指纹 ' + String(snap?.self?.fp ?? '').replace(/(.{4})/g, '$1 ').trim() + ' · 组播 ' + String(snap?.group ?? '') + ':' + String(snap?.port ?? '');
					const peers = snap?.peers ?? [];
					const diag = announceStatusInfo(snap);
					diagRow.textContent = (peers.length === 0 || diag.level === 'error') ? diag.text : '';
					diagRow.style.color = diag.level === 'error' ? 'var(--a2a-warn)' : 'var(--dsw-alias-label-tertiary, #8a8f98)';
					const unpaired = peers.filter((p) => !p.paired && p.trust !== 'revoked');
					countRow.textContent = peers.length === 0
						? '附近暂无其他智能体——对端需安装本插件并在同一局域网。'
						: `发现 ${peers.length} 台 · 其中未配对 ${unpaired.length} 台（未配对设备不进联系人簿）`;
					// 已提交/提交中超过确认窗仍未配对 → 标记未确认可重试（显式提示）。
					const nowTick = Date.now();
					let expiredAny = false;
					for (const [ep, e] of pairStates) {
						if ((e.st === 'sending' || e.st === 'submitted') && nowTick - Number(e.at ?? 0) >= PAIR_TUNING.confirmTtlMs) {
							e.st = 'unconfirmed';
							e.at = nowTick;
							expiredAny = true;
							uiLog('warn', 'ui_pair_initiate_timeout', { deviceId: String(ep ?? ''), attempt: 0, note: 'pair confirmation window elapsed (unconfirmed)' });
						}
					}
					if (expiredAny) {
						status.textContent = '配对请求未确认（对端未响应或投递失败）——已恢复重试，可点击「未确认，可重试」再次提交。';
					}
					list.textContent = '';
					for (const p of peers) {
						const pid = String(p.deviceId ?? '');
						const trust = String(p.trust ?? 'unverified');
						const paired = p.paired || trust === 'paired' || trust === 'authorized';
						if (paired || trust === 'revoked') pairStates.delete(pid);
						const badge = trust === 'revoked' ? centerBadge('已撤销', 'color-mix(in srgb, var(--a2a-danger) 12%, transparent)', 'var(--a2a-danger)')
							: trust === 'authorized' ? centerBadge('已授权', 'color-mix(in srgb, var(--a2a-ok) 12%, transparent)', 'var(--a2a-ok)')
							: trust === 'paired' ? centerBadge('已配对', 'color-mix(in srgb, var(--a2a-ok) 12%, transparent)', 'var(--a2a-ok)')
							: centerBadge('未配对', 'var(--a2a-dim-bg)', 'var(--a2a-dim)');
						let right = null;
						if (!paired && trust !== 'revoked') {
							const st0 = pairStates.get(pid)?.st ?? null;
							const btn = sbEl('button', null, '配对');
							btn.type = 'button';
							btn.setAttribute('data-a2a-pair-btn', pid);
							applyPairBtn(btn, st0);
							if (st0 !== 'sending' && st0 !== 'submitted') {
								btn.addEventListener('click', async () => {
									const cur = pairStates.get(pid);
									if (cur && (cur.st === 'sending' || cur.st === 'submitted')) return;
									pairStates.set(pid, { st: 'sending', at: Date.now() });
									applyPairBtn(btn, 'sending');
									status.textContent = '正在向 ' + String(p.displayName ?? pid.slice(-6)) + ' 发送配对请求…（对端批准后双方建立信任）';
									try {
										const r = await call('pairInitiate', pid, '智能体协作（来自发现页配对操作）');
										if (r?.ok) {
											pairStates.set(pid, { st: 'submitted', at: Date.now() });
											applyPairBtn(btn, 'submitted');
											const reused = Boolean(r?.duplicate || r?.existing || r?.reused || r?.idempotent || r?.alreadyPending || r?.pending === true || r?.status === 'pending');
											status.textContent = reused
												? '已有待批准的配对请求，等待对端批准（对端待办块将出现带指纹的配对卡）'
												: '已提交，等待对端批准（对端待办块将出现带指纹的配对卡）';
										} else {
											uiLog('warn', 'ui_pair_initiate_failed', { deviceId: String(pid ?? ''), error: String(r?.reason ?? 'unknown'), note: 'pairInitiate rejected' });
											pairStates.delete(pid);
											applyPairBtn(btn, null);
											status.textContent = '配对请求失败：' + String(r?.reason ?? 'unknown');
										}
									} catch (e) {
										uiLog('error', 'ui_pair_initiate_failed', { deviceId: String(pid ?? ''), error: uiErrMsg(e), note: 'pairInitiate threw' });
										pairStates.delete(pid);
										applyPairBtn(btn, null);
										status.textContent = '配对请求失败：' + String(e?.message ?? e);
									}
									// tick 可能在等待期间重绘（旧按钮脱离 DOM）——立即按最新
									// 状态补一拍，避免恢复/提交态延迟到下一个 3s 轮询。
									if (!btn.isConnected && !stop && root.isConnected) { try { tick(); } catch { /* next tick */ } }
								});
							}
							right = btn;
						}
						const sub = '设备 ' + String(p.deviceId).slice(-8) + ' · ' + String(p.ip ?? '?') + ':' + String(p.pairPort ?? '?') + ' · ' + (Array.isArray(p.caps) && p.caps.length ? '能力 ' + p.caps.join('、') + ' · ' : '') + '版本 ' + String(p.pluginVer ?? '?') + ' · 指纹 ' + String(p.fp ?? '').slice(0, 8) + '… · ' + Math.max(0, Math.round((p.seenMsAgo ?? 0) / 1000)) + 's 前';
						list.appendChild(centerRow(String(p.displayName ?? p.deviceId.slice(-6)) + (p.agentName ? '（' + p.agentName + '）' : ''), sub, badge && right ? (function () { const wrap = sbEl('span'); wrap.style.cssText = 'display:flex;gap:8px;align-items:center'; wrap.appendChild(badge); wrap.appendChild(right); return wrap })() : badge));
					}
				}).catch((e) => { uiLog('warn', 'ui_discovery_list_failed', { error: uiErrMsg(e), note: 'discoveryList tick' }); countRow.textContent = '发现列表读取失败：' + String(e?.message ?? e) });
			};
			tick();
			const iv = setInterval(tick, 3000);
			iv.unref?.();
			root.addEventListener('DOMNodeRemoved', () => { stop = true; clearInterval(iv) });
			const mo = new MutationObserver(() => { if (!root.isConnected) { stop = true; clearInterval(iv); mo.disconnect() } });
			try { mo.observe(document.body, { childList: true, subtree: false }) } catch { /* fallback: DOMNodeRemoved above */ }
			return root;
		}
		function capabilityCenterView(call) {
			const root = centerViewShell();
			root.setAttribute('data-a2a-capability', '');
			const head = sbEl('div', null, '能力声明（本侧 AgentCard · A2A v1.0）');
			head.style.cssText = 'font-weight:600;margin-bottom:10px';
			root.appendChild(head);
			const body = sbEl('div');
			body.textContent = '载入中…';
			root.appendChild(body);
			// r26 D3（r25 DEF FAIL）：拼接链逐字段空值兜底——任何字段缺失/为 null/
			// undefined 时回落占位文案，绝不把字面「undefined」拼进渲染输出。
			// r35-W1（真机 13-rail-collapsed.png 实证）：上游（edge-services AgentCard
			// 装配）会把字面 "undefined" 字符串送进来——capTxt 把「字面坏值」
			// undefined/null/NaN/[object Object] 一律按缺值处理（回落占位/不渲染）。
			const capTxt = (v, fb) => { const s = v == null ? '' : String(v).trim(); return (s === '' || BAD_LITERAL.test(s)) ? String(fb ?? '') : s; };
			const render = (r) => {
				if (r?.available === false || !r?.card) { body.textContent = '能力声明不可用（edge services 未启动）。'; return }
				const card = r.card;
				body.textContent = '';
				body.appendChild(centerRow(capTxt(card.name, '（未命名智能体）'), capTxt(card.description, ''), centerBadge('v' + capTxt(card.version, '?'), 'var(--a2a-info-bg)', 'var(--a2a-info)')));
				const ep = card.supportedInterfaces?.[0] ?? {};
				body.appendChild(centerRow('服务端点', capTxt(ep.url, '（pairPort 未就绪）') + ' · 绑定 ' + capTxt(ep.protocolBinding, '?') + ' · 协议 ' + capTxt(ep.protocolVersion, '?')));
				body.appendChild(centerRow('传输能力', '流式 ' + (card.capabilities?.streaming ? '开' : '关') + ' · 推送 ' + (card.capabilities?.pushNotifications ? '开' : '关') + ' · 扩展卡 ' + (card.capabilities?.extendedAgentCard ? '开' : '关')));
				for (const s of (Array.isArray(card.skills) ? card.skills : [])) {
					const tags = Array.isArray(s?.tags) && s.tags.length ? ' · 标签 ' + s.tags.filter((t) => t != null).map(String).join('、') : '';
					body.appendChild(centerRow(capTxt(s?.name ?? s?.id, '技能'), capTxt(s?.description, '') + tags));
				}
			};
			call('capabilityCard').then(render).catch((e) => { body.textContent = '能力声明读取失败：' + String(e?.message ?? e) });
			return root;
		}
		// r34-P4/S4（spec 003 §4/§5C-6）：协作设置视图——对外协作最长静默收尾时间
		// （分钟输入→秒存储，最小 1 分钟闸，默认 10 分钟；per-peer 独立计时）。
		// 数据面=setQuietCloseMinutes RPC；当前值经 contactDetail.quietCloseMs 侧面
		// 不可达（schema 零变更原则）→ 显示默认值说明+保存回执真值。
		function collabSettingsView(call) {
			const root = centerViewShell();
			root.setAttribute('data-a2a-settings', '');
			// r34-D11：标题去重（外层 ResViewHost 已带「协作设置」菜单名）+ mock 语义
			// 卡片标题=「对外协作最长静默收尾时间」；保存钮=蓝色主钮。
			const head = sbEl('div', null, '对外协作最长静默收尾时间');
			head.style.cssText = 'font-weight:600;margin-bottom:10px;font-size:13px';
			root.appendChild(head);
			const row = sbEl('div');
			row.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap';
			const label = sbEl('span', null, '最长静默时长'); // r34-D14：label 不再重复卡片标题全文（用户扫查令：零冗余文案）
			label.style.cssText = 'font-size:13px';
			row.appendChild(label);
			const input = sbEl('input');
			input.type = 'number';
			input.min = '1';
			input.step = '1';
			input.value = '10';
			input.setAttribute('data-a2a-qc-minutes', '');
			input.title = '单位：分钟（最小 1）';
			input.style.cssText = 'width:72px;min-height:26px;padding:2px 8px;font-size:13px';
			row.appendChild(input);
			const unit = sbEl('span', null, '分钟');
			row.appendChild(unit);
			const saveBtn = sbEl('button', null, '保存');
			saveBtn.type = 'button';
			saveBtn.setAttribute('data-a2a-qc-save', '');
			saveBtn.style.cssText = 'min-height:26px;padding:2px 14px;font-size:13px;cursor:pointer;border:none;border-radius:8px;color:var(--dsw-alias-label-primary-inverted,#fff);background:var(--dsw-alias-state-business-primary,#4f6bed)';
			row.appendChild(saveBtn);
			root.appendChild(row);
			const note = sbEl('div');
			note.setAttribute('data-a2a-qc-note', '');
			note.style.cssText = 'margin-top:8px;font-size:12px;color:var(--dsw-alias-label-secondary,var(--a2a-muted,rgba(128,128,138,.92)))';
			note.textContent = '默认 10 分钟（600 秒）；对每个联系人独立计时，模型自主收尾（a2a_done）即时生效，静默超窗仅作兜底。保存即生效。';
			root.appendChild(note);
			saveBtn.addEventListener('click', async () => {
				const v = Number(input.value);
				try {
					const r = await call('setQuietCloseMinutes', v);
					if (r && r.ok) { note.textContent = '已保存：' + Math.round(Number(r.quietCloseMs) / 60_000) + ' 分钟（' + Math.round(Number(r.quietCloseMs) / 1000) + ' 秒）· 保存即生效。'; note.setAttribute('data-ok', '1'); }
					else { note.textContent = '保存被拒：' + String(r?.reason === 'min-1-minute' ? '最小 1 分钟' : (r?.reason ?? '未知原因')) + '。'; note.setAttribute('data-ok', '0'); }
				} catch (e) { note.textContent = '保存失败：' + String(e?.message ?? e).slice(0, 120); note.setAttribute('data-ok', '0'); }
			});
			return root;
		}
		function chooseThread(t) {
			// Rev.2.14：对话唯一承载=中区；右栏只留产物/审批/审计三 tab（只读）。
			// 已绑定线程走宿主原生会话（openSession）；新会话（newThread=true）在
			// 中区挂 ThreadComposer（Enter → threadSend 落首封信）。
			THREAD.deviceId = t.deviceId;
			THREAD.threadKey = t.threadKey;
			THREAD.displayName = t.displayName;
			THREAD.subject = t.subject;
			THREAD.lastDirectBody = t.lastDirectBody ?? null; // r35：最近一条（A 线 lastDirectBody 透传）
			THREAD.newThread = Boolean(t.newThread);
			// r34-D6：气泡头部对端名（圆徽+名头）随联系人语境同步。
			try { if (t.displayName) A2A_HEAD_STATE.peerName = String(t.displayName).trim().slice(0, 24) || A2A_HEAD_STATE.peerName; } catch { /* degrade */ }
			RP_RES_HOLD = false; // 显式选中联系人 → 资源视图保持让位联系人面板
			cancelResOpenRetry(); // 显式选中联系人取消待定资源视图重试
			try {
				if (THREAD.newThread) mountThreadDraft();
				else unmountThreadDraft();
			} catch { /* degrade */ }
			rpSync(); // 右栏=该联系人面板（生命周期收口）
			// NEXT 右栏默认收起，隐式泵跳过 → 显式点击联系人必须非 implicit 打开，由宿主展开右栏并挂 dock。
			if (THREAD.deviceId) {
				try { openContactPanel(THREAD.deviceId, 0, false); } catch { /* degrade */ }
			}
		}

		const THREAD_PARAM_CODEC = {
			mode: 'strict', typeSymbol: '@local/dsh-edge-collab#deviceId',
			schema: { parse: (v) => v }, create: () => ({ parse: (v) => v }),
		};
		const CLIENT_DESCRIPTORS = [
			{
				id: 'edgeCollab/ping',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'ping',
				invocation: { kind: 'direct' },
				parameters: [],
				result: { mode: 'src-json' },
			},
			// D4: 我方侧显示名（config displayName，缺省 '对外智能体'）——对外智能体首行/
			// 方向行/中区 对外智能体 标题统一消费，改名一处配置全链路生效。
			{
				id: 'edgeCollab/uiConfig',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'uiConfig',
				invocation: { kind: 'direct' },
				parameters: [],
				result: { mode: 'src-json' },
			},
			// r34-P2/P4：联系人身份与设置面 RPC（详情/备注/自名/收尾窗口）。
			{
				id: 'edgeCollab/contactDetail',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'contactDetail',
				invocation: { kind: 'direct' },
				parameters: [{ name: 'deviceId', wire: 'deviceId', source: 'json', codec: THREAD_PARAM_CODEC }],
				result: { mode: 'src-json' },
			},
			{
				id: 'edgeCollab/setContactRemark',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'setContactRemark',
				invocation: { kind: 'direct' },
				parameters: [
					{ name: 'deviceId', wire: 'deviceId', source: 'json', codec: THREAD_PARAM_CODEC },
					{ name: 'remark', wire: 'remark', source: 'json', codec: THREAD_PARAM_CODEC },
				],
				result: { mode: 'src-json' },
			},
			{
				id: 'edgeCollab/setSelfDisplayName',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'setSelfDisplayName',
				invocation: { kind: 'direct' },
				parameters: [{ name: 'name', wire: 'name', source: 'json', codec: THREAD_PARAM_CODEC }],
				result: { mode: 'src-json' },
			},
			{
				id: 'edgeCollab/setQuietCloseMinutes',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'setQuietCloseMinutes',
				invocation: { kind: 'direct' },
				parameters: [{ name: 'minutes', wire: 'minutes', source: 'json', codec: THREAD_PARAM_CODEC }],
				result: { mode: 'src-json' },
			},
			// r34-D16：信封库投影 RPC（联系人会话转录唯一数据源，双向全量）。
			{
				id: 'edgeCollab/lettersForPeer',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'lettersForPeer',
				invocation: { kind: 'direct' },
				parameters: [{ name: 'deviceId', wire: 'deviceId', source: 'json', codec: THREAD_PARAM_CODEC }],
				result: { mode: 'src-json' },
			},
			// r30：新建会话 preset 兜底查询（默认 preset 因组合缺服务失效时，UI 守卫
			// 据此自动换有效 preset 重试——零手动配置；注册表健康时 fallback=null）。
			{
				id: 'edgeCollab/presetFallback',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'presetFallback',
				invocation: { kind: 'direct' },
				parameters: [],
				result: { mode: 'src-json' },
			},
			// Rev.2.5n：对外专属会话面——首行点击 openSession 的唯一目标。
			{
				id: 'edgeCollab/edgeSession',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'edgeSession',
				invocation: { kind: 'direct' },
				parameters: [],
				result: { mode: 'src-json' },
			},
			{
				id: 'edgeCollab/directory',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'directory',
				invocation: { kind: 'direct' },
				parameters: [],
				result: { mode: 'src-json' },
			},
			{
				id: 'edgeCollab/thread',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'thread',
				invocation: { kind: 'direct' },
				parameters: [{ name: 'deviceId', wire: 'deviceId', source: 'json', codec: THREAD_PARAM_CODEC }],
				result: { mode: 'src-json' },
			},
			// Rev.2.5k 联系人线程 composer 发送：本侧账本落 user 消息
			// （from=user-via-edge）；对端转发走既有审批红线（契约阶段反推）。
			{
				id: 'edgeCollab/threadSend',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'threadSend',
				invocation: { kind: 'direct' },
				parameters: [
					{ name: 'deviceId', wire: 'deviceId', source: 'json', codec: THREAD_PARAM_CODEC },
					{ name: 'threadKey', wire: 'threadKey', source: 'json', codec: THREAD_PARAM_CODEC },
					{ name: 'body', wire: 'body', source: 'json', codec: THREAD_PARAM_CODEC },
					{ name: 'displayName', wire: 'displayName', source: 'json', codec: THREAD_PARAM_CODEC },
				],
				result: { mode: 'src-json' },
			},
			{
				id: 'edgeCollab/markThreadRead',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'markThreadRead',
				invocation: { kind: 'direct' },
				parameters: [
					{ name: 'deviceId', wire: 'deviceId', source: 'json', codec: THREAD_PARAM_CODEC },
					{ name: 'threadId', wire: 'threadId', source: 'json', codec: THREAD_PARAM_CODEC },
				],
				result: { mode: 'src-json' },
			},
			// P3 发现/配对/能力（contracts-p3 §1/§2/§4）：发现页快照 + 发起配对
			// + 本侧 AgentCard。描述符与 lib/typert.host.js 两侧一致（缺一侧网关
			// 按 arg-count 静默拒绝——此前 edgeSession 的教训）。
			{
				id: 'edgeCollab/discoveryList',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'discoveryList',
				invocation: { kind: 'direct' },
				parameters: [],
				result: { mode: 'src-json' },
			},
			{
				id: 'edgeCollab/pairInitiate',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'pairInitiate',
				invocation: { kind: 'direct' },
				parameters: [
					{ name: 'deviceId', wire: 'deviceId', source: 'json', codec: THREAD_PARAM_CODEC },
					{ name: 'purpose', wire: 'purpose', source: 'json', codec: THREAD_PARAM_CODEC },
				],
				result: { mode: 'src-json' },
			},
			{
				id: 'edgeCollab/capabilityCard',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'capabilityCard',
				invocation: { kind: 'direct' },
				parameters: [],
				result: { mode: 'src-json' },
			},
			{
				id: 'edgeCollab/peerActivity',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'peerActivity',
				invocation: { kind: 'direct' },
				parameters: [{ name: 'contactDeviceId', wire: 'contactDeviceId', source: 'json', codec: THREAD_PARAM_CODEC }],
				result: { mode: 'src-json' },
			},
			{
				id: 'edgeCollab/deliveryStatus',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'deliveryStatus',
				invocation: { kind: 'direct' },
				parameters: [
					{ name: 'contactDeviceId', wire: 'contactDeviceId', source: 'json', codec: THREAD_PARAM_CODEC },
					{ name: 'ids', wire: 'ids', source: 'json', codec: { mode: 'strict', typeSymbol: '@local/dsh-edge-collab#ids', schema: { parse: (v) => v }, create: () => ({ parse: (v) => v }) } },
				],
				result: { mode: 'src-json' },
			},
			{
				id: 'edgeCollab/pipelineStatus',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'pipelineStatus',
				invocation: { kind: 'direct' },
				parameters: [{ name: 'contactDeviceId', wire: 'contactDeviceId', source: 'json', codec: THREAD_PARAM_CODEC }],
				result: { mode: 'src-json' },
			},
			{
				id: 'edgeCollab/queueList',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'queueList',
				invocation: { kind: 'direct' },
				parameters: [],
				result: { mode: 'src-json' },
			},
			// Rev.2.12 任务队列真源（对稿联调 2026-12-29）：outbound=状态链/最近在前，
			// inbound=待处理+处理中按到达序。UI 忠实渲染字段，零本地状态默认值。
			{
				id: 'edgeCollab/queueSnapshot',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'queueSnapshot',
				invocation: { kind: 'direct' },
				parameters: [],
				result: { mode: 'src-json' },
			},
			// B-1（遍历员 2026-12-29）：ensureThreadSession 客户端 descriptor——树行
			// 点击补绑定路径的 RPC 登记（此前漏登记 → ns.ensureThreadSession
			// undefined → 树行点击静默死路）。服务端清单（typert.host/REMOTE_METHOD_
			// DESCRIPTOR）由车道 A 并行补齐，两侧落地 RPC 即通。
			{
				id: 'edgeCollab/ensureThreadSession',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'ensureThreadSession',
				invocation: { kind: 'direct' },
				parameters: [
					{ name: 'threadKey', wire: 'threadKey', source: 'json', codec: THREAD_PARAM_CODEC },
					{ name: 'opts', wire: 'opts', source: 'json', codec: THREAD_PARAM_CODEC },
				],
				result: { mode: 'src-json' },
			},
			// 双视角会话索引 (specs/012 §1, 2026-12-22): 侧边栏「智能体会话」收件箱
			// 分组 + 通讯录发件箱过滤的数据源 (012-s1.5: 响应带 agentSessionIds
			// 台账全集 + 每行 sessionOrigin——智能体 tab 归边的 PRIMARY 判据)
			{
				id: 'edgeCollab/threadIndex',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'threadIndex',
				invocation: { kind: 'direct' },
				parameters: [],
				result: { mode: 'src-json' },
			},
			// 审批面 (P1 of 002-2, 选型 5): 待办块唯一数据源 + 唯一决策通道
			{
				id: 'edgeCollab/approvalList',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'approvalList',
				invocation: { kind: 'direct' },
				parameters: [],
				result: { mode: 'src-json' },
			},
			{
				id: 'edgeCollab/approvalDecide',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'approvalDecide',
				invocation: { kind: 'direct' },
				parameters: [
					{ name: 'approvalId', wire: 'approvalId', source: 'json', codec: THREAD_PARAM_CODEC },
					{ name: 'decision', wire: 'decision', source: 'json', codec: THREAD_PARAM_CODEC },
				],
				result: { mode: 'src-json' },
			},
			{
				id: 'edgeCollab/edgePrompt',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'edgePrompt',
				invocation: { kind: 'direct' },
				parameters: [
					{ name: 'text', wire: 'text', source: 'json', codec: THREAD_PARAM_CODEC },
				],
				result: { mode: 'src-json' },
			},
			// 0.3.0-next 阶段 A 最小接线：M0 契约 RPC 方法名含点，单参数 params 对象
			//（host typert.host.js 同名 manifest + lib/index.js moduleRpc）。此前 M6
			// 面板调 ns['profile.list'] 缺 descriptor → 方法不存在；此处只补描述符，
			// 不改 M6 逻辑。
			...M6_RPC_METHODS.map((method) => ({
				id: 'edgeCollab/' + method,
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method,
				invocation: { kind: 'direct' },
				parameters: [{ name: 'params', wire: 'params', source: 'json', codec: THREAD_PARAM_CODEC }],
				result: { mode: 'src-json' },
			})),
		];

		function apply(ctx) {
			// keyframes + reduced-motion degradation (inline styles can't express these)
			// 旧宿主兜底：sidebarRightTabs/sidebarRight 注入失败窗口用尽后启用插件自有兜底 UI
			const maybeEnableFallbackUi = (reason) => {
				try {
					if (sidebarRightAvailable()) return false;
					const ok = enableFallbackUi(call);
					if (ok) uiLog('warn', 'ui_right_panel_fallback_enabled', { reason: String(reason ?? 'sidebarRight unavailable'), ready: RP.ready, hasRightSvc: Boolean(sidebarRightSvc?.openTab) });
					return ok;
				} catch (e) { uiLog('error', 'ui_fallback_ui_failed', { reason: String(reason ?? ''), error: uiErrMsg(e), note: 'maybeEnableFallbackUi' }); return false; }
			};
			let FALLBACK_PROBE = null;
			try {
				const style = document.createElement('style');
				style.textContent = CSS;
				document.head.appendChild(style);
				const cleanStyle = document.createElement('style');
				cleanStyle.textContent = CLEAN_CSS;
				document.head.appendChild(cleanStyle);
			} catch { /* non-DOM harness — ignore */ }
			// Mount OUR typert contribution into this page (dsh-api-remotes only
			// mounts build-time contributions; profile plugins self-mount here).
			const mounted = ctx.remote.$mount({
				package: '@local/dsh-edge-collab',
				descriptors: CLIENT_DESCRIPTORS,
			});
			// The mounted namespace lands as a root service `remote.edgeCollab`;
			// pick it up through a dynamic injection (declare-in-apply, not gating).
			let nsReadyResolve
			const nsReady = new Promise((resolve) => { nsReadyResolve = resolve });
			ctx.inject(['remote.edgeCollab'], (c) => { nsReadyResolve(c.remote.edgeCollab) });
			// call(method, ...args): serialized after the mount + namespace settle.
			// The gateway resolves RPCs as {ok, value} / {ok:false, error} — unwrap.
			const call = (method, ...args) => mounted.then(() => nsReady.then((ns) => ns[method](...args))).then((r) => {
				if (r && typeof r === 'object' && 'ok' in r) {
					if (r.ok) return r.value;
					throw new Error(String(r.error?.message ?? r.error ?? 'remote call failed'));
				}
				return r;
			});
			// near-real-time ruling (2026-12-12): one global 1.5s poll of the
			// host's in-process unread watch — runs for the whole page lifetime
			// so the sidebar badge stays live even with the panel closed
			startLivePolling(call);
			// r34-P1 渲染清洗（聊天记录语义）：main 挂 observer，注入词折叠/
			// 汇报降权/a2a 块隐藏；失败=原样显示（禁吞字保底）。
			try {
				// bench 实证：boot 早期 [data-slot=main] 未就绪=首轮 unarmed——有界重试
				// （20×1s），全部失败才告警（渲染清洗是呈现增强，不阻塞装配）。
				let armTries = 0
				const tryArmCleaner = () => {
					armTries += 1
					let ok = false
					try { ok = armTimelineCleaner() } catch { ok = false }
					if (!ok && armTries < 20) setTimeout(tryArmCleaner, 1000)
					else if (!ok) uiLog('warn', 'ui_timeline_cleaner_unarmed', { note: 'main slot unavailable after retries — render cleaner not installed' })
				}
				tryArmCleaner()
			} catch { /* degrade */ }
			// 任务队列路由服务 (2026-12-21): 动态注入（declare-in-apply，缺服务不
			// 阻塞面板装配）——layout.selectPanel 切全局面板, sessions.open 跳会话
			try { ctx.inject(['layout'], (c) => { layoutSvc = c.layout }); } catch { /* routing degrades */ }
			try { ctx.inject(['sessions'], (c) => {
				sessionsSvc = c.sessions;
				// r30 会话创建面守卫（收口层）：全入口最终收敛 sessions.create——
				// 工作区重定向 + 默认 preset 失效自动兜底重试。幂等，失败只 warn。
				try { if (!armSessionCreateGuard(c.sessions)) uiLog('warn', 'ui_session_create_guard_unarmed', { note: 'sessions.create unavailable — create-face guard not installed' }); } catch (e) { uiLog('warn', 'ui_session_create_guard_unarmed', { error: uiErrMsg(e), note: 'create-face guard install failed' }); }
			}); } catch { /* routing degrades */ }
			// 原生会话导航 (2026-12-22 交互口径修正): 智能体会话行点击 = uiWorkspace.openSession
			try { ctx.inject(['uiWorkspace'], (c) => {
				uiWorkspaceSvc = c.uiWorkspace;
				// 新建会话工作区守卫（2026-12-30 用户裁定 A）：标准新建会话不落对外
				// 工作区——服务就绪即装（幂等），失败只 warn 不断导航注入。
				try { if (!armNewSessionGuard(c.uiWorkspace)) uiLog('warn', 'ui_new_session_guard_unarmed', { note: 'uiWorkspace.startSession unavailable — new-session workspace guard not installed' }); } catch (e) { uiLog('warn', 'ui_new_session_guard_unarmed', { error: uiErrMsg(e), note: 'new-session workspace guard install failed' }); }
			}); } catch { /* falls back to sessions.open */ }
			// ── 对外工作台 (P1 of 002-2, M9) ──────────────────────────────────
			// 右栏原生 tab 扩展点（升级安全路径）: sidebarRightTabs.register 声明
			// tab 类型 + 'sidebar.right.pane.tab' keyed slot 挂 body——与 dsh 自带
			// ui-subagent / ui-schedule 同一公开两段式注册，不替换任何 shipped UI。
			// 开合/可见性/宽度由原生右侧栏框架承载：tab 关着 = 右栏无本内容（R10）。
			// sidebarRightTabs 服务由 dsh-client-ui-sidebar-right 提供；slot 声明可能
			// 晚于服务可用（effect 时序）→ 注入失败短退避重试（10s 封顶）。
			// 实证 2026-12-29（18971 冷启动）：宿主服务晚就绪时外层 inject 同步抛
			// ——此前只有 injectBody 有重试，外层静默吞掉=右栏三 tab 永久缺席。
			// 外层同样短退避重试（40×250ms=10s 封顶，打满如实 warn）。
			const registerRightTabs = (attempt = 0) => {
				try {
					ctx.inject(['sidebarRightTabs', 'slots'], (c) => {
					// M3 三级退路口径（P2 复查定稿）：L1 扩展点不存在——conversation.chat.flow
					// 为 single slot（替换=shadows shipped UI 红线）；conversation.chat.node 是
					// 固定 key 域的节点渲染表（ChatNodeKind 19 种 shipped kind 占满，keyDomain
					// 见 dsh-cordis-client-runner 契约：未知 key 永不渲染、既有 key=替换
					// shipped 渲染器），不存在自由卡片插入位；turnTail 是每 turn 装饰位，
					// 语义不符。L2 DOM 注入脆弱（design Drawbacks ①）→ 维持 L3（纯面板层，
					// 徽标+跳转可达）。证据已在复审轮书面记录，P2 复查维持结论。
					try {
						c.sidebarRightTabs.register({
							id: EDGE_TAB_ID,
							kind: EDGE_TAB_KIND,
							priority: 'builtin',
							title: () => '对外工作台',
						});
					} catch (e) { uiLog('error', 'ui_tab_register_failed', { tab: EDGE_TAB_KIND, error: uiErrMsg(e) }); }
					try {
						c.sidebarRightTabs.register({
							id: CONTACT_TAB_ID,
							kind: CONTACT_TAB_KIND,
							priority: 'builtin',
							title: () => '联系人协作',
						});
					} catch (e) { uiLog('error', 'ui_tab_register_failed', { tab: CONTACT_TAB_KIND, error: uiErrMsg(e) }); }
					try {
						c.sidebarRightTabs.register({
							id: RES_TAB_ID,
							kind: RES_TAB_KIND,
							priority: 'builtin',
							title: () => '资源中心',
						});
					} catch (e) { uiLog('error', 'ui_tab_register_failed', { tab: RES_TAB_KIND, error: uiErrMsg(e) }); }
					const injectBody = (attempt = 0) => {
						try {
							c.slots.inject('sidebar.right.pane.tab', () => c.slots.register({
								name: 'sidebar.right.pane.tab',
								key: EDGE_TAB_ID,
								inject: () => ({ call }),
							}, EdgeWorkbench));
							c.slots.inject('sidebar.right.pane.tab', () => c.slots.register({
								name: 'sidebar.right.pane.tab',
								key: CONTACT_TAB_ID,
								inject: () => ({ call }),
							}, ContactPanel));
							c.slots.inject('sidebar.right.pane.tab', () => c.slots.register({
								name: 'sidebar.right.pane.tab',
								key: RES_TAB_ID,
								inject: () => ({}),
							}, ResViewHost));
							// 两段注册都完成 → 右栏 tab 可开（F2：此前 body 未注册就
							// openTab，首点落空面板，第二点才出工作台）
							RP.ready = true;
						} catch (e) {
							if (attempt < 40) setTimeout(() => injectBody(attempt + 1), 250);
							else uiLog('error', 'ui_tab_body_register_failed', { attempt, error: uiErrMsg(e), note: 'sidebar.right.pane.tab register' });
						}
					};
					injectBody();
				});
				} catch (e) {
					if (attempt < 40) setTimeout(() => registerRightTabs(attempt + 1), 250);
					else {
						uiLog('error', 'ui_right_tab_inject_unavailable', { target: 'sidebarRightTabs', attempt, error: uiErrMsg(e) });
						maybeEnableFallbackUi('sidebarRightTabs inject unavailable');
					}
				}
			};
			registerRightTabs();
			// sidebarRight 服务 = 右栏 tab 动作面（openTab(kind)/closeIn）——同一晚就绪
			// 竞态（同 registerRightTabs）：短退避重试 10s 封顶，打满如实 warn。
			const injectSidebarRight = (attempt = 0) => {
				try {
					ctx.inject(['sidebarRight'], (c) => { sidebarRightSvc = c.sidebarRight });
				} catch (e) {
					if (attempt < 40) setTimeout(() => injectSidebarRight(attempt + 1), 250);
					else {
						uiLog('error', 'ui_right_tab_inject_unavailable', { target: 'sidebarRight', attempt, error: uiErrMsg(e) });
						maybeEnableFallbackUi('sidebarRight inject unavailable');
					}
				}
			};
			injectSidebarRight();
			// 探测兜底：注入回调可能永不触发（旧宿主无该服务时 inject 不抛），
			// 超过注册重试窗口仍无原生右栏 → 启用插件自有兜底面板（不阻塞主流程）。
			try {
				FALLBACK_PROBE = setTimeout(() => {
					FALLBACK_PROBE = null;
					if (!sidebarRightAvailable()) maybeEnableFallbackUi('sidebarRight service absent after registration window');
				}, 10500);
				FALLBACK_PROBE?.unref?.();
			} catch { /* degrade */ }
			EDGE_CALL = call;
			// 收敛单 2026-12-29：合成置顶行/语境状态机/出口钩/哨兵/boot 恢复全部拆除
			// （死刑清单 S3/S4）。入口=宿主原生 pinned 会话行：启动 ensureEdgePinned
			// （幂等 pinSession）+ 只读派生 edgeCurrentNow 驱动右栏开合（startRpPump）。
			// D4: 我方侧显示名——启动拉一次 uiConfig，落到 OUR.label；晚到的更新对
			// React 区在下一次渲染自然生效。
			try {
				call('uiConfig').then((c) => {
					const name = String(c?.displayName ?? '').trim();
					if (name && name !== OUR.label) { OUR.label = name; }
				}).catch(() => { /* 缺省 '对外智能体'（旧 host 半无此方法时静默保持缺省） */ });
			} catch { /* config degrades to default */ }
			try { ensureEdgePinned(call); } catch { /* pin degrades（原生右键置顶为用户兜底） */ }
			startRpPump();
			pinClickHookArm();
			// r26 中心面/右栏宽度/工作区选择面过滤：泵每拍派生 + 启动即首轮；
			// 选择面过滤独立 observer（childList 去抖，菜单开合即重过滤）。
			try { edgeContextSync(); } catch { /* center ctx degrades */ }
			try { armWorkspacePickerFilter(); } catch { /* picker filter degrades */ }
			// 侧边栏「用户会话 | 智能体会话」增件（Rev.3 净室重建：自有 tab 条+自有
			// 树容器，零原生触碰）。
			try { injectSidebarSessions(call); } catch { /* sidebar tab degrades, panels unaffected */ }
			// 入口合成行（P0 裁定 2026-12-29）：插件按钮上方常驻入口——首挂自带
			// 500ms×40 attach 重试；此后 pinGuard 30s 自愈重挂 + rpSync 泵派生 active。
			try { edgeEntryMount(); } catch { /* entry degrades */ }
			// ②信件行（直达语义 2026-12-31）：letter-in/letter-out Chat 行注册——
			// uiConversation 服务缺席=诚实降级（registerLetterRows 内记日志）。
			try { registerLetterRows(ctx, call); } catch (e) { uiLog('error', 'ui_letter_rows_failed', { error: uiErrMsg(e) }); }
		}

		// ── ②信件行（直达语义 2026-12-31，形制=宿主 compactionDefinition 同款）────
		// letter-in：来信 Chat 行=【来自 <联系人>】粗体+主题 muted+正文逐字+终态 chip
		//（done/expired/rejected 按 thread_closed.reasonCode）。letter-out：去信行=
		//「我发给 <peer>：」+状态 chip（queued/delivered/expired），不含正文（原生
		// user turn 已显示，防重复）。数据源 join：letter_in/letter_out 日志 +
		// queued_local/outbound_marked_delivered/envelope_settled/thread_closed
		// 按 envelopeId/threadId。全部写 attr 自有节点，零宿主 DOM 触碰。
		const LETTER_CHIP_IN = { done: '已完成', expired: '已过期', rejected: '已拒绝' };
		const LETTER_CHIP_OUT = { queued: '已入队', delivered: '已送达', expired: '已过期' };
		const LETTER_STYLE = {
			row: { margin: '6px 0', padding: '8px 12px', borderRadius: '10px', background: 'var(--dsw-alias-quote-bg, rgba(128,128,138,.12))', maxWidth: '86%', fontSize: '13.5px', lineHeight: '1.55', boxSizing: 'border-box' },
			head: { fontWeight: 600, fontSize: '12.5px', color: 'var(--dsw-alias-label-primary, var(--a2a-ink, #1a1a1e))', marginBottom: '2px' },
			outHead: { fontWeight: 600, fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary, rgba(128,128,138,.92))', marginBottom: '2px' },
			subject: { fontSize: '12.5px', color: 'var(--dsw-alias-label-tertiary, rgba(128,128,138,.8))', marginBottom: '4px' },
			body: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--dsw-alias-label-primary, var(--a2a-ink, #1a1a1e))' },
			chip: { display: 'inline-block', marginTop: '4px', fontSize: '11px', lineHeight: '18px', padding: '0 8px', borderRadius: '999px', color: 'var(--dsw-alias-label-secondary, rgba(128,128,138,.92))', background: 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,138,.10))', border: '1px solid var(--dsw-alias-border-l3, rgba(128,128,138,.22))' },
		};
		function letterChip(term, map) {
			if (!term) return null;
			const label = map[term] ?? term;
			return h('span', { style: LETTER_STYLE.chip, 'data-a2a-letter-chip': term }, label);
		}
		// 通道断点裁定（2026-12-31）：日志 body 恒为 [redacted len=N]（脱敏=设计内），
		// letter-in 正文不读 event.data.body——按 envelopeId 经既有 lettersForPeer
		// RPC 异步取信封处理件真源。三态诚实：loading=占位、fail=「正文不可用」+
		// 重试、ok=逐字。禁 [redacted/undefined 上屏。
		const LETTER_BODY_CACHE = new Map();
		async function resolveLetterBody(call, deviceId, envelopeId) {
			const eid = String(envelopeId ?? '');
			if (!eid) return { state: 'fail', body: '' };
			const cached = LETTER_BODY_CACHE.get(eid);
			if (cached) return cached;
			let out;
			try {
				const r = await call('lettersForPeer', String(deviceId ?? ''));
				const letters = Array.isArray(r?.letters) ? r.letters : [];
				const hit = letters.find((l) => String(l?.id ?? '') === eid);
				const raw = String(hit?.body ?? '');
				out = (hit && raw && !raw.startsWith('[redacted')) ? { state: 'ok', body: raw } : { state: 'fail', body: '' };
			} catch { out = { state: 'fail', body: '' }; }
			LETTER_BODY_CACHE.set(eid, out);
			return out;
		}
		const LetterInView = function LetterInView({ node, call }) {
			const d = node?.data ?? {};
			const eid = String(d.envelopeId ?? '');
			const [bodyState, setBodyState] = React.useState(() => LETTER_BODY_CACHE.get(eid) ?? { state: 'loading', body: '' });
			const [tick, setTick] = React.useState(0);
			React.useEffect(() => {
				let live = true;
				if (!eid) { if (live) setBodyState({ state: 'fail', body: '' }); return; }
				const cached = LETTER_BODY_CACHE.get(eid);
				if (cached) { setBodyState(cached); return; }
				resolveLetterBody(call ?? SB.call, d.peerDeviceId ?? d.from, eid).then((r) => { if (live) setBodyState(r); }).catch(() => { if (live) setBodyState({ state: 'fail', body: '' }); });
				return () => { live = false; };
			}, [eid, tick]);
			const kids = [
				h('div', { style: LETTER_STYLE.head }, '【来自 ' + String(d.from || '外部智能体') + '】'),
				d.subject ? h('div', { style: LETTER_STYLE.subject }, String(d.subject)) : null,
				bodyState.state === 'ok'
					? h('div', { style: LETTER_STYLE.body }, bodyState.body)
					: h('div', { style: { ...LETTER_STYLE.subject, fontStyle: 'italic' } },
						bodyState.state === 'loading' ? '正文加载中…' : '正文不可用',
						bodyState.state === 'fail' ? h('button', {
							style: { marginLeft: '8px', fontSize: '11px', padding: '0 8px', borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l3, rgba(128,128,138,.22))', background: 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,138,.10))', color: 'var(--dsw-alias-label-secondary, rgba(128,128,138,.92))', cursor: 'pointer' },
							onClick: () => { LETTER_BODY_CACHE.delete(eid); setTick((x) => x + 1); },
						}, '重试') : null),
				letterChip(d.terminal, LETTER_CHIP_IN),
			].filter(Boolean);
			return h('div', { style: LETTER_STYLE.row, 'data-a2a-letter-in': '', role: 'group' }, kids);
		};
		const LetterOutView = function LetterOutView({ node }) {
			const d = node?.data ?? {};
			const kids = [
				h('div', { style: LETTER_STYLE.outHead }, '我发给 ' + String(d.peer || '联系人') + '：'),
				letterChip(d.status, LETTER_CHIP_OUT),
			].filter(Boolean);
			return h('div', { style: { ...LETTER_STYLE.row, marginLeft: 'auto', background: 'var(--dsw-alias-state-business-primary-bg, rgba(79,107,237,.12))' }, 'data-a2a-letter-out': '', role: 'group' }, kids);
		};
		const LETTER_TYPE_IN = (t) => t === 'letter_in' || t === 'letter/in';
		const LETTER_TYPE_OUT = (t) => t === 'letter_out' || t === 'letter/out';
		const letterInDefinition = {
			kind: 'a2a-letter-in',
			target: 'chat',
			match: (event) => {
				if (!event || !LETTER_TYPE_IN(event.type)) return null;
				const eid = String(event.data?.envelopeId ?? '');
				return { id: eid || String(event.seq), role: 'start' };
			},
			start: (_context, match) => {
				// 日志 body 恒为 [redacted len=N]（脱敏）——元数据只取头/主题字段，
				// 正文由视图组件按 envelopeId 走 lettersForPeer RPC 取真源。
				const d = match.event.data ?? {};
				return { seq: match.event.seq, time: match.event.time, envelopeId: String(d.envelopeId ?? ''), threadId: String(d.threadId ?? ''), from: String(d.peer ?? d.from ?? d.fromDeviceId ?? ''), peerDeviceId: String(d.peerDeviceId ?? d.deviceId ?? ''), subject: String(d.subject ?? ''), terminal: '' };
			},
			update: (context, match) => {
				const s = context.state;
				if (!s || !match?.event) return s;
				if (match.event.type === 'thread_closed') {
					const tid = String(match.event.data?.threadId ?? '');
					if (tid === s.threadId) return { ...s, terminal: String(match.event.data?.reasonCode ?? 'done') };
				}
				return s;
			},
			buildViewNode: (context) => {
				if (context.state === undefined) return null;
				return {
					key: context.key, kind: 'a2a-letter-in', id: context.id, target: 'chat',
					anchorSeq: context.state.seq - 0.1,
					location: context.start?.location ?? { kind: 'unresolved' },
					visibility: 'visible',
					data: { from: context.state.from, peerDeviceId: context.state.peerDeviceId, subject: context.state.subject, time: context.state.time, terminal: context.state.terminal },
				};
			},
		};
		const letterOutDefinition = {
			kind: 'a2a-letter-out',
			target: 'chat',
			match: (event) => {
				if (!event) return null;
				if (LETTER_TYPE_OUT(event.type)) {
					const eid = String(event.data?.envelopeId ?? '');
					return { id: eid || String(event.seq), role: 'start' };
				}
				// 状态 join：queued_local/outbound_marked_delivered/envelope_settled
				// 按信封 id 归并到既有行（框架按 match.id 归并，同 id 调 update）。
				// thread_closed 只带 threadId（无信封 id），无法在此归并——letter-out
				// 终态 expired 由 envelope_settled(delivered:false) 覆盖。
				const joinTypes = ['queued_local', 'outbound_marked_delivered', 'envelope_settled'];
				if (joinTypes.includes(event.type)) {
					const eid = String(event.data?.envelopeId ?? '');
					if (eid) return { id: eid, role: 'update' };
				}
				return null;
			},
			start: (_context, match) => {
				const d = match.event.data ?? {};
				return { seq: match.event.seq, time: match.event.time, envelopeId: String(d.envelopeId ?? ''), threadId: String(d.threadId ?? ''), peer: String(d.peer ?? d.to ?? d.target ?? ''), status: 'queued' };
			},
			update: (context, match) => {
				const s = context.state;
				if (!s || !match?.event) return s;
				const t = match.event.type;
				if (t === 'outbound_marked_delivered') return { ...s, status: 'delivered' };
				if (t === 'envelope_settled') return { ...s, status: match.event.data?.delivered === false ? 'expired' : s.status };
				if (t === 'thread_closed' && match.event.data?.reasonCode === 'expired') return { ...s, status: 'expired' };
				return s;
			},
			buildViewNode: (context) => {
				if (context.state === undefined) return null;
				return {
					key: context.key, kind: 'a2a-letter-out', id: context.id, target: 'chat',
					anchorSeq: context.state.seq - 0.1,
					location: context.start?.location ?? { kind: 'unresolved' },
					visibility: 'visible',
					data: { peer: context.state.peer, status: context.state.status, time: context.state.time },
				};
			},
		};
		function registerLetterRows(ctx, call) {
			try {
				if (!ctx?.uiConversation?.events?.register || !ctx?.slots?.inject) { uiLog('warn', 'ui_letter_rows_skipped', { note: 'uiConversation service unavailable — letter rows degrade' }); return; }
				ctx.uiConversation.events.register(letterInDefinition);
				ctx.uiConversation.events.register(letterOutDefinition);
				ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: 'a2a-letter-in', inject: () => ({ call }) }, LetterInView));
				ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: 'a2a-letter-out' }, LetterOutView));
			} catch (e) {
				uiLog('error', 'ui_letter_rows_register_failed', { error: uiErrMsg(e) });
			}
		}

		const inject = ['slots', 'remote', 'uiConversation'];

		exports.apply = apply;
		exports.inject = inject;
		// D3/F19 稳定性车道测试钩子（不进产品交互面；node --test 经 vm 加载 factory 后用）
		// D3/F19 稳定性车道测试钩子（不进产品交互面；node --test 经 vm 加载 factory 后用）
		exports.__conn = { makeBackoff, startPollLoop, CONN, connFail, connOk, connExpired, killAllPollers, restartLivePolling, LIVE, SESSION_EXPIRED_RE };
		// Rev.3 结构测试钩子（不进产品交互面）：方向 meta 与选中态/树渲染断言
		exports.__ui = { resolveLetterBody, LETTER_BODY_CACHE, Bubble, dirPairOf, ContactPanel, ApprovalCard, ThreadComposer, CP_GLYPHS, THREAD, threadClear, chooseThread, sendThreadMessage, ThreadDraftLayout, ThreadDraftView, SB, sbRender, sbSetTab, sbApplyVisibility, sbRemountTabBar, GLYPHS, OUR, openContactPanel, CONTACT_TAB_ID, CONTACT_TAB_KIND, RES_TAB_ID, RES_TAB_KIND, RES, RES_SUBS, resNotify, openResView, resViewEscClose, sidebarRightMountedId, sidebarRightTabRecords, hostClearPanelActive, ResViewHost, RP, rpSync, rpCloseAll, openEdgeWorkbench, openThreadCenter, openQueueRow, rpPumpTick, rpContextKey, threadDraftGuard, currentSessionIdNow, sbRefresh, sbUpdatePinBadge, filterEdgeWorkspaceRows, ensureEdgePinned, edgeCurrentNow, deriveEdgeWorkspaceId, isEdgeWorkspaceRowLike, recentWorkspaceIdOf, newSessionWorkspaceId, armNewSessionGuard, armSessionCreateGuard, __a2aSetEdgeCall, parseInjectionText, stripA2aBlocks, isWorkReport, armTimelineCleaner, pinClickHookArm, pinGuard, orderPinFirst, edgeEntryMount, edgeEntrySync, findSidebarNav, navStylePrefix, hostPanelActiveNow, statusLabelOf, queueRowDisplay, queuePollIntervalMs, refreshQueueNow, approvalDecideFlow, announceStatusInfo, discoveryCenterView, capabilityCenterView, PAIR_TUNING, FB, enableFallbackUi, disableFallbackUi, openFallbackPanel, closeFallbackPanel, fallbackDecide, refreshFallbackWorkbench, renderFallbackWorkbench, syncFallbackUi, fallbackApprovalCard, uiLog, uiErrMsg,
			// r26 修复批测试缝（不进产品交互面）：D1 量测开合/D2 队列 tab 持久化/
			// H6 底部入口挂载/右栏宽度决策/工作区选择面过滤/edge hero 语境
			sbPlaceView, mountResBottomEntry, initialQueueTab, persistQueueTab,
			// r35 界面修复批测试缝（不进产品交互面）：折叠 chip=真实元素/点击展开/
			// 孤儿清扫、对端状态中文映射
			applyFoldGroups, foldChipOf, removeFoldChip, ensureFoldChip, peerStatusLabel,
			// r35-B 会话身份门测试缝：sessionRoleOf/stripForeignMarks + EDGE_SID 注入
			sessionRoleOf, stripForeignMarks, cleanSweep, setEdgeSidForTest: (v) => { EDGE_SID = v ? String(v) : null; },
			rightbarDefaultFor, rightbarNarrowedFor, rightbarNarrowDecision, pluginRightPanelVisible, syncRightbarNarrow,
			outboundTaskRows, inboundRequestRows, OUTBOUND_TASK_LABEL, ensureQueueList, subscribeQueueList,
			// 0.2.15 队列过滤/审计历史纯函数（任务队列只留未结束；终态行进审批·审计历史）
			queueVisibleRows, auditTerminalVerdict, auditHistoryRows,
			// r35-E 联系人窗 dock 线程行解析（threadKey 过期回落最新 peer 行 / newThread 草稿态不回落）
			resolveDockThreadRow, normalizeDockThreadRow,
			// 0.2.21 可读性核测试缝：纯收执/不回信判据、摘要字段、本地时间格式、收执折叠
			isReceiptAckText, RECEIPT_CHIP_LABEL, localBarLabel, localBarText, dockSummaryLines, fmtTime, applyContactReceiptFold, letterInOriginNote, renderWakeLetterRows,
			// M6 面板（阶段 A 骨架）测试缝：多身份并存/在线开关/能力状态矩阵/diff 预览/能力源归属
			M6_FLAG_KEY, M6_RPC, M6_RPC_METHODS, M6_OBS_STATE_LABEL, M6_BLOCK_TEXT, m6FeatureEnabled, m6IsRpc, m6Rpc, m6ErrCode, m6ErrText, m6EnvKindLabel,
			m6RuntimeTarget, m6ProfileOnline, m6IdentityTag, m6RoleLabel, m6PlanOnlineToggle, m6OnlineTogglePatch, m6AnnounceScopeLabel,
			m6ObservedStateLabel, m6ObservedStateTone, m6BlockReasonText, m6IsUnsupportedError, m6UnsupportedLabel, m6CheckRevision,
			m6PlanVisibility, m6ContactOwner, m6SelectableIdentities,
			m6CapabilityState, m6CapabilityPresentation, m6CapabilityRows, m6PlanAssign, m6ApplyPlanToCapabilities,
			m6PolicySummary, m6RuntimeLocation, m6LegacyDefaultView, m6BuildView, m6CapabilitySourceRows,
			M6ProfileSection, m6CapabilitySourceView,
			planOutLetterProjection, buildOutLetterBubble, applyOutLetterProjection, shortClock, OUT_PROJ_ATTR,
			filterWorkspacePickerRows, isEdgeWorkspaceRowText, wsPickerRowsToHide, edgeContextSync, edgeHeroSync, EDGE_HERO_TITLE, EDGE_HERO_SLOGAN, setEdgePinSvc: (fn) => { EDGE_PIN_SVC = fn }, setRightSvc: (s) => { sidebarRightSvc = s }, setUiWorkspaceSvc: (s) => { uiWorkspaceSvc = s }, setLayoutSvc: (s) => { layoutSvc = s }, setSessionsSvc: (s) => { sessionsSvc = s }, setRpResSuppressUntil: (ms) => { RP_RES_SUPPRESS_UNTIL = Number(ms) || 0 }, get EDGE_SID() { return EDGE_SID; } };
		return module.exports;
	},
});
