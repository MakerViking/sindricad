"""M1a scorer: measure an import result against its mesh (and, for kind A, its exact truth).

    python tools/mesh_eval/score.py <result.brep> <case_dir>      -> one JSON line, exit 0

Measurement only: no thresholds are applied here (they live in the ratchet).  Raw OCP + numpy +
scipy + the standard library only; this file must never import ``builder`` or any product module.

Metric definitions (plan 4.3, spec "score.py"):

* ``d_vert_max/rms``: every (unique) mesh vertex to the RESULT, exact projection (score_geom).
* ``sag_dev_max``: per mesh facet, the result's deviation at the facet centroid (exact).
  ``sag_excess_max`` = max(0, dev - s_preset) with s_preset the preset's linear deflection (relative
  presets: linear x mesh bbox diagonal, an upper bound of BRepMesh's per-face value).
  ``sag_geom_excess_max`` = max(0, dev - s_geom(f)) with s_geom the facet's own chord sagitta
  against the curvature of the result face it projects to (plan G5; usable without a preset).
* ``r2m_max/rms``: exact points on every result face (area samples evaluated on the exact
  surface, edge samples on the exact curves, vertices) to the MESH, exact point-to-triangle.
  ``r2m_excess_max`` subtracts s_preset, ``r2m_geom_excess_max`` subtracts s_geom of the nearest
  facet.
* validity: ``valid``, ``invalid_faces``, ``si_faults`` (BRepAlgoAPI_Check, capped by face count),
  ``free_edges``, ``nonmanifold_edges``, ``closed``, ``solids``, ``shells``, ``tol_max``,
  ``slit_faces`` (own 2D/topological slit test: an edge used twice in a face that is not a seam, or
  two collinear overlapping line edges in one face), ``small_faces`` (area < b_v x perimeter).
* faces: ``faces_total``, ``counts``; with a truth: ``truth_faces``, ``q``, ``confusion``,
  ``confusion_area``, ``recovered``, ``recovery_rate``, ``merges``, ``param_err`` (+ ``param_err_max``),
  ``excess_by_class``, ``h_rt_max``, ``rms_rt``, ``eps_mesh`` (H(M,T) over mesh vertices, facet
  centroids and truth samples), ``rms_mt``, ``rho``. Truth types are canonicalised by this file's
  own GeomConvert/ShapeCustom pass; result types are taken as they are (a B-spline that happens to
  be a cylinder is not an editable cylinder, so it reads cylinder->bspline).
* edges: ``edges_total``, ``edge_counts``, ``q_E``, ``micro_edges`` (shorter than 1e-3 x D and not
  present in the truth), ``chordal_seams`` / ``chordal_seam_len`` (result line edges whose ends lie
  on one curved truth edge).
* ``volume`` is reported for information only. It is a BLIND oracle and never a pass criterion.
"""
from __future__ import annotations

import json
import math
import os
import struct
import sys
import time
import xml.etree.ElementTree as ET
import zipfile

import numpy as np
from scipy.spatial import cKDTree

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import score_geom as G  # noqa: E402

from OCP.BRep import BRep_Builder, BRep_Tool  # noqa: E402
from OCP.BRepAdaptor import BRepAdaptor_Surface  # noqa: E402
from OCP.BRepAlgoAPI import BRepAlgoAPI_Check  # noqa: E402
from OCP.BRepCheck import BRepCheck_Analyzer  # noqa: E402
from OCP.BRepGProp import BRepGProp  # noqa: E402
from OCP.BRepTools import BRepTools  # noqa: E402
from OCP.GProp import GProp_GProps  # noqa: E402
from OCP.GeomAdaptor import GeomAdaptor_Surface  # noqa: E402
from OCP.GeomConvert import GeomConvert_SurfToAnaSurf  # noqa: E402
from OCP.ShapeCustom import ShapeCustom_Surface  # noqa: E402
from OCP.TopAbs import (TopAbs_EDGE, TopAbs_FACE, TopAbs_SHELL, TopAbs_SOLID,  # noqa: E402
                        TopAbs_VERTEX)
from OCP.TopExp import TopExp_Explorer  # noqa: E402
from OCP.TopoDS import TopoDS, TopoDS_Shape  # noqa: E402

SCORER_VERSION = "m1a-2"  # m1a-2: polygon path is a winding number over pcurve ends (ray-parity false positives)
CURVED = ("cylinder", "cone", "sphere", "torus", "bspline", "other")


# ----------------------------------------------------------------------------------------------
# mesh IO (stdlib + numpy; never lib3mf or trimesh)
# ----------------------------------------------------------------------------------------------

def score_read_stl(path):
    data = open(path, "rb").read()
    if len(data) >= 84:
        n = struct.unpack("<I", data[80:84])[0]
        if 84 + 50 * n == len(data):
            rec = np.frombuffer(data[84:84 + 50 * n], dtype=np.dtype(
                [("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")]))
            return rec["v"].astype(np.float64).reshape(-1, 3, 3)
    txt = data.decode("ascii", "replace")
    vs = []
    for line in txt.splitlines():
        s = line.strip().split()
        if len(s) == 4 and s[0].lower() == "vertex":
            vs.append([float(s[1]), float(s[2]), float(s[3])])
    v = np.array(vs, dtype=np.float64)
    return v[: len(v) // 3 * 3].reshape(-1, 3, 3)


def score_read_obj(path):
    vs, tris = [], []
    for line in open(path, "r", errors="replace"):
        s = line.split()
        if not s:
            continue
        if s[0] == "v":
            vs.append([float(s[1]), float(s[2]), float(s[3])])
        elif s[0] == "f":
            idx = []
            for tok in s[1:]:
                i = int(tok.split("/")[0])
                idx.append(i - 1 if i > 0 else len(vs) + i)
            for j in range(1, len(idx) - 1):
                tris.append([idx[0], idx[j], idx[j + 1]])
    V = np.array(vs, dtype=np.float64)
    return V[np.array(tris, dtype=np.int64)]


_UNITS = {"micron": 1e-3, "millimeter": 1.0, "centimeter": 10.0, "inch": 25.4, "foot": 304.8,
          "meter": 1000.0}


def _m3mf(s):
    if not s:
        return np.eye(4)
    a = [float(x) for x in s.split()]
    M = np.eye(4)
    M[:3, :3] = np.array(a[:9]).reshape(3, 3)   # rows are m0x, m1x, m2x: p' = p @ M
    M[3, :3] = a[9:12]
    return M


def score_read_3mf(path):
    z = zipfile.ZipFile(path)
    names = z.namelist()
    root = None
    if "_rels/.rels" in names:
        rel = ET.fromstring(z.read("_rels/.rels"))
        for r in rel:
            if r.get("Type", "").endswith("/3dmodel"):
                root = r.get("Target", "").lstrip("/")
    if root is None:
        root = next(n for n in names if n.lower().endswith(".model"))
    models = {}

    def load(name):
        if name in models:
            return models[name]
        x = ET.fromstring(z.read(name))
        unit = _UNITS.get(x.get("unit", "millimeter"), 1.0)
        objs = {}
        for el in x.iter():
            if el.tag.split("}")[-1] != "object":
                continue
            oid = el.get("id")
            mesh, comps = None, []
            for ch in el:
                t = ch.tag.split("}")[-1]
                if t == "mesh":
                    V, T = [], []
                    for sub in ch:
                        st = sub.tag.split("}")[-1]
                        if st == "vertices":
                            V = [[float(v.get("x")), float(v.get("y")), float(v.get("z"))] for v in sub]
                        elif st == "triangles":
                            T = [[int(t.get("v1")), int(t.get("v2")), int(t.get("v3"))] for t in sub]
                    mesh = (np.array(V, dtype=float).reshape(-1, 3), np.array(T, dtype=np.int64).reshape(-1, 3))
                elif t == "components":
                    for c in ch:
                        path_attr = next((v for k, v in c.attrib.items() if k.split("}")[-1] == "path"), None)
                        comps.append((c.get("objectid"), _m3mf(c.get("transform")),
                                      path_attr.lstrip("/") if path_attr else name))
            objs[oid] = (mesh, comps)
        build = []
        for el in x.iter():
            if el.tag.split("}")[-1] == "item":
                path_attr = next((v for k, v in el.attrib.items() if k.split("}")[-1] == "path"), None)
                build.append((el.get("objectid"), _m3mf(el.get("transform")),
                              path_attr.lstrip("/") if path_attr else name))
        models[name] = (objs, build, unit)
        return models[name]

    out = []

    def emit(model, oid, M, depth=0):
        objs, _, unit = load(model)
        mesh, comps = objs[oid]
        if mesh is not None and len(mesh[1]):
            V, T = mesh
            Vh = np.c_[V, np.ones(len(V))] @ M
            out.append(Vh[:, :3][T] * unit)
        for cid, CM, cpath in comps:
            if depth < 16:
                emit(cpath, cid, CM @ M, depth + 1)

    _, build, _ = load(root)
    for oid, M, mp in build:
        emit(mp, oid, M)
    return np.concatenate(out) if out else np.zeros((0, 3, 3))


def score_read_mesh(path):
    """Triangles (n,3,3) float64 -> (V unique vertices, F faces, tris)."""
    ext = os.path.splitext(path)[1].lower()
    if ext == ".stl":
        tris = score_read_stl(path)
    elif ext == ".obj":
        tris = score_read_obj(path)
    elif ext == ".3mf":
        tris = score_read_3mf(path)
    else:
        raise ValueError(f"unknown mesh format {ext}")
    flat = tris.reshape(-1, 3)
    V, inv = np.unique(flat, axis=0, return_inverse=True)
    F = inv.reshape(-1, 3)
    return V, F, tris


def score_mesh_topology(F):
    e = np.sort(np.concatenate([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]]), axis=1)
    _, cnt = np.unique(e, axis=0, return_counts=True)
    return {"mesh_boundary_edges": int((cnt == 1).sum()), "mesh_nonmanifold_edges": int((cnt > 2).sum()),
            "mesh_closed": bool((cnt == 2).all())}


def score_find_mesh(case_dir):
    for n in ("mesh.stl", "mesh.3mf", "mesh.obj"):
        p = os.path.join(case_dir, n)
        if os.path.exists(p):
            return p
    for n in sorted(os.listdir(case_dir)):
        if os.path.splitext(n)[1].lower() in (".stl", ".3mf", ".obj"):
            return os.path.join(case_dir, n)
    raise FileNotFoundError(f"no mesh in {case_dir}")


def score_load_shape(x):
    if isinstance(x, TopoDS_Shape):
        return x
    if hasattr(x, "wrapped"):
        return x.wrapped
    s = TopoDS_Shape()
    if not BRepTools.Read_s(s, str(x), BRep_Builder()):
        raise ValueError(f"cannot read {x}")
    return s


# ----------------------------------------------------------------------------------------------
# validity and topology of the result
# ----------------------------------------------------------------------------------------------

def score_count(shape, kind):
    return len(G.score_shape_map(shape, kind)[0])


def score_validity(shape, b_v, si_cap):
    out = {}
    t0 = time.time()
    ana = BRepCheck_Analyzer(shape)
    out["valid"] = bool(ana.IsValid())
    faces, _ = G.score_shape_map(shape, TopAbs_FACE)
    bad = 0
    if not out["valid"] or len(faces) <= 20000:
        for f in faces:
            if not BRepCheck_Analyzer(f).IsValid():
                bad += 1
    out["invalid_faces"] = bad
    out["t_check"] = round(time.time() - t0, 3)
    if len(faces) <= si_cap:
        t1 = time.time()
        try:
            chk = BRepAlgoAPI_Check(shape, True, True)
            out["si_faults"] = 0 if chk.IsValid() else int(chk.Result().Size())
        except Exception as ex:  # report, never crash the measurement
            out["si_faults"] = None
            out["si_error"] = repr(ex)[:200]
        out["t_si"] = round(time.time() - t1, 3)
    else:
        out["si_faults"] = None
    # edge use: count face occurrences per edge (a seam is used twice by ONE face, which is fine)
    edges, emap = G.score_shape_map(shape, TopAbs_EDGE)
    uses = np.zeros(len(edges), dtype=np.int64)
    nfaces_of = [set() for _ in edges]
    for fi, f in enumerate(faces):
        ex = TopExp_Explorer(f, TopAbs_EDGE)
        while ex.More():
            j = emap.FindIndex(ex.Current()) - 1
            uses[j] += 1
            nfaces_of[j].add(fi)
            ex.Next()
    degen = np.array([bool(BRep_Tool.Degenerated_s(TopoDS.Edge_s(e))) for e in edges], dtype=bool)
    out["free_edges"] = int(((uses == 1) & ~degen).sum())
    out["nonmanifold_edges"] = int(((uses > 2) & ~degen).sum())
    out["solids"] = score_count(shape, TopAbs_SOLID)
    out["shells"] = score_count(shape, TopAbs_SHELL)
    shells, _ = G.score_shape_map(shape, TopAbs_SHELL)
    shells_closed = all(BRep_Tool.IsClosed_s(s) for s in shells) if shells else False
    out["closed"] = bool(out["free_edges"] == 0 and out["nonmanifold_edges"] == 0 and shells_closed
                         and out["solids"] >= 1)
    tol = 0.0
    for kind in (TopAbs_VERTEX, TopAbs_EDGE, TopAbs_FACE):
        for s in G.score_shape_map(shape, kind)[0]:
            if kind == TopAbs_VERTEX:
                tol = max(tol, BRep_Tool.Tolerance_s(TopoDS.Vertex_s(s)))
            elif kind == TopAbs_EDGE:
                tol = max(tol, BRep_Tool.Tolerance_s(TopoDS.Edge_s(s)))
            else:
                tol = max(tol, BRep_Tool.Tolerance_s(TopoDS.Face_s(s)))
    out["tol_max"] = tol
    gp = GProp_GProps()
    try:
        BRepGProp.VolumeProperties_s(shape, gp)
        out["volume"] = gp.Mass()
    except Exception:
        out["volume"] = None
    out["inverted"] = bool(out["closed"] and out["volume"] is not None and out["volume"] < 0)
    return out


def score_slits(FS, tol):
    """Faces carrying a slit or a back-track: an edge used twice in one face that is not a seam, or
    two collinear line edges of one face that overlap by more than tol."""
    bad = []
    for F in FS.faces:
        occ = {}
        ex = TopExp_Explorer(F.face, TopAbs_EDGE)
        lst = []
        while ex.More():
            lst.append(TopoDS.Edge_s(ex.Current()))
            ex.Next()
        _, emap = G.score_shape_map(F.face, TopAbs_EDGE)
        for e in lst:
            j = emap.FindIndex(e)
            occ[j] = occ.get(j, 0) + 1
        twice = [j for j, c in occ.items() if c >= 2]
        flag = False
        for j in twice:
            e = TopoDS.Edge_s(emap.FindKey(j))
            if not BRep_Tool.IsClosed_s(e, F.face) and not BRep_Tool.Degenerated_s(e):
                flag = True
                break
        if not flag:
            L = [E for E in F.bedges if E.kind == "line" and E.length > tol]
            if len(L) >= 2:
                A = np.array([E.a for E in L])
                B = np.array([E.b for E in L])
                d = (B - A) / np.linalg.norm(B - A, axis=1)[:, None]
                # sign-normalise the direction, offset = component of A perpendicular to d
                s = np.sign(d[np.arange(len(d)), np.abs(d).argmax(1)])
                d = d * s[:, None]
                off = A - (np.einsum("ij,ij->i", A, d))[:, None] * d
                pairs = cKDTree(off).query_pairs(r=tol, output_type="ndarray")
                for i, j in pairs:
                    if abs(float(d[i] @ d[j])) < 1 - 1e-10:
                        continue
                    # the other segment must lie on the same line
                    if np.linalg.norm(np.cross(A[j] - A[i], d[i])) > tol or \
                       np.linalg.norm(np.cross(B[j] - A[i], d[i])) > tol:
                        continue
                    ti = sorted([0.0, float((B[i] - A[i]) @ d[i])])
                    tj = sorted([float((A[j] - A[i]) @ d[i]), float((B[j] - A[i]) @ d[i])])
                    if min(ti[1], tj[1]) - max(ti[0], tj[0]) > tol:
                        flag = True
                        break
        if flag:
            bad.append(F.idx)
    return bad


# ----------------------------------------------------------------------------------------------
# truth canonicalisation (scorer's own code, never the builder's)
# ----------------------------------------------------------------------------------------------

def score_canonical_truth(FS, D):
    """Canonical type and parameters per truth face. B-spline / other faces go through
    GeomConvert_SurfToAnaSurf (UV clamped to Surface.Bounds) then ShapeCustom_Surface."""
    tol = max(1e-6, 1e-7 * D)
    out = []
    for F in FS.faces:
        rec = {"type": F.kind, "orig_type": F.kind, "frame": F.frame, "par": dict(F.par)}
        if F.kind not in G.ANALYTIC:
            srf = BRep_Tool.Surface_s(F.face)
            u0, u1, v0, v1 = F.uvb
            b = srf.Bounds()
            u0c, u1c = max(u0, b[0]), min(u1, b[1])
            v0c, v1c = max(v0, b[2]), min(v1, b[3])
            ana = None
            try:
                ana = GeomConvert_SurfToAnaSurf(srf).ConvertToAnalytical(tol, u0c, u1c, v0c, v1c)
            except Exception:
                ana = None
            if ana is None:
                try:
                    ana = ShapeCustom_Surface(srf).ConvertToAnalytical(tol, False)
                except Exception:
                    ana = None
            if ana is not None:
                ad = GeomAdaptor_Surface(ana)
                k = G.SURF_KIND.get(ad.GetType(), "other")
                if k in G.ANALYTIC:
                    fr, par = G.score_canon_frame(ad, k)
                    rec.update(type=k, frame=fr, par=par)
        out.append(rec)
    return out


def score_param_err(tk, tr, rr, centroid):
    """Parameter error between truth record tr and result face rr (same analytic type)."""
    O1, X1, Y1, Z1 = tr["frame"]
    O2, X2, Y2, Z2 = rr["frame"]
    ang = math.degrees(math.acos(min(1.0, abs(float(Z1 @ Z2)))))
    e = {"type": tk, "axis_deg": ang}

    def line_dist(p, O, Z):
        w = p - O
        return float(np.linalg.norm(w - (w @ Z) * Z))

    if tk == "plane":
        e["offset"] = abs(float((centroid - O2) @ Z2))
        e.pop("axis_deg")
        e["normal_deg"] = ang
        return e
    p1, p2 = tr["par"], rr["par"]
    if tk == "cylinder":
        foot = O1 + ((centroid - O1) @ Z1) * Z1
        e.update(radius_abs=abs(p1["R"] - p2["R"]), radius_rel=abs(p1["R"] - p2["R"]) / p1["R"],
                 axis_dist=line_dist(foot, O2, Z2))
    elif tk == "sphere":
        e.pop("axis_deg")
        e.update(radius_abs=abs(p1["R"] - p2["R"]), radius_rel=abs(p1["R"] - p2["R"]) / p1["R"],
                 centre_dist=float(np.linalg.norm(O1 - O2)))
    elif tk == "cone":
        a1, a2 = abs(p1["alpha"]), abs(p2["alpha"])

        def rad_at(par, O, Z, p):
            # radius of the cone at the axial position of p
            ap = par["apex"]
            return abs(float((p - ap) @ Z)) * math.tan(abs(par["alpha"]))

        r1 = rad_at(p1, O1, Z1, centroid)
        r2 = rad_at(p2, O2, Z2, centroid)
        e.update(half_angle_deg=abs(math.degrees(a1 - a2)), apex_dist=float(np.linalg.norm(p1["apex"] - p2["apex"])),
                 radius_abs=abs(r1 - r2), radius_rel=abs(r1 - r2) / max(r1, 1e-12))
    elif tk == "torus":
        e.update(major_abs=abs(p1["R"] - p2["R"]), minor_abs=abs(p1["r"] - p2["r"]),
                 radius_abs=max(abs(p1["R"] - p2["R"]), abs(p1["r"] - p2["r"])),
                 radius_rel=abs(p1["r"] - p2["r"]) / p1["r"], centre_dist=float(np.linalg.norm(O1 - O2)))
    return e


# ----------------------------------------------------------------------------------------------
# sagitta
# ----------------------------------------------------------------------------------------------

def score_cyl_census(RS, TS, canon, b_v):
    """Census of the result's cylinders against the truth (recognition design S0, crit-geom F3).

    ``cylFabricated``: cylinder faces whose axis and radius match NO truth cylinder (axis within
    1 degree, radius within 2%, the result's axis line within b_v of the truth's). A fitter that
    turns a torus band or a cone into cylinders scores no worse on q or d_vert, so this is the
    metric that sees it. ``cylOnConeTorus``: cylinder faces whose centroid's nearest truth face is a
    cone or a torus. A regression is any increase over the baseline."""
    tcyl = [c for c in canon if c["type"] == "cylinder"]
    ridx = [i for i, F in enumerate(RS.faces) if F.kind == "cylinder"]
    fab = on_ct = 0
    if ridx:
        cen = np.array([RS.faces[i].centroid for i in ridx], float)
        _, lab, _, _ = TS.query(cen)
        for i, ti in zip(ridx, lab):
            F = RS.faces[i]
            O2, _X2, _Y2, Z2 = F.frame
            R2 = F.par.get("R")
            ok = False
            for c in tcyl:
                O1, _X1, _Y1, Z1 = c["frame"]
                R1 = c["par"].get("R")
                if R1 is None or R2 is None:
                    continue
                if math.degrees(math.acos(min(1.0, abs(float(Z1 @ Z2))))) > 1.0:
                    continue
                if abs(R1 - R2) > 0.02 * R1:
                    continue
                w = O2 - O1
                if float(np.linalg.norm(w - (w @ Z1) * Z1)) > b_v:
                    continue
                ok = True
                break
            fab += not ok
            on_ct += int(ti) >= 0 and canon[int(ti)]["type"] in ("cone", "torus")
    return {"cylFabricated": int(fab), "cylOnConeTorus": int(on_ct)}


def score_cone_census(RS, TS, canon, b_v):
    """The cone counterpart of ``score_cyl_census`` (recognition round 2, E5).

    ``coneFabricated``: cone faces that match NO truth cone: axis within 1 degree, half-angle
    within 0.5 degree, the result's apex within b_v of the truth's axis line and, along it, within
    2% of the truth cone's radius there. ``coneOnCylTorus``: cone faces whose point at the middle
    of their UV bounds (ON the face's surface: a chamfer band's centre of mass sits inside the part,
    nearer the flat beside it than the band) has a cylinder, torus, sphere or plane for its nearest
    truth face (a band the fitter made a cone of where the truth has a blend, or a slice of a
    cylinder). A regression is any increase over the baseline."""
    tcone = [c for c in canon if c["type"] == "cone"]
    ridx = [i for i, F in enumerate(RS.faces) if F.kind == "cone"]
    fab = on_other = 0
    if ridx:
        cen = []
        for i in ridx:
            u0, u1, v0, v1 = BRepTools.UVBounds_s(RS.faces[i].face)
            cen.append(G.score_v(BRepAdaptor_Surface(RS.faces[i].face).Value((u0 + u1) / 2, (v0 + v1) / 2)))
        cen = np.array(cen, float)
        _, lab, _, _ = TS.query(cen)
        for i, ti, c2 in zip(ridx, lab, cen):
            F = RS.faces[i]
            _O2, _X2, _Y2, Z2 = F.frame
            a2 = F.par.get("alpha")
            A2 = F.par.get("apex")
            ok = False
            for c in tcone:
                _O1, _X1, _Y1, Z1 = c["frame"]
                a1, A1 = c["par"].get("alpha"), c["par"].get("apex")
                if a1 is None or a2 is None or A1 is None or A2 is None:
                    continue
                if math.degrees(math.acos(min(1.0, abs(float(Z1 @ Z2))))) > 1.0:
                    continue
                if abs(math.degrees(abs(a1) - abs(a2))) > 0.5:
                    continue
                w = np.asarray(A2, float) - np.asarray(A1, float)
                if float(np.linalg.norm(w - (w @ Z1) * Z1)) > b_v:
                    continue
                r1 = abs(float((c2 - np.asarray(A1, float)) @ Z1)) * math.tan(abs(a1))
                if abs(float(w @ Z1)) > 0.02 * max(r1, b_v):
                    continue
                ok = True
                break
            fab += not ok
            on_other += int(ti) >= 0 and canon[int(ti)]["type"] in ("cylinder", "torus", "sphere", "plane")
    return {"coneFabricated": int(fab), "coneOnCylTorus": int(on_other)}


def score_facet_sagitta(tris, Rc):
    """Max depth of a triangle inscribed in a surface of min curvature radius Rc: R - sqrt(R^2 -
    rho^2) with rho the circumradius (acute) or half the longest edge (obtuse)."""
    a = np.linalg.norm(tris[:, 1] - tris[:, 2], axis=1)
    b = np.linalg.norm(tris[:, 0] - tris[:, 2], axis=1)
    c = np.linalg.norm(tris[:, 0] - tris[:, 1], axis=1)
    L = np.maximum(np.maximum(a, b), c)
    area = 0.5 * np.linalg.norm(np.cross(tris[:, 1] - tris[:, 0], tris[:, 2] - tris[:, 0]), axis=1)
    circ = a * b * c / np.maximum(4 * area, 1e-300)
    s2 = a * a + b * b + c * c - 2 * L * L     # > 0 <=> acute
    rho = np.where(s2 > 0, circ, 0.5 * L)
    rho = np.minimum(rho, Rc)
    with np.errstate(invalid="ignore"):
        s = np.where(np.isfinite(Rc), Rc - np.sqrt(np.maximum(Rc * Rc - rho * rho, 0.0)), 0.0)
    return np.nan_to_num(s, nan=0.0)


def score_local_excess(TM, P, d, tri, s):
    """max(0, min over facets f of (dist(p, f) - s(f))): a result point is explained by ANY nearby
    facet's own sagitta (plan: "within the local bound of its nearest facets"), not only by the
    single nearest one, which near a face boundary is often the neighbour's planar facet (s = 0)."""
    ex = np.maximum(d - s[tri], 0.0)
    todo = np.nonzero(ex > 0)[0]
    if len(todo):
        ex[todo] = np.maximum(TM.query_offset(P[todo], s, d[todo] - s[tri[todo]]), 0.0)
    return ex


RING_MARGIN = 1.5


def score_mesh_sagitta(V, F, crease_deg=60.0, grid=12):
    """Per-facet sagitta s(f) from the MESH's own curvature (independent of the result).

    A shape operator S (2x2, facet tangent frame) is fitted per facet from its edge neighbours
    (S d = dn, d = centroid offset, dn = normal change, both in the tangent plane; neighbours across
    a crease above crease_deg are excluded). The minimum-norm solution puts zero curvature in any
    direction without evidence (a cylinder strip's axis). s(f) is then the maximum over the facet of
    the exact linear-interpolation depth 1/2 sum l_i |x_i - x|^2_|S| (barycentric grid), mapped to
    the exact sphere sagitta with the facet's largest curvature.

    Why not the result's curvature: a result surface that bulges between mesh vertices carries the
    curvature that "explains" its own deviation (measured: a 1 mm B-spline bulge between rims
    passed every result-curvature bar)."""
    V = np.asarray(V, dtype=float)
    F = np.asarray(F, dtype=np.int64)
    nf = len(F)
    A, B, C = V[F[:, 0]], V[F[:, 1]], V[F[:, 2]]
    cr = np.cross(B - A, C - A)
    ln = np.linalg.norm(cr, axis=1)
    L2 = np.maximum.reduce([np.sum((B - A) ** 2, 1), np.sum((C - B) ** 2, 1), np.sum((A - C) ** 2, 1)])
    good = ln > 1e-10 * np.maximum(L2, 1e-300)
    n = cr / np.where(good, ln, 1.0)[:, None]
    cen = (A + B + C) / 3.0
    # edge -> facets
    e = np.sort(np.stack([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]], 1).reshape(-1, 2), 1)
    fid = np.repeat(np.arange(nf), 3)
    key = e[:, 0] * (len(V) + 1) + e[:, 1]
    order = np.argsort(key, kind="stable")
    ks = key[order]
    nb = np.full((nf, 3), -1, dtype=np.int64)
    same = np.nonzero(ks[1:] == ks[:-1])[0]
    # only manifold edges (exactly two uses)
    cnt_l = np.r_[True, ks[1:] != ks[:-1]]
    grp = np.cumsum(cnt_l) - 1
    gsize = np.bincount(grp)
    for j in same:
        if gsize[grp[j]] != 2:
            continue
        a, b = order[j], order[j + 1]
        nb[fid[a], a % 3] = fid[b]
        nb[fid[b], b % 3] = fid[a]
    e1 = (B - A) / np.maximum(np.linalg.norm(B - A, axis=1), 1e-300)[:, None]
    e2 = np.cross(n, e1)
    # least squares over the vertex 1-ring (every facet sharing a vertex): S d = dn per neighbour.
    # More equations than the 3 edge neighbours, and positive evidence of zero curvature where the
    # mesh has it (a cylinder strip's ring is offset along the axis with no normal change)
    vf_v = F.reshape(-1)
    vf_f = np.repeat(np.arange(nf), 3)
    o = np.argsort(vf_v, kind="stable")
    vv, ff = vf_v[o], vf_f[o]
    starts = np.r_[0, np.nonzero(np.diff(vv))[0] + 1]
    ends = np.r_[starts[1:], len(vv)]
    pf, pg = [], []
    for s0, s1 in zip(starts, ends):
        grp = ff[s0:s1]
        if len(grp) > 1:
            pf.append(np.repeat(grp, len(grp)))
            pg.append(np.tile(grp, len(grp)))
    pf = np.concatenate(pf) if pf else np.zeros(0, np.int64)
    pg = np.concatenate(pg) if pg else np.zeros(0, np.int64)
    k = np.unique(pf * nf + pg)
    pf, pg = k // nf, k % nf
    keep = (pf != pg) & good[pf] & good[pg]
    pf, pg = pf[keep], pg[keep]
    keep = np.einsum("ij,ij->i", n[pf], n[pg]) > math.cos(math.radians(crease_deg))
    pf, pg = pf[keep], pg[keep]
    d = cen[pg] - cen[pf]
    dn = n[pg] - n[pf]
    d1, d2 = np.einsum("ij,ij->i", d, e1[pf]), np.einsum("ij,ij->i", d, e2[pf])
    m1, m2 = np.einsum("ij,ij->i", dn, e1[pf]), np.einsum("ij,ij->i", dn, e2[pf])
    # normal equations of rows [d1 d2 0] = m1 and [0 d1 d2] = m2 in (s11, s12, s22)
    AtA = np.zeros((nf, 3, 3))
    Atb = np.zeros((nf, 3))
    for (i, j, val) in ((0, 0, d1 * d1), (0, 1, d1 * d2), (1, 1, d2 * d2 + d1 * d1), (1, 2, d1 * d2),
                        (2, 2, d2 * d2)):
        np.add.at(AtA[:, i, j], pf, val)
    AtA[:, 1, 0], AtA[:, 2, 1] = AtA[:, 0, 1], AtA[:, 1, 2]
    np.add.at(Atb[:, 0], pf, d1 * m1)
    np.add.at(Atb[:, 1], pf, d2 * m1 + d1 * m2)
    np.add.at(Atb[:, 2], pf, d2 * m2)
    sol = np.einsum("nij,nj->ni", np.linalg.pinv(AtA, rcond=1e-10, hermitian=True), Atb)
    S = np.stack([np.stack([sol[:, 0], sol[:, 1]], -1), np.stack([sol[:, 1], sol[:, 2]], -1)], -2)
    lam, Q = np.linalg.eigh(S)
    lam = np.abs(lam)
    Mabs = np.einsum("nij,nj,nkj->nik", Q, lam, Q)
    kmax = lam.max(1)
    # vertices in the facet frame
    X = np.stack([np.stack([np.einsum("ij,ij->i", P - A, e1), np.einsum("ij,ij->i", P - A, e2)], -1)
                  for P in (A, B, C)], 1)                                     # (nf,3,2)
    q = np.einsum("nvi,nij,nvj->nv", X, Mabs, X)                               # |x_i|^2_M
    best = np.zeros(nf)
    g = np.linspace(0, 1, grid + 1)
    for l1 in g:
        for l2 in g[g <= 1 - l1 + 1e-12]:
            l3 = max(0.0, 1 - l1 - l2)
            x = l1 * X[:, 0] + l2 * X[:, 1] + l3 * X[:, 2]
            val = 0.5 * (l1 * q[:, 0] + l2 * q[:, 1] + l3 * q[:, 2] - np.einsum("ni,nij,nj->n", x, Mabs, x))
            best = np.maximum(best, val)
    with np.errstate(invalid="ignore", divide="ignore"):
        t = 2 * kmax * best
        s_ex = np.where(kmax > 0, np.where(t < 1, (1 - np.sqrt(np.maximum(1 - t, 0))) / kmax, 1 / kmax), 0.0)
    s_ex = np.where(good, np.nan_to_num(s_ex, nan=0.0), 0.0)
    # a degenerate facet (float32-collapsed, a needle) has no frame of its own but is still a chord:
    # it takes the largest s of its edge neighbours (two passes reach needle chains)
    # (through shared VERTICES: a collapsed facet repeats a vertex, so it has no manifold edges)
    bad = np.nonzero(~good)[0]
    for _ in range(2):
        if not len(bad):
            break
        vmax = np.zeros(len(V))
        np.maximum.at(vmax, F.reshape(-1), np.repeat(s_ex, 3))
        s_ex[bad] = np.maximum(s_ex[bad], vmax[F[bad]].max(1))
    # the discrete curvature is an O(h) estimate: the bar takes the largest s over the facet's
    # vertex ring, times RING_MARGIN. MEASURED 2026-11-21 on 60 smoke truths + 34 exact drill cases
    # (sphere/torus/cone/B-spline, D 10 to 500 mm): the ring maximum needed at most 1.024 x to cover
    # every exact facet's true centroid deviation (own-facet value: up to 5.4 x)
    vmax = np.zeros(len(V))
    np.maximum.at(vmax, F.reshape(-1), np.repeat(s_ex, 3))
    return RING_MARGIN * vmax[F].max(1)


# ----------------------------------------------------------------------------------------------
# main
# ----------------------------------------------------------------------------------------------

def _stat(d, w=None):
    d = np.asarray(d, dtype=float)
    if not len(d):
        return None, None
    if w is None:
        return float(d.max()), float(np.sqrt(np.mean(d * d)))
    w = np.asarray(w, dtype=float)
    return float(d.max()), float(np.sqrt(np.sum(w * d * d) / max(w.sum(), 1e-300)))


def _r(x, n=9):
    return None if x is None else float(f"{x:.{n}g}")


def score_case(result, case_dir, seed=None, n_area=20000, si_cap=3000, with_truth=True):
    t_start = time.time()
    tm = {}
    case = {}
    cj = os.path.join(case_dir, "case.json")
    if os.path.exists(cj):
        case = json.load(open(cj))
    seed = int(case.get("seed", 0) or 0) if seed is None else seed
    shape = score_load_shape(result)
    out = {"scorer": SCORER_VERSION, "case": case.get("id", os.path.basename(os.path.normpath(case_dir)))}

    t = time.time()
    V, Fm, tris = score_read_mesh(score_find_mesh(case_dir))
    D = float(np.linalg.norm(V.max(0) - V.min(0)))
    b_v = max(1e-3, 2e-5 * D)
    out.update(ntri=int(len(Fm)), nvert=int(len(V)), D=D, b_v=b_v)
    out.update(score_mesh_topology(Fm))
    preset = case.get("preset") or {}
    s_p = None
    if preset.get("linear") is not None:
        s_p = float(preset["linear"]) * (D if preset.get("relative") else 1.0)
    out["s_preset"] = s_p
    tm["read"] = time.time() - t

    t = time.time()
    out.update(score_validity(shape, b_v, si_cap))
    tm["validity"] = time.time() - t

    t = time.time()
    RS = G.score_FaceSet(shape, scale=D)
    out["faces_total"] = len(RS.faces)
    cnt = {}
    for F in RS.faces:
        cnt[F.kind] = cnt.get(F.kind, 0) + 1
    out["counts"] = cnt
    real_edges = [E for E in RS.edges if E.kind != "degen"]
    out["edges_total"] = len(real_edges)
    ecnt = {}
    for E in real_edges:
        ecnt[E.kind] = ecnt.get(E.kind, 0) + 1
    out["edge_counts"] = ecnt
    if not RS.faces:
        out["error"] = "result has no faces"
        out["scorer_seconds"] = round(time.time() - t_start, 3)
        return out
    rsmp = RS.sample(n_area=n_area, seed=seed)
    tm["result_setup"] = time.time() - t

    # --- d_vert: mesh vertices -> result (exact projection)
    t = time.time()
    dv, dv_face, dv_Q, dv_UV = RS.query(V)
    out["d_vert_max"], out["d_vert_rms"] = _stat(dv)
    iw = int(np.argmax(dv))
    out["d_vert_worst_xyz"] = [round(float(x), 6) for x in V[iw]]
    out["d_vert_over_bv"] = int((dv > b_v).sum())
    tm["d_vert"] = time.time() - t

    # --- facet centroids -> result: sagitta excess
    t = time.time()
    cen = tris.mean(1)
    dc, dc_face, dc_Q, dc_UV = RS.query(cen)
    # curvature for s_geom(f): the most curved of the centroid foot and the facet's vertices that
    # lie on the same result face (curvature varies across a facet on cones and tori)
    Rc = RS.min_curv_radius(dc_face, dc_Q, dc_UV)
    Rv = RS.min_curv_radius(dv_face, dv_Q, dv_UV)
    for k in range(3):
        same = dv_face[Fm[:, k]] == dc_face
        Rc = np.where(same, np.minimum(Rc, Rv[Fm[:, k]]), Rc)
    # free-form faces vary fastest: also their curvature at the 3 edge midpoints (same face only)
    gen = np.nonzero(np.array([f >= 0 and RS.faces[f].kind not in G.ANALYTIC for f in dc_face]))[0]
    if len(gen):
        for k in range(3):
            mid = 0.5 * (tris[gen, k] + tris[gen, (k + 1) % 3])
            _, mf, mQ, mUV = RS.query(mid)
            Rm = RS.min_curv_radius(mf, mQ, mUV)
            Rc[gen] = np.where(mf == dc_face[gen], np.minimum(Rc[gen], Rm), Rc[gen])
    s_geom = score_facet_sagitta(tris, Rc)
    s_mesh = score_mesh_sagitta(V, Fm)
    out["sag_dev_max"] = float(dc.max())
    # the BAR: each facet's own sagitta from the mesh's own curvature (result-independent)
    out["sag_mesh_excess_max"] = float(np.maximum(dc - s_mesh, 0).max())
    # informational, self-referential (uses the result's curvature; blind to a bulge by design)
    out["sag_geom_excess_max"] = float(np.maximum(dc - s_geom, 0).max())
    out["sag_excess_max"] = float(np.maximum(dc - s_p, 0).max()) if s_p is not None else None
    tm["sag"] = time.time() - t

    # --- result -> mesh (exact point-to-triangle)
    t = time.time()
    TM = G.score_TriMesh(V, Fm, h=D / 50.0)
    P = rsmp["P"]
    dr, dr_tri, _ = TM.query(P)
    area = rsmp["kind"] == 0
    out["r2m_max"] = float(dr.max())
    out["r2m_rms"] = _stat(dr[area], rsmp["w"][area])[1] if area.any() else None
    out["r2m_samples"] = int(len(P))
    ir = int(np.argmax(dr))
    out["r2m_worst_xyz"] = [round(float(x), 6) for x in P[ir]]
    out["r2m_mesh_excess_max"] = float(score_local_excess(TM, P, dr, dr_tri, s_mesh).max())
    out["r2m_geom_excess_max"] = float(score_local_excess(TM, P, dr, dr_tri, s_geom).max())
    out["r2m_excess_max"] = float(np.maximum(dr - s_p, 0).max()) if s_p is not None else None
    tm["r2m"] = time.time() - t

    # --- per-face health
    t = time.time()
    out["slit_faces"] = len(score_slits(RS, max(1e-9 * D, 1e-9)))
    out["small_faces"] = 0
    for F in RS.faces:
        per = sum(E.length for E in F.bedges)
        if F.area < b_v * per:
            out["small_faces"] += 1
    lens = np.array([E.length for E in real_edges]) if real_edges else np.zeros(0)
    out["min_edge_len"] = float(lens.min()) if len(lens) else None
    micro_thr = 1e-3 * D
    micro = [E for E in real_edges if E.length < micro_thr]
    out["micro_edges_raw"] = len(micro)
    tm["health"] = time.time() - t

    # --- truth
    tb = os.path.join(case_dir, "truth.brep")
    if with_truth and os.path.exists(tb):
        t = time.time()
        TS = G.score_FaceSet(score_load_shape(tb), scale=D)
        tsmp = TS.sample(n_area=n_area, seed=seed + 1)
        canon = score_canonical_truth(TS, D)
        nT = len(TS.faces)
        out["truth_faces"] = nT
        out["q"] = len(RS.faces) / nT if nT else None
        tcounts, tcounts_orig = {}, {}
        for c in canon:
            tcounts[c["type"]] = tcounts.get(c["type"], 0) + 1
            tcounts_orig[c["orig_type"]] = tcounts_orig.get(c["orig_type"], 0) + 1
        out["truth_counts"] = tcounts
        if tcounts_orig != tcounts:
            out["truth_counts_orig"] = tcounts_orig
        tjp = os.path.join(case_dir, "truth.json")
        if os.path.exists(tjp):
            tj = json.load(open(tjp))
            jc = tj.get("counts")
            if jc is not None and {k: v for k, v in jc.items() if v} != tcounts:
                out["truth_json_counts_mismatch"] = jc
        t_edges = [E for E in TS.edges if E.kind != "degen"]
        out["truth_edges"] = len(t_edges)
        out["q_E"] = len(real_edges) / len(t_edges) if t_edges else None
        tm["truth_setup"] = time.time() - t

        # R samples -> T (labels + H(R->T)), T samples -> R (H(T->R))
        t = time.time()
        d_rt, lab, _, _ = TS.query(P)
        tm["truth_r2t"] = time.time() - t
        d_tr, _, _, _ = RS.query(tsmp["P"])
        tm["truth_t2r"] = time.time() - t - tm["truth_r2t"]
        ta = tsmp["kind"] == 0
        out["h_rt_max"] = float(max(d_rt.max(), d_tr.max()))
        w_all = np.r_[rsmp["w"][area], tsmp["w"][ta]]
        d_all = np.r_[d_rt[area], d_tr[ta]]
        out["rms_rt"] = float(np.sqrt(np.sum(w_all * d_all ** 2) / max(w_all.sum(), 1e-300)))
        # mesh vs truth: eps_mesh and rho
        dvt, _, _, _ = TS.query(V)
        dct, _, _, _ = TS.query(cen)
        dtm, _, _ = TM.query(tsmp["P"])
        out["eps_mesh"] = float(max(dvt.max(), dct.max(), dtm.max()))
        rms_mt = float(np.sqrt(np.mean(np.r_[dvt, dct, dtm[ta]] ** 2)))
        out["rms_mt"] = rms_mt
        out["rho"] = out["rms_rt"] / rms_mt if rms_mt > 0 else None
        tm["truth_dist"] = time.time() - t

        # matching: majority vote of result-face samples (area samples), boundary-ambiguous dropped
        t = time.time()
        nR = len(RS.faces)
        rf = rsmp["face"]
        w = rsmp["w"]
        band = max(2 * b_v, 2 * (s_p or 0.0))
        tedge = tsmp["P"][tsmp["kind"] == 1]
        if len(tedge):
            de, _ = cKDTree(tedge).query(P)
            amb = de < band
        else:
            amb = np.zeros(len(P), bool)
        keep = area & ~amb
        # a result face whose samples are all ambiguous keeps them all
        has = np.zeros(nR, bool)
        has[rf[keep]] = True
        keep |= area & ~has[np.clip(rf, 0, None)]
        kk = rf[keep] * nT + lab[keep]
        uk, inv = np.unique(kk, return_inverse=True)
        sums = np.bincount(inv, weights=w[keep])
        Ar = {}
        for key, s in zip(uk, sums):
            r_, t_ = divmod(int(key), nT)
            Ar.setdefault(r_, {})[t_] = float(s)
        ka = rf[area] * nT + lab[area]
        uka, inva = np.unique(ka, return_inverse=True)
        sa = np.bincount(inva, weights=w[area])
        Aall = {}
        for key, s in zip(uka, sa):
            Aall[int(key)] = float(s)
        tstar, purity = {}, {}
        for r_, row in Ar.items():
            tt = max(row, key=row.get)
            tstar[r_] = tt
            purity[r_] = row[tt] / sum(row.values())
        Ct = {}
        for r_, tt in tstar.items():
            Ct.setdefault(tt, []).append(r_)
        rkind = [F.kind for F in RS.faces]
        conf, conf_area = {}, {}
        excess = {}
        recovered = 0
        rec_area = 0.0
        tot_area = sum(F.area for F in TS.faces) or 1.0
        perr = []
        for ti, c in enumerate(canon):
            tk = c["type"]
            rs = Ct.get(ti, [])
            excess[tk] = excess.get(tk, 0) + max(0, len(rs) - 1)
            if not rs:
                col = "missing"
            else:
                areas = {}
                for r_ in rs:
                    areas[rkind[r_]] = areas.get(rkind[r_], 0.0) + Ar[r_][ti]
                if tk != "plane" and set(areas) == {"plane"}:
                    col = "faceted"
                else:
                    col = max(areas, key=areas.get)
            conf[f"{tk}->{col}"] = conf.get(f"{tk}->{col}", 0) + 1
            if len(rs) == 1:
                r_ = rs[0]
                cov = Aall.get(r_ * nT + ti, 0.0) / max(TS.faces[ti].area, 1e-300)
                if purity[r_] >= 0.98 and cov >= 0.98 and rkind[r_] == tk:
                    recovered += 1
                    rec_area += TS.faces[ti].area
            # parameter error on the dominant same-type result face
            if tk in G.ANALYTIC and rs:
                same = [r_ for r_ in rs if rkind[r_] == tk]
                if same:
                    r_ = max(same, key=lambda x: Ar[x][ti])
                    RF = RS.faces[r_]
                    e = score_param_err(tk, c, {"frame": RF.frame, "par": RF.par}, TS.faces[ti].centroid)
                    e["truth_face"], e["result_face"] = ti, r_
                    perr.append(e)
        # area-weighted confusion, row-normalised over truth type
        for key, s in Aall.items():
            r_, t_ = divmod(key, nT)
            tk = canon[t_]["type"]
            rk = rkind[r_]
            col = "faceted" if (tk != "plane" and rk == "plane") else rk
            conf_area.setdefault(tk, {})
            conf_area[tk][col] = conf_area[tk].get(col, 0.0) + s
        for tk, row in conf_area.items():
            tot = sum(row.values()) or 1.0
            conf_area[tk] = {k: round(v / tot, 6) for k, v in row.items()}
        out["confusion"] = conf
        out["confusion_area"] = conf_area
        out["recovered"] = recovered
        out["recovery_rate"] = recovered / nT if nT else None
        out["recovery_area_rate"] = rec_area / tot_area
        out["merges"] = int(sum(1 for p in purity.values() if p < 0.98))
        out["unmapped_result_faces"] = int(nR - len(tstar))
        out["excess_by_class"] = {k: v for k, v in excess.items()}
        out["param_err"] = perr
        pem = {}
        for e in perr:
            for k, v in e.items():
                if isinstance(v, float):
                    pem[k] = max(pem.get(k, 0.0), v)
        out["param_err_max"] = pem
        out.update(score_cyl_census(RS, TS, canon, b_v))
        out.update(score_cone_census(RS, TS, canon, b_v))
        tm["match"] = time.time() - t

        # edges vs truth: micro edges not in the truth, chordal seams
        t = time.time()
        tshort = [E for E in t_edges if E.length < 2 * micro_thr]
        nm = 0
        for E in micro:
            present = False
            for T_ in tshort:
                tolE = max(b_v, 0.25 * E.length)
                if T_.length <= max(2 * E.length, E.length + b_v) and (
                        (np.linalg.norm(T_.a - E.a) < tolE and np.linalg.norm(T_.b - E.b) < tolE) or
                        (np.linalg.norm(T_.a - E.b) < tolE and np.linalg.norm(T_.b - E.a) < tolE)):
                    present = True
                    break
            nm += not present
        out["micro_edges"] = nm
        curved_t = [E for E in t_edges if E.kind != "line"]
        cs_n, cs_len = 0, 0.0
        lines = [E for E in real_edges if E.kind == "line"]
        if curved_t and lines:
            ends = np.array([E.a for E in lines] + [E.b for E in lines])
            mids = np.array([0.5 * (E.a + E.b) for E in lines])
            best_d = np.full((len(curved_t), len(ends)), np.inf)
            for i, TE in enumerate(curved_t):
                # every point of the edge is within L/126 of one of 64 samples: exact only near it
                smp = G.score_edge_points(TE, np.linspace(TE.t0, TE.t1, 64))
                dl, _ = cKDTree(smp).query(ends)
                near = np.nonzero(dl - TE.length / 126.0 <= b_v)[0]
                if len(near):
                    best_d[i, near], _ = G.score_point_edges_dist(ends[near], [TE])
            t_lines = [E for E in t_edges if E.kind == "line"]
            if t_lines:
                dmid, _ = G.score_point_edges_dist(mids, t_lines)
            else:
                dmid = np.full(len(mids), np.inf)
            nl = len(lines)
            for j, E in enumerate(lines):
                both = np.maximum(best_d[:, j], best_d[:, nl + j])
                # both ends on ONE curved truth edge, and the line is not itself on a truth line
                # (a straight edge that merely ends where an arc ends is not a chord)
                if (both <= b_v).any() and dmid[j] > b_v:
                    cs_n += 1
                    cs_len += E.length
        out["chordal_seams"] = cs_n
        out["chordal_seam_len"] = cs_len
        tm["edges"] = time.time() - t
    else:
        out["micro_edges"] = len(micro)

    out["stats"] = {k: int(v) for k, v in RS.stats.items()}
    out["timing"] = {k: round(v, 3) for k, v in tm.items()}
    out["scorer_seconds"] = round(time.time() - t_start, 3)
    return out


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) < 2:
        print("usage: score.py <result.brep> <case_dir>", file=sys.stderr)
        return 2
    try:
        res = score_case(argv[0], argv[1])
    except Exception as ex:  # measurement failed: say so, non-zero exit
        print(json.dumps({"scorer": SCORER_VERSION, "error": repr(ex)[:500]}))
        return 1
    print(json.dumps(res, default=lambda o: o.tolist() if hasattr(o, "tolist") else str(o)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
