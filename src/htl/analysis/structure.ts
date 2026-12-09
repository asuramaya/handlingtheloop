// Music structure analysis — Phase 2 (variable-length section boundaries via a chroma
// self-similarity matrix + Foote checkerboard novelty) and Phase 3 (repeat-section labelling,
// A/B/C/D reusing a letter for a repeated section, same as rekordbox's phrase view).
//
// Pure, feature-vector-in / boundaries-and-labels-out — no audio, no FFT, no Beatgrid. beats.ts
// supplies bar-synchronous feature vectors (it already frames + FFTs the track for onset
// detection; chroma rides the SAME per-frame magnitude spectrum for free — see onsetEnvelope).
// Kept pure and separate so the actual segmentation MATH is unit-testable on synthetic feature
// sequences without needing a real audio fixture — the same shape as sampleBands/debrick/piTrim.
//
// Why this replaces the old single-period comb fit (detectPhrases): that approach could only
// ever output ONE uniform bar period (8, 16, or 32) for the whole track, so it structurally could
// not match rekordbox-style variable-length lettered sections (A/B/C/D...). A self-similarity
// matrix + checkerboard novelty (Foote, "Automatic Audio Segmentation Using a Measure of Audio
// Novelty", 2000) finds boundaries wherever the music's CONTENT actually changes — any length,
// any count — and the same matrix, block-averaged between boundaries, is what Phase 3 clusters
// to assign repeat labels.

/** Dot product of two equal-length vectors. Callers pass L2-NORMALIZED feature vectors, so this
 *  IS cosine similarity (no separate norm division needed here, and no need to store norms). */
function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** L2-normalize `v` in place; a near-zero vector (silence) is left at zero rather than blown up
 *  by dividing by ~0 — a silent bar then reads as maximally DISSIMILAR to everything (correct:
 *  a zero vector's dot product with anything is 0), not a noise-amplified false match. */
export function l2normalize(v: Float32Array): Float32Array {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const n = Math.sqrt(s);
  if (n > 1e-9) for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

/** Self-similarity matrix: ssm[i*n+j] = cosine similarity of vectors[i] and vectors[j], flat
 *  row-major N×N (N = vectors.length). Symmetric, diagonal = 1 (a bar is identical to itself). */
export function buildSSM(vectors: Float32Array[]): Float32Array {
  const n = vectors.length;
  const ssm = new Float32Array(n * n);
  for (let i = 0; i < n; i++) {
    ssm[i * n + i] = dot(vectors[i], vectors[i]); // 1 for a unit vector; less for a softly-normalised short one (centerRows)
    for (let j = i + 1; j < n; j++) {
      const s = dot(vectors[i], vectors[j]);
      ssm[i * n + j] = s;
      ssm[j * n + i] = s;
    }
  }
  return ssm;
}

// Foote's checkerboard kernel at radius L (bars): a 2L×2L block, +1 where the two offsets share
// a sign (both "before" the centre or both "after" — self-similar quadrants), −1 where they
// don't (cross quadrant — where a boundary shows up as a content mismatch), tapered by a radial
// Gaussian so the sharp block edges don't ring the novelty curve.
function checkerboardKernel(L: number): Float32Array {
  const size = 2 * L;
  const k = new Float32Array(size * size);
  const sigma = L / 2;
  for (let i = 0; i < size; i++) {
    const di = i - L + 0.5;
    for (let j = 0; j < size; j++) {
      const dj = j - L + 0.5;
      const sign = Math.sign(di) * Math.sign(dj);
      const gauss = Math.exp(-(di * di + dj * dj) / (2 * sigma * sigma));
      k[i * size + j] = sign * gauss;
    }
  }
  return k;
}

/** Checkerboard novelty at ONE radius L (bars): high where the SSM neighbourhood around bar `b`
 *  looks like two dissimilar blocks meeting — a section change. O(n·L²), trivial at bar
 *  resolution (n ~ a few hundred, L ~ single digits to a few dozen). Edge bars (within L of
 *  either end, where the kernel would run off the matrix) are left at 0. */
export function checkerboardNovelty(ssm: Float32Array, n: number, L: number): Float32Array {
  const novelty = new Float32Array(n);
  if (L < 1 || n < 2 * L + 1) return novelty;
  const kernel = checkerboardKernel(L);
  const size = 2 * L;
  for (let b = L; b < n - L; b++) {
    let s = 0;
    const base = b - L;
    for (let i = 0; i < size; i++) {
      const row = (base + i) * n;
      for (let j = 0; j < size; j++) s += ssm[row + base + j] * kernel[i * size + j];
    }
    novelty[b] = s;
  }
  return novelty;
}

/** Multi-scale novelty: run checkerboardNovelty at several radii (DJ phrases run anywhere from a
 *  few bars to 32) and combine by taking the max at each bar, each scale first normalised to its
 *  OWN peak so a short-radius scale (naturally smaller absolute values — smaller kernel, less
 *  summed contrast) isn't just drowned out by a long one. A boundary that's only strong at one
 *  scale (a short fill vs. a whole-section change) still shows up. */
export function multiScaleNovelty(ssm: Float32Array, n: number, radii: number[]): Float32Array {
  const combined = new Float32Array(n);
  for (const L of radii) {
    const nov = checkerboardNovelty(ssm, n, L);
    let peak = 1e-9;
    for (let b = 0; b < n; b++) if (nov[b] > peak) peak = nov[b];
    for (let b = 0; b < n; b++) combined[b] = Math.max(combined[b], nov[b] / peak);
  }
  return combined;
}

/** Peak-pick section boundaries from a novelty curve: local maxima above a ROBUST adaptive
 *  threshold (median + 1.5·MAD — scale-free, doesn't need per-track tuning the way a fixed
 *  constant would), enforcing a minimum spacing so one transition doesn't double-fire into two
 *  adjacent boundaries. Always includes bar 0 (the track always "starts a section"). Returns bar
 *  indices, ascending. */
export function pickBoundaries(novelty: Float32Array, n: number, minSpacing: number): number[] {
  if (n <= 0) return [0];
  // A non-finite value (NaN, ±∞) anywhere would make the median/MAD threshold NaN and silently reject
  // EVERY candidate — one bad bar erasing a whole track's structure. It reads as "no change" instead.
  if (novelty.subarray(0, n).some((x) => !Number.isFinite(x))) novelty = novelty.map((x) => (Number.isFinite(x) ? x : 0));
  const sorted = Float32Array.from(novelty.subarray(0, n)).sort();
  const median = sorted[sorted.length >> 1] ?? 0;
  let madSum = 0;
  for (let b = 0; b < n; b++) madSum += Math.abs(novelty[b] - median);
  const mad = n ? madSum / n : 0;
  const thresh = median + 1.5 * mad;
  const candidates: { b: number; score: number }[] = [];
  for (let b = 1; b < n - 1; b++) {
    if (novelty[b] > thresh && novelty[b] >= novelty[b - 1] && novelty[b] >= novelty[b + 1]) {
      candidates.push({ b, score: novelty[b] });
    }
  }
  candidates.sort((a, c) => c.score - a.score); // strongest first, so it wins a spacing conflict
  const chosen: number[] = [0];
  for (const c of candidates) {
    if (chosen.every((x) => Math.abs(x - c.b) >= minSpacing)) chosen.push(c.b);
  }
  chosen.sort((a, c) => a - c);
  return chosen;
}

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** Phase 3: label each boundary-delimited segment so a REPEATED section (chorus, drop…) reuses
 *  the SAME letter, in order of first appearance — A is whatever's heard first, B the first new
 *  thing after that, and a later segment similar enough to an earlier one inherits its letter
 *  instead of minting a new one. Reuses the SAME bar-level SSM boundaries came from (no new
 *  features/extraction — a segment's similarity to another is just its block of that matrix,
 *  averaged) via block-averaging into an N_segments×N_segments matrix.
 *
 *  Greedy + order-of-appearance, not global clustering: a DJ (and rekordbox) reads structure
 *  forward through the track, so "first heard = defines the letter, later repeats inherit it" is
 *  the behaviour that actually matches the reference, not a globally-optimal but order-blind
 *  clustering that could relabel an early section after seeing a later, more "central" one.
 *
 *  `boundaries` are bar indices (ascending, as from pickBoundaries); `n` is the SSM's bar count.
 *  The match threshold is a PERCENTILE of this track's own non-adjacent segment-pair similarities
 *  (not a fixed constant — absolute similarity varies hugely by genre/production, same reasoning
 *  as the adaptive threshold in pickBoundaries). Adjacent segments never merge — that would mean
 *  the boundary itself was spurious, a Phase 2 concern, not a labelling one. `maxLetters` caps
 *  how many distinct letters a very long, near-endless track can mint before new segments are
 *  forced onto their nearest existing cluster instead of spawning yet another one. */
export function labelSegments(ssm: Float32Array, n: number, boundaries: number[], maxLetters = 8): string[] {
  const segs = boundaries.length;
  if (segs === 0) return [];
  const ends = boundaries.slice(1).concat([n]);

  // Block-average similarity between every pair of segments, straight off the bar-level SSM.
  const segSim = new Float32Array(segs * segs);
  for (let i = 0; i < segs; i++) {
    for (let j = i; j < segs; j++) {
      let sum = 0;
      let cnt = 0;
      for (let bi = boundaries[i]; bi < ends[i]; bi++) {
        const row = bi * n;
        for (let bj = boundaries[j]; bj < ends[j]; bj++) {
          sum += ssm[row + bj];
          cnt++;
        }
      }
      const v = cnt ? sum / cnt : 0;
      segSim[i * segs + j] = v;
      segSim[j * segs + i] = v;
    }
  }

  // Adaptive match threshold from this track's own NON-ADJACENT segment-pair similarities,
  // floored by an ABSOLUTE match bar. Picked from the DEDUPED, rounded distribution rather than
  // the raw percentile rank: a percentile of the raw array can land EXACTLY on one of the very
  // values being compared against it (a real repeat pair's own score, or — with zero real
  // structure — every pair tied at the same baseline), so a straight `>=`/`>` against that exact
  // value is a coin flip on floating-point jitter either way. Rounding to dedupe near-ties, then
  // splitting the gap BETWEEN two distinct clusters of values, gives a threshold that actually
  // sits between "these are the same section" and "these aren't" instead of on top of one of
  // them — but that only works when there are ENOUGH non-adjacent pairs to form a real
  // distribution. A short track (segs=3 has exactly ONE non-adjacent pair: 0-vs-2) has nothing
  // to build a percentile FROM — `uniq.length` is 0 or 1 either way, whether that lone pair is a
  // perfect match or a total mismatch, so a percentile-only threshold can't tell those apart and
  // (confirmed via a real A-B-A synthetic track: boundaries landed exactly right, but the third
  // segment came back a fresh "C" instead of reusing "A" despite scoring a PERFECT 1.0 against
  // it) defaulting to "never merge" there is a straight false negative, not caution. The absolute
  // floor is what actually judges a lone pair (or any pair, even in a rich distribution): a
  // cosine similarity this high on real musical chroma IS the same section on its own merits,
  // full stop, regardless of how many other segments exist to rank it against. The adaptive
  // percentile still applies its own (potentially higher/stricter) bar on top when there's
  // enough data to trust one — Math.max keeps whichever is more conservative.
  const ABSOLUTE_MATCH_FLOOR = 0.75;
  const vals: number[] = [];
  for (let i = 0; i < segs; i++) for (let j = i + 2; j < segs; j++) vals.push(segSim[i * segs + j]);
  const uniq = Array.from(new Set(vals.map((v) => Math.round(v * 1e4) / 1e4))).sort((a, b) => a - b);
  let thresh = ABSOLUTE_MATCH_FLOOR;
  if (uniq.length > 1) {
    const idx = Math.max(1, Math.floor(uniq.length * 0.75));
    thresh = Math.max(thresh, (uniq[idx - 1] + uniq[idx]) / 2);
  }

  const clusterRep: number[] = []; // first-occurrence segment index of each cluster, index = letter
  const labels: string[] = [];
  for (let i = 0; i < segs; i++) {
    let bestC = -1;
    let bestScore = -Infinity;
    for (let c = 0; c < clusterRep.length; c++) {
      if (i - clusterRep[c] < 2) continue; // never merge with the immediately preceding segment
      const s = segSim[i * segs + clusterRep[c]];
      if (s > bestScore) {
        bestScore = s;
        bestC = c;
      }
    }
    if (bestC >= 0 && bestScore >= thresh) {
      labels.push(LETTERS[bestC % LETTERS.length]);
    } else if (clusterRep.length < maxLetters) {
      clusterRep.push(i);
      labels.push(LETTERS[clusterRep.length - 1]);
    } else {
      // Letter cap hit: forced onto the nearest existing cluster regardless of threshold, rather
      // than minting a 9th+ letter no DJ workflow expects.
      labels.push(LETTERS[bestC >= 0 ? bestC % LETTERS.length : 0]);
    }
  }
  return labels;
}

// ═══════════════════════════════════════════════════════════════════════════════════════════════════
// SEGMENT A TRACK'S BARS (operator, 2026-12-07: "theres a few songs where it struggles to even get
// phrases … research better tech that still runs on mobile"). Pure: per-bar features in, boundaries
// and letters out. scripts/structurelab runs it on real tracks.
//
//   WHAT A SECTION CHANGE IS. The first version listened to harmony (chroma) and loudness only. In a
//   lot of club music neither changes between sections — the chord stays, the master stays loud — and
//   what changes is the kick and bass coming in or out, the hats, the groove. So three views of each
//   bar, each with its own self-similarity matrix and novelty: HARMONY (chroma), TIMBRE (coarse band
//   levels, z-scored per track), RHYTHM (onset strength per 16th). Plus loudness jumps.
//
//   WHERE A SECTION STARTS. DJ music changes on 4/8/16-bar lines from the downbeat. A raw novelty peak
//   wanders a bar either way (a fill, a riser's tail), so boundaries are chosen AMONG THE 4-BAR LINES,
//   each scored by the strongest novelty within a bar of it, 8-bar lines preferred. The phrase phase
//   is the downbeat's unless another phase carries clearly more of the novelty (a pickup intro).
//
//   NEVER NOTHING. A track with no clear change still gets 16-bar phrases, lettered by similarity.
// ═══════════════════════════════════════════════════════════════════════════════════════════════════

export interface BarFeatures {
  /** Beat index each bar starts on. */
  barStart: number[];
  /** Mean broadband loudness. */
  energy: Float32Array;
  /** L2-normalised 12-bin chroma. */
  chroma: Float32Array[];
  /** log(1 + band energy) per timbre band (raw; z-scored here). */
  bands: Float32Array[];
  /** L2-normalised onset strength per 16th. */
  rhythm: Float32Array[];
  /** log(1 + the bar's 25th-percentile low-band frame energy): the low end between the kicks — a held
   *  bassline, not the kick's spikes. Absent in features saved before it existed. */
  lowFloor?: Float32Array;
}

export interface SegmentOptions {
  /** Novelty blend: harmony, timbre, rhythm, loudness. */
  weights: { chroma: number; timbre: number; rhythm: number; loud: number };
  /** Choose boundaries on the 4/8-bar phrase lines (else: free peak-picking, the first version). */
  grid: boolean;
  /** Checkerboard radii, bars. */
  radii: number[];
  /** Minimum bars between boundaries. */
  minSpacing: number;
  /** Threshold: median + k·MAD of the candidate scores. */
  k: number;
  /** A view speaks only if its novelty PEAK stands this many times above its own median: a real
   *  change sticks out of the view's typical level; a view with no real change in it is all wobble
   *  (peak ≈ 2–3× median), and normalising it to its peak would make that wobble a section change.
   *  Scale-free, so it needs no per-view number (absolute scales differ by view: a real chord change
   *  reads ~0.06, a click track's rhythm wobble ~0.04). 0 = every view speaks. */
  gate: number;
  /** Free picking only: a boundary one bar off a 4-bar phrase line moves ONTO it when the novelty there
   *  is at least this fraction of its own (a change smeared a bar by a fill or a riser lands on its
   *  line; a change that really is off the line stays). 0 = never. */
  snap: number;
  /** Each view's novelty is scaled by this quantile of itself (then capped at 2): 1 = its peak (one huge
   *  change — a breakdown — then flattens every other change in the track to nothing); lower = the
   *  ordinary changes keep their size. */
  scaleQ: number;
  /** Timbre vectors shorter than this (log units ≈ 4.3 dB each) are not stretched to unit length:
   *  a band balance that barely moves says little, instead of being blown up to a full direction. */
  soft: number;
  /** The sustained low end (lowFloor) joins the timbre view as one more dimension, at this weight
   *  (log units, like the bands). 0 = left out. */
  sustain?: number;
}

/** Chosen on an answer key made from STEMS (scripts/structurelab/stemtruth.ts: an instrument entering
 *  or leaving is a section change), over the first version: all four views, free peaks nudged onto a
 *  phrase line one bar away when it is nearly as strong, no 32-bar window (it turned a big change into
 *  a long ramp that drowned its neighbours), each view scaled by its 90th percentile, not its peak (one
 *  breakdown no longer flattens every other change). Forcing every boundary onto the grid measured
 *  WORSE at the exact bar (the changes themselves are not that regular in this library). */
export const SEGMENT_DEFAULTS: SegmentOptions = {
  weights: { chroma: 0.3, timbre: 0.3, rhythm: 0.15, loud: 0.25 },
  grid: false,
  radii: [4, 8, 16],
  minSpacing: 8,
  k: 1.0,
  gate: 4,
  scaleQ: 0.9,
  snap: 0.75,
  soft: 1,
  // A bassline entering under a kick already playing: found within a bar 30% → 34% of the time
  // (held-out stems, 357 such entries); every other score the same or better.
  sustain: 1,
};

/** The first version's settings (harmony + loudness, free peaks) — kept for the lab's comparison. */
export const SEGMENT_V1: SegmentOptions = { weights: { chroma: 0.6, timbre: 0, rhythm: 0, loud: 0.4 }, grid: false, radii: [4, 8, 16, 32], minSpacing: 8, k: 1.5, gate: 0, scaleQ: 1, snap: 0, soft: 0 };

/** Centre each dimension on the track's mean, then normalise each bar SOFTLY (by max(norm, soft)): a
 *  band's level relative to the rest of THIS track, in log (dB-like) units. Not z-scored — dividing by
 *  each band's spread blew a band that barely moves up to full weight, noise and all (two identical
 *  sections came out dissimilar, cosine −0.03, on a synthetic drop/break/drop). And not stretched to
 *  unit length when it is short, for the same reason: a steady track should say nothing. */
export function centerRows(rows: Float32Array[], soft = 0): Float32Array[] {
  const n = rows.length;
  const d = n ? rows[0].length : 0;
  const mean = new Float64Array(d);
  for (const r of rows) for (let j = 0; j < d; j++) mean[j] += r[j] / n;
  return rows.map((r) => {
    const v = Float32Array.from(r, (x, j) => x - mean[j]);
    let s = 0;
    for (const x of v) s += x * x;
    const norm = Math.max(Math.sqrt(s), soft, 1e-9);
    return v.map((x) => x / norm);
  });
}

/** Checkerboard novelty on an ABSOLUTE scale: divided by the kernel's total weight, so it reads as
 *  (similarity within the two blocks − similarity across them), comparable across radii and tracks —
 *  unlike multiScaleNovelty's per-scale peak normalisation, which makes the faintest wobble of a flat
 *  track look like a section change. Max over the radii. */
export function absoluteNovelty(ssm: Float32Array, n: number, radii: number[]): Float32Array {
  const out = new Float32Array(n);
  for (const L of radii) {
    const k = checkerboardKernel(L);
    let w = 0;
    for (const x of k) w += Math.abs(x);
    const nv = checkerboardNovelty(ssm, n, L);
    for (let b = 0; b < n; b++) out[b] = Math.max(out[b], nv[b] / w);
  }
  return out;
}

/** Choose boundaries on the phrase grid: every 4-bar line from `phase` is a candidate, scored by the
 *  strongest novelty within a bar of it (8-bar lines in full, 4-bar lines at 85%). A line must beat
 *  its neighbouring lines (the slope up to a change is not a change) and clear median + k·MAD of the
 *  lines; the strongest go first, at least `minSpacing` apart. Bar 0 always. */
export function pickOnGrid(novelty: Float32Array, n: number, phase: number, minSpacing: number, k: number): number[] {
  const lines: { b: number; score: number }[] = [];
  for (let g = phase; g < n - 1; g += 4) {
    if (g < 1) continue;
    const s = Math.max(novelty[g - 1] ?? 0, novelty[g], novelty[g + 1] ?? 0);
    lines.push({ b: g, score: (g - phase) % 8 === 0 ? s : 0.85 * s });
  }
  if (!lines.length) return [0];
  const sorted = lines.map((l) => l.score).sort((a, b) => a - b);
  const med = sorted[sorted.length >> 1];
  const mad = sorted.reduce((s, x) => s + Math.abs(x - med), 0) / sorted.length;
  const bar = med + k * mad;
  const peaks = lines.filter((l, i) => l.score > bar && l.score >= (lines[i - 1]?.score ?? 0) && l.score >= (lines[i + 1]?.score ?? 0));
  const chosen = [0];
  for (const c of peaks.sort((a, b) => b.score - a.score)) if (chosen.every((x) => Math.abs(x - c.b) >= minSpacing)) chosen.push(c.b);
  return chosen.sort((a, b) => a - b);
}

/** Move each boundary that sits one bar off a 4-bar line onto the line, when the novelty at the line
 *  is at least `ratio` of the boundary's own. Bar 0 stays; duplicates collapse. */
export function snapToLines(boundaries: number[], novelty: Float32Array, ratio: number): number[] {
  const out = boundaries.map((b) => {
    if (b === 0 || b % 4 === 0) return b;
    const line = b % 4 === 1 ? b - 1 : b % 4 === 3 ? b + 1 : -1;
    return line > 0 && line < novelty.length && novelty[line] >= ratio * novelty[b] ? line : b;
  });
  return [...new Set(out)].sort((a, b) => a - b);
}

/** The phrase phase (0–7 bars from the downbeat): the downbeat's own, unless another phase carries
 *  clearly more of the novelty (a pickup intro shifts every phrase). A bar counts in full for its own
 *  phase and half for its neighbours' (a change smeared a bar either way). */
export function phrasePhase(novelty: Float32Array, n: number): number {
  const at = new Float64Array(8);
  for (let b = 1; b < n; b++) at[b % 8] += novelty[b] + 0.5 * Math.max(novelty[b - 1] ?? 0, novelty[b + 1] ?? 0);
  let best = 0;
  for (let p = 1; p < 8; p++) if (at[p] > at[best]) best = p;
  return at[best] > 1.25 * at[0] ? best : 0;
}

/** The timbre view's rows: the bands, plus the sustained low end when asked for and present. */
export function timbreRows(f: BarFeatures, sustain: number): Float32Array[] {
  if (!(sustain > 0) || !f.lowFloor) return f.bands;
  const lf = f.lowFloor;
  return f.bands.map((v, b) => {
    const r = new Float32Array(v.length + 1);
    r.set(v);
    r[v.length] = sustain * lf[b];
    return r;
  });
}

/** The least absolute novelty a view must reach to speak (a real chord change reads ~0.06). */
export const MIN_VIEW_PEAK = 0.02;

export function segmentBars(f: BarFeatures, o: SegmentOptions = SEGMENT_DEFAULTS): { boundaries: number[]; labels: string[]; phraseBars: number; novelty: Float32Array } | null {
  const n = f.barStart.length;
  if (n < 16) return null;
  const radii = o.radii.filter((L) => n >= 2 * L + 1);
  const views: { w: number; ssm: Float32Array; spoke?: boolean }[] = [];
  if (o.weights.chroma > 0) views.push({ w: o.weights.chroma, ssm: buildSSM(f.chroma) });
  if (o.weights.timbre > 0) views.push({ w: o.weights.timbre, ssm: buildSSM(centerRows(timbreRows(f, o.sustain ?? 0), o.soft)) });
  if (o.weights.rhythm > 0) views.push({ w: o.weights.rhythm, ssm: buildSSM(f.rhythm) });
  const novelty = new Float32Array(n);
  const legacy = o === SEGMENT_V1 || (!o.grid && o.gate === 0); // the first version, exactly
  for (const v of views) {
    if (!radii.length) break;
    if (legacy) {
      const nv = multiScaleNovelty(v.ssm, n, radii);
      for (let b = 0; b < n; b++) novelty[b] += v.w * nv[b];
      continue;
    }
    const nv = absoluteNovelty(v.ssm, n, radii);
    let peak = 0;
    for (const x of nv) if (x > peak) peak = x;
    const inner = Array.from(nv.subarray(radii[0], n - radii[0])).sort((a, b) => a - b); // the kernel's blind edges excluded
    const typical = inner[inner.length >> 1] ?? 0;
    // No real change in this view: its peak neither stands out of its own typical level, nor reaches
    // MIN_VIEW_PEAK at all (a near-silent view — soft-normalised timbre of a track whose band balance
    // never moves — can have a tall-looking peak over a median of almost nothing).
    if (peak < MIN_VIEW_PEAK || (o.gate > 0 && peak < o.gate * typical)) continue;
    v.spoke = true;
    const scale = o.scaleQ >= 1 ? peak : Math.max(1e-9, inner[Math.min(inner.length - 1, Math.floor(inner.length * o.scaleQ))] ?? peak);
    for (let b = 0; b < n; b++) novelty[b] += v.w * Math.min(2, nv[b] / scale);
  }
  if (o.weights.loud > 0) {
    // Loudness: the bar-to-bar change, normalised to its own peak.
    const loud = new Float32Array(n);
    const med = [...f.energy].sort((a, b) => a - b)[n >> 1] || 1;
    let peak = 1e-12;
    for (let b = 1; b < n; b++) peak = Math.max(peak, (loud[b] = Math.abs(f.energy[b] - f.energy[b - 1])));
    // Gated like the views: a level that never moves by more than 5% of the track's median is flat.
    if (legacy || peak / med >= 0.05) for (let b = 0; b < n; b++) novelty[b] += (o.weights.loud * loud[b]) / peak;
  }
  for (let b = 0; b < n; b++) if (!Number.isFinite(novelty[b])) novelty[b] = 0;

  let boundaries: number[];
  let phase = 0;
  if (o.grid) {
    phase = phrasePhase(novelty, n);
    boundaries = pickOnGrid(novelty, n, phase, o.minSpacing, o.k);
  } else {
    boundaries = pickBoundaries(novelty, n, o.minSpacing);
    if (o.snap > 0) boundaries = snapToLines(boundaries, novelty, o.snap);
  }
  // NEVER NOTHING: no clear change → plain 16-bar phrases from the phrase phase.
  if (boundaries.length < 2) {
    boundaries = [0];
    for (let b = phase || 16; b < n - 4; b += 16) if (b > 0) boundaries.push(b);
    if (boundaries.length < 2) return null;
  }
  // Letters from the views that SPOKE: a repeat is a repeat in every way this track varies (a view
  // with nothing in it would only drag every similarity toward its own noise).
  const speaking = legacy ? views : views.filter((v) => v.spoke);
  let ssm = speaking[0]?.ssm ?? buildSSM(f.chroma);
  if (speaking.length > 1) {
    const tot = speaking.reduce((s, v) => s + v.w, 0);
    ssm = new Float32Array(n * n);
    for (const v of speaking) for (let i = 0; i < ssm.length; i++) ssm[i] += (v.w / tot) * v.ssm[i];
  }
  const labels = labelSegments(ssm, n, boundaries);
  const lens = boundaries.slice(1).map((b, i) => b - boundaries[i]);
  lens.push(n - boundaries[boundaries.length - 1]);
  lens.sort((a, b) => a - b);
  return { boundaries, labels, phraseBars: lens[lens.length >> 1] ?? 16, novelty };
}
