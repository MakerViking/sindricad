"""Generate fixtures/shell_good.json: the Shells `test_shell_result.py` holds
the result checks against (`test_no_good_shell_is_refused`).

A check that refuses a Shell's result (`builder._shell_refuse_wrong`) has to be
shown NOT to refuse the Shells that are right, and "right" cannot come from the
check itself. This file is the other judge. It takes the corpus of the test (72
bodies, up to 7 sets of faces to open, walls of 0.5, 1, 2 and 3.5 mm), asks
`builder._shell_made` for what the kernel makes of each Shell BEFORE any check
has seen it, and keeps a Shell when

  * the kernel made something, and
  * an ORACLE that shares no code with the checks calls it right: 700 random
    points in the body's box, each expected to be material when it is inside
    the body and within 0.85 walls of a face that stays, void when it is more
    than 1.6 walls from all of them (or outside the body), and not counted in
    between. Right is at most 3 % of the material points and 2 % of the void
    points wrong, on at least 8 and 60 points.

Whether the checks ACCEPT a Shell plays no part in that. The first version of
this file kept only Shells `builder._shell` accepted, so a right Shell that a
new check refused dropped out of the file instead of failing the test: a cup
whose wall equals the radius of its bottom fillet was refused as "came back
broken" and nothing said so (review 2027-01). Now such a Shell is in the file,
and the test fails on it unless it is named in the test's own list of Shells
that are refused on purpose, each with its reason. This tool prints the ones
that are refused today, so a new one is seen when the file is made.

What the oracle CANNOT judge, so those Shells are not in the file either way:
a body of several pieces with a face picked on one (it expects every piece
hollowed; the pieces left as they were are tested by name in the test), and
Shells too thin for 8 random points to land in a wall. It measures to the
faces as they are bounded, while the kernel runs a wall on along its surface
past a tangent edge: it is a judge of hollow and of walls, and only a rough
one of the rim of a picked face. That is why the test's list exists.

Every Shell gets its own deep copy of the body, as a rebuild from the document
does: the kernel call can change the tolerances of its input (a vertex left at
10 to 35 mm after a closed curved face was opened), and a second Shell of the
same object is then a different question. And the Shells run in a child
process that is started again after one that takes the kernel down or holds it
for minutes: those are counted, not fatal.

    cd sidecar && .venv/bin/python tools/gen_shell_good.py          # writes the file
    cd sidecar && .venv/bin/python tools/gen_shell_good.py --check  # says what would change
"""

import copy
import json
import os
import random
import select
import subprocess
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))

import builder  # noqa: E402
import test_shell_result as corpus  # noqa: E402

OUT = os.path.join(HERE, "..", "fixtures", "shell_good.json")
WALLS = (0.5, 1.0, 2.0, 3.5)
POINTS = 700


def oracle(shape, out, t, openings, n=POINTS, seed=1):
    """(material points, of them void in `out`, void points, of them material)."""
    from OCP.BRep import BRep_Builder
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
    from OCP.BRepClass3d import BRepClass3d_SolidClassifier
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.TopAbs import TopAbs_IN, TopAbs_ON
    from OCP.TopoDS import TopoDS_Compound
    from OCP.gp import gp_Pnt

    rnd = random.Random(seed)
    opened = [o.wrapped for o in openings]
    stay = TopoDS_Compound()
    bld = BRep_Builder()
    bld.MakeCompound(stay)
    for f in shape.faces():
        if not any(f.wrapped.IsSame(o) for o in opened):
            bld.Add(stay, f.wrapped)

    def state(solids, q):
        found = "out"
        for c in solids:
            c.Perform(gp_Pnt(*q), 1e-7)
            if c.State() == TopAbs_IN:
                return "in"
            if c.State() == TopAbs_ON:
                found = "on"
        return found

    def gap(q, wrapped):
        d = BRepExtrema_DistShapeShape(BRepBuilderAPI_MakeVertex(gp_Pnt(*q)).Vertex(), wrapped)
        return d.Value() if d.IsDone() else None

    was = [BRepClass3d_SolidClassifier(s.wrapped) for s in shape.solids()]
    now = [BRepClass3d_SolidClassifier(s.wrapped) for s in out.solids()]
    bb = shape.bounding_box()
    lo, hi = (bb.min.X, bb.min.Y, bb.min.Z), (bb.max.X, bb.max.Y, bb.max.Z)
    solid = solid_missed = void = void_missed = 0
    for _ in range(n):
        q = tuple(rnd.uniform(lo[i], hi[i]) for i in range(3))
        inside = state(was, q)
        skin = gap(q, shape.wrapped)
        if inside == "on" or skin is None or skin < 0.02:
            continue
        if inside == "out":
            want = "out"
        else:
            wall = gap(q, stay)
            if wall is None:
                continue
            if wall < 0.85 * t:
                want = "in"
            elif wall > 1.6 * t:
                want = "out"
            else:
                continue
        got = state(now, q)
        if got == "on":
            continue
        if want == "in":
            solid += 1
            solid_missed += got != "in"
        else:
            void += 1
            void_missed += got == "in"
    return solid, solid_missed, void, void_missed


def judged_right(solid, solid_missed, void, void_missed):
    """True / False, or None when there are too few points to say."""
    if solid < 8 or solid + void < 60:
        return None
    return solid_missed <= 0.03 * solid and void_missed <= 0.02 * max(1, void)


def _judge(body, idx, t):
    """One Shell, in the child: what the kernel made, what the oracle says of
    it, and whether `builder._shell` keeps it."""
    shape = copy.deepcopy(body)
    try:
        out = builder._shell_made(shape, t, [shape.faces()[k] for k in idx])
    except Exception as ex:
        return {"made": False, "why": str(ex)[:160]}
    rec = {"made": True, "volume": out.volume, "right": None, "refused": None}
    if len(body.solids()) > 1 and idx:
        rec["pieces"] = True
        return rec
    fresh = copy.deepcopy(body)
    rec["right"] = judged_right(*oracle(fresh, out, t, [fresh.faces()[k] for k in idx]))
    again = copy.deepcopy(body)
    try:
        builder._shell(again, t, [again.faces()[k] for k in idx])
    except Exception as ex:
        rec["refused"] = str(ex)[:160]
    return rec


def _cases():
    for bname, body in corpus._bodies():
        for oname, picked in corpus._openings_of(body):
            idx = [k for k, f in enumerate(body.faces()) if any(f.wrapped.IsSame(g.wrapped) for g in picked)]
            for t in WALLS:
                yield "%s | %s | t%g" % (bname, oname, t), body, idx, t


def _child(start):
    """Judge the cases from number `start` on, one line of JSON each, with a
    line BEFORE each that names it: the parent reads whom the kernel took."""
    for i, (name, body, idx, t) in enumerate(_cases()):
        if i < start:
            continue
        print(json.dumps({"at": i, "name": name}), flush=True)
        print(json.dumps(dict(_judge(body, idx, t), i=i, name=name)), flush=True)
    print(json.dumps({"end": True}), flush=True)


def _records(timeout=150.0):
    """Every case's record, from child processes: a new one after each case
    that kills its child or holds it past `timeout` seconds."""
    start, done = 0, False
    while not done:
        p = subprocess.Popen([sys.executable, os.path.abspath(__file__), "--child", str(start)],
                             stdout=subprocess.PIPE)
        fd, buf, at, how = p.stdout.fileno(), b"", None, None
        while not done:
            if not select.select([fd], [], [], timeout)[0]:
                p.kill()
                how = f"still running after {timeout:.0f} s"
                break
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            buf += chunk
            *lines, buf = buf.split(b"\n")
            for line in lines:
                if not line.startswith(b"{"):
                    continue  # the kernel prints too
                rec = json.loads(line)
                if rec.get("end"):
                    done = True
                elif "at" in rec:
                    at = rec
                else:
                    at = None
                    yield rec
        rc = p.wait()
        if done:
            break
        if at is None:
            raise RuntimeError(f"the child stopped between two Shells (exit {rc})")
        yield {"i": at["at"], "name": at["name"], "died": how or (f"signal {-rc}" if rc < 0 else f"exit {rc}")}
        start = at["at"] + 1


def generate(say=print):
    """(good, refused, tally): name -> volume of every Shell the oracle calls
    right; name -> the refusal, for those of them `builder._shell` refuses."""
    good, refused = {}, {}
    tally = {"none": 0, "wrong": 0, "unsure": 0, "pieces": 0, "died": 0}
    for rec in _records():
        name = rec["name"]
        if "died" in rec:
            tally["died"] += 1
            say("the kernel did not come back (%s): %s" % (rec["died"], name))
        elif not rec["made"]:
            tally["none"] += 1
        elif rec.get("pieces"):
            tally["pieces"] += 1
        elif rec["right"] is None:
            tally["unsure"] += 1
        elif not rec["right"]:
            tally["wrong"] += 1
            if rec["refused"] is None:
                say("accepted, and the oracle calls it wrong:", name)
        else:
            good[name] = round(rec["volume"], 6)
            if rec["refused"] is not None:
                refused[name] = rec["refused"]
    return good, refused, tally


def main():
    if "--child" in sys.argv:
        return _child(int(sys.argv[sys.argv.index("--child") + 1]))
    good, refused, tally = generate()
    print(f"{len(good)} Shells judged right; the kernel made nothing of {tally['none']} and did not come back "
          f"from {tally['died']}; {tally['wrong']} the oracle calls wrong, {tally['unsure']} it cannot judge, "
          f"{tally['pieces']} on a body of several pieces")
    listed = getattr(corpus, "REFUSED_ON_PURPOSE", {})
    print(f"{len(refused)} of the Shells judged right are refused by builder._shell today "
          f"({len(set(refused) - set(listed))} of them not in the test's REFUSED_ON_PURPOSE):")
    for k in sorted(refused):
        print("  ", "" if k in listed else "NOT LISTED", k, "::", refused[k])
    for k in sorted(set(listed) - set(refused)):
        print("   listed in the test, and not refused (or not judged right) any more:", k)
    if "--check" in sys.argv:
        old = json.load(open(OUT))["shells"] if os.path.exists(OUT) else {}
        gone = sorted(set(old) - set(good))
        new = sorted(set(good) - set(old))
        moved = sorted(k for k in set(old) & set(good) if abs(old[k] - good[k]) > 1e-4 * max(1.0, old[k]))
        print(f"against the file: {len(gone)} gone, {len(new)} new, {len(moved)} with another volume")
        for k in (gone + new + moved)[:40]:
            print("  ", k, old.get(k), good.get(k))
        return
    with open(OUT, "w") as fh:
        json.dump({"shells": dict(sorted(good.items()))}, fh, indent=0, sort_keys=True)
        fh.write("\n")
    print("wrote", os.path.normpath(OUT))


if __name__ == "__main__":
    main()
