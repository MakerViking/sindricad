// Pattern on Path: the placement and edit flow, in a docked ToolPanel.
//
// The selection is the objects to copy (as for Rect and Circular Pattern). The
// path is picked on the canvas: a click on a curve takes the curve AND every
// curve joined to it end to end, the chain the sketch's own chain select takes
// (SketchMode.entityChain, double-click), so a letter outline drawn as many
// lines, arcs and splines is one click. Shift-click adds a curve to the path or
// takes one out of it, for a junction where the chain took a branch it should
// not have. The clicked curve leads: the path runs in its direction.
//
// The pattern is live while the panel is open (SketchMode.allPatterns draws the
// pending one), and is stored as a definition: the path and the sources by
// entity id, so the copies follow the path when it is edited later.

import { t } from "../i18n";
import type * as THREE from "three";
import type { Params, SketchPattern } from "../types";
import { newPatternId } from "./id";
import { selOwners, selOwner } from "./selection";
import { setPrompt } from "../ui/prompt";
import { isEditableTarget } from "../ui/focus";
import { ToolPanel } from "../ui/toolPanel";
import { fmtLength } from "../ui/units";
import { pickEntity } from "./modify";
import { pathChain, pathNearest, pathStations, sourceAnchor } from "./pathPattern";
import { resolveNum } from "./resolve";
import type { ResolvedEntity } from "./snap";
import type { SketchTool } from "./sketchMode";

export type PathPattern = Extract<SketchPattern, { type: "patternPath" }>;

/** The slice of SketchMode this flow reads and writes: live accessors. */
export interface PathPatternHost {
  /** the sketch's own entities (origin geometry left out) */
  entities(): ResolvedEntity[];
  /** live multi-selection: it shows (and is) the objects being copied */
  selected(): Set<string>;
  /** live pattern list: OK adds to it, or replaces the one being edited */
  patterns(): SketchPattern[];
  pickTol(): number;
  /** every curve joined to `id` end to end (SketchMode.entityChain) */
  chainOf(id: string): string[];
  params(): Params;
  /** raw tool switch, without setTool's resets (edit re-opens the tool) */
  setActiveTool(t: SketchTool): void;
  setTool(t: SketchTool): void;
  /** draw these curves as the path being picked; [] clears it */
  showPath(ids: string[]): void;
  refreshActive(): void;
  onState(): void;
  /** the pattern list changed: bank the undo step and settle (requestSolve) */
  changed(): void;
  /** said once, as a toast, when a pick is refused */
  warn(msg: string): void;
}

const DEFAULT_COUNT = 6;
const DEFAULT_SPACING = 10;

export class PathPatternFlow {
  private pat: PathPattern | null = null;
  private original: PathPattern | null = null; // editing: the pattern as it was
  private picking: "sources" | "path" = "path";
  /** number rows whose text is no count or spacing to use: OK waits on them */
  private badFields = new Set<string>();
  readonly panel: ToolPanel;

  constructor(private host: PathPatternHost, panel?: ToolPanel) {
    this.panel = panel ?? new ToolPanel("path-pattern-panel", "patternPath");
  }

  /** the pattern being placed or edited, drawn live with the committed ones */
  get pending(): PathPattern | null {
    return this.pat;
  }
  get active(): boolean {
    return this.pat != null;
  }

  /** The tool was chosen: copy what is selected, then pick the path. */
  start() {
    const own = new Set(this.host.entities().map((e) => e.id));
    const sources = [...selOwners(this.host.selected())].filter((id) => own.has(id) && !this.isProjected(id));
    this.original = null;
    this.pat = { id: newPatternId(), type: "patternPath", sources, path: [], count: DEFAULT_COUNT };
    this.picking = sources.length ? "path" : "sources";
    this.openPanel();
  }

  /** Re-open a committed pattern with its values (double-click on a copy). */
  edit(patId: string) {
    const list = this.host.patterns();
    const found = list.find((p) => p.id === patId);
    if (!found || found.type !== "patternPath") return;
    // It stays in the list, as it was, until OK: SketchMode.allPatterns draws
    // the pending one in its place, and an undo snapshot taken meanwhile still
    // holds it.
    this.original = { ...found, sources: [...found.sources], path: [...found.path] };
    this.pat = { ...found, sources: [...found.sources], path: [...found.path] };
    this.picking = "path";
    this.host.setActiveTool("patternPath");
    const sel = this.host.selected();
    sel.clear();
    for (const id of this.pat.sources) sel.add(id);
    this.openPanel();
  }

  /** A click on the canvas, at plane point `p`. Shift (`additive`) adds a
   *  curve to the path, or takes it out, instead of taking a new chain. */
  click(p: THREE.Vector2, additive: boolean) {
    const pat = this.pat;
    if (!pat) return;
    const ents = this.host.entities();
    const idx = pickEntity(ents, p, this.host.pickTol());
    const hit = idx >= 0 ? ents[idx] : undefined;
    if (!hit) return;
    const id = selOwner(hit.id);
    if (this.picking === "sources") {
      if (this.isProjected(id)) {
        this.host.warn(t("sketch.pathPattern.projectedSource"));
        return;
      }
      pat.path = pat.path.filter((x) => x !== id);
      pat.sources = pat.sources.includes(id) ? pat.sources.filter((x) => x !== id) : [...pat.sources, id];
      const sel = this.host.selected();
      sel.clear();
      for (const s of pat.sources) sel.add(s);
    } else {
      if (pat.sources.includes(id)) {
        this.host.warn(t("sketch.pathPattern.sourceNotPath"));
        return;
      }
      if (additive && pat.path.length) {
        pat.path = pat.path.includes(id) ? pat.path.filter((x) => x !== id) : [...pat.path, id];
      } else {
        // the clicked curve first: it sets the path's direction
        pat.path = [id, ...this.host.chainOf(id).filter((x) => x !== id && !pat.sources.includes(x))];
      }
    }
    this.sync();
  }

  /** Enter (OK), Escape (Cancel) and Delete (the pattern goes), from
   *  SketchMode.onKey. True when the key was the flow's. A text field
   *  elsewhere (a rename box) keeps its own Enter and Escape. */
  onKey(e: KeyboardEvent): boolean {
    if (!this.pat) return false;
    const inPanel = this.panel.owns(e.target);
    if (!inPanel && isEditableTarget(e.target)) return false;
    if (e.key === "Escape") {
      e.preventDefault();
      this.cancel();
      return true;
    }
    if (e.key === "Enter" && e.target !== this.panel.cancelButton) {
      e.preventDefault();
      this.commit();
      return true;
    }
    // Delete is the pattern's while it is open, never the sketch's: it would
    // delete the selection, which is the objects being copied
    if (!inPanel && (e.key === "Delete" || e.key === "Backspace")) {
      e.preventDefault();
      if (this.original) this.remove();
      else this.cancel();
      return true;
    }
    return false;
  }

  /** OK: keep it, if there is something to keep. */
  commit() {
    const pat = this.pat;
    if (!pat) return;
    const bad = this.badFields.has("count") || (pat.mode === "spacing" && this.badFields.has("spacing"));
    const why = this.blocker() ?? (bad ? t("feature.badNumber") : null);
    if (why) {
      this.panel.setWarning(why);
      setPrompt(why);
      return;
    }
    this.store(pat);
    this.close();
    this.host.selected().clear(); // the pattern owns its copies now
    this.host.setTool("select");
    this.host.changed();
  }

  /** Put the pattern in the list: in the place of the one it edits, or last. */
  private store(pat: PathPattern) {
    const list = this.host.patterns();
    const i = list.findIndex((p) => p.id === pat.id);
    if (i >= 0) list[i] = pat;
    else list.push(pat);
  }

  /** Cancel: a new pattern is dropped, an edited one stays as it was. */
  cancel() {
    if (!this.pat) return;
    this.close();
    this.host.selected().clear();
    this.host.setTool("select");
  }

  /** Delete while editing: the pattern goes. */
  private remove() {
    const list = this.host.patterns();
    const i = list.findIndex((p) => p.id === this.original?.id);
    if (i >= 0) list.splice(i, 1);
    this.close();
    this.host.selected().clear();
    this.host.setTool("select");
    this.host.changed();
  }

  /** The tool changed under the flow (or the sketch is finishing): a pattern
   *  that can stand is kept, as an unfinished Rect Pattern is; one that cannot
   *  is dropped, and an edited one stays as it was. True when one was kept:
   *  the caller banks the undo step (setTool does; finish commits the lot). */
  flush(): boolean {
    const pat = this.pat;
    if (!pat) return false;
    const keep = !this.blocker();
    if (keep) this.store(pat);
    this.close();
    return keep;
  }

  /** The sketch is going away without its edits (Cancel Sketch, New, Open):
   *  the panel goes with it, and nothing is kept. */
  abandon() {
    if (this.pat) this.close();
  }

  private close() {
    this.pat = null;
    this.original = null;
    this.panel.hide();
    this.host.showPath([]);
    setPrompt(null);
  }

  private isProjected(id: string): boolean {
    return this.host.entities().some((e) => e.id === id && e.type === "projected");
  }

  /** What stops OK, in words; null when it can go. */
  private blocker(): string | null {
    const pat = this.pat;
    if (!pat) return null;
    if (!pat.sources.length) return t("sketch.pathPattern.needSources");
    if (!this.chain()) return t("sketch.pathPattern.needPath");
    return null;
  }

  private chain() {
    const pat = this.pat;
    if (!pat) return null;
    return pathChain(pat.path, new Map(this.host.entities().map((e) => [e.id, e])), new Set(pat.sources));
  }

  private openPanel() {
    const pat = this.pat;
    if (!pat) return;
    this.badFields.clear();
    this.panel.show(
      t("tool.patternPath"),
      [
        { kind: "pick", id: "sources", label: t("sketch.pathPattern.objects"), clearTitle: t("sketch.pathPattern.clearObjects") },
        { kind: "pick", id: "path", label: t("sketch.pathPattern.path"), clearTitle: t("sketch.pathPattern.clearPath") },
        {
          kind: "choice", id: "mode", label: t("sketch.pathPattern.distribution"),
          options: [
            { value: "fit", label: t("sketch.pathPattern.fit"), title: t("sketch.pathPattern.fitTitle") },
            { value: "spacing", label: t("sketch.pathPattern.spacingMode"), title: t("sketch.pathPattern.spacingTitle") },
          ],
        },
        { kind: "number", id: "count", label: t("sketch.dimension.label.count"), field: "count" },
        { kind: "number", id: "spacing", label: t("sketch.pathPattern.spacing"), field: "length" },
        {
          kind: "toggles", id: "orient", label: t("sketch.pathPattern.orientation"),
          options: [{ value: "orient", label: t("sketch.pathPattern.orient"), title: t("sketch.pathPattern.orientTitle") }],
        },
      ],
      {
        onPick: (id) => {
          this.picking = id === "sources" ? "sources" : "path";
          this.sync();
        },
        onClear: (id) => {
          if (!this.pat) return;
          if (id === "sources") {
            this.pat.sources = [];
            this.host.selected().clear();
            this.picking = "sources";
          } else {
            this.pat.path = [];
            this.picking = "path";
          }
          this.sync();
        },
        onChoice: (_id, v) => {
          if (!this.pat) return;
          if (v === "spacing") {
            this.pat.mode = "spacing";
            if (this.pat.spacing === undefined) this.pat.spacing = this.suggestedSpacing();
          } else {
            delete this.pat.mode; // "fit" is the default, and stays off the document
          }
          this.sync();
        },
        onNumber: (id, v) => {
          if (!this.pat) return;
          // nothing to read, or no use (a count of 0, a negative spacing): the
          // preview keeps the last good value, and OK waits rather than taking it
          const n = v !== null && Number.isFinite(v) ? (id === "count" ? Math.round(v) : v) : 0;
          if (!(n > 0)) {
            this.badFields.add(id);
            return;
          }
          this.badFields.delete(id);
          if (id === "count") this.pat.count = n;
          else if (id === "spacing") this.pat.spacing = n;
          this.sync(false);
        },
        onToggle: () => {
          if (!this.pat) return;
          if (this.pat.orient) delete this.pat.orient;
          else this.pat.orient = true;
          this.sync();
        },
        onOk: () => this.commit(),
        onCancel: () => this.cancel(),
      },
    );
    this.panel.setNumber("count", pat.count);
    if (pat.spacing !== undefined) this.panel.setNumber("spacing", pat.spacing);
    this.sync();
  }

  /** A spacing that starts out sensible: the even step of the current count. */
  private suggestedSpacing(): number {
    const c = this.chain();
    const pat = this.pat;
    if (!c || !pat) return DEFAULT_SPACING;
    const n = Math.max(1, Math.round(resolveNum(pat.count, this.host.params())));
    const step = c.closed ? c.len / n : c.len / Math.max(1, n - 1);
    return Math.round(step * 100) / 100 || DEFAULT_SPACING;
  }

  /** Bring the panel, the prompt, the path highlight and the preview in line
   *  with the pattern. `numbers` false while the user is typing in a field, so
   *  the echo does not move the caret. */
  private sync(numbers = true) {
    const pat = this.pat;
    if (!pat) return;
    const spacingMode = pat.mode === "spacing";
    const n = pat.sources.length;
    this.panel.setPick("sources", n ? t("sketch.pathPattern.objectCount", { count: n }) : t("sketch.pathPattern.pickObjects"),
      { empty: n === 0, active: this.picking === "sources" });
    const c = this.chain();
    const curves = pat.path.length;
    const pathText = c
      ? t(c.closed ? "sketch.pathPattern.pathClosed" : "sketch.pathPattern.pathOpen", { count: curves, length: fmtLength(c.len) })
      : t("sketch.pathPattern.pickPath");
    this.panel.setPick("path", pathText, { empty: !c, active: this.picking === "path" });
    this.panel.setChoice("mode", spacingMode ? "spacing" : "fit");
    this.panel.setVisible("spacing", spacingMode);
    if (numbers && spacingMode && pat.spacing !== undefined && !this.badFields.has("spacing")) this.panel.setNumber("spacing", pat.spacing);
    this.panel.setToggles("orient", pat.orient ? ["orient"] : []);
    this.panel.setWarning(this.shortfall());
    setPrompt(t(this.picking === "sources" ? "sketch.pathPattern.promptObjects" : "sketch.pathPattern.promptPath"));
    this.host.showPath(c ? pat.path : []);
    this.host.refreshActive();
    this.host.onState();
  }

  /** Spacing mode stops at the end of the path: say how many fit when that is
   *  fewer than asked for, before OK, not after. */
  private shortfall(): string | null {
    const pat = this.pat;
    if (!pat || pat.mode !== "spacing") return null;
    const c = this.chain();
    if (!c) return null;
    const ents = new Map(this.host.entities().map((e) => [e.id, e]));
    const srcs = pat.sources.flatMap((id) => { const e = ents.get(id); return e ? [e] : []; });
    if (!srcs.length) return null;
    const params = this.host.params();
    const count = Math.max(1, Math.round(resolveNum(pat.count, params)));
    const spacing = pat.spacing !== undefined ? resolveNum(pat.spacing, params) : 0;
    const [ax, ay] = sourceAnchor(srcs);
    const fit = pathStations(c, pathNearest(c, ax, ay), count, "spacing", spacing).length + 1;
    return fit < count ? t("sketch.pathPattern.onlyFit", { count: fit }) : null;
  }
}
