/**
 * Fester step runner — runs one build step for real and reports its exit
 * code.
 *
 *   local node : /bin/bash -c <script> in its own process group, as the
 *                build user (config run_as) when fester runs as root
 *   LAN node   : ssh -tt (BatchMode, key auth only) as the build user; the
 *                remote side gets a pty, so cancelling or timing out closes
 *                the session and the remote shell is hung up with it
 *
 * Output goes to a log file per step; the last lines are kept for the UI.
 */

import { spawn } from 'child_process'
import { createWriteStream, mkdirSync, chownSync } from 'fs'
import { dirname, join } from 'path'
import { festerConfig, sq, unixUser, type UnixUser } from './config'
import type { NodeConfig } from './nodes'

export interface StepResult {
  rc: number
  tail: string[]
  timedOut: boolean
  cancelled: boolean
  error?: string
}

export interface StepRun {
  node: NodeConfig
  /** directory the command runs in (created by the fetch step) */
  cwd: string
  command: string
  env: Record<string, string>
  timeoutSec: number
  logPath: string
  signal: AbortSignal
  onOutput?: (tail: string[]) => void
}

const TAIL = 60
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0

/** The account build steps (and ssh) run as, or an explanation why none. */
export function buildUser(): { user: UnixUser | null; problem?: string } {
  if (!isRoot) return { user: null }
  const name = festerConfig().runAs
  if (!name) return { user: null, problem: 'run_as is not set' }
  const u = unixUser(name)
  if (!u) return { user: null, problem: `build user "${name}" does not exist (create it, or set run_as in the build config)` }
  return { user: u }
}

/** Directory owned by the build user (workspaces, ssh control sockets). */
export function ensureUserDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o750 })
  const { user } = buildUser()
  if (user) chownSync(path, user.uid, user.gid)
}

function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const { user } = buildUser()
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin',
    LANG: process.env.LANG ?? 'C.UTF-8',
    TERM: 'dumb',
    HOME: user?.home ?? process.env.HOME ?? '/',
    USER: user?.name ?? process.env.USER ?? '',
    LOGNAME: user?.name ?? process.env.LOGNAME ?? '',
    ...extra,
  }
  return env
}

export function sshArgs(node: NodeConfig, opts: { tty: boolean }): string[] {
  const ctl = join(festerConfig().workdir, 'ssh')
  const a = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${ctl}/cm-%C`,
    '-o', 'ControlPersist=120',
    '-o', 'LogLevel=ERROR',
  ]
  if (opts.tty) a.push('-tt')
  else a.push('-T')
  if (node.port) a.push('-p', String(node.port))
  if (node.user) a.push('-l', node.user)
  if (node.identity) a.push('-i', node.identity)
  a.push(node.host, '--')
  return a
}

/** The shell script one step runs: exports, cd, then the command. */
export function stepScript(cwd: string, command: string, env: Record<string, string>): string {
  const exports = Object.entries(env)
    .map(([k, v]) => `export ${k}=${sq(v)}`)
    .join('; ')
  return `${exports}${exports ? '; ' : ''}cd ${sq(cwd)} || exit 97\n${command}`
}

function spawnFor(node: NodeConfig, script: string, tty: boolean) {
  const { user } = buildUser()
  const ids = user ? { uid: user.uid, gid: user.gid } : {}
  if (node.local) {
    return spawn('/bin/bash', ['-c', script], { cwd: '/', env: childEnv({}), detached: true, stdio: ['ignore', 'pipe', 'pipe'], ...ids })
  }
  const remote = `exec bash -c ${sq(script)}`
  return spawn('ssh', [...sshArgs(node, { tty }), remote], { cwd: '/', env: childEnv({}), detached: true, stdio: ['ignore', 'pipe', 'pipe'], ...ids })
}

export function runStep(r: StepRun): Promise<StepResult> {
  return new Promise((resolve) => {
    mkdirSync(dirname(r.logPath), { recursive: true, mode: 0o750 })
    const log = createWriteStream(r.logPath, { flags: 'a', mode: 0o640 })
    log.write(`# ${new Date().toISOString()} on ${r.node.name}: ${r.command}\n`)
    const tail: string[] = []
    let partial = ''
    let lastPush = 0
    const take = (buf: Buffer) => {
      log.write(buf)
      const text = partial + buf.toString('utf8').replace(/\r/g, '')
      const lines = text.split('\n')
      partial = lines.pop() ?? ''
      for (const l of lines) {
        tail.push(l.length > 400 ? `${l.slice(0, 400)}…` : l)
        if (tail.length > TAIL) tail.shift()
      }
      const now = Date.now()
      if (r.onOutput && now - lastPush > 1000) {
        lastPush = now
        r.onOutput(tail.slice())
      }
    }

    let child: ReturnType<typeof spawnFor>
    try {
      child = spawnFor(r.node, stepScript(r.cwd, r.command, r.env), true)
    } catch (err) {
      log.end()
      resolve({ rc: 127, tail, timedOut: false, cancelled: false, error: err instanceof Error ? err.message : String(err) })
      return
    }
    let timedOut = false
    let cancelled = false
    let killTimer: NodeJS.Timeout | undefined
    const kill = () => {
      if (!child.pid) return
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {
        /* already gone */
      }
      killTimer = setTimeout(() => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL')
        } catch {
          /* gone */
        }
      }, 5000)
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, r.timeoutSec * 1000)
    const onAbort = () => {
      cancelled = true
      kill()
    }
    if (r.signal.aborted) onAbort()
    else r.signal.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', take)
    child.stderr?.on('data', take)
    let spawnError: string | undefined
    child.on('error', (err) => {
      spawnError = err.message
    })
    child.on('close', (code, sig) => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      r.signal.removeEventListener('abort', onAbort)
      if (partial) tail.push(partial)
      while (tail.length > TAIL) tail.shift()
      const rc = code ?? (sig ? 128 + (({ SIGTERM: 15, SIGKILL: 9, SIGINT: 2, SIGHUP: 1 } as Record<string, number>)[sig] ?? 0) : 1)
      log.write(`\n# exit ${rc}${timedOut ? ' (timed out)' : ''}${cancelled ? ' (cancelled)' : ''}\n`)
      log.end()
      resolve({ rc, tail, timedOut, cancelled, error: spawnError })
    })
  })
}

/** Run a short command and capture stdout (probes, artifact hashing). */
export function capture(node: NodeConfig, script: string, timeoutMs: number): Promise<{ rc: number; out: string }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawnFor>
    try {
      child = spawnFor(node, script, false)
    } catch {
      resolve({ rc: 127, out: '' })
      return
    }
    let out = ''
    child.stdout?.on('data', (b: Buffer) => {
      if (out.length < 256 * 1024) out += b.toString('utf8')
    })
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {
        /* gone */
      }
    }, timeoutMs)
    child.on('error', () => undefined)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ rc: code ?? 1, out })
    })
  })
}
