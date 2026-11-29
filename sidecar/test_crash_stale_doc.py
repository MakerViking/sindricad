"""After a fatal crash reply, the next document is the one that gets built.

Run: SINDRI_SIDECAR_PORT=18961 uv run python test_crash_stale_doc.py

Field case (widen-timeline round 4): open a document whose features crash the
worker past the retry budget (fatal reply), then File > New. The app's client
only moves its revision on an ok reply, so its next request is a delta
{baseRevision: R0, revision: R0+1} that reuses the revision number of the
crashed document the server's parent mirror had adopted. The mirror refused the
delta (base mismatch), but the crash-skip path compared revision NUMBERS, took
the mirror's stale document as "this request's" and built it again: a blank
Untitled document stuck on the old fillet's crash message, never built.

The deaths are real (SINDRI_TEST_CRASH_FEATURE aborts the worker at those
feature ids, see builder._feature_crash_gate) over the real websocket and the
real `rebuild` op. Each reply is answered the way the app's client answers it
(a `resync` reply is followed by the full document at the same revision), and
the assertions are on what was built.
"""

import asyncio
import json
import os
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
# setdefault: the spawned worker re-imports this file and must keep the parent's value
os.environ.setdefault("SINDRI_TEST_CRASH_FEATURE", "b1,b2,b3,b4")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import websockets  # noqa: E402

import _testport  # noqa: E402,F401  (free port, never the live 8765)
import server  # noqa: E402
from server import HOST, PORT, handle  # noqa: E402

server._TOKEN = "[REDACTED]"
URL = f"ws://{HOST}:{PORT}?token=[REDACTED]"
PASS = "  ok"


def _boot_pool():
    """What server.main() does before serving (see test_crash_one_feature.py)."""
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


def _box(fid, n):
    return {"id": fid, "type": "box", "length": 10 + n, "width": 10, "height": 10, "x": 40 * n}


def _max_x(res):
    return ((res.get("bbox") or {}).get("max") or [float("nan")])[0]


def _doc(*ids):
    return {"features": [_box(i, n) for n, i in enumerate(ids)], "parameters": {}}


async def _send(ws, req_id, **req):
    await ws.send(json.dumps({"id": req_id, "op": "rebuild", **req}))
    while True:
        msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=180))
        if msg.get("id") == req_id and msg.get("status") != "building" and ("ok" in msg):
            return msg


async def _client_rebuild(ws, req_id, doc, **wire):
    """One rebuild the way client.ts sends it: the wire payload, then on a
    resync reply the full document at the SAME revision."""
    reply = await _send(ws, req_id, **wire)
    if reply.get("ok") and reply["result"].get("resync"):
        reply = await _send(ws, req_id + "-full", document=doc, revision=wire["revision"])
    return reply


async def _open_the_crashing_doc(ws):
    """Revision 1 builds (the client's last ok), revision 2 is the crashing
    document: four crashers, past the three-retry budget, so the reply is fatal
    and the client stays at revision 1 holding the revision-1 document."""
    reply = await _client_rebuild(ws, "a1", _doc("e1"), document=_doc("e1"), revision=1)
    assert reply.get("ok") is True and len(reply["result"]["bodies"]) == 1, reply
    crashing = _doc("b1", "b2", "b3", "b4", "e1")
    reply = await _client_rebuild(ws, "a2", crashing, document=crashing, revision=2)
    assert reply.get("ok") is False, f"four crashers must stay fatal: {reply}"
    assert server._PARENT_DOC["rev"] == 2, server._PARENT_DOC["rev"]


async def test_file_new_after_a_fatal_crash_builds_the_empty_document():
    server._CRASHED_SIGS.clear()
    _boot_pool()
    server_ = await websockets.serve(handle, HOST, PORT)
    try:
        async with websockets.connect(URL) as ws:
            await _open_the_crashing_doc(ws)
            empty = {"features": [], "parameters": {}}
            reply = await _client_rebuild(ws, "a3", empty, baseRevision=1, revision=2,
                                          ops={"length": 0, "set": []})
            assert reply.get("ok") is True, f"File > New is stuck on the old crash: {reply}"
            res = reply["result"]
            assert res.get("bodies") == [] and not res.get("featureErrors"), res
            print(f"{PASS} File > New after a fatal crash: ok, 0 bodies, no error")
    finally:
        server_.close()
        await server_.wait_closed()


async def test_a_different_document_after_a_fatal_crash_builds_its_own_body():
    server._CRASHED_SIGS.clear()
    _boot_pool()
    server_ = await websockets.serve(handle, HOST, PORT)
    try:
        async with websockets.connect(URL) as ws:
            await _open_the_crashing_doc(ws)
            other = {"features": [_box("n1", 3)], "parameters": {}}
            reply = await _client_rebuild(ws, "a4", other, baseRevision=1, revision=2,
                                          ops={"length": 1, "set": [[0, other["features"][0]]]})
            assert reply.get("ok") is True, f"the new document did not build: {reply}"
            res = reply["result"]
            assert len(res["bodies"]) == 1 and not res.get("featureErrors"), res
            hi = _max_x(res)
            assert 100 < hi < 140, f"built some other box, not n1 at x=120: max x {hi}"
            print(f"{PASS} another document after a fatal crash: ok, its 1 body (max x {hi:g}), no error")
    finally:
        server_.close()
        await server_.wait_closed()


async def test_a_mirror_the_worker_never_saw_is_not_patched_later():
    """The parent's mirror can be AHEAD of the worker (it adopts before the job
    runs). When it refuses a delta the worker accepts, the mirror is out of step
    and must not be patched by the NEXT delta into a document nobody sent.
    Reached here by putting the mirror in that state directly."""
    server._CRASHED_SIGS.clear()
    _boot_pool()
    server_ = await websockets.serve(handle, HOST, PORT)
    try:
        async with websockets.connect(URL) as ws:
            reply = await _client_rebuild(ws, "m1", _doc("e1"), document=_doc("e1"), revision=1)
            assert reply.get("ok") is True, reply
            # learn that b1 crashes (one survived death)
            reply = await _client_rebuild(ws, "m2", _doc("b1", "e1"), document=_doc("b1", "e1"),
                                          revision=2)
            assert reply.get("ok") is True and len(server._CRASHED_SIGS) == 1, reply
            # The worker holds [b1, e1] at 2. The mirror jumps to a revision-3
            # document the worker never ran (a request lost before its job).
            server._PARENT_DOC.update(rev=3, doc=_doc("b1", "zz"))
            e2 = _box("e2", 2)
            sent = {"features": [_box("b1", 0), e2], "parameters": {}}
            reply = await _client_rebuild(ws, "m3", sent, baseRevision=2, revision=3,
                                          ops={"length": 2, "set": [[1, e2]]})
            assert reply.get("ok") is True, reply
            hi = _max_x(reply["result"])
            assert 60 < hi < 100, f"built the mirror's zz (x=40), not the sent e2 (x=80): max x {hi}"
            e4 = _box("e4", 4)
            want = {"features": [_box("b1", 0), e2, e4], "parameters": {}}
            reply = await _client_rebuild(ws, "m4", want, baseRevision=3, revision=4,
                                          ops={"length": 3, "set": [[2, e4]]})
            assert reply.get("ok") is True, reply
            res = reply["result"]
            red = sorted(e.get("feature_id") for e in res.get("featureErrors") or [])
            assert len(res["bodies"]) == 2 and red == ["b1"], (len(res["bodies"]), red)
            built = sorted(f["id"] for f in server._PARENT_DOC["doc"]["features"]) \
                if server._PARENT_DOC["doc"] else None
            assert built in (None, ["b1", "e2", "e4"]), f"mirror patched a document nobody sent: {built}"
            print(f"{PASS} an out-of-step mirror is not patched: 2 bodies (e2, e4), b1 red")
    finally:
        server_.close()
        await server_.wait_closed()


async def main():
    tests = (test_file_new_after_a_fatal_crash_builds_the_empty_document,
             test_a_different_document_after_a_fatal_crash_builds_its_own_body,
             test_a_mirror_the_worker_never_saw_is_not_patched_later)
    failed = []
    for fn in tests:
        print(fn.__name__)
        try:
            await fn()
        except AssertionError as e:
            print(f"  FAIL {e}")
            failed.append(fn.__name__)
    if failed:
        sys.exit(f"\n{len(failed)} of {len(tests)} crash-stale-doc tests FAILED: {failed}")
    print(f"\nall {len(tests)} crash-stale-doc tests passed")


if __name__ == "__main__":
    asyncio.run(main())
