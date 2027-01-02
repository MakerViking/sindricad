// Bottom timeline (MCAD-style): a compact strip of icon chips in build order,
// plus a draggable rollback marker, transport buttons (roll to start / step /
// roll to end) and an error badge that jumps to failing features. Number, name
// and error text live in the tooltip — chips stay ~28px so a 100+-feature
// document spans screens, not screen-miles. The scroller is a persistent
// element: re-renders rebuild only the track, so scroll position survives, the
// wheel scrolls horizontally, and dragging a chip near an edge auto-scrolls.

import type { DocumentStore } from "../document/store";
import type { Feature, ResolveDiag } from "../types";
import { featureErrorMessages } from "../geometry/featureErrorText";
import { FEATURE_META } from "./featureMeta";
import { isInspectorEditable } from "./inspector";
import { icon, type IconName } from "./icons";
import { contextMenu, type CtxItem } from "./menu";
import { esc } from "./escape";
import { t, setText, setTitle } from "../i18n";
import { FIND_FLASH_MS } from "./browserTree";
import { diagBodyName, diagnosticText, reasonedByFeature, splitNoteLines, TOOLTIP_NAMES } from "../features/splitWarnings";

// A fast op must not flash a Cancel button; a slow one must offer it early.
const CANCEL_DELAY_MS = 700;
/** How many diagnostic lines a chip's tooltip lists before "and N more". */
const DIAG_LINES = 12;

/** Each diagnostic in the user's words (diagnosticText: a coded warning in the
 *  user's language, its `{body}` slot filled), a repeat said once. A repeat is
 *  the same sentence about the same BODY: two bodies with one name (two "Box"
 *  primitives; 340 near-identical imported names on the field file) are two
 *  lines, not one. */
function distinctLines(list: readonly ResolveDiag[], text: (d: ResolveDiag) => string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of list) {
    const said = text(d);
    const key = `${d.body_id ?? ""}\u0000${said}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(said);
  }
  return out;
}

/** Label and bar percentage for the "building" chip.
 *
 *  The meshing (payload) phase reports feature = -1 for its whole duration —
 *  measured at 136 s on the reference assembly — so it used to render as a bar
 *  pinned at 0% under a static "meshing…". When the sidecar supplies the
 *  per-body counts, show the real fraction; fall back to the indeterminate
 *  label when it can't.
 *
 *  That fallback says "building…", not "meshing…": feature = -1 with no body
 *  counts is "the worker has not said what it is on", which is exactly the state
 *  a slow FEATURE on a resumed prefix produces (nothing ticks until it finishes).
 *  Claiming "meshing" there told a user waiting on a long chamfer that the
 *  kernel was somewhere it had not reached — field report a0a76571.
 *
 *  Exported and pure for the same reason as featureTooltip: the chip is built
 *  with innerHTML, which the element stub does not parse, so this is the only
 *  place the label the user reads can be asserted. */
export function buildProgress(
  progress: number | null,
  meshed: number | null,
  meshTotal: number | null,
  total: number,
): { label: string; pct: number } {
  if (progress === null) return { label: t("timeline.building"), pct: 0 };
  if (progress < 0) {
    if (meshed === null || meshTotal === null || meshTotal <= 0) {
      return { label: t("timeline.building"), pct: 0 };
    }
    const done = Math.min(meshed, meshTotal);
    return { label: t("timeline.meshingProgress", { done, total: meshTotal }), pct: Math.round((done / meshTotal) * 100) };
  }
  return {
    label: t("timeline.buildingProgress", { done: Math.min(progress + 1, total), total }),
    pct: total === 0 ? 0 : Math.round(((progress + 1) / total) * 100),
  };
}

/** A feature chip's hover text: position, name, the build error OR the amber
 *  diagnostic (`note` — they are mutually exclusive by construction, see
 *  diagMap), and what the two gestures on it will do. Pure and exported so the
 *  promise it makes is tested directly — the fork used to live inline in the
 *  chip builder, where the only thing a test could see was that the file
 *  mentioned `isInspectorEditable`, which stays true even if the string goes
 *  back to promising an edit on every row (field report c8531ceb). */
export function featureTooltip(
  index: number,
  label: string,
  note: string | undefined,
  editable: boolean,
): string {
  const lines = [t("timeline.chip", { index: index + 1, name: label })];
  if (note) lines.push(t("timeline.chipNote", { note }));
  lines.push(editable ? t("timeline.chipHintEditable") : t("timeline.chipHint"));
  return lines.join("\n");
}

export class Timeline {
  private el: HTMLElement;
  private scroller: HTMLElement;
  private track: HTMLElement;
  private transport: HTMLElement;
  private errBadge: HTMLElement;
  // Cancel lives OUTSIDE this.track on purpose. render() does
  // `track.innerHTML = ""` roughly once a second while an op runs, and a button
  // detached between mousedown and mouseup fires NO click event at all — not
  // even on an ancestor — so a button inside the track silently swallows
  // roughly one press in eight. As a persistent sibling it also keeps focus.
  private cancelBtn: HTMLButtonElement;
  private busyLabel: HTMLElement;
  private busySince = 0; // ms timestamp the current busy op started, 0 = idle
  onSelect: ((id: string) => void) | null = null;
  onEdit: ((id: string) => void) | null = null;
  /** offer "Re-pick face…" for this feature? (its last build reported a saved
   *  reference the user can repair by picking a face — see repairableDiagFor) */
  canRepick: ((id: string) => boolean) | null = null;
  onRepick: ((id: string) => void) | null = null;
  /** Items a feature's right-click adds after Re-pick (a sketch's Copy sketch
   *  to plane and Move sketch plane); [] for a feature with none. */
  featureMenu: ((id: string) => CtxItem[]) | null = null;
  /** Why the history must not change right now (a tool or sketch is open and
   *  will write its own feature back), or null. Asked at each click. */
  lockReason: () => string | null = () => null;
  /** Says a refusal from lockReason to the user. */
  onLocked: ((why: string) => void) | null = null;
  /** Delete from a chip's menu. main.ts asks first about a sketch in use. */
  onDelete: (id: string) => void = (id) => this.store.removeFeature(id);
  private selectedId: string | null = null;
  private dragId: string | null = null; // node being reordered
  private lastCount = -1; // feature count at last render (append → follow)
  private errCycle = 0; // which error the badge jumps to next

  constructor(container: HTMLElement, private store: DocumentStore) {
    this.el = container;
    this.el.classList.add("timeline-shell");

    this.transport = document.createElement("div");
    this.transport.className = "timeline-transport";
    this.el.appendChild(this.transport);

    this.scroller = document.createElement("div");
    this.scroller.className = "timeline-scroll";
    this.track = document.createElement("div");
    this.track.className = "timeline-track";
    this.scroller.appendChild(this.track);
    this.el.appendChild(this.scroller);

    this.busyLabel = document.createElement("div");
    this.busyLabel.className = "timeline-busy hidden";
    this.el.appendChild(this.busyLabel);

    this.cancelBtn = document.createElement("button");
    this.cancelBtn.className = "timeline-cancel hidden";
    setText(this.cancelBtn, "common.cancel");
    setTitle(this.cancelBtn, "timeline.stopOperation");
    this.cancelBtn.addEventListener("click", () => void this.cancelBusy());
    this.el.appendChild(this.cancelBtn);

    this.errBadge = document.createElement("button");
    this.errBadge.className = "timeline-errbadge hidden";
    setTitle(this.errBadge, "timeline.failingFeatures");
    this.errBadge.addEventListener("click", () => this.jumpToNextError());
    this.el.appendChild(this.errBadge);

    // the wheel scrubs the strip horizontally (vertical wheels are useless here)
    this.scroller.addEventListener(
      "wheel",
      (e) => {
        const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        this.scroller.scrollLeft += d;
        e.preventDefault();
      },
      { passive: false },
    );
    // dragging a chip near either edge auto-scrolls (a reorder across a long
    // document is impossible otherwise)
    this.scroller.addEventListener("dragover", (e) => {
      const r = this.scroller.getBoundingClientRect();
      if (e.clientX < r.left + 48) this.scroller.scrollLeft -= 14;
      else if (e.clientX > r.right - 48) this.scroller.scrollLeft += 14;
    });

    store.onDocChange(() => this.render());
    store.onBuild(() => this.render());
    store.onSketchHealth?.(() => this.render());
    store.onBusy((b) => {
      // Timestamp the TRANSITION, not each emission: an op emits busy frames
      // throughout, and re-arming a delay timer on every one means it never
      // fires. Delay exists so a fast op doesn't flash a button at the user.
      this.busySince = b.active ? (this.busySince || Date.now()) : 0;
      this.render();
      if (b.active) setTimeout(() => this.render(), CANCEL_DELAY_MS + 20);
    });
  }

  /** Stop the running op. Disabled while in flight — cancelling is not instant
   *  (the sidecar kills the worker and spawns a fresh one), and a second press
   *  would target an op that is already gone. */
  private async cancelBusy() {
    this.cancelBtn.disabled = true;
    try {
      await this.store.cancelBusy();
    } finally {
      this.cancelBtn.disabled = false;
    }
  }

  /** Run a change to the history, or say why not. Returns whether it ran. */
  private whenUnlocked(change: () => void): boolean {
    const why = this.lockReason();
    if (why) this.onLocked?.(why);
    else change();
    return !why;
  }

  select(id: string | null) {
    this.selectedId = id;
    this.render();
  }

  // The chip Find in Timeline last revealed. State, not just a class, for the
  // same reason as BrowserTree.flashId: a build mid-flash re-renders every chip.
  private flashId: string | null = null;
  private flashTimer: number | null = null;

  /** Find in Timeline: scroll a feature's chip into view (only if it is not
   *  already fully visible) and flash it. Selection is the caller's job, so the
   *  Browser and Inspector follow along. Returns false for an unknown id. */
  reveal(id: string): boolean {
    this.flashId = id;
    this.render();
    const chip = this.track.querySelector<HTMLElement>(`.timeline-node[data-id="${CSS.escape(id)}"]`);
    if (!chip) {
      this.flashId = null;
      return false;
    }
    const box = chip.getBoundingClientRect();
    // Against the SCROLLER, not the track: the track is as wide as all its
    // chips and never clips, so measured against it every chip is "visible".
    const view = this.scroller.getBoundingClientRect();
    if (box.left < view.left || box.right > view.right) chip.scrollIntoView({ inline: "center", block: "nearest" });
    if (this.flashTimer !== null) window.clearTimeout(this.flashTimer);
    this.flashTimer = window.setTimeout(() => {
      this.flashId = null;
      this.flashTimer = null;
      this.track.querySelector(".find-flash")?.classList.remove("find-flash");
    }, FIND_FLASH_MS);
    return true;
  }

  /** every failing feature this build: id -> message (continue-past-errors can
   *  yield several; fall back to the single legacy error field). The message's
   *  `{body}` slot is filled from the bodies in the same reply — see
   *  featureErrorText. */
  private errorMap(): Map<string, string> {
    return featureErrorMessages(this.store.buildState, this.namedBodies(), this.store.document.features);
  }

  /** every feature that BUILT but reported something worth saying: id -> reason.
   *
   *  Keyed on "has a diagnostic and no error", deliberately generic rather than
   *  on a list of codes — the sidecar only records diagnostics that are worth
   *  acting on (geom_select._push_diag drops a confident, unambiguous
   *  resolution), and every new advisory it learns to emit should light the chip
   *  the day it lands rather than the day someone remembers to extend a list
   *  here. `errors` wins: a feature that failed is red, not amber, and its own
   *  message is the useful one.
   *
   *  Every distinct reason, one per line, in the order they came: the chip is
   *  28px and this is its tooltip. Capped, so a feature with many notes cannot
   *  grow a tooltip taller than the window.
   *
   *  A split over several bodies is where the user reads WHICH bodies: it has
   *  one warning per body, 73 on the field file's "All visible" cut, and one
   *  sentence per body cut off after 12 lines hid most of them (among them the
   *  bodies with damaged parts left whole, which Q3 promised to name). So a
   *  split's notes are one line per kind that names every body of that kind
   *  (splitWarnings.splitNoteLines), the toast's summary with the full list. */
  private diagMap(errors: Map<string, string>): Map<string, string> {
    const bodies = this.namedBodies();
    const text = (d: ResolveDiag) => diagnosticText(d, bodies);
    const features = this.store.document.features;
    const m = new Map<string, string>();
    for (const [id, list] of reasonedByFeature(this.store.buildState.result?.diagnostics, (fid) => !errors.has(fid))) {
      const isSplit = features.find((f) => f.id === id)?.type === "split";
      const lines = isSplit ? splitNoteLines(list, text, (d) => diagBodyName(d, bodies), TOOLTIP_NAMES) : distinctLines(list, text);
      const shown = lines.slice(0, DIAG_LINES);
      if (lines.length > DIAG_LINES) shown.push(t("timeline.moreNotes", { count: lines.length - DIAG_LINES }));
      m.set(id, shown.join("\n"));
    }
    // a sketch that disagrees with its own constraints: amber, never over a red
    for (const [id, msg] of this.store.sketchHealth ?? []) {
      if (errors.has(id) || !features.some((f) => f.id === id)) continue;
      m.set(id, m.has(id) ? `${m.get(id)}\n${msg}` : msg);
    }
    return m;
  }

  /** The last build's bodies under their Browser names — see
   *  DocumentStore.namedBodies. Optional-called: a stub store in a test need
   *  not carry it, and then the built names are used as before. */
  private namedBodies(): { id: string; name: string }[] | undefined {
    const bodies = this.store.buildState.result?.bodies;
    return this.store.namedBodies?.(bodies) ?? bodies;
  }

  private render() {
    const { features } = this.store.document;
    const build = this.store.buildState;
    const rollback = this.store.rollbackIndex;
    const errors = this.errorMap();
    const diags = this.diagMap(errors);
    const keepScroll = this.scroller.scrollLeft;

    this.renderTransport(rollback, features.length);
    this.track.innerHTML = "";

    const busy = this.store.busyState;
    const showCancel = busy.active && this.busySince > 0
      && Date.now() - this.busySince >= CANCEL_DELAY_MS;
    this.cancelBtn.classList.toggle("hidden", !showCancel);
    this.cancelBtn.title = busy.label || t("timeline.stopOperation");
    this.busyLabel.classList.toggle("hidden", !showCancel);
    this.busyLabel.textContent = busy.pct === null
      ? busy.label
      : t("timeline.busyPercent", { label: busy.label, pct: busy.pct });

    // `busy.active` joins this guard: importing into an EMPTY document is the
    // most common long operation there is, and without it the timeline would
    // render "start with a Sketch" for the whole 90+ seconds.
    if (features.length === 0 && !build.building && !busy.active) {
      const empty = document.createElement("div");
      empty.className = "timeline-empty";
      setText(empty, "timeline.empty");
      this.track.appendChild(empty);
      this.errBadge.classList.add("hidden");
      this.lastCount = 0;
      return;
    }

    features.forEach((f, i) => {
      if (i === rollback) this.track.appendChild(this.marker());
      this.track.appendChild(this.node(f, i, i >= rollback, errors.get(f.id), diags.get(f.id)));
    });
    if (rollback >= features.length) this.track.appendChild(this.marker());

    if (build.building) this.track.appendChild(this.buildingChip(features.length));

    // error badge: count + jump
    if (errors.size > 0) {
      this.errBadge.innerHTML = `${icon("warning")}<span>${errors.size}</span>`;
      this.errBadge.classList.remove("hidden");
    } else {
      this.errBadge.classList.add("hidden");
      this.errCycle = 0;
    }

    // scroll: follow appends to the end; otherwise stay exactly where the user was
    if (this.lastCount >= 0 && features.length > this.lastCount) {
      this.scroller.scrollLeft = this.scroller.scrollWidth;
    } else {
      this.scroller.scrollLeft = keepScroll;
    }
    this.lastCount = features.length;
  }

  private renderTransport(rollback: number, count: number) {
    this.transport.innerHTML = "";
    const btn = (name: IconName, titleKey: string, disabled: boolean, go: () => void) => {
      const b = document.createElement("button");
      b.className = "tl-btn";
      b.innerHTML = icon(name);
      setTitle(b, titleKey);
      b.setAttribute("aria-label", b.title);
      b.disabled = disabled;
      b.addEventListener("click", () => this.whenUnlocked(go));
      this.transport.appendChild(b);
    };
    btn("stepFirst", "timeline.rollToStart", rollback <= 0, () => this.store.setRollback(0));
    btn("stepBack", "timeline.stepBack", rollback <= 0, () =>
      this.store.setRollback(Math.max(0, rollback - 1)));
    btn("stepFwd", "timeline.stepForward", rollback >= count, () =>
      this.store.setRollback(Math.min(count, rollback + 1)));
    btn("stepLast", "timeline.rollToEnd", rollback >= count, () =>
      this.store.setRollback(count));
  }

  private buildingChip(total: number): HTMLElement {
    const { progress, meshed, meshTotal } = this.store.buildState;
    const { label, pct } = buildProgress(progress, meshed, meshTotal, total);
    const dot = document.createElement("div");
    dot.className = "timeline-node building";
    dot.innerHTML =
      `<span class="t-build">${esc(label)}</span>` +
      `<span class="t-bar"><i style="width:${pct}%"></i></span>`;
    return dot;
  }

  private node(
    f: { id: string; type: string },
    i: number,
    rolledBack: boolean,
    errMsg: string | undefined,
    warnMsg: string | undefined,
  ): HTMLElement {
    // Unknown feature types must render, not crash: a document from a newer
    // version (or a migration tool) with a type this build doesn't know would
    // otherwise throw mid-render and make File→Open silently do nothing.
    const meta = FEATURE_META[f.type as keyof typeof FEATURE_META] ?? {
      iconName: "point" as IconName,
      label: f.type,
    };
    const suppressed = this.store.isSuppressed(f.id);
    const node = document.createElement("div");
    node.className = "timeline-node";
    node.dataset.id = f.id;
    if (this.selectedId === f.id) node.classList.add("selected");
    if (this.flashId === f.id) node.classList.add("find-flash");
    if (errMsg) node.classList.add("error");
    // amber, and only where there is no red: the build SUCCEEDED, so the chip
    // must not read as a failure. diagMap already excludes failing features, so
    // the two classes cannot both land — this `else` is the second lock.
    else if (warnMsg) node.classList.add("warn");
    if (rolledBack) node.classList.add("rolled");
    if (suppressed) node.classList.add("suppressed");
    // Only promise the double-click where it opens something — the same
    // predicate the inspector's message and the chip's right-click menu key on,
    // so the three cannot drift (field report c8531ceb). Same defensive cast as
    // the meta lookup above: an unknown type is not editable here, so it gets
    // the quieter tooltip rather than a promise this build cannot keep.
    // The feature rides along: a sweep has values to edit only when its path
    // is a helix.
    const editable = isInspectorEditable(f.type as keyof typeof FEATURE_META, f as Feature);
    node.title = featureTooltip(i, meta.label, errMsg ?? warnMsg, editable);
    // icon() returns trusted markup built from a fixed table — it must NOT go through
    // esc(), which would render the SVG source as visible text.
    node.innerHTML = `<span class="glyph">${icon(meta.iconName)}</span>`;
    // An agent made this feature (the document's provenance, kept with undo):
    // say which one. The client name is what the agent called itself, so it
    // goes in as text.
    const made = this.store.featureProvenance(f.id);
    if (made) {
      const badge = document.createElement("span");
      badge.className = "t-agent";
      badge.textContent = t("timeline.agentBadge");
      node.appendChild(badge);
      node.title += `\n${t("timeline.madeBy", { client: made.client })}`;
    }

    node.addEventListener("click", () => this.onSelect?.(f.id));
    node.addEventListener("dblclick", () => this.onEdit?.(f.id));
    node.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.openMenu(e, f.id, i, suppressed, editable);
    });

    // reorder via native drag-and-drop
    node.draggable = true;
    node.addEventListener("dragstart", (e) => {
      if (!this.whenUnlocked(() => { this.dragId = f.id; })) return e.preventDefault();
      e.dataTransfer!.effectAllowed = "move";
    });
    node.addEventListener("dragover", (e) => {
      if (this.dragId && this.dragId !== f.id) { e.preventDefault(); node.classList.add("drop-target"); }
    });
    node.addEventListener("dragleave", () => node.classList.remove("drop-target"));
    node.addEventListener("drop", (e) => {
      e.preventDefault();
      node.classList.remove("drop-target");
      const dragged = this.dragId;
      this.dragId = null;
      if (dragged && dragged !== f.id) this.whenUnlocked(() => this.store.moveFeature(dragged, i));
    });
    return node;
  }

  private jumpToNextError() {
    const ids = [...this.errorMap().keys()];
    if (!ids.length) return;
    const id = ids[this.errCycle % ids.length];
    if (id === undefined) return;
    this.errCycle++;
    const chip = this.track.querySelector<HTMLElement>(`.timeline-node[data-id="${CSS.escape(id)}"]`);
    chip?.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
    this.onSelect?.(id);
  }

  // --- rollback marker (drag to roll the model back/forward) ---
  private marker(): HTMLElement {
    const m = document.createElement("div");
    m.className = "timeline-marker";
    setTitle(m, "timeline.markerTitle");
    m.innerHTML = `<span class="marker-grip"></span>`;
    m.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!this.whenUnlocked(() => {})) return;
      m.classList.add("dragging");
      const move = (ev: PointerEvent) => m.style.setProperty("--x", `${ev.clientX}px`);
      const up = (ev: PointerEvent) => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        this.whenUnlocked(() => this.store.setRollback(this.gapIndexAt(ev.clientX)));
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    });
    return m;
  }

  /** which inter-feature gap (0..n) the x coordinate falls into. */
  private gapIndexAt(clientX: number): number {
    const nodes = [...this.track.querySelectorAll<HTMLElement>(".timeline-node:not(.building)")];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n) continue;
      const r = n.getBoundingClientRect();
      if (clientX < r.left + r.width / 2) return i;
    }
    return nodes.length;
  }

  // --- right-click context menu (shared engine in ui/menu.ts) ---
  private openMenu(e: MouseEvent, id: string, i: number, suppressed: boolean, editable: boolean) {
    // "Re-pick" only appears when THIS feature's last build reported a saved
    // reference a face pick can actually repair (repairableDiagFor owns that
    // list, and it is wider than ambiguity) — offering it on a healthy feature
    // would invite users to overwrite references that are working.
    const repick = this.canRepick?.(id)
      ? [{ label: t("timeline.repickFace"), onClick: () => this.onRepick?.(id) }]
      : [];
    contextMenu(e.clientX, e.clientY, [
      ...repick,
      ...(this.featureMenu?.(id) ?? []),
      // Same fork as the tooltip and as the viewport's face menu
      // (contextMenus.ts): a loft has nothing to edit, so offering "Edit" here
      // just moves the broken promise one gesture over.
      { label: editable ? t("common.edit") : t("common.select"), onClick: () => this.onEdit?.(id) },
      { label: suppressed ? t("timeline.unsuppress") : t("timeline.suppress"), onClick: () => this.whenUnlocked(() => this.store.toggleSuppress(id)) },
      { label: t("timeline.rollToHere"), onClick: () => this.whenUnlocked(() => this.store.setRollback(i)) },
      { label: t("timeline.rollPastHere"), onClick: () => this.whenUnlocked(() => this.store.setRollback(i + 1)) },
      { separator: true, label: "" },
      { label: t("common.delete"), danger: true, onClick: () => this.whenUnlocked(() => this.onDelete(id)) },
    ]);
  }
}
