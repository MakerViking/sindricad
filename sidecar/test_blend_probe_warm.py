"""The fillet/chamfer hang probe answers from ONE warm child, not a cold interpreter per question.

Run: uv run python test_blend_probe_warm.py   (or .venv/bin/python test_blend_probe_warm.py)

Field report 5be73f3d ("chamfer speed"): on a body with more than 60 edges every
chamfer or fillet probes for a hang in a separate process, and that process was a
fresh `python -c "import builder; ..."` per question. The kernel call takes a few
milliseconds; the import of build123d took ~1.9 s here and ~16 s on the
reporter's Windows laptop, so every preview value dragged upward and every edge
clicked in cost that much. These checks enter where the app does, through
`rebuild_cached` (what the worker runs for a live preview), and count the
interpreters actually started.

The lifecycle cases (timeout, a child that dies, chatter on its stdout, idle
expiry) swap the child for a tiny real one through `_BLEND_PROBE_CHILD_CMD`, so
the pipes, threads and deadlines under test are the real ones.
"""

import contextlib
import io
import os
import subprocess
import sys
import tempfile
import time

os.environ.setdefault("SINDRI_DISK_CACHE", "0")  # every case starts from a cold, RAM-only cache
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import builder  # noqa: E402

PASS = "  ok"
PY = sys.executable

# Fake children. Each carries the "blend_probe" marker the spawn counter looks for.
_READY = 'import sys, json, time; print(json.dumps({"ready": True}), flush=True)\n'
SLEEPER = [PY, "-c", _READY + "time.sleep(60)  # blend_probe fake: ready, then never answers"]
NEVER_READY = [PY, "-c", "import time; time.sleep(60)  # blend_probe fake: a start that never ends"]
# A start slower than the budget that DOES finish, then answers every recipe:
# the old Windows laptop of field report 4fa10dd5.
SLOW_START = [PY, "-c", "import time; time.sleep(1.5)\n" + _READY + (
    "for line in sys.stdin:  # blend_probe fake\n"
    "    print('\\n' + json.dumps({'id': json.loads(line)['id'], 'blend': True}), flush=True)\n")]
DIES_AT_START = [PY, "-c", "pass  # blend_probe fake: exits before it is ready"]
DIES_ANSWERING = [PY, "-c", _READY + "sys.stdin.readline()  # blend_probe fake: dies on the recipe"]
_SEGV = "import os, signal; os.kill(os.getpid(), signal.SIGSEGV)"
CRASHES_ANSWERING = [PY, "-c", _READY + "sys.stdin.readline(); " + _SEGV + "  # blend_probe fake"]


def _crash_then_answer(flag, raise_first=False):
    """A fake whose FIRST process crashes by SIGSEGV and every later one answers
    `blend: True`. With `raise_first`, the first process answers its first
    recipe "raised" (blend False) and crashes on its second: a blend that fails
    in the probe and leaves it to die on the next feature's probe."""
    return [PY, "-c", _READY + (
        "import os\n"
        f"first = not os.path.exists({flag!r})\n"
        f"open({flag!r}, 'a').close()\n"
        "n = 0\n"
        "for line in sys.stdin:  # blend_probe fake\n"
        "    rec = json.loads(line); n += 1\n"
        f"    if first and ({not raise_first} or n == 2):\n"
        "        " + _SEGV + "\n"
        "    print('\\n' + json.dumps({'id': rec['id'], 'blend': not (first and n == 1)}), flush=True)\n")]
CHATTY = [PY, "-c", _READY + (
    "for line in sys.stdin:  # blend_probe fake\n"
    "    rec = json.loads(line)\n"
    "    print('kernel chatter', flush=True)\n"
    "    print(json.dumps({'id': -1, 'blend': True}), flush=True)\n"
    "    sys.stdout.write('partial'); sys.stdout.flush()\n"
    "    print('\\n' + json.dumps({'id': rec['id'], 'blend': True}), flush=True)\n")]
# Answers the first recipe TWICE, then hangs on the second.
STALE = [PY, "-c", _READY + (
    "rec = json.loads(sys.stdin.readline())  # blend_probe fake\n"
    "for _ in range(2):\n"
    "    print(json.dumps({'id': rec['id'], 'blend': True}), flush=True)\n"
    "sys.stdin.readline()\n"
    "time.sleep(60)\n")]

_SAVED = {k: getattr(builder, k) for k in (
    "_BLEND_PROBE_CHILD_CMD", "_BLEND_PROBE_TIMEOUT", "_BLEND_PROBE_TICK",
    "_BLEND_PROBE_IDLE_S", "_BLEND_PROBE_RECYCLE", "_BLEND_PROBE_START_S",
    "_BLEND_PROBE_START_MAX_S")}


def _reset():
    """Every case starts from nothing: no cached prefix, no cached verdict, no child."""
    builder._blend_probe_discard(kill=True)
    for k, v in _SAVED.items():
        setattr(builder, k, v)
    builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
    builder._BLEND_PROBE_CACHE.clear()
    builder._BLEND_PROBE_CRASHED.clear()
    builder._BLEND_PROBE_BODY = None


class _Spawns:
    """Count the probe interpreters started, still starting them for real. Only a
    Popen whose argv names the blend probe counts: an unrelated subprocess must
    neither satisfy nor spoil the count."""

    def __enter__(self):
        self.procs = []
        self._popen = subprocess.Popen
        outer = self

        class _Counting(self._popen):
            def __init__(self, args, *a, **k):
                super().__init__(args, *a, **k)
                if "blend_probe" in " ".join(map(str, args)):
                    outer.procs.append(self)

        subprocess.Popen = _Counting
        return self

    @property
    def n(self):
        return len(self.procs)

    def __exit__(self, *_exc):
        subprocess.Popen = self._popen
        return False


def _sel(p):
    return {"kind": "edge", "by": "nearest", "point": list(p)}


# A 40x30x20 box, every edge chamfered at 1.0 (48 edges, under the heuristic),
# then four of the new edges at 0.3: 68 edges, so the next blend is probed.
_BOX = {"id": "b1", "type": "box", "length": 40, "width": 30, "height": 20}
_BOX_EDGES = [(-20, -15, 0), (-20, 0, 10), (-20, 15, 0), (-20, 0, -10), (20, -15, 0), (20, 0, 10),
              (20, 15, 0), (20, 0, -10), (0, -15, -10), (0, -15, 10), (0, 15, -10), (0, 15, 10)]
_F2 = {"id": "f2", "type": "chamfer", "edges": [_sel(p) for p in _BOX_EDGES], "distance": 1.0}
_F3 = {"id": "f3", "type": "chamfer", "distance": 0.3, "edges": [
    _sel(p) for p in ((-20, 0, 9), (-19, 0, 10), (0, -15, 9), (20, 0, 9))]}


def _doc(f4_distance=None):
    feats = [_BOX, _F2, _F3]
    if f4_distance is not None:
        feats.append({"id": "f4", "type": "chamfer", "edges": _sel((0, 15, -9)),
                      "distance": f4_distance})
    return {"parameters": {}, "features": [dict(f) for f in feats]}


def _build(f4_distance):
    """One live-preview rebuild of the chamfer at `f4_distance`: (errors, bodies, seconds, log)."""
    out = io.StringIO()
    t = time.monotonic()
    with contextlib.redirect_stdout(out):
        _part, err, bodies = builder.rebuild_cached(_doc(f4_distance))
    return err, bodies, time.monotonic() - t, out.getvalue()


class _AskClock:
    """Seconds spent inside _blend_probe_ask, and how many asks."""

    def __enter__(self):
        self.total, self.n = 0.0, 0
        self._ask = builder._blend_probe_ask

        def timed(*a, **k):
            t = time.monotonic()
            try:
                return self._ask(*a, **k)
            finally:
                self.total += time.monotonic() - t
                self.n += 1

        builder._blend_probe_ask = timed
        return self

    def __exit__(self, *_exc):
        builder._blend_probe_ask = self._ask
        return False


def _probe_entry():
    assert len(builder._BLEND_PROBE_CACHE) == 1, \
        f"expected one probed edge set, cache holds {len(builder._BLEND_PROBE_CACHE)}"
    return next(iter(builder._BLEND_PROBE_CACHE.values()))


def test_a_drag_on_a_many_edge_body_starts_one_interpreter():
    """The bug: five upward preview values of one chamfer on a 68-edge body."""
    _reset()
    try:
        _part, err, bodies = builder.rebuild(_doc())
        assert not err, err
        n_edges = len(bodies[0]["shape"].edges())
        assert n_edges > 60, f"fixture has {n_edges} edges, under the probe heuristic: proves nothing"

        sizes = (0.10, 0.15, 0.20, 0.25, 0.30)
        with _Spawns() as spawns:
            runs = [_build(d) for d in sizes]
        for d, (err, _b, _s, _log) in zip(sizes, runs):
            assert not err, f"f4 at {d}: {err}"
        for d, (_e, _b, _s, log) in zip(sizes[1:], runs[1:]):
            assert "features=4 resume_from=3 src=RAM" in log, \
                f"f4 at {d} did not take the live-preview path: {log.strip()!r}"
        secs = [round(s, 3) for _e, _b, s, _l in runs]
        print(f"    per-value rebuild seconds: {secs}")
        assert spawns.n == 1, (
            f"{spawns.n} probe interpreters for {len(sizes)} preview values; each one is a cold "
            "import of build123d (~2 s here, ~16 s on the reporter's machine)")
        for d, s in zip(sizes[1:], secs[1:]):
            assert s < secs[0] / 2, \
                f"f4 at {d} took {s} s against {secs[0]} s for the first value: still paying a start"
        assert _probe_entry()[0] == 0.30, "the largest size that passed was not remembered"
        assert builder._BLEND_PROBE_CHILD is not None \
            and builder._BLEND_PROBE_CHILD.proc.poll() is None, "the warm child did not stay up"

        # The probe decides only whether to build: the geometry is the unprobed build's.
        warm = runs[-1][1][0]["shape"]
        real = builder._blend_needs_probing
        builder._blend_needs_probing = lambda *_a: False
        try:
            _p, err, ref = builder.rebuild(_doc(0.30))
        finally:
            builder._blend_needs_probing = real
        assert not err, err
        assert abs(warm.volume - ref[0]["shape"].volume) < 1e-6 \
            and len(warm.faces()) == len(ref[0]["shape"].faces()), "the probed build changed the geometry"
    finally:
        _reset()
    print(f"{PASS} five preview values on a 68-edge body start one probe interpreter")


def test_a_probe_that_never_answers_still_refuses_and_is_killed():
    _reset()
    try:
        builder._BLEND_PROBE_CHILD_CMD = SLEEPER
        builder._BLEND_PROBE_TIMEOUT, builder._BLEND_PROBE_TICK = 1.0, 0.1
        with _Spawns() as spawns:
            err, _b, _s, _l = _build(0.10)
        assert err and "did not finish" in str(err[0].get("message", "")), \
            f"a probe past its deadline did not refuse the chamfer: {err}"
        assert spawns.n == 1 and spawns.procs[0].poll() is not None, "the hung child was left running"
        assert builder._BLEND_PROBE_CHILD is None, "a killed child is still the one asked next"
        assert 0.10 in _probe_entry()[1], "the timeout was not remembered for that size"

        # A NEW size: the same document would replay the refused feature from RAM.
        builder._BLEND_PROBE_CHILD_CMD = None
        builder._BLEND_PROBE_TIMEOUT = _SAVED["_BLEND_PROBE_TIMEOUT"]
        with _Spawns() as again:
            err, _b, _s, _l = _build(0.11)
        assert not err, f"after a timeout the next size could not build: {err}"
        assert again.n == 1 and builder._BLEND_PROBE_CHILD.proc.poll() is None, \
            "no fresh child was started after the hung one was killed"
    finally:
        _reset()
    print(f"{PASS} a child past the deadline refuses, is killed, and the next size gets a fresh one")


def test_a_child_that_dies_at_start_fails_open_after_one_retry():
    _reset()
    try:
        builder._BLEND_PROBE_CHILD_CMD = DIES_AT_START
        t = time.monotonic()
        with _Spawns() as spawns:
            err, _b, _s, _l = _build(0.10)
        assert not err, f"a broken probe blocked a valid chamfer: {err}"
        assert spawns.n == 2, f"{spawns.n} starts: expected the first plus exactly one retry"
        assert time.monotonic() - t < 5, "a child that cannot start held the rebuild"
        assert builder._BLEND_PROBE_CHILD is None
        assert not builder._BLEND_PROBE_CACHE, "a probe that never ran was cached as a pass"
    finally:
        _reset()
    print(f"{PASS} a child that cannot start fails open after one retry and caches nothing")


def test_a_child_that_dies_answering_fails_open_without_a_retry():
    """A clean exit on the recipe is the machinery, not the blend: fail open, no
    retry. (A death by a SIGNAL is a crash, and is the next tests' business.)"""
    _reset()
    try:
        builder._BLEND_PROBE_CHILD_CMD = DIES_ANSWERING
        with _Spawns() as spawns:
            err, _b, _s, _l = _build(0.10)
        assert not err, f"a probe that crashed blocked a valid chamfer: {err}"
        assert spawns.n == 1, f"{spawns.n} starts for a child that died on the recipe"
        assert builder._BLEND_PROBE_CHILD is None and not builder._BLEND_PROBE_CACHE
    finally:
        _reset()
    print(f"{PASS} a child that dies on the recipe fails open with no retry")


def test_a_blend_that_crashes_the_probe_twice_is_refused():
    """Thomas, 2026-11-23: a blend that kills the kernel in the probe, and again
    in a fresh probe, is refused in words, never run in the worker; the refusal
    is remembered, so the next rebuild pays no crash. RED before: a child that
    died answering failed open and the worker ran the blend itself."""
    _reset()
    try:
        builder._BLEND_PROBE_CHILD_CMD = CRASHES_ANSWERING
        with _Spawns() as spawns:
            err, _b, _s, _l = _build(0.10)
        assert len(err) == 1 and "crashed trying it twice" in err[0]["message"], err
        assert "would crash the session" in err[0]["message"], err
        assert spawns.n == 2, f"{spawns.n} starts: expected the first plus one fresh one"
        builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
        with _Spawns() as again:
            err, _b, _s, _l = _build(0.10)
        assert len(err) == 1 and "crashed trying it twice" in err[0]["message"], err
        assert again.n == 0, "a remembered crash was probed again"
    finally:
        _reset()
    print(f"{PASS} a blend that crashes the probe twice is refused and remembered")


def test_one_crash_then_an_answer_builds():
    """A crash the fresh probe does not repeat was not the blend: it builds."""
    _reset()
    with tempfile.TemporaryDirectory() as d:
        try:
            builder._BLEND_PROBE_CHILD_CMD = _crash_then_answer(os.path.join(d, "flag"))
            with _Spawns() as spawns:
                err, _b, _s, _l = _build(0.10)
            assert not err, f"one crash refused a blend the fresh probe completed: {err}"
            assert spawns.n == 2, spawns.n
        finally:
            _reset()
    print(f"{PASS} one crash then an answer builds")


def test_a_probe_left_broken_by_a_failed_blend_does_not_blame_the_next():
    """The open case from fuzz chain c045: a blend RAISES in the probe and leaves
    it to segfault on the next recipe. The next size (the next feature's probe)
    is asked again in a fresh probe, which answers, so it builds."""
    _reset()
    with tempfile.TemporaryDirectory() as d:
        try:
            builder._BLEND_PROBE_CHILD_CMD = _crash_then_answer(os.path.join(d, "flag"), True)
            with _Spawns() as spawns:
                err, _b, _s, _l = _build(0.10)
                assert not err, err
                err, _b, _s, _l = _build(0.11)
            assert not err, f"the next blend was blamed for the last one's damage: {err}"
            assert spawns.n == 2, spawns.n
        finally:
            _reset()
    print(f"{PASS} a probe a failed blend broke does not count against the next blend")


def test_a_start_that_never_finishes_fails_open():
    """A machine too slow to import inside the budget is not a hang in the blend.
    The start is not killed for being slow, and the budget is spent once per
    start, not once per blend; only a start past _BLEND_PROBE_START_MAX_S is
    taken for stuck, killed, and replaced by one fresh start."""
    _reset()
    try:
        builder._BLEND_PROBE_CHILD_CMD = NEVER_READY
        builder._BLEND_PROBE_START_S, builder._BLEND_PROBE_TICK = 1.0, 0.1
        with _Spawns() as spawns, _AskClock() as clock:
            err, _b, _s, _l = _build(0.10)
            assert not err, f"a slow start refused a valid chamfer: {err}"
            assert spawns.n == 1 and spawns.procs[0].poll() is None, "a slow start was killed"
            assert builder._BLEND_PROBE_CHILD is not None and not builder._BLEND_PROBE_CACHE
            assert clock.total >= 0.9, f"the first blend did not give the start its budget ({clock.total:.2f}s)"
            err, _b, _s, _l = _build(0.11)
            assert not err, err
            assert spawns.n == 1, f"{spawns.n} starts: a second blend restarted a start in progress"
            assert clock.total < 1.5, \
                f"the second blend waited the start budget again ({clock.total:.2f}s of asking in all)"

            builder._BLEND_PROBE_START_MAX_S = 0.0  # now it has been starting for too long
            err, _b, _s, _l = _build(0.12)
            assert not err, err
            assert spawns.procs[0].poll() is not None, "a stuck start was left running"
            assert spawns.n == 2, f"{spawns.n} starts: expected exactly one fresh start for a stuck one"
    finally:
        _reset()
    print(f"{PASS} a start past its budget fails open once, is kept, and is replaced only when stuck")


def test_a_slow_start_costs_one_budget_and_the_next_build_is_probed():
    """Field report 4fa10dd5 (0.1.277, Windows): a thread then four blends took
    117.7 s to rebuild. Every blend gave a cold child the whole budget, killed
    it, and the next blend started another, so no probe ever answered and each
    rebuild paid the budget once per blend. RED before: two blends in one build
    started two interpreters and waited twice; the build after started a third."""
    _reset()
    try:
        builder._BLEND_PROBE_CHILD_CMD = SLOW_START  # READY after 1.5 s
        builder._BLEND_PROBE_START_S = builder._BLEND_PROBE_TIMEOUT = 0.5
        builder._BLEND_PROBE_TICK = 0.05
        two = _doc(0.10)
        two["features"].append({"id": "f5", "type": "chamfer", "edges": _sel((0, -15, -9)),
                                "distance": 0.2})
        with _Spawns() as spawns, _AskClock() as clock:
            with contextlib.redirect_stdout(io.StringIO()) as log:
                _part, err, _bodies = builder.rebuild_cached(two)
            assert not err, f"a slow start refused a valid chamfer: {err}"
            assert clock.n == 2, f"{clock.n} probes: the document no longer probes both blends"
            assert spawns.n == 1, f"{spawns.n} interpreters started for two blends in one build"
            assert clock.total < 0.9, f"two blends waited {clock.total:.2f}s on one start of budget 0.5s"
            assert "[blend-probe] start not ready" in log.getvalue(), "the slow start left no trace in the log"

            child = builder._BLEND_PROBE_CHILD
            t = time.monotonic()
            while time.monotonic() - t < 10 and child.replies.empty():
                time.sleep(0.05)  # the start finishes in the background
            two["features"][-1]["distance"] = 0.25  # the next edit
            builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
            _part, err, _bodies = builder.rebuild_cached(two)
            assert not err, err
            assert spawns.n == 1, f"{spawns.n} interpreters: the warm child was not the one asked"
            assert any(e[0] is not None for e in builder._BLEND_PROBE_CACHE.values()), \
                "the next build's blends were still not probed"
    finally:
        _reset()
    print(f"{PASS} a start slower than the budget costs the budget once, and the next build is probed")


def test_a_start_that_finished_while_nobody_asked_is_warm_not_stuck():
    """The field case after the fix: the first rebuild's blends fail open, the
    child says READY a little later, and the user's next edit comes minutes
    after that, past _BLEND_PROBE_START_MAX_S since the spawn. READY is sitting
    unread in the queue; the child is warm and must be used, not killed as a
    stuck start (review of 4fa10dd5: the age was judged before the queue was
    read). The log line must report when READY arrived, not when it was read."""
    _reset()
    try:
        builder._BLEND_PROBE_CHILD_CMD = SLOW_START  # READY after 1.5 s
        builder._BLEND_PROBE_START_S = builder._BLEND_PROBE_TIMEOUT = 0.5
        builder._BLEND_PROBE_TICK = 0.05
        builder._BLEND_PROBE_START_MAX_S = 3.0  # stands in for 180 s
        with _Spawns() as spawns:
            err, _b, _s, _l = _build(0.10)
            assert not err, err
            assert spawns.n == 1 and not builder._BLEND_PROBE_CACHE
            child = builder._BLEND_PROBE_CHILD
            t = time.monotonic()
            while time.monotonic() - t < 10 and child.replies.empty():
                time.sleep(0.05)
            assert not child.replies.empty(), "the slow start never said READY"
            time.sleep(max(0.0, child.started + 3.5 - time.monotonic()))  # past START_MAX
            assert spawns.procs[0].poll() is None, "the idle child died on its own"

            err, _b, _s, log = _build(0.11)
            assert not err, err
            lines = [ln for ln in log.splitlines() if "[blend-probe]" in ln]
            assert spawns.n == 1, f"{spawns.n} starts: a warm child was killed as stuck ({lines})"
            assert spawns.procs[0].poll() is None, f"a warm child was stopped ({lines})"
            assert any(e[0] is not None for e in builder._BLEND_PROBE_CACHE.values()), \
                f"the blend after a finished start was not probed ({lines})"
            ready = [ln for ln in lines if "] ready " in ln]
            assert ready, f"no ready line in the log: {lines}"
            took = float(ready[0].split("] ready ")[1].split("s")[0])
            assert 1.0 <= took < 3.0, \
                f"the ready line says {took}s; READY arrived about 1.5 s after the start ({ready[0]})"
    finally:
        _reset()
    print(f"{PASS} a start that finished while nobody asked is used, and its log line times the start")


def test_chatter_on_the_childs_stdout_is_not_an_answer():
    _reset()
    try:
        builder._BLEND_PROBE_CHILD_CMD = CHATTY
        with _Spawns() as spawns:
            for d in (0.10, 0.15):
                err, _b, _s, _l = _build(d)
                assert not err, f"f4 at {d}: {err}"
        assert spawns.n == 1, f"{spawns.n} starts: chatter desynchronised the protocol"
        assert _probe_entry()[0] == 0.15
    finally:
        _reset()
    print(f"{PASS} stray lines and a stale id on the child's stdout are skipped")


def test_a_stale_reply_never_answers_a_later_recipe():
    """A leftover reply to an earlier recipe must not clear a blend that hangs."""
    _reset()
    try:
        builder._BLEND_PROBE_CHILD_CMD = STALE
        err, _b, _s, _l = _build(0.10)
        assert not err, err
        builder._BLEND_PROBE_TIMEOUT, builder._BLEND_PROBE_TICK = 1.0, 0.1
        err, _b, _s, _l = _build(0.15)
        assert err and "did not finish" in str(err[0].get("message", "")), \
            f"a hanging blend was cleared by the previous recipe's duplicate reply: {err}"
    finally:
        _reset()
    print(f"{PASS} a duplicate reply to an earlier recipe does not clear a hang")


def test_an_idle_child_exits_and_the_next_probe_starts_another():
    _reset()
    try:
        builder._BLEND_PROBE_IDLE_S = 0.5
        with _Spawns() as spawns:
            err, _b, _s, _l = _build(0.10)
            assert not err, err
            child = builder._BLEND_PROBE_CHILD
            assert child is not None and builder._BLEND_PROBE_IDLE_TIMER.daemon, \
                "the idle timer is not a daemon: every script that probed would hang at exit"
            deadline = time.monotonic() + 5
            while child.proc.poll() is None and time.monotonic() < deadline:
                time.sleep(0.05)
            assert child.proc.returncode == 0, \
                f"the idle child did not exit cleanly on its own (rc {child.proc.returncode})"
            assert builder._BLEND_PROBE_CHILD is None
            err, _b, _s, _l = _build(0.15)
            assert not err, err
        assert spawns.n == 2, f"{spawns.n} starts: the probe after the idle expiry did not respawn"
    finally:
        _reset()
    print(f"{PASS} an idle child exits on its own and the next probe starts a fresh one")


def test_a_long_lived_child_is_recycled():
    _reset()
    try:
        builder._BLEND_PROBE_CHILD_CMD = CHATTY
        builder._BLEND_PROBE_RECYCLE = 2
        with _Spawns() as spawns:
            for d in (0.10, 0.15, 0.20):
                err, _b, _s, _l = _build(d)
                assert not err, f"f4 at {d}: {err}"
        assert spawns.n == 2, f"{spawns.n} starts for 3 probes with a recycle every 2"
        assert spawns.procs[0].returncode == 0, "the recycled child was not shut down cleanly"
    finally:
        _reset()
    print(f"{PASS} the child is replaced after _BLEND_PROBE_RECYCLE answers")


class _Shipped:
    """Record each recipe the asker writes to the child: did it carry the body?"""

    def __enter__(self):
        self.sent = []
        self._real = builder._blend_probe_exchange
        outer = self

        def _recording(child, recipe):
            outer.sent.append("path" in recipe or "brep" in recipe)
            return outer._real(child, recipe)

        builder._blend_probe_exchange = _recording
        return self

    def __exit__(self, *_exc):
        builder._blend_probe_exchange = self._real
        return False


def test_a_new_size_on_the_same_body_does_not_ship_the_body_again():
    """Typing larger sizes for one blend probes every value, all on one
    unchanged body. On Thomas's 14,800-face case each probe wrote a 24 MB BREP
    line and the child read it back: 4.6 s of an 11 s chamfer edit. The child
    keeps the body now, so it travels once; a CHANGED body still travels."""
    _reset()
    try:
        sizes = (0.10, 0.15, 0.20)
        with _Shipped() as shipped:
            runs = [_build(d) for d in sizes]
        for d, (err, _b, _s, _l) in zip(sizes, runs):
            assert not err, f"f4 at {d}: {err}"
        assert shipped.sent == [True, False, False], (
            f"recipes carrying the body: {shipped.sent}; the same body was shipped to the "
            "child again for a new size")
        assert _probe_entry()[0] == 0.20, "the largest size that passed was not remembered"

        # f3 changed: the body under f4 is a different one, and it must travel.
        doc = _doc(0.25)
        doc["features"][2]["distance"] = 0.35
        with _Shipped() as shipped, contextlib.redirect_stdout(io.StringIO()):
            _part, err, _bodies = builder.rebuild_cached(doc)
        assert not err, err
        assert shipped.sent == [True], f"a changed body was not sent to the child: {shipped.sent}"
    finally:
        _reset()
    print(f"{PASS} three sizes on one body ship it once; a changed body is shipped")


def test_a_child_that_lost_the_body_is_sent_it():
    """The asker only believes the child holds a body. When the child says it
    does not, the recipe goes again with the body, and the answer is real."""
    _reset()
    try:
        _part, err, bodies = builder.rebuild(_doc())
        assert not err, err
        part = bodies[0]["shape"]
        edges = list(part.edges())[:1]
        assert builder._probe_blend(part, edges, "chamfer", 0.1)
        held = builder._BLEND_PROBE_CHILD.held
        from build123d import Box
        other = Box(50, 40, 30)
        other = builder.chamfer(other.edges(), length=1.0)
        other = builder.chamfer(other.edges()[:20], length=0.2)
        assert builder._probe_blend(other, list(other.edges())[:1], "chamfer", 0.1)
        assert builder._BLEND_PROBE_CHILD.held != held, "the child was not sent the second body"
        builder._BLEND_PROBE_CHILD.held = held  # wrong: the child holds `other` now
        with _Shipped() as shipped:
            assert builder._probe_blend(part, edges, "chamfer", 0.2)
        assert shipped.sent == [False, True], f"recipes carrying the body: {shipped.sent}"
        key = next(k for k in builder._BLEND_PROBE_CACHE if k[0] == held)
        assert builder._BLEND_PROBE_CACHE[key][0] == 0.2, "the resent probe's pass was not remembered"
    finally:
        _reset()
    print(f"{PASS} a child that does not hold the body asks for it and gets it")


def test_the_probe_names_the_edges_the_child_will_list():
    """_probe_body indexes edges through a TopTools map; the child picks them
    from its own edges() list. Both must enumerate the same edges in the same
    order (first occurrence by IsSame, degenerate edges left out), or the probe
    tests a blend on a different edge than the worker is about to build."""
    from build123d import Box, Cone, Sphere, Torus, fillet as _fillet

    _part, err, bodies = builder.rebuild(_doc())
    assert not err, err
    shapes = {"sphere": Sphere(5), "cone": Cone(5, 0, 8), "torus": Torus(5, 1),
              "filleted box": _fillet(Box(10, 10, 10).edges(), 1), "fixture": bodies[0]["shape"]}
    for name, shape in shapes.items():
        builder._BLEND_PROBE_BODY = None
        _brep, _digest, emap, pos = builder._probe_body(shape)
        listed = list(shape.edges())
        named = [pos[emap.FindIndex(e.wrapped)] for e in listed]
        assert named == list(range(len(listed))), f"{name}: edge indices differ from edges(): {named[:10]}"
        assert sum(p is not None for p in pos) == len(listed), f"{name}: a degenerate edge got an index"
        # ...and the child's copy, read back from the binary file, lists the
        # same edges in the same order (what an index into it relies on)
        back = builder._probe_read_body(_brep)
        mid = lambda es: [tuple(round(c, 6) for c in tuple(e.center())) for e in es]
        assert mid(back.edges()) == mid(listed), f"{name}: the child's copy lists its edges in another order"
    builder._BLEND_PROBE_BODY = None
    print(f"{PASS} the probe's edge indices are the child's edges() positions")


def test_the_child_runs_the_kernel_and_leaves_the_result_check_alone():
    """The child skips build123d's whole-body check of the RESULT (its verdict
    does not depend on it), and nothing else may lose that check."""
    import inspect
    from build123d.topology.shape_core import Shape

    saved = inspect.getattr_static(Shape, "is_valid")
    try:
        _part, err, bodies = builder.rebuild(_doc())
        assert not err, err
        builder._BLEND_PROBE_BODY = None
        path, _digest, _emap, _pos = builder._probe_body(bodies[0]["shape"])
        ok = builder._blend_probe_run({"key": "k", "path": path, "idxs": [0], "kind": "fillet", "size": 0.2})
        assert ok is True, "a plain fillet did not run in the probe"
        assert builder._blend_probe_run({"key": "k", "idxs": [0], "kind": "fillet", "size": 500}) is False, \
            "an impossible fillet on the held body did not come back as raised"
        assert builder._blend_probe_run({"key": "other", "idxs": [0], "kind": "fillet", "size": 0.2}) is None, \
            "a recipe for a body the child does not hold was answered"
        assert inspect.getattr_static(Shape, "is_valid") is saved, "the result check was not put back"
    finally:
        Shape.is_valid = saved
        builder._BLEND_PROBE_HELD = None
        builder._BLEND_PROBE_BODY = None
    print(f"{PASS} the child answers on its held body and restores the result check")


def test_the_workers_result_check_runs_parallel_with_the_same_verdict():
    """Every fillet and chamfer ends with build123d's `Shape.is_valid`. It asks
    for a parallel check, but through SetParallel(True) AFTER the constructor
    has already run the whole analysis serially: 2.9 s of a chamfer on the
    14,800-face phone case. `occt_smp.configure()`, which every worker runs,
    makes it construct the analyzer parallel (2.0 s there). The verdict must
    not move: a valid solid and a self-intersecting face."""
    from unittest import mock

    import occt_smp
    import OCP.BRepCheck as brepcheck
    from build123d import Box, Face
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon
    from OCP.gp import gp_Pnt

    occt_smp.configure()
    bow = BRepBuilderAPI_MakePolygon(gp_Pnt(0, 0, 0), gp_Pnt(10, 10, 0), gp_Pnt(10, 0, 0),
                                     gp_Pnt(0, 10, 0), True)
    shapes = {"box": (Box(10, 20, 30), True),
              "bow-tie face": (Face(BRepBuilderAPI_MakeFace(bow.Wire(), True).Face()), False)}
    real = brepcheck.BRepCheck_Analyzer
    calls = []

    def recording(*a):
        calls.append(a[1:])
        return real(*a)

    with mock.patch.object(brepcheck, "BRepCheck_Analyzer", recording):
        for name, (shape, want) in shapes.items():
            assert shape.is_valid is want, f"{name}: is_valid says {not want}"
            assert real(shape.wrapped).IsValid() is want, f"{name}: the serial check disagrees"
    assert calls == [(True, True), (True, True)], \
        f"Shape.is_valid did not build a parallel analyzer: constructor flags {calls}"
    print(f"{PASS} Shape.is_valid checks in parallel, same verdict on a valid and an invalid shape")


if __name__ == "__main__":
    print("blend probe: one warm child")
    test_a_drag_on_a_many_edge_body_starts_one_interpreter()
    test_a_probe_that_never_answers_still_refuses_and_is_killed()
    test_a_child_that_dies_at_start_fails_open_after_one_retry()
    test_a_child_that_dies_answering_fails_open_without_a_retry()
    test_a_blend_that_crashes_the_probe_twice_is_refused()
    test_one_crash_then_an_answer_builds()
    test_a_probe_left_broken_by_a_failed_blend_does_not_blame_the_next()
    test_a_start_that_never_finishes_fails_open()
    test_a_slow_start_costs_one_budget_and_the_next_build_is_probed()
    test_a_start_that_finished_while_nobody_asked_is_warm_not_stuck()
    test_chatter_on_the_childs_stdout_is_not_an_answer()
    test_a_stale_reply_never_answers_a_later_recipe()
    test_an_idle_child_exits_and_the_next_probe_starts_another()
    test_a_long_lived_child_is_recycled()
    test_a_new_size_on_the_same_body_does_not_ship_the_body_again()
    test_a_child_that_lost_the_body_is_sent_it()
    test_the_probe_names_the_edges_the_child_will_list()
    test_the_child_runs_the_kernel_and_leaves_the_result_check_alone()
    test_the_workers_result_check_runs_parallel_with_the_same_verdict()
    print("all blend probe tests passed")
