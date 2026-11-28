// Fix 7 (widen-timeline): Fillet and Chamfer store WHICH edge by fingerprint
// (by:"match" via store.queryReferences), not by the click's midpoint. A point
// re-binds to a different edge once an upstream dimension moves. Driven
// through the tool's real start -> commit path with a hand-resolved reply;
// what is asserted is the selector the store is handed.
import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { FakeEl } from "../ui/fakeDom.testkit";
import type { DocumentStore } from "../document/store";
import type { Viewport } from "../viewport/viewport";
import type { Feature, Selector } from "../types";

(globalThis as unknown as { document: unknown }).document = {
  createElement: (tag: string) => new FakeEl(tag),
  body: new FakeEl("body"),
  getElementById: () => null,
};
(globalThis as unknown as { window: unknown }).window = { addEventListener() {}, removeEventListener() {} };
(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = () => 1;
(globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = () => {};

const { EdgeFeatureTool } = await import("./edgeFeatureTool");

const POINT = { kind: "edge", by: "nearest", point: [16, 0, 10], body: "b1" } as unknown as Selector;
const FP = { mid: [16, 0, 10], dir: [0, 1, 0], length: 20, curve: "line" };
const MATCH = { kind: "edge", by: "match", fp: FP } as unknown as Selector;
const flush = () => new Promise((r) => setTimeout(r, 0));

function harness(opts: {
  sels: Selector[];
  query?: (items: { kind: string; body: string; sel: Selector }[], editingId: string | null) => Promise<unknown[]> | null;
  features?: Partial<Feature>[];
}) {
  const added: Feature[] = [];
  let buildCb: ((s: unknown) => void) | null = null;
  const state = { epoch: 0 };
  const replaced: { id: string; f: Feature }[] = [];
  const store = {
    document: { features: opts.features ?? [], parameters: [] },
    buildState: { result: null },
    get buildEpoch() { return state.epoch; },
    nextId: () => "fl9",
    isParamBound: () => false,
    setPreview() {},
    setEditPreview() {},
    beginEditPreview() {},
    endEditPreview() {},
    addFeature: (f: Feature) => added.push(f),
    replaceFeature: (id: string, f: Feature) => replaced.push({ id, f }),
    onBuild: (fn: (s: unknown) => void) => {
      buildCb = fn;
      fn({ building: false, result: null });
      return () => {};
    },
    ...(opts.query ? { queryReferences: opts.query } : {}),
  } as unknown as DocumentStore;
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 0, 100);
  camera.updateMatrixWorld();
  const viewport = {
    camera,
    domElement: { style: { cursor: "" }, addEventListener() {}, removeEventListener() {} },
    suspendPicking: false,
    clearHover() {}, requestRender() {}, addToScene() {}, removeFromScene() {}, addEdgeOverlay() {},
    selectedEdgeSelectors: () => opts.sels,
    visibleEdgeLines: () => [],
    projectToScreen: () => ({ x: 0, y: 0 }),
    pixelWorldSize: () => 1,
  } as unknown as Viewport;
  const tool = new EdgeFeatureTool(viewport, store);
  const dim = () => (tool as unknown as { dim: { seed(n: string, v: number): void } }).dim;
  const commit = () => (tool as unknown as { commit(): void }).commit();
  // the roll-back build the edit waits for: a new epoch, then a settled build
  const settleRollback = () => {
    state.epoch++;
    buildCb?.({ building: false, result: { featureErrors: [] } });
  };
  return { tool, added, replaced, dim, commit, store, settleRollback };
}

describe("EdgeFeatureTool authors by:match references", () => {
  it("a new fillet stores the edge as by:match with its body, not the midpoint", async () => {
    const asked: { items: unknown[]; editingId: string | null }[] = [];
    const h = harness({
      sels: [POINT],
      query: (items, editingId) => {
        asked.push({ items, editingId });
        return Promise.resolve([{ index: 0, ok: true, count: 1, entities: [{ body: "b1", sel: MATCH }] }]);
      },
    });
    h.tool.start("fillet", () => {});
    h.dim().seed("radius", 1);
    h.commit();
    await flush();

    expect(asked).toEqual([{ items: [{ kind: "edge", body: "b1", sel: POINT }], editingId: null }]);
    expect(h.added).toHaveLength(1);
    expect(h.added[0]).toMatchObject({ type: "fillet", radius: 1, edges: { kind: "edge", by: "match", body: "b1", fp: FP } });
  });

  it("a chamfer does the same, and keeps the point when the sidecar refuses", async () => {
    const ok = harness({
      sels: [POINT],
      query: () => Promise.resolve([{ index: 0, ok: true, count: 1, entities: [{ body: "b1", sel: MATCH }] }]),
    });
    ok.tool.start("chamfer", () => {});
    ok.dim().seed("distance", 1);
    ok.commit();
    await flush();
    expect(ok.added[0]).toMatchObject({ type: "chamfer", edges: { by: "match", body: "b1" } });

    const refused = harness({
      sels: [POINT],
      query: () => Promise.resolve([{ index: 0, ok: false, count: 0, entities: [], error: "ambiguous" }]),
    });
    refused.tool.start("chamfer", () => {});
    refused.dim().seed("distance", 1);
    refused.commit();
    await flush();
    expect(refused.added[0]!.type === "chamfer" && refused.added[0]!.edges).toEqual(POINT);
  });

  it("without a body id or a backend the point is stored as before, synchronously", () => {
    const noBody = harness({ sels: [{ kind: "edge", by: "nearest", point: [1, 2, 3] } as unknown as Selector], query: () => null });
    noBody.tool.start("fillet", () => {});
    noBody.dim().seed("radius", 1);
    noBody.commit();
    expect(noBody.added).toHaveLength(1);
    expect(noBody.added[0]).toMatchObject({ edges: { by: "nearest" } });
  });

  it("re-opening a saved by:match fillet works, and committing it keeps the fingerprint", async () => {
    const saved = { id: "fl1", type: "fillet", edges: { ...MATCH, body: "b1" }, radius: 1 } as unknown as Feature;
    const h = harness({
      sels: [],
      features: [saved],
      query: () => {
        throw new Error("a stored match must not be re-authored");
      },
    });
    const opened = h.tool.startEdit("fl1", () => {});
    expect(opened, "a by:match fillet used to be refused as 'structural, can't re-anchor'").toBe(true);
    h.settleRollback();
    h.commit();
    await flush();
    expect(h.replaced).toHaveLength(1);
    expect(h.replaced[0]!.f).toMatchObject({ edges: { by: "match", body: "b1", fp: FP } });
  });
});
