// FIXING A GRID BY HAND (operator, 2026-11-18: "sync is misaligned … make it flawless", and from the
// coordinator: when a track's grid is wrong, make it correctable rather than silently off).
//
// The two ways a tracked grid is wrong on real material, measured with scripts/synclab/earlab, are
// whole: the beat lines on the off-beat (half a beat out: an off-beat hat or bass won the tracker,
// still seen on synthetic material and in places on a slowed-down Stardust), or the bar's "1" on the
// wrong beat. Neither can be detected reliably from the audio alone: the low band cannot tell a
// kick from a bass note (v5's automatic half-beat flip moved correct grids). So the fix is a
// press: move the lines half a beat, or move the "1" by a beat. Both are exact on a dynamic grid
// (the half-way points between the tracked beats, not a comb), and SYNC re-locks to the new lines.
import type { Beatgrid } from "../analysis/analyze";

/** The grid moved half a beat later: every line to the half-way point to the next (the last one
 *  half its own interval on). The downbeat index is kept, so the bar moves with its beats. */
export function shiftGridHalfBeat(g: Beatgrid): Beatgrid {
  const out: Beatgrid = { ...g, firstBeat: g.firstBeat + g.interval / 2 };
  const b = g.beats;
  if (b && b.length >= 2) {
    const n = b.length;
    const nb = new Float32Array(n);
    for (let i = 0; i < n; i++) nb[i] = b[i] + (i + 1 < n ? b[i + 1] - b[i] : b[i] - b[i - 1]) / 2;
    out.beats = nb;
  }
  return out;
}

/** The bar's "1" moved to the next beat (the lines stay where they are). */
export function shiftGridDownbeat(g: Beatgrid): Beatgrid {
  const bpb = g.beatsPerBar ?? 4;
  return { ...g, downbeat: (((g.downbeat ?? 0) + 1) % bpb + bpb) % bpb };
}
