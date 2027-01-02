"""Every red by:"nearest" up-to offers Re-pick, and the refusals say it plainly.

(1) A by:"nearest" up-to whose click finds a face the pushed face runs ALONGSIDE
    (the face moves parallel to it, so it can never reach it) was refused with
    an UNCODED "parallel to the 'up to' surface" message when the click still
    lay on that face's plane. Uncoded and without `at`, the timeline could only
    offer "Show", never Re-pick (field doc: tonight's f22). It now refuses with
    a repairable code and `at` = the stored point, the same way the off-plane
    stale case and the buried-click case already do.
(2) The nearest-tie refusal put raw coordinates, areas and millimetre
    distances in front of the user. The message now says plainly that two
    faces are equally close; the numbers stay in the diagnostic payload
    (`candidates`, `candidateFps` with `dist`) for tools and agents.
(3) The parallel, "Join added no material" and "The sketch this ... is made from
    is not in the document" messages carry no em-dash.

Entered through the server rebuild (server._rebuild_job), the reply the app
reads. Oracles: the feature that is red, its code, its `at`, the body volume
and bbox left untouched, and what a repairable-diagnostic lookup would find
(repickReference.ts repairableDiagFor, in Python).

Run: uv run python test_upto_parallel_repick.py
"""
import os
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import builder  # noqa: E402
import errors as errors_mod  # noqa: E402

PASS = "  ok"
EM_DASH = "—"
REPAIRABLE = {"ambiguousReference", "referenceNotFound", "matchImplausible"}

BOX1 = {"id": "b1", "type": "box", "length": 20, "width": 20, "height": 10}  # x,y -10..10, z -5..5
BOX2 = {"id": "b2", "type": "box", "length": 20, "width": 20, "height": 10}
MV = {"id": "mv", "type": "move", "dx": 30, "dy": 0, "dz": 0, "rx": 0, "ry": 0, "rz": 0,
      "bodies": ["body2"]}  # body2 x 20..40
TOP = {"kind": "face", "by": "nearest", "point": [0, 0, 5]}
WALL_CLICK = [20.0, 0.0, 0.0]  # ON body2's -x wall: that face runs alongside body1's top's travel


def _reply(features):
    import server
    reply = server._rebuild_job({"parameters": {}, "features": features}, 0.1)
    assert "error" not in reply, reply.get("error")
    return reply


def _repairable(reply, fid):
    """repickReference.ts repairableDiagFor, in Python: the diagnostic the
    timeline turns into a "Re-pick face" entry."""
    return [d for d in reply.get("diagnostics") or ()
            if d.get("feature_id") == fid and d.get("code") in REPAIRABLE
            and isinstance(d.get("at"), list)]


def _err(reply, fid):
    return next((e for e in reply.get("featureErrors") or () if e.get("feature_id") == fid), None)


def _body1(features):
    _p, _e, bodies = builder.rebuild({"parameters": {}, "features": features}, diagnostics=[])
    return next(b["shape"] for b in bodies if b["id"] == "body1")


def test_press_pull_parallel_nearest_up_to_offers_repick():
    pp = {"id": "pp", "type": "press-pull", "operation": "join", "distance": 0,
          "body": "body1", "face": TOP,
          "upTo": {"kind": "face", "by": "nearest", "point": WALL_CLICK}}
    feats = [BOX1, BOX2, MV, pp]
    reply = _reply(feats)
    e = _err(reply, "pp")
    assert e is not None, reply.get("featureErrors")
    assert e.get("code") in REPAIRABLE, e
    assert EM_DASH not in e["message"], e["message"]
    assert "Re-pick" in e["message"], e["message"]
    rep = _repairable(reply, "pp")
    assert len(rep) == 1, reply.get("diagnostics")
    assert rep[0]["at"] == WALL_CLICK, rep[0]
    assert EM_DASH not in rep[0]["reason"], rep[0]
    b1 = _body1(feats)  # the press/pull is left out: body1 is untouched
    assert abs(b1.volume - 4000) < 1e-3, b1.volume
    assert abs(b1.bounding_box().max.Z - 5) < 1e-6
    print(PASS, "press/pull: a nearest up-to on a face it runs alongside is red WITH Re-pick")


def test_extrude_parallel_nearest_up_to_offers_repick():
    sq = {"id": "s", "type": "sketch", "plane": "XY", "entities": [
        {"type": "line", "id": f"l{i}", "x1": a, "y1": b, "x2": c, "y2": d}
        for i, (a, b, c, d) in enumerate([(-50, 0, -40, 0), (-40, 0, -40, 10),
                                          (-40, 10, -50, 10), (-50, 10, -50, 0)])]}
    ex = {"id": "ex", "type": "extrude", "sketch": "s", "regions": [[-45, 5, 0]],
          "distance": 1, "operation": "new",
          "upTo": {"kind": "face", "by": "nearest", "point": WALL_CLICK}}
    reply = _reply([BOX1, BOX2, MV, sq, ex])
    e = _err(reply, "ex")
    assert e is not None, reply.get("featureErrors")
    assert e.get("code") in REPAIRABLE, e
    assert EM_DASH not in e["message"], e["message"]
    rep = _repairable(reply, "ex")
    assert len(rep) == 1 and rep[0]["at"] == WALL_CLICK, reply.get("diagnostics")
    assert len(reply["bodies"]) == 2, [b.get("id") for b in reply["bodies"]]  # no third body
    print(PASS, "extrude: a nearest up-to on a face it runs alongside is red WITH Re-pick")


def test_a_reachable_nearest_up_to_is_unchanged():
    # control: body2's top is reachable from body1's top
    mv = dict(MV, dx=0, dz=15)  # body2 z 10..20, straight above
    pp = {"id": "pp", "type": "press-pull", "operation": "join", "distance": 0,
          "body": "body1", "face": TOP,
          "upTo": {"kind": "face", "by": "nearest", "point": [0, 0, 10]}}
    feats = [BOX1, BOX2, mv, pp]
    reply = _reply(feats)
    assert not reply.get("featureErrors"), reply.get("featureErrors")
    b1 = _body1(feats)
    assert abs(b1.volume - 20 * 20 * 15) < 1e-3, b1.volume
    assert abs(b1.bounding_box().max.Z - 10) < 1e-6
    print(PASS, "a reachable nearest up-to still builds to z=10")


def test_match_parallel_up_to_message_has_no_em_dash():
    # by:"match" has no click to re-pick from; it stays red, worded without an em-dash
    from geom_select import face_fingerprint
    _p, _e, bodies = builder.rebuild({"parameters": {}, "features": [BOX1, BOX2, MV]})
    b2 = next(b["shape"] for b in bodies if b["id"] == "body2")
    wall = min(b2.faces(), key=lambda f: f.center().X)
    up = {"kind": "face", "by": "match", "fp": face_fingerprint(wall, b2), "body": "body2"}
    pp = {"id": "pp", "type": "press-pull", "operation": "join", "distance": 0,
          "body": "body1", "face": TOP, "upTo": up}
    reply = _reply([BOX1, BOX2, MV, pp])
    e = _err(reply, "pp")
    assert e is not None and "parallel" in e["message"], reply.get("featureErrors")
    assert EM_DASH not in e["message"], e["message"]
    print(PASS, "a by:match up-to it can never reach is red, worded without an em-dash")


def test_nearest_tie_message_is_plain_and_the_numbers_stay_in_the_payload():
    # body2 z 10..20 above body1; the point sits off body2's top-right edge,
    # 1 mm from its top AND 1 mm from its x=10 wall: no face wins.
    mv = dict(MV, dx=0, dz=15)
    pp = {"id": "pp", "type": "press-pull", "operation": "join", "distance": 0,
          "body": "body1", "face": TOP,
          "upTo": {"kind": "face", "by": "nearest", "point": [11, 0, 21]}}
    reply = _reply([BOX1, BOX2, mv, pp])
    e = _err(reply, "pp")
    assert e is not None and e.get("code") == errors_mod.AMBIGUOUS_REFERENCE, reply.get("featureErrors")
    msg = e["message"]
    assert "equally close" in msg and "Re-pick" in msg, msg
    for raw in ("area ", "mm vs", "(11.00", "a face at ("):
        assert raw not in msg, (raw, msg)
    assert EM_DASH not in msg, msg
    rep = _repairable(reply, "pp")
    assert rep and rep[0]["at"] == [11, 0, 21], reply.get("diagnostics")
    tie = next(d for d in rep if d.get("candidates"))
    assert len(tie["candidates"]) == 2 and all("area" in c for c in tie["candidates"]), tie
    assert all(isinstance(c.get("dist"), float) for c in tie.get("candidateFps") or [{}]), tie
    assert len(tie.get("candidateFps") or []) == 2, tie
    print(PASS, "a nearest tie says 'equally close' plainly; coordinates stay in the payload")


def test_join_and_sketch_refusals_have_no_em_dash():
    # Join added no material: an extrude joined entirely inside body1
    sq = {"id": "s", "type": "sketch", "plane": "XY", "entities": [
        {"type": "line", "id": f"l{i}", "x1": a, "y1": b, "x2": c, "y2": d}
        for i, (a, b, c, d) in enumerate([(-2, -2, 2, -2), (2, -2, 2, 2), (2, 2, -2, 2), (-2, 2, -2, -2)])]}
    ex = {"id": "ex", "type": "extrude", "sketch": "s", "regions": [[0, 0, 0]],
          "distance": 2, "operation": "join"}
    reply = _reply([BOX1, sq, ex])
    e = _err(reply, "ex")
    assert e is not None and "added no material" in e["message"], reply.get("featureErrors")
    assert EM_DASH not in e["message"], e["message"]
    # the sketch an extrude is made from is not in the document
    ex2 = {"id": "ex2", "type": "extrude", "sketch": "nope", "regions": [[0, 0, 0]],
           "distance": 2, "operation": "new"}
    reply = _reply([BOX1, ex2])
    e = _err(reply, "ex2")
    assert e is not None and "not in the document" in e["message"], reply.get("featureErrors")
    assert EM_DASH not in e["message"], e["message"]
    print(PASS, "'Join added no material' and 'the sketch ... is not in the document' have no em-dash")


def test_lossy_reasons_have_no_em_dash():
    import geom_select as gs
    for r in (gs.REASON_TIE_CANONICAL, gs.REASON_TIE_NTH, gs.REASON_MARGINAL):
        assert EM_DASH not in r, r
    print(PASS, "REASON_TIE_* and REASON_MARGINAL have no em-dash")


if __name__ == "__main__":
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    only = sys.argv[1:]
    for t in tests:
        if not only or any(o in t.__name__ for o in only):
            t()
    print("all passed")
