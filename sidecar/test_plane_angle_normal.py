"""Plane at Angle and Plane Normal to Edge (sidecar).

Doug: "Is there a way to create a datum plane perpendicular to another datum
plane? I have a surface at an angle that I want to create a sketch
perpendicular to." GH #64 asked for the same family: an angle plane and a plane
normal to a path.

Both are a datumPlane the sidecar re-derives on every rebuild from what was
clicked, so they follow upstream edits:
  hinge + angleFrom + angle (+ flip)   the plane through a line, turned from a
                                       reference plane about that line
  normalTo + along                     the plane square to a curve at a
                                       fraction of its length

The oracle is the resolved placement in the wire's `planes` map (what the
viewport draws and every sketch on the plane uses) and, where it matters, the
solid built on it. Numbers are checked to 1e-6, the bar the request set.

Run: uv run python test_plane_angle_normal.py
"""

import copy
import json
import math
import os
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import builder  # noqa: E402
from geom_select import edge_fingerprint  # noqa: E402

PASS = "  ok"
TOL = 1e-6
SQ5 = math.sqrt(5.0)


# --- vectors ------------------------------------------------------------------

def _sub(a, b):
    return [a[i] - b[i] for i in range(3)]


def _dot(a, b):
    return sum(a[i] * b[i] for i in range(3))


def _cross(a, b):
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]


def _close(a, b, tol=TOL):
    return all(abs(a[i] - b[i]) <= tol for i in range(3))


def _dist_to_plane(p, pl):
    return abs(_dot(_sub(p, pl["origin"]), pl["normal"]))


# --- the model ----------------------------------------------------------------

def _wedge(rise=10.0, depth=20.0, lift=0.0):
    """Doug's "surface at an angle": a 40 wide block, 30 tall at x=0 and `rise`
    tall at x=40, `depth` deep. Drawn on XZ (local (u, v) is world (u, 0, v))
    and extruded along -Y, so it spans y in [-depth, 0] and its top is a SLOPE
    from (0, y, 30) down to (40, y, rise). `lift` raises the whole slope."""
    return [
        {"id": "s0", "type": "sketch", "plane": "XZ", "entities": [
            {"id": "l1", "type": "line", "x1": 0, "y1": 0, "x2": 40, "y2": 0},
            {"id": "l2", "type": "line", "x1": 40, "y1": 0, "x2": 40, "y2": rise + lift},
            {"id": "l3", "type": "line", "x1": 40, "y1": rise + lift, "x2": 0, "y2": 30 + lift},
            {"id": "l4", "type": "line", "x1": 0, "y1": 30 + lift, "x2": 0, "y2": 0},
        ]},
        {"id": "e0", "type": "extrude", "sketch": "s0", "distance": depth, "operation": "new"},
    ]


def _slope_normal(rise=10.0):
    """The slope's outward (upward) unit normal."""
    dz = 30.0 - rise
    n = [dz, 0.0, 40.0]
    m = math.sqrt(_dot(n, n))
    return [c / m for c in n]


def _slope_plane(rise=10.0):
    """What the face pick caches for the slope: the world origin projected onto
    its plane, its outward normal, an in-plane x."""
    n = _slope_normal(rise)
    k = _dot(n, [0.0, 0.0, 30.0])
    return {"origin": [n[i] * k for i in range(3)], "normal": n, "xdir": [0.0, 1.0, 0.0]}


def _slope_face(rise=10.0):
    """The face anchor the app stores for a click in the middle of the slope."""
    return {"kind": "face", "by": "nearest", "point": [20.0, -10.0, (30.0 + rise) / 2], "body": "body1"}


SQUARE = [{"id": "r1", "type": "rectangle", "x": 0, "y": 0, "width": 4, "height": 4}]


def _build(features, cached=False):
    diag, planes = [], {}
    doc = {"parameters": {}, "features": copy.deepcopy(features)}
    fn = builder.rebuild_cached if cached else builder.rebuild
    part, errors, bodies = fn(doc, diagnostics=diag, planes=planes)
    return part, errors, bodies, planes


def _body(bodies, bid):
    return next(b for b in bodies if b["id"] == bid)


def _fp_edge(features, pred, body="body1"):
    """A by:"match" edge reference AUTHORED THE WAY THE APP AUTHORS IT: off the
    real kernel edge, by the fingerprint the query op returns."""
    _p, errors, bodies, _pl = _build(features)
    assert not errors, errors
    b = _body(bodies, body)
    hits = [e for e in b["shape"].edges() if pred(e)]
    assert len(hits) == 1, f"the test meant one edge, found {len(hits)}"
    return {"kind": "edge", "by": "match", "fp": edge_fingerprint(hits[0], b["shape"]), "body": body}


def _is_line_at(x, z):
    """The straight edge running along Y at (x, *, z)."""
    def pred(e):
        if e.geom_type.name != "LINE":
            return False
        a, b = e.position_at(0), e.position_at(1)
        return all(abs(p.X - x) < 1e-6 and abs(p.Z - z) < 1e-6 for p in (a, b))
    return pred


def _angle(fid, hinge, ref, angle=90, **more):
    f = {"id": fid, "type": "datumPlane", "plane": "XY", "hinge": copy.deepcopy(hinge),
         "angle": angle}
    if ref is not None:
        f["angleFrom"] = copy.deepcopy(ref)
    f.update(more)
    return f


def _normal(fid, path, along=None, **more):
    f = {"id": fid, "type": "datumPlane", "plane": "XY", "normalTo": copy.deepcopy(path)}
    if along is not None:
        f["along"] = along
    f.update(more)
    return f


def _sketch_on(plane_id, sid="s9", entities=None):
    return {"id": sid, "type": "sketch", "planeId": plane_id, "plane": "XY",
            "entities": copy.deepcopy(entities or SQUARE)}


def _mine(errors, fid):
    return [e for e in errors if e.get("feature_id") == fid]


# --- Plane at Angle -----------------------------------------------------------

def test_dougs_case_square_to_the_slope_through_its_edge():
    """Doug's flow end to end: an offset plane off the slope, a plane at 90
    degrees through the slope's lower edge measured from the slope, and a sketch
    on it that extrudes. The plane is square to the slope to 1e-6, contains the
    edge to 1e-6, and has the edge as its X axis."""
    lower = _fp_edge(_wedge(), _is_line_at(40, 10))
    feats = _wedge() + [
        {"id": "d1", "type": "datumPlane", "plane": _slope_plane(), "face": _slope_face(), "offset": 5},
        _angle("a1", {"kind": "edge", "edge": lower}, {"plane": _slope_plane(), "face": _slope_face()}),
        _sketch_on("a1"),
        {"id": "e1", "type": "extrude", "sketch": "s9", "distance": 2, "operation": "new"},
    ]
    _p, errors, bodies, planes = _build(feats)
    assert errors == [], errors
    a1, n = planes["a1"], _slope_normal()
    assert abs(_dot(a1["normal"], n)) < TOL, ("not square to the slope", a1, n)
    for p in ([40.0, 0.0, 10.0], [40.0, -20.0, 10.0]):
        assert _dist_to_plane(p, a1) < TOL, ("the edge is off the plane", p, a1)
    assert _close(a1["xdir"], [0.0, 1.0, 0.0]), a1
    assert _close(a1["origin"], [40.0, -10.0, 10.0]), a1
    # the hinge (+Y) crossed with the slope normal, Rodrigues at 90 degrees
    assert _close(a1["normal"], _cross([0.0, 1.0, 0.0], n)), a1
    # the offset datum is the slope moved 5 along its normal; a1 is square to it too
    assert abs(_dot(planes["d1"]["normal"], a1["normal"])) < TOL
    assert len([b for b in bodies if b.get("shape") is not None]) == 2, [b["id"] for b in bodies]
    print(PASS, "Doug's case: 90 degrees through the slope's edge, square to it, on the edge")


def test_square_to_the_offset_datum_through_a_line_on_its_sketch():
    """Doug's other gesture: a line drawn on the sketch that sits on the offset
    datum, no reference picked (the line's sketch is the default). The plane is
    square to the datum, so square to the slope, and contains the line."""
    feats = _wedge() + [
        {"id": "d1", "type": "datumPlane", "plane": _slope_plane(), "face": _slope_face(), "offset": 5},
        {"id": "s1", "type": "sketch", "planeId": "d1", "plane": "XY", "entities": [
            {"id": "ln", "type": "line", "x1": -10, "y1": 2, "x2": 10, "y2": 2}]},
        _angle("a1", {"kind": "sketchLine", "sketch": "s1", "entity": "ln"}, None),
    ]
    _p, errors, _b, planes = _build(feats)
    assert errors == [], errors
    a1, d1 = planes["a1"], planes["d1"]
    assert abs(_dot(a1["normal"], d1["normal"])) < TOL, (a1, d1)
    assert abs(_dot(a1["normal"], _slope_normal())) < TOL
    # both ends of the line, in the world, lie on the plane
    o, x, n = d1["origin"], d1["xdir"], d1["normal"]
    y = _cross(n, x)
    for u in (-10.0, 10.0):
        p = [o[i] + x[i] * u + y[i] * 2.0 for i in range(3)]
        assert _dist_to_plane(p, a1) < TOL, (p, a1)
    print(PASS, "a line on the offset plane's sketch, its sketch as the default reference")


def test_angle_flip_and_offset():
    """About the X axis from XY: 0 is XY itself, 90 stands up with normal
    X x Z = -Y, 30 tilts the normal toward -Y by 30 degrees, Flip turns it the
    other way, and Offset still moves the result along its own normal."""
    x_axis = {"kind": "axis", "axis": "X"}
    cases = [
        (0, False, [0.0, 0.0, 1.0]),
        (90, False, [0.0, -1.0, 0.0]),
        (90, True, [0.0, 1.0, 0.0]),
        (30, False, [0.0, -0.5, math.sqrt(3) / 2]),
        (30, True, [0.0, 0.5, math.sqrt(3) / 2]),
    ]
    for deg, flip, want in cases:
        more = {"flip": True} if flip else {}
        _p, errors, _b, planes = _build([_angle("a1", x_axis, {"plane": "XY"}, angle=deg, **more)])
        assert errors == [], errors
        assert _close(planes["a1"]["normal"], want), (deg, flip, planes["a1"])
        assert _close(planes["a1"]["origin"], [0, 0, 0]) and _close(planes["a1"]["xdir"], [1, 0, 0])
    _p, errors, _b, planes = _build([_angle("a1", x_axis, {"plane": "XY"}, angle=90, offset=7)])
    assert errors == [] and _close(planes["a1"]["origin"], [0.0, -7.0, 0.0]), (errors, planes)
    print(PASS, "angle 0/30/90, Flip, and Offset along the turned normal")


def test_angle_from_a_parameter():
    """The angle is a Num: a parameter can drive it."""
    doc = {"parameters": {"tilt": 45},
           "features": [_angle("a1", {"kind": "axis", "axis": "X"}, {"plane": "XY"}, angle="tilt")]}
    planes = {}
    _p, errors, _b = builder.rebuild(doc, planes=planes)
    assert errors == [], errors
    h = math.sqrt(0.5)
    assert _close(planes["a1"]["normal"], [0.0, -h, h]), planes["a1"]
    print(PASS, "a parameter drives the angle")


def test_angle_plane_follows_the_sketch_line():
    """The line moves (its sketch's datum moves, then the line itself is
    redrawn): the plane moves with it, without the plane feature changing."""
    def feats(up, y):
        return [
            {"id": "d1", "type": "datumPlane", "plane": "XY", "offset": up},
            {"id": "s1", "type": "sketch", "planeId": "d1", "plane": "XY", "entities": [
                {"id": "ln", "type": "line", "x1": 0, "y1": y, "x2": 10, "y2": y}]},
            _angle("a1", {"kind": "sketchLine", "sketch": "s1", "entity": "ln"}, {"sketch": "s1"}),
        ]
    for up, y in ((0, 0), (12, 0), (12, 5)):
        _p, errors, _b, planes = _build(feats(up, y))
        assert errors == [], errors
        a1 = planes["a1"]
        assert _close(a1["origin"], [5.0, y, up]), (up, y, a1)
        assert _close(a1["normal"], [0.0, -1.0, 0.0]), a1
    print(PASS, "follows its sketch line when the line or its sketch's plane moves")


def test_angle_plane_follows_the_body_edge():
    """The block gets taller and deeper: the slope's lower edge moves up 4 and
    gets longer, and the plane square to the slope moves with it. (A face
    anchor does not follow a face that TILTS, planeTilted, so the edit keeps
    the slope's angle: that is every face anchor's rule, not this plane's.)"""
    lower = _fp_edge(_wedge(), _is_line_at(40, 10))
    for lift, depth in ((0.0, 20.0), (4.0, 20.0), (4.0, 30.0)):
        feats = _wedge(depth=depth, lift=lift) + [
            _angle("a1", {"kind": "edge", "edge": lower},
                   {"plane": _slope_plane(), "face": {**_slope_face(), "point": [20.0, -10.0, 20.0 + lift]}}),
        ]
        _p, errors, _b, planes = _build(feats)
        assert errors == [], (lift, depth, errors)
        a1 = planes["a1"]
        assert abs(_dot(a1["normal"], _slope_normal())) < TOL, (lift, a1)
        assert _close(a1["origin"], [40.0, -depth / 2, 10.0 + lift]), (lift, depth, a1)
    print(PASS, "follows the body when the slope's edge moves and grows")


def test_a_line_that_pierces_the_reference_is_refused():
    """The Z axis pierces XY: no single angle between them. Refused in words,
    no plane registered, and a sketch on it fails rather than landing on XY."""
    _p, errors, _b, planes = _build([
        _angle("a1", {"kind": "axis", "axis": "Z"}, {"plane": "XY"}),
        _sketch_on("a1"),
    ])
    mine = _mine(errors, "a1")
    assert len(mine) == 1 and mine[0]["message"].startswith("Plane at angle:"), errors
    assert "no single value" in mine[0]["message"], mine
    assert "a1" not in planes, planes
    assert _mine(errors, "s9"), errors
    print(PASS, "a line through the reference plane: refused, in words")


def _code(err):
    return err.get("code") or (err.get("error") or {}).get("code")


def test_unresolvable_references_are_coded_errors():
    """Every way a reference can be gone is an error ON THIS FEATURE, coded
    referenceNotFound, never a plane at the cached placement."""
    line = {"kind": "sketchLine", "sketch": "s1", "entity": "ln"}
    s1 = {"id": "s1", "type": "sketch", "plane": "XY", "entities": [
        {"id": "ln", "type": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 0}]}
    lower = _fp_edge(_wedge(), _is_line_at(40, 10))
    cases = [
        ("a deleted sketch", [_angle("a1", line, None)], "is gone"),
        ("a sketch later in the timeline", [_angle("a1", line, None), s1], "comes after it"),
        ("a line deleted from its sketch",
         [dict(s1, entities=[]), _angle("a1", line, None)], "was deleted from its sketch"),
        ("a reference plane that is gone", [s1, _angle("a1", line, {"planeId": "nope"})], "is gone"),
        ("a body that is not there", [_angle("a1", {"kind": "edge", "edge": lower}, {"plane": "XY"})], ""),
        ("a deleted path sketch", [_normal("n1", {"kind": "sketchCurve", "sketch": "s1", "entity": "ln"})], "is gone"),
    ]
    for what, feats, words in cases:
        fid = feats[-1]["id"] if feats[-1]["type"] == "datumPlane" else "a1"
        _p, errors, _b, planes = _build(feats + [_sketch_on(fid)])
        mine = _mine(errors, fid)
        assert len(mine) == 1, (what, errors)
        assert words in mine[0]["message"], (what, mine)
        assert fid not in planes, (what, planes)
        assert _mine(errors, "s9"), (what, "a sketch on it must not build", errors)
        if what != "a body that is not there":
            assert _code(mine[0]) == "referenceNotFound", (what, mine)
            assert mine[0]["message"].startswith(("Plane at angle:", "Plane normal to edge:")), (what, mine)
    print(PASS, f"{len(cases)} unresolvable references: an error on the plane, coded, no plane")


def test_a_drifted_edge_says_so_on_the_plane():
    """A by:"match" edge reference never comes back empty while its body is
    there: it degrades to the nearest edge with a low-confidence diagnostic,
    as every edge reference in the app does (the amber chip and its Re-pick).
    What matters here is that it is said ON THIS PLANE, not silently."""
    lower = _fp_edge(_wedge(), _is_line_at(40, 10))
    far = copy.deepcopy(lower)
    far["fp"]["mid"] = [40.0, -10.0, 300.0]
    for f in (_angle("a1", {"kind": "edge", "edge": far}, {"plane": _slope_plane(), "face": _slope_face()}),
              _normal("a1", {"kind": "edge", "edge": far})):
        diag, planes = [], {}
        builder.rebuild({"parameters": {}, "features": _wedge() + [f]}, diagnostics=diag, planes=planes)
        mine = [d for d in diag if d.get("feature_id") == "a1"]
        assert mine and any(d.get("lossy") for d in mine), diag
    print(PASS, "a drifted edge: a lossy-match diagnostic on the plane itself")


# --- the frame survives an upstream edit (review of 457ea51) ------------------
# The cache the frontend writes when the plane is made (src/document/planeAngle.ts),
# ported line for line: the sidecar keeps the plane on the SIDE and the FRAME of
# that cache, so these build what the app would have saved.

def _unit(v):
    m = math.sqrt(_dot(v, v))
    return [c / m for c in v]


def _ts_angle_cache(mid, d, n, deg, flip=False):
    """planeAtAngle: x along the hinge as picked, normal turned from `n`."""
    d, n = _unit(d), _unit(n)
    n0 = _unit([n[i] - d[i] * _dot(n, d) for i in range(3)])
    r = math.radians(-deg if flip else deg)
    c = _cross(d, n0)
    z = _unit([n0[i] * math.cos(r) + c[i] * math.sin(r) for i in range(3)])
    return {"origin": list(mid), "normal": z, "xdir": d}


def _ts_normal_cache(a, b):
    """planeNormalTo at the start of the straight edge a -> b, world-axis Y."""
    t = _unit(_sub(b, a))
    pref = [0.0, 1.0, 0.0] if abs(t[2]) > 0.9 else [0.0, 0.0, 1.0]
    y = _unit([pref[i] - t[i] * _dot(pref, t) for i in range(3)])
    return {"origin": list(a), "normal": t, "xdir": _unit(_cross(y, t))}


def _quad(k):
    """A 30 x 20 quad on XY extruded 10; its left side runs (0, 0) -> (k, 20)."""
    return [
        {"id": "s0", "type": "sketch", "plane": "XY", "entities": [
            {"id": "q1", "type": "line", "x1": 0, "y1": 0, "x2": 30, "y2": 0},
            {"id": "q2", "type": "line", "x1": 30, "y1": 0, "x2": 30, "y2": 20},
            {"id": "q3", "type": "line", "x1": 30, "y1": 20, "x2": k, "y2": 20},
            {"id": "q4", "type": "line", "x1": k, "y1": 20, "x2": 0, "y2": 0},
        ]},
        {"id": "e0", "type": "extrude", "sketch": "s0", "distance": 10, "operation": "new"},
    ]


def _top_left(k):
    def pred(e):
        c = e.center()
        return e.geom_type.name == "LINE" and abs(c.Z - 10) < 1e-6 and abs(c.X - k / 2) < 1e-6 and abs(c.Y - 10) < 1e-6
    return pred


def test_a_body_edge_that_leans_the_other_way_keeps_the_planes_side():
    """The edge (0,0,10) -> (k,20,10), picked at k = +0.2 and then edited to
    k = -0.2. Its fingerprint direction is sign-normalised (first component made
    positive), so it reverses across x = 0 although the edge only leaned 1.1
    degrees. The plane at an angle must stay on the side it was made on, and
    the plane normal to the edge must stay at the end it was made at."""
    sel = _fp_edge(_quad(0.2), _top_left(0.2))
    fp = sel["fp"]
    top = {"plane": {"origin": [0, 0, 10], "normal": [0, 0, 1], "xdir": [1, 0, 0]}}
    hinge = {"kind": "edge", "edge": sel}
    for deg in (90, 30):
        cache = _ts_angle_cache(fp["mid"], fp["dir"], [0, 0, 1], deg)
        want = None
        for k in (0.2, -0.2):
            f = _angle("a1", hinge, top, angle=deg, offset=5)
            f["plane"] = cache
            _p, errors, _b, planes = _build(_quad(k) + [f])
            assert errors == [], (deg, k, errors)
            a1 = planes["a1"]
            if want is None:
                want = a1
            assert _dot(a1["normal"], want["normal"]) > 0.999, ("the plane turned over", deg, k, a1, want)
            assert _dot(a1["xdir"], want["xdir"]) > 0.999, ("the hinge reversed", deg, k, a1, want)
            # the edge itself moves 0.2 in x; a plane that turned over moves 10
            assert abs(a1["origin"][0] - want["origin"][0]) < 0.5, ("the plane jumped sides", deg, k, a1, want)
    a, b = [0.0, 0.0, 10.0], [0.2, 20.0, 10.0]
    nf = _normal("n1", {"kind": "edge", "edge": sel}, along=0)
    nf["plane"] = _ts_normal_cache(a, b)
    for k in (0.2, -0.2):
        _p, errors, _b, planes = _build(_quad(k) + [nf])
        assert errors == [], errors
        n1 = planes["n1"]
        assert _close(n1["origin"], [0, 0, 10]), ("the start jumped to the other end", k, n1)
        assert n1["normal"][1] > 0.99, ("the normal flipped", k, n1)
    print(PASS, "an edge whose fingerprint direction reverses: same side, same end")


def _triangle(deg):
    """A right triangle on XZ (local (u, v) is world (u, 0, v)) with a 10 mm
    base and its hypotenuse rising at `deg` degrees, extruded 10 along -Y."""
    h = 10 * math.tan(math.radians(deg))
    return [
        {"id": "s0", "type": "sketch", "plane": "XZ", "entities": [
            {"id": "t1", "type": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 0},
            {"id": "t2", "type": "line", "x1": 10, "y1": 0, "x2": 0, "y2": h},
            {"id": "t3", "type": "line", "x1": 0, "y1": h, "x2": 0, "y2": 0},
        ]},
        {"id": "e0", "type": "extrude", "sketch": "s0", "distance": 10, "operation": "new"},
    ]


def test_a_normal_plane_does_not_spin_when_its_edge_steepens():
    """The front hypotenuse, authored at 63 degrees (|t.z| 0.891, the world-Z
    rule) and re-tilted to 65 (|t.z| 0.906, past the 0.9 switch to world Y).
    The plane's X must stay where it was, carried square onto the new
    direction, not turn 90 degrees in its plane."""
    def hyp(e):
        c = e.center()
        return e.geom_type.name == "LINE" and abs(c.Y) < 1e-6 and abs(c.X - 5) < 1e-6 and c.Z > 1
    sel = _fp_edge(_triangle(63), hyp)
    h = 10 * math.tan(math.radians(63))
    fp = sel["fp"]
    ends = [[10.0, 0.0, 0.0], [0.0, 0.0, h]]
    a, b = sorted(ends, key=lambda q: _dot(_sub(q, fp["mid"]), fp["dir"]))
    f = _normal("n1", {"kind": "edge", "edge": sel}, along=0.5)
    f["plane"] = _ts_normal_cache(a, b)
    got = {}
    for deg in (63, 65):
        _p, errors, _b, planes = _build(_triangle(deg) + [f])
        assert errors == [], (deg, errors)
        got[deg] = planes["n1"]
    assert _dot(got[63]["xdir"], f["plane"]["xdir"]) > 1 - 1e-9, ("not the cache's frame", got[63], f["plane"])
    assert _dot(got[65]["xdir"], got[63]["xdir"]) > 0.999, ("the plane spun in its own plane", got)
    print(PASS, "a body edge steepening past 64 degrees: the normal plane's X stays put")


# --- a body edge's frame along a curve, and its start (review of ee039d8) -----

def _angle_between(a, b):
    return math.degrees(math.acos(max(-1.0, min(1.0, _dot(_unit(a), _unit(b))))))


def _y_of(pl):
    return _cross(pl["normal"], pl["xdir"])


def _d_shape():
    """A D: a semicircle r 10 about the origin from (10, 0) over (0, 10) to
    (-10, 0), closed by its diameter, on XY, extruded 5."""
    return [
        {"id": "s0", "type": "sketch", "plane": "XY", "entities": [
            {"id": "a", "type": "arc", "x1": 10, "y1": 0, "x2": -10, "y2": 0, "mx": 0, "my": 10},
            {"id": "l", "type": "line", "x1": -10, "y1": 0, "x2": 10, "y2": 0},
        ]},
        {"id": "e0", "type": "extrude", "sketch": "s0", "distance": 5, "operation": "new"},
    ]


def _rim():
    return [
        {"id": "s0", "type": "sketch", "plane": "XY",
         "entities": [{"id": "c", "type": "circle", "x": 0, "y": 0, "radius": 10}]},
        {"id": "e0", "type": "extrude", "sketch": "s0", "distance": 5, "operation": "new"},
    ]


def _walk(feats, path, cache, steps=100):
    """The plane at along 0, 0.01, ... 1, each built from the same cache."""
    out = []
    for i in range(steps + 1):
        f = _normal("n1", path, along=i / steps)
        f["plane"] = cache
        _p, errors, _b, planes = _build(feats + [f])
        assert errors == [], (i, errors)
        out.append(planes["n1"])
    return out


def _assert_smooth_and_up(planes, what):
    for i, pl in enumerate(planes):
        y = _y_of(pl)
        assert y[2] > 0.999, (what, "Y is not up", i / (len(planes) - 1), pl)
        if i:
            prev = planes[i - 1]
            assert _angle_between(pl["normal"], prev["normal"]) < 30, (what, "the normal jumped", i, pl, prev)
            assert _angle_between(y, _y_of(prev)) < 30, (what, "Y jumped", i, pl, prev)


def test_a_normal_plane_carried_round_a_curved_edge_stays_upright():
    """Along a semicircle and round a full cylinder rim, every 0.01: the plane
    turns with the curve, smoothly, and its Y stays up (+Z) the whole way. The
    start's X projected straight onto the direction further along reversed
    past a quarter turn and turned the plane over."""
    d_top = lambda e: e.geom_type.name == "CIRCLE" and abs(e.center().Z - 5) < 1e-6
    sel = _fp_edge(_d_shape(), d_top)
    # what the app caches: the start is the fingerprint's end 0, the left end
    # here; the semicircle leaves it heading +Y; world-Z up
    cache = {"origin": [-10.0, 0.0, 5.0], "normal": [0.0, 1.0, 0.0], "xdir": [-1.0, 0.0, 0.0]}
    planes = _walk(_d_shape(), {"kind": "edge", "edge": sel}, cache)
    _assert_smooth_and_up(planes, "semicircle")
    assert _close(planes[0]["origin"], [-10, 0, 5]) and _close(planes[-1]["origin"], [10, 0, 5]), (planes[0], planes[-1])
    assert _close(planes[50]["origin"], [0, 10, 5]) and _close(planes[50]["normal"], [1, 0, 0]), planes[50]
    assert _close(planes[-1]["normal"], [0, -1, 0]), planes[-1]

    rim = _fp_edge(_rim(), lambda e: e.geom_type.name == "CIRCLE" and abs(e.center().Z - 5) < 1e-6)
    _p, _e, bodies, _pl = _build(_rim())
    edge = next(e for e in _body(bodies, "body1")["shape"].edges()
                if e.geom_type.name == "CIRCLE" and abs(e.center().Z - 5) < 1e-6)
    seam, t0 = edge.position_at(0), _unit(list(edge.tangent_at(0)))
    cache = {"origin": list(seam), "normal": t0, "xdir": _unit(_cross([0, 0, 1], t0))}
    planes = _walk(_rim(), {"kind": "edge", "edge": rim}, cache)
    _assert_smooth_and_up(planes, "rim")
    for pl in (planes[0], planes[-1]):
        assert _close(pl["origin"], list(seam)), pl
    print(PASS, "round a semicircle and a cylinder rim every 0.01: smooth, Y up all the way")


def _box(y0, y1):
    """A box 30 wide in x, from y0 to y1, 10 tall; its left top edge runs
    (0, y0, 10) -> (0, y1, 10)."""
    return [
        {"id": "s0", "type": "sketch", "plane": "XY", "entities": [
            {"id": "b1", "type": "line", "x1": 0, "y1": y0, "x2": 30, "y2": y0},
            {"id": "b2", "type": "line", "x1": 30, "y1": y0, "x2": 30, "y2": y1},
            {"id": "b3", "type": "line", "x1": 30, "y1": y1, "x2": 0, "y2": y1},
            {"id": "b4", "type": "line", "x1": 0, "y1": y1, "x2": 0, "y2": y0},
        ]},
        {"id": "e0", "type": "extrude", "sketch": "s0", "distance": 10, "operation": "new"},
    ]


def test_a_normal_plane_keeps_its_start_when_the_edge_moves_or_grows_far():
    """The left top edge of a 30 x 20 box, the plane at its start (0, 0, 10)
    facing +Y. The body moves back 12 (more than half the edge), and then the
    edge's start is extended to y = -30: the plane stays at the start, facing
    +Y. The nearer-end rule picked the far end in both. The kernel runs this
    edge from (0, y1) to (0, y0), so the start here is the kernel's end 1."""
    def left(y0, y1):
        def pred(e):
            c = e.center()
            return e.geom_type.name == "LINE" and abs(c.X) < 1e-6 and abs(c.Z - 10) < 1e-6 \
                and abs(c.Y - (y0 + y1) / 2) < 1e-6
        return pred
    sel = _fp_edge(_box(0, 20), left(0, 20))
    f = _normal("n1", {"kind": "edge", "edge": sel}, along=0)
    f["plane"] = _ts_normal_cache([0.0, 0.0, 10.0], [0.0, 20.0, 10.0])
    for y0, y1 in ((0, 20), (-12, 8), (-18, 2), (-30, 20), (-100, 20)):
        _p, errors, _b, planes = _build(_box(y0, y1) + [f])
        assert errors == [], (y0, y1, errors)
        n1 = planes["n1"]
        assert _close(n1["origin"], [0, y0, 10]), ("not at the start", y0, y1, n1)
        assert _close(n1["normal"], [0, 1, 0]), ("turned round", y0, y1, n1)
    print(PASS, "an edge moved back 12 or grown to -30 (its kernel start is the far end): same start, same way")


def test_a_plane_made_before_these_rules_rebuilds_as_it_was_made():
    """Documents made by 457ea51: a plane at an angle on a straight edge, and
    planes normal to a straight edge, a semicircle and a circle at along 0,
    each with the cache the app wrote. Nothing upstream moved, so each builds
    exactly where it was made: the cache, to 1e-9."""
    lower = _fp_edge(_wedge(), _is_line_at(40, 10))
    cache = _ts_angle_cache(lower["fp"]["mid"], lower["fp"]["dir"], _slope_normal(), 90)
    f = _angle("a1", {"kind": "edge", "edge": lower}, {"plane": _slope_plane(), "face": _slope_face()})
    f["plane"] = cache
    _p, errors, _b, planes = _build(_wedge() + [f])
    assert errors == [], errors
    for k in ("origin", "normal", "xdir"):
        assert _close(planes["a1"][k], cache[k], 1e-9), (k, planes["a1"], cache)

    def left(e):
        c = e.center()
        return e.geom_type.name == "LINE" and abs(c.X) < 1e-6 and abs(c.Z - 10) < 1e-6 and abs(c.Y - 10) < 1e-6
    d_top = lambda e: e.geom_type.name == "CIRCLE" and abs(e.center().Z - 5) < 1e-6
    cases = [
        (_box(0, 20), _fp_edge(_box(0, 20), left), _ts_normal_cache([0.0, 0.0, 10.0], [0.0, 20.0, 10.0])),
        (_d_shape(), _fp_edge(_d_shape(), d_top),
         {"origin": [-10.0, 0.0, 5.0], "normal": [0.0, 1.0, 0.0], "xdir": [-1.0, 0.0, 0.0]}),
        (_rim(), _fp_edge(_rim(), d_top), None),
    ]
    for feats, sel, cache in cases:
        if cache is None:
            _p, _e, bodies, _pl = _build(feats)
            edge = next(e for e in _body(bodies, "body1")["shape"].edges() if d_top(e))
            t0 = _unit(list(edge.tangent_at(0)))
            cache = {"origin": list(edge.position_at(0)), "normal": t0, "xdir": _unit(_cross([0, 0, 1], t0))}
        f = _normal("n1", {"kind": "edge", "edge": sel}, along=0)
        f["plane"] = cache
        _p, errors, _b, planes = _build(feats + [f])
        assert errors == [], errors
        for k in ("origin", "normal", "xdir"):
            assert _close(planes["n1"][k], cache[k], 1e-9), (k, planes["n1"], cache)
    print(PASS, "planes made by the first version rebuild exactly where they were made")


def _pie(sweep, turn, r=20.0):
    """A pie slice of radius r and `sweep` degrees on XY, its arc from angle
    `turn` to `turn` + sweep, extruded 5: `turn` rotates the whole slice about Z."""
    a0, a1, am = (math.radians(turn + k * sweep) for k in (0.0, 1.0, 0.5))
    p0 = (r * math.cos(a0), r * math.sin(a0))
    p1 = (r * math.cos(a1), r * math.sin(a1))
    return [
        {"id": "s0", "type": "sketch", "plane": "XY", "entities": [
            {"id": "l0", "type": "line", "x1": 0, "y1": 0, "x2": p0[0], "y2": p0[1]},
            {"id": "a", "type": "arc", "x1": p0[0], "y1": p0[1], "x2": p1[0], "y2": p1[1],
             "mx": r * math.cos(am), "my": r * math.sin(am)},
            {"id": "l1", "type": "line", "x1": p1[0], "y1": p1[1], "x2": 0, "y2": 0},
        ]},
        {"id": "e0", "type": "extrude", "sketch": "s0", "distance": 5, "operation": "new"},
    ]


def _rot_z(v, deg):
    c, s_ = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    return [v[0] * c - v[1] * s_, v[0] * s_ + v[1] * c, v[2]]


def test_a_normal_plane_on_a_turned_arc_keeps_its_start():
    """The review's sweep: a pie slice's top arc of 90, 120, 150 and 170
    degrees, the plane at its start (either end, the cache the world rule
    makes there), then the whole slice turned -80 to +80 degrees about Z in
    steps of 10. The plane stays at the turned start, facing the turned way,
    every time; so it does for arcs of 150, 155 and 200 degrees turned 4 and
    10 degrees either way. Choosing the end by direction alone took the far
    end once the arc turned toward it far enough (90 degrees: from 50)."""
    top = lambda e: e.geom_type.name == "CIRCLE" and abs(e.center().Z - 5) < 1e-6
    wrong = []
    cases = [(sweep, range(-80, 81, 10)) for sweep in (90, 120, 150, 170)]
    # and the arcs whose two ends leave in nearly the same direction, a small edit each way
    cases += [(sweep, (-10, -4, 4, 10)) for sweep in (150, 155, 200)]
    for sweep, turns in cases:
        _p, _e, bodies, _pl = _build(_pie(sweep, 0))
        edge = next(e for e in _body(bodies, "body1")["shape"].edges() if top(e))
        sel = _fp_edge(_pie(sweep, 0), top)
        for k in (0.0, 1.0):  # each end as the start
            start = list(edge.position_at(k))
            t0 = _unit([v * (1 if k == 0 else -1) for v in edge.tangent_at(k)])
            cache = {"origin": start, "normal": t0, "xdir": _unit(_cross([0, 0, 1], t0))}
            f = _normal("n1", {"kind": "edge", "edge": sel}, along=0)
            f["plane"] = cache
            for turn in turns:
                _p, errors, _b, planes = _build(_pie(sweep, turn) + [f])
                n1 = planes.get("n1")
                if errors or not n1 or not _close(n1["origin"], _rot_z(start, turn), 1e-5) \
                        or not _close(n1["normal"], _rot_z(t0, turn), 1e-5):
                    wrong.append((sweep, k, turn, errors, n1))
    assert not wrong, (len(wrong), wrong[:4])
    print(PASS, "arcs of 90..170 degrees turned -80..80 and 150..200 turned 4 and 10, from either end: 160 starts kept")


def _plate(turn):
    """A plate 40 wide, 20 deep, 40 tall; its left top edge (0, 0, 40) ->
    (0, 20, 40), the whole plate turned `turn` degrees about Z through that
    edge's far end (0, 20). Wide and tall so the turned edge is still the one
    its fingerprint finds (on a 2 mm bar the neighbouring end edge, turned to
    lie the old way, took the match from 75 degrees)."""
    def r(x, y):
        c, s_ = math.cos(math.radians(turn)), math.sin(math.radians(turn))
        return (x * c - (y - 20) * s_, x * s_ + (y - 20) * c + 20)
    pts = [r(0, 0), r(40, 0), r(40, 20), r(0, 20)]
    return [
        {"id": "s0", "type": "sketch", "plane": "XY", "entities": [
            {"id": f"b{i}", "type": "line", "x1": pts[i][0], "y1": pts[i][1],
             "x2": pts[(i + 1) % 4][0], "y2": pts[(i + 1) % 4][1]} for i in range(4)]},
        {"id": "e0", "type": "extrude", "sketch": "s0", "distance": 40, "operation": "new"},
    ]


def test_a_normal_plane_unsure_of_its_start_says_so_and_is_not_refreshed():
    """The limit: a straight edge has no bend to tell its ends apart, and one
    turned 90 degrees or more about its far end reads the same as one reversed.
    Turned 75 degrees the two ends score within _NORMAL_START_SURE: the plane is
    built at the likelier end and says, in its own note (planeStartUnsure), that
    it may have taken the other; its edge and cache are not refreshed, so the
    guess is not cemented and the note stays. Turned 40 degrees it is sure: no
    note of its own."""
    left = lambda e: (e.geom_type.name == "LINE" and abs(e.center().X) < 1e-6
                      and abs(e.center().Y - 10) < 1e-6 and abs(e.center().Z - 40) < 1e-6)
    f = _normal("n1", {"kind": "edge", "edge": _fp_edge(_plate(0), left)}, along=0)
    f["plane"] = _ts_normal_cache([0.0, 0.0, 40.0], [0.0, 20.0, 40.0])
    _fresh_worker()
    sure = _reply(_plate(40) + [f])
    assert not [d for d in sure.get("diagnostics") or () if d.get("code") == "planeStartUnsure"], sure.get("diagnostics")
    assert _close(sure["planes"]["n1"]["origin"], [20 * math.sin(math.radians(40)), 20 - 20 * math.cos(math.radians(40)), 40]), sure["planes"]
    _fresh_worker()
    reply = _reply(_plate(75) + [f])
    notes = [d for d in reply.get("diagnostics") or () if d.get("code") == "planeStartUnsure"]
    assert len(notes) == 1 and notes[0]["feature_id"] == "n1", reply.get("diagnostics")
    assert not [u for u in reply.get("selectorUpgrades") or () if u["feature"] == "n1"], reply.get("selectorUpgrades")
    o = reply["planes"]["n1"]["origin"]
    ends = [[20 * math.sin(math.radians(75)), 20 - 20 * math.cos(math.radians(75)), 40.0], [0.0, 20.0, 40.0]]
    assert any(_close(o, e, 1e-5) for e in ends), (o, ends)
    print(PASS, "a straight edge turned 75 degrees about its far end: built at an end, says so, not refreshed")


# --- refreshing a plane's nested edge picks and its cache (real-app smoke) ----

def _block(h):
    """A 40 x 40 box, `h` tall, from a sketch: its top front edge runs along X
    at y 0, z h; its top left edge along Y at x 0, z h."""
    pts = [(0, 0), (40, 0), (40, 40), (0, 40)]
    return [
        {"id": "s0", "type": "sketch", "plane": "XY", "entities": [
            {"id": f"b{i}", "type": "line", "x1": pts[i][0], "y1": pts[i][1],
             "x2": pts[(i + 1) % 4][0], "y2": pts[(i + 1) % 4][1]} for i in range(4)]},
        {"id": "e0", "type": "extrude", "sketch": "s0", "distance": h, "operation": "new"},
    ]


def _top_front(e):
    c = e.center()
    return e.geom_type.name == "LINE" and abs(c.Y) < 1e-6 and abs(c.Z - 20) < 1e-6


def _top_left_edge(e):
    c = e.center()
    return e.geom_type.name == "LINE" and abs(c.X) < 1e-6 and abs(c.Z - 20) < 1e-6


_TOP20 = {"origin": [0.0, 0.0, 20.0], "normal": [0.0, 0.0, 1.0], "xdir": [1.0, 0.0, 0.0]}


def _smoke_planes(face_point=(20.0, 20.0, 20.0)):
    """The smoke test's planes, made on the box at height 20 the way the app
    makes them: Plane at Angle 30 about the top front edge from the top face
    (a clicked point on it), and a plane normal to the top left edge, halfway."""
    hinge = _fp_edge(_block(20), _top_front)
    a1 = _angle("a1", {"kind": "edge", "edge": hinge},
                {"plane": _TOP20, "face": {"kind": "face", "by": "nearest",
                                           "point": list(face_point), "body": "body1"}}, angle=30)
    a1["plane"] = _ts_angle_cache(hinge["fp"]["mid"], hinge["fp"]["dir"], [0, 0, 1], 30)
    n1 = _normal("n1", {"kind": "edge", "edge": _fp_edge(_block(20), _top_left_edge)}, along=0.5)
    n1["plane"] = _ts_normal_cache([0.0, 0.0, 20.0], [0.0, 40.0, 20.0])
    return [a1, n1]


def _fresh_worker():
    builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
    builder._UPGRADE_SEEN.clear()
    builder._REFRESH_SEEN.clear()


def _reply(features):
    import server
    reply = server._rebuild_job({"parameters": {}, "features": copy.deepcopy(features)}, 0.1)
    assert "error" not in reply, reply.get("error")
    return reply


def _apply_offers(features, ups):
    """What the store does: a nested refresh writes `fp` at `path` over `old`,
    a plane refresh writes `to` over the cache `old`."""
    feats = copy.deepcopy(features)
    for u in ups:
        f = next(x for x in feats if x["id"] == u["feature"])
        if u["kind"] == "plane":
            assert f["plane"] == u["old"], (f["plane"], u)
            f["plane"] = copy.deepcopy(u["to"])
            continue
        holder = f
        for k in u["path"][:-1]:
            holder = holder[k]
        sel = holder[u["path"][-1]]
        assert sel["by"] == "match" and sel["fp"] == u["old"], (sel, u)
        sel["fp"] = copy.deepcopy(u["fp"])
    return feats


def test_a_planes_edge_picks_and_cache_are_refreshed_and_the_note_goes():
    """The smoke test: the box goes from 20 to 35 tall. Both planes follow, and
    the reply offers a refresh for each nested edge pick (path hinge.edge and
    normalTo.edge) and for each cached plane, and leaves the lossy-match notes
    out. With the offers applied the next build is clean (no note, nothing
    offered) and the planes stay exactly where they were. Unchanged, the
    document offers nothing at all, so opening it does not dirty it."""
    _fresh_worker()
    planes = _smoke_planes()
    first = _reply(_block(20) + planes)
    assert not first.get("selectorUpgrades") and not first.get("diagnostics"), (
        first.get("selectorUpgrades"), first.get("diagnostics"))

    taller = _block(35) + planes
    reply = _reply(taller)
    assert not reply.get("featureErrors") and not reply.get("featureError"), reply.get("featureErrors")
    ups = reply.get("selectorUpgrades") or []
    got = sorted((u["feature"], tuple(u.get("path") or (u["field"],))) for u in ups)
    assert got == [("a1", ("hinge", "edge")), ("a1", ("plane",)),
                   ("n1", ("normalTo", "edge")), ("n1", ("plane",))], ups
    assert all(u.get("refresh") for u in ups), ups
    assert not [d for d in reply.get("diagnostics") or () if d.get("feature_id") in ("a1", "n1")], \
        reply.get("diagnostics")
    built = reply["planes"]
    assert abs(built["a1"]["origin"][2] - 35) < 1e-6 and abs(built["n1"]["origin"][2] - 35) < 1e-6, built

    fixed = _apply_offers(taller, ups)
    again = _reply(fixed)
    assert not again.get("selectorUpgrades") and not again.get("diagnostics"), (
        again.get("selectorUpgrades"), again.get("diagnostics"))
    for k in ("a1", "n1"):
        for part in ("origin", "normal", "xdir"):
            assert _close(again["planes"][k][part], built[k][part], 1e-9), (k, again["planes"][k], built[k])
    # the refreshed cache is the plane as built: a1's own, n1's at its start
    a1 = next(f for f in fixed if f["id"] == "a1")
    n1 = next(f for f in fixed if f["id"] == "n1")
    assert _close(a1["plane"]["origin"], built["a1"]["origin"]) and _close(a1["plane"]["normal"], built["a1"]["normal"]), a1["plane"]
    assert _close(n1["plane"]["origin"], [0, 0, 35]) and _close(n1["plane"]["normal"], [0, 1, 0]), n1["plane"]
    print(PASS, "taller box: hinge.edge, normalTo.edge and both caches refreshed, no note; then clean")


def _filleted(depth, corners):
    """A box 40 wide, `depth` deep, 20 tall, with R5 fillets on the vertical
    edges at `corners`; the fillet's id is fl."""
    pts = [(0, 0), (40, 0), (40, depth), (0, depth)]
    box = [{"id": "s0", "type": "sketch", "plane": "XY", "entities": [
        {"id": f"b{i}", "type": "line", "x1": pts[i][0], "y1": pts[i][1],
         "x2": pts[(i + 1) % 4][0], "y2": pts[(i + 1) % 4][1]} for i in range(4)]},
        {"id": "e0", "type": "extrude", "sketch": "s0", "distance": 20, "operation": "new"}]

    def vert(x, y):
        return lambda e: (e.geom_type.name == "LINE" and abs(e.center().X - x) < 1e-6
                          and abs(e.center().Y - y) < 1e-6 and abs(e.center().Z - 10) < 1e-6)
    return box + [{"id": "fl", "type": "fillet", "radius": 5,
                   "edges": [_fp_edge(box, vert(x, y)) for x, y in corners]}]


def _arc_normal(model, depth):
    """A plane normal to the top fillet arc at the corner (0, 0), halfway
    along, with the cache the world rule makes at its kernel start."""
    isarc = lambda e: (e.geom_type.name == "CIRCLE" and abs(e.center().Z - 20) < 1e-6
                       and e.center().X < 20 and e.center().Y < depth / 2)
    _p, _e, bodies, _pl = _build(model)
    arc = next(e for e in _body(bodies, "body1")["shape"].edges() if isarc(e))
    t0 = _unit(list(arc.tangent_at(0)))
    n1 = _normal("n1", {"kind": "edge", "edge": _fp_edge(model, isarc)}, along=0.5)
    n1["plane"] = {"origin": list(arc.position_at(0)), "normal": t0, "xdir": _unit(_cross([0, 0, 1], t0))}
    return n1


def _suppress_round_trip(model, planes):
    """Build, build with the fillet suppressed (the store leaves it out) and
    apply what that offers, build with it back and apply what that offers,
    build once more: the planes before and at the end, and the suppressed reply."""
    _fresh_worker()
    before = _reply(model + planes)
    supp = _reply([f for f in model if f["id"] != "fl"] + planes)
    planes = _apply_offers(planes, supp.get("selectorUpgrades") or [])
    back = _reply(model + planes)
    planes = _apply_offers(planes, back.get("selectorUpgrades") or [])
    end = _reply(model + planes)
    return before["planes"], end["planes"], supp, end


def test_suppressing_a_fillet_does_not_move_a_plane_for_good():
    """Suppress the fillet a plane's edge came from, apply what the build
    offers, unsuppress: each plane is exactly where it was. A box with R5
    fillets on its four vertical edges, a plane normal to a top fillet arc
    halfway and a Plane at Angle about the top front edge; and a 40 x 20 box
    with one filleted corner, where the arc's fingerprint has one clear
    straight edge to fall on (on the square box it ties, which offered
    nothing). That one was refreshed onto the line and stayed there, silently.
    Now a bind onto another kind of curve is not refreshed and its lossy note
    shows while the fillet is suppressed."""
    square = _filleted(40, [(0, 0), (40, 0), (40, 40), (0, 40)])
    front = lambda e: e.geom_type.name == "LINE" and abs(e.center().Y) < 1e-6 and abs(e.center().Z - 20) < 1e-6
    hinge = _fp_edge(square, front)
    a1 = _angle("a1", {"kind": "edge", "edge": hinge},
                {"plane": _TOP20, "face": {"kind": "face", "by": "nearest",
                                           "point": [20.0, 20.0, 20.0], "body": "body1"}}, angle=30)
    a1["plane"] = _ts_angle_cache(hinge["fp"]["mid"], hinge["fp"]["dir"], [0, 0, 1], 30)
    one = _filleted(20, [(0, 0)])
    for model, planes in ((square, [a1, _arc_normal(square, 40)]), (one, [_arc_normal(one, 20)])):
        before, end, supp, last = _suppress_round_trip(model, planes)
        for k in before:
            for part in ("origin", "normal", "xdir"):
                assert _close(end[k][part], before[k][part], 1e-9), (k, before[k], end[k])
        assert not last.get("selectorUpgrades") and not last.get("diagnostics"), (
            last.get("selectorUpgrades"), last.get("diagnostics"))
        # suppressed, the arc's plane is not quietly somewhere else
        assert not [u for u in supp.get("selectorUpgrades") or () if u["feature"] == "n1"], supp.get("selectorUpgrades")
        assert [d for d in supp.get("diagnostics") or () if d.get("feature_id") == "n1"], supp.get("diagnostics")
    print(PASS, "fillet suppressed and back: both planes exactly where they were; the arc's plane says so meanwhile")


def test_a_reopened_document_with_a_lossy_plane_still_refreshes():
    """Saved at 35 tall with the planes' edges still fingerprinted at 20, and
    reopened in a new worker: the disk checkpoint replays the lossy notes
    without resolving the picks, so the resume must stop at the planes for the
    refresh to be offered and the notes to go."""
    import test_selector_upgrades as U
    doc = _block(35) + _smoke_planes()
    with U._disk_cache():
        _fresh_worker()
        U._build(copy.deepcopy(doc))       # the session that saved it: checkpoints written
        _fresh_worker()                    # app restart, same document
        reply, where = U._quiet(_reply, doc)
        assert where and where[1] == "disk", where
        paths = sorted(tuple(u["path"]) for u in reply.get("selectorUpgrades") or () if u.get("path"))
        assert paths == [("hinge", "edge"), ("normalTo", "edge")], (where, reply.get("selectorUpgrades"))
        assert not reply.get("diagnostics"), reply.get("diagnostics")
    print(PASS, "reopened from a warm checkpoint: the planes' picks are still refreshed, no note")


def test_the_angle_reference_face_binds_the_moved_top_not_the_nearer_wall():
    """The reference face is a point clicked on the top at z 20, 1 mm in from
    the front. At 35 tall the point is inside the body, 1 mm from the front
    wall and 15 mm under the top. The plane still measures from the TOP: its
    normal is +Z turned 30 degrees about the hinge. From the front wall
    (facing -Y) it would lean 30 degrees off -Y instead."""
    _fresh_worker()
    planes = _smoke_planes(face_point=(20.0, 1.0, 20.0))
    reply = _reply(_block(35) + planes)
    a1 = reply["planes"]["a1"]
    x = a1["xdir"]
    assert _close([abs(v) for v in x], [1, 0, 0]), a1
    s30, c30 = 0.5, math.sqrt(3) / 2
    want = [0.0, -s30 * x[0], c30]  # +Z turned about the hinge (x) by 30
    assert _close(a1["normal"], want), (a1, want)
    assert _close(a1["origin"], [20, 0, 35]), a1
    print(PASS, "the reference face is the moved top, not the front wall nearer its point")


# --- Plane Normal to Edge -----------------------------------------------------

def _path_sketch(entities, plane="XY"):
    return {"id": "p1", "type": "sketch", "plane": plane, "entities": copy.deepcopy(entities)}


def _curve(eid):
    return {"kind": "sketchCurve", "sketch": "p1", "entity": eid}


def test_normal_to_a_sketch_line_arc_and_spline():
    """Start and middle of a line, an arc and a spline on XY. The plane's normal
    is the curve's direction there and the sketch's normal (+Z) is its Y."""
    h = math.sqrt(0.5)
    ents = [
        {"id": "ln", "type": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 0},
        # a quarter circle r 10 about the origin, from (10, 0) to (0, 10)
        {"id": "ar", "type": "arc", "x1": 10, "y1": 0, "x2": 0, "y2": 10, "mx": 10 * h, "my": 10 * h},
        # symmetric about x = 10, so its middle is (10, 5) heading +X
        {"id": "sp", "type": "spline", "points": [{"x": 0, "y": 0}, {"x": 10, "y": 5}, {"x": 20, "y": 0}]},
    ]
    cases = [
        ("line", "ln", 0, [0, 0, 0], [1, 0, 0], TOL),
        ("line", "ln", 0.5, [5, 0, 0], [1, 0, 0], TOL),
        ("line", "ln", 1, [10, 0, 0], [1, 0, 0], TOL),
        ("arc", "ar", 0, [10, 0, 0], [0, 1, 0], TOL),
        ("arc", "ar", 0.5, [10 * h, 10 * h, 0], [-h, h, 0], TOL),
        ("spline", "sp", 0, [0, 0, 0], None, TOL),
        # the length is integrated numerically: the middle by length is (10, 5)
        # by symmetry to ~1e-4, and the plane is square to the curve wherever it is
        ("spline", "sp", 0.5, [10, 5, 0], [1, 0, 0], 2e-4),
        ("spline", "sp", 1, [20, 0, 0], None, TOL),
    ]
    for what, eid, s, at, tangent, tol in cases:
        _p, errors, _b, planes = _build([_path_sketch(ents), _normal("n1", _curve(eid), along=s)])
        assert errors == [], (what, s, errors)
        n1 = planes["n1"]
        assert _close(n1["origin"], at, tol), (what, s, n1)
        if tangent is not None:
            assert _close(n1["normal"], tangent, tol), (what, s, n1)
        # Y is the path sketch's normal: X = Y x normal
        assert _close(n1["xdir"], _cross([0, 0, 1], n1["normal"]), 1e-9), (what, s, n1)
    print(PASS, f"{len(cases)} positions on a line, an arc and a spline: on the curve, square to it")


def test_normal_to_a_curve_follows_it_and_a_profile_on_it_builds():
    """The path sketch moves up 8: the plane follows; a profile sketched on the
    plane is square to the path."""
    for z in (0.0, 8.0):
        feats = [
            {"id": "d0", "type": "datumPlane", "plane": "XY", "offset": z},
            dict(_path_sketch([{"id": "ln", "type": "line", "x1": 0, "y1": 0, "x2": 0, "y2": 30}]),
                 planeId="d0"),
            _normal("n1", _curve("ln"), along=0),
            _sketch_on("n1"),
            {"id": "e1", "type": "extrude", "sketch": "s9", "distance": 30, "operation": "new"},
        ]
        _p, errors, bodies, planes = _build(feats)
        assert errors == [], errors
        assert _close(planes["n1"]["origin"], [0, 0, z]), planes["n1"]
        assert _close(planes["n1"]["normal"], [0, 1, 0]), planes["n1"]
        bb = _body(bodies, "body1")["shape"].bounding_box()
        assert abs(bb.min.Y) < TOL and abs(bb.max.Y - 30) < TOL, (bb.min, bb.max)
        assert abs(bb.min.Z - (z - 2)) < TOL and abs(bb.max.Z - (z + 2)) < TOL, (bb.min, bb.max)
    print(PASS, "follows its path sketch, and a profile on it extrudes along the path")


def test_normal_to_a_body_edge_start_middle_end_and_it_follows():
    """A vertical box edge, by:"match": start is the bottom (the fingerprint's
    end 0), Y is world Y on an edge that steep, and the box getting taller
    moves the end-of-edge plane with it."""
    def box(h):
        return [
            {"id": "s0", "type": "sketch", "plane": "XY",
             "entities": [{"type": "rectangle", "width": 10, "height": 10, "x": 0, "y": 0}]},
            {"id": "e0", "type": "extrude", "sketch": "s0", "distance": h, "operation": "new"},
        ]
    def vertical(e):
        c = e.center()
        return e.geom_type.name == "LINE" and abs(c.X - 5) < 1e-6 and abs(c.Y - 5) < 1e-6
    edge = {"kind": "edge", "edge": _fp_edge(box(15), vertical)}
    for h in (15.0, 25.0):
        for s, z in ((0, 0.0), (0.5, h / 2), (1, h)):
            _p, errors, _b, planes = _build(box(h) + [_normal("n1", edge, along=s)])
            assert errors == [], (h, s, errors)
            n1 = planes["n1"]
            assert _close(n1["origin"], [5, 5, z]), (h, s, n1)
            assert _close(n1["normal"], [0, 0, 1]), (h, s, n1)
            assert _close(n1["xdir"], [1, 0, 0]), (h, s, n1)
    print(PASS, "a body edge: start, middle and end, following the body")


def test_normal_to_a_curved_body_edge():
    """The top circle of a cylinder (closed, starts at its seam): the plane
    is square to the circle there and its origin is on the circle."""
    feats = [
        {"id": "s0", "type": "sketch", "plane": "XY",
         "entities": [{"id": "c", "type": "circle", "x": 0, "y": 0, "radius": 8}]},
        {"id": "e0", "type": "extrude", "sketch": "s0", "distance": 5, "operation": "new"},
    ]
    top = _fp_edge(feats, lambda e: e.geom_type.name == "CIRCLE" and abs(e.center().Z - 5) < 1e-6)
    for s in (0, 0.25, 0.5):
        _p, errors, _b, planes = _build(feats + [_normal("n1", {"kind": "edge", "edge": top}, along=s)])
        assert errors == [], errors
        n1 = planes["n1"]
        o = n1["origin"]
        assert abs(math.hypot(o[0], o[1]) - 8) < TOL and abs(o[2] - 5) < TOL, n1
        # square to the circle: the normal is horizontal and perpendicular to the radius
        assert abs(n1["normal"][2]) < TOL and abs(_dot(n1["normal"], [o[0], o[1], 0])) < TOL, n1
    print(PASS, "a circle edge: on the circle, square to it")


def test_position_out_of_range_is_refused():
    for s in (-0.1, 1.5):
        _p, errors, _b, planes = _build([
            _path_sketch([{"id": "ln", "type": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 0}]),
            _normal("n1", _curve("ln"), along=s),
        ])
        mine = _mine(errors, "n1")
        assert len(mine) == 1 and "from 0 (the start) to 1 (the end)" in mine[0]["message"], errors
        assert "n1" not in planes
    print(PASS, "a position outside 0..1: refused, in words")


# --- documents ----------------------------------------------------------------

def test_round_trip_and_resume():
    """Through JSON and back the document builds the same planes, and an
    incremental rebuild that resumes after the planes still reports them."""
    feats = [
        _path_sketch([{"id": "ln", "type": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 0}]),
        _angle("a1", {"kind": "sketchLine", "sketch": "p1", "entity": "ln"}, {"sketch": "p1"}, angle=60, flip=True),
        _normal("n1", _curve("ln"), along=0.25, offset=1),
        _sketch_on("n1"),
    ]
    _p, errors, _b, first = _build(feats)
    assert errors == [], errors
    back = json.loads(json.dumps(feats))
    assert back == feats
    _p, errors, _b, again = _build(back)
    assert errors == [] and again == first, (errors, again, first)
    _p, errors, _b, warm = _build(back, cached=True)
    edited = copy.deepcopy(back)
    edited[-1]["entities"][0]["width"] = 6
    _p, errors2, _b, warm2 = _build(edited, cached=True)
    assert errors == [] and errors2 == [] and warm == first and warm2 == first, (warm, warm2)
    print(PASS, "JSON round trip and an incremental rebuild give the same planes")


def test_a_document_with_no_body_still_reports_the_planes():
    """Sketches and planes only: the reply has no body, and it used to drop
    `planes` with it, so a plane at an angle to a sketch line, or normal to a
    sketch curve, stayed DRAWN at its cache while everything on it was built at
    the real placement."""
    import server
    doc = {"parameters": {}, "features": [
        _path_sketch([{"id": "ln", "type": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 0}]),
        _angle("a1", {"kind": "sketchLine", "sketch": "p1", "entity": "ln"}, {"sketch": "p1"}, angle=30),
        _normal("n1", _curve("ln"), along=0.5),
    ]}
    out = server._rebuild_job(doc, 0.1)
    assert out.get("bodies") == [], out
    assert set(out.get("planes", {})) == {"a1", "n1"}, out
    assert _close(out["planes"]["n1"]["origin"], [5, 0, 0]), out["planes"]
    print(PASS, "a document with no body still reports its re-derived planes")


def test_an_ordinary_datum_plane_is_unchanged():
    """Every datum saved before these has no hinge or normalTo: it builds as
    it always did, and is absent from `planes` unless face-anchored."""
    _p, errors, bodies, planes = _build([
        {"id": "d1", "type": "datumPlane", "plane": "XY", "offset": 12},
        _sketch_on("d1"),
        {"id": "e1", "type": "extrude", "sketch": "s9", "distance": 2, "operation": "new"},
    ])
    assert errors == [] and planes == {}, (errors, planes)
    bb = _body(bodies, "body1")["shape"].bounding_box()
    assert (round(bb.min.Z, 9), round(bb.max.Z, 9)) == (12.0, 14.0)
    print(PASS, "an ordinary datum plane builds as before")


def main():
    print("Plane at Angle / Plane Normal to Edge")
    test_dougs_case_square_to_the_slope_through_its_edge()
    test_square_to_the_offset_datum_through_a_line_on_its_sketch()
    test_angle_flip_and_offset()
    test_angle_from_a_parameter()
    test_angle_plane_follows_the_sketch_line()
    test_angle_plane_follows_the_body_edge()
    test_a_line_that_pierces_the_reference_is_refused()
    test_unresolvable_references_are_coded_errors()
    test_a_drifted_edge_says_so_on_the_plane()
    test_a_body_edge_that_leans_the_other_way_keeps_the_planes_side()
    test_a_normal_plane_does_not_spin_when_its_edge_steepens()
    test_a_normal_plane_carried_round_a_curved_edge_stays_upright()
    test_a_normal_plane_keeps_its_start_when_the_edge_moves_or_grows_far()
    test_a_plane_made_before_these_rules_rebuilds_as_it_was_made()
    test_a_normal_plane_on_a_turned_arc_keeps_its_start()
    test_a_planes_edge_picks_and_cache_are_refreshed_and_the_note_goes()
    test_a_normal_plane_unsure_of_its_start_says_so_and_is_not_refreshed()
    test_the_angle_reference_face_binds_the_moved_top_not_the_nearer_wall()
    test_a_reopened_document_with_a_lossy_plane_still_refreshes()
    test_suppressing_a_fillet_does_not_move_a_plane_for_good()
    test_normal_to_a_sketch_line_arc_and_spline()
    test_normal_to_a_curve_follows_it_and_a_profile_on_it_builds()
    test_normal_to_a_body_edge_start_middle_end_and_it_follows()
    test_normal_to_a_curved_body_edge()
    test_position_out_of_range_is_refused()
    test_round_trip_and_resume()
    test_a_document_with_no_body_still_reports_the_planes()
    test_an_ordinary_datum_plane_is_unchanged()
    print("ALL PASS")


if __name__ == "__main__":
    main()
