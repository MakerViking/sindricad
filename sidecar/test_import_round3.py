"""Recognition round 3, track S (design .fable/recog3/design.md, S1, S2-1a, S3-A1).

S1-1: the whole-shape BRepCheck calls on the import path run across OCCT's
thread pool (`_parallel_analyzer`), the per-face ones stay serial, and not
one byte of the result changes. S2-1a: big design planes that share a world
axis take it exactly; SHIPPED OFF (DIRSNAP_ON, it costs the case's lip
fillet), so its tests switch it on. S3-A1: leftover arcs between straight
walls become cylinders; text, torus rows, polygons and short walls do not.

Every fixture is built here with build123d into a temp dir. The phone case
leg reads SINDRI_SPLIT_CASE_FILE and skips without it.

Run:  uv run python test_import_round3.py [name-substring ...]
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
_MISSING = object()
CASE = os.environ.get("SINDRI_SPLIT_CASE_FILE")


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


def _stl(src, d, name, deg, tol=1.0):
    from build123d import export_stl

    p = os.path.join(d, name)
    export_stl(src, p, tolerance=tol, angular_tolerance=math.radians(deg))
    return p


def _import_feature(payload):
    return {"id": "im", "type": "import", "format": "stl", "name": "m", "geom": payload["geom"]}


def _import(path):
    """(payload, body shape) of `path` through the product import."""
    payload = import_geometry(path, "stl")
    _p, errors, bodies = rebuild({"parameters": {}, "features": [_import_feature(payload)]})
    assert not errors, errors
    return payload, bodies[0]["shape"]


def _brep_bytes(shape, d, name):
    from OCP.BRepTools import BRepTools

    p = os.path.join(d, name)
    BRepTools.Write_s(shape.wrapped, p)
    with open(p, "rb") as fh:
        return fh.read()


def _census(shape):
    from collections import Counter

    return dict(Counter(f.geom_type.name for f in shape.faces()))


def _cut_corner_src():
    """test_import_cones' cut-corner plate: a rounded, chamfered plate with a
    planar notch through one corner (planes, cylinders, cones, a refacet)."""
    from build123d import Axis, Box, Polygon, chamfer, extrude, fillet

    p = fillet(Box(60.0, 40.0, 3.0).edges().filter_by(Axis.Z), 9.6)
    p = chamfer(p.edges().group_by(Axis.Z)[-1], 0.6)
    cx, cy = 30.0 - 9.6, 20.0 - 9.6

    def at(r, deg):
        return (cx + r * math.cos(math.radians(deg)), cy + r * math.sin(math.radians(deg)))

    notch = extrude(Polygon(at(8, 76), at(20, 76), at(20, -20), at(8, -20), align=None), amount=20, both=True)
    return p - notch


# ------------------------------------------------------------------------- S1

# The six track S functions whose whole-shape checks S1-1 makes parallel.
_S1_SITES = ("_unify_if_valid", "_close_sewn_components", "_refacet_clean", "_drop_point_loops",
             "_fit_profiles_solid", "_fit_one_body")


class _AnalyzerSpy:
    """Replace OCP.BRepCheck.BRepCheck_Analyzer with a subclass that records
    (calling builder function, shape type, parallel flag) for every analyzer
    built. Every import-path site imports the class inside the function, so
    the patch reaches them all."""

    def __enter__(self):
        import OCP.BRepCheck as m
        from OCP.TopAbs import TopAbs_FACE

        self.mod, self.orig, self.calls = m, m.BRepCheck_Analyzer, []
        orig, calls = self.orig, self.calls

        class Spy(orig):
            def __init__(s, *a, **k):
                par = bool(a[2]) if len(a) >= 3 else bool(k.get("theIsParallel", False))
                f = sys._getframe(1)
                while f is not None and f.f_code.co_name == "_parallel_analyzer":
                    f = f.f_back
                fn = f.f_code.co_name if f is not None else "?"
                calls.append((fn, a[0].ShapeType() == TopAbs_FACE, par))
                super().__init__(*a, **k)

        m.BRepCheck_Analyzer = Spy
        return self

    def __exit__(self, *exc):
        self.mod.BRepCheck_Analyzer = self.orig


def test_import_whole_shape_checks_run_in_parallel():
    """S1-1. Every analyzer the six import-path functions build on a solid,
    shell or compound runs parallel; every one built on a single face does
    not (parallel gains nothing on one face, measured). RED before S1-1:
    no parallel whole-shape check on the import path."""
    d = tempfile.mkdtemp()
    p = _stl(_cut_corner_src(), d, "cut.stl", 8.2)
    with _AnalyzerSpy() as spy:
        _import(p)
    mine = [c for c in spy.calls if c[0] in _S1_SITES]
    whole = [c for c in mine if not c[1]]
    faces = [c for c in mine if c[1]]
    serial_whole = sorted({c[0] for c in whole if not c[2]})
    parallel_face = sorted({c[0] for c in faces if c[2]})
    assert whole, "the fixture reaches no whole-shape check: it tests nothing"
    assert not serial_whole, f"whole-shape checks still serial in {serial_whole}"
    assert not parallel_face, f"per-face checks made parallel in {parallel_face}"
    print(f"{PASS} the import's whole-shape checks run in parallel: {len(whole)} whole-shape "
          f"(all parallel), {len(faces)} per-face (all serial), sites {sorted({c[0] for c in whole})}")


def _serial(shape):
    from OCP.BRepCheck import BRepCheck_Analyzer

    return BRepCheck_Analyzer(shape)


def _untimed(rec):
    """`rec` without its clock readings (every key naming seconds)."""
    if isinstance(rec, dict):
        return {k: _untimed(v) for k, v in rec.items() if "econds" not in k}
    if isinstance(rec, list):
        return [_untimed(v) for v in rec]
    return rec


def _import_record(path, d, name):
    payload, body = _import(path)
    return _brep_bytes(body, d, name), _untimed(payload.get("importCheck")), len(body.faces())


def test_parallel_checks_change_no_bit():
    """S1-1. The same import with the analyzer made serial again gives the
    same BREP bytes and the same importCheck record. Case leg with
    SINDRI_SPLIT_CASE_FILE."""
    d = tempfile.mkdtemp()
    paths = [("cut", _stl(_cut_corner_src(), d, "cut.stl", 8.2))]
    if CASE and os.path.exists(CASE):
        paths.append(("case", CASE))
    else:
        print("  (case leg skipped: SINDRI_SPLIT_CASE_FILE not set)")
    for name, p in paths:
        a = _import_record(p, d, f"{name}-par.brep")
        with _Patched(_parallel_analyzer=_serial):
            b = _import_record(p, d, f"{name}-ser.brep")
        assert a[0] == b[0], f"{name}: parallel and serial checks give different BREPs"
        assert a[1] == b[1], (name, a[1], b[1])
        print(f"  {name}: {a[2]} faces, {len(a[0])} identical bytes, same importCheck")
    print(f"{PASS} parallel checks change no bit")


S1_TESTS = [test_import_whole_shape_checks_run_in_parallel, test_parallel_checks_change_no_bit]


# ----------------------------------------------------------------------- S2-1a

def _box_stl(path, lo, hi, nsub, bumps=None, draft_deg=0.0):
    """A box mesh whose six faces are grids sharing their boundary vertices.
    `bumps` {(i, k): dy}: interior vertices of the y = lo face moved by dy
    (debris the lsq refacet absorbs within b_v/2, so its running fit tilts
    the floor's normal). `draft_deg`: the x = hi wall leans that far about Y
    (every vertex on it moves along x by tan(draft) x (z - lo z))."""
    import struct

    import numpy as np

    lo, hi = np.array(lo, float), np.array(hi, float)
    bumps = bumps or {}
    ax = [np.linspace(lo[a], hi[a], nsub[a] + 1) for a in range(3)]
    tris = []
    for a in range(3):
        b, c = [x for x in range(3) if x != a]
        for side in (0, 1):
            G = np.zeros((len(ax[b]), len(ax[c]), 3))
            for i, vb in enumerate(ax[b]):
                for k, vc in enumerate(ax[c]):
                    p = np.zeros(3)
                    p[a], p[b], p[c] = (lo, hi)[side][a], vb, vc
                    if a == 1 and side == 0 and (i, k) in bumps:
                        p[1] += bumps[(i, k)]
                    if draft_deg and p[0] == hi[0]:
                        p[0] += math.tan(math.radians(draft_deg)) * (p[2] - lo[2])
                    G[i, k] = p
            out_n = np.zeros(3)
            out_n[a] = 1.0 if side else -1.0
            for i in range(len(ax[b]) - 1):
                for k in range(len(ax[c]) - 1):
                    q = [G[i, k], G[i + 1, k], G[i + 1, k + 1], G[i, k + 1]]
                    for t in ((q[0], q[1], q[2]), (q[0], q[2], q[3])):
                        if np.cross(t[1] - t[0], t[2] - t[0]) @ out_n < 0:
                            t = (t[0], t[2], t[1])
                        tris.append(t)
    with open(path, "wb") as fh:
        fh.write(b"\0" * 80 + struct.pack("<I", len(tris)))
        for t in tris:
            n = np.cross(t[1] - t[0], t[2] - t[0])
            n = n / np.linalg.norm(n)
            fh.write(struct.pack("<12fH", *n, *t[0], *t[1], *t[2], 0))
    return path


# A 70 x 9 x 150 box placed like the phone case (floor at y = -1.5, normal -Y),
# its floor carrying two debris vertices: 4e-5 mm at the middle, 2e-6 mm near
# a corner. Measured without the snap: the floor reads (1.05e-7, -1, 6.0e-8).
_FLOOR_BUMPS = {(7, 15): 4e-5, (2, 3): 2e-6}


def _floor_fixture(d, name="floor.stl", draft_deg=0.0):
    return _box_stl(os.path.join(d, name), (-35.0, -1.5, 0.0), (35.0, 7.5, 150.0), (14, 3, 30),
                    _FLOOR_BUMPS, draft_deg)


def _plane_normal(face):
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.TopAbs import TopAbs_REVERSED

    d = BRepAdaptor_Surface(face.wrapped).Plane().Axis().Direction()
    s = -1.0 if face.wrapped.Orientation() == TopAbs_REVERSED else 1.0
    return (s * d.X(), s * d.Y(), s * d.Z())


def _floor(shape, axis=(0.0, -1.0, 0.0)):
    """The biggest planar face whose outward normal is within 1e-3 of `axis`."""
    from build123d import GeomType

    best = None
    for f in shape.faces():
        if f.geom_type != GeomType.PLANE:
            continue
        n = _plane_normal(f)
        if sum(a * b for a, b in zip(n, axis)) > 1.0 - 1e-6 and (best is None or f.area > best.area):
            best = f
    return best


_CASE_MEMO = {}


def _case_import(snap):
    """(payload, body) of the phone case, imported once per snap setting
    (None: as shipped) and leftover-arc switch."""
    key = (snap, builder.FIT_LEFTOVER_ARCS)
    if key not in _CASE_MEMO:
        if snap is None:
            _CASE_MEMO[key] = _import(CASE)
        else:
            with _Patched(DIRSNAP_ON=snap):
                _CASE_MEMO[key] = _import(CASE)
    return _CASE_MEMO[key]


def _has_case():
    if CASE and os.path.exists(CASE):
        return True
    print("  (case leg skipped: SINDRI_SPLIT_CASE_FILE not set)")
    return False


def test_a_floor_reads_its_axis_exactly():
    """S2-1a. The floor of the debris box and of the phone case comes back
    exactly (0, -1, 0), every component bit-equal. RED before S2-1a:
    (1.05e-7, -1, 6.0e-8) on the box, (3.9e-8, -1, 6.9e-9) on the case."""
    d = tempfile.mkdtemp()
    p = _floor_fixture(d)
    with _Patched(DIRSNAP_ON=True):
        _pl, body = _import(p)
    with _Patched(DIRSNAP_ON=False):
        _pl, off = _import(p)
    n_off = _plane_normal(_floor(off, (0.0, -1.0, 0.0)) or max(off.faces(), key=lambda f: f.area))
    n = _plane_normal(_floor(body))
    assert n_off != (0.0, -1.0, 0.0), f"the fixture's floor is exact without the snap: it tests nothing {n_off}"
    assert n == (0.0, -1.0, 0.0) or n == (-0.0, -1.0, -0.0), n
    print(f"  box: floor {n} (snap off: {n_off})")
    if _has_case():
        _pl, cb = _case_import(True)
        f = _floor(cb)
        assert f is not None and f.area > 8000.0, "the case floor did not come back as one face along -Y"
        n = _plane_normal(f)
        assert n[1] == -1.0 and n[0] == 0.0 and n[2] == 0.0, n
        print(f"  case: floor {f.area:.1f} mm2 normal {n}")
    print(f"{PASS} a floor reads its axis exactly")


def test_a_drafted_wall_keeps_its_draft():
    """S2-1a guard. A wall drafted 0.3 degrees keeps its draft to 1e-6 rad.
    GREEN before S2-1a too (a pin); RED with the cluster and world angles
    opened to 1e-2 and the band and slack checks off."""
    d = tempfile.mkdtemp()
    p = _floor_fixture(d, "draft.stl", draft_deg=0.3)
    want = (math.cos(math.radians(0.3)), 0.0, -math.sin(math.radians(0.3)))

    def wall_err(shape):
        best = None
        for f in shape.faces():
            n = _plane_normal(f)
            ang = math.acos(max(-1.0, min(1.0, sum(a * b for a, b in zip(n, want)))))
            if ang < 2e-2 and (best is None or f.area > best[0]):
                best = (f.area, ang)
        assert best is not None, "the drafted wall is gone"
        return best[1]

    with _Patched(DIRSNAP_ON=True):
        _pl, body = _import(p)
    err = wall_err(body)
    assert err <= 1e-6, f"the drafted wall moved {err:.3e} rad"
    real = builder._snap_region_normals
    taken = []

    def unguarded(planes, region, fverts, farea, band, neighbors):
        # the snap with its band open: did it take the drafted wall onto X?
        out, st = real(planes, region, fverts, farea, math.inf, neighbors)
        for old, new in zip(planes, out):
            o = old[1] / math.sqrt(float(old[1] @ old[1]))
            if new is not old and abs(float(o @ want)) > 1.0 - 1e-9 and abs(float(new[1][0])) == 1.0:
                taken.append(new)
        return out, st

    with _Patched(DIRSNAP_ON=True, DIRSNAP_CLUSTER_RAD=1e-2, DIRSNAP_WORLD_RAD=1e-2, DIRSNAP_SLACK_REL=1e9,
                  _snap_region_normals=unguarded):
        _import(p)
    assert taken, "with every guard off the snap must take the draft away: the fixture tests nothing"
    print(f"{PASS} a drafted wall keeps its draft: {err:.2e} rad off 0.3 degrees "
          f"(every guard off: the snap takes it onto X)")


def test_a_snap_never_moves_a_vertex_past_the_band():
    """S2-1a. Every region the snap changed keeps every vertex of its faces
    within the grow's band of its new plane, and no worse than its own fit
    plus the slack; recomputed here from the snap's inputs and outputs."""
    import numpy as np

    real = builder._snap_region_normals
    seen = []

    def spy(planes, region, fverts, farea, band, neighbors):
        out, st = real(planes, region, fverts, farea, band, neighbors)
        members = {}
        for fi, rid in region.items():
            members.setdefault(rid, []).append(fi)
        mc = max(float(np.abs(v).max()) for v in fverts.values())
        for r, (old, new) in enumerate(zip(planes, out)):
            if old is new:
                continue
            V = np.vstack([fverts[f] for f in members[r]])
            u = new[1]
            assert abs(float(np.linalg.norm(u)) - 1.0) < 1e-12 and np.count_nonzero(u) == 1, u
            dev = float(np.abs((V - new[0]) @ u).max())
            dev0 = float(np.abs((V - old[0]) @ (old[1] / np.linalg.norm(old[1]))).max())
            assert dev <= band + 1e-15, (r, dev, band)
            assert dev <= dev0 + builder.DIRSNAP_SLACK_REL * mc + 1e-15, (r, dev, dev0)
            seen.append(dev / band)
        assert st["maxDev"] <= band
        return out, st

    d = tempfile.mkdtemp()
    with _Patched(DIRSNAP_ON=True, _snap_region_normals=spy):
        _import(_floor_fixture(d))
        if CASE and os.path.exists(CASE):
            _import(CASE)
    assert seen, "nothing snapped: the test checks nothing"
    print(f"{PASS} a snap never moves a vertex past the band: {len(seen)} regions, "
          f"worst {max(seen):.3f} of the band")


def test_a_press_pull_on_a_snapped_floor_stays_small():
    """S2-1a, case leg. Press/Pull +1 on the case floor: 1,290 faces in
    4.9 s before (recog3 design section 3), 1,040 faces in about 2.1 s with
    the floor exact. Bound with margin: at most 1,100 faces, under 4 s warm."""
    import time

    if not _has_case():
        return
    payload, body = _case_import(True)
    f = _floor(body)
    c = f.center()
    feat = _import_feature(payload)
    base = {"parameters": {}, "features": [feat]}
    _p, errors, bodies = builder.rebuild_cached(base)
    bid = bodies[0]["id"]
    pp = {"id": "e1", "type": "press-pull", "distance": 1, "operation": "join", "body": bid,
          "face": {"kind": "face", "by": "nearest", "point": [c.X, c.Y, c.Z], "body": bid}}
    t0 = time.perf_counter()
    _p, errors, bodies = builder.rebuild_cached({"parameters": {}, "features": [feat, pp]})
    dt = time.perf_counter() - t0
    assert not [e for e in errors or [] if e.get("feature_id") == "e1"], errors
    nf = len(bodies[0]["shape"].faces())
    assert nf <= 1100, f"Press/Pull +1 on the floor gave {nf} faces (1,290 with the tilted floor)"
    assert dt < 4.0, f"Press/Pull +1 on the floor took {dt:.2f} s"
    print(f"{PASS} a press/pull on a snapped floor stays small: {nf} faces, {dt:.2f} s")


def _curved_rows(shape):
    """[(kind, parameters, area, centroid, vertices)] of every curved face."""
    import numpy as np
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_SurfaceType as T

    out = []
    for f in shape.faces():
        ad = BRepAdaptor_Surface(f.wrapped)
        t = ad.GetType()
        if t == T.GeomAbs_Cylinder:
            par = (ad.Cylinder().Radius(),)
        elif t == T.GeomAbs_Cone:
            par = (ad.Cone().RefRadius(), ad.Cone().SemiAngle())
        elif t == T.GeomAbs_Torus:
            par = (ad.Torus().MajorRadius(), ad.Torus().MinorRadius())
        elif t == T.GeomAbs_Sphere:
            par = (ad.Sphere().Radius(),)
        else:
            continue
        c = f.center()
        out.append((str(t), np.array(par), f.area, np.array((c.X, c.Y, c.Z)),
                    np.array([(v.X, v.Y, v.Z) for v in f.vertices()])))
    return out


def _curved_moves(on, off):
    """(worst parameter change, worst relative area change, worst vertex
    move) between the curved faces of two bodies, matched by kind and
    centroid; None when the two do not pair up."""
    import numpy as np

    a, b = _curved_rows(on), _curved_rows(off)
    if sorted(r[0] for r in a) != sorted(r[0] for r in b):
        return None
    used, wp, wa, wv = set(), 0.0, 0.0, 0.0
    for t, p, ar, c, V in a:
        j = min((j for j, r in enumerate(b) if j not in used and r[0] == t),
                key=lambda j: float(np.linalg.norm(b[j][3] - c)))
        used.add(j)
        _t, p2, ar2, c2, V2 = b[j]
        if float(np.linalg.norm(c2 - c)) > 0.05 or len(V) != len(V2):
            return None
        wp = max(wp, float(np.abs(p - p2).max()))
        wa = max(wa, abs(ar - ar2) / ar)
        wv = max(wv, max(float(np.linalg.norm(V2 - v, axis=1).min()) for v in V))
    return wp, wa, wv


def test_curved_facets_keep_their_vertices():
    """S2-1a, case leg: every curved face of the snap-off import comes back,
    of the same kind, its parameters within 1e-5 and its vertices within
    0.1 b_v (only big design planes take part, never the facets of curved
    surfaces; the vertices they share with a snapped plane move onto it). Corpus leg (SINDRI_MESH_CORPUS=<v1 root>):
    the two rotated kind A cases a cluster snap flipped, defect-0003 (61
    faces, 45 cylinders) and mixed-0001 (587 faces), import as before."""
    if _has_case():
        _pl, on = _case_import(True)
        _pl, off = _case_import(False)
        got = _curved_moves(on, off)
        import import_gate

        bv = import_gate.bv_of(builder._bbox_diagonal(on))
        assert got is not None, "the curved faces do not pair up: a snap changed what the fit found"
        wp, wa, wv = got
        # measured (build-s): parameters 2.8e-6, areas 8e-6, vertices 1.8e-4 mm = 0.049 b_v (the
        # neighbouring planes' vertices land on exact planes; v1 moved facets of curved surfaces
        # and turned a torus into a cone and a cylinder)
        assert wp <= 1e-5 and wa <= 1e-4 and wv <= 0.1 * bv, (wp, wa, wv, bv)
        print(f"  case: {len(_curved_rows(on))} curved faces pair up, parameters {wp:.1e}, areas {wa:.1e}, "
              f"vertices {wv:.1e} mm ({wv / bv:.3f} b_v)")
    root = os.environ.get("SINDRI_MESH_CORPUS")
    if root:
        from collections import Counter

        for case, want in (("defect-0003", (61, 45)), ("mixed-0001", (587, None))):
            cd = os.path.join(root, "kindA", "smoke", case)
            mesh = [x for x in os.listdir(cd) if x.startswith("mesh.")][0]
            payload = import_geometry(os.path.join(cd, mesh), mesh.split(".")[-1])
            _p, errors, bodies = rebuild({"parameters": {}, "features": [
                {"id": "im", "type": "import", "format": mesh.split(".")[-1], "name": "m",
                 "geom": payload["geom"]}]})
            sh = bodies[0]["shape"]
            cyl = Counter(f.geom_type.name for f in sh.faces())["CYLINDER"]
            assert len(sh.faces()) == want[0] and (want[1] is None or cyl == want[1]), (case, len(sh.faces()), cyl)
            print(f"  {case}: {len(sh.faces())} faces, {cyl} cylinders (as before)")
    else:
        print("  (corpus leg skipped: SINDRI_MESH_CORPUS not set)")
    print(f"{PASS} curved facets keep their vertices")


def test_the_snap_is_deterministic():
    """S2-1a: two imports of the debris box give the same bytes."""
    d = tempfile.mkdtemp()
    p = _floor_fixture(d)
    with _Patched(DIRSNAP_ON=True):
        a = _brep_bytes(_import(p)[1], d, "a.brep")
        b = _brep_bytes(_import(p)[1], d, "b.brep")
    assert a == b, "two imports differ"
    print(f"{PASS} the snap is deterministic ({len(a)} identical bytes)")


S2_TESTS = [test_a_floor_reads_its_axis_exactly, test_a_drafted_wall_keeps_its_draft,
            test_a_snap_never_moves_a_vertex_past_the_band, test_a_press_pull_on_a_snapped_floor_stays_small,
            test_curved_facets_keep_their_vertices, test_the_snap_is_deterministic]

# ----------------------------------------------------------------------- S3-A1

def _kind_a_stl(src, path, preset, seed, rotate):
    """`src` meshed the way the corpus' kind A generator meshes its parts
    (tools/mesh_eval: the same rotation from `seed`, the same tessellation
    preset, float32 STL), so a fixture here is a corpus case's twin."""
    import random

    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "tools", "mesh_eval"))
    import gen_kind_a as G
    import gen_mesh as M

    rng = random.Random(seed)
    sh = G.transform(src.wrapped, rng, rotate, False)
    lo, hi = M.bbox_info(sh)
    V, T, _F = M.tessellate(sh, M.resolve_preset(preset, float((hi - lo).max())))
    M.write_stl(path, V, T)
    return path


def _leftover(payload):
    return ((payload.get("importCheck") or {}).get("leftover") or {}).get("cylinder", 0)


def _cyl_radii(shape):
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_SurfaceType

    out = []
    for f in shape.faces():
        ad = BRepAdaptor_Surface(f.wrapped)
        if ad.GetType() == GeomAbs_SurfaceType.GeomAbs_Cylinder:
            out.append(round(ad.Cylinder().Radius(), 4))
    return sorted(out)


def _rail_src():
    """A 70 x 160 x 3 plate with a 0.6 x 1.24 rail 66 mm long on it, the
    rail's two top edges filleted R 0.13 (the phone case's back rails)."""
    from build123d import Axis, Box, Pos, fillet

    p = Box(70, 160, 3) + Pos(27.6, 0, 1.5 + 0.62) * Box(0.6, 66, 1.24)
    es = p.edges().filter_by(Axis.Y).filter_by(
        lambda e: e.center().Z > 2.6 and abs(e.center().X - 27.6) < 0.5 and e.length > 60)
    return fillet(es, 0.13)


def _rail_stl(d):
    return _kind_a_stl(_rail_src(), os.path.join(d, "rail.stl"), "solidworks-coarse", 11, True)


def test_a_rail_with_small_fillets():
    """S3-A1. The rail, rotated and meshed coarse like a kind A case: the
    refacet flattens its R 0.13 fillets and nothing fits them again (23
    planes). GREEN: 2 cylinders R 0.130, counted as leftover arcs."""
    d = tempfile.mkdtemp()
    p = _rail_stl(d)
    payload, body = _import(p)
    with _Patched(FIT_LEFTOVER_ARCS=False):
        _pl, off = _import(p)
    assert not _cyl_radii(off), f"the fixture's fillets fit without S3-A1: it tests nothing {_census(off)}"
    radii = _cyl_radii(body)
    assert len(radii) == 2 and all(abs(r - 0.13) <= 1e-3 for r in radii), (radii, _census(body))
    assert _leftover(payload) == 2, payload.get("importCheck", {}).get("leftover")
    assert body.is_valid
    print(f"{PASS} a rail with small fillets: {len(off.faces())} planes -> {len(body.faces())} faces, "
          f"cylinders {radii}")


def test_a_port_opening_comes_back_with_round_corners():
    """S3-A1 (R4): a pocket at least 2 R deep (a 10 mm plate, a 12.6 x 6.8
    through port with R 2 corners), rotated and meshed coarse: 4 cylinders
    R 2.000 +- 1e-3, d_vert within b_v. A pin: today's fits already find
    these corners on a clean mesh; the case's corners are short (R1)."""
    from build123d import Box, RectangleRounded, extrude

    d = tempfile.mkdtemp()
    src = Box(60, 40, 10) - extrude(RectangleRounded(12.6, 6.8, 2.0), amount=12, both=True)
    p = _kind_a_stl(src, os.path.join(d, "port.stl"), "solidworks-coarse", 11, True)
    payload, body = _import(p)
    radii = _cyl_radii(body)
    assert len(radii) == 4 and all(abs(r - 2.0) <= 1e-3 for r in radii), (radii, _census(body))
    m = (payload.get("importCheck") or {}).get("metrics") or {}
    bv = payload["importCheck"]["bV"]
    assert m.get("dVertMax") is not None and m["dVertMax"] <= bv, (m.get("dVertMax"), bv)
    print(f"{PASS} a port opening comes back with round corners: {radii}, d_vert "
          f"{m['dVertMax']:.2e} ({m['dVertMax'] / bv:.3f} b_v), {_leftover(payload)} from the leftover pass")


def _arc_strip(span, R=2.0, chords=8, walls=True):
    """The inputs of `_leftover_arcs` for one quarter arc of radius R ruled
    `span` along Z, `chords` facets, between two straight design walls (or
    none), plus a big floor and roof: (n, fverts, fnorm, farea, nbrs)."""
    import numpy as np

    fverts, fnorm, farea, nb = {}, {}, {}, {}
    pts = [(R * math.cos(math.radians(90.0 * k / chords)), R * math.sin(math.radians(90.0 * k / chords)))
           for k in range(chords + 1)]
    idx = 1
    for k in range(chords):
        (x0, y0), (x1, y1) = pts[k], pts[k + 1]
        fverts[idx] = np.array([(x0, y0, 0.0), (x1, y1, 0.0), (x1, y1, span), (x0, y0, span)])
        n = np.array((x0 + x1, y0 + y1, 0.0))
        fnorm[idx] = n / np.linalg.norm(n)
        farea[idx] = math.hypot(x1 - x0, y1 - y0) * span
        idx += 1
    arc = list(range(1, idx))
    # wall A along +y from the arc's start (x = R), wall B along -x from its end (y = R)
    fverts[idx] = np.array([(R, 0.0, 0.0), (R, -20.0, 0.0), (R, -20.0, span), (R, 0.0, span)])
    fnorm[idx], farea[idx] = np.array((1.0, 0.0, 0.0)), 20.0 * span
    fverts[idx + 1] = np.array([(0.0, R, 0.0), (-20.0, R, 0.0), (-20.0, R, span), (0.0, R, span)])
    fnorm[idx + 1], farea[idx + 1] = np.array((0.0, 1.0, 0.0)), 20.0 * span
    wa, wb = idx, idx + 1
    floor, roof = idx + 2, idx + 3
    for f, z, s in ((floor, 0.0, -1.0), (roof, span, 1.0)):
        fverts[f] = np.array([(R, -20.0, z), (R, 0.0, z), (0.0, R, z), (-20.0, R, z), (-20, -20, z)])
        fnorm[f], farea[f] = np.array((0.0, 0.0, s)), 420.0
    for k, i in enumerate(arc):
        nb[i] = {floor, roof}
        if k > 0:
            nb[i].add(arc[k - 1])
        if k < len(arc) - 1:
            nb[i].add(arc[k + 1])
    if walls:
        nb[arc[0]].add(wa)
        nb[arc[-1]].add(wb)
    nb[wa] = {arc[0], floor, roof} if walls else {floor, roof}
    nb[wb] = {arc[-1], floor, roof} if walls else {floor, roof}
    nb[floor] = set(arc) | {wa, wb}
    nb[roof] = set(arc) | {wa, wb}
    n = roof
    return n, fverts, fnorm, farea, (lambda i: tuple(sorted(nb[i])))


def _arcs_of(span, **kw):
    from collections import Counter

    n, fverts, fnorm, farea, nbrs = _arc_strip(span, **kw)
    refused = Counter()
    # a second R 2 cylinder elsewhere: the radius recurs; Z is a design direction
    out = builder._leftover_arcs(n, fverts, fnorm, farea, nbrs, set(), [((0.0, 0.0, 1.0), 50.0)], [2.0],
                                 0.004, 100.0, refused)
    return out, refused


def test_a_short_wall_stays_faceted():
    """S3-A1 (R1): a quarter arc R 2 between two straight walls is an arc
    when its ruling is at least 2 R long (span 10 mm), and stays facets when
    it is the case's port depth (1.37 mm = 0.69 R): that is what the glyph
    strips that fabricated look like. RED with FIT_LEFTOVER_RULING_X = 0.
    Also: no walls at its ends, no arc."""
    long_, _r = _arcs_of(10.0)
    assert len(long_) == 1 and abs(long_[0][1] - 2.0) < 1e-6, long_
    short, why = _arcs_of(1.37)
    assert not short and why["shortRuling"] == 1, (short, dict(why))
    with _Patched(FIT_LEFTOVER_RULING_X=0.0):
        red, _r = _arcs_of(1.37)
    assert red, "with the ruling rule off the short wall must be an arc: the fixture tests nothing"
    bare, why = _arcs_of(10.0, walls=False)
    assert not bare and why["notBetweenWalls"] == 1, (bare, dict(why))
    print(f"{PASS} a short wall stays faceted (span 10: R {long_[0][1]:.3f}; span 1.37: {dict(why)})")


def test_a_shallow_port_stays_faceted():
    """S3-A1 (R4), entered where the user enters: the case's 1.37 mm port
    (a 1.37 mm plate, the 12.6 x 6.8 R 2 port), meshed like a kind A case:
    the leftover pass adds no cylinder (pins S3-A2, short walls, off)."""
    from build123d import Box, RectangleRounded, extrude

    d = tempfile.mkdtemp()
    src = Box(60, 40, 1.37) - extrude(RectangleRounded(12.6, 6.8, 2.0), amount=3, both=True)
    for preset in ("solidworks-coarse", "fusion-low"):
        p = _kind_a_stl(src, os.path.join(d, f"shallow-{preset}.stl"), preset, 11, True)
        payload, body = _import(p)
        assert _leftover(payload) == 0, (preset, payload["importCheck"].get("leftover"))
        print(f"  {preset}: {len(body.faces())} faces {_census(body)}, no leftover cylinder")
    print(f"{PASS} a shallow port stays faceted (by the leftover pass)")


# The holdout text parts that fabricated under the first S3-A1 rule set
# (critique R1): build123d Text, default font, on the generator's plate.
_TEXT_FIXTURES = [
    # (word, font size, emboss?, depth, plate height, seed, preset index, rotate)
    ("C3PO", 9, True, 0.8, 5.1, 5002, 8, False),
    ("SOLO", 5, True, 0.8, 5.1, 5004, 4, True),
    ("Bdpq", 7, False, 0.8, 5.1, 5005, 7, False),
    ("C3PO", 9, True, 5.0, 8.1, 6002, 8, False),
]


def _text_src(word, fs, emboss, depth, H):
    from build123d import Box, Pos, Text, extrude

    p = Box(70.3, 40.2, H)
    txt = extrude(Text(word, fs), amount=depth)
    return p + Pos(0, 0, H / 2) * txt if emboss else p - Pos(0, 0, H / 2 - depth) * txt


def test_a_text_outline_stays_faceted():
    """S3-A1, the fabrication proof (R1/R4): the four holdout text parts
    give no leftover cylinder. RED with the span rule on two-level runs only
    (FIT_LEFTOVER_RULING_ALL = False, the rule set first designed: 2 / 25 /
    6 / 5 fabricated on the critic's estimator)."""
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "tools", "mesh_eval"))
    import gen_kind_a as G

    d = tempfile.mkdtemp()
    red_total = 0
    for word, fs, emb, depth, H, seed, pi, rot in _TEXT_FIXTURES:
        name = f"{word}-{fs}-{'emboss' if emb else 'deboss'}-{depth}"
        p = _kind_a_stl(_text_src(word, fs, emb, depth, H), os.path.join(d, name + ".stl"),
                        G.PRESET_CYCLE[pi], seed, rot)
        payload, body = _import(p)
        assert _leftover(payload) == 0, (name, payload["importCheck"].get("leftover"))
        with _Patched(FIT_LEFTOVER_RULING_ALL=False):
            red_pl, _b = _import(p)
        red_total += _leftover(red_pl)
        print(f"  {name}: {len(body.faces())} faces, no leftover cylinder "
              f"(two-level span rule only: {_leftover(red_pl)})")
    assert red_total > 0, "the first rule set made no cylinder on any text part: the fixtures test nothing"
    print(f"{PASS} a text outline stays faceted ({red_total} leftover cylinders with the first rule set)")


def test_a_torus_row_is_not_a_cylinder():
    """S3-A1: a box with R 6 corners and an R 1.27 top fillet, meshed coarse:
    the leftover pass makes no cylinder of the corner tori's rows. A pin: on
    this fixture the other rules refuse the rows too (measured, build-s: 0
    with the span rule off as well)."""
    from build123d import Axis, Box, fillet

    d = tempfile.mkdtemp()
    src = fillet(Box(60, 40, 12).edges().filter_by(Axis.Z), 6.0)
    src = fillet(src.edges().group_by(Axis.Z)[-1], 1.27)
    p = _kind_a_stl(src, os.path.join(d, "tbox.stl"), "solidworks-coarse", 13, True)
    payload, body = _import(p)
    assert _leftover(payload) == 0, payload["importCheck"].get("leftover")
    with _Patched(FIT_LEFTOVER_RULING_X=0.0):
        red, _b = _import(p)
    print(f"  {len(body.faces())} faces {_census(body)}; span rule off: {_leftover(red)} leftover cylinders")
    print(f"{PASS} a torus row is not a cylinder")
    return _leftover(red)


def test_a_polygon_stays_a_polygon():
    """S3-A1 and D2: the leftover pass adds nothing to a 12-, 15- or 16-gon
    boss (their sides turn 30, 24 and 22.5 degrees): the same bytes as with
    S3-A1 off, and the 12-gon is planes. (Measured, build-s: the MAIN fit
    makes the 15-gon fixture a cylinder; not S3-A1's, reported.)"""
    from build123d import Box, Pos, RegularPolygon, extrude

    d = tempfile.mkdtemp()
    for sides in (12, 15, 16):
        src = Box(60, 40, 4) + Pos(0, 0, 2) * extrude(RegularPolygon(8.0, sides), amount=10)
        p = _kind_a_stl(src, os.path.join(d, f"poly{sides}.stl"), "cad-fine", 17, False)
        payload, body = _import(p)
        assert _leftover(payload) == 0, (sides, payload["importCheck"].get("leftover"))
        with _Patched(FIT_LEFTOVER_ARCS=False):
            _pl, off = _import(p)
        assert _brep_bytes(body, d, f"p{sides}.brep") == _brep_bytes(off, d, f"p{sides}-off.brep"), sides
        if sides == 12:
            assert not _cyl_radii(body), (sides, _census(body))
        print(f"  {sides}-gon: {_census(body)} (the same bytes with S3-A1 off; cylinders {_cyl_radii(body)})")
    print(f"{PASS} a polygon stays a polygon")


def test_a_bad_leftover_arc_keeps_the_fit():
    """S3-A1 (R3): when the body checks refuse a fit that holds leftover
    arcs, the fit is made once more without them: the rail with every body
    holding an R 0.13 cylinder reported invalid imports byte for byte as
    the import with S3-A1 off."""
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_SurfaceType
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    real = builder._parallel_analyzer
    hit = []

    class _Invalid:
        def IsValid(self, *a):
            return False

    def poisoned(shape):
        ex = TopExp_Explorer(shape, TopAbs_FACE)
        while ex.More():
            ad = BRepAdaptor_Surface(TopoDS.Face_s(ex.Current()))
            if ad.GetType() == GeomAbs_SurfaceType.GeomAbs_Cylinder and abs(ad.Cylinder().Radius() - 0.13) < 2e-3:
                hit.append(1)
                return _Invalid()
            ex.Next()
        return real(shape)

    d = tempfile.mkdtemp()
    p = _rail_stl(d)
    with _Patched(FIT_LEFTOVER_ARCS=False):
        _pl, off = _import(p)
    with _Patched(_parallel_analyzer=poisoned):
        payload, body = _import(p)
    assert hit, "no fit with the leftover arcs reached the body check: the test checks nothing"
    a, b = _brep_bytes(body, d, "poisoned.brep"), _brep_bytes(off, d, "off.brep")
    assert a == b, (_census(body), _census(off))
    print(f"{PASS} a bad leftover arc keeps the fit ({len(off.faces())} faces, the S3-A1-off bytes; "
          f"refused {payload['importCheck'].get('leftover')})")


def test_leftover_arcs_are_deterministic():
    """S3-A1: two imports of the rail give the same bytes."""
    d = tempfile.mkdtemp()
    p = _rail_stl(d)
    a = _brep_bytes(_import(p)[1], d, "a.brep")
    b = _brep_bytes(_import(p)[1], d, "b.brep")
    assert a == b, "two imports differ"
    print(f"{PASS} leftover arcs are deterministic ({len(a)} identical bytes)")


def test_the_case_rails_come_back_as_cylinders():
    """S3-A1, case leg: the two R 0.13 rail arcs are leftover cylinders, the
    case is at most 856 faces (868 before), the port corners and the slot
    end stay facets (R1: no other leftover cylinder), the import passes its
    gate at R2 and Split X / Y / Z pass. The lip edits: test_import_cones."""
    if not _has_case():
        return
    payload, body = _case_import(None)
    ic = payload["importCheck"]
    lo = ic.get("leftover") or {}
    assert lo.get("cylinder") == 2, lo
    assert len(body.faces()) <= 856, len(body.faces())
    assert ic["rung"] == "R2" and body.is_valid, ic["rung"]
    feat = _import_feature(payload)
    bb = body.bounding_box()
    mid = [(bb.min.X + bb.max.X) / 2, (bb.min.Y + bb.max.Y) / 2, (bb.min.Z + bb.max.Z) / 2]
    _p, _e, bodies = builder.rebuild({"parameters": {}, "features": [feat]})
    bid = bodies[0]["id"]
    for ax, n, x in (("X", (1, 0, 0), (0, 1, 0)), ("Y", (0, 1, 0), (0, 0, 1)), ("Z", (0, 0, 1), (1, 0, 0))):
        sp = {"id": "e1", "type": "split", "keep": "both", "groupSides": True, "body": bid,
              "plane": {"origin": mid, "normal": list(n), "xdir": list(x)}, "offset": 0}
        _p, errors, out = builder.rebuild({"parameters": {}, "features": [feat, sp]})
        assert not [e for e in errors or [] if e.get("feature_id") == "e1"], (ax, errors)
        assert len(out) >= 2, (ax, len(out))
    # the lip fillet the S2-1a floor snap broke (build-s): it holds on the shipped import
    fil = {"id": "e1", "type": "fillet", "radius": 0.5,
           "edges": [{"kind": "edge", "by": "nearest", "point": [-38.2, -9.4, 83.1], "body": bid}]}
    _p, errors, out = builder.rebuild({"parameters": {}, "features": [feat, fil]})
    assert not [e for e in errors or [] if e.get("feature_id") == "e1"], errors
    print(f"{PASS} the case rails come back as cylinders: {len(body.faces())} faces {_census(body)}, "
          f"leftover {lo}, Split X/Y/Z pass, lip fillet 0.5 holds")


def _leftover_on(test):
    """S3-A1 SHIPPED OFF (FIT_LEFTOVER_ARCS = False, final check 2026-11-24:
    the case's rail cylinders turn the Press/Pull in Thomas's phone case document
    invalid): its tests switch it on, as S2-1a's do."""
    def run():
        with _Patched(FIT_LEFTOVER_ARCS=True):
            test()
    run.__name__ = test.__name__
    return run


def _cap_face(body):
    """The case's big back face (normal +Y, at y = 1.4): Press/Pull's target
    in Thomas's document and the battery's f0."""
    best = None
    for f in body.faces():
        if f.geom_type.name != "PLANE":
            continue
        n = _plane_normal(f)
        if n[1] > 1.0 - 1e-6 and (best is None or f.area > best.area):
            best = f
    return best


def test_the_shipped_case_press_pulls_its_back_face_cleanly():
    """As shipped (leftover arcs off), case leg: Press/Pull +1 on the back
    face. Final check 2026-11-24: with the two R 0.13 rail cylinders it
    built 1,226 faces in 4.2 s (996 in 1.2 s without them). RED with
    FIT_LEFTOVER_ARCS = True."""
    if not _has_case():
        return
    import time

    payload, body = _case_import(None)
    feat = _import_feature(payload)
    _p, _e, bodies = builder.rebuild({"parameters": {}, "features": [feat]})
    bid = bodies[0]["id"]
    cap = _cap_face(bodies[0]["shape"])
    assert cap is not None and abs(cap.center().Y - 1.4) < 0.01, cap
    pp = {"id": "e1", "type": "press-pull", "distance": 1, "operation": "join", "body": bid,
          "face": {"kind": "face", "by": "nearest", "point": list(builder._face_interior_point(cap)),
                   "body": bid}}
    builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
    builder.rebuild_cached({"parameters": {}, "features": [feat]})
    t0 = time.perf_counter()
    _p, errors, out = builder.rebuild_cached({"parameters": {}, "features": [feat, pp]})
    dt = time.perf_counter() - t0
    assert not errors, errors
    s = out[0]["shape"]
    assert s.is_valid, "the Press/Pull left an invalid body"
    assert len(s.faces()) <= 1100, f"{len(s.faces())} faces after Press/Pull +1 (996 expected)"
    print(f"{PASS} the shipped case ({len(body.faces())} faces) press/pulls its back face +1: "
          f"{len(s.faces())} faces, valid, {dt:.1f} s")


def test_thomass_document_builds_on_a_fresh_import():
    """As shipped, Thomas's phone case document (SINDRI_NORD5_DOC) with its import
    swapped for a fresh import of the case (what Update import or a new
    import gives), the rest of his features as saved. Final check
    2026-11-24, with the leftover arcs on: the Press/Pull +1.5 (f5) came back
    INVALID with no word, and the Split, two Press/Pulls, a face reference and
    the chamfer after it failed. RED with FIT_LEFTOVER_ARCS = True."""
    doc = os.environ.get("SINDRI_NORD5_DOC")
    if not _has_case() or not doc or not os.path.exists(doc):
        print("  (document leg skipped: SINDRI_NORD5_DOC or the case not set)")
        return
    import blobstore
    from test_rim_chamfer import _field_features

    saved = blobstore._default
    with tempfile.TemporaryDirectory() as d:
        blobstore._default = blobstore.BlobStore(d)
        try:
            feats = _field_features(doc, d)
            assert feats[0]["type"] == "import", feats[0]["type"]
            payload = import_geometry(CASE, "stl")
            feats[0] = dict(feats[0], geom=payload["geom"])
            builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}
            pulls = [i for i, f in enumerate(feats) if f["type"] == "press-pull"]
            _p, errors, bodies = builder.rebuild_cached({"parameters": {}, "features": feats[:pulls[0] + 1]})
            assert not errors, errors
            assert all(b["shape"].is_valid for b in bodies), (
                f"{feats[pulls[0]]['id']} left an invalid body with no error")
            diag = []
            _p, errors, bodies = builder.rebuild_cached({"parameters": {}, "features": feats},
                                                        diagnostics=diag)
            assert not errors, errors
            assert all(b["shape"].is_valid for b in bodies), "the document ends with an invalid body"
        finally:
            blobstore._default = saved
    print(f"{PASS} Thomas's document builds all {len(feats)} features on a fresh import "
          f"({sum(len(b['shape'].faces()) for b in bodies)} faces at the end, valid)")


S3_TESTS = [test_a_rail_with_small_fillets, test_a_port_opening_comes_back_with_round_corners,
            test_a_short_wall_stays_faceted, test_a_shallow_port_stays_faceted, test_a_text_outline_stays_faceted,
            test_a_torus_row_is_not_a_cylinder, test_a_polygon_stays_a_polygon, test_a_bad_leftover_arc_keeps_the_fit,
            test_leftover_arcs_are_deterministic, test_the_case_rails_come_back_as_cylinders]
S3_TESTS = [_leftover_on(t) for t in S3_TESTS] + [test_the_shipped_case_press_pulls_its_back_face_cleanly,
                                                  test_thomass_document_builds_on_a_fresh_import]

ALL_TESTS = S1_TESTS + S2_TESTS + S3_TESTS

if __name__ == "__main__":
    only = sys.argv[1:]
    for t in ALL_TESTS:
        if not only or any(o in t.__name__ for o in only):
            t()
    print("\nall import round 3 tests passed")
