// 0.2.12 运行态诊断快照（AgentCard.diagnostics）：免登录取证对端链路卡点。
// 只含运营态字段（无正文/主题/凭据），环形缓冲 cap 30，bootRepair 记录启动自愈结果。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)
installHomeIsolation()

const { createCapability } = await import('../lib/capability.mjs')
const { A2AEdgeCollabPlugin } = await import('../lib/index.js')
const PKG_VER = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

function frame(lines) { return zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8')) }

test('DIAG-CARD-OPTIONAL: 无 diagnostics 注入时卡片零新增字段；注入时 card.diagnostics 现算', () => {
  const plain = createCapability({ version: '0.2.12' }, null, { pairPort: () => 1234, lanInterface: () => ({ ip: '192.168.1.2' }) }).agentCard()
  assert.equal('diagnostics' in plain, false, '无注入 → 无 diagnostics 字段')
  let n = 0
  const cap = createCapability({ version: '0.2.12', diagnostics: () => ({ pluginVer: '0.2.12', seq: ++n }) }, null, { pairPort: () => 1234, lanInterface: () => ({ ip: '192.168.1.2' }) })
  assert.deepEqual(cap.agentCard().diagnostics, { pluginVer: '0.2.12', seq: 1 })
  assert.deepEqual(cap.agentCard().diagnostics, { pluginVer: '0.2.12', seq: 2 }, '每次现算')
  // 抛错的 diagnostics 不破坏卡片
  const bad = createCapability({ version: '0.2.12', diagnostics: () => { throw new Error('boom') } }, null, { pairPort: () => 1234, lanInterface: () => ({ ip: '192.168.1.2' }) })
  const card = bad.agentCard()
  assert.equal(card.version, '0.2.12')
  assert.equal('diagnostics' in card, false)
})

test('DIAG-SNAPSHOT: 启动自愈结果进 bootRepair；白名单/ warn-error 事件入环形缓冲（cap 30，无主题泄漏）', () => {
  const home = process.env.USERPROFILE
  const file = join(home, '.dsh', 'sessions', 'ws-diag', 'session-d1', 'session.v4.jsonl.zstd')
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, Buffer.concat([
    frame([JSON.stringify({ type: 'session', version: 4, id: 'session-d1' })]),
    frame([
      JSON.stringify({ type: 'session/title', seq: 0, time: 1 }),
      JSON.stringify({ type: 'letter_out', seq: 1, time: 2 }),
      JSON.stringify({ type: 'turn/end', seq: 2, time: 3 }),
    ]),
  ]))
  const base = { on: () => () => {}, inject: () => {}, get: () => undefined }
  const plugin = new A2AEdgeCollabPlugin(base, {
    edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', logLevel: 'debug',
  })
  const snap0 = plugin._edgeDiagnosticsSnapshot()
  assert.equal(snap0.pluginVer, PKG_VER)
  assert.equal(snap0.role, 'primary')
  assert.equal(snap0.bootRepair.affected, 1, 'bootRepair.affected=1')
  assert.equal(snap0.bootRepair.removed, 1, 'bootRepair.removed=1')
  assert.equal(snap0.bootRepair.errors, 0)
  assert.equal(snap0.bootRepair.scanned, 1)
  // 白名单事件记录（丢弃 subject/body 等非白名单字段）
  plugin.log.event('info', 'reply_received', { envelopeId: 'm-diag-1', threadId: 't-diag', subject: '机密主题', body: '机密正文' })
  plugin.log.event('info', 'not_in_whitelist_noise', { envelopeId: 'm-noise' })
  plugin.log.event('warn', 'some_unknown_warning', { reason: 'boom', note: 'x'.repeat(500) })
  plugin.log.event('info', 'peer_ack', { envelopeId: 'm-out', threadId: 't-out', httpStatus: 200, status: 'delivered' })
  const evs = plugin._edgeDiagnosticsSnapshot().events
  const rr = evs.find((e) => e.code === 'reply_received')
  assert.ok(rr, 'reply_received 入缓冲')
  assert.equal(rr.envelopeId, 'm-diag-1')
  assert.equal(rr.threadId, 't-diag')
  assert.equal('subject' in rr, false, '主题不暴露')
  assert.equal('body' in rr, false, '正文不暴露')
  assert.equal(evs.some((e) => e.code === 'not_in_whitelist_noise'), false, '非白名单 info 不记录')
  const w = evs.find((e) => e.code === 'some_unknown_warning')
  assert.ok(w, '任意 warn 记录')
  assert.equal(w.level, 'warn')
  assert.equal(w.note.length, 200, 'note 截断 200')
  const ack = evs.find((e) => e.code === 'peer_ack')
  assert.equal(ack.httpStatus, 200)
  // 环形上限 30
  for (let i = 0; i < 45; i++) plugin.log.event('info', 'reply_received', { envelopeId: 'm-bulk-' + i, threadId: 't-bulk' })
  const capped = plugin._edgeDiagnosticsSnapshot().events
  assert.equal(capped.length, 30, 'cap=30')
  assert.equal(capped[capped.length - 1].envelopeId, 'm-bulk-44', '保留最新')
  assert.equal(capped[0].envelopeId, 'm-bulk-15', '最旧 15 条被挤出')
  plugin.stop?.()
})
