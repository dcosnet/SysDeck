// SysDeck bridge — Source Mage / OscillateOS image targets (server-only)
//
// The `sourcemage` backend of the image builder runs the distribution's own
// ISO builder (smgl-live-builder's build-iso.sh, or any script). Commands
// come only from a root-owned file; the console starts a target by name and
// never accepts a command, the same rule Fester follows.
//
// /etc/sysdeck/builder.json (SYSDECK_BUILDER_CONFIG overrides the path):
//   { "targets": [ {
//       "name": "oscillateos-avx2",
//       "command": ["/path/to/smgl-live-builder/build-iso.sh", "amd64-avx2"],
//       "env": { "SYNC": "0" },              // optional
//       "cwd": "/path/to/smgl-live-builder", // optional, default: the command's folder
//       "root": "/path/to/root",             // optional: the Source Mage root that is imaged
//       "output": ["/path/to/RELEASES/AMD64-AVX2"], // folders the images end up in
//       "timeoutHours": 12                   // optional
//   } ] }
//
// The profile's spells reach the command as a file, one name per line, in
// SPELLS_FILE (with IMAGE_NAME, the profile's name): the builder then
// assembles an image of those spells from the root's own package cache.
// A profile without spells sets neither, and the root is imaged as it is.
import { accessSync, constants, existsSync, readFileSync, statSync } from 'fs'
import { readdir, readFile, stat } from 'fs/promises'
import { dirname, join } from 'path'

export interface SourcemageTarget {
  name: string
  command: string[]
  env: Record<string, string>
  cwd: string
  root: string | null
  output: string[]
  timeoutMs: number
}

export interface SourcemageConfig {
  path: string
  targets: SourcemageTarget[]
  problem: string | null
}

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const DEFAULT_TIMEOUT_H = 12
const MAX_TIMEOUT_H = 72

const isAbs = (v: unknown): v is string => typeof v === 'string' && v.startsWith('/') && !v.includes('\0')

function parseTarget(raw: unknown, seen: Set<string>, problems: string[]): SourcemageTarget | null {
  const t = (raw ?? {}) as Record<string, unknown>
  const name = typeof t.name === 'string' ? t.name : ''
  if (!NAME.test(name) || seen.has(name)) {
    problems.push('a target has no valid (unique) name')
    return null
  }
  const command = t.command
  if (!Array.isArray(command) || command.length === 0 || !command.every((c) => typeof c === 'string') || !isAbs(command[0])) {
    problems.push(`${name}: command must be a list that starts with an absolute path`)
    return null
  }
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries((t.env ?? {}) as Record<string, unknown>)) {
    if (ENV_NAME.test(k) && ['string', 'number'].includes(typeof v)) env[k] = String(v)
    else problems.push(`${name}: env ${k} ignored`)
  }
  const output = Array.isArray(t.output) ? t.output.filter(isAbs) : []
  if (output.length === 0) {
    problems.push(`${name}: output must list at least one absolute folder`)
    return null
  }
  const hours = Number(t.timeoutHours)
  seen.add(name)
  return {
    name,
    command: command as string[],
    env,
    cwd: isAbs(t.cwd) ? t.cwd : dirname(command[0] as string),
    root: isAbs(t.root) ? t.root : null,
    output,
    timeoutMs: (hours > 0 ? Math.min(hours, MAX_TIMEOUT_H) : DEFAULT_TIMEOUT_H) * 3_600_000,
  }
}

/** Read the target file. Small and local, so it is simply read every time. */
export function sourcemageConfig(): SourcemageConfig {
  const path = process.env.SYSDECK_BUILDER_CONFIG || '/etc/sysdeck/builder.json'
  const none = (problem: string): SourcemageConfig => ({ path, targets: [], problem })
  if (!existsSync(path)) return none(`no image targets yet: create ${path} (see builder.example.json)`)
  try {
    const st = statSync(path)
    const uid = process.getuid?.() ?? 0
    if ((st.uid !== 0 && st.uid !== uid) || (st.mode & 0o022) !== 0) {
      return none(`${path} must be owned by root and not writable by group or others; ignored`)
    }
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as { targets?: unknown }
    const problems: string[] = []
    const seen = new Set<string>()
    const targets = (Array.isArray(raw?.targets) ? raw.targets : [])
      .map((t) => parseTarget(t, seen, problems))
      .filter((t): t is SourcemageTarget => t !== null)
    if (targets.length === 0 && problems.length === 0) problems.push('no targets in the file')
    return { path, targets, problem: problems.length ? `${path}: ${problems.join('; ')}` : null }
  } catch (err) {
    return none(`${path}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Installed spells of a root, from Sorcery's own state file; null = no Sorcery there. */
export async function installedSpells(root = ''): Promise<string[] | null> {
  try {
    const text = await readFile(join(root || '/', 'var/state/sorcery/packages'), 'utf-8')
    // spell:date:status:version
    return text
      .split('\n')
      .map((l) => l.split(':'))
      .filter((f) => f.length >= 4 && (f[2] === 'installed' || f[2] === 'held'))
      .map((f) => f[0])
      .sort()
  } catch {
    return null
  }
}

/** Why a target cannot be built right now, or null when it can. */
export async function targetProblem(t: SourcemageTarget, spells: string[]): Promise<string | null> {
  try {
    accessSync(t.command[0], constants.X_OK)
  } catch {
    return `${t.command[0]} is missing or not executable`
  }
  if (!existsSync(t.cwd)) return `folder ${t.cwd} does not exist`
  if (spells.length > 0) {
    const have = await installedSpells(t.root ?? '')
    if (!have) return `no Sorcery package list in ${t.root ?? '/'}, so the image cannot be made from the profile's spells`
    const set = new Set(have)
    const missing = spells.filter((s) => !set.has(s))
    if (missing.length) {
      const shown = missing.slice(0, 15).join(', ')
      return `not installed in ${t.root ?? '/'}: ${shown}${missing.length > 15 ? ` and ${missing.length - 15} more` : ''}. Cast them there first, or remove them from the profile`
    }
  }
  return null
}

/** Images written to the output folders since `since` (not searched deeper). */
export async function outputImages(dirs: string[], since: number): Promise<{ path: string; sizeBytes: number }[]> {
  const found = new Map<string, number>()
  for (const dir of dirs) {
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (!/\.(iso|img|raw|qcow2|sfs|tar(\.\w+)?)$/.test(name)) continue
      const s = await stat(join(dir, name)).catch(() => null)
      if (s?.isFile() && s.mtimeMs >= since) found.set(join(dir, name), s.size)
    }
  }
  return [...found].map(([path, sizeBytes]) => ({ path, sizeBytes }))
}
