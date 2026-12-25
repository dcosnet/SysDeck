/**
 * Fester build configuration — what may be built, and how.
 *
 * File: FESTER_CONFIG or /etc/sysdeck/fester.json. Build commands come from
 * this file only: the API can start a configured target, never send a
 * command. When fester runs as root the file must be owned by root and not
 * writable by group or others (it would otherwise be a way to run commands
 * as the build user); a file that fails the check is ignored.
 *
 *   {
 *     "workdir": "/var/lib/fester",      // logs, store, local workspaces
 *     "run_as": "fester",                // build user when started as root
 *     "projects": [{
 *       "name": "hello",
 *       "repo": "https://git.lan/hello.git", "ref": "main",   // or "dir": "/src/hello"
 *       "cache": false,                  // skip steps already built for this revision
 *       "targets": [{
 *         "name": "x86_64", "arch": "x86_64", "system": "make",
 *         "steps": [{ "name": "configure", "command": "./configure" },
 *                   { "name": "compile", "command": "make -j\"$FESTER_JOBS\"" }],
 *         // or "command": "make"  (one step called "build")
 *         "artifacts": ["hello", "dist/*.tar.*"],
 *         "nodes": ["localhost", "build-1"],   // optional: where it may run
 *         "timeout": 3600                      // seconds per step
 *       }]
 *     }]
 *   }
 */

import { existsSync, readFileSync, statSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

export interface StepConfig {
  name: string
  command: string
  deps?: string[]
}

export interface TargetConfig {
  name: string
  arch: string
  system: string
  steps: StepConfig[]
  artifacts: string[]
  nodes?: string[]
  timeout: number
}

export interface ProjectConfig {
  name: string
  repo?: string
  ref?: string
  dir?: string
  cache: boolean
  targets: TargetConfig[]
}

export interface FesterConfig {
  path: string
  loaded: boolean
  problem?: string
  workdir: string
  runAs: string | null
  projects: ProjectConfig[]
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const REF = /^[A-Za-z0-9][A-Za-z0-9._/+-]{0,127}$/
const ARTIFACT = /^[A-Za-z0-9._/*?[\]+-]{1,200}$/
const DEFAULT_TIMEOUT = 4 * 3600

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0

function defaultWorkdir(): string {
  return isRoot ? '/var/lib/fester' : join(homedir(), '.local/share/fester')
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

function parseTarget(project: string, raw: unknown, problems: string[]): TargetConfig | null {
  const t = (raw ?? {}) as Record<string, unknown>
  const name = str(t.name)
  if (!name || !NAME.test(name)) {
    problems.push(`${project}: a target has no valid name`)
    return null
  }
  let steps: StepConfig[] = []
  if (Array.isArray(t.steps)) {
    for (const s of t.steps as Record<string, unknown>[]) {
      const sn = str(s?.name)
      const cmd = str(s?.command)
      if (!sn || !NAME.test(sn) || sn === 'fetch' || !cmd) {
        problems.push(`${project}:${name}: a step needs a name (not "fetch") and a command`)
        return null
      }
      const deps = Array.isArray(s.deps) ? (s.deps as unknown[]).filter((d): d is string => typeof d === 'string') : undefined
      steps.push({ name: sn, command: cmd, deps })
    }
  } else if (str(t.command)) {
    steps = [{ name: 'build', command: str(t.command) as string }]
  }
  if (steps.length === 0) {
    problems.push(`${project}:${name}: no steps and no command`)
    return null
  }
  const names = new Set(steps.map((s) => s.name))
  if (names.size !== steps.length) {
    problems.push(`${project}:${name}: step names must be unique`)
    return null
  }
  for (const s of steps) {
    for (const d of s.deps ?? []) {
      if (d !== 'fetch' && !names.has(d)) {
        problems.push(`${project}:${name}: step ${s.name} depends on unknown step ${d}`)
        return null
      }
    }
  }
  const artifacts = Array.isArray(t.artifacts)
    ? (t.artifacts as unknown[]).filter((a): a is string => typeof a === 'string' && ARTIFACT.test(a) && !a.split('/').includes('..') && !a.startsWith('/'))
    : []
  const nodes = Array.isArray(t.nodes) ? (t.nodes as unknown[]).filter((n): n is string => typeof n === 'string') : undefined
  const timeout = Number(t.timeout)
  return {
    name,
    arch: str(t.arch) ?? '',
    system: str(t.system) ?? 'custom',
    steps,
    artifacts,
    nodes: nodes && nodes.length > 0 ? nodes : undefined,
    timeout: Number.isFinite(timeout) && timeout > 0 ? Math.min(timeout, 48 * 3600) : DEFAULT_TIMEOUT,
  }
}

function load(): FesterConfig {
  const path = process.env.FESTER_CONFIG || '/etc/sysdeck/fester.json'
  const base: FesterConfig = { path, loaded: false, workdir: defaultWorkdir(), runAs: isRoot ? 'fester' : null, projects: [] }
  if (!existsSync(path)) {
    base.problem = `no build configuration yet (${path})`
    return base
  }
  if (isRoot) {
    const st = statSync(path)
    if (st.uid !== 0 || (st.mode & 0o022) !== 0) {
      base.problem = `${path} must be owned by root and not writable by group or others; ignored`
      return base
    }
  }
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>
  } catch (err) {
    base.problem = `${path}: not valid JSON (${err instanceof Error ? err.message : String(err)})`
    return base
  }
  const problems: string[] = []
  const workdir = str(raw.workdir)
  if (workdir && workdir.startsWith('/')) base.workdir = workdir
  if (isRoot) {
    const ra = str(raw.run_as)
    if (ra) base.runAs = ra
  }
  const seen = new Set<string>()
  for (const p of Array.isArray(raw.projects) ? (raw.projects as Record<string, unknown>[]) : []) {
    const name = str(p?.name)
    if (!name || !NAME.test(name) || seen.has(name)) {
      problems.push('a project has no valid (unique) name')
      continue
    }
    const repo = str(p.repo)
    const dir = str(p.dir)
    const ref = str(p.ref)
    if (repo && /[\s'"`\\]/.test(repo)) {
      problems.push(`${name}: repo contains spaces or quotes`)
      continue
    }
    if (ref && !REF.test(ref)) {
      problems.push(`${name}: invalid ref`)
      continue
    }
    if (dir && (!dir.startsWith('/') || /['"`\\\n]/.test(dir))) {
      problems.push(`${name}: dir must be an absolute path without quotes`)
      continue
    }
    const targets = (Array.isArray(p.targets) ? p.targets : [])
      .map((t) => parseTarget(name, t, problems))
      .filter((t): t is TargetConfig => t !== null)
    if (targets.length === 0) {
      problems.push(`${name}: no usable targets`)
      continue
    }
    seen.add(name)
    base.projects.push({ name, repo, ref, dir: repo ? undefined : dir, cache: p.cache === true && !!repo, targets })
  }
  base.loaded = true
  if (problems.length > 0) base.problem = problems.join('; ')
  return base
}

let cached: FesterConfig | null = null
let cachedMtime = 0

/** Current configuration; re-read when the file changes. */
export function festerConfig(): FesterConfig {
  const path = process.env.FESTER_CONFIG || '/etc/sysdeck/fester.json'
  let mtime = 0
  try {
    mtime = statSync(path).mtimeMs
  } catch {
    /* absent */
  }
  if (!cached || mtime !== cachedMtime) {
    cached = load()
    cachedMtime = mtime
    if (cached.problem) console.error(`[fester] config: ${cached.problem}`)
  }
  return cached
}

export interface UnixUser {
  name: string
  uid: number
  gid: number
  home: string
}

/** Look up a local account (no NSS: /etc/passwd only, like the web console). */
export function unixUser(name: string): UnixUser | null {
  try {
    for (const line of readFileSync('/etc/passwd', 'utf-8').split('\n')) {
      const f = line.split(':')
      if (f[0] === name && f.length >= 7) return { name, uid: Number(f[2]), gid: Number(f[3]), home: f[5] || '/' }
    }
  } catch {
    /* no passwd */
  }
  return null
}

/** Shell single-quote. */
export function sq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}
