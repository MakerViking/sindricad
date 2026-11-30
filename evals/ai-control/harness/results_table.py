"""The per-run table for RESULTS.md from each run's grade.json.
Usage: python3 -I results_table.py <run dir>...   -> markdown on stdout"""
import json
import os
import sys

rows = []
print("| run | build | change | build: calls / turns / min / USD | change: calls / turns / min / USD | refusals by code | approvals |")
print("|---|---|---|---|---|---|---|")
for d in sys.argv[1:]:
    g = json.load(open(f"{d}/grade.json"))
    ph = json.load(open(f"{d}/phase.json"))
    b, c = g["build"], g["change"]
    bs, cs = b.get("stats", {}), c.get("stats", {})
    bcost = bs.get("costUsd") or 0
    ccost = (cs.get("costUsd") or 0) - bcost if cs.get("costUsd") is not None else None  # Claude Code's figure is cumulative per session
    ref = {}
    for s in (bs, cs):
        for k, v in (s.get("refusals") or {}).items():
            ref[k] = ref.get(k, 0) + v
    appr = sum(1 for l in open(f"{d}/approvals.jsonl") if '"allowed"' in l) if os.path.exists(f"{d}/approvals.jsonl") else 0
    fmt = lambda v: "PASS" if v.get("pass") else "FAIL: " + ", ".join(v.get("failing", []))
    st = lambda s, cost: f"{s.get('toolCalls')} / {s.get('turns')} / {round((s.get('seconds') or 0) / 60, 1)} / {cost:.2f}" if s else "-"
    print(f"| {g['run']} | {fmt(b)} | {fmt(c)} | {st(bs, bcost)} | {st(cs, ccost or 0)} | {', '.join(f'{k} {v}' for k, v in sorted(ref.items())) or '-'} | {appr} |")
