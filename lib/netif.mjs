// ── LAN 网卡选择（findings-p3-precheck §Q3 实测硬约束）────────────────────
// Windows 组播路由按「加入 membership 的接口」逐接口投递：发送端
// setMulticastInterface 与接收端 addMembership 必须钉**同一**物理网卡，否则
// 双实例互相看不见（实测教训：钉 WLAN 发的包只有钉 WLAN 收的 socket 收到）。
// 排除项（同机实测）：loopback 伪接口（127.0.0.1 对组播路由支持不完整，
// ENETUNREACH 样本在案）、169.254.* 链路本地、vEthernet / WSL / 虚拟交换机。
// 选出的网卡名/IP 会在 discovery 启动时打日志——这是「互相看不见」的头号
// 排查线索（findings §Q3 建议 2）。

import { networkInterfaces } from 'node:os'

const VIRTUAL_IFACE_RE = /(vEthernet|WSL|Hyper-V|VirtualBox|VMware|Loopback|Docker|Tailscale|Hamachi)/i

/** First usable LAN IPv4 per the findings §Q3 hard constraints.
 *  Returns { ip, name } or null when the host has no usable physical NIC. */
export function pickLanInterface() {
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    if (VIRTUAL_IFACE_RE.test(name)) continue
    for (const a of Array.isArray(addrs) ? addrs : []) {
      if (!a || a.family !== 'IPv4' || a.internal) continue
      if (typeof a.address !== 'string' || a.address.startsWith('169.254.')) continue
      if (a.address === '127.0.0.1') continue
      return { ip: a.address, name }
    }
  }
  return null
}
