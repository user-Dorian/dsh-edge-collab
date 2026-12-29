// ── home-paths —— 共享数据根路径口径（与宿主 @deepseek-ai/dsh-home-paths 对齐）──
// 统一规则（index / edge-services / pairing / approval-engine 共用）：
//   1. 空白或非字符串输入视为「未配置」（返回 null / 回落缺省）；
//   2. 展开 `~` / `~/...` / `~\...` 到用户 home（USERPROFILE → HOME →
//      os.homedir()；opts.home / opts.homedir 为测试与宿主注入保留可控入口）；
//   3. path.resolve() 绝对化（相对路径按当前 cwd 解析）；
//   4. 去尾斜杠（保留文件系统根，如 `C:\` / `/`）；
//   5. $DSH_HOME 优先；未设置/空白回落 <home>/.dsh（home 不可用回落 cwd/.dsh）。
import { homedir as osHomedir } from 'node:os'
import { join, parse, resolve } from 'node:path'

function clean(v) {
  return (typeof v === 'string') ? v.trim() : ''
}

/** 去尾分隔符；保留文件系统根（`C:\` / `/`）。 */
export function stripTrailingSeparators(p) {
  const s = String(p ?? '')
  if (!s) return s
  const root = parse(s).root
  let out = s
  while (out.length > root.length && /[\\/]/.test(out[out.length - 1])) out = out.slice(0, -1)
  return out
}

function toAbsolute(raw) {
  return stripTrailingSeparators(resolve(raw))
}

/** 用户 home 目录：opts.home（函数/字符串）→ USERPROFILE → HOME → os.homedir()。
 *  返回已绝对化/去尾斜杠的路径；全部不可用返回 ''。 */
export function userHome(opts = {}) {
  const { env = process.env, home } = opts
  let h = ''
  try {
    if (typeof home === 'function') h = clean(home())
    else if (typeof home === 'string') h = clean(home)
  } catch { h = '' }
  if (!h) h = clean(env?.USERPROFILE) || clean(env?.HOME)
  if (!h) {
    try {
      const fn = opts.homedir ?? osHomedir
      h = clean(typeof fn === 'function' ? fn() : fn)
    } catch { h = '' }
  }
  return h ? toAbsolute(h) : ''
}

/** 绝对化 + 去尾斜杠 + 展开波浪号；空白/非字符串返回 null。 */
export function resolveUserPath(value, opts = {}) {
  const raw = clean(value)
  if (!raw) return null
  let p = raw
  if (p === '~' || p === '~/' || p === '~\\') {
    p = userHome(opts) || '.'
  } else if (p.startsWith('~/') || p.startsWith('~\\')) {
    p = join(userHome(opts) || '.', p.slice(2))
  }
  return toAbsolute(p)
}

/** 显式配置路径（dataDir/storageDir/ledgerFile/...）的统一判定：
 *  '' / 空白 / 非字符串 → null（调用方回落缺省）；有效字符串 → 规范化绝对路径。 */
export function resolveConfiguredPath(value, opts = {}) {
  if (typeof value !== 'string') return null
  return resolveUserPath(value, opts)
}

/** 是否显式设置了非空白 $DSH_HOME（自检快照用）。 */
export function isDshHomeConfigured(env = process.env) {
  return clean(env?.DSH_HOME).length > 0
}

/** DSH 数据根：非空白 $DSH_HOME（按统一规则归一）优先；否则 <home>/.dsh。 */
export function resolveDshRoot(opts = {}) {
  const env = opts.env ?? process.env
  const dsh = clean(env?.DSH_HOME)
  if (dsh) return resolveUserPath(dsh, opts)
  const h = userHome(opts)
  return toAbsolute(join(h || '.', '.dsh'))
}
