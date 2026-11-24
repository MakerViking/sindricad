"""A Shell that comes back as no solid at all is an error, not a green chip.

Edit battery, 2026-11-22: shelling a plate with a pocket and three counterbored
holes from its bottom face, 1 mm walls, returned 26 faces, NO solid and volume
0, with no error. The feature showed green and the next edit failed on a body
that was not there. The plate here is that case's own geometry (its 18 faces
and 14,883.178 mm3 match the corpus truth), built from features.

Run:  uv run python test_shell_broken.py
"""

import builder

PASS = "✓"


def _sk(i, ents, op, dist):
    return [
        {"id": f"s{i}", "type": "sketch",
         "plane": {"origin": [0, 0, 3.665], "normal": [0, 0, 1], "xdir": [1, 0, 0]},
         "entities": ents},
        {"id": f"e{i}", "type": "extrude", "sketch": f"s{i}", "distance": dist,
         "operation": op, "body": "body1"},
    ]


def _plate():
    feats = [{"id": "b", "type": "box", "length": 60.97, "width": 36.31, "height": 7.33}]
    feats += _sk(1, [{"type": "rectangle", "width": 12.29, "height": 14.524, "x": 5.44, "y": 0}],
                 "cut", -3)
    feats += _sk(2, [{"type": "circle", "radius": 5.423, "x": 8.1388, "y": -3.2459},
                     {"type": "circle", "radius": 6.086, "x": -19.6546, "y": -8.1254}], "cut", -2)
    feats += _sk(3, [{"type": "circle", "radius": 3.19, "x": 8.1388, "y": -3.2459},
                     {"type": "circle", "radius": 3.58, "x": -19.6546, "y": -8.1254},
                     {"type": "circle", "radius": 2.92, "x": -12.5098, "y": -6.3034}], "cut", -7.33)
    return feats


def _shell(t):
    return {"id": "sh", "type": "shell", "thickness": t,
            "faces": [{"kind": "face", "by": "nearest", "point": [0.4096, 0.2836, -3.665],
                       "body": "body1"}]}


def test_the_plate_is_the_battery_case():
    _p, err, bodies = builder.rebuild({"parameters": {}, "features": _plate()})
    assert not err, err
    s = bodies[0]["shape"]
    assert len(s.faces()) == 18 and abs(s.volume - 14883.178) < 1e-3, (len(s.faces()), s.volume)
    print(f"{PASS} fixture: the battery's plate, 18 faces, {s.volume:.3f} mm3")


def test_a_shell_with_no_solid_is_refused():
    """RED before the fix: no error, 0 solids, volume 0."""
    _p, err, bodies = builder.rebuild({"parameters": {}, "features": _plate() + [_shell(1)]})
    assert err and err[0]["feature_id"] == "sh", err
    assert "came back broken" in err[0]["message"], err[0]
    s = bodies[0]["shape"]
    assert s.solids() and abs(s.volume - 14883.178) < 1e-3, "the body before the shell was lost"
    print(f"{PASS} a shell that leaves no solid is refused, and the plate stays as it was")


def test_a_good_shell_still_builds():
    feats = [{"id": "b", "type": "box", "length": 40, "width": 30, "height": 10}, dict(
        _shell(1), faces=[{"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": "body1"}])]
    _p, err, bodies = builder.rebuild({"parameters": {}, "features": feats})
    assert not err, err
    s = bodies[0]["shape"]
    want = 40 * 30 * 10 - 38 * 28 * 9
    assert len(s.solids()) == 1 and abs(s.volume - want) < 1e-6, (s.volume, want)
    print(f"{PASS} an ordinary shell still builds: {s.volume:.1f} mm3")


def test_a_shell_that_keeps_almost_nothing_is_refused():
    """Recognition check 3: on the imported mixed-0001, Shell 1 mm came back a
    VALID solid of 0.28 mm3 out of 12,769 (the native part keeps 4,984), and
    the battery counted it as a pass. Here the kernel's offset is stubbed to
    hand back such a speck for a box opened at its top: refused in words, the
    box kept. RED before: no error, a 1 mm3 body."""
    from build123d import Box

    real = builder.offset

    def speck(shape, amount=0.0, openings=None, kind=None, **kw):
        return Box(1, 1, 1)

    feats = [{"id": "b", "type": "box", "length": 40, "width": 30, "height": 10}, dict(
        _shell(1), faces=[{"kind": "face", "by": "nearest", "point": [0, 0, 5], "body": "body1"}])]
    builder.offset = speck
    try:
        _p, err, bodies = builder.rebuild({"parameters": {}, "features": feats})
    finally:
        builder.offset = real
    assert err and "came back broken" in str(err[0]), err
    assert abs(bodies[0]["shape"].volume - 40 * 30 * 10) < 1e-6, bodies[0]["shape"].volume
    print(f"{PASS} a shell that keeps almost nothing is refused: {str(err[0])[:90]}")


if __name__ == "__main__":
    test_the_plate_is_the_battery_case()
    test_a_shell_with_no_solid_is_refused()
    test_a_good_shell_still_builds()
    test_a_shell_that_keeps_almost_nothing_is_refused()
    print("\nall broken-shell tests passed")
