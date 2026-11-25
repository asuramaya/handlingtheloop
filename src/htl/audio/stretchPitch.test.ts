import { describe, expect, it } from "vitest";
import { STRETCH_WORKLET_SRC } from "./stretchWorklet";

// KEY MATCH IS A PITCH SHIFT THROUGH THIS WORKLET (operator, 2026-11-25: "key match appears to be
// broken"). The deck sends pitch = 2^(semis/12) with key lock on, and the worklet must sound that far
// up or down at the same tempo. This plays a 440 Hz sine through the REAL worklet source and measures
// the frequency that comes out.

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
const LEN = SR * 12;
const sine = new Float32Array(LEN);
for (let i = 0; i < LEN; i++) sine[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / SR);

/** Frequency of what the worklet plays at `speed` and `pitch` (zero crossings over 2 s). */
function heard(cfg: Record<string, unknown>, speed: number, pitch: number): number {
  const w = make();
  w.onMsg({ type: "config", transient: true, aa: true, ...cfg });
  w.onMsg({ type: "loadPcm", gL: [sine], gR: [sine], length: LEN, int16: false });
  w.onMsg({ type: "speed", value: speed });
  w.onMsg({ type: "pitch", value: pitch });
  w.onMsg({ type: "start", offset: 1 });
  const o = [[new Float32Array(Q), new Float32Array(Q)]];
  for (let i = 0; i < 400; i++) w.process([], o); // past the de-zipper and the declick
  const n = Math.round((SR * 2) / Q);
  const out = new Float32Array(n * Q);
  for (let b = 0; b < n; b++) {
    w.process([], o);
    out.set(o[0][0], b * Q);
  }
  let x = 0;
  for (let i = 1; i < out.length; i++) if (out[i - 1] < 0 && out[i] >= 0) x++;
  return x / 2;
}

const semis = (n: number) => Math.pow(2, n / 12);

describe("stretch worklet — a key shift is heard", () => {
  // The configs the app actually sends (AudioEngine.stretchCfg and the Settings quality tiers), WSOLA
  // (WSOLA, the default engine). The phase vocoder measured 505 Hz for a +2 shift (494 expected, ~0.4
  // semitone sharp) on 2026-11-25, the same before 5cb6c39 and 18113b3; open, not pinned here. A config without `frame`/`search` is a search range of 0, which no deck
  // ever runs with.
  const ENGINES = [
    ["wsola balanced", { frame: 1024, search: 200, stride: 2 }],
    ["wsola hifi", { frame: 2048, search: 300, stride: 1 }],
  ] as const;
  for (const [name, cfg] of ENGINES) {
    it(`${name}: +2 semitones with key lock on plays at 494 Hz, not 440`, () => {
      expect(heard(cfg, 1, semis(2))).toBeCloseTo(440 * semis(2), -1);
    });
    it(`${name}: −5 semitones with key lock on, at a faster tempo`, () => {
      expect(heard(cfg, 1.06, semis(-5))).toBeCloseTo(440 * semis(-5), -1);
    });
    it(`${name}: no shift stays at 440`, () => {
      expect(heard(cfg, 1, 1)).toBeCloseTo(440, -1);
    });
  }
});
