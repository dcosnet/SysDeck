/**
 * Fester — DAG build orchestration service for SysDeck (node runtime).
 *
 *   engine.ts    DAG execution: real steps (runner.ts: local bash / ssh),
 *                pause/step debugger, retries, per-workspace step cache
 *   targets.ts   projects + targets from the build config (config.ts)
 *   scheduler.ts weighted node choice (cpu / temp / policy / instability / slots)
 *   nodes.ts     local /proc node + LAN nodes over ssh (fester-nodes.json)
 *   events.ts    EventBus + FesterEvent schema
 *   store.ts     SQLite (node:sqlite): builds / sessions / events / node states / cache
 *   autopsy.ts, cause.ts  failure autopsy + causal graph
 *   api.ts       REST
 *   seed.ts      synthetic demo history, only with FESTER_SEED=1
 *
 * Listens on loopback only (FESTER_HOST, default 127.0.0.1; FESTER_PORT,
 * default 3010). The web console reaches the REST API server-side; browsers
 * get the event stream through the console's WebSocket gateway
 * (/fester/ws), which is LAN-guarded.
 *
 * Every request and WebSocket upgrade needs the web console's session
 * cookie (sd_session), verified with the console's HMAC secret from its
 * SQLite database. Building, cancelling, debugger commands and node policy
 * need an administrator (root, or a member of wheel / sudo / adm /
 * administrator / root). Until the console has created its secret, GET
 * requests are served unauthenticated (loopback only) and changes are
 * refused, unless FESTER_ALLOW_UNAUTHENTICATED=1 (development only).
 *
 * WebSocket protocol (default = full broadcast):
 *   → {type:'debugger', buildId, command:'pause'|'resume'|'step'}   (admin)
 *   → {type:'subscribe', buildId} / {type:'unsubscribe'}
 *   ← {type:'hello'|'debugger-ack'|'subscribed'|'unsubscribed'|<FesterEvent>}
 * A {type:'node_update', heartbeat:true} frame goes out every 10 s.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'http'
import { createHmac, timingSafeEqual } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { resolve } from 'path'
import { DatabaseSync } from 'node:sqlite'
import { FesterEngine } from './engine'
import { EventBus, type FesterEvent } from './events'
import { Store } from './store'
import { NodeRegistry } from './nodes'
import { seedHistory } from './seed'
import { bindLoop, ensureLoop } from './clock'
import { handleApi, VERSION } from './api'
import { festerConfig } from './config'
import { acceptUpgrade, OPEN, type WsClient } from './ws'

const HOST = process.env.FESTER_HOST || '127.0.0.1'
const PORT = Number(process.env.FESTER_PORT) || 3010
const JOURNAL_CAP = 5000

if (!/^(127\.\d+\.\d+\.\d+|::1|localhost)$/.test(HOST)) {
  console.error(`[fester] FESTER_HOST=${HOST}: fester listens on loopback only (browsers reach it through the SysDeck gateway)`)
  process.exit(78)
}

// ── session gate (shared secret with the web console) ────────────────
function sysdeckDbPath(): string | null {
  if (process.env.FESTER_SYSDECK_DB) return process.env.FESTER_SYSDECK_DB
  const url = process.env.DATABASE_URL
  if (url?.startsWith('file:')) {
    const p = url.slice(5)
    if (p.startsWith('/')) return p
  }
  for (const c of [resolve(__dirname, '../../../db/sysdeck.db'), resolve(__dirname, '../../db/sysdeck.db')]) {
    if (existsSync(c)) return c
  }
  return null
}

const SYSDECK_DB = sysdeckDbPath()
let cachedSecret: string | null = null
let secretReadAt = 0

function readSharedSecret(): string | null {
  const now = Date.now()
  if (cachedSecret && now - secretReadAt < 60_000) return cachedSecret
  if (!SYSDECK_DB || !existsSync(SYSDECK_DB)) return cachedSecret
  try {
    const db = new DatabaseSync(SYSDECK_DB, { readOnly: true })
    try {
      const row = db.prepare("SELECT value FROM SdKv WHERE key = 'web.session.secret'").get() as { value: string } | undefined
      if (row?.value) {
        cachedSecret = row.value
        secretReadAt = now
      }
    } finally {
      db.close()
    }
  } catch {
    // busy or not created yet: a cached secret still enforces
  }
  return cachedSecret
}

const ADMIN_GROUPS = new Set(['wheel', 'sudo', 'adm', 'administrator', 'root'])

function isAdminUser(user: string): boolean {
  if (user === 'root') return true
  try {
    for (const line of readFileSync('/etc/passwd', 'utf-8').split('\n')) {
      const f = line.split(':')
      if (f[0] === user && f[2] === '0') return true
    }
    for (const line of readFileSync('/etc/group', 'utf-8').split('\n')) {
      const [name, , , members] = line.split(':')
      if (name && ADMIN_GROUPS.has(name) && (members ?? '').split(',').map((m) => m.trim()).includes(user)) return true
    }
  } catch {
    /* no account files: nobody is admin */
  }
  return false
}

interface Who {
  ok: boolean
  user: string | null
  admin: boolean
}

/** Token format mirrors src/lib/sysdeck/session.ts: 'v2.<expMs>.<userB64url>.<hmac>'. */
function identify(req: IncomingMessage): Who {
  const secret = readSharedSecret()
  if (!secret) {
    const dev = process.env.FESTER_ALLOW_UNAUTHENTICATED === '1'
    return { ok: true, user: dev ? 'standalone' : null, admin: dev }
  }
  const cookie = String(req.headers.cookie ?? '')
  const token = /(?:^|;\s*)sd_session=([^;]+)/.exec(cookie)?.[1]
  if (!token) return { ok: false, user: null, admin: false }
  const parts = token.split('.')
  if (parts.length !== 4 || parts[0] !== 'v2') return { ok: false, user: null, admin: false }
  const exp = Number(parts[1])
  if (!Number.isFinite(exp) || String(exp) !== parts[1] || exp < Date.now()) return { ok: false, user: null, admin: false }
  const user = Buffer.from(parts[2], 'base64url').toString('utf8')
  if (!user || user.length > 64) return { ok: false, user: null, admin: false }
  const expected = createHmac('sha256', secret).update(`v2.${parts[1]}.${parts[2]}`).digest('hex')
  if (parts[3].length !== expected.length || !/^[0-9a-f]+$/.test(parts[3])) return { ok: false, user: null, admin: false }
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(parts[3]))) return { ok: false, user: null, admin: false }
  // The console's own server-side calls: it has already checked the
  // caller (admin for changes) and names them in X-SysDeck-User.
  if (user === 'sysdeck-internal') {
    const fwd = String(req.headers['x-sysdeck-user'] ?? '')
    const admin = req.headers['x-sysdeck-admin'] === '1'
    return { ok: true, user: /^[A-Za-z0-9._@-]{1,64}$/.test(fwd) ? fwd : 'sysdeck', admin }
  }
  return { ok: true, user, admin: isAdminUser(user) }
}

// ── services ─────────────────────────────────────────────────────────
const bus = new EventBus()
const store = new Store()
const nodes = new NodeRegistry()
const engine = new FesterEngine(bus, store, nodes)

const staleBuilds = store.markStaleRunningFailed()
if (staleBuilds.length > 0) {
  console.log(`[fester] marked ${staleBuilds.length} stale running build(s) failed: ${staleBuilds.map((b) => b.build_id).join(', ')}`)
  for (const b of staleBuilds) {
    void store
      .appendEvent({ type: 'debug', timestamp: Date.now() / 1000, build_id: b.build_id, state: 'failed', reason: 'service restarted', meta: { note: 'service restarted while this build was running' } })
      .catch(() => undefined)
  }
}

const seededCount = process.env.FESTER_SEED === '1' ? seedHistory(store) : 0
if (seededCount > 0) console.log(`[fester] seeded ${seededCount} SYNTHETIC demo builds (FESTER_SEED=1)`)

// ── WebSocket hub ────────────────────────────────────────────────────
const clients = new Map<WsClient, { sub: string | null; who: Who }>()

function broadcast(event: FesterEvent | { type: string; [k: string]: unknown }): void {
  const payload = JSON.stringify(event)
  for (const [ws, c] of clients) {
    if (ws.readyState !== OPEN) continue
    if (!c.sub || event.type === 'node_update' || event.build_id === c.sub) ws.send(payload)
  }
}

function onWsMessage(ws: WsClient, text: string) {
  const c = clients.get(ws)
  if (!c) return
  let msg: { type?: string; buildId?: string; command?: string }
  try {
    msg = JSON.parse(text) as typeof msg
  } catch {
    return
  }
  if (msg?.type === 'debugger' && typeof msg.buildId === 'string' && typeof msg.command === 'string') {
    if (!c.who.admin) {
      ws.send(JSON.stringify({ type: 'debugger-ack', ok: false, command: msg.command, buildId: msg.buildId, error: 'administrator login required' }))
      return
    }
    const out = engine.debuggerCommand(msg.buildId, msg.command)
    ws.send(JSON.stringify({ type: 'debugger-ack', ...out }))
  } else if (msg?.type === 'subscribe' && typeof msg.buildId === 'string') {
    c.sub = msg.buildId
    ws.send(JSON.stringify({ type: 'subscribed', buildId: msg.buildId, clients: clients.size }))
  } else if (msg?.type === 'unsubscribe') {
    const had = c.sub !== null
    c.sub = null
    ws.send(JSON.stringify({ type: 'unsubscribed', buildId: msg.buildId ?? null, wasSubscribed: had }))
  }
}

// ── HTTP ─────────────────────────────────────────────────────────────
function sendJson(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) {
    size += (c as Buffer).length
    if (size > max) return null
    chunks.push(c as Buffer)
  }
  return Buffer.concat(chunks)
}

const server = createServer(async (req, res) => {
  try {
    const who = identify(req)
    if (!who.ok) return sendJson(res, 401, { ok: false, error: 'authentication required (sign in to the SysDeck web console first)' })
    const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`)
    if (url.pathname === '/') {
      return sendJson(res, 200, { ok: true, service: 'fester', version: VERSION, ws: '/', nodes: nodes.names() })
    }
    if (!url.pathname.startsWith('/api/')) return sendJson(res, 404, { ok: false, error: 'not found' })
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    let body: Buffer | undefined
    if (method === 'POST') {
      const b = await readBody(req, 1024 * 1024)
      if (!b) return sendJson(res, 413, { ok: false, error: 'request body too large' })
      body = b
    }
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v)
    const request = new Request(url, { method, headers, body })
    const out = await handleApi({ req: request, url, bus, store, nodes, engine, user: who.user, admin: who.admin })
    const text = await out.text()
    res.writeHead(out.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text) })
    res.end(text)
  } catch (err) {
    console.error('[fester] request failed', err)
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'request failed (see fester service log)' })
    else res.end()
  }
})

server.on('upgrade', (req, socket) => {
  const who = identify(req)
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`)
  if (!who.ok || (url.pathname !== '/' && url.pathname !== '/fester/ws')) {
    socket.end(`HTTP/1.1 ${who.ok ? '404 Not Found' : '401 Unauthorized'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    return
  }
  const ws = acceptUpgrade(req, socket)
  if (!ws) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    return
  }
  clients.set(ws, { sub: null, who })
  ws.onMessage = (t) => onWsMessage(ws, t)
  ws.onClose = () => clients.delete(ws)
  ws.send(JSON.stringify({ type: 'hello', service: 'fester', version: VERSION, nodes: nodes.names(), clients: clients.size, admin: who.admin }))
})

// ── event fan-out: bus → WS broadcast + capped timeline journal ──────
const journalCounts = new Map<string, number>()
const capNoted = new Set<string>()

bus.subscribe((event) => {
  broadcast(event)
  void journal(event)
})

async function journal(event: FesterEvent): Promise<void> {
  try {
    const bid = event.build_id
    if (!bid) {
      await store.appendEvent(event)
      return
    }
    let n = journalCounts.get(bid)
    if (n === undefined) {
      n = store.countEvents(bid)
      journalCounts.set(bid, n)
    }
    await store.appendEvent(event)
    n += 1
    if (n > JOURNAL_CAP) {
      await store.trimEvents(bid, n - JOURNAL_CAP)
      journalCounts.set(bid, JOURNAL_CAP)
      if (!capNoted.has(bid)) {
        capNoted.add(bid)
        const note: FesterEvent = { type: 'debug', timestamp: Date.now() / 1000, build_id: bid, state: 'journal-cap', reason: `journal capped at ${JOURNAL_CAP} events per build; oldest entries dropped`, meta: { cap: JOURNAL_CAP } }
        await store.appendEvent(note)
        broadcast(note)
      }
    } else {
      journalCounts.set(bid, n)
    }
  } catch (err) {
    console.error('[fester:journal] failed to persist event', err)
  }
}

bindLoop('fester_heartbeat', 10_000, () => {
  broadcast({ type: 'node_update', timestamp: Date.now() / 1000, heartbeat: true, nodes: nodes.names().length })
})

nodes.startAmbient(2000, (snapshot) => {
  broadcast({ type: 'node_update', timestamp: Date.now() / 1000, ...snapshot })
  void store.upsertNodeState(snapshot)
})

ensureLoop('fester_ambient')
ensureLoop('fester_heartbeat')

server.listen(PORT, HOST, () => {
  const cfg = festerConfig()
  console.log(`[fester] ${VERSION} on ${HOST}:${PORT} (node ${process.version})`)
  console.log(`[fester] nodes: ${nodes.names().join(', ')}`)
  console.log(`[fester] config: ${cfg.loaded ? `${cfg.projects.length} project(s) from ${cfg.path}` : (cfg.problem ?? 'none')}`)
  console.log(`[fester] session secret: ${SYSDECK_DB ? SYSDECK_DB : 'web console database not found (changes refused)'}`)
})

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    console.log(`[fester] ${sig}: stopping (running builds are cancelled)`)
    server.close()
    nodes.stop()
    const n = engine.cancelAll()
    setTimeout(() => {
      store.close()
      process.exit(0)
    }, n > 0 ? 6000 : 0)
  })
}
