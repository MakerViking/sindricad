"""A Join or a Cut never writes into the bodies it reaches (chain fuzz c046).

Round 2's edit-chain fuzz, chain c046 (enclosure-0000 imported): a sketch
rectangle joined onto a thickened body raised the tolerance of 4 elements of
that body IN PLACE (3.3e-6 -> 6.3e-6 mm), so every rebuild-cache snapshot
holding it changed. An extrude's Join / Cut / Intersect reaches every visible
body its solid overlaps, bodies the feature does not name, so the rebuild
loop's private copy (`_COPY_FIRST`) never covered them, and `_serial_bool`
runs OCCT's destructive boolean on its arguments.

OCCT writes into its arguments only when a boolean needs looser tolerances
(the real chain needs an imported, thickened body), so here the boolean is
made to do it on purpose, as `test_edit_inputs_untouched` does for Thicken:
the bodies held from before the feature must not see it.

Run:  uv run python test_join_inputs_untouched.py
"""

import os
import tempfile

os.environ["SINDRI_BLOB_DIR"] = tempfile.mkdtemp(prefix="join_inputs_blobs_")
os.environ.setdefault("SINDRI_DISK_CACHE", "0")

import builder  # noqa: E402
from OCP.BRep import BRep_Builder  # noqa: E402
from OCP.BRepTools import BRepTools  # noqa: E402
from OCP.ShapeAnalysis import ShapeAnalysis_ShapeTolerance  # noqa: E402
from OCP.TopAbs import TopAbs_SHAPE, TopAbs_VERTEX  # noqa: E402
from OCP.TopExp import TopExp_Explorer  # noqa: E402
from OCP.TopoDS import TopoDS  # noqa: E402

PASS = "✓"


def _tol(w):
    return ShapeAnalysis_ShapeTolerance().Tolerance(w, 1, TopAbs_SHAPE)


def _bytes(w):
    with tempfile.TemporaryDirectory() as d:
        fn = os.path.join(d, "shape.brep")
        BRepTools.Write_s(w, fn)
        with open(fn, "rb") as fh:
            return fh.read()


class _Writes:
    """`builder._serial_bool`, made to write into its arguments first (vertex
    tolerances to 2 um: under the tolerance guard's 10 um floor, so the
    feature itself still builds), the way OCCT's destructive boolean can."""

    def __enter__(self):
        self.real = builder._serial_bool

        def writes(base, tool, kind, **kw):
            for s in [base] + (list(tool) if isinstance(tool, (list, tuple)) else [tool]):
                ex = TopExp_Explorer(s.wrapped, TopAbs_VERTEX)
                while ex.More():
                    BRep_Builder().UpdateVertex(TopoDS.Vertex_s(ex.Current()), 0.002)
                    ex.Next()
            return self.real(base, tool, kind, **kw)

        builder._serial_bool = writes
        return self

    def __exit__(self, *exc):
        builder._serial_bool = self.real
        return False


def _rect(z, x, y, w, h, normal=1):
    """A sketch on z = `z` holding one w x h rectangle CENTRED at (x, y)."""
    return {"id": f"s{z}{x}", "type": "sketch",
            "plane": {"origin": [0, 0, z], "normal": [0, 0, normal], "xdir": [1, 0, 0]},
            "entities": [{"type": "rectangle", "id": "r", "x": x, "y": y, "width": w, "height": h}]}


BOX = {"id": "b", "type": "box", "length": 40, "width": 30, "height": 10}
# A box with a 12 x 12 through hole, 10,560 mm3: a body a feature made (the
# rebuild hands a bare primitive's resume a body the Join does not read).
HOLED = [BOX, _rect(5, -6, -6, 12, 12),
         {"id": "h", "type": "extrude", "sketch": "s5-6", "distance": -10, "operation": "cut"}]
HOLED_V = 40 * 30 * 10 - 12 * 12 * 10


def _fresh():
    """Each leg starts from an empty rebuild cache: a leg run after another
    must not inherit the bodies an earlier leg's boolean wrote into (the Cut
    legs passed on the old code in file order, verify-e 2026-11-24)."""
    builder._CACHE = {"feature_sigs": [], "snaps": [], "global_sig": None}


def _held(base):
    _fresh()
    _p, err, bodies = builder.rebuild_cached({"parameters": {}, "features": base})
    assert not err, err
    return [(b["id"], b["shape"].wrapped, _tol(b["shape"].wrapped), _bytes(b["shape"].wrapped))
            for b in bodies]


def _untouched(held, what):
    for bid, w, tol, data in held:
        assert _tol(w) == tol and _bytes(w) == data, (
            f"{what} wrote into {bid}, held from before it: tolerance {tol:.1e} -> {_tol(w):.1e}")


def test_a_join_never_writes_into_the_body_it_reaches():
    """RED before the fix: body1, held from before the Join, at 2e-3 mm."""
    base = HOLED
    held = _held(base)
    join = [_rect(5, 8, -5, 10, 10),
            {"id": "e1", "type": "extrude", "sketch": "s58", "distance": 2, "operation": "join"}]
    with _Writes():
        _p, err, bodies = builder.rebuild_cached({"parameters": {}, "features": base + join})
    assert not err, err
    _untouched(held, "the Join")
    want = HOLED_V + 10 * 10 * 2
    assert len(bodies) == 1 and abs(bodies[0]["shape"].volume - want) < 1e-6, bodies[0]["shape"].volume
    print(f"{PASS} a Join leaves the body it reached as it was ({want} mm3 built)")


def test_a_cut_that_removes_nothing_leaves_the_bodies_bit_identical():
    """A Cut whose solid overlaps the body's BOX but no material (it runs down
    a through hole) is refused; the body must come back bit for bit. RED
    before the fix: the refused Cut had written into it."""
    hole = HOLED
    held = _held(hole)
    miss = [_rect(5, -3, -3, 6, 6),
            {"id": "c", "type": "extrude", "sketch": "s5-3", "distance": -10, "operation": "cut"}]
    with _Writes():
        _p, err, bodies = builder.rebuild_cached({"parameters": {}, "features": hole + miss})
    assert err and err[0]["feature_id"] == "c", err
    _untouched(held, "the refused Cut")
    assert _bytes(bodies[0]["shape"].wrapped) == held[0][3], "a refused Cut changed the body"
    print(f"{PASS} a Cut that removes nothing leaves the body bit-identical ({err[0]['message'][:50]})")


def test_a_cut_never_writes_into_the_body_it_reaches():
    """RED before the fix, as the Join."""
    base = HOLED
    held = _held(base)
    cut = [_rect(5, 8, -5, 10, 10),
           {"id": "c", "type": "extrude", "sketch": "s58", "distance": -3, "operation": "cut"}]
    with _Writes():
        _p, err, bodies = builder.rebuild_cached({"parameters": {}, "features": base + cut})
    assert not err, err
    _untouched(held, "the Cut")
    want = HOLED_V - 10 * 10 * 3
    assert abs(bodies[0]["shape"].volume - want) < 1e-6, bodies[0]["shape"].volume
    print(f"{PASS} a Cut leaves the body it reached as it was ({want} mm3 left)")


def test_a_join_bridging_two_bodies_still_merges_both():
    """Guard: the copies are the bodies, so a Join reaching two of them still
    makes one body of all three pieces, and a third body it never reached is
    as it was."""
    feats = [BOX,
             {"id": "b2", "type": "box", "length": 40, "width": 30, "height": 10, "x": 60},
             {"id": "b3", "type": "box", "length": 10, "width": 10, "height": 10, "x": 200}]
    _p, err, before = builder.rebuild_cached({"parameters": {}, "features": feats})
    assert not err and len(before) == 3, (err, len(before))
    third = [b for b in before if abs(b["shape"].center().X - 200) < 1e-6][0]["shape"].wrapped
    bridge = [_rect(0, 30, 0, 40, 10),  # centred: x 10..50, into both boxes and across the gap
              {"id": "j", "type": "extrude", "sketch": "s030", "distance": 7, "operation": "join"}]
    _p, err, after = builder.rebuild_cached({"parameters": {}, "features": feats + bridge})
    assert not err, err
    assert len(after) == 2, len(after)
    big = max(after, key=lambda b: b["shape"].volume)["shape"]
    want = 2 * 40 * 30 * 10 + 40 * 10 * 7 - 2 * 10 * 10 * 5  # the prism, less what lies in the boxes
    assert abs(big.volume - want) < 1e-6, (big.volume, want)
    kept = [b for b in after if abs(b["shape"].center().X - 200) < 1e-6][0]["shape"].wrapped
    assert _bytes(kept) == _bytes(third), "the Join changed a body it never reached"
    print(f"{PASS} a Join bridging two bodies merges them ({want} mm3), the third is as it was")


def test_a_combine_never_writes_into_its_bodies():
    """Combine hands the target to `_serial_bool` too (review 2026-11-24:
    a Combine cut took body1 from 1e-7 to 2e-3 mm in place). Named tools and
    unnamed ones (every other solid). RED before: body1 written into."""
    feats = [BOX, {"id": "b2", "type": "box", "length": 10, "width": 10, "height": 30, "x": 15}]
    for comb, want in (({"id": "cb", "type": "combine", "operation": "cut", "target": "body1",
                         "tools": ["body2"]}, 40 * 30 * 10 - 10 * 10 * 10),
                       ({"id": "cb", "type": "combine", "operation": "join"},
                        40 * 30 * 10 + 10 * 10 * 30 - 10 * 10 * 10)):
        held = _held(feats)
        with _Writes():
            _p, err, bodies = builder.rebuild_cached({"parameters": {}, "features": feats + [comb]})
        assert not err, err
        _untouched(held, f"the Combine {comb['operation']}")
        got = [round(b["shape"].volume, 6) for b in bodies]
        assert abs(max(got) - want) < 1e-6, (got, want)
    print(f"{PASS} a Combine cut and join leave the bodies they read as they were")


def test_a_thread_reach_probe_never_writes_into_the_body():
    """`_helix_reaches` cuts a probe cylinder out of every body it meets to
    read a volume: on a copy. RED before: the body held from before it at
    2e-3 mm."""
    from build123d import Plane, Solid, Vector

    feats = [BOX]
    held = _held(feats)
    _p, _e, bodies = builder.rebuild_cached({"parameters": {}, "features": feats})
    prof = Solid.make_box(1, 1, 1, Plane((0, 0, 4.5)))
    with _Writes():
        builder._helix_reaches(prof, 2, Vector(0, 0, 0), Vector(0, 0, 1), 1.0, bodies, 1e-6)
    _untouched(held, "the thread's reach probe")
    print(f"{PASS} the thread's reach probe leaves the body as it was")


def test_the_bodies_a_join_may_reach_are_walked_with_ticks():
    """The candidate walk runs the exact box of every body (cold on the first
    boolean after opening: 95.5 s over the 3,072-body assembly), so it must
    tick per body or the stall watchdog reaps the worker. 300 bodies, each
    cold box made to cost 2 ms. RED before: longest gap 0.64 s."""
    import time

    _fresh()
    n = 300
    feats = [{"id": f"b{i}", "type": "box", "length": 4, "width": 4, "height": 4,
              "x": 6 * (i % 20), "y": 6 * (i // 20)} for i in range(n)]
    feats += [_rect(2, 0, 0, 3, 3), {"id": "j", "type": "extrude", "sketch": "s20", "distance": 5,
                                     "operation": "join"}]
    real, seen, ticks = builder.bbox_of, set(), []

    def slow(shape):
        if id(shape) not in seen:
            seen.add(id(shape))
            time.sleep(0.002)
        return real(shape)

    old_cb = getattr(builder, "on_feature_tick", None)
    builder.bbox_of = slow
    builder.on_feature_tick = lambda i: ticks.append(time.perf_counter())
    try:
        builder._BBOX_MEMO.clear()
        t0 = time.perf_counter()
        _p, err, bodies = builder.rebuild({"parameters": {}, "features": feats})
        t1 = time.perf_counter()
    finally:
        builder.bbox_of = real
        builder.on_feature_tick = old_cb
    assert not err and len(bodies) == n, (err, len(bodies))
    ts = [t0] + ticks + [t1]
    gap = max(b - a for a, b in zip(ts, ts[1:]))
    assert gap < 0.25, f"{gap:.3f} s without a tick over {n} bodies"
    print(f"{PASS} a Join over {n} bodies ticks throughout (longest gap {gap:.3f} s)")


def test_a_joins_private_copies_are_not_kept_alive():
    """`_BBOX_MEMO` holds every shape it boxed: the private copies a Join or
    Cut makes stayed in it until its 20,000-entry cap (5.9 MB per copy of the
    phone case). RED before: 6 of 6 copies pinned."""
    import gc

    _fresh()
    feats = [{"id": "b0", "type": "box", "length": 40, "width": 40, "height": 4}]
    for i in range(6):
        feats += [_rect(2, -15 + 5 * i, 0, 3, 3),
                  {"id": f"j{i}", "type": "extrude", "sketch": f"s2{-15 + 5 * i}",
                   "distance": 5 if i % 2 == 0 else -1, "operation": "join" if i % 2 == 0 else "cut"}]
    made, real = [], builder._private_copy

    def rec(shapes):
        out, c = real(shapes)
        made.extend(x for x in out if x is not None)  # held here: ids are reused once freed
        return out, c

    builder._private_copy = rec
    try:
        _p, err, _bodies = builder.rebuild({"parameters": {}, "features": feats})
    finally:
        builder._private_copy = real
    assert not err, err
    gc.collect()
    pinned = [c for c in made if builder._BBOX_MEMO.get(id(c), (None,))[0] is c]
    assert made and not pinned, f"{len(pinned)} of {len(made)} private copies kept alive by _BBOX_MEMO"
    print(f"{PASS} {len(made)} private copies of Join/Cut targets, none kept alive by the box memo")


if __name__ == "__main__":
    test_a_join_never_writes_into_the_body_it_reaches()
    test_a_cut_that_removes_nothing_leaves_the_bodies_bit_identical()
    test_a_cut_never_writes_into_the_body_it_reaches()
    test_a_join_bridging_two_bodies_still_merges_both()
    test_a_combine_never_writes_into_its_bodies()
    test_a_thread_reach_probe_never_writes_into_the_body()
    test_the_bodies_a_join_may_reach_are_walked_with_ticks()
    test_a_joins_private_copies_are_not_kept_alive()
    print("\nall join/cut input tests passed")
