// Which features are made from, or placed by, a sketch: what deleting it breaks.
import type { Feature } from "../types";

/** Does anything inside `v` name sketch `id`? Every reference to a sketch sits
 *  under a `sketch` key (an extrude's profile, a loft's areas, an extrude's start
 *  or end, a plane's line or point, a projection's source) or in a `sketches`
 *  list (an old loft), at any depth, so a field added later is found as well. */
function names(v: unknown, id: string): boolean {
  if (Array.isArray(v)) return v.some((x) => names(x, id));
  if (!v || typeof v !== "object") return false;
  return Object.entries(v).some(([key, x]) =>
    (key === "sketch" && x === id) || (key === "sketches" && Array.isArray(x) && x.includes(id)) || names(x, id));
}

/** The features that use sketch `id`, in timeline order, suppressed ones too.
 *  Empty when `id` is not a sketch. */
export function sketchUsers(features: readonly Feature[], id: string): Feature[] {
  if (!features.some((f) => f.id === id && f.type === "sketch")) return [];
  return features.filter((f) => f.id !== id
    && ((f.type === "sweep" && (f.profile === id || f.path === id)) || names(f, id)));
}
