/**
 * Fester weighted scheduler — port of backend/scheduler/optimizer.py.
 * score = (100 - cpu_load) - temp + policy bonus - instability*10
 *         - share of busy job slots * 30
 * Only online/degraded nodes with a free job slot are eligible; a target
 * may restrict the candidates by name.
 */

import type { NodeState } from './nodes'

export interface ScheduleDecision {
  node: string
  score: number
  reason: string
  scores: { node: string; score: number }[]
}

export function chooseBestNode(
  states: NodeState[],
  policy?: Map<string, 'preferred' | 'avoid'>,
  allowed?: string[],
): ScheduleDecision | null {
  let best: NodeState | null = null
  let bestScore = -Infinity
  const scores: { node: string; score: number }[] = []

  for (const s of states) {
    if (s.state === 'offline') continue
    if (allowed && !allowed.includes(s.name)) continue
    if (s.active_jobs >= s.max_jobs) continue
    let score = 100 - s.cpu_load - s.temp
    const pol = policy?.get(s.name)
    if (pol === 'preferred') score += 20
    if (pol === 'avoid') score -= 50
    score -= s.instability * 10
    score -= (s.active_jobs / Math.max(1, s.max_jobs)) * 30
    s.score = Math.round(score * 10) / 10
    scores.push({ node: s.name, score: s.score })
    if (score > bestScore) {
      bestScore = score
      best = s
    }
  }

  if (!best) return null
  return {
    node: best.name,
    score: Math.round(bestScore * 10) / 10,
    reason: `cpu ${best.cpu_load.toFixed(0)}% · temp ${best.temp.toFixed(0)}°C · jobs ${best.active_jobs}/${best.max_jobs}`,
    scores: scores.sort((a, b) => b.score - a.score),
  }
}
