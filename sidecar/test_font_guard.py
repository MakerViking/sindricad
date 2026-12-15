"""Tests for font_guard.py. Run: uv run python test_font_guard.py

The bug being guarded is Windows-only in the wild (C:\\Windows\\Fonts holds font
files fontTools refuses), but the MECHANISM is portable: build123d scans a folder
at import time and one bad file aborts the whole import. So these tests build a
poisoned font folder in /tmp and prove, on this machine, that

  * build123d's own register_folder DOES raise on it (the field crash, reproduced),
  * with the guard installed it does NOT, and
  * a genuine font in the same folder still gets through.
"""

import glob as glob_module
import os
import tempfile

import font_guard

font_guard.ensure()  # installs the guard and imports build123d

from build123d.text import FontManager

PASS = []
FAIL = []


def check(name, cond):
    (PASS if cond else FAIL).append(name)
    print(f"  [{'PASS' if cond else 'FAIL'}] {name}")


# The two shapes that actually took the sidecar down in the field.
COLLECTION = b"ttcf\x00\x01\x00\x00" + b"\x00" * 32  # TTLibFileIsCollectionError
NOT_A_FONT = b"MZ\x90\x00" + b"\x00" * 32  # "bad sfntVersion" (a .fon is a DOS binary)


def _real_font():
    """Any genuine .ttf on this box, or None if the machine has no fonts."""
    for root in ("/usr/share/fonts", "/usr/local/share/fonts"):
        hits = glob_module.glob(os.path.join(root, "**", "*.ttf"), recursive=True)
        for path in hits:
            with open(path, "rb") as fh:
                if fh.read(4) == b"\x00\x01\x00\x00":
                    return path
    return None


def _poisoned_folder(tmp):
    """A folder shaped like C:\\Windows\\Fonts: two files build123d cannot open."""
    with open(os.path.join(tmp, "collection.ttf"), "wb") as fh:
        fh.write(COLLECTION)  # a collection wearing the wrong extension
    with open(os.path.join(tmp, "bitmap.ttf"), "wb") as fh:
        fh.write(NOT_A_FONT)
    with open(os.path.join(tmp, "collection.ttc"), "wb") as fh:
        fh.write(COLLECTION)  # correctly named: build123d routes this to TTCollection


def test_is_loadable():
    print("test_is_loadable")
    with tempfile.TemporaryDirectory() as tmp:
        _poisoned_folder(tmp)
        check(
            "a collection named .ttf is rejected",
            not font_guard._is_loadable(os.path.join(tmp, "collection.ttf")),
        )
        check(
            "a collection named .ttc is kept",
            font_guard._is_loadable(os.path.join(tmp, "collection.ttc")),
        )
        check(
            "a non-sfnt file is rejected",
            not font_guard._is_loadable(os.path.join(tmp, "bitmap.ttf")),
        )
        check(
            "a missing file is rejected, not raised on",
            not font_guard._is_loadable(os.path.join(tmp, "nope.ttf")),
        )
    real = _real_font()
    if real is None:
        check("SKIPPED: no system .ttf on this machine to test against", True)
    else:
        check(f"a real font is kept ({os.path.basename(real)})", font_guard._is_loadable(real))


def test_only_font_globs_are_touched():
    print("test_only_font_globs_are_touched")
    check("*.ttf pattern is filtered", font_guard._looks_like_a_font_scan("/x/*ttf"))
    check("*.otf pattern is filtered", font_guard._looks_like_a_font_scan("/x/*otf"))
    check("*.ttc pattern is filtered", font_guard._looks_like_a_font_scan("/x/*ttc"))
    check("an unrelated glob is left alone", not font_guard._looks_like_a_font_scan("/x/*.py"))
    check("a non-str pattern is left alone", not font_guard._looks_like_a_font_scan(b"/x/*ttf"))

    # and the wrapper must really pass other callers through untouched
    with tempfile.TemporaryDirectory() as tmp:
        open(os.path.join(tmp, "a.py"), "w").close()
        original = font_guard._install(drop_everything=False)
        try:
            got = glob_module.glob(os.path.join(tmp, "*.py"))
        finally:
            glob_module.glob = original
        check("non-font glob still returns its results", len(got) == 1)


def test_the_field_crash_and_its_fix():
    print("test_the_field_crash_and_its_fix")
    manager = FontManager()
    # Each poison ALONE, so both field failures are proven, not just whichever
    # one glob happened to return first.
    poisons = [
        ("collection.ttf", COLLECTION, "TTLibFileIsCollectionError"),  # report dd2c892f, 0.1.100
        ("bitmap.ttf", NOT_A_FONT, "TTLibError"),  # reports 2f888165 / 1af9a0ad / eab14e58
    ]
    for name, content, expected in poisons:
        with tempfile.TemporaryDirectory() as tmp:
            with open(os.path.join(tmp, name), "wb") as fh:
                fh.write(content)

            # 1. reproduce: this is what happens to a Windows user today.
            raised = None
            try:
                manager.register_folder(tmp)
            except Exception as exc:  # noqa: BLE001 — the exception IS the assertion
                raised = exc
            check(
                f"{name} unguarded raises {expected} "
                f"(got {type(raised).__name__ if raised else 'NO exception'})",
                type(raised).__name__ == expected,
            )

            # 2. the fix: same folder, guard installed.
            original = font_guard._install(drop_everything=False)
            try:
                manager.register_folder(tmp)
                survived = True
            except Exception as exc:  # noqa: BLE001
                print(f"    guarded call still raised: {type(exc).__name__}: {exc}")
                survived = False
            finally:
                glob_module.glob = original
            check(f"{name} guarded does not raise", survived)


def test_a_real_font_survives_the_guard():
    print("test_a_real_font_survives_the_guard")
    real = _real_font()
    if real is None:
        check("SKIPPED: no system .ttf on this machine", True)
        return
    manager = FontManager()
    with tempfile.TemporaryDirectory() as tmp:
        _poisoned_folder(tmp)
        # a good font sitting in the same folder as the poison must still register
        with open(real, "rb") as src, open(os.path.join(tmp, "good.ttf"), "wb") as dst:
            dst.write(src.read())
        original = font_guard._install(drop_everything=False)
        try:
            names = manager.register_folder(tmp)
        finally:
            glob_module.glob = original
        check(f"the good font registered ({names})", len(names) > 0)


def test_build123d_actually_imported():
    print("test_build123d_actually_imported")
    import build123d

    check("build123d is importable through the guard", hasattr(build123d, "Box"))
    check("glob.glob was restored afterwards", glob_module.glob.__name__ == "glob")


def _child_commands():
    """Every `python -c` program the sidecar spawns, as (file, code) pairs:
    the string right after a `"-c",` in each module."""
    import re

    here = os.path.dirname(os.path.abspath(__file__))
    out = []
    for name in sorted(os.listdir(here)):
        if not name.endswith(".py") or name.startswith("test_"):
            continue
        src = open(os.path.join(here, name), encoding="utf-8").read()
        for m in re.finditer(r'"-c",\s*\n?\s*"([^"]+)"', src):
            out.append((name, m.group(1)))
    return out


def test_every_probe_child_guards_its_fonts():
    """A probe child is a fresh interpreter: it does not inherit the worker's
    guard, so one that imports builder (and with it build123d) before
    font_guard.ensure() dies on the same unreadable Windows font the guard
    exists for. The taper and text-bevel probes did, and their failure read as
    "sloped walls don't work on 13 of 13 letters" (audit 2026-12-11)."""
    print("test_every_probe_child_guards_its_fonts")
    cmds = _child_commands()
    check(f"found the probe children ({len(cmds)})", len(cmds) >= 5)
    for name, code in cmds:
        imports_b123d = "import builder" in code or "build123d" in code
        if not imports_b123d:
            continue  # shell_sandbox: deliberately never imports build123d
        g = code.find("font_guard.ensure()")
        b = min(i for i in (code.find("import builder"), code.find("build123d")) if i >= 0)
        check(f"{name}: {code!r} runs font_guard.ensure() before build123d", 0 <= g < b)


def test_every_probe_child_dies_with_its_worker():
    """A child of a worker that was killed (Cancel, the stall watchdog) while
    the child sits in a hung kernel call was left running. Every builder probe
    entry point asks to die with its worker first thing."""
    print("test_every_probe_child_dies_with_its_worker")
    import ast
    import re

    here = os.path.dirname(os.path.abspath(__file__))
    src = open(os.path.join(here, "builder.py"), encoding="utf-8").read()
    entries = set(re.findall(r'"-c",\s*\n?\s*"[^"]*builder\.(\w+)\(\)"', src))
    check(f"found the builder probe entry points ({sorted(entries)})", len(entries) >= 3)
    tree = ast.parse(src)
    fns = {n.name: n for n in tree.body if isinstance(n, ast.FunctionDef)}
    for name in sorted(entries):
        body = [st for st in fns[name].body
                if not (isinstance(st, ast.Expr) and isinstance(st.value, ast.Constant))]
        first = body[0] if body else None
        ok = (isinstance(first, ast.Expr) and isinstance(first.value, ast.Call)
              and getattr(first.value.func, "id", None) == "_die_with_worker")
        check(f"{name} calls _die_with_worker() first", ok)


def main():
    test_is_loadable()
    test_only_font_globs_are_touched()
    test_the_field_crash_and_its_fix()
    test_a_real_font_survives_the_guard()
    test_build123d_actually_imported()
    test_every_probe_child_guards_its_fonts()
    test_every_probe_child_dies_with_its_worker()

    print(f"\n{len(PASS)} passed, {len(FAIL)} failed")
    if FAIL:
        print("FAILURES:", ", ".join(FAIL))
        raise SystemExit(1)


if __name__ == "__main__":
    main()
