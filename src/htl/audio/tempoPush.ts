// TEMPO/GRID/KEY PUSH — the deck tells its tempo-synced FX where the beat is, and what key (thread cd162078).
//
// ★ THE DEFECT. Gate, Noise and Mod schedule against a tempo and a bar grid, but those were set ONLY
// from their viz components' rAF loops (GateViz/NoiseViz/ModViz called setSyncBpm/setGrid every
// frame). GateFx's scheduler keeps running with its panel closed (its own setInterval) — on STALE
// inputs: close the panel, change the tempo or seek, and the gate keeps chopping at the old rate.
//
// ★ THE FIX, AND THE RULE IT FOLLOWS (docs/daw-layer.md §3.0): tempo and grid are PUSHED by the deck,
// never pulled by a mounted view. The engine's own sync tick calls Deck.pushTempoGrid(), which hands
// the deck's effective BPM and current bar line to every device in its rack that takes them — panel
// open or not. The viz components become readers only.
//
// Pushes only on CHANGE (tempo, bar line, or the set of devices), so a steady deck costs nothing. A
// device added by a chain edit counts as a change and gets the current values at once.
//
// Pure, apart from calling the devices it is given.

/** Deck.barGridCtx()'s shape. NOTE: `bar` is the bar's LENGTH in context seconds, not an index. */
export interface BarRef {
  at: number; // AudioContext time of a bar line
  bar: number; // bar length, context seconds
}

// ★ Compare with a tolerance, not ===. barGridCtx() recomputes `at` from currentTime and the playhead
// every call, so it carries float jitter — and the sync phase-lock trims the rate in tiny steps. Exact
// equality would re-push on nearly every tick. 0.1 ms on the grid and 1e-4 BPM are far below
// anything a gate can express audibly, and well above the jitter.
const GRID_EPS_S = 1e-4;
const BPM_EPS = 1e-4;
const differs = (a: number | null, b: number | null, eps: number) => (a === null || b === null ? a !== b : Math.abs(a - b) > eps);

/** A device that follows tempo, the bar grid and/or the key (GateFx: tempo+grid; NoiseFx: all three,
 *  the key tunes its TONAL layer; ModFx: tempo only). */
export interface TempoGridTarget {
  setSyncBpm?(bpm: number): void;
  setGrid?(ref: BarRef | null): void;
  setKeyHz?(hz: number): void;
}

export interface PushMemo {
  readonly bpm: number | null;
  readonly gridAt: number | null;
  readonly gridBar: number | null;
  readonly keyHz: number;
  readonly devices: readonly unknown[];
}

export const NO_PUSH: PushMemo = { bpm: null, gridAt: null, gridBar: null, keyHz: -1, devices: [] };

const takesTempo = (d: unknown): d is TempoGridTarget =>
  !!d &&
  typeof d === "object" &&
  (typeof (d as TempoGridTarget).setSyncBpm === "function" || typeof (d as TempoGridTarget).setGrid === "function" || typeof (d as TempoGridTarget).setKeyHz === "function");

/**
 * The key's tonic as the frequency a riser's pitched layer starts from: the tonic pitch class in the
 * C2 octave (~65‥123 Hz). 16.3516 Hz is C0. 0 = no key (the TONAL layer then has nothing to follow).
 * Moved here from NoiseViz's render loop, where it only ran while that panel was open.
 */
export function keyHzOf(key: { tonic: number } | null | undefined): number {
  return key ? 16.3516 * Math.pow(2, key.tonic / 12) * 4 : 0;
}

function sameDevices(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * Push `bpm` and `grid` to every tempo-following device in `devices` if anything changed since
 * `last`. Returns the memo to pass next time. A null/non-positive bpm is not pushed (a deck with no
 * beatgrid has no tempo to give); the grid is pushed as-is, null included (it means "no bar lines").
 */
export function pushTempoGrid(devices: readonly unknown[], bpm: number | null, grid: BarRef | null, last: PushMemo, keyHz = 0): PushMemo {
  const targets = devices.filter(takesTempo);
  const next: PushMemo = { bpm, gridAt: grid?.at ?? null, gridBar: grid?.bar ?? null, keyHz, devices: targets };
  const changed =
    differs(next.bpm, last.bpm, BPM_EPS) ||
    differs(next.gridAt, last.gridAt, GRID_EPS_S) ||
    differs(next.gridBar, last.gridBar, GRID_EPS_S) ||
    next.keyHz !== last.keyHz ||
    !sameDevices(targets, last.devices);
  if (!changed) return last;
  for (const d of targets) {
    if (bpm && bpm > 0) d.setSyncBpm?.(bpm);
    d.setGrid?.(grid);
    d.setKeyHz?.(keyHz);
  }
  return next;
}
