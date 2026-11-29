// GitHub #76: a setting for what the middle mouse button does. The default is
// middle-drag orbits, Shift+middle-drag pans; the other common CAD layout is
// middle-drag pans, Shift+middle-drag orbits.
//
// The oracle is the VIEW, through a real drag in the headless rig: an orbit
// turns the view direction, a pan moves the orbit target and leaves the
// direction alone. Reading the button map instead would pass on a mapping that
// camera-controls or the orbit interception then does something else with.
import { describe, it, expect, afterEach } from "vitest";
import * as THREE from "three";
import { harness, type RigHarness } from "./rig.testkit";
import { loadMouseLayout, saveMouseLayout, type MouseLayout } from "./mouseLayout";

type Mods = { shift?: boolean; alt?: boolean };

/** Drag `button` 100 px across the canvas and say what the view did. */
function drag(h: RigHarness, button: number, mods: Mods = {}): "orbit" | "pan" | "nothing" {
  h.rig.update(0.016);
  const target0 = h.rig.controls.getTarget(new THREE.Vector3(), false);
  const dir0 = h.rig.controls.getPosition(new THREE.Vector3(), false).sub(target0).normalize();
  h.down(button, 400, 300, mods);
  h.move(450, 320);
  h.move(500, 340);
  for (let i = 0; i < 30; i++) h.rig.update(1 / 60);
  h.up();
  const target1 = h.rig.controls.getTarget(new THREE.Vector3(), false);
  const dir1 = h.rig.controls.getPosition(new THREE.Vector3(), false).sub(target1).normalize();
  const turned = dir1.dot(dir0) < 1 - 1e-6;
  const moved = target1.distanceTo(target0) > 1e-6;
  if (turned) return "orbit";
  if (moved) return "pan";
  return "nothing";
}

function rigWith(layout: MouseLayout): RigHarness {
  const h = harness();
  h.rig.setMouseLayout(layout);
  return h;
}

describe("mouse layout: middle-drag orbits (the default)", () => {
  it("orbits on middle-drag and pans on Shift+middle-drag", () => {
    expect(drag(harness(), 1)).toBe("orbit");
    expect(drag(harness(), 1, { shift: true })).toBe("pan");
  });

  it("Alt+left-drag does what the middle button does", () => {
    expect(drag(harness(), 0, { alt: true })).toBe("orbit");
    expect(drag(harness(), 0, { alt: true, shift: true })).toBe("pan");
  });
});

describe("mouse layout: middle-drag pans", () => {
  it("pans on middle-drag and orbits on Shift+middle-drag", () => {
    expect(drag(rigWith("middlePans"), 1)).toBe("pan");
    expect(drag(rigWith("middlePans"), 1, { shift: true })).toBe("orbit");
  });

  it("Alt+left-drag follows the layout, since it stands in for the middle button", () => {
    expect(drag(rigWith("middlePans"), 0, { alt: true })).toBe("pan");
    expect(drag(rigWith("middlePans"), 0, { alt: true, shift: true })).toBe("orbit");
  });

  it("right-drag still pans and a plain left-drag still moves nothing", () => {
    expect(drag(rigWith("middlePans"), 2)).toBe("pan");
    expect(drag(rigWith("middlePans"), 0)).toBe("nothing");
  });

  it("takes effect on the next press when switched mid-session, and switches back", () => {
    const h = harness();
    expect(drag(h, 1)).toBe("orbit");
    h.rig.setMouseLayout("middlePans");
    expect(drag(h, 1)).toBe("pan");
    expect(drag(h, 1, { shift: true })).toBe("orbit");
    h.rig.setMouseLayout("middleOrbits");
    expect(drag(h, 1)).toBe("orbit");
  });
});

describe("a sketch locked to its plane never orbits, in either layout", () => {
  for (const layout of ["middleOrbits", "middlePans"] as const) {
    it(`${layout}: middle, Shift+middle and Alt+left all pan`, () => {
      const gestures: [number, Mods][] = [
        [1, {}],
        [1, { shift: true }],
        [0, { alt: true }],
        [0, { alt: true, shift: true }],
      ];
      for (const [button, mods] of gestures) {
        const h = rigWith(layout);
        h.rig.setOrbitLocked(true);
        expect(drag(h, button, mods), `button ${button} ${JSON.stringify(mods)} while locked`).toBe("pan");
      }
    });

    it(`${layout}: unlocking gives the layout back`, () => {
      const h = rigWith(layout);
      h.rig.setOrbitLocked(true);
      h.rig.setOrbitLocked(false);
      expect(drag(h, 1)).toBe(layout === "middlePans" ? "pan" : "orbit");
    });
  }
});

describe("the mouse layout setting is remembered", () => {
  const g = globalThis as { localStorage?: unknown };
  const had = "localStorage" in g;
  const prev = g.localStorage;
  afterEach(() => {
    if (had) g.localStorage = prev;
    else delete g.localStorage;
  });
  function fakeStorage(init: Record<string, string> = {}) {
    const m = new Map(Object.entries(init));
    g.localStorage = {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, String(v)),
      removeItem: (k: string) => void m.delete(k),
    };
    return m;
  }

  it("defaults to middle-drag orbits with nothing saved", () => {
    fakeStorage();
    expect(loadMouseLayout()).toBe("middleOrbits");
  });

  it("reads back what was saved, so a restart keeps the choice", () => {
    fakeStorage();
    saveMouseLayout("middlePans");
    expect(loadMouseLayout()).toBe("middlePans");
    saveMouseLayout("middleOrbits");
    expect(loadMouseLayout()).toBe("middleOrbits");
  });

  it("ignores a value it does not know instead of breaking the middle button", () => {
    const m = fakeStorage();
    saveMouseLayout("middlePans");
    const key = [...m.keys()][0]!;
    m.set(key, "blender");
    expect(loadMouseLayout()).toBe("middleOrbits");
  });
});
