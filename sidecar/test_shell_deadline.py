"""A kernel call that runs past its deadline costs one feature, in seconds.

Run: uv run python test_shell_deadline.py

A closed Shell of 0.8 mm on a cylinder with a crossing pocket (5 faces) held
the worker for 126 s and then succeeded (fuzz round 2027-01). OCP holds the GIL
for the whole call, so nothing in the worker can stop it, and the stall watchdog
waits 180 s before it even asks the user: the app sat on "building" for two
minutes over a body whose Shell normally takes milliseconds.

Now the worker says how long the ONE kernel call it is entering may take
(builder._kernel_deadline, 20 s plus 0.1 s per face for a Shell), the supervisor
stops the worker when that passes, and the build is run again with the feature
left out and a sentence that says so, exactly as for a crash.

The stall is real: SINDRI_TEST_STALL_FEATURE=<feature id> makes the worker enter
a loop that never returns, under a deadline of SINDRI_TEST_STALL_SECONDS, when
it reaches that feature (see builder._feature_crash_gate), over the real
websocket and the real ops. Assertions are on what built and on how long the
user waited, not on which function was called.
"""

import asyncio
import json
import os
import sys
import tempfile
import time

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
# setdefault: the spawned worker re-imports this file and must keep the parent's values
os.environ.setdefault("SINDRI_TEST_STALL_FEATURE", "h,slow")
os.environ.setdefault("SINDRI_TEST_STALL_SECONDS", "2")
os.environ.setdefault("SINDRI_TEST_CRASH_FEATURE", "hc")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import websockets  # noqa: E402

import _testport  # noqa: E402,F401  (free port, never the live 8765)
import builder  # noqa: E402
import server  # noqa: E402
from server import HOST, PORT, handle  # noqa: E402

server._TOKEN = "[REDACTED]"
URL = f"ws://{HOST}:{PORT}?token=[REDACTED]"
PASS = "  ok"


def _boot_pool():
    """What server.main() does before serving: the shared heartbeat, the kernel
    deadline beside it, then the worker pool."""
    import multiprocessing as mp
    if server._pool is not None:
        server._kill_pool(server._pool)
    server._mp_ctx = mp.get_context("spawn")
    server._HB = server._mp_ctx.Value("Q", 0)
    server._HB_IDX = server._mp_ctx.Value("q", -1)
    server._HB_MESH = server._mp_ctx.Value("q", -1)
    server._HB_MESH_TOTAL = server._mp_ctx.Value("q", -1)
    server._HB_LIMIT = server._mp_ctx.Value("d", 0.0, lock=False)
    server._INIT_ERR = server._mp_ctx.Array("c", 16384, lock=False)
    server._pool = server._new_pool()


def _box(fid, n=0):
    return {"id": fid, "type": "box", "length": 20, "width": 20, "height": 10, "x": 40 * n}


def _shell(fid, body="body1"):
    return {"id": fid, "type": "shell", "thickness": 2,
            "faces": [{"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": body}]}


def _doc(*feats):
    return {"features": list(feats), "parameters": {}}


async def _ask(ws, req_id, op, **fields):
    await ws.send(json.dumps({"id": req_id, "op": op, **fields}))
    while True:
        msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=120))
        if msg.get("id") == req_id and "ok" in msg:
            return msg


class _Stub:
    def __init__(self, v):
        self.value = v


def test_the_worker_publishes_the_deadline_and_ticks():
    """The real hook over stub values: the seconds go out with a heartbeat tick
    (the tick is what restarts the supervisor's clock at the call), 0.0 clears
    it, and a job starts with none left over from the one before."""
    hb, limit = _Stub(7), _Stub(0.0)
    builder.on_kernel_deadline = server._deadline_hook(hb, limit)
    try:
        with builder._kernel_deadline(20.5):
            assert (hb.value, limit.value) == (8, 20.5), (hb.value, limit.value)
        assert (hb.value, limit.value) == (9, 0.0), (hb.value, limit.value)
        with builder._kernel_deadline(None):
            assert (hb.value, limit.value) == (9, 0.0), "no seconds must arm nothing"
        try:
            with builder._kernel_deadline(3):
                raise RuntimeError("the kernel raised")
        except RuntimeError:
            pass
        assert limit.value == 0.0, "a call that raises must clear its deadline"
    finally:
        builder.on_kernel_deadline = None
    saved = (server._HB, server._HB_IDX, server._HB_MESH, server._HB_MESH_TOTAL, server._HB_LIMIT)
    server._HB, server._HB_IDX, server._HB_LIMIT = _Stub(0), _Stub(3), _Stub(20.5)
    server._HB_MESH = server._HB_MESH_TOTAL = None
    try:
        during = server._job_entry(lambda: server._HB_LIMIT.value)
    finally:
        (server._HB, server._HB_IDX, server._HB_MESH, server._HB_MESH_TOTAL, server._HB_LIMIT) = saved
    assert during == 0.0, f"a job inherited the last job's deadline: {during}"
    print(PASS, "the deadline goes out with a tick, is cleared on return and on a raise, and never outlives its job")


async def test_a_shell_past_its_deadline_costs_that_shell_only():
    _boot_pool()
    server._CRASHED_SIGS.clear()
    server_ = await websockets.serve(handle, HOST, PORT)
    try:
        async with websockets.connect(URL) as ws:
            doc = _doc(_box("b1"), _shell("h"), _box("b3", 1))
            t0 = time.monotonic()
            reply = await _ask(ws, "r1", "rebuild", document=doc)
            took = time.monotonic() - t0
            assert reply.get("ok") is True, f"a Shell past its deadline is fatal: {reply}"
            res = reply["result"]
            assert len(res["bodies"]) == 2, f"both boxes must be built: {[b['id'] for b in res['bodies']]}"
            errs = res.get("featureErrors") or []
            assert [e.get("feature_id") for e in errs] == ["h"], errs
            assert errs[0].get("code") == "shellTimedOut" and errs[0].get("count") == 2, errs
            assert "did not finish in 2 s" in errs[0]["message"], errs
            # 2 s of deadline, the supervisor's 1 s poll on either side, a fresh
            # worker: nowhere near the 180 s watchdog, and not the 120 s this
            # reply is waited for
            assert took < 60, f"the user waited {took:.0f} s for a 2 s deadline"
            print(f"{PASS} a Shell that never returns: ok reply after {took:.1f} s, 2 bodies, the Shell red "
                  f"({errs[0]['message'][:44]}...)")

            # the same document again: the Shell is known, and is not waited for
            t0 = time.monotonic()
            reply = await _ask(ws, "r2", "rebuild", document=doc)
            again = time.monotonic() - t0
            errs = reply["result"].get("featureErrors") or []
            assert reply.get("ok") is True and [e.get("code") for e in errs] == ["shellTimedOut"], reply
            assert again < took and again < 2.0 + 1.0, f"the known Shell was run again ({again:.1f} s)"
            print(f"{PASS} the same document again: {again:.2f} s, the Shell still red, still said as a deadline")

            # What reads the document builds it as the rebuild did: an export of
            # a model with one stopped Shell is the model without it, not another
            # wait and a dead worker.
            out = os.path.join(tempfile.mkdtemp(), "out.stl")
            t0 = time.monotonic()
            reply = await _ask(ws, "e1", "export", document=doc, format="stl", path=out)
            waited = time.monotonic() - t0
            assert reply.get("ok") is True, f"the export failed: {reply}"
            assert os.path.getsize(out) > 84 and waited < 2.0 + 1.0, (os.path.getsize(out), waited)
            reply = await _ask(ws, "m1", "massProperties", document=doc)
            assert reply.get("ok") is True, reply
            print(f"{PASS} export and mass properties of that document answer ({waited:.2f} s for the export)")

            # a change to the Shell is a new question: it is tried again
            doc2 = _doc(_box("b1"), {**_shell("h"), "thickness": 1}, _box("b3", 1))
            t0 = time.monotonic()
            reply = await _ask(ws, "r3", "rebuild", document=doc2)
            errs = reply["result"].get("featureErrors") or []
            assert reply.get("ok") is True and [e.get("code") for e in errs] == ["shellTimedOut"], reply
            assert time.monotonic() - t0 > 2.0, "an edited Shell was not tried again"
            print(f"{PASS} an edited Shell is tried again, and stopped again")
    finally:
        server._CRASHED_SIGS.clear()
        server_.close()
        await server_.wait_closed()


async def test_other_features_say_it_in_their_own_words():
    """A feature that is not a Shell and arms a deadline gets the plain
    sentence; a Shell that KILLS the worker says so and names what to change,
    where "Try a slightly different value" named nothing a Shell has."""
    _boot_pool()
    server._CRASHED_SIGS.clear()
    server_ = await websockets.serve(handle, HOST, PORT)
    try:
        async with websockets.connect(URL) as ws:
            reply = await _ask(ws, "o1", "rebuild", document=_doc(_box("b1"), _box("slow", 1), _box("b3", 2)))
            errs = reply["result"].get("featureErrors") or []
            assert reply.get("ok") is True and len(reply["result"]["bodies"]) == 2, reply
            assert [(e.get("feature_id"), e.get("code"), e.get("count")) for e in errs] == [("slow", "featureTimedOut", 2)], errs
            print(f"{PASS} a stopped box: {errs[0]['message']}")

            reply = await _ask(ws, "o2", "rebuild", document=_doc(_box("b1"), _shell("hc"), _box("b3", 1)))
            errs = reply["result"].get("featureErrors") or []
            assert reply.get("ok") is True and len(reply["result"]["bodies"]) == 2, reply
            assert [(e.get("feature_id"), e.get("code")) for e in errs] == [("hc", "shellCrashed")], errs
            assert "thinner wall" in errs[0]["message"], errs
            print(f"{PASS} a Shell that kills the worker: {errs[0]['message']}")
    finally:
        server._CRASHED_SIGS.clear()
        server_.close()
        await server_.wait_closed()


async def test_an_op_that_does_not_retry_is_told_it_ran_too_long():
    """An export of a document nobody rebuilt first meets the Shell itself.
    It cannot leave a feature out on its own, so it fails, but at the deadline
    and saying so, not after the watchdog's 180 s. (Like a crash in an export,
    the reply names no step: only a rebuild maps the index back to a feature.)"""
    _boot_pool()
    server._CRASHED_SIGS.clear()
    server_ = await websockets.serve(handle, HOST, PORT)
    try:
        async with websockets.connect(URL) as ws:
            out = os.path.join(tempfile.mkdtemp(), "out.stl")
            t0 = time.monotonic()
            reply = await _ask(ws, "x1", "export", document=_doc(_box("b1"), _shell("h")), format="stl", path=out)
            took = time.monotonic() - t0
            assert reply.get("ok") is False and reply["error"].get("code") == "stalled", reply
            assert not {"feature_index", "deadline"} & set(reply["error"]), reply  # internal fields stay in
            assert "did not finish in 2 s" in reply["error"]["message"], reply
            assert took < 60, took
            # and the engine is back: the next op is answered
            reply = await _ask(ws, "x2", "rebuild", document=_doc(_box("b1")))
            assert reply.get("ok") is True and len(reply["result"]["bodies"]) == 1, reply
            print(f"{PASS} an export that meets the Shell first fails after {took:.1f} s saying so; the engine is back")
    finally:
        server._CRASHED_SIGS.clear()
        server_.close()
        await server_.wait_closed()


async def main():
    print(test_the_worker_publishes_the_deadline_and_ticks.__name__)
    test_the_worker_publishes_the_deadline_and_ticks()
    for fn in (test_a_shell_past_its_deadline_costs_that_shell_only,
               test_other_features_say_it_in_their_own_words,
               test_an_op_that_does_not_retry_is_told_it_ran_too_long):
        print(fn.__name__)
        await fn()
    print("\nall shell deadline tests passed")


if __name__ == "__main__":
    asyncio.run(main())
