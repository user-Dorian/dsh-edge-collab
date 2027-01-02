import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProfileStore } from '../lib/modules/m2-agent-profile.mjs'
import { ActivationManager } from '../lib/modules/m2-activation.mjs'

function setup(t) {
  const rootDir = mkdtempSync(join(tmpdir(), 'm2-local-heartbeat-'))
  let clock = Date.parse('2027-01-02T00:00:00Z')
  const now = () => clock
  const store = new ProfileStore({ rootDir, now })
  store.init()
  store.upsertEnvironment({ environmentId: 'env-local', name: 'Local', kind: 'community' })
  store.create({ id: 'personal', displayName: 'Personal', environmentId: 'env-local', workspaceRoot: '/ws/personal' })
  const managers = []
  const create = (extra = {}) => {
    const manager = new ActivationManager({ store, now, autoRenewLocalLeases: true, isNodeOnline: () => true, ...extra })
    managers.push(manager)
    return manager
  }
  t.after(() => { for (const m of managers) m.stopLocalHeartbeat(); rmSync(rootDir, { recursive: true, force: true }) })
  return { store, create, tick: (ms) => { clock += ms } }
}

test('local heartbeat preserves its own lease beyond the original TTL without changing epoch', (t) => {
  const { create, tick } = setup(t)
  const m = create()
  const first = m.setOnline('personal', true)
  assert.equal(first.ok, true)
  assert.match(first.state.runtimeId, /^local-/)
  for (let i = 0; i < 6; i++) {
    tick(30_000)
    assert.equal(m.renewOwnedLocalLeases()[0]?.ok, true)
  }
  const status = m.serviceStatus('personal')
  assert.equal(status.serving, true)
  assert.equal(status.state.epoch, first.state.epoch)
  m.setOnline('personal', false)
  assert.deepEqual(m.renewOwnedLocalLeases(), [])
})

test('a new manager never adopts a persisted owner, and a stale owner cannot renew replacement epochs', (t) => {
  const { create } = setup(t)
  const first = create()
  first.setOnline('personal', true)
  const second = create()
  assert.notEqual(first.localRuntimeId, second.localRuntimeId)
  assert.deepEqual(second.renewOwnedLocalLeases(), [])
  assert.equal(second.setOnline('personal', true).error.code, 'LEASE_CONFLICT')
  second.setOnline('personal', false)
  const replacement = second.setOnline('personal', true)
  assert.equal(replacement.ok, true)
  assert.equal(first.renewOwnedLocalLeases()[0].ok, false)
  assert.equal(second.serviceStatus('personal').state.runtimeId, second.localRuntimeId)
  assert.equal(second.renewOwnedLocalLeases()[0].ok, true)
})

test('expiry and revocation halt local renewal; cloud leases are never included', (t) => {
  const { store, create, tick } = setup(t)
  const m = create()
  m.setOnline('personal', true)
  tick(90_001)
  assert.equal(m.renewOwnedLocalLeases()[0].ok, false)
  assert.equal(m.serviceStatus('personal').serving, false)
  m.setOnline('personal', true)
  m.setTrustChecker(() => 'revoked')
  assert.equal(m.renewOwnedLocalLeases()[0].ok, false)
  assert.deepEqual(m.renewOwnedLocalLeases(), [])
  store.create({ id: 'remote', displayName: 'Remote', environmentId: 'env-local', workspaceRoot: '/ws/remote', runtime: { target: 'cloud-node', nodeId: 'node-1' } })
  m.setTrustChecker(() => null)
  assert.equal(m.setOnline('remote', true).ok, true)
  assert.deepEqual(m.renewOwnedLocalLeases(), [])
})

test('graceful stop releases only its own lease while preserving online intent for restart', (t) => {
  const { create, store } = setup(t)
  const first = create()
  const original = first.setOnline('personal', true)
  first.stopLocalHeartbeat({ release: true })
  assert.equal(store.get('personal').profile.online, true)
  assert.equal(first.isProfileActive('personal'), false)
  const next = create()
  const restored = next.restoreLocalOnlineIntents()
  assert.equal(restored.ok, true)
  assert.deepEqual(restored.restored, ['personal'])
  assert.ok(next.serviceStatus('personal').state.epoch > original.state.epoch)
  // Stopping the old process again must not clear the replacement owner.
  first.stopLocalHeartbeat({ release: true })
  assert.equal(next.serviceStatus('personal').state.runtimeId, next.localRuntimeId)
})

test('startup conflict retries only after original owner expiry, then does not resurrect an expired running lease', (t) => {
  const { create, tick } = setup(t)
  const previous = create()
  const original = previous.setOnline('personal', true)
  previous.stopLocalHeartbeat()
  const current = create()
  assert.equal(current.restoreLocalOnlineIntents().failed[0].error.code, 'LEASE_CONFLICT')
  assert.deepEqual(current.retryPendingLocalRestores(), [])
  assert.equal(current.serviceStatus('personal').state.runtimeId, previous.localRuntimeId)
  tick(90_001)
  assert.equal(current.retryPendingLocalRestores()[0].ok, true)
  assert.equal(current.serviceStatus('personal').state.runtimeId, current.localRuntimeId)
  assert.ok(current.serviceStatus('personal').state.epoch > original.state.epoch)
  tick(90_001)
  assert.equal(current.renewOwnedLocalLeases()[0].ok, false)
  assert.deepEqual(current.retryPendingLocalRestores(), [])
  assert.equal(current.serviceStatus('personal').serving, false)
})

for (const reason of ['offline', 'revoked', 'environment-mismatch']) {
  test(`startup pending restore is cancelled by ${reason}`, (t) => {
    const { create, tick } = setup(t)
    const previous = create()
    previous.setOnline('personal', true)
    previous.stopLocalHeartbeat()
    const current = create()
    current.restoreLocalOnlineIntents()
    if (reason === 'offline') current.setOnline('personal', false)
    if (reason === 'revoked') current.setTrustChecker(() => 'revoked')
    if (reason === 'environment-mismatch') current.setEnvironmentProvider(() => 'env-other')
    current.retryPendingLocalRestores()
    assert.equal(current._pendingLocalRestores.size, 0)
    tick(90_001)
    assert.deepEqual(current.retryPendingLocalRestores(), [])
    assert.equal(current.serviceStatus('personal').serving, false)
  })
}

test('startup pending restore never follows a replacement owner epoch', (t) => {
  const { create, tick } = setup(t)
  const previous = create()
  previous.setOnline('personal', true)
  previous.stopLocalHeartbeat()
  const waiting = create()
  waiting.restoreLocalOnlineIntents()
  const replacement = create()
  replacement.setOnline('personal', false)
  replacement.setOnline('personal', true)
  waiting.retryPendingLocalRestores()
  assert.equal(waiting._pendingLocalRestores.size, 0)
  assert.equal(replacement.serviceStatus('personal').state.runtimeId, replacement.localRuntimeId)
  tick(90_001)
  assert.deepEqual(waiting.retryPendingLocalRestores(), [])
})

