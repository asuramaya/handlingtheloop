import { describe, expect, it } from "vitest";
import { sectionAt, sectionCuePlan } from "./sectionCues";

const g = { phrases: Float32Array.from([0.1, 30, 60, 90, 120]), phraseNames: ["Intro", "Verse", "Chorus", "Break", "Outro"] as const };

describe("sectionCuePlan", () => {
  it("fills the EMPTY pads, in order, with section starts; never the track's own top", () => {
    const cues = [null, 45, null, null, null, null, null, null];
    expect(sectionCuePlan(g, cues, [0, 1, 2, 3, 4, 5, 6, 7])).toEqual([
      { slot: 0, t: 30 },
      { slot: 2, t: Math.fround(60) },
      { slot: 3, t: 90 },
      { slot: 4, t: 120 },
    ]);
  });
  it("a section that already has a pad on it is not cued twice", () => {
    const cues = [null, 60, null, null];
    expect(sectionCuePlan(g, cues, [0, 1, 2, 3]).map((c) => c.t)).toEqual([30, 90, 120]);
  });
  it("stops when the pads run out, and does nothing without sections", () => {
    expect(sectionCuePlan(g, [null, null], [0, 1])).toHaveLength(2);
    expect(sectionCuePlan({}, [null], [0])).toEqual([]);
  });
});

describe("sectionAt", () => {
  it("names the section a cue sits on", () => {
    expect(sectionAt(g, 60)).toBe("CH");
    expect(sectionAt(g, 61)).toBeNull();
    expect(sectionAt({ phrases: g.phrases }, 60)).toBeNull();
  });
});
