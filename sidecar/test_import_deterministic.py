"""The same file always imports to the same body, however loaded the machine is.

Strategy 2026-11-22 item 5 (Thomas, 2026-11-23: drop the wall-clock deadline
once the mesh shows first). Recognition used to race a deadline derived from
the import's stall budget (`builder._recog_deadline`), so a stage that did not
fit the time left was skipped: one file gave 1,734 or 900 faces depending on
load. With the mesh drawn first the user is not left staring at nothing, so the
deadline goes; the stall budget (wait, or Stop?) stays as the guard for a true
hang, and Stop stays.

The load is simulated by moving `builder._recog_clock`: after the import
starts, it reads 300 s later than it is, which is what a machine so busy that
every stage runs late looks like to the old deadline (60% of a 90 s floor).
The body must be the same as on an idle clock. A true hang is still capped:
read a million seconds late, the optional stages are skipped and the import
still lands a body (`builder.RECOG_HARD_CAP_X`). Thomas's case is checked too when it is on this
machine (local only, never committed).

Run: `.venv/bin/python test_import_deterministic.py` from sidecar/.
"""
import os
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault("SINDRI_DISK_CACHE", "0")
_ROOT = tempfile.mkdtemp(prefix="sindri-import-det-")
os.environ["SINDRI_BLOB_DIR"] = os.path.join(_ROOT, "blobs")

PASS = "PASS"
CASE = os.environ.get("SINDRI_IMPORT_CASE_FILE", "")  # a user's file: never committed


def _bored_plate():
    from build123d import Box, Cylinder, Pos, export_stl

    p = os.path.join(_ROOT, "plate.stl")
    part = Box(40, 30, 8) - Pos(8, 0, 0) * Cylinder(5, 20) - Pos(-10, 5, 0) * Cylinder(3, 20)
    export_stl(part, p, tolerance=0.01, angular_tolerance=0.1)
    return p


def _signature(path):
    import builder

    r = builder.import_geometry(path, "stl")
    shape = builder._import_shape({"geom": r["geom"]})
    return (r["faces"], r.get("fitted"), r.get("faceted"), round(sum(s.volume for s in shape.solids()), 3))


def _late_clock(late_s=300.0):
    """A clock that reads true time on its first call (the import's start)
    and `late_s` later on every call after: every stage is late."""
    calls = []

    def clock():
        calls.append(1)
        return time.monotonic() + (0.0 if len(calls) == 1 else late_s)

    return clock


def _late(path, late_s=300.0):
    import builder

    real = builder._recog_clock
    builder._recog_clock = _late_clock(late_s)
    try:
        return _signature(path)
    finally:
        builder._recog_clock = real


def _both(path):
    return _signature(path), _late(path)


def test_a_bored_plate_imports_the_same_late_or_on_time():
    idle, late = _both(_bored_plate())
    assert idle == late, f"idle {idle} vs late {late}"
    assert idle[1] and idle[1] > 0, idle
    print(f"{PASS} a bored plate: {idle[0]} faces ({idle[1]} fitted) on an idle clock and on a late one")


def test_a_true_hang_is_still_capped():
    """Past the hard cap (a clock a million seconds late) the optional stages
    are refused and the import still ships a body: the cap is a hang guard."""
    import builder

    assert getattr(builder, "RECOG_HARD_CAP_X", 0) >= 4, "no generous hard cap on recognition"
    faces, fitted, faceted, vol = _late(_bored_plate(), late_s=1e6)
    assert faces > 0 and vol > 0, (faces, vol)
    print(f"{PASS} a million seconds late, the import still lands a body ({faces} faces)")


def test_the_case_imports_the_same_late_or_on_time():
    if not CASE or not os.path.exists(CASE):
        print("SKIP the case file is not given (SINDRI_IMPORT_CASE_FILE)")
        return
    idle, late = _both(CASE)
    assert idle == late, f"idle {idle} vs late {late}"
    print(f"{PASS} the case: {idle[0]} faces on an idle clock and on a late one")


if __name__ == "__main__":
    print("import determinism (no recognition deadline)")
    test_a_bored_plate_imports_the_same_late_or_on_time()
    test_a_true_hang_is_still_capped()
    if "--case" in sys.argv:
        test_the_case_imports_the_same_late_or_on_time()
    print("all passed")
