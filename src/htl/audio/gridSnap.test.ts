import { describe, expect, it } from "vitest";
import type { Beatgrid } from "../analysis/analyze";
import { beatIndexAt, snapToGrid, snapUnit, stepOnGrid, timeAtBeatIndex } from "./gridSnap";
import { LoopEngine, type LoopHost } from "./LoopEngine";

// A TRACKED grid that drifts (beats get 0.4 % longer every beat), so "n × the average beat" and
// "the real grid" disagree, and stored as Float32 like an analysed grid: positions read back from it
// sit a float hair off the values the engine computes.
const drifting = (): Beatgrid => {
  const beats = new Float32Array(300);
  let t = 1.0;
  for (let i = 0; i < beats.length; i++) {
    beats[i] = t;
    t += 0.5 * (1 + 0.004 * i);
  }
  return { bpm: 120, firstBeat: 1.0, interval: 0.5, beats, beatsPerBar: 4 } as Beatgrid;
};

describe("gridSnap: one grid for snapping and stepping (operator, 2026-11-15)", () => {
  const g = drifting();
  it("index and time are inverses on the tracked grid", () => {
    for (const f of [0, 3, 3.25, 17.5, 120.0625]) expect(beatIndexAt(g, timeAtBeatIndex(g, f))).toBeCloseTo(f, 6);
  });
  it("snap unit is the sub-grid under a beat, else the beat", () => {
    expect(snapUnit(0.25)).toBe(0.25);
    expect(snapUnit(1)).toBe(1);
    expect(snapUnit(4)).toBe(1);
  });
  it("snaps to the SUB-grid when asked: a quarter-beat line, not the whole beat", () => {
    const quarter = timeAtBeatIndex(g, 10.25);
    expect(snapToGrid(g, quarter + 0.01, 0.25)).toBeCloseTo(quarter, 6);
    expect(snapToGrid(g, quarter + 0.01, 1)).toBeCloseTo(timeAtBeatIndex(g, 10), 6); // the old whole-beat snap
  });
  it("a step back from an edge a float hair UNDER its line moves exactly one beat, not two", () => {
    const line = timeAtBeatIndex(g, 40);
    expect(stepOnGrid(g, line - 1e-6, -1)).toBeCloseTo(timeAtBeatIndex(g, 39), 6);
    expect(stepOnGrid(g, line + 1e-6, 1)).toBeCloseTo(timeAtBeatIndex(g, 41), 6);
  });
  it("stepping lands on real grid lines every time, where n × average beat drifts off them", () => {
    let t = timeAtBeatIndex(g, 20);
    let avg = t;
    for (let i = 0; i < 16; i++) {
      t = stepOnGrid(g, t, 4);
      avg += 4 * g.interval;
    }
    expect(beatIndexAt(g, t)).toBeCloseTo(84, 6);
    expect(Math.abs(beatIndexAt(g, avg) - 84)).toBeGreaterThan(0.5); // the old way was over half a beat off
  });
  it("from between lines the first step goes to the next line that way", () => {
    const mid = timeAtBeatIndex(g, 12.4);
    expect(beatIndexAt(g, stepOnGrid(g, mid, 1))).toBeCloseTo(13, 6);
    expect(beatIndexAt(g, stepOnGrid(g, mid, -1))).toBeCloseTo(12, 6);
    expect(beatIndexAt(g, stepOnGrid(g, mid, 0.25, 0.25))).toBeCloseTo(12.5, 6);
  });
});

function engine(over: { pos?: number; unit?: number; quant?: boolean } = {}) {
  const s = { pos: over.pos ?? 0, play: false };
  const g = drifting();
  const posts: { active: boolean; start: number; end: number }[] = [];
  const host: LoopHost = {
    position: () => s.pos,
    seek: (t) => void (s.pos = t),
    reanchorClock: () => {},
    rebaseClock: () => {},
    rawOffset: () => s.pos,
    postLoop: (active, start, end) => void posts.push({ active, start, end }),
    beatgrid: () => g,
    duration: () => 400,
    playing: () => s.play,
    loaded: () => true,
    quantize: () => over.quant ?? true,
    snapUnit: () => over.unit ?? 1,
    onLoopEdit: () => {},
  };
  return { le: new LoopEngine(host), s, g };
}

describe("loops on the grid the operator sees", () => {
  it("IN / OUT / CUE snap to the sub-grid when the grid size is a quarter beat", () => {
    const { le, s, g } = engine({ unit: 0.25 });
    s.pos = timeAtBeatIndex(g, 30.27);
    le.loopIn();
    expect(beatIndexAt(g, le.loopInPoint!)).toBeCloseTo(30.25, 6);
    s.pos = timeAtBeatIndex(g, 31.74);
    le.loopOut();
    expect(beatIndexAt(g, le.loop!.end)).toBeCloseTo(31.75, 6);
    s.pos = timeAtBeatIndex(g, 50.13);
    le.setCue();
    expect(beatIndexAt(g, le.cuePoint)).toBeCloseTo(50.25, 6); // the nearest quarter line (whole-beat snap gave 50)
  });
  it("OUT can never be stepped onto IN: the loop stops one grid unit short (no 1 ms buzz)", () => {
    const { le, s, g } = engine({ unit: 1 });
    s.pos = timeAtBeatIndex(g, 10);
    le.setBeatLoop(2); // 10..12
    le.pressOut();
    for (let i = 0; i < 5; i++) le.adjustStep(-1);
    expect(beatIndexAt(g, le.loop!.end) - beatIndexAt(g, le.loop!.start)).toBeCloseTo(1, 6);
  });
  it("IN can never be dragged onto OUT either, and without grid lock the floor is a 16th of a beat", () => {
    const { le, s, g } = engine({ quant: false });
    s.pos = timeAtBeatIndex(g, 10);
    le.setBeatLoop(2);
    le.pressIn();
    le.adjustBy(10); // drag IN far past OUT
    expect(le.loop!.end - le.loop!.start).toBeGreaterThanOrEqual(g.interval / 16 - 1e-9);
  });
  it("moving a loop by a bar sixteen times keeps both edges on real grid lines", () => {
    const { le, s, g } = engine({ unit: 1 });
    s.pos = timeAtBeatIndex(g, 20);
    le.setBeatLoop(4);
    for (let i = 0; i < 16; i++) le.moveLoop(4);
    expect(beatIndexAt(g, le.loop!.start)).toBeCloseTo(84, 6);
    expect(beatIndexAt(g, le.loop!.end)).toBeCloseTo(88, 6);
  });
});
