// 0.2.13 出站直连：LAN 数据面（信封/文件）不得走全局 fetch（宿主系统代理会
// 把 192.168.x 请求交给代理返回 502——真机对端 card diagnostics 实证
// peer_send_failed reason 'peer 502: '，本机 dataplane 零入站）。改用 node:http
// 直连对端 IP:pairPort；本测试把 globalThis.fetch 替换成必抛函数证明零依赖。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { createDataplane } from '../lib/dataplane.mjs'

function sink() {
  const rows = []
  return { rows, event: (level, code, fields = {}) => rows.push({ level, code, ...fields }) }
}

test('DIRECT-HTTP-BYPASS: postToPeer/getPairFile 走 node:http 直连，globalThis.fetch 被下毒也不受影响', async () => {
  const filesRoot = mkdtempSync(join(tmpdir(), 'a2a-direct-'))
  const logA = sink()
  const logB = sink()
  const A = createDataplane({ pairPort: 0, host: '127.0.0.1', filesRoot }, null, {
    log: logA, agentCard: () => null,
    resolveCredential: () => ({ 'cred-x': 'peer-1' }),
    handleMessageIn: async ({ message }) => ({ ok: true, messageId: message?.messageId }),
  })
  const port = await A.start()
  assert.ok(port > 0, '本地数据面起监听')
  const origFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = () => { fetchCalls += 1; throw new Error('global fetch must not be used for LAN peer traffic') }
  try {
    const B = createDataplane({ pairPort: 0, host: '127.0.0.1' }, null, {
      log: logB, agentCard: () => null,
      peerRoute: (id) => (id === 'peer-1' ? { ip: '127.0.0.1', port } : null),
    })
    const msg = { messageId: 'm-direct-1', role: 'agent', parts: [{ type: 'text', text: 'hi' }] }
    const r = await B.postToPeer('peer-1', '/a2a/message', msg, { credential: 'cred-x' })
    assert.equal(r.ok, true, 'POST 直连成功')
    assert.equal(r.status, 200)
    assert.equal(fetchCalls, 0, '零 global fetch 调用')
    assert.ok(logA.rows.some((e) => e.code === 'http_request' && e.method === 'POST' && e.path === '/a2a/message' && e.status === 200), '对端收到 POST 并记 http_request')
    // 文件上传/下载直连
    const src = join(filesRoot, 'src.bin')
    const payload = Buffer.from('direct-file-payload')
    writeFileSync(src, payload)
    const up = await B.sendFile('peer-1', src, 'cred-x')
    assert.equal(up.ok, true, '文件上传直连成功')
    assert.ok(up.sha8, 'sha8 返回')
    const down = await B.getPairFile('peer-1', up.sha8, 'cred-x')
    assert.equal(down.ok, true, '文件下载直连成功')
    assert.deepEqual(down.buf, payload, '下载内容一致')
    assert.equal(down.sha, createHash('sha256').update(payload).digest('hex'))
    assert.equal(fetchCalls, 0, '文件链路同样零 global fetch')
  } finally {
    globalThis.fetch = origFetch
    await A.stop()
    try { rmSync(filesRoot, { recursive: true, force: true }) } catch { /* win handle */ }
  }
})

test('DIRECT-HTTP-ERROR-MAP: 非 2xx 原样映射（502 可重试），网络错误可重试', async () => {
  const proxyish = createServer((req, res) => { res.writeHead(502); res.end('') })
  await new Promise((r) => proxyish.listen(0, '127.0.0.1', r))
  const port502 = proxyish.address().port
  const log = sink()
  const B = createDataplane({ pairPort: 0, host: '127.0.0.1' }, null, {
    log, agentCard: () => null,
    peerRoute: (id) => (id === 'peer-502' ? { ip: '127.0.0.1', port: port502 } : id === 'peer-dead' ? { ip: '127.0.0.1', port: 1 } : null),
  })
  try {
    const r = await B.postToPeer('peer-502', '/a2a/message', { messageId: 'm1' })
    assert.equal(r.ok, false)
    assert.equal(r.status, 502)
    assert.equal(r.retryable, true)
    assert.ok(String(r.reason).startsWith('peer 502:'), 'reason 格式保持 peer <status>: <body>')
    const dead = await B.postToPeer('peer-dead', '/a2a/message', { messageId: 'm2' }, { timeoutMs: 1500 })
    assert.equal(dead.ok, false)
    assert.equal(dead.retryable, true)
    assert.ok(log.rows.some((e) => e.code === 'peer_send_failed' && e.httpStatus === 502), '结构化失败日志保持')
  } finally {
    await new Promise((r) => proxyish.close(r))
  }
})
