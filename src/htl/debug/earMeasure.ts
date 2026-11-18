// EAR MEASURE — how far apart two decks SOUND, read from their audio, never from their grids.
//
// Operator, 2026-11-18, after the grid/lock fixes went out: "sync is misaligned, from the start they
// are off and they do not stay synced … write a sync harness and make it flawless". Every earlier
// rig read the GRID (syncDiag.errBeats, positions mapped through the track's own beat list), so a
// grid wrong the same way on both decks, or a lock that agrees with a wrong grid, scored perfect.
// These functions take only what the decks put out (two mono signals on one sample clock) and
// answer, per window: how many ms deck B's kicks sit after deck A's, and how far a deck's own grid
// lines sit from its own kicks. scripts/synclab/earlab.mjs feeds them the REAL engine's output;
// earMeasure.test.ts checks them against signals whose answer is known.
//
// Pure and dependency-free so a test can run it and the browser harness can bundle it.

/** One RBJ biquad section, run in place over `x`. */
function biquad(x: Float32Array, b0: number, b1: number, b2: number, a1: number, a2: number): void {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i];
    const y = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = xi; y2 = y1; y1 = y;
    x[i] = y;
  }
}

/** Band-pass (two cascaded RBJ band-pass sections, constant 0 dB peak) between lo and hi Hz. */
export function bandpass(x: Float32Array, sr: number, lo: number, hi: number): Float32Array {
  const y = Float32Array.from(x);
  const f0 = Math.sqrt(lo * hi);
  const q = f0 / Math.max(1, hi - lo);
  const w = (2 * Math.PI * f0) / sr;
  const alpha = Math.sin(w) / (2 * q);
  const a0 = 1 + alpha;
  for (let k = 0; k < 2; k++) biquad(y, alpha / a0, 0, -alpha / a0, (-2 * Math.cos(w)) / a0, (1 - alpha) / a0);
  return y;
}

/** High-pass (two RBJ sections, Butterworth Q) at `fc` Hz — strips sub rumble for a broadband onset. */
export function highpass(x: Float32Array, sr: number, fc: number): Float32Array {
  const y = Float32Array.from(x);
  const w = (2 * Math.PI * fc) / sr;
  const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
  const c = Math.cos(w);
  const a0 = 1 + alpha;
  for (let k = 0; k < 2; k++) biquad(y, (1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0, (-2 * c) / a0, (1 - alpha) / a0);
  return y;
}

/** Mean energy over a `winMs` window, one value every `hopMs` (the window is centred on the hop).
 *  The window must span a cycle of the lowest frequency in the band, or the energy ripples at twice
 *  that frequency and every ripple reads as an onset. */
export function energy(x: Float32Array, sr: number, hopMs = 1, winMs = hopMs): Float32Array {
  const hop = Math.max(1, Math.round((sr * hopMs) / 1000));
  const win = Math.max(hop, Math.round((sr * winMs) / 1000));
  const n = Math.floor(x.length / hop);
  const cum = new Float64Array(x.length + 1);
  for (let i = 0; i < x.length; i++) cum[i + 1] = cum[i] + x[i] * x[i];
  const e = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const c = k * hop + (hop >> 1);
    const a = Math.max(0, c - (win >> 1));
    const b = Math.min(x.length, a + win);
    e[k] = (cum[b] - cum[a]) / Math.max(1, b - a);
  }
  return e;
}

/** Onset strength: the rise of log energy over `spanMs` hops, half-wave rectified, then a light
 *  smoothing so a cross-correlation has a peak to find rather than a single spike. The log floor is
 *  relative to the signal's own loud level, so a quiet passage cannot manufacture onsets. */
export function onsetCurve(e: Float32Array, spanHops = 3, smoothHops = 2): Float32Array {
  const sorted = Float32Array.from(e).sort();
  const loud = sorted[Math.floor(sorted.length * 0.95)] || 0;
  const floor = Math.max(1e-12, loud * 1e-3);
  const n = e.length;
  const lg = new Float32Array(n);
  for (let i = 0; i < n; i++) lg[i] = Math.log(e[i] + floor);
  const o = new Float32Array(n);
  for (let i = spanHops; i < n; i++) o[i] = Math.max(0, lg[i] - lg[i - spanHops]);
  if (smoothHops <= 0) return o;
  const out = new Float32Array(n);
  const r = Math.ceil(smoothHops * 3);
  const k: number[] = [];
  let ks = 0;
  for (let j = -r; j <= r; j++) {
    const v = Math.exp(-0.5 * (j / smoothHops) ** 2);
    k.push(v);
    ks += v;
  }
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = -r; j <= r; j++) {
      const t = i + j;
      if (t >= 0 && t < n) s += o[t] * k[j + r];
    }
    out[i] = s / ks;
  }
  return out;
}

/** Kick-band onset curve at 1 kHz (one value per ms) from a deck's output. */
export function kickOnsets(x: Float32Array, sr: number): Float32Array {
  return onsetCurve(energy(bandpass(x, sr, 40, 130), sr, 1, 12), 4, 2);
}
/** Snare / clap band (above 800 Hz, where a kick has nothing) onset curve at 1 kHz: the backbeat. */
export function snareOnsets(x: Float32Array, sr: number): Float32Array {
  return onsetCurve(energy(highpass(x, sr, 800), sr, 1, 3));
}
/** Broadband (above 150 Hz) onset curve at 1 kHz. */
export function broadOnsets(x: Float32Array, sr: number): Float32Array {
  return onsetCurve(energy(highpass(x, sr, 150), sr, 1, 3));
}

export interface PairOffset {
  /** ms deck B's onsets sit AFTER deck A's, folded to (−period/2, period/2]. */
  ms: number;
  /** Peak correlation over the mean |correlation| across lags: ~1 = no structure, >2 = a clear answer. */
  confidence: number;
}

/** Normalised cross-correlation of two onset curves (1 ms per sample) over [start, start+len), at
 *  lags within ±period/2. The lag of the peak, refined to a fraction of a ms, is the audible offset
 *  modulo the beat. Null when either window is silent. */
export function pairOffset(a: Float32Array, b: Float32Array, start: number, len: number, periodMs: number): PairOffset | null {
  const half = Math.floor(periodMs / 2);
  const s0 = Math.max(half, start);
  const s1 = Math.min(a.length - half, b.length - half, start + len);
  if (s1 - s0 < periodMs * 2) return null;
  // De-meaned over the window (plus the lag reach on B), so a steady floor cannot outvote the beats.
  let ma = 0, mb = 0;
  for (let i = s0; i < s1; i++) ma += a[i];
  for (let i = s0 - half; i < s1 + half; i++) mb += b[i];
  ma /= s1 - s0;
  mb /= s1 - s0 + 2 * half;
  let ea = 0;
  for (let i = s0; i < s1; i++) ea += (a[i] - ma) ** 2;
  if (!(ea > 0)) return null;
  const c = new Float64Array(2 * half + 1);
  for (let l = -half; l <= half; l++) {
    let s = 0;
    for (let i = s0; i < s1; i++) s += (a[i] - ma) * (b[i + l] - mb);
    c[l + half] = s;
  }
  let best = 0;
  for (let i = 1; i < c.length; i++) if (c[i] > c[best]) best = i;
  let mean = 0;
  for (const v of c) mean += Math.abs(v);
  mean /= c.length;
  let lag = best - half;
  if (best > 0 && best < c.length - 1) {
    const d = c[best - 1] - 2 * c[best] + c[best + 1];
    if (d < 0) lag += Math.max(-0.5, Math.min(0.5, (0.5 * (c[best - 1] - c[best + 1])) / d));
  }
  return { ms: lag, confidence: mean > 0 ? c[best] / mean : 0 };
}

export interface GridHit {
  /** median ms the deck's own onsets sit AFTER its grid lines (negative: the line is late) */
  medianMs: number;
  /** spread of that offset: the 25th..75th percentile, ms */
  iqrMs: number;
  /** fraction of grid lines in the window with a clear onset near them */
  matched: number;
  n: number;
}

/** Where a deck's own onsets sit against its own grid lines. `gridMs` are the grid lines as times
 *  on the OUTPUT clock (ms); each is matched to the strongest onset within ±period/6, if that onset
 *  is at least `rel` of the window's strongest. */
export function gridVsOnsets(on: Float32Array, gridMs: number[], periodMs: number, rel = 0.25): GridHit | null {
  if (!gridMs.length) return null;
  const reach = Math.max(8, Math.round(periodMs / 6));
  let peak = 0;
  for (const g of gridMs) {
    const c = Math.round(g);
    for (let i = Math.max(0, c - reach); i <= Math.min(on.length - 1, c + reach); i++) if (on[i] > peak) peak = on[i];
  }
  if (!(peak > 0)) return null;
  const offs: number[] = [];
  for (const g of gridMs) {
    const c = Math.round(g);
    let bi = -1;
    let bv = 0;
    for (let i = Math.max(0, c - reach); i <= Math.min(on.length - 1, c + reach); i++) {
      if (on[i] > bv) {
        bv = on[i];
        bi = i;
      }
    }
    if (bi < 0 || bv < rel * peak) continue;
    // the onset's rising edge, not its smoothed centre: walk back to half the peak
    let e = bi;
    while (e > 0 && on[e - 1] > bv * 0.5) e--;
    offs.push(e - g);
  }
  if (!offs.length) return { medianMs: NaN, iqrMs: NaN, matched: 0, n: gridMs.length };
  offs.sort((x, y) => x - y);
  const q = (p: number) => offs[Math.min(offs.length - 1, Math.floor(p * offs.length))];
  return { medianMs: q(0.5), iqrMs: q(0.75) - q(0.25), matched: offs.length / gridMs.length, n: gridMs.length };
}

/** Mean onset strength at each beat-in-bar position: index = (beat − downbeat) mod beatsPerBar.
 *  `beats` are grid lines on the output clock (ms) with their beat index in the track's grid. */
export function barProfile(on: Float32Array, beats: { ms: number; index: number }[], downbeat: number, beatsPerBar = 4): number[] {
  const sum = new Array(beatsPerBar).fill(0);
  const cnt = new Array(beatsPerBar).fill(0);
  for (const b of beats) {
    const c = Math.round(b.ms);
    let v = 0;
    for (let i = Math.max(0, c - 15); i <= Math.min(on.length - 1, c + 15); i++) if (on[i] > v) v = on[i];
    const k = (((b.index - downbeat) % beatsPerBar) + beatsPerBar) % beatsPerBar;
    sum[k] += v;
    cnt[k]++;
  }
  return sum.map((s, i) => (cnt[i] ? s / cnt[i] : 0));
}

export interface LocalComb {
  /** time (ms) of a comb line near the window start */
  phaseMs: number;
  periodMs: number;
  /** mean onset strength on the comb lines over the window's mean: how clearly the audio has a pulse */
  score: number;
}

/** The audio's OWN beat over [t0, t1) ms: the constant comb (period within ±`spread` of the guess,
 *  any phase) whose lines land on the most onset strength. Over a window of a few bars a played or
 *  sequenced beat is close to constant, so this is a ground truth that owes nothing to the
 *  analyser's beat list: where a grid line SHOULD be, read off the audio. Coarse-to-fine. */
export function localComb(on: Float32Array, t0: number, t1: number, periodGuessMs: number, spread = 0.02): LocalComb | null {
  const a = Math.max(0, Math.floor(t0)), b = Math.min(on.length - 1, Math.floor(t1));
  if (b - a < periodGuessMs * 3) return null;
  let mean = 0;
  for (let i = a; i < b; i++) mean += on[i];
  mean /= b - a;
  if (!(mean > 0)) return null;
  const at = (t: number) => {
    const i = Math.floor(t);
    const f = t - i;
    return i >= 0 && i + 1 < on.length ? on[i] * (1 - f) + on[i + 1] * f : 0;
  };
  const score = (P: number, ph: number) => {
    let s = 0, n = 0;
    for (let t = a + ph; t < b; t += P) {
      s += at(t);
      n++;
    }
    return n ? s / n / mean : 0;
  };
  let best: LocalComb | null = null;
  const search = (p0: number, p1: number, pStep: number, h0: number, h1: number, hStep: number) => {
    for (let P = p0; P <= p1; P += pStep) {
      for (let ph = h0; ph < h1; ph += hStep) {
        const phase = ((ph % P) + P) % P;
        const sc = score(P, phase);
        if (!best || sc > best.score) best = { phaseMs: a + phase, periodMs: P, score: sc };
      }
    }
  };
  search(periodGuessMs * (1 - spread), periodGuessMs * (1 + spread), periodGuessMs * 0.001, 0, periodGuessMs * (1 + spread), 2);
  const c = best as LocalComb | null;
  if (!c) return null;
  const ph = c.phaseMs - a;
  search(c.periodMs * 0.999, c.periodMs * 1.001, c.periodMs * 0.00005, ph - 3, ph + 3, 0.25);
  return best;
}

/** How far each grid line sits from the audio's own comb (localComb): the signed median
 *  (line − audio, ms; + = the line is late) and the RMS about it. */
export function linesVsComb(linesMs: number[], comb: LocalComb): { medianMs: number; rmsMs: number; n: number } | null {
  const d: number[] = [];
  for (const l of linesMs) {
    const k = Math.round((l - comb.phaseMs) / comb.periodMs);
    d.push(l - (comb.phaseMs + k * comb.periodMs));
  }
  if (!d.length) return null;
  const s = [...d].sort((x, y) => x - y);
  const med = s[s.length >> 1];
  return { medianMs: med, rmsMs: Math.sqrt(d.reduce((acc, x) => acc + (x - med) ** 2, 0) / d.length), n: d.length };
}
