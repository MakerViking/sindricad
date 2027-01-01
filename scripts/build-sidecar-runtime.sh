#!/usr/bin/env bash
# Build a self-contained, RELOCATABLE Python runtime for the SindriCAD geometry
# sidecar, for bundling into the app (Tauri bundle.resources). Used by local bundle
# builds and CI. Bash covers Linux + macOS; the CI Windows leg runs the equivalent uv
# commands in PowerShell.
#
# Output layout (default: src-tauri/sidecar-runtime/):
#   sidecar-runtime/
#     python/              a python-build-standalone interpreter, copied in whole
#                          (relocatable by design), nothing installed into it
#     site-packages/       the locked deps, loaded via PYTHONPATH
#     app/                 the sidecar *.py sources (server.py, builder.py, ...)
# Launch:  PYTHONPATH=<runtime>/site-packages <runtime>/python/bin/python3.12 \
#            <runtime>/app/server.py   (cwd=<runtime>/app)
#
# Two things this gets right that a naive `uv pip install build123d` does not:
#   1. LOCKED versions. The sidecar is a uv project (sidecar/pyproject.toml + uv.lock);
#      the code is tested against those exact pins (build123d, cadquery-ocp-novtk, ...;
#      the versions are in the lock). Installing latest can break it. We install the
#      exported lock.
#   2. COPIED interpreter, not a symlink to uv's managed python, so the tree ships.
#
# VTK is removed (novtk): the sidecar's used surface never imports it (proven by the
# smoke suite with vtk blocked), and it is ~341 MB.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$REPO/src-tauri/sidecar-runtime}"
PYVER="3.12"
SIDE="$REPO/sidecar"

echo "[runtime] building into $OUT (python $PYVER, novtk, locked)"
rm -rf "$OUT"; mkdir -p "$OUT"

# 1. python-build-standalone interpreter, copied in whole (relocatable by design).
#    Kept pristine: packages go in a sibling site-packages/ loaded via PYTHONPATH, so
#    we never modify the interpreter (uv marks its managed pythons externally-managed).
uv python install "$PYVER"
PYBIN="$(uv python find "$PYVER")"
PYROOT="$(cd "$(dirname "$PYBIN")/.." && pwd)"   # standalone root (parent of bin/)
cp -a "$PYROOT/." "$OUT/python/"
PY="$OUT/python/bin/python3.12"

# 2. install the EXACT locked deps (matches the tested dev venv) into a plain target
#    dir: build123d, cadquery-ocp-novtk, numpy, scipy, websockets and what they need.
uv export --project "$SIDE" --frozen --no-dev --no-emit-project \
  --format requirements-txt -o "$OUT/requirements.txt"
uv pip install --python "$PY" --target "$OUT/site-packages" -r "$OUT/requirements.txt"

# 3. drop VTK (novtk): unused by the sidecar, ~341 MB. --target installs have no uv
#    uninstall, so remove the package files directly.
rm -rf "$OUT"/site-packages/vtkmodules "$OUT"/site-packages/vtk.py \
  "$OUT"/site-packages/vtk-*.dist-info 2>/dev/null || true

# 4. sidecar sources + precompile (read-only bundle: no .pyc writes at import time).
#    Ship only what the app RUNS: a blanket *.py put 14 test_*.py suites and a
#    spike script into every installer. Nothing imports them (checked statically
#    and by name), so they were pure dead weight in a 954 MB bundle. Keep this a
#    denylist, not an allowlist — a new sidecar module must ship by default, or
#    the app breaks in the packaged build only, which is the worst place to find out.
mkdir -p "$OUT/app"
for _src in "$SIDE"/*.py; do
  case "${_src##*/}" in
    test_*.py|spike_*.py) continue ;;
  esac
  cp "$_src" "$OUT/app/"
done
# Data the sidecar reads at import. thread_standards.json sits at the project root
# because the frontend imports the same table; the packaged sidecar reads it from
# app/. Copying only *.py left it out, and 0.1.241's engine could not start at all.
cp "$REPO/thread_standards.json" "$OUT/app/"
# selector_tuning.json sits in sidecar/ itself and holds the Norn-sealed scoring
# constants (TIE_BAND 0.05, ...) that geom_select.py loads over its hardcoded
# defaults (TIE_BAND 0.15). The loader swallows a missing file with no error, so
# leaving this out shipped the untuned defaults silently -- nothing crashed.
cp "$SIDE/selector_tuning.json" "$OUT/app/"
PYTHONPATH="$OUT/site-packages" "$PY" -m compileall -q "$OUT/app" "$OUT/site-packages" || true

# 5. smoke: import the geometry module with the packaged interpreter from app/, the
#    way the app launches it, so a file the sidecar needs at import that this script
#    did not ship fails the build here instead of on every user's machine. A missing
#    data file that an importer swallows (like selector_tuning.json above) would not
#    fail a plain `import builder`, so also assert the shipped tuning value matches
#    the source of truth, not a second hardcoded 0.05 in this script.
(cd "$OUT/app" && PYTHONPATH="$OUT/site-packages" "$PY" -c "import builder")
echo "[runtime] smoke: builder imports"
(cd "$OUT/app" && PYTHONPATH="$OUT/site-packages" "$PY" -c "
import json, geom_select as g
with open('selector_tuning.json') as f:
    want = json.load(f)['TIE_BAND']
assert g.TIE_BAND == want, f'packaged TIE_BAND {g.TIE_BAND} != selector_tuning.json {want}'
")
echo "[runtime] smoke: selector tuning loaded from the packaged file"

echo "[runtime] done: $OUT ($(du -sh "$OUT" 2>/dev/null | cut -f1))"
echo "[runtime] launch: PYTHONPATH=$OUT/site-packages $PY $OUT/app/server.py (cwd=$OUT/app)"
