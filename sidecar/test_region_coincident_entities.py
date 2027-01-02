"""Two sketch shapes that draw the SAME edge must both own it.

Run: uv run python test_region_coincident_entities.py

Field report d7659f36 (0.1.186). The reporter drew a 145x127 rectangle with a
30x30 square tucked flush into each corner, picked seventeen areas and extruded
them, then aimed a 2 mm cut at one corner. Two symptoms, one cause: "it does not
effect on all selected areas" (the four corners never came up) and "it effects on
an other area" (the cut landed on a band the reporter never picked).

A square sitting FLUSH in the corner of a rectangle shares two whole edges with
it — not crossing it, lying on it. `_subdivide_faces` attributes each split edge
piece to the sketch entity it came from, and the splitter reports the one fused
piece for BOTH tool edges. The attribution was a plain assignment, so the last
writer won and the rectangle lost the piece every time: eight of the reporter's
sixty pieces were claimed twice, and the outer rectangle lost all eight. The four
corner cells then came out labelled without it.

The frontend tracer (src/sketch/region.ts) keeps a per-SEGMENT id, so it never
lost anything — it wrote {outer, inner, corner} into the document. The name tier
in `_region_cells_by_entities` demands the cell's label CONTAIN every stored id,
so the true cell was excluded and the pick drifted onto a neighbour.

The fixture below is the smallest shape with that coincidence in it: a 40x40
outer rectangle, a 30x30 inner one, and two 10x10 squares in opposite corners,
flush with the outer. `sqA`'s left and bottom edges lie exactly on the outer
rectangle's.

Both tests here are RED before the fix (`test_the_corner_cell_names_all_three`
labels the cell {inner, sqA}; `test_the_corner_extrudes_where_it_was_picked`
builds 550 mm3 of a band the pick never touched).
"""

import math
import os

os.environ.setdefault("SINDRI_DISK_CACHE", "0")

from builder import _build_sketch, rebuild  # noqa: E402

PASS = "  ok"

# outer 40x40 and inner 30x30 are concentric; sqA and sqB sit in opposite corners
# with two edges each lying ON the outer rectangle. That coincidence is the bug.
ENTITIES = [
    {"id": "outer", "type": "rectangle", "x": 0, "y": 0, "width": 40, "height": 40},
    {"id": "inner", "type": "rectangle", "x": 0, "y": 0, "width": 30, "height": 30},
    {"id": "sqA", "type": "rectangle", "x": -15, "y": -15, "width": 10, "height": 10},
    {"id": "sqB", "type": "rectangle", "x": 15, "y": 15, "width": 10, "height": 10},
]

SKETCH = {"id": "f1", "type": "sketch", "plane": "XY", "entities": ENTITIES}

# The corner L: sqA (100 mm2) minus the 5x5 it shares with the inner rectangle.
CORNER_AREA = 75.0
# What the pick drifted onto instead. The band along the bottom edge is bounded by
# BOTH squares, so its ids are a superset of the corner's and it passed the
# "contains every named id" tier while the corner itself was excluded.
BAND_AREA = 275.0

# One region, picked inside the corner L. The point and the three ids are not
# invented: `detectRegions` on this sketch returns exactly
# {75.000, ["inner","outer","sqA"], interior (-19.50, -19.50)} for that cell, so
# this is the reference the app writes when the user clicks there.
EXTRUDE = {
    "id": "f2", "type": "extrude", "sketch": "f1", "distance": 2,
    "operation": "new", "hiddenBodies": [],
    "regions": [[-19.5, -19.5, 0]],
    "regionEntities": [["outer", "inner", "sqA"]],
    "regionHoleEntities": [[]],
}


def _cells():
    """(area, label) for every arrangement cell of the fixture sketch."""
    built = _build_sketch(SKETCH, lambda v: v)
    labels = built["cellEntities"]
    faces = built["faces"]
    assert len(labels) == len(faces), (len(labels), len(faces))
    return [(round(f.area, 6), lbl) for f, lbl in zip(faces, labels)]


def test_the_corner_cell_names_all_three():
    """The identity itself, so a later point-based accident cannot make the
    volume test below pass while the name is still wrong.

    Both corners, not just the reporter's: which of the two claimants survived the
    old plain assignment was an accident of iteration order."""
    cells = _cells()
    corners = [lbl for area, lbl in cells if area == CORNER_AREA]
    assert len(corners) == 2, f"expected two {CORNER_AREA} mm2 cells, got {cells}"
    assert sorted(sorted(lbl or ()) for lbl in corners) == [
        ["inner", "outer", "sqA"], ["inner", "outer", "sqB"]
    ], f"a corner cell lost an entity that bounds it: {[sorted(l or ()) for l in corners]}"
    print(PASS, "a cell bounded by a shared edge names every entity that draws it")


def test_the_corner_extrudes_where_it_was_picked():
    """The report, in one number: extrude the corner area and you get the corner
    area, not a band somewhere else in the sketch."""
    part, errors, bodies = rebuild({"features": [SKETCH, EXTRUDE]})
    assert not errors, errors
    assert len(bodies) == 1, bodies
    assert abs(part.volume - CORNER_AREA * 2) < 1e-6, (
        f"extruded {part.volume:.3f} mm3; the picked corner is "
        f"{CORNER_AREA * 2:.3f} and the band it used to drift onto is "
        f"{BAND_AREA * 2:.3f}")
    print(PASS, "the picked corner area extrudes as itself")


def test_a_crossing_sketch_still_resolves():
    """Control: entities that merely CROSS were never mis-attributed, and the
    set-valued label must not disturb them. A line across the inner rectangle
    splits it into two halves that carry the same ids; picking one still gets
    that half and not the whole."""
    entities = [
        {"id": "r", "type": "rectangle", "x": 0, "y": 0, "width": 20, "height": 20},
        {"id": "cut", "type": "line", "x1": -20, "y1": 0, "x2": 20, "y2": 0},
    ]
    doc = {"features": [
        {"id": "f1", "type": "sketch", "plane": "XY", "entities": entities},
        {"id": "f2", "type": "extrude", "sketch": "f1", "distance": 1,
         "operation": "new", "hiddenBodies": [],
         "regions": [[0, 5, 0]], "regionEntities": [["r", "cut"]],
         "regionHoleEntities": [[]]},
    ]}
    part, errors, _bodies = rebuild(doc)
    assert not errors, errors
    assert abs(part.volume - 200.0) < 1e-6, part.volume  # the top half, 20x10x1
    print(PASS, "a crossing entity still selects its own half")


# --- the area beside a shared edge is the one that was clicked -----------------
#
# Round 0101, sketch0. Giving a shared edge to both shapes fixed the label, and
# left it unlike the references stored in documents: the frontend's tracer
# (src/sketch/region.ts traceLoops) keeps ONE owner per edge, the shape the
# sketch lists first. Two rectangles side by side and a line across the first
# one: the part next to the shared side is stored as {a, cut} and labelled
# {a, b, cut}, so matching labels picked the part on the OTHER side of the line,
# labelled exactly {a, cut}. 1000 mm3 for a clicked 2000, and the stored point
# was then rewritten into the wrong part. With a circle across the first
# rectangle's far edge instead, both half discs are labelled {a, c} and the
# clicked plate {a, b, c}: the half disc was built.
#
# The answer is the cell the stored point is INSIDE, when every piece of that
# cell is drawn by a named curve (`_region_cells_tiered`, HELD). It is never a
# name worked out here in the tracer's place: the review of the first fix found
# that such a name misses an area a line ends inside, and depends on the order
# the sketch lists its entities in, and that trusting it built a neighbour in
# silence (`test_a_line_ending_inside_the_area_changes_nothing`).

TWO_RECTS = [
    {"id": "a", "type": "rectangle", "x": -45, "y": 10, "width": 30, "height": 20},
    {"id": "b", "type": "rectangle", "x": -20, "y": 10, "width": 20, "height": 20},
]
CUT = {"id": "cut", "type": "line", "x1": -50, "y1": 0, "x2": -50, "y2": 20}
SPLIT = TWO_RECTS + [CUT]
PLATE = [
    {"id": "a", "type": "rectangle", "x": -50, "y": 10, "width": 20, "height": 20},
    {"id": "b", "type": "rectangle", "x": -30, "y": 10, "width": 20, "height": 20},
    {"id": "c", "type": "circle", "x": -60, "y": 10, "radius": 5},
]


def _extrude(entities, ids, point, holes=None):
    """(volume, diagnostics, region point refreshes) of one area of `entities`
    extruded 5. The refreshes come from a whole reply: a refresh takes its
    note out of the reply, so a wrong area with a refresh is a SILENT one."""
    import server
    doc = {"parameters": {}, "features": [
        {"id": "f1", "type": "sketch", "plane": "XY", "entities": entities},
        {"id": "f2", "type": "extrude", "sketch": "f1", "distance": 5, "operation": "new",
         "regions": [list(point)], "regionEntities": [list(ids)],
         "regionHoleEntities": [holes or []]}]}
    diag = []
    part, errors, _bodies = rebuild(doc, diagnostics=diag)
    assert not errors, errors
    reply = server._rebuild_job(doc, 0.1)
    ups = [u for u in reply.get("selectorUpgrades") or () if u.get("kind") == "region"]
    return part.volume, [d.get("kind") for d in diag], ups


def _sketch(entities):
    built = _build_sketch({"id": "f1", "type": "sketch", "plane": "XY", "entities": entities}, lambda v: v)
    return built, [(fc, fc.bounding_box()) for fc in built["faces"]]


def test_a_shared_edge_keeps_both_owners_edge_by_edge():
    """What HELD reads: each edge of a cell with every shape that draws it."""
    built, _cells = _sketch(SPLIT)
    got = {}
    for fc, lbl, pcs in zip(built["faces"], built["cellEntities"], built["cellPieces"]):
        assert pcs is not None, "a cell of plain rectangles and a line has readable loops"
        outer, holes = pcs
        assert not holes, holes
        got[round(fc.center().X)] = (sorted(lbl), sorted(sorted(g) for g in outer))
    assert got == {
        -55: (["a", "cut"], [["a"], ["a"], ["a"], ["cut"]]),
        -40: (["a", "b", "cut"], [["a"], ["a"], ["a", "b"], ["cut"]]),
        -20: (["a", "b"], [["a", "b"], ["b"], ["b"], ["b"]]),
    }, got
    print(PASS, "a cell keeps, edge by edge, every shape that draws it")


def test_the_part_beside_a_shared_edge_extrudes_as_itself():
    vol, diag, ups = _extrude(SPLIT, ["a", "cut"], (-40, 10, 0))
    assert abs(vol - 2000) < 1e-6, (
        f"clicked the 400 mm2 part next to the shared side, built {vol:.1f} mm3 "
        "(1000 is the 200 mm2 part across the line)")
    assert not diag, diag
    # the stored point is what tells the two parts apart: it must not be moved
    assert not ups, f"the stored point was rewritten: {ups}"
    # the same ids with the point in the other part are that part
    vol, diag, ups = _extrude(SPLIT, ["a", "cut"], (-55, 10, 0))
    assert abs(vol - 1000) < 1e-6 and not diag and not ups, (vol, diag, ups)
    # and the plate: both half discs carry its ids too
    vol, diag, ups = _extrude(PLATE, ["a", "c"], (-59.61681800506774, 1, 0))
    want = (400 - math.pi * 12.5) * 5
    assert abs(vol - want) < 1e-3, f"clicked the plate ({want:.1f} mm3), built {vol:.1f}"
    assert not diag and not ups, (diag, ups)
    print(PASS, "an area beside a shared edge extrudes as the area that was clicked")


def test_the_order_of_the_entities_changes_nothing():
    """Which owner of a shared edge the tracer wrote depends on the order the
    sketch lists its shapes in. The same ids and point must mean the same area
    in any order (an agent edit or a converter may list them otherwise), and
    so must the ids the tracer writes in the other order, {a, b, cut}."""
    for ents in ([TWO_RECTS[1], TWO_RECTS[0], CUT], [CUT, TWO_RECTS[1], TWO_RECTS[0]]):
        for ids in (["a", "cut"], ["a", "b", "cut"]):
            vol, diag, ups = _extrude(ents, ids, (-40, 10, 0))
            assert abs(vol - 2000) < 1e-6, ([e["id"] for e in ents], ids, vol)
            assert not diag and not ups, (diag, ups)
    print(PASS, "the same ids and point are the same area in any entity order")


def test_a_line_ending_inside_the_area_changes_nothing():
    """The review's case. A 60 x 40 rectangle halved by C, and two lines from the
    top edge: L overshoots C and ends 5 mm inside the bottom half, M stops on
    C. The tracer names the bottom half {C, L, R}: it walks the loose end of L.
    Here that end is no piece of the half's outline, so a name worked out in the
    tracer's place was {C, R}, the top-left part was the only "exact" one, and
    it was built (600 mm2 for 1200) with the stored point rewritten into it and
    no message. Base built the right half; so must this."""
    rect = {"id": "R", "type": "rectangle", "x": 0, "y": 0, "width": 60, "height": 40}
    c = {"id": "C", "type": "line", "x1": -30, "y1": 0, "x2": 30, "y2": 0}
    spur = {"id": "L", "type": "line", "x1": 0, "y1": 20, "x2": 0, "y2": -5}
    m = {"id": "M", "type": "line", "x1": 15, "y1": 20, "x2": 15, "y2": 0}
    for ents, pt in (([rect, c, spur, m], (1.875, -5.625, 0)), ([rect, c, spur], (-22.5, -16.607, 0))):
        vol, diag, ups = _extrude(ents, ["C", "L", "R"], pt)
        assert abs(vol - 6000) < 1e-6, f"clicked the 1200 mm2 bottom half, built {vol / 5:.1f} mm2"
        assert not diag, diag
        assert not ups, f"the stored point was rewritten: {ups}"
    # the top-left part carries the very same ids: its own point is itself
    vol, diag, ups = _extrude([rect, c, spur, m], ["C", "L", "R"], (-15, 10, 0))
    assert abs(vol - 3000) < 1e-6 and not diag and not ups, (vol, diag, ups)
    print(PASS, "an area a line ends inside is still the area that was clicked")


def test_a_point_inside_beats_the_rebuilt_anchor():
    """Two rectangles that share PART of a side. The tracer stores the second as
    {a, b}; both cells are labelled {a, b}, both are exact, and the anchor
    rebuilt from those two shapes sits in the first. It was built, 1000 mm2 for
    a clicked 300, against a stored point well inside the second (fuzz seed
    2024, case 221)."""
    ents = [{"id": "a", "type": "rectangle", "x": 45, "y": 15, "width": 25, "height": 40},
            {"id": "b", "type": "rectangle", "x": 27.5, "y": 10, "width": 10, "height": 30}]
    vol, diag, ups = _extrude(ents, ["a", "b"], (27.5, 10, 0))
    assert abs(vol - 1500) < 1e-6, f"clicked the 300 mm2 rectangle, built {vol / 5:.1f} mm2"
    assert not diag and not ups, (diag, ups)
    vol, diag, ups = _extrude(ents, ["a"], (45, 15, 0))
    assert abs(vol - 5000) < 1e-6 and not diag and not ups, (vol, diag, ups)
    print(PASS, "a stored point inside a cell its ids fit is that cell, whatever the anchor says")


def test_the_point_admits_a_cell_and_the_name_alone_never_does():
    """The tiers themselves. Two rectangles side by side and nothing crossing:
    the frontend's fast path names each by itself alone, `b` as ["b"], and the
    label says {a, b} for both."""
    from build123d import Vector
    from builder import REGION_COVERED, REGION_EXACT, REGION_HELD, _region_cells_tiered
    built, cells = _sketch(TWO_RECTS)
    # with its point inside: the one cell, every side of it drawn by `b`
    got, tier = _region_cells_tiered(built, cells, ["b"], None, Vector(-20, 10, 0))
    assert tier == REGION_HELD and len(got) == 1, (tier, len(got))
    assert abs(got[0][0].center().X + 20) < 1e-6, got[0][0].center()
    # with the point elsewhere, or none: both cells carry `b`, as before round 0101
    for pt in (Vector(-45, 10, 0), Vector(-100, 10, 0), None):
        got, tier = _region_cells_tiered(built, cells, ["b"], None, pt)
        assert tier == REGION_COVERED and len(got) == 2, (pt, tier, len(got))
    # a point ON the shared side is inside neither
    got, tier = _region_cells_tiered(built, cells, ["b"], None, Vector(-30, 10, 0))
    assert tier == REGION_COVERED, tier
    # a cell the ids do not fit is not admitted by a point inside it: the
    # part beside the shared side has an edge only `cut` draws
    built, cells = _sketch(SPLIT)
    got, tier = _region_cells_tiered(built, cells, ["a", "b"], None, Vector(-40, 10, 0))
    assert tier == REGION_EXACT and len(got) == 1, (tier, len(got))
    assert abs(got[0][0].center().X + 20) < 1e-6, got[0][0].center()
    # the build: `b` by itself with a stale point in `a` is still `b`, and says so
    vol, diag, _ups = _extrude(TWO_RECTS, ["b"], (-45, 10, 0))
    assert abs(vol - 2000) < 1e-6, vol
    assert diag == ["regionRebound"], diag
    print(PASS, "a cell is admitted by its point, never by a name worked out here")


def test_an_unnamed_hole_keeps_a_cell_from_fitting():
    """A square cut in two by a line, a round hole in the left half. HELD needs
    every piece of a cell named, its holes too, so that the build and the edit
    tool keep reading a reference alike: `regionsByEntities` in region.ts
    narrows same-named areas by their holes before it asks the point. A
    reference that names no hole is the plain half, as it was before round
    0101; one that names the hole, with its point in the plain half, is that
    half: the point is inside a cell every named curve agrees with."""
    ents = [{"id": "r", "type": "rectangle", "x": 0, "y": 0, "width": 40, "height": 40},
            {"id": "l", "type": "line", "x1": 0, "y1": -20, "x2": 0, "y2": 20},
            {"id": "h", "type": "circle", "x": -10, "y": 0, "radius": 4}]
    holed, plain = (800 - math.pi * 16) * 5, 800 * 5
    vol, _d, _u = _extrude(ents, ["l", "r"], (-10, 12, 0), holes=[])  # point in the holed half
    assert abs(vol - plain) < 1e-3, (vol, plain)
    vol, diag, ups = _extrude(ents, ["l", "r"], (10, 0, 0), holes=[["h"]])  # point in the plain half
    assert abs(vol - plain) < 1e-3 and not diag and not ups, (vol, diag, ups)
    vol, diag, ups = _extrude(ents, ["l", "r"], (-10, 12, 0), holes=[["h"]])  # the holed half, as picked
    assert abs(vol - holed) < 1e-3 and not diag and not ups, (vol, diag, ups)
    print(PASS, "a cell with a hole the reference does not name is not admitted by the point")


def main():
    print("Coincident sketch entities share an edge (field report d7659f36)")
    test_the_corner_cell_names_all_three()
    test_the_corner_extrudes_where_it_was_picked()
    test_a_crossing_sketch_still_resolves()
    test_a_shared_edge_keeps_both_owners_edge_by_edge()
    test_the_part_beside_a_shared_edge_extrudes_as_itself()
    test_the_order_of_the_entities_changes_nothing()
    test_a_line_ending_inside_the_area_changes_nothing()
    test_a_point_inside_beats_the_rebuilt_anchor()
    test_the_point_admits_a_cell_and_the_name_alone_never_does()
    test_an_unnamed_hole_keeps_a_cell_from_fitting()
    print("ALL PASS")


if __name__ == "__main__":
    main()
