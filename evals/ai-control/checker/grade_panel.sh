#!/bin/bash
# Grade one sloped-panel build (and optionally its change), like grade.sh.
#   grade_cam.sh <work dir> <build.json> [<change.json> <calls.jsonl> <since> [<until>]]
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
PY="$HERE/../../../sidecar/.venv/bin/python"
URL=${CHECK_URL:-http://localhost:5471}
W=$1; B=$2
mkdir -p "$W"
flock /tmp/m3/occt.lock "$PY" -I "$HERE/check_panel.py" --url "$URL" --doc "$B" --work "$W/build" 2>>"$W/stderr.log"
if [ $# -ge 5 ]; then
  flock /tmp/m3/occt.lock "$PY" -I "$HERE/check_panel.py" --url "$URL" --phase change --doc "$3" --work "$W/change" \
    --prior "$B" --prior-work "$W/build" --calls "$4" --since "$5" ${6:+--until "$6"} 2>>"$W/stderr.log"
fi
