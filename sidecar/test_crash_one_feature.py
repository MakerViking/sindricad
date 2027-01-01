"""A worker death costs one feature, not the model (widen-timeline fix 5).

Run: SINDRI_SIDECAR_PORT=18551 uv run python test_crash_one_feature.py

OCCT can segfault inside one feature (a fillet on a four-face edge was the field
case). The reply used to be fatal, so the viewport kept the PREVIOUS model. Now
the server names the feature the worker died on (the heartbeat index), runs the
rebuild again with that feature marked crashed, and answers ok with that one
feature red.

The death is real: SINDRI_TEST_CRASH_FEATURE=<feature id> makes the worker
os.abort() when it reaches that feature (see builder._feature_crash_gate), over
the real websocket and the real `rebuild` op. Assertions are on what built (body
count, volume, validity), not on error counts.
"""

import asyncio
import json
import os
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
# setdefault: the spawned worker re-imports this file and must keep the parent's value
os.environ.setdefault("SINDRI_TEST_CRASH_FEATURE", "b2")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import websockets  # noqa: E402

import _testport  # noqa: E402,F401  (free port, never the live 8765)
import server  # noqa: E402
from server import HOST, PORT, handle  # noqa: E402

server._TOKEN = "[REDACTED]"
URL = f"ws://{HOST}:{PORT}?token=[REDACTED]"
PASS = "  ok"


def _boot_pool():
    """What server.main() does before serving: the shared heartbeat the crash
    reply reads its feature index from, then the worker pool."""
    import multiprocessing as mp
    if server._pool is not None:
        server._kill_pool(server._pool)
    server._mp_ctx = mp.get_context("spawn")
    server._HB = server._mp_ctx.Value("Q", 0)
    server._HB_IDX = server._mp_ctx.Value("q", -1)
    server._HB_MESH = server._mp_ctx.Value("q", -1)
    server._HB_MESH_TOTAL = server._mp_ctx.Value("q", -1)
    server._INIT_ERR = server._mp_ctx.Array("c", 16384, lock=False)
    server._pool = server._new_pool()


def _doc(*ids):
    feats = [{"id": i, "type": "box", "length": 10 + n, "width": 10, "height": 10,
              "x": 40 * n} for n, i in enumerate(ids)]
    return {"features": feats, "parameters": {}}


async def _rebuild(ws, req_id, doc, op="rebuild", **extra):
    req = {"id": req_id, "op": op, **extra}
    if doc is not None:
        req["document"] = doc
    await ws.send(json.dumps(req))
    while True:
        msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=120))
        if msg.get("id") == req_id and msg.get("status") != "building" and ("ok" in msg):
            return msg


async def test_a_crashing_feature_costs_that_feature_only():
    _boot_pool()
    server_ = await websockets.serve(handle, HOST, PORT)
    try:
        async with websockets.connect(URL) as ws:
            reply = await _rebuild(ws, "r1", _doc("b1", "b2", "b3"))
            assert reply.get("ok") is True, f"the reply is still fatal: {reply}"
            res = reply["result"]
            ids = sorted(b["id"] for b in res["bodies"])
            assert len(res["bodies"]) == 2, f"the other two boxes must be built: {ids}"
            errs = res.get("featureErrors") or []
            assert [e.get("feature_id") for e in errs] == ["b2"], errs
            assert errs[0].get("code") == "featureCrashed", errs
            assert "crashed" in errs[0]["message"], errs
            print(f"{PASS} one box crashed the worker: ok reply, 2 bodies, b2 red ({errs[0]['message'][:50]}...)")

            # the pool came back and the next, unmarked rebuild of a doc without
            # the culprit is clean: the mark does not stick to the held document
            reply = await _rebuild(ws, "r2", _doc("b1", "b3"))
            assert reply.get("ok") is True, reply
            assert len(reply["result"]["bodies"]) == 2 and not reply["result"].get("featureErrors"), reply
            print(f"{PASS} the next rebuild is clean")
    finally:
        server_.close()
        await server_.wait_closed()


async def test_a_second_and_third_crash_are_survived_but_not_a_fourth():
    prev = os.environ["SINDRI_TEST_CRASH_FEATURE"]
    os.environ["SINDRI_TEST_CRASH_FEATURE"] = "b1,b2,b3,b4"
    _boot_pool()  # a fresh worker, so it reads this value
    server_ = await websockets.serve(handle, HOST, PORT)
    try:
        async with websockets.connect(URL) as ws:
            reply = await _rebuild(ws, "r3", _doc("b1", "b2", "b3", "b5"))
            assert reply.get("ok") is True, f"three crashes must still end ok: {reply}"
            res = reply["result"]
            assert [b["id"] for b in res["bodies"]] and len(res["bodies"]) == 1, res["bodies"]
            assert sorted(e["feature_id"] for e in res["featureErrors"]) == ["b1", "b2", "b3"], res["featureErrors"]
            print(f"{PASS} three crashes in a row: ok, 1 body, three red features")

            reply = await _rebuild(ws, "r4", _doc("b1", "b2", "b3", "b4", "b5"))
            assert reply.get("ok") is False, "four crashes is past the retry budget"
            print(f"{PASS} a fourth crash is past the budget and stays fatal")
    finally:
        os.environ["SINDRI_TEST_CRASH_FEATURE"] = prev
        server_.close()
        await server_.wait_closed()


async def test_a_crash_in_a_delta_edit_costs_that_feature_only():
    """The app sends {baseRevision, revision, ops} after its first rebuild, never
    the whole document: the crashing feature arrives as a delta."""
    _boot_pool()
    server_ = await websockets.serve(handle, HOST, PORT)
    try:
        async with websockets.connect(URL) as ws:
            reply = await _rebuild(ws, "d1", _doc("b1", "b3"), revision=1)
            assert reply.get("ok") is True and len(reply["result"]["bodies"]) == 2, reply
            culprit = {"id": "b2", "type": "box", "length": 10, "width": 10, "height": 10, "x": 90}
            reply = await _rebuild(ws, "d2", None, baseRevision=1, revision=2,
                                   ops={"length": 3, "set": [[2, culprit]]})
            assert reply.get("ok") is True, f"a delta crash is still fatal: {reply}"
            res = reply["result"]
            assert len(res["bodies"]) == 2, [b["id"] for b in res["bodies"]]
            errs = res.get("featureErrors") or []
            assert [e.get("feature_id") for e in errs] == ["b2"], errs
            assert errs[0].get("code") == "featureCrashed", errs
            print(f"{PASS} a crash in a delta edit: ok reply, 2 bodies, b2 red")

            # the held document is the unmarked one: a follow-up delta that drops
            # the culprit is clean
            reply = await _rebuild(ws, "d3", None, baseRevision=2, revision=3, ops={"length": 2})
            assert reply.get("ok") is True and not reply["result"].get("resync"), reply
            assert len(reply["result"]["bodies"]) == 2 and not reply["result"].get("featureErrors"), reply
            print(f"{PASS} the next delta is clean")
    finally:
        server_.close()
        await server_.wait_closed()


async def test_a_known_crashing_feature_is_not_run_again_on_a_later_edit():
    """The first build pays one worker death to learn b2 crashes. A later edit
    elsewhere (b3 widened) must not kill a worker again: one job, b2 red, the
    rest built. Editing b2 itself (or anything upstream) tries it again."""
    server._CRASHED_SIGS.clear()
    _boot_pool()
    jobs = []
    orig = server._run_stall

    async def spy(loop, fn, *a, **k):
        jobs.append(fn.__name__)
        return await orig(loop, fn, *a, **k)

    server._run_stall = spy
    server_ = await websockets.serve(handle, HOST, PORT)
    try:
        async with websockets.connect(URL) as ws:
            reply = await _rebuild(ws, "k1", _doc("b1", "b2", "b3"))
            assert reply["ok"] and [e["feature_id"] for e in reply["result"]["featureErrors"]] == ["b2"], reply
            assert len(jobs) == 2, f"first build: one death then one retry: {jobs}"
            jobs.clear()
            doc = _doc("b1", "b2", "b3")
            doc["features"][2]["length"] = 25  # an edit downstream of the culprit
            doc["features"][0]["width"] = 12   # and upstream: b2's inputs changed
            reply = await _rebuild(ws, "k2", doc)
            assert reply["ok"], reply
            assert len(jobs) == 2, f"changed inputs are tried again: {jobs}"
            jobs.clear()
            doc["features"][2]["length"] = 30  # downstream only, inputs of b2 unchanged
            reply = await _rebuild(ws, "k3", doc)
            res = reply["result"]
            assert reply["ok"] and len(res["bodies"]) == 2, reply
            assert [e["feature_id"] for e in res["featureErrors"]] == ["b2"], res["featureErrors"]
            assert errs_code(res) == "featureCrashed", res["featureErrors"]
            assert len(jobs) == 1, f"a known crasher costs no new worker death: {jobs}"
            print(f"{PASS} a later edit skips the remembered crasher: one job, b2 red, 2 bodies")
    finally:
        server._run_stall = orig
        server_.close()
        await server_.wait_closed()


async def test_crash_isolation_survives_compute_all_and_unrelated_param_drags():
    """After Compute All the worker holds the document: the next delta must still
    be survivable (parent mirror in step), and dragging a parameter no feature
    reads must not make a remembered crasher run again."""
    server._CRASHED_SIGS.clear()
    _boot_pool()
    jobs = []
    orig = server._run_stall

    async def spy(loop, fn, *a, **k):
        jobs.append(fn.__name__)
        return await orig(loop, fn, *a, **k)

    server._run_stall = spy
    server_ = await websockets.serve(handle, HOST, PORT)
    try:
        async with websockets.connect(URL) as ws:
            reply = await _rebuild(ws, "c1", _doc("b1", "b3"), op="computeAll", revision=1)
            assert reply["ok"], reply
            culprit = {"id": "b2", "type": "box", "length": 10, "width": 10, "height": 10, "x": 90}
            reply = await _rebuild(ws, "c2", None, baseRevision=1, revision=2,
                                   ops={"length": 3, "set": [[2, culprit]]})
            assert reply["ok"] is True, f"a crash after computeAll is fatal: {reply}"
            res = reply["result"]
            assert len(res["bodies"]) == 2, [b["id"] for b in res["bodies"]]
            assert [e["feature_id"] for e in res["featureErrors"]] == ["b2"], res["featureErrors"]
            jobs.clear()
            reply = await _rebuild(ws, "c3", None, baseRevision=2, revision=3,
                                   ops={"parameters": {"zz_unused": 7}})
            res = reply["result"]
            assert reply["ok"] and len(res["bodies"]) == 2, reply
            assert [e["feature_id"] for e in res["featureErrors"]] == ["b2"], res.get("featureErrors")
            assert len(jobs) == 1, f"an unrelated parameter drag re-ran the crasher: {jobs}"
            print(f"{PASS} crash isolation after computeAll; unrelated param drag costs no death")
    finally:
        server._run_stall = orig
        server_.close()
        await server_.wait_closed()


# The real pool initializer, read at import: the spawned worker imports this file
# too, and there nothing has swapped server._worker_init.
_REAL_WORKER_INIT = server._worker_init


def _worker_that_dies_in_every_boolean(*args):
    """Pool initializer: the real one, then every boolean aborts the worker. A
    native crash in the MIDDLE of a feature, after the boolean helpers have
    published their per-body ticks, which SINDRI_TEST_CRASH_FEATURE (an abort
    before the handler starts) cannot stand in for."""
    _REAL_WORKER_INIT(*args)
    import builder

    def _die(*_a, **_k):
        os.abort()

    builder._serial_bool = _die


async def test_a_death_inside_a_cuts_boolean_costs_that_cut_only():
    """Field reports 2b166733 and 552af121: an extrude Cut whose boolean crashed
    the kernel was logged as "feature/phase index -1" and the whole rebuild was
    refused, on every try, while a Combine dying the same way lost only itself.
    The boolean helpers' per-body ticks had put -1 over the feature's index."""
    doc = {"parameters": {}, "features": [
        {"id": "b1", "type": "box", "length": 40, "width": 20, "height": 5},
        {"id": "h", "type": "sketch", "plane": "XY",
         "entities": [{"type": "circle", "radius": 2, "x": 0, "y": 0}]},
        {"id": "c", "type": "extrude", "sketch": "h", "distance": 5, "operation": "cut"},
        {"id": "b3", "type": "box", "length": 10, "width": 10, "height": 10, "x": 90},
    ]}
    server._CRASHED_SIGS.clear()
    server._worker_init = _worker_that_dies_in_every_boolean
    _boot_pool()
    server_ = await websockets.serve(handle, HOST, PORT)
    try:
        async with websockets.connect(URL) as ws:
            reply = await _rebuild(ws, "x1", doc)
            assert reply.get("ok") is True, (
                f"a death inside the Cut's boolean refused the whole rebuild: {reply}")
            res = reply["result"]
            assert len(res["bodies"]) == 2, f"the plate and the later box: {[b['id'] for b in res['bodies']]}"
            errs = res.get("featureErrors") or []
            assert [e.get("feature_id") for e in errs] == ["c"], errs
            assert errs[0].get("code") == "featureCrashed", errs
            print(f"{PASS} the worker died in the Cut's boolean: ok reply, 2 bodies, the Cut red")
    finally:
        server._worker_init = _REAL_WORKER_INIT
        server._CRASHED_SIGS.clear()
        server_.close()
        await server_.wait_closed()


def errs_code(res):
    return (res.get("featureErrors") or [{}])[0].get("code")


async def main():
    for fn in (test_a_crashing_feature_costs_that_feature_only,
               test_a_crash_in_a_delta_edit_costs_that_feature_only,
               test_a_known_crashing_feature_is_not_run_again_on_a_later_edit,
               test_crash_isolation_survives_compute_all_and_unrelated_param_drags,
               test_a_second_and_third_crash_are_survived_but_not_a_fourth,
               test_a_death_inside_a_cuts_boolean_costs_that_cut_only):
        print(fn.__name__)
        await fn()
    print("\nall crash-one-feature tests passed")


if __name__ == "__main__":
    asyncio.run(main())
