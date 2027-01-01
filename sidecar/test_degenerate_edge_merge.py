"""A face with a degenerated edge never takes the worker down in a face merge.

Run: uv run python test_degenerate_edge_merge.py

Field report 97bdf89d: "Combine (step 10): I crashed building this feature", on
every try. The body had two chamfer features on it, both built one edge at a
time. Where a chamfer strip ran out to a point against an earlier chamfer, OCCT
left a triangular tip face, coplanar with the chamfer beside it, whose fourth
side was a zero-length DEGENERATED edge. BRepCheck calls that valid. The
tidy-up after the next boolean (ShapeUpgrade_UnifySameDomain) merged the tip
into its neighbour, asked for the degenerated edge's curve on the neighbour's
plane, got null and dereferenced it: a segfault, so the worker died and the
Combine could never be built.

The same null dereference is reachable with no chamfer at all: two half cones
that share an apex, built by two revolves, crash a plain Join (a cone's apex
edge is degenerated too, and its curve is not carried to a surface whose frame
differs).

Two fixes, each tested on its own here:
  - the chamfer's own result loses its null edges (`_without_null_edges`);
  - no face merge crosses the border of a face with a degenerated edge
    (`_degenerate_face_borders`), in every UnifySameDomain the sidecar runs.

Every case runs in a process of its own: the failure is a native crash, and it
would take this run with it instead of failing one test. Volumes are checked
against hand arithmetic (a drilled cylinder, a cone), never against another
kernel result. The parts are synthetic (no reporter data).
"""

import json
import math
import os
import subprocess
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")

PASS = "  ok"
H = 20.0
HOLE_R = 3.0
CONE_R, CONE_H = 5.0, 5.0


def _edge(p):
    return {"kind": "edge", "by": "nearest", "point": list(p)}


# A disc of radius 25 joined to a 25 x 20 block, extruded 20: the arc and the
# block's lower side meet at a reentrant corner at (15, -20). The top edge of
# the arc is chamfered first, then, as a second feature, the top edge of that
# lower side: its chamfer runs out to a point against the first one.
PRISM = [
    {"id": "s", "type": "sketch", "plane": "XY", "entities": [
        {"type": "arc", "id": "ar", "x1": 25, "y1": 0, "mx": -25, "my": 0, "x2": 15, "y2": -20},
        {"type": "line", "id": "l1", "x1": 15, "y1": -20, "x2": 40, "y2": -20},
        {"type": "line", "id": "l2", "x1": 40, "y1": -20, "x2": 40, "y2": 0},
        {"type": "line", "id": "l3", "x1": 40, "y1": 0, "x2": 25, "y2": 0},
    ]},
    {"id": "e", "type": "extrude", "sketch": "s", "regions": [[0, 0, 0]], "distance": H,
     "operation": "new"},
    {"id": "c1", "type": "chamfer", "distance": 1, "edges": [_edge((-25, 0, H))]},
    {"id": "c2", "type": "chamfer", "distance": 1, "edges": [_edge((27.5, -20, H))]},
]
# A round pin through the block, well clear of every chamfer.
PIN_SKETCH = {"id": "s2", "type": "sketch", "plane": "XY",
              "entities": [{"type": "circle", "radius": HOLE_R, "x": 30, "y": -10}]}
COMBINE_CUT = [
    PIN_SKETCH,
    {"id": "e2", "type": "extrude", "sketch": "s2", "regions": [[30, -10, 0]], "distance": H,
     "operation": "new"},
    {"id": "cut", "type": "combine", "target": "body1", "tools": ["body2"], "operation": "cut"},
]
EXTRUDE_CUT = [
    PIN_SKETCH,
    {"id": "e2", "type": "extrude", "sketch": "s2", "regions": [[30, -10, 0]], "distance": H,
     "operation": "cut"},
]


def _half_cone(sid, side):
    """A right triangle on XZ with one leg on the Z axis, on the +X or -X side."""
    return {"id": sid, "type": "sketch", "plane": "XZ", "entities": [
        {"type": "line", "id": "a", "x1": 0, "y1": 0, "x2": CONE_R * side, "y2": 0},
        {"type": "line", "id": "b", "x1": CONE_R * side, "y1": 0, "x2": 0, "y2": CONE_H},
        {"type": "line", "id": "c", "x1": 0, "y1": CONE_H, "x2": 0, "y2": 0}]}


def _two_half_cones(second_op):
    return [
        _half_cone("s1", 1),
        {"id": "r1", "type": "revolve", "sketch": "s1", "axis": "Z", "angle": 180,
         "operation": "new"},
        _half_cone("s2", -1),
        {"id": "r2", "type": "revolve", "sketch": "s2", "axis": "Z", "angle": 180,
         "operation": second_op},
    ]


# ---------------------------------------------------------------- the children

def _degenerated_edges(shape):
    """How many degenerated edges the build123d `shape` carries (build123d's
    own `.edges()` leaves them out, so they are counted in OCCT)."""
    from OCP.BRep import BRep_Tool
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopExp import TopExp
    from OCP.TopoDS import TopoDS
    from OCP.TopTools import TopTools_IndexedMapOfShape

    m = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape.wrapped, TopAbs_EDGE, m)
    return sum(1 for i in range(1, m.Extent() + 1)
               if BRep_Tool.Degenerated_s(TopoDS.Edge_s(m.FindKey(i))))


def _built(features):
    from builder import rebuild

    _part, errs, bodies = rebuild({"parameters": {}, "features": features})
    return {"errors": errs, "bodies": [
        {"volume": b["shape"].volume, "valid": bool(b["shape"].is_valid),
         "solids": len(b["shape"].solids()), "faces": len(b["shape"].faces()),
         "degenerated": _degenerated_edges(b["shape"])} for b in bodies]}


def _child_chamfers(then, keep_null_edges):
    import builder

    if keep_null_edges:
        # The body as it reaches a boolean when the null edge came from
        # somewhere the chamfer fix does not see: an import, a body built
        # before the fix. Only the merge guard stands between it and the crash.
        builder._without_null_edges = lambda shape: shape
    return {"before": _built(PRISM), "after": _built(PRISM + then)}


def _child_half_cones(how):
    if how == "revolve-join":
        return _built(_two_half_cones("join"))
    return _built(_two_half_cones("new") + [
        {"id": "j", "type": "combine", "target": "body1", "tools": ["body2"],
         "operation": "join"}])


def _child_merge_helpers():
    """The four whole-shape merges, each handed the raw join of two half cones
    whose frames are half a turn apart (nothing tidied it yet)."""
    import builder
    from build123d import Compound
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse
    from OCP.BRepCheck import BRepCheck_Analyzer
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeCone
    from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt

    def raw():
        halves = [BRepPrimAPI_MakeCone(gp_Ax2(gp_Pnt(0, 0, 0), gp_Dir(0, 0, 1), gp_Dir(x, 0, 0)),
                                       CONE_R, 0.0, CONE_H, math.pi).Shape() for x in (1, -1)]
        fuse = BRepAlgoAPI_Fuse(halves[0], halves[1])
        fuse.Build()
        return fuse.Shape()

    def told(topods):
        return {"volume": builder._topods_volume(topods),
                "valid": bool(BRepCheck_Analyzer(topods).IsValid())}

    out = {}
    out["_maybe_unify"] = told(builder._maybe_unify(Compound(raw())).wrapped)
    out["_simplify_mesh"] = told(builder._simplify_mesh(Compound(raw()), 1).wrapped)
    out["_merge_unified"] = told(builder._merge_unified(raw(), 1e-6))
    kept = builder._unify_keeping(Compound(raw()), [])
    out["_unify_keeping"] = told(kept.wrapped) if kept is not None else None
    return out


def _child_plain_bodies():
    """What the guard costs a body with no degenerated edge (nothing), and
    what it names on one that has a real one."""
    import builder
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCone, BRepPrimAPI_MakeCylinder

    return {
        "box": len(builder._degenerate_face_borders(BRepPrimAPI_MakeBox(10, 20, 30).Shape())),
        # A cylinder's seam lies in one face too, and is no degenerated edge.
        "cylinder": len(builder._degenerate_face_borders(
            BRepPrimAPI_MakeCylinder(5, 10).Shape())),
        # A pointed cone: its side meets its base along one circle.
        "cone": len(builder._degenerate_face_borders(
            BRepPrimAPI_MakeCone(CONE_R, 0.0, CONE_H).Shape())),
    }


CHILDREN = {
    "chamfers-combine": lambda: _child_chamfers(COMBINE_CUT, False),
    "chamfers-combine-guard-only": lambda: _child_chamfers(COMBINE_CUT, True),
    "chamfers-extrude-cut-guard-only": lambda: _child_chamfers(EXTRUDE_CUT, True),
    "half-cones-revolve-join": lambda: _child_half_cones("revolve-join"),
    "half-cones-combine": lambda: _child_half_cones("combine"),
    "merge-helpers": _child_merge_helpers,
    "plain-bodies": _child_plain_bodies,
}
MARK = "RESULT "


def _in_child(case):
    run = subprocess.run([sys.executable, os.path.abspath(__file__), "--case", case],
                         capture_output=True, text=True, timeout=600)
    assert run.returncode == 0, (
        f"{case}: the process died (exit {run.returncode}; -11 is a segfault in the kernel). "
        f"In the app that is the worker gone and the feature left out.\n{run.stderr[-1500:]}")
    lines = [ln for ln in run.stdout.splitlines() if ln.startswith(MARK)]
    assert lines, f"{case}: no result\n{run.stdout[-1500:]}\n{run.stderr[-1500:]}"
    return json.loads(lines[-1][len(MARK):])


# --------------------------------------------------------------------- the tests

def _assert_drilled(got, case):
    before, after = got["before"], got["after"]
    assert before["errors"] == [] and after["errors"] == [], (case, before["errors"], after["errors"])
    assert len(after["bodies"]) == 1, (case, after["bodies"])
    base, cut = before["bodies"][0], after["bodies"][0]
    assert cut["valid"] and cut["solids"] == 1, (case, cut)
    # The pin is a cylinder standing the whole height of the block, so what
    # the cut removes is pi r^2 h, whatever the kernel made of the faces.
    removed = math.pi * HOLE_R ** 2 * H
    assert abs((base["volume"] - cut["volume"]) - removed) < 1e-6, (
        case, base["volume"] - cut["volume"], removed)
    return base, cut


def test_a_combine_cut_after_chamfers_that_leave_a_null_edge():
    base, cut = _assert_drilled(_in_child("chamfers-combine"), "combine")
    assert base["degenerated"] == 0 and cut["degenerated"] == 0, (base, cut)
    print(PASS, "a Combine (Cut) after two chamfers that meet at a corner builds, "
                "and removes exactly the pin")
    return base


def test_the_chamfer_loses_its_null_edge_and_nothing_else(base):
    kept = _in_child("chamfers-combine-guard-only")["before"]["bodies"][0]
    # The premise: this chamfer pair really does leave the edge. If a kernel
    # update stops leaving it, the guard-only cases below test nothing and
    # need a new part.
    assert kept["degenerated"] == 1, f"the synthetic part no longer has a null edge: {kept}"
    assert base["degenerated"] == 0, base
    assert base["valid"] and base["faces"] == kept["faces"] and base["solids"] == kept["solids"], (
        base, kept)
    assert abs(base["volume"] - kept["volume"]) < 1e-9, (base["volume"], kept["volume"])
    print(PASS, "the chamfer's result has no null edge, and the same faces and volume")


def test_the_merge_guard_alone_saves_a_body_that_still_has_the_edge():
    for case, what in (("chamfers-combine-guard-only", "Combine (Cut)"),
                       ("chamfers-extrude-cut-guard-only", "Extrude (Cut)")):
        base, cut = _assert_drilled(_in_child(case), case)
        assert base["degenerated"] == 1, (case, base)
        print(PASS, f"with the null edge still on the body, {what} builds and removes exactly the pin")


def test_two_half_cones_sharing_an_apex_join():
    cone = math.pi * CONE_R ** 2 * CONE_H / 3
    for case, what in (("half-cones-revolve-join", "a second Revolve set to Join"),
                       ("half-cones-combine", "a Combine (Join)")):
        got = _in_child(case)
        assert got["errors"] == [], (case, got["errors"])
        assert len(got["bodies"]) == 1, (case, got["bodies"])
        body = got["bodies"][0]
        assert body["valid"] and body["solids"] == 1, (case, body)
        assert abs(body["volume"] - cone) < 1e-6, (case, body["volume"], cone)
        print(PASS, f"two half cones joined by {what} make one whole cone (pi r^2 h / 3)")


def test_every_whole_shape_merge_is_guarded():
    cone = math.pi * CONE_R ** 2 * CONE_H / 3
    got = _in_child("merge-helpers")
    for name, told in got.items():
        assert told is not None, f"{name} gave the shape up"
        assert told["valid"] and abs(told["volume"] - cone) < 1e-6, (name, told)
    print(PASS, "the import, Simplify Mesh and Merge Solids merges keep the cone whole too: "
          + ", ".join(sorted(got)))


def test_a_body_without_one_is_left_alone():
    got = _in_child("plain-bodies")
    assert got["box"] == 0 and got["cylinder"] == 0, got
    assert got["cone"] == 1, got
    print(PASS, "a box and a cylinder keep nothing apart; a pointed cone keeps its one border")


def main():
    print("Face merges and degenerated edges")
    base = test_a_combine_cut_after_chamfers_that_leave_a_null_edge()
    test_the_chamfer_loses_its_null_edge_and_nothing_else(base)
    test_the_merge_guard_alone_saves_a_body_that_still_has_the_edge()
    test_two_half_cones_sharing_an_apex_join()
    test_every_whole_shape_merge_is_guarded()
    test_a_body_without_one_is_left_alone()
    print("ALL PASS")


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--case":
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        print(MARK + json.dumps(CHILDREN[sys.argv[2]]()))
    else:
        main()
