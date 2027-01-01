// letter 行发射面匹配 Next cordis ctx（2026-01-01 真机 letter_row_unsupported 实锤）：
// 直读 ctx.sessions 抛 "cannot get property \"sessions\" without inject" → 走
// ctx.get('sessions') 定位服务；append 成功则零 letter_row_unsupported。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)
installHomeIsolation()

const { A2AEdgeCollabPlugin } = await import('../lib/index.js')

function makePluginWithCtx(ctxBase, home) {
  return new A2AEdgeCollabPlugin(ctxBase, {
    edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', logLevel: 'debug',
  })
}

function logLines(home, code) {
  const dir = join(home, '.dsh', 'a2a-logs')
  let txt = ''
  if (existsSync(dir)) for (const f of readdirSync(dir)) if (f.endsWith('.log')) txt += readFileSync(join(dir, f), 'utf8')
  return txt.split('\n').filter((l) => l.includes(`"code":"${code}"`)).map((l) => JSON.parse(l))
}

test('LETTER-ROW-CTXGET: ctx.sessions 读取抛 without inject → ctx.get("sessions") 命中并 append letter_out，零 unsupported', () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  const appended = []
  const sessionsSvc = { get: (sid) => (sid === 'session-lr-1' ? { session: { append: (type, data) => appended.push({ type, data }) } } : null) }
  const base = {
    on: () => () => {},
    inject: () => {},
    get: (name) => (name === 'sessions' ? sessionsSvc : undefined),
    get sessions() { throw new Error('cannot get property "sessions" without inject') },
  }
  const plugin = makePluginWithCtx(base, home)
  plugin._emitLetterRow('session-lr-1', 'letter-out', { envelopeId: 'm-lr-1', subject: '测试主题', status: 'queued' })
  assert.equal(appended.length, 1, 'append 恰一次')
  assert.equal(appended[0].type, 'letter_out', '事件类型 letter_out')
  assert.equal(appended[0].data.envelopeId, 'm-lr-1', 'envelopeId 透传')
  assert.equal(logLines(home, 'letter_row_unsupported').length, 0, '排他：零 letter_row_unsupported')
  plugin.stop?.()
})

test('LETTER-ROW-LEGACY: 无 ctx.get 的旧宿主 → 退回 ctx.sessions 直读仍可用', () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  const appended = []
  const base = {
    on: () => () => {},
    inject: () => {},
    sessions: { get: (sid) => (sid === 'session-lr-2' ? { session: { append: (type, data) => appended.push({ type, data }) } } : null) },
  }
  const plugin = makePluginWithCtx(base, home)
  plugin._emitLetterRow('session-lr-2', 'letter-in', { envelopeId: 'm-lr-2', body: '正文' })
  assert.equal(appended.length, 1, 'append 恰一次')
  assert.equal(appended[0].type, 'letter_in', '事件类型 letter_in')
  plugin.stop?.()
})
