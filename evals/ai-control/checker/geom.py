"""Measurements of an enclosure + lid from the sidecar's own STEP export of each
body. Pure geometry: everything here is measured off the exact B-rep (planar
and cylindrical faces, planar sections, a boolean common), never off a mesh and
never from a volume difference.

Canonical frame. The checker does not assume how the model placed the parts.
The BOX is turned so its cavity opens toward +Z and its long side runs along X;
the same turn is applied to the lid. The LID is then turned on its own so its
thin axis is Z, its long side X and its lip points DOWN (-Z), and slid so the
lip's footprint is centred on the cavity and the plate's underside sits on the
rim: the assembled pose. Every number below is in that frame.
"""
from __future__ import annotations

import math

from build123d import Axis, Box, Face, GeomType, Location, Plane, Solid, Vector, import_step
from OCP.BRepAdaptor import BRepAdaptor_Surface

PCB_L, PCB_W, PCB_T = 60.0, 40.0, 1.6
HOLE_INSET = 3.0


def load(path):
    s = import_step(path)
    solids = s.solids()
    return solids, (solids[0] if len(solids) == 1 else s)


def bbox(shape):
    b = shape.bounding_box(optimal=True)
    return (b.min.X, b.min.Y, b.min.Z), (b.max.X, b.max.Y, b.max.Z)


def section(shape, plane):
    """The faces where `plane` cuts `shape` (each with its outer and inner wires)."""
    big = Face.make_rect(2000, 2000, plane)
    try:
        r = shape.intersect(big)
    except Exception:
        return []
    return list(r.faces()) if r is not None else []


def wire_box(w):
    b = w.bounding_box(optimal=True)
    return (b.min.X, b.min.Y, b.min.Z), (b.max.X, b.max.Y, b.max.Z)


# --- orientation ----------------------------------------------------------------

# rotations that take a direction to +Z (see the module note)
_TO_Z = {
    "+Z": [],
    "-Z": [(Axis.X, 180)],
    "+X": [(Axis.Y, -90)],
    "-X": [(Axis.Y, 90)],
    "+Y": [(Axis.X, -90)],
    "-Y": [(Axis.X, 90)],
}


def turned(shape, steps):
    for ax, deg in steps:
        shape = shape.rotate(ax, deg)
    return shape


def _ring_at(shape, z):
    faces = section(shape, Plane.XY.offset(z))
    if not faces:
        return None
    f = max(faces, key=lambda f: f.area)
    return len(f.inner_wires())


def box_opening(box):
    """Which way the cavity opens: the direction whose far end is a ring (wall
    around air) and whose near end is solid (the floor)."""
    for d in ("+Z", "-Z", "+X", "-X", "+Y", "-Y"):
        s = turned(box, _TO_Z[d])
        (x0, y0, z0), (x1, y1, z1) = bbox(s)
        h = z1 - z0
        top = _ring_at(s, z1 - min(0.3, h * 0.05))
        bot = _ring_at(s, z0 + min(0.3, h * 0.05))
        if top is not None and top >= 1 and bot == 0:
            return d
    return None


def canonical_box(box):
    d = box_opening(box)
    if d is None:
        return None, None
    steps = list(_TO_Z[d])
    s = turned(box, steps)
    (x0, y0, z0), (x1, y1, z1) = bbox(s)
    if (y1 - y0) > (x1 - x0) + 1e-6:
        steps.append((Axis.Z, 90))
    return turned(box, steps), steps


# --- faces ------------------------------------------------------------------------

def planar_faces(shape, normal, tol=1e-3):
    n = Vector(*normal)
    out = []
    for f in shape.faces():
        if f.geom_type != GeomType.PLANE:
            continue
        c = f.center()
        if f.normal_at(c).dot(n) >= 1 - tol:
            out.append(f)
    return out


def z_cylinders(shape):
    """Every cylindrical face whose axis is parallel to Z:
    {x, y, r, convex, z0, z1}. convex = the material is inside (a boss, a fillet);
    concave = a hole."""
    out = []
    for f in shape.faces():
        if f.geom_type != GeomType.CYLINDER:
            continue
        cyl = BRepAdaptor_Surface(f.wrapped).Cylinder()
        ax = cyl.Axis()
        d = ax.Direction()
        if abs(abs(d.Z()) - 1) > 1e-4:
            continue
        loc = ax.Location()
        cx, cy = loc.X(), loc.Y()
        p = f.center()  # may be off the face for a full cylinder; use a point on it
        try:
            p = f.position_at(0.5, 0.5)
        except Exception:
            pass
        n = f.normal_at(p)
        radial = Vector(p.X - cx, p.Y - cy, 0)
        convex = radial.dot(n) > 0
        (bx0, by0, bz0), (bx1, by1, bz1) = bbox(f)
        out.append({"x": cx, "y": cy, "r": cyl.Radius(), "convex": convex, "z0": bz0, "z1": bz1})
    return out


# --- the box ---------------------------------------------------------------------

def measure_box(box):
    """Everything the checks need from the box, canonical frame. Keys missing =
    could not be measured (said in `notes`)."""
    m = {"notes": []}
    (x0, y0, z0), (x1, y1, z1) = bbox(box)
    m["outer"] = {"x0": x0, "x1": x1, "y0": y0, "y1": y1, "z0": z0, "z1": z1,
                  "L": x1 - x0, "W": y1 - y0, "H": z1 - z0}

    ups = planar_faces(box, (0, 0, 1))
    below_rim = [f for f in ups if f.center().Z < z1 - 0.01]
    floor = max(below_rim, key=lambda f: f.area) if below_rim else None
    m["floorTop"] = floor.center().Z if floor else None

    # the cavity and the walls: horizontal sections where the wall is a closed ring
    cyl = z_cylinders(box)
    lo = m["floorTop"] if m["floorTop"] is not None else z0
    boss_tops = [c["z1"] for c in cyl if c["z1"] < z1 - 0.01]
    lo = max([lo] + boss_tops)
    levels = []
    n = 12
    for i in range(n):
        z = lo + 0.3 + (z1 - 0.3 - lo - 0.3) * i / (n - 1)
        if z <= lo or z >= z1:
            continue
        faces = section(box, Plane.XY.offset(z))
        if not faces:
            continue
        f = max(faces, key=lambda f: f.area)
        inner = f.inner_wires()
        if len(inner) != 1:
            continue
        (ox0, oy0, _), (ox1, oy1, _) = wire_box(f.outer_wire())
        (ix0, iy0, _), (ix1, iy1, _) = wire_box(inner[0])
        levels.append({"z": z, "cavL": ix1 - ix0, "cavW": iy1 - iy0, "cx": (ix0 + ix1) / 2, "cy": (iy0 + iy1) / 2,
                       "walls": [ix0 - ox0, ox1 - ix1, iy0 - oy0, oy1 - iy1], "ix0": ix0, "ix1": ix1, "iy0": iy0, "iy1": iy1})
    m["ringLevels"] = levels
    if levels:
        mid = levels[len(levels) // 2]
        m["cavity"] = {"L": mid["cavL"], "W": mid["cavW"], "cx": mid["cx"], "cy": mid["cy"],
                       "x0": mid["ix0"], "x1": mid["ix1"], "y0": mid["iy0"], "y1": mid["iy1"]}
        m["walls"] = mid["walls"]
    else:
        m["notes"].append("no height where the wall is a closed ring")

    # bosses: a convex cylinder with a concave one on the same axis, inside the cavity
    holes = [c for c in cyl if not c["convex"]]
    outs = [c for c in cyl if c["convex"]]
    m["bosses"] = []
    if "cavity" in m:
        cx, cy = m["cavity"]["cx"], m["cavity"]["cy"]
        for sx in (-1, 1):
            for sy in (-1, 1):
                ex, ey = cx + sx * (PCB_L / 2 - HOLE_INSET), cy + sy * (PCB_W / 2 - HOLE_INSET)
                hs = [h for h in holes if math.hypot(h["x"] - ex, h["y"] - ey) <= 0.5]
                h = min(hs, key=lambda h: math.hypot(h["x"] - ex, h["y"] - ey)) if hs else None
                b = None
                if h:
                    bs = [o for o in outs if math.hypot(o["x"] - h["x"], o["y"] - h["y"]) <= 0.01 and o["r"] > h["r"]]
                    b = max(bs, key=lambda o: o["r"]) if bs else None
                m["bosses"].append({
                    "expect": [ex, ey],
                    "hole": None if not h else {"x": h["x"], "y": h["y"], "d": 2 * h["r"]},
                    "boss": None if not b else {"d": 2 * b["r"], "top": max(o["z1"] for o in outs if math.hypot(o["x"] - b["x"], o["y"] - b["y"]) <= 0.01)},
                    "off": None if not h else math.hypot(h["x"] - ex, h["y"] - ey),
                })
    tops = [b["boss"]["top"] for b in m["bosses"] if b["boss"]]
    m["boardTop"] = (sum(tops) / len(tops) + PCB_T) if len(tops) == 4 else None

    # fillets on the outer vertical edges
    m["fillets"] = []
    for (cxr, cyr) in ((x0, y0), (x0, y1), (x1, y0), (x1, y1)):
        best = None
        for c in outs:
            ix = cxr + (c["r"] if cxr == x0 else -c["r"])
            iy = cyr + (c["r"] if cyr == y0 else -c["r"])
            if math.hypot(c["x"] - ix, c["y"] - iy) <= 0.05:
                if best is None or (c["z1"] - c["z0"]) > (best["z1"] - best["z0"]):
                    best = c
        m["fillets"].append(None if not best else {"r": best["r"], "span": best["z1"] - best["z0"]})

    # the cutout: openings through the two short walls (x ends), sampled at three
    # depths through the wall
    m["openings"] = {}
    if "walls" in m:
        for side, xo, t in (("-X", x0, m["walls"][0]), ("+X", x1, m["walls"][1])):
            per_depth = []
            for frac in (0.15, 0.5, 0.85):
                x = xo + (t * frac if side == "-X" else -t * frac)
                faces = section(box, Plane.YZ.offset(x))
                ops = []
                for f in faces:
                    for w in f.inner_wires():
                        (_, wy0, wz0), (_, wy1, wz1) = wire_box(w)
                        ops.append({"w": wy1 - wy0, "h": wz1 - wz0, "y": (wy0 + wy1) / 2, "z": (wz0 + wz1) / 2})
                per_depth.append(ops)
            m["openings"][side] = per_depth
    return m


# --- the lid ---------------------------------------------------------------------

def canonical_lid(lid):
    """Thin axis -> Z, long side -> X, lip pointing -Z. Returns (shape, info)."""
    (x0, y0, z0), (x1, y1, z1) = bbox(lid)
    ext = {"X": x1 - x0, "Y": y1 - y0, "Z": z1 - z0}
    thin = min(ext, key=ext.get)
    steps = {"Z": [], "X": [(Axis.Y, -90)], "Y": [(Axis.X, -90)]}[thin]
    s = turned(lid, steps)
    (x0, y0, z0), (x1, y1, z1) = bbox(s)
    if (y1 - y0) > (x1 - x0) + 1e-6:
        s = s.rotate(Axis.Z, 90)
    # which side the lip is on: the footprint near each face of the lid
    (x0, y0, z0), (x1, y1, z1) = bbox(s)
    h = z1 - z0

    def footprint(z):
        faces = section(s, Plane.XY.offset(z))
        if not faces:
            return None
        bs = [wire_box(f.outer_wire()) for f in faces]
        return (max(b[1][0] for b in bs) - min(b[0][0] for b in bs), max(b[1][1] for b in bs) - min(b[0][1] for b in bs))

    near_top = footprint(z1 - min(0.1, h * 0.05))
    near_bot = footprint(z0 + min(0.1, h * 0.05))
    if near_top and near_bot and near_top[0] * near_top[1] < near_bot[0] * near_bot[1]:
        s = s.rotate(Axis.X, 180)  # the lip was up (as printed): turn it down
    return s


def measure_lid(lid):
    m = {"notes": []}
    (x0, y0, z0), (x1, y1, z1) = bbox(lid)
    m["bbox"] = {"x0": x0, "x1": x1, "y0": y0, "y1": y1, "z0": z0, "z1": z1}
    downs = planar_faces(lid, (0, 0, -1))
    if not downs:
        m["notes"].append("no downward face")
        return m
    zs = sorted({round(f.center().Z, 4) for f in downs})
    m["plateUnder"] = zs[-1]
    m["lipBottom"] = zs[0]
    m["lipH"] = zs[-1] - zs[0]
    # the plate: its footprint just above its underside
    pf = section(lid, Plane.XY.offset(m["plateUnder"] + 0.05))
    if pf:
        bs = [wire_box(f.outer_wire()) for f in pf]
        m["plate"] = {"L": max(b[1][0] for b in bs) - min(b[0][0] for b in bs), "W": max(b[1][1] for b in bs) - min(b[0][1] for b in bs)}
    if m["lipH"] > 0.05:
        lf = section(lid, Plane.XY.offset((m["plateUnder"] + m["lipBottom"]) / 2))
        if lf:
            f = max(lf, key=lambda f: f.area)
            (lx0, ly0, _), (lx1, ly1, _) = wire_box(f.outer_wire())
            lip = {"L": lx1 - lx0, "W": ly1 - ly0, "cx": (lx0 + lx1) / 2, "cy": (ly0 + ly1) / 2, "thick": None}
            inner = f.inner_wires()
            if len(inner) == 1:
                (ix0, iy0, _), (ix1, iy1, _) = wire_box(inner[0])
                lip["thick"] = [ix0 - lx0, lx1 - ix1, iy0 - ly0, ly1 - iy1]
            m["lip"] = lip
    else:
        m["notes"].append("no lip below the plate")
    return m


def assemble(lid, lid_m, box_m):
    """The lid moved into the assembled pose over the box (both canonical)."""
    cav = box_m["cavity"]
    lip = lid_m.get("lip")
    cx, cy = (lip["cx"], lip["cy"]) if lip else ((lid_m["bbox"]["x0"] + lid_m["bbox"]["x1"]) / 2, (lid_m["bbox"]["y0"] + lid_m["bbox"]["y1"]) / 2)
    dz = box_m["outer"]["z1"] - lid_m["plateUnder"]
    return lid.moved(Location((cav["cx"] - cx, cav["cy"] - cy, dz)))


def common_volume(a, b):
    try:
        r = a.intersect(b)
    except Exception as e:
        return None, str(e)
    if r is None:
        return 0.0, None
    try:
        return sum(s.volume for s in r.solids()), None
    except Exception as e:
        return None, str(e)


def lowest_lid_over_pcb(lid_asm, box_m):
    """The lowest point of the (assembled) lid over the PCB's middle: the board's
    footprint shrunk 3 mm, so a lip ring along the walls does not count."""
    cav = box_m["cavity"]
    o = box_m["outer"]
    prism = Box(PCB_L - 6, PCB_W - 6, (o["z1"] - o["z0"]) + 200).moved(Location((cav["cx"], cav["cy"], o["z1"])))
    try:
        r = lid_asm.intersect(prism)
    except Exception:
        return None
    if r is None or not r.solids():
        return None
    return min(bbox(s)[0][2] for s in r.solids())
