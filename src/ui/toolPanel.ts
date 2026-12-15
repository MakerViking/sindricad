// A docked, row-based tool panel: a title, a column of rows, a warning line and
// OK / Cancel, top right under the ribbon. The Split Body panel (splitPanel.ts)
// is where this shape was worked out; this is the same dock and chrome with
// the rows made generic, so a tool describes its rows instead of building DOM.
// Extrude is the first user. Split, Texture and Text on Face still build their
// own panels and could move onto this one; they have not been rewritten here.
//
// Four kinds of row, which between them cover every panel so far:
//   - number: a length, angle or count typed in the display unit. It takes an
//     expression as readily as a number (`31.53+2*1.62`, `wall*2`), read the
//     way every dimension box reads one (units.parseFieldExpr).
//   - choice: a segmented set of chips, one of them on. Chips stop making
//     sense past a handful of options (a thread standard's ~70 designations),
//     which is what `select` is for.
//   - select: a native dropdown, optionally grouped (`group` on an option
//     renders an <optgroup>, consecutive same-group options share one). Added
//     for the Thread tool's standard+size picker.
//   - pick: a box the user makes ACTIVE so the next click in the model fills
//     it, with a clear button. Split's Body and Tool fields are this.
//
// DOM only. What a value means, and which rows apply, is the tool's business;
// the tool owns Enter and Escape too (a capture-phase listener, asking `owns`).
//
// The update calls rewrite text and classes in place and never rebuild an
// input, so a field keeps its caret while an arrow is dragged or a target is
// picked (the Split panel lesson).

import { icon, type IconName } from "./icons";
import { t } from "../i18n";
import { fieldParams, fieldText, getUnit, numericInput, onUnitChange, parseFieldExpr, type FieldKind } from "./units";

export type PanelRow =
  | { kind: "number"; id: string; label: string; field?: FieldKind; title?: string }
  | { kind: "choice"; id: string; label: string; options: { value: string; label: string; title?: string }[] }
  // `group`, when set, renders as that option's <optgroup> label; consecutive
  // options sharing a group are nested under one. Ungrouped options render flat.
  | { kind: "select"; id: string; label: string; options: { value: string; label: string; group?: string }[] }
  | { kind: "pick"; id: string; label: string; clearTitle: string }
  // independent on/off chips, any number on at once (a canvas's two flips)
  | { kind: "toggles"; id: string; label: string; options: { value: string; label: string; title?: string }[] }
  // a slider, `format` writing the value shown beside it (a canvas's opacity)
  | { kind: "range"; id: string; label: string; min: number; max: number; step: number; format: (v: number) => string }
  // one button that runs something without closing the panel (Calibrate)
  | { kind: "button"; id: string; label: string; iconName: IconName; title?: string };

export interface ToolPanelHandlers {
  /** Typed into a number row: its value in mm (a length) or as typed (an angle
   *  or a count), null while the text cannot be read, plus the raw text so a
   *  tool can treat an EMPTY field as its default. */
  onNumber?: (id: string, value: number | null, raw: string) => void;
  onChoice?: (id: string, value: string) => void;
  onSelect?: (id: string, value: string) => void;
  /** a pick box was clicked: make it the active one */
  onPick?: (id: string) => void;
  onClear?: (id: string) => void;
  /** a toggles chip was clicked: `value` asks to flip */
  onToggle?: (id: string, value: string) => void;
  /** a range row moved (fires while dragging) */
  onRange?: (id: string, value: number) => void;
  onButton?: (id: string) => void;
  onOk: () => void;
  onCancel: () => void;
}

interface NumberEls {
  kind: "number";
  row: HTMLElement;
  input: HTMLInputElement;
  field: FieldKind;
  /** the unit beside the field ("mm", "°", or nothing for a count) */
  unit: HTMLSpanElement;
  /** The exact value (mm for a length) behind the field's text: what the
   *  user's text read as when typed, or what setNumber was given. Null while
   *  the text cannot be read, or for a formula written verbatim. */
  shown: { text: string; value: number } | null;
}
interface ChoiceEls {
  kind: "choice";
  row: HTMLElement;
  chips: Map<string, HTMLButtonElement>;
}
interface SelectEls {
  kind: "select";
  row: HTMLElement;
  select: HTMLSelectElement;
}
interface PickEls {
  kind: "pick";
  row: HTMLElement;
  value: HTMLSpanElement;
  clear: HTMLButtonElement;
}
interface TogglesEls {
  kind: "toggles";
  row: HTMLElement;
  chips: Map<string, HTMLButtonElement>;
}
interface RangeEls {
  kind: "range";
  row: HTMLElement;
  input: HTMLInputElement;
  out: HTMLSpanElement;
  format: (v: number) => string;
}
interface ButtonEls {
  kind: "button";
  row: HTMLElement;
  button: HTMLButtonElement;
}
type RowEls = NumberEls | ChoiceEls | SelectEls | PickEls | TogglesEls | RangeEls | ButtonEls;

export class ToolPanel {
  private root: HTMLDivElement;
  private active = false;
  private rows = new Map<string, RowEls>();
  /** Every element of the panel a key can be aimed at (its inputs and
   *  buttons): what `owns` answers from. */
  private focusable = new Set<EventTarget>();
  /** number rows whose text cannot be read right now */
  private unreadable = new Set<string>();
  private warnEl: HTMLDivElement | null = null;
  private cancelBtn: HTMLButtonElement | null = null;
  /** Undoes the unit-change subscription taken while the panel is shown. */
  private unitOff: (() => void) | null = null;

  /** `className` is added beside `tool-panel`, for a tool's own styling hook.
   *  `panelId`, when given, is written as data-panel: a stable handle for
   *  scripts that drive the UI (e2e, tutorial recordings), as every row's
   *  data-row and every chip's data-value are. */
  constructor(className = "", panelId?: string) {
    this.root = document.createElement("div");
    this.root.className = className ? `tool-panel ${className}` : "tool-panel";
    if (panelId) this.root.setAttribute("data-panel", panelId);
    Object.assign(this.root.style, {
      top: "60px", right: "16px", display: "none",
      width: "270px", maxWidth: "calc(100vw - 24px)",
      maxHeight: "calc(100vh - 80px)", overflowY: "auto",
    } as CSSStyleDeclaration);
    document.body.appendChild(this.root);
  }

  get isActive() {
    return this.active;
  }

  /** True when `target` is the panel or inside it: its own fields keep Enter
   *  as OK, while a text field anywhere else keeps its own Enter and Escape. */
  owns(target: EventTarget | null): boolean {
    return !!target && this.focusable.has(target);
  }

  /** The Cancel button, so a tool's Enter handler can let a focused Cancel
   *  mean cancel rather than OK. */
  get cancelButton(): HTMLButtonElement | null {
    return this.cancelBtn;
  }

  show(title: string, rows: PanelRow[], h: ToolPanelHandlers) {
    this.hide();
    this.active = true;
    this.root.innerHTML = "";
    this.root.style.display = "block";
    dockBelowRibbon(this.root);

    const head = document.createElement("div");
    head.className = "tool-panel-title";
    head.textContent = title;
    this.root.appendChild(head);

    for (const def of rows) {
      if (def.kind === "number") this.rows.set(def.id, this.numberRow(def, h));
      else if (def.kind === "choice") this.rows.set(def.id, this.choiceRow(def, h));
      else if (def.kind === "select") this.rows.set(def.id, this.selectRow(def, h));
      else if (def.kind === "toggles") this.rows.set(def.id, this.togglesRow(def, h));
      else if (def.kind === "range") this.rows.set(def.id, this.rangeRow(def, h));
      else if (def.kind === "button") this.rows.set(def.id, this.buttonRow(def, h));
      else this.rows.set(def.id, this.pickRow(def, h));
      this.rows.get(def.id)!.row.setAttribute("data-row", def.id);
    }

    this.warnEl = document.createElement("div");
    this.warnEl.className = "tool-panel-warn";
    this.warnEl.style.display = "none";
    this.root.appendChild(this.warnEl);

    const btns = document.createElement("div");
    btns.className = "tool-panel-buttons";
    const ok = panelButton(t("common.ok"), "confirm", "check");
    ok.setAttribute("data-panel-action", "ok");
    ok.addEventListener("click", () => h.onOk());
    const no = panelButton(t("common.cancel"), "cancel", "close");
    no.setAttribute("data-panel-action", "cancel");
    no.addEventListener("click", () => h.onCancel());
    btns.appendChild(ok);
    btns.appendChild(no);
    this.root.appendChild(btns);
    this.focusable.add(ok).add(no);
    this.cancelBtn = no;
    this.unitOff = onUnitChange(() => this.unitChanged());
  }

  /** The display unit changed while the panel is up. Its length rows kept
   *  saying the old unit while their text was read in the new one, so "10"
   *  typed under "mm" committed 254 mm after a switch to inches. A unit switch
   *  changes how a length is WRITTEN, never which length it is: each length
   *  row now says the new unit, and text that would read differently in it (a
   *  number, bare arithmetic; not a parameter name) is rewritten as the same
   *  length in the new unit, typed or not. The tool is not told: its value has
   *  not changed. Text that cannot be read stays as it is, red. */
  private unitChanged() {
    for (const r of this.rows.values()) {
      if (r.kind !== "number" || r.field !== "length") continue;
      r.unit.textContent = getUnit();
      const s = r.shown;
      if (!s || r.input.value !== s.text) continue;
      if (parseFieldExpr(s.text, "length", fieldParams()) === s.value) continue; // reads the same in any unit
      r.input.value = fieldText(s.value, "length");
      r.shown = { text: r.input.value, value: s.value };
    }
  }

  private numberRow(def: Extract<PanelRow, { kind: "number" }>, h: ToolPanelHandlers): NumberEls {
    const field = def.field ?? "length";
    const row = document.createElement("label");
    row.className = "tool-panel-row";
    const label = document.createElement("span");
    label.className = "tool-panel-label";
    label.textContent = def.label;
    const input = numericInput(document.createElement("input"), 1);
    input.className = "tool-panel-number";
    if (def.title) input.title = def.title;
    const unit = document.createElement("span");
    unit.className = "tool-panel-hint";
    // unit abbreviations are not translated (docs/I18N.md)
    unit.textContent = field === "length" ? getUnit() : field === "angle" ? "°" : "";
    const els: NumberEls = { kind: "number", row, input, field, unit, shown: null };
    const emit = () => {
      const raw = input.value.trim();
      const v = raw === "" ? null : parseFieldExpr(raw, field, fieldParams());
      els.shown = v === null ? null : { text: input.value, value: v };
      const bad = raw !== "" && v === null;
      input.classList.toggle("invalid", bad);
      if (bad) this.unreadable.add(def.id);
      else this.unreadable.delete(def.id);
      h.onNumber?.(def.id, v, raw);
    };
    input.addEventListener("input", emit);
    row.appendChild(label);
    row.appendChild(input);
    row.appendChild(unit);
    this.root.appendChild(row);
    this.focusable.add(input);
    return els;
  }

  private choiceRow(def: Extract<PanelRow, { kind: "choice" }>, h: ToolPanelHandlers): ChoiceEls {
    const row = document.createElement("div");
    row.className = "tool-panel-choice";
    const label = document.createElement("span");
    label.className = "tool-panel-label";
    label.textContent = def.label;
    const set = document.createElement("div");
    set.className = "tool-panel-chips";
    const chips = new Map<string, HTMLButtonElement>();
    for (const o of def.options) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "tool-chip";
      b.setAttribute("data-value", o.value);
      b.textContent = o.label;
      if (o.title) b.title = o.title;
      b.addEventListener("click", () => h.onChoice?.(def.id, o.value));
      chips.set(o.value, b);
      set.appendChild(b);
      this.focusable.add(b);
    }
    row.appendChild(label);
    row.appendChild(set);
    this.root.appendChild(row);
    return { kind: "choice", row, chips };
  }

  private selectRow(def: Extract<PanelRow, { kind: "select" }>, h: ToolPanelHandlers): SelectEls {
    const row = document.createElement("label");
    row.className = "tool-panel-row";
    const label = document.createElement("span");
    label.className = "tool-panel-label";
    label.textContent = def.label;
    const select = document.createElement("select");
    select.className = "tool-panel-select";
    // Consecutive options sharing a `group` nest under one <optgroup>; an
    // ungrouped option (or a change of group) starts a fresh container.
    let container: HTMLElement = select;
    let openGroup: string | undefined;
    for (const o of def.options) {
      if (o.group !== openGroup) {
        container = o.group
          ? Object.assign(document.createElement("optgroup"), { label: o.group })
          : select;
        if (o.group) select.appendChild(container);
        openGroup = o.group;
      }
      const opt = document.createElement("option");
      opt.value = o.value;
      opt.textContent = o.label;
      container.appendChild(opt);
    }
    select.addEventListener("change", () => h.onSelect?.(def.id, select.value));
    row.appendChild(label);
    row.appendChild(select);
    this.root.appendChild(row);
    this.focusable.add(select);
    return { kind: "select", row, select };
  }

  private togglesRow(def: Extract<PanelRow, { kind: "toggles" }>, h: ToolPanelHandlers): TogglesEls {
    // the choice row's look, with every chip its own switch
    const row = document.createElement("div");
    row.className = "tool-panel-choice";
    const label = document.createElement("span");
    label.className = "tool-panel-label";
    label.textContent = def.label;
    const set = document.createElement("div");
    set.className = "tool-panel-chips";
    const chips = new Map<string, HTMLButtonElement>();
    for (const o of def.options) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "tool-chip";
      b.setAttribute("data-value", o.value);
      b.textContent = o.label;
      b.setAttribute("aria-pressed", "false");
      if (o.title) b.title = o.title;
      b.addEventListener("click", () => h.onToggle?.(def.id, o.value));
      chips.set(o.value, b);
      set.appendChild(b);
      this.focusable.add(b);
    }
    row.appendChild(label);
    row.appendChild(set);
    this.root.appendChild(row);
    return { kind: "toggles", row, chips };
  }

  private rangeRow(def: Extract<PanelRow, { kind: "range" }>, h: ToolPanelHandlers): RangeEls {
    const row = document.createElement("label");
    row.className = "tool-panel-row";
    const label = document.createElement("span");
    label.className = "tool-panel-label";
    label.textContent = def.label;
    const input = document.createElement("input");
    input.type = "range";
    input.className = "tool-panel-range";
    input.min = String(def.min);
    input.max = String(def.max);
    input.step = String(def.step);
    const out = document.createElement("span");
    out.className = "tool-panel-hint";
    input.addEventListener("input", () => {
      const v = Number(input.value);
      out.textContent = def.format(v);
      h.onRange?.(def.id, v);
    });
    row.appendChild(label);
    row.appendChild(input);
    row.appendChild(out);
    this.root.appendChild(row);
    this.focusable.add(input);
    return { kind: "range", row, input, out, format: def.format };
  }

  private buttonRow(def: Extract<PanelRow, { kind: "button" }>, h: ToolPanelHandlers): ButtonEls {
    const row = document.createElement("div");
    row.className = "tool-panel-row";
    const button = panelButton(def.label, "confirm", def.iconName);
    button.classList.add("tool-panel-action");
    if (def.title) button.title = def.title;
    button.addEventListener("click", () => h.onButton?.(def.id));
    row.appendChild(button);
    this.root.appendChild(row);
    this.focusable.add(button);
    return { kind: "button", row, button };
  }

  private pickRow(def: Extract<PanelRow, { kind: "pick" }>, h: ToolPanelHandlers): PickEls {
    const row = document.createElement("div");
    row.className = "tool-panel-pick";
    // The whole box is the target, not just its text: a label-sized hit area
    // inside a 270px panel is a miss waiting to happen.
    row.addEventListener("click", () => h.onPick?.(def.id));
    const label = document.createElement("div");
    label.className = "tool-panel-pick-label";
    label.textContent = def.label;
    const line = document.createElement("div");
    line.className = "tool-panel-pick-line";
    const value = document.createElement("span");
    value.className = "tool-panel-pick-value";
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "tool-panel-pick-clear";
    clear.innerHTML = icon("close");
    clear.title = def.clearTitle;
    clear.setAttribute("aria-label", def.clearTitle);
    clear.addEventListener("click", (e) => {
      e.stopPropagation(); // clearing is not also a click on the box
      h.onClear?.(def.id);
    });
    line.appendChild(value);
    line.appendChild(clear);
    row.appendChild(label);
    row.appendChild(line);
    this.root.appendChild(row);
    this.focusable.add(clear);
    return { kind: "pick", row, value, clear };
  }

  /** Show `value` in a number row: a number (mm for a length) in the display
   *  unit, or text verbatim (a parameter-bound value shows its formula).
   *
   *  Text that already MEANS this number is left alone, so an expression the
   *  user typed (`1/16`) is not rewritten to its value the moment the tool
   *  echoes it back, and the caret stays where it was. */
  setNumber(id: string, value: number | string) {
    const r = this.rows.get(id);
    if (r?.kind !== "number") return;
    if (typeof value === "string") {
      r.input.value = value;
      r.shown = null;
    } else {
      const raw = r.input.value.trim();
      if (raw !== "" && parseFieldExpr(raw, r.field, fieldParams()) === value) {
        r.shown = { text: r.input.value, value };
        return;
      }
      r.input.value = fieldText(value, r.field);
      r.shown = { text: r.input.value, value };
    }
    r.input.classList.remove("invalid");
    this.unreadable.delete(id);
  }

  /** True when the row holds text the app cannot read ("3.14.15", "wall*" with
   *  no such parameter). OK refuses it rather than using the last good value. */
  numberUnreadable(id: string): boolean {
    return this.unreadable.has(id);
  }

  setChoice(id: string, value: string) {
    const r = this.rows.get(id);
    if (r?.kind !== "choice") return;
    for (const [v, b] of r.chips) b.classList.toggle("on", v === value);
  }

  /** Which chips of a toggles row are on. */
  setToggles(id: string, on: readonly string[]) {
    const r = this.rows.get(id);
    if (r?.kind !== "toggles") return;
    for (const [v, b] of r.chips) {
      b.classList.toggle("on", on.includes(v));
      b.setAttribute("aria-pressed", on.includes(v) ? "true" : "false");
    }
  }

  setRange(id: string, value: number) {
    const r = this.rows.get(id);
    if (r?.kind !== "range") return;
    r.input.value = String(value);
    r.out.textContent = r.format(value);
  }

  /** A row that cannot be used right now: a number field, toggles chip, slider
   *  or button disabled, with `reason` as its tooltip. Null enables it. */
  setDisabled(id: string, reason: string | null) {
    const r = this.rows.get(id);
    if (!r) return;
    const els: (HTMLInputElement | HTMLButtonElement)[] =
      r.kind === "number" || r.kind === "range" ? [r.input]
      : r.kind === "toggles" || r.kind === "choice" ? [...r.chips.values()]
      : r.kind === "button" ? [r.button] : [];
    for (const el of els) {
      el.disabled = reason !== null;
      el.title = reason ?? "";
    }
  }

  /** The id of the row `target` belongs to (its field, chip or button), or null. */
  rowIdOf(target: EventTarget | null): string | null {
    if (!(target instanceof Node)) return null;
    for (const [id, r] of this.rows) if (r.row.contains(target)) return id;
    return null;
  }

  /** Put the caret in a number row (selecting what is there, so typing
   *  replaces it). */
  focusNumber(id: string) {
    const r = this.rows.get(id);
    if (r?.kind !== "number") return;
    r.input.focus();
    r.input.select();
  }

  setSelect(id: string, value: string) {
    const r = this.rows.get(id);
    if (r?.kind !== "select") return;
    r.select.value = value;
  }

  setPick(id: string, text: string, opts: { empty: boolean; active: boolean }) {
    const r = this.rows.get(id);
    if (r?.kind !== "pick") return;
    r.value.textContent = text;
    r.value.title = text;
    r.value.classList.toggle("empty", opts.empty);
    r.row.classList.toggle("active", opts.active);
    r.clear.style.visibility = opts.empty ? "hidden" : "visible";
  }

  /** Rows that do not apply are hidden, not disabled: an input the geometry
   *  ignores reads as "I typed a number and nothing happened". */
  setVisible(id: string, on: boolean) {
    const r = this.rows.get(id);
    if (r) r.row.style.display = on ? "" : "none";
  }

  /** A number row the user may look at but not type into, with the reason as
   *  its tooltip (a value bound to a parameter is changed in Parameters). */
  setReadOnly(id: string, reason: string | null) {
    const r = this.rows.get(id);
    if (r?.kind !== "number") return;
    r.input.disabled = reason !== null;
    r.input.title = reason ?? "";
  }

  /** Something that will stop OK, said before OK is pressed; null = nothing. */
  setWarning(text: string | null) {
    if (!this.warnEl) return;
    this.warnEl.textContent = text ?? "";
    this.warnEl.style.display = text ? "block" : "none";
  }

  hide() {
    if (!this.active) return;
    this.unitOff?.();
    this.unitOff = null;
    this.active = false;
    this.root.style.display = "none";
    this.root.innerHTML = "";
    this.rows.clear();
    this.focusable.clear();
    this.unreadable.clear();
    this.warnEl = null;
    this.cancelBtn = null;
  }
}

/** Put a docked panel just below the ribbon, measured, not at a fixed 60 px:
 *  the ribbon is about 89 px tall and grows with its captions, so at 60 px a
 *  panel sat over its right end (found on the Split panel). */
export function dockBelowRibbon(root: HTMLElement) {
  const ribbon = document.getElementById("ribbon")?.getBoundingClientRect();
  const top = ribbon ? Math.round(ribbon.bottom) + 8 : 60;
  root.style.top = `${top}px`;
  root.style.maxHeight = `calc(100vh - ${top + 20}px)`;
}

/** An OK / Cancel style button for a tool panel: an icon, then the text. */
export function panelButton(text: string, variant: "confirm" | "cancel", iconName: IconName): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.innerHTML = icon(iconName);
  const span = document.createElement("span");
  span.textContent = text;
  b.appendChild(span);
  b.className = `panel-btn panel-btn-${variant}`;
  return b;
}
