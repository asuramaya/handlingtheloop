// SCHEDULER — turns song-clock events into exact AudioContext start times (docs/daw-layer.md §8 step 2).
//
// ★ MEASURED, NOT ASSUMED (scripts/clocklab, §8 step 0 result). A main-thread lookahead loop is
// frame-exact under htl-like load PROVIDED the look-ahead exceeds the longest main-thread stall:
// with 40-120 ms stalls, a 100 ms look-ahead produced up to 41 late events a minute; 500 ms and
// 1000 ms produced none. So there is no worklet scheduler — and there are TWO TIERS:
//   LANE_LOOKAHEAD_MS — arranged material, known in advance. Free to schedule ~1 s ahead, because
//     edits apply on a bar boundary (§6 I7): an edit takes the first bar line BEYOND the horizon.
//   LIVE_LOOKAHEAD_MS — quantized live input (a pad hit landing on the next 16th). Must be short or
//     the instrument feels late; a stall at the instant of a tap delays that hit, by nature.
//
// ★ ENGINE-OWNED, NEVER RENDER-OWNED (§3.0). This class runs on its own timer. Nothing here reads a
// React component, and nothing PULLS tempo or grid from a mounted view — that is exactly the
// defect in cd162078 (Gate/Noise/Mod run on stale tempo/grid when their panel is closed).
//
// ★ AUDIBLE TIME, NOT RENDER TIME. Server ms -> context time goes through
// AudioContext.getOutputTimestamp(), which pairs a context time with the performance.now() at which
// that sample LEAVES THE OUTPUT. Two devices with different output latency (clocklab saw 32 vs 40 ms
// on one machine) therefore agree on when an event is HEARD, which is what "in time together" means.
//
// The planning core (planWindow) is pure. The driver injects every clock and timer, so its tests run
// with no audio and no wall time.

import { type SongClockState, serverMsAtTick } from "./songClock";

export const LANE_LOOKAHEAD_MS = 1000;
export const LIVE_LOOKAHEAD_MS = 100;
export const WAKE_MS = 25;

/** Something placed on the song grid. `id` must be stable: it is how an event is scheduled exactly once. */
export interface ClockEvent {
  readonly id: string;
  readonly tick: number;
}

export interface Planned<E extends ClockEvent> {
  readonly event: E;
  readonly serverMs: number;
}

/**
 * The events whose server time falls in the half-open window [fromMs, toMs), in time order.
 * Pure. `events` need not be sorted. A stopped clock plans nothing (it has no future).
 */
export function planWindow<E extends ClockEvent>(state: SongClockState, events: readonly E[], fromMs: number, toMs: number): Planned<E>[] {
  if (!state.playing || toMs <= fromMs) return [];
  const out: Planned<E>[] = [];
  for (const event of events) {
    const serverMs = serverMsAtTick(state, event.tick);
    if (serverMs !== null && serverMs >= fromMs && serverMs < toMs) out.push({ event, serverMs });
  }
  out.sort((a, b) => a.serverMs - b.serverMs || (a.event.id < b.event.id ? -1 : a.event.id > b.event.id ? 1 : 0));
  return out;
}

/** What the consumer does with a planned event. Return a canceller if the voice can be withdrawn. */
export type Fire<E extends ClockEvent> = (event: E, ctxTime: number, serverMs: number) => (() => void) | void;

export interface SchedulerDeps<E extends ClockEvent> {
  /** Current server time, ms (ClockSync.toServer(performance.now()), or performance.now() solo). */
  nowServerMs: () => number;
  /** Server ms -> AudioContext time at which that moment is AUDIBLE. See audibleCtxTime(). */
  toCtxTime: (serverMs: number) => number;
  /** The clock and events, read fresh on every wake — the scheduler never caches them. */
  state: () => SongClockState;
  events: () => readonly E[];
  fire: Fire<E>;
  lookaheadMs?: number;
  wakeMs?: number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
}

export interface SchedulerStats {
  wakes: number;
  fired: number;
  /** Events handed to the audio thread after their moment had already passed. Should stay 0. */
  late: number;
  worstWakeGapMs: number;
}

export class Scheduler<E extends ClockEvent> {
  private readonly d: Required<Omit<SchedulerDeps<E>, "setInterval" | "clearInterval">> & Pick<SchedulerDeps<E>, "setInterval" | "clearInterval">;
  private handle: unknown = null;
  /** Everything before this server time has been planned. Advances monotonically between resets. */
  private plannedUntil: number | null = null;
  private readonly pending = new Map<string, { serverMs: number; cancel?: () => void }>();
  private lastWake: number | null = null;
  readonly stats: SchedulerStats = { wakes: 0, fired: 0, late: 0, worstWakeGapMs: 0 };

  constructor(deps: SchedulerDeps<E>) {
    // ★ `?? default`, not `{default, ...deps}`: a spread lets an EXPLICITLY undefined lookaheadMs
    // overwrite the default, the horizon becomes now + undefined = NaN, every comparison with NaN is
    // false, and the scheduler silently plans nothing at all. The tests caught exactly that.
    this.d = { ...deps, lookaheadMs: deps.lookaheadMs ?? LANE_LOOKAHEAD_MS, wakeMs: deps.wakeMs ?? WAKE_MS };
    if (!(this.d.lookaheadMs > 0) || !(this.d.wakeMs > 0)) throw new RangeError("lookaheadMs and wakeMs must be positive numbers");
  }

  get running(): boolean {
    return this.handle !== null;
  }

  start(): void {
    if (this.handle !== null) return;
    const si = this.d.setInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms));
    this.handle = si(() => this.wake(), this.d.wakeMs);
    this.wake();
  }

  stop(): void {
    if (this.handle === null) return;
    (this.d.clearInterval ?? ((h) => globalThis.clearInterval(h as ReturnType<typeof setInterval>)))(this.handle);
    this.handle = null;
    this.reset(this.d.nowServerMs());
  }

  /**
   * The clock or the event list changed in a way that invalidates what is already scheduled (seek,
   * stop, a tempo change, an edit that must land sooner than the horizon). Withdraw every voice due
   * after `atServerMs` and re-plan from there on the next wake. Edits that respect §6 I7 (applied on
   * a bar beyond the horizon) never need this.
   */
  reset(atServerMs: number): void {
    for (const [id, p] of this.pending) {
      if (p.serverMs >= atServerMs) {
        p.cancel?.();
        this.pending.delete(id);
      }
    }
    this.plannedUntil = atServerMs;
  }

  /** One scheduling pass. Public so a host can run it on demand (and tests can drive it). */
  wake(): void {
    const now = this.d.nowServerMs();
    this.stats.wakes++;
    if (this.lastWake !== null) this.stats.worstWakeGapMs = Math.max(this.stats.worstWakeGapMs, now - this.lastWake);
    this.lastWake = now;

    // Forget voices that have already sounded.
    for (const [id, p] of this.pending) if (p.serverMs < now) this.pending.delete(id);

    const from = this.plannedUntil ?? now;
    const to = now + this.d.lookaheadMs;
    if (to <= from) return;
    for (const { event, serverMs } of planWindow(this.d.state(), this.d.events(), from, to)) {
      if (this.pending.has(event.id)) continue; // already handed over — schedule exactly once
      if (serverMs < now) this.stats.late++;
      const cancel = this.d.fire(event, this.d.toCtxTime(serverMs), serverMs);
      this.pending.set(event.id, { serverMs, cancel: cancel || undefined });
      this.stats.fired++;
    }
    this.plannedUntil = to;
  }
}

/**
 * The server-ms -> context-time map, through the OUTPUT timestamp so that devices agree on when an
 * event is HEARD. `serverToPerf` converts server ms to this page's performance.now() timebase — with
 * a ClockSync that is `(s) => s - (clockSync.offset() ?? 0)`; solo, it is the identity.
 */
export function audibleCtxTime(
  ctx: Pick<AudioContext, "getOutputTimestamp" | "currentTime">,
  serverToPerf: (serverMs: number) => number,
): (serverMs: number) => number {
  return (serverMs) => {
    const ts = ctx.getOutputTimestamp();
    // Before the first render quantum some engines report zeros; fall back to "now" semantics.
    if (!ts.contextTime || !ts.performanceTime) return ctx.currentTime + Math.max(0, (serverToPerf(serverMs) - performanceNow()) / 1000);
    return ts.contextTime + (serverToPerf(serverMs) - ts.performanceTime) / 1000;
  };
}

const performanceNow = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());
