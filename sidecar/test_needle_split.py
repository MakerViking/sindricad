"""A needle beside a bore never leaves the fitted body unsplittable.

defect-0002 (mesh-eval corpus, 2026-11-21): a pocketed plate with three bores
and 6 injected needle triangles, 1e-6 mm high, imported as a VALID 32-face
solid, and Split refused it as damaged on X, Y and Z: the splitter returned
one solid of volume 0, or half the part.

The chain. A needle at a pocket corner lifts one mesh vertex 1e-6 mm off the
top plane, so the two top triangles sharing it are tilted and stay faces of
their own through UnifySameDomain; their far corner is a vertex of a bore's
rim. The fitter makes that rim ONE circle, so the corner now sits ON the
circle (7.8e-8 mm inside it) without being one of its vertices, and
ShapeFix_Face's intersecting-wires fix splits the circle there twice, 5e-9 mm
apart, then fuses the two new vertices into one. What is left is an edge that
starts and ends at the same vertex and is shorter than that vertex's
tolerance: a point loop. BRepCheck accepts it, the splitter does not, and
`_fit_census` throws on it and fails open (the reply said fitted 0).

The fixture is the same thing on a plain bored plate: one needle on the edge
where the top meets the y = -20 side, and the rim vertex that the top triangle
there reaches nudged one float32 step towards the bore's axis, inside the
fitted circle, as the case's was.

Run:  uv run python test_needle_split.py
"""

import os
import struct
import tempfile

import numpy as np

import builder
from builder import import_geometry, rebuild

PASS = "✓"


def _read_stl(path):
    with open(path, "rb") as fh:
        data = fh.read()
    n = struct.unpack("<I", data[80:84])[0]
    out = []
    for i in range(n):
        v = struct.unpack("<12f", data[84 + 50 * i: 84 + 50 * i + 48])
        out.append([tuple(v[3:6]), tuple(v[6:9]), tuple(v[9:12])])
    return out


def _write_stl(path, tris):
    with open(path, "wb") as fh:
        fh.write(b"\0" * 80 + struct.pack("<I", len(tris)))
        for t in tris:
            a, b, c = (np.array(p, float) for p in t)
            n = np.cross(b - a, c - a)
            n = n / (np.linalg.norm(n) or 1.0)
            fh.write(struct.pack("<12fH", *n, *a, *b, *c, 0))


def _bored_plate_with_a_needle(d, inward_steps=1):
    """A 40 x 40 x 10 plate with a 6 mm bore, tessellated by OCCT, plus one
    needle (1e-6 mm high, 0.2 mm long) on the top/front edge. The top triangle
    on that edge runs from the plate's two corners to one rim vertex D; D is
    moved `inward_steps` float32 steps towards the axis (+y, it sits at y ~ -6)."""
    from build123d import Box, Cylinder, export_stl

    p0 = os.path.join(d, "plate.stl")
    export_stl(Box(40, 40, 10) - Cylinder(6, 20), p0, tolerance=0.05, angular_tolerance=0.2)
    tris = _read_stl(p0)
    key = lambda p: tuple(round(c, 4) for c in p)
    V, W = key((-20, -20, 5)), key((20, -20, 5))
    top = wall = None
    for i, t in enumerate(tris):
        ks = [key(p) for p in t]
        if V in ks and W in ks:
            if all(abs(p[2] - 5) < 1e-6 for p in t):
                top = i
            elif all(abs(p[1] + 20) < 1e-6 for p in t):
                wall = i
    assert top is not None and wall is not None, "OCCT tessellated the plate differently"

    def from_(t, k0):
        ks = [key(p) for p in t]
        k = ks.index(k0)
        return [t[k], t[(k + 1) % 3], t[(k + 2) % 3]]

    tv = from_(tris[top], V)
    if key(tv[1]) != W:
        tv = from_(tris[top], W)
    a, b, D = (np.array(p, float) for p in tv)
    assert abs(np.hypot(D[0], D[1]) - 6) < 1e-2, "the top triangle must reach the rim"
    C = np.array(from_(tris[wall], key(tuple(b)))[2], float)
    if inward_steps:
        kD = key(tuple(D))
        D32 = np.array(D, np.float32)
        for _ in range(inward_steps):
            D32[1] = np.nextafter(D32[1], np.float32(np.inf))
        D = D32.astype(float)
        tris = [[tuple(D) if key(p) == kD else p for p in t] for t in tris]
    u = (b - a) / np.linalg.norm(b - a)
    M = a + u * 0.2
    S = a + u * 0.1 + np.array([0.0, 0.0, 1e-6])  # in the wall's plane, above the top
    tris[top] = [tuple(M), tuple(b), tuple(D)]
    tris.append([tuple(a), tuple(S), tuple(D)])
    tris.append([tuple(S), tuple(M), tuple(D)])
    tris.append([tuple(S), tuple(M), tuple(a)])     # the needle
    tris[wall] = [tuple(b), tuple(M), tuple(C)]
    tris.append([tuple(M), tuple(a), tuple(C)])
    p = os.path.join(d, "plate_needle.stl")
    _write_stl(p, tris)
    return p


def _point_loops(shape):
    from OCP.BRep import BRep_Tool
    from OCP.TopExp import TopExp

    out = []
    for e in shape.edges():
        if BRep_Tool.Degenerated_s(e.wrapped):
            continue
        v0, v1 = TopExp.FirstVertex_s(e.wrapped), TopExp.LastVertex_s(e.wrapped)
        if v0.IsSame(v1) and e.length <= BRep_Tool.Tolerance_s(v0):
            out.append(e.length)
    return out


def _split(geom, normal, xdir, origin=(0.3, 0.2, 0.1)):
    doc = {"parameters": {}, "features": [
        {"id": "f1", "type": "import", "format": "stl", "name": "plate", "geom": geom},
        {"id": "f2", "type": "split", "keep": "both", "groupSides": True, "body": "body1",
         "plane": {"origin": list(origin), "normal": normal, "xdir": xdir}, "offset": 0}]}
    _, err, bodies = rebuild(doc)
    return err, bodies


def test_the_fixture_is_what_it_claims():
    """The needle is there, the plate is clean, and without the nudge the fit
    makes no point loop: the nudge is what puts the rim vertex inside the
    circle, as on the case."""
    from build123d import Mesher

    with tempfile.TemporaryDirectory() as d:
        raw = Mesher().read(_bored_plate_with_a_needle(d))[0]
        assert len(builder._sliver_faces(raw)) == 1
        unified = builder._unify_if_valid(raw)
        assert len(unified.faces()) < len(raw.faces())
        plain = Mesher().read(_bored_plate_with_a_needle(d, inward_steps=0))[0]
        fit_plain = builder._fit_surfaces(builder._unify_if_valid(plain))
        assert not _point_loops(fit_plain), "the control plate must not need the fix"
    print(f"{PASS} fixture: one needle, a clean plate; the un-nudged control fits clean")


def test_the_fit_leaves_no_point_loop():
    """RED before the fix: the fitted body carried one ~6e-9 mm point loop."""
    from build123d import Mesher

    with tempfile.TemporaryDirectory() as d:
        raw = Mesher().read(_bored_plate_with_a_needle(d))[0]
        fitted = builder._fit_surfaces(builder._unify_if_valid(raw))
    assert fitted is not raw and any(f.geom_type.name == "CYLINDER" for f in fitted.faces())
    loops = _point_loops(fitted)
    assert not loops, f"point loops in the fitted body: {loops}"
    print(f"{PASS} the fitted body has its cylinder and no point loop")


def test_the_imported_plate_splits_on_every_axis():
    """RED before the fix: Z refused as splitDamaged, and `fitted` read 0. This
    is where the user enters: import, then Split."""
    with tempfile.TemporaryDirectory() as d:
        imp = import_geometry(_bored_plate_with_a_needle(d), "stl")
    assert imp.get("solid"), imp
    vol = None
    for normal, xdir in (([1, 0, 0], [0, 1, 0]), ([0, 1, 0], [0, 0, 1]), ([0, 0, 1], [1, 0, 0])):
        err, bodies = _split(imp["geom"], normal, xdir)
        assert not err, (normal, err)
        assert len(bodies) == 2, (normal, len(bodies))
        v = sum(b["shape"].volume for b in bodies)
        vol = v if vol is None else vol
        assert abs(v - vol) < 1e-6 * vol, (normal, v, vol)
        assert min(b["shape"].volume for b in bodies) > 0.3 * v, (normal, "a piece was lost")
    # the census threw on the loop and failed open, so the toast said nothing was recognised
    assert imp.get("fitted") == 1, imp
    print(f"{PASS} the imported plate splits on X, Y and Z, volume kept ({vol:.3f})")


def test_a_real_circle_is_never_dropped():
    """The drop is for loops inside their vertex: a whole rim circle (one
    vertex, 37.7 mm) stays, and a body without point loops comes back as the
    SAME object."""
    from build123d import Box, Cylinder

    body = Box(40, 40, 10) - Cylinder(6, 20)
    assert builder._drop_point_loops(body) is body
    print(f"{PASS} a body with whole circles is returned untouched")


if __name__ == "__main__":
    test_the_fixture_is_what_it_claims()
    test_the_fit_leaves_no_point_loop()
    test_the_imported_plate_splits_on_every_axis()
    test_a_real_circle_is_never_dropped()
    print("\nall needle split tests passed")
