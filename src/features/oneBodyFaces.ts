// A face selection handed to a tool that works on ONE body.
//
// Faces can be selected across bodies (Ctrl-click), and Press/Pull, Offset
// Face, Thicken and Delete Face each make one feature on one body. They used
// to take the whole selection and stamp the first face's body on it: both
// faces stayed lit, the feature was written, and the build refused it with a
// message about an ambiguous or moved face (see
// Viewport.selectedFacesOnOneBody). The tool's own Ctrl-click add has always
// taken faces of its one body only; this is the same rule for the faces that
// were selected before it started, said out loud.

import type { Viewport } from "../viewport/viewport";
import { toast } from "../ui/toast";
import { t } from "../i18n";

/** The selected faces `tool` (its name, as shown) will work on: those on the
 *  body of the first selected face. Faces on other bodies are taken out of
 *  the selection, so what stays lit is what the tool acts on, and a toast
 *  says so. Null with no face selected. */
export function takeOneBodyFaces(
  viewport: Pick<Viewport, "selectedFacesOnOneBody" | "deselectFaces">,
  tool: string,
): ReturnType<Viewport["selectedFacesOnOneBody"]> {
  const sel = viewport.selectedFacesOnOneBody();
  if (sel && sel.leftOut.length) {
    viewport.deselectFaces(sel.leftOut);
    toast(t("feature.oneBodyFaces", { tool, count: sel.leftOut.length }), { kind: "warning" });
  }
  return sel;
}
