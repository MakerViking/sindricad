"""Pins for the M2 import speed work (`.fable/m2/speed-impl.md`).

Every speedup here claims to change NO result: the same census, the same
refacets, the same gate verdict and metrics, bit for bit. So each one is
pinned against the code it replaced (kept below as a reference), and every
cache is pinned against staleness: a refacet kept for R2:plain must never be
handed to another shape, and nothing the gate caches may leak from one gate
run into the next.

Run: `.venv/bin/python test_import_speed.py` from sidecar/.
"""
import math
import os
import sys
import tempfile

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
os.environ.setdefault("SINDRI_BLOB_DIR", tempfile.mkdtemp(prefix="sindri-speed-blobs-"))
os.environ.setdefault("SINDRI_SIDECAR_PORT", "8799")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import numpy as np  # noqa: E402

import builder  # noqa: E402
import import_gate  # noqa: E402
from test_import_gate import _box_tris, _diag, _gate, _mesh, _tessellate, _write_stl  # noqa: E402

PASS = "  ok"


# ---------------------------------------------------------------- fixtures
def _filleted_plate():
    from build123d import Axis, Box, Cylinder, fillet
    b = Box(40, 30, 10)
    b = fillet(b.edges().filter_by(Axis.Z), 4)
    return b - Cylinder(5, 20)


def _mesh_body(shape, lin=0.05, ang=0.3):
    """The raw Mesher solid of `shape`'s tessellation (all planar triangles)."""
    from build123d import Mesher
    tris = _tessellate(shape, lin, ang)
    with tempfile.TemporaryDirectory() as d:
        path = _write_stl(os.path.join(d, "m.stl"), tris)
        return Mesher().read(path)[0], tris


# ============================================================ builder side
def _fit_census_reference(shape):
    """`builder._fit_census` as it was before the speed work (per-edge
    `Face.normal_at` / `Face.geom_type` on both owner faces), verbatim."""
    from build123d import Edge, Face, GeomType
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE
    from OCP.TopExp import TopExp
    from OCP.TopoDS import TopoDS
    from OCP.TopTools import TopTools_IndexedDataMapOfShapeListOfShape, TopTools_IndexedMapOfShape

    fitted = sum(1 for f in shape.faces()
                 if BRepAdaptor_Surface(f.wrapped).GetType() in builder._ANALYTIC_KIND)
    flat = math.radians(builder._FACET_TANGENT_DEG)
    sharp = math.radians(builder.FIT_SHARP_DEG)
    fmap = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape.wrapped, TopAbs_FACE, fmap)
    emap = TopTools_IndexedDataMapOfShapeListOfShape()
    TopExp.MapShapesAndAncestors_s(shape.wrapped, TopAbs_EDGE, TopAbs_FACE, emap)
    facets = set()
    for i in range(1, emap.Extent() + 1):
        owners = builder._list_shapes(emap.FindFromIndex(i))
        if len(owners) < 2:
            continue
        mid = Edge(TopoDS.Edge_s(emap.FindKey(i))).position_at(0.5)
        faces = [Face(TopoDS.Face_s(o)) for o in owners]
        normals = [f.normal_at(mid) for f in faces]
        for a in range(len(faces)):
            for b in range(a + 1, len(faces)):
                na, nb = normals[a], normals[b]
                cosd = max(-1.0, min(1.0, na.X * nb.X + na.Y * nb.Y + na.Z * nb.Z))
                if not (flat < math.acos(cosd) < sharp):
                    continue
                for k in (a, b):
                    if faces[k].geom_type == GeomType.PLANE:
                        facets.add(fmap.FindIndex(owners[k]))
    return fitted, len(facets)


def test_the_fit_census_is_unchanged():
    """The census caches the surface, BRepGProp_Face and type per face and
    reads a plane's normal once (24 s -> 1 s on Thomas's case file). Same
    (fitted, faceted) as the per-edge version on analytic, faceted and mixed
    bodies, and on a body that is partly fitted and partly facets."""
    from build123d import Cylinder, Pos, Sphere

    raw, _ = _mesh_body(_filleted_plate(), 0.05, 0.3)
    fitted = builder._fit_surfaces(raw)
    mixed = _filleted_plate() + Pos(0, 0, 8) * raw.scale(0.2)   # analytic + facets in one body
    cases = {"analytic": _filleted_plate(), "raw mesh": raw, "fitted mesh": fitted,
             "mixed": mixed, "sphere": Sphere(7), "coarse prism": _mesh_body(Cylinder(8, 10), 2.0, 1.0)[0]}
    for name, shape in cases.items():
        got, want = builder._fit_census(shape), _fit_census_reference(shape)
        assert got == want, (name, got, want)
    assert _fit_census_reference(raw)[1] > 0 and _fit_census_reference(fitted)[0] > 0
    print(PASS, "the fit census is identical to the per-edge version on "
          + ", ".join(f"{k} {builder._fit_census(v)}" for k, v in cases.items()))


def test_the_fit_still_checks_validity_when_everything_else_passes():
    """The body gate's whole-shape BRepCheck now runs only when every cheaper
    check passed (a refused fit no longer pays 2 s for it). A fit that passes
    must still be checked: an invalid result with every other check green is
    refused (the BRepCheck is forced to say invalid here)."""
    import OCP.BRepCheck as bc

    raw, _ = _mesh_body(_filleted_plate(), 0.05, 0.3)
    assert builder._has_curved_face(builder._fit_surfaces(raw)), "the fixture must fit"
    saved = bc.BRepCheck_Analyzer
    calls = []

    class Invalid:
        def __init__(self, *a, **k):
            calls.append(1)

        def IsValid(self):
            return False
    bc.BRepCheck_Analyzer = Invalid
    try:
        out = builder._fit_surfaces(raw)
    finally:
        bc.BRepCheck_Analyzer = saved
    assert calls and not builder._has_curved_face(out), (len(calls), builder._has_curved_face(out))
    print(PASS, f"a fit that passes every other check is still refused when BRepCheck says invalid "
          f"({len(calls)} analyzer calls)")


def _plate_of(n):
    """n separate bored blocks in one mesh body (n bodies after the explode)."""
    from build123d import Box, Compound, Cylinder, Pos
    return Compound([Pos(60 * i, 0, 0) * (Box(40, 30, 12) - Cylinder(6, 30)) for i in range(n)])


def test_r2_plain_reuses_only_a_discarded_refacet():
    """R2:plain (`fit=False`) reuses a refacet the R2:fit chooser ran and
    DISCARDED (the fit won) on the SAME body of the SAME object; a refacet
    that shipped in the R2:fit attempt (it went through that gate) is never
    reused; another object never reads the memo; each entry is used once; a
    body the refacet declined still comes back as the input object."""
    from build123d import Compound
    raw, _ = _mesh_body(_plate_of(2), 0.05, 0.3)
    unified = builder._unify_if_valid(raw)
    calls = []
    saved_clean, saved_fit = builder._refacet_clean, builder._fit_surfaces

    def counting(shape, tol=0.12, debug=False, plane_fit="anchor", **_kw):   # outline_dedup (P1)
        calls.append(1)
        return Compound(list(shape.solids()))          # a new object, the same faces

    def run(fit_result, memo, fit=True, shape=None):
        n0 = len(calls)
        out = builder._fit_or_refacet(shape or unified, tol=None, plane_fit="lsq", fit=fit, refacets=memo)
        return out, len(calls) - n0
    builder._refacet_clean = counting
    try:
        # 1. the fit wins over a refacet of as many faces: the refacet is discarded and kept
        builder._fit_surfaces = lambda shape, **kw: Compound(list(shape.solids()))
        memo = {}
        _first, n_first = run(None, memo)
        plain, n_plain = run(None, memo, fit=False)
        _again, n_again = run(None, memo, fit=False)     # used once: computed again
        fresh, n_fresh = run(None, None, fit=False)
        # 2. the refacet ships in the fit attempt (nothing recognised): never reused
        builder._fit_surfaces = lambda shape, **kw: shape
        memo2 = {}
        _f2, n_f2 = run(None, memo2)
        _p2, n_p2 = run(None, memo2, fit=False)
        # 3. another object with the first memo: computed fresh, memo untouched
        builder._fit_surfaces = lambda shape, **kw: Compound(list(shape.solids()))
        memo3 = {}
        run(None, memo3)
        keys = {k: dict(v) if isinstance(v, dict) else v for k, v in memo3.items()}
        other = builder._unify_if_valid(_mesh_body(_plate_of(2), 0.08, 0.4)[0])
        _o, n_other = run(None, memo3, fit=False, shape=other)
    finally:
        builder._refacet_clean, builder._fit_surfaces = saved_clean, saved_fit
    assert (n_first, n_plain, n_again, n_fresh) == (2, 0, 2, 2), (n_first, n_plain, n_again, n_fresh)
    assert (n_f2, n_p2) == (2, 2), (n_f2, n_p2)
    assert n_other == 2 and set(memo3) == set(keys), (n_other, set(memo3), set(keys))
    assert [len(p.faces()) for p in plain] == [len(p.faces()) for p in fresh]
    # declined (the real refacet on a merged box): the INPUT object, memo or not
    box, _ = _mesh_body(_plate_of(1).solids()[0], 0.5, 0.5)
    ub = builder._unify_if_valid(box)
    memo4 = {}
    builder._fit_surfaces = lambda shape, **kw: Compound(list(shape.solids()))
    try:
        builder._fit_or_refacet(ub, tol=None, plane_fit="lsq", refacets=memo4)
        b = builder._fit_or_refacet(ub, tol=None, plane_fit="lsq", fit=False, refacets=memo4)
    finally:
        builder._fit_surfaces = saved_fit
    fresh_b = builder._fit_or_refacet(ub, tol=None, plane_fit="lsq", fit=False)
    assert (b is ub) == (fresh_b is ub), (b is ub, fresh_b is ub)
    print(PASS, f"R2:plain reused the {n_first} discarded refacets (0 new calls, once), recomputed the "
          f"{n_p2} that shipped in the fit attempt, another shape recomputed its {n_other}; identity holds")


def test_the_ladder_import_is_unchanged_by_the_memo():
    """End to end: an import whose fit the gate refuses for distance (R2:plain
    runs) gives the same payload with and without the refacet memo."""
    from build123d import Box, Cylinder
    tris = _tessellate(Box(40, 30, 12) - Cylinder(6, 30), 0.02, 0.15)
    D = _diag(Box(40, 30, 12))
    R = 6.0
    grown = R * (1 + 1.5 * import_gate.FIT_BAR_FACTOR * import_gate.bv_of(D) / R)
    saved_fit, saved_for = builder._fit_surfaces, builder._fit_or_refacet

    def fake_fit(shape, debug=False, report=None, revolutions=True, **_kw):
        return Box(40, 30, 12) - Cylinder(grown, 30)

    def no_memo(*a, refacets=None, **kw):
        return saved_for(*a, **kw)

    def run(memo):
        builder._fit_surfaces = fake_fit
        if not memo:
            builder._fit_or_refacet = no_memo
        try:
            with tempfile.TemporaryDirectory() as d:
                return builder.import_geometry(_write_stl(os.path.join(d, "b.stl"), tris), "stl")
        finally:
            builder._fit_surfaces, builder._fit_or_refacet = saved_fit, saved_for
    a, b = run(True), run(False)
    strip = lambda p: {k: v for k, v in p.items() if k != "importCheck"}  # noqa: E731
    assert strip(a) == strip(b), (strip(a), strip(b))      # incl. `geom`: the blob's content hash
    sa = [(x["rung"], x["step"], x["pass"], x["code"], x["dVertMax"]) for x in a["importCheck"]["attempts"]]
    sb = [(x["rung"], x["step"], x["pass"], x["code"], x["dVertMax"]) for x in b["importCheck"]["attempts"]]
    assert sa == sb and a["importCheck"]["step"] == "plain", (sa, sb)
    print(PASS, f"the R2:fit -> R2:plain import is the same with and without the memo ({sa})")


# ============================================================ gate side
def _surface_record_reference(face_ts, rec):
    """`import_gate._surface_record` before the speed work, verbatim (the
    plane's sign came from a D1 evaluation)."""
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_SurfaceType as ST
    from OCP.TopAbs import TopAbs_REVERSED
    from OCP.gp import gp_Pnt, gp_Vec
    G = import_gate

    ad = BRepAdaptor_Surface(face_ts, True)
    t = ad.GetType()

    def ax(a3):
        o, x, y, z = a3.Location(), a3.XDirection(), a3.YDirection(), a3.Direction()
        return (np.array([o.X(), o.Y(), o.Z()]), np.array([x.X(), x.Y(), x.Z()]),
                np.array([y.X(), y.Y(), y.Z()]), np.array([z.X(), z.Y(), z.Z()]))

    rec.R = rec.r = rec.ang = 0.0
    rec.uperiodic = rec.vperiodic = False
    if t == ST.GeomAbs_Plane:
        rec.kind = G._PLANE
        rec.O, rec.X, rec.Y, rec.Z = ax(ad.Plane().Position())
    elif t == ST.GeomAbs_Cylinder:
        c = ad.Cylinder()
        rec.kind, rec.R = G._CYL, c.Radius()
        rec.O, rec.X, rec.Y, rec.Z = ax(c.Position())
        rec.uperiodic = True
    elif t == ST.GeomAbs_Cone:
        c = ad.Cone()
        rec.kind, rec.R, rec.ang = G._CONE, c.RefRadius(), c.SemiAngle()
        rec.O, rec.X, rec.Y, rec.Z = ax(c.Position())
        rec.uperiodic = True
    elif t == ST.GeomAbs_Sphere:
        c = ad.Sphere()
        rec.kind, rec.R = G._SPHERE, c.Radius()
        rec.O, rec.X, rec.Y, rec.Z = ax(c.Position())
        rec.uperiodic = True
    elif t == ST.GeomAbs_Torus:
        c = ad.Torus()
        rec.kind, rec.R, rec.r = G._TORUS, c.MajorRadius(), c.MinorRadius()
        rec.O, rec.X, rec.Y, rec.Z = ax(c.Position())
        rec.uperiodic = rec.vperiodic = True
    else:
        rec.kind = G._OTHER
        rec.O = rec.X = rec.Y = rec.Z = np.zeros(3)
    u0 = 0.5 * (ad.FirstUParameter() + ad.LastUParameter())
    v0 = 0.5 * (ad.FirstVParameter() + ad.LastVParameter())
    if not (math.isfinite(u0) and math.isfinite(v0)):
        u0 = v0 = 0.0
    p, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
    ad.D1(u0, v0, p, du, dv)
    n = G._cross3((du.X(), du.Y(), du.Z()), (dv.X(), dv.Y(), dv.Z()))
    if rec.kind == G._PLANE:
        mine = G._cross3(rec.X, rec.Y)
    elif rec.kind == G._OTHER:
        mine = n
    else:
        _, _, grad = G._analytic(rec, np.array([[p.X(), p.Y(), p.Z()]]))
        mine = grad[0]
    s = 1.0 if (n[0] * mine[0] + n[1] * mine[1] + n[2] * mine[2]) >= 0 else -1.0
    if face_ts.Orientation() == TopAbs_REVERSED:
        s = -s
    rec.sign = s
    return ad


class _ReferenceResult:
    """`import_gate._Result.__init__` before the speed work, verbatim (per-edge
    numpy, three `Value` calls per 3D point, edge -> faces in a second pass)."""

    def __init__(self, bodies, bvs, factor):
        from OCP.BRep import BRep_Tool
        from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Curve2d
        from OCP.BRepGProp import BRepGProp
        from OCP.GProp import GProp_GProps
        from OCP.TopAbs import TopAbs_EDGE, TopAbs_EXTERNAL, TopAbs_FACE, TopAbs_INTERNAL, TopAbs_REVERSED
        from OCP.TopExp import TopExp_Explorer
        from OCP.TopTools import TopTools_IndexedMapOfShape
        from OCP.TopoDS import TopoDS
        G = import_gate

        self.bars = np.array([b * factor for b in bvs]) if bvs else np.zeros(0)
        defl = max(1e-6, G.EDGE_SAMPLE_DEFLECTION * (min(bvs) if bvs else G.BV_ABS))
        self.faces = []
        self.emap = TopTools_IndexedMapOfShape()
        edge_body = []
        seg_a, seg_b, seg_e = [], [], []
        for bi, body in enumerate(bodies):
            exp = TopExp_Explorer(body.wrapped, TopAbs_FACE)
            while exp.More():
                f = TopoDS.Face_s(exp.Current())
                exp.Next()
                rec = G._Face()
                rec.idx, rec.body, rec.face = len(self.faces), bi, f
                _surface_record_reference(f, rec)
                gp = GProp_GProps()
                BRepGProp.SurfaceProperties_s(f, gp)
                rec.area = gp.Mass()
                segs = []
                eexp = TopExp_Explorer(f, TopAbs_EDGE)
                while eexp.More():
                    e = TopoDS.Edge_s(eexp.Current())
                    eexp.Next()
                    inner_edge = e.Orientation() in (TopAbs_INTERNAL, TopAbs_EXTERNAL)
                    c2 = BRepAdaptor_Curve2d(e, f)
                    a, b = c2.FirstParameter(), c2.LastParameter()
                    if BRep_Tool.Degenerated_s(e):
                        ts = np.linspace(a, b, 9)
                    else:
                        ad3 = BRepAdaptor_Curve(e)
                        ts = G._curve_params(ad3, a, b, defl)
                        if len(ts) == 2 and c2.GetType().name != "GeomAbs_Line" and rec.kind != G._PLANE:
                            ts = np.linspace(a, b, 17)
                        ei = self.emap.Add(e)
                        if ei > len(edge_body):
                            edge_body.append(bi)
                            pts = np.array([[ad3.Value(t).X(), ad3.Value(t).Y(), ad3.Value(t).Z()] for t in ts])
                            seg_a.append(pts[:-1])
                            seg_b.append(pts[1:])
                            seg_e.append(np.full(len(ts) - 1, ei - 1))
                    if inner_edge:
                        continue
                    uv = np.array([[c2.Value(t).X(), c2.Value(t).Y()] for t in ts])
                    if e.Orientation() == TopAbs_REVERSED:
                        uv = uv[::-1]
                    segs.append(uv)
                segs = G._snap_ends(segs)
                rec.uv_segs = (np.concatenate([np.stack([u[:-1], u[1:]], axis=1) for u in segs])
                               if segs else np.zeros((0, 2, 2)))
                if len(rec.uv_segs):
                    rec.umin = float(rec.uv_segs[:, :, 0].min())
                    rec.vmin = float(rec.uv_segs[:, :, 1].min())
                else:
                    rec.umin = rec.vmin = 0.0
                self.faces.append(rec)
        self.edge_body = np.array(edge_body, np.int64)
        if seg_a:
            self.seg_a, self.seg_b = np.concatenate(seg_a), np.concatenate(seg_b)
            self.seg_e = np.concatenate(seg_e)
        else:
            self.seg_a = self.seg_b = np.zeros((0, 3))
            self.seg_e = np.zeros(0, np.int64)
        self.face_bodies = np.array([f.body for f in self.faces], np.int64)
        self.edge_faces = [[] for _ in range(self.emap.Extent())]
        for f in self.faces:
            eexp = TopExp_Explorer(f.face, TopAbs_EDGE)
            seen = set()
            while eexp.More():
                i = self.emap.FindIndex(eexp.Current())
                eexp.Next()
                if i > 0 and i not in seen:
                    seen.add(i)
                    self.edge_faces[i - 1].append(f.idx)


def _same_bits(a, b):
    a, b = np.asarray(a), np.asarray(b)
    return a.shape == b.shape and a.dtype == b.dtype and a.tobytes() == b.tobytes()


def _gate_shapes():
    """Bodies covering every face kind and edge kind the build reads: planes,
    cylinders, a cone, a sphere (poles: degenerated edges), a torus (two
    periodic directions), a raw triangle mesh, a fitted mesh, and a face with
    an INTERNAL edge."""
    from build123d import Box, Cone, Cylinder, Pos, Sphere, Torus, fillet, Axis
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Splitter  # noqa: F401  (import check only)
    raw, _ = _mesh_body(_filleted_plate(), 0.05, 0.3)
    shapes = {
        "filleted plate": _filleted_plate(),
        "cone + sphere": Pos(0, 0, 0) * Cone(10, 4, 12) + Pos(0, 0, 9) * Sphere(5),
        "torus": Torus(12, 3),
        "rounded box": fillet(Box(20, 20, 20).edges(), 3),
        "raw mesh": raw,
        "fitted mesh": builder._fit_surfaces(raw),
        "box minus cylinder at an angle": Box(30, 30, 30) - Pos(3, 2, 0) * Cylinder(4, 50).rotate(Axis.X, 30),
    }
    # an INTERNAL edge: a box face carrying an internal edge (does not bound it)
    from OCP.BRep import BRep_Builder
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge
    from OCP.gp import gp_Pnt
    from OCP.TopAbs import TopAbs_INTERNAL
    b = Box(10, 10, 10)
    top = max(b.faces(), key=lambda f: f.center().Z)
    e = BRepBuilderAPI_MakeEdge(gp_Pnt(-2, 0, 5), gp_Pnt(2, 0, 5)).Edge()
    e.Orientation(TopAbs_INTERNAL)
    wire_owner = top.wrapped.EmptyCopied()
    bb = BRep_Builder()
    from OCP.TopoDS import TopoDS
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopAbs import TopAbs_WIRE
    exp = TopExp_Explorer(top.wrapped, TopAbs_WIRE)
    while exp.More():
        bb.Add(wire_owner, exp.Current())
        exp.Next()
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeWire
    bb.Add(wire_owner, BRepBuilderAPI_MakeWire(e).Wire())
    from build123d import Face
    shapes["face with an internal wire"] = Face(TopoDS.Face_s(wire_owner))
    return shapes


def test_the_result_build_is_unchanged():
    """The `_Result` build (one pass, Python tuples, every curve point
    evaluated once, a plane's sign without D1) gives every field bit for bit
    what the per-edge numpy build gave."""
    for name, shape in _gate_shapes().items():
        bodies = [shape]
        bvs = [import_gate.bv_of(_diag(shape))]
        new = import_gate._Result(bodies, bvs, 10.0, None)
        ref = _ReferenceResult(bodies, bvs, 10.0)
        assert len(new.faces) == len(ref.faces), name
        for fn, fr in zip(new.faces, ref.faces):
            for k in ("kind", "R", "r", "ang", "sign", "uperiodic", "vperiodic", "umin", "vmin", "area"):
                assert getattr(fn, k) == getattr(fr, k) or (
                    isinstance(getattr(fr, k), float) and math.isnan(getattr(fr, k)) and math.isnan(getattr(fn, k))), (
                    name, fr.idx, k, getattr(fn, k), getattr(fr, k))
            for k in ("O", "X", "Y", "Z", "uv_segs"):
                assert _same_bits(getattr(fn, k), getattr(fr, k)), (name, fr.idx, k)
            assert fn.face.IsEqual(fr.face), (name, fr.idx)
        for k in ("seg_a", "seg_b", "seg_e", "edge_body", "face_bodies"):
            assert _same_bits(getattr(new, k), getattr(ref, k)), (name, k)
        assert new.edge_faces == ref.edge_faces, name
        assert new.emap.Extent() == ref.emap.Extent(), name
    print(PASS, f"the result build is bit-identical to the per-edge build on {len(_gate_shapes())} bodies")


def test_per_face_areas_sum_to_the_solid_area_bit_for_bit():
    """G8 sums the per-face areas instead of a second SurfaceProperties over
    the solid: the same additions in the same (explorer) order."""
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer
    for name, shape in _gate_shapes().items():
        if not shape.solids():
            continue
        sd = shape.solids()[0].wrapped
        g = GProp_GProps()
        BRepGProp.SurfaceProperties_s(sd, g)
        A = 0.0
        exp = TopExp_Explorer(sd, TopAbs_FACE)
        while exp.More():
            gp = GProp_GProps()
            BRepGProp.SurfaceProperties_s(exp.Current(), gp)
            A += gp.Mass()
            exp.Next()
        assert A == g.Mass(), (name, A, g.Mass())
    print(PASS, "per-face areas sum to SurfaceProperties(solid) bit for bit")


def test_g2_fast_counts_what_g2_counts():
    """G2's candidate-pair collinear test gives the original's verdict,
    slitFaces and needleFaces on passing bodies, on a face holding a slit (an
    edge used twice) and on a face with two collinear overlapping line edges;
    and `_collinear_faces` is a superset of the faces the original per-face
    test counts."""
    from build123d import Compound
    shapes = dict(_gate_shapes())
    shapes.update(_slit_shapes())
    mesh = _mesh(_box_tris(0, 0, 0, 10, 10, 10))
    saved = import_gate._ITEMS["G2"]
    seen = {}
    try:
        for name, shape in shapes.items():
            outs = []
            for fn in (import_gate._g2, import_gate._g2_fast):
                import_gate._ITEMS["G2"] = fn
                v = import_gate.check_result(Compound([shape]), mesh, only=("G2",))
                outs.append((v["pass"], v["code"], v["metrics"].get("slitFaces"), v["metrics"].get("needleFaces")))
            assert outs[0] == outs[1], (name, outs)
            seen[name] = outs[0]
    finally:
        import_gate._ITEMS["G2"] = saved
    assert seen["slit face"][1] == "checkSlit" and seen["slit collinear"][1] == "checkSlit", seen
    # superset: random line sets, half of them with a planted collinear overlap
    rng = np.random.default_rng(7)
    for trial in range(40):
        n = int(rng.integers(5, 60))
        lines = []
        for _ in range(n):
            a = rng.normal(size=3) * 10
            d = rng.normal(size=3)
            d /= np.linalg.norm(d)
            lines.append((tuple(a), tuple(a + d * rng.uniform(1, 5)), 1e-7))
        if trial % 2:
            a, b, _t = lines[0]
            a, b = np.array(a), np.array(b)
            lines.append((tuple(a + 0.25 * (b - a)), tuple(a + 1.5 * (b - a)), 1e-7))   # overlaps line 0
        orig = import_gate._g2_lines_orig(lines)
        cand = import_gate._collinear_faces([(0, lines)])
        assert orig == 0 or 0 in cand, (trial, orig, cand)
        assert trial % 2 == 0 or orig > 0, trial
    # a face with very many parallel lines takes the original test whole
    many = [((0.0, float(k), 0.0), (1.0, float(k), 0.0), 1e-7) for k in range(3000)]
    assert 5 in import_gate._collinear_faces([(5, many)])
    print(PASS, f"G2 fast == G2 on {len(shapes)} bodies (slit {seen['slit face'][2]}, collinear "
          f"{seen['slit collinear'][2]}); the candidate test never drops a counting face")


def _slit_shapes():
    """Planar faces built raw (BRep_Builder, no wire checks): a square with a
    spike that runs out and back along ONE edge (the edge used twice), and a
    square whose boundary runs out and back along a line on two separate
    edges (collinear overlap)."""
    from build123d import Face
    from OCP.BRep import BRep_Builder
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeVertex
    from OCP.Geom import Geom_Plane
    from OCP.gp import gp_Pln, gp_Pnt
    from OCP.TopoDS import TopoDS_Face, TopoDS_Wire

    def face(pts, reuse):
        bb = BRep_Builder()
        V = {p: BRepBuilderAPI_MakeVertex(gp_Pnt(p[0], p[1], 0)).Vertex() for p in set(pts)}
        made = {}
        w = TopoDS_Wire()
        bb.MakeWire(w)
        for a, b in zip(pts, pts[1:] + pts[:1]):
            k = tuple(sorted((a, b)))
            if reuse and k in made:
                bb.Add(w, made[k].Reversed())
                continue
            e = BRepBuilderAPI_MakeEdge(V[a], V[b]).Edge()
            made[k] = e
            bb.Add(w, e)
        f = TopoDS_Face()
        bb.MakeFace(f, Geom_Plane(gp_Pln()), 1e-7)
        bb.Add(f, w)
        return Face(f)

    return {
        "slit face": face([(0, 0), (10, 0), (10, 10), (5, 10), (5, 5), (5, 10), (0, 10)], True),
        "slit collinear": face([(0, 0), (10, 0), (10, 10), (6, 10), (6, 4), (6, 8), (0, 10)], False),
    }


def test_bulk_in_face_test_matches_the_banded_one():
    """G4's vectorised in-face test for small planar faces gives exactly
    `_inside_once`'s answer, including points on vertices, on edges and on
    the v of a corner (the half-open rule)."""
    raw, _ = _mesh_body(_filleted_plate(), 0.5, 0.5)
    shapes = [raw, builder._unify_if_valid(raw), _filleted_plate()]
    rng = np.random.default_rng(3)
    checked = 0
    for shape in shapes:
        res = import_gate._Result([shape], [import_gate.bv_of(_diag(shape))], 1.0, None)
        items = []
        for f in res.faces:
            if f.kind != import_gate._PLANE or len(f.uv_segs) > 16 or not len(f.uv_segs):
                continue
            S = f.uv_segs
            corners = S[:, 0]
            lo, hi = S.reshape(-1, 2).min(0), S.reshape(-1, 2).max(0)
            uv = np.concatenate([corners, 0.5 * (S[:, 0] + S[:, 1]),
                                 lo + (hi - lo) * rng.uniform(-0.1, 1.1, size=(40, 2)),
                                 np.column_stack([rng.uniform(lo[0], hi[0], len(corners)), corners[:, 1]])])
            items.append([f, np.arange(len(uv)), None, np.zeros(len(uv)), uv])
        ref = [np.where(res._inside_once(it[0], it[4]), 0.0, np.inf) for it in items]
        saved = import_gate._BULK_PAIRS
        import_gate._BULK_PAIRS = 5_000          # many groups, as on a big result
        try:
            import_gate._bulk_inside(res, items)
        finally:
            import_gate._BULK_PAIRS = saved
        for it, r in zip(items, ref):
            assert _same_bits(it[2], r), (it[0].idx,)
        checked += sum(len(it[4]) for it in items)
    print(PASS, f"bulk in-face test == banded test on {checked} points")


def _inside_reference(res, f, uv):
    """`_Result.inside` + `_inside_once` before the fix round, verbatim: one
    (points x segments) block per v-band and no tick."""
    def once(f, uv):
        S = f.uv_segs
        if len(S) == 0:
            return np.zeros(len(uv), bool)
        if f.bands is None:
            res._inside_once(f, uv[:1])          # the band index is shared (unchanged by the fix)
        vlo, width, nb, members = f.bands
        band = np.clip(((uv[:, 1] - vlo) / width).astype(np.int64), 0, nb - 1)
        w = np.zeros(len(uv))
        for b in np.unique(band):
            pi = np.nonzero(band == b)[0]
            si = members[b]
            if len(si) == 0:
                continue
            a = S[si, 0]
            c = S[si, 1]
            px, py = uv[pi, 0][:, None], uv[pi, 1][:, None]
            ay, cy = a[:, 1][None], c[:, 1][None]
            up = (ay <= py) & (cy > py)
            dn = (cy <= py) & (ay > py)
            cross = (c[:, 0] - a[:, 0])[None] * (py - ay) - (px - a[:, 0][None]) * (cy - ay)
            w[pi] += (up & (cross > 0)).sum(axis=1) - (dn & (cross < 0)).sum(axis=1)
        return np.abs(w) > 0.5

    uv = uv.copy()
    if f.uperiodic:
        uv[:, 0] = f.umin + np.mod(uv[:, 0] - f.umin + 1e-12, 2 * math.pi) - 1e-12
    if f.vperiodic:
        uv[:, 1] = f.vmin + np.mod(uv[:, 1] - f.vmin + 1e-12, 2 * math.pi) - 1e-12
    ins = once(f, uv)
    for du, dv in ((2 * math.pi, 0.0), (0.0, 2 * math.pi), (2 * math.pi, 2 * math.pi)):
        if (du and not f.uperiodic) or (dv and not f.vperiodic):
            continue
        if ins.all():
            break
        rest = np.nonzero(~ins)[0]
        ins[rest] = once(f, uv[rest] + np.array([du, dv]))
    return ins


def test_the_in_face_test_ticks_and_keeps_its_bits():
    """Review 2026-11-22: G4 ran the in-face test of one face as one silent
    block per v-band, so a big holed or curved face of a FITTED result went
    1 to 2.4 s without a tick, and its (points x segments) temporaries were
    most of G4's page faults (G4 0.98-1.33 s -> 0.55 s on the fitted 39k-
    triangle perforated plate, 70k minor faults -> 0). The test now works in
    blocks of rows and ticks between them: the same answer bit for bit
    (every row's count is its own), and a tick per block."""
    from build123d import Box, Cylinder, Pos, RegularPolygon, extrude
    plate = Box(80, 80, 10) - Pos(0, 0, -10) * extrude(RegularPolygon(20, 400), 20)
    tube = Cylinder(10, 30) - Cylinder(6, 30)
    rng = np.random.default_rng(7)
    checked, worst = 0, 0
    for shape in (plate, tube):
        ticks = []
        res = import_gate._Result([shape], [import_gate.bv_of(_diag(shape))], 1.0, lambda: ticks.append(1))
        faces = [f for f in res.faces if f.kind != import_gate._OTHER and len(f.uv_segs)]
        faces.sort(key=lambda f: -len(f.uv_segs))
        for k, f in enumerate(faces[:6]):       # the holed plate faces and the tube's walls, then small ones
            lo, hi = f.uv_segs.reshape(-1, 2).min(0), f.uv_segs.reshape(-1, 2).max(0)
            uv = lo + (hi - lo) * rng.uniform(-0.1, 1.1, size=(60_000 if k < 3 else 2_000, 2))
            uv = np.concatenate([uv, f.uv_segs[:, 0], 0.5 * (f.uv_segs[:, 0] + f.uv_segs[:, 1])])
            ref = _inside_reference(res, f, uv)
            ticks.clear()
            got = res.inside(f, uv)
            assert np.array_equal(got, ref), (f.idx, f.kind)
            nseg = max(len(m) for m in f.bands[3])
            if len(uv) * nseg > 4 * import_gate._INSIDE_PAIRS:
                assert len(ticks) >= 4, (f.idx, len(ticks), nseg)
                worst = max(worst, len(ticks))
            checked += len(uv)
    assert worst, "no face was big enough to need a tick"
    print(PASS, f"in-face test == the pre-fix test on {checked} points (a 400-gon hole, a tube), "
                f"up to {worst} ticks inside one face")


def test_threads_do_not_change_a_bit():
    """The gate's thread pool (G9 winding numbers, G6 residuals, the near-mesh
    screen, the edge-segment pairs) gives the serial run's verdict and every
    metric, and two runs agree."""
    from build123d import Box, Cylinder
    shape = Box(40, 30, 12) - Cylinder(6, 30)
    tris = _tessellate(shape, 0.01, 0.1)
    raw, _ = _mesh_body(shape, 0.01, 0.1)
    from build123d import Compound
    bodies = Compound(builder._explode_solids(raw))
    fitted = builder._fit_surfaces(raw)
    out = {}
    saved = import_gate._THREADS
    try:
        for n in (1, 4, 4):
            import_gate._THREADS = n
            out.setdefault(n, []).append((
                _gate(bodies, tris, full=True), _gate(fitted, tris, fit_attempt=True, full=True)))
        P = np.random.default_rng(1).normal(size=(3000, 3)) * 20
        T = np.asarray(tris, float)
        import_gate._THREADS = 1
        w1 = import_gate._winding_numbers(P, T)
        import_gate._THREADS = 4
        w4 = import_gate._winding_numbers(P, T)
    finally:
        import_gate._THREADS = saved
    assert _same_bits(w1, w4)
    strip = lambda v: (v["pass"], v["item"], v["code"], v["metrics"], [b["codes"] for b in v["bodies"]])  # noqa: E731
    ref = [strip(v) for v in out[1][0]]
    for run in out[4]:
        assert [strip(v) for v in run] == ref, "threaded gate differs from serial"
    print(PASS, f"threaded gate == serial gate (2 attempts, full mode), winding numbers bit-identical "
          f"on {len(P)} points")


def test_nothing_leaks_between_gate_runs():
    """Per-run caches (face areas, solid volumes, the result build) live on
    the run's context: gating a refused attempt, then a passing one on the
    same Mesh, gives each the verdict it gets alone."""
    from build123d import Box, Compound, Pos
    tris = _box_tris(0, 0, 0, 20, 10, 5)
    mesh = _mesh(tris)
    good = Pos(10, 5, 2.5) * Box(20, 10, 5)
    off = Pos(10, 5, 2.5 + 0.5) * Box(20, 10, 5)
    alone = [import_gate.check_result(Compound([s]), _mesh(tris)) for s in (off, good)]
    seq = [import_gate.check_result(Compound([s]), mesh) for s in (off, good)]
    key = lambda v: (v["pass"], v["item"], v["code"], v["metrics"])  # noqa: E731
    assert [key(v) for v in seq] == [key(v) for v in alone], (seq, alone)
    assert not alone[0]["pass"] and alone[1]["pass"]
    print(PASS, "a refused attempt then a passing one on the same mesh: each verdict as alone")


# ============================================================ the read
def _binary(shape):
    import hashlib
    from OCP.BinTools import BinTools
    fd, p = tempfile.mkstemp(suffix=".bin")
    os.close(fd)
    try:
        BinTools.Write_s(shape.wrapped, p)
        return hashlib.md5(open(p, "rb").read()).hexdigest()
    finally:
        os.unlink(p)


def _read_cases():
    """(name, triangles, does the screen take the indexed path)"""
    from build123d import Box, Cylinder, Pos, Sphere
    box = _box_tris(0, 0, 0, 10, 20, 30)
    hollow = np.concatenate([_box_tris(0, 0, 0, 30, 30, 30), _box_tris(10, 10, 10, 20, 20, 20, inward=True)])
    two = np.concatenate([_box_tris(0, 0, 0, 10, 10, 10), _box_tris(20, 0, 0, 30, 10, 10)])
    open_box = np.asarray(box)[1:]
    flipped = np.array(box)
    flipped[0] = flipped[0][[0, 2, 1]]
    # a needle: the apex of a split triangle 1e-7 mm over its base edge
    a, b, c = np.array([0.0, 0, 0]), np.array([10.0, 0, 0]), np.array([5.0, 10, 0])
    apex = np.array([5.0, 1e-7, 0])
    tet_top = np.array([5.0, 3.0, 8.0])
    needle = np.array([[a, apex, c], [apex, b, c], [a, b, apex],
                       [a, c, tet_top], [c, b, tet_top], [b, a, tet_top]])
    touch = np.concatenate([_box_tris(0, 0, 0, 10, 10, 10), _box_tris(5, -10, -10, 15, 0, 0)])
    # non-manifold vertices (review 2026-11-22): two fans of triangles that
    # meet only at one shared vertex index. The screen passed them (every edge
    # used twice, vertices well apart), but sewing keeps a vertex per fan and
    # the indexed build made one: 8 vs 7 vertices, 16 vs 15 on the cubes.
    o = np.zeros(3)
    e = np.eye(3)
    tet_up = [[o, e[1], e[0]], [o, e[0], e[2]], [e[0], e[1], e[2]], [e[1], o, e[2]]]
    tet_down = [[o, -e[0], -e[1]], [o, -e[2], -e[0]], [-e[0], -e[2], -e[1]], [-e[1], -e[2], o]]
    two_tets = np.asarray(tet_up + tet_down, float)
    corner = np.concatenate([_box_tris(0, 0, 0, 10, 10, 10), _box_tris(10, 10, 10, 20, 20, 20)])
    return [
        ("box", box, True),
        ("filleted plate", _tessellate(_filleted_plate(), 0.05, 0.3), True),
        ("sphere", _tessellate(Sphere(8), 0.02, 0.2), True),
        ("bored block", _tessellate(Box(40, 30, 12) - Cylinder(6, 30), 0.02, 0.15), True),
        ("hollow box (two shells)", hollow, True),
        ("two boxes", two, True),
        ("plate of parts", _tessellate(Pos(0, 0, 0) * _plate_of(3), 0.1, 0.3), True),
        ("open box", open_box, False),
        ("one triangle flipped", flipped, False),
        ("needle apex 1e-7 over its own edge", needle, True),
        ("a corner of one box on an edge of another", touch, False),
        ("two tets sharing one vertex", two_tets, False),
        ("two cubes touching at a corner", corner, False),
    ]


def test_the_indexed_read_is_the_sewn_read_byte_for_byte():
    """`_mesh_read` builds a closed, consistently wound mesh by vertex index
    instead of sewing it (thingi-314003: 224 s -> 10 s). The shapes are
    IDENTICAL to Mesher().read's: binary BRep byte for byte (faces, planes,
    the edge each pair keeps, pcurves, tolerances, regularity, face order,
    shells, the solid), labels and colours, a needle triangle included. A
    mesh the screen turns away (open, a flipped triangle, a vertex of one part
    on an edge of another) is sewn as before, so it is identical too."""
    from build123d import Mesher
    took = []
    for name, tris, fast in _read_cases():
        with tempfile.TemporaryDirectory() as d:
            path = _write_stl(os.path.join(d, "m.stl"), tris)
            want = Mesher().read(path)
            got = builder._mesh_read(path)
            m = Mesher()
            m.model.QueryReader("stl").ReadFromFile(path)
            it = m.model.GetMeshObjects()
            it.MoveNext()
            V, F = builder._mesh_object_arrays(it.GetCurrentMeshObject())
        assert builder._sewing_is_indexing(V, F) == fast, (name, fast)
        assert len(got) == len(want), name
        for g, w in zip(got, want):
            assert type(g) is type(w) and g.label == w.label and g.color == w.color, name
            assert _binary(g) == _binary(w), f"{name}: the indexed read differs from the sewn one"
        took.append(name if fast else name + " (sewn)")
    print(PASS, "indexed read == sewn read, byte for byte: " + ", ".join(took))


def _named_coloured_3mf(path):
    """A 3MF whose objects really carry a name and a base-material colour,
    written with lib3mf directly (Mesher.write drops both on the way to the
    file, so a fixture written that way reads back ('', None) on either read
    and pins nothing): a closed cube (the indexed read) and an open box, one
    face short (the sew)."""
    import ctypes
    from build123d import Mesher
    from build123d.mesher import Lib3MF
    m = Mesher()
    for name, rgba, tris in (("cube", (1, 0, 0, 1), _box_tris(0, 0, 0, 10, 10, 10)),
                             ("open lid", (0, 0, 1, 1), np.asarray(_box_tris(20, 0, 0, 25, 5, 5))[1:])):
        V, inv = np.unique(np.asarray(tris, float).reshape(-1, 3), axis=0, return_inverse=True)
        obj = m.model.AddMeshObject()
        obj.SetGeometry([Lib3MF.Position((ctypes.c_float * 3)(*v)) for v in V],
                        [Lib3MF.Triangle((ctypes.c_uint * 3)(*map(int, f))) for f in inv.reshape(-1, 3)])
        obj.SetName(name)
        grp = m.model.AddBaseMaterialGroup()
        mid = grp.AddMaterial(Name=name, DisplayColor=m.wrapper.FloatRGBAToColor(*rgba))
        obj.SetObjectLevelProperty(grp.GetResourceID(), mid)
        m.model.AddBuildItem(obj, m.wrapper.GetIdentityTransform())
    m.model.QueryWriter("3mf").WriteToFile(path)


def test_a_coloured_two_object_3mf_reads_the_same():
    """3MF objects keep their own label and colour, each object read on its
    own: the closed one indexed, the open one sewn."""
    from build123d import Mesher
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "two.3mf")
        _named_coloured_3mf(path)
        want = Mesher().read(path)
        got = builder._mesh_read(path)
        m = Mesher()
        m.model.QueryReader("3mf").ReadFromFile(path)
        it = m.model.GetMeshObjects()
        fast = []
        for _ in range(it.Count()):
            it.MoveNext()
            fast.append(builder._sewing_is_indexing(*builder._mesh_object_arrays(it.GetCurrentMeshObject())))
    assert fast == [True, False], fast
    labels = [(w.label, tuple(w.color) if w.color else None) for w in want]
    assert labels == [("cube", (1.0, 0.0, 0.0, 1.0)), ("open lid", (0.0, 0.0, 1.0, 1.0))], labels
    assert [(g.label, tuple(g.color) if g.color else None) for g in got] == labels
    assert [type(g) for g in got] == [type(w) for w in want]
    assert [_binary(g) for g in got] == [_binary(w) for w in want]
    print(PASS, f"a two-object 3MF reads the same objects, labels and colours ({labels}), one indexed, one sewn")


# ============================================================ the stored bodies
def test_a_multi_part_import_stores_the_gated_bodies():
    """A multi-part mesh ships the bodies the gate judged: the rebuild's
    validated explode passes them straight through (no merge of the file
    again: thingi-314003's rebuild 18.7 -> 4.4 s) and gives the same bodies as
    before. A file with a cavity still stores the pre-explode shape and is
    merged on rebuild as before. The payload's `faces` counts the bodies'."""
    from test_import_gate import _import, _rebuild
    parts = np.concatenate([_box_tris(0, 0, 0, 10, 10, 10), _box_tris(20, 0, 0, 30, 10, 10),
                            _box_tris(40, 0, 0, 45, 5, 5)])
    hollow = np.concatenate([_box_tris(0, 0, 0, 30, 30, 30), _box_tris(10, 10, 10, 20, 20, 20, inward=True)])
    out = {}
    for name, tris in (("parts", parts), ("hollow", hollow)):
        imp = _import(tris, name)
        merges = []
        saved = builder._unify_if_valid

        def counting(shape):
            merges.append(1)
            return saved(shape)
        builder._unify_if_valid = counting
        try:
            errs, bodies = _rebuild(imp, name)
        finally:
            builder._unify_if_valid = saved
        assert not errs, errs
        out[name] = (imp["faces"], len(merges), sorted(round(abs(b["shape"].volume), 6) for b in bodies),
                     [len(b["shape"].faces()) for b in bodies])
    assert out["parts"][:2] == (18, 0) and out["parts"][2] == [125.0, 1000.0, 1000.0], out["parts"]
    assert out["hollow"][1] == 1 and out["hollow"][2] == [26000.0], out["hollow"]
    print(PASS, f"3 parts: payload {out['parts'][0]} faces, rebuild merged {out['parts'][1]} times, bodies "
          f"{out['parts'][2]}; a cavity is merged on rebuild as before ({out['hollow'][2]})")


TESTS = [
    test_the_fit_census_is_unchanged,
    test_the_fit_still_checks_validity_when_everything_else_passes,
    test_r2_plain_reuses_only_a_discarded_refacet,
    test_the_ladder_import_is_unchanged_by_the_memo,
    test_the_result_build_is_unchanged,
    test_per_face_areas_sum_to_the_solid_area_bit_for_bit,
    test_g2_fast_counts_what_g2_counts,
    test_bulk_in_face_test_matches_the_banded_one,
    test_the_in_face_test_ticks_and_keeps_its_bits,
    test_threads_do_not_change_a_bit,
    test_nothing_leaks_between_gate_runs,
    test_the_indexed_read_is_the_sewn_read_byte_for_byte,
    test_a_coloured_two_object_3mf_reads_the_same,
    test_a_multi_part_import_stores_the_gated_bodies,
]


if __name__ == "__main__":
    print("import speed pins (M2)")
    only = sys.argv[1:]
    for t in TESTS:
        if only and t.__name__ not in only:
            continue
        t()
    print("all import speed tests passed")
