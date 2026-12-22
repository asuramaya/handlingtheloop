import { describe, expect, it } from "vitest";
import { deckClock } from "../clock/deckClock";
import { PadPerformer } from "./padPerformer";

const T0 = 1_700_000_000_000;

/** A performer on a fake clock: `advance` moves server time and wakes every scheduler via its interval. */
function rig(opts: { immediateFirstHit?: boolean } = {}) {
  let now = T0;
  const intervals = new Map<number, () => void>();
  let nextId = 1;
  const hits: { pad: number; at: number }[] = [];
  const cancelled: number[] = [];
  const p = new PadPerformer({
    nowServerMs: () => now,
    toCtxTime: (ms) => (ms - T0) / 1000, // ctx time 0 == T0
    playPad: (pad, ctxTime) => {
      const at = ctxTime === 0 ? now - T0 : ctxTime * 1000;
      hits.push({ pad, at });
      return () => cancelled.push(pad);
    },
    immediateFirstHit: opts.immediateFirstHit,
    setInterval: (fn) => { const id = nextId++; intervals.set(id, fn); return id; },
    clearInterval: (h) => intervals.delete(h as number),
  });
  return {
    p, hits, cancelled,
    get now() { return now; },
    advance(ms: number) { for (let t = 0; t < ms; t += 25) { now += 25; for (const fn of [...intervals.values()]) fn(); } },
  };
}
// Deck A: a 120 BPM grid starting at track 0, playhead on a downbeat. Deck B: same grid at 0.75x = 90 BPM.
const grid = { bpm: 120, firstBeat: 0, interval: 0.5 };
const deckA = (now: number) => deckClock(grid, { trackSec: 0, rate: 1, playing: true }, now);
// ★ Deck B sits somewhere ELSE in its track (beat 40), as two decks always do in a real mix. With both
// decks at tick 0 the ruling test could not tell whose ticks a pad used — a mutation that put every
// pad on deck A's clock passed it. Different playheads are what make the test discriminate.
const deckB = (now: number) => deckClock(grid, { trackSec: 20, rate: 0.75, playing: true }, now);

const gaps = (xs: number[]) => xs.slice(1).map((x, i) => Math.round((x - xs[i]) * 1000) / 1000);

describe("PadPerformer — held pads repeat on their own deck's grid", () => {
  it("1/16 repeat on a 120 BPM deck: a hit every 125 ms, on the grid", () => {
    const r = rig();
    r.p.setDeckClock("A", deckA(r.now));
    r.p.hold(9, "A", "1/16");
    r.advance(1000);
    const at = r.hits.filter((h) => h.pad === 9).map((h) => h.at);
    expect(at.slice(0, 8)).toEqual([0, 125, 250, 375, 500, 625, 750, 875]);
  });

  it("★ the ruling: a deck-B pad follows DECK B's tempo, not deck A's", () => {
    const r = rig();
    r.p.setDeckClock("A", deckA(r.now));
    r.p.setDeckClock("B", deckB(r.now));
    r.p.hold(9, "A", "1/16");
    r.p.hold(17, "B", "1/16");
    r.advance(1200);
    expect(new Set(gaps(r.hits.filter((h) => h.pad === 9).map((h) => h.at)))).toEqual(new Set([125]));
    expect(new Set(gaps(r.hits.filter((h) => h.pad === 17).map((h) => h.at)))).toEqual(new Set([166.667]));
  });

  it("swing inherits: at 75% the off-beat 16th sits 3/4 of the way through each pair", () => {
    const r = rig();
    r.p.setDeckClock("A", deckA(r.now));
    r.p.hold(9, "A", "1/16", 75);
    r.advance(600);
    expect(r.hits.map((h) => h.at).slice(0, 4)).toEqual([0, 187.5, 250, 437.5]);
  });

  it("release withdraws queued repeats that have not sounded and stops scheduling", () => {
    const r = rig();
    r.p.setDeckClock("A", deckA(r.now));
    r.p.hold(9, "A", "1/16");
    r.advance(300);
    r.p.release(9);
    expect(r.cancelled.length).toBeGreaterThan(0); // lookahead had already queued future hits
    const n = r.hits.length;
    r.advance(1000);
    expect(r.hits.length).toBe(n);
    expect(r.p.isHeld(9)).toBe(false);
  });

  it("a deck push (tempo change) re-times repeats from that moment", () => {
    const r = rig();
    r.p.setDeckClock("A", deckA(r.now));
    r.p.hold(9, "A", "1/16");
    r.advance(500);
    const pushAt = r.now;
    r.p.setDeckClock("A", deckClock(grid, { trackSec: 1, rate: 0.5, playing: true }, pushAt)); // now 60 BPM
    const mark = r.hits.length;
    r.advance(1500);
    expect(new Set(gaps(r.hits.slice(mark).map((h) => h.at)))).toEqual(new Set([250]));
  });

  it("a paused deck repeats nothing, and resumes on its next push", () => {
    const r = rig();
    r.p.setDeckClock("A", deckClock(grid, { trackSec: 0, rate: 1, playing: false }, r.now));
    r.p.hold(9, "A", "1/16");
    r.advance(1000);
    expect(r.hits).toEqual([]);
    r.p.setDeckClock("A", deckA(r.now));
    r.advance(300);
    expect(r.hits.length).toBeGreaterThan(0);
  });

  it("first-hit policy is one flag: immediateFirstHit sounds the press itself", () => {
    const r = rig({ immediateFirstHit: true });
    r.p.setDeckClock("A", deckClock(grid, { trackSec: 0.05, rate: 1, playing: true }, r.now)); // 50 ms past a beat
    r.p.hold(9, "A", "1/16");
    expect(r.hits[0]).toEqual({ pad: 9, at: 0 }); // immediate
    r.advance(200);
    expect(r.hits[1].at).toBeCloseTo(75, 6); // then the grid: next 16th is 75 ms away
  });
});

describe("two people repeating one pad", () => {
  it("each holds their own: both sound, and one letting go leaves the other", () => {
    const hits: string[] = [];
    let now = 0;
    let wake = () => {};
    const p = new PadPerformer({ nowServerMs: () => now, toCtxTime: (ms) => ms, playPad: (pad, at, _d, _r, who) => void hits.push(`${who}:${pad}@${at}`), setInterval: (f) => ((wake = f), 1), clearInterval: () => {}, lookaheadMs: 200 });
    p.setDeckClock("A", { timeSig: { num: 4, den: 4 }, tempoMap: [{ bar: 0, bpm: 120 }], playing: true, anchor: { serverMs: 0, tick: 0 } });
    p.hold(40, "A", "1/16");
    p.hold(40, "A", "1/16", 50, { record: false, who: 2 });
    now = 150;
    wake();
    expect(hits.some((h) => h.startsWith("0:40"))).toBe(true);
    expect(hits.some((h) => h.startsWith("2:40"))).toBe(true);
    p.release(40, 2);
    expect(p.isHeld(40)).toBe(true);
    p.releaseWho((w) => w === 0);
    expect(p.isHeld(40)).toBe(false);
  });
});
