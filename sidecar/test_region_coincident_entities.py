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


# --- a reference is read in the words the frontend wrote it in ----------------
#
# Round 0101, sketch0. Giving a shared edge to both shapes fixed the label, and
# left it speaking another language than the references stored in documents:
# the frontend's tracer (src/sketch/region.ts traceLoops) keeps ONE owner per
# edge, the shape the sketch lists first. Two rectangles side by side and a line
# across the first one: the part next to the shared side is stored as
# {a, cut} and labelled {a, b, cut}, so matching labels picked the part on the
# OTHER side of the line, labelled exactly {a, cut}. 1000 mm3 for a clicked
# 2000, and the stored point was then rewritten into the wrong part. With a
# circle across the first rectangle's far edge instead, both half discs are
# labelled {a, c} and the clicked plate {a, b, c}: the half disc was built.

TWO_RECTS = [
    {"id": "a", "type": "rectangle", "x": -45, "y": 10, "width": 30, "height": 20},
    {"id": "b", "type": "rectangle", "x": -20, "y": 10, "width": 20, "height": 20},
]
SPLIT = TWO_RECTS + [{"id": "cut", "type": "line", "x1": -50, "y1": 0, "x2": -50, "y2": 20}]
PLATE = [
    {"id": "a", "type": "rectangle", "x": -50, "y": 10, "width": 20, "height": 20},
    {"id": "b", "type": "rectangle", "x": -30, "y": 10, "width": 20, "height": 20},
    {"id": "c", "type": "circle", "x": -60, "y": 10, "radius": 5},
]


def _extrude(entities, ids, point, holes=None):
    """(volume, diagnostics, reply) of one area of `entities` extruded 5."""
    import server
    doc = {"parameters": {}, "features": [
        {"id": "f1", "type": "sketch", "plane": "XY", "entities": entities},
        {"id": "f2", "type": "extrude", "sketch": "f1", "distance": 5, "operation": "new",
         "regions": [list(point)], "regionEntities": [list(ids)],
         "regionHoleEntities": [holes or []]}]}
    diag = []
    part, errors, _bodies = rebuild(doc, diagnostics=diag)
    assert not errors, errors
    return part.volume, diag, server._rebuild_job(doc, 0.1)


def test_a_shared_edge_cell_carries_the_frontends_name():
    """The name itself. `detectRegions` on SPLIT gives the 400 mm2 part next to
    the shared side the ids ["a", "cut"] (read off the running app), and the
    rectangle `b` ["a", "b"]: the shared side goes to `a`, listed first."""
    built = _build_sketch({"id": "f1", "type": "sketch", "plane": "XY", "entities": SPLIT}, lambda v: v)
    got = {}
    for fc, lbl, nm in zip(built["faces"], built["cellEntities"], built["cellNames"]):
        assert nm is not None, "a cell of plain rectangles and a line has readable loops"
        got[round(fc.center().X)] = (sorted(lbl), sorted(nm[0]))
    assert got == {
        -55: (["a", "cut"], ["a", "cut"]),
        -40: (["a", "b", "cut"], ["a", "cut"]),
        -20: (["a", "b"], ["a", "b"]),
    }, got
    print(PASS, "a cell with a shared edge carries the frontend's name beside its label")


def test_the_part_beside_a_shared_edge_extrudes_as_itself():
    vol, diag, reply = _extrude(SPLIT, ["a", "cut"], (-40, 10, 0))
    assert abs(vol - 2000) < 1e-6, (
        f"clicked the 400 mm2 part next to the shared side, built {vol:.1f} mm3 "
        "(1000 is the 200 mm2 part across the line)")
    assert not diag, diag
    # the stored point is what tells the two parts apart: it must not be moved
    ups = [u for u in reply.get("selectorUpgrades") or () if u.get("kind") == "region"]
    assert not ups, f"the stored point was rewritten: {ups}"
    # the same ids with the point in the other part are that part
    vol, diag, _reply = _extrude(SPLIT, ["a", "cut"], (-55, 10, 0))
    assert abs(vol - 1000) < 1e-6 and not diag, (vol, diag)
    # and the plate: both half discs carry its ids too
    vol, diag, _reply = _extrude(PLATE, ["a", "c"], (-59.61681800506774, 1, 0))
    want = (400 - math.pi * 12.5) * 5
    assert abs(vol - want) < 1e-3, f"clicked the plate ({want:.1f} mm3), built {vol:.1f}"
    assert not diag, diag
    print(PASS, "an area beside a shared edge extrudes as the area that was clicked")


def test_a_shape_named_by_itself_resolves_by_name():
    """Two rectangles side by side and nothing crossing: the frontend's fast
    path names each by itself alone, `b` as ["b"], though the tracer would say
    ["a", "b"] and the label says {a, b} for both. Every side of `b` is drawn
    by `b`, so it is NAMED, alone, and a stale point changes nothing."""
    from builder import REGION_NAMED, REGION_EXACT, _region_cells_tiered
    built = _build_sketch({"id": "f1", "type": "sketch", "plane": "XY", "entities": TWO_RECTS}, lambda v: v)
    cells = [(fc, fc.bounding_box()) for fc in built["faces"]]
    got, tier = _region_cells_tiered(built, cells, ["b"])
    assert tier == REGION_NAMED and len(got) == 1, (tier, len(got))
    assert abs(got[0][0].center().X + 20) < 1e-6, got[0][0].center()
    got, tier = _region_cells_tiered(built, cells, ["a"])
    assert tier == REGION_EXACT and len(got) == 1 and abs(got[0][0].center().X + 45) < 1e-6, tier
    vol, diag, _reply = _extrude(TWO_RECTS, ["b"], (-45, 10, 0))  # the point is in `a`
    assert abs(vol - 2000) < 1e-6, vol
    assert [d.get("kind") for d in diag] == ["regionRebound"], diag
    print(PASS, "a shape the frontend names by itself alone is found by name")


def test_holes_only_break_a_tie():
    """A square cut in two by a line, a round hole in the left half: both halves
    carry the same outer ids. The half whose holes are the named ones is the
    one meant, whichever half the stored point is in."""
    ents = [{"id": "r", "type": "rectangle", "x": 0, "y": 0, "width": 40, "height": 40},
            {"id": "l", "type": "line", "x1": 0, "y1": -20, "x2": 0, "y2": 20},
            {"id": "h", "type": "circle", "x": -10, "y": 0, "radius": 4}]
    holed, plain = (800 - math.pi * 16) * 5, 800 * 5
    vol, _d, _r = _extrude(ents, ["l", "r"], (10, 0, 0), holes=[["h"]])  # point in the plain half
    assert abs(vol - holed) < 1e-3, (vol, holed)
    vol, _d, _r = _extrude(ents, ["l", "r"], (-10, 12, 0), holes=[])  # point in the holed half
    assert abs(vol - plain) < 1e-3, (vol, plain)
    print(PASS, "the named holes pick between two areas with the same outline")


def main():
    print("Coincident sketch entities share an edge (field report d7659f36)")
    test_the_corner_cell_names_all_three()
    test_the_corner_extrudes_where_it_was_picked()
    test_a_crossing_sketch_still_resolves()
    test_a_shared_edge_cell_carries_the_frontends_name()
    test_the_part_beside_a_shared_edge_extrudes_as_itself()
    test_a_shape_named_by_itself_resolves_by_name()
    test_holes_only_break_a_tie()
    print("ALL PASS")


if __name__ == "__main__":
    main()
