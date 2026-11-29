#!/usr/bin/env python
"""Kind-A corpus generator: seeded build123d parts, tessellated with emulated exporter presets, with exact
canonicalised truth. Writes <out>/<case_id>/{mesh.stl|obj|3mf, case.json, truth.brep, truth.json}.

    python tools/mesh_eval/gen_kind_a.py --set smoke --out ~/.cache/sindri-mesh-corpus/v1/kindA/smoke

Deterministic from the seeds. Raw OCP + numpy for the mesh side; build123d for the parts. Never imports the
product (builder/server)."""
import argparse
import json
import os
import random
import sys
import time
import traceback

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gen_mesh as M  # noqa: E402
import gen_parts as P  # noqa: E402
from OCP.BRep import BRep_Builder  # noqa: E402
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform  # noqa: E402
from OCP.BRepTools import BRepTools  # noqa: E402
from OCP.TopAbs import TopAbs_SOLID  # noqa: E402
from OCP.TopExp import TopExp_Explorer  # noqa: E402
from OCP.TopoDS import TopoDS, TopoDS_Shape  # noqa: E402
from OCP.gp import gp_Ax1, gp_Dir, gp_Pnt, gp_Trsf, gp_Vec  # noqa: E402

GENERATOR_VERSION = 1
MAX_TRI = 30000
OCC_DATA = "/usr/share/opencascade/data"


# ------------------------------------------------------------------ transforms
def transform(shape, rng, rotate, far):
    out = shape
    if rotate:
        ax = np.array([rng.uniform(-1, 1), rng.uniform(-1, 1), rng.uniform(-1, 1)])
        ax /= np.linalg.norm(ax)
        ang = rng.uniform(0.2, 2.8)
        r = gp_Trsf()
        r.SetRotation(gp_Ax1(gp_Pnt(0, 0, 0), gp_Dir(*ax)), ang)
        out = BRepBuilderAPI_Transform(out, r, True).Shape()
    if far:
        d = rng.uniform(200, 1000)
        v = np.array([rng.uniform(-1, 1), rng.uniform(-1, 1), rng.uniform(-1, 1)])
        v = v / np.linalg.norm(v) * d
        tt = gp_Trsf()
        tt.SetTranslation(gp_Vec(*v))
        out = BRepBuilderAPI_Transform(out, tt, True).Shape()
    return out


def first_solid(shape):
    e = TopExp_Explorer(shape, TopAbs_SOLID)
    if e.More():
        return TopoDS.Solid_s(e.Current())
    return shape


def load_occ(name):
    """An OCCT sample file. Raises FileNotFoundError when it is not on this
    machine (CI has none): read anyway, a missing file comes back as a NULL
    shape, and exploring that segfaults OCCT instead of raising."""
    path = os.path.join(OCC_DATA, "step", name) if name.endswith(".step") else os.path.join(OCC_DATA, "occ", name + ".brep")
    if not os.path.isfile(path):
        raise FileNotFoundError(path)
    if name.endswith(".step"):
        from OCP.IFSelect import IFSelect_RetDone
        from OCP.STEPControl import STEPControl_Reader
        r = STEPControl_Reader()
        if r.ReadFile(path) != IFSelect_RetDone:
            raise ValueError(f"could not read {path}")
        r.TransferRoots()
        s = r.OneShape()
    else:
        s = TopoDS_Shape()
        BRepTools.Read_s(s, path, BRep_Builder())
    if s.IsNull():
        raise ValueError(f"{path} holds no shape")
    return first_solid(s)


# ------------------------------------------------------------------ defect injection
class Mut:
    def __init__(self, verts, tris, F):
        self.V = [tuple(v) for v in verts]
        self.T = [tuple(int(x) for x in t) for t in tris]
        self.F = [int(f) for f in F]
        self.skip = [False] * len(self.T)

    def add_vertex(self, p):
        self.V.append(tuple(float(x) for x in p))
        return len(self.V) - 1

    def arrays(self):
        return (np.asarray(self.V, dtype=np.float64), np.asarray(self.T, dtype=np.int64),
                np.asarray(self.F, dtype=np.int64), np.asarray(self.skip, bool))


def _rot_to(t, a, b):
    """rotate triangle tuple so it starts with directed edge a->b; None if absent"""
    for k in range(3):
        if t[k] == a and t[(k + 1) % 3] == b:
            return (t[k], t[(k + 1) % 3], t[(k + 2) % 3])
    return None


def inject_needles(m, truth, rng, count, h, mode, min_edge, near_origin=True):
    """mode 'needle': sliver (M,V,S) of height h, long edge d in 0.1..0.3 mm, on a plane-to-wall boundary edge,
    S offset in the plane side's plane. mode 'spike': collinear back-and-forth point S beyond M on the same
    boundary line (zero area). Topology stays closed and manifold."""
    planar = [r["type"] == "plane" for r in truth["faces"]]
    edge_tri = {}
    for i, t in enumerate(m.T):
        for k in range(3):
            edge_tri[(t[k], t[(k + 1) % 3])] = i
    cands = []
    for (a, b), i1 in edge_tri.items():
        i2 = edge_tri.get((b, a))
        if i2 is None or m.F[i1] == m.F[i2] or not planar[m.F[i1]]:
            continue
        L = float(np.linalg.norm(np.subtract(m.V[a], m.V[b])))
        if L >= min_edge:
            cands.append((float(max(np.abs(m.V[a]).max(), np.abs(m.V[b]).max())), a, b, i1, i2, L))
    cands.sort(key=lambda c: (c[0], c[1], c[2]))
    if near_origin:  # float32 resolution is finest near the origin: keep the intended height alive
        cands = cands[: max(count * 3, len(cands) // 4)]
    rng.shuffle(cands)
    used, done, lens = set(), 0, []
    for _, V_, W_, i1, i2, L in cands:
        if done >= count:
            break
        if i1 in used or i2 in used:
            continue
        used.update((i1, i2))
        v0, w0 = np.array(m.V[V_]), np.array(m.V[W_])
        u = (w0 - v0) / L
        d = rng.uniform(0.1, 0.3)
        t1 = _rot_to(m.T[i1], V_, W_)
        t2 = _rot_to(m.T[i2], W_, V_)
        C, D = t1[2], t2[2]
        Mi = m.add_vertex(v0 + u * d)
        # split T1 -> (V,M,C),(M,W,C) ; T2 -> (W,M,D),(M,V,D)
        m.T[i1] = (V_, Mi, C)
        m.T.append((Mi, W_, C)); m.F.append(m.F[i1]); m.skip.append(False)
        m.T[i2] = (W_, Mi, D)
        i2b = len(m.T)
        m.T.append((Mi, V_, D)); m.F.append(m.F[i2]); m.skip.append(False)
        vc = np.array(m.V[C]) - v0
        perp = vc - (vc @ u) * u
        pn = np.linalg.norm(perp)
        out = -perp / pn
        if mode == "needle":
            S = m.add_vertex(v0 + u * d * rng.uniform(0.35, 0.65) + out * h)
            d_long = d
        else:
            d2 = min(rng.uniform(0.1, 0.3), (L - d) * 0.8)
            S = m.add_vertex(v0 + u * (d + d2))
            d_long = d + d2
        # wall triangle (M,V,D) -> (M,S,D),(S,V,D); needle N=(M,V,S) takes the planar face id
        m.T[i2b] = (Mi, S, D)
        m.skip[i2b] = True
        m.T.append((S, V_, D)); m.F.append(m.F[i2]); m.skip.append(True)
        m.T.append((Mi, V_, S)); m.F.append(m.F[i1]); m.skip.append(True)
        lens.append(float(d_long))
        done += 1
    return {"type": mode, "count": done, "height_intended": h if mode == "needle" else 0.0,
            "long_edge_range": [min(lens), max(lens)] if lens else None, "plane_to_wall": True,
            "collinear_back_and_forth": mode == "spike",
            "expect": {"closed": True, "manifold": True}}


def needle_altitudes(verts, tris):
    """altitude over longest edge of every triangle, after float32 quantisation"""
    v = verts.astype(np.float32).astype(np.float64)
    a, b, c = v[tris[:, 0]], v[tris[:, 1]], v[tris[:, 2]]
    cr = np.linalg.norm(np.cross(b - a, c - a), axis=1)
    longest = np.maximum.reduce([np.linalg.norm(b - a, axis=1), np.linalg.norm(c - b, axis=1),
                                 np.linalg.norm(a - c, axis=1)])
    return np.where(longest > 0, cr / np.maximum(longest, 1e-300), 0)


def inject_flip(m, rng, count):
    ids = list(range(len(m.T)))
    rng.shuffle(ids)
    for i in ids[:count]:
        a, b, c = m.T[i]
        m.T[i] = (a, c, b)
    return {"type": "flipped", "count": count,
            "expect": {"closed": True, "manifold": False, "oriented": False}}


def inject_holes(m, rng, count):
    ids = list(range(len(m.T)))
    rng.shuffle(ids)
    rm = set(ids[:count])
    m.T = [t for i, t in enumerate(m.T) if i not in rm]
    m.F = [f for i, f in enumerate(m.F) if i not in rm]
    m.skip = [s for i, s in enumerate(m.skip) if i not in rm]
    return {"type": "holes", "count": count, "expect": {"closed": False, "manifold": True}}


# ------------------------------------------------------------------ the plan
PRESET_CYCLE = ["fusion-medium", "cad-fine", "solidworks-fine", "onshape-fine", "fusion-high",
                "build123d-default", "fusion-low", "relative-medium", "onshape-medium", "solidworks-coarse"]


def make_plan():
    plan = []

    def add(cat, build, **kw):
        n = sum(1 for p in plan if p["cat"] == cat)
        plan.append(dict(cat=cat, idx=n, build=build, **kw))

    for i in range(7):
        add("prismatic", (lambda r, i=i: P.prismatic(r, i % 4) if i < 6 else P.prismatic_plain(r)),
            rotate=i in (2, 5))
    add("enclosure", lambda r: P.enclosure(r, lip=False, vents=True, bosses=True), rotate=False)
    add("enclosure", lambda r: P.enclosure(r, lip=True, vents=True, bosses=True), rotate=False)
    add("enclosure", lambda r: P.enclosure(r, lip=True, vents=False, bosses=True, open_rim=True), rotate=True)
    add("enclosure", lambda r: P.enclosure(r, lip=False, vents=False, bosses=True, open_rim=True),
        rotate=False, far=True)
    add("enclosure", lambda r: P.enclosure(r, lip=True, vents=True, bosses=False), rotate=False)
    add("enclosure", lambda r: P.enclosure(r, lip=False, vents=True, bosses=False), rotate=True, far=True)
    for i in range(4):
        add("smallarc", P.small_arc, rotate=i == 3, far=i == 1)
    for k in ("holes", "vents", "emboss", "deboss"):
        add("patterns", (lambda r, k=k: P.patterns(r, k)), rotate=k == "vents")
    for i in range(6):
        add("turned", (lambda r, i=i: P.turned(r, i)), rotate=i in (1, 4), far=i == 3)
    for i in range(7):
        add("filleted", (lambda r, i=i: P.filleted(r, i)), rotate=i in (0, 5), far=i == 2)
    add("mixed", P.mixed, rotate=False)
    add("mixed", P.mixed_bracket, rotate=True)
    add("mixed", P.mixed, rotate=True, far=True)
    add("mixed", P.mixed_bracket, rotate=False)
    for i in range(3):
        add("freeform", (lambda r, i=i: P.freeform(r, i)), rotate=i == 2)
    for n, R in ((5, 3.0), (12, 4.0), (15, 40.0), (16, 3.0), (20, 25.0), (30, 60.0), (16, 70.0)):
        add("polygon", (lambda r, n=n, R=R: P.native_polygon(r, n, R)), rotate=n == 12)
    # defect-injected: today's real defect (needles on planar sides) first
    add("defect", lambda r: P.enclosure(r, lip=True, vents=True, bosses=True),
        defect=("needle", 1e-7, 8), rotate=False)
    add("defect", lambda r: P.enclosure(r, lip=False, vents=False, bosses=True, open_rim=True),
        defect=("needle", 5e-7, 10), rotate=False)
    add("defect", lambda r: P.prismatic(r, 0), defect=("needle", 1e-6, 6), rotate=False)
    add("defect", lambda r: P.small_arc(r), defect=("needle", 3e-7, 8), rotate=True)
    add("defect", lambda r: P.prismatic(r, 3), defect=("spike", 0.0, 6), rotate=False)
    add("defect", lambda r: P.enclosure(r, lip=True, vents=False, bosses=False),
        defect=("spike", 0.0, 8), rotate=False)
    add("defect", lambda r: P.prismatic(r, 1), defect=("flipped", 0, 3), rotate=False)
    add("defect", lambda r: P.filleted(r, 1), defect=("holes", 0, 2), rotate=False)
    for nm in ("linkrods.step", "Pump_Nut", "mal_vis", "screw.step"):
        add("realbrep", (lambda r, nm=nm: (load_occ(nm), {"features": ["occ-sample", nm]})),
            rotate=nm == "Pump_Nut")
    for i, p in enumerate(plan):
        p["id"] = f"{p['cat']}-{p['idx']:04d}"
        p["seed"] = 1000 + i
        p.setdefault("far", False)
        p.setdefault("defect", None)
        p["preset"] = PRESET_CYCLE[(i * 3 + 1) % len(PRESET_CYCLE)]
        p["fmt"] = "stl"
    for cid, f in (("prismatic-0001", "obj"), ("turned-0002", "obj"), ("filleted-0001", "obj"),
                   ("enclosure-0000", "3mf"), ("smallarc-0000", "3mf"), ("mixed-0001", "3mf")):
        for p in plan:
            if p["id"] == cid:
                p["fmt"] = f
    for p in plan:
        if p["cat"] == "polygon":
            p["preset"] = "cad-fine"
    return plan


# ------------------------------------------------------------------ one case
def build_case(spec, attempt):
    seed = spec["seed"] + 7919 * attempt
    rng = random.Random(seed)
    part, meta = spec["build"](rng)
    shape = part.wrapped if hasattr(part, "wrapped") else part
    shape = transform(shape, rng, spec["rotate"], spec["far"])
    lo, hi = M.bbox_info(shape)
    extent = float((hi - lo).max())
    diag = float(np.linalg.norm(hi - lo))
    truth = M.truth_record(shape)
    chain = [spec["preset"]] + [n for n in M.COARSER if n != spec["preset"]]
    for name in chain:  # coarsen until the triangle budget is met
        preset = M.resolve_preset(name, extent)
        V, T, F = M.tessellate(shape, preset)
        if len(T) <= MAX_TRI:
            break
    defect = None
    skip = np.zeros(len(T), bool)
    expect_closed = True
    if spec["defect"]:
        kind, h, count = spec["defect"]
        m = Mut(V, T, F)
        if kind in ("needle", "spike"):
            defect = inject_needles(m, truth, rng, count, h, kind, min_edge=0.7)
            if defect["count"] == 0:
                raise RuntimeError("no injection site")
        elif kind == "flipped":
            defect = inject_flip(m, rng, count)
            expect_closed = False
        else:
            defect = inject_holes(m, rng, count)
            expect_closed = False
        V, T, F, skip = m.arrays()
    return dict(seed=seed, shape=shape, truth=truth, V=V, T=T, F=F, skip=skip, preset=preset, defect=defect,
                expect_closed=expect_closed, extent=extent, diag=diag, meta=meta)


def write_case(spec, b, out_root):
    d = os.path.join(out_root, spec["id"])
    os.makedirs(d, exist_ok=True)
    fmt = spec["fmt"]
    mesh_path = os.path.join(d, "mesh." + fmt)
    V, T = b["V"], b["T"]
    used = np.unique(T.reshape(-1))  # a removed triangle can orphan a vertex
    remap = -np.ones(len(V), np.int64)
    remap[used] = np.arange(len(used))
    V2, T2 = V[used], remap[T]
    {"stl": M.write_stl, "obj": M.write_obj, "3mf": M.write_3mf}[fmt](mesh_path, V2, T2)
    rv, rt = {"stl": M.read_stl, "obj": M.read_obj, "3mf": M.read_3mf}[fmt](mesh_path)
    topo = M.mesh_topology(rv, rt)
    if b["expect_closed"]:
        if not (topo["closed"] and topo["manifold"]):
            raise RuntimeError(f"read-back mesh not closed/manifold: {topo}")
        if len(rt) != len(T2):
            raise RuntimeError("read-back triangle count differs")
    br = M.copy_shape(b["shape"])
    BRepTools.Clean_s(br)
    BRepTools.Write_s(br, os.path.join(d, "truth.brep"))
    with open(os.path.join(d, "truth.json"), "w") as f:
        json.dump(b["truth"], f, indent=1)
    case = {"id": spec["id"], "kind": "A", "category": spec["cat"], "format": fmt, "seed": b["seed"],
            "preset": b["preset"], "ntri": int(len(T2)), "bbox_diag": b["diag"], "source": "generated",
            "licence": "CC0", "author": "sindri mesh_eval gen_kind_a", "sha256": M.sha256_file(mesh_path),
            "generator_version": GENERATOR_VERSION, "features": b["meta"].get("features", []),
            "rotated": bool(spec["rotate"]), "far_from_origin": bool(spec["far"]),
            "max_abs_coord": float(np.abs(V2).max()), "topology": topo}
    for k in ("n_gon", "radius", "arcs", "word"):
        if k in b["meta"]:
            case[k] = b["meta"][k]
    if b["defect"]:
        dd = dict(b["defect"])
        if dd["type"] in ("needle", "spike"):
            alt = needle_altitudes(V, T)[b["skip"]]
            dd["realised_min_altitude_f32"] = float(alt.min())
            dd["realised_zero_area_f32"] = int((alt == 0).sum())
            dd["realised_needle_tris_under_1e-5"] = int((alt < 1e-5).sum())
        case["defect"] = dd
    return case


def run_case(spec, out_root, retries=6):
    last = None
    for attempt in range(retries):
        try:
            t0 = time.time()
            b = build_case(spec, attempt)
            ok, rep = M.admit(b["shape"], b["truth"], b["V"], b["T"], b["F"], b["preset"], b["expect_closed"],
                              b["skip"], b["extent"])
            if not ok:
                last = f"admission failed (attempt {attempt}): " + json.dumps(rep)
                continue
            case = write_case(spec, b, out_root)
            case["admission"] = rep
            case["truth_counts"] = b["truth"]["counts"]
            with open(os.path.join(out_root, spec["id"], "case.json"), "w") as f:
                json.dump(case, f, indent=1)
            case["_secs"] = time.time() - t0
            case["_attempts"] = attempt + 1
            return case, None
        except Exception as e:  # noqa: BLE001
            last = f"attempt {attempt}: {e!r}\n" + traceback.format_exc(limit=3)
    return None, last


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--set", default="smoke", choices=["smoke"])
    ap.add_argument("--out", required=True)
    ap.add_argument("--only", default=None, help="substring filter on case id")
    a = ap.parse_args()
    out = os.path.expanduser(a.out)
    os.makedirs(out, exist_ok=True)
    t0 = time.time()
    cases, fails = [], []
    for spec in make_plan():
        if a.only and a.only not in spec["id"]:
            continue
        case, err = run_case(spec, out)
        if case is None:
            fails.append((spec["id"], err))
            print(f"FAIL {spec['id']}: {err}", file=sys.stderr)
            continue
        cases.append(case)
        adm = case["admission"]
        print(f"ok  {case['id']:16s} {case['format']:3s} {case['preset']['name']:17s} tri={case['ntri']:6d} "
              f"vdist={adm['vertex_dist_max']:.1e} sag/chord={adm['sag_over_chord']:.2f} "
              f"faces={sum(case['truth_counts'].values()):3d} {case['_secs']:.1f}s tries={case['_attempts']}",
              flush=True)
    secs = time.time() - t0
    with open(os.path.join(out, "index.json"), "w") as f:
        json.dump({"set": a.set, "generator_version": GENERATOR_VERSION, "ids": [c["id"] for c in cases],
                   "failed": [x[0] for x in fails]}, f, indent=1)
    cats = {}
    for c in cases:
        cats.setdefault(c["category"], []).append(c["ntri"])
    print("\ncategory        n   tri min..max")
    for k, v in cats.items():
        print(f"{k:14s} {len(v):2d}   {min(v)}..{max(v)}")
    allt = [c["ntri"] for c in cases]
    print(f"total {len(cases)} cases, {len(fails)} failed, tri {min(allt)}..{max(allt)}, {secs:.0f}s")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
