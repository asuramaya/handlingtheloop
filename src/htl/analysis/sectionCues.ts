// SECTION CUES (operator, 2026-12-07, on using the sections in the DJ flow: "yes"). The analysed
// sections, put on the hot-cue pads the DJ already uses — only on EMPTY pads, never over one of
// theirs — and a pad that sits on a section start says which section it is.
import { SECTION_SHORT, type SectionName } from "./sectionNames";

interface GridLike {
  phrases?: Float32Array | readonly number[];
  phraseNames?: readonly SectionName[];
}

/** Which empty slot (of `slots`, in order) gets which section start. One cue per section, in track
 *  order, skipping a section start at the very top of the track (the track's own start needs no pad)
 *  and any start that already has a pad on it. Stops when the empty pads run out. */
export function sectionCuePlan(g: GridLike | null | undefined, cues: readonly (number | null)[], slots: readonly number[], taken: (slot: number) => boolean = (s) => cues[s] != null): { slot: number; t: number }[] {
  const starts = g?.phrases ? Array.from(g.phrases) : [];
  const out: { slot: number; t: number }[] = [];
  const free = slots.filter((s) => !taken(s));
  const near = (t: number) => cues.some((c) => c != null && Math.abs(c - t) < 0.05);
  for (const t of starts) {
    if (!free.length) break;
    if (t < 0.5 || near(t)) continue;
    out.push({ slot: free.shift()!, t });
  }
  return out;
}

/** The short name of the section a cue sits on (within 50 ms of its start), or null. */
export function sectionAt(g: GridLike | null | undefined, t: number | null): string | null {
  if (t == null || !g?.phrases || !g.phraseNames) return null;
  const ph = g.phrases;
  for (let i = 0; i < ph.length; i++) if (Math.abs(ph[i] - t) < 0.05) return g.phraseNames[i] ? SECTION_SHORT[g.phraseNames[i]] : null;
  return null;
}
