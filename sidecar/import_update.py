"""Before and after of every feature that follows an import, for "Update import
from source" (strategy 2026-11-22 item 5).

An update swaps the geometry every later feature was built on. A chamfer whose
edge moved can still resolve (and chamfer something else), a split can still
cut (into different pieces), and only the numbers say so. So the update is
never applied blind: this builds the document as it is and with the import's
fields replaced, and reports per feature what each build left behind.

WHERE the model sits is part of what a build leaves behind. Counts and volume
alone called an update that only MOVES the parts "the same": a slicer plate
whose two cubes went from the origin to x 100 and x 150 (the importer began to
honour a 3MF's build transforms, 2027-01) read "stays the same" in the dialog
the user trusts before pressing Update. So each state also carries the model's
bounding box and its centre of mass, and a model that moved reads "changed".

Worker side (imports builder). Two plain rebuilds with per-feature snapshots
(`builder.rebuild(snapshots_out=...)`); no checkpoint cache, so neither build
can borrow the other's state.
"""

import math

# A volume within this share of the larger one reads as the same: an import
# re-read from the same bytes is bit-identical, but a body whose solids are
# summed in another order differs in the last bits.
VOLUME_REL_TOL = 1e-6

# A box corner or a centre of mass within this (mm, or this share of the
# model's size when that is larger) is in the same place. Far below anything a
# user could see or print, far above the last bits a re-summed centre differs by.
POSITION_ABS_TOL = 1e-6
POSITION_REL_TOL = 1e-9


def patched(feature, patch):
    """`feature` with `patch` applied; a None in the patch removes the field
    (a recognised body is no longer `meshOnly`)."""
    out = dict(feature)
    for k, v in patch.items():
        if k in ("id", "type"):
            continue
        if v is None:
            out.pop(k, None)
        else:
            out[k] = v
    return out


def _solid_mass(solid):
    """(|volume|, centre of mass) of one solid, from ONE integration: the call
    `Solid.volume` makes (so the volume is the number it always was), read for
    its centre as well."""
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps

    if not solid:
        return 0.0, (0.0, 0.0, 0.0)  # an empty solid, as `Solid.volume` answers it
    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(solid.wrapped, props)
    c = props.CentreOfMass()
    return abs(props.Mass()), (c.X(), c.Y(), c.Z())


def _mesh_box(mesh):
    """The box of a mesh body (a reference scan) where its transform puts it."""
    import meshblob

    verts, _idx = meshblob.transformed(mesh)
    if not len(verts):
        return None
    lo, hi = verts.min(axis=0), verts.max(axis=0)
    return tuple(float(v) for v in lo) + tuple(float(v) for v in hi)


class _Extent:
    """The union of the boxes handed in."""

    def __init__(self):
        self.box = None

    def add(self, box):
        if box is None or not all(math.isfinite(v) for v in box):
            return
        if self.box is None:
            self.box = list(box)
            return
        for i in range(3):
            self.box[i] = min(self.box[i], box[i])
            self.box[i + 3] = max(self.box[i + 3], box[i + 3])


def _body_stats(bodies, fid):
    import builder

    n_faces = 0
    volume = 0.0
    moment = [0.0, 0.0, 0.0]
    extent = _Extent()
    owned = 0
    live = 0
    for b in bodies:
        shape = b.get("shape")
        if shape is None:
            if b.get("mesh") is not None:
                live += 1
                try:
                    extent.add(_mesh_box(b["mesh"]))
                except Exception:
                    pass
            continue
        live += 1
        faces = 0
        try:
            faces = len(shape.faces())
            n_faces += faces
            for s in shape.solids():
                v, c = _solid_mass(s)
                volume += v
                for i in range(3):
                    moment[i] += v * c[i]
        except Exception:
            pass
        if faces:
            # Only a body with faces has a box: the exact box of an empty
            # compound is a point at the origin, which would drag the extent
            # there (`builder.bbox_of`).
            try:
                extent.add(builder.bbox_of(shape))
            except Exception:
                pass
        owned += sum(1 for v in (b.get("_owners") or {}).values() if v == fid)
    # None where there is nothing to place: no body with a face or a triangle
    # has no box, and a model without volume (shells, scans) has no centre.
    box = None if extent.box is None else [round(v, 6) + 0.0 for v in extent.box]
    centre = [round(m / volume, 6) + 0.0 for m in moment] if volume > 0 and all(math.isfinite(m) for m in moment) else None
    return {"bodies": live, "faces": n_faces, "volume": round(volume, 6), "owned": owned,
            "box": box, "centre": centre}


def _per_feature(document, start):
    import builder

    snaps, diags = [], []
    _part, errors, _bodies = builder.rebuild(document, diagnostics=diags, snapshots_out=snaps)
    feats = document.get("features") or []
    by_index = {}
    for i, snap in snaps:
        by_index[i] = snap  # a resume would emit its prefix first; the last one wins
    out = {}
    for i in range(start, len(feats)):
        fid = feats[i].get("id")
        snap = by_index.get(i)
        stats = _body_stats(snap["bodies"], fid) if snap is not None else \
            {"bodies": 0, "faces": 0, "volume": 0.0, "owned": 0, "box": None, "centre": None}
        err = next((e for e in errors if e.get("feature_id") == fid), None)
        stats["error"] = None if err is None else {
            "message": err.get("message"), **({"code": err["code"]} if err.get("code") else {})}
        mine = [d for d in diags if isinstance(d, dict) and d.get("feature_id") == fid]
        stats["shaky"] = len(mine)
        out[fid] = stats
    return out


def _size(box):
    return 0.0 if box is None else math.dist(box[:3], box[3:])


def _same_place(a, b):
    """True when the two states put the model in the same place: the same box
    and the same centre of mass, within the position tolerance. The box says a
    part moved, grew or turned; the centre also catches what keeps its box, a
    part mirrored or turned half round about its own middle."""
    tol = max(POSITION_ABS_TOL, POSITION_REL_TOL * max(_size(a["box"]), _size(b["box"])))
    for k in ("box", "centre"):
        pa, pb = a[k], b[k]
        if pa is None or pb is None:
            if pa is not pb:
                return False
            continue
        if any(abs(x - y) > tol for x, y in zip(pa, pb)):
            return False
    return True


def _same(a, b):
    if (a["error"] is None) != (b["error"] is None):
        return False
    if a["error"] is not None and a["error"].get("code") != b["error"].get("code"):
        return False
    for k in ("bodies", "faces", "owned", "shaky"):
        if a[k] != b[k]:
            return False
    va, vb = a["volume"], b["volume"]
    if not math.isclose(va, vb, rel_tol=VOLUME_REL_TOL, abs_tol=1e-9):
        return False
    return _same_place(a, b)


def verdict(before, after):
    if before["error"] is None and after["error"] is not None:
        return "broken"
    if before["error"] is not None and after["error"] is None:
        return "fixed"
    return "same" if _same(before, after) else "changed"


def compare_import(document, feature_id, patch):
    """{"rows": [{id, type, name?, before, after, verdict}], "summary": {...}}
    for the import `feature_id` and every feature after it. Raises ValueError
    (in words) for a feature that is not an import of this document."""
    feats = list(document.get("features") or [])
    idx = next((i for i, f in enumerate(feats) if f.get("id") == feature_id), None)
    if idx is None or feats[idx].get("type") != "import":
        raise ValueError("Update import from source: that feature is not an import in this document")
    new_doc = dict(document)
    new_feats = list(feats)
    new_feats[idx] = patched(feats[idx], patch)
    new_doc["features"] = new_feats
    before = _per_feature(document, idx)
    after = _per_feature(new_doc, idx)
    rows = []
    counts = {"same": 0, "changed": 0, "broken": 0, "fixed": 0}
    for f in feats[idx:]:
        fid = f.get("id")
        v = verdict(before[fid], after[fid])
        counts[v] += 1
        row = {"id": fid, "type": f.get("type"), "before": before[fid], "after": after[fid], "verdict": v}
        rows.append(row)
    return {"rows": rows, "summary": counts}
