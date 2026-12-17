import { describe, expect, it } from "vitest";
import { chainTakesPad } from "./SampleEditor";

// Chain bits = StemPicker bits: 1 DRUM, 2 BASS, 4 VOICE, 8 INST.
const D = 1, B = 2, V = 4, I = 8;

describe("chainTakesPad — which chains a pad's route menu offers (operator, 2026-12-16: only matching chains)", () => {
  it("the operator's case: a drum pad is not offered a vocals-only chain, nor a vocal pad a drums-only one", () => {
    expect(chainTakesPad(V, D)).toBe(false);
    expect(chainTakesPad(D, V)).toBe(false);
  });
  it("a pad sharing any stem with the chain is offered", () => {
    expect(chainTakesPad(V, V)).toBe(true);
    expect(chainTakesPad(D | B, B | I)).toBe(true);
  });
  it("a whole-mix pad (no stems picked) holds every stem, so every chain takes it", () => {
    for (const c of [D, B, V, I, D | V, 15]) expect(chainTakesPad(c, 0)).toBe(true);
  });
  it("a chain taking no stems (a send, the MIC chain) takes any pad", () => {
    for (const p of [0, D, V, B | I]) expect(chainTakesPad(0, p)).toBe(true);
  });
});
