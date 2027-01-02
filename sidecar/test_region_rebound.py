"""Region re-binding is never silent (widen-timeline report, fix 3).

An extrude names its area twice: by the sketch ENTITIES that bound it and by an
interior POINT. When the ids resolve to a cell that does NOT contain the stored
point, the extrude now covers a different area than the one picked, and the
build used to say nothing. It now carries an amber `regionRebound` diagnostic.
Which cell is chosen is unchanged, so the oracle for that is the volume.

The same note covers a cell that is only a PIECE of the area picked (a curve
drawn across it since), and `regionOnEdge` a stored point that sits on the line
between two areas: round 0101, sketch5 and sketch1.

Run: uv run python test_region_rebound.py
"""
import math
import os
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import builder  # noqa: E402
import errors as errors_mod  # noqa: E402

PASS = "  ok"
BIG, DISC = 3600 * 5, math.pi * 100 * 5
# With the circle ACROSS the rectangle's edge: the rectangle less the half disc
# inside it, and that half disc.
CUT, HALF = (3600 - math.pi * 50) * 5, math.pi * 50 * 5


def _build(dx, with_ents=True, pt=(15, 0, 0), across=False):
    """A 60x60 rectangle `p` and an r10 circle `c` beside it, 5 mm off its
    right edge. `dx` is the dimension edit: it moves both under the stored
    point, and at -25 the point is inside the circle.

    `across` puts the circle ON the rectangle's right edge instead. The
    reference still names the rectangle only, so that is a circle drawn across
    the area after it was extruded: the cell is now a piece of the area picked.
    Until round 0101 this was the only fixture here, and that piece was taken
    in silence (`test_a_curve_drawn_across_the_area_says_so`)."""
    ents = [{"id": "p", "type": "rectangle", "width": 60, "height": 60, "x": dx, "y": 0},
            {"id": "c", "type": "circle", "radius": 10, "x": dx + (30 if across else 45), "y": 0}]
    ex = {"id": "ex", "type": "extrude", "sketch": "s1", "distance": 5,
          "operation": "new", "regions": [list(pt)]}
    if with_ents:
        ex["regionEntities"] = [["p"]]
    diag = []
    part, err, _ = builder.rebuild({"parameters": {}, "features": [
        {"id": "s1", "type": "sketch", "plane": "XY", "entities": ents}, ex]},
        diagnostics=diag)
    assert not err, err
    return part, [d for d in diag if d.get("kind") == "regionRebound"]


def test_unmoved_sketch_is_silent():
    part, d = _build(0)
    assert abs(part.volume - BIG) < 1, part.volume
    assert not d, d
    print(PASS, "an unmoved region reports nothing")


def test_moved_sketch_rebinds_and_says_so():
    part, d = _build(-25)
    # the choice is unchanged: the entity-named cell, not the point's disc
    assert abs(part.volume - BIG) < 1, f"{part.volume} (the disc is {DISC})"
    assert len(d) == 1, d
    assert d[0]["feature_id"] == "ex" and d[0]["code"] == errors_mod.REGION_REBOUND
    assert d[0]["reason"][:1].isupper() and d[0]["reason"].endswith("."), d[0]
    assert d[0]["lossy"] is False and d[0]["resolved"] == 0, d[0]
    print(PASS, "a region whose ids name a cell off its point is amber")


def test_point_only_region_is_not_a_rebound():
    part, d = _build(-25, with_ents=False)
    assert abs(part.volume - DISC) < 1, part.volume  # the control: the point is in the disc
    assert not d, d
    print(PASS, "a point-only region keeps its own diagnostics")


# --- a curve drawn across the area after it was extruded (round 0101, sketch5) --
#
# The pieces it leaves each carry the saved ids plus the new curve's, so no cell
# has the saved name any more and the anchor (or the stored point) picks one.
# Which piece was meant cannot be told from the document. It is still built, and
# it used to be built in silence whenever the stored point was inside it: a line
# across a 50 x 40 rectangle took its extrude from 10000 mm3 to 8000 with no
# error, no diagnostic, no toast.


def _rect_doc(extra=(), pt=(-35, 0, 0)):
    """A 50 x 40 rectangle `r` extruded 5 by its own name, plus `extra` curves."""
    ents = [{"id": "r", "type": "rectangle", "width": 50, "height": 40, "x": -35, "y": 0}, *extra]
    return {"parameters": {}, "features": [
        {"id": "s1", "type": "sketch", "plane": "XY", "entities": ents},
        {"id": "ex", "type": "extrude", "sketch": "s1", "distance": 5, "operation": "new",
         "regions": [list(pt)], "regionEntities": [["r"]], "regionHoleEntities": [[]]}]}


def _built(doc):
    diag = []
    part, err, _ = builder.rebuild(doc, diagnostics=diag)
    assert not err, err
    return part.volume, diag


LINE_ACROSS = {"id": "l", "type": "line", "x1": -20, "y1": -20, "x2": -20, "y2": 20}


def test_a_curve_drawn_across_the_area_says_so():
    vol, diag = _built(_rect_doc())
    assert abs(vol - 10000) < 1e-6 and not diag, (vol, diag)
    # the report: one line, 10 mm from the right end
    vol, diag = _built(_rect_doc([LINE_ACROSS]))
    assert abs(vol - 8000) < 1e-6, f"which piece is built must not change: {vol}"
    assert [d.get("code") for d in diag] == [errors_mod.REGION_REBOUND], diag
    assert diag[0]["feature_id"] == "ex" and diag[0]["at"] == [-35, 0, 0], diag
    assert diag[0]["lossy"] is False and diag[0]["resolved"] == 0, diag
    # a circle across the edge, stored point inside the piece that is built
    part, d = _build(0, across=True)
    assert abs(part.volume - CUT) < 1, part.volume
    assert len(d) == 1 and d[0]["code"] == errors_mod.REGION_REBOUND, d
    # ... and moved as well: still one note, not one for the cut and one for the point
    part, d = _build(-10, across=True)
    assert abs(part.volume - CUT) < 1, f"{part.volume} (half disc is {HALF})"
    assert len(d) == 1, d
    print(PASS, "an extrude whose area a later curve cuts across is amber, and builds as before")


def test_a_cut_area_is_never_offered_a_fresh_point():
    """A point refresh removes the note it comes with, and a fresher point would
    not name the area: the amber must stay until the area is picked again."""
    builder._REFRESH_SEEN.clear()
    for pt in ((-35, 0, 0), (-70, 0, 0)):  # inside the piece built, and outside the sketch
        r = _reply(_rect_doc([LINE_ACROSS], pt=pt))
        assert not _region_refreshes(r), r.get("selectorUpgrades")
        assert len(_notes(r)) == 1, (pt, _notes(r))
    print(PASS, "a cut area keeps its amber: no point refresh is offered for it")


def test_a_hole_drawn_in_the_area_is_silent():
    """A hole does not cut the area into pieces: its outline is still drawn by
    the named curve alone, and the hole set is the part of a reference most
    likely to change on purpose (`_region_cells_tiered`)."""
    hole = {"id": "h", "type": "circle", "radius": 5, "x": -20, "y": 10}
    vol, diag = _built(_rect_doc([hole]))
    assert abs(vol - (2000 - math.pi * 25) * 5) < 1e-3, vol
    assert not diag, diag
    print(PASS, "a hole drawn inside an extruded area follows quietly")


# The review of that fix: it only spoke when the piece built still carried every
# saved id, which a rectangle drawn as ONE shape does and the same box drawn
# with the Line tool does not (the piece left of the new line no longer touches
# the right-hand line, so no cell carries all four ids and the anchor picks).


def _lines_doc(extra=(), pt=(-35, 0, 0)):
    """The same 50 x 40 box as `_rect_doc`, drawn as four lines l0..l3."""
    c = [(-60, -20), (-10, -20), (-10, 20), (-60, 20)]
    ents = [{"id": f"l{i}", "type": "line", "x1": c[i][0], "y1": c[i][1],
             "x2": c[(i + 1) % 4][0], "y2": c[(i + 1) % 4][1]} for i in range(4)]
    return {"parameters": {}, "features": [
        {"id": "s1", "type": "sketch", "plane": "XY", "entities": [*ents, *extra]},
        {"id": "ex", "type": "extrude", "sketch": "s1", "distance": 5, "operation": "new",
         "regions": [list(pt)], "regionEntities": [["l0", "l1", "l2", "l3"]],
         "regionHoleEntities": [[]]}]}


def test_a_curve_across_an_area_of_separate_lines_says_so():
    vol, diag = _built(_lines_doc())
    assert abs(vol - 10000) < 1e-6 and not diag, (vol, diag)
    cut = {**LINE_ACROSS, "id": "c"}
    vol, diag = _built(_lines_doc([cut]))
    assert abs(vol - 8000) < 1e-6, f"which piece is built must not change: {vol}"
    assert [d.get("code") for d in diag] == [errors_mod.REGION_REBOUND], (
        f"10000 mm3 became {vol:.0f} with no message: {diag}")
    assert diag[0]["feature_id"] == "ex" and diag[0]["at"] == [-35, 0, 0], diag
    builder._REFRESH_SEEN.clear()
    r = _reply(_lines_doc([cut]))
    assert len(_notes(r)) == 1 and not _region_refreshes(r), (_notes(r), r.get("selectorUpgrades"))
    # a closed shape lying over a corner of the box: the anchor rebuilt from
    # the four lines lands "in a hole", and the stored point decides
    over = {"id": "q", "type": "rectangle", "x": -10, "y": 20, "width": 20, "height": 20}
    vol, diag = _built(_lines_doc([over]))
    assert abs(vol - 9500) < 1e-6, vol
    assert [d.get("code") for d in diag] == [errors_mod.REGION_REBOUND], diag
    # a hole is still not a cut
    vol, diag = _built(_lines_doc([{"id": "h", "type": "circle", "radius": 5, "x": -20, "y": 10}]))
    assert abs(vol - (2000 - math.pi * 25) * 5) < 1e-3 and not diag, (vol, diag)
    # lines that only close by crossing (a "#"): no anchor can be rebuilt at
    # all, and the stored point alone picked a half of the middle square
    hash_ = [{"id": "a", "type": "line", "x1": -30, "y1": -10, "x2": 30, "y2": -10},
             {"id": "b", "type": "line", "x1": -30, "y1": 10, "x2": 30, "y2": 10},
             {"id": "c", "type": "line", "x1": -10, "y1": -30, "x2": -10, "y2": 30},
             {"id": "d", "type": "line", "x1": 10, "y1": -30, "x2": 10, "y2": 30}]

    def middle(extra=()):
        return _built({"parameters": {}, "features": [
            {"id": "s1", "type": "sketch", "plane": "XY", "entities": [*hash_, *extra]},
            {"id": "ex", "type": "extrude", "sketch": "s1", "distance": 5, "operation": "new",
             "regions": [[2, 3, 0]], "regionEntities": [["a", "b", "c", "d"]],
             "regionHoleEntities": [[]]}]})

    vol, diag = middle()
    assert abs(vol - 2000) < 1e-6 and not diag, (vol, diag)
    vol, diag = middle([{"id": "x", "type": "line", "x1": 0, "y1": -10, "x2": 0, "y2": 10}])
    assert abs(vol - 1000) < 1e-6, vol
    assert [d.get("code") for d in diag] == [errors_mod.REGION_REBOUND], diag
    print(PASS, "a cut area whose pieces each lost a saved id is amber too, and builds as before")


# A rectangle and a circle that overlap: three areas, all of them {e0, e1}, and
# the stored point is what tells them apart.
OVERLAP = [{"id": "e0", "type": "rectangle", "x": 45, "y": 10, "width": 15, "height": 30},
           {"id": "e1", "type": "circle", "x": 25, "y": 30, "radius": 20}]


def _overlap(extra, pt):
    return {"parameters": {}, "features": [
        {"id": "s1", "type": "sketch", "plane": "XY", "entities": [*OVERLAP, *extra]},
        {"id": "ex", "type": "extrude", "sketch": "s1", "distance": 5, "operation": "new",
         "regions": [list(pt)], "regionEntities": [["e0", "e1"]], "regionHoleEntities": [[]]}]}


def test_a_later_shape_on_a_shared_edge_does_not_hand_the_area_to_a_neighbour():
    """The part of the circle outside the rectangle, 1211.5 mm2, then a second
    rectangle drawn with its bottom side ON the first one's top side, across
    the picked part. The two areas NOT picked keep the saved ids but for a
    co-owner on that shared side. Reading them as named (the first fix for
    sketch0 did, by a name worked out in the tracer's place) handed the extrude
    to the 45 mm2 lens, an area never picked. They are admitted only by a
    stored point inside them, so the piece that holds the point is built, as
    before round 0101, and now it is said."""
    pt = (23.84, 30.84, 0)
    vol, diag = _built(_overlap([], pt))
    assert abs(vol / 5 - 1211.53) < 0.5 and not diag, (vol / 5, diag)
    later = {"id": "e9", "type": "rectangle", "x": 45, "y": 40, "width": 35, "height": 30}
    vol, diag = _built(_overlap([later], pt))
    assert abs(vol / 5 - 860.79) < 0.5, (
        f"built {vol / 5:.2f} mm2; the piece holding the stored point is 860.79 "
        "(45.11 is the lens, which was never picked)")
    assert [d.get("code") for d in diag] == [errors_mod.REGION_REBOUND], diag
    builder._REFRESH_SEEN.clear()
    r = _reply(_overlap([later], pt))
    assert len(_notes(r)) == 1 and not _region_refreshes(r), (_notes(r), r.get("selectorUpgrades"))
    print(PASS, "a later shape on a shared edge leaves the extrude on its own piece, amber")


def test_a_guess_among_the_named_areas_says_so():
    """The 45 mm2 lens, then a small circle drawn inside it. The lens now has a
    hole the reference does not name, the two other areas still carry exactly
    the saved ids, the stored point is in neither, and the nearer of them is
    built. That choice is as old as the tie-break (which area is built is not
    changed here), and it was made without a word whenever the point was
    inside the chosen area's bounding box."""
    hole = {"id": "h", "type": "circle", "x": 40, "y": 21, "radius": 1}
    for pt in ((40, 21, 0), (40, 23, 0)):  # under the new circle, and beside it
        vol, diag = _built(_overlap([], pt))
        assert abs(vol / 5 - 45.11) < 0.1 and not diag, (vol / 5, diag)
        vol, diag = _built(_overlap([hole], pt))
        assert abs(vol / 5 - 404.89) < 0.5, vol / 5
        assert [d.get("code") for d in diag] == [errors_mod.REGION_REBOUND], (pt, diag)
        builder._REFRESH_SEEN.clear()
        r = _reply(_overlap([hole], pt))
        assert len(_notes(r)) == 1 and not _region_refreshes(r), (_notes(r), r.get("selectorUpgrades"))
    print(PASS, "an area the stored point is not in, chosen among several named ones, is amber")


# --- a stored point ON the line between two areas (round 0101, sketch1) --------
#
# A 40 x 40 square centred on the origin and a 30 x 30 one from the origin to
# (30, -30). The three areas all carry both ids, so the stored point decides, and
# the frontend stored the big L by its own reflex corner (0, 0): a point all
# three share. The smallest was built, the 20 x 20 quarter, with no word.

CORNER = [{"id": "e0", "type": "rectangle", "x": 0, "y": 0, "width": 40, "height": 40},
          {"id": "e1", "type": "rectangle", "x": 15, "y": -15, "width": 30, "height": 30}]


def _corner(pt, ids=True):
    ex = {"id": "ex", "type": "extrude", "sketch": "s1", "distance": 5, "operation": "new",
          "regions": [list(pt)]}
    if ids:
        ex.update(regionEntities=[["e0", "e1"]], regionHoleEntities=[[]])
    return _built({"parameters": {}, "features": [
        {"id": "s1", "type": "sketch", "plane": "XY", "entities": CORNER}, ex]})


def test_a_point_on_the_line_between_areas_says_so():
    for ids in (True, False):
        vol, diag = _corner((0, 0, 0), ids)
        assert abs(vol - 2000) < 1e-6, f"a saved document builds what it built: {vol}"
        assert [d.get("code") for d in diag] == [errors_mod.REGION_ON_EDGE], (ids, diag)
        assert diag[0]["feature_id"] == "ex" and diag[0]["kind"] == errors_mod.REGION_ON_EDGE, diag
        assert diag[0]["lossy"] is False and diag[0]["at"] == [0, 0, 0], diag
        # on an edge two areas share, away from any corner
        vol, diag = _corner((10, 0, 0), ids)
        assert [d.get("code") for d in diag] == [errors_mod.REGION_ON_EDGE], (ids, diag)
    # the point the frontend stores now, inside the L
    vol, diag = _corner((-18, -18, 0))
    assert abs(vol - 6000) < 1e-6 and not diag, (vol, diag)
    print(PASS, "a stored point on the line between two areas is amber; a point inside is quiet")


def test_a_point_inside_the_smaller_of_two_overlapping_faces_is_quiet():
    """Faces that lie over each other (a glyph on a plate: glyphs never enter the
    arrangement) both hold a point inside the smaller one. That is not a point
    on a line between areas, and the smallest is the right answer."""
    from build123d import Pos, Rectangle, Vector
    plate = Rectangle(40, 40).faces()[0]
    glyph = (Pos(5, 5) * Rectangle(10, 10)).faces()[0]
    cells = [(fc, fc.bounding_box()) for fc in (plate, glyph)]
    diag = []
    got = builder._region_face_at(cells, Vector(6, 6, 0), diag, "ex")
    assert got is glyph and not diag, (got is glyph, diag)
    # on the glyph's own edge it IS between the glyph and the plate around it
    got = builder._region_face_at(cells, Vector(0, 5, 0), diag, "ex")
    assert got is glyph and [d["code"] for d in diag] == [errors_mod.REGION_ON_EDGE], diag
    print(PASS, "a point inside the smaller of two overlapping faces is not on an edge")


def test_point_a_fraction_of_a_mm_outside_still_says_so():
    """The stored point is inside its cell at pick time, so ANY distance outside
    it is a different shape, not kernel drift (gate 4: 0.375 mm and 1.375 mm)."""
    for off in (0.3, 0.375, 1.0, 1.375):
        part, d = _build(0, pt=(0, 30 + off, 0))
        assert abs(part.volume - BIG) < 1, part.volume
        assert len(d) == 1 and d[0]["code"] == errors_mod.REGION_REBOUND, (off, d)
    print(PASS, "a point 0.3-1.4 mm outside the named cell is amber")


def test_point_on_the_boundary_is_silent():
    _part, d = _build(0, pt=(0, 30, 0))
    assert not d, d
    print(PASS, "a point on the cell boundary reports nothing")


# ---- chord sag: the picker traces a POLYGON, the cell is the TRUE curve --------
# Mirrors src/sketch/region.ts (CIRCLE_SEGS 64, ARC_SEGS 48, SPLINE_SEGS 16,
# slotOutline 16 per cap). Every sliver point sits at DEPTH of the polygon's
# stray from the true curve: just inside the frontend's polygon, so a tolerance
# that is short of the real stray fails, not only one that is short of half.
DEPTH = 0.95


def _toward(q, c, depth=DEPTH):
    """The point `depth` of the way from `q` (on the true curve) to `c` (on the
    picker's polygon)."""
    return (q[0] + depth * (c[0] - q[0]), q[1] + depth * (c[1] - q[1]), 0)


def _holed_build(hole, pt, hole_id="h", plate=2000):
    """A plate `p` (big enough for any hole) with `hole` cut out of it, extruded by
    the plate cell named by its entities, from a stored point `pt`."""
    ents = [{"id": "p", "type": "rectangle", "width": plate, "height": plate, "x": 0, "y": 0}, hole]
    ex = {"id": "ex", "type": "extrude", "sketch": "s1", "distance": 5,
          "operation": "new", "regions": [list(pt)],
          "regionEntities": [["p", hole_id]]}
    diag = []
    part, err, _ = builder.rebuild({"parameters": {}, "features": [
        {"id": "s1", "type": "sketch", "plane": "XY", "entities": ents}, ex]},
        diagnostics=diag)
    assert not err, err
    return part, [d for d in diag if d.get("kind") == "regionRebound"]


def _profile_build(ents, pt):
    """One closed profile made of `ents`, extruded by its entities from `pt`."""
    ex = {"id": "ex", "type": "extrude", "sketch": "s1", "distance": 5,
          "operation": "new", "regions": [list(pt)],
          "regionEntities": [[e["id"] for e in ents]]}
    diag = []
    part, err, _ = builder.rebuild({"parameters": {}, "features": [
        {"id": "s1", "type": "sketch", "plane": "XY", "entities": ents}, ex]},
        diagnostics=diag)
    assert not err, err
    return part, [d for d in diag if d.get("kind") == "regionRebound"]


def test_circle_sag_sliver_is_silent():
    """A point between a hole's 64-gon chord and the true circle, r = 1..300 mm."""
    for r in (1, 10, 50, 100, 300):
        half = math.pi / 64
        sag = r - r * math.cos(half)
        rad = r - DEPTH * sag
        pt = (rad * math.cos(half), rad * math.sin(half), 0)
        hole = {"id": "h", "type": "circle", "radius": r, "x": 0, "y": 0}
        part, d = _holed_build(hole, pt)
        assert abs(part.volume - (2000 * 2000 - math.pi * r * r) * 5) < 0.01 * part.volume, (r, part.volume)
        assert not d, (r, d)
    print(PASS, "a point in a circle hole's chord sliver is silent, r 1-300")


def test_arc_sag_sliver_is_silent():
    """The hole is a half-disc: a 48-chord arc over 180 deg plus its closing line."""
    for r in (1, 10, 100, 300):
        sweep = math.pi
        half = sweep / 48 / 2
        rad = r - DEPTH * (r - r * math.cos(half))
        pt = (rad * math.cos(half), rad * math.sin(half), 0)
        ents = [{"id": "h", "type": "arc", "x1": r, "y1": 0, "mx": 0, "my": r, "x2": -r, "y2": 0},
                {"id": "l", "type": "line", "x1": -r, "y1": 0, "x2": r, "y2": 0}]
        part, d = _holed_build_multi(ents, pt)
        assert not d, (r, d)
    print(PASS, "a point in an arc's chord sliver is silent, r 1-300")


def _holed_build_multi(hole_ents, pt):
    ents = [{"id": "p", "type": "rectangle", "width": 2000, "height": 2000, "x": 0, "y": 0}] + hole_ents
    ex = {"id": "ex", "type": "extrude", "sketch": "s1", "distance": 5,
          "operation": "new", "regions": [list(pt)],
          "regionEntities": [["p"] + [e["id"] for e in hole_ents]]}
    diag = []
    part, err, _ = builder.rebuild({"parameters": {}, "features": [
        {"id": "s1", "type": "sketch", "plane": "XY", "entities": ents}, ex]},
        diagnostics=diag)
    assert not err, err
    return part, [d for d in diag if d.get("kind") == "regionRebound"]


def _catmull_poly(pts, segs=16, closed=True):
    """src/sketch/spline.ts splinePolyline, without the closing vertex."""
    n = len(pts)
    out = []
    at = (lambda k: pts[k % n]) if closed else (lambda k: pts[min(n - 1, max(0, k))])
    for i in range(n if closed else n - 1):
        p0, p1, p2, p3 = (at(i + k) for k in (-1, 0, 1, 2))
        for s in range(segs):
            t = s / segs
            out.append(tuple(0.5 * ((2 * p1[j]) + (-p0[j] + p2[j]) * t
                                    + (2 * p0[j] - 5 * p1[j] + 4 * p2[j] - p3[j]) * t * t
                                    + (-p0[j] + 3 * p1[j] - 3 * p2[j] + p3[j]) * t ** 3) for j in (0, 1)))
    if not closed:
        out.append(pts[-1])
    return out


def test_spline_sag_sliver_is_silent():
    for scale in (1, 10, 100, 300):
        base = [(1, 0), (0.2, 0.9), (-1.1, 0.3), (-0.4, -1), (0.9, -0.8)]
        pts = [(x * scale, y * scale) for x, y in base]
        poly = _catmull_poly(pts)
        # the 16-chord polyline's true curve: densely sampled Catmull-Rom
        dense = _catmull_poly(pts, 400)
        best = None
        for q in dense:  # each true-curve point against its NEAREST chord
            near = None
            for i in range(len(poly)):
                a, b = poly[i], poly[(i + 1) % len(poly)]
                ab = (b[0] - a[0], b[1] - a[1])
                L2 = ab[0] ** 2 + ab[1] ** 2
                t = max(0.0, min(1.0, ((q[0] - a[0]) * ab[0] + (q[1] - a[1]) * ab[1]) / L2))
                c = (a[0] + ab[0] * t, a[1] + ab[1] * t)
                dev = math.dist(c, q)
                if near is None or dev < near[0]:
                    near = (dev, c, q)
            if best is None or near[0] > best[0]:
                best = near
        dev, c, q = best
        pt = _toward(q, c)
        hole = {"id": "h", "type": "spline", "closed": True, "asDrawn": True,
                "points": [{"x": x, "y": y} for x, y in pts]}
        _part, d = _holed_build(hole, pt)
        assert not d, (scale, dev, d)
        print("   spline scale", scale, "measured worst sag %.5f mm" % dev)
    print(PASS, "a point in a spline's chord sliver is silent, 1-300 mm")


def _slot_outline(x1, y1, x2, y2, w, segs=16):
    """src/sketch/region.ts slotOutline, closed."""
    r = w / 2
    dx, dy = x2 - x1, y2 - y1
    L = math.hypot(dx, dy) or 1
    dx, dy = dx / L, dy / L
    ap = math.atan2(dx, -dy)

    def P(cx, cy, a):
        return (cx + math.cos(a) * r, cy + math.sin(a) * r)

    out = [P(x1, y1, ap)]
    out += [P(x2, y2, ap - i / segs * math.pi) for i in range(1, segs + 1)]
    out += [P(x1, y1, ap + math.pi - i / segs * math.pi) for i in range(segs)]
    return out + out[:1]


def test_slot_hole_sliver_is_silent():
    """A slot hole, the commonest hole after a circle: its caps are traced with
    16 chords per 180 deg (sag 0.0048 r, more than a 48-chord arc's), and the
    traced side skips the second cap's first vertex. The worst stray of that
    polygon from the true slot, measured, at DEPTH."""
    for w in (10, 40):
        r = w / 2
        poly = _slot_outline(0, 0, 20, 0, w)
        best = None
        for a, b in zip(poly, poly[1:]):
            for k in range(200):
                c = (a[0] + (b[0] - a[0]) * k / 200, a[1] + (b[1] - a[1]) * k / 200)
                sx = max(0.0, min(20.0, c[0]))  # nearest point of the centre segment
                dist = math.hypot(c[0] - sx, c[1])
                dev = r - dist  # the polygon is inside the true slot
                if best is None or dev > best[0]:
                    q = (sx + (c[0] - sx) * r / dist, c[1] * r / dist)
                    best = (dev, c, q)
        dev, c, q = best
        hole = {"id": "h", "type": "slot", "x1": 0, "y1": 0, "x2": 20, "y2": 0, "width": w}
        part, d = _holed_build(hole, _toward(q, c), plate=200)
        area = 200 * 200 - (20 * w + math.pi * r * r)
        assert abs(part.volume - area * 5) < 1, (w, part.volume, area * 5)
        assert not d, (w, dev, d)
        # and the cap chord sliver itself, at the middle of the right cap
        half = math.pi / 32
        rad = r - DEPTH * (r - r * math.cos(half))
        a = -math.pi / 2 + math.pi / 16 * 4 + half  # the 5th chord of the right cap
        _part, d = _holed_build(hole, (20 + rad * math.cos(a), rad * math.sin(a), 0), plate=200)
        assert not d, (w, "cap", d)
        print("   slot width", w, "measured worst stray %.5f mm" % dev)
    print(PASS, "a point in a slot hole's chord sliver is silent")


def test_moved_curved_cell_still_says_so():
    """The tolerance is the sag, not a blanket: a 0.3 mm move of a r=10 hole's
    cell is still amber (sag there is 0.015 mm)."""
    _part, d = _holed_build({"id": "h", "type": "circle", "radius": 10, "x": 0, "y": 0},
                            (0, 0, 0), )
    # point at the centre of the hole: far inside the hole, not in the plate cell
    assert len(d) == 1, d
    _part, d = _holed_build({"id": "h", "type": "circle", "radius": 10, "x": 0, "y": 0},
                            (9.7, 0.0, 0))
    assert len(d) == 1, d
    print(PASS, "a point 0.3 mm inside a curved hole is still amber")


def _shallow_arc_profile(bulge):
    """A 100x100 profile of three lines and a 3-point arc top bowed by `bulge`
    (r = 2500 at 0.5 mm): a huge radius on a short, nearly straight edge."""
    return [{"id": "b", "type": "line", "x1": -50, "y1": -50, "x2": 50, "y2": -50},
            {"id": "r", "type": "line", "x1": 50, "y1": -50, "x2": 50, "y2": 50},
            {"id": "a", "type": "arc", "x1": 50, "y1": 50, "mx": 0, "my": 50 + bulge,
             "x2": -50, "y2": 50},
            {"id": "l", "type": "line", "x1": -50, "y1": 50, "x2": -50, "y2": -50}]


def test_shallow_arc_cell_still_says_so():
    """A big-radius arc must not lend its radius to the STRAIGHT edges of its
    cell: the allowance belongs to the edge the point is near, and on that arc
    the picker's 48 chords are 0.0002 mm off it."""
    for bulge in (0.5, 0.1):
        r = (50 ** 2 + bulge ** 2) / (2 * bulge)
        seg = r * r * math.asin(50 / r) - 50 * (r - bulge)  # the arc's cap area
        for pt in ((0, -50.375, 0), (0, -53, 0), (50.375, 0, 0), (0, 50 + bulge + 0.375, 0)):
            part, d = _profile_build(_shallow_arc_profile(bulge), pt)
            assert abs(part.volume - (10000 + seg) * 5) < 0.5, (bulge, pt, part.volume)
            assert len(d) == 1, (bulge, pt, d)
    print(PASS, "a point 0.375 mm off a big-arc cell's straight or arc edge is amber")


def test_smooth_projected_poly_hole():
    """A smooth projected poly (a projected body edge, decision A7) builds one
    spline through its samples, and the picker traces the chords BETWEEN those
    samples: its allowance is that sag (0.06 mm here), not 16 chords over the
    whole curve, and none of it reaches the plate's straight edge."""
    n, r = 64, 50
    pts = [[r * math.cos(i / n * 2 * math.pi), r * math.sin(i / n * 2 * math.pi)] for i in range(n)]
    pts.append(list(pts[0]))
    hole = {"id": "h", "type": "projected", "curve": {"kind": "poly", "pts": pts, "smooth": True}}
    area = 200 * 200 - math.pi * r * r
    for pt in ((0, 100.5, 0), (0, 100.375, 0)):
        part, d = _holed_build(hole, pt, plate=200)
        assert abs(part.volume - area * 5) < 0.001 * area * 5, part.volume
        assert len(d) == 1, (pt, d)
    half = math.pi / n
    rad = r - DEPTH * (r - r * math.cos(half))
    _part, d = _holed_build(hole, (rad * math.cos(half), rad * math.sin(half), 0), plate=200)
    assert not d, d
    print(PASS, "a smooth projected poly forgives its own chord sliver, not 0.4 mm off the plate")


def test_legacy_spline_forgives_its_drawn_curve():
    """A spline from before 2026-10 builds the kernel's interpolation, which is
    NOT the Catmull-Rom curve the picker traces. A point on the picker's side of
    that gap, outside the kernel's cell, is a correct pick; a point 0.375 mm off
    the profile's straight bottom is still a changed sketch."""
    from build123d import Edge, Face, Vector, Wire
    fit = [(50, 20), (20, 35), (-10, 15), (-50, 20)]
    ents = [{"id": "b", "type": "line", "x1": -50, "y1": 0, "x2": 50, "y2": 0},
            {"id": "r", "type": "line", "x1": 50, "y1": 0, "x2": 50, "y2": 20},
            {"id": "s", "type": "spline", "points": [{"x": x, "y": y} for x, y in fit]},
            {"id": "l", "type": "line", "x1": -50, "y1": 20, "x2": -50, "y2": 0}]
    kernel = Edge.make_spline([(x, y, 0) for x, y in fit])
    cell = Face(Wire.combine([kernel, Edge.make_line((-50, 20), (-50, 0)),
                              Edge.make_line((-50, 0), (50, 0)),
                              Edge.make_line((50, 0), (50, 20))])[0])
    best = None
    poly = _catmull_poly(fit, closed=False)
    for a, b in zip(poly, poly[1:]):
        for k in range(1, 8):
            c = (a[0] + (b[0] - a[0]) * k / 8, a[1] + (b[1] - a[1]) * k / 8)
            if cell.is_inside(Vector(c[0], c[1], 0)):
                continue  # on the kernel's side: a pick here is inside the cell anyway
            _p, q = Vector(c[0], c[1], 0), kernel.closest_points(Vector(c[0], c[1], 0))[0]
            dev = math.dist(c, (q.X, q.Y))
            if best is None or dev > best[0]:
                best = (dev, c, (q.X, q.Y))
    dev, c, q = best
    assert dev > 0.1, dev  # the gap is real: well over float noise
    part, d = _profile_build(ents, _toward(q, c))
    assert abs(part.volume - cell.area * 5) < 0.01, (part.volume, cell.area * 5)
    assert not d, (dev, d)
    _part, d = _profile_build(ents, (0, -0.375, 0))
    assert len(d) == 1, d
    print(PASS, "a legacy spline forgives the drawn curve's gap (%.3f mm), not a moved edge" % dev)


def _on_face_build(plate):
    """A 60x60 plate `plate` mm thick, and a 20x20 boss sketched on its top face
    and extruded 10. The boss's region was picked when the plate was 5 thick, so
    its stored point sits at z=5; the sketch follows the top face to z=`plate`."""
    feats = [
        {"id": "s1", "type": "sketch", "plane": "XY",
         "entities": [{"id": "p", "type": "rectangle", "width": 60, "height": 60, "x": 0, "y": 0}]},
        {"id": "ex1", "type": "extrude", "sketch": "s1", "distance": plate, "operation": "new",
         "regions": [[0, 0, 0]], "regionEntities": [["p"]]},
        {"id": "s2", "type": "sketch",
         "face": {"kind": "face", "by": "nearest", "point": [20, -20, 5], "body": "body1"},
         "plane": {"origin": [0, 0, 5], "normal": [0, 0, 1], "xdir": [1, 0, 0]},
         "entities": [{"id": "b", "type": "rectangle", "width": 20, "height": 20, "x": 0, "y": 0}]},
        {"id": "ex2", "type": "extrude", "sketch": "s2", "distance": 10, "operation": "join",
         "regions": [[0, 0, 5]], "regionEntities": [["b"]]},
    ]
    diag = []
    part, err, _ = builder.rebuild({"parameters": {}, "features": feats}, diagnostics=diag)
    assert not err, err
    return part, [d for d in diag if d.get("kind") == "regionRebound"]


def test_sketch_following_its_face_is_silent():
    """Thickening the plate moves the boss sketch up with the top face. The area
    did not change shape, so no amber: the stored point is measured in the
    sketch plane, not 3 mm below it."""
    part, d = _on_face_build(5)
    assert abs(part.volume - (60 * 60 * 5 + 20 * 20 * 10)) < 1, part.volume
    assert not d, d
    part, d = _on_face_build(8)
    assert abs(part.volume - (60 * 60 * 8 + 20 * 20 * 10)) < 1, part.volume
    assert abs(part.bounding_box().max.Z - 18) < 1e-6, part.bounding_box().max.Z
    assert not d, d
    print(PASS, "a sketch that follows its face up a thicker plate stays quiet")


# --- the note goes away: the stored point follows the cell the ids named ------
#
# Round 3: every widen of a sketch under an extrude left the amber on, and so did
# opening a document saved after one, because nothing ever rewrote the stored
# point. When the ids alone name one cell, the reply now offers that cell's
# interior point (selectorUpgrades, kind "region") and leaves the note out; the
# store writes it, and the next build is quiet. Entered through the server's
# rebuild job, the one the app's rebuild runs.


def _ring_doc(w, pt=(19, 0, 0), before=()):
    """A 2 mm wall: rectangle `o` (w x 40) around `i` ((w-4) x 36), both centred,
    the wall extruded 5 from a point picked on its right side. Widening `o` and
    `i` together moves that side out by (w-40)/2, off the stored point."""
    ents = [{"id": "o", "type": "rectangle", "width": w, "height": 40, "x": 0, "y": 0},
            {"id": "i", "type": "rectangle", "width": w - 4, "height": 36, "x": 0, "y": 0}]
    return {"parameters": {}, "features": list(before) + [
        {"id": "s1", "type": "sketch", "plane": "XY", "entities": ents},
        {"id": "ex", "type": "extrude", "sketch": "s1", "distance": 5, "operation": "new",
         "regions": [list(pt)], "regionEntities": [["o"]], "regionHoleEntities": [[["i"]]]}]}


def _ring_vol(w):
    return (w * 40 - (w - 4) * 36) * 5


def _reply(doc):
    import server
    reply = server._rebuild_job(doc, 0.1)
    assert "error" not in reply, reply.get("error")
    return reply


def _notes(reply):
    return [d for d in reply.get("diagnostics") or () if d.get("kind") == "regionRebound"]


def _region_refreshes(reply):
    return [u for u in reply.get("selectorUpgrades") or () if u.get("kind") == "region"]


def _apply_region(doc, ups):
    """store.regionPointRefreshEdit, in Python."""
    import copy
    d = copy.deepcopy(doc)
    for u in ups:
        f = next(x for x in d["features"] if x["id"] == u["feature"])
        if u["field"] == "regions":
            assert f["regions"][u["index"]] == u["old"], (f["regions"], u)
            f["regions"][u["index"]] = list(u["to"])
        else:
            assert f["region"] == u["old"]
            f["region"] = list(u["to"])
    return d


def _volume(doc):
    part, err, _ = builder.rebuild(doc, diagnostics=[])
    assert not err, err
    return part.volume


def test_a_widened_wall_refreshes_its_point_and_the_note_is_gone_next_build():
    builder._REFRESH_SEEN.clear()
    r0 = _reply(_ring_doc(40))
    assert not _notes(r0) and not _region_refreshes(r0), (_notes(r0), r0.get("selectorUpgrades"))
    for w in (46, 50):
        doc = _ring_doc(w)
        assert abs(_volume(doc) - _ring_vol(w)) < 1e-3, (w, _volume(doc))
        r1 = _reply(doc)
        ups = _region_refreshes(r1)
        assert len(ups) == 1, (w, r1.get("selectorUpgrades"), _notes(r1))
        u = ups[0]
        assert (u["feature"], u["field"], u["index"], u["old"]) == ("ex", "regions", 0, [19, 0, 0]), u
        x, y, _z = u["to"]
        half = w / 2
        # inside the wall: between the two rectangles, on any side
        in_wall = (half - 2 < abs(x) < half and abs(y) < 20) or (18 < abs(y) < 20 and abs(x) < half)
        assert in_wall, (w, u["to"])
        # the reply that repairs the point does not show the note for it
        assert not _notes(r1), _notes(r1)
        fixed = _apply_region(doc, ups)
        r2 = _reply(fixed)
        assert not _notes(r2) and not _region_refreshes(r2), (w, _notes(r2), r2.get("selectorUpgrades"))
        assert abs(_volume(fixed) - _ring_vol(w)) < 1e-3, (w, _volume(fixed))
    print(PASS, "a widened wall's point follows its cell; the next build has no note")


def test_a_note_the_ids_cannot_settle_keeps_its_amber():
    """Several cells carry the named ids (the anchor decides): the point still has
    a say there, so it is not rewritten and the note shows."""
    ents = [{"id": "p", "type": "rectangle", "width": 60, "height": 60, "x": -10, "y": 0},
            {"id": "c", "type": "circle", "radius": 10, "x": 20, "y": 0}]
    doc = {"parameters": {}, "features": [
        {"id": "s1", "type": "sketch", "plane": "XY", "entities": ents},
        {"id": "ex", "type": "extrude", "sketch": "s1", "distance": 5, "operation": "new",
         "regions": [[15, 0, 0]], "regionEntities": [["p"]]}]}
    r = _reply(doc)
    assert len(_notes(r)) == 1 and not _region_refreshes(r), (_notes(r), r.get("selectorUpgrades"))
    print(PASS, "a rebound the entities cannot settle stays amber, point untouched")


def test_no_region_refresh_after_a_red_feature():
    bad = {"id": "bad", "type": "fillet", "radius": 1,
           "edges": [{"kind": "edge", "by": "nearest", "point": [0, 0, 0]}]}  # no body yet: red
    r = _reply(_ring_doc(46, before=[bad]))
    assert any(e.get("feature_id") == "bad" for e in r.get("featureErrors") or []), r.get("featureErrors")
    assert len(_notes(r)) == 1 and not _region_refreshes(r), (_notes(r), r.get("selectorUpgrades"))
    print(PASS, "after a red feature the point is not rewritten and the note shows")


def test_a_reopened_document_on_a_warm_checkpoint_refreshes_its_point():
    """Saved after a widen (stale point), reopened in a new worker: the disk
    checkpoint would replay the note without resolving the region, so the
    resume is capped at the extrude and the refresh is offered."""
    from test_selector_upgrades import _disk_cache, _fresh_worker, _quiet
    doc = _ring_doc(46)
    with _disk_cache():
        _fresh_worker()
        builder.rebuild_cached(doc, diagnostics=[], upgrades=[])  # the session that saved it
        _fresh_worker()
        reply, where = _quiet(_reply, doc)
        assert where and where[1] == "disk", where
        ups = _region_refreshes(reply)
        assert len(ups) == 1 and not _notes(reply), (where, reply.get("selectorUpgrades"), _notes(reply))
        fixed = _apply_region(doc, ups)
        builder.rebuild_cached(fixed, diagnostics=[], upgrades=[])
        reply2, where2 = _quiet(_reply, fixed)
        assert not _notes(reply2) and not _region_refreshes(reply2), reply2.keys()
        assert where2 == (len(fixed["features"]), "RAM"), where2
    print(PASS, "a reopened document's stale region point is refreshed from a warm checkpoint")


def main():
    test_point_a_fraction_of_a_mm_outside_still_says_so()
    test_point_on_the_boundary_is_silent()
    test_unmoved_sketch_is_silent()
    test_moved_sketch_rebinds_and_says_so()
    test_point_only_region_is_not_a_rebound()
    test_a_curve_drawn_across_the_area_says_so()
    test_a_cut_area_is_never_offered_a_fresh_point()
    test_a_hole_drawn_in_the_area_is_silent()
    test_a_curve_across_an_area_of_separate_lines_says_so()
    test_a_later_shape_on_a_shared_edge_does_not_hand_the_area_to_a_neighbour()
    test_a_guess_among_the_named_areas_says_so()
    test_a_point_on_the_line_between_areas_says_so()
    test_a_point_inside_the_smaller_of_two_overlapping_faces_is_quiet()
    test_circle_sag_sliver_is_silent()
    test_arc_sag_sliver_is_silent()
    test_spline_sag_sliver_is_silent()
    test_slot_hole_sliver_is_silent()
    test_moved_curved_cell_still_says_so()
    test_shallow_arc_cell_still_says_so()
    test_smooth_projected_poly_hole()
    test_legacy_spline_forgives_its_drawn_curve()
    test_sketch_following_its_face_is_silent()
    test_a_widened_wall_refreshes_its_point_and_the_note_is_gone_next_build()
    test_a_note_the_ids_cannot_settle_keeps_its_amber()
    test_no_region_refresh_after_a_red_feature()
    test_a_reopened_document_on_a_warm_checkpoint_refreshes_its_point()
    print("ALL PASS")


if __name__ == "__main__":
    main()
