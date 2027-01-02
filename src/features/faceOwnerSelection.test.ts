// The feature a face click selects goes when the face does (round 0101).
//
// Delete on a face, then Delete again, removed the whole feature the face had
// belonged to; with faces selected on two bodies that was a feature of the
// body Delete Face had just left out. A face selected and its body then
// hidden with the eye left that feature selected, and Delete removed it on
// the hidden body.
//
// WHAT THIS OBSERVES: the rule (which selection is the face's and which is
// the user's own). That main.ts applies it to the real selection, on a real
// Delete and a real eye click, is e2e/face_owner_selection_e2e.cjs.
import { describe, expect, it } from "vitest";
import { FaceOwnerSelection } from "./faceOwnerSelection";

/** The selection as main.ts keeps it: selectFeature forgets, a face click notes. */
function selection() {
  const owner = new FaceOwnerSelection();
  let selected: string | null = null;
  const select = (id: string | null) => { owner.forget(); selected = id; };
  return {
    owner,
    selected: () => selected,
    select,
    clickFaceOf: (feature: string) => { select(feature); owner.note(feature); },
  };
}

describe("after Delete Face", () => {
  it("deselects the feature the face click selected", () => {
    const s = selection();
    s.clickFaceOf("fillet1");
    expect(s.owner.afterDeleteFace(s.selected())).toBe(true);
  });

  it("keeps a feature the user selected by its chip after clicking the face", () => {
    const s = selection();
    s.clickFaceOf("fillet1");
    s.select("box1"); // the timeline chip
    expect(s.owner.afterDeleteFace(s.selected())).toBe(false);
  });

  it("keeps the same feature too, once the user has selected it themselves", () => {
    const s = selection();
    s.clickFaceOf("fillet1");
    s.select("fillet1"); // its own chip: now it is their pick
    expect(s.owner.afterDeleteFace(s.selected())).toBe(false);
  });

  it("has nothing to deselect when the face had no feature behind it", () => {
    const s = selection();
    expect(s.owner.afterDeleteFace(s.selected())).toBe(false);
  });

  it("goes by the LAST face clicked, which is what is selected", () => {
    const s = selection();
    s.clickFaceOf("fillet1");
    s.clickFaceOf("fillet2"); // Ctrl-click on the other body
    expect(s.selected()).toBe("fillet2");
    expect(s.owner.afterDeleteFace(s.selected())).toBe(true);
  });
});

describe("after the eye hid a body with selected faces", () => {
  it("deselects the feature a click on one of those faces selected", () => {
    const s = selection();
    s.clickFaceOf("fillet2");
    expect(s.owner.afterHide(s.selected(), ["fillet2"])).toBe(true);
  });

  it("keeps it when the faces that went were another feature's", () => {
    const s = selection();
    s.clickFaceOf("fillet2"); // on the body still shown
    expect(s.owner.afterHide(s.selected(), ["box1", null])).toBe(false);
  });

  it("keeps a feature the user selected by its chip, hidden body or not", () => {
    const s = selection();
    s.clickFaceOf("fillet2");
    s.select("fillet2");
    expect(s.owner.afterHide(s.selected(), ["fillet2"])).toBe(false);
  });

  it("keeps nothing selected as nothing", () => {
    const s = selection();
    s.clickFaceOf("fillet2");
    s.select(null);
    expect(s.owner.afterHide(s.selected(), [null])).toBe(false);
  });
});
