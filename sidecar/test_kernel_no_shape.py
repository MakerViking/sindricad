"""A step the kernel gives back nothing for is red in words, not "Null TopoDS_Shape object".

Field report 6ddd01dc: the Mirror on Doug's dial fuses a 1,192-face body with
its own mirror image, about 4 GB of memory. Where memory runs out, OCCT's
boolean finishes with an empty result, build123d raises a bare ValueError on
it, and the rebuild loop passed that on as if it were one of our sentences:
the timeline read "Null TopoDS_Shape object".

That needs gigabytes to reproduce, so the test uses the other way to the same
empty result, which is deterministic: a body holding a solid AND a loose
surface (an import kept as one body). OCCT refuses to fuse the two, so a Mirror
of that body comes back empty every time. Asserted: the step is red with a
code and a plain sentence, and the body is left exactly as it was.

Run: uv run python test_kernel_no_shape.py
"""

import copy
import os
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from build123d import Box, Compound, Face, Pos  # noqa: E402

import builder  # noqa: E402
import errors  # noqa: E402

PASS = "  ok"


def _solid_and_sheet_import():
    """An import feature kept as ONE body (explode: false) whose geometry is a
    4 mm cube and a 3x3 sheet floating above it, both right of the YZ plane."""
    body = Compound([Pos(10, 0, 0) * Box(4, 4, 4), Pos(10, 0, 5) * Face.make_rect(3, 3)])
    return {"id": "i1", "type": "import", "name": "Part", "explode": False,
            "brep": builder._shape_to_brep_b64(body)}


def _build(features):
    return builder.rebuild({"parameters": {}, "features": copy.deepcopy(features)})


def test_an_empty_mirror_is_red_in_words():
    """RED before: the error read "Null TopoDS_Shape object", with no code."""
    _p, errs, bodies = _build([_solid_and_sheet_import(),
                               {"id": "m", "type": "mirror", "plane": "YZ"}])
    assert [e["feature_id"] for e in errs] == ["m"], errs
    err = errs[0]
    assert err.get("code") == errors.KERNEL_NO_SHAPE, err
    assert "TopoDS" not in err["message"] and "gave back nothing" in err["message"], err
    # the body is the one the import made: the Mirror changed nothing
    assert len(bodies) == 1, [b["id"] for b in bodies]
    s = bodies[0]["shape"]
    assert len(s.solids()) == 1 and abs(s.volume - 64.0) < 1e-6, (len(s.solids()), s.volume)
    bb = s.bounding_box()
    assert bb.min.X > 0, f"the mirrored half must not be there: x from {bb.min.X}"
    print(PASS, "an empty Mirror is red with kernelNoShape and a plain sentence, the body untouched")


def test_a_mirror_of_a_plain_body_still_builds():
    """Guard: only the empty result is reworded; a normal Mirror is unchanged."""
    _p, errs, bodies = _build([
        {"id": "b", "type": "box", "length": 4, "width": 4, "height": 4, "x": 10},
        {"id": "m", "type": "mirror", "plane": "YZ"},
    ])
    assert errs == [], errs
    s = bodies[0]["shape"]
    assert len(s.solids()) == 2 and abs(s.volume - 128.0) < 1e-6, (len(s.solids()), s.volume)
    print(PASS, "a Mirror of a plain box still builds: 2 solids, 128 mm3")


def test_our_own_sentences_are_left_alone():
    """Only build123d's exact words are replaced: a ValueError of ours that
    happens to mention a null shape keeps its own text, and a GeomError keeps
    its own code."""
    ours = ValueError("Null TopoDS_Shape object on the sketch plane")
    assert builder._plain_null_shape(ours) is ours
    coded = errors.GeomError(builder._B123D_NULL_SHAPE, code=errors.MIRROR_NO_PLANE)
    assert builder._plain_null_shape(coded) is coded
    print(PASS, "other ValueErrors and coded errors pass through unchanged")


if __name__ == "__main__":
    test_an_empty_mirror_is_red_in_words()
    test_a_mirror_of_a_plain_body_still_builds()
    test_our_own_sentences_are_left_alone()
    print("\nall kernel-no-shape tests passed")
