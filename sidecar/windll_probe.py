"""Which DLL in numpy's load chain refuses to load, for a Windows startup failure.

Field report 14928c4f (0.1.232, Windows): the engine never started because
`import numpy` died with "DLL load failed while importing _multiarray_umath",
Windows error 1114: a DLL was found and mapped, and then its init routine
returned FALSE. Every DLL in that chain ships with the runtime (numpy vendors
OpenBLAS and msvcp140 in numpy.libs, python-build-standalone puts vcruntime140
next to python.exe), so the log could not say which one failed or why, and the
user's machine is the only place that can answer it. Security software hooking
or blocking a DLL at load is the likeliest cause.

server.py calls main() only when its `import numpy` fails that way, and then
re-raises numpy's own ImportError unchanged (unless cpu_verdict() has a
verdict, see the last paragraph). That order is load-bearing: the
Rust shell reads the LAST stderr line as the cause (sidecar.rs classify_exit),
and is_dll_init_failure needs it to stay numpy's "Original error was: DLL load
failed ...". So everything here goes to stderr BEFORE the traceback, and nothing
here may raise: a diagnostic that breaks the error it is diagnosing is worse
than none.

No numpy import (it is the thing that just failed): numpy is located with
importlib.util.find_spec, which finds the package without running it.

Field report 97358a30 (0.1.271, Windows 10 19045) answered the question this
probe was written to ask: every DLL in numpy.libs loaded, and the extension
itself (_multiarray_umath.pyd) failed with 1114. That fits a CPU older than
the numpy build's instruction baseline (the report carried no CPU model, so it
is not confirmed; the lines below exist so the next report says): numpy 2.4 raised the x86-64
baseline to x86-64-v2 (SSE4.2, POPCNT; numpy/numpy#32794 is the same error on
an Athlon II), and on Windows the extension dies in its DLL init before numpy's
own friendly "your machine doesn't support" check can run. So the probe also
names the CPU and its instruction sets, and cpu_verdict() says when the CPU
cannot run the bundled numpy at all, which server.py turns into the cause the
user sees (reinstalling or switching off antivirus cannot fix that).
"""

import ctypes
import importlib.metadata
import importlib.util
import os
import platform as _platform
import re
import sys

TAG = "[windll_probe]"

# IsProcessorFeaturePresent ids (processthreadsapi.h). Windows only reports
# 36-40 from Windows 10 2004 (build 19041) on; an older build answers 0 for
# every one of them, which would read as "no SSE4.2" on any CPU, so below that
# build the features are unknown, never absent.
PF_FEATURES = (("ssse3", 36), ("sse4_1", 37), ("sse4_2", 38), ("avx", 39), ("avx2", 40))
PF_REPORTED_SINCE_BUILD = 19041

# The words the Rust shell matches to tell the user their CPU is too old
# (sidecar.rs is_cpu_too_old). Change both together.
CPU_TOO_OLD = "lacks SSE4.2"

_UNSET = object()


def _numpy_dir():
    spec = importlib.util.find_spec("numpy")
    if spec is None or not spec.submodule_search_locations:
        return None
    return list(spec.submodule_search_locations)[0]


def _chain(numpy_dir):
    """The files to load, in load order: numpy.libs (the vendored DLLs the
    extension links against) first, then the extension itself."""
    libs = os.path.join(os.path.dirname(numpy_dir), "numpy.libs")
    files = []
    if os.path.isdir(libs):
        files += [os.path.join(libs, n) for n in sorted(os.listdir(libs)) if n.lower().endswith(".dll")]
    core = os.path.join(numpy_dir, "_core")
    if os.path.isdir(core):
        files += [
            os.path.join(core, n)
            for n in sorted(os.listdir(core))
            if n.startswith("_multiarray_umath") and n.lower().endswith(".pyd")
        ]
    return files


def _cpu_name():
    """The CPU's marketing name from the registry, or None. Never raises."""
    try:
        import winreg

        key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DESCRIPTION\System\CentralProcessor\0")
        try:
            return str(winreg.QueryValueEx(key, "ProcessorNameString")[0]).strip() or None
        finally:
            winreg.CloseKey(key)
    except Exception:  # noqa: BLE001
        return None


def _windows_build():
    winver = getattr(sys, "getwindowsversion", None)
    try:
        return winver().build if winver else None
    except Exception:  # noqa: BLE001
        return None


def cpu_features(build=_UNSET, is_present=None):
    """{name: bool} for PF_FEATURES, or None when this Windows build cannot
    report them (see PF_REPORTED_SINCE_BUILD) or the call is unavailable."""
    build = _windows_build() if build is _UNSET else build
    if build is None or build < PF_REPORTED_SINCE_BUILD:
        return None
    try:
        if is_present is None:
            is_present = ctypes.windll.kernel32.IsProcessorFeaturePresent
        return {name: bool(is_present(pf)) for name, pf in PF_FEATURES}
    except Exception:  # noqa: BLE001
        return None


def numpy_version():
    """The installed numpy's version from its metadata (no import), or None."""
    try:
        return importlib.metadata.version("numpy")
    except Exception:  # noqa: BLE001
        return None


def needs_x86_64_v2(version):
    """Whether this numpy version's x86-64 wheels require x86-64-v2 (2.4 on)."""
    m = re.match(r"(\d+)\.(\d+)", version or "")
    return bool(m) and (int(m.group(1)), int(m.group(2))) >= (2, 4)


def cpu_verdict(platform=None, machine=None, features=_UNSET, version=_UNSET):
    """One sentence when this CPU certainly cannot run the installed numpy,
    else None. Only a reported ABSENT SSE4.2 counts: unknown is never a
    verdict, so a Windows build that cannot report features, ARM64 or a
    numpy older than 2.4 all answer None. Never raises."""
    try:
        platform = sys.platform if platform is None else platform
        if platform != "win32":
            return None
        machine = _platform.machine() if machine is None else machine
        if machine.upper() not in ("AMD64", "X86_64"):
            return None
        version = numpy_version() if version is _UNSET else version
        if not needs_x86_64_v2(version):
            return None
        features = cpu_features() if features is _UNSET else features
        if not features or features.get("sse4_2", True):
            return None
        return f"this processor {CPU_TOO_OLD}, which numpy {version} needs (x86-64-v2)"
    except Exception:  # noqa: BLE001
        return None


def _print_cpu(out, platform):
    name = _cpu_name()
    print(f"{TAG} cpu {name or 'unknown'}", file=out)
    feats = cpu_features()
    if feats is None:
        print(f"{TAG} cpu features not reported by this Windows build (needs build {PF_REPORTED_SINCE_BUILD}+)", file=out)
    else:
        print(f"{TAG} cpu features " + " ".join(f"{k}={'yes' if v else 'no'}" for k, v in feats.items()), file=out)
    version = numpy_version()
    need = "x86-64-v2 (SSE4.2, POPCNT)" if needs_x86_64_v2(version) else "no x86-64-v2"
    print(f"{TAG} numpy {version or 'unknown'} needs {need}", file=out)
    verdict = cpu_verdict(platform=platform, features=feats, version=version)
    if verdict:
        print(f"{TAG} verdict: {verdict}", file=out)


def main(platform=None, loader=None, numpy_dir=None, out=None):
    """Print the Windows version and one line per DLL in the chain to stderr.

    Returns [(path, error text or None)], empty when nothing was probed (not
    Windows, numpy not found, or the probe itself failed). The arguments exist
    so a test can drive the Windows branch anywhere; the app passes none."""
    platform = sys.platform if platform is None else platform
    out = sys.stderr if out is None else out
    if platform != "win32":
        return []
    results = []
    try:
        loader = ctypes.WinDLL if loader is None else loader
        winver = getattr(sys, "getwindowsversion", None)
        print(f"{TAG} windows {tuple(winver()) if winver else 'unknown'} on {_platform.machine()}", file=out)
        try:
            _print_cpu(out, platform)
        except Exception as e:  # noqa: BLE001 -- the DLL lines below matter more
            print(f"{TAG} cpu probe failed: {type(e).__name__}: {e}", file=out)
        numpy_dir = _numpy_dir() if numpy_dir is None else numpy_dir
        if numpy_dir is None:
            print(f"{TAG} numpy not found on sys.path", file=out)
            return results
        site = os.path.dirname(numpy_dir)
        for path in _chain(numpy_dir):
            name = os.path.relpath(path, site)
            try:
                loader(path)
            except OSError as e:
                results.append((path, str(e)))
                print(f"{TAG} FAIL {name}: {e}", file=out)
            else:
                results.append((path, None))
                print(f"{TAG} ok   {name}", file=out)
    except Exception as e:  # noqa: BLE001 -- see the module docstring
        print(f"{TAG} probe failed: {type(e).__name__}: {e}", file=out)
    try:
        out.flush()
    except Exception:  # noqa: BLE001
        pass
    return results
