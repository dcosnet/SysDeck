# Changelog

Earlier releases are recorded in `QA.md`, `packaging/sysdeck.spec`
(%changelog) and `packaging/debian/changelog`.

## [0.5.1] — 2027-01-01

### Added
- **Image builder: `sourcemage` backend.** It runs the distribution's own ISO
  builder. Targets come from `/etc/sysdeck/builder.json`, which must belong to
  root (example: `web/builder.example.json`); the console starts a target by
  name and never accepts a command. A profile's spells are passed to the
  builder as a list (`SPELLS_FILE`, `IMAGE_NAME`); a profile without spells
  images the whole root. A spell the root does not have is named before the
  build starts.
- Package import reads Sorcery's installed spells.
- The Builds tab shows the log, also while a build runs.
- `web/tests/builder-e2e.mjs` tests the builder against the built console.

### Changed
- Builds run in the background. Cancelling stops everything the build
  started. One image build runs at a time.
- Limits: 12 hours per build (was 10 minutes; per target `timeoutHours`),
  5,000 packages per profile (was 300), image sizes above 2 GiB.
- Work folders are in `/var/tmp/sysdeck-build` (`SYSDECK_BUILD_DIR`), private
  to the console's account, instead of `/tmp`.
- Deleting an image that a Source Mage target published removes its record
  only.
- **The database of older versions does not fit:** remove
  `/var/lib/sysdeck/sysdeck.db` before the first start. It holds the console's
  settings, build history and audit log.

### Fixed
- A refused request shows the server's reason, for example that an
  administrator login is needed, instead of only "HTTP 403".

## [0.5.0] — 2026-12-29

### Security
- **Web edition dependencies:** `npm audit` reports no known
  vulnerabilities. The console was not exposed to the React Server
  Components code-execution bugs (CVE-2025-55182, CVE-2026-126187): 0.4.9
  already locked Next.js 16.5.3, which has both fixes.
- `react-server-dom-turbopack` 19.2.3 and `sharp` 0.34 are removed. Nothing
  in the console used them; Next.js carries its own copies, including
  `sharp` 0.35.6.
- `effect` and `deepmerge-ts`, used only by the `prisma` command, are pinned
  to fixed versions through `overrides`.

### Changed
- Minimum versions are Next.js 16.5.3 and React 19.3.1, so an install
  without the lockfile also gets the fixed releases.

## [0.4.9] — 2026-12-26

### Changed
- **Firewall `vps-webserver` template:** the git server is found by its
  config: an `app.ini` with `[server]` and `[database]` sections under
  `/etc/<name>/` or `/var/lib/<name>/custom/conf/`, where `<name>` is a
  running service or process. A running `gitea` without a readable
  config still gets the default ports (HTTP 3000, SSH 2222).
- docs/SECURITY-HARDENING.md: the 2019 Webmin backdoor row names the
  affected builds as the download-mirror builds.

## [0.4.8] — 2026-12-19

### Changed
- **Fester WebSocket path is `/fester/ws`.** The console gateway
  (`web/ws-gateway.cjs`), the bundled Caddyfile, the nginx example and the
  panel use one fixed path; the query-parameter port form is gone. Fester
  also answers `/fester/ws` directly. Proxies set up for 0.4.7 need the new
  path (README §6).
- **Database file is `sysdeck.db`** (was `custom.db`): `DATABASE_URL`,
  `manage-users`, Fester's session lookup and the Cockpit bridge use the
  new name. Rename an existing `db/custom.db` to `db/sysdeck.db` before
  starting 0.4.8 (the OscillateOS init script does this itself).
- **Firewall `vps-webserver` template:** the git-server rule detects any
  self-hosted git server with a Gitea-format `app.ini` and the
  service is named `git-server`. The SSH rule is added when SSH listens on
  a port other than 22.
- Wording across code, docs and identifiers: the terms the project style
  guide excludes are replaced, and comments state current behavior
  instead of release history.

### Added
- `robots.txt` and page metadata tell crawlers not to index the console.
- Firewall template lookup includes `/opt/sysdeck/firewall/templates`.

### Removed
- **AI Gateway (klanker-gate).** The vendored gateway, the AI Gateway
  panel and bridge in the web console, the `sysdeck-klanker` Cockpit
  plugin with `bridge/klanker.py`, the three `Klanker*` database models
  (no code used them) and the `KLANKER_URL` / `KLANKER_ADMIN_TOKEN`
  settings are gone; the upstream project is no longer published. A
  stored module toggle that names `klanker` is ignored. The web console
  now has 31 panels and 31 bridge modules, the Cockpit edition 27 plugins.
- Unused web dependencies (18 packages, including the scaffold's AI SDK,
  socket.io, next-auth and next-intl) and `bun-types`; `@types/node` is a
  direct dev dependency. The web package is named `sysdeck-web`.
- `worklog.md` (the development task log); release history lives in this
  file, `QA.md` and the packaging changelogs.
- ESLint ignores for directories the project does not have.

### Fixed
- Vault: the header-backup dialog and lock/unlock toasts describe what the
  console does (`cryptsetup luksHeaderBackup`, `luksOpen`, `luksClose`
  run on the host) and show the command that ran.
- Logo replaced with a SysDeck mark.

## [0.4.7] — 2026-12-18

### Security
- **LAN-only access.** New `web/lan-guard.cjs`, preloaded into the server,
  drops every TCP connection from outside the private ranges (loopback,
  RFC 1918, link-local, IPv6 ULA) before any HTTP is read.
  `SYSDECK_ALLOW_NETS` narrows the list; public ranges are refused at
  startup. `src/instrumentation.ts` refuses to start the server without the
  guard. `npm run start`/`dev` load it; the Caddyfile filters non-LAN peers
  itself.
- Fleet nodes (add, probes, cockpit peers) and Fester nodes must be LAN
  addresses; nothing outside the LAN is contacted.
- Security panel reads that expose root-only material need an admin session.

### Added
- **Fester runs real builds** (vendored service 0.2.1 → 0.3.0). The engine
  used random sleeps and fake outputs; now:
  - projects and targets come from `/etc/sysdeck/fester.json`
    (`fester.example.json`): git fetch (or an existing dir), then the
    target's steps, with dependencies;
  - steps run for real: local bash as an unprivileged build user, or over
    ssh on LAN nodes (`fester-nodes.json`), with exit codes, retries,
    timeouts, cancel (kills the process group / hangs up the ssh session),
    per-step log files and live output in the panel (click a step);
  - each target is placed on one node by the weighted scheduler and holds a
    job slot there; targets wait when no eligible node is free;
  - remote node load, CPU count, memory and temperature are read over ssh;
    unreachable nodes are offline and not scheduled; local CPU is now
    measured between samples (it was the average since boot);
  - step cache (`"cache": true`): a step is skipped only when its last run
    in that workspace succeeded for the same command and git revision;
  - artifact sha256/size per target instead of invented outputs;
  - runs on node (node:sqlite, built-in WebSocket server, no npm
    dependencies) so it can ship where bun is absent; `npm run fester:build`;
  - starting/cancelling builds, debugger and node policy need an admin
    (console proxy and fester both check); before the console exists,
    fester is read-only;
  - `ws-gateway.cjs` forwards the browser's event stream to fester when no
    reverse proxy is used; the Caddyfile forwards WebSocket upgrades only;
  - the Cockpit Fester helper authenticates as root (superuser) with a
    short-lived console token;
  - removed the "inject failure" option (it faked failures);
  - `web/mini-services/fester/tests/e2e.sh`: real end-to-end test.
- **Security panel** (web) and **sysdeck-security** Cockpit plugin with
  `bridge/security.py`: front ends for the OscillateOS security engine
  `/usr/sbin/oscillateos-security`, with the same controls as the desktop
  Security window: LSMs and lockdown, hardening, OpenPaX/RSBAC kernels,
  security services, blocked addresses and manual blocks, network exposure,
  file integrity, devices, configs (checked before saving), logs and
  sandboxes. All front ends write one audit log.
- `make check` runs the LAN guard tests (`node --test web/tests/`).
- New variables: `SYSDECK_ALLOW_NETS`, `SYSDECK_HOST`,
  `SYSDECK_SECURITY_ENGINE`, `FESTER_NODES`, `FESTER_SEED`.

### Fixed
- Fester listed hardcoded cluster hosts with random-walk metrics and seeded a
  synthetic build history on first start, against the zero-demo contract.
  Nodes now come from `/etc/sysdeck/fester-nodes.json` (LAN IPs only);
  remote nodes are TCP-probed and show no invented load; seeding is opt-in
  (`FESTER_SEED=1`).
- The Fleet "add node" form's placeholder was a real LAN address.
- `npm run start` hard-coded `HOSTNAME=127.0.0.1`, so the documented
  `HOSTNAME=0.0.0.0 bun run start` never reached the LAN; it now reads
  `SYSDECK_HOST` and runs under node with the guard.
- 4 eslint errors (setState in effects: shell clock and theme, carousel,
  use-mobile).
- Two tests measured the build host instead of the code
  (`TestPrometheusBridge.test_cmd_summary_returns_real_state`,
  `test_packages_backends.check_fallbacks`) and failed on machines with
  Prometheus or Sorcery installed; they now mock those.
- Version drift: the web package and `SYSDECK_VERSION` said 0.4.5.

### Known issues
- Fester's ssh path was tested with an unreachable node (offline, waiting,
  cancel); a full remote build needs a node with the build user's key.
- The Cockpit Integrity plugin runs lynis while the web Integrity panel
  keeps sha256 baselines: the two front ends differ there. On OscillateOS
  the Security panel's File integrity tab covers both and shares one
  baseline with the desktop window.
- Many web modules manage services with `systemctl`. On simpleinit hosts
  (OscillateOS) use the Security panel's Services tab for the security
  services.
