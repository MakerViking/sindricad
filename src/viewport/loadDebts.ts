// What a document that has just replaced the last one is still owed by the
// view: a Fit, a camera that forgets the user's moves over the document before
// it, and for one that was loaded, a word about bodies it opened hidden
// (hiddenBodiesCue). And, the part that keeps going wrong, WHICH build owes
// them.
//
// From ee204bc (2026-08-08) to 2026-09-26 the fit was armed once, at launch,
// and the blank startup document's empty reply spent it, so no document opened
// afterwards was ever framed. Two looser fixes were traced in review, each
// paying the debt to the wrong build:
//   - "the next build" can be the OLD document's. A replacement cancels the
//     rebuild in flight, but once the worker has returned, that reply still
//     completes and is published after the load. Armed at the replacement, it
//     spent the fit and the cue, and the opened document came up unframed.
//   - "the next build with triangles" can be any build at all. After a load
//     that built no solid (sketches only, or a failed rebuild) the fit waited,
//     and the first Extrude or Loft preview yanked the camera mid-tool.
// So the debts are armed when the owing build STARTS, and whatever it has not
// paid when it settles is forgiven. Every build state the store emits between
// a start and the next settle is that build's: the store serialises rebuilds,
// and `building` turns true only in emitBuildStarted.
//
// One exception to "forgiven": a build that settles with NOTHING built. A
// fatal first reply, a worker that died, a dropped connection or a Stop leaves
// the document with no model at all, so its Fit and cue have nothing to be
// paid on, and they are carried to the next build of the same document that
// is not a tool preview: a rollback, the fixed feature, the reconnect's
// rebuild. Forgiven there (until 2026-11-28 only a reconnect re-armed them),
// the document's bodies came up unframed whenever they finally built, the
// camera still on the empty origin view: Thomas, after a crashed load,
// "sketches on the wrong axis". A tool preview neither pays nor re-arms them
// ("the first Extrude preview yanked the camera mid-tool", above); one that
// draws forgives them, since the user is now working on something on screen.
//
// That settle is also the replacing document's first frame, and an empty one:
// `blank` tells main.ts to put the empty document on screen (buildDisplay.ts).
// Nothing else would. The replacement nulls the store's result but leaves the
// old model drawn, by design, until the new one draws, and main.ts renders
// only a result, so a fatal Open left the OLD document's model on screen over
// an empty Browser.
//
// The camera release is owed to the owing build's FIRST FRAME, not to the
// replacement. The replaced document stays on screen, and navigable, until the
// new one draws (its reply's stream begin, or its commit when it does not
// stream), and a cold 340-body open spends 60 to 150 s in OCCT before that.
// Released at the replacement, one wheel notch in that minute counted as the
// user steering the NEW document, and it came up unframed. Only moves made
// while the new document is on screen may cost it its fit.

export type Replacement = "new" | "load";

export interface Debts {
  fit: boolean;
  cue: boolean;
  /** Forget the user's camera moves (viewport.releaseCamera) before drawing. */
  release: boolean;
}

/** What one build state has to pay (LoadDebts.onBuild). */
export interface Due extends Debts {
  /** The owing build settled with nothing built: the viewport is to show the
   *  empty document, whatever the replaced one left drawn, and `fit` frames
   *  the origin view. The Fit and cue stay owed (see above). */
  blank: boolean;
}

const NONE: Readonly<Due> = { fit: false, cue: false, release: false, blank: false };

export class LoadDebts implements Debts {
  /** The running build owes the camera a Fit. Whoever frames the model early
   *  (a stream's first frame) clears it, so the commit does not fit again. */
  fit = false;
  /** The running build owes the user the hidden-bodies cue. */
  cue = false;
  /** The running build has not drawn yet, and its first frame is to release
   *  the camera. Paid by firstFrame() at a stream's begin, else at the settle. */
  release = false;
  /** What the next build to start will owe. Launch owes its first build a Fit:
   *  the blank startup document's, which frames a 50 mm view of the origin.
   *  No release: nothing came before it, and the camera flags start clear. */
  private next: Debts | null = { fit: true, cue: false, release: false };
  /** What the running build was armed with at its start, and whether it was
   *  a tool preview: the settle decides from it whether anything is carried. */
  private owing: (Debts & { preview: boolean; carried: boolean }) | null = null;
  /** What a build that settled with nothing built left owing, for the next
   *  build of this document to start. Dropped by a replacement. */
  private carried: Debts | null = null;

  /** The document was replaced (store.onReplace). Both kinds owe a Fit and a
   *  camera release at their first frame; only a document LOADED owes the cue.
   *  File > New does call resetView() itself, but at that moment the viewport
   *  still holds the OLD model (the replacement publishes no result, and
   *  main.ts renders only a result), so that Fit framed the document just
   *  closed: File > New after a 3 m box stayed 7.8 m out over an empty
   *  document. The blank build's own Fit frames the origin. Nothing is owed
   *  any more to a reply still in flight for the old one. */
  replaced(how: Replacement) {
    this.next = { fit: true, cue: how === "load", release: true };
    this.fit = false;
    this.cue = false;
    this.release = false;
    this.owing = null;
    this.carried = null;
  }

  /** Feed every build state, in order (store.onBuild), with whether a tool
   *  preview rides on it (store.hasPreview). Returns what THIS state has to
   *  pay: nothing while a build runs, and at its settle whatever it still
   *  owes, exactly once. */
  onBuild(
    s: { building: boolean; result?: unknown; errorMessage?: string | null; cancelled?: boolean },
    preview = false,
  ): Due {
    if (s.building) {
      if (this.next) {
        this.arm(this.next);
        this.owing = { ...this.next, preview: false, carried: false };
        this.next = null;
      } else if (this.carried) {
        // A preview starts nothing it could pay: see the header.
        if (!preview) this.arm({ ...this.carried, release: false });
        this.owing = { ...this.carried, preview, carried: true };
        this.carried = null;
      }
      return NONE;
    }
    const due: Due = { fit: this.fit, cue: this.cue, release: this.release, blank: false };
    this.fit = false;
    this.cue = false;
    this.release = false;
    const owing = this.owing;
    this.owing = null;
    // Nothing was built. `errorMessage` or `cancelled` tells a build that
    // failed or was stopped from the replacement's own publish of "no model"
    // (store.discardModelForReplacement), which comes just BEFORE replaced():
    // treated as blank, a document opened while another was still building
    // would wipe the one on screen before its own first frame.
    if (!s.result && owing && (s.errorMessage != null || s.cancelled)) {
      if (owing.fit || owing.cue) this.carried = { fit: owing.fit, cue: owing.cue, release: false };
      if (!owing.preview) {
        due.blank = true;
        // a stream's first frame may have paid it on the model that never came.
        // A CARRIED fit is not: the first empty settle already framed the
        // empty view, and paying it again on every failed retry (the engine
        // down after an Open retries every half second) snapped the camera
        // back to the origin view over and over. It waits for a model.
        due.fit = owing.fit && !owing.carried;
      }
    }
    return due;
  }

  private arm(d: Debts) {
    this.fit = d.fit;
    this.cue = d.cue;
    this.release = d.release;
  }

  /** The running build is drawing its first frame early: a stream's begin
   *  (store.onBuildChunk). Returns whether to release the camera before it,
   *  once; the settle then owes no release. */
  firstFrame(): boolean {
    const release = this.release;
    this.release = false;
    return release;
  }
}
