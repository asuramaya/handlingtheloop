// ARRANGEMENT TEMPO — Live's tempo automation on the master track (Live 12 ch. 21, "Automation and
// Editing Envelopes": the song tempo is automatable like any parameter), as a function, like the rest
// of the transport (§6 I3).
//
// The song carries TEMPO POINTS: [tick, bpm], each a step at a bar line, held until the next. The
// transport's tempo map (songClock.ts) is BUILT from them — so every board integrates the same tempo
// curve and lands on the same beat with no message at a change. Steps at bars, not ramps: the clock's
// map is piecewise-constant, which keeps tick ↔ ms exact.
//
// ★ THE LOOP BRACE. Song time T runs straight on while the arrangement POSITION wraps (loop.ts). The
// tempo follows the POSITION — the loop plays its own tempo changes on every pass — so the clock's map
// is the arrangement's tempo curve UNROLLED through the passes, in T. It is unrolled up to a bound
// (MAX_UNROLLED points); past it the last tempo holds — a 1-bar loop with one change in it still runs
// ~1000 passes exactly.
//
// ★ OVERRIDE (Live's Re-Enable Automation). A hand on the tempo, or a scene's tempo, overrides the
// points for the room (`tempoAutoOff`); Re-Enable brings them back. Either way the transport is
// re-anchored in the same op, so the playhead never jumps.

import type { TempoPoint } from "../clock/songClock";
import { MAX_BPM, MIN_BPM } from "../clock/songClock";
import { type LoopBrace, looping } from "./loop";

export type TempoAuto = readonly (readonly [tick: number, bpm: number])[];

export const MAX_TEMPO_POINTS = 256;
export const MAX_UNROLLED = 2048;

/** A stored tempo field → valid points (sorted, one per tick, on bar lines, tempos in range) or undefined. */
export function normalizeTempoAuto(v: unknown, tpb: number): TempoAuto | undefined {
  if (!Array.isArray(v)) return undefined;
  const byTick = new Map<number, number>();
  for (const p of v) {
    if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const t = Math.max(0, Math.round(p[0] / tpb) * tpb);
    byTick.set(t, Math.min(MAX_BPM, Math.max(MIN_BPM, Math.round(p[1] * 100) / 100)));
  }
  const out = [...byTick].sort((a, b) => a[0] - b[0]).slice(0, MAX_TEMPO_POINTS);
  return out.length ? out : undefined;
}

/** The tempo at arrangement position `tick`: the last point at or before it (before the first: the first). */
export function tempoAt(auto: TempoAuto, tick: number): number {
  let bpm = auto[0][1];
  for (const [t, b] of auto) if (t <= tick) bpm = b;
  return bpm;
}

/** Set (bpm) or remove (null) the point at `tick` (snapped to its bar). */
export function setTempoPoint(auto: TempoAuto | undefined, tick: number, bpm: number | null, tpb: number): TempoAuto | undefined {
  const t = Math.max(0, Math.round(tick / tpb) * tpb);
  const rest = (auto ?? []).filter(([x]) => x !== t);
  return normalizeTempoAuto(bpm === null ? rest : [...rest, [t, bpm]], tpb);
}

/** The arrangement's tempo map (no loop): steps where the tempo CHANGES. */
export function arrangementMap(auto: TempoAuto, tpb: number): TempoPoint[] {
  const out: TempoPoint[] = [{ bar: 0, bpm: auto[0][1] }];
  for (const [t, b] of auto) if (t > 0 && b !== out[out.length - 1].bpm) out.push({ bar: t / tpb, bpm: b });
  return out;
}

/**
 * The CLOCK's map, in song time T: the arrangement map until the brace's end, then each pass of the
 * brace playing the tempo curve of [start, end) again. Bars may be fractional (a brace need not sit
 * on bar lines). Without a loop it is the arrangement map.
 */
export function unrolledMap(auto: TempoAuto, tpb: number, loop: LoopBrace | null, anchorTick: number, max = MAX_UNROLLED): TempoPoint[] {
  const arr = arrangementMap(auto, tpb);
  if (!looping(loop, anchorTick)) return arr;
  const len = loop.end - loop.start;
  const out: TempoPoint[] = arr.filter((p) => p.bar * tpb < loop.end);
  const push = (T: number, bpm: number) => {
    if (bpm !== out[out.length - 1].bpm) out.push({ bar: T / tpb, bpm });
  };
  // Inside one pass: the tempo at the brace's start, then each change between start and end.
  const inner = auto.filter(([t]) => t > loop.start && t < loop.end);
  const atStart = tempoAt(auto, loop.start);
  if (!inner.length) {
    push(loop.end, atStart); // one tempo inside the brace: from the first wrap on, that is all there is
    return out;
  }
  for (let k = 0; out.length < max; k++) {
    const base = loop.end + k * len; // pass k+1 begins here, playing position loop.start
    push(base, atStart);
    for (const [t, b] of inner) push(base + (t - loop.start), b);
  }
  return out;
}

/** The ticks in (from, to) where the map's tempo changes — where a sounding voice must be re-planned. */
export function tempoCuts(map: readonly TempoPoint[], tpb: number, from: number, to: number): number[] {
  const out: number[] = [];
  for (let i = 1; i < map.length; i++) {
    const t = map[i].bar * tpb;
    if (t > from && t < to) out.push(t);
  }
  return out;
}

/** A hit cut at the tempo changes inside it: each piece starts where the last stopped, further into the content. */
export function splitHit<H extends { tick: number; maxTicks: number; into?: number }>(h: H, cuts: readonly number[]): H[] {
  const inside = cuts.filter((c) => c > h.tick && c < h.tick + h.maxTicks);
  if (!inside.length) return [h];
  const edges = [h.tick, ...inside, h.tick + h.maxTicks];
  return edges.slice(0, -1).map((a, i) => ({ ...h, tick: a, into: (h.into ?? 0) + (a - h.tick), maxTicks: edges[i + 1] - a }));
}
