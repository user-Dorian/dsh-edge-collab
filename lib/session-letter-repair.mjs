// ── 启动自愈迁移（0.2.11，2026-01-01）────────────────────────────────────────
// 背景：dsh-edge-collab 0.2.7/0.2.8 的 _emitLetterRow 曾用 session.append 往
// Next v4 会话日志写自定义事件 letter_out / letter_in。Next 恢复会话时校验
// 未知且非 ignorable 的事件类型 → "format v4 contains unknown event type ..."
// → failed to observe session（会话永久不可 resume，nudge 回合起不来）。
// 0.2.9 已改为纯结构化日志不再写；本模块负责清理已被旧版本污染的历史会话文件：
// 仅当文件含 letter_out/letter_in 时处理——先备份，再删除这两类事件，其余
// 事件逐字保留（仅重排被影响的 seq 连续），多帧 zstd 结构保留（未受影响帧
// 原样字节不动，只重压受影响帧），临时文件 + 原子 rename 覆盖。
// 只扫描调用方给出的 sessionsRoot（插件只传 ~/.dsh/sessions）；失败只 warn。
import { copyFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import zlib from 'node:zlib'

export const LEGACY_LETTER_EVENT_TYPES = Object.freeze(['letter_out', 'letter_in'])
const BAD = new Set(LEGACY_LETTER_EVENT_TYPES)
const ZSTD_MAGIC = 0xFD2FB528
const ZSTD_SKIPPABLE_MASK = 0xFFFFFFF0
const ZSTD_SKIPPABLE_BASE = 0x184D2A50

/** 按 zstd 帧格式（RFC 8878）解析帧边界；返回 [{start,end,skippable?}]。
 *  不解压仅走块头长度，遇到非法/截断抛错（调用方按单文件失败 warn 处理）。 */
export function splitZstdFrames(buf) {
  if (!Buffer.isBuffer(buf)) throw new Error('not a buffer')
  const out = []
  let p = 0
  while (p + 4 <= buf.length) {
    const magic = buf.readUInt32LE(p)
    if (magic === ZSTD_MAGIC) {
      let q = p + 4
      if (q >= buf.length) throw new Error('truncated frame header at ' + p)
      const fhd = buf[q++]
      const fcsFlag = fhd >> 6
      const single = (fhd >> 5) & 1
      const checksum = (fhd >> 2) & 1
      const didFlag = fhd & 3
      if (!single) q += 1 // Window_Descriptor
      q += [0, 1, 2, 4][didFlag] // Dictionary_ID
      const fcsSize = fcsFlag === 0 ? (single ? 1 : 0) : (fcsFlag === 1 ? 2 : (fcsFlag === 2 ? 4 : 8))
      q += fcsSize
      for (;;) {
        if (q + 3 > buf.length) throw new Error('truncated block header at ' + q)
        const bh = buf[q] | (buf[q + 1] << 8) | (buf[q + 2] << 16)
        q += 3
        const last = bh & 1
        const type = (bh >> 1) & 3
        const size = bh >> 3
        if (type === 3) throw new Error('reserved zstd block type at ' + q)
        q += type === 1 ? 1 : size // RLE block stores 1 byte
        if (last) break
      }
      if (checksum) q += 4
      if (q > buf.length) throw new Error('frame overrun at ' + p)
      out.push({ start: p, end: q })
      p = q
    } else if ((magic & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_BASE) {
      if (p + 8 > buf.length) throw new Error('truncated skippable frame at ' + p)
      const size = buf.readUInt32LE(p + 4)
      const end = p + 8 + size
      if (end > buf.length) throw new Error('skippable frame overrun at ' + p)
      out.push({ start: p, end, skippable: true })
      p = end
    } else {
      throw new Error(`bad zstd magic at ${p}: 0x${magic.toString(16)}`)
    }
  }
  if (p !== buf.length) throw new Error(`trailing bytes at ${p}`)
  return out
}

function decodeFrameLines(frameBuf) {
  const text = zlib.zstdDecompressSync(frameBuf).toString('utf8')
  const lines = text.split('\n').filter((l) => l.length > 0)
  return lines.map((raw) => {
    let obj
    try { obj = JSON.parse(raw) } catch (err) {
      throw new Error('invalid json event: ' + (err instanceof Error ? err.message.slice(0, 80) : String(err)))
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('event is not an object')
    return { raw, obj }
  })
}

function safeStamp(now) {
  return now().toISOString().replace(/[:.]/g, '-')
}

function normalizeLog(log) {
  const fn = (log && typeof log.event === 'function') ? log.event.bind(log) : null
  return (level, code, fields) => { try { fn?.(level, code, fields) } catch { /* logging never breaks repair */ } }
}

/** 处理单个 session.v4.jsonl.zstd。无坏事件返回 { changed:false, badCount:0 }；
 *  有坏事件则备份 + 原子重写并校验。损坏/不可写会抛错，由外层 catch 成 warn。 */
export function repairSessionLetterFile(file, { log = null, now = () => new Date(), backup = true } = {}) {
  const orig = readFileSync(file)
  const frames = splitZstdFrames(orig)
  const decoded = frames.map((fr) => {
    if (fr.skippable) return null
    return decodeFrameLines(orig.subarray(fr.start, fr.end))
  })
  let badTotal = 0
  for (const evs of decoded) if (evs) for (const e of evs) if (BAD.has(e.obj.type)) badTotal += 1
  if (!badTotal) return { file, changed: false, badCount: 0 }

  const all = decoded.filter(Boolean).flatMap((evs) => evs)
  const firstNumeric = all.find((e) => typeof e.obj.seq === 'number')
  const firstSeq = firstNumeric ? firstNumeric.obj.seq : 0
  let seq = firstSeq
  let dirtySince = -1 // 首次出现坏事件或 seq 被改写的帧序号；之前帧保持原始字节
  const outFrames = []
  let keptCount = 0
  for (let fi = 0; fi < frames.length; fi++) {
    const fr = frames[fi]
    if (fr.skippable) { outFrames.push(fr.skippable ? orig.subarray(fr.start, fr.end) : Buffer.alloc(0)); continue }
    const evs = decoded[fi]
    let dirty = false
    const outLines = []
    for (const e of evs) {
      const t = e.obj.type
      if (BAD.has(t)) { dirty = true; continue }
      if (typeof e.obj.seq === 'number') {
        const next = seq++
        if (next !== e.obj.seq) {
          dirty = true
          const clone = { ...e.obj, seq: next }
          outLines.push(JSON.stringify(clone))
        } else {
          outLines.push(e.raw) // 逐字保留原事件行
        }
      } else {
        outLines.push(e.raw) // header 等无 seq 事件逐字保留
      }
    }
    keptCount += outLines.length
    if (dirty && dirtySince < 0) dirtySince = fi
    if (dirtySince >= 0) {
      // 从首个受影响帧起全部重建（后续帧 seq 可能前移）；空帧丢弃
      if (outLines.length) outFrames.push(zlib.zstdCompressSync(Buffer.from(outLines.join('\n') + '\n', 'utf8')))
    } else {
      outFrames.push(orig.subarray(fr.start, fr.end)) // 未受影响帧原始字节不动
    }
  }
  const out = Buffer.concat(outFrames)

  // 写盘前校验：合法帧、事件数守恒、坏类型零残留、seq 连续。
  const vFrames = splitZstdFrames(out)
  let expect = firstSeq
  let keptActual = 0
  let badLeft = 0
  for (const fr of vFrames) {
    if (fr.skippable) continue
    for (const e of decodeFrameLines(out.subarray(fr.start, fr.end))) {
      keptActual += 1
      if (BAD.has(e.obj.type)) badLeft += 1
      if (typeof e.obj.seq === 'number') {
        if (e.obj.seq !== expect) throw new Error(`seq discontinuity: expected ${expect} got ${e.obj.seq}`)
        expect += 1
      }
    }
  }
  if (badLeft || keptActual !== keptCount || keptActual !== all.length - badTotal) {
    throw new Error(`verify failed: badLeft=${badLeft} kept=${keptActual} expected=${all.length - badTotal}`)
  }

  let backupPath = null
  if (backup) {
    const ts = safeStamp(now)
    backupPath = `${file}.bak-letter-repair-${ts}`
    for (let n = 2; existsSync(backupPath); n++) backupPath = `${file}.bak-letter-repair-${ts}-${n}`
    copyFileSync(file, backupPath)
  }
  const tmp = `${file}.tmp-letter-repair-${process.pid}-${Date.now()}`
  try {
    writeFileSync(tmp, out)
    renameSync(tmp, file)
  } catch (err) {
    try { rmSync(tmp, { force: true }) } catch { /* best-effort cleanup */ }
    throw err
  }
  const result = {
    file, changed: true, badCount: badTotal, removed: badTotal,
    eventsBefore: all.length, eventsAfter: keptActual,
    framesBefore: frames.length, framesAfter: vFrames.length,
    backup: backupPath, seqOk: true,
  }
  normalizeLog(log)('info', 'session_letter_events_repaired', {
    file, removed: badTotal, events: keptActual, seqOk: true, backup: backupPath,
    framesBefore: frames.length, framesAfter: vFrames.length,
    ok: true, status: 'repaired',
    note: `removed ${badTotal} legacy letter event(s) from ${keptActual} events (seq continuous); backup=${backupPath}`,
  })
  return result
}

function listSessionLogFiles(sessionsRoot) {
  const files = []
  let workspaces = []
  try { workspaces = readdirSync(sessionsRoot) } catch { return files }
  for (const ws of workspaces) {
    const wd = join(sessionsRoot, ws)
    let entries = []
    try { if (!statSync(wd).isDirectory()) continue; entries = readdirSync(wd) } catch { continue }
    for (const sd of entries) {
      const f = join(wd, sd, 'session.v4.jsonl.zstd')
      try { if (existsSync(f) && statSync(f).isFile()) files.push(f) } catch { /* skip unreadable */ }
    }
  }
  return files
}

/** 扫描 sessionsRoot 下全部会话日志并修复含 legacy letter 事件的会话。
 *  sessionsRoot 不存在/不可读 → 安全 no-op（不抛、不写盘、不打 clean）。 */
export function repairLegacyLetterEvents({ sessionsRoot, log = null, now = () => new Date(), backup = true } = {}) {
  const emit = normalizeLog(log)
  const summary = { sessionsRoot: String(sessionsRoot ?? ''), scanned: 0, affected: 0, removed: 0, errors: 0, repaired: [] }
  if (!sessionsRoot) return summary
  let rootOk = false
  try { rootOk = statSync(sessionsRoot).isDirectory() } catch { rootOk = false }
  if (!rootOk) return summary
  const zstdOk = typeof zlib.zstdDecompressSync === 'function' && typeof zlib.zstdCompressSync === 'function'
  if (!zstdOk) {
    summary.errors += 1
    emit('warn', 'session_letter_events_repair_failed', {
      file: null, reason: 'zstd_unavailable', ok: false, status: 'failed',
      note: 'node:zlib zstd functions unavailable; legacy letter event repair skipped',
    })
    return summary
  }
  const files = listSessionLogFiles(sessionsRoot)
  summary.scanned = files.length
  for (const file of files) {
    try {
      const r = repairSessionLetterFile(file, { log, now, backup })
      if (r && r.changed) {
        summary.affected += 1
        summary.removed += r.removed ?? r.badCount ?? 0
        summary.repaired.push({ file, removed: r.removed ?? r.badCount, backup: r.backup })
      }
    } catch (err) {
      summary.errors += 1
      const reason = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)
      emit('warn', 'session_letter_events_repair_failed', {
        file, reason, ok: false, status: 'failed',
        note: `legacy letter event repair failed (file left untouched): ${reason}`,
      })
    }
  }
  if (summary.affected === 0 && summary.errors === 0) {
    emit('info', 'session_letter_events_clean', {
      scanned: summary.scanned, affected: 0, ok: true, status: 'clean',
      sessionsRoot: summary.sessionsRoot,
      note: `no legacy letter_out/letter_in session events in ${summary.scanned} session log(s)`,
    })
  }
  return summary
}
