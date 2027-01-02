import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { installHomeIsolation } from './_home-isolation.mjs'

register('./hooks-stub.mjs', import.meta.url)
installHomeIsolation()
const { A2AEdgeCollabPlugin, recordThread, EDGE_PRESET_ID } = await import('../lib/index.js')
const PEER = 'dev-bbbbbbbbbbbbbbbbbbbbbbbb'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'a2a-session-owner-'))
  const plugin = new A2AEdgeCollabPlugin({ inject() {} }, { edgeServices: false, selfName: 'A', dataDir: root, workspaceRoot: join(root, 'ws') })
  plugin._waitPresetReady = async () => {} // Host preset registration is outside this routing test.
  const rows = []
  let created = 0
  plugin.sessionController = {
    list: async () => ({ items: rows }),
    create: async () => {
      const sessionId = 'session-owner-' + (++created)
      rows.push({ sessionId, agentPreset: EDGE_PRESET_ID })
      return { sessionId }
    },
    rename: async () => ({}),
  }
  const ledger = () => JSON.parse(readFileSync(plugin._paths.threadsFile, 'utf8'))
  const seed = (key, pid, sid = null) => {
    recordThread(key, sid, 'self', null, key, { peerDeviceId: PEER }, plugin._paths)
    if (pid !== 'edge-primary') {
      const l = ledger()
      l.threads[key].profileId = pid
      writeFileSync(plugin._paths.threadsFile, JSON.stringify(l))
    }
  }
  const core = (key, pid) => plugin._ensureThreadSessionCore(key, { peerDeviceId: PEER, peerName: 'B', profileId: pid })
  return { plugin, root, rows, ledger, seed, core, created: () => created,
    cleanup: async () => { await plugin.stop(); rmSync(root, { recursive: true, force: true }) } }
}

test('profile session routing: same peer uses separate default/work sessions and work cannot overwrite default contact session', async () => {
  const f = fixture()
  try {
    f.seed('default-1', 'edge-primary')
    const primary = await f.core('default-1', 'edge-primary')
    f.seed('work-1', 'work')
    const work = await f.core('work-1', 'work')
    assert.notEqual(work, primary, 'work must not adopt the peer-only default aggregation')
    assert.equal(f.ledger().threads['work-1'].profileId, 'work')
    const contacts = JSON.parse(readFileSync(f.plugin._paths.contactsFile, 'utf8')).contacts
    assert.equal(contacts[PEER].collabSessionId, primary, 'work creation must preserve default navigation/session mapping')
    assert.equal(await f.core('work-1', 'work'), work, 'work reuses its own bound thread session')
    f.seed('default-2', 'edge-primary')
    assert.equal(await f.core('default-2', 'edge-primary'), primary, 'default aggregation remains compatible')
    assert.equal(f.created(), 2)
  } finally { await f.cleanup() }
})

test('profile session routing repairs a historic shared binding without reusing or deleting another profile session', async () => {
  const f = fixture()
  try {
    f.rows.push({ sessionId: 'session-historic-shared', agentPreset: EDGE_PRESET_ID })
    f.seed('default-old', 'edge-primary', 'session-historic-shared')
    f.seed('work-old', 'work', 'session-historic-shared')
    const replacement = await f.core('work-old', 'work')
    assert.notEqual(replacement, 'session-historic-shared')
    assert.equal(f.ledger().threads['work-old'].sessionId, replacement)
    assert.equal(f.ledger().threads['default-old'].sessionId, 'session-historic-shared')
    assert.ok(f.rows.some((r) => r.sessionId === 'session-historic-shared'), 'historic owner session remains available')
  } finally { await f.cleanup() }
})

test('profile session routing refuses a bound session whose binding owner differs even without a second thread row', async () => {
  const f = fixture()
  try {
    f.rows.push({ sessionId: 'session-other-owner', agentPreset: EDGE_PRESET_ID })
    f.seed('work-bound', 'work', 'session-other-owner')
    f.plugin._agentModules = { bindings: { get: (sid) => sid === 'session-other-owner' ? { profileId: 'edge-primary' } : null } }
    assert.notEqual(await f.core('work-bound', 'work'), 'session-other-owner')
    assert.equal(f.created(), 1)
  } finally { await f.cleanup() }
})

test('default aggregation must not reselect an alien shared session through contacts or majority repair', async () => {
  const f = fixture()
  try {
    f.rows.push({ sessionId: 'session-aliased', agentPreset: EDGE_PRESET_ID })
    f.seed('work-alias', 'work', 'session-aliased')
    f.seed('default-alias', 'edge-primary', 'session-aliased')
    writeFileSync(f.plugin._paths.contactsFile, JSON.stringify({ schemaVer: 2, contacts: {
      [PEER]: { deviceId: PEER, displayName: 'B', collabSessionId: 'session-aliased' },
    } }))
    const sid = await f.core('default-alias', 'edge-primary')
    assert.notEqual(sid, 'session-aliased', 'default must not bypass owner check by selecting the same session from contacts')
    assert.equal(f.ledger().threads['work-alias'].sessionId, 'session-aliased')
  } finally { await f.cleanup() }
})

