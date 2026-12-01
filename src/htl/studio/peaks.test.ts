import { describe, expect, it } from "vitest";
import { peakColumns, peaksOf } from "./peaks";

describe("waveform peaks", () => {
  it("max |sample| per bucket, over every channel", () => {
    const L = new Float32Array([0, 0.5, 0, 0, 0, 0, 0, 0]);
    const R = new Float32Array([0, 0, 0, 0, 0, 0, -0.9, 0]);
    expect(Array.from(peaksOf([L, R], 4))).toEqual([0.5, 0, 0, 0.9].map((x) => Math.fround(x)));
  });

  it("a column keeps the loudest peak in its range (a click is never thinned away when zoomed out)", () => {
    const p = new Float32Array(100);
    p[37] = 1;
    const cols = peakColumns(p, 0, 1, 10);
    expect(cols[3]).toBe(1);
    expect(Array.from(cols).filter((x) => x > 0)).toHaveLength(1);
  });

  it("a slice of the content (a trimmed clip draws only what it plays); past the end is silent", () => {
    const p = new Float32Array(100).map((_, i) => i / 100);
    const cols = peakColumns(p, 0.5, 1.5, 2);
    expect(cols[0]).toBeCloseTo(0.99, 5);
    expect(cols[1]).toBe(0);
  });
});
