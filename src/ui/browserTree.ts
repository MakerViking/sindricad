// Left browser, MCAD-style: object-oriented, collapsible folders rather than
// a flat feature list. Origin (the three base planes — click to start a sketch
// on one), Sketches (all sketch features grouped together), and Bodies (shown
// when the document produces a solid). The chronological operations
// (extrude/fillet/...) live in the bottom Timeline, as in mainstream MCAD.

import type { DocumentStore } from "../document/store";
import { sketchLabel } from "../document/sketchLabel";
import type { Plane3 } from "../types";
import { contextMenu, type CtxItem } from "./menu";
import { icon, type IconName } from "./icons";
import { esc } from "./escape";
import { t, localeTag } from "../i18n";
import { isImeComposing } from "./focus";
import { toolheadName } from "../print/printerClient";

/** Palette → menu items for assigning a body's color slot. Shared by the
 *  browser-tree row menu and the viewport's right-click body menu so the two
 *  surfaces can't drift (swatch chips, current slot disabled). */
export function bodyColorMenuItems(
  store: DocumentStore,
  bodyId: string,
  /** Runs after the colour is set. Both menus pass a body DESELECT here: the
   *  selection paint covers the whole body, so the colour just picked stayed
   *  hidden under it (reported 2026-12-19: "it doesn't turn the color until we
   *  point at each surface"). */
  onAssigned?: (bodyId: string) => void,
): CtxItem[] {
  const slot = store.bodyColorSlot(bodyId);
  const assign = (next: number | null) => {
    store.setBodyColorSlot(bodyId, next);
    onAssigned?.(bodyId);
  };
  return [
    ...store.colorPalette.map((s, i) => ({
      label: s.name,
      swatch: s.color,
      disabled: slot === i,
      onClick: () => assign(i),
    })),
    { label: t("common.none"), disabled: slot == null, onClick: () => assign(null) },
  ];
}

/** One node of an imported assembly tree, as the browser renders it. */
interface AsmGroup {
  key: string; // namespaced collapse key, "n:<featureId>/<nodeIndex>"
  label: string;
  children: AsmGroup[];
  bodies: { id: string; name: string }[];
  total: number; // bodies at or below this node — what the count badge shows
}

/** Every body id at or below `g`. */
function collectBodyIds(g: AsmGroup, out: string[] = []): string[] {
  for (const b of g.bodies) out.push(b.id);
  for (const c of g.children) collectBodyIds(c, out);
  return out;
}

/** Shape imported-assembly bodies into the tree the browser renders.
 *
 *  Pure on purpose — this is the part with real logic (chain walking, sibling
 *  identity, malformed manifests), so it is unit-tested directly rather than
 *  through the DOM. Returns null when no body belongs to an assembly, which is
 *  every document without one; the caller then renders the flat list unchanged.
 *
 *  A body whose `nodeRef` does not resolve goes to `loose` rather than being
 *  dropped: a body missing from the browser is invisible AND unselectable, which
 *  is far worse than one shown at the top level.
 */
export function buildAssemblyGroups(
  bodies: readonly { id: string; name: string; nodeRef?: string }[],
  trees: ReadonlyMap<string, readonly { name: string; parent: number | null }[]>,
): {
  roots: AsmGroup[];
  loose: { id: string; name: string }[];
  ancestors: Map<string, string[]>;
} | null {
  if (!bodies.some((b) => b.nodeRef)) return null;

  const roots: AsmGroup[] = [];
  const byKey = new Map<string, AsmGroup>();
  const loose: { id: string; name: string }[] = [];
  const ancestors = new Map<string, string[]>();

  for (const b of bodies) {
    const slash = b.nodeRef ? b.nodeRef.lastIndexOf("/") : -1;
    const featureId = slash > 0 ? b.nodeRef!.slice(0, slash) : "";
    const nodes = featureId ? trees.get(featureId) : undefined;
    const leafIndex = slash > 0 ? Number(b.nodeRef!.slice(slash + 1)) : NaN;
    if (!nodes || !Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= nodes.length) {
      loose.push({ id: b.id, name: b.name });
      continue;
    }
    // walk leaf -> root, guarding against a cyclic `parent` in a hand-edited file
    const chain: number[] = [];
    const seen = new Set<number>();
    for (let i: number | null = leafIndex; i !== null && i >= 0 && i < nodes.length && !seen.has(i); i = nodes[i]!.parent) {
      seen.add(i);
      chain.unshift(i);
    }
    let siblings = roots;
    let group: AsmGroup | undefined;
    const chainKeys: string[] = [];
    for (const index of chain) {
      const key = `n:${featureId}/${index}`;
      let next = byKey.get(key);
      if (!next) {
        next = { key, label: nodes[index]!.name || t("browser.unnamedPart"), children: [], bodies: [], total: 0 };
        byKey.set(key, next);
        siblings.push(next);
      }
      chainKeys.push(key);
      group = next;
      siblings = next.children;
    }
    if (!group) {
      loose.push({ id: b.id, name: b.name });
      continue;
    }
    group.bodies.push({ id: b.id, name: b.name });
    ancestors.set(b.id, chainKeys);
  }

  const total = (g: AsmGroup): number =>
    (g.total = g.bodies.length + g.children.reduce((n, c) => n + total(c), 0));
  for (const r of roots) total(r);
  return { roots, loose, ancestors };
}

/** Inline-edit a row's label: contentEditable, select-all, commit on Enter/blur,
 *  cancel on Esc. stopPropagation keeps typing from firing app shortcuts.
 *
 *  Module-level rather than a method so a test can drive the real handler
 *  against a stub element — the Enter/Escape rules below are the whole of it.
 *  Nothing here reads the tree. */
export function startInlineRename(
  labelEl: HTMLElement,
  current: string,
  commit: (name: string) => void,
) {
  labelEl.style.opacity = "";
  labelEl.setAttribute("contenteditable", "true");
  labelEl.textContent = current;
  labelEl.classList.add("renaming");
  labelEl.focus();
  const range = document.createRange();
  range.selectNodeContents(labelEl);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);

  let done = false;
  const finish = (save: boolean) => {
    if (done) return;
    done = true;
    labelEl.removeAttribute("contenteditable");
    labelEl.classList.remove("renaming");
    const name = (labelEl.textContent ?? "").trim();
    if (save && name && name !== current) commit(name);
    else labelEl.textContent = current; // a re-render will overwrite this anyway
  };
  labelEl.addEventListener("keydown", (e) => {
    e.stopPropagation(); // keep keystrokes out of the global keymap while editing
    // The first Enter of a Japanese conversion CONFIRMS the candidate, and the
    // first Escape CANCELS it — neither is aimed at the rename. Committing on
    // that Enter used to save a half-typed reading ("にほんg") as the name.
    // The IME swallows the key itself; a second, uncomposed press ends the edit.
    if (isImeComposing(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      finish(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      finish(false);
    }
  });
  labelEl.addEventListener("blur", () => finish(true));
}

/** How long a Find in Browser / Find in Timeline flash lasts; matches the
 *  `.find-flash` animation in styles.css. */
export const FIND_FLASH_MS = 1200;

/** The Bodies/Sketches folder-header eye icon, "with memory": a blunt
 *  show-all/hide-all (like a single assembly sub-group's own toggle) forgets
 *  which items were ALREADY hidden before the group-hide, so showing the
 *  group again shows everything. This decides, from the current per-id
 *  visibility and whatever was snapshotted last time the group was hidden,
 *  what to apply next and what snapshot to keep — pure, so it's testable
 *  without a DOM. */
export function groupVisibilityToggle(
  ids: string[],
  isVisible: (id: string) => boolean,
  snapshot: Map<string, boolean> | null,
): { next: Map<string, boolean>; snapshot: Map<string, boolean> | null } {
  if (ids.some(isVisible)) {
    // something is still visible: hide everything, remembering who already wasn't
    return {
      next: new Map(ids.map((id) => [id, false])),
      snapshot: new Map(ids.map((id) => [id, isVisible(id)])),
    };
  }
  // everything is hidden: restore exactly the state from before that hide
  return {
    next: new Map(ids.map((id) => [id, snapshot?.get(id) ?? true])),
    snapshot: null,
  };
}

/** A row click offered to a running tool first (see BrowserTree.pickHook). */
export type TreePick =
  | { kind: "body"; id: string; additive: boolean }
  | { kind: "origin"; plane: Plane3 }
  | { kind: "datum"; id: string };

export class BrowserTree {
  private el: HTMLElement;
  private selectedId: string | null = null;
  // Collapsed sections, by NAMESPACED key: "f:<folder name>" for the built-in
  // folders, "n:<featureId>/<nodeIndex>" for assembly-tree nodes. Namespacing is
  // not cosmetic — assembly node labels come from a STEP file, so two
  // subassemblies sharing a product name would otherwise collapse as one, and a
  // product named "Bodies" would collide with a built-in folder.
  private collapsed = new Set<string>();
  // Assembly nodes default to COLLAPSED: a 3,000-part import must not paint
  // 3,000 rows on arrival. A key is seeded into `collapsed` the first time it is
  // seen, so the user's own expand/collapse then persists.
  private seenNodes = new Set<string>();
  // body id → the assembly node keys enclosing it, so beginRename can open the
  // whole chain before looking for the row.
  private bodyAncestors = new Map<string, string[]>();
  private printerOnline: boolean | null = null; // last printer-sync outcome (null = unknown → grey dot)
  // The configured printer the palette watches, or null: with none set up the
  // palette shows no connection dot and no sync button, and nothing is probed.
  private printerId: string | null = null;
  // passive printer checks (F1): one-shot probe + a single 30s staleness poll,
  // armed once. render() fires on every doc edit, so an unguarded re-arm here
  // would probe the LAN per keystroke.
  private printerChecksArmed = false;
  private staleSlots = new Set<number>(); // palette slots that differ from the printer (render-only)
  private lastSig = ""; // skip redundant rebuilds (doc + build both fire)
  // per-render map of row id → start-inline-rename, for programmatic rename
  // (right-click a body in the viewport → Rename…). Rebuilt on every real render.
  private renameHooks = new Map<string, () => void>();
  // The row Find in Browser last revealed. Kept as state, not just a class on
  // the DOM node, because a build landing mid-flash rebuilds every row and
  // would silently drop a class set on the old one.
  private flashId: string | null = null;
  private flashTimer: number | null = null;
  // Top-level Bodies/Sketches folder-header eye toggle, "with memory": hiding
  // the group snapshots which items were already individually hidden, so the
  // next click restores EXACTLY that — not a blunt "show all" that forgets a
  // body the user had hidden before the group-hide. Transient (not persisted),
  // same as `collapsed` above: it only has to survive this browser session.
  private hiddenBodiesSnapshot: Map<string, boolean> | null = null;
  private hiddenSketchesSnapshot: Map<string, boolean> | null = null;

  onSelect: ((id: string) => void) | null = null;
  onEditSketch: ((id: string) => void) | null = null;
  onSketchOnPlane: ((plane: Plane3) => void) | null = null;
  onToggleSketch: ((id: string) => void) | null = null;
  isSketchVisible: ((id: string) => boolean) | null = null;
  // bulk set (the Sketches folder-header toggle) — unlike onToggleSketch, the
  // caller decides the full per-id map, since the Browser is the one holding
  // the "with memory" snapshot.
  onSetSketchesVisibility: ((vis: Map<string, boolean>) => void) | null = null;
  onToggleBody: ((id: string) => void) | null = null;
  isBodyVisible: ((id: string) => boolean) | null = null;
  // per-construction-plane show/hide (eye toggle), mirroring bodies.
  onTogglePlane: ((id: string) => void) | null = null;
  isPlaneVisible: ((id: string) => boolean) | null = null;
  // body multi-selection (for Move): click selects, Ctrl/Cmd-click adds.
  onSelectBody: ((id: string, additive: boolean) => void) | null = null;
  /** After the row's Color menu assigns a colour (see bodyColorMenuItems). */
  onBodyColored: ((id: string) => void) | null = null;
  isBodySelected: ((id: string) => boolean) | null = null;
  /** All selected body ids at once. Preferred over per-body `isBodySelected`,
   *  which the viewport backs with `getSelectedBodies().includes(id)` — a fresh
   *  array allocation plus a linear scan PER BODY, paid on every doc change and
   *  every build even when the signature guard then bails. */
  selectedBodyIds: (() => string[]) | null = null;
  // right-click a construction plane → open Split Body with it as the tool.
  onSplitWithPlane: ((id: string) => void) | null = null;
  /** A running tool that picks FROM the Browser (Split Body's two fields) owns
   *  row clicks while it is set: a body, origin-plane or datum row is offered
   *  to it first, and a `true` return consumes the click. Without this an
   *  origin row STARTS A SKETCH, which is what it does the rest of the time,
   *  and a datum row only selects the feature. The tool sets it when it starts
   *  and clears it when it ends; nothing else writes it. */
  pickHook: ((pick: TreePick) => boolean) | null = null;
  /** Why a plane, body or sketch must not be deleted right now (a tool or
   *  sketch is open and may be using it), or null. Display-only actions and
   *  renames never ask. */
  lockReason: () => string | null = () => null;
  /** Says a refusal from lockReason to the user. */
  onLocked: ((why: string) => void) | null = null;
  // rename / delete from the tree (context menu + double-click).
  onRenameSketch: ((id: string, name: string) => void) | null = null;
  onDeleteSketch: ((id: string) => void) | null = null;
  onRenamePlane: ((id: string, name: string) => void) | null = null;
  onDeletePlane: ((id: string) => void) | null = null;
  onRenameBody: ((id: string, name: string) => void) | null = null;
  onDeleteBody: ((id: string) => void) | null = null;
  /** Extra actions on a body row's menu (Export ▸, Isolate, Show all), supplied
   *  by the viewport's context menus so both places offer the same entries. */
  bodyMenu: ((id: string) => CtxItem[]) | null = null;
  /** Items a sketch row's right-click menu adds ahead of Edit / Rename /
   *  Delete (Copy sketch to plane, Move sketch plane). */
  sketchMenu: ((id: string) => CtxItem[]) | null = null;
  // canvases (reference images, features/canvasTool.ts): the Canvases folder
  onEditCanvas: ((id: string) => void) | null = null;
  onToggleCanvas: ((id: string) => void) | null = null;
  onLockCanvas: ((id: string, locked: boolean) => void) | null = null;
  onRenameCanvas: ((id: string, name: string) => void) | null = null;
  onDeleteCanvas: ((id: string) => void) | null = null;
  /** why a canvas's image is not on screen, or null */
  canvasProblem: ((id: string) => string | null) | null = null;
  /** why a canvas is not following its face (amber, like a lost reference), or null */
  canvasWarning: ((id: string) => string | null) | null = null;
  /** the canvas open in the editor, if any */
  editingCanvas: (() => string | null) | null = null;

  constructor(container: HTMLElement, private store: DocumentStore) {
    this.el = container;
    store.onDocChange(() => this.render());
    store.onBuild(() => this.render());
  }

  select(id: string | null) {
    this.selectedId = id;
    this.render();
  }

  // What a row click does. A running tool's pickHook sees it FIRST: during
  // Split Body an origin-plane row is the splitting tool, not "start a sketch
  // on this plane" in the middle of the command, and a body row fills the
  // Body field instead of changing the selection. Methods rather than inline
  // closures so browserTreePick.test.ts drives the real decision.
  clickOriginRow(plane: Plane3) {
    if (this.pickHook?.({ kind: "origin", plane })) return;
    this.onSketchOnPlane?.(plane);
  }
  clickDatumRow(id: string) {
    if (this.pickHook?.({ kind: "datum", id })) return;
    this.onSelect?.(id);
  }
  clickBodyRow(id: string, additive: boolean) {
    if (this.pickHook?.({ kind: "body", id, additive })) return;
    this.onSelectBody?.(id, additive);
  }

  private deleteUnlessLocked(remove: () => void) {
    const why = this.lockReason();
    if (why) this.onLocked?.(why);
    else remove();
  }

  /** force a re-render (e.g. after a visibility toggle). */
  refresh() {
    this.lastSig = "";
    this.render();
  }

  /** Begin the inline rename of a row by id (right-click a body → Rename…).
   *  Expands the Bodies folder and any enclosing assembly nodes first, so the
   *  row exists on screen — rename hooks are only registered for rows that were
   *  actually emitted. */
  beginRename(id: string) {
    let opened = false;
    for (const key of ["f:Bodies", ...(this.bodyAncestors.get(id) ?? [])]) {
      if (this.collapsed.delete(key)) opened = true;
    }
    if (opened) this.render();
    this.renameHooks.get(id)?.();
  }

  /** Find in Browser (right-click a body or face → Find in Browser): open the
   *  Bodies folder and every assembly group above the body, scroll its row into
   *  view and flash it, so the eye lands on it. Selection is the caller's job:
   *  it already goes through the viewport, which keeps both panels in step.
   *  Returns false when the body has no row (a stale id after a rebuild). */
  reveal(id: string): boolean {
    for (const key of ["f:Bodies", ...(this.bodyAncestors.get(id) ?? [])]) this.collapsed.delete(key);
    this.flashId = id;
    this.refresh();
    const row = this.el.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(id)}"]`);
    if (!row) {
      this.flashId = null;
      return false;
    }
    // A row already fully on screen stays put (the flash is enough). One that is
    // not is scrolled to the MIDDLE, not the nearest edge, so the groups just
    // opened above it are in view too and the reveal reads as a path.
    const box = row.getBoundingClientRect();
    const view = this.el.getBoundingClientRect();
    if (box.top < view.top || box.bottom > view.bottom) row.scrollIntoView({ block: "center" });
    if (this.flashTimer !== null) window.clearTimeout(this.flashTimer);
    this.flashTimer = window.setTimeout(() => {
      this.flashId = null;
      this.flashTimer = null;
      this.el.querySelector(".find-flash")?.classList.remove("find-flash");
    }, FIND_FLASH_MS);
    return true;
  }

  private toggle(key: string) {
    if (this.collapsed.has(key)) this.collapsed.delete(key);
    else this.collapsed.add(key);
    this.render();
  }

  private render() {
    const doc = this.store.document;
    const errId = this.store.buildState.errorFeatureId;
    const result = this.store.buildState.result;
    const hasSolid = (result?.mesh.positions.length ?? 0) > 0;
    // real per-body list from the rebuild; fall back to a single implicit body
    // when the backend didn't send body metadata but a solid exists.
    const bodies: { id: string; name: string; nodeRef?: string }[] = result?.bodies?.length
      ? result.bodies.map((b) => ({
          id: b.id, name: b.name,
          ...(b.nodeRef !== undefined ? { nodeRef: b.nodeRef } : {}),
        }))
      : hasSolid
        ? [{ id: "body1", name: "Body1" }]
        : [];
    const sketches = doc.features.filter((f) => f.type === "sketch");
    const datums = doc.features.filter((f) => f.type === "datumPlane");

    // resolve display labels once (rename overrides) — reused by the signature
    // (so a rename forces a re-render) and the rows below.
    const bodyLabel = (b: { id: string; name: string }) => this.store.bodyName(b.id) ?? b.name;
    const planeLabel = (f: { name?: string }, i: number) => f.name || `Plane${i + 1}`;

    // the tree only depends on these — onDocChange + onBuild both fire per edit,
    // so bail when nothing visible changed instead of rebuilding the DOM twice.
    const sLabels = sketches.map((f, i) => `${f.id}=${sketchLabel(f, i)}:${(this.isSketchVisible?.(f.id) ?? true) ? "1" : "0"}`).join(",");
    const pLabels = datums.map((f, i) => `${f.id}=${planeLabel(f, i)}${(this.isPlaneVisible?.(f.id) ?? true) ? "" : ":h"}`).join(",");
    // one lookup per render instead of one per body (see selectedBodyIds)
    const selectedIds = this.selectedBodyIds ? new Set(this.selectedBodyIds()) : null;
    const isSelected = (id: string) =>
      selectedIds ? selectedIds.has(id) : (this.isBodySelected?.(id) ?? false);
    const bLabels = bodies
      .map((b) => `${b.id}=${bodyLabel(b)}${(this.isBodyVisible?.(b.id) ?? true) ? "" : ":h"}${isSelected(b.id) ? ":s" : ""}#${this.store.bodyColorSlot(b.id) ?? ""}${b.nodeRef ? `@${b.nodeRef}` : ""}`)
      .join(",");
    const palSig = this.store.colorPalette.map((s) => `${s.name}:${s.color}:${s.material ?? ""}`).join(",");
    // The assembly tree is read from the DOCUMENT, not from the bodies, so it has
    // to be in the signature too. Two documents can produce identical bodies (same
    // ids, names and nodeRefs) while their product NAMES differ — without this the
    // guard below sees no change and the panel keeps painting the old tree. Costs
    // nothing for a document with no imported assembly, which is the common case.
    const treeSig = doc.features
      .map((f) => {
        const nodes = (f as { nodes?: { name: string }[] }).nodes;
        return nodes ? `${f.id}#${nodes.map((n) => n.name).join("")}` : "";
      })
      .join("");
    const canvases = this.store.canvases ?? []; // (a test's stand-in store may have none)
    const editingCanvas = this.editingCanvas?.() ?? null;
    const cLabels = canvases
      .map((c) => `${c.id}=${c.name}${c.hidden ? ":h" : ""}${c.locked ? ":l" : ""}${this.canvasProblem?.(c.id) ? ":x" : ""}${this.canvasWarning?.(c.id) ? ":w" : ""}`)
      .join(",");
    const sig = `${cLabels}|${editingCanvas}|${sLabels}|${pLabels}|${bLabels}|${palSig}|${treeSig}|${errId}|${this.selectedId}|${[...this.collapsed].join(",")}|${this.printerId}|${this.printerOnline}|${[...this.staleSlots].join(",")}`;
    if (sig === this.lastSig) return;
    this.lastSig = sig;
    this.renameHooks.clear(); // rebuilt below with the fresh rows

    // #browser is the scrolling container, and this wipe throws its scroll
    // position away — so every eye toggle used to jump the panel back to the top
    // (main.ts calls refresh() on each one, bypassing the signature guard).
    const scroll = this.el.scrollTop;
    this.el.innerHTML = `<div class="panel-title" data-i18n="browser.title">${esc(t("browser.title"))}</div>`;

    // --- Origin ---
    this.folder("Origin", t("browser.folder.origin"), "origin", [
      ...(["XY", "XZ", "YZ"] as Plane3[]).map((p) => ({
        label: t("browser.originPlane", { plane: p }),
        icon: "plane" as const,
        dim: true,
        onClick: () => this.clickOriginRow(p),
        title: t("browser.originPlaneTitle", { plane: p }),
      })),
    ]);

    // --- Construction / datum planes (only when present) ---
    if (datums.length) {
      this.folder(
        "Planes",
        t("browser.folder.planes"),
        "plane",
        datums.map((f, i) => ({
          label: planeLabel(f as { name?: string }, i),
          icon: "plane" as const,
          selected: this.selectedId === f.id,
          error: errId === f.id,
          visible: this.isPlaneVisible?.(f.id) ?? true,
          onClick: () => this.clickDatumRow(f.id),
          onToggleVis: this.onTogglePlane ? () => this.onTogglePlane!(f.id) : undefined,
          extraMenu: [{ label: t("context.splitWithPlane"), onClick: () => this.onSplitWithPlane?.(f.id) }],
          rename: this.onRenamePlane ? (name: string) => this.onRenamePlane!(f.id, name) : undefined,
          onDelete: this.onDeletePlane ? () => this.deleteUnlessLocked(() => this.onDeletePlane!(f.id)) : undefined,
          title: t("browser.planeTitle"),
        })),
        t("browser.empty.planes"),
      );
    }

    // --- Palette + Bodies ---
    if (bodies.length) this.renderPalette();
    const bodyItem = (b: { id: string; name: string }) => {
      const slot = this.store.bodyColorSlot(b.id);
      const pal = this.store.colorPalette;
      return {
        id: b.id,
        label: bodyLabel(b),
        icon: "body" as const,
        swatch: slot != null && pal[slot] ? pal[slot].color : undefined,
        selected: selectedIds ? selectedIds.has(b.id) : (this.isBodySelected?.(b.id) ?? false),
        visible: this.isBodyVisible?.(b.id) ?? true,
        onClick: (e: MouseEvent) => {
          this.clickBodyRow(b.id, e.ctrlKey || e.metaKey);
        },
        onToggleVis: this.onToggleBody ? () => this.onToggleBody!(b.id) : undefined,
        extraMenu: [
          { label: t("context.color"), children: bodyColorMenuItems(this.store, b.id, this.onBodyColored ?? undefined) },
          ...(this.bodyMenu?.(b.id) ?? []),
        ],
        rename: this.onRenameBody ? (name: string) => this.onRenameBody!(b.id, name) : undefined,
        onDelete: this.onDeleteBody ? () => this.deleteUnlessLocked(() => this.onDeleteBody!(b.id)) : undefined,
        title: t("browser.bodyTitle"),
      };
    };
    this.bodyAncestors.clear();
    const bodyIds = bodies.map((b) => b.id);
    const anyBodyVisible = bodyIds.some((id) => this.isBodyVisible?.(id) ?? true);
    // Group toggle "with memory": hiding snapshots who was already hidden so
    // the next click restores exactly that, not a blunt show-all. Mirrors the
    // one-batched-write rationale in renderAssemblyNode's own group toggle.
    const toggleBodies =
      bodyIds.length && this.onToggleBody
        ? () => {
            const { next, snapshot } = groupVisibilityToggle(
              bodyIds,
              (id) => this.isBodyVisible?.(id) ?? true,
              this.hiddenBodiesSnapshot,
            );
            this.hiddenBodiesSnapshot = snapshot;
            this.store.setBodiesVisibility(next);
            this.refresh();
          }
        : undefined;
    const groups = this.assemblyGroups(bodies, doc);
    if (!groups) {
      // no imported assembly tree in this document — exactly the flat list as before
      this.folder(
        "Bodies",
        t("browser.folder.bodies"),
        "body",
        bodies.map(bodyItem),
        t("browser.empty.bodies"),
        toggleBodies,
        anyBodyVisible,
      );
    } else if (
      !this.renderHead("f:Bodies", t("browser.folder.bodies"), "body", bodies.length, 0, toggleBodies, anyBodyVisible)
    ) {
      for (const b of groups.loose) this.renderRow(bodyItem(b), 0);
      for (const n of groups.roots) this.renderAssemblyNode(n, 0, bodyItem);
    }

    // --- Sketches ---
    const sketchIds = sketches.map((f) => f.id);
    const anySketchVisible = sketchIds.some((id) => this.isSketchVisible?.(id) ?? true);
    const toggleSketches =
      sketchIds.length && this.onSetSketchesVisibility
        ? () => {
            const { next, snapshot } = groupVisibilityToggle(
              sketchIds,
              (id) => this.isSketchVisible?.(id) ?? true,
              this.hiddenSketchesSnapshot,
            );
            this.hiddenSketchesSnapshot = snapshot;
            this.onSetSketchesVisibility!(next);
          }
        : undefined;
    this.folder(
      "Sketches",
      t("browser.folder.sketches"),
      "sketch",
      sketches.map((f, i) => ({
        label: sketchLabel(f as { name?: string }, i),
        icon: "sketch" as const,
        selected: this.selectedId === f.id,
        error: errId === f.id,
        visible: this.isSketchVisible?.(f.id) ?? true,
        onClick: () => this.onSelect?.(f.id),
        onEdit: () => this.onEditSketch?.(f.id),
        onToggleVis: this.onToggleSketch ? () => this.onToggleSketch!(f.id) : undefined,
        extraMenu: this.sketchMenu?.(f.id) ?? [],
        rename: this.onRenameSketch ? (name: string) => this.onRenameSketch!(f.id, name) : undefined,
        onDelete: this.onDeleteSketch ? () => this.deleteUnlessLocked(() => this.onDeleteSketch!(f.id)) : undefined,
        title: t("browser.sketchTitle"),
      })),
      t("browser.empty.sketches"),
      toggleSketches,
      anySketchVisible,
    );

    // --- Canvases (reference images; only when present) ---
    if (canvases.length) {
      this.folder(
        "Canvases",
        t("browser.folder.canvases"),
        "canvas",
        canvases.map((c) => {
          const problem = this.canvasProblem?.(c.id) ?? null;
          const warning = this.canvasWarning?.(c.id) ?? null;
          return {
            id: c.id,
            kind: "canvas",
            label: c.name,
            icon: "canvas" as const,
            selected: editingCanvas === c.id,
            error: !!problem,
            warn: !problem && !!warning,
            visible: !c.hidden,
            // no single-click action: the editor is a tool (it holds the app),
            // so it opens on a deliberate double-click or Edit, never on a stray click
            onEdit: () => this.onEditCanvas?.(c.id),
            onToggleVis: this.onToggleCanvas ? () => this.onToggleCanvas!(c.id) : undefined,
            extraMenu: [
              {
                label: c.locked ? t("browser.canvas.unlock") : t("browser.canvas.lock"),
                action: c.locked ? "canvas-unlock" : "canvas-lock",
                onClick: () => this.onLockCanvas?.(c.id, !c.locked),
              },
            ],
            rename: this.onRenameCanvas ? (name: string) => this.onRenameCanvas!(c.id, name) : undefined,
            onDelete: this.onDeleteCanvas ? () => this.onDeleteCanvas!(c.id) : undefined,
            title: problem ?? warning ?? (c.locked ? t("browser.canvas.titleLocked") : t("browser.canvas.title")),
          };
        }),
        t("browser.empty.canvases"),
      );
    }

    if (scroll) this.el.scrollTop = scroll;
  }

  /** The filament palette: editable color slots (≤4 → the U1's toolheads). Click a
   *  swatch to recolor a slot; double-click its name to rename. Bodies are assigned
   *  to a slot, so editing one recolors everything using it. The header carries a
   *  connection dot + "sync from printer" button (Stage C). */
  private renderPalette() {
    this.armPrinterChecks();
    const pal = this.store.colorPalette;
    const collapsed = this.collapsed.has("Palette");
    const head = document.createElement("div");
    head.className = "tree-folder";
    const stale = this.printerOnline === true && this.staleSlots.size > 0;
    // Status tokens, not ad-hoc hex: the offline red used to be the filament
    // palette's "Red" borrowed by accident, so recolouring a filament would have
    // silently moved the printer indicator with it.
    const dotColor = this.printerOnline == null
      ? "var(--text-mute)"
      : !this.printerOnline
        ? "var(--error)"
        : stale
          ? "var(--warn)"
          : "var(--ok)";
    const staleList = new Intl.ListFormat(localeTag(), { type: "unit", style: "narrow" }).format([...this.staleSlots].map((i) => String(i + 1)));
    const dotTitle = stale
      ? t("browser.palette.stale", { count: this.staleSlots.size, slots: staleList })
      : t("browser.palette.printerConnection");
    // the connection dot and sync button only exist for a configured printer
    const printerUi = this.printerId
      ? `<span class="pal-dot" title="${esc(dotTitle)}" style="width:8px;height:8px;border-radius:50%;background:${dotColor};display:inline-block;margin-right:6px"></span>` +
        `<button class="pal-sync" title="${esc(t("browser.palette.sync"))}" data-i18n-title="browser.palette.sync">${icon("printerSync")}</button>`
      : "";
    head.innerHTML =
      `<span class="tree-caret">${icon(collapsed ? "caretRight" : "caretDown")}</span><span class="feature-icon">${icon("palette")}</span><span data-i18n="browser.folder.palette">${esc(t("browser.folder.palette"))}</span>` +
      `<span style="flex:1"></span>` +
      printerUi +
      `<span class="tree-count">${pal.length}</span>`;
    head.addEventListener("click", (e) => {
      // the sync button lives in the header but must not also toggle the folder
      if ((e.target as HTMLElement).closest(".pal-sync")) return;
      this.toggle("Palette");
    });
    head.querySelector(".pal-sync")?.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.syncFilamentsFromPrinter();
    });
    this.el.appendChild(head);
    if (collapsed) return;
    pal.forEach((slot, i) => {
      const row = document.createElement("div");
      row.className = "feature-row tree-child";
      row.title = slot.material
        ? t("browser.palette.slotTitleMaterial", { n: i + 1, material: slot.material })
        : t("browser.palette.slotTitle", { n: i + 1 });
      row.innerHTML =
        `<input type="color" value="${esc(slot.color)}" class="pal-swatch" style="width:18px;height:18px;border:none;background:none;padding:0;cursor:pointer;vertical-align:middle">` +
        `<span class="tree-label" style="margin-left:7px">${esc(slot.name)}</span>` +
        (slot.material ? `<span class="pal-material" style="margin-left:6px;opacity:0.55;font-size:11px">${esc(slot.material)}</span>` : "");
      const input = row.querySelector(".pal-swatch") as HTMLInputElement;
      input.addEventListener("change", () => this.store.setPaletteSlot(i, { color: input.value }));
      const label = row.querySelector(".tree-label") as HTMLElement;
      label.addEventListener("dblclick", () =>
        startInlineRename(label, slot.name, (name) => this.store.setPaletteSlot(i, { name })),
      );
      this.el.appendChild(row);
    });
  }

  /** Passive printer checks, armed ONCE from the first renderPalette reach,
   *  and only for a configured printer (a fresh install has none, so nothing
   *  is probed or polled): a one-shot probe (lights the dot without a sync
   *  click) and a single 30s staleness poll (re-diffs printer filaments vs the
   *  palette WITHOUT applying; skipped while the tab is hidden or the folder
   *  is collapsed). */
  private armPrinterChecks() {
    if (!("__TAURI_INTERNALS__" in window)) return;
    if (this.printerChecksArmed) return;
    this.printerChecksArmed = true;
    void (async () => {
      const { armPassivePrinterChecks } = await import("../print/printerClient");
      this.printerId = await armPassivePrinterChecks({
        onProbe: (online) => (this.printerOnline = online),
        poll: (id) => void this.pollStaleness(id),
        everyMs: 30_000,
      });
      if (this.printerId) this.render();
    })();
  }

  private async pollStaleness(id: string) {
    if (document.visibilityState !== "visible" || this.collapsed.has("Palette")) return;
    try {
      const { printerFilaments } = await import("../print/printerClient");
      const filaments = await printerFilaments(id);
      this.printerOnline = true;
      this.staleSlots = this.filamentDiffSlots(filaments);
    } catch {
      this.printerOnline = false;
      this.staleSlots.clear();
    }
    this.render();
  }

  /** Slots where the printer's loaded filament differs from the palette — the
   *  same name/color criteria the sync-confirm dialog diffs on. */
  private filamentDiffSlots(filaments: { index: number; present: boolean; vendor: string; material: string; color: string }[]): Set<number> {
    const cur = this.store.colorPalette;
    const out = new Set<number>();
    filaments.forEach((f, i) => {
      if (!f.present || i >= cur.length) return;
      const name = toolheadName(f);
      if (cur[i]?.name !== name || cur[i]?.color !== f.color) out.add(i);
    });
    return out;
  }

  /** Pull the printer's loaded filaments into the palette, 1:1 by toolhead index.
   *  Read-only sync (printer → palette); the printer is the source of truth for
   *  what's physically loaded. Confirms before overwriting a customized palette. */
  private async syncFilamentsFromPrinter() {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const { printerFilaments, asPrinterError } = await import("../print/printerClient");
    const { toast } = await import("./toast");
    // the button only exists for a configured printer; refuse plainly if not
    if (!this.printerId) {
      toast(t("print.error.noPrinter"), { kind: "error" });
      return;
    }
    let filaments;
    try {
      filaments = await printerFilaments(this.printerId);
    } catch (e) {
      this.printerOnline = false;
      this.render();
      const pe = asPrinterError(e);
      toast(pe ? t("browser.palette.cantReach", { message: pe.message }) : t("browser.palette.printerError", { error: String(e) }), { kind: "error" });
      return;
    }
    this.printerOnline = true;

    // one proposed slot per loaded toolhead; empty toolheads leave the slot alone.
    const proposed = filaments.map((f) =>
      f.present
        ? { name: toolheadName(f), color: f.color, material: f.material }
        : undefined,
    );
    if (!proposed.some(Boolean)) {
      this.render();
      toast(t("browser.palette.noFilament"), { kind: "info" });
      return;
    }

    if (!this.store.paletteIsDefault()) {
      const { choose } = await import("./choice");
      const cur = this.store.colorPalette;
      const diff = proposed
        .map((p, i) => (p && (cur[i]?.name !== p.name || cur[i]?.color !== p.color) ? t("browser.palette.diffLine", { n: i + 1, from: cur[i]?.name ?? "—", to: p.name }) : null))
        .filter(Boolean) as string[];
      const go = await choose<"apply" | "cancel">(
        diff.length ? [t("browser.palette.overwriteQuestion"), ...diff].join("\n") : t("browser.palette.syncQuestion"),
        [
          { value: "apply", label: t("browser.palette.overwrite"), hint: t("browser.palette.slotCount", { count: diff.length }) },
          { value: "cancel", label: t("common.cancel") },
        ],
      );
      if (go !== "apply") {
        this.render();
        return;
      }
    }

    this.store.applyFilamentSync(proposed);
    this.staleSlots.clear(); // palette now matches the printer by construction
    this.render();
    toast(t("browser.palette.synced"), { kind: "info" });
  }

  /** `name` is the collapse-state key (stable, English); `label` is what the
   *  head shows; `emptyText` is the row painted when the folder has no items
   *  (omit for a folder that is never empty). */
  private folder(
    name: string,
    label: string,
    folderIcon: IconName,
    items: {
      id?: string; // stable id — registers a programmatic-rename hook (beginRename)
      label: string;
      icon: IconName;
      swatch?: string | undefined; // a small colored chip before the label (assigned body color)
      dim?: boolean;
      selected?: boolean;
      error?: boolean;
      visible?: boolean;
      title?: string;
      onClick?: (e: MouseEvent) => void;
      onToggleVis?: (() => void) | undefined;
      onEdit?: (() => void) | undefined; // "Edit" action (sketches) — also double-click
      rename?: ((name: string) => void) | undefined; // "Rename" — also double-click when there's no onEdit
      onDelete?: (() => void) | undefined; // "Delete" action
      extraMenu?: CtxItem[]; // prepended menu items (e.g. Cut all bodies, Color ▸)
      kind?: string;
      warn?: boolean;
    }[],
    emptyText?: string,
    onToggleVis?: (() => void) | undefined,
    visible?: boolean,
  ) {
    const key = `f:${name}`;
    if (this.renderHead(key, label, folderIcon, items.length, 0, onToggleVis, visible)) return;
    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state tree-child";
      empty.textContent = emptyText ?? "";
      this.el.appendChild(empty);
      return;
    }
    for (const it of items) this.renderRow(it, 0);
  }

  /** Indentation for a row/head nested `depth` levels inside its folder. Capped:
   *  the panel is a fixed 232px with no resizer, and the reference assembly is 12
   *  levels deep, so an uncapped step would spend the whole width on whitespace. */
  private static indent(depth: number, base: number) {
    return base + Math.min(depth, 6) * 8;
  }

  /** Group bodies by the imported assembly tree they came from, and fold the
   *  result into this panel's view state (default-collapsed seeding, rename
   *  ancestry). The shaping itself lives in `buildAssemblyGroups`. */
  private assemblyGroups(
    bodies: { id: string; name: string; nodeRef?: string }[],
    doc: { features: readonly { id: string; type: string }[] },
  ): { roots: AsmGroup[]; loose: { id: string; name: string }[] } | null {
    const trees = new Map<string, { name: string; parent: number | null }[]>();
    for (const f of doc.features) {
      const nodes = (f as { nodes?: { name: string; parent: number | null }[] }).nodes;
      if (f.type === "import" && nodes) trees.set(f.id, nodes);
    }
    const built = buildAssemblyGroups(bodies, trees);
    if (!built) return null;
    for (const [bodyId, keys] of built.ancestors) this.bodyAncestors.set(bodyId, keys);
    // Assembly nodes start COLLAPSED: a 3,000-part import must not paint 3,000
    // rows on arrival. Seeded on first sight, so the user's own expand/collapse
    // then persists across renders.
    const seed = (g: AsmGroup) => {
      if (!this.seenNodes.has(g.key)) {
        this.seenNodes.add(g.key);
        this.collapsed.add(g.key);
      }
      for (const c of g.children) seed(c);
    };
    for (const r of built.roots) seed(r);
    return built;
  }

  /** Render one assembly node and everything under it.
   *
   *  A node that owns exactly one body and no children is emitted as that body's
   *  ROW, not as a folder wrapping a single entry — the body already carries the
   *  product's name, so a folder there would just say everything twice. */
  private renderAssemblyNode(
    g: AsmGroup,
    depth: number,
    bodyItem: (b: { id: string; name: string }) => Parameters<BrowserTree["renderRow"]>[0],
  ) {
    if (g.children.length === 0 && g.bodies.length === 1) {
      this.renderRow(bodyItem(g.bodies[0]!), depth);
      return;
    }
    const ids = collectBodyIds(g);
    const anyVisible = ids.some((id) => this.isBodyVisible?.(id) ?? true);
    const toggle = this.onToggleBody
      ? () => {
          // one batched write: a per-body loop would re-render the whole model
          // once per body (setModel + the flush-seam pass each time)
          this.store.setBodiesVisibility(new Map(ids.map((id) => [id, !anyVisible])));
          this.refresh();
        }
      : undefined;
    if (this.renderHead(g.key, g.label, "assembly", g.total, depth, toggle, anyVisible)) return;
    for (const child of g.children) this.renderAssemblyNode(child, depth + 1, bodyItem);
    for (const b of g.bodies) this.renderRow(bodyItem(b), depth + 1);
  }

  /** A collapsible section head. Returns true when the section is COLLAPSED, so
   *  the caller can skip emitting its contents. */
  private renderHead(
    key: string,
    label: string,
    headIcon: IconName,
    count: number,
    depth: number,
    onToggleVis?: (() => void) | undefined,
    visible?: boolean,
    menu?: CtxItem[],
  ): boolean {
    const collapsed = this.collapsed.has(key);
    const head = document.createElement("div");
    head.className = "tree-folder";
    // Collapse state as a real attribute, not something you infer from which
    // caret glyph is drawn. Screen readers need it, and so does anything that
    // inspects the tree — reading it off the caret's text broke the moment the
    // caret became an icon.
    head.setAttribute("role", "button");
    head.setAttribute("aria-expanded", String(!collapsed));
    head.dataset.folder = key; // "f:Canvases", "f:Bodies"...: a stable handle for UI scripts
    if (depth > 0) head.style.paddingLeft = `${BrowserTree.indent(depth, 8)}px`;
    // esc() on the LABEL: assembly node labels are product names read straight out
    // of an untrusted STEP file. The icon needs no escaping — it is trusted markup
    // built from a fixed table, and escaping it would show the SVG source as text.
    head.innerHTML =
      `<span class="tree-caret">${icon(collapsed ? "caretRight" : "caretDown")}</span>` +
      `<span class="feature-icon">${icon(headIcon)}</span>` +
      `<span class="tree-label">${esc(label)}</span>` +
      `<span style="flex:1"></span>` +
      `<span class="tree-count">${count || ""}</span>` +
      (onToggleVis
        ? `<span class="tree-eye" role="button" aria-label="${esc(visible === false ? t("common.show") : t("common.hide"))}" aria-pressed="${visible === false}" title="${esc(t("common.showHide"))}">${icon(visible === false ? "eyeClosed" : "eyeOpen")}</span>`
        : "");
    head.addEventListener("click", () => this.toggle(key));
    if (onToggleVis) {
      head.querySelector(".tree-eye")!.addEventListener("click", (e) => {
        e.stopPropagation(); // don't collapse the section
        onToggleVis();
      });
    }
    if (menu?.length) {
      head.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        contextMenu(e.clientX, e.clientY, menu);
      });
    }
    this.el.appendChild(head);
    return collapsed;
  }

  private renderRow(
    it: {
      id?: string;
      label: string;
      icon: IconName;
      swatch?: string | undefined;
      dim?: boolean;
      selected?: boolean;
      error?: boolean;
      visible?: boolean;
      title?: string;
      onClick?: (e: MouseEvent) => void;
      onToggleVis?: (() => void) | undefined;
      onEdit?: (() => void) | undefined;
      rename?: ((name: string) => void) | undefined;
      onDelete?: (() => void) | undefined;
      extraMenu?: CtxItem[];
      kind?: string; // written as data-row-kind ("canvas"), a stable handle for UI scripts
      warn?: boolean; // amber: needs attention but still works (a canvas whose face is lost)
    },
    depth: number,
  ) {
    {
      const row = document.createElement("div");
      row.className = "feature-row tree-child";
      if (depth > 0) row.style.paddingLeft = `${BrowserTree.indent(depth, 26)}px`;
      if (it.selected) row.classList.add("selected");
      if (it.id) row.dataset.rowId = it.id;
      if (it.kind) row.dataset.rowKind = it.kind;
      if (it.id && it.id === this.flashId) row.classList.add("find-flash");
      if (it.error) row.classList.add("error");
      if (it.warn) row.classList.add("warn");
      if (it.dim) row.style.opacity = "0.7";
      if (it.title) row.title = it.title;
      const hidden = it.onToggleVis && it.visible === false;
      const swatch = it.swatch
        ? `<span class="tree-swatch" style="background:${esc(it.swatch)}"></span>`
        : "";
      row.innerHTML =
        `<span class="feature-icon">${icon(it.icon)}</span>` +
        swatch +
        `<span class="tree-label"${hidden ? ' style="opacity:.45"' : ""}>${esc(it.label)}</span>` +
        `<span style="flex:1"></span>` +
        (it.onToggleVis ? `<span class="tree-eye" role="button" aria-label="${esc(t(it.visible === false ? "browser.showNamed" : "browser.hideNamed", { name: it.label }))}" aria-pressed="${it.visible === false}" title="${esc(t("common.showHide"))}">${icon(it.visible === false ? "eyeClosed" : "eyeOpen")}</span>` : "");

      // inline rename bound to THIS row's label element
      const labelEl = row.querySelector(".tree-label") as HTMLElement;
      const startRename = it.rename
        ? () => startInlineRename(labelEl, it.label, it.rename!)
        : null;
      if (it.id && startRename) this.renameHooks.set(it.id, startRename);

      // structured right-click menu: [extra…] · Edit · Rename · Delete
      const menu: CtxItem[] = [];
      if (it.extraMenu) menu.push(...it.extraMenu);
      if (it.onEdit) menu.push({ label: t("common.edit"), action: "row-edit", onClick: it.onEdit });
      if (startRename) menu.push({ label: t("common.rename"), action: "row-rename", onClick: startRename });
      if (it.onDelete) menu.push({ label: t("common.delete"), action: "row-delete", onClick: it.onDelete });

      if (it.onClick) row.addEventListener("click", (e) => it.onClick!(e));
      // double-click: Edit if available, else Rename
      if (it.onEdit) row.addEventListener("dblclick", it.onEdit);
      else if (startRename) row.addEventListener("dblclick", startRename);
      if (menu.length)
        row.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          contextMenu(e.clientX, e.clientY, menu);
        });
      if (it.onToggleVis) {
        const eye = row.querySelector(".tree-eye")!;
        eye.addEventListener("click", (e) => {
          e.stopPropagation(); // don't select/edit the row
          it.onToggleVis!();
        });
      }
      this.el.appendChild(row);
    }
  }
}
