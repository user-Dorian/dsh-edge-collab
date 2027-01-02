import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEdgeServices } from '../lib/edge-services.mjs'

test('profile wire routing preserves sender and recipient namespaces independently; legacy fields remain absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-profile-wire-'))
  const received = []
  const edge = createEdgeServices({ selfName: 'B', dataDir: dir, p3: {} }, {
    selfDeviceId: () => 'dev-bbbbbbbbbbbbbbbbbbbbbbbb', envelopeDirs: () => [],
    writeInboundEnvelope: (env) => received.push(env),
  })
  try {
    const message = edge.a2aMessageFromEnvelope({ id: 'wire-1', threadId: 'thread-1', body: 'hello', profileId: 'work', targetProfileId: 'personal' })
    assert.equal(message.metadata.a2a.senderProfileId, 'work')
    assert.equal(message.metadata.a2a.targetProfileId, 'personal')
    edge.handleEnvelopeIn('dev-aaaaaaaaaaaaaaaaaaaaaaaa', message)
    assert.equal(received[0].profileId, 'work', 'legacy envelope profileId continues to mean sender')
    assert.equal(received[0].senderProfileId, 'work')
    assert.equal(received[0].targetProfileId, 'personal')
    assert.equal(received[0].fromDeviceId, 'dev-aaaaaaaaaaaaaaaaaaaaaaaa', 'authenticated transport identity remains authoritative')
    const legacy = edge.a2aMessageFromEnvelope({ id: 'wire-2', body: 'old peer' })
    assert.equal('senderProfileId' in legacy.metadata.a2a, false)
    assert.equal('targetProfileId' in legacy.metadata.a2a, false)
    edge.handleEnvelopeIn('dev-aaaaaaaaaaaaaaaaaaaaaaaa', legacy)
    assert.equal('profileId' in received[1], false)
    assert.equal('targetProfileId' in received[1], false)
    assert.throws(() => edge.handleEnvelopeIn('dev-aaaaaaaaaaaaaaaaaaaaaaaa', {
      ...legacy, messageId: 'wire-bad', metadata: { a2a: { targetProfileId: '../work' } },
    }), /invalid targetProfileId/)
    assert.equal(received.length, 2, 'malformed explicit target never reaches default inbox')
  } finally { edge.stop(); rmSync(dir, { recursive: true, force: true }) }
})

