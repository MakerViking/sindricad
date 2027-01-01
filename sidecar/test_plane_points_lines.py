"""Plane Through 3 Points, Plane Through 2 Edges, and a Plane at Angle turned
about the line between two points (sidecar, GH #64).

Each is a datumPlane the sidecar re-derives on every rebuild from what was
clicked, like a midplane and a plane at an angle:
  throughPoints   three sketch points or body corners
  throughLines    two straight edges or sketch lines, parallel or meeting
  hinge {points}  the line from one point to another

A body corner is stored as one END of a body edge, by that edge's fingerprint.
The oracle is the resolved placement in the wire's `planes` map, to 1e-6.

Run: uv run python test_plane_points_lines.py
"""

import copy
import json
import math
import os
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import builder  # noqa: E402
from builder import _edge_end  # noqa: E402
from test_plane_angle_normal import (  # noqa: E402
    PASS, _angle, _apply_offers, _block, _body, _build, _close, _code, _cross, _dist_to_plane,
    _dot, _fp_edge, _fresh_worker, _mine, _plate, _quad, _reply, _sketch_on, _slope_normal,
    _sub, _top_left, _unit, _wedge)


# --- references ---------------------------------------------------------------

def _line_between(a, b):
    """The straight edge from a to b, either way round."""
    def pred(e):
        if e.geom_type.name != "LINE":
            return False
        p, q = list(e.position_at(0)), list(e.position_at(1))
        return (_close(p, a) and _close(q, b)) or (_close(p, b) and _close(q, a))
    return pred


def _edge(feats, a, b):
    return {"kind": "edge", "edge": _fp_edge(feats, _line_between(a, b))}


def _corner(feats, at, other):
    """The corner `at` as the app stores it: an end of the edge to `other`, the
    end read against the fingerprint's own direction (featureStarters.storedPoint)."""
    sel = _fp_edge(feats, _line_between(at, other))
    return {"kind": "vertex", "edge": sel, "end": 1 if _dot(_sub(at, sel["fp"]["mid"]), sel["fp"]["dir"]) > 0 else 0}


def _pt(entity, index=0, sketch="s1"):
    return {"kind": "sketchPoint", "sketch": sketch, "entity": entity, "pointIndex": index}


def _points(*pts, sid="s1", plane="XY"):
    return {"id": sid, "type": "sketch", "plane": plane, "entities": [
        {"id": f"p{i + 1}", "type": "point", "x": x, "y": y} for i, (x, y) in enumerate(pts)]}


def _through(field, refs, cache="XY", fid="a1", **more):
    return {"id": fid, "type": "datumPlane", "plane": copy.deepcopy(cache), field: copy.deepcopy(refs), **more}


def _one(feats, fid="a1"):
    _p, errors, _b, planes = _build(feats)
    assert errors == [], errors
    return planes[fid]


def _refused(feats, words, fid="a1", code=None):
    _p, errors, _b, planes = _build(feats + [_sketch_on(fid)])
    mine = _mine(errors, fid)
    assert len(mine) == 1 and words in mine[0]["message"], (words, errors)
    assert fid not in planes, planes
    assert _mine(errors, "s9"), ("a sketch on it must not build", errors)
    if code:
        assert _code(mine[0]) == code, mine
    return mine[0]


# --- Plane Through 3 Points ---------------------------------------------------

def test_three_corners_of_the_slope_give_the_slope_and_follow_it():
    """Three corners of the wedge's sloped top: the plane is that slope, with the
    first corner as origin and X toward the second. Lower the far side and lift
    the whole slope: it is the new slope."""
    a, b, c = [0, 0, 30], [40, 0, 10], [40, -20, 10]
    w = _wedge()
    refs = [_corner(w, a, b), _corner(w, b, a), _corner(w, c, b)]
    f = _through("throughPoints", refs)
    for rise, lift in ((10.0, 0.0), (14.0, 0.0), (10.0, 4.0)):
        pl = _one(_wedge(rise, lift=lift) + [f])
        assert _close(pl["normal"], _slope_normal(rise)), (rise, lift, pl)
        assert _close(pl["origin"], [0, 0, 30 + lift]), (rise, lift, pl)
        assert _close(pl["xdir"], _unit([40, 0, rise - 30])), (rise, lift, pl)
    print(PASS, "three corners of a slope: the slope itself, and it follows two edits")


def test_sketch_points_and_a_corner_mixed_with_an_offset():
    """Two sketch points and a corner of the box. Moving the sketch point moves
    the plane; the offset rides on top along the normal."""
    b = _block(20)
    refs = [_pt("p1"), _pt("p2"), _corner(b, [0, 40, 20], [0, 0, 20])]
    f = _through("throughPoints", refs)
    for y in (0, -5):
        pts = [[0, y, 0], [40, y, 0], [0, 40, 20]]
        feats = b + [_points((0, y), (40, y)), f]
        pl = _one(feats)
        assert max(_dist_to_plane(p, pl) for p in pts) < 1e-6, (y, pl)
        assert _close(pl["origin"], pts[0]) and _close(pl["xdir"], [1, 0, 0]), (y, pl)
        off = _one(feats[:-1] + [dict(f, offset=3)])
        assert abs(_dot(_sub(off["origin"], pl["origin"]), pl["normal"]) - 3) < 1e-6, (off, pl)
    print(PASS, "sketch points and a corner: through all three, follows, offset along the normal")


def test_points_of_curves_by_index():
    """A line's ends and an arc's centre: the numbering the app picks with."""
    sk = {"id": "s1", "type": "sketch", "plane": "XZ", "entities": [
        {"id": "ln", "type": "line", "x1": 1, "y1": 2, "x2": 9, "y2": 2},
        {"id": "ar", "type": "arc", "x1": 10, "y1": 20, "x2": 0, "y2": 30, "mx": 10 * math.sqrt(0.5), "my": 20 + 10 * math.sqrt(0.5)}]}
    pl = _one([sk, _through("throughPoints", [_pt("ln", 0), _pt("ln", 1), _pt("ar", 2)])])
    assert _close(pl["origin"], [1, 0, 2]) and _close(pl["xdir"], [1, 0, 0]), pl
    assert abs(abs(pl["normal"][1]) - 1) < 1e-9, pl
    print(PASS, "ends of a line and the centre of an arc")


def test_the_plane_keeps_its_side_when_a_point_crosses():
    """The third point moves from one side of the other two to the other: the
    plane has not moved, so it must not turn over (the order of the points now
    runs the other way round). Made facing down, it stays facing down."""
    f = _through("throughPoints", [_pt("p1"), _pt("p2"), _pt("p3")])
    down = dict(f, plane={"origin": [0, 0, 0], "normal": [0, 0, -1], "xdir": [1, 0, 0]})
    for y in (5, -5):
        sk = _points((0, 0), (10, 0), (3, y))
        assert _close(_one([sk, f])["normal"], [0, 0, 1]), y
        assert _close(_one([sk, down])["normal"], [0, 0, -1]), y
    print(PASS, "a point crossing the line of the other two does not turn the plane over")


def test_points_in_a_line_are_refused():
    f = _through("throughPoints", [_pt("p1"), _pt("p2"), _pt("p3")])
    for third in ((20, 0), (5, 1e-4), (10, 0), (0, 0)):
        _refused([_points((0, 0), (10, 0), third), f], "in one line now")
    _one([_points((0, 0), (10, 0), (5, 0.1)), f])  # the control: near, but not in line
    print(PASS, "three points in a line, or two at one place: refused, in words")


# --- a corner is the same corner after an edit --------------------------------

def test_a_corner_survives_its_edge_leaning_the_other_way():
    """The edge (0,0,10) -> (k,20,10) picked at k = +0.2, edited to k = -0.2. Its
    sign-normalised direction reverses, so "end 1" read off the edge as it is
    now is the corner at y 0 (checked here: _edge_end, the negative control). The
    plane must stay on the corner at y 20."""
    q = _quad(0.2)
    far = _corner(q, [0.2, 20, 10], [0, 0, 10])
    f = _through("throughPoints", [_pt("p1"), _pt("p2"), far])
    pts = _points((0, 0), (30, 0))
    for k in (0.2, -0.2):
        pl = _one(_quad(k) + [pts, f])
        assert _dist_to_plane([k, 20, 10], pl) < 1e-6, (k, pl)
    _p, _e, bodies, _pl = _build(_quad(-0.2))
    e = next(e for e in _body(bodies, "body1")["shape"].edges() if _top_left(-0.2)(e))
    assert abs(_edge_end(e, far["end"]).Y) < 1e-6, "the control no longer reverses: this test proves nothing"
    print(PASS, "an edge whose fingerprint direction reverses: the same corner")


def test_a_refreshed_corner_is_still_the_same_corner():
    """The same edge moved and leaned far enough that its fingerprint is
    refreshed, with the reversed direction a fresh fingerprint has. The refresh
    is offered running the saved way, so `end` still names the corner at y 20
    on the next build, and nothing more is offered."""
    def quad(k, h):
        feats = _quad(k)
        feats[1]["distance"] = h
        return feats
    _fresh_worker()
    far = _corner(_quad(0.2), [0.2, 20, 10], [0, 0, 10])
    f = _through("throughPoints", [_pt("p1"), _pt("p2"), far])
    edited = quad(-0.5, 18) + [_points((0, 0), (30, 0)), f]
    reply = _reply(edited)
    ups = [u for u in reply.get("selectorUpgrades") or () if u["kind"] == "edge"]
    assert [u["path"] for u in ups] == [["throughPoints", 2, "edge"]], reply.get("selectorUpgrades")
    assert ups[0]["field"] == "throughPoints" and ups[0]["refresh"], ups
    assert _dot(ups[0]["fp"]["dir"], far["edge"]["fp"]["dir"]) > 0.99, ups
    fixed = _apply_offers(edited, reply["selectorUpgrades"])
    again = _reply(fixed)
    assert not again.get("selectorUpgrades") and not again.get("diagnostics"), again
    for r in (reply, again):
        assert _dist_to_plane([-0.5, 20, 18], r["planes"]["a1"]) < 1e-6, r["planes"]
    print(PASS, "its refresh keeps the direction the corner is counted along")


def test_a_corner_that_cannot_be_told_from_the_other_end_says_so():
    """A plate's top edge turned 75 degrees about its far end: its two ends score
    nearly the same as the picked corner. The plane is built, says so in its own
    note, and nothing of it is refreshed. Turned 40 degrees it is sure, and
    right."""
    near = _corner(_plate(0), [0, 0, 40], [0, 20, 40])
    f = _through("throughPoints", [_pt("p1"), _pt("p2"), near])
    pts = _points((-50, -50), (-40, -50))

    def at(deg):
        r = math.radians(deg)
        return [20 * math.sin(r), 20 - 20 * math.cos(r), 40.0]
    notes = lambda r: [d for d in r.get("diagnostics") or () if d.get("code") == "planeCornerUnsure"]
    _fresh_worker()
    sure = _reply(_plate(40) + [pts, f])
    assert not notes(sure) and _dist_to_plane(at(40), sure["planes"]["a1"]) < 1e-5, sure.get("diagnostics")
    _fresh_worker()
    unsure = _reply(_plate(75) + [pts, f])
    assert len(notes(unsure)) == 1 and notes(unsure)[0]["feature_id"] == "a1", unsure.get("diagnostics")
    assert not [u for u in unsure.get("selectorUpgrades") or () if u["feature"] == "a1"], unsure["selectorUpgrades"]
    print(PASS, "a corner that could be either end: said on the plane, not refreshed")


# --- Plane Through 2 Edges ----------------------------------------------------

def test_two_parallel_edges_give_the_diagonal_and_follow():
    """The box's top front and bottom back edges, both along X: the diagonal
    plane. X runs along the first, the origin is its middle."""
    b = _block(20)
    refs = [_edge(b, [0, 0, 20], [40, 0, 20]), _edge(b, [0, 40, 0], [40, 40, 0])]
    f = _through("throughLines", refs)
    for h in (20, 35):
        pl = _one(_block(h) + [f])
        assert _close(pl["origin"], [20, 0, h]) and _close(pl["xdir"], [1, 0, 0]), (h, pl)
        assert _close(pl["normal"], _unit([0, h, 40])), (h, pl)
        assert max(_dist_to_plane(p, pl) for p in ([0, 0, h], [40, 40, 0])) < 1e-6, (h, pl)
    print(PASS, "two parallel edges: the diagonal plane, and it follows the height")


def test_two_meeting_edges_and_a_sketch_line():
    """Edges that meet at a corner give their face's plane; a sketch line and a
    body edge that would meet only if they were longer are coplanar too."""
    b = _block(20)
    pl = _one(b + [_through("throughLines", [
        _edge(b, [0, 0, 20], [40, 0, 20]), _edge(b, [0, 0, 20], [0, 40, 20])])])
    assert _close(pl["normal"], [0, 0, 1]) and _close(pl["origin"], [20, 0, 20]), pl
    sk = {"id": "s1", "type": "sketch", "plane": "XY", "entities": [
        {"id": "ln", "type": "line", "x1": 60, "y1": 0, "x2": 80, "y2": 0}]}
    pl = _one(b + [sk, _through("throughLines", [
        {"kind": "sketchLine", "sketch": "s1", "entity": "ln"}, _edge(b, [0, 0, 0], [0, 0, 20])])])
    assert _close(pl["origin"], [70, 0, 0]) and _close(pl["xdir"], [1, 0, 0]), pl
    assert abs(abs(pl["normal"][1]) - 1) < 1e-9, pl
    print(PASS, "edges that meet, and a sketch line in line with a distant edge")


def test_skew_edges_are_refused():
    """Top front edge (along X) and a vertical edge at the back: neither parallel
    nor meeting. Refused, never a plane through one and near the other. So is a
    pair that was coplanar until an edit, and a 0.01 mm miss."""
    b = _block(20)
    _refused(b + [_through("throughLines", [
        _edge(b, [0, 0, 20], [40, 0, 20]), _edge(b, [40, 40, 0], [40, 40, 20])])], "don't lie in one plane")
    lines = lambda y: [
        {"id": "s1", "type": "sketch", "plane": "XY", "entities": [
            {"id": "u", "type": "line", "x1": 0, "y1": y, "x2": 10, "y2": y}]},
        {"id": "s2", "type": "sketch", "plane": "XZ", "entities": [
            {"id": "v", "type": "line", "x1": 5, "y1": 5, "x2": 5, "y2": 15}]},
        _through("throughLines", [{"kind": "sketchLine", "sketch": "s1", "entity": "u"},
                                  {"kind": "sketchLine", "sketch": "s2", "entity": "v"}])]
    assert abs(abs(_one(lines(0))["normal"][1]) - 1) < 1e-9
    _refused(lines(3), "don't lie in one plane")
    _refused(lines(0.01), "don't lie in one plane")
    print(PASS, "skew edges: refused, in words, also after an edit and at 0.01 mm")


def test_the_same_line_twice_is_refused_and_a_crossing_line_keeps_the_side():
    sk = lambda y: {"id": "s1", "type": "sketch", "plane": "XY", "entities": [
        {"id": "u", "type": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 0},
        {"id": "v", "type": "line", "x1": 20, "y1": y, "x2": 30, "y2": y}]}
    f = _through("throughLines", [{"kind": "sketchLine", "sketch": "s1", "entity": e} for e in "uv"])
    _refused([sk(0), f], "on the same line now")
    for y in (4, -4):
        assert _close(_one([sk(y), f])["normal"], [0, 0, 1]), y
    print(PASS, "one line twice: refused; a line crossing the other: same side")


def test_an_edge_that_is_no_longer_straight_is_refused():
    arc = {"id": "s1", "type": "sketch", "plane": "XY", "entities": [
        {"id": "u", "type": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 0},
        {"id": "v", "type": "arc", "x1": 20, "y1": 5, "x2": 30, "y2": 5, "mx": 25, "my": 8}]}
    _refused([arc, _through("throughLines", [{"kind": "sketchLine", "sketch": "s1", "entity": e} for e in "uv"])],
             "isn't a straight line")
    print(PASS, "a curve where a line was: refused")


# --- Plane at Angle about two points ------------------------------------------

def test_a_hinge_from_two_points_is_the_line_between_them():
    """Two corners of the top front edge give exactly the plane the edge itself
    gives, at 30 degrees from the top, and follow the box. A diagonal of the top
    face, which no edge names, works the same."""
    b = _block(20)
    top = lambda h: {"plane": {"origin": [0, 0, h], "normal": [0, 0, 1], "xdir": [1, 0, 0]}}
    p, q = [0, 0, 20], [40, 0, 20]
    pts = {"kind": "points", "points": [_corner(b, p, q), _corner(b, q, p)]}
    edge = _edge(b, p, q)
    for h in (20, 35):
        one = _one(_block(h) + [_angle("a1", pts, top(h), angle=30)])
        two = _one(_block(h) + [_angle("a1", edge, top(h), angle=30)])
        for k in ("origin", "normal", "xdir"):
            assert _close(one[k], two[k]), (h, k, one, two)
    diag = {"kind": "points", "points": [_corner(b, p, q), _corner(b, [40, 40, 20], q)]}
    pl = _one(b + [_angle("a1", diag, top(20), angle=90)])
    d = _unit([1, 1, 0])
    assert _close(pl["xdir"], d) and _close(pl["normal"], _cross(d, [0, 0, 1])) and _close(pl["origin"], [20, 20, 20]), pl
    print(PASS, "a hinge from two points: the edge's own plane, and a face's diagonal")


def test_a_bad_two_point_hinge_is_refused():
    f = _angle("a1", {"kind": "points", "points": [_pt("p1"), _pt("p2")]}, {"plane": "XY"})
    _refused([_points((1, 1), (1, 1)), f], "at the same place now")
    _refused([_points((0, 0), (0, 9), plane="XZ"), f], "no longer lies along")
    print(PASS, "two points at one place, or a line through the reference: refused")


# --- references that are gone, resume, round trip -----------------------------

def test_unresolvable_references_are_coded_errors():
    pts = _points((0, 0), (10, 0), (0, 10))
    three = lambda *r: _through("throughPoints", list(r))
    good = [_pt("p1"), _pt("p2")]
    corner = _corner(_block(20), [0, 0, 20], [40, 0, 20])
    line = {"kind": "sketchLine", "sketch": "s1", "entity": "gone"}
    gone = "referenceNotFound"
    for feats, words, code in [
        ([three(*good, _pt("p3"))], "is gone", gone),
        ([pts, three(*good, _pt("nope"))], "was deleted from its sketch", gone),
        ([pts, three(*good, _pt("p3", 7))], "was deleted from its sketch", gone),
        ([pts, three(*good, corner)], "", None),
        ([pts, three(*good)], "exactly three points", "badRequest"),
        ([pts, three(*good, {"kind": "moon"})], "can read", "badRequest"),
        ([pts, three(*good, dict(corner, end=5))], "can read", "badRequest"),
        ([pts, _through("throughLines", [line, line])], "was deleted from its sketch", gone),
        ([pts, _through("throughLines", [line])], "exactly two edges", "badRequest"),
        ([pts, _angle("a1", {"kind": "points", "points": [_pt("p1"), _pt("nope")]}, {"plane": "XY"})],
         "was deleted from its sketch", gone),
    ]:
        _refused(feats, words, code=code)
    pts["entities"] += [{"id": i, "type": "line", "x1": 0, "y1": y, "x2": 10, "y2": y} for i, y in (("u", 20), ("v", 30))]
    for f in (three(*good, _pt("p3")),
              _through("throughLines", [{"kind": "sketchLine", "sketch": "s1", "entity": e} for e in "uv"])):
        _one([pts, f])
        del f["plane"]  # only a document the app did not write
        _refused([pts, f], "has no saved plane", code="badRequest")
    _p, errors, _b, _pl = _build([three(*good, _pt("p3")), pts])
    assert "comes after it" in _mine(errors, "a1")[0]["message"], errors
    print(PASS, "13 unresolvable references: an error on the plane, coded, no plane")


def test_every_edge_pick_is_refreshed_and_then_the_document_is_quiet():
    """The box goes from 20 to 35 tall under one plane of each kind. Every edge
    that moved is offered a refresh at its place in the list, and so is each cache
    that was read; no lossy note is left. Applied, the next build offers nothing and
    the planes stand where they stood. Unchanged, the document offers nothing."""
    b = _block(20)
    p, q, r = [0, 0, 20], [40, 0, 20], [40, 40, 20]
    planes = [
        _through("throughPoints", [_corner(b, p, q), _corner(b, q, p), _corner(b, r, q)], fid="a1"),
        _through("throughLines", [_edge(b, p, q), _edge(b, [0, 40, 0], [40, 40, 0])], fid="a2"),
        _angle("a3", {"kind": "points", "points": [_corner(b, p, q), _corner(b, r, q)]},
               {"plane": {"origin": [0, 0, 20], "normal": [0, 0, 1], "xdir": [1, 0, 0]}}),
    ]
    made = {f["id"]: _one(b + [f], f["id"]) for f in planes}
    planes = [dict(f, plane=made[f["id"]]) for f in planes]
    _fresh_worker()
    first = _reply(b + planes)
    assert not first.get("selectorUpgrades") and not first.get("diagnostics"), first.get("selectorUpgrades")
    taller = _block(35) + planes
    reply = _reply(taller)
    ups = reply.get("selectorUpgrades") or []
    got = sorted((u["feature"], json.dumps(u.get("path") or u["field"])) for u in ups)
    want = [("a1", '"plane"'), *(("a1", f'["throughPoints", {i}, "edge"]') for i in range(3)),
            ("a2", '"plane"'), ("a2", '["throughLines", 0, "edge"]'),
            *(("a3", f'["hinge", "points", {i}, "edge"]') for i in range(2))]
    assert got == sorted(want), (got, want)
    assert not reply.get("diagnostics"), reply.get("diagnostics")
    fixed = _apply_offers(taller, ups)
    again = _reply(fixed)
    assert not again.get("selectorUpgrades") and not again.get("diagnostics"), again.get("selectorUpgrades")
    for k in ("a1", "a2", "a3"):
        for part in ("origin", "normal", "xdir"):
            assert _close(again["planes"][k][part], reply["planes"][k][part], 1e-9), (k, again["planes"][k])
    print(PASS, "taller box: every list place and both caches refreshed, no note; then quiet")


def test_round_trip_resume_and_no_body():
    """JSON round trip, an incremental rebuild past the planes, a profile built on
    one, and a reply with no body: the same planes each time."""
    import server
    sk = _points((0, 0), (10, 0), (0, 10))
    sk["entities"].append({"id": "u", "type": "line", "x1": 0, "y1": 20, "x2": 10, "y2": 20})
    sk["entities"].append({"id": "v", "type": "line", "x1": 0, "y1": 30, "x2": 10, "y2": 30})
    feats = [sk, _through("throughPoints", [_pt("p1"), _pt("p2"), _pt("p3")], offset=7),
             _through("throughLines", [{"kind": "sketchLine", "sketch": "s1", "entity": e} for e in "uv"], fid="a2"),
             _angle("a3", {"kind": "points", "points": [_pt("p1"), _pt("p3")]}, {"sketch": "s1"})]
    out = server._rebuild_job({"parameters": {}, "features": copy.deepcopy(feats)}, 0.1)
    assert out.get("bodies") == [] and set(out["planes"]) == {"a1", "a2", "a3"}, out
    full = feats + [_sketch_on("a1"), {"id": "e9", "type": "extrude", "sketch": "s9", "distance": 2, "operation": "new"}]
    _p, errors, bodies, first = _build(full)
    bb = _body(bodies, "body1")["shape"].bounding_box()
    assert errors == [] and (round(bb.min.Z, 6), round(bb.max.Z, 6)) == (7.0, 9.0), (errors, bb)
    back = json.loads(json.dumps(full))
    _p, errors, _b, warm = _build(back, cached=True)
    back[-1]["distance"] = 3
    _p, errors2, _b, warm2 = _build(back, cached=True)
    assert errors == errors2 == [] and warm == warm2 == first, (warm, warm2, first)
    print(PASS, "round trip, incremental rebuild, a profile on it, and no body at all")


def main():
    print("Plane Through 3 Points / 2 Edges / two-point hinge")
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
    print("ALL PASS")


if __name__ == "__main__":
    main()
