// r28 权限选择器隐藏双 locale 覆盖（r26 遗留闭环）：
//   Desktop zh 宿主 aria=「访问模式」前缀（r26 既有规则）；
//   CLI web en 宿主 aria=「Access mode, current: Workspace Write」（hHd-Xa/iWlSmW
//   族实测，r27 04-workbench.png 同帧遗留）——补 [aria-label^="Access mode"] 规则。
//   排他口径不变：规则收口 body[data-a2a-edge-ctx="1"]（edge 无/标准有），
//   零 hash 锚点，标准语境零全局隐藏。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')

const HASH_PREFIX = /(hHd-Xa_|bJOniG_|OpoS0a_|iWlSmW_|bhn1Oq_|YDXeBa_|uV2eYG_|Sixlwa_|xzv4MW_|_7KE1Ra_|HFUGHq_|THMRvG_|MnhYfG_|_6nhg2_|_7JJQrq_|_727C8a_|WBG7Rq_|ofTiQG_|VERcba_|RcjDeq_|tklpSG_)/
const cssRule = (sel) => {
  const i = SRC.indexOf(sel + '{')
  if (i < 0) return null
  return SRC.slice(i + sel.length + 1, SRC.indexOf('}', i))
}
const CTX = 'body[data-a2a-edge-ctx="1"]'

test('r28 PERM[zh]: Desktop zh 规则不回归——访问模式前缀 edge 语境隐藏在锤', () => {
  const rule = cssRule(CTX + ' [aria-label^="访问模式"]')
  assert.ok(rule != null && rule.includes('display:none'), 'zh 前缀规则在锤（r26 口径）')
})

test('r28 PERM[en]: CLI web en 规则——Access mode 前缀 edge 语境隐藏在锤', () => {
  const rule = cssRule(CTX + ' [aria-label^="Access mode"]')
  assert.ok(rule != null && rule.includes('display:none'), 'en 前缀规则在锤（「Access mode, current: …」实测锚点）')
  assert.ok(!HASH_PREFIX.test(CTX + ' [aria-label^="Access mode"]'), 'aria 锚点零 hash（跨版本兼容）')
})

test('r28 PERM[exclusive]: 无全局隐藏——两条前缀规则都必须语境收口（标准会话原样）', () => {
  for (const prefix of ['访问模式', 'Access mode']) {
    const lines = SRC.split('\n').filter((l) => l.includes('aria-label^="' + prefix + '"') && l.includes('{'))
    assert.ok(lines.length >= 1, `${prefix} 规则行在场`)
    for (const line of lines) {
      assert.ok(line.includes('data-a2a-edge-ctx'), `规则必须收口 edge 语境标记（排他：edge 无/标准有）：${line.trim().slice(0, 110)}`)
      assert.ok(!line.includes(`${CTX.replace('body', '')}`) || line.includes(CTX), '收口=body 属性标记')
    }
    // 全局裸规则（行内选择器存在但无 body 标记前缀）=标准会话被误伤，禁止
    for (const line of SRC.split('\n')) {
      if (!line.includes('aria-label^="' + prefix + '"') || !line.includes('{')) continue
      assert.ok(line.includes(CTX), `${prefix} 规则行必须带 body[data-a2a-edge-ctx="1"] 前缀（禁全局裸规则）：${line.trim().slice(0, 110)}`)
    }
  }
})
