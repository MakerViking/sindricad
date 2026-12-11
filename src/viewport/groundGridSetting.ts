// View > Ground Grid: whether the world grid under the model is drawn. On by
// default. Doug asked to "turn off the background grid" for a presentation
// image; File > Save Image leaves it out regardless, this is for the live view.
// Persisted like the other view settings (mouseLayout.ts). A leaf module so the
// viewport and the View menu can both read it without importing each other.

const KEY = "sindricad.groundGrid";

export function loadGroundGrid(): boolean {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null;
    return raw !== "off";
  } catch {
    return true;
  }
}

export function saveGroundGrid(on: boolean) {
  try {
    localStorage.setItem(KEY, on ? "on" : "off");
  } catch {
    /* ignore */
  }
}
