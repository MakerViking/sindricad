"""Sweep along a picked chain of body edges that does NOT lie in a plane.

Beta tester Doug: "Select existing non-planar geometry edges for a sweep the
same way you can for a bevel or fillet. For example the stiffening rib around
the edge of the sanding disc dust extractor has compound curves, and using
planar sketches resulted in inaccurate following of the contour."

The part here is that kind of shroud: a 120 x 80 block with r15 corners whose
top is dished by an R200 sphere, so the rim rises and falls 7 mm as it goes
round (nine edges: circle arcs on the sides, B-splines round the corners, all
tangent to each other). A 4 x 5 mm rib is swept round the whole rim, the way
the app stores it: each rim edge clicked (a by:"nearest" point), turned into
the by:"match" reference the app saves (the `query` op), in the order the
tangent chain hands them over, which is not the order they run round the rim.

WHAT THESE TESTS ARE FOR. Before this, the kernel's corrected Frenet frame
could not close a sweep round a rim like this: the frame comes back to the
seam turned against where it started, both transitions came back INVALID, and
the whole sweep was refused as "too large for the path's corners". A volume
check alone does not see a rib that is in the wrong place, so the rib is
checked against the rim itself, point by point.

Run:  uv run python test_sweep_rim.py
"""

import math
import os

os.environ.setdefault("SINDRI_DISK_CACHE", "0")

import builder
from builder import query_geometry, rebuild

# The rib's cross section, drawn on the YZ plane where the rim crosses it at
# y = -40: it straddles the wall, RIB_IN into it and RIB_OUT out past it,
# RIB_DOWN below the rim and RIB_UP above it.
RIB_IN, RIB_OUT, RIB_DOWN, RIB_UP = 2.0, 2.0, 3.0, 2.0
RIB_AREA = (RIB_IN + RIB_OUT) * (RIB_DOWN + RIB_UP)


def _rounded_rect(w, h, r):
    hw, hh = w / 2, h / 2

    def line(x1, y1, x2, y2):
        return {"type": "line", "x1": x1, "y1": y1, "x2": x2, "y2": y2}

    def arc(cx, cy, a0):
        p = lambda a: (cx + r * math.cos(math.radians(a)), cy + r * math.sin(math.radians(a)))
        (x1, y1), (mx, my), (x2, y2) = p(a0), p(a0 + 45), p(a0 + 90)
        return {"type": "arc", "x1": x1, "y1": y1, "mx": mx, "my": my, "x2": x2, "y2": y2}

    return [line(-hw + r, -hh, hw - r, -hh), arc(hw - r, -hh + r, -90),
            line(hw, -hh + r, hw, hh - r), arc(hw - r, hh - r, 0),
            line(hw - r, hh, -hw + r, hh), arc(-hw + r, hh - r, 90),
            line(-hw, hh - r, -hw, -hh + r), arc(-hw + r, -hh + r, 180)]


def _shroud(sphere_r=200.0, dish_depth=15.0):
    """The shroud's features: the block, the sphere, the sphere cut from it."""
    return [
        {"id": "s", "type": "sketch", "plane": "XY", "entities": _rounded_rect(120, 80, 15)},
        {"id": "e", "type": "extrude", "sketch": "s", "distance": 50, "operation": "new"},
        {"id": "sp", "type": "sphere", "radius": sphere_r, "x": 0, "y": 0,
         "z": 50 + sphere_r - dish_depth},
        {"id": "c", "type": "combine", "operation": "cut", "target": "body1", "tools": ["body2"]},
    ]


def _rim_z(sphere_r, dish_depth, x, y):
    """Height of the dished top at (x, y): the sphere's lower surface."""
    return 50 + sphere_r - dish_depth - math.sqrt(sphere_r ** 2 - x * x - y * y)


def _profile(z0):
    """The rib section on the YZ plane (sketch x -> world Y, sketch y -> Z)."""
    return {"id": "prof", "type": "sketch", "plane": "YZ", "entities": [
        {"type": "rectangle", "x": -40 + (RIB_IN - RIB_OUT) / 2, "y": z0 + (RIB_UP - RIB_DOWN) / 2,
         "width": RIB_IN + RIB_OUT, "height": RIB_DOWN + RIB_UP}]}


def _rim_edges(features):
    """The rim's edges on the built shroud: every edge of the dished top that
    the side walls meet, i.e. the edges above the block's straight part."""
    _p, err, bodies = rebuild({"parameters": {}, "features": features})
    assert not err, err
    shape = bodies[0]["shape"]
    rim = [e for e in shape.edges() if min(v.Z for v in e.vertices()) > 30]
    # The dish has a seam up there too: keep only the edges that lie on the
    # walls' outline.
    def on_wall(p):
        cx = max(-45.0, min(45.0, p.X))
        cy = max(-25.0, min(25.0, p.Y))
        return abs(math.hypot(p.X - cx, p.Y - cy) - 15.0) < 1e-3
    rim = [e for e in rim if all(on_wall(e.position_at(k / 4)) for k in range(5))]
    return shape, rim


def _app_selectors(features, rim):
    """Each rim edge as the app stores it: clicked at its middle (by:"nearest"),
    then authored into a by:"match" reference by the `query` op. Shuffled out of
    rim order, the way a tangent chain grows outwards from the edge clicked."""
    order = list(range(len(rim)))
    order = order[len(order) // 2:] + order[: len(order) // 2][::-1]
    sels = []
    for i in order:
        mid = rim[i].position_at(0.5)
        q = query_geometry({"parameters": {}, "features": features},
                           [{"kind": "edge", "body": "body1",
                             "sel": {"kind": "edge", "by": "nearest", "point": [mid.X, mid.Y, mid.Z],
                                     "body": "body1"}}], prefix=True)["results"][0]
        assert q["ok"], q
        sel = {**q["entities"][0]["sel"], "body": q["entities"][0]["body"]}
        assert sel["by"] == "match", "a click must never be stored as a point"
        sels.append(sel)
    return sels


def _rib(bodies):
    """The rib: the body that is not the shroud."""
    assert len(bodies) == 2, f"shroud + rib expected, got {len(bodies)} bodies"
    return min((b["shape"] for b in bodies), key=lambda s: s.volume)


def _check_rib_follows_rim(rib, rim, label):
    """The rib has to RIDE the rim all the way round: the rim curve lies inside
    it at every sample (in the section, not on its surface), a point just above
    the rim and just outside the wall is in the rib, and no part of the rib
    strays further from the rim than the section reaches."""
    reach = math.hypot(max(RIB_IN, RIB_OUT), max(RIB_DOWN, RIB_UP))
    worst_in, n = 0, 0
    for e in rim:
        for k in range(11):
            p = e.position_at(k / 10)
            cx = max(-45.0, min(45.0, p.X))
            cy = max(-25.0, min(25.0, p.Y))
            out = builder.Vector(p.X - cx, p.Y - cy, 0).normalized()
            n += 1
            for probe in (p, p + out * (RIB_OUT / 2) + builder.Vector(0, 0, RIB_UP / 2),
                          p - out * (RIB_IN / 2) - builder.Vector(0, 0, RIB_DOWN / 2)):
                if not rib.is_inside(probe):
                    worst_in += 1
    assert worst_in == 0, f"{label}: the rib missed the rim at {worst_in} of {3 * n} probes"
    from build123d import Compound
    rim_c = Compound(rim)
    far = max(rim_c.distance_to(v) for v in rib.vertices())
    for e in rib.edges():
        for k in range(9):
            far = max(far, rim_c.distance_to(e.position_at(k / 8)))
    assert far <= reach + 0.05, (
        f"{label}: part of the rib sits {far:.3f} mm from the rim, more than the "
        f"section's own reach of {reach:.3f} mm")
    return far


def test_rib_round_a_dished_rim():
    """The whole rim, closed, one rib: valid, in place, and the volume Pappus
    says (the section's area times the length its centre travels)."""
    feats = _shroud()
    shape, rim = _rim_edges(feats)
    assert len(rim) >= 8, f"the rim should be the 8+ edges round the dish, got {len(rim)}"
    zs = [e.position_at(k / 4).Z for e in rim for k in range(5)]
    assert max(zs) - min(zs) > 5, f"the rim must not be flat for this test, z {min(zs)}..{max(zs)}"
    sels = _app_selectors(feats, rim)
    z0 = _rim_z(200, 15, 0, -40)
    doc = {"parameters": {}, "features": feats + [
        _profile(z0),
        {"id": "sw", "type": "sweep", "profile": "prof", "operation": "new", "pathEdges": sels},
    ]}
    diag = []
    _p, err, bodies = rebuild(doc, diagnostics=diag)
    assert not err, err
    pieces = [d for d in diag if "disconnected pieces" in (d.get("reason") or "")]
    assert not pieces, f"the rim edges did not form one path: {pieces}"
    rib = _rib(bodies)
    assert rib.is_valid, "the rib is not a valid solid"
    rim_len = sum(e.length for e in rim)
    # The section's centre sits (RIB_OUT - RIB_IN)/2 = 0 out from the wall, so
    # its path is the rim's own length; a corner adds nothing either way.
    nominal = RIB_AREA * rim_len
    assert abs(rib.volume - nominal) / nominal < 0.02, (
        f"rib volume {rib.volume:.2f}, expected about {nominal:.2f} ({RIB_AREA} mm2 x {rim_len:.2f} mm)")
    far = _check_rib_follows_rim(rib, rim, "R200 dish")
    print(f"  rib round a dished rim OK: {len(rim)} edges, {rim_len:.2f} mm, rise "
          f"{max(zs) - min(zs):.2f} mm, rib {rib.volume:.2f} mm3 (nominal {nominal:.2f}), "
          f"furthest {far:.3f} mm from the rim")


def test_rib_follows_the_rim_when_the_dish_changes():
    """The references are edges, never indices: deepen and widen the dish and
    the same stored references must still go round the new rim."""
    feats = _shroud()
    _shape, rim = _rim_edges(feats)
    sels = _app_selectors(feats, rim)
    for sphere_r, depth in ((200.0, 15.0), (260.0, 18.0)):
        moved = _shroud(sphere_r, depth)
        _s, rim2 = _rim_edges(moved)
        z0 = _rim_z(sphere_r, depth, 0, -40)
        doc = {"parameters": {}, "features": moved + [
            _profile(z0),
            {"id": "sw", "type": "sweep", "profile": "prof", "operation": "new", "pathEdges": sels},
        ]}
        diag = []
        _p, err, bodies = rebuild(doc, diagnostics=diag)
        assert not err, f"R{sphere_r}: {err}"
        pieces = [d for d in diag if "disconnected pieces" in (d.get("reason") or "")]
        assert not pieces, f"R{sphere_r}: the rim edges did not form one path: {pieces}"
        rib = _rib(bodies)
        assert rib.is_valid
        _check_rib_follows_rim(rib, rim2, f"R{sphere_r} dish")
    print("  the stored rim references follow a changed dish")


def test_rib_joins_the_shroud():
    """Join, the way a stiffening rib is meant: one valid body, bigger than the
    shroud by the part of the rib outside it."""
    feats = _shroud()
    _shape, rim = _rim_edges(feats)
    sels = _app_selectors(feats, rim)
    z0 = _rim_z(200, 15, 0, -40)
    base_vol = _shape.volume
    doc = {"parameters": {}, "features": feats + [
        _profile(z0),
        {"id": "sw", "type": "sweep", "profile": "prof", "operation": "join", "pathEdges": sels},
    ]}
    _p, err, bodies = rebuild(doc)
    assert not err, err
    assert len(bodies) == 1, f"the rib should join the shroud, got {len(bodies)} bodies"
    joined = bodies[0]["shape"]
    assert joined.is_valid
    added = joined.volume - base_vol
    # Outside the wall the rib is RIB_OUT wide; above the dish inside the wall
    # it is RIB_IN wide by RIB_UP tall. Neither half is exact round the corners,
    # so the band is generous; zero or the whole rib would both be wrong.
    assert 0.3 * RIB_AREA * 377 < added < 0.9 * RIB_AREA * 377, f"join added {added:.2f} mm3"
    print(f"  rib joined: shroud {base_vol:.1f} -> {joined.volume:.1f} mm3")


def test_sweeps_that_built_before_build_the_same():
    """Older documents rebuild identically: the discrete trihedron is only ever
    tried when the corrected Frenet frame gave no valid solid. An open chain
    round part of the same rim, and a flat closed rim, never reach it."""
    calls = []
    real = builder._sweep_discrete
    builder._sweep_discrete = lambda *a, **k: calls.append(1) or real(*a, **k)
    try:
        flat = [
            {"id": "s", "type": "sketch", "plane": "XY", "entities": _rounded_rect(120, 80, 15)},
            {"id": "e", "type": "extrude", "sketch": "s", "distance": 50, "operation": "new"},
        ]
        _p, err, bodies = rebuild({"parameters": {}, "features": flat})
        top = [e for e in bodies[0]["shape"].edges() if min(v.Z for v in e.vertices()) > 49.99]
        sels = [{"kind": "edge", "by": "nearest", "point": list(tuple(e.position_at(0.5)))}
                for e in top]
        doc = {"parameters": {}, "features": flat + [
            _profile(50.0),
            {"id": "sw", "type": "sweep", "profile": "prof", "operation": "new", "pathEdges": sels}]}
        _p, err, bodies = rebuild(doc)
        assert not err, err
        flat_rib = _rib(bodies)
        assert flat_rib.is_valid
        feats = _shroud()
        _shape, rim = _rim_edges(feats)
        # three edges from the middle of the long side round the corner
        start = min(rim, key=lambda e: e.distance_to(builder.Vector(30, -40, 45)))
        chain, cur = [start], start
        while len(chain) < 3:
            nxt = min((e for e in rim if e not in chain),
                      key=lambda e: min((v - w).length for v in [e.start_point(), e.end_point()]
                                        for w in [cur.start_point(), cur.end_point()]))
            chain.append(nxt)
            cur = nxt
        sels = [{"kind": "edge", "by": "nearest", "point": list(tuple(e.position_at(0.5)))}
                for e in chain]
        # an r1.5 circle drawn square to the chain at one of its ends
        from build123d import Wire
        wire = Wire.combine(chain, tol=1e-5)[0]
        o, t = wire.start_point(), wire.tangent_at(0)
        x = builder.Vector(0, 0, 1).cross(t).normalized()
        plane = {"origin": list(tuple(o)), "normal": list(tuple(t)), "xdir": list(tuple(x))}
        doc = {"parameters": {}, "features": feats + [
            {"id": "p", "type": "sketch", "plane": plane, "entities": [{"type": "circle", "radius": 1.5}]},
            {"id": "sw", "type": "sweep", "profile": "p", "operation": "new", "pathEdges": sels}]}
        _p, err, bodies = rebuild(doc)
        assert not err, err
        pipe = _rib(bodies)
        want = math.pi * 1.5 ** 2 * wire.length
        assert pipe.is_valid and abs(pipe.volume - want) / want < 0.01, (pipe.volume, want)
    finally:
        builder._sweep_discrete = real
    assert not calls, "a sweep the corrected Frenet frame builds reached the fallback"
    print(f"  flat rim and open chain never reach the fallback (flat rib {flat_rib.volume:.2f} mm3, "
          f"open pipe {pipe.volume:.2f} mm3 of {want:.2f})")


def test_a_rib_too_big_for_the_corners_is_refused():
    """A section far bigger than the r15 corners cannot go round them: refused
    in words, and no body is added for it."""
    feats = _shroud()
    _shape, rim = _rim_edges(feats)
    sels = [{"kind": "edge", "by": "nearest", "point": list(tuple(e.position_at(0.5)))}
            for e in rim]
    z0 = _rim_z(200, 15, 0, -40)
    big = {"id": "prof", "type": "sketch", "plane": "YZ", "entities": [
        {"type": "rectangle", "x": -40, "y": z0, "width": 50, "height": 6}]}
    doc = {"parameters": {}, "features": feats + [
        big, {"id": "sw", "type": "sweep", "profile": "prof", "operation": "new", "pathEdges": sels}]}
    _p, err, bodies = rebuild(doc)
    assert err, "a 50 mm section round r15 corners must be refused, not built"
    assert len(bodies) == 1, f"a refused sweep must add no body, got {len(bodies)}"
    msg = str(err[0])
    assert "Sweep could not build a solid" in msg, msg
    print(f"  oversized rib refused: {msg[:120]}...")


def test_two_picks_on_one_edge_are_reported():
    """Two path picks that find the SAME edge leave the path an edge short.
    The list keeps the edge once, so the sweep says so in its diagnostics
    instead of following part of the rim with nothing to explain it."""
    feats = _shroud()
    _shape, rim = _rim_edges(feats)
    sels = _app_selectors(feats, rim)
    z0 = _rim_z(200, 15, 0, -40)
    doc = {"parameters": {}, "features": feats + [
        _profile(z0),
        {"id": "sw", "type": "sweep", "profile": "prof", "operation": "new",
         "pathEdges": sels + [dict(sels[0])]},
    ]}
    diag = []
    rebuild(doc, diagnostics=diag)
    said = [d["reason"] for d in diag if d.get("feature_id") == "sw"]
    assert any("1 of the 10 path edges" in r and "follows 9" in r for r in said), said
    # and the same rim picked once each says nothing of the kind
    clean = {"parameters": {}, "features": feats + [
        _profile(z0),
        {"id": "sw", "type": "sweep", "profile": "prof", "operation": "new", "pathEdges": sels},
    ]}
    diag = []
    rebuild(clean, diagnostics=diag)
    assert not any("find the same edge" in d["reason"] for d in diag), diag
    # A pick on a corner of the rim is dropped as merged into its neighbours:
    # the path is short a pick there too, but no two picks share an edge, so
    # that is not claimed (the pick's own note says what happened).
    v = rim[0].vertices()[0]
    corner = {"kind": "edge", "by": "nearest", "point": [v.X, v.Y, v.Z], "body": "body1"}
    dropped = {"parameters": {}, "features": feats + [
        _profile(z0),
        {"id": "sw", "type": "sweep", "profile": "prof", "operation": "new",
         "pathEdges": sels + [corner]},
    ]}
    diag = []
    rebuild(dropped, diagnostics=diag)
    reasons = [d["reason"] for d in diag if d.get("feature_id") == "sw"]
    assert any(r.startswith("An edge picked here is no longer there") for r in reasons), reasons
    assert not any("find the same edge" in r for r in reasons), reasons
    print(f"  duplicate pick reported: {said[0][:90]}...")


def test_a_pick_a_face_already_covers_is_not_a_lost_edge():
    """The duplicate note is for two ONE-edge picks on one edge, the path then
    short an edge. A face's edges plus one of them again loses nothing, in
    either order; a one-edge chain and the pick it is still is a duplicate,
    in either order."""
    import geom_select as gs
    feats = _shroud()
    shape, rim = _rim_edges(feats)
    sels = _app_selectors(feats, rim)
    z0 = _rim_z(200, 15, 0, -40)
    top = max((f for f in shape.faces() if any(e.is_same(rim[0]) for e in f.edges())),
              key=lambda f: f.center().Z)
    face_pick = {"kind": "edge", "by": "ofFace", "face": gs.face_fingerprint(top, shape), "body": "body1"}
    chain = {"kind": "edge", "by": "tangentChain", "seed": sels[0]["fp"], "body": "body1"}
    assert len(gs.resolve_edges(shape, face_pick)) > 1, "the face pick should stand for several edges"
    assert len(gs.resolve_edges(shape, chain)) == 1, "this chain is the one edge it was seeded on"

    def said(path):
        doc = {"parameters": {}, "features": feats + [
            _profile(z0),
            {"id": "sw", "type": "sweep", "profile": "prof", "operation": "new", "pathEdges": path}]}
        diag = []
        rebuild(doc, diagnostics=diag)
        return [d["reason"] for d in diag if d.get("feature_id") == "sw" and "find the same edge" in d["reason"]]

    assert said([face_pick, sels[0]]) == [], "a face's edges then one of them: nothing lost"
    assert said([sels[0], face_pick]) == [], "one edge then its face: nothing lost"
    assert len(said([chain, sels[0]])) == 1, "a one-edge chain and its own pick are two picks on one edge"
    assert len(said([sels[0], chain])) == 1, "the same, the other way round"
    print("  a face's edges plus one of them again: no duplicate note, either order")


def _filleted_box(height):
    """Thomas's repro: a 40 x 40 box `height` tall, R5 on its 4 vertical edges
    (picked as the app stores picks), so the top rim is 8 edges."""
    feats = [
        {"id": "s", "type": "sketch", "plane": "XY", "entities": [
            {"type": "rectangle", "x": 0, "y": 0, "width": 40, "height": 40}]},
        {"id": "e", "type": "extrude", "sketch": "s", "distance": height, "operation": "new"},
    ]
    corners = [(x, y) for x in (-20, 20) for y in (-20, 20)]
    q = query_geometry({"parameters": {}, "features": feats},
                       [{"kind": "edge", "body": "body1",
                         "sel": {"kind": "edge", "by": "nearest", "point": [x, y, height / 2], "body": "body1"}}
                        for x, y in corners], prefix=True)["results"]
    edges = [{**r["entities"][0]["sel"], "body": "body1"} for r in q]
    return feats + [{"id": "fl", "type": "fillet", "radius": 5, "edges": edges}]


def test_a_path_follows_an_upstream_edit_without_staying_amber():
    """Raise the box under a sweep round its top rim: every path pick is offered
    a refresh in the reply that resolved it, no lossy note reaches that reply,
    and once the refresh lands the next build says nothing and builds the same
    rib. The path picks were never offered one (pathEdges was not a refreshable
    field), so the sweep stayed amber with 8 notes on every rebuild."""
    import copy
    import server
    from geom_select import REASON_MARGINAL, resolve_edges

    def reply(features):
        r = server._rebuild_job({"parameters": {}, "features": features}, 0.1)
        assert "error" not in r, r.get("error")
        return r

    def notes(r):
        return [d for d in r.get("diagnostics") or () if d.get("feature_id") == "sw"]

    def profile(z):  # a circle across the front top edge, at its middle
        return {"id": "prof", "type": "sketch", "plane": "YZ", "entities": [
            {"type": "circle", "radius": 1, "x": -20, "y": z}]}

    base = _filleted_box(20)
    _p, err, bodies = rebuild({"parameters": {}, "features": base})
    assert not err, err
    top = [e for e in bodies[0]["shape"].edges() if min(v.Z for v in e.vertices()) > 19.99]
    assert len(top) == 8, f"the top rim should be 8 edges, got {len(top)}"
    path = []
    for e in top:
        m = e.position_at(0.5)
        r = query_geometry({"parameters": {}, "features": base},
                           [{"kind": "edge", "body": "body1",
                             "sel": {"kind": "edge", "by": "nearest", "point": [m.X, m.Y, m.Z], "body": "body1"}}],
                           prefix=True)["results"][0]
        path.append({**r["entities"][0]["sel"], "body": "body1"})
    sweep = {"id": "sw", "type": "sweep", "profile": "prof", "operation": "join",
             "joinTouchingOnly": True, "pathEdges": path}
    first = reply(base + [profile(20), sweep])
    assert not notes(first), notes(first)

    taller = _filleted_box(30)
    taller[-1]["edges"] = base[-1]["edges"]  # the saved fillet picks, as the document holds them
    doc = taller + [profile(30), copy.deepcopy(sweep)]
    r1 = reply(doc)
    offers = [u for u in r1.get("selectorUpgrades") or ()
              if u.get("feature") == "sw" and u.get("field") == "pathEdges" and u.get("refresh")]
    assert sorted(u["index"] for u in offers) == list(range(8)), r1.get("selectorUpgrades")
    assert [d for d in notes(r1) if d.get("reason") == REASON_MARGINAL] == [], notes(r1)
    assert all(u["fp"].get("radius_distinct") or u["fp"].get("curve") == "line" for u in offers), offers

    # what the store does with a refresh: same selector, the new fingerprint
    fixed = copy.deepcopy(doc)
    sw = next(f for f in fixed if f["id"] == "sw")
    for u in offers:
        assert sw["pathEdges"][u["index"]]["fp"] == u["old"]
        sw["pathEdges"][u["index"]]["fp"] = u["fp"]
    for u in [u for u in r1.get("selectorUpgrades") or () if u.get("feature") == "fl"]:
        fl = next(f for f in fixed if f["id"] == "fl")
        fl["edges"][u["index"]]["fp"] = u["fp"]
    r2 = reply(fixed)
    assert not notes(r2), notes(r2)
    assert not [u for u in r2.get("selectorUpgrades") or () if u.get("feature") == "sw"], r2.get("selectorUpgrades")

    # each refreshed reference binds the very edge the stale one did
    _p, err_a, before = rebuild({"parameters": {}, "features": doc})
    _p, err_b, after = rebuild({"parameters": {}, "features": fixed})
    assert not err_a and not err_b, (err_a, err_b)
    assert abs(before[0]["shape"].volume - after[0]["shape"].volume) < 1e-6 * before[0]["shape"].volume
    _p, _e, under = rebuild({"parameters": {}, "features": taller})
    shape = under[0]["shape"]
    for old, new in zip(next(f for f in doc if f["id"] == "sw")["pathEdges"], sw["pathEdges"]):
        a, = resolve_edges(shape, copy.deepcopy(old))
        b, = resolve_edges(shape, copy.deepcopy(new))
        assert a.is_same(b), "a refresh must keep the edge the path followed"
    print(f"  raised box: {len(offers)} path picks refreshed, quiet after, volume {after[0]['shape'].volume:.1f}")


def test_a_suppressed_fillet_does_not_rewrite_the_path():
    """Suppress the fillet under a sweep round the rim, then bring it back. With
    the fillet gone the arc picks land on the lines beside them; refreshing
    them there made the change permanent, and the rib came back as one 30 mm
    piece of the rim (94 mm3 of 413). No path pick may be rewritten while the
    sweep says its path lost edges, or onto an edge another pick has, or onto
    another kind of edge; restored, the rib is whole again."""
    import copy
    import server
    W, D, HT = 40, 30, 20
    base = [
        {"id": "s", "type": "sketch", "plane": "XY", "entities": [
            {"type": "rectangle", "x": 0, "y": 0, "width": W, "height": D}]},
        {"id": "e", "type": "extrude", "sketch": "s", "distance": HT, "operation": "new"},
    ]

    def picks(doc, pts):
        q = query_geometry({"parameters": {}, "features": doc},
                           [{"kind": "edge", "body": "body1",
                             "sel": {"kind": "edge", "by": "nearest", "point": list(p), "body": "body1"}}
                            for p in pts], prefix=True)["results"]
        return [{**r["entities"][0]["sel"], "body": "body1"} for r in q]

    fl = {"id": "fl", "type": "fillet", "radius": 5,
          "edges": picks(base, [(x, y, HT / 2) for x in (-W / 2, W / 2) for y in (-D / 2, D / 2)])}
    A = base + [fl]
    _p, err, bodies = rebuild({"parameters": {}, "features": A})
    assert not err, err
    top = [e for e in bodies[0]["shape"].edges() if min(v.Z for v in e.vertices()) > HT - 0.01]
    assert len(top) == 8
    prof = {"id": "prof", "type": "sketch", "plane": "YZ", "entities": [
        {"type": "circle", "radius": 1, "x": -D / 2, "y": HT}]}
    sw = {"id": "sw", "type": "sweep", "profile": "prof", "operation": "new", "joinTouchingOnly": True,
          "pathEdges": picks(A, [tuple(e.position_at(0.5)) for e in top])}

    def rib(features):
        _p, err, bs = rebuild({"parameters": {}, "features": features})
        assert not err and len(bs) == 2, (err, len(bs))
        return min(b["shape"].volume for b in bs)

    whole = rib(A + [prof, copy.deepcopy(sw)])
    suppressed = base + [prof, copy.deepcopy(sw)]
    r = server._rebuild_job({"parameters": {}, "features": suppressed}, 0.1)
    offers = [u for u in r.get("selectorUpgrades") or () if u.get("feature") == "sw"]
    assert offers == [], f"no path pick may be rewritten while the fillet is away: {offers}"
    back = copy.deepcopy(sw)
    for u in offers:  # what the store would land (nothing, now)
        back["pathEdges"][u["index"]]["fp"] = u["fp"]
    restored = rib(A + [prof, back])
    assert abs(restored - whole) < 1e-6 * whole, f"the rib came back as {restored:.1f} mm3 of {whole:.1f}"
    print(f"  fillet suppressed and restored: rib {restored:.1f} mm3 of {whole:.1f}, nothing rewritten")


if __name__ == "__main__":
    test_rib_round_a_dished_rim()
    test_rib_follows_the_rim_when_the_dish_changes()
    test_rib_joins_the_shroud()
    test_sweeps_that_built_before_build_the_same()
    test_a_rib_too_big_for_the_corners_is_refused()
    test_two_picks_on_one_edge_are_reported()
    test_a_pick_a_face_already_covers_is_not_a_lost_edge()
    test_a_path_follows_an_upstream_edit_without_staying_amber()
    test_a_suppressed_fillet_does_not_rewrite_the_path()
    print("ALL PASS")
