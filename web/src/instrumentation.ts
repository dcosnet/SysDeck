// Startup check: SysDeck must run behind its LAN guard (lan-guard.cjs,
// preloaded with `node --require ./lan-guard.cjs server.js`). The guard drops
// every connection from outside SYSDECK_ALLOW_NETS at the TCP level. If it is
// not loaded, refuse to serve at all — a plain-HTTP password login must never
// be reachable from the internet by accident.
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  const guard = (globalThis as { __sysdeckLanGuard?: { allow: string[] } }).__sysdeckLanGuard
  if (!guard) {
    console.error(
      '[sysdeck] the LAN guard is not loaded — refusing to start.\n' +
        '[sysdeck] start the server with: node --require ./lan-guard.cjs server.js',
    )
    process.exit(78)
  }
}
