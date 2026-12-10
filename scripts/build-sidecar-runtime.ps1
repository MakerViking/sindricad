# Windows equivalent of scripts/build-sidecar-runtime.sh: build a relocatable,
# self-contained Python runtime for the SindriCAD geometry sidecar and stage it for
# Tauri's bundle.resources. See the .sh for the full rationale (locked deps, novtk,
# copied-not-symlinked interpreter, packages in a sibling site-packages/ on PYTHONPATH).
#
# Output (default: src-tauri\sidecar-runtime\): python\ (interpreter),
# site-packages\ (deps), app\ (the sidecar *.py). Launch:
#   <runtime>\python\python.exe <runtime>\app\server.py   (cwd=<runtime>\app,
#   PYTHONPATH=<runtime>\site-packages)
$ErrorActionPreference = "Stop"

$repo = Split-Path -Parent $PSScriptRoot
$out  = if ($args.Count -ge 1) { $args[0] } else { Join-Path $repo "src-tauri\sidecar-runtime" }
$side = Join-Path $repo "sidecar"

Write-Host "[runtime] building into $out (python 3.12, novtk, locked)"
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
New-Item -ItemType Directory -Force -Path $out | Out-Null

# 1. python-build-standalone interpreter, copied in whole (on Windows python.exe sits
#    at the interpreter root; uv marks its managed pythons externally-managed, so we
#    install packages to a sibling dir via --target and keep the interpreter pristine).
uv python install 3.12
$pybin  = (uv python find 3.12).Trim()
$pyroot = Split-Path -Parent $pybin
New-Item -ItemType Directory -Force -Path (Join-Path $out "python") | Out-Null
Copy-Item -Recurse -Force (Join-Path $pyroot "*") (Join-Path $out "python")
$py = Join-Path $out "python\python.exe"

# 2. install the EXACT locked deps (matches the tested dev env) into a plain target dir.
$reqs = Join-Path $out "requirements.txt"
uv export --project $side --frozen --no-dev --no-emit-project --format requirements-txt -o $reqs
uv pip install --python $py --target (Join-Path $out "site-packages") -r $reqs

# 3. novtk is native to the locked stack; drop any vtk leftovers defensively.
Get-ChildItem -Path (Join-Path $out "site-packages") -Filter "vtk*" -ErrorAction SilentlyContinue |
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

# 4. sidecar sources + precompile (read-only bundle: no .pyc writes at import time).
#    Ship only what the app RUNS — mirrors the filter in build-sidecar-runtime.sh.
#    A blanket *.py put 14 test suites and a spike script into every installer.
#    Keep these two scripts in step: they are the same step for different OSes, and
#    a filter applied to only one silently ships a fatter bundle on the other.
New-Item -ItemType Directory -Force -Path (Join-Path $out "app") | Out-Null
Get-ChildItem -Path (Join-Path $side "*.py") -Exclude "test_*.py", "spike_*.py" |
  Copy-Item -Destination (Join-Path $out "app")
# Data the sidecar reads at import (see the .sh): thread_standards.json sits at the
# project root, shared with the frontend, and the packaged sidecar reads it from app\.
Copy-Item -Path (Join-Path $repo "thread_standards.json") -Destination (Join-Path $out "app")
# selector_tuning.json sits in sidecar\ itself and holds the Norn-sealed scoring
# constants (TIE_BAND 0.05, ...) that geom_select.py loads over its hardcoded
# defaults (TIE_BAND 0.15). The loader swallows a missing file with no error, so
# leaving this out shipped the untuned defaults silently -- nothing crashed.
Copy-Item -Path (Join-Path $side "selector_tuning.json") -Destination (Join-Path $out "app")
& $py -m compileall -q (Join-Path $out "app")

# 5. smoke: import the geometry module with the packaged interpreter from app\, the
#    way the app launches it (see the .sh). A native exit code does not trip
#    $ErrorActionPreference, so check it by hand. A missing data file that an
#    importer swallows (like selector_tuning.json above) would not fail a plain
#    `import builder`, so also assert the shipped tuning value matches the source
#    of truth, not a second hardcoded 0.05 in this script.
$env:PYTHONPATH = Join-Path $out "site-packages"
Push-Location (Join-Path $out "app")
& $py -c "import builder"
$smoke = $LASTEXITCODE
if ($smoke -eq 0) {
  & $py -c "import json, geom_select as g
with open('selector_tuning.json') as f:
    want = json.load(f)['TIE_BAND']
assert g.TIE_BAND == want, f'packaged TIE_BAND {g.TIE_BAND} != selector_tuning.json {want}'
"
  $smoke = $LASTEXITCODE
}
# windll_probe.py is what server.py runs when numpy's DLLs fail to load on a
# user's machine (14928c4f). Prove it shipped, finds numpy's DLL chain in the
# packaged layout, and loads every file in it with the real ctypes.WinDLL. numpy
# is imported first so its own loader has put the chain in place: this checks
# the probe, and leaves numpy's load order to the `import builder` above.
# The CPU half (97358a30) is checked on the real Windows API too: the runner
# has SSE4.2, so the features must read as present and there must be no
# verdict, which proves the feature read is wired, not merely silent.
if ($smoke -eq 0) {
  & $py -c "import numpy, windll_probe
r = windll_probe.main()
assert len(r) >= 2 and all(err is None for _, err in r), f'windll_probe on the packaged runtime: {r}'
f = windll_probe.cpu_features()
assert f and f['sse4_2'], f'IsProcessorFeaturePresent read on the runner: {f}'
assert windll_probe.numpy_version(), 'numpy version not found in the packaged metadata'
assert windll_probe.cpu_verdict() is None, 'a CPU verdict on a runner that has SSE4.2'
"
  $smoke = $LASTEXITCODE
}
Pop-Location
Remove-Item Env:PYTHONPATH
if ($smoke -ne 0) { throw "[runtime] smoke: builder, selector tuning or windll_probe failed (exit $smoke)" }
Write-Host "[runtime] smoke: builder imports, selector tuning loaded from the packaged file, numpy DLLs load"

Write-Host "[runtime] done: $out"
