import { describe, expect, it } from "vitest";
import { PPQ } from "../clock/songClock";
import { applyAll, emptyDoc, fingerprint, lanes, patterns, putLane, putNote, putPatternBlock, putRegionBlock, regionBlocks, remove, type Op } from "./arrangement";

const BAR = 4 * PPQ;
const terra = { videoId: "terraBeppin", start: 10, end: 14 };
const hard = { videoId: "hardCocktail", start: 20, end: 20.7, stems: ["drums" as const] };
const st = (t: number, author = "A") => ({ t, author });

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
function shuffled<T>(xs: readonly T[], r: () => number): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** The operator's worked example as ops: melody from Terra Beppin on one lane, Hard Cocktail drums over it. */
function workedExample(): Op[] {
  return [
    ...putLane("melody", st(1), { name: "Melody", order: 0 }),
    ...putLane("drums", st(1), { name: "Drums", order: 1 }),
    ...putRegionBlock("m1", st(2), { lane: "melody", startTick: 0, lengthTicks: 8 * BAR, loopTicks: 2 * BAR, source: terra }),
    ...putPatternBlock("d1", st(3), { lane: "drums", startTick: 0, lengthTicks: 8 * BAR, loopTicks: BAR, kit: { 0: hard } }),
    ...putNote("A:0", st(4), { block: "d1", pad: 0, tick: 0, velocity: 110 }),
    ...putNote("A:1", st(5), { block: "d1", pad: 0, tick: 2 * PPQ, velocity: 100 }),
  ];
}

describe("Arrangement — the operator's worked example as a document", () => {
  it("melody on one lane, drums pattern on another, notes on the pattern", () => {
    const doc = applyAll(emptyDoc(), workedExample());
    expect(lanes(doc).map((l) => l.name)).toEqual(["Melody", "Drums"]);
    expect(regionBlocks(doc)).toEqual([{ id: "m1", lane: "melody", startTick: 0, lengthTicks: 8 * BAR, loopTicks: 2 * BAR, source: terra, gain: undefined }]);
    const [p] = patterns(doc);
    expect(p.kit[0]).toEqual({ source: hard }); // a bare SourceRef (older docs) reads as a KitPad
    expect(p.notes.map((n) => n.tick)).toEqual([0, 2 * PPQ]);
  });
});

describe("Arrangement — a CRDT: the same ops in ANY order give the same document", () => {
  it("holds for the worked example plus concurrent edits, over 500 random delivery orders", () => {
    const ops: Op[] = [
      ...workedExample(),
      // A and B both move the melody block at the same moment; B also adds notes; A deletes one.
      ...putRegionBlock("m1", st(10, "A"), { lane: "melody", startTick: BAR, lengthTicks: 8 * BAR, loopTicks: 2 * BAR, source: terra }),
      ...putRegionBlock("m1", st(10, "B"), { lane: "melody", startTick: 2 * BAR, lengthTicks: 8 * BAR, loopTicks: 2 * BAR, source: terra }),
      ...putNote("B:0", st(11, "B"), { block: "d1", pad: 0, tick: PPQ, velocity: 90 }),
      ...putNote("B:1", st(11, "B"), { block: "d1", pad: 0, tick: 3 * PPQ, velocity: 90 }),
      ...remove("note", "A:1", st(12, "A")),
      ...putNote("A:1", st(9, "A"), { block: "d1", pad: 0, tick: 2 * PPQ, velocity: 127 }), // older edit of a later-deleted note
    ];
    const reference = fingerprint(applyAll(emptyDoc(), ops));
    const r = rng(42);
    for (let i = 0; i < 500; i++) expect(fingerprint(applyAll(emptyDoc(), shuffled(ops, r)))).toBe(reference);
    // and the resolved content is what last-writer-wins says it should be
    const doc = applyAll(emptyDoc(), ops);
    expect(regionBlocks(doc)[0].startTick).toBe(2 * BAR); // same time: author "B" > "A" wins
    expect(patterns(doc)[0].notes.map((n) => n.id)).toEqual(["A:0", "B:0", "B:1"]); // A:1 tombstoned
  });

  it("duplicate delivery is harmless (the same op twice is one op)", () => {
    const ops = workedExample();
    expect(fingerprint(applyAll(emptyDoc(), [...ops, ...ops]))).toBe(fingerprint(applyAll(emptyDoc(), ops)));
  });
});

describe("Arrangement — what multiplayer needs to be true", () => {
  it("★ two people overdubbing one loop at once BOTH keep their notes (notes are entities, not an array field)", () => {
    const base = applyAll(emptyDoc(), workedExample());
    const alice = [...putNote("alice:0", st(20, "alice"), { block: "d1", pad: 0, tick: PPQ / 2, velocity: 100 })];
    const bob = [...putNote("bob:0", st(20, "bob"), { block: "d1", pad: 0, tick: (3 * PPQ) / 2, velocity: 100 })];
    const merged = patterns(applyAll(base, [...alice, ...bob]))[0].notes.map((n) => n.id);
    expect(merged).toContain("alice:0");
    expect(merged).toContain("bob:0");
  });

  it("a delete and a concurrent edit resolve by stamp, identically everywhere", () => {
    const base = workedExample();
    const edit = putRegionBlock("m1", st(30, "A"), { lane: "melody", startTick: 4 * BAR, lengthTicks: 8 * BAR, source: terra });
    const del = remove("block", "m1", st(31, "B"));
    expect(regionBlocks(applyAll(emptyDoc(), [...base, ...edit, ...del]))).toEqual([]);
    expect(regionBlocks(applyAll(emptyDoc(), [...base, ...del, ...edit]))).toEqual([]);
  });

  it("deleting a lane silences its blocks without deleting them (undo-able by un-deleting the lane)", () => {
    let ops = [...workedExample(), ...remove("lane", "melody", st(40))];
    expect(regionBlocks(applyAll(emptyDoc(), ops))).toEqual([]);
    ops = [...ops, { kind: "lane", id: "melody", field: "deleted", value: false, stamp: st(41) }];
    expect(regionBlocks(applyAll(emptyDoc(), ops))).toHaveLength(1);
  });

  it("an older write never overwrites a newer one, whatever order they arrive in", () => {
    const newer = putRegionBlock("m1", st(50), { lane: "melody", startTick: 3 * BAR, lengthTicks: 8 * BAR, source: terra });
    const older = putRegionBlock("m1", st(49), { lane: "melody", startTick: 7 * BAR, lengthTicks: 8 * BAR, source: terra });
    expect(regionBlocks(applyAll(emptyDoc(), [...workedExample(), ...newer, ...older]))[0].startTick).toBe(3 * BAR);
  });

  it("the document holds references, never audio", () => {
    const json = JSON.stringify(applyAll(emptyDoc(), workedExample()));
    expect(json.length).toBeLessThan(4000);
    expect(json).not.toMatch(/Float32|ArrayBuffer/);
  });
});
