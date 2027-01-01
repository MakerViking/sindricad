"""A flat face with a degenerated edge no longer kills the worker in a face merge.

Two field reports on 0.1.332: "tried to extrude / cut two holes" and the answer
was "the geometry kernel crashed on this operation", every time. The body had
two chamfers. Where the second one, along a straight edge, ran into the first
one's chamfer of an arc, OCCT's chamfer left a corner patch: a small FLAT face
with a DEGENERATED edge in its outline (a point drawn as an edge, with no curve
in space, which belongs on a cone's tip or a sphere's pole and nowhere on a
plane). BRepCheck calls that body valid. The face merge every boolean tidies
with (ShapeUpgrade_UnifySameDomain, OCCT 7.9.3) SEGFAULTS the moment it merges
that face with a neighbour, so every Cut, Join and Combine after that chamfer
took the worker down.

Two things hold now, and each is enough alone:
  * a fillet or chamfer takes the edge out of its result (`_blend_edges`), so a
    body made here never carries it;
  * every face merge leaves such a face alone (`_keep_degenerate_faces_apart`), for
    a body that arrives with one (an import).

The reports' documents are users' files and are not committed. The body here is
built by hand: two boxes fused side by side (so the top is two coplanar faces,
as a chamfer's face and its corner patch are), with a degenerated edge planted
in one top face at an end of the edge they share, exactly as the field body
had it (a 2D line over a parameter range of 3.5e-15, no 3D curve).

A test that would die runs in a child process, so a missing guard reads as a
failed assertion naming the signal instead of a test run that just stops.

Run:  uv run python test_plane_degenerate_edge.py
"""

import math
import os
import subprocess
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import builder  # noqa: E402

PASS = "  ok"
PLATE_VOL = 40 * 20 * 5


def _verts(shape):
    from OCP.TopAbs import TopAbs_VERTEX
    from OCP.TopExp import TopExp
    from OCP.TopTools import TopTools_IndexedMapOfShape

    m = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape, TopAbs_VERTEX, m)
    return [m.FindKey(i) for i in range(1, m.Extent() + 1)]


def _plate_with_the_artefact():
    """A 40 x 20 x 5 plate (x 0..40, y 0..20, z 0..5) whose top is two coplanar
    faces meeting along x = 20, the left one with a degenerated edge at
    (20, 0, 5). A TopoDS solid."""
    from OCP.BRep import BRep_Builder, BRep_Tool
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.BRepTools import BRepTools, BRepTools_ReShape, BRepTools_WireExplorer
    from OCP.Geom2d import Geom2d_Line
    from OCP.gp import gp_Dir2d, gp_Pnt, gp_Pnt2d
    from OCP.TopAbs import TopAbs_FACE, TopAbs_FORWARD, TopAbs_REVERSED
    from OCP.TopExp import TopExp, TopExp_Explorer
    from OCP.TopoDS import TopoDS, TopoDS_Edge, TopoDS_Face, TopoDS_Wire

    solid = BRepAlgoAPI_Fuse(BRepPrimAPI_MakeBox(gp_Pnt(0, 0, 0), 20, 20, 5).Shape(),
                             BRepPrimAPI_MakeBox(gp_Pnt(20, 0, 0), 20, 20, 5).Shape()).Shape()
    top = None
    ex = TopExp_Explorer(solid, TopAbs_FACE)
    while ex.More():
        f = TopoDS.Face_s(ex.Current())
        ps = [BRep_Tool.Pnt_s(TopoDS.Vertex_s(v)) for v in _verts(f)]
        if all(abs(p.Z() - 5) < 1e-9 for p in ps) and max(p.X() for p in ps) < 20 + 1e-9:
            top = f
        ex.Next()
    assert top is not None, "the fuse did not leave the top in two faces"
    bb = BRep_Builder()
    outer = BRepTools.OuterWire_s(top)
    wire = TopoDS_Wire()
    bb.MakeWire(wire)
    planted = False
    we = BRepTools_WireExplorer(outer, top)
    while we.More():
        e = we.Current()
        bb.Add(wire, e)
        end = TopExp.LastVertex_s(e, True)
        p = BRep_Tool.Pnt_s(end)
        if not planted and abs(p.X() - 20) < 1e-9 and abs(p.Y()) < 1e-9:
            uv = BRep_Tool.Parameters_s(end, top)
            de = TopoDS_Edge()
            bb.MakeEdge(de)
            bb.UpdateEdge(de, Geom2d_Line(gp_Pnt2d(uv.X(), uv.Y()), gp_Dir2d(1, 0)), top, 1e-7)
            bb.Range(de, 0.0, 3.5e-15)
            bb.Degenerated(de, True)
            bb.Add(de, end.Oriented(TopAbs_FORWARD))
            bb.Add(de, end.Oriented(TopAbs_REVERSED))
            bb.Add(wire, de)
            planted = True
        we.Next()
    assert planted, "no outline edge of the top face ends at (20, 0, 5)"
    wire.Closed(True)
    face = TopoDS_Face()
    bb.MakeFace(face, BRep_Tool.Surface_s(top), 1e-7)
    bb.Add(face, wire.Oriented(outer.Orientation()))
    face.Orientation(top.Orientation())
    rs = BRepTools_ReShape()
    rs.Replace(top, face)
    return rs.Apply(solid)


def _plane_degenerates(topods):
    """Degenerated edges in the outline of a PLANAR face: always an artefact."""
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Plane
    from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    out = []
    faces = TopExp_Explorer(topods, TopAbs_FACE)
    while faces.More():
        face = TopoDS.Face_s(faces.Current())
        if BRepAdaptor_Surface(face, False).GetType() == GeomAbs_Plane:
            edges = TopExp_Explorer(face, TopAbs_EDGE)
            while edges.More():
                if BRep_Tool.Degenerated_s(TopoDS.Edge_s(edges.Current())):
                    out.append(edges.Current())
                edges.Next()
        faces.Next()
    return out


def _valid(topods):
    from OCP.BRepCheck import BRepCheck_Analyzer
    return BRepCheck_Analyzer(topods).IsValid()


def _volume(topods):
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps

    g = GProp_GProps()
    BRepGProp.VolumeProperties_s(topods, g)
    return g.Mass()


def _n_faces(topods):
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp
    from OCP.TopTools import TopTools_IndexedMapOfShape

    m = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(topods, TopAbs_FACE, m)
    return m.Extent()


def _imported(plate, *more):
    """The plate as an imported body (how a body with the artefact reaches a
    document that no chamfer of ours made), then `more`."""
    return {"parameters": {}, "features": [
        {"id": "i", "type": "import", "name": "Plate", "explode": False,
         "brep": builder._shape_to_brep_b64(builder.Solid(plate))}, *more]}


def _holes(op="cut", distance=5):
    """Two circles on the plate's underside plane, cut up through it (or, as a
    Join, raised on it from z = 0, inside the plate for the first 5 mm)."""
    return [{"id": "h", "type": "sketch", "plane": "XY",
             "entities": [{"type": "circle", "radius": 2, "x": 8, "y": 10},
                          {"type": "circle", "radius": 2, "x": 30, "y": 10}]},
            {"id": "c", "type": "extrude", "sketch": "h", "distance": distance, "operation": op}]


# --- in this process: nothing here reaches a face merge ----------------------


def test_the_synthetic_body_is_the_field_artefact():
    plate = _plate_with_the_artefact()
    assert _valid(plate), "the field body was valid by BRepCheck; this one must be too"
    assert abs(_volume(plate) - PLATE_VOL) < 1e-6, _volume(plate)
    found = _plane_degenerates(plate)
    assert len(found) == 1, f"one flat face with a degenerated edge, found {len(found)}"
    print(f"{PASS} a valid plate, one flat face with a degenerated edge in its outline")


def test_a_cone_tip_is_not_mistaken_for_it():
    """A degenerated edge where a surface really runs into a point is left alone."""
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeCone, BRepPrimAPI_MakeSphere

    cone = BRepPrimAPI_MakeCone(10.0, 0.0, 12.0).Shape()
    sphere = BRepPrimAPI_MakeSphere(8.0).Shape()
    for solid in (builder.Solid(cone), builder.Solid(sphere)):
        assert builder._without_null_edges(solid) is solid, "a tip or a pole is a real degenerated edge"
    print(f"{PASS} a cone's tip and a sphere's poles are left as they are")


def test_taking_the_edge_out_changes_nothing_else():
    plate = _plate_with_the_artefact()
    clean = builder._without_null_edges(builder.Solid(plate)).wrapped
    assert clean is not plate and _plane_degenerates(clean) == []
    assert _valid(clean), "the plate without the edge is not valid"
    assert abs(_volume(clean) - PLATE_VOL) < 1e-6, _volume(clean)
    assert _n_faces(clean) == _n_faces(plate) == 10, (_n_faces(clean), _n_faces(plate))
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox

    box = builder.Solid(BRepPrimAPI_MakeBox(10.0, 10.0, 10.0).Shape())
    assert builder._without_null_edges(box) is box, "a body without one is handed back as is"
    print(f"{PASS} without the edge: valid, same volume, same faces; a clean body comes back untouched")


# --- in a child: each of these died before -----------------------------------


def child_the_kernel_dies_on_the_bare_merge():
    """The premise, kept honest: with no guard at all the merge takes the
    process down. Not asserted by the parent (an OCCT that fixes this makes the
    guards harmless, not wrong); it prints which it is."""
    from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain

    up = ShapeUpgrade_UnifySameDomain(_plate_with_the_artefact(), False, True, True)
    up.Build()


def child_every_face_merge_leaves_the_face_alone():
    """The four merges that take a whole body, called as the features call them."""
    plate = _plate_with_the_artefact()
    wrapped = builder.Solid(plate)

    merged = builder._maybe_unify(wrapped)  # joins, imports (_unify_if_valid, _unify_body)
    assert _valid(merged.wrapped) and abs(_volume(merged.wrapped) - PLATE_VOL) < 1e-6
    # every pair but the fenced top merged: 4 sides + bottom + 2 top faces
    assert _n_faces(merged.wrapped) == 7, _n_faces(merged.wrapped)

    kept = builder._unify_keeping(wrapped, [])
    assert kept is not None and _valid(kept.wrapped) and _n_faces(kept.wrapped) == 7

    out = builder._merge_unified(plate, 1e-6)  # Merge Solids
    assert _valid(out) and abs(_volume(out) - PLATE_VOL) < 1e-6 and _n_faces(out) == 7, _n_faces(out)

    simple = builder._simplify_mesh(wrapped, 1.0)  # Simplify
    assert _valid(simple.wrapped) and abs(_volume(simple.wrapped) - PLATE_VOL) < 1e-6
    print(f"{PASS} the whole-body merges: valid, same volume, 10 faces to 7 (the patch stays)")


def _rebuilt(doc):
    _part, errors, bodies = builder.rebuild(doc, diagnostics=[])[:3]
    return errors, bodies


def child_a_cut_through_the_body_makes_both_holes():
    """The reports' step: two circles in one extrude, cut through."""
    errors, bodies = _rebuilt(_imported(_plate_with_the_artefact(), *_holes()))
    assert not errors, errors
    assert len(bodies) == 1, [b["id"] for b in bodies]
    shape = bodies[0]["shape"].wrapped
    want = PLATE_VOL - 2 * math.pi * 4 * 5
    assert _valid(shape), "the cut body is not valid"
    assert abs(_volume(shape) - want) < 1e-6, (_volume(shape), want)
    print(f"{PASS} two holes cut in one extrude: valid, volume {_volume(shape):.3f}")


def child_a_join_and_a_combine_on_the_body_build():
    errors, bodies = _rebuilt(_imported(_plate_with_the_artefact(), *_holes("join", 9)))
    assert not errors, errors
    shape = bodies[0]["shape"].wrapped
    want = PLATE_VOL + 2 * math.pi * 4 * 4
    assert len(bodies) == 1 and _valid(shape) and abs(_volume(shape) - want) < 1e-6, _volume(shape)

    errors, bodies = _rebuilt(_imported(
        _plate_with_the_artefact(),
        {"id": "b", "type": "box", "length": 6, "width": 6, "height": 20, "x": 30, "y": 10},
        {"id": "k", "type": "combine", "operation": "cut", "target": "body1", "tools": ["body2"]}))
    assert not errors, errors
    shape = bodies[0]["shape"].wrapped
    want = PLATE_VOL - 6 * 6 * 5
    assert len(bodies) == 1 and _valid(shape) and abs(_volume(shape) - want) < 1e-6, _volume(shape)
    print(f"{PASS} a Join and a Combine on the same body: valid, the right volumes")


def child_a_chamfer_hands_on_a_body_without_the_edge():
    """The kernel's chamfer is what makes the artefact. Finding a small recipe
    that makes it do so again did not work out (the field one needs two
    chamfers over arcs), so the kernel call is stood in for: it answers with
    the artefact plate. What the feature hands on must not carry the edge, and
    the cut after it must then merge the two top faces like any others."""
    plate = _plate_with_the_artefact()
    real = builder.chamfer
    builder.chamfer = lambda *a, **k: builder.Solid(plate)
    try:
        doc = {"parameters": {}, "features": [
            {"id": "b", "type": "box", "length": 40, "width": 20, "height": 5},
            {"id": "ch", "type": "chamfer", "distance": 1,
             "edges": {"kind": "edge", "by": "axis", "axis": "Z"}}]}
        errors, bodies = _rebuilt(doc)
        assert not errors, errors
        shape = bodies[0]["shape"].wrapped
        assert _plane_degenerates(shape) == [], "the chamfer handed the edge on"
        assert _valid(shape) and abs(_volume(shape) - PLATE_VOL) < 1e-6, _volume(shape)

        doc["features"] += _holes()
        errors, bodies = _rebuilt(doc)
        assert not errors, errors
        shape = bodies[0]["shape"].wrapped
        want = PLATE_VOL - 2 * math.pi * 4 * 5
        assert _valid(shape) and abs(_volume(shape) - want) < 1e-6, (_volume(shape), want)
        # 6 plate faces (every coplanar pair merged, the top too) + 2 hole walls
        assert _n_faces(shape) == 8, _n_faces(shape)
    finally:
        builder.chamfer = real
    print(f"{PASS} the chamfer's body has no such edge, and the cut after it merges the top")


CHILDREN = (child_every_face_merge_leaves_the_face_alone,
            child_a_cut_through_the_body_makes_both_holes,
            child_a_join_and_a_combine_on_the_body_build,
            child_a_chamfer_hands_on_a_body_without_the_edge)


def _run_child(fn):
    return subprocess.run([sys.executable, os.path.abspath(__file__), "--child", fn.__name__],
                          capture_output=True, text=True, timeout=300)


def main():
    if sys.argv[1:2] == ["--child"]:
        globals()[sys.argv[2]]()
        return
    for fn in (test_the_synthetic_body_is_the_field_artefact,
               test_a_cone_tip_is_not_mistaken_for_it,
               test_taking_the_edge_out_changes_nothing_else):
        print(fn.__name__)
        fn()
    r = _run_child(child_the_kernel_dies_on_the_bare_merge)
    print("child_the_kernel_dies_on_the_bare_merge")
    print(f"{PASS} with no guard the bare merge ends the process (exit {r.returncode})"
          if r.returncode != 0 else
          "  note: this kernel survives the bare merge now; the guards are no longer load-bearing")
    for fn in CHILDREN:
        print(fn.__name__)
        r = _run_child(fn)
        out = "\n".join(ln for ln in r.stdout.splitlines() if ln.startswith(PASS))
        assert r.returncode == 0, (
            f"{fn.__name__} ended with exit code {r.returncode} "
            f"({'killed by signal %d: the worker would have died here' % -r.returncode if r.returncode < 0 else 'failed'})\n"
            + r.stdout[-2000:] + r.stderr[-3000:])
        print(out)
    print("\nall plane-degenerate-edge tests passed")


if __name__ == "__main__":
    main()
