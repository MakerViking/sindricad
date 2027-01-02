// i18n-ignore-file the refusal messages here are read by an agent over MCP; what the user reads goes through t()
/**
 * The feature ops of doc_apply, on a DRAFT of the document.
 *
 * An agent never hands in raw Feature JSON (decision 6): the raw form carries
 * traps a model cannot see (a field a parameter re-asserts, `onGrid`, the
 * touching-only stamp a new Combine gets, a selector form that binds the wrong
 * edge). This translates the curated agent shapes (schema.ts AGENT_FEATURE)
 * into the Feature a human gets from the same tool, field for field, and
 * edits existing features through the same seams the inspector uses.
 */

import type { BodyPick, CadDocument, Feature, ParamTarget, Selector } from "../types";
import * as params from "../params/engine";
import { extractRefs, isNumericLiteral, oldFractionReading, spellUnitFractions } from "../params/parse";
import { FEATURE_NUM_FIELDS, INT_FIELDS, refusesWrite, releaseFromGrid, writeTarget, type FieldKind } from "../document/numFields";
import { deleteKeepingSketches } from "../document/sketchPlaneEdits";
import { bodyPick } from "../document/bodyLineage";
import { planeFromFace } from "../sketch/plane";
import { featureAt, featureWords, nextIdIn, noteParamRename, ownsFeature, paramConsent, withMoves, type OpContext } from "./context";
import { resolveProfiles, type AgentProfile } from "./profiles";
import { toSelector, type AgentRef } from "./refs";
import { savedReadingNote } from "./params";
import { refuse } from "./result";
import { t } from "../i18n";

type AgentFeature = Record<string, unknown> & { type: string };

export type FeatureOp =
  | { op: "feature.add"; as?: string; at?: "end" | { before: string }; feature: AgentFeature }
  | { op: "feature.set"; id: string; fields: Record<string, unknown> }
  | { op: "feature.rename"; id: string; name: string }
  | { op: "feature.move"; id: string; to: number }
  | { op: "feature.delete"; id: string };

/** What feature.set takes on each feature, by field. Numeric fields come from
 *  numFields (the inspector's own inventory), so an agent can change exactly
 *  what a human can type into the inspector, plus the references of the edge
 *  and face features and a few enums. */
type FieldSpec = FieldKind | "edges" | "faces" | { enum: readonly string[] } | "boolean";

const EXTRA_FIELDS: Partial<Record<Feature["type"], Record<string, FieldSpec>>> = {
  fillet: { edges: "edges" },
  chamfer: { edges: "edges" },
  shell: { openFaces: "faces" },
  extrude: { operation: { enum: ["new", "join", "cut", "intersect"] } },
  combine: { operation: { enum: ["join", "cut", "intersect"] }, keepTools: "boolean" },
  patternCircular: { axis: { enum: ["X", "Y", "Z"] } },
};

/** The agent's name for a field the document stores under another one: a
 *  shell's `faces` are the faces it leaves OPEN, which the bare name hides. */
const STORED_AS: Partial<Record<Feature["type"], Record<string, string>>> = { shell: { openFaces: "faces" } };

/** The document's key for an agent's field name on a `type` feature. */
export const storedField = (type: Feature["type"], field: string): string => STORED_AS[type]?.[field] ?? field;

/** The agent's name for a document key, so doc_read shows each field under
 *  the name feature.set takes. */
export function agentField(type: Feature["type"], stored: string): string {
  for (const [agent, key] of Object.entries(STORED_AS[type] ?? {})) if (key === stored) return agent;
  return stored;
}

export function settableFields(f: Feature): Record<string, FieldSpec> {
  const out: Record<string, FieldSpec> = {};
  for (const row of FEATURE_NUM_FIELDS[f.type] ?? []) {
    const applies = row[3];
    if (!applies || applies(f)) out[row[0]] = row[2];
  }
  return { ...out, ...EXTRA_FIELDS[f.type] };
}

const describeSpec = (s: FieldSpec): string =>
  typeof s === "string" ? s : `one of ${s.enum.join(", ")}`;

const at = (op: number, path: string) => ({ op, path });

// --- dimensions -----------------------------------------------------------

/** What setDimension did: nothing, a write to the field itself, or a change
 *  to the parameter that drives it (named, because the user's parameter table
 *  changed and both they and the agent are told). `theirs`: changing that
 *  parameter needs consent (paramConsent: not this client's, or it moves the
 *  user's features, listed in `moves`), so the change asks as param.set would. */
type DimChange = false | { via: string | null; theirs: boolean; moves: string[] };

/** A numeric field's new value: written directly, or bound to an expression
 *  the way the inspector binds one (a model parameter for the field). */
function setDimension(draft: CadDocument, f: Feature, field: string, kind: FieldKind, value: unknown, op: number, path: string, ctx: OpContext): DimChange {
  const target: ParamTarget = { kind: "feature", feature: f.id, field };
  const bound = params.boundParam(draft, target);
  const consent = bound !== null ? paramConsent(draft, ctx, bound) : { ask: false, moves: [] };
  const theirs = consent.ask;
  const moves = consent.moves;
  const raw = typeof value === "string" ? value.trim() : value;
  if (typeof raw === "number" || isPlainNumber(raw)) {
    const n = Number(raw);
    checkNumber(field, kind, n, op, path);
    checkPositive(f.type, field, n, op, path);
    if (bound) {
      const def = params.defsOf(draft)[bound]!;
      if (!isNumericLiteral(def.expr)) {
        const uses = refsIn(def.expr);
        refuse("fieldBound", `${path} is driven by parameter ${bound} (= ${def.expr}), so a number written here would not stick; change ${uses.length ? uses.join(" or ") : bound} instead, or set ${bound} to a new expression`, {
          at: at(op, path),
          fix: JSON.stringify({ op: "param.set", name: uses[0] ?? bound, expr: "<new value>" }),
          details: { parameter: bound, expr: def.expr, value: def.value, uses },
        });
      }
      // a bound field keeps its parameter and the literal is replaced (the
      // inspector's setTargetValue), so the binding survives
      if (Number(def.expr) === n) return false;
      def.expr = String(n);
      return { via: bound, theirs, moves };
    }
    const was = (f as unknown as Record<string, unknown>)[field];
    // 0 on an old split is where its cut already is: nothing to change, and
    // writing it would re-order the pieces
    if (was === n || refusesWrite(draft, target, n)) return false;
    releaseFromGrid(draft, target);
    writeTarget(draft, target, n);
    return { via: null, theirs: false, moves: [] };
  }
  if (typeof raw !== "string" || !raw) refuse("badRequest", `${path} takes a number or an expression`, { at: at(op, path) });
  // An expression on a field a parameter drives redefines THAT parameter: one
  // naming the parameter itself would define it in terms of itself, which the
  // engine words as "cannot reference itself" about a parameter the agent
  // never wrote to. Say what is going on and what would work.
  if (bound && params.splitNameValue(raw as string) === null && refsIn(raw as string).includes(bound)) {
    refuse("fieldBound", `${path} is driven by parameter ${bound} (= ${params.defsOf(draft)[bound]!.expr}), so an expression using ${bound} here would define ${bound} in terms of itself. Change ${bound} with param.set, or give this field its own parameter with "name=expression"`, {
      at: at(op, path),
      fix: JSON.stringify({ op: "param.set", name: bound, expr: raw }),
      details: { parameter: bound, expr: params.defsOf(draft)[bound]!.expr },
    });
  }
  // the text already there keeps its saved reading (parse.spellUnitFractions)
  if (bound && params.defsOf(draft)[bound]!.expr === raw) {
    const spelled = oldFractionReading(raw as string);
    if (spelled) ctx.notes.push(savedReadingNote(bound, params.defsOf(draft)[bound]!.value, spelled));
    return false;
  }
  const c = params.classifyExprInput(draft, spellUnitFractions(raw as string), kind, bound);
  if (!c.ok) refuse("badExpression", `${path}: ${c.error}`, { at: at(op, path) });
  if (c.ok) checkPositive(f.type, field, c.value, op, path);
  if (c.ok && refusesWrite(draft, target, c.value)) {
    refuse("badRequest", `${path}: this split was saved by an older version, and an offset that evaluates to 0 would leave the cut where it is but re-order its pieces under every later feature that names a body by id`, {
      at: at(op, path),
      fix: "leave the offset alone, or give it a value other than 0",
    });
  }
  if (c.ok && !c.name && bound && params.defsOf(draft)[bound]!.expr === c.expr) return false;
  releaseFromGrid(draft, target);
  if (c.ok && c.name && bound) noteParamRename(ctx, bound, c.name);
  if (c.ok && c.name) params.commitNamedFieldExpr(draft, target, c.name, c.expr, kind);
  else if (c.ok) params.commitFieldExpr(draft, target, c.expr, kind);
  return { via: c.ok && c.name ? c.name : bound, theirs, moves };
}

/** A string that IS a plain number ("28", "-1.5"). "90 deg" is a literal to
 *  the parser but not a number to JavaScript: it is an expression with a unit,
 *  evaluated as one (it used to be read as NaN and refused as not finite). */
const isPlainNumber = (v: unknown): v is string =>
  typeof v === "string" && isNumericLiteral(v.trim()) && Number.isFinite(Number(v.trim()));

/** Sizes that must be above zero, or the kernel fails the feature after the
 *  user has already been asked to approve it. */
export const POSITIVE: Partial<Record<string, readonly string[]>> = {
  box: ["length", "width", "height"],
  cylinder: ["radius", "height"],
  sphere: ["radius"],
  fillet: ["radius"],
  chamfer: ["distance"],
  shell: ["thickness"],
};

function checkPositive(type: string, field: string, n: number, op: number, path: string) {
  if (POSITIVE[type]?.includes(field) && !(n > 0)) refuse("badRequest", `${path} must be greater than 0 (got ${n})`, { at: at(op, path) });
}

/** The parameter names an expression uses; none when it does not parse (the
 *  engine's validation then says why). */
function refsIn(expr: string): string[] {
  try {
    return extractRefs(expr);
  } catch {
    return [];
  }
}

function checkNumber(field: string, kind: FieldKind, n: number, op: number, path: string) {
  if (!Number.isFinite(n)) refuse("badRequest", `${path} must be a finite number`, { at: at(op, path) });
  const min = INT_FIELDS[field];
  if (kind === "count" && min !== undefined && (!Number.isInteger(n) || n < min)) {
    refuse("badRequest", `${path} must be a whole number of at least ${min}`, { at: at(op, path) });
  }
}

// --- references -----------------------------------------------------------

function selectorsFor(refs: unknown, want: "face" | "edge", ctx: OpContext, op: number, path: string): Selector[] {
  if (!Array.isArray(refs) || !refs.length) refuse("badRequest", `${path} needs at least one reference`, { at: at(op, path) });
  return (refs as AgentRef[]).map((r, k) => {
    const sel = toSelector(r, want, ctx.issued, op, `${path}[${k}]`, ctx.bodies);
    ctx.used.push({ op, field: `${path}[${k}]`, sel });
    return sel;
  });
}

function needBodies(ids: unknown, ctx: OpContext, op: number, path: string): string[] {
  const list = Array.isArray(ids) ? (ids as string[]) : [ids as string];
  const twice = list.find((id, k) => list.indexOf(id) !== k);
  // a body named twice is acted on twice (a move moved it double the distance)
  if (twice) refuse("badRequest", `${path} names ${twice} twice`, { at: at(op, path) });
  for (const id of list) {
    if (!ctx.bodies.has(id)) {
      refuse("unknownBody", `${path}: there is no body ${JSON.stringify(id)} in the model as built now (a body this batch makes gets its id from the build after it, so use it in a second doc_apply)`, {
        at: at(op, path),
        fix: "call doc_read for the body ids",
      });
    }
  }
  return list;
}

/** The body a mirror or a body pattern is made on, as the fields to spread
 *  into it: the named body by its id and by where it comes from (`bodyPick`,
 *  so it is still that body when the batch, or a later edit, makes another
 *  body ahead of it), or nothing when none is named (the sidecar then takes
 *  the active body, as these features always did). */
function onBody(id: unknown, ctx: OpContext, op: number, path: string): BodyPick {
  if (id === undefined) return {};
  const body = needBodies(id, ctx, op, path)[0]!;
  return ctx.built ? bodyPick(ctx.built, body) : { body };
}

// --- feature.add ----------------------------------------------------------

/** Body ids are POSITIONAL (body1, body2... in the order the timeline makes
 *  them), so a feature inserted or deleted mid-timeline renumbers every body
 *  made after it, and a later feature that names a body by id (Combine, Move,
 *  a reference's body) acts on whatever now holds that number. */
const RENUMBER_NOTE = "this changed the timeline before later features: body ids made after this point may have shifted, so a later Combine, Move or reference that names a body by id may now act on a different body. Check doc_read and measure.";

/** A fresh feature, as the UI tool makes it, with `pending` the fields an
 *  expression drives (bound once the feature is in the draft). */
function translate(draft: CadDocument, id: string, a: AgentFeature, ctx: OpContext, op: number, at0: number): { f: Feature; pending: [string, string][] } {
  const pending: [string, string][] = [];
  const base = `ops[${op}].feature`;
  const kinds = new Map((FEATURE_NUM_FIELDS[a.type as Feature["type"]] ?? []).map((r) => [r[0], r[2]]));
  /** A dimension: a number now, or an expression bound after insertion. */
  const num = (field: string, fallback?: number): number | undefined => {
    const v = a[field];
    if (v === undefined) return fallback;
    const kind = kinds.get(field) ?? "length";
    if (typeof v === "number" || isPlainNumber(v)) {
      const n = Number(v);
      checkNumber(field, kind, n, op, `${base}.${field}`);
      checkPositive(a.type, field, n, op, `${base}.${field}`);
      return n;
    }
    const vr = params.validateExpr(draft, null, String(v), kind);
    if (!vr.ok) refuse("badExpression", `${base}.${field}: ${vr.error}`, { at: { op, path: `${base}.${field}` } });
    if (vr.ok) checkPositive(a.type, field, vr.value, op, `${base}.${field}`);
    pending.push([field, String(v).trim()]);
    return vr.ok ? vr.value : 0;
  };
  const place = (size: number | undefined) => {
    const z = num("z");
    return { x: num("x", 0)!, y: num("y", 0)!, ...(z === undefined ? { z: size ?? 0, onGrid: true as const } : { z }) };
  };

  switch (a.type) {
    case "box": {
      const height = num("height")!;
      return { f: { id, type: "box", length: num("length")!, width: num("width")!, height, ...place(height / 2) }, pending };
    }
    case "cylinder": {
      const height = num("height")!;
      return { f: { id, type: "cylinder", radius: num("radius")!, height, ...place(height / 2) }, pending };
    }
    case "sphere": {
      const radius = num("radius")!;
      return { f: { id, type: "sphere", radius, ...place(radius) }, pending };
    }
    case "move":
      return {
        f: {
          id, type: "move", bodies: needBodies(a.bodies, ctx, op, `${base}.bodies`),
          dx: num("dx", 0)!, dy: num("dy", 0)!, dz: num("dz", 0)!, rx: num("rx", 0)!, ry: num("ry", 0)!, rz: num("rz", 0)!,
        },
        pending,
      };
    case "fillet":
      return { f: { id, type: "fillet", edges: selectorsFor(a.edges, "edge", ctx, op, `${base}.edges`), radius: num("radius")! }, pending };
    case "chamfer":
      return { f: { id, type: "chamfer", edges: selectorsFor(a.edges, "edge", ctx, op, `${base}.edges`), distance: num("distance")! }, pending };
    case "shell": {
      const faces = a.openFaces === undefined ? undefined : selectorsFor(a.openFaces, "face", ctx, op, `${base}.openFaces`);
      return { f: { id, type: "shell", thickness: num("thickness")!, ...(faces ? { faces } : {}) }, pending };
    }
    case "datumPlane": {
      const from = a.from as string | { face: AgentRef };
      const name = typeof a.name === "string" ? { name: a.name } : {};
      const offset = typeof a.offset === "number" ? a.offset : 0;
      if (typeof from === "string") return { f: { id, type: "datumPlane", plane: from as "XY", offset, ...name }, pending };
      const where = `${base}.from.face`;
      const face = toSelector(from.face, "face", ctx.issued, op, where, ctx.bodies);
      ctx.used.push({ op, field: where, sel: face });
      // resolved before the batch ran, with a point ON the face (apply.ts
      // facePoints): the anchor the plane follows, as a click stores it
      const fp = ctx.facePoints.get(where);
      if (!fp) refuse("unknownReference", `${where} could not be resolved`, { at: { op, path: where } });
      // `plane` is the face's own plane and `offset` rides on top, the way
      // Offset Plane from a face stores it (featureStarters.offsetPlane): the
      // sidecar re-derives the face's plane every build, then offsets it
      return {
        f: {
          id, type: "datumPlane", plane: planeFromFace(fp.normal, fp.point), offset, ...name,
          face: { kind: "face", by: "nearest", point: fp.point, body: fp.body } as Selector,
        },
        pending,
      };
    }
    case "mirror": {
      const plane = a.plane as string;
      const before = draft.features.slice(0, at0);
      if (!["XY", "XZ", "YZ"].includes(plane) && !before.some((f) => f.id === (ctx.aliases.get(plane) ?? plane) && f.type === "datumPlane")) {
        refuse("unknownPlane", `${base}.plane: ${JSON.stringify(plane)} is not XY, XZ, YZ or a construction plane before this point in the timeline`, { at: { op, path: `${base}.plane` } });
      }
      return { f: { id, type: "mirror", plane: ctx.aliases.get(plane) ?? plane, ...onBody(a.body, ctx, op, `${base}.body`) }, pending };
    }
    case "patternRect":
      return { f: { id, type: "patternRect", countX: num("countX")!, countY: num("countY")!, spacingX: num("spacingX")!, spacingY: num("spacingY")!, ...onBody(a.body, ctx, op, `${base}.body`) }, pending };
    case "patternCircular":
      return { f: { id, type: "patternCircular", count: num("count")!, angle: num("angle", 360)!, axis: a.axis as "X" | "Y" | "Z", ...onBody(a.body, ctx, op, `${base}.body`) }, pending };
    case "extrude": {
      const sk = sketchBefore(draft, a.sketch, ctx, op, `${base}.sketch`, at0);
      const areas = resolveProfiles(draft, sk, a.profiles as "all" | AgentProfile[], ctx, op, `${base}.profiles`);
      if (a.upTo !== undefined && a.upToPlane !== undefined) {
        refuse("badRequest", `${base}: upTo and upToPlane do not go together; an extrude stops at one target`, { at: { op, path: `${base}.upToPlane` } });
      }
      const target = a.upTo !== undefined || a.upToPlane !== undefined;
      if (a.symmetric === true && target) refuse("badRequest", `${base}.symmetric: a symmetric extrude runs a distance, not up to a target`, { at: { op, path: `${base}.symmetric` } });
      if (!target && a.distance === undefined) refuse("badRequest", `${base} needs a distance, or upTo / upToPlane`, { at: { op, path: `${base}.distance` } });
      const distance = num("distance", 0)!;
      if (!target && distance === 0) refuse("badRequest", `${base}.distance must not be 0`, { at: { op, path: `${base}.distance` } });
      let upTo: Selector | undefined;
      if (a.upTo !== undefined) {
        upTo = toSelector(a.upTo as AgentRef, "face", ctx.issued, op, `${base}.upTo`, ctx.bodies);
        ctx.used.push({ op, field: `${base}.upTo`, sel: upTo });
      }
      const upToPlane = a.upToPlane === undefined ? undefined : planeBefore(draft, a.upToPlane as string, ctx, op, `${base}.upToPlane`, at0);
      const startOffset = num("startOffset");
      const taper = num("taper");
      return {
        f: {
          id, type: "extrude", sketch: sk.id, distance, operation: (a.operation as "new") ?? "new",
          ...areas,
          ...(upTo ? { upTo } : {}),
          ...(upToPlane ? { upToPlane } : {}),
          ...(startOffset !== undefined ? { startOffset } : {}),
          ...(taper !== undefined ? { taper } : {}),
          ...(a.symmetric === true ? { symmetric: true } : {}),
          hiddenBodies: leftAlone(a.excludeBodies, ctx, op, `${base}.excludeBodies`),
          // as every NEW extrude the tool makes (ExtrudeTool.buildFeature)
          separateBodies: true,
          joinTouchingOnly: true,
        },
        pending,
      };
    }
    case "revolve": {
      const sk = sketchBefore(draft, a.sketch, ctx, op, `${base}.sketch`, at0);
      // Named areas are stored as an extrude's are (a ring keeps its hole).
      // Without `profiles` nothing is stored and the sidecar takes the whole
      // sketch, as every revolve did before it could name areas; the call
      // still refuses a sketch with nothing closed.
      const all = resolveProfiles(draft, sk, "all", ctx, op, `${base}.sketch`);
      const areas = a.profiles === undefined ? {}
        : a.profiles === "all" ? all
          : resolveProfiles(draft, sk, a.profiles as AgentProfile[], ctx, op, `${base}.profiles`);
      return {
        f: {
          id, type: "revolve", sketch: sk.id, ...areas, axis: a.axis as "X", angle: num("angle", 360)!, operation: (a.operation as "new") ?? "new",
          hiddenBodies: leftAlone(a.excludeBodies, ctx, op, `${base}.excludeBodies`),
          joinTouchingOnly: true,
        },
        pending,
      };
    }
    case "combine": {
      const target = needBodies(a.target, ctx, op, `${base}.target`)[0]!;
      const tools = needBodies(a.tools, ctx, op, `${base}.tools`);
      if (tools.includes(target)) refuse("badRequest", `${base}.tools must not include the target`, { at: { op, path: `${base}.tools` } });
      // joinTouchingOnly, as every new Combine the tool makes (types.ts)
      return {
        f: { id, type: "combine", operation: a.operation as "join", target, tools, joinTouchingOnly: true, ...(a.keepTools === true ? { keepTools: true } : {}) },
        pending,
      };
    }
  }
  return refuse("unsupportedFeature", `${base}.type ${JSON.stringify(a.type)} cannot be added by an agent yet`, { at: { op, path: `${base}.type` } });
}

/** A sketch earlier in the timeline than `at0`, by id or by an alias this
 *  call gave it. */
function sketchBefore(draft: CadDocument, ref: unknown, ctx: OpContext, op: number, path: string, at0: number): Extract<Feature, { type: "sketch" }> {
  const { f, index } = featureAt(draft, ctx, String(ref), op, path);
  if (f.type !== "sketch") refuse("badRequest", `${path}: ${f.id} is a ${f.type}, not a sketch`, { at: { op, path } });
  if (index >= at0) refuse("badRequest", `${path}: sketch ${f.id} comes after this point in the timeline`, { at: { op, path } });
  return f as Extract<Feature, { type: "sketch" }>;
}

/** "XY", "XZ", "YZ", or a construction plane earlier than `at0`. */
function planeBefore(draft: CadDocument, ref: string, ctx: OpContext, op: number, path: string, at0: number): string {
  if (ref === "XY" || ref === "XZ" || ref === "YZ") return ref;
  const id = ctx.aliases.get(ref) ?? ref;
  if (!draft.features.slice(0, at0).some((f) => f.id === id && f.type === "datumPlane")) {
    refuse("unknownPlane", `${path}: ${JSON.stringify(ref)} is not XY, XZ, YZ or a construction plane before this point in the timeline`, { at: { op, path } });
  }
  return id;
}

/** The bodies a new join or cut leaves alone: those hidden now (as the tools
 *  stamp it, so a later eye toggle changes nothing) and the ones named. */
function leftAlone(names: unknown, ctx: OpContext, op: number, path: string): string[] {
  const named = names === undefined ? [] : needBodies(names, ctx, op, path);
  return [...new Set([...ctx.hiddenBodies, ...named])];
}

function addFeature(draft: CadDocument, o: Extract<FeatureOp, { op: "feature.add" }>, i: number, ctx: OpContext) {
  let index = draft.features.length;
  if (o.at && o.at !== "end") {
    index = featureAt(draft, ctx, o.at.before, i, `ops[${i}].at.before`).index;
    // mid-timeline: what follows is rebuilt on top of it
    ctx.asks.push(t("agent.ask.insert", { type: o.feature.type, before: featureWords(draft.features[index]!, index) }));
    ctx.notes.push(RENUMBER_NOTE);
  }
  if (o.as && ctx.aliases.has(o.as)) refuse("badRequest", `ops[${i}].as ${JSON.stringify(o.as)} is already used in this call`, { at: at(i, `ops[${i}].as`) });
  // an alias that is also a feature id would make later ops in the call mean
  // the new feature where the id meant the old one
  if (o.as && draft.features.some((f) => f.id === o.as)) {
    refuse("badRequest", `ops[${i}].as ${JSON.stringify(o.as)} is already a feature id; pick another alias`, { at: at(i, `ops[${i}].as`) });
  }
  const id = nextIdIn(draft, ctx);
  const { f, pending } = translate(draft, id, o.feature, ctx, i, index);
  draft.features.splice(index, 0, f);
  ctx.createdAt.set(id, i);
  for (const [field, expr] of pending) {
    const kind = (FEATURE_NUM_FIELDS[f.type] ?? []).find((r) => r[0] === field)?.[2] ?? "length";
    params.commitFieldExpr(draft, { kind: "feature", feature: id, field }, expr, kind);
  }
  if (o.as) ctx.aliases.set(o.as, id);
  ctx.created.push({ ...(o.as ? { alias: o.as } : {}), id, type: f.type });
  ctx.touched.add(id);
}

// --- feature.set ----------------------------------------------------------

function setFields(draft: CadDocument, o: Extract<FeatureOp, { op: "feature.set" }>, i: number, ctx: OpContext) {
  const { f, index } = featureAt(draft, ctx, o.id, i, `ops[${i}].id`);
  const spec = settableFields(f);
  const keys = Object.keys(o.fields);
  if (!keys.length) refuse("badRequest", `ops[${i}].fields is empty`, { at: at(i, `ops[${i}].fields`) });
  const changes: string[] = [];
  // a field a parameter of the USER's drives: the change is to their
  // parameter, which asks however the agent reaches it (param.set does)
  let theirs = false;
  const moves: string[] = [];
  for (const key of keys) {
    const path = `ops[${i}].fields.${key}`;
    const s = spec[key];
    if (!s) {
      const list = Object.entries(spec).map(([k, v]) => `${k} (${describeSpec(v)})`).join(", ");
      refuse("unknownField", `${path}: a ${f.type} has no settable field ${JSON.stringify(key)}; it has ${list || "none an agent can set"}`, { at: at(i, path) });
    }
    const value = o.fields[key];
    const cur = draft.features[index]!;
    const stored = storedField(f.type, key);
    const was = (cur as unknown as Record<string, unknown>)[stored];
    let changed = false;
    let via: string | null = null;
    if (s === "length" || s === "angle" || s === "count") {
      const d = setDimension(draft, cur, key, s, value, i, path, ctx);
      changed = d !== false;
      via = d ? d.via : null;
      if (d && d.theirs) theirs = true;
      if (d) for (const m of d.moves) if (!moves.includes(m)) moves.push(m);
      if (via) ctx.notes.push(`${o.id}.${key} is driven by parameter ${via}; the change went to ${via}, so everything else ${via} drives follows`);
    } else if (s === "edges" || s === "faces") {
      // a shell may be closed (no open faces); a fillet needs an edge
      const closing = s === "faces" && Array.isArray(value) && value.length === 0;
      const sels = closing ? [] : selectorsFor(value, s === "edges" ? "edge" : "face", ctx, i, path);
      changed = JSON.stringify(sels) !== JSON.stringify(Array.isArray(was) ? was : was === undefined ? [] : [was]);
      if (changed) {
        const next = { ...cur, [stored]: sels } as Record<string, unknown>;
        if (closing) delete next[stored];
        draft.features[index] = next as unknown as Feature;
      }
    } else if (s === "boolean") {
      if (typeof value !== "boolean") refuse("badRequest", `${path} must be true or false`, { at: at(i, path) });
      changed = (was === true) !== value;
      if (changed) {
        const next = { ...cur } as Record<string, unknown>;
        if (value) next[stored] = true;
        else delete next[stored];
        draft.features[index] = next as unknown as Feature;
      }
    } else {
      if (!s.enum.includes(value as string)) refuse("badRequest", `${path} must be one of ${s.enum.join(", ")}`, { at: at(i, path) });
      changed = was !== value;
      if (changed) draft.features[index] = { ...cur, [stored]: value } as Feature;
    }
    if (changed) {
      const refs = s === "edges" || s === "faces";
      changes.push(via
        ? t("agent.ask.fieldChangeParam", { field: key, from: shown(was), to: shown(value), param: via })
        : refs
          ? t("agent.ask.refsChange", { field: key, from: shown(was), to: shown(value) })
          : t("agent.ask.fieldChange", { field: key, from: shown(was), to: shown(value) }));
    }
  }
  if (!changes.length) {
    ctx.noops.push(i);
    return;
  }
  if (!ownsFeature(ctx, f.id) || theirs) {
    // the request is about this feature already: name the OTHER ones that move
    const self = featureWords(f, index);
    ctx.asks.push(withMoves(t("agent.ask.change", { feature: self, changes: changes.join("; ") }), moves.filter((m) => m !== self)));
  }
  ctx.touched.add(f.id);
}

/** A value as the approval chip shows it: numbers and words as they are,
 *  references as how many. */
function shown(v: unknown): string {
  if (Array.isArray(v)) return t("agent.ask.refs", { count: v.length });
  if (v === undefined) return "-";
  if (v && typeof v === "object") return t("agent.ask.refs", { count: 1 });
  return String(v);
}

// --- rename, move, delete ----------------------------------------------------

function renameFeature(draft: CadDocument, o: Extract<FeatureOp, { op: "feature.rename" }>, i: number, ctx: OpContext) {
  const { f, index } = featureAt(draft, ctx, o.id, i, `ops[${i}].id`);
  if (f.type !== "sketch" && f.type !== "datumPlane") {
    refuse("unsupportedFeature", `ops[${i}].id: only sketches and construction planes carry a name; a ${f.type} is named by its type and place`, { at: at(i, `ops[${i}].id`) });
  }
  if ((f as { name?: string }).name === o.name) {
    ctx.noops.push(i);
    return;
  }
  if (!ownsFeature(ctx, f.id)) ctx.asks.push(t("agent.ask.rename", { feature: featureWords(f, index), name: o.name }));
  draft.features[index] = { ...f, name: o.name } as Feature;
  ctx.touched.add(f.id);
}

function moveFeature(draft: CadDocument, o: Extract<FeatureOp, { op: "feature.move" }>, i: number, ctx: OpContext) {
  const { f, index } = featureAt(draft, ctx, o.id, i, `ops[${i}].id`);
  if (o.to >= draft.features.length) {
    refuse("badRequest", `ops[${i}].to must be below ${draft.features.length} (the feature count)`, { at: at(i, `ops[${i}].to`) });
  }
  if (o.to === index) {
    ctx.noops.push(i);
    return;
  }
  // moving past features changes what they build on: free only when every
  // feature it passes, and the feature itself, are this client's
  const passed = index < o.to ? draft.features.slice(index + 1, o.to + 1) : draft.features.slice(o.to, index);
  if (!ownsFeature(ctx, f.id) || passed.some((p) => !ownsFeature(ctx, p.id))) {
    ctx.asks.push(t("agent.ask.move", { feature: featureWords(f, index), to: o.to + 1 }));
  }
  draft.features.splice(index, 1);
  draft.features.splice(o.to, 0, f);
  ctx.touched.add(f.id);
}

function deleteFeature(draft: CadDocument, o: Extract<FeatureOp, { op: "feature.delete" }>, i: number, ctx: OpContext, isSuppressed: (id: string) => boolean) {
  const { f, index } = featureAt(draft, ctx, o.id, i, `ops[${i}].id`);
  if (isSuppressed(f.id)) {
    // suppression lives outside the document (and outside undo), so a deleted
    // suppressed feature would leave its id suppressed for the next feature to
    // reuse it
    refuse("featureSuppressed", `ops[${i}].id: ${f.id} is suppressed; the user can unsuppress or delete it in the timeline`, { at: at(i, `ops[${i}].id`) });
  }
  for (const s of deleteKeepingSketches(draft, f.id, ctx.planes)) ctx.touched.add(s);
  // added and deleted in the same call: the pair is nothing at all
  const addedAt = ctx.createdAt.get(f.id);
  if (addedAt !== undefined) {
    ctx.noops.push(addedAt, i);
    ctx.created = ctx.created.filter((c) => c.id !== f.id);
    ctx.touched.delete(f.id);
    for (const [alias, id] of ctx.aliases) if (id === f.id) ctx.aliases.delete(alias);
    return;
  }
  if (!ownsFeature(ctx, f.id)) ctx.asks.push(t("agent.ask.delete", { feature: featureWords(f, index) }));
  if (index < draft.features.length) ctx.notes.push(RENUMBER_NOTE);
  for (const [alias, id] of ctx.aliases) if (id === f.id) ctx.aliases.delete(alias);
  ctx.touched.add(f.id);
}

export function applyFeatureOp(draft: CadDocument, o: FeatureOp, i: number, ctx: OpContext, isSuppressed: (id: string) => boolean): void {
  switch (o.op) {
    case "feature.add": return addFeature(draft, o, i, ctx);
    case "feature.set": return setFields(draft, o, i, ctx);
    case "feature.rename": return renameFeature(draft, o, i, ctx);
    case "feature.move": return moveFeature(draft, o, i, ctx);
    case "feature.delete": return deleteFeature(draft, o, i, ctx, isSuppressed);
  }
}
