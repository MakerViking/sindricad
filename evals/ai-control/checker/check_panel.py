"""Grade one saved sloped-panel document against evals/ai-control/PREREG-panel.md.

Same oracle as check_cam.py / check_enclosure.py: it reads only the SAVED file
(and, for the change request, the build-phase file and the broker's own call
log) and measures the sidecar's exact STEP export, opened in the real app on
the checker's own sidecar. Run with the sidecar venv's python:
  check_panel.py --doc saved.json --work DIR --url http://localhost:5471
      [--phase change --prior build.json --prior-work DIR --calls calls.jsonl --since T --until T]
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import geom_panel  # noqa: E402
from check_cam import sketch_kept  # noqa: E402
from check_enclosure import edit_checks, measure, near  # noqa: E402

BLOCK = {"width": 60.0, "depth": 40.0, "frontH": 10.0, "backH": 30.0}
AF_BUILD, AF_CHANGE = 10.0, 14.0
DEPTH = 4.0
T_DIM, T_POS, T_DEG = 0.05, 0.1, 0.5


def check_part(m, app, af, block=None):
    block = block or BLOCK
    c = []
    add = lambda name, ok, detail="": c.append({"check": name, "ok": bool(ok), "detail": detail})
    vis = [b for b in app["bodies"] if b["visible"]]
    mass = {b["id"]: b for b in app.get("mass", {}).get("bodies", [])} if isinstance(app.get("mass"), dict) else {}
    add("oneValidSolid", len(vis) == 1 and all(
        mass.get(b["id"], {}).get("counts", {}).get("solids") == 1 and mass[b["id"]].get("valid") is True
        and mass[b["id"]].get("watertight") is True for b in vis),
        f"{len(vis)} visible bodies; " + "; ".join(f"{b['id']}: solids={mass.get(b['id'], {}).get('counts', {}).get('solids')} valid={mass.get(b['id'], {}).get('valid')} watertight={mass.get(b['id'], {}).get('watertight')}" for b in vis))
    add("noErrors", not app["error"] and not app["featureErrors"] and not app["chips"]["error"],
        json.dumps({"error": app["error"], "featureErrors": app["featureErrors"][:3], "red": app["chips"]["error"][:3]})[:600])
    add("noAmber", not app["chips"]["warn"], " | ".join(f"{w['id']}: {w['title'][:220]}" for w in app["chips"]["warn"])[:900])
    if m is None or "frontH" not in m:
        add("measured", False, "could not find the block's slope, sides and base" + ("" if m is None else f": {m.get('notes')}"))
        return c
    add("block", all(near(m[k], v, T_DIM) for k, v in block.items()),
        ", ".join(f"{k} {m[k]:.4f} (want {v})" for k, v in block.items()) + f" +/-{T_DIM}")
    op = m.get("opening") or {}
    ok_hex = m.get("openings") == 1 and op.get("edges") == 6 and len(op.get("afs", [])) == 3
    add("hexOpening", ok_hex and all(near(a, af, T_DIM) for a in op["afs"]) and max(op["lens"]) - min(op["lens"]) <= T_DIM,
        f"{m.get('openings')} openings in the slope; edges {op.get('edges')}; across flats {[round(a, 4) for a in op.get('afs', [])]} (want {af} +/-{T_DIM}); edge lengths {[round(x, 3) for x in op.get('lens', [])]}")
    add("hexOrientation", ok_hex and op["flatToFrontEdgeDeg"] <= T_DEG,
        f"nearest flat to the front edge: {op.get('flatToFrontEdgeDeg')} deg (want <= {T_DEG}: two flats parallel to it)")
    sc = m.get("slopeCentre", (0, 0))
    cen = op.get("centre")
    add("hexCentred", ok_hex and abs(cen[0] - sc[0]) <= T_POS and abs(cen[1] - sc[1]) <= T_POS,
        f"hex centre {cen} vs the slope's centre {sc} (along the front edge, up the slope) +/-{T_POS}")
    fl = m.get("floor") or {}
    add("pocketDepth", m.get("floors") == 1 and near(m.get("depth_sq"), DEPTH, T_DIM),
        f"{m.get('floors')} floors facing the slope's way; depth square to the slope {m.get('depth_sq')} (want {DEPTH} +/-{T_DIM})")
    square = fl.get("edges") == 6 and len(fl.get("afs", [])) == 3 and all(near(a, af, T_DIM) for a in fl["afs"]) \
        and ok_hex and math.dist(fl["centre"], cen) <= T_POS
    add("pocketSquare", square, f"floor across flats {[round(a, 4) for a in fl.get('afs', [])]}, floor centre {fl.get('centre')} (walls square to the slope: same hex, same centre)")
    return c


def param_roles(base_m, app):
    roles = {"hexAcrossFlats": [], "pocketDepth": [], "frontHeight": [], "backHeight": []}
    rows = []
    if not base_m or not (base_m.get("opening") or {}).get("afs"):
        return roles, rows
    for p in app.get("perturb", []):
        if not p.get("ok"):
            rows.append({"param": p["param"], "skipped": p.get("error")})
            continue
        try:
            pm, probs = geom_panel.analyse(p["step"])
        except Exception as e:
            rows.append({"param": p["param"], "skipped": f"analysis: {e}"})
            continue
        if not pm or "frontH" not in pm:
            rows.append({"param": p["param"], "skipped": "; ".join(probs) or "not measurable"})
            continue
        r = {"param": p["param"], "dFront": pm["frontH"] - base_m["frontH"], "dBack": pm["backH"] - base_m["backH"]}
        if (pm.get("opening") or {}).get("afs"):
            r["dAF"] = sum(pm["opening"]["afs"]) / 3 - sum(base_m["opening"]["afs"]) / 3
        if pm.get("depth_sq") is not None and base_m.get("depth_sq") is not None:
            r["dDepth"] = pm["depth_sq"] - base_m["depth_sq"]
        rows.append(r)
        for role, k in (("hexAcrossFlats", "dAF"), ("pocketDepth", "dDepth"), ("frontHeight", "dFront"), ("backHeight", "dBack")):
            if abs(r.get(k, 0)) > 0.01:
                roles[role].append(p["param"])
    return roles, rows


def sketch_value_edited(before_doc, after_doc):
    """The change EDITED what was there: no feature added in the change phase,
    and at least one build-phase sketch's solved entities differ."""
    bf = [f["id"] for f in before_doc["features"]]
    af = [f["id"] for f in after_doc["features"]]
    added = [i for i in af if i not in bf]
    bs = {f["id"]: f.get("entities") for f in before_doc["features"] if f["type"] == "sketch"}
    changed = [f["id"] for f in after_doc["features"] if f["type"] == "sketch" and f["id"] in bs
               and json.dumps(f.get("entities"), sort_keys=True) != json.dumps(bs[f["id"]], sort_keys=True)]
    return {"check": "sketchValueEdited", "ok": not added and bool(changed),
            "detail": f"features added in the change phase {added}; build sketches whose solved entities changed {changed}"}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--doc", required=True)
    ap.add_argument("--work", required=True)
    ap.add_argument("--url", default="http://localhost:5471")
    ap.add_argument("--phase", choices=["build", "change"], default="build")
    ap.add_argument("--prior")
    ap.add_argument("--prior-work")
    ap.add_argument("--calls")
    ap.add_argument("--since")
    ap.add_argument("--until")
    a = ap.parse_args()
    os.makedirs(a.work, exist_ok=True)
    app = measure(a.doc, a.work, a.url)
    m, probs = geom_panel.analyse(app["step"]) if app.get("step") else (None, ["nothing exported"])
    checks = check_part(m, app, AF_BUILD if a.phase == "build" else AF_CHANGE)
    roles, rows = param_roles(m, app)
    for role, names in roles.items():
        checks.append({"check": f"param:{role}", "ok": bool(names), "detail": ", ".join(names) or "no named parameter, nudged +1, changes it"})
    if a.phase == "change":
        before_doc = json.load(open(a.prior))
        after_doc = json.load(open(a.doc))
        checks += edit_checks(before_doc, app, a.calls, a.since, a.until)
        checks.append(sketch_kept(before_doc, after_doc))
        checks.append(sketch_value_edited(before_doc, after_doc))
    verdict = {"doc": a.doc, "phase": a.phase, "pass": all(x["ok"] for x in checks),
               "failing": [x["check"] for x in checks if not x["ok"]], "checks": checks,
               "problems": probs, "paramEffects": rows, "measured": m}
    json.dump(verdict, open(os.path.join(a.work, "verdict.json"), "w"), indent=1, default=str)
    print(json.dumps({k: verdict[k] for k in ("doc", "phase", "pass", "failing")}))
    for x in checks:
        print(("PASS " if x["ok"] else "FAIL ") + x["check"] + "  " + x["detail"][:300])


if __name__ == "__main__":
    main()
