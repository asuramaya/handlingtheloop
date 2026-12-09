import { describe, expect, it } from "vitest";
import { grooveTick, normalizeGroove } from "./groove";

const S16 = 240;
const g = (v: object) => normalizeGroove({ base: S16, ...v })!;

describe("groove: a clip's feel, applied at playback", () => {
  it("SWING (MPC measure): every second 1/16 moves later; 66% is a triplet feel; the beat lines stay", () => {
    const sw = g({ swing: 66 });
    expect([0, 240, 480, 720, 960].map((t) => grooveTick(t, sw, 1, 0))).toEqual([0, 317, 480, 797, 960]);
    expect(grooveTick(120, sw, 1, 0)).toBe(158); // between the lines: stretched with them, not snapped
    expect(normalizeGroove({ swing: 50 })).toBeNull(); // straight = no groove
  });
  it("QUANTIZE pulls toward the line (100% = onto it)", () => {
    expect(grooveTick(250, g({ quantize: 100 }), 1, 0)).toBe(240);
    expect(grooveTick(260, g({ quantize: 50 }), 1, 0)).toBe(250);
  });
});
