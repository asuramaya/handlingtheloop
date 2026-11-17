import { describe, expect, it } from "vitest";
import { mergeMarks } from "./RangeSlider";

// Two decks at the same tempo printed "B" over "A" on the tempo track (operator, 2026-11-17).
describe("mergeMarks", () => {
  it("decks at one tempo become one tick, labelled A·B, in both colours", () => {
    expect(mergeMarks([{ at: 128, label: "A", color: "lime" }, { at: 128, label: "B", color: "cyan" }], 5.6)).toEqual([{ at: 128, label: "A·B", colors: ["lime", "cyan"] }]);
  });
  it("close tempos merge at their mean; far ones stay apart, in order", () => {
    expect(mergeMarks([{ at: 130, label: "B", color: "c" }, { at: 126, label: "A", color: "l" }], 5.6)).toEqual([{ at: 128, label: "A·B", colors: ["l", "c"] }]);
    expect(mergeMarks([{ at: 140, label: "B" }, { at: 120, label: "A" }], 5.6).map((m) => m.label)).toEqual(["A", "B"]);
  });
});
