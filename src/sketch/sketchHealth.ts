// Is a sketch's stored geometry consistent with its own constraints?
//
// Reported 2026-11-26 (leatherman-belteholder): sketch f1 carried three
// constraints that cannot all hold, the timeline showed it green, and every
// dimension edit in it was a raw coordinate write. The chip is amber (the
// feature BUILDS), keyed on the headless solve that already exists
// (solveSketchFeature): a conflict names the blamed constraints; a clean solve
// that would still MOVE the stored geometry says the drawing and its
// constraints disagree.
//
// Cheap by construction: one solve per distinct sketch content (entities,
// constraints, the parameters they read), remembered by that content.

import type { Feature, Params } from "../types";
import { conflictMembers } from "./dimConflict";
import { resolveRealEntities, toSketchEntity } from "./resolve";
import { fmtLength } from "../ui/units";
import { localeTag, t } from "../i18n";

type Sketch = Extract<Feature, { type: "sketch" }>;
export type HealthSolve = (
  sketch: Sketch,
  params: Params,
  bound?: ReadonlySet<string>,
  onConflict?: (blamed: Set<number>) => void,
) => Promise<{ entities: unknown[] } | null>;

/** A solve that would move stored geometry by less than this (mm) is rounding
 *  in the file, not a disagreement a user could see. */
export const HEALTH_DRIFT_MM = 0.01;

function maxGap(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b);
  if (Array.isArray(a) && Array.isArray(b)) {
    let m = a.length === b.length ? 0 : Infinity;
    for (let i = 0; i < Math.min(a.length, b.length); i++) m = Math.max(m, maxGap(a[i], b[i]));
    return m;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    let m = 0;
    for (const k of Object.keys(a as object)) {
      const x = (a as Record<string, unknown>)[k];
      const y = (b as Record<string, unknown>)[k];
      // angles are degrees, everything else mm: only mm-scale keys are compared
      if (k === "angle" || typeof x === "boolean") continue;
      if (typeof x === "number" && typeof y === "number") m = Math.max(m, Math.abs(x - y));
      else if (x && y && typeof x === "object") m = Math.max(m, maxGap(x, y));
    }
    return m;
  }
  return 0;
}

/** Only the parameters this sketch actually names (a Num field holding a
 *  parameter name, anywhere in its entities or constraints): a drag of any other
 *  parameter must not re-solve it. */
function readParams(s: Sketch, params: Params): Record<string, number> {
  const body = JSON.stringify([s.entities, s.constraints]);
  const out: Record<string, number> = {};
  for (const name of Object.keys(params)) if (body.includes(`"${name}"`)) out[name] = params[name]!;
  return out;
}
const key = (s: Sketch, params: Params): string => JSON.stringify([s.entities, s.constraints, readParams(s, params)]);
const cache = new Map<string, string | null>();
const CACHE_MAX = 200;

/** The amber message for a sketch whose constraints and geometry disagree, or
 *  null when it is consistent (or has nothing to solve). Never throws: a solver
 *  that is not there says nothing rather than painting a sketch amber. */
export async function sketchHealthMessage(
  sketch: Sketch,
  params: Params,
  solve: HealthSolve,
  bound?: ReadonlySet<string>,
): Promise<string | null> {
  const constraints = sketch.constraints ?? [];
  if (!constraints.length) return null;
  const k = key(sketch, params);
  if (cache.has(k)) return cache.get(k)!;
  let blamed = new Set<number>();
  let msg: string | null;
  try {
    const solved = await solve(sketch, params, bound, (b) => (blamed = b));
    if (!solved) {
      // named the way the sketch shows them ("Rectangle 4 held at the middle
      // of Rectangle 2"), the same phrases a refused dimension edit uses: a
      // constraint kind is not something the user can find on the canvas
      const members = conflictMembers(
        [...blamed].sort((a, b) => a - b).map((i) => constraints[i]).filter((c): c is NonNullable<typeof c> => !!c),
        resolveRealEntities(sketch, params),
      );
      const list = new Intl.ListFormat(localeTag()).format(members);
      msg = members.length ? t("sketch.health.conflict", { list }) : t("sketch.health.conflictBare");
    } else {
      const stored = resolveRealEntities(sketch, params).map(toSketchEntity);
      const gap = maxGap(stored, solved.entities);
      msg = gap > HEALTH_DRIFT_MM ? t("sketch.health.drift", { gap: fmtLength(gap) }) : null;
    }
  } catch {
    return null; // no solver here: unknown, not amber (and not cached)
  }
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(k, msg);
  return msg;
}

/** test seam */
export const clearSketchHealthCache = (): void => cache.clear();
