# Fester — DAG build orchestration for SysDeck

Fester runs real builds: each build is the step graph of one or more
targets of a configured project, scheduled onto the best free node (the
local machine, or LAN machines over ssh), with live events, replayable
timelines, failure autopsy and a step debugger in SysDeck's Fester panel.

This is SysDeck's own Fester service (TypeScript on node). It shares its
design with the standalone Python Fester (FastAPI): the weighted scheduler,
the event schema, replay, autopsy and the cause graph. It is a separate
code base, versioned independently.

- Version: **0.3.0**
- Runtime: node ≥ 22.13 (node:sqlite), no npm dependencies
- Listens on **127.0.0.1:3010** (loopback only): the console reaches the
  REST API server-side (`/api/fester`), browsers get the event stream
  through the console's WebSocket gateway (`/fester/ws`)

## Running it

```bash
npm run fester:build            # from web/: tsc → mini-services/fester/dist
node mini-services/fester/dist/index.js
```

| Variable | Default | |
|---|---|---|
| `FESTER_CONFIG` | `/etc/sysdeck/fester.json` | projects and targets (below) |
| `FESTER_NODES` | `/etc/sysdeck/fester-nodes.json` | LAN build nodes (below) |
| `FESTER_DB_PATH` | `<workdir>/fester.db` | builds, events, sessions, step cache |
| `FESTER_SYSDECK_DB` | from `DATABASE_URL`, else `web/db/sysdeck.db` | the console's database (session secret) |
| `FESTER_HOST` / `FESTER_PORT` | `127.0.0.1` / `3010` | loopback addresses only |
| `FESTER_SEED` | unset | `1` fills an empty store with a SYNTHETIC demo history |
| `FESTER_ALLOW_UNAUTHENTICATED` | unset | `1` = development only: allow changes before the console exists |

## Build configuration

`/etc/sysdeck/fester.json` — see `fester.example.json`. Commands come from
this file only: the API starts a configured target, it never accepts a
command. When fester runs as root the file must be owned by root and not
writable by group or others, or it is ignored.

- `workdir` — logs (`logs/<build>/<step>.log`), the store, and the local
  workspaces (`work/<project>/<target>/src`).
- `run_as` — when fester runs as root, every step (and ssh) runs as this
  account (default `fester`); a build refuses to start if it is missing.
- project `repo` + `ref` — the `fetch` step clones it, or updates the
  existing checkout (`git fetch --depth 1` + checkout), and records the
  revision. Or `dir`: an existing tree, no fetch.
- target `steps` — `{name, command, deps?}`; without `deps` each step
  follows the previous one. Or `command`: one step called `build`.
  Steps run in the checkout with `FESTER_BUILD_ID`, `FESTER_PROJECT`,
  `FESTER_TARGET`, `FESTER_STEP`, `FESTER_ARCH`, `FESTER_NODE`,
  `FESTER_JOBS` (the node's CPU count), `FESTER_WORKSPACE`, `FESTER_REV`.
- `artifacts` — globs relative to the checkout; after a successful target
  their sha256 and size are recorded with the build.
- `nodes` — restrict a target to named nodes (e.g. a native arm box).
- `timeout` — seconds per step (default 4 h).
- `cache: true` — skip a step when its last run in that workspace
  succeeded for the same command and revision (the outputs are still
  there). Failed or cancelled steps clear their entry. `noCache` in the
  start dialog runs everything.

## Build nodes

`/etc/sysdeck/fester-nodes.json` — see `fester-nodes.example.json`.

- `host` must be a LAN IP address (no names, nothing outside the LAN).
- Remote steps run as `ssh -tt` with `BatchMode=yes` (keys only, never a
  password prompt) as the build user. Set it up once:
  `sudo -u fester ssh-keygen -t ed25519`, copy the public key to
  `~/.ssh/authorized_keys` of the `user` on each node. New host keys are
  accepted on first contact (`StrictHostKeyChecking=accept-new`); a
  changed key fails.
- Every 10 s one ssh call reads the node's load, CPU count, memory and
  temperature; nodes that do not answer are offline and not scheduled.
- `max_jobs` — targets building on that node at the same time.
- An entry named `localhost` only tunes the local node.
- Cancelling or timing out closes the ssh session; the remote shell gets
  a hangup with it.

## Security

- Every request and WebSocket upgrade needs the console's session cookie,
  verified with the console's secret.
- Starting and cancelling builds, debugger commands and node policy need
  an administrator (root, or wheel / sudo / adm / administrator / root
  members). The console checks this too before proxying.
- Before the console has created its secret, fester serves reads only.

## Architecture

| File | Role |
|---|---|
| `engine.ts` | DAG execution: target placement + job slots, real steps, retries, step cache, pause/step debugger, artifacts |
| `runner.ts` | runs one step: local bash (own process group) or ssh, log file, timeout, cancel |
| `config.ts` / `targets.ts` | build configuration, step graph of a target |
| `scheduler.ts` | weighted node scoring (cpu / temp / policy / instability / free slots) |
| `nodes.ts` | local /proc node + LAN nodes probed over ssh |
| `events.ts` | EventBus + FesterEvent schema |
| `store.ts` | SQLite (node:sqlite): builds / sessions / events / node states / step cache |
| `autopsy.ts` / `cause.ts` | failure autopsy + causal graph |
| `api.ts` | REST |
| `ws.ts` | WebSocket server (RFC 6455, text frames) |
| `seed.ts` | synthetic demo history, only with `FESTER_SEED=1` |

## REST

- `GET  /api/health` — version, config state, whether you are an admin
- `GET  /api/targets` — configured projects / targets
- `POST /api/build` `{project, targets[], noCache?, retries?}` — admin
- `GET  /api/builds`, `/api/builds/{id}`, `/api/builds/{id}/log?action=…`
- `POST /api/builds/{id}/cancel` — admin
- `GET  /api/nodes` · `/api/metrics` · `/api/policy` · `POST /api/policy/set {key:"node:<name>", value}` — admin
- `GET  /api/timeline[/{id}]` · `POST/GET /api/sessions`
- `GET  /api/autopsy/{build}/{action}` · `/api/cause/{build}` · `/api/debugger/{build}`

WebSocket (`/fester/ws`, or `/` directly): full broadcast by default; `{"type":"subscribe","buildId":…}`
for one build; `{"type":"debugger","buildId":…,"command":"pause|resume|step"}`
(admin). A paused build lets running steps finish; new steps wait.
