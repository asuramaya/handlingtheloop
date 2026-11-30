import { describe, expect, it } from "vitest";
import { SCRATCH_WORKLET_SRC } from "./scratchWorklet";

// Operator, 2026-11-15: "using the jog wheel on super tiny movements i get clicks click click popping
// as it tries to play tiny samples". Runs the real worklet source (shims as in scratchMicro.test.ts)
// through a slow, stop-start controller nudge and measures the two things a click is made of:
//   • KINKS: the waveform's second difference. Motion that snaps on and off at full level bends the
//     signal abruptly; a real cartridge's output scales with stylus speed, so near standstill it is
//     quiet and the edges are soft.
//   • A HELD SAMPLE while parked: a stopped head kept outputting the last sample it read, a DC step
//     under the still platter that then lurched when motion resumed or the hand let go.

const SR = 48000;
const Q = 128;
const TICK = 0.0025 * SR; // one jog tick = 2.5 ms of audio

type Node = { port: { onmessage: (e: { data: unknown }) => void }; process: (i: unknown[], o: Float32Array[][]) => boolean };

function make(): Node {
  const g = globalThis as Record<string, unknown>;
  g.sampleRate = SR;
  let P: (new (o: unknown) => Node) | null = null;
  g.AudioWorkletProcessor = class {
    port = { onmessage: null as unknown, postMessage() {} };
  };
  g.registerProcessor = (_n: string, c: new (o: unknown) => Node) => (P = c);
  delete g.__htlPcm;
  new Function(SCRATCH_WORKLET_SRC)();
  const LEN = SR * 30;
  // A full-scale mid tone plus a DC-free low partial: the kind of material a nudge sits in.
  const tone = new Float32Array(LEN).map((_, i) => Math.sin(i / 20) * 0.4 + Math.sin(i / 300) * 0.4);
  (g.__htlPcm as Map<string, unknown>).set("A", { gL: [tone], gR: [tone], length: LEN, pcmScale: 1 });
  return new P!({ processorOptions: { deckId: "A" } });
}

/** A slow hand on the jog: single ticks 30-60 ms apart, with stillness between bursts. */
function run(): { kink: number; parkedRms: number; playKink: number } {
  const w = make();
  const post = (m: Record<string, unknown>) => w.port.onmessage({ data: m });
  const start = SR * 5;
  post({ type: "start", pos: start });
  let pos = start;
  const ticksAt: number[] = [];
  let t = 20;
  for (let burst = 0; burst < 6; burst++) {
    for (let k = 0; k < 4; k++) {
      ticksAt.push(t);
      t += 30 + ((burst * 7 + k * 13) % 30);
    }
    t += 250; // the hand rests
  }
  const out = [new Float32Array(Q), new Float32Array(Q)];
  const all: number[] = [];
  const parked: number[] = [];
  let ti = 0;
  let lastTick = -1;
  const msQ = (Q / SR) * 1000;
  for (let ms = 0; ms < t + 300; ms += msQ) {
    while (ti < ticksAt.length && ticksAt[ti] <= ms) {
      pos += TICK;
      post({ type: "move", pos, dtMs: lastTick >= 0 ? ticksAt[ti] - lastTick : 0, ts: ticksAt[ti], hw: true });
      lastTick = ticksAt[ti++];
    }
    w.process([], [out]);
    const sinceTick = ms - lastTick;
    for (let i = 0; i < Q; i++) {
      all.push(out[0][i]);
      if (lastTick >= 0 && sinceTick > 120) parked.push(out[0][i]); // well into a rest
    }
  }
  let kink = 0;
  for (let i = 2; i < all.length; i++) kink = Math.max(kink, Math.abs(all[i] - 2 * all[i - 1] + all[i - 2]));
  const parkedRms = Math.sqrt(parked.reduce((s, v) => s + v * v, 0) / Math.max(1, parked.length));
  // reference: the same material played straight at 1x
  let playKink = 0;
  for (let i = start + 2; i < start + SR; i++) {
    const s = (j: number) => Math.sin(j / 20) * 0.4 + Math.sin(j / 300) * 0.4;
    playKink = Math.max(playKink, Math.abs(s(i) - 2 * s(i - 1) + s(i - 2)));
  }
  return { kink, parkedRms, playKink };
}

describe("tiny jog movements do not click (operator, 2026-11-15)", () => {
  const r = run();
  it("reports", () => {
    console.log(`kink ${r.kink.toFixed(5)} (1x playback ${r.playKink.toFixed(5)}), parked rms ${r.parkedRms.toFixed(5)}`);
  });
  it("a parked head is silent, not a held sample", () => {
    expect(r.parkedRms).toBeLessThan(0.01);
  });
  it("no bend in a slow nudge is sharper than ordinary playback of the same material", () => {
    expect(r.kink).toBeLessThanOrEqual(r.playKink * 1.05);
  });
});
