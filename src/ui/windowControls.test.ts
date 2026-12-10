// What the window chrome does while the window is being resized (TA 0f5c7eb7,
// "App frozen during window resize. Repeating.", Linux, Nvidia, WebKitGTK).
//
// The real windowControls runs against a fake Tauri window: the effects
// observed are the requests that reach the shell (a resize drag, the
// "is it maximized" question) and what the maximize button ends up saying.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { FakeEl, installFakeDocument } from "./fakeDom.testkit";

/** The fake shell: what reached it, and the answers it gives. */
const shell = {
  drags: [] as string[],
  maximized: false,
  questions: 0,
  /** isMaximized answers park here until the test releases them */
  pending: [] as (() => void)[],
  onResized: null as null | (() => void),
};

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    startResizeDragging: async (d: string) => { shell.drags.push(d); },
    isMaximized: () => {
      shell.questions++;
      return new Promise<boolean>((res) => shell.pending.push(() => res(shell.maximized)));
    },
    onResized: async (fn: () => void) => { shell.onResized = fn; return () => {}; },
    minimize: async () => {},
    toggleMaximize: async () => {},
    close: async () => {},
  }),
}));

installFakeDocument();
vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15", language: "en" });

const { mountWindowControls, pressIsFresh, STALE_PRESS_MS } = await import("./windowControls");

/** Let every queued promise reaction run. */
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

/** Answer every question the shell has been asked so far. */
const answerAll = async () => {
  while (shell.pending.length) {
    shell.pending.shift()!();
    await settle();
  }
};

function mount() {
  shell.drags = [];
  shell.maximized = false;
  shell.questions = 0;
  shell.pending = [];
  shell.onResized = null;
  const body = (document as unknown as { body: FakeEl }).body;
  body.children.length = 0;
  const titlebar = new FakeEl("div");
  mountWindowControls(titlebar as unknown as HTMLElement);
  const grip = (dir: string) => body.children.find((c) => c.className === `resize-edge resize-${dir}`)!;
  const maxBtn = titlebar.children[0]!.children.find((c) => c.className.includes("win-maximize"))!;
  return { grip, maxBtn };
}

/** A left-button press on a strip, created `age` ms before the page handles it. */
function press(el: FakeEl, age: number) {
  const now = 50_000;
  vi.spyOn(performance, "now").mockReturnValue(now);
  el.dispatch("pointerdown", { button: 0, timeStamp: now - age, preventDefault() {} });
  vi.mocked(performance.now).mockRestore();
}

beforeEach(() => vi.restoreAllMocks());

describe("a resize strip hands the window manager only a press it can still trust (TA 0f5c7eb7)", () => {
  it("a press handled promptly starts the drag", async () => {
    const { grip } = mount();
    press(grip("se"), 4);
    await settle();
    expect(shell.drags).toEqual(["SouthEast"]);
  });

  it("a press the page only got to late does not, so a released button is never reported as held", async () => {
    const { grip } = mount();
    // RED before the fix: SouthEast was sent for this press too
    press(grip("se"), STALE_PRESS_MS + 150);
    press(grip("e"), 2000);
    press(grip("n"), 9000);
    await settle();
    expect(shell.drags).toEqual([]);
  });

  it("the cut-off sits where it says, and a timestamp from another clock is not treated as stale", () => {
    expect(pressIsFresh(1000 - STALE_PRESS_MS, 1000)).toBe(true);
    expect(pressIsFresh(1000 - STALE_PRESS_MS - 1, 1000)).toBe(false);
    expect(pressIsFresh(2000, 1000)).toBe(true); // in the future: unknown clock
    expect(pressIsFresh(Number.NaN, 1000)).toBe(true);
    // a wrapped 32-bit event clock reads days old: also unknown, so the strip
    // keeps working rather than refusing every press on a long-running machine
    expect(pressIsFresh(1000, 1000 + 2 ** 32)).toBe(true);
  });
});

describe("the maximize button does not question the shell on every resize step (TA 0f5c7eb7)", () => {
  it("a drag's worth of resize events asks once at a time and still ends up right", async () => {
    const { maxBtn } = mount();
    await answerAll(); // the question asked at mount
    expect(maxBtn.attrs["aria-label"]).toBe("Maximize");
    const before = shell.questions;
    for (let i = 0; i < 60; i++) shell.onResized!(); // one second of dragging an edge
    // RED before the fix: 60 questions in flight at once
    expect(shell.questions - before).toBe(1);
    shell.maximized = true; // and the drag ended in a maximize
    await answerAll();
    // the steps that landed while the first question was out get ONE more,
    // which sees the final state
    expect(shell.questions - before).toBe(2);
    expect(maxBtn.attrs["aria-label"]).toBe("Restore");
  });

  it("rewrites the button only when the answer changes", async () => {
    const { maxBtn } = mount();
    await answerAll();
    let writes = 0;
    Object.defineProperty(maxBtn, "innerHTML", { set: () => { writes++; }, get: () => "" });
    for (let i = 0; i < 5; i++) {
      shell.onResized!();
      await answerAll();
    }
    expect(writes).toBe(0); // still not maximized: nothing to redraw
    shell.maximized = true;
    shell.onResized!();
    await answerAll();
    expect(writes).toBe(1);
  });
});
