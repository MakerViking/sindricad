// A Revolve and a Sweep now store the sketch areas they were made from, in the
// three fields an Extrude uses. Everything that keeps an extrude's areas true
// while its sketch changes has to reach them too, or the new fields would go
// stale the first time the sketch was edited: the carry of an edit that
// renames curves, the move of the sketch's plane, the region point the build
// refreshes, and a plain number typed in the Inspector (which must leave them
// alone). Each is driven here for all three feature types.
import { describe, it, expect, vi } from "vitest";
import { DocumentStore, applyRegionCarry } from "./store";
import { moveSketchPlane } from "./sketchPlaneEdits";
import { areaCount, areaSketchOf, isAreaFeature, profileAreas } from "./profileAreas";
import type { CadDocument, Feature, RebuildReply, RebuildResult, RegionPointRefresh } from "../types";
import type { GeometryBackend } from "../geometry/client";

const AREAS = { regions: [[5, 5, 0], [30, 0, 0]], regionEntities: [["a"], ["o"]], regionHoleEntities: [[], [["i"]]] };

/** One feature of each kind on sketch s1, carrying the same two areas. */
const MADE: Record<"extrude" | "revolve" | "sweep", Record<string, unknown>> = {
  extrude: { id: "f", type: "extrude", sketch: "s1", distance: 5, operation: "new" },
  revolve: { id: "f", type: "revolve", sketch: "s1", axis: "Z", angle: 360, operation: "new" },
  sweep: { id: "f", type: "sweep", profile: "s1", path: "s2", operation: "new" },
};
const KINDS = Object.keys(MADE) as (keyof typeof MADE)[];

const docWith = (kind: keyof typeof MADE, areas: Record<string, unknown> = AREAS): CadDocument => ({
  parameters: {},
  features: [
    { id: "s1", type: "sketch", plane: "XY", entities: [] },
    { id: "s2", type: "sketch", plane: "XZ", entities: [] },
    { ...MADE[kind], ...structuredClone(areas) },
  ] as unknown as Feature[],
});
const made = (d: CadDocument) => d.features.find((f) => f.id === "f") as unknown as Record<string, any>;

describe("the features made from picked areas", () => {
  it("names the sketch each one takes its areas from", () => {
    expect(KINDS.map((k) => areaSketchOf(docWith(k).features[2]))).toEqual(["s1", "s1", "s1"]);
    expect(isAreaFeature({ id: "m", type: "mirror", plane: "XY" } as Feature)).toBe(false);
    expect(areaSketchOf({ id: "l", type: "loft", sketches: ["s1", "s2"] } as Feature)).toBeNull();
  });

  it("writes picked areas as one list projected three ways", () => {
    const got = profileAreas([
      { interior3D: { x: 1, y: 2, z: 3 }, region: { entityIds: ["a"], holeEntityIds: [["b"], ["c"]] } },
      { interior3D: { x: 4, y: 5, z: 6 }, region: { entityIds: ["d"] } }, // holes not recorded: []
    ]);
    expect(got).toEqual({ regions: [[1, 2, 3], [4, 5, 6]], regionEntities: [["a"], ["d"]], regionHoleEntities: [[["b"], ["c"]], []] });
  });

  it("counts the areas, and says when a feature takes its whole sketch", () => {
    expect(areaCount(docWith("revolve").features[2] as never)).toBe(2);
    expect(areaCount(docWith("sweep", {}).features[2] as never)).toBeNull();
    expect(areaCount(docWith("revolve", { regions: [] }).features[2] as never)).toBeNull();
    expect(areaCount(docWith("extrude", { region: [1, 1, 0] }).features[2] as never)).toBe(1);
  });
});

describe.each(KINDS)("a %s keeps its areas true while its sketch changes", (kind) => {
  it("an edit that renames the curves around an area re-points it", () => {
    const d = docWith(kind);
    applyRegionCarry(d, "s1", { f: { 1: { entityIds: ["o1", "o2"], holeEntityIds: [["i2"]], point: [31, 1, 0] } } });
    expect(made(d).regionEntities).toEqual([["a"], ["o1", "o2"]]);
    expect(made(d).regionHoleEntities).toEqual([[], [["i2"]]]);
    expect(made(d).regions).toEqual([[5, 5, 0], [31, 1, 0]]);
    // another sketch's carry is not this feature's
    const other = docWith(kind);
    applyRegionCarry(other, "s2", { f: { 1: { entityIds: ["x"], holeEntityIds: [], point: [0, 0, 0] } } });
    expect(made(other).regionEntities).toEqual(AREAS.regionEntities);
  });

  it("moving the sketch's plane moves its stored points with it", () => {
    const d = docWith(kind);
    moveSketchPlane(d, "s1", 7, { origin: [0, 0, 0], normal: [0, 0, 1], xdir: [1, 0, 0] }, "dp1");
    expect(made(d).regions).toEqual([[5, 5, 7], [30, 0, 7]]);
    expect(made(d).regionEntities).toEqual(AREAS.regionEntities);
  });

  it("a number typed in the Inspector leaves the areas alone", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    try {
      const be = {
        async rebuild(): Promise<RebuildReply> { return { ok: false, error: { message: "stub" } }; },
        async init() {}, onStatus() { return () => {}; }, connected: true,
      } as unknown as GeometryBackend;
      const store = new DocumentStore(be, docWith(kind));
      const [field, value] = kind === "extrude" ? ["distance", 25] as const : kind === "revolve" ? ["angle", 90] as const : ["pitch", 2] as const;
      store.setTargetValue({ kind: "feature", feature: "f", field }, value, kind === "revolve" ? "angle" : "length");
      await vi.runAllTimersAsync();
      const after = made(store.document);
      expect(after[field]).toBe(value);
      expect({ regions: after.regions, regionEntities: after.regionEntities, regionHoleEntities: after.regionHoleEntities }).toEqual(AREAS);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("the build's refreshed region point is written over the stale one", async () => {
    const OLD = AREAS.regions[1] as [number, number, number];
    const TO: [number, number, number] = [33.5, 2, 0];
    const refresh: RegionPointRefresh[] = [{ feature: "f", field: "regions", index: 1, kind: "region", refresh: true, old: OLD, to: TO }];
    const be = {
      async rebuild(doc: CadDocument): Promise<RebuildReply> {
        const stale = JSON.stringify(made(doc).regions[1]) === JSON.stringify(OLD);
        const r = {
          mesh: { positions: [0, 0, 0], indices: [0], faceIds: [0] }, edges: [],
          bbox: { min: [0, 0, 0], max: [1, 1, 1] }, bodies: [],
          ...(stale ? { selectorUpgrades: refresh } : {}),
        } as unknown as RebuildResult;
        return { ok: true, result: r };
      },
      async init() {}, onStatus() { return () => {}; }, connected: true,
    } as unknown as GeometryBackend;
    const store = new DocumentStore(be, docWith(kind));
    await store.rebuildNow();
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
    expect(made(store.document).regions).toEqual([[5, 5, 0], TO]);
    expect(made(store.document).regionEntities).toEqual(AREAS.regionEntities);
    expect(store.canUndo).toBe(false);
  });
});
