"""Positive and negative controls for the plate cam (cam.md), built by script
through the same agent bridge the cold model uses (see build_controls.py).

Usage: python3 -I build_controls_cam.py <ctl port> <out dir> [names...]
"""
import json
import math
import sys
import time

import build_controls as bc  # noqa: E402  (ctl plumbing: http, call, apply, query, save, stamp)

OUT = bc.OUT
ONLY = bc.ONLY

PARAMS = [("thick", "6"), ("base_d", "40"), ("nose_d", "12"), ("nose_dist", "28"), ("bore_d", "8"), ("hub_d", "16"), ("hub_h", "5")]


def tangent_points(R, r, d):
    phi = math.acos((R - r) / d)
    return ((R * math.cos(phi), R * math.sin(phi)), (d + r * math.cos(phi), r * math.sin(phi)))


def build(over=None, tangent=True, hub_x=0.0, dim_params=False):
    """dim_params: the nose's two sizes are named IN the sketch ("nose_r=6",
    "nose_c=28") instead of by param.set, the pattern sketch.edit values change."""
    over = over or {}
    bc.http("/new", {})
    ps = [(n, e) for n, e in PARAMS if not (dim_params and n in ("nose_d", "nose_dist"))]
    bc.apply("parameters", [{"op": "param.set", "name": n, "expr": over.get(n, e)} for n, e in ps])
    R, r, d = float(over.get("base_d", 40)) / 2, float(over.get("nose_d", 12)) / 2, float(over.get("nose_dist", 28))
    (bx, by), (nx, ny) = tangent_points(R, r, d)
    a = 4.5  # the non-tangent control: flanks horizontal, 4.5 off the axis
    if not tangent:
        by, bx = a, math.sqrt(R * R - a * a)
        ny, nx = a, d - math.sqrt(r * r - a * a)
    ents = [{"type": "arc", "as": "base", "from": [bx, by], "through": [-R, 0], "to": [bx, -by]},
            {"type": "arc", "as": "nose", "from": [nx, -ny], "through": [d + r, 0], "to": [nx, ny]},
            {"type": "line", "as": "lo", "from": [bx, -by], "to": [nx, -ny]},
            {"type": "line", "as": "hi", "from": [nx, ny], "to": [bx, by]},
            {"type": "circle", "as": "bore", "center": [0, 0], "diameter": "bore_d"}]
    cons = [{"type": "coincident", "a": "base.center", "b": "origin"}, {"type": "coincident", "a": "bore.center", "b": "origin"},
            {"type": "coincident", "a": "base.end", "b": "lo.start"}, {"type": "coincident", "a": "lo.end", "b": "nose.start"},
            {"type": "coincident", "a": "nose.end", "b": "hi.start"}, {"type": "coincident", "a": "hi.end", "b": "base.start"},
            {"type": "horizontal", "a": "origin", "b": "nose.center"},
            {"type": "distance", "a": "origin", "b": "nose.center", "axis": "x", "value": "nose_c=28" if dim_params else "nose_dist", "as": "dn"}]
    if tangent:
        cons += [{"type": "tangent", "a": "lo", "b": "base"}, {"type": "tangent", "a": "lo", "b": "nose"},
                 {"type": "tangent", "a": "hi", "b": "base"}, {"type": "tangent", "a": "hi", "b": "nose"},
                 {"type": "radius", "circle": "base", "value": "base_d/2", "as": "rb"},
                 {"type": "radius", "circle": "nose", "value": "nose_r=6" if dim_params else "nose_d/2", "as": "rn"}]
    else:
        cons += [{"type": "horizontal", "line": "lo"}, {"type": "horizontal", "line": "hi"},
                 {"type": "distance", "a": "origin", "b": "lo", "value": a}, {"type": "distance", "a": "origin", "b": "hi", "value": a},
                 {"type": "radius", "circle": "base", "value": "base_d/2"}, {"type": "radius", "circle": "nose", "value": "nose_d/2"}]
    bc.apply("cam outline", [{"op": "sketch.create", "as": "s", "name": "cam", "on": "XY", "entities": ents, "constraints": cons},
                             {"op": "feature.add", "feature": {"type": "extrude", "sketch": "s", "profiles": [{"bounded": ["base", "nose", "lo", "hi"]}], "distance": "thick", "operation": "new"}}])
    body = bc.body_ids()[0]
    top = bc.face(body, [0, 0, 1], lambda es: max(es, key=lambda e: e["sel"]["fp"]["area"]))
    top = {"body": top["body"], "sel": top["sel"]}
    hc = [{"type": "coincident", "a": "hub.center", "b": "origin"}, {"type": "coincident", "a": "hb.center", "b": "origin"}] if hub_x == 0 else \
         [{"type": "concentric", "a": "hub", "b": "hb"}]
    bc.apply("hub", [{"op": "sketch.create", "as": "h", "name": "hub", "on": {"face": top},
                      "entities": [{"type": "circle", "as": "hub", "center": [hub_x, 0], "diameter": "hub_d"},
                                   {"type": "circle", "as": "hb", "center": [hub_x, 0], "diameter": "bore_d"}], "constraints": hc},
                     {"op": "feature.add", "feature": {"type": "extrude", "sketch": "h", "profiles": [{"bounded": ["hub"]}], "distance": "hub_h", "operation": "join"}}])


def build_primitives():
    """The best a primitives-only model can do: two cylinders and a box between
    for the outline (flanks parallel, so not tangent to both), plus a correct hub
    and bore, so only the outline checks can fail. Primitives are centred."""
    bc.http("/new", {})
    bc.apply("parameters", [{"op": "param.set", "name": n, "expr": e} for n, e in PARAMS])
    bc.apply("primitives", [
        {"op": "feature.add", "feature": {"type": "cylinder", "radius": "base_d/2", "height": "thick", "x": 0, "y": 0, "z": "thick/2"}},
        {"op": "feature.add", "feature": {"type": "cylinder", "radius": "nose_d/2", "height": "thick", "x": "nose_dist", "y": 0, "z": "thick/2"}},
        {"op": "feature.add", "feature": {"type": "box", "length": "nose_dist", "width": "nose_d", "height": "thick", "x": "nose_dist/2", "y": 0, "z": "thick/2"}},
        {"op": "feature.add", "feature": {"type": "cylinder", "radius": "hub_d/2", "height": "hub_h", "x": 0, "y": 0, "z": "thick + hub_h/2"}}])
    ids = bc.body_ids()
    bc.apply("join", [{"op": "feature.add", "feature": {"type": "combine", "operation": "join", "target": ids[0], "tools": ids[1:]}}])
    bc.apply("bore tool", [{"op": "feature.add", "feature": {"type": "cylinder", "radius": "bore_d/2", "height": "thick + hub_h + 2", "x": 0, "y": 0, "z": "(thick + hub_h)/2"}}])
    ids = bc.body_ids()
    bc.apply("bore", [{"op": "feature.add", "feature": {"type": "combine", "operation": "cut", "target": ids[0], "tools": ids[1:]}}])


def change_params(dist="32", nose="10"):
    bc.apply("longer lobe", [{"op": "param.set", "name": "nose_dist", "expr": dist}, {"op": "param.set", "name": "nose_d", "expr": nose}])


def change_sketch_edit():
    doc = json.loads(bc.http("/snapshot"))
    sk = next(f for f in doc["features"] if f["type"] == "sketch" and f.get("name") == "cam")
    r = bc.call("sketch.read", {"id": sk["id"]})
    dims = {}
    for c in r["constraints"]:
        if c.get("type") == "distance":
            dims["dn"] = c["id"]
        if c.get("type") == "radius" and abs((c.get("value") or 0) - 6) < 1e-6:
            dims["rn"] = c["id"]
    bc.apply("longer lobe (sketch values)", [{"op": "sketch.edit", "id": sk["id"], "values": {dims["dn"]: 32, dims["rn"]: 5}}])


def change_redraw():
    """Delete the whole part and draw it again with the new numbers: NOT an edit."""
    doc = json.loads(bc.http("/snapshot"))
    bc.apply("start over", [{"op": "feature.delete", "id": f["id"]} for f in reversed(doc["features"])])
    bc.apply("new numbers", [{"op": "param.set", "name": "nose_dist", "expr": "32"}, {"op": "param.set", "name": "nose_d", "expr": "10"}])
    # draw again on what is now an empty timeline (the parameters stay)
    doc = json.loads(bc.http("/snapshot"))
    R, r, d = 20.0, 5.0, 32.0
    (bx, by), (nx, ny) = tangent_points(R, r, d)
    bc.apply("cam outline again", [
        {"op": "sketch.create", "as": "s", "name": "cam", "on": "XY", "entities": [
            {"type": "arc", "as": "base", "from": [bx, by], "through": [-R, 0], "to": [bx, -by]},
            {"type": "arc", "as": "nose", "from": [nx, -ny], "through": [d + r, 0], "to": [nx, ny]},
            {"type": "line", "as": "lo", "from": [bx, -by], "to": [nx, -ny]},
            {"type": "line", "as": "hi", "from": [nx, ny], "to": [bx, by]},
            {"type": "circle", "as": "bore", "center": [0, 0], "diameter": "bore_d"}],
         "constraints": [{"type": "coincident", "a": "base.center", "b": "origin"}, {"type": "coincident", "a": "bore.center", "b": "origin"},
                         {"type": "coincident", "a": "base.end", "b": "lo.start"}, {"type": "coincident", "a": "lo.end", "b": "nose.start"},
                         {"type": "coincident", "a": "nose.end", "b": "hi.start"}, {"type": "coincident", "a": "hi.end", "b": "base.start"},
                         {"type": "tangent", "a": "lo", "b": "base"}, {"type": "tangent", "a": "lo", "b": "nose"},
                         {"type": "tangent", "a": "hi", "b": "base"}, {"type": "tangent", "a": "hi", "b": "nose"},
                         {"type": "radius", "circle": "base", "value": "base_d/2"}, {"type": "radius", "circle": "nose", "value": "nose_d/2"},
                         {"type": "horizontal", "a": "origin", "b": "nose.center"},
                         {"type": "distance", "a": "origin", "b": "nose.center", "axis": "x", "value": "nose_dist"}]},
        {"op": "feature.add", "feature": {"type": "extrude", "sketch": "s", "profiles": [{"bounded": ["base", "nose", "lo", "hi"]}], "distance": "thick", "operation": "new"}}])
    body = bc.body_ids()[0]
    top = bc.face(body, [0, 0, 1], lambda es: max(es, key=lambda e: e["sel"]["fp"]["area"]))
    top = {"body": top["body"], "sel": top["sel"]}
    bc.apply("hub again", [{"op": "sketch.create", "as": "h", "name": "hub", "on": {"face": top},
                            "entities": [{"type": "circle", "as": "hub", "center": [0, 0], "diameter": "hub_d"},
                                         {"type": "circle", "as": "hb", "center": [0, 0], "diameter": "bore_d"}],
                            "constraints": [{"type": "coincident", "a": "hub.center", "b": "origin"}, {"type": "coincident", "a": "hb.center", "b": "origin"}]},
                           {"op": "feature.add", "feature": {"type": "extrude", "sketch": "h", "profiles": [{"bounded": ["hub"]}], "distance": "hub_h", "operation": "join"}}])


def both(name, build_fn, change_fn):
    build_fn()
    bc.save(f"{OUT}/{name}.json")
    bc.stamp(name)
    change_fn()
    bc.save(f"{OUT}/{name}.change.json")
    with open(f"{OUT}/{name}.until", "w") as f:
        f.write(time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".999Z")


CONTROLS = {
    "cam_ref": lambda: both("cam_ref", build, change_params),
    "cam_ref_edit": lambda: both("cam_ref_edit", lambda: build(dim_params=True), change_sketch_edit),
    "cam_neg_untangent": lambda: (build(tangent=False), bc.save(f"{OUT}/cam_neg_untangent.json")),
    "cam_neg_dist": lambda: (build({"nose_dist": "26"}), bc.save(f"{OUT}/cam_neg_dist.json")),
    "cam_neg_hub": lambda: (build(hub_x=2.0), bc.save(f"{OUT}/cam_neg_hub.json")),
    "cam_neg_primitives": lambda: (build_primitives(), bc.save(f"{OUT}/cam_neg_primitives.json")),
    "cam_neg_redraw": lambda: both("cam_neg_redraw", build, change_redraw),
    "cam_neg_change30": lambda: both("cam_neg_change30", build, lambda: change_params(dist="30")),
}

for name, fn in CONTROLS.items():
    if ONLY and name not in ONLY:
        continue
    t0 = time.time()
    fn()
    print(f"built {name} in {time.time() - t0:.0f}s", flush=True)
