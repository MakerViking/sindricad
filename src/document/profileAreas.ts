// The features that are made from picked sketch AREAS, and the one way their
// areas are written and read.
//
// An Extrude stores the areas it was made from as `regions` (a point inside
// each), `regionEntities` and `regionHoleEntities` (the sketch entities around
// each, and around each of its holes). Revolve and Sweep read the selected area
// only for its sketch id, so every profile of that sketch was revolved or swept
// and the hole of the one clicked was filled, without a word. They now store
// the same three fields, and everything that keeps an extrude's areas true
// while its sketch is edited (SketchMode.carryRegionRefs, the store's region
// point refresh, Move sketch plane) reaches all three through here, so a
// fourth such feature is added in one place.

import { REGION_MODEL } from "../sketch/region";
import type { Feature, ProfileAreas } from "../types";

export type AreaFeature = Extract<Feature, { type: "extrude" | "revolve" | "sweep" }>;

export const isAreaFeature = (f: Feature | undefined): f is AreaFeature =>
  f?.type === "extrude" || f?.type === "revolve" || f?.type === "sweep";

/** The sketch whose areas `f` is made from: an extrude's or a revolve's
 *  `sketch`, a sweep's `profile`. Null for any other feature. */
export function areaSketchOf(f: Feature | undefined): string | null {
  if (!isAreaFeature(f)) return null;
  return f.type === "sweep" ? f.profile : f.sketch;
}

/** One picked area, as the overlay hands it over (a WorldRegion is one). */
export interface PickedArea {
  interior3D: { x: number; y: number; z: number };
  region: { entityIds: string[]; holeEntityIds?: string[][] | undefined; selfCut?: boolean | undefined };
}

/** `picked` as a feature stores it. ONE list of areas, then projected, so the
 *  three lists stay in step by construction (ExtrudeTool.buildFeature and the
 *  agent's resolveProfiles build theirs the same way). */
export function profileAreas(picked: readonly PickedArea[]): ProfileAreas {
  const areas = picked.map((a) => ({
    point: [a.interior3D.x, a.interior3D.y, a.interior3D.z] as [number, number, number],
    entityIds: a.region.entityIds,
    holeEntityIds: a.region.holeEntityIds ?? [],
  }));
  return {
    regions: areas.map((a) => a.point),
    regionEntities: areas.map((a) => a.entityIds),
    regionHoleEntities: areas.map((a) => a.holeEntityIds),
    // only when one is bounded by a curve that crosses itself (types.ts)
    ...(picked.some((a) => a.region.selfCut) ? { regionModel: REGION_MODEL } : {}),
  };
}

/** How many areas `f` names, or null when it takes its whole sketch (an
 *  extrude's legacy single `region` counts as one). */
export function areaCount(f: AreaFeature): number | null {
  if (f.regions?.length) return f.regions.length;
  return f.type === "extrude" && f.region ? 1 : null;
}
