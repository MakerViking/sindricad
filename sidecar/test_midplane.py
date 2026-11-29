"""Midplane: a construction plane halfway between two parallel references (sidecar).

Doug, field report 81d6a239: "I want to construct a datum plane between sketch 17
and sketch 18, but I cannot find a way to do that." A datumPlane was only ever an
offset from ONE source, so the nearest he could get was an offset typed by hand,
which stays put when either reference moves.

A midplane is a datumPlane with `between`: two references (a base or construction
plane, a flat body face, or a sketch). The sidecar re-derives the plane halfway
between them on every rebuild, so it follows both. `plane` is only the cache of
where it last sat.

The oracle is the resolved placement in the wire's `planes` map AND the geometry
built on it (a sketch on the midplane, extruded): the map is what the viewport
draws, the solid is what gets printed, and either could be right alone.

Run: uv run python test_midplane.py
"""

import copy
import os
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import builder  # noqa: E402

PASS = "  ok"
XY = {"origin": [0, 0, 0], "normal": [0, 0, 1], "xdir": [1, 0, 0]}
# what the pick bakes for the top / bottom face of a CENTRED 20x20x`h` box
def _top(h):
    return {"origin": [0, 0, h / 2], "normal": [0, 0, 1], "xdir": [1, 0, 0]}


def _bottom(h):
    return {"origin": [0, 0, -h / 2], "normal": [0, 0, -1], "xdir": [1, 0, 0]}


def _face(point, body="body1"):
    return {"kind": "face", "by": "nearest", "point": list(point), "body": body}


SQUARE = [{"id": "r1", "type": "rectangle", "x": 0, "y": 0, "width": 4, "height": 4}]


def _sketch_on(plane_id, sid="s9", cache=XY):
    return {"id": sid, "type": "sketch", "planeId": plane_id, "plane": copy.deepcopy(cache),
            "entities": copy.deepcopy(SQUARE)}


def _build(features, cached=False):
    diag, planes = [], {}
    doc = {"parameters": {}, "features": copy.deepcopy(features)}
    fn = builder.rebuild_cached if cached else builder.rebuild
    part, errors, bodies = fn(doc, diagnostics=diag, planes=planes)
    return part, errors, bodies, planes


def _z(planes, fid):
    return round(planes[fid]["origin"][2], 9)


def _mid(between, mid_id="mid", offset=None):
    f = {"id": mid_id, "type": "datumPlane", "plane": copy.deepcopy(XY),
         "between": copy.deepcopy(between)}
    if offset is not None:
        f["offset"] = offset
    return f


def test_between_two_construction_planes_and_it_follows_them():
    """Two offset datums at z=10 and z=30: the midplane is at z=20, and a sketch
    on it extrudes from there. Move the second datum to 50 and the midplane, the
    sketch and the solid all go to z=30."""
    def feats(top):
        return [
            {"id": "d1", "type": "datumPlane", "plane": "XY", "offset": 10},
            {"id": "d2", "type": "datumPlane", "plane": "XY", "offset": top},
            _mid([{"planeId": "d1"}, {"planeId": "d2"}]),
            _sketch_on("mid"),
            {"id": "e1", "type": "extrude", "sketch": "s9", "distance": 2, "operation": "new"},
        ]

    for top, want in ((30, 20.0), (50, 30.0)):
        part, errors, _b, planes = _build(feats(top))
        assert errors == [], errors
        assert _z(planes, "mid") == want, planes.get("mid")
        bb = part.bounding_box()
        assert (round(bb.min.Z, 6), round(bb.max.Z, 6)) == (want, want + 2), (bb.min.Z, bb.max.Z)
    print(PASS, "between two construction planes, following the second when it moves")


def test_between_two_sketches_follows_the_sketch_planes():
    """Doug's case: Sketch 17 and Sketch 18. One sketch sits on XY, the other on a
    datum 40 mm up; the midplane is at 20. The second sketch's datum moves to 60
    and the midplane goes to 30 without the midplane itself changing."""
    def feats(up):
        return [
            {"id": "s1", "type": "sketch", "plane": "XY", "entities": copy.deepcopy(SQUARE)},
            {"id": "d1", "type": "datumPlane", "plane": "XY", "offset": up},
            _sketch_on("d1", sid="s2", cache={"origin": [0, 0, up], "normal": [0, 0, 1], "xdir": [1, 0, 0]}),
            _mid([{"sketch": "s1"}, {"sketch": "s2"}]),
        ]

    for up, want in ((40, 20.0), (60, 30.0)):
        _p, errors, _b, planes = _build(feats(up))
        assert errors == [], errors
        assert _z(planes, "mid") == want, planes.get("mid")
    print(PASS, "between two sketches, following the sketch plane that moves")


def test_between_a_face_and_its_opposite_face_follows_the_body():
    """The top face points up, the bottom face down: opposite normals are still
    parallel. The box primitive is CENTRED, so its midplane is z=0 with the FIRST
    pick's normal. Between XY and the top face it is a quarter of the height up,
    and stretching the box moves it, because the face is re-derived from the
    body."""
    def feats(h):
        return [
            {"id": "b1", "type": "box", "length": 20, "width": 20, "height": h},
            _mid([{"plane": _top(h), "face": _face((0, 0, h / 2))},
                  {"plane": _bottom(h), "face": _face((0, 0, -h / 2))}]),
        ]

    _p, errors, _b, planes = _build(feats(20))
    assert errors == [], errors
    assert _z(planes, "mid") == 0.0 and planes["mid"]["normal"] == [0.0, 0.0, 1.0], planes["mid"]

    # one face of each kind: XY (fixed) and the box's top (moves with the box)
    def mixed(h):
        return [
            {"id": "b1", "type": "box", "length": 20, "width": 20, "height": h},
            _mid([{"plane": "XY"}, {"plane": _top(h), "face": _face((0, 0, h / 2))}]),
        ]

    for h, want in ((20, 5.0), (40, 10.0)):
        _p, errors, _b, planes = _build(mixed(h))
        assert errors == [], errors
        assert _z(planes, "mid") == want, (h, planes.get("mid"))
    print(PASS, "between body faces, facing either way, following the body")


def test_not_parallel_is_refused_in_words():
    """XY and XZ cross at right angles: there is no plane halfway between them.
    Refused with a sentence that says so, nothing registered, and a sketch on it
    says the plane did not build rather than quietly landing on XY."""
    _p, errors, _b, planes = _build([
        _mid([{"plane": "XY"}, {"plane": "XZ"}]),
        _sketch_on("mid"),
    ])
    mine = [e for e in errors if e["feature_id"] == "mid"]
    assert len(mine) == 1 and "parallel" in mine[0]["message"], errors
    assert mine[0]["message"].startswith("Midplane:"), mine
    assert "mid" not in planes, planes
    assert any(e["feature_id"] == "s9" for e in errors), errors
    print(PASS, "two planes that are not parallel: refused, in words")


def test_a_sketch_later_in_the_timeline_is_refused_in_words():
    _p, errors, _b, _planes = _build([
        {"id": "s1", "type": "sketch", "plane": "XY", "entities": copy.deepcopy(SQUARE)},
        _mid([{"sketch": "s1"}, {"sketch": "s2"}]),
        {"id": "s2", "type": "sketch", "plane": "XY", "entities": copy.deepcopy(SQUARE)},
    ])
    mine = [e for e in errors if e["feature_id"] == "mid"]
    assert len(mine) == 1 and "comes after it in the timeline" in mine[0]["message"], errors
    assert "s2" not in mine[0]["message"], "a document id is not a sentence"

    _p, errors, _b, _planes = _build([_mid([{"plane": "XY"}, {"sketch": "gone"}])])
    mine = [e for e in errors if e["feature_id"] == "mid"]
    assert len(mine) == 1 and "is gone" in mine[0]["message"], errors

    _p, errors, _b, _planes = _build([_mid([{"plane": "XY"}, {"planeId": "nope"}])])
    mine = [e for e in errors if e["feature_id"] == "mid"]
    assert len(mine) == 1 and "unknown plane reference" not in mine[0]["message"], errors
    assert mine[0]["message"].startswith("Midplane:"), errors

    _p, errors, _b, _planes = _build([dict(_mid([{"plane": "XY"}]))])
    mine = [e for e in errors if e["feature_id"] == "mid"]
    assert len(mine) == 1 and "two references" in mine[0]["message"], errors
    print(PASS, "a missing or later reference: refused, in words")


def test_offset_rides_on_the_midplane():
    """The datum's Offset row still means something: it shifts the plane from
    the middle, the way the frontend's fallback (cached plane + offset) reads it."""
    _p, errors, _b, planes = _build([
        {"id": "d1", "type": "datumPlane", "plane": "XY", "offset": 40},
        _mid([{"plane": "XY"}, {"planeId": "d1"}], offset=-5),
    ])
    assert errors == [], errors
    assert _z(planes, "mid") == 15.0, planes.get("mid")
    print(PASS, "an offset shifts the midplane from the middle")


def test_resume_from_the_cache_still_follows():
    """An incremental rebuild resumes from the first changed feature. Editing the
    second datum re-runs the midplane after it; editing only a LATER feature
    reuses the registry and still reports the midplane in `planes`."""
    builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
    try:
        base = [
            {"id": "d1", "type": "datumPlane", "plane": "XY", "offset": 10},
            {"id": "d2", "type": "datumPlane", "plane": "XY", "offset": 30},
            _mid([{"planeId": "d1"}, {"planeId": "d2"}]),
            _sketch_on("mid"),
            {"id": "e1", "type": "extrude", "sketch": "s9", "distance": 2, "operation": "new"},
        ]
        _p, errors, _b, planes = _build(base, cached=True)
        assert errors == [] and _z(planes, "mid") == 20.0, (errors, planes)
        later = copy.deepcopy(base)
        later[4]["distance"] = 3
        part, errors, _b, planes = _build(later, cached=True)
        assert errors == [] and _z(planes, "mid") == 20.0, (errors, planes)
        assert round(part.bounding_box().max.Z, 6) == 23.0, part.bounding_box().max.Z
        moved = copy.deepcopy(later)
        moved[1]["offset"] = 50
        part, errors, _b, planes = _build(moved, cached=True)
        assert errors == [] and _z(planes, "mid") == 30.0, (errors, planes)
        assert round(part.bounding_box().min.Z, 6) == 30.0, part.bounding_box().min.Z
    finally:
        builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
    print(PASS, "an incremental rebuild keeps and follows the midplane")


def test_an_ordinary_datum_plane_is_unchanged():
    """Every datum saved before midplanes has no `between`: offset from its
    source, as it always was, and absent from `planes` unless face-anchored."""
    _p, errors, _b, planes = _build([
        {"id": "d1", "type": "datumPlane", "plane": "XY", "offset": 12},
        _sketch_on("d1"),
        {"id": "e1", "type": "extrude", "sketch": "s9", "distance": 2, "operation": "new"},
    ])
    assert errors == [] and "d1" not in planes, (errors, planes)
    print(PASS, "an ordinary datum plane builds as before")


def main():
    print("Midplane (Doug 81d6a239)")
    test_between_two_construction_planes_and_it_follows_them()
    test_between_two_sketches_follows_the_sketch_planes()
    test_between_a_face_and_its_opposite_face_follows_the_body()
    test_not_parallel_is_refused_in_words()
    test_a_sketch_later_in_the_timeline_is_refused_in_words()
    test_offset_rides_on_the_midplane()
    test_resume_from_the_cache_still_follows()
    test_an_ordinary_datum_plane_is_unchanged()
    print("ALL PASS")


if __name__ == "__main__":
    main()
