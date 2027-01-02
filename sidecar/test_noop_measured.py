"""A boolean is refused as "did nothing" only when it did nothing.

Round 0101. The no-op guards held a boolean's volume change against a share of
some volume, and a small real change beside a big one fell under the share:

1. Combine (Cut) took 0.01% of the TARGET: a 2 mm hole through a 200 x 200 x 3
   plate (9.4 mm3 of 120,000) was refused as "removed nothing, no tool body
   overlaps the target", and the tool stayed. Intersect had the mirror image:
   the 2 mm disc it keeps of that plate was "would leave the target empty".
2. An extrude Cut took 0.01% of the TOOL: a big prism that shaves 0.5 mm off a
   small part was refused as "doesn't reach any body".
3. A Join across two bodies measured what it added against the SUM of the
   bodies' volumes, which counts what the bodies share with each other twice:
   a 90 mm3 boss on two blocks sharing 100 mm3 "added no material".

Under its share, each guard now measures the change itself before it refuses.
A boolean that really changes nothing is still refused, and the second half
of every test here says so.

Nothing is also what the app cannot show: lengths read to three decimals of a
millimetre, so an overlap under half a micron is a depth of "0 mm" and stays
contact (`_NOOP_SKIN`), while 0.001 mm, a number that can be typed and read,
cuts. The first skin was 0.1 micron, and a tool resting 0.2 micron into a
plate was consumed for a pocket nobody can see.

Run:  uv run python test_noop_measured.py
"""

import math

import builder
from builder import rebuild

PASS = "✓"

PLATE = {"id": "plate", "type": "box", "length": 200, "width": 200, "height": 3}  # z -1.5..1.5
PLATE_VOL = 120000.0


def _top(z):
    return {"origin": [0, 0, z], "normal": [0, 0, 1], "xdir": [1, 0, 0]}


def _rect(sid, plane, w, h, x, y=0):
    return {"id": sid, "type": "sketch", "plane": plane,
            "entities": [{"type": "rectangle", "id": "e1", "width": w, "height": h, "x": x, "y": y}]}


def _circle(sid, plane, r, x=0, y=0):
    return {"id": sid, "type": "sketch", "plane": plane,
            "entities": [{"type": "circle", "id": "e1", "radius": r, "x": x, "y": y}]}


def _extrude(xid, sid, distance, op, at, **more):
    f = {"id": xid, "type": "extrude", "sketch": sid, "distance": distance, "operation": op,
         "regions": [at], "regionEntities": [["e1"]], "regionHoleEntities": [[]],
         "hiddenBodies": []}
    f.update(more)
    return f


def _block(n, cx, w=20):
    """A w x 20 x 10 body of its own, centred on x = cx, standing on z = 0."""
    return [_rect(f"s{n}", "XY", w, 20, cx), _extrude(f"x{n}", f"s{n}", 10, "new", [cx, 0, 0])]


def _combine(op):
    return {"id": "c", "type": "combine", "operation": op, "target": "body1", "tools": ["body2"]}


def _build(features):
    _part, errors, bodies = rebuild({"parameters": {}, "features": features}, diagnostics=[])
    return errors, [b["shape"].volume for b in bodies]


def _built(features, volumes, what):
    errors, got = _build(features)
    assert not errors, f"{what}: refused, {errors[0]['message']}"
    assert len(got) == len(volumes) and all(abs(a - b) < 1e-6 * max(1.0, b) for a, b in zip(got, volumes)), \
        f"{what}: volumes {got}, expected {volumes}"
    print(f"{PASS} {what}: {', '.join(f'{v:.3f}' for v in got)} mm3")


def _refused(features, words, volumes, what):
    errors, got = _build(features)
    assert errors, f"{what}: not refused, volumes {got}"
    assert words in errors[0]["message"], f"{what}: {errors[0]['message']}"
    assert len(got) == len(volumes) and all(abs(a - b) < 1e-6 * max(1.0, b) for a, b in zip(got, volumes)), \
        f"{what}: a refused boolean changed the bodies, {got}"
    print(f"{PASS} {what}: refused, bodies as they were")


# --- Combine (Cut) ---------------------------------------------------------------

def test_combine_cut_with_a_small_tool_in_a_big_target():
    """RED before: r 1.0 and r 0.5 "removed nothing — no tool body overlaps
    the target", and only r 1.5 (21 mm3, over the plate's 12 mm3) cut."""
    for r in (1.5, 1.0, 0.5):
        _built([PLATE, {"id": "pin", "type": "cylinder", "radius": r, "height": 10}, _combine("cut")],
               [PLATE_VOL - math.pi * r * r * 3], f"Combine Cut of a {2 * r:g} mm hole through a 200 x 200 x 3 plate")


def test_combine_cut_that_shaves_a_thin_layer():
    """RED before: a 10 x 10 block sunk 0.05 mm into the plate (5 mm3), and
    one sunk 0.001 mm, the smallest depth the app shows."""
    for depth in (0.05, 0.001):
        z = 1.5 - depth
        _built([PLATE, _rect("s", _top(z), 10, 10, 0), _extrude("x", "s", 5, "new", [0, 0, z]), _combine("cut")],
               [PLATE_VOL - 100 * depth], f"Combine Cut of a block sunk {depth:g} mm into the plate")


def test_combine_cut_that_removes_nothing_is_still_refused():
    """The 0.2 micron case is RED on the reviewed fix: its 0.1 micron skin let
    the cut through, the tool was consumed and the plate kept a pocket 0.0002
    mm deep (119999.98 mm3, 11 faces) under a green chip."""
    for what, z, x in (("apart from the plate", 20, 0), ("resting on the plate", 1.5, 0),
                       ("1e-5 mm into the plate", 1.5 - 1e-5, 0),
                       ("0.2 micron into the plate", 1.5 - 2e-4, 0), ("beside the plate", 0, 150)):
        _refused([PLATE, _rect("s", _top(z), 10, 10, x), _extrude("x", "s", 5, "new", [x, 0, z]), _combine("cut")],
                 "removed nothing", [PLATE_VOL, 500.0], f"Combine Cut with the tool {what}")


def test_combine_cut_the_kernel_did_not_make_is_still_refused():
    """The tool overlaps, and the kernel hands the target back as it was: what
    was measured is the result, so this is a no-op whatever the tool shares."""
    real = builder._serial_bool

    def fake(base, tool, kind, **kw):
        return base if kind == "cut" else real(base, tool, kind, **kw)

    builder._serial_bool = fake
    try:
        _refused([PLATE, {"id": "pin", "type": "cylinder", "radius": 1, "height": 10}, _combine("cut")],
                 "removed nothing", [PLATE_VOL, math.pi * 10], "Combine Cut the kernel returned unchanged")
    finally:
        builder._serial_bool = real


def test_combine_cut_that_leaves_a_small_piece():
    """RED before: "would remove the whole target body", for the 2 mm pin a
    plate keeps when a plate with a 2 mm hole is cut out of it."""
    holed = [dict(PLATE, id="plate2"), _circle("s", _top(1.5), 1),
             _extrude("x", "s", -10, "cut", [0, 0, 1.5], hiddenBodies=["body1"])]
    _built([PLATE] + holed + [_combine("cut")], [math.pi * 3], "Combine Cut that leaves a 2 mm pin of the plate")
    _refused(_block(1, 0) + _block(2, 0) + [_combine("cut")], "would remove the whole target",
             [4000.0, 4000.0], "Combine Cut with the target's twin")


# --- Intersect -------------------------------------------------------------------

def test_intersect_keeps_a_small_piece_of_a_big_body():
    """RED before, both: "would leave the target empty — the tools don't
    overlap it" and "would leave the body empty — the profile doesn't overlap
    it", for a 2 mm disc of the plate."""
    disc = math.pi * 3
    _built([PLATE, {"id": "pin", "type": "cylinder", "radius": 1, "height": 10}, _combine("intersect")],
           [disc], "Combine Intersect of the plate with a 2 mm pin")
    _built([PLATE, _circle("s", _top(1.5), 1), _extrude("x", "s", -10, "intersect", [0, 0, 1.5])],
           [disc], "extrude Intersect of the plate with a 2 mm profile")


def test_intersect_that_leaves_nothing_is_still_refused():
    for what, cx in (("apart", 50), ("touching face to face", 20), ("1e-5 mm into each other", 20 - 1e-5),
                     ("0.2 micron into each other", 20 - 2e-4)):
        errors, got = _build(_block(1, 0) + _block(2, cx) + [_combine("intersect")])
        assert errors and "would leave the target empty" in errors[0]["message"], (what, errors, got)
        assert abs(got[0] - 4000.0) < 1e-6, (what, got)
        print(f"{PASS} Combine Intersect of two blocks {what}: refused, the target as it was")


# --- extrude Cut -----------------------------------------------------------------

def test_extrude_cut_by_a_big_prism_that_takes_little():
    """RED before: "Cut removed nothing — the extrude doesn't reach any body",
    for a 200 x 200 x 100 prism that shaves 0.5 mm off the side of a 20 mm
    block (100 mm3, against 0.01% of the prism = 400)."""
    for shave in (0.5, 0.1):
        cx = 10 - shave + 100
        _built(_block(1, 0) + [_rect("s", "XY", 200, 200, cx), _extrude("x", "s", 100, "cut", [cx, 0, 0])],
               [4000.0 - shave * 20 * 10], f"extrude Cut by a big prism shaving {shave:g} mm off a small part")


def test_extrude_cut_that_removes_nothing_is_still_refused():
    for what, z, d, x in (("dragged away from the plate", 1.5, 10, 0), ("beside the plate", 1.5, -10, 150),
                          ("dragged away, drawn 1e-5 mm under the face", 1.5 - 1e-5, 10, 0)):
        _refused([PLATE, _rect("s", _top(z), 10, 10, x), _extrude("x", "s", d, "cut", [x, 0, z])],
                 "Cut removed nothing", [PLATE_VOL], f"extrude Cut {what}")


def test_extrude_cut_that_only_nicks_a_hidden_body_says_so():
    """RED before: "Cut removed nothing — the extrude doesn't reach any body",
    for a big prism that takes 0.05 mm off a body that was hidden when the cut
    was made (10 mm3, against 0.01% of the prism = 400). It does reach a body;
    the body was hidden. Now it gets the note every hidden-only cut gets, which
    names the body and says how to cut it, and the body is left alone."""
    def cut_at(cx):
        feats = _block(1, 0) + [_rect("s", "XY", 200, 200, cx),
                                _extrude("x", "s", 100, "cut", [cx, 0, 0], hiddenBodies=["body1"])]
        diag = []
        _part, errors, bodies = rebuild({"parameters": {}, "features": feats}, diagnostics=diag)
        assert abs(bodies[0]["shape"].volume - 4000.0) < 1e-6, bodies[0]["shape"].volume
        return errors, [d for d in diag if d.get("kind") == "cutOnlyHidden"]

    errors, notes = cut_at(10 - 0.05 + 100)
    assert not errors, errors
    assert len(notes) == 1 and notes[0]["feature_id"] == "x" and notes[0]["body_id"] == "body1", notes
    assert "hidden when you made the cut" in notes[0]["reason"], notes[0]
    print(f"{PASS} extrude Cut that only nicks a hidden body: the hidden-body note, the body as it was")
    for what, cx in (("resting against", 110), ("1e-5 mm into", 110 - 1e-5), ("beside", 111)):
        errors, notes = cut_at(cx)
        assert errors and "Cut removed nothing" in errors[0]["message"] and not notes, (what, errors, notes)
        print(f"{PASS} extrude Cut {what} a hidden body: refused as removing nothing, no note")


# --- Join across bodies that overlap each other ----------------------------------

def _boss_on_two_blocks(overlap, height, touching_only):
    cx = 20 - overlap
    return _block(1, 0) + _block(2, cx) + [
        _rect("s", _top(10), 10, 10, cx / 2),
        _extrude("x", "s", height, "join", [cx / 2, 0, 10], joinTouchingOnly=touching_only)]


def test_join_across_two_bodies_that_overlap_each_other():
    """RED before: "Join added no material: the profile is already inside the
    body. Did you mean Cut?", whenever the boss adds less than the two blocks
    share with each other. The boss stands on top of both, outside both."""
    for touching_only in (True, False):
        for overlap, height in ((0.5, 0.9), (10.0, 5.0)):
            shared, boss = overlap * 20 * 10, 100 * height
            _built(_boss_on_two_blocks(overlap, height, touching_only), [8000.0 - shared + boss],
                   f"Join of a {boss:g} mm3 boss across two blocks sharing {shared:g} mm3"
                   f"{'' if touching_only else ' (a Join saved before joinTouchingOnly)'}")


def test_join_that_adds_nothing_is_still_refused():
    inside_one = _block(1, 0) + [_rect("s", _top(2), 5, 5, 0),
                                 _extrude("x", "s", 5, "join", [0, 0, 2], joinTouchingOnly=True)]
    _refused(inside_one, "Join added no material", [4000.0], "Join of a profile inside one body")
    for touching_only in (True, False):
        inside_both = _block(1, 0) + _block(2, 10) + [
            _rect("s", _top(2), 5, 5, 5),
            _extrude("x", "s", 5, "join", [5, 0, 2], joinTouchingOnly=touching_only)]
        _refused(inside_both, "Join added no material", [4000.0, 4000.0],
                 "Join of a profile inside the part two bodies share")


# --- the measure itself ----------------------------------------------------------

def test_no_material_reads_thickness_not_size():
    from build123d import Box, Compound

    assert builder._no_material(Compound([])), "an empty shape is nothing"
    assert builder._no_material(Box(100, 100, 1e-5)), "a 1e-5 mm skin is contact, whatever its area"
    assert builder._no_material(Box(100, 100, 2e-4)), "a skin the app shows as 0.000 mm thick is contact"
    assert not builder._no_material(Box(100, 100, 1e-3)), "a 1 micron layer is material"
    assert not builder._no_material(Box(0.05, 0.05, 0.05)), "a small cube is material"
    assert builder._no_material(Box(0.005, 0.005, 0.005)), "under the absolute floor is nothing"
    print(f"{PASS} nothing is no solid, under 1e-6 mm3, or a skin under {builder._NOOP_SKIN:g} mm thick")


if __name__ == "__main__":
    test_no_material_reads_thickness_not_size()
    test_combine_cut_with_a_small_tool_in_a_big_target()
    test_combine_cut_that_shaves_a_thin_layer()
    test_combine_cut_that_removes_nothing_is_still_refused()
    test_combine_cut_the_kernel_did_not_make_is_still_refused()
    test_combine_cut_that_leaves_a_small_piece()
    test_intersect_keeps_a_small_piece_of_a_big_body()
    test_intersect_that_leaves_nothing_is_still_refused()
    test_extrude_cut_by_a_big_prism_that_takes_little()
    test_extrude_cut_that_removes_nothing_is_still_refused()
    test_extrude_cut_that_only_nicks_a_hidden_body_says_so()
    test_join_across_two_bodies_that_overlap_each_other()
    test_join_that_adds_nothing_is_still_refused()
    print("\nall measured no-op guard tests passed")
