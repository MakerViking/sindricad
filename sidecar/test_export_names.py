"""An export carries the names on screen, and carries them undamaged.

The app keeps a body's rename beside the document, never in it, so an export it
did not send the names to wrote "Box.stl" for a body shown as "Lid". And a STEP
name outside ASCII came out as mojibake ("Gehäuse" as "GehÃ¤use"), worse with
every trip.

Run: uv run python test_export_names.py
"""

import json
import os
import re
import shutil
import struct
import sys
import tempfile
import zipfile
from xml.etree import ElementTree

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import server  # noqa: E402
from step_assembly import read_assembly  # noqa: E402

PASS = "  ok"

DOC = {"parameters": {}, "features": [
    {"id": "f1", "type": "box", "length": 20, "width": 20, "height": 10},
    {"id": "f2", "type": "cylinder", "radius": 5, "height": 30, "x": 50},
    {"id": "f3", "type": "box", "length": 5, "width": 5, "height": 5, "x": 90},
]}


def export(path, fmt, names, **kw):
    res = server._export_job(DOC, fmt, path, body_names=names, **kw)
    assert "error" not in res, res
    return res


def products(path):
    """The PRODUCT names as another reader sees them, before any decoding."""
    raw = open(path, "rb").read()
    assert raw.isascii(), "a STEP file is ASCII; other characters go in escapes"
    return re.findall(r"PRODUCT\(\s*'((?:[^']|'')*)'", raw.decode())


def test_every_format_uses_the_names_on_screen(tmp):
    names = {"body1": "Lid", "body2": "Hinge pin (2)"}
    res = export(os.path.join(tmp, "parts.stl"), "stl", names, separate=True)
    got = [os.path.basename(p) for p in res["paths"]]
    assert got == ["Lid.stl", "Hinge pin (2).stl", "Box.stl"], got  # the third was never renamed

    p = os.path.join(tmp, "whole.step")
    export(p, "step", names)
    assert products(p)[:3] == ["whole", "Lid", "Hinge pin (2)"], products(p)

    p = os.path.join(tmp, "whole.glb")
    export(p, "glb", names)
    raw = open(p, "rb").read()
    doc = json.loads(raw[20:20 + struct.unpack("<I", raw[12:16])[0]])
    assert [n["name"] for n in doc["nodes"]][:3] == ["SindriCAD", "Lid", "Hinge pin (2)"], doc["nodes"]

    # a later export without the names must not find them on the cached bodies
    p = os.path.join(tmp, "plain.step")
    export(p, "step", {})
    assert "Lid" not in products(p), "the rename was written onto the rebuild cache"
    print(f"{PASS} STL files, STEP products and GLB nodes carry the renames")


def test_a_single_body_step_is_named_too(tmp):
    p = os.path.join(tmp, "one.step")
    export(p, "step", {"body2": "Pin"}, body="body2")
    # a body whose shape is a wrapped solid is two products, both the body
    assert set(products(p)) == {"Pin"}, products(p)
    res = export(os.path.join(tmp, "each.step"), "step", {"body1": "Lid", "body2": "Pin", "body3": "Foot"}, separate=True)
    assert [set(products(x)) for x in res["paths"]] == [{"Lid"}, {"Pin"}, {"Foot"}]
    print(f"{PASS} one body written on its own names its STEP product")


def test_step_names_survive_a_round_trip(tmp):
    """Every awkward class: Latin-1, CJK, past the BMP, a quote, text that looks
    like a STEP escape, and names long enough for OCCT to wrap mid-string."""
    awkward = ["Ølåda", "部品", "x😀å", "Bob's \"lid\"", "a\\X2\\0041\\X0\\b", "部品" * 50,
               "😀" * 50, "'" * 100, "ab 部 " * 15 + "z"] + ["q" * k + "部'é\\z" for k in range(50, 74)]
    for i in range(0, len(awkward), 3):
        want = awkward[i:i + 3]
        p = os.path.join(tmp, "Gehäuse.step")
        export(p, "step", {f"body{j + 1}": n for j, n in enumerate(want)})
        products(p)
        got = [n.name for n in read_assembly(p).nodes]
        assert got == ["Gehäuse", *want], (got, want)
    raw = open(p, "rb").read().decode()
    assert "~" not in raw, "a placeholder was left in the file"
    assert "FILE_NAME('Geh\\X2\\00E4\\X0\\use'" in raw, raw[:400]
    assert not [f for f in os.listdir(tmp) if f.startswith(".sindri-")], "temporary file left behind"
    print(f"{PASS} {len(awkward)} awkward names come back as they were")


def test_untrusted_names_make_safe_distinct_files(tmp):
    bad = {"body1": "../../CAFE\u0301\u202e\x00", "body2": "..\\..\\café", "body3": "con"}
    res = export(os.path.join(tmp, "bad.stl"), "stl", bad, separate=True)
    got = [os.path.basename(p) for p in res["paths"]]
    assert all(os.path.dirname(p) == os.path.join(tmp, "bad") for p in res["paths"]), res
    keys = {server._name_key(n) for n in got}
    assert len(keys) == 3, got
    assert not any(re.search(r'[<>:"/\\|?*\x00-\x1f\u202e]', n) for n in got), got
    assert got[2] == "_con.stl", got

    # the same accent composed two ways, and in two cases, is one file on macOS
    res = export(os.path.join(tmp, "twins.stl"), "stl",
                 {"body1": "é", "body2": "e\u0301", "body3": "É"}, separate=True)
    assert len({server._name_key(os.path.basename(p)) for p in res["paths"]}) == 3, res
    for label in ("CON.part", "com\u00b9", "NUL .x", "conin$"):
        stem = server._safe_part_filename(label, "b").split(".")[0].strip().lower()
        assert stem not in server._WINDOWS_RESERVED, label
    assert server._safe_part_filename(".hidden. ", "b") == "hidden"
    assert server._safe_part_filename("bad\ud800", "b") == "bad"

    # junk where the names should be changes nothing
    for junk in (None, [1], "x", {"body1": {"a": 1}, "body2": 7, "body3": "\u200b"}):
        export(os.path.join(tmp, "junk.step"), "step", junk)
    print(f"{PASS} names from a stranger's document cannot escape, collide or break a file")


def test_a_control_character_does_not_break_the_print_project(tmp):
    p = os.path.join(tmp, "p.3mf")
    res = server._export_project_job(DOC, p, [], {}, {"body1": "Lid\x01\x0b"}, {})
    assert "error" not in res, res
    with zipfile.ZipFile(p) as z:
        ElementTree.fromstring(z.read("3D/3dmodel.model"))
        cfg = ElementTree.fromstring(z.read("Metadata/model_settings.config"))
    assert cfg.find("object/metadata[@key='name']").get("value") == "Lid"
    print(f"{PASS} a control character in a name leaves the print project readable")


def main():
    for test in (test_every_format_uses_the_names_on_screen, test_a_single_body_step_is_named_too,
                 test_step_names_survive_a_round_trip, test_untrusted_names_make_safe_distinct_files,
                 test_a_control_character_does_not_break_the_print_project):
        tmp = tempfile.mkdtemp()
        try:
            test(tmp)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
    print("all export-name tests passed")


if __name__ == "__main__":
    main()
