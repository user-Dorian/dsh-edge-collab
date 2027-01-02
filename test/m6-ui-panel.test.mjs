// M6 前端面板（阶段 A 骨架）测试：
//   1. 特性开关默认关；开关开启才挂载多身份/能力区（不破坏 0.2.25 既有工作台/资源中心）。
//   2. M0 契约 RPC 约束：只允许 client-mirror 冻结方法名；错误码映射人话；错误不伪装空。
//   3. 能力状态矩阵：已装未分配/已分配启用/停用/本地可用/需云沙箱不可用/本地不支持/损坏/
//      待物化/物化中/失败可重试/需重建生效；徽标/原因/动作显因。
//   4. diff 预览→确认占位：planAssign / applyPlanToCapabilities 纯函数（不伪造云端物化）。
//   5. 多对外身份并存（v3）：切换只看不改在线；在线开关用户可控；同时在线不是冲突；
//      默认仅环境绑定（首个/激活）身份在线；未上线/全离线有明确提示；身份标签（企业·工作 / 本地·个人）。
//   6. 数据缺省回退 0.2.25 现状默认（legacy view）；能力源只读归属视图 DOM 渲染/空态/错误态。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_SRC = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const MIRROR = JSON.parse(readFileSync(join(HERE, '..', 'lib', 'contracts', 'client-mirror.json'), 'utf8'))

function mkEl(tag) {
  const el = {
    tag, children: [], attrs: {}, listeners: {}, style: {}, parentElement: null, nodeType: 1,
    className: '', textContent: '', innerHTML: '', title: '', type: '', value: '',
    setAttribute(n, v) { this.attrs[n] = String(v) },
    getAttribute(n) { return n in this.attrs ? this.attrs[n] : null },
    hasAttribute(n) { return n in this.attrs },
    removeAttribute(n) { delete this.attrs[n] },
    appendChild(c) { c.parentElement = this; this.children.push(c); return c },
    insertBefore(c, ref) { const i = this.children.indexOf(ref); c.parentElement = this; if (i < 0) this.children.push(c); else this.children.splice(i, 0, c); return c },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) { this.children.splice(i, 1); c.parentElement = null } },
    remove() { if (this.parentElement) this.parentElement.removeChild(this) },
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] ?? []).push(fn) },
    click() { for (const fn of (this.listeners.click ?? [])) fn({ stopPropagation() { } }) },
    descendants() { const out = []; const walk = (n) => { for (const c of n.children) { out.push(c); walk(c) } }; walk(this); return out },
    querySelectorAll(sel) {
      const s = String(sel)
      if (s.startsWith('[data-a2a-m6-source-row]')) return this.descendants().filter((n) => n.getAttribute('data-a2a-m6-source-row') != null)
      if (s === '[data-a2a-m6-source-error]') return this.descendants().filter((n) => n.getAttribute('data-a2a-m6-source-error') != null)
      if (s === '[data-a2a-m6-source-empty]') return this.descendants().filter((n) => n.getAttribute('data-a2a-m6-source-empty') != null)
      return []
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null },
  }
  return el
}

function loadClient(opts = {}) {
  let loaded = null
  const lsStore = { ...(opts.lsStore ?? {}) }
  const win = { __ModuleLoader__: { load: (m) => { loaded = m } }, addEventListener: () => { }, removeEventListener: () => { }, innerWidth: 1280, ...(opts.window ?? {}) }
  const sandbox = {
    window: win,
    document: {
      readyState: 'complete', createElement: (t) => mkEl(t),
      querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
      body: { appendChild: () => { }, removeChild: () => { }, children: [], dataset: {}, setAttribute() { }, removeAttribute() { } },
      head: { appendChild: () => { } },
      addEventListener: () => { }, removeEventListener: () => { },
    },
    localStorage: { getItem: (k) => (k in lsStore ? lsStore[k] : null), setItem: (k, v) => { lsStore[k] = String(v) }, removeItem: (k) => { delete lsStore[k] } },
    require: (name) => {
      if (name === 'react') return { createElement: (t, p, ...c) => ({ t, p, c: c.flat() }) }
      if (name === 'react-dom/client') return { createRoot: () => ({ render: () => { } }) }
      throw new Error('unexpected require: ' + name)
    },
    Symbol, Object, Array, JSON, Math, Date, Promise, console, Error, String, Number, Boolean, RegExp, Map, Set, Infinity, NaN,
    isFinite, parseInt, parseFloat, isNaN,
    setTimeout, clearTimeout, setInterval, clearInterval, MutationObserver: class { observe() { } disconnect() { } },
  }
  vm.runInNewContext(CLIENT_SRC, sandbox, { filename: 'client.js' })
  assert.ok(loaded, 'loader.load 未被调用')
  return loaded.factory(sandbox.require).__ui
}

const flush = () => new Promise((r) => setTimeout(r, 0))

const ENV = [
  { environmentId: 'env-work', name: '公司内网', kind: 'enterprise' },
  { environmentId: 'env-home', name: '家庭局域网', kind: 'local-lan' },
]
const profile = (id, patch = {}) => ({
  id, schemaVersion: 1, displayName: id, environmentId: 'env-home', role: 'personal',
  runtime: { target: 'local' }, capabilities: [], toolPolicy: { allowTools: ['read', 'write'], readRoots: ['对外工作区'], writeRoots: ['对外工作区'], denyTools: ['host_shell'] },
  revision: 1, ...patch,
})
const capEntry = (sourceId, patch = {}) => ({
  sourceId, kind: 'plugin', name: sourceId, package: { name: sourceId, version: '1.0.0' },
  provides: { tools: ['glob'], skills: [] }, compatibility: { local: 'supported' }, state: 'installed', requires: { runtime: ['local'] }, ...patch,
})

// ── 1. 特性开关默认关 ───────────────────────────────────────────────────────
test('m6 R1[flag]: 特性开关默认关；localStorage/window 显式开启才启用；关闭时源码入口受门控', () => {
  const off = loadClient()
  assert.equal(off.m6FeatureEnabled(), false, '默认关闭')
  const viaLs = loadClient({ lsStore: { 'a2a.m6.profiles': '1' } })
  assert.equal(viaLs.m6FeatureEnabled(), true, 'localStorage 开关')
  const viaWin = loadClient({ window: { __A2A_M6_PROFILES__: true } })
  assert.equal(viaWin.m6FeatureEnabled(), true, 'window 开关')
  const bad = loadClient({ lsStore: { 'a2a.m6.profiles': '0' } })
  assert.equal(bad.m6FeatureEnabled(), false, '非 1 不启用')
  assert.ok(CLIENT_SRC.includes('m6FeatureEnabled() ? h(M6ProfileSection, { call }) : null'), '工作台挂载受开关门控')
  assert.ok(CLIENT_SRC.includes('...(m6FeatureEnabled() ? [{ name: \'插件与技能（能力源）\''), '资源中心入口受开关门控')
})

// ── 2. RPC 契约约束与错误映射 ──────────────────────────────────────────────
test('m6 R2[rpc]: 只允许 M0 冻结方法名；m6Rpc 透传 params；错误码映射人话不伪装空', async () => {
  const ui = loadClient()
  for (const m of MIRROR.rpcMethods) assert.ok(ui.M6_RPC_METHODS.includes(m), 'M6_RPC 覆盖冻结方法：' + m)
  assert.equal(ui.M6_RPC_METHODS.length, MIRROR.rpcMethods.length, '无额外未登记方法')
  for (const m of ui.M6_RPC_METHODS) assert.ok(MIRROR.rpcMethods.includes(m), '不私自新增方法：' + m)
  assert.equal(ui.m6IsRpc('profile.list'), true)
  assert.equal(ui.m6IsRpc('profile.hack'), false)
  await assert.rejects(() => ui.m6Rpc(async () => ({ ok: true }), 'profile.hack', {}), (e) => e.code === 'M6_RPC_UNKNOWN')
  const calls = []
  const call = async (method, params) => { calls.push([method, params]); return { ok: true, method } }
  const r = await ui.m6Rpc(call, ui.M6_RPC.PROFILE_UPDATE, { profileId: 'p1', patch: {}, expectedRevision: 2 })
  assert.equal(r.method, 'profile.update')
  assert.deepEqual(calls[0], ['profile.update', { profileId: 'p1', patch: {}, expectedRevision: 2 }])
  assert.ok(ui.m6ErrText({ code: 'PROFILE_REVISION_CONFLICT' }).includes('刷新'))
  assert.ok(ui.m6ErrText({ code: 'CAPABILITY_REQUIRES_SANDBOX' }).includes('云沙箱'))
  // 镜像一致性：M0 冻结的每个错误码都有中文人话映射（不回落原始英文/错误码）
  for (const code of MIRROR.errorCodes) {
    const txt = ui.m6ErrText({ code })
    assert.ok(txt && txt !== code && /[\u4e00-\u9fff]/.test(txt), '错误码有中文映射：' + code)
  }
  // 镜像 v2.2 新增 announceScope 枚举全部有中文标签
  for (const sc of MIRROR.enums.announceScopes) {
    const label = ui.m6AnnounceScopeLabel(sc)
    assert.ok(label && label !== sc && /[\u4e00-\u9fff]/.test(label), '可见范围有中文标签：' + sc)
  }
  assert.ok(CLIENT_SRC.includes('M6_RPC.PROFILE_SET_ONLINE'), '在线开关走冻结 RPC profile.setOnline')
  assert.equal(ui.m6ErrText({ message: 'boom XYZ_UNKNOWN' }), 'boom XYZ_UNKNOWN')
  assert.equal(ui.m6ErrText(null), '读取失败，请重试。')
  assert.equal(ui.m6ErrCode({ error: { code: 'NODE_OFFLINE' } }), 'NODE_OFFLINE')
})

// ── 3. 能力状态矩阵 ─────────────────────────────────────────────────────────
test('m6 R3[states]: 能力状态矩阵逐格（未分配/启用/停用/需云沙箱/本地不支持/损坏/待物化/物化中/失败/重建）', () => {
  const ui = loadClient()
  const pLocal = profile('p1', { capabilities: [] })
  const pCloud = profile('p2', { environmentId: 'env-work', role: 'work', runtime: { target: 'cloud-node', nodeId: 'node-1' } })
  // 未分配
  let st = ui.m6CapabilityState(capEntry('cap-a'), pLocal, null, null)
  assert.equal(st.state, 'unassigned')
  let pres = ui.m6CapabilityPresentation(st.state, { target: 'local', entry: capEntry('cap-a') })
  assert.equal(pres.actionKind, 'assign'); assert.equal(pres.canAct, true)
  // 需云沙箱未分配 → 本地不可分配
  const sandboxEntry = capEntry('cap-sbx', { compatibility: { local: 'requires-sandbox' }, requires: { runtime: ['cloud-sandbox'] } })
  pres = ui.m6CapabilityPresentation(ui.m6CapabilityState(sandboxEntry, pLocal, null, null).state, { target: 'local', entry: sandboxEntry })
  assert.equal(pres.label, '需云沙箱不可用'); assert.equal(pres.tone, 'warn'); assert.equal(pres.canAct, false)
  // 已分配启用·本地可用
  const pEnabled = profile('p1', { capabilities: [{ sourceId: 'cap-a', enabled: true, config: { mode: 'fast' } }] })
  const rows = ui.m6CapabilityRows(pEnabled, [capEntry('cap-a'), capEntry('cap-b')], null, null)
  assert.equal(rows.assigned.length, 1); assert.equal(rows.available.length, 1)
  assert.equal(rows.assigned[0].state, 'enabled')
  assert.equal(rows.assigned[0].presentation.label, '已分配 · 启用')
  assert.equal(rows.assigned[0].presentation.detail, '本地可用 · 已装配')
  assert.equal(rows.assigned[0].presentation.tone, 'ok')
  assert.equal(rows.assigned[0].presentation.actionKind, 'disable')
  assert.equal(rows.assigned[0].configSummary, 'mode=fast')
  // 停用
  const pDisabled = profile('p1', { capabilities: [{ sourceId: 'cap-a', enabled: false }] })
  st = ui.m6CapabilityState(capEntry('cap-a'), pDisabled, null, null)
  assert.equal(st.state, 'disabled')
  pres = ui.m6CapabilityPresentation(st.state, { target: 'local' })
  assert.equal(pres.actionKind, 'enable'); assert.equal(pres.label, '已分配 · 停用')
  // 已分配但需云沙箱 + 本地运行
  const pSbxLocal = profile('p1', { capabilities: [{ sourceId: 'cap-sbx', enabled: true }] })
  st = ui.m6CapabilityState(sandboxEntry, pSbxLocal, null, null)
  assert.equal(st.state, 'requires-sandbox')
  pres = ui.m6CapabilityPresentation(st.state, { target: 'local' })
  assert.equal(pres.canAct, false); assert.equal(pres.label, '需云沙箱不可用')
  // 本地不支持
  const unsup = capEntry('cap-u', { compatibility: { local: 'unsupported', reason: 'needs host feature X' } })
  st = ui.m6CapabilityState(unsup, profile('p1', { capabilities: [{ sourceId: 'cap-u', enabled: true }] }), null, null)
  assert.equal(st.state, 'local-unsupported'); assert.ok(st.reason.includes('needs host feature X'))
  // 损坏
  st = ui.m6CapabilityState(capEntry('cap-bad', { state: 'broken', reason: '包缺失' }), pLocal, null, null)
  assert.equal(st.state, 'broken'); assert.equal(ui.m6CapabilityPresentation(st.state).tone, 'danger')
  // 缺失条目但已分配 → broken
  const rowsMissing = ui.m6CapabilityRows(profile('p1', { capabilities: [{ sourceId: 'ghost', enabled: true }] }), [], null, null)
  assert.equal(rowsMissing.assigned[0].state, 'broken')
  // 云目标：无 sync → pending；syncing → syncing；synced → enabled；failed → failed；incompatible；needsRebuild → rebuild
  const pCloudOn = profile('p2', { runtime: { target: 'cloud-node', nodeId: 'n1' }, capabilities: [{ sourceId: 'cap-a', enabled: true }] })
  assert.equal(ui.m6CapabilityState(capEntry('cap-a'), pCloudOn, null, null).state, 'pending')
  assert.equal(ui.m6CapabilityState(capEntry('cap-a'), pCloudOn, null, { status: 'syncing', items: [{ sourceId: 'cap-a', state: 'syncing' }] }).state, 'syncing')
  assert.equal(ui.m6CapabilityState(capEntry('cap-a'), pCloudOn, null, { status: 'synced', items: [{ sourceId: 'cap-a', state: 'synced' }] }).state, 'enabled')
  assert.equal(ui.m6CapabilityState(capEntry('cap-a'), pCloudOn, null, { status: 'failed', items: [{ sourceId: 'cap-a', state: 'failed', error: 'disk full' }] }).state, 'failed')
  assert.equal(ui.m6CapabilityState(capEntry('cap-a'), pCloudOn, null, { status: 'incompatible' }).state, 'local-unsupported')
  assert.equal(ui.m6CapabilityState(capEntry('cap-a'), pCloudOn, null, { status: 'synced', needsRebuild: true, items: [{ sourceId: 'cap-a', state: 'rebuild' }] }).state, 'rebuild')
  // 失败可重试 → 动作 retry-sync
  pres = ui.m6CapabilityPresentation('failed', { target: 'cloud-node' })
  assert.equal(pres.actionKind, 'retry-sync'); assert.equal(pres.canAct, true)
  assert.equal(ui.m6CapabilityPresentation('pending').canAct, false)
  assert.equal(ui.m6CapabilityPresentation('syncing').canAct, false)
  assert.equal(ui.m6CapabilityPresentation('rebuild').canAct, false)
  assert.equal(ui.m6CapabilityPresentation('enabled', { target: 'cloud-node' }).detail, '云沙箱运行中')
  // 所有状态均有中文标签
  for (const s of Object.values(ui.M6_STATE ?? {})) assert.ok(ui.m6CapabilityPresentation(s).label, '状态有标签：' + s)
  for (const s of ['unassigned', 'enabled', 'disabled', 'requires-sandbox', 'local-unsupported', 'broken', 'pending', 'syncing', 'failed', 'rebuild']) {
    assert.ok(ui.m6CapabilityPresentation(s).label && ui.m6CapabilityPresentation(s).label !== s, '状态中文标签：' + s)
  }
})

// ── 4. diff 预览 → 确认占位（纯函数）────────────────────────────────────────
test('m6 R4[plan]: 分配/停用/启用 diff 预览显因；需云沙箱本地阻断；云端标待物化；应用函数纯且不篡改原对象', () => {
  const ui = loadClient()
  const p = profile('p1', { capabilities: [{ sourceId: 'cap-b', enabled: false, config: { a: 1 } }] })
  const e = capEntry('cap-a', { package: { version: '2.3.4' } })
  const planAdd = ui.m6PlanAssign(p, e, 'assign', { target: 'local' })
  assert.equal(planAdd.ok, true)
  assert.equal(planAdd.effect, 'local-immediate')
  assert.equal(planAdd.changes[0].kind, 'add')
  assert.ok(planAdd.changes[0].text.includes('cap-a') && planAdd.changes[0].text.includes('2.3.4'))
  assert.equal(planAdd.confirmLabel, '确认应用')
  const planDisable = ui.m6PlanAssign(p, capEntry('cap-b'), 'disable', { target: 'local' })
  assert.equal(planDisable.effect, 'local-immediate')
  assert.ok(planDisable.warnings.some((w) => w.includes('停用后')))
  assert.equal(planDisable.changes[0].kind, 'disable')
  const planEnable = ui.m6PlanAssign(p, capEntry('cap-b'), 'enable', { target: 'local' })
  assert.equal(planEnable.ok, true)
  const planCfg = ui.m6PlanAssign(p, capEntry('cap-b'), 'config', { target: 'local', config: { a: 2 } })
  assert.equal(planCfg.changes[0].kind, 'config')
  // 需云沙箱在本地：阻断，不能确认
  const sandboxEntry = capEntry('cap-sbx', { compatibility: { local: 'requires-sandbox' }, requires: { runtime: ['cloud-sandbox'] } })
  const planBlocked = ui.m6PlanAssign(p, sandboxEntry, 'assign', { target: 'local' })
  assert.equal(planBlocked.ok, false); assert.ok(planBlocked.blockers[0].includes('云沙箱'))
  // 损坏条目阻断
  assert.equal(ui.m6PlanAssign(p, capEntry('cap-bad', { state: 'broken' }), 'assign', { target: 'local' }).ok, false)
  // 云端：待物化，不假装立即生效
  const planCloud = ui.m6PlanAssign(profile('p2', { runtime: { target: 'cloud-node' } }), e, 'assign', { target: 'cloud-node' })
  assert.equal(planCloud.ok, true); assert.equal(planCloud.effect, 'cloud-pending')
  assert.ok(planCloud.effectLabel.includes('待物化'))
  // 未知操作
  assert.equal(ui.m6PlanAssign(p, e, 'delete', { target: 'local' }).ok, false)
  // 应用函数纯
  const before = JSON.stringify(p)
  const added = ui.m6ApplyPlanToCapabilities(p, e, 'assign', { x: 1 })
  assert.equal(JSON.stringify(p), before, '不篡改入参')
  const addedA = added.find((c) => c.sourceId === 'cap-a')
  assert.equal(addedA.sourceId, 'cap-a'); assert.equal(addedA.enabled, true); assert.equal(addedA.config.x, 1)
  const disabled = ui.m6ApplyPlanToCapabilities(p, capEntry('cap-b'), 'disable', null)
  assert.equal(disabled.find((c) => c.sourceId === 'cap-b').enabled, false)
  assert.equal(disabled.find((c) => c.sourceId === 'cap-b').config.a, 1, '停用保留配置')
  const enabled = ui.m6ApplyPlanToCapabilities(p, capEntry('cap-b'), 'enable', null)
  assert.equal(enabled.find((c) => c.sourceId === 'cap-b').enabled, true)
  const cfg = ui.m6ApplyPlanToCapabilities(p, capEntry('cap-b'), 'config', { b: 2 })
  assert.equal(JSON.stringify(cfg.find((c) => c.sourceId === 'cap-b').config), JSON.stringify({ a: 1, b: 2 }))
  // 未分配条目的 enable 不改数组
  assert.equal(JSON.stringify(ui.m6ApplyPlanToCapabilities(p, e, 'enable', null)), JSON.stringify(p.capabilities))
})

// ── 5. 多对外身份并存 / 在线开关 / 身份标签 ─────────────────────────────────
test('m6 R5[multi]: 多身份并存同时在线不是冲突；切换查看不改在线；默认仅环境绑定身份在线；全离线/未上线显因；身份标签', () => {
  const ui = loadClient()
  const pWork = profile('p-work', { displayName: '对外智能体-W', environmentId: 'env-work', role: 'work', online: true, runtime: { target: 'cloud-node', nodeId: 'node-1' }, capabilities: [{ sourceId: 'cap-w', enabled: true }] })
  const pHome = profile('p-home', { displayName: '对外智能体-H', environmentId: 'env-home', role: 'personal', online: true })
  const pRest = profile('p-rest', { displayName: '对外智能体-R', environmentId: 'env-home', role: 'personal', online: false })
  const caps = [capEntry('cap-w'), capEntry('cap-h'), capEntry('cap-r')]
  const payload = { profiles: [pWork, pHome, pRest], environments: ENV, capabilities: caps, runtime: null, nodes: [], activation: null, sync: null }
  // 同时在线：两个 online=true 不报冲突；无冲突错误
  const view = ui.m6BuildView({ ...payload, viewProfileId: 'p-home' })
  assert.equal(view.legacy, false)
  assert.equal(view.switcher.length, 3, '同时展示多个 assistant')
  assert.equal(view.onlineCount, 2, '多身份可同时在线')
  assert.equal(view.noneOnline, false)
  assert.ok(view.onlineSummary.includes('2 个身份在线'))
  assert.ok(!/冲突/.test(view.onlineSummary), '同时在线不表述为冲突')
  assert.equal(view.identity.profileId, 'p-home')
  assert.equal(view.identity.online, true)
  assert.equal(view.switcher.find((s) => s.profileId === 'p-work').online, true, '切换查看不改变 work 在线')
  assert.equal(view.switcher.find((s) => s.profileId === 'p-work').runtimeLabel, '云沙箱')
  assert.equal(view.switcher.find((s) => s.profileId === 'p-home').runtimeLabel, '本地')
  assert.equal(view.switcher.find((s) => s.profileId === 'p-work').tag, '企业·工作')
  assert.equal(view.switcher.find((s) => s.profileId === 'p-home').tag, '本地·个人')
  assert.equal(view.switcher.find((s) => s.profileId === 'p-rest').onlineLabel, '未上线')
  assert.equal(view.identity.visibility, '仅绑定环境可见', '默认可见范围=仅绑定环境')
  assert.equal(ui.m6BuildView({ ...payload, profiles: [profile('pv', { visibility: { announceScope: 'paired-only' } })], viewProfileId: 'pv' }).identity.visibility, '仅已配对可见')
  assert.equal(view.switcher.find((s) => s.profileId === 'p-rest').statusTone, 'muted')
  // 切换查看 rest：能力区是 rest 的（无分配），不回退 legacy
  const viewRest = ui.m6BuildView({ ...payload, viewProfileId: 'p-rest' })
  assert.equal(viewRest.identity.profileId, 'p-rest')
  assert.equal(viewRest.identity.online, false)
  assert.equal(viewRest.identity.onlineLabel, '未上线')
  assert.equal(viewRest.assigned.length, 0)
  assert.equal(viewRest.available.length, 3)
  // 默认在线：无 online/active 字段 → 仅首个（环境绑定）在线
  const pA = profile('pa', { displayName: 'A' }); delete pA.online; delete pA.active
  const pB = profile('pb', { displayName: 'B' }); delete pB.online; delete pB.active
  const viewDefault = ui.m6BuildView({ profiles: [pA, pB], environments: ENV, capabilities: [] })
  assert.equal(viewDefault.switcher[0].online, true, '默认首个在线')
  assert.equal(viewDefault.switcher[1].online, false, '其余默认未上线')
  assert.equal(viewDefault.onlineCount, 1)
  // activation.onlineProfileIds 覆盖
  const viewIds = ui.m6BuildView({ profiles: [pA, pB], environments: ENV, capabilities: [], activation: { onlineProfileIds: ['pb'] } })
  assert.equal(viewIds.switcher[0].online, false); assert.equal(viewIds.switcher[1].online, true)
  // 全离线
  const viewNone = ui.m6BuildView({ profiles: [profile('x', { online: false }), profile('y', { online: false })], environments: ENV, capabilities: [] })
  assert.equal(viewNone.noneOnline, true)
  assert.equal(viewNone.onlineSummary, '所有对外身份均未上线')
  // 身份标签规则
  assert.equal(ui.m6IdentityTag({ role: 'work' }, { kind: 'enterprise' }), '企业·工作')
  assert.equal(ui.m6IdentityTag({}, { kind: 'local-lan' }), '本地·个人')
  assert.equal(ui.m6IdentityTag({}, { kind: 'community' }), '社区·个人')
  assert.equal(ui.m6IdentityTag({ tag: '公司·值班' }, { kind: 'enterprise' }), '公司·值班', '显式身份标签优先')
  // 在线开关：用户可控 + diff 预览
  const onPlan = ui.m6PlanOnlineToggle(pRest, true, { kind: 'local-lan' })
  assert.equal(onPlan.ok, true); assert.equal(onPlan.action, 'online'); assert.equal(onPlan.confirmLabel, '确认上线')
  assert.ok(onPlan.warnings.some((w) => w.includes('局域网')), '本地身份上线提示暴露风险')
  assert.equal(JSON.stringify(ui.m6OnlineTogglePatch(true)), JSON.stringify({ online: true }))
  const offPlan = ui.m6PlanOnlineToggle(pWork, false, { kind: 'enterprise' })
  assert.equal(offPlan.action, 'offline'); assert.equal(offPlan.confirmLabel, '确认下线')
  assert.ok(offPlan.warnings.some((w) => w.includes('看不到')))
  const cloudOn = ui.m6PlanOnlineToggle(pWork, true, { kind: 'enterprise' })
  assert.ok(cloudOn.warnings.some((w) => w.includes('云沙箱')))
  assert.equal(JSON.stringify(ui.m6OnlineTogglePatch(false)), JSON.stringify({ online: false }))
})

// ── 6. 策略摘要 / 运行位置 / legacy 回退 / 能力源归属 ───────────────────────
test('m6 R6[legacy+policy+runtime]: 数据缺省回退 0.2.25 默认；策略只读；运行位置本地/云/迁移禁用显因；能力源只读归属', () => {
  const ui = loadClient()
  const lg = ui.m6LegacyDefaultView('对外智能体')
  assert.equal(lg.legacy, true)
  assert.equal(lg.identity.tag, '本地·默认')
  assert.equal(lg.identity.online, true)
  assert.equal(lg.policy.legacy, true)
  assert.equal(lg.policy.rows.find((r) => r.key === 'allowTools').value.includes('read'), true)
  assert.equal(lg.policy.rows.find((r) => r.key === 'denyTools').value.includes('host_shell'), true)
  assert.equal(lg.runtimeLocation.targetLabel, '本地进程')
  assert.equal(lg.migration.available, false)
  assert.ok(lg.migration.reason.includes('云沙箱'))
  assert.equal(ui.m6BuildView({ profiles: [], environments: [], capabilities: [] }).legacy, true, '无 profiles 回退 legacy')
  assert.equal(ui.m6BuildView({ profiles: [] }).identity.displayName, '对外智能体')
  // 策略：有 profile.toolPolicy 用真值
  const p = profile('p1', { toolPolicy: { allowTools: ['read'], readRoots: ['/w'], writeRoots: ['/w'], denyTools: ['host_shell', 'web'] } })
  const pol = ui.m6PolicySummary(p)
  assert.equal(pol.legacy, false)
  assert.equal(pol.rows.find((r) => r.key === 'denyTools').value, 'host_shell、web')
  // 运行位置：本地 / 云无节点 / 云有节点
  const rtLocal = ui.m6RuntimeLocation(p, null, [])
  assert.equal(rtLocal.targetLabel, '本地进程')
  const pCloud = profile('p2', { runtime: { target: 'cloud-node', nodeId: 'n1' } })
  const rtCloudNoNode = ui.m6RuntimeLocation(pCloud, null, [])
  assert.equal(rtCloudNoNode.targetLabel, '云沙箱')
  assert.ok(rtCloudNoNode.detail.includes('n1'))
  assert.equal(rtCloudNoNode.canMigrate, false)
  assert.ok(rtCloudNoNode.migrationReason.includes('云沙箱'))
  const rtCloudNode = ui.m6RuntimeLocation(pCloud, { target: 'cloud-node', nodeId: 'n1', modeState: 'ready' }, [{ nodeId: 'n1', name: '内网节点A', status: 'online' }])
  assert.ok(rtCloudNode.detail.includes('内网节点A') && rtCloudNode.detail.includes('在线'))
  assert.ok(rtCloudNode.migrationReason.includes('阶段 B'))
  assert.equal(ui.m6RuntimeLocation(p, { modeState: 'offline' }, []).stateLabel, '离线')
  // 能力源只读归属
  const entries = [
    capEntry('cap-a'), capEntry('cap-b'), capEntry('cap-sbx', { compatibility: { local: 'requires-sandbox' }, requires: { runtime: ['cloud-sandbox'] } }),
  ]
  const legacyRows = ui.m6CapabilitySourceRows(entries, [], { legacy: true })
  assert.equal(legacyRows[0].assignmentLabel, '沿用 0.2.25 默认')
  const pA = profile('pA', { displayName: '个人助理', capabilities: [{ sourceId: 'cap-a', enabled: true }] })
  const pB = profile('pB', { displayName: '工作助理', capabilities: [{ sourceId: 'cap-a', enabled: false }, { sourceId: 'cap-b', enabled: true }] })
  const rows = ui.m6CapabilitySourceRows(entries, [pA, pB])
  const rowA = rows.find((r) => r.sourceId === 'cap-a')
  assert.ok(rowA.assignmentLabel.includes('个人助理') && rowA.assignmentLabel.includes('工作助理（停用）'))
  assert.equal(rowA.tone, 'ok')
  const rowB = rows.find((r) => r.sourceId === 'cap-b')
  assert.ok(rowB.assignmentLabel.includes('工作助理'))
  const rowSbx = rows.find((r) => r.sourceId === 'cap-sbx')
  assert.equal(rowSbx.assignmentLabel, '需云沙箱（本地不分配）')
  assert.equal(rowSbx.compatLabel, '需云沙箱')
  assert.equal(rowSbx.tone, 'warn')
  const rowsNone = ui.m6CapabilitySourceRows([capEntry('cap-z')], [profile('pZ')])
  assert.equal(rowsNone[0].assignmentLabel, '未分配')
})

// ── 7. 资源中心能力源视图 DOM 渲染（成功/空/错误）──────────────────────────
test('m6 R7[source-view]: 插件·技能能力源视图 DOM：只读归属徽标、空态说明、RPC 错误显因+重试', async () => {
  const ui = loadClient()
  const caps = { items: [capEntry('cap-a'), capEntry('cap-sbx', { name: 'shell 插件', compatibility: { local: 'requires-sandbox' }, requires: { runtime: ['cloud-sandbox'] } })] }
  const profiles = { profiles: [profile('p1', { displayName: '个人助理', capabilities: [{ sourceId: 'cap-a', enabled: true }] })] }
  const call = async (method) => {
    if (method === 'capability.list') return caps
    if (method === 'profile.list') return profiles
    return { ok: true }
  }
  const root = ui.m6CapabilitySourceView(call)
  await flush()
  assert.equal(root.getAttribute('data-a2a-m6-source'), '')
  const rows = root.querySelectorAll('[data-a2a-m6-source-row]')
  assert.equal(rows.length, 2)
  assert.equal(rows[0].getAttribute('data-a2a-m6-assign'), '已分配给 个人助理')
  assert.equal(rows[1].getAttribute('data-a2a-m6-assign'), '需云沙箱（本地不分配）')
  const texts = root.descendants().map((n) => n.textContent).join('|')
  assert.ok(texts.includes('个人助理') && texts.includes('shell 插件'))
  // 空态
  const emptyRoot = ui.m6CapabilitySourceView(async (m) => m === 'capability.list' ? { items: [] } : { profiles: [] })
  await flush()
  assert.ok(emptyRoot.querySelector('[data-a2a-m6-source-empty]'), '空态说明可见')
  // 错误态：显因 + 重试按钮，不伪装空
  const failCall = async () => { throw Object.assign(new Error('rpc down'), { code: 'CAPABILITY_SCAN_FAILED' }) }
  const errRoot = ui.m6CapabilitySourceView(failCall)
  await flush()
  const errBox = errRoot.querySelector('[data-a2a-m6-source-error]')
  assert.ok(errBox, '错误框出现')
  const errText = errRoot.descendants().map((n) => n.textContent).join('|')
  assert.ok(errText.includes('宿主能力扫描失败'))
  assert.equal(errRoot.querySelector('[data-a2a-m6-source-empty]'), null, '错误不当空态')
})

// ── 8. M0 收口：上线意图与运行端观测分离 / 阻塞原因 / 未支持态 ───────────────
test('m6 R8[observed]: 上线意图与运行端观测分开；unknown/deploy-failed/unsupported/closed 显因；最后观测与阻塞原因', () => {
  const ui = loadClient()
  const pHome = profile('p-home', { displayName: '个人助理', online: true, revision: 3 })
  const pWork = profile('p-work', { displayName: '工作助理', role: 'work', environmentId: 'env-work', online: true, runtime: { target: 'cloud-node', nodeId: 'n1' }, revision: 7 })
  const observations = [
    { profileId: 'p-home', onlineIntent: true, observedState: 'online', runtimeTarget: 'local', lastObservedAt: '2027-01-01T23:00:00Z', epoch: 2 },
    { profileId: 'p-work', onlineIntent: true, observedState: 'deploy-failed', runtimeTarget: 'cloud-node', nodeId: 'n1', lastObservedAt: '2027-01-01T22:59:00Z', blockingCode: 'deploy-failed', blockingMessage: '制品校验失败', epoch: 4 },
  ]
  const view = ui.m6BuildView({ profiles: [pHome, pWork], environments: ENV, capabilities: [], observations, viewProfileId: 'p-work' })
  assert.equal(view.identity.online, true, '上线意图仍在')
  assert.equal(view.identity.onlineIntent, true)
  assert.equal(view.identity.observedState, 'deploy-failed')
  assert.equal(view.identity.observedLabel, '部署失败')
  assert.equal(view.identity.observedTone, 'danger')
  assert.equal(view.identity.lastObservedAt, '2027-01-01T22:59:00Z')
  assert.equal(view.identity.blockingCode, 'deploy-failed')
  assert.equal(view.identity.blockingReason, '制品校验失败')
  assert.equal(view.switcher.find((s) => s.profileId === 'p-home').observedState, 'online')
  assert.equal(view.switcher.find((s) => s.profileId === 'p-home').observedTone, 'ok')
  assert.equal(view.switcher.find((s) => s.profileId === 'p-work').intentLabel, '上线意图：已开启')
  assert.equal(view.observationsUnsupported, false)
  // 状态未知：意图在线但观测 unknown → 状态色 warn，不拿意图冒充观测
  const vUnknown = ui.m6BuildView({ profiles: [pHome], environments: ENV, observations: [{ profileId: 'p-home', onlineIntent: true, observedState: 'unknown', runtimeTarget: 'local', blockingCode: 'node-offline' }] })
  assert.equal(vUnknown.identity.observedState, 'unknown')
  assert.ok(vUnknown.identity.observedLabel.includes('状态未知'))
  assert.equal(vUnknown.identity.statusTone, 'warn')
  assert.equal(vUnknown.identity.blockingReason, '云沙箱节点离线')
  // 所有观测枚举有中文标签
  for (const st of MIRROR.enums.profileObservationStates) {
    const label = ui.m6ObservedStateLabel(st)
    assert.ok(label && label !== st && /[\u4e00-\u9fff]/.test(label), '观测态中文标签：' + st)
    assert.ok(['muted', 'ok', 'warn', 'danger'].includes(ui.m6ObservedStateTone(st)))
  }
  for (const code of MIRROR.enums.profileBlockCodes) {
    const txt = ui.m6BlockReasonText(code)
    assert.ok(txt && txt !== code && /[\u4e00-\u9fff]/.test(txt), '阻塞原因中文标签：' + code)
  }
  assert.equal(ui.m6BlockReasonText('node-offline', '自定义说明'), '自定义说明', 'blockingMessage 优先')
  // 观测接口未支持：显式标记，不回退伪造
  const vUnsup = ui.m6BuildView({ profiles: [pHome], environments: ENV, observationsUnsupported: true })
  assert.equal(vUnsup.identity.observedState, null)
  assert.equal(vUnsup.observationsUnsupported, true)
  assert.ok(CLIENT_SRC.includes("data-a2a-m6-observed") && CLIENT_SRC.includes('功能未支持'))
})

// ── 9. 未支持列表：功能未支持而非空态；m6Rpc 不把 ok:false 当空数据 ───────────
test('m6 R9[unsupported]: NOT_SUPPORTED 显因为「功能未支持」；列表未支持不伪装空；rpc 层拒绝 ok:false', async () => {
  const ui = loadClient()
  await assert.rejects(
    () => ui.m6Rpc(async () => ({ ok: false, error: { code: 'NOT_SUPPORTED', message: '该功能在当前版本尚未支持', retryable: false, details: { method: 'node.list', experimental: true } } }), 'node.list', {}),
    (e) => e.code === 'NOT_SUPPORTED' && ui.m6IsUnsupportedError(e) === true,
  )
  // 正常空列表保持 ok:true
  const empty = await ui.m6Rpc(async () => ({ ok: true, items: [] }), 'node.list', {})
  assert.equal(JSON.stringify(empty), JSON.stringify({ ok: true, items: [] }))
  // 非未支持错误不误判
  assert.equal(ui.m6IsUnsupportedError({ code: 'NODE_OFFLINE' }), false)
  assert.equal(ui.m6IsUnsupportedError({ details: { experimental: true } }), false)
  assert.ok(ui.m6UnsupportedLabel('节点列表').includes('功能未支持'))
  assert.ok(ui.m6ErrText({ code: 'NOT_SUPPORTED' }).includes('尚未支持'))
  const view = ui.m6BuildView({ profiles: [profile('p1')], environments: ENV, nodeListUnsupported: true, syncStatus: 'unsupported' })
  assert.equal(view.nodeListUnsupported, true)
  assert.equal(view.syncStatus, 'unsupported')
  // 源码锚：节点/同步/观测未支持分支均出「功能未支持」，不落空态
  assert.ok(CLIENT_SRC.includes('data-a2a-m6-nodes-unsupported'))
  assert.ok(CLIENT_SRC.includes('data-a2a-m6-sync-unsupported'))
  assert.ok(CLIENT_SRC.includes('m6IsUnsupportedError(e)'))
  assert.ok(CLIENT_SRC.includes('NODE_LIST') && CLIENT_SRC.includes('节点列表'))
})

// ── 10. 写入操作：后端计划 + revision 核对 + 可见范围计划 ─────────────────────
test('m6 R10[plan-revision]: 分配走 capability.planAssign；在线/可见范围计划带 revision；应用前核对 revision；失败显因', () => {
  const ui = loadClient()
  // revision 核对
  assert.equal(JSON.stringify(ui.m6CheckRevision({ revision: 5 }, 5)), JSON.stringify({ ok: true, currentRevision: 5 }))
  assert.equal(JSON.stringify(ui.m6CheckRevision({ revision: 6 }, 5)), JSON.stringify({ ok: false, currentRevision: 6 }))
  assert.equal(ui.m6CheckRevision({ revision: 6 }, null).ok, true, '无预期版本时不阻塞')
  assert.equal(ui.m6CheckRevision(null, 5).ok, true)
  // 在线计划带 revision
  const p = profile('p1', { displayName: '个人助理', revision: 9 })
  const onPlan = ui.m6PlanOnlineToggle(p, true, { kind: 'local-lan' }, 9)
  assert.equal(onPlan.revision, 9)
  assert.equal(onPlan.ok, true)
  const offPlan = ui.m6PlanOnlineToggle(p, false, { kind: 'local-lan' }, 12)
  assert.equal(offPlan.revision, 12, '以后端新鲜版本为准')
  // 可见范围计划
  const vPlan = ui.m6PlanVisibility(p, 'lan-only')
  assert.equal(vPlan.ok, true)
  assert.equal(vPlan.action, 'visibility')
  assert.equal(vPlan.nextScope, 'lan-only')
  assert.equal(vPlan.revision, 9)
  assert.equal(vPlan.changes[0].kind, 'visibility')
  assert.ok(vPlan.changes[0].text.includes('仅绑定环境可见') && vPlan.changes[0].text.includes('当前局域网可见'))
  assert.ok(vPlan.warnings.some((w) => w.includes('局域网')))
  assert.equal(vPlan.confirmLabel, '确认更改可见范围')
  const same = ui.m6PlanVisibility(p, 'bound-environment')
  assert.equal(same.ok, false)
  assert.ok(same.blockers[0].includes('未变化'))
  const bad = ui.m6PlanVisibility(p, 'bogus')
  assert.equal(bad.ok, false)
  assert.ok(bad.blockers[0].includes('无效'))
  const paired = ui.m6PlanVisibility(p, 'paired-only')
  assert.ok(paired.warnings.some((w) => w.includes('已配对')))
  // 源码锚：分配计划调后端 planAssign；确认前取新鲜 profile 并核对 revision；可见范围走 setVisibility
  assert.ok(CLIENT_SRC.includes('M6_RPC.CAPABILITY_PLAN_ASSIGN'))
  assert.ok(CLIENT_SRC.includes('fetchFreshProfile'))
  assert.ok(CLIENT_SRC.includes('m6CheckRevision(fresh, pendingPlan.revision)'))
  assert.ok(CLIENT_SRC.includes('m6CheckRevision(fresh, pendingOnline.revision)'))
  assert.ok(CLIENT_SRC.includes('m6CheckRevision(fresh, pendingVisibility.revision)'))
  assert.ok(CLIENT_SRC.includes('M6_RPC.PROFILE_SET_VISIBILITY'))
  assert.ok(CLIENT_SRC.includes('data-a2a-m6-plan-revision'))
  assert.ok(CLIENT_SRC.includes('data-a2a-m6-visibility-set'))
  assert.ok(CLIENT_SRC.includes('data-a2a-m6-online-revision'))
})

// ── 11. 联系人/对话所属对外身份：有字段标明、缺字段回退不伪造 ───────────────
test('m6 R11[contact-owner]: 联系人/对话按后端字段标明所属身份；缺字段回退现状不伪造；可选择身份清单', () => {
  const ui = loadClient()
  const profiles = [profile('p-home', { displayName: '个人助理', role: 'personal' }), profile('p-work', { displayName: '工作助理', role: 'work', environmentId: 'env-work' })]
  const own = ui.m6ContactOwner({ deviceId: 'd1', ownerProfileId: 'p-work' }, profiles)
  assert.equal(own.known, true)
  assert.equal(own.profileId, 'p-work')
  assert.equal(own.label, '本地·工作 · 工作助理')
  const viaThread = ui.m6ContactOwner({ profileId: 'p-home' }, profiles)
  assert.equal(viaThread.known, true)
  assert.equal(viaThread.label, '本地·个人 · 个人助理')
  // 有身份 id 但 profile 列表无匹配：不伪造名字
  const unknown = ui.m6ContactOwner({ ownerProfileId: 'p-ghost-123456' }, profiles)
  assert.equal(unknown.known, false)
  assert.equal(unknown.displayName, '')
  assert.ok(unknown.label.includes('p-ghost'))
  // 缺字段：回退现状，不显示归属
  const legacy = ui.m6ContactOwner({ deviceId: 'd2' }, profiles)
  assert.equal(JSON.stringify(legacy), JSON.stringify({ known: false, profileId: null, tag: '', displayName: '', label: '' }))
  assert.equal(JSON.stringify(ui.m6ContactOwner(null, profiles)), JSON.stringify({ known: false, profileId: null, tag: '', displayName: '', label: '' }))
  // 身份清单（供选择）
  const choices = ui.m6SelectableIdentities(profiles)
  assert.equal(choices.length, 2)
  assert.equal(choices[1].profileId, 'p-work')
  assert.ok(choices[1].label.includes('工作助理'))
  assert.equal(ui.m6SelectableIdentities(null).length, 0)
  // 源码锚：联系人树/联系人面板标明归属（仅当字段存在）
  assert.ok(CLIENT_SRC.includes('data-a2a-m6-contact-owner'))
  assert.ok(CLIENT_SRC.includes('data-a2a-m6-conversation-owner'))
  assert.ok(CLIENT_SRC.includes('m6ContactOwner('))
})
