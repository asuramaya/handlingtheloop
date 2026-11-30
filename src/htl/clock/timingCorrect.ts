// TIMING CORRECT — quantize RECORDED notes (docs/daw-layer.md §3.4; MPC manual pp.73-74).
//
// ★ IT MOVES THE NOTE, NEVER THE SOUND. A hand-played pad sounds the instant it is struck; TC only
// decides where the RECORDED event lands. (Delaying the sound would make the instrument feel late —
// see noteRepeat.ts.)
//
// The MPC's controls, and what each one does here:
//   division  the grid, incl. triplets (shared with note repeat)
//   swing     50-75%, delays the second division of each bar-aligned pair (shared with note repeat)
//   strength  0-100%: how far toward the grid line an event moves. 100 = hard quantize; lower keeps
//             feel ("a less mechanical feel than a strict quantization")
//   window    0-100%: only events within this fraction of half a division from a line are moved;
//             events farther out are left exactly where they were played
//   shift     ticks added to every event after quantizing ("shift all events by clock ticks")
//
// The manual's Absolute/Relative Snap Mode (p.167) governs MOVING events in the grid editor (nudge
// keeps an event's offset from the grid); it is an editor concern, not a recording one, and lives
// with the editor when that is built.
//
// Pure. Ticks are SongClock ticks.

import { type Division, divisionTicks, MAX_SWING, MIN_SWING } from "./noteRepeat";

export interface TimingCorrect {
  division: Division;
  swing: number; // 50..75
  strength: number; // 0..100
  window: number; // 0..100
  shiftTicks: number;
}

export const TC_DEFAULT: TimingCorrect = { division: "1/16", swing: 50, strength: 100, window: 100, shiftTicks: 0 };

const clamp = (x: number, lo: number, hi: number) => (Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : lo);

/** The swung grid lines on either side of `tick`: prev <= tick < next. Lines alternate per pair:
 *  pair start, then pair start + pair*swing. */
export function surroundingLines(tick: number, division: Division, swing: number): { prev: number; next: number } {
  const pair = 2 * divisionTicks(division);
  const off = pair * (clamp(swing, MIN_SWING, MAX_SWING) / 100);
  const p = Math.floor(tick / pair) * pair;
  return tick < p + off ? { prev: p, next: p + off } : { prev: p + off, next: p + pair };
}

/** The swung grid line nearest to `tick` (ties go to the earlier line). */
export function nearestLine(tick: number, division: Division, swing: number): number {
  const { prev, next } = surroundingLines(tick, division, swing);
  return next - tick < tick - prev ? next : prev;
}

/** Where a recorded event lands. */
export function quantizeTick(tick: number, tc: TimingCorrect = TC_DEFAULT): number {
  const { prev, next } = surroundingLines(tick, tc.division, tc.swing);
  const line = next - tick < tick - prev ? next : prev;
  const delta = line - tick;
  // ★ Reach is a fraction of half the gap the event ACTUALLY falls in, not of half a division: with
  // swing the two lines around an event can be up to 1.5 divisions apart (0 and 360 for 16ths at
  // 75%), so a division-based reach left an event at 180 unquantized even at window = 100%, which
  // is supposed to mean "quantize everything".
  const reach = (clamp(tc.window, 0, 100) / 100) * ((next - prev) / 2);
  const moved = Math.abs(delta) <= reach ? tick + delta * (clamp(tc.strength, 0, 100) / 100) : tick;
  return moved + (Number.isFinite(tc.shiftTicks) ? tc.shiftTicks : 0);
}
