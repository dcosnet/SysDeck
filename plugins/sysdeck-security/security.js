/*
 * SysDeck - Security Panel (cockpit edition)
 * Author: Jeremy Anderson (https://dcos.net)
 *
 * The OscillateOS security engine (/usr/sbin/oscillateos-security) in
 * Cockpit: the same engine, controls and audit log as the desktop Security
 * window and the web console's Security panel. Reads run with superuser
 * "try"; every change asks Cockpit for administrative access ("require").
 */

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const TABS = [
    ["overview", "Overview"], ["lsm", "Kernel modules"], ["kernels", "Security kernels"], ["harden", "Hardening"],
    ["services", "Services"], ["blocked", "Blocked addresses"], ["listening", "Network exposure"],
    ["integrity", "File integrity"], ["devices", "Devices"], ["configs", "Configuration"], ["logs", "Logs"], ["sandbox", "Sandboxes"],
];
const LOGS = [["security", "changes (Security window, SysDeck, Cockpit)"], ["cowrie", "Cowrie honeypot"], ["falco", "Falco alerts"],
    ["sshguard", "sshd / sshguard"], ["scan", "scan meter"], ["opensnitch", "OpenSnitch daemon"], ["rsbac", "RSBAC decisions"],
    ["power", "shutdown / reboot requests"], ["sysdeck", "SysDeck web console"]];

function table(headers, rows) {
    if (!rows.length) return '<p class="suite-muted">nothing to show</p>';
    return `<table class="suite-table"><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead>
        <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}
const btn = (label, data, cls = "suite-btn-ghost") =>
    `<button class="suite-btn ${cls}" ${Object.entries(data).map(([k, v]) => `data-${k}="${esc(v)}"`).join(" ")}>${esc(label)}</button>`;
const card = (title, body, actions = "") =>
    `<div class="suite-card"><div class="suite-card-header suite-row-between"><h3 class="suite-card-title">${esc(title)}</h3><div>${actions}</div></div><div class="suite-card-body">${body}</div></div>`;
const yesno = (v) => (v ? '<span class="suite-badge success">yes</span>' : '<span class="suite-badge">no</span>');
const fp = (f) => (!f ? "" : f.state !== "ok" ? f.state : `${f.sha256 ? f.sha256.slice(0, 12) : "→ " + (f.link || "")} ${f.mode || ""} ${f.uid ?? ""}:${f.gid ?? ""}`);

export async function mount(panel, { bridge }) {
    const S = bridge.security;
    const state = { tab: "overview", want: "" };

    async function call(fn, label) {
        try {
            const r = await fn();
            if (!r || !r.ok) { alert(`${label} failed: ${(r && r.error) || "no answer"}`); return false; }
            return true;
        } catch (err) {
            alert(`${label} failed: ${err.message || err}`);
            return false;
        }
    }
    async function data(fn) {
        const r = await fn();
        if (!r || !r.ok) throw new Error((r && r.error) || "no answer from the engine");
        return r.data;
    }

    const views = {
        async overview() {
            const d = await data(S.status);
            const rows = [["Kernel", `${esc(d.lsm.kernel)} (${d.lsm.live ? "live ISO" : "installed"})${d.flavor !== "standard" ? ` — ${esc(d.flavor)} kernel` : ""}`],
                ["Security modules running", esc(d.lsm.running.join(", "))],
                ["Kernel lockdown", esc((d.lsm.details || {}).lockdown || "n/a")],
                ["Hardening", `${d.harden_ok} of ${d.harden_total} settings at the recommended value`],
                ["Blocked right now", `${d.blocked} address(es)`],
                ["Reachable from the network", esc((d.exposed || []).join(", ") || "nothing listens on the network")]];
            if (d.integrity) rows.push(["File integrity", d.integrity.baseline ? `${d.integrity.changed} file(s) changed since ${esc(d.integrity.baseline)}` : "no baseline yet"]);
            if (d.devices) rows.push(["Devices", d.devices.baseline ? `${d.devices.new} new since ${esc(d.devices.baseline)}` : "no baseline yet"]);
            for (const s of d.services.filter((x) => x.installed)) {
                rows.push([esc(s.about), [s.running ? "running" : s.running === false ? "stopped" : "", s.enabled ? "on at boot" : s.enabled === false ? "off at boot" : ""].filter(Boolean).join(", ")]);
            }
            return card("What protects this computer", table(["", ""], rows));
        },
        async lsm() {
            const d = await data(S.lsm);
            const rows = d.lsms.map((l) => [`<span class="suite-mono">${esc(l.name)}</span>`, yesno(l.built), yesno(l.running), yesno(l.next_boot),
                esc(l.about), l.built && l.kind !== "base" && !d.live ? btn(l.next_boot ? "off at boot" : "on at boot", { act: "lsmBoot", name: l.name, on: l.next_boot ? "" : "1" }) : ""]);
            const lk = `<p>Lockdown now: <b>${esc((d.details || {}).lockdown || "n/a")}</b></p>
                ${["integrity", "confidentiality"].map((l) => btn(`raise to ${l} now`, { act: "lockdown", level: l })).join(" ")}
                ${d.live ? "" : ["none", "integrity", "confidentiality"].map((l) => btn(`${l} at boot`, { act: "lockdown", level: l, boot: "1" })).join(" ")}`;
            return card("Kernel security modules", `<p class="suite-muted">Boot changes edit /etc/default/grub and regenerate grub.cfg (backups kept). Next boot list from: ${esc(d.next_from)}.</p>` +
                table(["module", "built in", "running", "at next boot", "what it does", ""], rows)) + card("Kernel lockdown", lk);
        },
        async kernels() {
            const [k, p, r] = await Promise.all([data(S.kernels), data(S.pax).catch(() => null), data(S.rsbac).catch(() => null)]);
            let html = card("Security kernels (OpenPaX / RSBAC)", `<p class="suite-muted">Running ${esc(k.running)} (${esc(k.flavor)}). Installed: ${esc(k.installed.map((x) => x.release).join(", ") || "none")}.</p>` +
                table(["boot entry", "in GRUB menu", "what it boots", ""], k.entries.map((e) => [esc(e.name), yesno(e.on), esc(e.about), k.live ? "" : btn(e.on ? "remove" : "add", { act: "kernelEntry", key: e.name, on: e.on ? "" : "1" })])));
            if (p) {
                html += card("OpenPaX", `<p class="suite-muted">${p.running ? (p.softmode === "1" ? "running, soft mode" : "running, enforcing W^X") : "not running"}</p>
                    ${btn("soft mode on", { act: "paxSoftmode", on: "1" })} ${btn("enforce W^X", { act: "paxSoftmode", on: "" })} ${btn("mark JIT programs", { act: "paxMarkJit" })}
                    <div class="suite-row" style="margin:8px 0"><input class="suite-input" id="pax-prog" placeholder="program or full path"><input class="suite-input" id="pax-flags" value="m" style="width:5em">${btn("mark", { act: "paxMark" })}</div>` +
                    table(["flags", "program", ""], p.marked.map((m) => [esc(m.flags), `<span class="suite-mono">${esc(m.path)}</span>`, btn("clear", { act: "paxClear", program: m.path })])));
            }
            if (r) {
                html += card("RSBAC", `<p class="suite-muted">${r.running ? `running, ${r.mode === "Secure" ? "enforcing" : "soft mode (log only)"}` : "not running"}</p>
                    ${btn("soft mode on", { act: "rsbacSoftmode", on: "1" })} ${btn("enforce", { act: "rsbacSoftmode", on: "" })}` +
                    table(["module", "state", ""], Object.entries(r.modules).map(([m, v]) => [esc(m), esc(v), ["on", "off", "soft", "unsoft"].map((st) => btn(st, { act: "rsbacModule", name: m, st })).join(" ")])));
            }
            return html;
        },
        async harden() {
            const rows = (await data(S.harden)).filter((r) => r.available);
            return card("Kernel hardening (sysctl)", table(["setting", "now", "saved", "recommended", "what it does", ""],
                rows.map((r) => [`<span class="suite-mono">${esc(r.key)}</span>`, `<span class="${r.ok ? "" : "suite-warn"}">${esc(r.now || "—")}</span>`, esc(r.saved || "—"), esc(r.recommended), esc(r.note),
                    r.ok ? "" : btn("fix", { act: "hardenSet", key: r.key, value: r.recommended })])), btn("apply recommended", { act: "hardenRecommended" }, "suite-btn-primary"));
        },
        async services() {
            const rows = await data(S.services);
            return card("Security services", `<p class="suite-muted">“At boot” is the init script's execute bit (simpleinit). Nothing starts at boot unless switched on.</p>` +
                table(["service", "at boot", "now", "what it is", ""], rows.map((s) => [esc(s.name),
                    s.installed ? (s.enabled ? "on" : "off") : "not installed", s.installed ? (s.running ? "running" : "stopped") : "", esc(s.about + (s.note ? " — " + s.note : "")),
                    s.installed && s.manageable ? ["start", "stop", "restart", s.enabled ? "disable" : "enable"].map((a) => btn(a, { act: "service", name: s.name, action: a })).join(" ") +
                        (s.configs[0] ? " " + btn("settings", { go: "configs", key: s.configs[0] }) : "") + (s.log ? " " + btn("log", { go: "logs", key: s.log }) : "") : ""])));
        },
        async blocked() {
            const rows = await data(S.blocked);
            return card("Blocked addresses", `<div class="suite-row" style="margin-bottom:8px"><input class="suite-input" id="block-addr" placeholder="address or network to block (until reboot)">${btn("block", { act: "block" }, "suite-btn-primary")}</div>` +
                table(["address", "by", "note", ""], rows.map((r) => [`<span class="suite-mono">${esc(r.address)}</span>`, esc(r.by), esc(r.note || ""), btn("unblock", { act: "unblock", address: r.by === "manual" ? r.address : r.address.split("/")[0] })])));
        },
        async listening() {
            const rows = await data(S.listening);
            return card("Network exposure", table(["proto", "address", "port", "reachable from", "program"],
                rows.map((r) => [esc(r.proto), `<span class="suite-mono">${esc(r.address)}</span>`, esc(r.port), `<span class="${r.exposed ? "suite-warn" : "suite-muted"}">${esc(r.scope)}</span>`, esc(r.process)])));
        },
        async integrity() {
            const d = await data(S.integrity);
            const head = d.baseline ? `Baseline of ${d.count} files from ${esc(d.baseline)} by ${esc(d.by || "root")}: ${d.changed} changed.` : "No baseline yet: record one while you trust the system.";
            return card("File integrity", `<p class="suite-muted">${head}</p>` + table(["change", "file", "before", "now", ""],
                d.rows.map((r) => [esc(r.change), `<span class="suite-mono">${esc(r.path)}</span>`, `<span class="suite-mono">${esc(fp(r.was))}</span>`, `<span class="suite-mono">${esc(fp(r.now))}</span>`, btn("accept", { act: "integrityAccept", path: r.path })])),
                btn("check now", { go: "integrity" }) + " " + btn("record baseline", { act: "integrityBaseline" }, "suite-btn-primary"));
        },
        async devices() {
            const d = await data(S.devices);
            return card("Devices", `<p class="suite-muted">${d.baseline ? `Baseline ${esc(d.baseline)}: ${d.new} new device(s).` : "No baseline yet."} Blocking switches a USB or Thunderbolt device off until it is unplugged or the computer restarts.</p>` +
                table(["", "device", "kind", "id", "name", "state", ""], d.devices.filter((x) => x.bus !== "pci").map((x) => [x.known === false ? '<span class="suite-badge warning">NEW</span>' : "",
                    `<span class="suite-mono">${esc(x.id)}</span>`, esc(x.kind), esc(x.vidpid), esc(x.name), x.authorized ? "allowed" : "blocked",
                    (x.known === false ? btn("trust", { act: "devicesTrust", id: x.id }) + " " : "") + (x.blockable && x.kind !== "usb-hub" ? btn(x.authorized ? "block" : "allow", { act: x.authorized ? "devicesBlock" : "devicesAllow", id: x.id, hid: x.kind === "usb-hid" ? "1" : "" }) : "")])),
                btn("trust everything attached now", { act: "devicesBaseline" }, "suite-btn-primary"));
        },
        async configs() {
            const rows = await data(S.configs);
            const name = rows.some((r) => r.name === state.want) ? state.want : rows[0].name;
            const f = await data(() => S.read(name));
            return card("Configuration", `<select class="suite-input" id="cfg-pick">${rows.map((r) => `<option value="${esc(r.name)}" ${r.name === name ? "selected" : ""}>${esc(r.name)} — ${esc(r.about)}${r.exists ? "" : " (missing)"}</option>`).join("")}</select>
                <p class="suite-muted suite-mono">${esc(f.path)}</p><textarea id="cfg-text" class="suite-input suite-mono" style="width:100%;min-height:24em" spellcheck="false">${esc(f.text)}</textarea>
                <p>${btn("check and save", { act: "write", name }, "suite-btn-primary")} <span class="suite-muted">A dated backup is kept; nothing is restarted.</span></p>`);
        },
        async logs() {
            const name = LOGS.some(([k]) => k === state.want) ? state.want : "security";
            const d = await data(() => S.log(name, 300));
            return card("Logs", `<select class="suite-input" id="log-pick">${LOGS.map(([k, l]) => `<option value="${k}" ${k === name ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>
                <pre class="suite-mono" style="white-space:pre-wrap;max-height:32em;overflow:auto">${esc(d.lines.join("\n") || `(nothing in ${d.files.join(", ")})`)}</pre>`);
        },
        async sandbox() {
            const d = await data(S.sandbox);
            return card("Sandboxes", table(["", ""], [["Firejail", d.firejail ? `installed, ${d.profiles} profiles, ${d.firecfg_links.length} programs sandboxed automatically` : "not installed"],
                ["Bubblewrap", d.bubblewrap ? "installed" : "not installed"], ["Landlock", d.landlock ? "running" : "not running"]]),
                (d.firejail ? btn("sandbox desktop apps (firecfg)", { act: "firecfg", on: "1" }) : "") + (d.firecfg_links.length ? " " + btn("remove firecfg links", { act: "firecfg", on: "" }) : ""));
        },
    };

    const ACTIONS = {
        lsmBoot: (b) => confirm(`Turn ${b.name} ${b.on ? "on" : "off"} at the next boot? (regenerates grub.cfg)`) && S.lsmBoot(b.name, !!b.on),
        lockdown: (b) => confirm(b.boot ? `Use lockdown=${b.level} at every boot?` : `Raise lockdown to ${b.level} now? It cannot be lowered until reboot.`) && S.lockdown(b.level, !!b.boot),
        kernelEntry: (b) => confirm(`${b.on ? "Add" : "Remove"} the ${b.key} boot entry? (regenerates grub.cfg)`) && S.kernelEntry(b.key, !!b.on),
        paxSoftmode: (b) => (b.on || confirm("Enforce W^X for every program not marked m? Unmarked JIT programs will crash.")) && S.paxSoftmode(!!b.on),
        paxMarkJit: () => confirm("Mark every JIT program found with m?") && S.paxMarkJit(),
        paxMark: () => { const p = panel.querySelector("#pax-prog").value.trim(); const f = panel.querySelector("#pax-flags").value.trim(); return p && f && S.paxMark(p, f); },
        paxClear: (b) => S.paxMark(b.program, "clear"),
        rsbacSoftmode: (b) => (b.on || confirm("Enforce RSBAC now? Without a policy su and new logins are refused until reboot.")) && S.rsbacSoftmode(!!b.on),
        rsbacModule: (b) => confirm(`RSBAC module ${b.name}: ${b.st} (until reboot)?`) && S.rsbacModule(b.name, b.st),
        hardenSet: (b) => confirm(`Set ${b.key} = ${b.value} now and at boot?`) && S.hardenSet(b.key, b.value),
        hardenRecommended: () => confirm("Apply and keep every recommended value?") && S.hardenRecommended(),
        service: (b) => S.service(b.name, b.action),
        block: () => { const a = panel.querySelector("#block-addr").value.trim(); return a && confirm(`Drop all incoming traffic from ${a} until reboot?`) && S.block(a); },
        unblock: (b) => confirm(`Unblock ${b.address}?`) && S.unblock(b.address),
        integrityBaseline: () => confirm("Record the current state of every watched file as trusted?") && S.integrityBaseline(),
        integrityAccept: (b) => confirm(`Accept the current state of ${b.path}?`) && S.integrityAccept(b.path),
        devicesBaseline: () => confirm("Trust every device attached now?") && S.devicesBaseline(),
        devicesTrust: (b) => S.devicesTrust(b.id),
        devicesBlock: (b) => confirm(b.hid ? "This is a keyboard, mouse or similar input device. Block it anyway?" : "Block this device until it is unplugged?") && S.devicesBlock(b.id),
        devicesAllow: (b) => S.devicesAllow(b.id),
        write: (b) => S.write(b.name, panel.querySelector("#cfg-text").value),
        firecfg: (b) => (!b.on || confirm("Sandbox every program firejail has a profile for?")) && S.firecfg(!!b.on),
    };

    async function render() {
        const body = panel.querySelector("#sec-body");
        panel.querySelectorAll("[data-tab]").forEach((t) => t.classList.toggle("suite-btn-primary", t.dataset.tab === state.tab));
        body.innerHTML = '<div class="suite-skeleton-line"></div>';
        try {
            body.innerHTML = await views[state.tab]();
        } catch (err) {
            body.innerHTML = card("Engine error", `<p class="suite-mono">${esc(err.message || err)}</p>`);
        }
    }

    const avail = await bridge.security.available().catch(() => null);
    panel.innerHTML = `<header><h2 class="suite-panel-title">Security</h2>
        <p class="suite-panel-subtitle">The OscillateOS security engine — the same controls as the desktop Security window and the SysDeck web console, one audit log.</p></header>`;
    if (!avail || !avail.ok || !avail.data.installed) {
        panel.innerHTML += card("oscillateos-security not installed", `<p>This page drives <code>/usr/sbin/oscillateos-security</code>. On OscillateOS: <code>cast oscillateos-security</code>.</p>`);
        return;
    }
    panel.innerHTML += `<div class="suite-row" style="flex-wrap:wrap;gap:4px;margin:8px 0">${TABS.map(([k, l]) => `<button class="suite-btn" data-tab="${k}">${esc(l)}</button>`).join("")}</div><div id="sec-body"></div>`;
    panel.addEventListener("click", async (ev) => {
        const t = ev.target.closest("button");
        if (!t) return;
        if (t.dataset.tab) { state.tab = t.dataset.tab; state.want = ""; return render(); }
        if (t.dataset.go) { state.tab = t.dataset.go; state.want = t.dataset.key || ""; return render(); }
        const fn = ACTIONS[t.dataset.act];
        if (!fn) return;
        t.disabled = true;
        const p = fn(t.dataset);
        if (p && await call(() => p, t.textContent)) await render();
        t.disabled = false;
    });
    panel.addEventListener("change", (ev) => {
        if (ev.target.id === "cfg-pick") { state.want = ev.target.value; render(); }
        if (ev.target.id === "log-pick") { state.want = ev.target.value; render(); }
    });
    render();
}
