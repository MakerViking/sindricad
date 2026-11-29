// The Sketch Palette (mainstream MCAD's right-docked panel shown while sketching).
// Toggles control drawing/display options; "Look At" re-squares the camera; the
// constraint tools sit in an icon grid below them. Every row carries a tooltip
// saying what it does: "I don't know what a 'reference dim' or 'show profile'
// do, tooltip text may help" (report 9b764625).

import { t, setText, setTitle } from "../i18n";
import { icon } from "./icons";
import { SKETCH, leavesOf, type ToolItem } from "./ribbon";
import { GLYPH_LEGEND } from "../sketch/glyphs";

export type PaletteToggle =
  | "lockView" | "construction" | "reference" | "grid" | "snap" | "autoConstrain" | "profile" | "dimensions" | "constraints";

interface ToggleDef {
  key: PaletteToggle;
  label: string;
  /** locale key of the row's tooltip */
  title: string;
  default: boolean;
}
const TOGGLES: ToggleDef[] = [
  // Off by default, and SketchMode.viewLocked agrees. Entering a sketch always
  // squares the camera to the plane; locking additionally forbids orbiting away
  // from it, which is not what mainstream MCAD does and is not what a user
  // wants when the geometry they need to project sits BEHIND the sketch face:
  // "In the Sketch workspace, it is not possible to rotate the view. As a
  // result, it is impossible to select geometry located behind the sketch
  // support face in order to project it onto the sketch" (field report
  // 9e3da3c7). The lock stays available for anyone who wants it.
  { key: "lockView", label: t("palette.toggle.lockView"), title: "palette.toggleTitle.lockView", default: false },
  { key: "construction", label: t("palette.toggle.construction"), title: "palette.toggleTitle.construction", default: false },
  { key: "reference", label: t("palette.toggle.reference"), title: "palette.toggleTitle.reference", default: false },
  { key: "grid", label: t("palette.toggle.grid"), title: "palette.toggleTitle.grid", default: true },
  { key: "snap", label: t("palette.toggle.snap"), title: "palette.toggleTitle.snap", default: true },
  // On by default, and SketchMode.autoConstrainOff agrees (the same two-places
  // rule as lockView above). Off draws exactly what the cursor placed: no
  // Horizontal, Vertical, Perpendicular or Tangent. Snapped and chained joins
  // stay, since a join is where the user put the point, not a guess.
  { key: "autoConstrain", label: t("palette.toggle.autoConstrain"), default: true, title: "palette.toggleTitle.autoConstrain" },
  { key: "profile", label: t("palette.toggle.profile"), title: "palette.toggleTitle.profile", default: true },
  { key: "dimensions", label: t("palette.toggle.dimensions"), title: "palette.toggleTitle.dimensions", default: true },
  { key: "constraints", label: t("palette.toggle.constraints"), title: "palette.toggleTitle.constraints", default: true },
];

/** The constraint tools, exactly as the ribbon's Constrain button lists them,
 *  so the palette and the ribbon cannot offer different sets. The ribbon folds
 *  its constraints into one dropdown, which is the first group to fall into
 *  "More" on a narrow window; the grid keeps all of them one click away
 *  (Doug L1). */
const CONSTRAINT_TOOLS: ToolItem[] = (() => {
  const split = SKETCH.find((g) => g.id === "CONSTRAINTS")?.items.find((it) => "children" in it);
  return split ? leavesOf(split) : [];
})();

/** Report f119f25e (Paul): "To help increase sketch work area if the sketch
 *  palette could have controls to contract so just the top part shows". The
 *  title bar folds the palette down to itself. One choice for every sketch and
 *  every restart, the same as the welcome screen's own switch, so a user who
 *  wants the room does not have to fold it again each time. */
const COLLAPSED_KEY = "sindri.sketchPaletteCollapsed";

function loadCollapsed(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(COLLAPSED_KEY) === "true";
  } catch {
    return false;
  }
}

function saveCollapsed(on: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (on) localStorage.setItem(COLLAPSED_KEY, "true");
    else localStorage.removeItem(COLLAPSED_KEY);
  } catch {
    // storage disabled: the choice lasts this session only
  }
}

export class SketchPalette {
  /** The shipped default for one toggle. Exposed so the defaults can be asserted
   *  against SketchMode's own copy — `lockView` is declared in both places and
   *  a disagreement means the checkbox lies about what the camera is doing. */
  static defaultFor(key: PaletteToggle): boolean {
    return TOGGLES.find((t) => t.key === key)!.default;
  }
  /** Every toggle the palette offers, in display order. */
  static toggleKeys(): PaletteToggle[] {
    return TOGGLES.map((t) => t.key);
  }

  private el: HTMLElement;
  private state: Record<PaletteToggle, boolean>;
  /** the constraint grid's buttons, in CONSTRAINT_TOOLS order */
  private tools: HTMLButtonElement[] = [];
  private switches = new Map<PaletteToggle, HTMLInputElement>();
  /** The glyph legend (request X-badge-legend) starts closed: it is reference
   *  material, not something every sketch needs open, and the palette already
   *  has to fit a 1280x688 window (see .palette-grid's own comment). */
  private legendCollapsed = true;
  /** Folded to its title bar (f119f25e). Read once here, written on every
   *  change, so it survives finishing a sketch and restarting the app. */
  private collapsed = loadCollapsed();
  private titleBtn: HTMLButtonElement | null = null;
  private titleCaret: HTMLElement | null = null;
  onToggle: ((key: PaletteToggle, value: boolean) => void) | null = null;
  onLookAt: (() => void) | null = null;
  /** A constraint tool picked in the grid: the ribbon's action name, for the
   *  same dispatcher the ribbon uses. */
  onAction: ((action: string) => void) | null = null;

  constructor(container: HTMLElement) {
    this.el = container;
    this.state = Object.fromEntries(
      TOGGLES.map((t) => [t.key, t.default]),
    ) as Record<PaletteToggle, boolean>;
    this.render();
  }

  setVisible(on: boolean) {
    this.el.classList.toggle("hidden", !on);
  }

  /** Folded down to the title bar? */
  isCollapsed(): boolean {
    return this.collapsed;
  }

  /** Fold the palette to its title bar, or open it again, and remember it. */
  setCollapsed(on: boolean) {
    this.collapsed = on;
    saveCollapsed(on);
    this.drawCollapsed();
  }

  private drawCollapsed() {
    this.el.classList.toggle("collapsed", this.collapsed);
    if (!this.titleBtn || !this.titleCaret) return;
    this.titleBtn.setAttribute("aria-expanded", String(!this.collapsed));
    setTitle(this.titleBtn, this.collapsed ? "palette.expandTitle" : "palette.collapseTitle");
    this.titleCaret.innerHTML = icon(this.collapsed ? "caretRight" : "caretDown");
  }

  get(key: PaletteToggle): boolean {
    return this.state[key];
  }

  /** Light the grid button of the armed sketch tool, as the ribbon does. */
  setActiveTool(tool: string) {
    for (const b of this.tools) b.classList.toggle("active", b.dataset.action === tool);
  }

  /** push every toggle's current value to listeners (call on sketch enter) */
  emitAll() {
    for (const t of TOGGLES) this.onToggle?.(t.key, this.state[t.key]);
  }

  /** The sketch changed an option itself (the Dimension tool's right-click
   *  menu has its own Reference switch). Remember it, so emitAll does not hand
   *  the next sketch the old value, and show it. Never calls onToggle back. */
  set(key: PaletteToggle, on: boolean) {
    this.state[key] = on;
    this.show(key, on);
  }

  /** Draw `on` in a box without changing what the switch holds. The
   *  Construction box shows the SELECTION while geometry is selected (report
   *  9b764625: with a construction line selected the box read unticked, so
   *  ticking it changed nothing), and `mixed` draws a part-construction
   *  selection as neither. Clicking a mixed box applies the opposite of `on`,
   *  so pass the majority: that is the way the right-click item goes. */
  show(key: PaletteToggle, on: boolean, mixed = false) {
    const sw = this.switches.get(key);
    if (!sw) return;
    sw.checked = on;
    sw.indeterminate = mixed;
  }

  private render() {
    this.el.innerHTML = "";
    this.renderTitle();
    const options = document.createElement("div");
    options.className = "palette-section";
    setText(options, "palette.options");
    this.el.appendChild(options);

    const lookAt = document.createElement("button");
    lookAt.className = "palette-btn";
    setText(lookAt, "palette.lookAt");
    setTitle(lookAt, "palette.lookAtTitle");
    lookAt.addEventListener("click", () => this.onLookAt?.());
    this.el.appendChild(lookAt);

    for (const t of TOGGLES) {
      const row = document.createElement("label");
      row.className = "palette-row";
      setTitle(row, t.title);
      const span = document.createElement("span");
      span.textContent = t.label;
      const sw = document.createElement("input");
      sw.type = "checkbox";
      sw.className = "palette-switch";
      sw.checked = this.state[t.key];
      // A click left keyboard focus on the box, and every sketch key skips a
      // focused input (isEditableTarget), so after converting a line with the
      // Construction box, Escape, Delete and Ctrl+Z did nothing until the
      // canvas was clicked. A box clicked with the pointer hands focus back; one
      // toggled from the keyboard (Tab, Space) keeps it, so the palette can
      // still be walked with Tab.
      let pressed = false;
      row.addEventListener("pointerdown", () => { pressed = true; });
      sw.addEventListener("keydown", () => { pressed = false; });
      sw.addEventListener("change", () => {
        this.state[t.key] = sw.checked;
        this.onToggle?.(t.key, sw.checked);
        if (pressed) sw.blur();
        pressed = false;
      });
      row.append(span, sw);
      this.el.appendChild(row);
      this.switches.set(t.key, sw);
    }

    const section = document.createElement("div");
    section.className = "palette-section";
    setText(section, "palette.constraints");
    const grid = document.createElement("div");
    grid.className = "palette-grid";
    this.tools = [];
    for (const tool of CONSTRAINT_TOOLS) {
      const btn = document.createElement("button");
      btn.className = "palette-tool";
      btn.dataset.action = tool.action;
      const name = tool.name ?? tool.label;
      btn.title = name;
      btn.setAttribute("aria-label", name);
      btn.innerHTML = icon(tool.iconName);
      btn.addEventListener("click", () => this.onAction?.(tool.action));
      grid.appendChild(btn);
      this.tools.push(btn);
    }
    this.el.append(section, grid);
    this.renderLegend();
  }

  /** The title bar is the fold control (f119f25e): a real button, so Tab
   *  reaches it and Enter or Space work, and the whole bar is the target
   *  rather than a small icon at its end. */
  private renderTitle() {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "palette-title";
    const label = document.createElement("span");
    label.className = "palette-title-label";
    setText(label, "palette.title");
    const caret = document.createElement("span");
    caret.className = "palette-title-caret";
    btn.append(label, caret);
    // A pointer click hands focus back, the same as the option boxes below,
    // so a later Space or Enter goes to the sketch and does not fold the
    // palette again. A keyboard press keeps focus, so Tab still walks on.
    let pressed = false;
    btn.addEventListener("pointerdown", () => { pressed = true; });
    btn.addEventListener("keydown", () => { pressed = false; });
    btn.addEventListener("click", () => {
      this.setCollapsed(!this.collapsed);
      if (pressed) btn.blur();
      pressed = false;
    });
    this.el.appendChild(btn);
    this.titleBtn = btn;
    this.titleCaret = caret;
    this.drawCollapsed();
  }

  /** request X-badge-legend: "Constraint badges do not explain themselves: a
   *  user read the pointOn glyph (∈) as a Euro sign and as an error, and never
   *  found the hover tooltip." A collapsible section naming every on-canvas
   *  badge symbol, plus what an amber or red border on one means — the only
   *  other place either is explained is a tooltip on a badge that does not
   *  exist until the constraint it would explain is already applied. */
  private renderLegend() {
    const head = document.createElement("div");
    // Not combined with "palette-section": that class gives the Options and
    // Constraints headers their look, which this copies in its own CSS rule
    // below instead, so each stays a single, separately findable class name.
    head.className = "palette-legend-head";
    head.tabIndex = 0;
    head.setAttribute("role", "button");
    head.setAttribute("aria-expanded", String(!this.legendCollapsed));
    setTitle(head, "palette.legend.toggleTitle");
    const caret = document.createElement("span");
    caret.className = "tree-caret";
    const label = document.createElement("span");
    setText(label, "palette.legend.heading");
    head.append(caret, label);

    const body = document.createElement("div");
    body.className = "palette-legend";

    const row = (variant: string | null, glyph: string, text: string) => {
      const r = document.createElement("div");
      r.className = "legend-row";
      const sym = document.createElement("span");
      sym.className = "legend-glyph";
      if (variant) sym.classList.add(variant);
      sym.textContent = glyph;
      const name = document.createElement("span");
      name.textContent = text;
      r.append(sym, name);
      return r;
    };
    for (const g of GLYPH_LEGEND) body.appendChild(row(null, g.label, t(g.nameKey)));
    // amber/red apply to any badge (glyph or dimension, glyphs.ts's
    // diagnosisOf is the one place that decides which), not to one symbol, so
    // these two rows carry no letter of their own.
    body.append(row("over", "", t("palette.legend.amber")), row("conflict", "", t("palette.legend.red")));

    const draw = () => {
      caret.innerHTML = icon(this.legendCollapsed ? "caretRight" : "caretDown");
      body.classList.toggle("hidden", this.legendCollapsed);
      head.setAttribute("aria-expanded", String(!this.legendCollapsed));
    };
    draw();
    const toggle = () => { this.legendCollapsed = !this.legendCollapsed; draw(); };
    head.addEventListener("click", toggle);
    head.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      toggle();
    });

    this.el.append(head, body);
  }
}
