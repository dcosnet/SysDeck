'use client'

// SysDeck web bridge client — the JS-side twin of the cockpit edition's
// shared/bridge.js. One POST /api/bridge call per bridge invocation.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import type { BridgeResponse } from './types'

// session expiry mid-flight (v0.3.1): the page-level gate is the source
// of truth — on a 401 from the bridge, reload the route so the login
// screen can take over. Latched to at most one reload per 10s so a
// degraded server can never loop the browser.
let last401Reload = 0
function reloadOnSessionExpiry(): void {
  const now = Date.now()
  if (now - last401Reload < 10_000) return
  last401Reload = now
  window.location.reload()
}

export async function bridgeCall<T = unknown>(
  module: string,
  command: string,
  args?: Record<string, unknown>,
): Promise<BridgeResponse<T>> {
  try {
    const res = await fetch('/api/bridge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ module, command, args: args ?? {} }),
    })
    if (res.status === 401) {
      reloadOnSessionExpiry()
      return { ok: false, error: 'session expired — signing back in', module, command }
    }
    if (!res.ok) {
      // the server says why (not an admin, rate limit, ...): show that
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null
      const why = typeof body?.error === 'string' && body.error ? body.error : 'no reason given'
      return { ok: false, error: `${why} (HTTP ${res.status})`, module, command }
    }
    return (await res.json()) as BridgeResponse<T>
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), module, command }
  }
}

/** Invoke a bridge command and unwrap data; throws on bridge errors. */
export async function bridgeData<T = unknown>(
  module: string,
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const res = await bridgeCall<T>(module, command, args)
  if (!res.ok || res.data === undefined) {
    throw new Error(res.error ?? `${module}.${command} failed`)
  }
  return res.data
}

export interface BridgeQueryOptions {
  refetchInterval?: number
  enabled?: boolean
  staleTime?: number
}

/** TanStack Query wrapper over a bridge command. Window-focus refetches
 *  stay OFF: every active panel already polls on its interval, and a
 *  focus event firing ~8 child-process-backed queries at once is a
 *  self-inflicted burst the host does not need. */
export function useBridgeQuery<T = unknown>(
  module: string,
  command: string,
  args?: Record<string, unknown>,
  options: BridgeQueryOptions = {},
) {
  return useQuery<BridgeResponse<T>>({
    queryKey: ['bridge', module, command, args ?? {}],
    queryFn: () => bridgeCall<T>(module, command, args),
    refetchInterval: options.refetchInterval,
    enabled: options.enabled,
    staleTime: options.staleTime ?? 2000,
    refetchOnWindowFocus: false,
  })
}

/** Mutation-style helper: run a command then refresh that module's queries. */
export function useBridgeAction() {
  const qc = useQueryClient()
  return useCallback(
    async (module: string, command: string, args?: Record<string, unknown>) => {
      const res = await bridgeCall(module, command, args)
      await qc.invalidateQueries({ queryKey: ['bridge', module] })
      return res
    },
    [qc],
  )
}
