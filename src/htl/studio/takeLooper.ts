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
import { createTake, hit, insertEvent, overdub, rec, removeEvent, setPhase, sorted, stopRecording, type TakeState, undoTake, wrap } from "./take";
import { MAX_TAKE_EVENTS, packEvents, type TakeOp, type TakeSnapshot, unpackEvents } from "./takeWire";

/** How long a take op this board saw outranks a board snapshot (ms). A snapshot is at least one
 *  round trip old and the anchor republishes at most every 1.5 s, so 3 s covers the gap. */
export const TAKE_GRACE_MS = 3000;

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
  /** A LOCAL action produced an op for the room (takeWire.ts). Never called for applied remote ops. */
  onOp?: (op: TakeOp) => void;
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
  /** The track this take was played over (null = unknown). A different track drops it. */
  private vid: string | null = null;
  /** The track on the deck now: not `vid` while the take's own track is still loading. */
  private loadedVid: string | null = null;
  /** Ops this board saw recently (local or remote), by event id: a snapshot older than them must
   *  neither resurrect a deleted event nor drop a fresh one. */
  private readonly recent = new Map<string, { at: number; alive: boolean }>();
  /** When the loop's structure last changed (REC, CLEAR): a snapshot inside the grace is skipped. */
  private structuralAt = Number.NEGATIVE_INFINITY;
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
  /** The take holds MAX_TAKE_EVENTS: further hits are not recorded. */
  get full(): boolean {
    return (this.take?.events.length ?? 0) >= MAX_TAKE_EVENTS;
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
    this.structuralAt = this.d.nowMs();
    this.replan();
    this.ensureRunning();
    this.d.onOp?.({ t: "rec", startTick: this.range.startTick, loopTicks: this.range.loopTicks });
    return true;
  }

  /** OVERDUB: layer onto the loop that is there. No-op without a loop. */
  overdub(): void {
    if (!this.take) return;
    this.take = overdub(this.take);
    this.lastPass = Number.POSITIVE_INFINITY; // an overdub never auto-flips
    this.changed();
    this.d.onOp?.({ t: "mode", phase: "overdub" });
  }

  /** Punch out: stop recording, keep playing the loop. */
  stopRecording(): void {
    if (!this.take) return;
    this.take = stopRecording(this.take);
    this.changed();
    this.d.onOp?.({ t: "mode", phase: "idle" });
  }

  /** UNDO: remove everything the current (or last) take added. */
  undo(): void {
    if (!this.take) return;
    // Take numbers are per-device, so the room hears WHICH events went, not "undo take n".
    const before = this.take.events;
    this.take = undoTake(this.take);
    const kept = new Set(this.take.events.map((e) => e.id));
    const ids = before.filter((e) => !kept.has(e.id)).map((e) => e.id);
    this.mark(ids, false);
    this.replan();
    if (ids.length) this.d.onOp?.({ t: "del", ids });
  }

  /** Drop the loop entirely: silence, and REC starts a new one. */
  clear(): void {
    const had = this.range !== null;
    this.drop();
    if (had) this.d.onOp?.({ t: "clear" });
  }

  /**
   * The deck's track is now `vid`. A take belongs to the track it was played over, so a DIFFERENT
   * track drops it. No op: every board sees the same load. A snapshot that arrived just BEFORE this
   * board finished loading already named the track, so the load that follows keeps it.
   */
  setTrack(vid: string | null): void {
    const before = this.loadedVid;
    this.loadedVid = vid;
    if (vid === this.vid) return;
    // …through the deck's empty moment too: it is emptied, then filled, and a guest joining lost the host's
    // loop in between (2026-12-25).
    if (vid === null && this.range && this.vid !== null && this.vid !== before) return;
    const had = this.vid;
    this.vid = vid;
    if (had !== null && this.range) this.drop();
  }

  /** The loop as it was (the host's restore point), as an edit: here, then to the room. It plays; it does not
   *  go back to recording. Null = there was none. */
  putBack(was: TakeSnapshot | null): void {
    if (!was) return this.clear();
    const take: TakeSnapshot = { ...was, phase: "idle" };
    this.put(take);
    this.d.onOp?.({ t: "put", take });
  }

  private put(take: TakeSnapshot): void {
    const events = unpackEvents(take.events);
    this.mark(this.take?.events.map((e) => e.id) ?? [], false);
    this.mark(events.map((e) => e.id), true);
    this.vid = take.vid; // a board still loading that track keeps the loop when it lands (setTrack)
    this.range = { startTick: take.startTick, loopTicks: take.loopTicks };
    let t = setPhase(createTake(take.loopTicks), take.phase);
    for (const ev of events) t = insertEvent(t, ev);
    this.take = t;
    this.playFrom.clear();
    this.lastPass = Number.POSITIVE_INFINITY;
    this.structuralAt = this.d.nowMs(); // a snapshot already on its way is older than this
    this.replan();
    this.ensureRunning();
  }

  /** Drop the loop with no op — the deck loaded another track, so the take's ticks mean nothing now.
   *  Every board sees the same load and drops its own copy; nothing needs to cross. */
  drop(): void {
    this.structuralAt = this.d.nowMs();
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
    if (!take || !r || !clock?.playing || take.phase === "idle" || this.full) return null;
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
    this.mark([ev.id], true);
    this.replan();
    this.d.onOp?.({ t: "hit", ev: { id: ev.id, pad: ev.pad, tick: ev.tick, velocity: ev.velocity } });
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
    this.mark([id], false);
    this.replan();
    this.d.onOp?.({ t: "del", ids: [id] });
  }

  // ── the room ───────────────────────────────────────────────────────────────────────────────────

  /**
   * Apply an op from another board. Never emits. Idempotent (every op is a setpoint on ids), so a
   * redelivery, a replay or an overlap with a snapshot changes nothing.
   *
   * ★ A REMOTE HIT HAS ALREADY SOUNDED HERE TOO: its author's `sample` trigger (or this board's own
   * run of the held note repeat) played it a moment ago. So, as for a local strike, the occurrence
   * nearest NOW is skipped and playback starts on the next pass.
   */
  apply(op: TakeOp): void {
    switch (op.t) {
      case "rec": {
        this.range = { startTick: op.startTick, loopTicks: op.loopTicks };
        const base = this.take && this.take.loopTicks === op.loopTicks ? this.take : createTake(op.loopTicks);
        this.take = rec(base);
        this.playFrom.clear();
        this.structuralAt = this.d.nowMs();
        const now = this.nowTick();
        this.lastPass = now === null ? Number.NEGATIVE_INFINITY : this.passAt(now);
        this.replan();
        this.ensureRunning();
        return;
      }
      case "hit": {
        if (!this.take || !this.range) return;
        const next = insertEvent(this.take, op.ev);
        if (next === this.take) return;
        this.take = next;
        this.mark([op.ev.id], true);
        const now = this.nowTick();
        if (now !== null) {
          const r = this.range;
          const t = toLoop(op.ev.tick, r.loopTicks);
          const nearest = r.startTick + t + Math.round((now - r.startTick - t) / r.loopTicks) * r.loopTicks;
          this.playFrom.set(op.ev.id, nearest + 1);
        }
        this.replan();
        return;
      }
      case "del": {
        if (!this.take) return;
        let next = this.take;
        for (const id of op.ids) next = removeEvent(next, id);
        this.mark(op.ids, false);
        if (next === this.take) return;
        this.take = next;
        for (const id of op.ids) this.playFrom.delete(id);
        this.replan();
        return;
      }
      case "mode": {
        if (!this.take) return;
        this.take = setPhase(this.take, op.phase);
        if (op.phase === "overdub") this.lastPass = Number.POSITIVE_INFINITY;
        this.changed();
        return;
      }
      case "clear":
        this.drop();
        return;
      case "put":
        this.put(op.take);
        return;
    }
  }

  /** The whole take, for the board snapshot a late joiner applies. Null with no loop. */
  snapshot(vid: string): TakeSnapshot | null {
    if (!this.range || !this.take) return null;
    return {
      vid,
      startTick: this.range.startTick,
      loopTicks: this.range.loopTicks,
      phase: this.take.phase,
      events: packEvents(this.take.events),
    };
  }

  /**
   * Converge on a snapshot (a late join, or the anchor's periodic repair). Replaces the take with the
   * snapshot's, keeping the "already sounded" marks for events both sides have. `null` = the anchor
   * has no take on this deck. Never emits.
   */
  applySnapshot(snap: TakeSnapshot | null): void {
    const nowMs = this.d.nowMs();
    // A REC or CLEAR this board saw inside the grace is newer than any snapshot that can reach it.
    if (nowMs - this.structuralAt < TAKE_GRACE_MS) return;
    if (!snap) {
      if (this.range) this.drop();
      return;
    }
    this.vid = snap.vid;
    const same = this.range && this.range.startTick === snap.startTick && this.range.loopTicks === snap.loopTicks && this.take;
    if (!same) {
      this.range = { startTick: snap.startTick, loopTicks: snap.loopTicks };
      this.take = createTake(snap.loopTicks);
      this.playFrom.clear();
    }
    const current = this.take as TakeState;
    let t = setPhase({ ...current, events: [] }, snap.phase);
    this.prune(nowMs);
    // Snapshot events, minus any this board saw deleted inside the grace…
    for (const ev of unpackEvents(snap.events)) if (this.recent.get(ev.id)?.alive !== false) t = insertEvent(t, ev);
    // …plus any it saw ARRIVE inside the grace that the (older) snapshot does not have yet.
    for (const e of current.events) if (this.recent.get(e.id)?.alive === true) t = insertEvent(t, e);
    const ids = new Set(t.events.map((e) => e.id));
    for (const id of [...this.playFrom.keys()]) if (!ids.has(id)) this.playFrom.delete(id);
    this.take = t;
    const now = this.nowTick();
    this.lastPass = snap.phase === "recording" && now !== null ? this.passAt(now) : Number.POSITIVE_INFINITY;
    this.replan();
    this.ensureRunning();
  }

  /** Another board is put on (joining, leaving, a set opening): its loop whole, whatever this board just did.
   *  Emptying the board on the way in counted as a fresh CLEAR here, so the host's snapshot was refused for
   *  TAKE_GRACE_MS and a guest joined without the loop (seen 2026-12-25). */
  replaceSnapshot(snap: TakeSnapshot | null): void {
    this.structuralAt = Number.NEGATIVE_INFINITY;
    this.recent.clear();
    this.applySnapshot(snap);
    this.structuralAt = Number.NEGATIVE_INFINITY;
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

  private mark(ids: readonly string[], alive: boolean): void {
    const at = this.d.nowMs();
    for (const id of ids) this.recent.set(id, { at, alive });
  }

  private prune(nowMs: number): void {
    for (const [id, r] of this.recent) if (nowMs - r.at >= TAKE_GRACE_MS) this.recent.delete(id);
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

const toLoop = (tick: number, len: number) => ((tick % len) + len) % len;

const STOPPED: SongClockState = { timeSig: { num: 4, den: 4 }, tempoMap: [{ bar: 0, bpm: 120 }], playing: false, anchor: { serverMs: 0, tick: 0 } };
