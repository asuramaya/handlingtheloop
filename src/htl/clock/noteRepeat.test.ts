import { describe, expect, it } from "vitest";
import { DIVISIONS, divisionTicks, launchTick, repeatEvents, repeatTicks } from "./noteRepeat";
import { PPQ } from "./songClock";

describe("divisionTicks — the MPC's Timing Correct divisions", () => {
  it("straight divisions halve; a triplet is two-thirds of its straight value", () => {
    expect(divisionTicks("1/4")).toBe(PPQ);
    expect(divisionTicks("1/8")).toBe(PPQ / 2);
    expect(divisionTicks("1/16")).toBe(PPQ / 4);
    expect(divisionTicks("1/32")).toBe(PPQ / 8);
    expect(divisionTicks("1/8T")).toBe(320);
    expect(divisionTicks("1/16T")).toBe(160);
    expect(divisionTicks("1/32T")).toBe(80);
  });
  it("three triplets fill the space of two straight notes, for every pair", () => {
    for (const d of DIVISIONS.filter((x) => x.endsWith("T"))) {
      const straight = d.slice(0, -1) as Parameters<typeof divisionTicks>[0];
      expect(3 * divisionTicks(d)).toBe(2 * divisionTicks(straight));
    }
  });
});

describe("repeatTicks — note repeat with swing", () => {
  it("50% swing is straight: evenly spaced 16ths", () => {
    expect(repeatTicks("1/16", 50, 0, PPQ)).toEqual([0, 240, 480, 720]);
  });
  it("swing delays the SECOND division of each pair, to pair * swing", () => {
    // 1/16 pair = 480 ticks. 66.67% ≈ a triplet shuffle -> off-beat at 320.
    expect(repeatTicks("1/16", 200 / 3, 0, PPQ).map((t) => Math.round(t))).toEqual([0, 320, 480, 800]);
    expect(repeatTicks("1/16", 75, 0, PPQ)).toEqual([0, 360, 480, 840]);
  });
  it("clamps swing to the MPC's 50..75% range", () => {
    expect(repeatTicks("1/16", 20, 0, 480)).toEqual(repeatTicks("1/16", 50, 0, 480));
    expect(repeatTicks("1/16", 99, 0, 480)).toEqual(repeatTicks("1/16", 75, 0, 480));
    expect(repeatTicks("1/16", Number.NaN, 0, 480)).toEqual(repeatTicks("1/16", 50, 0, 480));
  });
  it("pairs are bar-aligned: a press mid-bar lands on the same swung off-beats as one at the downbeat", () => {
    const full = repeatTicks("1/16", 60, 0, 4 * PPQ);
    const fromMid = repeatTicks("1/16", 60, 1234, 4 * PPQ);
    expect(fromMid).toEqual(full.filter((t) => t >= 1234));
  });
  it("windows tile without gaps or duplicates — the scheduler can ask in slices", () => {
    const whole = repeatTicks("1/16T", 58, 0, 8 * PPQ);
    const sliced = [0, 777, 2000, 4321, 8 * PPQ].flatMap((a, i, xs) => (i ? repeatTicks("1/16T", 58, xs[i - 1], a) : []));
    expect(sliced).toEqual(whole);
  });
  it("events carry stable ids per pad and tick, so re-planning a window never double-fires", () => {
    const a = repeatEvents(3, "1/16", 50, 0, PPQ);
    const b = repeatEvents(3, "1/16", 50, 0, PPQ);
    expect(a.map((e) => e.id)).toEqual(b.map((e) => e.id));
    expect(new Set(a.map((e) => e.id)).size).toBe(a.length);
    expect(repeatEvents(4, "1/16", 50, 0, PPQ)[0].id).not.toBe(a[0].id);
  });
});

describe("launchTick — launch quantize for loop pads", () => {
  const bar = 4 * PPQ;
  it("a press ahead of the line waits for it", () => {
    expect(launchTick(bar - 1000, bar)).toEqual({ tick: bar, offsetTicks: 0, late: false });
  });
  it("a press exactly on the line starts on it", () => {
    expect(launchTick(2 * bar, bar)).toEqual({ tick: 2 * bar, offsetTicks: 0, late: false });
  });
  it("a press a hair AFTER the line starts now, phase-aligned, instead of waiting a whole bar", () => {
    expect(launchTick(bar + 50, bar)).toEqual({ tick: bar, offsetTicks: 50, late: true });
  });
  it("past the grace window, it waits for the next line", () => {
    expect(launchTick(bar + PPQ, bar)).toEqual({ tick: 2 * bar, offsetTicks: 0, late: false });
  });
  it("a non-positive quantum means unquantized", () => {
    expect(launchTick(1234, 0)).toEqual({ tick: 1234, offsetTicks: 0, late: false });
  });
});
