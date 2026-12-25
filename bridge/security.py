#!/usr/bin/env python3
"""
SysDeck - Security Bridge Helper (OscillateOS security engine)
Author: Jeremy Anderson (https://dcos.net)

Thin front for /usr/sbin/oscillateos-security, the engine behind the
OscillateOS desktop Security window and the web console's Security panel.
All three front ends run the same engine, so they show the same state and
write the same audit log. The cockpit plugin runs this helper with
superuser "try" (reads) or "require" (changes).

Usage:
    python3 /usr/lib/sysdeck/bridge/security.py <engine command> [args...]
    python3 /usr/lib/sysdeck/bridge/security.py write NAME < FILE

Every command prints the engine's JSON envelope {"ok", "data", "messages"
| "error"}; a host without the engine gets {"ok": false, "installed": false}.
"""

import json
import os
import subprocess
import sys

ENGINE = os.environ.get("SYSDECK_SECURITY_ENGINE", "/usr/sbin/oscillateos-security")


def engine(argv: list[str], text: str | None = None) -> dict:
    if not os.path.exists(ENGINE):
        return {"ok": False, "installed": False,
                "error": f"{ENGINE} is not installed (the OscillateOS security engine)"}
    if any(a.startswith("-") and a not in ("-n", "--yes", "--dry-run", "--save", "--boot") for a in argv):
        return {"ok": False, "error": "unexpected option"}
    env = dict(os.environ, SMGL_SECURITY_USER="cockpit:" + (os.environ.get("SUDO_USER")
                                                             or os.environ.get("USER") or "unknown"))
    try:
        r = subprocess.run([ENGINE, *argv, "--json"], input=text, capture_output=True, text=True,
                           timeout=330, env=env)
    except (OSError, subprocess.TimeoutExpired) as e:
        return {"ok": False, "error": str(e)}
    last = (r.stdout.strip().splitlines() or [""])[-1]
    try:
        return json.loads(last)
    except ValueError:
        return {"ok": False, "error": (r.stderr or r.stdout).strip()[-400:] or f"engine exited {r.returncode}"}


def passthrough(name: str):
    return lambda args: engine([name, *args])


COMMANDS = {name: passthrough(name) for name in (
    "status", "lsm", "lockdown", "harden", "services", "service", "blocked", "block", "unblock",
    "listening", "configs", "read", "check", "log", "sandbox", "kernels", "pax", "rsbac",
    "integrity", "devices")}
COMMANDS["write"] = lambda args: engine(["write", *args], sys.stdin.read())
COMMANDS["available"] = lambda _args: {"ok": True, "data": {"installed": os.path.exists(ENGINE), "engine": ENGINE}}


def main(argv: list[str]) -> int:
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    cmd = COMMANDS.get(argv[0])
    if not cmd:
        print(f"Unknown subcommand: {argv[0]}", file=sys.stderr)
        return 2
    print(json.dumps(cmd(argv[1:])))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
