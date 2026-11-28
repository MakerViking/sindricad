"""A press/pull that ends red leaves the model exactly as it was before it.

A multi-face press/pull pushed its faces one by one INTO the body, so when a
later face refused (a tie, an up-to it can never reach), the faces before it
stayed pushed: the step was red and the model had still changed. Measured on a
field document: a red two-face join added 4562 mm3 (one 2281 mm2 lip face
pushed 2 mm).

Entered through the server: server._rebuild_job (the reply the app reads, for
which step is red) and server._mass_properties_job (exact volume, face count,
solids, valid). The oracle is the body as built WITHOUT the step.

Run: uv run python test_red_press_pull_untouched.py
"""
import os
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

PASS = "  ok"

BOX1 = {"id": "b1", "type": "box", "length": 20, "width": 20, "height": 10}  # x,y -10..10, z -5..5
BOX2 = {"id": "b2", "type": "box", "length": 20, "width": 20, "height": 10}
UP = {"id": "mv", "type": "move", "dx": 0, "dy": 0, "dz": 15, "rx": 0, "ry": 0, "rz": 0,
      "bodies": ["body2"]}  # body2 z 10..20, straight above body1
TOP = {"kind": "face", "by": "nearest", "point": [0, 0, 5]}
SIDE = {"kind": "face", "by": "nearest", "point": [10, 0, 0]}
TIE = {"kind": "face", "by": "nearest", "point": [15, 15, 0]}  # 5 mm from the +x AND the +y wall


def _doc(features):
    return {"parameters": {}, "features": features}


def _red(features, fid):
    import server
    reply = server._rebuild_job(_doc(features), 0.1)
    assert "error" not in reply, reply.get("error")
    return [e for e in reply.get("featureErrors") or () if e.get("feature_id") == fid]


def _body1(features):
    import server
    res = server._mass_properties_job(_doc(features), ["body1"], True)
    b = res["bodies"][0]
    return {"volume": round(b["volume"], 6), "faces": b["counts"]["faces"],
            "solids": b["counts"]["solids"], "valid": b.get("valid", b.get("checks", {}).get("valid"))}


def _check(base, pp, label):
    want = _body1(base)
    err = _red(base + [pp], pp["id"])
    assert err, f"{label}: the step is not red"
    got = _body1(base + [pp])
    assert got == want, f"{label}: a red step changed the model: {got} != {want}"
    print(PASS, f"{label}: red, and body1 is exactly as without it ({want['volume']} mm3, "
                f"{want['faces']} faces)")


def test_second_face_tie_leaves_the_body_untouched():
    pp = {"id": "pp", "type": "press-pull", "operation": "join", "distance": 2,
          "body": "body1", "face": [TOP, TIE]}
    _check([BOX1], pp, "two faces, the second a tie")


def test_second_face_cut_tie_leaves_the_body_untouched():
    pp = {"id": "pp", "type": "press-pull", "operation": "cut", "distance": -2,
          "body": "body1", "face": [TOP, TIE]}
    _check([BOX1], pp, "a cut, the second face a tie")


def test_up_to_second_face_unreachable_leaves_the_body_untouched():
    # the top reaches body2's bottom; the +x wall runs alongside that target
    up = {"kind": "face", "by": "nearest", "point": [0, 0, 10]}
    pp = {"id": "pp", "type": "press-pull", "operation": "join", "distance": 0,
          "body": "body1", "face": [TOP, SIDE], "upTo": up}
    _check([BOX1, BOX2, UP], pp, "up to, the second face can never reach it")


def test_a_green_two_face_press_pull_still_pushes_both():
    pp = {"id": "pp", "type": "press-pull", "operation": "join", "distance": 2,
          "body": "body1", "face": [TOP, SIDE]}
    assert not _red([BOX1, pp], "pp")
    got = _body1([BOX1, pp])
    # 20x20x10 -> 22 (x) x 20 (y) x 12 (z)
    assert abs(got["volume"] - 22 * 20 * 12) < 1e-3 and got["valid"], got
    print(PASS, "a two-face press/pull that builds still pushes both faces (5280 mm3)")


if __name__ == "__main__":
    for k, v in sorted(globals().items()):
        if k.startswith("test_") and callable(v):
            v()
    print("all passed")
