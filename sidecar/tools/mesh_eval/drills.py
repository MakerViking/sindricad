"""Plan 4.6 mutation drills, both directions, for the M1a scorer.

    .venv/bin/python tools/mesh_eval/drills.py [--keep DIR]

Each drill builds a truth part (build123d / raw OCP), tessellates it like an exporter (its OWN
tessellation, float32 STL), builds a mutated result and scores it.  The bars below are the plan's
PROPOSED gate bars (section 1 and 4.5), used here only to decide whether the scorer flags a drill;
the sealed thresholds live in the ratchet, not in the oracle.

* must FAIL: the scorer must flag it, and the drill names the metric that is expected to catch it
  (the drill behaves only if THAT metric fires, so a blind metric cannot hide behind another).
* must PASS: exact sphere, torus, cone and B-spline results of their own source shapes, at bbox
  diagonals from 10 to 500 mm (plus rotated, far-from-origin and relative-deflection variants):
  every bar must pass.

Prints one line per drill: PASS/FAIL, direction, the bars that fired, and the key numbers.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import sys
import tempfile
import time
import traceback

import numpy as np

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _HERE)

import score  # noqa: E402
import score_fixtures as SF  # noqa: E402

from OCP.BRep import BRep_Builder  # noqa: E402
from OCP.BRepBuilderAPI import (BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace,  # noqa: E402
                                BRepBuilderAPI_MakePolygon, BRepBuilderAPI_MakeSolid,
                                BRepBuilderAPI_Sewing, BRepBuilderAPI_Copy)
from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism  # noqa: E402
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_SHELL, TopAbs_VERTEX  # noqa: E402
from OCP.TopExp import TopExp, TopExp_Explorer  # noqa: E402
from OCP.TopoDS import TopoDS, TopoDS_Shell  # noqa: E402
from OCP.gp import gp_Pnt, gp_Vec  # noqa: E402


# ---------------------------------------------------------------------------------------------
# bars (proposed, plan section 1 / 4.5 / corpus section 7)
# ---------------------------------------------------------------------------------------------

def score_bars(r):
    """name -> (passed, measured, limit)."""
    bv = r["b_v"]
    out = {}
    out["d_vert"] = (r["d_vert_max"] <= bv, r["d_vert_max"], bv)
    # the facet and result-to-mesh bars use each facet's OWN sagitta s(f) against the result
    # surface (plan section 1). The preset deflection is NOT a bound: BRepMesh puts sphere facets
    # 2.07 x its linear deflection deep (measured, independent closest-point check), so the
    # preset variants (sag_excess_max, r2m_excess_max) are reported by the scorer, not barred.
    # s(f) comes from the MESH's own curvature (score_mesh_sagitta): a bound from the RESULT's
    # curvature is self-fulfilling (measured: the 1 mm B-spline bulge passed it, r2m_geom 0)
    out["sag"] = (r["sag_mesh_excess_max"] <= bv, r["sag_mesh_excess_max"], bv)
    out["r2m"] = (r["r2m_mesh_excess_max"] <= bv, r["r2m_mesh_excess_max"], bv)
    out["valid"] = (bool(r["valid"]) and r["invalid_faces"] == 0, r["invalid_faces"], 0)
    if r.get("mesh_closed"):
        out["closed"] = (bool(r["closed"]) and r["free_edges"] == 0 and not r["inverted"], r["free_edges"], 0)
    out["tol"] = (r["tol_max"] <= bv, r["tol_max"], bv)
    out["slit"] = (r["slit_faces"] == 0, r["slit_faces"], 0)
    out["micro"] = (r["micro_edges"] == 0, r["micro_edges"], 0)
    if r.get("truth_faces"):
        out["q"] = (r["q"] <= 1.1, r["q"], 1.1)
        out["q_E"] = (r["q_E"] <= 1.2, r["q_E"], 1.2)
        out["recovery"] = (r["recovered"] == r["truth_faces"], r["recovered"], r["truth_faces"])
        out["chordal"] = (r["chordal_seams"] == 0, r["chordal_seams"], 0)
        worst = 0.0  # worst parameter error as a ratio to its bar (> 1 fails)
        for e in r["param_err"]:
            ratios = []
            if "radius_abs" in e:
                # |dR| <= max(5e-4 mm, 1e-5 R): fails only when over BOTH forms
                ratios.append(min(e["radius_abs"] / 5e-4, e.get("radius_rel", 1.0) / 1e-5))
            for k, lim in (("axis_deg", 0.01), ("normal_deg", 0.01), ("half_angle_deg", 0.01)):
                if k in e:
                    ratios.append(e[k] / lim)
            if "offset" in e:
                ratios.append(e["offset"] / bv)
            worst = max([worst] + ratios)
        out["params"] = (worst <= 1.0, worst, 1.0)
        out["h_rt"] = (r["h_rt_max"] <= max(r["eps_mesh"], 0) + bv, r["h_rt_max"], r["eps_mesh"] + bv)
    return out


# ---------------------------------------------------------------------------------------------
# parts
# ---------------------------------------------------------------------------------------------

def plate(dims=(63.17, 41.29, 9.83), bore_r=4.137, bore_xy=(-14.3, 3.1), blind_r=3.317,
          blind_xy=(15.2, -6.4), blind_depth=4.71, corner_r=2.71):
    from build123d import Axis, Box, Cylinder, Pos, fillet, Align
    p = Box(*dims)
    p = fillet(p.edges().filter_by(Axis.Z), corner_r)
    p = p - Pos(bore_xy[0], bore_xy[1], 0) * Cylinder(bore_r, dims[2] * 3)
    top = dims[2] / 2
    p = p - Pos(blind_xy[0], blind_xy[1], top - blind_depth) * Cylinder(
        blind_r, blind_depth + 1.0, align=(Align.CENTER, Align.CENTER, Align.MIN))
    return p


def turned(kind="fillet", r_f=1.1608):
    """Flange + shaft; the shaft-to-flange-top corner is a torus fillet (truth) or a cone chamfer
    of the same legs (the torus-as-cone mutation: chord sagitta r_f (1 - cos 45) = 0.34 mm)."""
    from build123d import Cylinder, Pos, fillet, chamfer, Align, GeomType, Axis
    fl = Cylinder(15.37, 4.41, align=(Align.CENTER, Align.CENTER, Align.MIN))
    sh = Pos(0, 0, 4.41) * Cylinder(7.13, 21.7, align=(Align.CENTER, Align.CENTER, Align.MIN))
    p = fl + sh
    e = [x for x in p.edges().filter_by(GeomType.CIRCLE)
         if abs(x.center().Z - 4.41) < 1e-6 and abs(x.radius - 7.13) < 1e-6]
    return fillet(e, r_f) if kind == "fillet" else chamfer(e, r_f)


def bulged_cylinder(r=9.37, h=23.1, bulge=0.0):
    from build123d import Circle, Pos, loft, Cylinder, Align
    if bulge == 0.0:
        return Cylinder(r, h, align=(Align.CENTER, Align.CENTER, Align.MIN))
    return loft([Circle(r), Pos(0, 0, h / 2) * Circle(r + bulge), Pos(0, 0, h) * Circle(r)])


def prism(pts, h=7.37):
    mp = BRepBuilderAPI_MakePolygon()
    for x, y in pts:
        mp.Add(gp_Pnt(x, y, 0.0))
    mp.Close()
    f = BRepBuilderAPI_MakeFace(mp.Wire(), True).Face()
    return BRepPrimAPI_MakePrism(f, gp_Vec(0, 0, h)).Shape()


RECT = [(0.0, 0.0), (37.31, 0.0), (37.31, 21.73), (0.0, 21.73)]


def faces_of(shape):
    out = []
    ex = TopExp_Explorer(shape, TopAbs_FACE)
    while ex.More():
        out.append(TopoDS.Face_s(ex.Current()))
        ex.Next()
    return out


def shell_without(shape, drop):
    sh = TopoDS_Shell()
    B = BRep_Builder()
    B.MakeShell(sh)
    for i, f in enumerate(faces_of(shape)):
        if i != drop:
            B.Add(sh, f)
    return sh


def soup_solid(tris):
    sew = BRepBuilderAPI_Sewing(1e-6)
    for tr in tris:
        mp = BRepBuilderAPI_MakePolygon(gp_Pnt(*tr[0]), gp_Pnt(*tr[1]), gp_Pnt(*tr[2]), True)
        sew.Add(BRepBuilderAPI_MakeFace(mp.Wire(), True).Face())
    sew.Perform()
    ex = TopExp_Explorer(sew.SewedShape(), TopAbs_SHELL)
    return BRepBuilderAPI_MakeSolid(TopoDS.Shell_s(ex.Current())).Solid()


def chordal_cylinder(r=7.31, h=12.93, n=24):
    """The exact cylinder and planes, but both circular seams replaced by n-segment polylines
    (vertices on the circle), pcurves and tolerances by ShapeFix: today's chordal seams."""
    from build123d import Cylinder, Align
    from OCP.ShapeBuild import ShapeBuild_ReShape
    from OCP.ShapeFix import ShapeFix_Shape
    from OCP.BRep import BRep_Tool
    from OCP.TopoDS import TopoDS_Wire
    cyl = Cylinder(r, h, align=(Align.CENTER, Align.CENTER, Align.MIN)).wrapped
    rs = ShapeBuild_ReShape()
    ex = TopExp_Explorer(cyl, TopAbs_EDGE)
    seen = []
    while ex.More():
        e = TopoDS.Edge_s(ex.Current())
        ex.Next()
        if any(e.IsSame(s) for s in seen):
            continue
        seen.append(e)
        from OCP.BRepAdaptor import BRepAdaptor_Curve
        from OCP.GeomAbs import GeomAbs_Circle
        ad = BRepAdaptor_Curve(e)
        if ad.GetType() != GeomAbs_Circle:
            continue
        v0 = TopExp.FirstVertex_s(e)
        t0, t1 = ad.FirstParameter(), ad.LastParameter()
        verts = [v0]
        B = BRep_Builder()
        for k in range(1, n):
            p = ad.Value(t0 + (t1 - t0) * k / n)
            from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
            verts.append(BRepBuilderAPI_MakeVertex(p).Vertex())
        verts.append(TopExp.LastVertex_s(e))
        w = TopoDS_Wire()
        B.MakeWire(w)
        for a, b in zip(verts[:-1], verts[1:]):
            B.Add(w, BRepBuilderAPI_MakeEdge(a, b).Edge())
        if e.Orientation() != seen[-1].Orientation():
            w.Reverse()
        rs.Replace(e, w)
    out = rs.Apply(cyl)
    fx = ShapeFix_Shape(out)
    fx.Perform()
    return fx.Shape()


def hip_roof(a=11.37, h=8.93, ridge=0.0):
    """Square pyramid (valence-4 apex) or, with ridge > 0, the same with the apex replaced by a
    tiny ridge of that length (two valence-3 vertices and a micro-edge)."""
    e = ridge / 2
    B0, B1, B2, B3 = (-a, -a, 0.0), (a, -a, 0.0), (a, a, 0.0), (-a, a, 0.0)
    R1, R2 = (-e, 0.0, h), (e, 0.0, h)
    if ridge == 0.0:
        polys = [(B0, B3, B2, B1), (B0, B1, R1), (B1, B2, R1), (B2, B3, R1), (B3, B0, R1)]
    else:
        polys = [(B0, B3, B2, B1), (B0, B1, R2, R1), (B1, B2, R2), (B2, B3, R1, R2), (B3, B0, R1)]
    sew = BRepBuilderAPI_Sewing(1e-7)
    for poly in polys:
        mp = BRepBuilderAPI_MakePolygon()
        for p in poly:
            mp.Add(gp_Pnt(*p))
        mp.Close()
        sew.Add(BRepBuilderAPI_MakeFace(mp.Wire(), True).Face())
    sew.Perform()
    ex = TopExp_Explorer(sew.SewedShape(), TopAbs_SHELL)
    sol = BRepBuilderAPI_MakeSolid(TopoDS.Shell_s(ex.Current())).Solid()
    from OCP.ShapeFix import ShapeFix_Solid
    fs = ShapeFix_Solid(sol)
    fs.Perform()
    return fs.Shape()


def inflate_edge_tol(shape, tol=1.0):
    cp = BRepBuilderAPI_Copy(shape, True, False).Shape()
    ex = TopExp_Explorer(cp, TopAbs_EDGE)
    e = TopoDS.Edge_s(ex.Current())
    B = BRep_Builder()
    B.UpdateEdge(e, tol)
    vx = TopExp_Explorer(e, TopAbs_VERTEX)
    while vx.More():
        B.UpdateVertex(TopoDS.Vertex_s(vx.Current()), tol)
        vx.Next()
    return cp


def volume(shape):
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps
    g = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, g)
    return g.Mass()


def W(x):
    return x.wrapped if hasattr(x, "wrapped") else x


# ---------------------------------------------------------------------------------------------
# drill runner
# ---------------------------------------------------------------------------------------------

LINES = []
OUTCOME = []


def report(name, direction, r, expect, extra=""):
    bars = score_bars(r)
    fired = [k for k, (ok, _, _) in bars.items() if not ok]
    if direction == "FAIL":
        behaves = any(k in fired for k in expect)
    else:
        behaves = not fired
    desc = ", ".join(f"{k} {bars[k][1]:.3g}>{bars[k][2]:.3g}" if isinstance(bars[k][1], float)
                     else f"{k} {bars[k][1]}!={bars[k][2]}" for k in fired) or "none"
    line = (f"{'PASS' if behaves else 'FAIL'} [{'must-FAIL' if direction == 'FAIL' else 'must-PASS'}] "
            f"{name}: fired {desc}"
            + (f"; expected {'/'.join(expect)}" if direction == "FAIL" else "")
            + f"; D {r['D']:.1f} b_v {r['b_v']:.2g} d_vert {r['d_vert_max']:.3g} r2m {r['r2m_max']:.3g}"
            + f" q {r.get('q', float('nan')):.3g} {r['scorer_seconds']:.1f}s" + (f"; {extra}" if extra else ""))
    print(line, flush=True)
    LINES.append(line)
    OUTCOME.append(behaves)
    return behaves


def run_drill(work, name, direction, truth, result, expect=(), lin=0.01, ang=0.5, rel=False,
              extra_fn=None):
    d = os.path.join(work, name)
    try:
        SF.score_make_case(W(truth), d, lin, ang, rel, case_id=name)
        res = result(d) if callable(result) else result
        r = score.score_case(W(res), d)
        extra = extra_fn(r, res) if extra_fn else ""
        return report(name, direction, r, list(expect), extra)
    except Exception:
        line = f"FAIL [{direction}] {name}: exception {traceback.format_exc()[-600:]}"
        print(line, flush=True)
        LINES.append(line)
        OUTCOME.append(False)
        return False


def bv_of(case_dir):
    return max(1e-3, 2e-5 * json.load(open(os.path.join(case_dir, "case.json")))["bbox_diag"])


def must_fail(work):
    P0 = plate()
    run_drill(work, "cyl_R_plus_1pct", "FAIL", P0, plate(bore_r=4.137 * 1.01), ["d_vert", "params"])
    run_drill(work, "cyl_R_plus_bv", "FAIL", P0,
              lambda d: plate(bore_r=4.137 + bv_of(d)), ["d_vert"],
              extra_fn=lambda r, _: f"d_vert/b_v {r['d_vert_max'] / r['b_v']:.4f}")
    run_drill(work, "cyl_R_plus_0p85pct_refacet", "FAIL", P0, plate(bore_r=4.137 * 1.0085), ["d_vert"])
    run_drill(work, "blind_floor_shift_0p25", "FAIL", P0, plate(blind_depth=4.71 + 0.25), ["sag", "r2m"],
              extra_fn=lambda r, _: f"sag_mesh {r['sag_mesh_excess_max']:.3g} r2m_mesh {r['r2m_mesh_excess_max']:.3g}")
    run_drill(work, "torus_as_cone_0p34", "FAIL", turned("fillet"), turned("chamfer"),
              ["d_vert", "sag", "r2m", "recovery"],
              extra_fn=lambda r, _: f"conf {r['confusion']}")
    run_drill(work, "bspline_bulge_1mm_between_rims", "FAIL", bulged_cylinder(), bulged_cylinder(bulge=1.0),
              ["r2m", "sag"],
              extra_fn=lambda r, _: f"d_vert alone {'BLIND' if r['d_vert_max'] <= r['b_v'] else 'flags'}"
                                    f" ({r['d_vert_max']:.2g}); r2m_mesh_excess {r['r2m_mesh_excess_max']:.3g}, result-curvature bar r2m_geom {r['r2m_geom_excess_max']:.2g} (blind)")
    run_drill(work, "one_face_deleted", "FAIL", P0, lambda d: shell_without(W(P0), 0),
              ["closed"], extra_fn=lambda r, _: f"free_edges {r['free_edges']} closed {r['closed']}")
    spike = [(0.0, 0.0), (20.13, 0.0), (24.31, 0.0), (17.27, 0.0), (37.31, 0.0), (37.31, 21.73), (0.0, 21.73)]
    run_drill(work, "spike_wire_backtrack", "FAIL", prism(RECT), prism(spike), ["valid", "slit"],
              extra_fn=lambda r, _: f"valid {r['valid']} slit_faces {r['slit_faces']}")
    slit = [(0.0, 0.0), (37.31, 0.0), (37.31, 21.73), (18.41, 21.73), (18.41, 9.13), (18.41, 21.73), (0.0, 21.73)]
    run_drill(work, "inward_slit", "FAIL", prism(RECT), prism(slit), ["slit", "r2m"],
              extra_fn=lambda r, _: f"valid {r['valid']} slit_faces {r['slit_faces']} r2m {r['r2m_max']:.3g}")
    run_drill(work, "raw_triangle_soup", "FAIL", P0,
              lambda d: soup_solid(score.score_read_mesh(os.path.join(d, "mesh.stl"))[2]),
              ["q", "q_E", "recovery"], extra_fn=lambda r, _: f"faces {r['faces_total']} conf {r['confusion']}")
    moved = plate(bore_xy=(-14.3 + 1.13, 3.1))
    run_drill(work, "hole_moved_equal_volume", "FAIL", P0, moved, ["d_vert"],
              extra_fn=lambda r, _: f"volume rel diff {abs(volume(W(moved)) / volume(W(P0)) - 1):.1e} (volume is blind)")
    snapped = plate(dims=(63.0, 41.0, 10.0), bore_r=4.0, bore_xy=(-14.0, 3.0), blind_r=3.5, blind_xy=(15.0, -6.5),
                    blind_depth=5.0, corner_r=3.0)
    run_drill(work, "dimensions_snapped_round", "FAIL", P0, snapped, ["d_vert"])
    from build123d import Cylinder, Align
    run_drill(work, "chordal_seams_for_circles", "FAIL",
              Cylinder(7.31, 12.93, align=(Align.CENTER, Align.CENTER, Align.MIN)), chordal_cylinder(),
              ["chordal", "q_E"], extra_fn=lambda r, _: f"chordal_seams {r['chordal_seams']} len {r['chordal_seam_len']:.3g} q_E {r['q_E']:.3g} valid {r['valid']}")
    run_drill(work, "edge_tolerance_1mm", "FAIL", P0, inflate_edge_tol(W(P0), 1.0), ["tol"])
    run_drill(work, "micro_edge_valence4_corner", "FAIL", hip_roof(), lambda d: hip_roof(
        ridge=5e-4 * json.load(open(os.path.join(d, "case.json")))["bbox_diag"]), ["micro"],
              extra_fn=lambda r, _: f"micro_edges {r['micro_edges']} min_edge {r['min_edge_len']:.3g} d_vert {r['d_vert_max']:.2g}")


def scaled(kind, D):
    from build123d import Sphere, Torus, Cone, Circle, Ellipse, Pos, loft
    if kind == "sphere":
        return Sphere(D / (2 * math.sqrt(3)))
    if kind == "torus":
        # bbox 2(R+r) x 2(R+r) x 2r with R = 2.7 r: D = 2r sqrt(2 * 3.7^2 + 1)
        r = D / (2 * math.sqrt(2 * 3.7 ** 2 + 1))
        return Torus(2.7 * r, r)
    if kind == "cone":
        # r1 = 0.37 h, r2 = 0.11 h: bbox 2 r1 x 2 r1 x h
        h = D / math.sqrt(2 * 0.74 ** 2 + 1)
        return Cone(0.37 * h, 0.11 * h, h)
    if kind == "cone_apex":
        h = D / math.sqrt(2 * 0.74 ** 2 + 1)
        return Cone(0.37 * h, 0.0, h)
    if kind == "bspline":
        s = D / 17.0
        return loft([Circle(4.0 * s), Pos(0, 0, 5 * s) * Ellipse(6.0 * s, 3.5 * s), Pos(s, 0, 10 * s) * Circle(3.0 * s)])
    raise ValueError(kind)


def must_pass(work):
    from build123d import Rot, Pos
    for kind in ("sphere", "torus", "cone", "cone_apex", "bspline"):
        for D in (10.0, 50.0, 150.0, 500.0):
            s = scaled(kind, D)
            lin = max(1e-3, 2e-4 * D)
            run_drill(work, f"exact_{kind}_D{int(D)}", "PASS", s, s, lin=lin, ang=0.35)
        s = Pos(431.7, -287.3, 512.9) * Rot(23.1, -41.7, 67.3) * scaled(kind, 150.0)
        run_drill(work, f"exact_{kind}_D150_rotated_far", "PASS", s, s, lin=0.03, ang=0.35)
        s = scaled(kind, 50.0)
        run_drill(work, f"exact_{kind}_D50_relative", "PASS", s, s, lin=1e-3, ang=0.5, rel=True)
    # and the parts the must-FAIL drills mutate, unmutated (the drills' own controls)
    run_drill(work, "control_plate", "PASS", plate(), plate())
    run_drill(work, "control_turned_torus", "PASS", turned("fillet"), turned("fillet"))
    run_drill(work, "control_prism", "PASS", prism(RECT), prism(RECT))
    run_drill(work, "control_hip_roof_apex", "PASS", hip_roof(), hip_roof())


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", default=None, help="write the drill cases here and keep them")
    ap.add_argument("--only", default=None, choices=["fail", "pass"])
    a = ap.parse_args(argv)
    work = a.keep or tempfile.mkdtemp(prefix="score_drills_")
    t0 = time.time()
    try:
        if a.only in (None, "fail"):
            must_fail(work)
        if a.only in (None, "pass"):
            must_pass(work)
    finally:
        if not a.keep:
            shutil.rmtree(work, ignore_errors=True)
    nb = sum(1 for o in OUTCOME if not o)
    print(f"{len(OUTCOME) - nb}/{len(OUTCOME)} drills behave ({time.time() - t0:.0f}s)")
    return 1 if nb else 0


if __name__ == "__main__":
    sys.exit(main())
