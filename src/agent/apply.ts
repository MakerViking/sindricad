// i18n-ignore-file the messages here are read by an agent over MCP; what the user reads goes through t()
/**
 * The write tools: doc_apply (the transaction executor), doc_undo, doc_redo,
 * doc_save and doc_export, and the approvals they wait on.
 *
 * Every one of them answers with what HAPPENED, or with a refusal that says
 * nothing happened. There is no third answer: the August run's lesson was that
 * every defect was `ok: true` with nothing done, so a batch of no-ops, a batch
 * that broke a feature and was taken back, and a save that found nothing to
 * save all come back as refusals with their reason.
 *
 * The order a doc_apply runs in, and why:
 *   1. gates: edits on, the user not mid-tool, the timeline not rolled back,
 *      the rate limit. Refused, never queued (decision 5).
 *   2. a dry run of every op on a COPY: unknown ids, bad expressions, bound
 *      fields, references the app never issued, all refused by path before
 *      anything else happens.
 *   3. the pre-flight: every reference resolved strictly on the model as built.
 *   4. consent: an op on the user's work parks the batch for their approval.
 *   5. the commit: the same ops on DocumentStore.transact's draft, ONE undo
 *      step labelled for the agent, then the build that includes it.
 *   6. the diff: errors on features that built before are the batch's doing;
 *      unless keepOnError, it is taken back (undoAndForget, no redo left).
 */

import type { DocumentStore, RebuildState } from "../document/store";
import type { GeometryBackend } from "../geometry/client";
import type { CadDocument, ExportFormat, FeatureError, ResolveDiag } from "../types";
import { envelope } from "./untrusted";
import { featureErrorText } from "../geometry/featureErrorText";
import { newContext, type FacePoint, type OpContext } from "./context";
import { applyParamOp, type ParamOp } from "./params";
import { applyFeatureOp, POSITIVE, type FeatureOp } from "./features";
import { applySketchOp, solveAgentSketch, type SketchOp, type SketchSolver } from "./sketch";
import { preflight, toSelector, type AgentRef, type IssuedRefs, type Resolved } from "./refs";
import type { AgentSession, Sessions } from "./session";
import type { Approvals, ApprovalKind } from "./policy";
import { DECISION_AUDIT, type AuditRecord } from "./audit";
import { fail, OpRefusal, refuse, refused, type ToolResult } from "./result";
import * as params from "../params/engine";
import { INT_FIELDS } from "../document/numFields";
import { t } from "../i18n";

/** Plan 2.3: a write answers after the build that includes it, waiting at
 *  most this long (inside Codex's per-tool timeout, far inside the broker's
 *  180 s); then `build.state: "pending"` and build_status waitFor. */
export const BUILD_WAIT_MS = 45_000;

/** How the app saves and exports for an agent: io/files.ts in the app,
 *  fakes in tests. Neither ever opens a native dialog. */
export interface AgentFiles {
  save(): Promise<string | null>;
  export(path: string, fmt: ExportFormat, opts: { body?: string; separate?: boolean }): Promise<{ ok: true; paths: string[]; warnings: FeatureError[] } | { ok: false; code: string; message: string; feature_id?: string }>;
}

export interface WriteDeps {
  store: DocumentStore;
  geometry: GeometryBackend;
  toolBusy: () => boolean;
  busyTool?: () => string | null;
  /** This build offers agent edits (bridge.AGENT_WRITES_AVAILABLE). */
  writesAvailable?: boolean;
  issued: IssuedRefs;
  sessions: Sessions;
  approvals: Approvals;
  files?: AgentFiles;
  /** Bumped by Stop. A batch that sees it move stops before it lands, or is
   *  taken back if it already had. */
  stopEpoch: () => number;
  /** The sketch solver (the editor's planegcs, headless); tests may pass another. */
  solve?: SketchSolver;
  /** Log a write that ran (or threw: null) after the user allowed it, which
   *  is long after the call that asked was answered and logged. */
  auditRun?: (s: AgentSession, r: ToolResult | null, trace: WriteTrace) => void;
}

type Op = ParamOp | FeatureOp | SketchOp;

export interface ApplyArgs {
  ops: Op[];
  label: string;
  ifGeneration?: number;
  keepOnError?: boolean;
  wait?: "build" | "none";
}

/** What a write did, for the audit (bridge.ts writes the record). */
export interface WriteTrace {
  tool: string;
  ops?: string[];
  ids?: string[];
  approval?: AuditRecord["approval"];
}

// --- shared ------------------------------------------------------------------

/** A digest of the built document (build_status `revision`): equal values,
 *  the same model. A content hash, so an undo back reads as that model again. */
export async function revisionOf(doc: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(doc));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest.subarray(0, 8), (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Why a write must not run now, or null. Reads ignore all of this. */
export function gate(deps: Pick<WriteDeps, "store" | "toolBusy" | "busyTool" | "writesAvailable">, writes: boolean): ToolResult | null {
  if (!writes) {
    // a build without agent edits has no switch to point the user at
    return fail("writesDisabled", deps.writesAvailable === false
      ? "this version of SindriCAD does not let agents edit documents; reading works"
      : "agents may not edit documents on this machine: the user can turn on \"Let AI agents edit documents\" in Settings");
  }
  if (deps.toolBusy()) {
    const tool = deps.busyTool?.() ?? null;
    return fail("userBusy", `the user has ${tool ? `${tool} open` : "a tool or a sketch open"}; try again once they have finished (this is not queued)`, {
      ...(tool ? { details: { tool } } : {}),
    });
  }
  if (deps.store.rollbackIndex < deps.store.document.features.length) {
    return fail("timelineRolledBack", "the user has rolled the timeline back to look at an earlier state; edits wait until it is rolled forward again");
  }
  return null;
}

function rateLimited(sessions: Sessions, s: AgentSession): ToolResult | null {
  const wait = sessions.retryAfter(s);
  return wait > 0 ? fail("limitExceeded", "more than 10 edits in a second; slow down", { details: { retryAfterMs: wait } }) : null;
}

const errKey = (e: FeatureError) => `${e.feature_id ?? ""}`;
const diagKey = (d: ResolveDiag) => `${d.feature_id ?? ""}|${d.kind}|${d.code ?? ""}|${d.body_id ?? ""}`;
/** A diagnostic worth reporting: a lossy or skipped resolution, or a warning
 *  with a reason (the same rule that lights the timeline's amber chip). */
const notable = (d: ResolveDiag) => d.lossy || !!d.reason;

/** An error in the agent's terms. The message is the sentence the user reads
 *  (featureErrorText fills its `{body}` and `{sketch}` slots with the names
 *  shown), enveloped when a name went in: names are document content. */
export function agentError(e: FeatureError, store: DocumentStore) {
  const text = featureErrorText(e, store.namedBodies(store.buildState.result?.bodies), store.document.features);
  const { subject: _subject, ...nameless } = e;
  const named = !!e.subject || text !== featureErrorText(nameless, undefined);
  return {
    feature_id: e.feature_id ?? null,
    code: e.code ?? null,
    message: named ? envelope(text, "message", 2000) : text,
    ...(e.body_id ? { body_id: e.body_id } : {}),
    ...(e.subject ? { subject: envelope(e.subject, "name") } : {}),
  };
}

/** A whole-op failure of the sidecar (a measure, an export): its code, and the
 *  feature to blame when it names one. The sidecar's own sentence, not the
 *  code's translation: badRequest translates to "update SindriCAD", where the
 *  sidecar says which argument was wrong. */
export function sidecarFailure(r: { code?: string; message?: string; feature_id?: string }, fallback: string, store: DocumentStore): ToolResult {
  const e = agentError({ message: r.message ?? fallback, ...(r.feature_id ? { feature_id: r.feature_id } : {}) } as FeatureError, store);
  return fail(r.code ?? fallback, e.message, r.feature_id ? { details: { feature_id: r.feature_id } } : {});
}

export function agentDiag(d: ResolveDiag, store: DocumentStore) {
  // the reason's {body} slot names a body the way the Browser does
  const shown = d.body_id ? (store.bodyName(d.body_id) ?? d.subject ?? d.body_id) : d.subject;
  const reason = d.reason?.includes("{body}") && shown ? d.reason.split("{body}").join(envelope(shown, "name")) : d.reason;
  return {
    feature_id: d.feature_id ?? null,
    kind: d.kind,
    code: d.code ?? null,
    lossy: d.lossy,
    resolved: d.resolved,
    ...(reason ? { reason } : {}),
    ...(d.body_id ? { body_id: d.body_id } : {}),
    ...(d.subject ? { subject: envelope(d.subject, "name") } : {}),
  };
}

/** A reference that now resolves to nothing (a Combine whose tool body is
 *  gone, a fillet whose edges are gone), or a Combine that lost some of its
 *  tool bodies: the feature built, as a no-op or as less than it was. The
 *  sidecar files it as a lossy diagnostic, not an error, but for a batch it is
 *  the same as breaking that feature. */
export const unresolved = (d: ResolveDiag) => d.lossy && (d.resolved === 0 || d.kind === "combine");

/** How a build came out: "failed" is no model at all, "partial" a model with
 *  features in error. */
function buildOutcome(s: RebuildState): "ok" | "partial" | "failed" {
  if (s.result?.featureErrors?.length) return "partial";
  return s.errorMessage ? "failed" : "ok";
}

/** Everything wrong with the model as built, in the agent's terms, whoever
 *  caused it (build_status, doc_undo, doc_redo). */
export function buildSummary(s: RebuildState, store: DocumentStore) {
  return {
    state: buildOutcome(s),
    bodies: s.result?.bodies?.length ?? 0,
    featureErrors: (s.result?.featureErrors ?? []).map((e) => agentError(e, store)),
    // features that built but act on nothing (or on less than they name):
    // not errors to the kernel, broken to anyone reading the model
    brokenReferences: (s.result?.diagnostics ?? []).filter(unresolved).map((d) => agentDiag(d, store)),
  };
}

/** The settled build in the agent's terms: what is new since `before`. */
function buildReport(s: RebuildState | "timeout", before: RebuildState, store: DocumentStore) {
  const noBodies: string[] = [];
  if (s === "timeout") return { state: "pending" as const, newFeatureErrors: [], newDiagnostics: [], brokenReferences: [], bodies: before.result?.bodies?.length ?? 0, newBodies: noBodies, removedBodies: noBodies };
  const preErr = new Set((before.result?.featureErrors ?? []).map(errKey));
  const preDiag = new Set((before.result?.diagnostics ?? []).filter(notable).map(diagKey));
  const errs = s.result?.featureErrors ?? [];
  const newErrs = errs.filter((e) => !preErr.has(errKey(e)));
  const newDiags = (s.result?.diagnostics ?? []).filter((d) => notable(d) && !preDiag.has(diagKey(d)));
  const state = buildOutcome(s);
  const had = new Set((before.result?.bodies ?? []).map((b) => b.id));
  return {
    state,
    newFeatureErrors: [
      ...newErrs.map((e) => agentError(e, store)),
      // the whole build failing (no partial result) is an error of its own
      ...(state === "failed" && !before.errorMessage ? [{ feature_id: s.errorFeatureId, code: null, message: s.errorMessage }] : []),
    ],
    newDiagnostics: newDiags.map((d) => agentDiag(d, store)),
    brokenReferences: newDiags.filter(unresolved).map((d) => agentDiag(d, store)),
    bodies: s.result?.bodies?.length ?? 0,
    // ids, which are positional: a body consumed by a Combine, or renumbered
    // by an insert before it, shows here
    newBodies: (s.result?.bodies ?? []).map((b) => b.id).filter((id) => !had.has(id)),
    removedBodies: [...had].filter((id) => !(s.result?.bodies ?? []).some((b) => b.id === id)),
  };
}

/** The build the document has now, settled: a baseline to diff a write against.
 *  A document that was never built has no baseline, and diffing against
 *  nothing would blame the batch for every error the document already had. */
async function settledBaseline(store: DocumentStore): Promise<RebuildState> {
  if (!store.buildState.result && !store.buildState.building && store.document.features.length) await store.rebuildNow();
  const s = await store.awaitSettled(store.generation, BUILD_WAIT_MS);
  return s === "timeout" ? store.buildState : s;
}

/** Park `run` for the user's approval, or run it now when nothing needs asking. */
function maybeAsk(deps: WriteDeps, s: AgentSession, kind: ApprovalKind, lines: string[], grantable: boolean, run: () => Promise<ToolResult>, trace: WriteTrace): Promise<ToolResult> | ToolResult {
  if (!lines.length) return run();
  if (grantable && s.grant) {
    trace.approval = "allowedForSession";
    return run();
  }
  const p = deps.approvals.park({
    client: s.client, kind, lines,
    run: async (decision) => {
      let r: ToolResult | null = null;
      try {
        return (r = await run());
      } finally {
        deps.auditRun?.(s, r, { ...trace, approval: DECISION_AUDIT[decision] });
      }
    },
  });
  trace.approval = "required";
  return fail("approvalRequired", "this needs the user's approval; they have been asked on screen", {
    fix: JSON.stringify({ tool: "approval_wait", arguments: { id: p.id } }),
    details: { approvalId: p.id, asking: lines },
  });
}

// --- doc_apply -----------------------------------------------------------------

/** Run every op of a batch on `draft`. Throws OpRefusal on the first refusal. */
async function runOps(deps: WriteDeps, draft: CadDocument, args: ApplyArgs, ctx: OpContext): Promise<void> {
  const isSuppressed = (id: string) => deps.store.isSuppressed(id);
  ctx.paramsAtStart = new Set(Object.keys(draft.paramDefs ?? {}));
  for (let i = 0; i < args.ops.length; i++) {
    const o = args.ops[i]!;
    if (o.op.startsWith("param.")) applyParamOp(draft, o as ParamOp, i, ctx);
    else if (o.op.startsWith("sketch.")) await applySketchOp(draft, o as SketchOp, i, ctx);
    else applyFeatureOp(draft, o as FeatureOp, i, ctx, isSuppressed);
  }
  checkCounts(draft);
}

/** Every planar face a batch puts a sketch or a construction plane on, with
 *  a point ON it: what the stored anchor follows the face by
 *  (geom_select.resolve_face_on_plane reads a point a click would have
 *  picked; a face's centroid is not one on a ring or an L). Asked of the
 *  sidecar before the batch runs, since the ops themselves never wait on it.
 *  Only issued by:"match" references, judged strictly, as the pre-flight does. */
async function facePoints(deps: WriteDeps, args: ApplyArgs): Promise<Map<string, FacePoint>> {
  const wanted: { path: string; op: number; ref: AgentRef }[] = [];
  args.ops.forEach((o, i) => {
    if (o.op === "sketch.create" && typeof o.on === "object" && "face" in o.on) wanted.push({ path: `ops[${i}].on.face`, op: i, ref: o.on.face });
    if (o.op === "feature.add" && o.feature.type === "datumPlane") {
      const from = (o.feature as { from?: unknown }).from;
      if (from && typeof from === "object" && "face" in from) wanted.push({ path: `ops[${i}].feature.from.face`, op: i, ref: (from as { face: AgentRef }).face });
    }
  });
  const out = new Map<string, FacePoint>();
  if (!wanted.length) return out;
  const bodies = new Set((deps.store.buildState.result?.bodies ?? []).map((b) => b.id));
  const items = wanted.map((w, k) => {
    const sel = toSelector(w.ref, "face", deps.issued, w.op, w.path, bodies) as { body?: string; kind: string; by: string };
    if (sel.by !== "match") {
      refuse("badRequest", `${w.path} must name ONE face: a by:"match" reference from geom_query`, { at: { op: w.op, path: w.path } });
    }
    const { body, ...rest } = sel;
    return { id: `face${k}`, kind: "face", body, sel: rest, onFace: true };
  });
  if (!deps.geometry.queryForAgent) refuse("unsupported", "this geometry backend cannot resolve faces (VITE_GEOM=rust)");
  const r = await deps.geometry.queryForAgent!(deps.store.buildDocument(), items);
  if (!r.ok) refuse(r.code ?? "queryFailed", `a face could not be resolved: ${r.message ?? "query failed"}`);
  const results = (r.result as { results?: { ok?: boolean; count?: number; code?: string; error?: string; diagnostics?: { lossy?: boolean }[]; entities?: { body: string; sel: { fp?: { surface?: string; normal?: number[] } }; onFace?: number[] }[] }[] }).results ?? [];
  wanted.forEach((w, k) => {
    const res = results[k];
    const at = { op: w.op, path: w.path };
    if (!res?.ok) refuse(res?.code === "matchImplausible" ? "matchImplausible" : (res?.code ?? "unknownReference"), `${w.path} does not resolve plausibly on the model as it is now: ${res?.error ?? "no answer"}`, { at });
    if ((res!.diagnostics ?? []).some((d) => d.lossy)) {
      refuse("staleReference", `${w.path} was taken from the model before it changed, and now only resolves to its nearest candidate`, { at, fix: "call geom_query again and pass the reference it returns now" });
    }
    const ent = res!.entities?.[0];
    const fp = ent?.sel.fp;
    if (res!.count !== 1 || !ent) refuse("unknownReference", `${w.path} matches ${res!.count ?? 0} faces, not one`, { at });
    if (fp?.surface !== "plane" || !fp.normal || !ent!.onFace) {
      refuse("notPlanar", `${w.path} is a ${fp?.surface ?? "non-planar"} face; a sketch or a plane needs a planar one`, { at });
    }
    out.set(w.path, { point: ent!.onFace as [number, number, number], normal: fp!.normal as [number, number, number], body: ent!.body });
  });
  return out;
}

/** What a parameter drives must still make sense. A number written straight
 *  into a field is checked where it is written; one that arrives through a
 *  parameter was not: `cnt = 2.5` driving a pattern's count was rounded on the
 *  way to the field, silently, and `wall = -2` built as a 2 mm wall. */
function checkCounts(draft: CadDocument): void {
  const probe = structuredClone(draft);
  params.recompute(probe);
  for (const [name, def] of Object.entries(probe.paramDefs ?? {})) {
    const tg = def.target;
    if (tg?.kind !== "feature") continue;
    const type = probe.features.find((f) => f.id === tg.feature)?.type;
    if (type && POSITIVE[type]?.includes(tg.field) && !(def.value > 0)) {
      refuse("badRequest", `parameter ${name} = ${def.value} drives ${tg.feature}.${tg.field}, which must be greater than 0`, {
        fix: `give ${name} a positive value`,
      });
    }
    const min = INT_FIELDS[tg.field];
    if (min === undefined) continue;
    if (!Number.isInteger(def.value) || def.value < min) {
      refuse("badRequest", `parameter ${name} = ${def.value} drives ${tg.feature}.${tg.field}, which must be a whole number of at least ${min}`, {
        fix: `give ${name} a whole value`,
      });
    }
  }
}

function contextFor(deps: WriteDeps, s: AgentSession, faces: ReadonlyMap<string, FacePoint>): OpContext {
  const planes = deps.store.buildState.result?.planes;
  return newContext({
    client: s.client,
    session: s,
    issued: deps.issued,
    bodies: new Set((deps.store.buildState.result?.bodies ?? []).map((b) => b.id)),
    built: deps.store.buildState.result?.bodies ?? [],
    idFloor: deps.store.featureIdFloor,
    solve: deps.solve ?? solveAgentSketch,
    facePoints: faces,
    hiddenBodies: deps.store.hiddenBodyIds(),
    ...(planes ? { planes } : {}),
    openSketchId: deps.store.openSketchId?.() ?? null,
  });
}

/** `by:"nearest"` anywhere in a batch: refused by name, before the schema
 *  check would call it merely "not allowed". */
function findNearest(v: unknown, path: string): string | null {
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const hit = findNearest(v[i], `${path}[${i}]`);
      if (hit) return hit;
    }
  } else if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (o.by === "nearest") return path;
    for (const [k, x] of Object.entries(o)) {
      const hit = findNearest(x, path ? `${path}.${k}` : k);
      if (hit) return hit;
    }
  }
  return null;
}

/** A reference written flat ({body, by, fp}) rather than {body, sel:{...}}:
 *  the schema would only say `sel` is missing. Same shape lesson as
 *  geom_query's flat-selector refusal. */
function findFlatRef(v: unknown, path: string): string | null {
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const hit = findFlatRef(v[i], `${path}[${i}]`);
      if (hit) return hit;
    }
  } else if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if ("by" in o && "body" in o && !("sel" in o)) return path;
    for (const [k, x] of Object.entries(o)) {
      const hit = findFlatRef(x, path ? `${path}.${k}` : k);
      if (hit) return hit;
    }
  }
  return null;
}

export function flatRefRefusal(params: unknown): ToolResult | null {
  const path = findFlatRef(params, "");
  if (!path) return null;
  return fail("badRequest", `${path} has its selector written on the reference itself; the selector goes inside \`sel\`: {"body": ..., "sel": {"kind": ..., "by": ..., ...}}, exactly as geom_query returns it`, {
    at: { op: Number(/^ops\[(\d+)\]/.exec(path)?.[1] ?? 0), path },
    fix: "pass an entity from geom_query's result verbatim",
  });
}

export function nearestRefusal(params: unknown): ToolResult | null {
  const path = findNearest(params, "");
  if (!path) return null;
  return fail("nearestRefused", `${path} is a by:"nearest" selector, which edits refuse: it is not judged, and on the labelled corpus it bound the wrong edge in 26 of 187 picks with nothing said`, {
    fix: "call geom_query and pass the by:\"match\" reference it returns verbatim",
  });
}

/** The user opened another document (New, Open) while a batch waited. The batch
 *  was written against the old one, whose ids mean other features here. */
const documentReplaced = (landed = false): ToolResult => fail("documentReplaced", landed
  ? "this batch landed, but the user opened another document while it was building, so how it built is not known. The document open now does not have it"
  : "the user opened another document before this landed; nothing was changed", {
  fix: "call doc_read: the document open now is a different one",
});

export async function docApply(deps: WriteDeps, s: AgentSession, args: ApplyArgs, writes: boolean, trace: WriteTrace): Promise<ToolResult> {
  trace.ops = args.ops.map((o) => (o.op === "feature.add" ? `${o.op}:${(o as Extract<FeatureOp, { op: "feature.add" }>).feature.type}` : o.op));
  const blocked = gate(deps, writes) ?? rateLimited(deps.sessions, s);
  if (blocked) return blocked;
  if (args.ifGeneration !== undefined && args.ifGeneration !== deps.store.generation) {
    return fail("staleGeneration", args.ifGeneration > deps.store.generation
      ? `generation ${args.ifGeneration} does not exist yet; the document is at ${deps.store.generation}`
      : `the document is at generation ${deps.store.generation}, not ${args.ifGeneration}: someone edited it since you read it`, {
      fix: "call doc_read again, then retry with the new generation",
      details: { generation: deps.store.generation },
    });
  }
  const opened = deps.store.replacements;
  const replaced = () => deps.store.replacements !== opened;
  // the dry run: every refusal a batch can earn from the document alone, on a copy
  let ctx: OpContext;
  try {
    ctx = contextFor(deps, s, await facePoints(deps, args));
    await runOps(deps, structuredClone(deps.store.document), args, ctx);
  } catch (e) {
    if (replaced()) return documentReplaced();
    if (e instanceof OpRefusal) return refused(e.refusal);
    throw e;
  }
  if (ctx.noops.length === args.ops.length) {
    return fail("nothingToDo", "every op in this batch would leave the document exactly as it is, so nothing was done", { details: { noops: ctx.noops } });
  }
  let resolved: Resolved[];
  try {
    resolved = await preflight(deps.geometry, deps.store.buildDocument(), ctx.used, deps.issued);
  } catch (e) {
    if (replaced()) return documentReplaced();
    if (e instanceof OpRefusal) return refused(e.refusal);
    throw e;
  }
  if (replaced()) return documentReplaced(); // before the user is asked about it
  trace.ids = [...ctx.touched];
  return maybeAsk(deps, s, "edit", ctx.asks, true, () => commitBatch(deps, s, args, resolved, trace, opened), trace);
}

/** Steps 5 and 6. Runs again from the top on the document as it is NOW (an
 *  approval may have waited minutes), so nothing checked earlier is trusted.
 *  `opened` is DocumentStore.replacements as the batch was checked: the waits
 *  below are long enough for the user to open another document. */
async function commitBatch(deps: WriteDeps, s: AgentSession, args: ApplyArgs, resolved: Resolved[], trace: WriteTrace, opened: number): Promise<ToolResult> {
  const { store } = deps;
  const again = gate(deps, s.writes);
  if (again) return again;
  const replaced = () => store.replacements !== opened;
  const epoch = deps.stopEpoch();
  const before = await settledBaseline(store);
  if (replaced()) return documentReplaced();
  const paramsBefore = { ...(store.document.paramDefs ?? {}) };
  let ctx: OpContext | null = null;
  let r;
  try {
    // the faces again: an approval may have waited while the model changed
    const faces = await facePoints(deps, args);
    r = await store.transact(args.label, `agent:${s.client}`, async (draft) => {
      // asked as the draft is taken: nothing can come between this and the copy
      if (replaced()) refuse("documentReplaced", "the user opened another document");
      const c = contextFor(deps, s, faces);
      await runOps(deps, draft, args, c);
      if (deps.stopEpoch() !== epoch) throw new OpRefusal({ code: "stopped", message: "the user stopped agent access before this landed; nothing was changed" });
      ctx = c;
    }, args.ifGeneration !== undefined ? { ifGeneration: args.ifGeneration } : {});
  } catch (e) {
    if (replaced()) return documentReplaced();
    if (e instanceof OpRefusal) return refused(e.refusal);
    throw e;
  }
  if (!r.committed) {
    if (replaced()) return documentReplaced();
    if (r.reason === "blocked") {
      return fail("sketchConflict", "a sketch this batch drives cannot satisfy it, so nothing was changed", { details: { notes: r.notes ?? [] } });
    }
    if (r.reason === "staleGeneration") {
      return fail("staleGeneration", `the document moved to generation ${r.generation}`, { details: { generation: r.generation } });
    }
    return fail("userEdited", "the user edited the document while this batch was being worked out, so it was not applied; read it again", { details: { generation: r.generation } });
  }
  const c = ctx as OpContext | null;
  if (c) trace.ids = [...c.touched]; // what landed, not what the dry run would have made
  // every parameter the batch added, the auto-named ones an expression field
  // makes (d1, d2...) included: they are in the user's parameter table now
  const renamedTo = new Set((ctx as OpContext | null)?.paramsRenamed.map(([, to]) => to) ?? []);
  const parametersCreated = Object.keys(store.document.paramDefs ?? {}).filter((n) => !(n in paramsBefore) && !renamedTo.has(n));
  for (const name of c?.paramsCreated ?? []) s.params.add(name);
  // what it made is its own from now on, in this run and on this document only
  for (const made of c?.created ?? []) s.features.add(made.id);
  for (const [from, to] of c?.paramsRenamed ?? []) if (s.params.delete(from)) s.params.add(to);
  // ...and everything else the batch brought into the table that is not a
  // user's parameter under a new name: the dN an expression field made, a
  // name given through `name=expr`. All of it is the agent's to change later
  // without asking, by param.set as by the field (the cam batch: d7 asked
  // through one route and not the other).
  const now = store.document.paramDefs ?? {};
  for (const name of Object.keys(now)) if (!(name in paramsBefore) && !c?.paramsForeign.has(name)) s.params.add(name);
  for (const name of [...s.params]) if (!(name in now)) s.params.delete(name);

  const settled = args.wait === "none" ? "timeout" : await store.awaitSettled(r.generation, BUILD_WAIT_MS);
  if (replaced()) return documentReplaced(true); // the build that settled is the new document's
  if (deps.stopEpoch() !== epoch) {
    const undone = store.undoAndForget(r.step);
    return fail("stopped", undone
      ? "the user stopped agent access while this batch was building, so it was taken back; the document is as it was"
      : "the user stopped agent access while this batch was building; it could not be taken back because the user edited on top of it");
  }
  const build = args.wait === "none"
    ? { state: "pending" as const, newFeatureErrors: [], newDiagnostics: [], brokenReferences: [], bodies: store.buildState.result?.bodies?.length ?? 0, newBodies: [] as string[], removedBodies: [] as string[] }
    : buildReport(settled, before, store);
  const broke = build.newFeatureErrors.length + build.brokenReferences.length > 0;
  if (broke && !args.keepOnError) {
    if (store.undoAndForget(r.step)) {
      // answer once the document as it was is built again, or build_status
      // straight after would still describe the state that was taken back
      await store.awaitSettled(store.generation, BUILD_WAIT_MS);
      return fail("reverted", "after this batch, features failed to build or now act on nothing (listed), so it was taken back and the document is as it was. Fix the cause, or pass keepOnError to keep it and let the user see the errors", {
        details: { newFeatureErrors: build.newFeatureErrors, brokenReferences: build.brokenReferences, newDiagnostics: build.newDiagnostics },
      });
    }
    // not ok: nobody asked to keep a broken model. Whether the batch is still
    // in it depends on what the user did, so the agent has to look.
    return fail("revertBlocked", "after this batch, features failed to build or now act on nothing (listed), and it could NOT be taken back because the document's history changed while it was building (the user edited, or undid something). It may still be in the document, with those errors", {
      fix: "call build_status and doc_read, then repair or delete what is broken, and tell the user",
      details: {
        generation: store.generation, created: c?.created ?? [],
        newFeatureErrors: build.newFeatureErrors, brokenReferences: build.brokenReferences, newDiagnostics: build.newDiagnostics,
      },
    });
  }
  const notes = [...(c?.notes ?? []), ...(r.notes ?? [])];
  return {
    ok: true,
    result: {
      generation: store.generation,
      revision: await revisionOf(store.buildDocument()),
      undo: { label: args.label },
      created: c?.created ?? [],
      ...(c?.sketches.length ? { sketches: c.sketches } : {}),
      ...(parametersCreated.length ? { parametersCreated } : {}),
      ...(c?.noops.length ? { noops: c.noops } : {}),
      resolved,
      build,
      ...(notes.length ? { notes } : {}),
      ...(broke ? { keptWithErrors: true } : {}),
    },
  };
}

// --- doc_undo / doc_redo ---------------------------------------------------------

export async function docUndoRedo(deps: WriteDeps, s: AgentSession, which: "undo" | "redo", steps: number, writes: boolean, trace: WriteTrace): Promise<ToolResult> {
  const blocked = gate(deps, writes) ?? rateLimited(deps.sessions, s);
  if (blocked) return blocked;
  const history = which === "undo" ? deps.store.undoHistory(steps) : deps.store.redoHistory(steps);
  if (history.length < steps) {
    return fail(which === "undo" ? "nothingToUndo" : "nothingToRedo", `there ${history.length === 1 ? "is" : "are"} only ${history.length} step${history.length === 1 ? "" : "s"} to ${which}`);
  }
  const mine = `agent:${s.client}`;
  const theirs = history.filter((m) => m.actor !== mine);
  const lines = theirs.length
    ? [t(which === "undo" ? "agent.ask.undo" : "agent.ask.redo", { count: steps, theirs: theirs.length })]
    : [];
  const run = async (): Promise<ToolResult> => {
    const again = gate(deps, s.writes);
    if (again) return again;
    // the user may have edited since this was asked: the steps are re-read
    const now = which === "undo" ? deps.store.undoHistory(steps) : deps.store.redoHistory(steps);
    if (now.length < steps || now.some((m, k) => m !== history[k])) {
      return fail("userEdited", `the ${which} history changed while this waited; read the document again`);
    }
    for (let k = 0; k < steps; k++) {
      if (which === "undo") deps.store.undo();
      else deps.store.redo();
    }
    const settled = await deps.store.awaitSettled(deps.store.generation, BUILD_WAIT_MS);
    return {
      ok: true,
      result: {
        [which === "undo" ? "undone" : "redone"]: history.map((m) => ({ label: m.label === null ? null : envelope(m.label, "label"), by: m.actor === "user" ? "user" : "agent" })),
        generation: deps.store.generation,
        revision: await revisionOf(deps.store.buildDocument()),
        build: settled === "timeout" ? { state: "pending" } : buildSummary(settled, deps.store),
      },
    };
  };
  return maybeAsk(deps, s, "undo", lines, true, run, trace);
}

// --- doc_save / doc_export -------------------------------------------------------

export async function docSave(deps: WriteDeps, s: AgentSession, writes: boolean, trace: WriteTrace): Promise<ToolResult> {
  const blocked = gate(deps, writes) ?? rateLimited(deps.sessions, s);
  if (blocked) return blocked;
  const path = deps.store.filePath;
  if (!deps.files || !path) {
    return fail("noFilePath", "this document has never been saved, so there is no file to save it to; the user has to Save As first (agents never pick a file)");
  }
  if (!deps.store.dirty) return fail("nothingToDo", "the document has no unsaved changes");
  const run = async (): Promise<ToolResult> => {
    const again = gate(deps, s.writes);
    if (again) return again;
    if (deps.store.filePath !== path) return fail("userEdited", "the document was saved somewhere else or replaced while this waited");
    const err = await deps.files!.save();
    return err ? fail("saveFailed", err) : { ok: true, result: { saved: true, generation: deps.store.generation } };
  };
  return maybeAsk(deps, s, "save", [t("agent.ask.save", { path })], false, run, trace);
}

const EXT: Record<ExportFormat, string[]> = { stl: [".stl"], "3mf": [".3mf"], step: [".step", ".stp"], glb: [".glb"] };

export async function docExport(deps: WriteDeps, s: AgentSession, args: { format: ExportFormat; path: string; body?: string; separate?: boolean }, writes: boolean, trace: WriteTrace): Promise<ToolResult> {
  const blocked = gate(deps, writes) ?? rateLimited(deps.sessions, s);
  if (blocked) return blocked;
  if (!deps.files) return fail("unsupported", "exporting needs the desktop app");
  const { path, format } = args;
  const absolute = path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
  if (!absolute || path.includes("\0")) return fail("badRequest", "path must be an absolute file path", { at: { op: 0, path: "path" } });
  if (!EXT[format].some((e) => path.toLowerCase().endsWith(e))) {
    return fail("badRequest", `path must end in ${EXT[format].join(" or ")} for ${format}`, { at: { op: 0, path: "path" } });
  }
  if (args.body !== undefined && !(deps.store.buildState.result?.bodies ?? []).some((b) => b.id === args.body)) {
    return fail("unknownBody", `there is no body ${JSON.stringify(args.body)}`, { fix: "call doc_read for the body ids" });
  }
  if (args.body !== undefined && args.separate) return fail("badRequest", "body and separate do not go together: one body is one file", { at: { op: 0, path: "separate" } });
  const what = args.body
    ? t("agent.ask.exportBody", { body: deps.store.bodyName(args.body) ?? args.body })
    : args.separate ? t("agent.ask.exportSeparate") : t("agent.ask.exportVisible");
  const run = async (): Promise<ToolResult> => {
    const again = gate(deps, s.writes);
    if (again) return again;
    const r = await deps.files!.export(path, format, { ...(args.body ? { body: args.body } : {}), ...(args.separate ? { separate: true } : {}) });
    if (!r.ok) {
      const refused = r.code === "toolOpen" || r.code === "allHidden" || r.code === "nothing";
      return refused ? fail("exportRefused", r.message) : sidecarFailure(r, "exportFailed", deps.store);
    }
    return {
      ok: true,
      result: {
        written: r.paths,
        // features whose geometry is missing from the file, and notes about it
        warnings: r.warnings.map((w) => agentError(w, deps.store)),
      },
    };
  };
  return maybeAsk(deps, s, "export", [t("agent.ask.export", { what, format: format.toUpperCase(), path })], false, run, trace);
}
