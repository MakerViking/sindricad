"""The Shell sandbox's child: one kernel offset of one solid, in a throwaway
process (`builder._shell_offset`).

Its own module, and on purpose importing only OCP and geomstore: the child
used to be `import builder`, i.e. build123d, sklearn and the rest, 1.65 s of
every sandboxed Shell against 0.3 s for this (measured 2026-11-22; Thomas's
phone case Shell went 11.1 -> 14.5 s to its refusal, most of the difference
the import). The worker keeps build123d's own wrapping of the result
(`Solid.offset_3d` around this exact call, then `offset()`'s fix and
compound), so the only thing that moved out of the worker is the kernel call.

Protocol (stdin one JSON recipe, stdout JSON lines): a `try` line first, then
a `done` line: ok + the result as binary BREP (base64), or raised + the
kernel's error code, or ok False / raised False when the recipe could not
even be read, which the parent counts as unsafe (nothing learned is never a
pass).

Run as:  python -c "import shell_sandbox; shell_sandbox.main()"
"""

import base64
import json
import os
import sys


def die_with_parent():
    """Exit when the worker that started us dies. The worker's deadline lives
    in the worker, so a worker that is SIGKILLed (cancel, stall reap) would
    otherwise leave this child running the very kernel call it exists to
    contain: 300 s on thingi-447330, over 400 s on the phone case. The same
    branches as builder._die_with_worker, which cannot be imported here
    without importing build123d: Linux PR_SET_PDEATHSIG, macOS a getppid()
    poll; Windows is covered by the shell's Job Object."""
    if sys.platform == "linux":
        try:
            import ctypes
            import signal

            libc = ctypes.CDLL("libc.so.6", use_errno=True)
            libc.prctl(1, signal.SIGTERM, 0, 0, 0)  # PR_SET_PDEATHSIG
        except Exception:
            pass
        return
    if sys.platform == "darwin":
        import threading
        import time

        ppid = os.getppid()

        def _watch():
            while True:
                time.sleep(1.0)
                if os.getppid() != ppid:
                    os._exit(0)

        threading.Thread(target=_watch, daemon=True).start()


def faces_of(shape):
    """The faces of `shape` in build123d's `Shape.faces()` order
    (`_topods_entities`: explorer order, one entry per distinct face), so an
    index the worker took from `solid.faces()` names the same face here."""
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer

    out = {}
    ex = TopExp_Explorer(shape, TopAbs_FACE)
    while ex.More():
        item = ex.Current()
        out[hash(item)] = item
        ex.Next()
    return list(out.values())


def main():
    die_with_parent()
    recipe = json.load(sys.stdin)
    print(json.dumps({"try": 0}), flush=True)
    try:
        import geomstore
        from OCP.BRepOffsetAPI import BRepOffsetAPI_MakeThickSolid
        from OCP.GeomAbs import GeomAbs_JoinType
        from OCP.TopTools import TopTools_ListOfShape

        shape = geomstore.deserialize_shape(base64.b64decode(recipe["brep"]))
        faces = faces_of(shape)
        closing = TopTools_ListOfShape()
        for i in recipe["openings"]:
            closing.Append(faces[i])
        amt, tol = float(recipe["amt"]), float(recipe["tol"])
        join = getattr(GeomAbs_JoinType, recipe["join"])
    except Exception:
        print(json.dumps({"done": 0, "ok": False, "raised": False}), flush=True)
        return
    # build123d's Mixin3D.offset_3d, call for call.
    mk = BRepOffsetAPI_MakeThickSolid()
    try:
        mk.MakeThickSolidByJoin(shape, closing, amt, tol, Intersection=True,
                                RemoveIntEdges=True, Join=join)
        mk.Build()
        data = base64.b64encode(geomstore.serialize_shape(mk.Shape())).decode("ascii")
    except Exception as ex:
        kind = type(ex).__name__
        try:
            kind = str(mk.MakeOffset().Error()).rsplit(".", 1)[-1]
        except Exception:
            pass
        print(json.dumps({"done": 0, "ok": False, "raised": True, "kind": kind}), flush=True)
        return
    print(json.dumps({"done": 0, "ok": True, "brep": data}), flush=True)


# ------------------------------------------------- the Offset Face probe child

class OffsetNotDone(Exception):
    """BRepOffset said it was not done (builder: "by that amount")."""


class OffsetNull(Exception):
    """BRepOffset said it was done and handed back NO shape."""


def offset_faces_kernel(shape, pairs):
    """The BRepOffset Skin-mode pass of `builder._brep_offset_pass`, OCP only:
    every (TopoDS face, distance) in `pairs` offset on the TopoDS `shape`.
    Returns the result (a shell made a solid); raises OffsetNotDone,
    OffsetNull, or whatever the kernel throws. ONE implementation for the
    worker and the probe child, so the probe cannot answer a different
    question from the call it clears."""
    import OCP.BRepOffset as bro
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeSolid
    from OCP.GeomAbs import GeomAbs_JoinType
    from OCP.TopAbs import TopAbs_ShapeEnum
    from OCP.TopoDS import TopoDS

    mk = bro.BRepOffset_MakeOffset()
    # GeomAbs_Intersection join is what makes a local single-face offset close
    # up cleanly against the neighbouring faces (the Arc join fails here).
    mk.Initialize(shape, 0.0, 1e-4, bro.BRepOffset_Mode.BRepOffset_Skin,
                  False, False, GeomAbs_JoinType.GeomAbs_Intersection, False, False)
    for face, d in pairs:
        mk.SetOffsetOnFace(TopoDS.Face_s(face), d)
    mk.MakeOffsetShape()
    if not mk.IsDone():
        raise OffsetNotDone()
    sh = mk.Shape()
    # IsDone() with no error and a NULL shape: reading the type of a null
    # shape is what segfaulted the worker (corpus plates prismatic-0000/-0003).
    if sh.IsNull():
        raise OffsetNull()
    if sh.ShapeType() == TopAbs_ShapeEnum.TopAbs_SHELL:
        sh = BRepBuilderAPI_MakeSolid(TopoDS.Shell_s(sh)).Solid()
    return sh


def offset_probe_main():
    """Entry point of the Offset Face probe child (`builder._probe_offsets`):
    recipe {"brep": base64 binary BREP, "pairs": [[face index, distance]]} on
    stdin, a `try` line, then ONE `done` line: ok, or raised with null /
    kernel saying which refusal. It used to be `import builder`, 1.65 s of
    every probe against 0.37 s for this (review 2026-11-23: 13 offsets the
    prism used to answer at once paid 1.7 to 5.8 s).

    SETUP IS OUTSIDE THE GUARDED BLOCK, and that is load-bearing: a recipe
    the child cannot read, or a face index it cannot resolve, reports
    ok False / raised False, the silence-equivalent the parent reads as
    unsafe. "raised" is the parent's leave to refuse in the kernel's words,
    so a probe that learned nothing must never say it."""
    die_with_parent()
    recipe = json.load(sys.stdin)
    print(json.dumps({"try": 0}), flush=True)
    try:
        import geomstore

        shape = geomstore.deserialize_shape(base64.b64decode(recipe["brep"]))
        faces = faces_of(shape)
        if any(int(i) < 0 for i, _d in recipe["pairs"]):
            raise IndexError("a negative face index")
        pairs = [(faces[int(i)], float(d)) for i, d in recipe["pairs"]]
    except Exception:
        print(json.dumps({"done": 0, "ok": False, "raised": False}), flush=True)
        return
    ok, raised, null, kernel = False, False, False, False
    try:
        offset_faces_kernel(shape, pairs)
        ok = True
    except OffsetNull:
        raised = null = True
    except OffsetNotDone:
        raised = True
    except Exception:
        raised = kernel = True
    print(json.dumps({"done": 0, "ok": ok, "raised": raised, "null": null, "kernel": kernel}),
          flush=True)
