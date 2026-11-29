// A widened sketch left its extrude's stored region point outside the cell the
// entity ids name, and the amber regionRebound note stayed on every build after
// (nothing rewrote the point). The sidecar now offers the cell's interior point
// as a RegionPointRefresh beside the selector upgrades; the store writes it over
// the point it was built from, with no undo step, and the next build is sent the
// new point. Entered through the real rebuild loop and DocumentStore.
import { describe, it, expect } from "vitest";
import { DocumentStore } from "./store";
import type { CadDocument, Feature, RebuildReply, RebuildResult, RegionPointRefresh } from "../types";
import type { GeometryBackend } from "../geometry/client";

const OLD: [number, number, number] = [19, 0, 0];
const TO: [number, number, number] = [22.25, 3.5, 0];
const NOTE = { feature_id: "ex", kind: "regionRebound", code: "regionRebound", resolved: 0, confidence: 0, lossy: false, reason: "x", at: OLD };

function make(opts: { refresh?: RegionPointRefresh[]; preview?: boolean; field?: "regions" | "region" } = {}) {
  const field = opts.field ?? "regions";
  const refresh: RegionPointRefresh[] = opts.refresh ?? [
    field === "regions"
      ? { feature: "ex", field, index: 1, kind: "region", refresh: true, old: OLD, to: TO }
      : { feature: "ex", field, kind: "region", refresh: true, old: OLD, to: TO },
  ];
  const seen: Feature[][] = [];
  const be = {
    async rebuild(doc: CadDocument): Promise<RebuildReply> {
      seen.push(JSON.parse(JSON.stringify(doc.features)));
      // the sidecar: while the stored point is the stale one, the reply offers
      // the refresh (and would show the note); once it is the cell's interior
      // point, the build is quiet
      const ex = doc.features.find((f) => f.id === "ex") as unknown as Record<string, any>;
      const pt = field === "regions" ? ex.regions[1] : ex.region;
      const stale = JSON.stringify(pt) === JSON.stringify(OLD);
      const r = {
        mesh: { positions: [0, 0, 0], indices: [0], faceIds: [0] }, edges: [],
        bbox: { min: [0, 0, 0], max: [1, 1, 1] }, bodies: [],
        ...(stale ? { selectorUpgrades: refresh, diagnostics: [NOTE] } : {}),
      } as unknown as RebuildResult;
      return { ok: true, result: r };
    },
    async init() {}, onStatus() { return () => {}; }, connected: true,
  } as unknown as GeometryBackend;
  const ex: Record<string, unknown> = {
    id: "ex", type: "extrude", sketch: "s1", distance: 5, operation: "new",
    regionEntities: [["a"], ["o"]], regionHoleEntities: [[], [["i"]]],
  };
  if (field === "regions") ex.regions = [[-30, 0, 0], OLD];
  else ex.region = OLD;
  const doc = {
    parameters: {},
    features: [{ id: "s1", type: "sketch", plane: "XY", entities: [] }, ex],
  } as unknown as CadDocument;
  const store = new DocumentStore(be, doc);
  if (opts.preview) store.setPreview({ id: "pv", type: "fillet", radius: 1, edges: [] } as unknown as Feature);
  return { store, seen };
}
const ex = (s: DocumentStore) => s.document.features.find((f) => f.id === "ex") as never as Record<string, any>;
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

describe("region point refresh", () => {
  it("writes the cell's point over the stale one, keeps the rest, adds no undo step", async () => {
    const { store, seen } = make();
    await store.rebuildNow();
    await settle();
    expect(ex(store).regions).toEqual([[-30, 0, 0], TO]);
    expect(ex(store).regionEntities).toEqual([["a"], ["o"]]);
    expect(store.canUndo).toBe(false);
    // the build after it is sent the new point, and the stub then shows no note
    const last = seen[seen.length - 1]!.find((f) => f.id === "ex") as unknown as Record<string, any>;
    expect(last.regions[1]).toEqual(TO);
  });

  it("refreshes the legacy single `region` too", async () => {
    const { store } = make({ field: "region" });
    await store.rebuildNow();
    await settle();
    expect(ex(store).region).toEqual(TO);
  });

  it("leaves an area re-picked since the build alone", async () => {
    const { store } = make();
    ex(store).regions[1] = [5, 5, 0]; // the user picked another area before the reply landed
    await store.rebuildNow();
    await settle();
    expect(ex(store).regions[1]).toEqual([5, 5, 0]);
  });

  it("is never written while a preview is open", async () => {
    const { store } = make({ preview: true });
    await store.rebuildNow();
    await settle();
    expect(ex(store).regions[1]).toEqual(OLD);
  });

  it("opening a document does not mark it unsaved", async () => {
    const { store } = make();
    store.load(JSON.stringify({ parameters: {}, features: store.document.features }));
    store.markSaved("/tmp/old.sindri");
    await settle();
    expect(ex(store).regions[1]).toEqual(TO);
    expect(store.dirty).toBe(false);
    expect(store.canUndo).toBe(false);
  });
});
