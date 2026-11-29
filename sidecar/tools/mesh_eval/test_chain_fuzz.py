"""Self-test of the edit-chain fuzz (tools/mesh_eval/chain_fuzz.py): two short chains on a native
box, through the real worker subprocesses. Run from `sidecar/`:

    python tools/mesh_eval/test_chain_fuzz.py

Asserts the summary's shape, that a chain is deterministic given its seed (same edits, same
geometry hashes), that --repro replays a recorded chain, and that the input-mutation detector is
not blind: it must see a vertex tolerance bumped in place, and must NOT call an appended pcurve
for a foreign face a geometry change.
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SIDECAR = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
sys.path.insert(0, SIDECAR)

import chain_fuzz as cf  # noqa: E402

TOOL = os.path.join(HERE, "chain_fuzz.py")


def _run(out, *extra):
    p = subprocess.run([sys.executable, "-I", TOOL, "--native-box", "--out", out, "--chains", "2", "--len", "3",
                        "--jobs", "1", "--threads", "2", *extra], cwd=SIDECAR, capture_output=True, text=True,
                       timeout=300)
    assert p.returncode == 0, p.stdout[-2000:] + p.stderr[-2000:]
    return p.stdout


def _trace(rows):
    return [(r["chain"], r["step"], r.get("edit"), tuple(b.get("geom") for b in r.get("per_body") or []))
            for r in rows if not r.get("start") and isinstance(r.get("step"), int) and r["step"] >= 0]


def test_summary_shape_and_determinism(tmp):
    a, b = os.path.join(tmp, "a"), os.path.join(tmp, "b")
    _run(a)
    _run(b)
    rows = cf.load(a)
    s = cf.summarise_rows(rows)
    for k in ("chains", "steps", "verdicts", "flags", "flagged_chains", "families", "modes", "step_s",
              "chain_wall_s", "examples", "cold_hash_differs", "input_reps_added"):
        assert k in s, k
    assert s["chains"] == 2, s["chains"]
    assert 1 <= s["steps"] <= 6, s["steps"]
    assert set(cf.FLAGS) <= set(s["flags"]), s["flags"]
    assert sum(s["verdicts"].values()) == s["steps"], (s["verdicts"], s["steps"])
    assert s["flags"]["harness"] == 0 and s["flags"]["crash"] == 0 and s["flags"]["timeout"] == 0, s["examples"]
    assert s["modes"] == {"native": {"chains": 2, "flagged_chains": s["flagged_chains"]}}, s["modes"]
    # every chain ran to its end, the fresh-process cold rebuild included
    for cid in ("c000", "c001"):
        mine = [r for r in rows if r["chain"] == cid]
        assert any(r.get("done") for r in mine), cid
        assert any(r.get("step") == -3 for r in mine), cid
        assert any(r.get("final_record") for r in mine), cid
        steps = [r for r in mine if isinstance(r.get("step"), int) and r["step"] > 0 and not r.get("start")]
        for r in steps:
            for k in ("s", "verdict", "flags", "faces", "solids", "shells", "valid", "tolV", "tolE",
                      "vol_gprop", "vol_tess", "per_body"):
                assert k in r, (cid, r["step"], k)
    assert _trace(rows) == _trace(cf.load(b)), "the same seed gave a different chain"
    txt = cf.summary(rows)
    assert txt.startswith("chain fuzz: 2 chains"), txt[:200]
    return a


def test_repro(out):
    p = subprocess.run([sys.executable, "-I", TOOL, "--repro", out, "c000", "--step", "2", "--dump",
                        os.path.join(out, "doc.json")], cwd=SIDECAR, capture_output=True, text=True, timeout=300)
    assert p.returncode == 0, p.stdout[-2000:] + p.stderr[-2000:]
    assert "repro c000" in p.stdout and "step 1 " in p.stdout and "step 2 " in p.stdout, p.stdout[-1500:]
    assert "step 3 " not in p.stdout, p.stdout[-1500:]
    doc = json.load(open(os.path.join(out, "doc.json")))
    assert doc["features"][0]["id"] == "b1" and len(doc["features"]) >= 3, doc


def test_mutation_detector_sees_in_place_edits():
    from build123d import Box
    from OCP.BRep import BRep_Builder
    from OCP.Geom import Geom_Plane
    from OCP.Geom2d import Geom2d_Line
    from OCP.TopLoc import TopLoc_Location
    from OCP.gp import gp_Ax3, gp_Dir, gp_Dir2d, gp_Pnt, gp_Pnt2d
    box = Box(10, 10, 10)
    w = box.wrapped
    m = cf.Meter()
    fp0 = m.fingerprint(box)
    # a pcurve for a FOREIGN face's surface appended to an edge: the text changes, the
    # geometry the box uses does not (what a boolean does to its arguments)
    e = box.edges()[0].wrapped
    pln = Geom_Plane(gp_Ax3(gp_Pnt(0, 0, 123.0), gp_Dir(0, 0, 1)))
    BRep_Builder().UpdateEdge(e, Geom2d_Line(gp_Pnt2d(0, 0), gp_Dir2d(1, 0)), pln, TopLoc_Location(), 1e-7)
    fp1 = m.fingerprint(box)
    assert fp1["hash"] != fp0["hash"], "the text hash missed an appended pcurve"
    assert cf.input_change(fp0, fp1) == (None, "representations added"), cf.input_change(fp0, fp1)
    # a vertex tolerance nudged by float noise: info, not a flag
    v = box.vertices()[0].wrapped
    BRep_Builder().UpdateVertex(v, 1.00000007e-7)
    fp2 = m.fingerprint(box)
    bad, info = cf.input_change(fp1, fp2)
    assert bad is None and info and info.startswith("tolerance nudged"), (bad, info)
    # a vertex tolerance raised in place: a real change, flagged
    BRep_Builder().UpdateVertex(v, 0.05)
    bad, _ = cf.input_change(fp0, m.fingerprint(box))
    assert bad and "tolerance raised in place on 1 elements" in bad, bad
    assert cf._tols(w)[0] >= 0.05

if __name__ == "__main__":
    test_mutation_detector_sees_in_place_edits()
    print("ok mutation detector")
    with tempfile.TemporaryDirectory(prefix="chain-fuzz-test-") as tmp:
        out = test_summary_shape_and_determinism(tmp)
        print("ok summary shape + determinism")
        test_repro(out)
        print("ok repro")
    print("test_chain_fuzz: all passed")
