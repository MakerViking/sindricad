"""An import is a replaceable result (strategy 2026-11-22 item 5).

Three things the `import` feature did not have before, each entered where the
app enters, through the real `import` / `reimport` ops (`server._dispatch`),
with `_run_stall` replaced by a stand-in that runs the job in this process
(the shape test_import_progress uses):

- PROVENANCE: every import reply says which bytes it came from (`sourceHash`,
  the sha256 of the file), which importer made it (`importerVersion`), and,
  for a mesh under the embed cap, that a copy of the source is in the local
  source store (`sourceEmbedded`), keyed by that hash, from where the Rust
  container carries it into the .sindri. Over the cap it says so in numbers.
- A RESULT CACHE keyed by (source hash, importer version, code, options): the
  same file again comes back without running the import at all. Opt-in per
  request (`cache: true`), so every older caller and every test that counts
  import attempts sees exactly what it saw before.
- REIMPORT ("Update import from source"): the import again from the embedded
  source, or from the path when nothing is embedded, and a structured
  `missing` answer (never a sentence) when neither is there.

Run: `.venv/bin/python test_import_source.py` from sidecar/.
"""
import asyncio
import hashlib
import json
import os
import shutil
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault("SINDRI_SIDECAR_PORT", "8799")
os.environ.setdefault("SINDRI_DISK_CACHE", "0")
# Every store this file touches is its own, so nothing here reads or writes
# the user's real blob, source or cache directories.
_ROOT = tempfile.mkdtemp(prefix="sindri-import-source-")
os.environ["SINDRI_BLOB_DIR"] = os.path.join(_ROOT, "blobs")
os.environ["SINDRI_SOURCE_DIR"] = os.path.join(_ROOT, "sources")
os.environ["SINDRI_IMPORT_CACHE_DIR"] = os.path.join(_ROOT, "import-cache")

PASS = "PASS"


class _FakeWs:
    def __init__(self):
        self.frames = []

    async def send(self, raw):
        self.frames.append(json.loads(raw))


def _dispatch(req, crashes=0):
    """Run one request through the real `_dispatch`. Returns (job names the
    import ran, every frame sent)."""
    import server

    calls = []
    real = server._run_stall

    async def fake_run_stall(loop, fn, *args, stall=None, on_progress=None, **kw):
        calls.append(fn.__name__)
        if len(calls) <= crashes:
            return {"error": {"message": "the geometry kernel crashed on this operation",
                              "feature_index": 2}}
        return fn(*args)

    real_run = server._run

    async def fake_run(loop, fn, *args, timeout=None):
        calls.append(fn.__name__)
        return fn(*args)

    server._run_stall = fake_run_stall
    server._run = fake_run
    try:
        ws = _FakeWs()
        loop = asyncio.new_event_loop()
        try:
            loop.run_until_complete(server._dispatch(ws, loop, req, req["id"], req["op"]))
        finally:
            loop.close()
    finally:
        server._run_stall = real
        server._run = real_run
    return calls, ws.frames


def _box_stl(size=10.0, name="box.stl"):
    from build123d import Box
    from mesh_writers import write_stl
    from tessellate import tessellate

    path = os.path.join(tempfile.mkdtemp(dir=_ROOT), name)
    positions, indices, _ids = tessellate(Box(size, size, size), tolerance=0.1)
    write_stl(positions, indices, path)
    return path


def _sha(path):
    with open(path, "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def _import(path, fmt="stl", **extra):
    return _dispatch({"id": "r1", "op": "import", "path": path, "format": fmt, **extra})


def test_a_mesh_import_records_its_source_and_embeds_it():
    import import_source

    path = _box_stl()
    calls, frames = _import(path)
    r = frames[-1]
    assert r["ok"], r
    res = r["result"]
    assert res["sourceHash"] == _sha(path), res.get("sourceHash")
    assert res["importerVersion"] == import_source.IMPORTER_VERSION
    assert isinstance(import_source.IMPORTER_VERSION, int) and import_source.IMPORTER_VERSION >= 1
    assert res.get("sourceEmbedded") is True, res
    stored = import_source.find_source(res["sourceHash"], "stl")
    assert stored and os.path.dirname(stored) == os.environ["SINDRI_SOURCE_DIR"], stored
    with open(stored, "rb") as a, open(path, "rb") as b:
        assert a.read() == b.read()
    print(f"{PASS} a mesh import says which bytes made it, which importer, and keeps a copy keyed by the hash")


def test_the_same_source_is_stored_once():
    import import_source

    path = _box_stl(12.0)
    _import(path)
    stored = import_source.find_source(_sha(path), "stl")
    before = os.stat(stored)
    copy = os.path.join(tempfile.mkdtemp(dir=_ROOT), "renamed.stl")
    shutil.copyfile(path, copy)
    _import(copy)
    after = os.stat(stored)
    assert (before.st_ino, before.st_mtime_ns) == (after.st_ino, after.st_mtime_ns), "rewritten"
    files = [n for n in os.listdir(os.environ["SINDRI_SOURCE_DIR"]) if n.startswith(_sha(path))]
    assert files == [os.path.basename(stored)], files
    print(f"{PASS} the same bytes imported twice, under two names, are stored once")


def test_a_source_over_the_cap_is_not_embedded_and_says_so():
    import import_source

    path = _box_stl(14.0)
    real = import_source.EMBED_CAP_BYTES
    import_source.EMBED_CAP_BYTES = 100
    try:
        _calls, frames = _import(path)
    finally:
        import_source.EMBED_CAP_BYTES = real
    res = frames[-1]["result"]
    assert "sourceEmbedded" not in res, res
    assert res["sourceHash"] == _sha(path)
    assert res["sourceNotEmbedded"] == {"bytes": os.path.getsize(path), "limit": 100}, res.get("sourceNotEmbedded")
    assert import_source.find_source(res["sourceHash"], "stl") is None
    print(f"{PASS} a source past the embed cap is recorded by hash only, and the reply says how big and what the cap is")


def test_a_step_import_is_recorded_but_not_embedded():
    from build123d import Box, export_step

    path = os.path.join(tempfile.mkdtemp(dir=_ROOT), "part.step")
    export_step(Box(5, 6, 7), path)
    _calls, frames = _import(path, "step")
    res = frames[-1]["result"]
    assert frames[-1]["ok"], frames[-1]
    assert res["sourceHash"] == _sha(path) and res["importerVersion"] >= 1
    assert "sourceEmbedded" not in res and "sourceNotEmbedded" not in res, res
    print(f"{PASS} a STEP import carries its hash and importer version; its B-rep is already exact, so nothing is embedded")


def test_the_same_file_again_comes_from_the_cache():
    path = _box_stl(16.0)
    calls1, f1 = _import(path, cache=True)
    t0 = time.monotonic()
    calls2, f2 = _import(path, cache=True)
    dt = time.monotonic() - t0
    assert calls1 == ["_import_job"], calls1
    assert calls2 == [], calls2
    assert dt < 1.0, dt
    r1, r2 = f1[-1]["result"], f2[-1]["result"]
    assert r2.get("cached") is True and "cached" not in r1
    for k in ("geom", "faces", "solid", "sourceHash", "importerVersion", "keepCavities"):
        assert r1.get(k) == r2.get(k), (k, r1.get(k), r2.get(k))
    # without the opt-in the import runs, exactly as every older caller expects
    calls3, _f3 = _import(path)
    assert calls3 == ["_import_job"], calls3
    print(f"{PASS} the same file again returns in {dt * 1000:.0f} ms without running the import, the same body")


def test_the_cache_misses_on_a_new_importer_or_a_lost_blob():
    import blobstore
    import import_source

    path = _box_stl(18.0)
    _import(path, cache=True)
    real = import_source.IMPORTER_VERSION
    import_source.IMPORTER_VERSION = real + 1
    try:
        calls, frames = _import(path, cache=True)
    finally:
        import_source.IMPORTER_VERSION = real
    assert calls == ["_import_job"], calls
    assert frames[-1]["result"]["importerVersion"] == real + 1
    # the blob a cached reply names is gone: the cache must not hand out a
    # reference to nothing
    calls, frames = _import(path, cache=True)
    assert calls == [], calls
    os.unlink(blobstore.default_store().path_for(frames[-1]["result"]["geom"]))
    calls, frames = _import(path, cache=True)
    assert calls == ["_import_job"], calls
    assert blobstore.default_store().has(frames[-1]["result"]["geom"])
    print(f"{PASS} a new importer version or a missing blob is a cache miss, and the import runs")


def test_the_app_and_the_sidecar_agree_on_the_importer_version():
    """The app decides which imports to OFFER an update for by comparing a
    feature's importerVersion with its own copy (src/io/importerVersion.ts).
    A bump on one side only would offer updates that change nothing, or none."""
    import re

    import import_source

    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, "..", "src", "io", "importerVersion.ts"), encoding="utf-8") as fh:
        m = re.search(r"export const IMPORTER_VERSION = (\d+);", fh.read())
    assert m and int(m.group(1)) == import_source.IMPORTER_VERSION, (m and m.group(1), import_source.IMPORTER_VERSION)
    print(f"{PASS} the app and the sidecar agree: importer version {import_source.IMPORTER_VERSION}")


def test_the_cache_key_separates_format_and_options():
    import import_source

    k = import_source.cache_key("a" * 64, "stl", {"recognise": True})
    assert k != import_source.cache_key("b" * 64, "stl", {"recognise": True})
    assert k != import_source.cache_key("a" * 64, "3mf", {"recognise": True})
    assert k != import_source.cache_key("a" * 64, "stl", {"recognise": False})
    assert k == import_source.cache_key("a" * 64, "stl", {"recognise": True})
    print(f"{PASS} the cache key moves with the source, the format and the options")


def test_a_crash_retry_result_is_not_cached():
    path = _box_stl(20.0)
    calls, frames = _dispatch({"id": "r1", "op": "import", "path": path, "format": "stl", "cache": True},
                              crashes=1)
    assert calls == ["_import_job", "_import_safe_job"], calls
    assert frames[-1]["result"].get("noUnify") is True
    calls, frames = _import(path, cache=True)
    assert calls == ["_import_job"], calls
    assert not frames[-1]["result"].get("noUnify")
    print(f"{PASS} the crash retry's degraded result is never cached: the next import tries the full path again")


def test_a_preview_frame_comes_first_when_asked_for():
    import base64

    import numpy as np

    path = _box_stl(28.0)
    calls, frames = _import(path, preview=True, cache=True)
    assert calls == ["_import_preview_job", "_import_job"], calls
    assert [f.get("status") for f in frames] == ["preview", None], frames
    pv, final = frames[0], frames[-1]
    assert pv["id"] == final["id"] == "r1"
    v = np.frombuffer(base64.b64decode(pv["positions"]), "<f4").reshape(-1, 3)
    t = np.frombuffer(base64.b64decode(pv["indices"]), "<u4").reshape(-1, 3)
    assert len(t) == pv["triangles"] == 12 and len(v) == pv["vertices"] == 8, (len(t), len(v))
    assert int(t.max()) < len(v) and abs(float(v.max()) - 14.0) < 1e-4, (t.max(), v.max())
    assert final["ok"] and final["result"]["solid"]
    # a cache hit needs no preview, and nothing asks for one by default
    calls, frames = _import(path, preview=True, cache=True)
    assert calls == [] and [f.get("status") for f in frames] == [None], (calls, frames)
    calls, frames = _import(_box_stl(29.0))
    assert calls == ["_import_job"] and len(frames) == 1, calls
    print(f"{PASS} with preview: true the bare triangles arrive first as a mesh blob, then the import; never on a cache hit")


def test_no_preview_for_a_step():
    from build123d import Box, export_step

    path = os.path.join(tempfile.mkdtemp(dir=_ROOT), "p.step")
    export_step(Box(3, 4, 5), path)
    calls, frames = _import(path, "step", preview=True)
    assert calls == ["_import_job"] and len(frames) == 1, (calls, frames)
    print(f"{PASS} a STEP is already exact B-rep: no preview frame")


def _reimport(**req):
    return _dispatch({"id": "r2", "op": "reimport", **req})


def test_reimport_reads_the_embedded_source_when_the_file_is_gone():
    path = _box_stl(22.0, name="gone.stl")
    _c, f = _import(path)
    sha = f[-1]["result"]["sourceHash"]
    os.unlink(path)
    calls, frames = _reimport(path=path, format="stl", sourceHash=sha, name="gone")
    r = frames[-1]
    assert r["ok"], r
    res = r["result"]
    assert calls == ["_import_job"], calls
    assert res["from"] == "embedded" and res["sourceHash"] == sha, res
    assert res["name"] == "gone", res["name"]
    assert res["solid"] and res["faces"] == f[-1]["result"]["faces"]
    print(f"{PASS} Update reads the copy inside the document when the original file is gone")


def test_reimport_falls_back_to_the_path():
    path = _box_stl(24.0, name="old.stl")
    calls, frames = _reimport(path=path, format="stl")
    res = frames[-1]["result"]
    assert calls == ["_import_job"], calls
    assert res["from"] == "path" and res["sourceHash"] == _sha(path) and "sourceChanged" not in res, res
    assert res.get("sourceEmbedded") is True
    # recorded with one hash, the file at the path now holds other bytes
    calls, frames = _reimport(path=path, format="stl", sourceHash="0" * 64)
    res = frames[-1]["result"]
    assert res["from"] == "path" and res.get("sourceChanged") is True, res
    print(f"{PASS} with nothing embedded Update uses the path, and says when the file there has changed")


def test_reimport_with_no_source_anywhere_says_missing():
    calls, frames = _reimport(path=os.path.join(_ROOT, "nowhere.stl"), format="stl", sourceHash="1" * 64)
    r = frames[-1]
    assert r["ok"] and r["result"] == {"missing": True}, r
    assert calls == [], calls
    print(f"{PASS} no copy in the document and no file at the path: a structured `missing`, no import attempted")


def test_a_tampered_embedded_source_is_not_used():
    import import_source

    path = _box_stl(26.0, name="tamper.stl")
    _c, f = _import(path)
    sha = f[-1]["result"]["sourceHash"]
    stored = import_source.find_source(sha, "stl")
    with open(stored, "ab") as fh:
        fh.write(b"x")
    assert import_source.find_source(sha, "stl") is None
    os.unlink(path)
    _calls, frames = _reimport(path=path, format="stl", sourceHash=sha)
    assert frames[-1]["result"] == {"missing": True}, frames[-1]
    print(f"{PASS} an embedded copy whose bytes no longer match its hash is never imported")


def test_reimport_refuses_a_malformed_request():
    _calls, frames = _reimport(format="stl", sourceHash=5)
    assert not frames[-1]["ok"], frames[-1]
    _calls, frames = _reimport(path="x.stl", format="stl", sourceHash="../../etc/passwd")
    assert frames[-1]["ok"] and frames[-1]["result"] == {"missing": True}, frames[-1]
    print(f"{PASS} a reimport with a bad hash is refused or answered `missing`, never read as a path")


if __name__ == "__main__":
    print("import source (provenance, cache, reimport)")
    try:
        test_a_mesh_import_records_its_source_and_embeds_it()
        test_the_same_source_is_stored_once()
        test_a_source_over_the_cap_is_not_embedded_and_says_so()
        test_a_step_import_is_recorded_but_not_embedded()
        test_the_same_file_again_comes_from_the_cache()
        test_the_cache_misses_on_a_new_importer_or_a_lost_blob()
        test_the_cache_key_separates_format_and_options()
        test_the_app_and_the_sidecar_agree_on_the_importer_version()
        test_a_crash_retry_result_is_not_cached()
        test_a_preview_frame_comes_first_when_asked_for()
        test_no_preview_for_a_step()
        test_reimport_reads_the_embedded_source_when_the_file_is_gone()
        test_reimport_falls_back_to_the_path()
        test_reimport_with_no_source_anywhere_says_missing()
        test_a_tampered_embedded_source_is_not_used()
        test_reimport_refuses_a_malformed_request()
    finally:
        shutil.rmtree(_ROOT, ignore_errors=True)
    print("all passed")
