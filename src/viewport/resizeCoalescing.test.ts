// A window resize reallocates the WebGL drawing buffer once per frame, at the
// size the layout settled on (TA 0f5c7eb7, "App frozen during window resize").
//
// Measured in Chromium on a loaded model, 80 window resize steps: 175 resize()
// calls and 1.2 real drawing-buffer reallocations per step. The window `resize`
// event and the canvas ResizeObserver each re-measured on the spot, and the
// ribbon's re-pack then changed its own height inside the same frame, so the
// canvas was reallocated at an intermediate size and again at the final one.
import { describe, it, expect, vi } from "vitest";
import * as THREE from "three";
import { Viewport } from "./viewport";
import viewportSrc from "./viewport.ts?raw";

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
const rect = (width: number, height: number): Rect => ({ left: 0, top: 0, right: width, bottom: height, width, height });

/** A Viewport over a fake canvas and renderer (a real one needs WebGL), so the
 *  methods run against the prototype, as in frameScheduling.test.ts. */
function probe() {
  let box = rect(800, 600);
  const setSize = vi.fn();
  const cam = new THREE.OrthographicCamera(-100, 100, 75, -75, 0.1, 1000);
  const vp = Object.create(Viewport.prototype) as any;
  vp.canvas = { getBoundingClientRect: () => box, style: {} as Record<string, string> };
  vp.scene = { renderer: { setSize } };
  vp.rig = { active: cam, resize() {} };
  vp.resolution = new THREE.Vector2();
  vp.projScratch = new THREE.Vector3();
  vp.resize(); // the constructor's own measure
  setSize.mockClear();
  return {
    vp,
    setSize,
    layout(w: number, h: number) { box = rect(w, h); },
    // what the window `resize` listener and the ResizeObserver run
    trigger() { vp.requestResize(); },
    // what the render loop runs first in every frame
    frame() { vp.flushResize(); },
  };
}

describe("a resize is applied once per frame, at the settled size (TA 0f5c7eb7)", () => {
  it("a burst of size changes inside one frame reallocates the canvas once, at the final size", () => {
    const p = probe();
    p.layout(1200, 700);
    p.trigger(); // the window resize event
    p.trigger(); // the ResizeObserver, same size
    p.layout(1200, 722);
    p.trigger(); // the ResizeObserver again, after the ribbon re-packed shorter
    // RED before the fix: three setSize calls, two of them real reallocations
    expect(p.setSize).not.toHaveBeenCalled();
    p.frame();
    expect(p.setSize).toHaveBeenCalledTimes(1);
    expect(p.setSize).toHaveBeenCalledWith(1200, 722, false);
    // and everything that reads the size follows the settled one
    expect(p.vp.projectToOverlay(new THREE.Vector3(0, 0, 0))).toEqual({ x: 600, y: 361, width: 1200, height: 722 });
  });

  it("a frame with nothing asked for touches nothing, and the next change still lands", () => {
    const p = probe();
    p.frame();
    p.frame();
    expect(p.setSize).not.toHaveBeenCalled();
    p.layout(1000, 500);
    p.trigger();
    p.frame();
    p.frame();
    expect(p.setSize).toHaveBeenCalledTimes(1);
    expect(p.setSize).toHaveBeenCalledWith(1000, 500, false);
  });

  it("both triggers only ask, and the loop applies the resize before it draws", () => {
    // Source-asserted, like the loop-order test in frameScheduling.test.ts: the
    // listeners and the loop are wired in the constructor and an instance field
    // over a WebGL renderer, which the prototype probe cannot reach.
    const ctor = viewportSrc.slice(viewportSrc.indexOf("constructor(private canvas"));
    const wiring = ctor.slice(0, ctor.indexOf("observe(this.canvas)") + 30);
    expect(wiring).toContain('window.addEventListener("resize", () => this.requestResize())');
    expect(wiring).toContain("new ResizeObserver(() => this.requestResize()).observe(this.canvas)");
    expect(wiring).not.toMatch(/addEventListener\("resize", \(\) => this\.resize\(\)\)/);
    const loop = viewportSrc.slice(viewportSrc.indexOf("private loop = () => {"));
    const flush = loop.indexOf("this.flushResize();");
    expect(flush).toBeGreaterThan(-1);
    expect(flush).toBeLessThan(loop.indexOf("this.rig.update(dt)"));
    expect(flush).toBeLessThan(loop.indexOf("this.scene.renderer.render("));
  });
});
