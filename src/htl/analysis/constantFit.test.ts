import { describe, expect, it } from "vitest";
import { combBeats, constantFit } from "./beats";

// One tempo, one comb (beats.constantFit). What the tracker hands over on a sequenced track that it
// followed onto the off-beat for a stretch (Stardust: ~20-119 s) must come out as the track's own
// comb; live drift must not.

function seq(bpm: number, n: number, opts: { offFrom?: number; offTo?: number; wander?: [number, number]; jitterMs?: number; drift?: number; seed?: number } = {}) {
  let s = opts.seed ?? 3;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  const P = 60 / bpm;
  const out: number[] = [];
  let t = 0.731;
  for (let k = 0; k < n; k++) {
    let b = t;
    if (opts.offFrom != null && k >= opts.offFrom && k < (opts.offTo ?? n)) b += P / 2; // on the off-beat
    if (opts.wander && k >= opts.wander[0] && k < opts.wander[1]) b += 0.4 * P * Math.sin((Math.PI * (k - opts.wander[0])) / (opts.wander[1] - opts.wander[0]));
    out.push(b + (opts.jitterMs ?? 3) * 1e-3 * rnd());
    t += P * (1 + ((opts.drift ?? 0) * k) / n);
  }
  return { beats: out, P, t0: 0.731 };
}

describe("constantFit", () => {
  it("a sequenced track: one exact period, the phase of the kicks", () => {
    const { beats, P, t0 } = seq(124.2181, 800);
    const f = constantFit(beats);
    expect(f.constant).toBe(true);
    expect(Math.abs(f.period / P - 1)).toBeLessThan(2e-5);
    const d = (((f.phase - t0) / P) % 1 + 1.5) % 1 - 0.5;
    expect(Math.abs(d * P * 1000)).toBeLessThan(2);
  });
  it("a third of the track tracked on the off-beat, and a wander: still the track's comb, on the majority", () => {
    const { beats, P, t0 } = seq(126, 800, { offFrom: 100, offTo: 340, wander: [500, 520] });
    const f = constantFit(beats);
    expect(f.constant).toBe(true);
    expect(f.off).toBeGreaterThan(0.25);
    expect(Math.abs(f.period / P - 1)).toBeLessThan(2e-5);
    const d = (((f.phase - t0) / P) % 1 + 1.5) % 1 - 0.5;
    expect(Math.abs(d * P * 1000)).toBeLessThan(2);
    // the comb it gives spans the track and is uniform
    const c = combBeats(f, beats[0], beats[beats.length - 1]);
    expect(c.length).toBeGreaterThanOrEqual(800);
    expect(Math.abs(c[10] - c[9] - f.period)).toBeLessThan(1e-6);
  });
  it("live drums drifting 4 % over the track keep the dynamic grid", () => {
    expect(constantFit(seq(120, 600, { drift: 0.04, jitterMs: 6 }).beats).constant).toBe(false);
  });
  it("a short list is not judged", () => {
    expect(constantFit(seq(120, 20).beats).constant).toBe(false);
  });
});
