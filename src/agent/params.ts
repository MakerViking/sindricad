// i18n-ignore-file the refusal messages here are read by an agent over MCP; what the user reads goes through t()
/**
 * The parameter ops of doc_apply, on a DRAFT of the document. Each one goes
 * through the parameters engine exactly as the Parameters dialog does
 * (validate first, then the engine's commit), so an agent cannot store an
 * expression the dialog would refuse. The engine's recompute runs once, in
 * DocumentStore.transact, after the whole batch.
 */

import type { CadDocument, ParamDef } from "../types";
import * as params from "../params/engine";
import { oldFractionReading, spellUnitFractions } from "../params/parse";
import { unitKind } from "../document/numFields";
import { noteParamRename, paramConsent, withMoves, type OpContext } from "./context";
import { refuse } from "./result";
import { t } from "../i18n";

export type ParamOp =
  | { op: "param.set"; name: string; expr: number | string; unit?: ParamDef["unit"]; comment?: string }
  | { op: "param.delete"; name: string }
  | { op: "param.rename"; from: string; to: string };

/** Said when an agent sends back text that was saved with the old reading of a
 *  fraction: the op is no change, and the value is not what the text looks like. */
export function savedReadingNote(name: string, value: number, spelled: string): string {
  return `${name} keeps its saved value ${value}, which is not the fraction its text looks like: in saved text a unit binds to the number before it, and sending the same text changes nothing. For that fraction, send ${spelled}`;
}

export function applyParamOp(draft: CadDocument, o: ParamOp, i: number, ctx: OpContext): void {
  const defs = params.defsOf(draft);
  switch (o.op) {
    case "param.set": {
      const typed = String(o.expr).trim();
      const def = defs[o.name];
      // text that is already there keeps its saved reading; new text is read
      // the way the Parameters dialog reads it
      const expr = def?.expr === typed ? typed : spellUnitFractions(typed);
      if (def) {
        if (o.unit && o.unit !== def.unit) {
          refuse("badRequest", `parameter ${o.name} is in ${def.unit}; its unit cannot change`, { at: { op: i, path: `ops[${i}].unit` } });
        }
        const sameComment = o.comment === undefined || o.comment === (def.comment ?? "");
        if (def.expr === expr && sameComment) {
          const spelled = oldFractionReading(expr);
          if (spelled) ctx.notes.push(savedReadingNote(o.name, def.value, spelled));
          ctx.noops.push(i);
          return;
        }
        const v = params.validateExpr(draft, o.name, expr, unitKind(def.unit));
        if (!v.ok) refuse("badExpression", `ops[${i}].expr: ${v.error}`, { at: { op: i, path: `ops[${i}].expr` } });
        const consent = paramConsent(draft, ctx, o.name);
        if (consent.ask) ctx.asks.push(withMoves(t("agent.ask.paramSet", { name: o.name, from: def.expr, to: expr }), consent.moves));
        params.commitParamExpr(draft, o.name, expr);
        // its value now, for the later ops of this call that evaluate it (the
        // full recompute runs once, after the batch)
        if (v.ok) def.value = v.value;
      } else {
        const bad = params.validateName(defs, o.name);
        if (bad) refuse("badName", `ops[${i}].name: ${bad}`, { at: { op: i, path: `ops[${i}].name` } });
        const v = params.validateExpr(draft, o.name, expr, unitKind(o.unit));
        if (!v.ok) refuse("badExpression", `ops[${i}].expr: ${v.error}`, { at: { op: i, path: `ops[${i}].expr` } });
        params.commitParamExpr(draft, o.name, expr, o.unit ?? "mm");
        if (v.ok) params.defsOf(draft)[o.name]!.value = v.value;
        ctx.paramsCreated.push(o.name);
      }
      if (o.comment !== undefined) {
        const d = params.defsOf(draft)[o.name]!;
        if (o.comment) d.comment = o.comment;
        else delete d.comment;
      }
      return;
    }
    case "param.delete": {
      if (!defs[o.name]) refuse("unknownParameter", `there is no parameter ${o.name}`, { at: { op: i, path: `ops[${i}].name` } });
      const blocked = params.deleteBlockers(draft, o.name);
      if (blocked) refuse("parameterInUse", blocked, { at: { op: i, path: `ops[${i}].name` } });
      const drives = defs[o.name]!.target;
      if (drives) {
        const where = drives.kind === "feature" ? `${drives.feature}.${drives.field}` : `a dimension in sketch ${drives.sketch}`;
        ctx.notes.push(`${o.name} drove ${where}; that field keeps its value ${defs[o.name]!.value} and no longer follows a parameter`);
      }
      const consent = paramConsent(draft, ctx, o.name);
      if (consent.ask) {
        ctx.asks.push(withMoves(drives
          ? t("agent.ask.paramDeleteDriving", { name: o.name, value: defs[o.name]!.value })
          : t("agent.ask.paramDelete", { name: o.name }), consent.moves, "agent.ask.drives"));
      }
      params.commitDeleteParam(draft, o.name);
      return;
    }
    case "param.rename": {
      if (!defs[o.from]) refuse("unknownParameter", `there is no parameter ${o.from}`, { at: { op: i, path: `ops[${i}].from` } });
      if (o.from === o.to) {
        ctx.noops.push(i);
        return;
      }
      const bad = params.validateName(defs, o.to);
      if (bad) refuse("badName", `ops[${i}].to: ${bad}`, { at: { op: i, path: `ops[${i}].to` } });
      const consent = paramConsent(draft, ctx, o.from);
      if (consent.ask) ctx.asks.push(withMoves(t("agent.ask.paramRename", { from: o.from, to: o.to }), consent.moves, "agent.ask.drives"));
      noteParamRename(ctx, o.from, o.to);
      params.commitRenameParam(draft, o.from, o.to);
      const made = ctx.paramsCreated.indexOf(o.from);
      if (made >= 0) ctx.paramsCreated[made] = o.to;
      ctx.paramsRenamed.push([o.from, o.to]);
      return;
    }
  }
}
