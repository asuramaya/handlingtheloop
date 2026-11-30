import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hw, pressIntent, pressLight, showPress } from "./hwPress";

// A fake DOM: one element per data-hw token, recording whether it is lit.
const lit = new Map<string, boolean>();
const el = (token: string) => ({ toggleAttribute: (_: string, on: boolean) => void lit.set(token, on) });

beforeEach(() => {
  vi.useFakeTimers();
  lit.clear();
  vi.stubGlobal("CSS", { escape: (s: string) => s });
  vi.stubGlobal("document", {
    querySelectorAll: (sel: string) => {
      const token = /data-hw~="([^"]+)"/.exec(sel)![1];
      return [el(token)];
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("hwPress: the on-screen twin of a controller press (operator, 2026-11-16)", () => {
  it("tags a control with each action it answers to, per deck", () => {
    expect(hw("A", "cue")).toBe("A:cue");
    expect(hw("B", "hotcue1", "beatLoop1")).toBe("B:hotcue1 B:beatLoop1");
  });

  it("lights while held and goes out on the release", () => {
    pressLight("A", "cue", true, 0);
    expect(lit.get("A:cue")).toBe(true);
    pressLight("A", "cue", false, 500);
    expect(lit.get("A:cue")).toBe(false);
  });

  it("a quick tap still shows for the minimum time", () => {
    pressLight("B", "play", true, 0);
    pressLight("B", "play", false, 20);
    expect(lit.get("B:play")).toBe(true);
    vi.advanceTimersByTime(200);
    expect(lit.get("B:play")).toBe(false);
  });

  it("a press whose release never arrives lets go by itself", () => {
    pressLight("A", "jogBack", true, 0);
    vi.advanceTimersByTime(3000);
    expect(lit.get("A:jogBack")).toBe(false);
  });

  it("goes to the room as a board press, down then up, even for a button with no release", () => {
    const sent: unknown[] = [];
    showPress("A", "hotcue3", undefined, (i) => sent.push(i));
    expect(sent).toEqual([pressIntent("A", "hotcue3", true), pressIntent("A", "hotcue3", false)]);
    expect(sent[0]).toEqual({ kind: "board", deck: "A", id: "press", phase: "down", arg: "hotcue3" });
  });
});
