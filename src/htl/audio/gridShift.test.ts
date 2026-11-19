import { describe, expect, it } from "vitest";
import { barPhase, beatPhase, type Beatgrid } from "../analysis/analyze";
import { describeGridEdit, gridFlash, noteGridEdit, nudgeGrid, shiftGridDownbeat, shiftGridHalfBeat, GRID_FLASH_MS } from "./gridShift";

const grid = (): Beatgrid => {
  const beats = new Float32Array(64);
  let t = 0.3;
  for (let i = 0; i < 64; i++) {
    beats[i] = t;
    t += 0.48 * (1 + 0.01 * Math.sin(i / 5));
  }
  return { bpm: 125, firstBeat: 0.3, interval: 0.48, beats, downbeat: 2, beatsPerBar: 4 };
};

describe("moving a wrong grid by hand", () => {
  it("half a beat: every line lands half-way to the next, on a wavering grid too", () => {
    const g = grid();
    const h = shiftGridHalfBeat(g);
    for (let i = 0; i + 1 < 64; i++) expect(h.beats![i]).toBeCloseTo((g.beats![i] + g.beats![i + 1]) / 2, 5);
    // a point on an old line now reads half a beat in, on both representations
    expect(beatPhase(h, g.beats![10])).toBeCloseTo(0.5, 2);
    expect(h.firstBeat).toBeCloseTo(0.54, 6);
    // twice is a whole beat: back on the old lines, one index along
    const hh = shiftGridHalfBeat(h);
    expect(hh.beats![10]).toBeCloseTo(g.beats![11], 3);
  });
  it("the bar's 1 by a beat, four presses round to where it was", () => {
    const g = grid();
    let d = g;
    for (let k = 1; k <= 4; k++) {
      d = shiftGridDownbeat(d);
      expect(d.downbeat).toBe((2 + k) % 4);
    }
    // the lines themselves do not move
    expect(shiftGridDownbeat(g).beats).toBe(g.beats);
    expect(barPhase(shiftGridDownbeat(g), g.beats![3])).toBeCloseTo(0, 2); // beat 3 is now the 1
  });
  it("half a beat EARLIER lands half-way to the previous line, and undoes a later move", () => {
    const g = grid();
    const e = shiftGridHalfBeat(g, -1);
    for (let i = 1; i < 64; i++) expect(e.beats![i]).toBeCloseTo((g.beats![i] + g.beats![i - 1]) / 2, 5);
    expect(e.firstBeat).toBeCloseTo(0.06, 6);
    expect(shiftGridDownbeat(shiftGridDownbeat(g), -1).downbeat).toBe(2);
    expect(shiftGridDownbeat(g, -1).downbeat).toBe(1);
  });
  it("a fine nudge moves every line by the same time, either way", () => {
    const g = grid();
    const n = nudgeGrid(g, -0.005);
    for (let i = 0; i < 64; i++) expect(n.beats![i]).toBeCloseTo(g.beats![i] - 0.005, 4);
    expect(n.firstBeat).toBeCloseTo(0.295, 6);
    expect(nudgeGrid(n, 0.005).beats![7]).toBeCloseTo(g.beats![7], 4);
  });
  it("every edit is recorded and described; the analysed grid carries none", () => {
    const g = grid();
    expect(g.edit).toBeUndefined();
    expect(describeGridEdit(g.edit)).toBe("");
    const e = shiftGridDownbeat(nudgeGrid(nudgeGrid(g, -0.005), -0.005), -1);
    expect(e.edit).toEqual({ ms: -10, bar: -1 });
    expect(describeGridEdit(e.edit)).toBe("lines −10 ms, bar's 1 −1 beat");
    expect(describeGridEdit(shiftGridHalfBeat(g).edit)).toBe("lines +240 ms");
    expect(describeGridEdit(nudgeGrid(nudgeGrid(g, 0.005), -0.005).edit)).toBe("");
  });
  it("the flash shows for a moment, then fades and goes", () => {
    const d = {};
    noteGridEdit(d, "GRID −5 ms");
    const t0 = performance.now();
    expect(gridFlash(d, t0)?.text).toBe("GRID −5 ms");
    expect(gridFlash(d, t0 + GRID_FLASH_MS * 0.8)!.k).toBeLessThan(1);
    expect(gridFlash(d, t0 + GRID_FLASH_MS + 1)).toBeNull();
    expect(gridFlash({}, t0)).toBeNull();
  });
});
