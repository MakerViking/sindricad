// What the bug report dialog hands to the shell, and what is left when the
// shell refuses it. The dialog builds itself from markup, so its controls are
// stand-ins looked up by class; everything else here is the real reporter and
// the real client wrapper, down to the `invoke` arguments.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEl, installFakeDocument } from "./fakeDom.testkit";

const shell = vi.hoisted(() => ({
  calls: [] as { cmd: string; args: Record<string, unknown> }[],
  answer: (() => Promise.resolve({ bug_id: "1", deduplicated: false })) as () => Promise<unknown>,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args: Record<string, unknown>) => {
    shell.calls.push({ cmd, args });
    return shell.answer();
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("./updates", () => ({ appVersion: async () => "0.0.0" }));
const toasts = vi.hoisted(() => [] as string[]);
vi.mock("./toast", () => ({ toast: (m: string) => { toasts.push(m); return () => {}; } }));

/** An element whose `.class` lookups answer with one stand-in per class. */
class CardEl extends FakeEl {
  private parts = new Map<string, FakeEl>();
  override querySelector(sel: string): FakeEl | null {
    if (!sel.startsWith(".")) return super.querySelector(sel);
    if (!this.parts.has(sel)) this.parts.set(sel, new FakeEl(sel));
    return this.parts.get(sel)!;
  }
}

installFakeDocument();
const doc = document as unknown as { body: FakeEl; createElement: unknown; querySelector: unknown };
doc.createElement = (tag: string) => new CardEl(tag);
const findCard = () =>
  doc.body.children.flatMap((b) => b.children).find((c) => c.className.includes("bug-report-card")) as CardEl | undefined;
doc.querySelector = () => findCard() ?? null;
const copied: string[] = [];
vi.stubGlobal("window", { __TAURI_INTERNALS__: {}, addEventListener() {}, removeEventListener() {} });
vi.stubGlobal("navigator", {
  userAgent: "test", language: "en",
  clipboard: { writeText: async (s: string) => { copied.push(s); } },
});

const { createBugReporter } = await import("./bugReporter");
const { isChoiceOpen, popModal, pushModal } = await import("./choice");
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

async function openReport(sketch?: { snapshotFeature: () => unknown }) {
  createBugReporter({
    store: { toJSON: () => `{"features":[]}` },
    geometry: { connected: true },
    sketch,
  } as unknown as Parameters<typeof createBugReporter>[0]);
  doc.body.children.find((c) => c.className === "bug-report-btn")!.dispatch("click");
  await settle();
  const card = findCard()!;
  const part = (cls: string) => card.querySelector(cls)!;
  part(".bug-cat").value = "bug";
  part(".bug-desc").value = "the hole is in the wrong place";
  return { part, send: async () => { part(".bug-send").dispatch("click"); await settle(); } };
}

beforeEach(() => {
  shell.calls.length = 0;
  shell.answer = () => Promise.resolve({ bug_id: "1", deduplicated: false });
  toasts.length = 0;
  copied.length = 0;
  while (isChoiceOpen()) popModal(); // a test that leaves its dialog open
  doc.body.children.length = 0;
});

describe("sending a bug report", () => {
  it("hands the picked category and the locale to the shell", async () => {
    const { part, send } = await openReport();
    part(".bug-cat").value = "other";
    await send();
    expect(shell.calls).toHaveLength(1);
    expect(shell.calls[0]!.cmd).toBe("ta_bug_report");
    expect(shell.calls[0]!.args).toMatchObject({ category: "other", locale: "en", documentJson: null });
  });

  it("sends once however often Send is clicked while it is on its way", async () => {
    let land!: (v: unknown) => void;
    shell.answer = () => new Promise((res) => { land = res; });
    const { part, send } = await openReport();
    await send();
    // a browser delivers no click to a disabled button
    expect(part(".bug-send").disabled).toBe(true);
    // closing meanwhile must not release the modal gate twice, which would
    // let go of whatever dialog was opened since
    part(".bug-cancel").dispatch("click");
    expect(isChoiceOpen()).toBe(false);
    pushModal("another dialog");
    land({ bug_id: "1", deduplicated: false });
    await settle();
    expect(isChoiceOpen()).toBe(true);
  });

  it("names a timeout, and leaves category and string on the clipboard", async () => {
    shell.answer = () => Promise.reject({ code: "TimedOut", message: "error sending request for url (x)" });
    const { part, send } = await openReport();
    part(".bug-cat").value = "translation";
    part(".bug-key-input").value = "menu.file.save";
    await send();
    expect(toasts[0]).toContain("took too long to answer");
    expect(toasts[0]).not.toContain("error sending request");
    expect(copied[0]).toContain("category: translation");
    expect(copied[0]).toContain("key=menu.file.save");
    expect(part(".bug-send").disabled, "the user can try again").toBe(false);
  });

  it("still saves the report when the open sketch cannot be read", async () => {
    const { send } = await openReport({ snapshotFeature: () => { throw new Error("sketch is broken"); } });
    await send();
    expect(copied[0]).toContain("the hole is in the wrong place");
    expect(toasts[0]).toContain("sketch is broken");
  });
});
