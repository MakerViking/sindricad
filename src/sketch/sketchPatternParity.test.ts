// Sketch patterns: the preview and the build agree, copy for copy.
//
// fixtures/sketchPatternParity.json holds the cases and, under `expect`, every
// copy expandPattern makes of each: Pattern on Path along every kind of path,
// and Rect and Circular Pattern of a polygon, a slot and text (the kinds the
// sidecar used to leave out of the model, or fail the sketch on). This test
// holds the frontend to those numbers; sidecar/test_pattern_path.py holds the
// Python port (builder.py _expand_pattern) to the SAME numbers, so the two
// cannot drift apart without one of them going red. The numbers were written
// by this file (PATH_PARITY_WRITE=1), and the path cases are also checked from
// first principles in pathPattern.test.ts, so the fixture is not just a record
// of whatever the code did.
import { describe, it, expect } from "vitest";
import fixture from "./fixtures/sketchPatternParity.json";
import { expandPattern } from "./pattern";
import type { ResolvedEntity } from "./snap";
import type { Params, SketchPattern } from "../types";

declare const process: { env: Record<string, string | undefined>; cwd(): string };

type Case = { name: string; entities: ResolvedEntity[]; pattern: SketchPattern; expect?: Record<string, unknown>[] };

const TOL = 1e-9;

function run(c: Case) {
  const byId = new Map(c.entities.map((e) => [e.id, e]));
  return expandPattern(c.pattern, byId, fixture.params as Params);
}

/** every number of `got` within TOL of `want`, every other field equal */
function same(got: unknown, want: unknown, path: string): string | null {
  if (typeof want === "number") {
    if (typeof got !== "number" || !(Math.abs(got - want) <= TOL)) return `${path}: ${String(got)} != ${want}`;
    return null;
  }
  if (Array.isArray(want)) {
    if (!Array.isArray(got) || got.length !== want.length) return `${path}: length ${Array.isArray(got) ? got.length : "-"} != ${want.length}`;
    for (let i = 0; i < want.length; i++) {
      const d = same(got[i], want[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (want && typeof want === "object") {
    if (!got || typeof got !== "object") return `${path}: not an object`;
    const g = got as Record<string, unknown>, w = want as Record<string, unknown>;
    const keys = new Set([...Object.keys(g), ...Object.keys(w)]);
    for (const k of keys) {
      const d = same(g[k], w[k], `${path}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return got === want ? null : `${path}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`;
}

describe("sketch patterns: frontend copies match the shared parity fixture", () => {
  const cases = fixture.cases as unknown as Case[];

  if (process.env.PATH_PARITY_WRITE === "1") {
    it("writes the fixture's expected copies", async () => {
      // @ts-expect-error node:fs has no types in this project (vite/client only)
      const fs = await import("node:fs");
      const out = { ...fixture, cases: cases.map((c) => ({ ...c, expect: JSON.parse(JSON.stringify(run(c))) })) };
      fs.writeFileSync(`${process.cwd()}/src/sketch/fixtures/sketchPatternParity.json`, JSON.stringify(out, null, 1) + "\n");
    });
    return;
  }

  it("has every case's expectation", () => {
    expect(cases.length).toBeGreaterThan(10);
    for (const c of cases) expect(c.expect, c.name).toBeDefined();
  });

  for (const c of cases) {
    it(c.name, () => {
      const got = JSON.parse(JSON.stringify(run(c)));
      expect(got.length, c.name).toBeGreaterThan(0);
      expect(same(got, c.expect, c.name)).toBeNull();
    });
  }
});
