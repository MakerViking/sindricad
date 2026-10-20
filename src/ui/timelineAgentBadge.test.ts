// A feature an AI agent made carries a badge on its timeline chip and says who
// made it in the hover text (the document's agentProvenance, which undo takes
// back with the feature). Rendered with the REAL Timeline against the element
// stub, as timelineAmberChip.test.ts does.
import { describe, expect, it } from "vitest";
import { FakeEl, installFakeDocument, byClass } from "./fakeDom.testkit";
import { Timeline } from "./timeline";
import type { DocumentStore } from "../document/store";
import type { CadDocument, RebuildResult } from "../types";

installFakeDocument();

describe("a feature an agent made", () => {
  it("is badged and named on its chip; the human's are not", () => {
    const root = new FakeEl("div");
    const features = [{ id: "f1", type: "box" }, { id: "f2", type: "fillet" }];
    const store = {
      document: { features, parameters: {} } as unknown as CadDocument,
      buildState: { building: false, result: { diagnostics: [], featureErrors: [] } as unknown as RebuildResult },
      busyState: { active: false, label: "", pct: null },
      rollbackIndex: features.length,
      isSuppressed: () => false,
      featureProvenance: (id: string) => (id === "f2" ? { client: "Claude Code", at: "2026-10-20T00:00:00Z" } : undefined),
      onDocChange: () => () => {},
      onBuild: () => () => {},
      onBusy: () => () => {},
    } as unknown as DocumentStore;
    new Timeline(root as unknown as HTMLElement, store).select(null);
    const [human, agent] = byClass(root, "timeline-node");
    expect(byClass(agent!, "t-agent").map((b) => b.textContent)).toEqual(["AI"]);
    expect(agent!.title).toContain("Made by Claude Code");
    expect(byClass(human!, "t-agent")).toEqual([]);
    expect(human!.title).not.toContain("Made by");
  });
});
