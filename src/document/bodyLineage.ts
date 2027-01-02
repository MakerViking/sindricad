// The body a whole-body tool (Mirror, a body Pattern, Scale, Simplify Mesh) is
// made on, and the one way it is written and found again.
//
// A body id is a creation counter ("body2" is the second body the build made),
// so it names another body as soon as an earlier feature makes one more or one
// fewer: a Join boss added to the part gives the part a new id, deleting an
// earlier body moves every id after it one body along. These four tools took
// the newest body and so never met that. Once they could be made on a selected
// body, a stored id alone broke the ordinary case (a Mirror made with a face of
// the only body clicked failed after a boss was joined on) and, with several
// bodies, moved the tool to another body without a word.
//
// So the build says where each body comes from (`lineage`, lineage keys that
// stay with the body), the tool stores those beside the id (`BodyPick`), and
// the sidecar finds the body by them (`_body_by_lineage` in builder.py, which
// `bodyByLineage` here mirrors for the Inspector's label).

import type { BodyPick, RebuildResult } from "../types";

type BuiltBody = NonNullable<RebuildResult["bodies"]>[number];

/** The body these tools take when they name none: the newest one that is not
 *  an imported scan (the sidecar's `active()`). */
export function newestBody<B extends Pick<BuiltBody, "id" | "meshOnly">>(bodies: readonly B[]): B | undefined {
  for (let i = bodies.length - 1; i >= 0; i--) if (!bodies[i]!.meshOnly) return bodies[i];
  return undefined;
}

/** What a tool made on body `id` stores, as the fields to spread into it: the
 *  id and, when the build gave one, the body's lineage. */
export function bodyPick(bodies: readonly Pick<BuiltBody, "id" | "lineage">[], id: string): BodyPick {
  const lineage = bodies.find((b) => b.id === id)?.lineage;
  return { body: id, ...(lineage?.length ? { bodyLineage: [...lineage] } : {}) };
}

/** The same for a tool the user starts with body `id` selected: nothing at all
 *  when that body is the newest one. The tool takes it anyway, and a feature
 *  with no body keeps working through every later edit the way these tools
 *  always have (the body deleted and made again, say), where a stored
 *  reference would have to be refused. Only for a feature that lands where
 *  `bodies` was built; an agent batch may make a body ahead of it, so it
 *  stores what it names (`bodyPick`). */
export function selectedBodyPick(bodies: readonly Pick<BuiltBody, "id" | "lineage" | "meshOnly">[], id: string): BodyPick {
  return newestBody(bodies)?.id === id ? {} : bodyPick(bodies, id);
}

/** The body of `bodies` a stored pick names: by its lineage when it has one
 *  (the body holding more of the keys than any other; none when no body holds
 *  any, or several tie), else by its id. Undefined for no pick, or none found. */
export function bodyByLineage<B extends Pick<BuiltBody, "id" | "lineage">>(bodies: readonly B[], pick: BodyPick): B | undefined {
  const keys = pick.bodyLineage;
  if (!keys?.length) return pick.body ? bodies.find((b) => b.id === pick.body) : undefined;
  const want = new Set(keys);
  let best = 0;
  let tied: B[] = [];
  for (const b of bodies) {
    const n = (b.lineage ?? []).filter((k) => want.has(k)).length;
    if (n > best) { best = n; tied = [b]; }
    else if (n && n === best) tied.push(b);
  }
  return tied.length === 1 ? tied[0] : undefined;
}
