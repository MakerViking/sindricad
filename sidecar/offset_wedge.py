"""Offset Face on a planar face whose neighbours lean: the exact WEDGE.

Moving a planar face F by d along its outward normal n, and letting every face
around it follow on its own surface, adds (d > 0) or removes (d < 0) exactly one
solid: the WEDGE W between F and F' (F's plane moved by d), whose side walls lie
on the neighbours' own surfaces. `build` makes W; builder.py fuses or cuts it
with the boolean Press/Pull runs (`_offset_plane_by_wedge`).

Why this exists (round 3, 2026-11-24): on the phone case the three big faces
meet 45 degree chamfers, corner cones and the curved wall of a rib, so the
prism rung (neighbours along n only) does not apply, and BRepOffset returns a
NULL shape after 22 s. A wedge builds in about 0.4 s there.

Each neighbour N (across an edge e of F) is carried to P' by a map that takes
its surface onto itself and F's plane P onto P', or by an analytic branch:
  - "trans": a plane (translated inside itself, perpendicular to e) or a
    cylinder whose axis is not parallel to P (translated along its axis);
    e' = e translated, exact for lines, circles and chords alike;
  - "scale": a cone, scaled about its apex (any axis): e' = e scaled;
  - "rcyl": a cylinder whose axis lies parallel to P (a round, or a curved wall
    crossing F): e' is the ruling where the cylinder meets P';
  - "torus": a torus whose axis is n: e' is the latitude circle at P'.
For the two branches, the one taken is the first met walking along the
neighbour's profile from e towards P'. A neighbour F runs into TANGENTIALLY
(a round) is refused: the round itself would have to change.
Each vertex moves to where the moved curves of its two edges meet (a
neighbour's own map where that lands on the other curve: exact at a tangent
junction such as a chamfer plane along a cone's ruling). Side faces are built
on the neighbour's own surface, one per run of edges against the same face, so
the tidy-up merges them back into the neighbour and the face count stays.

Refusals (`Refused`, with a reason code and a point) are geometric facts the
user can act on; `NotThisClass` means "a neighbour this does not model": the
caller goes on to the next rung. Nothing here writes into the shapes it is
handed except the pcurves and tolerances of F's own edges on the new faces;
the caller hands it a private copy (builder `_private_copy`).
"""
import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Curve2d, BRepAdaptor_Surface
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeVertex, BRepBuilderAPI_MakeWire
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.BRepGProp import BRepGProp
from OCP.BRepLib import BRepLib
from OCP.BRepTools import BRepTools_WireExplorer
from OCP.GC import GC_MakeSegment
from OCP.GCPnts import GCPnts_AbscissaPoint
from OCP.GProp import GProp_GProps
from OCP.Geom import Geom_Circle, Geom_Line, Geom_Plane
from OCP.GeomAbs import GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Plane, GeomAbs_Torus
from OCP.GeomAPI import (GeomAPI_ExtremaCurveCurve, GeomAPI_IntSS, GeomAPI_ProjectPointOnCurve,
                         GeomAPI_ProjectPointOnSurf)
from OCP.ShapeFix import ShapeFix_Edge, ShapeFix_Face, ShapeFix_Shell, ShapeFix_Wire
from OCP.TopAbs import (TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_IN, TopAbs_ON, TopAbs_OUT,
                        TopAbs_REVERSED, TopAbs_WIRE)
from OCP.TopExp import TopExp, TopExp_Explorer
from OCP.TopTools import TopTools_IndexedDataMapOfShapeListOfShape
from OCP.TopoDS import TopoDS, TopoDS_Edge, TopoDS_Face, TopoDS_Shell, TopoDS_Solid, TopoDS_Wire
from OCP.gp import gp_Ax2, gp_Circ, gp_Dir, gp_Lin, gp_Pln, gp_Pnt, gp_Pnt2d, gp_Trsf, gp_Vec, gp_Vec2d

# A ruled cylinder or a torus counts as lying square to F when its axis misses
# by no more than this many times the edge's own tolerance across the edge
# (fitted axes on an import are off by 1e-5 rad: 6.6e-4 mm over a 57 mm fillet
# whose edge carries 3.7e-4).
AXIS_SLACK = 4.0
# A cylinder translates along its axis when |axis . n| reaches this (a shallower
# axis would carry the edge more than 20 x d sideways).
CYL_TRANSLATE_MIN = 0.05
# A round meets F tangentially when the sine of their angle at the edge is under
# this (1.1 degrees: a fitted round on an import is tangent to about 1e-3).
TANGENT_COS = 0.02
# A neighbour plane within this of lying flat on F (1 - cos^2) is tangent to it:
# there is no extension to build.
FLAT_MIN = 1e-3


class NotThisClass(Exception):
    """A neighbour or a configuration this construction does not model."""


class Refused(Exception):
    """A geometric reason the face cannot be offset this way (`code`, `at`)."""

    def __init__(self, code, at=None):
        super().__init__(code)
        self.code = code
        self.at = at


def _xyz(p):
    return (p.X(), p.Y(), p.Z())


def _faces_of_edges(shape_w):
    m = TopTools_IndexedDataMapOfShapeListOfShape()
    TopExp.MapShapesAndAncestors_s(shape_w, TopAbs_EDGE, TopAbs_FACE, m)
    return m


def _list(l):
    return list(l)


def _edges(shape):
    out, ex = [], TopExp_Explorer(shape, TopAbs_EDGE)
    while ex.More():
        out.append(ex.Current())
        ex.Next()
    return out


def _wires(face):
    out, ex = [], TopExp_Explorer(face, TopAbs_WIRE)
    while ex.More():
        out.append(TopoDS.Wire_s(ex.Current()))
        ex.Next()
    return out


def _curve(edge):
    ad = BRepAdaptor_Curve(edge)
    return BRep_Tool.Curve_s(edge, 0.0, 0.0), ad.FirstParameter(), ad.LastParameter()


def _basis(c):
    while c.DynamicType().Name() == "Geom_TrimmedCurve":
        c = c.BasisCurve()
    return c


def _v(p):
    return gp_Vec(p.X(), p.Y(), p.Z())


def _p(v):
    return gp_Pnt(v.X(), v.Y(), v.Z())


def _max_tol(face):
    return max([BRep_Tool.Tolerance_s(TopoDS.Edge_s(x)) for x in _edges(face)] or [1e-7])


class _Nb:
    """The neighbour across edge `e` of F, and the map that carries it to P'."""

    def __init__(self, face, edge, nv, p0, d):
        self.face = face
        # the untrimmed surface: a fitted face can sit on a trimmed one, and a
        # moved edge or a track lies past its trim by construction
        self.surf = BRep_Tool.Surface_s(face)
        while self.surf.DynamicType().Name() == "Geom_RectangularTrimmedSurface":
            self.surf = self.surf.BasisSurface()
        s = BRepAdaptor_Surface(face, True)
        self.type = s.GetType()
        tol = max(1e-7, BRep_Tool.Tolerance_s(edge))
        self.elen = GCPnts_AbscissaPoint.Length_s(BRepAdaptor_Curve(edge))
        if self.type == GeomAbs_Plane:
            m = gp_Vec(s.Plane().Axis().Direction())
            u = nv - m * nv.Dot(m)
            un = u.Dot(nv)
            if un < FLAT_MIN:
                raise Refused("flat", _xyz(BRep_Tool.Pnt_s(TopExp.FirstVertex_s(edge))))
            self.kind, self.T, self.pln = "trans", u * (d / un), s.Plane()
        elif self.type == GeomAbs_Cylinder:
            cy = s.Cylinder()
            a = gp_Vec(cy.Axis().Direction())
            an = a.Dot(nv)
            self.cyl = cy
            if abs(an) >= CYL_TRANSLATE_MIN:
                self.kind, self.T = "trans", a * (d / an)
            elif abs(an) * self.elen <= AXIS_SLACK * tol + 1e-6:
                self.kind = "rcyl"
            else:
                raise NotThisClass("oblique cylinder")
        elif self.type == GeomAbs_Cone:
            co = s.Cone()
            self.kind, self.apex = "scale", co.Apex()
            h = _v(p0).Subtracted(_v(self.apex)).Dot(nv)
            if abs(h) < 1e-6:
                raise NotThisClass("cone apex on the plane")
            self.k = (h + d) / h
            if self.k <= 1e-6:
                raise Refused("closes", _xyz(self.apex))
        elif self.type == GeomAbs_Torus:
            to = s.Torus()
            tilt = gp_Vec(to.Axis().Direction()).Crossed(nv).Magnitude()
            if tilt * (to.MajorRadius() + to.MinorRadius()) > AXIS_SLACK * tol + 1e-6:
                raise NotThisClass("tilted torus")
            self.kind, self.tor = "torus", to
        else:
            raise NotThisClass(f"surface type {self.type}")

    def trsf(self):
        t = gp_Trsf()
        if self.kind == "trans":
            t.SetTranslation(self.T)
        elif self.kind == "scale":
            t.SetScale(self.apex, self.k)
        else:
            return None
        return t


def _branch(nb, c, r, w, nv, m, d, p0):
    """The angle on the profile circle (centre c, radius r, plane of w and n) where it
    meets height d: the first reached from the edge's own angle, walking where the
    height goes towards d. A round F runs into tangentially is refused."""
    q = _v(m).Subtracted(c)
    theta0 = math.atan2(q.Dot(nv), q.Dot(w))
    s = (d - c.Subtracted(_v(p0)).Dot(nv)) / r
    if abs(s) > 1.0:
        raise Refused("round", _xyz(m))  # a convex round the moved plane never reaches
    a1 = math.asin(s)
    hp = math.cos(theta0)
    if abs(hp) <= TANGENT_COS:
        # F runs smoothly into this round. A convex one the moved plane never
        # meets; a concave one it would cut into a crease where the surfaces
        # were tangent: either way the round itself would have to change.
        raise Refused("round", _xyz(m))
    sgn = 1.0 if d * hp > 0 else -1.0
    best = None
    for t in (a1, math.pi - a1):
        trav = ((t - theta0) * sgn) % (2 * math.pi) or 2 * math.pi
        if best is None or trav < best[0]:
            best = (trav, t)
    if best[0] > math.pi:
        raise Refused("round", _xyz(m))
    return best[1]


def _moved_curve(nb, edge, nv, p0, d):
    """(curve, how): the neighbour's meet with P' for this edge: the edge's own curve
    carried by the map ("map"), a ruling line ("ruling") or a latitude circle."""
    c3, f, l = _curve(edge)
    if nb.kind in ("trans", "scale"):
        return c3.Transformed(nb.trsf()), "map"
    mid = c3.Value(0.5 * (f + l))
    if nb.kind == "rcyl":
        cy = nb.cyl
        a = gp_Vec(cy.Axis().Direction())
        w = a.Crossed(nv)
        w.Normalize()
        lo = _v(cy.Location())
        c = lo.Added(a * _v(mid).Subtracted(lo).Dot(a))
        r = cy.Radius()
        th = _branch(nb, c, r, w, nv, mid, d, p0)
        pt = c.Added(w * (r * math.cos(th))).Added(nv * (r * math.sin(th)))
        return Geom_Line(gp_Lin(_p(pt), gp_Dir(a))), "ruling"
    to = nb.tor
    O = _v(to.Location())
    ax = gp_Vec(to.Axis().Direction())
    qm = _v(mid).Subtracted(O)
    rad = qm.Subtracted(ax * qm.Dot(ax))
    if rad.Magnitude() < 1e-9:
        raise NotThisClass("edge on the torus axis")
    rad.Normalize()
    C = O.Added(rad * to.MajorRadius())
    th = _branch(nb, C, to.MinorRadius(), rad, nv, mid, d, p0)
    rho = to.MajorRadius() + to.MinorRadius() * math.cos(th)
    if rho <= 1e-6:
        raise Refused("closes", _xyz(mid))
    hz = C.Dot(nv) + to.MinorRadius() * math.sin(th)
    ctr = O.Added(nv * (hz - O.Dot(nv)))
    return Geom_Circle(gp_Circ(gp_Ax2(_p(ctr), gp_Dir(nv)), rho)), "latitude"


def _closest_on(curve, pnt):
    pr = GeomAPI_ProjectPointOnCurve(pnt, _basis(curve))
    return pr.NearestPoint() if pr.NbPoints() else None


def _meet(c1, c2, guess, tol):
    ex = GeomAPI_ExtremaCurveCurve(_basis(c1), _basis(c2))
    best = None
    for i in range(1, ex.NbExtrema() + 1):
        if ex.Distance(i) > tol:
            continue
        a, b = gp_Pnt(), gp_Pnt()
        ex.Points(i, a, b)
        mp = gp_Pnt(0.5 * (a.X() + b.X()), 0.5 * (a.Y() + b.Y()), 0.5 * (a.Z() + b.Z()))
        if best is None or mp.Distance(guess) < best[0]:
            best = (mp.Distance(guess), mp)
    return best[1] if best else None


def _param_near(curve, v, ref):
    pr = GeomAPI_ProjectPointOnCurve(BRep_Tool.Pnt_s(v), curve)
    if pr.NbPoints() == 0:
        raise NotThisClass("vertex off its moved curve")
    best = None
    for i in range(1, pr.NbPoints() + 1):
        u = pr.Parameter(i)
        if curve.IsPeriodic():
            u += curve.Period() * round((ref - u) / curve.Period())
        key = (round(pr.Distance(i), 9), abs(u - ref))
        if best is None or key < best[0]:
            best = (key, u)
    return best[1]


def _edge(curve, v1, v2, p1, p2):
    """Edge on `curve` from v1 (at p1) to v2 (at p2); a new vertex takes the gap."""
    B = BRep_Builder()
    gap = max(BRep_Tool.Pnt_s(v1).Distance(curve.Value(p1)), BRep_Tool.Pnt_s(v2).Distance(curve.Value(p2)))
    tol = max(1e-7, 1.01 * gap)
    e = TopoDS_Edge()
    B.MakeEdge(e, curve, tol)
    B.Add(e, v1.Oriented(TopAbs_FORWARD))
    B.Add(e, v2.Oriented(TopAbs_REVERSED))
    B.Range(e, p1, p2)
    for v in (v1, v2):
        if BRep_Tool.Tolerance_s(v) < tol:
            B.UpdateVertex(v, tol)
    return e


def _on_surf(surf, pnt, tol):
    pr = GeomAPI_ProjectPointOnSurf(pnt, surf)
    return pr.NbPoints() > 0 and pr.LowerDistance() <= tol


def _track(vA, vB, sA, sB, tol):
    """Edge from vertex vA to vB on surfaces sA and sB (sB None: sA only)."""
    pa, pb = BRep_Tool.Pnt_s(vA), BRep_Tool.Pnt_s(vB)
    straight = True
    for t in (0.25, 0.5, 0.75):
        q = gp_Pnt(pa.X() + t * (pb.X() - pa.X()), pa.Y() + t * (pb.Y() - pa.Y()), pa.Z() + t * (pb.Z() - pa.Z()))
        if not (_on_surf(sA, q, tol) and (sB is None or _on_surf(sB, q, tol))):
            straight = False
            break
    if straight:
        mk = BRepBuilderAPI_MakeEdge(GC_MakeSegment(pa, pb).Value(), vA, vB)
        if not mk.IsDone():
            raise NotThisClass("track edge")
        return mk.Edge()
    if sB is None:
        raise NotThisClass("track not straight")
    inter = GeomAPI_IntSS(sA, sB, 1e-7)
    if not inter.IsDone():
        raise NotThisClass("track intersection")
    for i in range(1, inter.NbLines() + 1):
        cv = inter.Line(i)
        ga, gb = GeomAPI_ProjectPointOnCurve(pa, cv), GeomAPI_ProjectPointOnCurve(pb, cv)
        if not ga.NbPoints() or not gb.NbPoints() or ga.LowerDistance() > tol or gb.LowerDistance() > tol:
            continue
        ua, ub = ga.LowerDistanceParameter(), gb.LowerDistanceParameter()
        mk = (BRepBuilderAPI_MakeEdge(cv, vA, vB, ua, ub) if ua < ub
              else BRepBuilderAPI_MakeEdge(cv, vB, vA, ub, ua))
        if mk.IsDone():
            return mk.Edge()
    raise NotThisClass("track branch")


def _uv_area(wire, face, nsamp=8):
    pts = []
    wx = BRepTools_WireExplorer(wire, face)
    while wx.More():
        ed = wx.Current()
        a2 = BRepAdaptor_Curve2d(ed, face)
        f, l = a2.FirstParameter(), a2.LastParameter()
        ts = [f + (l - f) * j / nsamp for j in range(nsamp)]
        if ed.Orientation() == TopAbs_REVERSED:
            ts = [l - (l - f) * j / nsamp for j in range(nsamp)]
        for t in ts:
            p = a2.Value(t)
            pts.append((p.X(), p.Y()))
        wx.Next()
    return 0.5 * sum(pts[i][0] * pts[(i + 1) % len(pts)][1] - pts[(i + 1) % len(pts)][0] * pts[i][1]
                     for i in range(len(pts)))


def _face_on(surf, wires, plane=False):
    """A face on `surf` bounded by `wires`: the outer one (largest |UV area|) counter-
    clockwise in UV, the others clockwise, pcurves added and put in one period. Built
    with BRep_Builder: MakeFace's own inside test guesses wrong on an unbounded cylinder."""
    s = Geom_Plane(surf) if plane else surf
    B = BRep_Builder()

    def mk(ws):
        f = TopoDS_Face()
        B.MakeFace(f, s, 1e-7)
        for w in ws:
            B.Add(f, w)
        return f
    f = mk(wires)
    if not plane:
        fe = ShapeFix_Edge()
        for x in _edges(f):
            fe.FixAddPCurve(TopoDS.Edge_s(x), f, False, 1e-7)
        for w in wires:
            ShapeFix_Wire(w, f, 1e-7).FixShifted()
    areas = [_uv_area(w, f) for w in wires]
    outer = max(range(len(wires)), key=lambda i: abs(areas[i]))
    fixed = [w if a * (1.0 if i == outer else -1.0) > 0 else TopoDS.Wire_s(w.Reversed())
             for i, (w, a) in enumerate(zip(wires, areas))]
    return mk([fixed[outer]] + [w for i, w in enumerate(fixed) if i != outer])


def _settle(f):
    """A freshly built face made valid without changing which edges it uses (they are
    shared): SameParameter, then the other wire sense, then ShapeFix_Face kept only when
    every edge is still one of its own."""
    if BRepCheck_Analyzer(f).IsValid():
        return f
    BRepLib.SameParameter_s(f, 1e-7)
    BRepLib.UpdateTolerances_s(f, False)
    if BRepCheck_Analyzer(f).IsValid():
        return f
    ws = _wires(f)
    if len(ws) == 1:
        g = TopoDS_Face()
        BRep_Builder().MakeFace(g, BRep_Tool.Surface_s(f), BRep_Tool.Tolerance_s(f))
        BRep_Builder().Add(g, ws[0].Reversed())
        if BRepCheck_Analyzer(g).IsValid():
            return g
    before = _edges(f)
    sfx = ShapeFix_Face(f)
    sfx.Perform()
    g = sfx.Face()
    if all(any(a.IsSame(b) for b in before) for a in _edges(g)) and BRepCheck_Analyzer(g).IsValid():
        return g
    return f


def _band(surf, es, eps, seam, swap=False):
    """A face all the way round a periodic surface between the closed chain `es` (F's
    wire, in wire order) and its moved copy `eps`, cut along `seam` (from the chain's
    first vertex to its moved copy). The seam's two pcurves are set here."""
    from OCP.Geom2d import Geom2d_BSplineCurve
    from OCP.TColgp import TColgp_Array1OfPnt2d
    from OCP.TColStd import TColStd_Array1OfInteger, TColStd_Array1OfReal
    B = BRep_Builder()
    f = TopoDS_Face()
    B.MakeFace(f, surf, 1e-7)
    pa, pb = BRep_Tool.Pnt_s(TopExp.FirstVertex_s(seam)), BRep_Tool.Pnt_s(TopExp.LastVertex_s(seam))
    va_ = GeomAPI_ProjectPointOnSurf(pa, surf).LowerDistanceParameters()[1]
    vb_ = GeomAPI_ProjectPointOnSurf(pb, surf).LowerDistanceParameters()[1]
    per = surf.UPeriod()
    fe = ShapeFix_Edge()
    for x in list(es) + list(eps):
        fe.FixAddPCurve(x, f, False, 1e-7)
    a2 = BRepAdaptor_Curve2d(es[0], f)
    u1, u2 = a2.Value(a2.FirstParameter()).X(), a2.Value(a2.LastParameter()).X()
    if es[0].Orientation() == TopAbs_REVERSED:
        u1, u2 = u2, u1
    uA = u1                                   # where the chain starts, in its own period
    uE = uA + (1.0 if u2 > u1 else -1.0) * per  # where walking it ends
    ad = BRepAdaptor_Curve(seam)
    t0, t1 = ad.FirstParameter(), ad.LastParameter()

    def pc(u):
        poles = TColgp_Array1OfPnt2d(1, 2)
        poles.SetValue(1, gp_Pnt2d(u, va_))
        poles.SetValue(2, gp_Pnt2d(u, vb_))
        knots = TColStd_Array1OfReal(1, 2)
        knots.SetValue(1, t0)
        knots.SetValue(2, t1)
        mult = TColStd_Array1OfInteger(1, 2)
        mult.SetValue(1, 2)
        mult.SetValue(2, 2)
        return Geom2d_BSplineCurve(poles, knots, mult, 1)
    if swap:
        B.UpdateEdge(seam, pc(uA), pc(uE), f, 1e-7)
    else:
        B.UpdateEdge(seam, pc(uE), pc(uA), f, 1e-7)
    lo, hi = min(uA, uE), max(uA, uE)
    for x in list(es) + list(eps):
        a2 = BRepAdaptor_Curve2d(x, f)
        um = a2.Value(0.5 * (a2.FirstParameter() + a2.LastParameter())).X()
        shift = 0.0
        while um + shift < lo - 1e-9:
            shift += per
        while um + shift > hi + 1e-9:
            shift -= per
        if shift:
            c2 = BRep_Tool.CurveOnSurface_s(x, f, 0.0, 0.0).Translated(gp_Vec2d(shift, 0.0))
            B.UpdateEdge(x, c2, f, BRep_Tool.Tolerance_s(x))
    w = TopoDS_Wire()
    B.MakeWire(w)
    for x in es:
        B.Add(w, x)
    B.Add(w, seam.Oriented(TopAbs_FORWARD))
    for x in reversed(eps):
        B.Add(w, x.Reversed())
    B.Add(w, seam.Oriented(TopAbs_REVERSED))
    g = TopoDS_Face()
    B.MakeFace(g, surf, 1e-7)
    B.Add(g, w)
    return g


def _into_height(N, e, nv, step=0.05):
    """Height along n of a point of N a small step in from the middle of its edge e:
    which side of F's plane the neighbour leaves on. None when it cannot tell."""
    from OCP.BRepTopAdaptor import BRepTopAdaptor_FClass2d
    try:
        a2 = BRepAdaptor_Curve2d(e, N)
        uv, tg = gp_Pnt2d(), gp_Vec2d()
        a2.D1(0.5 * (a2.FirstParameter() + a2.LastParameter()), uv, tg)
        if tg.Magnitude() < 1e-12:
            return None
        tg.Normalize()
        s = BRepAdaptor_Surface(N, True)
        cls = BRepTopAdaptor_FClass2d(N, 1e-9)
        P, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
        s.D1(uv.X(), uv.Y(), P, du, dv)
        for sgn in (1.0, -1.0):
            nu, nw = -tg.Y() * sgn, tg.X() * sgn
            dp = du * nu + dv * nw
            if dp.Magnitude() < 1e-12:
                continue
            k = step / dp.Magnitude()
            q2 = gp_Pnt2d(uv.X() + k * nu, uv.Y() + k * nw)
            if cls.Perform(q2) == TopAbs_IN:
                return gp_Vec(P, s.Value(q2.X(), q2.Y())).Dot(nv)
    except Exception:
        return None
    return None


def _overshoot_harmless(part_w, q, d, tol):
    """A point of W past the end of its neighbour meets nothing there when it lies in the
    body's own material for a join (d > 0) or outside the body for a cut."""
    from OCP.BRepClass3d import BRepClass3d_SolidClassifier
    st = BRepClass3d_SolidClassifier(part_w, q, tol).State()
    return st in ((TopAbs_IN, TopAbs_ON) if d > 0 else (TopAbs_OUT, TopAbs_ON))


def build(part_w, face_w, d):
    """The wedge solid W for planar face `face_w` of `part_w` moved by `d` (TopoDS)."""
    face_w = TopoDS.Face_s(face_w)
    sa = BRepAdaptor_Surface(face_w, True)
    if sa.GetType() != GeomAbs_Plane:
        raise NotThisClass("not a plane")
    pl = sa.Plane()
    n = pl.Axis().Direction()
    if face_w.Orientation() == TopAbs_REVERSED:
        n = n.Reversed()
    nv = gp_Vec(n)
    p0 = pl.Location()
    pl2 = gp_Pln(gp_Pnt(p0.X() + d * n.X(), p0.Y() + d * n.Y(), p0.Z() + d * n.Z()), n)
    e2f = _faces_of_edges(part_w)
    sides, moved_wires = [], []

    for wire in _wires(face_w):
        wx = BRepTools_WireExplorer(wire, face_w)
        edges, verts = [], []
        while wx.More():
            edges.append(wx.Current())
            verts.append(wx.CurrentVertex())
            wx.Next()
        k = len(edges)
        if k == 0:
            raise NotThisClass("empty wire")
        info = []
        for e in edges:
            if not e2f.Contains(e):
                raise NotThisClass("edge not in the body")
            fs = [x for x in _list(e2f.FindFromKey(e)) if not x.IsSame(face_w)]
            if len(fs) != 1:
                raise NotThisClass("non-manifold edge")
            N = TopoDS.Face_s(fs[0])
            nb = _Nb(N, e, nv, p0, d)
            cv, how = _moved_curve(nb, e, nv, p0, d)
            info.append((e, N, nb, cv, how))

        # moved vertices: verts[i] joins edges[i-1] to edges[i]
        vp = []
        for i in range(k):
            P = BRep_Tool.Pnt_s(verts[i])
            _ep, Np, nbp, cvp, _hp = info[i - 1]
            _en, Nn, nbn, cvn, _hn = info[i]
            tolv = max(1e-6, 2 * BRep_Tool.Tolerance_s(verts[i]))
            same = Np.IsSame(Nn)
            q = None
            if nbp.kind == "trans" and nbn.kind == "trans" and (
                    same or nbp.T.Subtracted(nbn.T).Magnitude() <= tolv):
                q = P.Translated(nbp.T if same else nbp.T.Added(nbn.T) * 0.5)
            elif (nbp.kind == "scale" and nbn.kind == "scale" and nbp.apex.Distance(nbn.apex) < 1e-9
                  and (same or abs(nbp.k - nbn.k) < 1e-12)):
                q = P.Scaled(nbp.apex, nbp.k)
            elif same:
                q = _closest_on(cvp, P)
            else:
                for nbx, cvo in ((nbp, cvn), (nbn, cvp)):
                    t = nbx.trsf()
                    if t is None:
                        continue
                    cand = P.Transformed(t)
                    pr = GeomAPI_ProjectPointOnCurve(cand, _basis(cvo))
                    if pr.NbPoints() and pr.LowerDistance() <= tolv:
                        q = cand
                        break
                if q is None:
                    q = _meet(cvp, cvn, _closest_on(cvp, P) or P, tolv)
                if q is None:
                    a, b = _closest_on(cvp, P), _closest_on(cvn, P)
                    if a is not None and b is not None and a.Distance(b) <= tolv:
                        q = a  # two edges on one line, split
            if q is None:
                raise Refused("apart", _xyz(P))
            vp.append(BRepBuilderAPI_MakeVertex(q).Vertex())

        # moved edges e'
        eprime = []
        for i in range(k):
            e, N, nb, cv, how = info[i]
            fwd = e.Orientation() != TopAbs_REVERSED
            va, vb = vp[i], vp[(i + 1) % k]
            pa, pb = BRep_Tool.Pnt_s(va), BRep_Tool.Pnt_s(vb)
            ea, eb = BRep_Tool.Pnt_s(verts[i]), BRep_Tool.Pnt_s(verts[(i + 1) % k])
            c3, f, l = _curve(e)
            if how == "map":
                t = nb.trsf()
                f2, l2 = cv.TransformedParameter(f, t), cv.TransformedParameter(l, t)
                if f2 > l2:
                    raise NotThisClass("parameter order")
                v1, v2 = (va, vb) if fwd else (vb, va)
                cvb = _basis(cv)
                if k == 1:
                    p1, p2 = f2, l2
                else:
                    p1, p2 = _param_near(cvb, v1, f2), _param_near(cvb, v2, l2)
                if p2 <= p1:
                    raise Refused("closes", _xyz(pa))
                ep = _edge(cvb, v1, v2, p1, p2)
                if not fwd:
                    ep.Reverse()
            elif how == "ruling":
                if k == 1:
                    raise NotThisClass("closed ruling")
                if pa.Distance(pb) < 1e-7 or gp_Vec(ea, eb).Dot(gp_Vec(pa, pb)) <= 0:
                    raise Refused("closes", _xyz(pa))
                ep = BRepBuilderAPI_MakeEdge(GC_MakeSegment(pa, pb).Value(), va, vb).Edge()
            else:
                if k == 1:
                    raise NotThisClass("closed latitude")
                ua = GeomAPI_ProjectPointOnCurve(pa, cv).LowerDistanceParameter()
                ub = GeomAPI_ProjectPointOnCurve(pb, cv).LowerDistanceParameter()
                ctr = cv.Circ().Location()
                em = c3.Value(0.5 * (f + l))
                se = (gp_Vec(ctr, ea).Crossed(gp_Vec(ctr, em)).Dot(nv)
                      + gp_Vec(ctr, em).Crossed(gp_Vec(ctr, eb)).Dot(nv))
                if se > 0:  # e runs counter-clockwise about n, as the circle's parameter does
                    if ub <= ua:
                        ub += 2 * math.pi
                    span = ub - ua
                    mk = BRepBuilderAPI_MakeEdge(cv, va, vb, ua, ub)
                else:
                    if ua <= ub:
                        ua += 2 * math.pi
                    span = ua - ub
                    mk = BRepBuilderAPI_MakeEdge(cv, vb, va, ub, ua)
                if not mk.IsDone() or span > 1.5 * math.pi:
                    raise Refused("closes", _xyz(pa))
                ep = mk.Edge()
                if se <= 0:
                    ep.Reverse()
            eprime.append(ep)

        # Where the neighbour leaves e TOWARDS P', e' must land on that face itself: past
        # its end the answer depends on faces further away (often flat facets left from a
        # mesh), which the wedge does not model, unless what W holds there meets nothing.
        for i in range(k):
            e, N, nb, cv, how = info[i]
            if nb.kind == "trans" and nb.T.Subtracted(nv * d).Magnitude() <= max(
                    BRep_Tool.Tolerance_s(e), 0.01 * abs(d)):
                continue  # a wall along n: W's side there is F's own prism wall
            h = _into_height(N, e, nv)
            if h is not None and h * d < 0:
                continue  # the neighbour runs away from P': it is extended
            tolc = max([1e-5 + 2e-3 * abs(d), 2 * BRep_Tool.Tolerance_s(e),
                        BRep_Tool.Tolerance_s(vp[i]), BRep_Tool.Tolerance_s(vp[(i + 1) % k]),
                        1.01 * _max_tol(N)])
            ad = BRepAdaptor_Curve(eprime[i])
            for q in (BRep_Tool.Pnt_s(vp[i]), BRep_Tool.Pnt_s(vp[(i + 1) % k]),
                      ad.Value(0.5 * (ad.FirstParameter() + ad.LastParameter()))):
                if BRepClass_FaceClassifier(N, q, tolc).State() in (TopAbs_IN, TopAbs_ON):
                    continue
                if not _overshoot_harmless(part_w, q, d, tolc):
                    raise Refused("past", _xyz(q))

        # side faces: one per run of edges against the same neighbour face
        starts = [i for i in range(k) if not info[i - 1][1].IsSame(info[i][1])]
        if not starts:
            nb = info[0][2]
            if nb.kind not in ("trans", "scale") or nb.type == GeomAbs_Plane:
                raise NotThisClass("closed wire on this neighbour")
            seam = _track(verts[0], vp[0], nb.surf, None,
                          max(1e-6, 2 * BRep_Tool.Tolerance_s(verts[0]), 1.01 * _max_tol(info[0][1])))
            band = _band(nb.surf, edges, eprime, seam)
            if not BRepCheck_Analyzer(band).IsValid():
                band = _band(nb.surf, edges, eprime, seam, swap=True)
            band = _settle(band)
            if not BRepCheck_Analyzer(band).IsValid():
                raise NotThisClass("band")
            sides.append(band)
        else:
            tracks = {}
            for i in starts:
                # as exact as the two neighbours' own edges say they are
                tracks[i] = _track(verts[i], vp[i], info[i - 1][2].surf, info[i][2].surf,
                                   max(1e-6, 2 * BRep_Tool.Tolerance_s(verts[i]),
                                       1.01 * _max_tol(info[i - 1][1]), 1.01 * _max_tol(info[i][1])))
            for gi, i0 in enumerate(starts):
                i1 = starts[(gi + 1) % len(starts)]
                idx, j = [], i0
                while True:
                    idx.append(j)
                    j = (j + 1) % k
                    if j == i1:
                        break
                nb = info[i0][2]
                mw = BRepBuilderAPI_MakeWire()
                for j in idx:
                    mw.Add(info[j][0])
                mw.Add(tracks[i1])
                for j in reversed(idx):
                    mw.Add(eprime[j])
                mw.Add(tracks[i0])
                if not mw.IsDone():
                    raise NotThisClass("side wire")
                sf = (_face_on(nb.pln, [mw.Wire()], plane=True) if nb.type == GeomAbs_Plane
                      else _face_on(nb.surf, [mw.Wire()]))
                sides.append(_settle(sf))
        mw = BRepBuilderAPI_MakeWire()
        for x in eprime:
            mw.Add(x)
        if not mw.IsDone():
            raise NotThisClass("moved wire")
        moved_wires.append(mw.Wire())

    top = _settle(_face_on(pl2, moved_wires, plane=True))
    an = BRepCheck_Analyzer(top)
    if not an.IsValid():
        from OCP.BRepCheck import BRepCheck_IntersectingWires, BRepCheck_SelfIntersectingWire
        res = an.Result(top)
        bad = [x for x in res.Status()] if res is not None else []
        crossing = any(x in (BRepCheck_IntersectingWires, BRepCheck_SelfIntersectingWire) for x in bad)
        g = GProp_GProps()
        BRepGProp.SurfaceProperties_s(face_w, g)
        if crossing:
            raise Refused("cross", _xyz(g.CentreOfMass()))
        raise NotThisClass("top face")
    B = BRep_Builder()
    shell = TopoDS_Shell()
    B.MakeShell(shell)
    B.Add(shell, face_w)
    for sf in sides:
        B.Add(shell, sf)
    B.Add(shell, top)
    fs = ShapeFix_Shell(shell)
    fs.FixFaceOrientation(shell)
    if fs.NbShells() != 1:
        raise NotThisClass("shell")
    sol = TopoDS_Solid()
    B.MakeSolid(sol)
    B.Add(sol, fs.Shell())
    BRepLib.OrientClosedSolid_s(sol)
    if not BRepCheck_Analyzer(sol).IsValid():
        raise NotThisClass("wedge not valid")
    return sol
