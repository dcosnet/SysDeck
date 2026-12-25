/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * SysDeck WebSocket gateway — forwards the Fester event stream.
 *
 * The browser opens  ws(s)://<console>/fester/ws  (the same URL the Caddy
 * setup uses). Without a reverse proxy in front, this preload hands exactly
 * those upgrade requests to Fester on 127.0.0.1:3010 and leaves everything
 * else to Next.js. Only WebSocket upgrades on /fester/ws are forwarded: no
 * other path or port, no plain HTTP.
 * Fester checks the session cookie itself; lan-guard.cjs (load it first)
 * has already refused non-LAN peers.
 *
 *   node --require ./lan-guard.cjs --require ./ws-gateway.cjs server.js
 *
 * FESTER_PORT changes the upstream port (loopback only).
 */
'use strict'

const http = require('node:http')
const net = require('node:net')

const UPSTREAM_PORT = Number(process.env.FESTER_PORT) || 3010
const WS_PATH = '/fester/ws'

function wanted(req) {
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') return false
  let url
  try {
    url = new URL(req.url || '/', 'http://x')
  } catch {
    return false
  }
  return url.pathname === WS_PATH
}

function forward(req, socket, head) {
  const up = net.connect({ host: '127.0.0.1', port: UPSTREAM_PORT })
  const fail = () => {
    if (!socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    up.destroy()
  }
  up.once('error', fail)
  up.setTimeout(5000, fail)
  up.once('connect', () => {
    up.setTimeout(0)
    up.removeListener('error', fail)
    const lines = [`${req.method} ${req.url} HTTP/1.1`]
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
    up.write(lines.join('\r\n') + '\r\n\r\n')
    if (head && head.length) up.write(head)
    up.pipe(socket)
    socket.pipe(up)
    up.on('error', () => socket.destroy())
    socket.on('error', () => up.destroy())
    up.on('close', () => socket.destroy())
    socket.on('close', () => up.destroy())
  })
}

function install() {
  if (globalThis.__sysdeckWsGateway) return
  const emit = http.Server.prototype.emit
  http.Server.prototype.emit = function patchedEmit(event, ...args) {
    if (event === 'upgrade') {
      const [req, socket, head] = args
      if (wanted(req)) {
        forward(req, socket, head)
        return true
      }
    }
    return emit.call(this, event, ...args)
  }
  globalThis.__sysdeckWsGateway = { port: UPSTREAM_PORT }
}

module.exports = { install, wanted }
if (!process.env.SYSDECK_WS_GATEWAY_NO_INSTALL) install()
