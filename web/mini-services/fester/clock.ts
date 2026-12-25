/**
 * Fester clock — sleep + named periodic loops (node timers).
 *
 * The bun build needed a subprocess-based sleep to survive `bun --hot`;
 * under node, plain timers are reliable. The bindLoop/ensureLoop API is
 * kept so callers did not change.
 */

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

const loops = new Map<string, { ms: number; fn: () => void; timer?: NodeJS.Timeout }>()

/** Register (or re-bind) the tick function of a named loop. */
export function bindLoop(key: string, ms: number, fn: () => void): void {
  const cur = loops.get(key)
  if (cur) {
    cur.fn = fn
    cur.ms = ms
  } else {
    loops.set(key, { ms, fn })
  }
}

/** Start the named loop if it is not running yet. */
export function ensureLoop(key: string): void {
  const l = loops.get(key)
  if (!l || l.timer) return
  l.timer = setInterval(() => {
    try {
      l.fn()
    } catch (err) {
      console.error(`[fester:clock] ${key} tick failed`, err)
    }
  }, l.ms)
  l.timer.unref?.()
}
