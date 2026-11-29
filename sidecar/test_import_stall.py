"""A stalled import asks "wait, or Stop?" instead of being reaped at its budget.

Thomas, 2026-11-21: an import that goes quiet past its stall budget used to be
killed there (the M2a fix round put the reap back because the app had no
question to ask for an import). A build already asks: past the limit its frames
carry `stalled` and the app shows "wait, or Stop?". The import now does the
same, through the same `_run_stall`, and its frames say which file and how much
a Wait buys:

- the frame past the budget carries `stalled` (seconds quiet), `name` (the
  file) and `wait` (the seconds the `wait` control op grants);
- `{"op": "wait", "target": <id>}` is answered on the read path (the import
  holds the lock) and buys exactly `wait` seconds: until then no frame carries
  `stalled`, so the question comes down, and it is asked again if the import is
  still quiet afterwards;
- Stop is the cancel op: the reply is `cancelled`, the worker is gone, and the
  same file imports again on the fresh pool;
- with nobody to ask (a frame cannot be delivered), the reap at the budget
  stays.

Everything here enters where the app enters: a websocket to the real `handle`,
a real spawn worker pool with the real heartbeat, and the real `_import_job` on
a real STL. The only stand-ins are a silent sleep inside the CHECK phase (the
shape of one long OCCT call that cannot tick, done in the worker by wrapping
`builder._import_phase`), and a 2 s budget with a 4 s extension so the test
runs in seconds instead of the product's minutes.

Run: `.venv/bin/python test_import_stall.py` from sidecar/ (a free ephemeral port unless
SINDRI_SIDECAR_PORT says otherwise).
"""
import asyncio
import json
import multiprocessing as mp
import os
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _testport  # noqa: E402,F401  (free port, never the live 8765)

PASS = "PASS"
BUDGET = 2.0
WAIT = 4.0


def _slow_import(path, fmt):
    """Worker: the real `_import_job`, with one silent sleep in the CHECK phase.

    The phase is published first (so the heartbeat names it), then the worker
    sleeps without a tick, which is what one long native call looks like from
    the supervisor. The sleep length is read from `quiet` beside the file (the
    worker is spawned once, so its environment cannot carry a per-test value),
    and the worker writes its pid to `worker.pid` there."""
    import builder
    import server

    here = os.path.dirname(path)
    with open(os.path.join(here, "quiet")) as fh:
        quiet = float(fh.read())
    pidfile = os.path.join(here, "worker.pid")
    real = builder._import_phase
    done = []

    def slow(code):
        real(code)
        if code == builder.IMPORT_PHASE_CHECK and not done:
            done.append(True)
            with open(pidfile, "w") as fh:
                fh.write(str(os.getpid()))
            time.sleep(quiet)

    builder._import_phase = slow
    try:
        return server._import_job(path, fmt)
    finally:
        builder._import_phase = real


def _ticking_import(path, fmt):
    """Worker: the real `_import_job`, with a long CHECK phase that ticks.

    Doug's case (a 4 to 7 minute import on a slow laptop): long in total, many
    times the budget, but never quiet for a whole budget at a time. `quiet`
    beside the file holds the total seconds; the tick comes every 0.5 s, well
    under the 2 s budget, as the gate's loops tick well under a real one (its
    widest measured gap is under 1 s against budgets of 90 s and more)."""
    import builder
    import server

    with open(os.path.join(os.path.dirname(path), "quiet")) as fh:
        total = float(fh.read())
    real = builder._import_phase
    done = []

    def slow(code):
        real(code)
        if code == builder.IMPORT_PHASE_CHECK and not done:
            done.append(True)
            t_end = time.monotonic() + total
            while time.monotonic() < t_end:
                time.sleep(0.5)
                builder.progress_tick(keep_index=True)

    builder._import_phase = slow
    try:
        return server._import_job(path, fmt)
    finally:
        builder._import_phase = real


def _quiet(stl, seconds):
    with open(os.path.join(os.path.dirname(stl), "quiet"), "w") as fh:
        fh.write(str(seconds))


def _box_stl():
    from build123d import Box
    from mesh_writers import write_stl
    from tessellate import tessellate

    path = os.path.join(tempfile.mkdtemp(prefix="stall-"), "box.stl")
    positions, indices, _ids = tessellate(Box(10, 10, 10), tolerance=0.1)
    write_stl(positions, indices, path)
    return path


def _setup_server():
    """What `server.main()` sets up before it serves: the spawn context, the
    shared heartbeat and the init-error buffer. The pool itself comes up on the
    first op (`_pool_available`)."""
    import server

    server._TOKEN = "stall-test"
    server._mp_ctx = mp.get_context("spawn")
    server._HB = server._mp_ctx.Value("Q", 0)
    server._HB_IDX = server._mp_ctx.Value("q", -1)
    server._HB_MESH = server._mp_ctx.Value("q", -1)
    server._HB_MESH_TOTAL = server._mp_ctx.Value("q", -1)
    server._INIT_ERR = server._mp_ctx.Array("c", 16384, lock=False)
    # The budget and the extension, shortened; the formulas are the product's.
    server._mesh_import_budget = lambda _n: BUDGET
    server._import_wait_seconds = lambda _b: WAIT
    return server


class _Tee:
    """Stdout that is also kept: the sidecar's STALL lines are read back."""

    def __init__(self, out):
        self.out, self.parts = out, []

    def write(self, s):
        self.parts.append(s)
        return self.out.write(s)

    def flush(self):
        self.out.flush()


def _gone(pid, within=8.0):
    """The worker process has exited (or is a zombie its parent has yet to
    reap). Linux reads /proc (CI is ubuntu); another POSIX system asks with
    signal 0. Windows is not checked: os.kill there TERMINATES the process."""
    if os.name != "posix":
        return True
    t_end = time.monotonic() + within
    while time.monotonic() < t_end:
        if os.path.isdir("/proc"):
            try:
                with open(f"/proc/{pid}/status") as fh:
                    state = [ln for ln in fh if ln.startswith("State:")]
                if state and state[0].split()[1].startswith("Z"):
                    return True
            except (FileNotFoundError, ProcessLookupError):  # it exited between the open and the read
                return True
        else:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return True
        time.sleep(0.2)
    return False


async def _recv(ws, timeout):
    return json.loads(await asyncio.wait_for(ws.recv(), timeout=timeout))


async def _until_stalled(ws, rid, frames, timeout=60.0):
    t_end = time.monotonic() + timeout
    while time.monotonic() < t_end:
        msg = await _recv(ws, timeout=max(0.1, t_end - time.monotonic()))
        frames.append((time.monotonic(), msg))
        if msg.get("id") == rid and msg.get("status") == "importing" and msg.get("stalled"):
            return msg
        if msg.get("id") == rid and "ok" in msg:
            raise AssertionError(f"the import ended before anyone was asked: {msg}")
    raise AssertionError(f"no stalled frame in {timeout}s: {[m for _t, m in frames][-5:]}")


async def test_a_stalled_import_asks_and_wait_buys_the_extension(server, url, stl, tee):
    """RED on the pre-change server: the import passed ask_user=False and was
    reaped at its 2 s budget with `stalled`, and the `wait` op did not exist."""
    import websockets

    _quiet(stl, 11)
    real_job = server._import_job
    server._import_job = _slow_import
    mark = len(tee.parts)
    try:
        async with websockets.connect(url) as ws:
            t0 = time.monotonic()
            await ws.send(json.dumps({"id": "imp", "op": "import", "path": stl, "format": "stl"}))
            frames = []
            first = await _until_stalled(ws, "imp", frames)
            assert first["stalled"] >= BUDGET, first
            assert first.get("wait") == int(WAIT), f"the frame does not say what Wait buys: {first}"
            assert first.get("name") == "box.stl", f"the frame does not name the file: {first}"

            await ws.send(json.dumps({"id": "w", "op": "wait", "target": "imp"}))
            reply = None
            while reply is None:
                msg = await _recv(ws, timeout=10)
                frames.append((time.monotonic(), msg))
                if msg.get("id") == "w":
                    reply = msg
            t_wait = time.monotonic()
            assert reply["ok"] and reply["result"] == {"waiting": True, "seconds": int(WAIT)}, reply

            # Inside the extension: frames keep coming (the bar stays alive),
            # none of them asks.
            asked_again = None
            final = None
            while final is None:
                msg = await _recv(ws, timeout=30)
                now = time.monotonic()
                frames.append((now, msg))
                if msg.get("id") == "imp" and "ok" in msg:
                    final = msg
                elif msg.get("status") == "importing" and msg.get("stalled"):
                    assert now - t_wait >= WAIT - 1.0, (
                        f"asked again {now - t_wait:.1f}s into a {WAIT:.0f}s extension: {msg}")
                    if asked_again is None:
                        asked_again = (now - t_wait, msg)
            elapsed = time.monotonic() - t0
            quiet_inside = [m for t, m in frames
                            if t_wait < t < t_wait + WAIT - 1.0 and m.get("status") == "importing"]
            assert quiet_inside and not any(m.get("stalled") for m in quiet_inside), quiet_inside
            assert asked_again is not None, "a still-quiet import was not asked again after the extension"
            assert asked_again[1]["stalled"] >= BUDGET + WAIT - 1, asked_again
            assert final["ok"] is True and final["result"].get("geom"), final
            assert elapsed >= 11.0, elapsed
    finally:
        server._import_job = real_job
    log = "".join(tee.parts[mark:])
    assert "recycling the worker pool" not in log, f"a watched import was reaped: {log[-400:]}"
    assert "the user chose to wait 4s more for 'imp'" in log, log[-400:]
    print(f"{PASS} a stalled import asked (stalled {first['stalled']}s, wait {first['wait']}s, "
          f"name {first['name']}), Wait held the question for {asked_again[0]:.1f}s, it asked again, "
          f"and the import finished at {elapsed:.1f}s")


async def test_stop_on_a_stalled_import_cancels_it_cleanly(server, url, stl, tee):
    """RED on the pre-change server: no frame ever asked (the import was reaped
    at the budget first)."""
    import websockets

    pidfile = os.path.join(os.path.dirname(stl), "worker.pid")
    if os.path.exists(pidfile):
        os.remove(pidfile)
    _quiet(stl, 60)
    real_job = server._import_job
    server._import_job = _slow_import
    try:
        async with websockets.connect(url) as ws:
            await ws.send(json.dumps({"id": "imp2", "op": "import", "path": stl, "format": "stl"}))
            await _until_stalled(ws, "imp2", [])
            with open(pidfile) as fh:
                pid = int(fh.read())
            t_stop = time.monotonic()
            await ws.send(json.dumps({"id": "c", "op": "cancel", "target": "imp2"}))
            replies = {}
            while len(replies) < 2:
                msg = await _recv(ws, timeout=15)
                if "ok" in msg:
                    replies[msg["id"]] = msg
            stopped_in = time.monotonic() - t_stop
            assert replies["c"]["result"]["cancelled"] is True, replies["c"]
            imp = replies["imp2"]
            assert imp["ok"] is False and imp.get("cancelled") is True, imp
            assert "crash" not in json.dumps(imp).lower(), imp
            assert stopped_in < 10, stopped_in
            assert _gone(pid), f"the worker {pid} outlived the Stop"
            # A Wait for the import that is gone takes nothing.
            await ws.send(json.dumps({"id": "w2", "op": "wait", "target": "imp2"}))
            late = await _recv(ws, timeout=10)
            assert late["ok"] and late["result"]["waiting"] is False, late

            # The same file imports again, on the fresh pool.
            server._import_job = real_job
            await ws.send(json.dumps({"id": "again", "op": "import", "path": stl, "format": "stl"}))
            while True:
                msg = await _recv(ws, timeout=120)
                if msg.get("id") == "again" and "ok" in msg:
                    break
            assert msg["ok"] is True and msg["result"].get("geom"), msg
    finally:
        server._import_job = real_job
    print(f"{PASS} Stop on a stalled import: cancelled in {stopped_in:.1f}s, worker {pid} gone, "
          "a late Wait takes nothing, and the same file imports again")


async def test_a_long_import_on_a_slow_machine_is_never_stopped(server, url, stl, tee):
    """Doug's case, both halves. (1) An import four times its budget that keeps
    ticking: never asked, never stopped, and its bar keeps moving. (2) One
    silent stretch past the budget that nobody answers (he went to make tea):
    asked, and still not stopped; it finishes. RED for (2) on the pre-change
    server: reaped at the 2 s budget."""
    import websockets

    real_job = server._import_job
    mark = len(tee.parts)
    try:
        _quiet(stl, 8)
        server._import_job = _ticking_import
        async with websockets.connect(url) as ws:
            t0 = time.monotonic()
            await ws.send(json.dumps({"id": "doug", "op": "import", "path": stl, "format": "stl"}))
            frames = []
            while True:
                msg = await _recv(ws, timeout=60)
                frames.append(msg)
                if msg.get("id") == "doug" and "ok" in msg:
                    break
            ticking_s = time.monotonic() - t0
        prog = [f for f in frames if f.get("status") == "importing"]
        assert msg["ok"] is True and msg["result"].get("geom"), msg
        assert ticking_s >= 4 * BUDGET, ticking_s
        assert not any(f.get("stalled") for f in prog), [f for f in prog if f.get("stalled")]
        check = [f["pct"] for f in prog if f.get("phase") == 3]
        assert len(check) >= 5 and check[-1] > check[0], f"the bar sat still through the long phase: {check}"

        _quiet(stl, 7)
        server._import_job = _slow_import
        async with websockets.connect(url) as ws:
            t0 = time.monotonic()
            await ws.send(json.dumps({"id": "tea", "op": "import", "path": stl, "format": "stl"}))
            asked = 0
            while True:
                msg = await _recv(ws, timeout=60)
                if msg.get("status") == "importing" and msg.get("stalled"):
                    asked += 1
                if msg.get("id") == "tea" and "ok" in msg:
                    break
            unanswered_s = time.monotonic() - t0
        assert asked >= 3, asked
        assert msg["ok"] is True and msg["result"].get("geom"), f"an unanswered question stopped the import: {msg}"
    finally:
        server._import_job = real_job
    log = "".join(tee.parts[mark:])
    assert "recycling the worker pool" not in log, log[-400:]
    print(f"{PASS} a ticking import {ticking_s:.1f}s long (budget {BUDGET:.0f}s) was never asked, its bar "
          f"moved {check[0]} -> {check[-1]}%; an unanswered quiet one was asked {asked}x and finished at "
          f"{unanswered_s:.1f}s")


async def test_a_stalled_import_with_nobody_to_ask_is_reaped_at_its_budget(server, stl, tee):
    """The other half of the rule, through the real import op and the real pool:
    a frame that cannot be delivered means nobody can press Stop. Passes on the
    pre-change server too (a guard: the ask must not switch the reaper off)."""
    _quiet(stl, 30)
    real_job = server._import_job
    server._import_job = _slow_import

    class _NoApp:
        def __init__(self):
            self.replies = []

        async def send(self, raw):
            msg = json.loads(raw)
            if "status" in msg:
                raise ConnectionError("the app closed its socket")
            self.replies.append(msg)

    ws = _NoApp()
    mark = len(tee.parts)
    try:
        loop = asyncio.get_running_loop()
        t0 = time.monotonic()
        await server._serialized(ws, loop, {"id": "gone", "op": "import", "path": stl, "format": "stl"},
                                 "gone", "import", asyncio.Lock(), {"id": None, "token": None})
        elapsed = time.monotonic() - t0
    finally:
        server._import_job = real_job
    final = ws.replies[-1]
    assert final["ok"] is False and final["error"]["code"] == "stalled", final
    assert elapsed < 25, f"reaped only after {elapsed:.1f}s against a {BUDGET:.0f}s budget"
    log = "".join(tee.parts[mark:])
    assert "recycling the worker pool" in log, log[-400:]
    print(f"{PASS} with nobody to ask, a stalled import is reaped at its budget ({elapsed:.1f}s)")


async def main():
    import websockets

    server = _setup_server()
    stl = _box_stl()
    tee = _Tee(sys.stdout)
    sys.stdout = tee
    srv = await websockets.serve(server.handle, server.HOST, server.PORT, max_size=server._MAX_FRAME)
    url = f"ws://{server.HOST}:{server.PORT}?token={server._TOKEN}"
    try:
        print("import stall (wait, or Stop?)")
        await test_a_stalled_import_asks_and_wait_buys_the_extension(server, url, stl, tee)
        await test_stop_on_a_stalled_import_cancels_it_cleanly(server, url, stl, tee)
        await test_a_long_import_on_a_slow_machine_is_never_stopped(server, url, stl, tee)
        await test_a_stalled_import_with_nobody_to_ask_is_reaped_at_its_budget(server, stl, tee)
        print("all import stall tests passed")
    finally:
        sys.stdout = tee.out
        srv.close()
        await srv.wait_closed()
        server._kill_pool(server._pool)


if __name__ == "__main__":
    asyncio.run(main())
