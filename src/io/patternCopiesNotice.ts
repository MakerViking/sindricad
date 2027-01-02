// Once per document: say that a sketch's pattern copies of polygons, slots and
// text now build.
//
// Until 2026-12 the sidecar copied only lines, rectangles, circles, arcs,
// splines and points (builder.py _translate_entity / _rotate_entity). A Rect
// Pattern of a polygon or of text drew its copies in the sketch and left them
// out of the model; a Rect Pattern of a slot, and a Circular Pattern of any of
// the three, failed the sketch. Fixed for every document, which changes what
// an older document builds, so the first time one with such a pattern opens,
// one notice names its sketches. Seen is remembered per file (and per set of
// patterns, so a pattern added later is told about too), in localStorage:
// display state, never written into the document, so opening one does not
// mark it changed. SAVING counts as seen: what is in the document then was
// drawn or opened here, by a build that makes the copies, so nothing has
// changed when it opens again.

import type { CadDocument, Feature } from "../types";
import { t } from "../i18n";
import { featureLabel } from "./importUpdate";

const SEEN_KEY = "sindricad.patternCopiesNoticeSeen";
const SEEN_MAX = 200;
const NEWLY_BUILT = new Set(["polygon", "slot", "text"]);

type Sketch = Extract<Feature, { type: "sketch" }>;

/** The sketches with a Rect or Circular Pattern that copies a polygon, a slot
 *  or text, and those patterns' ids. */
export function patternCopiesAffected(doc: CadDocument): { sketch: Sketch; patterns: string[] }[] {
  const out: { sketch: Sketch; patterns: string[] }[] = [];
  for (const f of doc.features ?? []) {
    if (f.type !== "sketch" || !f.patterns?.length) continue;
    const kinds = new Map(f.entities.map((e) => [e.id, e.type]));
    const hit = f.patterns
      .filter((p) => (p.type === "patternRect" || p.type === "patternCircular") &&
        p.sources.some((id) => NEWLY_BUILT.has(kinds.get(id) ?? "")))
      .map((p) => p.id);
    if (hit.length) out.push({ sketch: f, patterns: hit });
  }
  return out;
}

// `localStorage` is only touched inside the two try blocks: where storage is
// blocked or missing, naming it is what throws.
function readSeen(storage?: Storage): string[] {
  try {
    const v = JSON.parse((storage ?? localStorage).getItem(SEEN_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** The file and the affected patterns in it (a storage key, not UI text). */
function seenKey(hit: ReturnType<typeof patternCopiesAffected>, path: string): string {
  const ids = hit.flatMap((h) => h.patterns.map((p) => [h.sketch.id, p].join("/"))).sort();
  return [path, ids.join(",")].join("\n");
}

function addSeen(storage: Storage | undefined, seen: string[], key: string): void {
  try {
    (storage ?? localStorage).setItem(SEEN_KEY, JSON.stringify([...seen, key].slice(-SEEN_MAX)));
  } catch {
    // storage full or blocked: the notice may be said again next open
  }
}

/** After a document is saved to `path`: its patterns need no notice there. */
export function patternCopiesSaved(doc: CadDocument, path: string, storage?: Storage): void {
  const hit = patternCopiesAffected(doc);
  if (!hit.length) return;
  const key = seenKey(hit, path);
  const seen = readSeen(storage);
  if (!seen.includes(key)) addSeen(storage, seen, key);
}

/** After a document opens from `path`: the notice, the first time this file
 *  is opened with these patterns in it; nothing otherwise. True when shown. */
export function notePatternCopies(
  doc: CadDocument,
  path: string,
  show: (message: string) => void,
  storage?: Storage,
): boolean {
  const hit = patternCopiesAffected(doc);
  if (!hit.length) return false;
  const key = seenKey(hit, path);
  const seen = readSeen(storage);
  if (seen.includes(key)) return false;
  addSeen(storage, seen, key);
  const names = hit.map((h) => featureLabel(doc.features, h.sketch.id)).join(", ");
  show(t("file.patternCopies.notice", { count: hit.length, names }));
  return true;
}
