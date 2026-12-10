// MCAD-style keymap, driven by the single shortcut table in shortcuts.ts —
// the app decides what each action does (main.ts dispatch). Ignores keystrokes
// while typing in inputs, with one exception: undo/redo aimed at an untouched
// tool dimension box (see undoBelongsToTheApp). Ctrl/Cmd combos handle
// undo/redo, and copy/cut/paste inside a sketch (file shortcuts are handled
// centrally in main.ts).

import { normalizeKey, resolveShortcut } from "./shortcuts";
import { isImeComposing } from "../ui/focus";

/** Ctrl+Z / Ctrl+Y aimed at a 3D tool's on-canvas dimension box whose text has
 *  not changed since it took focus (DimInput marks it). There is no typing in
 *  there for the WebView's text history to undo, so the keystroke is the app's.
 *
 *  Without this exception undo was unreachable for the whole time a fillet,
 *  chamfer or extrude was open: those tools focus the box and re-assert focus on
 *  the next frame, and everything below ignores keystrokes aimed at an input —
 *  field report a0a76571, "even Undo does not work". */
function undoBelongsToTheApp(e: KeyboardEvent): boolean {
  if (!e.ctrlKey && !e.metaKey) return false;
  const k = e.key.toLowerCase();
  if (k !== "z" && k !== "y") return false;
  return (
    e.target instanceof HTMLInputElement &&
    e.target.getAttribute("data-undo-passthrough") === "1"
  );
}

/** Ctrl/Cmd + C, X, V inside a sketch: its own clipboard (SketchMode). Fixed
 *  keys like undo's, so the rebindable table (shortcuts.ts, single keys) never
 *  sees them, and the `?` sheet lists them with the other fixed ones. */
const SKETCH_CLIPBOARD: Record<string, string> = { c: "sketch-copy", x: "sketch-cut", v: "sketch-paste" };

/** Text the user selected on the page (a feature's name in the browser, a
 *  message): Ctrl+C over it is the browser's copy, even in a sketch. */
function pageHasSelection(): boolean {
  const sel = window.getSelection?.();
  return !!sel && !sel.isCollapsed;
}

/** `onAction` returns `false` to DECLINE a key it has a binding for, which leaves
 *  the keystroke's default alone (an arrow key moving focus in a modal). Any
 *  other return, undefined included, takes it. */
export function installKeymap(
  onAction: (a: string) => unknown,
  context: () => "model" | "sketch",
) {
  window.addEventListener("keydown", (e) => {
    // An IME is composing: the keystroke belongs to the conversion (Escape
    // cancels it, Enter confirms it), not to a shortcut. First, so it also
    // covers the undoBelongsToTheApp exception below.
    if (isImeComposing(e)) return;
    if (
      (e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        (e.target instanceof HTMLElement && e.target.isContentEditable)) &&
      !undoBelongsToTheApp(e)
    ) {
      return;
    }
    // A focused <select> (the unit picker) steps its options with the arrows;
    // the view-step shortcuts on those keys must not take them from it.
    if (e.key.startsWith("Arrow") && e.target instanceof HTMLSelectElement) return;
    const k = e.key.toLowerCase();

    if (e.ctrlKey || e.metaKey) {
      if (k === "z" && !e.shiftKey) return onAction("undo"), e.preventDefault();
      if (k === "z" && e.shiftKey) return onAction("redo"), e.preventDefault();
      if (k === "y") return onAction("redo"), e.preventDefault();
      const clip = SKETCH_CLIPBOARD[k];
      if (clip && !e.shiftKey && context() === "sketch" && !pageHasSelection()) {
        // Ctrl+V keeps its default: that default is the engine's paste event,
        // the one way to the system clipboard's text with no permission
        // prompt (sketch/sketchClip.ts installSketchPaste), so a sketch
        // copied in another window can land here.
        if (onAction(clip) !== false && clip !== "sketch-paste") e.preventDefault();
        return;
      }
      // file shortcuts (Ctrl+S/N/O/E) are handled centrally in main.ts
      return;
    }

    if (e.key === "Escape") return onAction("escape");

    // normalizeKey (shared with the rebind capture, so a key the settings panel
    // recorded is the same key this looks up) drops the shift flag on symbols
    // like "?" that only exist shifted.
    const { key, shift } = normalizeKey(e);
    const action = resolveShortcut(key, shift, context());
    if (action) {
      // Stop the keystroke from also landing in any input a tool focuses in
      // response (e.g. Press/Pull's dimension box) — otherwise "q" types into it.
      // Calling it after onAction is still in time: both run inside this keydown.
      if (onAction(action) !== false) e.preventDefault();
    }
  });
}
