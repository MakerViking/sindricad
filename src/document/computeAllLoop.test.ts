// Compute All and the rebuild loop (debt audit 2026-12-11, P12). Compute All
// used to be a round trip of its own beside the loop: it took the loop's
// `rebuilding` flag and never drained it, so an edit made while it ran was
// queued and then not built until the NEXT edit (the screen showed a model
// without the latest change); it had no busy op, and so no Cancel; and asked
// for while a rebuild ran, it turned into an ordinary cached rebuild. Driven
// through the real DocumentStore against a backend that holds every build.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentStore } from "./store";
import { t } from "../i18n";
import type { CadDocument, Feature, RebuildReply } from "../types";
import type { GeometryBackend } from "../geometry/client";

const okReply = (): RebuildReply => ({
  ok: true,
  result: {
    mesh: { positions: new Float32Array(0), indices: new Uint32Array(0), faceIds: new Uint32Array(0) },
    edges: [],
    bbox: { min: [0, 0, 0], max: [1, 1, 1] },
  },
} as unknown as RebuildReply);

/** Every build waits for `release()`; `sent` says which op asked and for what. */
function heldBackend() {
  const sent: { op: "rebuild" | "computeAll"; ids: string[] }[] = [];
  const waiting: ((r: RebuildReply) => void)[] = [];
  let cancels = 0;
  const ask = (op: "rebuild" | "computeAll") => (doc: CadDocument): Promise<RebuildReply> => {
    sent.push({ op, ids: doc.features.map((f) => f.id) });
    return new Promise((res) => waiting.push(res));
  };
  const backend = {
    rebuild: ask("rebuild"),
    computeAll: ask("computeAll"),
    async cancel() {
      cancels++;
      return true;
    },
    async init() {},
    onStatus() { return () => {}; },
    connected: true,
  } as unknown as GeometryBackend;
  return {
    backend,
    sent,
    get waiting() { return waiting.length; },
    get cancels() { return cancels; },
    release(r: RebuildReply = okReply()) {
      const next = waiting.shift();
      if (!next) throw new Error("no build is waiting");
      next(r);
    },
  };
}

const box = (id: string): Feature => ({ id, type: "box", length: 10, width: 10, height: 10 }) as Feature;
const flush = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

beforeEach(() => {
  vi.stubGlobal("window", { setTimeout, clearTimeout });
});
afterEach(() => void vi.unstubAllGlobals());

describe("Compute All", () => {
  it("builds the edit made while it ran, as soon as it finishes", async () => {
    const h = heldBackend();
    const store = new DocumentStore(h.backend, { parameters: {}, features: [box("f1")] });
    void store.computeAllNow();
    await flush();
    expect(h.sent).toEqual([{ op: "computeAll", ids: ["f1"] }]);

    store.addFeature(box("f2")); // while Compute All runs
    h.release();
    await flush();
    // the edit is built now, not at the next edit
    expect(h.sent.slice(1)).toEqual([{ op: "rebuild", ids: ["f1", "f2"] }]);
    h.release();
    await flush();
    expect(store.buildState.building).toBe(false);
    expect(store.awaitsBuild("f2")).toBe(false);
  });

  it("is a busy op under its own name, and Cancel stops it", async () => {
    const h = heldBackend();
    const store = new DocumentStore(h.backend, { parameters: {}, features: [box("f1")] });
    void store.computeAllNow();
    await flush();
    expect(store.busyState.active).toBe(true);
    expect(store.busyState.label).toBe(t("tool.computeAll"));

    expect(await store.cancelBusy()).toBe(true);
    expect(h.cancels).toBe(1);
    h.release({ ok: false, error: { code: "cancelled", message: "cancelled" } } as RebuildReply);
    await flush();
    expect(store.busyState.active).toBe(false);
    expect(store.buildState.cancelled).toBe(true);
  });

  it("asked for during a rebuild, still bypasses the caches when its turn comes", async () => {
    const h = heldBackend();
    const store = new DocumentStore(h.backend, { parameters: {}, features: [box("f1")] });
    store.addFeature(box("f2"));
    await flush();
    expect(h.sent).toEqual([{ op: "rebuild", ids: ["f1", "f2"] }]);

    void store.computeAllNow();
    h.release();
    await flush();
    expect(h.sent.slice(1)).toEqual([{ op: "computeAll", ids: ["f1", "f2"] }]);
    h.release();
    await flush();
    expect(h.waiting).toBe(0); // one Compute All, then nothing more
    expect(store.busyState.active).toBe(false);
  });

  it("does not carry over to a document opened before its turn came", async () => {
    const h = heldBackend();
    const store = new DocumentStore(h.backend, { parameters: {}, features: [box("f1")] });
    store.addFeature(box("f2"));
    await flush();
    void store.computeAllNow(); // queued behind the rebuild
    store.loadDocument({ parameters: {}, features: [box("g1")] });
    h.release();
    await flush();
    expect(h.sent[h.sent.length - 1]).toEqual({ op: "rebuild", ids: ["g1"] });
  });
});
