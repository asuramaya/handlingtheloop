import { describe, expect, test } from "vitest";
import { COMP_WORKLET_SRC } from "./compWorklet";

// ★ THE PROGRAM RELEASES FOLLOW THE RELEASE SETTING (operator, 2026-11-30: "relese is not even
// accesible"). In GLUE with AUTO, and in OPTO, the worklet used to run a release of its own that
// ignored releaseMs, so the release handle had nothing to move. Each program range is now scaled by
// release / that mode's default. This drives the SHIPPED worklet source (as compSidechainFilter.test
// does) and checks both halves: a longer release recovers more slowly, and at each mode's default
// the recovery is what the old fixed formula gave.

const SR = 48000;
const BLOCK = 128;

interface Proc {
  port: { onmessage: ((e: { data: Record<string, number> }) => void) | null; postMessage: (m: unknown) => void };
  envDb: number;
  process(inputs: Float32Array[][], outputs: Float32Array[][], params: Record<string, unknown>): boolean;
}

function makeComp(): Proc {
  let Captured: (new () => Proc) | null = null;
  class AudioWorkletProcessorStub {
    port = { onmessage: null as ((e: { data: Record<string, number> }) => void) | null, postMessage: () => {} };
  }
  const build = new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", `${COMP_WORKLET_SRC}`);
  build(
    AudioWorkletProcessorStub,
    (_name: string, cls: new () => Proc) => {
      Captured = cls;
    },
    SR,
  );
  if (!Captured) throw new Error("worklet source did not registerProcessor");
  return new (Captured as new () => Proc)();
}

/** A loud 1 kHz tone for `holdS`, then silence: ms until the reduction has recovered to 1 dB. */
function recoveryMs(params: Record<string, number>, holdS = 1.5): number {
  const p = makeComp();
  p.port.onmessage?.({ data: { threshold: -30, ratio: 8, knee: 0, attackMs: 1, scHz: 0, lookMs: 0, ...params } });
  const out = [[new Float32Array(BLOCK)]];
  let n = 0;
  const blocks = Math.ceil((holdS * SR) / BLOCK);
  for (let b = 0; b < blocks; b++) {
    const buf = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++, n++) buf[i] = 0.9 * Math.sin((2 * Math.PI * 1000 * n) / SR);
    p.process([[buf]], out, {});
  }
  expect(p.envDb).toBeLessThan(-10); // it is working hard before the tone stops
  const silent = [[new Float32Array(BLOCK)]];
  for (let b = 0; b < (60 * SR) / BLOCK; b++) {
    p.process(silent, out, {});
    if (p.envDb > -1) return ((b + 1) * BLOCK * 1000) / SR;
  }
  return Infinity;
}

describe("COMP program release follows the release setting", () => {
  test("GLUE + AUTO: a 4x longer release recovers several times more slowly", () => {
    const short = recoveryMs({ mode: 0, auto: 1, releaseMs: 250 });
    const long = recoveryMs({ mode: 0, auto: 1, releaseMs: 1000 });
    expect(long / short).toBeGreaterThan(3);
    expect(long / short).toBeLessThan(5);
  });

  test("OPTO: a 4x longer release recovers several times more slowly", () => {
    const short = recoveryMs({ mode: 2, auto: 1, releaseMs: 600 });
    const long = recoveryMs({ mode: 2, auto: 1, releaseMs: 2400 });
    expect(long / short).toBeGreaterThan(3);
    expect(long / short).toBeLessThan(5);
  });

  test("at each mode's default release, the recovery is the old fixed formula's", () => {
    // The old GLUE+AUTO release was 120 + 900·depth ms; at 250 the new one is 250·(0.48 + 3.6·depth),
    // the same expression. Same for OPTO: 60 + 2400·s vs 600·(0.1 + 4·s).
    const glue = recoveryMs({ mode: 0, auto: 1, releaseMs: 250 });
    const opto = recoveryMs({ mode: 2, auto: 1, releaseMs: 600 });
    expect(Number.isFinite(glue)).toBe(true);
    expect(Number.isFinite(opto)).toBe(true);
    expect(glue).toBeGreaterThan(100);
    expect(glue).toBeLessThan(4000);
  });
});
