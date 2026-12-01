import { describe, expect, it } from "vitest";
import {
  DEFAULT_LAUNCH,
  effectiveAt,
  followTarget,
  groupOf,
  launchTick,
  normalizeLaunch,
  overrideWindows,
  type PlaySetpoint,
  roll,
  segments,
  type SlotClip,
  visiblePieces,
} from "./session";

const BAR = 3840;
const clip = (id: string, slot: number, extra: Partial<SlotClip["launch"]> = {}, loop = BAR): SlotClip => ({ id, slot, loopTicks: loop, launch: { ...DEFAULT_LAUNCH, ...extra } });

describe("launch lines and the setpoint", () => {
  it("a launch waits for the next quantization line (none = at once)", () => {
    expect(launchTick(100, BAR)).toBe(BAR);
    expect(launchTick(BAR, BAR)).toBe(BAR); // exactly on a line: that line
    expect(launchTick(BAR + 1, 960)).toBe(BAR + 960);
    expect(launchTick(123.4, 0)).toBe(124);
  });
  it("before the launch line, what was playing still plays", () => {
    const p: PlaySetpoint = { clip: "b", at: 2 * BAR, origin: 2 * BAR, seed: 1, prev: { clip: "a", at: 0, origin: 0, seed: 1, prev: null } };
    expect(effectiveAt(p, BAR).clip).toBe("a");
    expect(effectiveAt(p, 2 * BAR).clip).toBe("b");
    expect(effectiveAt(null, 5).arr).toBe(true); // no setpoint = the arrangement
  });
  it("launch settings normalize (a newer peer's junk never throws)", () => {
    expect(normalizeLaunch({ mode: "warp", quant: -3, follow: { a: "explode", chanceA: 250, times: 0 } })).toEqual({
      mode: "trigger",
      quant: "global",
      legato: false,
      follow: { a: "none", b: "none", chanceA: 100, linked: true, times: 1, ticks: 3840 },
    });
  });
});

describe("follow actions (Ableton's: within the clip's group of adjacent filled slots)", () => {
  const cs = [clip("a", 0), clip("b", 1), clip("c", 2), clip("x", 4)];
  it("groups break at empty slots", () => {
    expect(groupOf(cs, "b").map((c) => c.id)).toEqual(["a", "b", "c"]);
    expect(groupOf(cs, "x").map((c) => c.id)).toEqual(["x"]);
  });
  it("next / prev wrap around the group; first / last; again; stop; none", () => {
    expect(followTarget(cs, "c", "next", 0)).toBe("a");
    expect(followTarget(cs, "a", "prev", 0)).toBe("c");
    expect([followTarget(cs, "b", "first", 0), followTarget(cs, "b", "last", 0)]).toEqual(["a", "c"]);
    expect(followTarget(cs, "b", "again", 0)).toBe("b");
    expect(followTarget(cs, "b", "stop", 0)).toBeNull();
    expect(followTarget(cs, "b", "none", 0)).toBeUndefined();
  });
  it("OTHER never repeats the clip; ANY may", () => {
    for (let k = 0; k < 50; k++) expect(followTarget(cs, "b", "other", roll(7, k))).not.toBe("b");
    const any = new Set(Array.from({ length: 200 }, (_, k) => followTarget(cs, "b", "any", roll(7, k))));
    expect([...any].sort()).toEqual(["a", "b", "c"]);
  });
});

describe("segments — a track's launcher timeline, as a pure function", () => {
  it("prev until the launch line, then the clip, forever with no follow action", () => {
    const p: PlaySetpoint = { clip: "a", at: BAR, origin: BAR, seed: 3, prev: null };
    expect(segments(p, [clip("a", 0)], 0, 10 * BAR)).toEqual([
      { kind: "arr", start: -Infinity, end: BAR, origin: 0 },
      { kind: "clip", clip: "a", start: BAR, end: Infinity, origin: BAR },
    ]);
  });

  it("★ a follow-action chain: Next after each 1-bar loop, a → b → c → a …", () => {
    const f = { a: "next", b: "none", chanceA: 100, linked: true, times: 1, ticks: 0 } as const;
    const cs = [clip("a", 0, { follow: f }), clip("b", 1, { follow: f }), clip("c", 2, { follow: f })];
    const p: PlaySetpoint = { clip: "a", at: 0, origin: 0, seed: 9, prev: null };
    const segs = segments(p, cs, 0, 4 * BAR).filter((s) => s.kind === "clip");
    expect(segs.map((s) => [s.clip, s.start, s.origin])).toEqual([
      ["a", 0, 0],
      ["b", BAR, BAR],
      ["c", 2 * BAR, 2 * BAR],
      ["a", 3 * BAR, 3 * BAR],
    ]);
  });

  it("★ DETERMINISTIC DICE: the same setpoint walks the same random chain on every board; another seed walks another", () => {
    const f = { a: "other", b: "stop", chanceA: 90, linked: false, times: 1, ticks: 960 } as const;
    const cs = ["a", "b", "c", "d"].map((id, i) => clip(id, i, { follow: f }));
    const p = (seed: number): PlaySetpoint => ({ clip: "a", at: 0, origin: 0, seed, prev: null });
    const walk = (seed: number) => segments(p(seed), cs, 0, 64 * 960).map((s) => `${s.kind}:${s.clip ?? ""}@${s.start}`).join(" ");
    expect(walk(42)).toBe(walk(42)); // board A and board B
    expect(walk(42)).not.toBe(walk(43));
    expect(walk(42)).toMatch(/clip:\w@960/); // it really moves on after 1 beat
  });

  it("a window in the middle of a long chain gives the same segments as the whole run, cut to the window", () => {
    const f = { a: "any", b: "none", chanceA: 100, linked: true, times: 1, ticks: 0 } as const;
    const cs = ["a", "b", "c"].map((id, i) => clip(id, i, { follow: f }, 960));
    const p: PlaySetpoint = { clip: "a", at: 0, origin: 0, seed: 5, prev: null };
    const all = segments(p, cs, 0, 100 * 960).filter((s) => s.end > 40 * 960 && s.start < 44 * 960);
    expect(segments(p, cs, 40 * 960, 44 * 960)).toEqual(all);
  });

  it("LEGATO: the next clip keeps the phase origin of the one before", () => {
    const f = { a: "next", b: "none", chanceA: 100, linked: false, times: 1, ticks: 1440 } as const;
    const cs = [clip("a", 0, { follow: f }), clip("b", 1, { legato: true })];
    const p: PlaySetpoint = { clip: "a", at: 960, origin: 960, seed: 1, prev: null };
    const b = segments(p, cs, 0, 10 * BAR).find((s) => s.clip === "b")!;
    expect([b.start, b.origin]).toEqual([960 + 1440, 960]);
  });

  it("STOP ends the clip; a deleted clip plays as stopped", () => {
    const cs = [clip("a", 0, { follow: { a: "stop", b: "none", chanceA: 100, linked: true, times: 2, ticks: 0 } })];
    const p: PlaySetpoint = { clip: "a", at: 0, origin: 0, seed: 1, prev: null };
    expect(segments(p, cs, 0, 10 * BAR).map((s) => [s.kind, s.start])).toEqual([
      ["clip", 0],
      ["stop", 2 * BAR],
    ]);
    expect(segments(p, [], 0, BAR).map((s) => s.kind)).toEqual(["stop"]);
  });

  it("the windows a track does NOT play its arrangement", () => {
    const p: PlaySetpoint = { clip: null, arr: true, at: 3 * BAR, origin: 0, seed: 0, prev: { clip: "a", at: BAR, origin: BAR, seed: 0, prev: null } };
    expect(overrideWindows(segments(p, [clip("a", 0)], 0, 10 * BAR))).toEqual([[BAR, 3 * BAR]]);
  });
});

describe("the arrangement: the clip on top wins, nothing is destroyed", () => {
  it("a later clip covers the middle of an earlier one: the earlier plays around it", () => {
    const v = visiblePieces([
      { id: "under", lane: "t", startTick: 0, lengthTicks: 4 * BAR, z: "1" },
      { id: "over", lane: "t", startTick: BAR, lengthTicks: BAR, z: "2" },
      { id: "other-track", lane: "u", startTick: 0, lengthTicks: BAR, z: "0" },
    ]);
    expect(v.get("under")).toEqual([
      [0, BAR],
      [2 * BAR, 4 * BAR],
    ]);
    expect(v.get("over")).toEqual([[BAR, 2 * BAR]]);
    expect(v.get("other-track")).toEqual([[0, BAR]]);
  });
  it("a fully covered clip is silent; the session's windows mute the track's arrangement", () => {
    const v = visiblePieces(
      [
        { id: "a", lane: "t", startTick: BAR, lengthTicks: BAR, z: "1" },
        { id: "b", lane: "t", startTick: 0, lengthTicks: 4 * BAR, z: "2" },
      ],
      new Map([["t", [[3 * BAR, 10 * BAR]] as [number, number][]]]),
    );
    expect(v.get("a")).toEqual([]);
    expect(v.get("b")).toEqual([[0, 3 * BAR]]);
  });
});
