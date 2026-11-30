import { describe, expect, it } from "vitest";
import { STRETCH_WORKLET_SRC } from "./stretchWorklet";

// A STEM SET LANDING UNDER A PLAYING DECK (operator, 2026-11-25: "the current song briefly resets and
// plays … so it overlaps and makes unwanted noise"). The deck used to hand the engine the stems and then
// a hard `start` at the playhead: the queued output thrown away and the grains restarted with no fade.
// The set is the same audio at the same position, so the swap must be inaudible: the waveform runs on
// without a jump. Runs the REAL worklet source on a sine whose four "stems" sum to the mix.

const SR = 48000;
const Q = 128;
type W = { onMsg: (d: Record<string, unknown>) => void; process: (i: unknown[], o: Float32Array[][]) => boolean };
function make(): W {
  const g = globalThis as Record<string, unknown>;
  g.sampleRate = SR;
  let P: (new (o: unknown) => W) | null = null;
  g.AudioWorkletProcessor = class { port = { onmessage: null as unknown, postMessage() {} }; };
  g.registerProcessor = (_n: string, c: new (o: unknown) => W) => (P = c);
  new Function(STRETCH_WORKLET_SRC)();
  return new P!({ processorOptions: { deckId: "A" }, numberOfOutputs: 1 });
}
const LEN = SR * 10;
const mix = new Float32Array(LEN);
for (let i = 0; i < LEN; i++) mix[i] = 0.5 * Math.sin((2 * Math.PI * 220 * i) / SR);
const quarter = mix.map((v) => v / 4); // four equal stems sum back to the mix

/** Worst sample-to-sample jump in the output around a stem swap made `how`. */
function worstJump(how: "seamless" | "restart"): number {
  const w = make();
  w.onMsg({ type: "config", frame: 1024, search: 200, stride: 2, transient: true, aa: true });
  w.onMsg({ type: "loadPcm", gL: [mix], gR: [mix], length: LEN, int16: false });
  w.onMsg({ type: "speed", value: 1 });
  w.onMsg({ type: "pitch", value: 1 });
  w.onMsg({ type: "start", offset: 1 });
  const o = [[new Float32Array(Q), new Float32Array(Q)]];
  for (let i = 0; i < 300; i++) w.process([], o);
  const out: number[] = [];
  for (let b = 0; b < 40; b++) {
    if (b === 20) {
      w.onMsg({ type: "loadPcm", gL: [quarter, quarter, quarter, quarter], gR: [quarter, quarter, quarter, quarter], length: LEN, int16: false, seamless: how === "seamless" });
      // the old Deck.setStems: a hard start at the clock's position right after the swap
      if (how === "restart") w.onMsg({ type: "start", offset: 1 + (300 + 20) * Q / SR });
    }
    w.process([], o);
    out.push(...o[0][0]);
  }
  let worst = 0;
  for (let i = 1; i < out.length; i++) worst = Math.max(worst, Math.abs(out[i] - out[i - 1]));
  return worst;
}

describe("stretch worklet — a stem set swapped in under a playing deck", () => {
  // A 220 Hz sine at 0.5 moves at most 2π·220·0.5/48000 ≈ 0.0144 a sample.
  it("plays straight through: no jump bigger than the sine's own slope", () => {
    expect(worstJump("seamless")).toBeLessThan(0.02);
  });
  it("(the old load-then-start did jump — the noise the operator heard)", () => {
    expect(worstJump("restart")).toBeGreaterThan(0.05);
  });
});
