"""Split never keeps a piece with no material in it.

Field case, 2026-11-22: a Split on the plane of an imported case's back panel
top face gave the real piece plus a solid of volume 1e-19, which was that top
face twice, once each way round. Split kept it in the body, and a Press/Pull
on the panel then refused: "ambiguous face reference", two faces at the same
place with the same area.

The kernel only does this on that file's geometry, so the first test hands
Split exactly what the kernel returned there: the real pieces plus a flat
solid lying in the plane. The second runs the field file itself when
SINDRI_SPLIT_CASE_FILE points at it (it is a user's file and never committed).

Run:  uv run python test_split_flat_piece.py
"""

import os
import tempfile

import builder
from builder import import_geometry, rebuild

PASS = "✓"


def _flat_solid(z):
    """A face lying in the plane z, closed by itself reversed: no volume."""
    from build123d import Plane, Rectangle
    from OCP.BRep import BRep_Builder
    from OCP.TopoDS import TopoDS_Shell, TopoDS_Solid

    f = (Plane.XY.offset(z) * Rectangle(20, 20)).faces()[0].wrapped
    sh = TopoDS_Shell()
    bb = BRep_Builder()
    bb.MakeShell(sh)
    bb.Add(sh, f)
    bb.Add(sh, f.Reversed())
    so = TopoDS_Solid()
    bb.MakeSolid(so)
    bb.Add(so, sh)
    return so


def _doc(feats, keep, z):
    return {"parameters": {}, "features": feats + [
        {"id": "f2", "type": "split", "keep": keep, "groupSides": True, "body": "body1",
         "plane": {"origin": [0, 0, z], "normal": [0, 0, 1], "xdir": [1, 0, 0]}, "offset": 0}]}


def test_a_flat_piece_is_not_kept():
    """RED before the fix: keep=bottom held 2 solids, one of volume 0."""
    from build123d import Box, export_stl
    from OCP.BRep import BRep_Builder
    from OCP.TopoDS import TopoDS_Compound

    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "box.stl")
        export_stl(Box(40, 40, 10), p)
        imp = import_geometry(p, "stl")
    feats = [{"id": "f1", "type": "import", "format": "stl", "name": "box", "geom": imp["geom"]}]

    real = builder._run_splitter

    def with_flat(w, tool):
        res = real(w, tool)
        if res is None:
            return None
        comp = TopoDS_Compound()
        bb = BRep_Builder()
        bb.MakeCompound(comp)
        for p in builder._split_parts(res):
            bb.Add(comp, p)
        bb.Add(comp, _flat_solid(1.0))
        return comp

    builder._run_splitter = with_flat
    try:
        out = {}
        for keep in ("bottom", "top", "both"):
            _, err, bodies = rebuild(_doc(feats, keep, 1.0))
            assert not err, (keep, err)
            out[keep] = [s.volume for b in bodies for s in b["shape"].solids()]
    finally:
        builder._run_splitter = real
    for keep, vols in out.items():
        assert all(v > 1.0 for v in vols), (keep, vols)
    assert len(out["bottom"]) == 1 and len(out["top"]) == 1 and len(out["both"]) == 2, out
    print(f"{PASS} a flat solid the kernel hands back is dropped, on every keep side")


def test_a_real_thin_piece_is_kept():
    """The rule is no material, not small: a 0.01 mm skin stays."""
    from build123d import Box

    assert builder._flat_piece(_flat_solid(0.0))
    assert not builder._flat_piece(Box(20, 20, 0.01).wrapped)
    print(f"{PASS} a 0.01 mm thin piece is material and is kept")


def test_the_field_file():
    """Split on the back panel's top face, then Press/Pull that face."""
    path = os.environ.get("SINDRI_SPLIT_CASE_FILE")
    if not path or not os.path.exists(path):
        print("- field file not given (SINDRI_SPLIT_CASE_FILE), skipped")
        return
    imp = import_geometry(path, "stl")
    feats = [{"id": "f1", "type": "import", "format": "stl", "name": "case", "geom": imp["geom"]},
             {"id": "f2", "type": "split", "keep": "bottom", "groupSides": True, "body": "body1",
              "plane": {"origin": [0, 1.4, 0], "normal": [0, 1, 0], "xdir": [0, 0, 1]}, "offset": 0}]
    _, err, bodies = rebuild({"parameters": {}, "features": feats})
    assert not err, err
    solids = [s for b in bodies for s in b["shape"].solids()]
    assert len(solids) == 1, [s.volume for s in solids]
    v0 = solids[0].volume
    feats.append({"id": "f3", "type": "press-pull", "distance": 1, "operation": "join", "body": "body1",
                  "face": {"kind": "face", "by": "nearest", "point": [32.541, 1.4, 87.626], "body": "body1"}})
    _, err, bodies = rebuild({"parameters": {}, "features": feats})
    assert not err, err
    v1 = sum(s.volume for b in bodies for s in b["shape"].solids())
    assert v1 > v0 + 1000, (v0, v1)
    print(f"{PASS} the field file splits on its panel face and the panel extrudes")


if __name__ == "__main__":
    test_a_flat_piece_is_not_kept()
    test_a_real_thin_piece_is_kept()
    test_the_field_file()
    print("\nall split flat piece tests passed")
