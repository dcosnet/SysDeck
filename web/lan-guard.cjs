'use strict'
/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS on purpose: loaded with node --require before Next.js */
// SysDeck LAN guard — preloaded with `node --require ./lan-guard.cjs server.js`.
//
// SysDeck serves plain HTTP and signs in with Unix passwords, so it must only
// ever answer machines on the local network. This guard drops every TCP
// connection whose peer address is outside SYSDECK_ALLOW_NETS before a single
// byte of HTTP is read. It sits below Next.js, so no route, asset or
// websocket upgrade can be reached from outside the allowed networks.
//
// SYSDECK_ALLOW_NETS: comma/space separated CIDRs. Every entry must lie inside
// the private ranges below (loopback, RFC 1918, link-local, IPv6 ULA); a public
// range is refused at startup. Default: all of them.
//
// src/instrumentation.ts refuses to start the server when this guard is not
// loaded, so forgetting the --require fails closed.

const net = require('net')

const PRIVATE = [
  '127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16',
  '::1/128', 'fe80::/10', 'fc00::/7',
]

function parseCidr(raw) {
  const [addr, len, extra] = String(raw).trim().split('/')
  if (extra !== undefined) return null
  const type = net.isIPv4(addr) ? 'ipv4' : net.isIPv6(addr) ? 'ipv6' : null
  if (!type) return null
  const max = type === 'ipv4' ? 32 : 128
  const prefix = len === undefined ? max : Number(len)
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > max || (len !== undefined && !/^\d+$/.test(len))) return null
  return { addr, prefix, type }
}

function toBig(addr, type) {
  if (type === 'ipv4') return addr.split('.').reduce((n, o) => (n << 8n) + BigInt(o), 0n)
  // expand :: and an embedded IPv4 tail
  let a = addr
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(a)
  if (v4) {
    const n = toBig(v4[1], 'ipv4')
    a = a.slice(0, -v4[1].length) + ((n >> 16n) & 0xffffn).toString(16) + ':' + (n & 0xffffn).toString(16)
  }
  const [head, tail] = a.split('::')
  const h = head ? head.split(':') : []
  const t = tail !== undefined && tail ? tail.split(':') : []
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t]
  return groups.reduce((n, g) => (n << 16n) + BigInt(parseInt(g || '0', 16)), 0n)
}

function fromBig(n, type) {
  if (type === 'ipv4') return [24n, 16n, 8n, 0n].map((s) => String((n >> s) & 0xffn)).join('.')
  const g = []
  for (let s = 112n; s >= 0n; s -= 16n) g.push(((n >> s) & 0xffffn).toString(16))
  return g.join(':')
}

function lastAddress({ addr, prefix, type }) {
  const bits = type === 'ipv4' ? 32n : 128n
  const host = bits - BigInt(prefix)
  const n = toBig(addr, type)
  return fromBig(((n >> host) << host) | ((1n << host) - 1n), type)
}

function buildList(cidrs) {
  const bl = new net.BlockList()
  for (const c of cidrs) bl.addSubnet(c.addr, c.prefix, c.type)
  return bl
}

const PRIVATE_LIST = buildList(PRIVATE.map(parseCidr))

/** Parse SYSDECK_ALLOW_NETS; throws on a malformed or non-private entry. */
function allowList(spec) {
  const entries = String(spec || '').split(/[\s,]+/).filter(Boolean)
  if (entries.length === 0) return { list: PRIVATE_LIST, cidrs: PRIVATE }
  const cidrs = entries.map((raw) => {
    const c = parseCidr(raw)
    if (!c) throw new Error(`SYSDECK_ALLOW_NETS: '${raw}' is not an address or CIDR`)
    const last = lastAddress(c)
    if (!PRIVATE_LIST.check(c.addr, c.type) || !PRIVATE_LIST.check(last, c.type)) {
      throw new Error(`SYSDECK_ALLOW_NETS: '${raw}' is not a LAN range (allowed: ${PRIVATE.join(' ')})`)
    }
    return c
  })
  return { list: buildList(cidrs), cidrs: entries }
}

/** Normalise a socket peer address ('::ffff:192.168.1.5', 'fe80::1%eth0'). */
function normalise(addr) {
  if (!addr) return null
  let a = String(addr).replace(/%.*$/, '')
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a)
  if (mapped) a = mapped[1]
  if (net.isIPv4(a)) return { a, type: 'ipv4' }
  if (net.isIPv6(a)) return { a, type: 'ipv6' }
  return null
}

function isAllowed(list, addr) {
  const n = normalise(addr)
  return n ? list.check(n.a, n.type) : false
}

function install() {
  if (globalThis.__sysdeckLanGuard) return globalThis.__sysdeckLanGuard
  let cfg
  try {
    cfg = allowList(process.env.SYSDECK_ALLOW_NETS)
  } catch (err) {
    console.error(`[sysdeck] ${err.message} — refusing to start`)
    process.exit(78) // EX_CONFIG
  }
  const origEmit = net.Server.prototype.emit
  let lastLog = 0
  let dropped = 0
  net.Server.prototype.emit = function (event, socket, ...rest) {
    if (event === 'connection' && socket && typeof socket.destroy === 'function') {
      if (!isAllowed(cfg.list, socket.remoteAddress)) {
        dropped += 1
        const now = Date.now()
        if (now - lastLog > 10_000) {
          lastLog = now
          console.error(`[sysdeck] lan-guard: dropped connection from ${socket.remoteAddress ?? 'unknown'} (not in SYSDECK_ALLOW_NETS; ${dropped} dropped so far)`)
        }
        socket.destroy()
        return true
      }
    }
    return origEmit.call(this, event, socket, ...rest)
  }
  const state = { allow: cfg.cidrs, isAllowed: (a) => isAllowed(cfg.list, a) }
  Object.defineProperty(globalThis, '__sysdeckLanGuard', { value: state, enumerable: false })
  console.log(`[sysdeck] lan-guard: accepting connections only from ${cfg.cidrs.join(' ')}`)
  return state
}

module.exports = { allowList, isAllowed, normalise, lastAddress, parseCidr, PRIVATE, install }

if (require.main !== module && !process.env.SYSDECK_LAN_GUARD_NO_INSTALL) install()
