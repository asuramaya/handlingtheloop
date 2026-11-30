import { describe, expect, it } from "vitest";
import type { Beatgrid } from "../analysis/analyze";
import { heldTrimDrift, loopKeepsPhase, simulateSyncRecovery, SYNC_PHASE_K, SYNC_TRIM_MAX } from "./syncLoop";

// THE PHASE LOCK THROUGH A LOOP (operator, 2026-11-18: "lock and sync fails on edge cases").
//
// AudioEngine.phaseCorrect used to `return` whenever either deck looped, the master was under a hand,
// or a grid was missing, and a return left the follower's trim exactly where the last tick had put
// it. The trim is a rate: left in place it walks the follower in a straight line for as long as the
// hold lasts. These are the numbers that walk adds up to, and the rule that replaces the hold.

const comb = (bpm: number, beats = true): Beatgrid => {
  const interval = 60 / bpm;
  const g = { bpm, firstBeat: 0.2, interval } as Beatgrid;
  if (beats) {
    const b = new Float32Array(600);
    for (let i = 0; i < b.length; i++) b[i] = 0.2 + i * interval * (1 + 0.004 * Math.sin(i / 7));
    g.beats = b;
  }
  return g;
};

describe("a held trim walks the follower off the beat", () => {
  it("a catch-up trim held through an 8-beat loop at 128 BPM walks it a fifth of a beat", () => {
    // What a pair pulling back a quarter beat rides on its way in: the loop's own number.
    const rec = simulateSyncRecovery(SYNC_PHASE_K, 0.25, 128, 2);
    const trim = Math.max(...rec.trim.map(Math.abs)); // ~1.5 %, the gentle default's peak
    const beat = 60 / 128;
    const loopS = 8 * beat;
    const walk = heldTrimDrift(trim, loopS) / beat;
    expect(walk).toBeGreaterThan(0.05); // measurable on the grid
    // and at the clamp (a big error, a fold), the same loop costs almost half a beat
    expect(heldTrimDrift(SYNC_TRIM_MAX, loopS) / beat).toBeCloseTo(0.48, 2);
    // with the trim dropped to the matched tempo for the hold, the walk is nothing
    expect(heldTrimDrift(0, loopS)).toBe(0);
  });
});

describe("loopKeepsPhase: which loops the lock can carry on through", () => {
  const g = comb(128);
  const at = (i: number) => g.beats![i];
  it("no loop, or an inactive one: yes", () => {
    expect(loopKeepsPhase(g, null)).toBe(true);
    expect(loopKeepsPhase(g, { start: at(10), end: at(10) + 0.1, active: false })).toBe(true);
  });
  it("whole beats on the deck's own (tracked, wavering) grid: yes, from a beat or from between beats", () => {
    for (const n of [1, 2, 4, 8, 16]) {
      expect(loopKeepsPhase(g, { start: at(40), end: at(40 + n), active: true }), `${n} beats`).toBe(true);
      // an IN set a third of the way into a beat, the OUT the same place n beats on
      const s = at(40) + (at(41) - at(40)) / 3;
      const e = at(40 + n) + (at(41 + n) - at(40 + n)) / 3;
      expect(loopKeepsPhase(g, { start: s, end: e, active: true }), `${n} beats off the line`).toBe(true);
    }
  });
  it("a fraction of a beat, or a hand-set loop off the grid: no", () => {
    for (const f of [0.5, 0.25, 0.0625]) expect(loopKeepsPhase(g, { start: at(40), end: at(40) + f * (at(41) - at(40)), active: true }), `${f}`).toBe(false);
    expect(loopKeepsPhase(g, { start: at(40), end: at(44) + 0.1, active: true })).toBe(false);
    expect(loopKeepsPhase(g, { start: at(40), end: at(40), active: true })).toBe(false);
  });
  it("works on a constant comb too (a grid with no tracked beats)", () => {
    const c = comb(124, false);
    expect(loopKeepsPhase(c, { start: 3 * c.interval + 0.2, end: 7 * c.interval + 0.2, active: true })).toBe(true);
    expect(loopKeepsPhase(c, { start: 3 * c.interval + 0.2, end: 3.5 * c.interval + 0.2, active: true })).toBe(false);
  });
});
