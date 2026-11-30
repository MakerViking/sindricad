"""A readable account of one cold run, for the silent-failure hunt: the model's
words, and every call the broker carried with what it answered.

Usage: python3 -I summarize.py <run dir> [--full]   -> stdout
"""
import json
import sys

D = sys.argv[1]
FULL = "--full" in sys.argv


def short(o, n=260):
    s = json.dumps(o, ensure_ascii=False)
    return s if FULL or len(s) <= n else s[:n] + "…"


calls = [json.loads(l) for l in open(f"{D}/calls.jsonl")]
calls = [c for c in calls if c.get("via") != "ctl"]
events = []
for l in open(f"{D}/transcript.jsonl"):
    try:
        e = json.loads(l)
    except ValueError:
        continue
    if e.get("type") == "assistant":
        for c in e["message"]["content"]:
            if c["type"] == "text" and c["text"].strip():
                events.append(("say", c["text"].strip()))
    elif e.get("type") == "result":
        events.append(("result", f"{e.get('subtype')} turns={e.get('num_turns')} cost={e.get('total_cost_usd')}"))
    elif e.get("type") == "system" and e.get("subtype") not in ("init", "thinking_tokens"):
        events.append(("system", short(e, 300)))
print(f"# {D}: {len(calls)} broker calls")
print("## the model's words (in order)")
for k, t in events:
    print(f"[{k}] {t[:2000] if not FULL else t}")
print("\n## calls")
for i, c in enumerate(calls):
    r = c["reply"]
    p = c.get("params") or {}
    if c["tool"] == "doc.apply":
        ops = [o.get("op") + (":" + o["feature"]["type"] if o.get("feature") else "") + (":" + str(o.get("id")) if o.get("id") else "") for o in p.get("ops", [])]
        what = f"label={p.get('label')!r} ops={ops}"
    else:
        what = short(p, 200)
    if r.get("ok"):
        res = r.get("result") or {}
        keys = {k: res[k] for k in ("created", "parametersCreated", "notes", "warnings") if res.get(k)}
        b = res.get("build") or {}
        for k in ("newFeatureErrors", "newDiagnostics", "brokenReferences"):
            if b.get(k):
                keys[k] = b[k]
        sk = [{"id": s.get("id"), "dof": s.get("dof"), "overDefined": s.get("overDefined")} for s in res.get("sketches", [])]
        if sk:
            keys["sketches"] = sk
        out = "ok " + short(keys, 600 if not FULL else 10**9)
    else:
        e = r.get("error") or {}
        out = f"REFUSED {e.get('code')}: {e.get('message', '')[:400]}"
    print(f"{i:03d} {c['at'][11:19]} {c['tool']} {what}\n     -> {out}")
