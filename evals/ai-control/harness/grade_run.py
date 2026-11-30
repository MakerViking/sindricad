"""Grade one finished cold run (PREREG.md) and tally what it did.

Usage: python3 -I grade_run.py <run dir> [checker url]
Writes <run dir>/grade.json and prints a one-line summary per phase.
"""
import collections
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
phase0 = __import__("json").load(open(f"{sys.argv[1]}/phase.json"))
CHK = os.path.join(HERE, "../checker/" + {"cam.md": "check_cam.py", "panel.md": "check_panel.py", "panel2.md": "check_panel2.py"}.get(phase0.get("task"), "check_enclosure.py"))
PY = os.path.join(HERE, "../../../sidecar/.venv/bin/python")
D = sys.argv[1]
URL = sys.argv[2] if len(sys.argv) > 2 else "http://localhost:5471"
phase = json.load(open(f"{D}/phase.json"))


def check(args, work):
    if os.path.exists(f"{work}/verdict.json"):
        return json.load(open(f"{work}/verdict.json"))
    cmd = ["flock", "/tmp/m3/occt.lock", PY, "-I", CHK, "--url", URL, "--work", work] + args
    subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=open(f"{D}/grade.stderr", "a"), check=False)
    return json.load(open(f"{work}/verdict.json")) if os.path.exists(f"{work}/verdict.json") else {"pass": False, "failing": ["checkerCrashed"]}


out = {"run": os.path.basename(D)}
if os.path.exists(f"{D}/build.json"):
    out["build"] = check(["--doc", f"{D}/build.json"], f"{D}/grade/build")
else:
    out["build"] = {"pass": False, "failing": ["saved"], "note": "no save in the build phase"}
prior = f"{D}/build.json" if os.path.exists(f"{D}/build.json") else f"{D}/build.live.json"
prior_work = f"{D}/grade/build" if os.path.exists(f"{D}/build.json") else f"{D}/grade/build-live"
if "change" in phase and os.path.exists(f"{D}/change.json"):
    out["change"] = check(["--phase", "change", "--doc", f"{D}/change.json", "--prior", prior, "--prior-work", prior_work,
                           "--calls", f"{D}/calls.jsonl", "--since", phase["change"]["start"], "--until", phase["change"]["end"]], f"{D}/grade/change")
else:
    out["change"] = {"pass": False, "failing": ["saved"], "note": "no save in the change phase" if "change" in phase else "the change request was never sent"}

# tallies from the broker's log, per phase
calls = [json.loads(l) for l in open(f"{D}/calls.jsonl")] if os.path.exists(f"{D}/calls.jsonl") else []
calls = [c for c in calls if c.get("via") != "ctl"]
for key in ("build", "change"):
    if key not in phase:
        continue
    lo, hi = phase[key]["start"], phase[key]["end"]
    mine = [c for c in calls if lo <= c["at"] <= hi]
    tools = collections.Counter(c["tool"] for c in mine)
    codes = collections.Counter((c["reply"].get("error") or {}).get("code") for c in mine if c["reply"].get("ok") is False)
    out[key]["stats"] = {
        "toolCalls": len(mine), "byTool": dict(tools), "refusals": dict(codes),
        "turns": phase[key].get("num_turns"), "costUsd": phase[key].get("total_cost_usd"),
        "seconds": phase[key].get("seconds"), "capped": phase[key].get("capped", False), "saves": len(phase[key].get("saves", [])),
    }
json.dump(out, open(f"{D}/grade.json", "w"), indent=1, default=str)
for key in ("build", "change"):
    v = out[key]
    print(f"{out['run']} {key}: {'PASS' if v.get('pass') else 'FAIL'} failing={v.get('failing')} stats={json.dumps(v.get('stats'))}")
