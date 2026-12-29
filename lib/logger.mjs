// ── logger —— 分级结构化日志（一链路一事件，可 grep 归因）────────────────────
// 2026-12-29 日志系统深化：统一字段 + error 级 + fail-open 序列化 + 中央脱敏/
// 截断 + 可配目录/大小/保留份数 + 写失败节流重试（不再永久停写）。
//
// 字段口径（保留字段不可被 payload 覆盖）：
//   ts, level, code 恒由本模块写入；
//   常用链路字段固定顺序：traceId, envelopeId, parentEnvelopeId, threadId,
//   requestId, sessionId, approvalId, deviceId, fromDeviceId, toDeviceId,
//   peer, actor, step, ok, status, reason, reasonCode, durationMs, httpStatus,
//   attempt, trigger, rpcId, note；其余附加字段按 payload 原样（脱敏后）追加。
//
// 输出策略（保持既有 [a2a-log] stdout 前缀与文件路径兼容）：
//   - 文件：<logDir>/a2a.log（默认 <dataDir>/a2a-logs）落全级别（含 debug），默认
//     5MB 轮转，保留 1 份 a2a.log.1（logRetention 可配）；
//   - stdout 按配置级别过滤：
//     debug：只落文件（默认 info 下不输出 stdout）；
//     info/warn：console.warn('[a2a-log] ' + line)；
//     error：console.error('[a2a-log] ' + line)。
//
// 脱敏/截断（中央处理，调用方无需自行裁剪敏感值）：
//   - body → '[redacted len=N]'；token/credential/privateKey/privKeyPem/
//     pubKeyPem/sig/signature/authorization/password/secret → '[REDACTED]'；
//   - fp 字段只留前 8 位；note 截断 NOTE_MAX_LEN；其它字符串截断 LONG_STRING_MAX；
//   - 循环引用 → '[circular]'，BigInt → 字符串。
//
// 写失败：fileOk=false 后按 logRetryIntervalMs（默认 5000ms，测试可调）节流
// 重试，恢复后自动继续写；getFileStatus() 暴露当前写盘态。

import { appendFileSync, closeSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'

export const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 }
export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024
export const DEFAULT_LOG_RETENTION = 1
export const DEFAULT_LOG_RETRY_MS = 5000
export const NOTE_MAX_LEN = 400
export const LONG_STRING_MAX = 1000
export const FP_KEEP = 8

export const FIELD_ORDER = [
  'traceId', 'envelopeId', 'parentEnvelopeId', 'threadId', 'requestId',
  'sessionId', 'approvalId', 'deviceId', 'fromDeviceId', 'toDeviceId',
  'peer', 'actor', 'step', 'ok', 'status', 'reason', 'reasonCode',
  'durationMs', 'httpStatus', 'attempt', 'trigger', 'rpcId', 'note',
]

const RESERVED_KEYS = new Set(['ts', 'level', 'code'])
const SENSITIVE_KEYS = new Set([
  'token', 'credential', 'privatekey', 'privkeypem', 'pubkeypem',
  'sig', 'signature', 'authorization', 'password', 'secret',
])

function normKey(k) { return String(k).toLowerCase() }

function sanitizeValue(key, value, depth, seen) {
  const lk = normKey(key)
  if (lk === 'body') {
    const len = typeof value === 'string' ? value.length : (value == null ? 0 : String(value).length)
    return `[redacted len=${len}]`
  }
  if (SENSITIVE_KEYS.has(lk)) return '[REDACTED]'
  if (typeof value === 'bigint') return value.toString()
  if (value == null) return value
  if (typeof value === 'string') {
    let s = value
    if (lk === 'fp' || lk === 'fingerprint') s = s.slice(0, FP_KEEP)
    else if (lk === 'note') s = s.length > NOTE_MAX_LEN ? s.slice(0, NOTE_MAX_LEN) + '…' : s
    else if (s.length > LONG_STRING_MAX) s = s.slice(0, LONG_STRING_MAX) + '…'
    return s
  }
  if (typeof value !== 'object') return value
  if (typeof value.toJSON === 'function') {
    try { return sanitizeValue(key, value.toJSON(), depth, seen) } catch { return '[unserializable]' }
  }
  if (depth >= 4) return '[depth-limit]'
  if (seen.has(value)) return '[circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.slice(0, 64).map((v) => sanitizeValue(key, v, depth + 1, seen))
    }
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue
      out[k] = sanitizeValue(k, v, depth + 1, seen)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

export function sanitizeFields(fields = {}) {
  const out = {}
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return out
  for (const [k, v] of Object.entries(fields)) {
    if (RESERVED_KEYS.has(k) || v === undefined) continue
    out[k] = sanitizeValue(k, v, 0, new WeakSet())
  }
  return out
}

function canonicalLine(ts, level, code, safeFields) {
  const line = { ts, level, code }
  const used = new Set(RESERVED_KEYS)
  for (const k of FIELD_ORDER) {
    if (Object.prototype.hasOwnProperty.call(safeFields, k)) {
      line[k] = safeFields[k]
      used.add(k)
    }
  }
  for (const [k, v] of Object.entries(safeFields)) {
    if (used.has(k)) continue
    line[k] = v
  }
  return line
}

function lastByteIsNewline(file) {
  let fd = null
  try {
    const size = statSync(file).size
    if (size <= 0) return true
    fd = openSync(file, 'r')
    const b = Buffer.alloc(1)
    readSync(fd, b, 0, 1, size - 1)
    return b[0] === 0x0a
  } catch { return true } finally { if (fd !== null) { try { closeSync(fd) } catch { /* ignore */ } } }
}

/**
 * createLogger({ logLevel?, logDir?, logMaxBytes?, logRetention?, logRetryIntervalMs?,
 *               resolveDir?: () => string, now?: () => string })
 * resolveDir 在每次写盘时调用（支持测试运行期切换 HOME / dataDir 的既有口径）。
 *
 * 写盘路径缓存：目录存在性/尾字节换行探测只在目录首次写入（或写失败恢复）时
 * 做一次；轮转判断按内存中已写字节数进行，避免每行多次 stat/mkdir/open。
 */
export function createLogger(config = {}) {
  const cfg = config ?? {}
  let levelName = String(cfg.logLevel ?? 'info').toLowerCase()
  if (!LOG_LEVELS[levelName]) levelName = 'info'
  let level = LOG_LEVELS[levelName]
  const maxBytes = Number(cfg.logMaxBytes) > 0 ? Number(cfg.logMaxBytes) : DEFAULT_LOG_MAX_BYTES
  const rawRetention = Number(cfg.logRetention)
  const retention = Number.isInteger(rawRetention) && rawRetention >= 0 ? rawRetention : DEFAULT_LOG_RETENTION
  const retryMs = Number(cfg.logRetryIntervalMs) >= 0 ? Number(cfg.logRetryIntervalMs) : DEFAULT_LOG_RETRY_MS
  const nowIso = typeof cfg.now === 'function' ? cfg.now : () => new Date().toISOString()

  let fileOk = null // null=未探测 true=ok false=写失败（节流重试）
  let lastFailAt = 0
  let lastError = null
  let failures = 0
  let writes = 0
  // 写盘热路径缓存：目录/文件就绪态 + 内存字节计数（轮转阈值判断不做每行 stat）。
  let cachedDir = null
  let fileReady = false
  let knownSize = 0

  function logDirOf() {
    if (cfg.logDir) return String(cfg.logDir)
    if (typeof cfg.resolveDir === 'function') {
      try { return String(cfg.resolveDir()) } catch { /* fall through */ }
    }
    return join(process.cwd(), 'a2a-logs')
  }

  function rotateFile(file) {
    try {
      if (retention === 0) {
        try { unlinkSync(file) } catch { /* ignore */ }
        return
      }
      try { unlinkSync(file + '.' + retention) } catch { /* 无最旧份 */ }
      for (let i = retention - 1; i >= 1; i--) {
        try { renameSync(file + '.' + i, file + '.' + (i + 1)) } catch { /* 无该份 */ }
      }
      renameSync(file, file + '.1')
    } catch { /* rotation failure never blocks append */ }
  }

  function prepareTarget(dir, file) {
    if (cachedDir !== dir) {
      cachedDir = dir
      fileReady = false
      knownSize = 0
    }
    if (fileReady) return
    mkdirSync(dir, { recursive: true })
    let size = 0
    try { size = statSync(file).size } catch { size = 0 }
    if (size > 0 && !lastByteIsNewline(file)) {
      const fd = openSync(file, 'a')
      try { writeSync(fd, '\n') } finally { closeSync(fd) }
      size += 1
    }
    knownSize = size
    fileReady = true
  }

  function writeLine(line) {
    const now = Date.now()
    if (fileOk === false && now - lastFailAt < retryMs) return
    try {
      const dir = logDirOf()
      const file = join(dir, 'a2a.log')
      prepareTarget(dir, file)
      if (knownSize >= maxBytes) {
        rotateFile(file)
        knownSize = 0
      }
      const payload = line + '\n'
      appendFileSync(file, payload)
      knownSize += Buffer.byteLength(payload)
      if (fileOk === false) lastError = null
      fileOk = true
      writes += 1
    } catch (err) {
      fileOk = false
      lastFailAt = now
      failures += 1
      fileReady = false
      knownSize = 0
      lastError = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)
    }
  }

  function fallbackTextLine(ts, lvName, code, fields) {
    const noteVal = fields && typeof fields === 'object' && typeof fields.note === 'string' ? fields.note.slice(0, 120) : ''
    return JSON.stringify({ ts, level: lvName, code, note: 'serialization failed' + (noteVal ? ': ' + noteVal : '') })
  }

  return {
    /** levelName: debug|info|warn|error；code: 事件码；fields: 见文件头字段口径 */
    event(levelNameRaw, code, fields = {}) {
      try {
        const lvName = LOG_LEVELS[String(levelNameRaw).toLowerCase()] ? String(levelNameRaw).toLowerCase() : 'info'
        const lv = LOG_LEVELS[lvName]
        const ts = nowIso()
        let line
        try {
          const safe = sanitizeFields(fields)
          const out = canonicalLine(ts, lvName, String(code ?? 'event'), safe)
          line = JSON.stringify(out)
        } catch (err) {
          const safe = fields && typeof fields === 'object'
            ? { note: typeof fields.note === 'string' ? fields.note : String(err?.message ?? err) }
            : {}
          line = fallbackTextLine(ts, lvName, String(code ?? 'event'), safe)
        }
        // 文件落全级别（含 debug）；仅 stdout 按配置级别过滤（debug 默认只落文件）。
        writeLine(line)
        if (lv >= level) {
          if (lv >= LOG_LEVELS.error) console.error('[a2a-log] ' + line)
          else if (lv >= LOG_LEVELS.info) console.warn('[a2a-log] ' + line)
        }
      } catch { /* fail-open: logging never throws into business paths */ }
    },
    setLevel(name) {
      const n = String(name ?? '').toLowerCase()
      if (LOG_LEVELS[n]) { level = LOG_LEVELS[n]; levelName = n }
      return levelName
    },
    getLevel() { return levelName },
    getFileStatus() { return { fileOk, failures, writes, lastError, retryMs, maxBytes, retention, logDir: logDirOf() } },
    _forceRetryNow() { lastFailAt = 0 },
  }
}

// 兼容旧名（lib/index.js 旧实现 makeLogger）
export const makeLogger = createLogger
