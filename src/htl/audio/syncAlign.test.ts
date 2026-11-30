import { describe, expect, it } from "vitest";
import { barPhase, beatPhase, commonPhaseError, type Beatgrid } from "../analysis/analyze";
import { barAlignedStart, phaseAlignedStart } from "./syncAlign";

const comb = (bpm: number, firstBeat: number, dynamic = false, wobble = 0): Beatgrid => {
  const interval = 60 / bpm;
  const g: Beatgrid = { bpm, firstBeat, interval } as Beatgrid;
  if (dynamic) {
    const beats = new Float32Array(400);
    let t = firstBeat;
    for (let i = 0; i < beats.length; i++) {
      beats[i] = t;
      t += interval * (1 + wobble * Math.sin(i / 5));
    }
    g.beats = beats;
  }
  return g;
};

const err = (self: { grid: Beatgrid; pos: number; rate: number }, other: { grid: Beatgrid; pos: number; rate: number }) => {
  const fold = (self.rate * self.grid.bpm) / (other.rate * other.grid.bpm);
  return commonPhaseError(beatPhase(self.grid, self.pos), beatPhase(other.grid, other.pos), fold);
};

describe("phaseAlignedStart: a synced deck starts in phase", () => {
  const master = { grid: comb(128, 0.31), pos: 47.123, rate: 1 };

  it("lands on the master's phase from anywhere, moving at most half a beat", () => {
    const sg = comb(124, 0.07);
    const rate = 128 / 124; // tempo-matched, as SYNC leaves it
    for (let k = 0; k < 40; k++) {
      const pos = 20 + k * 0.0371; // sweep through every phase
      const out = phaseAlignedStart({ grid: sg, pos, rate }, master);
      expect(Math.abs(err({ grid: sg, pos: out, rate }, master))).toBeLessThan(0.002);
      expect(Math.abs(out - pos)).toBeLessThanOrEqual(sg.interval * 0.5 + 1e-6);
    }
  });

  it("handles a half/double-time pair (87 against 174) at the audible beat", () => {
    const sg = comb(87, 0.2);
    const fast = { grid: comb(174, 0.05), pos: 33.3, rate: 1 };
    const rate = 1; // 87 × 2 = 174: an octave, already matched
    const pos = 50.0;
    const out = phaseAlignedStart({ grid: sg, pos, rate }, fast);
    expect(Math.abs(err({ grid: sg, pos: out, rate }, fast))).toBeLessThan(0.002);
    expect(Math.abs(out - pos)).toBeLessThanOrEqual(sg.interval / 2 / 2 + 1e-6); // half of the AUDIBLE beat
  });

  it("is accurate on a dynamic (tracked, drifting) grid", () => {
    const sg = comb(120, 0.1, true, 0.03);
    const rate = 128 / 120;
    for (const pos of [12.34, 40.5, 77.77]) {
      const out = phaseAlignedStart({ grid: sg, pos, rate }, master);
      expect(Math.abs(err({ grid: sg, pos: out, rate }, master))).toBeLessThan(0.01);
    }
  });

  it("leaves an already-aligned start exactly where it is", () => {
    const sg = comb(128, 0.31);
    expect(phaseAlignedStart({ grid: sg, pos: 47.123, rate: 1 }, master)).toBeCloseTo(47.123, 6);
  });

  it("does nothing with an unusable grid", () => {
    const bad = { bpm: 0, firstBeat: 0, interval: 0 } as Beatgrid;
    expect(phaseAlignedStart({ grid: bad, pos: 10, rate: 1 }, master)).toBe(10);
    expect(phaseAlignedStart({ grid: comb(120, 0), pos: 10, rate: 1 }, { ...master, grid: bad })).toBe(10);
  });
});

describe("a synced start from the very top of the track (operator, 2026-11-15)", () => {
  it("moves FORWARD to the next in-phase point instead of clamping to 0 off the beat", () => {
    // The follower's top (pos 0) sits 0.855 into its beat (first beat at 0.07, 124 bpm); the master
    // is 0.75 into its beat, so the NEAREST in-phase point is a tenth of a beat BEFORE the top.
    const master = { grid: comb(128, 0.31), pos: 0.31 + 100.75 * (60 / 128), rate: 1 };
    const sg = comb(124, 0.07);
    expect(beatPhase(sg, 0)).toBeCloseTo(0.855, 2);
    const rate = 128 / 124;
    const self = { grid: sg, pos: 0, rate };
    const at = phaseAlignedStart(self, master);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeLessThan(sg.interval); // the next in-phase point, within a beat of the top
    expect(Math.abs(err({ ...self, pos: at }, master))).toBeLessThan(1e-3); // and actually in phase
  });
});

describe("barAlignedStart: a cued synced deck comes in on the master's bar (operator, 2026-11-18)", () => {
  // earlab measured the follower a whole beat into the master's bar when SYNC was pressed and play
  // came 2 s later: the engage lined the bars up, the master moved on 3.2 beats, and play fixed only
  // the beat. A start now lines up the bar.
  const withBar = (bpm: number, first: number, down: number) => ({ ...comb(bpm, first, true), downbeat: down, beatsPerBar: 4 }) as Beatgrid;
  it("lands in the same beat of the bar as the master, at most half a bar away, and in phase", () => {
    const mg = withBar(128, 0.31, 1);
    const sg = withBar(124, 0.07, 3);
    const rate = 128 / 124;
    for (const mpos of [20.11, 20.6, 21.37, 22.9]) {
      const master = { grid: mg, pos: mpos, rate: 1 };
      for (const spos of [30, 30.5, 31.2]) {
        const at = barAlignedStart({ grid: sg, pos: spos, rate }, master)!;
        expect(at).not.toBeNull();
        const d = barPhase(sg, at) - barPhase(mg, mpos);
        expect(Math.abs(d - Math.round(d))).toBeLessThan(0.01);
        expect(Math.abs(at - spos)).toBeLessThanOrEqual(2 * sg.interval * 1.05);
        expect(Math.abs(err({ grid: sg, pos: at, rate }, master))).toBeLessThan(0.01);
      }
    }
  });
  it("leaves half/double-time pairs and grids without a downbeat to the beat-level start", () => {
    const fast = { grid: withBar(174, 0.05, 0), pos: 30, rate: 1 };
    expect(barAlignedStart({ grid: withBar(87, 0.2, 0), pos: 40, rate: 1 }, fast)).toBeNull();
    expect(barAlignedStart({ grid: comb(124, 0.07, true), pos: 40, rate: 1 }, { grid: withBar(124, 0, 0), pos: 10, rate: 1 })).toBeNull();
  });
});
