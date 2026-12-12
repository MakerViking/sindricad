"""Up-to targets resolve like every other reference (widen-timeline fix 6).

`_up_to_target` used to (a) search a `by:"match"` upTo only in the body being
modified, so a target on ANOTHER body bound a wrong face or none, and (b) run a
bare min() over every face for `by:"nearest"`, which binds the wrong face in
silence when two are equally close. (c) An up-to already level with the face
was always a red refusal; on a REBUILD (`upToLevelOk`, set once the feature
built fine) it is amber, because the user's intent is satisfied.

The shape an upTo by:"match" must have:
    {"kind": "face", "by": "match", "fp": <face fingerprint>, "body": "<id of the body the face is ON>"}

Oracles are bound geometry, volume and bbox, never error counts.

Run: uv run python test_upto_resolution.py
"""

import os

os.environ.setdefault("SINDRI_DISK_CACHE", "0")

from builder import rebuild
from geom_select import face_fingerprint

PASS = "  ok"

BOX1 = {"id": "b1", "type": "box", "length": 20, "width": 20, "height": 10}  # z -5..5
BOX2 = {"id": "b2", "type": "box", "length": 20, "width": 20, "height": 10}
TOP = {"kind": "face", "by": "nearest", "point": [0, 0, 5]}


def _mv(dz):
    return {"id": "mv", "type": "move", "dx": 0, "dy": 0, "dz": dz, "rx": 0, "ry": 0,
            "rz": 0, "bodies": ["body2"]}


def _body(bodies, bid):
    return next(b["shape"] for b in bodies if b["id"] == bid)


def _fp_of_bottom_of_body2(dz):
    _p, err, bodies = rebuild({"parameters": {}, "features": [BOX1, BOX2, _mv(dz)]})
    assert not err, err
    b2 = _body(bodies, "body2")
    face = min(b2.faces(), key=lambda f: f.center().Z)
    return face_fingerprint(face, b2)


def _pp(up, **extra):
    return dict({"id": "pp", "type": "press-pull", "operation": "join", "distance": 0,
                 "body": "body1", "face": TOP, "upTo": up}, **extra)


def _run(features):
    diag = []
    _p, err, bodies = rebuild({"parameters": {}, "features": features}, diagnostics=diag)
    return err, diag, bodies


def test_match_up_to_resolves_on_the_body_it_names():
    fp = _fp_of_bottom_of_body2(15)  # body2 z 10..20
    up = {"kind": "face", "by": "match", "fp": fp, "body": "body2"}
    err, _d, bodies = _run([BOX1, BOX2, _mv(15), _pp(up)])
    assert not err, err
    bb = _body(bodies, "body1").bounding_box()
    assert abs(bb.max.Z - 10) < 1e-6 and abs(bb.min.Z + 5) < 1e-6, (bb.min.Z, bb.max.Z)
    assert abs(_body(bodies, "body1").volume - 20 * 20 * 15) < 1e-3
    print(PASS, "a by:match upTo binds the face on ITS body: top grew from z=5 to z=10")


def test_nearest_up_to_tie_refuses():
    # body2 z 10..20; the point sits off its top-right edge, 1 mm from the top
    # face AND 1 mm from the x=10 wall: no face wins.
    up = {"kind": "face", "by": "nearest", "point": [11, 0, 21]}
    err, diag, bodies = _run([BOX1, BOX2, _mv(15), _pp(up)])
    assert err and err[0]["feature_id"] == "pp", err
    assert err[0].get("code") == "ambiguousReference", err
    assert any(d.get("code") == "ambiguousReference" for d in diag), diag
    assert abs(_body(bodies, "body1").volume - 4000) < 1e-3  # untouched
    print(PASS, "a tied by:nearest upTo refuses instead of binding one silently")


def test_nearest_up_to_clear_pick_still_works():
    up = {"kind": "face", "by": "nearest", "point": [0, 0, 10]}
    err, _d, bodies = _run([BOX1, BOX2, _mv(15), _pp(up)])
    assert not err, err
    assert abs(_body(bodies, "body1").bounding_box().max.Z - 10) < 1e-6
    print(PASS, "an unambiguous by:nearest upTo on another body is unchanged")


def test_level_up_to_is_red_at_creation_and_amber_on_rebuild():
    fp = _fp_of_bottom_of_body2(10)  # body2 z 5..15, touching body1's top
    up = {"kind": "face", "by": "match", "fp": fp, "body": "body2"}
    err, _d, bodies = _run([BOX1, BOX2, _mv(10), _pp(up)])
    assert err and "already level" in err[0]["message"], err  # creation: refused
    err, diag, bodies = _run([BOX1, BOX2, _mv(10), _pp(up, upToLevelOk=True)])
    assert not err, err
    assert any(d.get("code") == "upToLevel" and d.get("feature_id") == "pp"
               and d.get("reason") for d in diag), diag
    b1 = _body(bodies, "body1")
    assert abs(b1.volume - 4000) < 1e-3 and abs(b1.bounding_box().max.Z - 5) < 1e-6
    print(PASS, "already-level: red at creation, amber (upToLevel) on rebuild, body unchanged")


def _reply(features):
    import server
    reply = server._rebuild_job({"parameters": {}, "features": features}, 0.1)
    assert "error" not in reply, reply.get("error")
    return reply


def _level_notes(reply):
    """The upToLevel notes the user SEES: a chip and a toast need a `reason`
    (reasonedByFeature in src/features/splitWarnings.ts)."""
    return [d for d in reply.get("diagnostics") or () if d.get("code") == "upToLevel" and d.get("reason")]


def _acknowledged(reply):
    return [d for d in reply.get("diagnostics") or ()
            if d.get("code") == "upToLevel" and d.get("acknowledged") and not d.get("reason")]


def test_level_up_to_says_so_once_then_the_stamped_rebuilds_are_silent():
    # Thomas's leatherman: f11 came level after a sketch edit and the amber
    # "already level" chip then lit on EVERY widen of a correct model. The note
    # is said on the build where it is first level; the store then stamps
    # `upToLevelSeen` (store.maybeStampUpToLevelOk) and later level rebuilds are
    # silent. Entered through the server's rebuild reply, which is what the
    # timeline paints.
    fp = _fp_of_bottom_of_body2(10)  # body2 z 5..15: its bottom is level with body1's top
    up = {"kind": "face", "by": "match", "fp": fp, "body": "body2"}
    feats = [BOX1, BOX2, _mv(10), _pp(up, upToLevelOk=True)]
    first = _reply(feats)
    assert not first.get("featureErrors"), first.get("featureErrors")
    notes = _level_notes(first)
    assert len(notes) == 1 and notes[0]["feature_id"] == "pp", first.get("diagnostics")
    # the store's stamp, in Python: the reply carried the note for pp
    stamped = [BOX1, BOX2, _mv(10), _pp(up, upToLevelOk=True, upToLevelSeen=True)]
    for n in range(2):
        again = _reply(stamped)
        assert not again.get("featureErrors"), again.get("featureErrors")
        assert not _level_notes(again), (n, again.get("diagnostics"))
        # still in the reply for an agent (MCP), acknowledged and reasonless
        ack = _acknowledged(again)
        assert len(ack) == 1 and ack[0]["feature_id"] == "pp", (n, again.get("diagnostics"))
    err, _d, bodies = _run(stamped)
    assert not err, err
    b1 = _body(bodies, "body1")
    # the satisfied up-to still keeps the body as it was: nothing moved
    assert abs(b1.volume - 4000) < 1e-3 and abs(b1.bounding_box().max.Z - 5) < 1e-6
    # the stamp only quiets a LEVEL build: a target that moves away still pushes
    fp12 = _fp_of_bottom_of_body2(12)  # body2 z 7..17
    up12 = {"kind": "face", "by": "match", "fp": fp12, "body": "body2"}
    err, moved_diag, bodies = _run([BOX1, BOX2, _mv(12), _pp(up12, upToLevelOk=True, upToLevelSeen=True)])
    assert not err, err
    assert not [d for d in moved_diag if d.get("code") == "upToLevel"], moved_diag
    b1 = _body(bodies, "body1")
    assert abs(b1.volume - 20 * 20 * 12) < 1e-3 and abs(b1.bounding_box().max.Z - 7) < 1e-6
    # and the stamp never turns a creation refusal into silence (no upToLevelOk)
    err, _d, _b = _run([BOX1, BOX2, _mv(10), _pp(up, upToLevelSeen=True)])
    assert err and "already level" in err[0]["message"], err
    print(PASS, "already-level: said once, then acknowledged (no chip) on the stamped rebuilds; real moves still push")


def test_match_up_to_without_body_still_binds_on_another_body():
    fp = _fp_of_bottom_of_body2(15)
    up = {"kind": "face", "by": "match", "fp": fp}  # older document: no body
    err, _d, bodies = _run([BOX1, BOX2, _mv(15), _pp(up)])
    assert not err, err
    bb = _body(bodies, "body1").bounding_box()
    assert abs(bb.max.Z - 10) < 1e-6, bb.max.Z
    print(PASS, "a body-less by:match upTo falls back across bodies")


def test_extrude_level_up_to_stays_red_even_when_flagged():
    # Decision: an EXTRUDE up to a target level with its sketch builds no body at
    # all, so "intent satisfied, keep the body" has no meaning (a press/pull keeps
    # the body it already had). It stays a red refusal on a rebuild too, and the
    # `upToLevelOk` flag is neither stamped nor read for extrude.
    sq = {"id": "s", "type": "sketch", "plane": "XY", "entities": [
        {"type": "line", "id": f"l{i}", "x1": a, "y1": b, "x2": c, "y2": d}
        for i, (a, b, c, d) in enumerate([(0, 0, 10, 0), (10, 0, 10, 10), (10, 10, 0, 10), (0, 10, 0, 0)])]}
    feats = [sq, {"id": "dp", "type": "datumPlane", "plane": "XY", "offset": 0},
             {"id": "e", "type": "extrude", "sketch": "s", "regions": [[5, 5, 0]], "distance": 1,
              "operation": "new", "upToPlane": "dp", "upToLevelOk": True}]
    err, _d, bodies = _run(feats)
    assert err and err[0]["feature_id"] == "e" and "already level" in err[0]["message"], err
    assert not bodies, [b["id"] for b in bodies]
    print(PASS, "extrude up-to level with its sketch stays red and makes no body")


def test_level_up_to_without_diagnostics_still_builds():
    # Export, mass properties and interference rebuild WITHOUT a diagnostics
    # list. The level note used to append to None: AttributeError, the whole
    # Press/Pull missing from the exported file while the viewport showed it
    # green, and the cached error then lit red on the next interactive build.
    import builder
    fp = _fp_of_bottom_of_body2(10)
    up = {"kind": "face", "by": "match", "fp": fp, "body": "body2"}
    doc = {"parameters": {}, "features": [BOX1, BOX2, _mv(10), _pp(up, upToLevelOk=True)]}
    _p, err, bodies = rebuild(doc)  # diagnostics=None
    assert not err, err
    assert abs(_body(bodies, "body1").volume - 4000) < 1e-3
    builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
    _p, err, _b = builder.rebuild_cached(doc)  # an export: no diagnostics
    assert not err, err
    _p, err, after = builder.rebuild_cached(doc, diagnostics=[])  # the next interactive build
    assert not err, err  # the export's failure is not replayed as a red feature
    assert abs(_body(after, "body1").volume - 4000) < 1e-3
    print(PASS, "a level up-to builds without a diagnostics list, and the next build is not red")


def main():
    test_match_up_to_without_body_still_binds_on_another_body()
    test_match_up_to_resolves_on_the_body_it_names()
    test_nearest_up_to_tie_refuses()
    test_nearest_up_to_clear_pick_still_works()
    test_level_up_to_is_red_at_creation_and_amber_on_rebuild()
    test_level_up_to_says_so_once_then_the_stamped_rebuilds_are_silent()
    test_extrude_level_up_to_stays_red_even_when_flagged()
    test_level_up_to_without_diagnostics_still_builds()
    print("ALL PASS")


if __name__ == "__main__":
    main()
