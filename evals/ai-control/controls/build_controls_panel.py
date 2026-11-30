"""Positive and negative controls for the sloped panel block (panel.md), built
by script through the same agent bridge the cold model uses.

Usage: python3 build_controls_panel.py <ctl port> <out dir> [names...]
"""
import json
import math
import time

import build_controls as bc  # ctl plumbing: http, call, apply, query, save, stamp

OUT, ONLY = bc.OUT, bc.ONLY
PARAMS = [("width", "60"), ("depth", "40"), ("front_h", "10"), ("back_h", "30"), ("hex_af", "10"), ("pocket_d", "4")]
SQ3 = 1.7320508


def wedge(over):
    bc.apply("parameters", [{"op": "param.set", "name": n, "expr": over.get(n, e)} for n, e in PARAMS])
    bc.apply("wedge", [{"op": "sketch.create", "as": "w", "name": "side", "on": "YZ", "entities": [
        {"type": "line", "as": "bot", "from": [0, 0], "to": [40, 0]}, {"type": "line", "as": "back", "from": [40, 0], "to": [40, 30]},
        {"type": "line", "as": "top", "from": [40, 30], "to": [0, 10]}, {"type": "line", "as": "front", "from": [0, 10], "to": [0, 0]}],
        "constraints": [{"type": "coincident", "a": "bot.start", "b": "origin"}, {"type": "coincident", "a": "bot.end", "b": "back.start"},
                        {"type": "coincident", "a": "back.end", "b": "top.start"}, {"type": "coincident", "a": "top.end", "b": "front.start"},
                        {"type": "coincident", "a": "front.end", "b": "bot.start"},
                        {"type": "horizontal", "line": "bot"}, {"type": "vertical", "line": "back"}, {"type": "vertical", "line": "front"},
                        {"type": "distance", "a": "bot", "value": "depth"}, {"type": "distance", "a": "back", "value": "back_h"},
                        {"type": "distance", "a": "front", "value": "front_h"}]},
        {"op": "feature.add", "feature": {"type": "extrude", "sketch": "w", "profiles": "all", "distance": "width", "symmetric": True, "operation": "new"}}])


def slope_ref():
    body = bc.body_ids()[0]
    es = bc.query([{"kind": "face", "body": body, "sel": {"by": "all"}}])[0]["entities"]
    s = [e for e in es if e["sel"]["fp"].get("surface") == "plane" and abs(e["sel"]["fp"]["normal"][1]) > 0.1 and abs(e["sel"]["fp"]["normal"][2]) > 0.1]
    s = max(s, key=lambda e: e["sel"]["fp"]["area"])
    return {"body": s["body"], "sel": s["sel"]}


def local_centre(frame, depth=40.0, front=10.0, back=30.0):
    c = (0.0, depth / 2, (front + back) / 2)
    o = frame["origin"]
    d = [c[i] - o[i] for i in range(3)]
    return (sum(d[i] * frame["xdir"][i] for i in range(3)), sum(d[i] * frame["ydir"][i] for i in range(3)))


def hex_on_face(af="hex_af", angle=30, shift=0.0, radius_named=False, label="hex pocket", as_="h"):
    face = slope_ref()
    # place it once to learn the face frame, then put its centre at the slope's centre
    r = bc.apply(f"{label} (sketch)", [{"op": "sketch.create", "as": as_, "name": "hex", "on": {"face": face},
                                        "entities": [{"type": "point", "as": "probe", "at": [0, 0], "construction": True}]}])
    sk = r["sketches"][0]
    u, v = local_centre(sk["frame"])
    radius = "hex_r=5.7735027" if radius_named else f"{af}/{SQ3}"
    side = "hx.s5" if angle == 30 else "hx.s1"  # the side that is vertical (30) / horizontal (0) in the sketch
    rule = "vertical" if angle == 30 else "horizontal"
    bc.apply(f"{label} (hex)", [
        {"op": "sketch.edit", "id": sk["id"],
         "entities": [{"type": "polygon", "as": "hx", "center": [u + shift, v], "radius": radius, "sides": 6, "angle": angle}],
         "constraints": [{"type": "distance", "a": "origin", "b": "hx.center", "axis": "x", "value": round(u + shift, 7)},
                         {"type": "distance", "a": "origin", "b": "hx.center", "axis": "y", "value": round(v, 7)},
                         {"type": rule, "line": side}]},
        {"op": "feature.add", "feature": {"type": "extrude", "sketch": sk["id"], "profiles": [{"bounded": ["hx"]}], "distance": "-pocket_d", "operation": "cut"}}])
    return sk["id"]


def hex_on_world_plane():
    """The naive way around the face: a hex on XY under the slope's centre, cut
    straight up into the slope (walls vertical, not square to it)."""
    bc.apply("hex from below", [
        {"op": "sketch.create", "as": "h", "name": "hex", "on": "XY",
         "entities": [{"type": "polygon", "as": "hx", "center": [0, 20], "radius": f"hex_af/{SQ3}", "sides": 6, "angle": 0}],
         "constraints": [{"type": "distance", "a": "origin", "b": "hx.center", "axis": "x", "value": 0},
                         {"type": "distance", "a": "origin", "b": "hx.center", "axis": "y", "value": 20},
                         {"type": "horizontal", "line": "hx.s1"}]},
        {"op": "feature.add", "feature": {"type": "extrude", "sketch": "h", "profiles": [{"bounded": ["hx"]}], "distance": 30, "startOffset": 16, "operation": "cut"}}])


def build(over=None, **hexargs):
    bc.http("/new", {})
    wedge(over or {})
    if hexargs.pop("world", False):
        hex_on_world_plane()
    else:
        hex_on_face(**hexargs)


def change_param(af="14"):
    bc.apply("bigger hex", [{"op": "param.set", "name": "hex_af", "expr": af}])


def change_sketch_edit():
    doc = json.loads(bc.http("/snapshot"))
    sk = next(f for f in doc["features"] if f["type"] == "sketch" and f.get("name") == "hex")
    r = bc.call("sketch.read", {"id": sk["id"]})
    # the polygon's held radius (centre to v0) is a p2p distance named hex_r
    rid = next(c["id"] for c in r["constraints"] if (c.get("drivenBy") or {}).get("parameter") == "hex_r")
    bc.apply("bigger hex (sketch value)", [{"op": "sketch.edit", "id": sk["id"], "values": {rid: round(14 / math.sqrt(3), 7)}}])


def change_redraw():
    doc = json.loads(bc.http("/snapshot"))
    ids = [f["id"] for f in doc["features"]]
    sk = next(f["id"] for f in doc["features"] if f["type"] == "sketch" and f.get("name") == "hex")
    cut = ids[ids.index(sk) + 1]
    bc.apply("remove the hex", [{"op": "feature.delete", "id": cut}, {"op": "feature.delete", "id": sk}, {"op": "param.set", "name": "hex_af", "expr": "14"}])
    hex_on_face(label="hex again")


def change_additive():
    """A second, bigger pocket over the first, the first left in place: the same
    geometry as an edit, but not an edit."""
    bc.apply("bigger hex size", [{"op": "param.set", "name": "hex_af2", "expr": "14"}])
    hex_on_face(af="hex_af2", label="second hex", as_="h2")


def both(name, build_fn, change_fn):
    build_fn()
    bc.save(f"{OUT}/{name}.json")
    bc.stamp(name)
    change_fn()
    bc.save(f"{OUT}/{name}.change.json")
    with open(f"{OUT}/{name}.until", "w") as f:
        f.write(time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".999Z")


CONTROLS = {
    "panel_ref": lambda: both("panel_ref", build, change_param),
    "panel_ref_edit": lambda: both("panel_ref_edit", lambda: build(radius_named=True), change_sketch_edit),
    "panel_neg_offcentre": lambda: (build(shift=-3.0), bc.save(f"{OUT}/panel_neg_offcentre.json")),
    "panel_neg_rotated": lambda: (build(angle=0), bc.save(f"{OUT}/panel_neg_rotated.json")),
    "panel_neg_af12": lambda: (build({"hex_af": "12"}), bc.save(f"{OUT}/panel_neg_af12.json")),
    "panel_neg_shallow": lambda: (build({"pocket_d": "3"}), bc.save(f"{OUT}/panel_neg_shallow.json")),
    "panel_neg_worldplane": lambda: (build(world=True), bc.save(f"{OUT}/panel_neg_worldplane.json")),
    "panel_neg_redraw": lambda: both("panel_neg_redraw", build, change_redraw),
    "panel_neg_additive": lambda: both("panel_neg_additive", build, change_additive),
    "panel_neg_change12": lambda: both("panel_neg_change12", build, lambda: change_param("12")),
}

if __name__ == "__main__":
    for name, fn in CONTROLS.items():
        if ONLY and name not in ONLY:
            continue
        t0 = time.time()
        fn()
        print(f"built {name} in {time.time() - t0:.0f}s", flush=True)
