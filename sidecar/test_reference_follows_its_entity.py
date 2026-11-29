"""A saved by:"match" reference stays on the face or edge it was made on.

The live discovery sweep (round 3) found references that moved to ANOTHER face
or edge after an ordinary edit, with no chip, and the marginal-match refresh
then saved the wrong one over the reference, so putting the dimension back did
not repair it. Every scenario here enters the way the app does: the pick is
authored through the server's `query` (src/features/authorMatch.ts), the build
is the server's `rebuild`, its `selectorUpgrades` are applied the way the store
applies them, and the oracles are geometry: exact volume, box, solids and
validity (`massProperties`), what each reference binds on the timeline prefix
(`query`), and which faces a fillet rounded (their areas).

  * a press/pull on a boss top stays on the boss when the boss gets taller,
    instead of moving to the plate top 2 mm from where the boss top used to be
  * a fillet on a plate's top edges stays on the top when the plate gets
    thicker, instead of the bottom edges (nearer to the old midpoints); also on
    a document saved before edge fingerprints knew their side of the body
  * a fillet on a moved body's edge stays on it when the move grows
  * a nearest face pick that no longer lies on any face is not hardened into a
    fingerprint of whatever face is nearest to it now
  * a lookalike far away does not take a reference whose face changed area a
    little (the guard on the boss fix, from a real document)

Run: SINDRI_DISK_CACHE=0 uv run python test_reference_follows_its_entity.py
"""

import copy
import os
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import server  # noqa: E402

VOL_TOL = 1e-2


# --- the server, the way the app calls it --------------------------------------


def rebuild(features):
    reply = server._rebuild_job({"parameters": {}, "features": copy.deepcopy(features)}, 0.1)
    assert "error" not in reply, reply.get("error")
    return reply


def errors_of(reply):
    errs = reply.get("featureErrors") or ([reply["featureError"]] if reply.get("featureError") else [])
    return [(e.get("feature_id"), e.get("message")) for e in errs]


def query(features, items):
    res = server._query_job({"parameters": {}, "features": copy.deepcopy(features)}, items, prefix=True)
    assert "error" not in res, res
    return res["results"]


def mass(features):
    res = server._mass_properties_job({"parameters": {}, "features": copy.deepcopy(features)}, None, True)
    return {b["id"]: b for b in res["bodies"] if b.get("measured")}


def author(features, before, kind, body, point):
    """What a tool stores for a click: the by:"match" fingerprint the sidecar
    gives for the point, on the timeline as it stands before the new feature."""
    idx = next((i for i, f in enumerate(features) if f["id"] == before), len(features))
    pre = features[:idx]
    r = query(pre, [{"kind": kind, "body": body, "sel": {"kind": kind, "by": "nearest", "point": point}}])[0]
    assert r["ok"], r
    ent = r["entities"][0]
    return {**ent["sel"], "body": ent["body"]}


def apply_upgrades(features, reply):
    """The store's maybeApplySelectorUpgrades: a refresh swaps the fingerprint,
    an upgrade replaces the point pick."""
    out = copy.deepcopy(features)
    for u in reply.get("selectorUpgrades") or ():
        f = next(x for x in out if x["id"] == u["feature"])
        v = f[u["field"]]
        cur = v[u["index"]] if "index" in u else v
        if u.get("refresh"):
            assert cur.get("by") == "match" and cur.get("fp") == u["old"], (cur, u)
            nxt = {**cur, "fp": u["fp"]}
        else:
            assert cur.get("by") == "nearest" and cur.get("point") == u["point"], (cur, u)
            nxt = {"kind": u["kind"], "by": "match", "fp": u["fp"]}
            body = u.get("body") or cur.get("body")
            if body:
                nxt["body"] = body
        if "index" in u:
            v[u["index"]] = nxt
        else:
            f[u["field"]] = nxt
    return out


def build_settled(features):
    """Rebuild and apply what the reply offers until it offers nothing, like the
    app does after an edit (each applied offer triggers one more rebuild)."""
    for _ in range(4):
        reply = rebuild(features)
        if not reply.get("selectorUpgrades"):
            return features, reply
        features = apply_upgrades(features, reply)
    raise AssertionError("the build never settled: it keeps offering upgrades")


def bound(features, fid, field):
    """What feature `fid`'s `field` binds on the prefix before it."""
    idx = next(i for i, f in enumerate(features) if f["id"] == fid)
    f = features[idx]
    sels = f[field] if isinstance(f[field], list) else [f[field]]
    items = [{"kind": s["kind"], "body": s.get("body") or f.get("body"), "sel": s} for s in sels]
    out = []
    for r in query(features[:idx], items):
        assert r["ok"], r
        fp = r["entities"][0]["sel"]["fp"]
        out.append(fp)
    return out


def edit(features, fid, **patch):
    out = copy.deepcopy(features)
    next(f for f in out if f["id"] == fid).update(patch)
    return out


def near(a, b, tol=1e-3):
    return all(abs(x - y) <= tol for x, y in zip(a, b))


def one_valid_solid(m, bid):
    assert m[bid]["counts"]["solids"] == 1 and m[bid]["valid"], m[bid]


def check_volume(m, bid, want, what):
    got = m[bid]["volume"]
    assert abs(got - want) <= VOL_TOL, f"{what}: volume {got:.2f}, want {want:.2f}"


# --- documents -------------------------------------------------------------------


def rect_sketch(sid, w, h, plane="XY", face=None):
    f = {"id": sid, "type": "sketch", "plane": plane, "constraints": [],
         "entities": [{"id": "e0", "type": "rectangle", "x": 0, "y": 0, "width": w, "height": h}]}
    if face is not None:
        f["face"] = face
    return f


def extrude(fid, sketch, distance, op, region):
    return {"id": fid, "type": "extrude", "sketch": sketch, "distance": distance, "operation": op,
            "regions": [region], "regionEntities": [["e0"]], "regionHoleEntities": [[]],
            "hiddenBodies": [], "separateBodies": True, "joinTouchingOnly": True}


def boss_doc():
    """Plate 40x40x5, a 10x10 boss 2 tall joined on its top, +3 press/pull on
    the boss top picked the way the Press/Pull tool picks it."""
    top = {"origin": [0, 0, 5], "normal": [0, 0, 1], "xdir": [1, 0, 0]}
    feats = [rect_sketch("f1", 40, 40), extrude("f2", "f1", 5, "new", [0, 0, 0]),
             rect_sketch("f3", 10, 10, plane=top,
                         face={"kind": "face", "by": "nearest", "point": [15, 15, 5], "body": "body1"}),
             extrude("f4", "f3", 2, "join", [0, 0, 5])]
    pp = {"id": "f5", "type": "press-pull", "distance": 3, "operation": "join", "body": "body2"}
    feats.append(pp)
    pp["face"] = author(feats, "f5", "face", "body2", [2, 3, 7])
    return feats


def test_press_pull_stays_on_the_boss_when_the_boss_grows():
    feats, reply = build_settled(boss_doc())
    assert not errors_of(reply), errors_of(reply)
    check_volume(mass(feats), "body2", 40 * 40 * 5 + 10 * 10 * 5, "as made")

    tall, reply = build_settled(edit(feats, "f4", distance=30))
    assert not errors_of(reply), errors_of(reply)
    fp = bound(tall, "f5", "face")[0]
    assert near(fp["centroid"], [0, 0, 35]) and abs(fp["area"] - 100) < 1e-6, (
        f"the +3 bound {fp['centroid']} area {fp['area']:.0f}, not the boss top at z=35")
    m = mass(tall)
    one_valid_solid(m, "body2")
    check_volume(m, "body2", 40 * 40 * 5 + 10 * 10 * 33, "boss 30 tall")
    assert abs(m["body2"]["bbox"]["max"][2] - 38) < 1e-2, m["body2"]["bbox"]

    back, reply = build_settled(edit(tall, "f4", distance=2))
    assert not errors_of(reply), errors_of(reply)
    check_volume(mass(back), "body2", 40 * 40 * 5 + 10 * 10 * 5, "boss back to 2")
    print("  ok press/pull stays on the boss top through 2 -> 30 -> 2 (8500, 11300, 8500 mm3)")


TOP_EDGE_POINTS = [[0, 20, 5], [0, -20, 5], [30, 0, 5], [-30, 0, 5]]


def plate_fillet_doc(strip_adj=False):
    feats = [rect_sketch("f1", 60, 40), extrude("f2", "f1", 5, "new", [0, 0, 0])]
    fl = {"id": "f3", "type": "fillet", "radius": 1}
    feats.append(fl)
    fl["edges"] = [author(feats, "f3", "edge", "body1", p) for p in TOP_EDGE_POINTS]
    if strip_adj:
        # as a document saved before fingerprints carried `adj` holds them
        for s in fl["edges"]:
            s["fp"].pop("adj", None)
    return feats


def plane_areas(features, bid, z_dir):
    r = query(features, [{"kind": "face", "body": bid,
                          "where": {"surface": "plane", "normal": {"dir": [0, 0, z_dir]}}}])[0]
    assert r["ok"], r
    return [e["sel"]["fp"]["area"] for e in r["entities"]]


def check_top_rounded(features, label):
    top, bottom = plane_areas(features, "body1", 1), plane_areas(features, "body1", -1)
    assert len(top) == 1 and len(bottom) == 1, (top, bottom)
    assert top[0] < 2400 - 1 and abs(bottom[0] - 2400) < 1e-6, (
        f"{label}: top face {top[0]:.1f} mm2, bottom {bottom[0]:.1f} mm2; the fillet "
        f"must round the TOP (top < 2400, bottom = 2400)")


def _fillet_thickened(strip_adj):
    feats, reply = build_settled(plate_fillet_doc(strip_adj))
    assert not errors_of(reply), errors_of(reply)
    check_top_rounded(feats, "as made")
    if strip_adj:
        assert all("adj" in s["fp"] for s in feats[-1]["edges"]), "the old fingerprints were not given their side"

    thick, reply = build_settled(edit(feats, "f2", distance=15))
    assert not errors_of(reply), errors_of(reply)
    for fp in bound(thick, "f3", "edges"):
        assert abs(fp["mid"][2] - 15) < 1e-6, f"a fillet edge bound at z={fp['mid'][2]}, not the top at 15"
    check_top_rounded(thick, "plate 15 thick")
    m = mass(thick)
    one_valid_solid(m, "body1")

    back, reply = build_settled(edit(thick, "f2", distance=5))
    check_top_rounded(back, "plate back to 5")


def test_fillet_stays_on_the_top_edges_when_the_plate_thickens():
    _fillet_thickened(strip_adj=False)
    print("  ok fillet on the top edges stays on top through 5 -> 15 -> 5 mm thick")


def test_an_old_fillet_reference_learns_its_side_before_the_edit():
    _fillet_thickened(strip_adj=True)
    print("  ok an old edge fingerprint is given its side on the first build, then follows the top")


def test_fillet_stays_on_the_edge_of_a_body_moved_further():
    a = rect_sketch("f1", 20, 20)
    feats = [a, extrude("f2", "f1", 10, "new", [0, 0, 0]),
             rect_sketch("f3", 20, 20), extrude("f4", "f3", 10, "new", [0, 0, 0]),
             {"id": "f5", "type": "move", "dx": 30, "dy": 0, "dz": 0, "rx": 0, "ry": 0, "rz": 0,
              "bodies": ["body2"]}]
    fl = {"id": "f6", "type": "fillet", "radius": 2}
    feats.append(fl)
    fl["edges"] = [author(feats, "f6", "edge", "body2", [40, 0, 10])]
    feats, reply = build_settled(feats)
    assert not errors_of(reply), errors_of(reply)
    far, reply = build_settled(edit(feats, "f5", dx=60))
    assert not errors_of(reply), errors_of(reply)
    fp = bound(far, "f6", "edges")[0]
    assert near(fp["mid"], [70, 0, 10]), f"the fillet edge bound {fp['mid']}, not the +x top edge at x=70"
    m = mass(far)
    one_valid_solid(m, "body2")
    cyl = query(far, [{"kind": "face", "body": "body2", "where": {"surface": "cylinder"}}])[0]
    xs = [e["sel"]["fp"]["centroid"][0] for e in cyl["entities"]]
    assert len(xs) == 1 and xs[0] > 65, f"the rounded edge is at x={xs}, not at the +x side (x=70)"
    print("  ok fillet follows the +x top edge of a body moved 30 -> 60")


def test_a_face_pick_off_every_face_is_not_hardened():
    """The pick was made on the top of a 20x20x10 box at (0, 1, 5). The box was
    then made 12 wide and 30 tall, so that point is inside it, 5 mm from the +y
    side and 10 mm from the top. A build must not save the +y side as what the
    press/pull was made on: setting the box back has to put the +2 back on top."""
    box = {"id": "b1", "type": "box", "length": 20, "width": 12, "height": 30}
    pp = {"id": "pp", "type": "press-pull", "operation": "join", "distance": 2, "body": "body1",
          "face": {"kind": "face", "by": "nearest", "point": [0, 1, 5], "body": "body1"}}
    feats, reply = build_settled([box, pp])
    assert not [u for u in reply.get("selectorUpgrades") or () if u["feature"] == "pp"]
    assert feats[1]["face"]["by"] == "nearest", feats[1]["face"]
    back, reply = build_settled(edit(feats, "b1", width=20, height=10))
    assert not errors_of(reply), errors_of(reply)
    m = mass(back)
    one_valid_solid(m, "body1")
    check_volume(m, "body1", 20 * 20 * 12, "box set back")
    assert abs(m["body1"]["bbox"]["max"][2] - 7) < 1e-2, m["body1"]["bbox"]
    print("  ok a point pick inside the solid stays a point; setting the box back pulls the top again")


def test_a_lookalike_far_away_does_not_take_a_reference_whose_area_changed_a_little():
    """The guard on the boss fix, measured on a real document: a join made a
    picked wall 13% smaller, and a wall 100 mm away was within 11% of the saved
    area. The nearest must keep it."""
    from build123d import Box, Compound, Pos

    import geom_select as gs

    made = Box(20, 20, 10)
    side = max(made.faces(), key=lambda f: f.center().X)
    fp = gs.face_fingerprint(side, made)
    now = Compound([Box(20, 20, 11.5), Pos(100, 0, 0) * Box(20, 20, 10.0 * 0.9)])
    won = gs.resolve_faces(now, {"kind": "face", "by": "match", "fp": fp}, diag=[])[0]
    assert abs(won.center().X - 10) < 1e-6, f"bound the +x side at x={won.center().X}, not the one at x=10"
    print("  ok a +15% area change keeps the near face over a -10% lookalike 100 mm away")


if __name__ == "__main__":
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    for t in tests:
        t()
    print(f"ALL PASS ({len(tests)} tests)")
