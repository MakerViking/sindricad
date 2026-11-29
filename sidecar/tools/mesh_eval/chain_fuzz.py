#!/usr/bin/env python
"""Random edit CHAINS through the product, with the invariants a single edit cannot show.

    python -I tools/mesh_eval/chain_fuzz.py --out OUT [--prep-from BATTERY_OUT ...] [--case DIR ...]
        [--stl FILE ...] [--native-box] [--mode imported|native|both] [--chains 75] [--len 8]
        [--seed 0] [--jobs 2] [--cap 240] [--mem-gb 8] [--only SUBSTR] [--families a,b] [--resume]
        [--no-fresh-cold] [--cold step|off] [--threads 4]
    python tools/mesh_eval/chain_fuzz.py --summarise OUT [--md] [--json]
    python -I tools/mesh_eval/chain_fuzz.py --repro OUT CHAIN_ID [--step N] [--dump DOC.json]

Run it with the sidecar venv python from the `sidecar` directory. The edit battery
(edit_battery.py) runs each edit ONCE on the fresh body; this runs CHAINS of K of them, the way a
user does, through the warm path the app takes: `builder.rebuild_cached` with one feature group
appended per step, in one capped subprocess per chain (`prlimit --as`, killed at --cap seconds).

Bodies to start from ("preps"):
  --prep-from DIR   a battery output dir (its <variant>/prep.json files and DIR/blobs); the import
                    payload is the one the battery made, so re-prep when the importer changed;
  --case DIR        a corpus case: the battery's own prep subprocess runs into OUT/preps/ (imported
                    from the mesh and/or native from truth.brep, per --mode);
  --stl FILE        any STL (symlinked into OUT/stl/, never copied), imported;
  --native-box      a sketched-and-extruded 40x30x20 box (no import; the self-test uses it).

Each chain: chain i of N runs on variant i mod V with the seed `seed*1000003 + i`. At every step
the user's targets are RE-PICKED on the current biggest body with the battery's own picker
(3 largest planar faces, longest sharp edge, bbox), the battery's edit vocabulary is built from
them, and the seeded RNG draws a family (Press/Pull +1 / -0.5, offset face, thicken, sketch
join / cut, hole, shell, fillet, chamfer, split, move, mirror; at most one split and one
mirror per chain) and then one edit of it. A refused edit is dropped from the document (the
user deletes the red feature), so later steps stay comparable. Same seed + same product = same
chain; `--repro` replays the RECORDED features, so it stays exact after a product change.

After EVERY step it records: the step's error text, every body's BRepCheck validity (whole body),
solids, shells, faces, max vertex and edge tolerance, volume (GProp and a fine tessellation),
the battery's expected-effect and magnitude oracles, seconds; and checks the inputs:
  - the bodies the step started from are unchanged after it (tolerances and a geometry hash of
    the BRep text, triangulations and TShape flags excluded): a step must not edit its input;
  - a refused step returns every body bit-identical to before;
  - `builder.rebuild` (cold, no resume) of the same document gives the same bodies as the warm
    resume (ids, counts, GProp volume, bbox, geometry hash), and at the end of the chain a FRESH
    process rebuilds the final document cold and compares again (--no-fresh-cold skips it).

Flags (one step can carry several): silent_invalid (all valid and solid before, an invalid,
shell-only or empty body after, with no error), tol_growth (max tolerance x10 AND over 1e-3 mm),
input_mutated, refused_changed (a refused step changed a body), warm_ne_cold, crash (the worker
died or the product raised), timeout (killed at --cap; the step is the one that STARTED last),
oracle_miss (the effect or the magnitude oracle failed on a valid result), harness (this tool
failed; not a product finding).

Output: OUT/chains/<chain>.jsonl (one line per step, plus START lines), OUT/chains.jsonl (all of
them in chain order), OUT/run.json (the config), OUT/logs/. Untrusted inputs (kind B) are only
parsed by the product; every subprocess runs `python -I`.
"""
import argparse
import hashlib
import io
import json
import math
import os
import random
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
SIDECAR = os.path.dirname(os.path.dirname(HERE))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import edit_battery as eb  # noqa: E402  (stdlib-only at import time)

FLAGS = ("crash", "timeout", "silent_invalid", "input_mutated", "refused_changed", "warm_ne_cold",
         "tol_growth", "oracle_miss", "harness")
FAMILY_MAX = {"split": 1, "mirror": 1}
TOL_RATIO, TOL_ABS = 10.0, 1e-3


def family(name):
    for pre, fam in (("pp+", "pp+"), ("pp-", "pp-"), ("offset", "offset"), ("thicken", "thicken"),
                     ("sketch-rect-join", "sketch-join"), ("sketch-rect-cut", "sketch-cut"),
                     ("hole", "hole"), ("shell", "shell"), ("fillet", "fillet"), ("chamfer", "chamfer"),
                     ("split", "split"), ("move", "move"), ("mirror", "mirror")):
        if name.startswith(pre):
            return fam
    return name


ALL_FAMILIES = ("pp+", "pp-", "offset", "thicken", "sketch-join", "sketch-cut", "hole", "shell",
                "fillet", "chamfer", "split", "move", "mirror")


# ---------------------------------------------------------------- worker side: measuring

def _text_hash(w):
    """Hash of the BRep text without triangulations: changes on ANY edit of the shared TShapes,
    including a pcurve appended to an edge for a face of another shape (BOP's default,
    non-destructive off), which changes no geometry the shape itself uses."""
    from OCP.BRepTools import BRepTools
    from OCP.TopTools import TopTools_FormatVersion
    buf = io.BytesIO()
    BRepTools.Write_s(w, buf, False, False, TopTools_FormatVersion.TopTools_FormatVersion_VERSION_1)
    return hashlib.sha1(buf.getvalue()).hexdigest()[:16]


def _geom_hash(w, tols_out=None):
    """Hash of the geometry the shape itself uses: every vertex point, every edge (its 3D curve
    at 3 parameters, its range, degenerate), every face (orientation, its surface at the middle
    of its UV box) and every edge's pcurve ON ITS OWN FACES. A replaced pcurve or a moved vertex
    changes it; a pcurve added for a foreign face does not. Tolerances are NOT in it: they go to
    `tols_out` (a list), per element in map order, for `input_change`."""
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Curve2d, BRepAdaptor_Surface
    from OCP.BRepTools import BRepTools
    from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_VERTEX
    from OCP.TopExp import TopExp, TopExp_Explorer
    from OCP.TopTools import TopTools_IndexedMapOfShape
    from OCP.TopoDS import TopoDS
    h = hashlib.sha1()
    put = lambda *xs: h.update(("|".join(repr(round(float(x), 12)) for x in xs) + ";").encode())  # noqa: E731

    def mp(kind):
        m = TopTools_IndexedMapOfShape()
        TopExp.MapShapes_s(w, kind, m)
        return m
    vm, em, fm = mp(TopAbs_VERTEX), mp(TopAbs_EDGE), mp(TopAbs_FACE)
    tl = tols_out if tols_out is not None else []
    for i in range(1, vm.Extent() + 1):
        v = TopoDS.Vertex_s(vm.FindKey(i))
        p = BRep_Tool.Pnt_s(v)
        put(p.X(), p.Y(), p.Z())
        tl.append(BRep_Tool.Tolerance_s(v))
    for i in range(1, em.Extent() + 1):
        e = TopoDS.Edge_s(em.FindKey(i))
        put(BRep_Tool.Degenerated_s(e))
        tl.append(BRep_Tool.Tolerance_s(e))
        if BRep_Tool.Degenerated_s(e):
            continue
        try:
            c = BRepAdaptor_Curve(e)
        except Exception:  # noqa: BLE001  (no 3D curve)
            put(-1)
            continue
        a, b = c.FirstParameter(), c.LastParameter()
        put(a, b)
        for t in (a, 0.5 * (a + b), b):
            q = c.Value(t)
            put(q.X(), q.Y(), q.Z())
    for i in range(1, fm.Extent() + 1):
        f = TopoDS.Face_s(fm.FindKey(i))
        put(int(f.Orientation()))
        tl.append(BRep_Tool.Tolerance_s(f))
        u0, u1, v0, v1 = BRepTools.UVBounds_s(f)
        q = BRepAdaptor_Surface(f).Value(0.5 * (u0 + u1), 0.5 * (v0 + v1))
        put(u0, u1, v0, v1, q.X(), q.Y(), q.Z())
        ex = TopExp_Explorer(f, TopAbs_EDGE)
        while ex.More():
            e = TopoDS.Edge_s(ex.Current())
            ex.Next()
            try:
                pc = BRepAdaptor_Curve2d(e, f)
            except Exception:  # noqa: BLE001  (no pcurve on this face)
                put(-2)
                continue
            a, b = pc.FirstParameter(), pc.LastParameter()
            q2 = pc.Value(0.5 * (a + b))
            put(a, b, q2.X(), q2.Y())
    return h.hexdigest()[:16]


# An in-place tolerance change on a step's INPUT is flagged when one element grows by more than
# both of these; below them it is OCCT's boolean nudging its arguments (measured: 0.0029646 ->
# 0.0029647 on 84 vertices of an imported enclosure, 1e-7 -> 1.00000007e-7 on a box) and only
# counted as info.
INPUT_TOL_ABS, INPUT_TOL_REL = 1e-6, 0.01


def input_change(fp0, fp1):
    """(flag reason or None, info or None) between two fingerprints of the SAME held shape."""
    if fp1["geom"] != fp0["geom"]:
        return "geometry changed (points, curves, ranges or own pcurves)", None
    t0, t1 = fp0["tols"], fp1["tols"]
    if len(t0) != len(t1):
        return "element count changed", None
    grown = [(a, b) for a, b in zip(t0, t1) if b - a > INPUT_TOL_ABS and b - a > INPUT_TOL_REL * a]
    if grown:
        a, b = max(grown, key=lambda ab: ab[1] - ab[0])
        return "tolerance raised in place on %d elements (worst %.4g -> %.4g; max tolV %.4g -> %.4g)" % (
            len(grown), a, b, fp0["tolV"], fp1["tolV"]), None
    nudged = sum(1 for a, b in zip(t0, t1) if a != b)
    if nudged:
        return None, "tolerance nudged on %d elements" % nudged
    if fp1["hash"] != fp0["hash"]:
        return None, "representations added"
    return None, None


def _tols(w):
    from OCP.ShapeAnalysis import ShapeAnalysis_ShapeTolerance
    from OCP.TopAbs import TopAbs_EDGE, TopAbs_VERTEX
    sat = ShapeAnalysis_ShapeTolerance()
    return float(sat.Tolerance(w, 1, TopAbs_VERTEX)), float(sat.Tolerance(w, 1, TopAbs_EDGE))


def _count(w, kind):
    from OCP.TopExp import TopExp
    from OCP.TopTools import TopTools_IndexedMapOfShape
    m = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(w, kind, m)
    return m.Extent()


class Meter:
    """Per-body measurements, cached on the full BRep hash plus tolerances (a body an edit did
    not touch is not re-measured)."""

    def __init__(self):
        self.cache = {}

    def fingerprint(self, sh):
        w = sh.wrapped
        tl = []
        h, g = _text_hash(w), _geom_hash(w, tl)
        tv, te = _tols(w)
        return {"hash": h, "geom": g, "tolV": tv, "tolE": te, "tols": tl}

    def body(self, b):
        from OCP.BRepCheck import BRepCheck_Analyzer
        from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_SHELL, TopAbs_SOLID, TopAbs_VERTEX
        sh = b.get("shape")
        if sh is None:
            return {"id": b.get("id"), "shape": None, "mesh": bool(b.get("mesh"))}
        fp = self.fingerprint(sh)
        key = (fp["hash"], fp["tolV"], fp["tolE"])
        hit = self.cache.get(key)
        if hit is not None:
            return dict(hit, id=b.get("id"))
        w = sh.wrapped
        r = {"id": b.get("id"), **{k: v for k, v in fp.items() if k != "tols"}}
        r["faces"] = _count(w, TopAbs_FACE)
        r["edges"] = _count(w, TopAbs_EDGE)
        r["vertices"] = _count(w, TopAbs_VERTEX)
        r["solids"] = _count(w, TopAbs_SOLID)
        r["shells"] = _count(w, TopAbs_SHELL)
        t0 = time.perf_counter()
        try:
            r["valid"] = bool(BRepCheck_Analyzer(w, True).IsValid())
        except Exception:  # noqa: BLE001
            r["valid"] = False
        r["valid_s"] = round(time.perf_counter() - t0, 3)
        try:
            r["volume_gprop"] = float(sh.volume)
        except Exception:  # noqa: BLE001
            r["volume_gprop"] = None
        try:
            r["volume_tess"] = eb._tess_volume(sh)
        except Exception:  # noqa: BLE001
            r["volume_tess"] = None
        r["volume"] = r["volume_tess"] if eb.VOLUME_ORACLE == "tess" else r["volume_gprop"]
        try:
            bb = sh.bounding_box()
            r["bbox"] = [eb._v(bb.min), eb._v(bb.max)]
        except Exception:  # noqa: BLE001
            r["bbox"] = None
        self.cache[key] = dict(r)
        return r

    def bodies(self, bodies):
        return [self.body(b) for b in bodies or []]


def _agg(stats):
    live = [s for s in stats if s.get("shape", True) is not None]
    return {"bodies": len(live), "faces": sum(s.get("faces", 0) for s in live),
            "solids": sum(s.get("solids", 0) for s in live), "shells": sum(s.get("shells", 0) for s in live),
            "valid": all(s.get("valid", False) for s in live),
            "solid": all(s.get("solids", 0) > 0 and (s.get("volume") or 0) > 0 for s in live),
            "tolV": max([s.get("tolV", 0.0) for s in live] or [0.0]),
            "tolE": max([s.get("tolE", 0.0) for s in live] or [0.0]),
            "vol_gprop": sum((s.get("volume_gprop") or 0) for s in live),
            "vol_tess": sum((s.get("volume_tess") or 0) for s in live)}


def _sig_diff(warm, cold):
    """Why two body lists differ (None when the same); the hash alone is reported apart."""
    wl = [s for s in warm if s.get("shape", True) is not None]
    cl = [s for s in cold if s.get("shape", True) is not None]
    if [s["id"] for s in wl] != [s["id"] for s in cl]:
        return "bodies %s warm vs %s cold" % ([s["id"] for s in wl], [s["id"] for s in cl]), False
    hash_same = True
    for a, b in zip(wl, cl):
        for k in ("faces", "edges", "vertices", "solids", "shells", "valid"):
            if a.get(k) != b.get(k):
                return "%s %s %s warm vs %s cold" % (a["id"], k, a.get(k), b.get(k)), False
        va, vb = a.get("volume_gprop") or 0.0, b.get("volume_gprop") or 0.0
        if abs(va - vb) > 1e-6 * max(1.0, abs(va)):
            return "%s volume %.9g warm vs %.9g cold" % (a["id"], va, vb), False
        if a.get("bbox") and b.get("bbox"):
            d = max(abs(x - y) for p, q in zip(a["bbox"], b["bbox"]) for x, y in zip(p, q))
            if d > 1e-6:
                return "%s bbox differs by %.3g" % (a["id"], d), False
        for k in ("tolV", "tolE"):
            ta, tb = a.get(k) or 0.0, b.get(k) or 0.0
            if abs(ta - tb) > INPUT_TOL_ABS and abs(ta - tb) > INPUT_TOL_REL * max(ta, tb):
                return "%s max %s %.4g warm vs %.4g cold" % (a["id"], k, ta, tb), False
        if a.get("geom") != b.get("geom"):
            hash_same = False
    return None, hash_same


def _target(bodies):
    live = [b for b in bodies or [] if b.get("shape") is not None]
    if not live:
        return None
    def vol(b):
        try:
            return abs(float(b["shape"].volume))
        except Exception:  # noqa: BLE001
            return 0.0
    return max(live, key=vol)


def _face_perimeter(shape, point, area):
    """Perimeter of the planar face the pick sits on (for the offset oracle's 2nd-order term)."""
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
    from OCP.gp import gp_Pnt
    v = BRepBuilderAPI_MakeVertex(gp_Pnt(*point)).Vertex()
    best = (1e30, None)
    for f in shape.faces():
        if abs(f.area - area) > 1e-6 * max(1.0, area):
            continue
        d = BRepExtrema_DistShapeShape(v, f.wrapped)
        if d.IsDone() and d.Value() < best[0]:
            best = (d.Value(), f)
    if best[1] is None:
        return None
    return sum(e.length for e in best[1].edges())


def _rename(features, step):
    txt = json.dumps(features)
    for f in features:
        txt = txt.replace('"%s"' % f["id"], '"c%d_%s"' % (step, f["id"]))
    return json.loads(txt)


def _draw(rng, edits, used, families):
    by = {}
    for n in sorted(edits):
        fam = family(n)
        if fam not in families:
            continue
        if fam in FAMILY_MAX and used.get(fam, 0) >= FAMILY_MAX[fam]:
            continue
        by.setdefault(fam, []).append(n)
    if not by:
        return None
    fam = rng.choice(sorted(by))
    return rng.choice(by[fam])


def _oracle_tol(spec, name, picks):
    """The magnitude oracle, widened for offset-type edits by the 2nd-order term d^2 x perimeter:
    a pushed face whose neighbours are not square to it (a chamfer, a draft from an earlier step)
    grows or shrinks as it moves, which area x d ignores."""
    o = dict(spec.get("oracle") or {})
    if "dV" in o and picks is not None:
        fam = family(name)
        idx = int(name.rsplit("_f", 1)[1]) if "_f" in name else None
        d = {"pp+": 1.0, "pp-": 0.5, "offset": 0.5, "thicken": 1.0}.get(fam)
        if d and idx is not None and idx < len(picks["faces"]) and picks["faces"][idx].get("perimeter"):
            o["dV_slack"] = d * d * picks["faces"][idx]["perimeter"]
    return o


def _magnitude(spec_oracle, base_stats, after):
    """eb._oracle's dV test with the slack above (eb's own 2% is kept as the floor)."""
    if "dV" not in spec_oracle:
        return True, None
    dv = sum((b.get("volume") or 0) for b in after) - sum((b.get("volume") or 0) for b in base_stats)
    want = float(spec_oracle["dV"])
    slack = max(0.02 * abs(want), spec_oracle.get("dV_slack", 0.0))
    if abs(dv - want) > slack:
        return False, "dV %.4g is not area x d = %.4g (slack %.3g)" % (dv, want, slack)
    return True, None


class Chain:
    """One chain in one process. `plan` is None (draw from the RNG) or a list of recorded steps
    ({"edit", "features", "expect", "oracle", "target"}) for --repro."""

    def __init__(self, prep, seed, length, emit, families=ALL_FAMILIES, cold="step", plan=None):
        self.prep, self.seed, self.length, self.emit = prep, seed, length, emit
        self.families, self.cold, self.plan = tuple(families), cold, plan
        self.meter = Meter()

    def run(self):
        import builder
        rng = random.Random(self.seed)
        feats = list(self.prep["base_features"])
        doc = lambda fs: {"parameters": {}, "features": fs}  # noqa: E731
        t0 = time.perf_counter()
        _p, errs, bodies = builder.rebuild_cached(doc(feats))
        base_s = time.perf_counter() - t0
        stats = self.meter.bodies(bodies)
        agg = _agg(stats)
        self.emit({"step": 0, "edit": "(base)", "s": round(base_s, 3), "errors": eb._errs(errs)[:3],
                   **agg, "per_body": stats})
        prev_bodies, prev_stats, prev_agg = bodies, stats, agg
        prev_err_ids = {e.get("feature_id") for e in eb._errs(errs)}
        used = {}
        n_steps = len(self.plan) if self.plan is not None else self.length
        for i in range(1, n_steps + 1):
            rec = {"step": i}
            picks = None
            try:
                if self.plan is not None:
                    st = self.plan[i - 1]
                    name, new, spec, tgt_id = st["edit"], st["features"], st, st.get("target")
                    oracle = st.get("oracle") or {}
                else:
                    tgt = _target(prev_bodies)
                    if tgt is None:
                        self.emit({"step": i, "edit": "(no body)", "flags": [], "end": "no body"})
                        return feats, prev_stats
                    t1 = time.perf_counter()
                    picks = eb._pick_targets(tgt["shape"], tgt["id"])
                    for p in picks["faces"]:
                        try:
                            p["perimeter"] = _face_perimeter(tgt["shape"], p["point"], p["area"])
                        except Exception:  # noqa: BLE001
                            p["perimeter"] = None
                    rec["pick_s"] = round(time.perf_counter() - t1, 3)
                    edits = eb._edits_for(picks)
                    name = _draw(rng, edits, used, self.families)
                    if name is None:
                        self.emit({"step": i, "edit": "(nothing to draw)", "flags": [], "end": "no edit"})
                        return feats, prev_stats
                    spec = edits[name]
                    new = _rename(spec["features"], i)
                    tgt_id = tgt["id"]
                    oracle = _oracle_tol(spec, name, picks)
                    fam = family(name)
                    used[fam] = used.get(fam, 0) + 1
            except Exception as e:  # noqa: BLE001
                import traceback
                self.emit({"step": i, "edit": "(pick)", "flags": ["harness"],
                           "reason": "%s: %s" % (type(e).__name__, e), "trace": traceback.format_exc()[-1200:]})
                return feats, prev_stats
            rec.update(edit=name, family=family(name), target=tgt_id)
            self.emit({"step": i, "edit": name, "start": True, "target": tgt_id, "expect": spec["expect"],
                       "oracle": oracle, "features": new})
            # the fingerprints of the bodies this step starts from, re-taken now (an earlier
            # step's measurement could be stale only if THAT step mutated them, which it flags)
            held = [(b.get("id"), b["shape"], self.meter.fingerprint(b["shape"]))
                    for b in prev_bodies if b.get("shape") is not None]
            ids = {f["id"] for f in new}
            full = feats + new
            diag = []
            t1 = time.perf_counter()
            try:
                _p, errs, bodies = builder.rebuild_cached(doc(full), diagnostics=diag)
            except BaseException as e:  # noqa: BLE001
                import traceback
                rec.update(s=round(time.perf_counter() - t1, 3), flags=["crash"],
                           reason="rebuild_cached raised %s: %s" % (type(e).__name__, str(e)[:300]),
                           trace=traceback.format_exc()[-1500:])
                self.emit(rec)
                return feats, prev_stats
            rec["s"] = round(time.perf_counter() - t1, 3)
            rec["diagnostics"] = len(diag)
            errs = eb._errs(errs)
            mine = [e for e in errs if e.get("feature_id") in ids]
            other_new = [e for e in errs if e.get("feature_id") not in ids and e.get("feature_id") not in prev_err_ids]
            rec["err"] = [(e.get("message") or "")[:240] for e in mine][:2]
            if other_new:
                rec["other_errors"] = [(e.get("feature_id"), (e.get("message") or "")[:160]) for e in other_new][:3]
            flags, why = [], {}
            try:
                t2 = time.perf_counter()
                stats = self.meter.bodies(bodies)
                agg = _agg(stats)
                rec["measure_s"] = round(time.perf_counter() - t2, 3)
                rec.update(agg)
                rec["per_body"] = [{k: s.get(k) for k in ("id", "faces", "solids", "shells", "valid", "tolV",
                                                          "tolE", "volume_gprop", "volume_tess", "geom")}
                                   for s in stats]
                # input invariant: what this step started from is unchanged
                changed = []
                for bid, sh, fp0 in held:
                    bad, info = input_change(fp0, self.meter.fingerprint(sh))
                    if bad:
                        changed.append("%s: %s" % (bid, bad))
                    elif info == "representations added":
                        rec.setdefault("input_reps_added", []).append(bid)
                    elif info:
                        rec.setdefault("input_tol_nudged", []).append("%s: %s" % (bid, info))
                if changed:
                    flags.append("input_mutated")
                    why["input_mutated"] = "; ".join(changed)[:400]
                if mine:
                    rec["verdict"] = "E"
                    # same body list, same geometry, max tolerances within the input thresholds
                    # (a refused Shell measured 1e-7 -> 1.0000000000000002e-7: noise, not a change)
                    d, _same = _sig_diff(prev_stats, stats)
                    moved = [s.get("id") for s, t in zip(prev_stats, stats) if s.get("geom") != t.get("geom")]
                    if d or moved:
                        flags.append("refused_changed")
                        why["refused_changed"] = d or "geometry of %s changed" % ", ".join(map(str, moved))
                else:
                    if prev_agg["valid"] and prev_agg["solid"] and not (agg["valid"] and agg["solid"]):
                        flags.append("silent_invalid")
                        bad = [s["id"] for s in stats if s.get("shape", True) is not None and not (
                            s.get("valid") and s.get("solids", 0) > 0 and (s.get("volume") or 0) > 0)]
                        why["silent_invalid"] = "invalid/no solid: %s" % ", ".join(
                            "%s(valid %s solids %s vol %.4g)" % (s["id"], s.get("valid"), s.get("solids"),
                                                                 s.get("volume") or 0)
                            for s in stats if s.get("id") in bad)
                    for k in ("tolV", "tolE"):
                        if agg[k] > TOL_ABS and agg[k] > TOL_RATIO * max(prev_agg[k], 1e-12):
                            if "tol_growth" not in flags:
                                flags.append("tol_growth")
                            why["tol_growth"] = (why.get("tol_growth", "") + " %s %.3g->%.3g" % (
                                k, prev_agg[k], agg[k])).strip()
                    if "silent_invalid" not in flags:
                        ok, reason = eb._check(spec["expect"], prev_stats, stats, tgt_id)
                        if ok:
                            ok, reason = _magnitude(oracle, prev_stats, stats)
                        if ok:
                            o2 = {k: v for k, v in oracle.items() if k not in ("dV", "dV_slack")}
                            ok, reason = eb._oracle({"oracle": o2}, prev_bodies, bodies, prev_stats, stats, tgt_id)
                        if not ok:
                            flags.append("oracle_miss")
                            why["oracle_miss"] = reason
                    rec["verdict"] = "F" if flags else "P"
                    rec["dV"] = agg["vol_tess"] - prev_agg["vol_tess"]
                # cold rebuild of the same document, in this process, no resume
                if self.cold == "step":
                    t2 = time.perf_counter()
                    _cp, _ce, cbodies = builder.rebuild(doc(full))
                    cstats = self.meter.bodies(cbodies)
                    rec["cold_s"] = round(time.perf_counter() - t2, 3)
                    d, hash_same = _sig_diff(stats, cstats)
                    if d:
                        flags.append("warm_ne_cold")
                        why["warm_ne_cold"] = d
                    elif not hash_same:
                        rec["cold_hash_differs"] = True
            except Exception as e:  # noqa: BLE001
                import traceback
                flags.append("harness")
                why["harness"] = "%s: %s" % (type(e).__name__, e)
                rec["trace"] = traceback.format_exc()[-1200:]
            rec["flags"] = flags
            rec["why"] = why
            self.emit(rec)
            if mine:
                continue  # dropped: the next step resumes from the unchanged prefix
            feats = full
            prev_bodies, prev_stats, prev_agg = bodies, stats, agg
            prev_err_ids = {e.get("feature_id") for e in errs}
        return feats, prev_stats


def _setup_product(threads):
    os.environ.setdefault("SINDRI_DISK_CACHE", "0")
    if threads:
        os.environ["VERXA_THREADS"] = str(threads)
    sys.path.insert(0, SIDECAR)
    os.chdir(SIDECAR)
    import occt_smp
    occt_smp.configure()


def worker_main(a):
    _setup_product(a.threads)
    prep = json.load(open(a.prep_json))
    path = a.jsonl
    base = {"chain": a.chain_id, "variant": a.variant, "seed": a.seed}

    def emit(r):
        with open(path, "a") as fh:
            fh.write(json.dumps(eb._jsonable({**base, **r})) + "\n")
            fh.flush()

    feats, last = Chain(prep, a.seed, a.length, emit, families=a.families.split(","), cold=a.cold).run()
    emit({"step": -1, "edit": "(done)", "done": True, "n_features": len(feats),
          "final": [{k: s.get(k) for k in ("id", "faces", "edges", "vertices", "solids", "shells", "valid",
                                           "volume_gprop", "bbox", "geom", "tolV", "tolE")} for s in last]})
    with open(a.jsonl + ".doc.json", "w") as fh:
        json.dump({"parameters": {}, "features": feats}, fh)
    return 0


def cold_worker_main(a):
    """A fresh process: cold rebuild of the chain's final document; print the body signatures."""
    _setup_product(a.threads)
    import builder
    d = json.load(open(a.cold_doc))
    t0 = time.perf_counter()
    _p, _e, bodies = builder.rebuild(d)
    m = Meter()
    out = [{k: s.get(k) for k in ("id", "faces", "edges", "vertices", "solids", "shells", "valid",
                                  "volume_gprop", "bbox", "geom", "tolV", "tolE")} for s in m.bodies(bodies)]
    print("COLD_JSON " + json.dumps(eb._jsonable({"s": time.perf_counter() - t0, "bodies": out})), flush=True)
    return 0


# ---------------------------------------------------------------- parent side

def _variant_id(path):
    return os.path.basename(os.path.normpath(path))


def collect_preps(a, env):
    """[(variant, prep_json, blob_dir)] in a stable order."""
    out = []
    for d in a.prep_from:
        # a battery output dir (DIR/<variant>/prep.json, DIR/blobs) or an earlier chain_fuzz
        # run (DIR/preps/<variant>/prep.json, DIR/blobs)
        blob = os.path.join(os.path.abspath(d), "blobs")
        if os.path.isdir(os.path.join(d, "preps")):
            d = os.path.join(d, "preps")
        for v in sorted(os.listdir(d)):
            pj = os.path.join(d, v, "prep.json")
            if not os.path.isfile(pj):
                continue
            mode = v.split("~")[1] if "~" in v else ""
            if a.mode != "both" and mode and mode != a.mode:
                continue
            p = json.load(open(pj))
            if p.get("status") == "ok":
                out.append((v, os.path.abspath(pj), blob))
    cases = list(a.case)
    for stl in a.stl:
        sd = os.path.join(a.out, "stl", os.path.splitext(os.path.basename(stl))[0])
        os.makedirs(sd, exist_ok=True)
        link = os.path.join(sd, "mesh.stl")
        if not os.path.lexists(link):
            os.symlink(os.path.abspath(stl), link)
        cases.append(sd)
    blob = env["SINDRI_BLOB_DIR"]
    jobs = []
    for c in cases:
        has_mesh = any(os.path.exists(os.path.join(c, n)) for n in eb.MESH_NAMES)
        has_brep = any(os.path.exists(os.path.join(c, n)) for n in ("truth.brep", "result.brep"))
        if a.mode in ("imported", "both") and has_mesh:
            jobs.append((c, "imported"))
        if a.mode in ("native", "both") and has_brep:
            jobs.append((c, "native"))

    def prep_one(cm):
        c, mode = cm
        vid = "%s~%s" % (_variant_id(c), mode)
        vdir = os.path.join(a.out, "preps", vid)
        os.makedirs(vdir, exist_ok=True)
        pj = os.path.join(vdir, "prep.json")
        if os.path.exists(pj) and json.load(open(pj)).get("status") == "ok":
            return vid, pj
        t0 = time.time()
        rc, to = eb._run([sys.executable, "-I", os.path.join(HERE, "edit_battery.py"), "--prep", c,
                          "--mode", mode, "--out", vdir], os.path.join(vdir, "prep.log"), a.import_cap,
                         int(a.mem_gb * 1e9), env)
        st = json.load(open(pj)).get("status") if os.path.exists(pj) else None
        print("prep %-50s %s %.0fs%s" % (vid, st, time.time() - t0, " TIMEOUT" if to else ""), flush=True)
        return vid, pj

    with ThreadPoolExecutor(max_workers=max(1, a.jobs)) as ex:
        for vid, pj in ex.map(prep_one, jobs):
            if os.path.exists(pj) and json.load(open(pj)).get("status") == "ok":
                out.append((vid, os.path.abspath(pj), blob))
    if a.native_box:
        vdir = os.path.join(a.out, "preps", "box~native")
        os.makedirs(vdir, exist_ok=True)
        pj = os.path.join(vdir, "prep.json")
        eb._write_json(pj, {"status": "ok", "mode": "native", "base_features": [
            {"id": "b1", "type": "sketch", "plane": "XY",
             "entities": [{"type": "rectangle", "width": 40, "height": 30, "x": 0, "y": 0}]},
            {"id": "b2", "type": "extrude", "sketch": "b1", "distance": 20, "operation": "new"}]})
        out.append(("box~native", os.path.abspath(pj), blob))
    if a.only:
        out = [o for o in out if a.only in o[0]]
    return out


def _last_start(path):
    """The step a dead worker was on: the last START with no result line (else the last START)."""
    starts, done = {}, set()
    if os.path.exists(path):
        for l in open(path):
            try:
                r = json.loads(l)
            except ValueError:
                continue
            if r.get("start"):
                starts[r["step"]] = r
            elif isinstance(r.get("step"), int):
                done.add(r["step"])
    open_ = [k for k in starts if k not in done]
    if open_:
        return starts[max(open_)]
    return starts[max(starts)] if starts else None


def run_chain(a, env, idx, variant, prep_json, blob):
    cid = "c%03d" % idx
    seed = a.seed * 1000003 + idx
    path = os.path.join(a.out, "chains", cid + ".jsonl")
    if a.resume and os.path.exists(path):
        if any(json.loads(l).get("final_record") for l in open(path) if l.strip()):
            return
    if os.path.exists(path):
        os.remove(path)
    e = dict(env, SINDRI_BLOB_DIR=blob)
    log = os.path.join(a.out, "logs", cid + ".log")
    argv = [sys.executable, "-I", os.path.abspath(__file__), "--worker", "--prep-json", prep_json,
            "--jsonl", path, "--chain-id", cid, "--variant", variant, "--seed-n", str(seed),
            "--len", str(a.len), "--families", ",".join(a.families), "--cold", a.cold,
            "--threads", str(a.threads)]
    t0 = time.time()
    rc, to = eb._run(argv, log, a.cap, int(a.mem_gb * 1e9), e)
    wall = time.time() - t0
    base = {"chain": cid, "variant": variant, "seed": seed}

    def add(r):
        with open(path, "a") as fh:
            fh.write(json.dumps(eb._jsonable({**base, **r})) + "\n")

    done = os.path.exists(path) and any(json.loads(l).get("done") for l in open(path) if l.strip())
    if to or not done:
        st = _last_start(path)
        tail = eb._tail(log)
        # rc 1 with a Python traceback that is not a MemoryError is this tool's own bug (the
        # product's exceptions inside a rebuild are caught and flagged as crash in-line)
        kind = ("timeout" if to else "harness" if rc == 1 and "Traceback" in tail and "MemoryError" not in tail
                else "crash")
        add({"step": (st or {}).get("step", 0), "edit": (st or {}).get("edit", "(base)"), "flags": [kind],
             "why": {kind: ("killed at %.0f s" % a.cap) if to else
                     "rc=%s: %s" % (rc, " ".join(tail.splitlines()[-3:])[-300:])}, "worker": True})
    elif a.fresh_cold:
        doc = path + ".doc.json"
        try:
            out = subprocess.run(["prlimit", "--as=%d" % int(a.mem_gb * 1e9), sys.executable, "-I",
                              os.path.abspath(__file__), "--cold-worker", "--cold-doc", doc,
                              "--threads", str(a.threads)], cwd=SIDECAR, env=e, capture_output=True,
                             text=True, timeout=a.cap)
        except subprocess.TimeoutExpired:
            out = subprocess.CompletedProcess([], "timeout", "", "fresh cold rebuild timed out")
        got = next((l[10:] for l in out.stdout.splitlines() if l.startswith("COLD_JSON ")), None)
        final = next(json.loads(l) for l in open(path) if l.strip() and json.loads(l).get("done"))["final"]
        if got is None:
            add({"step": -3, "edit": "(fresh cold)", "flags": ["crash"],
                 "why": {"crash": "fresh cold rebuild rc=%s %s" % (out.returncode, out.stderr[-300:])}})
        else:
            cold = json.loads(got)
            d, hash_same = _sig_diff(final, cold["bodies"])
            add({"step": -3, "edit": "(fresh cold)", "s": round(cold["s"], 3),
                 "flags": ["warm_ne_cold"] if d else [], "why": {"warm_ne_cold": d} if d else {},
                 "cold_hash_differs": (not hash_same) if not d else None})
    add({"step": -9, "edit": "(chain)", "final_record": True, "rc": rc, "timeout": to, "wall": round(wall, 1)})
    flagged = sorted({f for l in open(path) if l.strip() for f in json.loads(l).get("flags", [])})
    print("%s %-48s seed %-8d %6.1fs %s" % (cid, variant[:48], seed, wall, ",".join(flagged) or "ok"), flush=True)


def run_main(a):
    os.makedirs(os.path.join(a.out, "chains"), exist_ok=True)
    os.makedirs(os.path.join(a.out, "logs"), exist_ok=True)
    env = dict(os.environ, PYTHONHASHSEED="0", SINDRI_DISK_CACHE="0",
               SINDRI_BLOB_DIR=os.environ.get("SINDRI_BLOB_DIR") or os.path.join(os.path.abspath(a.out), "blobs"),
               OMP_NUM_THREADS=os.environ.get("OMP_NUM_THREADS", "1"))
    os.makedirs(env["SINDRI_BLOB_DIR"], exist_ok=True)
    preps = collect_preps(a, env)
    if not preps:
        print("no preps", file=sys.stderr)
        return 2
    eb._write_json(os.path.join(a.out, "run.json"), {
        "argv": sys.argv, "sidecar": SIDECAR, "chains": a.chains, "len": a.len, "seed": a.seed,
        "families": a.families, "cap": a.cap, "threads": a.threads, "cold": a.cold,
        "fresh_cold": a.fresh_cold, "preps": preps, "started": time.strftime("%Y-%m-%d %H:%M:%S")})
    t0 = time.time()
    work = [(i, *preps[i % len(preps)]) for i in range(a.chains)]
    with ThreadPoolExecutor(max_workers=max(1, a.jobs)) as ex:
        list(ex.map(lambda w: run_chain(a, env, *w), work))
    with open(os.path.join(a.out, "chains.jsonl"), "w") as out:
        for i in range(a.chains):
            p = os.path.join(a.out, "chains", "c%03d.jsonl" % i)
            if os.path.exists(p):
                out.write(open(p).read())
    print("done: %d chains in %.0f s -> %s" % (a.chains, time.time() - t0, os.path.join(a.out, "chains.jsonl")),
          flush=True)
    print(summary(load(a.out)))
    return 0


# ---------------------------------------------------------------- summary

def load(out):
    p = os.path.join(out, "chains.jsonl")
    if not os.path.exists(p):
        p = None
    rows = []
    paths = [p] if p else sorted(os.path.join(out, "chains", f) for f in os.listdir(os.path.join(out, "chains"))
                                 if f.endswith(".jsonl"))
    for path in paths:
        for l in open(path):
            if l.strip():
                rows.append(json.loads(l))
    return rows


def summarise_rows(rows):
    """The summary as a dict (the self-test asserts its shape)."""
    chains = {}
    for r in rows:
        chains.setdefault(r["chain"], []).append(r)
    steps = [r for r in rows if isinstance(r.get("step"), int) and r["step"] > 0 and not r.get("start")]
    steps += [r for r in rows if r.get("step") == -3 or (r.get("worker") and r.get("step", 0) <= 0)]
    flag_counts = {f: 0 for f in FLAGS}
    examples = {}
    for r in steps:
        for f in r.get("flags", []):
            flag_counts[f] = flag_counts.get(f, 0) + 1
            examples.setdefault(f, []).append({"chain": r["chain"], "variant": r["variant"], "step": r["step"],
                                               "edit": r.get("edit"), "why": (r.get("why") or {}).get(f)})
    verdicts = {}
    fam = {}
    for r in steps:
        if r.get("step", 0) <= 0:
            continue
        v = r.get("verdict") or ("C" if "crash" in r.get("flags", []) else "T" if "timeout" in r.get("flags", []) else "?")
        verdicts[v] = verdicts.get(v, 0) + 1
        f = fam.setdefault(r.get("family") or family(r.get("edit") or "?"), {"n": 0, "E": 0, "flagged": 0})
        f["n"] += 1
        f["E"] += v == "E"
        f["flagged"] += bool(r.get("flags"))
    modes = {}
    for cid, rs in chains.items():
        m = rs[0]["variant"].split("~")[1] if "~" in rs[0]["variant"] else "?"
        d = modes.setdefault(m, {"chains": 0, "flagged_chains": 0})
        d["chains"] += 1
        d["flagged_chains"] += any(r.get("flags") for r in rs)
    secs = sorted(r["s"] for r in steps if isinstance(r.get("s"), (int, float)) and r.get("step", 0) > 0)
    walls = sorted(r["wall"] for r in rows if r.get("final_record") and r.get("wall") is not None)
    return {"chains": len(chains), "steps": len([r for r in steps if r.get("step", 0) > 0]),
            "verdicts": verdicts, "flags": flag_counts,
            "flagged_chains": sum(any(r.get("flags") for r in rs) for rs in chains.values()),
            "families": fam, "modes": modes,
            "step_s": {"median": _q(secs, 0.5), "p90": _q(secs, 0.9), "max": secs[-1] if secs else None},
            "chain_wall_s": {"median": _q(walls, 0.5), "max": walls[-1] if walls else None,
                             "total": sum(walls)},
            "cold_hash_differs": sum(1 for r in rows if r.get("cold_hash_differs")),
            "input_reps_added": sum(1 for r in rows if r.get("input_reps_added")),
            "input_tol_nudged": sum(1 for r in rows if r.get("input_tol_nudged")),
            "examples": examples}


def _q(xs, p):
    try:
        from summarise import quantile
    except ImportError:  # pragma: no cover
        return xs[int((len(xs) - 1) * p)] if xs else None
    return quantile(xs, p)


def summary(rows, md=False, out=None):
    from summarise import fmt, table
    s = summarise_rows(rows)
    lines = ["chain fuzz: %d chains, %d steps, %d chains flagged" % (s["chains"], s["steps"], s["flagged_chains"]),
             "verdicts: " + ", ".join("%s %d" % kv for kv in sorted(s["verdicts"].items())) +
             "   (P pass, E refused in words, F flagged, C crash, T timeout)",
             "step seconds (warm): median %s, p90 %s, max %s; chain wall median %s, max %s, total %s" % (
                 fmt(s["step_s"]["median"]), fmt(s["step_s"]["p90"]), fmt(s["step_s"]["max"]),
                 fmt(s["chain_wall_s"]["median"]), fmt(s["chain_wall_s"]["max"]), fmt(s["chain_wall_s"]["total"])),
             ""]
    lines.append(table(["flag", "steps", "first example (chain step edit: why)"],
                       [[f, s["flags"][f], ("%s %s %s %s: %s" % (s["examples"][f][0]["chain"],
                                                                s["examples"][f][0]["variant"],
                                                                s["examples"][f][0]["step"],
                                                                s["examples"][f][0]["edit"],
                                                                str(s["examples"][f][0]["why"]).replace("\n", " ")[:110]))
                         if s["examples"].get(f) else "-"] for f in FLAGS], md))
    lines.append("")
    lines.append(table(["family", "steps", "refused", "flagged"],
                       [[k, v["n"], v["E"], v["flagged"]] for k, v in sorted(s["families"].items())], md))
    lines.append("")
    lines.append(table(["mode", "chains", "flagged"],
                       [[k, v["chains"], v["flagged_chains"]] for k, v in sorted(s["modes"].items())], md))
    lines.append("")
    lines.append("info: a cold rebuild matched on counts/volume/bbox but not on the geometry hash on %d steps; "
                 "a step appended representations (pcurves for its own new faces) to the edges of the body it "
                 "started from, geometry and tolerances unchanged, on %d steps; it nudged the input's "
                 "tolerances below the flag threshold (%g mm and %g%%) on %d steps" % (
                     s["cold_hash_differs"], s["input_reps_added"], INPUT_TOL_ABS, 100 * INPUT_TOL_REL,
                     s["input_tol_nudged"]))
    lines.append("")
    lines.append("flagged steps (repro: chain_fuzz.py --repro OUT CHAIN --step N):")
    for f in FLAGS:
        for e in s["examples"].get(f, [])[:12]:
            lines.append("  %-15s %s %-48s step %-3s %-20s %s" % (f, e["chain"], e["variant"][:48], e["step"],
                                                                (e["edit"] or "")[:20], str(e["why"]).replace("\n", " ")[:150]))
        if len(s["examples"].get(f, [])) > 12:
            lines.append("  %-15s ... %d more" % (f, len(s["examples"][f]) - 12))
    return "\n".join(lines)


# ---------------------------------------------------------------- repro

def repro_main(a):
    out, cid = a.repro
    rows = [r for r in load(out) if r.get("chain") == cid]
    if not rows:
        print("no chain %s in %s" % (cid, out))
        return 2
    cfg = json.load(open(os.path.join(out, "run.json")))
    variant = rows[0]["variant"]
    prep_json, blob = next((p, b) for v, p, b in cfg["preps"] if v == variant)
    starts = [r for r in rows if r.get("start")]
    if a.step:
        starts = [r for r in starts if r["step"] <= a.step]
    else:
        flagged = [r["step"] for r in rows if r.get("flags") and r.get("step", 0) > 0]
        if flagged:
            starts = [r for r in starts if r["step"] <= min(flagged)]
    results = {r["step"]: r for r in rows if not r.get("start") and r.get("step", 0) > 0}
    # replay only what the recorded chain KEPT: a refused step is replayed (it may be the subject)
    # but the steps after it build on the prefix without it, as in the run
    plan = [{"edit": r["edit"], "features": r["features"], "expect": r["expect"], "oracle": r.get("oracle") or {},
             "target": r.get("target")} for r in starts]
    os.environ["SINDRI_BLOB_DIR"] = blob
    os.environ["PYTHONHASHSEED"] = "0"
    _setup_product(a.threads or cfg.get("threads"))
    prep = json.load(open(prep_json))
    print("repro %s %s seed %s: %d steps; prep %s; SINDRI_BLOB_DIR=%s" % (
        cid, variant, rows[0]["seed"], len(plan), prep_json, blob))
    last = {}

    def emit(r):
        last.update(r)
        if r.get("start"):
            print("step %d %s on %s: features %s" % (r["step"], r["edit"], r.get("target"),
                                                    json.dumps(r["features"])[:300]))
            return
        was = results.get(r.get("step"), {})
        print("  -> %s s %s  err %s  bodies %s faces %s valid %s solid %s tolV %.3g tolE %.3g vol %.6g/%.6g  "
              "flags %s %s%s" % (r.get("verdict", "?"), r.get("s"), r.get("err"), r.get("bodies"), r.get("faces"),
                                 r.get("valid"), r.get("solid"), r.get("tolV") or 0, r.get("tolE") or 0,
                                 r.get("vol_gprop") or 0, r.get("vol_tess") or 0, r.get("flags"), r.get("why") or "",
                                 ("   [run had: %s]" % was.get("flags")) if was and was.get("flags") != r.get("flags")
                                 else ""))

    refused = set()
    _emit = emit

    def emit2(r):
        if r.get("verdict") == "E":
            refused.add(r["step"])
        _emit(r)

    Chain(prep, rows[0]["seed"], len(plan), emit2, cold=a.cold, plan=plan).run()
    if a.dump:
        # the document the last replayed step was built on: base + every step the replay KEPT
        # (refused ones were dropped, as in the run) + the last step itself
        doc_feats = list(prep["base_features"])
        for k, st in enumerate(plan, 1):
            if k == len(plan) or k not in refused:
                doc_feats += st["features"]
        with open(a.dump, "w") as fh:
            json.dump({"parameters": {}, "features": doc_feats}, fh, indent=1)
        print("wrote the document of step %d (%d features): %s" % (len(plan), len(doc_feats), a.dump))
    return 0


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if argv and argv[0] == "--summarise":
        md = "--md" in argv
        rows = load(argv[1])
        if "--json" in argv:
            print(json.dumps(summarise_rows(rows), indent=1))
        else:
            print(summary(rows, md))
        return 0
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out")
    ap.add_argument("--prep-from", action="append", default=[])
    ap.add_argument("--case", action="append", default=[])
    ap.add_argument("--stl", action="append", default=[])
    ap.add_argument("--native-box", action="store_true")
    ap.add_argument("--mode", default="both", choices=("imported", "native", "both"))
    ap.add_argument("--chains", type=int, default=75)
    ap.add_argument("--len", type=int, default=8)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--jobs", type=int, default=2)
    ap.add_argument("--cap", type=float, default=240.0, help="seconds per chain")
    ap.add_argument("--import-cap", type=float, default=900.0)
    ap.add_argument("--mem-gb", type=float, default=8.0)
    ap.add_argument("--threads", type=int, default=4, help="OCCT threads per worker (VERXA_THREADS)")
    ap.add_argument("--only")
    ap.add_argument("--families", default=",".join(ALL_FAMILIES))
    ap.add_argument("--cold", default="step", choices=("step", "off"))
    ap.add_argument("--no-fresh-cold", dest="fresh_cold", action="store_false")
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--repro", nargs=2, metavar=("OUT", "CHAIN"))
    ap.add_argument("--step", type=int)
    ap.add_argument("--dump")
    # worker plumbing
    ap.add_argument("--worker", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--cold-worker", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--cold-doc", help=argparse.SUPPRESS)
    ap.add_argument("--prep-json", help=argparse.SUPPRESS)
    ap.add_argument("--jsonl", help=argparse.SUPPRESS)
    ap.add_argument("--chain-id", help=argparse.SUPPRESS)
    ap.add_argument("--variant", help=argparse.SUPPRESS)
    ap.add_argument("--seed-n", type=int, help=argparse.SUPPRESS)
    a = ap.parse_args(argv)
    if a.worker:
        a.seed, a.length = a.seed_n, a.len
        return worker_main(a)
    if a.cold_worker:
        return cold_worker_main(a)
    if a.repro:
        return repro_main(a)
    if not a.out:
        ap.error("--out is required")
    a.out = os.path.abspath(a.out)
    # Each chain runs under `prlimit --as=<mem-gb>`. A process may LOWER its address-space
    # limit but never raise the hard limit, so when this tool itself already runs under a
    # smaller cap (e.g. `prlimit --as=7500000000`) a larger --mem-gb made every worker fail to
    # start ("failed to set the AS resource limit") and the run reported steps=0. Clamp.
    import resource
    hard = resource.getrlimit(resource.RLIMIT_AS)[1]
    if hard != resource.RLIM_INFINITY and a.mem_gb * 1e9 > hard:
        a.mem_gb = hard / 1e9
    a.families = [f for f in a.families.split(",") if f]
    bad = [f for f in a.families if f not in ALL_FAMILIES]
    if bad:
        ap.error("unknown families %s (known: %s)" % (bad, ",".join(ALL_FAMILIES)))
    if not (a.prep_from or a.case or a.stl or a.native_box):
        ap.error("give --prep-from, --case, --stl or --native-box")
    return run_main(a)


if __name__ == "__main__":
    sys.exit(main())
