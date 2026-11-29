"""A clean STL never imports as a body Split has to refuse.

Thomas, 2026-11-20: Split of an imported case STL changed nothing, "every part
... that the plane crosses is damaged". The STL was clean (closed, manifold,
oriented) but held 2,027 sliver triangles, ~1e-6 mm high. Two of them on a flat
side put four collinear points on its edge out of order, and UnifySameDomain
merged 4,739 triangles into one face whose outline doubled back over itself:
BRepCheck invalid, so the whole solid was. `_unify_if_valid` checked only what
went in. Now it checks what comes out, and retries keeping the slivers apart.

Fixing that let the surface fitter run on the file for the first time, and it
passed its own gate with edges 0.358 mm loose: Split then sat in the splitter
past 240 s (8.1 s unfitted). The fit gate's edge bar now has an absolute cap.

The case itself is a user's file and is not committed: point
SINDRI_SPLIT_CASE_FILE at it to run the end-to-end leg.

Run:  uv run python test_unify_slivers.py
"""

import os
import struct
import tempfile

import numpy as np

import builder
from builder import import_geometry, rebuild

PASS = "✓"


def _write_stl(path, tris):
    with open(path, "wb") as fh:
        fh.write(b"\0" * 80 + struct.pack("<I", len(tris)))
        for t in tris:
            a, b, c = (np.array(p, float) for p in t)
            n = np.cross(b - a, c - a)
            n = n / (np.linalg.norm(n) or 1.0)
            fh.write(struct.pack("<12fH", *n, *a, *b, *c, 0))


def _box_with_a_sliver(d):
    """A closed 10 mm cube whose top is a fan round a point 1e-6 mm inside one
    edge, so one top triangle is a sliver 1e-6 mm high on that edge."""
    A, B, D, E = (0, 10, 10), (10, 10, 10), (10, 0, 10), (0, 0, 10)
    C = (5, 10 - 1e-6, 10)
    a, b, dd, e = (0, 10, 0), (10, 10, 0), (10, 0, 0), (0, 0, 0)
    tris = [(C, E, D), (C, D, B), (C, B, A), (C, A, E),          # top, (C, B, A) the sliver
            (e, a, b), (e, b, dd),                               # bottom
            (A, B, b), (A, b, a),                                # y = 10
            (E, e, dd), (E, dd, D),                              # y = 0
            (E, A, a), (E, a, e),                                # x = 0
            (D, dd, b), (D, b, B)]                               # x = 10
    p = os.path.join(d, "sliver_box.stl")
    _write_stl(p, tris)
    from build123d import Mesher
    return Mesher().read(p)[0]


def _spiked_face():
    """A planar face whose outline doubles back along one side (10 -> 6 -> 4 ->
    5 -> 0 on y = 10): the shape of the case's bad face, BRepCheck-invalid."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon
    from OCP.gp import gp_Pnt
    from build123d import Face

    mp = BRepBuilderAPI_MakePolygon()
    for x, y in ((0, 0), (10, 0), (10, 10), (6, 10), (4, 10), (5, 10), (0, 10)):
        mp.Add(gp_Pnt(x, y, 0))
    mp.Close()
    return Face(BRepBuilderAPI_MakeFace(mp.Wire(), True).Face())


def _valid(shape):
    from OCP.BRepCheck import BRepCheck_Analyzer
    return BRepCheck_Analyzer(shape.wrapped).IsValid()


class _Patched:
    def __init__(self, **fns):
        self.fns, self.real = fns, {}

    def __enter__(self):
        for k, v in self.fns.items():
            self.real[k] = getattr(builder, k)
            setattr(builder, k, v)

    def __exit__(self, *exc):
        for k, v in self.real.items():
            setattr(builder, k, v)


def test_the_fixtures_are_what_they_claim():
    with tempfile.TemporaryDirectory() as d:
        box = _box_with_a_sliver(d)
        assert _valid(box) and len(box.faces()) == 14, len(box.faces())
        assert len(builder._sliver_faces(box)) == 1
    assert not _valid(_spiked_face()), "the spiked face must be invalid, as on the case"
    print(f"{PASS} fixtures: a valid 14-triangle cube with 1 sliver; a spiked face is invalid")


def test_a_valid_merge_is_kept_as_it_was():
    with tempfile.TemporaryDirectory() as d:
        out = builder._unify_if_valid(_box_with_a_sliver(d))
    assert _valid(out) and len(out.faces()) == 6, len(out.faces())
    print(f"{PASS} a merge that comes out valid is used as before: 14 triangles -> 6 faces")


def test_an_invalid_merge_is_retried_with_the_slivers_kept():
    """RED before the fix: the invalid merge was returned as the body."""
    with tempfile.TemporaryDirectory() as d:
        box = _box_with_a_sliver(d)
        with _Patched(_maybe_unify=lambda s: _spiked_face()):
            out = builder._unify_if_valid(box)
    assert out is not box, "the retry merged nothing"
    assert _valid(out), "an invalid merge was handed on"
    assert len(out.faces()) < len(box.faces())
    assert any(f.area < 1e-4 for f in out.faces()), "the sliver was not kept as its own face"
    print(f"{PASS} an invalid merge is retried keeping the slivers: valid, "
          f"{len(box.faces())} -> {len(out.faces())} faces")


def _box_with_two_slivers(d):
    """`_box_with_a_sliver`, plus a second sliver on the BOTTOM: one sliver
    that sits inside the (pretend) bad top face and one that does not."""
    A, B, D, E = (0, 10, 10), (10, 10, 10), (10, 0, 10), (0, 0, 10)
    C = (5, 10 - 1e-6, 10)
    a, b, dd, e = (0, 10, 0), (10, 10, 0), (10, 0, 0), (0, 0, 0)
    c = (5, 10 - 1e-6, 0)
    tris = [(C, E, D), (C, D, B), (C, B, A), (C, A, E),          # top, (C, B, A) a sliver
            (c, dd, e), (c, b, dd), (c, a, b), (c, e, a),        # bottom, (c, a, b) a sliver
            (A, B, b), (A, b, a),
            (E, e, dd), (E, dd, D),
            (E, A, a), (E, a, e),
            (D, dd, b), (D, b, B)]
    p = os.path.join(d, "two_sliver_box.stl")
    _write_stl(p, tris)
    from build123d import Mesher
    return Mesher().read(p)[0]


def test_the_first_retry_keeps_only_the_slivers_inside_the_bad_faces():
    """RED before the fix: `_slivers_inside` read the History of a SECOND
    UnifySameDomain run, whose faces are new shapes, so no sliver ever matched
    a bad face of the first run and the first retry never ran. On the case
    that is 715 slivers missed: 13,022 faces (every sliver kept) instead of
    12,186, same volume, same deviation.

    The merge is made to look invalid on its top face only (a fake analyzer:
    a real merge of this box is valid). The first retry must keep exactly the
    sliver inside that face, and its result (7 faces) is the one returned."""
    import OCP.BRepCheck as bc
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp
    from OCP.TopTools import TopTools_IndexedMapOfShape

    real = bc.BRepCheck_Analyzer

    def nfaces(s):
        m = TopTools_IndexedMapOfShape()
        TopExp.MapShapes_s(s, TopAbs_FACE, m)
        return m.Extent()

    def is_big_top(f):
        g = GProp_GProps()
        BRepGProp.SurfaceProperties_s(f, g)
        return g.Mass() > 50 and abs(g.CentreOfMass().Z() - 10) < 1e-6

    class Fake:
        def __init__(self, s, *flags):   # flags: `_parallel_analyzer`'s (recog3 S1)
            self._s, self._r = s, real(s, *flags)

        def IsValid(self, sub=None):
            if sub is None:
                return nfaces(self._s) != 6 and self._r.IsValid()
            return not is_big_top(sub) and self._r.IsValid(sub)

    kept = []
    real_keep = builder._unify_keeping

    def spy(s, keep):
        kept.append(list(keep))
        return real_keep(s, keep)

    with tempfile.TemporaryDirectory() as d:
        box = _box_with_two_slivers(d)
        assert _valid(box) and len(builder._sliver_faces(box)) == 2
        bc.BRepCheck_Analyzer = Fake
        try:
            with _Patched(_unify_keeping=spy):
                out = builder._unify_if_valid(box)
        finally:
            bc.BRepCheck_Analyzer = real
    assert kept, "no retry ran"
    assert len(kept[0]) == 1 and abs(kept[0][0].center().Z - 10) < 1e-6, \
        f"the first retry kept {len(kept[0])} slivers, not just the one inside the bad face"
    assert len(out.faces()) == 7, len(out.faces())
    print(f"{PASS} the first retry keeps only the sliver inside the bad face: "
          f"{len(box.faces())} -> {len(out.faces())} faces")


def test_when_no_merge_is_valid_the_input_is_kept():
    with tempfile.TemporaryDirectory() as d:
        box = _box_with_a_sliver(d)
        with _Patched(_maybe_unify=lambda s: _spiked_face(),
                      _unify_keeping=lambda s, keep: _spiked_face()):
            out = builder._unify_if_valid(box)
    assert out is box and _valid(box)
    print(f"{PASS} when every merge comes out invalid, the valid input is kept")


def test_a_fit_looser_than_the_cap_is_refused():
    """The cap is wired into the gate: below every real fit's tolerance it
    refuses the fit, and at its real value the same part still fits."""
    from build123d import Box, Cylinder, export_stl

    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "plate.stl")
        export_stl(Box(40, 40, 10) - Cylinder(6, 20), p, tolerance=0.05, angular_tolerance=0.2)
        assert import_geometry(p, "stl").get("fitted", 0) > 0, "the control part must fit"
        real = builder._FIT_EDGE_TOL_CAP
        builder._FIT_EDGE_TOL_CAP = 1e-12
        try:
            capped = import_geometry(p, "stl")
        finally:
            builder._FIT_EDGE_TOL_CAP = real
    assert not capped.get("fitted") and capped.get("fitSkipped") == "checks", capped
    print(f"{PASS} a fit whose edges are looser than the cap is refused (cap {real} mm)")


def test_the_case_file_imports_valid_and_splits():
    path = os.environ.get("SINDRI_SPLIT_CASE_FILE")
    if not path or not os.path.exists(path):
        print("  SKIP: SINDRI_SPLIT_CASE_FILE is not set")
        return
    imp = import_geometry(path, "stl")
    doc = {"parameters": {}, "features": [
        {"id": "f1", "type": "import", "format": "stl", "name": "case", "geom": imp["geom"]},
        {"id": "f2", "type": "split", "keep": "both", "groupSides": True, "body": "body1",
         "plane": {"origin": [0, 1.4, 0], "normal": [0, 1, 0], "xdir": [0, 0, 1]}, "offset": 0}]}
    _, err, bodies = rebuild(doc)
    assert not err, err
    assert all(_valid(b["shape"]) for b in bodies) and len(bodies) >= 2
    vol = sum(b["shape"].volume for b in bodies)
    # The mesh holds 20666.245 mm3. Since the profile pass (recognition S1) the
    # case comes in as a refacet with exact slots, 20660.65 mm3 (-0.03%, inside
    # the gate's volume bar): pin the import near the mesh, and the Split to
    # the body it cut, within Split's own slack.
    _, err0, whole = rebuild({"parameters": {}, "features": doc["features"][:1]})
    assert not err0, err0
    v_in = whole[0]["shape"].volume
    # Judged on a tessellation, not GProp (recognition round 2, revision B3):
    # since the corner chamfers come back as cones (E1), the curved-to-curved
    # chord rims leave the face patches open inside tolerance and GProp reads
    # 20628.2 for a body whose tessellation holds 20661.2 mm3.
    from test_import_cones import _tess_volume

    v_tess = _tess_volume(whole[0]["shape"], 0.002)
    assert abs(v_tess - 20666.245) < 1e-3 * 20666.245, (v_tess, v_in)
    slack = builder._split_volume_slack(whole[0]["shape"].wrapped, v_in, [b["shape"].wrapped for b in bodies])
    assert abs(vol - v_in) <= slack, (vol, v_in, slack)
    print(f"{PASS} the case file imports valid and splits into {len(bodies)} bodies, vol {vol:.3f}")


if __name__ == "__main__":
    test_the_fixtures_are_what_they_claim()
    test_a_valid_merge_is_kept_as_it_was()
    test_an_invalid_merge_is_retried_with_the_slivers_kept()
    test_the_first_retry_keeps_only_the_slivers_inside_the_bad_faces()
    test_when_no_merge_is_valid_the_input_is_kept()
    test_a_fit_looser_than_the_cap_is_refused()
    test_the_case_file_imports_valid_and_splits()
    print("\nall unify sliver tests passed")
