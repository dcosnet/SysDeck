/**
 * Fester PipelineEngine — port of backend/pipeline/engine.py, executing
 * for real.
 *
 * A build is the step DAG of one or more targets of a configured project
 * (targets.ts). Each target runs on ONE node, chosen by the weighted
 * scheduler when its first step is ready (its workspace lives there), and
 * holds one job slot of that node until it finishes; different targets run
 * in parallel on different nodes. When no eligible node has a free slot the
 * target waits.
 *
 * For each step:
 *   1. debugger gate (pause / step)
 *   2. cache check (projects with "cache": true): skip when the last run of
 *      this step in this workspace succeeded for the same source revision
 *   3. run it (runner.ts): local bash or ssh, real exit code, log file,
 *      timeout, retries on non-zero exit
 *   4. failure: failure event with the exit code and the last output lines;
 *      downstream steps are skipped
 * After a target's last step: sha256 + size of its configured artifacts.
 */

import { createHash } from 'crypto'
import { join } from 'path'
import type { EventBus } from './events'
import type { Store } from './store'
import type { NodeRegistry, NodeConfig } from './nodes'
import { chooseBestNode } from './scheduler'
import { sleep } from './clock'
import { festerConfig, sq, type ProjectConfig, type TargetConfig } from './config'
import { findProject, findTarget, projects, stepsFor, type PlannedStep } from './targets'
import { buildUser, capture, ensureUserDir, runStep } from './runner'

export interface ActionNode {
  name: string
  step: string
  target: string
  fetch: boolean
  command: string
  deps: string[]
  state: 'pending' | 'scheduled' | 'running' | 'retry' | 'done' | 'failed' | 'skipped' | 'cancelled'
  node?: string
  score?: number
  reason?: string
  cacheHit?: boolean
  startedAt?: number
  endedAt?: number
  durationMs?: number
  attempts?: number
  rc?: number
  output?: string[]
  log?: string
}

interface TargetRun {
  cfg: TargetConfig
  node?: string
  slotHeld: boolean
  rev?: string
  outputs?: { path: string; sha256: string; bytes: number; node: string }[]
  placing?: Promise<string | null>
}

export interface BuildRun {
  buildId: string
  project: string
  projectCfg: ProjectConfig
  targets: string[]
  tr: Map<string, TargetRun>
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  actions: Map<string, ActionNode>
  criticalPathMs?: number
  startedAt: number
  finishedAt?: number
  cancelRequested: boolean
  abort: AbortController
  paused: boolean
  stepMode: boolean
  retries: number
  noCache: boolean
  user: string
  gateWaiters: { action: string; gate: number; resolve: () => void }[]
  stepTickets: number
  actionPasses: Map<string, number>
}

/** gates per action: 1 = pre-schedule, 2 = pre-run (re-entered per retry attempt) */
const TOTAL_GATES = 2
const KEEP_FINISHED = 30

export class BuildError extends Error {}

function sha(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

function logName(action: string): string {
  return action.replace(/[^A-Za-z0-9._+-]/g, '_') + '.log'
}

export class FesterEngine {
  private runs = new Map<string, BuildRun>()
  private policyOverrides = new Map<string, 'preferred' | 'avoid'>()

  constructor(private bus: EventBus, private store: Store, private nodes: NodeRegistry) {}

  // ── build lifecycle ────────────────────────────────────────────

  startBuild(project: string, targets: string[], opts: { noCache?: boolean; retries?: number; user?: string } = {}): string {
    const pc = findProject(project)
    if (!pc) throw new BuildError(`unknown project ${project}`)
    const uniq = [...new Set(targets)]
    const tcs = uniq.map((t) => findTarget(pc, t))
    const missing = uniq.filter((_, i) => !tcs[i])
    if (missing.length > 0) throw new BuildError(`unknown target(s) for ${project}: ${missing.join(', ')}`)
    const bu = buildUser()
    if (bu.problem) throw new BuildError(bu.problem)

    const buildId = `${project}-${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36).padStart(2, '0')}`
    const actions = new Map<string, ActionNode>()
    const tr = new Map<string, TargetRun>()
    for (const tc of tcs as TargetConfig[]) {
      tr.set(tc.name, { cfg: tc, slotHeld: false })
      for (const s of stepsFor(pc, tc)) actions.set(s.name, this.newAction(s))
    }

    const run: BuildRun = {
      buildId,
      project,
      projectCfg: pc,
      targets: uniq,
      tr,
      state: 'queued',
      actions,
      startedAt: Date.now(),
      cancelRequested: false,
      abort: new AbortController(),
      paused: false,
      stepMode: false,
      retries: Math.max(0, Math.min(3, Math.trunc(opts.retries ?? 0) || 0)),
      noCache: opts.noCache === true,
      user: opts.user ?? 'unknown',
      gateWaiters: [],
      stepTickets: 0,
      actionPasses: new Map(),
    }
    this.runs.set(buildId, run)
    this.prune()

    this.bus.emit({
      type: 'pipeline_update',
      timestamp: now(),
      build_id: buildId,
      state: 'queued',
      target: project,
      meta: { targets: uniq, actions: actions.size, retries: run.retries, started_by: run.user },
    })
    void this.store.createBuild(buildId, project, uniq, { meta: { started_by: run.user, no_cache: run.noCache } })
    void this.store.updateBuild(buildId, { state: 'running', actions_total: actions.size })
    run.state = 'running'
    console.log(`[fester] build ${buildId} started by ${run.user}: ${project} [${uniq.join(', ')}]`)

    void this.executeRun(run).catch((err) => console.error(`[fester] build ${buildId} crashed`, err))
    return buildId
  }

  private newAction(s: PlannedStep): ActionNode {
    return { name: s.name, step: s.step, target: s.target, fetch: s.fetch, command: s.command, deps: s.deps, state: 'pending' }
  }

  cancelBuild(buildId: string): boolean {
    const run = this.runs.get(buildId)
    if (!run || run.state !== 'running') return false
    run.cancelRequested = true
    run.abort.abort()
    this.releaseGates(run)
    return true
  }

  /** Service shutdown: cancel every running build (kills its step processes). */
  cancelAll(): number {
    let n = 0
    for (const r of this.runs.values()) if (this.cancelBuild(r.buildId)) n += 1
    return n
  }

  setPolicy(node: string, value: string | null): boolean {
    if (!this.nodes.get(node)) return false
    if (value === 'preferred' || value === 'avoid') this.policyOverrides.set(node, value)
    else this.policyOverrides.delete(node)
    return true
  }

  policyList(): { key: string; value: string }[] {
    return [...this.policyMap().entries()].map(([k, v]) => ({ key: `node:${k}`, value: v }))
  }

  catalog() {
    return projects()
  }

  logPath(buildId: string, action: string): string {
    return join(festerConfig().workdir, 'logs', buildId, logName(action))
  }

  // ── debugger hooks ─────────────────────────────────────────────

  debuggerCommand(buildId: string, command: string): { ok: boolean; command: string; buildId: string; state?: string; error?: string } {
    const run = this.runs.get(buildId)
    if (!run || run.state !== 'running') return { ok: false, command, buildId, error: 'build not found or already finished' }
    switch (command) {
      case 'pause':
        run.paused = true
        run.stepMode = false
        run.stepTickets = 0
        run.actionPasses.clear()
        this.bus.emit({ type: 'debug', timestamp: now(), build_id: buildId, state: 'paused', reason: 'steps already running finish; new steps wait' })
        return { ok: true, command, buildId, state: 'paused' }
      case 'resume':
        this.releaseGates(run)
        this.bus.emit({ type: 'debug', timestamp: now(), build_id: buildId, state: 'resumed' })
        return { ok: true, command, buildId, state: 'resumed' }
      case 'step': {
        run.stepMode = true
        const head = run.gateWaiters.shift()
        if (head) {
          run.actionPasses.set(head.action, (run.actionPasses.get(head.action) ?? 0) + (TOTAL_GATES - head.gate + 1))
          head.resolve()
        } else {
          run.stepTickets += 1
        }
        this.bus.emit({ type: 'debug', timestamp: now(), build_id: buildId, state: 'step' })
        return { ok: true, command, buildId, state: 'step' }
      }
      default:
        return { ok: false, command, buildId, error: `unknown debugger command: ${command}` }
    }
  }

  buildState(buildId: string) {
    const run = this.runs.get(buildId)
    if (!run) return null
    return {
      build_id: buildId,
      project: run.project,
      targets: run.targets,
      state: run.state,
      started_by: run.user,
      actions: [...run.actions.values()].map((a) => ({ ...a, output: a.output ? a.output.slice(-40) : undefined })),
      placement: Object.fromEntries([...run.tr.entries()].map(([t, r]) => [t, { node: r.node ?? null, rev: r.rev ?? null, outputs: r.outputs ?? [] }])),
      critical_path_ms: run.criticalPathMs,
      paused: run.paused,
      step_mode: run.stepMode,
      started_at: run.startedAt / 1000,
      finished_at: run.finishedAt ? run.finishedAt / 1000 : undefined,
    }
  }

  listBuilds() {
    return [...this.runs.values()].map((r) => ({
      build_id: r.buildId,
      project: r.project,
      targets: r.targets,
      state: r.state,
      actions: r.actions.size,
      started_at: r.startedAt / 1000,
      started_by: r.user,
    }))
  }

  private prune() {
    const finished = [...this.runs.values()].filter((r) => r.state !== 'running' && r.state !== 'queued')
    for (const r of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) this.runs.delete(r.buildId)
  }

  // ── the executor ───────────────────────────────────────────────

  private async executeRun(run: BuildRun): Promise<void> {
    this.bus.emit({ type: 'pipeline_update', timestamp: now(), build_id: run.buildId, state: 'running', meta: { actions: run.actions.size, retries: run.retries } })

    // Event-driven DAG walk: start every ready step as soon as its deps are
    // done (not in lock-step waves: a long compile on one target must not
    // hold up the next step of another).
    const inflight = new Map<string, Promise<void>>()
    for (;;) {
      if (!run.cancelRequested) {
        for (const a of this.readyActions(run)) {
          if (inflight.has(a.name)) continue
          a.state = 'scheduled'
          const p = this.executeAction(run, a)
            .catch((err) => {
              a.state = 'failed'
              a.reason = `internal error: ${err instanceof Error ? err.message : String(err)}`
              console.error(`[fester] ${run.buildId} ${a.name}`, err)
            })
            .finally(() => {
              inflight.delete(a.name)
              void this.finishTargetIfDone(run, a.target)
            })
          inflight.set(a.name, p)
        }
        // targets whose remaining steps were just skipped give their slot back
        for (const t of run.tr.keys()) void this.finishTargetIfDone(run, t)
      }
      if (inflight.size === 0) break
      await Promise.race(inflight.values())
    }

    for (const a of run.actions.values()) {
      if (a.state !== 'pending') continue
      a.state = run.cancelRequested ? 'cancelled' : 'skipped'
      a.reason = run.cancelRequested ? 'build cancelled' : 'dependency cycle in the build config'
      this.bus.emit({ type: 'task_update', timestamp: now(), build_id: run.buildId, action: a.name, state: a.state, reason: a.reason })
    }
    for (const t of run.tr.keys()) await this.finishTargetIfDone(run, t)

    run.finishedAt = Date.now()
    run.criticalPathMs = this.computeCriticalPath(run)
    const list = [...run.actions.values()]
    const failed = list.some((a) => a.state === 'failed')
    const cancelled = run.cancelRequested || list.some((a) => a.state === 'cancelled')
    run.state = cancelled ? 'cancelled' : failed ? 'failed' : 'succeeded'

    const done = list.filter((a) => a.state === 'done').length
    const failedCount = list.filter((a) => a.state === 'failed').length
    const cacheHits = list.filter((a) => a.cacheHit).length
    const outputs = [...run.tr.values()].flatMap((t) => t.outputs ?? [])
    const placement = Object.fromEntries([...run.tr.entries()].map(([t, r]) => [t, { node: r.node ?? null, rev: r.rev ?? null }]))

    void this.store.updateBuild(run.buildId, {
      state: run.state,
      finished_at: run.finishedAt / 1000,
      actions_done: done,
      actions_failed: failedCount,
      cache_hits: cacheHits,
      critical_path_ms: run.criticalPathMs,
      rc: run.state === 'succeeded' ? 0 : 1,
      meta: JSON.stringify({ started_by: run.user, no_cache: run.noCache, placement, outputs }),
    })
    this.bus.emit({
      type: 'pipeline_update',
      timestamp: now(),
      build_id: run.buildId,
      state: run.state,
      meta: { actions: run.actions.size, done, failed: failedCount, cache_hits: cacheHits, critical_path_ms: run.criticalPathMs, outputs, placement },
    })
    console.log(`[fester] build ${run.buildId} ${run.state} (${done}/${run.actions.size} steps done, ${failedCount} failed)`)
    this.prune()
  }

  private readyActions(run: BuildRun): ActionNode[] {
    const out: ActionNode[] = []
    for (const a of run.actions.values()) {
      if (a.state !== 'pending') continue
      const deps = a.deps.map((d) => run.actions.get(d))
      if (deps.some((d) => d && (d.state === 'failed' || d.state === 'cancelled' || d.state === 'skipped'))) {
        a.state = 'skipped'
        a.reason = 'upstream failed'
        this.bus.emit({ type: 'task_update', timestamp: now(), build_id: run.buildId, action: a.name, state: 'skipped', reason: 'upstream failed' })
      } else if (deps.every((d) => d && d.state === 'done')) {
        out.push(a)
      }
    }
    return out
  }

  /** Pick the node for a target (once) and take one of its job slots. */
  private placeTarget(run: BuildRun, t: TargetRun): Promise<string | null> {
    if (t.node) return Promise.resolve(t.node)
    if (!t.placing) {
      t.placing = (async () => {
        let announced = false
        for (;;) {
          if (run.cancelRequested) return null
          const decision = chooseBestNode(this.nodes.all(), this.policyMap(), t.cfg.nodes)
          if (decision) {
            const st = this.nodes.get(decision.node)
            this.nodes.update(decision.node, { active_jobs: (st?.active_jobs ?? 0) + 1 })
            t.node = decision.node
            t.slotHeld = true
            this.bus.emit({
              type: 'task_update',
              timestamp: now(),
              build_id: run.buildId,
              target: t.cfg.name,
              state: 'placed',
              node: decision.node,
              score: decision.score,
              reason: decision.reason,
              meta: { scores: decision.scores, target: t.cfg.name },
            })
            return decision.node
          }
          if (!announced) {
            announced = true
            const allowed = t.cfg.nodes ? ` (allowed: ${t.cfg.nodes.join(', ')})` : ''
            this.bus.emit({ type: 'debug', timestamp: now(), build_id: run.buildId, state: 'waiting', target: t.cfg.name, reason: `no online node with a free job slot${allowed}; waiting` })
          }
          await sleep(1000)
        }
      })()
    }
    return t.placing
  }

  private async finishTargetIfDone(run: BuildRun, target: string): Promise<void> {
    const t = run.tr.get(target)
    if (!t || !t.slotHeld) return
    const acts = [...run.actions.values()].filter((a) => a.target === target)
    if (acts.some((a) => a.state === 'pending' || a.state === 'scheduled' || a.state === 'running' || a.state === 'retry')) return
    t.slotHeld = false
    const node = t.node as string
    try {
      if (acts.every((a) => a.state === 'done') && t.cfg.artifacts.length > 0) {
        t.outputs = await this.hashArtifacts(run, t, node)
        this.bus.emit({ type: 'cache_update', timestamp: now(), build_id: run.buildId, target, node, state: 'artifacts', meta: { outputs: t.outputs } })
      }
    } finally {
      const st = this.nodes.get(node)
      this.nodes.update(node, { active_jobs: Math.max(0, (st?.active_jobs ?? 1) - 1) })
    }
  }

  private workspace(run: BuildRun, cfg: NodeConfig, target: string): { ws: string; src: string } {
    const base = cfg.local ? join(festerConfig().workdir, 'work') : (cfg.workdir ?? 'fester-work')
    const ws = `${base}/${run.project}/${target}`
    return { ws, src: run.projectCfg.dir ?? `${ws}/src` }
  }

  private fetchScript(run: BuildRun, ws: string): string {
    const p = run.projectCfg
    const repo = sq(p.repo as string)
    const ref = p.ref ? sq(p.ref) : 'HEAD'
    const branch = p.ref ? ` --branch ${sq(p.ref)}` : ''
    return [
      `mkdir -p ${sq(ws)} && cd ${sq(ws)} || exit 97`,
      `if [ -d src/.git ]; then`,
      `  git -C src remote set-url origin ${repo} && git -C src fetch --depth 1 origin ${ref} && git -C src checkout -q --force FETCH_HEAD || exit $?`,
      `else`,
      `  rm -rf src && git clone --depth 1${branch} ${repo} src || exit $?`,
      `fi`,
      `echo "FESTER_REV=$(git -C src rev-parse HEAD)"`,
    ].join('\n')
  }

  private async executeAction(run: BuildRun, action: ActionNode): Promise<void> {
    await this.gate(run, action, 1)
    if (run.cancelRequested) return this.markCancelled(run, action)

    const t = run.tr.get(action.target) as TargetRun
    const nodeName = await this.placeTarget(run, t)
    if (!nodeName || run.cancelRequested) return this.markCancelled(run, action)
    const cfg = this.nodes.config(nodeName) as NodeConfig
    const st = this.nodes.get(nodeName)
    action.node = nodeName
    action.score = st?.score
    action.reason = undefined
    this.bus.emit({
      type: 'task_update',
      timestamp: now(),
      build_id: run.buildId,
      action: action.name,
      state: 'scheduled',
      node: nodeName,
      score: st?.score,
      parent: action.deps[0],
      meta: { deps: action.deps, retries: run.retries, target: action.target },
    })

    const { ws, src } = this.workspace(run, cfg, action.target)
    if (cfg.local) ensureUserDir(join(festerConfig().workdir, 'work'))
    if (cfg.local && !run.projectCfg.dir) ensureUserDir(join(festerConfig().workdir, 'work', run.project))
    ensureUserDir(join(festerConfig().workdir, 'ssh'))

    // cache (never for the checkout itself)
    const slot = sha(`${nodeName}|${run.project}|${action.target}|${action.step}`)
    const key = t.rev ? sha(`${action.command}|${t.rev}`) : ''
    if (!action.fetch && run.projectCfg.cache && !run.noCache && key) {
      const hit = this.store.casGet(slot)
      if (hit && hit.key === key) {
        action.cacheHit = true
        action.state = 'done'
        action.durationMs = 0
        action.endedAt = Date.now()
        action.attempts = 0
        this.bus.emit({ type: 'cache_update', timestamp: now(), build_id: run.buildId, action: action.name, state: 'hit', node: nodeName, meta: { key: key.slice(0, 16), producer: hit.build_id, rev: t.rev } })
        this.bus.emit({ type: 'task_update', timestamp: now(), build_id: run.buildId, action: action.name, state: 'done', node: nodeName, reason: `cache hit: already built for ${t.rev?.slice(0, 12)} in this workspace`, meta: { duration_ms: 0, attempt: 0, cache: 'hit' } })
        return
      }
      this.bus.emit({ type: 'cache_update', timestamp: now(), build_id: run.buildId, action: action.name, state: 'miss', node: nodeName, meta: { key: key.slice(0, 16), rev: t.rev } })
    }

    const command = action.fetch ? this.fetchScript(run, ws) : action.command
    const cwd = action.fetch ? '/' : src
    const env: Record<string, string> = {
      FESTER_BUILD_ID: run.buildId,
      FESTER_PROJECT: run.project,
      FESTER_TARGET: action.target,
      FESTER_STEP: action.step,
      FESTER_ARCH: t.cfg.arch,
      FESTER_NODE: nodeName,
      FESTER_JOBS: String(st?.cpus ?? 1),
      FESTER_WORKSPACE: ws,
      FESTER_REV: t.rev ?? '',
    }
    const logPath = this.logPath(run.buildId, action.name)
    action.log = logPath

    const maxAttempts = 1 + run.retries
    const firstStart = Date.now()
    let attempt = 0
    let res!: Awaited<ReturnType<typeof runStep>>
    for (;;) {
      attempt += 1
      await this.gate(run, action, 2)
      if (run.cancelRequested) return this.markCancelled(run, action)
      action.state = 'running'
      action.startedAt = Date.now()
      this.bus.emit({ type: 'task_update', timestamp: now(), build_id: run.buildId, action: action.name, state: 'running', node: nodeName, meta: { attempt, max_attempts: maxAttempts, command: action.fetch ? action.command : command } })

      res = await runStep({
        node: cfg,
        cwd,
        command,
        env,
        timeoutSec: t.cfg.timeout,
        logPath,
        signal: run.abort.signal,
        onOutput: (tail) => {
          action.output = tail
        },
      })
      action.output = res.tail
      action.rc = res.rc
      action.endedAt = Date.now()
      if (res.cancelled || run.cancelRequested) {
        void this.store.casPut(slot, '', run.buildId)
        return this.markCancelled(run, action)
      }
      if (res.rc === 0) break
      if (attempt < maxAttempts && !res.timedOut) {
        action.state = 'retry'
        this.bus.emit({
          type: 'task_update',
          timestamp: now(),
          build_id: run.buildId,
          action: action.name,
          state: 'retry',
          node: nodeName,
          reason: `exit ${res.rc}; retrying`,
          meta: { attempt, next_attempt: attempt + 1, max_attempts: maxAttempts, rc: res.rc },
        })
        await sleep(2000)
        continue
      }
      break
    }

    action.durationMs = (action.endedAt ?? Date.now()) - firstStart
    action.attempts = attempt

    if (res.rc !== 0) {
      action.state = 'failed'
      void this.store.casPut(slot, '', run.buildId)
      const why = res.timedOut
        ? `timed out after ${t.cfg.timeout}s`
        : res.rc === 255 && !cfg.local
          ? 'ssh failed (exit 255): node unreachable or no key for the build user'
          : res.rc === 97
            ? `working directory ${cwd} is missing`
            : res.error
              ? `could not start: ${res.error}`
              : `exit ${res.rc}`
      action.reason = why
      this.bumpInstability(nodeName, res.rc === 255 ? +0.5 : +0.25)
      this.bus.emit({
        type: 'failure',
        timestamp: now(),
        build_id: run.buildId,
        action: action.name,
        node: nodeName,
        state: 'failed',
        reason: `${why}: ${action.fetch ? action.command : action.command.split('\n')[0]}`,
        meta: { rc: res.rc, attempt, max_attempts: maxAttempts, downstream: this.downstreamOf(run, action.name), output: res.tail.slice(-20), log: logPath },
      })
      return
    }

    if (action.fetch) {
      const line = res.tail.slice().reverse().find((l) => l.startsWith('FESTER_REV='))
      const rev = line?.slice('FESTER_REV='.length).trim()
      if (rev && /^[0-9a-f]{7,64}$/.test(rev)) t.rev = rev
    } else if (key) {
      void this.store.casPut(slot, key, run.buildId)
    }
    action.state = 'done'
    this.bumpInstability(nodeName, -0.05)
    this.bus.emit({
      type: 'task_update',
      timestamp: now(),
      build_id: run.buildId,
      action: action.name,
      state: 'done',
      node: nodeName,
      score: action.score,
      reason: action.fetch && t.rev ? `revision ${t.rev.slice(0, 12)}` : undefined,
      meta: { duration_ms: action.durationMs, attempt, rc: 0, rev: t.rev },
    })
  }

  private markCancelled(run: BuildRun, action: ActionNode): void {
    action.state = 'cancelled'
    action.reason = 'build cancelled'
    this.bus.emit({ type: 'task_update', timestamp: now(), build_id: run.buildId, action: action.name, state: 'cancelled', node: action.node, reason: 'build cancelled' })
  }

  private async hashArtifacts(run: BuildRun, t: TargetRun, node: string): Promise<{ path: string; sha256: string; bytes: number; node: string }[]> {
    const cfg = this.nodes.config(node) as NodeConfig
    const { src } = this.workspace(run, cfg, t.cfg.name)
    // patterns were validated (config.ts): no quotes, no spaces, no ".."
    const script = [
      `cd ${sq(src)} || exit 97`,
      `for f in ${t.cfg.artifacts.join(' ')}; do`,
      `  [ -f "$f" ] && printf '%s %s %s\\n' "$(sha256sum < "$f" | cut -d' ' -f1)" "$(stat -c %s "$f")" "$f"`,
      `done; true`,
    ].join('\n')
    const { out } = await capture(cfg, script, 120_000)
    const res: { path: string; sha256: string; bytes: number; node: string }[] = []
    for (const line of out.split('\n')) {
      const m = line.match(/^([0-9a-f]{64}) (\d+) (.+)$/)
      if (m) res.push({ sha256: m[1], bytes: Number(m[2]), path: `${src}/${m[3]}`, node })
    }
    return res
  }

  private async gate(run: BuildRun, action: ActionNode, gateIndex: number): Promise<void> {
    for (;;) {
      if (!run.paused) return
      const pass = run.actionPasses.get(action.name) ?? 0
      if (pass > 0) {
        run.actionPasses.set(action.name, pass - 1)
        return
      }
      if (run.stepTickets > 0) {
        run.stepTickets -= 1
        run.actionPasses.set(action.name, TOTAL_GATES - gateIndex)
        return
      }
      await new Promise<void>((resolve) => {
        run.gateWaiters.push({ action: action.name, gate: gateIndex, resolve })
      })
    }
  }

  private releaseGates(run: BuildRun): void {
    run.paused = false
    run.stepMode = false
    run.stepTickets = 0
    run.actionPasses.clear()
    const waiters = run.gateWaiters.splice(0)
    for (const w of waiters) w.resolve()
  }

  /** scheduler feedback: failures make a node less attractive, successes decay it. */
  private bumpInstability(node: string, delta: number): void {
    const s = this.nodes.get(node)
    if (!s) return
    const next = delta > 0 ? Math.min(2, s.instability + delta) : Math.max(0, s.instability + delta * s.instability)
    this.nodes.update(node, { instability: Math.round(next * 1000) / 1000 })
  }

  private downstreamOf(run: BuildRun, action: string): string[] {
    const out: string[] = []
    for (const a of run.actions.values()) if (a.deps.includes(action)) out.push(a.name)
    return out
  }

  private computeCriticalPath(run: BuildRun): number {
    const memo = new Map<string, number>()
    const visiting = new Set<string>()
    const path = (name: string): number => {
      if (memo.has(name)) return memo.get(name) as number
      if (visiting.has(name)) return 0
      visiting.add(name)
      const a = run.actions.get(name)
      const v = a ? Math.max(0, ...a.deps.map(path)) + (a.durationMs ?? 0) : 0
      visiting.delete(name)
      memo.set(name, v)
      return v
    }
    let max = 0
    for (const a of run.actions.values()) max = Math.max(max, path(a.name))
    return Math.round(max)
  }

  private policyMap(): Map<string, 'preferred' | 'avoid'> {
    const m = new Map<string, 'preferred' | 'avoid'>()
    for (const c of this.nodes.configs()) if (c.policy) m.set(c.name, c.policy)
    for (const [k, v] of this.policyOverrides) m.set(k, v)
    return m
  }
}

function now(): number {
  return Date.now() / 1000
}
