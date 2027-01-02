"""A Mirror (or pattern) of an imported body is checked before it is kept.

Edit-path fix round (2026-11-22): Mirror and pattern cells join the body with
moved copies of itself in the tidy-up's copies mode, which never merges two of
the body's own faces, and so never ran any validity check at all: a broken
join would have gone green. Battery 1 measured Mirror on Thomas's phone case
coming back invalid. Now, on a body that carries an import's tolerances, the
faces the boolean rebuilt and the faces the tidy-up made are checked one by
one; a bad one sends the result to the whole-body check and, if the join
itself is broken, the Mirror is refused in words.

The kernel's verdict is stubbed (a real broken join needs Thomas's file): the
checker reports a face on the mirror plane, and the joined body, as invalid.

Run:  uv run python test_mirror_checked.py
"""

from build123d import Box

import builder

PASS = "✓"


def _doc():
    return {"parameters": {}, "features": [
        {"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
        {"id": "dp", "type": "datumPlane", "plane": {"origin": [0, 0, 0], "normal": [1, 0, 0],
                                                   "xdir": [0, 1, 0]}, "offset": 20},
        {"id": "m", "type": "mirror", "plane": "dp"},
    ]}


def _broken_join_checker():
    import OCP.BRepCheck as bc
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer

    real = bc.BRepCheck_Analyzer

    class Checker:
        def __init__(self, shape, *a):
            self.shape = shape

        def IsValid(self):
            s = self.shape
            if s.ShapeType() == TopAbs_FACE:
                b = Bnd_Box()
                BRepBndLib.Add_s(s, b)
                x0, _y0, _z0, x1, _y1, _z1 = b.Get()
                return not (x0 < 20 - 1e-3 and x1 > 20 + 1e-3)  # a face across the plane
            n, ex = 0, TopExp_Explorer(s, TopAbs_FACE)
            while ex.More():
                n += 1
                ex.Next()
            return n <= 6  # the box itself is sound, anything joined is not
    return bc, real, Checker


def _rebuild_with(checker_on, imported):
    bc, real, Checker = _broken_join_checker()
    real_tol = getattr(builder, "_carries_import_tolerance", None)
    builder._carries_import_tolerance = lambda s: imported
    if checker_on:
        bc.BRepCheck_Analyzer = Checker
    try:
        return builder.rebuild(_doc())
    finally:
        bc.BRepCheck_Analyzer = real
        if real_tol is not None:
            builder._carries_import_tolerance = real_tol


def test_a_broken_mirror_of_an_imported_body_is_refused():
    """RED before: no error, the broken join kept."""
    _p, err, bodies = _rebuild_with(True, True)
    assert err and err[0]["feature_id"] == "m", err
    assert "Mirror came back broken" in err[0]["message"], err[0]
    assert abs(bodies[0]["shape"].volume - 12000) < 1e-6, bodies[0]["shape"].volume
    print(f"{PASS} a broken Mirror of an imported body is refused, the body kept")


def test_a_mirror_still_builds():
    _p, err, bodies = _rebuild_with(False, True)
    assert not err, err
    s = bodies[0]["shape"]
    assert len(s.faces()) == 6 and abs(s.volume - 24000) < 1e-6, (len(s.faces()), s.volume)
    print(f"{PASS} a sound Mirror of an imported body builds: 6 faces, {s.volume:.0f} mm3")


def test_a_native_mirror_pays_no_check():
    """Guard: a body the predicate calls native is not checked by BRepCheck
    at all (the measured +5% budget): the stub calls the face on the mirror
    plane broken, and nothing asks it. Since round 0101 every Mirror has its
    shells and solids read and its volume measured instead
    (`builder._structure_sound`, `_union_lost`; the native Mirror that is
    refused is in test_copies_join_checked.py). The predicate is stubbed:
    edge tolerance is a stand-in, and some native bodies (curved-intersection
    fillets, threads) read as imported; see `builder._IMPORT_EDGE_TOL`."""
    _p, err, bodies = _rebuild_with(True, False)
    assert not err, err
    print(f"{PASS} a native Mirror runs no face check")


def test_import_tolerance_reads_the_edges():
    from OCP.BRep import BRep_Builder
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    box = Box(10, 10, 10)
    assert not builder._carries_import_tolerance(box)
    e = TopExp_Explorer(box.wrapped, TopAbs_EDGE).Current()
    BRep_Builder().UpdateEdge(TopoDS.Edge_s(e), 1e-4)
    assert builder._carries_import_tolerance(box)
    print(f"{PASS} an edge looser than {builder._IMPORT_EDGE_TOL:g} mm marks a body as imported")


if __name__ == "__main__":
    test_import_tolerance_reads_the_edges()
    test_a_mirror_still_builds()
    test_a_native_mirror_pays_no_check()
    test_a_broken_mirror_of_an_imported_body_is_refused()
    print("\nall checked-mirror tests passed")
