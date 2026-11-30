import { describe, expect, it } from "vitest";
import { beatAt, clockMoved, deckClock, type GridLike } from "./deckClock";
import { launchTick, repeatTicks } from "./noteRepeat";
import { PPQ, bpmAt, positionAt, serverMsAtTick, tickAt } from "./songClock";

const NOW = 1_700_000_000_000;
const constant120: GridLike = { bpm: 120, firstBeat: 0.25, interval: 0.5 };
// A tracked grid that flexes: beats 0.5 s apart, then speeding up to 0.4 s apart from beat 8.
const flexBeats = Float32Array.from([...Array.from({ length: 8 }, (_, i) => 1 + i * 0.5), ...Array.from({ length: 8 }, (_, i) => 5 + i * 0.4)]);
const flexing: GridLike = { bpm: 125, firstBeat: 1, interval: 0.5, beats: flexBeats, downbeat: 0, beatsPerBar: 4 };

describe("beatAt — where in the track's beats the playhead is", () => {
  it("constant comb: firstBeat + k * interval", () => {
    expect(beatAt(constant120, 0.25)).toEqual({ beat: 0, beatSec: 0.5 });
    expect(beatAt(constant120, 1.5).beat).toBeCloseTo(2.5, 12);
  });
  it("tracked beats: interpolates inside the current interval and uses ITS length", () => {
    expect(beatAt(flexing, 1.25).beat).toBeCloseTo(0.5, 6);
    const fast = beatAt(flexing, 5.2);
    expect(fast.beat).toBeCloseTo(8.5, 5);
    expect(fast.beatSec).toBeCloseTo(0.4, 6);
  });
  it("extrapolates past either end at the edge interval", () => {
    expect(beatAt(flexing, 0.5).beat).toBeCloseTo(-1, 6);
    expect(beatAt(flexing, flexBeats[15] + 0.4).beat).toBeCloseTo(16, 5);
  });
});

describe("deckClock — pads anchor to their own deck's grid (operator ruling 3efa87e3)", () => {
  it("tempo is the deck's LOCAL tempo times its rate", () => {
    expect(bpmAt(deckClock(constant120, { trackSec: 1, rate: 1, playing: true }, NOW)!, 0)).toBeCloseTo(120, 9);
    expect(bpmAt(deckClock(constant120, { trackSec: 1, rate: 1.1, playing: true }, NOW)!, 0)).toBeCloseTo(132, 9);
    expect(bpmAt(deckClock(flexing, { trackSec: 5.2, rate: 1, playing: true }, NOW)!, 0)).toBeCloseTo(150, 4);
  });

  it("bar lines are the TRACK's bars: tick 0 is the detected downbeat, not the first beat", () => {
    const g: GridLike = { ...constant120, downbeat: 2, beatsPerBar: 4 }; // the "1" is the third beat
    const c = deckClock(g, { trackSec: 0.25 + 2 * 0.5, rate: 1, playing: true }, NOW)!; // playhead ON that downbeat
    expect(positionAt(c, NOW)).toEqual({ bar: 0, beat: 0, tick: 0 });
    const before = deckClock(g, { trackSec: 0.25, rate: 1, playing: true }, NOW)!;
    expect(tickAt(before, NOW)).toBe(-2 * PPQ); // two beats of pickup before bar 1
  });

  it("★ a repeat scheduled from the deck clock lands on the deck's NEXT REAL BEAT in wall time", () => {
    // Playhead 0.1 s into a beat of a 120 BPM track playing at 1.2x: the next beat is 0.4 s of track
    // away, i.e. 0.4 / 1.2 = 0.3333 s of wall time.
    const c = deckClock(constant120, { trackSec: 0.25 + 0.1, rate: 1.2, playing: true }, NOW)!;
    const nextBeatTick = Math.ceil(tickAt(c, NOW) / PPQ) * PPQ;
    // Within the epoch-ms double floor (~0.24 µs at 1.7e12; see songClock.ts SNAP) — far below a sample.
    expect(Math.abs(serverMsAtTick(c, nextBeatTick)! - NOW - (0.4 / 1.2) * 1000)).toBeLessThan(1e-3);
  });

  it("note repeat and launch quantize run on it unchanged — 1/16 repeats every quarter-beat of the DECK", () => {
    const c = deckClock(constant120, { trackSec: 0.25, rate: 1, playing: true }, NOW)!;
    const ticks = repeatTicks("1/16", 50, tickAt(c, NOW), tickAt(c, NOW) + PPQ);
    const gapsMs = ticks.slice(1).map((t, i) => serverMsAtTick(c, t)! - serverMsAtTick(c, ticks[i])!);
    for (const g of gapsMs) expect(g).toBeCloseTo(125, 6); // a 16th at 120 BPM
    // a loop pad pressed 20 ms after a bar line starts now, phase-aligned
    const l = launchTick(4 * PPQ + PPQ * (20 / 500), 4 * PPQ);
    expect(l.late).toBe(true);
  });

  it("a paused deck gives a frozen clock — nothing is scheduled while it is stopped", () => {
    const c = deckClock(constant120, { trackSec: 3, rate: 1, playing: false }, NOW)!;
    expect(tickAt(c, NOW + 10_000)).toBe(tickAt(c, NOW));
    expect(serverMsAtTick(c, 99 * PPQ)).toBeNull();
  });

  it("returns null when the deck cannot define a tempo, so pads fall back to unquantized", () => {
    expect(deckClock(constant120, { trackSec: 1, rate: 0, playing: true }, NOW)).toBeNull();
    expect(deckClock({ ...constant120, interval: 0 }, { trackSec: 1, rate: 1, playing: true }, NOW)).toBeNull();
  });

  it("extreme rates clamp to the clock's legal tempo range instead of throwing", () => {
    expect(bpmAt(deckClock(constant120, { trackSec: 1, rate: 50, playing: true }, NOW)!, 0)).toBe(400);
  });
});

describe("clockMoved — when a re-pushed deck clock is worth re-planning", () => {
  const at = (trackSec: number, rate = 1, playing = true, now = NOW) => deckClock(constant120, { trackSec, rate, playing }, now);

  it("the SAME music re-snapshotted one sync tick later is NOT a move", () => {
    // 80 ms later the playhead has advanced 80 ms: a new anchor, the same clock.
    expect(clockMoved(at(10), at(10.08, 1, true, NOW + 80), NOW + 80)).toBe(false);
  });
  it("a phase-lock trim's micro drift stays under tolerance (no cancel/re-voice every tick)", () => {
    expect(clockMoved(at(10), at(10.08 + 2e-7, 1 + 1e-6, true, NOW + 80), NOW + 80)).toBe(false);
  });
  it("a seek, a loop wrap or a tempo move IS a move", () => {
    expect(clockMoved(at(10), at(20, 1, true, NOW + 80), NOW + 80)).toBe(true); // seek
    expect(clockMoved(at(10), at(10.08 - 2, 1, true, NOW + 80), NOW + 80)).toBe(true); // loop wrap back 2 s
    expect(clockMoved(at(10), at(10.08, 1.02, true, NOW + 80), NOW + 80)).toBe(true); // +2% tempo
  });
  it("a small tempo move shows up over the horizon even when 'now' still matches", () => {
    // +0.08% is ~0.2 ms apart 250 ms out (under tolerance); +1% is ~2.5 ms (a move).
    expect(clockMoved(at(10), at(10.08, 1.0008, true, NOW + 80), NOW + 80)).toBe(false);
    expect(clockMoved(at(10), at(10.08, 1.01, true, NOW + 80), NOW + 80)).toBe(true);
  });
  it("play/stop and grid appearing/vanishing are moves; two stops at one spot are not", () => {
    expect(clockMoved(at(10), at(10, 1, false), NOW)).toBe(true);
    expect(clockMoved(null, at(10), NOW)).toBe(true);
    expect(clockMoved(at(10), null, NOW)).toBe(true);
    expect(clockMoved(null, null, NOW)).toBe(false);
    expect(clockMoved(at(10, 1, false), at(10, 1, false, NOW + 80), NOW + 80)).toBe(false);
    expect(clockMoved(at(10, 1, false), at(12, 1, false, NOW + 80), NOW + 80)).toBe(true);
  });
});
