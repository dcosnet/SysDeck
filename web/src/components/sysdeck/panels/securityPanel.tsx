'use client'

// Security panel — the OscillateOS security engine in the browser.
// Same engine and the same controls as the desktop Security window
// (oscillateos-security-panel): every tab here is one of its pages, and every
// change goes through /usr/sbin/oscillateos-security, logged to
// /var/log/oscillateos-security.log as "sysdeck:<user>".

import { useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { RefreshCw, ShieldCheck } from 'lucide-react'
import { useBridgeAction, useBridgeQuery } from '@/lib/sysdeck/client'
import { DataTable, ErrorCard, HintCard, KV, PanelCard, PanelHeader, PanelSkeleton, StatCard, StateBadge } from '@/components/sysdeck/ui'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { TableCell } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'

// ── engine shapes (oscillateos-security --json) ─────────────────────────

interface Lsm { name: string; kind: string; about: string; built: boolean; running: boolean; next_boot: boolean }
interface LsmState { kernel: string; live: boolean; running: string[]; next_list: string[]; next_from: string; lsms: Lsm[]; details: Record<string, string> }
interface Service { name: string; about: string; configs: string[]; log: string | null; installed: boolean; enabled: boolean | null; running: boolean | null; manageable: boolean; note: string }
interface Status {
  flavor: string
  lsm: LsmState
  harden_ok: number
  harden_total: number
  services: Service[]
  blocked: number
  exposed?: string[]
  integrity?: { baseline: string | null; changed: number } | null
  devices?: { baseline: string | null; new: number } | null
  pax: { softmode: string; running: boolean } | null
  rsbac: { mode: string; running: boolean } | null
}
interface HardenRow { key: string; now: string; saved: string; recommended: string; ok: boolean; note: string; one_way: boolean; available: boolean; managed: boolean }
interface Blocked { address: string; by: string; note?: string }
interface Listener { proto: string; address: string; port: string; process: string; exposed: boolean; scope: string }
interface Fingerprint { state: string; sha256?: string; link?: string; mode?: string; uid?: number; gid?: number }
interface Integrity { baseline: string | null; by?: string; count: number; changed: number; rows: { path: string; change: string; was: Fingerprint | null; now: Fingerprint }[] }
interface Device { id: string; bus: string; kind: string; vidpid: string; name: string; authorized: boolean; blockable: boolean; known: boolean | null }
interface Devices { baseline: string | null; devices: Device[]; new: number; usb_default: string }
interface ConfigRow { name: string; path: string; about: string; exists: boolean }
interface KernelEntry { name: string; on: boolean; about: string }
interface Kernels { running: string; flavor: string; installed: { release: string; flavor: string }[]; entries: KernelEntry[]; grub_script: boolean; live: boolean }
interface Sandbox { firejail: boolean; bubblewrap: boolean; firecfg_links: string[]; profiles: number; landlock: boolean }

const LOGS: [string, string][] = [
  ['cowrie', 'Cowrie honeypot'], ['falco', 'Falco alerts'], ['sshguard', 'sshd / sshguard'], ['scan', 'scan meter'],
  ['opensnitch', 'OpenSnitch daemon'], ['rsbac', 'RSBAC decisions'], ['power', 'shutdown / reboot requests'],
  ['security', 'changes (Security window and SysDeck)'], ['sysdeck', 'SysDeck web console'],
]

// ── helpers ─────────────────────────────────────────────────────────────

function useAct() {
  const act = useBridgeAction()
  return async (command: string, args: Record<string, unknown> = {}, label = command) => {
    const res = (await act('security', command, args)) as { ok: boolean; error?: string; note?: string; data?: { messages?: string[] } }
    if (res.ok) toast.success(label, { description: res.note ?? res.data?.messages?.slice(-1)[0] })
    else toast.error(`${label} failed`, { description: res.error })
    return res.ok
  }
}

function Confirm({ title, text, onYes, children, disabled }: { title: string; text: ReactNode; onYes: () => void; children: ReactNode; disabled?: boolean }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild disabled={disabled}>{children}</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{text}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onYes}>Yes</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function Query<T>({ command, args, interval, children }: { command: string; args?: Record<string, unknown>; interval?: number; children: (d: T, refetch: () => void) => ReactNode }) {
  const q = useBridgeQuery<T>('security', command, args, { refetchInterval: interval })
  if (q.isLoading) return <PanelSkeleton lines={2} />
  if (!q.data?.ok) return <ErrorCard error={q.data?.error ?? (q.error ? String(q.error) : 'no answer')} />
  return <>{children(q.data.data as T, () => void q.refetch())}</>
}

const tone = (good: boolean | null | undefined) => (good ? 'text-emerald-700 dark:text-emerald-400' : 'text-muted-foreground')
const short = (fp: Fingerprint | null) =>
  !fp ? '' : fp.state !== 'ok' ? fp.state : `${fp.sha256 ? fp.sha256.slice(0, 12) : `→ ${fp.link ?? ''}`} ${fp.mode ?? ''} ${fp.uid ?? ''}:${fp.gid ?? ''}`

// ── tabs ────────────────────────────────────────────────────────────────

function Overview() {
  return (
    <Query<Status> command="status" interval={15000}>
      {(d) => (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard label="Hardening" value={`${d.harden_ok}/${d.harden_total}`} hint="sysctl settings at the recommended value" tone={d.harden_ok === d.harden_total ? 'good' : 'warn'} />
            <StatCard label="Blocked now" value={d.blocked} hint="sshguard, scan meter and manual blocks" />
            <StatCard label="Files changed" value={d.integrity?.baseline ? d.integrity.changed : '—'} hint={d.integrity?.baseline ? `since ${d.integrity.baseline}` : 'no integrity baseline yet'} tone={d.integrity?.changed ? 'bad' : 'good'} />
            <StatCard label="New devices" value={d.devices?.baseline ? d.devices.new : '—'} hint={d.devices?.baseline ? `since ${d.devices.baseline}` : 'no device baseline yet'} tone={d.devices?.new ? 'warn' : 'good'} />
          </div>
          <PanelCard title="What protects this computer">
            <KV k="Kernel" v={`${d.lsm.kernel} (${d.lsm.live ? 'live ISO' : 'installed'})${d.flavor !== 'standard' ? ` — ${d.flavor} kernel` : ''}`} />
            <KV k="Security modules running" v={d.lsm.running.join(', ') || 'unknown'} />
            <KV k="Kernel lockdown" v={d.lsm.details?.lockdown ?? 'n/a'} />
            {d.pax ? <KV k="OpenPaX" v={d.pax.softmode === '1' ? 'soft mode (marked programs only)' : 'enforcing W^X'} /> : null}
            {d.rsbac ? <KV k="RSBAC" v={d.rsbac.mode === 'Secure' ? 'enforcing' : d.rsbac.mode ? 'soft mode (log only)' : 'not initialised'} /> : null}
            <KV k="Reachable from the network" v={d.exposed?.length ? d.exposed.join(', ') : 'nothing listens on the network'} />
            {d.services.filter((s) => s.installed).map((s) => (
              <KV
                key={s.name}
                k={s.about}
                mono={false}
                v={<span className={s.running ? 'text-emerald-700 dark:text-emerald-400' : s.enabled ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'}>
                  {[s.running ? 'running' : s.running === false ? 'stopped' : '', s.enabled ? 'on at boot' : s.enabled === false ? 'off at boot' : ''].filter(Boolean).join(', ') || s.note}
                </span>}
              />
            ))}
          </PanelCard>
        </div>
      )}
    </Query>
  )
}

function LsmTab() {
  const act = useAct()
  const [level, setLevel] = useState('integrity')
  return (
    <Query<LsmState> command="lsm">
      {(d, refetch) => (
        <div className="space-y-4">
          <PanelCard title="Kernel security modules">
            <p className="mb-3 text-xs text-muted-foreground">
              Built into the kernel, running now, and started at the next boot. Boot changes edit GRUB_CMDLINE_LINUX_DEFAULT in
              /etc/default/grub and regenerate grub.cfg (backups kept). Next boot list from: {d.next_from}.{d.live ? ' This is the live ISO: boot changes cannot be saved.' : ''}
            </p>
            <DataTable
              rows={d.lsms}
              headers={['module', 'built in', 'running', 'at next boot', 'what it does']}
              keyOf={(l) => l.name}
              renderRow={(l) => (
                <>
                  <TableCell className="font-mono text-xs">{l.name}</TableCell>
                  <TableCell className={`text-xs ${tone(l.built)}`}>{l.built ? 'yes' : 'no'}</TableCell>
                  <TableCell className={`text-xs ${tone(l.running)}`}>{l.running ? 'yes' : 'no'}</TableCell>
                  <TableCell>
                    <Confirm
                      title={`${l.next_boot ? 'Turn off' : 'Turn on'} ${l.name} at the next boot?`}
                      text="This edits /etc/default/grub and regenerates /boot/grub/grub.cfg (a backup is kept). It takes effect after a reboot."
                      onYes={() => void act('lsmBoot', { name: l.name, on: !l.next_boot, confirm: true }, `${l.name} at boot`).then(refetch)}
                      disabled={!l.built || l.kind === 'base' || d.live}
                    >
                      <span><Switch checked={l.next_boot} disabled={!l.built || l.kind === 'base' || d.live} aria-label={`${l.name} at next boot`} /></span>
                    </Confirm>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">{l.about}</TableCell>
                </>
              )}
            />
          </PanelCard>
          <PanelCard title="Kernel lockdown">
            <p className="mb-3 text-xs text-muted-foreground">
              Now: <span className="font-mono">{d.details?.lockdown ?? 'n/a'}</span>. Raising it takes effect at once and cannot be lowered until reboot;
              “at boot” sets lockdown= on the kernel command line.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <select className="rounded border bg-background px-2 py-1 font-mono text-xs" value={level} onChange={(e) => setLevel(e.target.value)} aria-label="Lockdown level">
                {['none', 'integrity', 'confidentiality'].map((l) => <option key={l}>{l}</option>)}
              </select>
              <Confirm title={`Raise lockdown to ${level} now?`} text="It cannot be lowered again until the computer restarts." onYes={() => void act('lockdownSet', { level, confirm: true }, 'lockdown').then(refetch)}>
                <Button size="sm" variant="outline">Raise now</Button>
              </Confirm>
              <Confirm title={`Use lockdown=${level} at every boot?`} text="This edits /etc/default/grub and regenerates grub.cfg (backup kept)." onYes={() => void act('lockdownSet', { level, boot: true, confirm: true }, 'lockdown at boot').then(refetch)}>
                <Button size="sm" variant="outline" disabled={d.live}>At boot</Button>
              </Confirm>
            </div>
          </PanelCard>
        </div>
      )}
    </Query>
  )
}

function KernelsTab() {
  const act = useAct()
  return (
    <Query<Kernels> command="kernels">
      {(d, refetch) => (
        <PanelCard title="Security kernels (OpenPaX / RSBAC)">
          <p className="mb-3 text-xs text-muted-foreground">
            Running {d.running} ({d.flavor}). Installed: {d.installed.map((k) => k.release).join(', ') || 'none'}. Each entry below is a GRUB menu entry
            {d.grub_script ? '' : ' (the grub script is missing)'}.
          </p>
          <DataTable
            rows={d.entries}
            headers={['boot entry', 'in GRUB menu', 'what it boots']}
            keyOf={(e) => e.name}
            renderRow={(e) => (
              <>
                <TableCell className="font-mono text-xs">{e.name}</TableCell>
                <TableCell>
                  <Confirm title={`${e.on ? 'Remove' : 'Add'} the ${e.name} boot entry?`} text={e.about} onYes={() => void act('kernelEntry', { key: e.name, on: !e.on, confirm: true }, e.name).then(refetch)} disabled={d.live}>
                    <span><Switch checked={e.on} disabled={d.live} aria-label={e.name} /></span>
                  </Confirm>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">{e.about}</TableCell>
              </>
            )}
          />
        </PanelCard>
      )}
    </Query>
  )
}

interface Pax { running: boolean; softmode: string; marked: { flags: string; path: string }[] }
interface Rsbac { running: boolean; mode: string; modules: Record<string, string>; tools: boolean; secoff: boolean }

function PaxRsbac() {
  const act = useAct()
  const [prog, setProg] = useState('')
  const [flags, setFlags] = useState('m')
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Query<Pax> command="pax">
        {(d, refetch) => (
          <PanelCard title="OpenPaX">
            <p className="mb-3 text-xs text-muted-foreground">
              {d.running ? (d.softmode === '1' ? 'Running, soft mode: only marked programs get W^X.' : 'Running, enforcing W^X for every program not marked m.') : 'Not running (boot an OpenPaX kernel).'}{' '}
              Per-program flags live in user.pax.flags; <span className="font-mono">m</span> lets a JIT keep writable+executable memory.
            </p>
            <div className="mb-3 flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={!d.running || d.softmode === '1'} onClick={() => void act('paxSoftmode', { on: true }, 'PaX soft mode').then(refetch)}>Soft mode on</Button>
              <Confirm title="Enforce W^X now?" text="Every program started from now on gets W^X except those marked m. Unmarked JIT programs will crash." onYes={() => void act('paxSoftmode', { on: false }, 'PaX enforcing').then(refetch)} disabled={!d.running || d.softmode !== '1'}>
                <Button size="sm" variant="outline" disabled={!d.running || d.softmode !== '1'}>Enforce W^X</Button>
              </Confirm>
              <Confirm title="Mark every JIT program found with m?" text="Browsers, Java, node, LuaJIT, QEMU, Xorg … keep working when W^X is enforced." onYes={() => void act('paxMarkJit', {}, 'JIT programs marked').then(refetch)}>
                <Button size="sm" variant="outline">Mark JIT programs</Button>
              </Confirm>
            </div>
            <div className="mb-3 flex gap-2">
              <Input value={prog} onChange={(e) => setProg(e.target.value)} placeholder="program or full path" className="font-mono text-xs" />
              <Input value={flags} onChange={(e) => setFlags(e.target.value)} className="w-20 font-mono text-xs" aria-label="PaX flags" />
              <Button size="sm" variant="outline" disabled={!prog.trim() || !flags.trim()} onClick={() => void act('paxMark', { program: prog.trim(), flags: flags.trim() }, `marked ${prog}`).then(refetch)}>Mark</Button>
            </div>
            <DataTable rows={d.marked} empty="no programs marked" headers={['flags', 'program', '']} keyOf={(m) => m.path} renderRow={(m) => (
              <>
                <TableCell className="font-mono text-xs text-amber-600 dark:text-amber-500">{m.flags}</TableCell>
                <TableCell className="font-mono text-xs">{m.path}</TableCell>
                <TableCell><Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => void act('paxMark', { program: m.path, flags: 'clear' }, 'mark cleared').then(refetch)}>clear</Button></TableCell>
              </>
            )} />
          </PanelCard>
        )}
      </Query>
      <Query<Rsbac> command="rsbac">
        {(d, refetch) => (
          <PanelCard title="RSBAC">
            <p className="mb-3 text-xs text-muted-foreground">
              {d.running ? `Running, ${d.mode === 'Secure' ? 'enforcing' : 'soft mode (log only)'}.` : 'Not running (boot an RSBAC kernel).'} Admin tools: {d.tools ? 'yes' : 'no'}; security officer: {d.secoff ? 'yes' : 'no'}. Module changes last until reboot.
            </p>
            <div className="mb-3 flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={!d.running || d.mode === 'SOFTMODE'} onClick={() => void act('rsbacSoftmode', { on: true }, 'RSBAC soft mode').then(refetch)}>Soft mode on</Button>
              <Confirm title="Leave soft mode and enforce RSBAC now?" text="Without a policy, su and new logins are refused until reboot." onYes={() => void act('rsbacSoftmode', { on: false, confirm: true }, 'RSBAC enforcing').then(refetch)} disabled={!d.running || d.mode !== 'SOFTMODE'}>
                <Button size="sm" variant="outline" disabled={!d.running || d.mode !== 'SOFTMODE'}>Enforce</Button>
              </Confirm>
              <Button size="sm" variant="outline" disabled={d.secoff} onClick={() => void act('rsbacSecoff', {}, 'security officer').then(refetch)}>Create security officer</Button>
            </div>
            <DataTable rows={Object.entries(d.modules)} empty="no modules (RSBAC not running)" headers={['module', 'state', '']} keyOf={([m]) => m} renderRow={([m, v]) => (
              <>
                <TableCell className="font-mono text-xs">{m}</TableCell>
                <TableCell className="font-mono text-xs">{v}</TableCell>
                <TableCell className="space-x-1 whitespace-nowrap">
                  {(['on', 'off', 'soft', 'unsoft'] as const).map((st) => (
                    <Confirm key={st} title={`RSBAC module ${m}: ${st}?`} text={st === 'on' || st === 'unsoft' ? 'An enforcing module without a policy can refuse logins until reboot.' : 'Until reboot.'} onYes={() => void act('rsbacModule', { name: m, state: st, confirm: true }, `${m} ${st}`).then(refetch)} disabled={!d.running}>
                      <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" disabled={!d.running}>{st}</Button>
                    </Confirm>
                  ))}
                </TableCell>
              </>
            )} />
          </PanelCard>
        )}
      </Query>
    </div>
  )
}

function HardenTab() {
  const act = useAct()
  return (
    <Query<HardenRow[]> command="harden">
      {(rows, refetch) => (
        <PanelCard
          title="Kernel hardening (sysctl)"
          actions={
            <Confirm title="Apply and keep every recommended value?" text="Saved in the managed block of /etc/sysctl.conf (backup kept) and applied now." onYes={() => void act('hardenRecommended', { save: true }, 'recommended hardening').then(refetch)}>
              <Button size="sm" variant="outline">Apply recommended</Button>
            </Confirm>
          }
        >
          <DataTable
            rows={rows.filter((r) => r.available)}
            headers={['setting', 'now', 'saved', 'recommended', 'what it does', '']}
            keyOf={(r) => r.key}
            renderRow={(r) => (
              <>
                <TableCell className="font-mono text-xs">{r.key}</TableCell>
                <TableCell className={`font-mono text-xs ${r.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-500'}`}>{r.now || '—'}</TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground">{r.saved || '—'}</TableCell>
                <TableCell className="font-mono text-xs">{r.recommended}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{r.note}{r.one_way ? ' (one way until reboot)' : ''}</TableCell>
                <TableCell>
                  {!r.ok ? (
                    <Confirm title={`Set ${r.key} = ${r.recommended}?`} text="Applied now and saved for the next boot." onYes={() => void act('hardenSet', { key: r.key, value: r.recommended, save: true }, r.key).then(refetch)}>
                      <Button size="sm" variant="ghost" className="h-6 px-2 text-xs">Fix</Button>
                    </Confirm>
                  ) : null}
                </TableCell>
              </>
            )}
          />
        </PanelCard>
      )}
    </Query>
  )
}

function ServicesTab({ goto }: { goto: (tab: string, key: string) => void }) {
  const act = useAct()
  return (
    <Query<Service[]> command="services" interval={15000}>
      {(rows, refetch) => (
        <PanelCard title="Security services">
          <p className="mb-3 text-xs text-muted-foreground">“At boot” is the init script&apos;s execute bit (simpleinit). Nothing is started at boot unless you switch it on.</p>
          <DataTable
            rows={rows}
            headers={['service', 'at boot', 'now', 'what it is', '']}
            keyOf={(s) => s.name}
            renderRow={(s) => (
              <>
                <TableCell className="font-mono text-xs">{s.name}</TableCell>
                <TableCell>
                  {s.installed ? (
                    <Switch checked={!!s.enabled} disabled={!s.manageable} aria-label={`${s.name} at boot`} onCheckedChange={(v) => void act('service', { name: s.name, action: v ? 'enable' : 'disable' }, `${s.name} at boot`).then(refetch)} />
                  ) : <span className="text-xs text-muted-foreground">not installed</span>}
                </TableCell>
                <TableCell>{s.installed ? <StateBadge state={s.running ? 'running' : s.running === false ? 'stopped' : '-'} /> : null}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{s.about}{s.note ? ` — ${s.note}` : ''}</TableCell>
                <TableCell className="space-x-1 whitespace-nowrap">
                  {s.installed && s.manageable ? (['start', 'stop', 'restart'] as const).map((a) => (
                    <Button key={a} size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => void act('service', { name: s.name, action: a }, `${s.name} ${a}`).then(refetch)}>{a}</Button>
                  )) : null}
                  {s.configs[0] ? <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => goto('configs', s.configs[0])}>settings</Button> : null}
                  {s.log ? <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => goto('logs', s.log as string)}>log</Button> : null}
                </TableCell>
              </>
            )}
          />
        </PanelCard>
      )}
    </Query>
  )
}

function BlockedTab() {
  const act = useAct()
  const [addr, setAddr] = useState('')
  return (
    <Query<Blocked[]> command="blocked" interval={20000}>
      {(rows, refetch) => (
        <PanelCard title="Blocked addresses">
          <p className="mb-3 text-xs text-muted-foreground">sshguard blocks, scanners the scan meter recorded (blocked only when SCAN_BLOCK=yes), and addresses blocked by hand (until reboot).</p>
          <div className="mb-3 flex gap-2">
            <Input value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="address or network to block" className="max-w-xs font-mono text-xs" />
            <Confirm title={`Drop all incoming traffic from ${addr}?`} text="Until the computer restarts, or until you unblock it." onYes={() => void act('block', { address: addr.trim() }, `block ${addr}`).then(() => { setAddr(''); refetch() })} disabled={!addr.trim()}>
              <Button size="sm" variant="outline" disabled={!addr.trim()}>Block</Button>
            </Confirm>
          </div>
          <DataTable
            rows={rows}
            empty="nothing is blocked"
            headers={['address', 'by', 'note', '']}
            renderRow={(r) => (
              <>
                <TableCell className="font-mono text-xs">{r.address}</TableCell>
                <TableCell className="text-xs">{r.by}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{r.note ?? ''}</TableCell>
                <TableCell>
                  <Confirm title={`Unblock ${r.address}?`} text={`Removes it from ${r.by}.`} onYes={() => void act('unblock', { address: r.by === 'manual' ? r.address : r.address.split('/')[0] }, `unblock ${r.address}`).then(refetch)}>
                    <Button size="sm" variant="ghost" className="h-6 px-2 text-xs">unblock</Button>
                  </Confirm>
                </TableCell>
              </>
            )}
          />
        </PanelCard>
      )}
    </Query>
  )
}

function ListeningTab() {
  return (
    <Query<Listener[]> command="listening" interval={20000}>
      {(rows) => (
        <PanelCard title="Network exposure">
          <p className="mb-3 text-xs text-muted-foreground">Programs listening for connections. “the network” means other computers can try to connect unless a firewall stops them.</p>
          <DataTable
            rows={rows}
            empty="nothing is listening"
            headers={['proto', 'address', 'port', 'reachable from', 'program']}
            renderRow={(r) => (
              <>
                <TableCell className="font-mono text-xs">{r.proto}</TableCell>
                <TableCell className="font-mono text-xs">{r.address}</TableCell>
                <TableCell className="font-mono text-xs">{r.port}</TableCell>
                <TableCell className={`text-xs ${r.exposed ? 'text-amber-600 dark:text-amber-500' : 'text-muted-foreground'}`}>{r.scope}</TableCell>
                <TableCell className="font-mono text-xs">{r.process}</TableCell>
              </>
            )}
          />
        </PanelCard>
      )}
    </Query>
  )
}

function IntegrityTab() {
  const act = useAct()
  return (
    <Query<Integrity> command="integrity">
      {(d, refetch) => (
        <PanelCard
          title="File integrity"
          actions={
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={refetch}><RefreshCw className="mr-1 h-3 w-3" />Check now</Button>
              <Confirm title="Record a new baseline?" text="The current state of every watched file becomes the trusted one. Changes not yet reviewed are forgotten." onYes={() => void act('integrityBaseline', {}, 'integrity baseline').then(refetch)}>
                <Button size="sm" variant="outline">Record baseline</Button>
              </Confirm>
            </div>
          }
        >
          <p className="mb-3 text-xs text-muted-foreground">
            sha256, owner and mode of the files an intruder changes first (accounts, sudo, PAM, sshd, boot files, init scripts, login programs).
            Extra files: Configuration → integrity-paths.{' '}
            {d.baseline ? `Baseline of ${d.count} files from ${d.baseline} by ${d.by || 'root'}: ${d.changed} changed.` : 'No baseline yet: record one while you trust the system.'}
          </p>
          <DataTable
            rows={d.rows}
            empty={d.baseline ? 'nothing changed since the baseline' : 'no baseline yet'}
            headers={['change', 'file', 'before', 'now', '']}
            keyOf={(r) => r.path}
            renderRow={(r) => (
              <>
                <TableCell className={`text-xs ${r.change === 'unreadable' ? 'text-muted-foreground' : 'text-red-600 dark:text-red-400'}`}>{r.change}</TableCell>
                <TableCell className="font-mono text-xs">{r.path}</TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground">{short(r.was)}</TableCell>
                <TableCell className="font-mono text-xs">{short(r.now)}</TableCell>
                <TableCell>
                  <Confirm title={`Accept the current state of ${r.path}?`} text="It becomes the trusted state in the baseline." onYes={() => void act('integrityAccept', { path: r.path }, 'accepted').then(refetch)}>
                    <Button size="sm" variant="ghost" className="h-6 px-2 text-xs">accept</Button>
                  </Confirm>
                </TableCell>
              </>
            )}
          />
        </PanelCard>
      )}
    </Query>
  )
}

function DevicesTab() {
  const act = useAct()
  const [pci, setPci] = useState(false)
  return (
    <Query<Devices> command="devices" interval={10000}>
      {(d, refetch) => (
        <PanelCard
          title="Devices"
          actions={
            <Confirm title="Trust every device attached now?" text="Devices plugged in later are marked new." onYes={() => void act('devicesBaseline', {}, 'device baseline').then(refetch)}>
              <Button size="sm" variant="outline">Trust everything attached now</Button>
            </Confirm>
          }
        >
          <p className="mb-3 text-xs text-muted-foreground">
            {d.baseline ? `Baseline ${d.baseline}: ${d.new} new device(s).` : 'No baseline yet.'} Blocking switches a USB or Thunderbolt device off (authorized = 0)
            until it is unplugged or the computer restarts. Hubs cannot be blocked from here.
          </p>
          <label className="mb-2 flex items-center gap-2 text-xs text-muted-foreground"><Switch checked={pci} onCheckedChange={setPci} aria-label="show PCI devices" /> show PCI devices</label>
          <DataTable
            rows={d.devices.filter((x) => pci || x.bus !== 'pci')}
            headers={['', 'device', 'kind', 'id', 'name', 'state', '']}
            keyOf={(x) => x.id}
            renderRow={(x) => (
              <>
                <TableCell className="text-xs font-semibold text-amber-600 dark:text-amber-500">{x.known === false ? 'NEW' : ''}</TableCell>
                <TableCell className="font-mono text-xs">{x.id}</TableCell>
                <TableCell className="text-xs">{x.kind}</TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground">{x.vidpid}</TableCell>
                <TableCell className="text-xs">{x.name}</TableCell>
                <TableCell><StateBadge state={x.authorized ? 'allow' : 'deny'} /></TableCell>
                <TableCell className="space-x-1 whitespace-nowrap">
                  {x.known === false ? <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => void act('devicesTrust', { id: x.id }, `trust ${x.id}`).then(refetch)}>trust</Button> : null}
                  {x.blockable && x.kind !== 'usb-hub' ? (
                    x.authorized ? (
                      <Confirm title={`Block ${x.name}?`} text={x.kind === 'usb-hid' ? 'This is a keyboard, mouse or similar input device. Block it anyway?' : 'It stays off until it is unplugged or the computer restarts.'} onYes={() => void act('devicesBlock', { id: x.id }, `block ${x.id}`).then(refetch)}>
                        <Button size="sm" variant="ghost" className="h-6 px-2 text-xs">block</Button>
                      </Confirm>
                    ) : <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => void act('devicesAllow', { id: x.id }, `allow ${x.id}`).then(refetch)}>allow</Button>
                  ) : null}
                </TableCell>
              </>
            )}
          />
        </PanelCard>
      )}
    </Query>
  )
}

function ConfigEditor({ name }: { name: string }) {
  const act = useAct()
  const q = useBridgeQuery<{ name: string; path: string; text: string }>('security', 'read', { name })
  const [draft, setDraft] = useState<{ name: string; text: string } | null>(null)
  if (q.isLoading) return <PanelSkeleton lines={1} />
  if (!q.data?.ok) return <ErrorCard error={q.data?.error ?? 'could not read'} />
  const orig = q.data.data?.text ?? ''
  const text = draft && draft.name === name ? draft.text : orig
  return (
    <div className="space-y-2">
      <p className="font-mono text-xs text-muted-foreground">{q.data.data?.path}</p>
      <Textarea value={text} onChange={(e) => setDraft({ name, text: e.target.value })} className="min-h-[24rem] font-mono text-xs" spellCheck={false} />
      <div className="flex gap-2">
        <Button size="sm" disabled={text === orig} onClick={() => void act('write', { name, text }, `saved ${name}`).then((okd) => { if (okd) { setDraft(null); void q.refetch() } })}>Check and save</Button>
        <Button size="sm" variant="outline" disabled={text === orig} onClick={() => setDraft(null)}>Revert</Button>
      </div>
      <p className="text-xs text-muted-foreground">Saving checks the file first and keeps a dated backup next to it. Nothing is restarted: use Services → restart afterwards.</p>
    </div>
  )
}

function ConfigsTab({ want }: { want: string }) {
  const [picked, setPicked] = useState<string | null>(null)
  return (
    <Query<ConfigRow[]> command="configs">
      {(rows) => {
        const name = picked ?? (rows.some((r) => r.name === want) ? want : rows[0]?.name)
        return (
          <PanelCard title="Configuration">
            <select className="mb-3 w-full rounded border bg-background px-2 py-1 text-xs" value={name} onChange={(e) => setPicked(e.target.value)} aria-label="Config file">
              {rows.map((r) => <option key={r.name} value={r.name}>{r.name} — {r.about}{r.exists ? '' : ' (missing)'}</option>)}
            </select>
            {name ? <ConfigEditor key={name} name={name} /> : null}
          </PanelCard>
        )
      }}
    </Query>
  )
}

function LogsTab({ want }: { want: string }) {
  const [picked, setPicked] = useState<string | null>(null)
  const name = picked ?? (LOGS.some(([k]) => k === want) ? want : 'security')
  return (
    <PanelCard title="Logs">
      <select className="mb-3 w-full rounded border bg-background px-2 py-1 text-xs" value={name} onChange={(e) => setPicked(e.target.value)} aria-label="Log">
        {LOGS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
      </select>
      <Query<{ files: string[]; lines: string[] }> command="log" args={{ name, lines: 300 }} interval={15000}>
        {(d) => (
          <pre className="sd-scroll max-h-[32rem] overflow-auto rounded bg-zinc-950/80 p-3 font-mono text-[11px] leading-relaxed text-zinc-300">
            {d.lines.join('\n') || `(nothing in ${d.files.join(', ')})`}
          </pre>
        )}
      </Query>
    </PanelCard>
  )
}

function SandboxTab() {
  const act = useAct()
  return (
    <Query<Sandbox> command="sandbox">
      {(d, refetch) => (
        <PanelCard
          title="Sandboxes"
          actions={
            <div className="flex gap-2">
              <Confirm title="Sandbox every program firejail has a profile for?" text="firecfg puts links in /usr/local/bin. Some programs may lose access to files or devices." onYes={() => void act('firecfg', { on: true }, 'firecfg').then(refetch)} disabled={!d.firejail}>
                <Button size="sm" variant="outline" disabled={!d.firejail}>Sandbox desktop apps</Button>
              </Confirm>
              <Button size="sm" variant="outline" disabled={!d.firecfg_links.length} onClick={() => void act('firecfg', { on: false }, 'firecfg removed').then(refetch)}>Remove firecfg links</Button>
            </div>
          }
        >
          <KV k="Firejail" v={d.firejail ? `installed, ${d.profiles} profiles, ${d.firecfg_links.length} programs sandboxed automatically` : 'not installed'} />
          <KV k="Bubblewrap" v={d.bubblewrap ? 'installed' : 'not installed'} />
          <KV k="Landlock" v={d.landlock ? 'running' : 'not running'} />
          {d.firecfg_links.length ? <p className="mt-3 font-mono text-xs text-muted-foreground">{d.firecfg_links.join(' ')}</p> : null}
        </PanelCard>
      )}
    </Query>
  )
}

// ── panel ───────────────────────────────────────────────────────────────

export default function SecurityPanel() {
  const avail = useBridgeQuery<{ installed: boolean; engine: string; root: boolean }>('security', 'available')
  const [tab, setTab] = useState('overview')
  const [want, setWant] = useState('')
  const goto = (t: string, key: string) => {
    setWant(key)
    setTab(t)
  }

  if (avail.isLoading) return <PanelSkeleton />
  const a = avail.data?.data
  return (
    <div>
      <PanelHeader
        title="Security"
        subtitle="The OscillateOS security engine — the same controls as the desktop Security window, one audit log for both."
        source={a?.installed ? 'live' : 'unavailable'}
        actions={<ShieldCheck className="h-5 w-5 text-muted-foreground" aria-hidden />}
      />
      {!a?.installed ? (
        <HintCard title="oscillateos-security not installed">
          <p>
            This panel drives <code className="font-mono text-xs">{a?.engine ?? '/usr/sbin/oscillateos-security'}</code>, the OscillateOS security engine. On
            OscillateOS: <code className="font-mono text-xs">cast oscillateos-security</code>. Other distributions: the Firewall, Network Security,
            Integrity and Hardware Alerts panels work without it.
          </p>
        </HintCard>
      ) : (
        <>
          {!a.root ? (
            <p className="mb-3 rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
              SysDeck is not running as root: changes go through sudo -n and fail if sudo would ask for a password, and root-only files show as unreadable.
            </p>
          ) : null}
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList className="h-auto flex-wrap">
              {[
                ['overview', 'Overview'], ['lsm', 'Kernel modules'], ['kernels', 'Security kernels'], ['harden', 'Hardening'],
                ['services', 'Services'], ['blocked', 'Blocked addresses'], ['listening', 'Network exposure'], ['integrity', 'File integrity'],
                ['devices', 'Devices'], ['configs', 'Configuration'], ['logs', 'Logs'], ['sandbox', 'Sandboxes'],
              ].map(([v, l]) => <TabsTrigger key={v} value={v} className="font-mono text-xs">{l}</TabsTrigger>)}
            </TabsList>
            <TabsContent value="overview" className="mt-4"><Overview /></TabsContent>
            <TabsContent value="lsm" className="mt-4"><LsmTab /></TabsContent>
            <TabsContent value="kernels" className="mt-4 space-y-4"><KernelsTab /><PaxRsbac /></TabsContent>
            <TabsContent value="harden" className="mt-4"><HardenTab /></TabsContent>
            <TabsContent value="services" className="mt-4"><ServicesTab goto={goto} /></TabsContent>
            <TabsContent value="blocked" className="mt-4"><BlockedTab /></TabsContent>
            <TabsContent value="listening" className="mt-4"><ListeningTab /></TabsContent>
            <TabsContent value="integrity" className="mt-4"><IntegrityTab /></TabsContent>
            <TabsContent value="devices" className="mt-4"><DevicesTab /></TabsContent>
            <TabsContent value="configs" className="mt-4"><ConfigsTab key={want} want={want} /></TabsContent>
            <TabsContent value="logs" className="mt-4"><LogsTab key={want} want={want} /></TabsContent>
            <TabsContent value="sandbox" className="mt-4"><SandboxTab /></TabsContent>
          </Tabs>
        </>
      )}
    </div>
  )
}
