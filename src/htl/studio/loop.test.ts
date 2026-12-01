import { describe, expect, it } from "vitest";
import { type LoopBrace, passes, posOf } from "./loop";

const BAR = 3840;
const L: LoopBrace = { on: true, start: 2 * BAR, end: 4 * BAR }; // bars 3–4

describe("the loop brace: song time linear, the arrangement position wraps", () => {
  it("before the end: the position IS the time; after: it wraps back to the start", () => {
    expect([0, 3 * BAR, 4 * BAR - 1].map((t) => posOf(t, L, 0))).toEqual([0, 3 * BAR, 4 * BAR - 1]);
    expect(posOf(4 * BAR, L, 0)).toBe(2 * BAR);
    expect(posOf(5 * BAR + 7, L, 0)).toBe(3 * BAR + 7);
    expect(posOf(9 * BAR, L, 0)).toBe(3 * BAR); // pass 3
  });
  it("off, or the playhead started past the end: no wrap", () => {
    expect(posOf(5 * BAR, { ...L, on: false }, 0)).toBe(5 * BAR);
    expect(posOf(9 * BAR, L, 4 * BAR)).toBe(9 * BAR);
  });
  it("passes: a window cut at every wrap, each shifted by whole loop lengths", () => {
    expect(passes(3 * BAR, 9 * BAR, L, 0)).toEqual([
      { t0: 3 * BAR, t1: 4 * BAR, shift: 0 },
      { t0: 4 * BAR, t1: 6 * BAR, shift: 2 * BAR },
      { t0: 6 * BAR, t1: 8 * BAR, shift: 4 * BAR },
      { t0: 8 * BAR, t1: 9 * BAR, shift: 6 * BAR },
    ]);
    expect(passes(5 * BAR, 5 * BAR + 10, L, 0)).toEqual([{ t0: 5 * BAR, t1: 5 * BAR + 10, shift: 2 * BAR }]);
    expect(passes(0, BAR, null, 0)).toEqual([{ t0: 0, t1: BAR, shift: 0 }]);
  });
  it("every pass maps onto the brace exactly", () => {
    for (const p of passes(0, 20 * BAR, L, 0)) {
      expect(posOf(p.t0, L, 0)).toBe(p.t0 - p.shift);
      expect(posOf(p.t1 - 1, L, 0)).toBe(p.t1 - 1 - p.shift);
    }
  });
});
