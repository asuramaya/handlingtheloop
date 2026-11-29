import { describe, expect, it } from "vitest";
import {
  PPQ,
  bpmAt,
  createSongClock,
  formatBBT,
  fromBBT,
  msAtTick,
  play,
  positionAt,
  seek,
  serverMsAtTick,
  setTempo,
  setTempoMap,
  setTimeSig,
  stop,
  tickAt,
  tickAtMs,
  ticksPerBar,
  timeOf,
  toBBT,
  type SongClockState,
} from "./songClock";

const T0 = 1_700_000_000_000; // an arbitrary server epoch: nothing may assume 0
const playing = (bpm: number, extra?: Partial<SongClockState>): SongClockState => play({ ...createSongClock({ bpm }), ...extra }, T0, 0);

// A deterministic PRNG so property tests are reproducible.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

describe("SongClock — the grid itself", () => {
  it("a 4/4 bar at 120 BPM is exactly 2000 ms", () => {
    const c = playing(120);
    expect(serverMsAtTick(c, ticksPerBar(c.timeSig))! - T0).toBe(2000);
    expect(positionAt(c, T0 + 2000)).toEqual({ bar: 1, beat: 0, tick: 0 });
  });

  it("BPM counts quarter notes whatever the denominator: a 6/8 bar at 120 is 1500 ms", () => {
    const c = playing(120, { timeSig: { num: 6, den: 8 } });
    expect(serverMsAtTick(c, ticksPerBar(c.timeSig))! - T0).toBe(1500);
  });

  it("BBT round-trips through ticks and displays 1-based", () => {
    const c = createSongClock({ bpm: 120 });
    const p = { bar: 3, beat: 2, tick: 480 };
    expect(toBBT(c, fromBBT(c, p))).toEqual(p);
    expect(formatBBT({ bar: 0, beat: 0, tick: 0 })).toBe("1:1:000");
    expect(formatBBT(p)).toBe("4:3:480");
  });

  it("refuses an invalid time signature or tempo rather than producing a nonsense grid", () => {
    expect(() => createSongClock({ bpm: 120, timeSig: { num: 17, den: 4 } })).toThrow(RangeError);
    expect(() => createSongClock({ bpm: 120, timeSig: { num: 4, den: 3 as 4 } })).toThrow(RangeError);
    expect(() => createSongClock({ bpm: 0 })).toThrow(RangeError);
    const c = createSongClock({ bpm: 120 });
    expect(() => setTempoMap(c, [{ bar: 2, bpm: 120 }], T0)).toThrow(/bar 0/);
    expect(() => setTempoMap(c, [{ bar: 0, bpm: 120 }, { bar: 0, bpm: 90 }], T0)).toThrow(/increase/);
  });
});

describe("SongClock — the transport is a function of server time", () => {
  it("is frozen while stopped, and serverMsAtTick refuses to invent a time", () => {
    const c = createSongClock({ bpm: 120 });
    expect(tickAt(c, T0)).toBe(0);
    expect(tickAt(c, T0 + 99_999)).toBe(0);
    expect(serverMsAtTick(c, 960)).toBeNull();
    expect(timeOf(c, { bar: 1, beat: 0, tick: 0 })).toBeNull();
  });

  it("stop() freezes the position reached at that instant; play() resumes from it", () => {
    let c = playing(120);
    c = stop(c, T0 + 1000); // half a bar in
    expect(tickAt(c, T0 + 50_000)).toBe(2 * PPQ);
    c = play(c, T0 + 60_000);
    expect(tickAt(c, T0 + 60_500)).toBe(3 * PPQ);
  });

  it("seek() is an absolute setpoint and keeps the play state", () => {
    const c = seek(playing(120), T0 + 123, 8 * PPQ);
    expect(c.playing).toBe(true);
    expect(tickAt(c, T0 + 123)).toBe(8 * PPQ);
    expect(tickAt(c, T0 + 623)).toBe(9 * PPQ);
  });

  it("is monotonic in server time while playing, across tempo changes", () => {
    const c = setTempoMap(playing(120), [{ bar: 0, bpm: 120 }, { bar: 2, bpm: 87 }, { bar: 5, bpm: 174 }, { bar: 9, bpm: 60 }], T0);
    let prev = -Infinity;
    for (let ms = 0; ms <= 60_000; ms += 7) {
      const t = tickAt(c, T0 + ms);
      expect(t).toBeGreaterThanOrEqual(prev);
      prev = t;
    }
  });

  it("two devices holding the same state agree exactly — nobody is told the playhead", () => {
    const a = setTempo(playing(98), 131, T0 + 4321);
    const b: SongClockState = JSON.parse(JSON.stringify(a)); // what crosses the wire
    for (const ms of [0, 1, 4321, 10_000, 600_000]) expect(tickAt(b, T0 + ms)).toBe(tickAt(a, T0 + ms));
  });
});

describe("SongClock — inverse functions and drift (the §8 step 1 acceptance)", () => {
  it("positionAt/timeOf invert each other across tempo changes, to the stated floors (property, 2000 cases)", () => {
    const r = rng(7);
    for (let n = 0; n < 2000; n++) {
      const pts = [{ bar: 0, bpm: 40 + r() * 200 }];
      let bar = 0;
      for (let k = 0; k < 4; k++) pts.push({ bar: (bar += 1 + Math.floor(r() * 8)), bpm: 40 + r() * 200 });
      const ts = [{ num: 4, den: 4 }, { num: 3, den: 4 }, { num: 7, den: 8 }, { num: 5, den: 16 }][Math.floor(r() * 4)] as SongClockState["timeSig"];
      const c = setTempoMap(play(createSongClock({ bpm: 120, timeSig: ts }), T0, Math.floor(r() * 50_000)), pts, T0 + r() * 1000);
      const t = T0 + 1000 + r() * 600_000;
      // Continuous form: exact up to the epoch-ms double resolution (~0.24 µs at 1.7e12).
      expect(Math.abs(serverMsAtTick(c, tickAt(c, t))! - t)).toBeLessThan(1e-3);
      // BBT form: quantized by toBBT's 0.01-tick snap, so within ~31 µs at the slowest tempo.
      expect(Math.abs(timeOf(c, positionAt(c, t))! - t)).toBeLessThan(0.05);
    }
  });

  it("msAtTick and tickAtMs are exact inverses, including before tick 0 (pre-roll)", () => {
    const c = setTempoMap(createSongClock({ bpm: 120 }), [{ bar: 0, bpm: 120 }, { bar: 3, bpm: 90 }], 0);
    for (const tick of [-1920, -1, 0, 1, 959, 11_520, 11_521, 50_000.5]) expect(tickAtMs(c, msAtTick(c, tick))).toBeCloseTo(tick, 9);
  });

  it("zero accumulated drift: 10,000 re-anchors over ten minutes land where one anchor does", () => {
    const one = playing(123);
    let many = playing(123);
    for (let i = 1; i <= 10_000; i++) many = setTempo(many, 123, T0 + i * 60); // re-anchor every 60 ms
    const end = T0 + 600_000;
    expect(tickAt(many, end)).toBeCloseTo(tickAt(one, end), 6);
    // and the absolute number is right: 123 BPM for 10 minutes = 1230 quarters
    expect(tickAt(one, end)).toBeCloseTo(1230 * PPQ, 6);
  });

  it("a tempo change never makes the playhead jump", () => {
    const c = playing(120);
    const at = T0 + 3333;
    const before = tickAt(c, at);
    expect(tickAt(setTempo(c, 77, at), at)).toBeCloseTo(before, 9);
    expect(tickAt(setTempoMap(c, [{ bar: 0, bpm: 200 }, { bar: 1, bpm: 50 }], at), at)).toBeCloseTo(before, 9);
  });

  it("a time-signature change preserves musical position in ticks", () => {
    const c = playing(120);
    const at = T0 + 5000;
    const before = tickAt(c, at);
    const d = setTimeSig(c, { num: 7, den: 8 }, at);
    expect(tickAt(d, at)).toBeCloseTo(before, 9);
    expect(ticksPerBar(d.timeSig)).toBe(7 * 480);
  });

  it("tempo changes take effect at the start of their bar", () => {
    const c = setTempoMap(playing(120), [{ bar: 0, bpm: 120 }, { bar: 2, bpm: 60 }], T0);
    expect(bpmAt(c, 2 * ticksPerBar(c.timeSig) - 1)).toBe(120);
    expect(bpmAt(c, 2 * ticksPerBar(c.timeSig))).toBe(60);
    // two bars at 120 = 4000 ms, then a bar at 60 = 4000 ms
    expect(serverMsAtTick(c, 3 * ticksPerBar(c.timeSig))! - T0).toBeCloseTo(8000, 9);
  });

  it("an event exactly on a bar line lands IN that bar, not one tick early (no arithmetic flam)", () => {
    // Regression: 60000/(bpm*PPQ) is a repeating decimal, and dividing by it once put 1000 ms at
    // 1919.9999 ticks — floor()ed into the previous beat. Checked at the operator's own board tempos
    // (Terra Beppin 111.1, Hard Cocktail 79.9) plus integer and awkward ones.
    for (const bpm of [120, 111.1, 79.9, 174, 87.33, 133]) {
      const c = playing(bpm);
      for (let bar = 1; bar <= 64; bar++) {
        const at = serverMsAtTick(c, bar * ticksPerBar(c.timeSig))!;
        expect(positionAt(c, at)).toEqual({ bar, beat: 0, tick: 0 });
      }
    }
  });

  it("setpoints are pure: the input state is never mutated", () => {
    const c = playing(120);
    const snap = JSON.stringify(c);
    setTempo(c, 90, T0 + 1);
    setTempoMap(c, [{ bar: 0, bpm: 100 }], T0 + 1);
    setTimeSig(c, { num: 3, den: 4 }, T0 + 1);
    seek(c, T0 + 1, 99);
    stop(c, T0 + 1);
    play(c, T0 + 1, 5);
    expect(JSON.stringify(c)).toBe(snap);
  });
});
