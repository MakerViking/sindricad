// Import progress frames (M2 design 3.6). The sidecar re-publishes an earlier
// phase during an import (READ again after a refused replane, RECOGNISE before
// the plain refacet, and every crash retry starts over), and the busy chip's
// bar must never wind back when it does.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Geometry } from "./client";

class FakeSocket {
  static made: FakeSocket[] = [];
  static readonly OPEN = 1;
  readyState = 1;
  binaryType = "";
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeSocket.made.push(this);
  }
  send() {}
  close() {}
}

beforeEach(() => {
  FakeSocket.made = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("window", { setTimeout, clearTimeout });
});
afterEach(() => vi.unstubAllGlobals());

function frames(g: Geometry, list: object[]) {
  const ws = FakeSocket.made[0]!;
  for (const f of list) ws.onmessage?.({ data: JSON.stringify(f) });
  return g;
}

describe("the import bar", () => {
  it("never goes back within one import, and starts fresh for the next", () => {
    const g = new Geometry("ws://127.0.0.1:8799");
    (g as unknown as { connect(): void }).connect();
    const seen: number[] = [];
    g.onOpProgress((pct) => seen.push(pct));
    frames(g, [
      { id: "a", status: "importing", phase: 2, label: "Recognising surfaces", pct: 70 },
      { id: "a", status: "importing", phase: 0, label: "Reading file", pct: 12 },
      { id: "a", status: "importing", phase: 3, label: "Checking the result", pct: 88 },
      { id: "a", ok: true, result: {} },
      { id: "b", status: "importing", phase: 0, label: "Reading file", pct: 5 },
    ]);
    expect(seen).toEqual([70, 70, 88, 5]);
  });

  it("keeps the label of the phase it is showing while an earlier one is clamped", () => {
    const g = new Geometry("ws://127.0.0.1:8799");
    (g as unknown as { connect(): void }).connect();
    const seen: [number, string][] = [];
    g.onOpProgress((pct, label) => seen.push([pct, label]));
    frames(g, [
      { id: "a", status: "importing", phase: 2, label: "Recognising surfaces", pct: 66, attempt: 0 },
      { id: "a", status: "importing", phase: 0, label: "Reading file", pct: 20, attempt: 0 },
    ]);
    expect(seen).toEqual([[66, "Recognising surfaces"], [66, "Recognising surfaces"]]);
  });

  it("starts over for a crash retry of the same request", () => {
    const g = new Geometry("ws://127.0.0.1:8799");
    (g as unknown as { connect(): void }).connect();
    const seen: [number, string][] = [];
    g.onOpProgress((pct, label) => seen.push([pct, label]));
    frames(g, [
      { id: "a", status: "importing", phase: 3, label: "Checking the result", pct: 88, attempt: 0 },
      { id: "a", status: "importing", phase: 0, label: "Reading file", pct: 10, attempt: 1 },
    ]);
    expect(seen).toEqual([[88, "Checking the result"], [10, "Reading file"]]);
  });
});
