// FIXING A GRID BY HAND (operator, 2026-11-18: "sync is misaligned … make it flawless", and from the
// coordinator: when a track's grid is wrong, make it correctable rather than silently off).
//
// The two ways a tracked grid is wrong on real material, measured with scripts/synclab/earlab, are
// whole: the beat lines on the off-beat (half a beat out: an off-beat hat or bass won the tracker),
// or the bar's "1" on the wrong beat; plus a grid that is "slightly off". Neither whole error can be
// detected reliably from the audio alone (v5's automatic half-beat flip moved correct grids), so the
// fix is a hand: move the lines half a beat, nudge them a few ms, or put the "1" where you hear it.
//
// ★ A DELIBERATE MODE, A LAYER, ALWAYS REVERSIBLE (operator, 2026-11-19: "changes to grid alignment
// and manual correction without overwhelming the interface or making it easy to accidentally break
// it, while keeping it reversible"; "build it"):
//   • nothing edits a grid outside GRID EDIT mode (entered from the BPM chip), so a stray key or
//     drag cannot break one;
//   • an edit is a small record (GridEdit) applied ON TOP of the analysed grid, never written into
//     it: the analysis stays, the deck shows analysis + edit, and Reset is "no edit";
//   • every step is undoable, and the record is what is saved per track (Settings.gridEdits), so a
//     correction survives a reload and follows the account.
import type { Beatgrid } from "../analysis/analyze";

/** What the hand has done to an analysed grid: the lines moved by `halves` half-beats and then by
 *  `ms` milliseconds, and the bar's "1" moved by `bar` beats. The three commute (a half-beat move
 *  works from the gaps between lines, which a nudge does not change; the "1" is an index), so a
 *  saved record replays to the same grid. */
export interface GridEdit {
  ms: number;
  halves: number;
  bar: number;
}
export const NO_EDIT: GridEdit = { ms: 0, halves: 0, bar: 0 };

/** The fine nudge: small enough to sit a line on a transient by ear and eye. */
export const GRID_NUDGE_MS = 5;

const mod = (n: number, m: number) => ((n % m) + m) % m;

export function isEdited(e: GridEdit | undefined, bpb = 4): boolean {
  return !!e && (Math.abs(e.ms) >= 0.05 || e.halves !== 0 || mod(e.bar, bpb) !== 0);
}

/** Every line moved by `sec` seconds (negative = earlier). The downbeat index is kept. */
export function nudgeGrid(g: Beatgrid, sec: number): Beatgrid {
  const out: Beatgrid = { ...g, firstBeat: g.firstBeat + sec };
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
  const out: Beatgrid = { ...g, firstBeat: g.firstBeat + (dir * g.interval) / 2 };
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

/** The bar's "1" moved `n` beats on (negative = back); the lines stay. */
export function shiftGridDownbeat(g: Beatgrid, n = 1): Beatgrid {
  const bpb = g.beatsPerBar ?? 4;
  return { ...g, downbeat: mod((g.downbeat ?? 0) + n, bpb) };
}

/** The analysed grid with an edit applied. An unedited result carries no `edit`. */
export function applyGridEdit(base: Beatgrid, e: GridEdit): Beatgrid {
  let g = base;
  for (let i = 0; i < Math.abs(e.halves); i++) g = shiftGridHalfBeat(g, e.halves > 0 ? 1 : -1);
  if (Math.abs(e.ms) >= 0.05) g = nudgeGrid(g, e.ms / 1000);
  const bpb = base.beatsPerBar ?? 4;
  if (mod(e.bar, bpb)) g = shiftGridDownbeat(g, e.bar);
  if (isEdited(e, bpb)) return { ...g, edit: { ...e } };
  if (g.edit) {
    const { edit: _drop, ...rest } = g;
    return rest as Beatgrid;
  }
  return g;
}

/** Index and time of the grid line nearest `t` (tracked beats when there are any, else the comb). */
export function nearestLine(g: Beatgrid, t: number): { index: number; time: number } {
  const b = g.beats;
  if (b && b.length) {
    let lo = 0;
    let hi = b.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (b[mid] <= t) lo = mid;
      else hi = mid;
    }
    const i = Math.abs(b[lo] - t) <= Math.abs(b[hi] - t) ? lo : hi;
    return { index: i, time: b[i] };
  }
  const k = Math.round((t - g.firstBeat) / g.interval);
  return { index: k, time: g.firstBeat + k * g.interval };
}

/** "1 here": the edit that puts the line nearest `t` exactly on `t` and makes it the bar's "1". */
export function oneHereEdit(current: Beatgrid, e: GridEdit, t: number): GridEdit {
  const bpb = current.beatsPerBar ?? 4;
  const { index, time } = nearestLine(current, t);
  const ms = Math.round((e.ms + (t - time) * 1000) * 10) / 10;
  const bar = e.bar + mod(index - (current.downbeat ?? 0), bpb);
  return { ms, halves: e.halves, bar: mod(bar, bpb) };
}

/** A one-line description of an edit for the lane and the tooltip ("" when untouched). */
export function describeGridEdit(e: GridEdit | undefined, bpb = 4): string {
  if (!isEdited(e, bpb)) return "";
  const parts: string[] = [];
  if (e!.halves) parts.push(`lines ${e!.halves > 0 ? "+" : "−"}${Math.abs(e!.halves) === 1 ? "½" : `${Math.abs(e!.halves) / 2}`} beat`);
  if (Math.abs(e!.ms) >= 0.05) parts.push(`${parts.length ? "" : "lines "}${e!.ms > 0 ? "+" : "−"}${Math.abs(e!.ms).toFixed(Math.abs(e!.ms) < 10 ? 1 : 0)} ms`);
  const bar = mod(e!.bar, bpb);
  if (bar) parts.push(`bar's 1 ${bar <= bpb / 2 ? `+${bar}` : `−${bpb - bar}`} beat${bar === 1 || bpb - bar === 1 ? "" : "s"}`);
  return parts.join(", ");
}

// ── Per deck: the analysed grid, the edit on it, and the undo history. Re-based whenever the deck's
// grid was replaced by anything other than our own edit (a new track, a re-analysis, a session
// snapshot), so a stale edit never lands on a different grid.
interface DeckGridState {
  base: Beatgrid;
  edit: GridEdit;
  history: GridEdit[];
  last: Beatgrid;
  dragFrom: GridEdit | null;
}
type GridDeck = { beatgrid: Beatgrid | null };
const states = new WeakMap<object, DeckGridState>();
const HISTORY = 100;

function stateOf(deck: GridDeck): DeckGridState | null {
  const cur = deck.beatgrid;
  if (!cur) return null;
  const s = states.get(deck);
  if (s && s.last === cur) return s;
  const fresh: DeckGridState = { base: cur, edit: { ...NO_EDIT }, history: [], last: cur, dragFrom: null };
  states.set(deck, fresh);
  return fresh;
}
function commit(deck: GridDeck, s: DeckGridState, e: GridEdit) {
  s.edit = e;
  s.last = applyGridEdit(s.base, e);
  deck.beatgrid = s.last;
}

/** The edit this deck's grid carries (NO_EDIT when untouched or empty). */
export function deckGridEdit(deck: GridDeck): GridEdit {
  return stateOf(deck)?.edit ?? NO_EDIT;
}
/** The analysed grid under an edited deck grid (for the ghost lines), or null when unedited. */
export function analysedGrid(deck: GridDeck): Beatgrid | null {
  const s = stateOf(deck);
  return s && isEdited(s.edit, s.base.beatsPerBar ?? 4) ? s.base : null;
}
export function canUndoGrid(deck: GridDeck): boolean {
  return (stateOf(deck)?.history.length ?? 0) > 0;
}

/** One edit step, undoable. `f` gets the current edit and the grid as shown. */
export function editDeckGrid(deck: GridDeck, f: (e: GridEdit, shown: Beatgrid) => GridEdit): GridEdit | null {
  const s = stateOf(deck);
  if (!s) return null;
  s.history.push(s.edit);
  if (s.history.length > HISTORY) s.history.shift();
  commit(deck, s, f(s.edit, s.last));
  return s.edit;
}
export function undoDeckGrid(deck: GridDeck): GridEdit | null {
  const s = stateOf(deck);
  const prev = s?.history.pop();
  if (!s || !prev) return null;
  commit(deck, s, prev);
  return s.edit;
}
/** Back to the analysed grid, itself undoable. False when there was nothing to reset. */
export function resetDeckGrid(deck: GridDeck): boolean {
  const s = stateOf(deck);
  if (!s || !isEdited(s.edit, s.base.beatsPerBar ?? 4)) return false;
  s.history.push(s.edit);
  commit(deck, s, { ...NO_EDIT });
  return true;
}
/** A saved edit, applied to a freshly loaded grid (no history: nothing to undo yet). */
export function loadDeckGridEdit(deck: GridDeck, e: GridEdit): void {
  const s = stateOf(deck);
  if (!s) return;
  s.history = [];
  commit(deck, s, { ms: e.ms || 0, halves: e.halves || 0, bar: e.bar || 0 });
}

// Dragging the lines: one undo step for the whole drag, the edit following the finger live.
export function beginGridDrag(deck: GridDeck): void {
  const s = stateOf(deck);
  if (!s) return;
  s.history.push(s.edit);
  if (s.history.length > HISTORY) s.history.shift();
  s.dragFrom = s.edit;
}
export function dragGrid(deck: GridDeck, totalSec: number): void {
  const s = stateOf(deck);
  if (!s || !s.dragFrom) return;
  commit(deck, s, { ...s.dragFrom, ms: Math.round((s.dragFrom.ms + totalSec * 1000) * 10) / 10 });
}
/** Ends a drag; a drag that moved nothing leaves no undo step behind. */
export function endGridDrag(deck: GridDeck): GridEdit | null {
  const s = stateOf(deck);
  if (!s || !s.dragFrom) return null;
  const from = s.dragFrom;
  s.dragFrom = null;
  if (from.ms === s.edit.ms && from.halves === s.edit.halves && from.bar === s.edit.bar) s.history.pop();
  return s.edit;
}
export function gridDragging(deck: GridDeck): boolean {
  return !!stateOf(deck)?.dragFrom;
}

/** Everything a surface can ask of grid editing (App's one action handles them all). */
export type GridAction =
  | "toggle" | "done"
  | "half+" | "half-" | "nudge+" | "nudge-" | "jog" | "bar+" | "bar-" | "oneHere"
  | "undo" | "reset"
  | "dragStart" | "drag" | "dragEnd";

// ── GRID EDIT mode, per deck. Closed after a spell without a change so it cannot be left open by
// accident under a set.
export const GRID_EDIT_IDLE_MS = 20_000;
const editing = new WeakMap<object, number>(); // deck → last activity

export function isGridEditing(deck: object): boolean {
  return editing.has(deck);
}
export function setGridEditing(deck: object, on: boolean): void {
  if (on) editing.set(deck, performance.now());
  else editing.delete(deck);
}
export function touchGridEditing(deck: object): void {
  if (editing.has(deck)) editing.set(deck, performance.now());
}
export function gridEditIdle(deck: object, now = performance.now()): boolean {
  const at = editing.get(deck);
  return at != null && now - at > GRID_EDIT_IDLE_MS;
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
