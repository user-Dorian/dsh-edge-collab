// M1 能力源注册表辅助：确定性哈希与规范化 JSON（纯模块，仅 node:crypto，无 I/O）。
// bundle/条目哈希必须可重算且与对象键顺序无关。

import { createHash } from 'node:crypto'

export function sha256Hex(input) {
  return createHash('sha256').update(String(input ?? ''), 'utf8').digest('hex')
}

export function sha256Prefixed(input) {
  return 'sha256:' + sha256Hex(input)
}

/** 归一化哈希字符串：接受 'sha256:<hex>' / '<hex>' / 'sha256-<base64>' 形式。
 *  无法识别返回 null。 */
export function normalizeHash(h) {
  if (typeof h !== 'string') return null
  const s = h.trim()
  if (!s) return null
  if (/^sha256:[0-9a-f]{64}$/i.test(s)) return 'sha256:' + s.slice(7).toLowerCase()
  if (/^[0-9a-f]{64}$/i.test(s)) return 'sha256:' + s.toLowerCase()
  if (/^sha256-[A-Za-z0-9+/=]+$/.test(s)) return s
  if (/^sha(256|384|512)-[A-Za-z0-9+/=]+$/.test(s)) return s
  return null
}

/** 递归规范化：对象键排序、丢弃 undefined、数组保持顺序。 */
export function canonicalValue(v) {
  if (v === null) return null
  const t = typeof v
  if (t === 'number') return Number.isFinite(v) ? v : null
  if (t === 'string' || t === 'boolean') return v
  if (t === 'bigint') return String(v)
  if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined
  if (Array.isArray(v)) {
    return v.map((x) => {
      const c = canonicalValue(x)
      return c === undefined ? null : c
    })
  }
  if (t === 'object') {
    const out = {}
    for (const k of Object.keys(v).sort()) {
      if (v[k] === undefined) continue
      const c = canonicalValue(v[k])
      if (c !== undefined) out[k] = c
    }
    return out
  }
  return undefined
}

export function canonicalJson(v) {
  return JSON.stringify(canonicalValue(v))
}

export function hashCanonical(v) {
  return sha256Prefixed(canonicalJson(v))
}

/** 文件清单哈希：files [{rel, sha256}]，按 rel 排序后对规范化 JSON 取 sha256。
 *  任一条目缺 rel 或缺 sha256 返回 null（由调用方决定标 broken）。 */
export function hashFileList(files) {
  if (!Array.isArray(files) || files.length === 0) return null
  const rows = []
  for (const f of files) {
    const rel = String(f?.rel ?? '').trim()
    const sha256 = normalizeHash(f?.sha256 ?? f?.hash)
    if (!rel || !sha256) return null
    rows.push({ rel, sha256 })
  }
  rows.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  return hashCanonical(rows)
}
