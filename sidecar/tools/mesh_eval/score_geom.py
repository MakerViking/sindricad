"""Exact distance engine for the mesh-recognition scorer (M1a).

Raw OCP + numpy + scipy only. Never import ``builder`` or any product module: the scorer and the
product gate must share no code (plan 4.6, scorer independence).

Two exact distances live here:

* ``score_TriMesh.query``: point -> triangle mesh, exact point-to-triangle (Ericson's Voronoi-region
  closest point), candidates from a cKDTree over the centroids of a subdivided copy of the triangles,
  with a provable stop rule (an unexamined sub-triangle is at least ``|p - c| - rad`` away).
* ``score_FaceSet.query``: point -> B-rep faces, exact projection.  For plane / cylinder / cone /
  sphere / torus every normal foot (critical point of the distance on the untrimmed surface) is
  computed in closed form; for anything else ``GeomAPI_ProjectPointOnSurf`` gives them.  Each foot is
  kept only when ``BRepClass_FaceClassifier`` puts its (period-normalised) UV inside the face; if the
  global minimum of the untrimmed surface is not inside, the exact distance to the face's boundary
  edges (closed form for lines and circles, ``Extrema_ExtPC`` otherwise) is taken as well.  The
  minimum over the face is attained either at an interior critical point or on the boundary, so
  this is exact.  Candidate faces come from a cKDTree over samples on the faces (upper bound) and
  then EVERY face whose bounding box is closer than the current best is evaluated (lower bound), so
  no candidate pruning can drop the true nearest face.

No tessellation enters any distance: the face samples are exact surface points evaluated from UV
(a tessellation is only used to choose where in UV to sample).
"""
from __future__ import annotations

import math

import numpy as np
from scipy.spatial import cKDTree

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.BRepGProp import BRepGProp
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.BRepTools import BRepTools
from OCP.Bnd import Bnd_Box
from OCP.Extrema import Extrema_ExtAlgo, Extrema_ExtFlag, Extrema_ExtPC
from OCP.GCPnts import GCPnts_AbscissaPoint
from OCP.GProp import GProp_GProps
from OCP.GeomAPI import GeomAPI_ProjectPointOnSurf
from OCP.GeomAbs import (GeomAbs_BezierSurface, GeomAbs_BSplineSurface, GeomAbs_Circle,
                         GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Line, GeomAbs_Plane,
                         GeomAbs_Sphere, GeomAbs_Torus, GeomAbs_Ellipse, GeomAbs_BSplineCurve,
                         GeomAbs_BezierCurve)
from OCP.GeomLProp import GeomLProp_SLProps
from OCP.TopAbs import (TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_IN, TopAbs_ON, TopAbs_REVERSED,
                        TopAbs_VERTEX)
from OCP.TopExp import TopExp, TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopTools import TopTools_IndexedMapOfShape
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt, gp_Pnt2d

TWO_PI = 2.0 * math.pi
SURF_KIND = {GeomAbs_Plane: "plane", GeomAbs_Cylinder: "cylinder", GeomAbs_Cone: "cone",
             GeomAbs_Sphere: "sphere", GeomAbs_Torus: "torus",
             GeomAbs_BSplineSurface: "bspline", GeomAbs_BezierSurface: "bspline"}
CURVE_KIND = {GeomAbs_Line: "line", GeomAbs_Circle: "circle", GeomAbs_Ellipse: "ellipse",
              GeomAbs_BSplineCurve: "bspline", GeomAbs_BezierCurve: "bspline"}
ANALYTIC = ("plane", "cylinder", "cone", "sphere", "torus")


def score_v(p):
    return np.array([p.X(), p.Y(), p.Z()], dtype=float)


def _ax3(ax):
    return (score_v(ax.Location()), score_v(ax.XDirection()), score_v(ax.YDirection()),
            score_v(ax.Direction()))


def _norm(a, axis=-1):
    return np.sqrt(np.einsum("...i,...i->...", a, a)) if axis == -1 else np.linalg.norm(a, axis=axis)


# ----------------------------------------------------------------------------------------------
# point to triangle
# ----------------------------------------------------------------------------------------------

def score_seg_closest(p, a, b):
    """Closest point on segment ab to p (rows broadcast). Returns (q, t)."""
    ab = b - a
    den = np.einsum("...i,...i->...", ab, ab)
    t = np.einsum("...i,...i->...", p - a, ab) / np.where(den > 0, den, 1.0)
    t = np.clip(np.where(den > 0, t, 0.0), 0.0, 1.0)
    return a + ab * t[..., None], t


def score_closest_point_triangle(p, a, b, c):
    """Exact closest point on triangle abc to p, vectorised over rows.

    Robust formulation (needles of height 1e-7 are real input): the candidates are the exact
    closest points on the three closed edges, plus the foot on the triangle's plane when a signed-
    area test puts it inside.  Every candidate is a point of the triangle, and the true closest
    point is one of them, so the minimum is exact.  (The textbook barycentric/Voronoi version loses
    all precision on needles: a point ON a 1e-7-high needle re-projected 3e-3 away.)
    Returns (q, region): 0 interior, 1..3 vertex a/b/c, 4 edge ab, 5 edge ac, 6 edge bc.
    """
    p, a, b, c = (np.asarray(x, dtype=float) for x in (p, a, b, c))
    p, a, b, c = np.broadcast_arrays(p, a, b, c)
    qab, tab = score_seg_closest(p, a, b)
    qac, tac = score_seg_closest(p, a, c)
    qbc, tbc = score_seg_closest(p, b, c)
    Q = np.stack([qab, qac, qbc], -2)
    d = np.stack([_norm(p - qab), _norm(p - qac), _norm(p - qbc)], -1)
    k = d.argmin(-1)
    best_d = np.take_along_axis(d, k[..., None], -1)[..., 0]
    q = np.take_along_axis(Q, k[..., None, None], -2)[..., 0, :]
    t = np.where(k == 0, tab, np.where(k == 1, tac, tbc))
    # region labels for edge winners: interior of the edge, or one of its two vertices
    ends = np.array([[1, 2], [1, 3], [2, 3]], dtype=np.int8)
    reg = np.where(t <= 0.0, ends[k, 0], np.where(t >= 1.0, ends[k, 1], (4 + k).astype(np.int8)))
    n = np.cross(b - a, c - a)
    nn = _norm(n)
    sc = np.maximum(np.maximum(_norm(b - a), _norm(c - a)), _norm(c - b)) ** 2
    ok = nn > 1e-14 * np.maximum(sc, 1e-300)
    nu = n / np.where(ok, nn, 1.0)[..., None]
    h = np.einsum("...i,...i->...", p - a, nu)
    qp = p - h[..., None] * nu
    wa = np.einsum("...i,...i->...", nu, np.cross(b - qp, c - qp))
    wb = np.einsum("...i,...i->...", nu, np.cross(c - qp, a - qp))
    wc = np.einsum("...i,...i->...", nu, np.cross(a - qp, b - qp))
    inside = ok & (wa >= 0) & (wb >= 0) & (wc >= 0)
    dp = np.abs(h)
    use = inside & (dp < best_d)
    q = np.where(use[..., None], qp, q)
    reg = np.where(use, np.int8(0), reg).astype(np.int8)
    return q, reg


def score_subdivide(tris, h, max_tris=4_000_000):
    """Longest-edge bisection until every edge is <= h. Returns (subtris, parent index)."""
    t = np.asarray(tris, dtype=float)
    par = np.arange(len(t))
    out_t, out_p = [], []
    while len(t):
        e = np.stack([_norm(t[:, 1] - t[:, 0]), _norm(t[:, 2] - t[:, 1]), _norm(t[:, 0] - t[:, 2])], 1)
        big = e.max(1) > h
        out_t.append(t[~big])
        out_p.append(par[~big])
        t, par, e = t[big], par[big], e[big]
        if not len(t):
            break
        if sum(len(x) for x in out_t) + 2 * len(t) > max_tris:
            out_t.append(t)       # give up refining: the stop rule uses the real radius below
            out_p.append(par)
            break
        k = e.argmax(1)
        idx = np.stack([k, (k + 1) % 3, (k + 2) % 3], 1)
        t = np.take_along_axis(t, idx[:, :, None], 1)
        m = 0.5 * (t[:, 0] + t[:, 1])
        t = np.concatenate([np.stack([t[:, 0], m, t[:, 2]], 1), np.stack([m, t[:, 1], t[:, 2]], 1)])
        par = np.concatenate([par, par])
    return np.concatenate(out_t), np.concatenate(out_p)


def score_ball_pairs(tree, P, rad, k0=8):
    """All (point, tree index) pairs with |P - x| < rad (rad per point), without Python lists:
    k-nearest queries with an upper bound, points grouped by log2 of their radius, k grown until
    the k-th neighbour is beyond the radius."""
    P = np.asarray(P, dtype=float)
    rad = np.asarray(rad, dtype=float)
    nt = tree.n
    outp, outi, outd = [], [], []
    if nt == 0 or len(P) == 0:
        z = np.zeros(0, np.int64)
        return z, z
    lvl = np.floor(np.log2(np.clip(rad, 1e-300, 1e300)))
    for L in np.unique(lvl):
        todo = np.nonzero(lvl == L)[0]
        kk = min(k0, nt)
        prev = 0
        while len(todo):
            bt = rad[todo]
            dd, ii = tree.query(P[todo], k=kk, distance_upper_bound=float(bt.max()))
            dd, ii = dd.reshape(len(todo), -1), ii.reshape(len(todo), -1)
            fin = dd < bt[:, None]
            # columns < prev were already emitted by the previous (smaller k) round
            r_, c_ = np.nonzero(fin[:, prev:])
            outp.append(todo[r_])
            outi.append(ii[r_, c_ + prev])
            if kk >= nt:
                break
            todo = todo[fin[:, -1]]
            prev = kk
            kk = min(kk * 4, nt)
    pi = np.concatenate(outp) if outp else np.zeros(0, np.int64)
    ii = np.concatenate(outi) if outi else np.zeros(0, np.int64)
    return pi, ii


class score_TriMesh:
    """Exact point -> triangle-mesh distance.

    Triangles are binned by their radius rad_i = max |centroid - vertex| (log2 bins); each bin has a
    cKDTree over its centroids.  A triangle is at least |p - c_i| - rad_i from p, so with an upper
    bound U(p) (exact distance to the triangles of the k nearest centroids) every triangle that can
    beat U lies within U + rad_max(bin) of p in its bin's tree: a ball query per bin is exhaustive.
    No subdivision, no tessellation floor.
    """

    def __init__(self, V, F, h=None):
        self.V = np.asarray(V, dtype=float)
        self.F = np.asarray(F, dtype=np.int64)
        self.A = self.V[self.F[:, 0]]
        self.B = self.V[self.F[:, 1]]
        self.C = self.V[self.F[:, 2]]
        nrm = np.cross(self.B - self.A, self.C - self.A)
        ln = _norm(nrm)
        self.nrm = nrm / np.where(ln > 0, ln, 1.0)[:, None]
        self.flat_ok = ln > 0                      # plane-distance bound only for real triangles
        D = float(_norm(self.V.max(0) - self.V.min(0))) if len(self.V) else 1.0
        self.D = D
        self.r_cap = h if h else D / 100.0
        cen = (self.A + self.B + self.C) / 3.0
        rad = np.max(np.stack([_norm(self.A - cen), _norm(self.B - cen), _norm(self.C - cen)], 1), 1)
        # index entries: small triangles as they are; big ones by sub-triangles that point at the
        # parent (the exact distance is always to the parent triangle)
        big = rad > self.r_cap
        ecen, erad, epar = [cen[~big]], [rad[~big]], [np.nonzero(~big)[0]]
        if big.any():
            sub, par = score_subdivide(np.stack([self.A[big], self.B[big], self.C[big]], 1), self.r_cap)
            sc = sub.mean(1)
            ecen.append(sc)
            erad.append(np.max(_norm(sub - sc[:, None, :]), 1))
            epar.append(np.nonzero(big)[0][par])
        ecen, erad, epar = np.concatenate(ecen), np.concatenate(erad), np.concatenate(epar)
        self.ecen, self.erad, self.epar = ecen, erad, epar
        self.seed_tree = cKDTree(ecen)
        lv = np.floor(np.log2(np.maximum(erad, 1e-9 * max(D, 1.0))))
        self.bins = []
        for L in np.unique(lv):
            idx = np.nonzero(lv == L)[0]
            self.bins.append((idx, cKDTree(ecen[idx]), float(erad[idx].max())))
        self.nsub = len(ecen)

    def _exact(self, P, tri):
        q, _ = score_closest_point_triangle(P, self.A[tri], self.B[tri], self.C[tri])
        return _norm(P - q), q

    def query_offset(self, P, off, init, chunk=4096):
        """min over triangles f of (dist(p, f) - off[f]), starting from the upper bound init (the
        value of a known triangle). Exact: in a bin, an entry whose centroid is farther than
        best + max(off) + rad_bin cannot beat best. Memory-bounded (chunked points, growing k)."""
        P = np.asarray(P, dtype=float).reshape(-1, 3)
        off = np.asarray(off, dtype=float)
        best = np.asarray(init, dtype=float).copy()
        omax = float(off.max()) if len(off) else 0.0
        n = len(P)
        for s0 in range(0, n, chunk):
            sl = np.arange(s0, min(n, s0 + chunk))
            Ps = P[sl]
            cb = best[sl]
            for idx, tree, rb in self.bins:
                bt_all = cb + omax + rb
                lvl = np.floor(np.log2(np.maximum(bt_all, 1e-300)))
                for L in np.unique(lvl):
                    todo = np.nonzero(lvl == L)[0]
                    kk, prev = min(8, len(idx)), 0
                    while len(todo):
                        bt = cb[todo] + omax + rb
                        dd, ii = tree.query(Ps[todo], k=kk, distance_upper_bound=float(bt.max()))
                        dd, ii = dd.reshape(len(todo), -1), ii.reshape(len(todo), -1)
                        fin = dd < bt[:, None]
                        r_, c_ = np.nonzero(fin[:, prev:])
                        c_ = c_ + prev
                        if len(r_):
                            pi = todo[r_]
                            ei = idx[ii[r_, c_]]
                            ti = self.epar[ei]
                            lb = dd[r_, c_] - self.erad[ei] - off[ti]
                            keep = lb < cb[pi]
                            if keep.any():
                                d, _ = self._exact(Ps[pi[keep]], ti[keep])
                                np.minimum.at(cb, pi[keep], d - off[ti[keep]])
                        if kk >= len(idx):
                            break
                        todo = todo[fin[:, -1]]
                        prev, kk = kk, min(kk * 4, len(idx))
            best[sl] = cb
        return best

    def query(self, P, chunk=20000, k0=4):
        P = np.asarray(P, dtype=float).reshape(-1, 3)
        n = len(P)
        best = np.full(n, np.inf)
        btri = np.full(n, -1, dtype=np.int64)
        bq = np.full((n, 3), np.nan)
        nt = len(self.F)
        if nt == 0 or n == 0:
            return best, btri, bq
        for s in range(0, n, chunk):
            sl = np.arange(s, min(n, s + chunk))
            Ps = P[sl]
            m = len(sl)
            k = min(k0, self.nsub)
            _, ii = self.seed_tree.query(Ps, k=k)
            ii = ii.reshape(m, -1)
            pi = np.repeat(np.arange(m), ii.shape[1])
            ti = self.epar[ii.reshape(-1)]
            cb = np.full(m, np.inf)
            ct = np.full(m, -1, dtype=np.int64)

            def take(pi, ti):
                d, _ = self._exact(Ps[pi], ti)
                np.minimum.at(cb, pi, d)
                win = d <= cb[pi]
                ct[pi[win]] = ti[win]

            take(pi, ti)
            eps = 1e-12 * max(1.0, self.D)
            for idx, tree, rb in self.bins:
                # every entry of this bin that can beat cb lies within cb + rb of p: k-nearest
                # with an upper bound, k grown until the k-th neighbour is beyond the bound
                bound = cb + rb
                lvl = np.floor(np.log2(np.maximum(bound, 1e-300)))
                live = cb > eps          # within eps of a triangle already: cannot improve more
                for L in np.unique(lvl[live]):
                    todo = np.nonzero((lvl == L) & live)[0]
                    kk = min(8, len(idx))
                    while len(todo):
                        bt = cb[todo] + rb
                        dd, ii = tree.query(Ps[todo], k=kk, distance_upper_bound=float(bt.max()))
                        dd, ii = dd.reshape(len(todo), -1), ii.reshape(len(todo), -1)
                        fin = dd < bt[:, None]
                        if fin.any():
                            r_, c_ = np.nonzero(fin)
                            pi = todo[r_]
                            ei = idx[ii[r_, c_]]
                            ti = self.epar[ei]
                            # cheap exact lower bounds before the full closest-point computation
                            lb = dd[r_, c_] - self.erad[ei]
                            pl = np.abs(np.einsum("ij,ij->i", Ps[pi] - self.A[ti], self.nrm[ti]))
                            lb = np.maximum(lb, np.where(self.flat_ok[ti], pl, 0.0))
                            keep = lb < cb[pi]
                            if keep.any():
                                take(pi[keep], ti[keep])
                        if kk >= len(idx):
                            break
                        todo = todo[fin[:, -1]]
                        kk = min(kk * 4, len(idx))
            best[sl] = cb
            btri[sl] = ct
            d, q = self._exact(Ps, ct)
            bq[sl] = q
        return best, btri, bq


# ----------------------------------------------------------------------------------------------
# B-rep faces
# ----------------------------------------------------------------------------------------------

def score_shape_map(shape, kind):
    m = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape, kind, m)
    return [m.FindKey(i) for i in range(1, m.Extent() + 1)], m


class score_Edge:
    __slots__ = ("idx", "edge", "kind", "degen", "a", "b", "length", "C", "N", "X", "Y", "r", "t0",
                 "t1", "adaptor", "vpts", "smp", "smp_half", "smp_tree", "ext")


def score_build_edge(i, e):
    E = score_Edge()
    E.smp = E.ext = None
    E.idx, E.edge = i, TopoDS.Edge_s(e)
    E.degen = bool(BRep_Tool.Degenerated_s(E.edge))
    vs = []
    ex = TopExp_Explorer(E.edge, TopAbs_VERTEX)
    while ex.More():
        vs.append(score_v(BRep_Tool.Pnt_s(TopoDS.Vertex_s(ex.Current()))))
        ex.Next()
    E.vpts = np.array(vs) if vs else np.zeros((0, 3))
    E.adaptor = None
    if E.degen:
        E.kind, E.length = "degen", 0.0
        E.a = E.b = E.vpts[0] if len(vs) else np.zeros(3)
        return E
    try:
        ad = BRepAdaptor_Curve(E.edge)
    except Exception:  # no 3D curve: fall back to vertices only
        E.kind, E.length = "point", 0.0
        E.a = E.vpts[0] if len(vs) else np.zeros(3)
        E.b = E.vpts[-1] if len(vs) else np.zeros(3)
        return E
    E.adaptor = ad
    E.t0, E.t1 = ad.FirstParameter(), ad.LastParameter()
    E.a, E.b = score_v(ad.Value(E.t0)), score_v(ad.Value(E.t1))
    ct = ad.GetType()
    E.kind = CURVE_KIND.get(ct, "other")
    if E.kind == "line":
        E.length = float(_norm(E.b - E.a))
    elif E.kind == "circle":
        c = ad.Circle()
        E.C, E.X, E.Y, E.N = _ax3(c.Position())
        E.r = c.Radius()
        E.length = E.r * (E.t1 - E.t0)
    else:
        try:
            E.length = float(GCPnts_AbscissaPoint.Length_s(ad))
        except Exception:
            E.length = float(_norm(E.b - E.a))
    return E


def score_edge_points(E, t):
    """Exact points on edge E at parameters t."""
    t = np.asarray(t, dtype=float)
    if E.kind == "line":
        s = (t - E.t0) / (E.t1 - E.t0) if E.t1 != E.t0 else np.zeros_like(t)
        return E.a + (E.b - E.a) * s[:, None]
    if E.kind == "circle":
        return E.C + E.r * (np.cos(t)[:, None] * E.X + np.sin(t)[:, None] * E.Y)
    if E.adaptor is None:
        return np.repeat(E.a[None], len(t), 0)
    return np.array([score_v(E.adaptor.Value(float(x))) for x in t])


def score_edge_bound_samples(E, n=65):
    """Samples on a curved edge plus a radius: every point of the edge is within E.smp_half of a
    sample (half the longest arc piece between consecutive samples)."""
    if getattr(E, "smp", None) is None:
        t = np.linspace(E.t0, E.t1, n)
        E.smp = score_edge_points(E, t)
        half = 0.0
        for a, b in zip(t[:-1], t[1:]):
            try:
                L = GCPnts_AbscissaPoint.Length_s(E.adaptor, float(a), float(b))
            except Exception:
                L = E.length
            half = max(half, 0.5 * L)
        E.smp_half = half * (1 + 1e-9) + 1e-12
        E.smp_tree = cKDTree(E.smp)
    return E.smp_tree, E.smp_half


def score_point_edges_dist(P, edges, ub=None):
    """Exact distance from points P (n,3) to a list of score_Edge. Returns (d, q).
    With ub, points whose distance provably cannot beat ub may come back as inf."""
    P = np.asarray(P, dtype=float)
    n = len(P)
    best = np.full(n, np.inf)
    bq = np.full((n, 3), np.nan)
    if n == 0:
        return best, bq

    def take(d, q):
        u = d < best
        best[u] = d[u]
        bq[u] = q[u]

    lines = [e for e in edges if e.kind == "line"]
    circs = [e for e in edges if e.kind == "circle"]
    others = [e for e in edges if e.kind not in ("line", "circle")]
    if lines:
        A = np.array([e.a for e in lines])
        B = np.array([e.b for e in lines])
        step = max(1, int(2_000_000 // max(1, len(lines))))
        for s in range(0, n, step):
            pp = P[s:s + step, None, :]
            q, _ = score_seg_closest(pp, A[None], B[None])
            d = _norm(pp - q)
            j = d.argmin(1)
            r = np.arange(len(j))
            sl = slice(s, s + step)
            dd, qq = d[r, j], q[r, j]
            u = dd < best[sl]
            best[sl] = np.where(u, dd, best[sl])
            bq[sl] = np.where(u[:, None], qq, bq[sl])
    for e in circs:
        w = P - e.C
        z = w @ e.N
        x, y = w @ e.X, w @ e.Y
        rho = np.hypot(x, y)
        th = np.arctan2(y, x)
        thn = e.t0 + np.mod(th - e.t0, TWO_PI)
        on_arc = (thn <= e.t1 + 1e-15) & (rho > 1e-12 * max(1.0, e.r))
        q = np.where(on_arc[:, None], e.C + e.r * (np.cos(thn)[:, None] * e.X + np.sin(thn)[:, None] * e.Y),
                     np.nan)
        d = np.where(on_arc, _norm(P - np.nan_to_num(q)), np.inf)
        take(d, np.nan_to_num(q))
        # endpoints (and the equidistant on-axis case)
        for end in (e.a, e.b):
            take(_norm(P - end), np.repeat(end[None], n, 0))
    for e in others:
        for end in (e.a, e.b):
            take(_norm(P - end), np.repeat(end[None], n, 0))
        if e.adaptor is None:
            for vp in e.vpts:
                take(_norm(P - vp), np.repeat(vp[None], n, 0))
            continue
        dd = np.full(n, np.inf)
        qq = np.full((n, 3), np.nan)
        lo, hi = min(e.t0, e.t1), max(e.t0, e.t1)
        tree, half = score_edge_bound_samples(e)
        ds, _ = tree.query(P)
        lim = best if ub is None else np.minimum(best, ub)
        need = np.nonzero(ds - half < lim)[0]          # exact lower bound: skip the rest
        ext = getattr(e, "ext", None)
        if ext is None:
            ext = e.ext = Extrema_ExtPC()
            ext.Initialize(e.adaptor, lo, hi, 1e-12)
        for i in need:
            ext.Perform(gp_Pnt(*P[i]))
            if not ext.IsDone():
                continue
            for k in range(1, ext.NbExt() + 1):
                d2 = ext.SquareDistance(k)
                if d2 < dd[i] * dd[i]:
                    dd[i] = math.sqrt(max(d2, 0.0))
                    qq[i] = score_v(ext.Point(k).Value())
        take(dd, qq)
    return best, bq


class score_Face:
    pass


def score_canon_frame(face_ad, kind):
    if kind == "plane":
        g = face_ad.Plane()
        return _ax3(g.Position()), {}
    if kind == "cylinder":
        g = face_ad.Cylinder()
        return _ax3(g.Position()), {"R": g.Radius()}
    if kind == "cone":
        g = face_ad.Cone()
        return _ax3(g.Position()), {"R": g.RefRadius(), "alpha": g.SemiAngle(), "apex": score_v(g.Apex())}
    if kind == "sphere":
        g = face_ad.Sphere()
        return _ax3(g.Position()), {"R": g.Radius()}
    if kind == "torus":
        g = face_ad.Torus()
        return _ax3(g.Position()), {"R": g.MajorRadius(), "r": g.MinorRadius()}
    return None, {}


def score_eval_uv(F, u, v):
    """Exact surface points at (u, v) for face F (closed form for analytic, adaptor otherwise)."""
    u = np.asarray(u, dtype=float)
    v = np.asarray(v, dtype=float)
    k = F.kind
    if k in ANALYTIC:
        O, X, Y, Z = F.frame
        cu, su = np.cos(u)[:, None], np.sin(u)[:, None]
        if k == "plane":
            return O + u[:, None] * X + v[:, None] * Y
        d = cu * X + su * Y
        p = F.par
        if k == "cylinder":
            return O + p["R"] * d + v[:, None] * Z
        if k == "cone":
            a = p["alpha"]
            return O + (p["R"] + v[:, None] * math.sin(a)) * d + v[:, None] * math.cos(a) * Z
        if k == "sphere":
            cv, sv = np.cos(v)[:, None], np.sin(v)[:, None]
            return O + p["R"] * cv * d + p["R"] * sv * Z
        if k == "torus":
            cv, sv = np.cos(v)[:, None], np.sin(v)[:, None]
            return O + (p["R"] + p["r"] * cv) * d + p["r"] * sv * Z
    return np.array([score_v(F.adaptor.Value(float(a), float(b))) for a, b in zip(u, v)])


class score_FaceSet:
    """All faces of a shape, ready for exact point -> face distance queries."""

    POLY_MIN = 8

    def __init__(self, shape, scale=None, class_tol=1e-9):
        self.shape = shape
        faces, _ = score_shape_map(shape, TopAbs_FACE)
        edges, emap = score_shape_map(shape, TopAbs_EDGE)
        self.edges = [score_build_edge(i, e) for i, e in enumerate(edges)]
        self._emap = emap
        self.class_tol = class_tol
        self.faces = []
        self.classifier = BRepClass_FaceClassifier()
        self.stats = {"classifier_calls": 0, "classifier_unknown": 0, "generic_proj_calls": 0,
                      "boundary_evals": 0, "pairs_evaluated": 0}
        lo_all = np.full(3, np.inf)
        hi_all = np.full(3, -np.inf)
        for i, f in enumerate(faces):
            F = score_Face()
            F.idx = i
            F.face = TopoDS.Face_s(f)
            F.adaptor = BRepAdaptor_Surface(F.face, True)
            F.kind = SURF_KIND.get(F.adaptor.GetType(), "other")
            F.frame, F.par = score_canon_frame(F.adaptor, F.kind)
            F.uvb = BRepTools.UVBounds_s(F.face)
            F.uper = F.kind in ("cylinder", "cone", "sphere", "torus") or bool(F.adaptor.IsUPeriodic())
            F.vper = F.kind == "torus" or (F.kind not in ANALYTIC and bool(F.adaptor.IsVPeriodic()))
            F.uperiod = TWO_PI if F.kind in ANALYTIC else (F.adaptor.UPeriod() if F.uper else 0.0)
            F.vperiod = TWO_PI if F.kind == "torus" else (F.adaptor.VPeriod() if F.vper else 0.0)
            F.surf = BRep_Tool.Surface_s(F.face) if F.kind not in ANALYTIC else None  # located copy
            ids = set()
            ex = TopExp_Explorer(F.face, TopAbs_EDGE)
            while ex.More():
                ids.add(emap.FindIndex(ex.Current()) - 1)
                ex.Next()
            F.edge_ids = sorted(ids)
            F.bedges = [self.edges[j] for j in F.edge_ids]
            box = Bnd_Box()
            BRepBndLib.AddOptimal_s(F.face, box, False, False)
            if box.IsVoid():
                F.lo = np.full(3, -np.inf)
                F.hi = np.full(3, np.inf)
            else:
                x0, y0, z0, x1, y1, z1 = box.Get()
                F.lo, F.hi = np.array([x0, y0, z0]), np.array([x1, y1, z1])
                lo_all = np.minimum(lo_all, F.lo)
                hi_all = np.maximum(hi_all, F.hi)
            gp = GProp_GProps()
            BRepGProp.SurfaceProperties_s(F.face, gp)
            F.area = abs(gp.Mass())
            F.centroid = score_v(gp.CentreOfMass())
            self.faces.append(F)
        self.lo_all, self.hi_all = lo_all, hi_all
        self.D = float(_norm(hi_all - lo_all)) if np.isfinite(lo_all).all() else 1.0
        self.scale = scale or self.D
        self.eps_gain = 1e-12 * max(1.0, self.scale)
        gap = 1e-9 * max(1.0, self.scale)
        self.LO = np.array([F.lo for F in self.faces]).reshape(-1, 3) - gap
        self.HI = np.array([F.hi for F in self.faces]).reshape(-1, 3) + gap
        self._bins = None
        self.samples = None

    # -------------------------------------------------------------------------------------- samples
    def sample(self, n_area=30000, edge_step=None, min_per_face=None, seed=0, deflection=None,
               edge_budget=40000):
        """Exact sample points ON the faces: area samples (random barycentric in UV triangles of a
        throwaway tessellation of a COPY, evaluated on the exact surface), edge samples (exact curve
        points, spacing edge_step) and vertices.  Returns dict P, face, w (area weight), kind."""
        rng = np.random.default_rng(seed)
        D = self.D
        if min_per_face is None:
            # 4 per face, down to 1 when the faces outnumber the area budget (faceted results)
            min_per_face = int(max(1, min(4, n_area // max(1, 4 * len(self.faces)))))
        tot_len = sum(E.length for E in self.edges if E.kind not in ("degen", "point"))
        # spacing D/1000, coarsened only when the edges would need more than edge_budget samples;
        # every edge keeps at least one interior sample (spikes live on wires)
        edge_step = edge_step or max(D / 1000.0, tot_len / max(edge_budget, 1))
        cp = BRepBuilderAPI_Copy(self.shape, True, False)
        copy = cp.Shape()
        lin = deflection or max(D / 400.0, 1e-4)
        BRepMesh_IncrementalMesh(copy, lin, False, 0.35, True)
        tot_area = sum(F.area for F in self.faces) or 1.0
        Ps, fs, ws, ks = [], [], [], []
        self.face_nsamp = np.zeros(len(self.faces), dtype=np.int64)
        T = self._tables()
        self.stats["samples_outside_dropped"] = 0
        for F in self.faces:
            nf = max(min_per_face, int(round(n_area * F.area / tot_area)))
            uv = self._face_uv_samples(F, cp, nf, rng)
            if uv is None or not len(uv):
                continue
            # a UV triangle of the throwaway mesh can cover a sliver OUTSIDE the trimmed face
            # (between a hole's chord and its arc): keep only samples the face really contains
            if T["poly_ok"][F.idx]:
                ins = self._inside_polygon(np.full(len(uv), F.idx), uv[:, 0], uv[:, 1])
            else:
                uu, vv = self._norm_uv(F, uv[:, 0], uv[:, 1])
                uv = np.column_stack([uu, vv])
                ins = np.fromiter((self._inside(F, a, b) for a, b in uv), dtype=bool, count=len(uv))
            self.stats["samples_outside_dropped"] += int((~ins).sum())
            uv = uv[ins]
            if not len(uv):
                continue
            P = score_eval_uv(F, uv[:, 0], uv[:, 1])
            Ps.append(P)
            fs.append(np.full(len(P), F.idx))
            ws.append(np.full(len(P), F.area / len(P)))
            ks.append(np.zeros(len(P), dtype=np.int8))
            self.face_nsamp[F.idx] = len(P)
        # edges: exact curve points; tag each with one face that uses the edge
        e2f = {}
        for F in self.faces:
            for j in F.edge_ids:
                e2f.setdefault(j, F.idx)
        for E in self.edges:
            if E.kind in ("degen", "point") or E.idx not in e2f:
                continue
            ne = int(min(400, max(1, math.ceil(E.length / edge_step) - 1)))
            t = np.linspace(E.t0, E.t1, ne + 2)[1:-1]
            P = score_edge_points(E, t)
            Ps.append(P)
            fs.append(np.full(len(P), e2f[E.idx]))
            ws.append(np.zeros(len(P)))
            ks.append(np.ones(len(P), dtype=np.int8))
        vts, _ = score_shape_map(self.shape, TopAbs_VERTEX)
        if vts:
            vp = np.array([score_v(BRep_Tool.Pnt_s(TopoDS.Vertex_s(v))) for v in vts])
            # tag vertices with the face whose sample is nearest (only used for the KD seed)
            Ps.append(vp)
            fs.append(np.full(len(vp), -1))
            ws.append(np.zeros(len(vp)))
            ks.append(np.full(len(vp), 2, dtype=np.int8))
        P = np.concatenate(Ps) if Ps else np.zeros((0, 3))
        fid = np.concatenate(fs) if fs else np.zeros(0, dtype=np.int64)
        self.samples = {"P": P, "face": fid, "w": np.concatenate(ws) if ws else np.zeros(0),
                        "kind": np.concatenate(ks) if ks else np.zeros(0, dtype=np.int8)}
        good = fid >= 0
        self._seed_tree = cKDTree(P[good]) if good.any() else None
        self._seed_face = fid[good]
        return self.samples

    def _face_uv_samples(self, F, cp, nf, rng):
        try:
            cf = TopoDS.Face_s(cp.ModifiedShape(F.face))
        except Exception:
            cf = None
        T = None
        if cf is not None:
            loc = TopLoc_Location()
            T = BRep_Tool.Triangulation_s(cf, loc)
        if T is not None and T.NbTriangles() > 0 and T.HasUVNodes():
            nn = T.NbNodes()
            uvn = np.array([[T.UVNode(i).X(), T.UVNode(i).Y()] for i in range(1, nn + 1)])
            xyz = np.array([score_v(T.Node(i)) for i in range(1, nn + 1)])
            tr = np.array([T.Triangle(i).Get() for i in range(1, T.NbTriangles() + 1)]) - 1
            a3 = 0.5 * _norm(np.cross(xyz[tr[:, 1]] - xyz[tr[:, 0]], xyz[tr[:, 2]] - xyz[tr[:, 0]]))
            if a3.sum() <= 0:
                a3 = np.ones(len(tr))
            pick = rng.choice(len(tr), nf, p=a3 / a3.sum())
            # strictly interior barycentric coordinates (never exactly on a UV chord)
            r1 = np.sqrt(rng.uniform(0.02, 0.98, nf))
            r2 = rng.uniform(0.02, 0.98, nf)
            w0, w1, w2 = 1 - r1, r1 * (1 - r2), r1 * r2
            t = tr[pick]
            return (uvn[t[:, 0]] * w0[:, None] + uvn[t[:, 1]] * w1[:, None] + uvn[t[:, 2]] * w2[:, None])
        # no triangulation: grid in the UV box, kept where the classifier says IN
        u0, u1, v0, v1 = F.uvb
        g = rng.random((max(nf * 8, 64), 2))
        uv = np.column_stack([u0 + (u1 - u0) * g[:, 0], v0 + (v1 - v0) * g[:, 1]])
        keep = [i for i in range(len(uv)) if self._inside(F, uv[i, 0], uv[i, 1])]
        return uv[keep[:nf]] if keep else None

    # ---------------------------------------------------------------------------------- classifier
    def _norm_uv(self, F, u, v):
        u0, u1, v0, v1 = F.uvb
        if F.uper and F.uperiod > 0:
            u = u0 + np.mod(u - u0 + 1e-12, F.uperiod) - 1e-12
        if F.vper and F.vperiod > 0:
            v = v0 + np.mod(v - v0 + 1e-12, F.vperiod) - 1e-12
        return u, v

    def _inside(self, F, u, v):
        self.stats["classifier_calls"] += 1
        self.classifier.Perform(F.face, gp_Pnt2d(float(u), float(v)), self.class_tol)
        st = self.classifier.State()
        if st == TopAbs_IN or st == TopAbs_ON:
            return True
        if st != 1:  # TopAbs_OUT == 1
            self.stats["classifier_unknown"] += 1
        return False

    # --------------------------------------------------------------------------------------- feet
    def _feet(self, F, P):
        """All normal feet on the untrimmed surface. Returns (d (k,m), u, v, Q (k,m,3), glb (m,),
        c0glob (m,)) where glb is a lower bound of the distance to the surface and c0glob says the
        smallest candidate is the global minimum of the untrimmed surface."""
        m = len(P)
        k = F.kind
        if k in ANALYTIC:
            O, X, Y, Z = F.frame
            w = P - O
            if k == "plane":
                h = w @ Z
                Q = P - h[:, None] * Z
                d = np.abs(h)
                return d[None], (w @ X)[None], (w @ Y)[None], Q[None], d, np.ones(m, bool)
            p = F.par
            z = w @ Z
            rad = w - z[:, None] * Z
            rho = _norm(rad)
            umid = 0.5 * (F.uvb[0] + F.uvb[1])
            dmid = math.cos(umid) * X + math.sin(umid) * Y
            small = rho <= 1e-12 * max(1.0, self.scale)
            e = np.where(small[:, None], dmid, rad / np.where(small, 1.0, rho)[:, None])
            ue = np.arctan2(e @ Y, e @ X)
            if k == "cylinder":
                R = p["R"]
                Qn = O + z[:, None] * Z + R * e
                Qf = O + z[:, None] * Z - R * e
                d = np.stack([np.abs(rho - R), rho + R])
                return (d, np.stack([ue, ue + math.pi]), np.stack([z, z]), np.stack([Qn, Qf]), d[0],
                        np.ones(m, bool))
            if k == "sphere":
                R = p["R"]
                r3 = _norm(w)
                sm = r3 <= 1e-12 * max(1.0, self.scale)
                e3 = np.where(sm[:, None], e, w / np.where(sm, 1.0, r3)[:, None])
                vv = np.arcsin(np.clip(e3 @ Z, -1.0, 1.0))
                uu = np.where(sm, ue, np.arctan2(e3 @ Y, e3 @ X))
                d = np.stack([np.abs(r3 - R), r3 + R])
                return (d, np.stack([uu, uu + math.pi]), np.stack([vv, -vv]),
                        np.stack([O + R * e3, O - R * e3]), d[0], np.ones(m, bool))
            if k == "cone":
                R, a = p["R"], p["alpha"]
                sa, ca = math.sin(a), math.cos(a)
                ds, us, vs, Qs = [], [], [], []
                for s in (1.0, -1.0):
                    du = s * e
                    g = sa * du + ca * Z
                    base = O + R * du
                    vstar = np.einsum("ij,ij->i", P - base, g)
                    Q = base + vstar[:, None] * g
                    ds.append(_norm(P - Q))
                    us.append(np.arctan2(du @ Y, du @ X))
                    vs.append(vstar)
                    Qs.append(Q)
                d = np.stack(ds)
                dap = _norm(P - p["apex"])
                glb = np.minimum(d.min(0), dap)
                return d, np.stack(us), np.stack(vs), np.stack(Qs), glb, d.min(0) <= dap
            if k == "torus":
                R, r = p["R"], p["r"]
                ds, us, vs, Qs = [], [], [], []
                for s in (1.0, -1.0):
                    du = s * e
                    uu = np.arctan2(du @ Y, du @ X)
                    rp = s * rho - R
                    vn = np.arctan2(z, rp)
                    mm = np.hypot(rp, z)
                    for vv, dd in ((vn, np.abs(mm - r)), (vn + math.pi, mm + r)):
                        Q = O + (R + r * np.cos(vv))[:, None] * du + (r * np.sin(vv))[:, None] * Z
                        ds.append(dd)
                        us.append(uu)
                        vs.append(vv)
                        Qs.append(Q)
                d = np.stack(ds)
                glb = d.min(0)
                c0 = np.ones(m, bool)
                if r > R:  # spindle torus: the axis crossings are singular points
                    hz = math.sqrt(r * r - R * R)
                    dax = np.minimum(_norm(P - (O + hz * Z)), _norm(P - (O - hz * Z)))
                    c0 = glb <= dax
                    glb = np.minimum(glb, dax)
                return d, np.stack(us), np.stack(vs), np.stack(Qs), glb, c0
        # generic surface: every extremum GeomAPI finds inside the face's UV box
        u0, u1, v0, v1 = F.uvb
        pr = getattr(F, "proj", None)
        if pr is None:
            # initialised once per face (the search grid is built once), Perform per point
            # Grad + local minima only: identical minima to MINMAX (5e-9) and fewer candidates.
            # The Tree algorithm was measured to MISS interior minima Grad finds: never use it.
            pr = F.proj = GeomAPI_ProjectPointOnSurf()
            pr.Init(F.surf, u0, u1, v0, v1, 1e-12, Extrema_ExtAlgo.Extrema_ExtAlgo_Grad)
            pr.SetExtremaFlag(Extrema_ExtFlag.Extrema_ExtFlag_MIN)
        cand = []
        for i in range(m):
            self.stats["generic_proj_calls"] += 1
            row = []
            try:
                pr.Perform(gp_Pnt(*P[i]))
                for j in range(1, pr.NbPoints() + 1):
                    uu, vv = pr.Parameters(j)
                    row.append((pr.Distance(j), uu, vv, score_v(pr.Point(j))))
            except Exception:
                pass
            cand.append(row)
        kk = max(1, max((len(r) for r in cand), default=1))
        d = np.full((kk, m), np.inf)
        U = np.zeros((kk, m))
        V = np.zeros((kk, m))
        Q = np.zeros((kk, m, 3))
        for i, row in enumerate(cand):
            for j, (dd, uu, vv, qq) in enumerate(row):
                d[j, i], U[j, i], V[j, i], Q[j, i] = dd, uu, vv, qq
        return d, U, V, Q, np.zeros(m), np.zeros(m, bool)

    def face_distance(self, F, P, ub=None):
        """Exact distance from P to face F, or inf where it cannot beat ub. Returns (d, Q, UV)."""
        P = np.asarray(P, dtype=float)
        m = len(P)
        ub = np.full(m, np.inf) if ub is None else np.asarray(ub, dtype=float)
        res = np.full(m, np.inf)
        resQ = np.full((m, 3), np.nan)
        resUV = np.full((m, 2), np.nan)
        if m == 0:
            return res, resQ, resUV
        self.stats["pairs_evaluated"] += m
        if F.kind not in ANALYTIC:
            # cheap lower bound first: the bounding box
            bd = _norm(np.maximum(np.maximum(F.lo - P, 0.0), P - F.hi))
            act = bd < ub
            if not act.all():
                sub = np.nonzero(act)[0]
                if not len(sub):
                    return res, resQ, resUV
                d2, q2, uv2 = self.face_distance_generic(F, P[sub], ub[sub])
                res[sub], resQ[sub], resUV[sub] = d2, q2, uv2
                return res, resQ, resUV
            return self.face_distance_generic(F, P, ub)
        d, U, V, Q, glb, c0glob = self._feet(F, P)
        act = glb < ub
        if not act.any():
            return res, resQ, resUV
        order = np.argsort(d, axis=0)
        cols = np.arange(m)
        found = np.zeros(m, bool)
        need_b = act.copy()
        for j in range(d.shape[0]):
            oj = order[j]
            dj = d[oj, cols]
            cand = act & ~found & (dj < ub)
            if not cand.any():
                continue
            ii = np.nonzero(cand)[0]
            uu, vv = self._norm_uv(F, U[oj[ii], ii], V[oj[ii], ii])
            ins = np.array([self._inside(F, a, b) for a, b in zip(uu, vv)], dtype=bool)
            hit = ii[ins]
            res[hit] = dj[hit]
            resQ[hit] = Q[oj[hit], hit]
            resUV[hit, 0], resUV[hit, 1] = uu[ins], vv[ins]
            found[hit] = True
            if j == 0:
                need_b[hit[c0glob[hit]]] = False
        nb = np.nonzero(need_b & (glb < np.minimum(res, ub)))[0]
        if len(nb):
            self.stats["boundary_evals"] += len(nb)
            bd, bq = score_point_edges_dist(P[nb], F.bedges, np.minimum(res[nb], ub[nb]))
            u = bd < res[nb]
            t = nb[u]
            res[t], resQ[t] = bd[u], bq[u]
            resUV[t] = np.nan
        res[res >= ub] = np.inf
        return res, resQ, resUV

    def face_distance_generic(self, F, P, ub):
        m = len(P)
        d, U, V, Q, _, _ = self._feet(F, P)
        res = np.full(m, np.inf)
        resQ = np.full((m, 3), np.nan)
        resUV = np.full((m, 2), np.nan)
        order = np.argsort(d, axis=0)
        cols = np.arange(m)
        found = np.zeros(m, bool)
        for j in range(d.shape[0]):
            oj = order[j]
            dj = d[oj, cols]
            cand = ~found & np.isfinite(dj) & (dj < ub)
            ii = np.nonzero(cand)[0]
            if not len(ii):
                continue
            uu, vv = self._norm_uv(F, U[oj[ii], ii], V[oj[ii], ii])
            ins = np.array([self._inside(F, a, b) for a, b in zip(uu, vv)], dtype=bool)
            hit = ii[ins]
            res[hit] = dj[hit]
            resQ[hit] = Q[oj[hit], hit]
            resUV[hit, 0], resUV[hit, 1] = uu[ins], vv[ins]
            found[hit] = True
        nb = np.arange(m)  # GeomAPI gives no global-minimum guarantee: always check the boundary
        self.stats["boundary_evals"] += len(nb)
        bd, bq = score_point_edges_dist(P[nb], F.bedges, np.minimum(res, ub))
        u = bd < res
        res[u], resQ[u] = bd[u], bq[u]
        resUV[u] = np.nan
        res[res >= ub] = np.inf
        return res, resQ, resUV

    # ----------------------------------------------------------------------------------- query
    def _tables(self):
        """Per-face arrays for the batched plane path and CSR tables of line / circle edges."""
        if getattr(self, "_tab", None) is not None:
            return self._tab
        nf = len(self.faces)
        T = {}
        T["is_plane"] = np.array([F.kind == "plane" for F in self.faces], dtype=bool)
        fr = [F.frame if F.kind == "plane" else (np.zeros(3),) * 4 for F in self.faces]
        T["O"] = np.array([f[0] for f in fr]).reshape(nf, 3)
        T["X"] = np.array([f[1] for f in fr]).reshape(nf, 3)
        T["Y"] = np.array([f[2] for f in fr]).reshape(nf, 3)
        T["Z"] = np.array([f[3] for f in fr]).reshape(nf, 3)
        lptr, lidx, cptr, cidx = [0], [], [0], []
        T["has_other"] = np.zeros(nf, dtype=bool)
        for F in self.faces:
            for E in F.bedges:
                if E.kind == "line":
                    lidx.append(E.idx)
                elif E.kind == "circle":
                    cidx.append(E.idx)
                else:
                    T["has_other"][F.idx] = True
            lptr.append(len(lidx))
            cptr.append(len(cidx))
        T["lptr"], T["lidx"] = np.array(lptr), np.array(lidx, dtype=np.int64)
        T["cptr"], T["cidx"] = np.array(cptr), np.array(cidx, dtype=np.int64)
        # exact polygon path: planar faces bounded only by line edges, with more than POLY_MIN
        # edges (the classifier costs ~2.4 us per edge per call; merged faceted regions carry
        # thousands). Segments in the plane's own (u, v) = ((p-O).X, (p-O).Y), every occurrence,
        # DIRECTED as the face traverses them, with the ends of each edge's PCURVE on this face
        # (BRep_Tool.UVPoints: what BRepClass_FaceClassifier classifies against; on a tolerant
        # face the 3D vertex points sit up to the vertex tolerance away from them, 0.27 mm on
        # thingi-446787). Consecutive ends need not be bit-identical (ulp gaps, tolerance
        # gaps): _inside_polygon is a winding number, which a far gap cannot flip, and it
        # hands any point whose sum is not an integer to the classifier.
        T["poly_ok"] = np.zeros(nf, dtype=bool)
        sptr, segs = [0], []
        for F in self.faces:
            if F.kind == "plane" and not T["has_other"][F.idx] and \
                    T["cptr"][F.idx + 1] == T["cptr"][F.idx] and len(F.bedges) > self.POLY_MIN:
                O, X, Y, _ = F.frame
                ex = TopExp_Explorer(F.face, TopAbs_EDGE)
                while ex.More():
                    e = TopoDS.Edge_s(ex.Current())
                    ex.Next()
                    ori = e.Orientation()
                    if ori != TopAbs_FORWARD and ori != TopAbs_REVERSED:
                        continue          # INTERNAL / EXTERNAL edges do not bound the face
                    E = self.edges[self._emap.FindIndex(e) - 1]
                    if E.kind != "line":
                        continue
                    # pcurve ends in PARAMETER order, then the face's direction of travel
                    pa, pb = gp_Pnt2d(), gp_Pnt2d()
                    try:
                        BRep_Tool.UVPoints_s(e, F.face, pa, pb)
                        sg = (pa.X(), pa.Y(), pb.X(), pb.Y())
                    except Exception:     # no pcurve: the 3D curve ends, projected
                        a, b = E.a - O, E.b - O
                        sg = (a @ X, a @ Y, b @ X, b @ Y)
                    if ori == TopAbs_REVERSED:
                        sg = (sg[2], sg[3], sg[0], sg[1])
                    segs.append(sg)
                T["poly_ok"][F.idx] = True
            sptr.append(len(segs))
        T["sptr"] = np.array(sptr)
        T["segs"] = np.array(segs, dtype=float).reshape(-1, 4)
        E = self.edges
        T["LA"] = np.array([e.a for e in E]).reshape(-1, 3)
        T["LB"] = np.array([e.b for e in E]).reshape(-1, 3)
        z3 = np.zeros(3)
        T["CC"] = np.array([e.C if e.kind == "circle" else z3 for e in E]).reshape(-1, 3)
        T["CN"] = np.array([e.N if e.kind == "circle" else z3 for e in E]).reshape(-1, 3)
        T["CX"] = np.array([e.X if e.kind == "circle" else z3 for e in E]).reshape(-1, 3)
        T["CY"] = np.array([e.Y if e.kind == "circle" else z3 for e in E]).reshape(-1, 3)
        T["Cr"] = np.array([e.r if e.kind == "circle" else 0.0 for e in E])
        T["Ct0"] = np.array([e.t0 if e.kind == "circle" else 0.0 for e in E])
        T["Ct1"] = np.array([e.t1 if e.kind == "circle" else 0.0 for e in E])
        self._tab = T
        return T

    @staticmethod
    def _expand(ptr, fi):
        """CSR expansion: for each pair j, the table rows ptr[fi[j]] .. ptr[fi[j]+1]."""
        start, cnt = ptr[fi], ptr[fi + 1] - ptr[fi]
        tot = int(cnt.sum())
        if tot == 0:
            return np.zeros(0, np.int64), np.zeros(0, np.int64)
        grp = np.repeat(np.arange(len(fi)), cnt)
        off = np.arange(tot) - np.repeat(np.cumsum(cnt) - cnt, cnt)
        return grp, np.repeat(start, cnt) + off

    def boundary_pairs(self, P, fi):
        """Exact distance from P[j] to the boundary edges of face fi[j] (batched lines and
        circles, Extrema for anything else). Returns (d, q)."""
        T = self._tables()
        m = len(fi)
        best = np.full(m, np.inf)
        bq = np.full((m, 3), np.nan)

        def reduce(grp, d, q):
            if not len(grp):
                return
            order = np.lexsort((d, grp))
            g, first = np.unique(grp[order], return_index=True)
            w = order[first]
            u = d[w] < best[g]
            best[g[u]] = d[w][u]
            bq[g[u]] = q[w][u]

        for c0 in range(0, m, 20000):
            sl = np.arange(c0, min(m, c0 + 20000))
            grp, li = self._expand(T["lptr"], fi[sl])
            if len(grp):
                ei = T["lidx"][li]
                pp = P[sl][grp]
                q, _ = score_seg_closest(pp, T["LA"][ei], T["LB"][ei])
                reduce(sl[grp], _norm(pp - q), q)
            grp, ci = self._expand(T["cptr"], fi[sl])
            if len(grp):
                ei = T["cidx"][ci]
                pp = P[sl][grp]
                C, N, X, Y, r = T["CC"][ei], T["CN"][ei], T["CX"][ei], T["CY"][ei], T["Cr"][ei]
                t0, t1 = T["Ct0"][ei], T["Ct1"][ei]
                w = pp - C
                x = np.einsum("ij,ij->i", w, X)
                y = np.einsum("ij,ij->i", w, Y)
                th = t0 + np.mod(np.arctan2(y, x) - t0, TWO_PI)
                on = (th <= t1 + 1e-15) & (np.hypot(x, y) > 1e-12 * np.maximum(1.0, r))
                qa = C + r[:, None] * (np.cos(th)[:, None] * X + np.sin(th)[:, None] * Y)
                da = np.where(on, _norm(pp - qa), np.inf)
                reduce(sl[grp], da, qa)
                for ends in (T["LA"][ei], T["LB"][ei]):
                    reduce(sl[grp], _norm(pp - ends), ends)
        for j in np.nonzero(T["has_other"][fi])[0]:
            F = self.faces[int(fi[j])]
            oth = [E for E in F.bedges if E.kind not in ("line", "circle")]
            d, q = score_point_edges_dist(P[j][None], oth)
            if d[0] < best[j]:
                best[j], bq[j] = d[0], q[0]
        return best, bq

    def _eval_planes(self, P, pi, fi, ub):
        """Batched exact distance to planar faces: closed-form foot, classifier on its UV, the
        boundary when the foot is outside. Returns (d, Q, UV), inf where it cannot beat ub."""
        T = self._tables()
        m = len(pi)
        w = P[pi] - T["O"][fi]
        h = np.einsum("ij,ij->i", w, T["Z"][fi])
        d = np.abs(h)
        u = np.einsum("ij,ij->i", w, T["X"][fi])
        v = np.einsum("ij,ij->i", w, T["Y"][fi])
        Q = P[pi] - h[:, None] * T["Z"][fi]
        res = np.full(m, np.inf)
        resQ = np.full((m, 3), np.nan)
        resUV = np.full((m, 2), np.nan)
        act = np.nonzero(d < ub)[0]
        if not len(act):
            return res, resQ, resUV
        self.stats["pairs_evaluated"] += len(act)
        faces = self.faces
        ins = np.zeros(len(act), dtype=bool)
        po = T["poly_ok"][fi[act]]
        if po.any():
            j = np.nonzero(po)[0]
            ins[j] = self._inside_polygon(fi[act[j]], u[act[j]], v[act[j]])
        j = np.nonzero(~po)[0]
        if len(j):
            ins[j] = np.fromiter((self._inside(faces[int(fi[act[k]])], u[act[k]], v[act[k]]) for k in j),
                                 dtype=bool, count=len(j))
        hit = act[ins]
        res[hit], resQ[hit] = d[hit], Q[hit]
        resUV[hit, 0], resUV[hit, 1] = u[hit], v[hit]
        out = act[~ins]
        if len(out):
            self.stats["boundary_evals"] += len(out)
            bd, bq = self.boundary_pairs(P[pi[out]], fi[out])
            res[out], resQ[out] = bd, bq
        res[res >= ub] = np.inf
        return res, resQ, resUV

    def _inside_polygon(self, fi, u, v):
        """Inside test against all line edges of a planar face (holes included): the winding
        number of the directed boundary loops (pcurve ends, see _tables), summed as signed angles, and
        inside iff it is ODD. Parity of the winding number equals even-odd, so a hole or a whole
        face that winds the "wrong" way still classifies right, and a slit edge used twice
        cancels. Unlike a parity RAY it has no special case when the ray would pass through a
        corner or run along a collinear edge (the old ray test miscounted exactly there).
        A point ON a segment (ends included, to 1e-12 relative) is inside, as the classifier's
        ON is in _inside, so the two paths agree on the boundary too. Where the sum is not
        within 1e-6 of an integer (a wire whose pcurve ends do not meet, e.g. tolerance gaps)
        the answer comes from BRepClass_FaceClassifier. That matters on tolerant faces:
        a point ON the pcurve polygon can be 0.09 mm from the 3D edge (thingi-190248)."""
        T = self._tables()
        fi = np.asarray(fi, dtype=np.int64)
        u = np.asarray(u, dtype=float)
        v = np.asarray(v, dtype=float)
        self.stats["polygon_tests"] = self.stats.get("polygon_tests", 0) + len(fi)
        out = np.zeros(len(fi), dtype=bool)
        cnt = T["sptr"][fi + 1] - T["sptr"][fi]
        csum = np.cumsum(cnt)
        c0, n = 0, len(fi)
        while c0 < n:
            # chunks of about 2M point-segment pairs (memory), at least one point
            base = csum[c0 - 1] if c0 else 0
            c1 = max(c0 + 1, int(np.searchsorted(csum, base + 2_000_000, side="right")))
            sl = np.arange(c0, min(n, c1))
            c0 = int(sl[-1]) + 1
            grp, si = self._expand(T["sptr"], fi[sl])
            if not len(grp):
                continue
            S = T["segs"][si]
            uu, vv = u[sl][grp], v[sl][grp]
            ax, ay = S[:, 0] - uu, S[:, 1] - vv
            bx, by = S[:, 2] - uu, S[:, 3] - vv
            cr, dt = ax * by - ay * bx, ax * bx + ay * by
            ang = np.arctan2(cr, dt)
            w = np.bincount(grp, weights=ang, minlength=len(sl)) / TWO_PI
            k = np.rint(w)
            out[sl] = (np.abs(k) % 2) == 1
            # ON a segment (ends included): the angle sum is not defined there; the face owns
            # its boundary (the classifier answers ON, which _inside counts as inside)
            sc = np.maximum(np.maximum(ax * ax + ay * ay, bx * bx + by * by), 1e-300)
            on = np.bincount(grp, weights=((np.abs(cr) <= 1e-12 * sc) & (dt <= 0)).astype(float),
                             minlength=len(sl)) > 0
            out[sl[on]] = True
            bad = np.nonzero((np.abs(w - k) > 1e-6) & ~on)[0]
            if len(bad):
                self.stats["polygon_fallbacks"] = self.stats.get("polygon_fallbacks", 0) + len(bad)
                for j in bad:
                    g = sl[j]
                    out[g] = self._inside(self.faces[int(fi[g])], u[g], v[g])
        return out

    def _pair_lb(self, P, pi, fi):
        """Exact lower bound of the distance from P[pi] to face fi: the distance to the untrimmed
        surface (closed form) or to the face's bounding box (generic surfaces)."""
        T = self._tables()
        lb = np.zeros(len(pi))
        pl = T["is_plane"][fi]
        if pl.any():
            j = np.nonzero(pl)[0]
            lb[j] = np.abs(np.einsum("ij,ij->i", P[pi[j]] - T["O"][fi[j]], T["Z"][fi[j]]))
        j = np.nonzero(~pl)[0]
        if len(j):
            order = j[np.argsort(fi[j], kind="stable")]
            ff = fi[order]
            cuts = np.nonzero(np.diff(ff))[0] + 1
            for grp, f in zip(np.split(order, cuts), ff[np.r_[0, cuts]]):
                F = self.faces[int(f)]
                bd = _norm(np.maximum(np.maximum(F.lo - P[pi[grp]], 0.0), P[pi[grp]] - F.hi))
                if F.kind in ANALYTIC:
                    glb = self._feet(F, P[pi[grp]])[4]
                    bd = np.maximum(bd, glb)
                lb[grp] = bd
        return lb

    def _eval_pairs(self, P, pi, fi, best, bf, bQ, bUV):
        if not len(pi):
            return
        lb = self._pair_lb(P, pi, fi)
        # a candidate must be able to improve the best by more than eps_gain (1e-12 x scale):
        # points on shared edges are otherwise "closer" to every neighbour by 1e-16
        eg = self.eps_gain
        keep = lb < best[pi] - eg
        pi, fi, lb = pi[keep], fi[keep], lb[keep]
        if not len(pi):
            return
        order = np.lexsort((lb, pi))
        pi, fi, lb = pi[order], fi[order], lb[order]
        start = np.r_[0, np.nonzero(np.diff(pi))[0] + 1]
        cnt = np.diff(np.r_[start, len(pi)])
        rank = np.arange(len(pi)) - np.repeat(start, cnt)
        T = self._tables()
        for r in range(int(rank.max()) + 1):
            sel = np.nonzero((rank == r) & (lb < best[pi] - eg))[0]
            if not len(sel):
                continue
            rp, rf = pi[sel], fi[sel]          # every point at most once per round
            pl = T["is_plane"][rf]
            if pl.any():
                j = np.nonzero(pl)[0]
                d, Q, UV = self._eval_planes(P, rp[j], rf[j], best[rp[j]])
                u = d < best[rp[j]]
                t = rp[j][u]
                best[t], bf[t], bQ[t], bUV[t] = d[u], rf[j][u], Q[u], UV[u]
            j = np.nonzero(~pl)[0]
            if len(j):
                o = j[np.argsort(rf[j], kind="stable")]
                ff = rf[o]
                cuts = np.nonzero(np.diff(ff))[0] + 1
                for grp, f in zip(np.split(o, cuts), ff[np.r_[0, cuts]]):
                    gp_ = rp[grp]
                    d, Q, UV = self.face_distance(self.faces[int(f)], P[gp_], best[gp_])
                    u = d < best[gp_]
                    t = gp_[u]
                    best[t], bf[t], bQ[t], bUV[t] = d[u], f, Q[u], UV[u]

    def _box_bins(self):
        if self._bins is None:
            hd = 0.5 * _norm(self.HI - self.LO)
            cen = 0.5 * (self.HI + self.LO)
            fin = np.isfinite(hd)
            bins = []
            if (~fin).any():
                bins.append((np.nonzero(~fin)[0], None, np.inf))
            idx = np.nonzero(fin)[0]
            if len(idx):
                lv = np.floor(np.log2(np.maximum(hd[idx], 1e-12 * max(1.0, self.scale))))
                for L in np.unique(lv):
                    sel = idx[lv == L]
                    bins.append((sel, cKDTree(cen[sel]), float(hd[sel].max())))
            self._bins = bins
        return self._bins

    def _box_pairs(self, P, rad):
        out_p, out_f = [], []
        n = len(P)
        for sel, tree, hmax in self._box_bins():
            if tree is None:
                out_p.append(np.repeat(np.arange(n), len(sel)))
                out_f.append(np.tile(sel, n))
                continue
            pi, ii = score_ball_pairs(tree, P, rad + hmax)
            out_p.append(pi)
            out_f.append(sel[ii])
        if not out_p:
            return np.zeros(0, np.int64), np.zeros(0, np.int64)
        pi = np.concatenate(out_p)
        fi = np.concatenate(out_f)
        bd = _norm(np.maximum(np.maximum(self.LO[fi] - P[pi], 0.0), P[pi] - self.HI[fi]))
        keep = bd < rad[pi]
        return pi[keep], fi[keep]

    def query(self, P, k_seed=4):
        """Exact distance from every point to the nearest face. Returns (d, face, Q, UV).

        Seed candidates (faces of the k nearest samples) give an exact upper bound; then every
        face whose bounding box is closer than that bound is evaluated, so the result is exact.
        Candidates are evaluated in rounds by ascending exact lower bound, which keeps the
        classifier calls near one per point."""
        P = np.asarray(P, dtype=float).reshape(-1, 3)
        n = len(P)
        nf = len(self.faces)
        best = np.full(n, np.inf)
        bf = np.full(n, -1, dtype=np.int64)
        bQ = np.full((n, 3), np.nan)
        bUV = np.full((n, 2), np.nan)
        if n == 0 or nf == 0:
            return best, bf, bQ, bUV
        if self.samples is None:
            self.sample()
        seen = np.zeros(0, dtype=np.int64)
        if self._seed_tree is not None:
            kk = min(k_seed, len(self._seed_face))
            _, ii = self._seed_tree.query(P, k=kk)
            ii = ii.reshape(n, -1)
            key = np.unique(np.arange(n, dtype=np.int64)[:, None] * nf + self._seed_face[ii])
            self._eval_pairs(P, key // nf, key % nf, best, bf, bQ, bUV)
            seen = key
        if not np.isfinite(best).all():
            # no seed face reached (cannot happen with samples on every face, kept for safety)
            miss = np.nonzero(~np.isfinite(best))[0]
            key = (miss[:, None] * nf + np.arange(nf)[None]).reshape(-1)
            self._eval_pairs(P, key // nf, key % nf, best, bf, bQ, bUV)
            seen = np.union1d(seen, key)
        # a point already within eps_gain of a face cannot improve by more than eps_gain
        open_ = np.nonzero(best > self.eps_gain)[0]
        pi, fi = self._box_pairs(P[open_], best[open_])
        pi = open_[pi]
        if len(pi):
            key = pi * nf + fi
            if len(seen):
                m = ~np.isin(key, seen)
                pi, fi = pi[m], fi[m]
            self._eval_pairs(P, pi, fi, best, bf, bQ, bUV)
        return best, bf, bQ, bUV

    # ----------------------------------------------------------------------------- curvature
    def min_curv_radius(self, fidx, Q, UV):
        """Smallest principal radius of curvature of the face at foot points (inf on planes)."""
        out = np.full(len(fidx), np.inf)
        for f in np.unique(fidx):
            if f < 0:
                continue
            F = self.faces[int(f)]
            sel = np.nonzero(fidx == f)[0]
            if F.kind == "plane":
                continue
            if F.kind in ("cylinder", "sphere"):
                out[sel] = F.par["R"]
                continue
            if F.kind not in ANALYTIC:
                for i in sel:
                    if not np.isfinite(UV[i]).all():
                        continue      # boundary foot: no UV; the facet keeps s_geom = 0 (strict)
                    pr = GeomLProp_SLProps(F.surf, float(UV[i, 0]), float(UV[i, 1]), 2, 1e-9)
                    if pr.IsCurvatureDefined():
                        kmax = max(abs(pr.MaxCurvature()), abs(pr.MinCurvature()))
                        out[i] = 1.0 / kmax if kmax > 0 else np.inf
                continue
            O, X, Y, Z = F.frame
            if F.kind == "cone":
                w = Q[sel] - O
                rho = _norm(w - (w @ Z)[:, None] * Z)
                out[sel] = np.maximum(rho, 1e-12) / abs(math.cos(F.par["alpha"]))
                continue
            if F.kind == "torus":
                # principal radii r and (R + r cos v) / cos v. On a spindle torus (R < r) a point
                # past the axis has |R + r cos v| as its distance to the axis, so cos v is taken
                # from the foot's own v when known, else the smaller radius of both branches
                R_, r_ = F.par["R"], F.par["r"]
                w = Q[sel] - O
                rho = _norm(w - (w @ Z)[:, None] * Z)
                vv = UV[sel, 1]
                cands = [np.where(np.isfinite(vv), np.cos(vv), (rho - R_) / r_)]
                cands.append(np.where(np.isfinite(vv), np.cos(vv), (-rho - R_) / r_))
                r2 = np.full(len(sel), np.inf)
                for c in cands:
                    ok = (np.abs(c) <= 1 + 1e-9) & (np.abs(c) > 1e-12)
                    rr = np.abs((R_ + r_ * c) / np.where(ok, c, 1.0))
                    r2 = np.minimum(r2, np.where(ok, rr, np.inf))
                out[sel] = np.minimum(r_, r2)
        return out
