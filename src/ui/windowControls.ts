// The window buttons SindriCAD draws for itself.
//
// The window is undecorated (`"decorations": false` in tauri.conf.json), so the
// OS contributes no title bar: #titlebar IS the title bar. That was the point —
// the KDE decoration was a second ~65px strip sitting above a row that already
// showed the brand, the menus and the document name, and its height belongs to
// the window manager, so the only way to reclaim it was to stop asking for it.
//
// What we take on in exchange, and where each half lives:
//   - DRAGGING and double-click-to-maximize: Tauri's own drag.js, driven by the
//     `data-tauri-drag-region` attributes in index.html. Nothing here.
//   - MINIMIZE / MAXIMIZE / CLOSE: the buttons below.
//   - RESIZING: `mountResizeEdges`, and it is NOT optional on Linux. tao's
//     Linux backend implements set_decorations as a bare
//     `gtk_window_set_decorated(false)` (platform_impl/linux/event_loop.rs), and
//     Tauri ships no resize script of its own, so GTK's client-side resize
//     border goes away with the titlebar and the window becomes immovably sized.
//     (tauri-runtime-wry does attach a GTK press handler of its own to the
//     webview, undecorated_resizing.rs, over the window's outer 5px. The strips
//     overlap it and reach further into the corners; see pressIsFresh.)
//     Tauri 2 handles this natively on Windows and NSWindow does on macOS, hence
//     the platform gate.
//
// Every command here needs a capability that `core:default` does NOT grant —
// see src-tauri/capabilities/default.json. `core:window:default` covers only
// read-only introspection plus internal-toggle-maximize; without the explicit
// allow-minimize / allow-toggle-maximize / allow-close / allow-start-dragging /
// allow-start-resize-dragging the buttons fail silently, which is the failure
// mode to remember if this ever "does nothing".
import { getCurrentWindow } from "@tauri-apps/api/window";

import { icon } from "./icons";
import { t } from "../i18n";

/** Running inside Tauri? The browser harnesses load the same bundle and must not
 *  grow three buttons that cannot work. Same probe as io/recovery.ts. */
const isTauri = () => "__TAURI_INTERNALS__" in window;

/** The eight directions, as the CSS class suffix and the value
 *  `startResizeDragging` expects. */
const EDGES = [
  ["n", "North"], ["s", "South"], ["e", "East"], ["w", "West"],
  ["ne", "NorthEast"], ["nw", "NorthWest"], ["se", "SouthEast"], ["sw", "SouthWest"],
] as const;

/** How old a press may be, by the time this page gets to handle it, and still
 *  start a resize drag. See pressIsFresh. */
export const STALE_PRESS_MS = 100;

/** Is this press recent enough to hand to the window manager as a drag?
 *
 *  `startResizeDragging` does not carry the press. tao answers it with
 *  `gtk_window_begin_resize_drag(edge, button 1, <pointer now>, GDK_CURRENT_TIME)`
 *  once the request has crossed the IPC, so the window manager is told "button
 *  1 is down, resize" whether or not it still is. A press this page handles
 *  late (the main thread was busy drawing, which is exactly what a window
 *  resize keeps it doing) may already have been released, and a window manager
 *  that believes the button is down keeps the window glued to the pointer,
 *  taking every click, until the next press and release: from the user's side,
 *  the app is frozen in the middle of a resize (field report TA 0f5c7eb7, an
 *  Nvidia machine on WebKitGTK; the mechanism is inferred, not seen).
 *
 *  This is a MITIGATION, not a fix: it only drops presses that are already
 *  old when the page handles them. A press handled promptly still sends the
 *  request, and a quick click can be released while that request is crossing
 *  the IPC, so the race stays open, only narrower. Closing it means not using
 *  the IPC path for the edges at all (start the drag in Rust from the real GTK
 *  press, as undecorated_resizing does), which needs a real window manager to
 *  verify.
 *
 *  Skipping a stale press costs a second try at most: Tauri's own GTK handler
 *  (tauri-runtime-wry's undecorated_resizing) already starts a drag for a press
 *  in the window's outer 5px, synchronously and with the press's real time, so
 *  these strips matter most in the parts of the corners it does not cover.
 *
 *  `timeStamp` and `performance.now()` share the page's time origin, but
 *  WebKitGTK derives a press's timestamp from the X server's or compositor's
 *  own event time, a 32-bit millisecond count that wraps every 49.7 days of
 *  uptime. An age that makes no sense (in the future, longer than any real
 *  stall, or not a number) is not evidence of anything, so it counts as fresh:
 *  the old behaviour, never a strip that stops working. */
export function pressIsFresh(timeStamp: number, now: number): boolean {
  const age = now - timeStamp;
  if (!Number.isFinite(age) || age < 0 || age > UNKNOWN_CLOCK_MS) return true;
  return age <= STALE_PRESS_MS;
}

/** Past this, a press's age says more about the clocks than about the press. */
const UNKNOWN_CLOCK_MS = 10_000;

/** Invisible grab strips around the window, one per direction. */
function mountResizeEdges(host: HTMLElement) {
  const win = getCurrentWindow();
  for (const [dir, direction] of EDGES) {
    const grip = document.createElement("div");
    grip.className = `resize-edge resize-${dir}`;
    // pointerdown, not mousedown: the drag has to start before any click
    // completes, and preventDefault stops the press also landing on whatever
    // sits under the strip (the ribbon's top row runs right up to it).
    grip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      if (!pressIsFresh(e.timeStamp, performance.now())) return; // see pressIsFresh
      void win.startResizeDragging(direction);
    });
    host.appendChild(grip);
  }
}

/**
 * Append minimize / maximize / close to the title bar, and the resize edges to
 * the document. No-op outside Tauri.
 */
export function mountWindowControls(titlebar: HTMLElement) {
  if (!isTauri()) return;
  const win = getCurrentWindow();

  const group = document.createElement("div");
  group.className = "window-controls";

  const btn = (name: "minimize" | "maximize" | "close", labelKey: string, onClick: () => void) => {
    const label = t(labelKey);
    const b = document.createElement("button");
    b.className = `win-btn win-${name}`;
    b.type = "button";
    // Icon-only, so it carries its own accessible name — icon() marks the glyph
    // aria-hidden precisely because the label belongs to the control.
    b.setAttribute("aria-label", label);
    b.title = label;
    b.dataset.i18nTitle = labelKey;
    b.innerHTML = icon(name);
    b.addEventListener("click", onClick);
    group.appendChild(b);
    return b;
  };

  btn("minimize", "common.minimize", () => void win.minimize());
  const maxBtn = btn("maximize", "common.maximize", () => void win.toggleMaximize());
  btn("close", "common.close", () => void win.close());

  // Keep the middle button honest about what it will do. Driven off the window's
  // own resize event rather than off our click, so a maximize from the WM — a
  // double-click on the bar, a keyboard shortcut, tiling — updates it too.
  //
  // That event fires for every step of a window being dragged to a new size,
  // dozens a second, and each asked the shell over IPC whether the window was
  // maximized and rebuilt the icon (TA 0f5c7eb7). Now one question is in flight
  // at a time (steps that land meanwhile are answered by one more question when
  // it returns), and the button is only rewritten when the answer changes.
  let shown: boolean | null = null;
  let asking = false;
  let askAgain = false;
  const syncMaxIcon = async () => {
    if (asking) {
      askAgain = true;
      return;
    }
    asking = true;
    try {
      do {
        askAgain = false;
        const max = await win.isMaximized();
        if (max === shown) continue;
        shown = max;
        maxBtn.innerHTML = icon(max ? "restore" : "maximize");
        const labelKey = max ? "common.restore" : "common.maximize";
        const label = t(labelKey);
        maxBtn.setAttribute("aria-label", label);
        maxBtn.title = label;
        maxBtn.dataset.i18nTitle = labelKey;
      } while (askAgain);
    } catch {
      // a shell that cannot answer leaves the icon as it was
    } finally {
      asking = false;
    }
  };
  void syncMaxIcon();
  void win.onResized(() => void syncMaxIcon());

  titlebar.appendChild(group);

  // Windows resizes undecorated windows natively (Tauri 2), and macOS never lost
  // the ability; only Linux needs the strips. Adding them everywhere would put a
  // second, competing handler over the platform's own.
  if (navigator.userAgent.includes("Linux")) mountResizeEdges(document.body);
}
