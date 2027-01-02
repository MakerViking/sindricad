"""A 3MF imports as the file PLACES it, and a mesh file imports whatever the
case of its extension. Run:
    cd sidecar && .venv/bin/python test_3mf_placement.py

Three field-confirmed bugs (round 2027-01), one file because they are one
reader (`builder._mesh_read` and `meshblob._read_3mf`):

- the model's `unit` was read and never applied (an inch file at 1/25.4 size);
- `<build><item transform>` and `<component transform>` were never read (a
  slicer plate collapsed onto the origin, a scaled part unscaled, a part
  placed twice built once);
- PART.STL and PART.3MF came in as a read-only "reference scan", because the
  reader compared the extension case-sensitively, and that failure was cached
  under the file's content hash, with the first file's name.

Every test enters where the app does (`server._import_job`, the real
`_dispatch`, a rebuild of the document) and observes the EFFECT: volumes,
bounding boxes, body counts, the reply. The 3MF files are written here, to the
core specification, so the suite needs no fixture.
"""

import asyncio
import json
import os
import shutil
import struct
import sys
import tempfile
import time
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("SINDRI_SIDECAR_PORT", "8798")
os.environ.setdefault("SINDRI_DISK_CACHE", "0")
# Every store this file touches is its own, so nothing here reads or writes
# the user's real blob, source or cache directories.
_ROOT = tempfile.mkdtemp(prefix="sindri-3mf-placement-")
os.environ["SINDRI_BLOB_DIR"] = os.path.join(_ROOT, "blobs")
os.environ["SINDRI_SOURCE_DIR"] = os.path.join(_ROOT, "sources")
os.environ["SINDRI_IMPORT_CACHE_DIR"] = os.path.join(_ROOT, "import-cache")

FAILED = []


def check(label, cond, detail=""):
    print(("  ok   " if cond else "  FAIL ") + label + (f"  [{detail}]" if not cond and detail != "" else ""))
    if not cond:
        FAILED.append(label)


# --- synthetic files ----------------------------------------------------------

_CT = ('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
       '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
       '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>')
_REL_TYPE = "http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"
_RELS = ('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
         f'<Relationship Target="/3D/3dmodel.model" Id="rel0" Type="{_REL_TYPE}"/></Relationships>')
_NS = ('xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" '
       'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" '
       'xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02"')
_CUBE_V = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0), (0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1)]
_CUBE_T = [(0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7), (0, 1, 5), (0, 5, 4),
           (1, 2, 6), (1, 6, 5), (2, 3, 7), (2, 7, 6), (3, 0, 4), (3, 4, 7)]


def _box_mesh(size, at=(0.0, 0.0, 0.0)):
    """A box of `size` (one number or three) with its low corner at `at`."""
    sx, sy, sz = (size, size, size) if isinstance(size, (int, float)) else size
    v = "".join(f'<vertex x="{at[0] + a * sx}" y="{at[1] + b * sy}" z="{at[2] + c * sz}"/>' for a, b, c in _CUBE_V)
    t = "".join(f'<triangle v1="{a}" v2="{b}" v3="{c}"/>' for a, b, c in _CUBE_T)
    return f"<mesh><vertices>{v}</vertices><triangles>{t}</triangles></mesh>"


def _obj(oid, size, at=(0.0, 0.0, 0.0), attrs=""):
    return f'<object id="{oid}" type="model"{attrs}>{_box_mesh(size, at)}</object>'


def _comps(oid, *components):
    return f'<object id="{oid}" type="model"><components>{"".join(components)}</components></object>'


def _model(resources, build, unit="millimeter"):
    return (f'<?xml version="1.0" encoding="UTF-8"?><model unit="{unit}" xml:lang="en-US" {_NS}>'
            f'<resources>{resources}</resources><build>{build}</build></model>')


def _write(name, resources, build, unit="millimeter", parts=None):
    """A 3MF at a fresh path. `parts` are extra model parts {"/3D/x.model": xml}."""
    path = os.path.join(tempfile.mkdtemp(dir=_ROOT), name)
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", _CT)
        z.writestr("_rels/.rels", _RELS)
        z.writestr("3D/3dmodel.model", _model(resources, build, unit))
        if parts:
            z.writestr("3D/_rels/3dmodel.model.rels", (
                '<?xml version="1.0" encoding="UTF-8"?><Relationships '
                'xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                + "".join(f'<Relationship Target="{n}" Id="r{k}" Type="{_REL_TYPE}"/>' for k, n in enumerate(parts))
                + "</Relationships>"))
            for n, xml in parts.items():
                z.writestr(n.lstrip("/"), xml)
    return path


def _cube_stl(path, s=20.0):
    v = [(a * s, b * s, c * s) for a, b, c in _CUBE_V]
    with open(path, "wb") as f:
        f.write(b"\0" * 80 + struct.pack("<I", len(_CUBE_T)))
        for a, b, c in _CUBE_T:
            f.write(struct.pack("<12fH", 0, 0, 0, *v[a], *v[b], *v[c], 0))
    return path


def _item(oid, transform=None):
    return f'<item objectid="{oid}"' + (f' transform="{transform}"' if transform else "") + "/>"


def _move(x, y, z):
    return f"1 0 0 0 1 0 0 0 1 {x} {y} {z}"


# --- entering where the app does ------------------------------------------------

def _bodies(path, fmt="3mf"):
    """(reply, [(volume, bbox min, bbox max)]) of the file imported and built
    in a document, the way the app does it."""
    import server

    r = server._import_job(path, fmt)
    if "error" in r:
        return r, None
    feat = {"id": "i1", "type": "import", "format": fmt}
    feat.update({k: v for k, v in r.items() if k != "importCheck"})
    m = server._mass_properties_job({"parameters": {}, "features": [feat]}, None, None)
    out = [(b["volume"], list(b["bbox"]["min"]), list(b["bbox"]["max"])) for b in m.get("bodies", [])]
    return r, out


def _near(a, b, tol=1e-3):
    return all(abs(x - y) <= tol for x, y in zip(a, b)) and len(a) == len(b)


def _is(body, volume, lo, hi, tol=1e-3):
    return abs(body[0] - volume) <= max(tol, 1e-6 * abs(volume)) and _near(body[1], lo, tol) and _near(body[2], hi, tol)


class _FakeWs:
    def __init__(self):
        self.frames = []

    async def send(self, raw):
        self.frames.append(json.loads(raw))


def _dispatch(path, fmt, **extra):
    """One `import` request through the real `_dispatch`, jobs run in process.
    Returns (job names run, final reply)."""
    import server

    calls = []
    real, real_run = server._run_stall, server._run

    async def fake_run_stall(loop, fn, *args, stall=None, on_progress=None, **kw):
        calls.append(fn.__name__)
        return fn(*args)

    async def fake_run(loop, fn, *args, timeout=None):
        calls.append(fn.__name__)
        return fn(*args)

    server._run_stall, server._run = fake_run_stall, fake_run
    try:
        ws = _FakeWs()
        loop = asyncio.new_event_loop()
        try:
            loop.run_until_complete(server._dispatch(
                ws, loop, {"id": "r1", "op": "import", "path": path, "format": fmt, **extra}, "r1", "import"))
        finally:
            loop.close()
    finally:
        server._run_stall, server._run = real, real_run
    return calls, ws.frames[-1]


# --- units ----------------------------------------------------------------------

def test_the_unit_of_the_file_is_applied():
    for unit, side, mm in (("inch", 1, 25.4), ("centimeter", 2, 20.0), ("meter", 0.05, 50.0),
                           ("foot", 0.1, 30.48), ("micron", 10000, 10.0), ("millimeter", 10, 10.0)):
        r, b = _bodies(_write(f"{unit}.3mf", _obj(1, side), _item(1), unit=unit))
        ok = b is not None and len(b) == 1 and _is(b[0], mm ** 3, [0, 0, 0], [mm, mm, mm], tol=2e-3)
        check(f"a {side} {unit} cube is {mm:g} mm across", ok, b if b is not None else r)
        check(f"  and it is an editable solid ({unit})", r.get("solid") is True and not r.get("meshOnly"), r.get("reference"))


# --- placement ------------------------------------------------------------------

def test_build_items_place_scale_and_repeat():
    # the way a slicer stores a plate: each object round its own origin, the
    # placement in the build item
    r, b = _bodies(_write("plate.3mf", _obj(1, 20, at=(-10, -10, -10)) + _obj(2, 10, at=(-5, -5, -5)),
                          _item(1, _move(100, 100, 10)) + _item(2, _move(150, 100, 5))))
    ok = (b is not None and len(b) == 2 and _is(b[0], 8000, [90, 90, 0], [110, 110, 20])
          and _is(b[1], 1000, [145, 95, 0], [155, 105, 10]))
    check("two parts land where their build items place them, 50 mm apart", ok, b if b is not None else r)
    check("  the import gate checked the placed result and passed it",
          (r.get("importCheck") or {}).get("rung") in ("R2", "R3") and not r.get("reference"), r.get("importCheck"))

    r, b = _bodies(_write("scaled.3mf", _obj(1, 20), _item(1, "0.5 0 0 0 0.5 0 0 0 0.5 0 0 0")))
    check("a build item that scales to 50% gives a 10 mm cube",
          b is not None and len(b) == 1 and _is(b[0], 1000, [0, 0, 0], [10, 10, 10]), b if b is not None else r)

    r, b = _bodies(_write("twice.3mf", _obj(1, 10), _item(1) + _item(1, _move(30, 0, 0))))
    ok = (b is not None and len(b) == 2 and _is(b[0], 1000, [0, 0, 0], [10, 10, 10])
          and _is(b[1], 1000, [30, 0, 0], [40, 10, 10]))
    check("an object placed twice gives two bodies", ok, b if b is not None else r)

    # rotation a quarter turn about Z with a non-uniform scale and a move:
    # x' = -y + 5, y' = 2x + 6, z' = 3z + 7
    r, b = _bodies(_write("turned.3mf", _obj(1, (10, 20, 30)), _item(1, "0 2 0 -1 0 0 0 0 3 5 6 7")))
    check("a rotating, stretching build item is applied as written (row vectors)",
          b is not None and len(b) == 1 and _is(b[0], 36000, [-15, 6, 7], [5, 26, 97]), b if b is not None else r)


def test_components_compose_with_their_build_item():
    res = (_obj(1, 20) + _obj(2, 10)
           + _comps(3, '<component objectid="1"/>', f'<component objectid="2" transform="{_move(5, 5, 20)}"/>'))
    r, b = _bodies(_write("parts.3mf", res, _item(3, _move(100, 0, 0))))
    ok = (b is not None and len(b) == 2 and _is(b[0], 8000, [100, 0, 0], [120, 20, 20])
          and _is(b[1], 1000, [105, 5, 20], [115, 15, 30]))
    check("a component's transform applies, then its build item's", ok, b if b is not None else r)

    # two levels, and the inner transform scales: the order of composition shows
    res = (_obj(1, 10)
           + _comps(2, f'<component objectid="1" transform="{_move(10, 0, 0)}"/>')
           + _comps(3, '<component objectid="2" transform="2 0 0 0 2 0 0 0 2 0 0 0"/>'))
    r, b = _bodies(_write("nested.3mf", res, _item(3, _move(0, 0, 1))))
    check("nested components compose innermost first",
          b is not None and len(b) == 1 and _is(b[0], 8000, [20, 0, 1], [40, 20, 21]), b if b is not None else r)


def test_the_production_extension_places_parts_of_other_model_parts():
    # how Bambu Studio and OrcaSlicer write every project: the root part is a
    # manifest, the mesh is in 3D/Objects/, and the ids of the two parts collide
    sub = _model(_obj(1, 10), "")
    res = _comps(1, f'<component p:path="/3D/Objects/object_1.model" objectid="1" transform="{_move(5, 0, 0)}"/>')
    path = _write("bambu.3mf", res, _item(1, _move(100, 0, 0)) + _item(1), parts={"/3D/Objects/object_1.model": sub})
    r, b = _bodies(path)
    ok = (b is not None and len(b) == 2 and _is(b[0], 1000, [105, 0, 0], [115, 10, 10])
          and _is(b[1], 1000, [5, 0, 0], [15, 10, 10]))
    check("a part in another model part is placed by its component and build item, once per item",
          ok, b if b is not None else r)


def test_a_mirrored_placement_keeps_its_winding():
    import builder
    import meshblob
    import numpy as np

    path = _write("mirror.3mf", _obj(1, 10, at=(20, 0, 0)), _item(1, "-1 0 0 0 1 0 0 0 1 0 0 0"))
    r, b = _bodies(path)
    check("a mirrored part is a solid of POSITIVE volume, on the other side",
          b is not None and len(b) == 1 and _is(b[0], 1000, [-30, 0, 0], [-20, 10, 10]) and r.get("solid") is True,
          b if b is not None else r)
    check("  not repaired after the fact: no shell had to be flipped",
          (r.get("importCheck") or {}).get("flipped") == 0, r.get("importCheck"))
    # the same placement as bare triangles (the reference-scan and gate read)
    v, t = meshblob.read_mesh_file(path, "3mf")
    tri = np.asarray(v, np.float64)[np.asarray(t, np.int64)]
    vol = float(np.einsum("ij,ij->i", tri[:, 0], np.cross(tri[:, 1], tri[:, 2])).sum() / 6.0)
    check("  and its bare triangles face outwards too", abs(vol - 1000) < 1e-2, vol)
    # a mirror that is also a rotation (determinant -1, no axis simply negated)
    r, b = _bodies(_write("swap.3mf", _obj(1, (10, 20, 30)), _item(1, "0 1 0 1 0 0 0 0 1 0 0 0")))
    check("a transform that swaps two axes (a mirror) builds a positive solid",
          b is not None and len(b) == 1 and _is(b[0], 6000, [0, 0, 0], [20, 10, 30]), b if b is not None else r)
    assert builder._placed_arrays(np.zeros((3, 3)), np.array([[0, 1, 2]]), None)[1].tolist() == [[0, 1, 2]]


def test_colour_arrives_with_placed_parts():
    # the material extension is what lib3mf refuses, so this is the
    # strip-and-reread path: the placement has to survive the stripped copy
    mat = ('<m:basematerials id="9"><m:base name="red" displaycolor="#FF0000FF"/>'
           '<m:base name="blue" displaycolor="#0000FFFF"/></m:basematerials>')
    path = _write("coloured.3mf", mat + _obj(1, 1, attrs=' pid="9" pindex="1"'),
                  _item(1, _move(2, 0, 0)) + _item(1), unit="inch")
    r, b = _bodies(path)
    ok = (b is not None and len(b) == 2 and _is(b[0], 25.4 ** 3, [50.8, 0, 0], [76.2, 25.4, 25.4], tol=2e-3)
          and _is(b[1], 25.4 ** 3, [0, 0, 0], [25.4, 25.4, 25.4], tol=2e-3))
    check("a coloured 3MF in inches, placed twice, lands twice at full size", ok, b if b is not None else r)
    check("  and still carries its colour", r.get("color") == "#0000FF", r.get("color"))


def test_the_build_decides_what_is_in_the_file():
    r, b = _bodies(_write("leftover.3mf", _obj(1, 10) + _obj(2, 20, at=(50, 0, 0)), _item(2)))
    check("a mesh no build item reaches is not imported",
          b is not None and len(b) == 1 and _is(b[0], 8000, [50, 0, 0], [70, 20, 20]), b if b is not None else r)
    r, b = _bodies(_write("nobuild.3mf", _obj(1, 10) + _obj(2, 20, at=(50, 0, 0)), ""))
    check("a file whose build places nothing still imports every mesh, once",
          b is not None and len(b) == 2 and _is(b[0], 1000, [0, 0, 0], [10, 10, 10])
          and _is(b[1], 8000, [50, 0, 0], [70, 20, 20]), b if b is not None else r)
    r, b = _bodies(_write("order.3mf", _obj(1, 10) + _obj(2, 20, at=(50, 0, 0)), _item(2) + _item(1)))
    check("bodies come in the order of the objects in the file, whatever the build's order",
          b is not None and len(b) == 2 and _is(b[0], 1000, [0, 0, 0], [10, 10, 10])
          and _is(b[1], 8000, [50, 0, 0], [70, 20, 20]), b if b is not None else r)


def test_a_file_that_places_nothing_specially_reads_exactly_as_before():
    """The old reader's result, bit for bit, for the files it got right: every
    object placed once, as stored, in millimetres. (`T is None` must mean no
    arithmetic at all; test_import_speed pins the sewn shape's bytes.)"""
    import builder
    import numpy as np
    from build123d import Mesher

    path = _write("plain.3mf", _obj(1, 10) + _obj(2, 7.3, at=(20, 0.1, 0.2)), _item(1) + _item(2))
    m = builder._3mf_open(path)
    placed = builder._3mf_placements(m)
    check("an identity placement in millimetres carries no transform", [t for _m, t in placed] == [None, None],
          [t for _m, t in placed])
    new = builder._mesh_read(path)
    ref = Mesher()
    reader = ref.model.QueryReader("3mf")
    reader.ReadFromFile(path)
    it = ref.model.GetMeshObjects()
    old = []
    while it.MoveNext():
        V, _F = builder._mesh_object_arrays(it.GetCurrentMeshObject())
        old.append(V)
    got = [np.array([[v.X, v.Y, v.Z] for v in s.vertices()]) for s in new]
    same = len(got) == len(old) and all(
        sorted(map(tuple, g.tolist())) == sorted(set(map(tuple, o.tolist()))) for g, o in zip(got, old))
    check("its vertices are the stored coordinates, bit for bit, in file order", same)


def test_sindricads_own_exports_come_back():
    import server
    from project3mf import write_project_3mf
    from tessellate import tessellate
    from build123d import Box, Pos

    doc = {"parameters": {}, "features": [{"id": "b1", "type": "box", "length": 20, "width": 30, "height": 10}]}
    src = server._mass_properties_job(doc, None, None)["bodies"][0]
    plain = os.path.join(tempfile.mkdtemp(dir=_ROOT), "plain.3mf")
    e = server._export_job(doc, "3mf", plain)
    r, b = _bodies(e["path"])
    check("a plain 3MF export re-imports in place",
          b is not None and len(b) == 1 and _is(b[0], src["volume"], src["bbox"]["min"], src["bbox"]["max"], tol=1e-2),
          b if b is not None else r)

    # A print project centres the group on the bed and drops it onto the plate
    # (one shared build-item translation). That is where the file says the
    # parts are, and where every slicer shows them, so that is where they land.
    bodies = []
    for k, (shape, name) in enumerate(((Pos(-40, 0, 5) * Box(10, 10, 10), "left"),
                                       (Pos(40, 0, 5) * Box(10, 10, 10), "right"))):
        pos, idx, fids = tessellate(shape, tolerance=0.1)
        bodies.append({"id": f"body{k + 1}", "name": name, "positions": pos, "indices": idx, "faceIds": fids})
    proj = os.path.join(tempfile.mkdtemp(dir=_ROOT), "project.3mf")
    write_project_3mf(bodies, proj, [{"name": "Red", "color": "#FF0000"}, {"name": "Blue", "color": "#0000FF"}],
                      {"body1": 1, "body2": 0}, {}, {}, bed=(270.0, 270.0))
    r, b = _bodies(proj)
    ok = (b is not None and len(b) == 2 and _is(b[0], 1000, [90, 130, 0], [100, 140, 10], tol=1e-2)
          and _is(b[1], 1000, [170, 130, 0], [180, 140, 10], tol=1e-2))
    check("a print-project 3MF lands on the bed where its build items put it, its parts still 80 mm apart",
          ok, b if b is not None else r)
    check("  with the first body's colour", r.get("color") == "#0000FF", r.get("color"))


# --- the count, the gate and the reference scan ---------------------------------

def test_the_triangle_counts_follow_the_placements():
    """What is built is what is counted: by the worker's gate, by the server's
    deadline, and by the reader itself."""
    import builder
    import server
    import scan3mf

    once = _write("once.3mf", _obj(1, 10), _item(1))
    five = _write("five.3mf", _obj(1, 10), "".join(_item(1, _move(20 * k, 0, 0)) for k in range(5)))
    sub = _model(_obj(1, 10), "")
    prod = _write("prod.3mf", _comps(1, '<component p:path="/3D/Objects/o.model" objectid="1"/>',
                                     f'<component p:path="/3D/Objects/o.model" objectid="1" transform="{_move(20, 0, 0)}"/>'),
                  _item(1) + _item(1, _move(0, 30, 0)), parts={"/3D/Objects/o.model": sub})
    mixed = _write("mixed.3mf", _obj(1, 10) + _obj(2, 5, at=(50, 0, 0)) + _obj(3, 5, at=(80, 0, 0)),
                   _item(1) + "".join(_item(2, _move(0, 10 * k, 0)) for k in range(8)))
    for label, path, want, inst in (("placed once", once, 12, 1), ("placed five times", five, 60, 5),
                                    ("two components, two items", prod, 48, 4),
                                    ("one part once, one eight times, one not at all", mixed, 108, 9)):
        s = scan3mf.scan(path, builder.MAX_IMPORT_SCAN_BYTES)
        peek = builder._peek_triangle_count(path, "3mf")
        est = server._mesh_triangle_estimate(path, "3mf")
        placed = builder._3mf_placements(builder._3mf_open(path))
        built = sum(m.GetTriangleCount() for m, _t in placed)
        check(f"{label}: the gate, the deadline and the reader all count {want} triangles",
              (s.triangles, peek, est, built) == (want, want, want, want), (s.triangles, peek, est, built))
        check(f"  and {inst} placement(s)", (s.instances, len(placed)) == (inst, inst), (s.instances, len(placed)))


def test_a_plate_past_the_cap_is_a_reference_scan_in_the_right_place():
    """The B-rep cap is judged on what is PLACED, and the scan that replaces a
    plate past it is placed the same way."""
    import blobstore
    import builder
    import meshblob
    import numpy as np

    def _blob(h):
        return blobstore.default_store().get_bytes(h)

    path = _write("dense.3mf", _obj(1, 10), _item(1, _move(100, 0, 0)) + _item(1, _move(200, 0, 0))
                  + _item(1, "-1 0 0 0 1 0 0 0 1 0 0 0"), unit="centimeter")
    real = builder.MAX_IMPORT_TRIANGLES
    builder.MAX_IMPORT_TRIANGLES = 30          # one cube is 12, the plate is 36
    try:
        r = builder.import_geometry(path, "3mf")
    finally:
        builder.MAX_IMPORT_TRIANGLES = real
    check("three placements of a 12-triangle part are 36 triangles to the cap",
          r.get("meshOnly") is True and r.get("triangles") == 36
          and (r.get("reference") or {}).get("why") == "tooManyTriangles", r)
    v, t = meshblob.unpack(_blob(r["geom"]))      # the blob the document will hold
    v = np.asarray(v, np.float64)
    check("the scan spans the placements, in millimetres",
          _near(v.min(axis=0).tolist(), [-100, 0, 0], 1e-2) and _near(v.max(axis=0).tolist(), [2100, 100, 100], 1e-2),
          (v.min(axis=0).tolist(), v.max(axis=0).tolist()))
    tri = v[np.asarray(t, np.int64)]
    vol = float(np.einsum("ij,ij->i", tri[:, 0], np.cross(tri[:, 1], tri[:, 2])).sum() / 6.0)
    check("  every copy outward, the mirrored one included", abs(vol - 3e6) < 1.0, vol)

    # the read is the authority: if the count before it was short, it still
    # does not build a B-rep past the cap
    real_peek = builder._peek_triangle_count
    builder._peek_triangle_count = lambda p, f: 12
    builder.MAX_IMPORT_TRIANGLES = 30
    try:
        r = builder.import_geometry(path, "3mf")
    finally:
        builder.MAX_IMPORT_TRIANGLES = real
        builder._peek_triangle_count = real_peek
    check("a short count before the read cannot push a dense plate into the solid build",
          r.get("meshOnly") is True and (r.get("reference") or {}).get("why") == "tooManyTriangles", r)


# --- hostile files --------------------------------------------------------------

def _bomb(depth=12, fan=10):
    res = _obj(1, 10)
    for k in range(2, depth + 2):
        res += _comps(k, *([f'<component objectid="{k - 1}"/>'] * fan))
    return _write("bomb.3mf", res, _item(depth + 1))


def test_a_hostile_component_graph_is_refused_before_lib3mf_reads_it():
    """lib3mf's own read walks every path from a build item (measured: 10^8
    paths 1 s, 10^9 10 s, 10^12 never), and nothing can interrupt it. So each
    of these has to be refused BEFORE the file is handed over: `Mesher` is
    replaced by a tripwire for the duration."""
    import builder
    import server
    import scan3mf

    outside = os.path.join(_ROOT, "outside.model")
    with open(outside, "w") as fh:
        fh.write(_model(_obj(1, 10), ""))
    chain = _obj(1, 10)
    for k in range(2, 60):
        chain += _comps(k, f'<component objectid="{k - 1}"/>')
    cases = [
        ("10^12 placements in 2 kB", _bomb(), "more than 50,000 times"),
        ("60,000 build items", _write("items.3mf", _obj(1, 10), _item(1) * 60_000), "more than 50,000 times"),
        ("objects that contain each other", _write(
            "cycle.3mf", _comps(1, '<component objectid="2"/>') + _comps(2, '<component objectid="1"/>'), _item(1)),
         "contain each other"),
        ("an object that contains itself", _write("self.3mf", _comps(1, '<component objectid="1"/>'), _item(1)),
         "contain each other"),
        ("59 levels of nesting", _write("deep.3mf", chain, _item(59)), "levels deep"),
    ]
    for evil in ("/../../../../.." + outside, outside, "file://" + outside, "/3D/../../x.model",
                 "\\\\host\\share\\x.model", "/3D/Objects/absent.model"):
        cases.append((f"a component path out of the package ({evil[:24]}...)", _write(
            "evil.3mf", _comps(1, f'<component p:path="{evil}" objectid="1"/>'), _item(1)), "not inside the file"))

    class _Tripwire:
        def __init__(self, *a, **k):
            raise AssertionError("lib3mf was handed a file that should have been refused first")

    real = builder.Mesher
    builder.Mesher = _Tripwire
    try:
        for label, path, words in cases:
            t0 = time.monotonic()
            r = server._import_job(path, "3mf")
            dt = time.monotonic() - t0
            msg = (r.get("error") or {}).get("message", "")
            check(f"{label}: refused in words, at once", words in msg and dt < 5.0, (msg or r, round(dt, 2)))
            check("  plainly worded", "\u2014" not in msg and " we " not in msg.lower(), msg)
            try:
                scan3mf.scan(path, builder.MAX_IMPORT_SCAN_BYTES)
                refused = False
            except scan3mf.Refused:
                refused = True
            check("  and the scan itself refuses it", refused)
    finally:
        builder.Mesher = real


def test_the_reader_bounds_its_own_walk():
    """The scan and lib3mf are two parsers, and the walk that BUILDS must not
    depend on them agreeing: with the scan switched off it stops at the same
    limits by itself."""
    import builder
    import scan3mf

    real = scan3mf.guard
    scan3mf.guard = lambda path, max_bytes: None
    try:
        path = _write("items.3mf", _obj(1, 10), _item(1) * (scan3mf.MAX_NODES + 10))
        try:
            builder._3mf_placements(builder._3mf_open(path))
            got = "no refusal"
        except scan3mf.Refused as e:
            got = str(e)
        check("past MAX_NODES placements the walk refuses", "more than 50,000 times" in got, got)
        chain = _obj(1, 10)
        for k in range(2, scan3mf.MAX_DEPTH + 4):
            chain += _comps(k, f'<component objectid="{k - 1}"/>')
        path = _write("deep.3mf", chain, _item(scan3mf.MAX_DEPTH + 3))
        try:
            builder._3mf_placements(builder._3mf_open(path))
            got = "no refusal"
        except scan3mf.Refused as e:
            got = str(e)
        check("past MAX_DEPTH levels the walk refuses", "levels deep" in got, got)
    finally:
        scan3mf.guard = real
    import server

    r = server._import_job(_write("flat.3mf", _obj(1, 10), _item(1, "1 0 0 0 1 0 0 0 0 0 0 0")), "3mf")
    check("a transform that flattens a part is refused in words, not built as a sheet",
          "flattens" in (r.get("error") or {}).get("message", ""), r)


def test_a_structure_the_scan_cannot_read():
    import builder
    import scan3mf

    # not well-formed for a namespace-aware parser (an unbound prefix), and it
    # has components: nothing measured the graph, so it is not handed over
    bad = os.path.join(tempfile.mkdtemp(dir=_ROOT), "unbound.3mf")
    with zipfile.ZipFile(bad, "w") as z:
        z.writestr("[Content_Types].xml", _CT)
        z.writestr("_rels/.rels", _RELS)
        z.writestr("3D/3dmodel.model", _model(_obj(1, 10) + _comps(2, '<component objectid="1"/>'), _item(2))
                   .replace("<resources>", "<resources><zz:thing/>"))
    try:
        scan3mf.guard(bad, builder.MAX_IMPORT_SCAN_BYTES)
        got = "handed over"
    except scan3mf.Refused as e:
        got = str(e)
    check("a 3MF with components whose structure cannot be read is refused", "could not read how" in got, got)
    # the same damage with no component anywhere cannot nest: handed over as before
    plain = os.path.join(tempfile.mkdtemp(dir=_ROOT), "unbound-plain.3mf")
    with zipfile.ZipFile(plain, "w") as z:
        z.writestr("3D/3dmodel.model", _model(_obj(1, 10), _item(1)).replace("<resources>", "<resources><zz:thing/>"))
    check("the same file without components is left to lib3mf, as before",
          scan3mf.guard(plain, builder.MAX_IMPORT_SCAN_BYTES) is None)
    dtd = os.path.join(tempfile.mkdtemp(dir=_ROOT), "dtd.3mf")
    with zipfile.ZipFile(dtd, "w") as z:
        z.writestr("3D/3dmodel.model", _model(_obj(1, 10), _item(1)).replace(
            "<model ", '<!DOCTYPE model [<!ENTITY a "aaaaaaaaaa">]><model ', 1))
    try:
        scan3mf.scan(dtd, builder.MAX_IMPORT_SCAN_BYTES)
        got = "parsed"
    except scan3mf.Unreadable as e:
        got = e.reason
    check("a DTD stops the scan before any entity is expanded", got == "dtd", got)
    notzip = os.path.join(tempfile.mkdtemp(dir=_ROOT), "not.3mf")
    with open(notzip, "wb") as fh:
        fh.write(b"this is not a zip file")
    check("a file that is not a zip is left to lib3mf's own words",
          scan3mf.guard(notzip, builder.MAX_IMPORT_SCAN_BYTES) is None)
    big = _write("window.3mf", _obj(1, 10), _item(1))
    try:
        scan3mf.scan(big, 64)
        got = "parsed"
    except scan3mf.Unreadable as e:
        got = e.reason
    check("more model XML than the scan window is not parsed", got == "window", got)


# --- the extension's case, and the cache ----------------------------------------

def test_an_upper_case_extension_imports_like_a_lower_case_one():
    import server

    d = tempfile.mkdtemp(dir=_ROOT)
    lower = _cube_stl(os.path.join(d, "bracket.stl"))
    want = server._import_job(lower, "stl")
    check("bracket.stl is an editable solid of 6 faces (the control)",
          want.get("solid") is True and want.get("faces") == 6 and not want.get("meshOnly"), want)
    for name in ("BRACKET.STL", "Bracket.Stl"):
        p = os.path.join(tempfile.mkdtemp(dir=_ROOT), name)
        shutil.copyfile(lower, p)
        r = server._import_job(p, "stl")
        check(f"{name} is the same editable solid, not a reference scan",
              r.get("solid") is True and r.get("faces") == 6 and not r.get("meshOnly") and not r.get("reference")
              and r.get("geom") == want.get("geom"), {k: r.get(k) for k in ("solid", "faces", "meshOnly", "reference")})
    low3 = _write("bracket.3mf", _obj(1, 20), _item(1))
    want3 = server._import_job(low3, "3mf")
    for name in ("BRACKET.3MF", "Bracket.3Mf"):
        p = os.path.join(tempfile.mkdtemp(dir=_ROOT), name)
        shutil.copyfile(low3, p)
        r = server._import_job(p, "3mf")
        check(f"{name} is the same editable solid, not a reference scan",
              r.get("solid") is True and r.get("faces") == 6 and not r.get("meshOnly") and not r.get("reference")
              and r.get("geom") == want3.get("geom"), {k: r.get(k) for k in ("solid", "faces", "meshOnly", "reference")})


def test_the_format_asked_for_picks_the_reader_not_the_extension():
    """The extension is only a guess at the format. A caller that names the
    format and hands in its own path (the app names its embedded copies
    <sha>.<fmt>, an agent may name a file anything) gets that reader: a 3MF at
    plate.dat was read as an STL, "the STL file is truncated", and the blanket
    handler made a reference scan of a 12-triangle cube."""
    import server

    src = _write("plate.3mf", _obj(1, 20), _item(1, _move(100, 100, 10)))
    want, wb = _bodies(src)
    check("plate.3mf is one editable cube at 100..120 (the control)",
          want.get("solid") is True and not want.get("meshOnly") and wb and len(wb) == 1
          and _is(wb[0], 8000.0, [100, 100, 10], [120, 120, 30]), (want.get("solid"), wb))
    for name in ("plate.dat", "plate", "plate.3mf.bak", "plate.stl"):
        p = os.path.join(tempfile.mkdtemp(dir=_ROOT), name)
        shutil.copyfile(src, p)
        r, b = _bodies(p, "3mf")
        check(f"the same 3MF at {name}, imported as 3mf, is the same cube in the same place",
              r.get("solid") is True and not r.get("meshOnly") and not r.get("reference")
              and r.get("geom") == want.get("geom") and b and len(b) == 1
              and _is(b[0], 8000.0, [100, 100, 10], [120, 120, 30]),
              ({k: r.get(k) for k in ("solid", "faces", "meshOnly", "reference", "error")}, b))
    stl = _cube_stl(os.path.join(tempfile.mkdtemp(dir=_ROOT), "cube.stl"))
    want = server._import_job(stl, "stl")
    check("cube.stl is an editable solid of 6 faces (the control)",
          want.get("solid") is True and want.get("faces") == 6 and not want.get("meshOnly"), want)
    for name in ("cube.bin", "cube", "cube.3mf"):
        p = os.path.join(tempfile.mkdtemp(dir=_ROOT), name)
        shutil.copyfile(stl, p)
        r = server._import_job(p, "stl")
        check(f"the same STL at {name}, imported as stl, is the same editable solid",
              r.get("solid") is True and r.get("faces") == 6 and not r.get("meshOnly") and not r.get("reference")
              and r.get("geom") == want.get("geom"),
              {k: r.get(k) for k in ("solid", "faces", "meshOnly", "reference", "error")})


def test_a_failed_solid_build_is_not_cached_and_a_cached_reply_is_named_for_its_request():
    import builder

    d = tempfile.mkdtemp(dir=_ROOT)
    first = _cube_stl(os.path.join(d, "part.stl"), 21.5)
    # a solid build that fails for a reason that is not the file's (here: forced)
    real = builder._sew_mesh_file

    def _boom(*a, **k):
        raise RuntimeError("forced: the solid build failed")

    builder._sew_mesh_file = _boom
    try:
        calls, f = _dispatch(first, "stl", cache=True)
    finally:
        builder._sew_mesh_file = real
    res = f.get("result") or {}
    check("a solid build that raised comes back as a reference scan (the existing degrade)",
          f.get("ok") and (res.get("reference") or {}).get("why") == "failedToBuildSolid", f)
    calls, f = _dispatch(first, "stl", cache=True)
    res = f.get("result") or {}
    check("the same bytes are then imported AGAIN, not answered from that failure",
          calls == ["_import_job"] and res.get("solid") is True and not res.get("meshOnly") and not res.get("cached"),
          (calls, {k: res.get(k) for k in ("solid", "meshOnly", "cached", "reference")}))
    second = os.path.join(tempfile.mkdtemp(dir=_ROOT), "bracket.stl")
    shutil.copyfile(first, second)
    calls, f = _dispatch(second, "stl", cache=True)
    res = f.get("result") or {}
    check("the same bytes under another name come from the cache", calls == [] and res.get("cached") is True, (calls, res.get("cached")))
    check("  named for the file that was asked for, not the one imported first",
          res.get("name") == "bracket", res.get("name"))


def main():
    tests = [
        test_the_unit_of_the_file_is_applied,
        test_build_items_place_scale_and_repeat,
        test_components_compose_with_their_build_item,
        test_the_production_extension_places_parts_of_other_model_parts,
        test_a_mirrored_placement_keeps_its_winding,
        test_colour_arrives_with_placed_parts,
        test_the_build_decides_what_is_in_the_file,
        test_a_file_that_places_nothing_specially_reads_exactly_as_before,
        test_sindricads_own_exports_come_back,
        test_the_triangle_counts_follow_the_placements,
        test_a_plate_past_the_cap_is_a_reference_scan_in_the_right_place,
        test_a_hostile_component_graph_is_refused_before_lib3mf_reads_it,
        test_the_reader_bounds_its_own_walk,
        test_a_structure_the_scan_cannot_read,
        test_an_upper_case_extension_imports_like_a_lower_case_one,
        test_the_format_asked_for_picks_the_reader_not_the_extension,
        test_a_failed_solid_build_is_not_cached_and_a_cached_reply_is_named_for_its_request,
    ]
    only = sys.argv[1:]
    try:
        for t in tests:
            if only and not any(o in t.__name__ for o in only):
                continue
            print(t.__name__)
            try:
                t()
            except Exception as e:  # noqa: BLE001 - a test that cannot run has failed
                import traceback

                traceback.print_exc()
                check(f"{t.__name__} ran to the end", False, f"{type(e).__name__}: {e}")
    finally:
        shutil.rmtree(_ROOT, ignore_errors=True)
    print()
    if FAILED:
        print(f"FAILED {len(FAILED)}:")
        for f in FAILED:
            print("  -", f)
        sys.exit(1)
    print("ALL PASS")


if __name__ == "__main__":
    main()
