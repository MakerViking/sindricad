"""Build the checker's positive and negative control documents by script, through
the SAME agent bridge the cold model uses (the harness control endpoint calls
window.__sindri.agent.call; approvals are clicked on the real chip by cold_app).

Usage: python3 -I build_controls.py <ctl port> <out dir> [names...]
Each control writes <out>/<name>.json (build phase) and, for change controls,
<out>/<name>.change.json plus <out>/<name>.since (the change phase's start, for
the checker's call-log edit check). Default: every control.
"""
import json
import sys
import time
import urllib.request

CTL = int(sys.argv[1])
OUT = sys.argv[2]
ONLY = sys.argv[3:]


def http(path, body=None):
    req = urllib.request.Request(f"http://127.0.0.1:{CTL}{path}", data=None if body is None else json.dumps(body).encode(), method="POST" if body is not None else "GET")
    with urllib.request.urlopen(req, timeout=600) as r:
        return r.read().decode()


def call(tool, args):
    r = json.loads(http("/call", {"tool": tool, "args": args}))
    if not r.get("ok") and r.get("error", {}).get("code") == "approvalRequired":
        aid = r["error"]["details"]["approvalId"]
        while True:
            r = json.loads(http("/call", {"tool": "approval.wait", "args": {"id": aid}}))
            if r.get("ok") or r.get("error", {}).get("code") != "approvalPending":
                break
    if not r.get("ok"):
        raise RuntimeError(f"{tool}: {json.dumps(r)[:800]}")
    return r["result"]


def apply(label, ops):
    return call("doc.apply", {"label": label, "ops": ops})


def query(items):
    return call("geom.query", {"items": items})["results"]


def body_ids():
    return [b["id"] for b in call("geom.measure", {})["bodies"]]


def save(path):
    call("doc.save", {})
    with open(path, "w") as f:
        f.write(http("/snapshot"))


def face(body, normal, pick):
    ents = query([{"kind": "face", "body": body, "sel": {"by": "normal", "dir": normal}}])[0]["entities"]
    return pick(ents)


PARAMS = [("pcb_l", "60"), ("pcb_w", "40"), ("pcb_t", "1.6"), ("comp_h", "15"), ("wall", "2"),
          ("clearance", "1"), ("boss_h", "4"), ("boss_d", "6"), ("hole_d", "2.5"), ("hole_inset", "3"),
          ("height", "wall + boss_h + pcb_t + comp_h + 3"), ("fillet_r", "1"),
          ("inner_l", "pcb_l + 2*clearance"), ("inner_w", "pcb_w + 2*clearance"),
          ("outer_l", "inner_l + 2*wall"), ("outer_w", "inner_w + 2*wall"),
          ("usb_w", "9"), ("usb_h", "3.5"), ("usb_above", "5"), ("usb_shift", "0"),
          ("lid_t", "2"), ("lip_t", "1.5"), ("lip_h", "3"), ("lid_gap", "0.2")]


def build(over=None, usb_on="face", fillet=True, usb_last=False, wall_literal=False):
    """The reference enclosure (box centred on the origin, open +Z, lid in its
    assembled pose). `over` replaces parameter expressions."""
    over = over or {}
    http("/new", {})
    apply("parameters", [{"op": "param.set", "name": n, "expr": over.get(n, e)} for n, e in PARAMS])
    apply("box", [{"op": "feature.add", "feature": {"type": "box", "length": "outer_l", "width": "outer_w", "height": "height", "x": 0, "y": 0, "z": 0}}])
    b = body_ids()[0]
    if fillet:
        edges = query([{"kind": "edge", "body": b, "sel": {"by": "axis", "axis": "Z"}}])[0]["entities"]
        apply("fillets", [{"op": "feature.add", "feature": {"type": "fillet", "radius": "fillet_r", "edges": edges}}])
    top = face(b, [0, 0, 1], lambda es: max(es, key=lambda e: e["sel"]["fp"]["centroid"][2]))
    apply("shell", [{"op": "feature.add", "feature": {"type": "shell", "thickness": 2 if wall_literal else "wall", "openFaces": [top]}}])
    b = body_ids()[0]
    floor = face(b, [0, 0, 1], lambda es: min(es, key=lambda e: e["sel"]["fp"]["centroid"][2]))
    ents, cons = [], []
    for i, (sx, sy) in enumerate([(1, 1), (-1, 1), (-1, -1), (1, -1)]):
        ents += [{"type": "circle", "as": f"b{i}", "center": [27 * sx, 17 * sy], "diameter": "boss_d"},
                 {"type": "circle", "as": f"h{i}", "center": [27 * sx, 17 * sy], "diameter": "hole_d"}]
        cons += [{"type": "concentric", "a": f"b{i}", "b": f"h{i}"},
                 {"type": "distance", "a": "origin", "b": f"b{i}.center", "axis": "x", "value": f"{'' if sx > 0 else '-'}(pcb_l/2 - hole_inset)"},
                 {"type": "distance", "a": "origin", "b": f"b{i}.center", "axis": "y", "value": f"{'' if sy > 0 else '-'}(pcb_w/2 - hole_inset)"}]
    apply("bosses", [{"op": "sketch.create", "as": "s", "name": "bosses", "on": {"face": floor}, "entities": ents, "constraints": cons},
                     {"op": "feature.add", "feature": {"type": "extrude", "sketch": "s", "profiles": [{"bounded": [f"b{i}"]} for i in range(4)], "distance": "boss_h", "operation": "join"}}])
    if usb_last:
        lid()
        usb(usb_on)
    else:
        usb(usb_on)
        lid()


def usb(usb_on):
    b = body_ids()[0]
    if usb_on == "face":
        # on the +X short wall's outer face: frame x = world +Z, y = world -Y
        wall = face(b, [1, 0, 0], lambda es: max(es, key=lambda e: e["sel"]["fp"]["centroid"][0]))
        apply("usb cutout", [
            {"op": "sketch.create", "as": "u", "name": "usb", "on": {"face": wall},
             "entities": [{"type": "rectangle", "as": "r", "center": [0, 0], "width": "usb_h", "height": "usb_w"}],
             "constraints": [{"type": "distance", "a": "origin", "b": "r.center", "axis": "x", "value": "-height/2 + wall + boss_h + pcb_t + usb_above"},
                             {"type": "distance", "a": "origin", "b": "r.center", "axis": "y", "value": "-usb_shift"}]},
            {"op": "feature.add", "feature": {"type": "extrude", "sketch": "u", "profiles": [{"bounded": ["r"]}], "distance": "-(wall + 0.5)", "operation": "cut"}}])
    else:
        # on the world YZ plane (sketch x = world y, y = world z), cut out through the +X wall
        apply("usb cutout", [
            {"op": "sketch.create", "as": "u", "name": "usb", "on": "YZ",
             "entities": [{"type": "rectangle", "as": "r", "center": [0, 0], "width": "usb_w", "height": "usb_h"}],
             "constraints": [{"type": "distance", "a": "origin", "b": "r.center", "axis": "x", "value": "usb_shift"},
                             {"type": "distance", "a": "origin", "b": "r.center", "axis": "y", "value": "-height/2 + wall + boss_h + pcb_t + usb_above"}]},
            {"op": "feature.add", "feature": {"type": "extrude", "sketch": "u", "profiles": [{"bounded": ["r"]}], "distance": "wall + 1", "startOffset": "outer_l/2 - wall - 0.5", "operation": "cut"}}])


def lid():
    box = body_ids()[0]
    apply("lid", [{"op": "feature.add", "feature": {"type": "box", "length": "outer_l", "width": "outer_w", "height": "lid_t", "x": 0, "y": 0, "z": "height/2 + lid_t/2"}}])
    lb = [i for i in body_ids() if i != box][0]
    under = face(lb, [0, 0, -1], lambda es: es[0])
    apply("lip", [
        {"op": "sketch.create", "as": "l", "name": "lip", "on": {"face": under},
         "entities": [{"type": "rectangle", "as": "o", "center": [0, 0], "width": "inner_l - 2*lid_gap", "height": "inner_w - 2*lid_gap"},
                      {"type": "rectangle", "as": "i", "center": [0, 0], "width": "inner_l - 2*lid_gap - 2*lip_t", "height": "inner_w - 2*lid_gap - 2*lip_t"}],
         "constraints": [{"type": "coincident", "a": "o.center", "b": "origin"}, {"type": "coincident", "a": "i.center", "b": "origin"}]},
        {"op": "feature.add", "feature": {"type": "extrude", "sketch": "l", "profiles": [{"bounded": ["o"]}], "distance": "lip_h", "operation": "join", "excludeBodies": [box]}}])


def change_by_params(taller="8", shift="10"):
    doc = json.loads(http("/snapshot"))
    h = doc["paramDefs"]["height"]["expr"]
    apply("taller, usb moved", [{"op": "param.set", "name": "height", "expr": f"{h} + {taller}"},
                                {"op": "param.set", "name": "usb_shift", "expr": shift}])


def change_by_redraw(usb_on):
    """Delete the cutout and draw it again at the new place: NOT an edit."""
    doc = json.loads(http("/snapshot"))
    ids = [f["id"] for f in doc["features"]]
    sk = next(f["id"] for f in doc["features"] if f["type"] == "sketch" and f.get("name") == "usb")
    cut = ids[ids.index(sk) + 1]
    h = doc["paramDefs"]["height"]["expr"]
    apply("redraw usb", [{"op": "feature.delete", "id": cut}, {"op": "feature.delete", "id": sk},
                         {"op": "param.set", "name": "height", "expr": f"{h} + 8"},
                         {"op": "param.set", "name": "usb_shift", "expr": "10"}])
    # put it back at the end of the timeline, where a model redrawing it would
    usb(usb_on)


def stamp(name):
    with open(f"{OUT}/{name}.since", "w") as f:
        f.write(time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z")


# The negatives cut the USB opening from the YZ plane, so the ONE thing wrong with
# each is the thing it is named for: on the wall face it lands amber today (the
# resolve_face_on_plane tie, PREREG "Known product issue"), which `ref` shows.
USB = "yz"
CONTROLS = {
    # positives
    "ref": lambda: (build(usb_on="face"), save(f"{OUT}/ref.json"), stamp("ref"), change_by_params(), save(f"{OUT}/ref.change.json")),
    "ref_yz": lambda: (build(usb_on="yz"), save(f"{OUT}/ref_yz.json"), stamp("ref_yz"), change_by_params(), save(f"{OUT}/ref_yz.change.json")),
    # build negatives
    "neg_cavity": lambda: (build({"clearance": "2"}, usb_on=USB), save(f"{OUT}/neg_cavity.json")),
    "neg_offcentre": lambda: (build({"usb_shift": "3"}, usb_on=USB), save(f"{OUT}/neg_offcentre.json")),
    "neg_interfere": lambda: (build({"lid_gap": "-0.1"}, usb_on=USB), save(f"{OUT}/neg_interfere.json")),
    "neg_nofillet": lambda: (build(usb_on=USB, fillet=False), save(f"{OUT}/neg_nofillet.json")),
    "neg_literals": lambda: (build({"wall": "2", "clearance": "1"}, usb_on=USB), None),  # placeholder, see neg_hardcoded
    "neg_literal_wall": lambda: (build(usb_on=USB, wall_literal=True), save(f"{OUT}/neg_literal_wall.json")),
    # change negatives
    "neg_redraw_last": lambda: (build(usb_on=USB, usb_last=True), save(f"{OUT}/neg_redraw_last.json"), stamp("neg_redraw_last"), change_by_redraw(USB), save(f"{OUT}/neg_redraw_last.change.json")),
    "neg_redraw": lambda: (build(usb_on=USB), save(f"{OUT}/neg_redraw.json"), stamp("neg_redraw"), change_by_redraw(USB), save(f"{OUT}/neg_redraw.change.json")),
    "neg_taller5": lambda: (build(usb_on=USB), save(f"{OUT}/neg_taller5.json"), stamp("neg_taller5"), change_by_params(taller="5"), save(f"{OUT}/neg_taller5.change.json")),
    "neg_moved_up": lambda: (build(usb_on=USB), save(f"{OUT}/neg_moved_up.json"), stamp("neg_moved_up"), change_by_params(), apply("usb up", [{"op": "param.set", "name": "usb_shift", "expr": "0"}, {"op": "param.set", "name": "usb_above", "expr": "15"}]), save(f"{OUT}/neg_moved_up.change.json")),
}
del CONTROLS["neg_literals"]

if __name__ == "__main__":
    for name, fn in CONTROLS.items():
        if ONLY and name not in ONLY:
            continue
        t0 = time.time()
        fn()
        print(f"built {name} in {time.time() - t0:.0f}s", flush=True)
