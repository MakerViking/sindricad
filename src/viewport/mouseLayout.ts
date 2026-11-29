// What the middle mouse button does (GitHub #76). Two layouts, both common in
// CAD programs, and people who learned one find the other backwards:
//
//   "middleOrbits" (the default): middle-drag orbits, Shift+middle-drag pans.
//   "middlePans":                 middle-drag pans, Shift+middle-drag orbits.
//
// Right-drag pans and the wheel zooms in both. Alt+left-drag mirrors the middle
// button in both, so it follows whichever layout is picked.
//
// A leaf module on purpose: cameras.ts imports the type, the viewport loads and
// saves it, and the View menu lists the choices, and none of them should have to
// import each other for it.

export type MouseLayout = "middleOrbits" | "middlePans";

export const MOUSE_LAYOUTS = ["middleOrbits", "middlePans"] as const;

const KEY = "sindricad.mouseLayout";

export function loadMouseLayout(): MouseLayout {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null;
    // Validate rather than cast: an unknown value would put the middle button in
    // a layout no branch handles.
    if (raw && (MOUSE_LAYOUTS as readonly string[]).includes(raw)) return raw as MouseLayout;
  } catch {
    /* ignore */
  }
  return "middleOrbits";
}

export function saveMouseLayout(layout: MouseLayout) {
  try {
    localStorage.setItem(KEY, layout);
  } catch {
    /* ignore */
  }
}
