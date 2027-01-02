// i18n-ignore-file the refusal messages here are read by an agent over MCP; what the user reads goes through t()
/**
 * Which closed areas of a sketch an extrude takes (plan 2.8), named the way
 * an agent can name them: by the entities that bound an area, by a point in
 * it, or all of them.
 *
 * The answer is written exactly as ExtrudeTool writes a pick: ONE list of
 * areas, projected into `regions` (a world point inside each),
 * `regionEntities` (the ids bounding its outer loop) and `regionHoleEntities`
 * (the ids bounding each of its holes), so the index correspondence between
 * the three arrays holds by construction. The ids are what survive the
 * geometry moving (field reports a20cca53, 19314fdc); the point only breaks a
 * tie between areas the ids cannot tell apart.
 */

import * as THREE from "three";
import type { CadDocument, Feature, PlaneDef } from "../types";
import { planeOf } from "../document/planeOf";
import { pointInRegion, regionsByEntities, REGION_MODEL, type Region } from "../sketch/region";
import { SketchPlane } from "../sketch/plane";
import { regionsOf, regionSummary } from "./sketch";
import type { OpContext } from "./context";
import { refuse } from "./result";

type SketchFeature = Extract<Feature, { type: "sketch" }>;
export type AgentProfile = { bounded: string[] } | { at: [number, number] };

export interface Areas {
  regions: [number, number, number][];
  regionEntities: string[][];
  regionHoleEntities: string[][][];
  /** REGION_MODEL, present only when one of the areas is bounded by a curve
   *  that crosses itself (see Region.selfCut) */
  regionModel?: number;
}

const listed = (rs: readonly Region[]) => rs.slice(0, 50).map(regionSummary);

/** The areas `profiles` names in sketch `sk` (already solved in the draft). */
export function resolveProfiles(draft: CadDocument, sk: SketchFeature, profiles: "all" | AgentProfile[], ctx: OpContext, op: number, path: string): Areas {
  // the parameters as this batch leaves them (an older sketch may hold a
  // parameter name in a coordinate)
  const probe: CadDocument = { parameters: { ...draft.parameters }, paramDefs: structuredClone(draft.paramDefs ?? {}), features: [] };
  const regions = regionsOf(sk, paramsNow(probe));
  if (!regions.length) {
    refuse("profileNotFound", `${path}: sketch ${sk.id} has no closed area to extrude (its curves do not close a loop)`, { at: { op, path }, fix: "call sketch_read: its `regions` lists the closed areas" });
  }
  const chosen: Region[] = [];
  if (profiles === "all") chosen.push(...regions);
  else {
    const aliases = ctx.entityAliases.get(sk.id);
    profiles.forEach((p, k) => {
      const at = `${path}[${k}]`;
      let hits: Region[];
      if ("bounded" in p) {
        const ids = p.bounded.map((n) => aliases?.get(n) ?? n);
        const unknown = ids.filter((id) => !sk.entities.some((e) => e.id === id));
        if (unknown.length) {
          refuse("unknownEntity", `${at}.bounded: sketch ${sk.id} has no entity ${unknown.map((u) => JSON.stringify(u)).join(", ")}`, { at: { op, path: `${at}.bounded` }, fix: "call sketch_read for the entity ids" });
        }
        hits = regionsByEntities(regions, ids);
      } else {
        const q = new THREE.Vector2(p.at[0], p.at[1]);
        hits = regions.filter((r) => pointInRegion(q, r));
      }
      if (!hits.length) {
        refuse("profileNotFound", `${at}: no closed area of sketch ${sk.id} is ${"bounded" in p ? `bounded by ${p.bounded.join(", ")}` : `at [${p.at.join(", ")}]`}`, {
          at: { op, path: at }, details: { regions: listed(regions) }, fix: "pick one of the areas in details.regions (its `entities`, or its `at` point)",
        });
      }
      if (hits.length > 1) {
        refuse("profileAmbiguous", `${at}: ${hits.length} closed areas of sketch ${sk.id} are bounded by ${"bounded" in p ? p.bounded.join(", ") : "that"}; name one by a point inside it ({"at": [x, y]}) or by more of its entities`, {
          at: { op, path: at }, details: { candidates: listed(hits) },
        });
      }
      const r = hits[0]!;
      if (chosen.includes(r)) refuse("badRequest", `${at} names the same area as an earlier entry`, { at: { op, path: at } });
      chosen.push(r);
    });
  }
  const plane = new SketchPlane(planeOf(sk, ctx.planes as Record<string, PlaneDef> | undefined, draft.features));
  // ONE list of areas, then projected (ExtrudeTool.buildFeature)
  const areas = chosen.map((r) => {
    const w = plane.to3D(r.interior.x, r.interior.y);
    return { point: [w.x, w.y, w.z] as [number, number, number], entityIds: r.entityIds, holeEntityIds: r.holeEntityIds ?? [] };
  });
  return {
    regions: areas.map((a) => a.point),
    regionEntities: areas.map((a) => a.entityIds),
    regionHoleEntities: areas.map((a) => a.holeEntityIds),
    ...(chosen.some((r) => r.selfCut) ? { regionModel: REGION_MODEL } : {}),
  };
}

function paramsNow(probe: CadDocument): CadDocument["parameters"] {
  const defs = probe.paramDefs ?? {};
  return { ...probe.parameters, ...Object.fromEntries(Object.entries(defs).map(([n, d]) => [n, d.value])) };
}
