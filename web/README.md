# SysDeck — the standalone web console

SysDeck's browser-native front end: 31 bridge modules behind one
console, every one of them reading **real host state** — /proc and /sys
collectors, systemctl, lsblk, the host's real package manager, live
service APIs — with honest empty inventories (and install guidance)
where a backend is absent. Nothing is demo, mock, or seeded. You sign
in with your Unix account (the host PAM stack, exactly like Cockpit),
every installed Cockpit module loads into this console's navigation,
and every SysDeck module can likewise be loaded inside Cockpit — one
module catalog, two front ends. The Fester DAG orchestrator is vendored
as a dedicated service (`mini-services/fester`).

**This is a complete standalone application.** No Cockpit, no Python
bridge, no systemd, no root — one Next.js process serves the whole
console. This README is the full standalone runbook; the web console
ships the same content as the "Run without Cockpit" panel (system group,
right under Overview) with copy buttons on every command.

## 1. Prerequisites

- **Bun >= 1.1** — `pacman -S bun` on Arch, or
  `curl -fsSL https://bun.sh/install | bash` elsewhere.
  (Node-only hosts work too — see the node path in §3.)
- ~200 MB disk for dependencies, ~512 MB RAM. SQLite is bundled via
  Prisma — no database server.
- **Not required:** Cockpit, systemd, Docker, root. Runs as an
  unprivileged user on any Linux/BSD/macOS.

## 1a. Release gates

Before any release build, both gates run green from the tree root:

```bash
cd web
bunx tsc --noEmit        # type errors fail the release
bunx eslint src          # hook deps + unused vars fail the release
```

`next.config.ts` enforces the same type gate at build time
(`typescript.ignoreBuildErrors: false`) — a console that administers
hosts does not ship on a red typecheck.

## 2. Quickstart — dev

From the extracted master tarball root, one command does everything
(install + migrate + fester + web):

    tar xjf sysdeck-0.4.5-master.tar.bz2
    cd sysdeck-0.4.5-master
    make web-dev        # bun install + db:push + fester + next dev :3000

Granular equivalent (what `make web-dev` does):

    cd sysdeck-0.4.5-master/web
    bun install                     # dependencies
    bun run db:push                 # create + migrate db/sysdeck.db (SQLite)
    bun run dev                     # Next.js on :3000

    # optional — the Fester build orchestrator (own service, 127.0.0.1:3010,
    # node >= 22.13; builds come from /etc/sysdeck/fester.json, see
    # mini-services/fester/README.md):
    npm run fester:build && npm run fester:start

Open http://localhost:3000 — you'll get the **login screen**: sign in
with a **Unix account** (verified by the host PAM stack, the same
mechanism Cockpit uses; see §10 and `SYSDECK_AUTH_MODE` in §5). The
Fester panel proxies REST through
`/api/fester` (server-side) and streams live build events over
WebSocket through the console gateway (`/fester/ws`). Without
the service running, the Fester panel says so — everything else works.

## 3. Production build

The build emits a self-contained standalone server
(`.next/standalone/` with static assets and public/ folded in):

    cd web
    bun install
    bun run build                   # next build + fold static/ & public/
    PORT=3000 SYSDECK_HOST=0.0.0.0 npm run start   # LAN peers only (lan-guard.cjs)

Node-only hosts:

    bun run build                    # or: npx next build
    cd .next/standalone && PORT=3000 HOSTNAME=0.0.0.0 node --require ./lan-guard.cjs server.js

Run `bun run db:push` once before the first production start — the
SQLite file lives at `db/sysdeck.db` (path from `DATABASE_URL` in
.env). Keep the bundle layout intact so `../db` resolves.

## 4. systemd services (Arch Linux)

Deploy the extracted bundle to `/opt/sysdeck` and run:

`/etc/systemd/system/sysdeck-web.service`

    [Unit]
    Description=SysDeck standalone web console (Next.js)
    After=network-online.target

    [Service]
    Type=simple
    User=sysdeck
    WorkingDirectory=/opt/sysdeck/web
    Environment=PORT=3000
    Environment=SYSDECK_HOST=0.0.0.0
    Environment=NODE_ENV=production
    ExecStart=/usr/bin/npm run start
    Restart=on-failure
    RestartSec=3

    [Install]
    WantedBy=multi-user.target

`/etc/systemd/system/sysdeck-fester.service`

    [Unit]
    Description=SysDeck Fester — DAG build orchestration
    After=network-online.target sysdeck-web.service

    [Service]
    Type=simple
    # root reads the console's session secret; build steps run as the
    # run_as account of /etc/sysdeck/fester.json (default: fester)
    User=root
    WorkingDirectory=/opt/sysdeck/web/mini-services/fester
    ExecStart=/usr/bin/node dist/index.js
    Restart=on-failure
    RestartSec=3

    [Install]
    WantedBy=multi-user.target

Enable:

    sudo useradd -r -d /opt/sysdeck -s /usr/sbin/nologin sysdeck || true
    sudo systemctl enable --now sysdeck-web.service sysdeck-fester.service

## 5. Environment reference (.env in web/)

| variable             | default               | purpose                                        |
|----------------------|-----------------------|------------------------------------------------|
| `DATABASE_URL`       | `file:../db/sysdeck.db`| SQLite file for theme, baselines, runs (Prisma)|
| `PORT` / `HOSTNAME`  | `3000` / `localhost`  | standalone server bind (use 0.0.0.0 for LAN)  |
| `SYSDECK_ALLOW_NETS` | all private ranges | peers accepted by `lan-guard.cjs` (CIDRs, comma/space separated); default loopback, 10/8, 172.16/12, 192.168/16, 169.254/16, ::1, fe80::/10, fc00::/7. Public ranges are refused at startup, and the server will not start without the guard |
| `SYSDECK_SECURITY_ENGINE` | `/usr/sbin/oscillateos-security` | engine behind the Security panel |
| `FESTER_CONFIG` | `/etc/sysdeck/fester.json` | Fester projects/targets: the only source of build commands (root-owned, not group/other-writable) |
| `FESTER_NODES` | `/etc/sysdeck/fester-nodes.json` | Fester build nodes over ssh (JSON array; LAN IP hosts only); synthetic demo history only with `FESTER_SEED=1` |
| `SYSDECK_AUTH_MODE` | `pam` | unix login policy: `pam` (host PAM only — run as root), `pam+local` (PAM first, SdUser scrypt fallback), `local` (console accounts only) |
| `SYSDECK_PAM_SERVICE` | `sysdeck` | PAM stack to use; falls back to `login` when `/etc/pam.d/sysdeck` is absent |
| `SYSDECK_PYTHON` | `python3` | interpreter that runs `scripts/pam-auth.py` |
| `SYSDECK_PAM_TIMEOUT_MS` | `8000` | hard timeout for one PAM authentication |
| `SYSDECK_COCKPIT_SCAN` | — | extra cockpit module scan roots (colon-separated) for staged/DESTDIR trees — detection also always covers /usr/share/cockpit and /usr/local/share/cockpit |
| `SYSDECK_SESSION_SECURE` | off | set `1` to add the `Secure` cookie flag (front the console with TLS first) |
| `SYSDECK_MUTATIONS` | `admin` | mutation policy: `admin` gates mutating bridge commands behind an admin session (wheel/sudo/adm or uid 0) — reads stay open to every signed-in unix account; `any` restores the single-operator posture |
| `SYSDECK_TRUST_PROXY` | off | set `1` to honor `X-Forwarded-For` for rate-limit identity — only behind a trusted proxy; client-supplied headers are ignored by default |

## 6. Reverse proxy + WebSocket gateway

The bundled `Caddyfile` forwards the Fester event stream: WebSocket upgrades on `/fester/ws` go to Fester on 127.0.0.1:3010, everything else to the console. No other port is reachable through the proxy. Adapt the listener to your host name:

    sysdeck.example.com {
        # LAN only: behind a proxy SysDeck sees every peer as 127.0.0.1
        @outside_lan not remote_ip private_ranges 169.254.0.0/16 fe80::/10
        respond @outside_lan 403

        # Fester event stream: WebSocket upgrades on one fixed path
        @fester_ws {
            path /fester/ws
            header Connection *Upgrade*
            header Upgrade websocket
        }
        handle @fester_ws {
            reverse_proxy 127.0.0.1:3010
        }
        handle {
            reverse_proxy 127.0.0.1:3000
        }
    }

nginx equivalent:

    # LAN only (behind a proxy SysDeck sees every peer as 127.0.0.1)
    allow 127.0.0.0/8; allow 10.0.0.0/8; allow 172.16.0.0/12; allow 192.168.0.0/16;
    allow ::1; allow fc00::/7; allow fe80::/10; deny all;

    location = /fester/ws {                     # Fester event stream
        proxy_pass http://127.0.0.1:3010;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
    }
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
    }

## 7. Troubleshooting

- **PrismaClientInitializationError / "database not found"** — run
  `bun run db:push` in `web/`; check `DATABASE_URL` points at
  `db/sysdeck.db` relative to the bundle layout.
- **Port 3000 already in use** — `PORT=3001 bun run dev`.
- **Panels show a DEMO badge** — expected: the host lacks that backend
  (docker/kubectl/pacman). Panels badged LIVE read real /proc, /sys,
  lsblk data.
- **Fester panel says service unreachable** — start it:
  `npm run fester:build && npm run fester:start` (node). It runs real
  builds: configure projects in /etc/sysdeck/fester.json.
- **Edits not appearing** — dev recompiles on save (check dev.log);
  production needs `bun run build` again.

## 8. Wiring the vendored service

- **Fester** — vendored at `mini-services/fester` (independent version
  0.3.0, own package). Start it as in §2; the panel connects on its own.

## 9. Layout

- `src/lib/sysdeck/` — module registry + bridge dispatcher modules
- `src/app/api/bridge` — the bridge endpoint (POST {module, command, args})
- `src/app/api/fester` — server-side proxy to the fester service
- `src/app/api/release` — master-tarball release metadata
- `src/components/sysdeck/` — panels + shared UI primitives
- `mini-services/fester` — the vendored Fester service (own package, v0.2.1)

**Module toggles:** every sidebar module can be turned off (hover a row
→ power icon) and back on from the **Disabled (N)** section — hidden
from navigation and the ⌘K palette while off, persisted in SQLite
(`shell.disabled`), audited, and survives restarts. Overview is
protected. Not using a module? Turn it off in one click; its bridge
commands stay available for scripts.

`db/sysdeck.db` is created by `bun run db:push` using `DATABASE_URL` from
`.env`. The master tarball builder lives at `scripts/make-master-tarball.sh`
in the full development tree. The cockpit edition (bundle root,
`sudo make install`) remains available but is entirely optional; the two
front ends share one module catalog (every module ships both a web bridge
and a cockpit manifest). Since 0.3.0 the cockpit plugin pages wear this
console's skin
(`shared/sysdeck-web.css`), with `sudo make install-branding` theming the
Cockpit shell chrome to match (see ../QUICKSTART.md §12).

## 10. Security posture

This is a **single-operator console**: the web app and the fester service
assume the person at the machine is the operator. The
0.3.0 security audit shaped the shipped defaults around that contract:

- **Loopback binding by default.** `bun run dev` starts Next.js on
  `127.0.0.1:3000` and the fester service binds `127.0.0.1:3010` — no
  LAN exposure without an explicit act (change the bind, add a reverse
  proxy, forward the port). The production `start` script pins
  `HOSTNAME=127.0.0.1` the same way.
- **Unix-account login (since 0.4.0), the Cockpit way.** The username
  + password pair is verified by the **host's PAM stack**
  (`scripts/pam-auth.py`, a stdlib ctypes client of libpam; service
  `sysdeck` when `/etc/pam.d/sysdeck` exists, else the stock `login`
  stack; credentials over stdin, never argv). Success buys an
  HMAC-signed HttpOnly session cookie **bound to the username**
  (`v2.<exp>.<userB64>.<hmac>`, 12h). The page server-renders a login
  screen until the cookie verifies, every `/api/*` route answers 401
  until signed in, and the fester service verifies the identical token
  on its REST + WebSocket surface straight from the shared SQLite
  secret — no unauthenticated path into the console's data.
- **Auth modes + root.** pam_unix needs root to verify *arbitrary*
  users (non-root only gets the invoking uid via `unix_chkpwd`), so:
  run the service as root (like cockpit-ws) for any-account login
  (`SYSDECK_AUTH_MODE=pam`, the default), or run unprivileged with
  `pam+local` — PAM first, then the `SdUser` scrypt table managed by
  `bun scripts/manage-users.mjs list|add|passwd|disable|enable|remove`.
  Failures rate limit per-IP **and** per-username (5/min each), wrong
  user and wrong password look identical, and a wedged PAM helper
  fails CLOSED. 0.3.1 v1 tokens still verify as legacy sessions so
  upgrades don't log anyone out. Still LAN-side posture: loopback binds
  stay the outer boundary (see ../QUICKSTART.md §2).
- **Guards stay layered under the login.** The bridge endpoint
  allowlists every module+command, caps request bodies at 256 KB,
  applies a per-IP rate limit, and returns generic errors (full detail
  goes to the server log, not the response).
- **SQL is parameterized everywhere** (Prisma on the app, bound
  parameters in fester's node:sqlite); **no bridge command passes
  client strings to a shell** — the one spawn helper uses fixed argv
  arrays; **no filesystem path is built from client input** — every
  path is a hardcoded constant.
- If you DO expose the console (reverse proxy, tailscale, etc.), put
  authentication in front of it first — the bridge can mutate system
  state (netsec bans, service ports, module toggles) and it trusts
  whoever can reach it.
