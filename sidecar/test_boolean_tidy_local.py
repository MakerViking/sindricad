"""The tidy-up after a boolean merges only what the boolean touched.

Thomas, 2026-11-22: he imported his phone case STL and "almost all edits
fail", and a Press/Pull of +1 mm on the back panel took 130 s. Both had one
cause. After every boolean, build123d's `+`/`-` (and `_serial_bool`) ran
UnifySameDomain over the WHOLE body. On his body that pass merged 717 facets of
the back wall that the import had deliberately kept apart, because merged they
make an invalid face; so every Press/Pull handed back an invalid body (and the
next fillet, chamfer or Split refused it), and OCCT's whole-shell orientation
fix after any edge merge cost 46 to 151 s of the edit.

`_tidy_boolean_local` does the face merge in one cheap OCCT pass and joins the
edges by hand, near the edit only. Its first attempt merges faces as the
whole-body pass did; when that is not sound (an invalid face on the case), the
second never merges two faces that were already apart before the edit (an edge
between two of the body's own faces is kept). On a native body both are the same
result face for face. A face with a colour of its own (a flat text's glyph) is
never merged: the next Press/Pull, Cut, Join, Mirror or Shell anywhere used to
erase the lettering.

The case itself is a user's file and is not committed: point
SINDRI_SPLIT_CASE_FILE at it to run the end-to-end leg.

Run:  uv run python test_boolean_tidy_local.py
"""

import math
import os
import tempfile
import time

import builder
from builder import rebuild

PASS = "✓"

TOP = {"origin": [0, 0, 2.5], "normal": [0, 0, 1], "xdir": [1, 0, 0]}
SIDE = {"kind": "face", "by": "nearest", "point": [30, 0, 0], "body": "body1"}


def _valid(shape):
    from OCP.BRepCheck import BRepCheck_Analyzer
    return BRepCheck_Analyzer(shape.wrapped).IsValid()


def _box_with_flat_text():
    """A 60 x 30 x 5 box with "Bodo" imprinted flat on its top, painted slot 1."""
    return [
        {"id": "b", "type": "box", "length": 60, "width": 30, "height": 5},
        {"id": "t1", "type": "textOnFace",
         "face": {"kind": "face", "by": "nearest", "point": [0, 0, 2.5], "body": "body1"},
         "pick": [0, 0, 2.5], "plane": TOP, "text": "Bodo", "height": 6,
         "align": "center", "depth": 0.6, "operation": "flat", "colorSlot": 1},
    ]


def _painted_left(body):
    """How many of the faces the flat text painted are still on the body."""
    slots = body.get("_faceSlots") or {}
    fps = {builder._face_fp(f) for f in body["shape"].faces()}
    return sum(1 for fp in slots if fp in fps), len(slots)


def _rebuild(feats):
    _p, errors, bodies = rebuild({"parameters": {}, "features": feats})
    assert not errors, errors
    assert len(bodies) == 1, bodies
    return bodies[0]


def test_the_fixture_paints_four_glyphs():
    b = _rebuild(_box_with_flat_text())
    left, total = _painted_left(b)
    assert total == 4 and left == 4, (left, total)
    assert len(b["shape"].faces()) == 15, len(b["shape"].faces())
    print(f"{PASS} fixture: a box with a flat text, 15 faces, 4 painted glyphs")


def test_a_press_pull_elsewhere_keeps_a_flat_text():
    """RED before the fix: 15 faces -> 6, the lettering gone, no error."""
    b = _rebuild(_box_with_flat_text() + [
        {"id": "p1", "type": "press-pull", "face": SIDE, "distance": 2,
         "operation": "join", "body": "body1"}])
    left, total = _painted_left(b)
    assert left == total == 4, f"the press/pull erased the text: {left} of {total} glyphs left"
    assert len(b["shape"].faces()) == 15, len(b["shape"].faces())
    assert abs(b["shape"].volume - 62 * 30 * 5) < 1e-6, b["shape"].volume
    assert _valid(b["shape"])
    print(f"{PASS} a press/pull of another face keeps the flat text: 4 of 4 glyphs, volume exact")


def test_a_sketch_join_elsewhere_keeps_a_flat_text():
    """RED before the fix, through `_serial_bool` (extrude join into a body)."""
    b = _rebuild(_box_with_flat_text() + [
        {"id": "s1", "type": "sketch", "face": SIDE,
         "plane": {"origin": [30, 0, 0], "normal": [1, 0, 0], "xdir": [0, 1, 0]},
         "entities": [{"type": "circle", "radius": 2, "x": 0, "y": 0}]},
        {"id": "e1", "type": "extrude", "sketch": "s1", "distance": 3,
         "operation": "join", "body": "body1"}])
    left, total = _painted_left(b)
    assert left == total == 4, f"the join erased the text: {left} of {total} glyphs left"
    want = 60 * 30 * 5 + math.pi * 4 * 3
    assert abs(b["shape"].volume - want) < 1e-6 * want, (b["shape"].volume, want)
    assert _valid(b["shape"])
    print(f"{PASS} a sketch join on another face keeps the flat text: 4 of 4 glyphs")


def _side_sketch(r):
    return {"id": "s1", "type": "sketch", "face": SIDE,
            "plane": {"origin": [30, 0, 0], "normal": [1, 0, 0], "xdir": [0, 1, 0]},
            "entities": [{"type": "circle", "radius": r, "x": 0, "y": 0}]}


def test_a_sketch_cut_elsewhere_keeps_a_flat_text():
    """RED before the fix (2026-11-22 review): 0 of 4 glyphs left, 15 faces
    down to 8, no error. A Cut is the commonest edit there is."""
    b = _rebuild(_box_with_flat_text() + [
        _side_sketch(1),
        {"id": "e1", "type": "extrude", "sketch": "s1", "distance": -3,
         "operation": "cut", "body": "body1"}])
    left, total = _painted_left(b)
    assert left == total == 4, f"the cut erased the text: {left} of {total} glyphs left"
    want = 60 * 30 * 5 - math.pi * 3
    assert abs(b["shape"].volume - want) < 1e-6 * want, (b["shape"].volume, want)
    assert _valid(b["shape"])
    print(f"{PASS} a sketch cut on another face keeps the flat text: 4 of 4 glyphs")


def test_a_mirror_keeps_a_flat_text_on_both_halves():
    """RED before the fix: 0 of 4 glyphs left and one plain top. Now the
    mirrored glyphs keep their colour too, and the two tops still merge."""
    b = _rebuild(_box_with_flat_text() + [
        {"id": "dp", "type": "datumPlane", "offset": 30,
         "plane": {"origin": [0, 0, 0], "normal": [1, 0, 0], "xdir": [0, 1, 0]}},
        {"id": "m1", "type": "mirror", "plane": "dp"}])
    left, total = _painted_left(b)
    assert left == total == 8, f"the mirror lost glyphs: {left} of {total} left"
    tops = [f for f in b["shape"].faces() if abs(f.center().Z - 2.5) < 1e-6 and f.area > 100]
    assert len(tops) == 1, f"the two halves' tops did not merge: {[round(f.area, 2) for f in tops]}"
    assert abs(b["shape"].volume - 2 * 60 * 30 * 5) < 1e-6, b["shape"].volume
    assert _valid(b["shape"])
    print(f"{PASS} a mirror keeps the flat text on both halves: 8 of 8 glyphs, one top")


def test_a_native_press_pull_pays_no_whole_body_check():
    """build123d's `+`/`-`, which `_tidied_bool` replaced, never validated the
    body; the first local tidy-up validated it whole on every Press/Pull, and
    native documents got 11 to 19% slower (2026-11-22 review). Only the faces
    the tidy-up made are checked now. RED before the fix: one whole-body check."""
    import OCP.BRepCheck as bc
    from build123d import Box, extrude
    from OCP.TopAbs import TopAbs_FACE

    real = bc.BRepCheck_Analyzer
    seen = []

    def counting(shape, *a):
        seen.append(shape.ShapeType())
        return real(shape, *a)

    box = Box(40, 30, 10)
    top = max(box.faces(), key=lambda f: f.center().Z)
    bc.BRepCheck_Analyzer = counting
    try:
        out = builder._tidied_bool(box, extrude(top, 1), "fuse")
    finally:
        bc.BRepCheck_Analyzer = real
    assert len(out.faces()) == 6 and abs(out.volume - 40 * 30 * 11) < 1e-6
    whole = [t for t in seen if t != TopAbs_FACE]
    assert not whole, f"a native press/pull validated the whole body {len(whole)} time(s)"
    print(f"{PASS} a native press/pull runs no whole-body check ({len(seen)} face checks)")


def test_mirrors_and_overlapping_cells_merge_as_the_whole_body_pass():
    """`copies=True` (a Mirror, a pattern's cells: the tool is a copy of the
    body) merges only across faces the boolean rebuilt. On native shapes that
    must be the whole-body pass face for face."""
    from build123d import Box, Cylinder, Plane, Pos, Axis, fillet, mirror
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse
    from OCP.BRepCheck import BRepCheck_Analyzer
    from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
    from OCP.TopTools import TopTools_ListOfShape

    def faces(s):
        from build123d import Compound
        return sorted((f.geom_type.name, round(f.area, 6)) for f in Compound(s).faces())

    b = Box(40, 30, 10)
    fil = fillet(Box(40, 30, 10).edges().filter_by(Axis.Z), 3)
    boss = Box(40, 30, 10) + Pos(10, 0, 8) * Box(10, 10, 6)
    cases = [(b, mirror(b, about=Plane.YZ.offset(20))),
             (boss, mirror(boss, about=Plane.YZ.offset(10))),
             (fil, mirror(fil, about=Plane.YZ.offset(20))),
             (fil, mirror(fil, about=Plane.YZ.offset(15))),
             (Cylinder(5, 10), Pos(7, 0, 0) * Cylinder(5, 10)),
             (b, Pos(30, 5, 0) * b)]
    for p, t in cases:
        op = BRepAlgoAPI_Fuse()
        la, lb = TopTools_ListOfShape(), TopTools_ListOfShape()
        la.Append(p.wrapped)
        lb.Append(t.wrapped)
        op.SetArguments(la)
        op.SetTools(lb)
        op.Build()
        raw = op.Shape()
        up = ShapeUpgrade_UnifySameDomain(raw, True, True, True)
        up.AllowInternalEdges(False)
        up.Build()
        local = builder._tidy_and_check(
            raw, lambda c: builder._bool_provenance(op, raw, [p.wrapped], [t.wrapped], c, True),
            BRepCheck_Analyzer, frozenset(), whole=False, merge_old=False)
        assert faces(local) == faces(up.Shape()), (faces(local), faces(up.Shape()))
    print(f"{PASS} {len(cases)} native mirrors and overlapping cells merge as the whole-body pass")


def test_a_press_pull_that_comes_back_broken_is_refused():
    """The inward Press/Pull -0.5 on Thomas's as-imported case came back with no
    error, an invalid body and its WHOLE volume gone (battery 2, 112 s). A push
    can move at most its prism's volume; more is refused and the body kept.
    The kernel's misbehaviour is injected."""
    from build123d import Box

    real = builder._tidied_bool

    def broken(base, tool, kind, *a, **k):
        return Box(1, 1, 1)  # what came back: almost nothing left

    builder._tidied_bool = broken
    try:
        _p, errors, bodies = rebuild({"parameters": {}, "features": [
            {"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
            {"id": "p", "type": "press-pull", "distance": -1, "operation": "cut", "body": "body1",
             "face": {"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": "body1"}}]})
    finally:
        builder._tidied_bool = real
    assert errors and "came back broken" in errors[0]["message"], errors
    assert abs(bodies[0]["shape"].volume - 40 * 30 * 10) < 1e-6, bodies[0]["shape"].volume
    print(f"{PASS} a press/pull that removes more than its prism is refused, body kept")


def test_a_press_pull_whose_boolean_comes_back_invalid_is_refused():
    """On Thomas's phone case a +1 mm push of the back came back from the kernel
    invalid and with no volume; both tidy-ups were unsound and the invalid
    result was handed on with a green chip. When the tidy-up's checks find the
    boolean itself broken on a sound body, Press/Pull refuses. Injected: the
    checks report that verdict on an ordinary box."""
    real = builder._tidy_and_check

    def says_broken(*a, **k):
        out = real(*a, **k)
        if k.get("outcome") is not None:
            k["outcome"]["broken"] = True
        return out

    builder._tidy_and_check = says_broken
    try:
        _p, errors, bodies = rebuild({"parameters": {}, "features": [
            {"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
            {"id": "p", "type": "press-pull", "distance": 1, "operation": "join", "body": "body1",
             "face": {"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": "body1"}}]})
    finally:
        builder._tidy_and_check = real
    assert errors and "could not apply this push" in errors[0]["message"], errors
    assert abs(bodies[0]["shape"].volume - 40 * 30 * 10) < 1e-6, bodies[0]["shape"].volume
    print(f"{PASS} a press/pull whose boolean the checks found broken is refused, body kept")


# What the whole-body tidy-up made of these native edits, measured on the code
# before this change: (faces, volume). A native body must come out the same.
_NATIVE = {
    "box, press top +1": (
        [{"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
         {"id": "p", "type": "press-pull", "distance": 1, "operation": "join", "body": "body1",
          "face": {"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": "body1"}}],
        6, 40 * 30 * 11),
    "box, press side -2": (
        [{"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
         {"id": "p", "type": "press-pull", "distance": -2, "operation": "cut", "body": "body1",
          "face": {"kind": "face", "by": "nearest", "point": [20, 0, 0], "body": "body1"}}],
        6, 38 * 30 * 10),
    "cylinder, press top +3": (
        [{"id": "c", "type": "cylinder", "radius": 10, "height": 20},
         {"id": "p", "type": "press-pull", "distance": 3, "operation": "join", "body": "body1",
          "face": {"kind": "face", "by": "nearest", "point": [0, 0, 10], "body": "body1"}}],
        3, math.pi * 100 * 23),
    "holed plate, press top +2": (
        [{"id": "s", "type": "sketch", "plane": "XY",
          "entities": [{"type": "rectangle", "width": 60, "height": 40, "x": 0, "y": 0}]},
         {"id": "e", "type": "extrude", "sketch": "s", "distance": 5, "operation": "new"},
         {"id": "h", "type": "sketch", "plane": "XY",
          "entities": [{"type": "circle", "radius": 3, "x": x, "y": 0} for x in (-20, 0, 20)]},
         {"id": "c", "type": "extrude", "sketch": "h", "distance": 5, "operation": "cut"},
         {"id": "p", "type": "press-pull", "distance": 2, "operation": "join", "body": "body1",
          "face": {"kind": "face", "by": "nearest", "point": [10, 10, 5], "body": "body1"}}],
        9, (60 * 40 - 3 * math.pi * 9) * 7),
    "filleted box, press top +1": (
        [{"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
         {"id": "f", "type": "fillet", "radius": 3,
          "edges": {"kind": "edge", "by": "axis", "axis": "Z"}},
         {"id": "p", "type": "press-pull", "distance": 1, "operation": "join", "body": "body1",
          "face": {"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": "body1"}}],
        16, 13115.017673),
    "box, sketch boss joined on top": (
        [{"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
         {"id": "s", "type": "sketch", "plane": {"origin": [0, 0, 5], "normal": [0, 0, 1], "xdir": [1, 0, 0]},
          "face": {"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": "body1"},
          "entities": [{"type": "rectangle", "width": 40, "height": 10, "x": 0, "y": 0}]},
         {"id": "e", "type": "extrude", "sketch": "s", "distance": 4, "operation": "join", "body": "body1"}],
        10, 40 * 30 * 10 + 40 * 10 * 4),
}


def test_native_edits_come_out_as_before():
    for name, (feats, faces, vol) in _NATIVE.items():
        b = _rebuild(feats)
        got = len(b["shape"].faces())
        assert got == faces, f"{name}: {got} faces, the whole-body tidy-up gave {faces}"
        if vol is not None:
            assert abs(b["shape"].volume - vol) < 1e-8 * vol + 1e-6, (name, b["shape"].volume, vol)
        assert _valid(b["shape"]), name
    print(f"{PASS} {len(_NATIVE)} native edits come out face for face as the whole-body tidy-up made them")


def test_plane_normals_read_once_change_no_angle():
    """`_neighbour_dihedrals` reads a plane's normal once instead of per edge:
    every (neighbour, angle) pair must be bit-identical to the per-edge read, on
    a still-faceted mesh body where the facet screen actually has work to do."""
    from build123d import Box, Cylinder, Edge, Face, GeomType, export_stl
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    def per_edge(f, emap):
        out = []
        exp = TopExp_Explorer(f.wrapped, TopAbs_EDGE)
        while exp.More():
            e = exp.Current()
            if emap.Contains(e):
                mid = Edge(TopoDS.Edge_s(e)).position_at(0.5)
                n0 = f.normal_at(mid)
                for other in builder._list_shapes(emap.FindFromKey(e)):
                    if other.IsSame(f.wrapped):
                        continue
                    n1 = Face(TopoDS.Face_s(other)).normal_at(mid)
                    c = max(-1.0, min(1.0, n0.X * n1.X + n0.Y * n1.Y + n0.Z * n1.Z))
                    out.append((other, math.acos(c)))
            exp.Next()
        return out

    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "plate.stl")
        export_stl(Box(40, 40, 10) - Cylinder(6, 20), p, tolerance=0.05, angular_tolerance=0.2)
        from build123d import Mesher
        part = builder._unify_if_valid(Mesher().read(p)[0])
    emap = builder._edge_face_map(part)
    n = 0
    for f in part.faces():
        a, b = per_edge(f, emap), builder._neighbour_dihedrals(f, emap)
        assert len(a) == len(b) and all(x[0].IsSame(y[0]) and x[1] == y[1] for x, y in zip(a, b)), f
        n += f.geom_type == GeomType.PLANE
    assert n > 10, n
    print(f"{PASS} reading a plane's normal once changes no angle ({len(part.faces())} faces, {n} planes)")


def test_the_case_file_press_pull_leaves_a_valid_body():
    path = os.environ.get("SINDRI_SPLIT_CASE_FILE")
    if not path or not os.path.exists(path):
        print("  SKIP: SINDRI_SPLIT_CASE_FILE is not set")
        return
    imp = builder.import_geometry(path, "stl")
    feats = [
        {"id": "f1", "type": "import", "format": "stl", "name": "case", "geom": imp["geom"], "solid": True},
        {"id": "f2", "type": "split", "keep": "bottom", "groupSides": True, "body": "body1",
         "plane": {"origin": [0, 1.4, 0], "normal": [0, 1, 0], "xdir": [0, 0, 1]}, "offset": 0},
    ]
    builder.rebuild_cached({"parameters": {}, "features": feats})
    pp = {"id": "f3", "type": "press-pull", "distance": 1, "operation": "join", "body": "body1",
          "face": {"kind": "face", "by": "nearest", "point": [32.541, 1.4, 87.626], "body": "body1"}}
    t = time.perf_counter()
    _p, err, bodies = builder.rebuild_cached({"parameters": {}, "features": feats + [pp]})
    el = time.perf_counter() - t
    assert not err, err
    assert all(_valid(b["shape"]) for b in bodies), "the press/pull left an invalid body"
    vol = sum(b["shape"].volume for b in bodies)
    print(f"{PASS} the case file's press/pull leaves a valid body: vol {vol:.3f}, {el:.1f} s")


if __name__ == "__main__":
    test_the_fixture_paints_four_glyphs()
    test_a_press_pull_elsewhere_keeps_a_flat_text()
    test_a_sketch_join_elsewhere_keeps_a_flat_text()
    test_a_sketch_cut_elsewhere_keeps_a_flat_text()
    test_a_mirror_keeps_a_flat_text_on_both_halves()
    test_a_native_press_pull_pays_no_whole_body_check()
    test_mirrors_and_overlapping_cells_merge_as_the_whole_body_pass()
    test_a_press_pull_that_comes_back_broken_is_refused()
    test_a_press_pull_whose_boolean_comes_back_invalid_is_refused()
    test_native_edits_come_out_as_before()
    test_plane_normals_read_once_change_no_angle()
    test_the_case_file_press_pull_leaves_a_valid_body()
    print("\nall boolean tidy-up tests passed")
