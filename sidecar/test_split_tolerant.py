"""Split cuts an imported part that is only as exact as its tolerance.

Mesh eval baseline, 2026-11-21: Split refused 23 of 112 imported cases as
"damaged", a rotated 40 mm plate with one hole among them. All were valid and
the splitter cut them cleanly, but the pieces' volumes summed 0.01% to 0.2% off
the part's, past the 1e-4 backstop: cutting a part re-resolves the loose edges
it crosses. The backstop now allows up to 10 x tolerance x cut area (capped at
1%), and still refuses the split that doubles material, which it is there for.

Run:  uv run python test_split_tolerant.py
"""

import os
import tempfile

import builder
from builder import import_geometry, rebuild

PASS = "✓"


def _plate_doc(d):
    """The smallest red case found: a plate with a hole, turned off-axis and
    exported fine, so its import carries loose edges."""
    from build123d import Box, Cylinder, Rot, export_stl

    p = os.path.join(d, "plate.stl")
    export_stl(Rot(13, 27, 5) * (Box(40, 40, 10) - Cylinder(6, 20)), p,
               tolerance=0.02, angular_tolerance=0.1)
    imp = import_geometry(p, "stl")
    return [{"id": "f1", "type": "import", "format": "stl", "name": "plate", "geom": imp["geom"]}]


def _split(feats, axis):
    _, err, bodies = rebuild({"parameters": {}, "features": feats})
    assert not err, err
    c = bodies[0]["shape"].bounding_box().center()
    n = [0.0, 0.0, 0.0]
    n[axis] = 1.0
    xd = [n[1], n[2], n[0]]
    doc = {"parameters": {}, "features": feats + [
        {"id": "f2", "type": "split", "keep": "both", "groupSides": True, "body": "body1",
         "plane": {"origin": [c.X, c.Y, c.Z], "normal": n, "xdir": xd}, "offset": 0}]}
    _, err, out = rebuild(doc)
    return bodies[0]["shape"].volume, err, out


def test_a_loose_imported_part_is_cut():
    """RED before the fix on X and Y: "every part ... is damaged"."""
    with tempfile.TemporaryDirectory() as d:
        feats = _plate_doc(d)
        for axis in (0, 1, 2):
            v, err, out = _split(feats, axis)
            assert not err, (axis, err)
            assert len(out) == 2, (axis, len(out))
            got = sum(b["shape"].volume for b in out)
            assert abs(got - v) < 0.01 * v, (axis, v, got)
    print(f"{PASS} a plate imported with loose edges splits on X, Y and Z")


def test_doubled_material_is_still_refused():
    """The backstop's own case: the kernel 'succeeds' with the whole part plus
    its lower half. Faked here by handing back exactly that."""
    from OCP.BRep import BRep_Builder
    from OCP.TopoDS import TopoDS_Compound

    real = builder._run_splitter

    def doubled(w, tool):
        res = real(w, tool)
        if res is None:
            return None
        comp = TopoDS_Compound()
        bb = BRep_Builder()
        bb.MakeCompound(comp)
        parts = builder._split_parts(res)
        bb.Add(comp, w)
        bb.Add(comp, parts[0])
        return comp

    with tempfile.TemporaryDirectory() as d:
        feats = _plate_doc(d)
        builder._run_splitter = doubled
        try:
            _, err, _ = _split(feats, 2)
        finally:
            builder._run_splitter = real
    # Still refused. The plate itself checks valid, so it is refused as the
    # kernel failing on it, not as damaged (field report 35cdf0cf).
    assert err and [e.get("code") for e in err] == ["splitFailed"], err
    print(f"{PASS} a split that doubles material is still refused")


def test_the_slack_is_the_floor_without_a_cut():
    """One piece, or none: no section, so nothing beyond the old 1e-4."""
    from build123d import Box

    w = Box(10, 10, 10).wrapped
    assert builder._split_volume_slack(w, 1000.0, [w]) == 1000.0 * builder._SPLIT_VOLUME_REL_TOL
    print(f"{PASS} without a cut the slack is the old relative floor")


if __name__ == "__main__":
    test_a_loose_imported_part_is_cut()
    test_doubled_material_is_still_refused()
    test_the_slack_is_the_floor_without_a_cut()
    print("\nall split tolerance tests passed")
