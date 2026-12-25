// LAN-only helpers for outbound targets (fleet nodes, fester nodes).
// SysDeck manages machines on the local network only: a node host must be a
// private address (loopback, RFC 1918, link-local, IPv6 ULA) or a name that
// resolves only to such addresses. Inbound connections are filtered by
// lan-guard.cjs; this keeps the console from being pointed outward.
import { BlockList, isIP } from 'net'
import { lookup } from 'dns/promises'

const PRIVATE: [string, number, 'ipv4' | 'ipv6'][] = [
  ['127.0.0.0', 8, 'ipv4'],
  ['10.0.0.0', 8, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['::1', 128, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
]

const list = new BlockList()
for (const [a, p, t] of PRIVATE) list.addSubnet(a, p, t)

export const LAN_RANGES = PRIVATE.map(([a, p]) => `${a}/${p}`)

export function isLanAddress(addr: string): boolean {
  let a = addr.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '')
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a)
  if (mapped) a = mapped[1]
  const v = isIP(a)
  if (v === 4) return list.check(a, 'ipv4')
  if (v === 6) return list.check(a, 'ipv6')
  return false
}

/** '' when the host is on the LAN, else the reason it is refused. */
export async function lanHostProblem(host: string): Promise<string> {
  const h = host.trim()
  if (!h) return 'host is required'
  if (isIP(h.replace(/^\[|\]$/g, ''))) {
    return isLanAddress(h) ? '' : `${h} is not a LAN address (allowed: ${LAN_RANGES.join(' ')})`
  }
  if (!/^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(h)) return `invalid host name '${h}'`
  try {
    const addrs = await lookup(h, { all: true })
    if (addrs.length === 0) return `${h} does not resolve`
    const bad = addrs.filter((x) => !isLanAddress(x.address)).map((x) => x.address)
    return bad.length ? `${h} resolves to non-LAN address(es) ${bad.join(', ')}` : ''
  } catch {
    return `${h} does not resolve`
  }
}
