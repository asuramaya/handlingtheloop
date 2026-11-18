import { describe, expect, it } from "vitest";
import { applyIntent, carried } from "./applyIntent";
import { Session } from "./roomSim";

// A landed position (seek, play-from, hot-cue jump, loop snap-back) reaches the receiver one network
// delay after the sender did it; a playing receiver must land where the sender is NOW.
describe("carried (session sync audit: intents stamped with the room clock)", () => {
  it("carries a playing position forward by the transit time at the deck's rate", () => {
    expect(carried(10, 0.075, 1, null)).toBeCloseTo(10.075, 6);
    expect(carried(10, 0.1, 1.02, null)).toBeCloseTo(10.102, 6);
  });
  it("does nothing without a transit time", () => {
    expect(carried(10, 0, 1, null)).toBe(10);
    expect(carried(10, -0.2, 1, null)).toBe(10);
  });
  it("folds back inside an active loop the position sits in", () => {
    // 0.5 s loop from 20; landed at 20.45, 0.1 s later the sender is 0.05 s past the wrap
    expect(carried(20.45, 0.1, 1, { active: true, start: 20, end: 20.5 })).toBeCloseTo(20.05, 6);
  });
  it("does not fold a position outside the loop or an inactive loop", () => {
    expect(carried(30, 0.1, 1, { active: true, start: 20, end: 20.5 })).toBeCloseTo(30.1, 6);
    expect(carried(20.45, 0.1, 1, { active: false, start: 20, end: 20.5 })).toBeCloseTo(20.55, 6);
  });
});

describe("applyIntent with a transit time", () => {
  it("a seek on a playing receiver lands where the sender is now; a paused one lands exactly", () => {
    const s = new Session("host", "guest");
    const g = s.devices[1];
    const deck = g.engine.deck("A");
    deck.play();
    applyIntent({ kind: "transport", deck: "A", action: "seek", position: 50 }, g.engine, g.host, { late: 0.08 });
    expect(deck.position()).toBeCloseTo(50.08, 3);
    deck.pause();
    applyIntent({ kind: "transport", deck: "A", action: "seek", position: 60 }, g.engine, g.host, { late: 0.08 });
    expect(deck.position()).toBeCloseTo(60, 6);
  });
});

// ★ A GUEST WITH ITS OWN SYNC ENGAGED (operator, 2026-11-18: guests "needs work"). Deck.play / seek
// phase-snap a synced deck against its OTHER deck (up to half a beat) unless told `exact`, and only
// skip that on their own once the anchor's tick is driving the deck. A play that reaches a guest
// before its first tick (just joined) snapped, and the first tick seeked it back. A follower now
// applies every landing exactly; the anchor still aligns a guest's press (it is the authority).
describe("a follower lands where the sender did; the anchor aligns", () => {
  const intents = [
    { kind: "transport", deck: "A", action: "play", position: 40 },
    { kind: "transport", deck: "A", action: "seek", position: 41 },
    { kind: "transport", deck: "A", action: "pause", position: 42 },
    { kind: "hotcue", deck: "A", action: "press", slot: 0, cue: 12, position: 12 },
  ] as const;
  const moves = (log: string[]) => log.filter((l) => l.startsWith("seek") || l.startsWith("play"));
  it("follower: every seek and play is exact", () => {
    const s = new Session("host", "guest");
    const g = s.devices[1];
    const deck = g.engine.deck("A");
    for (const i of intents) applyIntent(i as never, g.engine, g.host, { exact: true });
    expect(moves(deck.log).length).toBeGreaterThanOrEqual(4);
    for (const l of moves(deck.log)) expect(l, l).toMatch(/ exact$/);
  });
  it("anchor (no exact): the deck's own SYNC snap still applies", () => {
    const s = new Session("host", "guest");
    const h = s.devices[0];
    const deck = h.engine.deck("A");
    for (const i of intents) applyIntent(i as never, h.engine, h.host);
    expect(moves(deck.log).length).toBeGreaterThanOrEqual(4);
    for (const l of moves(deck.log)) expect(l).not.toMatch(/exact/);
  });
});
