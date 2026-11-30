import { describe, expect, it } from "vitest";
import { regularizeBeats } from "./beats";

// A tracked beat list carries per-beat jitter the music does not have (the frame lattice and the
// tracker's choice among nearby onset peaks). regularizeBeats replaces each beat with a robust local
// line through its neighbours. Measured on real material with scripts/synclab/earlab: second-
// difference jitter 5-10 ms -> 0.4-1.6 ms on eleven tracks, and a track against itself resampled
// agrees to 3-6 ms IQR.

const FRAME = 512 / 24000;
function lattice(bpm: number, n: number, drift = 0, seed = 1) {
  let s = seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  const truth: number[] = [];
  let t = 0.5;
  for (let k = 0; k < n; k++) {
    truth.push(t);
    t += (60 / bpm) * (1 + (drift * k) / n);
  }
  // what the tracker hands over: each beat on the frame lattice, sometimes a frame further off
  const tracked = Float32Array.from(truth, (x) => (Math.round(x / FRAME) + (rnd() > 0.85 ? Math.sign(rnd()) : 0)) * FRAME);
  return { truth, tracked };
}
const rms = (a: ArrayLike<number>, b: number[]) => Math.sqrt(b.reduce((acc, x, i) => acc + (a[i] - x) ** 2, 0) / b.length) * 1000;

describe("regularizeBeats", () => {
  it("takes a steady beat off the 21 ms lattice, to about a millisecond", () => {
    for (const bpm of [86, 124, 131, 174]) {
      const { truth, tracked } = lattice(bpm, 400);
      const before = rms(tracked, truth);
      regularizeBeats(tracked);
      const after = rms(tracked, truth);
      expect(before).toBeGreaterThan(6);
      expect(after, `${bpm}`).toBeLessThan(2.5);
    }
  });
  it("follows a real tempo drift (a live take speeding up 4 % over the track)", () => {
    const { truth, tracked } = lattice(120, 400, -0.04, 7);
    regularizeBeats(tracked);
    expect(rms(tracked, truth)).toBeLessThan(4); // the lattice alone is ~7
  });
  it("is not fooled by one badly placed beat", () => {
    const { truth, tracked } = lattice(128, 100);
    tracked[50] += 0.06; // the tracker grabbed something 60 ms late
    regularizeBeats(tracked);
    expect(Math.abs(tracked[50] - truth[50]) * 1000).toBeLessThan(4);
    expect(Math.abs(tracked[49] - truth[49]) * 1000).toBeLessThan(4);
  });
  it("leaves a list too short to fit alone", () => {
    const a = Float32Array.from([0.5, 1.0, 1.52]);
    regularizeBeats(a);
    expect(Array.from(a)).toEqual(Array.from(Float32Array.from([0.5, 1.0, 1.52])));
  });
});
