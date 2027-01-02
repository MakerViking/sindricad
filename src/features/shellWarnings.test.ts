// What a Shell says when the body is several separate pieces and only some of
// them own a picked face: the others are left as they were, said on the
// Shell's amber timeline chip. Before, every piece without a picked face came
// back shrunk by the wall on all sides (a 20x20x10 block as a solid 16x16x6
// one) and nothing was said.
import { describe, expect, it } from "vitest";
import { diagBodyName, diagnosticText, splitWarningsToShow, toastsWarnings } from "./splitWarnings";
import { featureErrorText } from "../geometry/featureErrorText";
import type { CadDocument, ResolveDiag, RebuildResult } from "../types";
import { FakeEl, installFakeDocument, byClass } from "../ui/fakeDom.testkit";
import { Timeline } from "../ui/timeline";
import type { DocumentStore } from "../document/store";

const bodies = [{ id: "body1", name: "Feet" }];
// The sidecar's English `reason` is a fallback only; the locale key wins.
const note = (count: number): ResolveDiag => ({
  feature_id: "f3", kind: "shellPiecesLeft", code: "shellPiecesLeft", resolved: 0, confidence: 0, lossy: false,
  reason: "sidecar fallback about {body}", body_id: "body1", subject: "Body1", count,
});

describe("a Shell that left pieces of the body as they were", () => {
  it("says how many, of which body, and what to do about it", () => {
    expect(diagnosticText(note(1), bodies)).toBe(
      "I left 1 piece of Feet as it was: it has no face picked to open, and Shell hollows only the pieces that " +
        "do. To hollow it too, edit this Shell and pick a face on it.",
    );
    expect(diagnosticText(note(3), bodies)).toBe(
      "I left 3 pieces of Feet as they were: they have no face picked to open, and Shell hollows only the pieces " +
        "that do. To hollow them too, edit this Shell and pick a face on each.",
    );
  });

  it("lights the Shell's chip amber, not red, and is not toasted: nothing was lost", () => {
    installFakeDocument();
    const features = [{ id: "f1", type: "box" }, { id: "f2", type: "pattern" }, { id: "f3", type: "shell" }];
    const root = new FakeEl("div");
    const store = {
      document: { features, parameters: {}, paramDefs: {} } as unknown as CadDocument,
      buildState: { building: false, result: { diagnostics: [note(1)], featureErrors: [] } as unknown as RebuildResult },
      busyState: { active: false, label: "", pct: null },
      rollbackIndex: features.length,
      isSuppressed: () => false,
      featureProvenance: () => undefined,
      onDocChange: () => () => {},
      onBuild: () => () => {},
      onBusy: () => () => {},
    } as unknown as DocumentStore;
    new Timeline(root as unknown as HTMLElement, store).select(null);
    const chip = byClass(root, "timeline-node")[2];
    expect(chip!.classList.contains("warn"), "the Shell's chip is not amber").toBe(true);
    expect(chip!.classList.contains("error"), "the Shell's chip is red").toBe(false);
    expect(chip!.title).toContain("I left 1 piece of");
    const toasted = splitWarningsToShow([note(1)], () => toastsWarnings("shell"), new Set(),
      (d) => diagnosticText(d, bodies), (d) => diagBodyName(d, bodies));
    expect(toasted).toEqual([]);
  });
});

describe("a Shell the kernel was stopped on, in the user's words", () => {
  const said = (code: string, count?: number) =>
    featureErrorText({ feature_id: "f3", message: "sidecar fallback", code, ...(count === undefined ? {} : { count }) }, bodies);

  it("names the seconds it was given", () => {
    expect(said("shellTimedOut", 21)).toBe(
      "Shell did not finish in 21 seconds, so I stopped it, left it out and built the rest. A thinner wall or " +
        "another face to open may work.",
    );
    expect(said("featureTimedOut", 1)).toBe(
      "This step did not finish in 1 second, so I stopped it, left it out and built the rest.",
    );
  });

  it("has a sentence for every way a result is refused", () => {
    for (const code of ["shellCrashed", "shellNotHollow", "shellNotOpened", "shellWallsMissing"]) {
      expect(said(code), code).not.toBe("sidecar fallback");
      expect(said(code), code).toMatch(/^Shell /);
    }
  });
});
