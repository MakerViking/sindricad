"""Mesh-side helpers for the kind-A generator: presets, BRepMesh tessellation into one welded mesh,
writers (binary STL, OBJ, 3MF), truth canonicalisation and the admission checks.

Raw OCP + numpy only. Nothing here imports the product (builder/server)."""
import hashlib
import json
import math
import struct

import numpy as np
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepGProp import BRepGProp
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.BRepTools import BRepTools
from OCP.Bnd import Bnd_Box
from OCP.BRepBndLib import BRepBndLib
from OCP.GProp import GProp_GProps
from OCP.GeomAbs import (GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Plane, GeomAbs_Sphere,
                         GeomAbs_Torus)
from OCP.GeomAPI import GeomAPI_ProjectPointOnSurf
from OCP.GeomConvert import GeomConvert_SurfToAnaSurf
from OCP.Geom import (Geom_ConicalSurface, Geom_CylindricalSurface, Geom_Plane,
                      Geom_SphericalSurface, Geom_ToroidalSurface, Geom_RectangularTrimmedSurface)
from OCP.ShapeCustom import ShapeCustom_Surface
from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt

# name -> (linear, angular rad, relative, scale_with_size)
# Fusion / SolidWorks / Onshape numbers per corpus.md 4.2; "scale" means linear is multiplied by max extent
# (Fusion High is 5e-5 x max edge).
PRESETS = {
    "fusion-high": dict(linear=5e-5, angular=0.1745, relative=False, scale=True, floor=0.002),
    "fusion-medium": dict(linear=0.02, angular=0.1745, relative=False, scale=False),
    "fusion-low": dict(linear=0.06, angular=0.2618, relative=False, scale=False),
    "solidworks-fine": dict(linear=0.05, angular=0.1745, relative=False, scale=False),
    "solidworks-coarse": dict(linear=0.15, angular=0.5236, relative=False, scale=False),
    "onshape-fine": dict(linear=0.06, angular=0.0436, relative=False, scale=False),
    "onshape-medium": dict(linear=0.12, angular=0.1091, relative=False, scale=False),
    "onshape-coarse": dict(linear=0.24, angular=0.2182, relative=False, scale=False),
    "build123d-default": dict(linear=1e-3, angular=0.1, relative=False, scale=False),
    "cad-fine": dict(linear=0.01, angular=0.5, relative=False, scale=False),
    "relative-medium": dict(linear=0.004, angular=0.35, relative=True, scale=False),
}
# coarser fallbacks when a preset blows the triangle budget
COARSER = ["fusion-high", "build123d-default", "cad-fine", "fusion-medium", "solidworks-fine",
           "onshape-fine", "fusion-low", "onshape-medium", "solidworks-coarse", "onshape-coarse"]


def resolve_preset(name, extent):
    p = PRESETS[name]
    lin = p["linear"] * extent if p.get("scale") else p["linear"]
    lin = max(lin, p.get("floor", 0.0))
    return {"name": name, "linear": float(lin), "angular": float(p["angular"]), "relative": bool(p["relative"])}


def bbox_info(shape):
    b = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape, b, False, False)
    x0, y0, z0, x1, y1, z1 = b.Get()
    return np.array([x0, y0, z0]), np.array([x1, y1, z1])


def copy_shape(shape):
    return BRepBuilderAPI_Copy(shape, True, False).Shape()


def faces_of(shape):
    out = []
    e = TopExp_Explorer(shape, TopAbs_FACE)
    while e.More():
        out.append(TopoDS.Face_s(e.Current()))
        e.Next()
    return out


# ------------------------------------------------------------------ tessellation
def tessellate(shape, preset):
    """Mesh a COPY of shape. Returns (verts float64 Nx3 welded, tris Mx3 int, tri_face int M).
    tri_face indexes faces_of(shape) order (same order the copy has)."""
    m = copy_shape(shape)
    BRepTools.Clean_s(m)
    BRepMesh_IncrementalMesh(m, preset["linear"], preset["relative"], preset["angular"], False)
    P, T, F = [], [], []
    base = 0
    for fi, f in enumerate(faces_of(m)):
        loc = TopLoc_Location()
        tri = BRep_Tool.Triangulation_s(f, loc)
        if tri is None:
            continue
        tr = loc.Transformation()
        n = tri.NbNodes()
        pts = np.empty((n, 3))
        for i in range(1, n + 1):
            p = tri.Node(i).Transformed(tr)
            pts[i - 1] = (p.X(), p.Y(), p.Z())
        rev = f.Orientation() == TopAbs_REVERSED
        for i in range(1, tri.NbTriangles() + 1):
            a, b, c = tri.Triangle(i).Get()
            a, b, c = a - 1 + base, b - 1 + base, c - 1 + base
            T.append((a, c, b) if rev else (a, b, c))
            F.append(fi)
        P.append(pts)
        base += n
    P = np.vstack(P)
    T = np.asarray(T, dtype=np.int64)
    F = np.asarray(F, dtype=np.int64)
    # float32 quantise first (what an STL holds), then weld on the exact float32 value
    P32 = P.astype(np.float32)
    uniq, inv = np.unique(P32, axis=0, return_inverse=True)
    inv = inv.reshape(-1)
    T = inv[T]
    keep = (T[:, 0] != T[:, 1]) & (T[:, 1] != T[:, 2]) & (T[:, 0] != T[:, 2])
    return uniq.astype(np.float64), T[keep], F[keep]


def mesh_topology(verts, tris):
    """closed, manifold, oriented (each directed edge once, reverse once), counts."""
    d = {}
    for a, b, c in tris:
        for u, v in ((a, b), (b, c), (c, a)):
            d[(u, v)] = d.get((u, v), 0) + 1
    und = {}
    for (u, v), n in d.items():
        k = (min(u, v), max(u, v))
        und[k] = und.get(k, 0) + n
    free = sum(1 for n in und.values() if n == 1)
    nonman = sum(1 for n in und.values() if n > 2)
    dup_dir = sum(1 for n in d.values() if n > 1)
    return {"closed": free == 0, "manifold": nonman == 0 and dup_dir == 0,
            "free_edges": free, "nonmanifold_edges": nonman, "dup_directed": dup_dir,
            "oriented": free == 0 and dup_dir == 0}


def mesh_volume(verts, tris):
    a, b, c = verts[tris[:, 0]], verts[tris[:, 1]], verts[tris[:, 2]]
    return float(np.einsum("ij,ij->i", a, np.cross(b, c)).sum() / 6.0)


# ------------------------------------------------------------------ writers
def write_stl(path, verts, tris):
    v = verts.astype(np.float32)
    a, b, c = v[tris[:, 0]], v[tris[:, 1]], v[tris[:, 2]]
    n = np.cross((b - a).astype(np.float64), (c - a).astype(np.float64))
    ln = np.linalg.norm(n, axis=1)
    ln[ln == 0] = 1.0
    n = (n / ln[:, None]).astype(np.float32)
    rec = np.zeros(len(tris), dtype=[("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")])
    rec["n"] = n
    rec["v"][:, 0], rec["v"][:, 1], rec["v"][:, 2] = a, b, c
    with open(path, "wb") as f:
        f.write(b"sindri mesh_eval kind A".ljust(80, b"\0"))
        f.write(struct.pack("<I", len(tris)))
        f.write(rec.tobytes())


def read_stl(path):
    with open(path, "rb") as f:
        f.read(80)
        n = struct.unpack("<I", f.read(4))[0]
        rec = np.frombuffer(f.read(n * 50), dtype=[("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")])
    P = rec["v"].reshape(-1, 3)
    uniq, inv = np.unique(P, axis=0, return_inverse=True)
    return uniq.astype(np.float64), inv.reshape(-1, 3)


def write_obj(path, verts, tris):
    v = verts.astype(np.float32)
    with open(path, "w") as f:
        f.write("# sindri mesh_eval kind A\n")
        for p in v:
            f.write("v %.9g %.9g %.9g\n" % tuple(float(x) for x in p))
        for a, b, c in tris:
            f.write("f %d %d %d\n" % (a + 1, b + 1, c + 1))


def read_obj(path):
    V, T = [], []
    for line in open(path):
        if line.startswith("v "):
            V.append([float(x) for x in line.split()[1:4]])
        elif line.startswith("f "):
            T.append([int(x.split("/")[0]) - 1 for x in line.split()[1:4]])
    return np.asarray(V, dtype=np.float32).astype(np.float64), np.asarray(T)


def write_3mf(path, verts, tris):
    import ctypes
    import lib3mf
    w = lib3mf.get_wrapper()
    model = w.CreateModel()
    mesh = model.AddMeshObject()
    mesh.SetName("part")
    v32 = verts.astype(np.float32)
    pos = []
    for p in v32:
        q = lib3mf.Position()
        q.Coordinates[0], q.Coordinates[1], q.Coordinates[2] = float(p[0]), float(p[1]), float(p[2])
        pos.append(q)
    tl = []
    for t in tris:
        q = lib3mf.Triangle()
        q.Indices[0], q.Indices[1], q.Indices[2] = int(t[0]), int(t[1]), int(t[2])
        tl.append(q)
    mesh.SetGeometry(pos, tl)
    model.AddBuildItem(mesh, w.GetIdentityTransform())
    model.QueryWriter("3mf").WriteToFile(path)


def read_3mf(path):
    import lib3mf
    w = lib3mf.get_wrapper()
    model = w.CreateModel()
    model.QueryReader("3mf").ReadFromFile(path)
    it = model.GetMeshObjects()
    it.MoveNext()
    mesh = it.GetCurrentMeshObject()
    V = np.array([[p.Coordinates[0], p.Coordinates[1], p.Coordinates[2]] for p in mesh.GetVertices()],
                 dtype=np.float32).astype(np.float64)
    T = np.array([[t.Indices[0], t.Indices[1], t.Indices[2]] for t in mesh.GetTriangleIndices()])
    return V, T


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for ch in iter(lambda: f.read(1 << 20), b""):
            h.update(ch)
    return h.hexdigest()


# ------------------------------------------------------------------ truth canonicalisation
def _v(x):
    return [float(x.X()), float(x.Y()), float(x.Z())]


def _geom_params(surf_handle_or_adaptor_kind, g):
    pass


def _params_from_geom(g):
    """(type, params) from a Geom_Surface handle if analytic, else None."""
    if isinstance(g, Geom_RectangularTrimmedSurface):
        g = g.BasisSurface()
    if isinstance(g, Geom_Plane):
        pl = g.Pln()
        return "plane", {"normal": _v(pl.Axis().Direction()), "point": _v(pl.Location())}
    if isinstance(g, Geom_CylindricalSurface):
        c = g.Cylinder()
        return "cylinder", {"radius": float(c.Radius()),
                            "axis": [_v(c.Axis().Location()), _v(c.Axis().Direction())]}
    if isinstance(g, Geom_ConicalSurface):
        c = g.Cone()
        return "cone", {"semi_angle": float(c.SemiAngle()), "radius": float(c.RefRadius()),
                        "axis": [_v(c.Axis().Location()), _v(c.Axis().Direction())], "apex": _v(c.Apex())}
    if isinstance(g, Geom_SphericalSurface):
        s = g.Sphere()
        return "sphere", {"radius": float(s.Radius()), "center": _v(s.Location())}
    if isinstance(g, Geom_ToroidalSurface):
        t = g.Torus()
        return "torus", {"radius": float(t.MajorRadius()), "minor": float(t.MinorRadius()),
                         "axis": [_v(t.Axis().Location()), _v(t.Axis().Direction())]}
    return None


_ADAPTOR_NAMES = {GeomAbs_Plane: "plane", GeomAbs_Cylinder: "cylinder", GeomAbs_Cone: "cone",
                  GeomAbs_Sphere: "sphere", GeomAbs_Torus: "torus"}


def face_record(face):
    ad = BRepAdaptor_Surface(face, True)
    t = ad.GetType()
    rev = face.Orientation() == TopAbs_REVERSED
    props = GProp_GProps()
    BRepGProp.SurfaceProperties_s(face, props)
    rec = {"area": float(props.Mass())}
    name = _ADAPTOR_NAMES.get(t)
    if name == "plane":
        pl = ad.Plane()
        n = pl.Axis().Direction()
        nv = _v(n)
        if rev:
            nv = [-x for x in nv]
        rec.update(type="plane", params={"normal": nv, "point": _v(pl.Location())})
    elif name == "cylinder":
        c = ad.Cylinder()
        rec.update(type="cylinder", params={"radius": float(c.Radius()),
                                            "axis": [_v(c.Axis().Location()), _v(c.Axis().Direction())]})
    elif name == "cone":
        c = ad.Cone()
        rec.update(type="cone", params={"semi_angle": float(c.SemiAngle()), "radius": float(c.RefRadius()),
                                        "axis": [_v(c.Axis().Location()), _v(c.Axis().Direction())],
                                        "apex": _v(c.Apex())})
    elif name == "sphere":
        s = ad.Sphere()
        rec.update(type="sphere", params={"radius": float(s.Radius()), "center": _v(s.Location())})
    elif name == "torus":
        s = ad.Torus()
        rec.update(type="torus", params={"radius": float(s.MajorRadius()), "minor": float(s.MinorRadius()),
                                         "axis": [_v(s.Axis().Location()), _v(s.Axis().Direction())]})
    else:
        orig = "bspline" if "BSpline" in str(t) or "Bezier" in str(t) else "other"
        conv = _canonicalise_nonanalytic(face)
        if conv is not None:
            ctype, cpar = conv
            rec.update(type=ctype, params=cpar, orig_type=orig)
        else:
            rec.update(type=orig, params={})
    return rec


def _canonicalise_nonanalytic(face):
    """GeomConvert_SurfToAnaSurf (UV clamped to Surface.Bounds, occt.md 2) then ShapeCustom_Surface."""
    try:
        surf = BRep_Tool.Surface_s(face)
    except Exception:
        return None
    try:
        u0, u1, v0, v1 = BRepTools.UVBounds_s(face)
        s0, s1, t0, t1 = surf.Bounds()
        u0, u1 = max(u0, s0), min(u1, s1)
        v0, v1 = max(v0, t0), min(v1, t1)
        for tol in (1e-6, 1e-4):
            conv = GeomConvert_SurfToAnaSurf(surf)
            g = conv.ConvertToAnalytical(tol, u0, u1, v0, v1)
            if g is not None:
                r = _params_from_geom(g)
                if r:
                    return r
    except Exception:
        pass
    try:
        g = ShapeCustom_Surface(surf).ConvertToAnalytical(1e-6, False)
        if g is not None:
            r = _params_from_geom(g)
            if r:
                return r
    except Exception:
        pass
    return None


def truth_record(shape):
    from OCP.TopTools import TopTools_IndexedMapOfShape
    from OCP.TopExp import TopExp
    from OCP.TopAbs import TopAbs_EDGE
    fs = faces_of(shape)
    recs = [face_record(f) for f in fs]
    counts = {}
    for r in recs:
        counts[r["type"]] = counts.get(r["type"], 0) + 1
    em = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape, TopAbs_EDGE, em)
    lo, hi = bbox_info(shape)
    return {"faces": recs, "counts": counts, "edges": int(em.Extent()),
            "bbox_diag": float(np.linalg.norm(hi - lo))}


def shape_tol_max(shape):
    """max edge/face tolerance of the truth (real B-reps carry sewing tolerances up to ~0.1 mm)."""
    from OCP.TopAbs import TopAbs_EDGE
    t = 0.0
    for kind, fn in ((TopAbs_FACE, BRep_Tool.Tolerance_s), (TopAbs_EDGE, BRep_Tool.Tolerance_s)):
        e = TopExp_Explorer(shape, kind)
        while e.More():
            sh = e.Current()
            t = max(t, float(BRep_Tool.Tolerance_s(TopoDS.Face_s(sh) if kind == TopAbs_FACE else TopoDS.Edge_s(sh))))
            e.Next()
    return t


def shape_valid(shape):
    return bool(BRepCheck_Analyzer(shape).IsValid())


def shape_volume(shape):
    p = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, p)
    return float(p.Mass())


# ------------------------------------------------------------------ admission
def _axis(par):
    o = np.array(par["axis"][0])
    d = np.array(par["axis"][1])
    return o, d / np.linalg.norm(d)


def dist_to_surface(rec, P, face=None):
    """Distance of points P (Nx3) to the (infinite) canonical surface of a truth record."""
    t, p = rec["type"], rec["params"]
    if t == "plane":
        n = np.array(p["normal"])
        return np.abs((P - np.array(p["point"])) @ n)
    if t == "cylinder":
        o, d = _axis(p)
        q = P - o
        rho = np.linalg.norm(q - np.outer(q @ d, d), axis=1)
        return np.abs(rho - p["radius"])
    if t == "cone":
        o, d = _axis(p)
        q = P - o
        z = q @ d
        rho = np.linalg.norm(q - np.outer(z, d), axis=1)
        a = p["semi_angle"]
        # abs(): a STEP cone can sit on the mirrored nappe (apex behind the reference circle)
        return np.abs(rho - np.abs(p["radius"] + z * math.tan(a))) * math.cos(a)
    if t == "sphere":
        return np.abs(np.linalg.norm(P - np.array(p["center"]), axis=1) - p["radius"])
    if t == "torus":
        o, d = _axis(p)
        q = P - o
        z = q @ d
        rho = np.linalg.norm(q - np.outer(z, d), axis=1)
        # min over +-rho: a lemon/apple torus (minor > major) crosses the axis
        d1 = np.abs(np.sqrt((rho - p["radius"]) ** 2 + z ** 2) - p["minor"])
        d2 = np.abs(np.sqrt((rho + p["radius"]) ** 2 + z ** 2) - p["minor"])
        return np.minimum(d1, d2)
    # bspline / other: exact projection
    if face is None:
        return np.zeros(len(P))
    surf = BRep_Tool.Surface_s(face)
    out = np.empty(len(P))
    for i, q in enumerate(P):
        pr = GeomAPI_ProjectPointOnSurf(gp_Pnt(*q), surf)
        out[i] = pr.LowerDistance() if pr.NbPoints() else 1e9
    return out


def admit(shape, truth, verts, tris, tri_face, preset, expect_closed=True, skip_tri=None, extent=None,
          sample_cap=400):
    """Returns (ok, report dict). Checks: topology, truth validity, counts vs faces, vertices on truth,
    sag of facet centroids vs preset chord, volume agreement."""
    rep = {}
    fs = faces_of(shape)
    rep["truth_valid"] = shape_valid(shape)
    rep["counts_match"] = (len(fs) == len(truth["faces"]) and
                           sum(truth["counts"].values()) == len(fs))
    topo = mesh_topology(verts, tris)
    rep["topology"] = topo
    ok = rep["truth_valid"] and rep["counts_match"]
    if expect_closed:
        ok = ok and topo["closed"] and topo["manifold"]
    quant = max(1e-6, 2.0 ** -23 * float(np.abs(verts).max()) * 2.5)
    rng = np.random.default_rng(0)
    worst_v, worst_sag = 0.0, 0.0
    skip = np.zeros(len(tris), bool) if skip_tri is None else skip_tri
    for fi, f in enumerate(fs):
        rec = truth["faces"][fi]
        sel = np.where((tri_face == fi) & ~skip)[0]
        if len(sel) == 0:
            continue
        vi = np.unique(tris[sel].reshape(-1))
        if rec["type"] in ("bspline", "other") and len(vi) > sample_cap:
            vi = rng.choice(vi, sample_cap, replace=False)
        dv = dist_to_surface(rec, verts[vi], f)
        worst_v = max(worst_v, float(dv.max()))
        cen = verts[tris[sel]].mean(axis=1)
        if rec["type"] in ("bspline", "other") and len(cen) > sample_cap:
            cen = cen[rng.choice(len(cen), sample_cap, replace=False)]
        ds = dist_to_surface(rec, cen, f)
        worst_sag = max(worst_sag, float(ds.max()))
    rep["vertex_dist_max"] = worst_v
    rep["quant"] = quant
    ttol = shape_tol_max(shape)
    rep["truth_tol_max"] = ttol
    rep["sag_max"] = worst_sag
    chord = preset["linear"]
    if preset["relative"]:
        chord = chord * (extent or 1.0)
    rep["chord_nominal"] = chord
    rep["sag_over_chord"] = worst_sag / chord if chord > 0 else 0.0
    ok = ok and worst_v <= quant + 1e-6 + ttol
    # a centroid can sit off the surface by about the facet sagitta; allow 1.05 x nominal, plus slack
    # for the angular criterion on tiny features (reported, hard-failed at 1.5 x)
    ok = ok and worst_sag <= 1.5 * chord + quant + ttol
    if expect_closed and topo["closed"]:
        vm, vt = mesh_volume(verts, tris), shape_volume(shape)
        rep["volume_mesh"], rep["volume_truth"] = vm, vt
        rel = abs(vm - vt) / max(abs(vt), 1e-9)
        rep["volume_rel_err"] = rel
        ok = ok and (vm > 0) and rel < 0.03
    rep["ok"] = bool(ok)
    return bool(ok), rep
