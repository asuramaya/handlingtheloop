import { describe, expect, it } from "vitest";
import { NO_PUSH, keyHzOf, pushTempoGrid, type BarRef } from "./tempoPush";

function device(kind: "gate" | "mod" | "eq") {
  const calls: string[] = [];
  const d: Record<string, unknown> = { calls };
  if (kind !== "eq") d.setSyncBpm = (b: number) => calls.push(`bpm ${b}`);
  if (kind === "gate") d.setGrid = (g: BarRef | null) => calls.push(`grid ${g ? `${g.at}/${g.bar}` : "null"}`);
  return d as typeof d & { calls: string[] };
}

describe("pushTempoGrid — the deck pushes tempo/grid to its synced FX (cd162078)", () => {
  it("pushes bpm and grid to devices that take them, and leaves others alone", () => {
    const gate = device("gate"), mod = device("mod"), eq = device("eq");
    pushTempoGrid([eq, gate, mod], 128, { at: 10, bar: 4 }, NO_PUSH);
    expect(gate.calls).toEqual(["bpm 128", "grid 10/4"]);
    expect(mod.calls).toEqual(["bpm 128"]);
    expect(eq.calls).toEqual([]);
  });

  it("★ the defect's own scenario: the tempo changes while NO panel is open, and the gate still hears it", () => {
    // Nothing here is a view: the caller is the engine's sync tick. Before the fix the only callers
    // of setSyncBpm/setGrid were the viz rAF loops, so with the panel unmounted this never happened.
    const gate = device("gate");
    let memo = pushTempoGrid([gate], 120, { at: 0, bar: 0 }, NO_PUSH);
    memo = pushTempoGrid([gate], 132, { at: 0, bar: 0 }, memo); // tempo fader moved
    expect(gate.calls).toEqual(["bpm 120", "grid 0/0", "bpm 132", "grid 0/0"]);
  });

  it("pushes nothing while nothing changes (a steady deck costs nothing)", () => {
    const gate = device("gate");
    let memo = pushTempoGrid([gate], 120, { at: 0, bar: 0 }, NO_PUSH);
    for (let i = 0; i < 50; i++) memo = pushTempoGrid([gate], 120, { at: 0, bar: 0 }, memo);
    expect(gate.calls).toHaveLength(2);
  });

  it("float jitter in the recomputed bar line is NOT a change (barGridCtx recomputes `at` every call)", () => {
    const gate = device("gate");
    let memo = pushTempoGrid([gate], 120, { at: 10, bar: 2 }, NO_PUSH);
    memo = pushTempoGrid([gate], 120.00000001, { at: 10 + 3e-9, bar: 2 - 1e-10 }, memo);
    expect(gate.calls).toHaveLength(2);
  });

  it("a new bar line, a seek or a re-gridded track is a change and is pushed", () => {
    const gate = device("gate");
    let memo = pushTempoGrid([gate], 120, { at: 0, bar: 0 }, NO_PUSH);
    memo = pushTempoGrid([gate], 120, { at: 2, bar: 1 }, memo);
    memo = pushTempoGrid([gate], 120, null, memo); // grid lost
    expect(gate.calls.slice(2)).toEqual(["bpm 120", "grid 2/1", "bpm 120", "grid null"]);
  });

  it("a device added by a chain edit gets the CURRENT values at once, without waiting for a tempo change", () => {
    const gate = device("gate");
    let memo = pushTempoGrid([gate], 120, { at: 0, bar: 0 }, NO_PUSH);
    const added = device("gate");
    memo = pushTempoGrid([gate, added], 120, { at: 0, bar: 0 }, memo);
    expect(added.calls).toEqual(["bpm 120", "grid 0/0"]);
  });

  it("a deck with no beatgrid pushes no tempo (null is not a BPM), but still pushes 'no grid'", () => {
    const gate = device("gate");
    pushTempoGrid([gate], null, null, NO_PUSH);
    expect(gate.calls).toEqual(["grid null"]);
  });
});

describe("the KEY rides the same push (NoiseFx's TONAL layer, formerly set from NoiseViz's render loop)", () => {
  const noise = () => {
    const calls: string[] = [];
    return { calls, setSyncBpm: (b: number) => calls.push(`bpm ${b}`), setGrid: () => calls.push("grid"), setKeyHz: (h: number) => calls.push(`key ${h.toFixed(2)}`) };
  };
  it("keyHzOf: the tonic in the C2 octave; no key = 0", () => {
    expect(keyHzOf({ tonic: 0 })).toBeCloseTo(65.41, 2); // C2
    expect(keyHzOf({ tonic: 9 })).toBeCloseTo(110, 1); // A2
    expect(keyHzOf(null)).toBe(0);
  });
  it("a key change with NO panel open reaches the device; an unchanged key is not re-pushed", () => {
    const d = noise();
    const g = { at: 1, bar: 2 };
    let m = pushTempoGrid([d], 120, g, NO_PUSH, keyHzOf({ tonic: 0 }));
    expect(d.calls).toContain("key 65.41");
    d.calls.length = 0;
    m = pushTempoGrid([d], 120, g, m, keyHzOf({ tonic: 0 }));
    expect(d.calls).toEqual([]);
    pushTempoGrid([d], 120, g, m, keyHzOf({ tonic: 2 })); // the deck pitched up a whole tone
    expect(d.calls).toContain(`key ${keyHzOf({ tonic: 2 }).toFixed(2)}`);
  });
});
