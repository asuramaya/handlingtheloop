// Offline analysis run once per loaded track:
//   - an LOD peak pyramid (mipmap of min/max + 3-band energy) so one waveform
//     viewport can zoom continuously from the whole track down to a few samples
//   - a beatgrid (bpm + first-beat phase + interval) for sync / loops / grid
// All single-pass / O(n) so it stays snappy even for long mixes.
import { isSectionName, type SectionName } from "./sectionNames";
import { FFT, hannPeriodic } from "../stems/fft";
import { detectBeats } from "./beats";

export interface PyramidLevel {
  bucket: number; // samples per bucket at this level
  min: Float32Array;
  max: Float32Array;
  low: Float32Array; // band energy, normalised 0..1
  mid: Float32Array;
  high: Float32Array;
}

export interface Pyramid {
  sampleRate: number;
  length: number; // samples
  levels: PyramidLevel[]; // level 0 = finest
  /** ★ THE BALANCE THE NORMALISATION THREW AWAY. `low/mid/high` are each divided by their OWN
   *  peak, which is right for DYNAMICS — a track with quiet highs still shows their contour
   *  instead of a flat line — but it erases the fact that real music carries far more energy
   *  low than high. Every band ends up peaking at exactly 1.0, so anything that COMPARES bands
   *  (the layered renderer picks the loudest per column) sees a tie that the physics never had,
   *  and the high band wins constantly: a bass-heavy track paints as a wall of the high colour.
   *  One number cannot carry both facts, so the peaks ride along and the renderer decides how
   *  much balance to restore. Ratios relative to the loudest band, so it is scale-free and
   *  always [x, y, z] with at least one 1. Optional: a pyramid built before this (or a remote
   *  stem view, which has no band data at all) simply leaves it undefined and reads as today. */
  bandPeaks?: [number, number, number];
}

export interface Beatgrid {
  bpm: number; // representative tempo (best-fit slope over the tracked beats)
  firstBeat: number; // seconds to first beat (constant-grid intercept)
  interval: number; // seconds per beat (constant-grid slope)
  // Dynamic grid: the actual tracked beat times (seconds), which flex with the
  // music's tempo. Absent when DP beat tracking couldn't run (very short clips);
  // consumers then fall back to the uniform firstBeat + k·interval comb. Use the
  // beat-query helpers below rather than reading this directly.
  beats?: Float32Array;
  // Downbeat (musical "1") detection: index in `beats[]` of the first downbeat —
  // beats at downbeat, downbeat+beatsPerBar, … start a bar. Lets the grid bold
  // real bar lines and lets sync align bars, not just beats. Assumes 4/4.
  downbeat?: number;
  beatsPerBar?: number;
  // Section (phrase) boundaries: times (s) of variable-length section starts, found via a
  // chroma self-similarity matrix + checkerboard novelty (structure.ts) — NOT a fixed 8/16/32-
  // bar period; sections can be any length, matching how a real track's structure actually
  // repeats. Drives phrase markers on the grid and phrase-jump. Absent on short/structureless
  // tracks. `phraseLabels` is the SAME length, parallel array: rekordbox-style repeat-section
  // letters (A/B/C/D…) — a segment similar enough to an earlier one reuses that letter instead
  // of minting a new one. `phraseBars` is now a diagnostic (median segment length in bars),
  // kept only as Deck.phraseJump's fallback jump distance once `phrases` runs out.
  phrases?: Float32Array;
  phraseLabels?: string[];
  /** What each section IS (sectionNames.ts): Intro / Verse / Build / Chorus / Break / Bridge / Outro.
   *  Parallel to `phrases`. Absent on grids from before v9 (the lane shows the letter then). */
  phraseNames?: SectionName[];
  phraseBars?: number;
  // Loudness-trimmed CONTENT bounds (seconds): where real energy starts after a quiet
  // intro and ends before a fade/dead tail — derived from the broadband loudness envelope.
  // The auto-mixer anchors mix-in/out to these so it never blends into silence or sits on a
  // dead intro. Absent on short/structureless tracks (fall back to 0 / duration).
  firstSound?: number;
  lastSound?: number;
  /** ★ What the analyser decided, so it can be SEEN (operator, 2026-11-18): "constant" = one tempo,
   *  one comb (beats.constantFit; the tracked beats only chose the phase); "dynamic" = the tracked,
   *  smoothed beats (live drums, ramps, mixes). Absent on grids from before v6. */
  gridKind?: "constant" | "dynamic";
  /** The constant comb was moved half a beat off the tracker's majority onto the kick (beats.ts,
   *  KICK_SIDE_FLIP_LOW). An automatic choice: X moves it back if it is wrong. */
  gridMoved?: boolean;
  /** Moved by hand on this device (audio/gridShift.ts): lines by `ms`, the bar's 1 by `bar` beats.
   *  Absent on an analysed grid; the lane shows it and one press restores the analysis. */
  edit?: { ms: number; halves: number; bar: number };
}

export interface KeyInfo {
  tonic: number; // pitch class 0=C … 11=B
  mode: "major" | "minor";
  name: string; // "C", "Am", "F#m"
  camelot: string; // Camelot wheel code, "8B" / "8A"
}

export interface TrackAnalysis {
  bpm: number | null;
  beatgrid: Beatgrid | null;
  key: KeyInfo | null;
  pyramid: Pyramid;
  /** Perceptual energy 0..1 — see trackEnergy. Shared to D1 alongside bpm/key. */
  energy: number;
}

// The minimal slice of AudioBuffer the analysers actually touch. Accepting this
// (rather than AudioBuffer) lets the whole analysis run in a Web Worker, which has
// no AudioBuffer — we hand it plain channel arrays wrapped in this shape. A real
// AudioBuffer satisfies it structurally, so main-thread callers are unchanged.
export interface AudioLike {
  sampleRate: number;
  length: number;
  numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

const BASE_BUCKET = 256; // finest pyramid resolution (samples per bucket)

function lpAlpha(fc: number, sr: number): number {
  return 1 - Math.exp((-2 * Math.PI * fc) / sr);
}

/** Build the LOD pyramid: level 0 from the buffer, coarser levels by halving. */
export function computePyramid(buffer: AudioLike): Pyramid {
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  return computePyramidFromChannels(ch0, ch1, buffer.sampleRate);
}

/** Same pyramid, from raw planar channels — usable off the main thread (the stem
 *  worker has Float32 channels, not an AudioBuffer). */
export function computePyramidFromChannels(ch0: Float32Array, ch1: Float32Array | null, sr: number): Pyramid {
  const n = ch0.length;

  const count = Math.max(1, Math.ceil(n / BASE_BUCKET));
  const min = new Float32Array(count);
  const max = new Float32Array(count);
  const low = new Float32Array(count);
  const mid = new Float32Array(count);
  const high = new Float32Array(count);

  const aLow = lpAlpha(200, sr);
  const aMid = lpAlpha(2000, sr);
  let lp200 = 0;
  let lp2000 = 0;
  let bMin = 1;
  let bMax = -1;
  let lSum = 0;
  let mSum = 0;
  let hSum = 0;
  let cnt = 0;
  let bi = 0;
  let maxLow = 1e-9;
  let maxMid = 1e-9;
  let maxHigh = 1e-9;

  for (let i = 0; i < n; i++) {
    const s = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
    lp200 += aLow * (s - lp200);
    lp2000 += aMid * (s - lp2000);
    const lo = lp200;
    const md = lp2000 - lp200;
    const hi = s - lp2000;
    if (s < bMin) bMin = s;
    if (s > bMax) bMax = s;
    lSum += lo * lo;
    mSum += md * md;
    hSum += hi * hi;
    cnt++;
    if (cnt >= BASE_BUCKET || i === n - 1) {
      const l = Math.sqrt(lSum / cnt);
      const m = Math.sqrt(mSum / cnt);
      const h = Math.sqrt(hSum / cnt);
      min[bi] = bMin;
      max[bi] = bMax;
      low[bi] = l;
      mid[bi] = m;
      high[bi] = h;
      if (l > maxLow) maxLow = l;
      if (m > maxMid) maxMid = m;
      if (h > maxHigh) maxHigh = h;
      bi++;
      bMin = 1;
      bMax = -1;
      lSum = mSum = hSum = 0;
      cnt = 0;
    }
  }
  for (let i = 0; i < count; i++) {
    low[i] /= maxLow;
    mid[i] /= maxMid;
    high[i] /= maxHigh;
  }
  // The pre-normalisation peaks, as ratios of the loudest band — the only surviving record of
  // how the track's energy was ACTUALLY distributed. See Pyramid.bandPeaks.
  const peakMax = Math.max(maxLow, maxMid, maxHigh) || 1;
  const bandPeaks: [number, number, number] = [maxLow / peakMax, maxMid / peakMax, maxHigh / peakMax];

  const levels: PyramidLevel[] = [{ bucket: BASE_BUCKET, min, max, low, mid, high }];
  while (levels[levels.length - 1].min.length > 1) {
    const prev = levels[levels.length - 1];
    const pc = prev.min.length;
    const nc = Math.ceil(pc / 2);
    const lvl: PyramidLevel = {
      bucket: prev.bucket * 2,
      min: new Float32Array(nc),
      max: new Float32Array(nc),
      low: new Float32Array(nc),
      mid: new Float32Array(nc),
      high: new Float32Array(nc),
    };
    for (let i = 0; i < nc; i++) {
      const a = i * 2;
      const b = Math.min(pc - 1, a + 1);
      lvl.min[i] = Math.min(prev.min[a], prev.min[b]);
      lvl.max[i] = Math.max(prev.max[a], prev.max[b]);
      lvl.low[i] = (prev.low[a] + prev.low[b]) * 0.5;
      lvl.mid[i] = (prev.mid[a] + prev.mid[b]) * 0.5;
      lvl.high[i] = (prev.high[a] + prev.high[b]) * 0.5;
    }
    levels.push(lvl);
  }

  return { sampleRate: sr, length: n, levels, bandPeaks };
}

/** Lightweight min/max-only LOD pyramid for stem waveforms. Stems are coloured
 *  per-stem (not by frequency band), so this skips the band split — ~3× cheaper
 *  than computePyramid, keeping the one-time cost low when stems arrive. The
 *  low/mid/high arrays are present (zeroed) only to satisfy the shared type. */
export function computeStemPyramid(ch0: Float32Array, ch1: Float32Array | null, sr: number): Pyramid {
  const n = ch0.length;
  const count = Math.max(1, Math.ceil(n / BASE_BUCKET));
  const min = new Float32Array(count);
  const max = new Float32Array(count);
  let bMin = 1;
  let bMax = -1;
  let cnt = 0;
  let bi = 0;
  for (let i = 0; i < n; i++) {
    const s = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
    if (s < bMin) bMin = s;
    if (s > bMax) bMax = s;
    if (++cnt >= BASE_BUCKET || i === n - 1) {
      min[bi] = bMin;
      max[bi] = bMax;
      bi++;
      bMin = 1;
      bMax = -1;
      cnt = 0;
    }
  }
  const zeros = (k: number) => new Float32Array(k);
  const levels: PyramidLevel[] = [{ bucket: BASE_BUCKET, min, max, low: zeros(count), mid: zeros(count), high: zeros(count) }];
  while (levels[levels.length - 1].min.length > 1) {
    const prev = levels[levels.length - 1];
    const pc = prev.min.length;
    const nc = Math.ceil(pc / 2);
    const lvl: PyramidLevel = { bucket: prev.bucket * 2, min: zeros(nc), max: zeros(nc), low: zeros(nc), mid: zeros(nc), high: zeros(nc) };
    for (let i = 0; i < nc; i++) {
      const a = i * 2;
      const b = Math.min(pc - 1, a + 1);
      lvl.min[i] = Math.min(prev.min[a], prev.min[b]);
      lvl.max[i] = Math.max(prev.max[a], prev.max[b]);
    }
    levels.push(lvl);
  }
  return { sampleRate: sr, length: n, levels };
}

/**
 * Beatgrid = a tracked beat sequence (dynamic grid) + a best-fit constant grid.
 * Delegates to the DP beat tracker (analysis/beats.ts), which is far more robust
 * than a single global tempo+phase: it follows real tempo drift so the grid
 * doesn't walk off the beats over a long track or when the deck's rate changes.
 * `detectBeatgridUniform` (below) is the legacy single-tempo detector, kept as a
 * last-ditch fallback for clips too short for the tracker.
 */
export function detectBeatgrid(buffer: AudioLike): Beatgrid | null {
  return detectBeats(buffer) ?? detectBeatgridUniform(buffer);
}

// ----------------------------- beat queries -------------------------------
// Helpers over a Beatgrid that prefer the dynamic `beats[]` when present and
// fall back to the uniform comb otherwise, so a caller does not have to care which kind of grid it
// holds.
//
// ★ "EVERYTHING GOES THROUGH THESE" IS NOT SOMETHING THIS COMMENT CAN PROMISE, and it used to. It
// said sync, snapping and the grid renderer all come through here so the two kinds behave
// identically — a closed-world claim about its own callers, which is exactly the sentence a reader
// uses to decide not to check. GamepadEngine did its own `firstBeat + k·interval` and was a
// median 0.094 beats away from everyone else (57 of the 76 real grids in the local cache have
// positions where the comb and the tracked beats are more than a quarter-beat apart). The two
// descriptions are NOT interchangeable and that is the entire reason these functions exist.
//
// The distinction worth carrying: `interval` as a DURATION — a loop length, a beat's worth of
// seconds — is fine anywhere. `firstBeat + k·interval` as a POSITION is the defect, because it
// answers a different question from `beats[]` on most real material.

/** Index of the beat at-or-before time `t` in the dynamic array (binary search).
 *  Returns -1 if `t` precedes the first tracked beat. */
export function beatIndexBefore(beats: Float32Array, t: number): number {
  let lo = 0;
  let hi = beats.length - 1;
  if (t < beats[0]) return -1;
  if (t >= beats[hi]) return hi;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (beats[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Local tempo DEVIATION at time `t`: how much faster (+) or slower (−) the beats run RIGHT HERE
 *  vs the grid's average, as a fraction (0 = on-tempo, +0.05 = 5% faster locally). Read from the
 *  dynamic `beats[]` over a ±2-beat window (smooths per-beat jitter); returns 0 for a uniform grid
 *  (no rubato info) or an out-of-range `t`. The SYNC loop feeds `masterDev − slaveDev` forward as a
 *  rate trim so the slave ANTICIPATES rubato instead of chasing it. Clamped to ±0.5 (reject glitches). */
export function localTempoDev(g: Beatgrid, t: number): number {
  const beats = g.beats;
  if (!beats || beats.length < 3 || !(g.interval > 0)) return 0;
  const i = beatIndexBefore(beats, t);
  if (i < 0) return 0;
  const W = 2; // ±2 beats → a 4-beat span, steadier than a single inter-beat interval
  const lo = Math.max(0, i - W);
  const hi = Math.min(beats.length - 1, i + W);
  if (hi - lo < 1) return 0;
  const localInterval = (beats[hi] - beats[lo]) / (hi - lo);
  if (!(localInterval > 0)) return 0;
  const dev = g.interval / localInterval - 1; // avgBpm/localBpm inverted → localBpm/avgBpm − 1
  return Math.max(-0.5, Math.min(0.5, dev));
}

/** Fractional beat phase at time `t`, 0..1 (0 = on a beat). Interpolates within
 *  the surrounding tracked interval, so it's accurate even where tempo drifts. */
export function beatPhase(g: Beatgrid, t: number): number {
  const beats = g.beats;
  if (beats && beats.length >= 2) {
    const i = beatIndexBefore(beats, t);
    if (i < 0) {
      // Before the first beat — extrapolate backwards at the local interval.
      const step = beats[1] - beats[0];
      const p = ((t - beats[0]) / step) % 1;
      return p < 0 ? p + 1 : p;
    }
    const next = i + 1 < beats.length ? beats[i + 1] : beats[i] + g.interval;
    const span = next - beats[i] || g.interval;
    const p = (t - beats[i]) / span;
    return p < 0 ? 0 : p >= 1 ? p - Math.floor(p) : p;
  }
  const p = ((t - g.firstBeat) / g.interval) % 1;
  return p < 0 ? p + 1 : p;
}

/** The next beat at-or-after `t`: its INDEX in the grid's own beat numbering, its time, and
 *  whether it starts a bar.
 *
 *  ★ WHY THIS EXISTS RATHER THAN `firstBeat + k·interval` AT THE CALL SITE. A Beatgrid carries two
 *  descriptions of where the beats are — the tracked `beats[]` and the uniform comb — and they are
 *  NOT interchangeable. Measured over the 76 real grids in the local analysis cache, the comb's
 *  answer and the tracked answer differ by a median of 0.094 beats, and 57 of them have positions
 *  where the two are more than a quarter-beat apart; the worst sit at 0.33 median with maxima at
 *  0.5, which is exactly out of phase. The comb is a best-fit line, not a record of the beats.
 *
 *  Bar position comes from `downbeat` too, which the comb has no notion of at all: counting bars
 *  from index 0 puts "the one" on whichever beat the grid happened to start on. */
export function nextBeat(g: Beatgrid, t: number): { index: number; time: number; downbeat: boolean } {
  const beats = g.beats;
  const bpb = g.beatsPerBar ?? 4;
  if (beats && beats.length >= 2) {
    const last = beats.length - 1;
    const bar = (index: number) => {
      const d = g.downbeat;
      return d != null ? (((index - d) % bpb) + bpb) % bpb === 0 : index % bpb === 0;
    };
    // Past the tracked range → extrapolate at the final interval for as many beats as it takes,
    // rather than clamping or stepping once. A beat clock that stalls on the run-out stops firing
    // exactly where a track is most likely to still be playing.
    if (t > beats[last]) {
      const tail = beats[last] - beats[last - 1] || g.interval;
      const k = Math.max(1, Math.ceil((t - beats[last]) / tail));
      return { index: last + k, time: beats[last] + k * tail, downbeat: bar(last + k) };
    }
    const i = beatIndexBefore(beats, t);
    // ★ AT-OR-AFTER NEEDS A TOLERANCE, because `beats` is a Float32Array and `t` is a double from
    // somewhere else. A beat stored as 1.02 reads back as 1.0199999809, so an exact `>=` against a
    // playhead sitting precisely on that beat answers with the NEXT one — every pulse a beat early,
    // forever, on a comparison that looks obviously correct.
    const EPS = 1e-4;
    const index = i < 0 ? 0 : beats[i] >= t - EPS ? i : i + 1;
    return { index, time: index <= last ? beats[index] : beats[last], downbeat: bar(index) };
  }
  const index = Math.max(0, Math.ceil((t - g.firstBeat) / g.interval));
  return { index, time: g.firstBeat + index * g.interval, downbeat: index % bpb === 0 };
}

/** Nearest tracked beat time to `t` (snaps cues/loops/seeks to the real grid). */
export function nearestBeat(g: Beatgrid, t: number): number {
  const beats = g.beats;
  if (beats && beats.length >= 2) {
    const i = beatIndexBefore(beats, t);
    if (i < 0) return beats[0];
    if (i + 1 >= beats.length) return beats[i];
    return t - beats[i] <= beats[i + 1] - t ? beats[i] : beats[i + 1];
  }
  return g.firstBeat + Math.round((t - g.firstBeat) / g.interval) * g.interval;
}

/** Beat time `n` beats away from the beat at-or-before `t` (for beat jumps/loops).
 *  Uses the tracked sequence where available so a 4-beat jump lands on beat 4.
 *  `n` may be FRACTIONAL (sub-beat loops: 1/2, 1/4 … 1/16) — the fractional part is
 *  interpolated WITHIN the destination interval, so a 0.0625-beat loop is a real
 *  short slice, not an out-of-bounds (undefined → NaN) index that crashes the loop. */
export function beatTimeOffset(g: Beatgrid, t: number, n: number): number {
  const beats = g.beats;
  if (beats && beats.length >= 2) {
    const i = beatIndexBefore(beats, t);
    const base = i < 0 ? 0 : i;
    // beat-time for any (possibly out-of-range) integer index, extrapolating at the
    // edge interval beyond the tracked range.
    const beatAt = (idx: number): number => {
      if (idx >= 0 && idx < beats.length) return beats[idx];
      if (idx < 0) return beats[0] + idx * (beats[1] - beats[0]);
      const last = beats.length - 1;
      return beats[last] + (idx - last) * (beats[last] - beats[last - 1]);
    };
    const target = base + n;
    const lo = Math.floor(target);
    const frac = target - lo;
    const a = beatAt(lo);
    return frac === 0 ? a : a + frac * (beatAt(lo + 1) - a);
  }
  const base = g.firstBeat + Math.round((t - g.firstBeat) / g.interval) * g.interval;
  return base + n * g.interval;
}

/** The bar (downbeat-to-downbeat span) containing time `t`: its start time and
 *  length in seconds. Uses the detected downbeat phase on the dynamic grid; falls
 *  back to a beatsPerBar-long span anchored at firstBeat when no downbeat exists. */
export function barAnchor(g: Beatgrid, t: number): { start: number; length: number } {
  const bpb = g.beatsPerBar ?? 4;
  const beats = g.beats;
  if (beats && beats.length >= 2) {
    const phase = ((g.downbeat ?? 0) % bpb + bpb) % bpb;
    let i = beatIndexBefore(beats, t);
    if (i < 0) i = 0;
    // Step back to this bar's downbeat (largest s ≤ i with s ≡ phase mod bpb).
    let s = i - (((i - phase) % bpb) + bpb) % bpb;
    if (s < 0) s += bpb;
    if (s > i) s -= bpb;
    if (s < 0) s = 0;
    const startT = s < beats.length ? beats[s] : g.firstBeat + s * g.interval;
    const nextIdx = s + bpb;
    const endT = nextIdx < beats.length ? beats[nextIdx] : startT + bpb * g.interval;
    return { start: startT, length: endT - startT || bpb * g.interval };
  }
  const barLen = bpb * g.interval;
  const k = Math.floor((t - g.firstBeat) / barLen);
  return { start: g.firstBeat + k * barLen, length: barLen };
}

/** The bar line (downbeat) nearest `t`; with `notBefore`, the nearest one at or after it. A
 *  transition that starts on beat 3 is heard as late, however right the moment was: the AutoMixer
 *  snaps its exits here instead of to any beat (2026-11-04). */
export function nearestDownbeat(g: Beatgrid, t: number, notBefore = -Infinity): number {
  const { start, length } = barAnchor(g, t);
  let best = t - start <= start + length - t ? start : start + length;
  // The bar's own downbeat or the next one may still sit before the floor — step bar by bar.
  for (let i = 0; i < 4 && best < notBefore - 1e-3; i++) {
    const nb = barAnchor(g, best + length * 0.5);
    best = nb.start + nb.length;
  }
  return best;
}

/** Fractional position within the current bar, 0..1 (0 = on the downbeat). Lets
 *  sync align bars, not just beats — so the two tracks' "1"s land together. */
export function barPhase(g: Beatgrid, t: number): number {
  const { start, length } = barAnchor(g, t);
  const p = (t - start) / length;
  return p < 0 ? 0 : p >= 1 ? p - Math.floor(p) : p;
}

// ----------------------------- harmonic mixing ----------------------------
// Camelot-wheel distance + the smart key-match target. The wheel is two rings of
// 12 (B = major outer, A = minor inner); a mix sounds harmonic when the two keys
// are the SAME, RELATIVE (same number, swap ring), or ADJACENT on the same ring
// (±1 = a perfect fifth) — i.e. distance ≤ 1 here.

export function camelotParts(c: string): { num: number; major: boolean } {
  return { num: parseInt(c, 10) || 0, major: c.endsWith("B") };
}

/** Harmonic distance between two keys via the Camelot wheel. 0 = same key,
 *  1 = compatible (relative or ±1 on the same ring), ≥2 = increasingly dissonant. */
export function harmonicDistance(a: KeyInfo, b: KeyInfo): number {
  const pa = camelotParts(a.camelot);
  const pb = camelotParts(b.camelot);
  let dn = Math.abs(pa.num - pb.num);
  dn = Math.min(dn, 12 - dn); // circular on the 12-position ring
  if (pa.major === pb.major) return dn; // same ring: 0 same, 1 adjacent (fifth)
  return dn === 0 ? 1 : 1 + dn; // cross-ring: 0 = relative (compatible), else worse
}

/** The SMALLEST pitch shift (semitones, |s| ≤ range) that makes `me` harmonically
 *  compatible (distance ≤ 1) with `master` — pitch shift preserves mode, so this is
 *  mode-aware. Prefers the least move that reaches compatibility (often 0 when the
 *  decks already sit a fifth/relative apart), and only stretches further if no
 *  compatible key is in range; then it picks the least-dissonant. Far gentler than
 *  forcing an exact tonic match, which can mean a destructive ±6-semitone shift. */
export function smartKeyShift(me: KeyInfo, master: KeyInfo, range = 12): number {
  let compat: number | null = null;
  let compatAbs = Infinity;
  let best = 0;
  let bestDist = Infinity;
  let bestAbs = Infinity;
  for (let s = -range; s <= range; s++) {
    const d = harmonicDistance(shiftKey(me, s), master);
    const a = Math.abs(s);
    if (d <= 1 && a < compatAbs) {
      compat = s;
      compatAbs = a;
    }
    if (d < bestDist || (d === bestDist && a < bestAbs)) {
      best = s;
      bestDist = d;
      bestAbs = a;
    }
  }
  return compat ?? best;
}

/** Fold `target` BPM into the same tempo octave as `ref` (within ±√2) — the half/double match
 *  every beatmatch uses (SYNC, the auto-mix glide). Returns the folded BPM, or `null` when either
 *  input isn't a positive finite number. The null guard is load-bearing: a degenerate 0/NaN BPM
 *  grid (or a deck stopped at −100% tempo → effectiveBpm 0) would otherwise spin `target/ref`
 *  forever (Infinity/2 = Infinity, 0×2 = 0) and FREEZE the thread. The iteration caps are a second
 *  belt — with valid finite inputs the loops settle in ≤ ~10 steps for any real BPM. */
export function foldTempoOctave(target: number, ref: number): number | null {
  if (!(Number.isFinite(target) && target > 0 && Number.isFinite(ref) && ref > 0)) return null;
  let t = target;
  for (let i = 0; i < 32 && t / ref > Math.SQRT2; i++) t /= 2;
  for (let i = 0; i < 32 && t / ref < 1 / Math.SQRT2; i++) t *= 2;
  return t;
}

/** The widest tempo move (as a fraction, after octave folding) that a beat-matched transition may
 *  ask of a deck. Beyond it the pair is not beat-matched at all.
 *
 *  ★ WHY A LIMIT (operator, 2026-11-04: the smart fader "sometimes works completely against it
 *  because it cannot sync tempo/bpm so it ends up being counter productive"). Folding alone always
 *  finds an octave within √2, so every pair "matched": 120 → 174 morphed the outgoing down 27.5 %
 *  to 87 BPM, 124 → 174 dragged it UP 40 %, and the incoming started 30 % slow under SYNC and
 *  snapped to its own tempo at the end. A DJ's pitch fader is ±8 %; past ~10 % the stretch is
 *  audible and the result is two records fighting, which is worse than an honest crossfade. */
export const BEATLOCK_MAX = 0.1;
/** At or above this the setting means "any pair" — every pair folds to within √2 (41.4 %). */
export const BEATLOCK_ANY = Math.SQRT2 - 1;
let beatlockMax = BEATLOCK_MAX;
/** The user's Beat-match range (Settings ▸ Controls ▸ Auto-DJ), as a fraction. Process-wide like
 *  the sync gain: AUTO and the Smart Fader both ask tempoLockable, so one setter covers both. */
export function setBeatlockMax(fraction: number): void {
  beatlockMax = Number.isFinite(fraction) && fraction > 0 ? fraction : BEATLOCK_MAX;
}
export function getBeatlockMax(): number {
  return beatlockMax;
}

/** Can two tempos be beat-matched musically — within BEATLOCK_MAX of each other once folded into
 *  the same octave? False on a missing/degenerate tempo (nothing to lock to). */
export function tempoLockable(a: number | null | undefined, b: number | null | undefined, max = beatlockMax): boolean {
  if (!(a && b && a > 0 && b > 0)) return false;
  const folded = foldTempoOctave(b, a);
  // Compared on the octave-folded RATIO both ways round, with a hair of slack, so "any pair" at
  // the top of the range really admits the worst case (exactly √2 apart).
  return folded != null && Math.max(folded / a, a / folded) - 1 <= max + 1e-9;
}

/** The SYNC slave's tempo target (BPM) that keeps it beat-density-locked to a master running at
 *  `masterEff`, plus the octave `factor` (a power of 2 = target/masterEff) used to get there.
 *
 *  Off a commanded ramp (`heldFactor` null) this just folds the master into the slave's octave —
 *  the plain foldTempoOctave. The load-bearing case is a Smart Fader throw / auto-mix glide, where
 *  the master's tempo is being MORPHED continuously across up to a √2 span: re-folding fresh every
 *  step makes the fold flip an octave the instant masterEff crosses `slaveBpm/√2`, doubling the
 *  slave's tempo in ONE step (the trace-confirmed 87→174 jump). Passing back the `factor` captured
 *  on the throw's first step and threading it in as `heldFactor` LOCKS the octave for the whole
 *  morph, so the slave's absolute tempo sweeps continuously with the master (still an exact octave
 *  apart, so the phase lock holds) and never pops. Returns null on a degenerate 0/NaN grid. */
export function slaveFoldTarget(
  masterEff: number,
  slaveBpm: number,
  heldFactor: number | null,
): { target: number; factor: number } | null {
  if (!(Number.isFinite(masterEff) && masterEff > 0)) return null;
  if (heldFactor != null && Number.isFinite(heldFactor) && heldFactor > 0) {
    return { target: masterEff * heldFactor, factor: heldFactor };
  }
  const folded = foldTempoOctave(masterEff, slaveBpm);
  if (folded == null) return null;
  return { target: folded, factor: folded / masterEff };
}

/** Phase error between a SYNC slave and master, measured against a COMMON audible beat so a
 *  half/double-detected grid doesn't poison the lock. Inputs are each deck's beat phase in [0,1)
 *  (from beatPhase) plus `fold` = the grid-beat-frequency ratio slave/master (≈ slaveRate·sBpm /
 *  masterRate·mBpm). When the grids differ in density (fold ≈ 2 or 0.5 — the half/double case), the
 *  raw phase difference cycles at 2× and the lock can never settle (it chases forever). We snap fold
 *  to its nearest octave 2^k and scale the COARSER grid's phase up by 2^|k| so both decks are
 *  measured on the finer (audible) beat; the result then folds onto the audible downbeat and the
 *  ambiguity collapses. fold ≈ 1 (no octave gap) → identical to the plain wrapped difference, so a
 *  normally-matched pair is unaffected. Returns the wrapped error in [−0.5, 0.5) beats. */
export function commonPhaseError(phaseSlave: number, phaseMaster: number, fold: number | null): number {
  let scaleSlave = 1;
  let scaleMaster = 1;
  if (fold != null && Number.isFinite(fold) && fold > 0) {
    const ratio = Math.pow(2, Math.round(Math.log2(fold))); // nearest octave: …0.5, 1, 2, 4…
    if (ratio >= 1) scaleMaster = Math.min(8, ratio); // master coarser → lift it to the audible rate
    else scaleSlave = Math.min(8, Math.round(1 / ratio)); // slave coarser → lift it
  }
  const aS = (phaseSlave * scaleSlave) % 1;
  const aM = (phaseMaster * scaleMaster) % 1;
  let err = aS - aM;
  if (err > 0.5) err -= 1;
  else if (err < -0.5) err += 1;
  return err;
}

export interface PiResult {
  trim: number; // clamped control output (rate trim, fraction) to apply
  integral: number; // the updated integral accumulator to carry to the next tick
  raw: number; // the pre-clamp P+I output (for a saturation indicator)
}

/** One step of the PI controller that drives the SYNC phase-lock. The plant (rate→phase) is itself
 *  an integrator, so a PROPORTIONAL-only loop leaves a steady-state phase OFFSET proportional to the
 *  base-tempo mismatch (the residual you can see settle in the diagnostic). Adding the integral term
 *  cancels that offset → the lock tightens to ~0 over the integral's time constant. Anti-windup is
 *  twofold: the accumulator is clamped so its contribution (ki·I) can't exceed the output clamp, and
 *  when the OUTPUT saturates the integral is FROZEN (not grown into the wall) — no overshoot when a
 *  big transient (catch-up, a fold) finally resolves. Pure + tested so the gains can't silently drift. */
export function piTrim(p: { err: number; integral: number; dt: number; kp: number; ki: number; clamp: number }): PiResult {
  const { err, integral, dt, kp, ki, clamp } = p;
  const iLimit = ki > 0 ? clamp / ki : 0;
  const nextI = Math.max(-iLimit, Math.min(iLimit, integral + err * dt));
  const raw = -(kp * err + ki * nextI);
  const trim = Math.max(-clamp, Math.min(clamp, raw));
  // Conditional integration: keep the grown integral only if the output didn't saturate.
  return raw === trim ? { trim, integral: nextI, raw } : { trim, integral, raw };
}

/** Grid wire-format EPOCH — the SHAPE of the serialized beatgrid. Bump ONLY when this JSON
 *  structure changes (a field added/renamed, units change) — never for a mere algorithm swap.
 *  It's embedded IN the serialized bytes; deserializeGrid rejects a grid whose epoch != this, so a
 *  client can never misread a shape it wasn't written for. Read the two-stamp model in analyze.test. */
export const GRID_FORMAT_EPOCH = 1;

/** Analysis ALGORITHM version — what PRODUCED the grid. Stored in the D1 `version` column, NOT in
 *  the grid bytes. It's provenance + the convergence gate: a client REUSES a stored grid only when
 *  `stored.version >=` this (as-good-or-better), and otherwise RE-DERIVES + upgrades the row. So the
 *  crowdsourced pool climbs to the newest algorithm in circulation as tracks get touched ("everything
 *  upgrades eventually") instead of a messy mix — see the don't-downgrade guard in upsertAnalysis.
 *    1 = Ellis-2007 DP on the plain spectral-flux envelope.
 *    2 = + percussive-emphasis onset front-end (beats.ts percussiveMag): strips sustained/modulated
 *        harmonic wash so the tracker locks the drum backbone cleaner — universal, stem-free.
 *    3 = + chroma self-similarity structure detection (structure.ts): section boundaries are now
 *        VARIABLE-length (a real chroma SSM + checkerboard novelty), replacing the old single
 *        fixed 8/16/32-bar period comb fit, and repeated sections get a rekordbox-style A/B/C/D
 *        label (Phase 3 — segment-similarity block clustering off the same SSM).
 *    4 = + perceptual `energy` (trackEnergy): drive + brightness + folded pace, 0..1. Drives the
 *        auto-mix energy arc. A v3 row is still a perfectly good grid, so the loader keeps it and
 *        simply has no energy for that track until something re-analyses it.
 *    5 = beats where the kicks are, to the millisecond (operator, 2026-11-18: "sync has problems with
 *        phasing and alignment … the grid problems are obvious"): a beat is stamped at its analysis
 *        window's CENTRE (v4 stamped the start: every line −23 ms early), refined to the attack on a
 *        0.67 ms envelope (v4 sat on a 21.3 ms lattice: ±11 ms per beat, independent on two tracks),
 *        and moved onto the kicks when the tracker locked the off-beat hats/bass (beats.onTheKick).
 *        A v4 grid is NOT good enough to reuse: it disagrees with a v5 grid by ~23 ms on every beat,
 *        so a v4 deck synced to a v5 deck would flam by that much. Hence the bump.
 *    6 = v5 measured on REAL tracks (operator, 2026-11-18, after it shipped: "sync is misaligned, from
 *        the start they are off and they do not stay synced"; scripts/synclab/earlab). The attack
 *        refinement grabbed hats/snares/bass and tripled per-beat jitter (7 → 25 ms); the off-beat flip
 *        moved correct grids half a beat (Stardust). Both are gone. Kept: the window-centre stamp.
 *        Added: robust local-line regularisation of the tracked beats (jitter → ~1 ms) and a tempo
 *        estimate read between whole lags (131 BPM read as 88; 170/174 folded to half). A v5 grid is
 *        exactly what the operator heard go wrong, so it must not be reused. */
/**    7 = one tempo, one comb (operator, 2026-11-18: synced decks "fall out of alignment while in a
 *        sync/master relationship"): a track whose tracked beats sit on one comb (or its half) is gridded
 *        as that comb (beats.constantFit; 34 of 60 community tracks), so the tracker's wanderings — on the
 *        off-beat for a minute of Stardust, a quarter of Summit's beats off by >25 ms — can no longer
 *        move a synced follower; and the grid says which it is (gridKind, gridMoved). A v6 grid of such
 *        a track is the wandering one, so it must not be reused. */
/**    8 = SECTIONS, not beats (operator, 2026-12-07: "theres a few songs where it struggles to even get
 *        phrases"). The beat grid is unchanged; the section boundaries and letters are new: four views
 *        of each bar (harmony, timbre, rhythm, loudness) instead of two, scored against an answer key
 *        made from stems (scripts/structurelab). A v7 row is re-derived once so its sections are
 *        these; its beats come out the same, so two boards mid-rollout agree on every beat. */
/**    9 = section NAMES (operator, 2026-12-07: "still shows only a/b/c need names for sections"):
 *        Intro / Verse / Build / Chorus / Break / Bridge / Outro beside the letters. Beats unchanged. */
/**   10 = a bassline entering under a kick already playing is a section change: each bar's low end
 *        BETWEEN the hits (its 25th-percentile low-band frame) joins the timbre view. Found within a bar
 *        30% → 34% of such entries (held-out stems). Beats unchanged. */
export const ANALYSIS_VERSION = 10;

/** Serialize a Beatgrid to a compact JSON string for the crowdsourced analysis cache. The dynamic
 *  `beats`/`phrases` are Float32Arrays, which JSON.stringify mangles into `{0:..,1:..}` objects —
 *  so they're converted to plain number arrays here and back in deserializeGrid. Round-trips.
 *  Embeds GRID_FORMAT_EPOCH so a reader can reject a shape it can't parse. */
export function serializeGrid(g: Beatgrid): string {
  return JSON.stringify({
    epoch: GRID_FORMAT_EPOCH,
    bpm: g.bpm,
    firstBeat: g.firstBeat,
    interval: g.interval,
    beats: g.beats ? Array.from(g.beats) : undefined,
    downbeat: g.downbeat,
    beatsPerBar: g.beatsPerBar,
    phrases: g.phrases ? Array.from(g.phrases) : undefined,
    phraseLabels: g.phraseLabels,
    phraseNames: g.phraseNames,
    phraseBars: g.phraseBars,
    firstSound: g.firstSound,
    lastSound: g.lastSound,
    gridKind: g.gridKind,
    gridMoved: g.gridMoved,
  });
}

/** Parse a serialized Beatgrid back (Float32Arrays restored). Returns null on malformed/empty
 *  input, a FORMAT-EPOCH mismatch (a shape this client wasn't written to read), or an implausible
 *  grid (no positive bpm) — callers then fall back to deriving it, so a corrupt or foreign-shaped
 *  cache entry can never put a bad grid on a deck. */
export function deserializeGrid(s: string | null | undefined): Beatgrid | null {
  if (!s) return null;
  try {
    const o = JSON.parse(s) as Record<string, unknown>;
    // Epoch gate: a grid with no epoch is pre-versioning (legacy/foreign); one with a different
    // epoch is a shape we can't safely parse. Either way → null → the caller re-derives.
    if (o.epoch !== GRID_FORMAT_EPOCH) return null;
    const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    const bpm = num(o.bpm);
    const firstBeat = num(o.firstBeat);
    const interval = num(o.interval);
    if (!(bpm != null && bpm > 0) || firstBeat == null || interval == null) return null;
    const g: Beatgrid = { bpm, firstBeat, interval };
    if (Array.isArray(o.beats)) g.beats = Float32Array.from(o.beats as number[]);
    if (num(o.downbeat) != null) g.downbeat = o.downbeat as number;
    if (num(o.beatsPerBar) != null) g.beatsPerBar = o.beatsPerBar as number;
    if (Array.isArray(o.phrases)) g.phrases = Float32Array.from(o.phrases as number[]);
    if (Array.isArray(o.phraseLabels) && o.phraseLabels.every((v) => typeof v === "string")) {
      g.phraseLabels = o.phraseLabels as string[];
    }
    if (Array.isArray(o.phraseNames) && o.phraseNames.every(isSectionName)) g.phraseNames = o.phraseNames as SectionName[];
    if (num(o.phraseBars) != null) g.phraseBars = o.phraseBars as number;
    if (num(o.firstSound) != null) g.firstSound = o.firstSound as number;
    if (num(o.lastSound) != null) g.lastSound = o.lastSound as number;
    if (o.gridKind === "constant" || o.gridKind === "dynamic") g.gridKind = o.gridKind;
    if (o.gridMoved === true) g.gridMoved = true;
    return g;
  } catch {
    return null;
  }
}

/** Legacy single-tempo detector: onset-strength envelope → autocorrelation over
 *  60–180 BPM → best phase offset. Kept only as a fallback for clips too short for
 *  the DP tracker. Produces a uniform grid (no dynamic `beats[]`). */
function detectBeatgridUniform(buffer: AudioLike): Beatgrid | null {
  const sr = buffer.sampleRate;
  const ch = buffer.getChannelData(0);
  const hop = 256;
  const envRate = sr / hop;
  const frames = Math.floor(ch.length / hop);
  if (frames < envRate * 4) return null;

  // Onset strength: positive change in a lightly log-compressed amplitude
  // envelope (compression evens out loud drops vs quiet intros so onsets in both
  // contribute to the tempo estimate).
  const env = new Float32Array(frames);
  let prev = 0;
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    const start = f * hop;
    for (let i = 0; i < hop; i++) sum += Math.abs(ch[start + i]);
    const e = Math.log1p(40 * (sum / hop));
    env[f] = Math.max(0, e - prev);
    prev = e;
  }

  const minLag = Math.max(2, Math.floor((60 * envRate) / 180));
  const maxLag = Math.ceil((60 * envRate) / 60);
  const scores = new Float32Array(maxLag + 2);
  let bestLag = -1;
  let bestScore = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0;
    for (let f = lag; f < frames; f++) s += env[f] * env[f - lag];
    s /= frames - lag; // average correlation — fair across lags (no short-lag bias)
    const bpmL = (60 * envRate) / lag;
    // gentle log-normal prior centred on ~125 BPM tames octave errors
    s *= Math.exp(-0.5 * Math.pow(Math.log2(bpmL / 125) / 0.7, 2));
    scores[lag] = s;
    if (s > bestScore) {
      bestScore = s;
      bestLag = lag;
    }
  }
  if (bestLag <= 0) return null;

  // Parabolic interpolation of the peak → fractional lag → sub-BPM precision.
  let lag = bestLag;
  if (bestLag > minLag && bestLag < maxLag) {
    const sm1 = scores[bestLag - 1];
    const s0 = scores[bestLag];
    const sp1 = scores[bestLag + 1];
    const denom = sm1 - 2 * s0 + sp1;
    if (denom !== 0) lag = bestLag + Math.max(-0.5, Math.min(0.5, (0.5 * (sm1 - sp1)) / denom));
  }

  let bpm = (60 * envRate) / lag;
  while (bpm < 85) bpm *= 2;
  while (bpm > 175) bpm /= 2;

  // Phase: slide a beat comb at the (fractional) interval and keep the offset that
  // collects the most onset energy. Sub-frame resolution from the fractional step.
  const intervalF = (60 * envRate) / bpm; // frames per beat
  const steps = Math.max(16, Math.round(intervalF));
  let bestPhase = 0;
  let bestPhaseScore = -Infinity;
  for (let s = 0; s < steps; s++) {
    const phase = (s / steps) * intervalF;
    let score = 0;
    for (let b = phase; b < frames; b += intervalF) {
      const fi = Math.round(b);
      if (fi >= 0 && fi < frames) score += env[fi];
    }
    if (score > bestPhaseScore) {
      bestPhaseScore = score;
      bestPhase = phase;
    }
  }

  return { bpm: Math.round(bpm * 100) / 100, firstBeat: bestPhase / envRate, interval: 60 / bpm };
}

/** Full analysis. When `suppliedGrid` is given (a persisted grid reused from the crowdsourced
 *  cache), the expensive `detectBeatgrid` pass is SKIPPED and that grid is used verbatim — key and
 *  the LOD pyramid are still derived from the buffer (they aren't persisted; both are cheap). */
export function analyzeTrack(buffer: AudioLike, suppliedGrid?: Beatgrid | null): TrackAnalysis {
  const beatgrid = suppliedGrid ?? detectBeatgrid(buffer);
  const pyramid = computePyramid(buffer);
  const bpm = beatgrid?.bpm ?? null;
  return { bpm, beatgrid, key: detectKey(buffer), pyramid, energy: trackEnergy(pyramid, bpm) };
}

// ----------------------------- perceptual energy ---------------------------
// HOW HARD DOES THIS TRACK HIT — one number, 0..1, so the auto-mix radio can hold or shape an
// energy arc across a set instead of walking greedily from one nearest-neighbour to the next.
//
// It is deliberately NOT loudness. A brickwalled quiet-arrangement ballad and a dynamic peak-time
// track can measure the same RMS; what separates them is how much of the energy sits above the
// bass, and how fast it moves. So three components:
//
//   DRIVE      — how consistently the track is putting out energy at all (its band means, restored
//                to their true relative scale by `bandPeaks`, which the per-band normalisation had
//                thrown away).
//   BRIGHTNESS — the share of that energy above the low band. Hats, synths and vocal presence read
//                as "up"; a sub-heavy dub plate reads as "down" even when it is very loud.
//   PACE       — tempo, folded into the perceived octave so a 70 bpm halftime track is judged as
//                the 140 it feels like rather than as a ballad.
//
// ★ CALIBRATION IS APPROXIMATE AND THAT IS FINE. Nothing consumes the absolute value: the selector
// only ever compares |candidate − target|, so what has to be right is the ORDERING and a usable
// spread across the 0..1 range. Treating this as a calibrated LUFS-style measurement would be
// over-claiming; treating it as a reliable "is this harder or softer than that" is not.
const E_DRIVE = 0.4;
const E_BRIGHT = 0.3;
const E_PACE = 0.3;

function meanOf(a: Float32Array): number {
  if (!a.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i];
  return s / a.length;
}

/** Tempo → 0..1 pace, folded into the perceived 85–175 bpm window. Half/double-time tracks fold
 *  up or down into it, which is the same octave logic SYNC and the mixability scorer use. */
export function paceFromBpm(bpm: number | null | undefined): number {
  if (!bpm || bpm <= 0) return 0.5; // unknown tempo → the middle, not an accusation either way
  let b = bpm;
  while (b < 85) b *= 2;
  while (b >= 175) b /= 2;
  return Math.max(0, Math.min(1, (b - 85) / 90));
}

/** Perceptual energy of an analysed track, 0..1. */
export function trackEnergy(p: Pyramid, bpm: number | null): number {
  const lvl = p.levels[p.levels.length - 1] ?? p.levels[0];
  if (!lvl || !lvl.low.length) return 0.5;
  // bandPeaks are ratios against the loudest band (always contains a 1), so multiplying the
  // per-band normalised means by them restores the real balance between the bands.
  const [pl, pm, ph] = p.bandPeaks ?? [1, 1, 1];
  const lo = meanOf(lvl.low) * pl;
  const mi = meanOf(lvl.mid) * pm;
  const hi = meanOf(lvl.high) * ph;
  const total = lo + mi + hi;
  if (!(total > 0)) return 0.5;
  const drive = Math.max(0, Math.min(1, total));
  // Scaled: the high band carries genuinely little absolute energy in almost all music, so the
  // raw share sits in a narrow band near zero and would contribute nothing without a stretch.
  const bright = Math.max(0, Math.min(1, ((mi * 0.5 + hi) / total) * 2.5));
  const pace = paceFromBpm(bpm);
  return Math.max(0, Math.min(1, E_DRIVE * drive + E_BRIGHT * bright + E_PACE * pace));
}

/** Analyse from raw planar channels (what a Web Worker receives — no AudioBuffer).
 *  Wraps the channels in an AudioLike and runs the full pipeline. `suppliedGrid` skips beat
 *  detection (see analyzeTrack) — used by the cache-first load to reuse a stored grid. */
export function analyzeChannels(
  ch0: Float32Array,
  ch1: Float32Array | null,
  sampleRate: number,
  suppliedGrid?: Beatgrid | null,
): TrackAnalysis {
  const like: AudioLike = {
    sampleRate,
    length: ch0.length,
    numberOfChannels: ch1 ? 2 : 1,
    getChannelData: (c) => (c === 0 ? ch0 : (ch1 ?? ch0)),
  };
  return analyzeTrack(like, suppliedGrid);
}

// ----------------------------- musical key --------------------------------
// Krumhansl–Schmuckler major/minor key profiles, correlated against a whole-track
// chromagram (FFT energy folded onto the 12 pitch classes). The best-correlating
// of the 24 keys wins. Camelot codes are included for harmonic mixing.
const KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
// Camelot by tonic pitch class (0=C). B side = major, A side = minor.
const CAMELOT_MAJOR = ["8B", "3B", "10B", "5B", "12B", "7B", "2B", "9B", "4B", "11B", "6B", "1B"];
const CAMELOT_MINOR = ["5A", "12A", "7A", "2A", "9A", "4A", "11A", "6A", "1A", "8A", "3A", "10A"];

export function keyName(tonic: number, mode: "major" | "minor"): string {
  return mode === "major" ? NOTE_NAMES[tonic] : `${NOTE_NAMES[tonic]}m`;
}

/** Transpose a key up by `semis` semitones (mode unchanged) — used to show the
 *  pitch-shifted "effective" key in the header. */
export function shiftKey(key: KeyInfo, semis: number): KeyInfo {
  const tonic = (((key.tonic + semis) % 12) + 12) % 12;
  return {
    tonic,
    mode: key.mode,
    name: keyName(tonic, key.mode),
    camelot: (key.mode === "major" ? CAMELOT_MAJOR : CAMELOT_MINOR)[tonic],
  };
}

export function detectKey(buffer: AudioLike): KeyInfo | null {
  const sr = buffer.sampleRate;
  const N = 8192;
  if (buffer.length < N) return null;
  const fft = new FFT(N);
  const win = hannPeriodic(N);
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  const re = new Float32Array(N);
  const im = new Float32Array(N);
  const chroma = new Float64Array(12);
  const loBin = Math.max(1, Math.floor((65 * N) / sr)); // ~C2
  const hiBin = Math.min(N >> 1, Math.floor((2000 * N) / sr)); // ~B6
  // Cap the window count (~400) so key detection stays fast on long mixes.
  const hop = Math.max(N, Math.floor(buffer.length / 400));
  for (let pos = 0; pos + N <= buffer.length; pos += hop) {
    for (let i = 0; i < N; i++) {
      const s = ch1 ? (ch0[pos + i] + ch1[pos + i]) * 0.5 : ch0[pos + i];
      re[i] = s * win[i];
      im[i] = 0;
    }
    fft.transform(re, im);
    for (let k = loBin; k <= hiBin; k++) {
      const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      const freq = (k * sr) / N;
      const midi = 69 + 12 * Math.log2(freq / 440);
      const pc = ((Math.round(midi) % 12) + 12) % 12;
      chroma[pc] += mag;
    }
  }
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += chroma[i];
  if (sum <= 0) return null;
  for (let i = 0; i < 12; i++) chroma[i] /= sum;

  let bestScore = -Infinity;
  let bestTonic = 0;
  let bestMode: "major" | "minor" = "major";
  for (let tonic = 0; tonic < 12; tonic++) {
    const maj = corr(chroma, KS_MAJOR, tonic);
    if (maj > bestScore) {
      bestScore = maj;
      bestTonic = tonic;
      bestMode = "major";
    }
    const min = corr(chroma, KS_MINOR, tonic);
    if (min > bestScore) {
      bestScore = min;
      bestTonic = tonic;
      bestMode = "minor";
    }
  }
  return {
    tonic: bestTonic,
    mode: bestMode,
    name: keyName(bestTonic, bestMode),
    camelot: (bestMode === "major" ? CAMELOT_MAJOR : CAMELOT_MINOR)[bestTonic],
  };
}

// Pearson correlation of the chroma (rotated so `tonic` aligns to profile[0])
// against a key profile.
function corr(chroma: Float64Array, profile: number[], tonic: number): number {
  let sx = 0;
  let sy = 0;
  let sxy = 0;
  let sx2 = 0;
  let sy2 = 0;
  for (let i = 0; i < 12; i++) {
    const x = chroma[(tonic + i) % 12];
    const y = profile[i];
    sx += x;
    sy += y;
    sxy += x * y;
    sx2 += x * x;
    sy2 += y * y;
  }
  const num = 12 * sxy - sx * sy;
  const den = Math.sqrt((12 * sx2 - sx * sx) * (12 * sy2 - sy * sy));
  return den === 0 ? 0 : num / den;
}
