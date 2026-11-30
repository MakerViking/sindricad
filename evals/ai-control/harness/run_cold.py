"""One pre-registered cold run: Claude Code headless, its ONLY tools the SindriCAD
MCP server (the real sindri-mcp shim), against an isolated app instance (see
cold_app.cjs). Message 1 is the task, message 2 the change request, in one
session (stream-json input). Nothing else is said to the model.

Usage: python3 -I run_cold.py <run name> <sidecar port> <vite port> <ctl port> [--model M] [--task cam.md]
Writes /tmp/w2eval/runs/<name>/: transcript.jsonl (Claude's stream-json),
calls.jsonl (every call the broker carried, with its answer), approvals.jsonl,
saves/NN.json, build.json / change.json (the last save of each phase),
build.live.json / change.live.json (the live document at each phase's end),
phase.json (timestamps, costs, turns, exit), and the stack logs.
"""
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
WT = os.path.abspath(os.path.join(HERE, "../../.."))
SHIM = os.path.join(WT, "src-tauri/sindri-mcp/target/release/sindri-mcp")
TASK = os.path.join(HERE, "../" + (sys.argv[sys.argv.index("--task") + 1] if "--task" in sys.argv else "enclosure.md"))
PHASE_CAP_S = 120 * 60  # PREREG: a phase that runs past 120 minutes is stopped and graded as it stands

name, sp, vp, cp = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
model = sys.argv[sys.argv.index("--model") + 1] if "--model" in sys.argv else "claude-opus-5-5"
for p in (sp, vp, cp):
    if p in (5173, 8765):
        sys.exit("refusing the owner's ports")
D = f"/tmp/w2eval/runs/{name}"
if os.path.exists(D):
    sys.exit(f"{D} exists: a run is never re-used or retried (PREREG)")
os.makedirs(D)
log = open(f"{D}/harness.log", "a", buffering=1)


def say(*a):
    line = time.strftime("%H:%M:%S ") + " ".join(str(x) for x in a)
    print(line, flush=True)
    log.write(line + "\n")


def now_iso():
    t = time.time()
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t)) + f".{int((t % 1) * 1000):03d}Z"


def task_texts(save_path):
    text = open(TASK).read()
    quotes = re.findall(r"^> (.+)$", text, flags=re.M)
    assert len(quotes) == 2, quotes
    m1 = quotes[0] + "\n\n" + f"Build it in the SindriCAD document that is open now, and save the document when you are done (it saves to {save_path})."
    m2 = quotes[1] + "\n\n" + "Save the document again when you are done."
    return m1, m2


procs = []


def cleanup():
    for p in reversed(procs):
        try:
            os.killpg(p.pid, signal.SIGTERM)
        except Exception:
            pass
    time.sleep(2)
    for p in reversed(procs):
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except Exception:
            pass


def wait_for(path, pat, secs):
    t0 = time.time()
    while time.time() - t0 < secs:
        if os.path.exists(path) and re.search(pat, open(path, errors="replace").read()):
            return True
        time.sleep(1)
    return False


try:
    # 1. the stack: the worktree's sidecar + vite on their own ports
    st = subprocess.Popen([f"{HERE}/stack.sh", str(sp), str(vp), f"{D}/stack"], stdout=open(f"{D}/stack.out", "w"),
                          stderr=subprocess.STDOUT, start_new_session=True)
    procs.append(st)
    if not wait_for(f"{D}/stack.out", r"STACK UP", 240):
        raise SystemExit("stack did not come up")
    # 2. the app: an empty document whose file is enclosure.sindri
    save_path = f"{D}/{os.path.splitext(os.path.basename(TASK))[0]}.sindri"
    app = subprocess.Popen(["node", f"{HERE}/cold_app.cjs", "--url", f"http://localhost:{vp}", "--token", "evaltok",
                            "--sock", f"{D}/agent.sock", "--handshake", f"{D}/handshake.json", "--log", D,
                            "--save", save_path, "--ctl", str(cp)],
                           stdout=open(f"{D}/app.out", "w"), stderr=subprocess.STDOUT, start_new_session=True)
    procs.append(app)
    if not wait_for(f"{D}/app.out", r"READY", 180):
        raise SystemExit("app did not come up")
    say("app up", name)

    # 3. the cold model: an EMPTY temp dir, no user/project/local settings (so no
    # hooks, no CLAUDE.md, no skills, no memory), only this MCP server, no
    # built-in tools, permissions that never prompt (anything unlisted is denied)
    cwd = tempfile.mkdtemp(prefix=f"w2cold-{name}-")
    cfg = f"{D}/mcp.json"
    json.dump({"mcpServers": {"sindricad": {"command": SHIM, "args": [], "env": {"SINDRI_AGENT_HANDSHAKE": f"{D}/handshake.json"}}}}, open(cfg, "w"))
    env = {k: os.environ[k] for k in ("HOME", "USER", "LANG", "ANTHROPIC_BASE_URL") if k in os.environ}
    env["PATH"] = "/usr/bin:/bin:" + os.path.expanduser("~/.local/bin")
    cmd = ["claude", "-p", "--model", model, "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
           "--setting-sources", "", "--strict-mcp-config", "--mcp-config", cfg, "--tools", "",
           "--allowedTools", "mcp__sindricad", "--disallowedTools", "Bash Read Edit Write WebFetch WebSearch Glob Grep Agent NotebookEdit Skill",
           "--permission-mode", "dontAsk", "--disable-slash-commands", "--include-hook-events", "--no-session-persistence"]
    json.dump({"cmd": cmd, "cwd": cwd, "env": sorted(env)}, open(f"{D}/claude-cmd.json", "w"), indent=1)
    cl = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=open(f"{D}/claude.err", "w"),
                          text=True, bufsize=1, start_new_session=True)
    procs.append(cl)
    tr = open(f"{D}/transcript.jsonl", "w", buffering=1)
    m1, m2 = task_texts(save_path)
    phases = {"task": os.path.basename(TASK)}

    def saves():
        return sorted(os.listdir(f"{D}/saves")) if os.path.isdir(f"{D}/saves") else []

    def run_phase(key, text):
        n0 = len(saves())
        t0 = time.time()
        phases[key] = {"start": now_iso(), "savesBefore": n0}
        cl.stdin.write(json.dumps({"type": "user", "message": {"role": "user", "content": text}}) + "\n")
        cl.stdin.flush()
        result = None
        import selectors
        sel = selectors.DefaultSelector()
        sel.register(cl.stdout, selectors.EVENT_READ)
        while True:
            left = PHASE_CAP_S - (time.time() - t0)
            if left <= 0:
                phases[key]["capped"] = True
                say(key, "hit the phase cap")
                break
            if not sel.select(timeout=min(left, 30)):
                continue
            line = cl.stdout.readline()
            if not line:
                phases[key]["exited"] = cl.poll()
                break
            tr.write(line)
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if ev.get("type") == "result":
                result = ev
                break
        sel.unregister(cl.stdout)
        phases[key]["end"] = now_iso()
        phases[key]["seconds"] = round(time.time() - t0, 1)
        if result:
            phases[key].update({k: result.get(k) for k in ("subtype", "is_error", "num_turns", "total_cost_usd", "duration_ms", "usage")})
            phases[key]["final"] = (result.get("result") or "")[:4000]
        # what the user would have: the last save of the phase, and the live document
        new = saves()[n0:]
        phases[key]["saves"] = new
        if new:
            shutil.copy(f"{D}/saves/{new[-1]}", f"{D}/{key}.json")
        import urllib.request
        with urllib.request.urlopen(f"http://127.0.0.1:{cp}/snapshot", timeout=120) as r:
            open(f"{D}/{key}.live.json", "w").write(r.read().decode())
        json.dump(phases, open(f"{D}/phase.json", "w"), indent=1)
        say(key, "done", phases[key].get("subtype"), "turns", phases[key].get("num_turns"), "cost", phases[key].get("total_cost_usd"), "saves", new)

    run_phase("build", m1)
    if cl.poll() is None:
        run_phase("change", m2)
    cl.stdin.close()
    try:
        cl.wait(timeout=60)
    except subprocess.TimeoutExpired:
        pass
    phases["exit"] = cl.poll()
    json.dump(phases, open(f"{D}/phase.json", "w"), indent=1)
    shutil.rmtree(cwd, ignore_errors=True)
finally:
    cleanup()
    say("stopped", name)
