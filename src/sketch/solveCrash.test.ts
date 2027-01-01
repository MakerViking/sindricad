// A solve that fails on an error of its own (a bug in compiling one sketch, a
// wasm trap) is not a solver that never came up. SketchMode used to treat both
// the same: the solver was switched off for the rest of the session, and the
// typed dimensions were written straight into the geometry, one entity at a
// time. And the optional retries in sketchSolve dropped such an error unheard.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

declare const process: { cwd(): string };
vi.mock("@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url", () => ({
  default: process.cwd() + "/node_modules/@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm",
}));
const { toasts } = vi.hoisted(() => ({ toasts: [] as string[] }));
vi.mock("../ui/toast", () => ({ toast: (m: string) => void toasts.push(m) }));
vi.mock("../ui/prompt", () => ({ setPrompt: () => {} }));
/** `fail(n)`: what the n-th solve since the last reset throws, if anything */
const { solver } = vi.hoisted(() => ({ solver: { calls: 0, fail: (_n: number): unknown => null } }));
vi.mock("./solver", async (load) => {
  const real = await load<typeof import("./solver")>();
  return {
    ...real,
    solveSketch: (...a: Parameters<typeof real.solveSketch>) => {
      const err = solver.fail(++solver.calls);
      return err ? Promise.reject(err) : real.solveSketch(...a);
    },
  };
});

import { compileAndSolve } from "./sketchSolve";
import { solveSketchFeature } from "./headlessSolve";
import { SolverOutOfMemory, SolverUnavailable } from "./solver";
import { liveSketch } from "./liveSketch.testkit";
import type { ResolvedEntity } from "./snap";
import type { SketchConstraint } from "../types";
import { t } from "../i18n";

const line = (): ResolvedEntity => ({ type: "line", id: "l", x1: 0, y1: 0, x2: 30, y2: 0 });
const length = (value: number): SketchConstraint => ({ type: "distance", line: "l", value });
const lengthOf = (e: ResolvedEntity | undefined) => (e?.type === "line" ? Math.hypot(e.x2 - e.x1, e.y2 - e.y1) : NaN);

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  toasts.length = 0;
  solver.calls = 0;
  solver.fail = () => null;
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => logged.mockRestore());

describe("the open sketch after a solve that failed", () => {
  for (const [name, err] of [
    ["a bug of mine", new TypeError("x is undefined")],
    ["a wasm trap", new WebAssembly.RuntimeError("unreachable")],
  ] as const) {
    it(`${name}: says so, leaves the geometry alone, and solves the next change`, async () => {
      const live = liveSketch([line()], [length(50)]);
      solver.fail = () => err;
      live.s.requestSolve();
      await live.settle();
      expect(live.s.solverDead, "the solver was turned off").toBe(false);
      expect(lengthOf(live.ent("l")), "the dimension was written past the solver").toBe(30);
      expect(toasts).toEqual([t("sketch.solver.crashed")]);
      expect(logged).toHaveBeenCalled();

      live.s.requestSolve(); // still failing: said already
      await live.settle();
      expect(toasts).toHaveLength(1);

      solver.fail = () => null;
      live.s.requestSolve();
      await live.settle();
      expect(lengthOf(live.ent("l"))).toBeCloseTo(50, 6);
    });
  }

  it("CONTROL: no solver at all still turns it off and writes the dimension in directly", async () => {
    const live = liveSketch([line()], [length(50)]);
    solver.fail = () => new SolverUnavailable(new Error("blocked"));
    live.s.requestSolve();
    await live.settle().catch(() => {}); // solveDirty stays set on a dead solver
    expect(live.s.solverDead).toBe(true);
    expect(lengthOf(live.ent("l"))).toBeCloseTo(50, 6);
    expect(toasts).toEqual([new SolverUnavailable(new Error("blocked")).message, t("sketch.dimension.appliedDirectly")]);
  }, 20_000);
});

describe("an optional retry inside one compileAndSolve", () => {
  // two lengths for one line: the plain solve conflicts, and the length-pinned
  // seed (reseed) is the second solve
  const fight = () => compileAndSolve([line()], [length(50), length(60)]);

  it("keeps the plain answer when the solver itself gave out", async () => {
    for (const err of [new SolverOutOfMemory(new Error("Aborted(OOM)")), new WebAssembly.RuntimeError("unreachable")]) {
      solver.calls = 0;
      solver.fail = (n) => (n === 2 ? err : null);
      expect((await fight()).conflicts.length).toBeGreaterThan(0);
      expect(solver.calls).toBeGreaterThanOrEqual(2);
    }
  });

  it("lets any other error through", async () => {
    solver.fail = (n) => (n === 2 ? new TypeError("x is undefined") : null);
    await expect(fight()).rejects.toBeInstanceOf(TypeError);
  });
});

it("a closed sketch's failed solve keeps its coordinates and is logged", async () => {
  solver.fail = () => new TypeError("x is undefined");
  const r = await solveSketchFeature(
    { id: "f1", type: "sketch", plane: "XY", entities: [{ id: "l", type: "line", x1: 0, y1: 0, x2: 30, y2: 0 }], constraints: [length(50)] }, {});
  expect(r).toBeNull();
  expect(logged).toHaveBeenCalledWith(expect.any(String), expect.any(TypeError));
});
