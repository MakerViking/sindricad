// Which features use a sketch up, and whether that hides it.
//
// A sketch a feature consumes hides by default (MCAD style), so the solid's
// edges stay clear. But it may only hide once the solid is there to take its
// place. Field report 7e758483 (Windows, 0.1.277): the first Extrude after
// launch was committed while the geometry engine was still starting, its
// sketch hid at once, and the body came minutes later. Nothing was on screen
// in between, and the user reported that "everything disappears".
import type { Feature } from "../types";

/** Ids of the features that consume sketch `id`: extrude, revolve, sweep
 *  (profile or path) and loft. */
export function sketchConsumers(features: readonly Feature[], id: string): string[] {
  return features
    .filter(
      (f) =>
        (f.type === "extrude" && f.sketch === id) ||
        (f.type === "revolve" && f.sketch === id) ||
        (f.type === "sweep" && (f.profile === id || f.path === id)) ||
        (f.type === "loft" &&
          (!!f.sketches?.includes(id) || !!f.profiles?.some((p) => p.sketch === id))),
    )
    .map((f) => f.id);
}

/** Sketch `id` is hidden by default: a feature consumes it AND that feature
 *  is drawn, i.e. it is not still waiting for its first build
 *  (DocumentStore.awaitsBuild). */
export function hiddenAsConsumed(
  features: readonly Feature[],
  id: string,
  awaitsBuild: (featureId: string) => boolean,
): boolean {
  return sketchConsumers(features, id).some((c) => !awaitsBuild(c));
}
