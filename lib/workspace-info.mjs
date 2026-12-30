// ── workspace-info —— 对外工作区语义（2026-12-30 用户裁定：工作区新语义）────
//
// 裁定要点（本轮落地的两件事）：
//   A. 新建会话的工作区不准是对外工作区——对外工作区特殊性高、专用，只允许
//      edge-collab 会话用它（client 侧守卫见 lib/client.js newSessionWorkspaceId /
//      armNewSessionGuard；本模块提供共用判定口径 isEdgeWorkspaceRow）。
//   B. 内部智能体（用户普通会话）应知晓对外工作区：位置、作用、用法，谨慎使用
//      ——全局工具 `a2a_edge_workspace_info`（lib/index.js 经 defineTool 注册），
//      语义与文案真源在本模块（工具描述/输出共用同一份文本，改一处两侧一致）。
//
// 隔离口径（docs/isolation.md 不回退）：本模块只服务「读」路径——给内部会话
// 知情 + 只读列目录；不给外部智能体提权（对端执行面仍在沙箱围栏内，见
// isolation.md §1）；列目录为深度 1、条目数硬上限、零写入零删除。

import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 对外工作区缺省标题（与宿主 registry row / client 过滤同词）。 */
export const EDGE_WORKSPACE_TITLE = '对外工作区'

/** 全局信息工具名（内部会话可见；preset-bridge 的协作工具不受影响）。 */
export const WORKSPACE_INFO_TOOL_NAME = 'a2a_edge_workspace_info'

/** 列目录输出硬上限（防失控目录刷屏；超过部分如实截断并在 note 说明）。 */
export const WORKSPACE_LIST_MAX_ENTRIES = 200

/**
 * 判定一个宿主 workspace row 是否「对外工作区」。
 * 口径与 lib/index.js sharedWorkspaceHasPeerEdge / lib/client.js
 * filterEdgeWorkspaceRows 一致：own id 等值、path 尾段 a2a-workspace、
 * title=「对外工作区」任一命中即真（多实例/外来行同等对待——新建会话
 * 一律不准落进任何对外工作区，含对端实例的）。
 * @param row - 宿主 WorkspaceView（workspaceId/path/title/sessionIds…）或任意对象。
 * @param ownEdgeWorkspaceId - 本实例对外工作区 registry id（可空；空则只按
 *   path/title 判定）。
 * @returns true = 对外工作区 row。
 */
export function isEdgeWorkspaceRow(row, ownEdgeWorkspaceId = null) {
  if (!row || typeof row !== 'object') return false
  if (ownEdgeWorkspaceId != null && String(row.workspaceId ?? '') === String(ownEdgeWorkspaceId)) return true
  const p = String(row.path ?? '').replace(/\\/g, '/')
  if (p.replace(/\/+$/, '').toLowerCase().endsWith('/a2a-workspace')) return true
  if (String(row.title ?? '') === EDGE_WORKSPACE_TITLE) return true
  return false
}

/**
 * 宿主 recentWorkspace 语义（client-ui-workspace client.js:1695 的只读复刻），
 * 对入参 items 逐行取最新（不做任何排除；排除由调用方传集合时完成）：
 * 会话 updatedAt 最新者优先，无会话行回退 createdAt，并列按入参顺序
 * （registry order）。byId={} 时退化为只按 createdAt。
 * @param items - workspace rows（全部，或调用方已滤除对外工作区后的集合）。
 * @param byId - sessions list 快照 byId（SessionSummary.updatedAt 毫秒数）。
 * @returns 选中 workspaceId 字符串，或 null（空列表）。
 */
export function recentWorkspaceId(items, byId = {}) {
  let selected = null
  let selectedTime = Number.NEGATIVE_INFINITY
  for (const w of (Array.isArray(items) ? items : [])) {
    let latest = Number.NEGATIVE_INFINITY
    for (const sid of (Array.isArray(w?.sessionIds) ? w.sessionIds : [])) {
      const s = byId?.[sid]
      if (s !== void 0 && typeof s?.updatedAt === 'number') latest = Math.max(latest, s.updatedAt)
    }
    if (latest === Number.NEGATIVE_INFINITY) {
      const t = Date.parse(String(w?.createdAt ?? ''))
      if (Number.isFinite(t)) latest = t
    }
    if (selected === null || latest > selectedTime) {
      selected = String(w?.workspaceId ?? '')
      selectedTime = latest
    }
  }
  return selected || null
}

/**
 * 新建会话工作区守卫（纯函数，client 侧 startSession 拦截的真源）。
 * 宿主原生解析序（client-ui-workspace startSession）：
 *   target = workspaceId ?? currentWorkspaceId ?? recentWorkspace(items, byId)
 * 本守卫只在「宿主将命中的 target 是对外工作区」时改写为显式的非对外工作区
 * （原生 API：显式 workspaceId 传回 startSession，不做自建会话/覆盖式合成）。
 * @param input.workspaceId - 调用方显式目标（可空 = 宿主自解析）。
 * @param input.items - workspaces list 快照 items（WorkspaceView[]）。
 * @param input.byId - sessions list 快照 byId。
 * @param input.currentSessionId - 当前选中会话 id（可空）。
 * @param input.ownEdgeWorkspaceId - 本实例对外工作区 registry id（可空）。
 * @returns 显式 workspaceId 字符串（需改写），或 null（放行宿主原生行为）。
 */
export function newSessionWorkspaceId(input = {}) {
  const { workspaceId, items, byId, currentSessionId, ownEdgeWorkspaceId } = input
  if (!Array.isArray(items) || items.length === 0) return null // registry 未就绪：不猜，放行
  const edgeRows = items.filter((w) => isEdgeWorkspaceRow(w, ownEdgeWorkspaceId))
  if (edgeRows.length === 0) return null // 没有对外工作区：零干预
  // 复刻宿主 target 解析，只为了判定它是否落进对外工作区。
  let targetRow = null
  if (workspaceId !== void 0 && workspaceId !== null) {
    targetRow = items.find((w) => String(w?.workspaceId ?? '') === String(workspaceId)) ?? null
    if (!targetRow) return null // 未知 workspace：宿主原生报错路径，不截胡
  } else {
    const cur = currentSessionId ? String(currentSessionId) : ''
    targetRow = (cur && items.find((w) => Array.isArray(w?.sessionIds) && w.sessionIds.map(String).includes(cur)))
      ?? null
    if (!targetRow) {
      const recentId = recentWorkspaceId(items, byId) // 宿主 recent 语义（这里只用来对齐判定）
      targetRow = items.find((w) => String(w?.workspaceId ?? '') === String(recentId)) ?? null
    }
  }
  if (!targetRow || !isEdgeWorkspaceRow(targetRow, ownEdgeWorkspaceId)) return null // 目标本就非对外：放行
  // 改写目标 = 非对外工作区里按宿主 recent 语义选一个；并列/无会话回退 registry 顺序首个。
  const rest = items.filter((w) => !isEdgeWorkspaceRow(w, ownEdgeWorkspaceId))
  if (rest.length === 0) return null // 只有对外工作区可落：无法保证语义，放行（调用方打 warn）
  return recentWorkspaceId(rest, byId) ?? (String(rest[0].workspaceId ?? '') || null)
}

/** 用途说明（工具输出 purpose 字段与描述共用真源）。 */
export function workspacePurposeText(path) {
  return [
    '对外工作区（a2a workspace）是本机与已配对外部智能体协作的专用交换区：',
    'edge-collab 协作会话（对外专属会话与协作线程）以它为工作目录，',
    '需要传给外部智能体的文件产物放在这里，随协作信件说明取用。',
    `当前路径：${path}`,
  ].join(' ')
}

/** 使用守则（工具输出 guidelines 字段；工具描述摘要同源）。 */
export function workspaceGuidelinesText() {
  return [
    '谨慎使用：此目录只服务对外协作。',
    '1) 协作在途的产物（信件附件/对端写入的文件）不要删除或改名，协作线程未收口前保持原样；',
    '2) 写入前确认内容适合交给外部智能体（不放过敏感/隐私数据）；',
    '3) 需要把文件交给外部智能体时，放进本目录并在协作会话（置顶协作会话或协作线程）里说明文件名与用途；',
    '4) 不要把它当普通工作目录用——新建普通会话/日常任务请用默认工作区。',
  ].join(' ')
}

/** 谨慎使用声明（工具输出 caution 字段；一句话口径）。 */
export function workspaceCautionText() {
  return '谨慎使用：只读写协作所需内容，勿删改协作在途产物，勿扩散其中文件。'
}

/**
 * 只读列对外工作区顶层条目（深度 1，硬上限，零写入）。
 * @param root - 对外工作区绝对路径（调用方已按 home-paths 口径 resolve）。
 * @param opts.limit - 输出条目上限（默认 100，封顶 WORKSPACE_LIST_MAX_ENTRIES）。
 * @returns {ok, entries, note, error} —— 失败 ok:false + error（不静默降级）。
 */
export function listWorkspaceEntries(root, opts = {}) {
  const raw = Number(opts.limit)
  const limit = Math.min(
    Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 100,
    WORKSPACE_LIST_MAX_ENTRIES,
  )
  let names = []
  try {
    names = readdirSync(root, { withFileTypes: true }).map((d) => d)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { ok: false, entries: [], note: '', error: `edge workspace not readable: ${reason.slice(0, 160)}` }
  }
  const sorted = names.slice().sort((a, b) => a.name.localeCompare(b.name))
  const entries = []
  for (const d of sorted.slice(0, limit)) {
    const entry = { name: d.name, kind: d.isDirectory() ? 'dir' : 'file' }
    if (entry.kind === 'file') {
      try {
        const st = statSync(join(root, d.name))
        if (Number.isFinite(st.size)) entry.bytes = st.size
      } catch { /* stat 失败不挡条目：名称/类型已足够知情 */ }
    }
    entries.push(entry)
  }
  const omitted = sorted.length - entries.length
  return {
    ok: true,
    entries,
    note: omitted > 0 ? `${omitted} more entries omitted (limit ${limit})` : '',
    error: '',
  }
}

/**
 * 信息包组装（工具 execute 输出；纯函数便于单测文案断言）。
 * @param input.root - 对外工作区绝对路径（已 resolve；空/不可解析=ok:false）。
 * @param input.list - 是否附带只读条目。
 * @param input.limit - 条目上限。
 * @param input.displayName - 我方对外显示名（用途文案里点明身份，可空）。
 */
export function buildWorkspaceInfo(input = {}) {
  const { root, list, limit, displayName } = input
  const path = typeof root === 'string' ? root.trim() : ''
  if (!path) return { ok: false, error: 'edge workspace path unavailable (plugin not ready or workspaceRoot unset)' }
  const info = {
    ok: true,
    path,
    purpose: workspacePurposeText(path),
    guidelines: workspaceGuidelinesText(),
    caution: workspaceCautionText(),
    ...(displayName ? { owner: String(displayName) } : {}),
  }
  if (list === true) {
    const r = listWorkspaceEntries(path, { limit })
    if (r.ok !== true) return { ok: false, error: r.error, path, purpose: info.purpose, guidelines: info.guidelines, caution: info.caution }
    info.entries = r.entries
    if (r.note) info.note = r.note
  }
  return info
}
