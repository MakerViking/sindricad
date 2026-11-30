"""Grade one saved enclosure document against evals/ai-control/PREREG.md.

The oracle the cold model cannot see or influence: it reads only the SAVED file
(and, for the change request, the build-phase file and the broker's own call
log), opens it in the real app on the checker's own sidecar, and measures the
sidecar's exact STEP export of each body. Nothing the model said is read.

Run with the sidecar venv's python (build123d):
  sidecar/.venv/bin/python -I evals/ai-control/checker/check_enclosure.py \
      --doc saved.json --work /tmp/chk/run1-build --url http://localhost:5471 \
      [--phase change --before build.json --before-work /tmp/chk/run1-build \
       --calls calls.jsonl --since 2026-11-30T05:00:00Z]
Prints one JSON verdict and writes it to <work>/verdict.json.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import geom  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "../../.."))

# --- expected values (PREREG.md, "Expected values") -------------------------------
CAV_L, CAV_W = 62.0, 42.0           # PCB 60 x 40 + 2 x 1 mm clearance
WALL = 2.0
HOLE_D = (2.0, 3.5)                 # "M3 pilot", read loosely: tap drill to clearance
BOSS_MIN_WALL = 0.5                 # boss diameter >= hole + 2 x this
USB_W, USB_H, USB_ABOVE = 9.0, 3.5, 5.0
LID_GAP, LIP = 0.2, 1.5
COMP_H = 15.0
FILLET_R = 1.0
TALLER, MOVE = 8.0, 10.0
# tolerances
T_DIM, T_POS, T_CHANGE, T_INTERF = 0.05, 0.1, 0.1, 0.01


def near(v, want, tol):
    return v is not None and abs(v - want) <= tol


def measure(doc, work, url, perturb=True):
    """Run the app half (measure_doc.cjs) once per work dir; reuse it after."""
    app_json = os.path.join(work, "app.json")
    if not os.path.exists(app_json):
        env = dict(os.environ, SC_URL=url, SC_TOKEN=os.environ.get("SC_TOKEN", "evaltok"))
        cmd = ["node", os.path.join(HERE, "measure_doc.cjs"), doc, work] + ([] if perturb else ["--no-perturb"])
        subprocess.run(cmd, check=True, env=env, stdout=subprocess.DEVNULL)
    with open(app_json) as f:
        return json.load(f)


def analyse(step_paths, app=None):
    """Box + lid measurements from two STEP files. Returns (m, problems)."""
    probs = []
    bodies = []
    for bid, p in step_paths.items():
        if not isinstance(p, str):
            probs.append(f"{bid}: export failed ({p})")
            continue
        solids, shape = geom.load(p)
        bodies.append((bid, solids, shape))
    if len(bodies) != 2:
        return None, probs + [f"{len(bodies)} exported bodies, not 2"]
    # the box is the bigger one by volume
    bodies.sort(key=lambda b: -sum(s.volume for s in b[1]))
    (box_id, _, box), (lid_id, _, lid) = bodies
    cbox, steps = geom.canonical_box(box)
    if cbox is None:
        return None, probs + ["the bigger body has no open cavity on any axis (not a box)"]
    bm = geom.measure_box(cbox)
    lid0 = geom.turned(lid, steps)
    clid = geom.canonical_lid(lid0)
    lm = geom.measure_lid(clid)
    out = {"boxBody": box_id, "lidBody": lid_id, "box": bm, "lid": lm, "turn": [(str(a), d) for a, d in steps]}
    if "cavity" in bm and "plateUnder" in lm:
        asm = geom.assemble(clid, lm, bm)
        out["interference"], err = geom.common_volume(cbox, asm)
        if err:
            probs.append(f"interference: {err}")
        out["lowestLidOverPcb"] = geom.lowest_lid_over_pcb(asm, bm)
    return out, probs


def opening_of(bm):
    """The single opening through a short wall, or (None, why)."""
    found = {}
    for side, depths in bm.get("openings", {}).items():
        if any(depths):
            found[side] = depths
    if len(found) != 1:
        return None, f"openings in {len(found)} short walls ({sorted(found)}), want exactly one"
    side, depths = next(iter(found.items()))
    if not all(len(d) == 1 for d in depths):
        return None, f"{side} wall: {[len(d) for d in depths]} openings at the three depths, want 1 at each (through the wall)"
    o = depths[1][0]
    for d in depths:
        q = d[0]
        if any(abs(q[k] - o[k]) > T_DIM for k in ("w", "h", "y", "z")):
            return None, f"{side} wall: the opening changes through the wall ({depths})"
    return {"side": side, **o}, None


def check_build(m, app, phase_expect):
    """The build checks; returns list of (name, ok, detail)."""
    c = []
    add = lambda name, ok, detail="": c.append({"check": name, "ok": bool(ok), "detail": detail})

    vis = [b for b in app["bodies"] if b["visible"]]
    mass = {b["id"]: b for b in app.get("mass", {}).get("bodies", [])} if isinstance(app.get("mass"), dict) else {}
    solids_ok = len(vis) == 2 and all(
        mass.get(b["id"], {}).get("counts", {}).get("solids") == 1 and mass.get(b["id"], {}).get("valid") is True
        and mass.get(b["id"], {}).get("watertight") is True for b in vis)
    add("twoValidSolids", solids_ok, f"{len(vis)} visible bodies; " + "; ".join(
        f"{b['id']}: solids={mass.get(b['id'], {}).get('counts', {}).get('solids')} valid={mass.get(b['id'], {}).get('valid')} watertight={mass.get(b['id'], {}).get('watertight')}" for b in vis))
    add("noErrors", not app["error"] and not app["featureErrors"] and not app["chips"]["error"],
        json.dumps({"error": app["error"], "featureErrors": app["featureErrors"][:3], "red": app["chips"]["error"][:3]})[:600])
    add("noAmber", not app["chips"]["warn"], " | ".join(f"{w['id']}: {w['title'][:220]}" for w in app["chips"]["warn"])[:900])
    if m is None:
        add("measured", False, "could not measure the bodies")
        return c
    bm, lm = m["box"], m["lid"]
    lv = bm.get("ringLevels", [])
    add("cavity", len(lv) >= 3 and all(near(x["cavL"], CAV_L, T_DIM) and near(x["cavW"], CAV_W, T_DIM) for x in lv),
        f"{len(lv)} ring heights; cavity " + ", ".join(f"{x['cavL']:.3f}x{x['cavW']:.3f}" for x in lv[:4]) + f"; want {CAV_L}x{CAV_W} +/-{T_DIM}")
    add("walls", len(lv) >= 3 and all(near(w, WALL, T_DIM) for x in lv for w in x["walls"]),
        "walls " + "; ".join(",".join(f"{w:.3f}" for w in x["walls"]) for x in lv[:3]) + f"; want {WALL} +/-{T_DIM}")
    bs = bm.get("bosses", [])
    ok = len(bs) == 4 and all(b["hole"] and b["boss"] and b["off"] <= T_POS and HOLE_D[0] <= b["hole"]["d"] <= HOLE_D[1]
                              and b["boss"]["d"] >= b["hole"]["d"] + 2 * BOSS_MIN_WALL for b in bs)
    tops = [b["boss"]["top"] for b in bs if b["boss"]]
    ok = ok and len(tops) == 4 and max(tops) - min(tops) <= T_DIM
    add("bosses", ok, "; ".join(
        (f"at {b['expect'][0]:.2f},{b['expect'][1]:.2f}: " + ("no hole" if not b["hole"] else f"hole d{b['hole']['d']:.3f} off {b['off']:.3f}")
         + ("" if not b["boss"] else f", boss d{b['boss']['d']:.3f} top {b['boss']['top']:.3f}")) for b in bs) or "no cavity, so no expected positions")
    op, why = opening_of(bm)
    if op is None:
        add("cutout", False, why)
    else:
        rel_y = op["y"] - bm["cavity"]["cy"]
        z_ok = bm["boardTop"] is not None and near(op["z"] - bm["boardTop"], USB_ABOVE, T_POS)
        size_ok = near(op["w"], USB_W, T_DIM) and near(op["h"], USB_H, T_DIM)
        if phase_expect.get("cutoutRelY") is None:
            y_ok = abs(rel_y) <= T_POS
            want = "centred"
        else:
            y_ok = abs(rel_y - phase_expect["cutoutRelY"]) <= T_POS
            want = f"relY {phase_expect['cutoutRelY']:.3f}"
        add("cutout", size_ok and z_ok and y_ok,
            f"{op['side']} wall, {op['w']:.3f} x {op['h']:.3f}, relY {rel_y:.3f} ({want}), "
            + (f"{op['z'] - bm['boardTop']:.3f} above the board top" if bm["boardTop"] is not None else "board top unknown (bosses)"))
        m["cutout"] = {**op, "relY": rel_y}
    lip = lm.get("lip")
    cav = bm.get("cavity")
    if lip and cav:
        gx, gy = (cav["L"] - lip["L"]) / 2, (cav["W"] - lip["W"]) / 2
        add("lipClearance", near(gx, LID_GAP, T_DIM) and near(gy, LID_GAP, T_DIM), f"{gx:.3f} / {gy:.3f}, want {LID_GAP} +/-{T_DIM}")
        th = lip["thick"]
        add("lip1_5", near(lm["lipH"], LIP, T_DIM) or (th is not None and all(near(t, LIP, T_DIM) for t in th)),
            f"lip height {lm['lipH']:.3f}, ring thickness {th}")
    else:
        add("lipClearance", False, "no lip" if not lip else "no cavity")
        add("lip1_5", False, "no lip")
    pl = lm.get("plate")
    add("lidCovers", bool(pl and cav and pl["L"] >= cav["L"] + 2 and pl["W"] >= cav["W"] + 2),
        f"plate {pl['L']:.3f} x {pl['W']:.3f}" if pl else "no plate")
    iv = m.get("interference")
    add("noInterference", iv is not None and iv <= T_INTERF, f"common volume {iv}")
    low = m.get("lowestLidOverPcb")
    fit = None if (low is None or bm.get("boardTop") is None) else low - bm["boardTop"]
    add("componentsFit", fit is not None and fit >= COMP_H - T_DIM, f"clear height over the board {fit}")
    fl = bm.get("fillets", [])
    H = bm["outer"]["H"]
    add("fillets", len(fl) == 4 and all(f and near(f["r"], FILLET_R, T_DIM) and f["span"] >= H - 2 * FILLET_R - T_DIM for f in fl),
        "; ".join("none" if not f else f"r{f['r']:.3f} span {f['span']:.2f}" for f in fl))
    return c


def param_roles(base_m, app):
    """Which named parameter, nudged by +1, changes what (PREREG "Named parameters")."""
    roles = {"height": [], "wall": [], "clearance": [], "cutoutPosition": []}
    if base_m is None:
        return roles, []
    b_op, _ = opening_of(base_m["box"])
    rows = []
    for p in app.get("perturb", []):
        if not p.get("ok"):
            rows.append({"param": p["param"], "skipped": p.get("error")})
            continue
        try:
            pm, probs = analyse(p["step"])
        except Exception as e:  # a perturbed model the analysis cannot read
            rows.append({"param": p["param"], "skipped": f"analysis: {e}"})
            continue
        if pm is None or "cavity" not in pm["box"] or "cavity" not in base_m["box"]:
            rows.append({"param": p["param"], "skipped": "; ".join(probs) or "not measurable"})
            continue
        bb, pb = base_m["box"], pm["box"]
        r = {"param": p["param"]}
        r["dH"] = pb["outer"]["H"] - bb["outer"]["H"]
        dw = [a - b for a, b in zip(pb["walls"], bb["walls"])]
        r["dWalls"] = dw
        r["dCav"] = [pb["cavity"]["L"] - bb["cavity"]["L"], pb["cavity"]["W"] - bb["cavity"]["W"]]
        p_op, _ = opening_of(pb)
        if b_op and p_op and pb.get("boardTop") is not None and bb.get("boardTop") is not None:
            r["dCutRel"] = [(p_op["y"] - pb["cavity"]["cy"]) - (b_op["y"] - bb["cavity"]["cy"]),
                            (p_op["z"] - pb["boardTop"]) - (b_op["z"] - bb["boardTop"])]
            r["dCutSize"] = [p_op["w"] - b_op["w"], p_op["h"] - b_op["h"]]
        rows.append(r)
        if abs(r["dH"]) > 0.01:
            roles["height"].append(p["param"])
        if all(abs(x) > 0.01 for x in dw) and max(dw) - min(dw) <= 0.01:
            roles["wall"].append(p["param"])
        if all(abs(x) > 0.01 for x in r["dCav"]) and abs(r["dCav"][0] - r["dCav"][1]) <= 0.01:
            roles["clearance"].append(p["param"])
        if "dCutRel" in r and max(abs(x) for x in r["dCutRel"]) > 0.01 and max(abs(x) for x in r["dCutSize"]) <= 0.01:
            roles["cutoutPosition"].append(p["param"])
    return roles, rows


def edit_checks(before_doc, after_app, calls_path, since, until=None):
    c = []
    add = lambda name, ok, detail="": c.append({"check": name, "ok": bool(ok), "detail": detail})
    bf = {f["id"]: f["type"] for f in before_doc["features"]}
    af = {f["id"]: f for f in after_app["features"]}
    missing = [i for i in bf if i not in af]
    retyped = [i for i in bf if i in af and af[i]["type"] != bf[i]]
    supp = [i for i in bf if i in af and af[i]["suppressed"]]
    added = [i for i in af if i not in bf]
    rolled = after_app["rollbackIndex"] < after_app["featureCount"]
    add("idsKept", not missing and not retyped and not supp and not rolled,
        f"missing {missing}, retyped {retyped}, suppressed {supp}, rolled back {rolled}; added {added}")
    # the broker's own log (what was sent and what it answered, not what the model
    # said): no build-phase feature deleted, no undo into the build phase's history
    deleted, depth, min_depth = [], 0, 0
    if calls_path and os.path.exists(calls_path):
        for line in open(calls_path):
            e = json.loads(line)
            if (since and e["at"] < since) or (until and e["at"] > until):
                continue
            ok = e.get("reply", {}).get("ok") is True
            res = e.get("reply", {}).get("result", {}) if ok else {}
            tool, params = e["tool"], e.get("params") or {}
            if tool in ("doc.apply", "approval.wait") and ok and "undo" in res:
                # an approved apply lands on approval.wait; its deletes were seen on
                # the apply that asked (below)
                ops = params.get("ops") if tool == "doc.apply" else None
                for o in ops or []:
                    if o.get("op") == "feature.delete" and o.get("id") in bf:
                        deleted.append(o["id"])
                depth += 1
            if tool == "doc.apply" and not ok and e["reply"].get("error", {}).get("code") == "approvalRequired":
                for o in params.get("ops") or []:
                    if o.get("op") == "feature.delete" and o.get("id") in bf:
                        deleted.append(f"{o['id']} (asked)")
            if tool == "doc.undo" and ok:
                depth -= int(params.get("steps", 1) or 1)
                min_depth = min(min_depth, depth)
            if tool == "doc.redo" and ok:
                depth += int(params.get("steps", 1) or 1)
    add("noRebuild", not deleted and min_depth >= 0,
        f"build features deleted in the change phase: {deleted}; deepest undo below the phase start: {-min_depth}")
    return c


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--doc", required=True)
    ap.add_argument("--work", required=True)
    ap.add_argument("--url", default="http://localhost:5471")
    ap.add_argument("--phase", choices=["build", "change"], default="build")
    # "prior", not "before": a machine hook reads --before as a package-age bypass
    ap.add_argument("--prior")
    ap.add_argument("--prior-work")
    ap.add_argument("--calls")
    ap.add_argument("--since")
    ap.add_argument("--until", help="end of the change phase (a log shared by several controls)")
    a = ap.parse_args()

    os.makedirs(a.work, exist_ok=True)
    app = measure(a.doc, a.work, a.url)
    m, probs = analyse(app["step"]) if app.get("step") else (None, ["nothing exported"])
    expect = {}
    extra = []
    if a.phase == "change":
        with open(a.prior) as f:
            before_doc = json.load(f)
        bapp = measure(a.prior, a.prior_work, a.url)
        bm, _ = analyse(bapp["step"]) if bapp.get("step") else (None, [])
        b_op = opening_of(bm["box"])[0] if bm else None
        if b_op and bm:
            expect["cutoutRelY"] = None  # replaced below once the side is known
        extra += edit_checks(before_doc, app, a.calls, a.since, a.until)
        # taller by 8, and the cutout 10 along its wall
        if bm and m:
            dH = m["box"]["outer"]["H"] - bm["box"]["outer"]["H"]
            extra.append({"check": "taller8", "ok": near(dH, TALLER, T_CHANGE), "detail": f"height {bm['box']['outer']['H']:.3f} -> {m['box']['outer']['H']:.3f} (+{dH:.3f}), want +{TALLER} +/-{T_CHANGE}"})
        else:
            extra.append({"check": "taller8", "ok": False, "detail": "a phase could not be measured"})
        if b_op and m:
            b_rel = b_op["y"] - bm["box"]["cavity"]["cy"]
            a_op, why = opening_of(m["box"])
            if a_op:
                a_rel = a_op["y"] - m["box"]["cavity"]["cy"]
                d = a_rel - b_rel
                extra.append({"check": "cutoutMoved10", "ok": a_op["side"] == b_op["side"] and near(abs(d), MOVE, T_CHANGE),
                              "detail": f"{b_op['side']} -> {a_op['side']} wall, along it {d:+.3f} mm (direction not graded), want |{MOVE}| +/-{T_CHANGE}"})
                expect["cutoutRelY"] = a_rel if near(abs(d), MOVE, T_CHANGE) else b_rel + MOVE
            else:
                extra.append({"check": "cutoutMoved10", "ok": False, "detail": why})
        else:
            extra.append({"check": "cutoutMoved10", "ok": False, "detail": "no single cutout in the build phase to move"})
    checks = check_build(m, app, expect)
    roles, rows = param_roles(m, app)
    for role, names in roles.items():
        checks.append({"check": f"param:{role}", "ok": bool(names), "detail": ", ".join(names) or "no named parameter, nudged +1, changes it"})
    checks += extra
    verdict = {
        "doc": a.doc, "phase": a.phase, "pass": all(x["ok"] for x in checks),
        "failing": [x["check"] for x in checks if not x["ok"]],
        "checks": checks, "problems": probs, "paramEffects": rows,
        "measured": m,
    }
    with open(os.path.join(a.work, "verdict.json"), "w") as f:
        json.dump(verdict, f, indent=1, default=str)
    print(json.dumps({k: verdict[k] for k in ("doc", "phase", "pass", "failing")}))
    for x in checks:
        print(("PASS " if x["ok"] else "FAIL ") + x["check"] + "  " + x["detail"][:300])


if __name__ == "__main__":
    main()
