"""The import op's progress frames, entered the way the server enters them.

Field bug B1 (found 2026-11-21, M2 design): commit 3826405 made `_run_stall`
pass `stalled=` to every progress callback, and the import op's `_importing`
had no such keyword. Every call raised TypeError inside `_run_stall`'s
`except Exception: listening = False`, so:

- no `importing` frame has reached the app since 3826405 (the busy chip sat at
  its first label with no percentage for the whole import), and
- with `listening` false, an import that went quiet past its budget was REAPED
  instead of left to the user, who can see the busy chip's Stop button.

The callback is now a module-level factory (`server._import_progress`) so these
tests drive the very function the import op installs, through the REAL
`_run_stall` supervision loop (the `_drive_run_stall` harness from
test_heartbeat), with the exact positional and keyword arguments it passes.

Run: `.venv/bin/python test_import_progress.py` from sidecar/.
"""
import asyncio
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault("SINDRI_SIDECAR_PORT", "8799")

PASS = "PASS"


class _WS:
    def __init__(self):
        self.sent = []

    async def send(self, raw):
        self.sent.append(json.loads(raw))


def _drive(job, stall, on_progress, ask_user=True):
    from test_heartbeat import _drive_run_stall
    return _drive_run_stall(job, stall=stall, on_progress=on_progress, ask_user=ask_user)


def _phase_job(hb):
    """Publishes an import phase the way builder._import_phase does, ticks for
    a while, then returns: an import that is working."""
    import server
    for i in range(25):
        if server._HB_IDX is not None:
            server._HB_IDX.value = 0 if i < 12 else 1
        hb.value += 1
        time.sleep(0.1)
    return {"ok": True, "did": "imported"}


def _quiet_import(hb):
    """An import that ticks, then sits in one long silent OCCT call past the
    stall budget (a big Mesher read): the app is listening, so the user
    decides, not the reaper."""
    import server
    if server._HB_IDX is not None:
        server._HB_IDX.value = 0
    for _ in range(3):
        hb.value += 1
        time.sleep(0.1)
    time.sleep(3.0)
    return {"ok": True, "did": "slow read"}


def _callback(ws, rid="r1", eta=10.0, fmt=None):
    import server
    return server._import_progress(ws, rid, eta, fmt)


def test_an_importing_frame_reaches_the_app():
    """RED before the fix: 0 frames (TypeError on `stalled=` every poll)."""
    ws = _WS()
    res, _ = _drive(_phase_job, stall=5.0, on_progress=_callback(ws))
    assert res.get("did") == "imported", res
    frames = [f for f in ws.sent if f.get("status") == "importing"]
    assert frames, f"no importing frame reached the app: {ws.sent}"
    for f in frames:
        assert f["id"] == "r1" and isinstance(f["pct"], int), f
        assert 0 <= f["pct"] <= 99, f
        assert isinstance(f["label"], str) and f["label"], f
    phases = [f["phase"] for f in frames]
    assert phases == sorted(phases), f"the phase went backwards: {phases}"
    print(f"{PASS} {len(frames)} importing frame(s) reached the app, phases {sorted(set(phases))}")


def test_a_quiet_job_with_the_app_watching_is_not_reaped():
    """`_run_stall`'s rule for a job the app can stop: a build and, since
    2026-11-21, an import (the app asks "wait, or Stop?" for both; the full
    round trip is test_import_stall.py).
    RED before B1: the frame never reached the app, so `listening` stayed
    false and the job was reaped at the stall budget."""
    from test_heartbeat import _RECYCLES
    ws = _WS()
    res, elapsed = _drive(_quiet_import, stall=1.0, on_progress=_callback(ws))
    assert res.get("did") == "slow read", f"an import the app was watching was reaped: {res}"
    assert elapsed >= 3.0, elapsed
    assert _RECYCLES == [], f"the pool was recycled under a watching app: {_RECYCLES}"
    past = [f for f in ws.sent if f.get("stalled", 0) > 0]
    assert past, f"no frame said the import was past its budget: {ws.sent}"
    print(f"{PASS} a quiet import under a watching app ran {elapsed:.1f}s and finished; "
          f"{len(past)} frame(s) carried stalled")


def test_ask_user_false_still_reaps_a_quiet_job_at_its_budget():
    """The opt-out stays for an op whose app side has no question to ask: its
    frames still reach the app, and the reap at the budget is kept."""
    from test_heartbeat import _RECYCLES
    ws = _WS()
    res, elapsed = _drive(_quiet_import, stall=1.0, on_progress=_callback(ws), ask_user=False)
    assert (res.get("error") or {}).get("code") == "stalled", f"a quiet job was not reaped: {res}"
    assert _RECYCLES[:2] == ["kill", "new"], _RECYCLES
    assert any(f.get("status") == "importing" for f in ws.sent), "no importing frame reached the app"
    print(f"{PASS} ask_user=False reaps a quiet job at its budget ({elapsed:.1f}s), frames still delivered")


def test_every_import_attempt_asks_the_user():
    """Thomas, 2026-11-21: a quiet import asks "wait, or Stop?" like a build,
    instead of being reaped at its budget. Every attempt of the import op (the
    first read and each crash retry) leaves ask_user on. RED on the M2a fix
    round's code: all four calls passed ask_user=False."""
    calls, _frame = _crash_reply(_box_stl(), "stl", 1, 2)
    assert calls == ["_import_job", "_import_safe_job"] and _crash_reply.asks == [True, True], (
        calls, _crash_reply.asks)
    calls, _frame = _crash_reply(_box_stl(), "stl", 2, 2)
    assert len(calls) == 3 and _crash_reply.asks == [True, True, True], (calls, _crash_reply.asks)
    print(f"{PASS} every import attempt asks the user (ask_user stays on)")


def test_a_stalled_frame_names_the_file_and_what_wait_buys():
    """The app's question needs the file's name and the extension a Wait buys;
    both ride only on a frame past the budget. RED before: the factory took
    neither."""
    import server
    ws = _WS()
    cb = server._import_progress(ws, "r1", 10.0, "stl", name="bracket.stl", wait=300.0)

    async def go():
        await cb(2, -1, -1, stalled=0)
        await cb(2, -1, -1, stalled=95)
    asyncio.run(go())
    quiet, asked = ws.sent
    assert "name" not in quiet and "wait" not in quiet and "stalled" not in quiet, quiet
    assert asked["stalled"] == 95 and asked["name"] == "bracket.stl" and asked["wait"] == 300, asked
    # whole minutes, never under five, the import's own budget otherwise
    assert server._import_wait_seconds(90.0) == 300.0
    assert server._import_wait_seconds(523.4) == 540.0
    print(f"{PASS} a stalled frame says {asked['name']!r} and wait {asked['wait']}s")


def test_wait_extends_only_the_request_it_names():
    """`wait` (the app's Wait) stamps the running request's token, and only
    when the op offered an extension; a Wait for another request, or for a
    build (no `waitFor`), takes nothing."""
    import server
    tok = {"cancelled": False, "waitFor": 300.0}
    running = {"id": "imp", "token": tok}
    assert server._wait_running(running, "other", 100.0) is None and "waitUntil" not in tok
    assert server._wait_running(running, None, 100.0) is None and "waitUntil" not in tok
    assert server._wait_running(running, "imp", 100.0) == 300.0 and tok["waitUntil"] == 400.0
    build = {"id": "b", "token": {"cancelled": False}}
    assert server._wait_running(build, "b", 100.0) is None
    assert server._wait_running({"id": None, "token": None}, "imp", 100.0) is None
    print(f"{PASS} wait extends only the request it names, and only an op that offered it")


def test_a_wait_holds_the_question_through_run_stall():
    """Through the real `_run_stall`: the listener stamps `waitUntil` on the
    request's token the first time it is asked (what the `wait` op does), and
    the frames stop saying `stalled` until the extension runs out, then ask
    again. The job is still not reaped."""
    import server
    from test_heartbeat import _RECYCLES
    seen = []

    async def _cb(code, *_m, stalled=0):
        now = asyncio.get_running_loop().time()
        tok = server._CANCEL.get()
        if stalled and "waitUntil" not in tok:
            tok["waitUntil"] = now + 1.5
        seen.append((now, stalled))

    def _long_quiet(hb):
        hb.value += 1
        time.sleep(5.0)
        return {"ok": True, "did": "slow read"}

    reset = server._CANCEL.set({"cancelled": False, "waitFor": 1.5})
    try:
        res, _elapsed = _drive(_long_quiet, stall=1.0, on_progress=_cb)
    finally:
        server._CANCEL.reset(reset)
    assert res.get("did") == "slow read", f"a watched import was reaped: {res}"
    assert _RECYCLES == [], _RECYCLES
    asked = [t for t, st in seen if st]
    assert asked, seen
    first = asked[0]
    inside = [st for t, st in seen if first < t < first + 1.3]
    assert inside and not any(inside), seen
    assert any(st and t >= first + 1.5 for t, st in seen), ("not asked again after the extension", seen)
    print(f"{PASS} a Wait holds the question for its extension inside _run_stall, then it is asked again")


def test_a_retry_starts_its_bar_over_and_a_step_keeps_its_own_shares():
    """M2a review: a crash retry reuses the request id, so the client's
    monotonic bar held the first try's high-water mark; each frame now says
    which attempt it is. A STEP publishes READ, CANONICALIZE and ENCODE only,
    and keeps the shares measured on the reference STEP."""
    ws = _WS()
    cb = _callback(ws)
    step = _callback(ws, rid="s1", fmt="step")

    async def go():
        await cb(3, -1, -1, stalled=0)
        cb.reset()
        await cb(0, -1, -1, stalled=0)
        await step(1, -1, -1, stalled=0)
    asyncio.run(go())
    a, b, s1 = ws.sent
    assert a["attempt"] == 0 and b["attempt"] == 1, ws.sent
    assert s1["pct"] == 47, s1      # CANONICALIZE starts after READ's 0.47 on a STEP (0.40 on a mesh)
    print(f"{PASS} frames carry the attempt ({a['attempt']} then {b['attempt']}); a STEP's CANONICALIZE starts at {s1['pct']}%")


def test_a_quiet_import_is_reaped_when_the_app_is_gone():
    """The other half of the rule: a frame that cannot be delivered means
    nobody can press Stop, so the reaper comes back."""
    from test_heartbeat import _RECYCLES, _stalling_job

    class _Gone:
        async def send(self, raw):
            raise ConnectionError("the app closed its socket")

    res, elapsed = _drive(_stalling_job, stall=1.0, on_progress=_callback(_Gone()))
    assert (res.get("error") or {}).get("code") == "stalled", res
    assert _RECYCLES[:2] == ["kill", "new"], _RECYCLES
    print(f"{PASS} with no app to ask, a quiet import is reaped at {elapsed:.1f}s")


def test_the_callback_takes_every_argument_run_stall_passes():
    """A direct pin of the binding: the three positional counters AND the
    `stalled=` keyword, the shape `_run_stall` calls it with."""
    ws = _WS()
    cb = _callback(ws)

    async def go():
        await cb(0, -1, -1, stalled=0)
        await cb(-1, -1, -1, stalled=0)      # a liveness tick keeps the phase
        await cb(1, -1, -1, stalled=7)
    asyncio.run(go())
    assert [f["phase"] for f in ws.sent] == [0, 0, 1], ws.sent
    assert "stalled" not in ws.sent[0] and ws.sent[2]["stalled"] == 7, ws.sent
    print(f"{PASS} the import callback binds (code, meshed, meshTotal, stalled=)")


def test_the_import_op_installs_the_factory():
    """The op must use the tested factory, not a local closure that can drift
    from `_run_stall`'s call shape again."""
    import inspect
    import server
    src = inspect.getsource(server)
    assert "async def _importing(" not in src, "the import op grew its own callback again"
    assert src.count("_import_progress(ws, req_id") >= 1, "the import op does not install _import_progress"
    print(f"{PASS} the import op installs server._import_progress")


# ---------------------------------------------------------------------------
# The crash retry reads the phase the worker died in (M2 design 3.7). Driven
# through the real `import` op (`server._dispatch`) with `_run_stall` replaced
# by a stand-in that "crashes" the first N jobs the way `_on_worker_died`
# reports a crash: the generic message plus the heartbeat's phase at death.


class _FakeWs:
    def __init__(self):
        self.frames = []

    async def send(self, raw):
        self.frames.append(json.loads(raw))


def _crash_reply(path, fmt, crashes, phase):
    import server

    calls = []
    asks = _crash_reply.asks = []
    real = server._run_stall

    async def fake_run_stall(loop, fn, *args, stall=None, on_progress=None, **kw):
        calls.append(fn.__name__)
        asks.append(kw.get("ask_user", True))
        if len(calls) <= crashes:
            return {"error": {"message": "the geometry kernel crashed on this operation",
                              "feature_index": phase}}
        return fn(*args)

    server._run_stall = fake_run_stall
    try:
        ws = _FakeWs()
        loop = asyncio.new_event_loop()
        try:
            loop.run_until_complete(server._dispatch(
                ws, loop, {"id": "r1", "op": "import", "path": path, "format": fmt}, "r1", "import"))
        finally:
            loop.close()
    finally:
        server._run_stall = real
    return calls, ws.frames[-1]


def _box_stl():
    import tempfile
    from build123d import Box
    from mesh_writers import write_stl
    from tessellate import tessellate

    path = os.path.join(tempfile.mkdtemp(), "box.stl")
    positions, indices, _ids = tessellate(Box(10, 10, 10), tolerance=0.1)
    write_stl(positions, indices, path)
    return path


def test_a_crash_past_the_read_retries_without_unify():
    """RED before M2a: every mesh crash went straight to the scan, so a crash in
    the merge or the fit lost the solid. Past the read (phase CANONICALIZE or
    later) the retry is the safe job: the raw sew, no merge, and noUnify."""
    import builder

    # CANONICALIZE, RECOGNISE, CHECK (literal so the leg runs on older code too)
    assert (builder.IMPORT_PHASE_CANONICALIZE, builder.IMPORT_PHASE_RECOGNISE, builder.IMPORT_PHASE_CHECK) == (1, 2, 3)
    for phase in (1, 2, 3):
        calls, frame = _crash_reply(_box_stl(), "stl", 1, phase)
        assert calls == ["_import_job", "_import_safe_job"], (phase, calls)
        r = frame["result"]
        assert frame["ok"] and r.get("noUnify") is True and not r.get("meshOnly"), (phase, r.get("reference"))
        assert (r.get("importCheck") or {}).get("recognise") is False, r.get("importCheck")
    print(f"{PASS} a crash in CANONICALIZE, RECOGNISE or CHECK retries as the safe job, with noUnify")


def test_a_crash_in_the_read_still_goes_to_the_scan():
    import builder

    calls, frame = _crash_reply(_box_stl(), "stl", 1, builder.IMPORT_PHASE_READ)
    assert calls == ["_import_job", "_import_as_scan_job"], calls
    assert frame["result"]["meshOnly"] is True and frame["result"]["reference"]["why"] == "workerCrashed"
    print(f"{PASS} a crash during the read itself goes to the reference scan, as before")


def test_a_safe_retry_that_crashes_too_goes_to_the_scan():
    calls, frame = _crash_reply(_box_stl(), "stl", 2, 2)   # RECOGNISE
    assert calls == ["_import_job", "_import_safe_job", "_import_as_scan_job"], calls
    assert frame["result"]["meshOnly"] is True and frame["result"]["reference"]["why"] == "workerCrashed"
    print(f"{PASS} a safe retry that crashes too lands as the reference scan")


if __name__ == "__main__":
    print("import progress (B1)")
    test_the_callback_takes_every_argument_run_stall_passes()
    test_an_importing_frame_reaches_the_app()
    test_a_quiet_job_with_the_app_watching_is_not_reaped()
    test_ask_user_false_still_reaps_a_quiet_job_at_its_budget()
    test_every_import_attempt_asks_the_user()
    test_a_stalled_frame_names_the_file_and_what_wait_buys()
    test_wait_extends_only_the_request_it_names()
    test_a_wait_holds_the_question_through_run_stall()
    test_a_retry_starts_its_bar_over_and_a_step_keeps_its_own_shares()
    test_a_quiet_import_is_reaped_when_the_app_is_gone()
    test_the_import_op_installs_the_factory()
    test_a_crash_past_the_read_retries_without_unify()
    test_a_crash_in_the_read_still_goes_to_the_scan()
    test_a_safe_retry_that_crashes_too_goes_to_the_scan()
    print("all import progress tests passed")
