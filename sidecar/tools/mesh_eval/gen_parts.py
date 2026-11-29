"""Part builders for the kind-A generator (build123d). Each builder takes a random.Random and returns
(Shape, meta). Dimensions are deliberately non-round."""
import math

from build123d import (Axis, Box, Circle, Cone, Cylinder, Ellipse, Face, Location, Plane, Pos,
                       Rectangle, RectangleRounded, RegularPolygon, Rot, SlotOverall, Sphere, Spline,
                       Text, Polygon, Locations, chamfer, extrude, fillet, loft, revolve, sweep)


def U(rng, a, b, nd=2):
    return round(rng.uniform(a, b), nd)


def _z_edges(p):
    return p.edges().filter_by(Axis.Z)


# ------------------------------------------------------------------ prismatic
def prismatic(rng, variant=None):
    L, W, H = U(rng, 28, 70, 1) + 0.37, U(rng, 18, 45, 1) + 0.21, U(rng, 6, 18, 1) + 0.13
    p = Box(L, W, H)
    feats = []
    kind = variant if variant is not None else rng.randrange(4)
    nh = rng.randint(1, 4)
    for i in range(nh):
        x = rng.uniform(-L / 2 + 8, L / 2 - 8)
        y = rng.uniform(-W / 2 + 6, W / 2 - 6)
        r = U(rng, 1.4, 3.6, 2) + 0.03
        p = p - Pos(x, y, 0) * Cylinder(r, H + 1)
        if rng.random() < 0.5:
            p = p - Pos(x, y, H / 2 - 1.0) * Cylinder(r * 1.7, 2.0)  # counterbore
        feats.append("hole")
    if kind in (0, 3):
        p = p - Pos(U(rng, -L / 4, L / 4), 0, H / 2 - 1.5) * Box(U(rng, 6, 14) + 0.3, W * 0.4, 3.0)
        feats.append("pocket")
    if kind in (1, 3):
        p = p + Pos(L * 0.1, 0, H / 2 + 2.3) * Box(L * 0.3, W * 0.35, 4.6)
        feats.append("step")
    if kind == 2:
        c = U(rng, 0.6, 1.6)
        p = chamfer(p.edges().filter_by(Axis.Z), c)
        p = chamfer(p.edges().group_by(Axis.Z)[-1], c * 0.8)  # valence-4 mitred corners
        feats.append("chamfer")
    return p, {"features": feats}


def prismatic_plain(rng):
    L, W, H = U(rng, 25, 60) + 0.41, U(rng, 15, 40) + 0.29, U(rng, 5, 14) + 0.17
    p = Box(L, W, H)
    p = p - Pos(L * 0.2, W * 0.1, 0) * Cylinder(U(rng, 2, 5) + 0.07, H + 1)
    p = p - Pos(-L * 0.25, -W * 0.15, H / 2) * Box(L * 0.25, W * 0.3, 4.1)
    return p, {"features": ["hole", "pocket"]}


# ------------------------------------------------------------------ enclosure
def enclosure(rng, lip=False, vents=True, bosses=True, open_rim=False):
    L, W, H = U(rng, 55, 95, 1) + 0.3, U(rng, 38, 62, 1) + 0.2, U(rng, 16, 28, 1) + 0.15
    w = U(rng, 1.5, 2.4) + 0.05
    R = U(rng, 3.5, 6.5) + 0.1
    outer = fillet(_z_edges(Box(L, W, H)), R)
    inner = fillet(_z_edges(Box(L - 2 * w, W - 2 * w, H)), max(R - w, 0.8))
    p = outer - Pos(0, 0, w) * inner
    feats = ["shell", "rounded"]
    if lip:
        lh = U(rng, 1.8, 3.0)
        ring_out = fillet(_z_edges(Box(L, W, lh)), R)
        ring_in = fillet(_z_edges(Box(L - w, W - w, lh + 1)), max(R - w / 2, 0.8))
        p = p - Pos(0, 0, H / 2 - lh / 2 + 0.0001) * (ring_out - ring_in)
        feats.append("lid-lip")
    if bosses:
        br = U(rng, 3.0, 4.2) + 0.05
        bh = H - w - 3.3
        bx, by = L / 2 - w - br - 1.2, W / 2 - w - br - 1.2
        for sx, sy in ((1, 1), (1, -1), (-1, 1), (-1, -1)):
            p = p + Pos(sx * bx, sy * by, -H / 2 + w + bh / 2) * Cylinder(br, bh)
            p = p - Pos(sx * bx, sy * by, -H / 2 + w + bh - 3.0) * Cylinder(1.35, 6.0)
        feats.append("bosses")
    if vents:
        ns = rng.randint(4, 7)
        pitch = U(rng, 3.2, 4.4)
        sl = U(rng, 12, 18)
        for i in range(ns):
            y = (i - (ns - 1) / 2) * pitch
            p = p - Pos(L / 2 - w / 2, y, 0) * Box(w * 3, 1.6, sl)
        feats.append("vents")
    if open_rim:
        # cut the long wall open for a connector, leaving an open rim in the wall
        p = p - Pos(0, W / 2, H / 2 - 4) * Box(L * 0.3, w * 3, 6.4)
        feats.append("open-rim")
    return p, {"features": feats}


# ------------------------------------------------------------------ extruded small-arc profile
def small_arc(rng):
    L, W = U(rng, 40, 70) + 0.3, U(rng, 25, 45) + 0.2
    t = U(rng, 3, 9) + 0.1
    r = U(rng, 1.3, 1.9, 2)
    prof = Rectangle(L, W)
    n = rng.randint(10, 18)
    for i in range(n):  # scallops cut along the long edges and bumps added on the short ones
        x = -L / 2 + (i + 0.5) * L / n
        prof = prof - Pos(x, W / 2, 0) * Circle(r)
        prof = prof - Pos(x, -W / 2, 0) * Circle(r)
    m = rng.randint(5, 9)
    for i in range(m):
        y = -W / 2 + (i + 0.5) * W / m
        prof = prof + Pos(L / 2, y, 0) * Circle(r * 0.8)
        prof = prof - Pos(-L / 2, y, 0) * Circle(r)
    prof = prof - Pos(rng.uniform(-5, 5), rng.uniform(-4, 4), 0) * Circle(U(rng, 3, 6))
    p = extrude(prof, amount=t)
    return p, {"features": ["small-arc-profile"], "arcs": 2 * n + 2 * m + 1}


# ------------------------------------------------------------------ patterns and text
def patterns(rng, kind):
    L, W, H = U(rng, 40, 80) + 0.3, U(rng, 28, 55) + 0.2, U(rng, 3, 7) + 0.1
    p = Box(L, W, H)
    if kind == "holes":
        nx, ny = rng.randint(3, 6), rng.randint(2, 4)
        r = U(rng, 1.4, 2.6) + 0.04
        px, py = (L - 12) / nx, (W - 12) / ny
        for i in range(nx):
            for j in range(ny):
                p = p - Pos(-L / 2 + 6 + (i + .5) * px, -W / 2 + 6 + (j + .5) * py, 0) * Cylinder(r, H + 1)
        return p, {"features": ["hole-pattern", f"{nx}x{ny}"]}
    if kind == "vents":
        n = rng.randint(5, 9)
        pitch = (W - 10) / n
        for i in range(n):
            s = extrude(SlotOverall(L * 0.6, 2.1 + 0.07), amount=H + 2)
            p = p - Pos(0, -W / 2 + 5 + (i + .5) * pitch, -H / 2 - 1) * s
        return p, {"features": ["vent-grille", str(n)]}
    word = rng.choice(["R12", "Sindri", "A7B", "M3x8"])
    fs = U(rng, 5, 8)
    try:
        txt = extrude(Text(word, fs), amount=0.8)
    except Exception:
        txt = None
    if txt is None:
        return patterns(rng, "vents")
    if kind == "emboss":
        p = p + Pos(0, 0, H / 2) * txt
    else:
        p = p - Pos(0, 0, H / 2 - 0.8) * txt
    return p, {"features": ["text-" + kind], "word": word}


# ------------------------------------------------------------------ turned
def _revolve_profile(pts):
    face = Plane.XZ * Polygon(*pts, align=None)
    return revolve(face, Axis.Z)


def turned(rng, variant):
    R1, R2 = U(rng, 6, 12) + 0.23, U(rng, 3, 6) + 0.17
    h1, h2 = U(rng, 8, 16) + 0.3, U(rng, 10, 24) + 0.2
    feats = []
    if variant == 0:  # stepped shaft with chamfer cone and groove
        c = U(rng, 0.8, 1.8)
        pts = [(0, 0), (R1, 0), (R1, h1), (R2 + c, h1), (R2 + c, h1 + 2), (R2 + .4, h1 + 2.4),
               (R2 + .4, h1 + 3.4), (R2 + c, h1 + 3.8), (R2, h1 + 3.8), (R2, h1 + h2 - c), (R2 - c, h1 + h2),
               (0, h1 + h2)]
        feats = ["shaft", "groove", "chamfer-cone"]
    elif variant == 1:  # bushing with countersunk bore
        ri = R2 * 0.6
        cs = ri + U(rng, 1.4, 2.6)
        pts = [(ri, 0), (R1, 0), (R1, h1), (cs, h1), (ri, h1 - (cs - ri)), ]
        feats = ["bushing", "countersink"]
    elif variant == 2:  # drilled blind hole with 118 degree tip
        rd = R2 * 0.55
        depth = h1 * 0.7
        tip = rd / math.tan(math.radians(59))
        pts = [(0, -depth - tip), (rd, -depth), (rd, 0), (R1, 0), (R1, h1), (0, h1)]
        # profile of the SOLID: axis points (0,h1) -> (0,-depth-tip) closes the bore tip on the axis
        pts = [(0, h1), (R1, h1), (R1, 0), (rd, 0), (rd, -depth), (0, -depth - tip)]
        # shift so the body sits above the origin region; revolve handles any z
        feats = ["drill-point-118"]
    elif variant == 3:  # conical tip
        pts = [(0, 0), (R1, 0), (R1, h1), (0, h1 + h2 * 0.8)]
        feats = ["conical-tip"]
    elif variant == 4:  # pulley: V groove
        g = U(rng, 2.5, 4.0)
        pts = [(0, 0), (R1, 0), (R1, h1 / 2 - g), (R1 - g * 1.2, h1 / 2), (R1, h1 / 2 + g), (R1, h1), (0, h1)]
        feats = ["pulley", "v-groove"]
    else:  # sphere-capped pin
        p = Cylinder(R2, h2) + Pos(0, 0, h2 / 2) * Sphere(R2)
        return p, {"features": ["sphere-cap"]}
    p = _revolve_profile(pts)
    return p, {"features": feats}


# ------------------------------------------------------------------ filleted / chamfered
def filleted(rng, variant):
    L, W, H = U(rng, 22, 50) + 0.27, U(rng, 16, 34) + 0.31, U(rng, 8, 20) + 0.19
    if variant == 0:  # all edges: cylinders + corner spheres
        r = U(rng, 1.8, 4.5) + 0.04
        return fillet(Box(L, W, H).edges(), r), {"features": ["fillet-all", "corner-spheres"]}
    if variant == 1:  # mixed radii
        b = Box(L, W, H)
        b = fillet(b.edges().filter_by(Axis.Z), U(rng, 3, 5) + 0.03)
        b = fillet(b.edges().group_by(Axis.Z)[-1], U(rng, 0.9, 1.7) + 0.02)
        return b, {"features": ["fillet-vertical", "fillet-top"]}
    if variant == 2:  # torus: rim fillet on a boss
        base = Box(L, W, 6) + Pos(0, 0, 3 + H / 2) * Cylinder(U(rng, 5, 9) + 0.11, H)
        top = base.edges().filter_by(Axis.Z, reverse=True).filter_by(lambda e: e.geom_type.name == "CIRCLE").sort_by(Axis.Z)[-1]
        return fillet(top, 1.9), {"features": ["torus-rim-fillet"]}
    if variant == 3:  # concave boss-root fillet (torus) and chamfer
        base = Box(L, W, 6) + Pos(0, 0, 3 + H / 2) * Cylinder(U(rng, 4, 7) + 0.13, H)
        circ = base.edges().filter_by(lambda e: e.geom_type.name == "CIRCLE").sort_by(Axis.Z)
        out = fillet(circ[0], 1.3)
        return out, {"features": ["torus-root-fillet"]}
    if variant == 4:  # chamfers incl. valence-4 corners
        c = U(rng, 0.8, 2.2)
        return chamfer(Box(L, W, H).edges(), c), {"features": ["chamfer-all"]}
    if variant == 5:  # spindle-ish torus: small pin, relatively big fillet
        base = Box(L, W, 5) + Pos(0, 0, 2.5 + 6) * Cylinder(2.0, 12)
        circ = base.edges().filter_by(lambda e: e.geom_type.name == "CIRCLE").sort_by(Axis.Z)
        return fillet(circ[-1], 1.5), {"features": ["pin-R2-fillet-r1.5"]}
    # 6: cylinder with filleted end both sides (tori) 
    c = Cylinder(U(rng, 5, 11) + 0.19, U(rng, 12, 26) + 0.4)
    return fillet(c.edges(), 1.7), {"features": ["cylinder-fillet-ends"]}


# ------------------------------------------------------------------ mixed
def mixed(rng):
    p, m = enclosure(rng, lip=True, vents=False, bosses=True)
    p = p - Pos(10.1, 5.3, 0) * Cylinder(3.6, 80)
    return p, {"features": m["features"] + ["through-hole"]}


def mixed_bracket(rng):
    L, W, T = U(rng, 40, 70) + 0.3, U(rng, 20, 36) + 0.2, U(rng, 3, 5) + 0.1
    base = Box(L, W, T)
    wall = Pos(-L / 2 + T / 2, 0, T / 2 + 14) * Box(T, W, 28)
    p = base + wall
    p = p - Pos(L * 0.15, 0, 0) * Cylinder(3.4, 20)
    p = p - Pos(-L / 2, 0, 20) * Rot(0, 90, 0) * Cylinder(2.7, 20)
    p = p + Pos(L * 0.3, 0, T / 2 + 3) * Cylinder(5.1, 6.0)
    cs = p.edges().filter_by(lambda e: e.geom_type.name == "CIRCLE").sort_by(Axis.Z)
    p = fillet(cs[-1], 1.2) if len(cs) else p
    return p, {"features": ["bracket", "bores", "boss", "fillet"]}


# ------------------------------------------------------------------ freeform
def freeform(rng, variant):
    if variant == 0:
        h = U(rng, 18, 32)
        secs = [Rectangle(U(rng, 20, 30) + .2, U(rng, 14, 22) + .1),
                Pos(2, 1, h * 0.5) * Ellipse(U(rng, 9, 13), U(rng, 6, 9)),
                Pos(0, 0, h) * Circle(U(rng, 4, 7) + .13)]
        return loft(secs), {"features": ["loft"]}
    if variant == 1:
        pts = [(0, 0, 0), (12, 4, 10), (26, -3, 24), (30, 8, 40)]
        path = Spline(*pts)
        prof = Plane(origin=path @ 0, z_dir=path % 0) * Circle(U(rng, 2.2, 3.6) + .07)
        return sweep(prof, path), {"features": ["sweep"]}
    secs = [Pos(0, 0, 0) * Ellipse(14, 9), Pos(3, 0, 12) * Ellipse(10, 11), Pos(0, 4, 26) * Ellipse(7, 5)]
    return loft(secs), {"features": ["loft-ellipse"]}


# ------------------------------------------------------------------ native polygon control
def native_polygon(rng, n, R):
    H = U(rng, 4, 12) + 0.21
    out = RegularPolygon(R, n, major_radius=True)
    ri = max(R * 0.45, 0.6)
    inner = RegularPolygon(ri, n, major_radius=True)
    p = extrude(out, amount=H) - extrude(inner, amount=H)
    return p, {"features": [f"{n}-gon", f"R{R}"], "n_gon": n, "radius": R}
