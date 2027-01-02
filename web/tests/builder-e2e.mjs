// End-to-end test of the image builder's sourcemage backend: the built console,
// a real database and a stand-in ISO builder.
//   npm run build && node tests/builder-e2e.mjs        (QUICK=1 skips the time limit test)
import { spawn, execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'sd-builder-'))
const env = { ...process.env, CHECKPOINT_DISABLE: '1', NEXT_TELEMETRY_DISABLED: '1' }
const dbFile = join(dir, 'a.db')
execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], { env: { ...env, DATABASE_URL: `file:${dbFile}` }, stdio: 'ignore' })
const secret = 'a'.repeat(64)
const sql = new DatabaseSync(dbFile)
sql.prepare('INSERT INTO SdKv ("key","value") VALUES (?,?)').run('web.session.secret', secret)
// left over from an earlier run of the console
sql.prepare(`INSERT INTO SdBuild (id,buildId,profile,backend,state,log,startedAt) VALUES ('o1','old-1','old','mkosi','running','',?)`).run(Date.now() - 86_400_000)
sql.prepare(`INSERT INTO SdArtifact (id,buildId,path,sizeBytes,createdAt) VALUES ('a1','old-1','/nowhere/x.raw',1234567,?)`).run(Date.now())
sql.close()
copyFileSync(dbFile, join(dir, 'b.db'))

// stand-in root, builder and configuration
const root = join(dir, 'root'), out = join(dir, 'out')
mkdirSync(join(root, 'var/state/sorcery'), { recursive: true })
mkdirSync(out)
writeFileSync(join(root, 'var/state/sorcery/packages'), 'cow:20270102:installed:0.4\nriver:20270102:held:0.5.2\ngone:20270102:removed:1\n')
writeFileSync(join(out, 'older.iso'), 'x')
execFileSync('touch', ['-d', '2020-01-01', join(out, 'older.iso')])
const script = join(dir, 'build.sh')
writeFileSync(script, `#!/bin/bash
echo "building $1 SYNC=$SYNC"
[ -z "$SPELLS_FILE" ] && echo "whole root" || echo "image $IMAGE_NAME of: $(tr '\\n' ' ' < "$SPELLS_FILE")"
case "$1" in
  ok) sleep 2; truncate -s 8063791104 "${out}/new.iso"; echo done ;;
  slow) trap '' TERM INT; sleep 300 & echo $! > "${dir}/child"; wait; sleep 300 ;;
  empty) ;;
  bad) echo "no space"; exit 7 ;;
esac
`)
chmodSync(script, 0o755)
const conf = join(dir, 'builder.json')
const target = (n, extra = {}) => ({ name: n, command: [script, n], env: { SYNC: '0' }, root, output: [out], ...extra })
writeFileSync(conf, JSON.stringify({ targets: [target('ok'), target('slow'), target('empty'), target('bad'), target('limit', { command: [script, 'slow'], timeoutHours: 0.0006 }), { name: 'broken', command: 'rm -rf /' }] }))
chmodSync(conf, 0o644)

const user = userInfo().username
const body = `v2.${Date.now() + 3_600_000}.${Buffer.from(user).toString('base64url')}`
const cookie = `sd_session=${body}.${createHmac('sha256', secret).update(body).digest('hex')}`
const servers = []
function serve(port, db, extra) {
  const p = spawn('node', ['--require', './lan-guard.cjs', 'server.js'], {
    cwd: '.next/standalone', stdio: process.env.VERBOSE ? 'inherit' : 'ignore',
    env: { ...env, NODE_ENV: 'production', HOSTNAME: '127.0.0.1', PORT: String(port), DATABASE_URL: `file:${join(dir, db)}`, SYSDECK_BUILDER_CONFIG: conf, SYSDECK_BUILD_DIR: join(dir, 'work'), ...extra },
  })
  servers.push(p)
  return async (command, args = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/bridge`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ module: 'builder', command, args }) })
    return { status: r.status, ...(await r.json()) }
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failed = 0
const check = (name, ok, got) => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` — got ${JSON.stringify(got)?.slice(0, 400)}`}`) }
const P = 20000 + (process.pid % 20000)
try {
  const call = serve(P, 'a.db', { SYSDECK_MUTATIONS: 'any' })
  const strict = serve(P + 1, 'b.db', {})
  for (let i = 0; ; i++) { try { await call('summary'); await strict('summary'); break } catch (e) { if (i > 60) throw e; await sleep(250) } }
  const row = async (id) => (await call('builds')).data.builds.find((b) => b.buildId === id)
  const finish = async (id) => { for (let i = 0; i < 300; i++) { const b = await row(id); if (b.state !== 'running') return b; await sleep(200) } return row(id) }
  const start = async (t) => { await call('create', { name: `p-${t}`, backend: 'sourcemage', target: t }); return call('build', { profile: `p-${t}` }) }

  const admin = userInfo().uid === 0 || /^(wheel|sudo|adm|administrator|root):/m.test(readFileSync('/etc/group', 'utf-8').split('\n').filter((l) => l.split(':')[3]?.split(',').includes(user)).join('\n'))
  if (!admin) { const r = await strict('build', { profile: 'x' }); check('non-admin gets 403 with a reason', r.status === 403 && /admin session/.test(r.error), r) }

  let r = await call('summary')
  check('targets listed, unsafe one refused', r.data.sourcemageTargets.join() === 'ok,slow,empty,bad,limit' && /broken: command/.test(r.data.sourcemageProblem), r)
  let b = await row('old-1')
  check('build of an earlier console closed', b.state === 'failed' && /restarted/.test(b.log), b)
  check('its artifact is still listed', b.artifacts[0].sizeBytes === 1234567, b)
  r = await call('create', { name: 'x', backend: 'sourcemage', target: 'nope' })
  check('unknown target refused', !r.ok && /no image target/.test(r.error), r)

  const t0 = Date.now(); r = await start('ok')
  check('build returns at once', r.ok && r.data.state === 'running' && Date.now() - t0 < 1500, r)
  const busy = await start('bad'); check('second build refused meanwhile', !busy.ok && /still running/.test(busy.error), busy)
  await sleep(600); b = await row(r.data.buildId); check('log visible while it runs', /building ok SYNC=0/.test(b.log), b)
  b = await finish(r.data.buildId)
  check('8 GB image recorded, older one not', b.state === 'succeeded' && b.artifacts.length === 1 && b.artifacts[0].sizeBytes === 8063791104, b)
  r = await call('deleteArtifact', { id: b.artifacts[0].id })
  check('deleting a published image keeps the file', r.ok && r.data.fileKept && existsSync(join(out, 'new.iso')), r)
  rmSync(join(out, 'new.iso'))

  r = await call('build', { profile: 'p-bad' }); b = await finish(r.data.buildId)
  check('failure keeps rc and log', b.state === 'failed' && b.rc === 7 && /no space/.test(b.log), b)
  check('no list: whole root', /whole root/.test(b.log), b)
  await call('create', { name: 'mine', backend: 'sourcemage', target: 'bad', packages: ['cow', 'river'] })
  r = await call('build', { profile: 'mine' }); b = await finish(r.data.buildId)
  check('list handed to the builder', /image mine of: cow river /.test(b.log), b)
  r = await start('empty'); b = await finish(r.data.buildId)
  check('success without an image is a failure', b.state === 'failed' && /no new image/.test(b.log), b)

  await call('create', { name: 's', backend: 'sourcemage', target: 'ok', packages: ['cow', 'river', 'gone'] })
  r = await call('build', { profile: 's' })
  check('missing spell named, held one accepted', !r.ok && /: gone\./.test(r.error), r)

  await call('create', { name: 'many', backend: 'mkosi', packages: Array.from({ length: 1062 }, (_, i) => `spell${i}`) })
  r = await call('profiles'); check('1062 packages stored', r.data.profiles.find((p) => p.name === 'many').packageCount === 1062, r)
  r = await call('importHostPackages', { profile: 'many', mode: 'append' })
  const n = (await call('profiles')).data.profiles.find((p) => p.name === 'many').packageCount
  check(`import not cut at 300 (${r.data?.source}: ${n})`, r.ok && n === Math.min(5000, 1062 + r.data.count), r)

  // both builders ignore TERM: only the kill after 30 s ends them
  const alive = () => { try { process.kill(Number(readFileSync(join(dir, 'child'), 'utf-8')), 0); return true } catch { return false } }
  r = await start('slow'); await sleep(500)
  check('child of the builder runs', alive())
  const c = await call('cancel', { buildId: r.data.buildId }); check('cancel accepted', c.ok, c)
  b = await finish(r.data.buildId)
  check('cancelled: rc 130, no process left', b.rc === 130 && !alive(), b)
  rmSync(join(dir, 'child'), { force: true })
  if (!process.env.QUICK) {
    r = await start('limit'); b = await finish(r.data.buildId)
    check('time limit: rc 124, no process left', b.rc === 124 && !alive(), b)
  }
} finally {
  for (const p of servers) p.kill()
  rmSync(dir, { recursive: true, force: true })
}
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exit(failed ? 1 : 0)
