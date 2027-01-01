// letter 行发射面（2026-01-01 真机 03:03 实锤）：Next 2.0.32 session v4 日志
// 校验拒收未知非 ignorable 事件（letter_out/letter_in）→ 恢复会话判 corrupt
// (failed to observe session)。_emitLetterRow 禁止再 session.append 自定义
// 事件：即使 ctx.get('sessions') 可得、ctx.sessions 读取会抛，也不得触达 append。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdirSync, readFileSync, readdirSync, existsSync } from 'node:fs'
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

test('LETTER-ROW-NO-APPEND: 即使 sessions 服务可得也不调 session.append 写自定义事件（Next 恢复判 corrupt）；仅结构化日志', () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  let appendCalls = 0
  const sessionsSvc = { get: () => ({ session: { append: () => { appendCalls += 1 } } }) }
  const base = {
    on: () => () => {},
    inject: () => {},
    get: (name) => (name === 'sessions' ? sessionsSvc : undefined),
    get sessions() { throw new Error('cannot get property "sessions" without inject') },
  }
  const plugin = makePluginWithCtx(base, home)
  plugin._emitLetterRow('session-lr-1', 'letter-out', { envelopeId: 'm-lr-1', subject: '测试主题', status: 'queued' })
  assert.equal(appendCalls, 0, '零 session.append（不写未知事件类型）')
  const logs = logLines(home, 'letter_row_log_only').filter((o) => o.sessionId === 'session-lr-1')
  assert.equal(logs.length, 1, 'letter-out 结构化日志恰一条')
  assert.ok(logs.some((o) => o.envelopeId === 'm-lr-1' && o.kind === 'letter-out'), '字段透传')
  plugin.stop?.()
})

test('LETTER-ROW-NO-THROW: 旧宿主 ctx.sessions 直读形态同样只记日志、不抛', () => {
  const home = process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  let appendCalls = 0
  const base = {
    on: () => () => {},
    inject: () => {},
    sessions: { get: () => ({ session: { append: () => { appendCalls += 1 } } }) },
  }
  const plugin = makePluginWithCtx(base, home)
  assert.doesNotThrow(() => plugin._emitLetterRow('session-lr-2', 'letter-in', { envelopeId: 'm-lr-2', body: '正文' }))
  assert.equal(appendCalls, 0, '零 append')
  assert.ok(logLines(home, 'letter_row_log_only').some((o) => o.envelopeId === 'm-lr-2' && o.kind === 'letter-in'), '结构化日志在场')
  plugin.stop?.()
})
