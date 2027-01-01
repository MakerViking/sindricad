// i18n-ignore-file every string here is read by an agent over MCP, never shown in the UI
/**
 * Answers an external agent's tool calls about, and edits to, the LIVE document.
 *
 * The sidecar is stateless (the whole document travels with every call), so the
 * frontend is the only thing that knows what the user is actually looking at.
 * That is why this bridge exists in TypeScript rather than in Rust or in the
 * sidecar.
 *
 * ```text
 * sindri_mcp (stdio) ──socket──▶ agent_ipc.rs ──event──▶ THIS ──▶ store + sidecar
 * ```
 *
 * This file is still the ONLY place a tool name maps to code: the dispatch
 * table below is the complete set of verbs. Reads never touch the store's
 * mutation paths. Writes (schema.ts marks them) all go through apply.ts, which
 * gates them on the user's "Let AI agents edit documents" toggle (as Rust read
 * it for this request; Rust also refuses them by name, a second wall), on the
 * user being idle, on consent for anything that touches the user's own work,
 * and lands each as one labelled undo step.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

import type { DocumentStore } from "../document/store";
import type { GeometryBackend } from "../geometry/client";
import { envelope } from "./untrusted";
import { validate } from "./validate";
import { mcpTools, schemaDoc, toolDef } from "./schema";
import { fail, type ToolResult } from "./result";
import { IssuedRefs } from "./refs";
import { Sessions, type AgentSession } from "./session";
import { Approvals, WAIT_MS } from "./policy";
import type { AuditRecord, AuditSink } from "./audit";
import { agentField, settableFields } from "./features";
import { describeSketch, solveAgentSketch, type SketchSolver } from "./sketch";
import {
  BUILD_WAIT_MS, docApply, docExport, docSave, docUndoRedo, flatRefRefusal, gate, nearestRefusal, revisionOf, unresolved,
  type AgentFiles, type ApplyArgs, type WriteDeps, type WriteTrace,
} from "./apply";

export type { ToolResult } from "./result";

/** What the Rust broker sends us. `seq` is ITS key, and must come back unchanged
 *  or the reply lands in no one's hands. */
interface AgentRequest {
  seq: number;
  tool: string;
  params: Record<string, unknown>;
  /** The Settings toggle "Let AI agents edit documents" as RUST read it for
   *  this request (agent_ipc owns the setting, so the webview cannot disagree
   *  with the broker about it). */
  writes?: boolean;
  /** The MCP client's self-reported name (display and provenance only). */
  client?: string | null;
}

/** Where view_show draws: the viewport, in the app. */
export interface ViewHost {
  /** Highlight these faces (by fingerprint centroid + normal) and edges (by
   *  midpoint); frame them when asked. Answers how many it could find on
   *  screen: a fingerprint is the kernel's, the screen is a mesh. */
  show(faces: { centroid: number[]; normal: number[]; area?: number }[], edges: { mid: number[]; length?: number }[], frame: boolean): { faces: number; edges: number };
}

export interface BridgeDeps {
  store: DocumentStore;
  geometry: GeometryBackend;
  /** The user is in a tool, a sketch or a choice dialog (main.ts toolBusy). A
   *  write then is refused, never queued: an edit to an open sketch is
   *  overwritten when it finishes, and a queued one would land on a document
   *  the agent no longer understands. Reads always run. */
  toolBusy: () => boolean;
  /** What the user has open, in a word ("sketch", "a dialog"), for userBusy's
   *  details. Only said, never decided on: toolBusy decides. */
  busyTool?: () => string | null;
  view?: ViewHost;
  files?: AgentFiles;
  /** The sketch solver for sketch authoring and sketch_read: the editor's
   *  planegcs, headless, when absent (tests may pass another). */
  solve?: SketchSolver;
  audit?: AuditSink;
  /** Whether this build offers agent edits; AGENT_WRITES_AVAILABLE when absent. */
  writesAvailable?: boolean;
  /** Stop (the kill switch) on the Rust side: edits off, token rotated. */
  stopBroker?: () => Promise<void>;
}

/** The bridge's memory for this run: who is calling, what the user approved,
 *  which references were handed out. One per app (per deps object). */
export class AgentState {
  readonly sessions = new Sessions();
  readonly issued = new IssuedRefs();
  readonly approvals: Approvals;
  private epoch = 0;

  constructor(readonly deps: BridgeDeps) {
    this.approvals = new Approvals(
      () => deps.store.generation,
      () => Date.now(),
      (client) => {
        const s = this.sessions.active(Infinity).find((x) => x.client === client);
        if (s) s.grant = true;
      },
    );
  }

  get stopEpoch(): number {
    return this.epoch;
  }

  /** The kill switch (the connected chip's Stop): Rust turns edits off and
   *  rotates the token; here every pending approval ends, every grant is
   *  withdrawn, and a batch in flight stops before it lands or is taken back. */
  async stop(): Promise<void> {
    this.epoch++;
    this.approvals.cancelAll("stopped", "the user stopped agent access");
    this.sessions.clearGrants();
    for (const s of this.sessions.active(Infinity)) s.writes = false;
    await this.deps.stopBroker?.();
  }

  /** The user turned edits off in Settings: what was waiting on them lapses. */
  writesTurnedOff(): void {
    this.approvals.cancelAll("writesDisabled", "the user turned agent edits off");
    for (const s of this.sessions.active(Infinity)) s.writes = false;
  }

  /** The document was replaced (New, Open): grants and approvals were about
   *  the old one, and so were the references handed out. */
  documentReplaced(): void {
    this.approvals.cancelAll("approvalExpired", "the user opened another document");
    this.sessions.forgetDocument();
  }

  writeDeps(): WriteDeps {
    return {
      store: this.deps.store,
      geometry: this.deps.geometry,
      toolBusy: this.deps.toolBusy,
      ...(this.deps.busyTool ? { busyTool: this.deps.busyTool } : {}),
      writesAvailable: writesOffered(this.deps),
      issued: this.issued,
      sessions: this.sessions,
      approvals: this.approvals,
      ...(this.deps.files ? { files: this.deps.files } : {}),
      ...(this.deps.solve ? { solve: this.deps.solve } : {}),
      stopEpoch: () => this.epoch,
    };
  }
}

const states = new WeakMap<BridgeDeps, AgentState>();
export function agentState(deps: BridgeDeps): AgentState {
  let s = states.get(deps);
  if (!s) states.set(deps, (s = new AgentState(deps)));
  return s;
}

/**
 * The document to send to the sidecar for any measuring or inspecting call.
 *
 * `store.document` is the RAW SAVED doc. Body ids are positional per rebuild, so
 * measuring the raw doc answers about DIFFERENT BODIES than the ones on screen,
 * with `ok: true` and no warning anywhere. `buildDocument()` is the built state,
 * and is the only correct input here.
 */
const liveDoc = (store: DocumentStore) => store.buildDocument();

// --- reads ---------------------------------------------------------------------

async function buildStatus(deps: BridgeDeps, waitFor?: number): Promise<ToolResult> {
  const store = deps.store;
  if (waitFor !== undefined) {
    if (waitFor > store.generation) {
      return fail("badRequest", `generation ${waitFor} does not exist yet; the document is at ${store.generation}`);
    }
    await store.awaitSettled(waitFor, BUILD_WAIT_MS);
  }
  const b = store.buildState;
  return {
    ok: true,
    result: {
      // true from the moment an edit schedules its build: the fields below
      // describe the last build, which may not include the latest edit yet
      building: b.building || store.rebuildDue,
      builtGeneration: b.generation,
      generation: store.generation,
      // what would refuse a write right now (userBusy), so an agent can see it
      // without trying one
      userBusy: deps.toolBusy() ? (deps.busyTool?.() ?? "a tool") : null,
      revision: await revisionOf(liveDoc(store)),
      bodies: b.result?.bodies?.length ?? 0,
      // The composed sentence, not the raw one: it is the same text the human is
      // looking at, with the `{body}` slot already filled.
      error: b.errorMessage ?? null,
      errorFeatureId: b.errorFeatureId ?? null,
      // features that built but act on nothing (or on less than they name):
      // not errors to the kernel, broken to anyone reading the model
      brokenReferences: (b.result?.diagnostics ?? []).filter(unresolved).map((d) => ({
        feature_id: d.feature_id ?? null, kind: d.kind, resolved: d.resolved, ...(d.reason ? { reason: d.reason } : {}),
      })),
      featureErrors: (b.result?.featureErrors ?? []).map((e) => ({
        feature_id: e.feature_id ?? null,
        message: e.message,
        code: e.code ?? null,
        body_id: e.body_id ?? null,
        ...(e.subject ? { subject: envelope(e.subject, "name") } : {}),
      })),
    },
  };
}

function docRead(store: DocumentStore, detail: "summary" | "full" = "summary", only?: string[]): unknown {
  const doc = liveDoc(store);
  const raw = store.document;
  const unknownIds = (only ?? []).filter((id) => !raw.features.some((f) => f.id === id));
  const summary = {
    generation: store.generation,
    ...(unknownIds.length ? { unknownIds } : {}),
    // Feature NAMES are user- and file-supplied; types and ids are ours.
    features: doc.features.map((f, i) => ({
      index: i,
      id: f.id,
      type: f.type,
      ...(("name" in f && (f as { name?: string }).name)
        ? { name: envelope((f as { name?: string }).name, "name") }
        : {}),
    })).filter((f) => !only || only.includes(f.id)),
    // Hidden bodies are still built and measurable, but an export leaves them out.
    bodies: (store.buildState.result?.bodies ?? []).map((b) => ({
      id: b.id,
      name: envelope(store.bodyName(b.id) ?? b.name, "name"),
      faceCount: b.faceCount,
      ...(store.isBodyVisible(b.id) ? {} : { hidden: true }),
    })),
    parameters: Object.keys(doc.parameters ?? {}),
    suppressed: store.rollbackIndex < doc.features.length ? { rollbackIndex: store.rollbackIndex } : null,
    filePath: store.filePath ? envelope(store.filePath, "path", 1024) : null,
    unsaved: store.dirty,
  };
  if (detail !== "full") return summary;

  // Full: the RAW document's features (a suppressed one is still there to edit),
  // each with what feature.set takes and how each dimension is driven.
  const defs = raw.paramDefs ?? {};
  const boundBy = new Map<string, string>();
  for (const [name, def] of Object.entries(defs)) {
    if (def.target?.kind === "feature") boundBy.set(`${def.target.feature}.${def.target.field}`, name);
  }
  const features = raw.features
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => !only || only.includes(f.id))
    .map(({ f, i }) => {
      const fields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(f)) {
        if (k === "id" || k === "type" || k === "name" || k === "entities" || k === "constraints" || k === "patterns") continue;
        fields[agentField(f.type, k)] = v;
      }
      const settable = settableFields(f);
      const drivenBy: Record<string, { parameter: string; expr: string }> = {};
      for (const field of Object.keys(settable)) {
        const p = boundBy.get(`${f.id}.${field}`);
        if (p) drivenBy[field] = { parameter: p, expr: defs[p]!.expr };
      }
      const made = store.featureProvenance(f.id);
      return {
        index: i,
        id: f.id,
        type: f.type,
        ...(("name" in f && (f as { name?: string }).name) ? { name: envelope((f as { name?: string }).name, "name") } : {}),
        fields,
        settable,
        ...(Object.keys(drivenBy).length ? { drivenBy } : {}),
        ...(store.isSuppressed(f.id) ? { suppressed: true } : {}),
        ...(i >= store.rollbackIndex ? { rolledBack: true } : {}),
        ...(made ? { madeBy: envelope(made.client, "client") } : {}),
        ...(f.type === "sketch" ? { entityCount: f.entities.length, constraintCount: f.constraints?.length ?? 0, editWith: "sketch_read, then doc_apply sketch.edit" } : {}),
        // a stored face anchor: the build re-derives the plane from that face
        // every time, so `plane` is only where it sat at the last build
        ...((f.type === "sketch" || f.type === "datumPlane") && f.face ? { followsFace: true } : {}),
        ...(f.type === "datumPlane" && f.between
          ? { midplane: "halfway between the two references in `between`, re-derived every build (`plane` is only where it last sat); `offset` moves it off that halfway plane along its normal" }
          : {}),
        ...(f.type === "datumPlane" && f.hinge
          ? { planeAtAngle: "through the line `hinge` (or the line between its two points), turned `angle` degrees from `angleFrom` about it (`flip` the other way), re-derived every build (`plane` is only where it last sat); `offset` moves it along its normal" }
          : {}),
        ...(f.type === "datumPlane" && f.normalTo
          ? { planeNormalTo: "square to the curve `normalTo` at `along` (0 its start, 1 its end) of its length, re-derived every build (`plane` is only where it last sat); `offset` moves it along the curve's direction there" }
          : {}),
        ...(f.type === "datumPlane" && (f.throughPoints || f.throughLines)
          ? { planeThrough: `through the ${f.throughPoints ? "three points in `throughPoints`" : "two lines in `throughLines`"}, re-derived every build (\`plane\` is only where it last sat, and the side it faces); \`offset\` moves it along its normal` }
          : {}),
      };
    });
  const parameters = Object.entries(defs).map(([name, d]) => ({
    name,
    expr: d.expr,
    value: d.value,
    unit: d.unit,
    ...(d.target ? { drives: d.target } : {}),
    ...(d.comment ? { comment: envelope(d.comment, "comment") } : {}),
  }));
  return { ...summary, features, parameters };
}

async function sketchRead(deps: BridgeDeps, id: string): Promise<ToolResult> {
  const doc = deps.store.document;
  const f = doc.features.find((x) => x.id === id);
  if (!f) return fail("unknownFeature", `there is no feature ${JSON.stringify(id)}`, { fix: "call doc_read for the feature ids" });
  if (f.type !== "sketch") return fail("badRequest", `${id} is a ${f.type}, not a sketch`);
  const open = deps.store.openSketchId?.() === f.id;
  return { ok: true, result: await describeSketch(f, doc, deps.store.buildState.result?.planes, deps.solve ?? solveAgentSketch, open) };
}

/**
 * Envelope the document-authored strings in a measure reply.
 *
 * The sidecar's reply is also what the app renders for a human, so it carries
 * `bodies[].name` and `warnings[].subject` as PLAIN text: correct for a toast,
 * wrong for an agent. A body is named the way the Browser names it
 * (`store.bodyName`), as doc.read does.
 *
 * Rebuilt field-by-field rather than mutated: the reply is a wire object the
 * caller also holds, and this must not depend on knowing every key it carries.
 */
function envelopeMeasured(result: unknown, store: DocumentStore): unknown {
  if (!result || typeof result !== "object") return result;
  const r = result as Record<string, unknown>;
  const mark = (v: unknown, key: string, kind: string) => {
    if (!v || typeof v !== "object") return v;
    const o = v as Record<string, unknown>;
    return key in o ? { ...o, [key]: envelope(o[key], kind) } : o;
  };
  const shownName = (b: unknown) => {
    if (!b || typeof b !== "object") return b;
    const o = b as Record<string, unknown>;
    const shown = typeof o.id === "string" ? store.bodyName(o.id) : undefined;
    return shown === undefined ? o : { ...o, name: shown };
  };
  return {
    ...r,
    ...(Array.isArray(r.bodies)
      ? { bodies: r.bodies.map((b) => mark(shownName(b), "name", "name")) }
      : {}),
    ...(Array.isArray(r.warnings)
      ? { warnings: r.warnings.map((w) => mark(w, "subject", "subject")) }
      : {}),
  };
}

async function geomMeasure(deps: BridgeDeps, params: Record<string, unknown>): Promise<ToolResult> {
  // Both geometry ops are OPTIONAL on the backend interface: the in-process Rust
  // spike implements neither. Guarding beats a stub that always throws.
  if (!deps.geometry.massProperties) {
    return fail("unsupported", "this geometry backend cannot measure (VITE_GEOM=rust)");
  }
  const bodies = Array.isArray(params.bodies) ? (params.bodies as string[]) : undefined;
  const checks = params.checks === true;
  const r = await deps.geometry.massProperties(liveDoc(deps.store), {
    ...(bodies ? { bodies } : {}),
    ...(checks ? { checks } : {}),
  });
  return r.ok ? { ok: true, result: envelopeMeasured(r.result, deps.store) } : fail("measureFailed", r.message ?? "measure failed");
}

async function geomQuery(deps: BridgeDeps, params: Record<string, unknown>, state: AgentState): Promise<ToolResult> {
  if (!deps.geometry.queryForAgent) {
    return fail("unsupported", "this geometry backend cannot query (VITE_GEOM=rust)");
  }
  if (!Array.isArray(params.items)) {
    return fail("badRequest", "geom_query needs an `items` array; call sindri_schema for the shape");
  }
  const r = await deps.geometry.queryForAgent(liveDoc(deps.store), params.items as object[]);
  if (!r.ok) return fail(r.code ?? "queryFailed", r.message ?? "query failed");
  // every reference handed out here may be stored by a later edit (refs.ts)
  state.issued.noteQueryReply(r.result);
  return { ok: true, result: r.result };
}

async function viewShow(deps: BridgeDeps, params: { refs: unknown[]; frame?: boolean }, state: AgentState): Promise<ToolResult> {
  if (!deps.view) return fail("unsupported", "there is no viewport to show this in");
  if (!deps.geometry.queryForAgent) return fail("unsupported", "this geometry backend cannot query (VITE_GEOM=rust)");
  const items = params.refs.map((ref, i) => {
    const r = ref as { body?: string; sel?: { kind?: string } };
    if (!r || typeof r !== "object" || !r.sel || typeof r.sel !== "object") return null;
    return { id: `v${i}`, kind: r.sel.kind, ...(r.body ? { body: r.body } : {}), sel: r.sel };
  });
  const bad = items.findIndex((x) => x === null);
  if (bad >= 0) return fail("badRequest", `refs[${bad}] is not a reference ({body, sel}) from geom_query`);
  const built = new Set((deps.store.buildState.result?.bodies ?? []).map((b) => b.id));
  const noBody = params.refs.findIndex((ref) => !built.has((ref as { body?: string }).body ?? ""));
  if (noBody >= 0) return fail("unknownBody", `refs[${noBody}].body: there is no such body in the model as built now`, { fix: "call doc_read for the body ids" });
  // as in edits: a fingerprint this app did not hand out would still resolve,
  // and the user would be shown something the agent only imagined
  const invented = params.refs.findIndex((ref) => {
    const r = ref as { body?: string; sel: { kind?: string; by?: string; fp?: unknown } };
    return r.sel.by === "match" && !state.issued.has(r.sel.kind as "face", r.body ?? "", r.sel.fp);
  });
  if (invented >= 0) {
    return fail("unknownReference", `refs[${invented}] is not a reference this app handed out`, { fix: "call geom_query and pass a reference from its result verbatim" });
  }
  const r = await deps.geometry.queryForAgent(liveDoc(deps.store), items as object[]);
  if (!r.ok) return fail(r.code ?? "queryFailed", r.message ?? "query failed");
  const results = (r.result as { results?: { ok?: boolean; code?: string; error?: string; diagnostics?: { lossy?: boolean }[]; entities?: { sel?: { kind?: string; fp?: Record<string, number[] | number> } }[] }[] }).results ?? [];
  // a reference taken before the model changed may still resolve, to its
  // nearest candidate: say which ones did, rather than highlight in silence
  const stale = results.flatMap((x, i) => ((x.diagnostics ?? []).some((d) => d.lossy) ? [i] : []));
  const refusedAt = results.findIndex((x) => !x.ok);
  if (refusedAt >= 0) {
    return fail(results[refusedAt]!.code ?? "queryFailed", `refs[${refusedAt}]: ${results[refusedAt]!.error ?? "did not resolve"}`);
  }
  const faces: { centroid: number[]; normal: number[]; area?: number }[] = [];
  const edges: { mid: number[]; length?: number }[] = [];
  for (const res of results) {
    for (const e of res.entities ?? []) {
      const fp = e.sel?.fp;
      if (!fp) continue;
      if (e.sel?.kind === "face") faces.push({ centroid: fp.centroid as number[], normal: fp.normal as number[], ...(typeof fp.area === "number" ? { area: fp.area } : {}) });
      else edges.push({ mid: fp.mid as number[], ...(typeof fp.length === "number" ? { length: fp.length } : {}) });
    }
  }
  const shown = deps.view.show(faces, edges, params.frame === true);
  const missing = faces.length - shown.faces + edges.length - shown.edges;
  if (shown.faces + shown.edges === 0) {
    return fail("notShown", `the references resolved (${faces.length} faces, ${edges.length} edges) but none could be found on screen to highlight`);
  }
  return {
    ok: true,
    result: {
      highlighted: { faces: shown.faces, edges: shown.edges },
      ...(missing ? { notOnScreen: missing } : {}),
      ...(stale.length ? { staleRefs: stale, note: "these references were taken before the model changed and resolved to their nearest candidate; query again to be sure" } : {}),
      framed: params.frame === true,
    },
  };
}

/** The write gate as W0 named it: off, or the user busy, refuses a write. */
export const writeRefusal = (deps: BridgeDeps, writes: boolean): ToolResult | null => gate(deps, writes);

/**
 * Whether this build offers agent edits at all: the Settings switch "Let AI
 * agents edit documents" is shown, and the write tools are listed to MCP
 * clients, only when it does. True since the W2 bar held (decision 15, met
 * 2026-12-02: 25 cold runs plus a real-shell check). The Settings switch still
 * starts OFF, and with it off Rust refuses every write tool by name.
 */
export const AGENT_WRITES_AVAILABLE = true;

// --- dispatch -----------------------------------------------------------------

/** Does this build offer agent edits (deps can say, for tests; else the flag). */
const writesOffered = (deps: BridgeDeps) => deps.writesAvailable ?? AGENT_WRITES_AVAILABLE;

export interface CallContext {
  writes?: boolean;
  client?: string | null;
}

export async function handleTool(
  tool: string,
  params: Record<string, unknown>,
  deps: BridgeDeps,
  call: CallContext = {},
): Promise<ToolResult> {
  const state = agentState(deps);
  const writes = call.writes === true;
  const session = state.sessions.touch(call.client, writes);

  // The shim's tools/list: the schema the validator below uses, verbatim.
  // A build without agent edits lists the read tools only, so a model is not
  // handed tools that can only ever refuse.
  if (tool === "agent.tools") {
    const all = mcpTools();
    const offered = writesOffered(deps) ? all : all.filter((t) => !toolDef(t.name.replace("_", "."))?.write);
    return { ok: true, result: { tools: offered } };
  }

  const def = toolDef(tool);
  if (!def) {
    // Named explicitly so a model that guessed `doc.patch` learns the surface
    // rather than that it mistyped.
    return fail("unknownTool", `no such tool: ${tool.replace(".", "_")}. Call sindri_schema for the list.`);
  }
  // nearest first: the schema would only call it "not allowed"
  const nearest = def.write ? (nearestRefusal(params) ?? flatRefRefusal(params)) : null;
  const invalid = nearest ? null : validate(def.inputSchema, params);
  if (nearest || invalid) {
    const r = nearest ?? fail("badRequest", `${invalid!.path} ${invalid!.message}`, {
      at: { op: opIndex(invalid!.path), path: invalid!.path },
      fix: "call sindri_schema for the shapes",
    });
    if (def.write) audit(deps, session, tool, r, {});
    return r;
  }

  if (!def.write) return read(tool, params, deps, state);

  const trace: WriteTrace = {};
  const w = state.writeDeps();
  let r: ToolResult;
  switch (tool) {
    case "doc.apply":
      r = await docApply(w, session, params as unknown as ApplyArgs, writes, trace);
      break;
    case "doc.undo":
    case "doc.redo":
      r = await docUndoRedo(w, session, tool === "doc.undo" ? "undo" : "redo", (params.steps as number | undefined) ?? 1, writes, trace);
      break;
    case "approval.wait":
      r = await approvalWait(state, session, params.id as string, writes);
      break;
    case "doc.save":
      r = await docSave(w, session, writes, trace);
      break;
    case "doc.export":
      r = await docExport(w, session, params as unknown as { format: "stl"; path: string; body?: string; separate?: boolean }, writes, trace);
      break;
    default:
      r = fail("unknownTool", `no such tool: ${tool}`);
  }
  audit(deps, session, tool, r, trace);
  return r;
}

/** The op index a schema path points into (`ops[3].feature` -> 3), or 0. */
function opIndex(path: string): number {
  const m = /^ops\[(\d+)\]/.exec(path);
  return m ? Number(m[1]) : 0;
}

async function read(tool: string, params: Record<string, unknown>, deps: BridgeDeps, state: AgentState): Promise<ToolResult> {
  switch (tool) {
    case "sindri.schema":
      return { ok: true, result: schemaDoc() };
    case "build.status":
      return buildStatus(deps, params.waitFor as number | undefined);
    case "doc.read":
      return { ok: true, result: docRead(deps.store, params.detail as "full" | undefined, params.features as string[] | undefined) };
    case "sketch.read":
      return sketchRead(deps, params.id as string);
    case "geom.measure":
      return geomMeasure(deps, params);
    case "geom.query":
      return geomQuery(deps, params, state);
    case "view.show":
      return viewShow(deps, params as { refs: unknown[]; frame?: boolean }, state);
  }
  return fail("unknownTool", `no such tool: ${tool}`);
}

async function approvalWait(state: AgentState, s: AgentSession, id: string, writes: boolean): Promise<ToolResult> {
  if (!writes) return gate(state.deps, false)!;
  const p = state.approvals.pending().find((a) => a.id === id);
  if (p && p.client !== s.client) return fail("approvalUnknown", `approval ${id} belongs to another client`);
  return state.approvals.wait(id, WAIT_MS);
}

/** One audit record per write call. Codes, op kinds and ids only (audit.ts). */
function audit(deps: BridgeDeps, s: AgentSession, tool: string, r: ToolResult, trace: WriteTrace) {
  if (!deps.audit) return;
  const code = r.ok ? "ok" : r.error.code;
  const approval: AuditRecord["approval"] | undefined = trace.approval
    ?? (tool === "approval.wait"
      ? (r.ok ? "allowed" : code === "approvalDenied" ? "denied" : code === "approvalExpired" ? "expired" : undefined)
      : undefined);
  deps.audit({
    at: new Date().toISOString(),
    client: s.client,
    tool,
    code,
    ...(trace.ops ? { ops: trace.ops } : {}),
    ...(trace.ids?.length ? { ids: trace.ids } : {}),
    ...(approval ? { approval } : {}),
  });
}

/**
 * Subscribe to the broker. Returns an unlisten fn; in practice the app holds it
 * for its whole life.
 *
 * Every failure path still calls `agent_result`. A tool that throws and answers
 * nothing would leave the broker's slot parked until its 180 s timeout, and the
 * agent staring at a stall it cannot diagnose; so the catch-all is not
 * defensive clutter, it is the difference between an error and a hang.
 */
export async function installAgentBridge(deps: BridgeDeps): Promise<UnlistenFn> {
  return listen<AgentRequest>("agent://request", async (ev) => {
    const { seq, tool, params, writes, client } = ev.payload;
    const payload = await answer(tool, params ?? {}, deps, { writes: writes === true, client: client ?? null });
    try {
      await invoke("agent_result", { seq, payload });
    } catch {
      // The broker is gone (app shutting down). Nothing useful to do, and
      // nowhere to report it to.
    }
  });
}

/** handleTool with the catch-all: what both the broker and the DEV test
 *  handle (window.__sindri.agent) call, so the two run the same code. */
export async function answer(tool: string, params: Record<string, unknown>, deps: BridgeDeps, call: CallContext): Promise<ToolResult> {
  try {
    return await handleTool(tool, params, deps, call);
  } catch (e) {
    return fail("toolThrew", e instanceof Error ? e.message : String(e));
  }
}
