"""The import result gate and the import ladder (M2a, `.fable/m2/m2-design.md`).

Two halves:

1. Drills on `import_gate.check_result` itself: results that must be refused
   (each names the code it must be refused with) and results that must pass,
   plus the gate's own costs, seal and hygiene.
2. Legs that enter where the user enters: `builder.import_geometry` on a mesh
   file, then `builder.rebuild` on the payload, exactly as the app does. These
   are the behaviour changes, and each was run RED on the code before M2a
   (`.fable/m2/m2a-impl.md` has the runs).

Every fixture is built in-process (build123d + BRepMesh or a hand-made STL);
no corpus file and no user file is read, except the env-gated leg at the end.

Run: `.venv/bin/python test_import_gate.py` from sidecar/.
"""
import ast
import json
import math
import os
import struct
import sys
import tempfile

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
os.environ.setdefault("SINDRI_BLOB_DIR", tempfile.mkdtemp(prefix="sindri-gate-blobs-"))
os.environ.setdefault("SINDRI_SIDECAR_PORT", "8799")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import numpy as np  # noqa: E402

import builder  # noqa: E402
from builder import import_geometry, rebuild  # noqa: E402

PASS = "  ok"
HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURES = os.path.join(HERE, "..", "src", "io", "__fixtures__")


# ---------------------------------------------------------------- fixtures
def _box_tris(x0, y0, z0, x1, y1, z1, inward=False):
    P = np.array([[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
                  [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], float)
    F = [(0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7), (0, 1, 5), (0, 5, 4),
         (1, 2, 6), (1, 6, 5), (2, 3, 7), (2, 7, 6), (3, 0, 4), (3, 4, 7)]
    T = [P[list(f)] for f in F]
    return [t[[0, 2, 1]] for t in T] if inward else T


def _write_stl(path, tris):
    with open(path, "wb") as fh:
        fh.write(b"\0" * 80 + struct.pack("<I", len(tris)))
        for t in tris:
            a, b, c = (np.asarray(p, float) for p in t)
            n = np.cross(b - a, c - a)
            n = n / (np.linalg.norm(n) or 1.0)
            fh.write(struct.pack("<12fH", *n, *a, *b, *c, 0))
    return path


def _tessellate(shape, lin=0.05, ang=0.5):
    """Triangles (n,3,3) of a build123d shape, outward, via BRepMesh. The
    shape's triangulation is removed again afterwards."""
    from OCP.BRep import BRep_Tool
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.BRepTools import BRepTools
    from OCP.TopAbs import TopAbs_REVERSED
    from OCP.TopLoc import TopLoc_Location

    BRepMesh_IncrementalMesh(shape.wrapped, lin, False, ang, True)
    out = []
    for f in shape.faces():
        loc = TopLoc_Location()
        tr = BRep_Tool.Triangulation_s(f.wrapped, loc)
        tf = loc.Transformation()
        N = np.array([[p.X(), p.Y(), p.Z()] for p in
                      (tr.Node(i).Transformed(tf) for i in range(1, tr.NbNodes() + 1))])
        rev = f.wrapped.Orientation() == TopAbs_REVERSED
        for i in range(1, tr.NbTriangles() + 1):
            a, b, c = tr.Triangle(i).Get()
            t = N[[a - 1, b - 1, c - 1]]
            out.append(t[[0, 2, 1]] if rev else t)
    BRepTools.Clean_s(shape.wrapped)
    return np.array(out)


def _cyl_rings(R, h, n_theta=48, n_z=6):
    """A closed cylinder mesh with vertex RINGS up the side (BRepMesh puts
    vertices on the rims only, where a too-big result's caps hold them at
    distance 0), exactly on the circle, z from -h/2 to h/2."""
    th = np.linspace(0, 2 * math.pi, n_theta, endpoint=False)
    zs = np.linspace(-h / 2, h / 2, n_z)
    ring = lambda z: np.stack([R * np.cos(th), R * np.sin(th), np.full_like(th, z)], axis=1)  # noqa: E731
    T = []
    for z0, z1 in zip(zs[:-1], zs[1:]):
        a, b = ring(z0), ring(z1)
        for i in range(n_theta):
            j = (i + 1) % n_theta
            T.append(np.array([a[i], a[j], b[j]]))
            T.append(np.array([a[i], b[j], b[i]]))
    for z, up in ((zs[0], False), (zs[-1], True)):
        r = ring(z)
        c = np.array([0, 0, z])
        for i in range(n_theta):
            j = (i + 1) % n_theta
            T.append(np.array([c, r[i], r[j]]) if up else np.array([c, r[j], r[i]]))
    return np.array(T)


def _diag(shape):
    bb = shape.bounding_box()
    return math.sqrt(bb.size.X ** 2 + bb.size.Y ** 2 + bb.size.Z ** 2)


def _mesh(tris):
    import import_gate
    return import_gate.mesh_from_triangles(np.asarray(tris, float))


def _gate(shape, tris_or_mesh, **kw):
    import import_gate
    from build123d import Compound
    m = tris_or_mesh if isinstance(tris_or_mesh, import_gate.Mesh) else _mesh(tris_or_mesh)
    sh = shape if isinstance(shape, Compound) else Compound([shape])
    return import_gate.check_result(sh, m, **kw)


def _refused(v, code):
    assert not v["pass"] and v["code"] == code, f"expected {code}, got {v['item']}/{v['code']}"


def _passed(v, what):
    assert v["pass"], f"{what}: refused by {v['item']} ({v['code']}) {v['metrics']}"


def _bar(D, fit):
    import import_gate
    return import_gate.bv_of(D) * (import_gate.FIT_BAR_FACTOR if fit else 1.0)


def _import(tris, name="part", **kw):
    with tempfile.TemporaryDirectory() as d:
        return import_geometry(_write_stl(os.path.join(d, name + ".stl"), tris), "stl", **kw)


def _rebuild(payload, name="part", extra=None):
    f = {"id": "f1", "type": "import", "format": "stl", "name": name, "geom": payload["geom"]}
    for k in ("keepCavities", "meshOnly", "noUnify"):
        if payload.get(k):
            f[k] = True
    doc = {"parameters": {}, "features": [f] + (extra or [])}
    _part, errs, bodies = rebuild(doc)
    return errs, bodies


def _fixture(name, payload, asserted):
    """The contract fixture the frontend's vitest leg reads (design 5.4):
    written when missing (or with SINDRI_WRITE_FIXTURES=1), else compared on
    the keys this test asserts, so the sidecar cannot drift from what the app
    was tested against."""
    path = os.path.join(FIXTURES, name)
    clean = {k: v for k, v in payload.items() if k != "geom"}
    clean["geom"] = "blob:fixture"
    if os.environ.get("SINDRI_WRITE_FIXTURES") == "1" or not os.path.exists(path):
        os.makedirs(FIXTURES, exist_ok=True)
        with open(path, "w") as fh:
            json.dump(clean, fh, indent=2, sort_keys=True)
            fh.write("\n")
        return
    with open(path) as fh:
        old = json.load(fh)

    def dig(d, dotted):
        for k in dotted.split("."):
            d = d[int(k)] if isinstance(d, list) else d.get(k) if isinstance(d, dict) else None
            if d is None:
                return None
        return d
    for key in asserted:
        assert dig(old, key) == dig(clean, key), (
            f"{name}: the committed fixture says {key} = {dig(old, key)!r}, the sidecar now sends "
            f"{dig(clean, key)!r}; rerun with SINDRI_WRITE_FIXTURES=1 and update the vitest leg")


# ============================================================ 1. drills
def test_off_mesh_cylinders_are_refused():
    """R + 1% and R + 1.1 x bar against the mesh of R, with the plain and the
    fit bar (a drill on a fit attempt scales by FIT_BAR_FACTOR so it tests the
    bar the ladder really uses), and +0.85% at R 10."""
    from build123d import Cylinder

    R, h = 10.0, 20.0
    mesh = _mesh(_cyl_rings(R, h))
    D = math.sqrt((2 * R) ** 2 * 2 + h ** 2)
    for fit in (False, True):
        for dr in (0.01 * R, 1.1 * _bar(D, fit), 0.0085 * R):
            _refused(_gate(Cylinder(R + dr, h), mesh, fit_attempt=fit), "checkOffMesh")
    print(PASS, "cylinders 1%, 1.1 x bar and 0.85% too big are refused on both bars (checkOffMesh)")


def test_a_moved_plane_and_a_shifted_floor_are_refused():
    from build123d import Box, Pos

    mesh = _grid_box_tris(-5, -10, -15, 5, 10, 15)
    _refused(_gate(Pos(0, 0, 0.025) * Box(10, 20, 30.05), mesh), "checkOffMesh")
    pocket = Box(40, 40, 10) - Pos(0, 0, 3) * Box(20, 20, 4)
    shifted = Box(40, 40, 10) - Pos(0, 0, 3 - 0.125) * Box(20, 20, 4.25)
    v = _gate(shifted, _tessellate(pocket))
    # the pocket mesh has vertices only at its corners, which a deeper pocket's
    # walls still hold: the floor's facets are what is off (G5) if G4 cannot see it
    assert not v["pass"] and v["code"] in ("checkOffMesh", "checkFacetOff"), (v["item"], v["code"])
    print(PASS, "a face moved 0.05 mm and a pocket floor 0.25 mm deeper are refused (checkOffMesh)")


def test_a_wrong_side_scallop_is_refused():
    """Every mesh vertex ON the result, and still the wrong shape: a 24-gon
    prism against a result whose sides are CONCAVE cylinder patches through the
    polygon's vertex lines. Only the sign rule (mesh convexity) sees it."""
    from build123d import Compound, Cylinder, Pos, RegularPolygon, extrude

    R, h, n = 20.0, 10.0, 24
    prism = extrude(RegularPolygon(R, n, major_radius=True), h)
    mesh = _tessellate(prism)
    out = prism
    for i in range(n):
        a0, a1 = 2 * math.pi * i / n, 2 * math.pi * (i + 1) / n
        m = 0.5 * np.array([R * (math.cos(a0) + math.cos(a1)), R * (math.sin(a0) + math.sin(a1))])
        c = 2 * m  # the origin reflected across the side: radius R passes through both corners
        out = out - Pos(c[0], c[1], h / 2) * Cylinder(R, 3 * h)
    if isinstance(out, Compound):
        out = out.solids()[0]
    v = _gate(out, mesh, fit_attempt=True)
    assert v["metrics"].get("overBv") == 0, f"the drill is meant to keep every vertex on the result: {v['metrics']}"
    assert not v["pass"] and v["code"] in ("checkFacetOff", "checkSurfaceOff"), (v["item"], v["code"])
    print(PASS, f"the wrong-side scallop is refused by {v['item']} ({v['code']}), every vertex on it")


def test_topology_drills_are_refused():
    from OCP.BRep import BRep_Builder
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS
    from build123d import Box, Compound, Shell

    box = Box(10, 20, 30)
    mesh = _tessellate(box)
    # one face deleted
    _refused(_gate(Shell(box.faces()[1:]), mesh), "checkOpened")
    # raw soup: unsewn triangles
    soup = Compound([_tri_face(t) for t in mesh])
    _refused(_gate(soup, mesh), "checkOpened")
    # one edge with a 1 mm tolerance
    loose = Box(10, 20, 30)
    e = TopoDS.Edge_s(TopExp_Explorer(loose.wrapped, TopAbs_EDGE).Current())
    BRep_Builder().UpdateEdge(e, 1.0)
    _refused(_gate(loose, mesh), "checkLooseTolerance")
    # the box shell reversed
    inv = builder._solid_of([builder.Shell(box.shells()[0].wrapped.Reversed())])
    _refused(_gate(inv, mesh), "checkInsideOut")
    # two parts in the mesh, one in the result
    two = np.concatenate([_box_tris(0, 0, 0, 10, 10, 10), _box_tris(20, 0, 0, 30, 10, 10)])
    _refused(_gate(_box_at(0, 0, 0, 10), two), "checkLostPart")
    print(PASS, "a deleted face, a raw soup, a 1 mm edge, an inside-out shell and a lost part are refused")


def _shell_solid(faces, reverse_first=False):
    """A TopoDS_Solid made with BRep_Builder from these faces AS GIVEN (no
    sewing, no orientation repair), optionally with the first face reversed."""
    from OCP.BRep import BRep_Builder
    from OCP.TopoDS import TopoDS_Shell, TopoDS_Solid
    from build123d import Solid

    bld = BRep_Builder()
    sh = TopoDS_Shell()
    bld.MakeShell(sh)
    for i, f in enumerate(faces):
        bld.Add(sh, f.wrapped.Reversed() if (reverse_first and i == 0) else f.wrapped)
    sh.Closed(True)
    so = TopoDS_Solid()
    bld.MakeSolid(so)
    bld.Add(so, sh)
    return Solid(so)


def _grid_box_tris(x0, y0, z0, x1, y1, z1, n=4):
    """A closed box mesh with an n x n vertex grid on every side (interior
    vertices, so a moved face has mesh vertices in its middle)."""
    lo, hi = np.array([x0, y0, z0], float), np.array([x1, y1, z1], float)
    T = []
    for axis in range(3):
        for side in (0, 1):
            u, v = [i for i in range(3) if i != axis]
            g = np.zeros((n + 1, n + 1, 3))
            for i in range(n + 1):
                for j in range(n + 1):
                    p = lo.copy()
                    p[axis] = hi[axis] if side else lo[axis]
                    p[u] = lo[u] + (hi[u] - lo[u]) * i / n
                    p[v] = lo[v] + (hi[v] - lo[v]) * j / n
                    g[i, j] = p
            want = np.zeros(3)
            want[axis] = 1 if side else -1
            for i in range(n):
                for j in range(n):
                    a, b, c, d = g[i, j], g[i + 1, j], g[i + 1, j + 1], g[i, j + 1]
                    for t in (np.array([a, b, c]), np.array([a, c, d])):
                        if np.cross(t[1] - t[0], t[2] - t[0]) @ want < 0:
                            t = t[[0, 2, 1]]
                        T.append(t)
    return np.array(T)


def _tri_face(t):
    from build123d import Face, Wire
    return Face(Wire.make_polygon([tuple(map(float, p)) for p in t], close=True))


def _box_at(x, y, z, s):
    from build123d import Box, Pos
    return Pos(x + s / 2, y + s / 2, z + s / 2) * Box(s, s, s)


def test_touching_boxes_are_refused_as_empty():
    """Boxes sharing an edge, and stacked on a face, as today's pipeline builds
    them: one body of volume 0, or bodies 2000 / 0 / 0. Both refused
    (checkEmptySolid) until M2b's touching-part rung can split them."""
    from build123d import Compound, Mesher

    for name, tris in (("edge", _box_tris(0, 0, 0, 10, 10, 10) + _box_tris(10, 10, 0, 20, 20, 10)),
                       ("stack", _box_tris(0, 0, 0, 10, 10, 10) + _box_tris(0, 0, 10, 10, 10, 20))):
        with tempfile.TemporaryDirectory() as d:
            raw = Mesher().read(_write_stl(os.path.join(d, name + ".stl"), tris))[0]
        bodies = builder._explode_solids(builder._orient_shells(raw)[0], validate=True)
        _refused(_gate(Compound(bodies), tris), "checkEmptySolid")
    print(PASS, "boxes touching on an edge or a face are refused (checkEmptySolid)")


def test_a_point_loop_is_refused():
    """The needle-beside-a-bore fixture, fitted with `_drop_point_loops`
    switched off: BRepCheck calls the body valid, the gate does not."""
    from build123d import Compound, Mesher
    import test_needle_split as tn

    saved = builder._drop_point_loops
    builder._drop_point_loops = lambda s: s
    try:
        with tempfile.TemporaryDirectory() as d:
            path = tn._bored_plate_with_a_needle(d)
            raw = Mesher().read(path)[0]
            fitted = builder._fit_surfaces(builder._unify_if_valid(raw))
            mesh = _mesh(np.array([np.array(t) for t in tn._read_stl(path)]))
    finally:
        builder._drop_point_loops = saved
    assert fitted.is_valid
    _refused(_gate(Compound([fitted]), mesh, fit_attempt=True), "checkPointLoop")
    print(PASS, "a fitted body with a point loop is refused (checkPointLoop), though BRepCheck passes it")


def test_g10_is_only_a_veto():
    """A hole moved at equal volume: G4 refuses it, G10 alone would not."""
    from build123d import Box, Cylinder, Pos

    mesh = _tessellate(Box(60, 30, 10) - Pos(-10, 0, 0) * Cylinder(4, 20), lin=0.02, ang=0.2)
    v = _gate(Box(60, 30, 10) - Pos(10, 0, 0) * Cylinder(4, 20), mesh, fit_attempt=True, full=True)
    # the old bore's rim vertices sit on the new top face: its FACETS are off
    assert v["code"] in ("checkOffMesh", "checkFacetOff"), v["code"]
    m = v["metrics"]
    assert m["dVolume"] <= m["dVolumeBar"], m
    print(PASS, f"a moved hole is refused ({v['code']}), and G10 passes it (a veto, not a test of shape)")


def test_g10_reports_a_tessellation_volume_on_request():
    """Revision B3 (recognition round 2): with SINDRI_GATE_TESS_VOLUME=1 the
    gate records dVolumeTess (a 0.002 mm tessellation) beside the GProp
    dVolume, and the verdict does not move; without it, nothing is computed.
    RED before: no dVolumeTess key."""
    from build123d import Box, Cylinder, Pos

    shape = Box(60, 30, 10) - Pos(-10, 0, 0) * Cylinder(4, 20)
    mesh = _tessellate(shape, lin=0.02, ang=0.2)
    off = _gate(shape, mesh, fit_attempt=True)
    old = os.environ.get("SINDRI_GATE_TESS_VOLUME")
    os.environ["SINDRI_GATE_TESS_VOLUME"] = "1"
    try:
        on = _gate(shape, mesh, fit_attempt=True)
    finally:
        if old is None:
            os.environ.pop("SINDRI_GATE_TESS_VOLUME")
        else:
            os.environ["SINDRI_GATE_TESS_VOLUME"] = old
    assert "dVolumeTess" not in off["metrics"], off["metrics"]
    m = on["metrics"]
    assert on["pass"] == off["pass"] and m["dVolume"] == off["metrics"]["dVolume"], (on, off)
    # the exact bore is outside its own 0.02 mm mesh by the chord deficit; the
    # fine tessellation reads the same deficit as GProp, to its deflection
    assert abs(m["dVolumeTess"] - m["dVolume"]) <= 0.002 * 2 * math.pi * 4 * 10 + 1e-6, m
    print(PASS, f"G10 reports dVolumeTess {m['dVolumeTess']:.4f} beside dVolume {m['dVolume']:.4f} on request")


def test_an_inconsistent_shell_above_the_face_cap_is_refused():
    """With the whole-shape BRepCheck replaced by the per-face check (cap
    override), an edge used twice in the same sense is still caught (G8 e)."""
    from build123d import Box

    bad = _shell_solid(Box(10, 20, 30).faces(), reverse_first=True)
    v = _gate(bad, _tessellate(Box(10, 20, 30)), _g1_cap=0)
    _refused(v, "checkInvalid")
    print(PASS, "an inconsistently oriented closed shell is refused (checkInvalid) with per-face BRepCheck")


def test_exact_results_pass_against_their_own_tessellations():
    """The traps v1's prototype fell into: a perfect R20 sphere was refused.
    Exact sphere, torus, cone and cylinder results, coarse (angular 0.5) and
    fine tessellations of themselves, at D ~10 and ~500, on the fit bar."""
    from build123d import Cone, Cylinder, Sphere, Torus

    for scale in (0.1, 5.0):
        for name, mk in (("sphere", lambda s: Sphere(20 * s)), ("torus", lambda s: Torus(30 * s, 5 * s)),
                         ("cone", lambda s: Cone(10 * s, 5 * s, 20 * s)), ("cylinder", lambda s: Cylinder(10 * s, 20 * s))):
            for lin, ang in ((1.0 * scale, 0.5), (0.05 * scale, 0.2)):
                _passed(_gate(mk(scale), _tessellate(mk(scale), lin, ang), fit_attempt=True),
                        f"{name} x{scale} lin {lin}")
    print(PASS, "exact sphere, torus, cone and cylinder pass against coarse and fine meshes at D 10 and 500")


def test_the_mesher_result_of_each_mesh_passes():
    from build123d import Box, Compound, Cylinder, Mesher, Sphere

    for name, shape in (("box", Box(10, 20, 30)), ("cyl", Cylinder(10, 20)), ("sphere", Sphere(20)),
                        ("bored", Box(40, 40, 10) - Cylinder(6, 20))):
        tris = _tessellate(shape, 0.1, 0.5)
        with tempfile.TemporaryDirectory() as d:
            path = _write_stl(os.path.join(d, name + ".stl"), tris)
            import import_gate
            mesh = import_gate.load_mesh(path, "stl")
            raw = Mesher().read(path)[0]
        _passed(_gate(Compound(builder._explode_solids(raw)), mesh), f"Mesher {name}")
    print(PASS, "the Mesher sew of each mesh passes the faceted gate")


def test_a_pole_duplicate_sphere_reads_closed_and_runs_g9():
    """A BRepMesh sphere STL carries duplicate pole vertices: by exact float
    identity it reads open and the winding-number veto is skipped."""
    from build123d import Sphere
    import import_gate

    tris = _tessellate(Sphere(20), 0.5, 0.5)
    with tempfile.TemporaryDirectory() as d:
        mesh = import_gate.load_mesh(_write_stl(os.path.join(d, "s.stl"), tris), "stl")
    assert mesh.closed, (mesh.boundary_length, mesh.collapsed, mesh.welded)
    v = _gate(Sphere(20), mesh, fit_attempt=True)
    _passed(v, "pole sphere")
    assert v["metrics"]["wnPoints"] > 0, v["metrics"]
    print(PASS, f"the pole-duplicate sphere welds closed ({mesh.collapsed} collapsed) and G9 ran on "
                f"{v['metrics']['wnPoints']} points")


def test_the_in_face_test_survives_a_ray_through_a_corner():
    """The +u ray from a point level with a polygon corner passes exactly
    through it: a parity count double-counts it. The half-open rule does not."""
    from build123d import Face, Wire
    import import_gate

    pts = [(0, 0, 0), (10, 0, 0), (10, 4, 0), (6, 4, 0), (6, 6, 0), (10, 6, 0), (10, 10, 0),
           (0, 10, 0), (0, 6, 0), (2, 5, 0), (0, 4, 0)]
    face = Face(Wire.make_polygon(pts, close=True))
    res = import_gate._Result([face], [import_gate.bv_of(14.0)], 1.0, None)
    f = res.faces[0]
    P = np.array([[3, 4, 0], [3, 6, 0], [8, 5, 0], [1, 5, 0], [5, 5, 0], [3, 2, 0], [11, 4, 0]], float)
    _d, uv, _ = import_gate._analytic(f, P)
    got = res.inside(f, uv).tolist()
    assert got == [True, True, False, False, True, True, False], got
    print(PASS, "points level with a corner classify right (no parity double count)")


def test_the_gate_is_cheap_on_a_sphere_at_any_radius():
    """The v1 G6 meshed each face at b_v/4: 581k triangles and 3.8 GB for one
    sphere face. The scaffold is bounded by angle, whatever the radius."""
    from build123d import Sphere
    import resource

    hwm0 = _vm_hwm_mb()
    for R in (20, 25, 80, 250):
        v = _gate(Sphere(R), _tessellate(Sphere(R), R / 40.0, 0.5), fit_attempt=True)
        _passed(v, f"sphere R{R}")
        assert v["metrics"]["scaffoldTriangles"] < 50_000, v["metrics"]["scaffoldTriangles"]
    grew = _vm_hwm_mb() - hwm0
    assert grew < 200, f"peak RSS grew {grew:.0f} MB"
    del resource
    print(PASS, f"spheres R 20 to 250: scaffold < 50,000 triangles, peak RSS +{grew:.0f} MB")


def _vm_hwm_mb():
    try:
        with open("/proc/self/status") as fh:
            for line in fh:
                if line.startswith("VmHWM:"):
                    return int(line.split()[1]) / 1024.0
    except OSError:
        pass
    return 0.0


def test_the_gate_leaves_no_triangulation():
    """Faces the gate meshed are cleaned in a finally: also when an item
    raises after the scaffold was made."""
    from OCP.BRep import BRep_Tool
    from OCP.TopLoc import TopLoc_Location
    from build123d import Cylinder
    import import_gate

    def tri_count(shape):
        return sum(1 for f in shape.faces() if BRep_Tool.Triangulation_s(f.wrapped, TopLoc_Location()) is not None)

    cyl = Cylinder(10, 20)
    mesh = _tessellate(Cylinder(10, 20))
    _gate(cyl, mesh, fit_attempt=True)
    assert tri_count(cyl) == 0, "the gate left its scaffold on the result"
    saved = import_gate._residual_to_mesh

    def boom(*a, **k):
        raise RuntimeError("injected")
    import_gate._residual_to_mesh = boom
    try:
        raised = False
        try:
            _gate(cyl, mesh, fit_attempt=True)
        except RuntimeError:
            raised = True
        assert raised
    finally:
        import_gate._residual_to_mesh = saved
    assert tri_count(cyl) == 0, "an exception inside G6 left the scaffold on the result"
    print(PASS, "the gate removes every triangulation it made, exception or not")


def test_sagitta_closed_forms_match_a_dense_reference():
    from build123d import Cylinder, Sphere
    import import_gate as g

    rng = np.random.default_rng(1)
    ref_grid = g._bary_grid(40)
    for shape in (Sphere(20), Cylinder(10, 20)):
        res = g._Result([shape], [g.bv_of(40)], 1.0, None)
        f = next(x for x in res.faces if x.kind in (g._SPHERE, g._CYL))
        # triangles with vertices near the surface
        T = rng.normal(size=(50, 3, 3)) * 2.0 + np.array([20.0, 0, 0]) * (1 if f.kind == g._SPHERE else 0.5)
        emin, emax = g._sagitta_closed(f, T)
        dense = g._analytic(f, np.einsum("gk,nkd->ngd", ref_grid, T).reshape(-1, 3))[0].reshape(50, -1)
        assert np.all(emin <= dense.min(axis=1) + 1e-9), "the closed-form minimum is above a sampled point"
        assert np.all(np.abs(emin - dense.min(axis=1)) <= 0.01 * np.abs(dense.min(axis=1)) + 1e-3)
        assert np.allclose(emax, dense.max(axis=1), atol=1e-9)
    print(PASS, "the cylinder and sphere sagitta closed forms bound and match a level-40 reference")


def test_weld_counts():
    import import_gate as g

    T = np.array(_box_tris(0, 0, 0, 10, 10, 10))
    T2 = T.copy()
    T2[0, 0] += 1e-7          # one vertex a hair off its twin: welds
    m = g.mesh_from_triangles(T2)
    assert m.closed and m.welded == 1 and m.collapsed == 0, (m.closed, m.welded, m.collapsed)
    needle = np.concatenate([T, [[T[0, 0], T[0, 1], T[0, 1]]]])
    m2 = g.mesh_from_triangles(needle)
    assert m2.collapsed == 1, m2.collapsed
    print(PASS, "weld merges a 1e-7 mm twin and drops an index-degenerate triangle")


def test_bars_are_sealed():
    import import_gate as g

    assert (g.BV_ABS, g.BV_REL, g.TOL_CAP_FACETED, g.FIT_BAR_FACTOR) == (1e-3, 2e-5, 0.1, 10.0)
    assert g.TOL_CAP_FACETED == builder._FIT_EDGE_TOL_CAP
    assert (g.G1_SHAPE_FACE_CAP, g.R2M_SAMPLES, g.R2M_EDGE_SHARE) == (8_000, {"faceted": 20_000, "light": 20_000}, 0.30)
    assert (g.EXACT_FAR_MAX, g.SPECK_AREA_SHARE, g.G1_SHELL_FACE_CAP) == (200, 1e-4, 20_000)
    assert (g.SCAFFOLD_ANG, g.SCAFFOLD_TRI_BUDGET, g.WN_PAIR_BUDGET, g.WN_MIN, g.WN_MAX) == (0.5, 200_000, 1e8, 500, 2000)
    assert (g.FEATURE_ANGLE, g.SAG_GRID, g.SEED) == (30.0, 8, 0)
    assert g.ORDER == ("G8", "G7", "G3a", "G1", "G2", "G4", "G5", "G6", "G9", "G10")
    print(PASS, "the gate's bars and settings are the sealed values (FIT_BAR_FACTOR 10.0, D4 open)")


def test_gate_and_scorer_share_no_code():
    def imports(path):
        tree = ast.parse(open(path).read())
        out = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                out |= {a.name for a in node.names}
            elif isinstance(node, ast.ImportFrom) and node.module:
                out.add(node.module)
        return out
    gate = imports(os.path.join(HERE, "import_gate.py"))
    assert not any(m == "builder" or m.startswith("tools") or m.startswith("score") for m in gate), gate
    tools = os.path.join(HERE, "tools", "mesh_eval")
    if os.path.isdir(tools):
        for name in os.listdir(tools):
            if name.startswith("score") and name.endswith(".py"):
                assert "import_gate" not in imports(os.path.join(tools, name)), name
    print(PASS, "import_gate imports neither builder nor the scorer, and the scorer does not import it")


def test_the_gate_is_deterministic_and_full_mode_keeps_the_verdict():
    from build123d import Box, Cylinder, Pos

    mesh = _tessellate(Box(40, 40, 10) - Cylinder(6, 20), 0.05, 0.3)
    for shape in (Box(40, 40, 10) - Cylinder(6, 20), Box(40, 40, 10) - Pos(0.3, 0, 0) * Cylinder(6, 20)):
        a = _gate(shape, mesh, fit_attempt=True)
        b = _gate(shape, mesh, fit_attempt=True)
        full = _gate(shape, mesh, fit_attempt=True, full=True)
        drop = lambda v: {k: x for k, x in v["metrics"].items() if "econds" not in k}  # noqa: E731
        assert (a["pass"], a["item"], a["code"]) == (b["pass"], b["item"], b["code"]) and drop(a) == drop(b)
        assert (a["pass"], a["item"], a["code"]) == (full["pass"], full["item"], full["code"]), (a["code"], full["code"])
    print(PASS, "two runs give identical verdicts and metrics, and full mode keeps the verdict")


def test_every_gate_loop_ticks():
    """Like test_heartbeat's AST guard: in every function of import_gate.py
    that walks a shape or a mesh, each outermost loop publishes liveness
    (c.t(), tick(), or a call that ticks), so the stall watchdog sees a live
    worker through a long gate."""
    src = open(os.path.join(HERE, "import_gate.py")).read()
    tree = ast.parse(src)
    guarded = {"__init__", "_build", "_g8", "_g3a", "_g3_census", "_g1", "_g2", "_g2_fast", "_collinear_faces",
               "_candidates", "_point_distances", "_bulk_inside", "areas", "_pmap",
               "_g5", "_scaffold", "_g6", "_residual_to_mesh", "_residual_chunk", "_near_mesh", "_winding_numbers",
               "mesh_from_triangles", "_box_pairs", "_exact_far"}
    markers = ("c.t()", "tick()", "self.t(", "_point_distances(", "_residual_k(", "_scaffold(",
               "_pmap(")   # _pmap ticks on the calling thread while its items run
    missing, seen = [], set()
    for fn in [n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name in guarded]:
        seen.add(fn.name)
        inner = set()
        for loop in [n for n in ast.walk(fn) if isinstance(n, (ast.For, ast.While))]:
            for sub in ast.walk(loop):
                if sub is not loop and isinstance(sub, (ast.For, ast.While)):
                    inner.add(id(sub))
        for loop in [n for n in ast.walk(fn) if isinstance(n, (ast.For, ast.While)) and id(n) not in inner]:
            body = ast.unparse(loop)
            # a loop over the three vertices of a triangle or a few bands is not long
            if body.startswith(("for vi in range(3)", "for vj in (1, 2)", "for i in range(3)", "for which in",
                                "for dirv in", "for k, n in cnt.items()", "for name in ORDER", "for a, b in zip(cut",
                                "for bi in bodies", "for arr, val in")):
                continue
            if not any(m in body for m in markers):
                missing.append(f"{fn.name}:{loop.lineno}")
    assert guarded <= seen, f"guarded functions not found: {guarded - seen}"
    assert not missing, f"loops with no tick: {missing}"
    print(PASS, f"every outermost loop in {len(guarded)} gate functions ticks")


def test_every_profile_pass_loop_ticks():
    """The same AST guard over builder.py's profile pass (recognition design
    S1, crit-reg 10): every outermost loop of `_fit_profiles` and its helpers
    that walks a shape publishes liveness, so the stall watchdog sees a live
    worker through the pass on a big refacet."""
    src = open(os.path.join(HERE, "builder.py")).read()
    tree = ast.parse(src)
    guarded = {"_fit_profiles", "_fit_profiles_solid", "_profile_jobs"}
    markers = ("progress_tick(", "_tick_every(", "_fit_profiles_solid(")
    missing, seen = [], set()
    for fn in [n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name in guarded]:
        seen.add(fn.name)
        inner = set()
        for loop in [n for n in ast.walk(fn) if isinstance(n, (ast.For, ast.While))]:
            for sub in ast.walk(loop):
                if sub is not loop and isinstance(sub, (ast.For, ast.While)):
                    inner.add(id(sub))
        for loop in [n for n in ast.walk(fn) if isinstance(n, (ast.For, ast.While)) and id(n) not in inner]:
            body = ast.unparse(loop)
            # loops over the jobs found (tens) or a compound's solids, not over the shape
            if body.startswith(("for k in live", "for i in range(len(lf))", "while it.More()")):
                continue
            if not any(m in body for m in markers):
                missing.append(f"{fn.name}:{loop.lineno}")
    assert guarded <= seen, f"guarded functions not found: {guarded - seen}"
    assert not missing, f"loops with no tick: {missing}"
    print(PASS, f"every outermost loop in the {len(guarded)} profile-pass functions ticks")


def test_the_gate_never_goes_quiet_for_a_second():
    """Behavioural: the widest gap between ticks inside check_result on a
    ~10k-triangle and a ~40k-triangle mesh is under 1 s, and the bigger one's
    gap is not more than 0.25 s wider (a gap that grows with size is a missing
    tick)."""
    import time
    from build123d import Compound, Mesher
    import import_gate

    gaps = []
    from build123d import Box, Cylinder, Pos
    shape = Box(80, 80, 10)
    for x in (-25, 0, 25):
        for y in (-25, 0, 25):
            shape = shape - Pos(x, y, 0) * Cylinder(8, 20)
    for lin, ang in ((0.008, 0.045), (0.0025, 0.025), (0.0015, 0.0115)):   # ~10k, ~18k (just under the old
        # 20k shape-analyzer cap, where the gap was 1.5 s) and ~40k triangles
        tris = _tessellate(shape, lin, ang)
        with tempfile.TemporaryDirectory() as d:
            path = _write_stl(os.path.join(d, "p.stl"), tris)
            mesh = import_gate.load_mesh(path, "stl")
            raw = Mesher().read(path)[0]
        # The best of three: a shared CI runner's load adds to any one run's
        # widest gap (0.674 s against a 0.661 s bar, once), and a missing
        # tick widens every run alike, so the minimum keeps what this tests.
        best = float("inf")
        for _ in range(3):
            stamps = [time.monotonic()]
            import_gate.check_result(Compound(builder._explode_solids(raw)), mesh,
                                     tick=lambda: stamps.append(time.monotonic()))
            stamps.append(time.monotonic())
            best = min(best, float(np.diff(stamps).max()))
        gaps.append((len(tris), best))
    (n0, g0), (nm, gm), (n1, g1) = gaps
    assert g0 < 1.0 and gm < 1.0 and g1 < 1.0, gaps
    assert gm <= g0 + 0.25 or gm < 0.5, gaps
    assert g1 <= g0 + 0.25 or g1 < 0.5, gaps
    print(PASS, f"widest tick gap {g0:.2f} s at {n0} triangles, {gm:.2f} s at {nm}, {g1:.2f} s at {n1}")


# ======================================================= 2. the user's path
def test_inside_out_box_imports_outward():
    """RED before M2a: an STL wound inside out imported as a VALID solid of
    volume -6000, silently, and every later stage read it through abs()."""
    imp = _import(_box_tris(0, 0, 0, 10, 20, 30, inward=True), "insideout")
    errs, bodies = _rebuild(imp, "insideout")
    assert not errs and len(bodies) == 1, (errs, len(bodies))
    vol = bodies[0]["shape"].volume
    assert abs(vol - 6000.0) < 1e-6, f"rebuilt volume {vol}"
    ic = imp.get("importCheck") or {}
    assert ic.get("flipped") == 1 and ic.get("rung") == "R2", ic
    _fixture("import-inside-out-box.json", imp, ["importCheck.flipped", "importCheck.rung", "importCheck.recognise",
                                                 "solid", "reference"])
    print(PASS, "an inside-out box imports with volume +6000 and importCheck.flipped 1")


def test_inverted_hollow_box_flips_both():
    tris = _box_tris(0, 0, 0, 30, 30, 30, inward=True) + _box_tris(10, 10, 10, 20, 20, 20)
    imp = _import(tris, "invhollow")
    errs, bodies = _rebuild(imp, "invhollow")
    assert not errs and len(bodies) == 1, (errs, len(bodies))
    assert abs(bodies[0]["shape"].volume - 26000.0) < 1e-6, bodies[0]["shape"].volume
    assert (imp.get("importCheck") or {}).get("flipped") == 2, imp.get("importCheck")
    print(PASS, "a fully inverted hollow box imports as one hollow body of +26000, both shells flipped")


def test_hollow_box_cavity_is_kept():
    tris = _box_tris(0, 0, 0, 30, 30, 30) + _box_tris(10, 10, 10, 20, 20, 20, inward=True)
    imp = _import(tris, "hollow")
    errs, bodies = _rebuild(imp, "hollow")
    assert not errs and len(bodies) == 1 and abs(bodies[0]["shape"].volume - 26000.0) < 1e-6
    assert (imp.get("importCheck") or {}).get("flipped") == 0, imp.get("importCheck")
    print(PASS, "a correct hollow box keeps its cavity and nothing is flipped")


def test_box_plus_stray_sheet():
    """RED before M2a: the sheet came back as an INVALID 'Solid' of meaningless
    volume beside the box. Now a valid box and a valid open Shell."""
    sheet = [np.array([[20, 0, 0], [30, 0, 0], [30, 10, 0]], float), np.array([[20, 0, 0], [30, 10, 0], [20, 10, 0]], float)]
    imp = _import(_box_tris(0, 0, 0, 10, 10, 10) + sheet, "boxsheet")
    assert "reference" not in imp and not imp.get("meshOnly"), imp.get("reference")
    errs, bodies = _rebuild(imp, "boxsheet")
    assert not errs and len(bodies) == 2, (errs, len(bodies))
    kinds = sorted(type(b["shape"]).__name__ for b in bodies)
    assert all(b["shape"].is_valid for b in bodies), "a body is invalid"
    solid = next(b["shape"] for b in bodies if b["shape"].solids())
    assert abs(solid.volume - 1000.0) < 1e-6, solid.volume
    assert "Shell" in kinds, kinds
    assert (imp.get("importCheck") or {}).get("flipped") == 0
    print(PASS, f"a box plus a stray sheet imports as {kinds}, both valid, nothing flipped")


def test_refacet_never_moves_off_mesh():
    """RED before M2a: `_refacet_clean(tol=0.12)` snapped a real 0.06 mm step
    flat, moving its vertices 0.06 mm off the mesh with no word. The step's
    own vertices and facets are checked with BRepExtrema on the rebuilt body."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.gp import gp_Pnt
    from build123d import Box, Pos
    import import_gate

    plate = Box(40, 40, 5) + Pos(10, 0, 2.5 + 0.03) * Box(20, 40, 0.06)
    tris = _tessellate(plate, 0.1, 0.5)
    imp = _import(tris, "step")
    ic = imp.get("importCheck") or {}
    errs, bodies = _rebuild(imp, "step")
    assert not errs and len(bodies) == 1
    body = bodies[0]["shape"]
    bv = import_gate.bv_of(_diag(body))
    worst = 0.0
    # to the body's SURFACE: a distance to the solid is 0 for a vertex the
    # snap left inside it
    skin = body.shells()[0].wrapped
    # vertices AND facet centroids: a box-like tessellation has vertices only
    # at corners, which every side face still holds after a snap
    probe = np.concatenate([np.unique(tris.reshape(-1, 3), axis=0), tris.mean(axis=1)])
    for p in probe:
        v = BRepBuilderAPI_MakeVertex(gp_Pnt(*map(float, p))).Vertex()
        worst = max(worst, BRepExtrema_DistShapeShape(v, skin).Value())
    assert worst <= bv, f"the mesh is {worst:.4f} mm off the import (b_v {bv:.4f})"
    assert ic.get("metrics", {}).get("dVertMax", 1) <= bv, ic.get("metrics")
    print(PASS, f"a 0.06 mm step survives the import: the mesh within {worst:.1e} mm (b_v {bv:.4f})")


def _noisy_box(a_rel, seed=3):
    """A 40 mm box tilted 7 degrees, split into a 6 x 6 grid per side, every
    vertex jittered along its face normal by up to a_rel x b_v."""
    import import_gate

    rng = np.random.default_rng(seed)
    n = 6
    T = []
    s = 40.0
    bv = import_gate.bv_of(math.sqrt(3) * s)
    for axis in range(3):
        for side in (0, 1):
            u, v = [i for i in range(3) if i != axis]
            grid = np.zeros((n + 1, n + 1, 3))
            for i in range(n + 1):
                for j in range(n + 1):
                    p = np.zeros(3)
                    p[axis] = side * s
                    p[u], p[v] = s * i / n, s * j / n
                    interior = 0 < i < n and 0 < j < n
                    if interior:
                        p[axis] += rng.uniform(-1, 1) * a_rel * bv
                    grid[i, j] = p
            for i in range(n):
                for j in range(n):
                    a, b, c, d = grid[i, j], grid[i + 1, j], grid[i + 1, j + 1], grid[i, j + 1]
                    t1, t2 = np.array([a, b, c]), np.array([a, c, d])
                    nrm = np.cross(b - a, c - a)
                    want = np.zeros(3)
                    want[axis] = 1 if side else -1
                    if nrm @ want < 0:
                        t1, t2 = t1[[0, 2, 1]], t2[[0, 2, 1]]
                    T += [t1, t2]
    T = np.array(T) - s / 2
    th = math.radians(7)
    Rz = np.array([[math.cos(th), -math.sin(th), 0], [math.sin(th), math.cos(th), 0], [0, 0, 1]])
    return T @ Rz.T


def test_noisy_plate_still_merges():
    """The anchored refacet at tol = b_v sits ON the bar for noise and declines
    above it (one face per triangle); the least-squares refacet merges noise at
    0.1 b_v into the six sides and the gate passes it."""
    imp = _import(_noisy_box(0.1), "noisy")
    ic = imp.get("importCheck") or {}
    assert ic.get("rung") == "R2", ic.get("rung")
    assert imp["faces"] <= 12, f"{imp['faces']} faces"
    print(PASS, f"a box with 0.1 b_v of noise imports at {imp['faces']} faces, rung {ic.get('rung')}:{ic.get('step')}")


def _bored_block():
    from build123d import Box, Cylinder
    return Box(40, 30, 12) - Cylinder(6, 30)


def test_off_mesh_fit_falls_to_plain():
    """RED before M2a: a fit 15 b_v off the mesh shipped as the import. Now the
    gate refuses it (checkOffMesh) and the flat faces ship (R2:plain), the
    reply says why, and the body still splits on X, Y and Z."""
    from build123d import Box, Cylinder
    import import_gate

    tris = _tessellate(_bored_block(), 0.02, 0.15)
    D = _diag(_bored_block())
    R = 6.0
    grown = R * (1 + 1.5 * import_gate.FIT_BAR_FACTOR * import_gate.bv_of(D) / R)
    saved = builder._fit_surfaces

    def fake_fit(shape, debug=False, report=None, revolutions=True, **_kw):
        return Box(40, 30, 12) - Cylinder(grown, 30)
    builder._fit_surfaces = fake_fit
    try:
        imp = _import(tris, "bored")
    finally:
        builder._fit_surfaces = saved
    ic = imp.get("importCheck") or {}
    att = ic.get("attempts") or []
    assert att and att[0]["step"] == "fit" and att[0]["code"] == "checkOffMesh", att
    assert ic.get("step") == "plain", ic.get("step")
    assert imp.get("fitSkipped") == "offMesh" and imp.get("fitOffMm", 0) > 0, (imp.get("fitSkipped"), imp.get("fitOffMm"))
    for normal, xdir in (([1, 0, 0], [0, 1, 0]), ([0, 1, 0], [0, 0, 1]), ([0, 0, 1], [1, 0, 0])):
        split = {"id": "f2", "type": "split", "keep": "both", "groupSides": True, "body": "body1",
                 "plane": {"origin": [0.3, 0.2, 0.1], "normal": normal, "xdir": xdir}, "offset": 0}
        errs, bodies = _rebuild(imp, "bored", [split])
        assert not errs and len(bodies) == 2, (normal, errs)
    _fixture("import-off-mesh-plain.json", imp, ["fitSkipped", "importCheck.step", "importCheck.rung",
                                                 "importCheck.attempts.0.code", "importCheck.attempts.0.step"])
    print(PASS, f"a fit {imp['fitOffMm']:.3f} mm off the mesh falls to R2:plain and the body splits on X, Y, Z")


def test_planar_refusal_tries_unified():
    """A refacet that moved the plate 2 b_v is refused; the next rung is the
    exact coplanar merge (R2:unified), not the raw triangles (R3)."""
    from build123d import Box, Pos
    import import_gate

    tris = _tessellate(Box(40, 30, 12), 0.5, 0.5)
    D = _diag(Box(40, 30, 12))
    off = 2 * import_gate.bv_of(D)
    saved = builder._fit_or_refacet

    def fake(shape, tol=0.12, report=None, revolutions=True, max_faces=None, fit=True, plane_fit="anchor", **_kw):
        return Pos(0, 0, off) * Box(40, 30, 12)
    builder._fit_or_refacet = fake
    try:
        imp = _import(tris, "plate")
    finally:
        builder._fit_or_refacet = saved
    ic = imp.get("importCheck") or {}
    assert ic.get("step") == "unified", (ic.get("step"), ic.get("attempts"))
    assert ic["attempts"][0]["code"] == "checkOffMesh", ic["attempts"]
    print(PASS, "a refacet 2 b_v off is refused and the exact merge ships (R2:unified)")


def _with_mesher(fake, fn):
    """Run fn with the import's mesh read (`builder._mesh_read`, Mesher().read's
    shapes) replaced by fake(None, path)."""
    saved = builder._mesh_read
    builder._mesh_read = lambda path, fmt=None: fake(None, path)
    try:
        return fn()
    finally:
        builder._mesh_read = saved


def test_invalid_everything_lands_as_reference():
    """Every rung BRepCheck-invalid: a reference scan that says so
    (failedCheck / checkInvalid), not an invalid 'editable' body."""
    from build123d import Box

    broken = _shell_solid(Box(10, 10, 10).faces(), reverse_first=True)
    assert not broken.is_valid
    imp = _with_mesher(lambda self, path: [broken], lambda: _import(_box_tris(-5, -5, -5, 5, 5, 5), "invalid"))
    assert imp.get("meshOnly"), imp.get("importCheck")
    ref = imp.get("reference") or {}
    assert ref.get("why") == "failedCheck" and ref.get("code") in ("checkInvalid", "checkInsideOut"), ref
    assert (imp.get("importCheck") or {}).get("rung") == "R4"
    print(PASS, f"an import whose every rung is broken lands as a reference scan ({ref.get('code')})")


def test_lost_part_lands_as_reference():
    """The Mesher drops a part (the hingebox): no rung can put it back, so the
    raw short cut goes straight to R4 (no plain/unified/R3 gates)."""
    from build123d import Box, Pos

    one = Pos(5, 5, 5) * Box(10, 10, 10)
    two = _box_tris(0, 0, 0, 10, 10, 10) + _box_tris(20, 0, 0, 30, 10, 10)
    imp = _with_mesher(lambda self, path: [one], lambda: _import(two, "lost"))
    ref = imp.get("reference") or {}
    assert imp.get("meshOnly") and ref.get("why") == "failedCheck" and ref.get("code") == "checkLostPart", ref
    steps = [a["step"] for a in (imp.get("importCheck") or {}).get("attempts", [])]
    assert "plain" not in steps and "unified" not in steps and "raw" not in steps, steps
    assert "rawTopology" in steps, steps
    print(PASS, f"a lost part lands as a reference scan via the raw short cut ({steps})")


def test_gate_exception_is_not_failed_to_build():
    """RED-shaped guard (P-M2): a gate that raises is a refused attempt
    (checkError), never the E3 failedToBuildSolid that hides a bug."""
    import import_gate

    saved = import_gate.check_result

    def boom(*a, **k):
        raise RuntimeError("injected gate bug")
    import_gate.check_result = boom
    try:
        imp = _import(_box_tris(0, 0, 0, 10, 10, 10), "boom")
    finally:
        import_gate.check_result = saved
    ref = imp.get("reference") or {}
    assert ref.get("why") == "failedCheck" and ref.get("code") == "checkError", ref
    print(PASS, "a gate that raises lands as failedCheck / checkError, not failedToBuildSolid")


def test_glb_refused_check_degrades():
    import mesh_writers
    import import_gate

    saved = import_gate.check_result
    import_gate.check_result = lambda *a, **k: import_gate.error_verdict("faceted")
    try:
        with tempfile.TemporaryDirectory() as d:
            T = np.array(_box_tris(0, 0, 0, 10, 10, 10))
            path = os.path.join(d, "box.glb")
            mesh_writers.write_glb([{"name": "box", "positions": T.reshape(-1).tolist(),
                                     "indices": list(range(len(T) * 3)), "color": None}], path)
            imp = import_geometry(path, "glb")
    finally:
        import_gate.check_result = saved
    assert imp.get("meshOnly") and (imp.get("reference") or {}).get("why") == "failedCheck", imp.get("reference")
    print(PASS, "a glTF whose every rung is refused degrades to a reference scan, not an exception")


def test_explode_unify_is_validated():
    """validate=True keeps a group un-merged when the merge would leave it
    invalid; the default path still calls the bare merge (unchanged cost)."""
    from build123d import Mesher

    calls = {"bare": 0, "valid": 0}
    saved_b, saved_v = builder._maybe_unify, builder._unify_if_valid

    def bare(s):
        calls["bare"] += 1
        return saved_b(s)

    def valid(s):
        calls["valid"] += 1
        return saved_v(s)
    with tempfile.TemporaryDirectory() as d:
        raw = Mesher().read(_write_stl(os.path.join(d, "two.stl"),
                                       _box_tris(0, 0, 0, 10, 10, 10) + _box_tris(20, 0, 0, 30, 10, 10)))[0]
    builder._maybe_unify, builder._unify_if_valid = bare, valid
    try:
        a = builder._explode_solids(raw)
        after_default = dict(calls)
        b = builder._explode_solids(raw, validate=True)
        after_valid = dict(calls)
        c = builder._explode_solids(raw, validate=True, unify=False)
    finally:
        builder._maybe_unify, builder._unify_if_valid = saved_b, saved_v
    assert after_default == {"bare": 2, "valid": 0}, after_default
    assert after_valid["valid"] == 2, after_valid
    assert calls == after_valid, f"unify=False still merged: {calls} vs {after_valid}"
    assert [len(x.faces()) for x in a] == [len(x.faces()) for x in b] == [6, 6], ([len(x.faces()) for x in a], [len(x.faces()) for x in b])
    assert [len(x.faces()) for x in c] == [12, 12], [len(x.faces()) for x in c]
    print(PASS, "explode merges with the validated unify only when asked, and not at all with unify=False")


def test_simplify_mesh_keeps_input_on_invalid():
    from build123d import Box

    box = Box(10, 10, 10)
    broken = _shell_solid(box.faces(), reverse_first=True)
    assert not broken.is_valid
    assert builder._simplify_mesh(broken, 5.0) is broken
    good = builder._simplify_mesh(box, 5.0)
    assert good.is_valid and len(good.faces()) == 6
    print(PASS, "Simplify Mesh returns an invalid input as it is")


def test_clean_up_is_unchanged():
    """Clean Up's call (`_fit_or_refacet(shape, tol=0.12)`) is today's
    algorithm byte for byte: a 0.05 mm staircase still snaps flat to the pinned
    face count and volume measured on the code before M2a."""
    from build123d import Box, Pos

    stair = Box(40, 40, 5) + Pos(10, 0, 2.5 + 0.025) * Box(20, 40, 0.05)
    tris = _tessellate(stair, 0.1, 0.5)
    from build123d import Mesher
    with tempfile.TemporaryDirectory() as d:
        raw = Mesher().read(_write_stl(os.path.join(d, "s.stl"), tris))[0]
    un = builder._unify_if_valid(raw)
    out = builder._fit_or_refacet(un, tol=0.12)
    pin = (6, 8079.9999237060565)   # measured on the pre-M2a builder (m2a-impl.md)
    assert len(out.faces()) == pin[0] and abs(out.volume - pin[1]) < 1e-6, (len(out.faces()), out.volume)
    print(PASS, f"Clean Up's refacet still snaps the staircase flat: {len(out.faces())} faces, {out.volume:.3f}")


def test_the_crash_retry_imports_without_unify():
    """`recognise=False` (the server's safe retry after a crash past the read):
    R3 only, no merge, the light gate, and `noUnify` on the payload, which the
    rebuild honours: 12 faces per box with it, 6 without, on the SAME payload.
    Two boxes, because the rebuild's explode merges only a multi-shell solid
    (one box kept 12 faces either way, so the first version could not fail)."""
    imp = _import(_box_tris(0, 0, 0, 10, 10, 10) + _box_tris(20, 0, 0, 30, 10, 10), "safe", recognise=False)
    ic = imp.get("importCheck") or {}
    assert imp.get("noUnify") is True and ic.get("rung") == "R3" and ic.get("recognise") is False, (imp.get("noUnify"), ic)
    errs, bodies = _rebuild(imp, "safe")
    faces = sorted(len(b["shape"].faces()) for b in bodies)
    assert not errs and faces == [12, 12], faces
    merged = dict(imp)
    merged.pop("noUnify")
    errs, bodies = _rebuild(merged, "safe")
    faces = sorted(len(b["shape"].faces()) for b in bodies)
    assert not errs and faces == [6, 6], faces
    print(PASS, "the safe retry ships the raw sew with noUnify; the rebuild keeps 12 faces a box with it, 6 without")


def test_thomas_case_file_if_present():
    """Env-gated (SINDRI_SPLIT_CASE_FILE, local only, never committed)."""
    path = os.environ.get("SINDRI_SPLIT_CASE_FILE")
    if not path or not os.path.exists(path):
        print(PASS, "(case-file leg skipped: SINDRI_SPLIT_CASE_FILE not set)")
        return
    imp = import_geometry(path, "stl")
    ic = imp.get("importCheck") or {}
    assert ic.get("rung") == "R2", ic.get("rung")
    last = (ic.get("attempts") or [{}])[-1]
    assert last.get("pass") and (last.get("seconds") or 0) <= 15, last
    assert (ic.get("gateSecondsTotal") or 0) <= 30, ic.get("gateSecondsTotal")
    print(PASS, f"the case file: {imp['faces']} faces, {ic.get('rung')}:{ic.get('step')}, gate {ic.get('gateSecondsTotal')} s")


# ============================================== 3. fix round (M2a review + m2-1)
def test_an_outward_part_inside_another_stays_a_part():
    """RED before the fix round: depth parity over every enclosing shell made
    an outward box inside another outward box a CAVITY (the user lost it: one
    body of 7875). STL (one solid of two shells) and 3MF (one solid per object,
    Mesher patched the way a 3MF arrives) both keep two bodies, nothing flipped,
    and the gate's mesh side agrees."""
    from build123d import Box, Pos
    import import_gate

    tris = _box_tris(0, 0, 0, 20, 20, 20) + _box_tris(5, 5, 5, 10, 10, 10)
    assert _mesh(tris).flipped_components == 0
    imp = _import(tris, "nested")
    ic = imp.get("importCheck") or {}
    assert ic.get("flipped") == 0 and ic.get("rung") == "R2" and not imp.get("meshOnly"), ic
    errs, bodies = _rebuild(imp, "nested")
    vols = sorted(round(b["shape"].volume, 6) for b in bodies)
    assert not errs and vols == [125.0, 8000.0], (errs, vols)
    objs = [Pos(10, 10, 10) * Box(20, 20, 20), Pos(7.5, 7.5, 7.5) * Box(5, 5, 5)]
    imp3 = _with_mesher(lambda self, path: list(objs), lambda: _import(tris, "nested3mf"))
    ic3 = imp3.get("importCheck") or {}
    assert not imp3.get("meshOnly") and ic3.get("rung") == "R2" and ic3.get("flipped") == 0, (imp3.get("reference"), ic3)
    print(PASS, "an outward part inside another stays its own body (STL 8000 + 125, 3MF R2, nothing flipped)")


def test_a_stray_point_of_a_collapsed_triangle_is_not_measured():
    """RED before the fix round: a degenerate triangle (a, a, c) is dropped,
    but its stray point c stayed in the welded vertices and G4 measured it, so
    a clean box landed as a reference scan "8.7 mm off"."""
    tris = [np.array(t, float) for t in _box_tris(0, 0, 0, 40, 40, 40)]
    tris.append(np.array([[40, 40, 40], [40, 40, 40], [45, 45, 45]], float))
    m = _mesh(tris)
    assert len(m.V) == 8 and m.collapsed == 1, (len(m.V), m.collapsed)
    imp = _import(tris, "orphan")
    assert not imp.get("meshOnly") and imp.get("solid") and imp.get("faces") == 6, (imp.get("reference"), imp.get("faces"))
    print(PASS, "a collapsed triangle's stray point is pruned: the box imports as 6 faces")


def test_a_small_triangle_in_a_big_file_keeps_its_normal():
    """RED before the fix round: the needle test compared twice the area with
    eps x D (an area that grows with D squared), so every facet of a 0.5 mm
    cube on a 300 mm part was a 'needle' with a zero normal."""
    m = _mesh(_box_tris(0, 0, 0, 300, 300, 300) + _box_tris(10, 10, 300, 10.5, 10.5, 300.5))
    zero = int((np.linalg.norm(m.normals, axis=1) == 0).sum())
    assert m.needles == 0 and zero == 0, (m.needles, zero)
    sliver = np.array([[[0, 0, 0], [100, 0, 0], [50, 1e-9, 0]]], float)
    assert _mesh(np.concatenate([np.array(_box_tris(0, 0, 0, 100, 100, 100)), sliver])).needles == 1
    print(PASS, "a well-shaped 0.5 mm triangle beside a 300 mm part keeps its normal; a 1e-9 high one is a needle")


def test_a_zero_volume_speck_is_dropped():
    """RED before the fix round (thingi-437350: 6 specks, the whole file went
    to the reference scan, checkEmptySolid). A closed shell with |V| <= b_v x
    area that is tiny next to the file is dropped on both sides; a big
    zero-volume shell (touching parts) still refuses (the touching drill)."""
    tris = _box_tris(0, 0, 0, 40, 40, 40) + _box_tris(50, 50, 50, 50.1, 50.1, 50.0002)
    m = _mesh(tris)
    assert m.specks == 1 and m.closed_components == 1, (m.specks, m.closed_components)
    imp = _import(tris, "speck")
    ic = imp.get("importCheck") or {}
    assert not imp.get("meshOnly") and ic.get("rung") == "R2" and ic.get("specks") == 1, (imp.get("reference"), ic)
    errs, bodies = _rebuild(imp, "speck")
    assert not errs and len(bodies) == 1 and abs(bodies[0]["shape"].volume - 64000.0) < 1e-6
    print(PASS, "a zero-volume speck beside a box is dropped: one editable body, importCheck.specks 1")


def test_g4_decides_after_the_exact_pass():
    """RED before the fix round (thingi-84914: dVertMax 7.1e-15 and still
    refused): `over` was computed before `_exact_far` filled in the vertices
    no face claimed. Here the in-face test is forced to say OUT everywhere, so
    every face-interior vertex reaches the exact pass, which finds it ON.
    Both in-face seams are forced: `_inside_once` (curved and big faces) and
    `_bulk_inside` (G4's one-pass test for planar faces of <= 16 segments)."""
    from build123d import Box, Pos
    import import_gate

    tris = _grid_box_tris(0, 0, 0, 10, 10, 10, n=4)
    saved_inside, saved_g4 = import_gate._Result._inside_once, import_gate._ITEMS["G4"]
    saved_bulk = import_gate._bulk_inside

    def every_bulk_foot_out(res, items, tick=None):
        for it in items:
            it[2] = np.full(len(it[1]), np.inf)

    def g4_with_every_foot_out(c):
        import_gate._Result._inside_once = lambda self, f, uv: np.zeros(len(uv), bool)
        import_gate._bulk_inside = every_bulk_foot_out
        try:
            return saved_g4(c)
        finally:
            import_gate._Result._inside_once = saved_inside
            import_gate._bulk_inside = saved_bulk
    import_gate._ITEMS["G4"] = g4_with_every_foot_out
    try:
        v = _gate(Pos(5, 5, 5) * Box(10, 10, 10), tris)
    finally:
        import_gate._ITEMS["G4"] = saved_g4
    _passed(v, "exact pass")
    assert v["metrics"]["vertExact"] > 0 and v["metrics"]["dVertMax"] < 1e-9, v["metrics"]
    print(PASS, f"G4 measures the {v['metrics']['vertExact']} unclaimed vertices exactly, then decides")


def test_a_point_on_the_seam_at_the_top_of_the_range_is_in_the_face():
    """RED before the fix round (thingi-233970: 12 vertices on the seam plane
    of a revolved face read 4.24 mm or unclaimed, truth 0.003 mm): u just
    under u_max wrapped to just under u_min, outside both seam edges."""
    from build123d import Cylinder
    import import_gate

    cyl = Cylinder(10, 10)
    res = import_gate._Result([cyl], [import_gate.bv_of(_diag(cyl))], 1.0, None)
    f = next(f for f in res.faces if f.kind == import_gate._CYL)
    top = f.umin + 2 * math.pi
    uv = np.array([[top - 1e-14, 0.0], [f.umin, 0.0], [f.umin + 1.0, 0.0]])
    vmid = 0.5 * (f.uv_segs[:, :, 1].min() + f.uv_segs[:, :, 1].max())
    uv[:, 1] = vmid
    got = res.inside(f, uv).tolist()
    assert got == [True, True, True], got
    print(PASS, "a point on a periodic face's seam at u_max - 1e-14 is IN the face")


def test_uv_junctions_meet_bit_for_bit():
    """The half-open crossing rule is exact only on identical junctions: two
    edges meeting 1 ulp apart at a corner level count 0 or 2 crossings (the
    scorer's 76192 fault, and G4's on 84914). `_snap_ends` closes the gap."""
    import import_gate

    a = np.array([[0.0, 0.0], [10.0, 0.0]])
    b = np.array([[10.0, 0.0], [10.0, 4.0 + 8.9e-16]])
    c = np.array([[10.0, 4.0], [10.0, 10.0], [0.0, 10.0], [0.0, 0.0]])
    out = import_gate._snap_ends([a, b, c])
    assert out[1][-1].tolist() == out[2][0].tolist(), (out[1][-1], out[2][0])
    print(PASS, "edge polylines that meet within 1e-9 meet exactly after the snap")


def test_a_fit_refused_by_g6_quotes_g6s_deviation():
    """RED before the fix round: after a G5/G6 refusal, `fitOffMm` was the
    vertex distance G4 had just ACCEPTED, so the toast understated the
    deviation that refused the fit."""
    import import_gate

    tris = _tessellate(_bored_block(), 0.02, 0.15)
    saved = import_gate.check_result
    seen = []

    def fake(shape, mesh, profile="faceted", **kw):
        v = saved(shape, mesh, profile, **kw)
        if kw.get("fit_attempt") and not seen:
            seen.append(1)
            v = dict(v, **{"pass": False, "item": "G6", "code": "checkSurfaceOff"})
            v["metrics"] = dict(v["metrics"], dVertMax=0.0004, r2mDevMax=0.0377)
        return v
    import_gate.check_result = fake
    try:
        imp = _import(tris, "boredg6")
    finally:
        import_gate.check_result = saved
    assert seen, "no fit attempt was gated"
    assert imp.get("fitSkipped") == "offMesh" and imp.get("fitOffMm") == 0.0377, (imp.get("fitSkipped"), imp.get("fitOffMm"))
    print(PASS, "a fit refused by G6 says it was up to 0.0377 mm off (G6's number, not G4's 0.0004)")


def test_a_refused_refacet_offers_the_fit_it_beat():
    """RED before the fix round (thingi-40585: 51 exact cylinders lost): the
    chooser picked a refacet with fewer faces over a fit, the gate refused the
    refacet, and the fit was never gated. Now the chooser hands the losing fit
    back (`alt`) and the ladder gates it (R2:fitAlt)."""
    from build123d import Pos
    import import_gate

    # the chooser: a fit that does not halve the part, beaten on count by the refacet
    saved_fs, saved_rc = builder._fit_surfaces, builder._refacet_clean

    class _N:
        def __init__(self, n):
            self.n = n

        def faces(self):
            return [0] * self.n
    fit20, ref10 = _N(20), _N(10)
    builder._fit_surfaces = lambda p, report=None, revolutions=True: fit20
    builder._refacet_clean = lambda p, tol=0.12, debug=False, plane_fit="anchor": ref10
    try:
        alt = {}
        got = builder._fit_or_refacet_one(_N(30), 0.001, {}, alt=alt)
    finally:
        builder._fit_surfaces, builder._refacet_clean = saved_fs, saved_rc
    assert got is ref10 and alt.get("fit") is fit20, (got, alt)

    # the ladder: the refacet is refused (2 b_v off), the fit it beat ships
    tris = _tessellate(_bored_block(), 0.02, 0.15)
    off = 2 * import_gate.bv_of(_diag(_bored_block()))
    saved = builder._fit_or_refacet

    def fake(shape, tol=0.12, report=None, revolutions=True, max_faces=None, fit=True, plane_fit="anchor", alts=None,
             **_kw):
        if alts is not None:
            alts["fit"] = _bored_block()
        return Pos(0, 0, off) * shape        # flat faces only, 2 b_v off: refused at the plain bar
    builder._fit_or_refacet = fake
    try:
        imp = _import(tris, "alt")
    finally:
        builder._fit_or_refacet = saved
    ic = imp.get("importCheck") or {}
    steps = [(a["step"], a["pass"]) for a in ic.get("attempts", [])]
    assert steps == [("fit", False), ("fitAlt", True)], steps
    print(PASS, f"the chooser hands back the fit it beat, and a refused refacet falls to it: {steps}")


def test_the_crash_retry_says_unmerged_over_the_face_limit():
    """RED before the fix round: the safe retry (recognition off) over 2,000
    faces said why 'tooManyFaces' ("I recognised the curved surfaces I could
    here") next to the toast saying recognition did not run."""
    from build123d import Box, Cylinder

    tris = _tessellate(Box(60, 60, 10) - Cylinder(20, 20), 0.005, 0.02)
    assert len(tris) > builder.MAX_IMPORT_FACES, len(tris)
    imp = _import(tris, "safebig", recognise=False)
    ref = imp.get("reference") or {}
    assert ref.get("why") == "unmerged", ref
    print(PASS, f"the safe retry over the face limit says unmerged ({ref.get('faces')} faces)")


def test_a_plate_of_many_parts_orients_quickly():
    """BLOCKER before the fix round: `_orient_shells` ran the bounding box and
    the classifier on every PAIR of shells with no tick (1,000 cubes: 48 s in
    it alone, a 78.6 s silent gap, import 94 s against HEAD's 6.9 s); the
    gate's mesh side had the same all-pairs loop. Now boxes once, nesting
    pairs in numpy, classifier only on nesting pairs, a tick per step."""
    import time

    tris = []
    for i in range(1000):
        x, y = 3.0 * (i % 40), 3.0 * (i // 40)
        tris += _box_tris(x, y, 0, x + 1, y + 1, 1)
    stamps = []
    saved = getattr(builder, "on_feature_tick", None)
    builder.on_feature_tick = lambda _i: stamps.append(time.monotonic())
    try:
        t0 = time.monotonic()
        stamps.append(t0)
        imp = _import(tris, "plate")
        t1 = time.monotonic()
        stamps.append(t1)
    finally:
        builder.on_feature_tick = saved
    gap = float(np.diff(sorted(stamps)).max())
    assert not imp.get("meshOnly"), imp.get("reference")
    assert t1 - t0 < 45.0, f"1,000-part import took {t1 - t0:.1f} s"
    assert gap < 10.0, f"widest tick gap {gap:.1f} s"
    t = time.monotonic()
    m = _mesh(tris)
    assert m.closed_components == 1000 and m.flipped_components == 0 and time.monotonic() - t < 5.0
    print(PASS, f"1,000 separate cubes import in {t1 - t0:.1f} s, widest tick gap {gap:.2f} s")


def test_the_rebuild_explodes_with_the_validated_merge():
    """The import rebuild explodes with validate=True (`_unify_if_valid`), so
    a merge that would leave a body invalid is not taken on any rebuild (and
    the gated bodies are the rebuilt ones). Pinned by making the bare merge
    return an invalid body: the validated path refuses it."""
    from build123d import Box

    imp = _import(_box_tris(0, 0, 0, 10, 10, 10) + _box_tris(20, 0, 0, 30, 10, 10), "twoboxes")
    broken = _shell_solid(Box(10, 10, 10).faces(), reverse_first=True)
    saved = builder._maybe_unify
    builder._maybe_unify = lambda shape, *a, **k: broken
    try:
        errs, bodies = _rebuild(imp, "twoboxes")
    finally:
        builder._maybe_unify = saved
    assert not errs and len(bodies) == 2, (errs, len(bodies))
    assert all(b["shape"].is_valid for b in bodies), "the rebuild took an invalid merge"
    print(PASS, "the import rebuild keeps a body un-merged when its merge would be invalid")


TESTS = [
    test_bars_are_sealed, test_gate_and_scorer_share_no_code, test_weld_counts,
    test_the_in_face_test_survives_a_ray_through_a_corner, test_sagitta_closed_forms_match_a_dense_reference,
    test_off_mesh_cylinders_are_refused, test_a_moved_plane_and_a_shifted_floor_are_refused,
    test_a_wrong_side_scallop_is_refused, test_topology_drills_are_refused, test_touching_boxes_are_refused_as_empty,
    test_a_point_loop_is_refused, test_g10_is_only_a_veto, test_g10_reports_a_tessellation_volume_on_request,
    test_an_inconsistent_shell_above_the_face_cap_is_refused,
    test_exact_results_pass_against_their_own_tessellations, test_the_mesher_result_of_each_mesh_passes,
    test_a_pole_duplicate_sphere_reads_closed_and_runs_g9, test_the_gate_is_cheap_on_a_sphere_at_any_radius,
    test_the_gate_leaves_no_triangulation, test_the_gate_is_deterministic_and_full_mode_keeps_the_verdict,
    test_every_gate_loop_ticks, test_every_profile_pass_loop_ticks, test_the_gate_never_goes_quiet_for_a_second,
    test_inside_out_box_imports_outward, test_inverted_hollow_box_flips_both, test_hollow_box_cavity_is_kept,
    test_box_plus_stray_sheet, test_refacet_never_moves_off_mesh, test_noisy_plate_still_merges,
    test_off_mesh_fit_falls_to_plain, test_planar_refusal_tries_unified, test_invalid_everything_lands_as_reference,
    test_lost_part_lands_as_reference, test_gate_exception_is_not_failed_to_build, test_glb_refused_check_degrades,
    test_explode_unify_is_validated, test_simplify_mesh_keeps_input_on_invalid, test_clean_up_is_unchanged,
    test_the_crash_retry_imports_without_unify,
    test_an_outward_part_inside_another_stays_a_part, test_a_stray_point_of_a_collapsed_triangle_is_not_measured,
    test_a_small_triangle_in_a_big_file_keeps_its_normal, test_a_zero_volume_speck_is_dropped,
    test_g4_decides_after_the_exact_pass, test_a_point_on_the_seam_at_the_top_of_the_range_is_in_the_face,
    test_uv_junctions_meet_bit_for_bit, test_a_fit_refused_by_g6_quotes_g6s_deviation,
    test_a_refused_refacet_offers_the_fit_it_beat, test_the_crash_retry_says_unmerged_over_the_face_limit,
    test_a_plate_of_many_parts_orients_quickly, test_the_rebuild_explodes_with_the_validated_merge,
    test_thomas_case_file_if_present,
]


if __name__ == "__main__":
    print("import gate and ladder (M2a)")
    only = sys.argv[1:]
    for t in TESTS:
        if only and t.__name__ not in only:
            continue
        t()
    print("all import gate tests passed")
