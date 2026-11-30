// WHERE A SYNCED DECK SHOULD START, so it starts IN PHASE.
//
// Operator, 2026-11-03: "i did notice sync problems when using sync/master". SYNC aligned the pair's
// phase exactly once, on engage. Anything after that left the phase to the phase-lock loop, which is
// gentle by design (~8 s time constant, eleven seconds to clear a quarter beat, decision bb250621):
//   • engage SYNC with the follower paused at its cue → the master keeps playing, so when you press
//     play the follower starts some random fraction of a beat off and flams for seconds;
//   • a hot cue / cue jump / seek while synced → same, from wherever it landed;
//   • the master started while the follower is already playing → the pair starts out of phase.
// A CDJ starts a synced deck in phase. This is that: when a deck in a SYNC pair STARTS (play) or
// JUMPS while playing, and the other deck is playing, move the start to the nearest point that is in
// phase with the other deck. The move is at most half a beat, it happens at the start or the jump
// itself (so there is nothing to hear being corrected), and the phase-lock loop then only has to
// hold a pair that is already locked, which is what it is good at.
import { barAnchor, barPhase, beatPhase, commonPhaseError, type Beatgrid } from "../analysis/analyze";

export interface AlignSide {
  grid: Beatgrid;
  pos: number; // seconds into the track
  rate: number; // effective playback rate (tempo × trim)
}

/** The position nearest `self.pos` whose beat phase matches `other`'s right now. `fold` handling
 *  (a half/double-time pair) is commonPhaseError's: the phase is compared at the audible beat.
 *  Never moves more than half a beat; returns `self.pos` unchanged when the grids are unusable. */
export function phaseAlignedStart(self: AlignSide, other: AlignSide): number {
  const sg = self.grid;
  const og = other.grid;
  if (!(sg.interval > 0) || !(og.interval > 0) || !(sg.bpm > 0) || !(og.bpm > 0)) return self.pos;
  const fold = other.rate > 0 ? (self.rate * sg.bpm) / (other.rate * og.bpm) : null;
  const ratio = fold != null && fold > 0 ? Math.pow(2, Math.round(Math.log2(fold))) : 1;
  // The audible beat on SELF's side, in self's track seconds (commonPhaseError lifts the coarser grid).
  const scaleSelf = ratio < 1 ? Math.min(8, Math.round(1 / ratio)) : 1;
  const audibleInterval = sg.interval / scaleSelf;
  const target = beatPhase(og, other.pos);
  let pos = self.pos;
  // Two passes: the first uses the average interval; the second corrects for a dynamic grid's local
  // spacing at the new spot. Each is a small move; the sum stays within half a beat.
  for (let i = 0; i < 2; i++) {
    const err = commonPhaseError(beatPhase(sg, pos), target, fold);
    if (Math.abs(err) < 1e-4) break;
    pos -= err * audibleInterval;
  }
  if (Math.abs(pos - self.pos) > audibleInterval * 0.6) {
    // a grid oddity pushed it further than the nearest in-phase point can be: do not move at all
    return self.pos;
  }
  // ★ The nearest in-phase point can lie BEFORE the top of the track (a deck parked at 0, ahead of
  // its first beat). Clamping it to 0 started the deck off the beat, which is exactly what this
  // function exists to prevent (measured: every first play from the top landed off). The next one
  // forward is just as in phase; take that.
  while (pos < 0) pos += audibleInterval;
  return pos;
}

/** ★ A CUED DECK STARTS ON THE MASTER'S BAR, NOT JUST ITS BEAT (operator, 2026-11-18: "sync is
 *  misaligned, from the start they are off"). Pressing SYNC on a stopped follower already lines its
 *  BAR up with the master's (AudioEngine.alignSlave: "the two 1s land together"). But the master keeps
 *  playing until PLAY is pressed, and play() then fixed only the BEAT phase: a 2-second wait at 95 BPM
 *  is 3.2 beats, so the follower came in a beat or more into the master's bar. Measured with
 *  scripts/synclab/earlab on a twin pair (MF DOOM against itself resampled): the music on the two
 *  decks a whole beat apart, every window, though every kick sat on a grid line. So a deck STARTING
 *  (not one already playing, whose jump must stay small and in time) lands where its bar phase meets
 *  the master's: the nearest such point, at most half a bar away, before anything is heard.
 *  Same-octave pairs with a downbeat on both grids only; anything else returns null and the caller
 *  keeps the beat-level answer. */
export function barAlignedStart(self: AlignSide, other: AlignSide): number | null {
  const sg = self.grid;
  const og = other.grid;
  if (sg.downbeat == null || og.downbeat == null || !(other.rate > 0) || !(sg.bpm > 0) || !(og.bpm > 0)) return null;
  const fold = (self.rate * sg.bpm) / (other.rate * og.bpm);
  if (Math.abs(Math.log2(fold)) > 0.5) return null; // half/double time: bars are not comparable this way
  const target = barPhase(og, other.pos);
  const bar = barAnchor(sg, self.pos);
  if (!(bar.length > 0)) return null;
  let pos = bar.start + target * bar.length;
  if (pos - self.pos > bar.length / 2) pos -= bar.length;
  else if (self.pos - pos > bar.length / 2) pos += bar.length;
  while (pos < 0) pos += bar.length;
  // the bar is placed; the beat inside it is refined on the local beat (dynamic grids)
  return phaseAlignedStart({ ...self, pos }, other);
}
