// AUTOMATION — a track's level drawn over time (Ableton's arrangement automation, Live 12 manual ch. 21
// "Automation and Editing Envelopes"): breakpoints, straight lines between them; moving the fader by
// hand while a track has automation OVERRIDES it (Live lights an LED; "Re-Enable Automation" brings it
// back).
//
// In a room: the breakpoints are one field of the track and the override another — song data, so every
// board rides the same envelope and a hand on the fader overrides it for everyone (it is the song's
// level that was moved), until someone re-enables it. The envelope is in ARRANGEMENT position, so it
// loops with the loop brace like the clips do.

/** [tick, level] breakpoints, sorted by tick. Level is linear gain (1 = unity). */
export type Envelope = [number, number][];

export const MAX_POINTS = 256;

/** What can be automated on a track, its document fields, and its range. */
export type AutoParam = "gain" | "pan";
export const AUTO: Record<AutoParam, { field: "autoGain" | "autoPan"; off: "autoOff" | "autoPanOff"; min: number; max: number }> = {
  gain: { field: "autoGain", off: "autoOff", min: 0, max: 1.5 },
  pan: { field: "autoPan", off: "autoPanOff", min: -1, max: 1 },
};

export function normalizeEnvelope(v: unknown, max = 1.5, min = 0): Envelope | null {
  if (!Array.isArray(v)) return null;
  const out: Envelope = [];
  for (const p of v) {
    if (!Array.isArray(p) || typeof p[0] !== "number" || typeof p[1] !== "number" || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    out.push([Math.max(0, Math.round(p[0])), Math.min(max, Math.max(min, p[1]))]);
  }
  out.sort((a, b) => a[0] - b[0]);
  return out.length ? out.slice(0, MAX_POINTS) : null;
}

/** The envelope's level at `tick`: straight lines between points, flat before the first and after the last. */
export function envelopeAt(e: Envelope, tick: number): number {
  if (tick <= e[0][0]) return e[0][1];
  const last = e[e.length - 1];
  if (tick >= last[0]) return last[1];
  let lo = 0;
  let hi = e.length - 1;
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1;
    if (e[m][0] <= tick) lo = m;
    else hi = m;
  }
  const [t0, v0] = e[lo];
  const [t1, v1] = e[hi];
  return t1 === t0 ? v1 : v0 + ((v1 - v0) * (tick - t0)) / (t1 - t0);
}

/** Insert or move a point (one per tick); remove with `level === null`. */
export function setPoint(e: Envelope | null, tick: number, level: number | null, min = 0, max = 1.5): Envelope | null {
  const t = Math.max(0, Math.round(tick));
  const rest = (e ?? []).filter(([x]) => x !== t);
  if (level !== null) rest.push([t, level]);
  return normalizeEnvelope(rest, max, min);
}
