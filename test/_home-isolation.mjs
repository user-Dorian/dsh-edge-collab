// 共享测试隔离：所有默认 HOME 用例统一走这里。
//   外部若已设 DSH_HOME（例如真实 ~/.dsh 或 trap 目录），只改 USERPROFILE 的
//   旧测试仍会读写外部 DSH_HOME → 污染真实目录。installHomeIsolation() 在每个
//   用例前保存并清空 DSH_HOME、把 USERPROFILE/HOME 指向独立临时 home；用例后
//   恢复原环境并清理临时目录。
// 注意：Node --test 无 jest 全局 beforeEach，需各测试文件显式调用；调用点放在
// 文件自有 beforeEach/afterEach 之后（Node 钩子按注册顺序 FIFO 执行，保证
// 文件 afterEach 先恢复自己的 ORIG，再由本 helper 恢复真实环境）。
import { beforeEach, afterEach } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let installed = false
let saved = null
let isoHome = null

function snapshot(key) {
  return {
    present: Object.prototype.hasOwnProperty.call(process.env, key),
    value: process.env[key],
  }
}

function restore(key, snap) {
  if (!snap) return
  if (snap.present) process.env[key] = snap.value
  else delete process.env[key]
}

/** 安装隔离钩子（幂等；每个测试文件调用一次）。 */
export function installHomeIsolation(prefix = 'a2a-iso-') {
  if (installed) return
  installed = true
  beforeEach(() => {
    saved = {
      USERPROFILE: snapshot('USERPROFILE'),
      HOME: snapshot('HOME'),
      DSH_HOME: snapshot('DSH_HOME'),
    }
    delete process.env.DSH_HOME
    isoHome = mkdtempSync(join(tmpdir(), prefix))
    process.env.USERPROFILE = isoHome
    process.env.HOME = isoHome
  })
  afterEach(() => {
    const s = saved
    const h = isoHome
    saved = null
    isoHome = null
    restore('DSH_HOME', s?.DSH_HOME)
    restore('HOME', s?.HOME)
    restore('USERPROFILE', s?.USERPROFILE)
    if (h) {
      try { rmSync(h, { recursive: true, force: true }) } catch { /* win handles */ }
    }
  })
}
