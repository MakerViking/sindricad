// The user's side of an agent: the connected chip with Stop, and the approval
// chip, rendered for real against the element stub (fakeDom.testkit) and
// driven by its buttons, with the real Approvals and Sessions behind it. What
// is asserted is what the user sees and what their click does: the request
// lines arrive as TEXT (a feature name is document content), Allow runs the
// request, Deny does not, a save offers no "for this session", and Stop calls
// the kill switch and says what it did.
import { describe, expect, it, vi } from "vitest";
import { FakeEl, installFakeDocument } from "./fakeDom.testkit";
import { AgentChips } from "./agentChips";
import { Approvals } from "../agent/policy";
import { Sessions } from "../agent/session";

installFakeDocument();
(globalThis as unknown as { window: unknown }).window ??= { setTimeout, clearTimeout };

const walk = (el: FakeEl, out: FakeEl[] = []): FakeEl[] => {
  out.push(el);
  for (const c of el.children) walk(c, out);
  return out;
};
const withClass = (root: FakeEl, cls: string) => walk(root).filter((e) => e.className.split(" ").includes(cls));

function mount() {
  const host = new FakeEl("div");
  const sessions = new Sessions();
  const approvals = new Approvals(() => 7);
  const stop = vi.fn(async () => {});
  const notes: [string, string][] = [];
  const chips = new AgentChips(host as unknown as HTMLElement, { sessions, approvals, stop, notify: (m, k) => void notes.push([m, k]) });
  return { host, sessions, approvals, stop, notes, chips, dock: host.children[0]! };
}

describe("the agent chips", () => {
  it("show nothing until an agent calls, then who it is and whether it can edit", () => {
    const m = mount();
    expect(m.dock.hidden).toBe(true);
    m.sessions.touch("Claude Code", false);
    expect(m.dock.hidden).toBe(false);
    expect(withClass(m.dock, "agent-who")[0]!.textContent).toBe("Claude Code is connected");
    expect(withClass(m.dock, "agent-mode")[0]!.textContent).toBe("can read");
    expect(withClass(m.dock, "agent-stop"), "no Stop while it cannot edit").toEqual([]);
    m.sessions.touch("Claude Code", true);
    expect(withClass(m.dock, "agent-mode")[0]!.textContent).toBe("can edit");
    expect(withClass(m.dock, "agent-stop")).toHaveLength(1);
  });

  it("Stop calls the kill switch and says edits are off", async () => {
    const m = mount();
    m.sessions.touch("Claude Code", true);
    withClass(m.dock, "agent-stop")[0]!.dispatch("click");
    await new Promise((r) => setTimeout(r, 0));
    expect(m.stop).toHaveBeenCalledTimes(1);
    expect(m.notes).toEqual([["Agent edits are off. Turn them on again in Settings.", "info"]]);
  });

  it("an approval lists what it will do as text, and Allow runs it", async () => {
    const m = mount();
    const run = vi.fn(async () => ({ ok: true as const, result: {} }));
    const lines = ["change Extrude #2: distance 50 to 58", "<img src=x onerror=alert(1)>"];
    m.approvals.park({ client: "Claude Code", kind: "edit", lines, run });
    const card = withClass(m.dock, "agent-approval")[0]!;
    expect(withClass(card, "agent-approval-title")[0]!.textContent).toBe("Claude Code wants to:");
    expect(walk(card).filter((e) => e.tagName === "li").map((e) => e.textContent)).toEqual(lines);
    expect(withClass(card, "agent-allow-session")).toHaveLength(1);
    withClass(card, "agent-allow")[0]!.dispatch("click");
    await new Promise((r) => setTimeout(r, 0));
    expect(run).toHaveBeenCalledTimes(1);
    expect(withClass(m.dock, "agent-approval"), "answered: the chip goes").toEqual([]);
  });

  it("Deny and Escape do not run it; a save or export never offers 'for this session'", async () => {
    const m = mount();
    const run = vi.fn(async () => ({ ok: true as const, result: {} }));
    m.approvals.park({ client: "Codex", kind: "save", lines: ["save the document to /tmp/a.sindri"], run });
    m.approvals.park({ client: "Codex", kind: "export", lines: ["export the visible model"], run });
    const [save, exp] = withClass(m.dock, "agent-approval");
    expect(withClass(save!, "agent-allow-session")).toEqual([]);
    withClass(save!, "agent-deny")[0]!.dispatch("click");
    exp!.dispatch("keydown", { key: "Escape", stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 0));
    expect(run).not.toHaveBeenCalled();
    expect(m.approvals.pending()).toEqual([]);
  });
});
