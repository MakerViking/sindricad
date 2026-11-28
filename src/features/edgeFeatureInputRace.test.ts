// Round 2, critic item 6 (widen-timeline). Two things about Fillet/Chamfer:
//  1. The committed feature is exactly what the user confirmed. Commit waits
//     for the sidecar to author by:"match" references; while it waits the tool
//     must not take edge or value changes, and Escape cancels.
//  2. Re-opening a by:"match" fillet after an upstream dimension moved the edge
//     by a millimetre keeps that edge as a ghost (a bare midpoint lookup within
//     0.5 mm lost it).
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

type Pts = [number, number, number][];
const POINT = { kind: "edge", by: "nearest", point: [16, 0, 10], body: "b1" } as unknown as Selector;
const FP = { mid: [16, 0, 10], dir: [0, 1, 0], length: 20, curve: "line" };
const MATCH = { kind: "edge", by: "match", fp: FP, body: "b1" } as unknown as Selector;
const flush = () => new Promise((r) => setTimeout(r, 0));

function harness(opts: {
  sels: Selector[];
  query?: (items: { kind: string; body: string; sel: Selector }[], editingId: string | null) => Promise<unknown[]> | null;
  features?: Partial<Feature>[];
  lines?: { id: string; body: string; points: Pts }[];
}) {
  const added: Feature[] = [];
  const replaced: { id: string; f: Feature }[] = [];
  const previews: Feature[] = [];
  let buildCb: ((s: unknown) => void) | null = null;
  const state = { epoch: 0 };
  const store = {
    document: { features: opts.features ?? [], parameters: [] },
    buildState: { result: null },
    get buildEpoch() { return state.epoch; },
    nextId: () => "fl9",
    isParamBound: () => false,
    setPreview: (f: Feature | null) => { if (f) previews.push(f); },
    setEditPreview: (f: Feature | null) => { if (f) previews.push(f); },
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
    visibleEdgeLines: () => opts.lines ?? [],
    rayFrom: () => ({ intersectObjects: () => [] }),
    pickEdgeOn: () => null,
    snapStep: () => 0.1,
    projectToScreen: () => ({ x: 0, y: 0 }),
    pixelWorldSize: () => 1,
  } as unknown as Viewport;
  const tool = new EdgeFeatureTool(viewport, store);
  const priv = tool as unknown as {
    dim: { seed(n: string, v: number): void };
    commit(): void;
    value: number;
    ghosts: { sel: Selector }[];
    unmatchedSels: Selector[];
    addGhost(sel: Selector, pts: Pts): void;
    onDown(e: PointerEvent): void;
    onMove(e: PointerEvent): void;
    onKey(e: KeyboardEvent): void;
  };
  const settleRollback = () => {
    state.epoch++;
    buildCb?.({ building: false, result: { featureErrors: [] } });
  };
  return { tool, priv, added, replaced, previews, settleRollback };
}

const down = () =>
  ({ button: 0, clientX: 0, clientY: 0, shiftKey: false, preventDefault() {}, stopImmediatePropagation() {} }) as unknown as PointerEvent;

describe("EdgeFeatureTool commit snapshots what the user confirmed", () => {
  it("a value change while the reference read is pending does not reach the feature", async () => {
    let resolve!: (v: unknown[]) => void;
    const h = harness({ sels: [POINT], query: () => new Promise((r) => { resolve = r; }) });
    h.tool.start("fillet", () => {});
    h.priv.dim.seed("radius", 1);
    h.priv.commit();
    h.priv.value = 7; // the frame tick / a drag landing while the read is out
    h.priv.onMove({ clientX: 5, clientY: 5, ctrlKey: false, metaKey: false } as unknown as PointerEvent);
    resolve([{ index: 0, ok: true, count: 1, entities: [{ body: "b1", sel: MATCH }] }]);
    await flush();
    expect(h.added).toHaveLength(1);
    expect(h.added[0]).toMatchObject({ type: "fillet", radius: 1 });
  });

  it("an edge removed while the read is pending is still in the committed feature", async () => {
    let resolve!: (v: unknown[]) => void;
    const other = { kind: "edge", by: "match", fp: { ...FP, mid: [-16, 0, 10] }, body: "b1" } as unknown as Selector;
    const h = harness({ sels: [], query: () => new Promise((r) => { resolve = r; }) });
    h.tool.start("fillet", () => {});
    // two members; the second is already a fingerprint (nothing to author)
    (h.tool as unknown as { beginDrag: (...a: unknown[]) => void }).beginDrag([POINT], new THREE.Vector3(), null);
    h.priv.addGhost(other, [[-16, -10, 10], [-16, 10, 10]]);
    h.priv.dim.seed("radius", 1);
    h.priv.commit();
    const ghostsBefore = h.priv.ghosts.length;
    h.priv.onDown(down()); // click on the ghost: would remove it
    expect(h.priv.ghosts).toHaveLength(ghostsBefore);
    resolve([{ index: 0, ok: true, count: 1, entities: [{ body: "b1", sel: MATCH }] }]);
    await flush();
    const edges = (h.added[0] as { edges: Selector[] }).edges;
    expect(edges).toHaveLength(2);
    expect(edges).toContainEqual(MATCH);
    expect(edges).toContainEqual(other);
  });

  it("Escape while the read is pending cancels and nothing is added", async () => {
    let resolve!: (v: unknown[]) => void;
    const h = harness({ sels: [POINT], query: () => new Promise((r) => { resolve = r; }) });
    h.tool.start("chamfer", () => {});
    h.priv.dim.seed("distance", 1);
    h.priv.commit();
    h.priv.onKey({ key: "Escape" } as KeyboardEvent);
    resolve([{ index: 0, ok: true, count: 1, entities: [{ body: "b1", sel: MATCH }] }]);
    await flush();
    expect(h.added).toEqual([]);
  });

  it("the references asked for are the very selectors the preview was bound with", async () => {
    const asked: unknown[] = [];
    const h = harness({
      sels: [POINT],
      query: (items) => {
        asked.push(...items.map((i) => i.sel));
        return Promise.resolve([{ index: 0, ok: true, count: 1, entities: [{ body: "b1", sel: MATCH }] }]);
      },
    });
    h.tool.start("fillet", () => {});
    h.priv.dim.seed("radius", 1);
    h.priv.commit();
    await flush();
    const previewed = (h.previews.at(-1) as { edges: Selector }).edges;
    expect(asked).toEqual([previewed]);
  });
});

describe("EdgeFeatureTool re-opens a by:match fillet after the edge moved", () => {
  // a U-channel: two upright rims 34 apart along x, base rims below. The saved
  // fingerprint is from before the width change; the right rim has moved 1 mm.
  const rim = (x: number, z: number) => ({ id: `e${x}_${z}`, body: "b1", points: [[x, -10, z], [x, 10, z]] as Pts });
  const lines = [rim(17, 10), rim(-17, 10), rim(17, 0), rim(-17, 0)];

  it("keeps the edge as a ghost, not an unseen leftover, and commits its fingerprint", async () => {
    const saved = { id: "fl1", type: "fillet", edges: MATCH, radius: 1 } as unknown as Feature;
    const h = harness({ sels: [], features: [saved], lines });
    expect(h.tool.startEdit("fl1", () => {})).toBe(true);
    h.settleRollback();
    expect(h.priv.ghosts).toHaveLength(1);
    expect(h.priv.unmatchedSels).toHaveLength(0);
    h.priv.commit();
    await flush();
    expect(h.replaced[0]!.f).toMatchObject({ edges: { by: "match", fp: FP } });
  });

  it("does not guess between two equally near edges", () => {
    const saved = { id: "fl1", type: "fillet", edges: MATCH, radius: 1 } as unknown as Feature;
    const twins = [rim(17, 10), rim(15, 10)]; // 1 mm either side of the saved edge
    const h = harness({ sels: [], features: [saved], lines: twins });
    h.tool.startEdit("fl1", () => {});
    h.settleRollback();
    expect(h.priv.ghosts).toHaveLength(0);
    expect(h.priv.unmatchedSels).toHaveLength(1);
  });
});
