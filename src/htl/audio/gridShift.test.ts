import { describe, expect, it } from "vitest";
import { barPhase, beatPhase, type Beatgrid } from "../analysis/analyze";
import { shiftGridDownbeat, shiftGridHalfBeat } from "./gridShift";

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
});
