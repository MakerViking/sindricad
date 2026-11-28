// What each build puts on the viewport: a chunked reply's frames, a stream that
// cannot finish, and the settled build. main.ts wires these to the store and
// feeds them what LoadDebts says each state owes; the tests drive the same
// functions against the real DocumentStore, so the wiring under test is the
// wiring that ships.
import type { BuildChunk, RebuildState } from "../document/store";
import type { RebuildResult } from "../types";
import type { Due, LoadDebts } from "./loadDebts";

/** The part of the Viewport a build reaches. */
export interface BuildView {
  releaseCamera(): void;
  setModel(result: RebuildResult, fit: boolean, hiddenBodies: string[]): void;
  clearModel(fit: boolean): void;
  beginProgressiveModel(
    epoch: number,
    manifest: NonNullable<RebuildResult["bodies"]>,
    result: RebuildResult,
    bbox: RebuildResult["bbox"] | null,
    hiddenBodies: string[],
    fit: boolean,
  ): boolean;
  appendProgressiveBodies(
    epoch: number,
    result: RebuildResult,
    metas: NonNullable<RebuildResult["bodies"]>,
    edgesByBody: Map<string, RebuildResult["edges"]>,
    triRange: { triStart: number; triEnd: number },
    hiddenBodies: string[],
  ): void;
  abortProgressiveModel(): void;
}

const hiddenOf = (bodies: { id: string }[] | undefined, isVisible: (id: string) => boolean) =>
  (bodies ?? []).filter((b) => !isVisible(b.id)).map((b) => b.id);

/** One installment of a chunked reply (store.onBuildChunk). `paintFor` pushes
 *  the palette from the manifest BEFORE the first body lands, so streamed
 *  bodies arrive already wearing their assigned colour. */
export function showChunk(
  vp: BuildView,
  owed: LoadDebts,
  c: BuildChunk,
  isVisible: (id: string) => boolean,
  paintFor: (manifest: NonNullable<RebuildResult["bodies"]>) => void = () => {},
) {
  if (c.phase === "begin") {
    const hidden = hiddenOf(c.manifest, isVisible);
    paintFor(c.manifest);
    // A replacing document's first frame. The one it replaces stayed on screen
    // and navigable until now, for a minute or more on a cold open, and the
    // user's moves over it must not cost this one its fit.
    if (owed.firstFrame()) vp.releaseCamera();
    // It declines to fit on a box it cannot trust, and with bodies hidden
    // it frames the whole model for now; either way the fit stays owed to the
    // commit. Neither fits once the user has moved the camera over this
    // document.
    if (vp.beginProgressiveModel(c.epoch, c.manifest, c.result, c.bbox, hidden, owed.fit)) {
      owed.fit = false;
    }
    return;
  }
  vp.appendProgressiveBodies(c.epoch, c.result, c.bodies, c.edgesByBody, c.triRange, hiddenOf(c.bodies, isVisible));
}

/** A settled build state (store.onBuild, `building` false), with what
 *  LoadDebts says it owes. Returns whether it set a model with triangles, which
 *  main.ts then paints with the body and texture colours. */
export function showSettledBuild(
  vp: BuildView,
  s: Pick<RebuildState, "building" | "result">,
  due: Due,
  isVisible: (id: string) => boolean,
): boolean {
  if (s.building) return false;
  if (!s.result) {
    // The owing build settled with nothing built (a fatal reply, a dead
    // worker, a Stop): the empty document is its first frame. Whatever is
    // still drawn is the document it replaced, or nothing (an aborted stream
    // has torn its own frames down), and neither is this document.
    if (due.blank) {
      if (due.release) vp.releaseCamera();
      vp.clearModel(due.fit);
    }
    return false;
  }
  // A reply that did not stream: this commit is the replacing document's
  // first frame (see showChunk).
  if (due.release) vp.releaseCamera();
  if (s.result.mesh.positions.length > 0) {
    // hide the faces AND wireframe of any body the user toggled off (filtered
    // in the render, no sidecar rebuild: setBodyVisibility re-emits the build)
    vp.setModel(s.result, due.fit, hiddenOf(s.result.bodies, isVisible));
    return true;
  }
  // no solid yet (sketches only): an owed fit frames the origin view
  vp.clearModel(due.fit);
  return false;
}
