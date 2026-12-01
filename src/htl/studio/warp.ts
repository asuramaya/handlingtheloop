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
export const warpStoreKey = (bakeKey: string, speed: number) => `warp:${WARP_FORMAT}:${bakeKey}|${speed}`;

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
