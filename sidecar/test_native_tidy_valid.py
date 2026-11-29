"""The tidy-up after a boolean never hands back a body less valid than the boolean.

Edit-chain fuzz, 2026-11-23: three plain Press/Pulls on a body made in
SindriCAD (the battery's prismatic-0000 plate: push the bottom in 0.5 mm, out
1 mm, then the top out 1 mm) ended in an INVALID body with a green chip. The
raw fuse was valid (29 faces); the face merge after it came back with 25 faces
and BRepCheck_UnorientableShape on one face. That face was not one the merge
made: it is the wall of the 2.92 mm hole, which the merge tried to join with
its own 1 mm extension, gave up on, and left with a second pcurve written
into the arc they share (in place, on a face the tidy-up reported as
unchanged). A native body took no check at all, so nothing saw it.

Now the faces around the edit that the merge may have rewritten in place (on
the same surface as a face the boolean made or the merge dissolved, across an
edge) are checked one by one with the faces the tidy-up made. A face broken
that way is kept out of a second merge, which tidies the rest: 19 valid faces
(the plate's 18 and one seam around the hole's wall) where the raw fuse has 29.

Run:  uv run python test_native_tidy_valid.py
"""

import builder
from OCP.BRepCheck import BRepCheck_Analyzer

from test_shell_broken import _plate

PASS = "✓"


def _pp(i, point, d):
    return {"id": f"pp{i}", "type": "press-pull",
            "face": {"kind": "face", "by": "nearest", "point": point, "body": "body1"},
            "distance": d, "operation": "join" if d > 0 else "cut", "body": "body1"}


BOTTOM = [0.4096, 0.2836, -3.665]
TOP = [-0.235, 14.524, 3.665]
CHAIN = [_pp(1, BOTTOM, -0.5), _pp(2, BOTTOM, 1), _pp(3, TOP, 1)]
# Plate 14,883.178 mm3; -0.5 mm on the bottom face (2,114.80 mm2), +1 on it,
# +1 on the top face (1,878.91 mm2).
VOLUMES = [13825.777, 15940.578, 17819.487]


def _check(bodies, i):
    s = bodies[0]["shape"]
    assert len(bodies) == 1 and s.solids(), bodies
    assert abs(s.volume - VOLUMES[i]) < 1e-2, (i, s.volume, VOLUMES[i])
    assert BRepCheck_Analyzer(s.wrapped).IsValid(), (
        f"Press/Pull {i + 1} of the chain handed back an INVALID body "
        f"({len(s.faces())} faces) with no error")
    # The plate has 18 faces and a Press/Pull of a whole face adds none once
    # tidied; the last one keeps the hole's wall apart from its extension.
    assert len(s.faces()) <= (18 if i < 2 else 19), (i, len(s.faces()))


def test_the_chain_stays_valid_through_rebuild():
    """RED before the fix: step 3 gave 25 faces, invalid, no error."""
    feats = _plate()
    for i, f in enumerate(CHAIN):
        feats = feats + [f]
        _p, err, bodies = builder.rebuild({"parameters": {}, "features": feats})
        assert not err, err
        _check(bodies, i)
    print(f"{PASS} three Press/Pulls on the native plate: every body valid, "
          f"{len(bodies[0]['shape'].faces())} faces at the end")


def test_the_chain_stays_valid_through_rebuild_cached():
    """The app's path: each edit resumes from the previous one's checkpoint."""
    feats = _plate()
    for i, f in enumerate(CHAIN):
        feats = feats + [f]
        _p, err, bodies = builder.rebuild_cached({"parameters": {}, "features": feats})
        assert not err, err
        _check(bodies, i)
    print(f"{PASS} the same chain through rebuild_cached: every body valid")


if __name__ == "__main__":
    test_the_chain_stays_valid_through_rebuild()
    test_the_chain_stays_valid_through_rebuild_cached()
    print("\nall native tidy-up validity tests passed")
