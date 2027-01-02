// i18n-ignore-file the refusal messages here are read by an agent over MCP; what the user reads goes through t()
/**
 * Sketch authoring for agents (plan 2.7): sketch.create and sketch.edit on a
 * DRAFT of the document, and the agent's view of a sketch for sketch_read.
 *
 * The one rule this file exists for: points are NAMED, never indexed. The
 * document's constraints address a point as (entity id, index), and a wrong
 * index still solves (a rectangle's corner 1 where corner 3 was meant is a
 * perfectly good corner), so an index a model reasoned out fails silently.
 * Every name maps through the solver's own conventions (dimRefPoints: corners
 * in rectCorners order bl, br, tr, tl and the centre at RECT_CENTRE; a
 * polygon's centre at POLYGON_CENTRE; an arc's centre at 2) in ONE table,
 * POINTS, which sketch_read reads back through too, so what an agent writes
 * and what it reads cannot disagree.
 *
 * Sizes an entity is given are HELD, the way a value typed while drawing is
 * (autoLockTypedDims): a rectangle's width and height, a circle's diameter, a
 * polygon's radius become driving dimensions (directDims.lockDimFor, the same
 * constraint Lock writes), and an expression binds that dimension to the
 * parameters through the same engine calls a typed expression goes through.
 *
 * Every sketch an op touches is solved before the op returns, on the solver
 * the sketch editor uses, with the origin in it exactly as SketchMode.enter
 * puts it there. A sketch that cannot be solved refuses the batch, naming the
 * constraints that fight; one that solves is written back solved, so the
 * document never holds a drawing its own constraints disagree with.
 */

import type { CadDocument, Feature, ParamTarget, PlaneDef, PlaneSpec, Selector, SketchConstraint, SketchEntity } from "../types";
import * as params from "../params/engine";
import { isNumericLiteral, oldFractionReading, spellUnitFractions } from "../params/parse";
import { boundShapeFields, type FieldKind } from "../document/numFields";
import { datumPlaneDef, planeOf } from "../document/planeOf";
import { compileAndSolve, constraintIndexOf } from "../sketch/sketchSolve";
import { SolverUnavailable } from "../sketch/solver";
import { isOriginGeometry, originGeometry, ORIGIN_ID, ORIGIN_X_ID, ORIGIN_Y_ID } from "../sketch/origin";
import { resolveEntities, resolveRealEntities, toSketchEntity } from "../sketch/resolve";
import { constraintEntityIds, dimRefPoints, POLYGON_CENTRE, RECT_CENTRE, SLOT_AXIS } from "../sketch/entityDims";
import { circumcenter } from "../sketch/arc";
import { detectRegions, type Region } from "../sketch/region";
import { isDimConstraint, noteConstraintId, noteEntityId } from "../sketch/id";
import { planeFromFace, SketchPlane } from "../sketch/plane";
import type { ResolvedEntity } from "../sketch/snap";
import { isDriven } from "../types";
import { featureAt, featureWords, nextIdIn, noteParamRename, ownsFeature, paramConsent, withMoves, type OpContext } from "./context";
import { toSelector, type AgentRef } from "./refs";
import { envelope } from "./untrusted";
import { savedReadingNote } from "./params";
import { refuse } from "./result";
import { t } from "../i18n";
import { areaSketchOf, isAreaFeature } from "../document/profileAreas";

type SketchFeature = Extract<Feature, { type: "sketch" }>;
type Num = number | string;
type P2 = [number, number];

export type AgentEntity = { type: string; as?: string; construction?: boolean } & Record<string, unknown>;
export type AgentConstraint = { type: string } & Record<string, unknown>;
export type SketchOn = "XY" | "XZ" | "YZ" | { datum: string } | { face: AgentRef };

export type SketchOp =
  | { op: "sketch.create"; as?: string; on: SketchOn; name?: string; entities: AgentEntity[]; constraints?: AgentConstraint[] }
  | {
      op: "sketch.edit";
      id: string;
      entities?: AgentEntity[];
      constraints?: AgentConstraint[];
      remove?: { entities?: string[]; constraints?: (string | number)[] };
      values?: Record<string, Num>;
    };

/** Plan 2.7 / 5.4: per sketch, per call. */
export const MAX_ENTITIES = 2000;
export const MAX_CONSTRAINTS = 4000;

/** What a solve of one sketch says, the conflicting and over-defining
 *  constraints as indices into its constraint list. */
export interface SolveOutcome {
  ok: boolean;
  entities: SketchEntity[];
  dof: number;
  conflicts: number[];
  overDefined: number[];
  reason?: string;
}

export type SketchSolver = (sketch: SketchFeature, parameters: CadDocument["parameters"], bound: ReadonlySet<string>) => Promise<SolveOutcome>;

/** What an answer says about each sketch a batch made or changed. */
export interface SketchReport {
  op: number;
  id: string;
  alias?: string;
  dof: number;
  /** Constraints that are implied by the others (amber in the editor). */
  overDefined: string[];
  frame: Frame;
  entityIds: Record<string, string>;
  dimensionIds: Record<string, string>;
  /** Every named point of the entities this op added, solved, sketch mm. */
  points?: Record<string, P2>;
  pointsOmitted?: string;
}

export interface Frame {
  origin: [number, number, number];
  xdir: [number, number, number];
  ydir: [number, number, number];
  normal: [number, number, number];
}

// --- the solve ------------------------------------------------------------------

const toIndices = (ids: readonly string[]): number[] => {
  const out = new Set<number>();
  for (const id of ids) {
    const i = constraintIndexOf(id);
    if (i !== null) out.add(i);
  }
  return [...out].sort((a, b) => a - b);
};

/** The sketch editor's solve, headless: the origin goes in exactly as
 *  SketchMode.enter puts it in (a Coincident to it anchors), and comes out
 *  again before anything is written. SolverUnavailable propagates: no solve at
 *  all is not a conflict, and is refused as what it is. */
export const solveAgentSketch: SketchSolver = async (sketch, parameters, bound) => {
  const entities = [...originGeometry(), ...resolveRealEntities(sketch, parameters)];
  const r = await compileAndSolve(entities, sketch.constraints ?? [], undefined, undefined, undefined, bound);
  return {
    ok: r.ok && r.conflicts.length === 0,
    entities: r.entities.filter((e) => !isOriginGeometry(e.id)).map(toSketchEntity),
    dof: r.dof,
    conflicts: toIndices(r.conflicts),
    overDefined: toIndices(r.overDefined),
    ...(r.reason ? { reason: r.reason } : {}),
  };
};

// --- names ----------------------------------------------------------------------

/** THE table of point names, per entity type, each with the index the
 *  document's constraints use for it (entityDims.dimRefPoints). */
function pointsOf(e: ResolvedEntity): [string, number][] {
  switch (e.type) {
    case "line": return [["start", 0], ["end", 1]];
    case "arc": return [["start", 0], ["end", 1], ["center", 2]];
    case "circle": return [["center", 0]];
    case "point": return [["at", 0]];
    case "rectangle": return [["bl", 0], ["br", 1], ["tr", 2], ["tl", 3], ["center", RECT_CENTRE]];
    case "polygon": {
      const n = Math.max(3, Math.round(e.sides));
      return [["center", POLYGON_CENTRE], ...Array.from({ length: n }, (_, k) => [`v${k}`, k] as [string, number])];
    }
    case "slot": return [["start", 0], ["end", 1]];
    case "spline": return e.closed ? [["start", 0]] : [["start", 0], ["end", 1]];
    case "projected": {
      const k = e.curve.kind;
      if (k === "circle") return [["center", 0]];
      if (k === "point") return [["at", 0]];
      if (k === "arc") return [["start", 0], ["end", 1], ["center", 2]];
      return [["start", 0], ["end", 1]];
    }
    default: return [];
  }
}

/** The straight sides a shape exposes as line operands, `<id>~k`. Rectangle
 *  edge k runs corner k to corner k+1 (bl->br is the bottom); a slot's
 *  sides run along the left and the right of its axis, and its axis is ~2. */
function sidesOf(e: ResolvedEntity): [string, number][] {
  switch (e.type) {
    case "rectangle": return [["bottom", 0], ["right", 1], ["top", 2], ["left", 3]];
    case "polygon": return Array.from({ length: Math.max(3, Math.round(e.sides)) }, (_, k) => [`s${k}`, k] as [string, number]);
    case "slot": return [["left", 0], ["right", 1], ["axis", SLOT_AXIS]];
    default: return [];
  }
}

const isLineEntity = (e: ResolvedEntity) => e.type === "line" || (e.type === "projected" && e.curve.kind === "line");
const isRoundEntity = (e: ResolvedEntity) =>
  e.type === "circle" || e.type === "arc" || (e.type === "projected" && (e.curve.kind === "circle" || e.curve.kind === "arc"));

/** Where names are looked up while an op runs: the sketch's entities (its own
 *  ids, and the aliases this call gave them) as they are in the draft. */
class Scope {
  byId = new Map<string, ResolvedEntity>();
  constructor(readonly sketchId: string, entities: ResolvedEntity[], readonly alias: Map<string, string>) {
    for (const e of entities) this.byId.set(e.id, e);
  }

  add(e: ResolvedEntity) {
    this.byId.set(e.id, e);
  }

  /** The entity a name means: an alias from this call, or an entity id. */
  entity(name: string, op: number, path: string): ResolvedEntity {
    const id = this.alias.get(name) ?? name;
    const e = this.byId.get(id);
    if (!e) {
      refuse("unknownEntity", `${path}: there is no entity ${JSON.stringify(name)} in this sketch (names are the \`as\` of an entity in this call, or an entity id from sketch_read)`, {
        at: { op, path }, fix: "call sketch_read for the entity ids",
      });
    }
    return e;
  }

  /** A named point: "<entity>.<point>", a point entity's own name, or "origin". */
  point(name: unknown, op: number, path: string): { e: string; p: number } {
    if (typeof name !== "string" || !name) refuse("badRequest", `${path} must be a point name`, { at: { op, path } });
    if (name === "origin") return { e: ORIGIN_ID, p: 0 };
    const dot = name.lastIndexOf(".");
    const ent = this.entity(dot < 0 ? name : name.slice(0, dot), op, path);
    const pts = pointsOf(ent);
    if (dot < 0) {
      if (ent.type === "point" || (ent.type === "projected" && ent.curve.kind === "point")) return { e: ent.id, p: 0 };
      refuse("badRequest", `${path}: ${JSON.stringify(name)} is a ${ent.type}, not a point; name one of its points: ${pts.map(([n]) => `${name}.${n}`).join(", ")}`, { at: { op, path } });
    }
    const which = name.slice(dot + 1);
    const hit = pts.find(([n]) => n === which);
    if (!hit) {
      refuse("badRequest", `${path}: a ${ent.type} has no point ${JSON.stringify(which)}; its points are ${pts.map(([n]) => n).join(", ") || "none"}`, { at: { op, path } });
    }
    return { e: ent.id, p: hit[1] };
  }

  /** A line operand: a line, a shape's side "<shape>.<side>", or an axis. */
  line(name: unknown, op: number, path: string): string {
    if (typeof name !== "string" || !name) refuse("badRequest", `${path} must be a line name`, { at: { op, path } });
    if (name === "xAxis") return ORIGIN_X_ID;
    if (name === "yAxis") return ORIGIN_Y_ID;
    const dot = name.lastIndexOf(".");
    if (dot < 0) {
      const e = this.entity(name, op, path);
      if (isLineEntity(e)) return e.id;
      const sides = sidesOf(e);
      refuse("badRequest", `${path}: ${JSON.stringify(name)} is a ${e.type}, not a line${sides.length ? `; name one of its sides: ${sides.map(([n]) => `${name}.${n}`).join(", ")}` : ""}`, { at: { op, path } });
    }
    const e = this.entity(name.slice(0, dot), op, path);
    const which = name.slice(dot + 1);
    const side = sidesOf(e).find(([n]) => n === which);
    if (!side) {
      const sides = sidesOf(e);
      refuse("badRequest", `${path}: ${JSON.stringify(name)} is not a line: ${sides.length ? `a ${e.type}'s sides are ${sides.map(([n]) => n).join(", ")}` : `a ${e.type} has no sides`} (a point name is not a line)`, { at: { op, path } });
    }
    return `${e.id}~${side[1]}`;
  }

  round(name: unknown, op: number, path: string): string {
    if (typeof name !== "string" || !name) refuse("badRequest", `${path} must be a circle or arc name`, { at: { op, path } });
    const e = this.entity(name, op, path);
    if (!isRoundEntity(e)) refuse("badRequest", `${path}: ${JSON.stringify(name)} is a ${e.type}, not a circle or an arc`, { at: { op, path } });
    return e.id;
  }

  /** What kind of operand a name is, from its spelling and its entity. */
  kind(name: unknown, op: number, path: string): "point" | "line" | "round" {
    if (typeof name !== "string" || !name) refuse("badRequest", `${path} must be a name`, { at: { op, path } });
    if (name === "origin") return "point";
    if (name === "xAxis" || name === "yAxis") return "line";
    const dot = name.lastIndexOf(".");
    const e = this.entity(dot < 0 ? name : name.slice(0, dot), op, path);
    if (dot >= 0) return sidesOf(e).some(([n]) => n === name.slice(dot + 1)) ? "line" : "point";
    if (isLineEntity(e)) return "line";
    if (isRoundEntity(e)) return "round";
    if (e.type === "point" || (e.type === "projected" && e.curve.kind === "point")) return "point";
    return refuse("badRequest", `${path}: ${JSON.stringify(name)} is a ${e.type}; name one of its points (${pointsOf(e).map(([n]) => `${name}.${n}`).join(", ")})${sidesOf(e).length ? ` or sides (${sidesOf(e).map(([n]) => `${name}.${n}`).join(", ")})` : ""}`, { at: { op, path } });
  }
}

// --- values ----------------------------------------------------------------------

/** A size or a dimension value: a number, or an expression that binds it. */
interface Valued {
  value: number;
  /** The expression to bind once the dimension is in the draft. */
  bind?: { expr: string; name?: string; kind: FieldKind };
}

const isPlainNumber = (v: unknown): v is string =>
  typeof v === "string" && isNumericLiteral(v.trim()) && Number.isFinite(Number(v.trim()));

function valueOf(draft: CadDocument, v: unknown, kind: FieldKind, op: number, path: string, rule: "positive" | "nonNegative" | "any"): Valued {
  let out: Valued;
  if (typeof v === "number" || isPlainNumber(v)) {
    out = { value: Number(v) };
  } else if (typeof v === "string" && v.trim()) {
    const c = params.classifyExprInput(draft, spellUnitFractions(v.trim()), kind, null);
    if (!c.ok) refuse("badExpression", `${path}: ${c.error}`, { at: { op, path } });
    out = { value: c.value, bind: { expr: c.expr, kind, ...(c.name ? { name: c.name } : {}) } };
  } else {
    return refuse("badRequest", `${path} takes a number or an expression`, { at: { op, path } });
  }
  if (!Number.isFinite(out.value)) refuse("badRequest", `${path} must be finite`, { at: { op, path } });
  if (rule === "positive" && !(out.value > 0)) refuse("badRequest", `${path} must be greater than 0 (got ${out.value})`, { at: { op, path } });
  if (rule === "nonNegative" && out.value < 0) refuse("badRequest", `${path} must not be negative (got ${out.value})`, { at: { op, path } });
  if (kind === "count" && (!Number.isInteger(out.value) || out.value < 3)) refuse("badRequest", `${path} must be a whole number of at least 3`, { at: { op, path } });
  return out;
}

const p2 = (v: unknown, op: number, path: string): P2 => {
  if (!Array.isArray(v) || v.length !== 2 || !v.every((x) => typeof x === "number" && Number.isFinite(x))) {
    refuse("badRequest", `${path} must be [x, y] in the sketch's mm`, { at: { op, path } });
  }
  return [v[0] as number, v[1] as number];
};

// --- ids --------------------------------------------------------------------------

/** Ids for what an op adds to one sketch: after every id the sketch has, in
 *  each family, and noted in the editor's session counter too, so a sketch
 *  opened later mints nothing that collides. Deterministic, so the dry run
 *  and the commit of one batch hand out the same ids. */
class Ids {
  private next = { e: 0, c: 0 };
  constructor(sk: SketchFeature) {
    const bump = (fam: "e" | "c", id: string | undefined) => {
      const m = id ? new RegExp(`^${fam}(\\d+)$`).exec(id) : null;
      if (m) this.next[fam] = Math.max(this.next[fam], Number(m[1]) + 1);
    };
    for (const e of sk.entities) bump("e", e.id);
    for (const c of sk.constraints ?? []) bump("c", (c as { id?: string }).id);
  }
  entity(): string {
    const id = `e${this.next.e++}`;
    noteEntityId(id);
    return id;
  }
  constraint(): string {
    const id = `c${this.next.c++}`;
    noteConstraintId(id);
    return id;
  }
}

const RESERVED = /^[ecp]\d+$/;

// --- entities ---------------------------------------------------------------------

interface Built {
  ids: Ids;
  /** Constraints to add, with where each came from (for a conflict). */
  constraints: { c: SketchConstraint; label: string; path: string }[];
  binds: { target: ParamTarget; bind: NonNullable<Valued["bind"]>; path: string }[];
  dims: [string, string][];
}

/** One agent entity as the document's entity, plus the dimensions its sizes
 *  are held by. */
function buildEntity(draft: CadDocument, a: AgentEntity, id: string, name: string, sketchId: string, op: number, path: string, out: Built): SketchEntity {
  const c = a.construction === true ? { construction: true } : {};
  const held = (field: string, v: Valued, con: SketchConstraint, cid: string) => {
    const withId = { ...con, id: cid } as SketchConstraint;
    out.constraints.push({ c: withId, label: `${name}.${field}`, path: `${path}.${field}` });
    out.dims.push([`${name}.${field}`, cid]);
    if (v.bind) out.binds.push({ target: { kind: "constraint", sketch: sketchId, constraint: cid }, bind: v.bind, path: `${path}.${field}` });
  };
  const ids = out;
  switch (a.type) {
    case "line": {
      const [x1, y1] = p2(a.from, op, `${path}.from`);
      const [x2, y2] = p2(a.to, op, `${path}.to`);
      if (x1 === x2 && y1 === y2) refuse("badRequest", `${path}: a line needs two different points`, { at: { op, path } });
      return { type: "line", id, x1, y1, x2, y2, ...c };
    }
    case "circle": {
      const [x, y] = p2(a.center, op, `${path}.center`);
      if ((a.diameter === undefined) === (a.radius === undefined)) {
        refuse("badRequest", `${path}: give a circle its diameter OR its radius`, { at: { op, path } });
      }
      if (a.diameter !== undefined) {
        const d = valueOf(draft, a.diameter, "length", op, `${path}.diameter`, "positive");
        held("diameter", d, { type: "diameter", circle: id, value: d.value }, ids.ids.constraint());
        return { type: "circle", id, radius: d.value / 2, x, y, ...c };
      }
      const r = valueOf(draft, a.radius, "length", op, `${path}.radius`, "positive");
      held("radius", r, { type: "radius", e: id, value: r.value }, ids.ids.constraint());
      return { type: "circle", id, radius: r.value, x, y, ...c };
    }
    case "arc": {
      const [x1, y1] = p2(a.from, op, `${path}.from`);
      const [x2, y2] = p2(a.to, op, `${path}.to`);
      const [mx, my] = p2(a.through, op, `${path}.through`);
      if (!circumcenter({ x: x1, y: y1 }, { x: x2, y: y2 }, { x: mx, y: my })) {
        refuse("badRequest", `${path}: from, through and to lie on one line, which is no arc`, { at: { op, path } });
      }
      return { type: "arc", id, x1, y1, x2, y2, mx, my, ...c };
    }
    case "rectangle": {
      if ((a.corner === undefined) === (a.center === undefined)) {
        refuse("badRequest", `${path}: place a rectangle by its bottom-left \`corner\` OR its \`center\``, { at: { op, path } });
      }
      const w = valueOf(draft, a.width, "length", op, `${path}.width`, "positive");
      const h = valueOf(draft, a.height, "length", op, `${path}.height`, "positive");
      const [px, py] = p2(a.corner ?? a.center, op, `${path}.${a.corner !== undefined ? "corner" : "center"}`);
      const x = a.corner !== undefined ? px + w.value / 2 : px;
      const y = a.corner !== undefined ? py + h.value / 2 : py;
      // directDims.lockDimFor: the width on the bottom edge, the height on the left
      held("width", w, { type: "distance", line: `${id}~0`, value: w.value }, ids.ids.constraint());
      held("height", h, { type: "distance", line: `${id}~3`, value: h.value }, ids.ids.constraint());
      return { type: "rectangle", id, width: w.value, height: h.value, x, y, ...c };
    }
    case "slot": {
      const [x1, y1] = p2(a.from, op, `${path}.from`);
      const [x2, y2] = p2(a.to, op, `${path}.to`);
      if (x1 === x2 && y1 === y2) refuse("badRequest", `${path}: a slot's two end centres must differ`, { at: { op, path } });
      const w = valueOf(draft, a.width, "length", op, `${path}.width`, "positive");
      // a slot's width is a field of its own (no constraint form holds it)
      if (w.bind) out.binds.push({ target: { kind: "entity", sketch: sketchId, entity: id, field: "width" }, bind: w.bind, path: `${path}.width` });
      return { type: "slot", id, x1, y1, x2, y2, width: w.value, ...c };
    }
    case "polygon": {
      const [x, y] = p2(a.center, op, `${path}.center`);
      const r = valueOf(draft, a.radius, "length", op, `${path}.radius`, "positive");
      const sides = valueOf(draft, a.sides, "count", op, `${path}.sides`, "positive");
      if (sides.bind) out.binds.push({ target: { kind: "entity", sketch: sketchId, entity: id, field: "sides" }, bind: sides.bind, path: `${path}.sides` });
      const angle = a.angle === undefined ? 0 : (a.angle as number);
      // directDims.lockDimFor: centre to the first corner
      held("radius", r, { type: "p2pDistance", e1: id, p1: POLYGON_CENTRE, e2: id, p2: 0, value: r.value }, ids.ids.constraint());
      return { type: "polygon", id, x, y, radius: r.value, sides: sides.value, angle, ...c };
    }
    case "point": {
      const [x, y] = p2(a.at, op, `${path}.at`);
      return { type: "point", id, x, y, ...c };
    }
  }
  return refuse("badRequest", `${path}.type ${JSON.stringify(a.type)} is not an entity an agent can draw`, { at: { op, path: `${path}.type` } });
}

// --- constraints ------------------------------------------------------------------

const KIND_OF_VALUE = (type: string): FieldKind => (type === "angle" ? "angle" : "length");

/** One agent constraint as the document's constraint. */
function buildConstraint(draft: CadDocument, a: AgentConstraint, scope: Scope, ids: Ids, op: number, path: string, out: Built): void {
  const at = (k: string) => `${path}.${k}`;
  const push = (c: SketchConstraint): void => {
    out.constraints.push({ c, label: path, path });
  };
  const dim = (c: Record<string, unknown>, rule: "positive" | "nonNegative" | "any") => {
    const v = valueOf(draft, a.value, KIND_OF_VALUE(String(c.type)), op, at("value"), rule);
    const cid = ids.constraint();
    out.constraints.push({ c: { ...c, value: v.value, id: cid } as unknown as SketchConstraint, label: typeof a.as === "string" ? a.as : path, path });
    if (typeof a.as === "string") out.dims.push([a.as, cid]);
    if (v.bind) out.binds.push({ target: { kind: "constraint", sketch: scope.sketchId, constraint: cid }, bind: v.bind, path: at("value") });
  };
  const two = (k1: string, k2: string) => {
    if (a[k1] === undefined || a[k2] === undefined) refuse("badRequest", `${path} needs ${k1} and ${k2}`, { at: { op, path } });
  };
  switch (a.type) {
    case "coincident": {
      two("a", "b");
      const p = scope.point(a.a, op, at("a")), q = scope.point(a.b, op, at("b"));
      return push({ type: "coincident", e1: p.e, p1: p.p, e2: q.e, p2: q.p });
    }
    case "horizontal":
    case "vertical": {
      if (a.line !== undefined) {
        if (a.a !== undefined || a.b !== undefined) refuse("badRequest", `${path}: give a line, or two points a and b, not both`, { at: { op, path } });
        return push({ type: a.type, line: scope.line(a.line, op, at("line")) });
      }
      two("a", "b");
      const p = scope.point(a.a, op, at("a")), q = scope.point(a.b, op, at("b"));
      return push({ type: a.type === "horizontal" ? "pointsHorizontal" : "pointsVertical", e1: p.e, p1: p.p, e2: q.e, p2: q.p });
    }
    case "parallel":
    case "perpendicular":
    case "collinear":
      two("a", "b");
      return push({ type: a.type, l1: scope.line(a.a, op, at("a")), l2: scope.line(a.b, op, at("b")) });
    case "equal": {
      two("a", "b");
      const ka = scope.kind(a.a, op, at("a")), kb = scope.kind(a.b, op, at("b"));
      if (ka === "line" && kb === "line") return push({ type: "equal", l1: scope.line(a.a, op, at("a")), l2: scope.line(a.b, op, at("b")) });
      if (ka === "round" && kb === "round") return push({ type: "equalRadius", a: scope.round(a.a, op, at("a")), b: scope.round(a.b, op, at("b")) });
      return refuse("badRequest", `${path}: equal takes two lines (same length) or two circles/arcs (same radius), not a ${ka} and a ${kb}`, { at: { op, path } });
    }
    case "tangent": {
      two("a", "b");
      const ka = scope.kind(a.a, op, at("a")), kb = scope.kind(a.b, op, at("b"));
      if (ka === "point" || kb === "point" || (ka === "line" && kb === "line")) {
        refuse("badRequest", `${path}: tangent takes a line and a circle/arc, or two circles/arcs (got a ${ka} and a ${kb})`, { at: { op, path } });
      }
      const id = (k: string, kind: string) => (kind === "line" ? scope.line(a[k], op, at(k)) : scope.round(a[k], op, at(k)));
      return push({ type: "tangent2", a: id("a", ka), b: id("b", kb) });
    }
    case "concentric":
      two("a", "b");
      return push({ type: "concentric", c1: scope.round(a.a, op, at("a")), c2: scope.round(a.b, op, at("b")) });
    case "midpoint": {
      const p = scope.point(a.point, op, at("point"));
      return push({ type: "midpoint", e: p.e, p: p.p, line: scope.line(a.line, op, at("line")) });
    }
    case "on": {
      const p = scope.point(a.point, op, at("point"));
      const k = scope.kind(a.curve, op, at("curve"));
      if (k === "point") refuse("badRequest", `${path}.curve must be a line or a circle/arc; for two points use coincident`, { at: { op, path: at("curve") } });
      return push({ type: "pointOn", e: p.e, p: p.p, curve: k === "line" ? scope.line(a.curve, op, at("curve")) : scope.round(a.curve, op, at("curve")) });
    }
    case "symmetric": {
      two("a", "b");
      const p = scope.point(a.a, op, at("a")), q = scope.point(a.b, op, at("b"));
      return push({ type: "symmetric", e1: p.e, p1: p.p, e2: q.e, p2: q.p, line: scope.line(a.line, op, at("line")) });
    }
    case "fix": {
      const p = scope.point(a.point, op, at("point"));
      return push({ type: "fix", e: p.e, p: p.p });
    }
    case "distance": {
      const ka = scope.kind(a.a, op, at("a"));
      if (a.b === undefined) {
        if (a.axis !== undefined) refuse("badRequest", `${path}: an x or y distance is between two points`, { at: { op, path: at("axis") } });
        if (ka !== "line") refuse("badRequest", `${path}: a distance with only \`a\` is a line's length, and ${JSON.stringify(a.a)} is a ${ka}; give \`b\` for a distance between two things`, { at: { op, path: at("b") } });
        return dim({ type: "distance", line: scope.line(a.a, op, at("a")) }, "positive");
      }
      const kb = scope.kind(a.b, op, at("b"));
      if (a.axis !== undefined && !(ka === "point" && kb === "point")) {
        refuse("badRequest", `${path}: an x or y distance is between two points (got a ${ka} and a ${kb})`, { at: { op, path: at("axis") } });
      }
      // the concrete constraint, from what the two operands are (plan 2.7)
      if (ka === "point" && kb === "point") {
        const p = scope.point(a.a, op, at("a")), q = scope.point(a.b, op, at("b"));
        const type = a.axis === "x" ? "p2pDistanceX" : a.axis === "y" ? "p2pDistanceY" : "p2pDistance";
        return dim({ type, e1: p.e, p1: p.p, e2: q.e, p2: q.p }, a.axis ? "any" : "positive");
      }
      const [pk, other, pkey, okey] = ka === "point" ? [ka, kb, "a", "b"] : kb === "point" ? [kb, ka, "b", "a"] : [null, null, "", ""];
      if (pk) {
        const p = scope.point(a[pkey], op, at(pkey));
        if (other === "line") return dim({ type: "p2lDistance", e: p.e, p: p.p, line: scope.line(a[okey], op, at(okey)) }, "nonNegative");
        return dim({ type: "p2cDistance", e: p.e, p: p.p, circle: scope.round(a[okey], op, at(okey)) }, "nonNegative");
      }
      if (ka === "round" && kb === "round") return dim({ type: "c2cDistance", c1: scope.round(a.a, op, at("a")), c2: scope.round(a.b, op, at("b")) }, "nonNegative");
      if (ka === "line" && kb === "line") {
        return refuse("badRequest", `${path}: the distance between two lines is from a POINT of one to the other line: {"type":"distance","a":"<line>.start","b":"<other line>"}, with a parallel constraint if they must stay parallel`, { at: { op, path } });
      }
      const [cn, ln] = ka === "round" ? ["a", "b"] : ["b", "a"];
      return dim({ type: "c2lDistance", circle: scope.round(a[cn], op, at(cn)), line: scope.line(a[ln], op, at(ln)) }, "nonNegative");
    }
    case "diameter": {
      const id = scope.round(a.circle, op, at("circle"));
      if (scope.byId.get(id)?.type !== "circle") refuse("badRequest", `${path}: an arc is dimensioned by its radius`, { at: { op, path: at("circle") } });
      return dim({ type: "diameter", circle: id }, "positive");
    }
    case "radius":
      return dim({ type: "radius", e: scope.round(a.circle, op, at("circle")) }, "positive");
    case "angle":
      two("a", "b");
      return dim({ type: "angle", l1: scope.line(a.a, op, at("a")), l2: scope.line(a.b, op, at("b")) }, "any");
  }
  refuse("badRequest", `${path}.type ${JSON.stringify(a.type)} is not a constraint an agent can add`, { at: { op, path: `${path}.type` } });
}

// --- the ops ------------------------------------------------------------------------

/** Where a sketch on `on` lies: its plane, and what keeps it there. */
function placeOn(draft: CadDocument, on: SketchOn, ctx: OpContext, op: number): { plane: PlaneSpec; planeId?: string; face?: Selector } {
  const path = `ops[${op}].on`;
  if (typeof on === "string") return { plane: on };
  if ("datum" in on) {
    const { f } = featureAt(draft, ctx, on.datum, op, `${path}.datum`);
    if (f.type !== "datumPlane") refuse("badRequest", `${path}.datum: ${f.id} is a ${f.type}, not a construction plane`, { at: { op, path: `${path}.datum` } });
    return { plane: datumPlaneDef(f as Extract<Feature, { type: "datumPlane" }>, ctx.planes as Record<string, PlaneDef> | undefined), planeId: f.id };
  }
  const where = `${path}.face`;
  const fp = ctx.facePoints.get(where);
  // the face was resolved before the batch ran (apply.facePoints); a missing
  // one is a reference that could not be (refused there already)
  if (!fp) refuse("unknownReference", `${where} could not be resolved`, { at: { op, path: where } });
  const sel = toSelector(on.face, "face", ctx.issued, op, where, ctx.bodies);
  ctx.used.push({ op, field: where, sel });
  // the point a click would have picked, so the sketch follows its face the
  // GH #52 way (geom_select.resolve_face_on_plane reads it)
  return {
    plane: planeFromFace(fp.normal, fp.point),
    face: { kind: "face", by: "nearest", point: fp.point, body: fp.body } as Selector,
  };
}

export function frameOf(spec: PlaneSpec): Frame {
  const sp = new SketchPlane(spec);
  const r = (v: { x: number; y: number; z: number }): [number, number, number] => [v.x, v.y, v.z].map((x) => Math.round(x * 1e9) / 1e9 + 0) as [number, number, number];
  return { origin: r(sp.origin), xdir: r(sp.u), ydir: r(sp.v), normal: r(sp.n) };
}

/** Entities and constraints into `sk` (in the draft), every name resolved,
 *  every size held and bound. Returns what was added, for the report. */
function addTo(draft: CadDocument, sk: SketchFeature, o: { entities?: AgentEntity[]; constraints?: AgentConstraint[] }, op: number, ctx: OpContext, ids: Ids): { added: string[]; built: Built } {
  const aliases = ctx.entityAliases.get(sk.id) ?? new Map<string, string>();
  ctx.entityAliases.set(sk.id, aliases);
  const scope = new Scope(sk.id, [...originGeometry(), ...resolveRealEntities(sk, draft.parameters)], aliases);
  const built: Built = { constraints: [], binds: [], dims: [], ids };
  const added: string[] = [];
  (o.entities ?? []).forEach((a, k) => {
    const path = `ops[${op}].entities[${k}]`;
    if (a.as !== undefined) {
      if (aliases.has(a.as)) refuse("badRequest", `${path}.as ${JSON.stringify(a.as)} is already used in this sketch in this call`, { at: { op, path: `${path}.as` } });
      if (RESERVED.test(a.as) || scope.byId.has(a.as)) refuse("badRequest", `${path}.as ${JSON.stringify(a.as)} looks like an id; pick a name such as "base" or "hole1"`, { at: { op, path: `${path}.as` } });
    }
    const id = ids.entity();
    const e = buildEntity(draft, a, id, a.as ?? id, sk.id, op, path, built);
    sk.entities.push(e);
    if (a.as !== undefined) aliases.set(a.as, id);
    scope.add(resolveRealEntities({ ...sk, entities: [e] }, draft.parameters)[0]!);
    added.push(id);
  });
  (o.constraints ?? []).forEach((a, k) => buildConstraint(draft, a, scope, ids, op, `ops[${op}].constraints[${k}]`, built));
  const count = ctx.added.get(sk.id) ?? { entities: 0, constraints: 0 };
  count.entities += added.length;
  count.constraints += built.constraints.length;
  ctx.added.set(sk.id, count);
  if (count.entities > MAX_ENTITIES || count.constraints > MAX_CONSTRAINTS) {
    refuse("limitExceeded", `ops[${op}]: one call may add at most ${MAX_ENTITIES} entities and ${MAX_CONSTRAINTS} constraints to a sketch (this adds ${count.entities} and ${count.constraints})`, { at: { op, path: `ops[${op}]` } });
  }
  const dims = ctx.dimAliases.get(sk.id) ?? new Map<string, string>();
  ctx.dimAliases.set(sk.id, dims);
  for (const [name, cid] of built.dims) {
    if (dims.has(name)) refuse("badRequest", `ops[${op}]: the dimension name ${JSON.stringify(name)} is already used in this sketch in this call`, { at: { op, path: `ops[${op}]` } });
    dims.set(name, cid);
  }
  sk.constraints = [...(sk.constraints ?? []), ...built.constraints.map((x) => x.c)];
  return { added, built };
}

/** Bind every expression an op gave a size or a dimension, now that the
 *  dimension is in the draft. `name=expr` makes a parameter of that name. */
function commitBinds(draft: CadDocument, binds: Built["binds"], op: number) {
  const made = new Set<string>();
  for (const b of binds) {
    if (b.bind.name) {
      if (made.has(b.bind.name) || params.defsOf(draft)[b.bind.name]) {
        refuse("badName", `${b.path}: parameter ${b.bind.name} already exists; use its name alone to follow it`, { at: { op, path: b.path } });
      }
      made.add(b.bind.name);
      params.commitNamedFieldExpr(draft, b.target, b.bind.name, b.bind.expr, b.bind.kind);
    } else {
      params.commitFieldExpr(draft, b.target, b.bind.expr, b.bind.kind);
    }
  }
}

/** A constraint as the refusal names it: the path or name this call gave
 *  it, or its id / index in the sketch. */
function constraintLabel(sk: SketchFeature, i: number, fresh: Map<number, string>): string {
  const own = fresh.get(i);
  if (own) return own;
  const c = sk.constraints?.[i];
  const id = c && isDimConstraint(c) ? (c as { id?: string }).id : undefined;
  return `existing ${c?.type ?? "constraint"} ${id ?? `#${i}`}`;
}

/** Solve `sk` (in the draft) with the parameter values the batch has given so
 *  far, refuse a sketch that cannot hold, and write it back solved. */
async function solveInDraft(draft: CadDocument, sk: SketchFeature, ctx: OpContext, op: number, fresh: Map<number, string>): Promise<SolveOutcome> {
  // the values the parameters have after this batch's edits, on a probe that
  // holds only this sketch: the full recompute runs once, in transact
  const probe: CadDocument = { parameters: { ...draft.parameters }, paramDefs: structuredClone(draft.paramDefs ?? {}), features: [structuredClone(sk)] };
  params.recompute(probe);
  const now = probe.features[0] as SketchFeature;
  let r: SolveOutcome;
  try {
    r = await ctx.solve(now, probe.parameters, boundShapeFields(probe, sk.id));
  } catch (e) {
    if (e instanceof SolverUnavailable) {
      return refuse("solverUnavailable", "the sketch solver could not start in this app, so nothing a sketch's constraints decide can be worked out; nothing was changed");
    }
    throw e;
  }
  if (!r.ok) {
    const named = r.conflicts.map((i) => constraintLabel(now, i, fresh));
    refuse("sketchConflict", named.length
      ? `the constraints of sketch ${sk.id} cannot all hold: ${named.join("; ")} fight each other. Remove or change one of them`
      : `sketch ${sk.id} does not solve${r.reason ? `: ${r.reason}` : ""}; its constraints and sizes cannot all hold`, {
      at: { op, path: [...fresh].find(([i]) => r.conflicts.includes(i))?.[1] ?? `ops[${op}]` },
      details: { conflicting: r.conflicts.map((i) => ({ index: i, constraint: constraintLabel(now, i, fresh) })) },
    });
  }
  // the solved geometry, the values recompute writes, and nothing else
  sk.entities = r.entities;
  if (now.constraints?.length) sk.constraints = now.constraints;
  else delete sk.constraints;
  return r;
}

function report(sk: SketchFeature, op: number, alias: string | undefined, r: SolveOutcome, fresh: Map<number, string>, added: string[], ctx: OpContext, plane: PlaneSpec): SketchReport {
  const aliases = ctx.entityAliases.get(sk.id) ?? new Map();
  const back = new Map([...aliases].map(([a, id]) => [id, a]));
  // solved, so every coordinate is a plain number
  const ents = resolveRealEntities(sk, {});
  const byId = new Map(ents.map((e) => [e.id, e]));
  const points: Record<string, P2> = {};
  let n = 0;
  for (const id of added) {
    const e = byId.get(id);
    if (!e) continue;
    const refs = dimRefPoints(e);
    for (const [name, p] of pointsOf(e)) {
      const q = refs.find((x) => x.p === p)?.pos;
      if (q && n++ < 400) points[`${back.get(id) ?? id}.${name}`] = [round6(q.x), round6(q.y)];
    }
  }
  return {
    op,
    id: sk.id,
    ...(alias ? { alias } : {}),
    dof: r.dof,
    overDefined: r.overDefined.map((i) => constraintLabel(sk, i, fresh)),
    frame: frameOf(plane),
    entityIds: Object.fromEntries([...aliases].filter(([, id]) => added.includes(id))),
    dimensionIds: Object.fromEntries(ctx.dimAliases.get(sk.id) ?? []),
    ...(n ? { points } : {}),
    ...(n > 400 ? { pointsOmitted: `${n - 400} more points: sketch_read has them all` } : {}),
  };
}

const round6 = (x: number) => Math.round(x * 1e6) / 1e6 + 0;

function freshLabels(sk: SketchFeature, built: Built): Map<number, string> {
  const base = (sk.constraints?.length ?? 0) - built.constraints.length;
  return new Map(built.constraints.map((x, k) => [base + k, x.label]));
}

async function createSketch(draft: CadDocument, o: Extract<SketchOp, { op: "sketch.create" }>, i: number, ctx: OpContext): Promise<void> {
  if (o.as && ctx.aliases.has(o.as)) refuse("badRequest", `ops[${i}].as ${JSON.stringify(o.as)} is already used in this call`, { at: { op: i, path: `ops[${i}].as` } });
  if (o.as && draft.features.some((f) => f.id === o.as)) refuse("badRequest", `ops[${i}].as ${JSON.stringify(o.as)} is already a feature id; pick another alias`, { at: { op: i, path: `ops[${i}].as` } });
  if (!o.entities.length) refuse("badRequest", `ops[${i}].entities is empty: a sketch needs something drawn in it`, { at: { op: i, path: `ops[${i}].entities` } });
  const where = placeOn(draft, o.on, ctx, i);
  const id = nextIdIn(draft, ctx);
  const sk: SketchFeature = {
    id, type: "sketch", plane: where.plane,
    ...(where.planeId ? { planeId: where.planeId } : {}),
    ...(where.face ? { face: where.face } : {}),
    entities: [],
    ...(o.name ? { name: o.name } : {}),
  };
  draft.features.push(sk);
  const { added, built } = addTo(draft, sk, o, i, ctx, new Ids(sk));
  commitBinds(draft, built.binds, i);
  const fresh = freshLabels(sk, built);
  const r = await solveInDraft(draft, sk, ctx, i, fresh);
  if (o.as) ctx.aliases.set(o.as, id);
  ctx.created.push({ ...(o.as ? { alias: o.as } : {}), id, type: "sketch" });
  ctx.createdAt.set(id, i);
  ctx.touched.add(id);
  ctx.sketches.push(report(sk, i, o.as, r, fresh, added, ctx, where.plane));
}

/** Later features that extrude, revolve or sweep a profile bounded by `eid`:
 *  removing it would leave them to fall back on a stored point, which picks
 *  whatever area now covers it, silently. */
function profileUsers(draft: CadDocument, sketchId: string, eid: string): string[] {
  return draft.features
    .filter(isAreaFeature)
    .filter((x) => areaSketchOf(x) === sketchId)
    .filter((x) => (x.regionEntities ?? []).some((g) => g.includes(eid)) || (x.regionHoleEntities ?? []).some((h) => h.some((g) => g.includes(eid))))
    .map((f) => f.id);
}

/** A dimension's new value, through its parameter when one drives it (the
 *  feature.set rule: a number on a plain-number parameter changes the
 *  parameter, a number on an expression-bound one is refused). "theirs": the
 *  change went to a parameter whose change needs consent (paramConsent), which
 *  asks as param.set on it would; the user's features it moves go in `moves`. */
function setValue(draft: CadDocument, target: ParamTarget, kind: FieldKind, holder: Record<string, unknown>, field: string, raw: unknown, op: number, path: string, ctx: OpContext, rule: "positive" | "nonNegative" | "any", moves: string[]): false | "own" | "theirs" {
  const bound = params.boundParam(draft, target);
  const consent = bound !== null ? paramConsent(draft, ctx, bound) : { ask: false, moves: [] };
  const ask = consent.ask ? "theirs" : "own";
  const changed = () => {
    for (const m of consent.moves) if (!moves.includes(m)) moves.push(m);
    return ask;
  };
  if (typeof raw === "number" || isPlainNumber(raw)) {
    const n = valueOf(draft, raw, kind, op, path, rule).value;
    if (bound) {
      const def = params.defsOf(draft)[bound]!;
      if (!isNumericLiteral(def.expr)) {
        refuse("fieldBound", `${path} is driven by parameter ${bound} (= ${def.expr}), so a number written here would not stick; change what it uses, or give it a new expression`, {
          at: { op, path }, fix: JSON.stringify({ op: "param.set", name: bound, expr: "<new expression>" }), details: { parameter: bound, expr: def.expr },
        });
      }
      if (Number(def.expr) === n) return false;
      def.expr = String(n);
      def.value = n;
      ctx.notes.push(`${path} is driven by parameter ${bound}; the change went to ${bound}, so everything else ${bound} drives follows`);
      return changed();
    }
    if (holder[field] === n) return false;
    holder[field] = n;
    return "own";
  }
  if (typeof raw !== "string" || !raw.trim()) refuse("badRequest", `${path} takes a number or an expression`, { at: { op, path } });
  // the text already there keeps its saved reading (parse.spellUnitFractions)
  if (bound && params.defsOf(draft)[bound]!.expr === (raw as string).trim()) {
    const spelled = oldFractionReading((raw as string).trim());
    if (spelled) ctx.notes.push(savedReadingNote(bound, params.defsOf(draft)[bound]!.value, spelled));
    return false;
  }
  const c = params.classifyExprInput(draft, spellUnitFractions((raw as string).trim()), kind, bound);
  if (!c.ok) refuse("badExpression", `${path}: ${c.error}`, { at: { op, path } });
  if (c.ok) {
    valueOf(draft, c.value, kind, op, path, rule);
    if (!c.name && bound && params.defsOf(draft)[bound]!.expr === c.expr) return false;
    if (c.name && bound) noteParamRename(ctx, bound, c.name);
    if (c.name) params.commitNamedFieldExpr(draft, target, c.name, c.expr, kind);
    else params.commitFieldExpr(draft, target, c.expr, kind);
    holder[field] = c.value;
  }
  return changed();
}

async function editSketch(draft: CadDocument, o: Extract<SketchOp, { op: "sketch.edit" }>, i: number, ctx: OpContext): Promise<void> {
  const { f, index } = featureAt(draft, ctx, o.id, i, `ops[${i}].id`);
  if (f.type !== "sketch") refuse("badRequest", `ops[${i}].id: ${f.id} is a ${f.type}, not a sketch`, { at: { op: i, path: `ops[${i}].id` } });
  if (ctx.openSketchId === f.id) {
    refuse("userBusy", `ops[${i}].id: the user has sketch ${f.id} open in the editor; it is written back when they finish, so an edit now would be lost`, { at: { op: i, path: `ops[${i}].id` }, details: { tool: "sketch" } });
  }
  const sk = structuredClone(f) as SketchFeature;
  const before = JSON.stringify(sk) + JSON.stringify(draft.paramDefs ?? {});
  const changes: string[] = [];
  const ids = new Ids(sk);

  // removals, against the sketch as sketch_read showed it
  const goneEnts = new Set<string>();
  for (const [k, eid] of (o.remove?.entities ?? []).entries()) {
    const path = `ops[${i}].remove.entities[${k}]`;
    const id = ctx.entityAliases.get(sk.id)?.get(eid) ?? eid;
    if (!sk.entities.some((e) => e.id === id)) refuse("unknownEntity", `${path}: sketch ${sk.id} has no entity ${JSON.stringify(eid)}`, { at: { op: i, path }, fix: "call sketch_read for the entity ids" });
    const users = profileUsers(draft, sk.id, id);
    if (users.length) {
      refuse("entityInUse", `${path}: ${id} bounds a profile that ${users.join(", ")} ${users.length > 1 ? "are" : "is"} made from; removing it would leave that feature to pick an area by a stored point, silently. Delete or rebuild ${users.length > 1 ? "those" : "that"} first`, { at: { op: i, path }, details: { features: users } });
    }
    if ((sk.patterns ?? []).some((p) => "sources" in p && p.sources.includes(id))) {
      refuse("entityInUse", `${path}: a pattern in this sketch copies ${id}`, { at: { op: i, path } });
    }
    if ((sk.patterns ?? []).some((p) => p.type === "patternPath" && p.path.includes(id))) {
      refuse("entityInUse", `${path}: a pattern in this sketch runs along ${id}`, { at: { op: i, path } });
    }
    goneEnts.add(id);
  }
  const goneCons = new Set<number>();
  for (const [k, ref] of (o.remove?.constraints ?? []).entries()) {
    const path = `ops[${i}].remove.constraints[${k}]`;
    const list = sk.constraints ?? [];
    const at = typeof ref === "number" ? ref : list.findIndex((c) => (c as { id?: string }).id === (ctx.dimAliases.get(sk.id)?.get(ref) ?? ref));
    if (!(at >= 0 && at < list.length && Number.isInteger(at))) {
      refuse("unknownConstraint", `${path}: sketch ${sk.id} has no constraint ${JSON.stringify(ref)} (a dimension id, or an index from sketch_read)`, { at: { op: i, path }, fix: "call sketch_read for the constraints" });
    }
    goneCons.add(at);
  }
  if (goneEnts.size || goneCons.size) {
    const list = sk.constraints ?? [];
    // a constraint naming a removed entity goes with it, as in the editor
    sk.constraints = list.filter((c, k) => !goneCons.has(k) && !constraintEntityIds(c).some((id) => goneEnts.has(id)));
    sk.entities = sk.entities.filter((e) => !goneEnts.has(e.id ?? ""));
    changes.push(t("agent.ask.sketchRemove", { entities: goneEnts.size, constraints: list.length - sk.constraints.length }));
  }
  draft.features[index] = sk;

  // values; one a parameter of the USER's drives asks, as param.set on it does
  let theirs = false;
  const moves: string[] = [];
  for (const [key, raw] of Object.entries(o.values ?? {})) {
    const path = `ops[${i}].values.${key}`;
    const cid = ctx.dimAliases.get(sk.id)?.get(key) ?? key;
    const con = (sk.constraints ?? []).find((c) => isDimConstraint(c) && (c as { id?: string }).id === cid);
    let changed: false | "own" | "theirs";
    if (con) {
      if (isDriven(con)) refuse("badRequest", `${path}: ${cid} is a reference dimension; it measures and drives nothing`, { at: { op: i, path } });
      const rule = con.type === "p2pDistanceX" || con.type === "p2pDistanceY" || con.type === "angle" ? "any" : con.type === "distance" || con.type === "p2pDistance" || con.type === "diameter" || con.type === "radius" ? "positive" : "nonNegative";
      changed = setValue(draft, { kind: "constraint", sketch: sk.id, constraint: cid }, KIND_OF_VALUE(con.type), con as unknown as Record<string, unknown>, "value", raw, i, path, ctx, rule, moves);
    } else {
      const dot = key.lastIndexOf(".");
      const eid = dot > 0 ? (ctx.entityAliases.get(sk.id)?.get(key.slice(0, dot)) ?? key.slice(0, dot)) : "";
      const field = key.slice(dot + 1);
      const ent = sk.entities.find((e) => e.id === eid);
      // A polygon's side count is not offered: a new count renumbers its
      // sides and corners, which re-aims what names them (rebindPolygonSides),
      // and an agent is better off drawing the polygon it means again.
      if (!(ent && ent.type === "slot" && field === "width")) {
        refuse("unknownDimension", `${path}: sketch ${sk.id} has no dimension ${JSON.stringify(key)}; values takes a dimension id (sketch_read lists them, and so does the answer that made it), or "<slot>.width"`, { at: { op: i, path }, fix: "call sketch_read for the dimensions" });
      }
      changed = setValue(draft, { kind: "entity", sketch: sk.id, entity: eid, field }, "length", ent as unknown as Record<string, unknown>, field, raw, i, path, ctx, "positive", moves);
    }
    if (changed === "theirs") theirs = true;
    if (changed) changes.push(t("agent.ask.sketchValue", { dimension: key, to: String(raw) }));
  }

  const { added, built } = addTo(draft, sk, o, i, ctx, ids);
  if (added.length || built.constraints.length) changes.push(t("agent.ask.sketchAdd", { entities: added.length, constraints: built.constraints.length }));
  commitBinds(draft, built.binds, i);
  if (JSON.stringify(sk) + JSON.stringify(draft.paramDefs ?? {}) === before) {
    ctx.noops.push(i);
    return;
  }
  const fresh = freshLabels(sk, built);
  const r = await solveInDraft(draft, sk, ctx, i, fresh);
  if (!ownsFeature(ctx, sk.id) || theirs) {
    // the request is about this feature already: name the OTHER ones that move
    const self = featureWords(sk, index);
    ctx.asks.push(withMoves(t("agent.ask.change", { feature: self, changes: changes.join("; ") }), moves.filter((m) => m !== self)));
  }
  ctx.touched.add(sk.id);
  ctx.sketches.push(report(sk, i, undefined, r, fresh, added, ctx, planeOf(sk, ctx.planes as Record<string, PlaneDef> | undefined, draft.features)));
}

export async function applySketchOp(draft: CadDocument, o: SketchOp, i: number, ctx: OpContext): Promise<void> {
  if (o.op === "sketch.create") return createSketch(draft, o, i, ctx);
  return editSketch(draft, o, i, ctx);
}

// --- reading -------------------------------------------------------------------------

/** A point's name as an agent writes it. */
function pointName(byId: Map<string, ResolvedEntity>, e: string, p: number): string {
  if (e === ORIGIN_ID) return "origin";
  const ent = byId.get(e);
  if (!ent) return `${e}#${p}`;
  if (ent.type === "point") return e;
  const hit = pointsOf(ent).find(([, k]) => k === p);
  // a circle resolves every index to its centre (dimRefPoints)
  return hit ? `${e}.${hit[0]}` : ent.type === "circle" ? `${e}.center` : `${e}#${p}`;
}

function lineName(byId: Map<string, ResolvedEntity>, id: string): string {
  if (id === ORIGIN_X_ID) return "xAxis";
  if (id === ORIGIN_Y_ID) return "yAxis";
  const cut = id.indexOf("~");
  if (cut < 0) return id;
  const base = byId.get(id.slice(0, cut));
  const k = Number(id.slice(cut + 1));
  const side = base ? sidesOf(base).find(([, j]) => j === k) : undefined;
  return side ? `${id.slice(0, cut)}.${side[0]}` : id;
}

/** One document constraint in the agent's vocabulary (what sketch.edit
 *  takes), or its raw form when there is no agent spelling for it. */
function agentConstraint(c: SketchConstraint, byId: Map<string, ResolvedEntity>): Record<string, unknown> {
  const P = (e: string, p: number) => pointName(byId, e, p);
  const L = (id: string) => lineName(byId, id);
  const v = (x: Record<string, unknown>) => ({ ...x, ...("value" in c ? { value: (c as { value: number }).value } : {}), ...(isDriven(c) ? { reference: true } : {}) });
  switch (c.type) {
    case "coincident": return { type: "coincident", a: P(c.e1, c.p1), b: P(c.e2, c.p2) };
    case "horizontal": case "vertical": return { type: c.type, line: L(c.line) };
    case "pointsHorizontal": return { type: "horizontal", a: P(c.e1, c.p1), b: P(c.e2, c.p2) };
    case "pointsVertical": return { type: "vertical", a: P(c.e1, c.p1), b: P(c.e2, c.p2) };
    case "parallel": case "perpendicular": case "equal": case "collinear": return { type: c.type, a: L(c.l1), b: L(c.l2) };
    case "equalRadius": return { type: "equal", a: c.a, b: c.b };
    case "tangent": return { type: "tangent", a: L(c.line), b: c.circle };
    case "tangent2": return { type: "tangent", a: L(c.a), b: L(c.b) };
    case "concentric": return { type: "concentric", a: c.c1, b: c.c2 };
    case "midpoint": return { type: "midpoint", point: P(c.e, c.p), line: L(c.line) };
    case "pointOn": return { type: "on", point: P(c.e, c.p), curve: L(c.curve) };
    case "symmetric": return { type: "symmetric", a: P(c.e1, c.p1), b: P(c.e2, c.p2), line: L(c.line) };
    case "fix": return { type: "fix", point: P(c.e, c.p) };
    case "distance": return v({ type: "distance", a: L(c.line) });
    case "p2pDistance": return v({ type: "distance", a: P(c.e1, c.p1), b: P(c.e2, c.p2) });
    case "p2pDistanceX": return v({ type: "distance", a: P(c.e1, c.p1), b: P(c.e2, c.p2), axis: "x" });
    case "p2pDistanceY": return v({ type: "distance", a: P(c.e1, c.p1), b: P(c.e2, c.p2), axis: "y" });
    case "p2lDistance": return v({ type: "distance", a: P(c.e, c.p), b: L(c.line) });
    case "p2cDistance": return v({ type: "distance", a: P(c.e, c.p), b: c.circle });
    case "c2cDistance": return v({ type: "distance", a: c.c1, b: c.c2 });
    case "c2lDistance": return v({ type: "distance", a: c.circle, b: L(c.line) });
    case "diameter": return v({ type: "diameter", circle: c.circle });
    case "radius": return v({ type: "radius", circle: c.e });
    case "angle": return v({ type: "angle", a: L(c.l1), b: L(c.l2) });
    default: return { type: c.type, raw: c, note: "no agent spelling: read only" };
  }
}

const xy = (x: number, y: number): P2 => [round6(x), round6(y)];

/** One entity in the agent's shapes, with every named point. */
function agentEntity(e: ResolvedEntity): Record<string, unknown> {
  const pts = Object.fromEntries(pointsOf(e).flatMap(([name, p]) => {
    const q = dimRefPoints(e).find((r) => r.p === p)?.pos;
    return q ? [[name, xy(q.x, q.y)]] : [];
  }));
  const sides = sidesOf(e).map(([n]) => n);
  const base = { id: e.id, type: e.type, ...(e.construction ? { construction: true } : {}) };
  const shape = ((): Record<string, unknown> => {
    switch (e.type) {
      case "line": return { from: xy(e.x1, e.y1), to: xy(e.x2, e.y2), length: round6(Math.hypot(e.x2 - e.x1, e.y2 - e.y1)) };
      case "circle": return { center: xy(e.x, e.y), diameter: round6(e.radius * 2) };
      case "arc": return { from: xy(e.x1, e.y1), to: xy(e.x2, e.y2), through: xy(e.mx, e.my) };
      case "rectangle": return { corner: xy(e.x - e.width / 2, e.y - e.height / 2), width: round6(e.width), height: round6(e.height) };
      case "polygon": return { center: xy(e.x, e.y), radius: round6(e.radius), sides: e.sides, angle: e.angle };
      case "slot": return { from: xy(e.x1, e.y1), to: xy(e.x2, e.y2), width: round6(e.width) };
      case "point": return { at: xy(e.x, e.y) };
      case "spline": return { fitPoints: e.points.map((q) => xy(q.x, q.y)), ...(e.closed ? { closed: true } : {}) };
      case "text": return { text: envelope(e.text, "text"), at: xy(e.x, e.y), height: e.height };
      case "projected": return { curve: e.curve, ...(e.stale ? { stale: true } : {}), note: "projected from the model: fixed, follows its source" };
      default: return {};
    }
  })();
  return { ...base, ...shape, ...(Object.keys(pts).length ? { points: pts } : {}), ...(sides.length ? { sides } : {}) };
}

function loopArea(loop: { x: number; y: number }[]): number {
  let a = 0;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) a += (loop[j]!.x + loop[i]!.x) * (loop[j]!.y - loop[i]!.y);
  return Math.abs(a / 2);
}

/** A closed area the way profiles name it. */
export function regionSummary(r: Region): { entities: string[]; holes: string[][]; area: number; at: P2 } {
  const area = loopArea(r.loop) - r.holes.reduce((s, h) => s + loopArea(h), 0);
  return { entities: r.entityIds, holes: r.holeEntityIds, area: Math.round(area * 1000) / 1000, at: xy(r.interior.x, r.interior.y) };
}

export function regionsOf(sk: SketchFeature, parameters: CadDocument["parameters"]): Region[] {
  return detectRegions(sk.id, resolveEntities(sk, parameters));
}

/** sketch_read's answer. */
export async function describeSketch(sk: SketchFeature, doc: CadDocument, planes: Record<string, PlaneDef> | undefined, solve: SketchSolver, openInEditor: boolean): Promise<Record<string, unknown>> {
  const parameters = doc.parameters ?? {};
  const ents = resolveRealEntities(sk, parameters);
  const byId = new Map(ents.map((e) => [e.id, e]));
  const defs = doc.paramDefs ?? {};
  const drivenBy = (target: ParamTarget) => {
    const name = params.boundParam(doc, target);
    return name ? { parameter: name, expr: defs[name]!.expr } : undefined;
  };
  let solved: SolveOutcome | null = null;
  try {
    solved = await solve(sk, parameters, boundShapeFields(doc, sk.id));
  } catch {
    solved = null;
  }
  const constraints = (sk.constraints ?? []).map((c, index) => {
    const id = isDimConstraint(c) ? (c as { id?: string }).id : undefined;
    const by = id ? drivenBy({ kind: "constraint", sketch: sk.id, constraint: id }) : undefined;
    return { index, ...(id ? { id } : {}), ...agentConstraint(c, byId), ...(by ? { drivenBy: by } : {}) };
  });
  const entityFields = ents.flatMap((e) => {
    if (e.type !== "slot") return [];
    const by = drivenBy({ kind: "entity", sketch: sk.id, entity: e.id, field: "width" });
    return [{ key: `${e.id}.width`, value: e.width, ...(by ? { drivenBy: by } : {}) }];
  });
  const plane = planeOf(sk, planes, doc.features);
  const regions = regionsOf(sk, parameters);
  return {
    id: sk.id,
    ...(sk.name ? { name: envelope(sk.name, "name") } : {}),
    frame: { ...(typeof sk.plane === "string" ? { plane: sk.plane } : {}), ...frameOf(plane) },
    ...(sk.planeId ? { onPlane: sk.planeId } : {}),
    followsFace: !!sk.face,
    entities: ents.map(agentEntity),
    constraints,
    ...(entityFields.length ? { entityDimensions: entityFields } : {}),
    ...(sk.patterns?.length ? { patterns: sk.patterns } : {}),
    regions: regions.slice(0, 200).map(regionSummary),
    ...(regions.length > 200 ? { regionsOmitted: regions.length - 200 } : {}),
    ...(solved
      ? { dof: solved.dof, solves: solved.ok, conflicts: solved.conflicts, overDefined: solved.overDefined }
      : { dof: null, solves: null }),
    ...(openInEditor ? { openInEditor: true } : {}),
  };
}
