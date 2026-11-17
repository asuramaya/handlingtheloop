import { describe, expect, it } from "vitest";
import { activeCount, bpmWindow, CAMELOT_KEYS, compatibleKeys, fmtLength, parseLength, passes, type TrackFilter } from "./trackFilter";

const t = (bpm: number | null, key: string | null, duration: number | null) => ({ bpm, key, duration });

describe("trackFilter (operator, 2026-11-16: filter a 1600-song library by tempo, length and key)", () => {
  it("an empty filter passes everything, unknowns included", () => {
    expect(passes(t(null, null, null), {})).toBe(true);
    expect(activeCount({})).toBe(0);
  });

  it("a tempo window keeps what is in it, and drops tracks with no tempo yet", () => {
    const f: TrackFilter = { bpmMin: 120, bpmMax: 128 };
    expect(passes(t(124, "8A", 200), f)).toBe(true);
    expect(passes(t(128, "8A", 200), f)).toBe(true); // inclusive
    expect(passes(t(130, "8A", 200), f)).toBe(false);
    expect(passes(t(null, "8A", 200), f)).toBe(false);
    expect(passes(t(119, null, null), { bpmMax: 120 })).toBe(true); // open lower end
  });

  it("half / double time lets a 62 or a 248 into a 120-128 window, only when asked", () => {
    const f: TrackFilter = { bpmMin: 120, bpmMax: 128 };
    expect(passes(t(62, null, null), f)).toBe(false);
    expect(passes(t(62, null, null), { ...f, halfDouble: true })).toBe(true);
    expect(passes(t(248, null, null), { ...f, halfDouble: true })).toBe(true);
    expect(passes(t(100, null, null), { ...f, halfDouble: true })).toBe(false);
  });

  it("a length window, in seconds", () => {
    const f: TrackFilter = { lenMin: 180, lenMax: 300 };
    expect(passes(t(null, null, 240), f)).toBe(true);
    expect(passes(t(null, null, 400), f)).toBe(false);
    expect(passes(t(null, null, null), f)).toBe(false);
  });

  it("keys: a set of Camelot codes, case-insensitive on the track", () => {
    const f: TrackFilter = { keys: ["8A", "9A"] };
    expect(passes(t(null, "8a", null), f)).toBe(true);
    expect(passes(t(null, "10A", null), f)).toBe(false);
    expect(passes(t(null, null, null), f)).toBe(false);
  });

  it("the cache conditions read the pool state, and only when on", () => {
    let asked = 0;
    const pool = () => (asked++, { song: true, stems: false });
    expect(passes(t(null, null, null), {}, pool)).toBe(true);
    expect(asked).toBe(0);
    expect(passes(t(null, null, null), { cached: true }, pool)).toBe(true);
    expect(passes(t(null, null, null), { cached: true, stemmed: true }, pool)).toBe(false);
  });

  it("counts each kind of condition once", () => {
    expect(activeCount({ bpmMin: 1, bpmMax: 2, lenMax: 3, keys: ["1A"], cached: true, stemmed: true })).toBe(5);
    expect(activeCount({ keys: [] })).toBe(0);
  });

  it("compatible keys: itself, its neighbours on the ring, its relative", () => {
    expect(compatibleKeys("8A").sort()).toEqual(["7A", "8A", "8B", "9A"].sort());
    expect(compatibleKeys("12B").sort()).toEqual(["11B", "12A", "12B", "1B"].sort());
    expect(compatibleKeys("1A").sort()).toEqual(["12A", "1A", "1B", "2A"].sort());
    expect(compatibleKeys("nope")).toEqual([]);
    expect(CAMELOT_KEYS).toHaveLength(24);
  });

  it("a tempo window around a deck, and the length fields' text", () => {
    expect(bpmWindow(125)).toEqual({ bpmMin: 117.5, bpmMax: 132.5 });
    expect(parseLength("4:30")).toBe(270);
    expect(parseLength("4.5")).toBe(270);
    expect(parseLength("")).toBeUndefined();
    expect(parseLength("x")).toBeNull();
    expect(fmtLength(270)).toBe("4:30");
    expect(fmtLength(undefined)).toBe("");
  });
});
