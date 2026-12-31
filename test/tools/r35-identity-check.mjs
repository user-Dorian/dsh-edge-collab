#!/usr/bin/env node
// r35 身份闸回归取证脚手架（2026-12-31，只读；打回修复版）。
// 用途：部署直达闸/改道后，从 a2a.log 取证某会话在时间窗内的行为，供主会话验收
// U1（联系窗「你是谁」→零本机模型回合+对端收发信件）用。
// 用法：node test/tools/r35-identity-check.mjs <a2a.log路径> <sessionId> [sinceISO] [untilISO]
//   例：node test/tools/r35-identity-check.mjs C:\Users\20664\.dsh\a2a-logs\a2a.log.1 a318c611 2026-12-31T02:09:30 2026-12-31T02:12:30
// 只读文件：不连网、不写任何状态（stdout 仅本进程）。
//
// 匹配语义（v2，修复「零匹配≠零事件」误判）：
//   - 行归属=原始行文本任意位置包含会话 id（id≥8 字符全串匹配；<8 按滑动 8 字窗
//     任一子串匹配）——先做原始行匹配，再做 JSON 字段解析，解析失败行计入
//     unparsedLines 并原样留档归因，绝不静默丢弃；
//   - 时间窗：since/until 不带时区后缀时按 UTC 解释（a2a.log 的 ts 恒为 UTC ISO；
//     naive 本地时间解释曾把整窗偏移 8 小时致 scopedLines=0——v1 事故根因）；
//   - 窗内零匹配行 → verdicts 全 INCONCLUSIVE + 退出码 3 + 顶部 WARNING——
//     「没匹配到」绝不等价于「没发生」。
import { readFileSync, existsSync } from 'node:fs'

const [, , logPath, sessionId, sinceArg, untilArg] = process.argv
if (!logPath || !sessionId) {
  // 无参调用（含 node --test 目录扫描误触）：仅打印用法，exit 0——取证脚手架
  // 不是测试用例，绝不计入套件红绿。
  console.error('用法: node test/tools/r35-identity-check.mjs <a2a.log路径> <sessionId> [sinceISO] [untilISO]')
  process.exit(0)
}

const sid = String(sessionId)
const needles = []
if (sid.length >= 8) {
  needles.push(sid)
} else {
  for (let i = 0; i + 8 <= sid.length; i += 1) needles.push(sid.slice(i, i + 8))
}

// naive 时间（无 Z/±hh:mm 后缀）按 UTC 解释——日志 ts 恒 UTC（v1 根因修复）。
function parseWindowArg(arg) {
  if (arg == null || arg === '') return null
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(arg.trim())
  const parsed = Date.parse(hasTz ? arg : arg.replace(/(\s)$/, '') + 'Z')
  return Number.isNaN(parsed) ? null : parsed
}
const since = parseWindowArg(sinceArg)
const until = parseWindowArg(untilArg)

if (!existsSync(logPath)) {
  console.error(`日志不存在: ${logPath}`)
  process.exit(2)
}

// 读活动份+轮转份，保留原始行（匹配/归因都在原始行层面做）。
const rawLines = []
for (const f of [logPath, logPath + '.1']) {
  if (!existsSync(f)) continue
  for (const l of readFileSync(f, 'utf8').split('\n')) {
    if (l.trim()) rawLines.push({ file: f === logPath ? 'a2a.log' : 'a2a.log.1', text: l })
  }
}

const matchesSid = (text) => needles.some((n) => text.includes(n))
const matchedRaw = rawLines.filter((r) => matchesSid(r.text))

// 时间窗过滤：解析成功按 ts 判；解析失败（截断/非 JSON）行视为「时间未知」，
// 只要行本身匹配会话就保留进 scoped（宁多收勿漏判，unparsedLines 计数披露）。
function inWindow(rec) {
  let ts = null
  try {
    const parsed = JSON.parse(rec.text)
    rec.parsed = parsed
    const t = Date.parse(parsed.ts ?? '')
    if (!Number.isNaN(t)) ts = t
  } catch { rec.parseFailed = true }
  if (ts == null) return true
  if (since != null && ts < since) return false
  if (until != null && ts > until) return false
  return true
}
const scopedRaw = matchedRaw.filter((r) => inWindow(r))
const scoped = scopedRaw.filter((r) => r.parsed).map((r) => r.parsed)
const unparsedLines = scopedRaw.filter((r) => r.parseFailed)
const parsedButNoSidField = scopedRaw.filter((r) => r.parsed && !r.parsed.sessionId).length

const count = (code) => scoped.filter((e) => e.code === code).length
const turnEnd = count('turn_end')
const turnDispatch = count('turn_dispatch')
const letterOutEvents = scoped.filter((x) => x.code === 'letter_out')
const letterOutStatuses = {}
for (const e of letterOutEvents) {
  const s = String(e.status ?? 'unknown')
  letterOutStatuses[s] = (letterOutStatuses[s] ?? 0) + 1
}
const letterInEvents = scoped.filter((e) => e.code === 'letter_in')
const contactGateEvents = scoped.filter((e) => String(e.code ?? '').startsWith('contact_gate'))
const protocolInjected = scoped.some((e) => e.code === 'a2a_protocol_injected')

// 归因样本：窗口内匹配行解析失败时贴原始行（最多 3 条），供人工判解析器缺口。
const unparsedSamples = unparsedLines.slice(0, 3).map((r) => ({ file: r.file, line: r.text.slice(0, 400) }))

const zeroMatched = matchedRaw.length === 0
const INCONCLUSIVE = 'INCONCLUSIVE'
const v = (pass) => (zeroMatched ? INCONCLUSIVE : (pass ? 'PASS' : 'FAIL'))

const report = {
  warning: zeroMatched ? 'WARNING: no log lines matched this session in window — result is NOT evidence of absence' : null,
  logPath,
  sessionId: sid,
  window: {
    since: sinceArg ?? '(log start)',
    until: untilArg ?? '(log end)',
    tzNote: 'naive since/until are interpreted as UTC (log ts are UTC ISO)',
  },
  matchedRawLines: matchedRaw.length,
  scopedLines: scopedRaw.length,
  parsedLines: scoped.length,
  unparsedLines: unparsedLines.length,
  parsedButNoSidField,
  modelTurns: { turn_end: turnEnd, turn_dispatch: turnDispatch },
  letterOut: { count: letterOutEvents.length, statuses: letterOutStatuses },
  letterIn: { count: letterInEvents.length, envelopeIds: letterInEvents.map((x) => x.envelopeId).slice(0, 20) },
  contactGateEvents: contactGateEvents.map((e) => ({ code: e.code, status: e.status ?? null, ts: e.ts, note: String(e.note ?? '').slice(0, 120) })),
  protocolInjected,
  unparsedSamples,
  verdicts: {
    zeroModelTurnInContactWindow: v(turnEnd === 0 && turnDispatch === 0),
    letterOutSeen: v(letterOutEvents.length > 0),
    letterInSeen: v(letterInEvents.length > 0),
    protocolInjectedAbsent: v(!protocolInjected),
  },
  totalLinesScanned: rawLines.length,
}

console.log(JSON.stringify(report, null, 2))
if (zeroMatched) process.exit(3)
