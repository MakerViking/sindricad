"""The import result gate: does the B-rep a mesh import built match the mesh?

M2 of the surface-recognition plan (`.fable/m2/m2-design.md`, sections 2.1 to
2.4). One pure function, `check_result(shape, mesh, profile)`, judges every
result the import ladder in builder.py (`_Ladder`) is about to ship, against the
triangles of the file the user picked. It answers pass, or the first item that
refused and a code the app words (`file.import.check.<code>`); nothing here
repairs anything.

Items, in fail-fast order (cheap and decisive first):

  G8  topology: free edges no longer than the mesh's own boundary, no
      non-manifold edge, no closed shell enclosing nothing or inside out, no
      closed part of the mesh lost, every edge of a closed shell used once in
      each sense
  G7  the loosest tolerance in the result
  G3a point loops (an edge inside its own vertex: BRepCheck accepts it, Split
      cannot cut through it)
  G1  BRepCheck_Analyzer
  G2  slits (a merged flat face folded back on itself)
  G4  every (welded) mesh vertex within b_v of the result
  G5  every mesh facet's interior on the right side of the face that explains
      its three vertices
  G6  every point of the result within the signed local bound of the mesh
  G9  a winding-number veto: inside the mesh is inside the result
  G10 a volume veto

b_v, the "same shape" bar, is per gated BODY: max(BV_ABS, BV_REL x D), D that
body's bounding-box diagonal. On a fit attempt (R2:fit) G4 to G6 use
FIT_BAR_FACTOR x b_v: today's fitter is off the mesh by up to ~11 b_v
(0.035 mm) and Thomas has not decided D4 yet, so the factor is one named
constant (10.0 = option B; 1.0 = option A).

The bars are Python constants on purpose (never JSON: the 0.1.241 dead-engine
trap) and pinned by test_import_gate.py::test_bars_are_sealed. This module
must not import builder, tools/mesh_eval/* or any score*.py, and the scorer
must not import it (an AST test holds both): a gate that shared the eval's code
would grade its own homework.
"""
from __future__ import annotations

import math
import os
import threading
import time
import traceback
from dataclasses import dataclass, field

import numpy as np

import errors



def _gate_threads():
    """Worker threads for the gate's numpy chunk loops (G9 winding numbers, G6
    residuals, G9's near-mesh screen, the edge-segment pairs of G4). numpy
    releases the GIL on these arrays and every row is independent, so a
    threaded run is bit-identical to a serial one (results are placed by chunk
    index; the G6 chunks combine by or/min). At most 4: each thread in flight
    holds one chunk's temporaries (measured +160 MB on Thomas's case and
    +650 MB on a 115k-face result at 8). `SINDRI_GATE_THREADS=1` runs serial."""
    try:
        n = int(os.environ.get("SINDRI_GATE_THREADS") or 0)
    except ValueError:
        n = 0
    if n <= 0:
        n = min(4, os.cpu_count() or 1)
    return max(1, n)


_THREADS = _gate_threads()
_POOL = None


def _pool():
    global _POOL
    if _POOL is None:
        from concurrent.futures import ThreadPoolExecutor
        _POOL = ThreadPoolExecutor(max_workers=_THREADS, thread_name_prefix="gate")
    return _POOL


def _pmap(fn, items, tick=None):
    """[fn(x) for x in items] on the gate's thread pool, in order. `tick` runs
    on the CALLING thread only (the import's heartbeat), after every item when
    serial and every 0.2 s while the pool works, so a slow chunk can never
    open a gap in the heartbeat. A tick that raises (a cancelled import)
    cancels the items not yet started."""
    items = list(items)
    if _THREADS <= 1 or len(items) <= 1:
        out = []
        for x in items:
            out.append(fn(x))
            if tick:
                tick()
        return out
    from concurrent.futures import ALL_COMPLETED, wait

    futs = [_pool().submit(fn, x) for x in items]
    try:
        pending = set(futs)
        while pending:
            _done, pending = wait(pending, timeout=0.2, return_when=ALL_COMPLETED)
            if tick:
                tick()
    except BaseException:
        _ = [f.cancel() for f in futs]
        raise
    return [f.result() for f in futs]

# --- sealed bars and settings (test_bars_are_sealed pins every value) -------
BV_ABS = 1e-3            # mm  } b_v(body) = max(BV_ABS, BV_REL * D_body)
BV_REL = 2e-5            #     }
TOL_CAP_FACETED = 0.1    # mm, == builder._FIT_EDGE_TOL_CAP (asserted by the test)
FIT_BAR_FACTOR = 10.0    # b_v multiplier for G4/G5/G6 on R2:fit attempts ONLY (D4: 10.0 = B, 1.0 = A)
G1_SHAPE_FACE_CAP = 8_000
G1_SHELL_FACE_CAP = 20_000   # BRepCheck_Shell / _Solid in face mode up to this many faces per body
R2M_SAMPLES = {"faceted": 20_000, "light": 20_000}
R2M_EDGE_SHARE = 0.30
SCAFFOLD_ANG = 0.5       # rad
SCAFFOLD_TRI_BUDGET = 200_000
WN_PAIR_BUDGET = 1e8
WN_MIN, WN_MAX = 500, 2000
FEATURE_ANGLE = 30.0     # deg
SAG_GRID = 8
SEED = 0
UNSAMPLED_AREA_MAX = 0.01   # share of result area G6 may leave unsampled before it refuses
EDGE_SAMPLE_DEFLECTION = 0.1  # x min bar: chordal deflection of the gate's own edge polylines
CHUNK = 5_000
_INSIDE_PAIRS = 1 << 16    # point x segment pairs per block of the in-face test (not a bar: same bits at any size)
FACET_INDEX_BUDGET = 3_000_000   # points spread on the facets for the nearest-facet search
EXACT_FAR_MAX = 200      # G4 vertices measured by BRepExtrema when nothing in reach claimed them
SPECK_AREA_SHARE = 1e-4  # a zero-volume closed component this small (share of all closed area) is dropped

PROFILES = ("faceted", "light")

ORDER = ("G8", "G7", "G3a", "G1", "G2", "G4", "G5", "G6", "G9", "G10")


def bv_of(diag):
    """b_v for a body of bounding-box diagonal `diag`."""
    return max(BV_ABS, BV_REL * float(diag))


class _Refused(Exception):
    def __init__(self, item, code, **detail):
        super().__init__(f"{item} {code}")
        self.item, self.code, self.detail = item, code, detail


# ============================================================================
# The mesh side
# ============================================================================

@dataclass(frozen=True)
class Mesh:
    tri: np.ndarray            # (n, 3, 3) float64, after weld and collapse-drop, oriented per closed component
    V: np.ndarray              # (m, 3) welded vertices
    F: np.ndarray              # (n, 3) indices into V
    D: float                   # file bbox diagonal (reported; bars use per-body D)
    weld_eps: float
    welded: int
    collapsed: int
    needles: int
    closed: bool
    nonmanifold_edges: int
    components: int
    closed_components: int
    boundary_length: float
    convex_sign: np.ndarray    # per facet: +1 convex, -1 concave, 0 mixed/flat/none
    normals: np.ndarray        # unit facet normals (0 for needles)
    areas: np.ndarray
    flipped_components: int = 0
    volume: float = 0.0
    specks: int = 0
    extra: dict = field(default_factory=dict)


def _read_triangles(path, fmt):
    fmt = (fmt or os.path.splitext(path)[1].lstrip(".")).lower()
    if fmt == "stl":
        size = os.path.getsize(path)
        with open(path, "rb") as fh:
            head = fh.read(84)
        if len(head) == 84:
            n = int(np.frombuffer(head[80:84], "<u4")[0])
            if 84 + 50 * n == size:
                rec = np.dtype([("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")])
                data = np.fromfile(path, dtype=rec, count=n, offset=84)
                return data["v"].astype(np.float64)
    import meshblob
    verts, idx = meshblob.read_mesh_file(path, fmt)
    verts = np.asarray(verts, np.float64).reshape(-1, 3)
    idx = np.asarray(idx, np.int64).reshape(-1, 3)
    return verts[idx]


def _weld(tri):
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    from scipy.spatial import cKDTree

    P = tri.reshape(-1, 3)
    lo, hi = P.min(axis=0), P.max(axis=0)
    D = float(np.linalg.norm(hi - lo))
    big = float(np.abs(P).max()) if len(P) else 0.0
    ulp32 = float(np.spacing(np.float32(big))) if big > 0 else 0.0
    eps = max(1e-6 * D, 4.0 * ulp32)
    U, inv = np.unique(P, axis=0, return_inverse=True)
    inv = inv.reshape(-1)
    merged = 0
    if len(U) > 1 and eps > 0:
        pairs = cKDTree(U).query_pairs(eps, output_type="ndarray")
        if len(pairs):
            g = coo_matrix((np.ones(len(pairs)), (pairs[:, 0], pairs[:, 1])), shape=(len(U), len(U)))
            ncomp, lab = connected_components(g, directed=False)
            # representative = the lowest-index vertex of each cluster (deterministic)
            first_idx = np.full(ncomp, len(U), np.int64)
            np.minimum.at(first_idx, lab, np.arange(len(U)))
            merged = len(U) - ncomp
            U = U[first_idx]
            inv = lab[inv]
    F = inv.reshape(-1, 3)
    return U, F, D, eps, merged


def _components(F, nv):
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components

    n = len(F)
    if n == 0:
        return 0, np.zeros(0, np.int64)
    # triangles joined through shared edges: build edge -> triangles
    e = np.sort(np.stack([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]], axis=1), axis=2).reshape(-1, 2)
    t = np.repeat(np.arange(n), 3)
    key = e[:, 0].astype(np.int64) * (nv + 1) + e[:, 1]
    order = np.argsort(key, kind="stable")
    ks, ts = key[order], t[order]
    same = ks[1:] == ks[:-1]
    a, b = ts[:-1][same], ts[1:][same]
    g = coo_matrix((np.ones(len(a)), (a, b)), shape=(n, n))
    return connected_components(g, directed=False)


def _edge_table(F, nv):
    """Undirected edges: (key-sorted) arrays of (i, j, tri, k) and counts."""
    n = len(F)
    a = F[:, [0, 1, 2]].reshape(-1)
    b = F[:, [1, 2, 0]].reshape(-1)
    lo, hi = np.minimum(a, b), np.maximum(a, b)
    key = lo.astype(np.int64) * (nv + 1) + hi
    tri = np.repeat(np.arange(n), 3)
    k = np.tile(np.arange(3), n)
    order = np.argsort(key, kind="stable")
    return key[order], lo[order], hi[order], tri[order], k[order], a[order], b[order]


def _winding_numbers(P, tri, tick=None):
    """Generalized winding number of every point of P (k, 3) w.r.t. triangles
    (n, 3, 3) (Van Oosterom & Strackee solid angles). Orientation: outward
    facing triangles give +1 inside. Coordinates are kept as separate (k, n)
    planes so each step is one flat numpy pass (5x faster than the (k, n, 3)
    einsum form, measured on 1,700 points x 58k triangles)."""
    P = np.asarray(P, np.float64)
    out = np.zeros(len(P))
    n = len(tri)
    if n == 0 or len(P) == 0:
        return out
    A = [np.ascontiguousarray(tri[:, 0, i]) for i in range(3)]
    B = [np.ascontiguousarray(tri[:, 1, i]) for i in range(3)]
    C = [np.ascontiguousarray(tri[:, 2, i]) for i in range(3)]
    def rows(s, m):
        p = P[s:s + m]
        ax, ay, az = (A[i][None, :] - p[:, i:i + 1] for i in range(3))
        bx, by, bz = (B[i][None, :] - p[:, i:i + 1] for i in range(3))
        cx, cy, cz = (C[i][None, :] - p[:, i:i + 1] for i in range(3))
        la = np.sqrt(ax * ax + ay * ay + az * az)
        lb = np.sqrt(bx * bx + by * by + bz * bz)
        lc = np.sqrt(cx * cx + cy * cy + cz * cz)
        det = ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)
        den = la * lb * lc
        den += (ax * bx + ay * by + az * bz) * lc
        den += (bx * cx + by * cy + bz * cz) * la
        den += (cx * ax + cy * ay + cz * az) * lb
        # each row is its own sum, so the chunk size does not change a bit
        out[s:s + m] = np.arctan2(det, den).sum(axis=1) / (2.0 * math.pi)

    # ~1.5M point x triangle pairs per chunk (per thread when threaded)
    k = max(1, min(len(P), int(1_500_000 // (n * _THREADS)) or 1))
    _pmap(lambda s: rows(s, k), range(0, len(P), k), tick)
    return out


def load_mesh(path, fmt=None, tick=None):
    """The file's triangles, welded, as the gate compares against them."""
    return mesh_from_triangles(_read_triangles(path, fmt), tick=tick)


def _comp_boxes(V, F, lab, ncomp):
    """(lo, hi) per component, vectorised over triangles."""
    T = V[F]
    lo = np.full((ncomp, 3), np.inf)
    hi = np.full((ncomp, 3), -np.inf)
    if len(F):
        np.minimum.at(lo, lab, T.min(axis=1))
        np.maximum.at(hi, lab, T.max(axis=1))
    return lo, hi


def _box_pairs(ids, lo, hi, vol, same=None, tick=None, block=1024):
    """(inner, outer) pairs of `ids` whose boxes nest (inner's box inside
    outer's) and whose |volume| is strictly larger on the outer side: the only
    pairs a containment test can say yes to. Vectorised in row blocks, so a
    plate of 1,000 separate parts is 1,000 x 1,000 comparisons in numpy, not
    a Python double loop. `same` (per id) restricts pairs to equal labels (one
    3MF object, one solid)."""
    ids = np.asarray(ids, np.int64)
    if len(ids) < 2:
        return np.zeros(0, np.int64), np.zeros(0, np.int64)
    L, H, A = lo[ids], hi[ids], np.abs(vol[ids])
    S = None if same is None else np.asarray(same)[ids]
    out_i, out_j = [], []
    for s in range(0, len(ids), block):
        li, hi_, ai = L[s:s + block], H[s:s + block], A[s:s + block]
        m = ((L[None, :, :] <= li[:, None, :]).all(axis=2)
             & (hi_[:, None, :] <= H[None, :, :]).all(axis=2)
             & (A[None, :] > ai[:, None]))
        if S is not None:
            m &= S[None, :] == S[s:s + block, None]
        r, c = np.nonzero(m)
        out_i.append(ids[r + s])
        out_j.append(ids[c])
        if tick:
            tick()
    return np.concatenate(out_i), np.concatenate(out_j)


def nesting_flips(order, parent_of, outward, evidence):
    """Which closed shells (or mesh components) to flip, by the PARENT rule
    (D10, fixed after the M2a review): `order` lists ids outermost first (by
    |volume|, descending), `parent_of[i]` is the smallest shell that encloses
    i (or -1), `outward[i]` its own sign, `evidence[i]` whether |V| is big
    enough for that sign to mean anything.

    A shell with no parent must face out. A shell inside a parent must face
    the other way from what the parent ends up facing (a cavity in an object,
    an island in a cavity), but only two mismatches are evidence of an
    inverted file: the parent was itself flipped (the whole nest was written
    inside out), or the child faces IN inside a cavity (an inverted island).
    An OUTWARD shell inside an outward parent that was not flipped is a second
    object that overlaps or sits inside the first (two parts of a plate, a
    speck inside a part): it stays as it is, its own body, exactly as before
    D10. Counting depth over every enclosing shell flipped such a part into a
    cavity, which silently deleted it (STL) or made a negative solid (3MF).

    Shared by `mesh_from_triangles` and builder `_orient_shells` so the mesh
    the gate reads and the shape it judges are oriented by one rule."""
    final_out, flip = {}, {}
    for i in order:
        p = parent_of.get(i, -1)
        out = bool(outward[i])
        if p < 0:
            want_flip = not out
        else:
            expected_out = not final_out[p]
            if out == expected_out:
                want_flip = False
            elif flip[p]:
                want_flip = True
            else:
                want_flip = not out
        want_flip = want_flip and bool(evidence[i])
        flip[i] = want_flip
        final_out[i] = out != want_flip
    return flip


def _speck_ids(ids, vol, area, diag, total_area):
    """Closed components that enclose (next to) nothing AND are tiny next to
    the file: |V| <= b_v x area (the G8 empty-solid bar) with an area at most
    SPECK_AREA_SHARE of every closed component's together. A zero-volume speck
    of a few hundredths of a mm2 beside a real part (thingi-437350: 6 of them)
    is not geometry anyone can use, and G8 refused the whole file for it. A big
    zero-volume shell (touching parts) is NOT a speck and still refuses."""
    out = []
    for c in ids:
        if abs(vol[c]) <= bv_of(diag[c]) * area[c] and area[c] <= SPECK_AREA_SHARE * total_area:
            out.append(c)
    return out


def _topology(F, nv):
    ncomp, lab = _components(F, nv)
    key, lo, hi, et, ek, ea, eb = _edge_table(F, nv)
    if len(key):
        starts = np.r_[0, np.nonzero(key[1:] != key[:-1])[0] + 1]
        counts = np.diff(np.r_[starts, len(key)])
    else:
        starts = counts = np.zeros(0, np.int64)
    boundary = counts == 1
    nonman = counts > 2
    comp_open = np.zeros(ncomp, bool)
    bad = starts[boundary | nonman]
    if len(bad):
        comp_open[np.unique(lab[et[bad]])] = True
    return ncomp, lab, (key, lo, hi, et, ek, starts, counts, boundary, nonman), comp_open


def mesh_from_triangles(tri, tick=None):
    """A `Mesh` from raw triangles (n, 3, 3): weld, drop collapsed triangles,
    drop zero-volume specks, keep only the vertices a triangle still uses,
    orient each closed component by the parent rule (`nesting_flips`), and
    read the topology the gate needs. `tick` is called through every loop that
    grows with the part count."""
    tick = tick or (lambda: None)
    tri = np.asarray(tri, np.float64).reshape(-1, 3, 3)
    V, F, D, eps, merged = _weld(tri) if len(tri) else (np.zeros((0, 3)), np.zeros((0, 3), np.int64), 0.0, 0.0, 0)
    keep = (F[:, 0] != F[:, 1]) & (F[:, 1] != F[:, 2]) & (F[:, 2] != F[:, 0])
    collapsed = int((~keep).sum())
    F = F[keep]
    tick()

    def signed_parts(F, ncomp, lab):
        T = V[F]
        cr = np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0])
        dbl = np.linalg.norm(cr, axis=1)
        comp_vol = np.zeros(ncomp)
        comp_area = np.zeros(ncomp)
        if len(F):
            vol6 = np.einsum("ij,ij->i", T[:, 0], np.cross(T[:, 1], T[:, 2]))
            np.add.at(comp_vol, lab, vol6 / 6.0)
            np.add.at(comp_area, lab, 0.5 * dbl)
        return comp_vol, comp_area

    ncomp, lab, topo, comp_open = _topology(F, len(V))
    comp_vol, comp_area = signed_parts(F, ncomp, lab)
    clo, chi = _comp_boxes(V, F, lab, ncomp)
    diag = np.linalg.norm(chi - clo, axis=1) if ncomp else np.zeros(0)
    closed_ids = [c for c in range(ncomp) if not comp_open[c]]
    total_closed = float(comp_area[closed_ids].sum()) if closed_ids else 0.0
    specks = _speck_ids(closed_ids, comp_vol, comp_area, diag, total_closed) if len(closed_ids) > 1 else []
    if specks:
        drop = np.zeros(ncomp, bool)
        drop[specks] = True
        F = F[~drop[lab]]
        ncomp, lab, topo, comp_open = _topology(F, len(V))
        comp_vol, comp_area = signed_parts(F, ncomp, lab)
        clo, chi = _comp_boxes(V, F, lab, ncomp)
        closed_ids = [c for c in range(ncomp) if not comp_open[c]]
    tick()
    # Only the vertices some kept triangle uses: a vertex of a collapsed
    # triangle (a, a, c) or of a dropped speck is not on the mesh, and G4
    # measured it (a clean box went to the reference scan, 8.7 mm "off").
    used = np.unique(F) if len(F) else np.zeros(0, np.int64)
    if len(used) != len(V):
        remap = np.full(len(V), -1, np.int64)
        remap[used] = np.arange(len(used))
        V = V[used]
        F = remap[F]
        if len(F):
            ncomp, lab, topo, comp_open = _topology(F, len(V))
        closed_ids = [c for c in range(ncomp) if not comp_open[c]]
    nv = len(V)
    key, lo, hi, et, ek, starts, counts, boundary, nonman = topo
    b_idx = starts[boundary]
    boundary_length = float(np.linalg.norm(V[lo[b_idx]] - V[hi[b_idx]], axis=1).sum()) if len(b_idx) else 0.0
    closed = bool(len(F)) and not boundary.any() and not nonman.any()
    T = V[F]
    cr = np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0])
    dbl = np.linalg.norm(cr, axis=1)
    areas = 0.5 * dbl
    # A needle is a triangle of (near) zero HEIGHT, three distinct vertices:
    # twice its area under eps x its longest edge. (eps x D, an area that grows
    # with D squared, called every facet of a 0.5 mm cube on a 300 mm part a
    # needle and zeroed its normals.)
    if len(F):
        longest = np.max(np.stack([np.linalg.norm(T[:, 1] - T[:, 0], axis=1),
                                   np.linalg.norm(T[:, 2] - T[:, 1], axis=1),
                                   np.linalg.norm(T[:, 0] - T[:, 2], axis=1)], axis=1), axis=1)
    else:
        longest = np.zeros(0)
    needle_tol = eps * longest
    ok = dbl > needle_tol
    needles = int((~ok).sum())

    # --- orient closed components by the parent rule ----------------------
    flipped = 0
    comp_vol, comp_area = signed_parts(F, ncomp, lab)
    if closed_ids:
        clo, chi = _comp_boxes(V, F, lab, ncomp)
        parent_of = {}
        if len(closed_ids) > 1:
            inner, outer = _box_pairs(closed_ids, clo, chi, comp_vol, tick=tick)
            if len(inner):
                # one winding-number pass per candidate encloser, over every
                # component its box may hold (one probe vertex each)
                tri_order = np.argsort(lab, kind="stable")
                tstart = np.r_[0, np.cumsum(np.bincount(lab, minlength=ncomp))]
                probe = {int(c): V[F[tri_order[tstart[c]], 0]] for c in np.unique(inner)}
                enclosers = {}
                for d in np.unique(outer):
                    kids = inner[outer == d]
                    Td = T[tri_order[tstart[d]:tstart[d + 1]]]
                    w = _winding_numbers(np.array([probe[int(k)] for k in kids]), Td, tick=tick)
                    for k, wk in zip(kids, w):
                        if abs(wk) > 0.5:
                            enclosers.setdefault(int(k), []).append(int(d))
                    tick()
                parent_of = {k: min(ds, key=lambda d: abs(comp_vol[d])) for k, ds in enclosers.items()}
        order = sorted(closed_ids, key=lambda c: -abs(comp_vol[c]))
        evidence = {c: abs(comp_vol[c]) > 1e-9 * max(comp_area[c], 1e-30) * max(D, 1.0) for c in closed_ids}
        outward = {c: comp_vol[c] > 0 for c in closed_ids}
        flips = nesting_flips(order, parent_of, outward, evidence)
        flip = np.zeros(ncomp, bool)
        flip[[c for c, f in flips.items() if f]] = True
        if flip.any():
            flipped = int(flip.sum())
            sel = flip[lab]
            F = F.copy()
            F[sel] = F[sel][:, [0, 2, 1]]
            T = V[F]
            cr = np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0])
            comp_vol[flip] *= -1
            key, lo, hi, et, ek, ea, eb = _edge_table(F, nv)
            if len(key):
                starts = np.r_[0, np.nonzero(key[1:] != key[:-1])[0] + 1]
                counts = np.diff(np.r_[starts, len(key)])
    tick()
    normals = np.zeros_like(cr)
    normals[ok] = cr[ok] / dbl[ok, None]

    # --- convexity sign per facet from its non-feature manifold edges -----
    convex = np.zeros(len(F), np.int8)
    if len(F):
        two = np.nonzero(counts == 2)[0]
        i0, i1 = starts[two], starts[two] + 1
        ta, tb = et[i0], et[i1]
        good = ok[ta] & ok[tb]
        ta, tb, i1g = ta[good], tb[good], i1[good]
        cosang = np.einsum("ij,ij->i", normals[ta], normals[tb])
        nonfeat = cosang >= math.cos(math.radians(FEATURE_ANGLE))
        # the vertex of tb that is not on the shared edge
        opp_b = F[tb, (ek[i1g] + 2) % 3]
        h = np.einsum("ij,ij->i", V[opp_b] - V[F[ta, 0]], normals[ta])
        scale = np.sqrt(np.maximum(areas[tb], 1e-300))
        flat_tol = 1e-9 * np.maximum(scale, 1e-12)
        s = np.where(h < -flat_tol, 1, np.where(h > flat_tol, -1, 0)).astype(np.int8)
        s = np.where(nonfeat, s, 0)
        conv = np.zeros(len(F), np.int64)
        conc = np.zeros(len(F), np.int64)
        for arr, val in ((conv, 1), (conc, -1)):
            m = s == val
            np.add.at(arr, ta[m], 1)
            np.add.at(arr, tb[m], 1)
        convex = np.where((conv > 0) & (conc == 0), 1, np.where((conc > 0) & (conv == 0), -1, 0)).astype(np.int8)

    vol = float(comp_vol[[c for c in range(ncomp) if not comp_open[c]]].sum()) if ncomp else 0.0
    return Mesh(tri=T, V=V, F=F, D=D, weld_eps=eps, welded=int(merged), collapsed=collapsed,
                needles=needles, closed=closed, nonmanifold_edges=int(nonman.sum()),
                components=int(ncomp), closed_components=int(len(closed_ids)),
                boundary_length=boundary_length, convex_sign=convex, normals=normals,
                areas=areas, flipped_components=flipped, volume=vol, specks=len(specks),
                extra={"labels": lab, "comp_open": comp_open})


# ============================================================================
# The result side: per-face geometry the items share
# ============================================================================

_PLANE, _CYL, _CONE, _SPHERE, _TORUS, _OTHER = range(6)


class _Face:
    __slots__ = ("idx", "body", "kind", "face", "sign", "O", "X", "Y", "Z", "R", "r", "ang",
                 "uv_segs", "uperiodic", "vperiodic", "umin", "vmin", "bbox", "area", "bands")


def _surface_record(face_ts, rec):
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_SurfaceType as ST
    from OCP.TopAbs import TopAbs_REVERSED
    from OCP.gp import gp_Pnt, gp_Vec

    ad = BRepAdaptor_Surface(face_ts, True)
    t = ad.GetType()

    def ax(a3):
        o, x, y, z = a3.Location(), a3.XDirection(), a3.YDirection(), a3.Direction()
        return (np.array([o.X(), o.Y(), o.Z()]), np.array([x.X(), x.Y(), x.Z()]),
                np.array([y.X(), y.Y(), y.Z()]), np.array([z.X(), z.Y(), z.Z()]))

    rec.R = rec.r = rec.ang = 0.0
    rec.uperiodic = rec.vperiodic = False
    if t == ST.GeomAbs_Plane:
        rec.kind = _PLANE
        rec.O, rec.X, rec.Y, rec.Z = ax(ad.Plane().Position())
        # A plane's D1 IS its frame's X and Y, so the D1 test below always
        # reads + for a plane: skip the evaluation (bit-identical sign)
        rec.sign = -1.0 if face_ts.Orientation() == TopAbs_REVERSED else 1.0
        return ad
    elif t == ST.GeomAbs_Cylinder:
        c = ad.Cylinder()
        rec.kind, rec.R = _CYL, c.Radius()
        rec.O, rec.X, rec.Y, rec.Z = ax(c.Position())
        rec.uperiodic = True
    elif t == ST.GeomAbs_Cone:
        c = ad.Cone()
        rec.kind, rec.R, rec.ang = _CONE, c.RefRadius(), c.SemiAngle()
        rec.O, rec.X, rec.Y, rec.Z = ax(c.Position())
        rec.uperiodic = True
    elif t == ST.GeomAbs_Sphere:
        c = ad.Sphere()
        rec.kind, rec.R = _SPHERE, c.Radius()
        rec.O, rec.X, rec.Y, rec.Z = ax(c.Position())
        rec.uperiodic = True
    elif t == ST.GeomAbs_Torus:
        c = ad.Torus()
        rec.kind, rec.R, rec.r = _TORUS, c.MajorRadius(), c.MinorRadius()
        rec.O, rec.X, rec.Y, rec.Z = ax(c.Position())
        rec.uperiodic = rec.vperiodic = True
    else:
        rec.kind = _OTHER
        rec.O = rec.X = rec.Y = rec.Z = np.zeros(3)
    # orientation: + when the analytic "outward" direction my formulas use
    # agrees with the face's material-outward normal
    u0 = 0.5 * (ad.FirstUParameter() + ad.LastUParameter())
    v0 = 0.5 * (ad.FirstVParameter() + ad.LastVParameter())
    if not (math.isfinite(u0) and math.isfinite(v0)):
        u0 = v0 = 0.0
    p, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
    ad.D1(u0, v0, p, du, dv)
    n = _cross3((du.X(), du.Y(), du.Z()), (dv.X(), dv.Y(), dv.Z()))
    if rec.kind == _OTHER:
        mine = n
    else:
        _, _, grad = _analytic(rec, np.array([[p.X(), p.Y(), p.Z()]]))
        mine = grad[0]
    s = 1.0 if (n[0] * mine[0] + n[1] * mine[1] + n[2] * mine[2]) >= 0 else -1.0
    if face_ts.Orientation() == TopAbs_REVERSED:
        s = -s
    rec.sign = s
    return ad


def _cross3(a, b):
    """Cross product of two 3-vectors in plain floats (np.cross costs ~25 us a
    call, 1.8 s on a 39k-face result)."""
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def _analytic(rec, P):
    """(signed distance along the analytic outward direction, uv, unit outward
    direction) of points P (k, 3) to the face's untrimmed analytic surface."""
    d = P - rec.O
    k = rec.kind
    if k == _PLANE:
        n = np.asarray(_cross3(rec.X, rec.Y))
        n = n / np.linalg.norm(n)
        uv = np.stack([d @ rec.X, d @ rec.Y], axis=1)
        return d @ n, uv, np.broadcast_to(n, P.shape)
    x, y, z = d @ rec.X, d @ rec.Y, d @ rec.Z
    u = np.arctan2(y, x)
    rho = np.hypot(x, y)
    with np.errstate(invalid="ignore", divide="ignore"):
        cu = np.where(rho > 0, x / np.where(rho > 0, rho, 1), 1.0)
        su = np.where(rho > 0, y / np.where(rho > 0, rho, 1), 0.0)
    radial = cu[:, None] * rec.X + su[:, None] * rec.Y
    if k == _CYL:
        return rho - rec.R, np.stack([u, z], axis=1), radial
    if k == _SPHERE:
        r3 = np.sqrt(rho * rho + z * z)
        v = np.arctan2(z, rho)
        with np.errstate(invalid="ignore", divide="ignore"):
            g = np.where(r3[:, None] > 0, d / np.where(r3 > 0, r3, 1)[:, None], rec.Z)
        return r3 - rec.R, np.stack([u, v], axis=1), g
    if k == _CONE:
        sa, ca = math.sin(rec.ang), math.cos(rec.ang)
        v = (rho - rec.R) * sa + z * ca
        dist = (rho - rec.R) * ca - z * sa
        # past the apex the nearest point is the apex itself
        vap = -rec.R / sa if abs(sa) > 1e-12 else -np.inf
        past = (rec.R + v * sa) < 0 if abs(sa) > 1e-12 else np.zeros(len(v), bool)
        if past.any():
            apex = rec.O + vap * ca * rec.Z
            dist = np.where(past, np.linalg.norm(P - apex, axis=1) * np.sign(dist + 1e-300), dist)
            v = np.where(past, vap, v)
        g = ca * radial - sa * rec.Z
        return dist, np.stack([u, v], axis=1), g
    if k == _TORUS:
        a, b = rho - rec.R, z
        r2 = np.hypot(a, b)
        v = np.arctan2(b, a)
        with np.errstate(invalid="ignore", divide="ignore"):
            ca_ = np.where(r2 > 0, a / np.where(r2 > 0, r2, 1), 1.0)
            sb_ = np.where(r2 > 0, b / np.where(r2 > 0, r2, 1), 0.0)
        g = ca_[:, None] * radial + sb_[:, None] * rec.Z
        return r2 - rec.r, np.stack([u, v], axis=1), g
    raise ValueError("no analytic form")


def _eval_surface(rec, uv):
    """Points on the analytic surface at (u, v)."""
    u, v = uv[:, 0], uv[:, 1]
    k = rec.kind
    if k == _PLANE:
        return rec.O + u[:, None] * rec.X + v[:, None] * rec.Y
    cu, su = np.cos(u)[:, None], np.sin(u)[:, None]
    radial = cu * rec.X + su * rec.Y
    if k == _CYL:
        return rec.O + rec.R * radial + v[:, None] * rec.Z
    if k == _SPHERE:
        return rec.O + rec.R * (np.cos(v)[:, None] * radial + np.sin(v)[:, None] * rec.Z)
    if k == _CONE:
        sa, ca = math.sin(rec.ang), math.cos(rec.ang)
        return rec.O + (rec.R + v * sa)[:, None] * radial + (v * ca)[:, None] * rec.Z
    if k == _TORUS:
        return rec.O + (rec.R + rec.r * np.cos(v))[:, None] * radial + (rec.r * np.sin(v))[:, None] * rec.Z
    raise ValueError("no analytic form")


def _curve_params(ad3, a, b, defl):
    from OCP.GeomAbs import GeomAbs_CurveType as CT

    t = ad3.GetType()
    if t == CT.GeomAbs_Line:
        return np.array([a, b])
    if t == CT.GeomAbs_Circle:
        R = ad3.Circle().Radius()
        dth = 2.0 * math.acos(max(-1.0, 1.0 - defl / R)) if R > defl else math.pi / 2
        n = max(4, int(math.ceil(abs(b - a) / max(dth, 1e-6))))
        n = min(n, 20_000)
        return np.linspace(a, b, n + 1)
    from OCP.GCPnts import GCPnts_QuasiUniformDeflection
    try:
        q = GCPnts_QuasiUniformDeflection(ad3, defl, a, b)
        if q.IsDone() and q.NbPoints() >= 2:
            return np.array([q.Parameter(i) for i in range(1, q.NbPoints() + 1)])
    except Exception:
        pass
    return np.linspace(a, b, 33)


def _snap_ends(polys):
    """Make the ends of a face's edge polylines in (u, v) that meet meet BIT
    FOR BIT. Each edge's pcurve is evaluated on its own, so the end of one and
    the start of the next differ in the last bits; the half-open crossing rule
    in `_Result.inside` is exact only on identical junctions, and a point whose
    v equals a corner's v (the normal case on a faceted import: float32 mesh
    vertices on the same levels as the merged planes' corners) then counts 0
    or 2 crossings and reads OUT. Measured on thingi-84914: two vertices ON the
    result (7e-15) refused by G4; the scorer had the same fault (scorer-fix).
    Ends closer than 1e-9 x the face's (u, v) scale are clustered to the first."""
    if len(polys) < 2:
        return polys
    ends = np.array([p[0] for p in polys] + [p[-1] for p in polys])
    scale = max(1.0, float(np.abs(ends).max()))
    tol = 1e-9 * scale
    n = len(ends)
    if n <= 256:
        close = (np.abs(ends[:, None, :] - ends[None, :, :]).max(axis=2) <= tol)
        rep = close.argmax(axis=1)
    else:
        from scipy.sparse import coo_matrix
        from scipy.sparse.csgraph import connected_components
        from scipy.spatial import cKDTree

        pairs = cKDTree(ends).query_pairs(tol, p=np.inf, output_type="ndarray")
        if not len(pairs):
            return polys
        _nc, lab = connected_components(coo_matrix((np.ones(len(pairs)), (pairs[:, 0], pairs[:, 1])),
                                                   shape=(n, n)), directed=False)
        first = np.full(lab.max() + 1, n, np.int64)
        np.minimum.at(first, lab, np.arange(n))
        rep = first[lab]
    if (rep == np.arange(n)).all():
        return polys
    k = len(polys)
    out = []
    for i, p in enumerate(polys):
        p = p.copy()
        p[0] = ends[rep[i]]
        p[-1] = ends[rep[k + i]]
        out.append(p)
    return out


def _xyz(p):
    return (p.X(), p.Y(), p.Z())


def _xy(p):
    return (p.X(), p.Y())


def _snap_ends_py(polys):
    """_snap_ends on lists of (u, v) tuples: the same comparisons in scalars
    (n <= 24 ends), else the array version."""
    if len(polys) < 2:
        return polys
    ends = [p[0] for p in polys] + [p[-1] for p in polys]
    n = len(ends)
    if n > 24:
        out = _snap_ends([np.array(p, dtype=np.float64) for p in polys])
        return [[(float(x), float(y)) for x, y in p] for p in out]
    scale = 1.0
    for x, y in ends:
        ax_, ay_ = abs(x), abs(y)
        if ax_ > scale:
            scale = ax_
        if ay_ > scale:
            scale = ay_
    tol = 1e-9 * scale
    rep = list(range(n))
    moved = False
    for i in range(n):
        xi, yi = ends[i]
        for j in range(i):
            xj, yj = ends[j]
            dx, dy = abs(xi - xj), abs(yi - yj)
            if (dx if dx > dy else dy) <= tol:
                rep[i] = j
                moved = True
                break
    if not moved:
        return polys
    k = len(polys)
    out = []
    for i, p in enumerate(polys):
        p = list(p)
        p[0] = ends[rep[i]]
        p[-1] = ends[rep[k + i]]
        out.append(p)
    return out


class _Result:
    """Faces, edges and their polylines for one gate run."""

    def __init__(self, bodies, bvs, factor, tick, areas=None):
        """`areas`: the per-face areas per body, in explorer order (the gate
        context computes them once for G8 and this build); None computes them."""
        from OCP.GeomAbs import GeomAbs_CurveType as _CT
        from OCP.TopTools import TopTools_IndexedMapOfShape

        _CT_LINE = _CT.GeomAbs_Line
        self.bodies = bodies
        self.tick = tick or (lambda: None)
        # the in-face test ticks between its bands, but only on the thread
        # that built this (the import's heartbeat; a pool thread never ticks)
        self._tick_thread = threading.get_ident()
        self.bvs = bvs
        self.bars = np.array([b * factor for b in bvs]) if bvs else np.zeros(0)
        defl = max(1e-6, EDGE_SAMPLE_DEFLECTION * (min(bvs) if bvs else BV_ABS))
        self.faces = []
        self.emap = TopTools_IndexedMapOfShape()
        # G2's per-face edge uses and line data, recorded here (in the same
        # pass) for the planar faces G2 reads; None for the others
        self.g2 = []
        # The build makes several small Python objects per edge use, and at
        # 40k faces a full pass of the cyclic collector over them is a gap in
        # the heartbeat this loop cannot tick through. Nothing here makes
        # cycles, so collection waits until the build ends.
        import gc

        was = gc.isenabled()
        gc.disable()
        try:
            self._build(bodies, areas, defl, _CT_LINE, tick)
        finally:
            if was:
                gc.enable()

    def _build(self, bodies, areas, defl, _CT_LINE, tick):
        """Faces, edge polylines (3D segments and per-face uv loops), edge ->
        faces, in ONE pass with Python tuples and one array at the end. Every
        number comes from the same OCP call, and every curve point is
        evaluated once (it was 3 x `Value` per 3D point, 2 x per uv point,
        and per-edge numpy arrays: 7.6 s of a 461110 gate). Bit-identical to
        the per-edge numpy build it replaced, field by field (pinned by
        test_import_gate `test_the_result_build_is_unchanged`)."""
        from OCP.BRep import BRep_Tool
        from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Curve2d
        from OCP.BRepGProp import BRepGProp
        from OCP.GProp import GProp_GProps
        from OCP.TopAbs import TopAbs_EDGE, TopAbs_EXTERNAL, TopAbs_FACE, TopAbs_INTERNAL, TopAbs_REVERSED
        from OCP.TopExp import TopExp_Explorer
        from OCP.TopoDS import TopoDS

        emap = self.emap
        edge_body = []
        sa, sb, se = [], [], []
        edge_faces = []
        faces = self.faces
        for bi, body in enumerate(bodies):
            fcount = 0
            exp = TopExp_Explorer(body.wrapped, TopAbs_FACE)
            while exp.More():
                f = TopoDS.Face_s(exp.Current())
                exp.Next()
                rec = _Face()
                rec.idx, rec.body, rec.face = len(faces), bi, f
                _surface_record(f, rec)
                if areas is not None:
                    rec.area = areas[bi][fcount]
                else:
                    gp = GProp_GProps()
                    BRepGProp.SurfaceProperties_s(f, gp)
                    rec.area = gp.Mass()
                fcount += 1
                planar = rec.kind == _PLANE
                segs = []
                g2t = [] if planar else None     # (ei or None for a degenerate edge, isline, ad3, e)
                seen = set()
                eexp = TopExp_Explorer(f, TopAbs_EDGE)
                while eexp.More():
                    e = TopoDS.Edge_s(eexp.Current())
                    eexp.Next()
                    ori = e.Orientation()
                    inner_edge = ori == TopAbs_INTERNAL or ori == TopAbs_EXTERNAL
                    c2 = BRepAdaptor_Curve2d(e, f)
                    a, b = c2.FirstParameter(), c2.LastParameter()
                    if BRep_Tool.Degenerated_s(e):
                        ts = np.linspace(a, b, 9).tolist()
                        if g2t is not None:
                            g2t.append((None, False, None, None))
                    else:
                        ad3 = BRepAdaptor_Curve(e)
                        isline = ad3.GetType() == _CT_LINE
                        if isline:
                            ts = (a, b)       # == _curve_params for a line
                            if not planar and c2.GetType().name != "GeomAbs_Line":
                                ts = np.linspace(a, b, 17).tolist()
                        else:
                            ts = _curve_params(ad3, a, b, defl)
                            if len(ts) == 2 and c2.GetType().name != "GeomAbs_Line" and not planar:
                                ts = np.linspace(a, b, 17)
                            ts = ts.tolist()
                        ei = emap.Add(e)
                        if ei not in seen:
                            seen.add(ei)
                            if ei > len(edge_faces):
                                edge_faces.append([])
                            edge_faces[ei - 1].append(rec.idx)
                        if g2t is not None:
                            g2t.append((ei, isline, ad3, e))
                        if ei > len(edge_body):
                            edge_body.append(bi)
                            pts = [_xyz(ad3.Value(t)) for t in ts]
                            sa.extend(pts[:-1])
                            sb.extend(pts[1:])
                            se.extend([ei - 1] * (len(ts) - 1))
                    if inner_edge:
                        continue
                    uv = [_xy(c2.Value(t)) for t in ts]
                    if ori == TopAbs_REVERSED:
                        uv.reverse()
                    segs.append(uv)
                segs = _snap_ends_py(segs)
                if segs:
                    rec.uv_segs = np.array([(p[i], p[i + 1]) for p in segs for i in range(len(p) - 1)], dtype=np.float64).reshape(-1, 2, 2)
                else:
                    rec.uv_segs = np.zeros((0, 2, 2))
                if len(rec.uv_segs):
                    rec.umin = float(rec.uv_segs[:, :, 0].min())
                    rec.vmin = float(rec.uv_segs[:, :, 1].min())
                else:
                    rec.umin = rec.vmin = 0.0
                rec.bands = None
                g2f = None
                if g2t is not None and len(rec.uv_segs) > 3:
                    # only a face G2 looks at (more than 3 segments) gets its line data
                    g2f = {"uses": [], "degen": 0, "lines": {}}
                    for ei, isline, ad3, e in g2t:
                        if ei is None:
                            g2f["degen"] += 1
                            continue
                        g2f["uses"].append(ei)
                        if ei not in g2f["lines"]:
                            if isline:
                                pa_, pb_ = ad3.Value(ad3.FirstParameter()), ad3.Value(ad3.LastParameter())
                                g2f["lines"][ei] = ((pa_.X(), pa_.Y(), pa_.Z()), (pb_.X(), pb_.Y(), pb_.Z()),
                                                    BRep_Tool.Tolerance_s(e))
                            else:
                                g2f["lines"][ei] = None
                self.g2.append(g2f)
                faces.append(rec)
                if tick:
                    tick()
        edge_faces.extend([] for _ in range(emap.Extent() - len(edge_faces)))
        self.edge_body = np.array(edge_body, np.int64)
        if sa:
            self.seg_a = np.array(sa, dtype=np.float64).reshape(-1, 3)
            self.seg_b = np.array(sb, dtype=np.float64).reshape(-1, 3)
            self.seg_e = np.array(se, np.int64)
        else:
            self.seg_a = self.seg_b = np.zeros((0, 3))
            self.seg_e = np.zeros(0, np.int64)
        self.face_bodies = np.array([f.body for f in faces], np.int64)
        self.edge_faces = edge_faces
        self._bbox = None

    # -- per-face bounding boxes (from the face's own edge polylines + surface)
    def face_boxes(self):
        if self._bbox is None:
            from OCP.Bnd import Bnd_Box
            from OCP.BRepBndLib import BRepBndLib
            lo = np.zeros((len(self.faces), 3))
            hi = np.zeros((len(self.faces), 3))
            for f in self.faces:
                bb = Bnd_Box()
                BRepBndLib.AddOptimal_s(f.face, bb, False, False)
                if bb.IsVoid():
                    continue
                x0, y0, z0, x1, y1, z1 = bb.Get()
                lo[f.idx], hi[f.idx] = (x0, y0, z0), (x1, y1, z1)
                self.tick()
            self._bbox = (lo, hi)
        return self._bbox

    # -- in-face test in (u, v): nonzero winding with a half-open +u ray rule
    def inside(self, f, uv):
        """In-face test in (u, v). On a periodic direction the point is
        tried at its wrapped parameter AND one period up: a point on the seam
        at the top of the range wraps to just below its bottom (u_max - 1e-14
        -> u_min - 1e-14), outside both seam edges. Measured on thingi-233970:
        12 vertices on the seam plane of a revolved face read 4.24 mm or no
        candidate at all, where they are 0.003 mm off."""
        uv = uv.copy()
        if f.uperiodic:
            uv[:, 0] = f.umin + np.mod(uv[:, 0] - f.umin + 1e-12, 2 * math.pi) - 1e-12
        if f.vperiodic:
            uv[:, 1] = f.vmin + np.mod(uv[:, 1] - f.vmin + 1e-12, 2 * math.pi) - 1e-12
        ins = self._inside_once(f, uv)
        for du, dv in ((2 * math.pi, 0.0), (0.0, 2 * math.pi), (2 * math.pi, 2 * math.pi)):
            if (du and not f.uperiodic) or (dv and not f.vperiodic):
                continue
            if ins.all():
                break
            self._band_tick()
            rest = np.nonzero(~ins)[0]
            ins[rest] = self._inside_once(f, uv[rest] + np.array([du, dv]))
        return ins

    def _band_tick(self):
        if threading.get_ident() == self._tick_thread:
            self.tick()

    def _inside_once(self, f, uv):
        S = f.uv_segs
        if len(S) == 0:
            return np.zeros(len(uv), bool)
        if f.bands is None:
            v0, v1 = S[:, 0, 1], S[:, 1, 1]
            lo, hi = np.minimum(v0, v1), np.maximum(v0, v1)
            nb = int(min(256, max(1, len(S) // 8)))
            vlo, vhi = float(lo.min()), float(hi.max())
            width = (vhi - vlo) / nb if vhi > vlo else 1.0
            b0 = np.clip(((lo - vlo) / width).astype(np.int64), 0, nb - 1)
            b1 = np.clip(((hi - vlo) / width).astype(np.int64), 0, nb - 1)
            members = [[] for _ in range(nb)]
            for i in range(len(S)):
                for b in range(b0[i], b1[i] + 1):
                    members[b].append(i)
            f.bands = (vlo, width, nb, [np.array(m, np.int64) for m in members])
        vlo, width, nb, members = f.bands
        band = np.clip(((uv[:, 1] - vlo) / width).astype(np.int64), 0, nb - 1)
        w = np.zeros(len(uv))
        for b in np.unique(band):
            pi_all = np.nonzero(band == b)[0]
            si = members[b]
            if len(si) == 0:
                continue
            a = S[si, 0]
            c = S[si, 1]
            ay, cy = a[:, 1][None], c[:, 1][None]
            dx, ax = (c[:, 0] - a[:, 0])[None], a[:, 0][None]
            # Rows in blocks of at most _INSIDE_PAIRS point x segment pairs:
            # every row's count is its own, so the blocks give the same bits,
            # the temporaries stay small (one big (points x segments) block
            # was most of G4's page faults) and the heartbeat ticks between
            # blocks, so one big face cannot run silent.
            step = max(1, _INSIDE_PAIRS // len(si))
            for r in range(0, len(pi_all), step):
                pi = pi_all[r:r + step]
                px, py = uv[pi, 0][:, None], uv[pi, 1][:, None]
                up = (ay <= py) & (cy > py)
                dn = (cy <= py) & (ay > py)
                cross = dx * (py - ay) - (px - ax) * (cy - ay)
                w[pi] += (up & (cross > 0)).sum(axis=1) - (dn & (cross < 0)).sum(axis=1)
                self._band_tick()
        return np.abs(w) > 0.5

    # -- the result's edges as 3D segments, filed in a uniform grid
    def _seg_grid(self, radius):
        g = getattr(self, "_sgrid", None)
        if g is None or g[0] < radius:
            segs = np.stack([self.seg_a, self.seg_b], axis=1)
            self._sgrid = (radius, _FacetGrid(segs, radius, self.tick))
        return self._sgrid[1]

    def _seg_pairs(self, P, radius):
        """(row, segment, distance) for every segment within `radius`."""
        grid = self._seg_grid(radius)
        R, S, D = [], [], []

        def one(s):
            p = P[s:s + 2048]
            rows, sids = grid.candidates(p)
            if not len(rows):
                return None
            a, b = self.seg_a[sids], self.seg_b[sids]
            ab = b - a
            q = p[rows]
            t = np.clip(((q - a) * ab).sum(1) / np.maximum((ab * ab).sum(1), 1e-300), 0, 1)
            d = np.linalg.norm(q - (a + ab * t[:, None]), axis=1)
            ok = d <= radius
            return rows[ok] + s, sids[ok], d[ok]

        for r in _pmap(one, range(0, len(P), 2048), self.tick):
            if r is not None:
                R.append(r[0])
                S.append(r[1])
                D.append(r[2])
        if not R:
            return np.zeros(0, np.int64), np.zeros(0, np.int64), np.zeros(0)
        return np.concatenate(R), np.concatenate(S), np.concatenate(D)

    # -- distance from points to the nearest result edge, exact within `radius`
    def edge_distance(self, P, radius):
        """(distance, edge index): exact for every edge within `radius` (a
        grid, not a k-nearest search: k = 8 nearest pieces missed a long
        straight boundary edge beside a dense textured patch and called a
        vertex ON the result 0.33 mm off it), inf and -1 beyond."""
        out = np.full(len(P), np.inf)
        owner = np.full(len(P), -1, np.int64)
        if len(self.seg_a) == 0 or len(P) == 0:
            return out, owner
        rows, sids, d = self._seg_pairs(P, radius)
        if len(rows):
            o = np.lexsort((d, rows))
            rows, sids, d = rows[o], sids[o], d[o]
            first = np.r_[True, rows[1:] != rows[:-1]]
            out[rows[first]] = d[first]
            owner[rows[first]] = self.seg_e[sids[first]]
        return out, owner

    # -- every (point, edge) pair closer than `radius`
    def edges_within(self, P, radius):
        if len(self.seg_a) == 0 or len(P) == 0:
            return np.zeros(0, np.int64), np.zeros(0, np.int64)
        rows, sids, _d = self._seg_pairs(P, radius)
        if not len(rows):
            return np.zeros(0, np.int64), np.zeros(0, np.int64)
        pe = np.unique(np.stack([rows, self.seg_e[sids]], axis=1), axis=0)
        return pe[:, 0], pe[:, 1]

    # -- exact signed distance of P to face f where the foot falls IN f
    def face_distance(self, f, P):
        """(unsigned distance or inf where the foot is outside f, signed
        distance along the material-outward normal, foot uv)."""
        if f.kind == _OTHER:
            return self._other_distance(f, P)
        d, uv, _ = _analytic(f, P)
        ins = self.inside(f, uv)
        out = np.where(ins, np.abs(d), np.inf)
        return out, d * f.sign, uv

    def _other_distance(self, f, P):
        from OCP.BRep import BRep_Tool
        from OCP.GeomAPI import GeomAPI_ProjectPointOnSurf
        from OCP.gp import gp_Pnt

        surf = BRep_Tool.Surface_s(f.face)
        dist = np.full(len(P), np.inf)
        sd = np.zeros(len(P))
        uv = np.zeros((len(P), 2))
        for i, p in enumerate(P):
            pr = GeomAPI_ProjectPointOnSurf(gp_Pnt(*map(float, p)), surf)
            if pr.NbPoints() == 0:
                continue
            u, v = pr.LowerDistanceParameters()
            uv[i] = (u, v)
            dist[i] = pr.LowerDistance()
        ins = self.inside(f, uv)
        dist = np.where(ins, dist, np.inf)
        return dist, sd, uv


# ============================================================================
# The gate
# ============================================================================

def _wrap(ts):
    import build123d as bd
    from OCP.TopAbs import TopAbs_ShapeEnum as SE

    t = ts.ShapeType()
    if t == SE.TopAbs_SOLID:
        return bd.Solid(ts)
    if t in (SE.TopAbs_COMPOUND, SE.TopAbs_COMPSOLID):
        return bd.Compound(ts)
    if t == SE.TopAbs_SHELL:
        return bd.Shell(ts)
    if t == SE.TopAbs_FACE:
        return bd.Face(ts)
    return bd.Shape.cast(ts)


def _children(shape):
    """The gated bodies: the direct children of a compound (recursively
    flattened), or the shape itself."""
    from OCP.TopAbs import TopAbs_COMPOUND
    from OCP.TopoDS import TopoDS_Iterator

    w = shape.wrapped
    if w.ShapeType() != TopAbs_COMPOUND:
        return [shape]
    out = []
    it = TopoDS_Iterator(w)
    while it.More():
        ch = it.Value()
        it.Next()
        if ch.ShapeType() == TopAbs_COMPOUND:
            out.extend(_children(_wrap(ch)))
        else:
            out.append(_wrap(ch))
    return [o for o in out if o is not None]


def _nfaces(shape):
    """Face count in C++ (build123d's `len(shape.faces())` builds a Python
    list of wrappers: 0.3 s at 39k faces, a tick gap that grows with size)."""
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp
    from OCP.TopTools import TopTools_IndexedMapOfShape

    m = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape.wrapped, TopAbs_FACE, m)
    return m.Extent()


def _bbox_diag(shape):
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib

    bb = Bnd_Box()
    BRepBndLib.Add_s(shape.wrapped, bb)
    if bb.IsVoid():
        return 0.0
    x0, y0, z0, x1, y1, z1 = bb.Get()
    return math.sqrt((x1 - x0) ** 2 + (y1 - y0) ** 2 + (z1 - z0) ** 2)


class _Ctx:
    def __init__(self, shape, mesh, profile, fit_attempt, tick):
        self.shape, self.mesh, self.profile = shape, mesh, profile
        self.fit_attempt = fit_attempt
        self.factor = FIT_BAR_FACTOR if fit_attempt else 1.0
        self.tick = tick or (lambda: None)
        self._last_tick = time.monotonic()
        self.bodies = _children(shape)
        self.D = [_bbox_diag(b) for b in self.bodies]
        self.bvs = [bv_of(d) for d in self.D]
        self.metrics = {}
        self.res = None
        self.vert = None          # G4 output
        self.facet = None         # G5 output
        self.scaffold = None
        self.made_tri = []        # faces the gate triangulated (cleaned in finally)
        self.face_areas = None    # [per body: [area per face in explorer order]]
        self.solid_vol = {}       # body index -> volume, when the body IS one solid

    def t(self):
        now = time.monotonic()
        if now - self._last_tick >= 0.25:
            self._last_tick = now
            self.tick()

    def result(self):
        if self.res is None:
            areas = self.areas()
            self.res = _Result(self.bodies, self.bvs, self.factor, self.t, areas=areas)
        return self.res

    def areas(self):
        if self.face_areas is None:
            from OCP.BRepGProp import BRepGProp
            from OCP.GProp import GProp_GProps
            from OCP.TopAbs import TopAbs_FACE
            from OCP.TopExp import TopExp_Explorer
            out = []
            for b in self.bodies:
                al = []
                exp = TopExp_Explorer(b.wrapped, TopAbs_FACE)
                while exp.More():
                    gp = GProp_GProps()
                    BRepGProp.SurfaceProperties_s(exp.Current(), gp)
                    al.append(gp.Mass())
                    exp.Next()
                    self.t()
                out.append(al)
            self.face_areas = out
        return self.face_areas


# ---------------------------------------------------------------- G8
def _g8(c):
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.BRepGProp import BRepGProp
    from OCP.GCPnts import GCPnts_AbscissaPoint
    from OCP.GProp import GProp_GProps
    from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_REVERSED, TopAbs_SHELL, TopAbs_SOLID
    from OCP.TopExp import TopExp, TopExp_Explorer
    from OCP.TopTools import TopTools_IndexedDataMapOfShapeListOfShape, TopTools_IndexedMapOfShape
    from OCP.TopoDS import TopoDS

    m = c.metrics
    mesh = c.mesh
    free_len = 0.0
    nonman = 0
    closed_shells = open_shells = 0
    empty = negative = mis = 0
    body_codes = [[] for _ in c.bodies]
    for bi, body in enumerate(c.bodies):
        emap = TopTools_IndexedDataMapOfShapeListOfShape()
        TopExp.MapShapesAndAncestors_s(body.wrapped, TopAbs_EDGE, TopAbs_FACE, emap)
        for i in range(1, emap.Extent() + 1):
            e = TopoDS.Edge_s(emap.FindKey(i))
            if BRep_Tool.Degenerated_s(e):
                continue
            faces = emap.FindFromIndex(i)
            n = faces.Size()
            if n == 1:
                f0 = TopoDS.Face_s(faces.First())
                if BRep_Tool.IsClosed_s(e, f0):
                    continue  # a seam
                free_len += GCPnts_AbscissaPoint.Length_s(BRepAdaptor_Curve(e))
            elif n > 2:
                nonman += 1
            c.t()
        sexp = TopExp_Explorer(body.wrapped, TopAbs_SOLID)
        while sexp.More():
            sd = sexp.Current()
            sexp.Next()
            shells = []
            hexp = TopExp_Explorer(sd, TopAbs_SHELL)
            all_closed = True
            while hexp.More():
                sh = hexp.Current()
                hexp.Next()
                shells.append(sh)
                if BRep_Tool.IsClosed_s(sh):
                    closed_shells += 1
                    # (e) every edge once in each sense
                    eo = {}
                    fexp = TopExp_Explorer(sh, TopAbs_FACE)
                    imap = TopTools_IndexedMapOfShape()
                    while fexp.More():
                        fc = fexp.Current()
                        fexp.Next()
                        xexp = TopExp_Explorer(fc, TopAbs_EDGE)
                        while xexp.More():
                            ed = xexp.Current()
                            xexp.Next()
                            if BRep_Tool.Degenerated_s(TopoDS.Edge_s(ed)):
                                continue
                            k = imap.Add(ed)
                            o = ed.Orientation()
                            eo[k] = eo.get(k, 0) + (1 if o == TopAbs_FORWARD else -1 if o == TopAbs_REVERSED else 0)
                        c.t()
                    bad = sum(1 for v in eo.values() if v != 0)
                    mis += bad
                    if bad:
                        body_codes[bi].append(errors.CHECK_INVALID)
                else:
                    open_shells += 1
                    all_closed = False
            if all_closed and shells:
                c.t()
                gp = GProp_GProps()
                BRepGProp.VolumeProperties_s(sd, gp)
                V = gp.Mass()
                c.t()
                one = body.wrapped.ShapeType() == TopAbs_SOLID and sd.IsEqual(body.wrapped)
                if one:
                    c.solid_vol[bi] = V
                    A = 0.0
                    for a_ in c.areas()[bi]:
                        A += a_
                else:
                    ga = GProp_GProps()
                    BRepGProp.SurfaceProperties_s(sd, ga)
                    A = ga.Mass()
                c.t()
                bv = c.bvs[bi]
                if V < -bv * A:
                    negative += 1
                    body_codes[bi].append(errors.CHECK_INSIDE_OUT)
                elif V <= bv * A:
                    empty += 1
                    body_codes[bi].append(errors.CHECK_EMPTY_SOLID)
        # loose shells / faces (no solid): count their shells
        if not body.solids():
            hexp = TopExp_Explorer(body.wrapped, TopAbs_SHELL)
            while hexp.More():
                sh = hexp.Current()
                hexp.Next()
                if BRep_Tool.IsClosed_s(sh):
                    closed_shells += 1
                else:
                    open_shells += 1
    m.update(freeEdgeLength=free_len, shells=closed_shells + open_shells, closedShells=closed_shells,
             openShells=open_shells, negativeSolids=negative, emptySolids=empty, misorientedEdges=mis,
             meshComponents=mesh.components)
    c.body_codes = body_codes
    bv_min = min(c.bvs) if c.bvs else BV_ABS
    if not c.bodies or not any(_nfaces(b) for b in c.bodies):
        raise _Refused("G8", errors.CHECK_LOST_PART)
    if free_len > mesh.boundary_length * (1 + 1e-6) + bv_min:
        raise _Refused("G8", errors.CHECK_OPENED)
    if nonman:
        raise _Refused("G8", errors.CHECK_OPENED)
    if negative:
        raise _Refused("G8", errors.CHECK_INSIDE_OUT)
    if empty:
        raise _Refused("G8", errors.CHECK_EMPTY_SOLID)
    if mesh.closed and closed_shells < mesh.closed_components:
        raise _Refused("G8", errors.CHECK_LOST_PART)
    if mis:
        raise _Refused("G8", errors.CHECK_INVALID)


# ---------------------------------------------------------------- G7
def _g7(c):
    from OCP.ShapeAnalysis import ShapeAnalysis_ShapeTolerance

    tol = ShapeAnalysis_ShapeTolerance().Tolerance(c.shape.wrapped, 1)
    c.metrics["tolMax"] = float(tol)
    if tol > TOL_CAP_FACETED:
        raise _Refused("G7", errors.CHECK_LOOSE_TOLERANCE)


# ---------------------------------------------------------------- G3a
def _g3a(c):
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.GCPnts import GCPnts_AbscissaPoint
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopExp import TopExp
    from OCP.TopTools import TopTools_IndexedMapOfShape
    from OCP.TopoDS import TopoDS

    emap = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(c.shape.wrapped, TopAbs_EDGE, emap)
    loops = 0
    for i in range(1, emap.Extent() + 1):
        e = TopoDS.Edge_s(emap.FindKey(i))
        if BRep_Tool.Degenerated_s(e):
            continue
        v0, v1 = TopExp.FirstVertex_s(e), TopExp.LastVertex_s(e)
        if v0.IsNull() or v1.IsNull():
            continue
        if v0.IsSame(v1):
            if GCPnts_AbscissaPoint.Length_s(BRepAdaptor_Curve(e)) <= BRep_Tool.Tolerance_s(v0):
                loops += 1
        c.t()
    c.metrics.update(pointLoops=loops, edges=emap.Extent())
    if loops:
        raise _Refused("G3a", errors.CHECK_POINT_LOOP)


def _g3_census(c):
    """Reported only (the hard census is the exact profile's, M2b): edges
    shorter than b_v, and faces whose area is under b_v x their perimeter."""
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.GCPnts import GCPnts_AbscissaPoint
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopExp import TopExp
    from OCP.TopTools import TopTools_IndexedMapOfShape
    from OCP.TopoDS import TopoDS

    bv_min = min(c.bvs) if c.bvs else BV_ABS
    emap = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(c.shape.wrapped, TopAbs_EDGE, emap)
    short = 0
    for i in range(1, emap.Extent() + 1):
        e = TopoDS.Edge_s(emap.FindKey(i))
        if BRep_Tool.Degenerated_s(e):
            continue
        if GCPnts_AbscissaPoint.Length_s(BRepAdaptor_Curve(e)) < bv_min:
            short += 1
        c.t()
    res = c.result()
    small = 0
    for f in res.faces:
        per = float(np.linalg.norm(np.diff(f.uv_segs, axis=1)[:, 0], axis=1).sum()) if f.kind == _PLANE else None
        if per is not None and f.area < bv_min * per:
            small += 1
        c.t()
    c.metrics.update(shortEdges=short, smallFaces=small)


# ---------------------------------------------------------------- G1
def _g1(c):
    """BRepCheck. Up to G1_SHAPE_FACE_CAP faces, one whole-shape analyzer per
    body (a blocking call with no tick: 0.54 s at 10k faces, 1.06 s at 18k on
    the dev box, so the cap is 8,000, not the first 20,000, which let a 19k-face
    gate go 1.5 s without a tick). Above it, per face with a tick, then the
    shell and solid checks the per-face analyzer leaves out (closure and
    orientation per shell, BRepCheck_Solid per solid: 0.26 s and 0.03 s at 18k
    faces)."""
    from OCP.BRepCheck import BRepCheck_Analyzer, BRepCheck_NoError, BRepCheck_Shell, BRepCheck_Solid
    from OCP.TopAbs import TopAbs_FACE, TopAbs_SHELL, TopAbs_SOLID
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    nf = sum(_nfaces(b) for b in c.bodies)
    calls = 0
    bad = False
    if nf <= c.g1_cap:
        c.metrics["g1Mode"] = "shape"
        for bi, b in enumerate(c.bodies):
            calls += 1
            # theIsParallel=True: the same checks on OCCT's own thread pool
            # (occt_smp configures it); smallarc-0001's three bodies 3.9 -> 1.8 s
            if not BRepCheck_Analyzer(b.wrapped, True, True).IsValid():
                bad = True
                c.body_codes[bi].append(errors.CHECK_INVALID)
            c.t()
    else:
        c.metrics["g1Mode"] = "face"
        for bi, b in enumerate(c.bodies):
            exp = TopExp_Explorer(b.wrapped, TopAbs_FACE)
            body_bad = False
            while exp.More():
                calls += 1
                if not BRepCheck_Analyzer(exp.Current()).IsValid():
                    body_bad = True
                    break
                exp.Next()
                c.t()
            # the shell and solid checks are one blocking call each, linear in
            # faces (0.26 s at 18k): past G1_SHELL_FACE_CAP they would be the
            # widest gap of the gate, and G8 already holds closure and edge
            # orientation there
            if not body_bad and _nfaces(b) <= G1_SHELL_FACE_CAP:
                sexp = TopExp_Explorer(b.wrapped, TopAbs_SOLID)
                while sexp.More() and not body_bad:
                    sd = TopoDS.Solid_s(sexp.Current())
                    sexp.Next()
                    calls += 1
                    if any(st != BRepCheck_NoError for st in BRepCheck_Solid(sd).Status()):
                        body_bad = True
                    hexp = TopExp_Explorer(sd, TopAbs_SHELL)
                    while hexp.More() and not body_bad:
                        sh = TopoDS.Shell_s(hexp.Current())
                        hexp.Next()
                        chk = BRepCheck_Shell(sh)
                        calls += 1
                        if chk.Closed(True) != BRepCheck_NoError or chk.Orientation(True) != BRepCheck_NoError:
                            body_bad = True
                        c.t()
                if not body_bad and not b.solids() and _nfaces(b) <= G1_SHELL_FACE_CAP:
                    hexp = TopExp_Explorer(b.wrapped, TopAbs_SHELL)
                    while hexp.More() and not body_bad:
                        chk = BRepCheck_Shell(TopoDS.Shell_s(hexp.Current()))
                        hexp.Next()
                        calls += 1
                        if chk.Orientation(True) != BRepCheck_NoError:
                            body_bad = True
                        c.t()
            if body_bad:
                bad = True
                c.body_codes[bi].append(errors.CHECK_INVALID)
    c.metrics["brepcheckCalls"] = calls
    if bad:
        raise _Refused("G1", errors.CHECK_INVALID)


# ---------------------------------------------------------------- G2
def _g2_lines_orig(lines):
    """The original per-face collinear-overlap count (verbatim), for the metric."""
    slits = 0
    A = np.array([l[0] for l in lines])
    B = np.array([l[1] for l in lines])
    tol = np.array([l[2] for l in lines])
    dvec = B - A
    L = np.linalg.norm(dvec, axis=1)
    ok = L > 0
    A, B, dvec, L, tol = A[ok], B[ok], dvec[ok], L[ok], tol[ok]
    u = dvec / L[:, None]
    for s in range(0, len(A), 512):
        ui = u[s:s + 512]
        par = np.abs(ui @ u.T) > 1 - 1e-9
        off = A[None] - A[s:s + 512, None]
        da = np.linalg.norm(off - np.einsum("ijk,ik->ij", off, ui)[..., None] * ui[:, None], axis=2)
        offb = B[None] - A[s:s + 512, None]
        db = np.linalg.norm(offb - np.einsum("ijk,ik->ij", offb, ui)[..., None] * ui[:, None], axis=2)
        t_tol = np.maximum(tol[s:s + 512, None], tol[None]) + 1e-9
        col = par & (da <= t_tol) & (db <= t_tol)
        ta = np.einsum("ijk,ik->ij", off, ui)
        tb = np.einsum("ijk,ik->ij", offb, ui)
        lo_j, hi_j = np.minimum(ta, tb), np.maximum(ta, tb)
        Li = L[s:s + 512, None]
        overlap = np.minimum(hi_j, Li) - np.maximum(lo_j, 0)
        col &= overlap > t_tol
        idx = np.arange(s, min(s + 512, len(A)))
        col[np.arange(len(idx)), idx] = False
        if col.any():
            slits += int(col.sum())
            break
    return slits


_G2_PAIR_CAP = 2_000_000    # a face whose parallel-line pair estimate is over this runs the original test


def _collinear_faces(groups, tick=None):
    """Ids of the faces that MAY hold a collinear overlapping pair of line
    edges: a strict superset of the faces `_g2_lines_orig` counts, so G2 runs
    that original test only on these (and gets its exact count).

    groups: [(face id, lines)]. Candidates are pairs whose directions are
    within the parallel bar: |ui.uj| > 1 - 1e-9 <=> |ui -+ uj| < 4.4722e-5,
    and a kd-tree on +-u with radius 4.5e-5 finds every such pair. The
    original formula then runs per pair with every bar widened by a margin
    (1e-12 relative), so a last-bit difference between this elementwise form
    and the original's matrix products can only ADD a face, never drop one.
    A face with very many parallel lines (estimated pairs over
    `_G2_PAIR_CAP`, from directions rounded to 1e-3) is always a candidate:
    its pair list would be quadratic in memory here."""
    from scipy.spatial import cKDTree

    out = set()
    A_, B_, T_, F_ = [], [], [], []
    for k, (fid, lines) in enumerate(groups):
        if tick and not k % 1024:
            tick()
        A = np.array([l[0] for l in lines])
        B = np.array([l[1] for l in lines])
        tol = np.array([l[2] for l in lines])
        L = np.linalg.norm(B - A, axis=1)
        ok = L > 0
        A_.append(A[ok])
        B_.append(B[ok])
        T_.append(tol[ok])
        F_.append(np.full(int(ok.sum()), fid, np.int64))
    if not A_:
        return out
    A = np.concatenate(A_)
    B = np.concatenate(B_)
    tol = np.concatenate(T_)
    F = np.concatenate(F_)
    if len(A) < 2:
        return out
    dvec = B - A
    L = np.linalg.norm(dvec, axis=1)
    u = dvec / L[:, None]
    # pair estimate per face: lines sharing a rounded direction (sign-free)
    big = np.argmax(np.abs(u), axis=1)
    uc = u * np.sign(u[np.arange(len(u)), big])[:, None]
    q = np.column_stack([F, np.round(uc * 1e3).astype(np.int64)])
    _uq, inv, cnt = np.unique(q, axis=0, return_inverse=True, return_counts=True)
    inv = inv.reshape(-1)
    est = np.zeros(int(F.max()) + 1)
    np.add.at(est, _uq[:, 0], cnt.astype(np.float64) ** 2)
    heavy = est[F] > _G2_PAIR_CAP
    if heavy.any():
        out.update(int(x) for x in np.unique(F[heavy]))
        keep = ~heavy
        A, B, tol, F, L, u = A[keep], B[keep], tol[keep], F[keep], L[keep], u[keep]
    if len(A) < 2:
        return out
    # pairs never cross faces, so the search runs on runs of whole faces of
    # about 20,000 lines each (one blocking kd query per run, a tick between)
    cuts = np.r_[0, np.nonzero(F[1:] != F[:-1])[0] + 1, len(F)]
    at = np.searchsorted(cuts, np.arange(20_000, len(F), 20_000))
    bounds = np.unique(np.r_[0, cuts[np.minimum(at, len(cuts) - 1)], len(F)])
    for s0, s1 in zip(bounds[:-1].tolist(), bounds[1:].tolist()):
        out.update(_collinear_run(A[s0:s1], B[s0:s1], tol[s0:s1], F[s0:s1], L[s0:s1], u[s0:s1]))
        if tick:
            tick()
    return out


def _collinear_run(A, B, tol, F, L, u):
    """`_collinear_faces` on one run of whole faces (the arrays are that run's lines)."""
    from scipy.spatial import cKDTree

    out = set()
    m = len(A)
    if m < 2:
        return out
    # the face id as a 4th coordinate, 10 apart: pairs never cross faces
    key = np.concatenate([np.column_stack([u, F * 10.0]), np.column_stack([-u, F * 10.0])])
    pr = cKDTree(key).query_pairs(4.5e-5, output_type="ndarray")
    if not len(pr):
        return out
    i, j = pr[:, 0] % m, pr[:, 1] % m
    keep = (i != j) & (F[i] == F[j])
    i, j = i[keep], j[keep]
    i, j = np.concatenate([i, j]), np.concatenate([j, i])     # the test is not symmetric: both orders
    eps = 1e-12 * max(1.0, float(np.abs(A).max()), float(np.abs(B).max()))
    ui = u[i]
    par = np.abs(np.einsum("pk,pk->p", ui, u[j])) > 1 - 1e-9 - 1e-12
    off = A[j] - A[i]
    ta = np.einsum("pk,pk->p", off, ui)
    da = np.linalg.norm(off - ta[:, None] * ui, axis=1)
    offb = B[j] - A[i]
    tb = np.einsum("pk,pk->p", offb, ui)
    db = np.linalg.norm(offb - tb[:, None] * ui, axis=1)
    t_tol = np.maximum(tol[i], tol[j]) + 1e-9
    col = par & (da <= t_tol + eps) & (db <= t_tol + eps)
    overlap = np.minimum(np.maximum(ta, tb), L[i]) - np.maximum(np.minimum(ta, tb), 0)
    col &= overlap > t_tol - 4 * eps
    out.update(int(x) for x in np.unique(F[i[col]]))
    return out


def _g2_fast(c):
    """G2, the same counts as `_g2`: per planar face of more than 3 segments,
    an edge used twice that is not a seam is a slit; then, until the first
    slit, a collinear overlapping pair of line edges in one face is one.
    The edge uses and line data come from the `_Result` build, and the
    collinear test runs (verbatim, `_g2_lines_orig`) only on the faces
    `_collinear_faces` cannot clear (smallarc-0001: G2 6.1 -> 0.9 s).
    A planar face with a degenerated edge (never seen on an import) falls
    back to `_g2` for the whole item."""
    from OCP.BRep import BRep_Tool
    from OCP.TopoDS import TopoDS

    res = c.result()
    needles = 0
    per = []          # (face, dup count, lines) in face order, for faces that reach the dup test
    for k, f in enumerate(res.faces):
        if not k % 2048:
            c.t()
        if f.kind != _PLANE:
            continue
        if len(f.uv_segs) <= 3:
            if f.area <= 1e-12:
                needles += 1
            continue
        g = res.g2[f.idx]
        if g["degen"]:
            return _g2(c)
        uses = g["uses"]
        if len(set(uses)) <= 3:      # == quick.Extent() <= 3 when no edge is degenerated
            continue
        cnt = {}
        for e in uses:
            cnt[e] = cnt.get(e, 0) + 1
        dup = 0
        for e, n in cnt.items():
            if n > 1 and not BRep_Tool.IsClosed_s(TopoDS.Edge_s(res.emap.FindKey(e)), f.face):
                dup += 1
        lines = [g["lines"][e] for e in dict.fromkeys(uses) if g["lines"][e] is not None]
        per.append((f, dup, lines))
    c.t()
    col_faces = _collinear_faces([(f.idx, ln) for f, d, ln in per if len(ln) > 1], c.t)
    c.t()
    slits = 0
    for f, dup, lines in per:
        slits += dup
        if len(lines) > 1 and not slits and f.idx in col_faces:
            slits += _g2_lines_orig(lines)
            c.t()
    c.metrics.update(slitFaces=slits, needleFaces=needles)
    if slits:
        raise _Refused("G2", errors.CHECK_SLIT)


def _g2(c):
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.GeomAbs import GeomAbs_CurveType as CT
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopTools import TopTools_IndexedMapOfShape
    from OCP.TopoDS import TopoDS

    res = c.result()
    slits = needles = 0
    from OCP.TopExp import TopExp

    for f in res.faces:
        if f.kind != _PLANE:
            continue
        if len(f.uv_segs) <= 3:
            # a triangle (its uv polygon has one segment per straight edge)
            if f.area <= 1e-12:
                needles += 1
            c.t()
            continue
        quick = TopTools_IndexedMapOfShape()
        TopExp.MapShapes_s(f.face, TopAbs_EDGE, quick)
        if quick.Extent() <= 3:
            c.t()
            continue
        exp = TopExp_Explorer(f.face, TopAbs_EDGE)
        imap = TopTools_IndexedMapOfShape()
        cnt = {}
        lines = []
        while exp.More():
            e = TopoDS.Edge_s(exp.Current())
            exp.Next()
            if BRep_Tool.Degenerated_s(e):
                continue
            k = imap.Add(e)
            cnt[k] = cnt.get(k, 0) + 1
            if cnt[k] == 1:
                ad = BRepAdaptor_Curve(e)
                if ad.GetType() == CT.GeomAbs_Line:
                    a, b = ad.Value(ad.FirstParameter()), ad.Value(ad.LastParameter())
                    lines.append(((a.X(), a.Y(), a.Z()), (b.X(), b.Y(), b.Z()), BRep_Tool.Tolerance_s(e)))
        if imap.Extent() <= 3:
            if f.area <= 1e-12:
                needles += 1
            continue
        for k, n in cnt.items():
            if n > 1 and not BRep_Tool.IsClosed_s(TopoDS.Edge_s(imap.FindKey(k)), f.face):
                slits += 1
        if len(lines) > 1 and not slits:
            A = np.array([l[0] for l in lines])
            B = np.array([l[1] for l in lines])
            tol = np.array([l[2] for l in lines])
            dvec = B - A
            L = np.linalg.norm(dvec, axis=1)
            ok = L > 0
            A, B, dvec, L, tol = A[ok], B[ok], dvec[ok], L[ok], tol[ok]
            u = dvec / L[:, None]
            for s in range(0, len(A), 512):
                ui = u[s:s + 512]
                par = np.abs(ui @ u.T) > 1 - 1e-9
                # distance of j's endpoints from i's line
                off = A[None] - A[s:s + 512, None]
                da = np.linalg.norm(off - (off @ ui[..., None] if False else np.einsum("ijk,ik->ij", off, ui)[..., None] * ui[:, None]), axis=2)
                offb = B[None] - A[s:s + 512, None]
                db = np.linalg.norm(offb - np.einsum("ijk,ik->ij", offb, ui)[..., None] * ui[:, None], axis=2)
                t_tol = np.maximum(tol[s:s + 512, None], tol[None]) + 1e-9
                col = par & (da <= t_tol) & (db <= t_tol)
                ta = np.einsum("ijk,ik->ij", off, ui)
                tb = np.einsum("ijk,ik->ij", offb, ui)
                lo_j, hi_j = np.minimum(ta, tb), np.maximum(ta, tb)
                Li = L[s:s + 512, None]
                overlap = np.minimum(hi_j, Li) - np.maximum(lo_j, 0)
                col &= overlap > t_tol
                idx = np.arange(s, min(s + 512, len(A)))
                col[np.arange(len(idx)), idx] = False
                if col.any():
                    slits += int(col.sum())
                    break
        c.t()
    c.metrics.update(slitFaces=slits, needleFaces=needles)
    if slits:
        raise _Refused("G2", errors.CHECK_SLIT)


# ---------------------------------------------------------------- G4
def _candidates(c, P, reach):
    """Face candidates per point: pairs (point index, face index) whose face box
    expanded by `reach` holds the point."""
    from scipy.spatial import cKDTree

    res = c.result()
    lo, hi = res.face_boxes()
    tree = cKDTree(P)
    c.t()
    pi_all, fi_all = [], []
    if len(res.faces):
        # one ball query per block of 1,024 faces (was one per face: 1.3 s of a
        # 147k-face gate). return_sorted=False is the single-point query's own
        # order, so the pairs come out in the same order; the radius stays the
        # per-face norm (the axis form differs in the last bit).
        L = lo - reach
        H = hi + reach
        ctr = 0.5 * (L + H)
        for b0 in range(0, len(L), 1024):
            b1 = min(len(L), b0 + 1024)
            rad = np.array([0.5 * float(np.linalg.norm(H[i] - L[i])) for i in range(b0, b1)])
            lists = tree.query_ball_point(ctr[b0:b1], rad, return_sorted=False)
            cnt = np.fromiter((len(x) for x in lists), np.int64, len(lists))
            if cnt.sum():
                ids = np.fromiter((i for x in lists for i in x), np.int64, int(cnt.sum()))
                fid = np.repeat(np.arange(b0, b1, dtype=np.int64), cnt)
                q = P[ids]
                m = ((q >= L[fid]) & (q <= H[fid])).all(axis=1)
                pi_all.append(ids[m])
                fi_all.append(fid[m])
            c.t()
        if not pi_all:
            return np.zeros(0, np.int64), np.zeros(0, np.int64)
        return np.concatenate(pi_all), np.concatenate(fi_all)
    return np.zeros(0, np.int64), np.zeros(0, np.int64)


def _point_distances(c, P, reach):
    """Exact distance of every point to the result (within `reach`, else the
    true distance from BRepExtrema for a few), the owning face/body, and every
    (point, face, |d|) pair with an IN foot."""
    res = c.result()
    pi, fi = _candidates(c, P, reach)
    best = np.full(len(P), np.inf)
    owner_body = np.full(len(P), -1, np.int64)
    pairs_p, pairs_f, pairs_d = [], [], []
    if len(pi):
        order = np.argsort(fi, kind="stable")
        pi, fi = pi[order], fi[order]
        starts = np.r_[0, np.nonzero(fi[1:] != fi[:-1])[0] + 1, len(fi)]
        # Pass 1, per face: the analytic distance and foot. A planar face with
        # at most 16 boundary segments leaves its in-face test to ONE
        # vectorised pass over all such faces (`_bulk_inside`, 5.7 s of a
        # 147k-face gate); every other face runs `face_distance` as before.
        # Pass 3 applies best / owner / pairs in the original face order.
        work = []          # [f, sub, d (None until the bulk pass), signed analytic d, uv]
        for s, e in zip(starts[:-1], starts[1:]):
            f = res.faces[fi[s]]
            ids = pi[s:e]
            for cs in range(0, len(ids), CHUNK):
                sub = ids[cs:cs + CHUNK]
                if f.kind == _PLANE and len(f.uv_segs) <= 16:
                    d_, uv, _ = _analytic(f, P[sub])
                    work.append([f, sub, None, d_, uv])
                else:
                    d, _, _ = res.face_distance(f, P[sub])
                    work.append([f, sub, d, None, None])
                c.t()
        _bulk_inside(res, [w for w in work if w[2] is None], c.t)
        for k, (f, sub, d, _d, _uv) in enumerate(work):
            ok = np.isfinite(d)
            if ok.any():
                pairs_p.append(sub[ok])
                pairs_f.append(np.full(int(ok.sum()), f.idx, np.int64))
                pairs_d.append(d[ok])
                better = d < best[sub]
                best[sub[better]] = d[better]
                owner_body[sub[better]] = f.body
            if not k % 1024:
                c.t()
    ed, eo = res.edge_distance(P, reach)
    better = ed < best
    best[better] = ed[better]
    owner_body[better] = res.edge_body[eo[better]]
    pp = np.concatenate(pairs_p) if pairs_p else np.zeros(0, np.int64)
    pf = np.concatenate(pairs_f) if pairs_f else np.zeros(0, np.int64)
    pd = np.concatenate(pairs_d) if pairs_d else np.zeros(0)
    c.metrics["pointSegmentPairs"] = c.metrics.get("pointSegmentPairs", 0) + int(len(P) * min(8, len(res.seg_a)))
    return best, owner_body, (pp, pf, pd), (ed, eo)


def _bulk_inside(res, items, tick=None):
    """Fill item[2] (the distance `face_distance` would return) for planar
    items [f, sub, None, d, uv]: `_inside_once`'s half-open signed crossing
    count over ALL of the face's segments, the same elementwise formula, for
    every item in one vectorised pass (in groups of at most ~1M point x
    segment pairs). Bit-identical verdicts: the v-band index of
    `_inside_once` only skips segments that cannot count (floor is monotone,
    so a segment whose v-range holds the point's v is always in its band),
    and the count is a sum of integers."""
    if not items:
        return
    npts_all = np.fromiter((len(it[1]) for it in items), np.int64, len(items))
    nseg_all = np.fromiter((len(it[0].uv_segs) for it in items), np.int64, len(items))
    per_all = npts_all * nseg_all
    g0 = 0
    while g0 < len(items):
        # a group of items holding at most PAIRS point x segment pairs (one
        # big item alone is fine: a planar face has at most 16 segments here)
        g1, tot = g0, 0
        while g1 < len(items) and (g1 == g0 or tot + per_all[g1] <= _BULK_PAIRS):
            tot += int(per_all[g1])
            g1 += 1
        grp = items[g0:g1]
        npts, nseg, per = npts_all[g0:g1], nseg_all[g0:g1], per_all[g0:g1]
        UV = np.concatenate([it[4] for it in grp])
        w = np.zeros(len(UV))
        if tot:
            S = np.concatenate([it[0].uv_segs for it in grp])           # all segments, item by item
            sstart = np.r_[0, np.cumsum(nseg)[:-1]]
            pstart = np.r_[0, np.cumsum(npts)[:-1]]
            # (point row, segment row) for every point of every item and every segment of its face
            item_of = np.repeat(np.arange(len(grp)), per)
            off = np.arange(tot) - np.repeat(np.cumsum(per) - per, per)
            prow = pstart[item_of] + off // nseg[item_of]
            srow = sstart[item_of] + off % nseg[item_of]
            del item_of, off
            a = S[srow, 0]
            cc = S[srow, 1]
            px, py = UV[prow, 0], UV[prow, 1]
            ay, cy = a[:, 1], cc[:, 1]
            up = (ay <= py) & (cy > py)
            dn = (cy <= py) & (ay > py)
            cross = (cc[:, 0] - a[:, 0]) * (py - ay) - (px - a[:, 0]) * (cy - ay)
            contrib = (up & (cross > 0)).astype(np.int64) - (dn & (cross < 0)).astype(np.int64)
            np.add.at(w, prow, contrib)
            if tick:
                tick()
        ins_all = np.abs(w) > 0.5
        pos = 0
        for k, (it, n) in enumerate(zip(grp, npts)):
            ins = ins_all[pos:pos + n]
            pos += n
            it[2] = np.where(ins, np.abs(it[3]), np.inf)
            if tick and not k % 4096:
                tick()
        g0 = g1


_BULK_PAIRS = 1_000_000


def _face_compound(c):
    """Every face of the result in one compound: the distance oracle. (To the
    SOLID, BRepExtrema returns 0 for a point inside it: scorer-fix, 76192.)"""
    if getattr(c, "_fcomp", None) is None:
        from OCP.BRep import BRep_Builder
        from OCP.TopoDS import TopoDS_Compound

        comp = TopoDS_Compound()
        bld = BRep_Builder()
        bld.MakeCompound(comp)
        for f in c.result().faces:
            bld.Add(comp, f.face)
        c._fcomp = comp
    return c._fcomp


def _exact_far(c, P):
    """True distance (BRepExtrema, to the result's FACES) for points nothing
    in reach explained, one tick per point."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.gp import gp_Pnt

    comp = _face_compound(c)
    out = []
    for p in P:
        v = BRepBuilderAPI_MakeVertex(gp_Pnt(*map(float, p))).Vertex()
        ds = BRepExtrema_DistShapeShape(v, comp)
        out.append(ds.Value() if ds.IsDone() else float("inf"))
        c.t()
    return np.array(out)


def _body_bar_at(c, P, reach):
    """The bar of the body a point that no face claimed most likely belongs
    to: the smallest bar among bodies whose box (widened by `reach`) holds it,
    else the smallest bar of all (strict on purpose)."""
    res = c.result()
    if not len(res.bars):
        return np.full(len(P), reach)
    lo, hi = res.face_boxes()
    nb = len(res.bars)
    blo = np.full((nb, 3), np.inf)
    bhi = np.full((nb, 3), -np.inf)
    np.minimum.at(blo, res.face_bodies, lo)
    np.maximum.at(bhi, res.face_bodies, hi)
    out = np.full(len(P), float(res.bars.min()))
    for b in np.argsort(-res.bars):
        m = ((P >= blo[b] - reach) & (P <= bhi[b] + reach)).all(axis=1)
        out[m] = res.bars[b]
    return out


def _g4(c):
    mesh = c.mesh
    res = c.result()
    reach = float(res.bars.max()) if len(res.bars) else BV_ABS
    best, owner, pairs, edges = _point_distances(c, mesh.V, reach)
    bars = np.where(owner >= 0, res.bars[np.maximum(owner, 0)], reach)
    far = np.nonzero(~np.isfinite(best))[0]
    if len(far):
        # Nothing within reach claimed these: either an in-face doubt (a
        # candidate face whose test said OUT) or a point really off the
        # result. Measure the first EXACT_FAR_MAX exactly; the rest stay inf
        # (over). The verdict is decided AFTER the exact pass (the first
        # version computed `over` before it, so an exact 7e-15 still refused).
        far_m = far[:EXACT_FAR_MAX]
        best[far_m] = _exact_far(c, mesh.V[far_m])
        bars[far] = _body_bar_at(c, mesh.V[far], reach)
    over = best > bars
    finite = best[np.isfinite(best)]
    c.vert = {"d": best, "owner": owner, "pairs": pairs, "edges": edges}
    c.metrics.update(dVertMax=float(finite.max()) if len(finite) else float("inf"),
                     overBv=int(over.sum()), vertExact=int(min(len(far), EXACT_FAR_MAX)),
                     vertUnmeasured=int(max(0, len(far) - EXACT_FAR_MAX)))
    nb = len(c.bodies)
    cnt = np.bincount(owner[over & (owner >= 0)], minlength=nb) if nb else []
    for bi in range(nb):
        if cnt[bi]:
            c.body_codes[bi].append(errors.CHECK_OFF_MESH)
    if over.any():
        raise _Refused("G4", errors.CHECK_OFF_MESH)


# ---------------------------------------------------------------- G5
def _bary_grid(level):
    pts = []
    for i in range(level + 1):
        for j in range(level + 1 - i):
            pts.append((i / level, j / level, 1 - (i + j) / level))
    return np.array(pts)


_GRID = None


def _subcentroids(n):
    """Barycentric centroids of the n^2 sub-triangles of a level-n split."""
    out = []
    for i in range(n):
        for j in range(n - i):
            out.append(((i + 1 / 3) / n, (j + 1 / 3) / n))
            if i + j < n - 1:
                out.append(((i + 2 / 3) / n, (j + 2 / 3) / n))
    a = np.array(out)
    return np.stack([a[:, 0], a[:, 1], 1 - a[:, 0] - a[:, 1]], axis=1)


def _sagitta_closed(f, T):
    """(min e, max e) of the facet-vs-surface signed distance (analytic
    outward) over whole triangles T (k,3,3), exact for cylinder and sphere."""
    # max at a vertex (convex distance function); min at the nearest point of
    # the triangle to the centre / axis
    dv = np.stack([_analytic(f, T[:, i])[0] for i in range(3)], axis=1)
    emax = dv.max(axis=1)
    if f.kind == _SPHERE:
        q = _closest_on_tri(f.O[None], T)
        emin = np.linalg.norm(q - f.O, axis=1) - f.R
    else:  # cylinder: minimise rho^2(q) over the triangle (convex quadratic)
        emin = _cyl_min(f, T)
    return np.minimum(emin, dv.min(axis=1)), emax


def _closest_on_tri(p, T):
    """Closest point of each triangle T (k,3,3) to p (k or 1, 3). Robust on
    degenerate (zero-area) triangles: the interior candidate is only taken
    where the triangle has area and the foot's barycentrics are all >= 0;
    otherwise the nearest of the three edge segments wins."""
    a, b, c = T[:, 0], T[:, 1], T[:, 2]
    p = np.broadcast_to(p, a.shape)

    def seg(u, v):
        uv = v - u
        L2 = (uv * uv).sum(1)
        with np.errstate(invalid="ignore", divide="ignore"):
            t = np.where(L2 > 0, ((p - u) * uv).sum(1) / np.where(L2 > 0, L2, 1), 0.0)
        t = np.clip(t, 0.0, 1.0)
        return u + t[:, None] * uv

    best = seg(a, b)
    bd = ((p - best) ** 2).sum(1)
    for u, v in ((b, c), (c, a)):
        q = seg(u, v)
        d = ((p - q) ** 2).sum(1)
        m = d < bd
        best[m], bd[m] = q[m], d[m]
    n = np.cross(b - a, c - a)
    nn = (n * n).sum(1)
    ok = nn > 1e-24 * np.maximum(((b - a) ** 2).sum(1) * ((c - a) ** 2).sum(1), 1e-300)
    if ok.any():
        with np.errstate(invalid="ignore", divide="ignore"):
            t = ((p - a) * n).sum(1) / np.where(ok, nn, 1)
        f = p - t[:, None] * n
        # barycentrics of the foot
        v0, v1, v2 = b - a, c - a, f - a
        d00, d01, d11 = (v0 * v0).sum(1), (v0 * v1).sum(1), (v1 * v1).sum(1)
        d20, d21 = (v2 * v0).sum(1), (v2 * v1).sum(1)
        den = d00 * d11 - d01 * d01
        with np.errstate(invalid="ignore", divide="ignore"):
            vv = (d11 * d20 - d01 * d21) / np.where(den != 0, den, 1)
            ww = (d00 * d21 - d01 * d20) / np.where(den != 0, den, 1)
        inside = ok & (den != 0) & (vv >= 0) & (ww >= 0) & (vv + ww <= 1)
        d = ((p - f) ** 2).sum(1)
        m = inside & (d < bd)
        best[m] = f[m]
    return best


def _cyl_min(f, T):
    """min over each triangle of (rho(q) - R), rho = distance to the axis."""
    # project onto the plane normal to the axis: rho = |2D point|
    def proj(P):
        d = P - f.O
        return np.stack([d @ f.X, d @ f.Y], axis=-1)
    a, b, cc = proj(T[:, 0]), proj(T[:, 1]), proj(T[:, 2])
    # min of |x| over the projected (possibly degenerate) triangle in 2D
    k = len(T)
    T2 = np.zeros((k, 3, 3))
    T2[:, 0, :2], T2[:, 1, :2], T2[:, 2, :2] = a, b, cc
    q = _closest_on_tri(np.zeros((1, 3)), T2)
    return np.linalg.norm(q[:, :2], axis=1) - f.R


def _sagitta_grid(f, T):
    """(min e, max e) for cone/torus/other: level-SAG_GRID grid plus one local
    quadratic refinement around the extreme node."""
    global _GRID
    if _GRID is None:
        _GRID = _bary_grid(SAG_GRID)
    G = _GRID
    pts = np.einsum("gk,nkd->ngd", G, T)
    n = len(T)
    e = _analytic(f, pts.reshape(-1, 3))[0].reshape(n, len(G))
    emin, emax = e.min(axis=1), e.max(axis=1)
    # refinement: a parabola through the extreme node and its two grid
    # neighbours along each barycentric direction, evaluated at its vertex
    h = 1.0 / SAG_GRID
    for which in ("min", "max"):
        j = e.argmin(axis=1) if which == "min" else e.argmax(axis=1)
        g0 = G[j]
        best = emin.copy() if which == "min" else emax.copy()
        for dirv in (np.array([1, -1, 0.0]), np.array([0, 1, -1.0]), np.array([1, 0, -1.0])):
            gp, gm = g0 + h * dirv, g0 - h * dirv
            ok = (gp >= -1e-12).all(1) & (gm >= -1e-12).all(1)
            if not ok.any():
                continue
            fp = _analytic(f, np.einsum("nk,nkd->nd", gp, T))[0]
            fm = _analytic(f, np.einsum("nk,nkd->nd", gm, T))[0]
            f0 = e[np.arange(n), j]
            den = fp - 2 * f0 + fm
            with np.errstate(invalid="ignore", divide="ignore"):
                t = np.clip(0.5 * (fm - fp) / np.where(den != 0, den, np.inf), -1, 1)
            gq = g0 + (t * h)[:, None] * dirv
            okq = ok & (gq >= -1e-12).all(1)
            fq = _analytic(f, np.einsum("nk,nkd->nd", gq, T))[0]
            best = np.where(okq, np.minimum(best, fq) if which == "min" else np.maximum(best, fq), best)
        if which == "min":
            emin = best
        else:
            emax = best
    return emin, emax


def _chord_residual(f, T):
    """(min, max) over each triangle of e(q) minus the linear interpolation of
    e at its three vertices (analytic outward), on the level-SAG_GRID grid."""
    global _GRID
    if _GRID is None:
        _GRID = _bary_grid(SAG_GRID)
    G = _GRID
    n = len(T)
    e = _analytic(f, np.einsum("gk,nkd->ngd", G, T).reshape(-1, 3))[0].reshape(n, len(G))
    ev = np.stack([_analytic(f, T[:, i])[0] for i in range(3)], axis=1)
    d = e - ev @ G.T
    return d.min(axis=1), d.max(axis=1)


def _g5(c):
    mesh = c.mesh
    res = c.result()
    pp, pf, pd = c.vert["pairs"]
    ed, eo = c.vert["edges"]
    nf = len(res.faces)
    # explain pairs: IN-foot pairs within the face's bar, plus edge-near points
    bars_f = res.bars[res.face_bodies] if nf else np.zeros(0)
    keep = pd <= bars_f[pf] if len(pf) else np.zeros(0, bool)
    ep_p, ep_f = [pp[keep]], [pf[keep]]
    # every edge within its body's bar explains the point for all its faces
    # (a rim vertex is ON the cap's boundary, where the in-face test can go
    # either way, and at a corner it is near three edges, not one)
    reach = float(res.bars.max()) if len(res.bars) else BV_ABS
    np_, ne_ = res.edges_within(mesh.V, reach)
    if len(np_):
        lens = np.array([len(res.edge_faces[e]) for e in ne_])
        if lens.sum():
            ep_p.append(np.repeat(np_, lens))
            ep_f.append(np.concatenate([np.asarray(res.edge_faces[e], np.int64) for e in ne_]))
    P_ = np.concatenate(ep_p)
    F_ = np.concatenate(ep_f)
    keys = np.unique(P_.astype(np.int64) * (nf + 1) + F_)
    F = mesh.F
    nt = len(F)
    expl = np.full(nt, -1, np.int64)
    # A face that explains all three vertices explains vertex 0, so its
    # candidates are enough. Of several (a cap triangle whose corners all lie
    # on the rim is explained by the cap AND by the cylinder), the face whose
    # surface passes nearest the facet's centroid is the one it lies on.
    v0 = F[:, 0].astype(np.int64)
    lo = np.searchsorted(keys, v0 * (nf + 1))
    hi = np.searchsorted(keys, v0 * (nf + 1) + nf + 1)
    hit_t, hit_f = [], []
    maxc = int((hi - lo).max()) if len(lo) else 0
    for k in range(maxc):
        sel = np.nonzero((lo + k) < hi)[0]
        if not len(sel):
            break
        cand = keys[lo[sel] + k] - v0[sel] * (nf + 1)
        ok = np.ones(len(sel), bool)
        for vj in (1, 2):
            kk = F[sel, vj].astype(np.int64) * (nf + 1) + cand
            pos = np.searchsorted(keys, kk)
            ok &= (pos < len(keys)) & (keys[np.minimum(pos, len(keys) - 1)] == kk)
        hit_t.append(sel[ok])
        hit_f.append(cand[ok])
        c.t()
    if hit_t:
        ht, hf = np.concatenate(hit_t), np.concatenate(hit_f)
        cd = np.full(len(ht), np.inf)
        cen = mesh.tri.mean(axis=1)
        order = np.argsort(hf, kind="stable")
        ht, hf = ht[order], hf[order]
        cut = np.r_[0, np.nonzero(hf[1:] != hf[:-1])[0] + 1, len(hf)]
        for a, b in zip(cut[:-1], cut[1:]):
            f = res.faces[hf[a]]
            if f.kind == _OTHER:
                cd[a:b] = 0.0
            else:
                cd[a:b] = np.abs(_analytic(f, cen[ht[a:b]])[0])
            c.t()
        o2 = np.lexsort((cd, ht))
        ht, hf = ht[o2], hf[o2]
        first = np.r_[True, ht[1:] != ht[:-1]]
        expl[ht[first]] = hf[first]
    s_in = np.zeros(nt)
    s_out = np.zeros(nt)
    viol = np.zeros(nt, bool)
    dev = np.zeros(nt)   # how far a refused facet's chord is off (for the app's wording)
    sign = mesh.convex_sign
    eff = sign.copy()
    real = mesh.areas > 0
    freeform = 0
    # the facets of each explaining face, by ONE stable argsort: the same
    # ascending indices `np.nonzero(expl == fi)` gave, without its O(faces x
    # facets) scan (5.9 -> 0.9 s on a 147k-face result); planes skip first
    _ok = np.nonzero(expl >= 0)[0]
    _o = _ok[np.argsort(expl[_ok], kind="stable")]
    _ef = expl[_o]
    _cut = np.r_[0, np.nonzero(_ef[1:] != _ef[:-1])[0] + 1, len(_ef)] if len(_ef) else np.zeros(1, np.int64)
    _groups = [(int(_ef[a]), _o[a:b]) for a, b in zip(_cut[:-1], _cut[1:])
               if res.faces[int(_ef[a])].kind != _PLANE]
    for fi, ts in _groups:
        f = res.faces[fi]
        bar = res.bars[f.body]
        if f.kind == _PLANE:
            continue
        for cs in range(0, len(ts), CHUNK):
            t = ts[cs:cs + CHUNK]
            T = mesh.tri[t]
            if f.kind in (_CYL, _SPHERE):
                emin, emax = _sagitta_closed(f, T)
            elif f.kind in (_CONE, _TORUS):
                emin, emax = _sagitta_grid(f, T)
            else:
                freeform += 1
                continue
            # e is along the ANALYTIC outward; to material-outward
            if f.sign < 0:
                emin, emax = -emax, -emin
            s_in[t] = np.maximum(0, -emin)
            s_out[t] = np.maximum(0, emax)
            sg = sign[t].astype(np.int8)
            if f.kind == _TORUS:
                # The sign rule holds where the surface is elliptic or
                # parabolic (a chord of a convex region lies inside it). The
                # inner half of a torus is a saddle: there a facet whose three
                # edges all turn convex can still bulge outward (measured
                # 0.03 mm on a coarse 30/5 torus), so its band is the mixed one.
                cv = np.stack([np.cos(_analytic(f, T[:, i])[1][:, 1]) for i in range(3)], axis=1)
                sg = np.where((cv > 0).all(axis=1), sg, 0).astype(np.int8)
            # Majority per face: a facet whose dihedral sign disagrees with
            # most facets on the same result face sits at a shallow crease into
            # a neighbouring surface (measured: 2 of 562 facets of a convex cone
            # read concave across a 20-degree rim, realbrep-0003), so it gets
            # the mixed band. The sign itself is still the mesh's: a surface
            # curving the wrong way under most of its facets is still refused.
            if len(ts) == len(t) or cs == 0:
                allsg = sign[ts]
                npos, nneg = int((allsg == 1).sum()), int((allsg == -1).sum())
                keep_sign = 1 if npos > nneg else (-1 if nneg > npos else 0)
            sg = np.where(sg == keep_sign, sg, 0).astype(np.int8)
            eff[t] = sg
            # The sign rule judges the CHORD, not the vertices (G4 judges
            # those, against the whole result, edges included): d is the
            # residual minus its linear interpolation from the three vertices.
            # A fit whose surface sits a few b_v off the mesh (its edges kept
            # from the mesh, within tolerance) offsets every vertex alike and
            # leaves d alone; a surface curving the wrong way through the
            # vertices (the wrong-side scallop) does not.
            dmin, dmax = _chord_residual(f, T)
            if f.sign < 0:
                dmin, dmax = -dmax, -dmin
            v = ((sg == 1) & (dmax > bar)) | ((sg == -1) & (dmin < -bar))
            viol[t] |= v & real[t]
            dev[t] = np.where(sg == 1, np.maximum(dmax, 0), np.where(sg == -1, np.maximum(-dmin, 0), 0.0))
            c.t()
    # facets no single face explains: their interior points must be on the result
    unexpl = np.nonzero((expl < 0) & real)[0]
    if len(unexpl):
        T = mesh.tri[unexpl]
        Q = np.concatenate([T.mean(axis=1), 0.5 * (T[:, 0] + T[:, 1]), 0.5 * (T[:, 1] + T[:, 2]), 0.5 * (T[:, 2] + T[:, 0])])
        reach = float(res.bars.max())
        d, owner, _, _ = _point_distances(c, Q, reach)
        bars = np.where(owner >= 0, res.bars[np.maximum(owner, 0)], reach)
        bad = (d > bars).reshape(4, -1).any(axis=0)
        viol[unexpl[bad]] = True
        dev[unexpl] = np.maximum(dev[unexpl], d.reshape(4, -1).max(axis=0))
    c.facet = {"expl": expl, "s_in": s_in, "s_out": s_out, "sign": eff}
    c.metrics.update(facetDevMax=float(dev[viol].max()) if viol.any() else 0.0)
    c.metrics.update(facetExcessMax=float(max(s_in.max(initial=0), s_out.max(initial=0))),
                     facetsUnexplained=int(len(unexpl)), facetsOff=int(viol.sum()),
                     freeformFaces=sum(1 for f in res.faces if f.kind == _OTHER))
    if viol.any():
        bodies = np.unique(res.face_bodies[expl[viol & (expl >= 0)]]) if (viol & (expl >= 0)).any() else []
        for bi in bodies:
            c.body_codes[int(bi)].append(errors.CHECK_FACET_OFF)
        raise _Refused("G5", errors.CHECK_FACET_OFF)


# ---------------------------------------------------------------- scaffold
def _scaffold(c):
    """Per-face triangulation the gate samples from: (tris (k,3,3) on the
    exact surface, uv (k,3,2), face index per triangle, max deflection per face)."""
    if c.scaffold is not None:
        return c.scaffold
    from OCP.BRep import BRep_Tool
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.TopAbs import TopAbs_REVERSED
    from OCP.TopLoc import TopLoc_Location

    res = c.result()
    lo, hi = res.face_boxes()
    tris, uvs, fids = [], [], []
    made = 0
    unsampled_area = 0.0
    light = c.profile == "light"
    for f in res.faces:
        own = _own_planar_triangles(f)
        if own is not None:
            # a flat triangle IS its own exact triangulation (the raw sew and
            # most of a merged mesh): no BRepMesh, no Python per node
            tris.append(own[0]); uvs.append(own[1]); fids.append(np.full(1, f.idx))
            c.t()
            continue
        loc = TopLoc_Location()
        tr = BRep_Tool.Triangulation_s(f.face, loc)
        if tr is None and not light and made < SCAFFOLD_TRI_BUDGET:
            diag = float(np.linalg.norm(hi[f.idx] - lo[f.idx]))
            lin = max(res.bvs[f.body], 0.01 * diag)
            BRepMesh_IncrementalMesh(f.face, lin, False, SCAFFOLD_ANG, False)
            c.made_tri.append(f.face)
            tr = BRep_Tool.Triangulation_s(f.face, loc)
        if tr is None and light:
            tr = _own_planar_triangles(f)
            if tr is not None:
                tris.append(tr[0]); uvs.append(tr[1]); fids.append(np.full(len(tr[0]), f.idx))
                continue
        if tr is None:
            unsampled_area += f.area
            continue
        n = tr.NbTriangles()
        if n == 0:
            unsampled_area += f.area
            continue
        nodes = np.array([[tr.Node(i).X(), tr.Node(i).Y(), tr.Node(i).Z()] for i in range(1, tr.NbNodes() + 1)])
        if not loc.IsIdentity():
            trsf = loc.Transformation()
            nodes = np.array([[q.X(), q.Y(), q.Z()] for q in
                              (tr.Node(i).Transformed(trsf) for i in range(1, tr.NbNodes() + 1))])
        tri_idx = np.array([tr.Triangle(i).Get() for i in range(1, n + 1)], np.int64) - 1
        if f.face.Orientation() == TopAbs_REVERSED:
            tri_idx = tri_idx[:, [0, 2, 1]]
        if tr.HasUVNodes():
            uvn = np.array([[tr.UVNode(i).X(), tr.UVNode(i).Y()] for i in range(1, tr.NbNodes() + 1)])
        else:
            uvn = None
        tris.append(nodes[tri_idx])
        uvs.append(uvn[tri_idx] if uvn is not None else np.full((n, 3, 2), np.nan))
        fids.append(np.full(n, f.idx))
        made += n
        c.t()
    c.metrics["scaffoldTriangles"] = int(made)
    total_area = sum(f.area for f in res.faces) or 1.0
    c.metrics["unsampledArea"] = float(unsampled_area / total_area)
    c.scaffold = (np.concatenate(tris) if tris else np.zeros((0, 3, 3)),
                  np.concatenate(uvs) if uvs else np.zeros((0, 3, 2)),
                  np.concatenate(fids) if fids else np.zeros(0, np.int64),
                  unsampled_area / total_area)
    return c.scaffold


def _own_planar_triangles(f):
    """A planar face with three straight edges, as its own triangle (the light
    profile never runs BRepMesh)."""
    if f.kind != _PLANE or len(f.uv_segs) != 3:
        return None
    uv = f.uv_segs[:, 0]
    P = _eval_surface(f, uv)
    return P[None], uv[None]


# ---------------------------------------------------------------- G6
def _facet_bands(c):
    mesh = c.mesh
    nt = len(mesh.F)
    if c.facet is None:
        s_in = s_out = np.zeros(nt)
        sg = mesh.convex_sign
    else:
        s_in, s_out, sg = c.facet["s_in"], c.facet["s_out"], c.facet["sign"]
    # G6 convention: r = (result surface) - (facet) along the facet's outward normal
    lo = -np.where(sg == 1, 0.0, s_out)
    hi = np.where(sg == -1, 0.0, s_in)
    return lo, hi


class _FacetGrid:
    """Every facet filed under each cell of a uniform grid that its bounding
    box, widened by `radius`, touches. A point's own cell then lists every
    facet that can be within `radius` of it: the search is exact for "is some
    facet within r <= radius", which is all G6 and G9 ask. (A k-nearest search
    over points spread on the facets missed a 1,381 mm2 flat triangle beside a
    fan of small ones even at k = 512: measured on defect-0001.)"""

    def __init__(self, tri, radius, tick=None):
        self.tri = tri
        lo = tri.reshape(-1, 3).min(axis=0) - radius
        hi = tri.reshape(-1, 3).max(axis=0) + radius
        diag = max(float(np.linalg.norm(hi - lo)), 1e-9)
        cell = max(radius, diag / 64.0)
        self.lo, self.cell = lo, cell
        self.dims = np.maximum(1, np.ceil((hi - lo) / cell).astype(np.int64))
        tlo = np.floor((tri.min(axis=1) - radius - lo) / cell).astype(np.int64)
        thi = np.floor((tri.max(axis=1) + radius - lo) / cell).astype(np.int64)
        tlo = np.clip(tlo, 0, self.dims - 1)
        thi = np.clip(thi, 0, self.dims - 1)
        span = thi - tlo + 1
        cnt = span.prod(axis=1)
        tid = np.repeat(np.arange(len(tri)), cnt)
        # enumerate each facet's cell block
        off = np.arange(cnt.sum()) - np.repeat(np.cumsum(cnt) - cnt, cnt)
        sp = span[tid]
        ix = tlo[tid, 0] + off % sp[:, 0]
        iy = tlo[tid, 1] + (off // sp[:, 0]) % sp[:, 1]
        iz = tlo[tid, 2] + off // (sp[:, 0] * sp[:, 1])
        key = (ix * self.dims[1] + iy) * self.dims[2] + iz
        order = np.argsort(key, kind="stable")
        self.keys, self.tids = key[order], tid[order]
        self.entries = int(len(key))
        if tick:
            tick()

    def candidates(self, q):
        """(row index into q, facet id) pairs for every facet filed in q's cell."""
        c = np.floor((q - self.lo) / self.cell).astype(np.int64)
        inside = ((c >= 0) & (c < self.dims)).all(axis=1)
        c = np.clip(c, 0, self.dims - 1)
        key = (c[:, 0] * self.dims[1] + c[:, 1]) * self.dims[2] + c[:, 2]
        a = np.searchsorted(self.keys, key, side="left")
        b = np.searchsorted(self.keys, key, side="right")
        n = np.where(inside, b - a, 0)
        rows = np.repeat(np.arange(len(q)), n)
        pos = np.repeat(a, n) + (np.arange(n.sum()) - np.repeat(np.cumsum(n) - n, n))
        return rows, self.tids[pos]


def _facet_grid(c, radius):
    g = getattr(c, "_fgrid", None)
    if g is None or g[0] < radius:
        c._fgrid = (radius, _FacetGrid(c.mesh.tri, radius, c.t))
        c.metrics["facetGridEntries"] = c._fgrid[1].entries
    return c._fgrid[1]


def _signed_to_facets(c, q, rows, tids):
    """Signed point-to-triangle distance of q[rows] to facets tids (sign by the
    facet's outward normal; 0 normal counts as outside)."""
    mesh = c.mesh
    qq = q[rows]
    cp = _closest_on_tri(qq, mesh.tri[tids])
    vec = qq - cp
    dist = np.linalg.norm(vec, axis=1)
    sgn = np.sign((vec * mesh.normals[tids]).sum(1))
    return dist * np.where(sgn == 0, 1, sgn)


def _residual_to_mesh(c, Q, bars):
    """For each point: does some facet hold it within its signed band widened
    by the point's bar? Returns (ok, worst excess; inf where no facet is near)."""
    lo, hi = _facet_bands(c)
    radius = float(max(np.abs(lo).max(initial=0), hi.max(initial=0)) + bars.max(initial=0))
    grid = _facet_grid(c, radius)
    ok = np.zeros(len(Q), bool)
    excess = np.full(len(Q), np.inf)
    pairs = 0
    serial_tick = c.t if _THREADS <= 1 else None     # a pool thread never ticks
    for s, okl, exl, nr in _pmap(lambda s: _residual_chunk(c, Q, s, grid, bars, lo, hi, serial_tick),
                                 range(0, len(Q), 2048), c.t):
        # chunks are disjoint row ranges: or / min within a chunk, placed by index
        ok[s:s + len(okl)] = okl
        excess[s:s + len(exl)] = exl
        pairs += nr
    c.metrics["pointFacetPairs"] = c.metrics.get("pointFacetPairs", 0) + int(pairs)
    excess[ok] = 0.0
    return ok, excess


def _residual_chunk(c, Q, s, grid, bars, lo, hi, tick=None):
    """One 2048-point chunk of `_residual_to_mesh`, on a pool thread (no tick
    here: `_pmap` ticks on the calling thread)."""
    q = Q[s:s + 2048]
    okl = np.zeros(len(q), bool)
    exl = np.full(len(q), np.inf)
    rows, tids = grid.candidates(q)
    for a in range(0, len(rows), 2_000_000):
        r_ = rows[a:a + 2_000_000]
        t_ = tids[a:a + 2_000_000]
        r = _signed_to_facets(c, q, r_, t_)
        b = bars[s + r_]
        L = lo[t_] - b
        H = hi[t_] + b
        ins = (r >= L) & (r <= H)
        np.logical_or.at(okl, r_[ins], True)
        ex = np.maximum(0.0, np.maximum(L - r, r - H))
        np.minimum.at(exl, r_, ex)
        if tick:
            tick()
    return s, okl, exl, len(rows)


def _near_mesh(c, P, radius):
    """True where some facet is within `radius` of the point."""
    grid = _facet_grid(c, radius)
    out = np.zeros(len(P), bool)

    def one(s):
        q = P[s:s + 2048]
        o = np.zeros(len(q), bool)
        rows, tids = grid.candidates(q)
        if len(rows):
            d = np.abs(_signed_to_facets(c, q, rows, tids))
            np.logical_or.at(o, rows[d <= radius], True)
        return s, o

    for s, o in _pmap(one, range(0, len(P), 2048), c.t):
        out[s:s + len(o)] = o
    return out


def _g6(c):
    res = c.result()
    tris, uvs, fids, unsampled = _scaffold(c)
    rng = np.random.default_rng(SEED)
    N = R2M_SAMPLES.get(c.profile, 20_000)
    n_area = int(round(N * (1 - R2M_EDGE_SHARE)))
    n_edge = N - n_area
    pts, bars, dropped = [], [], 0
    if len(tris):
        A = 0.5 * np.linalg.norm(np.cross(tris[:, 1] - tris[:, 0], tris[:, 2] - tris[:, 0]), axis=1)
        p = A / A.sum() if A.sum() > 0 else None
        pick = rng.choice(len(tris), size=n_area, p=p) if p is not None else np.zeros(0, np.int64)
        r1, r2 = rng.random(len(pick)), rng.random(len(pick))
        flip = r1 + r2 > 1
        r1[flip], r2[flip] = 1 - r1[flip], 1 - r2[flip]
        w = np.stack([1 - r1 - r2, r1, r2], axis=1)
        order = np.argsort(fids[pick], kind="stable")
        pick, w = pick[order], w[order]
        for fi in np.unique(fids[pick]):
            m = fids[pick] == fi
            f = res.faces[fi]
            uvq = np.einsum("nk,nkd->nd", w[m], uvs[pick[m]])
            if f.kind == _OTHER or np.isnan(uvq).any():
                Q = np.einsum("nk,nkd->nd", w[m], tris[pick[m]])
                ins = np.ones(len(Q), bool)
            else:
                ins = res.inside(f, uvq)
                Q = _eval_surface(f, uvq[ins])
            dropped += int((~ins).sum())
            pts.append(Q)
            bars.append(np.full(len(Q), res.bars[f.body]))
            c.t()
    # edge samples on the 3D edge polylines
    if len(res.seg_a) and n_edge:
        L = np.linalg.norm(res.seg_b - res.seg_a, axis=1)
        if L.sum() > 0:
            pick = rng.choice(len(L), size=n_edge, p=L / L.sum())
            t = rng.random(n_edge)[:, None]
            pts.append(res.seg_a[pick] + t * (res.seg_b[pick] - res.seg_a[pick]))
            bars.append(res.bars[res.edge_body[res.seg_e[pick]]])
    c.metrics.update(r2mSamples=int(sum(len(p) for p in pts)), r2mDroppedOut=dropped)
    if unsampled > UNSAMPLED_AREA_MAX:
        raise _Refused("G6", errors.CHECK_ERROR, reason="unsampled")
    if not pts:
        return
    Q = np.concatenate(pts)
    B = np.concatenate(bars)
    ok, excess = _residual_to_mesh(c, Q, B)
    c.metrics["r2mExcessMax"] = float(excess.max()) if len(excess) else 0.0
    c.metrics["r2mOff"] = int((~ok).sum())
    # the deviation the app quotes: the sample's own bar plus how far past it
    c.metrics["r2mDevMax"] = float((excess[~ok] + B[~ok]).max()) if (~ok).any() else 0.0
    if not ok.all():
        raise _Refused("G6", errors.CHECK_SURFACE_OFF)


# ---------------------------------------------------------------- G9
def _g9(c):
    mesh = c.mesh
    if not mesh.closed:
        c.metrics.update(wnPoints=0, wnSkipped="meshOpen")
        return
    tris, _, fids, _ = _scaffold(c)
    if not len(tris):
        c.metrics.update(wnPoints=0, wnSkipped="noScaffold")
        return
    N = int(np.clip(WN_PAIR_BUDGET / max(1, len(mesh.F) + len(tris)), WN_MIN, WN_MAX))
    rng = np.random.default_rng(SEED + 9)
    lo, hi = mesh.V.min(axis=0), mesh.V.max(axis=0)
    pad = 0.05 * (hi - lo)
    P = lo - pad + rng.random((N, 3)) * (hi - lo + 2 * pad)
    res = c.result()
    # exclusion band: near the mesh, the two may disagree legitimately
    lo_b, hi_b = _facet_bands(c)
    band = float(res.bars.max()) + float(max(np.abs(lo_b).max(initial=0), hi_b.max(initial=0)))
    # scaffold deflection: the farthest a scaffold triangle centroid is from its surface
    defl = 0.0
    for fi in np.unique(fids):
        f = res.faces[fi]
        if f.kind in (_PLANE, _OTHER):
            continue
        cen = tris[fids == fi].mean(axis=1)
        defl = max(defl, float(np.abs(_analytic(f, cen)[0]).max()))
    band += defl
    keep = ~_near_mesh(c, P, band)
    Pk = P[keep]
    c.t()
    wm = _winding_numbers(Pk, mesh.tri, c.t)
    c.t()
    wr = _winding_numbers(Pk, tris, c.t)
    c.t()
    dis = (np.abs(wm) > 0.5) != (np.abs(wr) > 0.5)
    c.metrics.update(wnPoints=int(len(Pk)), wnExcluded=int((~keep).sum()), wnDisagree=int(dis.sum()))
    if dis.any():
        raise _Refused("G9", errors.CHECK_INSIDE_OUTSIDE)


# ---------------------------------------------------------------- G10
GATE_TESS_DEFLECTION = 0.002   # mm, as tools/mesh_eval/edit_battery.py's volume oracle


def _tess_volume(shape, defl=GATE_TESS_DEFLECTION):
    """Volume of a tessellation (linear deflection `defl`, 0.05 rad) of a COPY
    of `shape` (dVolumeTess, revision B3)."""
    from OCP.BRep import BRep_Tool
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopLoc import TopLoc_Location
    from OCP.TopoDS import TopoDS

    s = BRepBuilderAPI_Copy(shape.wrapped if hasattr(shape, "wrapped") else shape).Shape()
    BRepMesh_IncrementalMesh(s, defl, False, 0.05, True)
    vol = 0.0
    ex = TopExp_Explorer(s, TopAbs_FACE)
    while ex.More():
        f = TopoDS.Face_s(ex.Current())
        ex.Next()
        loc = TopLoc_Location()
        tri = BRep_Tool.Triangulation_s(f, loc)
        if tri is None:
            continue
        tr = loc.Transformation()
        pts = np.array([(lambda q: (q.X(), q.Y(), q.Z()))(tri.Node(i).Transformed(tr))
                        for i in range(1, tri.NbNodes() + 1)])
        ids = np.array([tri.Triangle(i).Get() for i in range(1, tri.NbTriangles() + 1)]) - 1
        if f.Orientation() == TopAbs_REVERSED:
            ids = ids[:, ::-1]
        q = pts[ids]
        vol += float(np.einsum("ij,ij->i", q[:, 0], np.cross(q[:, 1], q[:, 2])).sum()) / 6.0
    return vol


def _g10(c):
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps

    mesh = c.mesh
    if not mesh.closed:
        return
    V = 0.0
    for bi, b in enumerate(c.bodies):
        if bi in c.solid_vol:
            V += c.solid_vol[bi]
        elif b.solids():
            gp = GProp_GProps()
            BRepGProp.VolumeProperties_s(b.wrapped, gp)
            V += gp.Mass()
    lo, hi = _facet_bands(c)
    s = np.maximum(-lo, hi)
    bv = min(c.bvs) if c.bvs else BV_ABS
    bar = float((mesh.areas * (s + bv)).sum())
    dv = abs(V - mesh.volume)
    c.metrics.update(dVolume=float(dv), dVolumeBar=bar)
    if os.environ.get("SINDRI_GATE_TESS_VOLUME") == "1" and c.bodies:
        # Recognition round 2, revision B3: on fitted bodies whose curved
        # faces meet at chord rims the face patches close only within
        # tolerance, and the GProp volume above reads that as up to 33 mm3 on
        # the phone case (tessellation: within 5 mm3 of the STL). Measurement
        # only, opt-in (it costs a fine tessellation): the verdict stays on
        # GProp, and switching it is Thomas's call.
        vt = sum(_tess_volume(b) for b in c.bodies if b.solids())
        c.metrics.update(dVolumeTess=float(abs(vt - mesh.volume)))
    if dv > bar:
        raise _Refused("G10", errors.CHECK_VOLUME)


_ITEMS = {"G8": _g8, "G7": _g7, "G3a": _g3a, "G1": _g1, "G2": _g2_fast, "G4": _g4,
          "G5": _g5, "G6": _g6, "G9": _g9, "G10": _g10}


def _cleanup(c):
    from OCP.BRepTools import BRepTools
    for f in c.made_tri:
        try:
            BRepTools.Clean_s(f)
        except Exception:
            pass
    c.made_tri = []


def check_result(shape, mesh, profile="faceted", *, fit_attempt=False, full=None, tick=None,
                 only=None, _g1_cap=None):
    """Judge `shape` (the bodies the user will get, usually a Compound) against
    `mesh`. Returns the verdict dict (design 2.1). Never raises for a refusal;
    an exception INSIDE an item is re-raised for the caller (the ladder turns it
    into `checkError`).

    `only`: run just these items (the ladder's raw short cut runs G8 alone)."""
    if profile not in PROFILES:
        raise ValueError(f"unknown gate profile {profile!r}")
    if full is None:
        full = os.environ.get("SINDRI_GATE_FULL") == "1"
    t0 = time.monotonic()
    c = _Ctx(shape, mesh, profile, fit_attempt, tick)
    c.g1_cap = G1_SHAPE_FACE_CAP if _g1_cap is None else _g1_cap
    c.body_codes = [[] for _ in c.bodies]
    item_s = {}
    first = None
    try:
        for name in ORDER:
            if only is not None and name not in only:
                continue
            s = time.monotonic()
            try:
                if name in ("G5", "G6", "G9", "G10") and c.vert is None and "G4" in item_s:
                    # G4 refused under full mode and left no vertex data: skip
                    item_s[name] = 0.0
                    continue
                _ITEMS[name](c)
            except _Refused as r:
                if first is None:
                    first = r
                if not full:
                    item_s[name] = time.monotonic() - s
                    break
            item_s[name] = time.monotonic() - s
            if name == "G1":
                pass
        if (first is None or full) and only is None:
            s = time.monotonic()
            try:
                _g3_census(c)
            except Exception:
                pass
            item_s["G3"] = time.monotonic() - s
    finally:
        _cleanup(c)
    m = c.metrics
    m.update(meshWelded=mesh.welded, meshCollapsed=mesh.collapsed, meshNeedles=mesh.needles,
             meshNonManifold=mesh.nonmanifold_edges, meshComponents=mesh.components,
             meshSpecks=mesh.specks)
    if first is not None and full:
        seconds = 0.0
        for name in ORDER:
            seconds += item_s.get(name, 0.0)
            if name == first.item:
                break
    else:
        seconds = time.monotonic() - t0
    bodies = [{"bV": c.bvs[i], "D": c.D[i], "codes": sorted(set(c.body_codes[i]))}
              for i in range(len(c.bodies))]
    return {
        "pass": first is None,
        "item": first.item if first else None,
        "code": first.code if first else None,
        "profile": profile,
        "fitAttempt": bool(fit_attempt),
        "seconds": round(seconds, 4),
        "itemSeconds": {k: round(v, 4) for k, v in item_s.items()},
        "bodies": bodies,
        "metrics": _jsonable(m),
    }


def _jsonable(m):
    out = {}
    for k, v in m.items():
        if isinstance(v, (np.integer,)):
            v = int(v)
        elif isinstance(v, (np.floating,)):
            v = float(v)
        if isinstance(v, float) and not math.isfinite(v):
            v = None
        out[k] = v
    return out


def error_verdict(profile, exc=None):
    """The verdict of a gate run that raised: a refused attempt, never a pass."""
    if exc is not None:
        traceback.print_exception(type(exc), exc, exc.__traceback__)
    return {"pass": False, "item": "error", "code": errors.CHECK_ERROR, "profile": profile,
            "seconds": 0.0, "itemSeconds": {}, "bodies": [], "metrics": {}}
