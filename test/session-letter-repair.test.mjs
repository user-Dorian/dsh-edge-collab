// 启动自愈迁移（0.2.11）：旧版（0.2.7/0.2.8）误写入 Next v4 会话日志的
// letter_out/letter_in 未知事件 → 宿主恢复判 corrupt。插件启动时扫描
// ~/.dsh/sessions 清理：备份、删坏事件、其余逐字保留并重排 seq 连续、多帧
// 结构保留（未受影响帧原字节不动）、原子覆盖；幂等；损坏文件只 warn 不抛。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)
installHomeIsolation()

const { repairLegacyLetterEvents, splitZstdFrames, repairSessionLetterFile } = await import('../lib/session-letter-repair.mjs')
const { A2AEdgeCollabPlugin } = await import('../lib/index.js')

function frame(lines) {
  return zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8'))
}

function buildSessionFile(file, { withBad = true, weirdRaw = false } = {}) {
  mkdirSync(join(file, '..'), { recursive: true })
  const header = frame([JSON.stringify({ type: 'session', version: 4, id: 'session-test', createdAt: 1 })])
  const f1Lines = [
    JSON.stringify({ type: 'session/title', seq: 0, time: 1, data: { title: 't' } }),
    JSON.stringify({ type: 'user/message', seq: 1, time: 2, data: { text: 'hi' } }),
  ]
  const f1 = frame(f1Lines)
  const f2Lines = []
  if (weirdRaw) f2Lines.push('{ "type": "note/raw", "seq": 2, "time": 3 }')
  else f2Lines.push(JSON.stringify({ type: 'note/raw', seq: 2, time: 3 }))
  if (withBad) {
    f2Lines.push(JSON.stringify({ type: 'letter_out', seq: 3, time: 4, data: { envelopeId: 'm-1' } }))
    f2Lines.push(JSON.stringify({ type: 'letter_in', seq: 4, time: 5, data: { envelopeId: 'm-2' } }))
  }
  f2Lines.push(JSON.stringify({ type: 'assistant/message', seq: withBad ? 5 : 3, time: 6, data: { text: 'a' } }))
  const f2 = frame(f2Lines)
  const f3 = frame([
    JSON.stringify({ type: 'turn/start', seq: withBad ? 6 : 4, time: 7, data: { turn: 1 } }),
    JSON.stringify({ type: 'turn/end', seq: withBad ? 7 : 5, time: 8, data: { turn: 1 } }),
  ])
  const buf = Buffer.concat([header, f1, f2, f3])
  writeFileSync(file, buf)
  return { buf, header, f1 }
}

function readFrames(file) {
  const b = readFileSync(file)
  return splitZstdFrames(b).map((fr) => zlib.zstdDecompressSync(b.subarray(fr.start, fr.end)).toString('utf8'))
}

function parseEvents(file) {
  const out = []
  for (const t of readFrames(file)) {
    for (const l of t.split('\n').filter(Boolean)) out.push(JSON.parse(l))
  }
  return out
}

function makeLogSink() {
  const rows = []
  return { rows, event: (level, code, fields = {}) => rows.push({ level, code, ...fields }) }
}

function logLinesFromHome(home, code) {
  const dir = join(home, '.dsh', 'a2a-logs')
  let txt = ''
  if (existsSync(dir)) for (const f of readdirSync(dir)) if (f.endsWith('.log')) txt += readFileSync(join(dir, f), 'utf8')
  return txt.split('\n').filter((l) => l.includes(`"code":"${code}"`)).map((l) => JSON.parse(l))
}

test('LEGACY-REPAIR-BOOT: primary 构造自愈多帧会话（备份/删坏事件/逐字保留/seq 连续/未受影响帧原字节不动）', () => {
  const home = process.env.USERPROFILE
  const file = join(home, '.dsh', 'sessions', 'ws-a', 'session-bad', 'session.v4.jsonl.zstd')
  const { buf, f1 } = buildSessionFile(file, { withBad: true, weirdRaw: true })
  const base = { on: () => () => {}, inject: () => {}, get: () => undefined }
  const plugin = new A2AEdgeCollabPlugin(base, {
    edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', logLevel: 'debug',
  })
  const after = readFileSync(file)
  assert.notDeepEqual(after, buf, '文件已被改写')
  // 备份 = 原始字节
  const baks = readdirSync(join(file, '..')).filter((n) => n.startsWith('session.v4.jsonl.zstd.bak-letter-repair-'))
  assert.equal(baks.length, 1, '备份恰一份')
  assert.deepEqual(readFileSync(join(file, '..', baks[0])), buf, '备份内容=修复前原文')
  // 帧结构保留：header / 未受影响 frame1 原始字节不动
  const frames = splitZstdFrames(after)
  assert.equal(frames.length, 4, '多帧结构保留（header + 3 帧）')
  assert.deepEqual(after.subarray(frames[0].start, frames[0].end), buf.subarray(0, splitZstdFrames(buf)[0].end), 'header 帧原样')
  assert.deepEqual(after.subarray(frames[1].start, frames[1].end), f1, '未受影响帧字节原样')
  // 内容：坏事件消失、其余逐字保留、seq 连续
  const texts = readFrames(file)
  assert.equal(texts[2].split('\n').filter(Boolean)[0], '{ "type": "note/raw", "seq": 2, "time": 3 }', '同帧未改 seq 的事件行逐字保留')
  const evs = parseEvents(file).filter((e) => typeof e.seq === 'number')
  assert.equal(evs.some((e) => e.type === 'letter_out' || e.type === 'letter_in'), false, '坏事件零残留')
  assert.deepEqual(evs.map((e) => e.seq), [0, 1, 2, 3, 4, 5], 'seq 连续 0..5')
  assert.deepEqual(evs.map((e) => e.type), ['session/title', 'user/message', 'note/raw', 'assistant/message', 'turn/start', 'turn/end'], '其余事件与顺序保留')
  // 结构化日志
  const logs = logLinesFromHome(home, 'session_letter_events_repaired')
  assert.equal(logs.length, 1, 'repaired 日志恰一条')
  assert.equal(logs[0].removed, 2, 'removed=2')
  assert.equal(logs[0].seqOk, true, 'seqOk=true')
  assert.equal(logs[0].events, 7, 'events=7（header + 6 事件，坏事件已删）')
  assert.ok(String(logs[0].file).replace(/\\/g, '/').endsWith('/ws-a/session-bad/session.v4.jsonl.zstd'), 'file 路径记录')
  assert.ok(String(logs[0].backup).includes('.bak-letter-repair-'), 'backup 路径记录')
  plugin.stop?.()
})

test('LEGACY-REPAIR-IDEMPOTENT: 二次运行零改动、不再生成备份、报 clean', () => {
  const home = process.env.USERPROFILE
  const file = join(home, '.dsh', 'sessions', 'ws-b', 'session-bad2', 'session.v4.jsonl.zstd')
  buildSessionFile(file, { withBad: true })
  const sessionsRoot = join(home, '.dsh', 'sessions')
  const log1 = makeLogSink()
  const r1 = repairLegacyLetterEvents({ sessionsRoot, log: log1 })
  assert.equal(r1.scanned, 1)
  assert.equal(r1.affected, 1)
  assert.equal(r1.removed, 2)
  assert.equal(r1.errors, 0)
  assert.equal(log1.rows.filter((x) => x.code === 'session_letter_events_repaired').length, 1)
  const after1 = readFileSync(file)
  const backups1 = readdirSync(join(file, '..')).filter((n) => n.includes('.bak-letter-repair-'))
  assert.equal(backups1.length, 1)
  const log2 = makeLogSink()
  const r2 = repairLegacyLetterEvents({ sessionsRoot, log: log2 })
  assert.equal(r2.affected, 0)
  assert.equal(r2.scanned, 1)
  assert.equal(r2.errors, 0)
  assert.deepEqual(readFileSync(file), after1, '二次运行文件字节零改动')
  assert.equal(readdirSync(join(file, '..')).filter((n) => n.includes('.bak-letter-repair-')).length, 1, '不新增备份')
  assert.equal(log2.rows.filter((x) => x.code === 'session_letter_events_clean').length, 1, 'clean 日志恰一条')
  assert.equal(log2.rows.filter((x) => x.code === 'session_letter_events_repaired').length, 0)
})

test('LEGACY-REPAIR-CLEAN: 无坏事件目录零改动且报 clean；sessions 目录缺失安全 no-op', () => {
  const home = process.env.USERPROFILE
  const sessionsRoot = join(home, '.dsh', 'sessions')
  const log0 = makeLogSink()
  const r0 = repairLegacyLetterEvents({ sessionsRoot, log: log0 })
  assert.equal(r0.scanned, 0)
  assert.equal(r0.affected, 0)
  assert.equal(log0.rows.length, 0, 'sessions 目录缺失：无日志无动作')
  const file = join(sessionsRoot, 'ws-c', 'session-ok', 'session.v4.jsonl.zstd')
  buildSessionFile(file, { withBad: false })
  const before = readFileSync(file)
  const log1 = makeLogSink()
  const r1 = repairLegacyLetterEvents({ sessionsRoot, log: log1 })
  assert.equal(r1.scanned, 1)
  assert.equal(r1.affected, 0)
  assert.equal(r1.errors, 0)
  assert.deepEqual(readFileSync(file), before, '干净会话零改动')
  assert.equal(readdirSync(join(file, '..')).length, 1, '无备份生成')
  const clean = log1.rows.filter((x) => x.code === 'session_letter_events_clean')
  assert.equal(clean.length, 1)
  assert.equal(clean[0].scanned, 1)
})

test('LEGACY-REPAIR-CORRUPT: 损坏文件只 warn 不抛、原文件不动、其余文件继续修复', () => {
  const home = process.env.USERPROFILE
  const sessionsRoot = join(home, '.dsh', 'sessions')
  const badCorrupt = join(sessionsRoot, 'ws-d', 'session-corrupt', 'session.v4.jsonl.zstd')
  mkdirSync(join(badCorrupt, '..'), { recursive: true })
  const garbage = Buffer.from('not a zstd frame at all — corrupt bytes', 'utf8')
  writeFileSync(badCorrupt, garbage)
  const goodFile = join(sessionsRoot, 'ws-d', 'session-good', 'session.v4.jsonl.zstd')
  buildSessionFile(goodFile, { withBad: true })
  const log = makeLogSink()
  assert.doesNotThrow(() => repairLegacyLetterEvents({ sessionsRoot, log }))
  const r = repairLegacyLetterEvents({ sessionsRoot, log: makeLogSink() })
  assert.equal(r.scanned, 2)
  assert.equal(r.affected, 0, '二次运行 good 已干净')
  assert.equal(r.errors, 1, '损坏文件计 errors=1')
  assert.deepEqual(readFileSync(badCorrupt), garbage, '损坏文件原样未动')
  const warned = log.rows.filter((x) => x.code === 'session_letter_events_repair_failed')
  assert.equal(warned.length, 1)
  assert.equal(warned[0].level, 'warn')
  assert.ok(String(warned[0].file).replace(/\\/g, '/').endsWith('/session-corrupt/session.v4.jsonl.zstd'))
  assert.equal(parseEvents(goodFile).some((e) => e.type === 'letter_out' || e.type === 'letter_in'), false, '同目录好文件照常修复')
  // 单文件入口也不抛（异常向上由外层捕获）
  assert.throws(() => repairSessionLetterFile(badCorrupt, { log: makeLogSink() }), /magic|zstd|invalid/i)
})
