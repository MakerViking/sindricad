""""Update import from source" shows what the update does to every later feature.

`import_update.compare_import(document, feature_id, patch)` builds the document
twice, as it is and with the import feature's fields replaced by `patch`, and
reports for the import and every feature after it: its error (message and
code), the bodies, faces and volume after it, how many faces it owns, and the
low-confidence reference resolutions it logged. Each row carries a verdict the
app shows: same, changed, broken (worked before, fails after) or fixed.

Entered through the real `compareImport` op (`server._dispatch`) with
`_run_stall` replaced by a stand-in that runs the job in this process.

Run: `.venv/bin/python test_import_update.py` from sidecar/.
"""
import asyncio
import json
import os
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault("SINDRI_SIDECAR_PORT", "8799")
os.environ.setdefault("SINDRI_DISK_CACHE", "0")
_ROOT = tempfile.mkdtemp(prefix="sindri-import-update-")
os.environ["SINDRI_BLOB_DIR"] = os.path.join(_ROOT, "blobs")
os.environ["SINDRI_SOURCE_DIR"] = os.path.join(_ROOT, "sources")
os.environ["SINDRI_IMPORT_CACHE_DIR"] = os.path.join(_ROOT, "import-cache")

PASS = "PASS"


def _box_geom(size):
    from build123d import Box
    from builder import import_geometry
    from mesh_writers import write_stl
    from tessellate import tessellate

    path = os.path.join(tempfile.mkdtemp(dir=_ROOT), "box.stl")
    positions, indices, _ids = tessellate(Box(size, size, size), tolerance=0.1)
    write_stl(positions, indices, path)
    return import_geometry(path, "stl")


def _doc(geom):
    h = 10.0  # the 20 mm box is centred: its +X+Y vertical corner edge is at (10, 10, z)
    return {"parameters": {}, "features": [
        {"id": "imp", "type": "import", "format": "stl", "name": "box", "geom": geom, "keepCavities": True},
        {"id": "ch", "type": "chamfer", "distance": 1.0,
         "edges": {"kind": "edge", "by": "nearest", "point": [h, h, 0.0], "body": "body1"}},
        {"id": "sp", "type": "split", "keep": "both", "groupSides": True, "body": "body1",
         "plane": {"origin": [0, 0, 0], "normal": [0, 0, 1], "xdir": [1, 0, 0]}, "offset": 0},
    ]}


class _FakeWs:
    def __init__(self):
        self.frames = []

    async def send(self, raw):
        self.frames.append(json.loads(raw))


def _compare(document, feature_id, patch):
    import server

    real = server._run_stall

    async def fake_run_stall(loop, fn, *args, stall=None, on_progress=None, **kw):
        return fn(*args)

    server._run_stall = fake_run_stall
    try:
        ws = _FakeWs()
        loop = asyncio.new_event_loop()
        try:
            req = {"id": "c1", "op": "compareImport", "document": document,
                   "featureId": feature_id, "patch": patch}
            loop.run_until_complete(server._dispatch(ws, loop, req, "c1", "compareImport"))
        finally:
            loop.close()
    finally:
        server._run_stall = real
    return ws.frames[-1]


def _rows(frame):
    assert frame["ok"], frame
    return {r["id"]: r for r in frame["result"]["rows"]}


def test_the_same_geometry_is_the_same_everywhere():
    imp = _box_geom(20.0)
    rows = _rows(_compare(_doc(imp["geom"]), "imp", {"geom": imp["geom"]}))
    assert list(rows) == ["imp", "ch", "sp"], list(rows)
    for fid, r in rows.items():
        assert r["verdict"] == "same", (fid, r)
        assert r["before"] == r["after"], (fid, r)
    assert rows["sp"]["after"]["bodies"] == 2 and rows["ch"]["after"]["owned"] > 0, rows
    assert rows["ch"]["after"]["error"] is None
    print(f"{PASS} the same geometry again: every later feature reads same, with its bodies, faces, volume and owned faces")


def test_a_slightly_different_import_keeps_working_but_changes():
    a, b = _box_geom(20.0), _box_geom(20.4)
    rows = _rows(_compare(_doc(a["geom"]), "imp", {"geom": b["geom"]}))
    assert rows["imp"]["verdict"] == "changed", rows["imp"]
    assert rows["ch"]["verdict"] == "changed" and rows["ch"]["after"]["error"] is None, rows["ch"]
    assert rows["sp"]["verdict"] == "changed" and rows["sp"]["after"]["bodies"] == 2, rows["sp"]
    assert rows["sp"]["after"]["volume"] > rows["sp"]["before"]["volume"]
    print(f"{PASS} a slightly larger import: the chamfer and the split still work, and read changed")


def test_an_import_that_loses_the_edge_breaks_the_chamfer():
    a, small = _box_geom(20.0), _box_geom(4.0)
    # A nearest-point edge reference re-binds SILENTLY to the small box's own
    # corner edge 11 mm away: no error, and only the numbers show it.
    rows = _rows(_compare(_doc(a["geom"]), "imp", {"geom": small["geom"]}))
    ch = rows["ch"]
    assert ch["verdict"] == "changed" and ch["after"]["error"] is None, ch
    assert ch["after"]["volume"] < 0.05 * ch["before"]["volume"], ch
    # a 5 mm round fits the 20 mm box's edge and not the 4 mm one's: that one fails
    doc = _doc(a["geom"])
    doc["features"][1] = {"id": "ch", "type": "fillet", "radius": 5.0, "edges": doc["features"][1]["edges"]}
    rows = _rows(_compare(doc, "imp", {"geom": small["geom"]}))
    ch = rows["ch"]
    assert ch["before"]["error"] is None and ch["after"]["error"], ch
    assert ch["verdict"] == "broken", ch
    assert isinstance(ch["after"]["error"]["message"], str)
    print(f"{PASS} a silent re-bind reads changed (volume 5% of before); a round that no longer fits reads broken, with its error")


def test_a_patch_field_set_to_null_is_removed():
    import import_update

    f = {"id": "imp", "type": "import", "geom": "a", "meshOnly": True}
    assert import_update.patched(f, {"geom": "b", "meshOnly": None}) == {"id": "imp", "type": "import", "geom": "b"}
    print(f"{PASS} a null in the patch removes the field (a recognised body is no longer meshOnly)")


def test_an_unknown_feature_is_refused_in_words():
    imp = _box_geom(20.0)
    frame = _compare(_doc(imp["geom"]), "nope", {"geom": imp["geom"]})
    assert not frame["ok"] and "import" in frame["error"]["message"], frame
    frame = _compare(_doc(imp["geom"]), "ch", {"geom": imp["geom"]})
    assert not frame["ok"], frame
    print(f"{PASS} a feature id that is not an import is refused, not compared")


if __name__ == "__main__":
    print("import update (compareImport)")
    try:
        test_a_patch_field_set_to_null_is_removed()
        test_the_same_geometry_is_the_same_everywhere()
        test_a_slightly_different_import_keeps_working_but_changes()
        test_an_import_that_loses_the_edge_breaks_the_chamfer()
        test_an_unknown_feature_is_refused_in_words()
    finally:
        shutil.rmtree(_ROOT, ignore_errors=True)
    print("all passed")
