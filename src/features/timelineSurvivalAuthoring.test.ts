// Timeline-survival guard, the authoring half (sidecar/test_timeline_survival.py
// is the rebuild half). A pick stored as a click POINT re-binds to whatever
// face is nearest once the model changes, which is how a press/pull up-to
// landed on a side wall when the box it pointed at was made taller. The tools
// now store by:"match" fingerprints the sidecar authors at commit.
//
// This drives the REAL PressPullTool and EdgeFeatureTool against a REAL
// DocumentStore; only the geometry backend is faked, and it answers `query`
// the way the sidecar does (one by:"match" entity per item, on the item's
// body). Asserted on the feature the document ends up holding:
//   * when the sidecar answers, no reference anywhere in it is by:"nearest"
//     (pressed faces, the up-to target, fillet edges), each match keeps the
//     body it was picked on, and the request was a prefix query of the
//     document as it stands
//   * when the query fails (socket down, an error reply, one item refused),
//     the feature is still added once, and exactly the unanswered picks keep
//     their point and body, the way they were stored before.
// Every commit goes through what the USER does: the pick click, Ctrl-click for
// a second face, then Enter in the real DimInput box, a clean click on empty
// space, T + a click on the target, or a click straight on another face. A
// confirm that stopped waiting for the query, or committed twice, shows up
// here (see "a second confirm while the query is out").
import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { FakeEl } from "../ui/fakeDom.testkit";
import { DocumentStore } from "../document/store";
import type { GeometryBackend } from "../geometry/client";
import type { CadDocument, Feature, Selector } from "../types";

(globalThis as unknown as { document: unknown }).document = {
  createElement: (tag: string) => new FakeEl(tag),
  body: new FakeEl("body"),
  getElementById: () => null,
};
(globalThis as unknown as { window: unknown }).window = { addEventListener() {}, removeEventListener() {} };
(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = () => 0;
(globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = () => {};
// DimInput asks whether a typed letter is text or a hotkey (see pressPullTool.test.ts)
class FakeField {
  getAttribute(name: string): string | null {
    return name === "data-undo-passthrough" ? "1" : null;
  }
}
(globalThis as unknown as { HTMLInputElement: unknown }).HTMLInputElement ??= FakeField;

const { PressPullTool } = await import("./pressPullTool");
const { EdgeFeatureTool } = await import("./edgeFeatureTool");

type Item = { kind: "edge" | "face"; body: string; sel: Selector };
type Answer = "ok" | "refuse" | "reject" | "empty" | "deferred";

const flush = () => new Promise((r) => setTimeout(r, 0));
const pt = (kind: "face" | "edge", point: number[], body?: string) =>
  ({ kind, by: "nearest", point, ...(body ? { body } : {}) }) as unknown as Selector;

/** The sidecar's answer to one query item: the fingerprint of what the point
 *  bound, on the body it was asked about (builder.query_geometry's shape). */
function answer(it: Item, i: number) {
  const p = (it.sel as unknown as { point: number[] }).point;
  const fp = it.kind === "face"
    ? { centroid: p, normal: [0, 0, 1], area: 400, surface: "plane" }
    : { mid: p, dir: [0, 1, 0], length: 40, curve: "line" };
  return { index: i, ok: true, count: 1, entities: [{ body: it.body, sel: { kind: it.kind, by: "match", fp } }] };
}

/** A REAL DocumentStore over a fake backend. `mode` is what `query` does;
 *  `refuseIndex` refuses only that item (an ambiguous pick). */
function realStore(mode: Answer, refuseIndex = -1) {
  const asked: { doc: CadDocument; items: Item[]; prefix: boolean }[] = [];
  // "deferred": answered like "ok", but only when the test calls release()
  const pending: (() => void)[] = [];
  const release = () => pending.splice(0).forEach((go) => go());
  const be = {
    async rebuild() {
      return {
        ok: true,
        result: { mesh: { positions: [0, 0, 0], indices: [0], faceIds: [0] }, edges: [], bodies: [],
          bbox: { min: [0, 0, 0], max: [1, 1, 1] } },
      };
    },
    async init() {},
    onStatus() { return () => {}; },
    connected: true,
    query(doc: CadDocument, items: Item[], prefix: boolean) {
      asked.push({ doc: JSON.parse(JSON.stringify(doc)), items, prefix });
      if (mode === "reject") return Promise.reject(new Error("the sidecar went away"));
      // GeometryClient.query turns an error reply into []
      if (mode === "empty") return Promise.resolve([]);
      if (mode === "deferred")
        return new Promise((r) => pending.push(() => r(items.map((it, i) => answer(it, i)))));
      return Promise.resolve(items.map((it, i) =>
        mode === "refuse" || i === refuseIndex
          ? { index: i, ok: false, count: 0, entities: [], error: "ambiguous nearest pick", code: "ambiguousReference" }
          : answer(it, i)));
    },
  } as unknown as GeometryBackend;
  const doc = {
    parameters: {},
    features: [
      { id: "s1", type: "sketch", plane: "XY", entities: [{ type: "rectangle", id: "r1", width: 60, height: 40, x: 30, y: 20 }] },
      { id: "e1", type: "extrude", sketch: "s1", distance: 10, operation: "new" },
    ],
  } as unknown as CadDocument;
  return { store: new DocumentStore(be, doc), asked, release };
}

/** Every selector in a feature that is still a click point. */
function nearestIn(v: unknown, path = "", out: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach((x, i) => nearestIn(x, `${path}[${i}]`, out));
  else if (v && typeof v === "object") {
    if ((v as { by?: string }).by === "nearest") out.push(path || "(root)");
    for (const [k, x] of Object.entries(v)) nearestIn(x, path ? `${path}.${k}` : k, out);
  }
  return out;
}

const added = (store: DocumentStore) => store.document.features.slice(2) as unknown as Record<string, any>[];

// --- Press/Pull -------------------------------------------------------------

const FACE_A = pt("face", [40, 20, 10]);
const FACE_B = pt("face", [5, 20, 10]);
const TARGET = pt("face", [10, 20, 17]);

const v3 = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
const hitOf = (selector: Selector, faceId: number, bodyId: string) =>
  ({ selector, faceId, anchor: v3(0, 0, 10), normal: v3(0, 0, 1), bodyId });
const pointer = (extra: Record<string, unknown> = {}) =>
  ({ button: 0, clientX: 500, clientY: 500, ctrlKey: false, metaKey: false, shiftKey: false,
    preventDefault() {}, stopImmediatePropagation() {}, ...extra }) as unknown as PointerEvent;
const key = (k: string) =>
  ({ key: k, target: null, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} }) as unknown as KeyboardEvent;

type Box = { querySelector(t: string): { value: string; dispatch(t: string, e?: unknown): void } | null };
/** Type `text` into the tool's REAL DimInput field and press Enter in it. */
function typeAndEnter(dim: unknown, text: string) {
  const input = (dim as { root: Box }).root.querySelector("input");
  if (!input) throw new Error("the tool shows no input box to type into");
  input.value = text;
  input.dispatch("input");
  input.dispatch("keydown", key("Enter"));
}

function pressPull(store: DocumentStore) {
  // what the cursor is over, one entry per pickFaceForPressPull call
  const under: unknown[] = [];
  const viewport = {
    suspendPicking: false,
    domElement: { style: {}, addEventListener() {}, removeEventListener() {} },
    pickEntity: () => null,
    rayFrom: () => ({ ray: new THREE.Ray(), intersectObjects: () => [] }),
    behindSurfaceAt: () => () => false,
    pickFaceForPressPull: () => under.shift() ?? null,
    pickDatumAt: () => null,
    selectedFacesForPressPull: () => null,
    projectToScreen: () => ({ x: 0, y: 0 }),
    pixelWorldSize: () => 1,
    addToScene() {}, removeFromScene() {}, setPressPullGhost() {}, clearPressPullGhost() {},
    hoverFaceAt: () => null, clearHover() {}, hoverDatum() {},
  };
  const overlay = { committedRegionAtRay: () => null };
  const tool = new PressPullTool(viewport as never, store as never, overlay as never);
  const t = tool as unknown as {
    dim: unknown;
    onKey: (e: KeyboardEvent) => void;
    onDown: (e: PointerEvent) => void;
    onUp: (e: PointerEvent) => void;
  };
  tool.start(() => {}, () => {});
  /** click a face of body1, Ctrl-click a second one */
  const pickTwoFaces = () => {
    under.push(hitOf(FACE_A, 3, "body1"));
    t.onDown(pointer());
    under.push(hitOf(FACE_B, 4, "body1"));
    t.onDown(pointer({ ctrlKey: true }));
  };
  const cleanClick = () => {
    t.onDown(pointer());
    t.onUp(pointer());
  };
  return {
    /** two faces of body1 pushed by a distance typed into the box, then Enter */
    distanceByEnter(text: string) {
      pickTwoFaces();
      typeAndEnter(t.dim, text);
    },
    /** ...typed, then confirmed by a clean click on empty space */
    distanceByClick(text: string) {
      pickTwoFaces();
      const input = (t.dim as { root: Box }).root.querySelector("input")!;
      input.value = text;
      input.dispatch("input");
      cleanClick();
    },
    /** two faces of body1 pushed UP TO a face of body2: T, then click it */
    upTo() {
      pickTwoFaces();
      t.onKey(key("t"));
      under.push(hitOf(TARGET, 9, "body2"));
      t.onDown(pointer());
    },
    /** ...or a clean click straight on that face, no T */
    upToByClick() {
      pickTwoFaces();
      t.onDown(pointer());
      under.push(hitOf(TARGET, 9, "body2"));
      t.onUp(pointer());
    },
    /** while the query is out (the box is down by then): a clean click, Enter */
    confirmAgain() {
      cleanClick();
      t.onKey(key("Enter"));
    },
    typeAndEnter: (text: string) => typeAndEnter(t.dim, text),
  };
}

describe("timeline survival: Press/Pull stores no click point when the sidecar answers", () => {
  it.each(["upTo", "upToByClick"] as const)("multi-face up-to (%s): every pressed face and the target are by:match on their own bodies", async (how) => {
    const { store, asked } = realStore("ok");
    pressPull(store)[how]();
    await flush();

    const [f, ...rest] = added(store);
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ type: "press-pull", body: "body1" });
    expect(nearestIn(f)).toEqual([]);
    expect(f!.face).toEqual([
      { kind: "face", by: "match", body: "body1", fp: expect.objectContaining({ centroid: [40, 20, 10] }) },
      { kind: "face", by: "match", body: "body1", fp: expect.objectContaining({ centroid: [5, 20, 10] }) },
    ]);
    // the target is fingerprinted on the body it is ON, not the pressed one
    expect(f!.upTo).toEqual({ kind: "face", by: "match", body: "body2", fp: expect.objectContaining({ centroid: [10, 20, 17] }) });
    // one prefix query of the document as it stood, the picks with their bodies
    expect(asked).toHaveLength(1);
    expect(asked[0]!.prefix).toBe(true);
    expect(asked[0]!.doc.features.map((x) => x.id)).toEqual(["s1", "e1"]);
    expect(asked[0]!.items).toEqual([
      { kind: "face", body: "body1", sel: FACE_A },
      { kind: "face", body: "body1", sel: FACE_B },
      { kind: "face", body: "body2", sel: TARGET },
    ]);
  });

  it.each(["distanceByEnter", "distanceByClick"] as const)("distance press/pull (%s): both faces by:match", async (how) => {
    const { store } = realStore("ok");
    pressPull(store)[how]("3");
    await flush();
    const [f] = added(store);
    expect(f).toMatchObject({ type: "press-pull", distance: 3, operation: "join", body: "body1" });
    expect(nearestIn(f)).toEqual([]);
    expect((f!.face as { body: string }[]).map((s) => s.body)).toEqual(["body1", "body1"]);
  });

  it.each(["reject", "empty", "refuse"] as const)(
    "when the query fails (%s) the feature is still added once, with every point and body as before",
    async (mode) => {
      const { store } = realStore(mode);
      pressPull(store).upTo();
      await flush();
      const all = added(store);
      expect(all).toHaveLength(1);
      // what the tool stored before this fix: the click points, the up-to body-less
      expect(all[0]!.face).toEqual([FACE_A, FACE_B]);
      expect(all[0]!.upTo).toEqual(TARGET);
      expect(nearestIn(all[0])).toEqual(["face[0]", "face[1]", "upTo"]);
    },
  );

  it("one refused pick keeps ITS point; the others are still by:match", async () => {
    const { store } = realStore("ok", 2); // the up-to target is ambiguous
    pressPull(store).upTo();
    await flush();
    const [f] = added(store);
    expect(nearestIn(f)).toEqual(["upTo"]);
    expect(f!.upTo).toEqual(TARGET);
    expect((f!.face as { by: string }[]).map((s) => s.by)).toEqual(["match", "match"]);
  });

  it("a second confirm while the query is out adds nothing; the one feature waits for the answer", async () => {
    const { store, asked, release } = realStore("deferred");
    const pp = pressPull(store);
    pp.distanceByEnter("3");
    pp.confirmAgain();
    await flush();
    expect(added(store), "committed before the sidecar answered: it would store the click points").toEqual([]);
    release();
    await flush();
    const all = added(store);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ type: "press-pull", distance: 3 });
    expect(nearestIn(all[0])).toEqual([]);
    expect(asked).toHaveLength(1);
  });
});

// --- Fillet / Chamfer --------------------------------------------------------

const EDGE_TOP = pt("edge", [63, 20, 10], "body1");
const EDGE_BOTTOM = pt("edge", [63, 20, 0], "body1");

function edgeTool(store: DocumentStore, sels: Selector[]) {
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 0, 100);
  camera.updateMatrixWorld();
  const viewport = {
    camera,
    domElement: { style: { cursor: "" }, addEventListener() {}, removeEventListener() {} },
    suspendPicking: false,
    clearHover() {}, requestRender() {}, addToScene() {}, removeFromScene() {}, addEdgeOverlay() {},
    selectedEdgeSelectors: () => sels,
    visibleEdgeLines: () => [],
    rayFrom: () => ({ ray: new THREE.Ray(), intersectObjects: () => [] }),
    pickEdgeOn: () => null,
    snapStep: () => 0.1,
    projectToScreen: () => ({ x: 0, y: 0 }),
    pixelWorldSize: () => 1,
  };
  const tool = new EdgeFeatureTool(viewport as never, store);
  const t = tool as unknown as {
    dim: unknown;
    onDown: (e: PointerEvent) => void;
    onUp: (e: PointerEvent) => void;
  };
  const cleanClick = () => {
    t.onDown(pointer());
    t.onUp(pointer());
  };
  return {
    /** the edges are pre-selected; type the size into the box and press Enter */
    commit(kind: "fillet" | "chamfer", v: number) {
      tool.start(kind, () => {});
      typeAndEnter(t.dim, String(v));
    },
    /** ...or leave the size the tool shows and click empty space */
    commitByClick(kind: "fillet" | "chamfer") {
      tool.start(kind, () => {});
      cleanClick();
    },
    confirmAgain() {
      cleanClick();
      typeAndEnter(t.dim, "9");
    },
  };
}

describe("timeline survival: Fillet and Chamfer store no click point when the sidecar answers", () => {
  it.each([["fillet", 2], ["chamfer", 1]] as const)("a two-edge %s stores both edges by:match on body1", async (kind, v) => {
    const { store, asked } = realStore("ok");
    edgeTool(store, [EDGE_TOP, EDGE_BOTTOM]).commit(kind, v);
    await flush();
    const [f, ...rest] = added(store);
    expect(rest).toEqual([]);
    expect(f!.type).toBe(kind);
    expect(nearestIn(f)).toEqual([]);
    expect(f!.edges).toEqual([
      { kind: "edge", by: "match", body: "body1", fp: expect.objectContaining({ mid: [63, 20, 10] }) },
      { kind: "edge", by: "match", body: "body1", fp: expect.objectContaining({ mid: [63, 20, 0] }) },
    ]);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.prefix).toBe(true);
    expect(asked[0]!.items.map((i) => i.body)).toEqual(["body1", "body1"]);
  });

  it.each(["reject", "empty", "refuse"] as const)(
    "when the query fails (%s) the fillet is still added once, with its points and bodies",
    async (mode) => {
      const { store } = realStore(mode);
      edgeTool(store, [EDGE_TOP, EDGE_BOTTOM]).commit("fillet", 2);
      await flush();
      const all = added(store);
      expect(all).toHaveLength(1);
      expect(all[0]!.edges).toEqual([EDGE_TOP, EDGE_BOTTOM]);
    },
  );

  it("one refused edge keeps its point; the other is by:match", async () => {
    const { store } = realStore("ok", 0);
    edgeTool(store, [EDGE_TOP, EDGE_BOTTOM]).commit("fillet", 2);
    await flush();
    const [f] = added(store);
    expect(nearestIn(f)).toEqual(["edges[0]"]);
    expect((f!.edges as Feature[])[1]).toMatchObject({ by: "match", body: "body1" });
  });

  it("a clean click on empty space confirms the shown size, edges by:match", async () => {
    const { store } = realStore("ok");
    edgeTool(store, [EDGE_TOP, EDGE_BOTTOM]).commitByClick("chamfer");
    await flush();
    const [f, ...rest] = added(store);
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ type: "chamfer", distance: 1 });
    expect(nearestIn(f)).toEqual([]);
  });

  it("a second confirm while the query is out adds nothing; the fillet waits for the answer", async () => {
    const { store, release } = realStore("deferred");
    const tool = edgeTool(store, [EDGE_TOP, EDGE_BOTTOM]);
    tool.commit("fillet", 2);
    tool.confirmAgain();
    await flush();
    expect(added(store)).toEqual([]);
    release();
    await flush();
    const all = added(store);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ type: "fillet", radius: 2 });
    expect(nearestIn(all[0])).toEqual([]);
  });
});
