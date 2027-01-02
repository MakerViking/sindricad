"""Checkpoint correctness tests (RAM resume + disk-checkpoint invalidation).

Run: uv run python test_checkpoint.py   (or .venv/bin/python test_checkpoint.py)

Guards the checkpointing correctness/perf pass:
  - resume-from-cache must byte-match a full rebuild (the core checkpoint invariant),
  - a resume must replay DIAGNOSTICS, not just errors, on BOTH tiers — the frontend
    gates its "Re-pick face" repair on the ambiguity diagnostic, so dropping it
    silently removes a user-facing repair path,
  - every diagnostic shape must survive json.dumps (a checkpoint write that raises
    is swallowed, which would silently disable the disk cache),
  - _body_fingerprint carries exact edge/vertex counts (catches same-volume divergence),
  - _env_sig tracks selector_tuning.json bytes (tuning edits invalidate disk checkpoints).
"""

import json
import os
import shutil
import sys
import tempfile

os.environ.setdefault("SINDRI_DISK_CACHE", "0")  # these tests exercise the RAM path
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import builder  # noqa: E402
from build123d import Box, Cylinder  # noqa: E402

PASS = "  ok"

DOC = {
    "parameters": {"w": 40, "h": 20, "t": 5},
    "features": [
        {"id": "f1", "type": "sketch", "plane": "XY",
         "entities": [{"type": "rectangle", "width": "w", "height": "h", "x": 0, "y": 0}]},
        {"id": "f2", "type": "extrude", "sketch": "f1", "distance": "t", "operation": "new"},
        {"id": "f3", "type": "sketch", "plane": "XY",
         "entities": [{"type": "circle", "radius": 3, "x": -12, "y": 0}]},
        {"id": "f4", "type": "extrude", "sketch": "f3", "distance": "t", "operation": "cut"},
        {"id": "f5", "type": "fillet", "edges": {"kind": "edge", "by": "axis", "axis": "Z"}, "radius": 2},
    ],
}

# A document whose PREFIX emits a diagnostic. The press/pull's stored point sits
# exactly on the shared edge of the top face (z=10) and the +X side face (x=20),
# so `by:"nearest"` is an exact tie: the ambiguity gate refuses it and records an
# `ambiguous nearest pick` diagnostic alongside the error. The fillet after it is
# what the resume test edits.
DIAG_DOC = {
    "parameters": {},
    "features": [
        {"id": "d1", "type": "sketch", "plane": "XY",
         "entities": [{"type": "rectangle", "width": 40, "height": 40, "x": 0, "y": 0}]},
        {"id": "d2", "type": "extrude", "sketch": "d1", "distance": 10, "operation": "new"},
        {"id": "d3", "type": "press-pull",
         "face": {"kind": "face", "by": "nearest", "point": [20, 0, 10]},
         "distance": 3, "operation": "join"},
        {"id": "d4", "type": "fillet",
         "edges": {"kind": "edge", "by": "axis", "axis": "Z"}, "radius": 2},
    ],
}

# A textured body with a feature AFTER the texture, so a resume can start past it.
# The texture spec lives on the body dict, not in its shape, which is exactly why
# it needs explicit persistence.
TEX_DOC = {
    "parameters": {},
    "features": [
        {"id": "t1", "type": "sketch", "plane": "XY",
         "entities": [{"id": "r1", "type": "rectangle", "width": 20, "height": 20, "x": 0, "y": 0}]},
        {"id": "t2", "type": "extrude", "sketch": "t1", "distance": 5, "operation": "new"},
        {"id": "t3", "type": "texture", "kind": "knurl", "faces": {"by": "all"},
         "depth": 0.4, "scale": 2.0},
        {"id": "t4", "type": "fillet",
         "edges": {"kind": "edge", "by": "axis", "axis": "Z"}, "radius": 1},
    ],
}


def _sig(res, diags=None):
    """The invariant signature a resume must reproduce exactly.

    Diagnostics belong in here, not just errors: the frontend gates the "Re-pick
    face" repair on the `ambiguous nearest pick` diagnostic, so a resume that
    replays the error but drops the diagnostic silently removes a user-facing
    repair path while every geometric assertion still passes."""
    part, errors, bodies = res
    return (
        len(part.faces()), round(part.volume, 6), len(errors),
        sorted(str(e.get("feature_id")) for e in errors),
        sorted(len(b.get("owners") or {}) for b in bodies),
        sorted((str(d.get("feature_id")), str(d.get("reason"))) for d in (diags or [])),
    )


def _edit_feature(doc, idx, field, value):
    import copy
    d = copy.deepcopy(doc)
    d["features"][idx][field] = value  # a FEATURE edit (not a param) -> RAM prefix resume
    return d


def test_resume_equals_full():
    # populate the RAM snapshot cache for the base doc, then edit a late feature so the
    # rebuild RESUMES from the cached prefix, and assert it matches a from-scratch build.
    builder.rebuild_cached(DOC)
    edited = _edit_feature(DOC, 4, "radius", 1.5)  # f5 fillet radius 2 -> 1.5
    dr, df = [], []
    resumed = builder.rebuild_cached(edited, diagnostics=dr)
    full = builder.rebuild(edited, diagnostics=df)  # bare, no cache: full rebuild from scratch
    assert _sig(resumed, dr) == _sig(full, df), \
        f"resume diverged from full:\n {_sig(resumed, dr)}\n {_sig(full, df)}"

    # also a mid-timeline edit (f2 extrude distance) — deeper resume
    builder.rebuild_cached(DOC)
    edited2 = _edit_feature(DOC, 1, "distance", 6)
    dr2, df2 = [], []
    assert (_sig(builder.rebuild_cached(edited2, diagnostics=dr2), dr2)
            == _sig(builder.rebuild(edited2, diagnostics=df2), df2)), "mid-edit resume diverged"
    print(PASS, "resume-from-cache byte-matches a full rebuild (late + mid edit)")


def test_diagnostics_survive_resume():
    """A resume must replay DIAGNOSTICS from the cached prefix, not just errors.

    DIAG_DOC's press/pull is refused by the ambiguity gate, which records both an
    error and an `ambiguous nearest pick` diagnostic. The edit targets the fillet
    AFTER it, so the resume restores that feature rather than re-running it — the
    exact case where the diagnostic used to vanish while the error survived, which
    left the "Re-pick face" toast action showing a bare "Show" instead."""
    builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
    warm = []
    builder.rebuild_cached(DIAG_DOC, diagnostics=warm)
    assert any(d.get("reason") == "ambiguous nearest pick" for d in warm), \
        f"cold build must report the ambiguity in the first place: {warm}"

    edited = _edit_feature(DIAG_DOC, 3, "radius", 1.5)  # fillet radius; prefix is reused
    dr, df = [], []
    resumed = builder.rebuild_cached(edited, diagnostics=dr)
    full = builder.rebuild(edited, diagnostics=df)
    assert any(d.get("reason") == "ambiguous nearest pick" for d in dr), \
        f"the resumed build dropped the ambiguity diagnostic: {dr}"
    assert _sig(resumed, dr) == _sig(full, df), \
        f"resume diverged from full:\n {_sig(resumed, dr)}\n {_sig(full, df)}"
    print(PASS, "diagnostics survive a RAM resume (the ambiguity stays repairable)")


def test_diagnostics_survive_disk_resume():
    """The DISK tier must carry diagnostics too — and this is the tier that bites.

    RAM snapshots die with the worker; disk checkpoints are durable, so reopening
    a document the machine has built before always resumes from disk. Nothing else
    in the suite drives `_restore_from_disk`'s reconstruction end to end
    (test_refresh monkeypatches it to a forced miss, test_geomstore only round-trips
    an opaque state blob), so this covers the restored `errors` path as well.

    Checkpoint writes are debounced by build cost, and DIAG_DOC is far too cheap to
    trip the ~1 s budget — so drive `rebuild()` with a hand-built persist whose
    budget is 0, forcing a write after every feature. The write and the restore are
    both the production functions."""
    import geomstore

    tmp = tempfile.mkdtemp(prefix="sindri_ckpt_test_")
    orig_store = builder._disk_store
    try:
        store = geomstore.Store(root=tmp)
        builder._disk_store = lambda: store

        feats = DIAG_DOC["features"]
        keys = builder._chain_keys_scoped(DIAG_DOC, builder._feature_sigs(feats))
        cold = []
        builder.rebuild(
            DIAG_DOC, diagnostics=cold,
            persist={"store": store, "keys": keys, "mod": {},
                     "acc_ms": 0.0, "budget_ms": 0.0},
        )
        assert any(d.get("reason") == "ambiguous nearest pick" for d in cold), cold

        # the checkpoint must be restorable, and must carry the diagnostics
        hit = builder._restore_from_disk(store, keys)
        assert hit is not None, "no restorable checkpoint was written"
        start_i, snap, _mod = hit
        assert start_i > 0, start_i
        assert any(d.get("reason") == "ambiguous nearest pick"
                   for d in snap["diags_ref"][: snap["n_diags"]]), \
            f"the checkpoint dropped the diagnostic: {snap.get('diags_ref')}"

        # and the full production path: RAM cache cleared, so this resumes from disk
        builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
        warm = []
        builder.rebuild_cached(DIAG_DOC, diagnostics=warm)
        assert any(d.get("reason") == "ambiguous nearest pick" for d in warm), \
            f"a disk-resumed build dropped the ambiguity diagnostic: {warm}"
    finally:
        builder._disk_store = orig_store
        builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
        shutil.rmtree(tmp, ignore_errors=True)
    print(PASS, "diagnostics survive a DISK-checkpoint resume")


def test_a_sketch_that_newly_fails_on_replay_is_blamed_for_it():
    """A disk resume replays the prefix's sketches. That replay used to swallow
    EVERY exception on the premise that "its failure is already in the restored
    errors" — true only while `_build_sketch` could not newly fail.

    It can now: the font-coverage guard refuses strings that built before it
    existed, so a checkpoint written pre-guard resumes into a sketch that raises.
    What the user then saw was the checkpoint's own fails-green mode: the sketch
    chip stayed GREEN and the only error was the downstream extrude's "the sketch
    this extrude depends on (s1) did not build — fix that sketch first". The
    timeline said the sketch was fine and the message said to fix it.

    Reproduced without any font dependency by making `_build_sketch` raise during
    the resume only, which is exactly the shape the guard produces. The assertion
    is the PAIR: the extrude's cascade is still reported (nothing was hidden), AND
    the sketch that actually failed carries the real message and its code.
    """
    import geomstore

    doc = {"parameters": {}, "features": [
        {"id": "s1", "type": "sketch", "plane": "XY",
         "entities": [{"type": "rectangle", "width": 20, "height": 20, "x": 0, "y": 0}]},
        {"id": "e1", "type": "extrude", "sketch": "s1", "distance": 4, "operation": "new"},
    ]}
    MSG = "Text: the font 'Noto Sans Thai' has no glyph for x"

    tmp = tempfile.mkdtemp(prefix="sindri_replay_test_")
    orig_store = builder._disk_store
    orig_build_sketch = builder._build_sketch
    try:
        store = geomstore.Store(root=tmp)
        builder._disk_store = lambda: store

        keys = builder._chain_keys_scoped(doc, builder._feature_sigs(doc["features"]))
        _part, cold_errs, _ = builder.rebuild(
            doc, persist={"store": store, "keys": keys, "mod": {},
                          "acc_ms": 0.0, "budget_ms": 0.0})
        assert not cold_errs, cold_errs

        # edit the EXTRUDE, so the resume lands after s1: the sketch is replayed
        # from the prefix and the extrude re-runs and depends on it.
        edited = json.loads(json.dumps(doc))
        edited["features"][1]["distance"] = 6
        hit = builder._restore_from_disk(
            store, builder._chain_keys_scoped(
                edited, builder._feature_sigs(edited["features"])))
        assert hit is not None and hit[0] == 1, f"expected resume after s1, got {hit and hit[0]}"

        def failing_sketch(f, val, datums=None):
            if f.get("id") == "s1":
                raise ValueError(MSG)
            return orig_build_sketch(f, val, datums)

        builder._build_sketch = failing_sketch
        builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
        _part, errs, _ = builder.rebuild_cached(edited)
    finally:
        builder._build_sketch = orig_build_sketch
        builder._disk_store = orig_store
        builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
        shutil.rmtree(tmp, ignore_errors=True)

    by_id = {e["feature_id"]: e for e in errs}
    assert "e1" in by_id and "did not build" in by_id["e1"]["message"], \
        f"the downstream cascade must still be reported: {errs}"
    assert "s1" in by_id, \
        f"the sketch that actually failed was replayed green: {errs}"
    assert MSG in by_id["s1"]["message"], by_id["s1"]
    print(PASS, "a sketch that newly fails during a disk-resume replay is red, "
                "instead of green under a puzzled extrude")


def test_env_sig_tracks_builder_bytes():
    """Defect 9's premise, asserted rather than assumed: the replay fix above is
    an edit to builder.py, and builder.py's BYTES are hashed into the checkpoint
    key — so every checkpoint written before it is now invalid and every affected
    document costs one cold rebuild. That invalidation is the POINT (a stale
    checkpoint would keep serving pre-guard tofu geometry), so it needs a test,
    not a comment."""
    import shutil
    import tempfile

    here = os.path.dirname(os.path.abspath(__file__))
    # A COPY, never the running sidecar's own source. The first version of this
    # test appended a probe line to the real builder.py and restored it in a
    # `finally`; that restores correctly on a normal exit and leaves a mutated
    # builder.py — i.e. a silently different checkpoint key for every document
    # on this install — if the process is killed while the probe is in place.
    names = ("builder.py", "geom_select.py", "tessellate.py", "untrusted.py",
             "font_coverage.py", "selector_tuning.json")
    with tempfile.TemporaryDirectory() as td:
        for n in names:
            src = os.path.join(here, n)
            if os.path.exists(src):
                shutil.copy(src, os.path.join(td, n))
        s1 = builder._env_sig(td)
        for n in ("builder.py", "font_coverage.py"):
            path = os.path.join(td, n)
            with open(path, "ab") as fh:
                fh.write(b"\n# env_sig coverage probe\n")
            assert builder._env_sig(td) != s1, (
                f"env_sig must change when {n} changes, or a fix to the build path "
                "never reaches anyone who already has a checkpoint"
            )
            with open(path, "wb") as fh:
                fh.write(open(os.path.join(here, n), "rb").read())
        assert builder._env_sig(td) == s1, "restoring the sources must restore the signature"
    # and the real one is untouched and still cached
    assert builder._env_sig() == builder._env_sig()
    print(PASS, "_env_sig invalidates on a builder.py or font_coverage.py edit "
                "(deliberate: one cold rebuild beats resuming stale geometry)")


def test_every_diagnostic_shape_is_json_safe():
    """`_save_checkpoint` swallows exceptions, so a diagnostic carrying a value
    json can't encode (a numpy scalar, an OCCT handle) would not raise — it would
    silently stop writing checkpoints and make every rebuild cold. Assert the
    encode directly, over every producer's shape."""
    shapes = [
        # geom_select._push_diag, the ambiguity refusal (carries `at`/`candidates`)
        {"feature_id": "a", "kind": "face", "resolved": 0, "confidence": 0.0,
         "lossy": True, "reason": "ambiguous nearest pick",
         "at": [1.0, 2.0, 3.0], "candidates": ["a face at (0,0,0) area 1.0"]},
        # ...the same refusal with its machine-readable code and the structured
        # candidate fingerprints. These are AUTHORED FROM LIVE GEOMETRY, so this
        # is the shape most at risk of carrying an OCCT handle or a numpy scalar
        # that json cannot encode — which would not raise, it would silently
        # stop every checkpoint write and make every later rebuild cold.
        {"feature_id": "a2", "kind": "edge", "resolved": 0, "confidence": 0.01,
         "lossy": True, "reason": "ambiguous nearest pick",
         "code": "ambiguousReference", "at": [1.0, 2.0, 3.0],
         "candidates": ["an edge at (0,0,0) length 1.0"],
         "candidateFps": [
             {"fp": {"mid": [0.0, 0.0, 0.0], "dir": [0.0, 0.0, 1.0], "length": 20.0,
                     "curve": "line"}, "dist": 10.0},
             {"fp": {"mid": [1.0, 0.0, 0.0], "dir": [0.0, 0.0, 1.0], "length": 20.0,
                     "curve": "circle", "radius": 5.0, "center": [0.0, 0.0, 0.0],
                     "radius_rank": 0, "radius_group": 2}, "dist": 10.0},
         ]},
        # geom_select._push_diag, a plain low-confidence resolution
        {"feature_id": "b", "kind": "edge", "resolved": 1, "confidence": 0.4,
         "lossy": False, "reason": None},
        # builder._report_edge_failures
        {"feature_id": "c", "kind": "edgeOpFailed", "resolved": 2, "confidence": 0.0,
         "lossy": True, "reason": "per-edge", "failed": [{"mid": [1.0, 2.0, 3.0]}]},
        # builder._skip_feature
        {"feature_id": "d", "kind": "combine", "resolved": 0, "confidence": 0.0,
         "lossy": True, "reason": "target body already consumed or missing"},
        # texture.py
        {"feature_id": "e", "kind": "texture", "resolved": 1234, "confidence": 0.5,
         "lossy": True, "reason": "texture shown coarser than print detail"},
    ]
    json.dumps({"datums": {}, "errors": [], "diagnostics": shapes, "n": 0,
                "owners": {}, "fps": []})

    # and the shapes the live builder actually produces, not just hand-written ones
    real = []
    builder.rebuild(DIAG_DOC, diagnostics=real)
    assert real, "DIAG_DOC should produce at least one diagnostic"
    json.dumps(real)

    # DIAG_DOC cannot reach the ambiguity refusal (that path raises, so the
    # feature errors instead), and that is the one diagnostic whose payload is
    # authored FROM LIVE GEOMETRY — fingerprint floats straight off OCCT. A
    # hand-written copy of the shape proves nothing about the real thing's types.
    from build123d import Box
    from geom_select import resolve_faces

    live = []
    try:
        resolve_faces(Box(20, 20, 20), {"kind": "face", "by": "nearest", "point": [0, 0, 0]},
                      diag=live, feature_id="amb")
    except ValueError:
        pass
    amb = [d for d in live if d.get("candidateFps")]
    assert amb, "expected a live ambiguity diagnostic carrying candidateFps"
    json.dumps(amb)
    for rec in amb[0]["candidateFps"]:
        for v in rec["fp"].values():
            vals = v if isinstance(v, list) else [v]
            for x in vals:
                assert type(x) in (float, int, str), \
                    f"fingerprint carries a {type(x).__name__}, which json may not encode: {x!r}"
    print(PASS, "every diagnostic shape survives json.dumps (disk cache stays alive)")


def test_textures_survive_disk_resume():
    """A disk resume must keep a body's `_textures` spec list.

    `_handle_texture` never touches the body's OCCT shape — it appends the raw spec
    to `body["_textures"]` and displacement happens lazily at tessellation/export
    time. RAM snapshots keep the key for free (`_snapshot` does `dict(b)`), but the
    disk checkpoint serialises named fields only, so the spec used to vanish: a
    100% disk hit returned an UNTEXTURED body with no error, meaning reopening a
    textured document in a fresh session silently dropped the texture from what got
    rendered AND exported. `_owners` is the same kind of state and was already
    persisted; this is the one that was missed."""
    import geomstore

    tmp = tempfile.mkdtemp(prefix="sindri_tex_ckpt_")
    orig_store = builder._disk_store
    try:
        store = geomstore.Store(root=tmp)
        builder._disk_store = lambda: store
        feats = TEX_DOC["features"]
        keys = builder._chain_keys_scoped(TEX_DOC, builder._feature_sigs(feats))
        _p, errors, bodies = builder.rebuild(
            TEX_DOC,
            persist={"store": store, "keys": keys, "mod": {},
                     "acc_ms": 0.0, "budget_ms": 0.0},
        )
        assert not errors, errors
        cold = bodies[0].get("_textures")
        assert cold, "the cold build should carry the texture spec"

        hit = builder._restore_from_disk(store, keys)
        assert hit is not None, "no restorable checkpoint was written"
        restored = hit[1]["bodies"][0]
        assert restored.get("_textures") == cold, \
            f"the checkpoint dropped _textures: {restored.get('_textures')!r}"

        # production path: RAM cleared, so this resumes from disk
        builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
        _p2, _e2, b2 = builder.rebuild_cached(TEX_DOC)
        assert b2[0].get("_textures") == cold, \
            f"a disk-resumed build returned an untextured body: {b2[0].get('_textures')!r}"
    finally:
        builder._disk_store = orig_store
        builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
        shutil.rmtree(tmp, ignore_errors=True)
    print(PASS, "textures survive a DISK-checkpoint resume")


def test_a_disk_resume_keeps_everything_a_body_carries_beside_its_shape():
    """The checkpoint writes a body out key by key, so state added to the body
    dict is lost on a disk resume until someone lists it there too. That has
    now happened four times (`_textures`, `node_ref`, `_intact`, `_threads`),
    each one silent: the resumed build is wrong and reports nothing.

    So compare the whole dict, not one key: every key a body holds when the
    checkpoint is written must come back from it with the same value. A new
    kind of body state put on this document's bodies fails here the day it is
    added, instead of on a user's reopened file."""
    import geomstore
    import thread_standards

    rec = thread_standards.lookup("M6x1")
    doc = {"parameters": {}, "features": [
        {"id": "k1", "type": "sketch", "plane": "XY",
         "entities": [{"id": "r", "type": "rectangle", "width": 24, "height": 24}]},
        {"id": "k2", "type": "extrude", "sketch": "k1", "distance": 8, "operation": "new"},
        {"id": "k3", "type": "sketch", "plane": "XY", "entities": [
            {"id": "c", "type": "circle", "radius": thread_standards.minor_diameter(rec) / 2}]},
        {"id": "k4", "type": "extrude", "sketch": "k3", "distance": 8, "operation": "cut"},
        {"id": "k5", "type": "thread", "standard": "M6x1",
         "face": {"kind": "face", "by": "nearest",
                  "point": [thread_standards.minor_diameter(rec) / 2, 0, 4], "body": "body1"}},
        {"id": "k6", "type": "texture", "kind": "knurl", "depth": 0.4, "scale": 2.0,
         "body": "body1", "faces": {"kind": "face", "by": "nearest", "point": [12, 0, 4]}},
    ]}
    tmp = tempfile.mkdtemp(prefix="sindri_keys_ckpt_")
    try:
        store = geomstore.Store(root=tmp)
        keys = builder._chain_keys_scoped(doc, builder._feature_sigs(doc["features"]))
        snaps = []
        _p, errors, _b = builder.rebuild(
            doc, snapshots_out=snaps,
            persist={"store": store, "keys": keys, "mod": {}, "acc_ms": 0.0, "budget_ms": 0.0},
        )
        assert not errors, errors
        live = snaps[-1][1]["bodies"]
        assert len(live) == 1 and live[0].get("_threads") and live[0].get("_textures"), \
            f"the document should leave a threaded, textured body: {sorted(live[0])}"
        hit = builder._restore_from_disk(store, keys)
        assert hit is not None and hit[0] == len(doc["features"]), "no checkpoint was written"
        back = hit[1]["bodies"]
        assert [b["id"] for b in back] == [b["id"] for b in live]
        for was, now in zip(live, back):
            assert sorted(now) == sorted(was), \
                f"the checkpoint dropped {sorted(set(was) - set(now))} from {was['id']}"
            for key in was:
                if key != "shape":
                    assert now[key] == was[key], f"{key} came back changed: {now[key]!r}"
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(PASS, "a disk resume keeps every key a body carries beside its shape")


def test_deeper_disk_checkpoint_wins_without_losing_ram_fallback():
    """Undo should reuse a saved tip even when an earlier RAM prefix matches.

    Exercise actual binary BREP checkpoints, not a mocked restore. The competing
    RAM prefix is created by a normal feature edit. Count executed handlers so
    this regression gate does not depend on machine speed.
    """
    from contextlib import ExitStack
    from unittest.mock import patch
    import geomstore

    with tempfile.TemporaryDirectory(prefix="sindri_resume_choice_") as tmp, ExitStack() as stack:
        store = geomstore.Store(root=tmp)
        stack.callback(store.db.close)
        stack.enter_context(patch.object(builder, "_disk_store", lambda: store))
        stack.enter_context(patch.object(builder, "_CACHE", {
            "feature_sigs": [], "snaps": [], "global_sig": None,
        }))
        executed = []
        handlers = {}
        for kind, handler in builder._FEATURE_HANDLERS.items():
            def counted(f, ctx, handler=handler):
                executed.append(f["id"])
                return handler(f, ctx)
            handlers[kind] = counted
        stack.enter_context(patch.object(builder, "_FEATURE_HANDLERS", handlers))
        original_rebuild = builder.rebuild
        resumes = []

        def traced_rebuild(*args, **kwargs):
            resumes.append(kwargs.get("resume"))
            return original_rebuild(*args, **kwargs)

        stack.enter_context(patch.object(builder, "rebuild", traced_rebuild))

        # Keep the failed feature and its repair diagnostic in the saved state.
        keys = builder._chain_keys_scoped(DIAG_DOC, builder._feature_sigs(DIAG_DOC["features"]))
        reference_diags = []
        reference = builder.rebuild(DIAG_DOC, diagnostics=reference_diags, persist={
            "store": store, "keys": keys, "mod": {}, "acc_ms": 0.0, "budget_ms": 0.0,
        })
        assert store.find_checkpoint(keys)["feat_index"] == 3, "setup: missing saved tip"
        edited = _edit_feature(DIAG_DOC, 3, "radius", 1.5)
        with patch.object(builder, "_disk_store", lambda: None):
            builder.rebuild_cached(edited, diagnostics=[], projections=[])

        previous_cache = builder._CACHE
        executed.clear()
        readonly_diags = []
        readonly = builder.rebuild_cached(DIAG_DOC, diagnostics=readonly_diags,
                                          projections=[], readonly=True)
        assert executed == [], f"readonly lookup replayed cached features: {executed}"
        assert builder._CACHE is previous_cache, "readonly lookup replaced the editing cache"
        assert _sig(readonly, readonly_diags) == _sig(reference, reference_diags)

        executed.clear()
        diags = []
        restored = builder.rebuild_cached(DIAG_DOC, diagnostics=diags, projections=[])
        assert executed == [], f"undo replayed cached features: {executed}"
        assert _sig(restored, diags) == _sig(reference, reference_diags)
        assert restored[1] == reference[1], "disk preference lost the feature error"
        assert restored[2][0]["owners"] == reference[2][0]["owners"]
        assert restored[0].is_valid, "restored solid is invalid"

        # A full disk hit must become a RAM snapshot. Otherwise every subsequent
        # no-op rereads the BREP, replaces shape identities and misses mesh caches.
        with patch.object(builder, "_restore_from_disk", side_effect=AssertionError("unnecessary disk read")):
            repeated = builder.rebuild_cached(DIAG_DOC, diagnostics=[], projections=[])
        assert repeated[2][0]["shape"] is restored[2][0]["shape"]
        assert executed == [], "unchanged rebuild executed a feature"

        # Unavailable or corrupt deeper checkpoints must leave the earlier RAM
        # snapshot usable. The saved error/diagnostic prefix must still survive.
        for failure in ("missing", "corrupt", "fingerprint"):
            builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
            with patch.object(builder, "_disk_store", lambda: None):
                builder.rebuild_cached(edited, diagnostics=[], projections=[])
            cp = store.find_checkpoint(keys)
            if cp is None or cp["feat_index"] != 3:
                builder.rebuild(DIAG_DOC, diagnostics=[], persist={
                    "store": store, "keys": keys, "mod": {}, "acc_ms": 0.0, "budget_ms": 0.0,
                })
                cp = store.find_checkpoint(keys)
            blob_key = cp["manifest"][0]["blob_key"]
            if failure == "missing":
                store.db.execute("DELETE FROM checkpoints WHERE chain_key = ?", (keys[-1],))
                store.db.commit()
            elif failure == "fingerprint":
                state = json.loads(cp["state_json"])
                state["fps"][0]["f"] += 1
                store.db.execute("UPDATE checkpoints SET state = ? WHERE chain_key = ?",
                                 (json.dumps(state), keys[-1]))
                store.db.commit()
            executed.clear()
            diags = []
            blob_path = store._blob_path(blob_key)
            blob_bytes = None
            if failure == "corrupt":
                with open(blob_path, "rb") as fh:
                    blob_bytes = fh.read()
                with open(blob_path, "wb") as fh:
                    fh.write(b"truncated checkpoint")
            try:
                fallback = builder.rebuild_cached(DIAG_DOC, diagnostics=diags, projections=[])
            finally:
                if blob_bytes is not None:
                    with open(blob_path, "wb") as fh:
                        fh.write(blob_bytes)
            assert resumes[-1][0] == 3, f"{failure}: lost the usable RAM prefix"
            assert executed == ["d4"], f"{failure}: unexpected replay {executed}"
            assert _sig(fallback, diags) == _sig(reference, reference_diags)
    print(PASS, "deeper disk wins; warm identity and RAM fallback survive")


def test_a_ram_resume_keeps_the_mesh_keys_of_bodies_it_does_not_touch():
    """A body's last-modifier blob key is also its `meshKey`, the name its disk
    MESH artifact is filed under. A RAM resume used to stamp a fresh key on every
    prefix body, so the tip checkpoint after one appended feature carried new
    keys for bodies that feature never touched, and a later resume from that
    checkpoint (a redo, a reopen) found none of their meshes. Field file: 340
    bodies re-meshed on redo after a split, one of them a single 55 s BRepMesh
    call, and the 60 s stall watchdog recycled the worker."""
    from contextlib import ExitStack
    from unittest.mock import patch
    import geomstore

    def box(i, x):
        return [{"id": f"s{i}", "type": "sketch", "plane": "XY",
                 "entities": [{"type": "rectangle", "width": 10, "height": 10, "x": x, "y": 0}]},
                {"id": f"e{i}", "type": "extrude", "sketch": f"s{i}", "distance": 10,
                 "operation": "new"}]

    base = {"parameters": {}, "features": box(1, 0) + box(2, 40)}
    with tempfile.TemporaryDirectory(prefix="sindri_meshkey_") as tmp, ExitStack() as stack:
        store = geomstore.Store(root=tmp)
        stack.callback(store.db.close)
        stack.enter_context(patch.object(builder, "_disk_store", lambda: store))
        stack.enter_context(patch.object(builder, "_CACHE", {
            "feature_sigs": [], "snaps": [], "global_sig": None,
        }))
        _p, _e, first = builder.rebuild_cached(base)
        k1 = {b["id"]: b.get("meshKey") for b in first}
        assert k1.get("body1") and k1.get("body2"), k1
        # a feature that makes a new body and touches neither box (RAM resume)
        grown = dict(base, features=base["features"] + box(3, 80))
        _p, _e, second = builder.rebuild_cached(grown)
        k2 = {b["id"]: b.get("meshKey") for b in second}
        assert k2["body1"] == k1["body1"] and k2["body2"] == k1["body2"], (k1, k2)
        assert k2.get("body3") and k2["body3"] not in (k1["body1"], k1["body2"]), k2
        # a body the new feature DOES change gets a new key; the other keeps its own
        moved = dict(grown, features=grown["features"] + [
            {"id": "mv", "type": "move", "bodies": ["body1"], "dx": 0, "dy": 0, "dz": 5,
             "rx": 0, "ry": 0, "rz": 0}])
        _p, _e, third = builder.rebuild_cached(moved)
        k3 = {b["id"]: b.get("meshKey") for b in third}
        assert k3["body1"] != k2["body1"], (k2, k3)
        assert k3["body2"] == k2["body2"] and k3["body3"] == k2["body3"], (k2, k3)
    print(PASS, "a RAM resume keeps the mesh keys of bodies it does not touch")


def test_a_warm_move_of_a_body_whose_chip_was_dropped_lands_where_a_cold_one_does():
    """The final pass's debris answer is kept on the shape (`_sindri_drop`), and
    build123d's moved() deep-copies a shape's __dict__. So a Move appended after
    a RAM resume, of a body whose final pass had dropped a chip, came back with
    the answer for the UNMOVED body: drawn at x -20..20 where a cold rebuild put
    it at 80..120."""
    from unittest.mock import patch
    from build123d import Box, Compound, Location, Pos

    def cyl(fid, r):
        return {"id": fid, "type": "cylinder", "radius": r, "height": 20}

    # A tube cut through a box leaves a 0.5 mm pin of the box loose in the bore:
    # a chip under 0.1% of the box, which the final pass drops.
    base = {"parameters": {}, "features": [
        {"id": "bx", "type": "box", "length": 40, "width": 40, "height": 10},
        cyl("c1", 2), cyl("c2", 0.5),
        {"id": "t", "type": "combine", "operation": "cut", "target": "body2", "tools": ["body3"]},
        {"id": "tc", "type": "combine", "operation": "cut", "target": "body1", "tools": ["body2"]}]}
    moved = dict(base, features=base["features"] + [
        {"id": "m", "type": "move", "bodies": ["body1"], "dx": 100, "dy": 0, "dz": 0,
         "rx": 0, "ry": 0, "rz": 0}])

    def x_span(bodies):
        box = builder._as_compound(bodies[0]["shape"]).bounding_box()
        return round(box.min.X, 3), round(box.max.X, 3)

    with patch.object(builder, "_CACHE", {"feature_sigs": [], "snaps": [], "global_sig": None}):
        _p, _e, first = builder.rebuild_cached(base)
        assert x_span(first) == (-20.0, 20.0), x_span(first)
        _p, _e, warm = builder.rebuild_cached(moved)
    _p, _e, cold = builder.rebuild(moved)
    assert x_span(cold) == (80.0, 120.0), x_span(cold)
    assert x_span(warm) == x_span(cold), f"warm move drew the body at {x_span(warm)}, cold at {x_span(cold)}"

    # The same at the unit: the answer is reused for the same placed shape (the
    # mesh cache is keyed by its identity), and never for a moved one.
    chipped = Compound([Box(40, 40, 10), Pos(30, 0, 0) * Box(1, 1, 1)])
    out = builder._drop_debris(chipped)
    assert len(out.solids()) == 1 and builder._drop_debris(chipped) is out, "the answer is not reused"
    copy_moved = Pos(100, 0, 0) * chipped
    assert round(builder._drop_debris(copy_moved).bounding_box().min.X, 3) == 80.0, "a moved copy reused it"
    chipped.move(Location((0, 50, 0)))  # in place: the same Python object, a new location
    assert round(builder._drop_debris(chipped).bounding_box().min.Y, 3) == 30.0, "an in-place move reused it"
    print(PASS, "a warm Move of a body whose chip was dropped lands where a cold one does")


def test_body_fingerprint_carries_topology():
    fp = builder._body_fingerprint(Box(10, 10, 10))
    assert fp["f"] == 6 and fp["e"] == 12 and fp["vx"] == 8, fp
    # a topological change (drill a hole) moves edge/vertex counts, not just aggregates —
    # these fields close the same-volume/same-bbox collision the coarse fingerprint missed.
    holed = builder._body_fingerprint(Box(10, 10, 10) - Cylinder(2, 20))
    assert (holed["e"], holed["vx"]) != (12, 8), "edge/vertex counts must reflect topology"
    print(PASS, "_body_fingerprint carries exact edge/vertex counts")


# Local modules builder imports whose bytes are NOT in _env_sig, and why each
# cannot change what a rebuild builds. Anything else builder imports must be
# hashed, or a fix to it never reaches a document that already has a checkpoint.
_ENV_SIG_EXEMPT = {
    "blobstore": "content-addressed blob storage; a blob's key is its bytes",
    "errors": "the code vocabulary; a rename is a wire break that ships with builder.py edits",
    "font_guard": "decides which font files build123d may scan at import, not any geometry",
    "geomstore": "the checkpoint store itself (serialises shapes, does not shape them)",
    "import_budget": "the import-time triangle budget; a rebuild reads the stored blob",
    "mesh_writers": "STL/3MF writers for import round trips and export; a rebuild reads the blob",
    "meshblob": "stores and loads scan triangles; compose() is a plain 4x4 product",
    "step_assembly": "reads a STEP file at import time; a rebuild reads the stored blob",
    "sysmem": "reports free memory for messages, not geometry",
    "texture": "texture geometry is keyed by texture.CODE_VERSION instead of its bytes",
}
# Hashed though builder does not import it by name (reached at runtime).
_ENV_SIG_EXTRA = {"font_coverage"}


def test_every_module_builder_imports_is_in_env_sig():
    """thread_standards.py and its JSON table were imported by builder and
    hashed by nothing, so a data-only fix to a thread record kept serving the
    old thread from warm disk checkpoints (audit 2026-12-11). Every local module
    builder imports is now either hashed or exempt above, with a reason."""
    import ast
    import re

    here = os.path.dirname(os.path.abspath(__file__))
    src = open(os.path.join(here, "builder.py"), encoding="utf-8").read()
    local = {n[:-3] for n in os.listdir(here) if n.endswith(".py")}
    imported = set()
    for node in ast.walk(ast.parse(src)):
        if isinstance(node, ast.Import):
            imported |= {a.name.split(".")[0] for a in node.names}
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            imported.add(node.module.split(".")[0])
    imported = (imported & local) - {"builder"}
    body = src[src.index("def _env_sig("):]
    body = body[:body.index("\ndef ", 1)]
    hashed = {n[:-3] for n in re.findall(r'"([a-z0-9_]+\.py)"', body)}
    missing = sorted((imported | _ENV_SIG_EXTRA) - hashed - set(_ENV_SIG_EXEMPT))
    assert not missing, f"builder imports {missing} but _env_sig does not hash them"
    stale = sorted(set(_ENV_SIG_EXEMPT) - imported)
    assert not stale, f"exempt but no longer imported by builder: {stale}"

    # and the thread table's bytes move the signature, through the path
    # thread_standards itself reads
    import shutil
    import tempfile

    import thread_standards

    with tempfile.TemporaryDirectory() as td:
        for n in ("builder.py", "thread_standards.py"):
            shutil.copy(os.path.join(here, n), os.path.join(td, n))
        shutil.copy(thread_standards._PATH, os.path.join(td, "thread_standards.json"))
        s1 = builder._env_sig(td)
        with open(os.path.join(td, "thread_standards.json"), "ab") as fh:
            fh.write(b"\n")
        s2 = builder._env_sig(td)
        assert s2 != s1, "a thread table edit must move _env_sig"
        with open(os.path.join(td, "thread_standards.py"), "ab") as fh:
            fh.write(b"\n# probe\n")
        assert builder._env_sig(td) != s2, "a thread_standards.py edit must move _env_sig"
    print(PASS, "every module builder imports is hashed into _env_sig or exempt with a "
                "reason; the thread table moves it")


def test_env_sig_tracks_tuning():
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "selector_tuning.json")
    orig = open(p, "rb").read()
    builder._ENV_SIG = None
    s1 = builder._env_sig()
    try:
        open(p, "wb").write(orig + b"\n")  # byte-level change to the tuning file
        builder._ENV_SIG = None
        s2 = builder._env_sig()
    finally:
        open(p, "wb").write(orig)
        builder._ENV_SIG = None
    assert s1 != s2, "env_sig must change when selector_tuning.json changes (else stale disk resume)"
    print(PASS, "_env_sig invalidates on a selector_tuning.json edit")


def main():
    print("Checkpoint correctness tests")
    test_resume_equals_full()
    test_diagnostics_survive_resume()
    test_diagnostics_survive_disk_resume()
    test_textures_survive_disk_resume()
    test_a_disk_resume_keeps_everything_a_body_carries_beside_its_shape()
    test_deeper_disk_checkpoint_wins_without_losing_ram_fallback()
    test_a_ram_resume_keeps_the_mesh_keys_of_bodies_it_does_not_touch()
    test_a_warm_move_of_a_body_whose_chip_was_dropped_lands_where_a_cold_one_does()
    test_a_sketch_that_newly_fails_on_replay_is_blamed_for_it()
    test_every_diagnostic_shape_is_json_safe()
    test_body_fingerprint_carries_topology()
    test_env_sig_tracks_tuning()
    test_env_sig_tracks_builder_bytes()
    test_every_module_builder_imports_is_in_env_sig()
    print("ALL PASS")


if __name__ == "__main__":
    main()
