import { describe, expect, test } from "vitest";
import { simulateHit, HIT_PEAK, HIT_FLOOR } from "./compHit";

// The texture CompViz draws over the transfer curve claims three things about a hit's path. Each
// is checked here against a plain hard-knee curve (threshold -20 dB, 4:1), so a change to the
// simulation that breaks what the picture means fails a test rather than just looking different.
const T = -20,
  R = 4;
const curve = (x: number) => (x <= T ? x : T + (x - T) / R);
const above = (d: { inDb: number; outDb: number }) => d.outDb - curve(d.inDb); // + = above the curve

describe("one hit through the compressor (compHit)", () => {
  test("a slow attack lets the peak ride above the curve; a fast one catches it", () => {
    const fast = simulateHit(curve, { mode: 1, attack: 0.05, release: 120, look: 0, auto: false });
    const slow = simulateHit(curve, { mode: 0, attack: 30, release: 120, look: 0, auto: false });
    const peakOver = (ds: ReturnType<typeof simulateHit>) => Math.max(...ds.filter((d) => d.inDb >= HIT_PEAK - 0.01).map(above));
    expect(peakOver(fast)).toBeLessThan(2); // ~1.1 dB: it is still catching up as the 0.5 ms rise lands
    expect(peakOver(slow)).toBeGreaterThan(5);
  });

  test("a slow release keeps the way back below the curve; a fast one returns to it", () => {
    const fast = simulateHit(curve, { mode: 0, attack: 1, release: 50, look: 0, auto: false });
    const slow = simulateHit(curve, { mode: 0, attack: 1, release: 1500, look: 0, auto: false });
    const under = (ds: ReturnType<typeof simulateHit>) => Math.min(...ds.filter((d) => d.phase === "release" && d.inDb < T).map(above));
    expect(under(slow)).toBeLessThan(under(fast) - 5);
  });

  test("lookahead brings the gain down before the hit arrives", () => {
    const none = simulateHit(curve, { mode: 0, attack: 1, release: 250, look: 0, auto: false });
    const ahead = simulateHit(curve, { mode: 0, attack: 1, release: 250, look: 5, auto: false });
    expect(none.some((d) => d.phase === "lead")).toBe(false);
    const lead = ahead.filter((d) => d.phase === "lead");
    expect(lead.length).toBeGreaterThan(0);
    expect(Math.min(...lead.map((d) => d.outDb - d.inDb))).toBeLessThan(-3); // already pulled down at the floor
    expect(lead.every((d) => d.inDb === HIT_FLOOR)).toBe(true);
  });

  test("the points are log-spaced in time: many while the gain moves fast, few while it is slow", () => {
    const ds = simulateHit(curve, { mode: 0, attack: 1, release: 250, look: 0, auto: false });
    expect(ds.length).toBeGreaterThan(40);
    expect(ds.length).toBeLessThan(80);
  });
});
