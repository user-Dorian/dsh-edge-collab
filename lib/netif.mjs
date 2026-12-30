// ── LAN 网卡选择（findings-p3-precheck §Q3 实测硬约束 + r19 真机 TUN 误选修复）
// Windows 组播路由按「加入 membership 的接口」逐接口投递：发送端
// setMulticastInterface 与接收端 addMembership 必须钉**同一**物理网卡，否则
// 双实例互相看不见（实测教训：钉 WLAN 发的包只有钉 WLAN 收的 socket 收到）。
//
// r19 真机缺陷（2026-12-30，C:/Users/20664/.dsh-bare-r18-a/a2a.log:7602 在案）：
// Clash/Mihomo TUN 虚拟网卡（198.18.0.1）排在 os.networkInterfaces() 枚举首位，
// 旧实现「第一个非内部 IPv4」直接命中它 → 组播发进 TUN、agent-card announced
// URL=http://198.18.0.1:63552 对端不可达。修复分三层：
//   ① 按名称排除虚拟/TUN 网卡（tun/tap/wintun/mihomo/clash/utun/loopback/
//      vEthernet/Hyper-V/WSL/vmware/virtualbox/docker/tailscale…大小写不敏感）；
//   ② 按地址排除 127.*、169.254.*（链路本地）、198.18.0.0/15（RFC 2544 基准
//      测试段 = Clash TUN 缺省网段）；
//   ③ 排除后按名称评分：eth/wlan/wi-fi/以太网 物理网卡优先（node:os 无默认
//      路由 API，评分是次优近似）；平分保持枚举顺序（sort 稳定）。
// 全部候选被排除时**回退旧行为**（第一个非内部 IPv4，仅排除 127/169.254/
// 198.18/内部）并以 fallback:true 返回——调用方（discovery.mjs）据此打 warn
// `discovery_iface_only_virtual`（列出候选与排除原因，不静默）。返回值携带
// excluded/candidates 全量清单，discovery_iface_bind 事件原样记录排除结果。

import { networkInterfaces as osNetworkInterfaces } from 'node:os'

// 名称排除表（r19 扩展：TUN/代理虚拟网卡全覆盖；大小写不敏感）
const VIRTUAL_IFACE_RE = /(wintun|utun|tun[0-9]|tunnel|\btun\b|\btap\b|tap[0-9]|isatap|teredo|mihomo|clash|singbox|sing-box|vEthernet|WSL|Hyper-?V|VirtualBox|VMware|Loopback|Docker|Tailscale|Hamachi|OpenVPN|WireGuard|ZeroTier|Libvirt|QEMU|Parallels|Virtual|ppp|slirp)/i

// 物理网卡评分正则：命中 +100（以太网/WLAN/Wi-Fi/中文「以太网/无线局域网」）
const PHYSICAL_HINT_RE = /(ethernet|^eth|wlan|wi-?fi|以太网|无线局域网|本地连接)/i

/** 名称是否命中虚拟网卡表；命中返回 `virtual_name:<关键词>`（诊断用），未命中 null。 */
export function nameExclusionReason(name) {
  const m = VIRTUAL_IFACE_RE.exec(String(name ?? ''))
  return m ? `virtual_name:${m[0].toLowerCase()}` : null
}

/** 地址排除（IPv4）：127.* 回环 / 169.254.* 链路本地 / 198.18.0.0/15 基准段。
 *  命中返回 reason token，未命中 null。 */
export function addressExclusionReason(ip) {
  const s = String(ip ?? '')
  if (s.startsWith('127.')) return 'loopback_127'
  if (s.startsWith('169.254.')) return 'link_local_169254'
  const o = s.split('.')
  if (o.length === 4 && o.every((x) => /^\d+$/.test(x))) {
    const a = Number(o[0]); const b = Number(o[1])
    if (a === 198 && (b === 18 || b === 19)) return 'benchmark_198_18' // RFC 2544 = Clash/Mihomo TUN 缺省段
  }
  return null
}

function ifaceScore(name) {
  return PHYSICAL_HINT_RE.test(String(name ?? '')) ? 100 : 0
}

/**
 * 按既定算法选主物理网卡（r19 版）。
 * @param {{networkInterfaces?:Function}} deps 可注入 os.networkInterfaces（单测）。
 * @returns {{ip:string, name:string, fallback:boolean, excluded:Array, candidates:Array}|null}
 *  - 正常：candidates 内评分最高者（平分=枚举序）；fallback=false。
 *  - 全虚拟：回退旧口径（第一个非内部 IPv4，仅排除 127/169.254/198.18）；fallback=true。
 *  - 一个地址都没有：null。
 *  excluded/candidates 供 discovery_iface_bind / discovery_iface_only_virtual 事件记录。
 */
export function pickLanInterface({ networkInterfaces = osNetworkInterfaces } = {}) {
  const table = networkInterfaces() ?? {}
  const excluded = []
  const candidates = []
  for (const [name, addrs] of Object.entries(table)) {
    for (const a of Array.isArray(addrs) ? addrs : []) {
      if (!a || a.family !== 'IPv4') continue
      const ip = String(a.address ?? '')
      if (a.internal) { excluded.push({ name, ip, reason: 'internal' }); continue }
      const addrReason = addressExclusionReason(ip)
      if (addrReason) { excluded.push({ name, ip, reason: addrReason }); continue }
      const nameReason = nameExclusionReason(name)
      if (nameReason) { excluded.push({ name, ip, reason: nameReason }); continue }
      candidates.push({ name, ip })
    }
  }
  if (candidates.length > 0) {
    const ranked = [...candidates].sort((x, y) => ifaceScore(y.name) - ifaceScore(x.name)) // 稳定排序
    return { ip: ranked[0].ip, name: ranked[0].name, fallback: false, excluded, candidates }
  }
  // 兜底（不静默）：全部候选被判定虚拟 → 回退旧行为（只排除 internal/127/169.254，
  // 与修复前一致；198.18 基准段也可绑定），调用方打 discovery_iface_only_virtual
  for (const [name, addrs] of Object.entries(table)) {
    for (const a of Array.isArray(addrs) ? addrs : []) {
      if (!a || a.family !== 'IPv4' || a.internal) continue
      const ip = String(a.address ?? '')
      if (ip.startsWith('127.') || ip.startsWith('169.254.')) continue
      return { ip, name, fallback: true, excluded, candidates: [] }
    }
  }
  return null
}

/**
 * 显式 bindInterface 解析（配置覆盖优先于自动算法）。
 * @param {string} requested 网卡名（大小写不敏感、精确匹配）或 IPv4 地址。
 * @param {{networkInterfaces?:Function}} deps 可注入 os.networkInterfaces。
 * @returns {{ip:string, name:string, requested:string}|null} 找不到/为空/'auto' → null。
 */
export function resolveLanInterface(requested, { networkInterfaces = osNetworkInterfaces } = {}) {
  const want = String(requested ?? '').trim()
  if (!want || want.toLowerCase() === 'auto') return null
  const lower = want.toLowerCase()
  for (const [name, addrs] of Object.entries(networkInterfaces() ?? {})) {
    const nameMatch = name.toLowerCase() === lower
    if (!nameMatch && !want.includes('.')) continue
    for (const a of Array.isArray(addrs) ? addrs : []) {
      if (!a || a.family !== 'IPv4') continue
      const ip = String(a.address ?? '')
      if (a.internal || addressExclusionReason(ip)) continue // 显式配置也不允许绑定不可用地址
      if (nameMatch || ip === want) return { ip, name, requested: want }
    }
  }
  return null
}

export default { pickLanInterface, resolveLanInterface, nameExclusionReason, addressExclusionReason }
