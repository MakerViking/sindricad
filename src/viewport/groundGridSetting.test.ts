// View > Ground Grid is persisted like the other view settings: off stays off
// across a restart, and anything unexpected in storage means the default (on).
import { beforeEach, describe, expect, it } from "vitest";
import { loadGroundGrid, saveGroundGrid } from "./groundGridSetting";

const store = new Map<string, string>();
(globalThis as unknown as { localStorage: Pick<Storage, "getItem" | "setItem"> }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
};

beforeEach(() => store.clear());

describe("ground grid setting", () => {
  it("is on until the user turns it off", () => {
    expect(loadGroundGrid()).toBe(true);
  });

  it("survives a restart either way", () => {
    saveGroundGrid(false);
    expect(loadGroundGrid()).toBe(false);
    saveGroundGrid(true);
    expect(loadGroundGrid()).toBe(true);
  });

  it("reads junk as on", () => {
    store.set("sindricad.groundGrid", "maybe");
    expect(loadGroundGrid()).toBe(true);
  });
});
