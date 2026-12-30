// r29 hero 让位 + 中区背景差异化（2026-12-30 用户 16:07 实况反馈两条）：
//   H1  消息产生后 hero 让位：edgeTimelineHasMessages 决策核（class 子串家族
//       零 hash 多词根）+ edgeHeroSync 抑制分支（撤插件 hero 块、scope 标记
//       保留=宿主 hero 不回闪；幂等补挂恢复）。
//   H2  中区背景差异化：body[data-a2a-edge-ctx="1"] [data-slot="main"] 顶点
//       5% accent 渐变（scope 级 tint 被宿主卡片盖住不可感知→升容器级）；
//       标准语境零命中；hero 轻量化（16px/10px padding，不抢视线）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const cssRule = (sel) => {
  const i = SRC.indexOf(sel + '{')
  if (i < 0) return null
  return SRC.slice(i + sel.length + 1, SRC.indexOf('}', i))
}

test('r29 H1[core]: 决策核——消息词根家族零 hash 探测，主区缺席=无消息', () => {
  assert.ok(SRC.includes('function edgeTimelineHasMessages(main)'), '决策核函数在锤')
  assert.ok(SRC.includes("main.querySelector('[class*=\"assistant\"], [class*=\"message\"], [class*=\"bubble\"], [class*=\"turn\"]')"), '多词根并集（零 hash 降漏判）')
  assert.ok(SRC.includes('if (!main) return false;'), '主区缺席=false')
})

test('r29 H1[suppress]: edgeHeroSync 抑制先于载体查找（r29c：_composerHero 换面后孤儿 hero 仍可撤）', () => {
  assert.ok(SRC.includes('if (edgeTimelineHasMessages(main)) {'), '抑制分支在 hero 注入前判定')
  const iSuppress = SRC.indexOf('if (edgeTimelineHasMessages(main)) {')
  const iStack = SRC.indexOf("const stack = main?.querySelector?.('[class*=\"_composerHero\"]') ?? null;", iSuppress)
  assert.ok(iStack > iSuppress, '抑制先于 stack 载体查找（换面失效根因修复）')
  assert.ok(SRC.includes("main?.querySelectorAll('[data-a2a-edge-hero]') ?? []"), '撤除范围=main 全域（不依赖载体存活）')
  // scope 标记在抑制分支不被摘除（宿主 hero 维持隐藏不回闪）
  const iEnd = SRC.indexOf("stack.querySelector(':scope > [data-a2a-edge-hero]')", iSuppress)
  const block = SRC.slice(iSuppress, iEnd)
  assert.ok(!block.includes('removeAttribute'), '抑制分支不摘 scope 标记（宿主 hero 不回闪）')
  // 恢复路径：注入幂等守卫仍在（r26 既有断言同源）
  assert.ok(SRC.includes("stack.querySelector(':scope > [data-a2a-edge-hero]')"), '无消息时幂等补挂（会话清空/新建恢复）')
})

test('r29 H1[pump]: 中区 mutation 派生拍——首回合 starvation 兜底，换面重挂，退出断开', () => {
  assert.ok(SRC.includes('function armHeroPumpObserver()'), 'observer 派生拍在锤')
  assert.ok(SRC.includes('armHeroPumpObserver();'), 'edgeHeroSync lit 尾部挂拍')
  assert.ok(SRC.includes('HERO_PUMP.main === main'), '同载体幂等（不重复 observe）')
  assert.ok(SRC.includes("HERO_PUMP.main = main;\n\t\t\t\tmo.observe(main, { childList: true, subtree: true });"), 'observe 中区容器 childList+subtree')
  assert.ok(SRC.includes('}, 300);'), '300ms 合并拍')
  assert.ok(SRC.includes('HERO_PUMP.mo?.disconnect(); HERO_PUMP.mo = null;'), '语境退出断开（零残留）')
})

test('r29 H2[tint]: 中区背景差异化——edge 语境容器级 5% accent 渐变，标准语境零命中', () => {
  const rule = cssRule('body[data-a2a-edge-ctx="1"] [data-slot="main"]')
  assert.ok(rule != null && rule.includes('linear-gradient'), '中区 tint 规则在锤')
  assert.ok(rule.includes('color-mix(in srgb,var(--dsw-alias-state-business-primary) 5%,transparent)'), '顶点 5% accent（轻量可感知，token 化明暗自适配）')
  // 排他：无裸 [data-slot="main"] 全局背景规则（标准会话原样）
  for (const line of SRC.split('\n')) {
    if (line.includes('[data-slot="main"]') && line.includes('background:linear-gradient') && line.includes('{')) {
      assert.ok(line.includes('data-a2a-edge-ctx'), `tint 规则必须收口 edge 语境标记：${line.trim().slice(0, 110)}`)
    }
  }
  // r26 scope 级 tint 不回归（6% 既有断言同值）
  const scope = cssRule('[data-a2a-edge-hero-scope]')
  assert.ok(scope != null && scope.includes('6%,transparent'), 'r26 scope tint 零回归')
})

test('r29 H2[lighter]: hero 轻量化——标题 16px/内边距收窄（主标题文案不变）', () => {
  const title = cssRule('.a2a-edge-hero-title')
  assert.ok(title != null && title.includes('font-size:16px'), '标题 16px（更轻量不抢视线）')
  const hero = cssRule('.a2a-edge-hero')
  assert.ok(hero != null && hero.includes('padding:10px 8px 2px'), '内边距收窄')
  assert.ok(SRC.includes("const EDGE_HERO_TITLE = '对外协作会话'"), '主标题文案不变（用户裁定保留）')
})
