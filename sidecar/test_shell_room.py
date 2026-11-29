"""A refused Shell says what the part measures: no room for the wall, or a
face narrower than it.

Round 3 (2026-11-24), Thomas's phone case: every Shell was refused after 11 to
17 s with "the geometry kernel could not join its inner walls" at every
thickness. Traced: the main walls are 1.40 mm (a 1 mm Shell has no room
on them), a face by the top corners is 0.90 mm, and leftover facet strips
0.016 mm wide sit in the ribs (BRepOffset can move faces but not drop the
ones a wall swallows: it fails there from 0.02 to 1 mm). After the kernel
refuses, `_shell_why_not` names the place. Words only: the same measures in
front of the kernel would refuse Shells it builds (the guards below).

The body: test_shell_sandbox's 306-face plate (60 x 40 x 10, a 20 x 15 grid of
r0.5 holes, 1.5 mm of material between holes in y), as an import (BREP with
1e-5 edge tolerances through import_geometry), past the sandbox line.

Run:  uv run python test_shell_room.py
"""

import json
import os
import subprocess
import sys

PASS = "✓"
HERE = os.path.dirname(os.path.abspath(__file__))


def _plate(chamfer=None):
    circles = [{"type": "circle", "radius": 0.5, "x": -27.0 + 2.8 * i, "y": -17.9 + 2.5 * j}
               for i in range(20) for j in range(15)]
    feats = [
        {"id": "b", "type": "box", "length": 60, "width": 40, "height": 10},
        {"id": "s1", "type": "sketch",
         "plane": {"origin": [0, 0, 5], "normal": [0, 0, 1], "xdir": [1, 0, 0]},
         "entities": circles},
        {"id": "e1", "type": "extrude", "sketch": "s1", "distance": -10,
         "operation": "cut", "body": "body1"},
    ]
    if chamfer:
        feats.append({"id": "c", "type": "chamfer", "distance": chamfer, "edges": [
            {"kind": "edge", "by": "nearest", "point": [-30, 0, 5], "body": "body1"}]})
    return feats


def _child(plate, extra, timeout=300):
    src = (
        "import json, os, sys, tempfile, time\n"
        "os.environ['SINDRI_BLOB_DIR'] = tempfile.mkdtemp(prefix='shell_room_blobs_')\n"
        "os.environ.setdefault('SINDRI_DISK_CACHE', '0')\n"
        "import builder\n"
        "from build123d import export_brep\n"
        "from OCP.ShapeFix import ShapeFix_ShapeTolerance\n"
        "from OCP.TopAbs import TopAbs_EDGE\n"
        f"_p0, _e0, _b0 = builder.rebuild({{'parameters': {{}}, 'features': {plate!r}}})\n"
        "assert not _e0, _e0\n"
        "_s0 = _b0[0]['shape']\n"
        "ShapeFix_ShapeTolerance().SetTolerance(_s0.wrapped, 1e-5, TopAbs_EDGE)\n"
        "_f = os.path.join(tempfile.mkdtemp(), 'plate.brep')\n"
        "export_brep(_s0, _f)\n"
        "_imp = builder.import_geometry(_f, 'brep')\n"
        "BASE = [{'id': 'f1', 'type': 'import', 'format': 'brep', 'name': 'plate', 'geom': _imp['geom']}]\n"
        "builder.rebuild_cached({'parameters': {}, 'features': BASE})\n"
        "t0 = time.perf_counter()\n"
        f"_p, err, bodies = builder.rebuild_cached({{'parameters': {{}}, 'features': BASE + {extra!r}}})\n"
        "dt = time.perf_counter() - t0\n"
        "s = bodies[0]['shape']\n"
        "print('RES ' + json.dumps({'err': [str(e.get('message', e)) for e in err], 's': dt,\n"
        "    'faces': len(s.faces()), 'vol': s.volume, 'v0': _s0.volume,\n"
        "    'loose': builder._carries_import_tolerance(s)}), flush=True)\n"
    )
    p = subprocess.run([sys.executable, "-c", src], cwd=HERE, capture_output=True, text=True,
                       timeout=timeout)
    for line in p.stdout.splitlines():
        if line.startswith("RES "):
            return json.loads(line[4:])
    raise AssertionError(f"the Shell took the process down (rc={p.returncode}): {(p.stderr or '')[-400:]}")


def _shell(t, x_face=0.7):
    return [{"id": "sh", "type": "shell", "thickness": t,
             "faces": [{"kind": "face", "by": "nearest", "point": [30, 0.3, x_face], "body": "body1"}]}]


def _thin(h=1.4):
    """The plate at `h` mm thick (the phone case's wall)."""
    plate = _plate()
    plate[0]["height"] = h
    plate[1]["plane"]["origin"] = [0, 0, h / 2]
    return plate


def test_a_part_with_no_room_for_the_wall_is_told_so():
    """A 1.4 mm plate cannot hold two 1 mm walls. The kernel hands the body
    back unchanged, and the old words blamed a rim that "blends smoothly".
    RED before: "Shell left the body unchanged: the kernel cannot open a face
    whose rim blends smoothly..."."""
    r = _child(_thin(), _shell(1.0, 0.1))
    assert r["loose"], r
    assert r["err"] and "no room" in r["err"][0] and "1.40mm thick" in r["err"][0], r["err"]
    assert abs(r["vol"] - r["v0"]) < 1e-6, "a refused Shell changed the body"
    print(f"{PASS} no room for a 1 mm wall in 1.4 mm, said so: {r['err'][0][:100]}...")


def test_the_words_are_no_screen():
    """Guards: the measures only word a refusal the kernel made. The kernel
    builds these, and so must the product: a 1 mm Shell of the 10 mm plate
    (1.5 mm between holes: cavities only where it is thicker), a 0.5 mm one
    across a 0.14 mm chamfer strip, a 0.6 mm one of the 1.4 mm plate."""
    for plate, t, xf, label in ((_plate(), 1.0, 0.7, "10 mm plate, 1 mm"),
                                (_plate(chamfer=0.1), 0.5, 0.7, "chamfered plate, 0.5 mm"),
                                (_thin(), 0.6, 0.1, "1.4 mm plate, 0.6 mm")):
        r = _child(plate, _shell(t, xf))
        assert not r["err"], (label, r["err"])
        assert r["vol"] < r["v0"] - 1.0, (label, r)
        print(f"{PASS} {label}: builds, {r['vol']:.1f} of {r['v0']:.1f} mm3")


def _case():
    return os.environ.get("SINDRI_SPLIT_CASE_FILE") or os.environ.get("SINDRI_IMPORT_CASE_FILE")


def test_the_phone_case_says_why():
    """Thomas's case (env, local only): Shell 0.6 and 1 mm with the rim faces
    open are refused with what the part measures. RED before: "the geometry
    kernel could not join its inner walls", no place."""
    path = _case()
    if not path:
        print(f"{PASS} (case leg skipped: SINDRI_SPLIT_CASE_FILE not set)")
        return
    src = (
        "import json, os, tempfile\n"
        "os.environ['SINDRI_BLOB_DIR'] = tempfile.mkdtemp(prefix='shell_room_case_')\n"
        "import builder\n"
        f"imp = builder.import_geometry({path!r}, 'stl')\n"
        "base = [{'id': 'im', 'type': 'import', 'format': 'stl', 'name': 'case', 'geom': imp['geom'],"
        " 'solid': True, 'keepCavities': True}]\n"
        "_p, _e, b = builder.rebuild_cached({'parameters': {}, 'features': base})\n"
        "s = b[0]['shape']; ymin = s.bounding_box().min.Y\n"
        "rim = [f for f in s.faces() if f.geom_type.name == 'PLANE' and f.normal_at().Y < -0.99"
        " and abs(f.center().Y - ymin) < 0.05]\n"
        "sel = [{'kind': 'face', 'by': 'nearest', 'point': list(builder._face_interior_point(f)), 'body': 'body1'}"
        " for f in rim]\n"
        "res = {}\n"
        "for t in (0.6, 1.0):\n"
        "    _p, err, _b = builder.rebuild_cached({'parameters': {}, 'features': base + [\n"
        "        {'id': 'sh', 'type': 'shell', 'thickness': t, 'faces': sel}]})\n"
        "    res[str(t)] = [str(e.get('message')) for e in err]\n"
        "print('RES ' + json.dumps(res), flush=True)\n"
    )
    p = subprocess.run([sys.executable, "-c", src], cwd=HERE, capture_output=True, text=True, timeout=900)
    r = json.loads([x for x in p.stdout.splitlines() if x.startswith("RES ")][0][4:])
    for t, err in r.items():
        assert err and ("no room" in err[0] or "wide" in err[0]), (t, err)
        print(f"{PASS} phone case Shell {t} mm: {err[0][:110]}...")


if __name__ == "__main__":
    test_a_part_with_no_room_for_the_wall_is_told_so()
    test_the_words_are_no_screen()
    test_the_phone_case_says_why()
    print("\nall shell room tests passed")
