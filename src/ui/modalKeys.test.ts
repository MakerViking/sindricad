// While a dialog is open, a key aimed at it must not act on the model under it.
//
// About, the export report and the publish notes (listModal), 3D Mouse Settings
// and the print mapping dialog did not count as open, so Delete removed the
// selected feature behind the report and a tool key started a tool under it.
// Settings, Customize Shortcuts, the bug report, the TinkerAtlas sign-in and the
// publish form counted, but listened for themselves, after an open tool did.
// The real dialogs run here against the element stub and a real EventTarget,
// with a bubble-phase listener standing in for the app's own. In a browser:
// e2e/modal_gating_e2e.cjs.
import { beforeEach, describe, expect, it, vi } from "vitest";
import mainSrc from "../main.ts?raw";
import { FakeEl, installFakeDocument } from "./fakeDom.testkit";

vi.mock("three", async (importOriginal) => {
  class WebGLRenderer {
    setPixelRatio() {}
    setSize() {}
    render() {}
    dispose() {}
  }
  return { ...(await importOriginal<typeof import("three")>()), WebGLRenderer };
});

/** The stub parses no markup, so what a dialog looks up in its own is made on demand. */
class MarkupEl extends FakeEl {
  private found = new Map<string, FakeEl>();
  override querySelector(sel: string): FakeEl | null {
    const hit = super.querySelector(sel) ?? this.found.get(sel) ?? new MarkupEl(sel);
    this.found.set(sel, hit);
    return hit;
  }
  get firstElementChild() { return this.querySelector("first child"); }
  querySelectorAll() { return []; }
  insertAdjacentHTML() {}
}

installFakeDocument();
Object.assign(globalThis.document, {
  createElement: (tag: string) => new MarkupEl(tag),
  querySelector: () => null, // "is this dialog open already?": never, here
});
const g = globalThis as unknown as Record<string, unknown>;
// A keydown goes down through the capture listeners and back up through the
// others. Node runs a lone target's listeners in the order they were added, so
// the two halves are told apart here.
type Key = { key: string; ctrlKey?: boolean; shiftKey?: boolean };
type Listener = (e: unknown) => void;
const capture: Listener[] = [];
let reachedApp: string[] = [];
g.window = {
  devicePixelRatio: 1,
  addEventListener: (_: string, fn: Listener, cap?: boolean) => { if (cap) capture.push(fn); },
  removeEventListener: (_: string, fn: Listener) => { if (capture.includes(fn)) capture.splice(capture.indexOf(fn), 1); },
};
g.requestAnimationFrame = () => 1;
g.cancelAnimationFrame = () => {};
for (const c of ["HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLElement"]) g[c] ??= class {};

function press({ key, ctrlKey = false, shiftKey = false, ...over }: Key & { altKey?: boolean; target?: unknown }) {
  let stopped = false;
  let now = false;
  const e = {
    key, ctrlKey, shiftKey, altKey: false, metaKey: false, target: null as unknown, ...over, defaultPrevented: false,
    preventDefault() { e.defaultPrevented = true; },
    stopPropagation() { stopped = true; },
    stopImmediatePropagation() { stopped = now = true; },
  };
  for (const fn of [...capture]) {
    fn(e);
    if (now) break;
  }
  if (!stopped) reachedApp.push(key);
  return e;
}

const { choose, chooseAfterList, chooseMulti, isChoiceOpen, listModal, openModalName, ownKeyboard } = await import("./choice");
const { SpaceMouseSettings } = await import("./spaceMouseSettings");
const { filamentMappingDialog } = await import("../print/printDialog");

const { ShortcutSettings } = await import("./shortcutSettings");
const { openLanguageSettings } = await import("./languageSettings");
const { createBugReporter } = await import("./bugReporter");
const { openSignInDialog } = await import("../tinkeratlas/account");
const { publishForm } = await import("../tinkeratlas/publish");

async function openBugReport() {
  const body = globalThis.document.body as unknown as FakeEl;
  createBugReporter({ store: { toJSON: () => "{}" }, geometry: { connected: true } } as never);
  body.children.filter((c) => c.className === "bug-report-btn").pop()!.dispatch("click");
  await vi.waitFor(() => expect(isChoiceOpen()).toBe(true)); // it asks for the version first
}

const DIALOGS: Record<string, () => void | Promise<void>> = {
  "Settings": () => openLanguageSettings({ isDirty: () => false, agentWrites: false }),
  "Customize Shortcuts": () => new ShortcutSettings().open(),
  "the bug report": openBugReport,
  "the TinkerAtlas sign-in": () => void openSignInDialog(),
  "the publish form": () => void publishForm("A model"),
  "a list (About, the export report)": () => void listModal("Exported", ["a.stl"]),
  "3D Mouse Settings": () => new SpaceMouseSettings().open(),
  "the print mapping dialog": () =>
    void filamentMappingDialog([{ index: 0, name: "PLA", color: "#ff0000" }], [{ index: 0, present: true, vendor: "", material: "PLA", color: "#ff0000" } as never]),
};

beforeEach(() => { reachedApp = []; });

describe("a dialog owns the keyboard", () => {
  for (const [name, open] of Object.entries(DIALOGS)) {
    it(`${name}: no key reaches the model, and Esc closes it`, async () => {
      await open();
      expect(isChoiceOpen(), "not counted, so toolBusy() says nothing is open").toBe(true);
      expect(openModalName(), "an agent told to wait is not told for what").toBeTruthy();
      for (const key of ["Delete", "Backspace", "e", "?"]) press({ key });
      expect(press({ key: "w", ctrlKey: true }).defaultPrevented, "Ctrl+W went to the webview").toBe(true);
      expect(reachedApp).toEqual([]);
      // ...while the dialog itself stays usable from the keyboard
      expect(press({ key: "ArrowDown" }).defaultPrevented).toBe(false);
      expect(press({ key: "c", ctrlKey: true }).defaultPrevented).toBe(false);
      press({ key: "Escape" });
      expect(isChoiceOpen(), "Esc did not close it").toBe(false);
      expect(reachedApp, "the closing Esc also reached the app").toEqual([]);
      press({ key: "e" });
      expect(reachedApp, "the keyboard was not given back").toEqual(["e"]);
    });
  }

  // An open sketch or tool listens in the capture phase too, and was there first.
  const overATool: typeof DIALOGS = {
    ...DIALOGS,
    "a choice (Save changes?)": () => void choose("Save changes?", [{ value: "save", label: "Save" }]),
    "a checklist": () => void chooseMulti("Combine", [{ value: "b1", label: "Body 1" }]),
    "the update list": () => void chooseAfterList("Update import", ["a"], [{ value: "no", label: "No" }]),
  };
  for (const [name, open] of Object.entries(overATool)) {
    it(`${name}: a sketch or tool already open gets no key either`, async () => {
      const tool: string[] = [];
      const onKey = (e: unknown) => void tool.push((e as Key).key);
      window.addEventListener("keydown", onKey, true);
      try {
        await open();
        for (const key of ["Delete", "l", "Tab", "ArrowDown"]) press({ key });
        expect(press({ key: "F5" }).defaultPrevented, "main.ts's own F5 guard no longer sees it").toBe(true);
        press({ key: "Escape" });
        expect(isChoiceOpen(), "Esc did not close it").toBe(false);
        expect(tool).toEqual([]);
        press({ key: "l" });
        expect(tool, "the keyboard was not given back").toEqual(["l"]);
      } finally {
        window.removeEventListener("keydown", onKey, true);
      }
    });
  }

  it("keeps Tab inside the dialog, both ways round", () => {
    const doc = globalThis.document as unknown as { activeElement: unknown };
    const stop = (over = {}) => {
      const el = { tabIndex: 0, disabled: false, getClientRects: () => [{}], focus() { doc.activeElement = el; }, ...over };
      return el;
    };
    const [first, off, hidden, last] = [stop(), stop({ disabled: true }), stop({ getClientRects: () => [] }), stop()];
    const release = ownKeyboard("x", { querySelectorAll: () => [first, off, hidden, last] } as never, () => false);
    const seen = [false, false, false, true, true].map((shiftKey) => {
      expect(press({ key: "Tab", shiftKey }).defaultPrevented).toBe(true);
      return doc.activeElement === first ? "first" : doc.activeElement === last ? "last" : "?";
    });
    release();
    expect(seen).toEqual(["first", "last", "first", "last", "first"]);
  });

  it("a field in a dialog can be edited: paste, cut, undo, AltGr", () => {
    const Field = g.HTMLTextAreaElement as new () => object;
    const release = ownKeyboard("x", new MarkupEl("div") as never, () => false);
    const kept = (k: Key & { altKey?: boolean }, target: unknown) => !press({ ...k, target }).defaultPrevented;
    for (const key of ["v", "x", "z", "V", "a", "Backspace", "Insert"]) expect(kept({ key, ctrlKey: true }, new Field()), `Ctrl+${key}`).toBe(true);
    expect(kept({ key: "@", ctrlKey: true, altKey: true }, new Field()), "AltGr").toBe(true);
    expect(kept({ key: "é" }, new Field())).toBe(true);
    for (const key of ["w", "r", "s", "p"]) expect(kept({ key, ctrlKey: true }, new Field()), `Ctrl+${key}`).toBe(false);
    expect(kept({ key: "z", ctrlKey: true }, null), "no field, nothing to undo").toBe(false);
    release();
    expect(reachedApp).toEqual([]);
  });

  it("Customize Shortcuts ends a recording with Esc before any tool sees it", () => {
    const tool: string[] = [];
    const onKey = (e: unknown) => void tool.push((e as Key).key);
    window.addEventListener("keydown", onKey, true);
    const dlg = new ShortcutSettings();
    dlg.open();
    const inner = dlg as unknown as { capturing: string | null };
    inner.capturing = "no-such-shortcut";
    press({ key: "Shift" });
    expect(inner.capturing, "a modifier alone is not the key yet").not.toBeNull();
    press({ key: "Escape" });
    expect(inner.capturing).toBeNull();
    expect(isChoiceOpen(), "Esc ends the recording, not the dialog").toBe(true);
    press({ key: "Escape" });
    expect(isChoiceOpen()).toBe(false);
    window.removeEventListener("keydown", onKey, true);
    expect(tool).toEqual([]);
  });

  it("names the update list while it waits", () => {
    void chooseAfterList("Update import", ["a"], [{ value: "no", label: "No" }]);
    expect(openModalName()).toBe("Update import");
    press({ key: "Escape" });
    expect(isChoiceOpen()).toBe(false);
  });

  it("leaves Esc to a dialog opened on top, and lets go only once", () => {
    const seen: string[] = [];
    const root = new MarkupEl("div") as never;
    const lower = ownKeyboard("lower", root, () => !!seen.push("lower"));
    const upper = ownKeyboard("upper", root, () => !!seen.push("upper"));
    press({ key: "Escape" });
    expect(seen).toEqual(["upper"]);
    upper();
    upper();
    expect(openModalName()).toBe("lower");
    press({ key: "Escape" });
    expect(seen).toEqual(["upper", "lower"]);
    lower();
    expect(isChoiceOpen()).toBe(false);
  });
});

// main.ts cannot be imported in a node run, so its wiring is read as text; the
// behaviour is checked in e2e/modal_gating_e2e.cjs.
describe("main.ts", () => {
  const fn = (name: string) => {
    const at = mainSrc.indexOf(`\nfunction ${name}(`);
    expect(at, `main.ts has no ${name}()`).toBeGreaterThan(-1);
    return mainSrc.slice(at, mainSrc.indexOf("\n}\n", at));
  };

  it("busyTool names everything toolBusy counts", () => {
    const counted = [...(fn("toolBusy") + fn("featureToolActive")).matchAll(/(\w+)\??\.active/g)].map((m) => m[1]!);
    expect(counted.length).toBeGreaterThanOrEqual(13);
    const named = fn("busyTool");
    expect(counted.filter((v) => !new RegExp(`\\b${v}\\??\\.active`).test(named))).toEqual([]);
    expect(named).toContain("planePick");
  });

  it("holds every shortcut and file key back under a dialog", () => {
    const keymap = mainSrc.slice(mainSrc.indexOf("installKeymap(\n"), mainSrc.indexOf("handleAction(a);"));
    expect(keymap.indexOf("if (isChoiceOpen()) return false")).toBeGreaterThan(-1);
    const files = mainSrc.slice(mainSrc.indexOf("// file shortcuts (work"), mainSrc.indexOf("void newDocument(); }\n  else if"));
    expect(files).toContain("if (isChoiceOpen() && openModalName() !== WELCOME_MODAL)");
  });

  it("forgets what it said about the old document when one replaces it", () => {
    const at = mainSrc.indexOf("store.onReplace(() => {\n  for (const dismiss of failureToasts");
    const body = mainSrc.slice(at, mainSrc.indexOf("\n});", at));
    // (the note about the user's own commit ends in OwnCommit, with its own tests)
    for (const s of ["prevErrorIds = new Set()", "prevSplitWarnings = new Set()", "failedEdgeMids.clear()", "selectFeature(null)"]) {
      expect(body).toContain(s);
    }
  });
});
