"""Selector v2 resolver tests (sidecar/geom_select.py).

Run: uv run python test_selector_v2.py

Builds known build123d solids and checks that the fingerprint `match` form picks ONE
specific entity where the legacy `axis`/`normal` forms would grab the whole parallel
set, that concentric circles are disambiguated by radius/center, that the multi-edge
de-dup keeps concentric edges, and that a poor match still resolves best-effort while
recording a diagnostic.
"""

from build123d import Axis, Box, Compound, Cylinder, Keep, Location, Plane, Rot, Solid, Sphere, offset
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse

from geom_select import (
    resolve_edges,
    resolve_faces,
    edge_fingerprint,
    _edge_curve,
    _edge_mid,
    _edge_dir,
    _edge_radius,
    _edge_center,
    _face_centroid,
    _face_normal,
    _face_surface,
)

PASS = "  ok"


def _approx(a, b, tol=1e-3):
    return abs(a - b) <= tol


def edge_fp(e, part):
    """Author an edge fingerprint via the canonical geom_select helper (records
    radius_rank/radius_group for concentric rims)."""
    return edge_fingerprint(e, part)


def face_fp(f):
    c, n = _face_centroid(f), _face_normal(f)
    return {"centroid": [c.X, c.Y, c.Z], "normal": [n.X, n.Y, n.Z], "area": f.area}


def top_face(part):
    return max(part.faces(), key=lambda f: _face_centroid(f).Z)


def test_match_picks_one_edge_where_axis_grabs_all():
    box = Box(20, 20, 10)
    # the 4 edges parallel to X: legacy axis selector returns ALL of them.
    x_edges = resolve_edges(box, {"kind": "edge", "by": "axis", "axis": "X"})
    assert len(x_edges) == 4, f"axis X should grab all 4 X-edges, got {len(x_edges)}"

    # pick the top-front X edge (y=+10, z=+5) and match it specifically.
    target = next(
        e for e in box.edges()
        if _edge_curve(e) == "line"
        and abs(_edge_dir(e).X) > 0.99
        and _approx(_edge_mid(e).Y, 10) and _approx(_edge_mid(e).Z, 5)
    )
    got = resolve_edges(box, {"kind": "edge", "by": "match", "fp": edge_fp(target, box)})
    assert len(got) == 1, f"match should pick exactly 1 edge, got {len(got)}"
    m = _edge_mid(got[0])
    assert _approx(m.Y, 10) and _approx(m.Z, 5), f"match picked the wrong X edge: mid={m}"
    print(PASS, "match picks ONE edge (axis would grab 4)")


def test_offace_returns_face_edges():
    box = Box(20, 20, 10)
    tf = top_face(box)
    got = resolve_edges(box, {"kind": "edge", "by": "ofFace", "face": face_fp(tf)})
    assert len(got) == 4, f"ofFace(top) should be 4 edges, got {len(got)}"
    assert all(_approx(_edge_mid(e).Z, 5) for e in got), "ofFace edges must lie on the top face"
    print(PASS, "ofFace returns the 4 edges of the top face")


def test_concentric_disambiguated_and_dedup():
    tube = Cylinder(10, 10) - Cylinder(5, 10)  # a pipe: concentric top circles r=10 and r=5
    top_circles = [
        e for e in tube.edges() if _edge_curve(e) == "circle" and _approx(_edge_mid(e).Z, 5, 0.05)
    ]
    assert len(top_circles) == 2, f"expected 2 concentric top circles, got {len(top_circles)}"
    outer = max(top_circles, key=lambda e: _edge_radius(e))
    inner = min(top_circles, key=lambda e: _edge_radius(e))

    # match must pick the RIGHT circle by radius/center (same midpoint family, same center).
    got_outer = resolve_edges(tube, {"kind": "edge", "by": "match", "fp": edge_fp(outer, tube)})
    got_inner = resolve_edges(tube, {"kind": "edge", "by": "match", "fp": edge_fp(inner, tube)})
    assert _approx(_edge_radius(got_outer[0]), 10, 0.05), "match should pick the r=10 circle"
    assert _approx(_edge_radius(got_inner[0]), 5, 0.05), "match should pick the r=5 circle"

    # a LIST of both selectors must keep BOTH (the old center-only de-dup dropped one).
    both = resolve_edges(
        tube,
        [
            {"kind": "edge", "by": "match", "fp": edge_fp(outer, tube)},
            {"kind": "edge", "by": "match", "fp": edge_fp(inner, tube)},
        ],
    )
    radii = sorted(round(_edge_radius(e), 1) for e in both)
    assert radii == [5.0, 10.0], f"concentric de-dup dropped an edge: radii={radii}"
    print(PASS, "concentric circles disambiguated by radius + kept through de-dup")


def test_face_match_picks_top():
    box = Box(20, 20, 10)
    tf = top_face(box)
    got = resolve_faces(box, {"kind": "face", "by": "match", "fp": face_fp(tf)})
    assert len(got) == 1 and _approx(_face_centroid(got[0]).Z, 5), "face match should pick the top face"
    # legacy normal selector would return ALL +Z faces (here only 1, but via the all-path).
    print(PASS, "face match picks the top face")


def test_tangentchain_on_box_is_single_edge():
    box = Box(20, 20, 10)
    seed = next(e for e in box.edges() if _edge_curve(e) == "line")
    got = resolve_edges(box, {"kind": "edge", "by": "tangentChain", "seed": edge_fp(seed, box)})
    # box edges meet at 90°, so the tangent chain is just the seed.
    assert len(got) == 1, f"box tangentChain should be 1 edge (no tangent neighbors), got {len(got)}"
    print(PASS, "tangentChain on a box edge = the seed alone")


def test_bad_match_is_best_effort_with_diagnostic():
    box = Box(20, 20, 10)
    diag = []
    # a fingerprint far from any real edge: best-effort returns the closest, flags lossy.
    bad = {"mid": [100, 100, 100], "dir": [1, 0, 0], "length": 999, "curve": "line"}
    got = resolve_edges(box, {"kind": "edge", "by": "match", "fp": bad}, diag=diag, feature_id="f9")
    assert len(got) == 1, "best-effort match still returns a candidate"
    assert diag and diag[0]["lossy"] and diag[0]["feature_id"] == "f9", f"expected a lossy diag, got {diag}"
    print(PASS, "poor match resolves best-effort and records a diagnostic")


def test_concentric_survives_scale_mutation():
    # Author on the ORIGINAL outer rim, then uniformly scale the pipe. The absolute radius
    # (and the circumference-point midpoint) go stale and now match the INNER rim, but the
    # radius RANK (outermost) is scale-invariant and must still pick the outer rim.
    pipe = Cylinder(20, 12) - Cylinder(10, 12)
    top = [e for e in pipe.edges() if _edge_curve(e) == "circle" and _approx(_edge_mid(e).Z, 6, 0.05)]
    outer = max(top, key=_edge_radius)
    fp = edge_fp(outer, pipe)
    assert fp.get("radius_group") == 2 and fp.get("radius_rank") == 1, f"outer rim fp={fp}"
    scaled = Cylinder(34, 12) - Cylinder(17, 12)  # radii x1.7; stale abs radius 20 is now nearer inner 17
    got = resolve_edges(scaled, {"kind": "edge", "by": "match", "fp": fp})
    picked_r = _edge_radius(got[0]) if got else None
    assert len(got) == 1 and _approx(picked_r, 34, 0.1), \
        f"scale-mutated match must pick the OUTER rim (r~34), got r={picked_r}"
    print(PASS, "concentric outer rim survives a uniform scale mutation via radius rank")


def test_single_hole_group1_uses_abs_radius():
    # A lone hole rim has radius_group=1, so the concentric branch stays OFF and the legacy
    # absolute-radius path resolves it (correct: box-hole mutations do not scale the radius).
    box = Box(40, 40, 10) - Cylinder(5, 30)
    rim = max((e for e in box.edges() if _edge_curve(e) == "circle"), key=lambda e: _edge_mid(e).Z)
    fp = edge_fp(rim, box)
    assert fp.get("radius_group") == 1, f"single-hole rim must be group 1, got {fp}"
    got = resolve_edges(box, {"kind": "edge", "by": "match", "fp": fp})
    assert len(got) == 1 and _approx(_edge_radius(got[0]), 5, 0.05), "group=1 rim must resolve via abs radius"
    print(PASS, "single-hole rim: group=1, legacy abs-radius path intact")


def _split_pipe(ri, ro, h=5.0):
    """A pipe cut in half through its axis and fused back WITHOUT unifying, so
    both top rims are two half-circle arcs: the concentric group holds four
    edges but two radii (a dished rim's seam leaves the same)."""
    tube = Solid.make_cylinder(ro, h).cut(Solid.make_cylinder(ri, h))
    halves = []
    for keep in (Keep.TOP, Keep.BOTTOM):
        piece = tube.split(Plane.XZ, keep=keep)
        halves.append(piece if isinstance(piece, Solid) else piece.solids()[0])
    op = BRepAlgoAPI_Fuse(halves[0].wrapped, halves[1].wrapped)
    op.Build()
    fused = Compound(op.Shape())
    return fused.solids()[0] if len(fused.solids()) == 1 else fused


def _top_arcs(part, h=5.0):
    return [e for e in part.edges() if _edge_curve(e) == "circle" and _approx(_edge_mid(e).Z, h, 1e-6)]


def test_split_rim_with_a_concentric_sibling():
    # Old documents: a fingerprint saved before `radius_distinct` counted the
    # group per EDGE (outer arc = rank 2 of 4). It must resolve exactly as it
    # always did, so a 1.5x scale still binds the OUTER rim.
    pipe = _split_pipe(5, 10)
    arcs = _top_arcs(pipe)
    assert len(arcs) == 4, f"expected 4 top arcs, got {len(arcs)}"
    outer = next(e for e in arcs if _approx(_edge_radius(e), 10) and _edge_mid(e).Y > 0)
    legacy = dict(edge_fp(outer, pipe))
    legacy.pop("radius_distinct")
    legacy["radius_rank"], legacy["radius_group"] = 2, 4
    scaled = _split_pipe(7.5, 15)
    got = resolve_edges(scaled, {"kind": "edge", "by": "match", "fp": legacy})
    assert len(got) == 1 and _approx(_edge_radius(got[0]), 15, 0.01), \
        f"a saved per-edge fingerprint must still bind the outer rim, got r={_edge_radius(got[0]) if got else None}"

    # New fingerprints: two arcs of one circle share centre, radius and rank;
    # the side of the centre tells them apart, on the part and after a scale.
    for part, k in ((pipe, 1.0), (scaled, 1.5), (_split_pipe(3, 6), 0.6)):
        for arc in arcs:
            fp = edge_fp(arc, pipe)
            assert fp.get("radius_distinct") and fp.get("radius_group") == 2, f"fp={fp}"
            diag = []
            got = resolve_edges(part, {"kind": "edge", "by": "match", "fp": fp}, diag, "f")
            want_r = _edge_radius(arc) * k
            assert len(got) == 1 and _approx(_edge_radius(got[0]), want_r, 0.01), \
                f"x{k}: r={_edge_radius(arc)} bound r={_edge_radius(got[0]) if got else None}"
            assert (_edge_mid(got[0]).Y > 0) == (_edge_mid(arc).Y > 0), \
                f"x{k}: the arc on the other side of the circle was bound"
            assert not diag, f"x{k}: a tie was reported: {diag}"

    # Both halves of one rim as a list stay two edges (the sweep needs both).
    both = [a for a in arcs if _approx(_edge_radius(a), 10)]
    sels = [{"kind": "edge", "by": "match", "fp": edge_fp(a, pipe)} for a in both]
    got = resolve_edges(scaled, sels)
    assert len(got) == 2 and {_edge_mid(e).Y > 0 for e in got} == {True, False}, \
        f"two halves of one rim must stay two edges, got {len(got)}"
    print(PASS, "split rim with a concentric sibling: old fingerprints unchanged, arcs told apart")


def test_split_rims_survive_a_move():
    # Both rims of a pipe split into arcs, then the part moves. Counting radii
    # once puts the two rims one rank step apart, and the centre cost every arc
    # pays after an 8 mm move swamped that step: the neighbouring rim's arc on
    # the same side fell into the tie band and the canonical order bound it in
    # half the cases. Inside a tie the shape (rank, radius, side) decides now.
    pipe = _split_pipe(5, 10)
    arcs = [e for e in pipe.edges() if _edge_curve(e) == "circle"]
    assert len(arcs) == 8, f"expected 8 arcs (2 rims x 2 halves x top/bottom), got {len(arcs)}"
    for dx, dy in ((8, 0), (13, 0), (0, 13), (-13, 0), (20, 0)):
        moved = pipe.moved(Location((dx, dy, 0)))
        wrong = []
        for arc in arcs:
            fp = edge_fp(arc, pipe)
            got = resolve_edges(moved, {"kind": "edge", "by": "match", "fp": fp})
            m, g = _edge_mid(arc), _edge_mid(got[0]) if got else None
            if (g is None or not _approx(_edge_radius(got[0]), _edge_radius(arc), 1e-6)
                    or abs(g.X - dx - m.X) > 1e-3 or abs(g.Y - dy - m.Y) > 1e-3 or abs(g.Z - m.Z) > 1e-3):
                wrong.append((round(_edge_radius(arc), 2), round(m.Y, 1), round(m.Z, 1)))
        assert not wrong, f"moved ({dx},{dy}): {len(wrong)}/8 arcs bound elsewhere: {wrong}"
    print(PASS, "split rims keep their arc after a move of up to 20 mm")


def _bar_tube(phi, h=4.0):
    """A pipe (r5/r10) with a 30 x 2 x 1 bar fused across its top, turned by
    `phi` about the axis: the bar cuts both top rims into long arcs and short
    pieces under it, and the bottom rims stay whole circles."""
    tube = Solid.make_cylinder(10, h).cut(Solid.make_cylinder(5, h))
    bar = Solid.make_box(30, 2, 1).moved(Location((-15, -1, h))).rotate(Axis.Z, phi)
    return tube.fuse(bar).clean()


def test_an_arc_never_trades_its_rim_for_a_whole_circle():
    # Telling two arcs of one circle apart must never outweigh the rank or the
    # centre. Weighed in with them, a short piece under the bar that the bar
    # moved off jumped to the tube's BOTTOM rim (a whole circle paid nothing
    # for being on the wrong side), or to the other rim's arc. It may only
    # choose between edges the centre and rank cannot.
    h = 4.0
    p0 = _bar_tube(0, h)
    top = [e for e in p0.edges() if _edge_curve(e) == "circle" and _approx(_edge_mid(e).Z, h, 1e-6)]
    assert len(top) >= 6, f"the bar should split both top rims, got {len(top)} top arcs"
    for phi in (45, 89):
        for dx in (0, 9):
            part = _bar_tube(phi, h).moved(Location((dx, 0, 0)))
            wrong = []
            for arc in top:
                got = resolve_edges(part, {"kind": "edge", "by": "match", "fp": edge_fp(arc, p0)})
                if (not got or not _approx(_edge_radius(got[0]), _edge_radius(arc), 1e-6)
                        or not _approx(_edge_mid(got[0]).Z, h, 1e-6)):
                    wrong.append((round(_edge_radius(arc)), round(arc.length, 2),
                                  (round(_edge_radius(got[0])), round(_edge_mid(got[0]).Z, 1)) if got else None))
            assert not wrong, f"bar turned {phi} deg, moved {dx}: arcs left their rim: {wrong}"
    print(PASS, "an arc stays on its rim when a bar across it turns, never a whole circle elsewhere")


def _wedge_pipe(cuts, h=4.0):
    """A r5/r10 pipe built from wedges meeting at the angles in `cuts`, so
    both rims are cut exactly there and nowhere else (a cylinder's own seam
    would add a cut at 0 degrees and break the symmetry)."""
    import math
    from build123d import Edge, Face, Vector, Wire
    def wedge(a0, a1):
        p0 = Vector(10 * math.cos(math.radians(a0)), 10 * math.sin(math.radians(a0)), 0)
        p1 = Vector(10 * math.cos(math.radians(a1)), 10 * math.sin(math.radians(a1)), 0)
        arc = Edge.make_circle(10, start_angle=a0, end_angle=a1)
        f = Face(Wire([Edge.make_line(Vector(0, 0, 0), p0), arc, Edge.make_line(p1, Vector(0, 0, 0))]))
        return Solid.extrude(f, Vector(0, 0, h))
    a, b = sorted(c % 360 for c in cuts)
    op = BRepAlgoAPI_Fuse(wedge(a, b).wrapped, wedge(b, a + 360).wrapped)
    op.Build()
    cut = BRepAlgoAPI_Cut(op.Shape(), Solid.make_cylinder(5, h).wrapped)  # no clean: keep the cuts
    cut.Build()
    return Compound(cut.Shape()).solids()[0]


def test_mirror_halves_get_the_same_verdict():
    # Both halves of a rim turned 60 degrees: each saved half overlaps the
    # half it binds by exactly IoU 0.5. Float noise used to put one of two
    # mirror-image references each side of the "marginal" line (one quiet,
    # one amber with a refresh). Same edit, same verdict.
    pipe, turned = _wedge_pipe((0, 180)), _wedge_pipe((60, 240))
    halves = [e for e in _top_arcs(pipe, 4.0) if _approx(_edge_radius(e), 10)]
    assert len(halves) == 2
    verdicts = []
    for arc in halves:
        diag = []
        got = resolve_edges(turned, {"kind": "edge", "by": "match", "fp": edge_fp(arc, pipe)}, diag, "f")
        assert len(got) == 1 and _approx(_edge_radius(got[0]), 10, 1e-6)
        verdicts.append(tuple(sorted((d["lossy"], d["reason"]) for d in diag)))
    assert verdicts[0] == verdicts[1], f"mirror halves judged differently: {verdicts}"
    assert verdicts[0] and verdicts[0][0][0], f"half an arc bound should be marginal: {verdicts}"
    print(PASS, "mirror-image halves turned 60 degrees get the same (marginal) verdict")


def test_normal_is_planar_only():
    """by:"normal" must not return CURVED faces. A single normal only means
    something on a plane: normal_at() samples one point of a cylinder's barrel,
    so a horizontal boss reports "up" there and joins a selection of the flat
    top. Feeding that to Shell raises a bare OCCT "offset Error".

    The REAL-CAD case is the one that matters — a synthetic boss is a shape I
    chose because it fails, while nist_ftc_06.step is machined CAD nobody
    authored for this test."""
    import os

    step = os.path.join(os.path.dirname(__file__), "..", "third_party",
                        "opencascade-rs", "crates", "viewer", "models", "nist_ftc_06.step")
    if os.path.exists(step):
        from build123d import import_step

        part = import_step(step)
        hits = resolve_faces(part, {"kind": "face", "by": "normal", "dir": [0, 0, 1]})
        # 3 before the planarity gate: two planes plus a 586.888mm2 cylinder
        # centred (114.30, 43.10, -96.52).
        assert len(hits) == 2, f"nist_ftc_06 +Z must be 2 planes, got {len(hits)}"
        assert all(_face_surface(f) == "plane" for f in hits), \
            f"a curved face survived: {[_face_surface(f) for f in hits]}"
        assert not any(_approx(f.area, 586.888, 0.01) for f in hits), \
            "the 586.888mm2 cylinder must be gone"
        print(PASS, "real CAD (nist_ftc_06): +Z is 2 planes, the cylinder is dropped")

    # synthetic: a bracket with a horizontal boss through it
    boss = Box(40, 20, 20) + Rot(0, 90, 0) * Cylinder(6, 60)
    hits = resolve_faces(boss, {"kind": "face", "by": "normal", "dir": [0, 0, 1]})
    assert len(hits) == 1, f"boss +Z must be the flat top alone, got {len(hits)}"
    assert _face_surface(hits[0]) == "plane" and _approx(hits[0].area, 800.0, 0.1), \
        f"expected the 800mm2 top plane, got {_face_surface(hits[0])} area {hits[0].area}"
    # ...and the whole point: Shell now works on it. With the two barrels
    # included this raises RuntimeError("offset Error").
    shelled = offset(boss, -2, openings=hits)
    assert _approx(shelled.volume, 6840.7, 1.0), f"shell volume {shelled.volume}"
    print(PASS, "boss: +Z is the top plane alone, and Shell succeeds on it")


def test_normal_group_selection_did_not_narrow():
    """The planarity gate must remove ONLY curved faces. A shelled box genuinely
    has two +Z planes — the outer rim and the inner cavity floor — and that
    multi-hit group is the contract by:"normal" exists for. (It is also proof
    that _face_normal already honours TopAbs_REVERSED: the inner floor of a
    shell reports +Z, outward from the material.)"""
    b = Box(20, 20, 20)
    shelled = offset(b, -2, openings=b.faces().sort_by(Axis.Z)[-1])
    hits = resolve_faces(shelled, {"kind": "face", "by": "normal", "dir": [0, 0, 1]})
    areas = sorted(round(f.area, 1) for f in hits)
    assert areas == [144.0, 256.0], f"shelled box +Z must be rim+floor, got {areas}"

    for name, part, want in (
        ("plain box", Box(20, 20, 20), 1),
        ("box + through hole", Box(20, 20, 20) - Cylinder(4, 40), 1),
        ("vertical cylinder", Cylinder(5, 20), 1),
        ("sphere", Sphere(10), 0),
    ):
        got = len(resolve_faces(part, {"kind": "face", "by": "normal", "dir": [0, 0, 1]}))
        assert got == want, f"{name}: expected {want} +Z faces, got {got}"
    print(PASS, "planarity gate drops only curved faces; the rim+floor group survives")


def test_shell_refuses_when_the_opening_stops_resolving():
    """A narrowed selector that resolves to NOTHING must raise, not silently seal
    the body. `_shell(shape, t, [])` means "hollow it closed", so without the
    guard the user gets a sealed solid that exports and prints, with a green
    timeline and nothing said."""
    from builder import rebuild

    # a half-round trough: its only +Z face is the curved inner surface, which
    # the planarity gate now (correctly) refuses to call a flat opening.
    doc = {
        "parameters": {},
        "features": [
            {"id": "im", "type": "box", "length": 40, "width": 40, "height": 10},
            {"id": "sh", "type": "shell", "thickness": 2,
             "faces": [{"kind": "face", "by": "normal", "dir": [1, 1, 1]}]},
        ],
    }
    _part, errors, _bodies = rebuild(doc)
    assert errors, "a shell whose opening resolves to nothing must report an error"
    assert "no face found to shell" in errors[0]["message"], errors[0]["message"]
    assert errors[0].get("feature_id") == "sh", errors[0]
    print(PASS, "shell refuses an opening that no longer resolves, instead of sealing")


def test_a_meaningless_area_is_omitted_not_stored_as_zero():
    """Damaged imports carry faces whose parametric domain BRepGProp bounds to
    nothing, so `f.area` integrates to 0.0. Storing that is corrosive, not merely
    uninformative: _rel_err against 0.0 is 1.0 for EVERY candidate, so the area
    term adds a flat W_AREA/AREA_REL_TOL = +20 against an ACCEPT_MAX of 2.5 —
    the reference is permanently lossy and its area discriminator is flat.

    The omission is authoring-side only. An ALREADY-STORED zero must keep
    resolving exactly as it does today, or saved documents move."""
    from geom_select import ACCEPT_MAX, _face_cost, face_fingerprint

    box = Box(20, 20, 20)
    top = max(box.faces(), key=lambda f: _face_centroid(f).Z)

    healthy = face_fingerprint(top, box)
    assert healthy["area"] == top.area, healthy  # control: a real area is kept

    zeroed = dict(healthy, area=0.0)
    omitted = {k: v for k, v in healthy.items() if k != "area"}

    tol_pos = 1.0
    c_zero = _face_cost(top, zeroed, tol_pos)
    c_omit = _face_cost(top, omitted, tol_pos)
    assert c_zero > ACCEPT_MAX, \
        f"a stored 0.0 should already be lossy; cost {c_zero} <= {ACCEPT_MAX}"
    assert c_omit < c_zero, f"omitting area did not help: {c_omit} vs {c_zero}"
    assert c_omit <= ACCEPT_MAX, f"an omitted area should resolve cleanly: {c_omit}"

    # an existing stored zero still resolves, and to the SAME face as before
    got = resolve_faces(box, {"kind": "face", "by": "match", "fp": zeroed})
    assert len(got) == 1, got
    assert abs(_face_centroid(got[0]).Z - _face_centroid(top).Z) < 1e-9, \
        "a stored zero-area fingerprint changed which face it resolves to"
    print(PASS, f"a zero area is omitted (cost {c_omit:.2f} vs {c_zero:.2f}); "
                f"stored zeros resolve unchanged")


def main():
    print("Selector v2 resolver tests")
    test_match_picks_one_edge_where_axis_grabs_all()
    test_offace_returns_face_edges()
    test_concentric_disambiguated_and_dedup()
    test_concentric_survives_scale_mutation()
    test_single_hole_group1_uses_abs_radius()
    test_split_rim_with_a_concentric_sibling()
    test_split_rims_survive_a_move()
    test_an_arc_never_trades_its_rim_for_a_whole_circle()
    test_mirror_halves_get_the_same_verdict()
    test_face_match_picks_top()
    test_tangentchain_on_box_is_single_edge()
    test_bad_match_is_best_effort_with_diagnostic()
    test_a_meaningless_area_is_omitted_not_stored_as_zero()
    test_normal_is_planar_only()
    test_normal_group_selection_did_not_narrow()
    test_shell_refuses_when_the_opening_stops_resolving()
    print("ALL PASS")


if __name__ == "__main__":
    main()
