// 阶段 A 收尾缺口修复（task-queue 1.3→1.4 合并线）：
// threadSend 直达链路按 profile 路由——显式 profileId 参数 → 信封署名/归属 +
// 线程行首写钉住；未携带时沿线程行归属，再退默认 profile（0.2.25 兼容）。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register } from 'node:module'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)
register('./zod-hooks.mjs', import.meta.url)

const { A2AEdgeCollabPlugin, A2AContactsService } = await import('../lib/index.js')

let ORIG_USERPROFILE = null
const HOMES = []
beforeEach(() => { ORIG_USERPROFILE = process.env.USERPROFILE; delete process.env.A2A_PROFILE_RUNTIME })
afterEach(() => {
  process.env.USERPROFILE = ORIG_USERPROFILE
  delete process.env.A2A_PROFILE_RUNTIME
  for (const h of HOMES.splice(0)) { try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ } }
})
installHomeIsolation()

function makeHome(prefix = 'a2a-tsr-') {
  const home = mkdtempSync(join(tmpdir(), prefix))
  HOMES.push(home)
  process.env.USERPROFILE = home
  mkdirSync(join(home, '.dsh'), { recursive: true })
  return home
}

function makePlugin(home) {
  const ctx = { get: () => undefined, inject: () => { }, on: () => () => { } }
  const plugin = new A2AEdgeCollabPlugin(ctx, { edgeServices: false, selfName: 'A', displayName: '对外智能体-A', logLevel: 'debug' })
  plugin.edgeSessionId = 'sess-edge'
  plugin.sessionController = { inspect: async () => ({ events: [] }) }
  const svc = new A2AContactsService({ inject: () => { } }, plugin.cfg, plugin)
  return { plugin, svc }
}

const PEER = 'dev-001359c8e6b1477a9eb6efc5'
const WORK_NAME = '企业·工作'

async function ensureWorkProfile(plugin) {
  const mods = await plugin._ensureAgentModules()
  const got = mods.store.get('work')
  if (!got?.ok) {
    const base = mods.store.get('edge-primary')
    assert.ok(base?.ok, 'default profile readable')
    const draft = { ...base.profile, id: 'work', displayName: WORK_NAME, identityLabel: '企业·工作', online: false, autoOnlineOnEnvironmentEnter: false }
    delete draft.revision
    const cr = mods.store.create(draft)
    assert.ok(cr?.ok, 'work profile create ok: ' + JSON.stringify(cr?.error ?? cr)?.slice(0, 200))
  }
  return mods
}

const readThreadRow = (plugin, key) => {
  const f = plugin._paths.threadsFile
  if (!existsSync(f)) return null
  const raw = JSON.parse(readFileSync(f, 'utf8'))
  return raw?.threads?.[key] ?? null
}
const lastEnvelope = (plugin, bodyIncludes = null) => {
  const dir = plugin._paths.outboxDir
  if (!existsSync(dir)) return null
  const files = readdirSync(dir).sort()
  for (const f of files.reverse()) {
    try {
      const env = JSON.parse(readFileSync(join(dir, f), 'utf8'))
      if (!bodyIncludes || String(env.body ?? '').includes(bodyIncludes)) return env
    } catch { /* partial write */ }
  }
  return null
}

test('TSR1: threadSend 显式 profileId=work（严格模式）→ 信封署名/归属 work + 线程行钉住', async () => {
  makeHome()
  process.env.A2A_PROFILE_RUNTIME = '1'
  const { plugin, svc } = makePlugin()
  await ensureWorkProfile(plugin)
  const r = await svc.threadSend(PEER, '', 'E2E-work: 请回一句。', null, 'work')
  assert.ok(r?.ok, 'send ok')
  const env = lastEnvelope(plugin, 'E2E-work')
  assert.equal(env.profileId, 'work', '信封 profileId=work')
  assert.equal(env.from, WORK_NAME, '署名=work displayName（misrouted 修复点）')
  const rowKey = env.threadId || r.threadId || r.id
  const row = readThreadRow(plugin, rowKey)
  assert.equal(row?.profileId, 'work', '线程行首写钉住 profileId=work')
})

test('TSR2: 同线程后续发信不带参数 → 沿线程行归属 work（路由粘性）', async () => {
  makeHome()
  process.env.A2A_PROFILE_RUNTIME = '1'
  const { plugin, svc } = makePlugin()
  await ensureWorkProfile(plugin)
  const first = await svc.threadSend(PEER, '', '首信', null, 'work')
  const key = first?.threadId || first?.id
  await svc.threadSend(PEER, key, '追问（无显式 profileId）', null)
  const env = lastEnvelope(plugin, '追问')
  assert.equal(env.profileId, 'work', '无参数时沿线程行 profileId=work')
  assert.equal(env.from, WORK_NAME, '署名沿线程归属=work displayName')
  assert.equal(env.threadId, key, '同线程')
})

test('TSR3: 默认（无参数 + 非严格）→ 0.2.25 兼容：信封 profileId=edge-primary、署名 legacy 名', async () => {
  makeHome()
  const { plugin, svc } = makePlugin()
  const r = await svc.threadSend(PEER, '', '直发（默认单身份）', null)
  const env = lastEnvelope(plugin, '默认单身份')
  assert.equal(env.profileId, 'edge-primary', '默认归属 edge-primary')
  assert.equal(env.from, '对外智能体-A', '署名=cfg displayName（legacy）')
  assert.ok(r?.ok)
})

test('TSR4: 严格模式无参数 + 线程行无归属 → 仍按默认 profile（不臆造）', async () => {
  makeHome()
  process.env.A2A_PROFILE_RUNTIME = '1'
  const { plugin, svc } = makePlugin()
  const r = await svc.threadSend(PEER, '', '严格模式默认线', null)
  const env = lastEnvelope(plugin, '严格模式默认线')
  assert.equal(env.profileId, 'edge-primary', '缺省=edge-primary')
  assert.equal(env.from, '对外智能体-A', 'DEFAULT 不做 profile 署名替换（legacy）')
  assert.ok(r?.ok)
})
