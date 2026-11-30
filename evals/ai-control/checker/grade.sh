#!/bin/bash
# Grade one build (and optionally its change) with the checker, against a
# running checker stack (default http://localhost:5471). Heavy: takes the OCCT lock.
#   grade.sh <work dir> <build.json> [<change.json> <calls.jsonl> <since>]
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
PY="$HERE/../../../sidecar/.venv/bin/python"
URL=${CHECK_URL:-http://localhost:5471}
W=$1; B=$2
mkdir -p "$W"
flock /tmp/m3/occt.lock "$PY" -I "$HERE/check_enclosure.py" --url "$URL" --doc "$B" --work "$W/build" 2>>"$W/stderr.log"
if [ $# -ge 5 ]; then
  flock /tmp/m3/occt.lock "$PY" -I "$HERE/check_enclosure.py" --url "$URL" --phase change --doc "$3" --work "$W/change" \
    --prior "$B" --prior-work "$W/build" --calls "$4" --since "$5" 2>>"$W/stderr.log"
fi
