// NOTE REPEAT + LAUNCH QUANTIZE — the grid math for quantized live input (docs/daw-layer.md §3.4).
//
// Values are the MPC's, from the Standalone OS User Guide v3.10.1:
//   - Time Correct divisions include triplets, marked T (p.74; Metronome Rate p.75 lists
//     1/4, 1/4T, 1/8, 1/8T, 1/16, 1/16T, 1/32, 1/32T).
//   - Swing is 50%..75% (p.74). 50% is straight; 66.7% is a triplet shuffle; it delays every SECOND
//     division of each pair, so it is defined over pairs of divisions.
//   - Note repeat "rate is based on the current tempo and Timing Correct settings" — it inherits the
//     TC division AND the swing.
//
// ★ WHAT IS QUANTIZED AND WHAT IS NOT. On an MPC a hand-played pad SOUNDS IMMEDIATELY; Timing Correct
// moves the RECORDED note. Delaying the sound to the next 16th would make the instrument feel late,
// so one-shots played by hand are never routed through here. Grid-timed SOUNDING is right in exactly
// two places, and those are what this module serves:
//   - note repeat: a held pad retriggering on the grid;
//   - launch quantize: a LOOP pad (or later a clip) that starts on the next beat or bar.
//
// Pure. Ticks are SongClock ticks (PPQ 960).

import type { ClockEvent } from "./scheduler";
import { PPQ } from "./songClock";

export type Division = "1/4" | "1/4T" | "1/8" | "1/8T" | "1/16" | "1/16T" | "1/32" | "1/32T";

export const DIVISIONS: readonly Division[] = ["1/4", "1/4T", "1/8", "1/8T", "1/16", "1/16T", "1/32", "1/32T"];

/** Ticks per division. A triplet division is 2/3 of its straight value (three in the space of two). */
export function divisionTicks(d: Division): number {
  const triplet = d.endsWith("T");
  const denom = Number(d.slice(2, triplet ? -1 : undefined)); // "1/16T" -> 16
  const straight = (PPQ * 4) / denom;
  return triplet ? (straight * 2) / 3 : straight;
}

export const MIN_SWING = 50;
export const MAX_SWING = 75;

function clampSwing(swing: number): number {
  if (!Number.isFinite(swing)) return MIN_SWING;
  return Math.min(MAX_SWING, Math.max(MIN_SWING, swing));
}

/**
 * The repeat grid in [fromTick, toTick): every division, with swing pushing the second division of
 * each pair to `pairLength * swing/100`. Pairs are aligned to tick 0 (bar-aligned), so swing lands
 * on the same off-beats regardless of when the pad was pressed.
 */
export function repeatTicks(division: Division, swing: number, fromTick: number, toTick: number): number[] {
  const d = divisionTicks(division);
  const pair = 2 * d;
  const off = pair * (clampSwing(swing) / 100); // 50% -> d (straight)
  const out: number[] = [];
  if (toTick <= fromTick) return out;
  for (let p = Math.floor(fromTick / pair); p * pair < toTick; p++) {
    for (const t of [p * pair, p * pair + off]) if (t >= fromTick && t < toTick) out.push(t);
  }
  return out;
}

/** Repeat hits for a held pad as scheduler events. Ids are stable per (pad, tick): exactly-once safe. */
export function repeatEvents(pad: number, division: Division, swing: number, fromTick: number, toTick: number): (ClockEvent & { pad: number })[] {
  return repeatTicks(division, swing, fromTick, toTick).map((tick) => ({ id: `repeat:${pad}@${tick}`, tick, pad }));
}

export interface Launch {
  /** The grid line the material is aligned to. */
  tick: number;
  /** How far INTO the material to start. 0 for a future line; > 0 when the press was a hair late. */
  offsetTicks: number;
  /** Whether `tick` is still ahead (schedule it) or already passed (start now, at offsetTicks). */
  late: boolean;
}

/**
 * Launch quantize on a grid of `quantumTicks` (a beat, a bar, a division).
 *
 * A press a hair AFTER a line (within `graceTicks`) is treated as on that line — otherwise a few ms
 * of human lateness costs a whole quantum of waiting. But that line has already passed, so the
 * material cannot start there. It starts NOW, `offsetTicks` into itself, exactly where it would
 * have been had it begun on the line: phase-aligned, the way clip launch handles a late press. The
 * default grace of 1/32 is ~62 ms at 120 BPM.
 */
export function launchTick(tick: number, quantumTicks: number, graceTicks = PPQ / 8): Launch {
  if (!(quantumTicks > 0)) return { tick, offsetTicks: 0, late: false };
  const prev = Math.floor(tick / quantumTicks) * quantumTicks;
  const into = tick - prev;
  if (into === 0) return { tick, offsetTicks: 0, late: false };
  if (into <= graceTicks) return { tick: prev, offsetTicks: into, late: true };
  return { tick: prev + quantumTicks, offsetTicks: 0, late: false };
}
