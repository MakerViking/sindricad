"""PREREG-cam's secondary measure, from the broker's log: did the BUILD phase
author a sketch and extrude/revolve it (ops that LANDED: an ok doc_apply, or
the approval_wait that landed an asked one), how many sketches sat on a body
face, and how the change was made.

Usage: python3 -I sketch_usage.py <run dir>...   -> one JSON line per run
"""
import json
import sys


def landed_ops(calls, lo, hi):
    asked = {}
    out = []
    for c in calls:
        if c.get("via") == "ctl" or not (lo <= c["at"] <= hi):
            continue
        r = c["reply"]
        if c["tool"] == "doc.apply":
            if r.get("ok"):
                out.append(c["params"].get("ops", []))
            elif (r.get("error") or {}).get("code") == "approvalRequired":
                asked[r["error"]["details"]["approvalId"]] = c["params"].get("ops", [])
        elif c["tool"] == "approval.wait" and r.get("ok") and "undo" in (r.get("result") or {}):
            out.append(asked.get((c.get("params") or {}).get("id"), []))
    return [o for ops in out for o in ops]


for d in sys.argv[1:]:
    ph = json.load(open(f"{d}/phase.json"))
    calls = [json.loads(l) for l in open(f"{d}/calls.jsonl")]
    b = landed_ops(calls, ph["build"]["start"], ph["build"]["end"])
    sk = [o for o in b if o.get("op") == "sketch.create"]
    ex = [o for o in b if o.get("op") == "feature.add" and (o.get("feature") or {}).get("type") in ("extrude", "revolve")]
    row = {"run": d.rstrip("/").split("/")[-1], "usesSketches": bool(sk) and bool(ex),
           "sketches": len(sk), "onFace": sum(1 for o in sk if isinstance(o.get("on"), dict)),
           # a sketch on a construction plane (datum id or alias), not a world plane or a face
           "onDatum": sum(1 for o in sk if isinstance(o.get("on"), str) and o["on"] not in ("XY", "YZ", "XZ")),
           "datumPlanes": sum(1 for o in b if o.get("op") == "feature.add" and (o.get("feature") or {}).get("type") == "datumPlane"),
           "faceSketchExtruded": bool([o for o in sk if isinstance(o.get("on"), dict)]) and bool(ex),
           "extrudeRevolve": len(ex)}
    if "change" in ph:
        c = landed_ops(calls, ph["change"]["start"], ph["change"]["end"])
        row["changeOps"] = sorted({o.get("op") + (":" + o["feature"]["type"] if o.get("feature") else "") for o in c})
        row["changeVia"] = "sketch.edit" if any(o.get("op") == "sketch.edit" for o in c) else (
            "param.set" if any(o.get("op") == "param.set" for o in c) else "other")
        # which sketch ids sit on a body face (from the build-phase save, else the live snapshot)
        import os
        bdoc = f"{d}/build.json" if os.path.exists(f"{d}/build.json") else f"{d}/build.live.json"
        face_ids = {f["id"] for f in json.load(open(bdoc))["features"] if f.get("type") == "sketch" and f.get("face")}
        edits = [o for o in c if o.get("op") == "sketch.edit"]
        row["changeSketchEdits"] = len(edits)
        row["changeSketchEditOnFaceSketch"] = any(o.get("id") in face_ids for o in edits)
        row["changeSketchEditValues"] = any(o.get("values") for o in edits)
    print(json.dumps(row))
