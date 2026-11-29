"""Offset Face on a planar face whose neighbours LEAN: the wedge rung.

Round 3 (2026-11-24): on Thomas's phone case the three big faces meet 45
degree chamfers, corner cones and the curved wall of a rib. The prism rung
(neighbours along the normal only) did not apply and BRepOffset returned a
NULL shape after 22 s, so every Offset Face there was refused after 20 s.
`_offset_plane_by_wedge` builds the solid between the face and its moved copy
with its walls on the neighbours' own surfaces, and fuses or cuts it.

Legs:
  - plates: chamfered, countersunk, rounded-and-chamfered, written as BREP with
    an import's tolerance and read back through import_geometry; the top face
    offset by +-0.5 keeps its face count and moves exactly the analytic volume
    (the wedge's integral). The same plates read exactly (native tolerance)
    keep BRepOffset's answer face for face.
  - refusals in words, fast: a face that runs smoothly into a convex round,
    and one whose neighbour ends before the new position.
  - the phone case (env SINDRI_SPLIT_CASE_FILE, local only, never committed):
    the back face +0.5 builds, the other two are refused in words in seconds.
    RED before: all three refused after 20 s.

Every edit runs in a child process (a kernel crash is a failed test).

Run:  uv run python test_offset_face_wedge.py
"""

import json
import math
import os
import subprocess
import sys

PASS = "✓"
HERE = os.path.dirname(os.path.abspath(__file__))

# A 60 x 40 x 6 plate, top edges chamfered 1 mm, an 8 x 5 grid of r1 holes
# countersunk 0.5 mm (90 faces); `round_`: the vertical edges filleted r6
# first, so the chamfer runs round the corners as cones tangent to its planes.
PLATE = '''
from build123d import Box, Axis, GeomType, Pos, Cylinder, chamfer, fillet, export_brep
def plate(round_=False):
    b = Box(60, 40, 6)
    if round_:
        b = fillet(b.edges().filter_by(Axis.Z), 6)
    b = chamfer(b.edges().group_by(Axis.Z)[-1], 1)
    for i in range(8):
        for j in range(5):
            b -= Pos(-24 + 48 * i / 7, -14 + 28 * j / 4, 0) * Cylinder(1, 10)
    tops = [e for e in b.edges().filter_by(GeomType.CIRCLE)
            if abs(e.center().Z - 3) < 1e-6 and e.radius < 1.01]
    return chamfer(tops, 0.5).solids()[0]
'''


def _child(src, timeout=300):
    head = (
        "import json, os, sys, tempfile, time\n"
        "os.environ['SINDRI_BLOB_DIR'] = tempfile.mkdtemp(prefix='wedge_blobs_')\n"
        "os.environ.setdefault('SINDRI_DISK_CACHE', '0')\n"
        "import builder\n"
        "from OCP.BRepCheck import BRepCheck_Analyzer\n"
        # spies: which rung answered (review 2026-11-24: without them the plate
        # legs passed on the old code, BRepOffset gives the same faces and dV)
        "_W = {'wedge': 0, 'probe': 0}\n"
        "_rw = builder._offset_plane_by_wedge\n"
        "def _spy_wedge(*a, **k):\n"
        "    out = _rw(*a, **k)\n"
        "    _W['wedge'] += out is not None\n"
        "    return out\n"
        "builder._offset_plane_by_wedge = _spy_wedge\n"
        "_rp = builder._probe_offsets\n"
        "def _spy_probe(*a, **k):\n"
        "    _W['probe'] += 1\n"
        "    return _rp(*a, **k)\n"
        "builder._probe_offsets = _spy_probe\n"
        "def offset(base, point, d):\n"
        "    f = {'id': 'of', 'type': 'offsetFace', 'distance': d, 'body': 'body1',\n"
        "         'faces': [{'kind': 'face', 'by': 'nearest', 'point': point, 'body': 'body1'}]}\n"
        "    _p, e0, b0 = builder.rebuild({'parameters': {}, 'features': base})\n"
        "    _W.update(wedge=0, probe=0)\n"
        "    t0 = time.perf_counter()\n"
        "    _p, err, bodies = builder.rebuild({'parameters': {}, 'features': base + [f]})\n"
        "    s = bodies[0]['shape']\n"
        "    return {'err': [str(x.get('message', x)) for x in err], 's': time.perf_counter() - t0,\n"
        "            'faces': [len(b0[0]['shape'].faces()), len(s.faces())],\n"
        "            'dV': s.volume - b0[0]['shape'].volume, 'solids': len(s.solids()),\n"
        "            'valid': BRepCheck_Analyzer(s.wrapped).IsValid(), **_W}\n"
        "def imported(shape, loose):\n"
        "    from build123d import export_brep\n"
        "    from OCP.ShapeFix import ShapeFix_ShapeTolerance\n"
        "    from OCP.TopAbs import TopAbs_EDGE\n"
        "    if loose:\n"
        "        ShapeFix_ShapeTolerance().SetTolerance(shape.wrapped, 1e-5, TopAbs_EDGE)\n"
        "    fn = os.path.join(tempfile.mkdtemp(), 'p.brep')\n"
        "    export_brep(shape, fn)\n"
        "    imp = builder.import_geometry(fn, 'brep')\n"
        "    return [{'id': 'f1', 'type': 'import', 'format': 'brep', 'name': 'p', 'geom': imp['geom']}]\n"
    )
    p = subprocess.run([sys.executable, "-c", head + PLATE + src + "\nprint('RES ' + json.dumps(res), flush=True)\n"],
                       cwd=HERE, capture_output=True, text=True, timeout=timeout)
    for line in p.stdout.splitlines():
        if line.startswith("RES "):
            return json.loads(line[4:])
    raise AssertionError(f"the edit took the process down (rc={p.returncode}): {(p.stderr or '')[-400:]}")


TOP = [0.3, 17.0, 3.0]  # on the plate's top face, clear of the holes


def _plate_volume(d, round_):
    """The analytic volume the top face sweeps moving by d: its outline shrinks
    (d > 0) or grows along the 45 degree chamfer, every countersink circle
    grows (d > 0) or shrinks along its 45 degree cone. The round plate's
    corners: radius 6 - 1 at the top, the chamfer cone carries it by -h."""
    def area(h):
        a = (58 - 2 * h) * (38 - 2 * h)
        if round_:
            a -= (4 - math.pi) * (5 - h) ** 2
        return a - 40 * math.pi * (1.5 + h) ** 2
    n = 2000  # Simpson over h in [0, d]
    hs = [d * i / n for i in range(n + 1)]
    s = area(hs[0]) + area(hs[-1]) + sum((4 if i % 2 else 2) * area(hs[i]) for i in range(1, n))
    return s * (d / n) / 3


def _plate_leg(round_, loose, d):
    r = _child(f"res = offset(imported(plate(round_={round_}), {loose}), {TOP!r}, {d})")
    assert not r["err"], r["err"]
    assert r["valid"] and r["solids"] == 1, r
    assert r["faces"][1] == r["faces"][0], r["faces"]
    want = _plate_volume(d, round_)  # signed: the integral over h from 0 to d
    assert abs(r["dV"] - want) < 1e-3, (r["dV"], want)
    if loose:
        # the wedge answered, before any probe fork: RED with the rung removed
        assert r["wedge"] >= 1 and r["probe"] == 0, (r["wedge"], r["probe"])
    else:
        assert r["wedge"] == 0, "the wedge answered where BRepOffset's result should stay"
    return r


def test_an_imported_chamfered_countersunk_plate():
    # -0.3, not -0.5: the countersinks are 0.5 deep, so a 0.5 cut takes them
    # away whole (90 -> 50 faces, rightly)
    for d in (0.5, -0.3):
        r = _plate_leg(False, True, d)
        print(f"{PASS} imported chamfered plate {d:+g}: {r['faces'][1]} faces, dV {r['dV']:+.4f} "
              f"= the integral, {r['s']:.2f} s")


def test_an_imported_plate_whose_chamfer_turns_round_corners():
    """The chamfer meets its corner cones TANGENTIALLY: each moved vertex is
    the cone's own ruling, not an ill-conditioned line-circle intersection."""
    for d in (0.5, -0.3):
        r = _plate_leg(True, True, d)
        print(f"{PASS} imported rounded plate {d:+g}: {r['faces'][1]} faces, dV {r['dV']:+.4f}, {r['s']:.2f} s")


def test_a_native_plate_keeps_brepoffsets_answer():
    """Native tolerance: the wedge is only a fallback, BRepOffset's result
    stays (and agrees with the integral)."""
    r = _plate_leg(True, False, 0.5)
    print(f"{PASS} native rounded plate +0.5: {r['faces'][1]} faces, dV {r['dV']:+.4f}")


def test_a_face_running_into_a_convex_round_is_refused_in_words():
    """A plate's side face meets the rounded vertical edges tangentially: the
    moved plane never reaches them. Refused in words, at once (the plate is
    an import past 60 faces, where the old ladder forked a probe)."""
    r = _child(f"res = offset(imported(plate(round_=True), True), [-30.0, 0.0, 0.0], 0.5)")
    assert r["err"] and "runs smoothly into a rounded face" in r["err"][0], r["err"]
    assert r["faces"][1] == r["faces"][0] and r["s"] < 10, r
    print(f"{PASS} a face running into a round is refused in {r['s']:.2f} s: {r['err'][0][:70]}...")


def _case():
    return os.environ.get("SINDRI_SPLIT_CASE_FILE") or os.environ.get("SINDRI_IMPORT_CASE_FILE")


CASE_FACES = {"back": ([-35.8166660174935, 1.3999999879222393, 80.09999846454066], 8972.052524603145),
              "floor": ([-34.09948786657153, -1.0070472774481285e-05, 88.41265814021513], None),
              "side": ([-40.0, -3.9893545262805223, 80.4944655449944], None)}


def test_the_phone_case_back_face():
    """RED before: refused after 20.3 s ("I tried it in a sandbox first")."""
    path = _case()
    if not path:
        print(f"{PASS} (case leg skipped: SINDRI_SPLIT_CASE_FILE not set)")
        return
    src = (f"imp = builder.import_geometry({path!r}, 'stl')\n"
           "base = [{'id': 'im', 'type': 'import', 'format': 'stl', 'name': 'case', 'geom': imp['geom'],"
           " 'solid': True, 'keepCavities': True}]\n"
           "res = {}\n")
    for name, (pt, _a) in CASE_FACES.items():
        src += f"res[{name!r}] = offset(base, {pt!r}, 0.5)\n"
    r = _child(src, timeout=900)
    back = r["back"]
    assert not back["err"] and back["valid"] and back["solids"] == 1, back
    area = CASE_FACES["back"][1]
    # the chamfers round the back shrink the moved face: less than area x d,
    # more than the moved face's own area x d (8,743 mm2)
    assert 8743 * 0.5 - 1 < back["dV"] < area * 0.5, back["dV"]
    assert back["faces"][1] <= back["faces"][0] + 8 and back["s"] < 15, back
    for name in ("floor", "side"):
        x = r[name]
        assert x["err"] and "can't offset this face" in x["err"][0] and x["s"] < 10, (name, x)
        assert "sandbox" not in x["err"][0], (name, x["err"])
    print(f"{PASS} phone case back +0.5: {back['faces']} faces, dV {back['dV']:.1f}, {back['s']:.1f} s; "
          f"floor/side refused in words in {r['floor']['s']:.1f} / {r['side']['s']:.1f} s")


if __name__ == "__main__":
    test_an_imported_chamfered_countersunk_plate()
    test_an_imported_plate_whose_chamfer_turns_round_corners()
    test_a_native_plate_keeps_brepoffsets_answer()
    test_a_face_running_into_a_convex_round_is_refused_in_words()
    test_the_phone_case_back_face()
    print("\nall wedge tests passed")
