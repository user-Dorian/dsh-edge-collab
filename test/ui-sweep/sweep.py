#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""dsh-edge-collab 全界面扫查（测试资产，可重复运行）。

只读纪律：仅点击导航类入口 + raw CDP 截图 + 读 DOM 摘要。
禁止：发消息 / 改设置 / 切主题 / 删除任何东西。
改名与备注编辑入口点击后立即「取消」复位，不留编辑态。

用法：
    python sweep.py [--out DIR] [--cdp URL] [--url-flag SUBSTR] [--contact NAME]

产出：summary.json + 每步 png + report.md（表格：入口/状态/截图/摘要）。
状态口径：OK=点击成功且稳定条件满足且复位动作成功；
         FAIL=定位到但点击/稳定条件/复位任一失败（原因写入 record）；
         NOTFOUND=所有候选定位器都未找到可见元素。NOTFOUND 永不计为 OK。
宿主 chrome 例外（r35 核实）：13（tab 关闭钮）只 hover+只读断言显现，不点击；
         14（新标签页钮）视口依赖，DOM 在场即过。见 README 已知坑 12/13。
"""
import argparse
import base64
import datetime
import json
import os
import sys
import time
import traceback

from playwright.sync_api import sync_playwright


def _safe_dismiss(d):
    try:
        d.dismiss()
    except Exception:
        pass

# 宿主 chrome 控件的只读断言 JS（r35 核实后新增；这类控件不点击，详见 README 已知坑 12/13）
# 13 右栏 tab 关闭钮：hover tab 条后应显现；hit=self 即可点，hit=tab 标题=宿主样式拦截（不苛求点击）。
HOVER_CHECK_JS_CLOSE = """() => {
  const btn = document.querySelector('[data-dockkit-tab-close]');
  if (!btn) return { present: false };
  const r = btn.getBoundingClientRect();
  const st = getComputedStyle(btn);
  const top = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2));
  return { present: true,
    rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
    visible: r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.opacity !== '0',
    hit: top ? (top === btn || btn.contains(top) ? 'self'
      : top.tagName + '.' + (typeof top.className === 'string' ? top.className.slice(0, 30) : '')) : 'null' };
}"""
# 14 右栏新标签页钮：r35 实测 rect=[1281,10,28,28]、窗宽 1267 —— 按钮整体在视口外
# （tab 条右缘=窗缘），hover tab 条也不移入。口径改为「DOM 在场即过 + note 说明视口依赖」。
DOM_CHECK_JS_NEW_TAB = """() => {
  const btn = document.querySelector('[aria-label="新标签页"]');
  if (!btn) return { present: false };
  const r = btn.getBoundingClientRect();
  const inVp = r.width > 0 && r.right > 0 && r.left < innerWidth;
  return { present: true,
    rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
    inVp, vw: innerWidth,
    note: inVp ? ('视口内在场(未点击：宿主 chrome 闸钮)，x=' + Math.round(r.left) + ' vw=' + innerWidth)
      : ('宿主 chrome，视口依赖不计点击：窗宽 ' + innerWidth + ' 下按钮 x=' + Math.round(r.left) +
         ' 整体在视口外（tab 条右缘=窗缘，hover 不移入）；DOM 在场即过') };
}"""

# r35 右栏分栏态复位/终态断言用 JS（宿主事实见 README 已知坑 14）：
#   当前会话 id 取宿主持久化快照键 dsh.sessions.current（形如 {"sessionId":"session-..."}）；
#   右栏 layout 存 localStorage['dsh.sidebar-right.v1.<sid>'].bySession[sid].layout，
#   layout.nodes[layout.rootId].kind 为 'pane' 或 'split'（split 节点 children=[paneId,paneId]）。
CURRENT_SID_JS = """() => {
  const parseSid = (v) => {
    if (!v) return null;
    if (typeof v === 'string') return /^session-/.test(v) ? v : null;
    if (typeof v === 'object') {
      for (const k of ['sessionId', 'session', 'id']) {
        if (typeof v[k] === 'string' && /^session-/.test(v[k])) return v[k];
      }
      for (const k of Object.keys(v)) {
        const r = parseSid(v[k]);
        if (r) return r;
      }
    }
    return null;
  };
  try {
    const raw = localStorage.getItem('dsh.sessions.current');
    let cur = null;
    try { cur = JSON.parse(raw); } catch (e) { cur = raw; }
    return parseSid(cur);
  } catch (e) { return null; }
}"""

RIGHT_LAYOUT_JS = """(sid) => {
  const out = { sid: sid, rootId: null, root: null, panes: 0, tabs: 0, error: '' };
  if (!sid) { out.error = '当前会话 id 未解析(dsh.sessions.current)'; return out; }
  try {
    const raw = localStorage.getItem('dsh.sidebar-right.v1.' + sid);
    if (!raw) { out.error = '无右栏 layout 存档键'; return out; }
    const obj = JSON.parse(raw);
    const layout = obj && obj.bySession && obj.bySession[sid] && obj.bySession[sid].layout;
    if (!layout || !layout.nodes) { out.error = 'layout 存档为空'; return out; }
    const countPanes = (id, seen) => {
      const n = layout.nodes[id];
      if (!n || seen[id]) return 0;
      seen[id] = 1;
      if (n.kind === 'pane') return 1;
      if (n.kind === 'split') return (n.children || []).reduce((s, c) => s + countPanes(c, seen), 0);
      return 0;
    };
    out.rootId = layout.rootId || null;
    const root = layout.nodes[out.rootId];
    out.root = root ? (root.kind || null) : null;
    out.panes = countPanes(out.rootId, {});
    out.tabs = layout.tabs ? Object.keys(layout.tabs).length : 0;
    out.nodes = Object.keys(layout.nodes).map((k) => k + ':' + (layout.nodes[k] && layout.nodes[k].kind));
  } catch (e) { out.error = String(e).slice(0, 200); }
  return out;
}"""

# 关闭第二格（非根 pane）最后一个 tab：第二格 = x > 45%vw 的 [data-dockkit-strip] 中最后一个。
# 必须至少两条 strip（split 两格各一条）；只剩一条说明第二格已空/已 merge，此时不能动
# 那一条（否则会误关第一格 tab）。关闭钮用 elementFromPoint 命中 + closest 优先，
# 命中被 tab 标题拦截时回退到关闭钮本体 .click()（宿主实证可触发）。
CLOSE_SECOND_PANE_TAB_JS = """() => {
  const strips = [...document.querySelectorAll('[data-dockkit-strip]')].map((el) => {
    const r = el.getBoundingClientRect();
    return { el: el, x: r.left, w: r.width, h: r.height };
  }).filter((s) => s.w > 2 && s.h > 2);
  const right = strips.filter((s) => s.x > innerWidth * 0.45);
  if (strips.length < 2 || right.length < 1) {
    return { closed: false, why: '第二格 tab 条不足(strips=' + strips.length + ', right=' + right.length + ')',
      strips: strips.length };
  }
  const second = right[right.length - 1];
  const tabs = [...second.el.querySelectorAll('[role="tab"]')];
  if (!tabs.length) return { closed: false, why: '第二格无 tab', strips: strips.length };
  const tab = tabs[tabs.length - 1];
  const closes = [...second.el.querySelectorAll('[data-dockkit-tab-close]')].filter((c) => {
    const r = c.getBoundingClientRect();
    if (!(r.width > 2 && r.height > 2)) return false;
    const st = getComputedStyle(c);
    return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
  });
  // 取第二格内可见关闭钮中最后一个（DOM 顺序靠右，即最后一 tab 的关闭钮）；
  // 兜底再取该 tab 自身关闭钮。
  let btn = closes[closes.length - 1] || tab.querySelector('[data-dockkit-tab-close]');
  if (!btn) return { closed: false, why: '第二格最后一 tab 无可见关闭钮', strips: strips.length };
  const r = btn.getBoundingClientRect();
  const top = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2));
  const hitBtn = top && top.closest ? top.closest('[data-dockkit-tab-close]') : null;
  const target = hitBtn || btn;
  const tabText = (tab.textContent || '').trim().slice(0, 30);
  target.click();
  return { closed: true, usedHit: !!hitBtn, tab: tabText, strips: strips.length };
}"""

# ---------------------------------------------------------------- 入口清单 ----
# 每项：
#   id/name            唯一 id 与展示名
#   pre                 前置稳定态（见 PRE_FUNCS），None=只做 escape 回基准
#   cands               候选定位器 [(描述, locator 工厂)]，取第一个可见者
#   wait_ms             点击后固定沉降等待
#   expect              稳定条件 {'sel':..., 'attr':'k=v'} 或 {'absent': sel}
#   post                复位动作（见 POST_FUNCS），None=不复位
# 增删入口：直接增删本列表条目即可（见 README「入口清单增删」）。
def build_entries(args):
    C = args.contact
    return [
        # ---- A 基准与左栏主入口（展开态） ----
        dict(id='01', name='基准态截图（不点击）', pre='home', cands=None, wait_ms=0,
             expect=None, post=None),
        dict(id='02', name='新会话（新建会话行）', pre='home',
             cands=lambda pg: [('aria=新建会话 nth1', pg.locator('[aria-label="新建会话"]').nth(1)),
                               ('aria=新建会话 nth0', pg.locator('[aria-label="新建会话"]').nth(0))],
             wait_ms=900, expect=None, post=None),
        dict(id='03', name='用户会话（sub-tab）', pre='agentview',
             cands=lambda pg: [('a2a-tab 用户会话', pg.locator('.a2a-tab', has_text='用户会话'))],
             wait_ms=700, expect=None, post=None),
        dict(id='04', name='对外智能体入口', pre='home',
             cands=lambda pg: [('aria=对外智能体入口', pg.locator('[aria-label="对外智能体入口"]'))],
             wait_ms=800, expect=None, post=None),
        dict(id='05', name='插件（左栏）', pre='home',
             cands=lambda pg: [('aria=插件', pg.locator('[aria-label="插件"]'))],
             wait_ms=800, expect=None, post=None),
        dict(id='06', name='自动化任务', pre='home',
             cands=lambda pg: [('aria=自动化任务', pg.locator('[aria-label="自动化任务"]'))],
             wait_ms=800, expect=None, post=None),
        dict(id='07', name='智能体联系人（sub-tab）', pre='agentview',
             cands=lambda pg: [('a2a-tab 智能体联系人', pg.locator('.a2a-tab', has_text='智能体联系人'))],
             wait_ms=600, expect=None, post=None),
        dict(id='08', name='联系人行（%s）' % C, pre='contacts',
             cands=lambda pg: [('a2a-contact-row', pg.locator('.a2a-contact-row').filter(has_text=C))],
             wait_ms=1100, expect=None, post=None),
        dict(id='09', name='插件市场', pre='home',
             cands=lambda pg: [('aria=插件市场', pg.locator('[aria-label="插件市场"]'))],
             wait_ms=800, expect=None, post=None),
        dict(id='10', name='远程控制', pre='home',
             cands=lambda pg: [('aria=远程控制', pg.locator('[aria-label="远程控制"]'))],
             wait_ms=800, expect=None, post='escape'),
        dict(id='11', name='更多（账号菜单）', pre='home',
             cands=lambda pg: [('aria=账号菜单', pg.locator('[aria-label="账号菜单"]')),
                               ('text=更多(底部)', pg.get_by_text('更多', exact=True).last)],
             wait_ms=800, expect=None, post='escape'),
        dict(id='12', name='资源中心菜单锚点', pre='home',
             cands=lambda pg: [('data-a2a-res-menu', pg.locator('[data-a2a-res-menu]'))],
             wait_ms=500, expect={'sel': '.a2a-res-menu[data-open="1"]'}, post='escape'),

        # ---- B 右栏（联系人上下文）：宿主 tab 条控件 ----
        dict(id='13', name='右栏 tab 关闭按钮（宿主 chrome：hover 显现断言，点击不苛求）', pre='contact_open',
             hover=dict(hover_sel='[data-dockkit-tab-title]', settle_ms=600,
                        note='r35 核实：关闭钮属宿主 tab 条 chrome，点击被 tab 标题拦截（悬停才交互）——只 hover+只读断言，不点击'),
             cands=None, wait_ms=0, expect=None, post=None,
             check_js=HOVER_CHECK_JS_CLOSE),
        dict(id='14', name='右栏新增 tab 按钮（宿主 chrome，视口依赖：DOM 在场即过，不点击）', pre='right_expanded',
             cands=None, wait_ms=0, expect=None, post=None,
             dom_check=DOM_CHECK_JS_NEW_TAB),
        dict(id='15', name='右栏全屏按钮（点开再点回）', pre='contact_open',
             cands=lambda pg: [('aria=全屏', pg.locator('[aria-label="全屏"]'))],
             wait_ms=700, expect=None, post='exit_fullscreen'),
        dict(id='16', name='右栏分栏按钮（点开再点回复位）', pre='contact_open',
             cands=lambda pg: [('aria=分栏', pg.locator('[aria-label="分栏"]')),
                               ('aria 含 分栏', pg.locator('[aria-label*="分栏"]'))],
             wait_ms=700, expect=None, post='split_restore'),
        dict(id='17', name='右栏收起按钮（收起再展开复位）', pre='contact_open',
             cands=lambda pg: [('aria=收起右侧边栏', pg.locator('[aria-label="收起右侧边栏"]'))],
             wait_ms=700, expect=None, post='expand_right'),

        # ---- C 右栏（联系人上下文）：插件三 tab + 详情编辑入口 ----
        dict(id='18', name='联系人协作 tab', pre='contact_open',
             cands=lambda pg: [('cp-tab=collab', pg.locator('[data-a2a-cp-tab="collab"]'))],
             wait_ms=600, expect={'sel': '[data-a2a-cp-tab="collab"][data-active="1"]'}, post='cp_collab'),  # r35 复位纪律：视图态变更必复位
        dict(id='19', name='联系人详情 tab', pre='contact_open',
             cands=lambda pg: [('cp-tab=detail', pg.locator('[data-a2a-cp-tab="detail"]'))],
             wait_ms=600, expect={'sel': '[data-a2a-cp-tab="detail"][data-active="1"]'}, post='cp_collab'),  # r35 复位纪律：视图态变更必复位
        dict(id='20', name='审批·审计 tab', pre='contact_open',
             cands=lambda pg: [('cp-tab=review', pg.locator('[data-a2a-cp-tab="review"]'))],
             wait_ms=600, expect={'sel': '[data-a2a-cp-tab="review"][data-active="1"]'}, post='cp_collab'),  # r35 复位纪律：视图态变更必复位
        dict(id='21', name='改名（打开即取消，不保存）', pre='contact_detail',
             cands=lambda pg: [('data-a2a-selfname-edit', pg.locator('[data-a2a-selfname-edit]'))],
             wait_ms=500, expect={'sel': '[data-a2a-selfname-input]'}, post='cancel_selfname'),
        dict(id='22', name='编辑备注（打开即取消，不保存）', pre='contact_detail',
             cands=lambda pg: [('data-a2a-remark-edit', pg.locator('[data-a2a-remark-edit]'))],
             wait_ms=500, expect={'sel': '[data-a2a-remark-input]'}, post='cancel_remark'),

        # ---- D 资源中心菜单项（每项独立重开菜单，规避视图切走依赖） ----
        dict(id='23', name='发现（附近智能体）', pre='res_menu',
             cands=lambda pg: [('res-entry=发现', pg.locator('[data-a2a-res-entry="发现（附近智能体）"]'))],
             wait_ms=900, expect=None, post='escape'),
        dict(id='24', name='能力声明与策略', pre='res_menu',
             cands=lambda pg: [('res-entry=能力声明', pg.locator('[data-a2a-res-entry="能力声明与策略"]'))],
             wait_ms=900, expect=None, post='escape'),
        dict(id='25', name='协作设置', pre='res_menu',
             cands=lambda pg: [('res-entry=协作设置', pg.locator('[data-a2a-res-entry="协作设置"]'))],
             wait_ms=900, expect=None, post='escape'),
        dict(id='26', name='对外工作区（空态页）', pre='res_menu',
             cands=lambda pg: [('res-entry=对外工作区', pg.locator('[data-a2a-res-entry="对外工作区"]'))],
             wait_ms=900, expect=None, post='escape'),
        dict(id='27', name='记忆与知识库（空态页）', pre='res_menu',
             cands=lambda pg: [('res-entry=记忆与知识库', pg.locator('[data-a2a-res-entry="记忆与知识库"]'))],
             wait_ms=900, expect=None, post='escape'),

        # ---- E 侧栏收起态重走主入口，最后必须展开复位 ----
        dict(id='28', name='侧栏收起按钮', pre='home',
             cands=lambda pg: [('aria=收起侧边栏', pg.locator('[aria-label="收起侧边栏"]'))],
             wait_ms=800, expect=None, post=None),
        dict(id='29', name='收起态-新会话', pre='collapsed',
             cands=lambda pg: [('aria=新建会话 nth1', pg.locator('[aria-label="新建会话"]').nth(1)),
                               ('aria=新建会话 nth0', pg.locator('[aria-label="新建会话"]').nth(0))],
             wait_ms=900, expect=None, post=None),
        dict(id='30', name='收起态-智能体联系人', pre='collapsed',
             note='收起态下 .a2a-tab 宽度=0（真不在场）——疑似产品缺陷，非脚本待修',
             cands=lambda pg: [('a2a-tab 智能体联系人', pg.locator('.a2a-tab', has_text='智能体联系人'))],
             wait_ms=900, expect=None, post=None),
        dict(id='31', name='收起态-资源中心菜单', pre='collapsed',
             cands=lambda pg: [('data-a2a-res-menu', pg.locator('[data-a2a-res-menu]'))],
             wait_ms=600, expect={'sel': '.a2a-res-menu[data-open="1"]'}, post='escape'),
        dict(id='32', name='侧栏展开按钮（终态必须展开）', pre='collapsed',
             cands=lambda pg: [('aria=打开侧边栏', pg.locator('[aria-label="打开侧边栏"]')),
                               ('aria 含 打开侧边栏', pg.locator('[aria-label*="打开侧边栏"]')),
                               ('aria=展开侧边栏', pg.locator('[aria-label="展开侧边栏"]')),
                               ('收起按钮本体(toggle)', pg.locator('[aria-label="收起侧边栏"]'))],
             wait_ms=800, expect=None, post='ensure_expanded'),
    ]


# ---------------------------------------------------------------- DOM 摘要 ----
SUMMARY_JS = """() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const cnt = (sel) => { try { return [...document.querySelectorAll(sel)].filter(vis).length; } catch (e) { return -1; } };
  let fixedA2a = 0;
  try {
    for (const el of document.querySelectorAll('*')) {
      if (!vis(el)) continue;
      const pos = getComputedStyle(el).position;
      if (pos !== 'fixed') continue;
      const a2a = (typeof el.className === 'string' && el.className.includes('a2a')) ||
        [...el.attributes].some((a) => a.name.startsWith('data-a2a'));
      if (a2a) fixedA2a += 1;
    }
  } catch (e) { fixedA2a = -1; }
  const dtabs = [...document.querySelectorAll('[data-a2a-cp-tab]')].map((el) => ({
    label: (el.textContent || '').trim(), active: el.getAttribute('data-active') === '1', visible: vis(el),
  }));
  let sidebarCollapsed = null;
  try {
    const lbl = document.querySelector('.a2a-res-menu-label');
    sidebarCollapsed = lbl ? !vis(lbl) : null;
  } catch (e) {}
  return {
    title: document.title,
    bubbles_visible: cnt('[data-slot="conversation.chat.node"]'),
    composer_present: !!document.querySelector('[data-a2a-composer]'),
    composer_visible: cnt('[data-a2a-composer]') > 0,
    fixed_plugin_nodes: fixedA2a,
    contact_panel_visible: cnt('[data-a2a-contact-panel]') > 0,
    resview_visible: cnt('[data-a2a-resview]') > 0,
    res_menu_open: !!document.querySelector('[data-a2a-res-menu][data-open="1"]'),
    sidebar_collapsed: sidebarCollapsed,
    dtabs,
  };
}"""


class Sweeper:
    def __init__(self, args):
        self.args = args
        self.out = args.out
        os.makedirs(self.out, exist_ok=True)
        self.pw = None
        self.browser = None
        self.pg = None
        self.cdp = None
        self.page_errors = []
        self.records = []
        self.shot_idx = 0
        self.recovered_fullscreen = 0
        self.u4 = None
        self.fake = {}
        self.final_state = None

    # -- 基础设施 --
    def connect(self):
        self.pw = sync_playwright().start()
        self.browser = self.pw.chromium.connect_over_cdp(self.args.cdp, timeout=15000)
        ctx = self.browser.contexts[0]
        self.pg = None
        for x in ctx.pages:
            if self.args.url_flag in (x.url or ''):
                self.pg = x
                break
        if self.pg is None:
            urls = [x.url for c in self.browser.contexts for x in c.pages]
            raise RuntimeError('真页面未找到（url 不含 %s）；全部 targets: %r' % (self.args.url_flag, urls))
        self.pg.bring_to_front()
        self.pg.set_default_timeout(5000)
        # 未处理的 JS dialog 会挂起 CDP（Page.captureScreenshot 永等）——一律自动
        # dismiss（=弹窗的「取消」侧，符合只读纪律：不确认任何破坏性动作）。
        self.pg.on('dialog', lambda d: _safe_dismiss(d))
        self.pg.on('pageerror', lambda e: self.page_errors.append(str(e)[:300]))
        self.cdp = self.pg.context.new_cdp_session(self.pg)

    def shot(self, tag):
        # Desktop 下 Playwright 截图偶发超时 → raw CDP Page.captureScreenshot
        self.pg.bring_to_front()
        self.pg.wait_for_timeout(150)
        res = self.cdp.send('Page.captureScreenshot', {'format': 'png', 'optimizeForSpeed': True})
        self.shot_idx += 1
        path = os.path.join(self.out, '%02d-%s.png' % (self.shot_idx, tag))
        with open(path, 'wb') as f:
            f.write(base64.b64decode(res['data']))
        return os.path.basename(path)

    def dom_summary(self):
        try:
            return self.pg.evaluate(SUMMARY_JS)
        except Exception as e:
            return {'error': str(e)[:200]}

    # -- 前置稳定态 --
    def _ensure_not_fullscreen(self):
        # 真实例上右栏可能进入全屏态（左栏整体离场，后续入口全部失联）。
        # 判据：插件 res-menu-label 从 DOM 消失（收起态=在场但隐藏，全屏=卸载）。
        # 处置：点含「全屏」aria 的按钮退出；不行再 Esc。记录动作供报告归因。
        pg = self.pg
        try:
            gone = pg.evaluate("() => !document.querySelector('.a2a-res-menu-label')")
            if not gone:
                return None
            self.recovered_fullscreen += 1
            self.recovered_fullscreen = True
            d = self._click_first_visible([
                ('aria 含 全屏(退出)', pg.locator('[aria-label*="全屏"]')),
            ], timeout=2500)
            pg.wait_for_timeout(600)
            if pg.evaluate("() => !!document.querySelector('.a2a-res-menu-label')"):
                return 'exit-click'
            pg.keyboard.press('Escape')
            pg.wait_for_timeout(600)
            if pg.evaluate("() => !!document.querySelector('.a2a-res-menu-label')"):
                return 'escape'
            return 'failed'
        except Exception:
            return 'error'

    def _click_first_visible(self, cands, timeout=4000):
        for desc, loc in cands:
            try:
                n = loc.count()
            except Exception:
                n = 0
            for i in range(max(n, 0)):
                it = loc.nth(i)
                try:
                    if it.is_visible():
                        it.click(timeout=timeout)
                        return desc
                except Exception:
                    continue
        return None

    def pre_state(self, name):
        pg = self.pg
        if name == 'home':
            pg.keyboard.press('Escape')
            pg.wait_for_timeout(250)
            self._ensure_not_fullscreen()
            return True, ''
        if name == 'agentview':
            ok, msg = self.pre_state('home')
            d = self._click_first_visible([('aria=对外智能体入口', pg.locator('[aria-label="对外智能体入口"]'))])
            pg.wait_for_timeout(600)
            return (ok and d is not None), ('' if d else '对外智能体入口不可见')
        if name == 'contacts':
            ok, msg = self.pre_state('agentview')
            d = self._click_first_visible([('a2a-tab 智能体联系人', pg.locator('.a2a-tab', has_text='智能体联系人'))])
            pg.wait_for_timeout(500)
            return (ok and d is not None), ('' if d else '智能体联系人 sub-tab 不可见')
        if name == 'contact_open':
            ok, msg = self.pre_state('contacts')
            d = self._click_first_visible(
                [('a2a-contact-row', pg.locator('.a2a-contact-row').filter(has_text=self.args.contact))])
            pg.wait_for_timeout(900)
            return (ok and d is not None), ('' if d else '联系人行 %s 不可见' % self.args.contact)
        if name == 'contact_detail':
            ok, msg = self.pre_state('contact_open')
            d = self._click_first_visible([('cp-tab=detail', pg.locator('[data-a2a-cp-tab="detail"]'))])
            pg.wait_for_timeout(500)
            return (ok and d is not None), ('' if d else '联系人详情 tab 不可见')
        if name == 'res_menu':
            ok, msg = self.pre_state('home')
            d = self._click_first_visible([('data-a2a-res-menu', pg.locator('[data-a2a-res-menu]'))])
            pg.wait_for_timeout(350)
            opened = pg.locator('.a2a-res-menu[data-open="1"]').count() > 0
            return (ok and opened), ('' if opened else '资源中心菜单未张开')
        if name == 'collapsed':
            lbl = pg.locator('.a2a-res-menu-label')
            if lbl.count() == 0:
                return False, '侧栏不在场（疑似右栏全屏态未退出）'
            try:
                if lbl.first.is_visible():
                    collapsed = False
                else:
                    collapsed = True
            except Exception:
                collapsed = True
            return collapsed, ('' if collapsed else '侧栏当前不是收起态')
        if name == 'right_expanded':
            # r35：右栏展开态（不要求联系人面板）——新增 tab 按钮只在展开态可见。
            ok, msg = self.pre_state('home')
            if not ok: return False, msg
            o, m2 = self.post_action('expand_right', {}, '')
            return True, ('' if o else m2)
        return False, '未知前置态 %s' % name

    # -- 右栏分栏态探测/复位（r35 宿主事实，见 README 已知坑 14） --
    def right_layout(self):
        try:
            sid = self.pg.evaluate(CURRENT_SID_JS)
            lay = self.pg.evaluate(RIGHT_LAYOUT_JS, sid)
            if not isinstance(lay, dict):
                return {'error': 'layout 返回非 dict', 'root': None, 'panes': 0}
            return lay
        except Exception as ex:
            return {'error': str(ex)[:200], 'root': None, 'panes': 0}

    def split_restore(self):
        """解除右栏分栏态：宿主「分栏」按钮只分不合（再点只会撞两格上限 disabled），
        合法复位=逐个关闭第二格（非根 pane）的 tab，关到第二格为空后宿主 planSettle
        自动 merge 空 pane，layout root 回到 pane。返回 ok=(root=='pane')。"""
        pg = self.pg
        lay = self.right_layout()
        if lay.get('error'):
            return False, '读取右栏 layout 失败: %s' % lay['error']
        if lay.get('root') == 'pane':
            return True, ''
        if lay.get('root') != 'split':
            return False, '右栏 layout root 非 pane/split: root=%r panes=%s' % (
                lay.get('root'), lay.get('panes'))
        for _ in range(6):
            try:
                r = pg.evaluate(CLOSE_SECOND_PANE_TAB_JS) or {}
            except Exception as ex:
                r = {'closed': False, 'why': 'evaluate 异常: %s' % str(ex)[:160]}
            pg.wait_for_timeout(800)
            lay = self.right_layout()
            if lay.get('root') == 'pane':
                return True, ''
            if not r.get('closed'):
                return False, '分栏未复位: root=%s panes=%s（%s）' % (
                    lay.get('root'), lay.get('panes'), r.get('why') or '第二格无可关 tab')
        return False, '分栏未复位: root=%s panes=%s（关闭 6 次后仍未 merge）' % (
            lay.get('root'), lay.get('panes'))

    def heal_initial_split(self):
        """run() 开始时自愈残留分栏，保证脏分栏不污染整轮。"""
        lay = self.right_layout()
        if lay.get('root') != 'split':
            return False
        ok, msg = self.split_restore()
        if ok:
            print('[自愈] 初始右栏为分栏态，已复位')
        else:
            print('[自愈] 初始右栏为分栏态，复位失败：%s' % msg)
        return ok

    # -- 复位动作（失败会把该入口降级为 FAIL，保证不留脏态） --
    def post_action(self, name, entry, used_desc):
        # r35 复位纪律（宿主事实，防倒退）：宿主「分栏」按钮只分不合——只调
        # sidebar.split(paneId)，再点不会回到 pane（两格时变「已达两格上限」disabled）。
        # 合法复位 = 逐个关闭非根 pane（第二格）的 tab，关到第二格为空后宿主
        # planSettle 自动 merge 空 pane，layout root 回到 pane。
        # 切忌改回「再点一次分栏钮」：那只会再次 split 或撞 disabled。
        pg = self.pg
        if name == 'escape':
            pg.keyboard.press('Escape')
            pg.wait_for_timeout(300)
            return True, ''
        if name == 'exit_fullscreen':
            # 全屏态下按钮 aria 可能变化（全屏↔退出全屏），先试同候选，再试含
            # 「全屏」的任意按钮，最后 Esc；以联系人面板回场为复位判据。
            clicked = self._click_first_visible([
                ('aria=全屏', pg.locator('[aria-label="全屏"]')),
                ('aria 含 全屏', pg.locator('[aria-label*="全屏"]')),
            ])
            pg.wait_for_timeout(500)
            if pg.locator('[data-a2a-contact-panel]').count() > 0 and \
                    pg.locator('[data-a2a-contact-panel]').first.is_visible():
                return True, ''
            pg.keyboard.press('Escape')
            pg.wait_for_timeout(500)
            ok = pg.locator('[data-a2a-contact-panel]').count() > 0 and \
                pg.locator('[data-a2a-contact-panel]').first.is_visible()
            return ok, ('' if ok else '全屏未退出：联系人面板未回场')
        if name == 'click_same':
            for desc, loc in entry['cands'](pg):
                try:
                    if loc.first.is_visible():
                        loc.first.click(timeout=3000)
                        pg.wait_for_timeout(400)
                        return True, ''
                except Exception:
                    continue
            return False, '复位点击同一按钮失败'
        if name == 'split_restore':
            return self.split_restore()
        if name == 'cp_collab':
            # r35 复位纪律：tab 切换后回协作 tab（视图态变更必复位）。
            try:
                t = pg.locator('[data-a2a-cp-tab="collab"]')
                if t.count() > 0 and t.first.is_visible():
                    t.first.click(timeout=3000)
                    pg.wait_for_timeout(300)
            except Exception:
                pass
            return True, ''
        if name == 'restore_contact':
            ok, msg = self.pre_state('contact_open')
            return ok, msg
        if name == 'expand_right':
            # 收起态右栏的展开按钮 aria 以运行期发现为准（历史候选
            # 「展开右侧边栏」曾漏）：读右半屏含「展开/打开」的可见按钮 aria，
            # 再用 locator 精确点击（可 trust 输入管线），以联系人面板回场为准。
            aria = self.pg.evaluate("""() => {
              const btns = [...document.querySelectorAll('button[aria-label]')]
                .filter((e) => { const r = e.getBoundingClientRect(); if (!(r.width > 0)) return false;
                  const t = e.getAttribute('aria-label') || '';
                  return (t.includes('展开') || t.includes('打开')) && (t.includes('右') || r.left > innerWidth * 0.55); });
              return btns.length ? btns[0].getAttribute('aria-label') : null;
            }""")
            if aria:
                ok = self._click_first_visible([('aria=%s(发现)' % aria, pg.locator('[aria-label="%s"]' % aria))])
                pg.wait_for_timeout(500)
            else:
                ok = None
            visible = pg.locator('[data-a2a-contact-panel]')
            restored = visible.count() > 0 and visible.first.is_visible()
            if not restored:
                # 兜底：右栏可能整条被收起成细条，aria 未含展开字样——尝试
                # 右半屏任意可见 iconButton 含「侧」字样。
                ok2 = self._click_first_visible([
                    ('aria 含 右侧边栏', pg.locator('[aria-label*="右侧边栏"]')),
                    ('aria 含 右栏', pg.locator('[aria-label*="右栏"]')),
                ])
                pg.wait_for_timeout(500)
                restored = visible.count() > 0 and visible.first.is_visible()
                if not ok and not ok2:
                    return False, '右栏展开按钮未找到（aria 发现=%r）' % aria
            return restored, ('' if restored else '点击后联系人面板仍未回场')
        if name == 'ensure_expanded':
            lbl = pg.locator('.a2a-res-menu-label')
            try:
                if lbl.count() > 0 and lbl.first.is_visible():
                    return True, ''
            except Exception:
                pass
            ok = self._click_first_visible([
                ('aria=打开侧边栏', pg.locator('[aria-label="打开侧边栏"]')),
                ('aria 含 打开侧边栏', pg.locator('[aria-label*="打开侧边栏"]')),
                ('aria=展开侧边栏', pg.locator('[aria-label="展开侧边栏"]')),
                ('aria 含 展开侧边栏', pg.locator('[aria-label*="展开侧边栏"]')),
                ('收起按钮本体(toggle)', pg.locator('[aria-label="收起侧边栏"]')),
            ])
            pg.wait_for_timeout(500)
            return (ok is not None), ('' if ok else '终态展开失败：侧栏仍收起')
        if name == 'cancel_selfname':
            c = pg.locator('[data-a2a-detail-selfname]').get_by_text('取消', exact=True)
            if c.count() > 0 and c.first.is_visible():
                c.first.click(timeout=3000)
                pg.wait_for_timeout(300)
            gone = pg.locator('[data-a2a-selfname-input]').count() == 0
            return gone, '' if gone else '改名编辑态未复位（输入框仍在场）'
        if name == 'cancel_remark':
            c = pg.locator('[data-a2a-detail-remark]').get_by_text('取消', exact=True)
            if c.count() > 0 and c.first.is_visible():
                c.first.click(timeout=3000)
                pg.wait_for_timeout(300)
            gone = pg.locator('[data-a2a-remark-input]').count() == 0
            return gone, '' if gone else '备注编辑态未复位（输入框仍在场）'
        return True, ''

    # -- 单入口执行 --
    def run_entry(self, e):
        pg = self.pg
        rec = dict(id=e['id'], name=e['name'], status='OK', locator=None, error='',
                   note=e.get('note', ''), expect_ok=None, post_ok=None, shot=None,
                   summary=None, ms=0)
        t0 = time.time()
        try:
            # 1) 前置态
            if e['pre']:
                ok, msg = self.pre_state(e['pre'])
                if not ok:
                    rec['status'] = 'FAIL'
                    rec['error'] = '前置态 %s 未就绪：%s' % (e['pre'], msg or 'unknown')
                    rec['shot'] = self.shot(e['id'] + '-preFAIL')
                    rec['summary'] = self.dom_summary()
                    return rec

            # 1.5) hover 显现类（宿主 chrome 悬停交互控件）：真鼠标 hover + 只读断言，
            # 不点击——这类钮点击要么被宿主样式拦截要么改变 tab 态（r35 核实）。
            if e.get('hover'):
                hv = e['hover']
                moved = False
                try:
                    loc = pg.locator(hv['hover_sel'])
                    for i in range(max(loc.count(), 0)):
                        it = loc.nth(i)
                        try:
                            if it.is_visible():
                                box = it.bounding_box()
                                if box:
                                    pg.mouse.move(box['x'] + box['width'] / 2,
                                                  box['y'] + box['height'] / 2)
                                    moved = True
                                break
                        except Exception:
                            continue
                except Exception:
                    pass
                pg.wait_for_timeout(hv.get('settle_ms', 500))
                chk = {}
                try:
                    chk = pg.evaluate(e['check_js']) if e.get('check_js') else {}
                except Exception as ex:
                    chk = {'present': False, 'error': str(ex)[:200]}
                rec['locator'] = 'hover:%s%s' % (hv['hover_sel'], '' if moved else '(hover 未落)')
                rec['note'] = ((rec['note'] + '；') if rec['note'] else '') + hv.get('note', '')
                if chk.get('hit'):
                    rec['note'] += '；命中测试=%s' % chk['hit']
                rec['expect_ok'] = bool(chk.get('present') and chk.get('visible'))
                if not rec['expect_ok']:
                    rec['status'] = 'FAIL'
                    rec['error'] = 'hover 后目标未显现/不在场：%s' % json.dumps(chk, ensure_ascii=False)[:300]
                else:
                    rec['error'] = ''
                rec['shot'] = self.shot(e['id'] + ('' if rec['status'] == 'OK' else '-FAIL'))
                rec['summary'] = self.dom_summary()
                rec['ms'] = int((time.time() - t0) * 1000)
                return rec

            # 1.6) 视口依赖类（宿主 chrome 闸钮）：只读 DOM 在场检查，不点击。
            # 在场即 OK（note 记录视口内外与不点击原因）；不在场按口径记 NOTFOUND。
            if e.get('dom_check'):
                chk = {}
                try:
                    chk = pg.evaluate(e['dom_check'])
                except Exception as ex:
                    chk = {'present': False, 'error': str(ex)[:200]}
                rec['locator'] = 'dom-check'
                if chk.get('present'):
                    rec['expect_ok'] = True
                    rec['error'] = ''
                    if chk.get('note'):
                        rec['note'] = ((rec['note'] + '；') if rec['note'] else '') + chk['note']
                else:
                    rec['status'] = 'NOTFOUND'
                    rec['error'] = 'DOM 中未见目标：%s' % json.dumps(chk, ensure_ascii=False)[:200]
                rec['shot'] = self.shot(e['id'] + ('' if rec['status'] == 'OK' else '-FAIL'))
                rec['summary'] = self.dom_summary()
                rec['ms'] = int((time.time() - t0) * 1000)
                return rec

            # 2) 入口无定位器（基准截图类）
            if e['cands'] is None:
                pg.wait_for_timeout(e['wait_ms'])
                rec['shot'] = self.shot(e['id'] + '-baseline')
                rec['summary'] = self.dom_summary()
                rec['ms'] = int((time.time() - t0) * 1000)
                return rec

            # 3) 找入口（全部候选都无可见者 = NOTFOUND）
            desc = None
            for d, loc in e['cands'](pg):
                try:
                    n = loc.count()
                except Exception:
                    n = 0
                hit = False
                for i in range(max(n, 0)):
                    it = loc.nth(i)
                    try:
                        if not it.is_visible():
                            continue
                        if it.is_disabled():
                            rec['status'] = 'FAIL'
                            rec['error'] = '入口存在但 disabled（%s）' % d
                            rec['locator'] = d
                            break
                        try:
                            it.click(timeout=4000)
                        except Exception as ex:
                            # 审计令：退化支路已移除（不得 dispatch_event/el.click/
                            # force=True）。click 超时如实记 FAIL，原因=actionability
                            # timeout（元素 resolved 且可见但命中/稳定性检查未过）。
                            rec['status'] = 'FAIL'
                            rec['error'] = 'actionability timeout(%s): %s' % (d, str(ex)[:800])
                            rec['locator'] = d
                            break
                        desc = d
                        hit = True
                        break
                    except Exception as ex:
                        rec['error'] = ('点击异常(%s): %s' % (d, str(ex)[:800]))
                if hit:
                    rec['error'] = ''
                    break
                if rec['status'] == 'FAIL':
                    break
            rec['locator'] = desc
            if desc is None and rec['status'] != 'FAIL':
                rec['status'] = 'NOTFOUND'
                rec['error'] = rec['error'] or '全部候选定位器均无可见元素'
            if rec['status'] != 'OK':
                rec['shot'] = self.shot(e['id'] + '-fail')
                rec['summary'] = self.dom_summary()
                rec['ms'] = int((time.time() - t0) * 1000)
                return rec

            # 4) 稳定等待 + 稳定条件
            pg.wait_for_timeout(e['wait_ms'])
            exp = e['expect']
            if exp:
                ok = False
                try:
                    if 'absent' in exp:
                        ok = pg.locator(exp['absent']).count() == 0 or \
                            not pg.locator(exp['absent']).first.is_visible()
                    else:
                        sel = exp['sel']
                        pg.wait_for_selector(sel, state='visible', timeout=4000)
                        ok = True
                        if 'attr' in exp:
                            k, v = exp['attr'].split('=', 1)
                            ok = pg.locator(sel).first.get_attribute(k) == v
                except Exception as ex:
                    rec['error'] = '稳定条件未满足: %s' % str(ex)[:160]
                rec['expect_ok'] = ok
                if not ok:
                    rec['status'] = 'FAIL'

            # 5) 复位动作
            if e['post']:
                pok, pmsg = self.post_action(e['post'], e, desc)
                rec['post_ok'] = pok
                if not pok:
                    rec['status'] = 'FAIL'
                    rec['error'] = (rec['error'] + ' | ' if rec['error'] else '') + \
                        '复位失败(%s): %s' % (e['post'], pmsg)

            # 6) 截图 + DOM 摘要
            tag = e['id'] + ('' if rec['status'] == 'OK' else '-FAIL')
            rec['shot'] = self.shot(tag)
            rec['summary'] = self.dom_summary()
        except Exception as ex:
            rec['status'] = 'FAIL'
            rec['error'] = (rec['error'] + ' | ' if rec['error'] else '') + 'exception: ' + \
                ''.join(traceback.format_exception_only(type(ex), ex)).strip()[:800]
            try:
                rec['shot'] = self.shot(e['id'] + '-EXC')
                rec['summary'] = self.dom_summary()
            except Exception:
                pass
        rec['ms'] = int((time.time() - t0) * 1000)
        return rec

    # -- U4：真鼠标拖分栏线（page.mouse.move/down/move×N/up），逐帧截图+断言 --
    # 前置 contact_open（联系人会话窗，有 composer+正文行可测；r35 起断言为
    # 命中测试量法，见 U4_ASSERT_JS 注释与 README「U4 / U2 断言步骤」）。
    def _find_dividers(self):
        """只读发现左/右分栏分隔条：左栏容器右缘/右栏容器左缘的 30px 窗口内，
        宽≤12px 且高≥40% 视口的竖条元素。找不到=NOTFOUND（如实记录）。
        锚点=侧栏容器矩形边缘（run4 教训：label 右缘只有 96px，真分隔条在
        侧栏容器缘 ~288 处；量盒模型必须在可见态量——收起态元素天然 0×0）。"""
        return self.pg.evaluate("""() => {
          const cy = Math.round(innerHeight / 2);
          const label = document.querySelector('.a2a-res-menu-label');
          let railRight = 280;
          if (label) { let n = label.parentElement;
            for (let i = 0; i < 8 && n; i++, n = n.parentElement) {
              const r = n.getBoundingClientRect();
              if (r.width > 120 && r.width < 500 && r.left <= 20) { railRight = r.right; break; } } }
          const panel = document.querySelector('[data-a2a-contact-panel]');
          const pRect = panel ? panel.getBoundingClientRect() : null;
          const panelLeft = (pRect && pRect.width > 0) ? pRect.left : (innerWidth - 300);
          const probe = (from, to) => {
            const hits = [];
            for (let x = Math.round(from); x <= Math.round(to); x++) {
              const el = document.elementFromPoint(x, cy);
              if (!el) continue;
              const r = el.getBoundingClientRect();
              if (r.width <= 12 && r.height > innerHeight * 0.4) {
                hits.push({ x: Math.round(x), w: +r.width.toFixed(1), h: Math.round(r.height),
                  tag: el.tagName, cls: (typeof el.className === 'string' ? el.className : '').slice(0, 60) });
              }
            }
            return hits;
          };
          return { cy, railRight: Math.round(railRight), panelLeft: Math.round(panelLeft),
            leftCands: probe(railRight + 1, railRight + 30),
            rightCands: probe(panelLeft - 30, panelLeft - 1) };
        }""")

    U4_ASSERT_JS = """() => {
      // 命中测试量法（主会话 pm-layout-verify.py MEAS 片段真机实证版）。r35 教训：
      // [data-slot="main"] 是 display:contents 类节点、自身无盒模型（rect 0×0），
      // 按「可见」筛选必然落空 → 12 帧全误报「容器不在场」。本版不找容器，改测：
      // ①composer 最右一列中点 elementFromPoint 须命中自身/子孙（未被遮挡）；
      // ②中区可见正文行叶子（宽>4 高>8 无子元素有文本）逐行最右列中点命中测试，
      //   被外物盖住即 FAIL 并报出遮挡物 tagName.className；
      //   r35 复核修正：叶子盒模型必须按「裁剪后可见 rect」量——把 rect 与各层
      //   overflow 非 visible 的祖先 rect + 视口求交。否则三类假失败：
      //   ⓐ省略号截断的摘要行内联 span rect 可宽到 1278px（父容器 overflow:hidden
      //     才 389px）→ 探针落到右栏/视口外 elementFromPoint=null；
      //   ⓑ折叠体 height:0 + overflow:auto 里的节点（视觉不可见）仍占 layout rect；
      //   ⓒ滚到中区固定头部下方的正文行（滚动容器顶 y=76 已裁掉）探针命中头部。
      // ③三栏布局连续：左栏右缘 < composer 左缘 < composer 右缘 ≤ 右栏左缘。
      const name = (el) => el ? (el.tagName + '.' + (typeof el.className === 'string'
        ? el.className.split(/\\s+/).slice(0, 2).join('.') : '')) : 'null';
      const clipRect = (el) => {
        const r = el.getBoundingClientRect();
        let l = r.left, t = r.top, rt = r.right, b = r.bottom;
        for (let n = el.parentElement; n && n !== document.documentElement; n = n.parentElement) {
          const st = getComputedStyle(n);
          const nr = n.getBoundingClientRect();
          if (st.overflowX !== 'visible') { l = Math.max(l, nr.left); rt = Math.min(rt, nr.right); }
          if (st.overflowY !== 'visible') { t = Math.max(t, nr.top); b = Math.min(b, nr.bottom); }
        }
        l = Math.max(l, 0); t = Math.max(t, 0);
        rt = Math.min(rt, innerWidth); b = Math.min(b, innerHeight);
        return { left: l, top: t, right: rt, bottom: b, width: Math.max(0, rt - l), height: Math.max(0, b - t) };
      };
      const fails = [];
      const comp = document.querySelector('[contenteditable="true"][data-placeholder*="发消息"]');
      if (!comp) return { pass: false, fails: ['composer 不在场([contenteditable][data-placeholder*=发消息])'],
        rect: null, lines: 0, coveredLines: 0 };
      const cr = comp.getBoundingClientRect();
      const px = Math.round(cr.right - 3), py = Math.round(cr.top + cr.height / 2);
      const top = document.elementFromPoint(px, py);
      if (!(top && (top === comp || comp.contains(top))))
        fails.push('composer 最右列中点(' + px + ',' + py + ')被 ' + name(top) + ' 遮挡');
      // 左栏右缘 / 右栏左缘（同 _find_dividers 的锚定法；右栏缺席时 panelLeft 取
      // 越界大值，连续性断言自然退化、只在真遮挡时报错）
      let railRight = 280;
      const label = document.querySelector('.a2a-res-menu-label');
      if (label) { let n = label.parentElement;
        for (let i = 0; i < 8 && n; i++, n = n.parentElement) {
          const rr = n.getBoundingClientRect();
          if (rr.width > 120 && rr.width < 500 && rr.left <= 20) { railRight = rr.right; break; } } }
      const panel = document.querySelector('[data-a2a-contact-panel]');
      const pRect = panel ? panel.getBoundingClientRect() : null;
      const panelLeft = (pRect && pRect.width > 0) ? pRect.left : innerWidth + 999;
      if (!(railRight < cr.left))
        fails.push('三栏连续破: 左栏右缘 ' + Math.round(railRight) + ' >= composer 左缘 ' + Math.round(cr.left));
      if (!(cr.right <= panelLeft))
        fails.push('三栏连续破: composer 右缘 ' + Math.round(cr.right) + ' > 右栏左缘 ' + Math.round(panelLeft));
      const leaves = [...document.querySelectorAll('[data-slot="conversation.chat.node"] *')].filter((e) => {
        if (e.children.length !== 0 || !(e.textContent || '').trim()) return false;
        const b = clipRect(e);
        return b.width > 4 && b.height > 8;
      });
      let coveredLines = 0;
      for (const leaf of leaves.slice(-40)) { // 最近 40 行封顶，控单帧耗时
        const r = clipRect(leaf);
        const qx = Math.round(r.right - 2), qy = Math.round(r.top + r.height / 2);
        const t = document.elementFromPoint(qx, qy);
        if (!(t && (t === leaf || leaf.contains(t) || t.contains(leaf)))) {
          coveredLines += 1;
          if (coveredLines <= 3) fails.push('正文行「' + (leaf.textContent || '').trim().slice(0, 12) +
            '」中点(' + qx + ',' + qy + ')被 ' + name(t) + ' 遮挡');
        }
      }
      if (coveredLines > 3) fails.push('…另 ' + (coveredLines - 3) + ' 行同样被遮挡');
      return { pass: fails.length === 0, fails,
        rect: [Math.round(cr.left), Math.round(cr.top), Math.round(cr.width), Math.round(cr.height)],
        lines: leaves.length, coveredLines };
    }"""

    def _drag_divider(self, x0, cy, dx, tag, steps=6):
        """真鼠标拖一次分隔条：move→down→move×steps（每步截图+断言）→up→拖回原位。"""
        frames = []
        self.pg.mouse.move(x0, cy)
        self.pg.mouse.down()
        for i in range(1, steps + 1):
            self.pg.mouse.move(x0 + dx * i / steps, cy, steps=2)
            self.pg.wait_for_timeout(120)
            shot = self.shot('u4-%s-%d' % (tag, i))
            res = self.pg.evaluate(self.U4_ASSERT_JS)
            res['why'] = '; '.join(res.get('fails', []))
            res.update(phase=tag, frame=i, x=round(x0 + dx * i / steps, 1), shot=shot)
            frames.append(res)
        self.pg.mouse.up()
        self.pg.wait_for_timeout(300)
        # 复位：拖回原位（不设断言，只验几何回位）
        cur = frames[-1]['x'] if frames else x0 + dx
        self.pg.mouse.move(cur, cy)
        self.pg.mouse.down()
        self.pg.mouse.move(x0, cy, steps=8)
        self.pg.mouse.up()
        self.pg.wait_for_timeout(400)
        return frames

    def u4_drag_dividers(self):
        ok, msg = self.pre_state('contact_open')
        if not ok:
            return {'status': 'SKIP', 'why': 'contact_open 前置未就绪: %s' % msg, 'frames': []}
        geo = self._find_dividers()
        out = {'status': 'OK', 'geo': geo, 'frames': [], 'restore_ok': None}
        cy = geo['cy']
        if not geo['leftCands']:
            out['status'] = 'LEFT-NOTFOUND'
        else:
            lx = geo['leftCands'][0]['x']
            frames = self._drag_divider(lx, cy, 36, 'L')
            out['frames'].extend(frames)
        if not geo['rightCands']:
            out['status'] = (out['status'] + '+RIGHT-NOTFOUND') if out['status'] != 'OK' else 'RIGHT-NOTFOUND'
        else:
            rx = geo['rightCands'][-1]['x']
            frames = self._drag_divider(rx, cy, -36, 'R')
            out['frames'].extend(frames)
        # 几何回位校验（左右栏宽度与拖前差 ≤8px）
        geo2 = self._find_dividers()
        out['geo_after'] = geo2
        out['restore_ok'] = abs(geo2['railRight'] - geo['railRight']) <= 8 and \
            abs(geo2['panelLeft'] - geo['panelLeft']) <= 8
        return out

    # -- U2：假元素扫描（视觉有字/图标但自身盒模型 <2px 的插件交互意图节点） --
    U2_JS = """() => {
      // 口径（主会话裁定 2026-12-31）：
      //   ①display:contents 且伪元素 content 空/none → 非交互包装，跳过；
      //   ②display:contents 但伪元素 content 非空 → 单列「伪元素承载文字」清单交人判
      //     （旧构建折叠 chip 即此形态：[data-a2a-foldwrap]::after{content:attr(...)}，
      //     一律排除会漏掉真缺陷）；
      //   ③非 contents/none 的 0×0 且伪元素/子孙可见文字 → 真假元素候选。
      // 纪律：量盒模型必须在元素可见/展开态量；隐藏态天然 0×0 非证据。
      const fake = [];
      const pseudoCarriers = [];
      const isPlugin = (el) => {
        const cls = typeof el.className === 'string' ? el.className : '';
        if (cls.includes('a2a')) return true;
        if ([...el.attributes].some((a) => a.name.startsWith('data-a2a'))) return true;
        return !!el.closest('[data-a2a-contact-panel],[data-a2a-resview],[data-a2a-res-menu],[data-a2a-composer]');
      };
      const interactive = (el) => el.tagName === 'BUTTON' || el.tagName === 'A' ||
        ['button', 'tab', 'link'].includes(el.getAttribute('role') || '');
      const pseudo = (el, s) => {
        try { const c = getComputedStyle(el, s).content; return (c && c !== 'none' && c !== 'normal') ? c : null; }
        catch (e) { return null; }
      };
      const path = (el) => {
        const seg = []; let n = el;
        for (let i = 0; n && n.nodeType === 1 && i < 5; i++, n = n.parentElement) {
          let s = n.tagName.toLowerCase();
          if (n.id) s += '#' + n.id;
          else if (typeof n.className === 'string' && n.className.trim())
            s += '.' + n.className.trim().split(/\\s+/).slice(0, 2).join('.');
          seg.unshift(s);
        }
        return seg.join(' > ');
      };
      for (const el of document.querySelectorAll('*')) {
        if (!isPlugin(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width >= 2 && r.height >= 2) continue;
        const disp = getComputedStyle(el).display;
        const before = pseudo(el, '::before'), after = pseudo(el, '::after');
        const raw = (el.textContent || '').trim();
        const descVisible = !!raw && [...el.querySelectorAll('*')].some((c) => {
          const cr = c.getBoundingClientRect();
          return cr.width > 0 && cr.height > 0 && (c.textContent || '').trim();
        });
        if (disp === 'contents') {
          // 判定②：contents 包装层仅当伪元素承载文字才单列交人判
          if (before || after) pseudoCarriers.push({
            intent: interactive(el) ? 'button-ish' : 'plugin-node',
            path: path(el),
            rect: [Math.round(r.left), Math.round(r.top), +r.width.toFixed(1), +r.height.toFixed(1)],
            before: before && before.slice(0, 40), after: after && after.slice(0, 40),
            attrs: [...el.attributes].filter((a) => a.name.startsWith('data-')).map((a) => a.name).join(',').slice(0, 80),
            descText: raw.slice(0, 40) });
          if (pseudoCarriers.length >= 80) break;
          continue;
        }
        if (disp === 'none') continue; // 纪律：隐藏态 0×0 非证据
        // r35 教训：滚出视口上方的虚拟化历史行（如 y=-3830、高 0、无伪元素画字）
        // 不是假元素——假元素候选只统计 rect 与视口相交的节点。
        if (!(r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth)) continue;
        if (!before && !after && !descVisible) continue;
        fake.push({ intent: interactive(el) ? 'button-ish' : 'plugin-node',
          path: path(el),
          rect: [Math.round(r.left), Math.round(r.top), +r.width.toFixed(1), +r.height.toFixed(1)],
          before: before && before.slice(0, 30), after: after && after.slice(0, 30),
          descText: raw.slice(0, 40), descVisible });
        if (fake.length >= 80) break;
      }
      return { fake, pseudoCarriers };
    }"""

    # -- 终态安全网：恢复初始态并记录（左/右展开、无弹窗、停新会话首页） --
    def final_restore(self):
        pg = self.pg
        st = {}
        pg.keyboard.press('Escape')
        pg.wait_for_timeout(300)
        # 左栏展开
        lbl = pg.locator('.a2a-res-menu-label')
        if lbl.count() == 0:
            st['left'] = 'MISSING(疑似全屏)'
            self._ensure_not_fullscreen()
            lbl = pg.locator('.a2a-res-menu-label')
        if lbl.count() > 0 and not lbl.first.is_visible():
            ok, msg = self.post_action('ensure_expanded', dict(cands=lambda pg: []), '')
            st['left'] = 'expanded(%s)' % ('ok' if ok else 'FAIL:' + msg)
        else:
            st['left'] = 'expanded' if lbl.count() > 0 else 'missing'
        # 右栏展开（以「收起右侧边栏」按钮可见=已展开 为判据）
        rcol = pg.locator('[aria-label="收起右侧边栏"]')
        if not (rcol.count() > 0 and rcol.first.is_visible()):
            ok, msg = self.post_action('expand_right', dict(cands=lambda pg: []), '')
            st['right'] = 'expanded(%s)' % ('ok' if ok else 'FAIL:' + msg)
        else:
            st['right'] = 'expanded'
        # r35 终态断言：右栏 layout 不得残留分栏（宿主分栏钮只分不合；残留会污染
        # 下一轮）。必须在点「新建会话」换会话前读：若 root==split 先用 split_restore
        # 收回（关闭第二格 tab 触发 planSettle merge）再重读记录。
        try:
            lay = self.right_layout()
            if lay.get('root') == 'split':
                dok, dmsg = self.split_restore()
                st['split_reset'] = 'ok' if dok else 'FAIL:' + dmsg
                lay = self.right_layout()
            st['right_split'] = (lay.get('root') == 'split')
            st['right_panes'] = lay.get('panes', 0)
            st['right_layout_root'] = lay.get('root')
            if lay.get('error'):
                st['right_layout_error'] = lay['error']
        except Exception as ex:
            st['right_split'] = False
            st['right_panes'] = None
            st['right_layout_error'] = str(ex)[:200]
        # 无弹窗：资源菜单确认关闭
        pg.keyboard.press('Escape')
        pg.wait_for_timeout(200)
        st['res_menu_open'] = pg.locator('.a2a-res-menu[data-open="1"]').count() > 0
        # 停在新会话首页
        okc = self._click_first_visible([('aria=新建会话 nth1', pg.locator('[aria-label="新建会话"]').nth(1))])
        st['new_session_click'] = bool(okc)
        pg.wait_for_timeout(900)
        st['dom'] = self.dom_summary()
        return st

    # -- 汇总产出 --
    def write_report(self):
        stats = {'OK': 0, 'FAIL': 0, 'NOTFOUND': 0}
        for r in self.records:
            stats[r['status']] = stats.get(r['status'], 0) + 1

        summary = {
            'generated_at': datetime.datetime.now().isoformat(timespec='seconds'),
            'cdp': self.args.cdp, 'contact': self.args.contact,
            'stats': stats, 'total': len(self.records),
            'page_errors': self.page_errors[:20],
            'recovered_fullscreen': self.recovered_fullscreen,
            'u4_drag': self.u4,
            'fake_elements': self.fake,
            'final_state': self.final_state,
            'records': self.records,
        }
        with open(os.path.join(self.out, 'summary.json'), 'w', encoding='utf-8') as f:
            json.dump(summary, f, ensure_ascii=False, indent=2)

        lines = [
            '# dsh-edge-collab 全界面扫查报告',
            '',
            '- 生成时间：%s' % summary['generated_at'],
            '- CDP：%s ｜ 联系人：%s' % (self.args.cdp, self.args.contact),
            '- 统计：OK=%d  FAIL=%d  NOTFOUND=%d  共 %d 项' % (
                stats.get('OK', 0), stats.get('FAIL', 0), stats.get('NOTFOUND', 0), len(self.records)),
            '- 页面 pageerror 数：%d' % len(self.page_errors),
            '- 判定口径：OK=点击+稳定条件+复位全过；FAIL=定位到但某环节失败；NOTFOUND=入口不在场。NOTFOUND 不计为 OK。',
            '',
            '| 入口 | 状态 | 截图 | 摘要（title/气泡/composer/fixed插件节点/dtabs/失败原因） |',
            '|---|---|---|---|',
        ]
        for r in self.records:
            s = r.get('summary') or {}
            brief = 'title=%s | 气泡=%s | composer=%s | fixed节点=%s | dtabs=%s' % (
                (s.get('title') or '?')[:24], s.get('bubbles_visible'), s.get('composer_visible'),
                s.get('fixed_plugin_nodes'),
                '/'.join(('%s%s' % (d['label'], '*' if d['active'] else '')) for d in s.get('dtabs', []) if d['visible']) or '-')
            if r.get('note'):
                brief += ' | 注: %s' % r['note']
            if r['status'] != 'OK':
                brief += ' | **%s**' % (r['error'] or r['status'])
            lines.append('| %s %s | %s | %s | %s |' % (
                r['id'], r['name'], r['status'],
                r['shot'] or '-', brief.replace('|', '\\|')))

        # U4 逐帧表
        u4 = self.u4 or {}
        lines += ['', '## U4 真鼠标拖分栏线逐帧断言', '']
        if u4.get('status') and u4.get('status') != 'OK':
            lines.append('状态：%s %s' % (u4.get('status'), u4.get('why', '')))
        geo = u4.get('geo') or {}
        if geo:
            lines.append('分隔条发现：railRight=%s panelLeft=%s 左候选=%d 右候选=%d' % (
                geo.get('railRight'), geo.get('panelLeft'),
                len(geo.get('leftCands', [])), len(geo.get('rightCands', []))))
            lines.append('拖后回位校验 restore_ok=%s' % u4.get('restore_ok'))
        lines += ['', '| 相位 | 帧 | 分隔线x | 断言 | 失败点 | 截图 |', '|---|---|---|---|---|---|']
        for f in u4.get('frames', []):
            lines.append('| %s | %d | %s | %s | %s | %s |' % (
                f['phase'], f['frame'], f['x'], 'PASS' if f.get('pass') else 'FAIL',
                '; '.join(f.get('fails', []))[:160].replace('|', '\\|') or '-', f.get('shot')))
        if not u4.get('frames'):
            lines.append('| - | - | - | 无帧（见状态行） | - | - |')

        # U2 假元素清单 + 伪元素承载文字清单
        fake = self.fake or {}
        lines += ['', '## U2 扫描：真假元素候选 + 伪元素承载文字（交人判）', '']
        if fake.get('error'):
            lines.append('扫描异常：%s' % fake['error'])
        lines.append('真假元素候选：home=%d contact=%d；伪元素承载文字：home=%d contact=%d%s' % (
            len(fake.get('home', [])), len(fake.get('contact', [])),
            len(fake.get('home_pseudo', [])), len(fake.get('contact_pseudo', [])),
            ('' if fake.get('contact_pre_ok') else '（contact 前置未就绪：%s）' % fake.get('contact_pre_error'))))
        lines += ['', '### 真假元素候选（非 contents/none 的 0×0 且有可见文字/伪元素）', '',
                  '| 状态 | 意图 | 选择器路径 | rect(x,y,w,h) | ::before | ::after | 可见子孙文本 |', '|---|---|---|---|---|---|---|']
        for state in ('home', 'contact'):
            for it in fake.get(state, []):
                lines.append('| %s | %s | %s | %s | %s | %s | %s |' % (
                    state, it['intent'], (it['path'] or '').replace('|', '\\|'),
                    str(it['rect']), it.get('before') or '-', it.get('after') or '-',
                    (it.get('descText') or '-').replace('|', '\\|')))
        if not fake.get('home') and not fake.get('contact'):
            lines.append('| - | - | 两态均未发现 | - | - | - | - |')
        lines += ['', '### 伪元素承载文字（display:contents + ::before/::after content 非空，交人判定是否可达）', '',
                  '| 状态 | 意图 | 选择器路径 | data 属性 | rect | ::before | ::after | 行文本 |', '|---|---|---|---|---|---|---|---|']
        for state in ('home_pseudo', 'contact_pseudo'):
            for it in fake.get(state, []):
                lines.append('| %s | %s | %s | %s | %s | %s | %s | %s |' % (
                    state.replace('_pseudo', ''), it['intent'], (it['path'] or '').replace('|', '\\|'),
                    (it.get('attrs') or '-').replace('|', '\\|'), str(it['rect']),
                    it.get('before') or '-', it.get('after') or '-',
                    (it.get('descText') or '-').replace('|', '\\|')))
        if not fake.get('home_pseudo') and not fake.get('contact_pseudo'):
            lines.append('| - | - | 两态均未发现 | - | - | - | - | - |')

        # 终态
        fs = self.final_state or {}
        lines += ['', '## 终态（脚本收尾自证）', '']
        rs = fs.get('right_split')
        lines.append('左栏=%s ｜ 右栏=%s ｜ 资源菜单开=%s ｜ 新会话点击=%s ｜ composer可见=%s ｜ 右栏分栏=%s' % (
            fs.get('left'), fs.get('right'), fs.get('res_menu_open'),
            fs.get('new_session_click'), (fs.get('dom') or {}).get('composer_visible'),
            ('%s ❌' % rs) if rs is True else ('%s（通过）' % rs if rs is False else rs)))
        if rs is True:
            lines.append('')
            lines.append('❌ 右栏终态仍为分栏态（right_split=True，panes=%s，root=%s）——split_restore 未收回，需人工检查宿主 planSettle / 控制台。' % (
                fs.get('right_panes'), fs.get('right_layout_root')))
        lines += ['', '## 附注', '']
        lines.append('- 收起态-智能体联系人（30）NOTFOUND：收起态下 .a2a-tab 宽度=0、真不在场——**疑似产品缺陷**，交界面修复线，非脚本待修。')
        lines.append('- 分栏按钮（16）disabled（title=栏宽不足，拖宽侧边栏后再分栏）——宿主最小宽度闸，窄窗口下禁用属正常（口径见 README 已知坑 12），如实 FAIL。')
        lines.append('- tab 关闭钮（13）/新标签页（14）属宿主 chrome（口径见 README 已知坑 13）：13 只 hover 断言显现不点击；14 视口依赖，DOM 在场即过。')
        with open(os.path.join(self.out, 'report.md'), 'w', encoding='utf-8') as f:
            f.write('\n'.join(lines) + '\n')
        return stats

    def run(self):
        self.connect()
        # r35：若上一轮/手工遗留了右栏分栏态（root==split），先自愈复位再跑首个入口。
        try:
            self.heal_initial_split()
        except Exception as ex:
            print('[自愈] 初始右栏分栏检查异常：%s' % str(ex)[:200])
        entries = build_entries(self.args)
        for e in entries:
            rec = self.run_entry(e)
            self.records.append(rec)
            print('[%s] %-28s %-8s %s%s' % (e['id'], e['name'], rec['status'],
                                            rec.get('locator') or '', (' | ' + rec['error']) if rec['error'] else ''))
        # U4：真鼠标拖左右分栏线，逐帧断言（先回到联系人会话态保证中区有会话视图）
        try:
            self.u4 = self.u4_drag_dividers()
            frames = self.u4.get('frames', [])
            npass = sum(1 for f in frames if f.get('pass'))
            print('[U4] status=%s frames=%d PASS=%d FAIL=%d restore_ok=%s' % (
                self.u4.get('status'), len(frames), npass, len(frames) - npass,
                self.u4.get('restore_ok')))
        except Exception as ex:
            self.u4 = {'status': 'EXC: %s' % str(ex)[:200], 'frames': []}
            print('[U4] exception', self.u4['status'])
        # U2：假元素扫描（home 态 + 联系人态各一遍；含伪元素承载文字单列清单）
        try:
            self.pre_state('home')
            self.pg.wait_for_timeout(500)
            r1 = self.pg.evaluate(self.U2_JS)
            okc, msgc = self.pre_state('contact_open')
            self.pg.wait_for_timeout(600)
            r2 = self.pg.evaluate(self.U2_JS) if okc else {'fake': [], 'pseudoCarriers': []}
            self.fake = {
                'home': r1['fake'], 'home_pseudo': r1['pseudoCarriers'],
                'contact': r2['fake'], 'contact_pseudo': r2['pseudoCarriers'],
                'contact_pre_ok': okc, 'contact_pre_error': msgc,
            }
            print('[U2] home fake=%d pseudo=%d | contact fake=%d pseudo=%d' % (
                len(self.fake['home']), len(self.fake['home_pseudo']),
                len(self.fake['contact']), len(self.fake['contact_pseudo'])))
        except Exception as ex:
            self.fake = {'error': str(ex)[:300]}
            print('[U2] exception', self.fake['error'])
        # 终态安全网：恢复初始态（左/右展开、无弹窗、新会话首页）并记录
        try:
            self.final_state = self.final_restore()
            print('[终态] %s' % json.dumps({k: v for k, v in self.final_state.items() if k != 'dom'},
                                           ensure_ascii=False))
        except Exception as ex:
            self.final_state = {'error': str(ex)[:300]}
            print('[终态] exception', self.final_state['error'])
        stats = self.write_report()
        print('STATS', json.dumps(stats, ensure_ascii=False))
        print('OUT', self.out)
        return stats

    def close(self):
        for closer in (self.cdp, self.browser, self.pw):
            try:
                if closer:
                    closer.close() if closer is not self.pw else closer.stop()
            except Exception:
                pass


def main():
    ap = argparse.ArgumentParser(description='dsh-edge-collab 全界面扫查（只读）')
    ap.add_argument('--out', default=None, help='输出目录（默认 D:/claude-tmp/ui-sweep-<时间戳>）')
    ap.add_argument('--cdp', default='http://127.0.0.1:19255', help='Desktop CDP 端点')
    ap.add_argument('--url-flag', default='127.0.0.1:43120', help='真页面 URL 识别子串')
    ap.add_argument('--contact', default='对外智能体-B', help='联系人行名称（has_text 匹配）')
    args = ap.parse_args()
    if args.out is None:
        args.out = 'D:/claude-tmp/ui-sweep-%s' % datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
    s = Sweeper(args)
    try:
        s.run()
    finally:
        s.close()
    return 0


if __name__ == '__main__':
    sys.exit(main())
