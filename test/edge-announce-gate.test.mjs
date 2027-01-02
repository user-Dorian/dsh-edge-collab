// 阶段 A 收尾：edge-services announceGate（单端口多身份静默）。
// gate=false → announce 载荷静默（displayName/pairPort/caps 清零，deviceId/fp 保留）；
// gate 缺省/true → 正常载荷；设备密钥面 pairing.identity 不受 gate 影响。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createEdgeServices } from '../lib/edge-services.mjs'

function mkEdge(io) {
  return createEdgeServices({ p3: { pairPort: 0 } }, {
    home: '/tmp',
    selfDeviceId: () => 'dev-self000',
    displayName: () => 'Atlas',
    ...io,
  })
}

test('EDGE-ANNOUNCE-GATE: false → 静默载荷；缺省 → 正常；设备密钥面不受影响', () => {
  let gate = true
  const e = mkEdge({ announceGate: () => gate })
  const open = e._announceIdentity()
  assert.equal(open.displayName, 'Atlas')
  assert.equal(open.deviceId, 'dev-self000')
  assert.ok(open.fp)
  assert.equal(typeof open.pairPort, 'number')

  gate = false
  const gated = e._announceIdentity()
  assert.equal(gated.displayName, '')
  assert.equal(gated.pairPort, 0)
  assert.deepEqual(gated.caps, [])
  assert.equal(gated.deviceId, 'dev-self000')
  assert.equal(gated.fp, open.fp, 'fp（设备密钥面）不随 gate 变化')

  gate = true
  assert.equal(e._announceIdentity().displayName, 'Atlas')

  // 缺省 gate（未提供 announceGate）→ 恒广播
  const e2 = mkEdge({})
  assert.equal(e2._announceIdentity().displayName, 'Atlas')
})
