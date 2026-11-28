// Turn picked faces and edges into STORED by:"match" references, the way
// Extrude start/end (ExtrudeTool.authorRef) and Thread (authorFace) do: the
// sidecar fingerprints what the pick resolves to on the model as it is NOW
// (store.queryReferences). A bare point is what the click gives us, and a
// point re-binds to a different face or edge in silence once an upstream
// dimension moves; the fingerprint follows the geometry.
//
// Fail-open on purpose: a pick that cannot be authored (no backend, no body
// id, the sidecar refused or could not be reached) keeps its point selector,
// which is exactly what these tools stored before. The point stays the
// fallback, never the first choice.

import type { Selector } from "../types";
import type { DocumentStore } from "../document/store";

export interface AuthorItem {
  kind: "edge" | "face";
  /** the body the pick is on; without it nothing can be authored */
  body: string | null | undefined;
  sel: Selector;
}

/** A pick the sidecar can still improve: a point pick, which is what a click
 *  produces. Anything already structural (by:"match", tangentChain, ...) is
 *  kept as it is. */
export function needsAuthoring(item: AuthorItem): boolean {
  return !!item.body && item.sel.by === "nearest";
}

/** Resolves to one selector per item, in order: the authored by:"match" one
 *  (with its body) where the sidecar answered, else the original. Returns null
 *  when there is nothing to ask (no backend, or no item that needs it) so the
 *  caller can carry on synchronously. */
export function authorMatches(
  store: Pick<DocumentStore, "queryReferences">,
  items: AuthorItem[],
  editingId: string | null,
): Promise<Selector[]> | null {
  if (typeof store.queryReferences !== "function") return null;
  const idx: number[] = [];
  items.forEach((it, i) => {
    if (needsAuthoring(it)) idx.push(i);
  });
  if (!idx.length) return null;
  const ask = store.queryReferences(
    idx.map((i) => ({ kind: items[i]!.kind, body: items[i]!.body as string, sel: items[i]!.sel })),
    editingId,
  );
  if (!ask) return null;
  return ask.then(
    (res) => {
      const out = items.map((it) => it.sel);
      idx.forEach((itemIndex, k) => {
        const r = res[k];
        const ent = r?.ok ? r.entities[0] : undefined;
        if (ent) out[itemIndex] = { ...ent.sel, body: ent.body } as Selector;
      });
      return out;
    },
    () => items.map((it) => it.sel),
  );
}
