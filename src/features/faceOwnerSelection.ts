// The timeline selection a FACE click makes.
//
// Clicking a face selects the feature that made it (main.ts, viewport.onHit),
// so the timeline and the inspector show where the face came from. Nobody
// chose that step: it is selected because the face is, and Delete takes "the
// selected feature" when no face is selected. So when the face goes out of
// the selection without the user picking anything else, the step it selected
// was left behind as the next thing Delete would remove:
//
//  - Delete on a face removed the face, and a second Delete (or the key
//    repeating) then removed the whole feature the face had belonged to. With
//    faces selected on two bodies, where Delete Face takes one body's, that
//    was a feature of the body whose face had just been left out.
//  - Hiding the face's body with the eye dropped the face from the selection,
//    and Delete then removed that feature on a body nobody could see.
//
// A step the user selected any other way (its chip, the Browser row, a
// commit) is theirs, and stays selected through both.

export class FaceOwnerSelection {
  /** the feature the last face click selected, while it is still what that
   *  click left selected */
  private feature: string | null = null;

  /** A face click selected `feature`. Call AFTER selecting it. */
  note(feature: string) {
    this.feature = feature;
  }

  /** The feature selection was set by any road: it is not a face's any more.
   *  (A face click calls note() right after.) */
  forget() {
    this.feature = null;
  }

  /** Delete Face has used the face selection up. True when `selected`, the
   *  feature selected now, was only selected by a face click and has to be
   *  deselected with it. */
  afterDeleteFace(selected: string | null): boolean {
    return selected !== null && selected === this.feature;
  }

  /** Hiding a body took faces out of the selection; `owners` are the
   *  features that made them. True when `selected` was only selected by a
   *  click on a face of one of those features. */
  afterHide(selected: string | null, owners: readonly (string | null)[]): boolean {
    return selected !== null && selected === this.feature && owners.includes(selected);
  }
}
