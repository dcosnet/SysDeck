// SysDeck bridge — security (the OscillateOS security engine)
//
// Same engine, same controls as the desktop Security window
// (oscillateos-security-panel): every look and change here runs
// /usr/sbin/oscillateos-security --json, so both front ends always show the
// same state and every change lands in the same audit log
// (/var/log/oscillateos-security.log, tagged "sysdeck:<user>").
//
// Privilege: SysDeck on OscillateOS runs as root, so the engine runs
// directly. Run unprivileged, changes go through `sudo -n` and fail honestly
// when sudo would ask for a password (nothing in sudoers is changed).
// Changes need an admin session (mutations.ts); reads that expose logs,
// configs or addresses also need one (ADMIN_READS).
//
// Hosts without the engine get { installed: false } and an install hint.
import { existsSync } from 'fs'
import { ok, fail, run, invalidateCache, cached } from './shared'
import { currentSession } from '../session'

export const ENGINE = process.env.SYSDECK_SECURITY_ENGINE || '/usr/sbin/oscillateos-security'

type Envelope = { ok: boolean; data?: unknown; error?: string; messages?: string[] }

const SAFE = /^[A-Za-z0-9_.:/,%@+=-]+$/

function arg(v: unknown, name: string): string {
  const s = String(v ?? '').trim()
  // no option injection: values never start with '-' and stay in a plain charset
  if (!s || s.startsWith('-') || !SAFE.test(s) || s.length > 256) throw new Error(`invalid ${name}`)
  return s
}

function pick<T extends string>(v: unknown, allowed: readonly T[], name: string): T {
  const s = String(v ?? '')
  if (!(allowed as readonly string[]).includes(s)) throw new Error(`invalid ${name} (one of ${allowed.join(', ')})`)
  return s as T
}

async function engine(argv: string[], opts: { change?: boolean; input?: string; dryRun?: boolean } = {}): Promise<Envelope> {
  if (!existsSync(ENGINE)) return { ok: false, error: `${ENGINE} is not installed (the OscillateOS security engine)` }
  const session = await currentSession().catch(() => null)
  const who = `sysdeck:${session?.user ?? 'unknown'}`
  const full = [...argv, '--json', ...(opts.dryRun ? ['--dry-run'] : [])]
  const root = typeof process.getuid === 'function' && process.getuid() === 0
  const useSudo = !root && opts.change && !opts.dryRun
  const cmd = useSudo ? 'sudo' : ENGINE
  const cmdArgs = useSudo ? ['-n', ENGINE, ...full] : full
  const r = await run(cmd, cmdArgs, 330_000, {
    env: { SMGL_SECURITY_USER: who },
    ...(opts.input !== undefined ? { input: opts.input } : {}),
  })
  const last = r.stdout.trim().split('\n').pop() ?? ''
  try {
    return JSON.parse(last) as Envelope
  } catch {
    if (useSudo && /password|sudo:/i.test(r.stderr)) {
      return { ok: false, error: 'this change needs root: run SysDeck as root (sysdeck start), or allow this user sudo without a password' }
    }
    return { ok: false, error: (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ') || `engine exited ${r.rc}` }
  }
}

async function read(argv: string[], note?: string) {
  const e = await engine(argv)
  return e.ok ? ok(e.data, 'live', note) : fail(e.error ?? 'failed')
}

async function change(argv: string[], args: Record<string, unknown>, input?: string) {
  let e: Envelope
  try {
    e = await engine(argv, { change: true, input, dryRun: args.dryRun === true })
  } finally {
    invalidateCache('security:')
  }
  if (!e.ok) return fail([...(e.messages ?? []), e.error ?? 'failed'].join(' — '))
  return ok({ messages: e.messages ?? [], data: e.data ?? null }, 'live', (e.messages ?? []).slice(-1)[0])
}

function guarded(fn: (args: Record<string, unknown>) => Promise<unknown>) {
  return async (args: Record<string, unknown>) => {
    try {
      return await fn(args ?? {})
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
  }
}

const yes = (args: Record<string, unknown>) => (args.confirm === true ? ['--yes'] : [])

export const commands = {
  // ── looks ────────────────────────────────────────────────────────────
  available: async () =>
    ok(
      { installed: existsSync(ENGINE), engine: ENGINE, root: typeof process.getuid === 'function' && process.getuid() === 0 },
      'live',
    ),
  status: async () => cached('security:status', 3000, () => read(['status'])),
  lsm: async () => read(['lsm']),
  lockdown: async () => read(['lockdown']),
  harden: async () => read(['harden']),
  services: async () => read(['services']),
  blocked: async () => read(['blocked']),
  listening: async () => read(['listening']),
  configs: async () => read(['configs']),
  read: guarded(async (a) => read(['read', arg(a.name, 'config name')])),
  check: guarded(async (a) => read(['check', arg(a.name, 'config name')])),
  log: guarded(async (a) => {
    const n = Math.max(1, Math.min(2000, Number(a.lines) || 300))
    return read(['log', arg(a.name, 'log name'), '-n', String(n)])
  }),
  sandbox: async () => read(['sandbox']),
  kernels: async () => read(['kernels']),
  pax: async () => read(['pax']),
  rsbac: async () => read(['rsbac']),
  integrity: async () => read(['integrity']),
  integrityPaths: async () => read(['integrity', 'paths']),
  devices: async () => read(['devices']),

  // ── changes (admin session; see mutations.ts) ───────────────────────
  lsmBoot: guarded(async (a) => change(['lsm', 'boot', arg(a.name, 'module'), a.on === true ? 'on' : 'off', ...yes(a)], a)),
  lsmBootList: guarded(async (a) => change(['lsm', 'boot-list', arg(a.list, 'module list'), ...yes(a)], a)),
  lockdownSet: guarded(async (a) =>
    change(['lockdown', pick(a.level, ['none', 'integrity', 'confidentiality'] as const, 'level'), ...(a.boot === true ? ['--boot'] : []), ...yes(a)], a),
  ),
  hardenSet: guarded(async (a) =>
    change(['harden', 'set', arg(a.key, 'key'), arg(a.value, 'value'), ...(a.save === true ? ['--save'] : [])], a),
  ),
  hardenRecommended: guarded(async (a) => change(['harden', 'recommended', ...(a.save === true ? ['--save'] : [])], a)),
  service: guarded(async (a) =>
    change(['service', arg(a.name, 'service'), pick(a.action, ['enable', 'disable', 'start', 'stop', 'restart'] as const, 'action')], a),
  ),
  block: guarded(async (a) => change(['block', arg(a.address, 'address')], a)),
  unblock: guarded(async (a) => change(['unblock', arg(a.address, 'address')], a)),
  write: guarded(async (a) => {
    const text = String(a.text ?? '')
    if (text.length > 512 * 1024) throw new Error('file too large')
    return change(['write', arg(a.name, 'config name')], a, text)
  }),
  firecfg: guarded(async (a) => change(['sandbox', 'firecfg', a.on === true ? 'on' : 'off'], a)),
  kernelEntry: guarded(async (a) => change(['kernels', 'entry', arg(a.key, 'entry'), a.on === true ? 'yes' : 'no', ...yes(a)], a)),
  paxSoftmode: guarded(async (a) => change(['pax', 'softmode', a.on === true ? '1' : '0'], a)),
  paxMark: guarded(async (a) => change(['pax', 'mark', arg(a.program, 'program'), arg(a.flags, 'flags')], a)),
  paxMarkJit: guarded(async (a) => change(['pax', 'mark-jit'], a)),
  rsbacSoftmode: guarded(async (a) => change(['rsbac', 'softmode', a.on === true ? 'on' : 'off', ...yes(a)], a)),
  rsbacModule: guarded(async (a) =>
    change(['rsbac', 'module', arg(a.name, 'module'), pick(a.state, ['on', 'off', 'soft', 'unsoft'] as const, 'state'), ...yes(a)], a),
  ),
  rsbacSecoff: guarded(async (a) => change(['rsbac', 'secoff'], a)),
  integrityBaseline: guarded(async (a) => change(['integrity', 'baseline'], a)),
  integrityAccept: guarded(async (a) => {
    const p = String(a.path ?? '')
    if (!p.startsWith('/') || p.includes('\0') || p.length > 1024) throw new Error('invalid path')
    return change(['integrity', 'accept', p], a)
  }),
  devicesBaseline: guarded(async (a) => change(['devices', 'baseline'], a)),
  devicesTrust: guarded(async (a) => change(['devices', 'trust', arg(a.id, 'device')], a)),
  devicesBlock: guarded(async (a) => change(['devices', 'block', arg(a.id, 'device')], a)),
  devicesAllow: guarded(async (a) => change(['devices', 'allow', arg(a.id, 'device')], a)),
}
