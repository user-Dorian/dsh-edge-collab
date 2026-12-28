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

		// P2.5 (#2/#6): Atlas 原生侧栏按钮 id（panellist 挂载）。旧通讯录/队列面板
		// 已随 #3 旧 UI 下线摘除（D6 死代码清理：PANEL_ID/QUEUE_PANEL_ID/
		// CENTER_PANEL_ID 常量与其 exports 一并删除）。
		const ATLAS_ENTRY_ID = 'a2a-atlas';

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
			const schedule = (ms) => { if (!dead) timer = setTimeout(tick, ms); };
			const tick = async () => {
				if (dead || CONN.expired) return;
				try {
					const r = await fn();
					bf.reset();
					connOk(id);
					if (onResult) onResult(r);
					schedule(intervalMs);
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
  --a2a-warn:var(--dsw-alias-state-warn-primary,#f59e0b); --a2a-warn-bg:var(--dsw-alias-state-warn-secondary,#f7ad31);
  --a2a-info:var(--a2a-accent); --a2a-info-bg:var(--a2a-quote-bg);
  --a2a-dim:var(--a2a-muted); --a2a-dim-bg:var(--a2a-quote-bg);
  --a2a-e1:none;
}
.a2a-badge{flex:none;min-width:16px;text-align:center;background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary-inverted,var(--dsw-alias-label-primary-foreground,#fff));border-radius:999px;font-size:10px;line-height:16px;padding:0 4px;font-weight:700}
/* W2 双 tab（插件增件：贴原生 tab 视觉语言 wSkVaW_tab——13px/500、2px 底条激
   活显色；真源 harvest §2。如实增件，不假托真件 class。） */
.a2a-tabs{display:flex;gap:16px;padding:6px 8px 0 8px}
.a2a-tab{min-height:25px;background:none;border:none;color:var(--dsw-alias-label-tertiary);cursor:pointer;padding:0 0 9px;font-size:13px;font-weight:500;line-height:16px;position:relative;font-family:inherit}
.a2a-tab::after{content:"";background:none;border-radius:2px;height:2px;position:absolute;bottom:-1px;left:0;right:0}
.a2a-tab:hover{color:var(--dsw-alias-label-secondary)}
.a2a-tab[data-active="1"]{color:var(--dsw-alias-state-business-primary)}
.a2a-tab[data-active="1"]::after{background:var(--dsw-alias-state-business-primary)}
/* 「智能体会话」视图：自有容器（fixed 覆盖 regionArea 量测区，卸载/隐藏即还
   原，零原生节点触碰——B/C/A2/A4 手法废弃）。内部结构=原生真件 class
   （bhn1Oq_list/groupSection + YDXeBa_projectRow/sessionRow），样式由页面原生
   stylesheet 承载；此处只补限高滚动（Rev.2.5g）与底色。 */
.a2a-agentview{position:fixed;display:none;flex-direction:column;overflow:hidden;background:var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base));z-index:6}
.a2a-agentview[data-open="1"]{display:flex}
.a2a-agentview .bhn1Oq_list{max-height:42vh;overflow-x:hidden;scrollbar-width:thin}
.a2a-agentview .bhn1Oq_fade{display:none}
/* W4 资源中心置底（真件 panelRow class+置灰态；仅智能体视图内渲染） */
.a2a-res{padding:4px 2px 8px;border-top:.5px solid var(--dsw-alias-border-l3)}
.a2a-res .hHd-Xa_panelRow{min-height:30px;padding:5px 8px;font-size:13px}
.a2a-res .hHd-Xa_panelRow[data-disabled="1"]{color:var(--dsw-alias-label-caption);cursor:default}
.a2a-res .hHd-Xa_panelRow[data-disabled="1"]:hover{background:none}
/* W5/W6 联系人线程中区（条件挂载：选中即挂、清除即卸，零残留）。
   骨架对齐原生 wSkVaW_header/viewArea 版式；气泡=Rev.2.5i chat 流。 */
.a2a-tv{position:fixed;display:flex;flex-direction:column;overflow:hidden;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);z-index:30}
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
/* 中区提示页（Rev.2.5m 矩阵：智能体会话 tab·无选中=提示页，只读、无
   composer、禁止残留上一语境内容——含原生会话本体） */
.a2a-cprompt{position:fixed;display:none;flex-direction:column;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);z-index:29}
.a2a-cprompt[data-open="1"]{display:flex}
/* 资源中心管理视图（Rev.2.5m 矩阵：管理项点击=中区对应管理视图；P3 前=
   诚实空态页；右侧不出面板；Esc 返回） */
.a2a-mv{position:fixed;display:none;flex-direction:column;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);z-index:31}
.a2a-mv[data-open="1"]{display:flex}
.a2a-mv-head{display:flex;align-items:center;gap:10px;padding:14px 24px 10px;border-bottom:.5px solid var(--dsw-alias-border-l3);flex:none}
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
/* 右栏：联系人三 tab 面板 + Atlas 工作台（宿主=原生 sidebarRightTabs，样式 token 化） */
.a2a-cp{height:100%;display:flex;flex-direction:column;overflow:hidden;background:var(--a2a-surface);color:var(--a2a-ink);font-size:13px}
.a2a-cp-head{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--a2a-border-muted);flex:none}
.a2a-cp-head .a2a-cp-title{font-size:14px;font-weight:700;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.a2a-cp-head button{border:1px solid var(--a2a-border);background:var(--a2a-surface);border-radius:8px;padding:3px 10px;font-size:12px;cursor:pointer;color:var(--a2a-ink);min-height:24px}
.a2a-cp-body{flex:1;overflow-y:auto;padding:10px 14px}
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
/* Atlas 工作台 (右栏原生 tab 体, R8/R9 三块) */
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

		function fmtTime(ts) {
			if (!ts) return '—';
			return String(ts).replace('T', ' ').slice(0, 19);
		}

		// 展示名（2026-12-22 名字纪律：联系人不得一律显示「对端智能体」，裸 id
		// 也不上屏）：displayName（沙箱系统/registry 下发，插件只消费不自报）→
		// registry 代号（c.name）→ 可读模板名 → 「agent-<沙箱尾6>」。内部 id
		// （沙箱尾码 / 引擎模板 id）不上标题行。昵称截断至 20 字符防卡片撑爆。
		// 纯显示层：缺字段时逐级回退，不触碰目录/寻址/消息逻辑。
		// D4: 我方侧显示名（config displayName，缺省 'Atlas'）——uiConfig RPC
		// 启动拉取落到 OUR.label；此前渲染一律用缺省值。
		const OUR = { label: 'Atlas' };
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
									if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendDraft(); return; }
									// 输入态 Esc：第一按=退出输入焦点（原生输入框惯例），焦点
									// 离开输入框后的下一按才命中文档级「清除选中」监听。
									if (e.key === 'Escape') { e.currentTarget.blur(); }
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
										h('button', { className: '_7KE1Ra_trigger', type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', title: '承办方模型 · 由 Atlas 决定', onClick: () => { /* 模型选择由承办方 Atlas 侧决定（契约阶段定交互） */ } },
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

		// Atlas 侧栏按钮（P2.5 #2 用户裁决）：从「tab 之上 DOM 置顶条目」迁到原生
		// 侧栏按钮列成员（panellist 容器内注入，排首位）。徽标语义不变=待办数
		// （sbUpdatePinBadge 沿用，5s LIVE 轮询数据源）；点击=开工作台 tab + 中区
		// Atlas 会话态（#5）。旧 DOM 置顶条目（data-a2a-atlas-pin）已摘除。
		// W1 Atlas 独立首行（Rev.2.5 终裁：插件按钮行上方独立一行；真件 panelRow
		// class + 真件 glyph（live-glyphs.json accountDots）+ 待办徽标）。additive：
		// 只插入自有按钮，不重排原生成员。
		function injectAtlasEntry(call) {
			let tries = 0;
			const attach = () => {
				tries += 1;
				try {
					const host = document.querySelector('[data-slot="sidebar.panellist"]');
					if (!host) return false;
					// 独立整行：slot 元素深嵌在原生「插件」行的 panelGlyph 内，直接用其
					// parent 会把按钮塞进图标位（96px 半行、与原生行重叠）。锚点取
					// 最近的原生行（.hHd-Xa_panelRow），插到该行之前=父容器层级的
					// 完整一行（与 新会话/插件/自动化任务 同级同宽）。
					const row = host.closest('.hHd-Xa_panelRow') || host;
					const anchorParent = row.parentElement;
					let btn = anchorParent.querySelector(':scope > [data-a2a-atlas-entry]');
					if (!btn) {
						btn = sbEl('button', 'hHd-Xa_panelRow a2a-scope');
						btn.setAttribute('data-a2a-atlas-entry', '');
						btn.type = 'button';
						btn.title = OUR.label + ' — 对外智能体工作台与协作会话';
						const glyph = sbEl('span', 'hHd-Xa_panelGlyph');
						glyph.innerHTML = GLYPHS.accountDots;
						const gsvg = glyph.querySelector('svg');
						if (gsvg) { gsvg.setAttribute('width', '16'); gsvg.setAttribute('height', '16'); }
						btn.appendChild(glyph);
						const nameEl = sbEl('span', 'hHd-Xa_panelTitle hHd-Xa_wide a2a-pin-name', OUR.label);
						btn.appendChild(nameEl);
						const badgeEl = sbEl('span', 'a2a-badge');
						badgeEl.setAttribute('data-a2a-atlas-badge', '');
						badgeEl.style.display = 'none';
						btn.appendChild(badgeEl);
						btn.addEventListener('click', () => { openAtlas(call); });
						// 独立首行 = 原生「插件」行之前（用户指定位置，整行宽）
						anchorParent.insertBefore(btn, row);
					}
					return true;
				} catch { return false; }
			};
			if (!attach()) {
				const t = setInterval(() => { if (attach() || tries > 40) clearInterval(t); }, 500);
				try { t.unref?.(); } catch { /* browser timers lack unref */ }
			}
			liveSubscribe(() => sbUpdatePinBadge());
			sbUpdatePinBadge();
		}

		// D4: uiConfig 晚到时刷新 Atlas 首行静态 DOM（React 区下次渲染自然生效）。
		function refreshAtlasEntryLabel() {
			try {
				const btn = document.querySelector('[data-a2a-atlas-entry]');
				if (btn) btn.title = OUR.label + ' — 对外智能体工作台与协作会话';
				const nameEl = document.querySelector('[data-a2a-atlas-entry] .a2a-pin-name');
				if (nameEl) nameEl.textContent = OUR.label;
			} catch { /* never break the host sidebar */ }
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
		};
		const THREAD = { deviceId: null, threadKey: null, displayName: null, subject: null };
		// Atlas 原生会话窗打开态（Rev.2.5m）：true=中区由原生 Atlas 会话承载，
		// 提示页让位；任何选中/切 tab 复位。
		let ATLAS_OPEN = false;
		// Rev.2.5m Row 6（F5 修复）：Atlas 选中态 Esc = 唯一退出路径——清选中、
		// 中区回用户会话语境（原生本体）、右栏全关、高亮清。实现=sbSetTab('user')
		//（其分支已做全套复位）。管理视图叠开时 Esc 归管理视图；输入态不抢。
		let ATLAS_ESC = null;
		function atlasEscOff() {
			if (ATLAS_ESC) { document.removeEventListener('keydown', ATLAS_ESC); ATLAS_ESC = null; }
		}
		function threadClear() {
			THREAD.deviceId = null; THREAD.threadKey = null; THREAD.displayName = null; THREAD.subject = null;
			unmountThreadView();
			ATLAS_OPEN = false;
			atlasEscOff();
			applyAtlasSel(false);
			// Rev.2.5m 矩阵：智能体会话 tab + 无选中 = 中区提示页（只读、无
			// composer）——选中清零后回到提示页而不是残留任何会话内容。
			if (SB.tab === 'agent' && !ATLAS_OPEN) mountCenterPrompt();
			rpSync();
		}
		// ── 右栏生命周期管理器（Rev.2.5m 矩阵逐格验收，A2 修复 F1/F3/F4）──────
		// 仅两个语境拥有我方右栏 tab：Atlas 语境 = 工作台；线程语境 = 联系人
		// 三 tab。其余语境（提示页 / 用户会话原生会话 / 中区管理视图）一律全关
		// ——顶部原生 tab 条的 chip 一并不残留。语境切换钩子统一收口到 rpSync。
		const RP = { ready: false }; // 右栏 tab 类型+body 注册完成（注入竞速窗口内为 false）
		function rpCloseAll() {
			try {
				const svc = sidebarRightSvc;
				if (!svc || typeof svc.closeIn !== 'function') return false;
				const sessionId = typeof svc.mounted?.getSnapshot === 'function' ? svc.mounted.getSnapshot() : null;
				if (!sessionId) return false;
				const tabs = typeof svc.openTabs?.getSnapshot === 'function' ? svc.openTabs.getSnapshot() : [];
				let closed = 0;
				for (const t of (Array.isArray(tabs) ? tabs : [])) {
					if (t?.sessionId !== sessionId) continue;
					if (t?.kind === ATLAS_TAB_KIND || t?.kind === CONTACT_TAB_KIND) {
						try { svc.closeIn(sessionId, t.tabId); closed += 1; } catch { /* single-tab failure keeps others */ }
					}
				}
				return closed > 0;
			} catch { return false; }
		}
		function rpSync() {
			try {
				if (ATLAS_OPEN) { openAtlasWorkbench(); return; }
				if (SB.tab === 'agent' && THREAD.deviceId && THREAD.threadKey) { openContactPanel(THREAD.deviceId); return; }
				rpCloseAll();
			} catch { /* never break the host sidebar */ }
		}
		// Atlas 首行选中态（Rev.2.5m 矩阵：点击 Atlas 行=原生选中高亮）。真件
		// 机制=活体取证 class hHd-Xa_panelActive（原生行点击后由宿主添加）。
		function applyAtlasSel(on) {
			try {
				const btn = document.querySelector('[data-a2a-atlas-entry]');
				if (btn) btn.classList.toggle('hHd-Xa_panelActive', Boolean(on));
			} catch { /* never break the host sidebar */ }
		}
		// Atlas 打开（Rev.2.5h 结构性复用 + Rev.2.5m 矩阵）：树选中清空 + Atlas
		// 行原生高亮 + tab 保持 + 中区=Atlas 原生会话窗（可交互）+ 右栏工作台。
		// ATLAS_OPEN 抑制提示页（此时中区=原生 Atlas 会话本体）。
		function openAtlas(call) {
			threadClear();
			ATLAS_OPEN = true;
			unmountCenterPrompt();
			applyAtlasSel(true);
			atlasEscOff();
			ATLAS_ESC = (e) => {
				if (e.key !== 'Escape' || e.isComposing) return;
				// 实测补正：Atlas 会话打开后原生 composer（contentEditable）默认持有
				// 焦点——按输入态守卫会把 Row 6 的 Esc 整个吞掉，所以这里不设
				// input/contentEditable 守卫，只让 IME 组合中的 Esc 归输入法。
				if (MV_HOST) return; // 管理视图叠开时 Esc 归管理视图（其监听负责关闭并恢复）
				sbSetTab('user'); // Row 6：中区回用户会话语境（原生本体），右栏全关，高亮清
			};
			document.addEventListener('keydown', ATLAS_ESC);
			// Rev.2.5m：右栏=工作台（一点即出——RP.ready 前有界重试，F2 修复）
			try { rpSync(); } catch { /* workbench degrades */ }
			// Rev.2.5n：openSession 的目标=且只是 Atlas 专属会话（钉存
			// a2a-state.json，跨重启同 sessionId；禁止借用自动应答会话）。
			// 实测补正（2026-12-28）：宿主新建的会话要等客户端会话清单首次刷新
			// 后 retain 才成功——导航落地前按 1s 步长重试（读到 dsh.sessions.current
			// =sid 即停），10 次到顶如实 warn，不弹假窗。
			try {
				call('atlasSession').then((s) => {
					const sid = s?.sessionId ?? null;
					if (!sid) return;
					const opened = () => {
						try { return String(JSON.parse(localStorage.getItem('dsh.sessions.current') ?? '{}').sessionId ?? '') === String(sid); } catch { return false; }
					};
						const tryOpen = (attempt) => {
						// 导航落地后原生 reveal 会收起右栏面板——此时语境仍是 Atlas，
						// 重跑 rpSync 把工作台带回来（矩阵 Row1：右栏=工作台）。
						if (opened()) { rpSync(); return; }
						try {
							if (uiWorkspaceSvc?.openSession) uiWorkspaceSvc.openSession(sid);
							else if (sessionsSvc?.open) sessionsSvc.open(sid);
						} catch (e) { /* retain 竞速：下一拍重试 */ }
						if (attempt < 10) setTimeout(() => tryOpen(attempt + 1), 1000);
						else console.warn('[a2a] atlas session open did not land: ' + String(sid).slice(0, 28) + ' (workspace list lag?)');
					};
					tryOpen(0);
				}).catch(() => { /* 数据不可达时只开工作台，不弹假窗 */ });
			} catch { /* routing degrades */ }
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
				fn: () => call('queueList'),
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
			ok: { bg: 'var(--a2a-ok-bg)', fg: 'var(--a2a-ok)', label: '已连接' },
			degraded: { bg: 'var(--a2a-warn-bg)', fg: 'var(--a2a-warn)', label: '重连中' },
			lost: { bg: 'var(--a2a-danger-bg)', fg: 'var(--a2a-danger)', label: '已断开' },
			expired: { bg: 'var(--a2a-danger-bg)', fg: 'var(--a2a-danger)', label: '会话已过期' },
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
			queued: { bg: 'var(--a2a-warn-bg)', fg: 'var(--a2a-warn)', label: '排队中' },
			running: { bg: 'var(--a2a-info-bg)', fg: 'var(--a2a-info)', label: '处理中' },
			receipt: { bg: 'var(--a2a-warn-bg)', fg: 'var(--a2a-warn)', label: '等回执' },
			done: { bg: 'var(--a2a-ok-bg)', fg: 'var(--a2a-ok)', label: '已完成' },
			expired: { bg: 'var(--a2a-warn-bg)', fg: 'var(--a2a-warn)', label: '已过期' },
			aborted: { bg: 'var(--a2a-danger-bg)', fg: 'var(--a2a-danger)', label: '已中止' },
			failed: { bg: 'var(--a2a-danger-bg)', fg: 'var(--a2a-danger)', label: '失败' },
		};
		const QUEUE_TODO_STATES = new Set(['queued', 'running', 'receipt']);
		const QUEUE_CLOSED_STATES = new Set(['done', 'expired', 'aborted', 'failed']);
		const SOURCE_HUMAN_STYLE = { bg: 'var(--a2a-dim-bg)', fg: 'var(--a2a-dim)' };
		const SOURCE_PEER_STYLE = { bg: 'var(--a2a-info-bg)', fg: 'var(--a2a-info)' };

		// 队列行 → 面板路由: 对端来源=切通讯录并选中该对端; 人类/本侧来源=dsh
		// session 跳转（台账有 sessionId 时），无 session 或跳转失败 → 退化打开
		// 该线程所属联系人的对话视图。通讯录面板未挂载时请求落 pending，挂载即消费。
		const PANEL_ROUTE = { pendingContact: null, subs: new Set() };
		let sidebarRightSvc = null; // dsh 原生右栏导航面（openTab/closeIn）
		let layoutSvc = null;
		let sessionsSvc = null;
		let uiWorkspaceSvc = null; // dsh 原生会话导航 (uiWorkspace.openSession)
		function requestContactOpen(deviceId) {
			PANEL_ROUTE.pendingContact = { deviceId, at: Date.now() };
			for (const fn of PANEL_ROUTE.subs) { try { fn(PANEL_ROUTE.pendingContact) } catch { /* subscriber errors never break routing */ } }
		}
		function openSessionView(sessionId) {
			try {
				if (!sessionId) return false;
				// uiWorkspace.openSession = dsh 原生「选中会话并展示其 Conversation」
				// 导航动作(与用户点会话树同一行为); sessions.open 为旧通道兜底
				if (uiWorkspaceSvc?.openSession) {
					uiWorkspaceSvc.openSession(sessionId);
					try { layoutSvc?.selectPanel?.(null); } catch { /* conversation not selectable */ }
					return true;
				}
				if (sessionsSvc?.open) {
					sessionsSvc.open(sessionId);
					try { layoutSvc?.selectPanel?.(null); } catch { /* conversation not selectable */ }
					return true;
				}
				return false;
			} catch { return false; }
		}


		function useQueue() {
			const [data, setData] = React.useState(LIVE.queue);
			React.useEffect(() => liveSubscribe(() => setData(LIVE.queue)), []);
			return data; // 全量 queueList 响应（items + ledgerOk/…）；失败面走 CONN/ConnBanner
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
			pending: { bg: 'var(--a2a-warn-bg)', fg: 'var(--a2a-warn)', label: '待审批' },
			approved: { bg: 'var(--a2a-ok-bg)', fg: 'var(--a2a-ok)', label: '已批准' },
			rejected: { bg: 'var(--a2a-danger-bg)', fg: 'var(--a2a-danger)', label: '已拒绝' },
			expired: { bg: 'var(--a2a-dim-bg)', fg: 'var(--a2a-dim)', label: '已过期' },
			cancelled: { bg: 'var(--a2a-dim-bg)', fg: 'var(--a2a-dim)', label: '已取消' },
			revoked: { bg: 'var(--a2a-danger-bg)', fg: 'var(--a2a-danger)', label: '已撤销' },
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
		const TREE_KEY = 'a2a-tree-expanded';
		const SB = {
			call: null, tab: 'user', tabUser: null, tabAgent: null,
			view: null, listEl: null, regionArea: null, tabBar: null, busy: false,
			lastIdx: null, lastDir: null,
			obs: null, ro: null,
			agentIds: new Set(), // 保留：队列路由/徽标口径消费（不触碰原生树）
		};
		function sbEl(tag, cls, text) {
			const el = document.createElement(tag);
			if (cls) el.className = cls;
			if (text != null) el.textContent = text;
			return el;
		}
		function expandedSet() { try { return new Set(JSON.parse(localStorage.getItem(TREE_KEY) ?? '[]')); } catch { return new Set(); } }
		function setExpanded(fn) { try { const s = expandedSet(); fn(s); localStorage.setItem(TREE_KEY, JSON.stringify([...s])); } catch { /* memory-only */ } }
		function sbSetTab(tab) {
			SB.tab = tab === 'agent' ? 'agent' : 'user';
			try { localStorage.setItem(SESSIONS_TAB_KEY, SB.tab); } catch { /* private mode */ }
			// Rev.2.5e：切回「用户会话」= 语境离开协作域——选中态清零（含条件挂载
			// 的中区线程视图卸载），中区交还原生本体。Rev.2.5m：提示页/Atlas 态
			// 同步复位（用户会话 tab 中区=原生本体，零插件面板）。
			if (SB.tab === 'user') {
				ATLAS_OPEN = false;
				atlasEscOff();
				applyAtlasSel(false);
				unmountCenterPrompt();
				closeCenterView();
				threadClear();
			} else if (!THREAD.threadKey && !ATLAS_OPEN) {
				// 智能体会话 tab + 无选中 = 提示页（矩阵行 2）
				mountCenterPrompt();
			}
			sbApplyVisibility();
			rpSync();
			if (SB.tab === 'agent') sbRefresh();
		}
		function sbApplyVisibility() {
			try {
				if (SB.tabUser) SB.tabUser.setAttribute('data-active', SB.tab === 'user' ? '1' : '0');
				if (SB.tabAgent) SB.tabAgent.setAttribute('data-active', SB.tab === 'agent' ? '1' : '0');
				if (SB.view) {
					if (SB.tab === 'agent') { sbPlaceView(); SB.view.setAttribute('data-open', '1'); }
					else SB.view.removeAttribute('data-open');
				}
			} catch { /* never break the host sidebar */ }
		}
		// 量测原生树区域矩形 → 自有 fixed 容器就位（只读量测，零原生写入）
		function sbPlaceView() {
			if (!SB.view) return;
			const ra = SB.regionArea;
			if (!ra) { SB.view.removeAttribute('data-open'); return; }
			const r = ra.getBoundingClientRect();
			if (r.width < 60 || r.height < 60) { SB.view.removeAttribute('data-open'); return; }
			SB.view.style.top = Math.round(r.top) + 'px';
			SB.view.style.left = Math.round(r.left) + 'px';
			SB.view.style.width = Math.round(r.width) + 'px';
			SB.view.style.height = Math.round(r.height) + 'px';
		}
		function sbRender(idx, dir) {
			if (!SB.listEl) return;
			const list = SB.listEl;
			list.textContent = '';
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
				list.appendChild(sbEl('div', 'bhn1Oq_sessionOverflowButton', idx ? '还没有外部智能体联系人——附近的智能体被发现/配对后会出现在这里（发现与配对随 P3 交付）。' : '联系人暂不可用——稍后自动重试。'));
				return;
			}
			const rows = [];
			for (const id of ids) {
				const c = contacts.get(id) ?? { deviceId: id };
				const agg = perPeer.get(id) ?? null;
				const recent = c.lastActivity ? isRecent(c.lastActivity) : false;
				const archived = Boolean(agg) && agg.active === 0 && !recent;
				rows.push({ id, c, agg, pending: pendingBy.get(id) ?? 0, archived, lastAt: agg?.lastAt ?? String(c.lastActivity ?? '') });
			}
			rows.sort((a, b) => String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? '')));
			const activeRows = rows.filter((r) => !r.archived);
			const archivedRows = rows.filter((r) => r.archived);
			const sessionRowsOf = (id) => ((idx?.items ?? []).filter((it) => it.peerDeviceId === id))
				.slice().sort((a, b) => String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? '')));
			const renderSessionRow = (it, contactTitle) => {
				const st = QUEUE_STATE_STYLE[it?.status] ?? { label: String(it?.status ?? '?') };
				const row = sbEl('div', 'YDXeBa_sessionRow');
				row.setAttribute('role', 'treeitem');
				row.setAttribute('data-selected', THREAD.threadKey && String(it?.threadKey ?? '') === String(THREAD.threadKey) ? '1' : '0');
				row.setAttribute('data-a2a-session', String(it?.threadKey ?? ''));
				row.style.setProperty('--dsh-workspace-indent', '24px');
				row.title = String(it?.subject ?? it?.threadKey ?? '') + ' · ' + st.label;
				row.appendChild(sbEl('span', 'YDXeBa_title', String(it?.subject ?? it?.threadKey ?? '(无主题)')));
				row.appendChild(sbEl('span', 'YDXeBa_time', st.label));
				row.addEventListener('click', () => {
					chooseThread({ deviceId: it.peerDeviceId, threadKey: String(it?.threadKey ?? ''), displayName: contactTitle, subject: String(it?.subject ?? '') });
				});
				return row;
			};
			const renderRow = (r) => {
				const section = sbEl('div', 'bhn1Oq_groupSection');
				const expanded = expandedSet().has(r.id);
				const row = sbEl('div', 'YDXeBa_projectRow');
				row.setAttribute('role', 'treeitem');
				row.setAttribute('aria-expanded', expanded ? 'true' : 'false');
				row.setAttribute('data-a2a-contact', r.id);
				row.title = displayTitle(r.c) + (r.agg ? ' · ' + r.agg.total + ' 条协作会话' : '');
				const slotFolder = sbEl('span', 'YDXeBa_slot YDXeBa_folder');
				slotFolder.innerHTML = GLYPHS.folder;
				row.appendChild(slotFolder);
				const slotChevron = sbEl('span', 'YDXeBa_slot YDXeBa_chevron');
				slotChevron.innerHTML = GLYPHS.arrow;
				if (expanded) slotChevron.querySelector('svg')?.classList.add('YDXeBa_arrowOpen');
				row.appendChild(slotChevron);
				const text = sbEl('span', 'YDXeBa_projectText');
				text.appendChild(sbEl('span', 'YDXeBa_title', displayTitle(r.c)));
				row.appendChild(text);
				if (r.pending > 0) row.appendChild(sbEl('span', 'a2a-badge', String(r.pending > 99 ? '99+' : r.pending)));
				if (r.agg) row.appendChild(sbEl('span', 'YDXeBa_time', r.agg.total + ' 会话'));
				row.addEventListener('click', () => {
					// 文件夹节点点击 = 展开/收起（Rev.2.5g，展开状态记忆）
					const now = expandedSet();
					if (now.has(r.id)) { now.delete(r.id); setExpanded((s) => { s.delete(r.id); }); }
					else { now.add(r.id); setExpanded((s) => { s.add(r.id); }); }
					sbRefresh();
				});
				section.appendChild(row);
				if (expanded) {
					try {
						const title = displayTitle(r.c);
						// P3 复验加固：子行判据从「聚合计数」改为「实际行集」——agg>0
						// 但行集为空的不一致态（threadIndex 抖动/部分行被过滤）也曾把
						// 冷启动入口整个吞掉；以真实可渲染行为准。
						const rowsForPeer = sessionRowsOf(r.id);
						for (const it of rowsForPeer) section.appendChild(renderSessionRow(it, title));
						if (!rowsForPeer.length) {
							// P3 冷启动发起入口（验收 a：A 侧发起协作请求）：配对成功但还
							// 没有任何线程时，联系人下给出「发起新会话」——点击即开线程
							// 视图+composer（threadSend 以该键落首封信，账本行随后生成）。
							const none = sbEl('div', 'bhn1Oq_sessionOverflowButton', '发起新会话 →');
							none.style.setProperty('--dsh-workspace-indent', '24px');
							none.style.cursor = 'pointer';
							none.setAttribute('data-a2a-new-thread', r.id);
							none.title = '向 ' + title + ' 发起第一条协作会话';
							none.addEventListener('click', () => {
								const key = 't-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
								chooseThread({ deviceId: r.id, threadKey: key, displayName: title, subject: '新协作会话' });
							});
							section.appendChild(none);
						}
					} catch (err) {
						// 子行渲染异常显因（禁静默：协调者复验「零子行」时至少有日志可查）
						console.warn('[a2a] contact children render failed:', err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140));
					}
				}
				list.appendChild(section);
			};
			if (activeRows.length) for (const r of activeRows) renderRow(r);
			if (archivedRows.length) {
				const head = sbEl('div', 'bhn1Oq_sessionOverflowButton', '归档联系人 ' + archivedRows.length);
				list.appendChild(head);
				for (const r of archivedRows) renderRow(r);
			}
		}
		async function sbRefresh() {
			if (!SB.call || SB.busy) return;
			SB.busy = true;
			try {
				const [idx, dir] = await Promise.all([
					SB.call('threadIndex').catch(() => null),
					SB.call('directory').catch(() => null),
				]);
				// 数据通路偶发抖动: idx 不可达时保留上次成功数据继续展示
				// (与任务队列面板同一韧性口径), 只有从未成功过才显示「暂不可用」
				if (idx) { SB.lastIdx = idx; SB.lastDir = dir ?? SB.lastDir; }
				// 树渲染只在自有视图开启时进行（用户 tab = 原生树本体，零触碰）
				if (SB.tab === 'agent') sbRender(SB.lastIdx, SB.lastDir);
			} finally {
				SB.busy = false;
			}
		}
		// （资源中心 3.5s 提示条已随 Rev.2.5m 裁决移除——条目点击=中区管理视图）

		// Atlas 按钮徽标（P2.5 #2 迁移后唯一落点=侧栏按钮；M1 待办数口径不变）。
		// 数据 = LIVE.approvals（5s 轮询）。
		function sbUpdatePinBadge() {
			const badge = document.querySelector('[data-a2a-atlas-entry] [data-a2a-atlas-badge]');
			if (!badge) return;
			try {
				const n = Number(LIVE.approvals?.badge ?? 0);
				const txt = n > 99 ? '99+' : String(n);
				if (badge.textContent === txt && (n > 0) === (badge.style.display !== 'none')) return;
				badge.textContent = txt;
				badge.style.display = n > 0 ? '' : 'none';
			} catch { /* never break the host sidebar */ }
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
					const regionArea = slotWrap?.closest('.hHd-Xa_regionArea') ?? slotWrap?.parentElement;
					if (!regionArea || !slotWrap) return false;
					SB.regionArea = regionArea;
					// tab 条：原生树区上方（additive 兄弟节点，宿主重渲染摘除后重挂）
					let tabBar = regionArea.parentElement.querySelector(':scope > [data-a2a-tabs]');
					if (!tabBar) {
						tabBar = sbEl('div', 'a2a-scope a2a-tabs');
						tabBar.setAttribute('data-a2a-tabs', '');
						const tUser = sbEl('button', 'a2a-tab', '用户会话');
						const tAgent = sbEl('button', 'a2a-tab', '智能体会话');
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
						// W4 资源中心置底（真件 panelRow class）。Rev.2.5m 裁决：置灰
						// 作废、四项全部可点 → 中区对应管理视图（P3 前=诚实空态页，
						// 禁假数据）；右侧不出面板。
						const res = sbEl('div', 'a2a-scope a2a-res');
						const entries = [
							// P3 转真：发现页=真实发现列表+配对操作；能力声明页=本侧
							// AgentCard。对外工作区/记忆与知识库仍=诚实空态页（P3 未含，
							// 禁假数据）。
							{ name: '发现（附近智能体）', make: () => discoveryCenterView(SB.call) },
							{ name: '能力声明与策略', make: () => capabilityCenterView(SB.call) },
							{ name: '对外工作区', body: '对外工作区随 P3 后续批次交付。当前工作区已随插件启用创建（本地目录），视图载体随后续批次接入。' },
							{ name: '记忆与知识库', body: '协作记忆库视图随 P3 后续批次交付。' },
						];
						for (const en of entries) {
							const item = sbEl('button', 'hHd-Xa_panelRow', en.name);
							item.type = 'button';
							item.setAttribute('data-a2a-res-entry', en.name);
							item.addEventListener('click', () => openCenterView(en.name, en.make ? en.make() : en.body));
							res.appendChild(item);
						}
						root.appendChild(res);
						view.appendChild(root);
						SB.view = view;
						SB.listEl = list;
						document.body.appendChild(view); // fixed 定位挂 body（不进原生容器）
					} else {
						SB.view = view;
						SB.listEl = view.querySelector('.bhn1Oq_list');
					}
					// 兜位 observer：只护自有 tab 条（宿主 React 重渲染摘除后重挂）；零原生写
					SB.obs?.disconnect();
					SB.obs = new MutationObserver(() => {
						try {
							const bar = SB.tabBar;
							if (bar && !bar.isConnected) {
								const ra = SB.regionArea;
								if (ra?.parentElement) ra.parentElement.insertBefore(bar, ra);
							}
							sbPlaceView();
						} catch { /* stay quiet */ }
					});
					SB.obs.observe(regionArea.parentElement, { childList: true, subtree: false });
					// 量测跟随：原生树区尺寸变化 → 重放自有视图矩形（只读量测）
					SB.ro?.disconnect();
					try {
						SB.ro = new ResizeObserver(() => sbPlaceView());
						SB.ro.observe(regionArea);
					} catch { /* older engine: window resize fallback below */ }
					window.addEventListener('resize', sbPlaceView);
					sbApplyVisibility();
					// Rev.2.5m 矩阵：boot 恢复到智能体会话 tab 且无选中 → 提示页
					if (SB.tab === 'agent' && !THREAD.threadKey && !ATLAS_OPEN) mountCenterPrompt();
					return true;
				} catch { return false; }
			};
			if (!attach()) {
				const t = setInterval(() => { if (attach() || tries > 40) clearInterval(t); }, 500);
				try { t.unref?.(); } catch { /* browser timers lack unref */ }
			}
			sbRefresh(); // 首刷：容器就绪后立即渲染（否则要等 30s 轮询）
			liveSubscribe((_u, ev) => { if (ev === 'rose') sbRefresh(); });
			SB.stop = startPollLoop({ intervalMs: 30000, fn: async () => { sbRefresh(); } });
			liveSubscribe(() => sbUpdatePinBadge());
			sbUpdatePinBadge();
		}

		function QueueRow({ it, onOpen }) {
			const st = QUEUE_STATE_STYLE[it?.status] ?? { bg: 'var(--a2a-dim-bg)', fg: 'var(--a2a-dim)', label: String(it?.status ?? '?') };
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

		function openAtlasWorkbench(attempt = 0) {
			// F2（冷态首点空面板）：右栏 tab 类型与 body 的注入是异步竞速——
			// openTab 先到而 body 未注册 = 空面板。等 RP.ready（两段注册都完成）
			// 再 openTab，有界重试兜住注入窗口。
			if (!RP.ready || !sidebarRightSvc?.openTab) {
				if (attempt < 40) { setTimeout(() => openAtlasWorkbench(attempt + 1), 250); return true; }
				console.warn('[a2a] atlas workbench tab unavailable (registration window elapsed)');
				return false;
			}
			try {
				sidebarRightSvc.openTab(ATLAS_TAB_KIND);
				return true;
			} catch (e) {
				if (attempt < 40) { setTimeout(() => openAtlasWorkbench(attempt + 1), 250); return true; }
				console.warn('[a2a] openTab atlas workbench failed:', String(e?.message ?? e).slice(0, 120));
			}
			return false;
		}

		function ApprovalCard({ a, busy, err, onDecide }) {
			const typeLabel = APPROVAL_TYPE_LABEL[a?.type] ?? String(a?.type ?? '请求');
			const riskLabel = a?.risk === 'high' ? '高风险' : a?.risk === 'medium' ? '中风险' : '低风险';
			const isPairing = a?.type === 'pairing';
			return h('div', { className: 'a2a-wb-card', 'data-approval-id': a?.approvalId ?? '' },
				h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
					h('span', { className: 'a2a-wb-card-title', style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
						String(a?.from ?? a?.fromDeviceId ?? '外部智能体') + (isPairing ? ' 请求与本设备配对' : ' 的协作请求')),
					badge(typeLabel, { bg: 'var(--a2a-info-bg)', fg: 'var(--a2a-info)' }),
					badge(riskLabel, { bg: 'var(--a2a-danger-bg)', fg: 'var(--a2a-danger)' }),
				),
				h('div', { className: 'a2a-wb-card-meta' },
					isPairing
						? '请求时间 ' + fmtTime(a?.requestedAt) + ' · 设备 ' + String(a?.fromDeviceId ?? '?').slice(-8)
						: '请求时间 ' + fmtTime(a?.requestedAt) + ' · 线程 ' + String(a?.threadKey ?? '?').slice(0, 16)),
				a?.summary ? h('div', { className: 'a2a-wb-card-sum' }, String(a.summary)) : null,
				// P3 TOFU（选型 2 UI 硬要求）：配对卡显式展示对端设备指纹，供用户
				// 与对端屏幕带外比对——比对无误才批准。
				isPairing && a?.pairing?.fpGrouped ? h('div', {
					'data-a2a-pair-fp': '',
					style: { margin: '6px 0 2px', padding: '6px 10px', borderRadius: 8, background: 'var(--a2a-bg-soft, #f6f7f9)', border: '1px solid var(--a2a-border-muted)', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12, letterSpacing: 1, wordBreak: 'break-all' },
				}, '对端指纹 ' + String(a.pairing.fpGrouped)) : null,
				isPairing && (a?.pairing?.caps?.length ?? 0) > 0 ? h('div', { style: { fontSize: 12, color: 'var(--a2a-muted)', marginTop: 4 } }, '声明能力：' + a.pairing.caps.join('、')) : null,
				// F5（P1 复审遗留，P2 落地）: 决策失败显因——卡保持 pending + 错误行 +
				// 可重试（重试=重复失败那次决策方向；禁静默，design 4.6 部分失败语义）。
				err ? h('div', { className: 'a2a-wb-error', 'data-a2a-approval-error': '' },
					h('span', { style: { flex: 1, minWidth: 0 } }, '决策失败：' + String(err?.reason ?? err)),
					h('button', { onClick: () => onDecide(a?.approvalId, err?.decision ?? 'approved'), style: { flexShrink: 0 } }, '重试'),
				) : null,
				h('div', { className: 'a2a-wb-actions' },
					h('button', {
						className: 'a2a-wb-approve', disabled: busy,
						onClick: () => onDecide(a?.approvalId, 'approved'),
						title: isPairing
							? '指纹比对无误后批准——双向建立信任并本地派生凭据（凭据永不上线）'
							: '批准后自动应答车道恢复，智能体将读取并处理该请求',
					}, '批准'),
					h('button', {
						className: 'a2a-wb-reject', disabled: busy,
						onClick: () => onDecide(a?.approvalId, 'rejected'),
						title: isPairing ? '拒绝配对——对端会收到拒绝回执' : '拒绝后该信封归档，自动车道不再处理它',
					}, '拒绝'),
				),
			);
		}

		function AtlasWorkbench({ call }) {
			const { data: ap, error: apError } = useApprovals();
			const queue = useQueue();
			const [pipe, setPipe] = React.useState(null);
			const [busy, setBusy] = React.useState(false);
			const [showClosed, setShowClosed] = React.useState(false);
			const [errById, setErrById] = React.useState({}); // approvalId → 失败原因（F5 显因+重试）
			// 工作状态块: 复用既有 pipelineStatus RPC（本侧 in-process 事件镜像,零模型调用）
			React.useEffect(() => startPollLoop({
				intervalMs: 3000,
				fn: () => call('pipelineStatus', ''),
				onResult: (r) => setPipe(r?.self ?? null),
				onFail: () => setPipe(null),
			}), [call]);
			// F5（P1 复审遗留，P2 落地）: 决策 RPC 失败 → 卡保持 pending（引擎账本
			// 未动）+ 卡上错误行显因 + 重试（带失败时的决策方向）。成功路径清错误。
			const decide = (id, decision) => {
				if (!id) return;
				setBusy(true);
				call('approvalDecide', id, decision)
					.then((r) => {
						if (r && r.ok === false) setErrById((prev) => ({ ...prev, [id]: { reason: String(r.reason ?? '决策未被接受'), decision } }));
						else setErrById((prev) => ({ ...prev, [id]: null }));
					})
					.catch((e) => setErrById((prev) => ({ ...prev, [id]: { reason: String(e?.message ?? e).slice(0, 140), decision } })))
					.finally(() => setBusy(false));
			};
			const openQueueRow = (it) => {
				if (it?.source === 'peer' && it.peerDeviceId) { requestContactOpen(it.peerDeviceId); return; }
				if (openSessionView(it?.sessionId)) return;
				if (it?.peerDeviceId) { requestContactOpen(it.peerDeviceId); }
			};
			const pending = ap?.pending ?? [];
			const closed = ap?.closed ?? [];
			const phaseLabel = pipe?.phase === 'running' ? '处理中' : pipe?.phase === 'queued' ? '排队中' : '空闲';
			const items = queue?.items ?? [];
			const todoRows = items.filter((it) => QUEUE_TODO_STATES.has(it?.status) || String(it?.lastEvent ?? '').includes('投递卡住'));
			return h('div', { className: 'a2a-wb a2a-scope', 'data-a2a-workbench': '' },
				h(ConnBanner, { call }),
				// ① 待办（R7/R8: 唯一真源——批准/拒绝只在这里,其他位置只出徽标+跳转）
				h('div', { className: 'a2a-wb-block', 'data-a2a-todo': '' },
					h('h3', null, '待办' + ((ap?.badge ?? 0) > 0 ? ' · ' + ap.badge + ' 项' : '')),
					apError ? h('div', { style: { fontSize: 12, color: 'var(--a2a-danger)' } }, '审批面读取失败：' + String(apError).slice(0, 120)) : null,
					!ap && !apError ? h('div', { className: 'a2a-wb-empty' }, '载入中…') : null,
					ap && pending.length === 0 ? h('div', { className: 'a2a-wb-empty' }, '没有待审批的外部请求。') : null,
					pending.map((a) => h(ApprovalCard, { key: a?.approvalId ?? Math.random(), a, busy, err: errById[a?.approvalId] ?? null, onDecide: decide })),
					closed.length > 0 ? h('button', {
						onClick: () => setShowClosed((v) => !v),
						style: { display: 'block', width: '100%', textAlign: 'left', marginTop: 4, padding: '4px 8px', borderRadius: 8, cursor: 'pointer', border: '1px solid var(--a2a-border-muted)', background: 'transparent', fontSize: 12, color: 'var(--a2a-muted)' },
					}, '已处理 ' + closed.length + (showClosed ? ' ▾' : ' ▸')) : null,
					showClosed ? closed.slice(0, 10).map((a) => h('div', { key: a?.approvalId, style: { display: 'flex', gap: 6, alignItems: 'center', padding: '4px 2px', fontSize: 12, color: 'var(--a2a-muted)' } },
						badge(APPROVAL_STATUS_STYLE[a?.status]?.label ?? String(a?.status ?? ''), APPROVAL_STATUS_STYLE[a?.status] ?? { bg: 'var(--a2a-dim-bg)', fg: 'var(--a2a-dim)' }),
						h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, String(a?.summary ?? '')),
						// D5: 已批准卡可撤销（approved → revoked 既有迁移）；撤销后卡片
						// 状态随 approvalList 轮询联动刷新（徽标口径=pending，不受影响）。
						a?.status === 'approved' ? h('button', {
							onClick: () => decide(a.approvalId, 'revoked'),
							disabled: busy,
							title: '撤销本批准——该请求的自动处理通道随之关闭',
							style: { flexShrink: 0, padding: '2px 8px', borderRadius: 8, cursor: busy ? 'default' : 'pointer', border: '1px solid var(--a2a-border-muted)', background: 'transparent', fontSize: 11, color: 'var(--a2a-muted)' },
						}, '撤销') : null,
						h('span', { style: { flexShrink: 0, fontVariantNumeric: 'tabular-nums' } }, fmtTime(a?.decidedAt).slice(5, 16)),
					)) : null,
					showClosed && closed.length > 10 ? h('div', { className: 'a2a-wb-empty' }, '更早的 ' + (closed.length - 10) + ' 条不展示') : null,
				),
				// ② 工作状态（执行/空闲/管线信号）
				h('div', { className: 'a2a-wb-block', 'data-a2a-workstate': '' },
					h('h3', null, '工作状态'),
					pipe
						? h('div', null,
							h('span', { style: { fontWeight: 600, color: pipe.phase === 'running' ? 'var(--a2a-info)' : 'var(--a2a-muted)' } }, phaseLabel),
							h('span', { style: { color: 'var(--a2a-subtle)' } }, ' · 队列深度 ' + String(pipe.queueDepth ?? 0)),
							pipe.snippet ? h('div', { style: { marginTop: 4, fontSize: 12, color: 'var(--a2a-muted)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, String(pipe.snippet)) : null,
						)
						: h('div', { className: 'a2a-wb-empty' }, '暂无状态信号（智能体会话未活跃）。'),
				),
				// ③ 任务队列（词汇逐字对齐既有 queued/running/receipt/done/…）
				h('div', { className: 'a2a-wb-block', 'data-a2a-queue': '' },
					h('h3', null, '任务队列'),
					queue && todoRows.length === 0 ? h('div', { className: 'a2a-wb-empty' }, '队列为空。') : null,
					!queue ? h('div', { className: 'a2a-wb-empty' }, '载入中…') : null,
					todoRows.map((it, i) => h(QueueRow, { key: String(it?.threadKey ?? i) + '-' + i, it, onOpen: () => openQueueRow(it) })),
				),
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
		// 右栏上下文工具面板的 Atlas 态 = dsh 原生右侧栏的一个 tab 类型（扩展点
		// 路径：sidebarRightTabs.register + 'sidebar.right.pane.tab' keyed slot，
		// 与 dsh-client-ui-subagent/schedule 同一公开两段式注册）。R9 收敛三块：
		// ①待办（唯一批准/拒绝操作面，approval-engine 喂数据）②工作状态
		// ③任务队列（词汇逐字对齐既有 queued/running/receipt/…）。
		// 开合/收起/可见性由 dsh 原生右侧栏框架承载：tab 关着 = 右栏无本内容。
		const ATLAS_TAB_ID = '@local/dsh-edge-collab/atlas';
		const ATLAS_TAB_KIND = 'a2aAtlas';
		function openContactPanel(deviceId, attempt = 0) {
			if (!deviceId) return false;
			// 同 F2：body 未注册就 openTab = 空面板——等 RP.ready 再开（有界重试）。
			if (!RP.ready || !sidebarRightSvc?.openTab) {
				if (attempt < 40) { setTimeout(() => openContactPanel(deviceId, attempt + 1), 250); return true; }
				console.warn('[a2a] contact panel tab unavailable (registration window elapsed)');
				return false;
			}
			try {
				sidebarRightSvc.openTab(CONTACT_TAB_KIND, { params: { deviceId } });
				return true;
			} catch (e) {
				if (attempt < 40) { setTimeout(() => openContactPanel(deviceId, attempt + 1), 250); return true; }
				console.warn('[a2a] openTab contact panel failed:', String(e?.message ?? e).slice(0, 120));
			}
			return false;
		}

		const APPROVAL_TAB_LABELS = { timeline: '消息', artifacts: '产物', approvals: '审批', audit: '审计' };

		function ContactPanel({ call }) {
			// Rev.2.5f 右栏定稿：右栏 = 选中会话的产物/审批（只读+去工作台）/审计 三
			// tab（时间线在中区，右栏不重复承载）；无选中会话 → 提示态。驱动 = THREAD
			// 选中态（chooseThread 设置；重渲染由本组件 30s 轮询与 openTab 触发）。
			const deviceId = THREAD.deviceId;
			const threadKey = THREAD.threadKey;
			const displayName = THREAD.displayName;
			const [thread, setThread] = React.useState(null);
			const [threadErr, setThreadErr] = React.useState(null);
			const [detailTab, setDetailTab] = React.useState('artifacts');
			const [deliveryMap, setDeliveryMap] = React.useState({});
			const { data: ap } = useApprovals();

			const refresh = React.useCallback(() => {
				if (!deviceId || !threadKey) return;
				call('thread', deviceId)
					.then((t) => { setThread(t); setThreadErr(null); })
					.catch((e) => setThreadErr(String(e?.message ?? e)));
			}, [deviceId, threadKey, call]);
			React.useEffect(() => {
				setDetailTab('artifacts');
				refresh();
				return startPollLoop({ intervalMs: 30000, fn: async () => { refresh(); } });
			}, [refresh]);

			const allMessages = (thread?.messages ?? []).slice()
				.sort((a, b) => String(a.ts ?? '').localeCompare(String(b.ts ?? '')));
			const detailMessages = threadKey
				? allMessages.filter((m) => (typeof m.threadId === 'string' && m.threadId ? m.threadId : String(m.id ?? '')) === threadKey)
				: [];
			const msgSig = detailMessages.map((m) => m.id).join(',');
			React.useEffect(() => {
				if (!deviceId || !msgSig) { setDeliveryMap({}); return; }
				let dead = false;
				const sentIds = detailMessages.filter((m) => m.box === 'SENT').map((m) => m.id).slice(0, 50);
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
			const approvalsPending = (ap?.pending ?? []).filter((a) => a.threadKey === threadKey);
			const approvalsClosed = (ap?.closed ?? []).filter((a) => a.threadKey === threadKey);
			const artifacts = [];
			for (const m of detailMessages) {
				for (const a of (Array.isArray(m?.attachments) ? m.attachments : [])) {
					artifacts.push({ m, a, fromSelf: m.box === 'SENT' });
				}
			}
			const deliveryWords = { delivered: '已送达', read: '已读', unknown: '不可达' };
			const RIGHT_TAB_LABELS = { artifacts: '产物', approvals: '审批', audit: '审计' };

			if (!deviceId || !threadKey) {
				return h('div', { className: 'a2a-cp a2a-scope', 'data-a2a-contact-panel': '', 'data-a2a-contact-level': 'right-tabs' },
					h('div', { style: { padding: 24, fontSize: 13, color: 'var(--a2a-muted)' } }, '在侧栏「智能体会话」树中展开联系人并选择一个会话，这里显示产物 / 审批 / 审计。'));
			}

			return h('div', { className: 'a2a-cp a2a-scope', 'data-a2a-contact-panel': '', 'data-a2a-contact-level': 'right-tabs' },
				h('div', { className: 'a2a-cp-head' },
					h('span', { className: 'a2a-cp-title', 'data-a2a-cp-title': '' }, title + ' · ' + String(threadKey).slice(0, 24)),
				),
				h('div', { className: 'a2a-cp-tabs' },
					Object.entries(RIGHT_TAB_LABELS).map(([k, label]) => h('button', {
						key: k, className: 'a2a-cp-tab', 'data-active': detailTab === k ? '1' : '0',
						'data-a2a-cp-tab': k,
						onClick: () => setDetailTab(k),
					}, label)),
				),
				h('div', { className: 'a2a-cp-body' },
					threadErr ? h('div', { style: { fontSize: 12, color: 'var(--a2a-danger)', marginBottom: 8 } }, '会话读取失败：' + threadErr) : null,
					detailTab === 'artifacts' ? [
						artifacts.length === 0 ? h('div', { key: 'a0', style: { fontSize: 12, color: 'var(--a2a-muted)' } }, '本会话还没有产物（附件随信封收发时出现在这里）。') : null,
						...artifacts.map(({ m, a, fromSelf }, i) => h('div', {
							key: String(a?.sha ?? i) + '-' + i, className: 'a2a-file', title: String(a?.path ?? '') + '  ·  sha256 ' + String(a?.sha ?? ''),
						},
							h('div', { className: 'a2a-file-txt' },
								h('div', { className: 'a2a-file-name' }, String(a?.name ?? 'file')),
								h('div', { className: 'a2a-file-meta' },
									' sha ' + String(a?.sha ?? '').slice(0, 8)
									+ ' · ' + (fromSelf ? OUR.label + ' → ' + title : title + ' → ' + OUR.label)
									+ ' · 对 ' + (fromSelf ? title : OUR.label) + ' 可见'),
							),
						)),
					] : null,
					detailTab === 'approvals' ? [
						h('div', { key: 'ap0', style: { fontSize: 11, color: 'var(--a2a-subtle)', marginBottom: 8 } },
							'审批的操作面唯一在 Atlas 工作台「待办」块——这里只读，去工作台处理。'),
						approvalsPending.length === 0 && approvalsClosed.length === 0 ? h('div', { key: 'ap1', style: { fontSize: 12, color: 'var(--a2a-muted)' } }, '本会话没有审批记录。') : null,
						...approvalsPending.map((a) => h('div', { key: a.approvalId, className: 'a2a-wb-card' },
							h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
								badge('待审批', APPROVAL_STATUS_STYLE.pending),
								h('span', { style: { flex: 1, minWidth: 0, fontSize: 12 } }, String(a.summary ?? '')),
								h('button', {
									onClick: () => { openAtlasWorkbench(); },
									title: '打开 Atlas 工作台待办块处理本卡',
								}, '去工作台处理'),
							),
						)),
						...approvalsClosed.map((a) => h('div', { key: a.approvalId, style: { display: 'flex', gap: 8, alignItems: 'center', padding: '4px 0', fontSize: 12, color: 'var(--a2a-muted)' } },
							badge(APPROVAL_STATUS_STYLE[a?.status]?.label ?? String(a?.status ?? ''), APPROVAL_STATUS_STYLE[a?.status] ?? { bg: 'var(--a2a-dim-bg)', fg: 'var(--a2a-dim)' }),
							h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, String(a.summary ?? '')),
						)),
					] : null,
					detailTab === 'audit' ? [
						h('div', { key: 'au0', style: { fontSize: 11, color: 'var(--a2a-subtle)', marginBottom: 8 } },
							'投递状态 = LAN 数据面受理回执（对端 HTTP 200 → 已送达）；「已读」语义留槽位'),
						detailMessages.filter((m) => m.box === 'SENT').length === 0 ? h('div', { key: 'au1', style: { fontSize: 12, color: 'var(--a2a-muted)' } }, '本会话没有本侧发出的信封。') : null,
						...detailMessages.filter((m) => m.box === 'SENT').map((m) => h('div', { key: m.id, style: { display: 'flex', gap: 8, alignItems: 'center', padding: '3px 0', fontSize: 12, color: 'var(--a2a-muted)' } },
							h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
								OUR.label + ' → ' + title + ' · ' + String(m.subject ?? '').slice(0, 40)),
							h('span', { style: { color: deliveryMap[m.id] === 'read' ? 'var(--a2a-ok)' : 'var(--a2a-muted)' } },
								deliveryWords[deliveryMap[m.id] ?? ''] ?? '已发出'),
							h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, fmtTime(m.ts).slice(5, 16)),
						)),
					] : null,
				),
			);
		}

		// ── 中区：联系人会话内容（P2.5 #9：详情从右栏迁中区）──
		// 数据源/RPC 与原右栏 detail 级完全一致（thread/deliveryStatus/approvalList），
		// 纯视图层迁移。数据轮询 30s（与右栏列表同周期）；会话被归档（终态变更）→
		// threadIndex 刷新自然把行移组（中区内容随数据刷新，#10 ④）。
		// ── 中区：选中会话时间线（chat 流，Rev.2.5f）──
		// 中区渲染 = 该会话时间线（Bubble + from→to 方向行 + 可见范围）；产物/审批/
		// 审计三 tab 在右栏（RightTabsView=ContactPanel），右栏不重复时间线。
		// RPC = thread + deliveryStatus（SENT 气泡真实投递状态），30s 轮询。
		/* W5/W6 联系人线程中区（Rev.2.5i chat 流 + 条件挂载）：选中会话 → 挂载自有
		   视图（fixed 覆盖 main 列量测矩形，原生会话本体零触碰）；清除（Esc/切
		   tab/换会话）→ 卸载并移除节点，零残留。无选中 = 中区原生本体。 */
		// ── 中区提示页（Rev.2.5m 矩阵：智能体会话 tab·无选中）──────────────
		// 只读、无 composer、零残留；固定覆盖量测矩形挂 body（与 TV 同手法）。
		let PROMPT_HOST = null;
		let PROMPT_RO = null;
		let PROMPT_ONRS = null;
		function placeFixedHost(hostEl) {
			const r = mainColRect();
			if (!r) return false;
			hostEl.style.top = Math.round(r.top) + 'px';
			hostEl.style.left = Math.round(r.left) + 'px';
			hostEl.style.width = Math.round(r.width) + 'px';
			hostEl.style.height = Math.round(r.height) + 'px';
			return true;
		}
		function mountCenterPrompt() {
			if (PROMPT_HOST) { placeFixedHost(PROMPT_HOST); return; }
			if (!mainColRect()) return;
			PROMPT_HOST = sbEl('div', 'a2a-scope a2a-cprompt');
			PROMPT_HOST.setAttribute('data-open', '1');
			placeFixedHost(PROMPT_HOST);
			PROMPT_HOST.appendChild(sbEl('div', 'a2a-tv-empty', '在左侧选择一个协作会话，这里显示消息记录。'));
			document.body.appendChild(PROMPT_HOST);
			PROMPT_ONRS = () => placeFixedHost(PROMPT_HOST);
			window.addEventListener('resize', PROMPT_ONRS);
			try {
				PROMPT_RO = new ResizeObserver(PROMPT_ONRS);
				const ms = document.querySelector('[data-slot="main"]');
				if (ms?.parentElement) PROMPT_RO.observe(ms.parentElement);
			} catch { /* resize fallback via window listener above */ }
		}
		function unmountCenterPrompt() {
			if (PROMPT_RO) { try { PROMPT_RO.disconnect(); } catch { /* already gone */ } PROMPT_RO = null; }
			PROMPT_RO = null;
			if (PROMPT_ONRS) { window.removeEventListener('resize', PROMPT_ONRS); PROMPT_ONRS = null; }
			if (PROMPT_HOST) { PROMPT_HOST.remove(); PROMPT_HOST = null; }
		}
		// ── 资源中心管理视图（Rev.2.5m 矩阵：管理项点击=中区对应管理视图）──
		// P3 前=诚实空态页（写明随哪期交付，禁假数据）；右侧不出面板；Esc 返回。
		let MV_HOST = null;
		let MV_RO = null;
		let MV_ONRS = null;
		let MV_ESC = null;
		// ── P3 资源中心真实视图（发现/能力声明）──────────────────────────────
		// 纯 DOM 视图（不走 React root——管理视图是短命 fixed 层，关闭即整体
		// 移除，轮询随 stop() 清干净）。数据源 = discoveryList / capabilityCard
		// RPC；未配对设备只出现在这里（折叠计数），不进联系人簿（选型 1）。
		const TRUST_LABEL = { unverified: '未配对', paired: '已配对', authorized: '已授权', revoked: '已撤销' };
		function centerViewShell() {
			const root = sbEl('div', 'a2a-scope a2a-cv');
			root.style.cssText = 'position:absolute;inset:0;overflow:auto;padding:16px 24px;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-primary)';
			return root;
		}
		function centerRow(main, sub, right) {
			const row = sbEl('div', 'a2a-cv-row');
			row.style.cssText = 'display:flex;align-items:center;gap:10px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l3);border-radius:10px;margin-bottom:8px;background:var(--dsw-alias-bg-elevated, transparent)';
			const left = sbEl('div');
			left.style.cssText = 'flex:1;min-width:0';
			const m = sbEl('div', null, main);
			m.style.cssText = 'font-weight:600';
			left.appendChild(m);
			if (sub) { const s = sbEl('div', null, sub); s.style.cssText = 'font-size:12px;color:var(--dsw-alias-label-tertiary, #8a8f98)'; left.appendChild(s); }
			row.appendChild(left);
			if (right) row.appendChild(right);
			return row;
		}
		function centerBadge(text, bg, fg) {
			const b = sbEl('span', null, text);
			b.style.cssText = `flexShrink:0;padding:2px 8px;border-radius:999px;font-size:11px;background:${bg};color:${fg}`;
			return b;
		}
		function discoveryCenterView(call) {
			const root = centerViewShell();
			root.setAttribute('data-a2a-discovery', '');
			const head = sbEl('div', null, '附近的智能体（UDP 组播发现，同网段可见）');
			head.style.cssText = 'font-weight:600;margin-bottom:10px';
			root.appendChild(head);
			const selfRow = sbEl('div'); const countRow = sbEl('div'); const list = sbEl('div'); const status = sbEl('div');
			countRow.style.cssText = 'font-size:12px;color:var(--dsw-alias-label-tertiary, #8a8f98);margin:4px 0 10px';
			status.style.cssText = 'font-size:12px;color:var(--dsw-alias-label-tertiary, #8a8f98);margin-top:10px;min-height:18px';
			root.appendChild(selfRow); root.appendChild(countRow); root.appendChild(list); root.appendChild(status);
			let stop = false;
			const tick = () => {
				if (stop || !root.isConnected) return;
				call('discoveryList').then((snap) => {
					if (stop) return;
					if (snap?.available === false) { countRow.textContent = '发现服务不可用：' + String(snap.reason ?? ''); list.textContent = ''; return }
					selfRow.textContent = '本机：' + String(snap?.self?.displayName ?? '') + ' · 指纹 ' + String(snap?.self?.fp ?? '').replace(/(.{4})/g, '$1 ').trim() + ' · 组播 ' + String(snap?.group ?? '') + ':' + String(snap?.port ?? '');
					const peers = snap?.peers ?? [];
					const unpaired = peers.filter((p) => !p.paired && p.trust !== 'revoked');
					countRow.textContent = peers.length === 0
						? '附近暂无其他智能体——对端需安装本插件并在同一局域网。'
						: `发现 ${peers.length} 台 · 其中未配对 ${unpaired.length} 台（未配对设备不进联系人簿）`;
					list.textContent = '';
					for (const p of peers) {
						const trust = String(p.trust ?? 'unverified');
						const paired = p.paired || trust === 'paired' || trust === 'authorized';
						const badge = trust === 'revoked' ? centerBadge('已撤销', 'var(--a2a-danger-bg)', 'var(--a2a-danger)')
							: trust === 'authorized' ? centerBadge('已授权', 'var(--a2a-ok-bg)', 'var(--a2a-ok)')
							: trust === 'paired' ? centerBadge('已配对', 'var(--a2a-ok-bg)', 'var(--a2a-ok)')
							: centerBadge('未配对', 'var(--a2a-dim-bg)', 'var(--a2a-dim)');
						let right = null;
						if (!paired && trust !== 'revoked') {
							const btn = sbEl('button', null, '配对');
							btn.type = 'button';
							btn.setAttribute('data-a2a-pair-btn', p.deviceId);
							btn.style.cssText = 'flexShrink:0;padding:4px 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-base);cursor:pointer;color:inherit';
							btn.addEventListener('click', async () => {
								btn.disabled = true;
								status.textContent = '正在向 ' + String(p.displayName ?? p.deviceId.slice(-6)) + ' 发送配对请求…（对端批准后双方建立信任）';
								try {
									const r = await call('pairInitiate', p.deviceId, '智能体协作（来自发现页配对操作）');
									status.textContent = r?.ok ? ('配对请求已送达，等待对端批准（其待办块将出现带指纹的配对卡）') : ('配对请求失败：' + String(r?.reason ?? 'unknown'));
								} catch (e) { status.textContent = '配对请求失败：' + String(e?.message ?? e) }
								btn.disabled = false;
							});
							right = btn;
						}
						const sub = '设备 ' + String(p.deviceId).slice(-8) + ' · ' + String(p.ip ?? '?') + ':' + String(p.pairPort ?? '?') + ' · ' + (Array.isArray(p.caps) && p.caps.length ? '能力 ' + p.caps.join('、') + ' · ' : '') + '版本 ' + String(p.pluginVer ?? '?') + ' · 指纹 ' + String(p.fp ?? '').slice(0, 8) + '… · ' + Math.max(0, Math.round((p.seenMsAgo ?? 0) / 1000)) + 's 前';
						list.appendChild(centerRow(String(p.displayName ?? p.deviceId.slice(-6)) + (p.agentName ? '（' + p.agentName + '）' : ''), sub, badge && right ? (function () { const wrap = sbEl('span'); wrap.style.cssText = 'display:flex;gap:8px;align-items:center'; wrap.appendChild(badge); wrap.appendChild(right); return wrap })() : badge));
					}
				}).catch((e) => { countRow.textContent = '发现列表读取失败：' + String(e?.message ?? e) });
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
			const render = (r) => {
				if (r?.available === false || !r?.card) { body.textContent = '能力声明不可用（edge services 未启动）。'; return }
				const card = r.card;
				body.textContent = '';
				body.appendChild(centerRow(card.name ?? '', card.description ?? '', centerBadge('v' + String(card.version ?? '?'), 'var(--a2a-info-bg)', 'var(--a2a-info)')));
				const ep = card.supportedInterfaces?.[0] ?? {};
				body.appendChild(centerRow('服务端点', (ep.url ?? '（pairPort 未就绪）') + ' · 绑定 ' + String(ep.protocolBinding ?? '?') + ' · 协议 ' + String(ep.protocolVersion ?? '?')));
				body.appendChild(centerRow('传输能力', '流式 ' + (card.capabilities?.streaming ? '开' : '关') + ' · 推送 ' + (card.capabilities?.pushNotifications ? '开' : '关') + ' · 扩展卡 ' + (card.capabilities?.extendedAgentCard ? '开' : '关')));
				for (const s of (card.skills ?? [])) {
					body.appendChild(centerRow(s.name ?? s.id ?? '技能', (s.description ?? '') + (Array.isArray(s.tags) && s.tags.length ? ' · 标签 ' + s.tags.join('、') : '')));
				}
			};
			call('capabilityCard').then(render).catch((e) => { body.textContent = '能力声明读取失败：' + String(e?.message ?? e) });
			return root;
		}
		function closeCenterView() {
			if (MV_ESC) { document.removeEventListener('keydown', MV_ESC); MV_ESC = null; }
			if (MV_RO) { try { MV_RO.disconnect(); } catch { /* already gone */ } MV_RO = null; }
			if (MV_ONRS) { window.removeEventListener('resize', MV_ONRS); MV_ONRS = null; }
			if (MV_HOST) { MV_HOST.remove(); MV_HOST = null; }
			// 管理视图关掉 → 右栏按剩余语境恢复（线程=联系人面板 / Atlas=工作台 / 其余=全关）
			rpSync();
		}
		function openCenterView(title, body) {
			closeCenterView();
			if (!mainColRect()) return;
			MV_HOST = sbEl('div', 'a2a-scope a2a-mv');
			MV_HOST.setAttribute('data-open', '1');
			MV_HOST.setAttribute('data-a2a-center-view', '');
			placeFixedHost(MV_HOST);
			const head = sbEl('div', 'a2a-mv-head');
			head.appendChild(sbEl('span', 'a2a-tv-title', title));
			head.appendChild(sbEl('span', 'a2a-tv-hint', 'Esc 返回'));
			MV_HOST.appendChild(head);
			// P3：body 支持 DOM 子树（发现页/能力声明页的真实视图），字符串仍走
			// 诚实空态页（对外工作区/记忆与知识库两条 P3 未含项不变）。
			MV_HOST.appendChild(typeof body === 'string' ? sbEl('div', 'a2a-tv-empty', body) : body);
			document.body.appendChild(MV_HOST);
			// Rev.2.5m Row5（F3' 修复）：管理视图态在任何进入路径下右栏必须全净。
			// 线程态打开时 THREAD 仍置——rpSync 会按线程语境把联系人面板带回，
			// 所以这里必须无条件 rpCloseAll，恢复交给 closeCenterView 的 rpSync。
			rpCloseAll();
			MV_ESC = (e) => { if (e.key === 'Escape') closeCenterView(); };
			document.addEventListener('keydown', MV_ESC);
			MV_ONRS = () => placeFixedHost(MV_HOST);
			window.addEventListener('resize', MV_ONRS);
			try {
				MV_RO = new ResizeObserver(MV_ONRS);
				const ms = document.querySelector('[data-slot="main"]');
				if (ms?.parentElement) MV_RO.observe(ms.parentElement);
			} catch { /* resize fallback via window listener above */ }
		}

		let TV_ROOT = null;
		let TV_HOST = null;
		let TV_RO = null;
		let TV_CALL = null;
		let TV_ESC = null;
		let TV_TITLE = null;
		let TV_TITLE_OBS = null;
		function mainColRect() {
			const mainSlot = document.querySelector('[data-slot="main"]');
			const col = mainSlot?.parentElement;
			if (!col) return null;
			const r = col.getBoundingClientRect();
			if (r.width < 120 || r.height < 120) return null;
			return r;
		}
		function tvPlace() {
			if (!TV_HOST) return;
			const r = mainColRect();
			if (!r) { unmountThreadView(); return; }
			TV_HOST.style.top = Math.round(r.top) + 'px';
			TV_HOST.style.left = Math.round(r.left) + 'px';
			TV_HOST.style.width = Math.round(r.width) + 'px';
			TV_HOST.style.height = Math.round(r.height) + 'px';
		}
		function mountThreadView() {
			unmountThreadView();
			const r = mainColRect();
			if (!r) return;
			TV_HOST = sbEl('div', 'a2a-scope a2a-tv');
			TV_HOST.setAttribute('data-a2a-center-view', '');
			tvPlace();
			document.body.appendChild(TV_HOST); // fixed 挂 body（不进原生容器）
			TV_ROOT = ReactDOMClient.createRoot(TV_HOST);
			TV_ROOT.render(h(ThreadTimeline, { call: TV_CALL }));
			try {
				TV_RO = new ResizeObserver(() => tvPlace());
				const mainSlot = document.querySelector('[data-slot="main"]');
				if (mainSlot?.parentElement) TV_RO.observe(mainSlot.parentElement);
			} catch { /* resize fallback below */ }
			window.addEventListener('resize', tvPlace);
			TV_ESC = (e) => {
				if (e.key !== 'Escape') return;
				const tag = (e.target?.tagName ?? '').toLowerCase();
				if (tag === 'input' || tag === 'textarea' || e.target?.isContentEditable) return; // 输入态 Esc 不抢
				if (MV_HOST) return; // 管理视图叠在线程上时，Esc 归管理视图（其监听负责关闭并让 TV 显回）
				threadClear();
			};
			document.addEventListener('keydown', TV_ESC);
			// 挂载越界防线（2026-12-28 用户裁决 P0）：本视图只属于「智能体会话
			// tab + 联系人线程选中」语境。原生会话被外部路由换走（工作台队列行
			// sessions.open / 搜索跳转 / 会话切换）时页面标题随会话名变化——
			// 监听到变化即卸载，错误占位/气泡绝不许盖在原生用户会话上。
			TV_TITLE = document.title;
			try {
				TV_TITLE_OBS = new MutationObserver(() => {
					if (document.title !== TV_TITLE) { threadClear(); }
				});
				const headEl = document.querySelector('head > title') ?? document.head;
				if (headEl) TV_TITLE_OBS.observe(headEl, { childList: true, characterData: true, subtree: true });
			} catch { /* observer degrade: tab guard below still holds */ }
		}
		function unmountThreadView() {
			if (TV_ESC) { document.removeEventListener('keydown', TV_ESC); TV_ESC = null; }
			if (TV_TITLE_OBS) { try { TV_TITLE_OBS.disconnect(); } catch { /* already gone */ } TV_TITLE_OBS = null; }
			TV_TITLE = null;
			if (TV_RO) { try { TV_RO.disconnect(); } catch { /* already gone */ } TV_RO = null; }
			window.removeEventListener('resize', tvPlace);
			if (TV_ROOT) { try { TV_ROOT.unmount(); } catch { /* already gone */ } TV_ROOT = null; }
			if (TV_HOST) { try { TV_HOST.remove(); } catch { /* already gone */ } TV_HOST = null; }
		}
		function chooseThread(t) {
			// Rev.2.5m 矩阵：点协作会话记录 → 提示页/管理视图/Atlas 态全部让位，
			// 中区=线程会话视图，右栏=该联系人三 tab。
			ATLAS_OPEN = false;
			atlasEscOff();
			applyAtlasSel(false);
			unmountCenterPrompt();
			closeCenterView();
			THREAD.deviceId = t.deviceId;
			THREAD.threadKey = t.threadKey;
			THREAD.displayName = t.displayName;
			THREAD.subject = t.subject;
			TV_CALL = SB.call;
			mountThreadView();
			rpSync(); // Rev.2.5m Row3：右栏=该联系人三 tab（生命周期收口）
		}

		// 线程时间线（W5/W6）：头=标题+状态 chips（语境不变量）；流=chat 气泡
		// （对端左/本侧右，meta 小字）+ 流内卡片（审批/请求/busy 线）。禁信封版式。
		function ThreadTimeline({ call }) {
			const deviceId = THREAD.deviceId;
			const threadKey = THREAD.threadKey;
			const displayName = THREAD.displayName;
			const [thread, setThread] = React.useState(null);
			const [threadErr, setThreadErr] = React.useState(null);
			const [deliveryMap, setDeliveryMap] = React.useState({});
			const [idx, setIdx] = React.useState(null);
			const [ap, setAp] = React.useState(null);
			// H4 联动（P3）：对端在线状态 = 发现缓存真值（peerActivity RPC 转
			// 真后 status idle/offline），10s 轻轮询只喂头一枚 chip。
			const [peerLive, setPeerLive] = React.useState(null);
			React.useEffect(() => {
				if (!deviceId) { setPeerLive(null); return; }
				return startPollLoop({ intervalMs: 10000, fn: () => call('peerActivity', deviceId), onResult: (r) => setPeerLive(r ?? null), onFail: () => setPeerLive(null) });
			}, [deviceId, call]);

			const refresh = React.useCallback(() => {
				if (!deviceId) return;
				call('threadIndex').then((ti) => setIdx(ti)).catch(() => { });
				call('thread', deviceId)
					.then((t) => { setThread(t); setThreadErr(null); })
					.catch((e) => setThreadErr(String(e?.message ?? e)));
				call('approvalList').then((r) => setAp(r)).catch(() => { });
			}, [deviceId, call]);
			React.useEffect(() => {
				refresh();
				return startPollLoop({ intervalMs: 30000, fn: async () => { refresh(); } });
			}, [refresh]);

			const allMessages = (thread?.messages ?? []).slice()
				.sort((a, b) => String(a.ts ?? '').localeCompare(String(b.ts ?? '')));
			const detailMessages = threadKey
				? allMessages.filter((m) => (typeof m.threadId === 'string' && m.threadId ? m.threadId : String(m.id ?? '')) === threadKey)
				: [];
			const msgSig = detailMessages.map((m) => m.id).join(',');
			React.useEffect(() => {
				if (!deviceId || !msgSig) { setDeliveryMap({}); return; }
				let dead = false;
				const sentIds = detailMessages.filter((m) => m.box === 'SENT').map((m) => m.id).slice(0, 50);
				if (!sentIds.length) { setDeliveryMap({}); return; }
				call('deliveryStatus', deviceId, sentIds).then((r) => {
					if (dead) return;
					const map = {};
					for (const st of (r?.statuses ?? [])) map[st.id] = st.read ? 'read' : st.delivered ? 'delivered' : 'unknown';
					setDeliveryMap(map);
				}).catch(() => { });
				return () => { dead = true; };
			}, [deviceId, msgSig, call]);

			const threadRow = (idx?.items ?? []).find((it) => it.peerDeviceId === deviceId && it.threadKey === threadKey) ?? null;
			const title = displayName ?? (deviceId ? 'agent-' + String(deviceId).slice(-6) : '');
			const statusSt = QUEUE_STATE_STYLE[threadRow?.status] ?? null;
			const threadPending = (ap?.pending ?? []).filter((a) => a.threadKey === threadKey);
			// 语境守卫（挂载越界防线第二层，2026-12-28 用户裁决 P0）：非「智能体
			// 会话 tab」语境一律不渲染——本视图的任何元素（含错误占位）都不得
			// 出现在原生用户会话视图里。
			if (SB.tab !== 'agent') return null;
			// ── 联系人线程 composer（Rev.2.5k 用户裁决：常驻原生同款输入框）──
			// 语义=用户在本协作会话内向承办方发言：threadSend 落本侧账本
			// （from=user-via-Atlas），对端转发走既有审批红线（后端契约阶段反推
			// 信封细节）。Enter 发送 / 发送钮 disabled↔enabled 随输入，与原生一致。
			const [draft, setDraft] = React.useState('');
			const [sending, setSending] = React.useState(false);
			const [sendErr, setSendErr] = React.useState(null);
			const sendDraft = React.useCallback(async () => {
				const text = String(draft).trim();
				if (!text || sending || !deviceId) return;
				setSending(true);
				setSendErr(null);
				try {
					await call('threadSend', deviceId, String(threadKey ?? ''), text, displayName ?? null);
					setDraft('');
					refresh();
					sbRefresh(); // 新线程首封信 → 联系人树下会话行立即出现（不等 30s 轮询）
				} catch (e) {
					setSendErr(String(e?.message ?? e));
				} finally {
					setSending(false);
				}
			}, [draft, sending, deviceId, threadKey, call, refresh]);

			return h('div', { className: 'a2a-scope', style: { display: 'flex', flexDirection: 'column', height: '100%' } },
				h('div', { className: 'a2a-tv-head' },
					h('span', { className: 'a2a-tv-title', 'data-a2a-center-title': '' }, title + ' · ' + String(THREAD.subject || threadRow?.subject || threadKey || '').slice(0, 40)),
					peerLive ? h('span', { className: 'a2a-tv-chip', 'data-a2a-thread-online': '', style: { background: 'var(--a2a-ok-bg)', color: peerLive.status === 'idle' ? 'var(--a2a-ok)' : 'var(--a2a-dim)' } }, peerLive.status === 'idle' ? '在线' : '离线') : null,
					statusSt ? h('span', { className: 'a2a-tv-chip', 'data-a2a-thread-status': '' }, statusSt.label) : null,
					threadPending.length ? h('span', { className: 'a2a-tv-chip', 'data-a2a-thread-pending': '' }, '待审批 ' + threadPending.length) : null,
					h('span', { className: 'a2a-tv-hint' }, 'Esc 清除选中'),
				),
				h('div', { className: 'a2a-tv-body', 'data-a2a-thread-stream': '' },
					threadErr ? h('div', { className: 'a2a-tv-empty' }, '消息读取失败：' + threadErr) : null,
					!thread && !threadErr ? h('div', { className: 'a2a-tv-empty' }, '载入中…') : null,
					thread && detailMessages.length === 0 ? h('div', { className: 'a2a-tv-empty' }, '本会话还没有消息。') : null,
					...detailMessages.map((m, i) => h(Bubble, {
						key: String(m?.id ?? i),
						m,
						dir: dirPairOf(m, thread?.selfDeviceId ?? null, title),
						delivery: m.box === 'SENT' ? (deliveryMap[m.id] ?? null) : null,
					})),
					// W5 流内审批卡（居中独立卡，不打断气泡左右交替；操作面仍唯一
					// 在工作台待办块——这里只读+跳转，R7/R8）
					...threadPending.map((a) => h('div', { key: a.approvalId, className: 'a2a-mrow a2a-mrow-card' },
						h('div', { className: 'a2a-card', 'data-a2a-approval-card': '' },
							h('div', { className: 'a2a-card-head' }, badge('待审批', APPROVAL_STATUS_STYLE.pending), h('span', { style: { flex: 1, minWidth: 0, fontSize: 12 } }, String(a.summary ?? ''))),
							h('div', { className: 'a2a-card-actions' },
								h('button', { onClick: () => { try { openAtlasWorkbench(); } catch { /* degrade */ } }, title: '打开工作台待办块处理本卡' }, '去工作台处理'),
							),
						),
					)),
					threadRow && !QUEUE_CLOSED_STATES.has(threadRow.status)
						? h('div', { className: 'a2a-mrow a2a-mrow-card' },
							h('div', { className: 'a2a-busy', 'data-a2a-busy': '' }, String(threadRow?.lastEvent ?? '进行中'))) : null,
				),
				h(ThreadComposer, { call, deviceId, threadKey, draft, setDraft, sending, sendErr, sendDraft }),
			);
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
			// D4: 我方侧显示名（config displayName，缺省 'Atlas'）——Atlas 首行/
			// 方向行/中区 Atlas 标题统一消费，改名一处配置全链路生效。
			{
				id: 'edgeCollab/uiConfig',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'uiConfig',
				invocation: { kind: 'direct' },
				parameters: [],
				result: { mode: 'src-json' },
			},
			// Rev.2.5n：Atlas 专属会话面——首行点击 openSession 的唯一目标。
			{
				id: 'edgeCollab/atlasSession',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'atlasSession',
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
			// （from=user-via-Atlas）；对端转发走既有审批红线（契约阶段反推）。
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
			// 按 arg-count 静默拒绝——此前 atlasSession 的教训）。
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
				id: 'edgeCollab/atlasPrompt',
				service: 'edgeCollab',
				namespace: 'edgeCollab',
				method: 'atlasPrompt',
				invocation: { kind: 'direct' },
				parameters: [
					{ name: 'text', wire: 'text', source: 'json', codec: THREAD_PARAM_CODEC },
				],
				result: { mode: 'src-json' },
			},
		];

		function apply(ctx) {
			// keyframes + reduced-motion degradation (inline styles can't express these)
			try {
				const style = document.createElement('style');
				style.textContent = CSS;
				document.head.appendChild(style);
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
			// 任务队列路由服务 (2026-12-21): 动态注入（declare-in-apply，缺服务不
			// 阻塞面板装配）——layout.selectPanel 切全局面板, sessions.open 跳会话
			try { ctx.inject(['layout'], (c) => { layoutSvc = c.layout }); } catch { /* routing degrades */ }
			try { ctx.inject(['sessions'], (c) => { sessionsSvc = c.sessions }); } catch { /* routing degrades */ }
			// 原生会话导航 (2026-12-22 交互口径修正): 智能体会话行点击 = uiWorkspace.openSession
			try { ctx.inject(['uiWorkspace'], (c) => { uiWorkspaceSvc = c.uiWorkspace }); } catch { /* falls back to sessions.open */ }
			// ── Atlas 工作台 (P1 of 002-2, M9) ──────────────────────────────────
			// 右栏原生 tab 扩展点（升级安全路径）: sidebarRightTabs.register 声明
			// tab 类型 + 'sidebar.right.pane.tab' keyed slot 挂 body——与 dsh 自带
			// ui-subagent / ui-schedule 同一公开两段式注册，不替换任何 shipped UI。
			// 开合/可见性/宽度由原生右侧栏框架承载：tab 关着 = 右栏无本内容（R10）。
			// sidebarRightTabs 服务由 dsh-client-ui-sidebar-right 提供；slot 声明可能
			// 晚于服务可用（effect 时序）→ 注入失败短退避重试（10s 封顶）。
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
							id: ATLAS_TAB_ID,
							kind: ATLAS_TAB_KIND,
							priority: 'builtin',
							title: () => 'Atlas 工作台',
						});
					} catch (e) { console.warn('[a2a] atlas tab type register failed:', String(e?.message ?? e).slice(0, 120)); }
					try {
						c.sidebarRightTabs.register({
							id: CONTACT_TAB_ID,
							kind: CONTACT_TAB_KIND,
							priority: 'builtin',
							title: () => '联系人协作',
						});
					} catch (e) { console.warn('[a2a] contact tab type register failed:', String(e?.message ?? e).slice(0, 120)); }
					const injectBody = (attempt = 0) => {
						try {
							c.slots.inject('sidebar.right.pane.tab', () => c.slots.register({
								name: 'sidebar.right.pane.tab',
								key: ATLAS_TAB_ID,
								inject: () => ({ call }),
							}, AtlasWorkbench));
							c.slots.inject('sidebar.right.pane.tab', () => c.slots.register({
								name: 'sidebar.right.pane.tab',
								key: CONTACT_TAB_ID,
								inject: () => ({ call }),
							}, ContactPanel));
							// 两段注册都完成 → 右栏 tab 可开（F2：此前 body 未注册就
							// openTab，首点落空面板，第二点才出工作台）
							RP.ready = true;
						} catch (e) {
							if (attempt < 40) setTimeout(() => injectBody(attempt + 1), 250);
							else console.warn('[a2a] right tab body register failed:', String(e?.message ?? e).slice(0, 120));
						}
					};
					injectBody();
				});
			} catch { /* right panel degrades, panels unaffected */ }
			// sidebarRight 服务 = Atlas 按钮点击打开工作台的动作面（openTab(kind)）
			try { ctx.inject(['sidebarRight'], (c) => { sidebarRightSvc = c.sidebarRight }); } catch { /* atlas click degrades */ }
			// 旧 UI 下线（P2.5 #3 用户裁决 F1）：通讯录按钮（ContactsPanelIcon 挂载）+
			// ContactsPage 主区 + 队列入口/QueuePage 全部摘除——语义已由「智能体会话」
			// tab 联系人区 + ContactPanel + Atlas 工作台「任务队列」块承接。
			// 机制约束（回执申报）：panellist slot 的按钮点击由宿主路由到同 id main
			// 面板——无法承载「开工作台 tab + 中区 Atlas 态」的复合点击语义；故 Atlas
			// 按钮采用 panellist 容器内 DOM 注入成员（视觉上=原生按钮列首位成员），
			// 点击 handler 自控。徽标=useApprovals 同源（LIVE 5s 轮询）。
			// D4: 我方侧显示名——启动拉一次 uiConfig，落到 OUR.label；晚到的更新对
			// 已渲染的静态 DOM（Atlas 首行）走定向刷新，React 区在下一次渲染自然生效。
			try {
				call('uiConfig').then((c) => {
					const name = String(c?.displayName ?? '').trim();
					if (name && name !== OUR.label) { OUR.label = name; refreshAtlasEntryLabel(); }
				}).catch(() => { /* 缺省 'Atlas'（旧 host 半无此方法时静默保持缺省） */ });
			} catch { /* config degrades to default */ }
			try { injectAtlasEntry(call); } catch { /* atlas button degrades */ }
			// 侧边栏「用户会话 | 智能体会话」增件（Rev.3 净室重建：自有 tab 条+自有
			// 树容器，零原生触碰）；中区线程视图=条件挂载（chooseThread 驱动，无
			// 选中时零占用——无独立 inject 步骤）。
			try { injectSidebarSessions(call); } catch { /* sidebar tab degrades, panels unaffected */ }
		}

		const inject = ['slots', 'remote'];

		exports.apply = apply;
		exports.inject = inject;
		// D3/F19 稳定性车道测试钩子（不进产品交互面；node --test 经 vm 加载 factory 后用）
		exports.__conn = { makeBackoff, startPollLoop, CONN, connFail, connOk, connExpired, killAllPollers, restartLivePolling, LIVE, SESSION_EXPIRED_RE };
		// Rev.3 结构测试钩子（不进产品交互面）：方向 meta 与选中态/树渲染断言
		exports.__ui = { Bubble, dirPairOf, ContactPanel, ThreadTimeline, ThreadComposer, CP_GLYPHS, THREAD, threadClear, chooseThread, SB, sbRender, sbSetTab, GLYPHS, OUR, openContactPanel, CONTACT_TAB_ID, CONTACT_TAB_KIND, mountCenterPrompt, unmountCenterPrompt, openCenterView, closeCenterView, applyAtlasSel, openAtlas, RP, rpSync, rpCloseAll, openAtlasWorkbench };
		return module.exports;
	},
});
