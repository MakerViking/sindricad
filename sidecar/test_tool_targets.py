"""A tool builds from what was selected when it was made.

Two silent wrong-target bugs, found together:

1. Revolve and Sweep read the selected sketch area only for its sketch id, so
   every profile of that sketch was revolved or swept and the hole of the one
   clicked was filled: a ring swept to a solid rod (848.23 mm3 where the tube is
   471.24), no error. They now store the picked areas as an Extrude does
   (`regions` / `regionEntities` / `regionHoleEntities`) and the build resolves
   them with the Extrude's own resolver (`_picked_profile_faces`).

2. Mirror, Pattern, Scale and Simplify Mesh could only reach the newest body
   (`require_active`), whatever body was selected. They now take the body the
   tool stamped as `body` (`_own_body`).

A feature that carries neither field is one saved before they existed and must
build exactly as it did: the whole sketch, the newest body.

Run: uv run python test_tool_targets.py
"""
import math
import os
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import builder  # noqa: E402

PASS = "  ok"
PI = math.pi


def _build(features):
    """Rebuild; return (whole part, {body id: volume}, errors, diagnostics)."""
    diag = []
    part, errors, bodies = builder.rebuild({"parameters": {}, "features": features}, diagnostics=diag)
    return part, {b["id"]: b["shape"].volume for b in bodies}, errors, diag


def _near(got, want, tol=1e-2):
    return abs(got - want) <= tol


# --- 1. Revolve and Sweep: the picked areas --------------------------------

# On XZ, a 4x10 rectangle `a` centred 10 from the Z axis and, apart from it, an
# r2 circle `b` 30 from the axis. About Z: the rectangle sweeps a ring, the
# circle a torus.
TWO = {"id": "s1", "type": "sketch", "plane": "XZ", "entities": [
    {"type": "rectangle", "id": "a", "width": 4, "height": 10, "x": 10, "y": 0},
    {"type": "circle", "id": "b", "radius": 2, "x": 30, "y": 0}]}
TWO_RING, TWO_TORUS = PI * (12 ** 2 - 8 ** 2) * 10, 2 * PI * PI * 30 * 4

# A 10x10 rectangle `a` with an r2 circle `b` inside it: the outer area has a hole.
HOLED = {"id": "s1", "type": "sketch", "plane": "XZ", "entities": [
    {"type": "rectangle", "id": "a", "width": 10, "height": 10, "x": 10, "y": 0},
    {"type": "circle", "id": "b", "radius": 2, "x": 10, "y": 0}]}
HOLED_RING, HOLED_TORUS = PI * (15 ** 2 - 5 ** 2) * 10, 2 * PI * PI * 10 * 4

REVOLVE = {"id": "r", "type": "revolve", "sketch": "s1", "axis": "Z", "angle": 360, "operation": "new"}

# A tube's section on YZ (r3 `c` around r2 `d`) and a 30 mm line along X to sweep it on.
TUBE = {"id": "s1", "type": "sketch", "plane": "YZ", "entities": [
    {"type": "circle", "id": "c", "radius": 3, "x": 0, "y": 0},
    {"type": "circle", "id": "d", "radius": 2, "x": 0, "y": 0}]}
LINE = {"id": "p", "type": "sketch", "plane": "XY", "entities": [
    {"type": "line", "id": "l1", "x1": 0, "y1": 0, "x2": 30, "y2": 0}]}
SWEEP = {"id": "sw", "type": "sweep", "profile": "s1", "path": "p", "operation": "new"}
TUBE_VOL, ROD_VOL = PI * (9 - 4) * 30, PI * 9 * 30


def test_revolve_takes_only_the_picked_area():
    """THE BUG: the rectangle alone was clicked and the circle's torus came too."""
    f = {**REVOLVE, "regions": [[10, 0, 0]], "regionEntities": [["a"]], "regionHoleEntities": [[]]}
    part, _vols, errors, _ = _build([TWO, f])
    assert errors == [], errors
    assert _near(part.volume, TWO_RING), (part.volume, TWO_RING, TWO_RING + TWO_TORUS)
    print(PASS, "a revolve takes the picked area, not every profile of its sketch")


def test_revolve_keeps_the_hole_of_the_picked_area():
    """THE BUG: the outer area was clicked and its hole was filled."""
    f = {**REVOLVE, "regions": [[13.5, 0, 3.5]], "regionEntities": [["a"]], "regionHoleEntities": [[["b"]]]}
    part, _vols, errors, _ = _build([HOLED, f])
    assert errors == [], errors
    assert _near(part.volume, HOLED_RING - HOLED_TORUS), (part.volume, HOLED_RING - HOLED_TORUS, HOLED_RING)
    # and the hole's own area, picked, is the torus alone
    f = {**REVOLVE, "regions": [[10, 0, 0]], "regionEntities": [["b"]], "regionHoleEntities": [[]]}
    part, _vols, errors, _ = _build([HOLED, f])
    assert errors == [], errors
    assert _near(part.volume, HOLED_TORUS), (part.volume, HOLED_TORUS)
    print(PASS, "a revolve keeps the hole of the picked area")


def test_revolve_of_several_picked_areas_takes_them_all():
    f = {**REVOLVE, "regions": [[10, 0, 0], [30, 0, 0]], "regionEntities": [["a"], ["b"]],
         "regionHoleEntities": [[], []]}
    part, _vols, errors, _ = _build([TWO, f])
    assert errors == [], errors
    assert _near(part.volume, TWO_RING + TWO_TORUS), part.volume
    print(PASS, "a revolve of two picked areas takes both")


def test_revolve_by_point_alone_resolves_like_an_extrude():
    """No ids recorded (a hand-written or agent document): the point decides."""
    part, _vols, errors, _ = _build([TWO, {**REVOLVE, "regions": [[10, 0, 0]]}])
    assert errors == [], errors
    assert _near(part.volume, TWO_RING), part.volume
    print(PASS, "a revolve resolves a bare region point")


def test_old_revolve_without_regions_builds_as_before():
    """Saved before the field existed: the whole sketch, holes filled, exactly
    as it built then."""
    part, _vols, errors, _ = _build([TWO, REVOLVE])
    assert errors == [], errors
    assert _near(part.volume, TWO_RING + TWO_TORUS), part.volume
    part, _vols, errors, _ = _build([HOLED, REVOLVE])
    assert errors == [], errors
    assert _near(part.volume, HOLED_RING), part.volume
    print(PASS, "a revolve with no regions still takes the whole sketch")


def test_sweep_of_a_ring_is_a_tube():
    """THE BUG: the ring between two circles swept to a solid rod."""
    f = {**SWEEP, "regions": [[0, 2.5, 0]], "regionEntities": [["c"]], "regionHoleEntities": [[["d"]]]}
    part, _vols, errors, _ = _build([TUBE, LINE, f])
    assert errors == [], errors
    assert _near(part.volume, TUBE_VOL), (part.volume, TUBE_VOL, ROD_VOL)
    print(PASS, "a sweep of the ring area is a tube")


def test_sweep_of_the_inner_area_is_the_bore():
    f = {**SWEEP, "regions": [[0, 0, 0]], "regionEntities": [["d"]], "regionHoleEntities": [[]]}
    part, _vols, errors, _ = _build([TUBE, LINE, f])
    assert errors == [], errors
    assert _near(part.volume, PI * 4 * 30), part.volume
    print(PASS, "a sweep of the inner area is the bore alone")


def test_old_sweep_without_regions_builds_as_before():
    part, _vols, errors, _ = _build([TUBE, LINE, SWEEP])
    assert errors == [], errors
    assert _near(part.volume, ROD_VOL), part.volume
    print(PASS, "a sweep with no regions still takes the whole sketch")


def test_helix_sweep_takes_the_picked_area():
    """The helix path goes through the same profile: one of two drawn sections."""
    prof = {"id": "s1", "type": "sketch", "plane": "XZ", "entities": [
        {"type": "circle", "id": "c", "radius": 1, "x": 10, "y": 0},
        {"type": "circle", "id": "far", "radius": 1, "x": 10, "y": 40}]}
    around = {"id": "p", "type": "sketch", "plane": "XY", "entities": [
        {"type": "circle", "id": "hc", "radius": 10, "x": 0, "y": 0}]}
    helix = {"id": "sw", "type": "sweep", "profile": "s1", "path": "p", "helixCircle": "hc",
             "pitch": 5, "turns": 2, "operation": "new"}
    whole, _vols, errors, _ = _build([prof, around, helix])
    assert errors == [], errors
    one, _vols, errors, _ = _build([prof, around, {
        **helix, "regions": [[10, 0, 0]], "regionEntities": [["c"]], "regionHoleEntities": [[]]}])
    assert errors == [], errors
    assert _near(one.volume * 2, whole.volume, 1e-1), (one.volume, whole.volume)
    print(PASS, "a helix sweep takes the picked area")


def test_a_stale_area_says_so_as_an_extrude_does():
    """Same resolver, same diagnostics: a point nowhere near any profile is
    `regionStale`, and ids that name a cell not holding the point are
    `regionRebound`, on a revolve and a sweep as on an extrude."""
    _part, _vols, errors, diag = _build([TUBE, LINE, {**SWEEP, "regions": [[0, 80, 0]]}])
    assert errors == [], errors
    assert [d["kind"] for d in diag if d.get("feature_id") == "sw"] == ["regionStale"], diag
    # the rectangle moved 20 along X under a point picked in it
    moved = {**TWO, "entities": [{**TWO["entities"][0], "x": 30}, {**TWO["entities"][1], "x": 60}]}
    f = {**REVOLVE, "regions": [[10, 0, 0]], "regionEntities": [["a"]], "regionHoleEntities": [[]]}
    part, _vols, errors, diag = _build([moved, f])
    assert errors == [], errors
    assert _near(part.volume, PI * (32 ** 2 - 28 ** 2) * 10), part.volume  # the ids win
    notes = [d for d in diag if d.get("feature_id") == "r"]
    assert [d["kind"] for d in notes] == ["regionRebound"], diag
    assert "extrude" in notes[0]["reason"] and "revolve or sweep" in notes[0]["reason"], notes[0]["reason"]
    print(PASS, "a stale area on a revolve or sweep carries the extrude's diagnostics")


def test_a_revolves_stale_point_is_refreshed_like_an_extrudes():
    """The ids alone name the cell, so the reply offers the point a new place
    (selectorUpgrades, kind "region") and the next build is quiet."""
    import copy

    import server
    builder._REFRESH_SEEN.clear()
    moved = {**TWO, "entities": [{**TWO["entities"][0], "x": 30}, {**TWO["entities"][1], "x": 60}]}
    doc = {"parameters": {}, "features": [moved, {
        **REVOLVE, "regions": [[10, 0, 0]], "regionEntities": [["a"]], "regionHoleEntities": [[]]}]}
    reply = server._rebuild_job(doc, 0.1)
    assert "error" not in reply, reply.get("error")
    ups = [u for u in reply.get("selectorUpgrades") or () if u.get("kind") == "region"]
    assert len(ups) == 1, reply.get("selectorUpgrades")
    u = ups[0]
    assert (u["feature"], u["field"], u["index"], u["old"]) == ("r", "regions", 0, [10, 0, 0]), u
    assert 28 < u["to"][0] < 32 and abs(u["to"][2]) < 5, u["to"]
    assert not [d for d in reply.get("diagnostics") or () if d.get("kind") == "regionRebound"]
    fixed = copy.deepcopy(doc)
    fixed["features"][1]["regions"][0] = list(u["to"])
    again = server._rebuild_job(fixed, 0.1)
    assert not [x for x in again.get("selectorUpgrades") or () if x.get("kind") == "region"], again.get("selectorUpgrades")
    assert not [d for d in again.get("diagnostics") or () if d.get("kind") == "regionRebound"]
    # the checkpoint resume that replays such a note knows a revolve can be refreshed
    assert builder._has_refreshable(doc["features"][1])
    assert builder._has_refreshable({**SWEEP, "regions": [[0, 2.5, 0]], "regionEntities": [["c"]]})
    assert not builder._has_refreshable(REVOLVE)
    print(PASS, "a revolve's stale region point is refreshed by the reply")


def test_an_extrude_still_resolves_its_areas_the_same_way():
    """The resolver was lifted out of the extrude handler: same cells, same volumes."""
    plate = {"id": "s1", "type": "sketch", "plane": "XY", "entities": [
        {"type": "rectangle", "id": "a", "width": 40, "height": 40, "x": 0, "y": 0},
        {"type": "circle", "id": "b", "radius": 8, "x": 0, "y": 0}]}
    ex = {"id": "e", "type": "extrude", "sketch": "s1", "distance": 12, "operation": "new"}
    part, _v, errors, _ = _build([plate, {**ex, "regions": [[15, 15, 0]], "regionEntities": [["a"]],
                                          "regionHoleEntities": [[["b"]]]}])
    assert errors == [] and _near(part.volume, (1600 - 64 * PI) * 12), (errors, part.volume)
    part, _v, errors, _ = _build([plate, {**ex, "region": [0, 0, 0]}])  # the legacy single point
    assert errors == [] and _near(part.volume, 64 * PI * 12), (errors, part.volume)
    part, _v, errors, _ = _build([plate, ex])
    assert errors == [] and _near(part.volume, 1600 * 12), (errors, part.volume)
    print(PASS, "an extrude resolves its areas as before")


# --- 2. Mirror, Pattern, Scale, Simplify Mesh: the picked body -------------

# body1 = 20x20x10 at x=30 (4000 mm3); body2 = 10x10x5 at x=30, y=40 (500 mm3),
# made last, so it is the active body.
TWO_BODIES = [
    {"id": "s1", "type": "sketch", "plane": "XY",
     "entities": [{"type": "rectangle", "width": 20, "height": 20, "x": 30, "y": 0}]},
    {"id": "e1", "type": "extrude", "sketch": "s1", "distance": 10, "operation": "new"},
    {"id": "s2", "type": "sketch", "plane": "XY",
     "entities": [{"type": "rectangle", "width": 10, "height": 10, "x": 30, "y": 40}]},
    {"id": "e2", "type": "extrude", "sketch": "s2", "distance": 5, "operation": "new"},
]
MIRROR = {"id": "m", "type": "mirror", "plane": "YZ"}
PATTERN_RECT = {"id": "p", "type": "patternRect", "countX": 3, "countY": 1, "spacingX": 30, "spacingY": 30}
PATTERN_CIRC = {"id": "p", "type": "patternCircular", "count": 4, "angle": 360, "axis": "Z"}
SCALE = {"id": "k", "type": "scale", "factor": 2}


def _bodies(*extra):
    _part, vols, errors, _ = _build(TWO_BODIES + list(extra))
    return vols, errors


def test_mirror_changes_the_body_it_names():
    """THE BUG: Body1 was selected and Body2, the newest, was mirrored."""
    vols, errors = _bodies({**MIRROR, "body": "body1"})
    assert errors == [], errors
    assert _near(vols["body1"], 8000) and _near(vols["body2"], 500), vols
    print(PASS, "a mirror changes the body it names")


def test_patterns_change_the_body_they_name():
    vols, errors = _bodies({**PATTERN_RECT, "body": "body1"})
    assert errors == [], errors
    assert _near(vols["body1"], 12000) and _near(vols["body2"], 500), vols
    vols, errors = _bodies({**PATTERN_CIRC, "body": "body1"})
    assert errors == [], errors
    assert _near(vols["body1"], 16000) and _near(vols["body2"], 500), vols
    print(PASS, "a rectangular and a circular pattern change the body they name")


def test_scale_changes_the_body_it_names():
    vols, errors = _bodies({**SCALE, "body": "body1"})
    assert errors == [], errors
    assert _near(vols["body1"], 32000) and _near(vols["body2"], 500), vols
    print(PASS, "a scale changes the body it names")


def test_simplify_mesh_reads_the_body_it_names():
    """A box has nothing to merge, so the oracle is which body the handler was
    handed: a named body that is gone is refused, which the active body never is."""
    sm = {"id": "z", "type": "simplifyMesh", "tolerance": 1}
    vols, errors = _bodies({**sm, "body": "body1"})
    assert errors == [], errors
    assert _near(vols["body1"], 4000) and _near(vols["body2"], 500), vols
    _vols, errors = _bodies({**sm, "body": "body9"})
    assert len(errors) == 1 and "no longer exists" in errors[0]["message"], errors
    print(PASS, "a simplify mesh reads the body it names")


def test_old_features_without_a_body_keep_the_newest_body():
    """Saved before the field existed: the active body, exactly as before."""
    for f, want in ((MIRROR, 1000), (PATTERN_RECT, 1500), (PATTERN_CIRC, 2000), (SCALE, 4000)):
        vols, errors = _bodies(f)
        assert errors == [], (f["type"], errors)
        assert _near(vols["body1"], 4000) and _near(vols["body2"], want), (f["type"], vols)
    print(PASS, "mirror, pattern and scale with no body still act on the newest body")


def test_a_named_body_that_is_gone_is_refused_not_redirected():
    """Falling back to the newest body would change a body nobody picked."""
    for f in (MIRROR, PATTERN_RECT, PATTERN_CIRC, SCALE):
        vols, errors = _bodies({**f, "body": "body9"})
        assert len(errors) == 1 and errors[0]["feature_id"] == f["id"], (f["type"], errors)
        assert "no longer exists" in errors[0]["message"], errors[0]["message"]
        assert _near(vols["body1"], 4000) and _near(vols["body2"], 500), (f["type"], vols)
    print(PASS, "a named body that no longer exists is an error, and nothing is changed")


def main():
    test_revolve_takes_only_the_picked_area()
    test_revolve_keeps_the_hole_of_the_picked_area()
    test_revolve_of_several_picked_areas_takes_them_all()
    test_revolve_by_point_alone_resolves_like_an_extrude()
    test_old_revolve_without_regions_builds_as_before()
    test_sweep_of_a_ring_is_a_tube()
    test_sweep_of_the_inner_area_is_the_bore()
    test_old_sweep_without_regions_builds_as_before()
    test_helix_sweep_takes_the_picked_area()
    test_a_stale_area_says_so_as_an_extrude_does()
    test_a_revolves_stale_point_is_refreshed_like_an_extrudes()
    test_an_extrude_still_resolves_its_areas_the_same_way()
    test_mirror_changes_the_body_it_names()
    test_patterns_change_the_body_they_name()
    test_scale_changes_the_body_it_names()
    test_simplify_mesh_reads_the_body_it_names()
    test_old_features_without_a_body_keep_the_newest_body()
    test_a_named_body_that_is_gone_is_refused_not_redirected()
    print("ALL PASS")


if __name__ == "__main__":
    main()
