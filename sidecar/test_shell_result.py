"""A Shell is what was asked for, or it is refused (fuzz round 2027-01).

Run: uv run python test_shell_result.py

Three things went wrong with no error and a green feature:

  * a body made of several separate pieces (a Pattern's copies, a Mirror across
    a gap), one face picked: the piece with the face was hollowed and every
    OTHER piece came back shrunk by the wall on all sides, a 20x20x10 block as
    a solid 16x16x6 one;
  * the kernel handed back bodies that are not shells, valid by BRepCheck: the
    block left solid with a sealed bubble and the picked face still closed,
    only a boss hollowed, walls eaten, a face outside the body;
  * small native bodies took the worker down inside BRepOffset (11 documents of
    6 to 22 faces), where only imports past 300 faces ran in the sandbox.

The checks that refuse a result (`builder._shell_refuse_wrong`) are tested
both ways: on results built BY HAND to be wrong in exactly one way each, so the
test does not lean on the kernel misbehaving, and on a corpus of Shells that
are right, none of which may be refused (`test_no_good_shell_is_refused`)
unless it is named, with its reason, in `REFUSED_ON_PURPOSE`.
"""

import copy
import json
import math
import os
import subprocess
import sys
import time

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import builder  # noqa: E402
import errors  # noqa: E402
from build123d import (  # noqa: E402
    Axis, Box, Circle, Compound, Cone, Cylinder, Ellipse, Line, Part, Plane, Polygon, Polyline, Pos,
    RadiusArc, Rectangle, RectangleRounded, RegularPolygon, Rot, Sphere, Spline, Torus, chamfer, extrude,
    fillet, loft, make_face, revolve,
)

PASS = "  ok"
BOX = {"id": "f1", "type": "box", "length": 20, "width": 20, "height": 10}  # +-10, +-10, +-5


def rebuild(features):
    diag = []
    _p, errs, bodies = builder.rebuild({"parameters": {}, "features": features}, diagnostics=diag)
    return errs, bodies, diag


def pieces(shape):
    """[(volume, x0, x1, y0, y1, z0, z1)] of each solid, left to right."""
    out = []
    for s in shape.solids():
        bb = s.bounding_box()
        out.append(tuple(round(v, 3) for v in (s.volume, bb.min.X, bb.max.X, bb.min.Y, bb.max.Y, bb.min.Z, bb.max.Z)))
    return sorted(out, key=lambda t: t[1])


def top(x, body="body1"):
    return {"kind": "face", "by": "nearest", "point": [x, 0, 5], "body": body}


# ---------------------------------------------------------------- the pieces

def test_a_piece_with_no_face_picked_is_left_as_it_was():
    """Box -> Pattern 2x1 (two separate copies in one body) -> Shell 2 mm, the
    top of copy 2 open. Copy 1 came back 16x16x6 and solid."""
    pattern = {"id": "t2", "type": "patternRect", "countX": 2, "countY": 1, "spacingX": 30, "spacingY": 0}
    errs, bodies, diag = rebuild([BOX, pattern, {"id": "h3", "type": "shell", "thickness": 2, "faces": [top(30)]}])
    assert errs == [], errs
    got = pieces(bodies[-1]["shape"])
    assert got[0] == (4000.0, -10.0, 10.0, -10.0, 10.0, -5.0, 5.0), f"the piece nobody picked changed: {got[0]}"
    # 20*20*10 - 16*16*8: walls and floor of 2, the top open
    assert got[1] == (1952.0, 20.0, 40.0, -10.0, 10.0, -5.0, 5.0), got[1]
    assert bodies[-1]["shape"].is_valid
    notes = [d for d in diag if d.get("code") == errors.SHELL_PIECES_LEFT]
    assert len(notes) == 1 and notes[0]["count"] == 1 and notes[0]["feature_id"] == "h3", diag
    assert notes[0].get("reason") and "{body}" in notes[0]["reason"], notes[0]
    assert notes[0]["body_id"] == bodies[-1]["id"], notes[0]
    print(PASS, "a Pattern's other copy keeps its 20x20x10, and the Shell says it left 1 piece")

    # a Mirror across a plane 5 mm beside the box: the copy is the piece left
    feats = [BOX, {"id": "d2", "type": "datumPlane", "plane": "YZ", "offset": 15},
             {"id": "m3", "type": "mirror", "plane": "d2"},
             {"id": "h4", "type": "shell", "thickness": 2, "faces": [top(0)]}]
    errs, bodies, diag = rebuild(feats)
    assert errs == [], errs
    got = pieces(bodies[-1]["shape"])
    assert got[0][0] == 1952.0 and got[1] == (4000.0, 20.0, 40.0, -10.0, 10.0, -5.0, 5.0), got
    assert [d["count"] for d in diag if d.get("code") == errors.SHELL_PIECES_LEFT] == [1], diag
    print(PASS, "a Mirror's copy across a gap keeps its size too")


def test_a_face_picked_on_every_piece_hollows_every_piece():
    pattern = {"id": "t2", "type": "patternRect", "countX": 3, "countY": 1, "spacingX": 30, "spacingY": 0}
    shell = {"id": "h3", "type": "shell", "thickness": 2, "faces": [top(0), top(30), top(60)]}
    errs, bodies, diag = rebuild([BOX, pattern, shell])
    assert errs == [], errs
    got = pieces(bodies[-1]["shape"])
    assert [g[0] for g in got] == [1952.0, 1952.0, 1952.0], got
    assert not [d for d in diag if d.get("code") == errors.SHELL_PIECES_LEFT], diag
    # two of three: the count is the pieces left, and they are the right ones
    shell = {"id": "h3", "type": "shell", "thickness": 2, "faces": [top(0), top(60)]}
    errs, bodies, diag = rebuild([BOX, pattern, shell])
    assert errs == [] and [g[0] for g in pieces(bodies[-1]["shape"])] == [1952.0, 4000.0, 1952.0], errs
    assert [d["count"] for d in diag if d.get("code") == errors.SHELL_PIECES_LEFT] == [1], diag
    # no face at all still hollows every piece closed (test_shell_closed owns that)
    errs, bodies, diag = rebuild([BOX, pattern, {"id": "h3", "type": "shell", "thickness": 2}])
    assert errs == [], errs
    # 4000 - 16*16*6
    assert [g[0] for g in pieces(bodies[-1]["shape"])] == [2464.0] * 3, pieces(bodies[-1]["shape"])
    assert not [d for d in diag if d.get("code") == errors.SHELL_PIECES_LEFT], diag
    print(PASS, "every piece with a picked face is hollowed; with no face at all every piece is, closed")


# ------------------------------------------------- results wrong in one way

def _open_box_shell(t=2.0):
    """A 40x30x20 block hollowed to wall t with its top open, built by hand."""
    return Box(40, 30, 20) - Pos(0, 0, t) * Box(40 - 2 * t, 30 - 2 * t, 20)


def test_the_checks_name_what_is_wrong_with_a_result():
    """`_shell_flaw` on results made wrong BY HAND, one way each: the test does
    not depend on the kernel getting anything wrong."""
    block = Box(40, 30, 20)
    lid = [block.faces().sort_by(Axis.Z)[-1]]
    t = 2.0
    good = _open_box_shell(t)
    assert builder._shell_flaw(block, good, t, lid) is None, "a hand-built open shell is refused"
    closed = block - Box(36, 26, 16)
    assert builder._shell_flaw(block, closed, t, []) is None, "a hand-built closed hollow is refused"

    # the picked face still closed, the hollow sealed under it
    assert builder._shell_flaw(block, closed, t, lid) == errors.SHELL_NOT_OPENED
    # a bubble in a block that is otherwise whole (0.02 % removed in the field)
    bubble = block - Pos(12, 8, 0) * Box(4, 4, 4)
    assert builder._shell_flaw(block, bubble, t, []) == errors.SHELL_NOT_HOLLOW
    # half hollowed: the other half solid, the top open over the hollow half
    half = block - Pos(-9, 0, t) * Box(18, 26, 20)
    assert builder._shell_flaw(block, half, t, lid) == errors.SHELL_NOT_HOLLOW
    # walls eaten: what is left of the shell after one end is cut away
    eaten = good - Pos(15, 0, 0) * Box(12, 40, 30)
    assert builder._shell_flaw(block, eaten, t, lid) == errors.SHELL_WALLS_MISSING
    # faces outside the body: the right shell, with a peg under its floor
    assert builder._shell_flaw(block, good + Pos(0, 0, -12) * Box(4, 4, 6), t, lid) == builder._SHELL_BROKEN
    # a rib thinner than two walls stays solid, and that is right
    ribbed = Box(40, 30, 20) + Pos(0, 0, 14) * Box(3, 30, 8)
    ribbed_shell = ribbed - Pos(0, 0, 0) * Box(36, 26, 16)
    assert builder._shell_flaw(ribbed, ribbed_shell, t, []) is None, "a thin rib left solid is refused"
    # sealed behind a picked face so small that every point under it is within
    # a wall of its neighbours: a 5 mm fillet picked alone, the hollow closed
    rounded = fillet(Box(40, 30, 20).edges().filter_by(Axis.Z), 5)
    corner = [rounded.faces().filter_by(lambda f: f.geom_type.name == "CYLINDER").sort_by(Axis.X)[0]]
    sealed = rounded - fillet(Box(36, 26, 16).edges().filter_by(Axis.Z), 3)
    assert builder._shell_flaw(rounded, sealed, t, []) is None, "a hand-built rounded closed hollow is refused"
    assert builder._shell_flaw(rounded, sealed, t, corner) == errors.SHELL_NOT_OPENED
    print(PASS, "not opened (across the face, or sealed behind its rim), not hollow (a bubble, half a body), walls"
                " missing, a face outside: each is named; a hand-built shell, a closed hollow and a solid thin rib"
                " are not")


def _boss_block(boss_x, boss_r, open_pt=None, t=1.0):
    """A 20x30x24 block with a round boss on its -Y face, Shell t with the top
    (or `open_pt`) open. The boss inside the face shells right; flush with the
    block's side, or with its own end open, the kernel did not."""
    return [
        {"id": "s1", "type": "sketch", "plane": "XZ",
         "entities": [{"type": "rectangle", "id": "e1", "width": 20, "height": 30, "x": 0, "y": 0}]},
        {"id": "x1", "type": "extrude", "sketch": "s1", "distance": 24, "operation": "new", "symmetric": True,
         "regions": [[0.0, 0.0, 0.0]], "regionEntities": [["e1"]], "regionHoleEntities": [[]], "hiddenBodies": []},
        {"id": "s2", "type": "sketch", "plane": {"origin": [0, -12, 0], "normal": [0, -1, 0], "xdir": [1, 0, 0]},
         "face": {"kind": "face", "by": "nearest", "point": [0.0, -12.0, 0.0], "body": "body1"},
         "entities": [{"type": "circle", "id": "e1", "radius": boss_r, "x": boss_x, "y": 0}]},
        {"id": "x2", "type": "extrude", "sketch": "s2", "distance": 8, "operation": "join", "joinTouchingOnly": True,
         "regions": [[boss_x, -12.0, 0.0]], "regionEntities": [["e1"]], "regionHoleEntities": [[]], "hiddenBodies": []},
        {"id": "h1", "type": "shell", "thickness": t,
         "faces": [{"kind": "face", "by": "nearest", "point": open_pt or [0.0, 0.0, 15.0], "body": "body2"}]},
    ]


def test_a_shell_the_kernel_got_wrong_is_never_green():
    """The field shapes, through the kernel as it is. Each must come out
    REFUSED with the body as it was, or RIGHT: what it may not be is green and
    still nine tenths solid. (Written either-or so a kernel that one day gets
    a shape right does not fail this.)"""
    errs, bodies, _d = rebuild(_boss_block(0, 8))
    assert errs == [], f"the control (boss inside the face) must shell: {errs}"
    control = bodies[-1]["shape"]
    assert len(control.solids()) == 1 and len(control.shells()) == 1 and 3200 < control.volume < 3400, control.volume
    print(PASS, f"control, the boss inside the face: one solid, one boundary, {control.volume:.0f} mm3")

    for label, feats in (("the boss flush with the block's side", _boss_block(0.5, 9.5)),
                         ("the boss 2.5 mm past the side", _boss_block(3.0, 9.5)),
                         ("the same, wall 0.5", _boss_block(3.0, 9.5, t=0.5)),
                         ("the boss's own end opened", _boss_block(3.0, 9.5, open_pt=[3.0, -20.0, 0.0]))):
        _e, before, _d = rebuild(feats[:-1])
        solid = before[-1]["shape"].volume
        errs, bodies, _d = rebuild(feats)
        after = bodies[-1]["shape"]
        if errs:
            assert [e["feature_id"] for e in errs] == ["h1"], errs
            assert abs(after.volume - solid) < 1e-6 * solid, "a refused Shell changed the body"
            how = f"refused ({errs[0].get('code') or errs[0]['message'][:44]})"
        else:
            assert len(after.solids()) == 1 and len(after.shells()) == 1 and after.volume < 0.35 * solid, (
                f"{label}: green, and {after.volume:.0f} of {solid:.0f} mm3 still there")
            how = f"shelled right ({after.volume:.0f} mm3)"
        print(PASS, f"{label}: {how}")


def test_a_closed_shell_whose_core_ate_the_walls_is_refused():
    """A cup with 1 mm walls, one inner edge filleted 0.3, then a closed Shell
    of 2 mm: there is no room for it, the kernel's core came back bigger than
    the cup's own cavity, and the cut left 232 of 3,104 mm3."""
    cup = [{"id": "b", "type": "box", "length": 30, "width": 20, "height": 30},
           {"id": "h1", "type": "shell", "thickness": 1,
            "faces": [{"kind": "face", "by": "nearest", "point": [0, 0, 15], "body": "body1"}]}]
    errs, bodies, _d = rebuild(cup)
    assert errs == [], errs
    walls = bodies[-1]["shape"].volume
    edge = {"kind": "edge", "by": "nearest", "point": [0, -9, -14], "body": "body1"}
    feats = cup + [{"id": "r", "type": "fillet", "edges": [edge], "radius": 0.3},
                   {"id": "h2", "type": "shell", "thickness": 2}]
    errs, bodies, _d = rebuild(feats)
    assert not [e for e in errs if e["feature_id"] == "r"], f"the fillet is part of the shape: {errs}"
    after = bodies[-1]["shape"].volume
    assert [e["feature_id"] for e in errs] == ["h2"], f"a 2 mm hollow inside 1 mm walls went green, {after:.0f} mm3 left"
    assert abs(after - walls) < 0.01 * walls, (after, walls)
    print(PASS, f"a closed 2 mm Shell of a 1 mm cup is refused, the cup keeps its {after:.0f} mm3: "
                f"{errs[0]['message'][:70]}...")


def test_a_picked_face_the_kernel_left_whole_is_not_green():
    """Through the kernel as it is: a 5 mm fillet picked as the only face to
    open, wall 2, came back a sealed hollow with the fillet whole (two
    boundaries). Refused saying so, or open: never green and sealed."""
    rounded = fillet(Box(40, 30, 20).edges().filter_by(Axis.Z), 5)
    corner = [rounded.faces().filter_by(lambda f: f.geom_type.name == "CYLINDER").sort_by(Axis.X)[0]]
    try:
        out = builder._shell(rounded, 2, corner)
    except ValueError as ex:
        assert "did not open the face you picked" in str(ex), ex
        print(PASS, f"a fillet picked alone, wall 2: refused ({str(ex)[:60]}...)")
    else:
        assert len(out.shells()) == 1, "green with the picked face whole and the hollow sealed behind it"
        print(PASS, "a fillet picked alone, wall 2: opened")


def test_a_second_shell_of_the_same_body_is_the_first_or_refused():
    """The kernel call changes its INPUT when the picked face is a closed
    curved one (a vertex of a pointed cone left at a tolerance of 10.5 mm), and
    the same Shell asked again of the same body came back with a rim face of
    no area and a volume of 94.5 mm3 for 298.7. Whatever the kernel does the
    second time, what is accepted is the first answer."""
    cone = Cone(10, 0, 20)
    side = [f for f in cone.faces() if f.geom_type.name == "CONE"]
    first = builder._shell(cone, 1, side).volume
    plate = math.pi / 3 * (10 ** 2 + 10 * 9.5 + 9.5 ** 2)  # the base left as a 1 mm plate under the cone
    assert abs(first - plate) < 1e-6 * plate, (first, plate)
    try:
        again = builder._shell(cone, 1, side).volume
    except ValueError as ex:
        print(PASS, f"a pointed cone, its side open: {first:.1f} mm3, and asked again it is refused ({str(ex)[:44]}...)")
    else:
        assert abs(again - first) < 1e-6 * first, f"the second Shell of the same cone is green at {again:.1f} mm3, not {first:.1f}"
        print(PASS, f"a pointed cone, its side open: {first:.1f} mm3 both times")


def test_a_wall_as_thick_as_a_round_is_not_broken():
    """A cup: a cylinder, its bottom edge rounded 2 mm, Shell 2 mm with the top
    open. The hollow's copy of the round has radius 0, the kernel keeps it as a
    face drawn along the inner corner, and that face has no area. The test for
    faces of no area (the cone above) called the cup broken: red Shell, solid
    body, in every saved document with a wall the size of a round (review
    2027-01). Zero is the RIGHT area for a face whose surface has none."""
    def cup(r, t):
        feats = [
            {"id": "s1", "type": "sketch", "plane": "XY",
             "entities": [{"type": "circle", "id": "e1", "radius": 20, "x": 0, "y": 0}]},
            {"id": "x2", "type": "extrude", "sketch": "s1", "distance": 30, "operation": "new"},
            {"id": "f3", "type": "fillet", "radius": r,
             "edges": [{"kind": "edge", "by": "nearest", "point": [0, 20, 0], "body": "body1"}]},
        ]
        solid = rebuild(feats)[1][-1]["shape"].volume
        errs, bodies, _diag = rebuild(feats + [{"id": "h4", "type": "shell", "thickness": t, "faces": [
            {"kind": "face", "by": "nearest", "point": [0, 0, 30], "body": "body1"}]}])
        return solid, errs, bodies[-1]["shape"]

    for r in (2.0, 3.0, 5.0):
        solid, errs, out = cup(r, r)
        assert not errs, f"a cup with a {r:g} mm round and a {r:g} mm wall is refused: {errs[0]['message'][:110]}"
        want = solid - math.pi * (20 - r) ** 2 * (30 - r)  # the hollow: a plain cylinder, its corner sharp
        assert abs(out.volume - want) < 1e-4 * want, (r, out.volume, want)
        flat = [f for f in out.faces() if f.area <= builder._SHELL_NO_AREA]
        assert flat and all(builder._face_is_collapsed(f) for f in flat), (r, len(flat))
        assert not any(builder._face_is_collapsed(f) for f in out.faces() if f.area > 1.0), r
    print(PASS, f"cups with a round the size of the wall (2, 3, 5 mm) are hollowed: at 5 mm {out.volume:.1f} mm3, "
                f"{want:.1f} by hand, the inner round kept as a face of no area")

    # a rounded case does it eight times over: four sides and four corners
    case = fillet(extrude(RectangleRounded(80, 50, 6), 30).edges().group_by(Axis.Z)[0], 2)
    out = builder._shell(case, 2, [case.faces().sort_by(Axis.Z)[-1]])
    want = case.volume - extrude(RectangleRounded(76, 46, 4), 28).volume
    assert abs(out.volume - want) < 1e-4 * want, (out.volume, want)
    flat = [f for f in out.faces() if f.area <= builder._SHELL_NO_AREA]
    assert len(flat) == 8 and all(builder._face_is_collapsed(f) for f in flat), len(flat)
    print(PASS, f"a rounded case, bottom round 2 mm, wall 2 mm: {out.volume:.1f} mm3 ({want:.1f} by hand), "
                f"{len(flat)} faces of no area, all on a line or an arc")

    # ...and the face of no area that IS broken still reads as broken: the cone
    # rim of the test above spans 68 mm2 of cone and measures none of it
    cone = Cone(10, 0, 20)
    side = [f for f in cone.faces() if f.geom_type.name == "CONE"]
    builder._shell_made(cone, 1, side)
    again = builder._shell_made(cone, 1, side)
    lost = [f for f in again.faces() if f.area <= builder._SHELL_NO_AREA]
    if lost:
        assert not any(builder._face_is_collapsed(f) for f in lost), "the cone's seamless rim passes for a collapsed face"
        print(PASS, f"the cone's second answer has {len(lost)} face of no area on a surface that has some: still broken")
    else:
        print(PASS, "(this kernel no longer loses the cone's rim the second time: nothing to tell apart)")


# ------------------------------------------------------ Shells that are right

def _bodies():
    """Bodies a Shell is made on: primitives, prisms (convex, concave, acute),
    holes, bosses, pockets, ribs, necks, rounds and chamfers, revolves, lofts, a
    spline wall, separate pieces, and rounds and chamfers the size of a wall.
    tools/gen_shell_good.py judges each Shell of them with an oracle."""
    out = []
    add = lambda n, s: out.append((n, s))  # noqa: E731
    for a, b, c in ((20, 20, 10), (40, 30, 20), (60, 10, 10), (8, 8, 30), (25, 25, 25)):
        add("box%dx%dx%d" % (a, b, c), Box(a, b, c))
    for r, h in ((10, 20), (5, 40), (20, 6)):
        add("cyl r%d h%d" % (r, h), Cylinder(r, h))
    add("sphere r10", Sphere(10))
    add("cone 10-4 h20", Cone(10, 4, 20))
    add("cone 10-0 h20", Cone(10, 0, 20))
    add("torus 20/6", Torus(20, 6))
    add("hex prism", extrude(RegularPolygon(12, 6), 15))
    add("tri prism", extrude(RegularPolygon(14, 3), 12))
    add("oct prism tall", extrude(RegularPolygon(9, 8), 40))
    add("24-gon prism", extrude(RegularPolygon(12, 24), 20))
    add("L prism", extrude(Polygon((0, 0), (30, 0), (30, 12), (12, 12), (12, 30), (0, 30), align=None), 14))
    add("T prism", extrude(Polygon((0, 0), (36, 0), (36, 12), (24, 12), (24, 34), (12, 34), (12, 12), (0, 12),
                                   align=None), 16))
    add("U prism", extrude(Polygon((0, 0), (40, 0), (40, 30), (28, 30), (28, 12), (12, 12), (12, 30), (0, 30),
                                   align=None), 18))
    star = [(math.cos(math.pi * i / 5) * (20 if i % 2 == 0 else 11),
             math.sin(math.pi * i / 5) * (20 if i % 2 == 0 else 11)) for i in range(10)]
    add("star prism", extrude(Polygon(*star, align=None), 12))
    add("ellipse prism", extrude(Ellipse(18, 10), 14))
    add("D prism", extrude(Circle(12) & Pos(6, 0) * Rectangle(12, 30), 16))
    b = Box(40, 30, 20)
    add("box thru hole", b - Cylinder(5, 20))
    add("box thru hole offc", b - Pos(8, 4, 0) * Cylinder(4, 20))
    add("box blind hole", b - Pos(0, 0, 4) * Cylinder(6, 12))
    add("box side hole", b - Rot(90, 0, 0) * Cylinder(4, 30))
    add("box two holes", b - Pos(-9, 0, 0) * Cylinder(4, 20) - Pos(9, 0, 0) * Cylinder(4, 20))
    add("box boss", b + Pos(0, 0, 15) * Cylinder(7, 10))
    add("box side boss", b + Pos(0, -19, 0) * Rot(90, 0, 0) * Cylinder(7, 8))
    add("box pocket", b - Pos(0, 0, 5) * Box(24, 16, 10))
    add("box slot", b - Pos(0, 0, 6) * Box(40, 10, 8))
    add("stepped", Box(40, 30, 10) + Pos(-8, 0, 12) * Box(24, 30, 14))
    add("plate posts", Box(50, 40, 8) + Pos(-15, -10, 12) * Cylinder(5, 16) + Pos(15, 10, 12) * Box(10, 10, 16))
    add("box thin rib", Box(40, 30, 20) + Pos(0, 0, 14) * Box(1.2, 30, 8))
    add("box thick rib", Box(40, 30, 20) + Pos(0, 0, 16) * Box(8, 30, 12))
    add("dumbbell", Box(20, 20, 20) + Pos(14, 0, 0) * Box(8, 3, 3) + Pos(28, 0, 0) * Box(20, 20, 20))
    add("dumbbell thick neck", Box(20, 20, 20) + Pos(14, 0, 0) * Box(8, 10, 10) + Pos(28, 0, 0) * Box(20, 20, 20))
    add("two blocks", Part(Compound([Box(20, 20, 10), Pos(30, 0, 0) * Box(20, 20, 10)]).wrapped))
    add("fillet vertical", fillet(Box(40, 30, 20).edges().filter_by(Axis.Z), 5))
    bb = Box(40, 30, 20)
    add("fillet bottom", fillet(bb.edges().group_by(Axis.Z)[0], 3))
    add("fillet all but top", fillet(bb.edges().filter_by(Axis.Z) + bb.edges().group_by(Axis.Z)[0], 3))
    add("chamfer bottom", chamfer(bb.edges().group_by(Axis.Z)[0], 3))
    add("chamfer vertical", chamfer(bb.edges().filter_by(Axis.Z), 4))
    add("fillet cyl bottom", fillet(Cylinder(12, 20).edges().group_by(Axis.Z)[0], 4))
    prof = make_face(Polyline((0, 0), (12, 0), (16, 10), (9, 22), (11, 30), (0, 30), close=True))
    add("vase revolve", revolve(Plane.XZ * prof, Axis.Z))
    bowl = make_face(Polyline((0, 0), (8, 0), (18, 12), (0, 12), close=True))
    add("bowl revolve", revolve(Plane.XZ * bowl, Axis.Z))
    add("revolve 180", revolve(Plane.XZ * bowl, Axis.Z, 180))
    add("loft rect-circle", loft([Rectangle(30, 20), Pos(0, 0, 25) * Circle(8)]))
    add("loft circle-circle", loft([Circle(14), Pos(0, 0, 30) * Circle(7)]))
    add("loft rect-rect", loft([Rectangle(30, 30), Pos(0, 0, 20) * Rectangle(16, 12)]))
    sp = make_face([Spline((-15, 0), (-6, 9), (6, 7), (15, 0)), Line((15, 0), (15, -10)),
                    Line((15, -10), (-15, -10)), Line((-15, -10), (-15, 0))])
    add("spline prism", extrude(sp, 14))
    add("tube", extrude(Circle(16) - Circle(6), 20))
    add("wedge", extrude(Polygon((0, 0), (30, 0), (0, 14), align=None), 20))
    add("rot box", Rot(20, 30, 40) * Box(30, 20, 12))
    add("plate 6 holes", Box(60, 40, 10).cut(*[Pos(-20 + 20 * i, -10 + 20 * j, 0) * Cylinder(4, 10)
                                              for i in range(3) for j in range(2)]))
    add("cross", Box(40, 12, 12) + Box(12, 40, 12))
    add("box cyl cut corner", Box(30, 30, 20) - Pos(15, 15, 0) * Cylinder(8, 20))
    # Rounds and chamfers the SIZE OF A WALL (the walls are 0.5, 1, 2 and 3.5).
    # The bodies above have rounds of 3, 4 and 5, so no wall ever met one,
    # and that is where the hollow's copy of a round comes down to a line: a
    # cup with a 2 mm round under a 2 mm wall was refused as broken, and no
    # test saw it (review 2027-01).
    add("cup round 2", fillet(Cylinder(20, 30).edges().group_by(Axis.Z)[0], 2))
    add("cup round 3.5", fillet(Cylinder(20, 30).edges().group_by(Axis.Z)[0], 3.5))
    add("cyl round both 2", fillet(Cylinder(20, 30).edges(), 2))
    add("cyl chamfer bottom 2", chamfer(Cylinder(20, 30).edges().group_by(Axis.Z)[0], 2))
    arc = make_face([Line((0, 0), (16.5, 0)), RadiusArc((16.5, 0), (20, 3.5), -3.5), Line((20, 3.5), (20, 30)),
                     Line((20, 30), (0, 30)), Line((0, 30), (0, 0))])
    add("revolved cup arc 3.5", revolve(Plane.XZ * arc, Axis.Z))
    case = extrude(RectangleRounded(80, 50, 6), 30)
    add("rounded case round 2", fillet(case.edges().group_by(Axis.Z)[0], 2))
    add("rounded case round 1", fillet(case.edges().group_by(Axis.Z)[0], 1))
    add("rounded case chamfer 2", chamfer(case.edges().group_by(Axis.Z)[0], 2))
    add("rounded prism r2", extrude(RectangleRounded(60, 40, 2), 20))
    bx = Box(40, 30, 20)
    add("box round vertical 2", fillet(bx.edges().filter_by(Axis.Z), 2))
    add("box round bottom 1", fillet(bx.edges().group_by(Axis.Z)[0], 1))
    add("box round all but top 2", fillet(bx.edges().filter_by(Axis.Z) + bx.edges().group_by(Axis.Z)[0], 2))
    add("box chamfer bottom 2", chamfer(bx.edges().group_by(Axis.Z)[0], 2))
    add("box chamfer vertical 1", chamfer(bx.edges().filter_by(Axis.Z), 1))
    add("box chamfer top rim 1", chamfer(Box(60, 40, 20).edges().group_by(Axis.Z)[-1], 1))
    return out


def _openings_of(shape):
    """[(name, faces)]: closed, the top, the bottom, the largest, the smallest,
    the top with a side, a curved one; the same set of faces once."""
    from build123d import GeomType

    fs = list(shape.faces())
    zs = sorted(fs, key=lambda f: f.center().Z)
    xs = sorted(fs, key=lambda f: f.center().X)
    by_area = sorted(fs, key=lambda f: f.area)
    opts = [("closed", [])]
    if len(fs) > 1:
        opts += [("top", [zs[-1]]), ("bottom", [zs[0]]), ("largest", [by_area[-1]]), ("smallest", [by_area[0]])]
        if xs[-1] is not zs[-1]:
            opts.append(("top+side", [zs[-1], xs[-1]]))
        curved = [f for f in fs if f.geom_type != GeomType.PLANE]
        if curved:
            opts.append(("curved", [curved[0]]))
    seen, out = set(), []
    for n, o in opts:
        key = tuple(sorted(fs.index(f) for f in o))
        if key in seen and n != "closed":
            continue
        seen.add(key)
        out.append((n, o))
    return out


# Shells of the corpus that the oracle cannot fault and that are REFUSED ON
# PURPOSE: name -> words the refusal has to carry. A Shell of the fixture that
# is refused and is not named here fails `test_no_good_shell_is_refused`; so
# does one named here that is accepted. Adding a name is a decision, with its
# evidence, and never a way to make the test pass.
#
# What the 31 share, measured on the kernel's own answer with a solid
# classifier and distances only (300 points on the picked face, round
# 2027-01): the face picked to be OPENED is still a face of the result, on 83
# to 100 % of its area. The oracle judges hollow and walls from random points
# in the body and is no judge of the mouth (tools/gen_shell_good.py), so it
# passes them.
#   * 23 came back with the picked face whole and the hollow sealed behind it
#     (2 or 3 closed boundaries for 1). On 15 of them every point of the face
#     is within a wall of a face that stays, so walls alone fill the mouth and
#     no Shell of that wall could open it: a neck 3 mm thick under a 2 mm
#     wall, a 1 mm round under 2 mm. The other 8 had room for a window and got
#     none. Either way a face was picked to open and nothing is open, and the
#     refusal says so. They built green before these checks.
#   * 4 are a round picked as the opening that the kernel only slit: 83 to
#     97 % of the round is still there, the wall under it thinning to nothing.
#   * 4 were refused before these checks existed, by the older ones: the body
#     handed back unchanged, and three results BRepCheck calls invalid.
_NOT_OPENED = "did not open the face you picked"
REFUSED_ON_PURPOSE = {
    # the picked face whole, the hollow sealed behind it
    "box chamfer vertical 1 | smallest | t0.5": _NOT_OPENED,
    "box chamfer vertical 1 | smallest | t1": _NOT_OPENED,
    "box round all but top 2 | curved | t3.5": _NOT_OPENED,
    "box round all but top 2 | smallest | t3.5": _NOT_OPENED,
    "box round bottom 1 | smallest | t2": _NOT_OPENED,
    "box round bottom 1 | smallest | t3.5": _NOT_OPENED,
    "box round vertical 2 | smallest | t1": _NOT_OPENED,
    "box round vertical 2 | smallest | t3.5": _NOT_OPENED,
    "chamfer vertical | smallest | t2": _NOT_OPENED,
    "dumbbell | smallest | t2": "only 3.00mm thick: no room to leave a hollow",
    "dumbbell | smallest | t3.5": "only 3.00mm thick: no room to leave a hollow",
    "fillet all but top | curved | t3.5": _NOT_OPENED,
    "fillet all but top | smallest | t3.5": _NOT_OPENED,
    "fillet bottom | smallest | t3.5": _NOT_OPENED,
    "fillet vertical | smallest | t2": _NOT_OPENED,
    "fillet vertical | smallest | t3.5": _NOT_OPENED,
    "revolve 180 | bottom | t3.5": "only 6.33mm thick: no room to leave a hollow",
    "rounded case round 1 | smallest | t2": _NOT_OPENED,
    "rounded case round 1 | smallest | t3.5": _NOT_OPENED,
    "rounded case round 2 | curved | t3.5": _NOT_OPENED,
    "rounded case round 2 | smallest | t3.5": _NOT_OPENED,
    "rounded prism r2 | smallest | t1": _NOT_OPENED,
    "rounded prism r2 | smallest | t3.5": _NOT_OPENED,
    # a round picked as the opening, slit and otherwise still there
    "box round vertical 2 | smallest | t0.5": _NOT_OPENED,
    "fillet vertical | smallest | t1": _NOT_OPENED,
    "rounded case round 2 | smallest | t0.5": _NOT_OPENED,
    "rounded prism r2 | smallest | t0.5": _NOT_OPENED,
    # refused before these checks: unchanged, or invalid by BRepCheck
    "D prism | top | t3.5": "Shell left the body unchanged",
    "revolve 180 | bottom | t0.5": "came back broken",
    "revolve 180 | bottom | t1": "came back broken",
    "revolve 180 | bottom | t2": "came back broken",
}


def test_no_good_shell_is_refused():
    """Every Shell in fixtures/shell_good.json builds, is accepted, and has the
    volume recorded there; the ones in `REFUSED_ON_PURPOSE`, and only those,
    are refused in the words given there. The file lists the Shells of the
    corpus above (72 bodies, up to 7 sets of faces to open, walls of 0.5, 1, 2
    and 3.5 mm) that an ORACLE judged right, independently of the checks and
    of whether they accept: 700 random points in the body's box, each required
    to be material exactly where it is inside the body and within the wall of
    a face that stays, taken on what the kernel made before any check saw it.
    A check that refuses results is worth nothing if it refuses these, and
    this is the only test that can say it does not.

    Every Shell gets its own copy of the body, as a rebuild from the document
    does: the kernel call can change its input (see the cone above), and the
    recorded volumes are those of a body nothing has touched."""
    want = json.load(open(os.path.join(HERE, "fixtures", "shell_good.json")))["shells"]
    assert len(want) >= 900, f"the corpus shrank to {len(want)} Shells"
    stale = sorted(set(REFUSED_ON_PURPOSE) - set(want))
    assert not stale, f"REFUSED_ON_PURPOSE names Shells that are not in the file: {stale}"
    seen, refused, let_in, moved, checked, sandboxed = 0, [], [], [], 0.0, 0
    real_run = builder._shell_sandbox_run

    def counting(*a, **k):
        nonlocal sandboxed
        sandboxed += 1
        return real_run(*a, **k)

    builder._shell_sandbox_run = counting
    try:
        for bname, body in _bodies():
            for oname, picked in _openings_of(body):
                idx = [k for k, f in enumerate(body.faces()) if any(f.wrapped.IsSame(g.wrapped) for g in picked)]
                for t in (0.5, 1.0, 2.0, 3.5):
                    name = "%s | %s | t%g" % (bname, oname, t)
                    if name not in want:
                        continue
                    seen += 1
                    shape = copy.deepcopy(body)
                    faces = [shape.faces()[k] for k in idx]
                    t0 = time.perf_counter()
                    try:
                        out = builder._shell(shape, t, faces)
                    except Exception as ex:
                        if REFUSED_ON_PURPOSE.get(name, "\0") not in str(ex):
                            refused.append(f"{name}: {str(ex)[:90]}")
                        continue
                    checked += time.perf_counter() - t0
                    if name in REFUSED_ON_PURPOSE:
                        let_in.append(name)
                    elif abs(out.volume - want[name]) > 1e-4 * max(1.0, want[name]):
                        moved.append(f"{name}: {out.volume:.4f}, recorded {want[name]:.4f}")
    finally:
        builder._shell_sandbox_run = real_run
    assert seen == len(want), f"{len(want) - seen} recorded Shells are not in the corpus any more"
    assert not refused, f"{len(refused)} good Shells are refused:\n  " + "\n  ".join(refused[:20])
    assert not let_in, ("Shells listed in REFUSED_ON_PURPOSE are accepted now (take them off the list if that "
                        "is meant):\n  " + "\n  ".join(let_in[:20]))
    assert not moved, f"{len(moved)} Shells changed volume:\n  " + "\n  ".join(moved[:20])
    kept = seen - len(REFUSED_ON_PURPOSE)
    print(PASS, f"all {kept} Shells the oracle judged right are accepted with their recorded volume "
                f"({checked:.1f} s in all, {sandboxed} of them sandboxed); the {len(REFUSED_ON_PURPOSE)} "
                "refused on purpose are refused in their own words")


# ------------------------------------------------------ where the kernel runs

def test_a_plain_shell_runs_in_process_under_a_deadline():
    """Nothing about the body says the kernel will struggle: no fork (measured
    at 0.56 to 0.64 s on a 4 ms Shell), and the supervisor is told how long the
    one kernel call may take, then that it is over."""
    said, forks = [], []
    real_run = builder._shell_sandbox_run
    builder.on_kernel_deadline = said.append
    builder._shell_sandbox_run = lambda *a, **k: forks.append(a) or real_run(*a, **k)
    try:
        block = Box(40, 30, 20)
        out = builder._shell(block, 2, [block.faces().sort_by(Axis.Z)[-1]])
    finally:
        builder.on_kernel_deadline = None
        builder._shell_sandbox_run = real_run
    assert abs(out.volume - _open_box_shell(2).volume) < 1e-6, out.volume
    assert forks == [], "a plain box Shell was sandboxed"
    assert said == [builder._shell_budget(6), 0.0], said
    assert abs(builder._shell_budget(6) - 20.6) < 1e-9 and abs(builder._shell_budget(1206) - 140.6) < 1e-9
    print(PASS, f"a box Shell: in-process, no fork, a deadline of {said[0]:g} s armed and cleared")

    # past the budget the stall watchdog is the judge, as before: nothing armed
    said.clear()
    saved = builder._SHELL_BUDGET_MAX
    builder.on_kernel_deadline = said.append
    builder._SHELL_BUDGET_MAX = 20.0
    try:
        builder._shell(block, 2, [block.faces().sort_by(Axis.Z)[-1]])
    finally:
        builder.on_kernel_deadline = None
        builder._SHELL_BUDGET_MAX = saved
    assert said == [], said
    print(PASS, "a body whose budget would outlast the stall watchdog arms nothing")


def test_a_part_with_no_room_for_the_wall_goes_to_the_sandbox():
    """Where the screen measures no room for the wall, the kernel call runs in
    the throwaway process, and a crash or a deadline there is said in words,
    with the place. (The child is stubbed: what is tested is the choice.)"""
    plate = Box(40, 30, 2.4) + Pos(0, 0, 6) * Box(10, 10, 10)
    lid = [plate.faces().sort_by(Axis.Z)[-1]]
    asked, said = [], []
    real_run = builder._shell_sandbox_run

    def unsafe(data, idxs, amt, tol, join, timeout=None):
        asked.append(timeout)
        return ("unsafe", None)

    builder._shell_sandbox_run = unsafe
    builder.on_kernel_deadline = said.append
    builder._SHELL_SANDBOX_CACHE.clear()
    try:
        builder._shell(plate, 1.5, lid)
        raise AssertionError("an unsafe sandbox run was taken for a result")
    except ValueError as ex:
        msg = str(ex)
    finally:
        builder._shell_sandbox_run = real_run
        builder.on_kernel_deadline = None
        builder._SHELL_SANDBOX_CACHE.clear()
    assert asked == [builder._shell_budget(len(plate.faces()))], asked
    assert said == [], "the in-process deadline was armed for a sandboxed call"
    assert "did not finish" in msg and "sandbox" in msg and "only 2.40mm thick" in msg, msg
    print(PASS, f"a 2.4 mm plate at a 1.5 mm wall: sandboxed for {asked[0]:g} s, refused with the place: "
                f"...{msg[msg.index('At ('):][:60]}")


CRASHER = """
import json, sys
sys.path.insert(0, %r)
import builder
feats = [
    {"id": "s1", "type": "sketch", "plane": "XY",
     "entities": [{"type": "rectangle", "id": "e1", "width": 14.87, "height": 32.22, "x": -1.6, "y": 4.6}]},
    {"id": "x2", "type": "extrude", "sketch": "s1", "distance": 18.2, "operation": "new",
     "regions": [[-1.6, 4.6, 0.0]], "hiddenBodies": []},
    {"id": "b3", "type": "chamfer", "distance": 1.95, "edges": [
        {"kind": "edge", "by": "nearest", "point": [-1.6, 20.71, 18.2], "body": "body1"},
        {"kind": "edge", "by": "nearest", "point": [5.835, 4.6, 18.2], "body": "body1"}]},
    {"id": "p7", "type": "press-pull", "distance": -3.4, "operation": "cut", "body": "body1",
     "face": {"kind": "face", "by": "nearest", "point": [-2.5466170934728964, 3.695761859043911, 18.2], "body": "body1"}},
    {"id": "h13", "type": "shell", "thickness": 1.3,
     "faces": [{"kind": "face", "by": "nearest", "point": [5.835, 4.6, 8.125], "body": "body1"}]},
]
_p, errs, bodies = builder.rebuild({"parameters": {}, "features": feats}, diagnostics=[])
print("RESULT " + json.dumps({"errors": [[e["feature_id"], e["message"]] for e in errs],
                              "volume": bodies[-1]["shape"].volume}))
"""


def test_the_box_that_segfaulted_the_worker_is_refused_in_words():
    """A box, two chamfered edges, a press/pull of -3.4, Shell 1.3 mm (fuzz
    chain, minimised): exit 139 inside BRepOffset, the whole worker gone. Run
    in a child so that this test fails instead of dying when it comes back."""
    r = subprocess.run([sys.executable, "-c", CRASHER % HERE], capture_output=True, text=True, timeout=300,
                       env=dict(os.environ, SINDRI_DISK_CACHE="0"))
    assert r.returncode == 0, f"the Shell took the process down (exit {r.returncode}): {r.stderr[-300:]}"
    res = json.loads([ln for ln in r.stdout.splitlines() if ln.startswith("RESULT ")][0][7:])
    assert [e[0] for e in res["errors"]] == ["h13"], res
    msg = res["errors"][0][1]
    # either the sandbox stopped it, or (a kernel that no longer crashes) it was refused some other way
    assert "Shell" in msg, msg
    print(PASS, f"the crashing Shell is one red feature, the body kept ({res['volume']:.0f} mm3): {msg[:88]}...")


RIM = """
import json, sys
sys.path.insert(0, %r)
import builder
feats = [
    {"id": "f1", "type": "box", "length": 60, "width": 40, "height": 20},
    {"id": "c2", "type": "chamfer", "distance": %r, "edges": [
        {"kind": "edge", "by": "nearest", "point": [0, 20, 10], "body": "body1"},
        {"kind": "edge", "by": "nearest", "point": [0, -20, 10], "body": "body1"},
        {"kind": "edge", "by": "nearest", "point": [30, 0, 10], "body": "body1"},
        {"kind": "edge", "by": "nearest", "point": [-30, 0, 10], "body": "body1"}]},
    {"id": "h3", "type": "shell", "thickness": %r,
     "faces": [{"kind": "face", "by": "nearest", "point": [0, 0, -10], "body": "body1"}]},
]
_p, errs, bodies = builder.rebuild({"parameters": {}, "features": feats}, diagnostics=[])
print("RESULT " + json.dumps({"errors": [[e["feature_id"], e["message"]] for e in errs],
                              "faces": len(bodies[-1]["shape"].faces()),
                              "volume": bodies[-1]["shape"].volume}))
"""


def test_a_chamfered_rim_smaller_than_the_wall_is_refused_in_words():
    """A box 60x40x20, its top rim chamfered 1 mm, Shell 3 mm with the bottom
    open: room for the wall everywhere, no face under 0.45 walls wide, and exit
    139 inside BRepOffset (review 2027-01). Every rim chamfer smaller than
    about 1.2 walls did it with the opening on the far side, 0.5 mm under a
    1 mm wall too. The wall squeezes the four chamfer strips out of the hollow
    where they meet (`_shell_squeezed`), so the kernel call runs in the
    sandbox. Each document in a child, so this test fails instead of dying."""
    for c, t in ((1.0, 3.0), (0.5, 1.0)):
        r = subprocess.run([sys.executable, "-c", RIM % (HERE, c, t)], capture_output=True, text=True, timeout=300,
                           env=dict(os.environ, SINDRI_DISK_CACHE="0"))
        assert r.returncode == 0, f"chamfer {c:g}, wall {t:g}: the Shell took the process down (exit {r.returncode})"
        res = json.loads([ln for ln in r.stdout.splitlines() if ln.startswith("RESULT ")][0][7:])
        assert [e[0] for e in res["errors"]] == ["h3"], res
        msg = res["errors"][0][1]
        # the sandbox stopped it and names the chamfer; or a kernel that no longer crashes refused it its own way
        assert "Shell" in msg and res["faces"] == 10, res
        assert "sandbox" not in msg or "chamfer smaller than the wall" in msg, msg
        print(PASS, f"rim chamfer {c:g} mm, wall {t:g} mm, bottom open: one red Shell, the body kept: ...{msg[-150:]}")

    # the screen itself: what it sends to the sandbox, and what it does not
    def rim(c, edges="rim"):
        b = Box(60, 40, 20)
        top = b.edges().group_by(Axis.Z)[-1]
        return chamfer(top if edges == "rim" else top[:1], c)

    def bottom(x):
        return [x.faces().sort_by(Axis.Z)[0]]

    b = rim(1.0)
    at = builder._shell_squeezed(b, 3.0, bottom(b))
    assert at is not None and abs(at[2] - 9.5) < 0.05, at   # on a chamfer strip, half a millimetre under the top
    assert builder._shell_squeezed(b, 1.0, bottom(b)) is None, "a 1 mm chamfer has room inside a 1 mm wall"
    assert builder._shell_squeezed(b, 1.7, bottom(b)) is None and builder._shell_squeezed(b, 1.72, bottom(b)) is not None, \
        "a 1 mm chamfer on a square edge is squeezed out past 1.707 mm"
    assert builder._shell_squeezed(b, 3.0, []) is None, "a closed Shell builds with squeezed faces: not screened"
    one = rim(1.0, "one")
    assert builder._shell_squeezed(one, 3.0, bottom(one)) is None, "one squeezed strip alone builds: not screened"
    plain = Box(60, 40, 20)
    assert builder._shell_squeezed(plain, 3.0, bottom(plain)) is None
    # next to the face that is opened a strip loses nothing on that side
    assert builder._shell_squeezed(b, 3.0, [b.faces().sort_by(Axis.Z)[-1]]) is None

    forks = []
    real_run = builder._shell_sandbox_run
    builder._shell_sandbox_run = lambda *a, **k: forks.append(a) or real_run(*a, **k)
    try:
        out = builder._shell(one, 3.0, bottom(one))
    finally:
        builder._shell_sandbox_run = real_run
    assert forks == [] and out.volume > 0, "a box with one chamfered edge was sandboxed"
    print(PASS, "the screen: a 1 mm rim chamfer is squeezed out past a 1.71 mm wall; one strip alone, a closed "
                "Shell and a strip beside the opening are left in-process")


def main():
    for fn in (test_a_piece_with_no_face_picked_is_left_as_it_was,
               test_a_face_picked_on_every_piece_hollows_every_piece,
               test_the_checks_name_what_is_wrong_with_a_result,
               test_a_shell_the_kernel_got_wrong_is_never_green,
               test_a_closed_shell_whose_core_ate_the_walls_is_refused,
               test_a_picked_face_the_kernel_left_whole_is_not_green,
               test_a_second_shell_of_the_same_body_is_the_first_or_refused,
               test_a_wall_as_thick_as_a_round_is_not_broken,
               test_a_plain_shell_runs_in_process_under_a_deadline,
               test_a_part_with_no_room_for_the_wall_goes_to_the_sandbox,
               test_the_box_that_segfaulted_the_worker_is_refused_in_words,
               test_a_chamfered_rim_smaller_than_the_wall_is_refused_in_words,
               test_no_good_shell_is_refused):
        print(fn.__name__)
        fn()
    print("\nall shell result tests passed")


if __name__ == "__main__":
    main()
