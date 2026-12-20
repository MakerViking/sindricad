// Body appearance in the document store: saved with the document, one undo
// step per change, and NEVER a rebuild or part of what the sidecar receives.
// The stub backend records every document it is asked to build, so "no
// rebuild" and "not in the payload" are observed on the wire.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentStore } from "./store";
import type { CadDocument, Feature, RebuildReply } from "../types";
import type { GeometryBackend } from "../geometry/client";
import { resolveAppearance, sanitizeBodyAppearance } from "../appearance/presets";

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

const seed = (): CadDocument => ({
  parameters: {},
  features: [{ id: "b1", type: "box", length: 10, width: 10, height: 10 }] as unknown as Feature[],
});

describe("body appearance in the store", () => {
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
  afterEach(() => vi.useRealTimers());

  it("a change is one undo step, with no rebuild, and undo/redo take it back and forth", async () => {
    let docEvents = 0;
    store.onDocChange(() => docEvents++);
    store.setBodyAppearance(["Body1", "Body2"], { preset: "glass" });
    await settle();
    expect(store.bodyAppearance("Body1")).toEqual({ preset: "glass" });
    expect(store.bodyAppearance("Body2")).toEqual({ preset: "glass" });
    expect(store.dirty).toBe(true);
    expect(docEvents).toBeGreaterThan(0); // the tree and viewport hear of it
    expect(rebuilds).toHaveLength(0);

    store.undo();
    await settle();
    expect(store.bodyAppearance("Body1")).toBeUndefined();
    expect(store.bodyAppearances).toEqual({});
    store.redo();
    await settle();
    expect(store.bodyAppearance("Body2")).toEqual({ preset: "glass" });
    expect(rebuilds).toHaveLength(0);
  });

  it("setting what is already there records nothing", () => {
    store.setBodyAppearance(["Body1"], { preset: "steel", color: "#112233" });
    const before = store.canUndo;
    store.setBodyAppearance(["Body1"], { preset: "steel", color: "#112233" });
    store.undo();
    expect(before).toBe(true);
    expect(store.bodyAppearance("Body1")).toBeUndefined(); // ONE step to undo, not two
  });

  it("clearing removes the key, and an empty map leaves the file", () => {
    store.setBodyAppearance(["Body1"], { preset: "brass" });
    store.setBodyAppearance(["Body1"], null);
    expect(store.toObject().bodyAppearance).toBeUndefined();
  });

  it("is never sent to the sidecar", async () => {
    store.setBodyAppearance(["Body1"], { preset: "chrome" });
    store.addFeature({ id: "s2", type: "sketch", plane: "XZ", entities: [] } as unknown as Feature); // a real rebuild
    await settle();
    expect(rebuilds.length).toBeGreaterThan(0);
    for (const d of rebuilds) expect(JSON.stringify(d)).not.toContain("chrome");
  });

  it("saves as v12 only when used, and reopens", () => {
    expect(store.toObject().version).toBeLessThan(12);
    store.setBodyAppearance(["Body1"], { preset: "wood-dark", roughness: 0.4 });
    const saved = store.toObject();
    expect(saved.version).toBe(12);
    const other = new DocumentStore(stubBackend([]), seed());
    other.load(JSON.stringify(saved));
    expect(other.bodyAppearance("Body1")).toEqual({ preset: "wood-dark", roughness: 0.4 });
  });
});

describe("sanitizeBodyAppearance (a file from someone else is untrusted)", () => {
  it("keeps well-formed entries and drops the rest", () => {
    expect(sanitizeBodyAppearance({
      Body1: { preset: "glass" },
      Body2: { preset: "no-such-preset" },
      Body3: { preset: "steel", color: "javascript:alert(1)", roughness: 7 },
      Body4: "glass",
      Body5: { preset: "plexi", color: "#AABBCC" },
    })).toEqual({
      Body1: { preset: "glass" },
      Body3: { preset: "steel", roughness: 1 },
      Body5: { preset: "plexi", color: "#aabbcc" },
    });
    expect(sanitizeBodyAppearance(null)).toEqual({});
    expect(sanitizeBodyAppearance([1, 2])).toEqual({});
  });
});

describe("resolveAppearance", () => {
  it("applies the body's own colour and roughness over the preset", () => {
    const r = resolveAppearance({ preset: "aluminium-brushed", color: "#ff0000", roughness: 0.5 })!;
    expect(r.metalness).toBe(1);
    expect(r.color).toBe("#ff0000");
    expect(r.roughness).toBe(0.5);
    expect(resolveAppearance({ preset: "glass" })!.transmission).toBe(1);
    expect(resolveAppearance({ preset: "nope" })).toBeNull();
  });
});
