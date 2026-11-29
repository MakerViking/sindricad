"""An edit never writes into the body it reads, and a refused edit changes nothing.

Edit-chain fuzz, 2026-11-23: OCCT's booleans and offsets rewrite the shapes they
are handed (tolerances, in place) unless told not to. A Press/Pull raised the
vertex tolerance of the body it cut from 1.5e-7 to 0.284 mm, BRepCheck still
said valid, and because the rebuild cache's snapshots share their shapes with
the bodies, every snapshot holding that body changed too: a warm rebuild and a
cold one no longer started from the same body. The Press/Pull was REFUSED
("almost nothing changed") and still did it. Thicken did the same through the
faces it offsets (a 1e-5 body came back with two vertices at 9.02 mm).

The body here is the edit battery's filleted-0000 (a box with every edge
filleted, rotated), regenerated from the corpus generator's own seed and sent
through a BREP write and read like the corpus file (the outcome depends on it:
without the round trip the same Press/Pull succeeds and touches nothing).

Also: a feature whose result carries a far looser tolerance than its inputs
is refused in words, the bodies kept as they were.

Run:  uv run python test_edit_inputs_untouched.py
"""

import os
import random
import sys
import tempfile

# The import writes a real blob. Never into the user's store.
os.environ["SINDRI_BLOB_DIR"] = tempfile.mkdtemp(prefix="inputs_untouched_blobs_")
os.environ.setdefault("SINDRI_DISK_CACHE", "0")

import builder  # noqa: E402
from OCP.BRep import BRep_Builder  # noqa: E402
from OCP.BRepTools import BRepTools  # noqa: E402
from OCP.ShapeAnalysis import ShapeAnalysis_ShapeTolerance  # noqa: E402
from OCP.TopAbs import TopAbs_SHAPE, TopAbs_VERTEX  # noqa: E402
from OCP.TopExp import TopExp_Explorer  # noqa: E402
from OCP.TopoDS import TopoDS, TopoDS_Shape  # noqa: E402

PASS = "✓"


def _tol(w):
    return ShapeAnalysis_ShapeTolerance().Tolerance(w, 1, TopAbs_SHAPE)


def _bytes(w):
    with tempfile.TemporaryDirectory() as d:
        fn = os.path.join(d, "shape.brep")
        BRepTools.Write_s(w, fn)
        with open(fn, "rb") as fh:
            return fh.read()


def _filleted_body():
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "tools", "mesh_eval"))
    import gen_kind_a
    import gen_parts
    from build123d import Solid

    rng = random.Random(1027)  # the corpus case filleted-0000
    part, _meta = gen_parts.filleted(rng, 0)
    s = gen_kind_a.transform(part.wrapped, rng, True, False)
    back = TopoDS_Shape()
    with tempfile.TemporaryDirectory() as d:
        fn = os.path.join(d, "shape.brep")
        BRepTools.Write_s(s, fn)
        BRepTools.Read_s(back, fn, BRep_Builder())
    return [{"id": "im", "type": "import", "format": "brep", "name": "filleted",
             "geom": builder._shape_to_blob(Solid(back)), "solid": True, "keepCavities": True}]


SPLIT = {"id": "sp", "type": "split", "keep": "both", "groupSides": True, "body": "body1",
         "plane": {"origin": [0, 0, 0], "normal": [0, 0, 1], "xdir": [1, 0, 0]}, "offset": 0}
PUSH = {"id": "pp", "type": "press-pull", "distance": -0.5, "operation": "cut", "body": "body1",
        "face": {"kind": "face", "by": "nearest", "body": "body1",
                 "point": [2.02017851042409, -9.479379281729095, -6.0395899876685295]}}


def test_a_press_pull_never_writes_into_the_bodies_it_reads():
    """RED before the fix: both halves held from before the Press/Pull went
    from 1.5e-7 to 0.284 mm, and so did the bodies it handed back."""
    base = _filleted_body() + [SPLIT]
    _p, err, bodies = builder.rebuild_cached({"parameters": {}, "features": base})
    assert not err and len(bodies) == 2, err
    held = [(b["id"], b["shape"].wrapped, _tol(b["shape"].wrapped), _bytes(b["shape"].wrapped))
            for b in bodies]
    _p, err, after = builder.rebuild_cached({"parameters": {}, "features": base + [PUSH]})
    for bid, w, tol, data in held:
        assert _tol(w) == tol and _bytes(w) == data, (
            f"the Press/Pull wrote into {bid}, held from before it: tolerance "
            f"{tol:.1e} -> {_tol(w):.1e}")
    for b in after:
        assert _tol(b["shape"].wrapped) < 1e-3, (b["id"], _tol(b["shape"].wrapped), err)
    if err:  # refused: the bodies are the ones it was given, bit for bit
        assert [b["id"] for b in after] == [h[0] for h in held]
        for b, (bid, _w, _t, data) in zip(after, held):
            assert _bytes(b["shape"].wrapped) == data, f"a refused Press/Pull changed {bid}"
    # And a cold rebuild starts from the same bodies as the warm one did.
    _p, _e, cold = builder.rebuild({"parameters": {}, "features": base})
    assert [_bytes(b["shape"].wrapped) for b in cold] == [h[3] for h in held]
    print(f"{PASS} a Press/Pull leaves the bodies it read as they were "
          f"({'refused: ' + err[0]['message'][:50] if err else 'built'})")


def test_thicken_offsets_a_copy_of_the_faces():
    """OCCT's offset rewrote the tolerance of the faces it was handed (the
    body's own faces). Here `thicken` is made to do that on purpose: the body
    must not see it. RED before the fix: body1's vertices at 1 mm."""
    from OCP.BRep import BRep_Builder as BB

    real = builder.thicken

    def destructive(faces, *a, **kw):
        bb = BB()
        for fc in (faces if isinstance(faces, (list, tuple)) else [faces]):
            ex = TopExp_Explorer(fc.wrapped, TopAbs_VERTEX)
            while ex.More():
                bb.UpdateVertex(TopoDS.Vertex_s(ex.Current()), 1.0)
                ex.Next()
        return real(faces, *a, **kw)

    feats = [{"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
             {"id": "th", "type": "thicken", "thickness": 1, "body": "body1",
              "faces": [{"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": "body1"}]}]
    _p, err, bodies = builder.rebuild_cached({"parameters": {}, "features": feats[:1]})
    held = bodies[0]["shape"].wrapped
    builder.thicken = destructive
    try:
        _p, err, bodies = builder.rebuild_cached({"parameters": {}, "features": feats})
    finally:
        builder.thicken = real
    assert _tol(held) < 1e-6, f"Thicken wrote into the body it read: {_tol(held):.1e}"
    b1 = [b for b in bodies if b["id"] == "body1"][0]
    assert _tol(b1["shape"].wrapped) < 1e-6, _tol(b1["shape"].wrapped)
    print(f"{PASS} Thicken offsets a copy: the body it read keeps {_tol(held):.1e}")


def test_a_refused_shell_leaves_the_body_bit_identical():
    """Edit-chain fuzz c040: a REFUSED Shell changed the body in place. Here
    the offset is made to write into the shape it is given (as OCCT's does)
    and to return a speck, which Shell refuses. RED before the fix: the body
    the rebuild kept carried the 1 mm vertices of the refused Shell."""
    from build123d import Box
    from OCP.BRep import BRep_Builder as BB

    real = builder.offset

    def writes_and_fails(shape, *a, **kw):
        ex = TopExp_Explorer(shape.wrapped, TopAbs_VERTEX)
        while ex.More():
            BB().UpdateVertex(TopoDS.Vertex_s(ex.Current()), 1.0)
            ex.Next()
        return Box(1, 1, 1)

    feats = [{"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
             {"id": "sh", "type": "shell", "thickness": 1,
              "faces": [{"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": "body1"}]}]
    _p, err, bodies = builder.rebuild_cached({"parameters": {}, "features": feats[:1]})
    held, data = bodies[0]["shape"].wrapped, _bytes(bodies[0]["shape"].wrapped)
    builder.offset = writes_and_fails
    try:
        _p, err, bodies = builder.rebuild_cached({"parameters": {}, "features": feats})
    finally:
        builder.offset = real
    assert err and err[0]["feature_id"] == "sh", err
    assert _bytes(held) == data and _bytes(bodies[0]["shape"].wrapped) == data, (
        f"a refused Shell changed the body: tolerance {_tol(bodies[0]['shape'].wrapped):.1e}")
    print(f"{PASS} a refused Shell leaves the body bit-identical ({err[0]['message'][:60]})")


def test_a_fillet_or_chamfer_stays_on_its_own_body():
    """build123d's fillet and chamfer act on the edges' `topo_parent` ROOT, and
    a body Separate made is one solid of the compound it came from: in
    Thomas's 5-cleanf a 0.1 mm fillet on one solid of five (1,358 mm3) came
    back as all five (9,901 mm3), with no error. Here: two boxes combined into
    one body, separated again, then a blend on body1. RED before the fix:
    body1 came back with both solids (and body3's material twice)."""
    base = [{"id": "b", "type": "box", "length": 20, "width": 20, "height": 10},
            {"id": "s1", "type": "sketch",
             "plane": {"origin": [0, 0, -5], "normal": [0, 0, 1], "xdir": [1, 0, 0]},
             "entities": [{"type": "rectangle", "width": 10, "height": 10, "x": 40, "y": 0}]},
            {"id": "e1", "type": "extrude", "sketch": "s1", "distance": 10, "operation": "new"},
            {"id": "cb", "type": "combine", "target": "body1", "tools": ["body2"], "operation": "join"},
            {"id": "sep", "type": "separate", "body": "body1"}]
    edge = [{"kind": "edge", "by": "nearest", "point": [10, 0, 5], "body": "body1"}]
    for blend in ({"id": "bl", "type": "fillet", "radius": 1, "edges": edge},
                  {"id": "bl", "type": "chamfer", "distance": 1, "edges": edge}):
        _p, err, bodies = builder.rebuild({"parameters": {}, "features": base + [blend]})
        assert not err, err
        b1 = [b for b in bodies if b["id"] == "body1"][0]["shape"]
        assert len(b1.solids()) == 1 and 3989 < b1.volume < 4000, (
            f"a {blend['type']} on body1 came back with {len(b1.solids())} solids, {b1.volume:.1f} mm3")
        assert [round(b["shape"].volume, 3) for b in bodies if b["id"] != "body1"] == [1000.0]
    print(f"{PASS} a fillet or chamfer on a separated body stays on that body")


def _shell_with(spoil):
    """A box shelled 1 mm through the real offset, `spoil` applied to a copy of
    the offset's result (the offset's result shares vertices with the box)."""
    from build123d import Solid
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy

    real = builder.offset

    def spoilt(*a, **kw):
        out = Solid(BRepBuilderAPI_Copy(real(*a, **kw).wrapped).Shape())
        ex = TopExp_Explorer(out.wrapped, TopAbs_VERTEX)
        spoil(TopoDS.Vertex_s(ex.Current()))
        return out

    feats = [{"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
             {"id": "sh", "type": "shell", "thickness": 1,
              "faces": [{"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": "body1"}]}]
    builder.offset = spoilt
    try:
        return builder.rebuild({"parameters": {}, "features": feats})
    finally:
        builder.offset = real


def test_a_result_far_looser_than_its_inputs_is_refused():
    """A Shell whose result has a vertex moved 2 mm off the edges that end at
    it (a real gap; the battery saw 0.28 to 9 mm from Press/Pull and Thicken)
    is refused in words, the box kept as it was. RED before: no error."""
    from OCP.BRep import BRep_Tool
    from OCP.gp import gp_Pnt

    def gap(v):
        p = BRep_Tool.Pnt_s(v)
        BRep_Builder().UpdateVertex(v, gp_Pnt(p.X() + 2.0, p.Y(), p.Z()), 2.0)

    _p, err, bodies = _shell_with(gap)
    assert err and err[0]["feature_id"] == "sh", err
    assert "tolerance" in err[0]["message"], err[0]
    s = bodies[0]["shape"]
    assert abs(s.volume - 40 * 30 * 10) < 1e-6 and _tol(s.wrapped) < 1e-6, (s.volume, _tol(s.wrapped))
    print(f"{PASS} a far looser result is refused: {err[0]['message'][:110]}")


def test_a_result_that_only_claims_a_loose_tolerance_is_retightened():
    """enclosure-0002 imported: two Press/Pulls claimed 3.44 / 1.96 mm over
    real gaps of 0.00234 mm (the body's own). The tolerance is re-measured
    before refusing: here a Shell's vertex CLAIMS 2 mm with no gap at all, and
    comes back at the box's own tolerance, the shell built. RED before this
    fix: refused."""
    _p, err, bodies = _shell_with(lambda v: BRep_Builder().UpdateVertex(v, 2.0))
    assert not err, err
    s = bodies[0]["shape"]
    want = 40 * 30 * 10 - 38 * 28 * 9
    assert abs(s.volume - want) < 1e-6 and _tol(s.wrapped) < 1e-6, (s.volume, _tol(s.wrapped))
    print(f"{PASS} a result that only claims a loose tolerance is retightened: {_tol(s.wrapped):.1e} mm")


def test_an_ordinary_shell_and_press_pull_still_build():
    feats = [{"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
             {"id": "pp", "type": "press-pull", "distance": 2, "operation": "join", "body": "body1",
              "face": {"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": "body1"}},
             {"id": "sh", "type": "shell", "thickness": 1,
              "faces": [{"kind": "face", "by": "nearest", "point": [0, 0, 7], "body": "body1"}]}]
    _p, err, bodies = builder.rebuild({"parameters": {}, "features": feats})
    assert not err, err
    want = 40 * 30 * 12 - 38 * 28 * 11
    assert abs(bodies[0]["shape"].volume - want) < 1e-6, bodies[0]["shape"].volume
    print(f"{PASS} an ordinary Press/Pull then Shell still builds: {want} mm3")


if __name__ == "__main__":
    test_a_press_pull_never_writes_into_the_bodies_it_reads()
    test_thicken_offsets_a_copy_of_the_faces()
    test_a_refused_shell_leaves_the_body_bit_identical()
    test_a_fillet_or_chamfer_stays_on_its_own_body()
    test_a_result_far_looser_than_its_inputs_is_refused()
    test_a_result_that_only_claims_a_loose_tolerance_is_retightened()
    test_an_ordinary_shell_and_press_pull_still_build()
    print("\nall edit-input tests passed")
