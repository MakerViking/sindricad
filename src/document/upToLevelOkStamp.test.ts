// A press/pull "up to" is refused when already level at creation, but is kept
// amber on a rebuild. The sidecar tells them apart by `upToLevelOk`, which the
// store stamps (derived, no undo) after the first fully clean build. Entered
// through addFeature and the real rebuild loop.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DocumentStore } from "./store";
import type { CadDocument, Feature, RebuildReply, RebuildResult } from "../types";
import type { GeometryBackend } from "../geometry/client";
import { reasonedByFeature } from "../features/splitWarnings";
import { findSelectorAt, replaceSelectorAt } from "../features/repickReference";

const okResult = (featureErrors?: unknown[]): RebuildResult =>
  ({
    mesh: { positions: [0, 0, 0], indices: [0], faceIds: [0] },
    edges: [],
    bbox: { min: [0, 0, 0], max: [1, 1, 1] },
    bodies: [],
    ...(featureErrors ? { featureErrors, featureError: featureErrors[0] } : {}),
  }) as unknown as RebuildResult;

function make(errors?: unknown[]) {
  const seen: unknown[] = [];
  const be = {
    async rebuild(doc: CadDocument): Promise<RebuildReply> {
      seen.push(JSON.parse(JSON.stringify(doc.features)));
      return { ok: true, result: okResult(errors) };
    },
    async init() {},
    onStatus() { return () => {}; },
    connected: true,
  } as unknown as GeometryBackend;
  const store = new DocumentStore(be, { parameters: {}, features: [] } as unknown as CadDocument);
  return { store, seen };
}

const pp = {
  id: "pp", type: "press-pull", operation: "join", distance: 0, body: "body1",
  face: { kind: "face", by: "nearest", point: [0, 0, 5] },
  upTo: { kind: "face", by: "nearest", point: [0, 0, 10] },
} as unknown as Feature;

// Flush the rebuild loop. Calling rebuildNow() while addFeature's build is still
// out queues another one and makes the first reply stale (it never stamps).
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

const flag = (s: DocumentStore) =>
  (s.document.features.find((f) => f.id === "pp") as unknown as { upToLevelOk?: boolean }).upToLevelOk;

describe("upToLevelOk stamping", () => {
  it("is absent when the feature is created, so creation still refuses", async () => {
    const { store, seen } = make();
    store.addFeature(pp);
    expect(flag(store)).toBeUndefined();
    expect((seen[0] as { upToLevelOk?: boolean }[])[0]?.upToLevelOk).toBeUndefined();
  });

  it("is stamped after the first clean build and reaches the next rebuild", async () => {
    const { store, seen } = make();
    store.addFeature(pp);
    await settle(); // the build addFeature started lands, then the one the stamp queues
    expect(flag(store)).toBe(true);
    const last = seen[seen.length - 1] as { upToLevelOk?: boolean }[];
    expect(last[0]?.upToLevelOk).toBe(true);
  });

  it("is not stamped when the build reported a feature error", async () => {
    const { store } = make([{ feature_id: "pp", message: "x" }]);
    store.addFeature(pp);
    await settle();
    expect(flag(store)).toBeUndefined();
  });

  // Thomas's document has red features LATER in the timeline (f24/f26/f27). A
  // whole-build "zero errors" rule never stamped his f11, so a legitimate level
  // up-to went red on any edit. The rule is per feature.
  const later = (id: string) =>
    ({ id, type: "box", length: 1, width: 1, height: 1 }) as unknown as Feature;
  const flagOf = (s: DocumentStore, id: string) =>
    (s.document.features.find((f) => f.id === id) as unknown as { upToLevelOk?: boolean }).upToLevelOk;

  it("is stamped when only a LATER feature is red", async () => {
    const { store } = make([{ feature_id: "late", message: "x" }]);
    store.addFeature(pp);
    store.addFeature(later("late"));
    await settle(); // the build addFeature started lands, then the one the stamp queues
    expect(flagOf(store, "pp")).toBe(true);
  });

  it("is not stamped when a feature BEFORE it is red", async () => {
    const { store } = make([{ feature_id: "early", message: "x" }]);
    store.addFeature(later("early"));
    store.addFeature(pp);
    await settle(); // the build addFeature started lands, then the one the stamp queues
    expect(flagOf(store, "pp")).toBeUndefined();
  });

  it("is not stamped when the build error names no feature", async () => {
    const { store } = make([{ message: "x" }]);
    store.addFeature(pp);
    await settle(); // the build addFeature started lands, then the one the stamp queues
    expect(flagOf(store, "pp")).toBeUndefined();
  });

  // A reply describes the features that were SENT. The user re-picks the up-to
  // while a clean build is in flight: that build's "clean" says nothing about
  // the new target, which may well be level already and must still refuse.
  describe("a reply overtaken by an edit", () => {
    const repicked = { ...pp, upTo: { kind: "face", by: "nearest", point: [0, 0, 7] } } as unknown as Feature;
    function racing(edit: (s: DocumentStore) => void) {
      let n = 0;
      const sent: { upToLevelOk?: boolean }[][] = [];
      let store!: DocumentStore;
      const be = {
        async rebuild(doc: CadDocument): Promise<RebuildReply> {
          n++;
          sent.push(JSON.parse(JSON.stringify(doc.features)));
          if (n === 1) edit(store); // lands while the first build is still out
          // the build of the re-picked feature refuses it: already level, no flag
          const errs = n === 1 ? undefined : [{ feature_id: "pp", message: "already level" }];
          return { ok: true, result: okResult(errs) };
        },
        async init() {}, onStatus() { return () => {}; }, connected: true,
      } as unknown as GeometryBackend;
      store = new DocumentStore(be, { parameters: {}, features: [pp] } as unknown as CadDocument);
      return { store, sent };
    }

    it("does not stamp the feature the user re-picked (queued rebuild)", async () => {
      const { store, sent } = racing((s) => s.replaceFeature("pp", repicked));
      await store.rebuildNow();
      expect(flag(store)).toBeUndefined();
      // and the re-picked feature is sent without the flag, so the sidecar refuses it
      expect(sent[sent.length - 1]![0]!.upToLevelOk).toBeUndefined();
    });

    it("does not stamp from a reply an edit's debounced rebuild is waiting behind", async () => {
      vi.stubGlobal("window", { setTimeout, clearTimeout });
      try {
        const { store } = racing((s) => s.updateFeature("pp", { upTo: (repicked as unknown as { upTo: unknown }).upTo } as never));
        await store.rebuildNow();
        expect(flag(store)).toBeUndefined();
        await new Promise((r) => setTimeout(r, 200)); // the debounced rebuild runs and refuses
        expect(flag(store)).toBeUndefined();
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it("leaves a freshly opened document clean and adds no undo step", async () => {
    const { store } = make();
    store.load(JSON.stringify({ parameters: {}, features: [pp] }));
    store.markSaved("/tmp/old.sindri"); // what openDocument does right after load
    await settle();
    expect(flag(store)).toBe(true);
    expect(store.dirty).toBe(false);
    expect(store.canUndo).toBe(false);
  });

  it("does not stamp the same feature twice (no rebuild loop)", async () => {
    const { store, seen } = make([{ feature_id: "late", message: "x" }]);
    store.addFeature(pp);
    store.addFeature(later("late"));
    await settle(); // the build addFeature started lands, then the one the stamp queues
    const n = seen.length;
    expect(flagOf(store, "pp")).toBe(true);
    await settle(); // a stamp that re-fired would rebuild on its own, forever
    expect(seen.length).toBe(n);
    await store.rebuildNow();
    expect(seen.length).toBe(n + 1);
  });
});

// Thomas's leatherman: f11 came level after a sketch edit, and the amber
// "already level" chip then lit on EVERY widen of a correct model. The note is
// said once: the reply that carries it stamps `upToLevelSeen` (no undo, a clean
// document stays clean, no rebuild of its own), and the sidecar is silent for a
// stamped feature. The backend here plays the sidecar's level branch.
describe("the already-level note is said once", () => {
  const stamped = { ...pp, upToLevelOk: true } as unknown as Feature;
  function levelBackend() {
    const sent: { id: string; upToLevelOk?: boolean; upToLevelSeen?: boolean }[][] = [];
    const be = {
      async rebuild(doc: CadDocument): Promise<RebuildReply> {
        const feats = JSON.parse(JSON.stringify(doc.features)) as (typeof sent)[number];
        sent.push(feats);
        const p = feats.find((f) => f.id === "pp");
        const result = okResult();
        if (p?.upToLevelOk) {
          // stamped: still sent, acknowledged and reasonless (builder.py)
          (result as unknown as { diagnostics: unknown[] }).diagnostics = [{
            feature_id: "pp", kind: "upToLevel", code: "upToLevel", resolved: 0, confidence: 0, lossy: false,
            ...(p.upToLevelSeen ? { acknowledged: true } : { reason: "the up to target is already level with the face" }),
          }];
        }
        return { ok: true, result };
      },
      async init() {}, onStatus() { return () => {}; }, connected: true,
    } as unknown as GeometryBackend;
    const store = new DocumentStore(be, { parameters: {}, features: [] } as unknown as CadDocument);
    return { store, sent };
  }
  const seenOf = (s: DocumentStore) =>
    (s.document.features.find((f) => f.id === "pp") as unknown as { upToLevelSeen?: boolean }).upToLevelSeen;
  // what the user SEES: the timeline chip and the toast both read reasonedByFeature
  const notes = (s: DocumentStore) =>
    (reasonedByFeature(s.buildState.result?.diagnostics, () => true).get("pp") ?? [])
      .filter((d) => d.code === "upToLevel").length;
  const undoDepth = (s: DocumentStore) => (s as unknown as { undoStack: unknown[] }).undoStack.length;

  it("shows the note on the first level build, then the next build is silent", async () => {
    const { store, sent } = levelBackend();
    store.load(JSON.stringify({ parameters: {}, features: [stamped] }));
    store.markSaved("/tmp/old.sindri");
    await settle();
    // the first build said it, and it stays on screen: the stamp queues no rebuild
    expect(sent.length).toBe(1);
    expect(notes(store)).toBe(1);
    expect(seenOf(store)).toBe(true);
    expect(store.dirty).toBe(false);
    expect(store.canUndo).toBe(false);
    // the next build, whatever starts it, carries the stamp and is silent
    await store.rebuildNow();
    expect(sent[sent.length - 1]!.find((f) => f.id === "pp")!.upToLevelSeen).toBe(true);
    expect(notes(store)).toBe(0);
    await settle();
    expect(sent.length).toBe(2);
  });

  it("stamps after a user edit without an undo step, and the document stays unsaved", async () => {
    const { store, sent } = levelBackend();
    store.load(JSON.stringify({ parameters: {}, features: [stamped] }));
    store.markSaved("/tmp/old.sindri");
    // the edit lands before the open build has run (what a widen in a sketch does)
    store.addFeature({ id: "late", type: "box", length: 1, width: 1, height: 1 } as unknown as Feature);
    const depth = undoDepth(store);
    await settle();
    expect(seenOf(store)).toBe(true);
    expect(undoDepth(store)).toBe(depth);
    expect(store.dirty).toBe(true);
    // one undo reverts the user's edit, not the stamp
    store.undo();
    await settle();
    expect(store.document.features.some((f) => f.id === "late")).toBe(false);
    expect(sent.length).toBeGreaterThan(1);
  });

  it("is not stamped when the feature lies after a red one", async () => {
    const { store } = levelBackend();
    const be = (store as unknown as { geometry: GeometryBackend }).geometry;
    const inner = be.rebuild.bind(be);
    (be as unknown as { rebuild: typeof be.rebuild }).rebuild = async (doc: CadDocument) => {
      const r = await inner(doc);
      if (r.ok) {
        const res = r.result as unknown as { featureErrors: unknown[]; featureError: unknown };
        res.featureErrors = [{ feature_id: "early", message: "x" }];
        res.featureError = res.featureErrors[0];
      }
      return r;
    };
    store.load(JSON.stringify({ parameters: {}, features: [
      { id: "early", type: "box", length: 1, width: 1, height: 1 }, stamped] }));
    await settle();
    expect(seenOf(store)).toBeUndefined();
  });

  describe("a changed target says it again", () => {
    // user edits debounce through window.setTimeout; run them on the next tick
    beforeEach(() => { vi.stubGlobal("window", { setTimeout: (fn: () => void) => setTimeout(fn, 0), clearTimeout }); });
    afterEach(() => { vi.unstubAllGlobals(); });

    // A re-pick (or a datum swap, a new offset, another pushed face) is a new
    // target. Level too, it moved nothing, and the note is the only thing that
    // says so: the stamp that quieted the OLD target must not quiet it.
    it("says it again after you re-pick the up-to face onto another level face", async () => {
      const { store, sent } = levelBackend();
      store.load(JSON.stringify({ parameters: {}, features: [stamped] }));
      store.markSaved("/tmp/old.sindri");
      await settle();
      await store.rebuildNow();
      expect(seenOf(store)).toBe(true);
      expect(notes(store)).toBe(0);
      // the Re-pick path in featureStarters: findSelectorAt + replaceSelectorAt + updateFeature
      const cur = store.document.features.find((f) => f.id === "pp")!;
      const site = findSelectorAt(cur, [0, 0, 10])!;
      expect(site).not.toBeNull();
      store.updateFeature("pp", replaceSelectorAt(cur, site, { kind: "face", by: "nearest", point: [5, 5, 10] } as never));
      await settle();
      const built = sent[sent.length - 1]!.find((f) => f.id === "pp")!;
      expect((built as unknown as { upTo: { point: number[] } }).upTo.point).toEqual([5, 5, 10]);
      expect(built.upToLevelSeen).toBeUndefined();
      expect(built.upToLevelOk).toBe(true); // made fine: amber, not red
      expect(notes(store)).toBe(1);
      // said once for the new target too
      expect(seenOf(store)).toBe(true);
      await store.rebuildNow();
      expect(notes(store)).toBe(0);
      // one undo reverts the re-pick, and no stamp occupies an undo step
      store.undo();
      expect((store.document.features.find((f) => f.id === "pp") as unknown as { upTo: { point: number[] } }).upTo.point)
        .toEqual([0, 0, 10]);
      expect(store.canUndo).toBe(false);
    });

    it("says it again after you change the offset", async () => {
      const { store, sent } = levelBackend();
      store.load(JSON.stringify({ parameters: {}, features: [{ ...stamped, upToLevelSeen: true }] }));
      await settle();
      expect(notes(store)).toBe(0);
      store.updateFeature("pp", { upToOffset: 0 } as never);
      await settle();
      expect(sent[sent.length - 1]!.find((f) => f.id === "pp")!.upToLevelSeen).toBeUndefined();
      expect(notes(store)).toBe(1);
    });

    it("stays quiet through edits that leave the target alone", async () => {
      const { store, sent } = levelBackend();
      store.load(JSON.stringify({ parameters: {}, features: [{ ...stamped, upToLevelSeen: true }] }));
      await settle();
      // a widen elsewhere, and an edit of this feature that is not its target
      store.addFeature({ id: "late", type: "box", length: 1, width: 1, height: 1 } as unknown as Feature);
      await settle();
      store.updateFeature("pp", { distance: 3 } as never);
      await settle();
      expect(sent.length).toBe(3);
      expect(sent.every((feats) => feats.find((f) => f.id === "pp")!.upToLevelSeen === true)).toBe(true);
      expect(notes(store)).toBe(0);
    });

    it("is not re-armed by a derived write that rewrites the up-to selector", async () => {
      // a selector upgrade swaps a point pick for its fingerprint: same target
      const { store, sent } = levelBackend();
      store.load(JSON.stringify({ parameters: {}, features: [{ ...stamped, upToLevelSeen: true }] }));
      await settle();
      (store as unknown as { applyDerived(fn: (d: CadDocument) => void, i?: boolean, k?: boolean): void }).applyDerived((d) => {
        const i = d.features.findIndex((f) => f.id === "pp");
        d.features[i] = { ...d.features[i], upTo: { kind: "face", by: "match", fp: {} } } as unknown as Feature;
      }, true, true);
      await settle();
      expect(sent[sent.length - 1]!.find((f) => f.id === "pp")!.upToLevelSeen).toBe(true);
      expect(notes(store)).toBe(0);
    });
  });

  it("is not stamped from a build that did not say it", async () => {
    const { store } = make();
    store.load(JSON.stringify({ parameters: {}, features: [stamped] }));
    await settle();
    expect(seenOf(store)).toBeUndefined();
  });
});
