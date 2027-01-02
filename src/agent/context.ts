// i18n-ignore-file the refusal messages here are read by an agent over MCP; what the user reads goes through t()
/** What a batch's ops share while they run against one draft document. */

import type { CadDocument, Feature, PlaneDef, Vec3 } from "../types";
import type { AgentSession } from "./session";
import type { IssuedRefs, UsedRef } from "./refs";
import type { SketchReport, SketchSolver } from "./sketch";
import { refuse } from "./result";
import * as params from "../params/engine";
import { nextFeatureId } from "../document/featureIds";
import { FEATURE_META } from "../ui/featureMeta";
import { t } from "../i18n";

export interface OpContext {
  client: string;
  session: AgentSession;
  issued: IssuedRefs;
  /** Body ids in the model as built now (a body a batch makes has no id
   *  until the build after it). */
  bodies: ReadonlySet<string>;
  /** Those bodies as built, in build order, for a tool that stores where its
   *  body comes from beside the id (document/bodyLineage). Unset: only the
   *  ids are known, and such a tool stores the id alone. */
  built?: readonly { id: string; lineage?: string[]; meshOnly?: true }[];
  /** New feature ids go past this (DocumentStore.featureIdFloor), so a
   *  feature deleted and redrawn in one call gets a new id. */
  idFloor: number;
  /** Aliases named by `as`, to the ids they got, in this call only. */
  aliases: Map<string, string>;
  /** Every reference the batch stores, for the pre-flight. */
  used: UsedRef[];
  created: { alias?: string; id: string; type: string }[];
  /** Feature ids the batch created or changed (for the audit). */
  touched: Set<string>;
  /** Plain-words lines for the user, one per op that needs their consent.
   *  Empty: the batch is free. */
  asks: string[];
  /** Indexes of ops that changed nothing. */
  noops: number[];
  /** Parameters the batch created, and the ones it renamed (old -> new), for
   *  the session once it lands. */
  paramsCreated: string[];
  paramsRenamed: [string, string][];
  /** The parameters the draft had before the first op (runOps sets it). One
   *  that appears during the batch is the agent's: it named it, or wrote the
   *  expression an auto-named one (d1, d2...) holds. Unset: none is assumed. */
  paramsAtStart?: ReadonlySet<string>;
  /** New names this batch gave parameters it does NOT own (a rename of the
   *  user's, by op or by `name=expr` in a field): still the user's. */
  paramsForeign: Set<string>;
  /** Feature id -> the op that added it, in this call. */
  createdAt: Map<string, number>;
  /** Things the agent should know about what an op did beyond what it asked
   *  (a field change that went to the parameter driving it). */
  notes: string[];
  // --- sketches (W2) ---
  /** A point ON each planar face a sketch or a plane is put on, keyed by the
   *  JSON path of its reference (`ops[0].on.face`): what the stored face
   *  anchor follows, resolved by the sidecar before the batch runs. */
  facePoints: ReadonlyMap<string, FacePoint>;
  /** Bodies hidden right now: a new extrude or revolve leaves them alone, as
   *  the tools stamp it. */
  hiddenBodies: readonly string[];
  /** Where face-anchored sketches and planes sit after the last build. */
  planes: Readonly<Record<string, PlaneDef>> | undefined;
  /** The sketch open in the editor, which nothing may change. */
  openSketchId: string | null;
  solve: SketchSolver;
  /** Per sketch: entity alias -> entity id, for this call. */
  entityAliases: Map<string, Map<string, string>>;
  /** Per sketch: dimension name (an `as`, or "<entity>.width") -> constraint id. */
  dimAliases: Map<string, Map<string, string>>;
  /** Per sketch: how many entities and constraints this call added (the caps). */
  added: Map<string, { entities: number; constraints: number }>;
  sketches: SketchReport[];
}

/** A planar face, resolved for anchoring: a point on it, its normal, its body. */
export interface FacePoint {
  point: Vec3;
  normal: Vec3;
  body: string;
}

type ContextBase = Pick<OpContext, "client" | "session" | "issued" | "bodies" | "solve">
  & Partial<Pick<OpContext, "facePoints" | "hiddenBodies" | "planes" | "openSketchId" | "idFloor" | "built">>;

export function newContext(base: ContextBase): OpContext {
  return {
    facePoints: new Map(),
    hiddenBodies: [],
    planes: undefined,
    openSketchId: null,
    idFloor: 0,
    entityAliases: new Map(),
    dimAliases: new Map(),
    added: new Map(),
    sketches: [],
    ...base,
    aliases: new Map(),
    used: [],
    created: [],
    touched: new Set(),
    asks: [],
    noops: [],
    paramsCreated: [],
    paramsRenamed: [],
    paramsForeign: new Set(),
    notes: [],
    createdAt: new Map(),
  };
}

/** The feature an op names, by id or by an alias an earlier op set. */
export function featureAt(draft: CadDocument, ctx: OpContext, idOrAlias: string, op: number, path: string): { f: Feature; index: number } {
  const id = ctx.aliases.get(idOrAlias) ?? idOrAlias;
  const index = draft.features.findIndex((f) => f.id === id);
  if (index < 0) {
    refuse("unknownFeature", `${path}: there is no feature ${JSON.stringify(idOrAlias)}`, {
      at: { op, path },
      fix: "call doc_read for the feature ids",
    });
  }
  return { f: draft.features[index]!, index };
}

/** Did THIS client make the feature: in an earlier batch this run, on this
 *  document (session.features), or in this very batch? Never the document's
 *  saved provenance (see AgentSession.features): that is file content. */
export function ownsFeature(ctx: OpContext, id: string): boolean {
  return ctx.session.features.has(id) || ctx.created.some((c) => c.id === id);
}

/** Did THIS client make parameter `name`: in an earlier batch this run
 *  (session.params, which holds the auto-named ones its expressions made too),
 *  or in this batch? The ONE rule every route that changes a parameter asks
 *  by: param.set/delete/rename, and a feature or sketch field it drives. */
export function ownsParam(ctx: OpContext, name: string): boolean {
  if (ctx.paramsForeign.has(name)) return false;
  if (ctx.session.params.has(name) || ctx.paramsCreated.includes(name)) return true;
  return ctx.paramsAtStart !== undefined && !ctx.paramsAtStart.has(name);
}

/** The features NOT this client's that move when parameter `name` changes
 *  (a field bound to it, or to a parameter whose expression uses it), as the
 *  user knows them. Changing such a parameter moves the user's geometry, so
 *  it asks even when the parameter is the agent's own. */
export function userWorkDrivenBy(draft: CadDocument, ctx: OpContext, name: string): string[] {
  const ids = new Set<string>();
  for (const tg of params.drivenTargets(draft, name)) ids.add(tg.kind === "feature" ? tg.feature : tg.sketch);
  const out: string[] = [];
  draft.features.forEach((f, i) => {
    if (ids.has(f.id) && !ownsFeature(ctx, f.id)) out.push(featureWords(f, i));
  });
  return out;
}

/** Whether changing parameter `name` needs the user's consent: the ONE test
 *  param.set/delete/rename and a feature or sketch field driven by a
 *  parameter all ask by. `moves`, set only for the agent's OWN parameter: the
 *  user's features that make it ask, for the request to name (a user's
 *  parameter asks for being theirs, and the request names it already). */
export function paramConsent(draft: CadDocument, ctx: OpContext, name: string): { ask: boolean; moves: string[] } {
  if (!ownsParam(ctx, name)) return { ask: true, moves: [] };
  const moves = userWorkDrivenBy(draft, ctx, name);
  return { ask: moves.length > 0, moves };
}

/** An approval line, with the user's features it moves named after it. */
export function withMoves(line: string, moves: string[], key: "agent.ask.moves" | "agent.ask.drives" = "agent.ask.moves"): string {
  return moves.length ? t(key, { ask: line, features: moves.join(", ") }) : line;
}

/** `from` is now called `to` (an op, or `name=expr` in a field): it stays
 *  whoever's it was. */
export function noteParamRename(ctx: OpContext, from: string, to: string): void {
  if (!ownsParam(ctx, from)) ctx.paramsForeign.add(to);
}

/** A feature as the user knows it: its type and its place in the timeline. */
export function featureWords(f: Feature, index: number): string {
  const meta = FEATURE_META[f.type as keyof typeof FEATURE_META];
  return t("agent.ask.feature", { type: meta?.label ?? f.type, index: index + 1 });
}

/** The next unused feature id in `draft` (DocumentStore.nextId's rule): past
 *  every id the document has used, and past every id this call already used,
 *  so a feature deleted earlier in the batch does not hand its id on. */
export function nextIdIn(draft: CadDocument, ctx: OpContext): string {
  const id = nextFeatureId(draft.features, ctx.idFloor);
  ctx.idFloor = Number(id.slice(1));
  return id;
}
