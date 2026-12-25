#!/bin/bash
# End-to-end test of fester with real builds: a throwaway git repo, one
# good target (compile, test, artifact), a failing one (retry, skip), a slow
# one (cancel kills the step), one pinned to an unreachable node, a cache
# rebuild, bad requests and the WebSocket. Needs git, cc, make, curl,
# python3, node >= 22.13. As root the steps run as "nobody".
# Usage: tests/e2e.sh   (after npm run fester:build); all state in a temp dir.
set -u
FD=$(cd "$(dirname "$0")/.." && pwd)
[ -f "$FD/dist/index.js" ] || { echo "build first: npm run fester:build"; exit 1; }
T=$(mktemp -d /tmp/fester-e2e.XXXXXX); chmod 755 "$T"
trap 'rm -rf "${T:?}"' EXIT
RUNAS=$( [ "$(id -u)" = 0 ] && echo nobody || id -un )
mkdir -p $T/src; cd $T/src
cat > Makefile <<'MK'
all: hello
hello: hello.c
	cc -O2 -o hello hello.c
check: hello
	./hello | grep -q fester
slow:
	sleep 30
MK
printf '#include <stdio.h>\nint main(void){puts("hello from fester");return 0;}\n' > hello.c
git init -q -b main . && git add . && git -c user.email=t@t -c user.name=t commit -qm init
git clone -q --bare . $T/repo.git
chmod -R a+rX $T; [ "$(id -u)" = 0 ] && chown -R nobody $T/repo.git
cat > $T/fester.json <<JSON
{ "workdir": "$T/state", "run_as": "$RUNAS",
  "projects": [
   { "name": "hello", "repo": "$T/repo.git", "ref": "main", "cache": true,
     "targets": [
       { "name": "x86_64", "arch": "x86_64", "system": "make",
         "steps": [ {"name":"compile","command":"make"}, {"name":"test","command":"make check"} ],
         "artifacts": ["hello"] },
       { "name": "broken", "arch": "x86_64", "steps": [ {"name":"compile","command":"echo about to fail; exit 3"}, {"name":"package","command":"true"} ] },
       { "name": "slow", "steps": [ {"name":"wait","command":"make slow"} ] },
       { "name": "remote", "steps": [ {"name":"x","command":"true"} ], "nodes": ["deadnode"] }
     ] } ] }
JSON
echo '[{"name":"deadnode","host":"127.0.0.9","port":1,"max_jobs":2}]' > $T/nodes.json
mkdir -p $T/state; chmod 755 $T/state
cd "$FD"
FESTER_CONFIG=$T/fester.json FESTER_NODES=$T/nodes.json FESTER_SYSDECK_DB=/nonexistent FESTER_ALLOW_UNAUTHENTICATED=1 FESTER_PORT=39310 \
  setsid node dist/index.js > $T/fester.log 2>&1 & P=$!
for i in $(seq 40); do curl -s -o /dev/null http://127.0.0.1:39310/ && break; sleep 0.25; done
A=http://127.0.0.1:39310/api
j() { curl -s -H 'Content-Type: application/json' "$@"; }
waitb() { for i in $(seq 120); do s=$(j $A/builds/$1 | python3 -c 'import sys,json;print(json.load(sys.stdin)["build"]["state"])'); [ "$s" = running ] || { echo "$s"; return; }; sleep 0.5; done; echo timeout; }
echo "== health"; j $A/health; echo
echo "== targets"; j $A/targets | python3 -c 'import sys,json;d=json.load(sys.stdin);print([(p["name"],[(t["name"],t["steps"]) for t in p["targets"]]) for p in d["projects"]], d["config"])'
echo "== build 1 (x86_64 + broken)"; B=$(j -X POST -d '{"project":"hello","targets":["x86_64","broken"],"retries":1}' $A/build | python3 -c 'import sys,json;print(json.load(sys.stdin)["build_id"])'); echo $B; waitb $B
j $A/builds/$B | python3 -c '
import sys,json;b=json.load(sys.stdin)["build"]
for a in b["actions"]: print(" ",a["name"],a["state"],a.get("node"),"rc",a.get("rc"),"attempts",a.get("attempts"),"|",a.get("reason") or "", "|", (a.get("output") or [""])[-1][:60])
print("  placement",b["placement"])'
echo "== log of broken compile"; j "$A/builds/$B/log?action=hello:broken:compile" | python3 -c 'import sys,json;print(json.load(sys.stdin)["log"])'
echo "== build 2 (x86_64 again: cache)"; B2=$(j -X POST -d '{"project":"hello","targets":["x86_64"]}' $A/build | python3 -c 'import sys,json;print(json.load(sys.stdin)["build_id"])'); waitb $B2
j $A/builds/$B2 | python3 -c '
import sys,json;b=json.load(sys.stdin)["build"]
for a in b["actions"]: print(" ",a["name"],a["state"],"cache" if a.get("cacheHit") else "", a.get("reason") or "")'
echo "== build 3 (slow, cancel)"; B3=$(j -X POST -d '{"project":"hello","targets":["slow"]}' $A/build | python3 -c 'import sys,json;print(json.load(sys.stdin)["build_id"])'); sleep 3
pgrep -u $RUNAS -a sleep | head -2; j -X POST $A/builds/$B3/cancel; echo; waitb $B3; sleep 1; echo "sleep left: $(pgrep -u $RUNAS -c sleep)"
echo "== build 4 (remote target, dead node)"; B4=$(j -X POST -d '{"project":"hello","targets":["remote"]}' $A/build | python3 -c 'import sys,json;print(json.load(sys.stdin)["build_id"])'); sleep 13
j $A/nodes | python3 -c 'import sys,json;[print(" ",n["name"],n["state"],n.get("cpu_load"),n.get("cpus"),n.get("problem")) for n in json.load(sys.stdin)["nodes"]]'
j $A/builds/$B4 | python3 -c 'import sys,json;b=json.load(sys.stdin)["build"];print("  ",b["state"],[(a["name"],a["state"]) for a in b["actions"]])'
j -X POST $A/builds/$B4/cancel; echo; waitb $B4
echo "== bad requests"; j -X POST -d '{"project":"nope","targets":["x"]}' $A/build; echo; j -X POST -d '{"project":"hello","targets":["x86_64"],"retries":9}' $A/build; echo
j -X POST -d '{"key":"node:localhost","value":"avoid"}' $A/policy/set; j $A/policy; echo
echo "== artifacts / files owned by"; ls -la $T/state/work/hello/x86_64/src/hello; stat -c '%U %a %n' $T/state/logs $T/state/work
echo "== WS"; node -e '
const ws=new WebSocket("ws://127.0.0.1:39310/");ws.onmessage=e=>{const m=JSON.parse(e.data);console.log("ws:",m.type,m.service||m.name||"");if(m.type==="hello"){ws.send(JSON.stringify({type:"subscribe",buildId:"x"}))}if(m.type==="subscribed"){ws.close()}};ws.onerror=e=>console.log("ws error",e.message)' ; sleep 0.5
kill $P; wait $P 2>/dev/null
echo "== service log"; cat $T/fester.log
