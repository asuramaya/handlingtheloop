// Dynamic beat tracking — the backbone of sync, loops, and the on-screen grid.
//
// The old detector fit ONE global tempo + ONE phase to the whole track from a
// crude abs-amplitude onset envelope. That assumes a perfectly constant tempo:
// any error in `interval` (or any real tempo wobble) walks a uniform comb off the
// beats over time — worse at higher playback rate, where more beats pass per real
// second. That's why "the grid is off on load" and "the grid drifts when I move
// the tempo" are the SAME bug. The fix is to track the actual beat sequence.
//
// Pipeline (all offline, single pass, O(n)):
//   1. Spectral-flux onset envelope — STFT, then a PERCUSSIVE-EMPHASIS pass (per-bin transient
//      excess over a slow sustained-level EMA; see percussiveMag) so pads/held vocals/vibrato
//      don't fake onsets, log-magnitude, sum of positive bin-to-bin change. Far more robust than
//      abs-amplitude on bass-heavy or sustained material; high-passed (local-mean subtraction) +
//      normalised. This is a drum DSP pass aimed at GRIDDING — no stem, no audio reconstructed.
//   2. Tempo — autocorrelation of the envelope over 60–180 BPM with a gentle
//      log-normal prior (~125 BPM) so octave errors don't win; parabolic peak
//      interpolation for sub-BPM precision.
//   3. Beats — Ellis (2007) dynamic-programming beat tracking: the globally
//      optimal beat sequence that both lands on onsets AND keeps a near-constant
//      period. The result FLEXES with the music (a dynamic grid), not a rigid comb.
//   4. A best-fit constant grid (linear regression of the tracked beats) is
//      derived too, so every legacy consumer (loops, snap, sync fallback) keeps a
//      sensible bpm/firstBeat/interval.
import { FFT, hannPeriodic } from "../stems/fft";
import type { AudioLike, Beatgrid } from "./analyze";
import { buildSSM, l2normalize, labelSegments, multiScaleNovelty, pickBoundaries } from "./structure";

const FFT_SIZE = 1024;
const HOP = 512;
// Beat tracking only needs onset timing, not fidelity — onsets (kicks, snares,
// hats) all live below ~11 kHz. Decimating to ~22 kHz before the STFT halves the
// frame count (and the FFT cost) with no loss of beat accuracy, keeping the whole
// analysis well under a noticeable main-thread stall. (librosa defaults to 22050.)
const DECIM = 2;

// Percussive emphasis for the onset front-end (a "drum DSP pass aimed at GRIDDING" — NOT a stem:
// no audio is reconstructed, nothing is cached or played, it lives and dies inside this function).
// Each bin carries a slow EMA of its SUSTAINED magnitude (the harmonic estimate); the flux is then
// computed on the TRANSIENT excess over that baseline, so pads / held vocals / strings / vibrato /
// gated synths — sustained or modulated content that plain spectral flux misreads as onsets — are
// attenuated, while drum hits (which tower over their own baseline) stay crisp. It does NOT remove
// pitched ATTACKS (a piano stab is a transient too; that needs the neural stem or a learned model);
// it strips the harmonic WASH and concentrates the periodic percussive backbone the tracker locks to.
// Universal + ~free (one running EMA per bin), so mobile/no-cache gets the SAME grid as desktop —
// the whole point of doing this in the light metadata lane instead of leaning on stems.
const HARM_TAU_SEC = 0.4; // sustained-level EMA time constant (drums are far briefer → survive it)
const PERC_MIX = 0.7; // 1 = flux purely on the transient excess; 0 = plain flux. 0.7 keeps a raw floor so a non-percussive beat is never fully lost.

/** Transient-emphasised log-magnitude for one bin: blends the log-magnitude of the TRANSIENT excess
 *  (`raw − harm`, clamped ≥0) with the plain log-magnitude by `mix`. `harm` is a slow running estimate
 *  of the bin's sustained level. mix=1 → all-transient (sustained → 0); mix=0 → plain (ignores harm).
 *  Pure; the onset loop calls it per bin. This is the core of the percussive gridding pass. */
export function percussiveMag(raw: number, harm: number, mix: number): number {
  const perc = raw > harm ? raw - harm : 0;
  return (1 - mix) * Math.log1p(raw) + mix * Math.log1p(perc);
}

/** Mono, box-filtered down by DECIM. Box averaging is a cheap anti-alias — enough
 *  since we only keep the magnitude envelope below Nyquist/2 for onsets. */
function decimateMono(buffer: AudioLike): { sig: Float32Array; sr: number } {
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  const n = ch0.length;
  const m = Math.floor(n / DECIM);
  const sig = new Float32Array(m);
  for (let i = 0; i < m; i++) {
    let acc = 0;
    const base = i * DECIM;
    for (let k = 0; k < DECIM; k++) {
      const j = base + k;
      acc += ch1 ? (ch0[j] + ch1[j]) * 0.5 : ch0[j];
    }
    sig[i] = acc / DECIM;
  }
  return { sig, sr: buffer.sampleRate / DECIM };
}

const CHROMA_BINS = 12;
// Musical range gate for the chroma bin→pitch-class map: below here is sub-bass with no clear
// pitch, above here is mostly cymbal/hat noise — both would just dilute the chroma with content
// that doesn't carry harmonic identity.
const CHROMA_F_LO = 60;
const CHROMA_F_HI = 5000;

/** Precompute, once per FFT_SIZE/sr, which pitch class (0=C..11=B) each FFT bin votes for, or -1
 *  to skip it (outside the musical range). A linear-frequency STFT bin maps only APPROXIMATELY
 *  to a pitch class — low bins span much more than a semitone each — but this is the standard
 *  lightweight "chroma from STFT bins" approach (vs. a full constant-Q transform, far more
 *  expensive to run client-side): plenty of harmonic discriminating power for section-level
 *  self-similarity, which only needs "sounds like a similar chord/key region", not exact pitch. */
function buildChromaBinMap(fftSize: number, sr: number): Int8Array {
  const bins = fftSize >> 1;
  const map = new Int8Array(bins).fill(-1);
  for (let k = 1; k < bins; k++) {
    const f = (k * sr) / fftSize;
    if (f < CHROMA_F_LO || f > CHROMA_F_HI) continue;
    const midi = 69 + 12 * Math.log2(f / 440);
    map[k] = ((Math.round(midi) % 12) + 12) % 12;
  }
  return map;
}

/** Spectral-flux onset strength. Returns the full-band (high-passed, unit-std)
 *  onset envelope used for tempo + beats, plus a LOW-BAND flux envelope (sub-~150
 *  Hz, raw) used for downbeat detection — kicks land on the "1" — plus a per-frame
 *  12-bin chroma (pitch-class energy profile), for structure detection (see structure.ts).
 *  Chroma rides the SAME per-frame magnitude spectrum already computed for onset flux — no
 *  second FFT pass, just one more accumulation per bin using a precomputed bin→pitch-class map. */
function onsetEnvelope(
  buffer: AudioLike,
): { env: Float32Array; lowEnv: Float32Array; hiEnv: Float32Array; loudEnv: Float32Array; chroma: Float32Array; envRate: number; sig: Float32Array; sr: number } | null {
  const { sig, sr } = decimateMono(buffer);
  const n = sig.length;
  if (n < FFT_SIZE * 4) return null;

  const fft = new FFT(FFT_SIZE);
  const win = hannPeriodic(FFT_SIZE);
  const bins = FFT_SIZE >> 1;
  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  const prevMag = new Float32Array(bins);
  const harm = new Float32Array(bins); // per-bin slow EMA of the sustained (harmonic) magnitude
  // Bins up to ~150 Hz carry the kick — their flux marks downbeats.
  const lowCut = Math.max(2, Math.min(bins - 1, Math.round((150 * FFT_SIZE) / sr)));
  // EMA coefficient for the sustained-level tracker (~HARM_TAU_SEC at this frame rate).
  const harmA = 1 - Math.exp(-1 / (HARM_TAU_SEC * (sr / HOP)));
  const chromaMap = buildChromaBinMap(FFT_SIZE, sr);

  const frames = Math.floor((n - FFT_SIZE) / HOP) + 1;
  if (frames < 8) return null;
  const flux = new Float32Array(frames);
  const lowEnv = new Float32Array(frames);
  const hiEnv = new Float32Array(frames); // flux above ~2 kHz: the click of a kick, a hat, a clap
  const hiCut = Math.max(2, Math.min(bins - 1, Math.round((2000 * FFT_SIZE) / sr)));
  const loudEnv = new Float32Array(frames); // broadband loudness → phrase structure
  const chroma = new Float32Array(frames * CHROMA_BINS); // per-frame pitch-class energy → structure

  for (let f = 0; f < frames; f++) {
    const start = f * HOP;
    for (let i = 0; i < FFT_SIZE; i++) {
      re[i] = sig[start + i] * win[i];
      im[i] = 0;
    }
    fft.transform(re, im);
    let sum = 0;
    let lowSum = 0;
    let hiSum = 0;
    let loud = 0;
    const chromaBase = f * CHROMA_BINS;
    for (let k = 1; k < bins; k++) {
      const raw = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      loud += raw; // sustained spectral magnitude ≈ loudness (drops/breakdowns) — stays RAW
      const pc = chromaMap[k];
      if (pc >= 0) chroma[chromaBase + pc] += raw; // same magnitude, no extra FFT — see buildChromaBinMap
      // Transient-emphasised magnitude: measure the excess over this bin's sustained level (the
      // PRE-transient background — update the EMA after), so pads/vibrato/held tones don't drive
      // the flux. log-magnitude still tames the loud-vs-quiet dynamic range. See percussiveMag.
      const mag = percussiveMag(raw, harm[k], PERC_MIX);
      harm[k] += harmA * (raw - harm[k]);
      const d = mag - prevMag[k];
      if (d > 0) {
        sum += d; // half-wave rectify: only energy INCREASES are onsets
        if (k <= lowCut) lowSum += d;
        else if (k >= hiCut) hiSum += d;
      }
      prevMag[k] = mag;
    }
    flux[f] = sum;
    lowEnv[f] = lowSum;
    hiEnv[f] = hiSum;
    loudEnv[f] = loud;
  }

  const envRate = sr / HOP;
  // High-pass: subtract a ~0.4 s moving average so a slow loudness swell doesn't
  // bias the DP, then rectify. Leaves crisp transient peaks on a zero floor.
  const halfWin = Math.max(1, Math.round(envRate * 0.2));
  const env = new Float32Array(frames);
  let acc = 0;
  for (let f = 0; f < frames; f++) {
    acc += flux[f];
    if (f >= 2 * halfWin + 1) acc -= flux[f - (2 * halfWin + 1)];
    const wlen = Math.min(f + 1, 2 * halfWin + 1);
    const mean = acc / wlen;
    env[f] = Math.max(0, flux[f] - mean);
  }
  // Normalise to unit std so thresholds and DP costs are scale-free.
  let mean = 0;
  for (let f = 0; f < frames; f++) mean += env[f];
  mean /= frames;
  let varSum = 0;
  for (let f = 0; f < frames; f++) {
    const d = env[f] - mean;
    varSum += d * d;
  }
  const std = Math.sqrt(varSum / frames) || 1;
  for (let f = 0; f < frames; f++) env[f] /= std;

  return { env, lowEnv, hiEnv, loudEnv, chroma, envRate, sig, sr };
}

/** Low-band onset strength at a frame: the largest of the frame and its neighbours. */
function lowAt(lowEnv: Float32Array, f: number): number {
  let s = 0;
  for (let d = -1; d <= 1; d++) {
    const j = f + d;
    if (j >= 0 && j < lowEnv.length && lowEnv[j] > s) s = lowEnv[j];
  }
  return s;
}

/** How much more low-band onset the OFF-beats carry than the beats, as a ratio. */
export function offbeatKickRatio(lowEnv: Float32Array, beatFrames: number[]): number {
  const m = beatFrames.length;
  if (m < 8) return 0;
  let on = 0;
  let off = 0;
  for (let i = 0; i + 1 < m; i++) {
    on += lowAt(lowEnv, beatFrames[i]);
    off += lowAt(lowEnv, Math.round((beatFrames[i] + beatFrames[i + 1]) / 2));
  }
  return on > 0 ? off / on : off > 0 ? Infinity : 0;
}

/** The last ratio onTheKick saw (diagnostics: scripts/synclab/earlab reads it per track). */
export let lastOffbeatKickRatio = 0;

/** ★ NO HALF-BEAT "CORRECTION" (operator, 2026-11-18, twice: first "the grid problems are obvious",
 *  then, after v5 shipped one, "sync is misaligned, from the start they are off"). The tracker scores
 *  full-band flux, so in principle an off-beat open hat can win the beat from a kick, and v5 moved the
 *  whole grid half a beat whenever the half-way points carried 1.25x the low-band (sub-150 Hz) onset
 *  of the beats. On real material that band holds bass notes and sidechain-pumped sub as well as
 *  kicks. scripts/synclab/earlab measured the ratio on eleven real tracks and their resampled twins:
 *  0.3-1.7 on correct grids, and 3.17 on Stardust sped down 4 %, whose grid was ON the kicks (the
 *  twin agrees with the original to 0.5 ms once unflipped; checked on the waveform): French house's
 *  off-beat bass outweighs its kick down there. At 1.25 it flipped Stardust itself; at 3 its twin;
 *  it fixed no real track. The low band cannot tell a kick from a bass note, so the grid is left as
 *  tracked and the ratio is kept for diagnostics only (a grid on hats over a kick-less beat reads ~100). */
function onTheKick(lowEnv: Float32Array, beatFrames: number[]): number[] {
  lastOffbeatKickRatio = offbeatKickRatio(lowEnv, beatFrames);
  return beatFrames;
}

/** Estimate the 4/4 downbeat phase: the beat offset (0..beatsPerBar-1) whose beats
 *  carry the most low-band onset energy on average. Returns the index in `beats[]`
 *  of the first downbeat. Assumes 4/4 (overwhelmingly common in DJ material). */
function detectDownbeat(lowEnv: Float32Array, beatFrames: number[], beatsPerBar: number): number {
  const m = beatFrames.length;
  if (m < beatsPerBar * 2) return 0;
  // Per-beat low-band strength: sum a small window around each beat frame.
  const strength = new Float32Array(m);
  const w = 2;
  for (let i = 0; i < m; i++) {
    const c = beatFrames[i];
    let s = 0;
    for (let d = -w; d <= w; d++) {
      const f = c + d;
      if (f >= 0 && f < lowEnv.length) s += lowEnv[f];
    }
    strength[i] = s;
  }
  let bestPhase = 0;
  let best = -Infinity;
  for (let p = 0; p < beatsPerBar; p++) {
    let sum = 0;
    let cnt = 0;
    for (let i = p; i < m; i += beatsPerBar) {
      sum += strength[i];
      cnt++;
    }
    const avg = cnt ? sum / cnt : 0;
    if (avg > best) {
      best = avg;
      bestPhase = p;
    }
  }
  return bestPhase;
}

// Checkerboard-novelty radii to try, in BARS (see structure.ts's multiScaleNovelty) — spans the
// range DJ phrases actually come in (a short fill through a whole 32-bar section). Filtered down
// to whatever fits the track's actual bar count at call time.
const NOVELTY_RADII_BARS = [4, 8, 16, 32];
// Minimum bars between two accepted section boundaries — short enough not to miss a real 8-bar
// phrase, long enough that the checkerboard novelty's own local-maximum picking (already
// spacing-aware) isn't fighting a second, redundant constraint at odds with it.
const MIN_BOUNDARY_SPACING_BARS = 8;
// Blend weight for the chroma (content) novelty vs. the loudness (energy) novelty — see
// detectStructure. Chroma gets the larger share: it catches transitions loudness alone misses
// (a verse→chorus at similar volume), which is the entire reason this replaced a loudness-only
// detector. Loudness stays in the mix because a pure energy build/drop can happen with almost no
// harmonic change (a filter sweep into a drop on the same chord), which chroma alone would miss.
const CHROMA_NOVELTY_WEIGHT = 0.6;

/** Structure (section) detection — Phase 2 + 3 from the design: a per-bar chroma self-similarity
 *  matrix + multi-scale checkerboard novelty finds VARIABLE-length section boundaries (replacing
 *  the old single-uniform-period comb fit, which could only ever describe a track as one fixed
 *  8/16/32-bar grid), blended with the loudness-novelty the old detector already used. The SAME
 *  matrix is then block-averaged between boundaries and greedily clustered (structure.ts's
 *  labelSegments) so a REPEATED section reuses its first letter — the rekordbox-style A/B/C/D
 *  labelling. Returns boundary times (s), their letters, and a representative bars-per-phrase
 *  (median segment length) for legacy consumers that jump by a fixed bar count when `phrases` is
 *  empty (Deck.phraseJump's fallback). Null on a track too short to assert any structure. */
function detectStructure(
  loudEnv: Float32Array,
  chroma: Float32Array,
  beatFrames: number[],
  beats: Float32Array,
  downbeat: number,
  beatsPerBar: number,
): { phrases: Float32Array; phraseLabels: string[]; phraseBars: number } | null {
  const m = beats.length;
  const bpb = beatsPerBar;
  // Bar start beat indices (downbeats).
  const barStart: number[] = [];
  for (let i = downbeat; i < m; i += bpb) barStart.push(i);
  const numBars = barStart.length;
  if (numBars < 16) return null; // too short to assert section structure

  // Per-bar mean loudness AND mean chroma over the bar's frame span — the same bar spans, two
  // different features, so both novelty curves talk about exactly the same points in time.
  const barEnergy = new Float64Array(numBars);
  const barChroma: Float32Array[] = [];
  for (let b = 0; b < numBars; b++) {
    // ★ CLAMPED AT FRAME 0. A constant grid can put its first beat a hair BEFORE 0 s (deadmau5 "Where
    // My Keys?": −0.0019 s), and a beat's frame is shifted back half an FFT besides — so bar 0's first
    // frame came out NEGATIVE, the loop read loudEnv[-1] / chroma[-12] (undefined → NaN), and one NaN
    // bar made pickBoundaries' threshold NaN: no boundary could pass it and the track got NO sections
    // at all (32 of 451 analysed tracks in the local cache, every one on a constant grid).
    const startFrame = Math.max(0, beatFrames[barStart[b]]);
    const endBeat = b + 1 < numBars ? barStart[b + 1] : Math.min(m - 1, barStart[b] + bpb);
    const endFrame = beatFrames[endBeat];
    let s = 0;
    let c = 0;
    const chromaVec = new Float32Array(CHROMA_BINS);
    for (let f = startFrame; f < endFrame && f < loudEnv.length; f++) {
      s += loudEnv[f];
      c++;
      const base = f * CHROMA_BINS;
      for (let p = 0; p < CHROMA_BINS; p++) chromaVec[p] += chroma[base + p];
    }
    barEnergy[b] = c ? s / c : 0;
    barChroma.push(l2normalize(chromaVec));
  }

  // Loudness novelty (bar-to-bar absolute change, normalised to its own peak) — the old
  // detector's whole signal, kept as one component of the blend (see CHROMA_NOVELTY_WEIGHT).
  const loudNovelty = new Float32Array(numBars);
  let loudPeak = 1e-9;
  for (let b = 1; b < numBars; b++) {
    loudNovelty[b] = Math.abs(barEnergy[b] - barEnergy[b - 1]);
    if (loudNovelty[b] > loudPeak) loudPeak = loudNovelty[b];
  }
  for (let b = 0; b < numBars; b++) loudNovelty[b] /= loudPeak;

  const ssm = buildSSM(barChroma);
  const radii = NOVELTY_RADII_BARS.filter((L) => numBars >= 2 * L + 1);
  const chromaNovelty = radii.length ? multiScaleNovelty(ssm, numBars, radii) : new Float32Array(numBars);

  const combined = new Float32Array(numBars);
  for (let b = 0; b < numBars; b++) {
    combined[b] = CHROMA_NOVELTY_WEIGHT * chromaNovelty[b] + (1 - CHROMA_NOVELTY_WEIGHT) * loudNovelty[b];
  }

  const boundaries = pickBoundaries(combined, numBars, MIN_BOUNDARY_SPACING_BARS);
  if (boundaries.length < 2) return null; // nothing distinguishable found beyond "the track starts"

  const phraseLabels = labelSegments(ssm, numBars, boundaries);
  const phrases = Float32Array.from(boundaries.map((b) => beats[barStart[b]]));

  // Representative bars-per-phrase (median segment length) for Deck.phraseJump's fallback jump
  // when `phrases` runs out — a diagnostic/legacy number now that sections are variable-length,
  // not the single defining period the old detector produced.
  const lens = boundaries.slice(1).map((b, i) => b - boundaries[i]);
  lens.push(numBars - boundaries[boundaries.length - 1]);
  lens.sort((a, b) => a - b);
  const phraseBars = lens.length ? lens[lens.length >> 1] : 16;

  return { phrases, phraseLabels, phraseBars };
}

/** Tempo (BPM) from the onset envelope via prior-weighted autocorrelation. */
function estimateTempo(env: Float32Array, envRate: number): number | null {
  const frames = env.length;
  const minLag = Math.max(2, Math.floor((60 * envRate) / 180));
  const maxLag = Math.min(frames - 2, Math.ceil((60 * envRate) / 60));
  if (maxLag <= minLag) return null;
  // ★ THE PEAK FALLS BETWEEN LAGS (operator, 2026-11-18: "from the start they are off"). Onset peaks
  // are a frame or two wide, so their autocorrelation peak is too, and it was read only at whole-frame
  // lags (21.3 ms). A tempo whose period lands half-way between two frames (131 BPM: 21.46 frames)
  // lost most of its peak to that sampling, and a 3/2-long lag that happened to sit on a whole frame
  // won: three real tracks sped up 4 % (Galantis, Summit, Orbital at ~131 BPM) read as ~88. So the
  // envelope is smoothed a little for this estimate only (sigma 1.5 frames, which widens the peak past
  // the sampling) and the score is read at quarter-frame lags.
  const sm = new Float32Array(frames);
  {
    const sig = 1.5;
    const r = 5;
    const k: number[] = [];
    let ks = 0;
    for (let d = -r; d <= r; d++) {
      const v = Math.exp(-0.5 * (d / sig) ** 2);
      k.push(v);
      ks += v;
    }
    for (let f = 0; f < frames; f++) {
      let a = 0;
      for (let d = -r; d <= r; d++) {
        const g = f + d;
        if (g >= 0 && g < frames) a += env[g] * k[d + r];
      }
      sm[f] = a / ks;
    }
  }
  const acf = new Float32Array(maxLag + 2);
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    if (lag < 1) continue;
    let s = 0;
    for (let f = lag; f < frames; f++) s += sm[f] * sm[f - lag];
    acf[lag] = s / (frames - lag); // average correlation — fair across lags (no short-lag bias)
  }
  // cubic (Catmull-Rom) read between whole lags
  const at = (x: number) => {
    const i = Math.floor(x);
    const t = x - i;
    const p0 = acf[Math.max(minLag - 1, i - 1)], p1 = acf[i], p2 = acf[Math.min(maxLag + 1, i + 1)], p3 = acf[Math.min(maxLag + 1, i + 2)];
    return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
  };
  let lag = -1;
  let bestScore = -Infinity;
  for (let x = minLag; x <= maxLag; x += 0.25) {
    const bpmL = (60 * envRate) / x;
    // gentle log-normal prior centred on ~125 BPM tames half/double octave errors
    const s = at(x) * Math.exp(-0.5 * Math.pow(Math.log2(bpmL / 125) / 0.7, 2));
    if (s > bestScore) {
      bestScore = s;
      lag = x;
    }
  }
  if (lag <= 0) return null;

  let bpm = (60 * envRate) / lag;
  while (bpm < 85) bpm *= 2;
  while (bpm > 175) bpm /= 2;
  return bpm;
}

/** Ellis (2007) dynamic-programming beat tracking. Returns beat frame indices.
 *  Finds the sequence of beats maximising onset alignment + period regularity. */
function trackBeats(env: Float32Array, envRate: number, bpm: number): number[] {
  const frames = env.length;
  const period = (60 * envRate) / bpm; // frames per beat
  if (period < 2 || frames < period * 2) return [];

  // localscore: lightly Gaussian-smoothed onset envelope (std = period/32) so a
  // single beat draws from a small neighbourhood, not one noisy frame.
  const sigma = Math.max(1, period / 32);
  const half = Math.ceil(sigma * 3);
  const kernel = new Float32Array(2 * half + 1);
  let ksum = 0;
  for (let i = -half; i <= half; i++) {
    const v = Math.exp(-0.5 * (i / sigma) * (i / sigma));
    kernel[i + half] = v;
    ksum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= ksum;
  const local = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let s = 0;
    for (let i = -half; i <= half; i++) {
      const j = f + i;
      if (j >= 0 && j < frames) s += env[j] * kernel[i + half];
    }
    local[f] = s;
  }

  // Predecessor search window: roughly [-2·period, -period/2]. The transition cost
  // is a log-squared penalty on deviating from the target period (tightness).
  const tightness = 100;
  const wMin = Math.round(period / 2);
  const wMax = Math.round(2 * period);
  const winLen = wMax - wMin + 1;
  const txcost = new Float32Array(winLen);
  for (let d = 0; d < winLen; d++) {
    const delta = wMin + d; // actual gap in frames (positive)
    txcost[d] = -tightness * Math.pow(Math.log(delta / period), 2);
  }

  const cumscore = new Float32Array(frames);
  const backlink = new Int32Array(frames).fill(-1);
  let localMax = 0;
  for (let f = 0; f < frames; f++) if (local[f] > localMax) localMax = local[f];
  const startThresh = 0.01 * localMax;
  let started = false;

  for (let f = 0; f < frames; f++) {
    let best = -Infinity;
    let bestPrev = -1;
    for (let d = 0; d < winLen; d++) {
      const prev = f - (wMin + d);
      if (prev < 0) break; // gaps only grow as d grows → rest are also invalid
      const score = txcost[d] + cumscore[prev];
      if (score > best) {
        best = score;
        bestPrev = prev;
      }
    }
    if (bestPrev < 0 || (!started && local[f] < startThresh)) {
      // No valid predecessor yet (or still in the silent lead-in): start fresh.
      cumscore[f] = local[f];
      backlink[f] = -1;
    } else {
      cumscore[f] = local[f] + best;
      backlink[f] = bestPrev;
      if (local[f] >= startThresh) started = true;
    }
  }

  // Choose the final beat: the strongest local maximum of cumscore in the tail,
  // then backtrace the links. Ellis picks the last cumscore peak above half the
  // median of all peaks, so a fade-out tail doesn't anchor on noise.
  const peaks: number[] = [];
  for (let f = 1; f < frames - 1; f++) {
    if (cumscore[f] > cumscore[f - 1] && cumscore[f] >= cumscore[f + 1]) peaks.push(f);
  }
  if (!peaks.length) return [];
  const sorted = peaks.map((p) => cumscore[p]).sort((a, b) => a - b);
  const med = sorted[sorted.length >> 1];
  const thresh = 0.5 * med;
  let tail = -1;
  for (let i = peaks.length - 1; i >= 0; i--) {
    if (cumscore[peaks[i]] >= thresh) {
      tail = peaks[i];
      break;
    }
  }
  if (tail < 0) tail = peaks[peaks.length - 1];

  const beats: number[] = [];
  for (let f = tail; f >= 0; f = backlink[f]) {
    beats.push(f);
    if (backlink[f] < 0) break;
  }
  beats.reverse();
  return beats;
}

/** Least-squares fit of beat time = firstBeat + index·interval over the tracked
 *  beats — the best constant grid for legacy consumers (loops, snap, sync math). */
function fitConstantGrid(beatTimes: Float32Array): { firstBeat: number; interval: number } {
  const m = beatTimes.length;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < m; i++) {
    sx += i;
    sy += beatTimes[i];
    sxx += i * i;
    sxy += i * beatTimes[i];
  }
  const denom = m * sxx - sx * sx;
  const interval = denom !== 0 ? (m * sxy - sx * sy) / denom : beatTimes[1] - beatTimes[0];
  const firstBeat = (sy - interval * sx) / m;
  return { firstBeat, interval };
}

/** Full dynamic beat analysis → a Beatgrid carrying both the tracked `beats[]`
 *  (the dynamic grid) and a best-fit constant bpm/firstBeat/interval. */
export function detectBeats(buffer: AudioLike): Beatgrid | null {
  const onset = onsetEnvelope(buffer);
  if (!onset) return null;
  const bpm0 = estimateTempo(onset.env, onset.envRate);
  if (!bpm0) return null;

  let frameBeats = onTheKick(onset.lowEnv, trackBeats(onset.env, onset.envRate, bpm0));
  if (frameBeats.length < 2) {
    // DP failed (very short / percussive-sparse) — fall back to a uniform grid at
    // the estimated tempo, phased to the global onset comb.
    return uniformFallback(onset.env, onset.envRate, bpm0);
  }

  let beats: Float32Array = new Float32Array(frameBeats.length);
  for (let i = 0; i < frameBeats.length; i++) beats[i] = frameTime(frameBeats[i], onset.envRate);
  regularizeBeats(beats);
  // A track made at one tempo gets ONE comb: the tracker's wanderings cannot move it (constantFit).
  const fit = constantFit(beats);
  lastConstantFit = fit;
  if (fit.constant) {
    // Which half of the beat is the beat: the tracker's majority, unless the half-way points carry
    // several times the low band (the kick's body) with the high band (its click) not falling away —
    // see KICK_SIDE_FLIP_LOW.
    const sides = combSides(fit, beats[0], beats[beats.length - 1], onset.lowEnv, onset.hiEnv, onset.envRate);
    fit.lowRatio = sides.low;
    fit.hiRatio = sides.hi;
    if (sides.low >= KICK_SIDE_FLIP_LOW && sides.hi >= KICK_SIDE_FLIP_HI) {
      fit.phase += fit.period / 2;
      fit.flipped = true;
    }
    beats = combBeats(fit, beats[0], beats[beats.length - 1]);
    const lead = FFT_SIZE / (2 * HOP);
    frameBeats = Array.from(beats, (t) => Math.round(t * onset.envRate - lead));
  }

  const { firstBeat, interval } = fitConstantGrid(beats);
  const safeInterval = interval > 0.05 && interval < 2 ? interval : 60 / bpm0;
  const bpm = Math.round((60 / safeInterval) * 100) / 100;
  const beatsPerBar = 4;
  const downbeat = detectDownbeat(onset.lowEnv, frameBeats, beatsPerBar);
  const structure = detectStructure(onset.loudEnv, onset.chroma, frameBeats, beats, downbeat, beatsPerBar);
  const bounds = contentBounds(onset.loudEnv, onset.envRate);
  return {
    bpm,
    firstBeat,
    interval: safeInterval,
    beats,
    downbeat,
    beatsPerBar,
    phrases: structure?.phrases,
    phraseLabels: structure?.phraseLabels,
    phraseBars: structure?.phraseBars,
    firstSound: bounds?.firstSound,
    lastSound: bounds?.lastSound,
    gridKind: fit.constant ? "constant" : "dynamic",
    ...(fit.flipped ? { gridMoved: true } : {}),
  };
}

/** Content bounds from the broadband loudness envelope: the first / last time the track
 *  is meaningfully loud, trimming a quiet intro and a fade-out / dead tail. Threshold is a
 *  fraction of a ROBUST peak (90th-percentile loudness, so one spike doesn't set the bar),
 *  and we keep a small guard before/after the crossing so we don't clip a soft pickup note.
 *  Null when the envelope is too short or essentially flat (no usable structure). */
function contentBounds(loud: Float32Array, rate: number): { firstSound: number; lastSound: number } | null {
  const n = loud.length;
  if (n < 8 || rate <= 0) return null;
  const sorted = Float32Array.from(loud).sort();
  const p90 = sorted[Math.min(n - 1, Math.floor(n * 0.9))] || sorted[n - 1] || 0;
  if (p90 <= 0) return null;
  const thr = p90 * 0.12; // ~ -18 dB of the body loudness counts as "sound"
  let lo = 0;
  while (lo < n && loud[lo] < thr) lo++;
  let hi = n - 1;
  while (hi > lo && loud[hi] < thr) hi--;
  if (hi <= lo) return null; // flat / all-quiet → no usable bounds
  const guard = Math.round(rate * 0.25); // 0.25 s leeway so a soft onset/decay isn't clipped
  const firstSound = Math.max(0, lo - guard) / rate;
  const lastSound = Math.min(n - 1, hi + guard) / rate;
  return { firstSound, lastSound };
}

/** Uniform-grid fallback (matches the old detector's phase search) when DP can't
 *  produce a beat sequence. No `beats[]`, so consumers use the constant comb. */
function uniformFallback(env: Float32Array, envRate: number, bpm: number): Beatgrid {
  const frames = env.length;
  const intervalF = (60 * envRate) / bpm;
  const steps = Math.max(16, Math.round(intervalF));
  let bestPhase = 0;
  let bestScore = -Infinity;
  for (let s = 0; s < steps; s++) {
    const phase = (s / steps) * intervalF;
    let score = 0;
    for (let b = phase; b < frames; b += intervalF) {
      const fi = Math.round(b);
      if (fi >= 0 && fi < frames) score += env[fi];
    }
    if (score > bestScore) {
      bestScore = score;
      bestPhase = phase;
    }
  }
  return { bpm: Math.round(bpm * 100) / 100, firstBeat: frameTime(bestPhase, envRate), interval: 60 / bpm };
}

// ★ WHERE A BEAT IS, TO THE MILLISECOND (operator, 2026-11-18: "sync has problems with phasing and
// alignment, i notice it more now that the ui changed and the grid problems are obvious").
//
// Two measured faults in turning a tracked frame into a time, both visible on the new grid:
//   1. A frame was stamped with the time its analysis window STARTS. Spectral flux peaks when an
//      onset reaches the window's CENTRE (flux = w(x) − w(x + HOP) is −cos(2πx/N) for a Hann window
//      at 50 % hop, largest at x = N/2), so every beat line sat FFT_SIZE/2 early: measured against
//      click tracks with known beat times, −23 to −24 ms at every tempo (beatPositionResolution).
//   2. A beat could only fall on the 21.3 ms frame lattice (HOP 512 at the decimated 24 kHz), so a
//      steady 128.00 BPM track alternated 469.3 / 448.0 ms intervals (scripts/synclab/real-grids.json)
//      and every line wobbled up to ±11 ms off its transient. On two different tracks those errors are
//      independent, which is the floor the SYNC loop could never get under (0.019 beats RMS from
//      quantisation alone, beatPositionResolution / gridJitterEstimate).
// So: stamp the window's centre, then find the actual attack within ±2 hops of it on a 0.67 ms energy
// envelope of the same decimated signal (the steepest rise in log energy, floored so a quiet lead-in
// cannot win). The search never leaves ±2 hops (43 ms), so it cannot jump to a neighbouring 16th.

/** The time a flux frame stands for: the CENTRE of its analysis window (see above). */
function frameTime(frame: number, envRate: number): number {
  return (frame + FFT_SIZE / (2 * HOP)) / envRate;
}

export interface ConstantFit {
  constant: boolean;
  period: number; // s
  phase: number; // s: a comb line (t = phase + k·period)
  /** fraction of tracked beats within 0.08 beat of the comb, and of the comb moved half a beat */
  on: number;
  off: number;
  /** second-harmonic coherence of the tracked beats at `period` (1 = a perfect comb or half-comb) */
  r2: number;
  /** RMS (ms) of the beats on the comb or its half, about it */
  rmsMs?: number;
  /** onset strength at the comb's half-way points over at its lines: low band, high band */
  lowRatio?: number;
  hiRatio?: number;
  /** the comb was moved half a beat off the tracker's majority onto the kick */
  flipped?: boolean;
}

/** ★ WHICH HALF OF THE BEAT IS THE BEAT — and a miss is better than a wrong move (operator, 2026-11-18;
 *  v5's automatic half-beat flip moved correct grids and was half of what they heard go wrong). A
 *  constant comb has one phase decision for the whole track, taken from the tracker's majority. On
 *  Stardust the majority is wrong: it spent 57 % of the track on the off-beat open hat, and the comb sat
 *  between the kicks at 100 s and 300 s (checked on the waveform: the kick's low boom and its click
 *  both half a beat from the lines). Onset strength at the comb's half-way points over at its lines,
 *  low band (sub-150 Hz) / high band (>2 kHz), measured on all 60 tracks of the community pool
 *  (scripts/synclab/earlab --grids --community; 34 gridded constant):
 *    Stardust 5.27 / 0.95 — the only track it moves; checked on the waveform after the move: the
 *      lines on the kicks at 100 s; its twins at x1.034 / x0.96 land on the same half to 0.6 / 3.5 ms
 *    next highest low band: "BY DESIGN" (Kasane Teto) 2.64 / 0.65 — not moved (the waveform is
 *      ambiguous: kick and clap alternate every half beat); then Summit 1.36, Cleo Sol 1.26, Tyler
 *      1.25, JPEGMAFIA 1.25; the rest ≤1.18
 *  A bass line or sidechained sub on the off-beat lifts the low band a little, a hat lifts only the
 *  high band; a whole kick on the off-beat lifts the low band several times while its click keeps
 *  the high band up. The thresholds sit well clear of every unmoved track (low ≥4, not the 2.5 first
 *  tried, which "BY DESIGN" crossed on the low band alone). A miss is fixed with X; the BPM chip
 *  marks every automatic move (½) so it can be checked. */
export const KICK_SIDE_FLIP_LOW = 4;
export const KICK_SIDE_FLIP_HI = 0.8;

function combSides(fit: ConstantFit, from: number, to: number, low: Float32Array, hi: Float32Array, envRate: number): { low: number; hi: number } {
  const lead = FFT_SIZE / (2 * HOP);
  const at = (e: Float32Array, t: number) => {
    const c = Math.round(t * envRate - lead);
    let v = 0;
    for (let d = -1; d <= 1; d++) if (c + d >= 0 && c + d < e.length && e[c + d] > v) v = e[c + d];
    return v;
  };
  let lOn = 0, lOff = 0, hOn = 0, hOff = 0;
  const k0 = Math.ceil((from - fit.phase) / fit.period);
  const k1 = Math.floor((to - fit.phase) / fit.period);
  for (let k = k0; k < k1; k++) {
    const t = fit.phase + k * fit.period;
    lOn += at(low, t);
    hOn += at(hi, t);
    lOff += at(low, t + fit.period / 2);
    hOff += at(hi, t + fit.period / 2);
  }
  return { low: lOn > 0 ? lOff / lOn : 0, hi: hOn > 0 ? hOff / hOn : 0 };
}
/** The last fit detectBeats made (diagnostics: scripts/synclab/earlab reads it per track). */
export let lastConstantFit: ConstantFit | null = null;

/** Thresholds, measured on eleven real tracks (scripts/synclab/earlab): the seven sequenced ones read
 *  on+off 87-100 % with r2 0.79-0.99; the live and DJ-mix ones 53-77 % / 0.19-0.66. */
export const CONSTANT_MIN_ONOFF = 0.85;
export const CONSTANT_MIN_R2 = 0.75;
/** …and the beats that agree with it do so to within this RMS: the sequenced tracks read 4-12 ms
 *  (the tracker's own residual after regularizeBeats); a 3 % rubato on a 16-beat cycle reads ~25 ms
 *  and must keep its dynamic grid (detectorNoiseFloor's rubato control). */
export const CONSTANT_MAX_RMS_MS = 15;

/** ★ ONE TEMPO, ONE COMB (operator, 2026-11-18: synced decks "fall out of alignment while in a
 *  sync/master relationship"). Music made in a DAW or on a drum machine runs at one exact tempo, and
 *  rekordbox/Serato grid it with one BPM and one phase. The tracker instead follows whatever onsets are
 *  strongest bar by bar, and on real tracks it wanders: measured with scripts/synclab/earlab, Stardust's
 *  tracked beats sit on the off-beat from ~20 s to ~119 s and on the kicks after ~127 s (checked on the
 *  waveform), while the AUDIO's own pulse (a period fit to the onset envelope of the whole track) holds
 *  one phase within ±0.05 beat throughout at 124.22 BPM. SYNC locks to the beat list and feeds its
 *  local spacing forward as tempo, so a wander on either deck pulled the pair apart (232 ms with the
 *  grids reading 0).
 *
 *  The fit: the period that makes the tracked beats most coherent at the SECOND harmonic
 *  (exp(4πi·t/P): a section on the off-beat is half a beat out and still agrees, so the wanderings do
 *  not bend the period), refined by least squares over the beats on the comb or on its half; the
 *  phase is the cluster most beats sit in (the tracker is on the kick for most of a track; the
 *  minority is the excursion). Constant when ≥85 % of beats sit within 0.08 beat of the comb or its
 *  half, r2 ≥ 0.75 and those beats sit within 15 ms RMS of it. Live drums, tempo ramps, rubato and DJ
 *  mixes do not pass and keep the dynamic grid. */
export function constantFit(beats: ArrayLike<number>): ConstantFit {
  const n = beats.length;
  const none: ConstantFit = { constant: false, period: 0, phase: 0, on: 0, off: 0, r2: 0, rmsMs: Infinity };
  if (n < 32) return none;
  const ibi: number[] = [];
  for (let i = 1; i < n; i++) ibi.push(beats[i] - beats[i - 1]);
  ibi.sort((a, b) => a - b);
  const iv0 = ibi[ibi.length >> 1];
  if (!(iv0 > 0)) return none;
  const r2At = (P: number) => {
    let re = 0, im = 0;
    for (let i = 0; i < n; i++) {
      const a = (4 * Math.PI * beats[i]) / P;
      re += Math.cos(a);
      im += Math.sin(a);
    }
    return Math.hypot(re, im) / n;
  };
  let P = iv0, best = -1;
  for (let k = -400; k <= 400; k++) {
    const p = iv0 * (1 + k * 2.5e-5); // ±1 %, 0.0025 % steps
    const r = r2At(p);
    if (r > best) { best = r; P = p; }
  }
  for (let k = -50; k <= 50; k++) {
    const p = P * (1 + k * 5e-7);
    const r = r2At(p);
    if (r > best) { best = r; P = p; }
  }
  // the dominant phase cluster (40 bins, circularly smoothed)
  const ph = (t: number, period: number, at = 0) => ((((t - at) / period) % 1) + 1) % 1;
  const hist = new Array(40).fill(0);
  for (let i = 0; i < n; i++) hist[Math.min(39, Math.floor(ph(beats[i], P) * 40))]++;
  let mode = 0, mv = -1;
  for (let b = 0; b < 40; b++) {
    let v = 0;
    for (let d = -2; d <= 2; d++) v += hist[(b + d + 40) % 40];
    if (v > mv) { mv = v; mode = b; }
  }
  let phase = ((mode + 0.5) / 40) * P;
  // least squares over the beats on the comb (the off-beat ones moved back by half a beat)
  for (let it = 0; it < 2; it++) {
    let sx = 0, sy = 0, sxx = 0, sxy = 0, m = 0;
    for (let i = 0; i < n; i++) {
      let d = ph(beats[i], P, phase);
      if (d > 0.5) d -= 1;
      let t = beats[i];
      if (Math.abs(d) < 0.08) { /* on */ } else if (Math.abs(Math.abs(d) - 0.5) < 0.08) t -= Math.sign(d) * 0.5 * P;
      else continue;
      const k = Math.round((t - phase) / P);
      sx += k; sy += t; sxx += k * k; sxy += k * t; m++;
    }
    const den = m * sxx - sx * sx;
    if (m < 16 || den === 0) break;
    P = (m * sxy - sx * sy) / den;
    phase = (sy - P * sx) / m;
  }
  let on = 0, off = 0, ss = 0;
  for (let i = 0; i < n; i++) {
    let d = ph(beats[i], P, phase);
    if (d > 0.5) d -= 1;
    if (Math.abs(d) < 0.08) { on++; ss += d * d; }
    else if (Math.abs(Math.abs(d) - 0.5) < 0.08) { off++; const e = Math.abs(d) - 0.5; ss += e * e; }
  }
  const rmsMs = on + off > 0 ? Math.sqrt(ss / (on + off)) * P * 1000 : Infinity;
  // the majority cluster is the beat; if the off-beat cluster is larger, the comb moves half a beat
  if (off > on) {
    phase += P / 2;
    [on, off] = [off, on];
  }
  const fit: ConstantFit = { constant: false, period: P, phase, on: on / n, off: off / n, r2: best, rmsMs };
  fit.constant = fit.on + fit.off >= CONSTANT_MIN_ONOFF && fit.r2 >= CONSTANT_MIN_R2 && rmsMs <= CONSTANT_MAX_RMS_MS && P > 0.2 && P < 1.6;
  return fit;
}

/** The comb's lines from `from` to `to` (s), inclusive of the nearest line before `from`. */
export function combBeats(fit: ConstantFit, from: number, to: number): Float32Array {
  const k0 = Math.floor((from - fit.phase) / fit.period);
  const k1 = Math.ceil((to - fit.phase) / fit.period);
  const out = new Float32Array(Math.max(0, k1 - k0 + 1));
  for (let k = k0; k <= k1; k++) out[k - k0] = fit.phase + k * fit.period;
  return out;
}

/** Half-width, in beats, of the local fit regularizeBeats draws each beat from. */
export const REGULARIZE_HALF = 6;

/** ★ A BEAT IS WHERE ITS NEIGHBOURS SAY, NOT WHERE ITS OWN FRAME FELL (operator, 2026-11-18: "they do
 *  not stay synced"). The tracker places each beat on the 21.3 ms frame lattice and picks among
 *  nearby onset peaks, so a tracked beat list carries 5-10 ms of per-beat jitter (second-difference
 *  sigma on eleven real tracks) that the music does not have: on sequenced tracks a constant comb fits
 *  the audio to under 1 ms RMS over 8-second windows. SYNC locks to these beats and feeds their local
 *  spacing forward as tempo, so that jitter became phase error and rate wobble on the follower.
 *  v5 tried to refine each beat to its own attack instead; on real material that grabbed whatever
 *  transient was nearest (hats, snares, bass) and TRIPLED the jitter (white sigma 7 ms -> 25 ms).
 *  So each beat is replaced by a robust local straight-line fit through its neighbours (±HALF beats:
 *  outliers beyond 3 MADs, floor 8 ms, are dropped and the line refitted). A steady beat comes out
 *  steady to about a millisecond; a gradual tempo drift (a live drummer, a DJ edit) is a line over
 *  six seconds and is followed; nothing is moved by more than a fraction of a beat. In place. */
export function regularizeBeats(beats: Float32Array, half = REGULARIZE_HALF): void {
  const n = beats.length;
  if (n < 2 * half + 1) return;
  const src = Float64Array.from(beats);
  const fit = (lo: number, hi: number, use: (k: number) => boolean) => {
    let sx = 0, sy = 0, sxx = 0, sxy = 0, m = 0;
    for (let k = lo; k <= hi; k++) {
      if (!use(k)) continue;
      sx += k; sy += src[k]; sxx += k * k; sxy += k * src[k]; m++;
    }
    const den = m * sxx - sx * sx;
    if (m < 3 || den === 0) return null;
    const b = (m * sxy - sx * sy) / den;
    return { a: (sy - b * sx) / m, b };
  };
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, Math.min(i - half, n - 1 - 2 * half));
    const hi = Math.min(n - 1, lo + 2 * half);
    const f0 = fit(lo, hi, () => true);
    if (!f0) continue;
    const res: number[] = [];
    for (let k = lo; k <= hi; k++) res.push(Math.abs(src[k] - (f0.a + f0.b * k)));
    const sorted = [...res].sort((x, y) => x - y);
    const mad = sorted[sorted.length >> 1];
    const cut = Math.max(0.008, 3 * mad);
    const f1 = fit(lo, hi, (k) => res[k - lo] <= cut) ?? f0;
    const v = f1.a + f1.b * i;
    // never move a beat by more than a quarter of the local beat: a fit that wants to is wrong
    if (Math.abs(v - src[i]) < 0.25 * Math.abs(f1.b)) beats[i] = v;
  }
}
