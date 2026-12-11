"""The log says how long the geometry worker took to come up.

Field report 7e758483 (Windows, 0.1.277): an Extrude's body came minutes after
the click, and the uploaded log held only the build itself ("rebuild=0.1s"),
nothing about the worker every build was waiting on. The socket is connected
long before the worker is up, so the frontend cannot tell either.

Run:  uv run python test_warmup_log.py
"""

import contextlib
import io
from concurrent.futures import Future

import server


def _clock(*ticks):
    it = iter(ticks)
    return lambda: next(it)


def _logged(fut_outcome):
    out = io.StringIO()
    fut = Future()
    with contextlib.redirect_stdout(out):
        server._log_warmup_time(fut, 3, now=_clock(100.0, 251.5))
        fut_outcome(fut)
    return out.getvalue()


def test_a_worker_that_came_up_says_how_long_it_took():
    text = _logged(lambda f: f.set_result(True))
    assert text == "[worker] ready in 151.5s (pool 3)\n", repr(text)
    print("ok  a worker that came up logs how long it took")


def test_a_worker_that_failed_to_come_up_logs_no_ready_line():
    text = _logged(lambda f: f.set_exception(RuntimeError("DLL load failed")))
    assert text == "", repr(text)
    print("ok  a failed bring-up is not called ready")


def test_the_launch_pool_carries_the_callback():
    """At launch the pool is built before the event loop runs, which is why a
    done-callback and not _watch_warmup's task: wired through _new_pool."""
    seen = []
    real = server._log_warmup_time
    server._log_warmup_time = lambda fut, gen, now=None: seen.append(gen)
    try:
        pool = server._new_pool()
        try:
            assert seen == [server._pool_gen], (seen, server._pool_gen)
        finally:
            pool.shutdown(wait=True, cancel_futures=True)
    finally:
        server._log_warmup_time = real
    print("ok  _new_pool logs its warm-up")


if __name__ == "__main__":
    import multiprocessing as mp

    server._mp_ctx = mp.get_context("spawn")
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    for t in tests:
        t()
    print(f"\n{len(tests)} passed")
