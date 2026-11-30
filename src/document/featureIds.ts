// Feature ids: f1, f2, ... One rule for the store and for an agent's draft.
import type { Feature } from "../types";

/** The highest n among the `fN` ids in `features` (0 when there are none). */
export function highestFeatureNumber(features: readonly Feature[]): number {
  let top = 0;
  for (const f of features) {
    const m = /^f(\d+)$/.exec(f.id);
    if (m) top = Math.max(top, Number(m[1]));
  }
  return top;
}

/** The next feature id for `features`, never at or below `floor`: the highest
 *  fN the document has held this session. Without the floor a deleted or
 *  undone feature's id went to the next new feature, so a redrawn sketch
 *  looked like the old one edited, and its diagnostics like the old one's. */
export function nextFeatureId(features: readonly Feature[], floor = 0): string {
  const ids = new Set(features.map((f) => f.id));
  let n = Math.max(ids.size, floor) + 1;
  while (ids.has(`f${n}`)) n++;
  return `f${n}`;
}
