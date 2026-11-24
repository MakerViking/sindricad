"""Before and after of every feature that follows an import, for "Update import
from source" (strategy 2026-11-22 item 5).

An update swaps the geometry every later feature was built on. A chamfer whose
edge moved can still resolve (and chamfer something else), a split can still
cut (into different pieces), and only the numbers say so. So the update is
never applied blind: this builds the document as it is and with the import's
fields replaced, and reports per feature what each build left behind.

Worker side (imports builder). Two plain rebuilds with per-feature snapshots
(`builder.rebuild(snapshots_out=...)`); no checkpoint cache, so neither build
can borrow the other's state.
"""

import math

# A volume within this share of the larger one reads as the same: an import
# re-read from the same bytes is bit-identical, but a body whose solids are
# summed in another order differs in the last bits.
VOLUME_REL_TOL = 1e-6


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


def _body_stats(bodies, fid):
    n_faces = 0
    volume = 0.0
    owned = 0
    live = 0
    for b in bodies:
        shape = b.get("shape")
        if shape is None:
            if b.get("mesh") is not None:
                live += 1
            continue
        live += 1
        try:
            n_faces += len(shape.faces())
            volume += sum(abs(s.volume) for s in shape.solids())
        except Exception:
            pass
        owned += sum(1 for v in (b.get("_owners") or {}).values() if v == fid)
    return {"bodies": live, "faces": n_faces, "volume": round(volume, 6), "owned": owned}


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
            {"bodies": 0, "faces": 0, "volume": 0.0, "owned": 0}
        err = next((e for e in errors if e.get("feature_id") == fid), None)
        stats["error"] = None if err is None else {
            "message": err.get("message"), **({"code": err["code"]} if err.get("code") else {})}
        mine = [d for d in diags if isinstance(d, dict) and d.get("feature_id") == fid]
        stats["shaky"] = len(mine)
        out[fid] = stats
    return out


def _same(a, b):
    if (a["error"] is None) != (b["error"] is None):
        return False
    if a["error"] is not None and a["error"].get("code") != b["error"].get("code"):
        return False
    for k in ("bodies", "faces", "owned", "shaky"):
        if a[k] != b[k]:
            return False
    va, vb = a["volume"], b["volume"]
    return math.isclose(va, vb, rel_tol=VOLUME_REL_TOL, abs_tol=1e-9)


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
