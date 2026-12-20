// A spline's tangent handles (types.ts `tangents`) in the saved file: kept
// through save and open, and sent to the sidecar as they are; a document that
// has some is saved as v11 so an older build warns on open rather than
// building the spline without them and dropping them on its next save; one
// without is saved byte-for-byte as before. Observed on the saved JSON and on
// the document the stub backend is asked to build.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentStore } from "./store";
import { FORMAT_VERSION, migrateDocument, savedVersion } from "./migrate";
import type { CadDocument, Feature, RebuildReply, SketchEntity } from "../types";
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

const spline = (tangents?: (null | { x: number; y: number })[]): SketchEntity => ({
  type: "spline", id: "s", points: [{ x: 5, y: 5 }, { x: 10, y: 8 }, { x: 20, y: 0 }], asDrawn: true, // off the origin (v9 is about that)
  ...(tangents ? { tangents } : {}),
});
const doc = (e: SketchEntity): CadDocument => ({
  parameters: {},
  features: [{ id: "s1", type: "sketch", plane: "XY", entities: [e] }] as Feature[],
});

describe("savedVersion: v11 only for a spline with a tangent handle set", () => {
  it("is v11 with a handle, as before with none (absent or every one null)", () => {
    expect(FORMAT_VERSION).toBeGreaterThanOrEqual(11); // v12 (appearance) came after
    expect(savedVersion(doc(spline([{ x: 3, y: 1 }, null, null])).features)).toBe(11);
    expect(savedVersion(doc(spline([null, null, null])).features)).toBe(5);
    expect(savedVersion(doc(spline()).features)).toBe(5);
  });

  it("the build before this one warns on a v11 file", () => {
    const d = { ...doc(spline([{ x: 3, y: 1 }, null, null])), version: 11 };
    expect(migrateDocument(structuredClone(d), 10).length).toBeGreaterThan(0);
    expect(migrateDocument(structuredClone(d))).toEqual([]);
  });
});

describe("tangent handles in the store", () => {
  let rebuilds: CadDocument[];
  let store: DocumentStore;
  const settle = () => vi.runAllTimersAsync();
  beforeEach(() => {
    vi.useFakeTimers();
    rebuilds = [];
  });
  afterEach(() => void vi.useRealTimers());

  it("round-trip through save and open, and reach the sidecar as they are", async () => {
    const tangents = [{ x: 3.25, y: -1.5 }, null, { x: 0.1, y: 7 }];
    store = new DocumentStore(stubBackend(rebuilds), doc(spline(tangents)));
    store.loadDocument(doc(spline(tangents)));
    await settle();
    const saved = JSON.parse(store.toJSON()) as CadDocument;
    expect(saved.version).toBe(11);
    const sk = saved.features[0] as Extract<Feature, { type: "sketch" }>;
    expect((sk.entities[0] as Extract<SketchEntity, { type: "spline" }>).tangents).toEqual(tangents);
    const sent = rebuilds.at(-1)!.features[0] as Extract<Feature, { type: "sketch" }>;
    expect((sent.entities[0] as Extract<SketchEntity, { type: "spline" }>).tangents).toEqual(tangents);

    const reopened = new DocumentStore(stubBackend([]), doc(spline()));
    reopened.load(store.toJSON());
    expect(JSON.parse(reopened.toJSON())).toEqual(saved);
  });

  it("a spline without handles saves exactly as it did, with no tangents key", async () => {
    store = new DocumentStore(stubBackend(rebuilds), doc(spline()));
    store.loadDocument(doc(spline()));
    await settle();
    const json = store.toJSON();
    expect(json).not.toContain("tangents");
    expect((JSON.parse(json) as CadDocument).version).toBe(5);
  });
});
