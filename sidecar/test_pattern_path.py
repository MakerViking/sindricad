"""Sketch patterns build the copies where the sketch shows them: Pattern on
Path, and Rect and Circular Pattern of a polygon, a slot or text.

Run: uv run python test_pattern_path.py

A sketch `patternPath` (src/types.ts) copies its sources along a chain of the
sketch's curves by true arc length. The frontend expands it in
src/sketch/pattern.ts (geometry in pathPattern.ts) for the preview; the
sidecar expands it in builder.py _expand_pattern for the build. Both read the
same fixture, src/sketch/fixtures/sketchPatternParity.json: the frontend's vitest
(sketchPatternParity.test.ts) holds expandPattern to its `expect` numbers, and
this file holds _expand_pattern to the SAME numbers, so a change to one side
that the other does not make goes red here or there.

Rect and Circular Pattern of a polygon, a slot or text used to fall through
_translate_entity to a `point` (the copies were left out of the model) or
through _rotate_entity to the rectangle branch (KeyError: the sketch failed).
test_rect_and_circular_copies_of_polygons_and_slots_build pins the fix.

Then the build itself: copies become real geometry at those places, and on a
spline path they sit on the curve the kernel built (as-drawn splines), or say
how far off it they are (an old spline, which the kernel builds as a different
curve through the same points).
"""

import json
import math
import os

os.environ.setdefault("SINDRI_DISK_CACHE", "0")

from build123d import Vector  # noqa: E402

from builder import _entity_edges, _expand_pattern, _make_val, rebuild  # noqa: E402

PASS = "  ok"
TOL = 1e-9
HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE = os.path.join(HERE, "..", "src", "sketch", "fixtures", "sketchPatternParity.json")


def _same(got, want, path):
    """every number within TOL, every other value equal (sketchPatternParity.test.ts same())"""
    if isinstance(want, bool) or want is None or isinstance(want, str):
        return None if got == want else f"{path}: {got!r} != {want!r}"
    if isinstance(want, (int, float)):
        if isinstance(got, bool) or not isinstance(got, (int, float)) or not abs(got - want) <= TOL:
            return f"{path}: {got!r} != {want!r}"
        return None
    if isinstance(want, list):
        if not isinstance(got, list) or len(got) != len(want):
            return f"{path}: length {len(got) if isinstance(got, list) else '-'} != {len(want)}"
        for i, (g, w) in enumerate(zip(got, want)):
            d = _same(g, w, f"{path}[{i}]")
            if d:
                return d
        return None
    if isinstance(want, dict):
        if not isinstance(got, dict):
            return f"{path}: not an object"
        for k in set(got) | set(want):
            d = _same(got.get(k), want.get(k), f"{path}.{k}")
            if d:
                return d
        return None
    return f"{path}: unexpected {want!r}"


def _expand(case, params):
    by_id = {e["id"]: e for e in case["entities"]}
    return _expand_pattern(case["pattern"], by_id, _make_val(params))


def test_the_sidecar_puts_every_copy_where_the_preview_does():
    with open(FIXTURE) as fh:
        fx = json.load(fh)
    assert len(fx["cases"]) > 10
    worst = 0.0
    for case in fx["cases"]:
        got = _expand(case, fx["params"])
        assert got, case["name"]
        d = _same(got, case["expect"], case["name"])
        assert d is None, d
        for g, w in zip(got, case["expect"]):
            for k, v in w.items():
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    worst = max(worst, abs(g[k] - v))
    print(PASS, f"{len(fx['cases'])} parity cases (path, and rect/circular of polygon, slot, text) "
          f"match the frontend copy for copy (worst {worst:.1e} mm)")


def _doc(entities, pattern, distance=2):
    return {"parameters": {}, "features": [
        {"id": "s", "type": "sketch", "plane": "XY", "entities": entities, "patterns": [pattern]},
        {"id": "e", "type": "extrude", "sketch": "s", "distance": distance, "operation": "new"},
    ]}


def _centres(part):
    return sorted(((s.center().X, s.center().Y) for s in part.solids()), key=lambda p: (round(p[0], 6), round(p[1], 6)))


def test_six_circles_on_a_250mm_line_build_at_0_50_to_250():
    doc = _doc(
        [{"type": "line", "id": "L", "x1": 0, "y1": 0, "x2": 250, "y2": 0, "construction": True},
         {"type": "circle", "id": "C", "x": 0, "y": 0, "radius": 3}],
        {"id": "pp", "type": "patternPath", "sources": ["C"], "path": ["L"], "count": 6})
    part, err, _ = rebuild(doc)
    assert not err, err
    got = _centres(part)
    assert len(got) == 6, got
    for (x, y), want in zip(got, (0, 50, 100, 150, 200, 250)):
        assert abs(x - want) < 1e-6 and abs(y) < 1e-6, got
    vol = sum(s.volume for s in part.solids())
    assert abs(vol - 6 * math.pi * 9 * 2) < 1e-6 * vol, vol
    print(PASS, "6 circles on a 250 mm line build at x = 0, 50, 100, 150, 200, 250")


def test_eight_round_a_circle_build_c_over_8_apart_with_no_doubled_seam():
    R = 40
    doc = _doc(
        [{"type": "circle", "id": "P", "x": 0, "y": 0, "radius": R, "construction": True},
         {"type": "circle", "id": "C", "x": R, "y": 0, "radius": 2}],
        {"id": "pp", "type": "patternPath", "sources": ["C"], "path": ["P"], "count": 8})
    part, err, _ = rebuild(doc)
    assert not err, err
    pts = [(s.center().X, s.center().Y) for s in part.solids()]
    assert len(pts) == 8, len(pts)   # a copy doubled on the source would have fused: 7 solids
    angles = sorted(math.atan2(y, x) % (2 * math.pi) for x, y in pts)
    for k, a in enumerate(angles):
        assert abs(a - k * math.pi / 4) < 1e-6, angles
    for x, y in pts:
        assert abs(math.hypot(x, y) - R) < 1e-6
    print(PASS, "8 round a circle of circumference C build C/8 apart, no copy on the seam")


def test_the_built_copies_follow_the_path_when_it_changes():
    def xs(length, count):
        doc = _doc(
            [{"type": "line", "id": "L", "x1": 0, "y1": 0, "x2": "len", "y2": 0, "construction": True},
             {"type": "circle", "id": "C", "x": 0, "y": 0, "radius": 3}],
            {"id": "pp", "type": "patternPath", "sources": ["C"], "path": ["L"], "count": count})
        doc["parameters"] = {"len": length}
        part, err, _ = rebuild(doc)
        assert not err, err
        return [round(x, 6) for x, _ in _centres(part)]
    assert xs(250, 6) == [0, 50, 100, 150, 200, 250]
    assert xs(500, 6) == [0, 100, 200, 300, 400, 500]   # the path got longer
    assert xs(250, 3) == [0, 125, 250]                  # the count changed
    print(PASS, "the built copies move with the path and re-spread with the count")


def _spline(pts, **flags):
    return {"type": "spline", "id": "SP", "points": [{"x": x, "y": y} for x, y in pts], **flags}


# the parity fixture's spline, and one with uneven spacing and a sharp turn,
# where the kernel's interpolation strays furthest from the drawn curve
SPL = [(0, 0), (30, 20), (60, -10), (100, 15), (130, 0)]
UNEVEN = [(0.0, 0.0), (4.0, 9.0), (30.0, 12.0), (33.0, -4.0), (60.0, 0.0)]


def _gap_to_built_curve(pts, flags, count=9):
    """The farthest a copy's centre sits from the path edge the kernel builds."""
    sp = _spline(pts, **flags)
    val = _make_val({})
    edge = _entity_edges(sp, val)[0]
    pat = {"id": "pp", "type": "patternPath", "sources": ["C"], "path": ["SP"], "count": count}
    copies = _expand_pattern(pat, {"SP": sp, "C": {"type": "circle", "id": "C", "x": pts[0][0], "y": pts[0][1], "radius": 1}}, val)
    assert len(copies) == count - 1
    return max(edge.distance_to(Vector(c["x"], c["y"], 0)) for c in copies)


def test_on_a_spline_the_copies_sit_on_the_built_curve():
    for pts in (SPL, UNEVEN):
        gap = _gap_to_built_curve(pts, {"asDrawn": True})
        assert gap < 1e-6, gap
    closed = _gap_to_built_curve([(0, 0), (40, -10), (70, 20), (40, 50), (-5, 35)], {"asDrawn": True, "closed": True})
    assert closed < 1e-6, closed
    # an old spline: the kernel builds make_spline, the copies follow the drawn
    # curve, and this is how far apart those are (reported, not hidden)
    old = [_gap_to_built_curve(p, {}) for p in (SPL, UNEVEN)]
    print(PASS, "copies sit ON an as-drawn spline as built (gap < 1e-6 mm, open and closed); "
          f"on an OLD spline they are {old[0]:.3f} mm / {old[1]:.3f} mm off the kernel's curve")
    return old


def test_on_a_spline_with_tangent_handles_the_copies_sit_on_the_built_curve():
    """The handles (types.ts `tangents`) bend both the drawn curve and the built
    edge; the copies have to go where they go, not where Catmull-Rom alone runs."""
    def tans(*q):
        return [None if t is None else {"x": t[0], "y": t[1]} for t in q]
    loop = [(0, 0), (40, -10), (70, 20), (40, 50), (-5, 35)]
    cases = [
        (SPL, {"asDrawn": True, "tangents": tans((10, 90), None, (-20, -80), None, None)}),
        ([(0, 0), (80, 0)], {"asDrawn": True, "tangents": tans((60, 120), None)}),
        (loop, {"asDrawn": True, "closed": True, "tangents": tans((70, -60), None, None, (-90, 10), None)}),
    ]
    for pts, flags in cases:
        gap = _gap_to_built_curve(pts, flags)
        assert gap < 1e-6, gap
        # the same copies against the curve without the handles: nowhere near,
        # so the check above can tell the two apart
        val = _make_val({})
        plain = _entity_edges(_spline(pts, **{k: v for k, v in flags.items() if k != "tangents"}), val)[0]
        circle = {"type": "circle", "id": "C", "x": pts[0][0], "y": pts[0][1], "radius": 1}
        copies = _expand_pattern({"id": "pp", "type": "patternPath", "sources": ["C"], "path": ["SP"], "count": 9},
                                 {"SP": _spline(pts, **flags), "C": circle}, val)
        assert max(plain.distance_to(Vector(c["x"], c["y"], 0)) for c in copies) > 2

    # and through the whole build
    pts, flags = cases[0]
    doc = _doc([{**_spline(pts, **flags), "construction": True}, {"type": "circle", "id": "C", "x": 0, "y": 0, "radius": 1}],
               {"id": "pp", "type": "patternPath", "sources": ["C"], "path": ["SP"], "count": 7})
    part, err, _ = rebuild(doc)
    assert not err, err
    edge = _entity_edges(_spline(pts, **flags), _make_val({}))[0]
    got = _centres(part)
    assert len(got) == 7, got
    assert max(edge.distance_to(Vector(x, y, 0)) for x, y in got) < 1e-5
    print(PASS, "on a spline with tangent handles (open, two-point, closed) the copies sit ON the built curve")


def test_a_malformed_handle_list_on_the_path_is_refused_in_words():
    """The pattern is expanded before the sketch's own check of the handles, and
    must not fail first with something nobody can read."""
    for bad in ([{"x": "a", "y": 1}] + [None] * 4, [{"x": 1, "y": 1}], [{"x": 0, "y": 0}] + [None] * 4, "no"):
        doc = _doc([_spline(SPL, asDrawn=True, tangents=bad), {"type": "circle", "id": "C", "x": 0, "y": 0, "radius": 1}],
                   {"id": "pp", "type": "patternPath", "sources": ["C"], "path": ["SP"], "count": 4})
        _, err, _ = rebuild(doc)
        assert err and "tangent" in str(err), (bad, err)
    print(PASS, "a path spline with malformed handles is refused by the sketch's own message")


def test_an_oriented_rectangle_builds_turned():
    """orient turns each copy with the path: a 6 x 3 rectangle on the side of
    an L stands upright (its long side along y)."""
    doc = _doc(
        [{"type": "line", "id": "l1", "x1": 0, "y1": 0, "x2": 60, "y2": 0, "construction": True},
         {"type": "line", "id": "l2", "x1": 60, "y1": 0, "x2": 60, "y2": 40, "construction": True},
         {"type": "rectangle", "id": "R", "x": 0, "y": 0, "width": 6, "height": 3}],
        {"id": "pp", "type": "patternPath", "sources": ["R"], "path": ["l1", "l2"], "count": 5, "orient": True})
    part, err, _ = rebuild(doc)
    assert not err, err
    solids = part.solids()
    assert len(solids) == 5, len(solids)
    up = [s for s in solids if s.center().X > 59]
    assert up, _centres(part)
    for s in up:
        bb = s.bounding_box()
        assert abs(bb.size.X - 3) < 1e-6 and abs(bb.size.Y - 6) < 1e-6, (bb.size.X, bb.size.Y)
    print(PASS, "with Follow path orientation, a rectangle on the L's side builds turned upright")


def test_rect_and_circular_copies_of_polygons_and_slots_build():
    """Every copy is in the model, where the sketch draws it, and the
    circular copies of a hexagon are turned with the pattern."""
    hexagon = {"type": "polygon", "id": "PG", "x": 0, "y": 0, "radius": 5, "sides": 6, "angle": 0}
    slot = {"type": "slot", "id": "S", "x1": -4, "y1": 0, "x2": 4, "y2": 0, "width": 3}
    hex_area = 6 * 25 * math.sqrt(3) / 4
    slot_area = 8 * 3 + math.pi * 1.5 ** 2
    for src, area in ((hexagon, hex_area), (slot, slot_area)):
        rect = {"id": "pr", "type": "patternRect", "sources": [src["id"]], "countX": 3, "countY": 2,
                "spacingX": 30, "spacingY": 25}
        part, err, _ = rebuild(_doc([src], rect))
        assert not err, (src["type"], err)
        got = _centres(part)
        want = sorted((30.0 * i, 25.0 * j) for i in range(3) for j in range(2))
        assert len(got) == 6, (src["type"], got)
        for (x, y), (wx, wy) in zip(got, want):
            assert abs(x - wx) < 1e-6 and abs(y - wy) < 1e-6, (src["type"], got)
        vol = sum(s.volume for s in part.solids())
        assert abs(vol - 6 * area * 2) < 1e-6 * vol, (src["type"], vol)
        circ = {"id": "pc", "type": "patternCircular", "sources": [src["id"]], "cx": 0, "cy": -60,
                "count": 4, "angle": 360}
        part, err, _ = rebuild(_doc([src], circ))
        assert not err, (src["type"], err)
        solids = part.solids()
        assert len(solids) == 4, (src["type"], len(solids))
        for s in solids:
            c = s.center()
            assert abs(math.hypot(c.X, c.Y + 60) - 60) < 1e-6, (src["type"], c)
        # the copy a quarter turn round sits at (60, -60), turned 90 degrees:
        # a slot along x there lies along y
        side = next(s for s in solids if s.center().X > 59)
        bb = side.bounding_box()
        if src["type"] == "slot":
            assert abs(bb.size.X - 3) < 1e-6 and abs(bb.size.Y - 11) < 1e-6, (bb.size.X, bb.size.Y)
        else:  # a hexagon point-first along x becomes point-first along y
            assert abs(bb.size.Y - 10) < 1e-6 and abs(bb.size.X - 5 * math.sqrt(3)) < 1e-6, (bb.size.X, bb.size.Y)
    print(PASS, "Rect and Circular Pattern copies of a polygon and a slot build where the sketch draws them, turned")


def main():
    print("Sketch pattern tests (Pattern on Path; polygon, slot and text copies)")
    test_rect_and_circular_copies_of_polygons_and_slots_build()
    test_the_sidecar_puts_every_copy_where_the_preview_does()
    test_six_circles_on_a_250mm_line_build_at_0_50_to_250()
    test_eight_round_a_circle_build_c_over_8_apart_with_no_doubled_seam()
    test_the_built_copies_follow_the_path_when_it_changes()
    test_on_a_spline_the_copies_sit_on_the_built_curve()
    test_on_a_spline_with_tangent_handles_the_copies_sit_on_the_built_curve()
    test_a_malformed_handle_list_on_the_path_is_refused_in_words()
    test_an_oriented_rectangle_builds_turned()
    print("ALL PASS")


if __name__ == "__main__":
    main()
