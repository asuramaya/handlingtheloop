// ONE GRID FOR SNAPPING AND STEPPING, the same one the waveform draws.
//
// Operator, 2026-11-15, three reports about one thing: "using the arrows i cannot get it to line up
// on the small or large grid portions, it overshoots"; "it allows me to place in and out on the same
// grid line which turns into a horrible screech"; "when i try to create loop in out points or cue
// markers it does not respect the subgrid". Measured causes:
//   • IN / OUT / cue snapped to the nearest WHOLE beat (nearestBeat) while the waveform drew a finer
//     grid whenever the grid size (skipBeats) was under a beat. The grid on screen was not the grid
//     anything snapped to. rekordbox's quantize value goes down to 1/16 beat for the same reason.
//   • Stepping an edge counted from the beat AT OR BEFORE it (beatTimeOffset), so an edge sitting a
//     float hair under its line stepped from the line before: one press back moved two beats.
//   • Moving a loop added n × the AVERAGE beat, so on a tracked (dynamic) grid each move landed a
//     little further off the lines.
// Here a position is turned into a FRACTIONAL BEAT INDEX on the real (tracked) grid, the arithmetic
// happens on that index, and the answer is turned back into seconds. A position within a hair of a
// line counts as on it.
import { beatIndexBefore, type Beatgrid } from "../analysis/analyze";

/** How close (in grid units) a position must be to a line to count as ON it. */
const ON_LINE = 0.02;

/** Where `t` sits on the grid as a fractional beat index (0 = the first tracked beat). */
export function beatIndexAt(g: Beatgrid, t: number): number {
  const beats = g.beats;
  if (beats && beats.length >= 2) {
    const n = beats.length;
    if (t < beats[0]) return (t - beats[0]) / (beats[1] - beats[0]);
    const i = beatIndexBefore(beats, t);
    if (i >= n - 1) return n - 1 + (t - beats[n - 1]) / (beats[n - 1] - beats[n - 2] || g.interval);
    return i + (t - beats[i]) / (beats[i + 1] - beats[i]);
  }
  return (t - g.firstBeat) / g.interval;
}

/** The time of a fractional beat index (inverse of beatIndexAt), interpolated within its beat. */
export function timeAtBeatIndex(g: Beatgrid, f: number): number {
  const beats = g.beats;
  if (beats && beats.length >= 2) {
    const n = beats.length;
    if (f < 0) return beats[0] + f * (beats[1] - beats[0]);
    if (f >= n - 1) return beats[n - 1] + (f - (n - 1)) * (beats[n - 1] - beats[n - 2] || g.interval);
    const i = Math.floor(f);
    return beats[i] + (f - i) * (beats[i + 1] - beats[i]);
  }
  return g.firstBeat + f * g.interval;
}

/** The grid unit, in beats, that snapping uses for a grid size: the sub-grid when the grid size is
 *  under a beat (1/2 … 1/16), else the beat. Bars and longer are a jump size, not a snap. */
export function snapUnit(gridSize: number): number {
  return gridSize > 0 && gridSize < 1 ? gridSize : 1;
}

/** Snap `t` to the nearest line of a `unit`-beat grid. */
export function snapToGrid(g: Beatgrid, t: number, unit = 1): number {
  const u = unit > 0 ? unit : 1;
  return timeAtBeatIndex(g, Math.round(beatIndexAt(g, t) / u) * u);
}

/** Move `beats` along the grid from `t`, LANDING ON a line of the `unit` grid: from a line, exactly
 *  `beats` further; from between lines, the first step goes to the next line that way. Never skips a
 *  line because of rounding. */
export function stepOnGrid(g: Beatgrid, t: number, beats: number, unit = 1): number {
  if (!beats) return t;
  const u = unit > 0 ? unit : 1;
  let k = beatIndexAt(g, t) / u;
  if (Math.abs(k - Math.round(k)) < ON_LINE) k = Math.round(k);
  const steps = beats / u;
  const to = beats > 0 ? Math.floor(k) + steps : Math.ceil(k) + steps;
  return timeAtBeatIndex(g, to * u);
}
