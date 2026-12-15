// H and V in a sketch reach the app as the origin-dimension actions through
// the REAL keymap listener, with keydown events shaped the way the browser
// delivers them, and never while the caret is in a field: typing "h" into a
// dimension box, a parameter or a name must stay typing.
import { describe, it, expect, beforeEach } from "vitest";
import { FakeEl, installFakeDocument } from "../ui/fakeDom.testkit";

class FakeInput extends FakeEl {
  constructor() {
    super("input");
  }
}
class FakeTextArea extends FakeEl {
  constructor() {
    super("textarea");
  }
}
const g = globalThis as unknown as Record<string, unknown>;
g.HTMLInputElement = FakeInput;
g.HTMLTextAreaElement = FakeTextArea;
g.HTMLSelectElement = class {};
g.HTMLElement = FakeEl;
installFakeDocument();

const handlers: ((e: unknown) => void)[] = [];
g.window = {
  addEventListener: (_t: string, fn: (e: unknown) => void) => handlers.push(fn),
  removeEventListener() {},
  getSelection: () => ({ isCollapsed: true, toString: () => "" }),
};

const { installKeymap } = await import("./keymap");

const actions: string[] = [];
let context: "model" | "sketch" = "sketch";
installKeymap((a) => actions.push(a), () => context);

const canvas = new FakeEl("canvas");
function press(key: string, target: FakeEl = canvas, shift = false) {
  let prevented = false;
  const e = {
    key, ctrlKey: false, metaKey: false, shiftKey: shift, altKey: false, isComposing: false, target,
    preventDefault: () => { prevented = true; }, stopPropagation() {},
  };
  for (const fn of handlers) fn(e);
  return prevented;
}

beforeEach(() => {
  actions.length = 0;
  context = "sketch";
});

describe("H and V in a sketch", () => {
  it("are the horizontal and vertical origin dimensions, Caps Lock or not", () => {
    expect(press("h")).toBe(true);
    expect(press("V")).toBe(true); // Caps Lock: "V" with no shift is still V
    expect(actions).toEqual(["origin-dim-h", "origin-dim-v"]);
  });

  it("outside a sketch H is still Hide and V is nothing", () => {
    context = "model";
    press("h");
    press("v");
    expect(actions).toEqual(["hide-selected"]);
  });

  it("typed into a field they are text, not commands", () => {
    expect(press("h", new FakeInput())).toBe(false);
    expect(press("v", new FakeTextArea())).toBe(false);
    expect(actions).toEqual([]);
  });
});
