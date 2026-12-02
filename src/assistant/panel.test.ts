// The assistant panel rendered for real against the element stub
// (fakeDom.testkit), with the REAL Approvals behind it and a fake of the Rust
// commands. What is asserted is what the user sees and what their click does:
// nothing is sent before Labs, a model and consent; replies and approval lines
// arrive as TEXT; Allow runs the parked edit and Stop denies it; "Undo this
// turn" takes back exactly the assistant's steps and refuses once the user has
// edited since.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEl, installFakeDocument } from "../ui/fakeDom.testkit";
import { Approvals } from "../agent/policy";
import { Sessions } from "../agent/session";
import { AgentChips } from "../ui/agentChips";
import type { UndoMeta } from "../document/store";
import { AssistantPanel, type PanelStore } from "./panel";
import { ASSISTANT_CLIENT, endAssistantSession, type AssistantApi, type AssistantEvent, type Settings, type View } from "./client";
import { renderMarkdown } from "./markdown";

installFakeDocument();
(globalThis as unknown as { window: unknown }).window ??= { setTimeout, clearTimeout };

const walk = (el: FakeEl, out: FakeEl[] = []): FakeEl[] => {
  out.push(el);
  for (const c of el.children) walk(c, out);
  return out;
};
const byClass = (root: FakeEl, cls: string) => walk(root).filter((e) => e.className.split(" ").includes(cls));
const one = (root: FakeEl, cls: string) => {
  const hits = byClass(root, cls);
  expect(hits.length, `.${cls}`).toBeGreaterThan(0);
  return hits[hits.length - 1]!;
};
// own text first, then the children's: a line with a button in it reads as both
const text = (el: FakeEl): string => el.textContent + el.children.map(text).join("");
const tick = () => new Promise((r) => setTimeout(r, 0));

const SETTINGS: Settings = {
  enabled: true,
  provider: { format: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-opus-5-5", effort: "medium" },
  maxToolCalls: 40,
  maxUsd: 2,
  maxOutputTokens: 64000,
  consentedHosts: ["api.anthropic.com"],
  keyFile: false,
};

/** SINDRI_AGENT=off, as Rust reports it in the view */
const agentOff = { value: false };

function viewOf(s: Settings): View {
  const host = s.provider ? new URL(s.provider.baseUrl).hostname : null;
  return {
    settings: s,
    host,
    local: host === "localhost",
    official: host === "api.anthropic.com",
    consented: !!host && s.consentedHosts.includes(host),
    pricing: { kind: "listed", price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, date: "2026-11-03" },
    busy: false,
    agentDisabled: agentOff.value,
  };
}

class FakeStore implements PanelStore {
  generation = 3;
  stack: UndoMeta[] = [];
  undos = 0;
  peekUndo() {
    return this.stack[this.stack.length - 1] ?? null;
  }
  undoHistory(n: number) {
    return this.stack.slice(-n).reverse();
  }
  undo() {
    this.stack.pop();
    this.undos++;
  }
}

function mount(settings: Partial<Settings> = {}) {
  let s: Settings = { ...SETTINGS, ...settings };
  const dialog = { allow: true };
  const endSession = vi.fn();
  let listener: ((e: AssistantEvent) => void) | null = null;
  const api = {
    get: vi.fn(async () => viewOf(s)),
    set: vi.fn(async (next: Settings) => {
      if (!next.provider?.model) throw { code: "noModel", message: "pick a model" };
      s = next;
      return viewOf(s);
    }),
    // `dialogAnswer`: what the user clicks in Rust's native dialog
    consent: vi.fn(async (host: string, granted: boolean, _prompt?: unknown) => {
      if (granted && !dialog.allow) return viewOf(s);
      s = { ...s, consentedHosts: granted ? [...s.consentedHosts, host] : s.consentedHosts.filter((h) => h !== host) };
      return viewOf(s);
    }),
    keySet: vi.fn(async () => ({ stored: true, storage: "keychain" as const })),
    keyClear: vi.fn(async () => ({ stored: false, storage: "keychain" as const })),
    keyStatus: vi.fn(async () => ({ stored: false, storage: "keychain" as const })),
    keyStorage: vi.fn(async (file: boolean) => {
      s = { ...s, keyFile: file };
      return viewOf(s);
    }),
    newConversation: vi.fn(async () => "conv-1"),
    send: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    noteUndone: vi.fn(async () => {}),
    writesOn: vi.fn(async () => true),
    listen: vi.fn(async (fn: (e: AssistantEvent) => void) => {
      listener = fn;
      return () => {};
    }),
  } satisfies AssistantApi;
  const store = new FakeStore();
  const approvals = new Approvals(() => store.generation);
  const panel = new AssistantPanel({ api, store, approvals, writesAvailable: true, openSettings: () => {}, endSession });
  const root = panel.root as unknown as FakeEl;
  const emit = (e: Record<string, unknown>) => listener!({ conversationId: "conv-1", ...e } as AssistantEvent);
  const input = root.querySelector("textarea")!;
  const sendBtn = one(root, "assistant-send");
  return { panel, root, api, store, approvals, emit, input, sendBtn, settings: () => s, dialog, endSession };
}

async function sendText(m: ReturnType<typeof mount>, words: string) {
  m.input.value = words;
  m.sendBtn.dispatch("click");
  await tick();
  await tick();
}

describe("the assistant panel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agentOff.value = false;
  });

  it("sends nothing while Labs has it off", async () => {
    const m = mount({ enabled: false });
    await m.panel.show();
    await sendText(m, "hello");
    expect(m.api.send).not.toHaveBeenCalled();
    expect(text(one(m.root, "assistant-error"))).toContain("Settings > Labs");
  });

  it("opens on setup without a model, and saving without one is refused in words", async () => {
    const m = mount({ provider: null });
    await m.panel.show();
    expect(m.root.children.find((c) => c.className === "assistant-body")!.children[1]!.hidden).toBe(false);
    const model = one(m.root, "assistant-model");
    expect(model.value).toBe(""); // never filled in for the user
    one(m.root, "assistant-save").dispatch("click");
    await tick();
    expect(text(one(m.root, "assistant-setup-status"))).toBe("Pick a model: there is no default.");
    await sendText(m, "hello");
    expect(m.api.send).not.toHaveBeenCalled();
  });

  it("asks before the first request to a host, says what leaves, then sends", async () => {
    const m = mount({ consentedHosts: [] });
    await m.panel.show();
    await sendText(m, "make it taller");
    expect(m.api.send).not.toHaveBeenCalled();
    const card = one(m.root, "assistant-consent");
    expect(text(card)).toContain("api.anthropic.com");
    expect(text(card)).toContain("Not your meshes");
    one(card, "assistant-consent-allow").dispatch("click");
    await tick();
    await tick();
    await tick();
    expect(m.api.consent).toHaveBeenCalledWith("api.anthropic.com", true, expect.objectContaining({ title: "Send to this provider?" }));
    const prompt = m.api.consent.mock.calls[0]![2] as { body: string };
    expect(prompt.body).toContain("What leaves this computer");
    expect(m.api.send).toHaveBeenCalledWith("conv-1", "make it taller", 3);
  });

  it("a No in Rust's native dialog grants nothing and sends nothing", async () => {
    const m = mount({ consentedHosts: [] });
    m.dialog.allow = false;
    await m.panel.show();
    await sendText(m, "make it taller");
    one(m.root, "assistant-consent-allow").dispatch("click");
    await tick();
    await tick();
    expect(m.api.send).not.toHaveBeenCalled();
    expect(byClass(m.root, "assistant-consent")).toHaveLength(1);
  });

  it("a local server is said to stay on the network", async () => {
    const m = mount({ provider: { format: "openaiChat", baseUrl: "http://localhost:11434/v1", model: "llama3", effort: null }, consentedHosts: [] });
    await m.panel.show();
    await sendText(m, "hi");
    expect(text(one(m.root, "assistant-consent"))).toContain("stays on your network");
  });

  it("renders a streamed reply as text, never as markup", async () => {
    const m = mount();
    await m.panel.show();
    await sendText(m, "what is this?");
    m.emit({ kind: "text", delta: "It is **a box** named `<img src=x onerror=alert(1)>`" });
    m.emit({ kind: "text", delta: "\n- one\n- two" });
    const reply = one(m.root, "assistant-reply");
    const tags = walk(reply).map((e) => e.tagName);
    expect(tags).toContain("strong");
    expect(tags).toContain("code");
    expect(tags).toContain("li");
    expect(tags).not.toContain("img");
    expect(text(reply)).toContain("<img src=x onerror=alert(1)>");
  });

  it("shows one row per tool call with what came of it", async () => {
    const m = mount();
    await m.panel.show();
    await sendText(m, "add a lid");
    m.emit({ kind: "toolStart", callId: "t1", name: "doc_read", label: null });
    m.emit({ kind: "toolEnd", callId: "t1", ok: true, code: null });
    m.emit({ kind: "toolStart", callId: "t2", name: "doc_apply", label: "add lid" });
    m.emit({ kind: "toolEnd", callId: "t2", ok: false, code: "approvalDenied" });
    const rows = byClass(m.root, "assistant-tool").map(text);
    expect(rows).toEqual(["Read the documentdone", "Changed the model: add lidyou declined"]);
  });

  it("shows the assistant's approval inline, the chip leaves it alone, and Allow runs it", async () => {
    const m = mount();
    const host = new FakeEl("div");
    const chips = new AgentChips(host as unknown as HTMLElement, {
      sessions: new Sessions(),
      approvals: m.approvals,
      stop: async () => {},
      notify: () => {},
      shownElsewhere: (c) => c === ASSISTANT_CLIENT && m.panel.isShown,
    });
    await m.panel.show();
    await sendText(m, "8 mm taller");
    const run = vi.fn(async () => ({ ok: true as const, result: { generation: 4 } }));
    const p = m.approvals.park({ client: ASSISTANT_CLIENT, kind: "edit", lines: ["change Extrude 2: distance 50 to 58 mm <b>"], run });
    chips.render();
    expect(byClass(host.children[0]!, "agent-approval")).toHaveLength(0);
    m.emit({ kind: "toolStart", callId: "t1", name: "doc_apply", label: "taller" });
    m.emit({ kind: "approval", callId: "t1", approvalId: p.id });
    const card = one(m.root, "assistant-approval");
    expect(text(card)).toContain("Assistant wants to:");
    expect(text(card)).toContain("<b>");
    expect(byClass(card, "agent-allow-session")).toHaveLength(1);
    one(card, "agent-allow").dispatch("click");
    await tick();
    expect(run).toHaveBeenCalledOnce();
    expect(text(card)).toBe("You allowed this.");
    // a save asks every time: there is nothing to grant for the session
    const save = m.approvals.park({ client: ASSISTANT_CLIENT, kind: "save", lines: ["save the document to /x.sindri"], run });
    m.emit({ kind: "approval", callId: "t2", approvalId: save.id });
    expect(byClass(one(m.root, "assistant-approval"), "agent-allow-session")).toHaveLength(0);
    await m.approvals.decide(save.id, "deny");
    // hidden, the chip takes the assistant's approvals back
    m.panel.hide();
    m.approvals.park({ client: ASSISTANT_CLIENT, kind: "save", lines: ["save"], run });
    chips.render();
    expect(byClass(host.children[0]!, "agent-approval")).toHaveLength(1);
  });

  it("Stop denies what the assistant waits on, then cancels the turn", async () => {
    const m = mount();
    await m.panel.show();
    await sendText(m, "x");
    const run = vi.fn(async () => ({ ok: true as const, result: {} }));
    const p = m.approvals.park({ client: ASSISTANT_CLIENT, kind: "edit", lines: ["x"], run });
    const other = m.approvals.park({ client: "Claude Code", kind: "edit", lines: ["y"], run });
    expect(text(m.sendBtn)).toBe("Stop");
    m.sendBtn.dispatch("click");
    await tick();
    expect(m.api.cancel).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    const left = m.approvals.pending().map((x) => x.id);
    expect(left).not.toContain(p.id);
    expect(left).toContain(other.id); // another client's request is not the assistant's to answer
    // Rust asking for a Deny (a Stop from the chip's kill switch) does the same
    const q = m.approvals.park({ client: ASSISTANT_CLIENT, kind: "edit", lines: ["z"], run });
    m.emit({ kind: "approvalCancel", approvalId: q.id });
    await tick();
    expect(m.approvals.pending().map((x) => x.id)).not.toContain(q.id);
  });

  it("Undo this turn takes back exactly the assistant's steps", async () => {
    const m = mount();
    const user: UndoMeta = { label: null, actor: "user" };
    m.store.stack.push(user);
    await m.panel.show();
    await sendText(m, "add two things");
    m.store.stack.push({ label: "a", actor: "agent:Assistant" }, { label: "b", actor: "agent:Assistant" });
    m.emit({ kind: "done", stop: "end", category: null, detail: null });
    const undo = one(m.root, "assistant-undo-turn");
    expect(text(undo)).toBe("Undo this turn (2 steps)");
    undo.dispatch("click");
    await tick();
    expect(m.store.undos).toBe(2);
    expect(m.store.stack).toEqual([user]);
    expect(m.api.noteUndone).toHaveBeenCalledOnce();
    expect(undo.disabled).toBe(true);
  });

  it("Undo this turn refuses once the user has edited since", async () => {
    const m = mount();
    await m.panel.show();
    await sendText(m, "add one");
    m.store.stack.push({ label: "a", actor: "agent:Assistant" });
    m.emit({ kind: "done", stop: "end", category: null, detail: null });
    m.store.stack.push({ label: null, actor: "user" });
    one(m.root, "assistant-undo-turn").dispatch("click");
    await tick();
    expect(m.store.undos).toBe(0);
    expect(text(m.root)).toContain("use Edit > Undo");
  });

  it("Undo this turn on an older turn waits until the later turn is gone, and never runs mid-turn", async () => {
    const m = mount();
    await m.panel.show();
    const step = (label: string): UndoMeta => ({ label, actor: "agent:Assistant" });
    await sendText(m, "first");
    m.store.stack.push(step("a1"), step("a2"));
    m.emit({ kind: "done", stop: "end", category: null, detail: null });
    await sendText(m, "second");
    m.store.stack.push(step("b1"), step("b2"), step("b3"));
    // mid-turn: every undo button is disabled
    const [first] = byClass(m.root, "assistant-undo-turn");
    expect(first!.disabled).toBe(true);
    m.emit({ kind: "done", stop: "end", category: null, detail: null });
    const [u1, u2] = byClass(m.root, "assistant-undo-turn");
    expect(text(u1!)).toBe("Undo this turn (2 steps)");
    expect(text(u2!)).toBe("Undo this turn (3 steps)");
    u1!.dispatch("click"); // turn 2 is on top: turn 1 must not take its steps
    await tick();
    expect(m.store.undos).toBe(0);
    u2!.dispatch("click");
    await tick();
    expect(m.store.undos).toBe(3);
    // now turn 1 IS on top again, and its own button works
    const u1again = byClass(m.root, "assistant-undo-turn")[0]!;
    u1again.dispatch("click");
    await tick();
    expect(m.store.undos).toBe(5);
    expect(m.store.stack).toEqual([]);
  });

  it("a new conversation ends the assistant's session grant", async () => {
    const m = mount();
    await m.panel.show();
    byClass(m.root, "assistant-icon")[0]!.dispatch("click");
    await tick();
    expect(m.endSession).toHaveBeenCalledOnce();
  });

  it("a turn that changed nothing offers no undo", async () => {
    const m = mount();
    await m.panel.show();
    await sendText(m, "just look");
    m.emit({ kind: "done", stop: "end", category: null, detail: null });
    expect(byClass(m.root, "assistant-undo-turn")).toHaveLength(0);
  });

  it("the spend cap offers to raise it and carries on without new words", async () => {
    const m = mount();
    await m.panel.show();
    await sendText(m, "big job");
    m.emit({ kind: "done", stop: "spendCap", category: null, detail: "2.01" });
    expect(text(one(m.root, "assistant-note"))).toContain("$2.01");
    one(m.root, "assistant-raise").dispatch("click");
    await tick();
    await tick();
    await tick();
    expect(m.api.set).toHaveBeenCalledWith(expect.objectContaining({ maxUsd: 4 }));
    expect(m.api.send).toHaveBeenLastCalledWith("conv-1", null, 3);
  });

  it("ignores another conversation's events, and words errors by code", async () => {
    const m = mount();
    await m.panel.show();
    await sendText(m, "x");
    m.emit({ kind: "text", delta: "mine" });
    (m.api.listen.mock.calls[0]![0] as (e: AssistantEvent) => void)({ conversationId: "other", kind: "text", delta: "NOT MINE" });
    expect(text(m.root)).not.toContain("NOT MINE");
    m.emit({ kind: "error", code: "keyRefused", message: "HTTP 401" });
    expect(text(one(m.root, "assistant-error"))).toBe("The provider refused the key. Check it in Provider and key.");
    m.emit({ kind: "error", code: "badRequest", message: "HTTP 400: bad tool" });
    expect(text(one(m.root, "assistant-error"))).toBe("The provider refused the request: HTTP 400: bad tool");
  });

  it("a key goes to Rust and leaves the field; no keychain offers the file", async () => {
    const m = mount();
    await m.panel.show();
    one(m.root, "assistant-icon").dispatch("click"); // new conversation: harmless
    const setup = byClass(m.root, "assistant-icon")[1]!;
    setup.dispatch("click");
    await tick();
    await tick();
    const field = one(m.root, "assistant-key-input");
    field.value = "sk-ant-test";
    one(m.root, "assistant-key-save").dispatch("click");
    expect(field.value).toBe("");
    await tick();
    expect(m.api.keySet).toHaveBeenCalledWith("sk-ant-test");

    m.api.keyStatus.mockRejectedValueOnce({ code: "noKeychain", message: "no keychain service is running" });
    setup.dispatch("click"); // back to chat
    setup.dispatch("click"); // and to setup again
    await tick();
    await tick();
    expect(text(m.root)).toContain("No system keychain answered");
    one(m.root, "assistant-key-file").dispatch("click");
    await tick();
    expect(m.api.keyStorage).toHaveBeenCalledWith(true);
  });

  it("with SINDRI_AGENT=off it says why and sends nothing", async () => {
    agentOff.value = true;
    const m = mount();
    await m.panel.show();
    const note = one(m.root, "assistant-writes-note");
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain("SINDRI_AGENT=off");
    await sendText(m, "hello");
    expect(m.api.send).not.toHaveBeenCalled();
    expect(text(one(m.root, "assistant-error"))).toContain("SINDRI_AGENT=off");
  });

  it("says when edits are off", async () => {
    const m = mount();
    m.api.writesOn.mockResolvedValue(false);
    await m.panel.show();
    const note = one(m.root, "assistant-writes-note");
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain("Let AI agents edit documents");
  });
});

describe("a new conversation is a new session", () => {
  it("ends the assistant's grant and what it owned, and nobody else's", () => {
    const sessions = new Sessions();
    const a = sessions.touch(ASSISTANT_CLIENT, true);
    const c = sessions.touch("Claude Code", true);
    for (const s of [a, c]) {
      s.grant = true;
      s.features.add("f3");
      s.params.add("wall");
    }
    endAssistantSession(sessions);
    expect([a.grant, a.features.size, a.params.size]).toEqual([false, 0, 0]);
    expect([c.grant, c.features.size, c.params.size]).toEqual([true, 1, 1]);
  });
});

describe("minimal markdown", () => {
  it("fences, lists and inline marks become elements with text", () => {
    const box = new FakeEl("div");
    renderMarkdown("# Plan\n```\nconst a = '<b>';\n```\n1. first\n2. *second*", box as unknown as HTMLElement);
    const tags = walk(box).map((e) => e.tagName);
    expect(tags).toEqual(expect.arrayContaining(["pre", "code", "ol", "li", "em", "strong"]));
    expect(text(box)).toContain("const a = '<b>';");
  });
  it("an unclosed marker stays text", () => {
    const box = new FakeEl("div");
    renderMarkdown("a **b and `c", box as unknown as HTMLElement);
    expect(text(box)).toBe("a **b and `c");
  });
});
