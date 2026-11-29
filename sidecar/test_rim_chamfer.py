"""A rim chamfer on an imported phone case, and the two defects under it.

Field case, 2026-11-22 (Thomas's phone case): a 1 mm chamfer round the top rim
failed with "try a smaller length value(s)", and failed at 0.5 too. The rim
was fine. Upstream, a Delete Face on the left end of the front lip had come
back from the kernel with a 0.31 mm gap inside vertex tolerances of 0.84 and
0.91 mm (its mirror twin on the right healed cleanly), and a +1.5 mm
Press/Pull on top of it merged both ends of a 1.5 mm side edge into one 1.8 mm
vertex: a face of area 0, a face turned inside out, 266 mm3 of the prism lost
with no error, and a tidy-up too unsound to keep, so all 382 side faces stayed
apart. Every rim edge tangent to that corner failed with it.

Once that was fixed, the per-edge fallback the chamfer takes when the combined
call fails chamfered its own new edges: an edge the kernel had already blended
as part of an earlier pick's tangent chain was re-found on the chamfer's lower
boundary and chamfered again, until the kernel segfaulted.

The first two tests build their own geometry. The third runs the field
document when SINDRI_NORD5_DOC points at it (a user's file, never committed).

Run:  uv run python test_rim_chamfer.py
"""

import json
import os
import tempfile
import zipfile

import builder

PASS = "✓"


def _rounded_plate():
    """A 40 x 30 x 10 plate with its four upright edges filleted: the top rim
    is ONE tangent chain of four lines and four arcs."""
    from build123d import Axis, Box

    box = Box(40, 30, 10)
    return box.fillet(5, box.edges().filter_by(Axis.Z))


def _top_rim(plate):
    from build123d import GeomType

    top = max(e.center().Z for e in plate.edges())
    rim = [e for e in plate.edges() if abs(e.center().Z - top) < 1e-6]
    line = next(e for e in rim if e.geom_type == GeomType.LINE)
    arc = next(e for e in rim if e.geom_type == GeomType.CIRCLE)
    return line, arc


def test_a_chain_is_chamfered_once():
    """Two picks on one tangent rim, through the per-edge fallback: the kernel
    chamfers the whole rim for the first, so the second is already done. RED
    before the fix: the second was re-found on the chamfer's lower edge and
    chamfered too (2 kernel calls, more material gone than one chamfer)."""
    from build123d import chamfer

    plate = _rounded_plate()
    line, arc = _top_rim(plate)
    one = chamfer([line], length=1.0)
    calls = []

    def apply_one(shape, edge):
        calls.append(edge)
        return shape.chamfer(1.0, None, [edge])

    out, unresolved = builder._sequential_blend(plate, [line, arc], apply_one, 1.0, plate)
    assert not unresolved, unresolved
    assert len(calls) == 1, f"{len(calls)} kernel calls for one chain"
    assert abs(out.volume - one.volume) < 1e-6, (out.volume, one.volume)
    assert len(out.faces()) == len(one.faces()), (len(out.faces()), len(one.faces()))
    print(f"{PASS} two picks on one tangent rim are chamfered once")


def test_a_bloated_heal_gets_its_real_tolerance():
    """A heal that claims 0.8 mm where its geometry needs nothing comes back
    with the tolerance its edges need; a native heal is left alone."""
    from build123d import Box
    from OCP.BRep import BRep_Builder
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
    from OCP.ShapeAnalysis import ShapeAnalysis_ShapeTolerance
    from OCP.TopAbs import TopAbs_SHAPE

    box = Box(20, 20, 10)
    bloated = builder._wrap_topods(BRepBuilderAPI_Copy(box.wrapped, True, False).Shape())
    BRep_Builder().UpdateVertex(bloated.vertices()[0].wrapped, 0.8)
    tol = ShapeAnalysis_ShapeTolerance()
    assert tol.Tolerance(bloated.wrapped, 1, TopAbs_SHAPE) > 0.79

    fixed = builder._heal_true_tolerance(box, bloated)
    assert tol.Tolerance(fixed.wrapped, 1, TopAbs_SHAPE) <= 1e-6, tol.Tolerance(fixed.wrapped, 1, TopAbs_SHAPE)
    assert fixed.is_valid
    assert abs(fixed.volume - box.volume) < 1e-9
    # Untouched below the floor: the same object back, so a native Delete Face
    # builds exactly what it built before.
    assert builder._heal_true_tolerance(box, box) is box
    print(f"{PASS} a heal's tolerance is cut back to what its geometry needs")


def test_a_merged_pick_is_left_out_not_rebound():
    """A pick stored on a corner of the edges either side of it (the edge it
    named was merged into them) is left out, with a note; a corner pick with no
    picked edge through it is refused, naming the edges that meet there. RED
    before: both bound the upright edge at that corner, silently."""
    import errors
    from build123d import Box, Vector
    from geom_select import resolve_edges

    box = Box(40, 30, 10)
    corner = [20.0, 15.0, 5.0]
    top = [e for e in box.edges() if abs(e.center().Z - 5) < 1e-9
           and e.distance_to(Vector(*corner)) < 1e-9]
    assert len(top) == 2
    picks = [{"kind": "edge", "by": "nearest", "point": list(e.center())} for e in top]
    diag = []
    got = resolve_edges(box, picks + [{"kind": "edge", "by": "nearest", "point": corner}], diag, "f1")
    assert len(got) == 2 and all(any(g.wrapped.IsSame(t.wrapped) for t in top) for g in got), \
        [(g.center(), g.length) for g in got]
    assert len(diag) == 1 and diag[0]["lossy"] and diag[0]["at"] == corner, diag

    for sel in ([{"kind": "edge", "by": "nearest", "point": corner}],
                {"kind": "edge", "by": "nearest", "point": corner}):
        diag = []
        try:
            got = resolve_edges(box, sel, diag, "f1")
        except errors.GeomError as e:
            assert e.code == errors.AMBIGUOUS_REFERENCE, e.code
            assert "(20.00, 15.00, 5.00)" in str(e) and "3 edges meet" in str(e), str(e)
            assert diag and diag[-1]["code"] == errors.AMBIGUOUS_REFERENCE, diag
        else:
            raise AssertionError(f"a corner pick bound {[(g.center(), g.length) for g in got]}")
    # A live edge's own midpoint resolves exactly as before.
    mid = [{"kind": "edge", "by": "nearest", "point": list(top[0].center())}]
    assert resolve_edges(box, mid, [], "f1")[0].wrapped.IsSame(top[0].wrapped)
    print(f"{PASS} a pick merged into the picked edges beside it is left out, a lone corner pick is refused")


def test_a_chamfer_too_big_says_which_edge_and_how_big():
    """A top edge 0.8 mm from a hole: a 1.5 mm chamfer names that edge and the
    size it takes. RED before: OCCT's "try a smaller length value(s)"."""
    import builder as B

    doc = {"parameters": {}, "features": [
        {"id": "b1", "type": "box", "length": 40, "width": 30, "height": 10},
        {"id": "c1", "type": "cylinder", "radius": 3, "height": 20, "y": 11.2},
        {"id": "cb", "type": "combine", "operation": "cut", "target": "body1", "tools": ["body2"]},
        {"id": "f1", "type": "chamfer", "distance": 1.5, "edges": [
            {"kind": "edge", "by": "nearest", "point": [0, 15, 5]}]}]}
    _, err, _ = B.rebuild(doc)
    assert len(err) == 1 and err[0]["feature_id"] == "f1", err
    msg = err[0]["message"]
    assert "(0.00, 15.00, 5.00)" in msg and "up to 0.7" in msg, msg
    assert "smaller length" not in msg, msg
    doc["features"][-1]["distance"] = 0.75
    _, err, bodies = B.rebuild(doc)
    assert not err and bodies[0]["shape"].is_valid, err
    print(f"{PASS} a chamfer too big for its edge says which edge and the size that fits")


def test_the_size_search_never_runs_in_the_worker():
    """Every size the failure message tries runs in the probe's process. RED
    before: the search called the kernel in the worker, and on fuzz chain c045
    a smaller chamfer there left the process to segfault on its next call."""
    import builder as B

    sizes = []
    real = B.chamfer

    def recording(objs, length=None, **k):
        sizes.append(length)
        return real(objs, length=length, **k)

    doc = {"parameters": {}, "features": [
        {"id": "b1", "type": "box", "length": 40, "width": 30, "height": 10},
        {"id": "c1", "type": "cylinder", "radius": 3, "height": 20, "y": 11.2},
        {"id": "cb", "type": "combine", "operation": "cut", "target": "body1", "tools": ["body2"]},
        {"id": "f1", "type": "chamfer", "distance": 1.5, "edges": [
            {"kind": "edge", "by": "nearest", "point": [0, 15, 5]}]}]}
    B.chamfer = recording
    try:
        _, err, _ = B.rebuild(doc)
    finally:
        B.chamfer = real
    assert len(err) == 1 and "up to 0.7" in err[0]["message"], err
    assert sizes and all(s == 1.5 for s in sizes), f"the worker ran chamfers at {sorted(set(sizes))}"
    print(f"{PASS} the size search runs in the probe's process, never in the worker")


def test_fuzz_chain_c045():
    """native-tidy's fuzz chain c045: a 0.5 mm chamfer after two fillets on an
    imported body, when SINDRI_C045_DOC (the chain's document) and
    SINDRI_C045_BLOBS (its blob dir) are given; the model is a Thingi10K file
    and never committed. Replayed in a subprocess, because the RED is a
    segfault: before, the worker died every time."""
    import subprocess
    import sys

    doc, blobs = os.environ.get("SINDRI_C045_DOC"), os.environ.get("SINDRI_C045_BLOBS")
    if not doc or not blobs or not os.path.exists(doc):
        print("- fuzz chain c045 not given (SINDRI_C045_DOC, SINDRI_C045_BLOBS), skipped")
        return
    script = (
        "import json, sys\n"
        "sys.path.insert(0, '.')\n"
        "import builder\n"
        f"d = json.load(open({doc!r}))\n"
        "_, err, bodies = builder.rebuild({'parameters': {}, 'features': d['features']})[:3]\n"
        "print(json.dumps([e.get('message') for e in err]))\n")
    env = dict(os.environ, SINDRI_BLOB_DIR=blobs, SINDRI_DISK_CACHE="0")
    run = subprocess.run([sys.executable, "-I", "-c", script], cwd=os.path.dirname(os.path.abspath(__file__)),
                         env=env, capture_output=True, text=True, timeout=600)
    assert run.returncode == 0, f"the rebuild died: exit {run.returncode}"
    msgs = json.loads(run.stdout.strip().splitlines()[-1])
    # The size search may or may not finish inside its budget (every smaller
    # size crashes the probe's process, and each costs a fresh one), so the
    # words are either the search's or the kernel's; what matters is that the
    # chamfer is refused and the process lives.
    assert len(msgs) == 1 and msgs[0].startswith("Chamfer failed on {body}"), msgs
    print(f"{PASS} fuzz chain c045 refuses its chamfer in words and the process lives")


def _field_features(path, blob_dir):
    with zipfile.ZipFile(path) as z:
        doc = json.loads(z.read("document.json"))
        for name in z.namelist():
            if name.startswith("geom/"):
                with open(os.path.join(blob_dir, os.path.basename(name)), "wb") as fh:
                    fh.write(z.read(name))
    doc = doc.get("doc", doc)
    return doc["features"]


def test_the_field_document():
    """Thomas's phone case: Delete Face, Press/Pull +1.5, the rim chamfer."""
    path = os.environ.get("SINDRI_NORD5_DOC")
    if not path or not os.path.exists(path):
        print("- field document not given (SINDRI_NORD5_DOC), skipped")
        return
    import blobstore
    from build123d import Vector, extrude
    from OCP.ShapeAnalysis import ShapeAnalysis_ShapeTolerance
    from OCP.TopAbs import TopAbs_SHAPE

    saved = blobstore._default
    with tempfile.TemporaryDirectory() as d:
        blobstore._default = blobstore.BlobStore(d)
        try:
            feats = _field_features(path, d)
            ids = [f["id"] for f in feats]
            assert ids[3] == "f4" and feats[3]["type"] == "deleteFace", ids
            assert ids[4] == "f5" and feats[4]["type"] == "press-pull", ids

            # The heal: RED before, a 0.91 mm vertex over a 0.31 mm gap.
            _, err, bodies = builder.rebuild_cached({"parameters": {}, "features": feats[:4]})
            assert not err, err
            healed = bodies[0]["shape"]
            t = ShapeAnalysis_ShapeTolerance().Tolerance(healed.wrapped, 1, TopAbs_SHAPE)
            assert t < 0.35, f"the Delete Face heal claims {t:.3f} mm"

            # The Press/Pull: every mm3 of the prism arrives, no face is empty
            # or inside out, and the side faces merge into the walls below.
            # RED before: 266 mm3 short, faces of area 0 and -2.27, 1177 faces.
            pt = Vector(*feats[4]["face"]["point"])
            cap = min(healed.faces(), key=lambda f: f.distance_to(pt))
            prism = extrude(cap, feats[4]["distance"]).volume
            _, err, bodies = builder.rebuild_cached({"parameters": {}, "features": feats[:5]})
            assert not err, err
            pulled = bodies[0]["shape"]
            gain = pulled.volume - healed.volume
            assert abs(gain - prism) < 1.0, f"Press/Pull added {gain:.3f} mm3 of a {prism:.3f} mm3 prism"
            bad = [round(f.area, 6) for f in pulled.faces() if f.area < 1e-6]
            assert not bad, f"faces with no area or inside out: {bad}"
            assert len(pulled.faces()) < 1000, len(pulled.faces())

            # The rim chamfer as saved, and at 0.5. Thomas edited the document
            # on 2026-11-23: the chamfer is now the last feature (f14, after
            # three more Press/Pulls), with 10 picks, saved at 1.499 mm, and it
            # builds at 1 mm too. The 15-pick chamfer whose pick 14 was a
            # 0.00004 mm edge of the broken corner is gone from the document;
            # test_a_merged_pick_is_left_out_not_rebound keeps that rule.
            # Measured 2026-11-24 on the saved document: 0.5 removes 70.6 mm3,
            # 1.499 removes 463.0 mm3, every pick resolved, the body valid.
            ci = next(i for i, f in enumerate(feats) if f["type"] == "chamfer")
            before = builder.rebuild_cached({"parameters": {}, "features": feats[:ci]})[2][0]["shape"]
            removed = []
            for dist in (0.5, feats[ci]["distance"]):
                ch = dict(feats[ci], distance=dist)
                diag = []
                _, err, bodies = builder.rebuild_cached(
                    {"parameters": {}, "features": feats[:ci] + [ch]}, diagnostics=diag)
                assert not err, (dist, err)
                notes = [x for x in diag if x.get("feature_id") == ch["id"]]
                assert not notes, (dist, notes)
                body = bodies[0]["shape"]
                assert body.is_valid, dist
                removed.append(before.volume - body.volume)
            assert 0.0 < removed[0] < removed[1], removed
            print(f"{PASS} the field document heals, pulls the whole prism and chamfers its rim at "
                  f"0.5 ({removed[0]:.1f} mm3) and as saved, {feats[ci]['distance']:g} mm "
                  f"({removed[1]:.1f} mm3)")
        finally:
            blobstore._default = saved


if __name__ == "__main__":
    test_a_chain_is_chamfered_once()
    test_a_bloated_heal_gets_its_real_tolerance()
    test_a_merged_pick_is_left_out_not_rebound()
    test_a_chamfer_too_big_says_which_edge_and_how_big()
    test_the_size_search_never_runs_in_the_worker()
    test_fuzz_chain_c045()
    test_the_field_document()
    print("\nall rim chamfer tests passed")
