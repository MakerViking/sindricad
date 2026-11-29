// Saying WHY a dimension edit was refused, and withdrawing the trial that was
// refused.
//
// Reported 2026-09-05 (886da4e5): a circle tangent to two edges of a Fixed
// rectangle, with its own centre Fixed as well, cannot change size — the two
// tangencies plus the diameter already determine x, y and r, so pinning the
// centre is consistent at the current value and unsatisfiable the instant the
// value moves. Typing a new diameter turned every curve in the sketch red and
// said nothing, because a dimension edit was the one constraint-adding path
// that never went on trial: the unsatisfiable dim stayed in the sketch (and
// would have been committed by finish()), and red geometry was the only
// feedback.
//
// Two pieces live here rather than in SketchMode because SketchMode is not
// unit-testable (no test constructs it — see vitest.config.ts): the WORDING
// and the WITHDRAW decision, both pure.

import type { SketchConstraint } from "../types";
import type { ResolvedEntity } from "./snap";
import { localeTag, t } from "../i18n";
import { fmtLength, round } from "../ui/units";
import { pointAlignment } from "./entityDims";
import { entityNames } from "./dimRows";

/** Locale key per constraint TYPE (resolve with `t()`). Typed as a total Record
 *  so a constraint type added to the union without a name here fails the build
 *  rather than showing up in a user-facing sentence as `undefined`.
 *
 *  `constraintMenu`'s label table cannot be reused: it is keyed by the ribbon
 *  ACTION ("tangent") rather than by the stored constraint type ("tangent2"),
 *  and several actions share one type. */
export const CONSTRAINT_NAME_KEYS: Record<SketchConstraint["type"], string> = {
  horizontal: "sketch.constraint.horizontal",
  vertical: "sketch.constraint.vertical",
  parallel: "sketch.constraint.parallel",
  perpendicular: "sketch.constraint.perpendicular",
  equal: "sketch.constraint.equal",
  distance: "sketch.constraint.distance",
  diameter: "sketch.constraint.diameter",
  p2pDistance: "sketch.constraint.p2pDistance",
  p2pDistanceX: "sketch.constraint.p2pDistanceX",
  p2pDistanceY: "sketch.constraint.p2pDistanceY",
  pointsHorizontal: "sketch.constraint.horizontal",
  pointsVertical: "sketch.constraint.vertical",
  p2lDistance: "sketch.constraint.p2lDistance",
  radialGap: "sketch.constraint.radialGap",
  c2cDistance: "sketch.constraint.c2cDistance",
  c2lDistance: "sketch.constraint.c2lDistance",
  p2cDistance: "sketch.constraint.p2cDistance",
  tangent: "sketch.constraint.tangent",
  tangent2: "sketch.constraint.tangent",
  splineTangent: "sketch.constraint.tangent",
  coincident: "sketch.constraint.coincident",
  concentric: "sketch.constraint.concentric",
  midpoint: "sketch.constraint.midpoint",
  pointOn: "sketch.constraint.pointOn",
  symmetric: "sketch.constraint.symmetric",
  angle: "sketch.constraint.angle",
  radius: "sketch.constraint.radius",
  fix: "sketch.constraint.fix",
  collinear: "sketch.constraint.collinear",
  equalRadius: "sketch.constraint.equalRadius",
  offset: "sketch.constraint.offset",
};

/** The translated human name of a constraint TYPE. */
export const constraintName = (type: SketchConstraint["type"]): string => t(CONSTRAINT_NAME_KEYS[type]);

/** The dimension types that carry a value, as the lower-case noun a refusal
 *  sentence names ("this diameter"); anything else reads as "dimension". */
const DIM_KIND_KEYS: Partial<Record<SketchConstraint["type"], string>> = {
  distance: "sketch.dimConflict.kind.distance",
  diameter: "sketch.dimConflict.kind.diameter",
  p2pDistance: "sketch.dimConflict.kind.p2pDistance",
  p2pDistanceX: "sketch.dimConflict.kind.p2pDistanceX",
  p2pDistanceY: "sketch.dimConflict.kind.p2pDistanceY",
  p2lDistance: "sketch.dimConflict.kind.p2lDistance",
  radialGap: "sketch.dimConflict.kind.radialGap",
  c2cDistance: "sketch.dimConflict.kind.c2cDistance",
  c2lDistance: "sketch.dimConflict.kind.c2lDistance",
  p2cDistance: "sketch.dimConflict.kind.p2cDistance",
  angle: "sketch.dimConflict.kind.angle",
  radius: "sketch.dimConflict.kind.radius",
  offset: "sketch.dimConflict.kind.offset",
};

/** Every field on a constraint that names an entity. Read by field name rather
 *  than switched per type on purpose: this is used only to ask "is there a Fix
 *  on something this dimension governs", where a superset of operands is
 *  harmless and a missed one is a sentence that omits the real reason.
 *  (`offset` carries its operands in `pairs` and is deliberately not covered —
 *  a Fix on an offset copy is not a case this message has to explain.) */
const OPERAND_FIELDS = ["circle", "line", "e", "e1", "e2", "l1", "l2", "c1", "c2", "a", "b", "inner", "outer"];

function operandsOf(c: SketchConstraint): string[] {
  const rec = c as unknown as Record<string, unknown>;
  const out: string[] = [];
  for (const f of OPERAND_FIELDS) {
    const v = rec[f];
    if (typeof v === "string") out.push(v);
  }
  return out;
}

/** "a and b", "a, b, and c" — the active locale's own list grammar. */
const listPhrase = (parts: string[], join: "and" | "or" = "and"): string =>
  new Intl.ListFormat(localeTag(), { type: join === "or" ? "disjunction" : "conjunction" }).format(parts);

/** What to say when a dimension edit came back unsatisfiable.
 *
 *  `blamed` is the solver's conflict set decoded to indices into `constraints`
 *  (the list that was SOLVED, dimension included). Two things it cannot tell
 *  us on its own, both measured on the reporter's sketch:
 *
 *  - it names the tangencies and the dimension but NOT the Fix the user added
 *    last (planegcs reports that one as merely redundant), so a Fix on the
 *    dimensioned entity is looked up directly here;
 *  - it can be entirely implicit ids (rect edges), decoding to an empty set,
 *    which is what the last-resort wording is for. */
export function dimConflictMsg(
  edited: SketchConstraint,
  blamed: Set<number>,
  constraints: SketchConstraint[],
  prevValue?: number,
  entities?: readonly ResolvedEntity[],
): string {
  // a rectangle's side is its width or height on the canvas, not a "length"
  const rectSide = entities && edited.type === "distance" && entities.find((e) => e.id === ownerOf(edited.line))?.type === "rectangle"
    ? Number(edited.line.split("~")[1])
    : null;
  const what = rectSide !== null && Number.isInteger(rectSide)
    ? t(rectSide % 2 === 0 ? "sketch.dimConflict.kind.width" : "sketch.dimConflict.kind.height")
    : t(DIM_KIND_KEYS[edited.type] ?? "sketch.dimConflict.kind.dimension");
  // No previous value means there was no dimension there to replace: the same
  // seam places NEW dimensions as well as retyping existing ones, and "I could
  // not change this diameter" is a lie about the first of those.
  const adding = prevValue == null;
  // An `angle` stores DEGREES and every other dimension millimetres (types.ts),
  // so a length format here would report 30° as "30 mm" — or "1.181 in" with the
  // display unit set to inches. Same split the inspector makes for a field. An
  // angle's stored sign is which side of l2 the line sits on, not something a
  // user reads off the number, so this reports the magnitude — the same thing
  // the field showed before the edit.
  const fmtPrev = (v: number) => (edited.type === "angle" ? `${round(Math.abs(v))}°` : fmtLength(v));
  const left = prevValue == null ? "" : t("sketch.dimConflict.leftAt", { value: fmtPrev(prevValue) });
  const withLeft = (main: string) => (left ? `${main} ${left}` : main);

  const reasons: string[] = [];
  const targets = new Set(operandsOf(edited));
  if (constraints.some((k) => k.type === "fix" && targets.has(k.e))) {
    reasons.push(
      edited.type === "diameter" || edited.type === "radius"
        ? t("sketch.dimConflict.centreFixed")
        : t("sketch.dimConflict.pointFixed"),
    );
  }

  // With the sketch's entities to hand, what the solver blamed is named the way
  // the canvas shows it ("Rectangle 2 held at the middle of Rectangle 1"), never
  // as constraint kinds: a kind is not something the user can find. The edited
  // dimension itself is always in there and is not a reason for its own refusal.
  if (entities) {
    const members = conflictMembers(
      [...blamed].sort((a, b) => a - b).map((i) => constraints[i]).filter((k): k is SketchConstraint => !!k && k !== edited),
      entities,
    );
    if (members.length) reasons.push(t("sketch.dimConflict.heldByMembers", { list: listPhrase(members) }));
    if (reasons.length === 0) {
      return withLeft(t(adding ? "sketch.dimConflict.addConflicts" : "sketch.dimConflict.changeConflicts", { what }));
    }
    return withLeft(t(adding ? "sketch.dimConflict.addHeld" : "sketch.dimConflict.changeHeld", { what, reasons: listPhrase(reasons) }));
  }

  // What the solver actually blamed, by name, deduped and counted.
  const counts = new Map<string, number>();
  for (const i of [...blamed].sort((a, b) => a - b)) {
    const k = constraints[i];
    if (!k || k === edited) continue;
    const name = constraintName(pointAlignment(k) ?? k.type);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const held = [...counts].map(([name, count]) => t("sketch.dimConflict.heldItem", { name, count }));
  if (held.length) reasons.push(t("sketch.dimConflict.heldBy", { list: listPhrase(held) }));

  if (reasons.length === 0) {
    return withLeft(t(adding ? "sketch.dimConflict.addConflicts" : "sketch.dimConflict.changeConflicts", { what }));
  }
  return withLeft(t(adding ? "sketch.dimConflict.addHeld" : "sketch.dimConflict.changeHeld", { what, reasons: listPhrase(reasons) }));
}

/** The entity an operand id belongs to: `e75~0` (a rectangle's side) is e75's. */
const ownerOf = (id: string): string => id.split("~")[0] ?? id;

/** What the sketch UI calls the things the solver blamed, as phrases the user
 *  can find on the canvas ("Rectangle 4's width", "Rectangle 4 joined to
 *  Rectangle 2"), not constraint kinds. `blamed` is constraints as objects;
 *  `implicitIds` is the solver's raw ids that carry a `~` (a rectangle's own
 *  horizontal/vertical ties have no constraint object): they are mapped back to
 *  the entity that owns them. Deduped, in constraint order; implicit ids only when nothing else is named. A constraint kind
 *  this does not know how to phrase falls back to "the Offset constraint". */
export function conflictMembers(
  blamed: readonly SketchConstraint[],
  entities: readonly ResolvedEntity[],
  implicitIds: readonly string[] = [],
): string[] {
  const names = entityNames(entities);
  const nm = (id: string): string => (id.startsWith("__") ? t("sketch.dimConflict.member.origin") : names.get(ownerOf(id)) ?? ownerOf(id));
  const typeOf = new Map(entities.map((e) => [e.id, e.type]));
  const side = (line: string): string => {
    const owner = ownerOf(line);
    if (typeOf.get(owner) !== "rectangle") return t("sketch.dimConflict.member.length", { name: nm(line) });
    const k = Number(line.split("~")[1]);
    return t(k % 2 === 0 ? "sketch.dimConflict.member.width" : "sketch.dimConflict.member.height", { name: nm(line) });
  };
  const out = new Set<string>();
  for (const k of blamed) {
    switch (k.type) {
      case "distance": out.add(side(k.line)); break;
      case "diameter": out.add(t("sketch.dimConflict.member.diameter", { name: nm(k.circle) })); break;
      case "radius": out.add(t("sketch.dimConflict.member.radius", { name: nm(k.e) })); break;
      case "coincident": out.add(t("sketch.dimConflict.member.joined", { a: nm(k.e1), b: nm(k.e2) })); break;
      case "midpoint": out.add(t("sketch.dimConflict.member.atMiddle", { a: nm(k.e), b: nm(k.line) })); break;
      case "pointOn": out.add(t("sketch.dimConflict.member.joined", { a: nm(k.e), b: nm(k.curve) })); break;
      case "fix": out.add(t("sketch.dimConflict.member.fixed", { name: nm(k.e) })); break;
      case "offset": {
        const src = [...new Set(k.pairs.map((p) => nm(p.src)))];
        const cpy = [...new Set(k.pairs.map((p) => nm(p.cpy)))];
        out.add(t("sketch.dimConflict.member.offset", { a: listPhrase(cpy), b: listPhrase(src) }));
        break;
      }
      default: out.add(t("sketch.dimConflict.member.generic", { name: constraintName(pointAlignment(k) ?? k.type) }));
    }
  }
  // The rectangles' own ties are blamed in bulk (every rectangle in a connected
  // conflict reports one), so listing them beside what the user actually set
  // would bury it. They name their owner only when nothing else could be named.
  if (out.size === 0) for (const id of implicitIds) out.add(t("sketch.dimConflict.member.straight", { name: nm(id) }));
  return [...out];
}

/** What to say when a dimension edit was refused in a sketch that was ALREADY
 *  red before the edit: the new number is not the problem, so blaming it sends
 *  the user to the wrong place. `already` is the constraints the sketch's last
 *  solve flagged conflicting (or redundant), as objects, since indices shift
 *  once the edit has dropped or added a dimension; `implicitIds` are the raw
 *  solver ids with no constraint object (a rectangle's own ties). Naming the
 *  entities the user sees is what makes it findable. Nothing named at all
 *  falls back to the plain sentence without a list. `offered` is set when a
 *  snap offer follows (snapOffer): then the sentence stops at what holds it,
 *  instead of telling the user to fix it by hand right above a button that
 *  does. */
export function alreadyRedMsg(
  already: SketchConstraint[],
  entities: readonly ResolvedEntity[] = [],
  implicitIds: readonly string[] = [],
  offered = false,
): string {
  const held = conflictMembers(already, entities, implicitIds);
  if (offered) {
    return held.length
      ? t("sketch.dimConflict.alreadyRedHeldOffer", { list: listPhrase(held) })
      : t("sketch.dimConflict.alreadyRedOffer");
  }
  return held.length
    ? t("sketch.dimConflict.alreadyRedHeld", { list: listPhrase(held) })
    : t("sketch.dimConflict.alreadyRed");
}

/** A join a click's SNAP made while drawing (SketchMode.emitSnapCoincidences
 *  marks it `snap: true`): a corner landed on a corner, a point on the middle
 *  of an edge, a point on a curve. The only constraints a refusal ever offers
 *  to remove. The same kinds added with the constraint tool or the menu carry
 *  no mark and are never offered: those the user asked for one by one, and a
 *  deliberate corner join is what holds two profiles together. Nor is any join
 *  saved before the mark existed: nothing says how it was made. A dimension, a
 *  Fix, an Offset, a tangency and the rest are never candidates. */
export const isDrawnSnap = (c: SketchConstraint): boolean =>
  (c.type === "coincident" || c.type === "midpoint" || c.type === "pointOn") && c.snap === true;

/** The most constraints one offer search solves, and the longest it may take
 *  (ms): a refusal waits on it, and the canvas with it. Past either, the search
 *  stops with what it has found, and with nothing found the refusal is said
 *  plainly. */
export const SNAP_SEARCH_MAX = 12;
export const SNAP_SEARCH_BUDGET_MS = 300;
/** The most single snaps the offer lets the user choose between with a button
 *  each. The toast has two buttons; past that the snaps are listed instead. */
const SNAP_CHOICE_MAX = 2;

/** Which snap(s) to offer to remove when a dimension edit came back refused.
 *  Each entry is one way out: the constraints to remove together.
 *
 *  `constraints` is the list that was SOLVED (the new or retyped dimension in
 *  it) and `blamed` indexes into it; `clears(list)` solves `list` and says
 *  whether it is satisfiable. The rule is the one a user expects:
 *
 *  - every snap made while drawing that ALONE lets the sketch take the value,
 *    the most recent (latest in the list, drawing order) first: one of them is
 *    offered as the action, two are offered side by side for the user to pick,
 *    and more are listed without a button (searching stops at one past
 *    SNAP_CHOICE_MAX), so the choice is never made silently by drawing order;
 *  - when no single snap does, every blamed snap together, if that does;
 *  - otherwise nothing: the refusal only names them.
 *
 *  Candidates are the blamed snaps, and the snaps on the shapes the edited
 *  dimension governs (planegcs can leave a member out of its conflict set),
 *  that isDrawnSnap allows. A dimension the user typed is never a candidate.
 *  Empty when there is nothing to offer. `now` is the clock the time budget
 *  reads. */
export async function snapsInTheWay(
  constraints: readonly SketchConstraint[],
  blamed: ReadonlySet<number>,
  edited: SketchConstraint,
  clears: (list: SketchConstraint[]) => Promise<boolean>,
  now: () => number = () => performance.now(),
): Promise<SketchConstraint[][]> {
  const t0 = now();
  const spent = () => now() - t0 > SNAP_SEARCH_BUDGET_MS;
  const owners = new Set(operandsOf(edited).map(ownerOf));
  const touches = (c: SketchConstraint) =>
    [...operandsOf(c), ...(c.type === "pointOn" ? [c.curve] : [])].some((id) => owners.has(ownerOf(id)));
  const pool: number[] = [];
  constraints.forEach((c, i) => {
    if (c === edited || !isDrawnSnap(c)) return;
    if (blamed.has(i) || touches(c)) pool.push(i);
  });
  // most recent first
  pool.sort((a, b) => b - a);
  const singles: SketchConstraint[][] = [];
  for (const i of pool.slice(0, SNAP_SEARCH_MAX)) {
    if (singles.length > SNAP_CHOICE_MAX || spent()) break;
    const drop = constraints[i]!;
    if (await clears(constraints.filter((k) => k !== drop))) singles.push([drop]);
  }
  if (singles.length) return singles;
  if (spent()) return [];
  const together = [...blamed].map((i) => constraints[i]).filter((k): k is SketchConstraint => !!k && k !== edited && isDrawnSnap(k));
  if (together.length > 1 && await clears(constraints.filter((k) => !together.includes(k)))) {
    return [together.sort((a, b) => constraints.indexOf(a) - constraints.indexOf(b))];
  }
  return [];
}

/** What a refusal with an offer adds: the sentence after the refusal, and its
 *  buttons (none when there are more ways out than buttons: then they are
 *  listed for the user to remove by hand). `choices` is what snapsInTheWay
 *  returned (non-empty). */
export function snapOffer(
  choices: readonly (readonly SketchConstraint[])[],
  entities: readonly ResolvedEntity[],
): { msg: string; actions: { label: string; drop: SketchConstraint[] }[] } {
  const named = choices.map((c) => listPhrase(conflictMembers(c, entities)));
  if (choices.length === 1) {
    const drop = [...choices[0]!];
    return drop.length === 1
      ? { msg: t("sketch.dimConflict.snap.one", { member: named[0]! }), actions: [{ label: t("sketch.dimConflict.snap.removeOne"), drop }] }
      : { msg: t("sketch.dimConflict.snap.many", { list: named[0]! }), actions: [{ label: t("sketch.dimConflict.snap.removeMany"), drop }] };
  }
  if (choices.length <= SNAP_CHOICE_MAX) {
    return {
      msg: t("sketch.dimConflict.snap.either", { list: listPhrase(named, "or") }),
      actions: choices.map((c, i) => ({ label: t("sketch.dimConflict.snap.removeThis", { member: named[i]! }), drop: [...c] })),
    };
  }
  return { msg: t("sketch.dimConflict.snap.anyOf", { list: listPhrase(named, "or") }), actions: [] };
}

/** The constraints a tool has just added, on trial until their solve comes back.
 *
 *  `restore` is what a DIMENSION edit needs and a constraint tool does not: the
 *  edit already dropped the dimension it replaced, so splicing out only the new
 *  one would leave the entity with no dimension at all — a second, silent loss.
 *  `msg` may be a function so the wording can name what the solver blamed, which
 *  is not known until the solve returns. */
export interface SketchTrial {
  cons: SketchConstraint[];
  msg: string | ((blamed: Set<number>, cons: SketchConstraint[]) => string);
  restore?: SketchConstraint[];
  /** The entities to go back to with `restore`: a dimension edit that wrote
   *  the typed value into the geometry first (shapeFieldWrite) has to give
   *  that back too, or the toast says "I could not" over a sketch that moved. */
  restoreEntities?: ResolvedEntity[];
  /** Set for constraints the user did not ask for one by one (Lock Dimension
   *  on a selection adds one per measured badge): the members the solve reports
   *  REDUNDANT, already implied by the rest of the sketch, are dropped instead
   *  of staying in it painted amber, and this hears which ones were kept. */
  dropRedundant?: (kept: SketchConstraint[]) => void;
  /** Set when the trial was armed in a sketch that ALREADY conflicted (Trim
   *  sets it for its joins): that sketch conflicts with or without the trial,
   *  so a conflict withdraws it only when the solve names one of its members.
   *  Unset, any conflict withdraws it, and blames it. */
  alreadyConflicting?: boolean;
  /** Set by a dimension edit in a sketch that was green before it: when the
   *  edit is refused, the refusal looks for a snap made while drawing that is
   *  in the way (snapsInTheWay) and offers `retry`, which removes `drop` and
   *  makes the same edit again as one undo step. `edited` is the dimension on
   *  trial, as it sits in the solved list. */
  snapOffer?: {
    edited: SketchConstraint;
    retry: (drop: SketchConstraint[]) => void;
    /** What to say instead of `msg` when the sketch was red before the edit
     *  AND an offer follows (alreadyRedMsg's `offered`). */
    alreadyOffered?: string;
  };
}

/** Undo a refused trial: the constraint list to go back to, and the one thing
 *  to say about it. Pure, so the withdraw rule can be tested against the real
 *  solver without constructing a SketchMode.
 *
 *  `current` is the list that was solved and `blamed` indexes into it. */
export function withdrawTrial(
  current: SketchConstraint[],
  trial: SketchTrial,
  blamed: Set<number>,
): { constraints: SketchConstraint[]; msg: string } {
  let constraints: SketchConstraint[];
  if (trial.restore) {
    constraints = trial.restore;
  } else {
    constraints = [...current];
    for (const c of trial.cons) {
      const i = constraints.lastIndexOf(c);
      if (i >= 0) constraints.splice(i, 1);
    }
  }
  const msg = typeof trial.msg === "function" ? trial.msg(blamed, current) : trial.msg;
  return { constraints, msg };
}
