"""WebSocket transport smoke test — starts the server in-process, connects a
client, sends a rebuild request, asserts a matched-id mesh reply. Also covers
the opt-in binary mesh frame (encoder unit test + binary-vs-JSON equality over
the real socket).

Run:  uv run python test_ws.py
"""

import asyncio
import json
import os
import socket
import struct
import subprocess
import sys

import numpy as np
import websockets

import _testport  # noqa: F401  (free port, never the live 8765)
import server
from server import handle, HOST, PORT
from test_smoke import EXAMPLE

# The server requires the per-launch token (security round). In-process test:
# set it directly and dial with ?token=… (no Origin header → origin check skipped).
server._TOKEN = "test-token"
URL = f"ws://{HOST}:{PORT}?token=test-token"


def _decode_binary_frame(frame):
    """Python mirror of client.ts handleBinaryReply — used only by tests."""
    assert isinstance(frame, (bytes, bytearray)), "expected a binary frame"
    (header_len,) = struct.unpack_from("<I", frame, 0)
    header = json.loads(frame[4:4 + header_len].decode("utf-8"))
    offset = 4 + header_len + ((-header_len) % 4)
    views = []
    for meta in header["result"].get("$buffers", []):
        n = meta["len"]
        dt = np.dtype("<f4") if meta["dtype"] == "f32" else np.dtype("<u4")
        views.append(np.frombuffer(frame, dtype=dt, count=n, offset=offset))
        offset += n * 4
    for b in header["result"].get("bodies", []):
        if b.get("unchanged"):
            continue
        for field in ("positions", "normals", "indices", "faceIds"):
            if field in b and isinstance(b[field], dict):
                b[field] = views[b[field]["$buf"]]
        # packed edge polylines (server._pack_edges) — expand to the same list
        # the JSON reply carries, exactly as client.ts handleBinaryReply does
        ed = b.get("edges")
        if isinstance(ed, dict):
            pts = views[ed["$pts"]["$buf"]]
            counts = views[ed["$counts"]["$buf"]]
            out, o = [], 0
            for n in counts.tolist():
                pl = [[float(pts[o + k * 3 + j]) for j in range(3)] for k in range(n)]
                o += n * 3
                out.append({"points": pl, "body": ed["body"]}
                           if ed.get("body") is not None else {"points": pl})
            b["edges"] = out
    header["result"].pop("$buffers", None)
    return header


def _one_body_res(**over):
    """The minimal protocol-2 result the encoder accepts, with `over` replacing
    fields. Four tests built this literal by hand; a drifting copy still passes."""
    body = {"id": "b1", "name": "A", "etag": "e1",
            "positions": [0.0, 0.0, 0.0], "indices": [0],
            "faceIds": [0], "faceCount": 1}
    body.update(over)
    return {"protocol": 2, "bodies": [body]}


def test_encoder_unit():
    """_encode_binary_reply round-trips a synthetic result exactly (u32) /
    within f32 precision (floats); stubs and non-mesh fields ride the header."""
    res = {
        "protocol": 2,
        "bodies": [
            {"id": "b1", "name": "A", "etag": "e1",
             "positions": [0.125, -2.5, 3e5, 1.0, 2.0, 3.0],
             "normals": [0.0, 0.0, 1.0, 0.0, 1.0, 0.0],
             "indices": [0, 1, 0], "faceIds": [7],
             "faceOwners": ["f1"], "edges": [], "faceCount": 8},
            {"id": "b2", "name": "B", "etag": "e2", "unchanged": True},
        ],
        "bbox": {"min": [0, 0, 0], "max": [1, 1, 1]},
    }
    frame = server._encode_binary_reply("rq", res)
    out = _decode_binary_frame(frame)
    assert out["id"] == "rq" and out["ok"] is True
    b1, b2 = out["result"]["bodies"]
    assert np.allclose(b1["positions"], res["bodies"][0]["positions"], rtol=1e-6)
    assert np.allclose(b1["normals"], res["bodies"][0]["normals"])
    assert b1["indices"].tolist() == [0, 1, 0]
    assert b1["faceIds"].tolist() == [7]
    assert b1["faceOwners"] == ["f1"] and b1["faceCount"] == 8
    assert b2 == {"id": "b2", "name": "B", "etag": "e2", "unchanged": True}
    assert out["result"]["bbox"]["max"] == [1, 1, 1]
    print("  binary encoder unit OK")


def test_encoder_packs_edges():
    """Edge polylines move OUT of the inline JSON header into binary buffers and
    come back identical. Edges are the largest tolerance-INVARIANT component of a
    large assembly's reply (97.1 MiB / 1,726,523 points measured on the 356 MiB
    reference file), so packing them is what puts that reply under the frame cap.

    Asserts the packing HAPPENED, not just that the round-trip agrees: a
    _pack_edges that quietly left the triples inline would still round-trip, and
    this test would prove nothing."""
    edges = [
        {"points": [[0.0, 0.0, 0.0], [1.0, 2.0, 3.0]], "body": "b1"},
        {"points": [[4.0, 5.0, 6.0], [7.0, 8.0, 9.0], [1.5, -2.5, 0.25]], "body": "b1"},
    ]
    frame = server._encode_binary_reply("rq", _one_body_res(edges=edges))

    # the header must NOT still carry the point triples inline
    (header_len,) = struct.unpack_from("<I", frame, 0)
    raw_header = json.loads(frame[4:4 + header_len].decode("utf-8"))
    raw_edges = raw_header["result"]["bodies"][0]["edges"]
    assert isinstance(raw_edges, dict), f"edges were not packed: {type(raw_edges)}"
    assert set(raw_edges) == {"$pts", "$counts", "body"}, raw_edges

    out = _decode_binary_frame(frame)
    assert out["result"]["bodies"][0]["edges"] == edges
    print("  binary edge packing OK")


async def _recv_reply(ws):
    """Next non-progress frame (text-decoded JSON or raw bytes)."""
    while True:
        raw = await ws.recv()
        if isinstance(raw, (bytes, bytearray)):
            return raw
        msg = json.loads(raw)
        if msg.get("status") == "building":
            continue
        return msg


def test_viewport_profile_tiers():
    """A document large enough to blow the frame cap is meshed coarser; one that
    fits keeps full quality. Measured anchors: the 356 MiB reference assembly is
    3,071 bodies and needs 4.0/0.35 to fit; a normal document must be untouched."""
    assert server._viewport_profile(0) == (1.0, server._VIEWPORT_ANG_TOL)
    assert server._viewport_profile(1199) == (1.0, server._VIEWPORT_ANG_TOL)
    assert server._viewport_profile(1200) == (2.0, 0.26)
    assert server._viewport_profile(2199) == (2.0, 0.26)
    assert server._viewport_profile(2200) == (4.0, 0.35)
    assert server._viewport_profile(3071) == (4.0, 0.35), "the reference assembly"

    # the coarsening must actually reach the deflection BRepMesh gets
    fine = server._effective_tolerance(None, 0.1, 1.0)
    coarse = server._effective_tolerance(None, 0.1, 4.0)
    assert coarse == fine * 4.0, (fine, coarse)
    print("  viewport size tiers OK")


def test_oversized_reply_becomes_an_error():
    """A reply over the frame cap must come back as a NAMED error, not as a frame
    websockets refuses to send (which closes the socket with 1009 and reaches the
    user as the app vanishing mid-rebuild — GH #4's failure mode)."""
    big = "x" * (server._MAX_FRAME + 1024)
    out = json.loads(server._reply_bytes("rq", _one_body_res(name=big), True))
    assert out["ok"] is False, out
    assert "too detailed" in out["error"]["message"], out["error"]
    assert len(json.dumps(out)) < server._MAX_FRAME, "the error itself must fit"

    # and a normal reply is still returned intact
    assert isinstance(server._reply_bytes("rq", _one_body_res(), True), (bytes, bytearray))
    print("  oversized-reply guard OK")


class _FakeWS:
    """Collects what _stream_binary_reply sends, in order."""

    def __init__(self):
        self.frames = []

    async def send(self, frame):
        self.frames.append(frame)


def _normalize(v):
    """numpy views -> lists, so a decoded reply can be compared with ==."""
    if isinstance(v, dict):
        return {k: _normalize(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_normalize(x) for x in v]
    if isinstance(v, np.ndarray):
        return v.tolist()
    return v


def _decode_stream(frames):
    """Python mirror of the client's stream reassembly: fold chunk frames back
    into the one {"id","ok","result"} dict the single-frame encoder produces, so
    assertions written against a one-frame reply run unchanged against a stream.

    Also enforces the framing invariants inline, because every test that
    reassembles a stream should be proving them for free."""
    head, bodies, sid, final_seen = None, [], None, False
    for expect, frame in enumerate(frames):
        assert not final_seen, "frames continued after the final one"
        d = _decode_binary_frame(frame)
        st = d["stream"]
        assert st["seq"] == expect, f"seq {st['seq']} out of order, wanted {expect}"
        if sid is None:
            sid = st["sid"]
        assert st["sid"] == sid, "sid changed mid-stream"
        assert d["id"] == frames_id(frames), "id changed mid-stream"
        if st["final"]:
            final_seen = True
            assert d.get("ok") is True, "the final frame must carry ok"
            assert "status" not in d, "the final frame must not look interim"
        else:
            assert d.get("status") == "chunk", "a non-final frame must be interim"
            assert "ok" not in d, "only the final frame may carry ok"
        if expect == 0:
            head = d
        else:
            bodies.extend(d["result"].get("bodies", []))
    assert final_seen, "the stream never terminated"
    result = dict(head["result"])
    manifest = result.pop("manifest")
    assert len(manifest) == len(bodies), \
        f"manifest names {len(manifest)} bodies, {len(bodies)} arrived"
    assert [m["id"] for m in manifest] == [b["id"] for b in bodies], \
        "bodies did not arrive in manifest order"
    result["bodies"] = bodies
    return {"id": head["id"], "ok": True, "result": result}


def frames_id(frames):
    (n,) = struct.unpack_from("<I", frames[0], 0)
    return json.loads(frames[0][4:4 + n].decode("utf-8"))["id"]


def _many_body_res(n=6, verts=64):
    """A result with enough bodies, and enough bytes each, to span chunks."""
    bodies = []
    for i in range(n):
        if i == 2:  # one stub in the middle: the mixed case is the real one
            bodies.append({"id": f"b{i}", "name": f"N{i}", "etag": f"e{i}",
                           "unchanged": True})
            continue
        bodies.append({
            "id": f"b{i}", "name": f"N{i}", "etag": f"e{i}",
            "positions": [float(i) + k * 0.5 for k in range(verts * 3)],
            "indices": list(range(verts)),
            "faceIds": [k % 3 for k in range(verts)],
            "faceOwners": ["f1", "f2", None],
            "edges": [{"points": [[0.0, 0.0, 0.0], [1.0, 1.0, float(i)]],
                       "body": f"b{i}"}],
            "faceCount": 3,
        })
    return {"protocol": 2, "bodies": bodies,
            "bbox": {"min": [0, 0, 0], "max": [1, 1, 1]},
            "diagnostics": [{"kind": "note"}]}


async def test_chunked_reply_reassembles_to_the_single_frame_reply():
    """The whole point: chunking must be INVISIBLE. Encode one result both ways
    and assert the reassembled stream equals the single frame, field for field.

    If this passes, every existing assertion about the reply shape still holds
    on the chunked path without being restated."""
    res = _many_body_res()
    single = _decode_binary_frame(server._encode_binary_reply("rq", res))

    ws = _FakeWS()
    server._CHUNK_TARGET_BYTES = 700  # force several chunks on this fixture
    try:
        await server._stream_binary_reply(ws, "rq", res)
    finally:
        server._CHUNK_TARGET_BYTES = 16 * 1024 * 1024
    assert len(ws.frames) > 2, f"expected a head + several chunks, got {len(ws.frames)}"
    streamed = _decode_stream(ws.frames)

    assert _normalize(single) == _normalize(streamed)
    print(f"  chunked reply == single-frame reply ({len(ws.frames)} frames) OK")


async def test_chunk_manifest_describes_every_body():
    """The manifest is what lets the client plan its arrays before any payload
    lands, so it must name every body in final order and carry sizes for the
    full ones. Sizes are deliberately ABSENT for stubs — the sidecar does not
    have them (they live in the client's cache), and a zero there would make the
    client allocate a body-shaped hole."""
    res = _many_body_res()
    ws = _FakeWS()
    await server._stream_binary_reply(ws, "rq", res)
    head = _decode_binary_frame(ws.frames[0])["result"]
    manifest = head["manifest"]

    assert [m["id"] for m in manifest] == [b["id"] for b in res["bodies"]]
    assert "bodies" not in head, "the head frame must not carry payloads"
    for m, b in zip(manifest, res["bodies"]):
        assert m["etag"] == b["etag"] and m["name"] == b["name"]
        if b.get("unchanged"):
            assert m["unchanged"] is True
            assert "nVerts3" not in m, "a stub cannot carry sizes the sidecar lacks"
            continue
        assert m["nVerts3"] == len(b["positions"])
        assert m["nIdx"] == len(b["indices"])
        assert m["nTris"] == len(b["faceIds"])
        assert m["nEdges"] == len(b["edges"])
        assert m["faceCount"] == b["faceCount"]
    # non-body fields ride the head, not the chunks
    assert head["bbox"]["max"] == [1, 1, 1] and head["diagnostics"] == [{"kind": "note"}]
    print("  chunk manifest OK")


async def test_every_chunk_stays_under_the_frame_cap():
    """The cap now bounds a CHUNK. Squeeze both the cap and the target down
    rather than allocating 128 MiB in CI."""
    res = _many_body_res(n=8)
    ws = _FakeWS()
    server._CHUNK_TARGET_BYTES, server._MAX_FRAME = 700, 4096
    try:
        await server._stream_binary_reply(ws, "rq", res)
        assert len(ws.frames) > 2
        for f in ws.frames:
            assert len(f) < 4096, f"a chunk reached {len(f)} B against a 4096 B cap"
    finally:
        server._CHUNK_TARGET_BYTES, server._MAX_FRAME = 16 * 1024 * 1024, 128 * 1024 * 1024
    print("  per-chunk frame cap OK")


def test_chunk_packing_respects_target_and_order():
    """Greedy packing in body order; a body over target gets its own chunk
    rather than being split, because a body is the indivisible unit."""
    bodies = [{"id": "a", "positions": [0.0] * 300},   # ~1.5 KiB
              {"id": "b", "positions": [0.0] * 300},
              {"id": "c", "positions": [0.0] * 8000}]  # alone, way over target
    chunks = list(server._chunk_bodies(bodies, 2048))
    assert [[b["id"] for b in c] for c in chunks] == [["a"], ["b"], ["c"]], chunks

    # everything fits in one chunk when the target is generous
    assert len(list(server._chunk_bodies(bodies, 1 << 20))) == 1
    # order is preserved across any target
    for target in (256, 1024, 4096, 1 << 20):
        flat = [b["id"] for c in server._chunk_bodies(bodies, target) for b in c]
        assert flat == ["a", "b", "c"], (target, flat)
    print("  chunk packing OK")


def test_body_wire_size_accepts_numpy_arrays():
    """Sizing a body must not assume its arrays are Python lists.

    `len(x or ())` reads fine and works on a list, but on a numpy array `or`
    evaluates __bool__ and raises "truth value of an array with more than one
    element is ambiguous". Today tessellate returns lists, so this was
    unreachable — but moving those arrays to numpy across the pool boundary is
    the named next step for the ~1 GiB result-dict cost, and it would have
    landed exactly here."""
    arr = {"id": "b", "positions": np.zeros(9, dtype="<f4"),
           "indices": np.zeros(3, dtype="<u4"), "faceIds": np.zeros(1, dtype="<u4"),
           "edges": [], "faceCount": 1}
    lst = {"id": "b", "positions": [0.0] * 9, "indices": [0] * 3,
           "faceIds": [0], "edges": [], "faceCount": 1}
    assert server._body_wire_size(arr) == server._body_wire_size(lst)
    assert server._manifest_entry(arr)["nVerts3"] == 9
    # and a body with no arrays at all sizes without raising
    assert server._body_wire_size({"id": "x"}) > 0
    print("  body sizing is dtype-agnostic OK")


async def test_single_oversized_body_aborts_the_stream_by_name():
    """A body whose own payload exceeds the cap is the one case chunking cannot
    fix. The user must be told WHICH body — "hide some bodies" is useless advice
    when the problem is one of them."""
    res = {"protocol": 2, "bodies": [
        {"id": "b1", "name": "Small", "etag": "e1", "positions": [0.0] * 30,
         "indices": [0], "faceIds": [0], "faceCount": 1},
        {"id": "b2", "name": "Enormous Import", "etag": "e2",
         "positions": [0.0] * 40000, "indices": [0], "faceIds": [0], "faceCount": 1},
    ]}
    ws = _FakeWS()
    server._CHUNK_TARGET_BYTES, server._MAX_FRAME = 1024, 8192
    try:
        await server._stream_binary_reply(ws, "rq", res)
    finally:
        server._CHUNK_TARGET_BYTES, server._MAX_FRAME = 16 * 1024 * 1024, 128 * 1024 * 1024

    last = json.loads(ws.frames[-1])
    assert last["ok"] is False, last
    assert "Enormous Import" in last["error"]["message"], last["error"]
    assert len(json.dumps(last)) < 8192, "the error itself must fit"
    print("  oversized-single-body abort OK")


def test_unchunked_client_still_gets_one_frame():
    """Back-compat in both skew directions: a client that does not ask for
    chunking must see exactly today's behaviour, including the over-cap error."""
    res = _many_body_res()
    single = server._reply_bytes("rq", res, True)
    assert isinstance(single, (bytes, bytearray))
    assert _decode_binary_frame(single)["result"]["bodies"][0]["id"] == "b0"
    assert "stream" not in _decode_binary_frame(single), "no stream envelope when opted out"

    over = json.loads(server._reply_bytes("rq", _one_body_res(name="x" * (server._MAX_FRAME + 1024)), True))
    assert over["ok"] is False and "too detailed" in over["error"]["message"]
    print("  unchunked back-compat OK")


async def test_cancel_mid_stream_stops_sending():
    """A cancel between chunks must stop the send, shaped like every other
    cancelled reply. Without it a user who cancels still waits out the whole
    reply — after the worker they cancelled has already been killed."""
    res = _many_body_res(n=8)
    ws = _FakeWS()
    server._CHUNK_TARGET_BYTES = 700
    try:
        await server._stream_binary_reply(ws, "rq", res, lambda: True)
    finally:
        server._CHUNK_TARGET_BYTES = 16 * 1024 * 1024
    assert len(ws.frames) == 2, f"expected head + cancel, got {len(ws.frames)}"
    last = json.loads(ws.frames[-1])
    assert last["cancelled"] is True and last["ok"] is False, last
    print("  cancel mid-stream OK")


def test_mesh_bbox_is_tight_on_curved_geometry():
    """mesh_bbox must box the TRIANGULATION, not OCCT's poles.

    Curved geometry is the only place the difference shows: on planar solids the
    poles box IS the exact box, which is why the multi-solid fixture below cannot
    catch this. Measured on a 60mm ring with a 1mm fillet — exact +/-30.0,
    triangulation +/-30.118, poles +/-32.472."""
    from build123d import Cylinder, Mode, fillet
    from tessellate import tessellate, mesh_bbox, bbox as exact_bbox_of

    ring = fillet((Cylinder(30, 10) - Cylinder(25, 10, mode=Mode.SUBTRACT)).edges(), 1.0)
    tessellate(ring, 0.008, angular_tolerance=0.35, relative=True, force_remesh=True)
    got = mesh_bbox(ring)
    # AFTER mesh_bbox: bounding_box() runs BRepTools.Clean_s and drops the
    # triangulation mesh_bbox needs.
    exact = exact_bbox_of(ring)

    for i in range(3):
        assert got["min"][i] <= exact["min"][i] + 1e-9, (i, got, exact)
        assert got["max"][i] >= exact["max"][i] - 1e-9, (i, got, exact)
    worst = max(max(exact["min"][i] - got["min"][i], got["max"][i] - exact["max"][i])
                for i in range(3))
    assert worst < 0.5, f"box is {worst:.3f}mm loose — poles box, not triangulation?"
    print(f"  mesh_bbox tight on curved geometry ({worst:.3f}mm)")


def test_doc_bbox_covers_the_model_without_the_slow_walk():
    """The document bbox is the UNION of per-body MESH boxes instead of one
    bbox(part) walk. That walk was a single 95.3 s OCCT call on the reference
    assembly with no way to tick inside it, against STALL_TIMEOUT = 60 s, so the
    supervisor reaped the worker before the rebuild could ever finish.

    Asserts the two properties that matter, against the exact geometric box:
    it CONTAINS the model (a camera fit must never clip), and it is TIGHT. The
    tightness bound is what catches a regression to OCCT's poles-based box —
    `bounding_box(optimal=False)` measures 2.5mm out on a 60mm part, where the
    triangulation box is 0.118mm out. Driven through the REAL _rebuild_job on a
    multi-body document, not on hand-made dicts."""
    import os

    import builder
    from tessellate import bbox as exact_bbox_of

    # union math first, including the cases the loop can hand it
    assert server._union_bbox([]) is None
    assert server._union_bbox([None, None]) is None
    assert server._union_bbox([
        {"min": [0, 0, 0], "max": [1, 1, 1]},
        None,
        {"min": [-5, 2, 0], "max": [-1, 9, 0.5]},
    ]) == {"min": [-5, 0, 0], "max": [1, 9, 1]}

    # then the real thing: a multi-solid import gives several bodies
    fixture = os.path.join(os.path.dirname(__file__), "fixtures", "asm_multisolid.step")
    payload = builder.import_geometry(fixture, "step")
    doc = {"version": 1, "parameters": {},
           "features": [dict(payload, id="f1", type="import", format="step")]}

    res = server._rebuild_job(doc, 0.1)
    assert "error" not in res, res
    assert len(res["bodies"]) > 1, f"need a multi-body fixture, got {len(res['bodies'])}"

    part, _errs, _bodies = builder.rebuild_cached(doc)
    exact = exact_bbox_of(part)   # the compound the old bbox(part) call walked
    got = res["bbox"]
    extent = max(exact["max"][i] - exact["min"][i] for i in range(3))
    slack = 0.01 * extent + 0.05    # generous vs 0.118mm, tight vs 2.5mm

    for i in range(3):
        assert got["min"][i] <= exact["min"][i] + 1e-9, (i, got, exact)
        assert got["max"][i] >= exact["max"][i] - 1e-9, (i, got, exact)
        assert got["min"][i] >= exact["min"][i] - slack, (i, got, exact)
        assert got["max"][i] <= exact["max"][i] + slack, (i, got, exact)
    print(f"  document bbox covers the model, tight ({len(res['bodies'])} bodies)")


async def main():
    test_encoder_unit()
    test_encoder_packs_edges()
    test_viewport_profile_tiers()
    test_oversized_reply_becomes_an_error()
    await test_chunked_reply_reassembles_to_the_single_frame_reply()
    await test_chunk_manifest_describes_every_body()
    await test_every_chunk_stays_under_the_frame_cap()
    test_chunk_packing_respects_target_and_order()
    test_body_wire_size_accepts_numpy_arrays()
    await test_single_oversized_body_aborts_the_stream_by_name()
    test_unchunked_client_still_gets_one_frame()
    await test_cancel_mid_stream_stops_sending()
    async with websockets.serve(handle, HOST, PORT):
        async with websockets.connect(URL) as ws:
            req_id = "req-1"
            await ws.send(json.dumps({
                "id": req_id, "op": "rebuild", "tolerance": 0.1, "document": EXAMPLE,
            }))
            reply = await _recv_reply(ws)
            assert isinstance(reply, dict), "no-opt-in must get a TEXT reply"
            assert reply["id"] == req_id, "id mismatch"
            assert reply["ok"] is True, f"rebuild failed: {reply}"
            # the rebuild reply is a delta payload (per-body); just confirm it
            # carries geometry, without pinning the exact wire shape here.
            r = reply["result"]
            print(f"  WS rebuild OK: result keys {sorted(r.keys())}")

            # binary opt-in: same doc, binary:true → ONE binary frame whose
            # decoded bodies match the JSON reply element-wise
            await ws.send(json.dumps({
                "id": "req-bin", "op": "rebuild", "tolerance": 0.1,
                "document": EXAMPLE, "binary": True,
            }))
            braw = await _recv_reply(ws)
            assert isinstance(braw, (bytes, bytearray)), "binary opt-in must get a binary frame"
            bin_reply = _decode_binary_frame(bytes(braw))
            assert bin_reply["id"] == "req-bin" and bin_reply["ok"] is True
            jb = {b["id"]: b for b in r["bodies"]}
            bb = {b["id"]: b for b in bin_reply["result"]["bodies"]}
            assert jb.keys() == bb.keys()
            for bid, tb in bb.items():
                sb = jb[bid]
                if sb.get("unchanged") or tb.get("unchanged"):
                    continue
                assert np.allclose(tb["positions"], sb["positions"], rtol=1e-6, atol=1e-4)
                assert tb["indices"].tolist() == sb["indices"]
                assert tb["faceIds"].tolist() == sb["faceIds"]
                if "normals" in sb:
                    assert np.allclose(tb["normals"], sb["normals"], atol=1e-6)
            print("  WS binary round-trip OK: matches JSON reply")

            # chunked opt-in over the REAL socket: the same document must come
            # back as a stream that reassembles to the same reply. Also pins
            # that no `building` progress frame lands mid-stream — it shares the
            # request id, so a client demultiplexing on id alone would splice it
            # into the body list. That is safe today only because _run_stall has
            # returned before the first chunk goes out.
            await ws.send(json.dumps({
                "id": "req-chunk", "op": "rebuild", "tolerance": 0.1,
                "document": EXAMPLE, "binary": True, "chunked": True,
            }))
            frames, started = [], False
            while True:
                raw = await ws.recv()
                if isinstance(raw, (bytes, bytearray)):
                    frames.append(raw)
                    started = True
                    if _decode_binary_frame(raw)["stream"]["final"]:
                        break
                    continue
                msg = json.loads(raw)
                if msg.get("status") == "building":
                    assert not started, "a building frame landed mid-stream"
                    continue
                raise AssertionError(f"unexpected text frame mid-stream: {msg}")
            assert len(frames) >= 2, f"expected a head plus a chunk, got {len(frames)}"
            streamed = _decode_stream(frames)
            assert streamed["id"] == "req-chunk" and streamed["ok"] is True
            sb = {b["id"]: b for b in streamed["result"]["bodies"]}
            assert sb.keys() == jb.keys(), "chunked reply lost or gained a body"
            for bid, cb in sb.items():
                ref = jb[bid]
                if cb.get("unchanged") or ref.get("unchanged"):
                    continue
                assert np.allclose(cb["positions"], ref["positions"], rtol=1e-6, atol=1e-4)
                assert cb["indices"].tolist() == ref["indices"]
                assert cb["faceIds"].tolist() == ref["faceIds"]
            print(f"  WS chunked round-trip OK: {len(frames)} frames, matches JSON reply")

            # ping
            await ws.send(json.dumps({"id": "p", "op": "ping"}))
            pong = json.loads(await ws.recv())
            assert pong["ok"] and pong["result"]["pong"]
            print("  WS ping OK")

            # projectGeometry: envelope over the real socket — one good
            # faceBoundary source, one strict-resolution error entry.
            box = {"parameters": {}, "features": [
                {"id": "s1", "type": "sketch", "plane": "XY", "entities": [
                    {"id": "r1", "type": "rectangle", "width": 20, "height": 20,
                     "x": 0, "y": 0}]},
                {"id": "e1", "type": "extrude", "sketch": "s1", "distance": 10,
                 "operation": "new"},
            ]}
            await ws.send(json.dumps({
                "id": "pg", "op": "projectGeometry", "document": box, "plane": "XY",
                "sources": [
                    {"kind": "faceBoundary", "body": "body1",
                     "sel": {"kind": "face", "by": "nearest", "point": [0, 0, 10]}},
                    {"kind": "edge", "body": "ghost",
                     "sel": {"kind": "edge", "by": "nearest", "point": [0, 0, 0]}},
                ],
            }))
            pg = await _recv_reply(ws)
            assert pg["id"] == "pg" and pg["ok"], f"projectGeometry failed: {pg}"
            results = pg["result"]["results"]
            assert [r["source_index"] for r in results] == [0, 1]
            assert results[0]["ok"] and len(results[0]["curves"]) == 4
            assert all(c["curve"]["kind"] == "line" and "fp" in c
                       for c in results[0]["curves"])
            assert not results[1]["ok"] and "created after this sketch" in results[1]["error"]
            print("  WS projectGeometry OK: 4 boundary lines + 1 error entry")

            # exportProject: the colored-3MF op, over the real socket (dispatch +
            # settings-size guard + threaded palette/bodyColors).
            import os
            import tempfile
            with tempfile.TemporaryDirectory() as td:
                out = os.path.join(td, "ws.3mf")
                await ws.send(json.dumps({
                    "id": "xp", "op": "exportProject", "document": EXAMPLE, "path": out,
                    "palette": [{"name": "Red", "color": "#E03030"}],
                    "bodyColors": {}, "bodyNames": {},
                    "settings": {"printer_model": "Snapmaker U1"},
                }))
                xp = json.loads(await ws.recv())
                assert xp["id"] == "xp" and xp["ok"], f"exportProject failed: {xp}"
                assert os.path.exists(xp["result"]["path"]) and os.path.getsize(out) > 0
                print(f"  WS exportProject OK: wrote {os.path.getsize(out)} bytes")

                # oversized settings must be refused (untrusted-input cap)
                await ws.send(json.dumps({
                    "id": "xp2", "op": "exportProject", "document": EXAMPLE, "path": out,
                    "palette": [], "bodyColors": {}, "bodyNames": {},
                    "settings": {"junk": "x" * 300000},
                }))
                xp2 = json.loads(await ws.recv())
                assert not xp2.get("ok"), "oversized settings must be rejected"
                print("  WS exportProject settings-cap OK")

    # LAST, deliberately: this one does real geometry (import + two rebuilds) in
    # THIS process, and the socket tests above are supervised by a 60 s stall
    # timer against a worker pool that is created lazily on first use. Running
    # heavy work in the parent first perturbs their timing enough to trip it.
    test_mesh_bbox_is_tight_on_curved_geometry()
    test_doc_bbox_covers_the_model_without_the_slow_walk()

    print("WS ALL PASS")


def test_port_in_use_exits_with_its_own_code():
    """A taken port must fail LOUDLY and distinctly, not as a generic crash.

    Field bug 2c0cd78a: a Windows user launched a second copy of the app, its
    sidecar could not bind 8765, and the shell reported "The geometry engine
    crashed (exit code 1)" — which named neither the port nor anything the user
    could do. server.py now exits EXIT_PORT_IN_USE and prints a FATAL line; the
    Rust shell (classify_exit in src-tauri/src/sidecar.rs) turns that pair into a
    message naming the port. This test pins BOTH halves of that contract.
    """
    holder = socket.socket()
    holder.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    holder.bind((HOST, 0))
    holder.listen()
    taken = holder.getsockname()[1]
    try:
        p = subprocess.run(
            [sys.executable, "server.py"],
            cwd=os.path.dirname(os.path.abspath(__file__)),
            env={**os.environ, "SINDRI_SIDECAR_PORT": str(taken)},
            capture_output=True, text=True, timeout=180,
        )
    finally:
        holder.close()

    assert p.returncode == server.EXIT_PORT_IN_USE, (
        f"expected exit {server.EXIT_PORT_IN_USE} for a taken port, got {p.returncode}\n"
        f"stderr: {p.stderr[-2000:]}"
    )
    fatal = [ln for ln in p.stderr.splitlines() if ln.startswith("FATAL: ")]
    assert fatal, f"a bind failure must print a FATAL line; stderr: {p.stderr[-2000:]}"
    # the port has to be IN the message: it is the one thing that lets a user find
    # what is holding it, and Rust repeats this line verbatim rather than
    # hardcoding 8765 a fourth time.
    assert str(taken) in fatal[0], f"the port must be named: {fatal[0]}"
    # ...and it has to stay short, because it is repeated into a toast. The raw
    # OSError restates the address twice and belongs on the detail line instead.
    assert len(fatal[0]) < 100, f"FATAL line is too long for a toast: {fatal[0]}"
    assert any(ln.strip().startswith("bind failed:") for ln in p.stderr.splitlines()), \
        f"the underlying OSError must still reach the log; stderr: {p.stderr[-2000:]}"
    # and it must never claim to be listening
    assert "LISTENING" not in p.stdout, f"must not signal readiness: {p.stdout[-500:]}"
    print(f"  WS port-in-use OK: exit {p.returncode}, {fatal[0]}")


if __name__ == "__main__":
    test_port_in_use_exits_with_its_own_code()
    asyncio.run(main())
