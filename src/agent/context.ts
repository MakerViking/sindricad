// i18n-ignore-file the refusal messages here are read by an agent over MCP; what the user reads goes through t()
/** What a batch's ops share while they run against one draft document. */

import type { CadDocument, Feature } from "../types";
import type { AgentSession } from "./session";
import type { IssuedRefs, UsedRef } from "./refs";
import { refuse } from "./result";
import { FEATURE_META } from "../ui/featureMeta";
import { t } from "../i18n";

export interface OpContext {
  client: string;
  session: AgentSession;
  issued: IssuedRefs;
  /** Body ids in the model as built now (a body a batch makes has no id
   *  until the build after it). */
  bodies: ReadonlySet<string>;
  /** Which agent made feature `id`, when one did (the document's provenance). */
  madeBy: (id: string) => string | undefined;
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
  /** Feature id -> the op that added it, in this call. */
  createdAt: Map<string, number>;
  /** Things the agent should know about what an op did beyond what it asked
   *  (a field change that went to the parameter driving it). */
  notes: string[];
}

export function newContext(base: Pick<OpContext, "client" | "session" | "issued" | "bodies" | "madeBy">): OpContext {
  return {
    ...base,
    aliases: new Map(),
    used: [],
    created: [],
    touched: new Set(),
    asks: [],
    noops: [],
    paramsCreated: [],
    paramsRenamed: [],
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

/** Did THIS client make the feature (its provenance, or this very batch)? */
export function ownsFeature(ctx: OpContext, id: string): boolean {
  return ctx.madeBy(id) === ctx.client || ctx.created.some((c) => c.id === id);
}

/** A feature as the user knows it: its type and its place in the timeline. */
export function featureWords(f: Feature, index: number): string {
  const meta = FEATURE_META[f.type as keyof typeof FEATURE_META];
  return t("agent.ask.feature", { type: meta?.label ?? f.type, index: index + 1 });
}

/** The next unused feature id in `draft` (DocumentStore.nextId's rule). */
export function nextIdIn(draft: CadDocument): string {
  const ids = new Set(draft.features.map((f) => f.id));
  let n = ids.size + 1;
  while (ids.has(`f${n}`)) n++;
  return `f${n}`;
}
