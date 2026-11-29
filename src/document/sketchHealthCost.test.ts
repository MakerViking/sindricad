// The sketch-health check must cost nothing on the normal path: a parameter
// drag re-solves only the sketches that READ that parameter, and a burst of
// document changes is coalesced into one trailing pass.
import { describe, it, expect, vi } from "vitest";
import { DocumentStore } from "./store";
import { clearSketchHealthCache } from "../sketch/sketchHealth";
import type { CadDocument, Feature, RebuildReply } from "../types";
import type { GeometryBackend } from "../geometry/client";

const backend = (): GeometryBackend =>
  ({
    async rebuild(): Promise<RebuildReply> {
      return { ok: true, result: { mesh: { positions: new Float32Array(0), indices: new Uint32Array(0), faceIds: new Uint32Array(0) }, edges: [], bbox: { min: [0, 0, 0], max: [1, 1, 1] } } };
    },
    async init() {},
    onStatus: () => () => {},
    connected: true,
  }) as unknown as GeometryBackend;

const sk = (n: number, x2: number | string): Feature =>
  ({
    id: `s${n}`, type: "sketch", plane: "XY", name: `s${n}`,
    entities: [{ id: `l${n}`, type: "line", x1: 0, y1: 0, x2, y2: 0 }],
    constraints: [{ type: "horizontal", line: `l${n}` }],
  }) as unknown as Feature;

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function make(withParam: boolean) {
  clearSketchHealthCache();
  const feats: Feature[] = [];
  for (let i = 0; i < 30; i++) feats.push(sk(i, i === 0 && withParam ? "w" : 20 + i));
  const doc = { parameters: { w: 30, other: 1 }, paramDefs: {}, features: feats } as unknown as CadDocument;
  const store = new DocumentStore(backend(), doc);
  let solves = 0;
  store.healthSolve = (async (s: { entities: unknown[] }) => {
    solves++;
    return { entities: s.entities };
  }) as unknown as DocumentStore["healthSolve"];
  return { store, doc, count: () => solves, reset: () => (solves = 0) };
}

describe("sketch health cost", () => {
  it("a parameter drag re-solves only the sketch that reads the parameter", async () => {
    const { store, count, reset } = make(true);
    await store.refreshSketchHealth();
    expect(count()).toBe(30);
    reset();
    (store as unknown as { doc: CadDocument }).doc.parameters.other = 2; // nothing in any sketch reads it
    await store.refreshSketchHealth();
    expect(count()).toBe(0);
    (store as unknown as { doc: CadDocument }).doc.parameters.w = 31; // one sketch reads it
    await store.refreshSketchHealth();
    expect(count()).toBe(1);
  });

  it("a burst of document changes is one solve pass, not one per change", async () => {
    const { store, count, reset } = make(false);
    await store.refreshSketchHealth();
    reset();
    vi.spyOn(store, "refreshSketchHealth");
    for (let i = 0; i < 20; i++) {
      (store as unknown as { doc: CadDocument }).doc.features[0] = sk(0, 100 + i);
      (store as unknown as { emitDoc(): void }).emitDoc();
    }
    await wait(400);
    // only sketch 0 changes between passes; unchanged sketches are cached, so the
    // number of solves equals the number of passes that saw a new sketch 0
    expect(count()).toBeLessThanOrEqual(2);
  });
});
