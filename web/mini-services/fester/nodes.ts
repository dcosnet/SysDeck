/**
 * Fester node registry.
 *
 *   localhost : real /proc metrics (CPU busy since the last sample, memory,
 *               hottest thermal zone)
 *   LAN nodes : reached over ssh as the build user. Every 10 s one short
 *               ssh call reads /proc/loadavg, nproc, /proc/meminfo and the
 *               thermal zones; a node that does not answer is offline and
 *               is not scheduled.
 *
 * Config: FESTER_NODES or /etc/sysdeck/fester-nodes.json, a JSON array of
 *   { name, host, user?, port?, identity?, workdir?, max_jobs?, arch?, policy? }
 * host must be a LAN IP address. An entry named "localhost" only tunes the
 * local node (max_jobs, policy, arch). When fester runs as root, the file
 * must be owned by root and not writable by group or others.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { availableParallelism } from 'os'
import { BlockList, isIP } from 'net'
import { bindLoop } from './clock'
import { capture } from './runner'

export interface NodeConfig {
  name: string
  host: string
  max_jobs: number
  runtime: 'host' | 'ssh'
  policy?: 'preferred' | 'avoid' | undefined
  arch?: string
  local?: boolean
  /** ssh port (default 22) */
  port?: number
  user?: string
  identity?: string
  /** base directory for workspaces on that node (relative = under the ssh user's home) */
  workdir?: string
}

export interface NodeState {
  name: string
  state: 'online' | 'degraded' | 'offline'
  cpu_load: number
  memory_load: number
  temp: number
  active_jobs: number
  max_jobs: number
  instability: number
  host: string
  runtime: string
  arch: string
  cpus: number
  score?: number
  last_seen?: number
  problem?: string
}

const LAN = new BlockList()
for (const [a, p, t] of [
  ['127.0.0.0', 8, 'ipv4'], ['10.0.0.0', 8, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.168.0.0', 16, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'], ['::1', 128, 'ipv6'], ['fe80::', 10, 'ipv6'], ['fc00::', 7, 'ipv6'],
] as const) LAN.addSubnet(a, p, t)

/** Remote nodes must be given as LAN IP addresses (no names: nothing to resolve outward). */
export function lanAddress(host: string): boolean {
  const v = isIP(host)
  return v === 4 ? LAN.check(host, 'ipv4') : v === 6 ? LAN.check(host, 'ipv6') : false
}

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const USER = /^[a-z_][a-z0-9_.-]{0,31}$/
const PATHISH = /^[A-Za-z0-9._/~+-]{1,200}$/
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0

function localArch(): string {
  return process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : process.arch
}

function loadCluster(): NodeConfig[] {
  const cpus = availableParallelism()
  const local: NodeConfig = { name: 'localhost', host: '127.0.0.1', max_jobs: Math.max(1, Math.min(4, Math.floor(cpus / 4))), runtime: 'host', arch: localArch(), local: true }
  const path = process.env.FESTER_NODES || '/etc/sysdeck/fester-nodes.json'
  if (!existsSync(path)) return [local]
  if (isRoot) {
    const st = statSync(path)
    if (st.uid !== 0 || (st.mode & 0o022) !== 0) {
      console.error(`[fester] ${path} must be owned by root and not writable by group or others; only the local node is used`)
      return [local]
    }
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf-8'))
  } catch (err) {
    console.error(`[fester] ${path}: not valid JSON (${String(err)}); only the local node is used`)
    return [local]
  }
  const out: NodeConfig[] = [local]
  for (const n of Array.isArray(raw) ? raw : []) {
    const c = (n ?? {}) as Partial<NodeConfig>
    const policy = c.policy === 'preferred' || c.policy === 'avoid' ? c.policy : undefined
    const maxJobs = Math.max(1, Math.min(512, Number(c.max_jobs) || 1))
    if (c.name === 'localhost') {
      if (c.max_jobs !== undefined) local.max_jobs = maxJobs
      local.policy = policy
      if (typeof c.arch === 'string' && c.arch) local.arch = c.arch
      continue
    }
    if (typeof c.name !== 'string' || !NAME.test(c.name) || out.some((o) => o.name === c.name)) {
      console.error(`[fester] ${path}: skipped a node without a valid, unique name`)
      continue
    }
    if (typeof c.host !== 'string' || !lanAddress(c.host)) {
      console.error(`[fester] ${path}: skipped ${c.name}: host must be a LAN IP address`)
      continue
    }
    if (c.user !== undefined && (typeof c.user !== 'string' || !USER.test(c.user))) {
      console.error(`[fester] ${path}: skipped ${c.name}: invalid user`)
      continue
    }
    if (c.identity !== undefined && (typeof c.identity !== 'string' || !c.identity.startsWith('/') || !PATHISH.test(c.identity))) {
      console.error(`[fester] ${path}: skipped ${c.name}: identity must be an absolute key path`)
      continue
    }
    if (c.workdir !== undefined && (typeof c.workdir !== 'string' || !PATHISH.test(c.workdir) || c.workdir.split('/').includes('..'))) {
      console.error(`[fester] ${path}: skipped ${c.name}: invalid workdir`)
      continue
    }
    out.push({
      name: c.name,
      host: c.host,
      max_jobs: maxJobs,
      runtime: 'ssh',
      arch: typeof c.arch === 'string' && c.arch ? c.arch : '',
      policy,
      port: Number.isInteger(c.port) && Number(c.port) > 0 && Number(c.port) < 65536 ? Number(c.port) : undefined,
      user: c.user,
      identity: c.identity,
      workdir: c.workdir ?? 'fester-work',
    })
  }
  return out
}

const CLUSTER: NodeConfig[] = loadCluster()

const PROBE = [
  'cat /proc/loadavg',
  'nproc',
  "grep -E '^(MemTotal|MemAvailable):' /proc/meminfo",
  'uname -m',
  'for z in /sys/class/thermal/thermal_zone*/temp; do [ -r "$z" ] && echo "T $(cat "$z")"; done 2>/dev/null; true',
].join('; ')

export class NodeRegistry {
  private states = new Map<string, NodeState>()
  private ambient = false
  private stopped = false
  private lastStat: { total: number; idle: number } | null = null
  private probing = new Set<string>()

  constructor() {
    for (const n of CLUSTER) {
      this.states.set(n.name, {
        name: n.name,
        state: n.local ? 'online' : 'offline',
        cpu_load: 0,
        memory_load: 0,
        temp: 0,
        active_jobs: 0,
        max_jobs: n.max_jobs,
        instability: 0,
        host: n.host,
        runtime: n.runtime,
        arch: n.arch ?? '',
        cpus: n.local ? availableParallelism() : 1,
        problem: n.local ? undefined : 'not probed yet',
      })
    }
  }

  names(): string[] {
    return [...this.states.keys()]
  }

  configs(): NodeConfig[] {
    return CLUSTER
  }

  config(name: string): NodeConfig | undefined {
    return CLUSTER.find((c) => c.name === name)
  }

  get(name: string): NodeState | undefined {
    return this.states.get(name)
  }

  all(): NodeState[] {
    return [...this.states.values()]
  }

  update(name: string, fields: Partial<NodeState>) {
    const s = this.states.get(name)
    if (s) Object.assign(s, fields)
  }

  /** Local CPU busy % since the previous sample, memory use %. */
  private readLocal(): { cpu: number; mem: number } {
    try {
      const stat = readFileSync('/proc/stat', 'utf-8').split('\n')[0] ?? ''
      const parts = stat.trim().split(/\s+/).slice(1).map(Number)
      const total = parts.reduce((a, b) => a + (b || 0), 0)
      const idle = (parts[3] ?? 0) + (parts[4] ?? 0)
      let cpu = 0
      if (this.lastStat && total > this.lastStat.total) {
        cpu = Math.round((1 - (idle - this.lastStat.idle) / (total - this.lastStat.total)) * 1000) / 10
      }
      this.lastStat = { total, idle }
      const mi = readFileSync('/proc/meminfo', 'utf-8')
      let memTotal = 1
      let memAvail = 0
      for (const line of mi.split('\n')) {
        const m = line.match(/^(\w+):\s+(\d+)\s*kB/)
        if (!m) continue
        if (m[1] === 'MemTotal') memTotal = Number(m[2])
        if (m[1] === 'MemAvailable') memAvail = Number(m[2])
      }
      const mem = Math.round((1 - memAvail / memTotal) * 1000) / 10
      return { cpu: Math.max(0, cpu), mem }
    } catch {
      return { cpu: 0, mem: 0 }
    }
  }

  /** One ssh call per LAN node: load, cpus, memory, temperature. */
  private async probeRemote(cfg: NodeConfig, s: NodeState): Promise<void> {
    if (this.probing.has(cfg.name)) return
    this.probing.add(cfg.name)
    try {
      const { rc, out } = await capture(cfg, PROBE, 15_000)
      if (rc !== 0 || !out.trim()) {
        s.state = 'offline'
        s.problem = rc === 255 ? 'ssh failed (host down, no key for the build user, or host key changed)' : `probe exited ${rc}`
        return
      }
      const lines = out.split('\n')
      const load1 = Number((lines[0] ?? '').split(/\s+/)[0])
      const cpus = Math.max(1, Number(lines[1]) || 1)
      let memTotal = 1
      let memAvail = 0
      let temp = 0
      for (const l of lines) {
        const m = l.match(/^(MemTotal|MemAvailable):\s+(\d+)/)
        if (m) {
          if (m[1] === 'MemTotal') memTotal = Number(m[2])
          else memAvail = Number(m[2])
        }
        const t = l.match(/^T (\d+)$/)
        if (t) temp = Math.max(temp, Number(t[1]) / 1000)
      }
      const arch = (lines[3] ?? '').trim()
      s.cpus = cpus
      s.cpu_load = Math.min(100, Math.round((load1 / cpus) * 1000) / 10)
      s.memory_load = Math.round((1 - memAvail / memTotal) * 1000) / 10
      s.temp = Math.round(temp)
      if (!cfg.arch && arch) s.arch = arch
      s.state = s.cpu_load > 90 ? 'degraded' : 'online'
      s.problem = undefined
      s.last_seen = Date.now() / 1000
    } finally {
      this.probing.delete(cfg.name)
    }
  }

  startAmbient(ms: number, cb: (snapshot: NodeState) => void) {
    if (this.ambient) return
    this.ambient = true
    this.stopped = false
    let tick = 0
    bindLoop('fester_ambient', ms, () => {
      if (this.stopped) return
      tick += 1
      for (const s of this.states.values()) {
        const cfg = this.config(s.name)
        if (!cfg) continue
        if (cfg.local) {
          const { cpu, mem } = this.readLocal()
          s.cpu_load = cpu
          s.memory_load = mem
          s.temp = this.readTemp()
          s.state = s.cpu_load > 90 ? 'degraded' : 'online'
          s.score = undefined
          s.last_seen = Date.now() / 1000
          cb(s)
        } else if ((tick - 1) % Math.max(1, Math.round(10_000 / ms)) === 0) {
          void this.probeRemote(cfg, s).then(() => {
            s.score = undefined
            cb(s)
          })
        }
      }
    })
  }

  /** Hottest thermal_zone reading in °C, 0 when none is exposed. */
  private readTemp(): number {
    let best = 0
    try {
      for (const z of readdirSync('/sys/class/thermal')) {
        if (!z.startsWith('thermal_zone')) continue
        const v = Number(readFileSync(`/sys/class/thermal/${z}/temp`, 'utf-8').trim()) / 1000
        if (Number.isFinite(v) && v > best) best = v
      }
    } catch {
      /* no thermal zones (container) */
    }
    return Math.round(best)
  }

  stop() {
    this.stopped = true
  }
}
