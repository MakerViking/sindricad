// The question before deleting a sketch that other features are made from.
//
// It went at once and without a word. The extrude made from it turned red and
// was told to fix a sketch that no longer existed.

import type { DocumentStore } from "../document/store";
import { sketchLabel } from "../document/sketchLabel";
import { sketchUsers } from "../document/sketchUsers";
import { featureListName } from "../geometry/featureErrorText";
import { localeTag, t } from "../i18n";
import { choose } from "./choice";

/** Users named one by one; past this the rest are counted. */
const NAMED = 6;

/** May feature `id` be deleted? Asks only about a sketch that other features use,
 *  and names them the way the timeline and the Browser do. */
export async function confirmDeleteFeature(store: Pick<DocumentStore, "document">, id: string): Promise<boolean> {
  const features = store.document.features;
  const users = sketchUsers(features, id);
  if (!users.length) return true;
  const sketches = features.filter((f) => f.type === "sketch");
  const at = sketches.findIndex((f) => f.id === id);
  const name = sketchLabel(sketches[at]!, at);
  const shown = users.slice(0, NAMED).map((f) => featureListName(features, f.id) ?? f.type);
  if (users.length > NAMED) shown.push(t("timeline.deleteSketch.more", { count: users.length - NAMED }));
  const pick = await choose<"keep" | "delete">(
    t("timeline.deleteSketch.question", { name, users: new Intl.ListFormat(localeTag()).format(shown), count: users.length }),
    [
      // first, so Enter and a second Delete press change nothing
      { value: "keep", label: t("common.cancel") },
      { value: "delete", label: t("timeline.deleteSketch.confirm"), hint: t("timeline.deleteSketch.hint") },
    ],
  );
  return pick === "delete";
}
