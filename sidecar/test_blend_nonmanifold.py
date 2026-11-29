"""A fillet or chamfer can never kill the worker on a non-manifold edge.

Run: uv run python test_blend_nonmanifold.py

Field case (a user's document, f27): two parts of one body touched along a
single edge, so FOUR faces shared it. OCCT's fillet on that edge is a SIGSEGV,
not an exception. The combined call was probed in a child, but it raised
cleanly; the per-edge fallback (`_sequential_blend`) and the failure report
(`_report_edge_failures`) then ran the single-edge call IN the worker, and the
worker died. The reply went fatal and the previous model stayed on screen.

Two guards, both entered through `rebuild`, the server's entry point, on a
synthetic body (two boxes joined along one shared edge, no user data):
  (a) an edge not shared by exactly two faces is refused before any kernel
      call, with its own coded message and a red edge;
  (b) every single-edge kernel call in the fallback goes through the probe
      child, so a crash there costs the feature, never the worker.
"""

import os
import time

os.environ.setdefault("SINDRI_DISK_CACHE", "0")

import builder  # noqa: E402
import errors  # noqa: E402
from builder import rebuild  # noqa: E402

PASS = "  ok"


def _rect(i, x0, y0, x1, y1):
    pts = [(x0, y0, x1, y0), (x1, y0, x1, y1), (x1, y1, x0, y1), (x0, y1, x0, y0)]
    return [{"type": "line", "id": f"{i}{k}", "x1": a, "y1": b, "x2": c, "y2": d}
            for k, (a, b, c, d) in enumerate(pts)]


# Two 10 mm cubes that touch ONLY along the vertical edge x=10, y=10: one body,
# two solids, four faces on that edge.
TOUCHING = [
    {"id": "s", "type": "sketch", "plane": "XY",
     "entities": _rect("a", 0, 0, 10, 10) + _rect("b", 10, 10, 20, 20)},
    {"id": "e1", "type": "extrude", "sketch": "s", "regions": [[5, 5, 0]], "distance": 10, "operation": "new"},
    {"id": "e2", "type": "extrude", "sketch": "s", "regions": [[15, 15, 0]], "distance": 10, "operation": "join"},
]
BOX = [
    {"id": "s", "type": "sketch", "plane": "XY", "entities": _rect("a", 0, 0, 10, 10)},
    {"id": "e1", "type": "extrude", "sketch": "s", "regions": [[5, 5, 0]], "distance": 10, "operation": "new"},
]


def _edge(p):
    return {"kind": "edge", "by": "nearest", "point": list(p)}


SHARED = _edge((10, 10, 5))  # the four-face edge
TOP_A, TOP_B = _edge((5, 0, 10)), _edge((5, 10, 10))  # ordinary edges of the first cube


def _blend(kind, size, *edges, fid="f4"):
    key = "radius" if kind == "fillet" else "distance"
    return {"id": fid, "type": kind, key: size, "edges": list(edges)}


def _build(base, *features):
    diags = []
    _part, errs, bodies = rebuild({"parameters": {}, "features": [*base, *features]}, diagnostics=diags)
    return errs, bodies, diags


def _shape_of(bodies):
    assert len(bodies) == 1, bodies
    sh = bodies[0]["shape"]
    return len(sh.solids()), len(sh.faces()), sh.is_valid


def test_the_shared_edge_is_refused_not_a_crash():
    base_errs, base_bodies, _ = _build(TOUCHING)
    assert base_errs == [] and _shape_of(base_bodies) == (2, 12, True), _shape_of(base_bodies)
    for kind, size in (("fillet", 1), ("chamfer", 1)):
        errs, bodies, diags = _build(TOUCHING, _blend(kind, size, SHARED))
        assert len(errs) == 1 and errs[0]["feature_id"] == "f4", errs
        assert errs[0].get("code") == errors.BLEND_EDGE_NOT_TWO_FACES, errs
        assert "more than two faces" in errs[0]["message"], errs[0]["message"]
        assert "(10, 10, 5)" in errs[0]["message"], errs[0]["message"]  # it names the edge
        assert _shape_of(bodies) == (2, 12, True), _shape_of(bodies)  # nothing half-applied
        bad = [d for d in diags if d.get("kind") == "edgeOpFailed" and d.get("feature_id") == "f4"]
        assert bad and bad[0]["reason"] == "non-manifold" and bad[0]["failed"][0]["mid"] == [10.0, 10.0, 5.0], diags
    print(PASS, "a fillet and a chamfer on the four-face edge are refused with a code, a name and a red edge")


def test_the_shared_edge_among_good_ones_refuses_the_whole_feature():
    # The kernel raised on this combination before it crashed on the single edge.
    errs, bodies, _d = _build(TOUCHING, _blend("fillet", 1, SHARED, _edge((5, 10, 10)), _edge((10, 5, 10))))
    assert len(errs) == 1 and errs[0].get("code") == errors.BLEND_EDGE_NOT_TWO_FACES, errs
    assert _shape_of(bodies) == (2, 12, True)
    print(PASS, "one four-face edge among ordinary ones refuses the feature, no partial blend")


def test_an_ordinary_edge_of_the_same_body_still_blends():
    errs, bodies, _d = _build(TOUCHING, _blend("fillet", 1, _edge((5, 0, 10))))
    assert errs == [], errs
    assert _shape_of(bodies) == (2, 13, True), _shape_of(bodies)
    print(PASS, "an ordinary edge of the touching body still fillets (13 faces)")


def test_a_full_box_fillet_is_unchanged():
    edges = [_edge(p) for p in [
        (5, 0, 0), (5, 10, 0), (0, 5, 0), (10, 5, 0), (5, 0, 10), (5, 10, 10), (0, 5, 10), (10, 5, 10),
        (0, 0, 5), (10, 0, 5), (0, 10, 5), (10, 10, 5)]]
    errs, bodies, _d = _build(BOX, _blend("fillet", 1, *edges))
    assert errs == [] and _shape_of(bodies) == (1, 26, True), (errs, _shape_of(bodies))
    print(PASS, "all 12 edges of a box fillet to 26 faces, valid")


def _fail_combined_calls(monkey):
    """Make the combined kernel call raise, as it does on the user's body, so the
    per-edge fallback runs. Single-edge calls go through untouched."""
    real = builder.fillet

    def picky(edges, radius):
        if len(list(edges)) > 1:
            raise ValueError("only 2 faces (forced)")
        return real(edges, radius=radius)

    monkey.append((builder, "fillet", real))
    builder.fillet = picky


def _restore(monkey):
    for mod, name, val in monkey:
        setattr(mod, name, val)
    # A faked crash is remembered per body and edge; do not leak it to the next test.
    builder._BLEND_PROBE_CRASHED.clear()
    builder._BLEND_PROBE_CACHE.clear()


def test_the_fallback_runs_each_edge_through_the_probe():
    monkey, calls = [], []
    real_probe = builder._probe_blend
    _fail_combined_calls(monkey)

    def spy(shape, edges, kind, size):
        calls.append(len(edges))
        return real_probe(shape, edges, kind, size)

    monkey.append((builder, "_probe_blend", real_probe))
    builder._probe_blend = spy
    try:
        errs, bodies, _d = _build(BOX, _blend("fillet", 1, TOP_A, TOP_B))
    finally:
        _restore(monkey)
    assert errs == [], errs
    assert _shape_of(bodies) == (1, 8, True), _shape_of(bodies)
    assert calls.count(1) >= 2, calls  # one probe per single-edge call
    print(PASS, f"the per-edge fallback probes every edge in the child (single-edge probes: {calls.count(1)})")


def test_a_crash_in_the_fallback_costs_the_feature_not_the_worker():
    monkey, kernel = [], []
    _fail_combined_calls(monkey)
    real_ask = builder._blend_probe_ask
    real_fillet = builder.fillet

    def crashing_ask(rec, brep):
        return "crashed" if rec.get("idxs") and len(rec["idxs"]) == 1 else real_ask(rec, brep)

    def counting(edges, radius):
        if len(list(edges)) == 1:
            kernel.append(1)  # a single-edge kernel call reached the WORKER
        return real_fillet(edges, radius=radius)

    monkey.append((builder, "_blend_probe_ask", real_ask))
    builder._blend_probe_ask = crashing_ask
    # `picky` (installed above) wraps the real fillet; count what reaches it.
    picky = builder.fillet

    def both(edges, radius):
        if len(list(edges)) > 1:
            return picky(edges, radius)
        kernel.append(1)
        return picky(edges, radius)

    builder.fillet = both
    try:
        errs, bodies, diags = _build(BOX, _blend("fillet", 1, TOP_A, TOP_B))
    finally:
        _restore(monkey)
    assert len(errs) == 1 and errs[0]["feature_id"] == "f4", errs
    assert kernel == [], "a single-edge kernel call ran in the worker although the probe said it crashes"
    assert _shape_of(bodies) == (1, 6, True), _shape_of(bodies)  # the box, untouched
    assert any(d.get("kind") == "edgeOpFailed" and d.get("feature_id") == "f4" for d in diags), diags
    print(PASS, "a probe that reports a crash fails the feature; no single-edge call runs in the worker")


def test_the_check_costs_next_to_nothing():
    edges = [_edge(p) for p in [
        (5, 0, 0), (5, 10, 0), (0, 5, 0), (10, 5, 0), (5, 0, 10), (5, 10, 10), (0, 5, 10), (10, 5, 10),
        (0, 0, 5), (10, 0, 5), (0, 10, 5), (10, 10, 5)]]
    _build(BOX, _blend("fillet", 1, *edges))  # warm
    t0 = time.perf_counter()
    _build(BOX, _blend("fillet", 1, *edges))
    with_check = time.perf_counter() - t0
    real = builder._edges_not_between_two_faces
    builder._edges_not_between_two_faces = lambda shape, es: []
    try:
        t0 = time.perf_counter()
        _build(BOX, _blend("fillet", 1, *edges))
        without = time.perf_counter() - t0
    finally:
        builder._edges_not_between_two_faces = real
    print(PASS, f"12-edge box fillet rebuild: {with_check * 1000:.0f} ms with the check, {without * 1000:.0f} ms without")
    assert with_check < without + 0.25, (with_check, without)


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
    print("all ok")
