#!/usr/bin/env python
"""Run mesh cases through the product's real import path and record one JSON line each.

    python tools/mesh_eval/run_eval.py --cases ROOT [--cases ROOT2] --run-id ID
        [--jobs 4] [--mem-gb 8] [--probe-cap 120] [--post-cap 600]
        [--no-score] [--no-probes] [--only SUBSTR] [--limit N] [--resume]

Run it with the sidecar venv python from the `sidecar` directory. Every case runs in a FRESH
subprocess (import + rebuild + score) under `prlimit --as`, killed at the product's own stall
budget (`server._mesh_import_budget(ntri)`) for the import. Split probes (three bbox mid planes)
run in one further subprocess each, with their own time cap. A crash, timeout or OOM is a
recorded result, never a missing line. Results: <data>/runs/<id>/results.jsonl and
<data>/runs/<id>/<case_id>/{result.brep,worker.json,worker.log}.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
SIDECAR = os.path.dirname(os.path.dirname(HERE))
DATA_ROOT = os.path.expanduser("~/.cache/sindri-mesh-corpus/v1")
MESH_NAMES = ("mesh.stl", "mesh.3mf", "mesh.obj")
NOISE = re.compile(r"^Fontconfig ")
PROBES = (("X", [1, 0, 0], [0, 1, 0]), ("Y", [0, 1, 0], [0, 0, 1]), ("Z", [0, 0, 1], [1, 0, 0]))


# ---------------------------------------------------------------- helpers

def _jsonable(o):
    if isinstance(o, dict):
        return {str(k): _jsonable(v) for k, v in o.items()}
    if isinstance(o, (list, tuple, set)):
        return [_jsonable(v) for v in o]
    if isinstance(o, float):
        return o if o == o and abs(o) != float("inf") else None
    if isinstance(o, (int, str, bool)) or o is None:
        return o
    try:
        import numpy as np
        if isinstance(o, np.generic):
            return _jsonable(o.item())
        if isinstance(o, np.ndarray):
            return _jsonable(o.tolist())
    except Exception:
        pass
    return str(o)


def _write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(_jsonable(obj), fh)
    os.replace(tmp, path)


def _run_env():
    """What a run was made WITH, written into every result line (recognition design S0): runs made
    under different flags or code could not be told apart. Every V_* / SINDRI_* variable, the
    sidecar's commit, and its uncommitted diff (the stat summary plus a hash of the full diff)."""
    import hashlib

    env = {k: v for k, v in sorted(os.environ.items()) if k.startswith(("V_", "SINDRI_"))}

    def git(*a):
        try:
            return subprocess.run(["git", "-C", SIDECAR] + list(a), capture_output=True, text=True,
                                  timeout=60).stdout
        except (OSError, subprocess.SubprocessError):
            return ""

    diff = git("diff", "--", ".")
    untracked = git("ls-files", "--others", "--exclude-standard", "--", ".")
    h = hashlib.sha1(diff.encode())
    for rel in sorted(untracked.split()):
        if rel.endswith(".py"):
            try:
                h.update(rel.encode() + open(os.path.join(SIDECAR, rel), "rb").read())
            except OSError:
                pass
    stat = git("diff", "--stat", "--", ".").strip().splitlines()
    # the code itself, git or not (a run from a snapshot copy of the sidecar has no repository)
    code = hashlib.sha1()
    for n in sorted(os.listdir(SIDECAR)):
        if n.endswith(".py"):
            try:
                code.update(n.encode() + open(os.path.join(SIDECAR, n), "rb").read())
            except OSError:
                pass
    return {"env": env, "sidecar": SIDECAR, "git_rev": git("rev-parse", "HEAD").strip(),
            "git_diff_stat": stat[-1].strip() if stat else "", "git_diff_sha1": h.hexdigest(),
            "sidecar_py_sha1": code.hexdigest()}


def _rss_mb():
    import resource
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0


def rung_key(payload):
    """One short, deterministic label for what the importer returned (the 'rung' for now;
    the R0..R4 ladder arrives with M2). Built only from payload fields."""
    if not payload:
        return "none"
    ref = payload.get("reference")
    if payload.get("meshOnly") or ref:
        why = ref.get("why") if isinstance(ref, dict) else ref
        return "reference:%s" % (why or "meshOnly")
    parts = []
    if payload.get("fitted"):
        parts.append("fitted")
    else:
        parts.append("faceted" if payload.get("faceted") else "planar")
    if payload.get("replaned"):
        parts.append("replaned")
    if payload.get("fitSkipped"):
        sk = payload["fitSkipped"]
        parts.append("skipped:%s" % (sk if isinstance(sk, str) else json.dumps(_jsonable(sk), sort_keys=True)))
    if payload.get("solid") is False:
        parts.append("shell")
    return "+".join(parts)


# ---------------------------------------------------------------- worker side

def _bbox_of(path):
    from OCP.BRep import BRep_Builder  # noqa: F401
    from OCP.BRepBndLib import BRepBndLib
    from OCP.BRepTools import BRepTools
    from OCP.Bnd import Bnd_Box
    from OCP.TopoDS import TopoDS_Shape
    s = TopoDS_Shape()
    from OCP.BRep import BRep_Builder as B
    if not BRepTools.Read_s(s, path, B()):
        raise RuntimeError("cannot read " + path)
    bb = Bnd_Box()
    BRepBndLib.Add_s(s, bb)
    x0, y0, z0, x1, y1, z1 = bb.Get()
    return [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2]


def _body_valid(shape):
    try:
        return bool(shape.is_valid)
    except Exception:
        return False


def worker_main(a):
    """Import + rebuild + score one case. Writes worker.json after every stage so a kill
    leaves the stages that finished."""
    sys.path.insert(0, SIDECAR)
    sys.path.insert(0, HERE)
    case_dir, out = a.worker, a.out
    os.makedirs(out, exist_ok=True)
    wj = os.path.join(out, "worker.json")
    rec = {"stage": "starting", "t_start": time.time()}
    _write_json(wj, rec)
    mesh = next(os.path.join(case_dir, n) for n in MESH_NAMES if os.path.exists(os.path.join(case_dir, n)))
    fmt = os.path.splitext(mesh)[1][1:]
    try:
        import builder
        from builder import import_geometry, rebuild
    except BaseException as e:  # noqa: BLE001
        rec.update(stage="done", status="harness_error", error="harness: cannot import builder: %r" % (e,))
        _write_json(wj, rec)
        return 0
    rec["stage"] = "importing"
    rec["t_import_start"] = time.time()
    _write_json(wj, rec)
    payload = None
    try:
        t0 = time.perf_counter()
        payload = import_geometry(mesh, fmt)
        rec["import_s"] = time.perf_counter() - t0
        rec["peak_rss_mb_import"] = _rss_mb()
        rec["payload"] = {k: v for k, v in payload.items() if k not in ("geom", "color")}
        rec["geom"] = payload.get("geom")
        rec["rung_key"] = rung_key(payload)
    except MemoryError:
        rec.update(stage="done", status="oom", error="MemoryError during import", peak_rss_mb=_rss_mb())
        _write_json(wj, rec)
        return 0
    except BaseException as e:  # noqa: BLE001
        import traceback
        rec.update(stage="done", status="import_error", error="%s: %s" % (type(e).__name__, e),
                   trace=traceback.format_exc()[-2000:], peak_rss_mb=_rss_mb(),
                   import_s=time.perf_counter() - t0)
        _write_json(wj, rec)
        return 0
    rec["stage"] = "rebuilding"
    rec["t_import_done"] = time.time()
    _write_json(wj, rec)
    result_path = os.path.join(out, "result.brep")
    doc = {"parameters": {}, "features": [
        {"id": "im", "type": "import", "format": fmt, "name": "m", "geom": payload["geom"]}]}
    try:
        t0 = time.perf_counter()
        part, errors, bodies = rebuild(doc)
        rec["rebuild_s"] = time.perf_counter() - t0
        rec["rebuild_errors"] = [str(e) for e in (errors or [])]
        shapes = [b["shape"] for b in (bodies or []) if b.get("shape") is not None]
        rec["bodies"] = len(shapes)
        if shapes:
            from build123d import Compound
            whole = shapes[0] if len(shapes) == 1 else Compound(shapes)
            from OCP.BRepTools import BRepTools
            BRepTools.Write_s(whole.wrapped, result_path)
            rec["result_brep"] = result_path
            rec["result_faces"] = len(whole.faces())
            rec["result_solids"] = len(whole.solids())
            rec["result_valid"] = _body_valid(whole)
            try:
                rec["result_volume"] = float(sum(s.volume for s in shapes))
            except Exception:
                pass
    except MemoryError:
        rec.update(status="oom", error="MemoryError during rebuild")
    except BaseException as e:  # noqa: BLE001
        import traceback
        rec.update(status="rebuild_error", error="%s: %s" % (type(e).__name__, e),
                   trace=traceback.format_exc()[-2000:])
    rec["peak_rss_mb"] = _rss_mb()
    rec["stage"] = "scoring"
    rec["t_score_start"] = time.time()
    _write_json(wj, rec)
    if a.no_score:
        rec["score_skipped"] = "--no-score"
    elif "result_brep" not in rec:
        rec["score_skipped"] = "no result shape"
    else:
        try:
            import score
            t0 = time.perf_counter()
            rec["score"] = _jsonable(score.score_case(result_path, case_dir))
            rec["score_s"] = time.perf_counter() - t0
        except ImportError as e:
            rec["score_skipped"] = "score.py not available: %s" % (e,)
        except MemoryError:
            rec["score_error"] = "MemoryError"
        except BaseException as e:  # noqa: BLE001
            import traceback
            rec["score_error"] = "%s: %s" % (type(e).__name__, e)
            rec["score_trace"] = traceback.format_exc()[-2000:]
    rec["peak_rss_mb"] = _rss_mb()
    rec["stage"] = "done"
    rec.setdefault("status", "ok")
    _write_json(wj, rec)
    return 0


def probe_main(a):
    """One Split probe: rebuild an import + split document at a bbox mid plane. Prints one JSON line."""
    sys.path.insert(0, SIDECAR)
    axis, normal, xdir = next(p for p in PROBES if p[0] == a.probe)
    out = {"axis": axis}
    try:
        wj = json.load(open(os.path.join(a.out, "worker.json")))
        c = _bbox_of(wj["result_brep"])
        import builder  # noqa: F401
        from builder import rebuild
        fmt = wj.get("fmt", "stl")
        doc = {"parameters": {}, "features": [
            {"id": "f1", "type": "import", "format": fmt, "name": "m", "geom": wj["geom"]},
            {"id": "f2", "type": "split", "keep": "both", "groupSides": True, "body": "body1",
             "plane": {"origin": c, "normal": normal, "xdir": xdir}, "offset": 0}]}
        t0 = time.perf_counter()
        _, errors, bodies = rebuild(doc)
        out["seconds"] = time.perf_counter() - t0
        shapes = [b["shape"] for b in (bodies or []) if b.get("shape") is not None]
        out["bodies"] = len(shapes)
        out["valid"] = all(_body_valid(s) for s in shapes) if shapes else False
        out["errors"] = [str(e) for e in (errors or [])][:3]
        out["pass"] = bool(not errors and len(shapes) >= 2 and out["valid"])
    except MemoryError:
        out.update({"pass": False, "error": "MemoryError"})
    except BaseException as e:  # noqa: BLE001
        out.update({"pass": False, "error": "%s: %s" % (type(e).__name__, e)})
    print("PROBE_JSON " + json.dumps(_jsonable(out)), flush=True)
    return 0


# ---------------------------------------------------------------- parent side

def _budgets(ntris):
    """server._mesh_import_budget(ntri) for each count, read from the product (one subprocess)."""
    code = ("import sys,json\nsys.path.insert(0,%r)\nimport server\n"
            "print('BUDGET '+json.dumps({str(n): server._mesh_import_budget(n) for n in json.load(sys.stdin)}))"
            % SIDECAR)
    try:
        r = subprocess.run([sys.executable, "-c", code], input=json.dumps(sorted(set(ntris))),
                           capture_output=True, text=True, cwd=SIDECAR, timeout=300)
        for line in r.stdout.splitlines():
            if line.startswith("BUDGET "):
                return {int(k): v for k, v in json.loads(line[7:]).items()}
        print("warning: could not read server._mesh_import_budget: " + r.stderr[-300:], file=sys.stderr)
    except Exception as e:  # noqa: BLE001
        print("warning: budget lookup failed: %r" % (e,), file=sys.stderr)
    return {n: max(90.0, 5.5 * (min(n, 150000) / 10300.0) ** 2) for n in ntris}  # copy of the formula


def _tail(path, n=12):
    try:
        lines = [l for l in open(path, errors="replace").read().splitlines() if not NOISE.match(l)]
        return "\n".join(lines[-n:])
    except OSError:
        return ""


def _spawn(argv, log, mem_bytes, env):
    cmd = ["prlimit", "--as=%d" % mem_bytes] + argv if mem_bytes else argv
    fh = open(log, "ab")
    return subprocess.Popen(cmd, cwd=SIDECAR, env=env, stdout=fh, stderr=subprocess.STDOUT,
                            start_new_session=True), fh


def _kill(p):
    import signal
    try:
        os.killpg(p.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    p.wait()


def _read_json(path):
    try:
        return json.load(open(path))
    except (OSError, ValueError):
        return None


def run_case(case_dir, case, run_dir, budget, args, env):
    cid = case["id"]
    out = os.path.join(run_dir, cid)
    os.makedirs(out, exist_ok=True)
    for stale in ("worker.json", "result.brep", "worker.log"):
        try:
            os.remove(os.path.join(out, stale))
        except OSError:
            pass
    log = os.path.join(out, "worker.log")
    mem = int(args.mem_gb * (1 << 30))
    t_all = time.time()
    meshfile = next((n for n in MESH_NAMES if os.path.exists(os.path.join(case_dir, n))), None)
    line = {"id": cid, "kind": case.get("kind"), "category": case.get("category"),
            "format": case.get("format"), "ntri": case.get("ntri"), "preset": case.get("preset"),
            "seed": case.get("seed"), "defect": case.get("defect"), "budget_s": budget,
            "case_dir": case_dir}
    if not meshfile:
        line.update(status="no_mesh", error="no mesh.stl/3mf/obj in case dir")
        return line
    p, fh = _spawn([sys.executable, "-I", os.path.abspath(__file__), "--worker", case_dir, "--out", out]
                   + (["--no-score"] if args.no_score else []), log, mem, env)
    status = None
    killed_stage = None
    wj = os.path.join(out, "worker.json")
    while p.poll() is None:
        time.sleep(0.25)
        w = _read_json(wj) or {}
        now = time.time()
        if w.get("stage") == "importing" and now - w.get("t_import_start", now) > budget:
            status, killed_stage = "timeout", "import"
        elif w.get("stage") in ("rebuilding", "scoring") and now - w.get("t_import_done", now) > args.post_cap:
            status, killed_stage = "timeout", w["stage"]
        elif w.get("stage") == "starting" and now - w.get("t_start", now) > 300:
            status, killed_stage = "timeout", "startup"
        if status:
            _kill(p)
            break
    fh.close()
    rc = p.returncode
    w = _read_json(wj) or {}
    geom = w.pop("geom", None)
    if geom is not None:
        w_full = dict(w, geom=geom, fmt=meshfile.rsplit(".", 1)[1])
        _write_json(wj, w_full)  # the probes read the blob hash from here
    line["worker_returncode"] = rc
    if status is None:
        status = w.get("status") or ("ok" if w.get("stage") == "done" else "crash")
    if status == "crash":
        line["error"] = "worker died (rc=%s) in stage %s: %s" % (rc, w.get("stage"), _tail(log))
        if rc is not None and rc < 0 and w.get("stage") in ("importing", "rebuilding", "scoring"):
            line["error"] += " [signal %d]" % -rc
    elif status == "timeout":
        line["error"] = "killed after the %s budget in stage %s" % (
            "%.0f s import" % budget if killed_stage == "import" else "post-import %.0f s" % args.post_cap,
            killed_stage)
    for k in ("error", "trace", "score_error", "score_trace", "score_skipped", "rebuild_errors"):
        if w.get(k):
            line.setdefault(k, w[k])
    line["status"] = status
    line["stage_reached"] = w.get("stage")
    for k in ("import_s", "rebuild_s", "score_s", "peak_rss_mb", "rung_key", "bodies", "result_faces",
              "result_solids", "result_valid", "result_volume"):
        if k in w:
            line[k] = w[k]
    if "peak_rss_mb" not in line and "peak_rss_mb_import" in w:
        line["peak_rss_mb"] = w["peak_rss_mb_import"]
    line["rung"] = w.get("payload")
    if os.path.exists(os.path.join(out, "result.brep")):
        line["result_brep"] = os.path.relpath(os.path.join(out, "result.brep"), os.path.dirname(run_dir))
    sc = w.get("score")
    if isinstance(sc, dict):
        line["score"] = sc
        for k in ("q", "d_vert_max", "d_vert_rms", "r2m_max", "r2m_rms", "sag_excess_max", "valid",
                  "closed", "faces_total", "counts", "excess_by_class", "q_E", "micro_edges",
                  "sag_mesh_excess_max", "r2m_mesh_excess_max", "recovery_rate", "tol_max", "h_rt_max"):
            if k in sc:
                line[k] = sc[k]
    # Split probes
    line["probes"] = {}
    if geom is not None and "result_brep" in w and not args.no_probes and status in ("ok", "rebuild_error"):
        for axis, _n, _x in PROBES:
            plog = os.path.join(out, "probe-%s.log" % axis)
            open(plog, "wb").close()
            pp, pfh = _spawn([sys.executable, "-I", os.path.abspath(__file__), "--probe", axis, "--out", out],
                             plog, mem, env)
            t0 = time.time()
            try:
                pp.wait(timeout=args.probe_cap)
                timed_out = False
            except subprocess.TimeoutExpired:
                _kill(pp)
                timed_out = True
            pfh.close()
            res = None
            for l in open(plog, errors="replace").read().splitlines():
                if l.startswith("PROBE_JSON "):
                    res = json.loads(l[11:])
            if timed_out:
                res = {"axis": axis, "pass": False, "error": "timeout after %.0f s" % args.probe_cap,
                       "seconds": args.probe_cap, "timeout": True}
            elif res is None:
                res = {"axis": axis, "pass": False, "seconds": time.time() - t0,
                       "error": "probe died (rc=%s): %s" % (pp.returncode, _tail(plog, 4))}
            res.pop("axis", None)
            line["probes"][axis] = res
        line["split_pass"] = all(v.get("pass") for v in line["probes"].values())
        line["split_passes"] = sum(1 for v in line["probes"].values() if v.get("pass"))
    line["total_s"] = time.time() - t_all
    return line


def discover(roots):
    seen, out = set(), []

    def visit(d, depth):
        if os.path.isfile(os.path.join(d, "case.json")):
            if d not in seen:
                seen.add(d)
                out.append(d)
            return
        if depth <= 0:
            return
        try:
            names = sorted(os.listdir(d))
        except OSError:
            return
        for n in names:
            p = os.path.join(d, n)
            if os.path.isdir(p) and n != "runs":
                visit(p, depth - 1)

    for r in roots:
        visit(os.path.abspath(os.path.expanduser(r)), 3)
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--cases", action="append", default=[], help="case root (repeatable); a case dir has case.json")
    ap.add_argument("--run-id")
    ap.add_argument("--data-root", default=DATA_ROOT)
    ap.add_argument("--jobs", type=int, default=4)
    ap.add_argument("--mem-gb", type=float, default=8.0, help="prlimit --as per subprocess (0 = none)")
    ap.add_argument("--probe-cap", type=float, default=120.0, help="seconds per Split probe")
    ap.add_argument("--post-cap", type=float, default=600.0, help="seconds for rebuild+score after the import")
    ap.add_argument("--budget-override", type=float, help="import kill seconds instead of the product budget (testing)")
    ap.add_argument("--no-score", action="store_true")
    ap.add_argument("--no-probes", action="store_true")
    ap.add_argument("--only", help="substring of the case id")
    ap.add_argument("--limit", type=int)
    ap.add_argument("--resume", action="store_true", help="skip ids already in results.jsonl")
    ap.add_argument("--worker"), ap.add_argument("--probe"), ap.add_argument("--out")
    a = ap.parse_args(argv)
    if a.worker:
        return worker_main(a)
    if a.probe:
        return probe_main(a)
    if not a.cases or not a.run_id:
        ap.error("--cases and --run-id are required")
    cases = []
    for d in discover(a.cases):
        try:
            c = json.load(open(os.path.join(d, "case.json")))
        except ValueError as e:
            c = {"id": os.path.basename(d), "case_json_error": str(e)}
        c.setdefault("id", os.path.basename(d))
        if a.only and a.only not in c["id"]:
            continue
        cases.append((d, c))
    ids = [c["id"] for _d, c in cases]
    dup = {i for i in ids if ids.count(i) > 1}
    if dup:
        print("error: duplicate case ids across roots: %s" % sorted(dup), file=sys.stderr)
        return 2
    if a.limit:
        cases = cases[:a.limit]
    run_dir = os.path.join(a.data_root, "runs", a.run_id)
    os.makedirs(run_dir, exist_ok=True)
    results = os.path.join(run_dir, "results.jsonl")
    done = set()
    if a.resume and os.path.exists(results):
        done = {json.loads(l)["id"] for l in open(results) if l.strip()}
    cases = [(d, c) for d, c in cases if c["id"] not in done]
    for d, c in cases:  # fill ntri from the file when case.json lacks it
        if not c.get("ntri"):
            try:
                m = next(os.path.join(d, n) for n in MESH_NAMES if os.path.exists(os.path.join(d, n)))
                if m.endswith(".stl") and os.path.getsize(m) >= 84:
                    with open(m, "rb") as fh:
                        fh.seek(80)
                        n = int.from_bytes(fh.read(4), "little")
                    if 84 + 50 * n == os.path.getsize(m):
                        c["ntri"] = n
            except StopIteration:
                pass
    bud = _budgets([int(c.get("ntri") or 0) for _d, c in cases] or [0])
    env = dict(os.environ, SINDRI_BLOB_DIR=os.path.join(run_dir, "blobs"), PYTHONHASHSEED="0",
               OMP_NUM_THREADS=os.environ.get("OMP_NUM_THREADS", "1"))
    os.makedirs(env["SINDRI_BLOB_DIR"], exist_ok=True)
    run_env = _run_env()
    _write_json(os.path.join(run_dir, "run_env.json"), run_env)
    cases.sort(key=lambda dc: -(dc[1].get("ntri") or 0))
    lock = threading.Lock()
    n_done = [0]
    t0 = time.time()

    def one(dc):
        d, c = dc
        try:
            line = run_case(d, c, run_dir, a.budget_override or bud.get(int(c.get("ntri") or 0), 90.0), a, env)
        except BaseException as e:  # noqa: BLE001
            line = {"id": c["id"], "status": "harness_error", "error": "%s: %s" % (type(e).__name__, e)}
        line["run_env"] = run_env
        with lock:
            with open(results, "a") as fh:
                fh.write(json.dumps(_jsonable(line)) + "\n")
            n_done[0] += 1
            print("[%d/%d] %-28s %-12s %-28s imp %5.1fs  %s" % (
                n_done[0], len(cases), line["id"], line.get("status"), line.get("rung_key", "-"),
                line.get("import_s") or 0.0, (line.get("error") or "")[:80].replace("\n", " ")), flush=True)

    print("run %s: %d cases, %d jobs -> %s" % (a.run_id, len(cases), a.jobs, results), flush=True)
    with ThreadPoolExecutor(max_workers=max(1, a.jobs)) as ex:
        list(ex.map(one, cases))
    print("done in %.0f s" % (time.time() - t0))
    return 0


if __name__ == "__main__":
    sys.exit(main())
