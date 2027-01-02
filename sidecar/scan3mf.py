"""What a 3MF file PLACES, read with the standard library alone.

A 3MF does not say "here are the triangles". It says "here are objects, and
here is what to build from them": `<build><item objectid transform>` places an
object on the plate, and an object may itself be a list of
`<component objectid transform>` placing other objects, possibly from another
model part of the same package (the production extension's `p:path`, which is
how Bambu Studio, OrcaSlicer and PrusaSlicer write every project). One mesh can
be placed many times, and a mesh no build item reaches is not part of the file's
result at all.

Two callers need that structure before any geometry is read:

- the SERVER sizes the import's deadline from the triangles the import will
  build (`server._mesh_triangle_estimate`), and must never load build123d;
- the WORKER must know the component graph is small BEFORE it hands the file
  to lib3mf. Measured 2027-01-02: lib3mf's own `ReadFromFile` walks every path
  from a build item, about 10 ns each, so twelve objects of ten components each
  (a 2 kB file, 10^12 paths) never return. Nothing in the worker can interrupt
  that call.

So this module counts, and refuses (`Refused`) what cannot be built: a
component graph past MAX_NODES placements or MAX_DEPTH levels, objects that
contain each other, and a component whose `p:path` is not a part of this
package. It opens zip members by name and nothing else: a path is only ever a
key into the archive's own table, never a file name.

It does NOT decide where anything goes. The transforms are read from lib3mf's
own model (`builder._3mf_placements`), which walks the same graph with the same
two limits; this count and that walk are checked against each other by
test_3mf_placement.py.

Pure stdlib: zipfile and expat. No numpy, no OCP, no lib3mf.
"""

import os
import zipfile
import zlib
from urllib.parse import unquote
from xml.parsers import expat

CORE_NS = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
PROD_NS = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06"
_REL_3DMODEL = "http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"

# Every object a build item reaches, counted once per way of reaching it (the
# meshes placed plus the component objects on the way). A plate of 1,000 copies
# of a three-part object is 4,000. At this bound lib3mf's read of the graph
# costs under a millisecond and the worker's own walk a fraction of a second.
MAX_NODES = 50_000
# Component objects inside component objects. Slicers write one level, a CAD
# assembly a handful. lib3mf recurses natively per level, so this is also what
# keeps a long chain off its stack.
MAX_DEPTH = 32

# millimetres per unit, by the core specification's `unit` attribute
UNIT_MM = {"micron": 0.001, "millimeter": 1.0, "centimeter": 10.0,
           "inch": 25.4, "foot": 304.8, "meter": 1000.0}

_SEP = " "
_KINDS = {}
for _local in ("model", "object", "triangle", "component", "item", "build"):
    _KINDS[_local] = _local                      # a file with no namespace at all
    _KINDS[CORE_NS + _SEP + _local] = _local
_PATH_KEYS = (PROD_NS + _SEP + "path", "path")


class Refused(ValueError):
    """The file's structure is one this importer will not build. The message
    is for the person importing it."""


class Unreadable(Exception):
    """The structure could not be read at all (`reason`): not a zip, not
    well-formed XML, a DTD, or more model XML than the scan window. The caller
    decides what that means; `guard` below is the worker's answer."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class Scan:
    """What `scan` found.

    triangles   the triangles the file places (a mesh placed twice counts
                twice), or None when a build item or component names an object
                that is not there, so the count cannot be trusted
    instances   the meshes placed
    nodes       meshes plus component objects placed (what MAX_NODES bounds)
    raw         every `<triangle>` in the file, placed or not
    meshes      the mesh objects in the file
    placed      False when the build places nothing, so the reader falls back
                to every mesh object once (`triangles` is then `raw`)
    unit        the root model's `unit` attribute (default "millimeter")
    """

    __slots__ = ("triangles", "instances", "nodes", "raw", "meshes", "placed", "unit")

    def __init__(self):
        self.triangles = None
        self.instances = 0
        self.nodes = 0
        self.raw = 0
        self.meshes = 0
        self.placed = False
        self.unit = "millimeter"


def _object_id(value):
    s = (value or "").strip()
    try:
        return str(int(s))
    except ValueError:
        return s


def _part_key(name):
    """A package part name as the archive would hold it, lower-cased (part
    names compare case-insensitively), or None for anything that is not a
    plain absolute name inside the package."""
    if not isinstance(name, str):
        return None
    s = name.strip()
    if not s or "\\" in s or ":" in s or "?" in s or "#" in s:
        return None
    segs = s.lstrip("/").split("/")
    if any(seg in ("", ".", "..") for seg in segs):
        return None
    return "/".join(segs).lower()


def _root_part(zf, members):
    """The root model part's key: the package relationship of the 3D model
    type, else the conventional name, else the only model part there is."""
    try:
        info = zf.getinfo("_rels/.rels")
        if info.file_size <= 1 << 20:
            found = []

            def start(name, attrs):
                if name.rsplit(_SEP, 1)[-1] == "Relationship" and attrs.get("Type") == _REL_3DMODEL:
                    found.append(attrs.get("Target"))

            p = expat.ParserCreate(namespace_separator=_SEP)
            p.StartElementHandler = start
            p.StartDoctypeDeclHandler = _no_dtd
            p.Parse(zf.read(info), True)
            for target in found:
                key = _part_key(target)
                if key in members:
                    return key
    except (KeyError, expat.ExpatError, Unreadable, zipfile.BadZipFile, OSError):
        pass
    if "3d/3dmodel.model" in members:
        return "3d/3dmodel.model"
    models = [k for k in members if k.endswith(".model")]
    return models[0] if len(models) == 1 else None


def _no_dtd(*_a):
    # A 3MF never needs a DTD, and a DTD is how an XML file makes a parser do
    # unbounded work (entity expansion). Same refusal as builder._3mf_model_bytes.
    raise Unreadable("dtd")


def _parse_part(zf, info, key, objects, items, is_root, out):
    """One model part: its objects into `objects[(part key, id)]` as
    [triangles, [component refs]], the root's build items into `items`."""
    state = {"cur": None}

    def start(name, attrs):
        kind = _KINDS.get(name)
        if kind is None:
            return
        if kind == "triangle":
            cur = state["cur"]
            if cur is not None:
                cur[0] += 1
            out.raw += 1
        elif kind == "object":
            cur = [0, []]
            state["cur"] = cur
            # the first definition of an id wins, as in a resource table
            objects.setdefault((key, _object_id(attrs.get("id"))), cur)
        elif kind == "component" or kind == "item":
            path = None
            for pk in _PATH_KEYS:
                if pk in attrs:
                    path = attrs[pk]
                    break
            if path is None:
                part = key
            else:
                part = _part_key(path)
                if part is None or not part.endswith(".model"):
                    part = False          # not a part of this package
            ref = (part, _object_id(attrs.get("objectid")))
            if kind == "component":
                if state["cur"] is not None:
                    state["cur"][1].append(ref)
            elif is_root:
                items.append(ref)
        elif kind == "model" and is_root:
            unit = (attrs.get("unit") or "").strip().lower()
            if unit:
                out.unit = unit

    def end(name):
        if _KINDS.get(name) == "object":
            state["cur"] = None

    p = expat.ParserCreate(namespace_separator=_SEP)
    p.StartElementHandler = start
    p.EndElementHandler = end
    p.StartDoctypeDeclHandler = _no_dtd
    p.buffer_text = True
    try:
        with zf.open(info) as fh:
            p.ParseFile(fh)
    except expat.ExpatError as e:
        raise Unreadable("xml") from e


def _canonical(ref, members):
    """`ref` with its part as the archive names it, or with part False when it
    names nothing in this package. A part name in XML is a URI, so a space may
    arrive percent-encoded."""
    part, oid = ref
    if part is False or part in members:
        return ref
    alt = _part_key(unquote(part))
    return (alt, oid) if alt in members else (False, oid)


def _measure(root, objects, memo):
    """(nodes, instances, triangles, resolved) of the tree under `root`; every
    shared object is measured once (`memo`, shared across the build items, is
    what keeps a graph of 10^12 paths a few dozen additions). Iterative: the
    file chooses the depth, and a recursion the file controls is a crash the
    file controls."""
    on_path = set()
    stack = [(root, 0)]
    while stack:
        ref, i = stack.pop()
        if ref in memo:
            continue
        if ref[0] is False:
            raise Refused("This 3MF refers to a part that is not inside the file, "
                          "so I cannot read it.")
        obj = objects.get(ref)
        if obj is None:
            memo[ref] = (0, 0, 0, False)
            continue
        kids = obj[1]
        if i == 0:
            if len(on_path) >= MAX_DEPTH:
                raise Refused(f"This 3MF nests its parts more than {MAX_DEPTH} "
                              f"levels deep, which I do not import.")
            on_path.add(ref)
        while i < len(kids) and kids[i] in memo:
            i += 1
        if i < len(kids):
            if kids[i] in on_path:
                raise Refused("This 3MF has parts that contain each other, "
                              "so there is nothing finite to build from it.")
            stack.append((ref, i))
            stack.append((kids[i], 0))
            continue
        on_path.discard(ref)
        nodes, inst, tris, ok = 1, (1 if obj[0] else 0), obj[0], True
        for k in kids:
            n, a, t, o = memo[k]
            nodes += n
            inst += a
            tris += t
            ok = ok and o
        memo[ref] = (nodes, inst, tris, ok)
    return memo[root]


_LAST = [None, None]


def scan(path, max_bytes):
    """The `Scan` of the 3MF at `path`. Raises `Refused` for a structure the
    importer will not build and `Unreadable` when it cannot be read; reads at
    most `max_bytes` of decompressed model XML in total."""
    try:
        st = os.stat(path)
        sig = (os.path.abspath(os.fspath(path)), st.st_size, st.st_mtime_ns, max_bytes)
    except OSError as e:
        raise Unreadable("file") from e
    if _LAST[0] == sig:
        return _LAST[1]
    out = Scan()
    try:
        with zipfile.ZipFile(path) as zf:
            infos = {}
            for info in zf.infolist():
                key = _part_key(info.filename)
                if key is not None and key.endswith(".model"):
                    infos.setdefault(key, info)
            if not infos:
                raise Unreadable("empty")
            # The declared sizes come from the central directory, so this costs
            # no decompression, and the budget is the TOTAL: a hundred parts of
            # 63 MiB are a bomb even though none is one alone.
            if sum(i.file_size for i in infos.values()) > max_bytes:
                raise Unreadable("window")
            root = _root_part(zf, infos)
            objects, items = {}, []
            for key, info in infos.items():
                _parse_part(zf, info, key, objects, items, key == root, out)
    except (zipfile.BadZipFile, zlib.error, OSError, EOFError, RuntimeError, ValueError) as e:
        raise Unreadable("zip") from e
    out.meshes = sum(1 for o in objects.values() if o[0])
    members = set(infos)
    for obj in objects.values():
        obj[1][:] = [_canonical(r, members) for r in obj[1]]
    nodes = inst = tris = 0
    resolved = True
    memo = {}
    for ref in items:
        n, a, t, ok = _measure(_canonical(ref, members), objects, memo)
        nodes += n
        inst += a
        tris += t
        resolved = resolved and ok
        if nodes > MAX_NODES:
            raise Refused(
                f"This 3MF places its parts more than {MAX_NODES:,} times, which is "
                f"more than I can import. Export fewer copies from the program "
                f"that made it.")
    out.nodes = nodes
    if inst and tris:
        out.placed = True
        out.instances = inst
        out.triangles = tris if resolved else None
    else:
        # Nothing placed: the reader falls back to every mesh object, once.
        out.instances = out.meshes
        out.triangles = out.raw if resolved else None
    _LAST[0], _LAST[1] = sig, out
    return out


_COMPONENT_MARKS = tuple("component".encode(enc) for enc in ("utf-8", "utf-16-le", "utf-16-be"))


def guard(path, max_bytes):
    """The worker's check before lib3mf reads `path`: the `Scan`, or None when
    the structure cannot be read but is harmless to hand over as it is.

    Raises `Refused` when the component graph is too large, and also when it
    cannot be MEASURED and the file has components at all: an unmeasured graph
    is exactly what must not reach a call nothing can interrupt. A file with no
    components cannot nest, so the only thing left to bound is its build items,
    and the worker's own walk bounds those."""
    try:
        return scan(path, max_bytes)
    except Unreadable as e:
        if e.reason == "window":
            raise Refused("This 3MF holds more model data than I can check "
                          f"(limit {max_bytes // (1024 * 1024)} MiB).") from None
        try:
            with zipfile.ZipFile(path) as zf:
                budget = max_bytes
                for info in zf.infolist():
                    if not info.filename.lower().endswith(".model"):
                        continue
                    if info.file_size > budget:
                        raise Refused("This 3MF holds more model data than I can check "
                                      f"(limit {max_bytes // (1024 * 1024)} MiB).")
                    budget -= info.file_size
                    raw = zf.read(info)
                    if any(mark in raw for mark in _COMPONENT_MARKS):
                        raise Refused("I could not read how this 3MF puts its parts "
                                      "together, so I did not import it.")
        except Refused:
            raise
        except Exception:  # noqa: BLE001 - not a zip at all: lib3mf says so in its own words
            return None
        return None
