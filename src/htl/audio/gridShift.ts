// FIXING A GRID BY HAND (operator, 2026-11-18: "sync is misaligned … make it flawless", and from the
// coordinator: when a track's grid is wrong, make it correctable rather than silently off).
//
// The two ways a tracked grid is wrong on real material, measured with scripts/synclab/earlab, are
// whole: the beat lines on the off-beat (half a beat out: an off-beat hat or bass won the tracker,
// still seen on synthetic material and in places on a slowed-down Stardust), or the bar's "1" on the
// wrong beat. Neither can be detected reliably from the audio alone: the low band cannot tell a
// kick from a bass note (v5's automatic half-beat flip moved correct grids). So the fix is a
// press: move the lines half a beat, or move the "1" by a beat. Both are exact on a dynamic grid
// (the half-way points between the tracked beats, not a comb), and SYNC re-locks to the new lines.
//
// ★ BOTH WAYS, FINE, VISIBLE, UNDOABLE (operator, 2026-11-18: "the manual grid adjustment does not
// have visual feedback and x/shift x has no movement backwards or marker"). Every edit moves either
// way, a fine nudge moves the lines a few ms for a grid that is "slightly off", the deck remembers
// the analysed grid so one press puts it back, and each edit records what it did (Beatgrid.edit) so
// the lane can say so: a flash on the waveform and a mark on the BPM chip.
import type { Beatgrid } from "../analysis/analyze";

/** What the hand has done to a grid, relative to the analysis: lines moved by `ms` (half-beat moves
 *  included, at the tempo they were made), the bar's "1" moved by `bar` beats. */
export interface GridEdit {
  ms: number;
  bar: number;
}

/** The fine nudge: small enough to sit a line on a transient by ear and eye. */
export const GRID_NUDGE_MS = 5;

function withEdit(g: Beatgrid, dMs: number, dBar: number): Beatgrid {
  const prev = g.edit ?? { ms: 0, bar: 0 };
  return { ...g, edit: { ms: Math.round((prev.ms + dMs) * 10) / 10, bar: prev.bar + dBar } };
}

/** Every line moved by `sec` seconds (negative = earlier). The downbeat index is kept. */
export function nudgeGrid(g: Beatgrid, sec: number): Beatgrid {
  const out: Beatgrid = withEdit({ ...g, firstBeat: g.firstBeat + sec }, sec * 1000, 0);
  if (g.beats && g.beats.length) {
    const nb = new Float32Array(g.beats.length);
    for (let i = 0; i < nb.length; i++) nb[i] = g.beats[i] + sec;
    out.beats = nb;
  }
  return out;
}

/** The grid moved half a beat later (dir 1) or earlier (dir -1): every line to the half-way point
 *  to its neighbour on that side (the end lines use their own interval). The downbeat index is
 *  kept, so the bar moves with its beats. */
export function shiftGridHalfBeat(g: Beatgrid, dir: 1 | -1 = 1): Beatgrid {
  const out: Beatgrid = withEdit({ ...g, firstBeat: g.firstBeat + (dir * g.interval) / 2 }, (dir * g.interval * 1000) / 2, 0);
  const b = g.beats;
  if (b && b.length >= 2) {
    const n = b.length;
    const nb = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const gap = dir > 0 ? (i + 1 < n ? b[i + 1] - b[i] : b[i] - b[i - 1]) : i > 0 ? b[i] - b[i - 1] : b[1] - b[0];
      nb[i] = b[i] + (dir * gap) / 2;
    }
    out.beats = nb;
  }
  return out;
}

/** The bar's "1" moved to the next beat (dir 1) or the previous one (dir -1); the lines stay. */
export function shiftGridDownbeat(g: Beatgrid, dir: 1 | -1 = 1): Beatgrid {
  const bpb = g.beatsPerBar ?? 4;
  return withEdit({ ...g, downbeat: (((g.downbeat ?? 0) + dir) % bpb + bpb) % bpb }, 0, dir);
}

/** A one-line description of an edit for the lane and the tooltip ("" when untouched). */
export function describeGridEdit(e: GridEdit | undefined, bpb = 4): string {
  if (!e || (Math.abs(e.ms) < 0.05 && e.bar % bpb === 0)) return "";
  const parts: string[] = [];
  if (Math.abs(e.ms) >= 0.05) parts.push(`lines ${e.ms > 0 ? "+" : "−"}${Math.abs(e.ms).toFixed(Math.abs(e.ms) < 10 ? 1 : 0)} ms`);
  const bar = ((e.bar % bpb) + bpb) % bpb;
  if (bar) parts.push(`bar's 1 ${bar <= bpb / 2 ? `+${bar}` : `−${bpb - bar}`} beat${bar === 1 || bpb - bar === 1 ? "" : "s"}`);
  return parts.join(", ");
}

// ── Undo: the analysed grid each deck had before its first edit, kept until the deck's grid is
// replaced by something other than our own edit (a new track, a re-analysis, a session snapshot).
const bases = new WeakMap<object, { base: Beatgrid; last: Beatgrid }>();

/** Apply an edit to a deck's grid, remembering the analysed one for reset. */
export function editDeckGrid(deck: { beatgrid: Beatgrid | null }, edit: (g: Beatgrid) => Beatgrid): Beatgrid | null {
  const cur = deck.beatgrid;
  if (!cur) return null;
  const known = bases.get(deck);
  const base = known && known.last === cur ? known.base : cur;
  const next = edit(cur);
  deck.beatgrid = next;
  bases.set(deck, { base, last: next });
  return next;
}

/** Put the analysed grid back; false when the deck's grid is not one of our edits. */
export function resetDeckGrid(deck: { beatgrid: Beatgrid | null }): boolean {
  const known = bases.get(deck);
  if (!known || known.last !== deck.beatgrid) return false;
  deck.beatgrid = known.base;
  bases.delete(deck);
  return true;
}

// ── The flash: what the last edit did, shown on the waveform for a moment. Keyed by the deck object
// so the viewport (which reads its deck live every frame) finds it without any React plumbing.
const flashes = new WeakMap<object, { text: string; at: number }>();
export const GRID_FLASH_MS = 1600;

export function noteGridEdit(deck: object, text: string): void {
  flashes.set(deck, { text, at: performance.now() });
}

/** The flash still showing on this deck, with its remaining strength 0..1, or null. */
export function gridFlash(deck: object, now = performance.now()): { text: string; k: number } | null {
  const f = flashes.get(deck);
  if (!f) return null;
  const age = now - f.at;
  if (age >= GRID_FLASH_MS) return null;
  return { text: f.text, k: age < GRID_FLASH_MS * 0.6 ? 1 : 1 - (age - GRID_FLASH_MS * 0.6) / (GRID_FLASH_MS * 0.4) };
}
