"""Timeline survival guard: every feature still lands on the face the user meant.

The other suites check that geometry BUILDS. A press/pull that binds the wrong
face builds too, so this one asks the question they cannot: after an ordinary
upstream edit, which face or edge did each reference bind, and is the body the
one the arithmetic says it must be?

Everything goes through the REAL server over its websocket, the way the app
does it:
  * `query` (prefix=True) is how the tools author a pick today: the click is
    sent as a by:"nearest" point and the sidecar answers with the by:"match"
    fingerprint of what it bound (src/features/authorMatch.ts).
  * `rebuild` is the rebuild the app runs, with its featureErrors, diagnostics
    and selectorUpgrades.
  * `massProperties` (checks=True) gives exact volume, solids and validity.

Each scenario is authored three ways and edited the same way:
  match     the picks as the tools store them now (by:"match" + body)
  nearest   the picks as older documents hold them (by:"nearest" click points)
  upgraded  the nearest document after one clean build, with the reply's
            selectorUpgrades applied the way the store applies them

Contract (asserted):
  * match and upgraded are RIGHT in every scenario: each reference binds the
    face/edge the edit moved it to, and every body has the expected volume and
    box, one solid each, valid.
  * nearest is RIGHT, or the feature REFUSES with a coded diagnostic the
    timeline can offer "Re-pick" on (ambiguousReference / referenceNotFound /
    matchImplausible, carrying `at`). It never builds a wrong body in silence.
  * a nearest click on a curved face, sagged inside it the way the display
    mesh puts it, binds like a click on the surface (never "moved").
  * an old document that is ALREADY red when opened gets out through Re-pick:
    the refusal names the stored point, nothing is hardened while red, and the
    first clean build after Re-pick upgrades the pick to match.

Run: SINDRI_DISK_CACHE=0 uv run python test_timeline_survival.py
"""

import asyncio
import copy
import json
import math
import os
import sys

os.environ.setdefault("SINDRI_DISK_CACHE", "0")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import websockets  # noqa: E402

import server  # noqa: E402
from server import HOST, handle  # noqa: E402

TOKEN = "timeline-survival-token"
server._TOKEN = TOKEN

PI = math.pi
VOL_TOL = 1e-2  # mm3: exact kernel volumes of prismatic parts
POS_TOL = 1e-3  # mm
REPAIRABLE = {"ambiguousReference", "referenceNotFound", "matchImplausible"}

RESULTS = []  # (scenario, arm, verdict, detail)


# --- the real server ----------------------------------------------------------


def _boot_pool():
    """What server.main() does before serving (see test_crash_one_feature)."""
    import multiprocessing as mp
    if server._pool is not None:
        server._kill_pool(server._pool)
    server._mp_ctx = mp.get_context("spawn")
    server._HB = server._mp_ctx.Value("Q", 0)
    server._HB_IDX = server._mp_ctx.Value("q", -1)
    server._HB_MESH = server._mp_ctx.Value("q", -1)
    server._HB_MESH_TOTAL = server._mp_ctx.Value("q", -1)
    server._INIT_ERR = server._mp_ctx.Array("c", 16384, lock=False)
    server._pool = server._new_pool()


class Sidecar:
    def __init__(self, ws):
        self.ws = ws
        self.n = 0

    async def call(self, op, **kw):
        self.n += 1
        rid = f"s{self.n}"
        await self.ws.send(json.dumps({"id": rid, "op": op, **kw}))
        while True:
            msg = json.loads(await asyncio.wait_for(self.ws.recv(), timeout=180))
            if msg.get("id") == rid and msg.get("status") != "building" and "ok" in msg:
                return msg

    async def rebuild(self, doc):
        r = await self.call("rebuild", tolerance=0.1, document=doc)
        assert r.get("ok"), r
        return r["result"]

    async def query(self, doc, items, strict=True):
        r = await self.call("query", document=doc, items=items, prefix=True, strict=strict)
        assert r.get("ok"), r
        return r["result"]["results"]

    async def mass(self, doc):
        r = await self.call("massProperties", document=doc, checks=True)
        assert r.get("ok"), r
        return {b["id"]: b for b in r["result"]["bodies"]}


# --- documents ----------------------------------------------------------------


def _doc(features):
    return {"parameters": {}, "features": copy.deepcopy(features)}


def sk(sid, w, h, cx, cy, z=None):
    """A sketch holding one rectangle centred at (cx, cy): on XY, or on a plane
    parallel to it at height z (a sketch on a face)."""
    plane = "XY" if z is None else {"origin": [0, 0, z], "normal": [0, 0, 1], "xdir": [1, 0, 0]}
    return {"id": sid, "type": "sketch", "plane": plane,
            "entities": [{"type": "rectangle", "id": sid + "r", "width": w, "height": h,
                          "x": cx, "y": cy}]}


def ex(fid, sid, d):
    return {"id": fid, "type": "extrude", "sketch": sid, "distance": d, "operation": "new"}


def pick(kind, point, body=None):
    s = {"kind": kind, "by": "nearest", "point": list(point)}
    if body:
        s["body"] = body
    return s


def pp(fid, body, face, distance=0, up=None):
    f = {"id": fid, "type": "press-pull", "face": face, "distance": distance,
         "operation": "join" if distance >= 0 else "cut", "body": body}
    if up is not None:
        f["upTo"] = up
    return f


def _sels(f):
    """(field, index-or-None, selector) for every reference a feature holds."""
    out = []
    for field in ("face", "upTo", "edges"):
        v = f.get(field)
        if isinstance(v, list):
            out.extend((field, i, s) for i, s in enumerate(v))
        elif isinstance(v, dict):
            out.append((field, None, v))
    return out


def _set(f, field, idx, sel):
    if idx is None:
        f[field] = sel
    else:
        f[field][idx] = sel


async def author_match(sc, features):
    """What the tools do on commit: every pick of the LAST feature is sent to
    the sidecar against the timeline before it, and the by:"match" answer is
    stored with its body. A refusal keeps the point (authorMatch.ts)."""
    feats = copy.deepcopy(features)
    f = feats[-1]
    refs = _sels(f)
    items = []
    for _field, _i, s in refs:
        body = s.get("body") or (f.get("body") if _field == "face" else None)
        items.append({"kind": s["kind"], "body": body, "sel": s})
    if not items:
        return feats
    for it in items:
        assert it["body"], f"a tool always knows the body of its pick: {it}"
    res = await sc.query(_doc(feats[:-1]), items)
    for (field, i, _s), r in zip(refs, res):
        assert r["ok"] and r["entities"], f"authoring refused: {r}"
        ent = r["entities"][0]
        _set(f, field, i, dict(ent["sel"], body=ent["body"]))
    return feats


def apply_upgrades(features, ups):
    """store.maybeApplySelectorUpgrades, in Python."""
    feats = copy.deepcopy(features)
    for u in ups or ():
        f = next((x for x in feats if x["id"] == u["feature"]), None)
        if f is None:
            continue
        v = f.get(u["field"])
        s = v[u["index"]] if u.get("index") is not None else v
        if not isinstance(s, dict):
            continue
        if u.get("refresh"):
            if s.get("by") != "match" or s.get("fp") != u.get("old"):
                continue
            new = dict(s, fp=u["fp"])
        else:
            if s.get("by") != "nearest" or s.get("point") != u.get("point"):
                continue
            body = u.get("body") or s.get("body")
            new = {"kind": u["kind"], "by": "match", "fp": u["fp"], **({"body": body} if body else {})}
        _set(f, u["field"], u.get("index"), new)
    return feats


def stamp_up_to_ok(features, result):
    """store.maybeStampUpToLevelOk: an up-to press/pull that built fine, before
    the first red feature, is stamped so a later level target reads amber."""
    feats = copy.deepcopy(features)
    errs = result.get("featureErrors") or []
    first_red = min((next(i for i, f in enumerate(feats) if f["id"] == e.get("feature_id"))
                     for e in errs if any(f["id"] == e.get("feature_id") for f in feats)),
                    default=len(feats))
    for i, f in enumerate(feats):
        if i < first_red and f["type"] == "press-pull" and f.get("upTo"):
            f["upToLevelOk"] = True
    return feats


# --- oracles ------------------------------------------------------------------


def _close(a, b, tol=POS_TOL):
    return all(abs(x - y) <= tol for x, y in zip(a, b))


def _parallel(a, b):
    n = math.sqrt(sum(x * x for x in a)) or 1.0
    return abs(abs(sum(x * y for x, y in zip(a, b))) / n - 1.0) < 1e-6


async def bound(sc, features, fid, field, idx=None):
    """What a reference of feature `fid` binds, on the timeline before it:
    (centroid, normal) of a face or (mid, dir) of an edge, or None on refusal.
    strict=False so it reports exactly what the rebuild's resolver binds."""
    i = next(k for k, f in enumerate(features) if f["id"] == fid)
    f = features[i]
    s = f[field] if idx is None else f[field][idx]
    body = s.get("body") or (f.get("body") if field == "face" else None)
    if not body:
        return None
    res = await sc.query(_doc(features[:i]), [{"kind": s["kind"], "body": body, "sel": s}], strict=False)
    r = res[0]
    if not r.get("ok") or not r.get("entities"):
        return None
    fp = r["entities"][0]["sel"]["fp"]
    return (fp["centroid"], fp["normal"]) if s["kind"] == "face" else (fp["mid"], fp["dir"])


def _err_for(result, fid):
    return next((e for e in (result.get("featureErrors") or []) if e.get("feature_id") == fid), None)


def _coded_refusal(result, fid):
    """The feature is red, and it says so in a way the user can act on: a
    repairable code with the stored point, so the timeline offers Re-pick."""
    if _err_for(result, fid) is None:
        return False
    return any(d.get("feature_id") == fid and d.get("code") in REPAIRABLE and isinstance(d.get("at"), list)
               for d in (result.get("diagnostics") or []))


async def judge(sc, scenario, arm, features, expect):
    """expect = {
         "refs":   {(fid, field, idx): (point, dir)}   what each reference must bind
         "bodies": {body_id: (volume, bbox_min, bbox_max)}
         "feats":  [fids whose references are under test]   (for nearest refusals)
       }
    Returns the verdict: "right", "refused (coded)" or "WRONG: ..."."""
    doc = _doc(features)
    result = await sc.rebuild(doc)
    errs = result.get("featureErrors") or []
    wrong = []

    red = [e.get("feature_id") for e in errs]
    tested = expect["feats"]
    refused = [fid for fid in tested if fid in red]
    if refused:
        # A refusal is acceptable ONLY on the nearest arm, and only coded.
        bad = [fid for fid in refused if not _coded_refusal(result, fid)]
        if arm != "nearest":
            verdict = f"WRONG: {arm} refused {refused}: {[e.get('message') for e in errs]}"
        elif bad:
            verdict = (f"WRONG: refused without a repairable code: "
                       f"{[(e.get('feature_id'), e.get('code'), e.get('message')) for e in errs if e.get('feature_id') in bad]}")
        else:
            verdict = "refused (coded)"
        RESULTS.append((scenario, arm, verdict, ""))
        return verdict
    if errs:
        wrong.append(f"other red features {red}")

    for (fid, field, idx), (want_p, want_d) in expect["refs"].items():
        got = await bound(sc, features, fid, field, idx)
        if got is None:
            # nearest up-to: no body to query; the bodies below are the oracle
            if field == "upTo":
                continue
            wrong.append(f"{fid}.{field} bound nothing")
            continue
        if not (_close(got[0], want_p) and _parallel(got[1], want_d)):
            wrong.append(f"{fid}.{field}[{idx}] bound {[round(v, 3) for v in got[0]]} "
                         f"dir {[round(v, 3) for v in got[1]]}, want {want_p} dir {want_d}")

    mp = await sc.mass(doc)
    for bid, (vol, lo, hi) in expect["bodies"].items():
        b = mp.get(bid)
        if b is None:
            wrong.append(f"{bid} missing")
            continue
        if abs(b["volume"] - vol) > VOL_TOL:
            wrong.append(f"{bid} volume {b['volume']:.3f}, want {vol:.3f}")
        if b["counts"]["solids"] != 1 or not b.get("valid"):
            wrong.append(f"{bid} solids {b['counts']['solids']} valid {b.get('valid')}")
        if lo is not None:
            # the mesh box is conservative by a hair (bboxSource: mesh)
            if not (_close(b["bbox"]["min"], lo, 0.05) and _close(b["bbox"]["max"], hi, 0.05)):
                wrong.append(f"{bid} bbox {b['bbox']}, want {lo}..{hi}")
    verdict = "right" if not wrong else "WRONG: " + "; ".join(wrong)
    RESULTS.append((scenario, arm, verdict, ""))
    return verdict


async def three_arms(sc, scenario, authored_at, edit, expect, nearest_variants=None):
    """`authored_at` is the timeline as each feature under test was created,
    built feature by feature: a list of (features_so_far_with_nearest_picks,
    is_tool_feature). `edit` maps the authored timeline to the edited one.

    Returns {arm: verdict}."""
    # match: author each tool feature on the model as it was when it was made
    feats = []
    for f, tool in authored_at:
        feats = feats + [copy.deepcopy(f)]
        if tool:
            feats = await author_match(sc, feats)
    nearest = [copy.deepcopy(f) for f, _ in authored_at]
    for f in feats:
        for _field, _i, s in _sels(f):
            assert s["by"] == "match", (f["id"], s)
    created = await sc.rebuild(_doc(nearest))
    assert not created.get("featureErrors"), created.get("featureErrors")
    # the store stamps a press/pull up-to that built fine
    nearest = stamp_up_to_ok(nearest, created)
    feats = stamp_up_to_ok(feats, created)
    upgraded = apply_upgrades(nearest, created.get("selectorUpgrades"))
    # every tool pick must have been upgraded, or the arm would only re-run nearest
    left = [(f["id"], fl) for f in upgraded for fl, _i, s in _sels(f) if s["by"] == "nearest"]
    assert not left, f"{scenario}: a clean build left nearest picks un-upgraded: {left}"
    out = {}
    out["match"] = await judge(sc, scenario, "match", edit(feats), expect)
    out["upgraded"] = await judge(sc, scenario, "upgraded", edit(upgraded), expect)
    for name, variant in (nearest_variants or {"nearest": lambda fs: fs}).items():
        out[name] = await judge(sc, scenario + (f" [{name}]" if name != "nearest" else ""),
                                "nearest", edit(variant(nearest)), expect)
    return out


def _set_field(fid, **kw):
    def go(features):
        fs = copy.deepcopy(features)
        for f in fs:
            if f["id"] == fid:
                f.update(kw)
        return fs
    return go


def _seq(*edits):
    def go(features):
        for e in edits:
            features = e(features)
        return features
    return go


def _reorder(order):
    def go(features):
        by = {f["id"]: f for f in features}
        return [copy.deepcopy(by[i]) for i in order]
    return go


def _replace_point(fid, field, point):
    def go(features):
        fs = copy.deepcopy(features)
        for f in fs:
            if f["id"] == fid:
                f[field] = dict(f[field], point=list(point))
        return fs
    return go


# --- the plate everything starts from -----------------------------------------
# A 60 x 40 x 10 plate: x 0..60, y 0..40, z 0..10. Its sketch is centred at
# (30, 20), so widening it by w grows each side by w/2.

def plate(w=60):
    return [sk("s1", w, 40, 30, 20), ex("e1", "s1", 10)]


def box(x0, x1, y0, y1, z0, z1):
    return (x1 - x0) * (y1 - y0) * (z1 - z0), [x0, y0, z0], [x1, y1, z1]


# --- (a) TONIGHT --------------------------------------------------------------


async def scenario_tonight(sc):
    """The up-to target is the top of a short plate; that plate is then grown
    into a tall box. The stored click point ends up INSIDE the grown box, and
    the face nearest to it is a side wall (the field failure) or the box's own
    bottom (worse: that one builds, at the wrong height).

    (i) floating: body2 stands 5 above the plate (z 15..17), grown to z 15..43.
    (ii) touching: body2 sits on the plate (z 10..12), grown to z 10..38."""
    out = {}
    for label, z0 in (("floating", 15), ("touching", 10)):
        top = z0 + 2
        base = plate() + [sk("s2", 20, 40, 10, 20, z=z0), ex("e2", "s2", 2)]
        press = pp("pp", "body1", pick("face", [40, 20, 10], "body1"),
                   up=pick("face", [18.256, 20, top], "body2"))
        authored = [(f, False) for f in base] + [(press, True)]
        grown = z0 + 28
        expect = {
            "feats": ["pp"],
            "refs": {("pp", "face", None): ([30, 20, 10], [0, 0, 1]),
                     ("pp", "upTo", None): ([10, 20, grown], [0, 0, 1])},
            "bodies": {"body1": box(0, 60, 0, 40, 0, grown), "body2": box(0, 20, 0, 40, z0, grown)},
        }
        out[label] = await three_arms(
            sc, f"a-tonight {label}: target plate grown 2 -> 28", authored,
            _set_field("e2", distance=28), expect,
            nearest_variants={
                # the field click: 1.744 mm in from the wall that later wins
                "nearest": lambda fs: fs,
                # a click in the middle of the top: the grown box's own bottom wins
                "nearest-mid": _replace_point("pp", "upTo", [10, 20, top]),
            })
    return out


async def scenario_new_body(sc):
    """A NEW body whose volume grows to contain the up-to's stored click point,
    placed before the press/pull in the timeline, and separately after it.
    Neither the target face nor the pressed face moved: everything must bind
    exactly as it did."""
    out = {}
    base = plate() + [sk("s2", 20, 40, 10, 20, z=15), ex("e2", "s2", 2)]
    new = [sk("s3", 4, 4, 10, 20, z=16), ex("e3", "s3", 0.5)]  # z 16..16.5, below the click
    press = pp("pp", "body1", pick("face", [40, 20, 10], "body1"),
               up=pick("face", [10, 20, 17], "body2"))
    expect = {
        "feats": ["pp"],
        "refs": {("pp", "face", None): ([30, 20, 10], [0, 0, 1]),
                 ("pp", "upTo", None): ([10, 20, 17], [0, 0, 1])},
        "bodies": {"body1": box(0, 60, 0, 40, 0, 17), "body2": box(0, 20, 0, 40, 15, 17),
                   "body3": box(8, 12, 18, 22, 16, 22)},
    }
    before = [(f, False) for f in base + new] + [(press, True)]
    out["before"] = await three_arms(
        sc, "a-new body grown around the click, BEFORE the press/pull", before,
        _set_field("e3", distance=6), expect)
    after = [(f, False) for f in base] + [(press, True)] + [(f, False) for f in new]
    out["after"] = await three_arms(
        sc, "a-new body grown around the click, AFTER the press/pull", after,
        _set_field("e3", distance=6), expect)

    # Tonight's mechanism with a NEW body: the target plate grows (2 -> 6), so
    # its top leaves the stored click, and a new body grows until it contains
    # the click with its OWN side wall 1.744 mm from it, the nearest face of
    # every body (the target's bottom is 2 mm off, its top 4 mm). A nearest
    # pick that took that wall bound a face of a body the user never aimed at.
    new = [sk("s3", 31.744, 20, 24.128, 20, z=12), ex("e3", "s3", 2)]  # x 8.256..40, y 10..30, z 12..14
    grow = _seq(_set_field("e2", distance=6), _set_field("e3", distance=18))  # z 15..21 and 12..30
    expect = {
        "feats": ["pp"],
        "refs": {("pp", "face", None): ([30, 20, 10], [0, 0, 1]),
                 ("pp", "upTo", None): ([10, 20, 21], [0, 0, 1])},
        "bodies": {"body1": box(0, 60, 0, 40, 0, 21), "body2": box(0, 20, 0, 40, 15, 21),
                   "body3": box(8.256, 40, 10, 30, 12, 30)},
    }
    before = [(f, False) for f in base + new] + [(press, True)]
    out["wall, before"] = await three_arms(
        sc, "a-new body's own wall nearest the click (target grown), BEFORE", before, grow, expect)
    after = [(f, False) for f in base] + [(press, True)] + [(f, False) for f in new]
    out["wall, after"] = await three_arms(
        sc, "a-new body's own wall nearest the click (target grown), AFTER", after, grow, expect)
    return out


# --- a nearest up-to on a big curved face ------------------------------------


async def scenario_curved_target(sc):
    """Press the plate's +x wall up to the side of a R 200 cylinder standing
    5 mm off it. Nothing moves. An old document's click came off the DISPLAY
    mesh, whose chord sags inside a R 200 face (measured: ~0.2 mm at shipping
    quality, ~0.76 mm at the large-document tier; the deflection is relative,
    see builder._up_to_buried_tol), so the stored point
    sits that far inside the cylinder. It must bind exactly like a click on
    the surface, never be refused as 'the face has moved'."""
    cyl = [{"id": "s2", "type": "sketch", "plane": "XY",
            "entities": [{"type": "circle", "id": "s2c", "radius": 200, "x": 265, "y": 20}]},
           ex("e2", "s2", 10)]
    press = pp("pp", "body1", pick("face", [60, 20, 5], "body1"), up=pick("face", [65, 20, 5], "body2"))
    authored = [(f, False) for f in plate() + cyl] + [(press, True)]
    expect = {
        "feats": ["pp"],
        "refs": {("pp", "face", None): ([60, 20, 5], [1, 0, 0])},
        # the cylinder's mesh box is short of the exact one by the sag: volume only
        "bodies": {"body1": box(0, 65, 0, 40, 0, 10), "body2": (PI * 200 ** 2 * 10, None, None)},
    }
    return await three_arms(
        sc, "f-up to a R 200 cylinder, nothing moved", authored, lambda fs: fs, expect,
        nearest_variants={
            "nearest": lambda fs: fs,
            # 0.7 mm inside (the large-document tier's sag on R 200) and 1.5 mm
            # (what that tier gives a R 400 face); 0.5 mm flat refused both
            "nearest-sag": _replace_point("pp", "upTo", [65.7, 20, 5]),
            "nearest-sag-coarse": _replace_point("pp", "upTo", [66.5, 20, 5]),
        })


# --- an OLD document that is already red when it is opened -------------------


async def scenario_old_doc_already_red(sc):
    """An old document (click points) saved AFTER the neighbour was pushed 2 mm
    into the up-to's stored click. Its first build here is red (the nearest
    arm of 'c-up to ... 2 mm in'), so the nearest -> match upgrade never runs
    for it: a refused pick is never hardened. This pins the way out:
      * only the press/pull is red, coded, with the stored point as `at` (the
        timeline's Re-pick finds the selector by it), and the reply holds NO
        upgrade for it
      * Re-pick stores the new click the way pickFaceInteractive does
        (by:"nearest" + body); that build is clean and right, and its reply
        upgrades both picks to match
      * after the upgrade the up-to follows the neighbour when it moves again."""
    nb = [sk("s2", 20, 40, 110, 20), ex("e2", "s2", 10)]  # x 100..120
    mv = {"id": "mv", "type": "move", "dx": -39, "dy": 0, "dz": 0, "rx": 0, "ry": 0, "rz": 0,
          "bodies": ["body2"]}  # x 61..81
    stored = [63, 20, 5]
    feats = plate() + nb + [mv, pp("pp", "body1", pick("face", [60, 20, 5], "body1"),
                                   up=pick("face", stored, "body2"))]
    scen = "g-old doc opened already red (neighbour 2 mm in)"

    def fail(why):
        RESULTS.append((scen, "old-doc", "WRONG: " + why, ""))
        return "WRONG: " + why

    r = await sc.rebuild(_doc(feats))
    red = [e.get("feature_id") for e in (r.get("featureErrors") or [])]
    if red != ["pp"] or not _coded_refusal(r, "pp"):
        return fail(f"want only pp red and coded, got {r.get('featureErrors')}")
    ats = [d.get("at") for d in r.get("diagnostics") or []
           if d.get("feature_id") == "pp" and d.get("code") in REPAIRABLE]
    if stored not in ats:
        return fail(f"no repairable diagnostic carries the stored point as `at`: {ats}")
    if any(u.get("feature") == "pp" for u in r.get("selectorUpgrades") or ()):
        return fail(f"a refused pick was hardened: {r.get('selectorUpgrades')}")
    RESULTS.append((scen, "old-doc", "refused (coded)", "at = stored point, not upgraded"))

    # Re-pick: the user clicks the neighbour's near face where it is NOW (x 61)
    repicked = _replace_point("pp", "upTo", [61, 20, 5])(feats)
    expect = {
        "feats": ["pp"],
        "refs": {("pp", "face", None): ([60, 20, 5], [1, 0, 0])},
        "bodies": {"body1": box(0, 61, 0, 40, 0, 10), "body2": box(61, 81, 0, 40, 0, 10)},
    }
    v = await judge(sc, scen + ", after Re-pick", "repicked", repicked, expect)
    if v != "right":
        return v
    r = await sc.rebuild(_doc(repicked))
    upgraded = apply_upgrades(repicked, r.get("selectorUpgrades"))
    pp_f = next(f for f in upgraded if f["id"] == "pp")
    left = [fl for fl, _i, s in _sels(pp_f) if s["by"] != "match"]
    if left:
        return fail(f"the clean build after Re-pick did not upgrade {left}")
    # ...and the upgraded pick follows the neighbour 4 mm back out (x 65)
    expect = {
        "feats": ["pp"],
        "refs": {("pp", "face", None): ([60, 20, 5], [1, 0, 0]),
                 ("pp", "upTo", None): ([65, 20, 5], [1, 0, 0])},
        "bodies": {"body1": box(0, 65, 0, 40, 0, 10), "body2": box(65, 85, 0, 40, 0, 10)},
    }
    return await judge(sc, scen + ", upgraded, neighbour moved 4 out", "upgraded",
                       _set_field("mv", dx=-35)(upgraded), expect)


# --- (b) widen an upstream sketch rectangle -----------------------------------


async def scenario_widen(sc):
    """Press the +x wall out 3, round its top edge (r 2), chamfer its bottom
    edge (1); then widen the plate's sketch rectangle by 1, 2 and 4 mm."""
    out = {}
    authored = [(f, False) for f in plate()] + [
        (pp("pp", "body1", pick("face", [60, 20, 5], "body1"), distance=3), True),
        ({"id": "fl", "type": "fillet", "radius": 2,
          "edges": [pick("edge", [63, 20, 10], "body1")]}, True),
        ({"id": "ch", "type": "chamfer", "distance": 1,
          "edges": [pick("edge", [63, 20, 0], "body1")]}, True),
    ]
    for dw in (1, 2, 4):
        x1 = 63 + dw / 2
        vol = (63 + dw) * 40 * 10 - (1 - PI / 4) * 4 * 40 - 0.5 * 1 * 40
        expect = {
            "feats": ["pp", "fl", "ch"],
            "refs": {("pp", "face", None): ([60 + dw / 2, 20, 5], [1, 0, 0]),
                     ("fl", "edges", 0): ([x1, 20, 10], [0, 1, 0]),
                     ("ch", "edges", 0): ([x1, 20, 0], [0, 1, 0])},
            "bodies": {"body1": (vol, [-dw / 2, 0, 0], [x1, 40, 10])},
        }
        out[dw] = await three_arms(sc, f"b-widen the plate by {dw}", authored,
                                   _set_field("s1", entities=[dict(plate(60 + dw)[0]["entities"][0])]),
                                   expect)
    return out


# --- (c) a neighbour moved next to the pressed face ---------------------------


async def scenario_neighbour(sc):
    """A second box is moved so it touches (never overlaps) the pressed face.
    (i) a distance press/pull of the +x wall, with the move before it and
    after it in the timeline; (ii) a press/pull of the wall UP TO the
    neighbour's near face, then the neighbour moved 2 mm away and 2 mm in."""
    out = {}
    nb = [sk("s2", 20, 40, 110, 20), ex("e2", "s2", 10)]  # x 100..120

    def mv(dx):
        return {"id": "mv", "type": "move", "dx": dx, "dy": 0, "dz": 0, "rx": 0, "ry": 0, "rz": 0,
                "bodies": ["body2"]}

    press = pp("pp", "body1", pick("face", [60, 20, 5], "body1"), distance=3)
    expect = {
        "feats": ["pp"],
        "refs": {("pp", "face", None): ([60, 20, 5], [1, 0, 0])},
        "bodies": {"body1": box(0, 63, 0, 40, 0, 10), "body2": box(63, 83, 0, 40, 0, 10)},
    }
    # moved BEFORE the press/pull: the tool authors on the moved model
    authored = [(f, False) for f in plate() + nb + [mv(-37)]] + [(press, True)]
    out["move before"] = await three_arms(sc, "c-neighbour moved to touch, before the press/pull",
                                          authored, lambda fs: fs, expect)
    # moved AFTER: the press/pull was made with the neighbour far away
    authored = [(f, False) for f in plate() + nb] + [(press, True), (mv(-37), False)]
    out["move after"] = await three_arms(sc, "c-neighbour moved to touch, after the press/pull",
                                         authored, lambda fs: fs, expect)

    # (ii) up to the neighbour's near face (x = 63 once moved)
    up = pp("pp", "body1", pick("face", [60, 20, 5], "body1"), up=pick("face", [63, 20, 5], "body2"))
    authored = [(f, False) for f in plate() + nb + [mv(-37)]] + [(up, True)]
    for label, dx in (("2 mm away", -35), ("2 mm in", -39)):
        x = 120 + dx - 20
        expect = {
            "feats": ["pp"],
            "refs": {("pp", "face", None): ([60, 20, 5], [1, 0, 0]),
                     ("pp", "upTo", None): ([x, 20, 5], [1, 0, 0])},
            "bodies": {"body1": box(0, x, 0, 40, 0, 10), "body2": box(x, x + 20, 0, 40, 0, 10)},
        }
        out["up to, " + label] = await three_arms(
            sc, f"c-up to the neighbour's near face, neighbour moved {label}", authored,
            _set_field("mv", dx=dx), expect)
    return out


# --- (d) fillet + chamfer after a press/pull, then edit the distance ----------


async def scenario_blend_after_pp(sc):
    out = {}
    authored = [(f, False) for f in plate()] + [
        (pp("pp", "body1", pick("face", [60, 20, 5], "body1"), distance=3), True),
        ({"id": "fl", "type": "fillet", "radius": 2,
          "edges": [pick("edge", [63, 20, 10], "body1")]}, True),
        ({"id": "ch", "type": "chamfer", "distance": 1,
          "edges": [pick("edge", [63, 20, 0], "body1")]}, True),
    ]
    for d in (5, 1):
        x1 = 60 + d
        vol = x1 * 40 * 10 - (1 - PI / 4) * 4 * 40 - 0.5 * 1 * 40
        expect = {
            "feats": ["pp", "fl", "ch"],
            "refs": {("pp", "face", None): ([60, 20, 5], [1, 0, 0]),
                     ("fl", "edges", 0): ([x1, 20, 10], [0, 1, 0]),
                     ("ch", "edges", 0): ([x1, 20, 0], [0, 1, 0])},
            "bodies": {"body1": (vol, [0, 0, 0], [x1, 40, 10])},
        }
        out[d] = await three_arms(sc, f"d-fillet + chamfer, press/pull 3 -> {d}", authored,
                                  _set_field("pp", distance=d), expect)
    return out


# --- (e) up to a face of ANOTHER body, then grow that body --------------------


async def scenario_grow_target_body(sc):
    """Press the plate's top up to the UNDERSIDE of a floating body (z 15..17).
    (i) grow that body upward (2 -> 6): the underside stays at 15.
    (ii) grow it downward by moving its sketch plane from 15 to 13 (and 2 -> 4,
    so its top stays at 17): the underside moves to 13 and the click is buried."""
    out = {}
    base = plate() + [sk("s2", 20, 40, 10, 20, z=15), ex("e2", "s2", 2)]
    press = pp("pp", "body1", pick("face", [40, 20, 10], "body1"),
               up=pick("face", [10, 20, 15], "body2"))
    authored = [(f, False) for f in base] + [(press, True)]
    expect_up = {
        "feats": ["pp"],
        "refs": {("pp", "face", None): ([30, 20, 10], [0, 0, 1]),
                 ("pp", "upTo", None): ([10, 20, 15], [0, 0, -1])},
        "bodies": {"body1": box(0, 60, 0, 40, 0, 15), "body2": box(0, 20, 0, 40, 15, 21)},
    }
    out["grown up"] = await three_arms(sc, "e-up to another body's underside, body grown up", authored,
                                       _set_field("e2", distance=6), expect_up)
    expect_down = {
        "feats": ["pp"],
        "refs": {("pp", "face", None): ([30, 20, 10], [0, 0, 1]),
                 ("pp", "upTo", None): ([10, 20, 13], [0, 0, -1])},
        "bodies": {"body1": box(0, 60, 0, 40, 0, 13), "body2": box(0, 20, 0, 40, 13, 17)},
    }
    out["grown down"] = await three_arms(
        sc, "e-up to another body's underside, body grown down", authored,
        _seq(_set_field("s2", plane={"origin": [0, 0, 13], "normal": [0, 0, 1], "xdir": [1, 0, 0]}),
             _set_field("e2", distance=4)),
        expect_down)

    # (iii) the target body slides 30 mm sideways (a Move before the press/pull,
    # 0 -> 30). The underside is still at z 15, off to the side; the face now
    # nearest the stored click is the pressed face ITSELF, 5 mm below it, which
    # reads as "already level" and kept the plate as it was.
    mv = {"id": "mv", "type": "move", "dx": 0, "dy": 0, "dz": 0, "rx": 0, "ry": 0, "rz": 0,
          "bodies": ["body2"]}
    authored = [(f, False) for f in base + [mv]] + [(press, True)]
    expect_side = {
        "feats": ["pp"],
        "refs": {("pp", "face", None): ([30, 20, 10], [0, 0, 1]),
                 ("pp", "upTo", None): ([40, 20, 15], [0, 0, -1])},
        "bodies": {"body1": box(0, 60, 0, 40, 0, 15), "body2": box(30, 50, 0, 40, 15, 17)},
    }
    out["slid sideways"] = await three_arms(
        sc, "e-up to another body's underside, body slid 30 sideways", authored,
        _set_field("mv", dx=30), expect_side)
    return out


# --- (h) a FACE pick (not an up-to) on a target that moved past the click -----


async def scenario_face_pick_buried(sc):
    """A press/pull's own face pick, joined 2 mm, on the top of a floating box
    (z 15..17, x 0..20). The up-to guard never sees these: it only covers
    `upTo`. Field shape (round 3): after a Re-pick upstream, two face picks
    were clicked points buried in ANOTHER body, 6.75 mm off the side wall each
    bound, and both built on that wall with no warning.
      (i)   the box is grown 2 -> 28: the click is inside the box, and the face
            nearest it is the +x wall (1.744 mm) or, from the middle of the
            top, the box's bottom (2 mm). Either joins 2 mm onto the wrong face.
      (ii)  the box moves 3 mm along +x and grows 2 -> 30, while a separate
            body that never touches it grows until it holds the click. The
            click is now outside the box, inside the other body, and the box's
            -x wall is the clear nearest face (2 mm).
      (iii) the other body grows around the click while the top stays put: the
            click is still ON the face it was made on, and must bind it as
            before (every arm right, never refused).
    The nearest arm must be right or a coded refusal (judge), never a wall."""
    out = {}
    tall = box(0, 20, 0, 40, 15, 45)
    base = plate() + [sk("s2", 20, 40, 10, 20, z=15), ex("e2", "s2", 2)]
    press = pp("pp", "body2", pick("face", [18.256, 20, 17], "body2"), distance=2)
    authored = [(f, False) for f in base] + [(press, True)]
    expect = {
        "feats": ["pp"],
        "refs": {("pp", "face", None): ([10, 20, 43], [0, 0, 1])},
        "bodies": {"body1": box(0, 60, 0, 40, 0, 10), "body2": tall},
    }
    out["grown"] = await three_arms(
        sc, "h-face pick on a box grown past the click", authored,
        _set_field("e2", distance=28), expect,
        nearest_variants={
            "nearest": lambda fs: fs,
            "nearest-mid": _replace_point("pp", "face", [10, 20, 17]),
        })

    # (ii) the click ends up inside a DIFFERENT body
    other = [sk("s3", 12, 40, 16, 20, z=16), ex("e3", "s3", 0.5)]  # x 10..22, z 16..16.5
    press = pp("pp", "body2", pick("face", [21, 20, 17], "body2"), distance=2)
    base = plate() + [sk("s2", 20, 40, 30, 20, z=15), ex("e2", "s2", 2)]  # x 20..40
    authored = [(f, False) for f in base + other] + [(press, True)]
    moved = _seq(
        _set_field("s2", entities=[dict(sk("s2", 20, 40, 33, 20)["entities"][0])]),  # x 23..43
        _set_field("e2", distance=30),  # z 15..45
        _set_field("e3", distance=4))  # z 16..20, holds the click
    expect = {
        "feats": ["pp"],
        "refs": {("pp", "face", None): ([33, 20, 45], [0, 0, 1])},
        "bodies": {"body1": box(0, 60, 0, 40, 0, 10), "body2": box(23, 43, 0, 40, 15, 47),
                   "body3": box(10, 22, 0, 40, 16, 20)},
    }
    out["other body"] = await three_arms(
        sc, "h-face pick moved off, click inside ANOTHER body", authored, moved, expect)

    # (iii) still on its face: unaffected
    base = plate() + [sk("s2", 20, 40, 10, 20, z=15), ex("e2", "s2", 2)]
    other = [sk("s3", 4, 4, 10, 20, z=16), ex("e3", "s3", 0.5)]  # z 16..16.5, below the click
    press = pp("pp", "body2", pick("face", [10, 20, 17], "body2"), distance=2)
    expect = {
        "feats": ["pp"],
        "refs": {("pp", "face", None): ([10, 20, 17], [0, 0, 1])},
        "bodies": {"body1": box(0, 60, 0, 40, 0, 10), "body2": box(0, 20, 0, 40, 15, 19),
                   "body3": box(8, 12, 18, 22, 16, 22)},
    }
    authored = [(f, False) for f in base + other] + [(press, True)]
    got = await three_arms(sc, "h-face pick still on its face, other body grown around it",
                           authored, _set_field("e3", distance=6), expect)
    for arm, v in got.items():
        if v != "right":
            RESULTS.append(("h-face pick still on its face", arm,
                            f"WRONG: a pick still on its face must bind it, got {v}", ""))
    out["on face"] = got
    return out


# --- runner -------------------------------------------------------------------


async def main():
    _boot_pool()
    srv = await websockets.serve(handle, HOST, 0, max_size=64 * 1024 * 1024)
    port = srv.sockets[0].getsockname()[1]
    try:
        async with websockets.connect(f"ws://{HOST}:{port}?token={TOKEN}", max_size=64 * 1024 * 1024) as ws:
            sc = Sidecar(ws)
            only = sys.argv[1:]  # optional: run only scenarios whose name holds one of these
            for fn in (scenario_tonight, scenario_new_body, scenario_widen, scenario_neighbour,
                       scenario_blend_after_pp, scenario_grow_target_body, scenario_curved_target,
                       scenario_old_doc_already_red, scenario_face_pick_buried):
                if only and not any(o in fn.__name__ for o in only):
                    continue
                await fn(sc)
    finally:
        srv.close()
        await srv.wait_closed()
        server._kill_pool(server._pool)
        server._pool = None

    print()
    width = max(len(s) for s, *_ in RESULTS)
    for scen, arm, verdict, _ in RESULTS:
        print(f"  {scen:<{width}}  {arm:<9} {verdict}")
    bad = [(s, a, v) for s, a, v, _ in RESULTS if v.startswith("WRONG")]
    right = sum(1 for *_x, v, _ in RESULTS if v == "right")
    coded = sum(1 for *_x, v, _ in RESULTS if v == "refused (coded)")
    print(f"\n  {len(RESULTS)} runs: {right} right, {coded} refused (coded), {len(bad)} WRONG")
    if bad:
        print("FAIL")
        return 1
    print("ALL PASS")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
