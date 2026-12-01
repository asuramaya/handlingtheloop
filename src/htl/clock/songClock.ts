// SONG CLOCK — musical time for the studio layer (docs/daw-layer.md §6 I3, §8 step 1).
//
// ★ THE TRANSPORT IS A FUNCTION, NOT A STREAM. Nothing here is told where the playhead is. Every
// device holds the same small state — a tempo map, a time signature, and ONE anchor ("tick T was
// true at server time S") — and computes the position itself from the shared room clock. So a lost
// packet cannot stall anyone, and two devices that agree on the state agree on the playhead to
// within their ClockSync error. This is the room's existing clock idea (src/htl/room/clockSync.ts:
// a tick says "the host was HERE at server time T") lifted from seconds to bars:beats:ticks.
//
// ★ PURE. No AudioContext, no performance.now(), no ClockSync import. Callers convert:
//     serverMs = clockSync.toServer(performance.now())
// and the scheduler converts the other way into AudioContext time. Keeping both conversions out of
// this file is what makes it exhaustively testable and identical on every device.
//
// ★ ABSOLUTE SETPOINTS ONLY (§6 I2). setTempo(bpm), never nudgeTempo(±); seek(tick), never
// skip(±). Every mutator returns a NEW state and takes the server time it applies at, so a replay
// of the same setpoints in the same order reproduces the same clock on any device.
//
// ★ TEMPO CHANGES ONLY ON BAR BOUNDARIES. Matches §6 I7 (edits apply on a bar boundary) and keeps
// the tick↔ms map piecewise-linear with breakpoints at bar starts — no mid-bar ramps in v1.
//
// Units: a TICK is 1/PPQ of a quarter note. BPM counts QUARTER notes per minute regardless of the
// time signature's denominator (the MPC's convention). Positions are 0-based internally; use
// formatBBT for the 1-based "1:1:000" display.

export const PPQ = 960;

export interface TimeSig {
  num: number; // beats per bar, 1..16
  den: 4 | 8 | 16 | 32; // the note value of one beat
}

/** A tempo that takes effect at the START of `bar` (0-based). The map must begin at bar 0. */
export interface TempoPoint {
  bar: number;
  bpm: number;
}

export interface SongClockState {
  readonly timeSig: TimeSig;
  readonly tempoMap: readonly TempoPoint[]; // sorted by bar, first entry at bar 0
  readonly playing: boolean;
  /** The one fact the transport rests on: `tick` was the position at server time `serverMs`. */
  readonly anchor: { readonly serverMs: number; readonly tick: number };
}

export interface BBT {
  bar: number; // 0-based
  beat: number; // 0-based, < timeSig.num
  tick: number; // 0-based, < ticksPerBeat; may be fractional when derived from a time
}

export const MIN_BPM = 20;
export const MAX_BPM = 400;

// ── validation ───────────────────────────────────────────────────────────────────────────────────

function checkTimeSig(ts: TimeSig): void {
  if (!Number.isInteger(ts.num) || ts.num < 1 || ts.num > 16) throw new RangeError(`time signature numerator ${ts.num} outside 1..16`);
  if (![4, 8, 16, 32].includes(ts.den)) throw new RangeError(`time signature denominator ${ts.den} not one of 4/8/16/32`);
}

function checkTempoMap(map: readonly TempoPoint[]): void {
  if (map.length === 0 || map[0].bar !== 0) throw new RangeError("tempo map must start at bar 0");
  for (let i = 0; i < map.length; i++) {
    const p = map[i];
    // Fractional bars are allowed: the tempo map of a looped arrangement changes where the brace wraps.
    if (!Number.isFinite(p.bar) || p.bar < 0) throw new RangeError(`tempo point bar ${p.bar} must be a non-negative number`);
    if (!(p.bpm >= MIN_BPM && p.bpm <= MAX_BPM)) throw new RangeError(`bpm ${p.bpm} outside ${MIN_BPM}..${MAX_BPM}`);
    if (i > 0 && p.bar <= map[i - 1].bar) throw new RangeError("tempo map bars must strictly increase");
  }
}

// ── grid arithmetic ──────────────────────────────────────────────────────────────────────────────

export const ticksPerBeat = (ts: TimeSig): number => (PPQ * 4) / ts.den;
export const ticksPerBar = (ts: TimeSig): number => ts.num * ticksPerBeat(ts);
// ★ MULTIPLY FIRST. 60000 / (120 * 960) is a repeating decimal; dividing by it turned 1000 ms into
// 1919.9999… ticks, and toBBT's floor then put an event that sits EXACTLY on a bar line one tick
// early, in the previous beat — a flam, from arithmetic. Written as products over a single division,
// integer tempos and integer ticks/ms stay exact well past 2^53.
const ticksToMs = (ticks: number, bpm: number): number => (ticks * 60000) / (bpm * PPQ);
const msToTicks = (ms: number, bpm: number): number => (ms * bpm * PPQ) / 60000;
// Applied ONLY where a continuous position becomes a discrete one (toBBT's floor); the continuous
// tick<->ms inverse stays unsnapped so it remains an exact inverse.
// Values this close to an integer tick ARE that integer. Sized to the real resolution floor, not
// picked: server time is epoch-ms (~1.7e12 in 2026), where a double resolves only ~0.24 µs, so any
// time that has round-tripped through server ms carries that much dust — up to ~0.0015 tick at the
// 400 BPM ceiling. The dust's SIGN is arbitrary, and a hair below a bar line floor()s into the
// previous beat. 0.01 tick is ~1.6 µs at 120 BPM and ~31 µs at the 20 BPM floor: at most ~1.5
// samples at 48 kHz at the slowest legal tempo, and inaudible everywhere.
const SNAP = 1e-2;
const snap = (x: number): number => {
  const r = Math.round(x);
  return Math.abs(x - r) < SNAP ? r : x;
};

/**
 * Musical milliseconds from tick 0 to `tick`, integrated through the tempo map. Independent of the
 * anchor — it is the song's own time axis, which is what makes tick→ms and ms→tick exact inverses.
 */
export function msAtTick(s: Pick<SongClockState, "timeSig" | "tempoMap">, tick: number): number {
  const tpb = ticksPerBar(s.timeSig);
  const map = s.tempoMap;
  let ms = 0;
  for (let i = 0; i < map.length; i++) {
    const start = map[i].bar * tpb;
    const end = i + 1 < map.length ? map[i + 1].bar * tpb : Infinity;
    if (tick <= start) break;
    ms += ticksToMs(Math.min(tick, end) - start, map[i].bpm);
  }
  // Ticks before 0 (a pre-roll) run at the first tempo.
  if (tick < 0) ms = ticksToMs(tick, map[0].bpm);
  return ms;
}

/** Inverse of msAtTick. */
export function tickAtMs(s: Pick<SongClockState, "timeSig" | "tempoMap">, ms: number): number {
  const map = s.tempoMap;
  if (ms < 0) return msToTicks(ms, map[0].bpm);
  const tpb = ticksPerBar(s.timeSig);
  let acc = 0;
  for (let i = 0; i < map.length; i++) {
    const start = map[i].bar * tpb;
    const end = i + 1 < map.length ? map[i + 1].bar * tpb : Infinity;
    const segMs = ticksToMs(end - start, map[i].bpm);
    if (ms <= acc + segMs) return start + msToTicks(ms - acc, map[i].bpm); // continuous: never snapped
    acc += segMs;
  }
  /* c8 ignore next */
  return Infinity; // unreachable: the last segment is unbounded
}

// ── reading the transport ────────────────────────────────────────────────────────────────────────

/** The position, in (possibly fractional) ticks, at server time `serverMs`. */
export function tickAt(s: SongClockState, serverMs: number): number {
  if (!s.playing) return s.anchor.tick;
  return tickAtMs(s, msAtTick(s, s.anchor.tick) + (serverMs - s.anchor.serverMs));
}

/**
 * The server time at which `tick` is (or was, or will be) reached, assuming the transport keeps
 * playing from its anchor. This is what a scheduler asks: "when does bar 9 happen?". Meaningless
 * while stopped, so it returns null rather than a number that looks plausible.
 */
export function serverMsAtTick(s: SongClockState, tick: number): number | null {
  if (!s.playing) return null;
  return s.anchor.serverMs + (msAtTick(s, tick) - msAtTick(s, s.anchor.tick));
}

export function toBBT(s: Pick<SongClockState, "timeSig">, tick: number): BBT {
  const tpb = ticksPerBeat(s.timeSig);
  const tpBar = ticksPerBar(s.timeSig);
  tick = snap(tick);
  const bar = Math.floor(tick / tpBar);
  const inBar = tick - bar * tpBar;
  const beat = Math.floor(inBar / tpb);
  return { bar, beat, tick: inBar - beat * tpb };
}

export function fromBBT(s: Pick<SongClockState, "timeSig">, p: BBT): number {
  return p.bar * ticksPerBar(s.timeSig) + p.beat * ticksPerBeat(s.timeSig) + p.tick;
}

/** positionAt / timeOf: the two inverse functions §8 step 1 asks for, in BBT form. */
export const positionAt = (s: SongClockState, serverMs: number): BBT => toBBT(s, tickAt(s, serverMs));
export const timeOf = (s: SongClockState, p: BBT): number | null => serverMsAtTick(s, fromBBT(s, p));

/** The 1-based display form, MPC-style: bar 0 beat 0 tick 0 → "1:1:000". */
export function formatBBT(p: BBT): string {
  return `${p.bar + 1}:${p.beat + 1}:${String(Math.floor(p.tick)).padStart(3, "0")}`;
}

/** The tempo in force at `tick`. */
export function bpmAt(s: Pick<SongClockState, "timeSig" | "tempoMap">, tick: number): number {
  const bar = Math.floor(tick / ticksPerBar(s.timeSig));
  let bpm = s.tempoMap[0].bpm;
  for (const p of s.tempoMap) if (p.bar <= bar) bpm = p.bpm;
  return bpm;
}

// ── setpoints: every mutator is absolute and returns a new state ─────────────────────────────────

export function createSongClock(opts: { bpm: number; timeSig?: TimeSig }): SongClockState {
  const timeSig = opts.timeSig ?? { num: 4, den: 4 };
  const tempoMap = [{ bar: 0, bpm: opts.bpm }];
  checkTimeSig(timeSig);
  checkTempoMap(tempoMap);
  return { timeSig, tempoMap, playing: false, anchor: { serverMs: 0, tick: 0 } };
}

/** Start playing at server time `serverMs`, from the current position or from `fromTick`. */
export function play(s: SongClockState, serverMs: number, fromTick?: number): SongClockState {
  const tick = fromTick ?? tickAt(s, serverMs);
  return { ...s, playing: true, anchor: { serverMs, tick } };
}

/** Stop at server time `serverMs`, freezing the position reached at that moment. */
export function stop(s: SongClockState, serverMs: number): SongClockState {
  return { ...s, playing: false, anchor: { serverMs, tick: tickAt(s, serverMs) } };
}

/** Jump to `tick` at server time `serverMs`, keeping the play state. */
export function seek(s: SongClockState, serverMs: number, tick: number): SongClockState {
  return { ...s, anchor: { serverMs, tick } };
}

/**
 * Replace the whole tempo map at server time `serverMs`. The position at that instant is preserved
 * (re-anchored), so a tempo change never makes the playhead jump.
 */
export function setTempoMap(s: SongClockState, tempoMap: readonly TempoPoint[], serverMs: number): SongClockState {
  checkTempoMap(tempoMap);
  const tick = tickAt(s, serverMs);
  return { ...s, tempoMap: tempoMap.map((p) => ({ ...p })), anchor: { serverMs, tick } };
}

/** One tempo for the whole song — the absolute setpoint. There is deliberately no nudge. */
export function setTempo(s: SongClockState, bpm: number, serverMs: number): SongClockState {
  return setTempoMap(s, [{ bar: 0, bpm }], serverMs);
}

/**
 * Change the time signature at server time `serverMs`. Bars are re-measured, so the position is
 * preserved in TICKS (musical time), and the tempo map's bar indices keep their meaning as bars.
 */
export function setTimeSig(s: SongClockState, timeSig: TimeSig, serverMs: number): SongClockState {
  checkTimeSig(timeSig);
  const tick = tickAt(s, serverMs);
  return { ...s, timeSig: { ...timeSig }, anchor: { serverMs, tick } };
}
