// Deleting a construction plane leaves the sketches on it where they are
// (field report fcf47e8d). They used to keep naming the deleted plane: still
// drawn and shaded at the cached placement, refused by the engine, and a Loft
// between two shaded sketches failed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentStore } from "./store";
import type { CadDocument, Feature, PlaneDef, RebuildReply } from "../types";
import type { GeometryBackend } from "../geometry/client";

type Sketch = Extract<Feature, { type: "sketch" }>;

const at = (z: number): PlaneDef => ({ origin: [0, 0, z], normal: [0, 0, 1], xdir: [1, 0, 0] });
const sketch = (id: string, more: Partial<Sketch>): Feature =>
  ({ id, type: "sketch", plane: at(10), entities: [{ type: "circle", id: "c", x: 0, y: 0, radius: 3 }], ...more }) as Feature;

function storeOf(features: Feature[], planes?: Record<string, PlaneDef>) {
  const backend = {
    async rebuild(): Promise<RebuildReply> {
      return { ok: true, result: {
        mesh: { positions: new Float32Array(0), indices: new Uint32Array(0), faceIds: new Uint32Array(0) },
        edges: [], bbox: { min: [0, 0, 0], max: [1, 1, 1] }, ...(planes ? { planes } : {}),
      } } as unknown as RebuildReply;
    },
    async init() {},
    onStatus() { return () => {}; },
    connected: true,
  } as unknown as GeometryBackend;
  return new DocumentStore(backend, { parameters: {}, features } as CadDocument);
}

const byId = (s: DocumentStore, id: string) => s.document.features.find((f) => f.id === id) as Sketch;

describe("deleting a construction plane", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("leaves its sketch where the plane IS, not at the stale cache, and cuts the link", () => {
    // the plane's offset was edited to 12.7 after the sketch was closed at 10
    const s = storeOf([{ id: "d1", type: "datumPlane", plane: "XY", offset: 12.7 } as Feature,
      sketch("s1", { planeId: "d1" }), sketch("s2", { planeId: "other" })]);
    const before = structuredClone(s.document);
    s.removeFeature("d1");
    expect("planeId" in byId(s, "s1")).toBe(false);
    expect(byId(s, "s1").plane).toEqual(at(12.7));
    expect(byId(s, "s2"), "a sketch on another plane changed").toEqual(before.features[2]);
    s.undo();
    expect(s.document.features, "one undo brings back the plane and the link").toEqual(before.features);
  });

  it("uses where the last build put a plane that follows a face", async () => {
    const s = storeOf([{ id: "d1", type: "datumPlane", plane: at(10), offset: 0, face: { kind: "face", by: "nearest", point: [0, 0, 10] } } as unknown as Feature,
      sketch("s1", { planeId: "d1" })], { d1: at(25) });
    s.toggleSuppress("none"); // any change that asks for a build
    await vi.runAllTimersAsync();
    expect(s.buildState.result?.planes).toEqual({ d1: at(25) });
    s.removeFeature("d1");
    expect(byId(s, "s1").plane).toEqual(at(25));
  });
});
