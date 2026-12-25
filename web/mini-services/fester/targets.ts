/**
 * Fester target catalog — the projects and targets of the build
 * configuration (config.ts), and the step DAG of one target:
 *
 *   fetch (repo projects: clone or update the checkout, record the revision)
 *     → the target's steps (in order, or by their own "deps")
 */

import { festerConfig, type ProjectConfig, type TargetConfig } from './config'

export interface Project {
  name: string
  repo: string
  ref?: string
  dir?: string
  cache: boolean
  targets: { name: string; command: string; system: string; arch: string; steps: string[]; nodes?: string[] }[]
}

export interface PlannedStep {
  name: string
  /** step name inside its target ("fetch", "compile", …) */
  step: string
  command: string
  deps: string[]
  target: string
  fetch: boolean
}

export function projects(): Project[] {
  return festerConfig().projects.map((p) => ({
    name: p.name,
    repo: p.repo ?? p.dir ?? '',
    ref: p.ref,
    dir: p.dir,
    cache: p.cache,
    targets: p.targets.map((t) => ({
      name: t.name,
      command: t.steps.map((s) => s.command).join(' && '),
      system: t.system,
      arch: t.arch,
      steps: [...(p.repo ? ['fetch'] : []), ...t.steps.map((s) => s.name)],
      nodes: t.nodes,
    })),
  }))
}

export function findProject(name: string): ProjectConfig | undefined {
  return festerConfig().projects.find((p) => p.name === name)
}

export function findTarget(project: ProjectConfig, name: string): TargetConfig | undefined {
  return project.targets.find((t) => t.name === name)
}

export function stepsFor(project: ProjectConfig, target: TargetConfig): PlannedStep[] {
  const prefix = `${project.name}:${target.name}`
  const out: PlannedStep[] = []
  const fetch = !!project.repo
  if (fetch) out.push({ name: `${prefix}:fetch`, step: 'fetch', command: `git fetch ${project.repo}${project.ref ? ` ${project.ref}` : ''}`, deps: [], target: target.name, fetch: true })
  let prev: string | null = fetch ? `${prefix}:fetch` : null
  for (const s of target.steps) {
    const deps = s.deps !== undefined
      ? s.deps.filter((d) => d !== 'fetch' || fetch).map((d) => `${prefix}:${d}`)
      : prev ? [prev] : []
    // every step waits for the checkout, even when its own deps omit it
    if (fetch && !deps.includes(`${prefix}:fetch`) && deps.length === 0) deps.push(`${prefix}:fetch`)
    out.push({ name: `${prefix}:${s.name}`, step: s.name, command: s.command, deps, target: target.name, fetch: false })
    prev = `${prefix}:${s.name}`
  }
  return out
}
