"""A loft, or the sketch under it, that cannot build says what is wrong
(sidecar) - field report fcf47e8d.

Three sketches, all shaded on screen. One sat on a construction plane that had
been deleted: "unknown plane reference: f13", and a loft on it said the sketch
"has no closed area". A loft between the other two, a plate outline with a bore
in it and a plain rectangle, said the profiles may be "coincident, identical, or
too dissimilar", read as too close together. What stops it is the bore: a loft
needs the same number of holes in every area.

Run: uv run python test_loft_refusals.py
"""

import copy
import json
import os
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import builder  # noqa: E402
import server  # noqa: E402

PASS = "  ok"


def _at(z):
    return {"origin": [0, 0, z], "normal": [0, 0, 1], "xdir": [1, 0, 0]}


def _sketch(sid, z, holes=0, **more):
    """A 20x20 square at height z with `holes` round holes in it."""
    ents = [{"id": "sq", "type": "rectangle", "x": 0, "y": 0, "width": 20, "height": 20}]
    ents += [{"id": f"h{i}", "type": "circle", "x": -4 + 8 * i, "y": 0, "radius": 2} for i in range(holes)]
    return {"id": sid, "type": "sketch", "plane": _at(z), "entities": ents, **more}


def _loft(a, za, b, zb):
    # (8, 8) is in the square and outside every hole
    return {"id": "L", "type": "loft", "operation": "new",
            "profiles": [{"sketch": a, "region": [8, 8, za]}, {"sketch": b, "region": [8, 8, zb]}]}


def _build(features):
    _part, errors, bodies = builder.rebuild({"parameters": {}, "features": copy.deepcopy(features)},
                                            diagnostics=[])
    return {e["feature_id"]: e for e in errors}, bodies


def test_a_loft_on_a_failed_sketch_blames_that_sketch():
    errs, bodies = _build([_sketch("s1", 0), _sketch("s2", 12.7, planeId="f13"), _loft("s1", 0, "s2", 12.7)])
    assert set(errs) == {"s2", "L"} and bodies == [], errs
    assert errs["s2"]["code"] == "sketchPlaneGone" and "f13" not in errs["s2"]["message"], errs
    assert errs["L"]["code"] == "sketchNotBuilt" and errs["L"]["feature_ref"] == "s2", errs
    assert "closed area" not in errs["L"]["message"], errs
    print(PASS, "a deleted plane: the sketch says so, the loft names the sketch")


def test_a_plane_that_is_later_or_broken_is_told_apart():
    plane = {"id": "dp", "type": "datumPlane", "plane": "XY", "offset": 5}
    errs, _ = _build([_sketch("s1", 5, planeId="dp"), plane])
    assert errs["s1"]["code"] == "sketchPlaneLater", errs
    bad = {"id": "dp", "type": "datumPlane", "plane": "XY", "between": [{"plane": "XY"}, {"plane": "XZ"}]}
    errs, _ = _build([bad, _sketch("s1", 5, planeId="dp")])
    assert errs["s1"]["code"] == "sketchPlaneFailed", errs
    errs, _ = _build([plane, _sketch("s1", 99, planeId="dp")])
    assert errs == {}, errs
    print(PASS, "a plane later in the timeline, one that failed, and one that is fine")


def test_a_sketch_that_is_gone_or_later_is_told_apart_from_one_that_failed():
    """Deleting a sketch said "did not build. Fix that sketch first" about a
    sketch that was not there, with its internal id in it."""
    users = {
        "extrude": {"id": "U", "type": "extrude", "sketch": "s1", "distance": 2, "operation": "new"},
        "revolve": {"id": "U", "type": "revolve", "sketch": "s1", "axis": "X", "angle": 90},
        "loft": _loft("s1", 0, "s2", 5) | {"id": "U"},
        "sweep": {"id": "U", "type": "sweep", "profile": "s1", "path": "s2", "operation": "new"},
    }
    for op, user in users.items():
        rest = [_sketch("s2", 5)]
        broken = _sketch("s1", 0, planeId="nope")
        for code, feats in (("sketchGone", [*rest, user]), ("sketchLater", [*rest, user, _sketch("s1", 0)]),
                            ("sketchNotBuilt", [*rest, broken, user])):
            e = _build(feats)[0]["U"]
            assert e["code"] == code and e["feature_ref"] == "s1", (op, code, e)
            assert "s1" not in e["message"] and e["message"].endswith("."), (op, e)
            assert ("did not build" in e["message"]) == (code == "sketchNotBuilt"), (op, e)
    print(PASS, "a sketch that is gone, one that comes later and one that failed each say so")


def test_the_reply_names_the_sketch_when_nothing_built_at_all():
    """With no body left the whole rebuild is an error reply, and that reply
    dropped `feature_ref`: a suppressed sketch then read as a deleted one."""
    user = {"id": "U", "type": "extrude", "sketch": "s1", "distance": 2, "operation": "new"}
    res = server._rebuild_job({"parameters": {}, "features": [user]}, 0.1)
    reply = json.loads(server._reply_for("r1", res))
    assert reply["ok"] is False, reply
    e = reply["error"]
    assert (e["code"], e["feature_id"], e["feature_ref"]) == ("sketchGone", "U", "s1"), e
    print(PASS, "an error reply carries the sketch its error is about")


def test_a_sketch_with_no_closed_area_still_says_so():
    line = {"id": "s2", "type": "sketch", "plane": _at(10),
            "entities": [{"id": "l", "type": "line", "x1": 0, "y1": 0, "x2": 5, "y2": 0}]}
    errs, _ = _build([_sketch("s1", 0), line, _loft("s1", 0, "s2", 10)])
    assert set(errs) == {"L"} and "no closed area" in errs["L"]["message"], errs
    print(PASS, "a sketch that built with no closed area keeps its message")


def test_holes_that_do_not_pair_up_are_named():
    for a, b, code in ((1, 0, "loftHolesDiffer"), (2, 1, "loftHolesDiffer"), (2, 2, "loftTooManyHoles")):
        errs, bodies = _build([_sketch("s1", 0, a), _sketch("s2", 10, b), _loft("s1", 0, "s2", 10)])
        assert errs.get("L", {}).get("code") == code and bodies == [], (a, b, errs)
        assert "coincident" not in errs["L"]["message"], errs
    # how close they are is not what stops it: the same gap builds without the hole, and with one in each
    for n, want in ((0, 400.0), (1, 400.0 - 3.141592653589793 * 4)):
        errs, bodies = _build([_sketch("s1", 0, n), _sketch("s2", 1, n), _loft("s1", 0, "s2", 1)])
        assert errs == {} and abs(bodies[0]["shape"].volume - want) < 1e-3, (n, errs)
    print(PASS, "1 and 0, 2 and 1, 2 and 2 holes refused by name; 0 and 0, 1 and 1 loft 1 mm apart")


if __name__ == "__main__":
    test_a_loft_on_a_failed_sketch_blames_that_sketch()
    test_a_plane_that_is_later_or_broken_is_told_apart()
    test_a_sketch_that_is_gone_or_later_is_told_apart_from_one_that_failed()
    test_the_reply_names_the_sketch_when_nothing_built_at_all()
    test_a_sketch_with_no_closed_area_still_says_so()
    test_holes_that_do_not_pair_up_are_named()
    print("loft refusals: all passed")
