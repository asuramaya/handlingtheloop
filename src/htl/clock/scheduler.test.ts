import { describe, expect, it } from "vitest";
import { LANE_LOOKAHEAD_MS, Scheduler, audibleCtxTime, planWindow, type ClockEvent } from "./scheduler";
import { PPQ, createSongClock, play, seek, setTempo, stop, type SongClockState } from "./songClock";

const T0 = 1_700_000_000_000;
const sixteenth = PPQ / 4;
const grid = (n: number, step = sixteenth): ClockEvent[] => Array.from({ length: n }, (_, i) => ({ id: `e${i}`, tick: i * step }));

/** A scheduler on a fake clock: no audio, no wall time. `advance` moves server time and wakes. */
function rig(opts: { events: ClockEvent[]; bpm?: number; lookaheadMs?: number }) {
  let now = T0;
  let state: SongClockState = play(createSongClock({ bpm: opts.bpm ?? 120 }), T0, 0);
  const fired: { id: string; serverMs: number; ctx: number }[] = [];
  const cancelled: string[] = [];
  const s = new Scheduler<ClockEvent>({
    nowServerMs: () => now,
    toCtxTime: (ms) => (ms - T0) / 1000, // context time 0 == T0, for readability
    state: () => state,
    events: () => opts.events,
    fire: (e, ctx, serverMs) => {
      fired.push({ id: e.id, serverMs, ctx });
      return () => cancelled.push(e.id);
    },
    lookaheadMs: opts.lookaheadMs,
    setInterval: () => 1,
    clearInterval: () => {},
  });
  return {
    s, fired, cancelled,
    get now() { return now; },
    setState: (f: (st: SongClockState) => SongClockState) => (state = f(state)),
    advance(ms: number, stepMs = 25) { for (let t = 0; t < ms; t += stepMs) { now += stepMs; s.wake(); } },
  };
}

describe("planWindow — pure", () => {
  it("returns events in the half-open window, in time order, and nothing for a stopped clock", () => {
    const c = play(createSongClock({ bpm: 120 }), T0, 0); // a 16th = 125 ms
    const ev = [{ id: "b", tick: sixteenth * 2 }, { id: "a", tick: 0 }, { id: "c", tick: sixteenth * 4 }];
    expect(planWindow(c, ev, T0, T0 + 500).map((p) => p.event.id)).toEqual(["a", "b"]); // 0, 250 in; 500 excluded
    expect(planWindow(c, ev, T0, T0 + 501).map((p) => [p.event.id, p.serverMs - T0])).toEqual([["a", 0], ["b", 250], ["c", 500]]);
    expect(planWindow(stop(c, T0), ev, T0, T0 + 10_000)).toEqual([]);
  });
});

describe("Scheduler — exactly once, on time", () => {
  it("fires every event exactly once even though consecutive windows overlap in wall time", () => {
    const r = rig({ events: grid(200) });
    r.s.start();
    r.advance(30_000);
    expect(r.fired.map((f) => f.id)).toEqual(grid(200).map((e) => e.id));
    expect(new Set(r.fired.map((f) => f.id)).size).toBe(200);
  });

  it("hands each event over ahead of its moment by at most the look-ahead, and never late under normal wakes", () => {
    const r = rig({ events: grid(100), lookaheadMs: LANE_LOOKAHEAD_MS });
    r.s.start();
    let maxLead = 0;
    const seen = new Set<string>();
    for (let i = 0; i < 600; i++) {
      r.advance(25);
      for (const f of r.fired) if (!seen.has(f.id)) { seen.add(f.id); maxLead = Math.max(maxLead, f.serverMs - r.now); expect(f.serverMs).toBeGreaterThanOrEqual(r.now - 25); }
    }
    expect(maxLead).toBeLessThanOrEqual(LANE_LOOKAHEAD_MS);
    expect(r.s.stats.late).toBe(0);
  });

  it("context time is the event's exact moment — the scheduler never rounds it to a wake", () => {
    const r = rig({ events: grid(8) });
    r.s.start();
    r.advance(2000);
    for (const f of r.fired) expect(f.ctx).toBeCloseTo((f.serverMs - T0) / 1000, 12);
    expect(r.fired.map((f) => f.serverMs - T0)).toEqual([0, 125, 250, 375, 500, 625, 750, 875]);
  });

  it("a stall longer than the look-ahead is COUNTED as late, not hidden (clocklab's failure mode)", () => {
    const r = rig({ events: grid(40), lookaheadMs: 100 });
    r.s.start();
    r.advance(200);
    r.advance(400, 400); // one 400 ms stall, far past a 100 ms look-ahead
    r.advance(2000);
    expect(r.s.stats.late).toBeGreaterThan(0);
    expect(r.s.stats.worstWakeGapMs).toBeGreaterThanOrEqual(400);
    expect(new Set(r.fired.map((f) => f.id)).size).toBe(r.fired.length); // still exactly once
  });

  it("the same stall is absorbed by the lane look-ahead — the measured reason for two tiers", () => {
    const r = rig({ events: grid(40), lookaheadMs: LANE_LOOKAHEAD_MS });
    r.s.start();
    r.advance(200);
    r.advance(400, 400);
    r.advance(2000);
    expect(r.s.stats.late).toBe(0);
  });
});

describe("Scheduler — the clock changes under it", () => {
  it("seek withdraws every voice due after the seek and re-plans from the new position", () => {
    const r = rig({ events: grid(64) });
    r.s.start();
    r.advance(500); // 1 s horizon: events up to ~1.5 s are pending
    const at = r.now;
    r.setState((st) => seek(st, at, 32 * sixteenth)); // jump to event e32
    r.s.reset(at);
    expect(r.cancelled.length).toBeGreaterThan(0);
    const mark = r.fired.length; // what fired BEFORE the reset was withdrawn; judge only what came after
    r.advance(200);
    const after = r.fired.slice(mark);
    expect(after[0].id).toBe("e32");
    expect(after[0].serverMs).toBe(at); // e32 is exactly "now" after the seek
  });

  it("stop() cancels everything still pending and plans nothing further", () => {
    const r = rig({ events: grid(64) });
    r.s.start();
    r.advance(300);
    const firedBefore = r.fired.length;
    r.setState((st) => stop(st, r.now));
    r.s.stop();
    r.s.wake();
    expect(r.cancelled.length).toBeGreaterThan(0);
    expect(r.fired.length).toBe(firedBefore);
  });

  it("a tempo change plus reset re-times what has not sounded yet", () => {
    const r = rig({ events: grid(64) });
    r.s.start();
    r.advance(500);
    const at = r.now;
    r.setState((st) => setTempo(st, 60, at)); // half speed: 16ths become 250 ms
    r.s.reset(at);
    const mark = r.fired.length;
    r.advance(3000);
    const later = r.fired.slice(mark).slice(0, 4).map((f) => f.serverMs);
    expect(later.length).toBe(4);
    for (let i = 1; i < later.length; i++) expect(later[i] - later[i - 1]).toBeCloseTo(250, 9);
  });

  it("without a reset, a stopped clock simply stops producing events (nothing is fired for a frozen transport)", () => {
    const r = rig({ events: grid(64) });
    r.s.start();
    r.advance(200);
    r.setState((st) => stop(st, r.now));
    const n = r.fired.length;
    r.advance(3000);
    expect(r.fired.length).toBe(n);
  });
});

describe("audibleCtxTime — server time to the moment a sample is HEARD", () => {
  it("maps through the output timestamp, so output latency is accounted for", () => {
    // The sample at context time 10.000 leaves the output at performance time 5040 ms.
    const ctx = { currentTime: 10.05, getOutputTimestamp: () => ({ contextTime: 10, performanceTime: 5040 }) };
    const toCtx = audibleCtxTime(ctx, (s) => s - 1_000_000); // server is 1,000,000 ms ahead of this page
    expect(toCtx(1_005_040)).toBeCloseTo(10, 12); // perf 5040 -> ctx 10
    expect(toCtx(1_005_540)).toBeCloseTo(10.5, 12); // half a second later
  });

  it("two devices with different output latency schedule the same server moment to be heard together", () => {
    // Device A: output 32 ms behind its render; device B: 40 ms. Same server moment S.
    const S = 2_000_000;
    const a = audibleCtxTime({ currentTime: 0, getOutputTimestamp: () => ({ contextTime: 100, performanceTime: 1_999_000 + 32 }) }, (s) => s);
    const b = audibleCtxTime({ currentTime: 0, getOutputTimestamp: () => ({ contextTime: 100, performanceTime: 1_999_000 + 40 }) }, (s) => s);
    // Each schedules S at the context time whose sample EXITS at S, so B renders it 8 ms earlier.
    expect((a(S) - b(S)) * 1000).toBeCloseTo(8, 9);
  });
});
