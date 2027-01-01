import type { DocumentStore } from "../document/store";

/** Which feature the user JUST committed, until its own build has had its say.
 *  A failure of that one is selected and its message stays up; a failure of any
 *  other feature is not and does not. */
export class OwnCommit {
  private id: string | null = null;

  constructor(private store: Pick<DocumentStore, "document" | "awaitsBuild" | "onReplace">) {
    // Ids restart with each document: an unbuilt commit's id would otherwise
    // pass for a feature of the next one that was already broken when saved.
    store.onReplace(() => { this.id = null; });
  }

  note(id: string | null) {
    if (id) this.id = id;
  }

  is(id: string): boolean {
    return id === this.id;
  }

  /** A build settled and its failures have been reported. Kept until one that
   *  HAS the new feature lands: a build already running when the user committed
   *  settles first, and letting go on that one let the commit's own failure time
   *  out after all. Dropped too once the feature is gone (undone, deleted). */
  settled() {
    const id = this.id;
    if (id && (!this.store.awaitsBuild(id) || !this.store.document.features.some((f) => f.id === id))) this.id = null;
  }
}
