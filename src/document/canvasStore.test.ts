// Canvases in the document store: saved with the document, undoable, and NEVER
// a rebuild or part of what the sidecar receives. The stub backend records
// every document it is asked to build, so "no rebuild" and "not in the payload"
// are observed on the wire, not inferred from which method was called.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentStore } from "./store";
import type { CadDocument, CanvasRef, Feature, RebuildReply } from "../types";
import type { GeometryBackend } from "../geometry/client";

function stubBackend(rebuilds: CadDocument[]): GeometryBackend {
  return {
    async rebuild(doc: CadDocument): Promise<RebuildReply> {
      rebuilds.push(structuredClone(doc));
      return { ok: false, error: { message: "stub" } };
    },
    async init() {},
    onStatus() { return () => {}; },
    connected: true,
  } as unknown as GeometryBackend;
}

const HASH = "b".repeat(64);
const canvas = (over: Partial<CanvasRef> = {}): CanvasRef => ({
  id: "cv1",
  name: "front view",
  image: { hash: HASH, ext: "jpg", width: 1600, height: 900 },
  plane: "XZ",
  x: 12.5,
  y: -3,
  rotation: 15,
  width: 120,
  opacity: 0.5,
  ...over,
});

const seed = (): CadDocument => ({
  parameters: {},
  features: [{ id: "s1", type: "sketch", plane: "XY", entities: [] }] as Feature[],
});

describe("canvases in the store", () => {
  let rebuilds: CadDocument[];
  let store: DocumentStore;
  const settle = () => vi.runAllTimersAsync();
  beforeEach(async () => {
    vi.useFakeTimers();
    rebuilds = [];
    store = new DocumentStore(stubBackend(rebuilds), seed());
    store.loadDocument(seed());
    await settle();
    rebuilds.length = 0;
  });
  afterEach(() => void vi.useRealTimers());

  it("insert, edit and delete are each an undo step, and none of them rebuilds", async () => {
    store.addCanvas(canvas());
    store.updateCanvas("cv1", { x: 40, locked: true });
    store.addCanvas(canvas({ id: "cv2", name: "top" }));
    store.removeCanvas("cv1");
    await settle();
    expect(rebuilds).toEqual([]);
    expect(store.canvases.map((c) => c.id)).toEqual(["cv2"]);

    store.undo(); // the delete
    expect(store.canvas("cv1")).toMatchObject({ x: 40, locked: true });
    store.undo(); // the second insert
    expect(store.canvas("cv2")).toBeUndefined();
    store.undo(); // the edit
    expect(store.canvas("cv1")).toMatchObject({ x: 12.5 });
    expect(store.canvas("cv1")?.locked).toBeUndefined();
    store.undo(); // the insert
    expect(store.canvases).toEqual([]);
    expect(store.document.canvases).toBeUndefined(); // no empty key left behind
    store.redo();
    store.redo();
    expect(store.canvas("cv1")).toMatchObject({ x: 40, locked: true });
    await settle();
    expect(rebuilds, "undo/redo of a canvas edit must not rebuild").toEqual([]);
  });

  it("undo of a FEATURE edit still rebuilds (the shortcut only skips canvas-only steps)", async () => {
    store.addCanvas(canvas());
    store.addFeature({ id: "s2", type: "sketch", plane: "XZ", entities: [] } as Feature);
    await settle();
    rebuilds.length = 0;
    store.undo();
    await settle();
    expect(rebuilds.length).toBe(1);
    expect(rebuilds[0]!.features.map((f) => f.id)).toEqual(["s1"]);
  });

  it("a patch that changes nothing records nothing, and a cleared flag is removed", () => {
    store.addCanvas(canvas({ flipX: true }));
    store.updateCanvas("cv1", { x: 12.5 });
    expect(store.canUndo).toBe(true);
    store.undo();
    expect(store.canvases).toEqual([]); // the no-op patch took no undo step of its own
    store.redo();
    store.updateCanvas("cv1", { flipX: undefined });
    expect("flipX" in store.canvas("cv1")!).toBe(false);
  });

  it("never sends canvases to the sidecar", async () => {
    store.addCanvas(canvas());
    store.addFeature({ id: "s2", type: "sketch", plane: "XZ", entities: [] } as Feature);
    await settle();
    expect(rebuilds.length).toBeGreaterThan(0);
    for (const d of rebuilds) {
      expect("canvases" in d).toBe(false);
      expect(JSON.stringify(d)).not.toContain(HASH);
    }
    expect("canvases" in store.buildDocument()).toBe(false);
  });

  it("round-trips through save and open, at the same transform", () => {
    const c = canvas({ planeId: "d1", flipY: true, onTop: true, locked: true, hidden: true });
    store.addCanvas(c);
    const json = store.toJSON();
    const saved = JSON.parse(json) as CadDocument;
    expect(saved.version).toBe(10); // so an older build warns rather than dropping it
    expect(saved.canvases).toEqual([c]);

    const reopened = new DocumentStore(stubBackend([]), seed());
    reopened.load(json);
    expect(reopened.canvases).toEqual([c]);
    expect(reopened.canUndo).toBe(false); // an open starts a fresh history
    expect(JSON.parse(reopened.toJSON())).toEqual(saved);
  });

  it("a document without canvases is saved exactly as before", () => {
    const saved = JSON.parse(store.toJSON()) as CadDocument;
    expect("canvases" in saved).toBe(false);
    expect(saved.version).toBeLessThan(10);
  });

  it("drops malformed canvases from an untrusted file and keeps the rest of it", () => {
    const evil = {
      version: 10,
      parameters: {},
      features: seed().features,
      canvases: [canvas({ id: "ok" }), { ...canvas({ id: "evil" }), image: { hash: "../../x", ext: "png", width: 1, height: 1 } }],
    };
    store.load(JSON.stringify(evil));
    expect(store.canvases.map((c) => c.id)).toEqual(["ok"]);
    expect(store.document.features.map((f) => f.id)).toEqual(["s1"]);
  });

  it("the face plane found after a build is written back with no undo step, and a clean file stays clean", () => {
    const at10 = { origin: [0, 0, 10] as [number, number, number], normal: [0, 0, 1] as [number, number, number], xdir: [1, 0, 0] as [number, number, number] };
    const at25 = { ...at10, origin: [0, 0, 25] as [number, number, number] };
    const face = { kind: "face" as const, by: "match" as const, fp: { centroid: [0, 0, 10] as [number, number, number], normal: [0, 0, 1] as [number, number, number] }, body: "body1" };
    const doc = { ...seed(), canvases: [canvas({ plane: at10, face }), canvas({ id: "cv2", plane: at10 })] };
    store.load(JSON.stringify(doc));
    store.markSaved("/tmp/x.sindri");
    store.setCanvasPlaneCaches(new Map([["cv1", at25], ["cv2", at25]]));
    expect(store.canvas("cv1")!.plane).toEqual(at25);
    expect(store.canvas("cv2")!.plane, "only a face canvas has a face plane to cache").toEqual(at10);
    expect(store.canUndo).toBe(false);
    expect(store.dirty).toBe(false);
    expect((JSON.parse(store.toJSON()) as CadDocument).canvases![0]!.plane).toEqual(at25);
  });

  it("a canvas edit moves the agent generation; the build's face-plane write does not", () => {
    const at10 = { origin: [0, 0, 10] as [number, number, number], normal: [0, 0, 1] as [number, number, number], xdir: [1, 0, 0] as [number, number, number] };
    const at25 = { ...at10, origin: [0, 0, 25] as [number, number, number] };
    const face = { kind: "face" as const, by: "match" as const, fp: { centroid: [0, 0, 10] as [number, number, number], normal: [0, 0, 1] as [number, number, number] }, body: "body1" };
    store.load(JSON.stringify({ ...seed(), canvases: [canvas({ plane: at10, face })] }));
    const g0 = store.generation;
    store.setCanvasPlaneCaches(new Map([["cv1", at25]]));
    expect(store.canvas("cv1")!.plane).toEqual(at25);
    expect(store.generation, "a build follow-up is not an edit").toBe(g0);
    store.updateCanvas("cv1", { opacity: 0.8 });
    expect(store.generation, "a user's canvas edit is a document edit").toBeGreaterThan(g0);
    const g1 = store.generation;
    store.undo();
    expect(store.generation).toBeGreaterThan(g1);
    const g2 = store.generation;
    const ins = store.addCanvas(canvas({ id: "cv9" }));
    expect(store.generation).toBeGreaterThan(g2);
    const g3 = store.generation;
    expect(store.withdrawCanvas("cv9", ins)).toBe(true);
    expect(store.generation, "a withdrawn insert still moved the document under a reader").toBeGreaterThan(g3);
  });

  it("Cancel after Insert takes the insert back: no canvas, no undo step, clean again", () => {
    store.markSaved("/tmp/x.sindri");
    const ins = store.addCanvas(canvas());
    expect(store.dirty).toBe(true);
    expect(store.withdrawCanvas("cv1", ins)).toBe(true);
    expect(store.canvases).toEqual([]);
    expect(store.document.canvases).toBeUndefined();
    expect(store.canUndo).toBe(false);
    expect(store.dirty).toBe(false);
  });

  it("a withdrawn insert is struck from snapshots taken after it, and other steps stay", async () => {
    store.addCanvas(canvas({ id: "cv0" }));
    const ins = store.addCanvas(canvas());
    store.addFeature({ id: "s2", type: "sketch", plane: "XZ", entities: [] } as Feature);
    expect(store.withdrawCanvas("cv1", ins)).toBe(true);
    expect(store.canvases.map((c) => c.id)).toEqual(["cv0"]);
    expect(store.dirty).toBe(true); // other work happened after it
    store.undo(); // the sketch, and the canvas does NOT come back with it
    expect(store.document.features.map((f) => f.id)).toEqual(["s1"]);
    expect(store.canvases.map((c) => c.id)).toEqual(["cv0"]);
    store.undo(); // cv0's insert
    expect(store.canvases).toEqual([]);
    expect(store.canUndo).toBe(false);
  });

  it("New clears them", () => {
    store.addCanvas(canvas());
    store.newDocument();
    expect(store.canvases).toEqual([]);
  });
});
