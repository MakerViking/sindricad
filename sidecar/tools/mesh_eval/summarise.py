#!/usr/bin/env python
"""Summarise a mesh-eval run, or diff two runs for determinism.

    python tools/mesh_eval/summarise.py RUN_ID [--data-root DIR] [--md]
    python tools/mesh_eval/summarise.py --diff RUN_A RUN_B [--tol 1e-9]

RUN_ID is a directory name under <data-root>/runs/ or a path to a run directory. The summary prints
a per-category table (median / p90 of q, d_vert_max, r2m_max, import seconds; share of cases whose
result is valid and whose three Split probes all pass), the excess-faces-by-surface-class table, and
the rung distribution. Cases that crashed, timed out or produced no scoreable shape count as NOT
valid and NOT passing (the share denominators are all cases), but contribute no number to a median.

--diff exits 1 on any difference: status, rung, face-type multiset, or a face parameter (radius,
minor radius, semi-angle, area, bounding box) differing by more than --tol (default 1e-9).
Needs OCP only for --diff (it reads result.brep); the summary is pure stdlib.
"""
import argparse
import json
import os
import sys
from collections import Counter, defaultdict

DATA_ROOT = os.path.expanduser("~/.cache/sindri-mesh-corpus/v1")


def run_dir(run, data_root):
    return run if os.path.isdir(run) else os.path.join(data_root, "runs", run)


def load(run, data_root):
    path = os.path.join(run_dir(run, data_root), "results.jsonl")
    rows = {}
    with open(path) as fh:
        for l in fh:
            if l.strip():
                d = json.loads(l)
                rows[d["id"]] = d
    return rows


def quantile(xs, p):
    xs = sorted(x for x in xs if isinstance(x, (int, float)))
    if not xs:
        return None
    k = (len(xs) - 1) * p
    lo = int(k)
    hi = min(lo + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def fmt(x, digits=3):
    if x is None:
        return "-"
    if isinstance(x, float):
        if x != 0 and (abs(x) < 1e-3 or abs(x) >= 1e5):
            return "%.2e" % x
        return ("%." + str(digits) + "g") % x
    return str(x)


def table(header, rows, md=False):
    rows = [[str(c) for c in r] for r in rows]
    w = [max(len(h), *(len(r[i]) for r in rows)) if rows else len(h) for i, h in enumerate(header)]
    out = []
    if md:
        out.append("| " + " | ".join(header) + " |")
        out.append("|" + "|".join("---" for _ in header) + "|")
        out += ["| " + " | ".join(r) + " |" for r in rows]
    else:
        out.append("  ".join(h.ljust(w[i]) for i, h in enumerate(header)))
        out += ["  ".join(c.ljust(w[i]) for i, c in enumerate(r)) for r in rows]
    return "\n".join(out)


def is_valid(r):
    v = r.get("valid")
    if v is None:
        v = r.get("result_valid")
    return bool(v)


def pair(xs):
    return "%s / %s" % (fmt(quantile(xs, 0.5)), fmt(quantile(xs, 0.9)))


def summary(rows, md=False):
    cats = defaultdict(list)
    for r in rows.values():
        cats[r.get("category") or "?"].append(r)
    hdr = ["category", "n", "ok", "q med/p90", "d_vert_max med/p90", "r2m_max med/p90", "valid", "split", "import s med/p90"]
    body = []

    def line(name, rs):
        n = len(rs)
        g = lambda k: [r[k] for r in rs if isinstance(r.get(k), (int, float))]
        return [name, n, sum(1 for r in rs if r.get("status") == "ok"), pair(g("q")), pair(g("d_vert_max")),
                pair(g("r2m_max")), "%d/%d" % (sum(1 for r in rs if is_valid(r)), n),
                "%d/%d" % (sum(1 for r in rs if r.get("split_pass")), n), pair(g("import_s"))]

    for c in sorted(cats):
        body.append(line(c, cats[c]))
    body.append(line("ALL", list(rows.values())))
    out = ["## Per category", table(hdr, body, md)]

    # excess faces by surface class
    ex, exn, tot = Counter(), Counter(), 0
    for r in rows.values():
        e = r.get("excess_by_class")
        if isinstance(e, dict):
            tot += 1
            for k, v in e.items():
                if isinstance(v, (int, float)) and v:
                    ex[k] += v
                    exn[k] += 1
    out += ["", "## Excess faces by surface class (result faces beyond 1 per truth face; %d scored cases)" % tot]
    if ex:
        out.append(table(["class", "excess faces", "cases", "share"],
                         [[k, fmt(v), exn[k], "%.1f%%" % (100.0 * v / sum(ex.values()))] for k, v in ex.most_common()], md))
    else:
        out.append("(none: no scored case with truth, or score.py not run)")

    # rung distribution
    keys = Counter(r.get("rung_key") or ("(" + (r.get("status") or "?") + ")") for r in rows.values())
    out += ["", "## Rung distribution (payload-derived; the R0..R4 ladder arrives with M2)"]
    out.append(table(["rung", "cases", "share"],
                     [[k, v, "%.1f%%" % (100.0 * v / len(rows))] for k, v in keys.most_common()], md))
    st = Counter(r.get("status") for r in rows.values())
    out += ["", "## Status: " + ", ".join("%s %d" % kv for kv in sorted(st.items(), key=lambda kv: str(kv[0])))]
    pk = [r["peak_rss_mb"] for r in rows.values() if r.get("peak_rss_mb")]
    tt = [r["total_s"] for r in rows.values() if r.get("total_s")]
    out.append("Peak RSS MB med/p90/max: %s / %s / %s;  total s per case med/p90/sum: %s / %s / %s" % (
        fmt(quantile(pk, .5), 4), fmt(quantile(pk, .9), 4), fmt(max(pk) if pk else None, 4),
        fmt(quantile(tt, .5)), fmt(quantile(tt, .9)), fmt(sum(tt))))
    sc = [r["score_s"] for r in rows.values() if r.get("score_s")]
    if sc:
        out.append("Score s per case med/p90/max: %s / %s / %s" % (fmt(quantile(sc, .5)), fmt(quantile(sc, .9)), fmt(max(sc))))
    return "\n".join(out)


# ---------------------------------------------------------------- diff

def face_signature(brep_path):
    """Sorted per-face tuples (type, radius, minor, semi_angle, area, bbox...) from a result.brep."""
    from OCP.BRep import BRep_Builder
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.BRepBndLib import BRepBndLib
    from OCP.BRepGProp import BRepGProp
    from OCP.Bnd import Bnd_Box
    from OCP.GProp import GProp_GProps
    from OCP.GeomAbs import GeomAbs_Plane, GeomAbs_Cylinder, GeomAbs_Cone, GeomAbs_Sphere, GeomAbs_Torus
    from OCP.BRepTools import BRepTools
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS, TopoDS_Shape
    names = {GeomAbs_Plane: "plane", GeomAbs_Cylinder: "cylinder", GeomAbs_Cone: "cone",
             GeomAbs_Sphere: "sphere", GeomAbs_Torus: "torus"}
    s = TopoDS_Shape()
    if not BRepTools.Read_s(s, brep_path, BRep_Builder()):
        raise RuntimeError("cannot read " + brep_path)
    sig = []
    ex = TopExp_Explorer(s, TopAbs_FACE)
    while ex.More():
        f = TopoDS.Face_s(ex.Current())
        ad = BRepAdaptor_Surface(f)
        t = ad.GetType()
        radius = minor = semi = 0.0
        if t == GeomAbs_Cylinder:
            radius = ad.Cylinder().Radius()
        elif t == GeomAbs_Cone:
            semi = ad.Cone().SemiAngle()
            radius = ad.Cone().RefRadius()
        elif t == GeomAbs_Sphere:
            radius = ad.Sphere().Radius()
        elif t == GeomAbs_Torus:
            radius, minor = ad.Torus().MajorRadius(), ad.Torus().MinorRadius()
        g = GProp_GProps()
        BRepGProp.SurfaceProperties_s(f, g)
        b = Bnd_Box()
        BRepBndLib.Add_s(f, b)
        sig.append((names.get(t, "other"), radius, minor, semi, g.Mass()) + tuple(b.Get()))
        ex.Next()
    sig.sort(key=lambda r: (r[0],) + tuple(round(x, 5) for x in r[1:]))
    return sig


def diff(ra, rb, data_root, tol):
    A, B = load(ra, data_root), load(rb, data_root)
    bad = []
    for cid in sorted(set(A) | set(B)):
        if cid not in A or cid not in B:
            bad.append((cid, "only in %s" % (ra if cid in A else rb)))
            continue
        a, b = A[cid], B[cid]
        if a.get("status") != b.get("status"):
            bad.append((cid, "status %s vs %s" % (a.get("status"), b.get("status"))))
            continue
        if a.get("rung_key") != b.get("rung_key"):
            bad.append((cid, "rung %s vs %s" % (a.get("rung_key"), b.get("rung_key"))))
            continue
        pa, pb = a.get("result_brep"), b.get("result_brep")
        if bool(pa) != bool(pb):
            bad.append((cid, "result shape present in only one run"))
            continue
        if not pa:
            continue
        sa = face_signature(os.path.join(os.path.dirname(run_dir(ra, data_root)), pa))
        sb = face_signature(os.path.join(os.path.dirname(run_dir(rb, data_root)), pb))
        ta, tb = Counter(r[0] for r in sa), Counter(r[0] for r in sb)
        if ta != tb:
            bad.append((cid, "face-type multiset %s vs %s" % (dict(ta), dict(tb))))
            continue
        worst = 0.0
        for x, y in zip(sa, sb):
            worst = max(worst, max(abs(p - q) for p, q in zip(x[1:], y[1:])))
        if worst > tol:
            bad.append((cid, "face parameters differ by up to %.3g (> %g)" % (worst, tol)))
    n = len(set(A) | set(B))
    print("diff %s vs %s: %d cases, %d differ" % (ra, rb, n, len(bad)))
    for cid, why in bad:
        print("  DIFF %s: %s" % (cid, why))
    if not bad:
        print("  IDENTICAL: status, rung, face-type multisets, parameters within %g" % tol)
    return 1 if bad else 0


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("run", nargs="?")
    ap.add_argument("--diff", nargs=2, metavar=("RUN_A", "RUN_B"))
    ap.add_argument("--data-root", default=DATA_ROOT)
    ap.add_argument("--tol", type=float, default=1e-9)
    ap.add_argument("--md", action="store_true", help="markdown tables")
    a = ap.parse_args()
    if a.diff:
        return diff(a.diff[0], a.diff[1], a.data_root, a.tol)
    if not a.run:
        ap.error("RUN_ID or --diff RUN_A RUN_B")
    print(summary(load(a.run, a.data_root), a.md))
    return 0


if __name__ == "__main__":
    sys.exit(main())
