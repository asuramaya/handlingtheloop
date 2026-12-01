// PEAKS — a clip's waveform, for drawing (SongPanel's audio clips). One max-|sample| per bucket over all
// channels, computed once per baked buffer and kept with it (a WeakMap: when the bake is evicted, its
// peaks go with it). Drawing only — nothing audible depends on this.

export const PEAK_BUCKETS = 1024;

/** Max |sample| per bucket across channels, `buckets` of them over the whole length. Pure. */
export function peaksOf(channels: readonly Float32Array[], buckets = PEAK_BUCKETS): Float32Array {
  const out = new Float32Array(buckets);
  const len = channels[0]?.length ?? 0;
  if (!len) return out;
  for (let b = 0; b < buckets; b++) {
    const from = Math.floor((b * len) / buckets);
    const to = Math.max(from + 1, Math.floor(((b + 1) * len) / buckets));
    let m = 0;
    for (const ch of channels) for (let k = from; k < to && k < len; k++) m = Math.max(m, Math.abs(ch[k]));
    out[b] = m;
  }
  return out;
}

const cache = new WeakMap<AudioBuffer, Float32Array>();

/** A baked buffer's peaks (computed on first ask, then cached with the buffer). */
export function bufferPeaks(buf: AudioBuffer): Float32Array {
  let p = cache.get(buf);
  if (!p) {
    p = peaksOf(Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c)));
    cache.set(buf, p);
  }
  return p;
}

/**
 * The slice of `peaks` covering content fraction [from, to) of the buffer, resampled to `n` columns
 * (max within each column, so a short click is never thinned away when zoomed out).
 */
export function peakColumns(peaks: Float32Array, from: number, to: number, n: number): Float32Array {
  const out = new Float32Array(Math.max(0, n));
  const P = peaks.length;
  for (let c = 0; c < n; c++) {
    const a = from + ((to - from) * c) / n;
    const b = from + ((to - from) * (c + 1)) / n;
    const i0 = Math.max(0, Math.floor(a * P));
    const i1 = Math.min(P, Math.max(i0 + 1, Math.ceil(b * P)));
    let m = 0;
    for (let i = i0; i < i1; i++) m = Math.max(m, peaks[i]);
    out[c] = a >= 1 ? 0 : m;
  }
  return out;
}
