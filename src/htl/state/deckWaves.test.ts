import { describe, expect, it } from "vitest";
import { peaksIn } from "./deckWaves";
import type { Pyramid } from "../analysis/analyze";

// A 10 s track at 100 Hz: quiet for 5 s, loud for 5 s, one level of 10-sample buckets.
const pyr = (): Pyramid => {
  const n = 100;
  const min = new Float32Array(n);
  const max = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = i < 50 ? 0.1 : 0.8;
    min[i] = -v;
    max[i] = v;
  }
  const z = new Float32Array(n);
  return { sampleRate: 100, length: 1000, levels: [{ bucket: 10, min, max, low: z, mid: z, high: z }] } as unknown as Pyramid;
};

describe("peaksIn — the mix lane's waveform columns", () => {
  it("follows the track's shape, scaled to its own peak", () => {
    const p = peaksIn(pyr(), 0, 10, 10);
    expect(p[0]).toBeCloseTo(Math.pow(0.1 / 0.8, 1.6), 3); // a quiet passage stays low: (level / typical)^1.6
    expect(p[9]).toBeCloseTo(1, 6);
  });
  it("is silent outside the track", () => {
    const p = peaksIn(pyr(), -10, 0, 5);
    for (const v of p) expect(v).toBe(0);
  });
  it("returns nothing for an empty range", () => {
    expect(peaksIn(pyr(), 5, 5, 10).every((v) => v === 0)).toBe(true);
  });
});
