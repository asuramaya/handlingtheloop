// TAKE LOOPER — "loop the performance": record pad hits into a looping range on a deck's own grid and
// play them back, MPC-style (docs/daw-layer.md §3.1, stage 3; ruling 3efa87e3 for whose grid).
//
// One per deck in DJ mode. It glues three tested pieces together without touching the engine:
//   take.ts       the recording model (REC → auto-OVERDUB on the first wrap, undo, stable ids),
//   noteRepeat.ts launchTick (a loop starts on the next bar line, or THIS one if pressed just after it),
//   scheduler.ts  a LANE-tier scheduler (1 s lookahead — the tier clocklab proved survives main-thread
//                 stalls) that voices the take's events as the deck's clock reaches them.
// Everything engine-side is injected (clock time, ctx mapping, the voice), so it runs in tests.
//
// ★ TICKS ARE THE DECK'S. The loop range is [startTick, startTick + loopTicks) in the deck clock's
// tick space (tick 0 = the track's detected downbeat), so the loop sits on the track's real bars and
// a seek moves the playback with the music, exactly like a deck loop would.
//
// ★ A STRUCK HIT HAS ALREADY SOUNDED. The pad played the instant it was hit (one-shots are immediate,
// §8 step 3); Timing Correct moves only the RECORDED copy. A hit quantized a little AHEAD of the strike
// lands inside the window the scheduler is about to plan, and would sound a second time a few ms later.
// So each recorded event remembers the occurrence nearest its strike, and playback starts AFTER it.
//
// ★ RE-PLAN ON CHANGE. The scheduler plans each moment exactly once. An edit (a new hit, an undo, a
// clear) or a pushed clock change calls reset(now), which withdraws the voices queued after now and
// plans them again from the new state. Voices already sounding are left alone.

import { type ClockEvent, LANE_LOOKAHEAD_MS, Scheduler, WAKE_MS } from "../clock/scheduler";
import { launchTick } from "../clock/noteRepeat";
import { type SongClockState, ticksPerBar, tickAt } from "../clock/songClock";
import { type TimingCorrect, TC_DEFAULT } from "../clock/timingCorrect";
import { createTake, hit, overdub, rec, removeEvent, sorted, stopRecording, type TakeState, undoTake, wrap } from "./take";

export interface TakeLooperDeps {
  /** Now, in the clock's time base (for a deck: audio-context ms — see Deck.padClock). */
  nowMs: () => number;
  toCtxTime: (ms: number) => number;
  /** Sound `pad` at ctx time `ctxTime`. Return a canceller (Sampler.play does). */
  playPad: (pad: number, ctxTime: number, velocity: number) => (() => void) | void;
  /** Who records — prefixes event ids so two devices never mint the same one (§6 I2). */
  author: string;
  /** Called whenever the looper's visible state changes (phase, a wrap, a clear) — for the UI. */
  onChange?: () => void;
  lookaheadMs?: number;
  wakeMs?: number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
}

export interface LoopRange {
  readonly startTick: number;
  readonly loopTicks: number;
}

export type LooperPhase = "empty" | "armed" | "recording" | "overdub" | "playing";

type PlayEvent = ClockEvent & { pad: number; velocity: number };

export class TakeLooper {
  private clock: SongClockState | null = null;
  private range: LoopRange | null = null;
  private take: TakeState | null = null;
  /** event id -> the first absolute tick it may PLAY at (its struck occurrence already sounded). */
  private readonly playFrom = new Map<string, number>();
  private lastPass = Number.NEGATIVE_INFINITY;
  private readonly scheduler: Scheduler<PlayEvent>;
  private readonly lookahead: number;

  constructor(private readonly d: TakeLooperDeps) {
    this.lookahead = d.lookaheadMs ?? LANE_LOOKAHEAD_MS;
    this.scheduler = new Scheduler<PlayEvent>({
      nowServerMs: d.nowMs,
      toCtxTime: d.toCtxTime,
      state: () => this.clock ?? STOPPED,
      events: () => this.planEvents(),
      fire: (e, ctxTime) => d.playPad(e.pad, ctxTime, e.velocity),
      lookaheadMs: this.lookahead,
      wakeMs: d.wakeMs ?? WAKE_MS,
      setInterval: d.setInterval,
      clearInterval: d.clearInterval,
    });
  }

  // ── state the UI reads ─────────────────────────────────────────────────────────────────────────

  get loop(): LoopRange | null {
    return this.range;
  }
  get events() {
    return this.take ? sorted(this.take) : [];
  }
  get phase(): LooperPhase {
    if (!this.range || !this.take) return "empty";
    if (this.take.phase === "idle") return "playing";
    const now = this.nowTick();
    if (now !== null && now < this.range.startTick) return "armed"; // waiting for the loop's first bar
    return this.take.phase === "recording" ? "recording" : "overdub";
  }
  /** Where in the loop the deck is, 0..1 (null with no loop or no clock) — for a progress ring. */
  get progress(): number | null {
    const now = this.nowTick();
    if (now === null || !this.range) return null;
    const into = now - this.range.startTick;
    return into < 0 ? 0 : (into % this.range.loopTicks) / this.range.loopTicks;
  }

  // ── pushed by the deck ─────────────────────────────────────────────────────────────────────────

  /** The deck's clock changed (seek, tempo, play/stop, a new beat length). Re-plan from now. */
  setClock(state: SongClockState | null): void {
    this.clock = state;
    this.replan();
  }

  // ── transport ──────────────────────────────────────────────────────────────────────────────────

  /**
   * REC. With no loop: lay a `bars`-long loop starting on the deck's next bar line (or the current
   * one, if pressed within the launch grace just after it) and record the first pass. With a loop:
   * clear it and record afresh. Returns false when the deck has no running clock to record against.
   */
  record(bars: number, tc: TimingCorrect = TC_DEFAULT): boolean {
    const clock = this.clock;
    const now = this.nowTick();
    if (!clock?.playing || now === null) return false;
    if (!this.range) {
      const bar = ticksPerBar(clock.timeSig);
      const loopTicks = Math.max(1, Math.round(bars)) * bar;
      this.range = { startTick: launchTick(now, bar).tick, loopTicks };
      this.take = createTake(loopTicks, tc);
    }
    this.take = rec(this.take as TakeState);
    this.playFrom.clear();
    this.lastPass = this.passAt(now);
    this.replan();
    this.ensureRunning();
    return true;
  }

  /** OVERDUB: layer onto the loop that is there. No-op without a loop. */
  overdub(): void {
    if (!this.take) return;
    this.take = overdub(this.take);
    this.lastPass = Number.POSITIVE_INFINITY; // an overdub never auto-flips
    this.changed();
  }

  /** Punch out: stop recording, keep playing the loop. */
  stopRecording(): void {
    if (!this.take) return;
    this.take = stopRecording(this.take);
    this.changed();
  }

  /** UNDO: remove everything the current (or last) take added. */
  undo(): void {
    if (!this.take) return;
    this.take = undoTake(this.take);
    this.replan();
  }

  /** Drop the loop entirely: silence, and REC starts a new one. */
  clear(): void {
    this.range = null;
    this.take = null;
    this.playFrom.clear();
    this.scheduler.stop();
    this.changed();
  }

  dispose(): void {
    this.scheduler.stop();
  }

  /**
   * A pad SOUNDED at `atMs` (default now) — a hand hit, or a note-repeat hit at its scheduled time.
   * Recorded (quantized by the take's Timing Correct) only while recording or overdubbing. Returns
   * the recorded event's id (for retract()), or null if nothing was recorded.
   */
  strike(pad: number, velocity = 100, atMs = this.d.nowMs()): string | null {
    const take = this.take;
    const r = this.range;
    const clock = this.clock;
    if (!take || !r || !clock?.playing || take.phase === "idle") return null;
    this.observeWrap();
    const struck = tickAt(clock, atMs);
    // A hit during the count-in to the loop's first bar is not part of the loop yet — except one
    // that Timing Correct pulls onto the downbeat itself, which is the loop's first event.
    const before = this.take as TakeState;
    const next = hit(before, this.d.author, pad, struck - r.startTick, velocity);
    if (next === before) return null;
    const ev = next.events[next.events.length - 1];
    if (struck < r.startTick && ev.tick !== 0) return null;
    this.take = next;
    // The occurrence of this event NEAREST the strike is the one that already sounded.
    const nearest = r.startTick + ev.tick + Math.round((struck - r.startTick - ev.tick) / r.loopTicks) * r.loopTicks;
    this.playFrom.set(ev.id, nearest + 1);
    this.replan();
    return ev.id;
  }

  /**
   * Un-record a hit that never sounded after all. A note-repeat hit is recorded when it is PLANNED
   * (up to the LIVE lookahead ahead of the sound); releasing the pad withdraws it before it plays,
   * and a take must not keep a hit nobody heard.
   */
  retract(id: string): void {
    if (!this.take) return;
    const next = removeEvent(this.take, id);
    if (next === this.take) return;
    this.take = next;
    this.playFrom.delete(id);
    this.replan();
  }

  // ── internals ──────────────────────────────────────────────────────────────────────────────────

  private nowTick(): number | null {
    return this.clock ? tickAt(this.clock, this.d.nowMs()) : null;
  }

  private passAt(tick: number): number {
    const r = this.range;
    return r ? Math.floor((tick - r.startTick) / r.loopTicks) : 0;
  }

  /** REC flips to OVERDUB on the loop's first wrap (take.ts `wrap`, the MPC's one-button model). */
  private observeWrap(): void {
    const now = this.nowTick();
    if (now === null || !this.take || !this.range) return;
    const pass = this.passAt(now);
    if (pass > this.lastPass && pass >= 1) {
      const before = this.take.phase;
      this.take = wrap(this.take);
      this.lastPass = pass;
      if (this.take.phase !== before) this.d.onChange?.();
    } else if (pass > this.lastPass) {
      this.lastPass = pass;
    }
  }

  /** The take's events unrolled into absolute deck ticks across the scheduler's horizon. */
  private planEvents(): PlayEvent[] {
    this.observeWrap();
    const clock = this.clock;
    const r = this.range;
    const take = this.take;
    if (!clock?.playing || !r || !take || take.events.length === 0) return [];
    const now = this.d.nowMs();
    const from = tickAt(clock, now);
    // A little past the scheduler's horizon so its half-open window is always covered.
    const to = tickAt(clock, now + this.lookahead + (this.d.wakeMs ?? WAKE_MS) * 2);
    const out: PlayEvent[] = [];
    const firstPass = Math.max(0, Math.floor((from - r.startTick) / r.loopTicks));
    const lastPass = Math.floor((to - r.startTick) / r.loopTicks);
    for (let p = firstPass; p <= lastPass; p++) {
      const base = r.startTick + p * r.loopTicks;
      for (const e of take.events) {
        const tick = base + e.tick;
        if (tick < from - 1 || tick >= to) continue;
        if (tick < (this.playFrom.get(e.id) ?? Number.NEGATIVE_INFINITY)) continue;
        out.push({ id: `take:${e.id}@${tick}`, tick, pad: e.pad, velocity: e.velocity });
      }
    }
    return out;
  }

  private replan(): void {
    this.scheduler.reset(this.d.nowMs());
    if (this.scheduler.running) this.scheduler.wake();
    this.changed();
  }

  private ensureRunning(): void {
    if (!this.scheduler.running) this.scheduler.start();
  }

  private changed(): void {
    this.d.onChange?.();
  }
}

const STOPPED: SongClockState = { timeSig: { num: 4, den: 4 }, tempoMap: [{ bar: 0, bpm: 120 }], playing: false, anchor: { serverMs: 0, tick: 0 } };
