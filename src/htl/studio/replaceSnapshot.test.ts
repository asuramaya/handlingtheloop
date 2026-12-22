import { describe, expect, it } from "vitest";
import { kitOf } from "./arrangement";
import { Studio } from "./studio";

// docs/session-state.md: a visit replaces the board's song (pads included) whole; it never merges.
function studio(author: string) {
  let now = 1000;
  const s = new Studio({
    nowServerMs: () => now,
    stampMs: () => (now += 1),
    toCtxTime: (ms) => ms / 1000,
    playBuffer: () => () => {},
    voiceOf: () => null as unknown as AudioBuffer,
    padSource: () => null,
    author,
    setInterval: () => 0,
    clearInterval: () => {},
  });
  return s;
}
const pad = (start: number) => ({ source: { videoId: "gbe2By4s-Dg", start, end: start + 0.5 } });

describe("Studio.replaceSnapshot — a visited board's song, whole", () => {
  it("drops what was here instead of merging it", () => {
    const mine = studio("me");
    mine.loadPad(0, pad(10)); // my pad 0
    mine.loadPad(5, pad(20)); // a pad the host doesn't have
    const host = studio("host");
    host.loadPad(0, pad(30));
    mine.applySnapshot(host.snapshot()); // the OLD way: a merge
    expect(Object.keys(kitOf(mine.doc)).sort()).toEqual(["0", "5"]); // my pad 5 lingers in the host's room
    mine.replaceSnapshot(host.snapshot());
    const kit = kitOf(mine.doc);
    expect(Object.keys(kit)).toEqual(["0"]);
    expect(kit[0].source.start).toBe(30);
  });
  it("puts a set-aside song back exactly, and null empties it", () => {
    const mine = studio("me");
    mine.loadPad(3, pad(12));
    const parked = mine.snapshot();
    mine.replaceSnapshot(null);
    expect(kitOf(mine.doc)).toEqual({});
    const host = studio("host");
    host.loadPad(3, pad(44));
    mine.applySnapshot(host.snapshot()); // the visit's room song lands on the emptied board
    mine.replaceSnapshot(parked); // leaving: ours back
    expect(kitOf(mine.doc)[3].source.start).toBe(12);
    expect(JSON.stringify(mine.snapshot())).toBe(JSON.stringify(parked));
  });
  it("clears undo, whose entries describe the board that left", () => {
    const mine = studio("me");
    mine.loadPad(1, pad(8));
    expect(mine.canUndo).toBe(true);
    mine.replaceSnapshot(null);
    expect(mine.canUndo).toBe(false);
  });
});
