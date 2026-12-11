// A sketch a feature consumes hides only once that feature is drawn.
//
// Field report 7e758483 (Windows, 0.1.277): "When I extrude the rectangle
// everything disappears." The engine's worker was still starting when the
// Extrude was committed: its sketch hid as consumed at once and the body only
// came when the worker was up, minutes later. Replayed headlessly with a worker
// held back 50 s, the sidecar log matched the report line for line (one
// features=2 build from scratch, no sketch-only build before it).
//
// These drive the real DocumentStore with a backend whose rebuild the test
// releases, and read visibility through the same rule main.ts uses.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DocumentStore } from "./store";
import { hiddenAsConsumed, sketchConsumers } from "./sketchConsumers";
import type { CadDocument, Feature, RebuildReply, RebuildResult } from "../types";
import type { GeometryBackend } from "../geometry/client";

const BODY: RebuildResult = {
  mesh: { positions: [0, 0, 0], indices: [0], faceIds: [0] },
  edges: [],
  bbox: { min: [0, 0, 0], max: [1, 1, 1] },
  bodies: [{ id: "body1", name: "Body1", faceStart: 0, faceCount: 1 }],
};
const NOTHING: RebuildResult = { ...BODY, mesh: { positions: [], indices: [], faceIds: [] }, bodies: [] };

const SKETCH = {
  id: "f1", type: "sketch", plane: "XY",
  entities: [{ id: "e0", type: "rectangle", x: 0, y: 0, width: 40, height: 28 }],
} as unknown as Feature;
const EXTRUDE = {
  id: "f2", type: "extrude", sketch: "f1", regions: [[0, 0, 0]], distance: 10, operation: "new",
} as unknown as Feature;

/** Every rebuild waits until the test answers it, the way a build waits on a
 *  worker that is still starting. */
function heldBackend() {
  const waiting: ((r: RebuildReply) => void)[] = [];
  const be = {
    rebuild: () => new Promise<RebuildReply>((resolve) => waiting.push(resolve)),
    async init() {},
    onStatus() { return () => {}; },
    onProgress() { return () => {}; },
    async cancel() { return true; },
  } as unknown as GeometryBackend;
  return {
    be,
    pending: () => waiting.length,
    answer: (r: RebuildReply) => waiting.shift()!(r),
  };
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
const sketchHidden = (store: DocumentStore) =>
  hiddenAsConsumed(store.document.features, "f1", (id) => store.awaitsBuild(id));

/** A fresh document's sketch drawn and built, then an Extrude committed on it. */
async function extrudeCommitted() {
  const h = heldBackend();
  const store = new DocumentStore(h.be, { parameters: {}, features: [] });
  store.addFeature(SKETCH);
  await settle();
  h.answer({ ok: true, result: NOTHING });
  await settle();
  store.addFeature(EXTRUDE);
  await settle();
  return { store, h };
}

describe("a consumed sketch waits for the feature that consumes it", () => {
  beforeEach(() => {
    // edits debounce through window.setTimeout; run them on the next tick
    vi.stubGlobal("window", { setTimeout: (fn: () => void) => setTimeout(fn, 0), clearTimeout });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("names every kind of consumer", () => {
    const features = [
      SKETCH,
      { id: "f3", type: "sketch", plane: "XZ", entities: [] },
      EXTRUDE,
      { id: "r", type: "revolve", sketch: "f1" },
      { id: "s", type: "sweep", profile: "f3", path: "f1" },
      { id: "l", type: "loft", sketches: ["f3", "f1"] },
      { id: "l2", type: "loft", profiles: [{ sketch: "f1" }] },
    ] as unknown as Feature[];
    expect(sketchConsumers(features, "f1")).toEqual(["f2", "r", "s", "l", "l2"]);
    expect(sketchConsumers(features, "f3")).toEqual(["s", "l"]);
    expect(sketchConsumers([SKETCH], "f1")).toEqual([]);
  });

  it("stays on screen while the Extrude's build is still waiting on the engine", async () => {
    const { store, h } = await extrudeCommitted();
    expect(h.pending()).toBe(1); // the build that includes the Extrude has not come back
    expect(store.buildState.result?.bodies).toEqual([]); // no body is drawn
    expect(store.awaitsBuild("f2")).toBe(true);
    expect(sketchHidden(store)).toBe(false);
  });

  it("hides once the build that made the body has landed", async () => {
    const { store, h } = await extrudeCommitted();
    h.answer({ ok: true, result: BODY });
    await settle();
    expect(store.buildState.result?.bodies?.map((b) => b.id)).toEqual(["body1"]);
    expect(store.awaitsBuild("f2")).toBe(false);
    expect(sketchHidden(store)).toBe(true);
  });

  it("hides when the Extrude built but failed, as before: the feature is drawn red", async () => {
    const { store, h } = await extrudeCommitted();
    h.answer({ ok: true, result: { ...NOTHING, featureError: { feature_id: "f2", message: "no profile" } } });
    await settle();
    expect(sketchHidden(store)).toBe(true);
  });

  it("stays on screen when the build fails outright and nothing new is drawn", async () => {
    const { store, h } = await extrudeCommitted();
    h.answer({ ok: false, error: { message: "geometry engine connection lost" } });
    await settle();
    expect(store.awaitsBuild("f2")).toBe(true);
    expect(sketchHidden(store)).toBe(false);
  });

  it("keeps an opened document's consumed sketches hidden while it builds", async () => {
    const h = heldBackend();
    const store = new DocumentStore(h.be, { parameters: {}, features: [] });
    const doc: CadDocument = { parameters: {}, features: [SKETCH, EXTRUDE] };
    store.load(JSON.stringify(doc));
    await settle();
    expect(h.pending()).toBeGreaterThan(0);
    expect(sketchHidden(store)).toBe(true);
  });

  it("an edit that does not touch the Extrude leaves its sketch hidden", async () => {
    const { store, h } = await extrudeCommitted();
    h.answer({ ok: true, result: BODY });
    await settle();
    store.addFeature({ id: "f3", type: "sketch", plane: "XZ", entities: [] } as unknown as Feature);
    await settle();
    expect(h.pending()).toBe(1); // that edit's build is running
    expect(sketchHidden(store)).toBe(true);
  });
});
