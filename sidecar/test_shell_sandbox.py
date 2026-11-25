"""A Shell on a big IMPORTED body runs its kernel offset outside the worker.

Edit batteries 1 to 3 (2026-11-22): Shell on faceted import bodies SEGFAULTED
the sidecar (enclosure-0002, mixed-0001, thingi-153948: the worker gone, the
app's geometry with it) or ran for minutes on a frozen app (Thomas's phone
case over 400 s, thingi-447330 over 300 s). The kernel call now runs in a
throwaway process on an import past 300 faces, with a deadline, and its result
comes back exact. A body made in SindriCAD keeps the in-process call at any
size (review 2026-11-22: a native 1,206-face Shell that builds in 29.5 s was
refused at the sandbox's 20 s deadline).

The tests inject the failure instead of waiting for a real one: the worker's
own BRepOffsetAPI_MakeThickSolid is replaced by a SIGSEGV (so a kernel call
left in the worker kills the test's child), and the sandbox's interpreter is
replaced by one that crashes or hangs. Every edit runs in a child process, so
a crash is a failed assertion, not a dead test runner. The "imported" plate
is a real import: the plate written as BREP with 1e-5 mm edge tolerances (an
import's, `_carries_import_tolerance`) and read back through import_geometry.

Run:  uv run python test_shell_sandbox.py
"""

import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import uuid

PASS = "✓"
HERE = os.path.dirname(os.path.abspath(__file__))


def _plate():
    """A 60 x 40 x 10 plate pierced by a 20 x 15 grid of r0.5 holes: 306
    faces, past the sandbox line. The grid sits off centre (x -27.0..26.2,
    y -17.9..17.1), so no face has a mirror twin: opening the wrong face
    moves the result's centre of mass."""
    circles = [{"type": "circle", "radius": 0.5, "x": -27.0 + 2.8 * i, "y": -17.9 + 2.5 * j}
               for i in range(20) for j in range(15)]
    return [
        {"id": "b", "type": "box", "length": 60, "width": 40, "height": 10},
        {"id": "s1", "type": "sketch",
         "plane": {"origin": [0, 0, 5], "normal": [0, 0, 1], "xdir": [1, 0, 0]},
         "entities": circles},
        {"id": "e1", "type": "extrude", "sketch": "s1", "distance": -10,
         "operation": "cut", "body": "body1"},
    ]


# The same plate as an import: built, loosened to an import's tolerance,
# written as BREP and read back. Sets `feats` in the child.
IMPORTED = (
    "from build123d import export_brep\n"
    "from OCP.ShapeFix import ShapeFix_ShapeTolerance\n"
    "from OCP.TopAbs import TopAbs_EDGE\n"
    "import tempfile\n"
    "_p0, _e0, _b0 = builder.rebuild({'parameters': {}, 'features': PLATE})\n"
    "_s0 = _b0[0]['shape']\n"
    "ShapeFix_ShapeTolerance().SetTolerance(_s0.wrapped, 1e-5, TopAbs_EDGE)\n"
    "_f = os.path.join(tempfile.mkdtemp(), 'plate.brep')\n"
    "export_brep(_s0, _f)\n"
    "_imp = builder.import_geometry(_f, 'brep')\n"
    "BASE = [{'id': 'f1', 'type': 'import', 'format': 'brep', 'name': 'plate',\n"
    "         'geom': _imp['geom']}]\n"
)
NATIVE = "BASE = PLATE\n"


def _shell(point, thickness=0.5):
    return {"id": "sh", "type": "shell", "thickness": thickness,
            "faces": [{"kind": "face", "by": "nearest", "point": point, "body": "body1"}]}


# The +X side: not face 0, and (grid off centre) not symmetric to any other.
SIDE = _shell([30, 0.3, 0.7])
OTHER_SIDE = _shell([-30, 0.3, 0.7])


def _child(base, prelude, extra, timeout=300):
    """Rebuild BASE + `extra` in a fresh interpreter: `base` (IMPORTED or
    NATIVE) builds BASE, then `prelude` (the injection) runs, then the edit."""
    src = (
        "import json, os, signal, sys, time, builder\n"
        "from OCP.BRepCheck import BRepCheck_Analyzer\n"
        f"PLATE = {_plate()!r}\n"
        + base + prelude +
        "\nt0 = time.perf_counter()\n"
        f"_p, err, bodies = builder.rebuild({{'parameters': {{}}, 'features': BASE + {extra!r}}})\n"
        "dt = time.perf_counter() - t0\n"
        "s = [b for b in bodies if b.get('shape') is not None][0]['shape']\n"
        "c = s.center()\n"
        "print('RES ' + json.dumps({'err': [str(e.get('message', e)) for e in err],\n"
        "    'faces': len(s.faces()), 'solids': len(s.solids()), 'vol': s.volume, 's': dt,\n"
        "    'c': [c.X, c.Y, c.Z], 'type': type(s).__name__,\n"
        "    'loose': builder._carries_import_tolerance(s),\n"
        "    'valid': BRepCheck_Analyzer(s.wrapped).IsValid()}), flush=True)\n"
    )
    p = subprocess.run([sys.executable, "-c", src], cwd=HERE, capture_output=True, text=True,
                       timeout=timeout)
    for line in p.stdout.splitlines():
        if line.startswith("RES "):
            return json.loads(line[4:])
    raise AssertionError(f"the Shell took the process down (rc={p.returncode}): "
                         f"{(p.stderr or '')[-300:]}")


# The worker's kernel call, replaced by a crash: the class build123d's
# offset_3d builds, so anything that runs the Shell kernel in this process dies.
CRASH_IN_WORKER = (
    "import build123d.topology.three_d as _td\n"
    "_td.BRepOffsetAPI_MakeThickSolid = lambda *a, **k: os.kill(os.getpid(), signal.SIGSEGV)\n"
)
IN_PROCESS = "builder._SHELL_SANDBOX_MAX_FACES = 10 ** 9\n"


def _fake_python(body):
    d = tempfile.mkdtemp()
    path = os.path.join(d, "python")
    with open(path, "w") as fh:
        fh.write("#!/bin/sh\n" + body + "\n")
    os.chmod(path, 0o755)
    return path


def _same(r, ref):
    assert r["faces"] == ref["faces"] and r["solids"] == ref["solids"], (r, ref)
    assert r["type"] == ref["type"], (r["type"], ref["type"])
    assert abs(r["vol"] - ref["vol"]) < 1e-9 * abs(ref["vol"]), (r["vol"], ref["vol"])
    assert max(abs(a - b) for a, b in zip(r["c"], ref["c"])) < 1e-6, (r["c"], ref["c"])


def test_the_plates_are_past_the_sandbox_line():
    r = _child(IMPORTED, "", [])
    assert not r["err"] and r["faces"] == 306 and r["loose"], r
    n = _child(NATIVE, "", [])
    assert not n["err"] and n["faces"] == 306 and not n["loose"], n
    print(f"{PASS} fixtures: a perforated plate of {r['faces']} faces, imported and native")


def test_a_big_imported_shell_never_runs_the_kernel_in_the_worker():
    """RED before the sandbox: the worker's own kernel is called and the
    process dies. The reference is the IN-PROCESS Shell of the same body
    (sandbox line out of reach), so this compares the sandbox with the path
    it replaces; the other side's opening shows the comparison can tell."""
    r = _child(IMPORTED, CRASH_IN_WORKER, [SIDE])
    assert not r["err"], r["err"]
    assert r["valid"] and r["solids"] == 1, r
    ref = _child(IMPORTED, IN_PROCESS, [SIDE])
    assert not ref["err"], ref["err"]
    _same(r, ref)
    other = _child(IMPORTED, IN_PROCESS, [OTHER_SIDE])
    assert abs(other["c"][0] - ref["c"][0]) > 1e-3, (other["c"], ref["c"])
    print(f"{PASS} the imported Shell ran in the sandbox and came back as the in-process "
          f"one: {r['faces']} faces, {r['vol']:.4f} mm3 ({r['s']:.2f} s vs {ref['s']:.2f} s)")


def test_a_big_native_shell_stays_in_the_worker():
    """Review 2026-11-22: the sandbox went by face count alone, so a native
    Shell past 300 faces paid the fork (306 faces: 2.7 -> 4.6 s) and a native
    1,206-face one that builds in 29.5 s was refused at the deadline. RED
    before: the sandbox's interpreter (a crash here) is asked, and the Shell
    is refused."""
    py = _fake_python("kill -SEGV $$")
    r = _child(NATIVE, f"sys.executable = {py!r}\n", [SIDE])
    assert not r["err"], r["err"]
    ref = _child(NATIVE, IN_PROCESS, [SIDE])
    _same(r, ref)
    print(f"{PASS} a native {306}-face Shell runs in the worker: {r['faces']} faces, "
          f"{r['s']:.2f} s (in-process reference {ref['s']:.2f} s)")


def test_a_sandbox_that_crashes_is_refused_in_words():
    py = _fake_python("kill -SEGV $$")
    r = _child(IMPORTED, CRASH_IN_WORKER + f"sys.executable = {py!r}\n", [SIDE])
    assert r["err"] and "did not finish" in r["err"][0] and "sandbox" in r["err"][0], r
    plate = 60 * 40 * 10 - 300 * 3.14159265 * 0.25 * 10
    assert abs(r["vol"] - plate) < 1.0, r["vol"]
    print(f"{PASS} a crashing Shell is refused, the body kept: {r['err'][0][:80]}...")


def test_a_sandbox_that_hangs_is_refused_within_its_deadline():
    py = _fake_python("sleep 600")
    r = _child(IMPORTED, CRASH_IN_WORKER + f"sys.executable = {py!r}\n"
               "builder._SHELL_SANDBOX_TIMEOUT = 3.0\n", [SIDE])
    assert r["err"] and "did not finish" in r["err"][0], r
    assert r["s"] < 15, f"the refusal took {r['s']:.1f} s"
    print(f"{PASS} a Shell still running at its deadline is refused in {r['s']:.1f} s")


def test_a_shape_the_kernel_cannot_shell_is_not_blamed_on_the_wall():
    """On the phone case, thingi-972830 and -1437919 the kernel's offset fails
    with BRepOffset_CannotFuseVertices at 1 mm AND at 0.2 mm, and the user was
    told to try a smaller thickness. A sandbox reporting that code (faked
    here) gets a sentence that does not send the user down that path."""
    py = _fake_python('cat > /dev/null\necho \'{"try": 0}\'\n'
                      'echo \'{"done": 0, "ok": false, "raised": true, '
                      '"kind": "BRepOffset_CannotFuseVertices"}\'')
    r = _child(IMPORTED, CRASH_IN_WORKER + f"sys.executable = {py!r}\n", [SIDE])
    assert r["err"] and "failed on this shape" in r["err"][0], r
    assert "smaller thickness" not in r["err"][0], r["err"][0]
    print(f"{PASS} a shape the kernel cannot shell is said so: {r['err'][0][:70]}...")


def test_a_sandbox_deadline_is_never_called_no_room():
    """Review 2026-11-24: a sandbox that ran out of time was re-worded with the
    measured "no room" sentence (thingi-447330 at 1 mm, 20.6 s: "failed on this
    part, which has no room for it"), as if the kernel had refused. It never
    finished. The 1.4 mm plate has no room for 1 mm walls, so the measure has
    something to say here. RED before: "no room"."""
    thin = ("PLATE[0]['height'] = 1.4\n"
            "PLATE[1]['plane']['origin'] = [0, 0, 0.7]\n")
    py = _fake_python("sleep 600")
    r = _child(thin + IMPORTED, CRASH_IN_WORKER + f"sys.executable = {py!r}\n"
               "builder._SHELL_SANDBOX_TIMEOUT = 3.0\n", [_shell([30, 0.3, 0.1], 1.0)])
    assert r["err"] and "did not finish" in r["err"][0], r
    assert "no room" not in r["err"][0] and "failed on this part" not in r["err"][0], r["err"][0]
    print(f"{PASS} a Shell at its sandbox deadline says it did not finish: {r['err'][0][:70]}...")


def test_a_small_shell_stays_in_the_worker():
    """Guard: a native box (6 faces) pays no fork, and builds as before."""
    feats = [{"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
             _shell([0, 0, 5], 1)]
    py = _fake_python("kill -SEGV $$")
    r = _child("BASE = []\n", f"sys.executable = {py!r}\n", feats)
    assert not r["err"], r["err"]
    assert abs(r["vol"] - (40 * 30 * 10 - 38 * 28 * 9)) < 1e-6, r["vol"]
    print(f"{PASS} a small Shell runs in the worker: {r['vol']:.1f} mm3")


def _orphan_after_kill(child_code, ask):
    """Start a stand-in worker that asks a sandbox child (`ask`, python run in
    the worker) whose interpreter is replaced by one running `child_code`
    (marked), SIGKILL the worker while the child is busy, and say whether the
    child outlived it."""
    mark = f"sindri_orphan_{uuid.uuid4().hex}"
    py = _fake_python(f'exec {sys.executable} -c "{child_code}" {mark}')
    worker = subprocess.Popen(
        [sys.executable, "-c", f"import sys, builder\nsys.executable = {py!r}\n{ask}"],
        cwd=HERE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        t_end = time.monotonic() + 30
        while time.monotonic() < t_end:
            if subprocess.run(["pgrep", "-f", mark], capture_output=True).returncode == 0:
                break
            time.sleep(0.2)
        else:
            raise AssertionError("the sandbox child never started")
        time.sleep(2.0)  # inside its (stand-in) kernel call
        worker.send_signal(signal.SIGKILL)
        worker.wait()
        time.sleep(2.0)
        return subprocess.run(["pgrep", "-f", mark], capture_output=True).returncode == 0
    finally:
        subprocess.run(["pkill", "-9", "-f", mark], capture_output=True)
        if worker.poll() is None:
            worker.kill()


# The child's own entry point, its module imported first, then its first read
# of the recipe made to hang: the hang starts after whatever main() does first.
_HANG = ("import json, time, {mod}; json.load = lambda f: time.sleep(600); {mod}.{fn}()")


def test_the_shell_sandbox_dies_with_its_worker():
    """Review 2026-11-22: the Shell child had no parent-death hook, so a worker
    killed mid-Shell (cancel, stall reap) left it running the kernel call for
    its full length (thingi-447330: 313 s). RED with the hook removed."""
    if sys.platform != "linux":
        print("  (skipped: PR_SET_PDEATHSIG is Linux; macOS polls, Windows has the Job Object)")
        return
    alive = _orphan_after_kill(_HANG.format(mod="shell_sandbox", fn="main"),
                               "builder._shell_sandbox_run(b'x', [], -1.0, 1e-4, "
                               "'GeomAbs_Intersection')")
    assert not alive, "the Shell sandbox child outlived its killed worker"
    print(f"{PASS} the Shell sandbox child dies with its worker")


def test_the_offset_probe_dies_with_its_worker():
    """The same gap in the Offset Face probe child (`shell_sandbox.offset_probe_main`)."""
    if sys.platform != "linux":
        print("  (skipped: Linux only)")
        return
    alive = _orphan_after_kill(
        _HANG.format(mod="shell_sandbox", fn="offset_probe_main"),
        "from build123d import Box\n"
        "b = Box(10, 10, 10)\n"
        "builder._probe_offsets(b, [(b.faces()[0], 0.5)])")
    assert not alive, "the offset probe child outlived its killed worker"
    print(f"{PASS} the offset probe child dies with its worker")



def test_the_offset_probe_child_never_imports_build123d():
    """Review 2026-11-23 (check-final regression 3): every Offset Face probe
    started a child that ran `import builder` (build123d, sklearn and the rest,
    1.65 s) before the kernel call, so 13 offsets the prism used to answer at
    once paid 1.7 to 5.8 s. The child is `shell_sandbox.offset_probe_main`
    now, OCP and geomstore only. RED before: `_probe_offsets` ran
    `import builder`, and shell_sandbox had no probe entry. GREEN: the probe
    asks the OCP child, which answers a pass on a box with build123d blocked."""
    import base64

    import builder
    import geomstore
    from build123d import Box

    asked = []
    real = subprocess.Popen

    def spy(cmd, *a, **k):
        asked.append(cmd)
        return real(cmd, *a, **k)

    b = Box(10, 10, 10)
    builder._OFFSET_PROBE_CACHE.clear()
    subprocess.Popen = spy
    try:
        verdict = builder._probe_offsets(b, [(b.faces()[0], 0.5)])
    finally:
        subprocess.Popen = real
    assert asked and "import shell_sandbox" in asked[-1][-1], asked
    assert "import builder" not in asked[-1][-1], asked
    assert verdict == "pass", verdict
    recipe = json.dumps({"brep": base64.b64encode(geomstore.serialize_shape(b.wrapped)).decode("ascii"),
                         "pairs": [[0, 0.5]]})
    t0 = time.monotonic()
    p = subprocess.run(
        [sys.executable, "-c", "import sys; sys.modules['build123d'] = None\n"
         "import shell_sandbox; shell_sandbox.offset_probe_main()"],
        input=recipe, capture_output=True, text=True, cwd=HERE, timeout=120)
    secs = time.monotonic() - t0
    done = [json.loads(ln) for ln in p.stdout.splitlines() if '"done"' in ln]
    assert done and done[-1]["ok"] is True, (p.stdout, p.stderr[-600:])
    print(f"{PASS} the offset probe child runs without build123d: verdict {verdict}, "
          f"child {secs:.2f} s")


if __name__ == "__main__":
    test_the_plates_are_past_the_sandbox_line()
    test_a_small_shell_stays_in_the_worker()
    test_a_big_native_shell_stays_in_the_worker()
    test_a_big_imported_shell_never_runs_the_kernel_in_the_worker()
    test_a_sandbox_that_crashes_is_refused_in_words()
    test_a_sandbox_that_hangs_is_refused_within_its_deadline()
    test_a_shape_the_kernel_cannot_shell_is_not_blamed_on_the_wall()
    test_a_sandbox_deadline_is_never_called_no_room()
    test_the_shell_sandbox_dies_with_its_worker()
    test_the_offset_probe_dies_with_its_worker()
    test_the_offset_probe_child_never_imports_build123d()
    print("\nall shell sandbox tests passed")
