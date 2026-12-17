// The bank's RESOLVE is the risky part: references, tombstones and three generations of stored shape
// all meet in one function, and every one of them is a rule you cannot see by reading a menu.
//
// ★ NO BUILT-IN PRESETS SHIP (operator, 2026-12-16: "keep the preset system but remove built in
// presets"; of built-ins in use: "Remove them all"). The bank is only what you save, so these tests seed
// a saved bank of their own rather than leaning on a shipped one.
import { describe, it, expect, beforeEach } from "vitest";
import {
  resolveFxRows,
  loadFxBank,
  saveFxBank,
  addFxSection,
  deleteFxSection,
  fileIntoGroup,
  moveOutOfGroup,
  reorderTop,
  isGroup,
  isRef,
  leafName,
  chainRows,
  loadChainPresets,
  saveChainPreset,
  deleteChainPreset,
  loadFxPresets,
  saveFxPreset,
  presetFitsStems,
  type FxRow,
  type FxLeaf,
} from "./fxPresets";

const store: Record<string, string> = {};
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store[k] ?? null,
  setItem: (k: string, v: string) => {
    store[k] = v;
  },
};

const P = (name: string, low: number): FxLeaf => ({ name, params: { low } });
/** A saved bank: two sections and a loose preset after them. */
const seed = () =>
  saveFxBank("eq", {
    rows: [
      { name: "CUTS", sep: true, items: [P("Bass Cut", -40), P("Mid Scoop", -6), P("High Cut", -20)] },
      { name: "COLOUR", sep: true, items: [P("Warm", 3), P("Bright", 4)] },
      P("Loose", 2),
    ] as FxRow[],
    gone: [],
  });

describe("fx bank", () => {
  beforeEach(() => {
    for (const k in store) delete store[k];
  });

  it("an untouched bank is empty: nothing ships", () => {
    expect(resolveFxRows("eq")).toEqual([]);
    expect(loadFxPresets("comp")).toEqual([]);
    expect(chainRows()).toEqual([]);
  });

  it("a bank stored while built-ins shipped loads cleanly: its references drop, your presets and sections stay", () => {
    saveFxBank("eq", {
      rows: [{ name: "MIX & SWAP", sep: true, items: [{ ref: "Bass Kill" }, P("My Kill", -30)] }, { ref: "High Kill" }] as FxRow[],
      gone: ["Air Lift"],
    });
    const rows = resolveFxRows("eq");
    expect(rows.length).toBe(1);
    expect(isGroup(rows[0]) && rows[0].items.map(leafName)).toEqual(["My Kill"]);
    expect(rows.flatMap((r) => (isGroup(r) ? r.items : [r])).some(isRef)).toBe(false);
  });

  it("a flat bank with separators (the oldest shape) folds into sections", () => {
    saveFxBank("eq", { rows: [{ name: "CUTS", sep: true }, { name: "My Cut", params: { low: -9 } }] as unknown as FxRow[], gone: [] });
    const rows = resolveFxRows("eq");
    expect(isGroup(rows[0]) && rows[0].name === "CUTS" && rows[0].items.map(leafName)).toEqual(["My Cut"]);
  });

  it("the top level interleaves presets and sections in whatever order you put them", () => {
    seed();
    const rows = resolveFxRows("eq");
    expect(rows.findIndex((r) => !isGroup(r) && leafName(r) === "Loose")).toBeGreaterThan(rows.map(isGroup).lastIndexOf(true));
  });

  it("filing into a group and moving back out land where you can see them", () => {
    seed();
    fileIntoGroup("eq", 2, 0); // Loose into CUTS
    const grp = loadFxBank("eq").rows[0];
    expect(isGroup(grp) && grp.items.some((l) => leafName(l) === "Loose")).toBe(true);
    const gi = (grp as { items: FxLeaf[] }).items.findIndex((l) => leafName(l) === "Loose");
    moveOutOfGroup("eq", 0, gi);
    expect(leafName(loadFxBank("eq").rows[1] as FxLeaf)).toBe("Loose"); // right after its group
  });

  it("removing a section keeps its presets, spliced in where the heading stood", () => {
    seed();
    deleteFxSection("eq", 0);
    expect(loadFxPresets("eq").length).toBe(6);
    expect(loadFxBank("eq").rows.slice(0, 3).map((r) => leafName(r as FxLeaf))).toEqual(["Bass Cut", "Mid Scoop", "High Cut"]);
  });

  it("leaving a group lands at the insertion point the drop supplied", () => {
    seed();
    moveOutOfGroup("eq", 1, 0, 0); // Warm, aimed at the very top
    expect(leafName(loadFxBank("eq").rows[0] as FxLeaf)).toBe("Warm");
  });

  it("leaving a group with no insertion point still lands beside its section", () => {
    seed();
    moveOutOfGroup("eq", 1, 0);
    expect(leafName(loadFxBank("eq").rows[2] as FxLeaf)).toBe("Warm");
  });

  it("an out-of-range insertion point is clamped, not dropped", () => {
    seed();
    moveOutOfGroup("eq", 0, 0, 9999);
    const after = loadFxBank("eq").rows;
    expect(after.length).toBe(4);
    expect(leafName(after[3] as FxLeaf)).toBe("Bass Cut");
  });

  it("reordering the top level moves a whole section, contents and all", () => {
    seed();
    reorderTop("eq", 1, 0);
    const moved = loadFxBank("eq").rows[0];
    expect(isGroup(moved) && moved.name === "COLOUR" && moved.items.length === 2).toBe(true);
  });

  it("a new section lands at the end, empty", () => {
    seed();
    addFxSection("eq", "DROPS");
    const last = loadFxBank("eq").rows.at(-1);
    expect(isGroup(last) && last.name === "DROPS" && last.items.length).toBe(0);
  });

  describe("the chain bank", () => {
    it("saving overwrites a same-name chain in place rather than adding a second", () => {
      saveChainPreset("Mine", 4, ["reverb"]);
      saveChainPreset("Mine", 3, ["comp"]);
      expect(loadChainPresets().length).toBe(1);
      expect(loadChainPresets()[0]).toMatchObject({ stems: 3, kinds: ["comp"] });
    });

    it("deleting a saved chain removes it", () => {
      saveChainPreset("Mine", 4, ["reverb"]);
      deleteChainPreset("Mine");
      expect(loadChainPresets()).toEqual([]);
    });
  });
});

// ★ THE CHAIN'S STEMS FILTER ITS PRESETS (operator, 2026-12-16: "if the chain is V then only V presets
// show and so on"). Chain bits: 1 DRUM 2 BASS 4 VOICE 8 INST.
describe("presetFitsStems — which saved presets a chain's menu shows", () => {
  const D = 1, B = 2, V = 4;
  it("a V chain shows V presets and not D ones", () => {
    expect(presetFitsStems(V, V)).toBe(true);
    expect(presetFitsStems(D, V)).toBe(false);
  });
  it("a preset sharing any stem with the chain shows", () => {
    expect(presetFitsStems(D | V, V)).toBe(true);
    expect(presetFitsStems(B, D | B)).toBe(true);
  });
  it("an untagged preset (saved on the master, or before tagging) shows on every chain", () => {
    expect(presetFitsStems(undefined, V)).toBe(true);
    expect(presetFitsStems(0, D)).toBe(true);
  });
  it("the master, or a chain taking no stems, shows everything", () => {
    for (const p of [undefined, 0, D, V, D | B]) expect(presetFitsStems(p, 0)).toBe(true);
  });
  it("saving tags a preset with its chain's stems; the master saves it untagged", () => {
    for (const k in store) delete store[k];
    saveFxPreset("reverb", "Vox Hall", { mix: 0.3 }, V);
    saveFxPreset("reverb", "Room", { mix: 0.2 });
    expect(loadFxPresets("reverb")).toEqual([
      { name: "Vox Hall", params: { mix: 0.3 }, stems: V },
      { name: "Room", params: { mix: 0.2 } },
    ]);
  });
});
