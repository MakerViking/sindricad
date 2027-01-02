"""A feature that cannot do what was typed says so, or refuses (sidecar).

Four green chips that were not true: a Press/Pull or Offset Face stopped at 90%
of the radius or thickness without a word; a revolve about the sketch's own
normal and a loft between areas in one plane left a body of volume 0; a circular
pattern over -360 put its last copy on the first; and a revolve of 400 degrees
built 40.

Run: uv run python test_says_what_it_built.py
"""

import copy
import math
import os
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import builder  # noqa: E402

PASS = "  ok"


def _build(features):
    """({feature id: error}, [diagnostic], [body])"""
    diag = []
    _part, errors, bodies = builder.rebuild(
        {"parameters": {}, "features": copy.deepcopy(features)}, diagnostics=diag)
    return {e["feature_id"]: e for e in errors}, diag, bodies


def _vol(bodies):
    return sum(b["shape"].volume for b in bodies)


def _rect(sid, x=0, w=20, h=20, plane="XY"):
    return {"id": sid, "type": "sketch", "plane": plane,
            "entities": [{"id": "r", "type": "rectangle", "x": x, "y": 0, "width": w, "height": h}]}


def _at(z):
    return {"origin": [0, 0, z], "normal": [0, 0, 1], "xdir": [1, 0, 0]}


# --- the 90% cap --------------------------------------------------------------

PLATE = [
    {"id": "s", "type": "sketch", "plane": "XY", "entities": [
        {"id": "r", "type": "rectangle", "x": 0, "y": 0, "width": 40, "height": 40},
        {"id": "c", "type": "circle", "x": 0, "y": 0, "radius": 2}]},
    {"id": "e", "type": "extrude", "sketch": "s", "distance": 10, "operation": "new",
     "regions": [[-18, -18, 0]]}]
BOSS = [{"id": "c", "type": "cylinder", "radius": 5, "height": 10}]
BLOCK = [{"id": "b", "type": "box", "length": 20, "width": 20, "height": 20}]


def _wall(r, z=0):
    return {"kind": "face", "by": "nearest", "point": [r, 0, z]}


def _push(kind, face, d, fid="pp"):
    return ({"id": fid, "type": "press-pull", "face": face, "distance": d,
             "operation": "join" if d > 0 else "cut"} if kind == "press-pull"
            else {"id": fid, "type": "offsetFace", "faces": face, "distance": d})


def _hole_r(bodies):
    return math.sqrt((16000 - _vol(bodies)) / (10 * math.pi))


def _boss_r(bodies):
    return math.sqrt(_vol(bodies) / (10 * math.pi))


def _height(bodies):
    return _vol(bodies) / 400


TOP = {"kind": "face", "by": "normal", "dir": [0, 0, 1]}
CAPPED = [
    # what, before, face, typed, moved, measure, result
    ("a 2 mm hole widened by 3", PLATE, _wall(2, 5), -3, -1.8, _hole_r, 3.8),
    ("a 5 mm boss grown by 6", BOSS, _wall(5), 6, 4.5, _boss_r, 9.5),
    ("a 20 mm block pushed in by 19", BLOCK, TOP, -19, -18, _height, 2),
]


def test_a_capped_distance_says_so_and_keeps_its_geometry():
    for kind in ("press-pull", "offsetFace"):
        for what, base, face, typed, moved, measure, result in CAPPED:
            errs, diag, bodies = _build([*base, _push(kind, face, typed)])
            assert not errs, (kind, what, errs)
            # a saved document builds what it always did
            assert abs(measure(bodies) - result) < 1e-4, (kind, what, measure(bodies))
            assert [d.get("code") for d in diag] == ["distanceLimited"], (kind, what, diag)
            d = diag[0]
            assert d["feature_id"] == "pp" and d["count"] == 1 and d["asked"] == typed, d
            assert abs(d["distance"] - moved) < 1e-6 and d["reason"] and not d["lossy"], d
    print(PASS, "hole, boss and block: same geometry as before, and the limit is said")


def test_a_distance_inside_the_cap_says_nothing():
    for kind in ("press-pull", "offsetFace"):
        for base, face, d, measure, result in (
                (PLATE, _wall(2, 5), -1, _hole_r, 3), (PLATE, _wall(2, 5), -1.8, _hole_r, 3.8),
                (BOSS, _wall(5), -2, _boss_r, 3), (BLOCK, TOP, -18, _height, 2),
                (BLOCK, TOP, 50, _height, 70)):
            errs, diag, bodies = _build([*base, _push(kind, face, d)])
            assert not errs and not diag, (kind, d, errs, diag)
            assert abs(measure(bodies) - result) < 1e-4, (kind, d, measure(bodies))
    print(PASS, "up to the limit, and pulling a flat face out: exact, no note")


def test_a_shortfall_too_small_to_show_says_nothing():
    for kind in ("press-pull", "offsetFace"):
        errs, diag, bodies = _build([*BLOCK, _push(kind, TOP, -18.00001)])
        assert not errs and not diag and abs(_height(bodies) - 2) < 1e-4, (kind, errs, diag)
        errs, diag, _b = _build([*BLOCK, _push(kind, TOP, -18.02)])
        assert not errs and "moved -18 mm instead of -18.02 mm." in diag[0]["reason"], (kind, errs, diag)
    print(PASS, "no note with the same number twice; 0.02 mm short is said")


def test_the_second_step_the_note_suggests_gets_there():
    errs, diag, bodies = _build([*PLATE, _push("press-pull", _wall(2, 5), -1.8),
                                 _push("press-pull", _wall(3.8, 5), -1.2, "pp2")])
    assert not errs and not diag and abs(_hole_r(bodies) - 5) < 1e-4, (errs, diag, _hole_r(bodies))
    print(PASS, "another step for the rest reaches the 5 mm radius")


def test_several_faces_make_one_note():
    both = [_wall(5), {"kind": "face", "by": "nearest", "point": [0, 0, 5]}]
    f = {"id": "pp", "type": "press-pull", "face": both, "distance": -9.5, "operation": "cut"}
    errs, diag, _b = _build([*BOSS, f])
    assert not errs, errs
    assert [(d["code"], d["count"]) for d in diag] == [("distanceLimited", 2)], diag
    assert abs(diag[0]["distance"] + 4.5) < 1e-6, diag  # the wall, which moved least
    print(PASS, "two faces cut short: one note, for the one that moved least")


def test_the_note_does_not_hold_back_the_picks_upgrade():
    def offers(d):
        up = []
        builder.rebuild_cached({"parameters": {}, "features": [*PLATE, _push("press-pull", _wall(2, 5), d)]},
                               diagnostics=[], upgrades=up)
        return [(u["feature"], u["field"]) for u in up]
    assert offers(-1) == [("pp", "face")], "precondition: an unlimited one is offered"
    assert offers(-3) == [("pp", "face")], "the limited one is not"
    print(PASS, "a limited Press/Pull still has its face pick hardened")


# --- nothing enclosed ---------------------------------------------------------

def _revolve(axis, angle=360, **more):
    return {"id": "r", "type": "revolve", "sketch": "s1", "axis": axis, "angle": angle, **more}


def _loft(*profiles, **more):
    return {"id": "l", "type": "loft", "operation": "new",
            "profiles": [{"sketch": s, "region": r} for s, r in profiles], **more}


def test_a_revolve_about_the_sketch_normal_is_refused():
    for plane, axis in (("XY", "Z"), ("XZ", "Y"), ("YZ", "X")):
        for op in ("new", "join", "cut"):
            errs, _d, bodies = _build([_rect("s1", 10, 5, 10, plane), _revolve(axis, operation=op)])
            assert errs["r"]["code"] == "revolveFlat" and not bodies, (plane, axis, op, errs, bodies)
    ring = math.pi * (12.5 ** 2 - 7.5 ** 2) * 10
    errs, _d, bodies = _build([_rect("s1", 10, 5, 10, "XZ"), _revolve("Z")])
    assert not errs and abs(_vol(bodies) - ring) < 1e-3, (errs, _vol(bodies))
    print(PASS, "an axis square to the sketch is refused; one in its plane builds the ring")


def test_a_revolve_without_a_closed_area_says_so():
    line = {"id": "l", "type": "line", "x1": 5, "y1": 0, "x2": 10, "y2": 5}
    for entities in ([line], []):
        errs, _d, bodies = _build([{"id": "s1", "type": "sketch", "plane": "XZ", "entities": entities},
                                   _revolve("Z")])
        assert "no closed area" in errs["r"]["message"] and not bodies, (entities, errs, bodies)
    print(PASS, "an open line and an empty sketch: the revolve names what is missing")


def test_a_loft_in_one_plane_is_refused():
    errs, _d, bodies = _build([_rect("s1"), _rect("s2", 40, 10, 10),
                               _loft(("s1", [0, 0, 0]), ("s2", [40, 0, 0]))])
    assert errs["l"]["code"] == "loftFlat" and not bodies, (errs, bodies)
    # legacy whole-sketch form
    errs, _d, bodies = _build([_rect("s1"), _rect("s2", 40, 10, 10),
                               {"id": "l", "type": "loft", "sketches": ["s1", "s2"], "operation": "new"}])
    assert errs["l"]["code"] == "loftFlat" and not bodies, (errs, bodies)
    # out and back over itself: not one plane, still nothing inside
    up = {**_rect("s2"), "plane": _at(10)}
    errs, _d, bodies = _build([_rect("s1"), up, _rect("s3"),
                               _loft(("s1", [0, 0, 0]), ("s2", [0, 0, 10]), ("s3", [0, 0, 0]))])
    assert errs["l"]["code"] == "loftEmpty" and not bodies, (errs, bodies)
    errs, _d, bodies = _build([_rect("s1"), up, _loft(("s1", [0, 0, 0]), ("s2", [0, 0, 10]))])
    assert not errs and abs(_vol(bodies) - 4000) < 1e-3, (errs, _vol(bodies))
    print(PASS, "areas in one plane, and a loft back over itself, are refused; a real one builds")


def test_refusing_an_empty_body_keeps_the_ids_after_it():
    # Saved when the empty revolve was body1, so the box after it was body2.
    box = {"id": "b", "type": "box", "length": 10, "width": 10, "height": 10}
    move = {"id": "m", "type": "move", "bodies": ["body2"], "dx": 5, "dy": 0, "dz": 0,
            "rx": 0, "ry": 0, "rz": 0}
    for head in ([_rect("s1", 10, 5, 10), _revolve("Z")],
                 [_rect("s1"), _rect("s2", 40, 10, 10), _loft(("s1", [0, 0, 0]), ("s2", [40, 0, 0]))]):
        errs, _d, bodies = _build([*head, box, move])
        assert len(errs) == 1 and [b["id"] for b in bodies] == ["body2"], (errs, bodies)
        assert abs(bodies[0]["shape"].center().X - 5) < 1e-6, "the move lost its body"
    print(PASS, "the body after a refused one keeps its id, and the features on it")


def test_a_revolve_past_a_full_turn_says_what_it_built():
    ring = math.pi * (12.5 ** 2 - 7.5 ** 2) * 10
    for angle, built in ((400, 40), (-400, -40), (720, 360), (-720, -360)):
        errs, diag, bodies = _build([_rect("s1", 10, 5, 10, "XZ"), _revolve("Z", angle)])
        assert not errs and abs(_vol(bodies) - ring * abs(built) / 360) < 1e-3, (angle, errs, _vol(bodies))
        assert [(d["code"], round(d["angle"], 9)) for d in diag] == [("revolveOverTurn", built)], (angle, diag)
    # a rounding hair over the full turn is the full turn, not a sliver
    for angle in (360, -360, 360.0000001):
        errs, diag, bodies = _build([_rect("s1", 10, 5, 10, "XZ"), _revolve("Z", angle)])
        assert not errs and not diag and abs(_vol(bodies) - ring) < 1e-3, (angle, errs, diag, _vol(bodies))
    for angle in (720.0000001, -1080.0000001):
        errs, diag, bodies = _build([_rect("s1", 10, 5, 10, "XZ"), _revolve("Z", angle)])
        assert not errs and abs(_vol(bodies) - ring) < 1e-3, (angle, errs, _vol(bodies))
        assert [(d["code"], d["angle"]) for d in diag] == [("revolveOverTurn", math.copysign(360, angle))], diag
    print(PASS, "400 degrees builds 40 as before, and says so; 360 either way is quiet")


# --- pattern copies on each other ---------------------------------------------

CUBE = [_rect("s1", 30, 10, 10), {"id": "e", "type": "extrude", "sketch": "s1", "distance": 10,
                                  "operation": "new"}]


def _around(count, angle):
    return [*CUBE, {"id": "p", "type": "patternCircular", "count": count, "angle": angle, "axis": "Z"}]


def test_a_full_turn_the_other_way_makes_every_copy():
    for angle in (360, -360):
        errs, diag, bodies = _build(_around(5, angle))
        assert not errs and not diag and abs(_vol(bodies) - 5000) < 1e-3, (angle, errs, diag, _vol(bodies))
    print(PASS, "5 copies over -360: five blocks, like 360")


def test_copies_on_top_of_each_other_are_said():
    grid = {"id": "p", "type": "patternRect", "countX": 2, "countY": 2, "spacingX": 30, "spacingY": 0}
    for feats, places, copies in ((_around(5, 720), 2, 5), (_around(4, 0), 1, 4), ([*CUBE, grid], 2, 4)):
        errs, diag, bodies = _build(feats)
        assert not errs and abs(_vol(bodies) - 1000 * places) < 1e-3, (errs, _vol(bodies))
        assert [(d["code"], d["count"], d["parts"]) for d in diag] == [("patternOverlap", places, copies)], diag
    # past a full turn, but every copy somewhere else; one row; a single copy
    row = {**grid, "countY": 1}
    for feats, copies in ((_around(3, 400), 3), (_around(4, 90), 4), ([*CUBE, row], 2), (_around(1, 360), 1)):
        errs, diag, _bodies = _build(feats)
        assert not errs and not diag, (copies, errs, diag)
    print(PASS, "copies that land on each other are counted in a note; spread ones are quiet")


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
    print("ALL PASS")
