import { describe, expect, it } from "vitest";
import { STRETCH_WORKLET_SRC } from "./stretchWorklet";

// WHERE THE AUDIO IS AGAINST WHERE THE DECK'S CLOCK SAYS IT IS.
//
// Operator, 2026-11-18: "sync has problems with phasing and alignment … lock and sync fails on edge
// cases". SYNC, quantize and the grid all work on Deck.position(), a clock (startOffset + elapsed ×
// rate). The sound comes out of this worklet. Whatever the worklet does that the clock does not know
// about is phase error no loop can see. This runs the REAL worklet source on a click track and reads
// each click's arrival against the clock's prediction, in ms (+ = the audio is late).
//
// Measured before the fixes here:
//   • a SEEK while playing landed 5.85 ms later than a START, on every engine and rate: the seat
//     happened after a ~6 ms declick fade the clock never waited for. Every hot cue, beat jump and
//     SYNC engage/re-align seek on a playing deck left the audio that far behind its own grid.
//   • the phase vocoder with key lock ON sat a RATE-DEPENDENT few ms off (hifi +2.1 ms at 1.06,
//     -4.4 ms at 0.92; balanced +1.1 / -2.2): the frame read at the clock is heard centred N/2
//     output samples later. Two synced decks at different rates were off by the difference.
// WSOLA (the default engine) with key lock on carried the same kind of rate-dependent bias, over a
// musical bed: balanced +0.95 / +0.91 / -2.71 ms at 1.03 / 1.06 / 0.94 (worst -5.6), hifi +2.1 / +2.1 /
// -4.4 (worst -8.6). A score pull toward the clock in the grain search did not move it (tried
// 0.05-0.4). Two causes (operator, 2026-11-18, the second report: "from the start they are off and
// they do not stay synced"; earlab measured the same 3-4 ms between two real decks): the grain read
// at the clock is heard centred FS/2 later (fixed as the PV was), and an attack in a searched grain's
// overlap tail was played early, then again on the clock (now the whole grain is checked for an
// onset). After: balanced +0.18 / +0.31 / -0.36 (worst -0.68), hifi +0.34 / +0.64 / -0.68. And a
// seek over digital silence no longer parks the grain at -SEARCH (a score tie keeps it on the clock).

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
const LEN = SR * 20;
const sig = new Float32Array(LEN);
const CLICK = 0.5;
for (let t = 0; t < LEN; t += SR * CLICK) for (let k = 0; k < 48; k++) sig[t + k] = Math.exp(-k / 8) * (k % 2 ? -0.9 : 0.9);
// The same clicks over a MUSICAL BED (a chord + a little noise), so no stretch of the signal is
// digital silence: what a real track hands the WSOLA search.
const bed = new Float32Array(LEN);
{
  let s = 7;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  for (let i = 0; i < LEN; i++) {
    const t = i / SR;
    bed[i] = 0.05 * (Math.sin(2 * Math.PI * 110 * t) + Math.sin(2 * Math.PI * 138.6 * t) + Math.sin(2 * Math.PI * 164.8 * t)) + 0.01 * rnd() + sig[i];
  }
}

function clicks(out: Float32Array): number[] {
  const at: number[] = [];
  let last = -1e9;
  for (let i = 0; i < out.length; i++) if (Math.abs(out[i]) > 0.25 && i - last > SR * 0.1) { at.push(i); last = i; }
  return at;
}

function run(cfg: Record<string, unknown>, rate: number, keylock: boolean, mode: "start" | "seek", src: Float32Array = sig, secs = 3) {
  const w = make();
  w.onMsg({ type: "config", transient: true, aa: true, ...cfg });
  w.onMsg({ type: "loadPcm", gL: [src], gR: [src], length: LEN, int16: false });
  w.onMsg({ type: "speed", value: rate });
  w.onMsg({ type: "pitch", value: keylock ? 1 : rate });
  const o = [[new Float32Array(Q), new Float32Array(Q)]];
  w.onMsg({ type: "start", offset: 1.0 });
  for (let i = 0; i < 40; i++) w.process([], o); // the de-zipper settles before anything is measured
  const total = Math.round((SR * secs) / Q);
  const out = new Float32Array(total * Q);
  const off = 5.13;
  if (mode === "start") w.onMsg({ type: "start", offset: off });
  else w.onMsg({ type: "seek", offset: off });
  for (let b = 0; b < total; b++) {
    w.process([], o);
    out.set(o[0][0], b * Q);
  }
  const errs: number[] = [];
  for (const f of clicks(out)) {
    if (f / SR < 0.08) continue; // the re-seat fade itself
    const src = off + (f / SR) * rate;
    const c = Math.round(src / CLICK) * CLICK;
    errs.push(((f - ((c - off) / rate) * SR) / SR) * 1000);
  }
  const mean = errs.reduce((a, c) => a + c, 0) / Math.max(1, errs.length);
  return { n: errs.length, mean, min: Math.min(...errs), max: Math.max(...errs) };
}

describe("stretch worklet: the audio lands where the deck clock says", () => {
  const WSOLA = { frame: 1024, search: 200, stride: 2 };
  it("a seek while playing lands where a start does (was 5.85 ms late)", () => {
    for (const cfg of [WSOLA, { engine: "pv", frame: 1024, search: 200, stride: 2 }])
      for (const rate of [1, 0.92]) {
        const a = run(cfg, rate, false, "start");
        const b = run(cfg, rate, false, "seek");
        // WSOLA's own grain seating moves a click by up to a few ms either way; the PV is exact.
        expect(Math.abs(b.mean - a.mean), `${JSON.stringify(cfg)} @${rate}`).toBeLessThan(cfg === WSOLA ? 1 : 0.2);
      }
  });
  it("WSOLA with key lock on is on the clock at any rate, over a musical bed (was +2.1 / -4.4 ms, worst -8.6)", () => {
    for (const cfg of [WSOLA, { frame: 2048, search: 300, stride: 1 }])
      for (const rate of [1.03, 1.06, 0.94]) {
        const r = run(cfg, rate, true, "start", bed, 12);
        expect(Math.abs(r.mean), `wsola ${cfg.frame} @${rate}`).toBeLessThan(1);
        expect(Math.max(Math.abs(r.min), Math.abs(r.max)), `wsola ${cfg.frame} @${rate} worst`).toBeLessThan(2);
      }
  }, 60_000);
  it("the phase vocoder with key lock on is on the clock at any rate (was +2.1 / -4.4 ms)", () => {
    for (const frame of [1024, 2048])
      for (const rate of [1.06, 0.92]) {
        const r = run({ engine: "pv", frame, search: 200, stride: 2 }, rate, true, "start");
        expect(Math.abs(r.mean), `pv ${frame} @${rate}`).toBeLessThan(1.5);
      }
  });
});

describe("LAB: stretch worklet audio vs the deck clock", () => {
  // The full matrix (engines × rates × key lock × start/seek, and WSOLA over a musical bed). LAB=1 to print.
  it.skipIf(!process.env.LAB)("prints the matrix", () => {
    const rows: string[] = ["", "  engine        rate  keylock  event   n   meanMs  minMs  maxMs"];
    const engines: [string, Record<string, unknown>][] = [
      ["wsola bal", { frame: 1024, search: 200, stride: 2 }],
      ["pv balanced", { engine: "pv", frame: 1024, search: 200, stride: 2 }],
      ["pv hifi", { engine: "pv", frame: 2048, search: 300, stride: 1 }],
    ];
    for (const [name, cfg] of engines)
      for (const rate of [1, 1.06, 0.92])
        for (const kl of [true, false])
          for (const mode of ["start", "seek"] as const) {
            const r = run(cfg, rate, kl, mode);
            rows.push(`  ${name.padEnd(12)} ${rate.toFixed(2).padStart(5)}  ${String(kl).padEnd(7)}  ${mode.padEnd(6)} ${String(r.n).padStart(2)}  ${r.mean.toFixed(2).padStart(6)} ${r.min.toFixed(2).padStart(6)} ${r.max.toFixed(2).padStart(6)}`);
          }
    rows.push("", "  WSOLA over a musical bed, 12 s, start", "  engine        rate  keylock   n   meanMs  minMs  maxMs");
    for (const [name, cfg] of [engines[0], ["wsola hifi", { frame: 2048, search: 300, stride: 1 }] as [string, Record<string, unknown>]])
      for (const rate of [1, 1.03, 1.06, 0.94])
        for (const kl of [true, false]) {
          const r = run(cfg, rate, kl, "start", bed, 12);
          rows.push(`  ${name.padEnd(12)} ${rate.toFixed(2).padStart(5)}  ${String(kl).padEnd(7)} ${String(r.n).padStart(3)}  ${r.mean.toFixed(2).padStart(6)} ${r.min.toFixed(2).padStart(6)} ${r.max.toFixed(2).padStart(6)}`);
        }
    console.log(rows.join("\n"));
  }, 120_000);
});
