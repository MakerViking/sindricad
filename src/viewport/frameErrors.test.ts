// A frame that keeps failing used to print 60 lines a second and leave nothing
// in a bug report.
import { beforeEach, describe, expect, it, vi } from "vitest";
import viewportSrc from "./viewport.ts?raw";

beforeEach(() => vi.resetModules());

describe("an error inside a frame", () => {
  it("is logged once and reaches the bug report, however many frames it fails", async () => {
    const { noteFrameError } = await import("./frameErrors");
    const { breadcrumbs, crumb } = await import("../diagnostics/breadcrumbs");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < 100; i++) noteFrameError("render loop", new Error("bad matrix"));
    for (let i = 0; i < 40; i++) crumb(`toast ${i}`); // the ring is 20 long
    expect(err).toHaveBeenCalledTimes(1);
    expect(breadcrumbs().filter((b) => b.includes("bad matrix"))).toEqual(["[viewport] render loop: bad matrix"]);
    err.mockRestore();
  });

  it("stops at a few messages when each frame words it differently", async () => {
    const { noteFrameError } = await import("./frameErrors");
    const { breadcrumbs } = await import("../diagnostics/breadcrumbs");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < 100; i++) noteFrameError("render loop", new Error(`frame ${i}`));
    expect(err).toHaveBeenCalledTimes(5);
    expect(breadcrumbs()).toHaveLength(5);
    err.mockRestore();
  });

  it("both catches in the frame path report here", () => {
    // Source-asserted: the loop is an instance field over a WebGL renderer
    const tail = viewportSrc.slice(viewportSrc.indexOf("private loop = () => {"));
    expect(tail).toContain('noteFrameError("render loop", e)');
    expect(tail).toContain('noteFrameError("pre-draw callback", e)');
    expect(tail).not.toContain("console.error");
  });
});
