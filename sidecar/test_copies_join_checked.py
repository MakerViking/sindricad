"""A Pattern or Mirror never keeps a broken join of a body with its own copies.

Round 0101. `_tidied_bool` refuses a broken join of copies only when the
tidy-up's checks found it out, and those ran only on a body carrying an
import's tolerances. On a body made here nothing looked at the result:

1. A rectangular pattern at a pitch equal to the part's overall width, so a
   round boss of one copy touches the flat side of the next along a line: the
   kernel's fuse came back as ONE solid of NO volume, BRepCheck invalid, and
   the chip stayed green. A later hole through either copy was then refused
   as "removed nothing".
2. A circular pattern of six overlapping copies of a filleted slot: the fuse
   chain lost material on the way and came back with no solid at all, green.
3. A Mirror of a shelled block across its own open end: the kernel's join was
   sound and the tidy-up after it broke it, green.

Now each step of a pattern is refused when it holds less than went into it,
the finished pattern and every Mirror have their shells and solids checked
(`_structure_sound`), and a tidy-up that breaks a sound join is not taken. The
documents are the fuzz chains that found them, with round numbers where they
survive it.

All three were broken in their shells and solids with every face valid, so
that is what is looked at, and not a BRepCheck of the whole body: one of
those per Mirror and per pattern, with three volumes measured per join, made
a Mirror or an overlapping pattern of a 1,786-face body 30% to 120% slower.
The tests at the end hold the price down: no whole-body check on a join that
is sound, and each shape's volume measured once.

The real kernel decides the first three tests, so they accept the correct
union as well as the refusal (another OCCT build may get the join right);
what they never accept is the broken body. The next three inject the kernel's
verdict and are exact.

Run:  uv run python test_copies_join_checked.py
"""

import copy

from OCP.BRepCheck import BRepCheck_Analyzer

import builder
from builder import rebuild

PASS = "✓"


def _sound(shape):
    return bool(shape.solids()) and BRepCheck_Analyzer(shape.wrapped, True).IsValid()


def _run(doc):
    """(errors, the pattern's body before the last feature, the same body after it)."""
    snaps = []
    _part, errors, _bodies = rebuild(doc, diagnostics=[], snapshots_out=snaps)
    snaps = dict(snaps)
    n = len(doc["features"])
    return errors, snaps[n - 2]["bodies"][-1]["shape"], snaps[n - 1]["bodies"][-1]["shape"]


# --- 1: copies that touch along a line -------------------------------------------

def _boss_block(spacing, count=2):
    """Block 40 x 30 x 10 with a round boss (r 14) hanging over its left side:
    48 mm wide overall, so at a pitch of 48 each boss just touches the flat
    side of the next block."""
    return {"parameters": {}, "features": [
        {"id": "f1", "type": "box", "length": 40, "width": 30, "height": 10},
        {"id": "s2", "type": "sketch", "plane": {"origin": [0, 0, 2], "normal": [0, 0, 1], "xdir": [1, 0, 0]},
         "entities": [{"type": "circle", "id": "e1", "radius": 14, "x": -14, "y": -7}]},
        {"id": "x3", "type": "extrude", "sketch": "s2", "distance": -15, "operation": "join",
         "regions": [[-14, -7, 2]], "regionEntities": [["e1"]], "regionHoleEntities": [[]],
         "joinTouchingOnly": True, "hiddenBodies": []},
        {"id": "t4", "type": "patternRect", "countX": count, "countY": 1, "spacingX": spacing, "spacingY": 60},
    ]}


def test_a_pattern_whose_copies_touch_along_a_line():
    """RED before: no error; 2 x 1 left one invalid solid of volume 0.0 and
    3 x 1 an invalid solid holding one copy of three."""
    for count in (2, 3):
        errors, src, out = _run(_boss_block(48, count))
        if errors:
            assert errors[0]["feature_id"] == "t4" and "Pattern came back broken" in errors[0]["message"], errors
            assert abs(out.volume - src.volume) < 1e-6 and _sound(out), \
                f"a refused pattern changed the body: {out.volume} of {src.volume}"
            print(f"{PASS} {count} x 1 at a pitch where the copies touch along a line: refused, the body kept")
        else:
            assert _sound(out), f"{count} x 1: the pattern kept a broken body"
            assert abs(out.volume - count * src.volume) < 1e-3 * src.volume, (out.volume, src.volume)
            print(f"{PASS} {count} x 1 at a pitch where the copies touch along a line: {out.volume:.1f} mm3, sound")


def test_the_same_pattern_a_little_closer_or_wider_still_builds():
    for spacing, solids in ((47.5, 1), (48.5, 2)):
        errors, src, out = _run(_boss_block(spacing))
        assert not errors, errors
        assert _sound(out) and len(out.solids()) == solids, (spacing, len(out.solids()))
        assert src.volume < out.volume <= 2 * src.volume + 1e-6, (spacing, out.volume, src.volume)
        print(f"{PASS} the same pattern at {spacing:g} mm builds: {out.volume:.1f} mm3 in {solids} solid(s)")


# --- 2: overlapping copies about an axis ------------------------------------------

def _filleted_slot(count):
    return {"parameters": {}, "features": [
        {"id": "s1", "type": "sketch", "plane": "XZ",
         "entities": [{"type": "slot", "id": "e1", "x1": 0.5, "y1": -4.215, "x2": 0.5, "y2": 3.415,
                       "width": 9.95}]},
        {"id": "x2", "type": "extrude", "sketch": "s1", "distance": 8.3, "operation": "new",
         "regions": [[0.5, 0.0, -0.4]], "regionEntities": [["e1"]], "regionHoleEntities": [[]],
         "hiddenBodies": []},
        {"id": "b4", "type": "fillet", "radius": 1.74, "edges": [
            {"kind": "edge", "by": "match", "body": "body1",
             "fp": {"mid": [5.475, -8.3, -0.4], "dir": [0.0, 0.0, 1.0], "length": 7.63, "curve": "line",
                    "adj": [[0.0, -1.0, 0.0], [1.0, 0.0, 0.0]]}}]},
        {"id": "t9", "type": "patternCircular", "count": count, "angle": 18 * (count - 1), "axis": "Z"},
    ]}


def test_a_circular_pattern_never_leaves_an_empty_body():
    """RED before: at 6 copies no error and a body with 0 solids, 0 faces."""
    for count in (3, 6):
        errors, src, out = _run(_filleted_slot(count))
        assert src.volume > 1000 and _sound(src), "the fillet did not build: the test is not testing the pattern"
        if errors:
            assert errors[0]["feature_id"] == "t9", errors
            assert abs(out.volume - src.volume) < 1e-6 and _sound(out), \
                f"a refused pattern changed the body: {out.volume} of {src.volume}"
            print(f"{PASS} {count} overlapping copies about Z: refused "
                  f"({errors[0]['message'].split(':')[0]}), the body kept")
        else:
            # Each 18 degree step adds about a sixth of the part.
            assert _sound(out) and out.volume > src.volume * (1 + 0.1 * (count - 1)), (count, out.volume, src.volume)
            print(f"{PASS} {count} overlapping copies about Z: {out.volume:.1f} mm3, sound")


# --- 3: a Mirror the tidy-up broke ------------------------------------------------

_SHELLED_BLOCK_MIRRORED = {"parameters": {}, "features": [
    {"id": "s1", "type": "sketch", "plane": "YZ",
     "entities": [{"type": "rectangle", "id": "e1", "width": 17.69, "height": 21.96, "x": 0.3, "y": 1.7}]},
    {"id": "x2", "type": "extrude", "sketch": "s1", "distance": -19.0, "operation": "new",
     "regions": [[0.0, 0.3, 1.7]], "regionEntities": [["e2"]], "regionHoleEntities": [[]], "hiddenBodies": []},
    {"id": "s3", "type": "sketch", "plane": {"origin": [0.0, 0.0, 0.0], "normal": [1.0, 0.0, 0.0],
                                            "xdir": [0.0, 1.0, 0.0]},
     "entities": [{"type": "circle", "id": "e1", "radius": 0.85, "x": 0.455, "y": 1.75},
                  {"type": "circle", "id": "e2", "radius": 0.85, "x": 1.195, "y": 1.75}],
     "face": {"kind": "face", "by": "nearest", "point": [0.0, 0.3, 1.7], "body": "body1"}},
    {"id": "x4", "type": "extrude", "sketch": "s3", "distance": -20.0, "operation": "cut",
     "regions": [[0.0, -0.225, 1.75], [0.0, 0.825, 1.75], [0.0, 1.875, 1.75]],
     "regionEntities": [["e1", "e2"], ["e1", "e2"], ["e1", "e2"]],
     "regionHoleEntities": [[], [], []], "hiddenBodies": []},
    {"id": "h5", "type": "shell", "thickness": 0.8, "faces": [
        {"kind": "face", "by": "match", "body": "body1",
         "fp": {"centroid": [-19.0, 0.27865495109411764, 1.6979671381994392], "normal": [-1.0, 0.0, 0.0],
                "area": 85.76233215718051, "surface": "plane"}}]},
    {"id": "m8", "type": "mirror", "plane": "YZ"},
]}


def test_a_mirror_the_tidy_up_broke_comes_back_sound():
    """RED before: no error, and the mirrored body BRepCheck invalid (20
    faces), though the kernel's own join of the two halves was sound."""
    # The Shell itself is refused now, and rightly: 1352.5 mm3 with a face wound
    # inside out across the hole, where 1552.3 is right by hand. It is let through
    # here because its valid-by-BRepCheck answer is what broke the Mirror's tidy-up.
    real = builder._shell_refuse_wrong
    builder._shell_refuse_wrong = lambda shape, out, *a, **k: out
    try:
        errors, src, out = _run(copy.deepcopy(_SHELLED_BLOCK_MIRRORED))
    finally:
        builder._shell_refuse_wrong = real
    assert _sound(src), "the shell did not build: the test is not testing the Mirror"
    if errors:
        assert errors[0]["feature_id"] == "m8" and "Mirror came back broken" in errors[0]["message"], errors
        assert abs(out.volume - src.volume) < 1e-6 and _sound(out), (out.volume, src.volume)
        print(f"{PASS} a Mirror of a shelled block across its end: refused, the body kept")
    else:
        assert _sound(out), "the Mirror kept a broken body"
        assert abs(out.volume - 2 * src.volume) < 1e-6 * src.volume, (out.volume, src.volume)
        print(f"{PASS} a Mirror of a shelled block across its end: {out.volume:.1f} mm3, sound, "
              f"{len(out.faces())} faces")


# --- the kernel's verdict, injected ------------------------------------------------

def _plain_box(last):
    return {"parameters": {}, "features": [
        {"id": "b", "type": "box", "length": 40, "width": 30, "height": 10}, last]}  # x -20..20


_OVERLAPPING = {"id": "p", "type": "patternRect", "countX": 3, "countY": 1, "spacingX": 30, "spacingY": 60}
_MIRROR_AT_THE_END = {"id": "m", "type": "mirror",
                      "plane": {"origin": [20, 0, 0], "normal": [1, 0, 0], "xdir": [0, 1, 0]}}


class _JoinedIsInvalid:
    """The kernel's checks calling every shape that reaches past the box's own
    end (x = 20) broken, in its shells and solids (`_structure_sound`) and as
    a whole (BRepCheck): the box is sound and no join of it with a copy is."""

    def __enter__(self):
        import OCP.BRepCheck as bc
        from OCP.Bnd import Bnd_Box
        from OCP.BRepBndLib import BRepBndLib

        self.bc, self.real = bc, bc.BRepCheck_Analyzer
        self.real_structure = getattr(builder, "_structure_sound", None)

        def inside(shape):
            box = Bnd_Box()
            BRepBndLib.Add_s(shape, box)
            return box.Get()[3] < 20 + 1e-3

        class Checker:
            def __init__(self, shape, *a):
                self.shape = shape

            def IsValid(self):
                return inside(self.shape)

        bc.BRepCheck_Analyzer = Checker
        builder._structure_sound = inside
        return self

    def __exit__(self, *exc):
        self.bc.BRepCheck_Analyzer = self.real
        builder._structure_sound = self.real_structure


def test_a_native_pattern_the_kernel_joined_wrong_is_refused():
    """RED before: no error, the invalid join kept (a body made here was
    never checked)."""
    with _JoinedIsInvalid():
        _p, errors, bodies = rebuild(_plain_box(_OVERLAPPING))
    assert errors and errors[0]["feature_id"] == "p", errors
    assert "Pattern came back broken" in errors[0]["message"], errors[0]
    assert abs(bodies[0]["shape"].volume - 12000) < 1e-6, bodies[0]["shape"].volume
    _p, errors, bodies = rebuild(_plain_box(_OVERLAPPING))
    s = bodies[0]["shape"]
    assert not errors and abs(s.volume - 30000) < 1e-6 and len(s.faces()) == 6, (errors, s.volume)
    print(f"{PASS} a native pattern whose join is invalid is refused, the body kept; sound, it builds 30000 mm3")


def test_a_native_mirror_the_kernel_joined_wrong_is_refused():
    """RED before: no error."""
    with _JoinedIsInvalid():
        _p, errors, bodies = rebuild(_plain_box(_MIRROR_AT_THE_END))
    assert errors and errors[0]["feature_id"] == "m", errors
    assert "Mirror came back broken" in errors[0]["message"], errors[0]
    assert abs(bodies[0]["shape"].volume - 12000) < 1e-6, bodies[0]["shape"].volume
    _p, errors, bodies = rebuild(_plain_box(_MIRROR_AT_THE_END))
    s = bodies[0]["shape"]
    assert not errors and abs(s.volume - 24000) < 1e-6 and len(s.faces()) == 6, (errors, s.volume)
    print(f"{PASS} a native Mirror whose join is invalid is refused, the body kept; sound, it builds 24000 mm3")


def test_a_join_of_copies_that_comes_back_with_nothing_is_refused():
    """RED before: no error, and the body committed with no solid in it. Here
    the tidy-up hands back an empty shape, as the kernel's fuse did at the
    sixth copy; the body going in need not even be sound for this one."""
    from OCP.BRep import BRep_Builder
    from OCP.TopoDS import TopoDS_Compound

    def emptied(raw, *a, **kw):
        comp = TopoDS_Compound()
        BRep_Builder().MakeCompound(comp)
        return comp

    real = builder._tidy_and_check
    builder._tidy_and_check = emptied
    try:
        for last, fid, words in ((_OVERLAPPING, "p", "Pattern came back broken"),
                                 (_MIRROR_AT_THE_END, "m", "Mirror came back broken")):
            _p, errors, bodies = rebuild(_plain_box(last))
            assert errors and errors[0]["feature_id"] == fid and words in errors[0]["message"], errors
            assert abs(bodies[0]["shape"].volume - 12000) < 1e-6, bodies[0]["shape"].volume
    finally:
        builder._tidy_and_check = real
    print(f"{PASS} a Pattern or Mirror that comes back with no solid is refused, the body kept")


# --- what the checks cost ----------------------------------------------------------

class _Counted:
    """Counts the whole-body BRepChecks (an analyzer built on anything but one
    face) and the volumes measured while it is open."""

    def __enter__(self):
        import OCP.BRepCheck as bc
        from OCP.TopAbs import TopAbs_FACE

        self.bc, self.real, self.real_vol = bc, bc.BRepCheck_Analyzer, builder._try_vol
        self.whole, self.volumes = 0, 0
        counted = self

        class Checker(self.real):
            def __init__(self, shape, *a):
                if shape.ShapeType() != TopAbs_FACE:
                    counted.whole += 1
                super().__init__(shape, *a)

        def vol(shape):
            counted.volumes += 1
            return counted.real_vol(shape)

        bc.BRepCheck_Analyzer = Checker
        builder._try_vol = vol
        return self

    def __exit__(self, *exc):
        self.bc.BRepCheck_Analyzer = self.real
        builder._try_vol = self.real_vol


def test_a_sound_join_of_copies_pays_no_whole_body_check():
    """RED before (the reviewed fix): every Mirror and every overlapping
    pattern ran a BRepCheck of the whole joined body, 111 ms of a Mirror and
    224 ms of a pattern of a 1,786-face body. The body's shells and solids are
    read instead, and a whole-body check is paid only on the way to a refusal."""
    for last, volume in ((_OVERLAPPING, 30000), (_MIRROR_AT_THE_END, 24000)):
        with _Counted() as n:
            _p, errors, bodies = rebuild(_plain_box(last))
        assert not errors and abs(bodies[0]["shape"].volume - volume) < 1e-6, (errors, bodies[0]["shape"].volume)
        assert n.whole == 0, f"{last['type']}: {n.whole} whole-body checks on a sound join"
    print(f"{PASS} a sound Pattern or Mirror pays no whole-body check")


def test_each_volume_of_a_join_of_copies_is_measured_once():
    """RED before (the reviewed fix): three volumes per join, the result, the
    body and the copy, each afresh: 6 for a pattern of three and 3 for a
    Mirror (101 of 232 ms on a small imported bracket). A copy is no bigger
    than the body, and a step's result is the next step's body."""
    for last, most in ((_OVERLAPPING, 3), (dict(_OVERLAPPING, countX=5, spacingX=8), 5), (_MIRROR_AT_THE_END, 2)):
        with _Counted() as n:
            _p, errors, _bodies = rebuild(_plain_box(last))
        assert not errors, errors
        assert 0 < n.volumes <= most, f"{last['type']}: {n.volumes} volumes measured, {most} shapes to measure"
    print(f"{PASS} a Pattern of n copies measures n volumes, a Mirror two")


def test_structure_sound_reads_shells_and_solids():
    from build123d import Box, Compound, Pos, Shell, Solid

    box = Box(10, 10, 10)
    assert builder._structure_sound(box.wrapped), "a box is sound"
    assert builder._structure_sound(Compound([box, Pos(30, 0, 0) * Box(10, 10, 10)]).wrapped), \
        "two boxes standing apart are sound"
    open_box = Solid(Shell(box.faces()[:-1]))
    assert not builder._structure_sound(open_box.wrapped), "a solid whose shell is open is not sound"
    assert not BRepCheck_Analyzer(open_box.wrapped, True).IsValid(), "and BRepCheck agrees"
    # Nothing in it is nothing wrong in it, as BRepCheck has it too: an empty
    # join is refused for what it lost (the test above), not here.
    assert builder._structure_sound(Compound([]).wrapped)
    print(f"{PASS} shells and solids: a box is sound, a solid with an open shell is not")


def test_a_grid_of_copies_standing_apart_runs_no_boolean():
    """Guard: copies whose boxes stand apart are their compound, as before."""
    apart = dict(_OVERLAPPING, spacingX=50)
    with _JoinedIsInvalid():
        _p, errors, bodies = rebuild(_plain_box(apart))
    s = bodies[0]["shape"]
    assert not errors and len(s.solids()) == 3 and abs(s.volume - 36000) < 1e-6, (errors, s.volume)
    print(f"{PASS} copies standing apart are kept as three solids, no boolean and no check")


if __name__ == "__main__":
    test_a_grid_of_copies_standing_apart_runs_no_boolean()
    test_a_native_pattern_the_kernel_joined_wrong_is_refused()
    test_a_native_mirror_the_kernel_joined_wrong_is_refused()
    test_a_join_of_copies_that_comes_back_with_nothing_is_refused()
    test_the_same_pattern_a_little_closer_or_wider_still_builds()
    test_a_pattern_whose_copies_touch_along_a_line()
    test_a_circular_pattern_never_leaves_an_empty_body()
    test_a_mirror_the_tidy_up_broke_comes_back_sound()
    test_structure_sound_reads_shells_and_solids()
    test_a_sound_join_of_copies_pays_no_whole_body_check()
    test_each_volume_of_a_join_of_copies_is_measured_once()
    print("\nall checked joins of copies passed")
