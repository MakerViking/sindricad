"""Where an import came from, a copy of it, and the import's cached result.

Strategy 2026-11-22 item 5: an import becomes a replaceable result. The
`import` feature used to store a path and a geometry blob, so nothing could
tell which bytes made the body, or which importer, and a better importer could
only ever reach a document by the user importing the file again and rebuilding
every later feature by hand. Three pieces live here:

PROVENANCE. `sourceHash` is the sha256 of the file's bytes (sha256, not the
blob store's blake2b-128, because it names a FILE a person may hold and check
with any tool), `importerVersion` is IMPORTER_VERSION below.

THE SOURCE STORE. A mesh import under EMBED_CAP_BYTES keeps a byte copy of its
source at `<SINDRI_SOURCE_DIR>/<sha256>.<fmt>`, beside the blob store and
written the same way (content-addressed, published by rename, so two writers
racing on one hash write identical bytes). Rust carries every source a document
names into the .sindri container (`source/<sha256>.<fmt>`) and extracts it here
again on open, VERIFYING the sha256, so "Update import from source" works on a
machine that never had the file. The extension is kept because the readers
pick a format by suffix (build123d's Mesher, the ASCII STL sniff). STEP and
BREP are not embedded: their B-rep is already exact, and a STEP assembly can be
hundreds of MiB.

THE RESULT CACHE. The import reply, keyed by (source hash, format, options,
IMPORTER_VERSION, code_sig()), in a cache directory nothing depends on. A hit
returns the reply without running the import; it is only a hit while the blob
it names is still in the blob store. `code_sig` hashes the import's own source
files, so an importer edit that forgot to bump IMPORTER_VERSION still misses
(the same conservative rule as builder._env_sig).

Pure stdlib plus `blobstore` (itself OCP-free): this runs in the SERVER
process, which must never load build123d.
"""

import hashlib
import json
import os
import shutil
import uuid

import blobstore

# Bump whenever an import of the same bytes would produce a DIFFERENT result
# (a new recognition stage, a changed gate bar, a new fallback rung). It is
# what a document's imports are compared against to OFFER "Update import from
# source": never re-run an import silently because this moved.
#
#   1  2026-11-23  first recorded version (M2 gate + round 2 recognition)
#   2  2026-11-23  no wall-clock recognition deadline: every stage runs, so the
#                  same file gives the same body on any machine load
#   3  2027-01-02  a 3MF's unit, build-item and component placements are
#                  honoured (one body per placement, in millimetres); before,
#                  every mesh landed once at its own origin in file units.
#                  3MF only; for the other formats it changed one thing, an
#                  STL whose extension is not lower case no longer lands as a
#                  reference scan
#
# A bump must also say WHICH formats it changed, in IMPORTER_CHANGED_AT beside
# the app's copy of this number (src/io/importerVersion.ts): the offer is made
# per format, so that a 3MF fix does not send every document with an STL in it
# a notice that ends in "nothing changed".
IMPORTER_VERSION = 3

MESH_FORMATS = ("stl", "3mf", "obj", "glb")

# The largest source a document carries. Measured 2026-11-23 on the 112-file
# mesh corpus: median 0.23 MB, p90 3.2 MB, max 24.7 MB (an ASCII STL that
# deflates to 4.9 MB; the median deflate ratio is 0.26). Thomas's case is 1.24 MB
# and deflates to 0.30 MB. An ASCII STL at the 150k-triangle B-rep cap is about
# 37 MB, so 48 MiB embeds every mesh that can still become an editable body.
# Past it the import records the hash and the path only, and says so.
EMBED_CAP_BYTES = 48 << 20

# Import options that change the result. Only the normal path is cached; the
# crash retries (`canonicalize=False`, `recognise=False`) never are.
DEFAULT_OPTIONS = {"canonicalize": True, "recognise": True}

_CODE_FILES = ("builder.py", "import_gate.py", "import_budget.py", "meshblob.py",
               "step_assembly.py", "tessellate.py", "untrusted.py", "geom_select.py",
               "import_source.py", "scan3mf.py")
_CHUNK = 1 << 20
_CODE_SIG = None


def _is_sha256(s):
    return isinstance(s, str) and len(s) == 64 and all(c in "0123456789abcdef" for c in s)


def _fmt(fmt):
    f = (fmt or "").lower()
    return "step" if f == "stp" else f


def sha256_file(path):
    """(hex digest, size in bytes) of the file at `path`, streamed."""
    h = hashlib.sha256()
    n = 0
    with open(path, "rb") as fh:
        while True:
            b = fh.read(_CHUNK)
            if not b:
                break
            h.update(b)
            n += len(b)
    return h.hexdigest(), n


def source_root():
    """`SINDRI_SOURCE_DIR`, else `sources/` beside the blob store. Rust's
    `container.rs::source_dir` is `<app data>/sources` and its blob dir is
    `<app data>/blobs`, so the two agree without a second variable."""
    env = os.environ.get("SINDRI_SOURCE_DIR")
    if env:
        return env
    return os.path.join(os.path.dirname(os.path.abspath(blobstore.default_root())), "sources")


def _source_path(sha, fmt):
    f = _fmt(fmt)
    if not _is_sha256(sha) or f not in MESH_FORMATS:
        return None
    return os.path.join(source_root(), f"{sha}.{f}")


def find_source(sha, fmt):
    """The stored copy of source `sha`, or None. Re-hashed on every call: the
    copy came out of a document someone else may have made, and a copy that no
    longer matches its name must never be imported."""
    p = _source_path(sha, fmt)
    if p is None or not os.path.isfile(p):
        return None
    try:
        got, _n = sha256_file(p)
    except OSError:
        return None
    return p if got == sha else None


def put_source(path, sha, fmt, size):
    """Keep a copy of the source. Returns "embedded", "tooLarge" or "notMesh"."""
    if _fmt(fmt) not in MESH_FORMATS:
        return "notMesh"
    if size > EMBED_CAP_BYTES:
        return "tooLarge"
    dest = _source_path(sha, fmt)
    if dest is None:
        return "notMesh"
    if find_source(sha, fmt) is not None:
        return "embedded"  # same hash, same bytes: nothing to write
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    tmp = f"{dest}.tmp-{uuid.uuid4().hex}"
    try:
        shutil.copyfile(path, tmp)
        got, _n = sha256_file(tmp)
        if got != sha:  # the file changed under us between hash and copy
            os.unlink(tmp)
            return "changed"
        os.replace(tmp, dest)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return "failed"
    return "embedded"


def provenance(path, fmt):
    """The provenance fields for an import of `path`, storing the source copy
    on the way. Raises OSError when the file cannot be read (the import itself
    then reports the file)."""
    sha, size = sha256_file(path)
    out = {"sourceHash": sha, "importerVersion": IMPORTER_VERSION}
    state = put_source(path, sha, fmt, size)
    if state == "embedded":
        out["sourceEmbedded"] = True
    elif state == "tooLarge":
        out["sourceNotEmbedded"] = {"bytes": size, "limit": EMBED_CAP_BYTES}
    return out


# --- the result cache ---------------------------------------------------------

def cache_root():
    env = os.environ.get("SINDRI_IMPORT_CACHE_DIR")
    if env:
        return env
    base = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "sindricad", "import-cache")


def code_sig():
    """Hash of the importer's own source files: any edit to them is a miss."""
    global _CODE_SIG
    if _CODE_SIG is None:
        h = hashlib.blake2b(digest_size=16)
        here = os.path.dirname(os.path.abspath(__file__))
        for name in _CODE_FILES:
            try:
                with open(os.path.join(here, name), "rb") as fh:
                    h.update(name.encode() + b"\0" + fh.read())
            except OSError:
                h.update(name.encode() + b"\0?")
        try:
            from importlib import metadata

            for dist in ("cadquery-ocp", "cadquery-ocp-novtk", "build123d", "lib3mf"):
                try:
                    h.update(f"{dist}={metadata.version(dist)}".encode())
                except Exception:
                    pass
        except Exception:
            pass
        _CODE_SIG = h.hexdigest()
    return _CODE_SIG


def cache_key(sha, fmt, options=None):
    opts = dict(DEFAULT_OPTIONS)
    opts.update(options or {})
    raw = json.dumps({"sha": sha, "fmt": _fmt(fmt), "opts": opts,
                      "importer": IMPORTER_VERSION, "code": code_sig()}, sort_keys=True)
    return hashlib.sha256(raw.encode()).hexdigest()


def _gave_up(res):
    """True for a reply that records a FAILURE to build rather than a verdict
    on the file: the reference scan `builder._read_import` falls back to when
    the solid build raised ("failedToBuildSolid") or took the worker down
    ("workerCrashed"). Neither says anything lasting about the bytes. The first
    is the blanket handler's answer to ANY exception, a bug in the reader
    included: PART.STL, whose upper-case extension the reader refused, was
    cached this way and then came back for the same bytes under any name."""
    ref = res.get("reference")
    return isinstance(ref, dict) and ref.get("why") in ("failedToBuildSolid", "workerCrashed")


def cache_get(key):
    """The cached import reply for `key`, or None. Only a hit while the blob
    it names is still in the blob store, and never a reply that gave up."""
    p = os.path.join(cache_root(), key + ".json")
    try:
        with open(p, encoding="utf-8") as fh:
            res = json.load(fh)
    except (OSError, ValueError):
        return None
    if not isinstance(res, dict) or not isinstance(res.get("geom"), str) or "error" in res:
        return None
    if _gave_up(res):
        return None
    if not blobstore.default_store().has(res["geom"]):
        return None
    return res


def cache_put(key, res):
    """Remember a successful import reply. Best effort: a cache that cannot be
    written costs the next import its time, never this one its result. A reply
    that gave up (`_gave_up`) is not remembered: the next import tries again."""
    if not isinstance(res, dict) or "error" in res or res.get("cancelled") or not res.get("geom"):
        return
    if _gave_up(res):
        return
    root = cache_root()
    try:
        os.makedirs(root, exist_ok=True)
        dest = os.path.join(root, key + ".json")
        tmp = f"{dest}.tmp-{uuid.uuid4().hex}"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({k: v for k, v in res.items() if k != "cached"}, fh)
        os.replace(tmp, dest)
    except OSError:
        pass


def resolve_reimport(sha, path, fmt):
    """Which file "Update import from source" reads: ("embedded", stored copy),
    ("path", path) or (None, None). `sha` may be None (an import made before
    provenance existed). A path is used only when it is a readable file."""
    if sha is not None:
        stored = find_source(sha, fmt)
        if stored is not None:
            return "embedded", stored
    if isinstance(path, str) and path and os.path.isfile(path):
        return "path", path
    return None, None
