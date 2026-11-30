#!/bin/bash
# The pre-registered batch: runs 1..5 one after another on the same side ports,
# then each graded on the checker's stack. No run is skipped or repeated.
#   run_batch.sh [prefix] [task]     (default prefix "run": run1 .. run5; task enclosure.md)
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
P=${1:-run}
T=${2:-enclosure.md}
for i in 1 2 3 4 5; do
  python3 -I "$HERE/run_cold.py" "$P$i" 8963 5465 5466 --task "$T"
done
for i in 1 2 3 4 5; do
  python3 -I "$HERE/grade_run.py" "/tmp/w2eval/runs/$P$i"
done
