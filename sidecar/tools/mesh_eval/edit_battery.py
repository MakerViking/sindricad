#!/usr/bin/env python
"""Run the edits a user does on a body THROUGH THE PRODUCT and record what happened.

    python -I tools/mesh_eval/edit_battery.py --case DIR [--case DIR ...] --out OUT
        [--mode imported|native|both] [--base-extra FILE] [--extra-edits FILE] [--label NAME]
        [--cap 300] [--import-cap 900] [--mem-gb 6] [--jobs 1] [--only NAME,NAME] [--resume]
    python tools/mesh_eval/edit_battery.py --summarise OUT [OUT ...]     (markdown matrix + slowest)

Run it with the sidecar venv python from the `sidecar` directory. For every case and mode:

  1. PREP (one subprocess): bring the body in through `builder.import_geometry` (imported: the
     case's mesh; native: its truth.brep through the BREP branch), build the import document
     with `builder.rebuild`, and pick the targets a user would click on the biggest body: the
     3 largest planar faces, the longest sharp straight edge, the bbox. Selectors are what the
     app sends: `by:"nearest"` with a point ON the face (centroid of a tessellation triangle) or
     ON the edge (its midpoint), the owning body stamped in.
  2. EDITS (one fresh subprocess each, time capped): `rebuild_cached(base)` then
     `rebuild_cached(base + edit)`, i.e. the warm path the app takes when the user adds a
     feature after the import, so `edit_s` is the time the user waits for the edit itself
     (tessellation and the socket reply excluded). Each edit records pass / fail / error /
     timeout / crash, the error text, seconds, faces, volumes and validity after.

`--base-extra FILE` appends a JSON list of features to the base document (e.g. a Split the user
did first); `--extra-edits FILE` adds named edits ({"name": {"features": [...], "expect": ...}}).
A case dir with `result.brep` but no mesh is run as native from that file.
Output: OUT/<case>~<mode>[~label]/{prep.json, edits/<name>.json, *.log} and OUT/results.jsonl
(one line per edit). Untrusted inputs (kind B) are only parsed; every subprocess runs `python -I`.
"""
import argparse
import json
import math
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
SIDECAR = os.path.dirname(os.path.dirname(HERE))
MESH_NAMES = ("mesh.stl", "mesh.3mf", "mesh.obj")
AXES = (("X", [1, 0, 0], [0, 1, 0]), ("Y", [0, 1, 0], [0, 0, 1]), ("Z", [0, 0, 1], [1, 0, 0]))


def _jsonable(o):
    if isinstance(o, dict):
        return {str(k): _jsonable(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_jsonable(v) for v in o]
    if isinstance(o, float):
        return o if math.isfinite(o) else None
    if isinstance(o, (str, int, bool)) or o is None:
        return o
    return str(o)


def _write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(_jsonable(obj), fh, indent=1)
    os.replace(tmp, path)


def _rss_mb():
    try:
        import resource
        return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0
    except Exception:
        return None


# Volume oracle (recognition round 2, revision B3). BRepGProp's volume is NOT an oracle on an
# imported body: where two curved faces meet along a chord, their patches do not close inside
# tolerance and the surface integral moves with the reference point (measured on the phone case's
# 902-face body: 32 mm3 off a tessellation; 0.87 mm2 net vector area on the shipped body). A fine
# tessellation follows the edges' 3D curves and closes, so every dV below is judged on it by
# default; SINDRI_BATTERY_VOLUME=gprop restores the old oracle. Both are recorded.
VOLUME_ORACLE = os.environ.get("SINDRI_BATTERY_VOLUME", "tess")
TESS_DEFLECTION = 0.002


def _tess_volume(shape, defl=TESS_DEFLECTION):
    """Volume of a tessellation (linear deflection `defl`, 0.05 rad) of a COPY of `shape`."""
    import numpy as np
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


def _volume(shape):
    """The volume the oracles read (VOLUME_ORACLE)."""
    return _tess_volume(shape) if VOLUME_ORACLE == "tess" else float(shape.volume)


# ---------------------------------------------------------------- geometry helpers (worker side)

def _v(p):
    if hasattr(p, "X"):
        return [float(p.X()), float(p.Y()), float(p.Z())] if callable(p.X) else [float(p.X), float(p.Y), float(p.Z)]
    return [float(p[0]), float(p[1]), float(p[2])]


def _dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _cross(a, b):
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]


def _unit(a):
    n = math.sqrt(_dot(a, a))
    return [a[0] / n, a[1] / n, a[2] / n] if n > 1e-15 else [0.0, 0.0, 0.0]


def _add(a, b, s=1.0):
    return [a[0] + s * b[0], a[1] + s * b[1], a[2] + s * b[2]]


def _face_normal_at(fw, p):
    """Orientation-aware unit normal of face `fw` (TopoDS_Face) at the surface point nearest p."""
    from OCP.BRep import BRep_Tool
    from OCP.BRepGProp import BRepGProp_Face
    from OCP.GeomAPI import GeomAPI_ProjectPointOnSurf
    from OCP.gp import gp_Pnt, gp_Vec
    surf = BRep_Tool.Surface_s(fw)
    pr = GeomAPI_ProjectPointOnSurf(gp_Pnt(*p), surf)
    if pr.NbPoints() == 0:
        return None
    u, v = pr.LowerDistanceParameters()
    pnt, vec = gp_Pnt(), gp_Vec()
    BRepGProp_Face(fw).Normal(u, v, pnt, vec)
    if vec.Magnitude() < 1e-15:
        return None
    return _unit([vec.X(), vec.Y(), vec.Z()])


def _in_face(fw, p, tol=1e-4):
    from OCP.BRepClass import BRepClass_FaceClassifier
    from OCP.TopAbs import TopAbs_IN, TopAbs_ON
    from OCP.gp import gp_Pnt
    st = BRepClass_FaceClassifier(fw, gp_Pnt(*p), tol).State()
    return st in (TopAbs_IN, TopAbs_ON)


def _solid_state(shape_w, p):
    from OCP.BRepClass3d import BRepClass3d_SolidClassifier
    from OCP.TopAbs import TopAbs_IN, TopAbs_OUT
    from OCP.gp import gp_Pnt
    c = BRepClass3d_SolidClassifier(shape_w, gp_Pnt(*p), 1e-7)
    st = c.State()
    return "in" if st == TopAbs_IN else "out" if st == TopAbs_OUT else "on"


def _interior_point(face):
    """A point ON the face: the centroid of its largest tessellation triangle."""
    verts, tris = face.tessellate(0.05, 0.3)
    best, bp = -1.0, None
    for t in tris:
        a, b, c = (_v(verts[i]) for i in t)
        ar = 0.5 * math.sqrt(_dot(*(2 * [_cross(_add(b, a, -1), _add(c, a, -1))])))
        if ar > best:
            best, bp = ar, [(a[i] + b[i] + c[i]) / 3.0 for i in range(3)]
    return bp


def _frame(n):
    """In-plane axes for a plane of normal n: x is the world axis most perpendicular to n."""
    axes = ([1.0, 0, 0], [0, 1.0, 0], [0, 0, 1.0])
    ax = min(axes, key=lambda a: abs(_dot(a, n)))
    x = _unit(_add(ax, n, -_dot(ax, n)))
    y = _unit(_cross(n, x))
    return x, y


def _square_fit(fw, c, x, y, s0):
    """Largest square (halving from s0) centred at c in the (x, y) frame whose 5x5 grid lies in the face."""
    s = s0
    while s >= 0.4:
        ok = True
        for i in range(5):
            for j in range(5):
                u, w = (i / 4.0 - 0.5) * s, (j / 4.0 - 0.5) * s
                if not _in_face(fw, _add(_add(c, x, u), y, w)):
                    ok = False
                    break
            if not ok:
                break
        if ok:
            return s
        s *= 0.5
    return 0.0


def _outward(shape_w, p, n, diag):
    """Flip n so p + eps*n lies OUTSIDE the solid (orientation normal as the fallback)."""
    eps = max(1e-3, 1e-5 * diag)
    out_plus = _solid_state(shape_w, _add(p, n, eps))
    out_minus = _solid_state(shape_w, _add(p, n, -eps))
    if out_plus == "out":
        return n, out_minus == "in"
    if out_minus == "out":
        return [-n[0], -n[1], -n[2]], out_plus == "in"
    return n, False


def _pick_targets(shape, bid):
    """The user's picks on body `shape`: 3 largest planar faces, longest sharp straight edge, bbox."""
    from build123d import GeomType
    from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE
    from OCP.TopExp import TopExp
    from OCP.TopTools import TopTools_IndexedDataMapOfShapeListOfShape
    from OCP.TopoDS import TopoDS
    bb = shape.bounding_box()
    lo, hi = _v(bb.min), _v(bb.max)
    diag = math.sqrt(sum((hi[i] - lo[i]) ** 2 for i in range(3)))
    sw = shape.wrapped
    faces = [f for f in shape.faces() if f.geom_type == GeomType.PLANE]
    faces.sort(key=lambda f: -f.area)
    picks = []
    for f in faces[:12]:
        if len(picks) == 3:
            break
        fw = f.wrapped
        cands = []
        try:
            cc = _v(f.center())
            if _in_face(fw, cc):
                cands.append(cc)
        except Exception:
            pass
        tp = _interior_point(f)
        if tp is not None:
            cands.append(tp)
        if not cands:
            continue
        n0 = _face_normal_at(fw, cands[0])
        if n0 is None:
            continue
        n, confirmed = _outward(sw, cands[0], n0, diag)
        x, y = _frame(n)
        fb = f.bounding_box()
        ext = [fb.max.X - fb.min.X, fb.max.Y - fb.min.Y, fb.max.Z - fb.min.Z]
        eu = sum(abs(x[i]) * ext[i] for i in range(3))
        ev = sum(abs(y[i]) * ext[i] for i in range(3))
        s0 = min(0.4 * min(eu, ev), 20.0)
        best = (-1.0, None)
        for c in cands:
            s = _square_fit(fw, c, x, y, s0)
            if s > best[0]:
                best = (s, c)
        s, c = best
        picks.append({"point": c, "normal": n, "xdir": x, "area": f.area, "square": s,
                      "outward_confirmed": confirmed, "edges": len(f.edges())})
    # longest SHARP straight edge (dihedral > 30 deg; a facet seam on a tessellated round is less)
    emap = TopTools_IndexedDataMapOfShapeListOfShape()
    TopExp.MapShapesAndAncestors_s(sw, TopAbs_EDGE, TopAbs_FACE, emap)
    lines = [e for e in shape.edges() if e.geom_type == GeomType.LINE]
    lines.sort(key=lambda e: -e.length)
    edge_pick, smooth_skipped = None, 0
    for e in lines[:400]:
        idx = emap.FindIndex(e.wrapped)
        if idx == 0:
            continue
        anc = emap.FindFromIndex(idx)
        fl = [TopoDS.Face_s(s) for s in anc]
        if len(fl) != 2:
            continue
        mid = _v(e.position_at(0.5))
        n1, n2 = _face_normal_at(fl[0], mid), _face_normal_at(fl[1], mid)
        if n1 is None or n2 is None:
            continue
        ang = math.degrees(math.acos(max(-1.0, min(1.0, _dot(n1, n2)))))
        if ang < 30.0:
            smooth_skipped += 1
            continue
        edge_pick = {"point": mid, "length": e.length, "dihedral": ang, "n1": n1, "n2": n2}
        break
    return {"bbox": [lo, hi], "diag": diag, "faces": picks, "edge": edge_pick,
            "smooth_edges_skipped": smooth_skipped, "planar_faces": len(faces),
            "line_edges": len(lines), "body": bid}


def _edits_for(t):
    """Named edits: {"name": {"features": [...], "expect": kind}} built from the picks."""
    bid = t["body"]
    lo, hi = t["bbox"]
    mid = [(lo[i] + hi[i]) / 2.0 for i in range(3)]
    out = {}

    def fsel(p):
        return {"kind": "face", "by": "nearest", "point": p["point"], "body": bid}

    # Volume oracle (recognition design S0, crit-geom F5): the SIGN of dV says nothing about
    # whether the edit did what was asked; a press/pull, an offset or a thicken of a flat face of
    # area A by d must change the volume by A x d, to 2%.
    for i, p in enumerate(t["faces"]):
        out["pp+1_f%d" % i] = {"features": [{"id": "e1", "type": "press-pull", "face": fsel(p),
                                             "distance": 1, "operation": "join", "body": bid}],
                               "expect": "grow", "oracle": {"dV": p["area"] * 1.0}}
        out["pp-0.5_f%d" % i] = {"features": [{"id": "e1", "type": "press-pull", "face": fsel(p),
                                               "distance": -0.5, "operation": "cut", "body": bid}],
                                 "expect": "shrink", "oracle": {"dV": p["area"] * -0.5}}
        out["offset+0.5_f%d" % i] = {"features": [{"id": "e1", "type": "offsetFace", "faces": [fsel(p)],
                                                   "distance": 0.5, "body": bid}],
                                     "expect": "grow", "oracle": {"dV": p["area"] * 0.5}}
        out["thicken-1_f%d" % i] = {"features": [{"id": "e1", "type": "thicken", "faces": [fsel(p)],
                                                  "thickness": 1, "body": bid}],
                                    "expect": "grow", "oracle": {"dV": p["area"] * 1.0}}
    if t["faces"]:
        p = t["faces"][0]
        # The app's plane for a face sketch: its origin is the WORLD origin projected onto
        # the face (featureStarters.ts onSketchCurves), and the builder re-derives it that
        # way on every rebuild, so the entities sit at the pick's in-plane coordinates.
        n, x = p["normal"], p["xdir"]
        y = _cross(n, x)
        o = [_dot(p["point"], n) * n[i] for i in range(3)]
        rel = _add(p["point"], o, -1)
        u, w = _dot(rel, x), _dot(rel, y)
        plane = {"origin": o, "normal": n, "xdir": x}
        s = p["square"] if p["square"] > 0 else 0.4
        rect = [{"id": "r1", "type": "rectangle", "width": s, "height": s, "x": u, "y": w}]
        r = max(0.2, min(1.5, 0.3 * s))
        circ = [{"id": "c1", "type": "circle", "radius": r, "x": u, "y": w}]
        ext = [hi[i] - lo[i] for i in range(3)]
        through = sum(abs(p["normal"][i]) * ext[i] for i in range(3)) + 1.0
        for name, ents, dist, op, exp in (("sketch-rect-join+2", rect, 2, "join", "grow"),
                                          ("sketch-rect-cut-1", rect, -1, "cut", "shrink"),
                                          ("hole-through", circ, -through, "cut", "shrink")):
            out[name] = {"features": [
                {"id": "s1", "type": "sketch", "plane": plane, "face": fsel(p), "entities": ents},
                {"id": "e1", "type": "extrude", "sketch": "s1", "distance": round(dist, 4),
                 "operation": op}], "expect": exp}
        out["shell-1"] = {"features": [{"id": "e1", "type": "shell", "thickness": 1,
                                        "faces": [fsel(p)]}], "expect": "shrink"}
    if t["edge"]:
        es = {"kind": "edge", "by": "nearest", "point": t["edge"]["point"], "body": bid}
        out["fillet-0.5"] = {"features": [{"id": "e1", "type": "fillet", "edges": [es], "radius": 0.5}],
                             "expect": "change", "oracle": {"fillet": 0.5}}
        n1, n2 = t["edge"].get("n1"), t["edge"].get("n2")
        cham = {"chamfer": _unit(_add(n1, n2))} if n1 and n2 and _dot(n1, n2) > -0.999 else {}
        out["chamfer-0.5"] = {"features": [{"id": "e1", "type": "chamfer", "edges": [es], "distance": 0.5}],
                              "expect": "change", "oracle": cham}
    for ax, n, x in AXES:
        out["split-mid-%s" % ax] = {"features": [
            {"id": "e1", "type": "split", "keep": "both", "groupSides": True, "body": bid,
             "plane": {"origin": mid, "normal": n, "xdir": x}, "offset": 0}], "expect": "pieces",
            "oracle": {"split": True}}
    out["move"] = {"features": [{"id": "e1", "type": "move", "dx": 10, "dy": -5, "dz": 3,
                                 "rx": 0, "ry": 0, "rz": 15, "bodies": [bid]}], "expect": "moved"}
    out["mirror-at-xmax"] = {"features": [
        {"id": "edp", "type": "datumPlane", "plane": {"origin": [0, 0, 0], "normal": [1, 0, 0],
                                                       "xdir": [0, 1, 0]}, "offset": hi[0]},
        {"id": "e1", "type": "mirror", "plane": "edp"}], "expect": "grow"}
    return out


def _body_stats(bodies, validate=True):
    out = []
    for b in bodies or []:
        sh = b.get("shape")
        if sh is None:
            out.append({"id": b.get("id"), "shape": None, "mesh": bool(b.get("mesh"))})
            continue
        r = {"id": b.get("id")}
        try:
            r["faces"] = len(sh.faces())
            r["solids"] = len(sh.solids())
        except Exception as e:
            r["faces_error"] = str(e)
        try:
            r["volume_gprop"] = float(sh.volume)
        except Exception:
            r["volume_gprop"] = None
        try:
            r["volume_tess"] = _tess_volume(sh)
        except Exception:
            r["volume_tess"] = None
        r["volume"] = r["volume_tess"] if VOLUME_ORACLE == "tess" else r["volume_gprop"]
        try:
            bb = sh.bounding_box()
            r["bbox"] = [_v(bb.min), _v(bb.max)]
        except Exception:
            pass
        if validate:
            t0 = time.perf_counter()
            try:
                r["valid"] = bool(sh.is_valid)
            except Exception:
                r["valid"] = False
            r["valid_s"] = time.perf_counter() - t0
        out.append(r)
    return out


def _errs(errors):
    out = []
    for e in errors or []:
        if isinstance(e, dict):
            out.append({k: e.get(k) for k in ("feature_id", "message", "code") if k in e})
        else:
            out.append({"message": str(e)})
    return out


def _setup_worker():
    sys.path.insert(0, SIDECAR)
    sys.path.insert(0, HERE)


def prep_main(a):
    """Import + base rebuild + target picking. Writes prep.json (stage-by-stage)."""
    _setup_worker()
    out = a.out
    pj = os.path.join(out, "prep.json")
    rec = {"stage": "starting", "case": a.prep, "mode": a.mode}
    _write_json(pj, rec)
    import builder
    case_dir = a.prep
    if a.mode == "native":
        src = next((os.path.join(case_dir, n) for n in ("truth.brep", "result.brep")
                    if os.path.exists(os.path.join(case_dir, n))), None)
        fmt = "brep"
    else:
        src = next((os.path.join(case_dir, n) for n in MESH_NAMES if os.path.exists(os.path.join(case_dir, n))), None)
        fmt = os.path.splitext(src)[1][1:] if src else None
    if src is None:
        rec.update(stage="done", status="no_source")
        _write_json(pj, rec)
        return 0
    rec["stage"] = "importing"
    _write_json(pj, rec)
    t0 = time.perf_counter()
    try:
        payload = builder.import_geometry(src, fmt)
    except BaseException as e:  # noqa: BLE001
        rec.update(stage="done", status="import_error", error="%s: %s" % (type(e).__name__, e),
                   import_s=time.perf_counter() - t0)
        _write_json(pj, rec)
        return 0
    rec["import_s"] = time.perf_counter() - t0
    feat = {"id": "im", "type": "import", "format": fmt, "name": "m", "geom": payload["geom"],
            "solid": payload.get("solid")}
    for k in ("meshOnly", "keepCavities", "noUnify", "color", "nodes", "parts"):
        if payload.get(k) is not None and payload.get(k) is not False:
            feat[k] = payload[k]
    rec["payload"] = {k: payload.get(k) for k in ("faces", "fitted", "faceted", "fitSkipped", "reference",
                                                  "meshOnly", "noUnify")}
    ic = payload.get("importCheck") or {}
    rec["payload"]["rung"] = ic.get("rung")
    rec["payload"]["step"] = ic.get("step")
    base = [feat]
    if a.base_extra:
        base += json.load(open(a.base_extra))
    rec["base_features"] = base
    rec["stage"] = "rebuilding"
    _write_json(pj, rec)
    t0 = time.perf_counter()
    _part, errors, bodies = builder.rebuild({"parameters": {}, "features": base})
    rec["base_s"] = time.perf_counter() - t0
    rec["base_errors"] = _errs(errors)
    rec["base_bodies"] = _body_stats(bodies)
    live = [b for b in bodies or [] if b.get("shape") is not None]
    if not live:
        rec.update(stage="done", status="no_body")
        _write_json(pj, rec)
        return 0
    tgt = max(live, key=lambda b: (float(b["shape"].volume) if b["shape"] is not None else 0))
    rec["stage"] = "picking"
    _write_json(pj, rec)
    t0 = time.perf_counter()
    targets = _pick_targets(tgt["shape"], tgt["id"])
    rec["pick_s"] = time.perf_counter() - t0
    rec["targets"] = targets
    edits = _edits_for(targets)
    if a.extra_edits:
        edits.update(json.load(open(a.extra_edits)))
    rec["edits"] = edits
    rec.update(stage="done", status="ok", peak_rss_mb=_rss_mb())
    _write_json(pj, rec)
    return 0


def _check(expect, base_stats, after, target):
    """(ok, reason) for the measured effect of the edit."""
    bmap = {b["id"]: b for b in base_stats}
    vb = sum((b.get("volume") or 0) for b in base_stats)
    va = sum((b.get("volume") or 0) for b in after)
    eps = max(1e-4, 1e-7 * abs(vb))
    invalid = [b["id"] for b in after if b.get("valid") is False]
    if invalid:
        return False, "invalid body after edit: %s" % ",".join(map(str, invalid))
    hollow = [b["id"] for b in after if b.get("shape", True) is not None
              and (b.get("solids") == 0 or (b.get("volume") is not None and b["volume"] <= 0))]
    if hollow:
        return False, "no solid after edit (0 solids or volume <= 0): %s" % ",".join(map(str, hollow))
    dv = va - vb
    if expect == "grow" and not dv > eps:
        return False, "volume did not grow (dV=%.4g)" % dv
    if expect == "shrink" and not dv < -eps:
        return False, "volume did not shrink (dV=%.4g)" % dv
    if expect == "change":
        tb, ta = bmap.get(target), next((b for b in after if b["id"] == target), None)
        if ta is None:
            return False, "target body gone"
        if abs(dv) <= eps and ta.get("faces") == tb.get("faces"):
            return False, "nothing changed (dV=%.4g, faces same)" % dv
    if expect == "pieces" and not len([b for b in after if b.get("volume")]) > len(base_stats):
        return False, "no extra piece (%d bodies after, %d before)" % (len(after), len(base_stats))
    if expect == "moved":
        tb, ta = bmap.get(target), next((b for b in after if b["id"] == target), None)
        if ta is None or not tb.get("bbox") or not ta.get("bbox"):
            return False, "no bbox"
        # GProp here, not the tessellation: a rigid move re-tessellates differently, while
        # GProp's integral about the body's own vertex barycentre moves with the body
        dvg = (sum((b.get("volume_gprop") or 0) for b in after)
               - sum((b.get("volume_gprop") or 0) for b in base_stats))
        if abs(dvg) > max(1e-3, 1e-6 * abs(vb)):
            return False, "volume changed on a move (dV=%.4g)" % dvg
        if abs(ta["bbox"][0][0] - tb["bbox"][0][0]) < 1e-6 and abs(ta["bbox"][1][2] - tb["bbox"][1][2]) < 1e-6:
            return False, "bbox did not move"
    return True, None


def _geom_census(bodies, target):
    """Radii of the target body's cylinders and normals of its planes, for the fillet/chamfer
    oracles."""
    from build123d import GeomType
    cyl, pln = [], []
    for b in bodies or []:
        if b.get("id") != target or b.get("shape") is None:
            continue
        for f in b["shape"].faces():
            try:
                if f.geom_type == GeomType.CYLINDER:
                    from OCP.BRepAdaptor import BRepAdaptor_Surface
                    cyl.append(BRepAdaptor_Surface(f.wrapped).Cylinder().Radius())
                elif f.geom_type == GeomType.PLANE:
                    from OCP.BRepAdaptor import BRepAdaptor_Surface
                    d = BRepAdaptor_Surface(f.wrapped).Plane().Axis().Direction()
                    pln.append([d.X(), d.Y(), d.Z()])
            except Exception:
                pass
    return cyl, pln


def _oracle(spec, base_bodies, bodies, base_stats, after, target):
    """(ok, reason) of the magnitude oracle (recognition design S0); (True, None) when the edit has
    none. Only reached when the sign check already passed."""
    import builder
    o = spec.get("oracle") or {}
    dv = sum((b.get("volume") or 0) for b in after) - sum((b.get("volume") or 0) for b in base_stats)
    if "dV" in o:
        want = float(o["dV"])
        if abs(dv - want) > 0.02 * abs(want):
            return False, "dV %.4g is not area x d = %.4g (2%%)" % (dv, want)
    if o.get("split"):
        base_ids = {b["id"] for b in base_stats}
        pieces = [b for b in bodies or [] if b.get("shape") is not None
                  and (b.get("id") == target or b.get("id") not in base_ids)]
        # 2 OR MORE: a plane through a body whose section is disconnected (a case with
        # separate legs, a frame) cuts it into more than 2 pieces, and that is right
        # (check-1: 4 of 4 "3 to 5 pieces" fails were such bodies, raw result unchanged).
        # The volume slack below is what catches a lost piece.
        if len(pieces) < 2:
            return False, "split gave %d pieces, not 2 or more" % len(pieces)
        src = next((b for b in base_bodies or [] if b.get("id") == target), None)
        if src is None or src.get("shape") is None:
            return False, "no source body"
        v_in = _volume(src["shape"])
        slack = builder._split_volume_slack(src["shape"].wrapped, float(src["shape"].volume),
                                            [p["shape"].wrapped for p in pieces])
        lost = sum(_volume(p["shape"]) for p in pieces) - v_in
        if abs(lost) > slack:
            return False, "split changed the volume by %.4g (slack %.4g)" % (lost, slack)
    if "fillet" in o:
        r = float(o["fillet"])
        c0, _ = _geom_census(base_bodies, target)
        c1, _ = _geom_census(bodies, target)
        n0 = sum(1 for x in c0 if abs(x - r) <= 1e-3)
        n1 = sum(1 for x in c1 if abs(x - r) <= 1e-3)
        if n1 <= n0:
            return False, "no new cylinder of R %.4g +- 1e-3" % r
    if o.get("chamfer"):
        want = o["chamfer"]
        lim = math.cos(math.radians(0.5))
        _, p0 = _geom_census(base_bodies, target)
        _, p1 = _geom_census(bodies, target)
        n0 = sum(1 for n in p0 if abs(_dot(n, want)) >= lim)
        n1 = sum(1 for n in p1 if abs(_dot(n, want)) >= lim)
        if n1 <= n0:
            return False, "no new plane at the chamfer's angle (+- 0.5 deg)"
    return True, None


def edit_main(a):
    """One edit: warm the base, then build base + edit. Prints EDIT_JSON and writes the record."""
    _setup_worker()
    prep = json.load(open(os.path.join(a.out, "prep.json")))
    spec = prep["edits"][a.edit]
    rec = {"edit": a.edit, "expect": spec["expect"]}
    path = os.path.join(a.out, "edits", a.edit + ".json")
    rec["stage"] = "base"
    _write_json(path, rec)
    try:
        import builder
        base = {"parameters": {}, "features": prep["base_features"]}
        t0 = time.perf_counter()
        _bp, _be, base_bodies = builder.rebuild_cached(base)
        rec["base_s"] = time.perf_counter() - t0
        rec["stage"] = "edit"
        rec["t_edit_start"] = time.time()
        _write_json(path, rec)
        full = {"parameters": {}, "features": prep["base_features"] + spec["features"]}
        diag = []
        t0 = time.perf_counter()
        _part, errors, bodies = builder.rebuild_cached(full, diagnostics=diag)
        rec["edit_s"] = time.perf_counter() - t0
        rec["stage"] = "check"
        _write_json(path, rec)
        ids = {f["id"] for f in spec["features"]}
        errs = _errs(errors)
        rec["errors"] = [e for e in errs if e.get("feature_id") in ids]
        rec["other_errors"] = [e for e in errs if e.get("feature_id") not in ids]
        rec["diagnostics"] = len(diag)
        t0 = time.perf_counter()
        after = _body_stats(bodies)
        rec["check_s"] = time.perf_counter() - t0
        rec["after"] = after
        rec["faces_after"] = sum((b.get("faces") or 0) for b in after)
        rec["bodies_after"] = len(after)
        base_stats = prep["base_bodies"]
        rec["dV"] = sum((b.get("volume") or 0) for b in after) - sum((b.get("volume") or 0) for b in base_stats)
        rec["dV_gprop"] = (sum((b.get("volume_gprop") or 0) for b in after)
                           - sum((b.get("volume_gprop") or 0) for b in base_stats))
        rec["volume_oracle"] = VOLUME_ORACLE
        if rec["errors"]:
            rec["status"] = "error"
            rec["reason"] = rec["errors"][0].get("message")
        else:
            ok, why = _check(spec["expect"], base_stats, after, prep["targets"]["body"])
            if ok:
                ok, why = _oracle(spec, base_bodies, bodies, base_stats, after, prep["targets"]["body"])
                rec["oracle"] = spec.get("oracle") or None
            rec["status"] = "pass" if ok else "fail"
            rec["reason"] = why
    except MemoryError:
        rec.update(status="crash", reason="MemoryError")
    except BaseException as e:  # noqa: BLE001
        import traceback
        rec.update(status="crash", reason="%s: %s" % (type(e).__name__, e), trace=traceback.format_exc()[-1500:])
    rec["peak_rss_mb"] = _rss_mb()
    rec["stage"] = "done"
    _write_json(path, rec)
    return 0


# ---------------------------------------------------------------- parent side

def _run(argv, log, cap, mem_bytes, env):
    cmd = (["prlimit", "--as=%d" % mem_bytes] if mem_bytes else []) + argv
    with open(log, "ab") as fh:
        p = subprocess.Popen(cmd, cwd=SIDECAR, env=env, stdout=fh, stderr=subprocess.STDOUT,
                             start_new_session=True)
        try:
            rc = p.wait(timeout=cap)
            return rc, False
        except subprocess.TimeoutExpired:
            import signal
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
            p.wait()
            return None, True


def _tail(path, n=8):
    try:
        lines = open(path, errors="replace").read().splitlines()
        return "\n".join(l for l in lines if not l.startswith("Fontconfig"))[-1500:] if lines else ""
    except OSError:
        return ""


def run_variant(case_dir, mode, a, env, results, lock):
    cid = os.path.basename(os.path.normpath(case_dir))
    vid = "%s~%s" % (cid, mode) + ("~" + a.label if a.label else "")
    vdir = os.path.join(a.out, vid)
    os.makedirs(os.path.join(vdir, "edits"), exist_ok=True)
    me = sys.executable
    script = os.path.abspath(__file__)
    mem = int(a.mem_gb * 1e9) if a.mem_gb else 0
    pj = os.path.join(vdir, "prep.json")
    prep = None
    if a.resume and os.path.exists(pj):
        prep = json.load(open(pj))
        if prep.get("status") != "ok":
            prep = None
    if prep is None:
        argv = [me, "-I", script, "--prep", case_dir, "--mode", mode, "--out", vdir]
        if a.base_extra:
            argv += ["--base-extra", os.path.abspath(a.base_extra)]
        if a.extra_edits:
            argv += ["--extra-edits", os.path.abspath(a.extra_edits)]
        t0 = time.time()
        rc, to = _run(argv, os.path.join(vdir, "prep.log"), a.import_cap, mem, env)
        prep = json.load(open(pj)) if os.path.exists(pj) else {}
        if to:
            prep.update(status="timeout", wall_s=time.time() - t0)
        elif prep.get("stage") != "done":
            prep.update(status="crash", rc=rc, tail=_tail(os.path.join(vdir, "prep.log")))
        _write_json(pj, prep)
    line0 = {"variant": vid, "case": cid, "mode": mode, "label": a.label,
             "rung": (prep.get("payload") or {}).get("rung"),
             "import_faces": (prep.get("payload") or {}).get("faces"),
             "fitted": (prep.get("payload") or {}).get("fitted")}
    if prep.get("status") != "ok":
        with lock:
            with open(results, "a") as fh:
                fh.write(json.dumps(_jsonable(dict(line0, edit="(prep)", status="prep_" + str(prep.get("status")),
                                                   reason=prep.get("error") or prep.get("tail")))) + "\n")
        print("%-50s PREP %s %s" % (vid, prep.get("status"), (prep.get("error") or "")[:100]), flush=True)
        return
    print("%-50s prep ok: import %.1fs base %.1fs faces %s picks %d edge %s" % (
        vid, prep.get("import_s", 0), prep.get("base_s", 0),
        [b.get("faces") for b in prep.get("base_bodies", [])][:4], len(prep["targets"]["faces"]),
        bool(prep["targets"]["edge"])), flush=True)
    names = list(prep["edits"])
    if a.only:
        want = set(a.only.split(","))
        names = [n for n in names if n in want or any(n.startswith(w) for w in want)]
    for name in names:
        ej = os.path.join(vdir, "edits", name + ".json")
        if a.resume and os.path.exists(ej):
            r = json.load(open(ej))
            if r.get("stage") == "done" or r.get("status") == "timeout":
                continue
        argv = [me, "-I", script, "--edit", name, "--out", vdir]
        cap = a.cap + 1.5 * float(prep.get("base_s") or 0) + 15
        t0 = time.time()
        rc, to = _run(argv, os.path.join(vdir, "edits", name + ".log"), cap, mem, env)
        wall = time.time() - t0
        r = json.load(open(ej)) if os.path.exists(ej) else {"edit": name}
        if to:
            r.update(status="timeout", reason="killed at %.0f s (stage %s)" % (cap, r.get("stage")))
            if r.get("t_edit_start"):
                r["edit_s_at_least"] = time.time() - r["t_edit_start"]
        elif r.get("stage") != "done":
            r.update(status="crash", reason="rc=%s stage=%s: %s" % (rc, r.get("stage"),
                                                                  _tail(os.path.join(vdir, "edits", name + ".log"))[-300:]))
        r["wall_s"] = wall
        if r.get("status") == "error" and " failed (" in (r.get("reason") or ""):
            # an internal exception: the product logs the traceback to stderr
            tb = [l for l in _tail(os.path.join(vdir, "edits", name + ".log")).splitlines() if l and not l.startswith(" ")]
            if tb:
                r["internal"] = tb[-1][:300]
        _write_json(ej, r)
        line = dict(line0, edit=name, status=r.get("status"), reason=r.get("reason"), internal=r.get("internal"),
                    edit_s=r.get("edit_s", r.get("edit_s_at_least")), base_s=r.get("base_s"),
                    check_s=r.get("check_s"), faces_after=r.get("faces_after"),
                    bodies_after=r.get("bodies_after"), dV=r.get("dV"), wall_s=wall,
                    base_faces=sum((b.get("faces") or 0) for b in prep.get("base_bodies", [])),
                    peak_rss_mb=r.get("peak_rss_mb"))
        with lock:
            with open(results, "a") as fh:
                fh.write(json.dumps(_jsonable(line)) + "\n")
        print("  %-46s %-20s %-7s edit %6.1fs  %s" % (vid[:46], name, line["status"], line["edit_s"] or 0,
                                                   (line.get("reason") or "")[:90].replace("\n", " ")), flush=True)


def _letter(s):
    return {"pass": "P", "fail": "F", "error": "E", "timeout": "T", "crash": "C"}.get(s, "?")


def summarise(outs):
    """Markdown matrix (case x edit, imported/native), totals, and the slowest edits."""
    rows = {}
    for o in outs:
        p = os.path.join(o, "results.jsonl") if os.path.isdir(o) else o
        for l in open(p):
            r = json.loads(l)
            rows[(r["variant"], r["edit"])] = r  # last line wins (a --resume rerun)
    recs = list(rows.values())
    cases = sorted({(r["case"], r.get("label") or "") for r in recs})
    edits = []
    for r in recs:
        if r["edit"] != "(prep)" and r["edit"] not in edits:
            edits.append(r["edit"])
    print("| case | mode | " + " | ".join(edits) + " |")
    print("|" + "---|" * (len(edits) + 2))
    for c, lab in cases:
        for mode in ("imported", "native"):
            vs = [r for r in recs if r["case"] == c and (r.get("label") or "") == lab and r["mode"] == mode]
            if not vs:
                continue
            by = {r["edit"]: r for r in vs}
            if "(prep)" in by:
                print("| %s%s | %s | %s |" % (c, " " + lab if lab else "", mode, by["(prep)"]["status"]))
                continue
            print("| %s%s | %s | %s |" % (c, " " + lab if lab else "", mode,
                                          " | ".join(_letter(by[e]["status"]) if e in by else "-" for e in edits)))
    print()
    for mode in ("imported", "native"):
        vs = [r for r in recs if r["mode"] == mode and r["edit"] != "(prep)"]
        cnt = {}
        for r in vs:
            cnt[r["status"]] = cnt.get(r["status"], 0) + 1
        print("%s: %d edits, %s" % (mode, len(vs), ", ".join("%s %d" % kv for kv in sorted(cnt.items()))))
    print()
    print("slowest edits (edit_s, warm):")
    for r in sorted((r for r in recs if r.get("edit_s")), key=lambda r: -r["edit_s"])[:25]:
        print("  %7.1fs  %-48s %-20s %-7s faces %s->%s" % (r["edit_s"], r["variant"], r["edit"], r["status"],
                                                         r.get("base_faces"), r.get("faces_after")))
    print()
    print("not passing:")
    for r in sorted(recs, key=lambda r: (r["variant"], r["edit"])):
        if r["status"] != "pass":
            print("  %-48s %-20s %-7s %s %s" % (r["variant"], r["edit"], r["status"],
                                              (r.get("reason") or "").replace("\n", " ")[:160],
                                              ("[" + r["internal"] + "]") if r.get("internal") else ""))


def main(argv=None):
    if argv is None and len(sys.argv) > 1 and sys.argv[1] == "--summarise":
        summarise(sys.argv[2:])
        return 0
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--case", action="append", default=[])
    ap.add_argument("--out")
    ap.add_argument("--mode", default="both", choices=("imported", "native", "both"))
    ap.add_argument("--label", default="")
    ap.add_argument("--base-extra")
    ap.add_argument("--extra-edits")
    ap.add_argument("--cap", type=float, default=300.0, help="seconds per edit (on top of the base build)")
    ap.add_argument("--import-cap", type=float, default=900.0)
    ap.add_argument("--mem-gb", type=float, default=6.0)
    ap.add_argument("--jobs", type=int, default=1)
    ap.add_argument("--only")
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--prep", help=argparse.SUPPRESS)
    ap.add_argument("--edit", help=argparse.SUPPRESS)
    a = ap.parse_args(argv)
    if a.prep:
        return prep_main(a)
    if a.edit:
        return edit_main(a)
    if not a.case or not a.out:
        ap.error("--case and --out are required")
    os.makedirs(a.out, exist_ok=True)
    env = dict(os.environ, PYTHONHASHSEED="0", SINDRI_DISK_CACHE="0",
               SINDRI_BLOB_DIR=os.environ.get("SINDRI_BLOB_DIR") or os.path.join(os.path.abspath(a.out), "blobs"),
               OMP_NUM_THREADS=os.environ.get("OMP_NUM_THREADS", "1"))
    os.makedirs(env["SINDRI_BLOB_DIR"], exist_ok=True)
    results = os.path.join(a.out, "results.jsonl")
    lock = threading.Lock()
    jobs = []
    for c in a.case:
        has_mesh = any(os.path.exists(os.path.join(c, n)) for n in MESH_NAMES)
        has_brep = any(os.path.exists(os.path.join(c, n)) for n in ("truth.brep", "result.brep"))
        if a.mode in ("imported", "both") and has_mesh:
            jobs.append((c, "imported"))
        if a.mode in ("native", "both") and has_brep:
            jobs.append((c, "native"))
    t0 = time.time()
    with ThreadPoolExecutor(max_workers=max(1, a.jobs)) as ex:
        list(ex.map(lambda cm: run_variant(cm[0], cm[1], a, env, results, lock), jobs))
    print("done: %d variants in %.0f s -> %s" % (len(jobs), time.time() - t0, results), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
