#!/bin/bash
# One isolated SindriCAD stack for the AI-control eval: the worktree's sidecar on
# its own port and vite on its own port, logs in <dir>. Never 5173 / 8765.
# Usage: stack.sh <sidecar port> <vite port> <log dir>    (foreground; kill the
# process group to stop: it starts both under setsid and waits)
set -u
SP=$1; VP=$2; DIR=$3
WT=$(cd "$(dirname "$0")/../../.." && pwd)
case "$SP$VP" in *5173*|*8765*) echo "refusing the owner's ports" >&2; exit 2;; esac
mkdir -p "$DIR"
TOKEN=${SC_TOKEN:-evaltok}
(cd "$WT/sidecar" && exec env SINDRI_SIDECAR_PORT=$SP SINDRI_SIDECAR_TOKEN=$TOKEN \
  SINDRI_EXTRA_ORIGINS=http://localhost:$VP,http://127.0.0.1:$VP setsid "$WT/sidecar/.venv/bin/python" server.py) > "$DIR/sidecar.log" 2>&1 &
S=$!
(cd "$WT" && exec env VITE_SINDRI_WS=ws://127.0.0.1:$SP setsid "$WT/node_modules/.bin/vite" --port $VP --strictPort) > "$DIR/vite.log" 2>&1 &
V=$!
echo "$S $V" > "$DIR/stack.pids"
trap 'kill -- -$S -$V 2>/dev/null; kill $S $V 2>/dev/null' EXIT INT TERM
for i in $(seq 1 120); do grep -q "LISTENING $SP" "$DIR/sidecar.log" 2>/dev/null && break; sleep 1; done
for i in $(seq 1 60); do curl -s -o /dev/null "http://127.0.0.1:$VP/" && break; sleep 1; done
# up means OUR two processes are alive and ours listened: a port another
# process already held answers the curl above too
if ! kill -0 $S 2>/dev/null || ! kill -0 $V 2>/dev/null || ! grep -q "LISTENING $SP" "$DIR/sidecar.log"; then
  echo "STACK FAILED (port taken, or a process died; see $DIR)"; exit 1
fi
echo "STACK UP sidecar=$SP vite=$VP"
wait
