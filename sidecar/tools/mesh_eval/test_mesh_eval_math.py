"""Pinned math tests for the M1a scorer. Standalone: prints one PASS/FAIL line per test.

    .venv/bin/python tools/mesh_eval/test_mesh_eval_math.py

Every distance is checked against an INDEPENDENT oracle: point-to-triangle against a plane-or-edges
formulation and a dense barycentric grid; the mesh KD search against brute force; the face
projection against GeomAPI_ProjectPointOnSurf (untrimmed surface) and BRepExtrema_DistShapeShape
(trimmed face, vertex-to-face), including located faces, periodic UV ranges past 2 pi, a cone apex,
a spindle torus and B-splines.
"""
from __future__ import annotations

import math
import os
import sys
import tempfile
import traceback
import zipfile

import numpy as np

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _HERE)

import score  # noqa: E402
import score_fixtures as SF  # noqa: E402
import score_geom as G  # noqa: E402

from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakeVertex  # noqa: E402
from OCP.BRepExtrema import BRepExtrema_DistShapeShape  # noqa: E402
from OCP.GeomAPI import GeomAPI_ProjectPointOnSurf  # noqa: E402
from OCP.TopAbs import TopAbs_FACE  # noqa: E402
from OCP.gp import gp_Ax2, gp_Ax3, gp_Cylinder, gp_Dir, gp_Pnt, gp_Torus, gp_Trsf, gp_Vec  # noqa: E402
from OCP.TopLoc import TopLoc_Location  # noqa: E402
from OCP.BRep import BRep_Tool  # noqa: E402

RESULTS = []


def check(name, cond, detail=""):
    RESULTS.append((name, bool(cond)))
    print(f"{'PASS' if cond else 'FAIL'} {name}{(' : ' + detail) if detail else ''}")


def run(fn):
    try:
        fn()
    except Exception:
        check(fn.__name__, False, "exception\n" + traceback.format_exc())


# ---------------------------------------------------------------------------------------------
def ref_point_triangle(p, a, b, c):
    """Independent formulation: projection onto the plane if inside (barycentric), else the
    minimum over the three closed segments."""
    n = np.cross(b - a, c - a)
    nn = np.linalg.norm(n)
    best = min(np.linalg.norm(p - G.score_seg_closest(p, x, y)[0]) for x, y in ((a, b), (b, c), (c, a)))
    sc = max(np.linalg.norm(b - a), np.linalg.norm(c - a), np.linalg.norm(c - b)) ** 2
    # a (near-)collinear triangle IS the union of its edges; its "plane" normal is rounding noise
    if nn > 1e-12 * sc:
        n = n / nn
        q = p - ((p - a) @ n) * n
        # barycentric of q
        v0, v1, v2 = b - a, c - a, q - a
        d00, d01, d11 = v0 @ v0, v0 @ v1, v1 @ v1
        d20, d21 = v2 @ v0, v2 @ v1
        den = d00 * d11 - d01 * d01
        v = (d11 * d20 - d01 * d21) / den
        w = (d00 * d21 - d01 * d20) / den
        if v >= 0 and w >= 0 and v + w <= 1:
            best = min(best, abs((p - a) @ n))
    return best


def test_point_triangle_voronoi_regions():
    a, b, c = np.array([0.0, 0, 0]), np.array([4.0, 0, 0]), np.array([1.0, 3, 0])
    cases = {  # point, expected region (0 interior, 1-3 vertices a b c, 4 ab, 5 ac, 6 bc)
        0: np.array([1.5, 1.0, 2.0]),
        1: np.array([-1.0, -1.0, 0.5]),
        2: np.array([5.0, -1.0, -0.5]),
        3: np.array([1.0, 4.5, 1.0]),
        4: np.array([2.0, -2.0, 1.0]),
        5: np.array([-1.5, 1.5, -1.0]),
        6: np.array([3.5, 2.5, 0.7]),
    }
    ok = True
    worst = 0.0
    for reg, p in cases.items():
        q, r = G.score_closest_point_triangle(p[None], a[None], b[None], c[None])
        d = np.linalg.norm(p - q[0])
        dref = ref_point_triangle(p, a, b, c)
        # dense barycentric grid (brute force): never below the exact distance, close above it
        g = np.linspace(0, 1, 401)
        U, W = np.meshgrid(g, g)
        m = U + W <= 1
        pts = a + np.outer(U[m], b - a) + np.outer(W[m], c - a)
        dbrute = np.linalg.norm(pts - p, axis=1).min()
        worst = max(worst, abs(d - dref))
        ok &= int(r[0]) == reg and abs(d - dref) < 1e-12 and dbrute >= d - 1e-12 and dbrute - d < 0.02
    check("point_triangle_7_voronoi_regions", ok, f"max |exact-ref| {worst:.2e}")


def test_point_triangle_random_and_degenerate():
    rng = np.random.default_rng(1)
    n = 20000
    a, b, c = rng.normal(size=(3, n, 3)) * rng.uniform(0.01, 10, (3, n, 1))
    # degenerate rows: collinear needles, repeated vertices, zero-length
    k = n // 10
    t = rng.uniform(-2, 2, (k, 1))
    c[:k] = a[:k] + t * (b[:k] - a[:k])
    b[k:2 * k] = a[k:2 * k]
    b[2 * k:2 * k + 50] = a[2 * k:2 * k + 50]
    c[2 * k:2 * k + 50] = a[2 * k:2 * k + 50]
    # sub-tolerance needles (height 1e-7) like the case file
    m3 = slice(3 * k, 4 * k)
    mid = 0.5 * (a[m3] + b[m3])
    c[m3] = mid + 1e-7 * np.cross(b[m3] - a[m3], [0, 0, 1.0])
    p = rng.normal(size=(n, 3)) * 5
    q, _ = G.score_closest_point_triangle(p, a, b, c)
    d = np.linalg.norm(p - q, axis=1)
    dref = np.array([ref_point_triangle(p[i], a[i], b[i], c[i]) for i in range(n)])
    err = np.abs(d - dref).max()
    # q must lie on the triangle: its own distance to the triangle is ~0
    qq, _ = G.score_closest_point_triangle(q, a, b, c)
    on = np.linalg.norm(qq - q, axis=1).max()
    # points ON every triangle (needles included) must read ~0: the textbook barycentric version
    # read 3e-3 for a point on a 1e-7-high needle
    r1, r2 = np.sqrt(rng.random((n, 1))), rng.random((n, 1))
    pon = a * (1 - r1) + b * (r1 * (1 - r2)) + c * (r1 * r2)
    qo, _ = G.score_closest_point_triangle(pon, a, b, c)
    size = np.maximum(np.maximum(np.linalg.norm(b - a, axis=1), np.linalg.norm(c - a, axis=1)), np.linalg.norm(a, axis=1))
    # the plane of a needle is conditioned ~eps*L/h: the bound is relative to the triangle size
    don = (np.linalg.norm(qo - pon, axis=1) / size).max()
    check("point_triangle_random_20k_incl_degenerate", err < 1e-9 and on < 1e-9 and don < 1e-9,
          f"max |exact-ref| {err:.2e}, foot off-triangle {on:.2e}, on-triangle/size {don:.2e}")


def test_trimesh_stop_rule_vs_brute():
    rng = np.random.default_rng(2)
    ok = True
    worst = 0.0
    for trial in range(4):
        nt = [50, 400, 2000, 3000][trial]
        V = rng.normal(size=(nt * 3, 3)) * 20
        # mix huge, normal and tiny triangles (a fan-like plate face is the hard case)
        F = np.arange(nt * 3).reshape(-1, 3)
        V[F[: nt // 10, 1]] = V[F[: nt // 10, 0]] + rng.normal(size=(nt // 10, 3)) * 1e-4
        V[F[nt // 10: nt // 5, 2]] = V[F[nt // 10: nt // 5, 0]] + rng.normal(size=(nt // 10, 3)) * 200
        TM = G.score_TriMesh(V, F)
        P = rng.normal(size=(3000, 3)) * 30
        d, tri, _ = TM.query(P)
        A, B, C = V[F[:, 0]], V[F[:, 1]], V[F[:, 2]]
        for i in range(0, 3000, 7):
            q, _ = G.score_closest_point_triangle(P[i][None], A, B, C)
            db = np.linalg.norm(q - P[i], axis=1)
            worst = max(worst, abs(db.min() - d[i]))
            ok &= abs(db.min() - d[i]) <= 1e-12 and abs(db[tri[i]] - d[i]) <= 1e-12
    check("trimesh_stop_rule_vs_brute_force", ok, f"max |kd-brute| {worst:.2e}")


# ---------------------------------------------------------------------------------------------
def _faces_of(shape):
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS
    out = []
    ex = TopExp_Explorer(shape, TopAbs_FACE)
    while ex.More():
        out.append(TopoDS.Face_s(ex.Current()))
        ex.Next()
    return out


def _brep_dist(p, face):
    v = BRepBuilderAPI_MakeVertex(gp_Pnt(*p)).Vertex()
    ds = BRepExtrema_DistShapeShape(v, face)
    return ds.Value()


def _test_shapes():
    from build123d import (Axis, Box, Cone, Cylinder, Location, Pos, Rot, Sphere, Torus, loft, Circle,
                           Ellipse, fillet, Plane)
    out = {}
    out["box_rot"] = Rot(17.3, -31.1, 52.9) * Pos(3.1, -2.2, 7.7) * Box(10.3, 6.1, 4.7)
    out["cyl"] = Rot(23.0, 11.0, -40.0) * Pos(5, 1, -2) * Cylinder(3.7, 9.1)
    out["cone"] = Rot(-13.0, 37.0, 5.0) * Cone(4.3, 1.2, 7.9)
    out["cone_apex"] = Pos(2, 2, 2) * Rot(30, 0, 0) * Cone(4.1, 0.0, 6.3)
    out["sphere"] = Pos(-3.3, 4.4, 1.1) * Sphere(5.7)
    out["sphere_part"] = Sphere(6.1) & Pos(2, 0, 3) * Box(8, 8, 8)
    out["torus"] = Rot(40, 10, 0) * Pos(1, 2, 3) * Torus(9.3, 2.1)
    out["filleted"] = fillet(Box(12.1, 9.3, 5.7).edges(), 1.9)
    out["bspline"] = loft([Circle(4.0), Pos(0, 0, 5) * Ellipse(6.0, 3.5), Pos(1, 0, 10) * Circle(3.0)])
    return out


def test_closed_form_vs_geomapi_untrimmed():
    """The smallest closed-form foot is the global minimum of the untrimmed surface."""
    rng = np.random.default_rng(3)
    worst = {}
    ok = True
    for name, shp in _test_shapes().items():
        FS = G.score_FaceSet(shp.wrapped)
        for F in FS.faces:
            if F.kind not in G.ANALYTIC:
                continue
            c = F.centroid
            P = c + rng.normal(size=(60, 3)) * FS.D * 0.4
            d, U, V, Q, glb, c0 = FS._feet(F, P)
            srf = BRep_Tool.Surface_s(F.face)
            for i in range(len(P)):
                pr = GeomAPI_ProjectPointOnSurf(gp_Pnt(*P[i]), srf)
                if pr.NbPoints() == 0:
                    continue
                dref = pr.LowerDistance()
                mine = glb[i]
                e = abs(mine - dref)
                worst[F.kind] = max(worst.get(F.kind, 0.0), e)
                ok &= e < 1e-7 * max(1.0, FS.D)
                # the foot is a real surface point at the stated distance (UV consistent)
                j = int(np.argmin(d[:, i]))
                q_uv = G.score_eval_uv(F, np.array([U[j, i]]), np.array([V[j, i]]))[0]
                ok &= np.linalg.norm(q_uv - Q[j, i]) < 1e-9 * max(1.0, FS.D)
                ok &= abs(np.linalg.norm(P[i] - Q[j, i]) - d[j, i]) < 1e-9 * max(1.0, FS.D)
    check("closed_form_projection_vs_GeomAPI_per_type", ok,
          ", ".join(f"{k} {v:.1e}" for k, v in sorted(worst.items())))


def test_face_distance_vs_brepextrema():
    """Trimmed-face distance (with the inside-the-face check) against BRepExtrema."""
    rng = np.random.default_rng(4)
    worst = {}
    ok = True
    n_out = 0
    for name, shp in _test_shapes().items():
        FS = G.score_FaceSet(shp.wrapped)
        for F in FS.faces:
            c = F.centroid
            P = np.r_[c + rng.normal(size=(25, 3)) * FS.D * 0.5,
                      c + rng.normal(size=(5, 3)) * FS.D * 0.02]
            d, Q, UV = FS.face_distance(F, P)
            for i in range(len(P)):
                dref = _brep_dist(P[i], F.face)
                e = abs(d[i] - dref)
                n_out += int(np.isnan(UV[i, 0]))
                worst[F.kind] = max(worst.get(F.kind, 0.0), e)
                ok &= e < 2e-6 * max(1.0, FS.D)
    check("face_distance_vs_BRepExtrema_per_type", ok,
          ", ".join(f"{k} {v:.1e}" for k, v in sorted(worst.items())) + f" ({n_out} boundary feet)")


def test_faceset_query_vs_brepextrema_shape():
    rng = np.random.default_rng(5)
    ok = True
    worst = 0.0
    for name, shp in _test_shapes().items():
        FS = G.score_FaceSet(shp.wrapped)
        FS.sample(n_area=2000)
        P = FS.lo_all + rng.random((40, 3)) * (FS.hi_all - FS.lo_all) * 1.4 - 0.2 * (FS.hi_all - FS.lo_all)
        d, f, _, _ = FS.query(P)
        for i in range(len(P)):
            dref = min(_brep_dist(P[i], F.face) for F in FS.faces)
            worst = max(worst, abs(d[i] - dref))
            ok &= abs(d[i] - dref) < 2e-6 * max(1.0, FS.D)
    check("faceset_nearest_face_vs_BRepExtrema", ok, f"max err {worst:.2e}")


def test_located_face_trap():
    """A face with a location: the scorer must use the transformed surface."""
    from build123d import Cylinder, Torus
    rng = np.random.default_rng(6)
    ok = True
    worst = 0.0
    for base in (Cylinder(3.3, 8.8), Torus(7.1, 1.9)):
        tr = gp_Trsf()
        tr.SetRotation(gp_Ax3(gp_Pnt(0, 0, 0), gp_Dir(1, 1, 0)).Axis(), 0.7)
        t2 = gp_Trsf()
        t2.SetTranslation(gp_Vec(40.0, -25.0, 13.0))
        loc = TopLoc_Location(t2.Multiplied(tr))
        moved = base.wrapped.Moved(loc)
        FS = G.score_FaceSet(moved)
        for F in FS.faces:
            ok &= not F.face.Location().IsIdentity()
            P = F.centroid + rng.normal(size=(20, 3)) * 6
            d, _, _ = FS.face_distance(F, P)
            for i in range(len(P)):
                e = abs(d[i] - _brep_dist(P[i], F.face))
                worst = max(worst, e)
                ok &= e < 2e-6 * 40
    check("located_face_uses_transformed_surface", ok, f"max err {worst:.2e}")


def test_periodic_uv_past_two_pi():
    """A partial cylinder whose U range is [4, 6.5] (past 2 pi): feet with atan2 < 0 must be
    normalised into the face's range before the classifier."""
    cyl = gp_Cylinder(gp_Ax3(gp_Pnt(1, 2, 3), gp_Dir(0, 0, 1)), 5.0)
    face = BRepBuilderAPI_MakeFace(cyl, 4.0, 6.5, 0.0, 10.0).Face()
    from OCP.TopoDS import TopoDS_Compound
    from OCP.BRep import BRep_Builder
    FS = G.score_FaceSet(face)
    F = FS.faces[0]
    rng = np.random.default_rng(7)
    ok = abs(F.uvb[0] - 4.0) < 1e-12 and abs(F.uvb[1] - 6.5) < 1e-12
    worst = 0.0
    inside = 0
    for ang in np.linspace(0, TWO_PI := 2 * math.pi, 73):
        p = np.array([1 + 7 * math.cos(ang), 2 + 7 * math.sin(ang), 3 + rng.uniform(1, 9)])
        d, _, uv = FS.face_distance(F, p[None])
        dref = _brep_dist(p, face)
        worst = max(worst, abs(d[0] - dref))
        inside += int(np.isfinite(uv[0, 0]))
        ok &= abs(d[0] - dref) < 1e-6
    check("periodic_uv_normalised_before_classifier", ok and inside > 10,
          f"max err {worst:.2e}, {inside} interior feet")


def test_spindle_torus_and_cone_apex():
    rng = np.random.default_rng(8)
    tor = gp_Torus(gp_Ax3(gp_Pnt(0, 0, 0), gp_Dir(0, 0, 1)), 2.0, 3.0)  # spindle: R < r
    face = BRepBuilderAPI_MakeFace(tor, 0.3, 4.0, -2.5, 2.5).Face()
    FS = G.score_FaceSet(face)
    ok = True
    worst = 0.0
    P = rng.normal(size=(150, 3)) * 3
    P[:20, :2] *= 0.01  # near the axis, where the singular points live
    d, _, _ = FS.face_distance(FS.faces[0], P)
    for i in range(len(P)):
        e = abs(d[i] - _brep_dist(P[i], face))
        worst = max(worst, e)
        ok &= e < 1e-5
    from build123d import Cone
    cn = Cone(4.1, 0.0, 6.3)
    FS2 = G.score_FaceSet(cn.wrapped)
    P2 = rng.normal(size=(150, 3)) * 5 + [0, 0, 6.3]
    for F in FS2.faces:
        d2, _, _ = FS2.face_distance(F, P2)
        for i in range(len(P2)):
            e = abs(d2[i] - _brep_dist(P2[i], F.face))
            worst = max(worst, e)
            ok &= e < 1e-5
    check("spindle_torus_and_cone_apex_vs_BRepExtrema", ok, f"max err {worst:.2e}")


# ---------------------------------------------------------------------------------------------
def test_concentric_spheres():
    """Mesh of a sphere R, result sphere R+dR: d_vert = dR and H(R,T) = dR."""
    from build123d import Sphere
    R, dR = 12.345, 0.0377
    with tempfile.TemporaryDirectory() as td:
        SF.score_make_case(Sphere(R), td, 0.005, 0.3)
        r = score.score_case(Sphere(R + dR), td, n_area=6000)
    e1 = abs(r["d_vert_max"] - dR)
    e2 = abs(r["h_rt_max"] - dR)
    e3 = abs(r["rms_rt"] - dR)
    pe = r["param_err_max"].get("radius_abs", 0)
    check("concentric_spheres_dvert_and_H_equal_dR", e1 < 2e-6 and e2 < 1e-9 and e3 < 1e-9 and abs(pe - dR) < 1e-12,
          f"d_vert {r['d_vert_max']:.7f}, H {r['h_rt_max']:.9f}, rms {r['rms_rt']:.9f}, |dR| {pe:.6f}")


def test_offset_planes():
    """Square face at z=delta against the same square at z=0: every sample at exactly delta."""
    from build123d import Rectangle, Pos
    delta = 0.0123
    a = Rectangle(20.7, 13.3).face()
    b = (Pos(0, 0, delta) * Rectangle(20.7, 13.3)).face()
    TA = G.score_FaceSet(a.wrapped)
    TA.sample(n_area=500)
    TB = G.score_FaceSet(b.wrapped)
    smp = TB.sample(n_area=3000)
    d, _, _, _ = TA.query(smp["P"])
    area = smp["kind"] == 0
    rms = math.sqrt(np.sum(smp["w"][area] * d[area] ** 2) / smp["w"][area].sum())
    check("offset_planes_H_and_RMS_equal_delta", abs(d.max() - delta) < 1e-12 and abs(rms - delta) < 1e-12
          and abs(d.min() - delta) < 1e-12, f"H {d.max():.12f}, RMS {rms:.12f}")


def test_identity_scores_perfect():
    from build123d import Box, Cylinder, Pos, fillet, Axis
    p = Box(41.37, 27.13, 9.71) - Pos(-9.2, 0, 0) * Cylinder(3.137, 20)
    p = fillet(p.edges().filter_by(Axis.Z), 2.3)
    with tempfile.TemporaryDirectory() as td:
        SF.score_make_case(p, td, 0.01, 0.5)
        r = score.score_case(p, td, n_area=8000)
    ok = (r["d_vert_max"] < 1e-5 and r["h_rt_max"] < 1e-9 and r["q"] == 1.0 and r["q_E"] == 1.0
          and r["recovered"] == r["truth_faces"] and r["sag_excess_max"] == 0 and r["r2m_excess_max"] == 0
          and r["valid"] and r["closed"] and r["micro_edges"] == 0 and r["slit_faces"] == 0
          and r["chordal_seams"] == 0 and r["excess_by_class"] == {"plane": 0, "cylinder": 0})
    check("result_equal_to_truth_scores_perfect", ok,
          f"d_vert {r['d_vert_max']:.2e} (b_v {r['b_v']:.1e}), H_RT {r['h_rt_max']:.1e}, q {r['q']}, "
          f"recovered {r['recovered']}/{r['truth_faces']}")


def test_matching_logic_split_and_merge():
    """Two-face toys: a result whose top is split in two (over-segmentation, excess 1) and a result
    that merges a truth split back (a merge: purity 0.5, one truth face missing)."""
    from build123d import Box, Plane, split, Keep
    box = Box(20.3, 10.7, 5.9)
    halves = split(box, Plane.YZ, keep=Keep.BOTH)
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse
    # result: the box with its top and bottom split at x=0 (fuse of halves without unify)
    fz = BRepAlgoAPI_Fuse(halves.solids()[0].wrapped, halves.solids()[1].wrapped)
    fz.Build()
    split_box = fz.Shape()
    with tempfile.TemporaryDirectory() as td:
        SF.score_make_case(box, td, 0.01, 0.5)
        r1 = score.score_case(split_box, td, n_area=4000)
    # split box: 10 faces (top, bottom, front, back split) vs 6
    ok1 = (r1["faces_total"] == 10 and r1["excess_by_class"]["plane"] == 4 and r1["recovered"] == 2
           and r1["merges"] == 0 and r1["d_vert_max"] < 1e-5)
    with tempfile.TemporaryDirectory() as td:
        SF.score_make_case(split_box, td, 0.01, 0.5)
        r2 = score.score_case(box, td, n_area=4000)
    ok2 = (r2["merges"] == 4 and r2["confusion"].get("plane->missing", 0) == 4 and r2["recovered"] == 2
           and abs(r2["q"] - 0.6) < 1e-12)
    check("matching_split_counts_excess", ok1, f"faces {r1['faces_total']} excess {r1['excess_by_class']} "
          f"recovered {r1['recovered']} merges {r1['merges']}")
    check("matching_merge_counts_purity_and_missing", ok2, f"merges {r2['merges']} conf {r2['confusion']} "
          f"recovered {r2['recovered']} q {r2['q']}")


def test_seam_edges_counted_once():
    from build123d import Cylinder
    with tempfile.TemporaryDirectory() as td:
        c = Cylinder(4.1, 7.3)
        SF.score_make_case(c, td, 0.01, 0.5)
        r = score.score_case(c, td, n_area=3000)
    check("seam_edge_once_and_not_free", r["edges_total"] == 3 and r["free_edges"] == 0 and r["closed"]
          and r["slit_faces"] == 0, f"edges {r['edges_total']} free {r['free_edges']}")


def test_mesh_readers_agree():
    from build123d import Box, Cylinder, Pos
    shp = Box(10.3, 7.1, 4.4) - Pos(1, 1, 0) * Cylinder(2.1, 10)
    tris = SF.score_tessellate(shp.wrapped, 0.05, 0.5).astype(np.float32).astype(np.float64)
    with tempfile.TemporaryDirectory() as td:
        SF.score_write_stl(tris, os.path.join(td, "a.stl"))
        with open(os.path.join(td, "b.stl"), "w") as fh:
            fh.write("solid x\n")
            for t in tris:
                fh.write(" facet normal 0 0 0\n  outer loop\n")
                for v in t:
                    fh.write(f"   vertex {v[0]:.9e} {v[1]:.9e} {v[2]:.9e}\n")
                fh.write("  endloop\n endfacet\n")
            fh.write("endsolid x\n")
        V, inv = np.unique(tris.reshape(-1, 3), axis=0, return_inverse=True)
        Fi = inv.reshape(-1, 3)
        with open(os.path.join(td, "c.obj"), "w") as fh:
            for v in V:
                fh.write(f"v {v[0]:.17g} {v[1]:.17g} {v[2]:.17g}\n")
            for f in Fi:
                fh.write(f"f {f[0] + 1} {f[1] + 1} {f[2] + 1}\n")
        # 3MF: object at the origin, build item translated by (5, -3, 2), unit millimeter
        model = ['<?xml version="1.0" encoding="UTF-8"?>',
                 '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
                 '<resources><object id="1" type="model"><mesh><vertices>']
        model += [f'<vertex x="{v[0] - 5:.17g}" y="{v[1] + 3:.17g}" z="{v[2] - 2:.17g}"/>' for v in V]
        model += ['</vertices><triangles>']
        model += [f'<triangle v1="{f[0]}" v2="{f[1]}" v3="{f[2]}"/>' for f in Fi]
        model += ['</triangles></mesh></object></resources>',
                  '<build><item objectid="1" transform="1 0 0 0 1 0 0 0 1 5 -3 2"/></build></model>']
        with zipfile.ZipFile(os.path.join(td, "d.3mf"), "w") as z:
            z.writestr("_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="r0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>')
            z.writestr("3D/3dmodel.model", "\n".join(model))
        out = [score.score_read_mesh(os.path.join(td, n))[2] for n in ("a.stl", "b.stl", "c.obj", "d.3mf")]
    errs = [np.abs(o - tris).max() for o in out]
    check("mesh_readers_stl_bin_ascii_obj_3mf_agree", all(e < 1e-9 for e in errs[:3]) and errs[3] < 1e-12 + 1e-9,
          "max err " + ", ".join(f"{e:.1e}" for e in errs))


def score_soup_shape(tris):
    """Sewn solid with one planar face per triangle (a faceted 'result')."""
    from OCP.BRepBuilderAPI import (BRepBuilderAPI_MakePolygon, BRepBuilderAPI_MakeFace,
                                    BRepBuilderAPI_Sewing, BRepBuilderAPI_MakeSolid)
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopAbs import TopAbs_SHELL
    from OCP.TopoDS import TopoDS
    sew = BRepBuilderAPI_Sewing(1e-6)
    for tr in tris:
        mp = BRepBuilderAPI_MakePolygon(gp_Pnt(*tr[0]), gp_Pnt(*tr[1]), gp_Pnt(*tr[2]), True)
        sew.Add(BRepBuilderAPI_MakeFace(mp.Wire(), True).Face())
    sew.Perform()
    ex = TopExp_Explorer(sew.SewedShape(), TopAbs_SHELL)
    return BRepBuilderAPI_MakeSolid(TopoDS.Shell_s(ex.Current())).Solid()


def test_faceted_faceset_equals_trimesh():
    """Two independent exact paths must agree: B-rep faces of a faceted body (closed-form plane
    foot + classifier + boundary) and point-to-triangle on the same triangles."""
    from build123d import Box, Cylinder, Pos
    shp = Box(20.3, 14.1, 6.6) - Pos(3, 2, 0) * Cylinder(3.3, 10)
    tris = SF.score_tessellate(shp.wrapped, 0.05, 0.4).astype(np.float32).astype(np.float64)
    soup = score_soup_shape(tris)
    FS = G.score_FaceSet(soup)
    FS.sample(n_area=3000)
    V, inv = np.unique(tris.reshape(-1, 3), axis=0, return_inverse=True)
    TM = G.score_TriMesh(V, inv.reshape(-1, 3))
    rng = np.random.default_rng(9)
    P = np.r_[rng.normal(size=(3000, 3)) * 12, tris[rng.integers(0, len(tris), 2000)].mean(1)
              + rng.normal(size=(2000, 3)) * 0.05]
    d1, _, _, _ = FS.query(P)
    d2, _, _ = TM.query(P)
    err = np.abs(d1 - d2).max()
    check("faceted_faceset_equals_trimesh", len(FS.faces) == len(tris) and err < 1e-9,
          f"{len(FS.faces)} faces, max |faceset - trimesh| {err:.2e}")


def test_polygon_path_equals_classifier():
    """The exact even-odd path for big line-bounded planar faces agrees with
    BRepClass_FaceClassifier (points within 1e-9 of an edge excluded: either answer is right
    there, the boundary fallback makes the distance continuous)."""
    from build123d import Box, Pos, Rot, Polygon, extrude
    rng = np.random.default_rng(10)
    pts = [(math.cos(t) * (10 + 3 * math.sin(5 * t)), math.sin(t) * (10 + 3 * math.sin(5 * t)))
           for t in np.linspace(0, 2 * math.pi, 41)[:-1]]
    hole = [(1.3 + 2 * math.cos(t), -0.7 + 2.6 * math.sin(t)) for t in np.linspace(0, 2 * math.pi, 13)[:-1]]
    body = extrude(Polygon(*pts, align=None), 4.4) - extrude(Polygon(*hole, align=None), 10)
    body = Pos(31.0, -7.0, 400.0) * Rot(13, 27, -61) * body
    FS = G.score_FaceSet(body.wrapped)
    FS.sample(n_area=3000)
    T = FS._tables()
    n_poly = int(T["poly_ok"].sum())
    ok = n_poly >= 2
    mism = 0
    tested = 0
    for F in FS.faces:
        if not T["poly_ok"][F.idx]:
            continue
        u0, u1, v0, v1 = F.uvb
        uv = np.column_stack([rng.uniform(u0 - 1, u1 + 1, 4000), rng.uniform(v0 - 1, v1 + 1, 4000)])
        O, X, Y, _ = F.frame
        P3 = O + uv[:, :1] * X + uv[:, 1:] * Y
        dB, _ = FS.boundary_pairs(P3, np.full(len(P3), F.idx))
        far = dB > 1e-9
        fast = FS._inside_polygon(np.full(len(uv), F.idx), uv[:, 0], uv[:, 1])
        slow = np.array([FS._inside(F, a, b) for a, b in uv])
        mism += int((fast != slow)[far].sum())
        tested += int(far.sum())
    # distances with the polygon path on vs forced off agree exactly
    P = FS.lo_all + rng.random((4000, 3)) * (FS.hi_all - FS.lo_all)
    d1, _, _, _ = FS.query(P)
    FS2 = G.score_FaceSet(body.wrapped)
    FS2.POLY_MIN = 10 ** 9
    FS2.sample(n_area=3000)
    d2, _, _, _ = FS2.query(P)
    err = np.abs(d1 - d2).max()
    check("polygon_path_equals_classifier", ok and mism == 0 and err < 1e-12,
          f"{n_poly} polygon faces, {tested} points, {mism} mismatches, max |d_poly - d_classifier| {err:.1e}")


# ---------------------------------------------------------------------------------------------
# Polygon path on faceted results (2026-11-21 scorer fix). The old even-odd RAY test missed or
# doubled a crossing whenever the ray ran through a boundary corner whose two edges' ends differ
# by an ulp (ad.Value(t1) of one line vs ad.Value(t0) of the next). On a faceted result every
# mesh vertex sits on the level of other face corners, so d_vert read the distance to a
# neighbour's edge for vertices lying IN a big merged plane: 1.13 to 2.90 mm on thingi-76192,
# -84914, -908189, -70043, -161461 where OCCT says 0.

def _lattice_face(z=3.4, origin=(0.37, -1.21), reverse=False, hole_same_way=False):
    """A >8-edge planar face on an axis-aligned frame (so a point's v is bit-identical to the v
    of the corners on its level, as on a faceted result): collinear split edges along the
    bottom and left side, diagonals, crenellations, and a hole with corners on the same levels."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakePolygon
    from OCP.gp import gp_Pln

    xs = [1.3 + 0.7 * k + 0.0137 * k * k for k in range(9)]
    ys = [-0.35 + 0.6 * k + 0.0291 * k * k for k in range(9)]
    outer = [(0, 0), (2, 0), (4, 0), (8, 0), (8, 2), (8, 3), (6, 5), (6, 6), (7, 7), (7, 8), (5, 8),
             (5, 6), (4, 6), (3, 8), (2, 7), (1, 8), (0, 8), (0, 6), (1, 5), (0, 3), (0, 2)]
    hole = [(2, 2), (2, 4), (3, 3), (4, 4), (4, 2), (3, 2)]     # clockwise: a proper hole
    if hole_same_way:
        hole = hole[::-1]

    def wire(ij):
        mp = BRepBuilderAPI_MakePolygon()
        for i, j in ij:
            mp.Add(gp_Pnt(xs[i], ys[j], z))
        mp.Close()
        return mp.Wire()

    ax = gp_Ax3(gp_Pnt(origin[0], origin[1], z), gp_Dir(0, 0, 1), gp_Dir(1, 0, 0))
    mf = BRepBuilderAPI_MakeFace(gp_Pln(ax), wire(outer), True)
    mf.Add(wire(hole))
    face = mf.Face()
    if reverse:
        from OCP.TopoDS import TopoDS
        face = TopoDS.Face_s(face.Reversed())
    corners = [(xs[i], ys[j]) for i, j in outer + hole]
    return face, xs, ys, corners


def _level_points(xs, ys, corners, z, n=397):
    """Points on every corner level (rays through corners and along collinear edges) plus the
    corners themselves."""
    levels = sorted({y for _, y in corners})
    uu = np.linspace(min(xs) - 0.5, max(xs) + 0.5, n)
    return np.array([[x, y, z] for y in levels for x in uu] + [[x, y, z] for x, y in corners])


def _poly_vs_classifier(face, P3):
    from OCP.BRepClass import BRepClass_FaceClassifier
    from OCP.TopAbs import TopAbs_IN
    from OCP.gp import gp_Pnt2d
    FS = G.score_FaceSet(face)
    T = FS._tables()
    F = FS.faces[0]
    O, X, Y, _ = F.frame
    u, v = (P3 - O) @ X, (P3 - O) @ Y
    dB, _ = FS.boundary_pairs(P3, np.zeros(len(P3), dtype=np.int64))
    far = dB > 1e-9
    fast = FS._inside_polygon(np.zeros(len(P3), dtype=np.int64), u, v)
    slow = np.array([BRepClass_FaceClassifier(face, gp_Pnt2d(a, b), 1e-9).State() == TopAbs_IN
                     for a, b in zip(u, v)])
    return FS, bool(T["poly_ok"][0]), len(F.bedges), int((fast != slow)[far].sum()), int(far.sum()), int(slow[far].sum())


def test_polygon_rays_through_corners_and_collinear_edges():
    """Every point on the level of a boundary corner (ray through a corner, ray along a
    collinear edge, hole corners) classifies as BRepClass_FaceClassifier does."""
    face, xs, ys, corners = _lattice_face()
    P3 = _level_points(xs, ys, corners, 3.4)
    _, poly, ne, mism, n, nin = _poly_vs_classifier(face, P3)
    check("polygon_rays_through_corners_and_collinear_edges", poly and ne > 8 and nin > 100 and mism == 0,
          f"poly path {poly}, {ne} edges, {n} points off the boundary ({nin} inside), {mism} mismatches")


def test_polygon_corner_level_distance_vs_brepextrema():
    """d of points 1e-3 above the corner levels against BRepExtrema (vertex to face): inside the
    face it is the height, outside the distance to the boundary (the d_vert false positive)."""
    face, xs, ys, corners = _lattice_face()
    P3 = _level_points(xs, ys, corners, 3.4, n=97) + np.array([0, 0, 1e-3])
    FS = G.score_FaceSet(face)
    FS.sample(n_area=2000)
    d, _, _, _ = FS.query(P3)
    ref = np.array([_brep_dist(p, face) for p in P3])
    err = float(np.abs(d - ref).max())
    nin = int((ref < 1e-3 + 1e-12).sum())
    check("polygon_corner_level_distance_vs_brepextrema", err < 1e-9 and nin > 50,
          f"{len(P3)} points ({nin} over the face), max |d - BRepExtrema| {err:.1e}")


def test_polygon_orientation_independent():
    """Winding parity: a REVERSED face and a hole wound the same way as the outer wire classify
    like the classifier on a proper face (guard for the winding-number rewrite)."""
    ok, det = True, []
    face0, xs, ys, corners = _lattice_face()
    P3 = _level_points(xs, ys, corners, 3.4, n=131)
    _, _, _, _, _, nin0 = _poly_vs_classifier(face0, P3)
    for kw in ({"reverse": True}, {"hole_same_way": True}):
        face, *_ = _lattice_face(**kw)
        FS = G.score_FaceSet(face)
        F = FS.faces[0]
        O, X, Y, _ = F.frame
        u, v = (P3 - O) @ X, (P3 - O) @ Y
        dB, _ = FS.boundary_pairs(P3, np.zeros(len(P3), dtype=np.int64))
        far = dB > 1e-9
        fast = FS._inside_polygon(np.zeros(len(P3), dtype=np.int64), u, v)
        n_in = int(fast[far].sum())
        ok &= n_in == nin0
        det.append(f"{list(kw)[0]}: {n_in} inside (proper face {nin0})")
    check("polygon_orientation_independent", ok, "; ".join(det))


def test_unified_faceted_result_has_zero_d_vert():
    """End to end, the way d_vert meets a faceted import: tessellate a crenellated, holed prism
    (diagonal and collinear boundary edges), split every triangle 1-to-4 twice so mesh vertices
    sit INSIDE the planes on the levels of boundary corners (float32 makes them bit-equal), sew
    one face per triangle, merge coplanar faces (UnifySameDomain, collinear edges kept), and
    measure the mesh's OWN vertices. Every vertex lies on the result, so d_vert must be 0.
    A guard for the rewrite (the old ray test happened to pass it too); the three tests above
    are the ones that were RED before the fix."""
    from build123d import Polygon, Pos, extrude
    from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
    xs = [1.3 + 0.7 * k for k in range(9)]
    ys = [-0.35 + 0.6 * k for k in range(9)]
    outer = [(0, 0), (2, 1), (4, 0), (5, 2), (8, 1), (7, 4), (8, 7), (5, 6), (4, 8), (3, 6), (0, 8),
             (1, 4)]
    hole = [(2, 2), (3, 3), (4, 2), (5, 4), (3, 5), (2, 4)]
    P = lambda ij: [(xs[i], ys[j]) for i, j in ij]
    shp = extrude(Polygon(*P(outer), align=None), 2.4) - extrude(Polygon(*P(hole), align=None), 10)
    shp = Pos(31.0, -7.0, 3.4) * shp
    tris = SF.score_tessellate(shp.wrapped, 0.05, 0.4)
    for _ in range(2):
        a, b, c = tris[:, 0], tris[:, 1], tris[:, 2]
        ab, bc, ca = (a + b) / 2, (b + c) / 2, (c + a) / 2
        tris = np.concatenate([np.stack(t, 1) for t in ((a, ab, ca), (ab, b, bc), (ca, bc, c), (ab, bc, ca))])
    tris = tris.astype(np.float32).astype(np.float64)
    soup = score_soup_shape(tris)
    un = ShapeUpgrade_UnifySameDomain(soup, False, True, False)   # keep collinear edge splits
    un.Build()
    res = un.Shape()
    V = np.unique(tris.reshape(-1, 3), axis=0)
    FS = G.score_FaceSet(res)
    FS.sample(n_area=3000)
    T = FS._tables()
    d, _, _, _ = FS.query(V)
    big = int(T["poly_ok"].sum())
    check("unified_faceted_result_has_zero_d_vert", big >= 3 and float(d.max()) < 1e-9,
          f"{len(FS.faces)} faces ({big} on the polygon path), {len(V)} vertices, d_vert max {float(d.max()):.1e}, "
          f"{int((d > 1e-9).sum())} over 1e-9")


def test_bspline_face_vs_dense_bruteforce():
    """B-spline faces against an oracle that shares no code with OCCT's Extrema: a dense UV grid
    of exact surface points (inside the face), refined. The scorer must never be above the brute
    minimum (it would have missed a closer point) and never below it by more than the grid's
    resolution (it cannot invent a closer point)."""
    from build123d import loft, Circle, Ellipse, Pos, Rot
    shp = Rot(11, 23, 5) * loft([Circle(4.0), Pos(0, 0, 5) * Ellipse(6.0, 3.5), Pos(1, 0, 10) * Circle(3.0)])
    FS = G.score_FaceSet(shp.wrapped)
    F = [f for f in FS.faces if f.kind == "bspline"][0]
    u0, u1, v0, v1 = F.uvb
    n = 500
    U, V = np.meshgrid(np.linspace(u0, u1, n), np.linspace(v0, v1, n))
    S = G.score_eval_uv(F, U.ravel(), V.ravel())
    spacing = max(np.linalg.norm(np.diff(S.reshape(n, n, 3), axis=0), axis=2).max(),
                  np.linalg.norm(np.diff(S.reshape(n, n, 3), axis=1), axis=2).max())
    from scipy.spatial import cKDTree
    tree = cKDTree(S)
    rng = np.random.default_rng(11)
    P = np.r_[S[rng.integers(0, len(S), 300)] + rng.normal(0, 0.3, (300, 3)), F.centroid + rng.normal(0, 5, (300, 3))]
    d, _, _ = FS.face_distance(F, P)
    db, _ = tree.query(P)
    above = (d - db).max()        # > 0 would mean a missed closer point
    below = (db - d).max()        # bounded by the grid: brute is an upper bound
    check("bspline_face_vs_dense_bruteforce", above < 1e-9 and below <= spacing,
          f"max(scorer - brute) {above:.1e}, max(brute - scorer) {below:.1e} (grid spacing {spacing:.1e})")


def test_local_sagitta_excess_vs_brute():
    """min over facets of (dist - s_f) (the 'nearest facets' bound) against brute force."""
    rng = np.random.default_rng(12)
    V = rng.normal(size=(3000, 3)) * 10
    F = np.arange(3000).reshape(-1, 3)
    V[F[:50, 1]] = V[F[:50, 0]] + rng.normal(size=(50, 3)) * 60     # some huge triangles
    TM = G.score_TriMesh(V, F)
    off = rng.uniform(0, 2, len(F))
    P = rng.normal(size=(2000, 3)) * 12
    d, tri, _ = TM.query(P)
    got = TM.query_offset(P, off, d - off[tri])
    A, B, C = V[F[:, 0]], V[F[:, 1]], V[F[:, 2]]
    err = 0.0
    for i in range(0, 2000, 4):
        q, _ = G.score_closest_point_triangle(P[i][None], A, B, C)
        err = max(err, abs((np.linalg.norm(q - P[i], axis=1) - off).min() - got[i]))
    check("local_sagitta_excess_vs_brute_force", err < 1e-12, f"max err {err:.1e}")


def test_mesh_sagitta_covers_sphere_and_stays_tight_on_strips():
    """s(f) from the mesh's own curvature: on a BRepMesh sphere it covers every facet's exact
    centroid depth; on a cylinder's rim-to-rim strips it stays near the circumferential chord
    sagitta (no allowance along the axis, where a bulge would hide)."""
    from build123d import Sphere, Cylinder
    R = 13.7
    tris = SF.score_tessellate(Sphere(R).wrapped, 0.01, 0.35).astype(np.float32).astype(float)
    V, inv = np.unique(tris.reshape(-1, 3), axis=0, return_inverse=True)
    s1 = score.score_mesh_sagitta(V, inv.reshape(-1, 3))
    dep = R - np.linalg.norm(tris.mean(1), axis=1)
    cover = (dep - s1).max()
    Rc, h = 9.37, 23.1
    tris = SF.score_tessellate(Cylinder(Rc, h).wrapped, 0.01, 0.5).astype(np.float32).astype(float)
    V, inv = np.unique(tris.reshape(-1, 3), axis=0, return_inverse=True)
    s2 = score.score_mesh_sagitta(V, inv.reshape(-1, 3))
    nz = np.cross(tris[:, 1] - tris[:, 0], tris[:, 2] - tris[:, 0])
    side = np.abs(nz[:, 2]) < 0.1 * np.linalg.norm(nz, axis=1)                   # lateral facets
    xy = tris[side][:, :, :2]
    w = max(np.linalg.norm(xy[:, i] - xy[:, j], axis=1).max() for i, j in ((0, 1), (1, 2), (0, 2)))
    chord = Rc - math.sqrt(Rc ** 2 - (w / 2) ** 2)          # largest circumferential chord sagitta
    ratio = s2[side].max() / chord
    check("mesh_sagitta_covers_sphere_tight_on_strips", cover <= 1e-9 and ratio < 10.0 and s2[side].max() < 0.01 * h * h / (8 * Rc),
          f"sphere max(depth - s) {cover:.1e}; strips max s / max chord sagitta {ratio:.2f}, s max {s2[side].max():.3g} "
          f"(an axial allowance would be ~{h * h / (8 * Rc):.1f})")


def test_cone_census():
    """E5 (recognition round 2): coneFabricated / coneOnCylTorus. A truth cone scores 0 / 0, the
    same cone tilted 2 degrees 1 / 0, a cone where the truth has a cylinder 1 / 1."""
    from build123d import Cone, Cylinder, Pos, Rot

    def census(truth, result):
        bb = truth.bounding_box()
        D = float(math.dist((bb.min.X, bb.min.Y, bb.min.Z), (bb.max.X, bb.max.Y, bb.max.Z)))
        TS = G.score_FaceSet(truth.wrapped, scale=D)
        RS = G.score_FaceSet(result.wrapped, scale=D)
        canon = score.score_canonical_truth(TS, D)
        out = score.score_cone_census(RS, TS, canon, max(1e-3, 2e-5 * D))
        return out["coneFabricated"], out["coneOnCylTorus"]

    cone = Pos(3, -2, 1) * Cone(9.6, 6.0, 4.0, arc_size=90)
    tilted = Pos(3, -2, 1) * Rot(2, 0, 0) * Cone(9.6, 6.0, 4.0, arc_size=90)
    same, tilt = census(cone, cone), census(cone, tilted)
    on_cyl = census(Pos(3, -2, 1) * Cylinder(8.0, 4.0, arc_size=90), Pos(3, -2, 1) * Cone(8.2, 7.8, 4.0, arc_size=90))
    check("cone_census_truth_cone_is_0_0", same == (0, 0), str(same))
    check("cone_census_tilted_cone_is_fabricated", tilt == (1, 0), str(tilt))
    check("cone_census_cone_on_a_cylinder_is_1_1", on_cyl == (1, 1), str(on_cyl))


if __name__ == "__main__":
    for fn in [test_point_triangle_voronoi_regions, test_point_triangle_random_and_degenerate,
               test_trimesh_stop_rule_vs_brute, test_closed_form_vs_geomapi_untrimmed,
               test_face_distance_vs_brepextrema, test_faceset_query_vs_brepextrema_shape,
               test_located_face_trap, test_periodic_uv_past_two_pi, test_spindle_torus_and_cone_apex,
               test_concentric_spheres, test_offset_planes, test_identity_scores_perfect,
               test_matching_logic_split_and_merge, test_seam_edges_counted_once, test_mesh_readers_agree,
               test_faceted_faceset_equals_trimesh, test_polygon_path_equals_classifier,
               test_polygon_rays_through_corners_and_collinear_edges,
               test_polygon_corner_level_distance_vs_brepextrema, test_polygon_orientation_independent,
               test_unified_faceted_result_has_zero_d_vert,
               test_bspline_face_vs_dense_bruteforce, test_local_sagitta_excess_vs_brute,
               test_mesh_sagitta_covers_sphere_and_stays_tight_on_strips, test_cone_census]:
        run(fn)
    nf = sum(1 for _, ok in RESULTS if not ok)
    print(f"{len(RESULTS) - nf}/{len(RESULTS)} PASS")
    sys.exit(1 if nf else 0)
