"""Stall-watchdog heartbeat coverage for the three phases that used to run silent.

Run: uv run python test_heartbeat.py   (or .venv/bin/python test_heartbeat.py)

The supervisor reaps a worker whose shared heartbeat STOPS MOVING, not one that
merely takes a long time. Export meshing, the interference pair sweep and the
per-body checkpoint write never bumped it, so each was liable to be killed for
being slow rather than for being wedged — the one distinction the stall watchdog
exists to make. It is also a hard prerequisite for moving export onto
`_run_stall`: STALL_TIMEOUT is 60 s, so supervising progress without ticks
HALVES the budget instead of lifting it.

Every check asserts the counter advances by AT LEAST the live body count.
"Non-zero" passes vacuously here, because `rebuild_cached` already emits its own
per-feature ticks — which is why the sweep check subtracts a measured warm
rebuild baseline rather than assuming the two never overlap.
"""

import os
import shutil
import sys
import tempfile
import time

os.environ.setdefault("SINDRI_DISK_CACHE", "0")  # the checkpoint test brings its own store
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import builder  # noqa: E402

PASS = "  ok"
N_BODIES = 4


class _Ticks:
    """Count heartbeat ticks published while the block runs, then put back
    whatever hook was installed before. The worker installs a real one at
    startup; a test must never leave its counter in its place.

    `at` and `index` keep the WHEN and the WHAT of each tick, for the checks
    that care about the gap between two of them rather than about how many
    there were."""

    def __enter__(self):
        self.n = 0
        self.at = []
        self.index = []
        self._prev = builder.on_feature_tick
        builder.on_feature_tick = self._count
        return self

    def _count(self, index):
        self.n += 1
        self.at.append(time.perf_counter())
        self.index.append(index)

    def __exit__(self, *_exc):
        builder.on_feature_tick = self._prev
        return False

    def widest_gap(self, start, end):
        """The longest stretch of work with no tick in it, seconds. `start` and
        `end` bracket the call, so a run that ticks only in its middle cannot
        pass by leaving its first or last second silent."""
        marks = [start] + self.at + [end]
        return max(b - a for a, b in zip(marks, marks[1:]))


def _boxes(n, spacing=40.0, overlap=False):
    """`n` single-body boxes, disjoint unless `overlap`. Disjoint is the default
    on purpose: every pair is then rejected by the cheap bbox test, so the only
    ticks the interference sweep can publish are its per-row ones."""
    step = spacing if not overlap else 10.0
    feats = []
    for i in range(n):
        s, e = f"s{i}", f"e{i}"
        feats += [
            {"id": s, "type": "sketch", "plane": "XY",
             "entities": [{"type": "rectangle", "width": 20, "height": 20,
                           "x": i * step, "y": 0}]},
            {"id": e, "type": "extrude", "sketch": s, "distance": 10,
             "operation": "new"},
        ]
    return {"parameters": {}, "features": feats}


def _live_bodies(doc, want=N_BODIES):
    from builder import rebuild_cached

    _part, err, bodies = rebuild_cached(doc)
    assert not err, err
    live = [b for b in bodies if b.get("shape") is not None]
    assert len(live) == want, f"{len(live)} live bodies, want {want}"
    return live


def test_export_mesh_ticks_on_every_tier():
    """Export meshing ticks once per body whichever cache tier answers."""
    from server import _export_mesh

    live = _live_bodies(_boxes(N_BODIES))

    with _Ticks() as cold:
        for b in live:
            _export_mesh(b)
    assert cold.n >= len(live), \
        f"cold export ticked {cold.n}x for {len(live)} bodies"

    # The second pass is served entirely from the RAM identity cache, and must
    # still tick. Export walks every body in one uninterrupted loop, so the
    # guarantee worth having is one tick per body regardless of tier — a mixed
    # warm/cold export is the common case, not the exception.
    with _Ticks() as warm:
        for b in live:
            _export_mesh(b)
    assert warm.n >= len(live), \
        f"warm export ticked {warm.n}x for {len(live)} bodies"

    print(f"{PASS} export meshing: {cold.n} ticks cold, {warm.n} warm, "
          f"{len(live)} bodies")


def test_interference_sweep_ticks_per_row():
    """The pair sweep ticks per row, over and above the rebuild it starts with."""
    from builder import rebuild_cached
    from server import _interference_job

    doc = _boxes(N_BODIES)
    rebuild_cached(doc)  # warm, so the job's own rebuild takes the cheap path

    # What the internal rebuild_cached alone publishes for this exact document,
    # warm. Subtracting it is what stops the assertion below passing vacuously
    # on ticks the sweep did not emit.
    with _Ticks() as base:
        rebuild_cached(doc)

    with _Ticks() as sweep:
        res = _interference_job(doc)
    assert "error" not in res, res
    assert res["pairs"] == [], f"disjoint boxes must not clash: {res['pairs']}"

    gained = sweep.n - base.n
    assert gained >= N_BODIES, (
        f"sweep published {gained} ticks beyond the rebuild baseline "
        f"({sweep.n} - {base.n}), want at least {N_BODIES}"
    )
    print(f"{PASS} interference sweep: {gained} ticks beyond baseline "
          f"({sweep.n} - {base.n}) for {N_BODIES} bodies")


def test_interference_sweep_ticks_around_each_boolean():
    """A pair that survives the bbox reject ticks again before its boolean, which
    is the expensive and crash-prone call the row tick alone would not cover."""
    from builder import rebuild_cached
    from server import _interference_job

    doc = _boxes(N_BODIES, overlap=True)
    rebuild_cached(doc)
    with _Ticks() as base:
        rebuild_cached(doc)
    with _Ticks() as sweep:
        res = _interference_job(doc)
    assert "error" not in res, res
    assert res["pairs"], "overlapping boxes should clash — no boolean ran"

    gained = sweep.n - base.n
    assert gained >= N_BODIES + len(res["pairs"]), (
        f"{gained} ticks for {N_BODIES} rows + {len(res['pairs'])} booleans"
    )
    print(f"{PASS} interference booleans: {gained} ticks for {N_BODIES} rows "
          f"+ {len(res['pairs'])} clashing pairs")


def test_checkpoint_write_ticks_per_body():
    """The per-body checkpoint write ticks per body, and actually writes."""
    import geomstore
    from builder import _save_checkpoint

    live = _live_bodies(_boxes(N_BODIES))
    root = tempfile.mkdtemp(prefix="sindri-hb-")
    store = None
    try:
        store = geomstore.Store(root)
        key = "chain-key-0"
        persist = {"store": store, "keys": [key], "mod": {}, "acc_ms": 0.0}
        with _Ticks() as t:
            _save_checkpoint(persist, 0, live, [], [], 0)
        assert t.n >= len(live), \
            f"checkpoint write ticked {t.n}x for {len(live)} bodies"

        # _save_checkpoint swallows every exception, so a store that failed on
        # its first call would leave the assertion above passing over a loop
        # that did nothing but tick. Prove the write landed.
        cp = store.find_checkpoint([key])
        assert cp is not None, \
            "checkpoint never landed — the tick count above proves nothing"
        assert len(cp["manifest"]) == len(live), cp["manifest"]
        print(f"{PASS} checkpoint write: {t.n} ticks for {len(live)} bodies "
              f"(checkpoint landed, {len(cp['manifest'])} entries)")
    finally:
        if store is not None:
            try:
                store.db.close()
            except Exception:
                pass
        shutil.rmtree(root, ignore_errors=True)


def test_tick_hook_is_restored():
    """The counter must not outlive the block that installed it."""
    before = builder.on_feature_tick
    with _Ticks():
        assert builder.on_feature_tick is not before
    assert builder.on_feature_tick is before, "tick hook leaked out of the block"
    print(f"{PASS} tick hook restored after use")


def test_progress_tick_survives_a_broken_hook():
    """A progress frame must never be able to fail the work it reports on."""
    from builder import progress_tick

    prev = builder.on_feature_tick
    try:
        def _explode(_i):
            raise RuntimeError("hook is broken")

        builder.on_feature_tick = _explode
        progress_tick()  # must not raise
        builder.on_feature_tick = None
        progress_tick()  # must not raise with no hook installed at all
    finally:
        builder.on_feature_tick = prev
    print(f"{PASS} progress_tick swallows a broken hook and a missing one")


# --- stall supervision (Wave 1.2) --------------------------------------------
#
# export / exportProject / interference / projectGeometry moved off a 120 s wall
# clock onto _run_stall. The contract that move depends on is exactly two
# things, so both are asserted here against the real _run_stall with a stubbed
# pool: work that keeps ticking is NEVER reaped for merely being long, and work
# that goes silent IS reaped at ~stall with a message that says "stalled".
#
# A stub pool rather than the real one on purpose: this is a test of the
# supervision loop, not of process mechanics, and a thread pool lets the job
# bump the heartbeat the supervisor is reading.


class _StubValue:
    def __init__(self, v=0):
        self.value = v


# Every _kill_pool / _new_pool call the supervisor made during the last
# _drive_run_stall, in order. "The caller got a stalled message" is NOT evidence
# the pool was recycled — field f3b9c287 returned that message with the wedged
# worker still holding the only slot.
_RECYCLES = []


def _drive_run_stall(job, stall, warm=None, stdout=None, new_pool=None,
                     plain=False, cancel=False, pool=None, on_progress=None, ask_user=True):
    """Run server._run_stall(job) against a thread pool and a stub heartbeat.
    Returns (result, elapsed_seconds), and records every pool recycle the
    supervisor performed in the module-level `_RECYCLES`.

    `warm` stands in for the pool's warm-up future. Passing one is what
    exercises the queued-behind-the-warm-up branch; leaving it None keeps the
    older tests on the path they were written for.

    `stdout` replaces sys.stdout for the duration — the encoding-hostile stream
    of field f3b9c287 is a real input to this loop, not a detail of it.

    `new_pool` replaces the stubbed pool rebuild. Pass one that RAISES to
    exercise a recycle that fails halfway: _new_pool constructs a real
    ProcessPoolExecutor, which can fail (out of fds, no /dev/shm).

    `plain` drives `_run` (the wall-clock path, `stall` as its timeout) instead.
    `cancel` runs the call under a cancel token that has already fired, which is
    how a Cancel looks once it has killed the worker. `pool` replaces the thread
    pool, for an executor that is already broken when the job is submitted."""
    import asyncio
    import time as _time
    from concurrent.futures import ThreadPoolExecutor

    import server

    saved = (server._pool, server._HB, server._HB_IDX, server._kill_pool,
             server._new_pool, server._env_broken, server._warm)
    saved_out = sys.stdout
    pool = pool if pool is not None else ThreadPoolExecutor(max_workers=1)
    hb = _StubValue(0)
    _RECYCLES.clear()
    try:
        server._pool, server._HB, server._HB_IDX = pool, hb, _StubValue(-1)
        server._env_broken = False
        server._warm = None if warm is None else (server._pool_gen, warm)
        # Stubbed so a reap exercises the supervision decision without tearing
        # down a real process pool underneath the test — and recorded, so a test
        # can assert the recovery ACTUALLY ran rather than inferring it from the
        # message the caller got back.
        server._kill_pool = lambda _p: _RECYCLES.append("kill")
        server._new_pool = (
            (lambda: (_RECYCLES.append("new"), pool)[1]) if new_pool is None
            else new_pool
        )

        async def _go():
            if cancel:
                server._CANCEL.set({"cancelled": True})
            t0 = _time.monotonic()
            loop = asyncio.get_running_loop()
            if plain:
                res = await server._run(loop, job, hb, timeout=stall)
            else:
                res = await server._run_stall(loop, job, hb, stall=stall,
                                              on_progress=on_progress, ask_user=ask_user)
            return res, _time.monotonic() - t0

        if stdout is not None:
            sys.stdout = stdout
        return asyncio.run(_go())
    finally:
        sys.stdout = saved_out
        (server._pool, server._HB, server._HB_IDX, server._kill_pool,
         server._new_pool, server._env_broken, server._warm) = saved
        pool.shutdown(wait=False)


def _ticking_job(hb):
    """Runs well past the stall window, but keeps publishing progress."""
    import time as _time
    for _ in range(30):
        _time.sleep(0.1)
        hb.value += 1
    return {"ok": True, "did": "long work"}


def _stalling_job(hb):
    """Publishes progress, then wedges — the shape of one stuck OCCT call."""
    import time as _time
    for _ in range(3):
        _time.sleep(0.1)
        hb.value += 1
    _time.sleep(6.0)
    return {"ok": True, "did": "should never be returned"}


def test_long_but_ticking_work_is_never_reaped():
    """3 s of work under a 1 s stall completes, because it keeps ticking.
    Under the old 120 s wall clock the equivalent case was export at 180 s."""
    res, elapsed = _drive_run_stall(_ticking_job, stall=1.0)
    assert res.get("did") == "long work", f"ticking work was reaped: {res}"
    assert elapsed >= 3.0, f"job returned too early ({elapsed:.2f}s) to prove anything"
    print(f"{PASS} ticking work ran {elapsed:.1f}s under a 1.0s stall and completed")


def test_silent_work_is_reaped_with_a_stalled_message():
    """Ticks, then goes quiet: reaped at ~stall, not at the job's full length."""
    res, elapsed = _drive_run_stall(_stalling_job, stall=1.0)
    msg = (res.get("error") or {}).get("message", "")
    assert "stalled" in msg, f"expected a stalled message, got {res}"
    assert elapsed < 4.0, f"reaped at {elapsed:.2f}s — should be ~1s, not the job's 6s"
    assert res.get("did") is None, "a reaped job must not return its result"
    print(f"{PASS} silent work reaped at {elapsed:.1f}s: {msg[:58]}…")


def test_the_document_ops_no_longer_use_a_wall_clock():
    """The four document-scaled ops are dispatched through _run_stall, and
    DOC_TIMEOUT is gone. Pins the wiring 1.2 is: a later edit that quietly puts
    one back on _run(timeout=...) would restore the exact failure this removed,
    where a long build and a wedged one are indistinguishable."""
    import re

    src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "server.py")).read()
    assert "DOC_TIMEOUT = " not in src, "DOC_TIMEOUT is back"
    for op, job in (("export", "_export_job"), ("exportProject", "_export_project_job"),
                    ("interference", "_interference_job"),
                    ("projectGeometry", "_project_geometry_job")):
        m = re.search(r"_run(_stall)?\(\s*\n?\s*loop,\s*" + job + r"\b", src)
        assert m, f"{op}: no dispatch found for {job}"
        assert m.group(1) == "_stall", f"{op} ({job}) is on a wall clock again"
    print(f"{PASS} export/exportProject/interference/projectGeometry all on _run_stall")


def _silent_slow_job(hb):
    """Never ticks, and runs past the stall window — the shape of a job that is
    simply QUEUED rather than wedged."""
    import time as _time
    _time.sleep(2.5)
    return {"ok": True, "did": "queued work"}


# --- field 383e7bfd: a 60 s stall on a document with NOTHING in it ------------
# The supervisor's clock used to run while a job sat in the queue behind the
# pool's cold warm-up (max_workers=1), so on a slow machine the first rebuild
# was reaped without executing an instruction — and the reap recycled the pool,
# putting the retry behind another cold import. These two pin BOTH directions:
# queue time is not charged, and a job that has actually started still is.

def test_a_job_queued_behind_the_warmup_is_not_reaped():
    """A job that never ticks and outlives the stall window survives while the
    warm-up is still holding the worker. Without the guard this is reaped at 1 s
    and the caller is told the kernel stalled, on a document that may be empty."""
    from concurrent.futures import Future

    warm = Future()  # deliberately never resolved: the worker is still coming up
    res, elapsed = _drive_run_stall(_silent_slow_job, stall=1.0, warm=warm)
    assert res.get("did") == "queued work", f"a queued job was reaped: {res}"
    assert elapsed >= 2.5, f"returned too early ({elapsed:.2f}s) to prove anything"
    print(f"{PASS} a job queued behind the warm-up survived {elapsed:.1f}s under a 1.0s stall")


def test_a_wedged_job_is_still_reaped_once_the_worker_is_up():
    """The counter-check, and the one that matters: the guard must not disable
    the watchdog. With the warm-up finished, a job that ticks and then wedges is
    still reaped on the same budget as before."""
    from concurrent.futures import Future

    warm = Future()
    warm.set_result(True)  # the worker came up; nothing is queued ahead
    res, elapsed = _drive_run_stall(_stalling_job, stall=1.0, warm=warm)
    err = (res or {}).get("error") or {}
    assert "stalled for over" in str(err.get("message", "")), \
        f"a wedged job was NOT reaped — the watchdog is disabled: {res}"
    assert elapsed < 5.0, f"reaped far too late ({elapsed:.2f}s)"
    print(f"{PASS} a wedged job was still reaped after {elapsed:.1f}s once the worker was up")


# --- field f3b9c287: a stall whose own DIAGNOSTIC raised -----------------------
# 0.1.171, Japanese Windows. We spawn the sidecar with piped stdio, so CPython
# gave sys.stdout the ANSI code page (cp932, errors='strict') — and the reaper's
# log line contains an em dash. The print raised UnicodeEncodeError from ABOVE
# the pool recycle, so the recycle never ran: with max_workers=1 the wedged
# worker held the only slot and every later geometry op blocked forever. The
# user saw the codec error where the import result should have been.

def _cp932_stdout():
    """A stdout that cannot encode the reaper's message — the field condition.

    Deliberately NOT the process's real stdout: server.py relaxes that one to
    backslashreplace at import (layer two). This stands in for the streams that
    layer cannot reach, and pins the property that matters independently of it —
    recovery survives a diagnostic that raises, whatever the reason."""
    import io
    return io.TextIOWrapper(io.BytesIO(), encoding="cp932", errors="strict",
                            write_through=True)


def test_a_diagnostic_that_raises_cannot_skip_the_pool_recycle():
    """The severe half of f3b9c287. A wedged job on an unencodable stdout must
    still recycle the pool exactly once, and must not propagate the codec error
    to the caller in place of the stall message."""
    out = _cp932_stdout()
    res, elapsed = _drive_run_stall(_stalling_job, stall=1.0, stdout=out)

    msg = str(((res or {}).get("error") or {}).get("message", ""))
    assert "stalled for over" in msg, \
        f"the codec error replaced the stall result: {res}"
    assert "codec" not in msg and "cp932" not in msg, \
        f"a stdout encoding leaked into the user-facing message: {msg}"
    assert _RECYCLES == ["kill", "new"], (
        "the wedged worker was NOT replaced (recycles: %r) — with max_workers=1 "
        "that is a dead geometry engine for the rest of the session" % (_RECYCLES,)
    )
    assert elapsed < 5.0, f"reaped far too late ({elapsed:.2f}s)"
    print(f"{PASS} a stall whose diagnostic raised still recycled the pool "
          f"({'+'.join(_RECYCLES)}) in {elapsed:.1f}s")


def test_the_reaper_logs_when_its_stdout_can_take_it():
    """The counter-check: making the print unable to fail must not make it
    silent. A 0.1.111 report of this exact stall arrived with a log holding only
    "LISTENING 8765" — swallowing the line would put us back there."""
    import io
    out = io.TextIOWrapper(io.BytesIO(), encoding="utf-8", write_through=True)
    _drive_run_stall(_stalling_job, stall=1.0, stdout=out)
    logged = out.buffer.getvalue().decode("utf-8")
    assert "STALL:" in logged, f"the reaper logged nothing: {logged!r}"
    assert "recycling the worker pool" in logged, f"got {logged!r}"
    print(f"{PASS} the reaper still logs: {logged.strip().splitlines()[0][:60]}…")


def test_the_stall_line_survives_a_failed_pool_rebuild():
    """The other end of the ordering. Recovery-first is right, but it made the
    line conditional on the WHOLE recycle returning normally: _kill_pool is
    raise-proof, _new_pool builds a real ProcessPoolExecutor and is not (out of
    fds, no /dev/shm). If it throws, the caller gets that traceback — and without
    a `finally` the stall it was reacting to is nowhere in the log, which is the
    179-byte-log failure of 0.1.111 all over again."""
    import io

    def _new_pool_fails():
        _RECYCLES.append("new-raised")
        raise OSError("[Errno 24] Too many open files")

    out = io.TextIOWrapper(io.BytesIO(), encoding="utf-8", write_through=True)
    raised = None
    try:
        _drive_run_stall(_stalling_job, stall=1.0, stdout=out,
                         new_pool=_new_pool_fails)
    except OSError as exc:
        raised = exc
    logged = out.buffer.getvalue().decode("utf-8")

    assert raised is not None, "precondition: the failing rebuild must propagate"
    assert "STALL:" in logged, \
        f"a failed pool rebuild swallowed the stall diagnostic: {logged!r}"
    assert "_stalling_job" in logged, f"got {logged!r}"
    # ...and the kill still ran, exactly once, BEFORE the rebuild attempt.
    assert _RECYCLES == ["kill", "new-raised"], _RECYCLES
    print(f"{PASS} rebuild raised {raised!r} and the stall was still logged")


# --- field 1c8e8de1: a worker that DIED left nothing in the log ---------------
# A STEP import on Windows sat at 44%, then failed, and the log that came with
# the report held only the spawn line and "LISTENING 8765". A stall prints its
# STALL line; a worker that died outright (a segfault inside OCCT, or the OS
# killing it for memory) went through _on_broken, which printed nothing, so a
# crash could not be told apart from a file the reader refused. These drive the
# real supervisors with a job that dies the way a dead worker reports itself to
# the caller: its future raises BrokenProcessPool.


def _dies_reading(hb):
    """Publishes import phase 0 ("Reading file"), then its worker dies under it."""
    from concurrent.futures.process import BrokenProcessPool

    import server
    server._HB_IDX.value = 0
    hb.value += 1
    raise BrokenProcessPool("A process in the process pool was terminated abruptly")


def _came_up():
    """A resolved warm-up: the worker started, so its death is an op crash and
    not a broken install."""
    from concurrent.futures import Future
    fut = Future()
    fut.set_result(True)
    return fut


def _utf8_out():
    import io
    return io.TextIOWrapper(io.BytesIO(), encoding="utf-8", write_through=True)


def test_a_worker_that_dies_mid_job_says_so_in_the_log():
    """The line names the job and the phase it died in, and the crash is still
    handled exactly as before: the per-op message, the index _crash_feature turns
    into a feature, one fresh pool."""
    out = _utf8_out()
    res, _ = _drive_run_stall(_dies_reading, stall=5.0, warm=_came_up(), stdout=out)
    logged = out.buffer.getvalue().decode("utf-8")
    assert "WORKER DIED while running '_dies_reading' (feature/phase index 0)" in logged, \
        f"a dead worker left nothing in the log: {logged!r}"
    err = (res or {}).get("error") or {}
    assert err.get("message") == "the geometry kernel crashed on this operation", res
    assert err.get("feature_index") == 0, f"the culprit index was lost: {res}"
    assert _RECYCLES == ["new"], f"the dead pool was not replaced exactly once: {_RECYCLES}"
    print(f"{PASS} a dead worker is logged: {logged.strip()[:72]}...")


def test_a_cancel_that_kills_the_worker_is_not_logged_as_a_death():
    """Cancel works by killing the worker, so it surfaces as the same exception.
    It is the user stopping something, not a crash, and must not read as one."""
    out = _utf8_out()
    res, _ = _drive_run_stall(_dies_reading, stall=5.0, warm=_came_up(), stdout=out,
                              cancel=True)
    logged = out.buffer.getvalue().decode("utf-8")
    assert (res or {}).get("cancelled"), f"a cancel was not reported as one: {res}"
    assert "WORKER DIED" not in logged, f"a cancel was logged as a crash: {logged!r}"
    assert _RECYCLES == [], f"a cancel went through the crash recovery: {_RECYCLES}"
    print(f"{PASS} a cancel that kills the worker logs nothing")


def test_the_death_line_can_never_cost_the_recycle():
    """Both directions of f3b9c287's lesson. A print that raises must not stop the
    pool being replaced (one worker slot: a dead pool is a dead engine), and a
    rebuild that raises must not take the line with it."""

    class _Unwritable:
        def write(self, _s):
            raise UnicodeEncodeError("cp932", "", 0, 1, "illegal multibyte sequence")

        def flush(self):
            pass

    res, _ = _drive_run_stall(_dies_reading, stall=5.0, warm=_came_up(),
                              stdout=_Unwritable())
    msg = str(((res or {}).get("error") or {}).get("message", ""))
    assert msg == "the geometry kernel crashed on this operation", \
        f"the unprintable line replaced the crash result: {res}"
    assert _RECYCLES == ["new"], f"a print that raised skipped the recycle: {_RECYCLES}"

    def _new_pool_fails():
        _RECYCLES.append("new-raised")
        raise OSError("[Errno 24] Too many open files")

    out = _utf8_out()
    raised = None
    try:
        _drive_run_stall(_dies_reading, stall=5.0, warm=_came_up(), stdout=out,
                         new_pool=_new_pool_fails)
    except OSError as exc:
        raised = exc
    logged = out.buffer.getvalue().decode("utf-8")
    assert raised is not None, "precondition: the failing rebuild must propagate"
    assert "WORKER DIED" in logged, f"a failed rebuild swallowed the line: {logged!r}"
    print(f"{PASS} the line survives a failed rebuild, and a failed print cannot skip one")


def _killed_for_another_op(hb):
    """Publishes feature index 2, then its worker is killed for ANOTHER op's
    cancel, stall reap or timeout: _kill_pool marks the generation reaped (it is
    stubbed here, so the job does that part itself) and this future breaks."""
    from concurrent.futures.process import BrokenProcessPool

    import server
    server._HB_IDX.value = 2
    hb.value += 1
    server._reaped_gens.add(server._pool_gen)
    raise BrokenProcessPool("A process in the process pool was terminated abruptly")


def test_a_worker_killed_for_another_op_blames_no_feature():
    """The heartbeat index is the RUNNING job's, and when another op's kill broke
    this one it is not this op's feature (if this op was still queued, it is not
    even its document's). Attached anyway, _crash_feature turned it into "<that
    feature> crashed the geometry kernel, this shape is degenerate", on a model
    that was fine, and chipped that feature red. The reply says it was stopped
    by another op instead, names no feature, and builds no second pool: the kill
    already brought one up."""
    import copy

    import server

    saved = set(server._reaped_gens)
    try:
        res, _ = _drive_run_stall(_killed_for_another_op, stall=5.0, warm=_came_up(),
                                  stdout=_utf8_out())
    finally:
        server._reaped_gens = saved
    err = (res or {}).get("error") or {}
    assert err.get("code") == "stoppedByOther", res
    assert "feature_index" not in err, f"another op's index was pinned on this one: {res}"
    doc = {"features": [{"id": f"f{i}", "type": "extrude"} for i in range(4)]}
    named = server._crash_feature(copy.deepcopy(res), doc)["error"]
    assert "feature_id" not in named and named["message"] == err["message"], named
    assert _RECYCLES == [], f"a pool the kill already replaced was replaced again: {_RECYCLES}"
    print(f"{PASS} a worker killed for another op names no feature: {err['message']}")


def test_every_path_that_meets_a_dead_worker_logs_it():
    """_run (fonts, text, geometry migration) meets a dead worker too, and so does
    a job submitted to a pool that broke while idle. _run's line carries no index:
    its jobs do not reset the heartbeat, so one would name the PREVIOUS job's
    feature."""
    from concurrent.futures.process import BrokenProcessPool

    out = _utf8_out()
    _drive_run_stall(_dies_reading, stall=5.0, warm=_came_up(), stdout=out, plain=True)
    logged = out.buffer.getvalue().decode("utf-8")
    assert "WORKER DIED while running '_dies_reading'; recycling" in logged, \
        f"_run left a dead worker unlogged: {logged!r}"
    assert "index" not in logged, f"_run named a stale index: {logged!r}"

    class _BrokenPool:
        def submit(self, *_a, **_k):
            raise BrokenProcessPool("A child process terminated abruptly")

        def shutdown(self, *_a, **_k):
            pass

    out = _utf8_out()
    res, _ = _drive_run_stall(_dies_reading, stall=5.0, warm=_came_up(), stdout=out,
                              pool=_BrokenPool())
    logged = out.buffer.getvalue().decode("utf-8")
    assert "WORKER DIED before '_dies_reading' could start" in logged, \
        f"a pool broken before submit left nothing in the log: {logged!r}"
    assert (res or {}).get("error"), res
    print(f"{PASS} _run and a pool broken before submit both log the death")


def test_server_relaxes_its_own_stdio_error_handler():
    """Layer two: IMPORTING server must leave stdout unable to raise on an
    unencodable character. The spawn env sets PYTHONUTF8=1
    (src-tauri/src/sidecar.rs), but that does not cover a hand-started
    `python server.py`, a user with PYTHONIOENCODING set, or the spawn workers,
    which re-import this module and never run main().

    A SUBPROCESS, not an in-process call. The previous version of this test
    invoked `server._never_let_a_diagnostic_raise()` itself, so it proved the
    function works, never that anything CALLS it: with the module-level call
    commented out this test stayed green while `PYTHONIOENCODING=cp932 python -c
    'import server; print("a"*81 + "—")'` raised the field bug again, verbatim.
    Importing under the field's own env is the only thing that observes the
    effect."""
    import io
    import subprocess

    here = os.path.dirname(os.path.abspath(__file__))
    env = dict(os.environ)
    # cp932 with errors=strict is what CPython gave the field's Japanese Windows
    # box: the Rust shell pipes our stdio, a pipe is not a console, so stdout got
    # the ANSI code page. PYTHONUTF8 is dropped rather than left alone precisely
    # because this layer has to hold WITHOUT the spawn env's help.
    env["PYTHONIOENCODING"] = "cp932"
    env.pop("PYTHONUTF8", None)
    env["PYTHONPATH"] = here + os.pathsep + env.get("PYTHONPATH", "")
    proc = subprocess.run(
        [sys.executable, "-c",
         # index 81 is the field report's exact position for the em dash
         'import sys, server; print(sys.stdout.errors); print("a" * 81 + "\\u2014")'],
        cwd=here, env=env, capture_output=True, timeout=180,
    )
    out = proc.stdout.decode("ascii", "replace")
    assert proc.returncode == 0, (
        "importing server left stdout able to raise:\n"
        + proc.stderr.decode("utf-8", "replace")[-600:])
    assert out.splitlines()[:1] == ["backslashreplace"], \
        f"stdout errors handler after `import server`: {out.splitlines()[:1]}"
    assert "\\u2014" in out, f"the em dash was not escaped: {out!r}"

    # ...and the guard must survive a stream that has no reconfigure at all
    # (StringIO under a test runner, a closed pipe): a hardening step must never
    # be the thing that fails startup. That half stays in-process — there is no
    # way to hand a subprocess a StringIO for its real stdout.
    import server

    saved = sys.stdout
    try:
        sys.stdout = io.StringIO()
        server._never_let_a_diagnostic_raise()
    finally:
        sys.stdout = saved
    print(f"{PASS} `import server` leaves stdout on backslashreplace, safely")


# --- field f3b9c287, part three: WHY the import stalled ------------------------
# Fixing the codec error and the skipped recycle only changes what the user is
# TOLD. Their STL still has to import. Measured here, importing a 124,668-
# triangle plate: 135.9 s in Mesher().read(), 23.2 s in _maybe_unify, 116.7 s in
# _refacet_clean — against a byte-derived budget of 90 s. It was reaped at 91 s
# while making real progress. Two halves to that: the parts with loops must tick
# from INSIDE them, and the parts that are one blocking OCCT call must be
# budgeted for honestly.

def test_the_long_mesh_passes_tick_from_inside_their_loops():
    """The lesson this project already paid for: a progress tick AROUND a long
    loop proves nothing — the gap the watchdog sees is INSIDE it. Both long
    stretches of the mesh-import path that HAVE loops are checked here, because
    the second one was written against the first as a model and would inherit
    the same defect: `_refacet_clean` (which published nothing at all before),
    `_fit_one_body` (GH #49, the body of `_fit_surfaces` for one solid, which
    walks the face graph three times and then rebuilds a face per region, and
    for a cone, sphere or torus tries each way round its wires),
    `_revolution_regions` (its cones, spheres and
    tori: a pass over every facet, then one per recognised axis, then a grow per
    seed), and `_replane_mesh_file`, which region-grows over every triangle in
    the file and then rebuilds a face per region. A later edit that hoists a
    tick out of a loop in any of them would restore the reap."""
    import ast

    src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                            "builder.py")).read()
    tree = ast.parse(src)

    def _tick_calls(node):
        # The body of the `_tick_every` helper is the DEFINITION of a tick, not
        # a site where one is published — counting it would say the function
        # ticks somewhere it does not.
        helper = [f for f in ast.walk(node)
                  if isinstance(f, ast.FunctionDef) and f.name == "_tick_every"]
        skip = {id(c) for h in helper for c in ast.walk(h)}
        return [c for c in ast.walk(node)
                if isinstance(c, ast.Call) and isinstance(c.func, ast.Name)
                and c.func.id in ("progress_tick", "_tick_every")
                and id(c) not in skip]

    for name in ("_refacet_clean", "_fit_one_body", "_replane_mesh_file",
                 "_revolution_regions"):
        fn = next(n for n in ast.walk(tree)
                  if isinstance(n, ast.FunctionDef) and n.name == name)
        inside = []
        for loop in [n for n in ast.walk(fn) if isinstance(n, (ast.For, ast.While))]:
            inside += [c.func.id for c in _tick_calls(loop)]
        total = len(_tick_calls(fn))
        assert len(inside) >= 3, (
            "%s publishes from only %d loop bodies — the watchdog reaps "
            "on the gap INSIDE a loop, not around it" % (name, len(inside)))
        # The exceptions are deliberate and named: single blocking OCCT calls
        # (sew.Perform / ShapeFix_Shape.Perform) with nothing to tick inside,
        # where a tick BETWEEN them is the only honest signal there is.
        assert total - len(inside) <= 3, (
            "%s: %d tick sites sit outside every loop; only the sew/ShapeFix "
            "pair should" % (name, total - len(inside)))
        print(f"{PASS} {name} ticks from {len(inside)} loop-nested sites "
              f"({total} total)")


def test_the_fitter_never_goes_quiet_for_a_second():
    """A19: `_fit_surfaces` runs for a quarter of a minute on a dense mesh and
    must not be silent for as much as a second of it.

    The AST guard above is structural and can be satisfied by a tick in a loop
    that runs twice. This is the behavioural half: real work, real clock, and
    the widest gap measured from the call in to the call out, so a run that only
    ticks in its middle cannot pass.

    WHY THE WHOLE IMPORT IS NOT THE SUBJECT. Measured on this fixture, an
    end-to-end import has two gaps past a second and neither is a missing tick:
    2.35 s inside `Mesher().read()` and 7.44 s inside `_refacet_clean`'s
    sew + ShapeFix pair. Both are ONE blocking OCCT call with no Python between
    its ends — OCP holds the GIL for the whole of it, so a watchdog thread gets
    zero wakeups and there is nothing there to tick from. Those are covered by
    the triangle-derived import budget instead (see the tests below), which is
    the split this file's other half already documents. What ticking can cover
    is the code with loops in it, and that is what is asserted here.

    The fixture is ~10k triangles rather than the 41k the plan quoted: 10k
    already buys 12 s of fitting, and 41k would put one CI test into minutes for
    no extra signal.

    THE BAR IS A WALL CLOCK, SO THE MARGIN MATTERS. The widest gap is one stride
    of the seed loop, i.e. pure single-core code time — `progress_tick` does no
    rate limiting, so nothing absorbs a slower core. At the seed loop's original
    stride of 64 this measured 0.44 s against the 1 s bar on an idle
    developer box, 0.66 s pinned to two contended cores, and it went red on that
    same box under ordinary concurrent load. A shared CI runner is slower per
    core than either, so the fix was to shrink the stride rather than to raise
    the bar: at stride 8 the same fixture measures 0.19 s for the same 13 s of
    work. If this ever trips again, shrink the stride again — the bar is only
    meaningful while the `t1 - t0 > 3.0` precondition below sits well under
    it."""
    from build123d import Box, Cylinder, Pos, export_stl

    d = tempfile.mkdtemp()
    src = Box(60, 60, 10)
    for i in (0, 1):
        for j in (0, 1):
            src -= Pos(-20 + 40 * i, -20 + 40 * j, 0) * Cylinder(3, 20)
    path = os.path.join(d, "four_bores.stl")
    export_stl(src, path, tolerance=0.004, angular_tolerance=0.02)
    ntri = (os.path.getsize(path) - 84) // 50

    # The shape as `_fit_surfaces` receives it: read, sewn, coplanar facets
    # merged. Done outside the timed block, because the read is one of the two
    # blocking calls this test is deliberately not about.
    from build123d import Compound, Mesher

    shapes = Mesher().read(path)
    uni = builder._unify_if_valid(
        shapes[0] if len(shapes) == 1 else Compound(list(shapes)))

    with _Ticks() as t:
        t0 = time.perf_counter()
        fitted = builder._fit_surfaces(uni)
        t1 = time.perf_counter()
    gap = t.widest_gap(t0, t1)
    print(f"  fitter on {ntri:,} triangles / {len(uni.faces())} faces: "
          f"{t1 - t0:.2f} s, {t.n} ticks, widest silent gap {gap:.3f} s "
          f"-> {len(fitted.faces())} faces")

    # Preconditions, so a green here is never a fixture that finished too fast
    # to say anything, or one the fitter declined.
    assert fitted is not uni, "the fixture must actually fit for this to mean anything"
    assert t1 - t0 > 3.0, (
        f"the fit took only {t1 - t0:.2f} s; a 1 s bar proves nothing about it")
    assert gap <= 1.0, (
        f"the fitter went {gap:.3f} s without a heartbeat; the watchdog reaps on "
        f"the gap, so every loop in it has to publish from inside")
    # A bare liveness tick would overwrite the name of the phase that is running
    # (test_a_liveness_tick_leaves_the_running_phase_named, one level down).
    assert set(t.index) == {builder.HB_KEEP_INDEX}, (
        f"the fitter published indices {sorted(set(t.index))}; every tick from "
        f"inside a named phase must be keep_index")
    print(f"{PASS} _fit_surfaces never goes quiet for {gap:.3f} s")


def test_the_fitter_ticks_per_body_on_a_plate_of_small_parts():
    """A19, the multi-body half: a compound of many small prismatic solids is
    the one shape the fitter's own loops cannot tick from.

    Both face-graph loops tick on `scanned % 256` with `scanned` starting at 1,
    so a solid under 256 faces never ticks from them, and a solid that seeds
    nothing returns before the grow and claim loops (which do tick from index 0)
    ever run. The per-solid recursion is what a multi-object slicer plate goes
    through, so the whole of it used to accumulate as ONE silent stretch:
    measured 0.10 / 0.50 / 1.52 / 3.00 s at 100 / 500 / 1500 / 3000 six-faced
    boxes, ZERO ticks in every case, growing linearly with the body count.
    Bounded by MAX_IMPORT_TOTAL_FACES rather than by anything a watchdog can
    see, and the whole silent cost is paid BEFORE that limit is checked.

    Deliberately a floor on ticks and not a face-count assertion: the fitter is
    supposed to decline every one of these bodies, so the property is that it
    says so out loud while doing it."""
    from build123d import Box, Compound, Pos

    n = 300
    parts = Compound([Pos(40.0 * i, 0, 0) * Box(20, 20, 10) for i in range(n)])
    assert len(parts.solids()) == n, "precondition: one solid per box"

    with _Ticks() as t:
        t0 = time.perf_counter()
        out = builder._fit_surfaces(parts)
        t1 = time.perf_counter()
    gap = t.widest_gap(t0, t1)
    print(f"  fitter on {n} prismatic bodies: {t1 - t0:.2f} s, {t.n} ticks, "
          f"widest silent gap {gap:.3f} s")

    assert out is parts, (
        "precondition: the fitter must DECLINE every one of these bodies, so "
        "the only ticks available are the per-body ones")
    assert t.n >= n, (
        f"the per-solid recursion published {t.n} ticks for {n} bodies; a body "
        f"under 256 faces cannot tick from the face-graph loops, so without one "
        f"tick per body the whole recursion is silent")
    assert set(t.index) == {builder.HB_KEEP_INDEX}, (
        f"the fitter published indices {sorted(set(t.index))}; a liveness tick "
        f"must not erase the running phase")
    print(f"{PASS} the fitter ticks per body ({t.n} for {n}), widest gap "
          f"{gap:.3f} s")


def test_a_liveness_tick_leaves_the_running_phase_named():
    """Ticking from inside _refacet_clean must not cost the diagnostic its name.

    The ticks are published through the SAME channel that says WHAT is running,
    and they used to publish -1 ("no feature"), so the first one erased the
    import phase: `_import_phase(1)` said "Simplifying faces", the first tick
    turned it into -1, and nothing on the mesh path ever set it back — so the
    stall line these ticks exist to make useful said "(feature index -1)" and the
    crash reply's feature_index named nothing either.

    Driven through server._heartbeat_hook, the REAL hook the worker installs, so
    this observes the index left behind rather than that a callback was called.
    """
    from build123d import Box, Pos

    import server

    hb, hb_idx = _StubValue(0), _StubValue(-1)
    prev = builder.on_feature_tick
    builder.on_feature_tick = server._heartbeat_hook(hb, hb_idx)
    try:
        builder._import_phase(builder.IMPORT_PHASE_CANONICALIZE)
        assert hb_idx.value == builder.IMPORT_PHASE_CANONICALIZE, \
            "precondition: the phase must be published before the long stretch"
        before = hb.value

        # the staircase body from test_smoke's refacet coverage: two boxes fused
        # 0.05 mm out of line, which is the one small fixture that reaches EVERY
        # tick site (region grow, sew, ShapeFix, component walk, validate)
        part = Box(20, 20, 10) + Pos(0.05, 0, 9.95) * Box(20, 20, 10)
        cleaned = builder._refacet_clean(part)
        assert cleaned is not part, \
            "precondition: the fixture must take the full path, not the early out"

        assert hb.value > before, "no liveness reached the heartbeat at all"
        assert hb_idx.value == builder.IMPORT_PHASE_CANONICALIZE, (
            "a liveness tick overwrote the running phase with %d — the stall line "
            "and the crash reply now name nothing" % hb_idx.value)

        # The counter-check: -1 still MEANS "no feature is building". Making the
        # liveness tick preserve the index must not take that away, or the
        # timeline would claim a feature is building while the payload meshes.
        builder.progress_tick()
        assert hb_idx.value == -1, \
            f"the meshing tick stopped clearing the index (got {hb_idx.value})"
    finally:
        builder.on_feature_tick = prev
    print(f"{PASS} {hb.value - before} liveness ticks through _refacet_clean, "
          f"phase still named")


def test_the_stall_line_names_the_phase_it_reaped():
    """The same claim at the altitude the user sees it: the line in the log.

    A 0.1.111 field report of a stall arrived with a log holding only
    "LISTENING 8765"; the line exists now, and it has to carry the one thing that
    survives the kill. A worker that publishes a phase, ticks for liveness and
    then wedges must be reported AS THAT PHASE."""
    import io

    import server

    def _phase_then_wedge(hb):
        import time as _time
        # the real hook over the supervisor's own stub Values, so the job
        # publishes exactly the way a worker does
        prev = builder.on_feature_tick
        builder.on_feature_tick = server._heartbeat_hook(hb, server._HB_IDX)
        try:
            builder._import_phase(builder.IMPORT_PHASE_CANONICALIZE)
            for _ in range(3):
                _time.sleep(0.1)
                builder.progress_tick(keep_index=True)
            _time.sleep(6.0)  # wedged
        finally:
            builder.on_feature_tick = prev
        return {"ok": True, "did": "should never be returned"}

    out = io.TextIOWrapper(io.BytesIO(), encoding="utf-8", write_through=True)
    res, _elapsed = _drive_run_stall(_phase_then_wedge, stall=1.0, stdout=out)
    logged = out.buffer.getvalue().decode("utf-8")
    assert res["error"]["code"] == "stalled", res
    assert "feature index -1" not in logged, \
        f"the reaper lost the phase it was reaping: {logged.strip()!r}"
    assert "feature index %d" % builder.IMPORT_PHASE_CANONICALIZE in logged, \
        f"got {logged.strip()!r}"
    print(f"{PASS} {logged.strip().splitlines()[0][:90]}…")


def _fake_binary_stl(ntri):
    """A binary STL header declaring `ntri` triangles, with the body zero-filled.
    The size identity (84 + 50n) is what makes it a VALID binary STL to every
    reader, and it is exactly what the estimate reads — no geometry needed."""
    import struct
    import tempfile

    fd, path = tempfile.mkstemp(suffix=".stl")
    with os.fdopen(fd, "wb") as fh:
        fh.write(b"\0" * 80 + struct.pack("<I", ntri))
        fh.truncate(84 + 50 * ntri)  # sparse: no 6 MB actually written
    return path


def _fake_meshes(ntri):
    """One fixture per mesh ENCODING, each holding exactly `ntri` triangles.

    The content is repeated boilerplate rather than real geometry: nothing here
    parses these, they are only counted, and repetition is what keeps a 60k-
    triangle fixture a single write() instead of a loop. Every encoding is
    deliberately at its COMPACT end (single-digit coordinates), because that is
    the end a bytes-per-triangle guess under-counts — which is the direction
    that reaps a healthy import.

    Returns [(label, path, fmt, ntri, slack)], where `slack` is how many counts
    over `ntri` the encoding is allowed to read: "<triangle" also matches each
    .model part's own <triangles> container element, so a 3MF is over by one
    PER PART. Over, never under."""
    import json as _json
    import struct
    import tempfile
    import zipfile

    d = tempfile.mkdtemp(prefix="sindri-mesh-enc-")
    out = []

    def _w(name, data, mode="wb"):
        p = os.path.join(d, name)
        with open(p, mode) as fh:
            fh.write(data)
        return p

    facet = (b"facet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\n"
             b"vertex 0 1 0\nendloop\nendfacet\n")
    out.append(("ascii STL, compact floats",
                _w("compact.stl", b"solid x\n" + facet * ntri + b"endsolid x\n"),
                "stl", ntri, 0))
    out.append(("OBJ, triangle faces",
                _w("tri.obj", b"v 0 0 0\n" * (ntri * 3) + b"f 1 2 3\n" * ntri),
                "obj", ntri, 0))
    # Blender's default export is QUADS: half as many `f` lines as triangles,
    # so a face-line count (which is what builder._peek_triangle_count does) is
    # exactly 0.5x here and the budget it buys is 0.25x.
    nquad = ntri // 2
    out.append(("OBJ, quad faces (fanned)",
                _w("quad.obj", b"v 0 0 0\n" * (nquad * 4) + b"f 1 2 3 4\n" * nquad),
                "obj", nquad * 2, 0))
    tri = b'<triangle v1="0" v2="1" v3="2"/>'

    def _mesh_part(n, oid=1):
        return (b'<?xml version="1.0"?><model><resources><object id="%d"><mesh>'
                % oid + b"<vertices/><triangles>" + tri * n
                + b"</triangles></mesh></object></resources></model>")

    p3 = os.path.join(d, "m.3mf")
    with zipfile.ZipFile(p3, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("3D/3dmodel.model", _mesh_part(ntri))
    out.append(("3MF", p3, "3mf", ntri, 1))
    # A Bambu Studio / Orca / PrusaSlicer PROJECT file, which is what a user
    # actually saves: the 3MF production extension puts each object in its own
    # part under 3D/Objects/, and 3D/3dmodel.model is left as a manifest of
    # <build><item> references holding ZERO triangles. Reading only the first
    # .model part therefore counts nothing at all (GH #49: the reporter's
    # 9,268-triangle file estimated 122 triangles and got the budget floor).
    half = ntri // 2
    pb = os.path.join(d, "bambu.3mf")
    with zipfile.ZipFile(pb, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("3D/3dmodel.model",
                   b'<?xml version="1.0"?><model><resources/><build>'
                   b'<item objectid="2"/><item objectid="3"/>'
                   b"</build></model>")
        z.writestr("3D/Objects/object_2.model", _mesh_part(half, 2))
        z.writestr("3D/Objects/object_3.model", _mesh_part(ntri - half, 3))
    out.append(("3MF, Bambu project (geometry in 3D/Objects)", pb, "3mf", ntri, 2))
    # A GLB's triangle count lives in its accessors, and the file itself can be
    # a few hundred bytes however dense the mesh is — which is why sizing it
    # from BYTES is hopeless rather than merely inaccurate.
    doc = _json.dumps({
        "asset": {"version": "2.0"},
        "accessors": [{"count": ntri * 3, "componentType": 5125, "type": "SCALAR"}],
        "meshes": [{"primitives": [{"indices": 0, "attributes": {"POSITION": 0}}]}],
        "nodes": [{"mesh": 0}],
        "scenes": [{"nodes": [0]}],
    }).encode("utf-8")
    doc += b" " * (-len(doc) % 4)  # glTF requires 4-byte chunk alignment
    glb = (b"glTF" + struct.pack("<II", 2, 12 + 8 + len(doc))
           + struct.pack("<I", len(doc)) + b"JSON" + doc)
    out.append(("GLB", _w("m.glb", glb), "glb", ntri, 0))
    out.append(("binary STL", _fake_binary_stl(ntri), "stl", ntri, 0))
    return d, out


def test_the_triangle_count_is_exact_for_every_mesh_encoding():
    """The budget must not depend on which exporter wrote the file.

    Before this, only a binary STL was counted; every other format was
    `size / bytes_per_triangle` against a table fitted to ONE exporter each
    ({stl: 250, 3mf: 75, obj: 55, glb: 40}). Measured on this machine at 50,188
    triangles from one plate: a `%g` ASCII STL is 131.2 B/tri (estimate 0.53x
    truth), a `%g` OBJ 39.6 against 55 (0.72x), an OCCT-written ASCII STL 289.0
    (1.16x). An estimate of 0.53x buys 0.28x of the budget, so the field
    report's own format one encoding over was still reaped.

    Asserted as the EFFECT — the budget each encoding is handed — and not only
    as the count, because the count is a means and the deadline is the thing
    that kills an import. `ntri` is above the floor on purpose: at a few hundred
    triangles every encoding returns the 90 s floor and the check passes
    vacuously."""
    import server

    ntri = 60_000
    honest = server._mesh_import_budget(ntri)
    assert honest > server._MESH_BUDGET_FLOOR, (
        "fixture is too small to be a witness: %d triangles is still on the "
        "%.0fs floor, where every encoding agrees" % (ntri, honest))
    d, fixtures = _fake_meshes(ntri)
    try:
        worst = 1e9
        for label, path, fmt, truth, slack in fixtures:
            got = server._mesh_triangle_estimate(path, fmt)
            # `slack` is the container-element tolerance the encoding earns:
            # "<triangle" also matches 3MF's own <triangles> element, once per
            # .model part. Over by that much, never under.
            assert truth <= got <= truth + slack, (
                "%s: counted %d triangles, not %d (%.2fx) — %.1f B/tri"
                % (label, got, truth, got / truth,
                   os.path.getsize(path) / truth))
            budget = server._mesh_import_budget(got)
            # Pinned BOTH ways: >= the honest budget is what stops a reap, and
            # <= the budget one triangle up is what stops "just multiply
            # everything by ten" passing as a fix. Together they say the
            # deadline does not depend on which exporter wrote the file.
            assert budget >= server._mesh_import_budget(truth), (
                "%s: handed a %.0fs deadline for a read that honestly needs "
                "%.0fs" % (label, budget, server._mesh_import_budget(truth)))
            assert budget <= server._mesh_import_budget(truth + slack), (
                "%s: %.0fs is more than the honest %.0fs — the watchdog is "
                "being softened, not fixed"
                % (label, budget, server._mesh_import_budget(truth)))
            worst = min(worst, budget / honest)
        print(f"{PASS} all {len(fixtures)} encodings counted exactly at "
              f"{ntri:,} tri; tightest budget {worst:.2f}x the honest one")
    finally:
        shutil.rmtree(d, ignore_errors=True)


def _multipart_3mf(path, per_part, items=None):
    """A production-extension 3MF: a manifest root plus one .model part per
    entry of `per_part` (its triangle count). `items` is the list of part
    numbers the root's <build> places (2 is the first part), defaulting to one
    item per part; each item names its part by `p:path`, as the extension
    requires."""
    import zipfile

    tri = b'<triangle v1="0" v2="1" v3="2"/>'
    ns = (b' xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"'
          b' xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"')
    oids = list(range(2, 2 + len(per_part))) if items is None else items
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("3D/3dmodel.model",
                   b'<?xml version="1.0"?><model' + ns + b'><resources/><build>'
                   + b"".join(b'<item objectid="%d" p:path="/3D/Objects/object_%d.model"/>' % (o, o)
                              for o in oids)
                   + b"</build></model>")
        for i, n in enumerate(per_part):
            z.writestr("3D/Objects/object_%d.model" % (i + 2),
                       b'<?xml version="1.0"?><model' + ns + b'><resources><object id="%d">'
                       % (i + 2) + b"<mesh><vertices/><triangles>" + tri * n
                       + b"</triangles></mesh></object></resources></model>")
    return path


def test_an_instanced_3mf_counts_what_gets_built():
    """Two things the multi-part count must not get wrong.

    INSTANCING. The 3MF production extension lets one part be PLACED several
    times by <build><item>. Those placements ARE counted, because each one is
    built: since 2027-01 the reader makes one body per placement
    (builder._3mf_placements), so a part placed twice is read, sewn and checked
    twice, and the deadline this number sizes has to cover that. (Before, the
    reader ignored the build and read every mesh once, and this count rightly
    did too.) The count is scan3mf.scan's, exact per object;
    test_3mf_placement.py checks it against what the reader builds.

    THE SCAN WINDOW. MAX_IMPORT_SCAN_BYTES is a budget for the WHOLE file, not
    for each part: a bomb split into 100 parts that are each under the window
    must still refuse. With the window shrunk to just over one part, the exact
    count has to give up and the estimate fall back to bytes rather than walk
    them all."""
    import tempfile

    import server

    d = tempfile.mkdtemp(prefix="sindri-3mf-parts-")
    real = server.MAX_IMPORT_SCAN_BYTES
    try:
        # one part, placed twice: 2,000 on disk and 4,000 built. Asserted
        # against the SAME part placed once, so the test fails if the
        # placements ever stop moving the number again.
        inst = _multipart_3mf(os.path.join(d, "instanced.3mf"), [2_000],
                              items=[2, 2])
        got = server._mesh_triangle_estimate(inst, "3mf")
        once = _multipart_3mf(os.path.join(d, "once.3mf"), [2_000], items=[2])
        plain = server._mesh_triangle_estimate(once, "3mf")
        assert plain == 2_000, plain
        assert got == 4_000, (
            "2 items placing 1 part of 2,000 triangles counted %d, want the "
            "4,000 that get built" % got)

        four = _multipart_3mf(os.path.join(d, "four.3mf"), [500] * 4)
        exact = server._mesh_triangle_estimate(four, "3mf")
        assert exact == 2_000, exact
        one_part_bytes = 500 * len(b'<triangle v1="0" v2="1" v3="2"/>')
        server.MAX_IMPORT_SCAN_BYTES = one_part_bytes + 512
        # The EXACT count is what the window governs, and giving up is the only
        # thing here that a per-part budget can break on its own. Asserted
        # BEFORE the estimate below: `capped > exact` also goes red when the
        # byte fallback breaks (a different hunk, in a different function), so
        # leading with it named the wrong cause — it reported "the scan window
        # is being spent PER PART" while the window was working perfectly.
        assert server._mesh_triangle_count(four, "3mf") is None, (
            "the scan window is being spent PER PART: four parts still counted "
            "exactly with a window that fits one")
        capped = server._mesh_triangle_estimate(four, "3mf")
        assert capped > exact, (
            "a given-up count must fall back to the byte estimate and err "
            "LONG: got %d against an exact %d — either the fallback is not "
            "summing every .model part, or it is not being reached"
            % (capped, exact))
    finally:
        server.MAX_IMPORT_SCAN_BYTES = real
        shutil.rmtree(d, ignore_errors=True)
    print(f"{PASS} an instanced 3MF counts the {got:,} triangles it actually "
          f"builds, and the scan window is spent across parts, not per part")


def test_an_uncountable_mesh_errs_LONG_rather_than_short():
    """What is left when the exact count cannot be had — and which way it leans.

    Two ways out of the count: the scan window runs out (a huge ASCII STL, a
    3MF whose .model is past MAX_IMPORT_SCAN_BYTES) or the file isn't shaped the
    way the format says. Both land on _MESH_BYTES_PER_TRI, and those constants
    are now the LOWEST plausible rate per format rather than the typical one, so
    the fallback over-counts. That direction is chosen: over-counting only makes
    a wedged worker sit longer (bounded by the clamp), under-counting destroys a
    working import with no recourse.

    The scan window is shrunk rather than a 64 MiB file written — the behaviour
    under test is what happens when the scan gives up, not the size at which it
    does."""
    import zipfile

    import server

    ntri = 60_000
    d, fixtures = _fake_meshes(ntri)
    real = server.MAX_IMPORT_SCAN_BYTES
    try:
        server.MAX_IMPORT_SCAN_BYTES = 4096  # every text fixture is past this
        for label, path, fmt, truth, _slack in fixtures:
            if fmt == "glb" or label == "binary STL":
                continue  # neither is scanned: both count from a header
            got = server._mesh_triangle_estimate(path, fmt)
            assert got >= truth, (
                "%s: the scan gave up and the fallback under-counted (%d vs %d) "
                "— a short deadline reaps a working import" % (label, got, truth))
    finally:
        server.MAX_IMPORT_SCAN_BYTES = real
        shutil.rmtree(d, ignore_errors=True)

    # ...and erring long cannot switch the watchdog off: a zip-bombed 3MF
    # declaring 80 MiB of XML is past the scan window, so it takes the byte
    # fallback, and the clamp still holds it to the cap's deadline.
    import tempfile
    fd, bomb = tempfile.mkstemp(suffix=".3mf")
    os.close(fd)
    try:
        with zipfile.ZipFile(bomb, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("3D/3dmodel.model", b"\0" * (80 * 1024 * 1024))
        n = server._mesh_triangle_estimate(bomb, "3mf")
        at_cap = server._mesh_import_budget(server.MAX_IMPORT_TRIANGLES)
        assert n > server.MAX_IMPORT_TRIANGLES, n
        assert server._mesh_import_budget(n) == at_cap, \
            "a hostile 3MF bought more than the cap's deadline"
        print(f"{PASS} an uncountable mesh over-counts (never under), and a "
              f"zip-bombed 3MF still lands on the {at_cap:.0f}s cap deadline")
    finally:
        os.unlink(bomb)


# Mesh-import cost, RE-MEASURED on THIS machine (AMD Ryzen 9 7900X, 24 threads,
# 2026-08-21) over a plate of 196-340 through-holes exported to 3MF at five
# densities, two full passes, with occt_smp.configure() called first exactly as
# the worker does. Harness: time every builder.on_feature_tick, run
# builder.import_geometry(), report the gaps.
#
# TWO numbers per density, because they are not the same quantity:
#
#   gap    the LONGEST stretch of the import with no heartbeat tick in it. This
#          is what the watchdog actually measures — _run_stall resets its clock
#          on every change of _HB (server.py, "if cur != last") and every
#          builder tick bumps _HB (_heartbeat_hook) — so this is the number the
#          budget has to clear, and it is what an honest budget is sized from.
#   total  the whole import, entry to return. The budget does not have to clear
#          this; it is asserted against anyway, because a guard that only holds
#          while the ticks hold is a guard resting on another guard, and a
#          mesh import ticks 533-1169 times where it used to tick zero.
#
#      ntri        gap s          total s
#     50,188    11.6 / 11.7     43.8 / 43.4
#     73,708    20.2 / 18.7     83.2 / 81.0
#     83,900    22.8 / 22.6     95.4 / 94.0
#    123,704    46.8 / 45.7    164.9 / 162.1
#    145,532    62.4 / 62.5    210.2 / 209.8
#
# Repeats agree within 3%. The ENCODING was then varied at two of those
# densities, same triangles, same plate — and it does move the cost, though far
# less than the count does:
#
#    123,704   ascii STL 45.1 / 161.3    3MF 46.8 / 164.9
#              OBJ       55.5 / 188.6    GLB 63.5 / 206.9
#                                 binary STL 63.7 / 214.4
#     50,188   ascii STL 11.2 /  42.6    3MF 11.6 /  43.8
#              OBJ       11.2 /  42.8    GLB 11.3 /  43.3
#                                 binary STL 11.6 /  43.4
#
# so the spread across encodings is 1.0x at 50k and 1.33x at 124k, all of it in
# the shared sew + unify + refacet path rather than the parse. The figures the
# table below holds are the WORST seen at each density across every pass AND
# every encoding — 123,704 therefore carries binary STL's 63.7 / 214.4, not
# 3MF's. 73,708 / 83,900 / 145,532 were measured as 3MF only, so if they carry
# the same 1.33x they are optimistic by that much; the margins are wide enough
# to say so out loud rather than pad the numbers.
#
# WHY THE PREVIOUS TABLE WAS REPLACED: it recorded ONE number per density and
# called it "the read", on the premise that a mesh import was "one blocking
# lib3mf call, no loop to tick inside". That premise is no longer true —
# _import_phase publishes and _refacet_clean ticks from inside its loops (see
# test_refacet_ticks_from_inside_its_loops) — so the single number it held was
# neither of the two above, and the ratio computed from it was not the
# watchdog's margin. Its 124,668 -> 169.8 s entry matches the 3MF TOTAL measured
# here at 123,704 (164.9 s) almost exactly; its 50,188 -> 19.4 s matches
# neither column.
#
# WHAT THIS TABLE IS: a regression guard on _MESH_READ_DIV, _MESH_BUDGET_HEADROOM
# and _MESH_BUDGET_FLOOR. Nothing in this suite times a real import, and nothing
# here should be cited as proof that field f3b9c287 is closed — it is a
# machine-speed measurement with a date on it, and a slower box or a slower
# lib3mf moves the reads while leaving the suite green. What it can catch is
# someone tightening the constants past what this machine measured.
_MEASURED_IMPORT = {
    50_188: (11.7, 43.8),
    73_708: (20.2, 83.2),
    83_900: (22.8, 95.4),
    123_704: (63.7, 214.4),
    145_532: (62.5, 210.2),
}
_MEASURED_TOTAL = {n: t for n, (_g, t) in _MEASURED_IMPORT.items()}


def test_a_mesh_import_is_budgeted_by_triangles_not_bytes():
    """The reaped import, in numbers. A 123,704-triangle binary STL is 5.90 MiB,
    so the byte formula gave it 90 s for an import measured at 214.4 s total
    here, with a 63.7 s silent stretch inside it."""
    import server

    ntri = 123_704
    gap, total = _MEASURED_IMPORT[ntri]
    path = _fake_binary_stl(ntri)
    try:
        assert server._mesh_triangle_estimate(path, "stl") == ntri, \
            "a binary STL's count is in its header — it must be exact, not estimated"
        n = server._mesh_triangle_estimate(path, "stl")
        budget = server._mesh_import_budget(n)
        old = max(90.0, 60.0 + 1.5 * (os.path.getsize(path) / (1024 * 1024)))
        assert old < total, \
            f"precondition: the old budget was under the import ({old:.0f}s)"
        assert budget > 2 * total, \
            f"budget {budget:.0f}s leaves no room over the measured import"

        # A format with no mesh in it must fall through to the byte budget
        # rather than being handed a triangle count of nowhere.
        assert server._mesh_triangle_estimate(path, "step") == 0
        assert server._mesh_triangle_estimate("/no/such/file.stl", "stl") == 0
        print(f"{PASS} {ntri:,} tri: budget {budget:.0f}s vs the old {old:.0f}s "
              f"(measured {total:.0f}s total, {gap:.0f}s silent)")
    finally:
        os.unlink(path)


def test_the_budget_clears_every_import_measured_across_the_range():
    """The whole accepted range, not one point, and against BOTH quantities.

    `gap` is the honest comparison: it is the longest tick-free stretch, which
    is the only thing _run_stall can reap on. `total` is the pessimistic one —
    what the deadline would have to cover if the ~1,000 ticks a mesh import now
    publishes were ever lost — and 2x is asserted against THAT, so the guard
    does not quietly depend on the tick coverage a different test owns.

    Asserted on the helper's RETURN VALUE. The version of this check that
    matched a source substring could not survive the retune it was guarding.

    This proves the constants still clear what this machine measured on
    2026-08-21. It does not prove an import cannot be reaped: nothing here times
    a real read, so a slower box, a slower lib3mf or a mesh whose SHAPE costs
    more at the same triangle count moves the reads with the suite still
    green. That is what the headroom in _mesh_import_budget is for, and why the
    margins are printed rather than merely checked."""
    import server

    worst_total, worst_gap = 0.0, 0.0
    for ntri, (gap, total) in sorted(_MEASURED_IMPORT.items()):
        budget = server._mesh_import_budget(ntri)
        assert budget >= 2 * total, (
            "%d tri: budget %.0fs against a %.0fs measured import — under 2x, so "
            "a slower machine loses it" % (ntri, budget, total))
        worst_total = max(worst_total, total / budget)
        worst_gap = max(worst_gap, gap / budget)
    # ...and the range does not stop at the largest fixture: the cap is what a
    # user's file is actually allowed to reach.
    at_cap = server._mesh_import_budget(server.MAX_IMPORT_TRIANGLES)
    assert at_cap > 2 * max(_MEASURED_TOTAL.values()), \
        f"the budget at the cap ({at_cap:.0f}s) is under 2x the slowest import seen"
    assert at_cap == max(server._mesh_import_budget(n)
                         for n in (100_000, 149_999, server.MAX_IMPORT_TRIANGLES)), \
        "the budget must be monotone in the triangle count"
    print(f"{PASS} every measured import clears 2x total "
          f"(tightest {1 / worst_total:.1f}x) and {1 / worst_gap:.0f}x its silent "
          f"stretch; {at_cap:.0f}s at the {server.MAX_IMPORT_TRIANGLES:,} cap "
          f"= how long a WEDGED worker sits")


def test_the_import_budget_cannot_be_talked_into_infinity():
    """`_ntri` comes from a file that may be hostile: a 3MF whose .model
    declares a gigabyte of uncompressed XML would otherwise buy an unbounded
    stall budget, i.e. switch the watchdog off. The clamp is what stops that, and
    it must not clip a legitimate MAX_IMPORT_TRIANGLES import.

    By VALUE, not by source substring. The previous version of this asserted the
    formula's exact text, which meant any retune — including the one this test
    exists to keep honest — failed it for a non-behavioural reason."""
    import server

    assert server.MAX_IMPORT_TRIANGLES == builder.MAX_IMPORT_TRIANGLES, (
        "server mirrors the cap rather than importing builder; the two have "
        "drifted (%d vs %d)"
        % (server.MAX_IMPORT_TRIANGLES, builder.MAX_IMPORT_TRIANGLES))
    assert server.MAX_IMPORT_SCAN_BYTES == builder.MAX_IMPORT_SCAN_BYTES, (
        "server mirrors the scan window too — the two have drifted "
        "(%d vs %d)"
        % (server.MAX_IMPORT_SCAN_BYTES, builder.MAX_IMPORT_SCAN_BYTES))

    at_cap = server._mesh_import_budget(server.MAX_IMPORT_TRIANGLES)
    # A declared count past the cap buys NOTHING: the worker refuses that file
    # before it reads a byte, so the budget for it is the cap's budget.
    for absurd in (server.MAX_IMPORT_TRIANGLES + 1, 14_000_000, 2 ** 62):
        assert server._mesh_import_budget(absurd) == at_cap, \
            f"{absurd:,} declared triangles bought a longer stall budget"
    # A legitimate large import is not clipped: the cap's budget must still be
    # the honest deadline for a 150k-triangle read, not a shorter round number.
    assert at_cap > 2 * max(_MEASURED_TOTAL.values()), \
        f"the clamp now clips a legitimate {server.MAX_IMPORT_TRIANGLES:,}-tri import"
    # ...and nothing pathological gets a budget of zero at the bottom.
    for silly in (0, -1, 1):
        assert server._mesh_import_budget(silly) == 90.0, silly
    print(f"{PASS} budget at the {server.MAX_IMPORT_TRIANGLES:,} cap "
          f"{at_cap:.0f}s, and a hostile count buys no more")


# --- what the status frame says while a feature builds ----------------------
#
# Field report a0a76571 (0.1.193): "the meshing never finishes" on a document
# where nothing was meshing — a chamfer was building. Two facts made the status
# frame lie about it. The tick fires AFTER a feature, so the feature actually
# running is never the one named; and when the whole prefix comes out of the
# cache (start == len - 1, the shape of every "add one feature" edit) the loop
# ticks nothing at all until the new feature completes. What went on the wire for
# that whole wait was the PREVIOUS job's leftover index, because nothing cleared
# it at job start. -1/-1/-1 renders as "meshing…" at 0%.


def test_the_running_feature_is_named_while_it_runs():
    """The index published DURING feature i names feature i.

    Read from inside a feature handler, which is the only place that can see what
    a status frame sent at that moment would have carried — asserting on the
    ticks afterwards would pass just as happily with every one of them a feature
    late."""
    import server

    hb, hb_idx = _StubValue(0), _StubValue(-1)  # -1: what the last job left
    doc = {"parameters": {}, "features": [
        {"id": "b1", "type": "box", "length": 10, "width": 10, "height": 10},
        {"id": "b2", "type": "box", "length": 12, "width": 12, "height": 12},
    ]}
    seen = []
    real = builder._FEATURE_HANDLERS["box"]

    def _spy(f, ctx):
        seen.append(hb_idx.value)
        return real(f, ctx)

    prev = builder.on_feature_tick
    builder.on_feature_tick = server._heartbeat_hook(hb, hb_idx)
    builder._FEATURE_HANDLERS["box"] = _spy
    try:
        _part, err, _bodies = builder.rebuild(doc)
    finally:
        builder._FEATURE_HANDLERS["box"] = real
        builder.on_feature_tick = prev
    assert not err, err
    assert seen == [0, 1], (
        "the status frame named %r while features 0 and 1 were building — a slow "
        "feature is reported as the one before it, and the first feature of a job "
        "as -1, which the timeline renders as 'meshing...' at 0%%" % (seen,))
    print(f"{PASS} the running feature is published before it runs, not after")


def test_a_boolean_inside_a_feature_keeps_it_named():
    """The index published while a Cut's boolean runs is still the Cut's.

    Field reports 2b166733 and 552af121: the worker died in the boolean of an
    extrude Cut, and the death was logged as "feature/phase index -1". The
    boolean helpers tick once per body with a plain `progress_tick()`, which
    publishes -1 ("no feature is building") over the index the feature had
    announced. -1 names nothing, so the server could not build the document
    again without the one feature: the whole rebuild was refused, again on
    every try, where a Combine (which has no such tick) lost only itself.

    Read at the moment of the boolean, through the REAL hook: that value is
    what a death there leaves behind for server._run_stall to read. The same
    goes for the face attribution after the handler. And once the features are
    done a tick must say -1 again, or the meshing that follows is reported as
    the last feature (and a death in it blamed on that feature)."""
    import server

    hb, hb_idx = _StubValue(0), _StubValue(-1)
    doc = {"parameters": {}, "features": [
        {"id": "b", "type": "box", "length": 40, "width": 20, "height": 5},
        {"id": "h", "type": "sketch", "plane": "XY",
         "entities": [{"type": "circle", "radius": 2, "x": 0, "y": 0}]},
        {"id": "c", "type": "extrude", "sketch": "h", "distance": 5, "operation": "cut"},
    ]}
    in_bool, in_owners = [], []
    real_bool, real_owners = builder._serial_bool, builder._update_owners

    def _bool_spy(*a, **k):
        in_bool.append(hb_idx.value)
        return real_bool(*a, **k)

    def _owners_spy(f, *a, **k):
        real_owners(f, *a, **k)
        if f.get("id") == "c":
            in_owners.append(hb_idx.value)  # after its per-body ticks

    prev = builder.on_feature_tick
    builder.on_feature_tick = server._heartbeat_hook(hb, hb_idx)
    builder._serial_bool, builder._update_owners = _bool_spy, _owners_spy
    try:
        _part, err, bodies = builder.rebuild(doc)
        after_features = hb_idx.value
        builder.progress_tick()  # what the meshing after a rebuild publishes
        while_meshing = hb_idx.value
    finally:
        builder._serial_bool, builder._update_owners = real_bool, real_owners
        builder.on_feature_tick = prev
    assert not err, err
    assert in_bool == [2], (
        "the heartbeat named feature index %r while the Cut at index 2 ran its boolean: "
        "a kernel crash there is reported as a crash in nothing, and the whole rebuild "
        "is refused instead of that one feature" % (in_bool,))
    assert in_owners == [2], (
        "after the Cut's face attribution the heartbeat named %r, not 2" % (in_owners,))
    assert after_features == -1 and while_meshing == -1, (
        "after the last feature the heartbeat still named feature %r / %r: the meshing "
        "would be shown, and blamed, as that feature" % (after_features, while_meshing))
    print(f"{PASS} a Cut's boolean and face attribution keep its index; meshing says -1 again")


def test_a_job_starts_from_nothing_in_progress():
    """A job inherits no progress from the job before it.

    The worker is reused, so a read-only op — or a rebuild whose whole prefix
    came out of the cache and therefore ticks only at the end — published the
    LAST job's feature index and mesh counts for its entire duration."""
    import server

    saved = (server._HB, server._HB_IDX, server._HB_MESH, server._HB_MESH_TOTAL)
    hb, hb_idx = _StubValue(0), _StubValue(7)  # 7: the last job's last feature
    mesh, mesh_total = _StubValue(4), _StubValue(4)
    server._HB, server._HB_IDX = hb, hb_idx
    server._HB_MESH, server._HB_MESH_TOTAL = mesh, mesh_total
    try:
        # what a status frame sent at any point during the job would carry
        during = server._job_entry(
            lambda: (hb_idx.value, mesh.value, mesh_total.value))
    finally:
        server._HB, server._HB_IDX, server._HB_MESH, server._HB_MESH_TOTAL = saved
    assert during == (-1, -1, -1), (
        "a job that publishes nothing of its own reported %r — the previous job's "
        "progress, presented as this one's" % (during,))
    print(f"{PASS} every job starts from 'nothing in progress'")


# --- the fillet/chamfer hang probe -----------------------------------------
#
# Same report, the other half of "never finishes". The probe used to start a
# whole interpreter (~1.7 s here, several times that on a cold Windows box) once
# per SIZE, blocking silently for up to _BLEND_PROBE_TIMEOUT. So a drag or a
# retype paid a fresh start per value, and a slow one told the supervisor
# nothing — which reaps a worker whose heartbeat has not moved for 60 seconds,
# and reports it as "one operation stalled over 60 seconds".


class _EchoChild:
    """Swap the probe's warm child for a tiny REAL one that answers every recipe
    after `delay` seconds, counting the recipes asked and the processes started.
    Real pipes and threads, so a parent that reads before it writes deadlocks
    here exactly as it would against the real child."""

    def __init__(self, delay=0.0):
        self.delay = delay
        self.n = 0  # recipes asked
        self.spawns = 0

    def __enter__(self):
        import subprocess

        self._sp, self._popen = subprocess, subprocess.Popen
        self._ask, self._cmd, self._tick = (
            builder._blend_probe_ask, builder._BLEND_PROBE_CHILD_CMD, builder._BLEND_PROBE_TICK)
        outer = self

        class _Counting(self._popen):
            def __init__(self, *a, **k):
                outer.spawns += 1
                super().__init__(*a, **k)

        def _counting_ask(recipe, *a, **k):
            outer.n += 1
            return outer._ask(recipe, *a, **k)

        builder._blend_probe_discard(kill=True)
        builder._BLEND_PROBE_CHILD_CMD = [sys.executable, "-c", (
            "import json, sys, time\n"
            "print(json.dumps({'ready': True}), flush=True)\n"
            "for line in sys.stdin:\n"
            f"    time.sleep({self.delay})\n"
            "    print(json.dumps({'id': json.loads(line)['id'], 'blend': True}), flush=True)\n")]
        builder._BLEND_PROBE_TICK = 0.05
        builder._blend_probe_ask = _counting_ask
        subprocess.Popen = _Counting
        return self

    def __exit__(self, *_exc):
        self._sp.Popen = self._popen
        builder._blend_probe_discard(kill=True)
        builder._blend_probe_ask = self._ask
        builder._BLEND_PROBE_CHILD_CMD, builder._BLEND_PROBE_TICK = self._cmd, self._tick
        return False


def _probe_fixture():
    from build123d import Box

    part = Box(20, 20, 10)
    builder._BLEND_PROBE_CACHE.clear()
    builder._blend_probe_discard(kill=True)
    return part, list(part.edges())[:1]


def test_a_blend_probe_costs_one_fork_for_every_size_under_it():
    """Three descending sizes on one edge set: one probe, not three.

    A blend that COMPLETED at 2 mm completes at 0.5 mm — shrinking it cannot
    invent a hang — so the pass covers everything below it. That is the whole
    cost during a drag, and the reason the viewport lagged so far behind the
    typed number that changing it looked like it did nothing."""
    part, edges = _probe_fixture()
    with _EchoChild() as child:
        for size in (2.0, 1.0, 0.5):
            assert builder._probe_blend(part, edges, "chamfer", size), size
        assert child.n == 1, \
            f"{child.n} probes for three descending sizes — one per keystroke of a retype"
        # ...and a LARGER size is a question the pass did not answer, so it is asked.
        builder._probe_blend(part, edges, "chamfer", 4.0)
        assert child.n == 2, "a size above the one that passed was never probed"
    assert child.spawns == 1, f"{child.spawns} child processes for two probes: the child is not kept warm"
    print(f"{PASS} one probe covers every smaller size; a larger one still probes")


def test_a_slow_blend_probe_keeps_publishing_liveness():
    """A probe that takes several seconds must not look like a wedged worker."""
    part, edges = _probe_fixture()
    with _EchoChild(delay=0.5), _Ticks() as t:
        builder._probe_blend(part, edges, "fillet", 3.0)
    assert t.n >= 2, \
        f"a probe spanning several wait slices published {t.n} ticks — silence is what gets reaped"
    assert all(i == builder.HB_KEEP_INDEX for i in t.index), (
        "a probe's liveness tick overwrote the name of the feature that owns it "
        f"(indices {t.index})")
    print(f"{PASS} a slow probe ticks {t.n}x and leaves the feature named")


# --- the debris sweep a Combine runs ----------------------------------------
#
# Field report 9728490b (0.1.229): "Geometry engine stopped" at a Combine that
# joined 135 small ribs onto a knob. Replayed, the join itself took seconds; the
# 93 s silence was `_drop_debris` measuring each of 66 floating pieces against a
# 730-face body, about 1.1 s per BRepExtrema_DistShapeShape and not one tick
# between them, so the stall watchdog recycled the worker every retry.


def test_the_debris_sweep_ticks_before_every_distance():
    """A Combine whose tools float just off the target: the heartbeat must move
    before EVERY distance the debris sweep measures.

    Driven through a real rebuild and the REAL worker hook, so this observes the
    counter the watchdog reads. The oracle is the counter at each distance call,
    not a wall clock: on a small fixture each call takes milliseconds and a time
    bar would pass with the loop completely silent."""
    import OCP.BRepExtrema as brep_extrema

    import server

    n = 30
    # 0.5 mm square pins standing 0.01 mm above a 40x40x10 box: each pin is far
    # under 0.1% of the box and clear of it, so the sweep measures every one
    ribs = [{"type": "rectangle", "width": 0.5, "height": 0.5,
             "x": -15 + 6 * (i % 6), "y": -15 + 6 * (i // 6)} for i in range(n)]
    doc = {"parameters": {}, "features": [
        {"id": "s0", "type": "sketch", "plane": "XY",
         "entities": [{"type": "rectangle", "width": 40, "height": 40}]},
        {"id": "e0", "type": "extrude", "sketch": "s0", "distance": 10, "operation": "new"},
        {"id": "s1", "type": "sketch",
         "plane": {"origin": [0, 0, 10.01], "normal": [0, 0, 1], "xdir": [1, 0, 0]},
         "entities": ribs},
        {"id": "e1", "type": "extrude", "sketch": "s1", "distance": 0.5, "operation": "new"},
        {"id": "j", "type": "combine", "operation": "join", "target": "body1",
         "tools": ["body2"]},
    ]}

    hb, hb_idx = _StubValue(0), _StubValue(-1)
    at_distance = []
    real = brep_extrema.BRepExtrema_DistShapeShape

    def _spy(*args):
        at_distance.append(hb.value)
        return real(*args)

    prev = builder.on_feature_tick
    builder.on_feature_tick = server._heartbeat_hook(hb, hb_idx)
    brep_extrema.BRepExtrema_DistShapeShape = _spy
    try:
        _part, err, _bodies = builder.rebuild(doc)
    finally:
        brep_extrema.BRepExtrema_DistShapeShape = real
        builder.on_feature_tick = prev
    assert not err, err

    # Precondition: the sweep really measured every pin. Fewer calls would mean
    # the fixture stopped exercising the loop, and the check below would pass
    # over a loop that never ran.
    assert len(at_distance) >= n, (
        f"the debris sweep measured {len(at_distance)} pieces, want at least {n}")
    silent = sum(1 for a, b in zip(at_distance, at_distance[1:]) if b == a)
    assert silent == 0, (
        f"{silent} of {len(at_distance) - 1} consecutive distance calls ran with no "
        f"heartbeat between them; at ~1 s each against a detailed body, the "
        f"watchdog reaps the worker mid-Combine")
    print(f"{PASS} the debris sweep ticks before each of its "
          f"{len(at_distance)} distance calls")


def _quiet_job(hb):
    """Ticks, then goes quiet for 3 s and FINISHES: a slow step, not a wedged one."""
    import time as _time
    for _ in range(3):
        _time.sleep(0.1)
        hb.value += 1
    _time.sleep(3.0)
    return {"ok": True, "did": "slow step"}


def test_a_quiet_step_with_the_app_watching_is_left_to_the_user():
    """Field report 6ddd01dc: a Mirror that is one 36 s boolean (90+ s on the
    reporter's 2012 CPU) was reaped at the limit on every retry, so the model
    never built again. With the app listening, past the limit is the user's call
    (Cancel), not the reaper's: the step finishes, the frames past the limit say
    how long it has been quiet, and the pool is never recycled."""
    frames = []

    async def listener(idx, meshed=-1, mesh_total=-1, stalled=0):
        frames.append(stalled)

    res, elapsed = _drive_run_stall(_quiet_job, stall=1.0, on_progress=listener)
    assert res.get("did") == "slow step", f"a step the app was watching was reaped: {res}"
    assert elapsed >= 3.0, f"returned at {elapsed:.2f}s, before the step could finish"
    assert _RECYCLES == [], f"the pool was recycled under a watching app: {_RECYCLES}"
    past = [s for s in frames if s > 0]
    assert past, f"no frame told the app it was past the limit: {frames}"
    assert all(s >= 1 for s in past), frames
    print(f"{PASS} a quiet step under a watching app ran {elapsed:.1f}s and finished; "
          f"{len(past)} frame(s) said stalled, last {past[-1]}s")


def test_a_measure_sends_frames_and_is_still_reaped_when_it_wedges():
    """massProperties, with the callback and options its op really installs,
    driven through the real supervision loop. Its callback had no `stalled`
    keyword, so every call raised inside _run_stall and no `measuring` frame was
    ever sent. Once frames do arrive the app counts as listening, and nothing
    there asks "wait, or Stop?" about a measure: a wedged one must still be
    reaped, or it holds the only worker for good."""
    import asyncio
    import json

    import server

    class _Ws:
        def __init__(self):
            self.frames = []

        async def send(self, raw):
            self.frames.append(json.loads(raw))

    ws, installed = _Ws(), {}

    async def _capture(_loop, fn, *_args, **kw):
        installed.update(kw, fn=fn)
        return {"bodies": []}

    real = server._run_stall
    server._run_stall = _capture
    try:
        req = {"id": "m1", "op": "massProperties", "document": {"parameters": {}, "features": []}}
        asyncio.run(server._dispatch(ws, None, req, "m1", "massProperties"))
    finally:
        server._run_stall = real
    assert installed.pop("fn") is server._mass_properties_job, installed
    assert "stall" not in installed, "a measure runs under the default stall limit"
    ws.frames.clear()  # the reply; only progress frames from here on

    res, elapsed = _drive_run_stall(_stalling_job, stall=1.0, **installed)
    assert ws.frames, "no measuring frame was sent"
    assert all(f == {"id": "m1", "status": "measuring", "feature": -1} for f in ws.frames), ws.frames
    assert "stalled" in (res.get("error") or {}).get("message", ""), f"never reaped: {res}"
    assert elapsed < 4.0, f"reaped at {elapsed:.2f}s, should be ~1s"
    assert _RECYCLES == ["kill", "new"], _RECYCLES
    print(f"{PASS} a measure sent {len(ws.frames)} frames and was reaped at {elapsed:.1f}s")


def test_a_quiet_step_is_reaped_when_the_app_is_gone():
    """The wait is only safe while somebody can press Cancel. A progress frame
    that cannot be delivered (the app closed, the socket dropped) brings the
    reaper back, or a wedged call would hold the only worker forever."""
    async def gone(idx, meshed=-1, mesh_total=-1, stalled=0):
        raise ConnectionError("the app closed its socket")

    res, elapsed = _drive_run_stall(_stalling_job, stall=1.0, on_progress=gone)
    assert (res.get("error") or {}).get("code") == "stalled", res
    assert elapsed < 4.0, f"reaped at {elapsed:.2f}s, should be ~1s"
    assert _RECYCLES[:2] == ["kill", "new"], _RECYCLES
    print(f"{PASS} with no app to ask, a quiet step is reaped at {elapsed:.1f}s")


def test_a_reaped_stall_names_its_step():
    """The status bar read "⚠ : the geometry engine stopped responding", naming
    nothing (6ddd01dc): a stall carried no feature. It carries the heartbeat's
    index now, and _crash_feature turns that into the step's id, keeping the
    stall's own code and words (it is not a crash)."""
    import server
    res, _ = _drive_run_stall(_stalling_job, stall=1.0)
    err = res["error"]
    assert "feature_index" in err, f"a stall must say which step it was on: {err}"
    doc = {"features": [{"id": "f1", "type": "sketch"}, {"id": "f119", "type": "mirror"}]}
    named = server._crash_feature({"error": {**err, "feature_index": 1}}, doc)["error"]
    assert named.get("feature_id") == "f119", named
    assert named.get("code") == "stalled", named
    assert "crashed" not in named["message"], f"a stall was reworded as a crash: {named}"
    print(f"{PASS} a reaped stall names step {named['feature_id']} and stays a stall")


def test_the_building_frame_names_the_step_past_the_limit():
    """The index counts the document SENT (no suppressed, no rolled-back
    features), so it is not the timeline step; the frame carries the id."""
    import asyncio
    import json as _json
    import server

    sent = []

    class _WS:
        async def send(self, raw):
            sent.append(_json.loads(raw))

    doc = {"features": [{"id": "f1", "type": "sketch"}, {"id": "f119", "type": "mirror"}]}
    send = server._building_frame(_WS(), "r1", doc)
    asyncio.run(send(1, -1, -1))
    asyncio.run(send(1, -1, -1, stalled=181))
    asyncio.run(send(7, -1, -1, stalled=200))  # out of range: no id, still a frame
    assert "stalled" not in sent[0] and "featureId" not in sent[0], sent[0]
    assert sent[1]["stalled"] == 181 and sent[1]["featureId"] == "f119", sent[1]
    assert sent[2]["stalled"] == 200 and "featureId" not in sent[2], sent[2]
    print(f"{PASS} the frame past the limit carries stalled={sent[1]['stalled']} and featureId={sent[1]['featureId']}")


if __name__ == "__main__":
    print("heartbeat ticks (stall watchdog)")
    test_export_mesh_ticks_on_every_tier()
    test_interference_sweep_ticks_per_row()
    test_interference_sweep_ticks_around_each_boolean()
    test_checkpoint_write_ticks_per_body()
    test_tick_hook_is_restored()
    test_progress_tick_survives_a_broken_hook()
    test_long_but_ticking_work_is_never_reaped()
    test_silent_work_is_reaped_with_a_stalled_message()
    test_a_quiet_step_with_the_app_watching_is_left_to_the_user()
    test_a_measure_sends_frames_and_is_still_reaped_when_it_wedges()
    test_a_quiet_step_is_reaped_when_the_app_is_gone()
    test_a_reaped_stall_names_its_step()
    test_the_building_frame_names_the_step_past_the_limit()
    test_a_job_queued_behind_the_warmup_is_not_reaped()
    test_a_wedged_job_is_still_reaped_once_the_worker_is_up()
    test_a_diagnostic_that_raises_cannot_skip_the_pool_recycle()
    test_the_reaper_logs_when_its_stdout_can_take_it()
    test_the_stall_line_survives_a_failed_pool_rebuild()
    test_a_worker_that_dies_mid_job_says_so_in_the_log()
    test_a_cancel_that_kills_the_worker_is_not_logged_as_a_death()
    test_the_death_line_can_never_cost_the_recycle()
    test_a_worker_killed_for_another_op_blames_no_feature()
    test_every_path_that_meets_a_dead_worker_logs_it()
    test_server_relaxes_its_own_stdio_error_handler()
    test_the_long_mesh_passes_tick_from_inside_their_loops()
    test_the_fitter_never_goes_quiet_for_a_second()
    test_the_fitter_ticks_per_body_on_a_plate_of_small_parts()
    test_a_liveness_tick_leaves_the_running_phase_named()
    test_the_stall_line_names_the_phase_it_reaped()
    test_a_mesh_import_is_budgeted_by_triangles_not_bytes()
    test_the_triangle_count_is_exact_for_every_mesh_encoding()
    test_an_instanced_3mf_counts_what_gets_built()
    test_an_uncountable_mesh_errs_LONG_rather_than_short()
    test_the_budget_clears_every_import_measured_across_the_range()
    test_the_import_budget_cannot_be_talked_into_infinity()
    test_the_document_ops_no_longer_use_a_wall_clock()
    test_the_running_feature_is_named_while_it_runs()
    test_a_boolean_inside_a_feature_keeps_it_named()
    test_a_job_starts_from_nothing_in_progress()
    test_a_blend_probe_costs_one_fork_for_every_size_under_it()
    test_a_slow_blend_probe_keeps_publishing_liveness()
    test_the_debris_sweep_ticks_before_every_distance()
    print("all heartbeat tests passed")
