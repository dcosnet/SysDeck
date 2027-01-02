// SysDeck bridge — builder (real image-builder bridge, all live)
// Port of bridge/builder.py semantics: the cockpit edition detected
// installed image-builder backends (mkosi/vmdb2/archiso/live-build via
// which()), discovered their profiles from well-known config dirs, and
// could run builds. The web edition does exactly that:
//   - backends detected with REAL which() probes; a profile's build
//     runs the backend's REAL command (mkosi build / mkarchiso /
//     lb config+build / vmdb2 recipe) with a synthesized real config,
//     measures the REAL wall-clock duration, captures the REAL
//     stdout/stderr as the build log, and scans the output directory
//     for the REAL artifacts produced (real sizes via stat)
//   - sourcemage runs the distribution's own ISO builder; its targets
//     come from the root-owned /etc/sysdeck/builder.json (./sourcemage.ts)
//   - build() returns as soon as the build runs; the log goes to a file
//     and the row is completed when the process ends
//   - cancel() stops the build's whole process group, recording rc 130
//   - importHostPackages reads the REAL host package database (sorcery /
//     dpkg / pacman / rpm — whatever this host uses)
//   - profiles are the operator's workspace — never seeded
// When no builder backend is installed, build() fails honestly with
// the install hint.
import { db } from '@/lib/db'
import { ok, fail, run, which } from './shared'
import { spawn, type ChildProcess, type SpawnOptions } from 'child_process'
import { writeFile, mkdir, readdir, stat, lstat, open } from 'fs/promises'
import { existsSync } from 'fs'
import { installedSpells, outputImages, sourcemageConfig, targetProblem, type SourcemageTarget } from './sourcemage'

function failE(error: string, source: 'live' | 'hybrid' = 'live') {
  return { ...fail(error), source }
}

async function audit(action: string, detail: string) {
  await db.auditLog.create({ data: { module: 'builder', action, detail } })
}

const BACKENDS = ['sourcemage', 'mkosi', 'vmdb2', 'archiso', 'live-build'] as const

const BACKEND_BIN: Record<string, string> = {
  mkosi: 'mkosi',
  vmdb2: 'vmdb2',
  archiso: 'mkarchiso',
  'live-build': 'lb',
}

// ── validation ──────────────────────────────────────────────────────

function validName(name: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) && !name.includes('..')
}

function packageList(packages: unknown): string {
  if (typeof packages === 'string') return packages
  if (Array.isArray(packages)) return packages.map(String).join('\n')
  return ''
}

// ── real host package import (multi-manager) ─────────────────────────

async function hostPackages(): Promise<{ names: string[]; manager: string } | null> {
  const spells = await installedSpells()
  if (spells?.length) return { names: spells, manager: 'sorcery' }
  const dpkg = await run('dpkg-query', ['-W', '-f=${binary:Package}\n'], 8000)
  if (dpkg.rc === 0 && dpkg.stdout.trim()) {
    return { names: dpkg.stdout.split('\n').map((l) => l.trim()).filter(Boolean), manager: 'dpkg' }
  }
  const pacman = await run('pacman', ['-Q'], 8000)
  if (pacman.rc === 0 && pacman.stdout.trim()) {
    return { names: pacman.stdout.split('\n').map((l) => l.trim().split(' ')[0]).filter(Boolean), manager: 'pacman' }
  }
  const rpm = await run('rpm', ['-qa', '--qf', '%{NAME}\\n'], 15_000)
  if (rpm.rc === 0 && rpm.stdout.trim()) {
    return { names: rpm.stdout.split('\n').map((l) => l.trim()).filter(Boolean), manager: 'rpm' }
  }
  return null
}

// ── real build execution ─────────────────────────────────────────────

const WORK_BASE = process.env.SYSDECK_BUILD_DIR || '/var/tmp/sysdeck-build'
const PACKAGE_CAP = 5000
const LOG_TAIL = 20_000
const PROCESS_STARTED = Date.now() - process.uptime() * 1000

interface LiveBuild {
  proc: ChildProcess | null
  cancelled: boolean
  timedOut: boolean
}
/** builds of this console process: buildId → state */
const liveBuilds = new Map<string, LiveBuild>()

const logPath = (buildId: string) => `${WORK_BASE}/${buildId}/build.log`

/** The work folder is private: refuse one that somebody else prepared. */
async function prepareWorkRoot(buildId: string): Promise<string> {
  await mkdir(WORK_BASE, { recursive: true, mode: 0o700 })
  const st = await lstat(WORK_BASE)
  if (!st.isDirectory() || st.uid !== (process.getuid?.() ?? 0) || (st.mode & 0o022) !== 0) {
    throw new Error(`${WORK_BASE} must be a folder of the console's own account, not writable by others`)
  }
  const dir = `${WORK_BASE}/${buildId}`
  await mkdir(dir, { mode: 0o700 })
  return dir
}

/** Last part of a build's log file. */
async function logTail(buildId: string, max = LOG_TAIL): Promise<string> {
  try {
    const fh = await open(logPath(buildId), 'r')
    try {
      const { size } = await fh.stat()
      const buf = Buffer.alloc(Math.min(size, max))
      await fh.read(buf, 0, buf.length, size - buf.length)
      return buf.toString('utf-8')
    } finally {
      await fh.close()
    }
  } catch {
    return ''
  }
}

/** Stop a build with everything it started; what ignores TERM is killed. */
function stopBuild(live: LiveBuild) {
  const pid = live.proc?.pid
  if (!pid) return
  const send = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig)
    } catch {
      /* already gone */
    }
  }
  send('SIGTERM')
  // the group can outlive its leader, so this also runs after it exited
  setTimeout(() => send('SIGKILL'), 30_000).unref()
}

interface BuildJob {
  buildId: string
  backend: string
  profileName: string
  packages: string[]
  base: string | null
  target: SourcemageTarget | null
}

/** Run one build to its end and complete its row. Never rejects. */
async function runBuild(job: BuildJob, live: LiveBuild): Promise<void> {
  const { buildId, target } = job
  const t0 = Date.now()
  let rc = 1
  let note = ''
  let artifacts: { path: string; sizeBytes: number }[] = []
  try {
    const workRoot = await prepareWorkRoot(buildId)
    const log = await open(logPath(buildId), 'a', 0o600)
    try {
      if (live.cancelled) throw new Error('cancelled before it started')
      // a list: the image is made of these spells; none: of the whole root
      const listFile = target && job.packages.length ? `${workRoot}/spells.list` : null
      if (listFile) await writeFile(listFile, job.packages.join('\n') + '\n', { mode: 0o600 })
      const opts: SpawnOptions = { stdio: ['ignore', log.fd, log.fd], detached: true }
      const proc = target
        ? spawn(target.command[0], target.command.slice(1), {
            ...opts,
            cwd: target.cwd,
            env: {
              PATH: '/usr/sbin:/usr/bin:/sbin:/bin',
              HOME: process.env.HOME ?? '/root',
              LC_ALL: 'C',
              NODE_ENV: process.env.NODE_ENV,
              ...target.env,
              ...(listFile ? { SPELLS_FILE: listFile, IMAGE_NAME: job.profileName } : {}),
            },
          })
        : await spawnCommand(job.backend, job.profileName, job.packages, job.base, workRoot, opts)
      live.proc = proc
      if (live.cancelled) stopBuild(live)
      rc = await new Promise<number>((resolve) => {
        const timer = setTimeout(() => {
          live.timedOut = true
          stopBuild(live)
        }, target?.timeoutMs ?? BUILD_TIMEOUT_MS)
        timer.unref()
        proc.on('error', (err) => {
          clearTimeout(timer)
          note = `could not start: ${err.message}`
          resolve(127)
        })
        proc.on('close', (code) => {
          clearTimeout(timer)
          resolve(code ?? 1)
        })
      })
    } finally {
      await log.close()
    }
    // mtimes can be a little coarser than Date.now()
    artifacts = target ? await outputImages(target.output, t0 - 2000) : await scanArtifacts(workRoot)
  } catch (err) {
    note = err instanceof Error ? err.message : String(err)
  }
  if (live.cancelled) {
    rc = 130
    note = 'cancelled'
  } else if (live.timedOut) {
    rc = 124
    note = 'stopped: time limit reached'
  } else if (rc === 0 && target && artifacts.length === 0) {
    rc = 1
    note = `the builder finished, but there is no new image in ${target.output.join(' or ')}`
  }
  const durationMs = Date.now() - t0
  const state = rc === 0 ? 'succeeded' : 'failed'
  try {
    const log = [await logTail(buildId, 200_000), note && `[sysdeck] ${note}`].filter(Boolean).join('\n')
    if (artifacts.length) {
      await db.sdArtifact.createMany({ data: artifacts.map((a) => ({ buildId, path: a.path, sizeBytes: a.sizeBytes })) })
    }
    await db.sdBuild.update({
      where: { buildId },
      data: { state, rc, durationMs: Math.min(durationMs, 2_147_483_647), finishedAt: new Date(), log },
    })
    await audit(
      'build',
      `${buildId} ${state} in ${(durationMs / 1000).toFixed(1)}s (rc=${rc}${note ? `, ${note}` : ''}) — ${artifacts.length} artifact(s), log ${logPath(buildId)}`,
    )
  } catch (err) {
    console.error(`[builder] ${buildId}: could not record the result: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    liveBuilds.delete(buildId)
  }
}

/** Once per console process: close rows still "running" from before it
 *  started, since nobody is left to complete them. */
let staleClosed: Promise<unknown> | null = null
function closeStale(): Promise<unknown> {
  staleClosed ??= db.sdBuild
    .updateMany({
      where: { state: { in: ['queued', 'running'] }, startedAt: { lt: new Date(PROCESS_STARTED) } },
      data: {
        state: 'failed',
        rc: 1,
        finishedAt: new Date(),
        log: '[sysdeck] the console was restarted during this build, so its result is unknown; the builder itself may have continued',
      },
    })
    .catch((err) => {
      staleClosed = null
      throw err
    })
  return staleClosed
}

const BUILD_TIMEOUT_MS = 12 * 3_600_000

async function spawnCommand(backend: string, profileName: string, packages: string[], base: string | null, workRoot: string, opts: SpawnOptions): Promise<ChildProcess> {
  switch (backend) {
    case 'mkosi': {
      // real mkosi profile dir + real `mkosi build`
      const conf = [
        '[Distribution]',
        'Distribution=arch',
        'Release=rolling',
        '',
        '[Output]',
        `Output=${profileName}`,
        '',
        '[Packages]',
        ...packages.map((p) => `Packages=${p}`),
      ].join('\n')
      const dir = `${workRoot}/profile`
      await mkdir(dir, { recursive: true })
      await writeFile(`${dir}/mkosi.conf`, conf + '\n')
      return spawn('mkosi', ['build'], { ...opts, cwd: dir })
    }
    case 'archiso': {
      const releng = existsSync('/usr/share/archiso/configs/releng') ? '/usr/share/archiso/configs/releng' : base ?? '/usr/share/archiso/configs/releng'
      return spawn('mkarchiso', ['-v', '-w', `${workRoot}/work`, '-o', `${workRoot}/out`, releng], opts)
    }
    case 'live-build': {
      return spawn('sh', ['-c', 'lb config && lb build'], { ...opts, cwd: workRoot })
    }
    default: {
      // vmdb2 — real recipe file
      const recipe = [
        '---',
        `image: ${workRoot}/${profileName}.img`,
        'size: 4 GiB',
        'partition-table: gpt',
        '',
        'devices:',
        '  rootdisk:',
        '    type: disk',
        '',
        'partitions:',
        '  root:',
        '    type: partition',
        '    device: rootdisk',
        '    start: 0%',
        '    end: 100%',
        '',
        'mounts:',
        '  root:',
        '    partition: root',
        '',
        'filesystems:',
        '  root:',
        '    type: ext4',
        '    mount: root',
        '',
        'actions:',
        '  - action: debootstrap',
        '    suite: bookworm',
        ...(packages.length ? ['    packages:', ...packages.map((p) => `      - ${p}`)] : []),
      ].join('\n')
      const file = `${workRoot}/recipe.vmdb2`
      await writeFile(file, recipe + '\n')
      return spawn('vmdb2', [file, '--output', `${workRoot}/${profileName}.img`], opts)
    }
  }
}

/** scan the work dir for REAL artifacts produced (files > 1 MiB) */
async function scanArtifacts(workRoot: string): Promise<{ path: string; sizeBytes: number }[]> {
  const out: { path: string; sizeBytes: number }[] = []
  async function walk(d: string, depth: number): Promise<void> {
    if (depth > 3) return
    let entries: string[]
    try {
      entries = await readdir(d)
    } catch {
      return
    }
    for (const e of entries) {
      const full = `${d}/${e}`
      try {
        const s = await stat(full)
        if (s.isDirectory()) await walk(full, depth + 1)
        else if (s.size > 1024 * 1024) out.push({ path: full, sizeBytes: s.size })
      } catch {
        continue
      }
    }
  }
  await walk(workRoot, 0)
  return out.sort((a, b) => b.sizeBytes - a.sizeBytes).slice(0, 8)
}

// ── commands ────────────────────────────────────────────────────────

export const commands = {
  summary: async () => {
    const [profiles, builds] = await Promise.all([db.sdProfile.count(), db.sdBuild.count()])
    await closeStale()
    const sm = sourcemageConfig()
    const installed: string[] = sm.targets.length ? ['sourcemage'] : []
    for (const backend of BACKENDS) {
      if (BACKEND_BIN[backend] && (await which(BACKEND_BIN[backend]))) installed.push(backend)
    }
    return ok(
      {
        profiles,
        builds,
        backendsInstalled: installed,
        sourcemageTargets: sm.targets.map((t) => t.name),
        sourcemageProblem: sm.problem,
      },
      'live',
      installed.length
        ? `real backend detection (which): ${installed.join(', ')} — builds execute for real`
        : `no image-builder backend: ${sm.problem ?? ''}; mkosi, vmdb2, mkarchiso and lb are not installed either`,
    )
  },

  profiles: async () => {
    const rows = await db.sdProfile.findMany({ orderBy: { name: 'asc' } })
    return ok(
      {
        profiles: rows.map((p) => ({
          ...p,
          packageCount: p.packages.split('\n').filter((l) => l.trim()).length,
          packages: p.packages.split('\n').filter((l) => l.trim()).slice(0, 20),
        })),
        count: rows.length,
      },
      'live',
      'operator profiles (created here — never seeded); package list truncated to 20 per profile in this view',
    )
  },

  create: async (args: Record<string, unknown>) => {
    const name = String(args.name ?? '').trim()
    const backend = String(args.backend ?? '').trim()
    const packages = packageList(args.packages)
    if (!name) return failE('name is required')
    if (!validName(name)) return failE(`invalid profile name '${name}' — no slashes, no '..', alphanumerics/dots/dashes/underscores only`)
    if (!BACKENDS.includes(backend as (typeof BACKENDS)[number])) return failE(`backend must be one of: ${BACKENDS.join(', ')}`)
    const target = backend === 'sourcemage' ? String(args.target ?? '').trim() : null
    if (target !== null) {
      const sm = sourcemageConfig()
      if (!sm.targets.some((t) => t.name === target)) {
        return failE(target ? `no image target '${target}' in ${sm.path}` : (sm.problem ?? 'choose an image target'))
      }
    }
    const existing = await db.sdProfile.findUnique({ where: { name } })
    if (existing) return failE(`profile '${name}' already exists`)
    // base: the image target for sourcemage, the copied profile otherwise
    const row = await db.sdProfile.create({ data: { name, backend, base: target, packages } })
    await audit('create', `profile ${name} (backend ${backend}, ${packages ? `${packages.split('\n').length} packages` : 'no packages'})`)
    return ok({ profile: row, created: true }, 'live')
  },

  copy: async (args: Record<string, unknown>) => {
    const src = String(args.src ?? '').trim()
    const name = String(args.name ?? '').trim()
    if (!src) return failE('src is required')
    if (!name) return failE('name is required')
    if (!validName(name)) return failE(`invalid profile name '${name}' — no slashes, no '..', alphanumerics/dots/dashes/underscores only`)
    const source = await db.sdProfile.findUnique({ where: { name: src } })
    if (!source) return failE(`source profile '${src}' not found`)
    if (await db.sdProfile.findUnique({ where: { name } })) return failE(`profile '${name}' already exists`)
    const row = await db.sdProfile.create({
      data: { name, backend: source.backend, base: source.backend === 'sourcemage' ? source.base : source.name, packages: source.packages },
    })
    await audit('copy', `profile ${src} → ${name} (copied backend + ${source.packages.split('\n').filter((l) => l.trim()).length} packages)`)
    return ok({ profile: row, copiedFrom: src }, 'live')
  },

  delete: async (args: Record<string, unknown>) => {
    const name = String(args.name ?? '').trim()
    if (!name) return failE('name is required')
    const profile = await db.sdProfile.findUnique({ where: { name } })
    if (!profile) return failE(`profile '${name}' not found`)
    const builds = await db.sdBuild.findMany({ where: { profile: name }, include: { artifacts: true } })
    if (builds.some((b) => liveBuilds.has(b.buildId))) return failE(`a build of '${name}' is running; cancel it first`)
    for (const b of builds) {
      await db.sdArtifact.deleteMany({ where: { buildId: b.buildId } })
    }
    await db.sdBuild.deleteMany({ where: { profile: name } })
    await db.sdProfile.delete({ where: { name } })
    await audit('delete', `profile ${name} deleted (cascaded ${builds.length} builds + ${builds.reduce((s, b) => s + b.artifacts.length, 0)} artifacts)`)
    return ok({ deleted: { name, builds: builds.length } }, 'live')
  },

  importHostPackages: async (args: Record<string, unknown>) => {
    const profile = String(args.profile ?? '').trim()
    const mode = String(args.mode ?? 'append')
    const dryRun = args.dryRun === true
    if (!profile) return failE('profile is required')
    if (!['append', 'replace'].includes(mode)) return failE("mode must be 'append' or 'replace'")
    const row = await db.sdProfile.findUnique({ where: { name: profile } })
    if (!row) return failE(`profile '${profile}' not found`)
    const host = await hostPackages()
    if (!host) return failE('no package database available on this host (probed sorcery, dpkg, pacman, rpm)')
    const count = host.names.length
    if (!dryRun) {
      const current = row.packages.split('\n').map((l) => l.trim()).filter(Boolean)
      let merged: string[]
      if (mode === 'append') {
        const seen = new Set(current)
        merged = [...current, ...host.names.filter((p) => !seen.has(p))]
      } else {
        merged = host.names
      }
      const capped = merged.slice(0, PACKAGE_CAP)
      await db.sdProfile.update({ where: { name: profile }, data: { packages: capped.join('\n') } })
      await db.sdKv.upsert({
        where: { key: 'builder.packageTotals' },
        create: {
          key: 'builder.packageTotals',
          value: JSON.stringify({ [profile]: { total: merged.length, source: host.manager, mode, ts: new Date().toISOString() } }),
        },
        update: {
          value: JSON.stringify({
            ...(JSON.parse((await db.sdKv.findUnique({ where: { key: 'builder.packageTotals' } }))?.value ?? '{}') as Record<string, unknown>),
            [profile]: { total: merged.length, source: host.manager, mode, ts: new Date().toISOString() },
          }),
        },
      })
      await audit('importHostPackages', `profile ${profile} ${mode} — ${count} host packages (${host.manager}), stored ${capped.length}`)
    } else {
      await audit('importHostPackages', `profile ${profile} ${mode} dry-run — ${count} host packages would be merged`)
    }
    return ok(
      { count, source: host.manager, mode, profile, dryRun, sample: host.names.slice(0, 20) },
      'live',
      dryRun ? 'dry run — no changes written' : `merged the real ${host.manager} list (the profile holds at most ${PACKAGE_CAP} names; full total kept in SdKv)`,
    )
  },

  build: async (args: Record<string, unknown>) => {
    const profileName = String(args.profile ?? '').trim()
    if (!profileName) return failE('profile is required')
    const profile = await db.sdProfile.findUnique({ where: { name: profileName } })
    if (!profile) return failE(`profile '${profileName}' not found`)
    const packages = profile.packages.split('\n').map((l) => l.trim()).filter(Boolean)
    let target: SourcemageTarget | null = null
    if (profile.backend === 'sourcemage') {
      const sm = sourcemageConfig()
      target = sm.targets.find((t) => t.name === profile.base) ?? null
      if (!target) return failE(`no image target '${profile.base ?? ''}' in ${sm.path}${sm.problem ? ` (${sm.problem})` : ''}`)
      const problem = await targetProblem(target, packages)
      if (problem) return failE(problem)
    } else {
      const bin = BACKEND_BIN[profile.backend] ?? profile.backend
      if (!(await which(bin))) {
        return failE(
          `backend '${profile.backend}' (${bin}) is not installed on this host, and it builds Arch or Debian images only — on Source Mage use the sourcemage backend`,
          'hybrid',
        )
      }
    }
    await closeStale()
    // image builds fill disks and share loop devices, locks and ports
    const other = [...liveBuilds.keys()][0]
    if (other) return failE(`build '${other}' is still running; one image build at a time`)
    const ts = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)
    const buildId = `${profileName}-${ts}`
    const live: LiveBuild = { proc: null, cancelled: false, timedOut: false }
    liveBuilds.set(buildId, live)
    try {
      await db.sdBuild.create({ data: { buildId, profile: profileName, backend: profile.backend, state: 'running' } })
    } catch (err) {
      liveBuilds.delete(buildId)
      throw err
    }
    await audit('build', `${buildId} started${target ? ` (${target.command.join(' ')})` : ''}`)
    void runBuild({ buildId, backend: profile.backend, profileName, packages, base: profile.base, target }, live)
    return ok({ buildId, state: 'running', log: logPath(buildId) }, 'live', 'the build runs in the background; its row is completed when it ends')
  },

  builds: async () => {
    await closeStale()
    const rows = await db.sdBuild.findMany({ orderBy: { startedAt: 'desc' }, take: 50, include: { artifacts: true } })
    // the list is polled: only the end of each log (the whole one is in logFile)
    for (const r of rows) r.log = r.state === 'running' ? await logTail(r.buildId) : r.log.slice(-LOG_TAIL)
    return ok({ builds: rows.map((r) => ({ ...r, logFile: logPath(r.buildId) })), count: rows.length }, 'live', rows.length ? 'real build history (every row was a real backend run)' : 'no builds yet — run one from a profile')
  },

  cancel: async (args: Record<string, unknown>) => {
    const buildId = String(args.buildId ?? '').trim()
    if (!buildId) return failE('buildId is required')
    const live = liveBuilds.get(buildId)
    if (!live) return failE(`build '${buildId}' is not currently running`)
    live.cancelled = true
    stopBuild(live)
    await audit('cancel', `${buildId} cancelled — its process group was told to stop`)
    return ok({ buildId, state: 'failed', rc: 130 }, 'live', 'the build is being stopped; what has not ended after 30 s is killed')
  },

  artifacts: async (args: Record<string, unknown>) => {
    const profile = String(args.profile ?? '').trim()
    if (!profile) return failE('profile is required')
    const builds = await db.sdBuild.findMany({ where: { profile }, orderBy: { startedAt: 'desc' }, include: { artifacts: true } })
    const artifacts = builds.flatMap((b) => b.artifacts.map((a) => ({ ...a, buildId: b.buildId, state: b.state })))
    return ok({ profile, artifacts, count: artifacts.length, builds: builds.length }, 'live')
  },

  deleteArtifact: async (args: Record<string, unknown>) => {
    const id = String(args.id ?? '').trim()
    if (!id) return failE('id is required')
    const artifact = await db.sdArtifact.findUnique({ where: { id } })
    if (!artifact) return failE('artifact not found')
    // delete the REAL file too when it still exists
    // (only in the builder's own folders: a release that a sourcemage target
    // published elsewhere stays, and only its record goes)
    const own = artifact.path.startsWith(`${WORK_BASE}/`)
    if (own && existsSync(artifact.path)) await run('rm', ['-f', artifact.path], 60_000)
    await db.sdArtifact.delete({ where: { id } })
    await audit('deleteArtifact', `${artifact.path} (${(artifact.sizeBytes / (1024 * 1024)).toFixed(1)} MiB) ${own ? 'deleted' : 'record removed, file kept'}`)
    return ok({ deleted: { id, path: artifact.path }, fileKept: !own }, 'live')
  },

  clearArtifacts: async (args: Record<string, unknown>) => {
    const profile = String(args.profile ?? '').trim()
    if (!profile) return failE('profile is required')
    const builds = await db.sdBuild.findMany({ where: { profile }, select: { buildId: true } })
    const removed = await db.sdArtifact.deleteMany({
      where: { buildId: { in: builds.map((b) => b.buildId) } },
    })
    await audit('clearArtifacts', `profile ${profile} — ${removed.count} artifact(s) removed`)
    return ok({ profile, removed: removed.count }, 'live')
  },
}
