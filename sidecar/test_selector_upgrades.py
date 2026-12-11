"""by:"nearest" picks are upgraded to by:"match" (widen-timeline fix 8).

After a CLEAN rebuild the reply carries, for every nearest face/edge pick (and
upTo) that bound unambiguously, its by:"match" fingerprint. Oracles: what the
upgrade is, that applying it keeps the geometry identical (faces, volume, bbox)
and that nothing is offered on a tie, an error, a diagnostic or a plane anchor.

Run: uv run python test_selector_upgrades.py
"""
import contextlib
import copy
import io
import re
import shutil
import tempfile
import time

import builder
from builder import rebuild_cached
from geom_select import REASON_MARGINAL

BOX1 = {"id": "b1", "type": "box", "length": 20, "width": 20, "height": 10}  # z -5..5
BOX2 = {"id": "b2", "type": "box", "length": 20, "width": 20, "height": 10}
MV = {"id": "mv", "type": "move", "dx": 0, "dy": 0, "dz": 15, "rx": 0, "ry": 0, "rz": 0,
      "bodies": ["body2"]}  # body2 z 10..20
FILLET = {"id": "fl", "type": "fillet", "radius": 1,
          "edges": [{"kind": "edge", "by": "nearest", "point": [0, -10, 5], "body": "body1"}]}
PP = {"id": "pp", "type": "press-pull", "operation": "join", "distance": 0, "body": "body1",
      "face": {"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": "body1"},
      "upTo": {"kind": "face", "by": "nearest", "point": [0, 0, 10]}}


def _build(features):
    doc = {"parameters": {}, "features": features}
    up, diag = [], []
    _p, err, bodies = rebuild_cached(doc, diagnostics=diag, upgrades=up)
    return doc, err, diag, bodies, up


def _sig(bodies):
    out = []
    for b in bodies:
        s = b["shape"]
        bb = s.bounding_box()
        out.append((b["id"], len(s.faces()), round(s.volume, 3),
                    tuple(round(v, 3) for v in (bb.min.X, bb.min.Y, bb.min.Z,
                                                bb.max.X, bb.max.Y, bb.max.Z))))
    return sorted(out)


def apply(features, ups):
    """What the store does: replace the selector at (feature, field, index)."""
    feats = copy.deepcopy(features)
    for u in ups:
        f = next(x for x in feats if x["id"] == u["feature"])
        v = f[u["field"]]
        s = v[u["index"]] if "index" in u else v
        assert s["by"] == "nearest" and s["point"] == u["point"]
        new = {"kind": u["kind"], "by": "match", "fp": u["fp"]}
        if s.get("body"):
            new["body"] = s["body"]
        if u.get("body"):
            new["body"] = u["body"]
        if "index" in u:
            v[u["index"]] = new
        else:
            f[u["field"]] = new
    return feats


def test_clean_build_offers_upgrades_and_they_build_the_same():
    feats = [BOX1, BOX2, MV, PP, FILLET]
    _doc, err, diag, bodies, ups = _build(feats)
    assert not err and not diag, (err, diag)
    keys = sorted((u["feature"], u["field"]) for u in ups)
    assert keys == [("fl", "edges"), ("pp", "face"), ("pp", "upTo")], keys
    up_to = next(u for u in ups if u["field"] == "upTo")
    assert up_to["kind"] == "face" and up_to["body"] == "body2", up_to
    assert next(u for u in ups if u["field"] == "edges")["index"] == 0
    before = _sig(bodies)
    _d2, err2, diag2, bodies2, ups2 = _build(apply(feats, ups))
    assert not err2 and not diag2, (err2, diag2)
    assert _sig(bodies2) == before, (_sig(bodies2), before)
    assert ups2 == [], ups2  # nothing left to upgrade


def test_a_tied_pick_is_not_upgraded():
    # the box centre is 5 mm from the top AND the bottom face: a genuine tie, which
    # `nth` resolves but records as a diagnostic, so the build offers nothing
    tied = {"id": "pp", "type": "press-pull", "operation": "join", "distance": 2, "body": "body1",
            "face": {"kind": "face", "by": "nearest", "point": [0, 0, 0], "nth": 0, "body": "body1"}}
    ok = dict(FILLET)
    _doc, err, diag, _b, ups = _build([BOX1, tied, ok])
    assert diag, "the tie must be recorded for this test to mean anything"
    # the tied pick stays nearest; the clean fillet after it (an amber feature is
    # not a red one) is hardened
    assert [u["feature"] for u in ups] == ["fl"], ups


def test_an_unchanged_warm_document_is_still_upgraded_until_the_upgrade_lands():
    import builder
    feats = [BOX1, BOX2, MV, PP, FILLET]
    _build(feats)                       # warm RAM cache
    builder._UPGRADE_SEEN.clear()       # a fresh worker / reopened document
    _doc, err, _d, _b, ups = _build(feats)
    assert not err and len(ups) == 3, (err, ups)
    # the store did not apply them (a preview build, a reply overtaken by an edit):
    # the unchanged document is offered them again rather than resumed past
    _doc, err, _d, _b, again = _build(feats)
    assert len(again) == 3, again
    # once they land there is nothing left to offer, and the resume cap is gone
    done = apply(feats, ups)
    _build(done)
    _doc, err, _d, _b, after = _build(done)
    assert after == [], after
    assert _resume_from(done) == len(done), _resume_from(done)


def test_a_red_feature_offers_nothing_for_itself_or_anything_after_it():
    bad = {"id": "bad", "type": "fillet", "radius": 500,
           "edges": [{"kind": "edge", "by": "nearest", "point": [0, -10, 5]}]}
    after = dict(FILLET, id="after", edges=[{"kind": "edge", "by": "nearest",
                                             "point": [10, 0, 5], "body": "body1"}])
    _doc, err, _diag, _b, ups = _build([BOX1, PP | {"upTo": None}, bad, after])
    assert err and err[0]["feature_id"] == "bad", "the fillet must fail for this test to mean anything"
    # the press/pull BEFORE the red feature is hardened; the red one and the one
    # built on top of it are not
    assert [(u["feature"], u["field"]) for u in ups] == [("pp", "face")], ups


def _widened_match_doc(length):
    """The upgraded document after sketch-like widening of box b1: the match
    fingerprints are now stale and resolve with a lossy-match note."""
    feats = [BOX1, BOX2, MV, PP, FILLET]
    _d, err, diag, _b, ups = _build(feats)
    assert not err and not diag
    return [dict(f, length=length) if f["id"] == "b1" else f for f in apply(feats, ups)]


def test_a_lossy_match_note_refreshes_the_fingerprint_and_is_gone_next_build():
    doc = _widened_match_doc(30)
    _d, err, diag, bodies, ups = _build(doc)
    assert not err and diag, (err, diag)  # the builder still records the note...
    refresh = [u for u in ups if u.get("refresh")]
    assert sorted(u["feature"] for u in refresh) == ["fl", "pp"], ups
    assert all(u["old"] for u in refresh)
    # ...marked as refreshed, so the reply leaves it out (see the server test)
    marginal = [d for d in diag if d.get("reason") == REASON_MARGINAL]
    assert marginal and all(d.get("refreshed") for d in marginal), marginal
    # apply the refresh the way the store does: same selector, new fingerprint
    feats = copy.deepcopy(doc)
    for u in refresh:
        f = next(x for x in feats if x["id"] == u["feature"])
        v = f[u["field"]]
        s = v[u["index"]] if "index" in u else v
        assert s["fp"] == u["old"]
        s["fp"] = u["fp"]
    before = _sig(bodies)
    _d, err2, diag2, bodies2, ups2 = _build(feats)
    assert not err2 and not diag2, (err2, diag2)  # the note is gone
    assert _sig(bodies2) == before  # and the geometry did not move
    assert ups2 == [], ups2  # a close match has nothing to refresh


def test_a_lossy_note_does_not_block_upgrading_a_nearest_pick_in_a_later_feature():
    doc = _widened_match_doc(30)
    later = dict(FILLET, id="later", edges=[{"kind": "edge", "by": "nearest",
                                             "point": [-15, 0, 5], "body": "body1"}])
    _d, err, diag, _b, ups = _build(doc + [later])
    assert not err and diag, (err, diag)
    assert any(u["feature"] == "later" and not u.get("refresh") for u in ups), ups


def test_a_refresh_is_not_offered_after_a_red_feature():
    doc = _widened_match_doc(30)
    bad = {"id": "bad", "type": "fillet", "radius": 500,
           "edges": [{"kind": "edge", "by": "nearest", "point": [0, 10, -5], "body": "body1"}]}
    stale_after = dict(FILLET, id="fl2")  # a stale match pick behind the red feature
    stale_after["edges"] = copy.deepcopy(doc[-1]["edges"])
    _d, err, _g, _b, ups = _build(doc + [bad, stale_after])
    assert err and err[0]["feature_id"] == "bad", err
    assert not [u for u in ups if u["feature"] in ("bad", "fl2")], ups


def test_plane_anchors_are_left_alone():
    dp = {"id": "dp", "type": "datumPlane", "plane": "XY",
          "face": {"kind": "face", "by": "nearest", "point": [0, 0, 5]}}
    _doc, err, diag, _b, ups = _build([BOX1, dp])
    assert not [u for u in ups if u["feature"] == "dp"], ups


def test_the_server_reply_carries_the_upgrades():
    import server
    import builder
    builder._UPGRADE_SEEN.clear()
    doc = {"parameters": {}, "features": [BOX1, BOX2, MV, PP, FILLET]}
    reply = server._rebuild_job(doc, 0.1)
    assert "error" not in reply, reply.get("error")
    ups = reply.get("selectorUpgrades")
    assert ups and len(ups) == 3, reply.keys()
    assert "featureError" not in reply


def _resume_from(features):
    import io, re, contextlib
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        _build(features)
    m = re.search(r"resume_from=(\d+)", buf.getvalue())
    return int(m.group(1)) if m else None


def test_a_tied_pick_does_not_cap_later_rebuilds():
    tied = {"id": "pp", "type": "press-pull", "operation": "join", "distance": 2, "body": "body1",
            "face": {"kind": "face", "by": "nearest", "point": [0, 0, 0], "nth": 0, "body": "body1"}}
    feats = [BOX1, tied, FILLET]
    _build(feats)  # first build: diagnostics (the tie), picks become seen
    r = _resume_from(feats)
    assert r is not None and r > 1, r  # resumes past the tied pick (feature index 1)


def test_widen_after_upgrade_builds_like_the_unupgraded_document():
    feats = [BOX1, BOX2, MV, PP, FILLET]
    _d, err, diag, _b, ups = _build(feats)
    assert not err and not diag
    wide = lambda fs: [dict(f, length=30) if f["id"] == "b1" else f for f in fs]
    _d, e1, g1, plain, _u = _build(wide(feats))
    _d, e2, g2, upg, _u = _build(wide(apply(feats, ups)))
    assert not e1 and not e2, (e1, e2)  # a lossy-match note is fine: the area changed
    assert _sig(upg) == _sig(plain), (_sig(upg), _sig(plain))


def _refresh_applied(doc, ups):
    """What the store does with a refresh: same selector, new fingerprint."""
    feats = copy.deepcopy(doc)
    for u in ups:
        if not u.get("refresh"):
            continue
        f = next(x for x in feats if x["id"] == u["feature"])
        v = f[u["field"]]
        s = v[u["index"]] if "index" in u else v
        assert s["fp"] == u["old"]
        s["fp"] = u["fp"]
    return feats


def _reply(features):
    import server
    reply = server._rebuild_job({"parameters": {}, "features": features}, 0.1)
    assert "error" not in reply, reply.get("error")
    return reply


def _lossy_notes(reply):
    return [d for d in reply.get("diagnostics") or () if d.get("reason") == REASON_MARGINAL]


def test_the_reply_that_refreshes_a_pick_does_not_show_its_lossy_note():
    """A widen makes every match pick on the widened body lossy. The reply that
    offers their refreshes must not light an amber chip for each of them: the
    note describes a reference that very reply repairs. After the refresh lands
    the next reply has nothing to say and the geometry has not moved."""
    doc = _widened_match_doc(30)
    _d, _e, _g, bodies, _u = _build(doc)
    first = _reply(doc)
    refresh = [u for u in first.get("selectorUpgrades") or () if u.get("refresh")]
    assert sorted(u["feature"] for u in refresh) == ["fl", "pp"], first.get("selectorUpgrades")
    assert _lossy_notes(first) == [], _lossy_notes(first)
    assert not first.get("diagnostics"), first.get("diagnostics")
    fixed = _refresh_applied(doc, refresh)
    second = _reply(fixed)
    assert not second.get("diagnostics"), second.get("diagnostics")
    assert not second.get("selectorUpgrades"), second.get("selectorUpgrades")
    _d, err2, _g2, bodies2, _u2 = _build(fixed)
    assert not err2 and _sig(bodies2) == _sig(bodies), (_sig(bodies2), _sig(bodies))


def test_a_note_whose_pick_is_not_refreshed_still_shows():
    """Behind a red feature nothing is refreshed, so the note is the only word
    the user gets that the reference was stretched: it must stay."""
    fl3 = dict(FILLET, id="fl3", edges=[{"kind": "edge", "by": "nearest",
                                         "point": [0, 10, -5], "body": "body1"}])
    feats = [BOX1, BOX2, MV, PP, FILLET, fl3]
    _d, err, diag, _b, ups = _build(feats)
    assert not err and not diag and len(ups) == 4, (err, diag, ups)
    wide = [dict(f, length=30) if f["id"] == "b1" else f for f in apply(feats, ups)]
    bad = {"id": "bad", "type": "fillet", "radius": 500,
           "edges": [{"kind": "edge", "by": "nearest", "point": [0, -10, -5], "body": "body1"}]}
    doc = wide[:-1] + [bad, wide[-1]]
    reply = _reply(doc)
    errs = reply.get("featureErrors") or [reply.get("featureError")]
    assert [e["feature_id"] for e in errs if e] == ["bad"], errs  # fl3 itself builds
    assert [d["feature_id"] for d in _lossy_notes(reply)] == ["fl3"], _lossy_notes(reply)
    refresh = [u["feature"] for u in reply.get("selectorUpgrades") or () if u.get("refresh")]
    assert sorted(refresh) == ["fl", "pp"], refresh  # before the red one: refreshed, quiet


def test_a_tie_on_one_edge_does_not_keep_its_siblings_lossy_notes():
    """A fillet whose saved edges all went lossy in a widen, one of them now a tie:
    the tie keeps its note (the one worth reading), the clear winners are refreshed
    and say nothing. Before, the tie held the whole feature back and every edge
    added its own "no longer a close match" line."""
    two = {"id": "f2e", "type": "fillet", "radius": 1, "edges": [
        {"kind": "edge", "by": "nearest", "point": [0, -10, 5], "body": "body1"},
        {"kind": "edge", "by": "nearest", "point": [0, 10, -5], "body": "body1"},
        {"kind": "edge", "by": "nearest", "point": [-10, 0, -5], "body": "body1"}]}
    feats = [BOX1, two]
    _d, err, diag, bodies0, ups = _build(feats)
    assert not err and not diag and len(ups) == 3, (err, diag, ups)
    wide = [dict(f, length=30) if f["id"] == "b1" else f for f in apply(feats, ups)]
    tied = wide[1]["edges"][1]["fp"]
    tied["mid"] = [0.0, 0.0, tied["mid"][2]]  # halfway between the two long bottom edges
    tied.pop("adj", None)  # which side of the body it bounds would break the tie
    reply = _reply(wide)
    assert not reply.get("featureError"), reply.get("featureError")
    reasons = [d["reason"] for d in reply.get("diagnostics") or ()]
    assert any(r.startswith("Several saved references matched equally") for r in reasons), reasons
    assert REASON_MARGINAL not in reasons, reasons
    refresh = sorted(u["index"] for u in reply.get("selectorUpgrades") or () if u.get("refresh"))
    assert refresh == [0, 2], reply.get("selectorUpgrades")
    # what bound is what the refreshed document binds: same faces, volume, box
    _d, e1, _g1, b1, _u1 = _build(wide)
    _d, e2, g2, b2, _u2 = _build(_refresh_applied(wide, reply["selectorUpgrades"]))
    assert not e1 and not e2 and _sig(b1) == _sig(b2), (_sig(b1), _sig(b2))
    assert [d["reason"] for d in g2 if d.get("reason") == REASON_MARGINAL] == [], g2


@contextlib.contextmanager
def _disk_cache():
    """A private checkpoint store that writes after EVERY feature (the real budget
    is ~1 s of build time, which these small documents never reach)."""
    import geomstore
    tmp = tempfile.mkdtemp(prefix="sindri_upg_test_")
    store = geomstore.Store(root=tmp)
    orig_store, orig_tick = builder._disk_store, builder._persist_tick

    def tick(persist, *a, **k):
        persist["budget_ms"] = 0.0
        return orig_tick(persist, *a, **k)
    builder._disk_store = lambda: store
    builder._persist_tick = tick
    try:
        yield
    finally:
        builder._disk_store, builder._persist_tick = orig_store, orig_tick
        _fresh_worker()
        shutil.rmtree(tmp, ignore_errors=True)


def _fresh_worker():
    builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
    builder._UPGRADE_SEEN.clear()
    builder._REFRESH_SEEN.clear()


def _quiet(fn, *a):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        out = fn(*a)
    m = re.search(r"resume_from=(\d+) src=(\w+)", buf.getvalue())
    return out, (int(m.group(1)), m.group(2)) if m else None


def test_a_reopened_document_on_a_warm_checkpoint_still_refreshes():
    """Reopen a document whose match picks went lossy (saved after a widen) in a
    new worker: the disk checkpoint replays the note without resolving the pick,
    so before this the refresh was never offered and the amber stayed."""
    doc = _widened_match_doc(30)
    with _disk_cache():
        _fresh_worker()
        _build(doc)                     # the session that saved it: checkpoints written
        _fresh_worker()                 # app restart, same document
        reply, where = _quiet(_reply, doc)
        assert where and where[1] == "disk", where  # it really did resume from disk
        refresh = [u for u in reply.get("selectorUpgrades") or () if u.get("refresh")]
        assert sorted(u["feature"] for u in refresh) == ["fl", "pp"], (where, reply.get("selectorUpgrades"))
        assert _lossy_notes(reply) == [], _lossy_notes(reply)
        # and once the refresh lands the reopened document resumes deep again
        fixed = _refresh_applied(doc, refresh)
        _build(fixed)
        reply2, where2 = _quiet(_reply, fixed)
        assert not reply2.get("diagnostics") and not reply2.get("selectorUpgrades"), reply2.keys()
        assert where2 == (len(fixed), "RAM"), where2


def test_a_document_reopened_unsaved_in_the_same_worker_is_upgraded_again():
    """The upgrade is not saved on its own (opening must not dirty the document),
    so the same old document comes back with its point picks. A worker that has
    built it once must still offer the upgrades, not resume past them from disk."""
    feats = [BOX1, BOX2, MV, PP, FILLET]
    with _disk_cache():
        _fresh_worker()
        _d, _e, _g, _b, ups = _build(feats)
        assert len(ups) == 3, ups
        _build([BOX2])                  # another document in between: RAM is gone
        (_d, _e, _g, _b, again), where = _quiet(_build, feats)
        assert len(again) == 3, (where, again)


def test_a_marginal_probe_on_another_body_is_not_offered_as_a_refresh():
    """An old up-to `match` with no body is probed on every body before the real
    resolution. A lossy probe on the pressed body must not leave a refresh behind
    when the face that bound is an exact match on another body: applying it would
    re-aim the up-to at the wrong body."""
    feats = [BOX1, BOX2, MV, PP, FILLET]
    _d, _e, _g, bodies, ups = _build(feats)
    up_to = next(u for u in ups if u["field"] == "upTo")
    old = [dict(f) for f in apply(feats, ups)]
    pp = next(f for f in old if f["id"] == "pp")
    pp["upTo"] = {"kind": "face", "by": "match", "fp": up_to["fp"]}  # no body: an older document
    _d, err, _g, bodies2, ups2 = _build(old)
    assert not err, err
    assert _sig(bodies2) == _sig(bodies), (_sig(bodies2), _sig(bodies))
    assert not [u for u in ups2 if u["feature"] == "pp" and u["field"] == "upTo"], ups2


def test_two_picks_on_one_edge_are_never_refreshed_onto_it():
    """Two saved picks of one fillet that now bind the SAME edge: neither is
    refreshed to it (a refresh would make them name it for good, and a change
    that was only passing through would outlive itself), while a third pick
    that moved on its own is refreshed as before. The rule needs no diagnostic
    of the feature's own: a fillet has none for this."""
    stale = lambda mid: {"kind": "edge", "by": "match", "body": "body1",
                         "fp": {"mid": mid, "dir": [1.0, 0.0, 0.0], "length": 20.0, "curve": "line"}}
    fl = {"id": "fl", "type": "fillet", "radius": 1, "edges": [
        stale([0.0, -10.0, 5.6]), stale([0.4, -10.0, 5.5]),  # both now the front top edge
        stale([0.0, 10.0, 5.6]),                              # the back top edge, alone
    ]}
    _d, err, diag, _b, ups = _build([BOX1, fl])
    assert not err, err
    refreshed = sorted(u["index"] for u in ups if u.get("feature") == "fl" and u.get("refresh"))
    assert refreshed == [2], (refreshed, ups, diag)


def test_cost_of_40_picks():
    feats = [BOX1]
    for i in range(40):
        feats.append({"id": f"p{i}", "type": "press-pull", "operation": "join", "distance": 0,
                      "body": "body1",
                      "face": {"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": "body1"}})
    from builder import rebuild
    doc = {"parameters": {}, "features": feats}
    t0 = time.monotonic(); rebuild(doc, diagnostics=[]); base = time.monotonic() - t0
    doc = {"parameters": {}, "features": copy.deepcopy(feats)}
    up = []
    t0 = time.monotonic(); rebuild_cached(doc, diagnostics=[], upgrades=up); withu = time.monotonic() - t0
    assert len(up) == 40, len(up)
    print(f"  40 picks: {len(up)} upgrades, build {base*1000:.0f} ms vs {withu*1000:.0f} ms")


if __name__ == "__main__":
    for n, fn in list(globals().items()):
        if n.startswith("test_"):
            fn(); print("  ok", n)
