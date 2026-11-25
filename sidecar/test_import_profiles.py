"""Recognition build R1 (design .fable/recog/design.md, S1 and S2).

S2, rule D: the facet screen in front of Press/Pull and the offset family
(`_facet_of_an_unrecognised_curve`) refused design faces that only BORDER the
leftovers of a curve: the phone case's floor beside the strips of an unfitted
fillet, and its outer wall beside a fitted corner cylinder that met it 0.06
degrees off tangent. Rule D narrows the window test, never the strip count:
a curved neighbour counts only above _FACET_CURVED_TANGENT_DEG, an in-window
neighbour counts only if it is a PEER (area x _FACET_PEER_AREA >= the face's),
and slivers abstain. A facet's shallow neighbours are its equals, so every
facet still refuses (the cone and sphere pins below).

S1, the profile pass: a through-cut rebuilt from its exact outline (lines and
tangent arcs), so a tessellated slot comes back as 4 faces, not strips.

Every fixture is built here with build123d into a temp dir.

Run:  uv run python test_import_profiles.py
"""

import math
import os
import sys
import tempfile

import occt_smp

occt_smp.configure()

import builder  # noqa: E402
from builder import import_geometry, rebuild  # noqa: E402

os.environ.setdefault("SINDRI_DISK_CACHE", "0")

PASS = "✓"


class _Patched:
    """Set attributes of `builder` for the duration of a with-block."""

    def __init__(self, **kw):
        self.kw, self.real = kw, {}

    def __enter__(self):
        for k, v in self.kw.items():
            self.real[k] = getattr(builder, k, _MISSING)
            setattr(builder, k, v)

    def __exit__(self, *exc):
        for k, v in self.real.items():
            if v is _MISSING:
                delattr(builder, k)
            else:
                setattr(builder, k, v)


_MISSING = object()


def _old_rule():
    """The screen as it was before rule D: no curved floor, no peer test."""
    return _Patched(_FACET_CURVED_TANGENT_DEG=builder._FACET_TANGENT_DEG, _FACET_PEER_AREA=0)


def _refused(part, face):
    return builder._facet_of_an_unrecognised_curve(part, [face]) is not None


def _faceted_doc(path, *extra):
    """Import with `_fit_surfaces` stubbed to the identity (the state of a body
    whose curves the fitter declined), plus whatever features follow."""
    with _Patched(_fit_surfaces=lambda shape, debug=False, report=None, **_kw: shape):
        payload = import_geometry(path, "stl")
        doc = {"parameters": {}, "features": [
            {"id": "im", "type": "import", "format": "stl", "name": "m",
             "geom": payload["geom"]}] + list(extra)}
        return rebuild(doc)


def _largest(faces, pred):
    cand = [f for f in faces if pred(f)]
    return max(cand, key=lambda f: f.area) if cand else None


# --------------------------------------------------------------------------- S2

def test_a_cap_beside_unfitted_fillet_strips_presses():
    """RED before rule D: a box whose top fillets the fitter did not recognise
    (fitter stubbed off, 15 degree facets). Its cap meets the first fillet strip
    at a tessellation angle and has several shallow neighbours, so the screen
    called the 56 x 36 cap a facet and Press/Pull refused it. The strips are
    0.5 mm wide: no peer of the cap. GREEN: the cap presses, onto area x d."""
    from build123d import Axis, Box, export_stl, fillet as b_fillet

    d = tempfile.mkdtemp()
    src = b_fillet(Box(60, 40, 10).edges().group_by(Axis.Z)[-1], radius=2)
    p = os.path.join(d, "top_fillets.stl")
    export_stl(src, p, tolerance=1.0, angular_tolerance=math.radians(15))
    _part, errors, bodies = _faceted_doc(p)
    assert not errors, errors
    body = bodies[0]["shape"]
    assert not any(f.geom_type.name == "CYLINDER" for f in body.faces()), "the stub must leave the fillets faceted"
    cap = _largest(body.faces(), lambda f: f.geom_type.name == "PLANE" and f.normal_at().Z > 1 - 1e-9)
    assert cap is not None and abs(cap.area - 56 * 36) < 1.0, cap and cap.area
    with _old_rule():
        assert _refused(body, cap), "precondition: the old screen must refuse this cap"
    assert not _refused(body, cap), "rule D: a cap beside the strips of a fillet is not a facet"
    c = cap.center()   # by "normal" would bind the flattest STRIP (10 mm2), not the cap
    sel = {"kind": "face", "by": "nearest", "point": [c.X, c.Y, c.Z]}
    part, errors, _b = _faceted_doc(p, {"id": "pp", "type": "press-pull", "face": sel, "distance": 1.0})
    assert not errors, errors
    dv = part.volume - body.volume
    assert abs(dv - cap.area) <= 0.02 * cap.area, (dv, cap.area)
    print(f"{PASS} a cap beside unfitted fillet strips presses: dV {dv:.2f} for area {cap.area:.2f}")


def test_a_freed_facet_that_presses_into_nothing_is_refused():
    """check-1 blocker: rule D freed the phone case's floor, and a -0.5 push
    there came back VALID with -0.05 mm3 moved of the -4,462 asked, a green
    chip on an edit that did nothing, where the old screen had refused it in
    words. The boolean is stubbed to give that result back (the input body,
    unchanged) on the rule-D cap of the fillet box: the old facet refusal must
    come back. RED before the guard: the press returned the unchanged body.
    The same cap with the real boolean still presses (the test above)."""
    from build123d import Axis, Box, export_stl, fillet as b_fillet

    d = tempfile.mkdtemp()
    src = b_fillet(Box(60, 40, 10).edges().group_by(Axis.Z)[-1], radius=2)
    p = os.path.join(d, "top_fillets.stl")
    export_stl(src, p, tolerance=1.0, angular_tolerance=math.radians(15))
    _part, errors, bodies = _faceted_doc(p)
    assert not errors, errors
    body = bodies[0]["shape"]
    cap = _largest(body.faces(), lambda f: f.geom_type.name == "PLANE" and f.normal_at().Z > 1 - 1e-9)
    with _old_rule():
        assert _refused(body, cap), "precondition: only rule D frees this cap"
    assert not _refused(body, cap)
    for dist in (1.0, -0.5):
        with _Patched(_tidied_bool=lambda base, tool, kind, keep=frozenset(), **_k: base):
            try:
                out = builder._press_pull(body, cap, dist)
            except ValueError as e:
                assert str(e) == builder._FACETED_CURVE_REFUSAL, e
            else:
                raise AssertionError(f"a push of {dist} that moved {out.volume - body.volume:.3g} mm3 "
                                     "was kept, not refused")
    print(f"{PASS} a rule-D face whose push moves nothing gets the facet refusal back")


def _nearly_tangent_box(off_deg=0.06, r=3.0, x0=3.0, x1=37.0, h=20.0, depth=10.0):
    """An extruded rounded rectangle whose two BOTTOM corner arcs meet the
    bottom wall `off_deg` off tangent (their centres shifted along the wall),
    the other joints tangent. Valid and closed by construction: the edges are
    shared, nothing is rotated after the fact (crit-reg 8)."""
    from build123d import Edge, Face, Vector, Wire, extrude

    dlt = r * math.tan(math.radians(off_deg))
    rho = math.hypot(dlt, r)
    cr = (x1 + dlt, r)
    cl = (x0 - dlt, r)
    xr = cr[0] + rho
    xl = cl[0] - rho

    def arc(c, rad, a0, a1):
        am = (a0 + a1) / 2
        pt = lambda a: Vector(c[0] + rad * math.cos(a), c[1] + rad * math.sin(a), 0)
        return Edge.make_three_point_arc(pt(a0), pt(am), pt(a1))

    a_r0 = math.atan2(0 - cr[1], x1 - cr[0])
    a_l1 = math.atan2(0 - cl[1], x0 - cl[0])
    edges = [
        Edge.make_line(Vector(x0, 0, 0), Vector(x1, 0, 0)),
        arc(cr, rho, a_r0, 0.0),
        Edge.make_line(Vector(xr, r, 0), Vector(xr, h - r, 0)),
        arc((xr - r, h - r), r, 0.0, math.pi / 2),
        Edge.make_line(Vector(xr - r, h, 0), Vector(xl + r, h, 0)),
        arc((xl + r, h - r), r, math.pi / 2, math.pi),
        Edge.make_line(Vector(xl, h - r, 0), Vector(xl, r, 0)),
        arc(cl, rho, -math.pi, a_l1),
    ]
    return extrude(Face(Wire(edges)), depth)


def test_a_wall_beside_a_nearly_tangent_fitted_cylinder_presses():
    """RED before rule D: the phone case's outer wall met its fitted corner
    cylinder 0.06 degrees off tangent (a fit residual), just over the 0.05
    floor, with the cylinder at both ends: in the window, two near neighbours,
    refused. D1 lifts the floor to 0.2 degrees for a CURVED neighbour only."""
    part = _nearly_tangent_box()
    from OCP.BRepCheck import BRepCheck_Analyzer
    assert BRepCheck_Analyzer(part.wrapped).IsValid() and len(part.solids()) == 1
    wall = _largest(part.faces(), lambda f: f.geom_type.name == "PLANE" and f.normal_at().Y < -1 + 1e-9)
    assert wall is not None
    with _old_rule():
        assert _refused(part, wall), "precondition: the old screen must refuse this wall"
    assert not _refused(part, wall), "rule D: a fit's 0.06 degree residual is not a facet step"
    out = builder._press_pull(part, wall, 1.0)
    dv = out.volume - part.volume
    assert abs(dv - wall.area) <= 0.02 * wall.area, (dv, wall.area)
    print(f"{PASS} a wall beside a 0.06 degree off-tangent cylinder presses: dV {dv:.3f} for area {wall.area:.3f}")


def _sliver_flanked_prism():
    """A 20 x 10 prism whose bottom wall F has, at each end, a 1e-3 mm facet
    turned 10 degrees: two sliver faces (0.01 mm2, under b_v x perimeter), the
    only shallow neighbours F has."""
    from build123d import Face, Vector, Wire, extrude

    c, s = math.cos(math.radians(10)), math.sin(math.radians(10))
    t = 1e-3
    pts = [(1, 0), (19, 0), (19 + t * c, t * s), (20, 1), (20, 10), (0, 10), (0, 1), (1 - t * c, t * s)]
    return extrude(Face(Wire.make_polygon([Vector(x, y, 0) for x, y in pts], close=True)), 10)


def test_a_sliver_does_not_free_a_facet():
    """Crit-reg 11: under the peer test alone (D2 without the abstain rule) a
    face whose only shallow neighbours are slivers reads as "no peer" and is
    freed (polargraph 84914 freed slivers that way). Slivers abstain, so this
    face keeps the old answer."""
    part = _sliver_flanked_prism()
    from OCP.BRepCheck import BRepCheck_Analyzer
    assert BRepCheck_Analyzer(part.wrapped).IsValid()
    wall = _largest(part.faces(), lambda f: f.geom_type.name == "PLANE" and f.normal_at().Y < -1 + 1e-9)
    slivers = [f for f in part.faces() if f.area < 0.02]
    assert len(slivers) == 2, [f.area for f in part.faces()]
    with _old_rule():
        assert _refused(part, wall), "precondition: the old screen refuses it"
    import import_gate
    real = import_gate.bv_of
    import_gate.bv_of = lambda diag: 0.0     # no face is a sliver: the peer test alone
    try:
        freed_without_abstain = not _refused(part, wall)
    finally:
        import_gate.bv_of = real
    assert freed_without_abstain, "the fixture must be one the peer test alone frees"
    assert _refused(part, wall), "a face whose only shallow neighbours are slivers must still refuse"
    print(f"{PASS} slivers abstain: a face flanked only by slivers still refuses")


def _refusal_count(path):
    payload = import_geometry(path, "stl")
    _p, errors, bodies = rebuild({"parameters": {}, "features": [
        {"id": "im", "type": "import", "format": "stl", "name": "m", "geom": payload["geom"]}]})
    assert not errors, errors
    body = bodies[0]["shape"]
    planar = [f for f in body.faces() if f.geom_type.name == "PLANE"]
    new = sum(_refused(body, f) for f in planar)
    with _old_rule():
        old = sum(_refused(body, f) for f in planar)
    return len(body.faces()), len(planar), old, new


def test_every_cone_and_sphere_facet_still_refuses():
    """Pins for the docstring's cone 114/114 and sphere 298/298 (crit-geom F7):
    every leftover facet of a cone and of a sphere the fitter left faceted is
    refused by rule D exactly as by the old screen. A facet's shallow
    neighbours are its equals, so the peer test must not free any of them."""
    from build123d import Cone, Sphere, export_stl

    d = tempfile.mkdtemp()
    for name, src in (("cone", Cone(10, 4, 20)), ("sphere", Sphere(10))):
        p = os.path.join(d, f"{name}.stl")
        export_stl(src, p, tolerance=0.05, angular_tolerance=0.2)
        n, planar, old, new = _refusal_count(p)
        print(f"  {name}: {n} faces, {planar} planar, refused old {old}, rule D {new}")
        assert old > 0, f"the {name} fixture has no facet the old screen refuses"
        assert new == old, f"rule D freed {old - new} facets of a {name}"
    print(f"{PASS} every cone and sphere facet still refuses under rule D")


# --------------------------------------------------------------------------- S1

def _stadium_pts(cx, L=9.8, w=3.2, step=15.0, wobble=0.0, cy=0.0, wobble_pow=1):
    """A slot along y centred at (cx, cy) as a polygon: straight sides at
    x = cx +- w/2, each end a semicircle as chords `step` degrees apart. With
    `wobble` the end's radius runs r -> r + wobble -> r across it (the phone
    case's slot ends: 1.6 -> 1.617 -> 1.6), as sin(t)**wobble_pow (at the
    default 1 that is, to first order, a circle shifted by `wobble`; at 4 it
    is no circle at all)."""
    r = w / 2
    h = L / 2 - r
    n = int(round(180 / step))
    pts = []
    for yc, a0 in ((cy + h, 0.0), (cy - h, 180.0)):
        for i in range(n + 1):
            t = math.radians(a0 + 180.0 * i / n)
            rr = r + wobble * math.sin(math.pi * i / n) ** wobble_pow
            pts.append((cx + rr * math.cos(t), yc + rr * math.sin(t)))
    return pts


def _rr_pts(w, h, r, step_deg=15, chamfer_corner=None, ch=0.2, cx=0.0, cy=0.0):
    """A rounded rectangle as a polygon (corner chords `step_deg` apart); one
    corner optionally a chamfer of leg `ch` instead (crit-geom F2.3)."""
    pts = []
    cs = [(w / 2 - r, h / 2 - r, 0), (-w / 2 + r, h / 2 - r, 90), (-w / 2 + r, -h / 2 + r, 180),
          (w / 2 - r, -h / 2 + r, 270)]
    sharp = [(w / 2, h / 2), (-w / 2, h / 2), (-w / 2, -h / 2), (w / 2, -h / 2)]
    dirs = [((0, -1), (-1, 0)), ((1, 0), (0, -1)), ((0, 1), (1, 0)), ((-1, 0), (0, 1))]
    for k, (x, y, a0) in enumerate(cs):
        if chamfer_corner == k:
            sx, sy = sharp[k]
            pts.append((cx + sx + dirs[k][0][0] * ch, cy + sy + dirs[k][0][1] * ch))
            pts.append((cx + sx + dirs[k][1][0] * ch, cy + sy + dirs[k][1][1] * ch))
            continue
        n = int(round(90 / step_deg))
        for i in range(n + 1):
            a = math.radians(a0 + 90 * i / n)
            pts.append((cx + x + r * math.cos(a), cy + y + r * math.sin(a)))
    return pts


def _plate(holes, W=30.0, H=20.0, T=1.4, bottoms=None):
    """A W x H x T plate centred on the origin with straight through-holes
    (polygons in XY). `bottoms[i]`, when given, is hole i's outline on the
    bottom face (a lofted, drafted hole)."""
    from build123d import Box, BuildLine, BuildPart, BuildSketch, Mode, Plane, Polyline, add, extrude, make_face

    with BuildPart() as p:
        Box(W, H, T)
        for i, pts in enumerate(holes):
            bot = bottoms[i] if bottoms else None
            if bot is None:
                with BuildSketch(Plane.XY.offset(T / 2)):
                    with BuildLine():
                        Polyline(*pts, close=True)
                    make_face()
                extrude(amount=-T, mode=Mode.SUBTRACT)
            else:
                add(_frustum(pts, bot, T), mode=Mode.SUBTRACT)
    return p.part


def _frustum(top, bot, T):
    """A drafted hole's tool: planar quads from the `top` rim (z = T/2) to the
    `bot` rim (z = -T/2), extended 0.5 mm past both caps."""
    from build123d import Face, Shell, Solid, Vector, Wire

    def at(z, i):
        s = (T / 2 - z) / T
        return Vector(top[i][0] + s * (bot[i][0] - top[i][0]), top[i][1] + s * (bot[i][1] - top[i][1]), z)

    zt, zb, n = T / 2 + 0.5, -T / 2 - 0.5, len(top)
    fs = [Face(Wire.make_polygon([at(zt, i), at(zt, (i + 1) % n), at(zb, (i + 1) % n), at(zb, i)], close=True))
          for i in range(n)]
    fs.append(Face(Wire.make_polygon([at(zt, i) for i in range(n)], close=True)))
    fs.append(Face(Wire.make_polygon([at(zb, i) for i in range(n)], close=True)))
    tool = Solid(Shell(fs))
    return Solid(tool.wrapped.Reversed()) if tool.volume < 0 else tool


def _prism(pts, z0, z1):
    from build123d import Face, Vector, Wire, extrude

    return extrude(Face(Wire.make_polygon([Vector(x, y, z0) for x, y in pts], close=True)), z1 - z0)


def _census(shape):
    c = {}
    for f in shape.faces():
        c[f.geom_type.name] = c.get(f.geom_type.name, 0) + 1
    return c


def _mesh_of(shape, d, name="m.stl"):
    import import_gate
    from build123d import export_stl

    p = os.path.join(d, name)
    export_stl(shape, p, tolerance=1e-4, angular_tolerance=0.1)
    return import_gate.load_mesh(p), p


def _profile(shape, mesh):
    import collections
    import import_gate

    st = collections.Counter()
    bv = import_gate.bv_of(builder._bbox_diagonal(shape))
    return builder._fit_profiles(shape, mesh.V, mesh.F, bv, stats=st), st


def _radii(shape):
    from OCP.BRepAdaptor import BRepAdaptor_Surface

    return sorted(BRepAdaptor_Surface(f.wrapped).Cylinder().Radius() for f in shape.faces()
                  if f.geom_type.name == "CYLINDER")


def _valid(shape):
    from OCP.BRepCheck import BRepCheck_Analyzer

    return BRepCheck_Analyzer(shape.wrapped).IsValid()


def test_a_tessellated_slot_plate_gets_exact_slots():
    """RED before the pass: a 30 x 20 x 1.4 plate with three 3.2 x 9.8 slots,
    imported with the direct fit refused (stubbed to decline, as on the phone
    case), came back as the refacet's planar strips, 26 wall faces per slot.
    GREEN: 4 faces per slot, R 1.6 +- 0.012, and a rim fillet 0.3, a rim
    chamfer 0.3 and a Split through the slot centres all build. The second
    variant draws each slot end with the case's wobble (R 1.6 -> 1.617 -> 1.6)
    on a plate the case's size (150 x 100: a 30 x 20 plate's bar is 0.01 mm,
    tighter than the wobble, and the gate then rightly refuses the outline)."""
    from build123d import Axis

    for label, W, H, xs, wob in (("plain", 30, 20, (-8, 0, 8), 0.0), ("wobble", 150, 100, (-40, 0, 40), 0.017)):
        src = _plate([_stadium_pts(x, wobble=wob) for x in xs], W=W, H=H)
        d = tempfile.mkdtemp()
        _m, p = _mesh_of(src, d)
        _part, errors, bodies = _faceted_doc(p)
        assert not errors, errors
        body = bodies[0]["shape"]
        c = _census(body)
        assert c.get("CYLINDER") == 6 and len(body.faces()) == 6 + 3 * 4, (label, c)
        assert all(abs(r - 1.6) <= 0.012 for r in _radii(body)), (label, _radii(body))
        top = [e for e in body.edges() if e.geom_type.name == "LINE" and abs(e.center().Z - 0.7) < 1e-6
               and abs(e.center().X - xs[0]) < 2 and e.length > 5]
        assert top, f"{label}: no straight slot rim edge on the top cap"
        m = top[0].center()
        es = {"kind": "edge", "by": "nearest", "point": [m.X, m.Y, m.Z]}
        for feat in ({"id": "fl", "type": "fillet", "edges": [es], "radius": 0.3},
                     {"id": "ch", "type": "chamfer", "edges": [es], "distance": 0.3},
                     {"id": "sp", "type": "split", "keep": "both", "groupSides": True, "body": bodies[0]["id"],
                      "plane": {"origin": [0, 0, 0], "normal": [0, 1, 0], "xdir": [1, 0, 0]}, "offset": 0}):
            part, errors, after = _faceted_doc(p, feat)
            assert not errors, (label, feat["type"], errors)
            assert all(_valid(b["shape"]) for b in after), (label, feat["type"])
            if feat["type"] == "split":
                assert len(after) == 2, (label, len(after))
            else:
                assert abs(part.volume - body.volume) > 1e-4, (label, feat["type"], "nothing changed")
        print(f"{PASS} {label} slot plate: 3 slots of 4 faces, R {_radii(body)[0]:.4f}; fillet, chamfer, Split build")


def test_native_polygon_holes_keep_their_census():
    """D2 per chord: a native polygon hole is already exact and must come back
    as the input OBJECT (the revision-1 pass rounded every one of them and the
    gate could not see it). The plate is 150 x 100 x 3, so the 1% volume check
    could not have caught a rounding either."""
    from build123d import BuildPart, BuildSketch, Box, Mode, Plane, Rectangle, RegularPolygon, extrude

    def plate(sk):
        with BuildPart() as p:
            Box(150, 100, 3)
            with BuildSketch(Plane.XY.offset(1.5)):
                sk()
            extrude(amount=-3, mode=Mode.SUBTRACT)
        return p.part

    legs = (("triangle", lambda: RegularPolygon(3, 3)), ("square 5", lambda: Rectangle(5, 5)),
            ("rectangle 10x2", lambda: Rectangle(10, 2)), ("hexagon", lambda: RegularPolygon(3.175, 6)),
            ("octagon", lambda: RegularPolygon(3, 8)), ("12-gon", lambda: RegularPolygon(3, 12)),
            ("15-gon", lambda: RegularPolygon(3, 15)), ("16-gon", lambda: RegularPolygon(3, 16)))
    d = tempfile.mkdtemp()
    for name, sk in legs:
        s = plate(sk)
        mesh, _p = _mesh_of(s, d)
        out, st = _profile(s, mesh)
        assert out is s, f"the pass changed a native {name}: {dict(st)}"
        assert not st["profiles"]
    print(f"{PASS} {len(legs)} native polygon holes come back untouched (the input object)")


def test_the_pass_does_not_touch_an_exact_body():
    """The truth drill: `_fit_profiles` on every kind-A generator's B-rep
    (tools/mesh_eval/gen_kind_a.py, smoke plan, rebuilt here) must not change
    its census. A job whose walls already are its outline is `alreadyExact`."""
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "tools", "mesh_eval"))
    import gen_kind_a as K
    from build123d import Solid, Compound
    from OCP.TopAbs import TopAbs_SOLID

    plan = K.make_plan()
    d = tempfile.mkdtemp()
    done = skipped = 0
    for spec in plan:
        try:
            import random
            part, _meta = spec["build"](random.Random(spec["seed"]))
        except Exception:  # noqa: BLE001 - a sample file not shipped here (realbrep)
            skipped += 1
            continue
        w = part.wrapped if hasattr(part, "wrapped") else part
        s = Solid(w) if w.ShapeType() == TopAbs_SOLID else Compound(w)
        mesh, _p = _mesh_of(s, d)
        out, st = _profile(s, mesh)
        assert out is s or _census(out) == _census(s), (spec["id"], _census(s), _census(out), dict(st))
        assert not st["profiles"], (spec["id"], dict(st))
        done += 1
    assert done >= len(plan) - 4, (done, skipped)
    print(f"{PASS} the pass leaves all {done} kind-A truths as they were ({skipped} not buildable here)")


def test_a_chamfered_corner_stays_a_chamfer():
    """A chamfer chord is sharp at both ends, so it is a LINE, not part of the
    corner arc: a rounded-rectangle slot (as chords) with one corner chamfered
    0.2 comes back as 5 lines and 3 arcs, and the gate passes it with no
    sample off the mesh (r2mDevMax 0). Revision 1 rounded the chamfer away."""
    import import_gate
    from build123d import Compound

    src = _plate([_rr_pts(10, 4, 0.8, chamfer_corner=0, ch=0.2)], W=60, H=40)
    d = tempfile.mkdtemp()
    mesh, _p = _mesh_of(src, d)
    out, st = _profile(src, mesh)
    assert out is not src and st["profiles"] == 1, dict(st)
    c = _census(out)
    assert (c.get("PLANE"), c.get("CYLINDER")) == (6 + 5, 3), c
    v = import_gate.check_result(Compound([out]), mesh, "faceted", fit_attempt=True)
    assert v["pass"] and (v["metrics"].get("r2mDevMax") or 0) == 0, (v.get("code"), v["metrics"].get("r2mDevMax"))
    print(f"{PASS} a chamfered corner stays a chamfer: 5 lines + 3 arcs, gate pass, r2mDevMax 0")


def _good_slot():
    return _stadium_pts(-20)


def test_what_is_not_a_through_cut_is_declined_and_costs_nothing_else():
    """Must-decline legs (crit-geom F2.5): each body carries one more, good,
    slot, and that slot must still be rebuilt while the other job is declined
    for its own reason."""
    import math as _m
    from build123d import Box, BuildPart, BuildLine, BuildSketch, Cylinder, Line, Locations, Mode, Plane, \
        Polyline, Pos, ThreePointArc, extrude, fillet, make_face, vertices

    d = tempfile.mkdtemp()

    def check(name, s, mesh_src, why):
        mesh, _p = _mesh_of(mesh_src, d)
        out, st = _profile(s, mesh)
        assert st["profiles"] == 1 and out is not s, (name, dict(st))
        assert st[why] >= 1, (name, why, dict(st))
        assert _valid(out)
        print(f"  {name}: declined ({why}), the good slot rebuilt")

    # a drafted slot: 1 degree over 1.4 mm, and 4.5 degrees over 10 mm
    for T, deg in ((1.4, 1.0), (10.0, 4.5)):
        off = T * _m.tan(_m.radians(deg))
        top = _rr_pts(10, 4, 1.5, cx=15)
        bot = _rr_pts(10 - 2 * off, 4 - 2 * off, 1.5 - off, cx=15)
        s = _plate([_good_slot(), top], W=60, H=40, T=T, bottoms=[None, bot])
        check(f"draft {deg} deg over {T} mm", s, s, "why:lean")
    # a fitted R 20 side with r 0.5 corners (exact): the outline fit is off it
    with BuildPart() as p:
        Box(60, 40, 1.4)
        with BuildSketch(Plane.XY.offset(0.7)):
            with BuildLine():
                Line((7, -3), (23, -3))
                Line((23, -3), (23, 2))
                ThreePointArc((23, 2), (15, 2 + 20 - _m.sqrt(400 - 64)), (7, 2))
                Line((7, 2), (7, -3))
            make_face()
            fillet(vertices(), radius=0.5)
        extrude(amount=-1.4, mode=Mode.SUBTRACT)
        with BuildSketch(Plane.XY.offset(0.7)):
            with BuildLine():
                Polyline(*_good_slot(), close=True)
            make_face()
        extrude(amount=-1.4, mode=Mode.SUBTRACT)
    check("fitted R 20 side", p.part, p.part, "judge:vertexOff")
    # a slot that cuts into a boss: its walls reach a second cap, the boss top
    rr = _rr_pts(10, 4, 1.5, cx=15)
    s = _plate([_good_slot()], W=60, H=40) + Pos(19, 0, 1.2) * Cylinder(3, 1.0)
    s = s - _prism(rr, -1.0, 2.0)
    check("slot into a boss", s, s, "why:notThrough")
    # non-parallel caps: the bottom of the plate is tilted under the slot
    s = _plate([_good_slot(), _rr_pts(10, 4, 1.5, cx=15)], W=60, H=40, T=3.0)
    from build123d import Axis
    s = s - Pos(15, 0, -1.5) * (Box(14, 44, 1.0).rotate(Axis.Y, 4))
    check("non-parallel caps", s, s, "why:notThrough")
    # the walls 11 b_v off the mesh: the mesh's slot is wider than the body's
    import import_gate
    bv = import_gate.bv_of((60 ** 2 + 40 ** 2 + 1.4 ** 2) ** 0.5)
    s = _plate([_good_slot(), _rr_pts(10, 4, 1.5, cx=15)], W=60, H=40)
    wide = _plate([_good_slot(), _rr_pts(10 + 22 * bv, 4 + 22 * bv, 1.5 + 11 * bv, cx=15)], W=60, H=40)
    check("walls 11 b_v off the mesh", s, wide, "judge:vertexOff")
    print(f"{PASS} drafted, R 20, boss, non-parallel and off-mesh jobs are declined; the good slot is rebuilt")


def test_one_bad_job_costs_only_its_job():
    """F4: one job whose rebuilt outline makes its cap fail BRepCheck (injected:
    its BUILD wire is moved across the plate's edge; the judge saw the true
    one) is dropped by bisecting the cap's jobs, and the other two slots are
    rebuilt."""
    src = _plate([_stadium_pts(x) for x in (-8, 0, 8)])
    d = tempfile.mkdtemp()
    mesh, _p = _mesh_of(src, d)
    real = builder._profile_wire
    seen = {}

    def bad(prof, o, u, v, nrm):
        w = real(prof, o, u, v, nrm)
        from build123d import Wire
        c = Wire(w).bounding_box().center()
        key = (round(c.X, 3), round(c.Y, 3), round(c.Z, 3))
        seen[key] = seen.get(key, 0) + 1
        if abs(c.X - 8) < 0.5 and seen[key] > 1:          # the build call of the x = 8 slot
            from build123d import Pos
            return Pos(6.5, 0, 0) * Wire(w)
        return w

    with _Patched(_profile_wire=lambda prof, o, u, v, nrm: _unwrap(bad(prof, o, u, v, nrm))):
        out, st = _profile(src, mesh)
    assert out is not src and st["profiles"] == 2, dict(st)
    assert st["why:capJobDropped"] == 1 or st["why:buildFailed"] == 1, dict(st)
    assert _valid(out) and _census(out).get("CYLINDER") == 4, _census(out)
    print(f"{PASS} one bad job costs only its job: 2 of 3 slots rebuilt ({dict(st)})")


def _bad_build_wires(every, nbad, shift=500.0):
    """A `_profile_wire` that moves the BUILD wire (its second call; the judge
    saw the first, true one) of every `every`-th job, `nbad` of them, by
    `shift` mm along X, so that job's cap fails BRepCheck."""
    import collections
    from build123d import Pos, Wire

    real = builder._profile_wire
    seen, order = collections.Counter(), []

    def bad(prof, o, u, v, nrm):
        w = real(prof, o, u, v, nrm)
        c = Wire(w).bounding_box().center()
        key = (round(c.X, 2), round(c.Y, 2))
        seen[key] += 1
        if seen[key] == 1:
            order.append(key)
        if seen[key] > 1 and key in order[:nbad * every:every]:
            return (Pos(shift, 0, 0) * Wire(w)).wrapped
        return _unwrap(w)

    return bad


def test_the_cap_bisection_never_goes_quiet():
    """check-1 / review-1: the bisection over a bad cap's jobs (`good`) and
    the clash loop sit inside one round of the cap loop, whose only tick was
    at its top, so each bad job silenced the heartbeat for the whole bisection
    (on the case: 2.8 s for one bad job, 15.5 s for 8). Behavioural, like the
    gate's: 55 slots in one cap, 4 bad jobs; the widest gap between ticks must
    stay under 1 s and within 0.5 s of the same pass with no bad job. RED
    before the tick in `cap_ok`: 3.6 s against 0.06 s (measured)."""
    import time
    import numpy as np

    holes = [_stadium_pts(-50 + 10 * i, cy=y) for i in range(11) for y in (-30, -15, 0, 15, 30)]
    src = _plate(holes, W=130, H=100)
    d = tempfile.mkdtemp()
    mesh, _p = _mesh_of(src, d)
    gaps = []
    for nbad in (0, 4):
        stamps = []
        with _Patched(_profile_wire=_bad_build_wires(9, nbad),
                      on_feature_tick=lambda _i: stamps.append(time.monotonic())):
            stamps.append(time.monotonic())
            out, st = _profile(src, mesh)
            stamps.append(time.monotonic())
        assert st["profiles"] == 55 - nbad and st["why:capJobDropped"] == nbad, (nbad, dict(st))
        gaps.append(float(np.diff(stamps).max()))
    g0, g4 = gaps
    assert g4 < 1.0 and g4 <= g0 + 0.5, f"widest gap {g4:.2f} s with 4 bad jobs ({g0:.2f} s with none)"
    print(f"{PASS} the cap bisection ticks: widest gap {g4:.2f} s with 4 bad jobs, {g0:.2f} s with none")


def test_two_jobs_that_clash_cost_one_of_them():
    """review-1: two jobs on one cap that each build alone and clash together
    were not covered: with the re-add-one-at-a-time block disabled every test
    still passed. Here the slots at x = 4 and x = 8 (3.2 mm wide, a 0.8 mm web
    between them) get BUILD wires shifted 0.6 mm towards each other. Alone,
    each clears the other's OLD outline and its cap passes BRepCheck; together
    the two new outlines cross. Exactly one is dropped, the other three slots
    are rebuilt, the result is valid. RED with the clash block disabled
    (`if False:`): the cap never builds and the pass gives the input back."""
    src = _plate([_stadium_pts(x) for x in (-8, 0, 4, 8)], W=40)
    d = tempfile.mkdtemp()
    mesh, _p = _mesh_of(src, d)
    real = builder._profile_wire
    seen = {}

    def clash(prof, o, u, v, nrm):
        w = real(prof, o, u, v, nrm)
        from build123d import Pos, Wire
        c = Wire(w).bounding_box().center()
        key = (round(c.X, 3), round(c.Y, 3), round(c.Z, 3))
        seen[key] = seen.get(key, 0) + 1
        if seen[key] > 1 and (abs(c.X - 4) < 0.5 or abs(c.X - 8) < 0.5):   # the build calls
            return (Pos(0.6 if c.X < 6 else -0.6, 0, 0) * Wire(w)).wrapped
        return _unwrap(w)

    with _Patched(_profile_wire=clash):
        out, st = _profile(src, mesh)
    assert out is not src, dict(st)
    assert st["why:capJobDropped"] == 1, dict(st)
    assert st["profiles"] == 3 and _valid(out) and _census(out).get("CYLINDER") == 6, (dict(st), _census(out))
    print(f"{PASS} two clashing jobs cost one of them: 3 of 4 slots rebuilt ({dict(st)})")


def _unwrap(w):
    return w.wrapped if hasattr(w, "wrapped") else w


def test_a_body_with_a_cavity_is_profiled_per_shell():
    """F4: a slot plate with a sealed 8 x 8 x 2 void. The revision-1 pass put
    every face into ONE shell and the result was invalid (`resultInvalid`).
    Per shell: the slot is rebuilt and the void's shell is added unchanged."""
    from build123d import Box, Pos

    src = _plate([_stadium_pts(-8)], W=40, H=20, T=4.0) - Pos(8, 0, 0) * Box(8, 8, 2)
    assert len(src.shells()) == 2 and _valid(src)
    d = tempfile.mkdtemp()
    mesh, _p = _mesh_of(src, d)
    out, st = _profile(src, mesh)
    assert out is not src and st["profiles"] == 1, dict(st)
    assert _valid(out) and len(out.shells()) == 2 and len(out.solids()) == 1
    assert _census(out).get("CYLINDER") == 2
    void = min(out.shells(), key=lambda s: s.area)
    assert len(void.faces()) == 6 and abs(void.area - (2 * 64 + 4 * 16)) < 1e-6, (len(void.faces()), void.area)
    assert abs(out.volume - (40 * 20 * 4 - 64 * 2 - (6.6 * 3.2 + math.pi * 1.6 ** 2) * 4)) < 0.05, out.volume
    print(f"{PASS} a body with a cavity is profiled per shell: slot rebuilt, void untouched")


def test_profiling_is_deterministic():
    """Two runs give the same BRepTools bytes (so the arcs start at the same
    points), and no full-circle seam is ever built (full circles are left to
    the fitter)."""
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.BRepTools import BRepTools
    from OCP.GeomAbs import GeomAbs_CurveType

    src = _plate([_stadium_pts(x) for x in (-8, 0, 8)] + [_rr_pts(4, 3, 0.8, cx=0, cy=7)], W=30, H=20)
    d = tempfile.mkdtemp()
    mesh, _p = _mesh_of(src, d)
    blobs = []
    for k in range(2):
        out, st = _profile(src, mesh)
        assert st["profiles"] == 4, dict(st)
        p = os.path.join(d, f"run{k}.brep")
        BRepTools.Write_s(out.wrapped, p)
        blobs.append(open(p, "rb").read())
        for e in out.edges():
            c = BRepAdaptor_Curve(e.wrapped)
            if c.GetType() == GeomAbs_CurveType.GeomAbs_Circle:
                assert abs(c.LastParameter() - c.FirstParameter()) < 2 * math.pi - 1e-6, "a full circle was built"
    assert blobs[0] == blobs[1], "two runs of the pass gave different bytes"
    print(f"{PASS} the pass is deterministic ({len(blobs[0])} identical bytes) and builds no full circle")


def test_a_needle_folded_outline_builds_valid():
    """P1, unit leg on `_planar_face_from_region`: one outline whose boundary
    runs 4 -> 5 -> 5 - 3e-5 -> 6 along y = 0 (a needle pair 3e-5 mm apart, the
    phone case's) is a fold at the default 1e-6 and a valid face at
    `_OUTLINE_DEDUP_MM`. RED by construction (crit-reg 8)."""
    import numpy as np

    loop = [(0, 0), (4, 0), (5, 0), (5 - 3e-5, 0), (6, 0), (10, 0), (10, 10), (0, 10)]
    snapped = np.array([(x, y, 0.0) for x, y in loop] + [(5.0, 5.0, 0.0)])
    c = len(loop)
    rtris = [(c, i, (i + 1) % len(loop)) for i in range(len(loop))]
    p0, nn = np.zeros(3), np.array((0.0, 0.0, 1.0))
    st_old, f_old = builder._planar_face_from_region(rtris, p0, nn, snapped)
    st_new, f_new = builder._planar_face_from_region(rtris, p0, nn, snapped,
                                                     outline_dedup=builder._OUTLINE_DEDUP_MM)
    assert st_old != builder._REGION_OK, "precondition: at 1e-6 the needle pair folds the outline"
    assert st_new == builder._REGION_OK and f_new is not None, st_new
    from build123d import Face
    assert abs(Face(f_new).area - 100) < 1e-6
    print(f"{PASS} a needle-folded outline: '{st_old}' at 1e-6, a valid 100 mm2 face at "
          f"{builder._OUTLINE_DEDUP_MM}")


def test_the_import_reply_counts_the_profiles():
    """The reply's importCheck carries `profiles` (and `profileArcs`) so the
    app can say "I rebuilt {n} through-cuts as exact outlines"; an import the
    pass did nothing for carries neither."""
    src = _plate([_stadium_pts(x) for x in (-8, 0, 8)])
    d = tempfile.mkdtemp()
    _m, p = _mesh_of(src, d)
    with _Patched(_fit_surfaces=lambda shape, debug=False, report=None, **_kw: shape):
        r = import_geometry(p, "stl")
    ic = r.get("importCheck") or {}
    assert ic.get("profiles") == 3 and ic.get("profileArcs") == 6, ic
    assert ic.get("step") == "fit", ic.get("step")
    plain = import_geometry(p, "stl")          # the real fitter recognises these slots itself
    assert "profiles" not in (plain.get("importCheck") or {}), plain.get("importCheck")
    print(f"{PASS} the reply counts 3 rebuilt through-cuts (6 arcs); a direct fit counts none")


def test_a_reference_import_does_not_count_profiles():
    """review-1: an import that ends as read-only reference geometry still
    reported the pass's count, so the app toasted "I rebuilt N through-cuts
    as exact outlines." beside "too detailed to edit" (thingi-84914: 4,428
    faces, profiles 2). The slot plate with the fitter stubbed off profiles 3
    cuts into 18 faces; with the editable limit lowered to 10 it lands as a
    reference and must count none. RED before the fix: profiles 3."""
    src = _plate([_stadium_pts(x) for x in (-8, 0, 8)])
    d = tempfile.mkdtemp()
    _m, p = _mesh_of(src, d)
    with _Patched(_fit_surfaces=lambda shape, debug=False, report=None, **_kw: shape,
                  MAX_IMPORT_FACES=10):
        r = import_geometry(p, "stl")
    ic = r.get("importCheck") or {}
    assert (r.get("reference") or {}).get("why") == "tooManyFaces", r.get("reference")
    assert "profiles" not in ic and "profileArcs" not in ic, ic
    print(f"{PASS} a reference import counts no profiles ({r['reference']})")


def test_a_refused_profiled_pick_falls_back_to_the_pick():
    """When the gate refuses the profiled result, R2:fitNoProfile gates the
    pick as it was before the pass, and the refacet is computed ONCE
    (crit-reg 9, 13)."""
    import import_gate

    src = _plate([_stadium_pts(x) for x in (-8, 0, 8)])
    d = tempfile.mkdtemp()
    _m, p = _mesh_of(src, d)
    calls = []
    real_rc, real_gate = builder._refacet_clean, import_gate.check_result

    def counting(*a, **k):
        calls.append(1)
        return real_rc(*a, **k)

    def gate(shape, mesh, profile, fit_attempt=False, **kw):
        v = real_gate(shape, mesh, profile, fit_attempt=fit_attempt, **kw)
        if any(f.geom_type.name == "CYLINDER" for f in shape.faces()):
            v = dict(v, **{"pass": False, "item": "G5", "code": "checkFacetOff"})
        return v

    import_gate.check_result = gate
    try:
        with _Patched(_fit_surfaces=lambda shape, debug=False, report=None, **_kw: shape,
                      _refacet_clean=counting):
            r = import_geometry(p, "stl")
    finally:
        import_gate.check_result = real_gate
    ic = r.get("importCheck") or {}
    steps = [(a["step"], a["pass"]) for a in ic.get("attempts", [])]
    assert steps[:2] == [("fit", False), ("fitNoProfile", True)], steps
    assert ic.get("step") == "fitNoProfile" and "profiles" not in ic, ic
    assert len(calls) == 1, f"the refacet ran {len(calls)} times"
    assert r["faces"] == 6 + 3 * 26, r["faces"]
    print(f"{PASS} a refused profiled pick falls back to the unprofiled pick ({steps}); the refacet ran once")


# --------------------------------------------------------------------------- S3

def _bored_plate_unified(d):
    """A 40 x 30 x 5 plate with four 3 mm bores, as the import's `unified`
    body: 6 design planes plus the bores' facet strips."""
    from build123d import Box, Cylinder, Mesher, Pos, export_stl

    src = Box(40, 30, 5)
    for x, y in ((-12, -8), (12, -8), (-12, 8), (12, 8)):
        src = src - Pos(x, y, 0) * Cylinder(3, 10)
    p = os.path.join(d, "bores.stl")
    export_stl(src, p, tolerance=0.01, angular_tolerance=math.radians(15))
    return builder._unify_if_valid(Mesher().read(p)[0])


def test_a_fit_that_cannot_be_good_bails_before_building():
    """S3: after the region grow, the faces no region can claim are a floor
    under the fitted face count. Over `need_under`, the fit is not built: no
    claim loop, no sew (`_drop_point_loops`, which runs right after the sew,
    is never called), skipped "wouldExceed", and the cylinders-only re-fit is
    not run either. The plate leaves its 6 design planes unclaimed: at
    need_under 5 it bails, at 6 it is built exactly as with no bound. RED
    before S3: `_fit_surfaces` has no such bound and always builds."""
    d = tempfile.mkdtemp()
    uni = _bored_plate_unified(d)
    real_drop, real_one = builder._drop_point_loops, builder._fit_one_body
    calls = {"drop": 0, "one": 0}

    def drop(*a, **k):
        calls["drop"] += 1
        return real_drop(*a, **k)

    def one(*a, **k):
        calls["one"] += 1
        return real_one(*a, **k)

    rep = {}
    with _Patched(_drop_point_loops=drop, _fit_one_body=one):
        out = builder._fit_surfaces(uni, report=rep, need_under=5)
    assert out is uni and rep.get("skipped") == "wouldExceed", rep
    assert calls == {"drop": 0, "one": 1}, calls
    full = builder._fit_surfaces(uni)
    edge = builder._fit_surfaces(uni, need_under=6)
    assert full is not uni and _census(full).get("CYLINDER") == 4, _census(full)
    assert len(edge.faces()) == len(full.faces()) and _census(edge) == _census(full)
    print(f"{PASS} a fit that cannot land under its bound is not built ({len(uni.faces())} faces, "
          f"6 unclaimable; built at 6: {len(full.faces())} faces)")


def test_only_a_big_import_body_gets_the_bound():
    """S3: the chooser bounds the direct fit only under the import's deadline
    and only for a body over 2 x MAX_IMPORT_FACES (here MAX is lowered to
    10 so the plate counts as big); Clean Up (no deadline) and smaller bodies
    keep the full fit."""
    d = tempfile.mkdtemp()
    uni = _bored_plate_unified(d)
    seen = []
    real = builder._fit_surfaces

    def spy(shape, **kw):
        seen.append(kw.get("need_under"))
        return real(shape, **kw)

    far = builder._recog_clock() + 3600
    with _Patched(_fit_surfaces=spy, MAX_IMPORT_FACES=10):
        builder._fit_or_refacet_one(uni, None, {}, plane_fit="lsq", deadline=far)
        builder._fit_or_refacet_one(uni, None, {}, plane_fit="lsq")
    with _Patched(_fit_surfaces=spy):
        builder._fit_or_refacet_one(uni, None, {}, plane_fit="lsq", deadline=far)
    assert seen == [10, None, None], seen
    print(f"{PASS} only an import body over 2 x MAX_IMPORT_FACES gets need_under ({seen})")


def test_recognition_stops_at_its_deadline():
    """S3, as it stands since the deadline was dropped (Thomas, 2026-11-23):
    the old budget share no longer skips anything, so a loaded machine gets
    the same body; only the hang guard (RECOG_HARD_CAP_X) does. A stage past
    it is skipped and recorded, and the result is what the path without that
    stage gives. The slot plate with the fitter stubbed off is profiled (3
    slots); with the share at 0 it still is; with the hard cap at 0 the cap is
    already past, the profile pass is skipped (`recogSkipped` ["profiles"]),
    and the import equals one with the pass stubbed out."""
    src = _plate([_stadium_pts(x) for x in (-8, 0, 8)])
    d = tempfile.mkdtemp()
    _m, p = _mesh_of(src, d)
    stub = dict(_fit_surfaces=lambda shape, debug=False, report=None, **_kw: shape)
    with _Patched(**stub):
        r_ok = import_geometry(p, "stl")
    with _Patched(RECOG_BUDGET_SHARE=0.0, **stub):
        r_share0 = import_geometry(p, "stl")
    assert r_share0["geom"] == r_ok["geom"], "the old budget share must no longer change the import"
    with _Patched(RECOG_HARD_CAP_X=0.0, **stub):
        r_late = import_geometry(p, "stl")
    with _Patched(_fit_profiles=lambda shape, *a, **k: shape, **stub):
        r_none = import_geometry(p, "stl")
    ic_ok, ic_late = r_ok.get("importCheck") or {}, r_late.get("importCheck") or {}
    assert ic_ok.get("profiles") == 3 and "recogSkipped" not in ic_ok, ic_ok
    # recog3: the leftover-arcs stage (S3-A0's hook) is past the cap as well and says so
    assert [s for s in ic_late.get("recogSkipped") or [] if s != "leftover"] == ["profiles"], ic_late
    assert "profiles" not in ic_late, ic_late
    assert r_late["faces"] == r_none["faces"] == 6 + 3 * 26, (r_late["faces"], r_none["faces"])
    assert r_late["geom"] == r_none["geom"], "the skipped path must equal the path without the stage"
    print(f"{PASS} past its deadline the profile pass is skipped and recorded: {r_late['faces']} faces, "
          f"as without the pass ({r_ok['faces']} with it)")


def test_a_later_body_keeps_its_time():
    """S3 with S4's compose: on a file of several bodies an optional stage
    (the compose fit) on one body must leave time for the direct fit and
    refacet every LATER body still needs (thingi-74543: nine bodies, the
    composes of the first five cost 16 s and the import ran out of budget).
    Two bored plates, every direct fit refused (stubbed) and the refacet a
    copy, so each body would compose; the cost per face is set so that one
    body's compose fits the deadline and one plus the other's reserve does
    not. The first body skips its compose (`recogSkipped` ["compose"]), the
    last composes. RED before the reserve: both composed.

    Second leg (slice-2 review): a later body that `max_faces` leaves alone
    costs no recognition time, so it reserves none. The two-size-bores plate
    (118 faces) before the bored plate (198) with max_faces 118: the first
    body composes (7 bores) and the second is never fitted. RED when the
    reserve counted the over-cap body: the first body skipped its compose."""
    from build123d import Compound, Pos, Solid
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy

    d = tempfile.mkdtemp()
    a = _bored_plate_unified(d)
    b = Pos(100, 0, 0) * _bored_plate_unified(d)
    two = Compound([a, b])
    n = len(a.faces())
    rep = {}
    real = builder._fit_surfaces

    def fit(shape, **kw):
        return shape if kw.get("report") is rep else real(shape, **kw)   # direct fits refused

    def copy(shape, **_kw):
        return Solid(BRepBuilderAPI_Copy(shape.wrapped).Shape())

    budget = 1000.0
    rate = budget / (1.5 * n)
    with _Patched(_fit_surfaces=fit, _refacet_clean=copy, RECOG_COST_S_PER_FACE=rate,
                  RECOG_COMPOSE_S_PER_FACE=rate):
        out = builder._fit_or_refacet(two, tol=None, plane_fit="lsq", report=rep,
                                      deadline=builder._recog_clock() + budget)
    per = sorted((_census(s).get("CYLINDER", 0) for s in out.solids()))
    assert rep.get("recogSkipped") == ["compose"], rep
    assert per == [0, 4], per

    from build123d import Mesher
    small = builder._unify_if_valid(Mesher().read(_two_size_bores(d))[0])
    na = len(small.faces())
    pair = Compound([small, Pos(150, 0, 0) * _bored_plate_unified(d)])
    rep2, seen = {}, []

    def fit2(shape, **kw):
        seen.append(len(shape.faces()))
        return shape if kw.get("report") is rep2 else real(shape, **kw)

    rate = budget / (2.0 * na)   # the first body's compose alone is half the budget
    with _Patched(_fit_surfaces=fit2, _refacet_clean=copy, RECOG_COST_S_PER_FACE=rate,
                  RECOG_COMPOSE_S_PER_FACE=rate):
        out2 = builder._fit_or_refacet(pair, tol=None, plane_fit="lsq", report=rep2, max_faces=na,
                                       deadline=builder._recog_clock() + budget)
    cyl = [_census(s).get("CYLINDER", 0) for s in out2.solids()]
    assert "recogSkipped" not in rep2, rep2
    assert seen == [na, na] and sorted(cyl) == [0, 7], (seen, cyl)
    print(f"{PASS} a later body keeps its time: the first body skips its compose, the last composes ({per}); "
          f"an over-cap later body reserves nothing ({cyl})")


S3_TESTS = [
    test_a_fit_that_cannot_be_good_bails_before_building,
    test_only_a_big_import_body_gets_the_bound,
    test_recognition_stops_at_its_deadline,
    test_a_later_body_keeps_its_time,
]


# --------------------------------------------------------------------------- S4

def _loose_fillet_box(d, R=40.0, ang=20.0, box=(120, 90, 50)):
    """A box with one coarse R `R` fillet along a top edge (its end rims stay
    chords, so its built face carries an edge tolerance about its sagitta)
    plus four exact 3 mm bores, as the import's `unified` body."""
    from build123d import Axis, Box, Cylinder, Mesher, Pos, export_stl, fillet as b_fillet

    src = Box(*box)
    e = src.edges().group_by(Axis.Z)[-1].sort_by(Axis.Y)[0]
    src = b_fillet(e, radius=R)
    for x in (-35, -12, 12, 35):
        src = src - Pos(x, box[1] / 3, 0) * Cylinder(3, box[2] + 10)
    p = os.path.join(d, f"fillet{R:g}.stl")
    export_stl(src, p, tolerance=10.0, angular_tolerance=math.radians(ang))
    return builder._unify_if_valid(Mesher().read(p)[0])


def test_one_fabricated_region_does_not_cost_the_whole_fit():
    """P3: a region whose edge tolerance is past _FIT_EDGE_TOL_CAP passed the
    per-region gate (it is under 3 x its sagitta) and then failed the BODY's
    edge_tol check, so the whole fit was thrown away. Here a coarse R 40
    fillet at 20 degree facets builds at 0.152 mm and took the four exact
    bores down with it (`fitSkipped: checks`, every face flat). In the
    compose fit (`recog="compose"`) that region is dropped alone: the bores
    are fitted, the fillet stays faceted. Clean Up and the direct fit are
    unchanged (on the direct fit P3 rescued fits the body check rightly
    refused, mixed-0001). RED without the cap: checks, 0 cylinders. (With
    P6, S5, switched on, the direct fit rebuilds the fillet's end rims as
    arcs and the whole fit passes: the R 40 fillet and the 4 bores. With
    FIT_CYL_RIM_ARCS off, the default since check 3, it is refused as before.)

    And the pin that the direct fit keeps what the per-part cap would drop:
    an R 20 fillet at 15 degrees builds at 0.043 mm, over 10 b_v, which the
    body check and the gate accept; the direct fit keeps it (11 faces)."""
    d = tempfile.mkdtemp()
    uni = _loose_fillet_box(d)
    rep = {}
    out = builder._fit_surfaces(uni, report=rep, recog="compose")
    assert out is not uni and not rep.get("skipped"), rep
    assert len(_radii(out)) == 4 and all(abs(r - 3) < 1e-3 for r in _radii(out)), _radii(out)
    for kw, extra in (({}, {}), ({"recog": True}, {"FIT_CYL_RIM_ARCS": False})):
        old_rep = {}
        with _Patched(**extra):
            assert builder._fit_surfaces(uni, report=old_rep, **kw) is uni and old_rep.get("skipped") == "checks", old_rep
    # With P6 (S5) the direct fit keeps the fillet: its end rims become true
    # arcs, so the R 40 face no longer carries a chord-sized edge tolerance.
    with _Patched(FIT_CYL_RIM_ARCS=True):
        whole = builder._fit_surfaces(uni, recog=True)
    assert sorted(round(r, 3) for r in _radii(whole)) == [3.0] * 4 + [40.0], _radii(whole)
    fine = _loose_fillet_box(d, R=20.0, ang=15.0, box=(90, 60, 30))
    kept = builder._fit_surfaces(fine, recog=True)
    assert len(kept.faces()) == 11 and any(abs(r - 20) < 1e-3 for r in _radii(kept)), (len(kept.faces()), _radii(kept))
    print(f"{PASS} one loose region costs only itself in the compose fit: {len(uni.faces())} -> "
          f"{len(out.faces())} faces, 4 bores (Clean Up and the direct fit: checks); the direct fit keeps an "
          f"R 20 fillet at 0.043 mm")


def _two_size_bores(d):
    """A plate with one R 3 bore and six R 1 bores (16 facets each): 118
    unified faces. Returns the STL path."""
    from build123d import Box, Cylinder, Pos, export_stl

    src = Box(80, 60, 5) - Pos(-25, 0, 0) * Cylinder(3, 10)
    for x in (0, 12, 24):
        for y in (-12, 12):
            src = src - Pos(x, y, 0) * Cylinder(1, 10)
    p = os.path.join(d, "bores.stl")
    export_stl(src, p, tolerance=0.01, angular_tolerance=math.radians(60))
    return p


class _PoorDirectFit:
    """`_fit_surfaces` whose FIRST call (the direct fit of the import's
    unified body) only recognises cylinders of radius `min_radius` or more, a
    real partial fit of the same geometry (`refuse`: recognises nothing);
    every later call is the real fit. And a `_refacet_clean` that returns a
    copy of its input (a refacet that changed nothing, but a new object, so
    the chooser composes it)."""

    def __init__(self, min_radius=0.0, refuse=False):
        self.min_radius, self.refuse = min_radius, refuse
        self.calls, self.refacets = [], 0
        self.real_fit, self.real_rc = builder._fit_surfaces, builder._refacet_clean

    def fit(self, shape, **kw):
        self.calls.append(kw.get("need_under"))
        if len(self.calls) > 1:
            return self.real_fit(shape, **kw)
        if self.refuse:
            return shape
        real_cyl = builder._fit_cylinder

        def big_only(*a, **k):
            got = real_cyl(*a, **k)
            return got if got is not None and got[2] >= self.min_radius else None

        builder._fit_cylinder = big_only
        try:
            return self.real_fit(shape, **kw)
        finally:
            builder._fit_cylinder = real_cyl

    def refacet(self, shape, **_kw):
        from build123d import Solid
        from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy

        self.refacets += 1
        return Solid(BRepBuilderAPI_Copy(shape.wrapped).Shape())

    def patched(self, **extra):
        return _Patched(_fit_surfaces=self.fit, _refacet_clean=self.refacet, **extra)


def test_a_refacet_is_fitted_when_the_direct_fit_is_refused():
    """P2: on the branch that refacets, the import also fits the REFACET
    and ships it when it has no more faces (a tie goes to the curved one),
    but only where the direct fit recognised nothing (refused, or bailed by
    S3). Leg 1: the direct fit refused: the composed fit ships, all 7 bores
    exact. Leg 2: a poor direct fit (only the R 3 bore) is NOT composed:
    beside a direct fit the composed body was measured to cut worse
    (thingi-153948, realbrep-0001). (A poor fit that cannot get under the
    limit bails in S3 and so composes, like leg 1.) Leg 3: a refacet over
    twice the limit is not composed (it cannot become editable; freeform-0001
    paid 26 s for that). RED before S4: no compose in leg 1."""
    import import_gate

    d = tempfile.mkdtemp()
    p = _two_size_bores(d)
    mesh = import_gate.load_mesh(p)
    from build123d import Mesher
    uni = builder._unify_if_valid(Mesher().read(p)[0])
    far = builder._recog_clock() + 3600
    out = {}
    pf = _PoorDirectFit(refuse=True)
    with pf.patched():
        out = builder._fit_or_refacet_one(uni, None, {}, plane_fit="lsq", deadline=far,
                                          profiles={"V": mesh.V, "F": mesh.F, "tree": None})
    assert pf.refacets == 1 and len(pf.calls) == 2, (pf.refacets, pf.calls)
    assert _census(out).get("CYLINDER") == 7 and len(out.faces()) == 13, _census(out)
    pf = _PoorDirectFit(min_radius=2.0)
    with pf.patched():
        kept = builder._fit_or_refacet_one(uni, None, {}, plane_fit="lsq", deadline=far)
    assert len(pf.calls) == 1 and _census(kept).get("CYLINDER") == 1, (pf.calls, _census(kept))
    pf = _PoorDirectFit(refuse=True)   # the refacet (118) over 2 x a limit of 10: no compose
    with pf.patched(MAX_IMPORT_FACES=10):
        flat = builder._fit_or_refacet_one(uni, None, {}, plane_fit="lsq", deadline=far)
    assert len(pf.calls) == 1 and not _census(flat).get("CYLINDER"), (pf.calls, _census(flat))
    print(f"{PASS} a refacet is fitted when the direct fit is refused: {len(uni.faces())} -> 13 faces, 7 bores; "
          f"a poor direct fit is not composed ({len(kept.faces())} faces)")


def test_a_good_direct_fit_is_not_composed():
    """PIN (green before S4 too): a direct fit that halves the body and is
    under the limit ships at once: no refacet, no second fit."""
    d = tempfile.mkdtemp()
    uni = _bored_plate_unified(d)
    pf = _PoorDirectFit()
    far = builder._recog_clock() + 3600
    with pf.patched():
        out = builder._fit_or_refacet_one(uni, None, {}, plane_fit="lsq", deadline=far)
    assert pf.refacets == 0 and len(pf.calls) == 1 and len(out.faces()) == 10, (pf.refacets, pf.calls)
    print(f"{PASS} a good direct fit is not composed: {len(uni.faces())} -> 10 faces, 0 refacets, 1 fit")


def test_a_refused_composed_fit_falls_back_to_the_plain_refacet():
    """Stubbed (crit-reg 8): the gate refuses the composed pick, and R2:plain
    is next, reusing the refacet (computed once). The design's A-G2 (gate the
    direct fit first when it is editable) is not built: the chooser composes
    only when the direct fit recognised nothing, so there is never one to
    fall back to. Legs: a G5 refusal (checkSurfaceOff), and a G10 one
    (checkVolume, slice-2 review): the composed pick replaced what used to be
    the gated refacet itself, so ANY refusal of it goes on to R2:plain. RED
    for G10 before: [fit F, unified T], the refacet never tried."""
    import import_gate

    d = tempfile.mkdtemp()
    p = _two_size_bores(d)
    real_gate = import_gate.check_result

    refusal = {}

    def gate(shape, mesh, profile, fit_attempt=False, **kw):
        v = real_gate(shape, mesh, profile, fit_attempt=fit_attempt, **kw)
        if sum(1 for f in shape.faces() if f.geom_type.name == "CYLINDER") == 7:
            v = dict(v, **{"pass": False, **refusal})
        return v

    steps = {}
    import_gate.check_result = gate
    try:
        for label, item, code in (("G5", "G5", "checkSurfaceOff"), ("G10", "G10", "checkVolume")):
            refusal.clear()
            refusal.update(item=item, code=code)
            pf = _PoorDirectFit(refuse=True)
            with pf.patched():
                r = import_geometry(p, "stl")
            ic = r.get("importCheck") or {}
            steps[label] = [(a["step"], a["pass"]) for a in ic.get("attempts", [])]
            assert pf.refacets == 1, (label, pf.refacets)
    finally:
        import_gate.check_result = real_gate
    for label in ("G5", "G10"):
        assert steps[label][:2] == [("fit", False), ("plain", True)], steps
    print(f"{PASS} a refused composed fit falls to R2:plain with the refacet reused ({steps})")


def _torus_pairs(shape):
    """Pairs of edge-sharing cylinder faces with radii within 2% and axes 1
    to 35 degrees apart: the torus signature, counted on the result."""
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE
    from OCP.TopExp import TopExp
    from OCP.TopTools import TopTools_IndexedDataMapOfShapeListOfShape, TopTools_IndexedMapOfShape

    fm = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape.wrapped, TopAbs_FACE, fm)
    em = TopTools_IndexedDataMapOfShapeListOfShape()
    TopExp.MapShapesAndAncestors_s(shape.wrapped, TopAbs_EDGE, TopAbs_FACE, em)
    cyl = {}
    from OCP.GeomAbs import GeomAbs_SurfaceType
    from OCP.TopoDS import TopoDS

    for i in range(1, fm.Extent() + 1):
        a = BRepAdaptor_Surface(TopoDS.Face_s(fm.FindKey(i)))
        if a.GetType() == GeomAbs_SurfaceType.GeomAbs_Cylinder:
            c = a.Cylinder()
            dd = c.Axis().Direction()
            cyl[i] = (c.Radius(), (dd.X(), dd.Y(), dd.Z()))
    pairs = set()
    for k in range(1, em.Extent() + 1):
        L = sorted({fm.FindIndex(x) for x in em.FindFromIndex(k)})
        if len(L) == 2 and L[0] in cyl and L[1] in cyl:
            (r1, a1), (r2, a2) = cyl[L[0]], cyl[L[1]]
            ang = math.degrees(math.acos(min(1.0, abs(sum(x * y for x, y in zip(a1, a2))))))
            if abs(r1 - r2) <= 0.02 * max(r1, r2) and 1.0 <= ang <= 35.0:
                pairs.add(tuple(L))
    return len(pairs)


def test_a_torus_band_does_not_come_back_as_cylinders():
    """The torus-signature screen: a box with R 6 vertical corners and an
    R 3 top fillet round them, at 15 degree facets. The fillet's torus
    corners were grown as slices of tilted cylinders that meet each other at
    equal radius a few degrees apart. In the compose fit (`recog="compose"`)
    no such pair is left; Clean Up and the direct fit are unchanged (on the
    direct fit the screen raised already-fitted corpus cases by 25 to 125%
    in faces, so it is not applied there). RED with the screen off
    (FIT_TORUS_SIGNATURE out of range): pairs remain."""
    from build123d import Axis, Box, Mesher, export_stl, fillet as b_fillet

    d = tempfile.mkdtemp()
    src = b_fillet(Box(60, 40, 20).edges().filter_by(Axis.Z), radius=6)
    src = b_fillet(src.edges().group_by(Axis.Z)[-1], radius=3)
    p = os.path.join(d, "torus.stl")
    export_stl(src, p, tolerance=0.01, angular_tolerance=math.radians(15))
    uni = builder._unify_if_valid(Mesher().read(p)[0])
    with _Patched(FIT_TORUS_SIGNATURE=(0.02, 200.0, 200.0)):
        before = _torus_pairs(builder._fit_surfaces(uni, recog="compose"))
    old = _torus_pairs(builder._fit_surfaces(uni))
    direct = _torus_pairs(builder._fit_surfaces(uni, recog=True))
    now = builder._fit_surfaces(uni, recog="compose")
    assert before > 0 and old > 0 and direct == old, (before, old, direct)
    assert _torus_pairs(now) == 0, _torus_pairs(now)
    print(f"{PASS} a torus band does not come back as cylinder pairs: {before} pairs without the screen, 0 with "
          f"({len(now.faces())} faces, {_census(now)})")


def test_a_mitre_of_two_equal_tubes_keeps_both_cylinders():
    """The screen's must-not-fire legs, on `_torus_signature` itself: two
    accepted cylinder regions that share a facet edge are dropped only with
    radii within 2% AND axes 1 to 35 degrees apart. Two equal R 5 tubes in a
    mitre (90 degrees) are kept, so are two pieces of one cylinder (0.5
    degrees) and two touching cylinders of R 5 and R 5.5 at 20 degrees; R 5
    and R 5.05 at 20 degrees are a torus's slices and both go."""
    import numpy as np

    def rec(faces, ax_deg, r):
        a = math.radians(ax_deg)
        return ("cylinder", frozenset(faces), None, [], [], 1.0, 0.01, 0.1, 0.0,
                (np.array([math.cos(a), math.sin(a), 0.0]), r))

    nbrs = {1: [2], 2: [1, 3], 3: [2, 4], 4: [3]}   # facets 1-2 in one region, 3-4 in the other
    tick = lambda *_a: None
    case = lambda ang, r2: builder._torus_signature([rec({1, 2}, 0.0, 5.0), rec({3, 4}, ang, r2)],
                                                    lambda k: nbrs[k], tick)
    assert case(90.0, 5.0) == set(), "a mitre of two equal tubes"
    assert case(0.5, 5.0) == set(), "two pieces of one cylinder"
    assert case(20.0, 5.5) == set(), "two different radii"
    assert case(20.0, 5.05) == {0, 1}, "a torus's slices"
    far = builder._torus_signature([rec({1}, 0.0, 5.0), rec({4}, 20.0, 5.0)], lambda k: nbrs[k], tick)
    assert far == set(), "not touching"
    print(f"{PASS} the torus screen keeps a mitre, one cylinder's pieces, unequal radii and apart regions")


def _tilted_cylinders(shape, deg=7.5):
    """(radius, degrees off the nearest world axis) of every cylinder face
    whose axis is more than `deg` off X, Y and Z."""
    from OCP.BRepAdaptor import BRepAdaptor_Surface

    out = []
    for f in shape.faces():
        if f.geom_type.name == "CYLINDER":
            c = BRepAdaptor_Surface(f.wrapped).Cylinder()
            d = c.Axis().Direction()
            t = min(math.degrees(math.acos(min(1.0, abs(x)))) for x in (d.X(), d.Y(), d.Z()))
            if t > deg:
                out.append((round(c.Radius(), 3), round(t, 1)))
    return out


def test_a_cone_band_does_not_come_back_as_cylinders():
    """The ruling test (build 3, crit-geom F3.2b): on a cylinder every fold
    between its facets, and every side of a region, is a ruling parallel to
    the axis; a cone's rulings converge. A 60 x 40 x 6 plate with R 10
    corners and a 1.5 mm chamfer round the top, at 10 degree facets: the
    chamfer's corner bands are 45 degree cones, and the compose fit grew
    tilted cylinders on them (the phone case's lip: 36 such faces,
    mixed-0001: 39). With the test none is left and the R 10 corners are
    still cylinders. The direct fit and Clean Up are unchanged. RED with the
    test off (FIT_RULING_DEG 1e9, FIT_RULING_MIN_FOLDS 0): tilted cylinders."""
    from build123d import Axis, Box, Mesher, chamfer, export_stl, fillet as b_fillet

    d = tempfile.mkdtemp()
    src = b_fillet(Box(60, 40, 6).edges().filter_by(Axis.Z), radius=10)
    src = chamfer(src.edges().group_by(Axis.Z)[-1], length=1.5)
    p = os.path.join(d, "cone.stl")
    export_stl(src, p, tolerance=0.01, angular_tolerance=math.radians(10))
    uni = builder._unify_if_valid(Mesher().read(p)[0])
    # Recognition round 2: the one-row cone pass (E1, E3) now claims these
    # bands as cones before any cylinder, so the ruling test is isolated with
    # it off (test_import_cones covers it on).
    no_e = dict(FIT_CONE_TWO_ROW=False, FIT_ROW_AXES=False)
    with _Patched(FIT_RULING_DEG=1e9, FIT_RULING_MIN_FOLDS=0, **no_e):
        before = builder._fit_surfaces(uni, recog="compose")
    with _Patched(**no_e):
        now = builder._fit_surfaces(uni, recog="compose")
        direct = builder._fit_surfaces(uni, recog=True)
    assert _tilted_cylinders(before), _census(before)
    assert not _tilted_cylinders(now), _tilted_cylinders(now)
    assert any(abs(r - 10.0) < 1e-2 for r in _radii(now)), _radii(now)
    clean = builder._fit_surfaces(uni)
    assert _census(direct) == _census(clean) and len(direct.faces()) == len(clean.faces())
    with_e = builder._fit_surfaces(uni, recog=True)
    assert not _tilted_cylinders(with_e) and _census(with_e).get("CONE"), _census(with_e)
    print(f"{PASS} a cone band does not come back as cylinders: {len(_tilted_cylinders(before))} tilted "
          f"without the ruling test, 0 with ({_census(now)}); the direct fit is unchanged")


def test_a_compose_that_leaves_no_time_for_the_profile_pass_is_skipped():
    """Slice-2 review: the compose must leave time for the profile pass after
    it. When the deadline covers the compose alone but not the compose plus
    the pass, the compose is skipped (`recogSkipped` ["compose"]) and the
    refacet is profiled: three exact slots. With time for both, the compose
    runs (its slots are already exact, so the pass has nothing to do). RED
    before: the compose ran, nothing reserved for the pass."""
    import import_gate

    src = _plate([_stadium_pts(x, step=11.25) for x in (-8, 0, 8)])
    d = tempfile.mkdtemp()
    mesh, p = _mesh_of(src, d)
    from build123d import Mesher

    uni = builder._unify_if_valid(Mesher().read(p)[0])
    n = len(uni.faces())
    prof = {"V": mesh.V, "F": mesh.F, "tree": None}
    budget = 1000.0
    legs = {}
    for label, comp_rate, prof_rate in (("short", budget / (1.5 * n), budget / (2.0 * n)),
                                         ("ample", budget / (4.0 * n), budget / (4.0 * n))):
        rep = {}
        pf = _PoorDirectFit(refuse=True)
        with pf.patched(RECOG_COMPOSE_S_PER_FACE=comp_rate, RECOG_COST_S_PER_FACE=prof_rate):
            out = builder._fit_or_refacet_one(uni, None, rep, plane_fit="lsq", profiles=prof,
                                              deadline=builder._recog_clock() + budget)
        legs[label] = (rep.get("recogSkipped"), rep.get("profiles"), len(pf.calls))
        assert len(out.faces()) == 6 + 3 * 4 and _census(out).get("CYLINDER") == 6, (label, _census(out), rep)
    assert legs["short"] == (["compose"], 3, 1), legs
    assert legs["ample"] == (None, None, 2), legs
    print(f"{PASS} a compose with no time left for the profile pass is skipped and the refacet is profiled ({legs})")


def test_an_overlapped_cylinder_keeps_its_free_part():
    """P4 (S6, the compose fit only), `_overlap_rest`: a grown cylinder that overlaps a claimed one
    keeps its largest connected free part, when that is at least
    FIT_MIN_REGION_FACES facets and at least half of it (crit-geom F3.2c).
    Facets 1..8 in a chain; the remainder rule is checked on the picker the
    fitter uses."""
    chain = {k: [j for j in (k - 1, k + 1) if 1 <= j <= 8] for k in range(1, 9)}

    def largest(faces):
        left, best = set(faces), None
        for start in sorted(faces):
            if start not in left:
                continue
            piece, stack = {start}, [start]
            left.discard(start)
            while stack:
                for j in chain[stack.pop()]:
                    if j in left:
                        left.discard(j)
                        piece.add(j)
                        stack.append(j)
            if best is None or len(piece) > len(best):
                best = piece
        return best

    region = frozenset(range(1, 9))
    assert builder._overlap_rest(region, {1, 2}, largest) == frozenset(range(3, 9))
    assert builder._overlap_rest(region, {4}, largest) == frozenset(range(5, 9))   # 4 of 8: half is enough
    print(f"{PASS} an overlapped cylinder keeps its free part (6 of 8; 4 of 8 past a claim in the middle)")


def test_a_small_remainder_is_not_kept():
    """P4's guard (crit-geom F3.2c): a remainder under half the region, or
    under FIT_MIN_REGION_FACES facets, is not kept (the region stays
    faceted, as before P4)."""
    chain = {k: [j for j in (k - 1, k + 1) if 1 <= j <= 8] for k in range(1, 9)}

    def largest(faces):
        best = None
        for start in sorted(faces):
            piece, stack = {start}, [start]
            while stack:
                for j in chain[stack.pop()]:
                    if j in faces and j not in piece:
                        piece.add(j)
                        stack.append(j)
            if best is None or len(piece) > len(best):
                best = piece
        return best

    region = frozenset(range(1, 9))
    assert builder._overlap_rest(region, {1, 2, 3, 4, 5}, largest) is None        # 3 of 8
    assert builder._overlap_rest(region, {3, 6}, largest) is None                 # pieces 2, 2, 2
    assert builder._overlap_rest(frozenset({1, 2, 3, 4}), {1, 2}, largest) is None   # 2 < 3 facets
    print(f"{PASS} a small remainder is not kept (3 of 8, three pieces of 2, 2 facets)")


def _stray_pole_stub(radius, at=None):
    """A `_degenerated_edges` that also reports every cylinder face of
    `radius` (with `at`, only the one whose axis passes through (x, y)): the
    body check's `no_stray_poles` fails on it, as a seam repair on a real fit
    does."""
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_SurfaceType

    real = builder._degenerated_edges

    def stub(face):
        a = BRepAdaptor_Surface(face)
        if a.GetType() == GeomAbs_SurfaceType.GeomAbs_Cylinder and abs(a.Cylinder().Radius() - radius) < 1e-3:
            loc = a.Cylinder().Location()
            if at is None or math.hypot(loc.X() - at[0], loc.Y() - at[1]) < 1e-3:
                return [face]
        return real(face)

    return stub


def _countersunk_plate(d):
    """The two-size plate with its R 3 bore chamfered 1 mm at the top (a
    cone on the bore's axis), at 15 degree facets: the import's `unified`."""
    from build123d import Box, Cylinder, Mesher, Pos, chamfer, export_stl

    src = Box(80, 60, 5) - Pos(-25, 0, 0) * Cylinder(3, 10)
    for x in (0, 12, 24):
        for y in (-12, 12):
            src = src - Pos(x, y, 0) * Cylinder(1, 10)
    rim = [e for e in src.edges() if e.geom_type.name == "CIRCLE" and abs(e.center().Z - 2.5) < 1e-6
           and abs(e.radius - 3) < 1e-6]
    src = chamfer(rim, length=1.0)
    p = os.path.join(d, "csk.stl")
    export_stl(src, p, tolerance=0.01, angular_tolerance=math.radians(15))
    return builder._unify_if_valid(Mesher().read(p)[0])


def test_a_bad_region_is_retried_not_the_body():
    """P5 (S6): the compose fit's body check refused on `no_stray_poles`
    alone (stubbed on ONE of the six R 1 bores) is retried without the
    regions touching the bad face: the cone, the R 3 bore and five R 1 bores
    are kept, that one bore stays faceted. RED without the retry
    (FIT_RETRY_MAX 0): the refusal hands the body to the cylinders-only fit,
    which loses the cone and leaves 159 faces."""
    d = tempfile.mkdtemp()
    uni = _countersunk_plate(d)
    stub = _stray_pole_stub(1.0, at=(24.0, 12.0))
    with _Patched(_degenerated_edges=stub):
        out = builder._fit_surfaces(uni, recog="compose")
    with _Patched(_degenerated_edges=stub, FIT_RETRY_MAX=0):
        old = builder._fit_surfaces(uni, recog="compose")
    radii = sorted(round(r, 3) for r in _radii(out))
    assert _census(out).get("CONE") == 1 and radii == [1.0] * 5 + [3.0], (_census(out), radii)
    assert not _census(old).get("CONE") and len(old.faces()) > len(out.faces()), (_census(old), len(old.faces()))
    print(f"{PASS} a bad region is retried, not the body: {len(uni.faces())} -> {len(out.faces())} faces "
          f"({_census(out)}); without the retry {len(old.faces())} faces, no cone")


def test_the_retry_is_deterministic():
    """P5: two retried compose fits give the same bytes."""
    from OCP.BRepTools import BRepTools

    d = tempfile.mkdtemp()
    uni = _countersunk_plate(d)
    outs = []
    with _Patched(_degenerated_edges=_stray_pole_stub(1.0, at=(24.0, 12.0))):
        for k in range(2):
            out = builder._fit_surfaces(uni, recog="compose")
            pth = os.path.join(d, f"r{k}.brep")
            BRepTools.Write_s(out.wrapped, pth)
            outs.append(open(pth, "rb").read())
    assert outs[0] == outs[1], "two retries differ"
    print(f"{PASS} the retry is deterministic ({len(outs[0])} identical bytes)")


def _slot_plate_unified(d, step=11.25):
    from build123d import Mesher

    src = _plate([_stadium_pts(x, step=step) for x in (-8, 0, 8)])
    _m, p = _mesh_of(src, d)
    return builder._unify_if_valid(Mesher().read(p)[0])


def _cap_edges(shape):
    """Edge count and curve kinds of the plate's top face (z = 0.7)."""
    cap = max((f for f in shape.faces() if f.geom_type.name == "PLANE"), key=lambda f: (f.center().Z, f.area))
    kinds = {}
    for e in cap.edges():
        kinds[e.geom_type.name] = kinds.get(e.geom_type.name, 0) + 1
    return kinds


def test_cylinder_rims_are_arcs_on_the_flat_neighbour():
    """P6 (S5): a fitted cylinder's rim that runs as chords against one flat
    becomes one true arc shared by both. The slot plate's ends are half
    cylinders; on the import's direct fit each slot's hole in the top face
    goes from 2 lines plus 2 x 16 chords to 2 lines plus 2 arcs, and the body
    is valid. Clean Up (no recognition flag) is unchanged, and so is the
    import with FIT_CYL_RIM_ARCS off (Thomas's switch, D4; OFF by default
    since check 3, so this leg switches it on). RED before S5: chords."""
    d = tempfile.mkdtemp()
    uni = _slot_plate_unified(d)
    with _Patched(FIT_CYL_RIM_ARCS=True):
        now = builder._fit_surfaces(uni, recog=True)
    off = builder._fit_surfaces(uni, recog=True)   # the default
    clean = builder._fit_surfaces(uni)
    assert _cap_edges(now) == {"LINE": 4 + 6, "CIRCLE": 6}, _cap_edges(now)
    assert _cap_edges(off) == _cap_edges(clean) and not _cap_edges(off).get("CIRCLE"), _cap_edges(off)
    assert _valid(now) and _census(now) == _census(off), (_census(now), _census(off))
    print(f"{PASS} cylinder rims are arcs on the flat: top face {_cap_edges(off)} -> {_cap_edges(now)}")


def test_cylinder_arcs_end_on_their_vertices():
    """S5'' (recognition round 2, A2-c; FIT_CYL_ARC_THROUGH): with rim arcs
    on, every arc ends ON its two vertices, and a run whose vertices bulge
    off the fitted radius (the phone case's slot ends, R 1.6 -> 1.62 -> 1.6)
    keeps its chords. RED with round 1's S5 (FIT_CYL_ARC_THROUGH False): the
    arc on the fitted circle passes 4.5e-3 mm off the bulging rim's own mesh
    vertices (thingi-89417's Split broke that way). GREEN: every mesh vertex
    within 1e-5 of the body, every circle edge within 1e-7 of its vertices,
    and an exact slot plate still gets its 6 arcs."""
    from build123d import Mesher
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.GeomAbs import GeomAbs_CurveType
    from OCP.gp import gp_Pnt
    from OCP.TopExp import TopExp

    def gaps(shape):
        worst = 0.0
        for e in shape.edges():
            c = BRepAdaptor_Curve(e.wrapped)
            if c.GetType() != GeomAbs_CurveType.GeomAbs_Circle:
                continue
            for v, t in ((TopExp.FirstVertex_s(e.wrapped), c.FirstParameter()),
                         (TopExp.LastVertex_s(e.wrapped), c.LastParameter())):
                worst = max(worst, BRep_Tool.Pnt_s(v).Distance(c.Value(t)))
        return worst

    def d_vert(shape, V):
        # to the body's BOUNDARY (its faces): against a solid, a point inside
        # the material reads 0
        from build123d import Compound

        skin = Compound(shape.faces()).wrapped
        worst = 0.0
        for x, y, z in V:
            dss = BRepExtrema_DistShapeShape(BRepBuilderAPI_MakeVertex(gp_Pnt(x, y, z)).Vertex(), skin)
            worst = max(worst, dss.Value())
        return worst

    d = tempfile.mkdtemp()
    src = _plate([_stadium_pts(x, step=11.25, wobble=0.02, wobble_pow=4) for x in (-8, 0, 8)])
    mesh, p = _mesh_of(src, d, "wob.stl")
    wob = builder._unify_if_valid(Mesher().read(p)[0])
    with _Patched(FIT_CYL_RIM_ARCS=True, FIT_CYL_ARC_THROUGH=False):
        old = builder._fit_surfaces(wob, recog=True)
    with _Patched(FIT_CYL_RIM_ARCS=True):
        new = builder._fit_surfaces(wob, recog=True)
        exact = builder._fit_surfaces(_slot_plate_unified(d), recog=True)
    dv_old, dv_new = d_vert(old, mesh.V), d_vert(new, mesh.V)
    assert _cap_edges(old).get("CIRCLE") and dv_old > 1e-3, (_cap_edges(old), dv_old)   # S5 failure
    assert dv_new <= 1e-5 and gaps(new) <= 1e-7 and _valid(new), (dv_new, gaps(new))
    assert _cap_edges(exact) == {"LINE": 4 + 6, "CIRCLE": 6} and gaps(exact) <= 1e-7, (_cap_edges(exact),
                                                                                     gaps(exact))
    print(f"{PASS} cylinder arcs end on their vertices: wobbled slots, mesh vertices {dv_old:.1e} off the "
          f"body with S5 arcs, {dv_new:.1e} with S5'' ({_cap_edges(new)}); exact slots {_cap_edges(exact)}, "
          f"end gaps {gaps(exact):.1e}")


def test_arcs_never_cost_the_fit():
    """P6's fallback (crit-reg 3): a flat that cannot take its arcs (here
    `_rebuild_planar_face` returns None for any face given an arc) must not
    cost the fit: it is built again with every rim as chords and keeps its
    six half cylinders. RED without the fallback: the flat is left on its
    chords against the arc, the sew has free edges, `checks`, nothing
    fitted."""
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.GeomAbs import GeomAbs_CurveType
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    d = tempfile.mkdtemp()
    uni = _slot_plate_unified(d)
    real = builder._rebuild_planar_face

    def refuse_arcs(face, swaps):
        for _old, new in swaps:
            ex = TopExp_Explorer(new, TopAbs_EDGE)
            while ex.More():
                if BRepAdaptor_Curve(TopoDS.Edge_s(ex.Current())).GetType() == GeomAbs_CurveType.GeomAbs_Circle:
                    return None
                ex.Next()
        return real(face, swaps)

    rep = {}
    with _Patched(_rebuild_planar_face=refuse_arcs, FIT_CYL_RIM_ARCS=True):
        out = builder._fit_surfaces(uni, report=rep, recog=True)
    assert out is not uni and not rep.get("skipped"), rep
    assert _census(out).get("CYLINDER") == 6 and not _cap_edges(out).get("CIRCLE"), (_census(out), _cap_edges(out))
    print(f"{PASS} arcs never cost the fit: a flat that refuses its arcs gives chords, 6 half cylinders kept")


def _partial_circle_edges(shape):
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.GeomAbs import GeomAbs_CurveType
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    n = 0
    ex = TopExp_Explorer(shape, TopAbs_EDGE)
    while ex.More():
        c = BRepAdaptor_Curve(TopoDS.Edge_s(ex.Current()))
        if (c.GetType() == GeomAbs_CurveType.GeomAbs_Circle
                and c.LastParameter() - c.FirstParameter() < 2.0 * math.pi - 1e-9):
            n += 1
        ex.Next()
    return n


def test_arcs_that_break_the_body_are_refit_as_chords():
    """P6 per body (crit-reg 3, `_arcs_may_have_failed`), with the switch
    on: the body check refuses the fit only because of its arcs (here the
    whole-body BRepCheck is stubbed to fail any shape with a partial circle
    edge), so the fit is built once more with every rim as chords and ships:
    six half cylinders, no arc. RED without the per-body fallback
    (`_arcs_may_have_failed` stubbed False): the arcs are refused, the
    cylinders-only fit builds the same arcs and is refused too, `checks`,
    nothing fitted."""
    import OCP.BRepCheck as bc

    real_an = bc.BRepCheck_Analyzer

    class _RefuseArcs:
        def __init__(self, shape, *a):
            self._real = real_an(shape, *a)
            self._shape = shape

        def IsValid(self, *a):
            return self._real.IsValid(*a) and not _partial_circle_edges(self._shape)

        def __getattr__(self, k):
            return getattr(self._real, k)

    d = tempfile.mkdtemp()
    uni = _slot_plate_unified(d)
    got = {}
    for label, extra in (("fallback", {}), ("none", {"_arcs_may_have_failed": lambda *a, **k: False})):
        rep = {}
        bc.BRepCheck_Analyzer = _RefuseArcs
        try:
            with _Patched(FIT_CYL_RIM_ARCS=True, **extra):
                out = builder._fit_surfaces(uni, report=rep, recog=True)
        finally:
            bc.BRepCheck_Analyzer = real_an
        got[label] = (out, rep)
    out, rep = got["fallback"]
    assert out is not uni and not rep.get("skipped"), rep
    assert _census(out).get("CYLINDER") == 6 and not _partial_circle_edges(out.wrapped), _census(out)
    none, nrep = got["none"]
    assert none is uni and nrep.get("skipped") == "checks", nrep
    print(f"{PASS} arcs that break the body are refit as chords: 6 half cylinders, no arc "
          f"(without the per-body fallback: {nrep})")


def _case_largest_flat(shape):
    """The largest planar face of `shape` and a point ON it (the centroid of
    its largest triangle, away from its edges)."""
    from OCP.BRep import BRep_Tool
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.TopLoc import TopLoc_Location

    f = max((f for f in shape.faces() if f.geom_type.name == "PLANE"), key=lambda f: f.area)
    BRepMesh_IncrementalMesh(f.wrapped, 0.5, False, 0.5, True)
    loc = TopLoc_Location()
    tri = BRep_Tool.Triangulation_s(f.wrapped, loc)
    tr = loc.Transformation()
    best = None
    for i in range(1, tri.NbTriangles() + 1):
        p = [tri.Node(k).Transformed(tr) for k in tri.Triangle(i).Get()]
        a = p[1].XYZ().Subtracted(p[0].XYZ()).Crossed(p[2].XYZ().Subtracted(p[0].XYZ())).Modulus() / 2.0
        if best is None or a > best[0]:
            best = (a, [sum(q.Coord(j) for q in p) / 3.0 for j in (1, 2, 3)])
    n = f.normal_at(f.center())
    return f, best[1], (n.X, n.Y, n.Z)


def test_the_case_back_face_presses_valid_as_imported():
    """Check 3 (blocker): with P6 on, Press/Pull +1 on the as-imported phone
    case's largest flat (the back; Thomas's own feature is the same edit)
    returned an INVALID body with no error (one small flat with 3 arcs that
    BRepCheck calls unorientable). With the default (P6 off) it is a valid
    body that grew by the face's area x 1 (2%, the battery's oracle). RED
    with FIT_CYL_RIM_ARCS on. Local only: SINDRI_SPLIT_CASE_FILE."""
    path = os.environ.get("SINDRI_SPLIT_CASE_FILE")
    if not path or not os.path.exists(path):
        print("  SKIP: SINDRI_SPLIT_CASE_FILE is not set")
        return
    imp = import_geometry(path, "stl")
    f1 = {"id": "f1", "type": "import", "format": "stl", "name": "case", "geom": imp["geom"]}
    _, err0, whole = rebuild({"parameters": {}, "features": [f1]})
    assert not err0 and len(whole) == 1, err0
    face, pt, n = _case_largest_flat(whole[0]["shape"])
    pp = {"id": "e1", "type": "press-pull", "face": {"kind": "face", "by": "nearest", "point": pt, "body": "body1"},
          "distance": 1, "operation": "join", "body": "body1"}
    _, err, bodies = rebuild({"parameters": {}, "features": [f1, pp]})
    assert not err and len(bodies) == 1, err
    dv = bodies[0]["shape"].volume - whole[0]["shape"].volume
    assert _valid(bodies[0]["shape"]), "Press/Pull +1 on the back left an invalid body"
    assert abs(dv - face.area) <= 0.02 * face.area, (dv, face.area)
    print(f"{PASS} the case's back face presses valid as imported ({len(whole[0]['shape'].faces())} faces, "
          f"dV {dv:.1f} for area {face.area:.1f})")


def _compound_curve_prism(d, ra=10.0, rb=8.0, ang=10.0):
    """A prism whose wall runs an R `ra` arc straight into a tangent R `rb`
    arc curving the same way, at `ang` degree facets: the R 10 region's grow
    takes the first facets of the R 8 arc too, so the two cylinder regions
    overlap. Returns the import's `unified`."""
    from build123d import BuildLine, CenterArc, Line, Mesher, export_stl, extrude, make_face

    with BuildLine() as ln:
        CenterArc((0, 0), ra, -90, 90)
        CenterArc((ra - rb, 0), rb, 0, 90)
        Line((ra - rb, rb), (-5, rb))
        Line((-5, rb), (-5, -ra))
        Line((-5, -ra), (0, -ra))
    src = extrude(make_face(ln.edges()), 10)
    p = os.path.join(d, "compound.stl")
    export_stl(src, p, tolerance=0.01, angular_tolerance=math.radians(ang))
    return builder._unify_if_valid(Mesher().read(p)[0])


def test_the_compose_fit_keeps_an_overlapped_cylinders_free_part():
    """P4 wired into the compose fit's claim loop (check 3: no test failed
    with it off): the R 10 arc claims first and holds the first facets of
    the tangent R 8 arc, and the R 8 region keeps its free part: 7 faces,
    an R 8 and an R 10 cylinder. RED with `_overlap_rest` stubbed to None
    (the old rule, an overlap drops the later region): 23 faces, the R 8
    arc stays faceted."""
    d = tempfile.mkdtemp()
    uni = _compound_curve_prism(d)
    out = builder._fit_surfaces(uni, report={}, recog="compose")
    with _Patched(_overlap_rest=lambda *a: None):
        old = builder._fit_surfaces(uni, report={}, recog="compose")
    radii = sorted(_radii(out))
    assert len(out.faces()) == 7 and len(radii) == 2, (len(out.faces()), radii)
    assert abs(radii[0] - 8.0) < 1e-2 and abs(radii[1] - 10.0) < 1e-2, radii
    assert len(old.faces()) > len(out.faces()) and len(_radii(old)) == 1, (len(old.faces()), _radii(old))
    assert _valid(out)
    print(f"{PASS} the compose fit keeps an overlapped cylinder's free part: {len(uni.faces())} -> "
          f"{len(out.faces())} faces, R {radii} (without P4: {len(old.faces())} faces, R {_radii(old)})")


def _padded_ring_refacet(d, ang=20.0):
    """thingi-190248's shape: a ring (R 31.71 / R 24.21, 15 high) with flat
    pads cut on both sides at +-X and +-Y, and an R 3.25 radial bore through
    each pad, at `ang` degree facets. The import's refacet of it."""
    import import_gate
    from build123d import Box, Cylinder, Mesher, Pos, Rot, export_stl

    ring = (Cylinder(31.71, 15) & Box(61.38, 61.38, 15)) - (Cylinder(24.21, 15) & Box(46.38, 46.38, 15))
    for a in (0, 90, 180, 270):
        ring = ring - Rot(0, 0, a) * Pos(27, 0, 0) * Rot(0, 90, 0) * Cylinder(3.25, 20)
    p = os.path.join(d, "ring.stl")
    export_stl(ring, p, tolerance=0.01, angular_tolerance=math.radians(ang))
    uni = builder._unify_if_valid(Mesher().read(p)[0])
    bv = import_gate.bv_of(builder._bbox_diagonal(uni))
    return builder._refacet_clean(uni, tol=bv, plane_fit="lsq", outline_dedup=builder._OUTLINE_DEDUP_MM)


def test_a_refused_region_does_not_keep_a_bore_rim_in_chords():
    """thingi-190248 (check 3, a Split pass -> fail from S4): in the compose
    fit, the outer wall's cylinder regions grow over the flat pads and are
    refused (edge tolerance), but they still counted as candidates for the
    pad faces, so `_circle_loop_neighbour` kept every bore rim on a pad as
    chords: each bore came out with 72 line edges at a sagitta-sized edge
    tolerance (0.013 mm here, 0.0156 on the corpus file, where Split X and Z
    were then refused as "damaged"). A region the claim loop has decided no
    longer blocks a rim: every bore is two circles and a seam, all edges at
    1e-5. RED before: 4 bores with 72 LINE edges each, edge tol 1.3e-2."""
    from OCP.BRep import BRep_Tool

    d = tempfile.mkdtemp()
    cl = _padded_ring_refacet(d)
    out = builder._fit_surfaces(cl, report={}, recog="compose")
    from OCP.BRepAdaptor import BRepAdaptor_Surface

    bores = [f for f in out.faces() if f.geom_type.name == "CYLINDER"
             and abs(BRepAdaptor_Surface(f.wrapped).Cylinder().Radius() - 3.25) < 1e-3]   # Face.radius: None when trimmed
    kinds = [sorted({e.geom_type.name for e in f.edges()}) for f in bores]
    assert len(bores) == 4 and all("LINE" not in k and "CIRCLE" in k for k in kinds), kinds
    etol = max(BRep_Tool.Tolerance_s(e.wrapped) for e in out.edges())
    assert etol <= 1e-4 and _valid(out), etol
    print(f"{PASS} a refused region does not keep a bore rim in chords: 4 bores {kinds[0]}, "
          f"edge tol {etol:.1e}")


def test_a_composed_pick_over_the_limit_unprofiled_is_no_fallback():
    """Check 3: a composed pick ships when its PROFILED result is editable,
    and its unprofiled form was always left as the ladder's R2:fitNoProfile.
    Over MAX_IMPORT_FACES (the case: 2,118) that form lands as read-only
    reference geometry and ends the ladder before the profiled refacet is
    tried. Stubbed: a direct fit that recognises nothing, a refacet and a
    compose that each return a copy of the body, a profile pass that hands
    back a 6-face box, the limit one face under the composed pick. Over the
    limit: the box ships, no `noProfile` (RED before: set). Under it: the
    unprofiled pick as before. And R2:plain with `profile_plain` (what the
    ladder now asks after a refused composed pick) profiles the refacet and
    leaves the plain refacet as its fallback."""
    from build123d import Box, Solid
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy

    d = tempfile.mkdtemp()
    uni = _bored_plate_unified(d)
    small = Box(10, 10, 10)

    def copy(shape, **_kw):
        return Solid(BRepBuilderAPI_Copy(shape.wrapped).Shape())

    def fit(shape, **kw):
        return copy(shape) if kw.get("recog") == "compose" else shape

    def fake_profiles(pick, V, F, bv, deadline=None, stats=None, mesh=None):
        stats["profiles"] += 1
        return small

    stubs = {"_fit_surfaces": fit, "_refacet_clean": copy, "_fit_profiles": fake_profiles}
    prof = {"V": [], "F": [], "tree": None}
    far = builder._recog_clock() + 3600
    n = len(uni.faces())
    seen = {}
    for label, cap in (("over", n - 1), ("under", 10 * n)):
        alt = {}
        with _Patched(MAX_IMPORT_FACES=cap, **stubs):
            out = builder._fit_or_refacet_one(uni, None, {}, plane_fit="lsq", alt=alt, profiles=prof,
                                              deadline=far)
        seen[label] = (out is small, alt.get("composed"), alt.get("noProfile") is not None)
    assert seen["over"] == (True, True, False), seen
    assert seen["under"] == (True, True, True), seen
    plain_alt, rep = {}, {}
    with _Patched(**stubs):
        got = builder._fit_or_refacet(uni, tol=None, plane_fit="lsq", report=rep, fit=False, alts=plain_alt,
                                      profiles=_MeshStub(), deadline=far, profile_plain=True)
    assert got is small and plain_alt.get("noProfile") is not None and rep.get("profiles") == 1, (plain_alt, rep)
    print(f"{PASS} a composed pick over the limit unprofiled is no fallback ({seen}); R2:plain profiles the "
          f"refacet first")


class _MeshStub:
    V = [[0.0, 0.0, 0.0]]
    F = [[0, 0, 0]]


S5_TESTS = [
    test_cylinder_rims_are_arcs_on_the_flat_neighbour, test_cylinder_arcs_end_on_their_vertices,
    test_arcs_never_cost_the_fit,
    test_arcs_that_break_the_body_are_refit_as_chords,
    test_the_case_back_face_presses_valid_as_imported,
]


S6_TESTS = [
    test_an_overlapped_cylinder_keeps_its_free_part,
    test_a_small_remainder_is_not_kept,
    test_a_bad_region_is_retried_not_the_body,
    test_the_retry_is_deterministic,
    test_the_compose_fit_keeps_an_overlapped_cylinders_free_part,
]


S4_TESTS = [
    test_one_fabricated_region_does_not_cost_the_whole_fit,
    test_a_refacet_is_fitted_when_the_direct_fit_is_refused,
    test_a_good_direct_fit_is_not_composed,
    test_a_refused_composed_fit_falls_back_to_the_plain_refacet,
    test_a_torus_band_does_not_come_back_as_cylinders,
    test_a_mitre_of_two_equal_tubes_keeps_both_cylinders,
    test_a_cone_band_does_not_come_back_as_cylinders,
    test_a_compose_that_leaves_no_time_for_the_profile_pass_is_skipped,
    test_a_refused_region_does_not_keep_a_bore_rim_in_chords,
    test_a_composed_pick_over_the_limit_unprofiled_is_no_fallback,
]


S1_TESTS = [
    test_a_tessellated_slot_plate_gets_exact_slots,
    test_native_polygon_holes_keep_their_census,
    test_the_pass_does_not_touch_an_exact_body,
    test_a_chamfered_corner_stays_a_chamfer,
    test_what_is_not_a_through_cut_is_declined_and_costs_nothing_else,
    test_one_bad_job_costs_only_its_job,
    test_the_cap_bisection_never_goes_quiet,
    test_two_jobs_that_clash_cost_one_of_them,
    test_a_body_with_a_cavity_is_profiled_per_shell,
    test_profiling_is_deterministic,
    test_a_needle_folded_outline_builds_valid,
    test_the_import_reply_counts_the_profiles,
    test_a_reference_import_does_not_count_profiles,
    test_a_refused_profiled_pick_falls_back_to_the_pick,
]


S2_TESTS = [
    test_a_cap_beside_unfitted_fillet_strips_presses,
    test_a_freed_facet_that_presses_into_nothing_is_refused,
    test_a_wall_beside_a_nearly_tangent_fitted_cylinder_presses,
    test_a_sliver_does_not_free_a_facet,
    test_every_cone_and_sphere_facet_still_refuses,
]


if __name__ == "__main__":
    only = sys.argv[1:]
    for t in S1_TESTS + S2_TESTS + S3_TESTS + S4_TESTS + S5_TESTS + S6_TESTS:
        if not only or any(o in t.__name__ for o in only):
            t()
    print("\nall import profile tests passed")
