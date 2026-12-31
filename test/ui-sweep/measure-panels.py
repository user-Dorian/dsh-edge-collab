#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Task B：面板比例基准取证（只读）。

量真机当前布局：viewport、左栏/中区/右栏宽（展开+收起两态）、composer 高度、
右栏内容区宽；打开宿主原生面页（插件/自动化任务/新会话）量宿主原生侧栏与内容区；
扫 localStorage 中 width/sidebar/panel 相关键（只读）。
产出 panels.json + panels.md（当前值 vs 宿主原生默认 vs viewport 占比对照表）。

纪律：只点击导航 + 读 DOM + 读 localStorage，不改任何设置；收尾复位（展开两栏、
停回对外智能体视图）。运行前请先跑完 sweep.py（互抢页面状态）。
"""
import argparse
import datetime
import json
import os

from playwright.sync_api import sync_playwright

GEOM_JS = """() => {
  const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; };
  const vis = (el) => { const r = el ? el.getBoundingClientRect() : null;
    return !!r && r.width > 0 && r.height > 0; };
  const label = document.querySelector('.a2a-res-menu-label');
  let leftSidebar = null;
  if (label) { let n = label; for (let i = 0; i < 8 && n; i++, n = n.parentElement) {
    const r = n.getBoundingClientRect();
    if (r.width > 120 && r.width < 500 && r.left <= 20) { leftSidebar = rect(n); break; } } }
  const main = vis(document.querySelector('[data-slot="main"]')) ? rect(document.querySelector('[data-slot="main"]')) : null;
  const panel = vis(document.querySelector('[data-a2a-contact-panel]')) ? rect(document.querySelector('[data-a2a-contact-panel]')) : null;
  const panelBody = vis(document.querySelector('.a2a-cp-body')) ? rect(document.querySelector('.a2a-cp-body')) : null;
  const composer = vis(document.querySelector('[data-a2a-composer]')) ? rect(document.querySelector('[data-a2a-composer]')) : null;
  const composerInput = vis(document.querySelector('.a2a-composer textarea, .a2a-composer [contenteditable], .uV2eYG_input'))
    ? rect(document.querySelector('.a2a-composer textarea, .a2a-composer [contenteditable], .uV2eYG_input')) : null;
  const hostRightRail = (() => { const b = document.querySelector('[aria-label="收起右侧边栏"]');
    if (!vis(b)) return null; let n = b; for (let i = 0; i < 10 && n; i++, n = n.parentElement) {
      const r = n.getBoundingClientRect();
      if (r.width > 200 && r.right >= innerWidth - 20) { return rect(n); } } return null; })();
  const resview = vis(document.querySelector('[data-a2a-resview]')) ? rect(document.querySelector('[data-a2a-resview]')) : null;
  const chatFlow = vis(document.querySelector('[data-slot="conversation.chat.flow"]')) ? rect(document.querySelector('[data-slot="conversation.chat.flow"]')) : null;
  return { vw: innerWidth, vh: innerHeight,
    leftSidebar, main, rightPanel: panel, rightPanelBody: panelBody, hostRightRail,
    composer, composerInput, resview, chatFlow };
}"""

LS_JS = """() => {
  const out = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (/width|sidebar|panel|split|layout|collapse/i.test(k)) {
        const v = String(localStorage.getItem(k) || '');
        out.push([k, v.slice(0, 200)]);
      }
    }
  } catch (e) { out.push([['__error__', String(e)]]); }
  return out;
}"""


def click_first(pg, locs, wait=800):
    for desc, loc in locs:
        try:
            n = loc.count()
        except Exception:
            n = 0
        for i in range(max(n, 0)):
            it = loc.nth(i)
            try:
                if it.is_visible():
                    it.click(timeout=4000)
                    pg.wait_for_timeout(wait)
                    return desc
            except Exception:
                continue
    return None


def main():
    ap = argparse.ArgumentParser(description='面板比例基准取证（只读）')
    ap.add_argument('--out', default=None)
    ap.add_argument('--cdp', default='http://127.0.0.1:19255')
    ap.add_argument('--url-flag', default='127.0.0.1:43120')
    args = ap.parse_args()
    out_dir = args.out or 'D:/claude-tmp/panel-measure-%s' % datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
    os.makedirs(out_dir, exist_ok=True)

    pw = sync_playwright().start()
    b = pw.chromium.connect_over_cdp(args.cdp, timeout=15000)
    pg = None
    for x in b.contexts[0].pages:
        if args.url_flag in (x.url or ''):
            pg = x
            break
    if pg is None:
        raise SystemExit('真页面未找到')
    pg.on('dialog', lambda d: d.dismiss())
    pg.set_default_timeout(5000)
    pg.bring_to_front()
    pg.wait_for_timeout(1000)

    data = {'generated_at': datetime.datetime.now().isoformat(timespec='seconds'), 'states': {}, 'host_pages': {}, 'localStorage': []}

    def geom(tag):
        pg.wait_for_timeout(400)
        data['states'][tag] = pg.evaluate(GEOM_JS)
        print('[geom]', tag, json.dumps(data['states'][tag], ensure_ascii=False)[:220])

    # 1) 当前态（假定展开）
    geom('expanded-current')
    # 2) 左栏收起态
    d = click_first(pg, [('aria=收起侧边栏', pg.locator('[aria-label="收起侧边栏"]'))])
    geom('left-collapsed')
    if d:
        click_first(pg, [('aria=打开侧边栏', pg.locator('[aria-label="打开侧边栏"]'))])
    # 3) 右栏收起态
    d2 = click_first(pg, [('aria=收起右侧边栏', pg.locator('[aria-label="收起右侧边栏"]'))])
    geom('right-collapsed')
    if d2:
        aria = pg.evaluate("""() => { const b=[...document.querySelectorAll('button[aria-label]')].filter(e=>{const r=e.getBoundingClientRect(); if(!(r.width>0)) return false; const t=e.getAttribute('aria-label')||''; return (t.includes('展开')||t.includes('打开'))&&(t.includes('右')||r.left>innerWidth*0.55);}); return b.length?b[0].getAttribute('aria-label'):null; }""")
        if aria:
            click_first(pg, [('aria=%s' % aria, pg.locator('[aria-label="%s"]' % aria))])
    # 4) 宿主原生面页：插件 / 自动化任务 / 新会话
    for name, sel in (('插件', '[aria-label="插件"]'), ('自动化任务', '[aria-label="自动化任务"]')):
        if click_first(pg, [('aria=%s' % name, pg.locator(sel))]):
            geom('host-page-' + name)
    if click_first(pg, [('aria=新建会话 nth1', pg.locator('[aria-label="新建会话"]').nth(1))]):
        geom('host-page-newsession')
    # 5) localStorage 键扫描（只读）
    data['localStorage'] = pg.evaluate(LS_JS)
    # 收尾：回对外智能体视图（联系人上下文），确保两栏展开
    click_first(pg, [('aria=对外智能体入口', pg.locator('[aria-label="对外智能体入口"]'))])
    lb = pg.locator('.a2a-res-menu-label')
    if lb.count() > 0 and not lb.first.is_visible():
        click_first(pg, [('aria=打开侧边栏', pg.locator('[aria-label="打开侧边栏"]'))])
    rcol = pg.locator('[aria-label="收起右侧边栏"]')
    if not (rcol.count() > 0 and rcol.first.is_visible()):
        aria = pg.evaluate("""() => { const b=[...document.querySelectorAll('button[aria-label]')].filter(e=>{const r=e.getBoundingClientRect(); if(!(r.width>0)) return false; const t=e.getAttribute('aria-label')||''; return (t.includes('展开')||t.includes('打开'))&&(t.includes('右')||r.left>innerWidth*0.55);}); return b.length?b[0].getAttribute('aria-label'):null; }""")
        if aria:
            click_first(pg, [('aria=%s' % aria, pg.locator('[aria-label="%s"]' % aria))])

    with open(os.path.join(out_dir, 'panels.json'), 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)

    # 对照表
    st = data['states']
    vw = (st.get('expanded-current') or {}).get('vw') or 0
    lines = [
        '# 面板比例基准取证（只读）',
        '', '- 时间：%s' % data['generated_at'], '- viewport 宽：%d' % vw, '',
        '## 各栏实际宽度（expanded-current 态）', '',
        '| 区域 | 宽(px) | 占 viewport |', '|---|---|---|',
    ]

    def row(tag, key, label_):
        g = (st.get(tag) or {}).get(key)
        if not g:
            lines.append('| %s | 不在场 | - |' % label_)
            return
        pct = ('%.1f%%' % (g['w'] * 100.0 / vw)) if vw else '-'
        lines.append('| %s | %d | %s |' % (label_, g['w'], pct))

    row('expanded-current', 'leftSidebar', '左栏（展开）')
    row('expanded-current', 'main', '中区会话视图')
    row('expanded-current', 'rightPanel', '右栏（联系人面板）')
    row('expanded-current', 'rightPanelBody', '右栏内容区(.a2a-cp-body)')
    row('expanded-current', 'composer', '插件 composer')
    row('left-collapsed', 'leftSidebar', '左栏（收起态）')
    row('right-collapsed', 'hostRightRail', '右栏（收起态 rail）')

    comp = (st.get('expanded-current') or {}).get('composer') or {}
    ci = (st.get('expanded-current') or {}).get('composerInput') or {}
    lines += ['', 'composer 高度：%s（输入框 %s）' % (
        comp.get('h') if comp else '-', ci.get('h') if ci else '-')]

    lines += ['', '## 宿主原生面页基准（对照）', '',
              '| 页面 | 量得容器 | 宽 | 占比 |', '|---|---|---|---|']
    for tag, g in st.items():
        if not tag.startswith('host-page-'):
            continue
        mains = g.get('main')
        ls = g.get('leftSidebar')
        lines.append('| %s | main | %s | %s |' % (tag, mains and mains['w'],
                     ('%.1f%%' % (mains['w'] * 100.0 / vw)) if mains and vw else '-'))
        lines.append('| %s | 左栏 | %s | %s |' % (tag, ls and ls['w'],
                     ('%.1f%%' % (ls['w'] * 100.0 / vw)) if ls and vw else '-'))
        ci2 = g.get('composerInput')
        if ci2:
            lines.append('| %s | 新会话输入框高 | %d | - |' % (tag, ci2['h']))

    lines += ['', '## localStorage 相关键（width/sidebar/panel/split/layout/collapse，只读）', '']
    for k, v in data['localStorage']:
        lines.append('- `%s` = `%s`' % (k, v[:120]))
    if not data['localStorage']:
        lines.append('- （无命中键）')

    lines += ['', '## 偏离标记（对比观察，非自动判定）', '']
    try:
        l_exp = st['expanded-current']['leftSidebar']['w']
        l_coll = st.get('left-collapsed', {}).get('leftSidebar') or {}
        lines.append('- 左栏展开 %dpx（%.1f%%）；收起态宽 %s。' % (
            l_exp, l_exp * 100.0 / vw, l_coll.get('w')))
        rp = st['expanded-current'].get('rightPanel')
        if rp:
            lines.append('- 右栏 %dpx（%.1f%%）vs 中区 %dpx（%.1f%%）。' % (
                rp['w'], rp['w'] * 100.0 / vw, st['expanded-current']['main']['w'],
                st['expanded-current']['main']['w'] * 100.0 / vw))
    except Exception as e:
        lines.append('- （对比计算缺数据：%s）' % e)

    with open(os.path.join(out_dir, 'panels.md'), 'w', encoding='utf-8') as f:
        f.write('\n'.join(lines) + '\n')
    print('OUT', out_dir)
    pw.stop()


if __name__ == '__main__':
    main()
