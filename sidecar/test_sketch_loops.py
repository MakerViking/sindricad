"""A closed wire is not always a loop.

Run: uv run python test_sketch_loops.py

Three field reports from round 0101, one cause. `Wire.combine` chains sketch
edges by their ends alone, so it hands back a CLOSED wire for things that
enclose no single area:

  - two rectangles drawn from the same corner (an L with typed sizes): one
    closed wire through that corner;
  - a spline whose tangent handle was dragged past its point: one closed edge
    that crosses itself;
  - three lines on one straight line, the last back to the first: closed,
    area 0.

`_faces_from_edges` made a Face of each and kept it. What that did:

  L       `_region_anchor_from_entities` took the face's centre as the anchor of
          "the area these entities bound". The face has area 0 and a centre of
          (0, 0, 0), so every area of the L resolved to the cell nearest the
          sketch origin: an arm clicked, the corner square built.

  spline  build123d's `Face(wire)` runs ShapeFix, which "repairs" a
          self-intersection by rewriting the EDGE, and the edge is shared with
          the arrangement that runs next. 607 mm2 clicked, a 0.7 mm2 sliver
          built, and the whole sketch extruded inside out (negative volume).
          No error either way.

  chain   the area-0 face went into the multi-face fuse with the sketch's real
          profiles: 10 s and 4.5 GB where the sketch without it takes 0.01 s.

The order of the tests below matters for one of them: `test_the_chain_is_no_face`
is the cheap check and runs first, so that a build without the fix fails there
and never reaches the fuse that eats the memory.

Every test here is RED on the build before the fix except the two marked as
guards, which pin what must NOT change.
"""

import math
import os

os.environ.setdefault("SINDRI_DISK_CACHE", "0")

from build123d import Wire  # noqa: E402

import builder  # noqa: E402
from builder import (  # noqa: E402
    _build_sketch,
    _entity_edges,
    _faces_from_edges,
    _loop_face,
    _make_val,
    _region_anchor_from_entities,
    _self_crossings,
    _self_cut_profile,
    rebuild,
)

PASS = "  ok"
VAL = _make_val({})


def line(eid, x1, y1, x2, y2):
    return {"type": "line", "id": eid, "x1": x1, "y1": y1, "x2": x2, "y2": y2}


def spline(pts, closed, tangents=None, eid="s"):
    e = {"type": "spline", "id": eid, "points": [{"x": x, "y": y} for x, y in pts]}
    if closed:
        e["closed"] = True
    else:
        e["asDrawn"] = True
    if tangents:
        e["tangents"] = tangents
    return e


def sketch(entities):
    return {"id": "f1", "type": "sketch", "plane": "XY", "entities": entities}


def build(entities, **extrude):
    doc = {"parameters": {}, "features": [
        sketch(entities),
        {"id": "f2", "type": "extrude", "sketch": "f1", "distance": 5, "operation": "new", **extrude},
    ]}
    diag = []
    _part, errors, bodies = rebuild(doc, diagnostics=diag)
    return errors, bodies, diag


def edges_of(entities):
    out = []
    for e in entities:
        out.extend(_entity_edges(e, VAL))
    return out


def true_area(edge, u0, u1, n=20000):
    """Shoelace area of the closed piece of `edge`'s curve from u0 to u1, on a
    fresh edge: an oracle that shares nothing with the arrangement."""
    from OCP.BRep import BRep_Tool

    curve = BRep_Tool.Curve_s(edge.wrapped, 0.0, 0.0)
    a, p = 0.0, curve.Value(u0)
    for i in range(1, n + 1):
        q = curve.Value(u0 + (u1 - u0) * i / n)
        a += p.X() * q.Y() - q.X() * p.Y()
        p = q
    return abs(a) / 2


# --- the L: two rectangles from one corner ------------------------------------

def l_rects(dx=0.0):
    """30x15 and 15x30 from the same corner: the corner square and two arms."""
    return [
        {"type": "rectangle", "id": "e0", "x": 15.0 + dx, "y": 7.5, "width": 30, "height": 15},
        {"type": "rectangle", "id": "e3", "x": 7.5 + dx, "y": 15.0, "width": 15, "height": 30},
    ]


def test_the_l_is_not_one_face():
    entry = _build_sketch(sketch(l_rects()), VAL)
    # all three cells carry both ids, so the ids alone cannot name one...
    assert [sorted(l) for l in entry["cellEntities"]] == [["e0", "e3"]] * 3, entry["cellEntities"]
    # ...and the two rectangles do not bound ONE face, so there is no anchor
    anchor = _region_anchor_from_entities(entry, ["e0", "e3"], [])
    assert anchor is None, anchor
    print(PASS, "two rectangles from one corner bound no single face: no anchor")


def test_each_area_of_the_l_builds_where_it_was_clicked():
    # the reported pick (an arm) and the other two, with the L on the sketch
    # origin and off it: the bogus anchor was always (0, 0, 0), so which cell
    # it chose moved with the sketch
    for dx in (0.0, 5.0, -7.5):
        for px, py in ((22.5, 7.5), (7.5, 22.5), (7.5, 7.5)):
            errors, bodies, diag = build(
                l_rects(dx), regions=[[px + dx, py, 0]],
                regionEntities=[["e0", "e3"]], regionHoleEntities=[[]])
            assert not errors, errors
            assert len(bodies) == 1, bodies
            shape = bodies[0]["shape"]
            c = shape.center()
            assert abs(shape.volume - 225.0 * 5) < 1e-6, shape.volume
            assert abs(c.X - (px + dx)) < 1e-6 and abs(c.Y - py) < 1e-6, (dx, px, py, c)
            # nothing moved, so nothing may claim the area changed shape
            assert not diag, diag
    print(PASS, "each of the L's three areas builds where it was clicked, on and off the origin")


# --- the closed chain of three in-line lines ----------------------------------

CHAIN = [line("a", -40, -5, -40, 10), line("b", -40, 10, -40, 25), line("c", -40, 25, -40, -5)]
PLATE = [
    {"type": "rectangle", "id": "r1", "x": -30, "y": 10, "width": 40, "height": 20},
    {"type": "circle", "id": "c1", "x": -10, "y": 10, "radius": 8},
]


def test_the_chain_is_no_face():
    # KEEP THIS FIRST of the chain tests: see the module docstring
    assert _faces_from_edges(edges_of(CHAIN)) == []
    # two lines out and back: a closed wire of area exactly 0 the kernel calls valid
    assert _faces_from_edges(edges_of([line("a", 0, 0, 0, 10), line("b", 0, 10, 0, 0)])) == []
    print(PASS, "lines that run back along each other are a closed wire and no face")


def test_the_chain_costs_the_sketch_nothing():
    with_chain = _build_sketch(sketch(PLATE + CHAIN), VAL)
    without = _build_sketch(sketch(PLATE), VAL)
    assert abs(with_chain["sketch"].area - without["sketch"].area) < 1e-6
    # the lines still cross the rectangle, so they still split it in two
    assert (len(with_chain["faces"]), len(without["faces"])) == (4, 3)
    errors, bodies, _diag = build(PLATE + CHAIN)
    assert not errors, errors
    errors0, bodies0, _diag0 = build(PLATE)
    assert not errors0, errors0
    assert abs(bodies[0]["shape"].volume - bodies0[0]["shape"].volume) < 1e-6
    # on its own it is honestly nothing, not a body with no volume
    errors, bodies, _diag = build(CHAIN)
    assert not bodies and "no closed profile" in errors[0]["message"], (errors, bodies)
    print(PASS, "the chain changes nothing beside real profiles, and alone it is no profile")


# --- the spline that crosses itself -------------------------------------------

# The reported sketch: a closed spline through three points, the handle at the
# first turned round to the far side of its point.
LOOPED = spline([(-10, 10), (-40, 28), (-40, -8)], True, [{"x": 30, "y": -26}, None, None])


def looped_areas():
    """(big lobe, small loop) of LOOPED, from the curve itself. The lobe runs
    between the crossing's two parameters; the loop is the rest, through the
    seam of the closed curve (period 3)."""
    edge = _entity_edges(LOOPED, VAL)[0]
    (u, v), = _self_crossings(edge)
    return true_area(edge, u, v), true_area(edge, v, u + 3.0)


def test_self_crossings_finds_what_is_there():
    cross = lambda e: _self_crossings(_entity_edges(e, VAL)[0])  # noqa: E731
    assert len(cross(LOOPED)) == 1
    # nothing to find
    assert cross(spline([(0, 0), (20, 0), (20, 20), (0, 20)], True)) == []
    assert cross(spline([(0, 0), (10, 8), (20, 0)], False)) == []
    assert _self_crossings(_entity_edges(line("l", 0, 0, 5, 5), VAL)[0]) == []
    # a figure 8, and one drawn through its own first point (the crossing is
    # then AT the seam, which is one point with two parameters)
    assert len(cross(spline([(10, 10), (20, 0), (10, -10), (-10, 10), (-20, 0), (-10, -10)], True))) == 1
    eight = cross(spline([(0, 0), (10, 10), (20, 0), (10, -10), (0, 0), (-10, 10), (-20, 0), (-10, -10)], True))
    assert len(eight) == 2 and {round(p, 6) for pair in eight for p in pair} == {0.0, 4.0, 8.0}, eight
    # three crossings, of which the kernel's own check reports none after
    # ShapeFix: this face was VALID with an area of 244 mm2 before
    assert len(cross(spline([(0, 0), (30, 0), (30, 20), (10, -10), (20, -10), (0, 20)], True))) == 3
    # a hairpin: the two legs run 0.0003 mm apart for 10 mm and cross once.
    # Bounding boxes alone never separate them; OCCT's Geom2dInt misses it.
    hairpin = cross(spline([(59.92, 40.47), (10.91, 53.61), (47.81, 44.06), (54.4, 45.77), (47.38, 21.23)], False))
    assert len(hairpin) == 3, hairpin
    assert any(abs(u - 0.775028) < 1e-5 and abs(v - 1.311961) < 1e-5 for u, v in hairpin), hairpin
    # a handle a thousandth the size still makes a loop, and it is still found
    tiny = cross(spline([(35, 40), (20, 49), (20, 31)], True, [{"x": 0.015, "y": -0.013}, None, None]))
    assert len(tiny) == 1, tiny
    # a spline drawn out and back over itself has no crossings to cut at: the
    # search says so (None) instead of returning hundreds of them, or hanging
    assert cross(spline([(0, 0), (10, 5), (20, 0), (10, 5)], True)) is None
    print(PASS, "_self_crossings: loops, figure 8s, a hairpin, a tiny loop, and a retraced curve")


def test_the_looped_spline_is_two_areas():
    big, small = looped_areas()
    assert abs(big - 609.088) < 0.01 and abs(small - 0.588) < 0.01, (big, small)
    entry = _build_sketch(sketch([LOOPED]), VAL)
    areas = sorted(c.area for c in entry["faces"])
    assert len(areas) == 2, areas
    # the kernel's default area of a spline-bounded face is good to 1e-4
    assert abs(areas[1] - big) < 5e-4 * big, (areas, big)
    assert abs(areas[0] - small) < 2e-2 * small, (areas, small)
    assert [sorted(l) for l in entry["cellEntities"]] == [["s"], ["s"]], entry["cellEntities"]
    # the whole-sketch profile is both, and it is a real one
    sk = entry["sketch"]
    assert sk.is_valid and abs(sk.area - (big + small)) < 1e-3 * big, sk.area
    print(PASS, "the looped spline is its lobe and its loop: %.2f and %.2f mm2" % (areas[1], areas[0]))


def test_the_sketch_build_leaves_the_spline_as_drawn():
    # GUARD for the mechanism: ShapeFix rewrote the shared edge, and the curve
    # then sat on the crossing point for 87% of its parameter range
    entry = _build_sketch(sketch([LOOPED]), VAL)
    edge = entry["edgesByEntity"]["s"][0]
    fresh = _entity_edges(LOOPED, VAL)[0]
    assert abs(edge.length - fresh.length) < 1e-6, (edge.length, fresh.length)
    from OCP.BRep import BRep_Tool

    curve = BRep_Tool.Curve_s(edge.wrapped, 0.0, 0.0)
    p = curve.Value(1.5)
    assert math.hypot(p.X() - (-43.75), p.Y() - 10.0) < 1e-6, (p.X(), p.Y())  # far side of the lobe
    print(PASS, "building the sketch does not rewrite the spline's own edge")


def test_the_clicked_lobe_is_the_one_that_builds():
    big, small = looped_areas()
    # Volumes are compared to 1%: the kernel's own volume of a solid with a
    # spline side reads up to 0.3% off here (3053.2 for the 3045.4 this lobe
    # is), which is its integration, not the shape. Where the solid IS says
    # which lobe it is: the curve crosses itself at x = -11.76.
    # The reference the app stores for a click on the big area (`regionModel`:
    # picked against the cut areas, see test_a_reference_from_before_the_cut):
    errors, bodies, diag = build([LOOPED], regions=[[-30, 10, 0]], regionModel=2,
                                 regionEntities=[["s"]], regionHoleEntities=[[]])
    assert not errors and not diag, (errors, diag)
    shape = bodies[0]["shape"]
    box = shape.bounding_box()
    assert shape.is_valid and abs(shape.volume - big * 5) < 1e-2 * big * 5, (shape.volume, big * 5)
    assert box.min.X < -43 and abs(box.max.X - (-11.756)) < 0.01, (box.min.X, box.max.X)
    # a document from before `regionEntities` has only the point: the same
    # lobe, and a note, because the area it showed then took the loop along
    errors, bodies, diag = build([LOOPED], regions=[[-30, 10, 0]])
    assert not errors and [d["kind"] for d in diag] == ["regionRecut"], (errors, diag)
    assert abs(bodies[0]["shape"].volume - big * 5) < 1e-2 * big * 5
    # and the whole sketch is both lobes, as solids, not one inside out
    errors, bodies, _diag = build([LOOPED])
    assert not errors, errors
    shape = bodies[0]["shape"]
    assert shape.is_valid and shape.volume > 0, shape.volume
    assert abs(shape.volume - (big + small) * 5) < 1e-2 * big * 5, shape.volume
    box = shape.bounding_box()
    assert box.min.X < -43 and box.max.X > -8.5, (box.min.X, box.max.X)
    print(PASS, "a click on the big lobe builds the big lobe (%.1f mm3)" % (big * 5))


def test_a_loop_inside_a_longer_outline():
    # an open spline with a loop in it, closed by three lines: the loop and the
    # outline around it, the loop not lost and the outline not trimmed
    ents = [
        spline([(0, 0), (20, 0), (30, 10), (20, 20), (10, 10), (22, -2), (40, 0)], False),
        line("l", 40, 0, 40, -20), line("m", 40, -20, 0, -20), line("n", 0, -20, 0, 0),
    ]
    entry = _build_sketch(sketch(ents), VAL)
    labels = sorted(sorted(l) for l in entry["cellEntities"])
    assert labels == [["l", "m", "n", "s"], ["s"]], labels
    total = sum(c.area for c in entry["faces"])
    assert entry["sketch"].is_valid and abs(entry["sketch"].area - total) < 1e-2 * total
    print(PASS, "a loop in an outline is its own area, and the outline keeps the rest")


# --- other closed wires that are no loop --------------------------------------

def test_a_bow_tie_is_its_two_triangles():
    bow = [line("a", 0, 0, 10, 10), line("b", 10, 10, 10, 0), line("c", 10, 0, 0, 10), line("d", 0, 10, 0, 0)]
    faces = _faces_from_edges(edges_of(bow))
    assert sorted(round(f.area, 6) for f in faces) == [25.0, 25.0], [f.area for f in faces]
    errors, bodies, _diag = build(bow)  # whole sketch: area 0 and invalid before
    assert not errors, errors
    shape = bodies[0]["shape"]
    assert shape.is_valid and abs(shape.volume - 250.0) < 1e-6, shape.volume
    print(PASS, "a bow tie of four lines is two triangles as a whole-sketch profile")


def test_an_l_drawn_with_lines_is_a_profile():
    ents = [line("a", 0, 0, 30, 0), line("b", 30, 0, 30, 15), line("c", 30, 15, 0, 15), line("d", 0, 15, 0, 0),
            line("e", 0, 0, 15, 0), line("f", 15, 0, 15, 30), line("g", 15, 30, 0, 30), line("h", 0, 30, 0, 0)]
    entry = _build_sketch(sketch(ents), VAL)
    assert entry["sketch"].is_valid and abs(entry["sketch"].area - 675.0) < 1e-6, entry["sketch"].area
    print(PASS, "two line-drawn rectangles from one corner: the whole L, 675 mm2")


# --- the review of round 0101 --------------------------------------------------
# Five things the first fix left, each found by a reviewer's random sketches
# (synthetic: the numbers below are a seeded generator's, nobody's drawing).

def test_many_crossings_are_all_found():
    # The crossing search had a flat cap on its work, meant for a curve lying
    # on itself, and a scribble with about 90 real crossings ran into it: the
    # edge went in uncut, the sketch showed 88 areas and every one of them
    # built the same invalid solid. A closed curve with k crossings encloses
    # k + 1 areas, which is what the arrangement has to come back with.
    import random

    rnd = random.Random(7)
    pts = [(round(rnd.uniform(-30, 30), 3), round(rnd.uniform(-30, 30), 3)) for _ in range(38)]
    ent = spline(pts, True)
    found = _self_crossings(_entity_edges(ent, VAL)[0])
    assert found is not None and len(found) > 100, found and len(found)
    entry = _build_sketch(sketch([ent]), VAL)
    cells = [c.area for c in entry["faces"]]
    assert len(cells) == len(found) + 1, (len(cells), len(found))
    assert min(cells) > 0 and all(c.is_valid for c in entry["faces"])
    whole = entry["sketch"]
    assert whole.is_valid and abs(whole.area - sum(cells)) < 1e-2 * sum(cells), (whole.area, sum(cells))
    print(PASS, "a scribble of 38 points: %d crossings, %d areas, one sound outline" % (len(found), len(cells)))


def test_a_figure_8_through_a_corner():
    # Two loops that meet at a CORNER cross nowhere and overlap nowhere, so
    # the kernel's check passes the wire, and the face was the difference of
    # the lobes: 200 and 50 mm2 gave a 150 mm2 profile and an invalid extrude.
    big = [(0, 0), (10, 10), (20, 0), (10, -10)]
    small = [(0, 0), (-5, 5), (-10, 0), (-5, -5)]
    ring = lambda pts, tag: [line("%s%d" % (tag, k), *pts[k], *pts[(k + 1) % 4]) for k in range(4)]  # noqa: E731
    opposite = ring(big, "a") + ring(small, "b")
    wire, = Wire.combine(edges_of(opposite))
    assert _loop_face(wire) is None
    errors, bodies, _diag = build(opposite)
    assert not errors, errors
    shape = bodies[0]["shape"]
    assert shape.is_valid and abs(shape.volume - 1250.0) < 1e-6, shape.volume
    # the same thing traced as ONE projected outline: its two areas carry the
    # same id, so the anchor decided, from a face that was not one loop, and
    # the small area built the big one with a false "changed shape" note
    poly = lambda b: [{"type": "projected", "id": "p", "curve": {  # noqa: E731
        "kind": "poly", "pts": [list(q) for q in big + b + [(0, 0)]]}}]
    for back in (small, small[:1] + small[:0:-1]):
        errors, bodies, diag = build(poly(back), regions=[[-5, 0, 0]],
                                     regionEntities=[["p"]], regionHoleEntities=[[]])
        assert not errors and not diag, (errors, diag)
        shape = bodies[0]["shape"]
        assert abs(shape.volume - 250.0) < 1e-6 and shape.bounding_box().max.X < 1e-6, shape.volume
    # GUARD: wound the SAME way the face was always the two lobes (250 mm2)
    # and built a sound solid. That one keeps its face, and so its solid: a
    # saved document may have picked the top of it.
    same = ring(big, "a") + ring(small[:1] + small[:0:-1], "b")
    errors, bodies, _diag = build(same)
    shape = bodies[0]["shape"]
    assert not errors and shape.is_valid and abs(shape.volume - 1250.0) < 1e-6
    assert len(shape.solids()) == 1 and len(shape.faces()) == 10, (len(shape.solids()), len(shape.faces()))
    print(PASS, "a figure 8 through a corner is its two lobes, picked and whole")


# a closed spline with one crossing and a hairpin lobe
HAIRPIN = spline([(-20.473953, 23.792234), (-13.500444, 18.937599), (-21.385662, 0.133076),
                  (25.194469, -17.5006), (-14.22794, 0.360418)], True)


def test_two_lobes_fuse_to_themselves():
    # The lobes came back right (136.1 and 66.8 mm2) and FUSING them did not:
    # -1004.6 and 66.7, `is_valid` False, so the whole sketch extruded inside
    # out and both areas picked together built 74 mm2 (see `_baked_onto`).
    for plane in ("XY", "XZ"):
        entry = _build_sketch({"id": "f1", "type": "sketch", "plane": plane, "entities": [HAIRPIN]}, VAL)
        cells = sorted(c.area for c in entry["faces"])
        assert len(cells) == 2 and abs(cells[0] - 66.76) < 0.5 and abs(cells[1] - 136.14) < 0.5, cells
        whole = entry["sketch"]
        assert whole.is_valid and min(f.area for f in whole.faces()) > 0, [f.area for f in whole.faces()]
        assert abs(whole.area - sum(cells)) < 1e-2 * sum(cells), (whole.area, cells)
        # both areas in one extrude: the two located cells are fused
        pts = [entry["plane"].from_local_coords(q) for q in ((-17.7411, 19.6758, 0), (-19.1204, 7.6348, 0))]
        doc = {"parameters": {}, "features": [
            {"id": "f1", "type": "sketch", "plane": plane, "entities": [HAIRPIN]},
            {"id": "f2", "type": "extrude", "sketch": "f1", "distance": 5, "operation": "new", "regionModel": 2,
             "regions": [[q.X, q.Y, q.Z] for q in pts], "regionEntities": [["s"], ["s"]],
             "regionHoleEntities": [[], []]}]}
        diag = []
        _part, errors, bodies = rebuild(doc, diagnostics=diag)
        assert not errors and not diag, (errors, diag)
        shape = bodies[0]["shape"]
        assert shape.is_valid and abs(shape.volume - sum(cells) * 5) < 1e-2 * sum(cells) * 5, (plane, shape.volume)
    print(PASS, "two lobes of one spline fuse to the two lobes, on XY and on XZ")


# a closed spline with two crossings over a rectangle
OVER_RECT = [
    spline([(-29.086338, -14.377881), (-15.833442, 14.63272), (26.681874, 14.769081), (-10.387716, 22.809888),
            (-10.286776, -15.649935), (24.454104, 7.841763), (11.570578, 9.914174)], True),
    {"type": "rectangle", "id": "r", "x": 6.794225, "y": 3.952364, "width": 35.725683, "height": 23.11642},
]


def test_a_lost_crossing_is_not_handed_out_as_areas():
    # The splitter cut the rectangle's side where the spline crosses it and
    # did NOT cut the spline (`_arrangement_sound`): the sketch's outline came
    # back as a cell of -1312.6 mm2, one lobe was no cell at all, and the
    # areas shown as 207.1 and 5.2 mm2 both built the 334.4 next to them.
    entry = _build_sketch(sketch(OVER_RECT), VAL)
    cells = sorted(c.area for c in entry["faces"])
    assert len(cells) == 9 and cells[0] > 1.0, cells
    assert all(c.is_valid for c in entry["faces"])
    for point, shown in (((6.7746, 18.3546), 207.09), ((20.1804, 15.0932), 5.18), ((14.9206, 14.805), 329.41)):
        errors, bodies, diag = build(OVER_RECT, regions=[[point[0], point[1], 0]], regionModel=2,
                                     regionEntities=[["r", "s"]], regionHoleEntities=[[]])
        assert not errors and not diag, (shown, errors, diag)
        shape = bodies[0]["shape"]
        assert shape.is_valid and abs(shape.volume / 5 - shown) < 0.05 * shown, (shown, shape.volume / 5)
    # The whole sketch went wrong the same way in the fuse of its loops, and
    # quietly: a valid 1433.6 mm2 profile whose extrude was an invalid solid.
    # It encloses 1428.4: every cell but the 91.8 mm2 pocket that lies between
    # the lobes and the rectangle, inside neither (`_self_cut_profile`).
    want = sum(cells) - min(cells, key=lambda a: abs(a - 91.81))
    whole = entry["sketch"]
    assert whole.is_valid and abs(whole.area - want) < 1e-2 * want, (whole.area, want)
    errors, bodies, _diag = build(OVER_RECT)
    shape = bodies[0]["shape"]
    assert not errors and shape.is_valid and abs(shape.volume / 5 - want) < 1e-2 * want, (errors, shape.volume / 5)
    print(PASS, "a spline the splitter lost a crossing on: 9 areas, each builds, whole sketch %.1f mm2" % want)


TWO_LOOPS = [
    spline([(-2.019651, -22.889828), (23.619776, -18.044998), (28.687544, 26.17526), (-28.949733, -2.461751),
            (19.193862, 28.086495), (-3.032942, -13.880566)], True),
    spline([(19.213021, 0.524661), (23.21173, 12.200222), (-16.116984, 23.862342), (-0.831561, -28.509936),
            (-29.784572, -0.498233), (-2.954382, -11.882938)], True, eid="u"),
]


def test_a_lost_crossing_with_every_face_positive():
    # The same miss with no inside-out face to show for it: two closed
    # splines that cross each other, and the areas shown as 241.1 and
    # 160.3 mm2 were ONE cell of 401.9, so a click in either built both.
    # Cut elsewhere, a second wrong answer had 14 cells, every one positive.
    # The miss itself is what is looked for now (`_uncut_crossing`).
    entry = _build_sketch(sketch(TWO_LOOPS), VAL)
    cells = sorted(c.area for c in entry["faces"])
    assert len(cells) == 15 and all(c.is_valid for c in entry["faces"]), cells
    assert not any(abs(a - 401.9) < 1.0 for a in cells), cells
    for point, shown in (((-10.8903, -15.8438), 241.12), ((-15.8891, -3.4971), 160.3),
                         ((-27.8439, -1.6411), 1.232)):
        errors, bodies, diag = build(TWO_LOOPS, regions=[[point[0], point[1], 0]], regionModel=2,
                                     regionEntities=[["s", "u"]], regionHoleEntities=[[]])
        assert not errors and not diag, (shown, errors, diag)
        shape = bodies[0]["shape"]
        assert shape.is_valid and abs(shape.volume / 5 - shown) < 0.06 * shown, (shown, shape.volume / 5)
    # the look itself, on a result that has the miss and one that does not
    from build123d import Line, Pos, Rectangle
    from OCP.BRep import BRep_Builder
    from OCP.TopoDS import TopoDS_Compound

    def lump(*shapes):
        comp, bb = TopoDS_Compound(), BRep_Builder()
        bb.MakeCompound(comp)
        for sh in shapes:
            bb.Add(comp, sh.wrapped)
        return comp

    square = (Pos(5, 5) * Rectangle(10, 10)).faces()[0]
    through = Line((5, -5), (5, 0))      # ends ON the inside of the square's bottom edge
    clear = Line((5, -5), (5, -1))
    assert builder._uncut_crossing(lump(square, through))
    assert not builder._uncut_crossing(lump(square, clear))
    assert not builder._arrangement_sound(lump(square, through))
    print(PASS, "two crossing loops: 15 areas, the fused 402 mm2 is 241 and 160 again")


LOOP_ACROSS_RECT = [
    spline([(-50, 0.482677), (18.574345, 8.057907), (-1.850483, 3.723235), (-16.440792, 27.831853),
            (50, -3.748339)], False),
    {"type": "rectangle", "id": "r", "x": 0, "y": 0, "width": 60, "height": 60},
]


def test_picked_areas_join_to_what_they_add_up_to():
    # Every area of the sketch picked at once: the rectangle, cut in three by
    # a spline with a loop in it. Fused one after another the three came to
    # 3534 mm2 of the rectangle's 3600 and the extrude was refused for a
    # tolerance of 8.5 mm; another sketch's became a solid of 1e100 mm3 with
    # no error at all. The join is checked now (`_self_cut_join`).
    picks = [((-27.7039, 4.135), ["r", "s"]), ((-0.0831, 9.8481), ["r", "s"]), ((9.3764, 5.6429), ["s"])]
    for plane in ("XY", "XZ"):
        sk = {"id": "f1", "type": "sketch", "plane": plane, "entities": LOOP_ACROSS_RECT}
        placed = _build_sketch(sk, VAL)["plane"]
        points = [placed.from_local_coords((x, y, 0)) for (x, y), _ids in picks]
        doc = {"parameters": {}, "features": [
            sk,
            {"id": "f2", "type": "extrude", "sketch": "f1", "distance": 5, "operation": "new", "regionModel": 2,
             "regions": [[q.X, q.Y, q.Z] for q in points], "regionEntities": [ids for _p, ids in picks],
             "regionHoleEntities": [[] for _p in picks]},
        ]}
        diag = []
        _part, errors, bodies = rebuild(doc, diagnostics=diag)
        assert not errors and not diag, (plane, errors, diag)
        assert len(bodies) == 1 and bodies[0]["shape"].is_valid, plane
        assert abs(bodies[0]["shape"].volume / 5 - 3600.0) < 0.5, (plane, bodies[0]["shape"].volume / 5)
    # the check itself: a join that fits is handed back as it is, one that
    # does not is made again, and areas nothing joins right are refused
    from build123d import Pos, Rectangle

    a, b, c = ((Pos(x, 0) * Rectangle(10, 10)).faces()[0] for x in (0, 10, 5))
    assert abs(builder._exact_area(a) - 100.0) < 1e-9
    good = a + b
    assert builder._self_cut_join([a, b], good) is good
    assert builder._self_cut_join([a, b, b], good) is good          # one area picked twice
    again = builder._self_cut_join([a, b], a)                        # a join that lost an area
    assert again is not a and abs(builder._exact_area(again) - 200.0) < 1e-6
    try:
        builder._self_cut_join([a, c], a + c)                        # overlapping: 150 is not 200
    except ValueError as ex:
        assert str(ex) == builder._JOIN_REFUSED, ex
    else:
        raise AssertionError("areas that do not add up were joined")
    print(PASS, "three areas picked at once are the whole 3600 mm2, on XY and on XZ")


def test_the_whole_profile_is_refused_not_guessed():
    # When neither the cells' union nor the loops' measures what the cells
    # add up to, there is no whole-sketch profile to trust. Forced here with
    # cells that overlap (nothing real is known to get this far).
    from build123d import Plane, Pos, Rectangle

    a, b = ((Pos(x, 0) * Rectangle(10, 10)).faces()[0] for x in (0, 5))
    loops = [Pos(2.5, 0) * Rectangle(20, 12)]
    got, why = _self_cut_profile([a, b], loops, Plane.XY, a)
    assert got is None and why == builder._PROFILE_REFUSED, (got, why)
    # cells that do add up are the profile
    c = (Pos(10, 0) * Rectangle(10, 10)).faces()[0]
    got, why = _self_cut_profile([a, c], loops, Plane.XY, a)
    assert why is None and abs(got.area - 200.0) < 1e-6, (got and got.area, why)
    # ... and a refused sketch says so for the whole sketch, while an area of
    # it still builds: the areas are sound, it is the outline that is not
    real = builder._self_cut_profile
    builder._self_cut_profile = lambda *_a, **_k: (None, builder._PROFILE_REFUSED)
    try:
        errors, bodies, _diag = build([HAIRPIN])
        assert [e.get("message") for e in errors] == [builder._PROFILE_REFUSED] or \
            any(builder._PROFILE_REFUSED in (e.get("message") or "") for e in errors), errors
        assert not bodies, bodies
        errors, bodies, diag = build([HAIRPIN], regions=[[-19.1204, 7.6348, 0]], regionModel=2,
                                     regionEntities=[["s"]], regionHoleEntities=[[]])
        assert not errors and not diag and bodies[0]["shape"].is_valid, (errors, diag)
    finally:
        builder._self_cut_profile = real
    print(PASS, "no outline the areas do not add up to: refused whole, each area still builds")


# an OPEN spline with a loop in it, across a 60 x 60 rectangle
LOOP_OVER_RECT = [
    spline([(-50, -3.900768), (-29.922057, -17.87789), (15.730861, 28.671942), (-29.7383, -0.55062),
            (-0.510954, 17.806314), (50, 1.365317)], False),
    {"type": "rectangle", "id": "r", "x": 0, "y": 0, "width": 60, "height": 60},
]


def test_a_reference_from_before_the_cut_says_so():
    # What a document saved before round 0101 holds for the area beside the
    # loop: shown as 545 mm2, built as 547 and a sound solid, because the
    # uncut spline took its 73 mm2 loop along. Cut at the crossing the same
    # reference builds 473, and nothing about it had changed, so it was
    # silent (`_note_region_recut`).
    old = dict(regions=[[-7.4567, 8.9257, 0]], regionEntities=[["r", "s"]], regionHoleEntities=[[]])
    errors, bodies, diag = build(LOOP_OVER_RECT, **old)
    assert not errors and bodies[0]["shape"].is_valid, errors
    assert abs(bodies[0]["shape"].volume / 5 - 472.87) < 5.0, bodies[0]["shape"].volume / 5
    assert [d["kind"] for d in diag] == ["regionRecut"] and diag[0]["reason"], diag
    assert diag[0]["feature_id"] == "f2" and diag[0]["code"] == "regionRecut", diag
    # the same area picked in this version: its own point, and it says which
    # areas it was picked against, so there is nothing to say
    new = dict(regions=[[-13.7605, 3.5358, 0]], regionEntities=[["r", "s"]], regionHoleEntities=[[]],
               regionModel=2)
    errors, bodies, diag = build(LOOP_OVER_RECT, **new)
    assert not errors and not diag, (errors, diag)
    assert abs(bodies[0]["shape"].volume / 5 - 472.87) < 5.0
    # GUARD: an old reference to an area the cut never touched is the area it
    # always was, and stays quiet, in the same sketch ...
    far = LOOP_OVER_RECT + [{"type": "circle", "id": "c", "x": 80, "y": 0, "radius": 5}]
    errors, bodies, diag = build(far, regions=[[80, 0, 0]], regionEntities=[["c"]], regionHoleEntities=[[]])
    assert not errors and not diag, (errors, diag)
    assert abs(bodies[0]["shape"].volume - math.pi * 25 * 5) < 1e-3
    # ... and in a sketch whose spline does not cross itself
    plain = [spline([(-50, -4), (-20, 10), (10, -10), (50, 1)], False), LOOP_OVER_RECT[1]]
    errors, bodies, diag = build(plain, regions=[[0, 20, 0]], regionEntities=[["r", "s"]],
                                 regionHoleEntities=[[]])
    assert not errors and not diag, (errors, diag)
    # a loft profile is a region reference too, with only its point
    lofted = {"parameters": {}, "features": [
        sketch(LOOP_OVER_RECT),
        {"id": "f3", "type": "sketch", "plane": {"origin": [0, 0, 20], "normal": [0, 0, 1], "xdir": [1, 0, 0]},
         "entities": [{"type": "circle", "id": "c", "x": -8, "y": 6, "radius": 6}]},
        {"id": "f4", "type": "loft", "operation": "new",
         "profiles": [{"sketch": "f1", "region": [-7.4567, 8.9257, 0]}, {"sketch": "f3", "region": [-8, 6, 20]}]},
    ]}
    for model, notes in ((None, ["regionRecut"]), (2, [])):
        doc = {**lofted, "features": lofted["features"][:2] + [
            {**lofted["features"][2], **({"regionModel": model} if model else {})}]}
        diag = []
        _part, errors, bodies = rebuild(doc, diagnostics=diag)
        assert not errors and bodies, errors
        assert [d["kind"] for d in diag if d.get("feature_id") == "f4"] == notes, (model, diag)
    print(PASS, "an area picked before the loop was cut off it: built as it is now, and said")


# --- what must NOT change ------------------------------------------------------

def test_plain_loops_are_untouched():
    # GUARD: a wire that IS a loop gets the face it always got
    k = 3 * (1 - math.sqrt(0.5))
    arc = lambda eid, x1, y1, x2, y2, mx, my: {  # noqa: E731
        "type": "arc", "id": eid, "x1": x1, "y1": y1, "x2": x2, "y2": y2, "mx": mx, "my": my}
    cases = {
        "square": ([line("a", 0, 0, 10, 0), line("b", 10, 0, 10, 10), line("c", 10, 10, 0, 10), line("d", 0, 10, 0, 0)], 100.0),
        "clockwise square": ([line("a", 0, 0, 0, 10), line("b", 0, 10, 10, 10), line("c", 10, 10, 10, 0), line("d", 10, 0, 0, 0)], 100.0),
        "slot": ([{"type": "slot", "id": "s", "x1": 0, "y1": 0, "x2": 20, "y2": 0, "width": 6}], 120 + math.pi * 9),
        "half disc": ([arc("a", 5, 30, 45, 30, 25, 10), line("l", 5, 30, 45, 30)], math.pi * 200),
        "rounded rectangle": ([
            line("l1", 3, 0, 17, 0), arc("a1", 17, 0, 20, 3, 20 - k, k), line("l2", 20, 3, 20, 7),
            arc("a2", 20, 7, 17, 10, 20 - k, 10 - k), line("l3", 17, 10, 3, 10), arc("a3", 3, 10, 0, 7, k, 10 - k),
            line("l4", 0, 7, 0, 3), arc("a4", 0, 3, 3, 0, k, k)], 200 - (4 - math.pi) * 9),
        "hexagon": ([{"type": "polygon", "id": "p", "x": 0, "y": 0, "radius": 5, "sides": 6, "angle": 0}], 1.5 * math.sqrt(3) * 25),
    }
    for name, (ents, area) in cases.items():
        wires = Wire.combine(edges_of(ents))
        assert len(wires) == 1, name
        face = _loop_face(wires[0])
        assert face is not None and face.is_valid and abs(face.area - area) < 1e-6 * area, (name, face and face.area, area)
    # a closed spline keeps ONE edge: its seam is not a crossing and not a cut
    entry = _build_sketch(sketch([spline([(0, 0), (20, 0), (20, 20), (0, 20)], True)]), VAL)
    assert len(entry["faces"]) == 1 and len(entry["faces"][0].edges()) == 1, entry["faces"]
    assert len(entry["sketch"].faces()) == 1 and len(entry["sketch"].edges()) == 1
    print(PASS, "plain loops: the same face as ever, and a closed spline is still one edge")


def test_a_revolve_of_picked_lobes():
    """Revolve and Sweep read picked areas through the same resolver, so a lobe
    revolves alone, two lobes join to what they add up to, and a reference from
    before the cut says so."""
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps

    def volume(shape):
        g = GProp_GProps()
        BRepGProp.VolumeProperties_s(shape.wrapped, g, 1e-7)
        return g.Mass()

    pts = [(10, 0), (30, 20), (30, 0), (10, 20), (5, 10)]
    sk = {"id": "s", "type": "sketch", "plane": "XZ", "entities": [
        {"id": "e0", "type": "spline", "closed": True, "points": [{"x": x, "y": y} for x, y in pts]}]}
    # a point in each lobe, either side of the crossing at x = 19.78, z = 10
    lobes = [[12.0, 0.0, 10.0], [28.0, 0.0, 10.0]]

    def revolved(picked, **more):
        diag = []
        out = builder.rebuild({"parameters": {}, "features": [sk, {
            "id": "r", "type": "revolve", "sketch": "s", "axis": "Z", "angle": 360,
            "regions": picked, "regionEntities": [["e0"]] * len(picked),
            "regionHoleEntities": [[]] * len(picked), **more}]}, diagnostics=diag)
        assert not out[1], out[1]
        assert len(out[2]) == 1 and out[2][0]["shape"].is_valid
        return volume(out[2][0]["shape"]), [d["kind"] for d in diag]

    (a, na), (b, nb), (both, n2) = (revolved(p, regionModel=2) for p in ([lobes[0]], [lobes[1]], lobes))
    assert abs(a - b) > 1000, (a, b)
    assert abs(a + b - both) < 1e-5 * both, (a, b, both)
    assert na == nb == n2 == [], (na, nb, n2)
    assert revolved([lobes[0]])[1] == ["regionRecut"]
    print(PASS, f"lobes revolve to {a:.1f} and {b:.1f} mm3, both to {both:.1f}")


def main():
    print("A closed wire is not always a loop (round 0101)")
    test_the_l_is_not_one_face()
    test_each_area_of_the_l_builds_where_it_was_clicked()
    test_the_chain_is_no_face()
    test_the_chain_costs_the_sketch_nothing()
    test_self_crossings_finds_what_is_there()
    test_the_looped_spline_is_two_areas()
    test_the_sketch_build_leaves_the_spline_as_drawn()
    test_the_clicked_lobe_is_the_one_that_builds()
    test_a_loop_inside_a_longer_outline()
    test_a_bow_tie_is_its_two_triangles()
    test_an_l_drawn_with_lines_is_a_profile()
    test_many_crossings_are_all_found()
    test_a_figure_8_through_a_corner()
    test_two_lobes_fuse_to_themselves()
    test_a_lost_crossing_is_not_handed_out_as_areas()
    test_a_lost_crossing_with_every_face_positive()
    test_picked_areas_join_to_what_they_add_up_to()
    test_the_whole_profile_is_refused_not_guessed()
    test_a_reference_from_before_the_cut_says_so()
    test_a_revolve_of_picked_lobes()
    test_plain_loops_are_untouched()
    print("ALL PASS")


if __name__ == "__main__":
    main()
