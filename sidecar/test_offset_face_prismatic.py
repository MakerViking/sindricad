"""Offset Face on a plain prismatic plate builds instead of killing the worker.

Edit battery, 2026-11-22: Offset Face 0.5 mm on ANY face of the corpus plate
prismatic-0000 (a 60.97 x 36.31 x 7.33 plate with a pocket and three
counterbored holes) took the whole sidecar down with a segfault, native and
imported alike, and so did prismatic-0003. Measured cause: BRepOffset reports
IsDone() with NO error and hands back a NULL shape; reading its type is what
segfaults. The planar face is not probed in a sandbox (small, all-planar
body), so the worker died.

Every edit runs in a child process, so a crash is a failed test, not a dead
test runner. The plate is test_shell_broken's: the battery case's own geometry
built from features (18 faces, 14,883.178 mm3).

Run:  uv run python test_offset_face_prismatic.py
"""

import json
import os
import subprocess
import sys

PASS = "✓"
HERE = os.path.dirname(os.path.abspath(__file__))
PLATE_V = 14883.178


def _child(body, timeout=240):
    """Run `body` (python source that sets `res`) in a fresh interpreter."""
    src = (
        "import json, builder, test_shell_broken as tsb\n"
        "from OCP.BRepCheck import BRepCheck_Analyzer\n"
        "def run(feats):\n"
        "    _p, err, bodies = builder.rebuild({'parameters': {}, 'features': feats})\n"
        "    s = [b for b in bodies if b.get('shape') is not None][0]['shape']\n"
        "    return {'err': [str(e.get('message', e)) for e in err], 'faces': len(s.faces()),\n"
        "            'solids': len(s.solids()), 'vol': s.volume,\n"
        "            'valid': BRepCheck_Analyzer(s.wrapped).IsValid(),\n"
        "            'types': sorted(str(f.geom_type) for f in s.faces())}\n"
        + body + "\nprint('RES ' + json.dumps(res), flush=True)\n"
    )
    p = subprocess.run([sys.executable, "-c", src], cwd=HERE, capture_output=True, text=True,
                       timeout=timeout)
    for line in p.stdout.splitlines():
        if line.startswith("RES "):
            return json.loads(line[4:])
    raise AssertionError(f"the edit took the process down (rc={p.returncode}): "
                         f"{(p.stderr or '')[-400:]}")


def _offset(point, d):
    return {"id": "of", "type": "offsetFace", "distance": d, "body": "body1",
            "faces": [{"kind": "face", "by": "nearest", "point": point, "body": "body1"}]}


# (face, point on it, its area): the battery's three picks on this plate.
BOTTOM = ([0.4096, 0.2836, -3.665], 2114.8011553)
TOP = ([-0.235, 14.524, 3.665], 1878.9094193)
SIDE = ([0.0, 18.155, 0.0], 446.9101)


def _check(face, d, label):
    point, area = face
    r = _child(f"res = run(tsb._plate() + [{_offset(point, d)!r}])")
    assert not r["err"], r["err"]
    assert r["valid"] and r["solids"] == 1, r
    want = PLATE_V + area * d
    assert abs(r["vol"] - want) < 1e-3, (label, r["vol"], want)
    assert r["faces"] == 18, (label, r["faces"])
    print(f"{PASS} offset {label} {d:+g}: {r['faces']} faces, dV {r['vol'] - PLATE_V:+.4f} = area x d")


def test_offset_the_plates_bottom_outward():
    """RED before: the child segfaults (rc -11) inside Offset Face."""
    _check(BOTTOM, 0.5, "bottom")


def test_offset_the_plates_bottom_inward():
    _check(BOTTOM, -0.5, "bottom")


def test_offset_the_plates_top_and_side():
    _check(TOP, 0.5, "top (pocketed)")
    _check(SIDE, 0.5, "side")


def test_a_null_kernel_result_is_refused_in_words():
    """The rung that BRepOffset still runs (a face with slanted neighbours) must
    not read a NULL result: BRepOffset is stubbed to hand back a null shape
    with IsDone() true, as it does on the plate. RED before: segfault."""
    r = _child(
        "import OCP.BRepOffset as bro\n"
        "from OCP.TopoDS import TopoDS_Shape\n"
        "class Null:\n"
        "    def __init__(self, *a): pass\n"
        "    def Initialize(self, *a): pass\n"
        "    def SetOffsetOnFace(self, *a): pass\n"
        "    def MakeOffsetShape(self, *a): pass\n"
        "    def IsDone(self): return True\n"
        "    def Shape(self): return TopoDS_Shape()\n"
        "bro.BRepOffset_MakeOffset = Null\n"
        "from build123d import Box\n"
        "res = {}\n"
        "try:\n"
        "    builder._brep_offset_pass(Box(10, 10, 10), [(Box(10, 10, 10).faces()[0], 0.5)])\n"
        "    res['raised'] = None\n"
        "except ValueError as e:\n"
        "    res['raised'] = str(e)\n"
    )
    assert r["raised"] and "can't offset this face" in r["raised"], r
    print(f"{PASS} a null offset result is refused in words: {r['raised'][:70]}...")


def _holes(n):
    """Features of a native 60 x 40 x 10 plate with an n x n grid of r0.5
    through-holes (6 + n*n faces)."""
    circles = [{"type": "circle", "radius": 0.5, "x": -26 + 52 * i / max(1, n - 1),
                "y": -16 + 32 * j / max(1, n - 1)} for i in range(n) for j in range(n)]
    return [{"id": "b", "type": "box", "length": 60, "width": 40, "height": 10},
            {"id": "s1", "type": "sketch",
             "plane": {"origin": [0, 0, 5], "normal": [0, 0, 1], "xdir": [1, 0, 0]},
             "entities": circles},
            {"id": "e1", "type": "extrude", "sketch": "s1", "distance": -10,
             "operation": "cut", "body": "body1"}]


def test_a_native_plate_with_holes_keeps_its_faces():
    """Review 2026-11-22: past 60 faces the prism rung ran BEFORE BRepOffset,
    and beside a bore its band cylinder runs the other way, so the tidy-up
    cannot merge it: an 8 x 8 perforated plate offset +1 came back with every
    hole wall in two (70 -> 134 faces), the right volume, nothing flagged.
    RED before: 134 faces, 128 cylinders."""
    r = _child(f"res = run({_holes(8) + [_offset([0.3, 0.2, 5], 1.0)]!r})")
    assert not r["err"] and r["valid"] and r["solids"] == 1, r
    assert r["faces"] == 70, f"the plate came back with {r['faces']} faces, want 70"
    assert r["types"].count("GeomType.CYLINDER") == 64, r["types"]
    want = 60 * 40 * 11 - 64 * 3.141592653589793 * 0.25 * 11
    assert abs(r["vol"] - want) < 1e-3, (r["vol"], want)
    print(f"{PASS} a native 70-face plate with holes offsets +1 and keeps 70 faces")


def test_an_imported_plate_offset_keeps_its_faces():
    """Verify 2026-11-22, the shipped import of mixed-0000: offset 0.5 went from
    78 faces (BRepOffset) to 371 (the prism, run first on a probed body): a
    fitted cylinder's rim on the face is a POLYLINE, and its prism walls are
    one plane per segment beside the cylinder. Same here on an imported 8 x 8
    perforated plate (138 faces): RED before, 581 faces."""
    r = _child(
        "import os, tempfile\n"
        "from build123d import Box, Cylinder, Pos, export_stl\n"
        "p = Box(60, 40, 10)\n"
        "for i in range(8):\n"
        "    for j in range(8):\n"
        "        p = p - Pos(-26 + 52 * i / 7, -16 + 32 * j / 7, 0) * Cylinder(1.0, 20)\n"
        "f = os.path.join(tempfile.mkdtemp(), 'p.stl')\n"
        "export_stl(p, f, tolerance=0.01, angular_tolerance=0.1)\n"
        "imp = builder.import_geometry(f, 'stl')\n"
        "feats = [{'id': 'f1', 'type': 'import', 'format': 'stl', 'name': 'p',\n"
        "          'geom': imp['geom'], 'solid': True, 'keepCavities': True}]\n"
        "base = run(feats)\n"
        f"res = dict(run(feats + [{_offset([0.3, 0.2, 5], 0.5)!r}]), base=base)\n",
        timeout=400)
    base = r["base"]
    assert not base["err"] and base["faces"] > 60, base
    assert not r["err"] and r["valid"] and r["solids"] == 1, r
    assert r["faces"] <= base["faces"], (
        f"the imported plate went from {base['faces']} to {r['faces']} faces")
    want = base["vol"] + (2400 - 64 * 3.141592653589793) * 0.5
    assert abs(r["vol"] - want) < 0.05, (r["vol"], want)
    print(f"{PASS} an imported {base['faces']}-face plate offsets 0.5 and keeps "
          f"{r['faces']} faces")


def test_a_null_probe_result_is_not_run_again():
    """Verify 2026-11-22: the probe child reported a NULL kernel result as an
    honest raise, so the worker ran the same BRepOffset again to the same null
    (thingi-972830 face 2: 20.8 -> 35.2 s). RED before: one in-worker call."""
    r = _child(
        "import test_smoke as T\n"
        "s = T._fixture_shape('offset_chamfer_bore.brep')\n"
        "pairs = [(T._bore_face(s, 2.0), 0.15), (T._bore_face(s, 1.3), 0.15)]\n"
        "n = [0]\n"
        "real = builder._brep_offset_pass\n"
        "def counted(*a, **k):\n"
        "    n[0] += 1\n"
        "    return real(*a, **k)\n"
        "builder._brep_offset_pass = counted\n"
        "try:\n"
        "    builder._offset_faces(s, pairs)\n"
        "    msg = None\n"
        "except ValueError as e:\n"
        "    msg = str(e)\n"
        "res = {'msg': msg, 'calls': n[0]}\n")
    assert r["msg"] and r["msg"].startswith("can't offset this face"), r
    assert "returned no shape" in r["msg"] and "\u2014" not in r["msg"], r["msg"]
    assert r["calls"] == 0, f"the worker ran BRepOffset {r['calls']} time(s) after the probe"
    print(f"{PASS} a null probe result is refused without a second run: {r['msg'][:60]}...")


def test_a_box_offsets_as_before():
    """Guard: the everyday case keeps its exact result."""
    feats = [{"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
             _offset([0, 0, 5], 1.5)]
    r = _child(f"res = run({feats!r})")
    assert not r["err"] and r["valid"] and r["faces"] == 6, r
    assert abs(r["vol"] - 40 * 30 * 11.5) < 1e-6, r["vol"]
    print(f"{PASS} a box top offsets +1.5 to {r['vol']:.1f} mm3, 6 faces")


def test_a_drafted_neighbour_still_follows_the_wall():
    """A face whose neighbour is slanted is NOT a prism push: the slanted wall
    has to grow with it (that is what Offset Face means, and what BRepOffset
    does). A chamfered box top, offset up: the chamfer faces are extended, so
    the face count stays and no vertical step appears."""
    feats = [{"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
             {"id": "c", "type": "chamfer", "distance": 2,
              "edges": [{"kind": "edge", "by": "nearest", "point": [0, 15, 5], "body": "body1"}]},
             _offset([0, 0, 5], 0.5)]
    r = _child(f"res = run({feats!r})")
    assert not r["err"], r["err"]
    assert r["valid"] and r["faces"] == 7, r
    print(f"{PASS} a face beside a chamfer still offsets by extending the chamfer: {r['faces']} faces")


if __name__ == "__main__":
    test_a_box_offsets_as_before()
    test_a_drafted_neighbour_still_follows_the_wall()
    test_offset_the_plates_bottom_outward()
    test_offset_the_plates_bottom_inward()
    test_offset_the_plates_top_and_side()
    test_a_null_kernel_result_is_refused_in_words()
    test_a_native_plate_with_holes_keeps_its_faces()
    test_an_imported_plate_offset_keeps_its_faces()
    test_a_null_probe_result_is_not_run_again()
    print("\nall prismatic offset tests passed")
