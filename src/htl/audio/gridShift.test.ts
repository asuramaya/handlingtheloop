import { describe, expect, it } from "vitest";
import { barPhase, beatPhase, type Beatgrid } from "../analysis/analyze";
import {
  analysedGrid,
  applyGridEdit,
  beginGridDrag,
  canUndoGrid,
  deckGridEdit,
  describeGridEdit,
  dragGrid,
  editDeckGrid,
  endGridDrag,
  GRID_FLASH_MS,
  gridEditIdle,
  gridFlash,
  isEdited,
  isGridEditing,
  loadDeckGridEdit,
  NO_EDIT,
  noteGridEdit,
  nudgeGrid,
  oneHereEdit,
  resetDeckGrid,
  setGridEditing,
  shiftGridDownbeat,
  shiftGridHalfBeat,
  undoDeckGrid,
  GRID_EDIT_IDLE_MS,
} from "./gridShift";

const grid = (): Beatgrid => {
  const beats = new Float32Array(64);
  let t = 0.3;
  for (let i = 0; i < 64; i++) {
    beats[i] = t;
    t += 0.48 * (1 + 0.01 * Math.sin(i / 5));
  }
  return { bpm: 125, firstBeat: 0.3, interval: 0.48, beats, downbeat: 2, beatsPerBar: 4 };
};

describe("the grid moves (pure)", () => {
  it("half a beat later lands half-way to the next line, on a wavering grid too", () => {
    const g = grid();
    const h = shiftGridHalfBeat(g);
    for (let i = 0; i + 1 < 64; i++) expect(h.beats![i]).toBeCloseTo((g.beats![i] + g.beats![i + 1]) / 2, 5);
    expect(beatPhase(h, g.beats![10])).toBeCloseTo(0.5, 2);
    expect(shiftGridHalfBeat(h).beats![10]).toBeCloseTo(g.beats![11], 3);
  });
  it("half a beat earlier lands half-way to the previous line", () => {
    const g = grid();
    const e = shiftGridHalfBeat(g, -1);
    for (let i = 1; i < 64; i++) expect(e.beats![i]).toBeCloseTo((g.beats![i] + g.beats![i - 1]) / 2, 5);
  });
  it("the bar's 1 moves either way and the lines stay", () => {
    const g = grid();
    expect(shiftGridDownbeat(g).downbeat).toBe(3);
    expect(shiftGridDownbeat(g, -1).downbeat).toBe(1);
    expect(shiftGridDownbeat(g, 3).downbeat).toBe(1);
    expect(shiftGridDownbeat(g).beats).toBe(g.beats);
    expect(barPhase(shiftGridDownbeat(g), g.beats![3])).toBeCloseTo(0, 2);
  });
  it("a nudge moves every line by the same time", () => {
    const g = grid();
    const n = nudgeGrid(g, -0.005);
    for (let i = 0; i < 64; i++) expect(n.beats![i]).toBeCloseTo(g.beats![i] - 0.005, 4);
  });
});

describe("an edit is a layer on the analysed grid", () => {
  it("replays the same grid whatever order the steps were taken in", () => {
    const g = grid();
    const e = { ms: -10, halves: 1, bar: -1 };
    const a = applyGridEdit(g, e);
    const b = shiftGridDownbeat(nudgeGrid(shiftGridHalfBeat(g), -0.01), -1);
    for (let i = 0; i < 64; i += 7) expect(a.beats![i]).toBeCloseTo(b.beats![i], 4);
    expect(a.downbeat).toBe(b.downbeat);
    expect(a.edit).toEqual(e);
    expect(applyGridEdit(g, NO_EDIT).edit).toBeUndefined();
  });
  it("describes itself, and back where it started reads as untouched", () => {
    expect(describeGridEdit({ ms: -10, halves: 0, bar: -1 })).toBe("lines −10.0 ms, bar's 1 −1 beat".replace("10.0", "10"));
    expect(describeGridEdit({ ms: 0, halves: 1, bar: 0 })).toBe("lines +½ beat");
    expect(describeGridEdit({ ms: 0, halves: 0, bar: 4 })).toBe("");
    expect(isEdited(NO_EDIT)).toBe(false);
  });
  it("1 here: the nearest line goes exactly on the playhead and becomes the bar's 1", () => {
    const g = grid();
    const t = g.beats![21] + 0.012; // the kick is 12 ms after line 21
    const e = oneHereEdit(g, NO_EDIT, t);
    const out = applyGridEdit(g, e);
    expect(out.beats![21]).toBeCloseTo(t, 4);
    expect(barPhase(out, t + 1e-4)).toBeCloseTo(0, 2);
    expect(e.ms).toBeCloseTo(12, 1);
  });
});

describe("a deck's edit: undo, reset, drag, load", () => {
  const deck = () => ({ beatgrid: grid() as Beatgrid | null });

  it("steps are undoable one at a time, and reset is undoable too", () => {
    const d = deck();
    const analysed = d.beatgrid!;
    editDeckGrid(d, (e) => ({ ...e, ms: e.ms - 5 }));
    editDeckGrid(d, (e) => ({ ...e, halves: e.halves + 1 }));
    expect(deckGridEdit(d)).toEqual({ ms: -5, halves: 1, bar: 0 });
    expect(analysedGrid(d)).toBe(analysed);
    expect(resetDeckGrid(d)).toBe(true);
    expect(isEdited(deckGridEdit(d))).toBe(false);
    expect(analysedGrid(d)).toBeNull();
    undoDeckGrid(d); // the reset
    expect(deckGridEdit(d)).toEqual({ ms: -5, halves: 1, bar: 0 });
    undoDeckGrid(d);
    undoDeckGrid(d);
    expect(isEdited(deckGridEdit(d))).toBe(false);
    expect(canUndoGrid(d)).toBe(false);
    expect(d.beatgrid!.beats![5]).toBeCloseTo(analysed.beats![5], 6);
  });

  it("a drag is one undo step and follows the finger; a drag that went nowhere leaves none", () => {
    const d = deck();
    beginGridDrag(d);
    dragGrid(d, 0.01);
    dragGrid(d, 0.02);
    endGridDrag(d);
    expect(deckGridEdit(d).ms).toBeCloseTo(20, 1);
    undoDeckGrid(d);
    expect(isEdited(deckGridEdit(d))).toBe(false);
    beginGridDrag(d);
    endGridDrag(d);
    expect(canUndoGrid(d)).toBe(false);
  });

  it("a new grid from elsewhere (a new track, a snapshot) starts clean; a saved edit loads with no history", () => {
    const d = deck();
    editDeckGrid(d, (e) => ({ ...e, bar: 1 }));
    d.beatgrid = grid(); // replaced from outside
    expect(isEdited(deckGridEdit(d))).toBe(false);
    loadDeckGridEdit(d, { ms: 3, halves: 0, bar: 2 });
    expect(deckGridEdit(d)).toEqual({ ms: 3, halves: 0, bar: 2 });
    expect(canUndoGrid(d)).toBe(false);
    expect(d.beatgrid!.downbeat).toBe(0);
  });
});

describe("GRID EDIT mode and the flash", () => {
  it("opens, closes, and reads idle after a spell with no change", () => {
    const d = {};
    expect(isGridEditing(d)).toBe(false);
    setGridEditing(d, true);
    expect(isGridEditing(d)).toBe(true);
    expect(gridEditIdle(d, performance.now() + GRID_EDIT_IDLE_MS + 1)).toBe(true);
    setGridEditing(d, false);
    expect(isGridEditing(d)).toBe(false);
  });
  it("the flash shows for a moment, then fades and goes", () => {
    const d = {};
    noteGridEdit(d, "GRID ◀ 5 ms");
    const t0 = performance.now();
    expect(gridFlash(d, t0)?.text).toBe("GRID ◀ 5 ms");
    expect(gridFlash(d, t0 + GRID_FLASH_MS * 0.8)!.k).toBeLessThan(1);
    expect(gridFlash(d, t0 + GRID_FLASH_MS + 1)).toBeNull();
  });
});
