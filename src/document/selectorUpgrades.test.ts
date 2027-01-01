// A clean build's selectorUpgrades land in the document through a derived,
// no-undo write, then the rebuild after it carries match selectors. Entered
// through the real rebuild loop and DocumentStore.
import { describe, it, expect } from "vitest";
import { DocumentStore } from "./store";
import type { CadDocument, Feature, RebuildReply, RebuildResult, SelectorUpgrade } from "../types";
import type { GeometryBackend } from "../geometry/client";

const FP = { area: 1, centre: [0, 0, 5], normal: { dir: [0, 0, 1], tol: 0.9 } };
const ups: SelectorUpgrade[] = [
  { feature: "pp", field: "face", point: [0, 0, 5], kind: "face", fp: FP as never },
  { feature: "pp", field: "upTo", point: [0, 0, 10], kind: "face", fp: FP as never, body: "body2" },
  { feature: "fl", field: "edges", index: 1, point: [0, -10, 5], kind: "edge", fp: { curve: "line" } as never },
];

function make(withErrors = false) {
  const seen: Feature[][] = [];
  let n = 0;
  const be = {
    async rebuild(doc: CadDocument): Promise<RebuildReply> {
      seen.push(JSON.parse(JSON.stringify(doc.features)));
      n++;
      // the sidecar offers upgrades on the first build only, and only a clean one
      const r = {
        mesh: { positions: [0, 0, 0], indices: [0], faceIds: [0] }, edges: [],
        bbox: { min: [0, 0, 0], max: [1, 1, 1] }, bodies: [],
        ...(n === 1 && !withErrors ? { selectorUpgrades: ups } : {}),
      } as unknown as RebuildResult;
      return { ok: true, result: r };
    },
    async init() {}, onStatus() { return () => {}; }, connected: true,
  } as unknown as GeometryBackend;
  const doc = {
    parameters: {},
    features: [
      { id: "pp", type: "press-pull", operation: "join", distance: 0, body: "body1",
        face: { kind: "face", by: "nearest", point: [0, 0, 5], body: "body1" },
        upTo: { kind: "face", by: "nearest", point: [0, 0, 10] } },
      { id: "fl", type: "fillet", radius: 1, edges: [
        { kind: "edge", by: "match", fp: { curve: "line" } },
        { kind: "edge", by: "nearest", point: [0, -10, 5] }] },
    ],
  } as unknown as CadDocument;
  return { store: new DocumentStore(be, doc), seen };
}
const feat = (s: DocumentStore, id: string) => s.document.features.find((f) => f.id === id) as never as Record<string, any>;

describe("selector upgrades", () => {
  it("writes match selectors, keeps the body, and adds no undo step", async () => {
    const { store, seen } = make();
    await store.rebuildNow();
    await store.rebuildNow();
    expect(feat(store, "pp").face).toMatchObject({ kind: "face", by: "match", body: "body1" });
    expect(feat(store, "pp").upTo).toMatchObject({ by: "match", body: "body2" });
    expect(feat(store, "fl").edges[1]).toMatchObject({ kind: "edge", by: "match" });
    expect(feat(store, "fl").edges[0].by).toBe("match");
    expect(feat(store, "pp").face.point).toBeUndefined();
    // the rebuild AFTER the upgrade is sent match selectors
    const last = seen[seen.length - 1] as unknown as Record<string, any>[];
    expect(last[0]!.upTo.by).toBe("match");
    // undo has nothing to revert: the upgrade is not a history step
    expect(store.canUndo).toBe(false);
  });

  it("leaves a selector the user has re-picked since", async () => {
    const { store } = make();
    const f = feat(store, "pp");
    f.face.point = [1, 1, 5]; // re-picked before the reply lands
    await store.rebuildNow();
    await store.rebuildNow();
    expect(feat(store, "pp").face.by).toBe("nearest");
    expect(feat(store, "pp").upTo.by).toBe("match");
  });

  it("drops a reply that was built before a queued edit", async () => {
    const { store } = make();
    const orig = store["geometry"].rebuild.bind(store["geometry"]);
    let first = true;
    (store["geometry"] as any).rebuild = async (d: CadDocument) => {
      if (first) { first = false; void store.rebuildNow(); } // user edit lands mid-build
      return orig(d);
    };
    await store.rebuildNow();
    expect(feat(store, "pp").face.by).toBe("nearest");
    expect(feat(store, "fl").edges[1].by).toBe("nearest");
  });

  it("opening an old document hardens its picks without marking it unsaved", async () => {
    const { store } = make();
    const text = JSON.stringify({ parameters: {}, features: store.document.features });
    store.load(text);
    store.markSaved("/tmp/old.sindri"); // what openDocument does right after load
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
    expect(feat(store, "pp").face.by).toBe("match");
    expect(feat(store, "fl").edges[1].by).toBe("match");
    expect(store.dirty).toBe(false);
    expect(store.canUndo).toBe(false);
  });

  it("an upgrade landing after an edit keeps the document unsaved", async () => {
    const { store } = make();
    store.replaceFeature("fl", { ...feat(store, "fl"), radius: 2 } as never); // the user's edit: unsaved
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
    expect(feat(store, "pp").face.by).toBe("match");
    expect(store.dirty).toBe(true);
  });

  describe("fingerprint refresh of a lossy match pick", () => {
    const OLD = { curve: "line", length: 20 };
    const NEW = { curve: "line", length: 30 };
    const refresh: SelectorUpgrade[] = [
      { feature: "fl", field: "edges", index: 0, kind: "edge", fp: NEW as never, refresh: true, old: OLD as never },
    ];
    function build(preview: boolean, edit?: (d: Record<string, any>) => void) {
      let n = 0;
      const be = {
        async rebuild(): Promise<RebuildReply> {
          n++;
          return { ok: true, result: {
            mesh: { positions: [0, 0, 0], indices: [0], faceIds: [0] }, edges: [],
            bbox: { min: [0, 0, 0], max: [1, 1, 1] }, bodies: [],
            ...(n === 1 ? { selectorUpgrades: refresh } : {}),
          } as unknown as RebuildResult };
        },
        async init() {}, onStatus() { return () => {}; }, connected: true,
      } as unknown as GeometryBackend;
      const doc = { parameters: {}, features: [
        { id: "fl", type: "fillet", radius: 1, edges: [{ kind: "edge", by: "match", fp: OLD, nth: 1, body: "body1" }] },
      ] } as unknown as CadDocument;
      const store = new DocumentStore(be, doc);
      if (preview) store.setPreview({ id: "pv", type: "fillet", radius: 1, edges: [] } as unknown as Feature);
      if (edit) edit(feat(store, "fl"));
      return store;
    }

    it("replaces only the fingerprint, keeps nth and body, adds no undo step", async () => {
      const store = build(false);
      await store.rebuildNow();
      await store.rebuildNow();
      expect(feat(store, "fl").edges[0]).toMatchObject({ by: "match", fp: NEW, nth: 1, body: "body1" });
      expect(store.canUndo).toBe(false);
    });

    it("lands when the echoed fingerprint lists its keys in another order", async () => {
      const store = build(false, (f) => { f.edges[0].fp = { length: 20, curve: "line" }; });
      await store.rebuildNow();
      await store.rebuildNow();
      expect(feat(store, "fl").edges[0].fp).toEqual(NEW);
    });

    it("leaves a match the user has re-picked since", async () => {
      const store = build(false, (f) => { f.edges[0].fp = { curve: "line", length: 99 }; });
      await store.rebuildNow();
      await store.rebuildNow();
      expect(feat(store, "fl").edges[0].fp).toEqual({ curve: "line", length: 99 });
    });

    it("never lands from a preview build", async () => {
      const store = build(true);
      await store.rebuildNow();
      store.setPreview(null);
      await store.rebuildNow();
      expect(feat(store, "fl").edges[0].fp).toEqual(OLD);
    });

    it("never lands from a build that was sent with a preview, even if it ended mid-build", async () => {
      const store = build(false);
      const orig = store["geometry"].rebuild.bind(store["geometry"]);
      (store["geometry"] as any).rebuild = async (d: CadDocument) => {
        const r = await orig(d);
        (store as any).preview = null; // the tool closes while the build is in flight
        return r;
      };
      store.setPreview({ id: "pv", type: "fillet", radius: 1, edges: [] } as unknown as Feature);
      await new Promise((r) => setTimeout(r, 30)); // the rebuild setPreview started drains
      expect(feat(store, "fl").edges[0].fp).toEqual(OLD);
    });
  });

  describe("a datum plane's nested edge picks and its cache", () => {
    const OLD = { curve: "line", length: 40, mid: [20, 0, 20] };
    const NEW = { curve: "line", length: 40, mid: [20, 0, 35] };
    const C20 = { origin: [20, 0, 20], normal: [0, -0.5, 0.866], xdir: [1, 0, 0] };
    const C35 = { origin: [20, 0, 35], normal: [0, -0.5, 0.866], xdir: [1, 0, 0] };
    const N20 = { origin: [0, 0, 20], normal: [0, 1, 0], xdir: [-1, 0, 0] };
    const N35 = { origin: [0, 0, 35], normal: [0, 1, 0], xdir: [-1, 0, 0] };
    const offers = [
      { feature: "a1", field: "hinge", path: ["hinge", "edge"], kind: "edge", fp: NEW, refresh: true, old: OLD },
      { feature: "a1", field: "plane", kind: "plane", refresh: true, old: C20, to: C35 },
      { feature: "n1", field: "normalTo", path: ["normalTo", "edge"], kind: "edge", fp: NEW, refresh: true, old: OLD },
      { feature: "n1", field: "plane", kind: "plane", refresh: true, old: N20, to: N35 },
    ] as unknown as RebuildResult["selectorUpgrades"];
    const FACE = { kind: "face", by: "nearest", point: [20, 1, 20], body: "body1" };
    function build(edit?: (s: DocumentStore) => void) {
      const seen: Record<string, any>[][] = [];
      let n = 0;
      const be = {
        async rebuild(doc: CadDocument): Promise<RebuildReply> {
          seen.push(JSON.parse(JSON.stringify(doc.features)));
          n++;
          return { ok: true, result: {
            mesh: { positions: [0, 0, 0], indices: [0], faceIds: [0] }, edges: [],
            bbox: { min: [0, 0, 0], max: [1, 1, 1] }, bodies: [],
            ...(n === 1 ? { selectorUpgrades: offers } : {}),
          } as unknown as RebuildResult };
        },
        async init() {}, onStatus() { return () => {}; }, connected: true,
      } as unknown as GeometryBackend;
      const doc = { parameters: {}, features: [
        { id: "a1", type: "datumPlane", plane: C20, angle: 30,
          hinge: { kind: "edge", edge: { kind: "edge", by: "match", fp: OLD, body: "body1" } },
          angleFrom: { plane: { origin: [0, 0, 20], normal: [0, 0, 1], xdir: [1, 0, 0] }, face: FACE } },
        { id: "n1", type: "datumPlane", plane: N20, along: 0.5,
          normalTo: { kind: "edge", edge: { kind: "edge", by: "match", fp: OLD, body: "body1" } } },
      ] } as unknown as CadDocument;
      const store = new DocumentStore(be, doc);
      edit?.(store);
      return { store, seen };
    }

    it("writes the fingerprint at its path and the cache over the old one, no undo step, still saved", async () => {
      const { store, seen } = build();
      const before = feat(store, "a1");
      await store.rebuildNow();
      await store.rebuildNow();
      const a1 = feat(store, "a1"), n1 = feat(store, "n1");
      expect(a1.hinge).toEqual({ kind: "edge", edge: { kind: "edge", by: "match", fp: NEW, body: "body1" } });
      expect(n1.normalTo).toEqual({ kind: "edge", edge: { kind: "edge", by: "match", fp: NEW, body: "body1" } });
      expect(a1.plane).toEqual(C35);
      expect(n1.plane).toEqual(N35);
      expect(a1.angleFrom.face).toEqual(FACE); // a plane anchor: left as it is
      // new objects all the way down (the delta wire diffs by reference); the old ones untouched
      expect(a1).not.toBe(before);
      expect(before.hinge.edge.fp).toEqual(OLD);
      expect(before.plane).toEqual(C20);
      // the rebuild after it is sent the refreshed document
      const last = seen[seen.length - 1]!;
      expect(last[0]!.hinge.edge.fp).toEqual(NEW);
      expect(last[1]!.plane).toEqual(N35);
      expect(store.canUndo).toBe(false);
      expect(store.dirty).toBe(false);
    });

    it("writes one pick of a list in place: the list stays a list and its other picks the same objects", async () => {
      const pick = () => ({ kind: "vertex", end: 1, edge: { kind: "edge", by: "match", fp: OLD, body: "body1" } });
      const { store } = build((s) => {
        Object.assign(feat(s, "a1"), { throughPoints: [pick(), pick(), pick()] });
        offers!.push({ feature: "a1", field: "throughPoints", path: ["throughPoints", 1, "edge"], kind: "edge", fp: NEW, refresh: true, old: OLD } as never);
      });
      const before = feat(store, "a1").throughPoints;
      await store.rebuildNow();
      offers!.pop();
      await store.rebuildNow();
      const now = feat(store, "a1").throughPoints;
      expect(Array.isArray(now)).toBe(true);
      expect(now.map((p: any) => p.edge.fp)).toEqual([OLD, NEW, OLD]);
      expect(now[1]).toEqual({ ...pick(), edge: { ...pick().edge, fp: NEW } });
      expect(now[0]).toBe(before[0]);
      expect(before[1].edge.fp).toEqual(OLD);
    });

    it("leaves a pick or a cache the user has changed since", async () => {
      const { store } = build((s) => {
        feat(s, "a1").hinge.edge.fp = { curve: "line", length: 99 };
        feat(s, "n1").plane = { origin: [0, 5, 20], normal: [0, 1, 0], xdir: [-1, 0, 0] };
      });
      await store.rebuildNow();
      await store.rebuildNow();
      expect(feat(store, "a1").hinge.edge.fp).toEqual({ curve: "line", length: 99 });
      expect(feat(store, "a1").plane).toEqual(C35);
      expect(feat(store, "n1").normalTo.edge.fp).toEqual(NEW);
      expect(feat(store, "n1").plane).toEqual({ origin: [0, 5, 20], normal: [0, 1, 0], xdir: [-1, 0, 0] });
    });
  });
});

describe("a sweep's path picks are refreshed like a fillet's edges", () => {
  // A path picked off a body (sweep `pathEdges`) goes stale the way a fillet's
  // edges do when an upstream dimension moves them. The sidecar offers the
  // refresh on field "pathEdges"; the store must land it in place, keep each
  // pick's body, and leave a pick the user re-picked since alone.
  const OLD = { curve: "circle", mid: [0, -20, 20], radius_distinct: true };
  const NEW = { curve: "circle", mid: [0, -20, 30], radius_distinct: true };
  function sweepStore(repicked = false) {
    let n = 0;
    const be = {
      async rebuild(): Promise<RebuildReply> {
        n++;
        const up: SelectorUpgrade[] = [
          { feature: "sw", field: "pathEdges", index: 1, kind: "edge", fp: NEW as never, refresh: true, old: OLD as never },
        ];
        const r = {
          mesh: { positions: [0, 0, 0], indices: [0], faceIds: [0] }, edges: [],
          bbox: { min: [0, 0, 0], max: [1, 1, 1] }, bodies: [],
          ...(n === 1 ? { selectorUpgrades: up } : {}),
        } as unknown as RebuildResult;
        return { ok: true, result: r };
      },
      async init() {}, onStatus() { return () => {}; }, connected: true,
    } as unknown as GeometryBackend;
    const other = { kind: "edge", by: "match", body: "body1", fp: { curve: "line", mid: [0, 0, 30] } };
    const doc = {
      parameters: {},
      features: [{ id: "sw", type: "sweep", profile: "prof", operation: "join", pathEdges: [
        other,
        { kind: "edge", by: "match", body: "body1", fp: repicked ? { curve: "circle", mid: [9, 9, 9] } : OLD },
      ] }],
    } as unknown as CadDocument;
    return new DocumentStore(be, doc);
  }

  it("lands the new fingerprint at its index, keeps the body, adds no undo step", async () => {
    const store = sweepStore();
    await store.rebuildNow();
    const path = feat(store, "sw").pathEdges;
    expect(path[1]).toEqual({ kind: "edge", by: "match", body: "body1", fp: NEW });
    expect(path[0].fp).toEqual({ curve: "line", mid: [0, 0, 30] });
    expect(store.canUndo).toBe(false);
  });

  it("leaves a path pick re-picked since", async () => {
    const store = sweepStore(true);
    await store.rebuildNow();
    expect(feat(store, "sw").pathEdges[1].fp).toEqual({ curve: "circle", mid: [9, 9, 9] });
  });
});
