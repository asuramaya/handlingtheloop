// TAKES — "loop the performance": record pad hits into a looping range (docs/daw-layer.md §3.1, stage 3).
//
// The MPC's recording model, taken exactly (manual pp.14, 20, 85):
//   REC      clears the loop's events and records the first pass;
//   ★ on the first wrap REC FLIPS TO OVERDUB by itself — one button, no mode confusion;
//   OVERDUB  layers onto what is there, never erasing;
//   ERASE    held while playing deletes a pad's events as the playhead crosses them;
//   UNDO     while recording erases everything from that take.
//
// ★ ABSOLUTE SETPOINTS WITH STABLE IDS (§6 I2). Each recorded event gets id `${author}:${n}`, so two
// devices recording into one loop never mint the same id, and a replayed log reproduces the take.
// State is a plain value and every transition returns a new one — this is a reducer, so the same
// sequence of inputs gives the same take on every device.
//
// Ticks here are LOOP-RELATIVE (0 ≤ tick < loop length). The caller converts the song clock's tick
// with toLoopTick(); quantization (TC) is applied to the RECORDED position only — the hit has already
// sounded, immediately, when the pad was struck.

import { quantizeTick, type TimingCorrect, TC_DEFAULT } from "../clock/timingCorrect";

export interface TakeEvent {
  readonly id: string;
  readonly pad: number;
  readonly tick: number; // loop-relative, quantized
  readonly velocity: number; // 0..127
  readonly take: number; // which take added it (for undo)
}

export type TakePhase = "idle" | "recording" | "overdub";

export interface TakeState {
  readonly loopTicks: number;
  readonly phase: TakePhase;
  readonly events: readonly TakeEvent[];
  readonly take: number; // current/last take number
  readonly seq: number; // per-author id counter
  readonly tc: TimingCorrect;
}

export function createTake(loopTicks: number, tc: TimingCorrect = TC_DEFAULT): TakeState {
  if (!(loopTicks > 0)) throw new RangeError("loop length must be positive");
  return { loopTicks, phase: "idle", events: [], take: 0, seq: 0, tc };
}

/** A song-clock tick folded into the loop [loopStartTick, loopStartTick + loopTicks). */
export function toLoopTick(tick: number, loopStartTick: number, loopTicks: number): number {
  return (((tick - loopStartTick) % loopTicks) + loopTicks) % loopTicks;
}

/** REC: clear the loop and start a fresh take. */
export function rec(s: TakeState): TakeState {
  return { ...s, phase: "recording", events: [], take: s.take + 1 };
}

/** OVERDUB: start a new take that layers onto everything already there. */
export function overdub(s: TakeState): TakeState {
  return { ...s, phase: "overdub", take: s.take + 1 };
}

export function stopRecording(s: TakeState): TakeState {
  return { ...s, phase: "idle" };
}

/** The playhead wrapped the loop. A REC take becomes an OVERDUB — the MPC's one-button behaviour. */
export function wrap(s: TakeState): TakeState {
  return s.phase === "recording" ? { ...s, phase: "overdub" } : s;
}

/** A pad was struck at loop tick `rawTick`. Recorded (quantized) only while recording or overdubbing. */
export function hit(s: TakeState, author: string, pad: number, rawTick: number, velocity = 100): TakeState {
  if (s.phase === "idle") return s;
  // Quantize, then fold back into the loop: a hit just before the loop end may quantize onto it,
  // which IS tick 0 of the next pass.
  const tick = toLoopTick(quantizeTick(rawTick, s.tc), 0, s.loopTicks);
  const ev: TakeEvent = { id: `${author}:${s.seq}`, pad, tick, velocity: Math.max(0, Math.min(127, Math.round(velocity))), take: s.take };
  return { ...s, seq: s.seq + 1, events: [...s.events, ev] };
}

/** ERASE held: delete `pad`'s events in [fromTick, toTick) — the span the playhead just crossed. */
export function erase(s: TakeState, pad: number, fromTick: number, toTick: number): TakeState {
  const inSpan = (t: number) => (fromTick <= toTick ? t >= fromTick && t < toTick : t >= fromTick || t < toTick); // wraps
  return { ...s, events: s.events.filter((e) => !(e.pad === pad && inSpan(e.tick))) };
}

/** UNDO during recording: remove everything the current take added. */
export function undoTake(s: TakeState): TakeState {
  return { ...s, events: s.events.filter((e) => e.take !== s.take) };
}

/** Events in loop order — what plays back. */
export function sorted(s: TakeState): TakeEvent[] {
  return [...s.events].sort((a, b) => a.tick - b.tick || a.pad - b.pad || (a.id < b.id ? -1 : 1));
}

/** Remove one event by id — a recorded hit that turned out never to sound (a withdrawn repeat). */
export function removeEvent(s: TakeState, id: string): TakeState {
  const events = s.events.filter((e) => e.id !== id);
  return events.length === s.events.length ? s : { ...s, events };
}

/** Insert an event verbatim (a REMOTE recording: already quantized, id minted by its author).
 *  Idempotent by id, so a redelivered message or a snapshot overlapping live ops cannot double it. */
export function insertEvent(s: TakeState, ev: Omit<TakeEvent, "take">): TakeState {
  if (s.events.some((e) => e.id === ev.id)) return s;
  const tick = toLoopTick(ev.tick, 0, s.loopTicks);
  return { ...s, events: [...s.events, { ...ev, tick, take: s.take }] };
}

/** Set the phase verbatim (a remote OVERDUB / punch-out). */
export function setPhase(s: TakeState, phase: TakePhase): TakeState {
  return s.phase === phase ? s : { ...s, phase };
}
