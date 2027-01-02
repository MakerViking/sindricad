"""Generate fixtures/shell_good.json: the Shells `test_shell_result.py` holds
the result checks against (`test_no_good_shell_is_refused`).

A check that refuses a Shell's result (`builder._shell_flaw`) has to be shown
NOT to refuse the Shells that are right, and "right" cannot come from the check
itself. This file is the other judge. It shells the corpus of the test (54
bodies, up to 7 sets of faces to open, walls of 0.5, 1, 2 and 3.5 mm) through
`builder._shell` and keeps a Shell when

  * it was accepted, and
  * an ORACLE that shares no code with the checks calls it right: 700 random
    points in the body's box, each expected to be material when it is inside
    the body and within 0.85 walls of a face that stays, void when it is more
    than 1.6 walls from all of them (or outside the body), and not counted in
    between. Right is at most 3 % of the material points and 2 % of the void
    points wrong, on at least 8 and 60 points.

What the oracle CANNOT judge, so those Shells are not in the file either way:
a body of several pieces with a face picked on one (it expects every piece
hollowed; the pieces left as they were are tested by name in the test), and
Shells too thin for 8 random points to land in a wall. It measures to the
faces as they are bounded, while the kernel runs a wall on along its surface
past a tangent edge: it is a judge of hollow and of walls, and only a rough
one of the rim of a picked face.

Every Shell gets its own deep copy of the body, as a rebuild from the document
does: the kernel call can change the tolerances of its input (a vertex left at
10 to 35 mm after a closed curved face was opened), and a second Shell of the
same object is then a different question.

    cd sidecar && .venv/bin/python tools/gen_shell_good.py          # writes the file
    cd sidecar && .venv/bin/python tools/gen_shell_good.py --check  # says what would change
"""

import copy
import json
import os
import random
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


def generate(say=print):
    good, tally = {}, {"refused": 0, "wrong": 0, "unsure": 0, "pieces": 0}
    for bname, body in corpus._bodies():
        several = len(body.solids()) > 1
        for oname, picked in corpus._openings_of(body):
            idx = [k for k, f in enumerate(body.faces()) if any(f.wrapped.IsSame(g.wrapped) for g in picked)]
            for t in WALLS:
                name = "%s | %s | t%g" % (bname, oname, t)
                shape = copy.deepcopy(body)
                faces = [shape.faces()[k] for k in idx]
                try:
                    out = builder._shell(shape, t, faces)
                except Exception:
                    tally["refused"] += 1
                    continue
                if several and faces:
                    tally["pieces"] += 1
                    continue
                fresh = copy.deepcopy(body)
                verdict = judged_right(*oracle(fresh, out, t, [fresh.faces()[k] for k in idx]))
                if verdict is None:
                    tally["unsure"] += 1
                elif not verdict:
                    tally["wrong"] += 1
                    say("accepted, and the oracle calls it wrong:", name)
                else:
                    good[name] = round(out.volume, 6)
    return good, tally


def main():
    good, tally = generate()
    print(f"{len(good)} Shells judged right; {tally['refused']} refused, {tally['wrong']} accepted that the oracle "
          f"calls wrong, {tally['unsure']} it cannot judge, {tally['pieces']} on a body of several pieces")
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
