import { describe, expect, it } from "vitest";
import { cyclePhase, jumpInPhase, quantizeStep } from "./quantize";
import type { Beatgrid } from "../analysis/analyze";

// A 120 bpm grid (0.5 s beats) with its first downbeat on beat 0 at t = 1.0.
const grid = (first = 1, downbeat = 0): Beatgrid => {
  const beats = new Float32Array(400).map((_, i) => first + i * 0.5);
  return { bpm: 120, firstBeat: first, interval: 0.5, beats, downbeat, beatsPerBar: 4 } as Beatgrid;
};

describe("cyclePhase — beats into a grid-size cycle, from the downbeat", () => {
  it("counts beats in the bar from the downbeat, sub-beat units fold the beat", () => {
    const g = grid(1, 1); // the "1" is beat index 1 (t = 1.5)
    expect(cyclePhase(g, 1.5, 4)).toBeCloseTo(0, 6); // on the 1
    expect(cyclePhase(g, 2.75, 4)).toBeCloseTo(2.5, 6); // beat 3, halfway
    expect(cyclePhase(g, 1.0, 4)).toBeCloseTo(3, 6); // beat 0 is the 4 of the bar before
    expect(cyclePhase(g, 1.125, 0.5)).toBeCloseTo(0.25, 6);
  });
});

describe("quantizeStep — when and where a quantized jump lands", () => {
  const g = grid();
  it("waits for the reference's next bar line when the target is a downbeat (unit 1 bar)", () => {
    // reference is on beat 2 of its bar (t = 2.0 is beat 2 from t = 1.0); target a bar start (t = 9)
    const r = quantizeStep(g, 9, { grid: g, pos: 2.0, rate: 1 }, 4);
    expect(r.waitSec).toBeCloseTo(1.0, 6); // 2 beats to go at 0.5 s
    expect(r.pos).toBe(9);
  });
  it("a faster reference shortens the wait in wall time", () => {
    expect(quantizeStep(g, 9, { grid: g, pos: 2.0, rate: 2 }, 4).waitSec).toBeCloseTo(0.5, 6);
  });
  it("a press a touch after the boundary fires at once, landing as far in as the reference is", () => {
    const r = quantizeStep(g, 9, { grid: g, pos: 3.03, rate: 1 }, 4); // 0.06 beats past the 1
    expect(r.waitSec).toBe(0);
    expect(r.pos).toBeCloseTo(9.03, 6);
  });
  it("too late misses the bar and waits for the next one", () => {
    const r = quantizeStep(g, 9, { grid: g, pos: 3.2, rate: 1 }, 4); // 0.4 beats past
    expect(r.waitSec).toBeCloseTo(3.6 * 0.5, 6);
  });
  it("after a timer fired, slack short of half a unit is taken as late, not as a miss", () => {
    const r = quantizeStep(g, 9, { grid: g, pos: 3.2, rate: 1 }, 4, true);
    expect(r.waitSec).toBe(0);
    expect(r.pos).toBeCloseTo(9.2, 6);
  });
  it("a target mid-beat lines up with the same point in the reference's beat (unit 1 beat)", () => {
    const r = quantizeStep(g, 9.25, { grid: g, pos: 2.0, rate: 1 }, 1);
    expect(r.waitSec).toBeCloseTo(0.25, 6);
  });
});

describe("jumpInPhase — 'jump' mode: fire now, land so the beat does not slip (operator, 2026-11-15)", () => {
  const g = grid();
  it("a hot cue on a beat, pressed 0.3 of a beat after the reference's beat, lands 0.3 of a beat in", () => {
    // reference at 3.15 = beat at 3.0 + 0.3 beat (0.15 s); cue at 9.0 is on a beat
    expect(jumpInPhase(g, 9.0, { grid: g, pos: 3.15, rate: 1 })).toBeCloseTo(9.15, 6);
  });
  it("pressed exactly on the reference's beat, it lands exactly on the cue", () => {
    expect(jumpInPhase(g, 9.0, { grid: g, pos: 3.0, rate: 1 })).toBeCloseTo(9.0, 6);
  });
  it("never lands behind the cue or a whole beat past it", () => {
    for (const pos of [3.0, 3.1, 3.25, 3.49, 3.499]) {
      const at = jumpInPhase(g, 9.0, { grid: g, pos, rate: 1 });
      expect(at).toBeGreaterThanOrEqual(9.0 - 1e-9);
      expect(at).toBeLessThan(9.5);
    }
  });
  it("a cue off the beat keeps its own offset: it lands where its beat-phase meets the reference's", () => {
    // cue at 9.1 (0.2 beat in); reference 0.5 beat in → land 0.3 beat after the cue
    expect(jumpInPhase(g, 9.1, { grid: g, pos: 3.25, rate: 1 })).toBeCloseTo(9.25, 6);
  });
  it("a half-time grid against a double-time one lines up at the AUDIBLE beat (was off by up to half its beat)", () => {
    // self: 87 BPM, the reference: 174 BPM, both at rate 1 (one of self's beats = two of the ref's).
    const slow: Beatgrid = { bpm: 87, firstBeat: 0, interval: 60 / 87 } as Beatgrid;
    const fast: Beatgrid = { bpm: 174, firstBeat: 0, interval: 60 / 174 } as Beatgrid;
    const fb = 60 / 174;
    // the reference a quarter of ITS beat in; the cue on a beat of self → land a quarter of an
    // audible (174) beat in, not a quarter of an 87 beat
    const at = jumpInPhase(slow, 60 / 87 * 10, { grid: fast, pos: fb * 31 + fb / 4, rate: 1 }, 1);
    expect(at - (60 / 87) * 10).toBeCloseTo(fb / 4, 6);
    // and the other way round: self 174 against an 87 reference a quarter of ITS beat in = half an
    // audible beat in
    const sb = 60 / 87;
    const at2 = jumpInPhase(fast, fb * 20, { grid: slow, pos: sb * 7 + sb / 4, rate: 1 }, 1);
    expect(at2 - fb * 20).toBeCloseTo(fb / 2, 6);
  });
  it("lines up against the OTHER deck's grid at a different tempo", () => {
    const other: Beatgrid = { bpm: 128, firstBeat: 0, interval: 60 / 128, beatsPerBar: 4 } as Beatgrid;
    const half = 60 / 128 / 2; // half a beat into the other track
    expect(jumpInPhase(g, 9.0, { grid: other, pos: 10 * (60 / 128) + half, rate: 1 })).toBeCloseTo(9.25, 6);
  });
});
