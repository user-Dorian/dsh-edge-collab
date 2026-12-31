// 隔离实拍：lettersForPeer / queueList 修后返回样本（2026-12-31 真机批报告附件）
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register } from 'node:module'
const isoHome = mkdtempSync(join(tmpdir(), 'r35-rpc-sample-'))
delete process.env.DSH_HOME
process.env.USERPROFILE = isoHome
process.env.HOME = isoHome
register('./hooks-stub.mjs', new URL('../r35-identity-gate.test.mjs', import.meta.url).href)
const { A2AEdgeCollabPlugin, A2AContactsService } = await import('../../lib/index.js')
const home = isoHome
const PEER = 'dev-001359c8e6b1477a9eb6efc5'
mkdirSync(join(home, '.dsh', 'a2a-data', 'outbox'), { recursive: true })
mkdirSync(join(home, '.dsh', 'a2a-data', 'sent'), { recursive: true })
mkdirSync(join(home, '.dsh', 'a2a-data', 'inbox', '.processed'), { recursive: true })
mkdirSync(join(home, '.dsh'), { recursive: true })
writeFileSync(join(home, '.dsh', 'a2a-contacts.json'), JSON.stringify({ schemaVer: 2, contacts: { [PEER]: { deviceId: PEER, displayName: '对外智能体-B', collabSessionId: 'session-win', createdAt: 'x', updatedAt: 'x' } } }))
writeFileSync(join(home, '.dsh', 'a2a-data', 'outbox', 'env-q1.json'), JSON.stringify({ id: 'env-q1abc123', toDeviceId: PEER, from: '本机-A', to: '对外智能体-B', subject: '闸实测-你好', body: '闸实测-你好', ts: '2026-12-31T05:12:00.000Z', threadId: 't-cw-new1' }))
writeFileSync(join(home, '.dsh', 'a2a-data', 'sent', 'env-s1.json'), JSON.stringify({ id: 'env-s1abc123', toDeviceId: PEER, from: '本机-A', to: '对外智能体-B', subject: '上午的任务', body: '任务正文', ts: '2026-12-31T03:00:00.000Z', threadId: 't1', delivered: true }))
writeFileSync(join(home, '.dsh', 'a2a-data', 'direct-send-failures.json'), JSON.stringify({ schemaVer: 1, items: [{ at: '2026-12-31T05:10:00.000Z', sessionId: 'session-win', peerDeviceId: PEER, peerName: '对外智能体-B', subject: '（联系窗来信，对端绑定缺失）', threadId: '', reason: 'no_peer' }] }))
const plugin = new A2AEdgeCollabPlugin({ inject: () => {}, on: () => () => {} }, { edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', logLevel: 'debug' })
const svc = new A2AContactsService({ inject: () => {} }, { edgeServices: false, selfName: 'A', workspaceRoot: join(home, 'ws'), approvalGate: 'off', logLevel: 'debug' }, plugin)
const letters = await plugin.lettersForPeer(PEER)
const queue = await svc.queueList()
console.log('=== lettersForPeer(dev-001359c8e6b1477a9eb6efc5) ===')
console.log(JSON.stringify(letters, null, 2))
console.log('=== queueList().items（直达失败行聚合）===')
console.log(JSON.stringify(queue.items.filter((it) => it.directFailed), null, 2))
