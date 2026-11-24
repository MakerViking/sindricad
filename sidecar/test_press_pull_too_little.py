"""A Press/Pull whose boolean moved almost nothing is refused, not a green chip.

Recognition check 1 (2026-11-21), Thomas's phone case after the Split: a -0.5 mm
push of the 8,923 mm2 back came back as a VALID body that had moved -0.05 mm3 of
the -4,462 asked, with no error. `_refuse_more_than_the_prisms` caught a result
that moved too MUCH (the whole body gone), never one that moved too little; the
rule-D refusal covers the faces rule D frees, not the rest. The kernel's answer
is stubbed here (a real one that does this needs Thomas's file), and the edit
enters through `builder.rebuild` like the app's.

Run:  uv run python test_press_pull_too_little.py
"""

from build123d import Box, Pos

import builder

PASS = "✓"


def _doc(d):
    return {"parameters": {}, "features": [
        {"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
        {"id": "pp", "type": "press-pull", "distance": d, "operation": "join", "body": "body1",
         "face": {"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": "body1"}},
    ]}


def _with_kernel(answer, d):
    real = builder._tidied_bool

    def stub(base, tool, kind, *a, **k):
        return answer(base)

    builder._tidied_bool = stub
    builder._PP_LAST_VOLUME = None
    try:
        return builder.rebuild(_doc(d))
    finally:
        builder._tidied_bool = real


def test_a_push_that_removes_a_crumb_is_refused():
    """RED before: no error, the body 0.001 mm3 lighter."""
    _p, err, bodies = _with_kernel(lambda base: base - Pos(19.95, 14.95, 4.95) * Box(0.1, 0.1, 0.1), -0.5)
    assert err and err[0]["feature_id"] == "pp", err
    assert "almost nothing" in err[0]["message"], err[0]
    assert abs(bodies[0]["shape"].volume - 12000) < 1e-6
    print(f"{PASS} a -0.5 push that removes 0.001 mm3 is refused: {err[0]['message'][:80]}...")


def test_a_push_that_returns_the_body_unchanged_is_refused():
    _p, err, bodies = _with_kernel(lambda base: base, 1.0)
    assert err and "almost nothing" in err[0]["message"], err
    print(f"{PASS} a +1 push the kernel handed back unchanged is refused")


def test_real_pushes_still_build():
    for d, want in ((-0.5, 12000 - 600), (1.0, 12000 + 1200)):
        builder._PP_LAST_VOLUME = None
        _p, err, bodies = builder.rebuild(_doc(d))
        assert not err, err
        assert abs(bodies[0]["shape"].volume - want) < 1e-6, (d, bodies[0]["shape"].volume)
    print(f"{PASS} ordinary pushes in and out still build")


def test_a_push_through_a_thin_wall_into_a_cavity_still_builds():
    """Guard: a cut that removes only a SHARE of its prism is legitimate when
    the prism runs out of material: a 1 mm wall of a closed box pushed 4 mm
    into its cavity removes the wall under the face (a quarter of the prism)."""
    feats = [{"id": "b", "type": "box", "length": 40, "width": 30, "height": 10},
             {"id": "sh", "type": "shell", "thickness": 1, "faces": []},
             {"id": "pp", "type": "press-pull", "distance": -4, "operation": "join",
              "body": "body1",
              "face": {"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": "body1"}}]
    builder._PP_LAST_VOLUME = None
    _p, err, bodies = builder.rebuild({"parameters": {}, "features": feats})
    assert not err, err
    print(f"{PASS} a push through a thin wall into its cavity still builds "
          f"({bodies[0]['shape'].volume:.1f} mm3)")



# ------------------------------------------------- an import's GProp noise

def _cut_corner_stl(d):
    """A 60 x 40 x 3 plate, R 9.6 corners, its top loop chamfered 0.6, with a
    notch through its +x +y corner (test_import_cones' E3 fixture), as an
    STL at 8.2 degree facets. The import leaves that corner's chamfer as
    facets meeting along chords, where BRepGProp's patches do not close."""
    import math
    import os

    from build123d import Axis, Polygon, chamfer, export_stl, extrude, fillet

    p = fillet(Box(60, 40, 3).edges().filter_by(Axis.Z), 9.6)
    p = chamfer(p.edges().group_by(Axis.Z)[-1], 0.6)
    cx, cy = 30.0 - 9.6, 20.0 - 9.6

    def at(r, deg):
        return (cx + r * math.cos(math.radians(deg)), cy + r * math.sin(math.radians(deg)))

    notch = extrude(Polygon(at(8, 76), at(20, 76), at(20, -20), at(8, -20), align=None), amount=20, both=True)
    path = os.path.join(d, "cutcorner.stl")
    export_stl(p - notch, path, tolerance=1.0, angular_tolerance=math.radians(8.2))
    return path


def _closed_volume(shape):
    from import_gate import _tess_volume

    return _tess_volume(shape)


def _imported_facet():
    """(import feature, imported body, the facet at (28.92, 7.3, -0.14))."""
    import tempfile

    from build123d import GeomType, Vector

    imp = builder.import_geometry(_cut_corner_stl(tempfile.mkdtemp()), "stl")
    f1 = {"id": "im", "type": "import", "format": "stl", "name": "plate", "geom": imp["geom"]}
    _p, err, bodies = builder.rebuild({"parameters": {}, "features": [f1]})
    assert not err and len(bodies) == 1, err
    body = bodies[0]["shape"]
    face = min((f for f in body.faces() if f.geom_type == GeomType.PLANE),
               key=lambda f: (f.center() - Vector(28.92, 7.3, -0.14)).length)
    assert abs(face.area - 5.983) < 0.01, face.area
    return f1, body, face


def _push(f1, face, d):
    c = face.center()
    pp = {"id": "pp", "type": "press-pull", "distance": d, "operation": "join", "body": "body1",
          "face": {"kind": "face", "by": "nearest", "point": [c.X, c.Y, c.Z], "body": "body1"}}
    builder._PP_LAST_VOLUME = None
    return builder.rebuild({"parameters": {}, "features": [f1, pp]})


def test_a_small_push_on_an_import_is_judged_on_a_closed_volume():
    """Review 2026-11-23 (major): BRepGProp's volume on an imported body moves
    by about 0.01 mm3 when a boolean re-trims the facets round a face, so a
    -0.02 mm push of a 6 mm2 facet (0.12 mm3 asked; the tessellation moves
    0.1197, exactly the prism, and the body is valid) read 0.130 and was
    refused as "came back broken". RED before: refused. GREEN: it builds,
    and the closed volume moved by area x 0.02."""
    f1, body, face = _imported_facet()
    before = _closed_volume(body)
    _p, err, bodies = _push(f1, face, -0.02)
    assert not err, err
    out = bodies[0]["shape"]
    assert out.is_valid
    moved = before - _closed_volume(out)
    assert abs(moved - face.area * 0.02) < 1e-3 * face.area * 0.02, (moved, face.area * 0.02)
    print(f"{PASS} a -0.02 push of a {face.area:.2f} mm2 facet on an import builds "
          f"(closed dV {-moved:.5f} for {-face.area * 0.02:.5f} asked)")


def test_a_real_excess_on_an_import_is_still_refused():
    """Guard: the closed re-judge only overrules GProp's noise. A kernel
    answer that takes 1 mm3 more than the 0.12 mm3 prism holds is refused on
    the import too, and the message says how much in readable numbers."""
    from build123d import Pos

    f1, body, face = _imported_facet()
    real = builder._tidied_bool

    def stub(base, tool, kind, *a, **k):
        return real(base, tool, kind, *a, **k) - Pos(0, 0, 0) * Box(1, 1, 1)

    builder._tidied_bool = stub
    try:
        _p, err, bodies = _push(f1, face, -0.02)
    finally:
        builder._tidied_bool = real
    assert err and err[0]["feature_id"] == "pp", err
    msg = err[0]["message"]
    assert "came back broken" in msg and "0 mm³" not in msg, msg
    print(f"{PASS} a real excess on an import is still refused: {msg[:110]}...")


if __name__ == "__main__":
    test_real_pushes_still_build()
    test_a_push_through_a_thin_wall_into_a_cavity_still_builds()
    test_a_push_that_removes_a_crumb_is_refused()
    test_a_push_that_returns_the_body_unchanged_is_refused()
    test_a_small_push_on_an_import_is_judged_on_a_closed_volume()
    test_a_real_excess_on_an_import_is_still_refused()
    print("\nall too-little Press/Pull tests passed")
