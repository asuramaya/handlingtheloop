// GROOVE — a pad clip's feel (Ableton's Groove Pool, Live 12 manual §14.1.1; the MPC's swing):
//  - QUANTIZE (0–100%): pull each hit toward its nearest BASE line first;
//  - SWING (50–75%, the MPC's measure): every second BASE step is moved later — at 50 straight, at 66 a
//    triplet feel — and the time between is stretched piecewise, so a hit between the lines keeps its
//    place in the feel instead of snapping;
//  - RANDOM (0–100%): humanized timing, up to ±½ a BASE step at 100%.
//
// ★ RANDOM, IN A ROOM. Live rolls fresh dice for every note. Here the dice are seeded by the clip, the
// hit and the PASS (session.ts mix32): every pass of a loop gets a different nudge — it breathes —
// and every board computes the same nudges, so the room hears one performance, not five.
//
// Pure, applied at playback (studio.ts padClipHits) and by the export the same way: the recorded notes
// are never rewritten, so a groove is a setting you can change or take off.

import { PPQ } from "../clock/songClock";
import { mix32 } from "./session";

export interface Groove {
  /** The grid the groove works on: a 1/16 (240) or a 1/8 (480). */
  base: number;
  swing: number;
  quantize: number;
  random: number;
}

export const NO_GROOVE: Groove = { base: PPQ / 4, swing: 50, quantize: 0, random: 0 };

export function normalizeGroove(v: unknown): Groove | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Partial<Groove>;
  const n = (x: unknown, d: number, lo: number, hi: number) => (typeof x === "number" && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d);
  const g: Groove = { base: o.base === PPQ / 2 ? PPQ / 2 : PPQ / 4, swing: n(o.swing, 50, 50, 75), quantize: n(o.quantize, 0, 0, 100), random: n(o.random, 0, 0, 100) };
  return g.swing === 50 && g.quantize === 0 && g.random === 0 ? null : g;
}

/** A string's 32-bit hash (for seeding the groove's dice by clip and hit id). */
export function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/** Where a hit at loop tick `tick` sounds under groove `g` on pass `pass` (seed: the clip and hit). */
export function grooveTick(tick: number, g: Groove | null | undefined, seed: number, pass: number): number {
  if (!g) return tick;
  const b = g.base;
  let t = tick;
  if (g.quantize > 0) t += (Math.round(t / b) * b - t) * (g.quantize / 100);
  if (g.swing !== 50) {
    // Piecewise over each PAIR of steps [0, 2b): the second step's line moves from b to 2b·swing.
    const pair = 2 * b;
    const k = Math.floor(t / pair);
    const p = t - k * pair;
    const mid = pair * (g.swing / 100);
    t = k * pair + (p < b ? (p / b) * mid : mid + ((p - b) / b) * (pair - mid));
  }
  if (g.random > 0) t += (mix32(seed, pass) / 4294967296 - 0.5) * b * (g.random / 100);
  return Math.max(0, Math.round(t));
}
