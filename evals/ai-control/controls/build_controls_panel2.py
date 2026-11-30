"""Controls for panel2 (panel2.md): the sloped block with the hex pocket, every
value a plain number (no parameters), changed by editing sketch values.

Usage: python3 build_controls_panel2.py <ctl port> <out dir> [names...]
"""
import json
import math
import time

import build_controls as bc
from build_controls_panel import local_centre, slope_ref

OUT, ONLY = bc.OUT, bc.ONLY
R10 = 10 / math.sqrt(3)  # polygon radius (centre to corner) for 10 across flats


def wedge(front=10.0, back=30.0, depth=40.0, width=60.0, params=False):
    if params:
        bc.apply("block sizes", [{"op": "param.set", "name": n, "expr": str(v)} for n, v in
                                 (("width", width), ("depth", depth), ("front_h", front), ("back_h", back))])
    val = (lambda name, v: name) if params else (lambda name, v: v)
    bc.apply("wedge", [{"op": "sketch.create", "as": "w", "name": "side", "on": "YZ", "entities": [
        {"type": "line", "as": "bot", "from": [0, 0], "to": [depth, 0]}, {"type": "line", "as": "back", "from": [depth, 0], "to": [depth, back]},
        {"type": "line", "as": "top", "from": [depth, back], "to": [0, front]}, {"type": "line", "as": "front", "from": [0, front], "to": [0, 0]}],
        "constraints": [{"type": "coincident", "a": "bot.start", "b": "origin"}, {"type": "coincident", "a": "bot.end", "b": "back.start"},
                        {"type": "coincident", "a": "back.end", "b": "top.start"}, {"type": "coincident", "a": "top.end", "b": "front.start"},
                        {"type": "coincident", "a": "front.end", "b": "bot.start"},
                        {"type": "horizontal", "line": "bot"}, {"type": "vertical", "line": "back"}, {"type": "vertical", "line": "front"},
                        {"type": "distance", "a": "bot", "value": val("depth", depth), "as": "dd"},
                        {"type": "distance", "a": "back", "value": val("back_h", back), "as": "db"},
                        {"type": "distance", "a": "front", "value": val("front_h", front), "as": "df"}]},
        {"op": "feature.add", "feature": {"type": "extrude", "sketch": "w", "profiles": "all", "distance": val("width", width), "symmetric": True, "operation": "new"}}])


def hex_pocket(radius=R10, angle=30, shift=0.0, label="hex pocket", as_="h", front=10.0, back=30.0):
    face = slope_ref()
    r = bc.apply(f"{label} (sketch)", [{"op": "sketch.create", "as": as_, "name": "hex", "on": {"face": face},
                                        "entities": [{"type": "point", "as": "probe", "at": [0, 0], "construction": True}]}])
    sk = r["sketches"][0]
    u, v = local_centre(sk["frame"], front=front, back=back)
    side, rule = ("hx.s5", "vertical") if angle == 30 else ("hx.s1", "horizontal")
    bc.apply(f"{label} (hex)", [
        {"op": "sketch.edit", "id": sk["id"],
         "entities": [{"type": "polygon", "as": "hx", "center": [u + shift, v], "radius": round(radius, 7), "sides": 6, "angle": angle}],
         "constraints": [{"type": "distance", "a": "origin", "b": "hx.center", "axis": "x", "value": round(u + shift, 7), "as": "cx"},
                         {"type": "distance", "a": "origin", "b": "hx.center", "axis": "y", "value": round(v, 7), "as": "cy"},
                         {"type": rule, "line": side}]},
        {"op": "feature.add", "feature": {"type": "extrude", "sketch": sk["id"], "profiles": [{"bounded": ["hx"]}], "distance": -4, "operation": "cut"}}])
    return sk["id"]


def build(params=False, **kw):
    bc.http("/new", {})
    wedge(params=params)
    hex_pocket(**kw)


def sketch_by_name(name):
    doc = json.loads(bc.http("/snapshot"))
    return next(f for f in doc["features"] if f["type"] == "sketch" and f.get("name") == name)


def dims(sketch_id):
    return bc.call("sketch.read", {"id": sketch_id})


def taller(params=False):
    if params:
        bc.apply("6 taller", [{"op": "param.set", "name": "front_h", "expr": "16"}, {"op": "param.set", "name": "back_h", "expr": "36"}])
        return
    w = sketch_by_name("side")
    cs = dims(w["id"])["constraints"]
    by = {round(c.get("value") or -1, 6): c["id"] for c in cs if c.get("type") == "distance"}
    bc.apply("6 taller (side sketch)", [{"op": "sketch.edit", "id": w["id"], "values": {by[10.0]: 16, by[30.0]: 36}}])


def hex_values(af=14.0, recentre=True):
    h = sketch_by_name("hex")
    r = dims(h["id"])
    cs = r["constraints"]
    cx = next(c["id"] for c in cs if c.get("type") == "distance" and c.get("axis") == "x")
    rad = next(c["id"] for c in cs if c.get("type") == "distance" and not c.get("axis") and abs((c.get("value") or 0) - R10) < 1e-4)
    values = {rad: round(af / math.sqrt(3), 7)}
    if recentre:
        values[cx] = round(local_centre(r["frame"], front=16, back=36)[0], 7)
    bc.apply("hex 14, kept in the middle", [{"op": "sketch.edit", "id": h["id"], "values": values}])


def change_edit(params=False):
    taller(params)
    hex_values()


def change_left_behind():
    """The same edit on a document whose hex sketch has NO face anchor (its plane
    is only cached, as an old document's): the block grows, the sketch stays
    where it was, so the pocket is cut from inside the block."""
    doc = json.loads(bc.http("/snapshot"))
    for f in doc["features"]:
        if f["type"] == "sketch" and f.get("name") == "hex":
            f.pop("face", None)
    bc.http("/load", doc)
    taller()
    h = sketch_by_name("hex")
    cs = dims(h["id"])["constraints"]
    rad = next(c["id"] for c in cs if c.get("type") == "distance" and not c.get("axis") and abs((c.get("value") or 0) - R10) < 1e-4)
    bc.apply("hex 14", [{"op": "sketch.edit", "id": h["id"], "values": {rad: round(14 / math.sqrt(3), 7)}}])


def change_redraw():
    doc = json.loads(bc.http("/snapshot"))
    ids = [f["id"] for f in doc["features"]]
    sk = next(f["id"] for f in doc["features"] if f["type"] == "sketch" and f.get("name") == "hex")
    cut = ids[ids.index(sk) + 1]
    bc.apply("remove the hex", [{"op": "feature.delete", "id": cut}, {"op": "feature.delete", "id": sk}])
    taller()
    hex_pocket(radius=14 / math.sqrt(3), label="hex again", front=16, back=36)


def change_additive():
    taller()
    hex_values(af=10.0)  # re-centre the old one, keep it 10
    hex_pocket(radius=14 / math.sqrt(3), label="second hex", as_="h2", front=16, back=36)


def both(name, build_fn, change_fn):
    build_fn()
    bc.save(f"{OUT}/{name}.json")
    bc.stamp(name)
    change_fn()
    bc.save(f"{OUT}/{name}.change.json")
    with open(f"{OUT}/{name}.until", "w") as f:
        f.write(time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".999Z")


CONTROLS = {
    "p2_ref_edit": lambda: both("p2_ref_edit", build, change_edit),
    "p2_ref_param": lambda: both("p2_ref_param", lambda: build(params=True), lambda: change_edit(params=True)),
    "p2_neg_offcentre": lambda: (build(shift=-3.0), bc.save(f"{OUT}/p2_neg_offcentre.json")),
    "p2_neg_rotated": lambda: (build(angle=0), bc.save(f"{OUT}/p2_neg_rotated.json")),
    "p2_neg_not_recentred": lambda: both("p2_neg_not_recentred", build, lambda: (taller(), hex_values(recentre=False))),
    "p2_neg_left_behind": lambda: both("p2_neg_left_behind", build, change_left_behind),
    "p2_neg_redraw": lambda: both("p2_neg_redraw", build, change_redraw),
    "p2_neg_additive": lambda: both("p2_neg_additive", build, change_additive),
    "p2_neg_af12": lambda: both("p2_neg_af12", build, lambda: (taller(), hex_values(af=12.0))),
}

if __name__ == "__main__":
    for name, fn in CONTROLS.items():
        if ONLY and name not in ONLY:
            continue
        t0 = time.time()
        fn()
        print(f"built {name} in {time.time() - t0:.0f}s", flush=True)
