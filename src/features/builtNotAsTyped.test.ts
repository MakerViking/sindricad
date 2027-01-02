// A step that built something other than what was typed (a Press/Pull cut short
// by the 90% cap, a revolve past a full turn, pattern copies on each other) says
// so in the user's words and unit, in a toast and on its amber chip.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ResolveDiag } from "../types";
import { setUnit } from "../ui/units";
import { diagBodyName, diagnosticText, splitWarningsToShow, WarningToasts } from "./splitWarnings";

// `reason` is deliberately not the locale's words: a missing key shows up as this.
const note = (code: ResolveDiag["kind"], over: Partial<ResolveDiag>): ResolveDiag => ({
  feature_id: "f3", kind: code, code, resolved: 0, confidence: 0, lossy: false, reason: "sidecar fallback", ...over,
});
const limited = (over: Partial<ResolveDiag> = {}) => note("distanceLimited", { count: 1, distance: -1.8, asked: -3, ...over });
const show = (d: ResolveDiag) =>
  splitWarningsToShow([d], () => false, new Set(), (x) => diagnosticText(x, []), (x) => diagBodyName(x, []));

describe("a step that did not build what was typed", () => {
  afterEach(() => setUnit("mm"));

  it("names the distance moved and the distance asked for", () => {
    expect(diagnosticText(limited(), [])).toMatch(/^I moved the face by -1\.8 mm instead of -3 mm\. /);
    expect(diagnosticText(limited({ count: 2 }), [])).toMatch(
      /^I moved 2 of the faces by less than the -3 mm you asked for; the one that moved least went -1\.8 mm\. /);
  });

  it("names them in the unit on screen", () => {
    setUnit("in");
    expect(diagnosticText(limited({ distance: 25.4, asked: 50.8 }), [])).toContain("by 1 in instead of 2 in.");
  });

  it("names the angle a revolve built and how many places a pattern fills", () => {
    expect(diagnosticText(note("revolveOverTurn", { angle: 40 }), [])).toContain("built 40°");
    expect(diagnosticText(note("patternOverlap", { count: 2, parts: 5 }), [])).toContain("the 5 copies stand in only 2 different places");
    expect(diagnosticText(note("patternOverlap", { count: 1, parts: 4 }), [])).toContain("All 4 copies land in the same place");
  });

  it("is toasted whatever the feature, and again when another distance is typed", () => {
    for (const d of [limited(), note("revolveOverTurn", { angle: 40 }), note("patternOverlap", { count: 2, parts: 5 })])
      expect(show(d).map((w) => w.featureId)).toEqual(["f3"]);
    expect(show(limited())[0]!.key).toBe(show(limited())[0]!.key);
    expect(show(limited())[0]!.key).not.toBe(show(limited({ asked: -5 }))[0]!.key);
  });
});

describe("the toast of a warning", () => {
  let up: string[];
  let raised: number;
  let toasts: WarningToasts;
  const build = (...ds: ResolveDiag[]) =>
    toasts.sync(ds.flatMap(show), (w) => {
      raised++;
      up.push(w.key);
      return () => void (up = up.filter((k) => k !== w.key));
    });
  beforeEach(() => {
    up = [];
    raised = 0;
    toasts = new WarningToasts();
  });

  it("is replaced when another distance is typed, and said once while it holds", () => {
    for (const asked of [-7, -8, -9, -9]) build(limited({ asked }));
    expect(raised).toBe(3);
    expect(up).toEqual([show(limited({ asked: -9 }))[0]!.key]);
  });

  it("goes when its feature builds as typed, and leaves another feature's up", () => {
    const other = { ...note("revolveOverTurn", { angle: 40 }), feature_id: "f9" };
    build(limited(), other);
    build(other);
    expect(up).toEqual([show(other)[0]!.key]);
    expect(raised).toBe(2);
  });

  it("goes with its document, and the same one in the next document is said", () => {
    build(limited());
    toasts.clear();
    expect(up).toEqual([]);
    build(limited());
    expect(up).toHaveLength(1);
  });
});
