import { describe, expect, it } from "vitest";
import { detectOnsets, normalizeWarp, quantizeOnsets, secAtTick, stitchPieces, tickAtSec, warpBakePlan, warpPieces } from "./warp";
import { voicePlan } from "./studio";
import type { Block } from "./block";

const BEAT = 960;

describe("the warp map", () => {
  // A 120 BPM take whose 2nd beat came LATE (0.6 s, not 0.5) and whose 4th was back on time (1.5 s).
  const M = [
    [0.6, BEAT],
    [1.5, 3 * BEAT],
  ] as const;
  it("is piecewise-linear through the start and every marker, then on at the clip's own tempo", () => {
    expect(secAtTick(120, M, BEAT)).toBeCloseTo(0.6, 9);
    expect(secAtTick(120, M, BEAT / 2)).toBeCloseTo(0.3, 9);
    expect(secAtTick(120, M, 2 * BEAT)).toBeCloseTo(1.05, 9);
    expect(secAtTick(120, M, 4 * BEAT)).toBeCloseTo(2.0, 9); // past the last marker: 120 BPM again
    for (const t of [0, 100, BEAT, 1500, 3 * BEAT, 5000]) expect(tickAtSec(120, M, secAtTick(120, M, t))).toBeCloseTo(t, 6);
    expect(secAtTick(120, undefined, 2 * BEAT)).toBeCloseTo(1, 9); // no markers: the straight line
  });
  it("normalize: sorted, strictly increasing in time AND ticks, past the start; garbage → none", () => {
    expect(normalizeWarp([[1.5, 3 * BEAT], [0.6, BEAT], [0.9, 500], [0, 10], ["x", 1]])).toEqual([[0.6, BEAT], [1.5, 3 * BEAT]]);
    expect(normalizeWarp([])).toBeUndefined();
    expect(normalizeWarp("nope")).toBeUndefined();
  });
  it("cuts into straight pieces at the markers inside a window", () => {
    expect(warpPieces(120, M, BEAT / 2, 2 * BEAT).map((p) => [p.t0, p.t1])).toEqual([[BEAT / 2, BEAT], [BEAT, 2 * BEAT]]);
  });

  it("★ unbaked, one voice steps its RATE at each marker — and every pinned moment lands on its beat", () => {
    const b: Block = { id: "c", lane: "l", startTick: 0, lengthTicks: 4 * BEAT, source: { videoId: "v", start: 0, end: 2 }, srcBpm: 120, warp: M };
    const p = voicePlan(b, 4 * BEAT, 0, 120, 2)!;
    // At 120 BPM a beat is 0.5 s of song: 0.6 s of audio in 0.5 s (1.2×), 0.9 s in 1 s (0.9×), then 1×.
    expect(p.steps!.map(([s, r]) => [+s.toFixed(6), +r.toFixed(6)])).toEqual([[0, 1.2], [0.5, 0.9], [1.5, 1]]);
    expect(p.lenSec).toBeCloseTo(2, 9);
    expect(p.durSec).toBeCloseTo(2, 9);
    // A chase half-way into beat 2 starts at the right moment of the audio.
    expect(voicePlan(b, 4 * BEAT, 1.5 * BEAT, 120, 2)!.offsetSec).toBeCloseTo(0.825, 9);
  });

  it("the BAKE plan: output seams from absolute ticks; one ratio across a marker = one piece", () => {
    const sr = 48000;
    const plan = warpBakePlan(120, M, 100, 2, sr)!;
    // At 100 BPM a beat is 0.6 s = 28800 samples.
    expect(plan.map((p) => [p.outFrom, p.outTo, p.srcFrom, p.srcTo])).toEqual([[0, 28800], [28800, 86400, 28800, 72000], [86400, 115200, 72000, 96000]].map((x, i) => (i === 0 ? [0, 28800, 0, 28800] : x)));
    expect(plan.map((p) => p.speed)).toEqual([1, 0.75, 0.833]);
    const straight = warpBakePlan(120, [[0.5, BEAT]], 100, 2, sr)!; // a marker where it already was
    expect(straight).toHaveLength(1);
    expect(warpBakePlan(120, [[0.05, 2 * BEAT]], 120, 2, sr)).toBeNull(); // 20× slower: beyond the engine
  });

  it("stitch: the cross-fades sum to one and END a guard BEFORE each marker — its attack is never blended", () => {
    const [xf, guard] = [4, 3];
    const piece = (outFrom: number, outTo: number, v: number) => ({ outFrom, outTo, data: new Float32Array(outTo - outFrom + guard + xf).fill(v) });
    const a = piece(0, 20, 1);
    a.data[guard + xf] = 9; // the first piece's attack at sample 0
    a.data[guard + xf + 18] = 5; // its stretch smears the NEXT attack in before the marker…
    const b = piece(20, 40, 1);
    b.data[guard + xf - 2] = 7; // …and the engine put that attack 2 samples EARLY in the next piece
    const out = stitchPieces([a, b], 40, xf, guard);
    expect([out[0], out[18]]).toEqual([9, 7]); // both whole: the early attack is past the cross-fade
    expect([...out].filter((_, i) => i !== 0 && i !== 18).every((v) => Math.abs(v - 1) < 1e-6)).toBe(true); // the smear is gone
  });
});

describe("auto-warp", () => {
  it("finds the attacks of a click train to the millisecond", () => {
    const sr = 48000;
    const x = new Float32Array(sr * 2);
    const at = [0.25, 0.73, 1.21, 1.7];
    for (const t of at) for (let i = 0; i < 400; i++) x[Math.round(t * sr) + i] = 0.8 * Math.exp(-i / 80) * (i % 2 ? 1 : -1);
    const on = detectOnsets(x, sr);
    expect(on).toHaveLength(4);
    on.forEach((t, i) => expect(Math.abs(t - at[i])).toBeLessThan(0.001));
  });
  it("pins each transient near a grid line ONTO it; far ones are left alone; existing markers stay", () => {
    // 120 BPM: a 1/16 is 240 ticks = 0.125 s. 0.51 s is 1 ms… 10 ms late for beat 2; 0.56 s is mid-way.
    const m = quantizeOnsets(120, [[1.5, 3 * BEAT]], [0.51, 0.56, 1.004], 240);
    expect(m).toEqual([[0.51, BEAT], [1.004, 2 * BEAT], [1.5, 3 * BEAT]]);
  });
});
