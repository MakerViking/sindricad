"""Measurements of the sloped panel block (panel.md) from the sidecar's STEP.

Canonical frame, found from the faces (the model may build the block lying on
any side):
  - the SIDES: the largest antiparallel pair of flat faces perpendicular to a
    candidate face; their normal is the width direction w;
  - the SLOPE: the flat face with the most OBLIQUE neighbours among the flat
    faces perpendicular to w (the slope is oblique to the base, the back and
    the front; the back, say, only to the slope);
  - the BASE: of those, the one whose normal points most against the slope's.
Then Z = up (minus the base normal), Y = toward the back (the way the slope
rises), X = Y x Z, origin at the bounding box's minimum corner. The pocket is
measured in the slope's own 2D frame: e1 along the front edge, e2 up the slope.
"""
from __future__ import annotations

import math

from build123d import GeomType, Plane, Vector

from geom import bbox, load


def flat_faces(shape):
    out = []
    for f in shape.faces():
        if f.geom_type == GeomType.PLANE:
            c = f.center()
            out.append((f, f.normal_at(c), c))
    return out


def find_frame(shape):
    flats = flat_faces(shape)
    if len(flats) < 6:
        return None, "fewer than 6 flat faces"
    # candidate slope: a flat face with an antiparallel pair of flat faces both
    # perpendicular to it; take the biggest such face that is not itself in an
    # antiparallel pair with a face of similar area (the base/back/front are)
    # the block's own faces only: a pocket's walls and floor are small, and its
    # walls are oblique to the BACK, which would out-vote the slope
    big = max(f.area for f, _, _ in flats)
    flats_all, flats = flats, [t for t in flats if t[0].area >= 0.1 * big]
    best = None
    for f, n, c in flats:
        perp = [(g, m) for g, m, _ in flats if abs(m.dot(n)) < 1e-4]
        pairs = [(g, m, h, k) for i, (g, m) in enumerate(perp) for (h, k) in perp[i + 1:] if m.dot(k) < -1 + 1e-6]
        if not pairs:
            continue
        pairs.sort(key=lambda p: -(p[0].area + p[2].area))
        w = pairs[0][1]
        inplane = [(q, p) for q, p, _ in flats if abs(p.dot(w)) < 1e-4 and q is not f]
        oblique = [(q, p) for q, p in inplane if 1e-2 < abs(p.dot(n)) < 1 - 1e-2]
        tilted = [(q, p) for q, p in oblique if p.dot(n) < 0]
        if not tilted:
            continue
        key = (len(oblique), f.area)
        if best is None or key > best[4]:
            best = (f, n, w, tilted, key)
    if best is None:
        return None, "no flat face tilted against a base between two parallel sides (no slope found)"
    s, n, w, tilted, _key = best
    base, bn = min(tilted, key=lambda qp: qp[1].dot(n))
    up = -bn
    back = (up * up.dot(n) - n)
    back = (back - up * back.dot(up)).normalized()  # horizontal, toward the rising side
    x = back.cross(up).normalized()  # so that (x, back, up) is right-handed
    return {"slope": s, "n": n, "x": x, "y": back, "z": up}, None


def canonical(shape):
    fr, why = find_frame(shape)
    if fr is None:
        return None, why
    pl = Plane(origin=(0, 0, 0), x_dir=fr["x"], z_dir=fr["z"])
    s = pl.to_local_coords(shape)
    (x0, y0, z0), _ = bbox(s)
    s = s.moved(__import__("build123d").Location((-x0, -y0, -z0)))
    return s, None


def _hex(wire, e1, e2, o):
    """A wire's straight edges in the slope's 2D frame: vertices, edge vectors."""
    edges = list(wire.edges())
    if not edges or any(e.geom_type != GeomType.LINE for e in edges):
        return None
    pts = []
    for e in edges:
        a = e.position_at(0) - o
        pts.append((a.dot(e1), a.dot(e2)))
    segs = []
    for e in edges:
        a, b = e.position_at(0) - o, e.position_at(1) - o
        segs.append(((a.dot(e1), a.dot(e2)), (b.dot(e1), b.dot(e2))))
    return pts, segs


def hex_metrics(segs):
    """Across-flats of a 6-edge polygon (the 3 opposite-edge distances), edge
    lengths, the smallest angle between an edge and e1, and the centre."""
    if len(segs) != 6:
        return {"edges": len(segs)}
    lens = [math.dist(a, b) for a, b in segs]
    dirs = [math.atan2(b[1] - a[1], b[0] - a[0]) for a, b in segs]
    afs = []
    used = set()
    for i in range(6):
        if i in used:
            continue
        for j in range(i + 1, 6):
            if j in used:
                continue
            d = (dirs[i] - dirs[j]) % math.pi
            if min(d, math.pi - d) < 1e-3:
                (ax, ay), (bx, by) = segs[i]
                px, py = segs[j][0]
                nlen = math.hypot(bx - ax, by - ay)
                afs.append(abs((bx - ax) * (py - ay) - (by - ay) * (px - ax)) / nlen)
                used |= {i, j}
                break
    to_e1 = min(min(abs(d) % math.pi, math.pi - abs(d) % math.pi) for d in dirs)
    cx = sum(a[0] for a, _ in segs) / 6
    cy = sum(a[1] for a, _ in segs) / 6
    return {"edges": 6, "afs": afs, "lens": lens, "flatToFrontEdgeDeg": math.degrees(to_e1), "centre": (cx, cy)}


def measure(s):
    m = {"notes": []}
    (x0, y0, z0), (x1, y1, z1) = bbox(s)
    m["width"], m["depth"] = x1 - x0, y1 - y0
    fr, why = find_frame(s)
    if fr is None:
        m["notes"].append(why)
        return m
    slope, n = fr["slope"], fr["n"]
    sb = bbox(slope)
    m["frontH"], m["backH"] = sb[0][2] - z0, sb[1][2] - z0
    # the slope's 2D frame: e1 along the front edge (x), e2 up the slope
    e1 = Vector(1, 0, 0)
    e2 = n.cross(e1).normalized()
    if e2.Z < 0:
        e2 = -e2
    o = slope.center()
    outer = _hex(slope.outer_wire(), e1, e2, o)
    if outer:
        us = [p[0] for p in outer[0]]
        vs = [p[1] for p in outer[0]]
        m["slopeCentre"] = ((max(us) + min(us)) / 2, (max(vs) + min(vs)) / 2)
    else:
        m["slopeCentre"] = (0.0, 0.0)
        m["notes"].append("the slope's outline is not straight-edged")
    inner = slope.inner_wires()
    m["openings"] = len(inner)
    if len(inner) == 1:
        h = _hex(inner[0], e1, e2, o)
        m["opening"] = hex_metrics(h[1]) if h else {"edges": "curved"}
    # the pocket floor: a flat face facing the same way as the slope, below it
    floors = [(f, (f.center() - o).dot(n)) for f, nn, c in flat_faces(s) if nn.dot(n) > 1 - 1e-6 and f is not slope]
    floors = [(f, d) for f, d in floors if d < -1e-3]
    m["floors"] = len(floors)
    if len(floors) == 1:
        f, d = floors[0]
        m["depth_sq"] = -d
        h = _hex(f.outer_wire(), e1, e2, o)
        m["floor"] = hex_metrics(h[1]) if h else {"edges": "curved"}
    return m


def analyse(step_paths):
    probs, shapes = [], []
    for bid, p in step_paths.items():
        if not isinstance(p, str):
            probs.append(f"{bid}: export failed ({p})")
            continue
        _solids, shape = load(p)
        shapes.append(shape)
    if len(shapes) != 1:
        return None, probs + [f"{len(shapes)} exported bodies, not 1"]
    s, why = canonical(shapes[0])
    if s is None:
        return None, probs + [why]
    return measure(s), probs
