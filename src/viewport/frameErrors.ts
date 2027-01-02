// The render loop survives a step that throws: it logs and tries again on the
// next frame. A fault that is still there next frame therefore used to print 60
// console lines a second, and put nothing at all in a bug report, so a report
// of a frozen or blank view had no trace of why.
//
// Here each distinct message is logged once and kept as a sticky fact, which
// the crumb ring cannot push out.
import { stickyFact } from "../diagnostics/breadcrumbs";

/** A message that carries a changing number is a new message every frame. Past
 *  this many the log says no more and the sticky list keeps room for others. */
const MAX_DISTINCT = 5;
const seen = new Set<string>();

export function noteFrameError(where: string, e: unknown): void {
  const key = `${where}: ${e instanceof Error ? e.message : String(e)}`;
  if (seen.has(key) || seen.size >= MAX_DISTINCT) return;
  seen.add(key);
  console.error(`[viewport] ${where} error (continuing, logged once):`, e);
  // i18n-ignore diagnostic for a bug report, English on purpose
  stickyFact(`[viewport] ${key}`);
}
