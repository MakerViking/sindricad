// File > Save Image's panel, on the element stub: the options the user clicks
// are the options the shot is rendered with, the file is offered as
// "<document>.png", the choice is remembered for next time, and an open sketch
// (which dims every body) stops the shot with a reason instead of saving a
// dimmed picture.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEl, installFakeDocument, installFakeEvents } from "./fakeDom.testkit";
import type { ShotImage, ShotOptions } from "../viewport/presentationShot";

const toasts: string[] = [];
vi.mock("./toast", () => ({ toast: (msg: string) => void toasts.push(msg) }));

installFakeDocument();
installFakeEvents();
const store = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
  key: () => null,
  length: 0,
} as Storage;
const { SaveImagePanel, loadShotOptions } = await import("./saveImage");

function find(root: FakeEl, pred: (el: FakeEl) => boolean): FakeEl | null {
  if (pred(root)) return root;
  for (const c of root.children) {
    const hit = find(c, pred);
    if (hit) return hit;
  }
  return null;
}

function mount(blocked: string | null = null) {
  const body = (globalThis.document as unknown as { body: FakeEl }).body;
  body.children.length = 0;
  const rendered: ShotOptions[] = [];
  const written: { bytes: Uint8Array; name: string }[] = [];
  const panel = new SaveImagePanel({
    render: (opts) => {
      rendered.push(opts);
      return { width: 4, height: 2, data: new Uint8ClampedArray(32) } satisfies ShotImage;
    },
    viewSize: () => ({ width: 800, height: 500 }),
    docName: () => "Bracket.sindri",
    blocked: () => blocked,
    write: async (bytes, name) => {
      written.push({ bytes, name });
      return `/home/me/${name}`;
    },
    encode: async (img) => new Uint8Array([img.width, img.height]),
  });
  panel.show();
  const root = body.children[0]!;
  const chip = (row: string, value: string) =>
    find(root, (el) => el.tagName === "button" && el.getAttribute("data-value") === value
      && find(root, (r) => r.getAttribute("data-row") === row)!.contains(el))!;
  const select = find(root, (el) => el.tagName === "select")!;
  const action = (a: string) => find(root, (el) => el.getAttribute("data-panel-action") === a)!;
  const warning = () => find(root, (el) => el.className === "tool-panel-warn")?.textContent ?? "";
  return { panel, root, rendered, written, chip, select, action, warning };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => store.clear());

describe("Save Image panel", () => {
  it("renders with the options picked and offers <document>.png", async () => {
    const m = mount();
    m.chip("background", "transparent").dispatch("click");
    m.select.value = "uhd";
    m.select.dispatch("change");
    m.chip("edges", "edges").dispatch("click"); // on by default: this turns it off
    m.action("ok").dispatch("click");
    await settle();
    expect(m.rendered).toEqual([{ background: "transparent", size: "uhd", edges: false }]);
    expect(m.written.map((w) => w.name)).toEqual(["Bracket.png"]);
    expect([...m.written[0]!.bytes]).toEqual([4, 2]);
    expect(m.panel.isOpen).toBe(false);
    expect(toasts.at(-1)).toBe("Saved a 4 × 2 image to /home/me/Bracket.png");
  });

  it("remembers the options for next time", async () => {
    const m = mount();
    m.chip("background", "white").dispatch("click");
    m.action("ok").dispatch("click");
    await settle();
    expect(loadShotOptions().background).toBe("white");
    const again = mount();
    again.action("ok").dispatch("click");
    await settle();
    expect(again.rendered[0]!.background).toBe("white");
  });

  it("an open sketch stops the shot with a reason, and the panel stays", async () => {
    const m = mount("Finish the sketch first");
    m.action("ok").dispatch("click");
    await settle();
    expect(m.rendered).toEqual([]);
    expect(m.written).toEqual([]);
    expect(m.warning()).toBe("Finish the sketch first");
    expect(m.panel.isOpen).toBe(true);
  });

  it("Cancel saves nothing", async () => {
    const m = mount();
    m.action("cancel").dispatch("click");
    await settle();
    expect(m.rendered).toEqual([]);
    expect(m.panel.isOpen).toBe(false);
  });

  it("ignores stored junk and falls back to the defaults", () => {
    store.set("sindricad.saveImage", JSON.stringify({ background: "plaid", size: 7, edges: "yes" }));
    expect(loadShotOptions()).toEqual({ background: "viewport", size: "window2x", edges: true });
    store.set("sindricad.saveImage", "{not json");
    expect(loadShotOptions().size).toBe("window2x");
  });
});
