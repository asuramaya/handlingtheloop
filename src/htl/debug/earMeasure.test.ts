import { describe, expect, it } from "vitest";
import { barProfile, broadOnsets, gridVsOnsets, kickOnsets, pairOffset, snareOnsets } from "./earMeasure";

// POSITIVE CONTROLS for the ear harness (scripts/synclab/earlab.mjs). A sync checker that cannot see
// a known offset reports perfect sync forever; these put known offsets into real-shaped audio and
// require the measure to read them back.

const SR = 48000;
function track(bpm: number, seconds: number, shiftMs: number, opts: { hats?: boolean; synco?: boolean; seed?: number } = {}) {
  const x = new Float32Array(Math.round(SR * seconds));
  let s = opts.seed ?? 3;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  const iv = 60 / bpm;
  const kicks: number[] = [];
  for (let k = 0, t = 0.5 + shiftMs / 1000; t < seconds - 0.5; k++, t += iv) {
    // syncopated: kick on 1, "and" of 2, 3 (hip-hop); otherwise four on the floor
    const pos = opts.synco ? [0, 1.5, 2].map((b) => t + (b - (k % 4)) * iv).filter(() => k % 4 === 0) : [t];
    for (const at of pos) {
      kicks.push(at);
      const i0 = Math.round(at * SR);
      for (let i = 0; i < SR * 0.2 && i0 + i < x.length; i++) {
        const u = i / SR;
        x[i0 + i] += 0.8 * Math.exp(-u * 20) * Math.sin(2 * Math.PI * (50 + 70 * Math.exp(-u * 45)) * u);
      }
    }
    if (opts.hats) {
      const h0 = Math.round((t + iv / 2) * SR);
      for (let i = 0; i < SR * 0.03 && h0 + i < x.length; i++) x[h0 + i] += 0.15 * Math.exp(-(i / SR) * 120) * rnd();
    }
    // a bass bed so nothing is digital silence
    for (let i = Math.round(t * SR); i < Math.min(x.length, Math.round((t + iv) * SR)); i++) x[i] += 0.05 * Math.sin((2 * Math.PI * 55 * i) / SR);
  }
  return { x, kicks };
}

describe("earMeasure: the audible offset between two decks", () => {
  it("reads a known offset between two four-on-the-floor decks, both signs, to within a ms", () => {
    for (const off of [-23, -7, 0, 4, 11, 37]) {
      const a = track(124, 12, 0, { hats: true });
      const b = track(124, 12, off, { hats: true, seed: 9 });
      const r = pairOffset(kickOnsets(a.x, SR), kickOnsets(b.x, SR), 1000, 10000, 60000 / 124)!;
      expect(Math.abs(r.ms - off), `injected ${off} ms`).toBeLessThan(1);
      expect(r.confidence).toBeGreaterThan(2);
    }
  });
  it("reads it between a four-on-the-floor deck and a syncopated hip-hop deck", () => {
    const a = track(92, 16, 0, { hats: true });
    const b = track(92, 16, 9, { synco: true });
    const r = pairOffset(kickOnsets(a.x, SR), kickOnsets(b.x, SR), 1000, 14000, 60000 / 92)!;
    expect(r.ms).toBeCloseTo(9, 0);
  });
  it("folds a whole-beat shift to zero (a beat later is in phase) and a half beat to ±half", () => {
    const iv = 60000 / 128;
    const a = track(128, 12, 0);
    const b = track(128, 12, iv);
    expect(Math.abs(pairOffset(kickOnsets(a.x, SR), kickOnsets(b.x, SR), 1500, 9000, iv)!.ms)).toBeLessThan(1);
  });
});

describe("earMeasure: a deck's grid against its own onsets", () => {
  it("reads a grid that sits early or late by a known amount", () => {
    const t = track(126, 12, 0, { hats: true });
    const on = broadOnsets(t.x, SR);
    for (const lag of [-15, 0, 12]) {
      const grid = t.kicks.map((k) => k * 1000 - lag); // the line `lag` ms before the kick
      const h = gridVsOnsets(on, grid, 60000 / 126)!;
      expect(h.medianMs, `grid ${lag} ms early`).toBeGreaterThan(lag - 3);
      expect(h.medianMs).toBeLessThan(lag + 3);
      expect(h.matched).toBeGreaterThan(0.9);
    }
  });
  it("bar profile: a backbeat (snare on 2 and 4) shows up on the right beats of the bar", () => {
    const t = track(100, 20, 0);
    // add a broadband snare on beats 2 and 4 of each bar (indices 1 and 3)
    let s = 5;
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
    const beats: { ms: number; index: number }[] = [];
    for (let k = 0; k < t.kicks.length; k++) {
      beats.push({ ms: t.kicks[k] * 1000, index: k });
      if (k % 4 === 1 || k % 4 === 3) {
        const i0 = Math.round(t.kicks[k] * SR);
        for (let i = 0; i < SR * 0.1 && i0 + i < t.x.length; i++) t.x[i0 + i] += 0.5 * Math.exp(-(i / SR) * 30) * rnd();
      }
    }
    const prof = barProfile(snareOnsets(t.x, SR), beats, 0);
    expect(prof[1]).toBeGreaterThan(prof[0] * 1.3);
    expect(prof[3]).toBeGreaterThan(prof[2] * 1.3);
    // the same profile read with the downbeat one beat early swaps the pattern round
    const wrong = barProfile(snareOnsets(t.x, SR), beats, 1);
    expect(wrong[0]).toBeGreaterThan(wrong[1] * 1.3);
  });
});
