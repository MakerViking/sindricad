// Right inspector: the parameters table (edit a value -> rebuild, the whole
// parametric story) plus an editor for the selected feature's numeric fields.
// Numeric fields accept a literal OR a parameter name (per the document model).
//
// Geometry is stored in mm; length values are shown/typed in the user's display
// unit (params are treated as lengths). Angles stay in degrees.

import type { DocumentStore } from "../document/store";
import type { Feature, Num, ParamTarget } from "../types";
import { FEATURE_META, planeLabel, refLabel } from "./featureMeta";
import { getUnit, onUnitChange, fieldText, fieldExpr, fmtFieldValue, isPlainNumber, parseField, canonicalDecimal, dimValueOk, storedDimExpr } from "./units";
import { validatedInput, keystrokeGuard } from "./liveInputs";
import { isImeComposing } from "./focus";
import { resolveRealEntities } from "../sketch/resolve";
import { selOwners } from "../sketch/selection";
import { dimRowLabel, rowSign, sketchDimRows, type SketchDimRow } from "../sketch/dimRows";
import { isNumericLiteral } from "../params/parse";
import { FEATURE_NUM_FIELDS as NUM_FIELDS, fieldRangeError, hasUpToTarget, isAnglePlane, isHelixSweep, refusesWrite, unitKind } from "../document/numFields";
import type { FieldKind } from "../document/numFields";
import { icon } from "./icons";
import { t, setText, setTitle } from "../i18n";
import { featureErrorMessages } from "../geometry/featureErrorText";
import { areaCount } from "../document/profileAreas";
import { bodyByLineage } from "../document/bodyLineage";

/** Whether selecting this feature type actually opens an editor (numeric fields
 *  here, or the sketch editor). The context menu labels "Edit" honestly — a
 *  type without an editor gets "Select" instead.
 *
 *  Pass the feature itself when there is one: a sweep has values to edit only
 *  when its path is a helix, and a path to re-pick only when it follows body
 *  edges, so for a sweep the TYPE cannot answer. */
export function isInspectorEditable(type: Feature["type"], f?: Feature): boolean {
  if (type === "sketch") return true;
  // a sweep along body edges re-opens its path in the edge picker (main.ts)
  if (f?.type === "sweep" && !f.helixCircle && f.pathEdges?.length) return true;
  const fields = NUM_FIELDS[type];
  if (!fields) return false;
  return !f || fields.some(([, , , applies]) => !applies || applies(f));
}

/** What to say when an EDIT gesture (double-click a timeline chip, tree
 *  edit-feature) lands on the inspector rather than on an interactive tool.
 *  Keyed on the same predicate as the timeline's "double-click to edit" tooltip
 *  so the promise and the message cannot drift apart — a cylinder used to reach
 *  editFeature's bare `default:` arm and say nothing at all, which read as "the
 *  row is broken" (field report c8531ceb).
 *
 *  The not-editable wording stays NEUTRAL on purpose: "delete it and re-run the
 *  tool" is true for loft/sweep/combine/mirror/removeBody/deleteFace and
 *  false for `import`, which has no tool to re-run. */
export function editHint(type: Feature["type"], f?: Feature): string {
  const label = labelOf(type);
  return isInspectorEditable(type, f) ? t("inspector.editHint.editable", { label }) : t("inspector.editHint.none", { label });
}

/** Label for a feature type, tolerating a type this build does not know (a
 *  document written by a newer version): the timeline guards its own lookup the
 *  same way rather than throwing mid-render. */
function labelOf(type: Feature["type"]): string {
  return (FEATURE_META[type] as { label: string } | undefined)?.label ?? type;
}

/** A sketch's dimensions as the panel lists and edits them: the OPEN sketch's
 *  through its session (main.ts wires SketchMode in), a closed one's through
 *  the store (Inspector.closedSketchDims). The rows render the same either
 *  way. */
export interface SketchDimSource {
  /** null for an open sketch that has not been saved yet */
  sketchId: string | null;
  rows: SketchDimRow[];
  /** what is selected on the canvas, by entity id (empty for a closed sketch) */
  selected: ReadonlySet<string>;
  /** the parameter a row's dimension carries: its name (none yet for a formula
   *  an open sketch will name dN at Finish) and its expression */
  binding(row: SketchDimRow): { name?: string; expr: string } | null;
  /** text typed into the row (a number, a formula, `name=formula`) */
  commit(row: SketchDimRow, raw: string): string | null;
  /** a name given on the row's label */
  rename(row: SketchDimRow, name: string): string | null;
}

export class Inspector {
  private el: HTMLElement;
  private selectedId: string | null = null;
  /** the FEATURE editor's own container (see render) — null until first render */
  private featureBox: HTMLElement | null = null;
  /** the selected feature's failure text (see renderFailure) */
  private failureBox: HTMLElement | null = null;

  /** Why the panel is read-only right now, or null when it is not. main.ts
   *  points it at "a modeling tool is running": every value on screen then
   *  belongs to some OTHER feature than the one being made or re-opened. Field
   *  637278a9 typed a Start offset while extruding a side face, and it rewrote
   *  the FIRST extrude, because the face click had put that extrude here; during
   *  an extrude edit the same kind of write was undone by the tool's commit.
   *
   *  Read again at every write, not only at render: a panel drawn just before a
   *  tool started must still refuse. */
  lockReason: () => string | null = () => null;

  /** The sketch open in the sketcher, when one is: while it is, the panel lists
   *  ITS dimensions, live, whatever is selected (main.ts points it at
   *  SketchMode). Edits go to the session, the copy Finish writes. */
  liveSketch: () => SketchDimSource | null = () => null;
  /** A sketch dimension's row was hovered or focused, or left (null): main.ts
   *  lights up the geometry it measures and its label on the canvas. */
  onDimHover: (sketchId: string | null, row: SketchDimRow | null) => void = () => {};

  /** render(), unless a value is being typed in this panel (keystrokeGuard) */
  private guardedRender: () => void;
  /** the sketch dimension rows on screen, for marking the canvas selection */
  private dimRowEls: { row: SketchDimRow; el: HTMLElement }[] = [];

  constructor(container: HTMLElement, private store: DocumentStore) {
    this.el = container;
    // async param commits can land mid-edit — same re-render guard as the
    // params dialog (keystrokeGuard)
    this.guardedRender = keystrokeGuard(container, () => this.render());
    store.onDocChange(this.guardedRender);
    onUnitChange(() => this.render());
    // a re-render can take a hovered row away without a mouseleave
    container.addEventListener("mouseleave", () => this.onDimHover(null, null));
    // A build can start or stop the selected feature failing without touching
    // the document. Only the failure text follows it, never the editor rows: a
    // build must not take the caret out of a field. Optional-called, like the
    // timeline's namedBodies: a stub store in a test need not carry it.
    store.onBuild?.((b) => {
      if (!b.building) this.renderFailure();
    });
  }

  /** `focus` is passed ONLY by the edit gesture (double-click / edit-feature),
   *  never by plain selection — otherwise every click in the timeline would
   *  steal the caret out of whatever the user was typing in. */
  select(id: string | null, focus = false) {
    this.selectedId = id;
    this.onDimHover(null, null); // the rows it pointed at are going
    this.render();
    if (focus) this.focusFeatureEditor();
  }

  /** Draw again with the same selection: a tool started or stopped, so
   *  lockReason may have changed. */
  refresh() {
    this.render();
  }

  /** The open sketch changed (its geometry, dimensions or bindings, or it
   *  opened or closed): list its dimensions again, unless one is being typed. */
  sketchChanged() {
    this.guardedRender();
  }

  /** The canvas selection changed to `selected` (entity ids): mark the rows
   *  of the dimensions on it, and bring the first into view (report
   *  9e9ae278). The rows on screen are marked as they are; nothing is listed
   *  again for a click. */
  sketchSelectionChanged(selected: ReadonlySet<string>) {
    const first = this.markSelectedRows(selected);
    first?.scrollIntoView({ block: "nearest" });
  }

  /** Mark the rows whose geometry is in `sel`; returns the first marked. A
   *  selection key can be a whole entity, one of its points (`e3@4`) or one
   *  side of a compound shape (`e3~2`), but row.entities only ever holds bare
   *  entity ids, so the selection is normalized to its owners first (GH
   *  report 38381a48: a polygon's offset-copy side never highlighted its
   *  row). */
  private markSelectedRows(sel: ReadonlySet<string>): HTMLElement | null {
    const owners = selOwners(sel);
    let first: HTMLElement | null = null;
    for (const { row, el } of this.dimRowEls) {
      const on = row.entities.some((id) => owners.has(id));
      el.classList.toggle("param-row-linked", on);
      if (on) first ??= el;
    }
    return first;
  }

  /** Run one write from this panel, unless it is locked. Returns the lock's
   *  reason for the row to show, so a refusal is never silent. */
  private whenUnlocked(write: () => void): string | null {
    const lock = this.lockReason();
    if (lock) return lock;
    write();
    return null;
  }

  /** Put the caret on the selected feature's first field, so the double-click
   *  delivers what the tooltip promises. Scoped to featureBox rather than the
   *  panel: the panel's first input is a global parameter's row, i.e.
   *  editing a cylinder would type into an unrelated parameter. A no-op when
   *  nothing is selected or the type has no fields (there is no input). */
  private focusFeatureEditor() {
    const box = this.featureBox;
    if (!box) return;
    box.scrollIntoView({ block: "nearest" });
    const input = box.querySelector<HTMLInputElement>("input");
    input?.focus();
    input?.select(); // typing replaces the default, as in every tool panel
  }

  /** The caret into the selected feature's first field, text selected: for a
   *  feature just made with defaults that the user edits here (a body
   *  pattern's count). */
  focusEditor() {
    this.focusFeatureEditor();
  }

  /** The panel's text fields in tab order, as last drawn (wireFields). */
  private fields: HTMLInputElement[] = [];
  /** Where the caret goes while a Tab is committing a field (onFieldTab): every
   *  draw in that time puts it there, however many the commit causes. */
  private tabTarget: string | null = null;
  /** Draws so far, so a Tab can tell whether its commit drew the panel. */
  private draws = 0;

  /** Draw the panel. Never one draw inside another: a commit draws the panel,
   *  and the store's change notice asks for a draw too while the first is
   *  still going, and the inner draw cleared the panel under the outer one. A
   *  draw asked for during a draw runs once, right after it. */
  private render() {
    if (this.drawing) {
      this.drawAgain = true;
      return;
    }
    // A field Tab moved into keeps the caret through a redraw that lands later
    // (a sketch dimension or a parameter commits asynchronously), until the
    // user presses a key in it: Enter then leaves the panel as it always has.
    let key = this.tabTarget;
    const active = (document as { activeElement?: unknown }).activeElement;
    if (key === null && this.tabbedInto && active === this.tabbedInto) {
      const i = this.fields.indexOf(this.tabbedInto);
      if (i >= 0) key = fieldKey(this.fields, i);
    }
    this.drawing = true;
    try {
      for (let pass = 0; pass < 3; pass++) {
        this.drawAgain = false;
        this.renderPanel();
        this.wireFields();
        if (!this.drawAgain) break;
      }
    } finally {
      this.drawing = false;
    }
    this.draws++;
    this.tabbedInto = null;
    if (key === null) return;
    const hit = this.fields.find((_f, i) => fieldKey(this.fields, i) === key);
    if (hit && !hit.disabled) {
      hit.focus();
      hit.select();
      this.tabbedInto = hit;
    }
  }
  /** The field the last Tab put the caret in, until a key is pressed in it. */
  private tabbedInto: HTMLInputElement | null = null;
  private drawing = false;
  private drawAgain = false;

  /** Make every text field in the panel behave like a tool panel's: focus
   *  selects its text so typing replaces it, and Tab commits it and moves on
   *  to the next field, even though the commit draws the panel again. */
  private wireFields() {
    this.fields = textInputs(this.el as unknown as DomLike);
    for (const input of this.fields) {
      input.addEventListener("focus", () => input.select());
      // A click that focuses the field must not drop the selection again on
      // its mouseup; a click inside a field that already has the caret places
      // the caret as usual.
      let focusing = false;
      input.addEventListener("mousedown", () => {
        focusing = (document as { activeElement?: unknown }).activeElement !== input;
      });
      input.addEventListener("mouseup", (e) => {
        if (focusing) e.preventDefault();
        focusing = false;
      });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) this.onFieldTab(e, input);
        else if (input === this.tabbedInto) this.tabbedInto = null;
      });
    }
  }

  /** Tab in a field: commit it if it was edited, then put the caret in the
   *  next field (Shift+Tab: the previous one) with its text selected (Doug:
   *  Tab out of a pattern's count went nowhere). The browser's own Tab cannot
   *  do this, because the commit draws the panel again and the field it was
   *  moving to is gone. The field is committed by blurring it, so the browser
   *  fires its own single change event: a change sent from code left the
   *  browser owing one more, and the value was written twice. A refused value
   *  keeps the caret where it is, red, as Enter does. Past the last field, Tab
   *  leaves the panel the normal way. */
  private onFieldTab(e: KeyboardEvent, input: HTMLInputElement) {
    const order = this.fields.filter((f) => !f.disabled);
    const i = order.indexOf(input);
    const next = i < 0 ? undefined : order[i + (e.shiftKey ? -1 : 1)];
    if (!next) return;
    e.preventDefault();
    const drawsBefore = this.draws;
    this.tabTarget = fieldKey(this.fields, this.fields.indexOf(next));
    try {
      input.blur();
    } finally {
      this.tabTarget = null;
    }
    if (this.draws !== drawsBefore) return; // the commit drew the panel and placed the caret
    if (input.classList.contains("input-error")) {
      input.focus(); // refused: stay on it, red, and say why (its title)
      return;
    }
    next.focus();
    next.select();
    this.tabbedInto = next;
  }

  private renderPanel() {
    const doc = this.store.document;
    const unit = getUnit();
    this.el.innerHTML = "";
    this.featureBox = null;
    this.failureBox = null;
    this.dimRowEls = [];

    // Said once, at the top, rather than per row: the rows below are disabled
    // and this is the only place that says why.
    const lock = this.lockReason();
    const locked = lock !== null;
    if (lock) {
      const hint = document.createElement("div");
      hint.className = "empty-state";
      hint.textContent = lock;
      this.el.appendChild(hint);
    }

    // --- parameters (user params only; model params dN live in the dialog) ---
    // No unit in the title: each row says its own (a length its unit, an
    // angle °, a count nothing), as the feature rows below do.
    this.el.appendChild(title(t("inspector.parametersTitle")));
    const defs = doc.paramDefs ?? {};
    for (const [name, value] of Object.entries(doc.parameters)) {
      if (defs[name]?.target) continue; // model param — edited via its field/dim
      const issue = this.store.paramIssues[name];
      const row = this.paramRow(name, value, unitKind(defs[name]?.unit), locked);
      if (issue) {
        row.classList.add("param-stale");
        row.title = issue;
      }
      this.el.appendChild(row);
    }

    // --- the open sketch, whatever is selected: its dimensions are what the
    // user is working on, and the ones drawn since it opened are in the
    // session only (report cac30e98: a new dimension on an arc never listed) ---
    const live = this.liveSketch();
    if (live) {
      const box = document.createElement("div");
      this.featureBox = box;
      this.el.appendChild(box);
      box.appendChild(title(
        live.sketchId ? t("inspector.featureTitle", { label: t("tool.sketch"), id: live.sketchId }) : t("inspector.sketchDim.newSketch"),
        true,
      ));
      this.renderSketchDims(box, live, locked);
      return;
    }

    // --- selected feature editor ---
    if (!this.selectedId) {
      // "Select a feature to edit its values" would contradict the lock hint
      // above, which is the one that is true while a tool runs.
      if (locked) return;
      const hint = document.createElement("div");
      hint.className = "empty-state";
      setText(hint, "inspector.emptyHint");
      this.el.appendChild(hint);
      return;
    }
    const f = doc.features.find((x) => x.id === this.selectedId);
    if (!f) return;

    // The feature's rows get their OWN container: focusFeatureEditor scopes its
    // input lookup to this box, so the edit gesture cannot land on a global
    // parameter row above.
    const box = document.createElement("div");
    this.featureBox = box;
    this.el.appendChild(box);

    // sketch: every dimension the canvas shows a value for (sketch/dimRows),
    // named for whose it is. The store applies a value with the SAME semantics
    // as the canvas editor — a length/diameter becomes a driving constraint
    // and the sketch re-solves (field report 8b49c06e) — and binds a formula
    // or a name the way the canvas label does.
    if (f.type === "sketch") {
      box.appendChild(title(t("inspector.featureTitle", { label: t("tool.sketch"), id: f.id }), true));
      box.appendChild(this.failureBlock());
      this.renderSketchDims(box, this.closedSketchDims(f), locked);
      return;
    }

    const fields = NUM_FIELDS[f.type];
    // A type with no numeric fields used to render NOTHING — a blank panel is
    // indistinguishable from a broken one, and the timeline still told the user
    // to double-click the row (field report c8531ceb). Name the feature and say
    // there is nothing to edit. The same goes for a feature whose rows all
    // belong to some other shape of it (a sweep that is not a helix).
    box.appendChild(title(t("inspector.featureTitle", { label: labelOf(f.type), id: f.id }), true));
    box.appendChild(this.failureBlock());
    // What it was made on or from, before the "nothing to edit" hint: a Mirror
    // has no number to type, and its body is the one thing there is to read.
    for (const row of this.madeFromRows(f)) box.appendChild(row);
    if (!isInspectorEditable(f.type, f)) {
      const hint = document.createElement("div");
      hint.className = "empty-state";
      setText(hint, "inspector.noFields");
      box.appendChild(hint);
      return;
    }

    for (const [field, label, kind, applies] of fields ?? []) {
      // a row that doesn't apply to THIS feature's shape (press/pull's target
      // offset without an up-to target) is not rendered at all — an input the
      // sidecar ignores reads as "I typed a number and nothing happened".
      if (applies && !applies(f)) continue;
      const cur = (f as any)[field] as Num | undefined;
      const target: ParamTarget = { kind: "feature", feature: f.id, field };
      const bound = this.store.boundExpr(target);
      const suffix = kind === "length" ? ` ${unit}` : kind === "angle" ? "°" : "";
      // a bound field edits its EXPRESSION (canonical units); a plain field
      // shows its number in display units (lengths convert, angles/counts raw)
      const shown = String(
        bound
          ? bound.expr
          : typeof cur === "number"
            ? fieldText(cur, kind)
            : (cur ?? ""),
      );
      const row = textRow(
        `${label}${suffix}`,
        shown,
        (raw) => {
          // A lock answers first, so a refused row always says why, even when
          // its text is unchanged (commitField asks again).
          const lock = this.lockReason();
          if (lock) return lock;
          // The text this row was GIVEN is the stored value rounded for display;
          // committing it would write the rounding into the feature (a 1/32" depth
          // came back 0.0313"). Unchanged text means nothing was edited.
          if (raw === shown) return null;
          const err = this.commitField(target, kind, raw);
          if (!err) this.render(); // re-read: fx badge, computed value, canonical rounding
          return err;
        },
        locked,
      );
      if (bound && this.store.isParamBound(target)) {
        row.classList.add("fx-row");
        row.title = `${bound.name} = ${bound.expr} = ${fmtFieldValue(bound.value, kind)}`;
      }
      box.appendChild(row);
    }

    // A helix's two flags are not numbers either. Written through
    // setFeatureFlag, which deletes a flag turned off rather than storing
    // false, so a sweep toggled on and off again saves as it was.
    if (isHelixSweep(f)) {
      const sweep = f as { leftHand?: boolean; flip?: boolean };
      for (const [flag, key] of [["leftHand", "inspector.field.leftHand"], ["flip", "inspector.field.flipDirection"]] as const) {
        box.appendChild(
          toggleRow(key, sweep[flag] === true, (on) => this.whenUnlocked(() => this.store.setFeatureFlag(f.id, flag, on)), locked),
        );
      }
    }

    // A plane at an angle turns the other way about its line with Flip: at 90
    // that is the same plane facing the other way, so its offset and anything
    // sketched on it go to the other side. Same flag write as the helix's.
    if (isAnglePlane(f)) {
      box.appendChild(
        toggleRow("inspector.field.flipDirection", (f as { flip?: boolean }).flip === true,
          (on) => this.whenUnlocked(() => this.store.setFeatureFlag(f.id, "flip", on)), locked),
      );
    }

    // Symmetric is a yes/no, so it is not a FEATURE_NUM_FIELDS row either.
    // Without it a symmetric extrude showed a Distance with nothing saying it
    // is split half each side. Not offered with an up-to target, which the
    // sidecar refuses alongside it.
    if (f.type === "extrude" && !hasUpToTarget(f)) {
      box.appendChild(
        switchRow(t("feature.extrude.panel.symmetric"), f.symmetric === true, (on) => {
          this.whenUnlocked(() => this.store.setExtrudeSymmetric(f.id, on));
          this.render(); // a refused write puts the switch back, and the lock says why
        }, locked),
      );
    }
    // Where it starts, when that is an object (GH #41 a): named, and cleared
    // here like the Up-to row, which puts the extrude back on its sketch plane
    // with any start offset kept.
    if (f.type === "extrude" && f.startFrom) {
      box.appendChild(
        targetRow(
          refLabel(f.startFrom, this.store.document.features),
          () => {
            this.whenUnlocked(() => this.store.clearExtrudeStart(f.id));
            this.render();
          },
          locked,
          START_ROW,
        ),
      );
    }
    // The up-to target is not a number, so it cannot live in FEATURE_NUM_FIELDS
    // with the rows above — and until this row existed nothing in the app could
    // delete one. An extrude or press/pull committed with "up to that face" was
    // aimed at it forever, which also meant Taper (hidden while a target exists)
    // was out of reach forever. GH #41.
    if (hasUpToTarget(f)) {
      const planeId = (f as { upToPlane?: string }).upToPlane;
      const ref = f.type === "extrude" ? f.upToRef : undefined;
      const target = ref
        ? refLabel(ref, this.store.document.features)
        : planeId === undefined
          ? t("inspector.upTo.pickedFace")
          : planeLabel(this.store.document.features, planeId);
      box.appendChild(
        targetRow(
          target,
          () => {
            // Drawn again either way: a button has no error state of its own, so
            // a refused clear is answered by the lock hint at the top.
            this.whenUnlocked(() => this.store.clearUpToTarget(f.id));
            this.render();
          },
          locked,
        ),
      );
    }
  }

  /** The rows that say what a feature was made ON or FROM, when that is a
   *  selection and not a number: the body a Mirror, a Pattern, a Scale or a
   *  Simplify Mesh works on, and the sketch areas a Revolve or a Sweep takes.
   *  Read-only: none of them has a tool that picks again, and each row's
   *  tooltip says how to change it.
   *
   *  A feature with no such field says what it falls back on, which nothing
   *  in the app said before: those tools took the newest body, or every
   *  profile of the sketch, whatever was selected. */
  private madeFromRows(f: Feature): HTMLElement[] {
    if (f.type === "mirror" || f.type === "patternRect" || f.type === "patternCircular" || f.type === "scale" || f.type === "simplifyMesh") {
      if (!f.body && !f.bodyLineage?.length) return [infoRow("inspector.onBody.label", t("inspector.onBody.newest"), t("inspector.onBody.newestTitle"))];
      // Found the way the build finds it (bodyByLineage), never by the stored
      // id alone: that id is a counter, and after an earlier body is added or
      // deleted it is another body's, whose name this row would then show.
      const on = bodyByLineage(this.store.buildState.result?.bodies ?? [], f);
      return [infoRow("inspector.onBody.label", (on && (this.store.bodyName(on.id) ?? on.name)) ?? t("inspector.onBody.picked"), t("inspector.onBody.pickedTitle"))];
    }
    if (f.type === "revolve" || f.type === "sweep") {
      const n = areaCount(f);
      return [n === null
        ? infoRow("inspector.profile.label", t("inspector.profile.whole"), t("inspector.profile.wholeTitle"))
        : infoRow("inspector.profile.label", t("inspector.profile.areas", { count: n }), t("inspector.profile.areasTitle"))];
    }
    return [];
  }

  /** A closed sketch's dimensions, edited through the store. A plain number
   *  is the value in the display unit; anything else is a formula, stored as
   *  the canvas label stores it (units.storedDimExpr). */
  private closedSketchDims(f: Extract<Feature, { type: "sketch" }>): SketchDimSource {
    const doc = this.store.document;
    return {
      sketchId: f.id,
      rows: sketchDimRows(resolveRealEntities(f, doc.parameters), f.constraints ?? []),
      selected: new Set(),
      binding: this.store.sketchDimBindings(f.id),
      commit: (row, raw) => {
        if (isPlainNumber(raw)) {
          const v = parseField(raw, row.kind);
          if (!dimValueOk(v, row.kind, rowSign(row))) return t("sketch.dimension.error.invalidValue");
          this.store.setSketchDimValue(f.id, row, v);
          return null;
        }
        const accept = (v: number) =>
          dimValueOk(v, row.kind, rowSign(row))
            ? null
            : t(row.signed ? "sketch.dimension.error.mustBeNonZero" : "sketch.dimension.error.mustBePositive");
        return this.store.setSketchDimExpr(f.id, row, storedDimExpr(canonicalDecimal(raw), row.kind), accept);
      },
      rename: (row, name) => this.store.nameSketchDim(f.id, row, name),
    };
  }

  /** One row per sketch dimension: "Rectangle 1 · Width mm", the parameter's
   *  name above it once it has one, and the value, a formula, or `name=formula`
   *  typed beside it. Double-clicking the label names the dimension, which is
   *  what makes it a parameter (decision B10). Pointing at a row lights up its
   *  geometry on the canvas (onDimHover). */
  private renderSketchDims(box: HTMLElement, src: SketchDimSource, locked: boolean) {
    if (!src.rows.length) {
      const hint = document.createElement("div");
      hint.className = "empty-state";
      setText(hint, "inspector.sketchDim.none");
      box.appendChild(hint);
      return;
    }
    const unit = getUnit();
    for (const row of src.rows) {
      const b = src.binding(row);
      const fx = !!b && !isNumericLiteral(b.expr);
      const value = fieldText(row.valueMm, row.kind);
      // a formula shows as typed; a number, bound or not, in the display unit
      // (the canvas label's rule, SketchDimensions.beginEdit)
      const shown = row.driven ? t("sketch.dimension.drivenValue", { value }) : fx ? b!.expr : value;
      const label = dimRowLabel(row, row.kind === "angle" ? "°" : ` ${unit}`);
      const el = dimRow(label, b?.name ?? null, shown, (raw) => {
        const lock = this.lockReason();
        if (lock) return lock;
        // the text it was given is the value rounded for display: unchanged
        // text is not an edit (the feature rows' rule)
        if (raw === shown) return null;
        return src.commit(row, raw);
      }, locked || row.driven);
      if (fx) {
        el.classList.add("fx-row");
        el.title = `${b!.name ?? ""}${b!.name ? " = " : ""}${b!.expr} = ${fmtFieldValue(row.valueMm, row.kind)}`;
      }
      if (row.driven) el.title = t("sketch.dimension.title.reference");
      const lab = el.children[0] as HTMLElement;
      if (!row.driven && !locked) {
        setTitle(lab, "inspector.sketchDim.renameHint");
        lab.addEventListener("dblclick", () => this.beginRename(lab, row, b?.name ?? null, label, src));
        const nameBtn = lab.querySelector<HTMLElement>("button");
        nameBtn?.addEventListener("click", () => this.beginRename(lab, row, b?.name ?? null, label, src));
      }
      const point = (on: boolean) => this.onDimHover(src.sketchId, on ? row : null);
      el.addEventListener("mouseenter", () => point(true));
      el.addEventListener("mouseleave", () => point(false));
      el.addEventListener("focusin", () => point(true));
      el.addEventListener("focusout", () => point(false));
      this.dimRowEls.push({ row, el });
      box.appendChild(el);
    }
    this.markSelectedRows(src.selected);
  }

  /** The label turned into a name box: Enter, Tab or a click elsewhere names
   *  the dimension, as every other box in the panel commits on leaving it;
   *  Escape puts the label back. A refused name stays in the box, red, saying
   *  why. */
  private beginRename(lab: HTMLElement, row: SketchDimRow, name: string | null, label: string, src: SketchDimSource) {
    if (lab.querySelector("input")) return;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "param-dim-rename";
    input.value = name ?? "";
    input.setAttribute("aria-label", t("inspector.sketchDim.renameAria", { label }));
    lab.textContent = "";
    lab.appendChild(input);
    input.focus();
    input.select();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      // leaving the box first ends the panel's typing guard (keystrokeGuard),
      // so the next document change draws the panel again
      if ((document as { activeElement?: unknown }).activeElement === input) input.blur();
      this.render();
    };
    const commit = () => {
      const next = input.value.trim();
      if (!next || next === name) return close();
      const err = this.lockReason() ?? src.rename(row, next);
      if (!err) return close();
      input.classList.add("input-error");
      input.title = err;
    };
    input.addEventListener("input", () => input.classList.remove("input-error"));
    input.addEventListener("keydown", (e: KeyboardEvent) => {
      e.stopPropagation();
      if (isImeComposing(e)) return;
      if (e.key === "Escape") close();
      if (e.key === "Enter") commit();
    });
    // Leaving the box names it too (the value boxes' and Modify > Parameters'
    // rule): a name typed and then clicked away from was thrown away. A name
    // refused on Enter is asked again and refused again, so it stays red.
    input.addEventListener("blur", () => {
      if (!closed) commit();
    });
  }

  /** The block under the selected feature's title that says why it failed. */
  private failureBlock(): HTMLElement {
    const el = document.createElement("div");
    el.className = "inspector-failure";
    this.failureBox = el;
    this.renderFailure();
    return el;
  }

  /** The selected feature's failure, as TEXT: the same sentence its toast
   *  showed, where it can be read at leisure, selected and copied. Its only
   *  other home was the red chip's tooltip, and the toast went after 8 s ("I
   *  don't get time to read and understand it or copy it", 4875dacc). The
   *  toast's Show selects the feature, which is what brings it here. */
  private renderFailure() {
    const el = this.failureBox;
    if (!el) return;
    const build = this.store.buildState;
    const f = this.store.document.features.find((x) => x.id === this.selectedId);
    const bodies = build?.result?.bodies;
    const reason = f && build ? featureErrorMessages(build, this.store.namedBodies?.(bodies) ?? bodies, this.store.document.features).get(f.id) : undefined;
    if (!f || !reason) {
      el.textContent = "";
      el.classList.add("hidden");
      return;
    }
    // Unchanged text is left alone: every build lands here, and rewriting the
    // node would drop a selection the user is making in it.
    const text = t("feature.failed", { name: labelOf(f.type), reason });
    if (el.textContent !== text) el.textContent = text;
    el.classList.remove("hidden");
  }

  /** Route raw field input: plain number → display-unit value write (keeps a
   *  bound field's model param as a literal); anything else → expression in
   *  CANONICAL units (mm/deg) via the params engine. Deliberate semantics fork
   *  (plan decision R4): bare literals in expressions are canonical so the same
   *  file evaluates identically on every machine — unit suffixes (0.5 in) are
   *  the display-unit spelling inside expressions. */
  private commitField(target: ParamTarget, kind: FieldKind, raw: string): string | null {
    const lock = this.lockReason();
    if (lock) return lock;
    if (isPlainNumber(raw)) {
      const value = parseField(raw, kind)!;
      if (refusesWrite(this.store.document, target, value)) return null; // the cut is there already
      const range = fieldRangeError(this.store.document, target, value);
      if (range) return range;
      this.store.setTargetValue(target, value, kind);
      return null;
    }
    // The expression is stored dot-decimal whatever the user typed, so the
    // document means the same thing on every machine (ui/units.canonicalDecimal).
    // storedDimExpr applies the same display-unit rule the sketch-dimension rows
    // use (X-doug-inspector-fraction): a bare "1/16" here means 1/16 of the
    // DISPLAY unit, same as the plain-number branch above, not 1/16 mm.
    return this.store.setTargetExpr(target, storedDimExpr(raw, kind), kind);
  }

  /** A user parameter's row. The value is shown and typed as the KIND of
   *  parameter it is: a length in the display unit, an angle in degrees, a
   *  count as a plain number. Every row used to be a length, so in inches a
   *  30 typed into an angle parameter stored 762 and a 6 typed into a count
   *  stored 152.4. The write goes through setParamExpr, so text the engine
   *  refuses (an unknown name, a unit on a count) turns the row red and says
   *  why instead of being dropped without a word. */
  private paramRow(name: string, value: number, kind: FieldKind, locked: boolean): HTMLElement {
    const shown = fieldText(value, kind);
    const suffix = kind === "length" ? ` ${getUnit()}` : kind === "angle" ? "°" : "";
    return textRow(`${name}${suffix}`, shown, (raw) => {
      const lock = this.lockReason();
      if (lock) return lock;
      // unchanged text is the display rounding of the value, not an edit
      if (raw === shown) return null;
      // A plain number is in the row's unit; anything else reads by the
      // fieldExpr rule (bare arithmetic in the row's unit, names canonical).
      // Text that does not parse goes to the engine as typed, so its own
      // message is the one shown.
      const expr = isPlainNumber(raw) ? String(parseField(raw, kind)) : (fieldExpr(raw, kind) ?? raw);
      return this.store.setParamExpr(name, expr);
    }, locked);
  }
}

/** A yes/no row: the label, and a switch where the inputs above end. */
function switchRow(label: string, on: boolean, onChange: (on: boolean) => void, locked: boolean): HTMLElement {
  const row = document.createElement("div");
  row.className = "param-row param-row-switch";
  const lab = document.createElement("label");
  lab.textContent = label;
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = on;
  input.disabled = locked;
  input.addEventListener("change", () => onChange(input.checked));
  row.append(lab, input);
  return row;
}

function title(text: string, spaced = false): HTMLElement {
  const t = document.createElement("div");
  t.className = "panel-title";
  if (spaced) t.style.marginTop = "14px";
  t.textContent = text;
  return t;
}

/** A sketch dimension's row: a text row whose label also carries the name of
 *  the parameter the dimension is, when it is one. An unnamed, editable row
 *  (report X-name-discoverable) gets a visible icon-only button alongside it
 *  instead of relying on the double-click-the-label affordance alone — that
 *  one is real but undiscoverable (a hover-only title, nothing on screen
 *  hints it exists). The button's own click handler is wired in
 *  renderSketchDims, which is where beginRename already lives. */
function dimRow(label: string, name: string | null, value: string, commit: (raw: string) => string | null, locked: boolean): HTMLElement {
  const row = textRow(label, value, commit, locked);
  row.className = "param-row param-row-dim";
  const lab = row.children[0] as HTMLElement;
  lab.textContent = "";
  if (name) {
    const n = document.createElement("span");
    n.className = "param-dim-name";
    n.textContent = name;
    lab.appendChild(n);
  } else if (!locked) {
    lab.classList.add("param-dim-nameable");
    const nameBtn = document.createElement("button");
    nameBtn.type = "button";
    nameBtn.className = "param-dim-name-btn";
    nameBtn.innerHTML = icon("tag");
    // icon-only control: the accessible name has to come from the button itself
    nameBtn.setAttribute("aria-label", t("inspector.sketchDim.nameButtonAria", { label }));
    lab.appendChild(nameBtn);
  }
  const what = document.createElement("span");
  what.className = "param-dim-what";
  what.textContent = label;
  lab.appendChild(what);
  return row;
}

function textRow(label: string, value: string, commit: (raw: string) => string | null, locked: boolean): HTMLElement {
  const row = document.createElement("div");
  row.className = "param-row";
  const lab = document.createElement("label");
  lab.textContent = label;
  // text input so an expression / parameter name is allowed
  const input = validatedInput(value, commit, t("inspector.exprInputHint"));
  input.disabled = locked;
  row.append(lab, input);
  return row;
}

/** An on/off row: the label, and a checkbox where an input would sit. `key` is
 *  a catalogue key (setText stamps data-i18n too). A refused write unticks the
 *  box again and says why in its tooltip. */
function toggleRow(key: string, checked: boolean, onChange: (on: boolean) => string | null, locked: boolean): HTMLElement {
  const row = document.createElement("div");
  row.className = "param-row param-row-toggle";
  const lab = document.createElement("label");
  setText(lab, key);
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = checked;
  box.disabled = locked;
  box.setAttribute("aria-label", t(key));
  box.addEventListener("change", () => {
    const err = onChange(box.checked);
    if (err) {
      box.checked = !box.checked;
      box.title = err;
    }
  });
  row.append(lab, box);
  return row;
}

/** The words of a target row: the Up-to row's by default, the Start-from
 *  row's for where an extrude starts. */
interface TargetRowKeys {
  label: string;
  clearTitle: string;
  clearAria: string;
}
const UP_TO_ROW: TargetRowKeys = {
  label: "inspector.upTo.label",
  clearTitle: "inspector.upTo.clearTitle",
  clearAria: "inspector.upTo.clearAria",
};
const START_ROW: TargetRowKeys = {
  label: "inspector.startFrom.label",
  clearTitle: "inspector.startFrom.clearTitle",
  clearAria: "inspector.startFrom.clearAria",
};

/** The "Up to" row: what this feature is aimed at, and the only control that
 *  un-aims it. Read-only text rather than an input — the value is a datum id or
 *  a picked face, neither of which can be typed. The row keeps the panel's
 *  two-column grid: the name and the button share the second column, which
 *  `.param-row-target` widens for them. Without that the fixed 84px input track
 *  left 58px for the text, and "Picked face" needs 68.5px — measured, the
 *  button wrapped onto a second line under the name and the row rendered 38px
 *  tall against its neighbours' 29px. */
function targetRow(value: string, onClear: () => void, locked: boolean, keys: TargetRowKeys = UP_TO_ROW): HTMLElement {
  const row = document.createElement("div");
  row.className = "param-row param-row-target";
  const lab = document.createElement("label");
  setText(lab, keys.label);
  const cell = document.createElement("span");
  cell.className = "param-target";
  const name = document.createElement("span");
  name.textContent = value;
  name.title = value;
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "params-del";
  setTitle(clear, keys.clearTitle);
  // icon-only control: the accessible name has to come from the button itself
  clear.setAttribute("aria-label", t(keys.clearAria));
  clear.innerHTML = icon("close");
  clear.disabled = locked;
  clear.addEventListener("click", onClear);
  cell.append(name, clear);
  row.append(lab, cell);
  return row;
}

/** A read-only row in the shape of a target row: a label, and words where the
 *  input would sit (what a feature was made on or from). `hint` is its tooltip. */
function infoRow(labelKey: string, value: string, hint: string): HTMLElement {
  const row = document.createElement("div");
  row.className = "param-row param-row-target";
  const lab = document.createElement("label");
  setText(lab, labelKey);
  const cell = document.createElement("span");
  cell.className = "param-target";
  const name = document.createElement("span");
  name.textContent = value;
  row.title = hint;
  cell.append(name);
  row.append(lab, cell);
  return row;
}

/** The little of the DOM textInputs walks: the real thing and the test stub both have it. */
interface DomLike {
  tagName: string;
  type?: string;
  children: ArrayLike<DomLike>;
}

/** Every text <input> under `root`, in document order (= tab order here). */
function textInputs(root: DomLike): HTMLInputElement[] {
  const out: HTMLInputElement[] = [];
  const walk = (el: DomLike) => {
    for (const c of Array.from(el.children)) {
      if (c.tagName.toLowerCase() === "input" && c.type === "text") out.push(c as unknown as HTMLInputElement);
      else walk(c);
    }
  };
  walk(root);
  return out;
}

/** A field's identity across a redraw: its row's label, and which of the rows
 *  with that label it is. The label alone is not enough: two dimensions from
 *  a hole to two sides of a plate both read "Between Circle 1 and Rectangle 1
 *  · Distance", and matching the first sent the caret, and the next value
 *  typed, to the wrong one. */
function fieldKey(fields: HTMLInputElement[], i: number): string {
  const label = fieldLabel(fields[i]!);
  let n = 0;
  for (let j = 0; j < i; j++) if (fieldLabel(fields[j]!) === label) n++;
  return `${label}#${n}`;
}

/** The label of the row a field sits in: what finds "the same field" again
 *  after the panel is drawn anew (an index alone shifts when a row appears). */
function fieldLabel(input: HTMLInputElement): string {
  const row = input.parentNode as unknown as DomLike | null;
  if (!row) return "";
  const label = Array.from(row.children).find((c) => c.tagName.toLowerCase() === "label") as { textContent?: string } | undefined;
  return label?.textContent ?? "";
}

