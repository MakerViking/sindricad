"""The Windows DLL probe that runs when the engine's `import numpy` fails.

Run: uv run python test_windll_probe.py   (or .venv/bin/python test_windll_probe.py)

Field report 14928c4f: numpy's `_multiarray_umath` failed to initialise on one
Windows machine (error 1114) and the log could not say which DLL refused. The
probe names it. These tests run anywhere: the Windows branch is driven with an
injected loader, and the end-to-end test runs the REAL server.py in a
subprocess with a stand-in numpy that fails the way the field log did.

What has to hold, in order of how much it matters:
  * numpy's own ImportError still ends stderr, unchanged. The Rust shell takes
    the last stderr line as the cause and matches "DLL load failed" on it to
    show the antivirus/damaged-install hint (sidecar.rs classify_exit).
  * the probe never raises, and never runs off Windows.
  * the line for the failing DLL names it, with the Windows error.
"""

import io
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import windll_probe  # noqa: E402

PASS = "  ok"
WINERR = "[WinError 1114] A dynamic link library (DLL) initialization routine failed"
NUMPY_TAIL = (
    "Original error was: DLL load failed while importing _multiarray_umath: "
    "A dynamic link library (DLL) initialization routine failed."
)


def _fake_site(tmp):
    """A site-packages with numpy laid out as the win_amd64 wheel ships it.
    Its __init__ fails exactly as numpy 2.x does when the extension's DLL init
    fails: the loader's error, re-raised inside numpy's long advice message."""
    site = os.path.join(tmp, "site")
    core = os.path.join(site, "numpy", "_core")
    libs = os.path.join(site, "numpy.libs")
    os.makedirs(core)
    os.makedirs(libs)
    for p in (
        os.path.join(libs, "libscipy_openblas64_-b788.dll"),
        os.path.join(libs, "msvcp140-a4c2.dll"),
        os.path.join(core, "_multiarray_umath.cp312-win_amd64.pyd"),
        os.path.join(core, "_umath_linalg.cp312-win_amd64.pyd"),  # not in the chain probed
    ):
        open(p, "wb").close()
    with open(os.path.join(site, "numpy", "__init__.py"), "w") as f:
        f.write(
            "try:\n"
            "    raise ImportError('DLL load failed while importing _multiarray_umath: "
            "A dynamic link library (DLL) initialization routine failed.')\n"
            "except ImportError as exc:\n"
            "    msg = '\\n\\nIMPORTANT: PLEASE READ THIS FOR ADVICE ON HOW TO SOLVE THIS ISSUE!\\n\\n'"
            " + f'Original error was: {exc}\\n'\n"
            "    raise ImportError(msg) from exc\n"
        )
    return site


def _loader_failing_on(fragment):
    loaded = []

    def load(path):
        loaded.append(os.path.basename(path))
        if fragment in os.path.basename(path):
            raise OSError(WINERR)

    return load, loaded


def test_names_the_dll_that_fails_with_its_windows_error():
    tmp = tempfile.mkdtemp()
    try:
        site = _fake_site(tmp)
        load, loaded = _loader_failing_on("msvcp140")
        out = io.StringIO()
        got = windll_probe.main(platform="win32", loader=load, numpy_dir=os.path.join(site, "numpy"), out=out)
        lines = out.getvalue().splitlines()
        assert lines[0].startswith("[windll_probe] windows "), lines
        # numpy.libs first (what the extension links against), then the extension
        assert loaded == [
            "libscipy_openblas64_-b788.dll",
            "msvcp140-a4c2.dll",
            "_multiarray_umath.cp312-win_amd64.pyd",
        ], loaded
        fails = [ln for ln in lines if " FAIL " in ln]
        assert len(fails) == 1, lines
        assert "msvcp140-a4c2.dll" in fails[0] and "WinError 1114" in fails[0], fails
        assert sum(" ok " in ln for ln in lines) == 2, lines
        assert [os.path.basename(p) for p, err in got if err] == ["msvcp140-a4c2.dll"], got
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"{PASS} names the failing DLL and its Windows error, the others ok")


def test_is_a_no_op_off_windows():
    out = io.StringIO()
    calls = []
    got = windll_probe.main(platform="linux", loader=calls.append, numpy_dir="/nowhere", out=out)
    assert got == [] and calls == [] and out.getvalue() == "", (got, calls, out.getvalue())
    print(f"{PASS} prints and loads nothing off Windows")


def test_never_raises():
    def explode(path):
        raise RuntimeError("a loader that does not even raise OSError")

    tmp = tempfile.mkdtemp()
    try:
        site = _fake_site(tmp)
        out = io.StringIO()
        windll_probe.main(platform="win32", loader=explode, numpy_dir=os.path.join(site, "numpy"), out=out)
        assert "probe failed: RuntimeError" in out.getvalue(), out.getvalue()
        # a numpy dir that is not there is said, not raised
        out = io.StringIO()
        windll_probe.main(platform="win32", loader=lambda p: None, numpy_dir=os.path.join(tmp, "gone"), out=out)
        # and with no WinDLL at all (what ctypes has off Windows)
        out = io.StringIO()
        windll_probe.main(platform="win32", out=out)
        assert "[windll_probe]" in out.getvalue(), out.getvalue()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"{PASS} never raises: a bad loader, a missing numpy dir, no WinDLL")


def test_server_startup_prints_the_probe_and_keeps_numpys_error_last():
    """The real server.py, started the way the shell starts it, with a numpy
    whose import fails as in 14928c4f. The probe is pointed at Windows and an
    injected loader (this test runs on any OS); everything else is real."""
    tmp = tempfile.mkdtemp()
    try:
        site = _fake_site(tmp)
        driver = (
            "import functools, os, runpy, sys\n"
            f"sys.path.insert(0, {site!r})\n"
            f"sys.path.insert(1, {HERE!r})\n"
            "import windll_probe\n"
            "def load(path):\n"
            "    if 'msvcp140' in os.path.basename(path):\n"
            f"        raise OSError({WINERR!r})\n"
            "windll_probe.main = functools.partial(windll_probe.main, platform='win32', loader=load)\n"
            f"runpy.run_path({os.path.join(HERE, 'server.py')!r}, run_name='__main__')\n"
        )
        env = dict(os.environ, SINDRI_SIDECAR_PORT="1", SINDRI_DISK_CACHE="0")
        p = subprocess.run(
            [sys.executable, "-c", driver], cwd=HERE, env=env, capture_output=True, text=True, timeout=120
        )
        err = p.stderr
        assert p.returncode != 0, f"server.py started with a numpy that cannot import: {err}"
        assert "[windll_probe] FAIL numpy.libs" in err and "msvcp140-a4c2.dll" in err, err
        # the probe comes BEFORE the traceback, and numpy's line ends it
        assert err.index("[windll_probe]") < err.index("Traceback"), err
        last = [ln.strip() for ln in err.splitlines() if ln.strip()][-1]
        assert last == NUMPY_TAIL, f"the last stderr line changed: {last!r}"
        assert "DLL load failed" in last  # what is_dll_init_failure matches on
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"{PASS} server startup: probe first, numpy's own error still the last line")


def test_a_probe_that_cannot_import_still_leaves_numpys_error_last():
    tmp = tempfile.mkdtemp()
    try:
        site = _fake_site(tmp)
        driver = (
            "import runpy, sys\n"
            f"sys.path.insert(0, {site!r})\n"
            "sys.modules['windll_probe'] = None  # import windll_probe now raises ImportError\n"
            f"runpy.run_path({os.path.join(HERE, 'server.py')!r}, run_name='__main__')\n"
        )
        p = subprocess.run(
            [sys.executable, "-c", driver], cwd=HERE, capture_output=True, text=True, timeout=120
        )
        assert p.returncode != 0
        assert "During handling" not in p.stderr, p.stderr
        last = [ln.strip() for ln in p.stderr.splitlines() if ln.strip()][-1]
        assert last == NUMPY_TAIL, f"the last stderr line changed: {last!r}"
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"{PASS} a probe that cannot even import leaves numpy's error last")


def test_an_import_failure_that_is_not_a_dll_load_runs_no_probe():
    tmp = tempfile.mkdtemp()
    try:
        site = os.path.join(tmp, "site")
        os.makedirs(os.path.join(site, "numpy"))
        with open(os.path.join(site, "numpy", "__init__.py"), "w") as f:
            f.write("raise ImportError('No module named numpy._core._multiarray_umath')\n")
        driver = (
            "import functools, runpy, sys\n"
            f"sys.path.insert(0, {site!r})\n"
            f"sys.path.insert(1, {HERE!r})\n"
            "import windll_probe\n"
            "windll_probe.main = functools.partial(windll_probe.main, platform='win32', loader=lambda p: None)\n"
            f"runpy.run_path({os.path.join(HERE, 'server.py')!r}, run_name='__main__')\n"
        )
        p = subprocess.run(
            [sys.executable, "-c", driver], cwd=HERE, capture_output=True, text=True, timeout=120
        )
        assert p.returncode != 0
        assert "[windll_probe]" not in p.stderr, p.stderr
        assert p.stderr.strip().splitlines()[-1].endswith("No module named numpy._core._multiarray_umath"), p.stderr
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"{PASS} any other import failure is left alone")


def test_cpu_features_are_unknown_not_absent_before_windows_2004():
    # Windows answers 0 for PF 36-40 before build 19041 on ANY CPU: reading
    # that as "no SSE4.2" would tell every such user their CPU is too old.
    assert windll_probe.cpu_features(build=18363, is_present=lambda pf: 0) is None
    assert windll_probe.cpu_features(build=None, is_present=lambda pf: 1) is None
    got = windll_probe.cpu_features(build=19045, is_present=lambda pf: pf in (36,))
    assert got == {"ssse3": True, "sse4_1": False, "sse4_2": False, "avx": False, "avx2": False}, got
    print(f"{PASS} cpu features: unknown before Windows 10 2004, read after")


def test_needs_x86_64_v2_from_numpy_2_4_on():
    assert not windll_probe.needs_x86_64_v2("2.3.5")
    assert not windll_probe.needs_x86_64_v2("1.26.4")
    assert windll_probe.needs_x86_64_v2("2.4.0rc1")
    assert windll_probe.needs_x86_64_v2("2.5.1")
    assert windll_probe.needs_x86_64_v2("3.0.0")
    assert not windll_probe.needs_x86_64_v2(None)
    assert not windll_probe.needs_x86_64_v2("garbage")
    print(f"{PASS} numpy 2.4 on needs x86-64-v2, older does not")


def test_cpu_verdict_only_when_sse42_is_reported_absent():
    old = {"ssse3": False, "sse4_1": False, "sse4_2": False, "avx": False, "avx2": False}
    new = dict(old, ssse3=True, sse4_1=True, sse4_2=True)
    v = windll_probe.cpu_verdict(platform="win32", machine="AMD64", features=old, version="2.5.1")
    assert v and windll_probe.CPU_TOO_OLD in v and "2.5.1" in v, v
    # the Rust shell matches these words case-insensitively (sidecar.rs is_cpu_too_old)
    assert "lacks sse4.2" in v.lower(), v
    for kwargs in (
        dict(platform="win32", machine="AMD64", features=new, version="2.5.1"),  # CPU fine
        dict(platform="win32", machine="AMD64", features=None, version="2.5.1"),  # unknown
        dict(platform="win32", machine="AMD64", features=old, version="2.3.5"),  # numpy fine
        dict(platform="win32", machine="AMD64", features=old, version=None),  # numpy unknown
        dict(platform="win32", machine="ARM64", features=old, version="2.5.1"),  # not x86
        dict(platform="linux", machine="x86_64", features=old, version="2.5.1"),  # not Windows
    ):
        assert windll_probe.cpu_verdict(**kwargs) is None, kwargs
    print(f"{PASS} cpu verdict: only a reported-absent SSE4.2 with numpy 2.4+ on x86-64 Windows")


def test_probe_names_the_cpu_and_its_verdict():
    tmp = tempfile.mkdtemp()
    try:
        site = _fake_site(tmp)
        load, _ = _loader_failing_on("_multiarray_umath")
        old = {"ssse3": False, "sse4_1": False, "sse4_2": False, "avx": False, "avx2": False}
        saved = (windll_probe._cpu_name, windll_probe.cpu_features, windll_probe.numpy_version)
        windll_probe._cpu_name = lambda: "AMD Phenom(tm) II X4 965 Processor"
        windll_probe.cpu_features = lambda build=None, is_present=None: dict(old)
        windll_probe.numpy_version = lambda: "2.5.1"
        try:
            out = io.StringIO()
            windll_probe.main(platform="win32", loader=load, numpy_dir=os.path.join(site, "numpy"), out=out)
        finally:
            windll_probe._cpu_name, windll_probe.cpu_features, windll_probe.numpy_version = saved
        text = out.getvalue()
        assert "[windll_probe] cpu AMD Phenom(tm) II X4 965 Processor" in text, text
        assert "sse4_2=no" in text, text
        assert "[windll_probe] numpy 2.5.1 needs x86-64-v2" in text, text
        assert "[windll_probe] verdict: this processor lacks SSE4.2" in text, text
        # the DLL lines still follow, with the extension itself failing
        assert "FAIL numpy\\_core\\_multiarray_umath" in text.replace("/", "\\"), text
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"{PASS} probe names the CPU, its instruction sets, numpy's need and the verdict")


def test_server_startup_on_a_cpu_without_sse42_ends_with_a_fatal_cpu_line():
    """97358a30 end to end: the real server.py, a numpy that fails as it did
    in the field, and the probe told the CPU has no SSE4.2. The last stderr
    line must be the FATAL the Rust shell quotes and matches."""
    tmp = tempfile.mkdtemp()
    try:
        site = _fake_site(tmp)
        driver = (
            "import functools, runpy, sys\n"
            f"sys.path.insert(0, {site!r})\n"
            f"sys.path.insert(1, {HERE!r})\n"
            "import windll_probe\n"
            "windll_probe.main = functools.partial(windll_probe.main, platform='win32', loader=lambda p: None)\n"
            "old = dict(ssse3=False, sse4_1=False, sse4_2=False, avx=False, avx2=False)\n"
            "windll_probe.cpu_verdict = functools.partial(windll_probe.cpu_verdict, platform='win32',"
            " machine='AMD64', features=old, version='2.5.1')\n"
            f"runpy.run_path({os.path.join(HERE, 'server.py')!r}, run_name='__main__')\n"
        )
        env = dict(os.environ, SINDRI_SIDECAR_PORT="1", SINDRI_DISK_CACHE="0")
        p = subprocess.run(
            [sys.executable, "-c", driver], cwd=HERE, env=env, capture_output=True, text=True, timeout=120
        )
        err = p.stderr
        assert p.returncode == 1, (p.returncode, err)
        assert "Traceback" in err and NUMPY_TAIL in err, err  # numpy's error still in the log
        last = [ln.strip() for ln in err.splitlines() if ln.strip()][-1]
        assert last == (
            "FATAL: this processor lacks SSE4.2, which numpy 2.5.1 needs (x86-64-v2) "
            "(DLL load failed while importing _multiarray_umath)"
        ), f"last stderr line: {last!r}"
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"{PASS} server startup on a CPU without SSE4.2: a FATAL cpu line ends stderr")


if __name__ == "__main__":
    print("windll_probe: the Windows numpy DLL diagnostic")
    test_names_the_dll_that_fails_with_its_windows_error()
    test_is_a_no_op_off_windows()
    test_never_raises()
    test_server_startup_prints_the_probe_and_keeps_numpys_error_last()
    test_a_probe_that_cannot_import_still_leaves_numpys_error_last()
    test_an_import_failure_that_is_not_a_dll_load_runs_no_probe()
    test_cpu_features_are_unknown_not_absent_before_windows_2004()
    test_needs_x86_64_v2_from_numpy_2_4_on()
    test_cpu_verdict_only_when_sse42_is_reported_absent()
    test_probe_names_the_cpu_and_its_verdict()
    test_server_startup_on_a_cpu_without_sse42_ends_with_a_fatal_cpu_line()
    print("all windll_probe tests passed")
