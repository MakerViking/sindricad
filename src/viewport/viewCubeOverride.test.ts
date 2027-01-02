// "Set side from face" on the ViewCube did nothing in an installed build: the
// viewport read the document store from window.store, which main.ts sets only in
// DEV. So the prompt came up, the face click was taken, and the side stayed as
// it was. These run with no window.store at all, the way a shipped build does.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { Viewport } from "./viewport";
import { DocumentStore } from "../document/store";
import mainSrc from "../main.ts?raw";

vi.mock("../ui/prompt", () => ({ setPrompt: vi.fn() }));
import { setPrompt } from "../ui/prompt";

let keys: Set<(e: { key: string }) => void>;
beforeEach(() => {
  keys = new Set();
  vi.stubGlobal("window", {
    addEventListener: (t: string, f: never) => void (t === "keydown" && keys.add(f)),
    removeEventListener: (t: string, f: never) => void (t === "keydown" && keys.delete(f)),
  });
  vi.mocked(setPrompt).mockClear();
});
afterEach(() => vi.unstubAllGlobals());

/** The real override methods on a stand-in viewport: a real one needs WebGL. */
function probe() {
  const store = new DocumentStore({ onStatus() {} } as never, { parameters: {}, features: [] });
  const vp = Object.create(Viewport.prototype) as any;
  vp.setOverrideSide = null;
  vp.onOverrideKey = (e: { key: string }) => { if (e.key === "Escape") vp.cancelSetOverride(); };
  vp.highlighter = null;
  vp.cube = { refreshOverrideMarks: vi.fn() };
  vp.rig = { setViewDir: vi.fn(), setStandardView: vi.fn() };
  vp.pickFacePlane = () => ({ origin: [0, 0, 5], normal: [0, 0, 1], xdir: [1, 0, 0] });
  vp.attachStore(store);
  return { vp, store };
}

describe("redefining a ViewCube side", () => {
  it("reaches the document and turns the view, with no window.store", () => {
    const { vp, store } = probe();
    vp.beginSetOverride("front");
    vp.captureOverrideFace({ clientX: 1, clientY: 1 });
    expect(store.viewOverrides.front).toEqual({ normal: [0, 0, 1], up: [0, 1, 0] });
    expect(vp.rig.setViewDir).toHaveBeenCalledWith(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 1, 0));
    expect(vp.rig.setStandardView).not.toHaveBeenCalled();
  });

  it("main.ts hands the store over outside any DEV block", () => {
    const at = mainSrc.indexOf("viewport.attachStore(store);");
    expect(at).toBeGreaterThan(mainSrc.indexOf("viewport = new Viewport(canvas);"));
    expect(at).toBeLessThan(mainSrc.indexOf("if (import.meta.env.DEV) {"));
  });

  it("repaints the cube's marks when they change, undo included, and not on other edits", () => {
    const { vp, store } = probe();
    const marks = vp.cube.refreshOverrideMarks;
    store.setViewOverride("top", { normal: [1, 0, 0], up: [0, 0, 1] });
    expect(marks).toHaveBeenCalledTimes(1);
    (store as any).emitDoc(); // any edit that leaves the sides alone
    expect(marks).toHaveBeenCalledTimes(1);
    vp.needsRender = false;
    store.undo();
    expect(store.viewOverrides).toEqual({});
    expect(marks).toHaveBeenCalledTimes(2);
    expect(vp.needsRender, "a repainted texture needs a frame").toBe(true);
  });

  it("leaves no Escape listener behind after a capture", () => {
    const { vp } = probe();
    vp.beginSetOverride("front");
    vp.beginSetOverride("top"); // picked another side before clicking a face
    expect(keys.size).toBe(1);
    vp.captureOverrideFace({ clientX: 1, clientY: 1 });
    vi.mocked(setPrompt).mockClear();
    for (const f of [...keys]) f({ key: "Escape" }); // meant for the next tool
    expect(setPrompt).not.toHaveBeenCalled();
  });
});
