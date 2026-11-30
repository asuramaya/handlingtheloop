import { useSyncExternalStore } from "react";
import type { Pyramid } from "../analysis/analyze";

// Each deck's waveform (its LOD pyramid) and the track it belongs to, for surfaces outside the deck
// lanes that draw a track's shape — the queue's mix lane (MixQueuePanel). App publishes it whenever a
// deck's meta changes; readers get the same object until it does.
export type DeckWave = { videoId: string | null; pyramid: Pyramid | null };
type Waves = { A: DeckWave; B: DeckWave };

const EMPTY: DeckWave = { videoId: null, pyramid: null };
let waves: Waves = { A: EMPTY, B: EMPTY };
const subs = new Set<() => void>();

export function setDeckWave(id: "A" | "B", videoId: string | null, pyramid: Pyramid | null): void {
  const cur = waves[id];
  if (cur.videoId === videoId && cur.pyramid === pyramid) return;
  waves = { ...waves, [id]: { videoId, pyramid } };
  subs.forEach((f) => f());
}

export function useDeckWaves(): Waves {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => waves,
    () => waves,
  );
}

/** Level (0..1) of `pyr` in each of `cols` equal slices of [t0, t1] seconds; 0 outside the track.
 *
 *  ★ AVERAGE, NOT PEAK, AND SCALED TO THE TRACK'S TYPICAL LOUDNESS (operator, 2026-11-25: the whole-track
 *  lane read as a solid barcode). A mastered track's PEAK is near full scale in almost every slice, so
 *  max-per-column drew one flat block. The mean envelope per slice, divided by the 95th percentile of
 *  the slices and eased (^1.6), shows the shape: breakdowns dip, drops stand up. */
export function peaksIn(pyr: Pyramid, t0: number, t1: number, cols: number): Float32Array {
  const out = new Float32Array(Math.max(0, cols));
  if (!(cols > 0) || !(t1 > t0) || !pyr.levels.length) return out;
  const sr = pyr.sampleRate;
  const perCol = ((t1 - t0) * sr) / cols;
  let lvl = pyr.levels[0];
  for (const l of pyr.levels) if (l.bucket <= perCol) lvl = l;
  const n = lvl.max.length;
  for (let c = 0; c < cols; c++) {
    const a = Math.floor((t0 * sr + c * perCol) / lvl.bucket);
    const b = Math.max(a + 1, Math.floor((t0 * sr + (c + 1) * perCol) / lvl.bucket));
    let sum = 0;
    let k = 0;
    for (let i = Math.max(0, a); i < Math.min(n, b); i++) {
      sum += (Math.abs(lvl.min[i]) + Math.abs(lvl.max[i])) / 2;
      k++;
    }
    out[c] = k ? sum / k : 0;
  }
  const sorted = Array.from(out).filter((v) => v > 0).sort((x, y) => x - y);
  const ref = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
  if (ref > 0) for (let c = 0; c < cols; c++) out[c] = Math.min(1, Math.pow(out[c] / ref, 1.6));
  return out;
}
