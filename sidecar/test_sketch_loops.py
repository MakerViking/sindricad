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

from builder import (  # noqa: E402
    _build_sketch,
    _entity_edges,
    _faces_from_edges,
    _loop_face,
    _make_val,
    _region_anchor_from_entities,
    _self_crossings,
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
    # The reference the app stores for a click on the big area:
    errors, bodies, diag = build([LOOPED], regions=[[-30, 10, 0]],
                                 regionEntities=[["s"]], regionHoleEntities=[[]])
    assert not errors and not diag, (errors, diag)
    shape = bodies[0]["shape"]
    box = shape.bounding_box()
    assert shape.is_valid and abs(shape.volume - big * 5) < 1e-2 * big * 5, (shape.volume, big * 5)
    assert box.min.X < -43 and abs(box.max.X - (-11.756)) < 0.01, (box.min.X, box.max.X)
    # a document from before `regionEntities` has only the point
    errors, bodies, diag = build([LOOPED], regions=[[-30, 10, 0]])
    assert not errors and not diag, (errors, diag)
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
    test_plain_loops_are_untouched()
    print("ALL PASS")


if __name__ == "__main__":
    main()
