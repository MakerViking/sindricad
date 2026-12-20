// View ▸ Print colours: show every body in its print (palette) colour on the
// default plastic, hiding appearances, to check what the printer will get.
// A view preference, not part of any document, so it lives in localStorage.

const KEY = "sindri.printColorsView";

export function printColorsView(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

export function setPrintColorsView(on: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (on) localStorage.setItem(KEY, "1");
    else localStorage.removeItem(KEY);
  } catch {
    // best-effort preference
  }
}
