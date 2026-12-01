// WARP — a clip plays at the SONG's tempo at its OWN pitch (Ableton's warping), by baking it through
// htl's own stretch engine (stretchWorklet.ts: WSOLA, key-locked) OFFLINE, once per tempo (docs/
// daw-layer.md §5: "materialize at the arrangement's tempo"). Measured first (scripts/clocklab/
// warplab.mjs): a 120 BPM click train with a 440 Hz tone, warped to 90–160 BPM, keeps 440 Hz and puts
// every click within 1–3 ms of the new grid. Two engine facts the bake has to work around, both measured:
//  - port messages reach a worklet in an OfflineAudioContext only between render quanta: suspend at
//    the first quantum, post, let them land, resume;
//  - the engine's output lags the source by a few ms that DEPEND ON THE RATIO, and it fades in at the
//    start. So the source gets WARP_PAD of silence in front (the fade happens in silence, the first
//    transient survives), and the lag is calibrated once per ratio with an impulse and trimmed off.
//
// Until a clip's warp is baked it plays VARISPEED (tempo right, pitch shifted): readiness never gates
// time (§6 I4). Pad hits stay varispeed always — a pad's pitch is part of its sound.

/** Bumped when the warp bake changes (pad, calibration, the engine's algorithm): stored warps of an
 *  older format are simply not found — re-baked, never mixed with new ones. */
export const WARP_FORMAT = 1;

/** Where a warp is stored (the bake store's IndexedDB, bakeStore.ts): it cannot collide with a stem
 *  key (`${videoId}:${modelId}`) or a bake (`bake:` …). */
export const warpStoreKey = (bakeKey: string, speed: number | string) => `warp:${WARP_FORMAT}:${bakeKey}|${speed}`;

/** Cross-fade length at a marker-map bake's seams (samples). */
export const WARP_XFADE = 128;
/** How far before each marker a seam's cross-fade ENDS (s): room for the engine's lag to wander. */
export const WARP_GUARD_SEC = 0.005;

/** Lead-in silence in front of a warped source (s). */
export const WARP_PAD_SEC = 0.1;
/** Where the calibration impulse sits after the pad (s). */
export const WARP_CAL_AT_SEC = 0.05;

/** The stretch ratio for a clip of `srcBpm` in a song at `songBpm`, rounded so tempos share bakes;
 *  null when it needs no warp (or the engine cannot do it). */
export function warpSpeed(songBpm: number, srcBpm: number | undefined, min = 0.25, max = 4): number | null {
  if (!srcBpm || !(songBpm > 0)) return null;
  const s = Math.round((songBpm / srcBpm) * 1000) / 1000;
  return Math.abs(s - 1) < 0.0005 || s < min || s > max ? null : s;
}

/** From a calibration render: the OUTPUT sample where the source's (post-pad) start lands. */
export function warpTrim(impulseOnsetOut: number, speed: number, sampleRate: number): number {
  return Math.max(0, Math.round(impulseOnsetOut - (WARP_CAL_AT_SEC * sampleRate) / speed));
}

/** The first sample whose |value| rises past `threshold` (an impulse's onset), or -1. */
export function onsetIndex(x: Float32Array, threshold = 0.4): number {
  for (let k = 0; k < x.length; k++) if (Math.abs(x[k]) > threshold) return k;
  return -1;
}

// ── WARP MARKERS (Live 12 ch. 9.2): a moment of the audio pinned to a beat ───────────────────────
//
// A clip's audio maps onto its content's ticks by a piecewise-linear WARP MAP: the content's start
// (0 s ↔ tick 0), then each marker [sec into the source, tick into the content], then on past the last
// marker at the clip's own tempo (srcBpm). Between two markers the audio is stretched evenly — so a
// drifting live take is pinned beat by beat. No markers = one straight line at srcBpm (what every clip
// played before markers existed). The markers are ONE field of the clip (an LWW setpoint like any other:
// the room converges on one map), validated here, so a bad map never reaches a voice.

export type WarpMarker = readonly [sec: number, tick: number];
export type WarpMarkers = readonly WarpMarker[];

/** At most this many markers on a clip. */
export const MAX_WARP_MARKERS = 256;
const SEC_EPS = 0.002; // two markers closer than this in the audio are one moment
const PPQ_W = 960;

/** A stored warp field → a valid marker list (sorted, strictly increasing in BOTH time and ticks, past
 *  the start), or undefined (none / garbage). Seconds to 0.1 ms, ticks whole. */
export function normalizeWarp(v: unknown): WarpMarkers | undefined {
  if (!Array.isArray(v)) return undefined;
  const pts = v
    .filter((p): p is [number, number] => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
    .map(([s, t]) => [Math.round(s * 1e4) / 1e4, Math.round(t)] as [number, number])
    .filter(([s, t]) => s >= SEC_EPS && t > 0)
    .sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  let ls = 0;
  let lt = 0;
  for (const [s, t] of pts) {
    if (s - ls < SEC_EPS || t <= lt) continue; // out of order with its neighbour: dropped
    out.push([s, t]);
    ls = s;
    lt = t;
    if (out.length >= MAX_WARP_MARKERS) break;
  }
  return out.length ? out : undefined;
}

/** The map's points: the start, then the markers. */
const pointsOf = (markers: WarpMarkers | undefined): WarpMarkers => [[0, 0], ...(markers ?? [])];
const ticksPerSec = (srcBpm: number) => (srcBpm * PPQ_W) / 60;

/** Where content tick `tick` sits in the source (s). */
export function secAtTick(srcBpm: number, markers: WarpMarkers | undefined, tick: number): number {
  const p = pointsOf(markers);
  let i = 0;
  while (i + 1 < p.length && p[i + 1][1] <= tick) i++;
  if (i + 1 < p.length) {
    const [s0, t0] = p[i];
    const [s1, t1] = p[i + 1];
    return s0 + ((tick - t0) * (s1 - s0)) / (t1 - t0);
  }
  const [s, t] = p[p.length - 1];
  return s + (tick - t) / ticksPerSec(srcBpm);
}

/** Which content tick plays the source's moment `sec`. */
export function tickAtSec(srcBpm: number, markers: WarpMarkers | undefined, sec: number): number {
  const p = pointsOf(markers);
  let i = 0;
  while (i + 1 < p.length && p[i + 1][0] <= sec) i++;
  if (i + 1 < p.length) {
    const [s0, t0] = p[i];
    const [s1, t1] = p[i + 1];
    return t0 + ((sec - s0) * (t1 - t0)) / (s1 - s0);
  }
  const [s, t] = p[p.length - 1];
  return t + (sec - s) * ticksPerSec(srcBpm);
}

/** The map cut into straight pieces over content ticks [from, to): each piece's ticks and source secs. */
export function warpPieces(srcBpm: number, markers: WarpMarkers | undefined, from: number, to: number): { t0: number; t1: number; s0: number; s1: number }[] {
  const cuts = [from, ...pointsOf(markers).map(([, t]) => t).filter((t) => t > from && t < to), to];
  const out: { t0: number; t1: number; s0: number; s1: number }[] = [];
  for (let k = 0; k + 1 < cuts.length; k++) {
    const [t0, t1] = [cuts[k], cuts[k + 1]];
    if (t1 > t0) out.push({ t0, t1, s0: secAtTick(srcBpm, markers, t0), s1: secAtTick(srcBpm, markers, t1) });
  }
  return out;
}

/** A clip's natural length on the grid: where the END of its audio lands. */
export const warpedTicks = (srcBpm: number, markers: WarpMarkers | undefined, durSec: number) => Math.round(tickAtSec(srcBpm, markers, durSec));

/** A short stable key for a marker list (bake keys, voice signatures). */
export const warpKey = (markers: WarpMarkers | undefined) => (markers?.length ? markers.map(([s, t]) => `${s}@${t}`).join(",") : "");

/**
 * The OFFLINE bake of a marker map at the song's tempo: each straight piece of the map is stretched
 * on its own, at its own ratio, and the pieces are laid end to end on the song grid. Output sample
 * boundaries come from ABSOLUTE ticks (never accumulated), so no seam drifts. Ratios are rounded like
 * warpSpeed's (bakes and calibrations shared). Null when a piece is beyond the engine's range.
 */
export function warpBakePlan(
  srcBpm: number,
  markers: WarpMarkers | undefined,
  songBpm: number,
  durSec: number,
  sr: number,
  min = 0.25,
  max = 4,
): { speed: number; srcFrom: number; srcTo: number; outFrom: number; outTo: number }[] | null {
  const end = tickAtSec(srcBpm, markers, durSec);
  const outSecPerTick = 60 / songBpm / PPQ_W;
  const plan: { speed: number; srcFrom: number; srcTo: number; outFrom: number; outTo: number }[] = [];
  for (const p of warpPieces(srcBpm, markers, 0, end)) {
    const outFrom = Math.round(p.t0 * outSecPerTick * sr);
    const outTo = Math.round(p.t1 * outSecPerTick * sr);
    const srcFrom = Math.round(p.s0 * sr);
    const srcTo = Math.round(p.s1 * sr);
    if (outTo <= outFrom || srcTo <= srcFrom) continue;
    const speed = Math.round(((srcTo - srcFrom) / (outTo - outFrom)) * 1000) / 1000;
    if (!(speed >= min && speed <= max)) return null;
    const last = plan[plan.length - 1];
    if (last && last.speed === speed && last.srcTo === srcFrom && last.outTo === outFrom) {
      last.srcTo = srcTo; // one ratio across a marker: one piece, no seam
      last.outTo = outTo;
    } else plan.push({ speed, srcFrom, srcTo, outFrom, outTo });
  }
  return plan.length ? plan : null;
}

/**
 * Lay rendered pieces end to end into one buffer of `n` samples. Piece k's `data` begins `guard + xf`
 * samples BEFORE its outFrom (stretched from the real audio there) and ends at its outTo. Neighbours
 * cross-fade over `xf` samples that end `guard` samples BEFORE each marker: a marker sits on a
 * transient, and the piece that begins there carries it whole — even when the engine places it a
 * millisecond or two early (measured: its lag wanders that much around the calibration) — never
 * blended with the previous piece's smear of it. The first piece does not fade in.
 */
export function stitchPieces(pieces: readonly { outFrom: number; outTo: number; data: Float32Array }[], n: number, xf: number, guard = 0): Float32Array {
  const out = new Float32Array(n);
  pieces.forEach((p, k) => {
    const first = k === 0;
    const last = k === pieces.length - 1;
    const a = p.outFrom - guard - xf; // where its data begins
    const end = last ? p.outTo : p.outTo - guard; // the next piece takes over here
    for (let i = 0; i < p.data.length; i++) {
      const o = a + i;
      if (o < 0 || o >= n || o >= end) continue;
      if (first && o < p.outFrom) continue;
      let w = 1;
      if (!first && o < a + xf) w = (o - a + 0.5) / xf; // fading in, before the seam
      if (!last && o >= end - xf) w = Math.min(w, (end - o - 0.5) / xf); // fading out, before the next
      out[o] += p.data[i] * w;
    }
  });
  return out;
}

/**
 * AUTO-WARP: walking the take in time order, each transient at `onsets` (s) that plays within a third
 * of a `grid` step of a grid line is pinned ONTO that line — judged under the map AS PINNED SO FAR, so
 * the walk follows a drifting take (each marker re-anchors what comes after it at the clip's tempo),
 * and drift that piles up over many beats never pushes a later beat out of reach. A line takes the
 * first transient that reaches it; transients far from every line are left alone; existing markers stay.
 */
export function quantizeOnsets(srcBpm: number, markers: WarpMarkers | undefined, onsets: readonly number[], grid: number): WarpMarkers {
  let m: WarpMarkers = markers ?? [];
  for (const sec of [...onsets].sort((a, b) => a - b)) {
    if (!(sec > SEC_EPS) || m.some(([s]) => Math.abs(s - sec) < SEC_EPS)) continue;
    const t = tickAtSec(srcBpm, m, sec);
    const line = Math.round(t / grid) * grid;
    if (line <= 0 || Math.abs(t - line) > grid / 3 || m.some(([, x]) => x === line)) continue;
    m = normalizeWarp([...m, [sec, line]]) ?? m;
  }
  return m;
}

/**
 * Where the transients are (s): a rise in short-time energy well above the recent level — the
 * analysis auto-warp pins. Mono `x` at `sr`; one onset per `minGapSec`.
 */
export function detectOnsets(x: Float32Array, sr: number, minGapSec = 0.06): number[] {
  const hop = Math.max(1, Math.round(sr * 0.005));
  const frames = Math.floor(x.length / hop);
  const e = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let s = 0;
    for (let i = f * hop; i < (f + 1) * hop; i++) s += x[i] * x[i];
    e[f] = Math.sqrt(s / hop);
  }
  let peak = 0;
  for (const v of e) peak = Math.max(peak, v);
  const out: number[] = [];
  let last = -Infinity;
  let avg = 0;
  for (let f = 1; f < frames; f++) {
    const rise = e[f] - e[f - 1];
    if (rise > 0.1 * peak && e[f] > 2 * avg + 0.02 * peak && (f * hop) / sr - last >= minGapSec) {
      // The onset is the first sample of the frame that rose — refined to where |x| first passes half
      // that frame's level, so the marker sits on the attack, not 5 ms late.
      let k = (f - 1) * hop;
      const th = e[f] * 0.5;
      while (k < (f + 1) * hop && Math.abs(x[k]) < th) k++;
      const t = k / sr;
      out.push(t);
      last = t;
    }
    avg = 0.9 * avg + 0.1 * e[f];
  }
  return out;
}
