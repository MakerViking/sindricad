// A face selection that spans two bodies, handed to a tool that works on one
// (round 0101). Press/Pull, Offset Face and Delete Face stamped the first
// face's body on every selected face: the feature was written, the build
// refused it as an ambiguous or moved face, and a red step stayed in the
// timeline. They now take the first body's faces, deselect the rest and say so.
//
// WHAT THIS OBSERVES: what the tool is handed, what stays selected, and the
// text of the toast, through the real takeOneBodyFaces and the real catalogue.
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";

const toasts: { message: string; kind?: string }[] = [];
vi.mock("../ui/toast", () => ({
  toast: (message: string, opts: { kind?: string } = {}) => { toasts.push({ message, ...opts }); },
}));

import { takeOneBodyFaces } from "./oneBodyFaces";
import pressPullSrc from "./pressPullTool.ts?raw";
import faceOffsetSrc from "./faceOffsetTool.ts?raw";
import mainSrc from "../main.ts?raw";

beforeEach(() => {
  toasts.length = 0;
});

/** A viewport with faces selected: `owner` maps face id to body id. */
function viewport(owner: Record<number, string>) {
  let selected = Object.keys(owner).map(Number);
  return {
    selected: () => selected,
    selectedFacesOnOneBody() {
      const first = selected[0];
      if (first === undefined) return null;
      const body = owner[first]!;
      const faceIds = selected.filter((f) => owner[f] === body);
      return {
        selectors: faceIds.map((f) => ({ kind: "face" as const, by: "nearest" as const, point: [f, 0, 0] as [number, number, number] })),
        faceIds,
        normal: new THREE.Vector3(0, 0, 1),
        anchor: new THREE.Vector3(),
        bodyId: body,
        leftOut: selected.filter((f) => owner[f] !== body),
      };
    },
    deselectFaces(ids: number[]) {
      selected = selected.filter((f) => !ids.includes(f));
    },
  };
}

describe("takeOneBodyFaces", () => {
  it("hands over the first body's faces, deselects the rest and says so", () => {
    const vp = viewport({ 4: "body1", 9: "body2" });
    const sel = takeOneBodyFaces(vp, "Press/Pull");
    expect(sel?.faceIds).toEqual([4]);
    expect(sel?.bodyId).toBe("body1");
    expect(vp.selected(), "the face the tool does not act on is still lit").toEqual([4]);
    expect(toasts).toEqual([
      { message: "Press/Pull works on one body at a time. I left out the face you selected on another body.", kind: "warning" },
    ]);
  });

  it("counts what it left out", () => {
    const vp = viewport({ 4: "body1", 9: "body2", 10: "body2", 20: "body3" });
    takeOneBodyFaces(vp, "Delete Face");
    expect(toasts[0]?.message).toBe("Delete Face works on one body at a time. I left out the 3 faces you selected on other bodies.");
  });

  it("says nothing about a selection on one body", () => {
    const vp = viewport({ 4: "body1", 5: "body1" });
    expect(takeOneBodyFaces(vp, "Offset Face")?.faceIds).toEqual([4, 5]);
    expect(vp.selected()).toEqual([4, 5]);
    expect(toasts).toEqual([]);
  });

  it("is null with nothing selected", () => {
    expect(takeOneBodyFaces(viewport({}), "Press/Pull")).toBeNull();
    expect(toasts).toEqual([]);
  });
});

describe("the tools that make one feature on one body", () => {
  // The three start from the face selection in three files; each has to read
  // it through takeOneBodyFaces, not through the whole-selection getter that
  // returns only the FIRST face's body.
  it.each([
    ["Press/Pull", pressPullSrc],
    ["Offset Face and Thicken", faceOffsetSrc],
  ])("%s starts from one body's faces", (_name, src) => {
    expect(src).toContain("takeOneBodyFaces(this.viewport");
    expect(src, "it reads the whole selection with one body's id").not.toContain("selectedFacesForPressPull()");
  });

  it("Delete Face removes one body's faces", () => {
    const fn = mainSrc.slice(mainSrc.indexOf("function deleteSelectedFace()"), mainSrc.indexOf("function startFaceOffset("));
    expect(fn).toContain("takeOneBodyFaces(viewport");
    expect(fn).not.toContain("selectedFacesForPressPull()");
  });
});
