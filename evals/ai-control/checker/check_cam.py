"""Grade one saved plate-cam document against evals/ai-control/PREREG-cam.md.

Same oracle as check_enclosure.py: it reads only the SAVED file (and, for the
change request, the build-phase file and the broker's own call log), opens it
in the real app on the checker's own sidecar, and measures the sidecar's exact
STEP export. Run with the sidecar venv's python:
  check_cam.py --doc saved.json --work DIR --url http://localhost:5471
      [--phase change --prior build.json --prior-work DIR --calls calls.jsonl --since T --until T]
"""
from __future__ import annotations

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import geom_cam  # noqa: E402
from check_enclosure import edit_checks, measure, near  # noqa: E402

# expected (PREREG-cam.md)
BUILD = {"thickness": 6.0, "baseR": 20.0, "noseR": 6.0, "noseDist": 28.0}
CHANGE = {"thickness": 6.0, "baseR": 20.0, "noseR": 5.0, "noseDist": 32.0}
BORE_R, HUB_R, HUB_H = 4.0, 8.0, 5.0
T_DIM, T_POS = 0.05, 0.1


def check_part(m, app, want):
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
    if m is None:
        add("measured", False, "could not measure the part")
        return c
    add("thickness", near(m.get("thickness"), want["thickness"], T_DIM), f"plate {m.get('thickness')}, want {want['thickness']} +/-{T_DIM}")
    o = m.get("outline")
    shape_ok = bool(o) and len(o["arcs"]) == 2 and len(o["lines"]) == 2 and not o["other"]
    add("outlineShape", shape_ok,
        "no outline" if not o else f"{len(o['arcs'])} arcs, {len(o['lines'])} lines, other {o['other']} (want 2 arcs + 2 lines)")
    if shape_ok and "base" in m:
        b, n = m["base"], m["nose"]
        add("baseCircle", near(b["r"], want["baseR"], T_DIM), f"r {b['r']:.4f}, want {want['baseR']} +/-{T_DIM}")
        add("nose", near(n["r"], want["noseR"], T_DIM) and near(n["dist"], want["noseDist"], T_DIM),
            f"r {n['r']:.4f} at {n['dist']:.4f} from the centre, want r {want['noseR']} at {want['noseDist']} +/-{T_DIM}")
        fl = m["flanks"]
        add("flanksTangent", all(near(f["toBase"], b["r"], T_DIM) and near(f["toNose"], n["r"], T_DIM) for f in fl),
            "; ".join(f"line {f['toBase']:.4f} from the base centre, {f['toNose']:.4f} from the nose centre" for f in fl))
    else:
        for name in ("baseCircle", "nose", "flanksTangent"):
            add(name, False, "the outline is not two arcs and two lines")
    holes = m.get("plateHoles") or []
    rh = [geom_cam.round_hole(h) for h in holes]
    add("bore", len(holes) == 1 and rh[0] is not None and near(rh[0][0], BORE_R, T_DIM) and rh[0][1] <= T_POS,
        f"{len(holes)} holes in the plate: {rh}; want one, r {BORE_R} on the axis")
    hub = m.get("hub")
    hub_ok = bool(hub) and hub["outer"] is not None and len(hub["outer"]) == 1 \
        and near(hub["outer"][0]["r"], HUB_R, T_DIM) and math_hypot(hub["outer"][0]) <= T_POS
    hub_bore = bool(hub) and len(hub["holes"]) == 1 and geom_cam.round_hole(hub["holes"][0]) is not None \
        and near(geom_cam.round_hole(hub["holes"][0])[0], BORE_R, T_DIM) and geom_cam.round_hole(hub["holes"][0])[1] <= T_POS
    add("hub", hub_ok and near(m.get("hubH"), HUB_H, T_DIM) and not m.get("extraUpFaces"),
        f"hub height {m.get('hubH')}, outer {None if not hub else hub['outer']}, other +Z faces {m.get('extraUpFaces')}")
    add("boreThroughHub", hub_bore, f"hub holes {None if not hub else [geom_cam.round_hole(h) for h in hub['holes']]}")
    return c


def math_hypot(a):
    return (a["cx"] ** 2 + a["cy"] ** 2) ** 0.5


def param_roles(base_m, app):
    roles = {"thickness": [], "baseDiameter": [], "noseDiameter": [], "noseDistance": []}
    rows = []
    if not base_m or "nose" not in base_m:
        return roles, rows
    for p in app.get("perturb", []):
        if not p.get("ok"):
            rows.append({"param": p["param"], "skipped": p.get("error")})
            continue
        try:
            pm, probs = geom_cam.analyse(p["step"])
        except Exception as e:
            rows.append({"param": p["param"], "skipped": f"analysis: {e}"})
            continue
        if not pm or "nose" not in pm:
            rows.append({"param": p["param"], "skipped": "; ".join(probs) or "not measurable"})
            continue
        r = {"param": p["param"], "dT": pm["thickness"] - base_m["thickness"],
             "dBase": pm["base"]["r"] - base_m["base"]["r"], "dNoseR": pm["nose"]["r"] - base_m["nose"]["r"],
             "dNoseDist": pm["nose"]["dist"] - base_m["nose"]["dist"]}
        rows.append(r)
        for role, k in (("thickness", "dT"), ("baseDiameter", "dBase"), ("noseDiameter", "dNoseR"), ("noseDistance", "dNoseDist")):
            if abs(r[k]) > 0.01:
                roles[role].append(p["param"])
    return roles, rows


def sketch_kept(before_doc, after_doc):
    """Every build-phase sketch is still there, with every entity it had."""
    bs = {f["id"]: f for f in before_doc["features"] if f["type"] == "sketch"}
    af = {f["id"]: f for f in after_doc["features"]}
    lost = {}
    for sid, s in bs.items():
        a = af.get(sid)
        if not a or a["type"] != "sketch":
            lost[sid] = "sketch gone"
            continue
        have = {e["id"] for e in a.get("entities", [])}
        gone = [e["id"] for e in s.get("entities", []) if e["id"] not in have]
        if gone:
            lost[sid] = gone
    return {"check": "sketchKept", "ok": not lost and bool(bs),
            "detail": f"{len(bs)} build sketches; lost: {lost}" if bs else "the build phase made no sketch"}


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
    m, probs = geom_cam.analyse(app["step"]) if app.get("step") else (None, ["nothing exported"])
    want = BUILD if a.phase == "build" else CHANGE
    checks = check_part(m, app, want)
    roles, rows = param_roles(m, app)
    for role, names in roles.items():
        checks.append({"check": f"param:{role}", "ok": bool(names), "detail": ", ".join(names) or "no named parameter, nudged +1, changes it"})
    if a.phase == "change":
        before_doc = json.load(open(a.prior))
        after_doc = json.load(open(a.doc))
        checks += edit_checks(before_doc, app, a.calls, a.since, a.until)
        checks.append(sketch_kept(before_doc, after_doc))
    verdict = {"doc": a.doc, "phase": a.phase, "pass": all(x["ok"] for x in checks),
               "failing": [x["check"] for x in checks if not x["ok"]], "checks": checks,
               "problems": probs, "paramEffects": rows, "measured": m}
    json.dump(verdict, open(os.path.join(a.work, "verdict.json"), "w"), indent=1, default=str)
    print(json.dumps({k: verdict[k] for k in ("doc", "phase", "pass", "failing")}))
    for x in checks:
        print(("PASS " if x["ok"] else "FAIL ") + x["check"] + "  " + x["detail"][:300])


if __name__ == "__main__":
    main()
