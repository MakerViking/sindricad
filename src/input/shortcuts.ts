// Single source of truth for keyboard shortcuts. keymap.ts dispatches from this
// table, commands.ts reads its hint column, and the `?` HUD renders it — so the
// three surfaces can never disagree again (they did: M/T were emitted but never
// dispatched, the palette advertised Fit on "F" while F ran Fillet, and the
// ribbon promised sketch Offset on "O" with no binding behind it).
//
// Every entry is REBINDABLE. SHORTCUTS below holds the DEFAULTS; a persisted
// per-entry override map sits on top and `bindingOf` is the only way to ask
// what a key actually is today — which is what keeps those three surfaces
// agreeing after a user has re-keyed half the app. src/ui/shortcutSettings.ts
// is the editor.

import { t } from "../i18n";
import { esc } from "../ui/escape";

/** A live key binding. `key` is normalized lowercase ("b", "home", "f6", "?"). */
export interface Binding {
  key: string;
  shift: boolean;
}

export interface Shortcut {
  // Stable identity for the persisted override map. Deliberately NOT derived
  // from the key or the action: changing a default key in a release must not
  // orphan a user's rebinding of that entry, and one action can legitimately
  // appear several times (Extrude in both contexts, Fit on two keys).
  id: string;
  // Default key, normalized lowercase, or null for an entry that ships with no
  // key at all: it still has a row in the settings panel, so a user can give it
  // one, but nothing fires until they do.
  key: string | null;
  shift?: boolean;
  action: string; // action id fed to main's handleAction (or a special-cased id)
  context: "model" | "sketch" | "global";
  label: string;
}

export const SHORTCUTS: Shortcut[] = [
  // --- model context ---
  // No default key. S was Sketch until GH #77: S is the command palette now, as
  // in the mainstream MCAD tools, and a sketch is still one click (the ribbon),
  // one search (S, then "sk"), or one key with a tool armed (L/C/R/A/P below).
  { id: "m.sketch", key: null, action: "sketch", context: "model", label: t("tool.sketch") },
  { id: "m.extrude", key: "e", action: "extrude", context: "model", label: t("tool.extrude") },
  { id: "m.presspull", key: "q", action: "presspull", context: "model", label: t("tool.presspull") },
  { id: "m.fillet", key: "f", action: "fillet", context: "model", label: t("tool.fillet") },
  { id: "m.chamfer", key: "b", action: "chamfer", context: "model", label: t("shortcut.m.chamfer") },
  { id: "m.thread", key: "t", action: "thread", context: "model", label: t("tool.thread") },
  { id: "m.move", key: "m", action: "move", context: "model", label: t("tool.move") },
  { id: "m.measure", key: "i", action: "measure", context: "model", label: t("tool.measure") },
  { id: "m.split", key: "k", action: "split", context: "model", label: t("tool.split") },
  { id: "m.combine", key: "j", action: "combine", context: "model", label: t("shortcut.m.combine") },
  { id: "m.cleanup", key: "u", action: "clean-up", context: "model", label: t("tool.cleanUp") },
  { id: "m.offsetplane", key: "o", action: "offset-plane", context: "model", label: t("tool.offsetPlane") },
  { id: "m.hide", key: "h", action: "hide-selected", context: "model", label: t("shortcut.m.hide") },
  { id: "m.showall", key: "h", shift: true, action: "show-all-bodies", context: "model", label: t("shortcut.m.showall") },
  { id: "m.selfaces", key: "1", action: "selmode-faces", context: "model", label: t("shortcut.m.selfaces") },
  { id: "m.selbodies", key: "2", action: "selmode-bodies", context: "model", label: t("shortcut.m.selbodies") },
  // --- sketch context ---
  // Select had S until GH #77 gave S to the command palette. Field report
  // c9db7ec2 had no way back to it but Escape; what fixed that report is the
  // pinned Select button on the sketch ribbon, and Escape always lands on Select
  // (in-progress shape, then selection, then tool). The row stays so a user can
  // bind a key of their own.
  { id: "s.select", key: null, action: "select", context: "sketch", label: t("tool.select") },
  { id: "s.line", key: "l", action: "line", context: "sketch", label: t("tool.line") },
  { id: "s.circle", key: "c", action: "circle", context: "sketch", label: t("tool.circle") },
  { id: "s.rectangle", key: "r", action: "rectangle", context: "sketch", label: t("tool.rectangle") },
  { id: "s.arc", key: "a", action: "arc", context: "sketch", label: t("tool.arc") },
  { id: "s.dimension", key: "d", action: "dimension", context: "sketch", label: t("tool.dimension") },
  { id: "s.trim", key: "t", action: "trim", context: "sketch", label: t("tool.trim") },
  { id: "s.offset", key: "o", action: "offset", context: "sketch", label: t("tool.offset") },
  { id: "s.fillet", key: "f", action: "fillet-sketch", context: "sketch", label: t("shortcut.s.fillet") },
  { id: "s.project", key: "p", action: "project", context: "sketch", label: t("tool.project") },
  // G = "grow": widen the selection to whole connected chains. The gesture for
  // this is double-clicking an entity; this row is how anyone finds out it
  // exists (field report #15).
  { id: "s.chain", key: "g", action: "select-chain", context: "sketch", label: t("shortcut.s.chain") },
  // X flips the selection between construction and normal geometry (report
  // 2fc27cf1), the key mainstream MCAD uses for it. Free in both contexts.
  { id: "s.construction", key: "x", action: "toggle-construction", context: "sketch", label: t("shortcut.s.construction") },
  // H / V: a dimension from the origin for the selected points, lines or
  // circles, as FreeCAD testers expect. H is the horizontal distance (from the
  // vertical axis), V the vertical one. Model-context H (Hide) never fires in a
  // sketch: the two contexts are exclusive (contextsCollide).
  { id: "s.originDimH", key: "h", action: "origin-dim-h", context: "sketch", label: t("shortcut.s.originDimH") },
  { id: "s.originDimV", key: "v", action: "origin-dim-v", context: "sketch", label: t("shortcut.s.originDimV") },
  // finish-and-go: E/Q inside a sketch commit it and start the 3D tool
  // (handleAction already finishes an active sketch before any 3D command)
  { id: "s.extrude", key: "e", action: "extrude", context: "sketch", label: t("shortcut.s.extrude") },
  { id: "s.presspull", key: "q", action: "presspull", context: "sketch", label: t("shortcut.s.presspull") },
  // sketch-start conveniences from model mode (L/C/R/A/P start a sketch with that tool)
  { id: "m.line", key: "l", action: "line", context: "model", label: t("shortcut.m.line") },
  { id: "m.circle", key: "c", action: "circle", context: "model", label: t("shortcut.m.circle") },
  { id: "m.rectangle", key: "r", action: "rectangle", context: "model", label: t("shortcut.m.rectangle") },
  { id: "m.arc", key: "a", action: "arc", context: "model", label: t("shortcut.m.arc") },
  { id: "m.project", key: "p", action: "project", context: "model", label: t("shortcut.m.project") },
  // --- global ---
  // GH #77: S searches every command, in a model and in a sketch. Global so the
  // key means one thing everywhere; tools that use S while they run (Symmetric
  // in Extrude and Thicken) take it first in their capture-phase handlers.
  { id: "g.palette", key: "s", action: "command-palette", context: "global", label: t("shortcut.g.palette") },
  { id: "g.fit", key: "home", action: "fit", context: "global", label: t("shortcut.g.fit") },
  { id: "g.fit2", key: "f6", action: "fit", context: "global", label: t("shortcut.g.fit2") },
  { id: "g.help", key: "?", action: "shortcut-help", context: "global", label: t("shortcut.g.help") },
  // The arrows turn the view a fixed step (cameras.VIEW_STEP, 15 degrees), each
  // the way a drag in that direction would. The ViewCube's edges and corners are
  // 45 degree targets, which a tester found too coarse to work with.
  { id: "g.viewLeft", key: "arrowleft", action: "view-step-left", context: "global", label: t("shortcut.g.viewLeft") },
  { id: "g.viewRight", key: "arrowright", action: "view-step-right", context: "global", label: t("shortcut.g.viewRight") },
  { id: "g.viewUp", key: "arrowup", action: "view-step-up", context: "global", label: t("shortcut.g.viewUp") },
  { id: "g.viewDown", key: "arrowdown", action: "view-step-down", context: "global", label: t("shortcut.g.viewDown") },
];

export const CONTEXT_LABELS: Record<Shortcut["context"], string> = {
  model: t("shortcut.context.model"),
  sketch: t("shortcut.context.sketch"),
  global: t("shortcut.context.global"),
};

function byId(id: string): Shortcut | undefined {
  return SHORTCUTS.find((s) => s.id === id);
}

// --- persisted overrides ---------------------------------------------------

const OVERRIDES_STORE = "sindricad.shortcuts.v1";

/** entry id → binding, or null for "deliberately unbound". An id ABSENT from
 *  the map is not overridden and follows the default, which is why every read
 *  goes through hasOwnProperty rather than a truthiness test — a stored null
 *  must not fall back to the default it was clearing. */
type OverrideMap = Record<string, Binding | null>;

let overrides: OverrideMap | null = null;

/** Loaded on first use, not at import: a persisted map is user data of unknown
 *  vintage, and a tolerant load that runs lazily also lets a headless host
 *  (tests, the node build) touch this module without a localStorage at all. */
function ov(): OverrideMap {
  if (!overrides) overrides = loadOverrides();
  return overrides;
}

function loadOverrides(): OverrideMap {
  const out: OverrideMap = {};
  try {
    const raw = localStorage.getItem(OVERRIDES_STORE);
    if (!raw) return out;
    const saved = JSON.parse(raw) as { overrides?: Record<string, unknown> };
    const map = saved?.overrides;
    if (!map || typeof map !== "object") return out;
    // Copy entry by entry against the CURRENT table: an id we no longer ship
    // (a renamed or dropped tool) is discarded rather than kept as a binding
    // nothing can ever resolve, and a malformed value falls back to the
    // default instead of leaving `.key` undefined in the resolve loop.
    for (const s of SHORTCUTS) {
      if (!Object.prototype.hasOwnProperty.call(map, s.id)) continue;
      const v = map[s.id];
      if (v === null) {
        out[s.id] = null;
      } else if (v && typeof v === "object" && typeof (v as Binding).key === "string" && (v as Binding).key) {
        out[s.id] = { key: (v as Binding).key.toLowerCase(), shift: !!(v as Binding).shift };
      }
    }
  } catch {
    /* unreadable or unparseable — ship the defaults rather than nothing */
  }
  return out;
}

function persist() {
  try {
    localStorage.setItem(OVERRIDES_STORE, JSON.stringify({ version: 1, overrides: ov() }));
  } catch {
    /* ignore (private mode, quota) — the live map still holds for this session */
  }
}

/** What this entry is bound to right now, or null if the user cleared it. */
export function bindingOf(s: Shortcut): Binding | null {
  const map = ov();
  if (Object.prototype.hasOwnProperty.call(map, s.id)) return map[s.id] ?? null;
  return s.key === null ? null : { key: s.key, shift: !!s.shift };
}

export function isShortcutOverridden(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(ov(), id);
}

/** Two contexts collide when ONE keystroke could reach both entries: "global"
 *  is live everywhere, while model and sketch are mutually exclusive. That
 *  exclusivity is load-bearing, not an oversight — the defaults deliberately
 *  bind E to Extrude in both, and L/C/R/A/P twice over. */
function contextsCollide(a: Shortcut["context"], b: Shortcut["context"]): boolean {
  return a === b || a === "global" || b === "global";
}

/** The entry `binding` would clash with if `id` took it, or null if it's free. */
export function findConflict(id: string, binding: Binding): Shortcut | null {
  const target = byId(id);
  if (!target) return null;
  for (const s of SHORTCUTS) {
    if (s.id === id) continue;
    if (!contextsCollide(s.context, target.context)) continue;
    const cur = bindingOf(s);
    if (cur && cur.key === binding.key && cur.shift === binding.shift) return s;
  }
  return null;
}

export type RebindResult = { ok: true } | { ok: false; conflict: Shortcut };

/**
 * Rebind an entry, or pass null to clear it.
 *
 * CONFLICT POLICY: REFUSE, never displace. Handing the key to the newcomer and
 * silently unbinding the incumbent makes a tool vanish from the keyboard with
 * no trace, and the field report that follows is "chamfer stopped working" —
 * a bug report about the wrong feature. Refusing keeps the table describable:
 * whatever the HUD shows is what the keyboard does.
 *
 * Clearing is the escape hatch that a refuse-only policy otherwise takes away.
 * Swapping two keys is clear-one, rebind, rebind — three steps, but no step
 * ever leaves a binding the user didn't ask for.
 */
export function rebindShortcut(id: string, binding: Binding | null): RebindResult {
  const target = byId(id);
  if (!target) throw new Error(`rebindShortcut: unknown shortcut id ${id}`);
  if (!binding) {
    setOverride(target, null);
    return { ok: true };
  }
  const norm: Binding = { key: binding.key.toLowerCase(), shift: !!binding.shift };
  const conflict = findConflict(id, norm);
  if (conflict) return { ok: false, conflict };
  setOverride(target, norm);
  return { ok: true };
}

function setOverride(s: Shortcut, b: Binding | null) {
  const map = ov();
  // Binding an entry back to its own default is not an override. Dropping the
  // record keeps the stored map to what the user actually changed, and lets a
  // future change of that default still reach them.
  // Clearing an entry that ships unbound is the same thing, for the same reason.
  if (b ? b.key === s.key && b.shift === !!s.shift : s.key === null) delete map[s.id];
  else map[s.id] = b;
  persist();
}

export function resetShortcut(id: string) {
  delete ov()[id];
  persist();
}

export function resetAllShortcuts() {
  overrides = {};
  persist();
}

const ARROW_GLYPHS: Record<string, string> = { arrowleft: "←", arrowright: "→", arrowup: "↑", arrowdown: "↓" };

/** "Shift+H", "Home", "F6", "←" — the one place a binding turns into display text. */
export function formatBinding(b: Binding): string {
  const k = ARROW_GLYPHS[b.key] ?? (b.key.length === 1 ? b.key.toUpperCase() : b.key.charAt(0).toUpperCase() + b.key.slice(1));
  return b.shift ? `Shift+${k}` : k;
}

/** first key hint for an action ("Shift+H", "Home"), for menus/palette. */
export function keyHint(action: string): string | undefined {
  for (const s of SHORTCUTS) {
    if (s.action !== action) continue;
    const b = bindingOf(s);
    if (b) return formatBinding(b); // skip an entry the user cleared
  }
  return undefined;
}

/**
 * A keydown as a binding — shared by the dispatcher and the rebind capture so
 * the two can never disagree about what a keystroke "is".
 *
 * A symbol that only exists WITH shift ("?", "!", "/") arrives as that symbol
 * with shiftKey set; recording the flag as well would make the binding
 * unmatchable, because matching it requires pressing a shift that has already
 * been spent producing the character. Letters and digits are unaffected —
 * they have a distinct unshifted form (and Shift+1 arrives as "!", not "1").
 */
export function normalizeKey(e: { key: string; shiftKey: boolean }): Binding {
  const caseless = e.key.length === 1 && e.key.toLowerCase() === e.key.toUpperCase();
  return { key: e.key.toLowerCase(), shift: e.shiftKey && !caseless };
}

/** Resolve a keydown to an action for the current context (sketch keys win
 *  while sketching; model keys otherwise; global always). */
export function resolveShortcut(
  key: string,
  shift: boolean,
  context: "model" | "sketch",
): string | null {
  const k = key.toLowerCase();
  for (const s of SHORTCUTS) {
    if (s.context !== "global" && s.context !== context) continue;
    const b = bindingOf(s);
    if (b && b.key === k && b.shift === shift) return s.action;
  }
  return null;
}

// --- the `?` cheat-sheet HUD: auto-generated, dismissed by any key/click ---
let hud: HTMLDivElement | null = null;

interface SheetGroup {
  name: string;
  i18n?: string; // data-i18n key for a heading that is not a context label
  rows: { key: string; label: string }[];
}

/**
 * What the HUD and the printed sheet both show: the LIVE bindings, so a
 * rebound key is right here too rather than only in the settings panel, and a
 * cleared entry drops out entirely. One function so the screen and the paper
 * can never list different keys.
 */
export function shortcutSheet(): SheetGroup[] {
  const rows = (ctx: Shortcut["context"]) =>
    SHORTCUTS.filter((s) => s.context === ctx).flatMap((s) => {
      const b = bindingOf(s);
      return b ? [{ key: formatBinding(b), label: s.label }] : [];
    });
  const always = [
    ["Ctrl+K", t("shortcut.hud.palette")], // the fixed twin of g.palette's S
    ["Ctrl+Z / Ctrl+Y", t("shortcut.hud.undoRedo")],
    ["Ctrl+C / Ctrl+X / Ctrl+V", t("shortcut.hud.sketchClipboard")],
    ["Ctrl+S / Ctrl+Shift+S", t("shortcut.hud.saveSaveAs")],
    ["Ctrl+N / Ctrl+O / Ctrl+E", t("shortcut.hud.newOpenExport")],
    ["Del", t("shortcut.hud.deleteFaceFeature")],
    ["Esc", t("shortcut.hud.cancelClear")],
  ];
  return [
    { name: CONTEXT_LABELS.model, rows: rows("model") },
    { name: CONTEXT_LABELS.sketch, rows: rows("sketch") },
    { name: CONTEXT_LABELS.global, rows: rows("global") },
    { name: t("shortcut.hud.always"), i18n: "shortcut.hud.always", rows: always.map(([key, label]) => ({ key: key!, label: label! })) },
  ];
}

function groupsHtml(prefix: string): string {
  return shortcutSheet()
    .map(
      (g) =>
        `<div class="${prefix}-group"><h4${g.i18n ? ` data-i18n="${g.i18n}"` : ""}>${esc(g.name)}</h4>` +
        g.rows.map((r) => `<div class="${prefix}-row"><kbd>${esc(r.key)}</kbd><span>${esc(r.label)}</span></div>`).join("") +
        `</div>`,
    )
    .join("");
}

export function toggleShortcutHUD() {
  if (hud) {
    hud.remove();
    hud = null;
    return;
  }
  hud = document.createElement("div");
  hud.className = "shortcut-hud";
  const card = document.createElement("div");
  card.className = "shortcut-hud-card";
  card.innerHTML =
    `<div class="shortcut-hud-title" data-i18n="shortcut.hud.title">${esc(t("shortcut.hud.title"))}</div>` +
    groupsHtml("shortcut-hud") +
    // The panel is the only way to discover that any of this is changeable, and
    // this HUD is where someone is already looking at the keys.
    `<div class="shortcut-hud-foot"><span data-i18n="shortcut.hud.foot">${esc(t("shortcut.hud.foot"))}</span>` +
    `<button type="button" class="shortcut-hud-print" data-i18n="shortcut.hud.print">${esc(t("shortcut.hud.print"))}</button></div>`;
  hud.appendChild(card);
  document.body.appendChild(hud);
  const dismiss = () => {
    hud?.remove();
    hud = null;
    window.removeEventListener("keydown", onAny, true);
    window.removeEventListener("pointerdown", onAny, true);
  };
  const onAny = (e: Event) => {
    // The Print button is the one thing in here that is not "close": let its
    // press through so the click lands, and the click closes the HUD itself.
    if (e.type === "pointerdown" && (e.target as Element | null)?.closest?.(".shortcut-hud-print")) return;
    // ...and a press on the list's own scrollbar is scrolling it, not closing it.
    if (e.type === "pointerdown" && e.target === card
      && (e as PointerEvent).clientX >= card.getBoundingClientRect().left + card.clientLeft + card.clientWidth) return;
    e.preventDefault();
    e.stopPropagation();
    dismiss();
  };
  card.querySelector<HTMLButtonElement>(".shortcut-hud-print")!.addEventListener("click", () => {
    dismiss();
    printShortcutSheet();
  });
  // defer so the `?` keydown that opened it doesn't instantly close it
  setTimeout(() => {
    window.addEventListener("keydown", onAny, true);
    window.addEventListener("pointerdown", onAny, true);
  }, 0);
}

// --- the printed sheet -------------------------------------------------------
// Printed from the app's own window: the sheet is added to <body>, a class on
// <body> makes the print stylesheet hide everything else, and both come off
// again after printing. window.print() is the one print call that works in
// every Tauri webview (WebView2, WebKitGTK and, through wry, WKWebView).

const PRINTING = "printing-shortcuts";

function removeSheet() {
  document.querySelectorAll(".shortcut-print-sheet").forEach((n) => n.remove());
  document.body.classList.remove(PRINTING);
  document.documentElement.classList.remove(PRINTING);
}

/** Build the black-on-white sheet of the live keys. Exported for tests. */
export function buildShortcutPrintSheet(): HTMLDivElement {
  const sheet = document.createElement("div");
  sheet.className = "shortcut-print-sheet";
  sheet.innerHTML =
    `<h1>${esc(t("shortcut.hud.printTitle"))}</h1>` +
    `<div class="shortcut-print-groups">${groupsHtml("shortcut-print")}</div>` +
    `<p class="shortcut-print-note">${esc(t("shortcut.hud.printNote"))}</p>`;
  return sheet;
}

export function printShortcutSheet() {
  removeSheet(); // a sheet left behind by a print that never reported back
  document.body.appendChild(buildShortcutPrintSheet());
  document.body.classList.add(PRINTING);
  document.documentElement.classList.add(PRINTING); // the page margins are <html>'s
  window.addEventListener("afterprint", removeSheet, { once: true });
  try {
    window.print();
  } catch {
    removeSheet();
  }
}
