"""Press/Pull and Fillet author by:"match" identity (widen-timeline fix 7).

The tools used to store the raw click, a by:"nearest" POINT. After an upstream
dimension changed, that point sat nearer to a different face or edge and the
feature re-bound to it in silence. They now ask the sidecar for the by:"match"
fingerprint of what the pick resolved to (what the app's store.queryReferences
sends through builder.query_geometry) and store that.

The model is a synthetic U-channel (a box with a slot cut out of the top),
widened by an upstream parameter. Oracles are volume, bbox and what the
selector bound, never error counts.

Run: uv run python test_author_match_end_to_end.py
"""

import builder

PASS = "  ok"


def _channel(width):
    # outer 20 (y) x 20 (z), x = width; slot = width-8 wide, from z=-2 up
    return [
        {"id": "base", "type": "box", "length": width, "width": 20, "height": 20},
        {"id": "slot", "type": "box", "length": width - 8, "width": 30, "height": 14},
        {"id": "mv", "type": "move", "dx": 0, "dy": 0, "dz": 5, "rx": 0, "ry": 0, "rz": 0,
         "bodies": ["body2"]},
        {"id": "cmb", "type": "combine", "operation": "cut", "target": "body1", "tools": ["body2"]},
    ]


def _doc(width, extra=()):
    return {"parameters": {}, "features": _channel(width) + list(extra)}


def _author(width, kind, point, body="body1"):
    """What the tool does on commit: ask the sidecar to turn the click into a
    stored reference, on the model as it is then."""
    res = builder.query_geometry(
        _doc(width), [{"kind": kind, "body": body, "sel": {"kind": kind, "by": "nearest", "point": point}}],
        prefix=True)
    r = (res["results"] if isinstance(res, dict) else res)[0]
    assert r["ok"], r
    ent = r["entities"][0]
    return dict(ent["sel"], body=ent["body"])


def _build(doc):
    diag = []
    _p, err, bodies = builder.rebuild(doc, diagnostics=diag)
    return err, bodies


def _body1(bodies):
    return next(b["shape"] for b in bodies if b["id"] == "body1")


# the inner wall at +x: x = (width-8)/2, z from -2.. up; click 4 mm up the wall
def _inner_point(width):
    return [(width - 8) / 2, 0.0, 5.0]


def test_press_pull_face_follows_the_wall_after_widening():
    stored = _author(40, "face", _inner_point(40))
    assert stored["by"] == "match" and stored["body"] == "body1", stored
    point = {"kind": "face", "by": "nearest", "point": _inner_point(40), "body": "body1"}
    pp = lambda sel: {"id": "pp", "type": "press-pull", "operation": "join", "distance": 2,
                      "body": "body1", "face": sel}
    # the user widens the channel by 20 mm AFTER pressing
    err, bodies = _build(_doc(60, [pp(stored)]))
    assert not err, err
    s = _body1(bodies)
    base_err, base_bodies = _build(_doc(60))
    assert not base_err, base_err
    # joined 2 mm onto the inner wall: 2 * (wall area 20 x 12) more material
    gained = s.volume - _body1(base_bodies).volume
    assert abs(gained - 2 * 20 * 12) < 1e-3, gained
    print(PASS, "by:match press/pull still pushes the inner wall after the channel is widened")
    # the old point shape binds a different face (the slot floor, 7 mm from it)
    err2, bodies2 = _build(_doc(60, [pp(point)]))
    gained2 = _body1(bodies2).volume - _body1(base_bodies).volume if not err2 else None
    assert err2 or abs(gained2 - 2 * 20 * 12) > 1e-3, "the point pick unexpectedly survived"
    print(PASS, "the stored point it replaces binds the wrong face on the same edit")


def test_fillet_edge_follows_after_widening():
    # top rim of the +x inner wall, running along y
    pick = [(40 - 8) / 2, 0.0, 10.0]
    stored = _author(40, "edge", pick)
    assert stored["by"] == "match" and stored["body"] == "body1", stored
    fil = {"id": "fl", "type": "fillet", "edges": stored, "radius": 1}
    err, bodies = _build(_doc(60, [fil]))
    assert not err, err
    base_err, base_bodies = _build(_doc(60))
    removed = _body1(base_bodies).volume - _body1(bodies).volume
    # one straight 20 mm edge rounded at r=1: (1 - pi/4) * 1^2 * 20 removed
    expect = (1 - 3.141592653589793 / 4) * 20
    assert abs(removed - expect) < 1e-2, (removed, expect)
    print(PASS, "by:match fillet rounds the same wall edge after the channel is widened")


if __name__ == "__main__":
    test_press_pull_face_follows_the_wall_after_widening()
    test_fillet_edge_follows_after_widening()
