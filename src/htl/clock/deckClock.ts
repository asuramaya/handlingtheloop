// DECK CLOCK — a SongClock state derived from one deck's beatgrid, playhead and rate.
//
// ★ OPERATOR RULING 2026-11-30 (decision 3efa87e3): "during dj mode they anchor to their own deck
// grid". A pad sliced from deck A repeats and launch-quantizes on deck A's beats; deck B's on deck
// B's. So in DJ mode there is no single song clock — each deck IS a clock, and this turns the deck's
// state into the SongClock shape the scheduler, note repeat and launch quantize already consume.
//
// ★ PUSHED, NEVER PULLED (§3.0; cd162078 is the anti-pattern — Gate/Noise/Mod pull tempo/grid from a
// mounted viz and run stale when it closes). The DECK calls deckClock() and hands the result to its
// consumers whenever its state changes: on a seek, a tempo or rate change, play/pause, and — because a
// tracked beatgrid FLEXES with the music — once per beat while playing. Between pushes the state
// extrapolates at the current local tempo, so its error is bounded by how much the tempo drifts within
// one beat.
//
// Bars come from the track: tick 0 is the DETECTED DOWNBEAT, so the clock's bar lines are the track's
// real bar lines and "launch on the next bar" means the next "1" of the music, not an arbitrary count.
//
// Pure. Grid times and the playhead are in TRACK seconds; `rate` is the deck's effective speed
// (1 = original tempo).

import { MAX_BPM, MIN_BPM, PPQ, type SongClockState, serverMsAtTick, tickAt } from "./songClock";

/** The parts of analysis/analyze.ts's Beatgrid this needs (structural, so no analysis import). */
export interface GridLike {
  bpm: number;
  firstBeat: number;
  interval: number;
  beats?: ArrayLike<number>;
  downbeat?: number;
  beatsPerBar?: number;
}

export interface DeckSnapshot {
  trackSec: number; // playhead, in track seconds
  rate: number; // effective playback speed (tempo fader x pitch-bend, etc.)
  playing: boolean;
}

/** Fractional beat index at track time t, and the local beat length (track seconds) around it. */
export function beatAt(g: GridLike, t: number): { beat: number; beatSec: number } {
  const b = g.beats;
  if (b && b.length >= 2) {
    // Binary search for the beat interval containing t; extrapolate past either end at the edge interval.
    let lo = 0;
    let hi = b.length - 1;
    if (t <= b[0]) {
      const d = b[1] - b[0];
      return { beat: (t - b[0]) / d, beatSec: d };
    }
    if (t >= b[hi]) {
      const d = b[hi] - b[hi - 1];
      return { beat: hi + (t - b[hi]) / d, beatSec: d };
    }
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (b[mid] <= t) lo = mid;
      else hi = mid;
    }
    const d = b[hi] - b[lo];
    return { beat: lo + (t - b[lo]) / d, beatSec: d };
  }
  return { beat: (t - g.firstBeat) / g.interval, beatSec: g.interval };
}

/**
 * The SongClock state for a deck right now. `nowServerMs` is the server time this snapshot is true
 * at (ClockSync.toServer(performance.now()), or performance.now() solo). Returns null when the grid
 * cannot define a tempo (no beat length, zero rate) — callers then run their pads unquantized.
 */
export function deckClock(g: GridLike, d: DeckSnapshot, nowServerMs: number): SongClockState | null {
  const { beat, beatSec } = beatAt(g, d.trackSec);
  if (!(beatSec > 0) || !(d.rate > 0) || !Number.isFinite(beat)) return null;
  // One grid beat is a quarter note: BPM counts quarters (the SongClock / MPC convention).
  const bpm = Math.min(MAX_BPM, Math.max(MIN_BPM, (60 * d.rate) / beatSec));
  const num = g.beatsPerBar && g.beatsPerBar >= 1 && g.beatsPerBar <= 16 ? Math.round(g.beatsPerBar) : 4;
  const downbeat = g.downbeat ?? 0;
  return {
    timeSig: { num, den: 4 },
    tempoMap: [{ bar: 0, bpm }],
    playing: d.playing,
    anchor: { serverMs: nowServerMs, tick: (beat - downbeat) * PPQ },
  };
}

/**
 * Did the deck's clock MOVE between two pushes, enough to re-plan? Compared by where each state puts
 * the music over the next `horizonMs` from `atMs` (now and at the horizon), in milliseconds. A new
 * snapshot every sync tick never extrapolates EXACTLY like the last one (position() is recomputed, the
 * phase-lock trims the rate in tiny steps), so exact equality would reset the scheduler — and cancel and
 * re-voice its queued hits — on nearly every tick. Under `tolMs` at both ends, the old plan stands.
 *
 * A seek, a loop wrap, a tempo move, play/stop, a new bar length or a new grid shows up as a move.
 */
export function clockMoved(prev: SongClockState | null, next: SongClockState | null, atMs: number, horizonMs = 250, tolMs = 1): boolean {
  if (!prev || !next) return prev !== next;
  if (prev.playing !== next.playing) return true;
  if (prev.timeSig.num !== next.timeSig.num || prev.timeSig.den !== next.timeSig.den) return true;
  // Stopped: nothing is scheduled off a stopped clock; only where it is parked matters.
  if (!next.playing) return Math.abs(prev.anchor.tick - next.anchor.tick) > 1e-6;
  for (const t of [atMs, atMs + horizonMs]) {
    // The same musical tick, read through each clock: how far apart in time do they put it?
    const tick = tickAt(next, t);
    const a = serverMsAtTick(prev, tick);
    const b = serverMsAtTick(next, tick);
    if (a === null || b === null || Math.abs(a - b) > tolMs) return true;
  }
  return false;
}
