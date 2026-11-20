import { describe, expect, it } from "vitest";
import { placeLabels, WORD_MODE_MIN } from "./CaptionBar";

// The strip's label rule (operator, 2026-11-19: labels ran into each other because the room test was
// a fixed 34 px gap, not the word's own width).
describe("caption label placement", () => {
  it("a long word keeps the next one from drawing on top of it", () => {
    // "growing" is 46 px wide at x=0; "inside" starts at 40 — it would overlap, so it is a dot.
    const { show } = placeLabels([0, 40, 120], [46, 34, 30]);
    expect(show).toEqual([true, false, true]);
  });
  it("labels never overlap, whatever the spacing", () => {
    const x: number[] = [];
    const w: number[] = [];
    let t = 0;
    for (let i = 0; i < 200; i++) {
      x.push(t);
      w.push(15 + ((i * 37) % 50));
      t += 5 + ((i * 13) % 40);
    }
    const { show } = placeLabels(x, w, 8);
    let lastRight = -Infinity;
    for (let i = 0; i < x.length; i++) {
      if (!show[i]) continue;
      expect(x[i]).toBeGreaterThanOrEqual(lastRight + 8);
      lastRight = x[i] + w[i];
    }
  });
  it("zoomed out until most words are dots, the strip switches to lines", () => {
    const x = Array.from({ length: 40 }, (_, i) => i * 6); // 6 px apart, 30 px wide words
    const { shown } = placeLabels(x, x.map(() => 30));
    expect(shown / x.length).toBeLessThan(WORD_MODE_MIN);
    const roomy = placeLabels(Array.from({ length: 40 }, (_, i) => i * 60), x.map(() => 30));
    expect(roomy.shown).toBe(40);
  });
});
