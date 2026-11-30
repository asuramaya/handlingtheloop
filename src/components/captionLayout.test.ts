import { describe, expect, it } from "vitest";
import { flowWords, placeLabels, placeLines, WORD_DRIFT_MAX, WORD_DRIFT_SHARE, WORD_MODE_MIN } from "./CaptionBar";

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

// operator, 2026-11-23: words went missing ("♪ this running around") and their dots crowded the words
// that did show; zoomed out, every line was cut to a stub.
describe("caption flow", () => {
  it("every word shows, none overlaps, and a word is never placed before its onset", () => {
    const x = [0, 10, 20, 30, 200, 205];
    const w = [30, 30, 30, 30, 30, 30];
    const starts = [true, false, false, false, true, false];
    const { left, drift } = flowWords(x, w, starts);
    for (let i = 0; i < x.length; i++) expect(left[i]).toBeGreaterThanOrEqual(x[i]);
    for (let i = 1; i < x.length; i++) expect(left[i]).toBeGreaterThanOrEqual(left[i - 1] + w[i - 1]);
    expect(drift[4]).toBe(0); // a gap lets the next line start back on its own onset
  });
  it("zoomed in, the words sit on their onsets; zoomed out, they drift and the strip reads by lines", () => {
    const n = 40;
    const roomy = flowWords(Array.from({ length: n }, (_, i) => i * 60), Array(n).fill(30), Array(n).fill(false));
    expect(roomy.drifted).toBe(0);
    const tight = flowWords(Array.from({ length: n }, (_, i) => i * 6), Array(n).fill(30), Array(n).fill(false));
    expect(tight.drifted / n).toBeGreaterThan(WORD_DRIFT_SHARE);
    expect(tight.drift[n - 1]).toBeGreaterThan(WORD_DRIFT_MAX);
  });
  it("lines: the sung one always shows whole, the rest whole where they fit, never overlapping", () => {
    const s = [0, 100, 200, 300, 400, 500];
    const w = [180, 180, 180, 180, 180, 180];
    const show = placeLines(s, w, 2);
    expect(show[2]).toBe(true);
    expect(show[3]).toBe(false); // starts inside line 2
    expect(show[4]).toBe(true);
    expect(show[1]).toBe(false);
    expect(show[0]).toBe(true); // ends with room before line 2 (0 + 180 + 8 <= 200)
    const shown = s.map((v, i) => [v, v + w[i]] as const).filter((_, i) => show[i]);
    for (let i = 1; i < shown.length; i++) expect(shown[i][0]).toBeGreaterThanOrEqual(shown[i - 1][1]);
    expect(placeLines(s, w, -1)[0]).toBe(true); // before the first line, the first line leads
  });
});
