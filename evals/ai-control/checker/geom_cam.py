"""Measurements of the plate cam (cam.md) from the sidecar's STEP export.

Canonical frame: the cam's axis (the axis of its largest cylindrical face, the
base circle) is Z, through the origin, with the hub on the +Z side and the
nose toward +X. Everything is read off the exact B-rep: planar faces for the
plate and hub heights, and planar SECTIONS for the outline, whose edges are
classified as circle arcs and straight lines.
"""
from __future__ import annotations

import math

from build123d import GeomType, Plane, Vector
from OCP.BRepAdaptor import BRepAdaptor_Surface

from geom import bbox, load, planar_faces, section


def cylinders(shape):
    out = []
    for f in shape.faces():
        if f.geom_type != GeomType.CYLINDER:
            continue
        c = BRepAdaptor_Surface(f.wrapped).Cylinder()
        ax = c.Axis()
        d, p = ax.Direction(), ax.Location()
        out.append({"r": c.Radius(), "dir": Vector(d.X(), d.Y(), d.Z()), "loc": Vector(p.X(), p.Y(), p.Z()), "face": f})
    return out


def canonical(shape):
    """The cam in its canonical frame, or (None, why)."""
    cyl = cylinders(shape)
    if not cyl:
        return None, "no cylindrical face at all"
    base = max(cyl, key=lambda c: c["r"])
    z = base["dir"].normalized()
    # x toward the farthest parallel cylinder (the nose)
    others = [c for c in cyl if abs(abs(c["dir"].normalized().dot(z)) - 1) < 1e-6 and c is not base]
    far = None
    for c in others:
        v = c["loc"] - base["loc"]
        v = v - z * v.dot(z)
        if v.length > 1e-3 and (far is None or v.length > far.length):
            far = v
    x = far.normalized() if far is not None else (Vector(1, 0, 0) if abs(z.X) < 0.9 else Vector(0, 1, 0))
    x = (x - z * x.dot(z)).normalized()
    pl = Plane(origin=base["loc"], x_dir=x, z_dir=z)
    s = pl.to_local_coords(shape)
    # the hub on +Z: the smaller planar faces stand on the plate's +Z side
    ups, downs = planar_faces(s, (0, 0, 1)), planar_faces(s, (0, 0, -1))
    if len(downs) > len(ups):
        pl = Plane(origin=base["loc"], x_dir=x, z_dir=-z)
        s = pl.to_local_coords(shape)
    return s, None


def _wire_parts(w):
    arcs, lines, other = [], [], []
    for e in w.edges():
        if e.geom_type == GeomType.CIRCLE:
            c = e.arc_center
            arcs.append({"r": e.radius, "cx": c.X, "cy": c.Y, "len": e.length})
        elif e.geom_type == GeomType.LINE:
            a, b = e.position_at(0), e.position_at(1)
            lines.append({"a": (a.X, a.Y), "b": (b.X, b.Y), "len": e.length})
        else:
            other.append(str(e.geom_type))
    return arcs, lines, other


def _dist_point_line(p, a, b):
    ax, ay = a
    bx, by = b
    px, py = p
    dx, dy = bx - ax, by - ay
    n = math.hypot(dx, dy)
    return abs(dy * (px - ax) - dx * (py - ay)) / n if n else math.hypot(px - ax, py - ay)


def measure(shape):
    m = {"notes": []}
    (x0, y0, z0), (x1, y1, z1) = bbox(shape)
    m["bbox"] = [x0, y0, z0, x1, y1, z1]
    ups = sorted(planar_faces(shape, (0, 0, 1)), key=lambda f: -f.area)
    downs = planar_faces(shape, (0, 0, -1))
    if not ups or not downs:
        m["notes"].append("no flat faces on Z")
        return m
    bottom = min(f.center().Z for f in downs)
    plate_top = ups[0].center().Z
    m["thickness"] = plate_top - bottom
    hubs = [f for f in ups[1:] if f.center().Z > plate_top + 1e-3]
    m["hubTop"] = max((f.center().Z for f in hubs), default=None)
    m["hubH"] = None if m["hubTop"] is None else m["hubTop"] - plate_top
    m["extraUpFaces"] = [round(f.center().Z, 4) for f in ups[1:] if f.center().Z <= plate_top + 1e-3]

    # the outline at the plate's mid-thickness
    zm = bottom + m["thickness"] / 2
    faces = section(shape, Plane.XY.offset(zm))
    m["plateSectionFaces"] = len(faces)
    if faces:
        f = max(faces, key=lambda f: f.area)
        arcs, lines, other = _wire_parts(f.outer_wire())
        m["outline"] = {"arcs": arcs, "lines": lines, "other": other}
        holes = []
        for w in f.inner_wires():
            a, l, o = _wire_parts(w)
            holes.append({"arcs": a, "lines": l, "other": o})
        m["plateHoles"] = holes
        if len(arcs) == 2 and len(lines) == 2 and not other:
            base = min(arcs, key=lambda a: math.hypot(a["cx"], a["cy"]))
            nose = arcs[1] if arcs[0] is base else arcs[0]
            m["base"] = {"r": base["r"], "off": math.hypot(base["cx"], base["cy"])}
            m["nose"] = {"r": nose["r"], "dist": math.hypot(nose["cx"] - base["cx"], nose["cy"] - base["cy"])}
            m["flanks"] = [{"toBase": _dist_point_line((base["cx"], base["cy"]), l["a"], l["b"]),
                            "toNose": _dist_point_line((nose["cx"], nose["cy"]), l["a"], l["b"])} for l in lines]
    # the hub at its mid-height
    if m["hubH"]:
        hf = section(shape, Plane.XY.offset(plate_top + m["hubH"] / 2))
        m["hubSectionFaces"] = len(hf)
        if len(hf) == 1:
            arcs, lines, other = _wire_parts(hf[0].outer_wire())
            inner = [_wire_parts(w) for w in hf[0].inner_wires()]
            m["hub"] = {"outer": arcs if not lines and not other else None,
                        "holes": [{"arcs": a, "lines": l, "other": o} for a, l, o in inner]}
    return m


def round_hole(h):
    """A hole wire that is ONE circle: (r, centre offset from the axis), else None."""
    if len(h["arcs"]) == 1 and not h["lines"] and not h["other"]:
        a = h["arcs"][0]
        return a["r"], math.hypot(a["cx"], a["cy"])
    return None


def analyse(step_paths):
    probs = []
    shapes = []
    for bid, p in step_paths.items():
        if not isinstance(p, str):
            probs.append(f"{bid}: export failed ({p})")
            continue
        solids, shape = load(p)
        shapes.append((bid, shape))
    if len(shapes) != 1:
        return None, probs + [f"{len(shapes)} exported bodies, not 1"]
    s, why = canonical(shapes[0][1])
    if s is None:
        return None, probs + [why]
    return measure(s), probs
