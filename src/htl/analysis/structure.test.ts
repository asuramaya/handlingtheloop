import { describe, expect, it } from "vitest";
import { type BarFeatures, buildSSM, checkerboardNovelty, l2normalize, labelSegments, multiScaleNovelty, phrasePhase, pickBoundaries, pickOnGrid, SEGMENT_DEFAULTS, segmentBars } from "./structure";

function vec(...xs: number[]): Float32Array {
  return l2normalize(Float32Array.from(xs));
}

describe("l2normalize", () => {
  it("scales a vector to unit length", () => {
    const v = l2normalize(Float32Array.from([3, 4]));
    expect(Math.hypot(v[0], v[1])).toBeCloseTo(1, 6);
    expect(v[0]).toBeCloseTo(0.6, 6);
    expect(v[1]).toBeCloseTo(0.8, 6);
  });
  it("leaves a near-zero (silent) vector at zero instead of blowing up", () => {
    const v = l2normalize(Float32Array.from([0, 0, 1e-12]));
    expect(v[0]).toBe(0);
    expect(v[1]).toBe(0);
    expect(Number.isFinite(v[2])).toBe(true);
  });
});

describe("buildSSM", () => {
  it("is symmetric with a unit diagonal", () => {
    const vectors = [vec(1, 0), vec(0, 1), vec(1, 1)];
    const ssm = buildSSM(vectors);
    const n = 3;
    for (let i = 0; i < n; i++) expect(ssm[i * n + i]).toBeCloseTo(1, 5);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) expect(ssm[i * n + j]).toBeCloseTo(ssm[j * n + i], 6);
  });
  it("scores identical vectors 1 and orthogonal vectors 0", () => {
    const ssm = buildSSM([vec(1, 0), vec(1, 0), vec(0, 1)]);
    const n = 3;
    expect(ssm[0 * n + 1]).toBeCloseTo(1, 5);
    expect(ssm[0 * n + 2]).toBeCloseTo(0, 5);
  });
});

// A synthetic two-block track: bars 0..19 are one "section" (near-identical feature vectors,
// small jitter), bars 20..39 are a different section — the self-similarity matrix should look
// like two bright squares on the diagonal with a dim off-diagonal, and novelty should spike at
// the seam (bar ~20).
function twoBlockVectors(): Float32Array[] {
  const vectors: Float32Array[] = [];
  for (let b = 0; b < 40; b++) {
    const base = b < 20 ? [1, 0.1, 0] : [0, 0.1, 1];
    const jitter = ((b * 7919) % 100) / 100000; // deterministic tiny per-bar variation
    vectors.push(vec(base[0] + jitter, base[1], base[2] - jitter));
  }
  return vectors;
}

describe("checkerboardNovelty / multiScaleNovelty", () => {
  it("peaks at the real section boundary of a synthetic two-block SSM", () => {
    const vectors = twoBlockVectors();
    const ssm = buildSSM(vectors);
    const novelty = checkerboardNovelty(ssm, 40, 8);
    let peakBar = 0;
    for (let b = 1; b < 40; b++) if (novelty[b] > novelty[peakBar]) peakBar = b;
    expect(peakBar).toBeGreaterThanOrEqual(16);
    expect(peakBar).toBeLessThanOrEqual(24);
  });
  it("multiScaleNovelty also finds the boundary and stays bounded (no NaN/Infinity)", () => {
    const ssm = buildSSM(twoBlockVectors());
    const novelty = multiScaleNovelty(ssm, 40, [4, 8, 16]);
    for (let b = 0; b < 40; b++) expect(Number.isFinite(novelty[b])).toBe(true);
    let peakBar = 0;
    for (let b = 1; b < 40; b++) if (novelty[b] > novelty[peakBar]) peakBar = b;
    expect(peakBar).toBeGreaterThanOrEqual(14);
    expect(peakBar).toBeLessThanOrEqual(26);
  });
  it("returns all-zero (not a crash) when n is too small for the radius", () => {
    const ssm = buildSSM([vec(1, 0), vec(0, 1)]);
    const novelty = checkerboardNovelty(ssm, 2, 8);
    expect(novelty.length).toBe(2);
    expect(novelty[0]).toBe(0);
  });
});

describe("pickBoundaries", () => {
  it("always includes bar 0", () => {
    const flat = new Float32Array(20);
    expect(pickBoundaries(flat, 20, 4)).toEqual([0]);
  });
  it("picks a clear spike and respects minimum spacing between multiple spikes", () => {
    const novelty = new Float32Array(40);
    novelty[10] = 5;
    novelty[13] = 5.5; // within minSpacing of 10 → should lose to the stronger 13, not both kept
    novelty[30] = 6;
    const bounds = pickBoundaries(novelty, 40, 8);
    expect(bounds).toContain(0);
    expect(bounds).toContain(30);
    // 10 and 13 are both within 8 bars of each other AND of the eventual chosen set — only the
    // stronger of the close pair should survive.
    const near10 = bounds.filter((b) => b !== 0 && b !== 30);
    expect(near10.length).toBeLessThanOrEqual(1);
    if (near10.length === 1) expect(near10[0]).toBe(13);
  });
  it("★ one NaN bar does not erase the whole track's structure (it made the threshold NaN)", () => {
    // 32 of 451 tracks in the local cache got NO sections: a constant grid's first beat a hair
    // before 0 s put bar 0's frames at negative indices → NaN features → a NaN threshold.
    const novelty = new Float32Array(40);
    novelty[0] = NaN;
    novelty[12] = 5;
    novelty[30] = 6;
    expect(pickBoundaries(novelty, 40, 8)).toEqual([0, 12, 30]);
  });
});

describe("labelSegments", () => {
  it("gives a repeated section the SAME letter as its first occurrence (ABAB)", () => {
    // 4 segments of 10 bars each: A B A B, where the two A's and two B's are near-identical
    // feature vectors and A/B are clearly distinct from each other.
    const vectors: Float32Array[] = [];
    for (let seg = 0; seg < 4; seg++) {
      const isA = seg % 2 === 0;
      for (let b = 0; b < 10; b++) {
        const jitter = ((seg * 37 + b) % 10) / 10000;
        vectors.push(isA ? vec(1 + jitter, 0.05, 0) : vec(0, 0.05, 1 + jitter));
      }
    }
    const ssm = buildSSM(vectors);
    const labels = labelSegments(ssm, 40, [0, 10, 20, 30]);
    expect(labels).toEqual(["A", "B", "A", "B"]);
  });
  it("labels a through-composed (no real repeats) track all-distinct", () => {
    const vectors: Float32Array[] = [];
    // 5 segments, each pointing in a mutually near-orthogonal direction in a 5-dim space.
    for (let seg = 0; seg < 5; seg++) {
      for (let b = 0; b < 6; b++) {
        const v = new Float32Array(5);
        v[seg] = 1;
        vectors.push(l2normalize(v));
      }
    }
    const ssm = buildSSM(vectors);
    const labels = labelSegments(ssm, 30, [0, 6, 12, 18, 24]);
    expect(new Set(labels).size).toBe(5);
    expect(labels).toEqual(["A", "B", "C", "D", "E"]);
  });
  it("never merges two ADJACENT segments even if they score identically similar", () => {
    // Two adjacent segments that are (by construction) maximally similar — should still get
    // different letters, because adjacency is excluded from matching regardless of score.
    const vectors: Float32Array[] = [];
    for (let b = 0; b < 20; b++) vectors.push(vec(1, 0.1, 0)); // one uniform "section" throughout
    const ssm = buildSSM(vectors);
    const labels = labelSegments(ssm, 20, [0, 10]);
    expect(labels[0]).not.toBe(labels[1]);
  });
  it("caps distinct letters at maxLetters on a track with many near-unique segments", () => {
    const vectors: Float32Array[] = [];
    const boundaries: number[] = [];
    for (let seg = 0; seg < 12; seg++) {
      boundaries.push(seg * 4);
      for (let b = 0; b < 4; b++) {
        const v = new Float32Array(12);
        v[seg] = 1; // every segment mutually near-orthogonal → nothing SHOULD cluster
        vectors.push(l2normalize(v));
      }
    }
    const ssm = buildSSM(vectors);
    const labels = labelSegments(ssm, 48, boundaries, 8);
    expect(new Set(labels).size).toBeLessThanOrEqual(8);
    expect(labels.length).toBe(12);
  });
  it("returns [] for zero boundaries and doesn't throw on a single segment", () => {
    expect(labelSegments(new Float32Array(0), 0, [])).toEqual([]);
    const ssm = buildSSM([vec(1, 0)]);
    expect(labelSegments(ssm, 1, [0])).toEqual(["A"]);
  });
});

/** A synthetic track: `sections` = [bars, kind] — each kind its own chord, band balance and groove. */
function track(sections: [number, number][]): BarFeatures {
  const barStart: number[] = [];
  const chroma: Float32Array[] = [];
  const bands: Float32Array[] = [];
  const rhythm: Float32Array[] = [];
  const energy: number[] = [];
  let beat = 0;
  for (const [bars, kind] of sections)
    for (let i = 0; i < bars; i++) {
      barStart.push(beat);
      beat += 4;
      chroma.push(l2normalize(Float32Array.from({ length: 12 }, (_, p) => (p === (kind * 5) % 12 ? 1 : 0.05))));
      bands.push(Float32Array.from({ length: 6 }, (_, j) => (j === kind % 6 ? 3 : 1) + 0.01 * Math.sin(i * 7 + j)));
      rhythm.push(l2normalize(Float32Array.from({ length: 16 }, (_, j) => (j % (kind + 2) === 0 ? 1 : 0.1))));
      energy.push(1 + kind * 0.3);
    }
  return { barStart, energy: Float32Array.from(energy), chroma, bands, rhythm };
}

describe("segmentBars — sections on the phrase grid", () => {
  it("finds the changes of an intro / drop / break / drop track, on 8-bar lines, repeats lettered", () => {
    const r = segmentBars(track([[16, 0], [32, 1], [16, 2], [32, 1]]))!;
    expect(r.boundaries).toEqual([0, 16, 48, 64]);
    expect(r.labels[1]).toBe(r.labels[3]); // the second drop is the first one again
    expect(new Set(r.labels).size).toBe(3);
  });
  it("a change smeared a bar late still lands on its phrase line", () => {
    const nov = new Float32Array(64);
    nov[17] = 1; // the peak a bar after the line (a fill, a riser's tail)
    nov[41] = 0.9;
    expect(pickOnGrid(nov, 64, 0, 8, 1)).toEqual([0, 16, 40]);
  });
  it("the phrase phase follows a pickup intro only when the novelty clearly says so", () => {
    const nov = new Float32Array(64);
    for (const b of [2, 18, 34, 50]) nov[b] = 1; // every change 2 bars after the downbeat's lines
    expect(phrasePhase(nov, 64)).toBe(2);
    for (const b of [8, 16, 24, 32, 40, 48]) nov[b] = 0.9; // more on the downbeat's own lines: keep them
    expect(phrasePhase(nov, 64)).toBe(0);
  });
  it("NEVER NOTHING: a track with no change at all still gets 16-bar phrases", () => {
    const r = segmentBars(track([[64, 0]]))!;
    expect(r.boundaries).toEqual([0, 16, 32, 48]);
  });
});

describe("sustained low end (a bassline under a kick already playing)", () => {
  // Every bar the same — chords, band levels, rhythm, loudness — except the low end BETWEEN the kicks,
  // which steps up at bar 24 (the bass comes in). Only the sustain dimension can see it.
  const n = 64;
  const one = (k: number, i: number) => Float32Array.from({ length: k }, (_, j) => (j === i ? 1 : 0));
  const f: BarFeatures = {
    barStart: Array.from({ length: n }, (_, b) => b * 4),
    energy: new Float32Array(n).fill(1),
    chroma: Array.from({ length: n }, () => one(12, 0)),
    bands: Array.from({ length: n }, () => Float32Array.from([3, 2, 1, 1, 0.5, 0.2])),
    rhythm: Array.from({ length: n }, () => one(16, 0)),
    lowFloor: Float32Array.from({ length: n }, (_, b) => (b < 24 ? 0.2 : 2.2)),
  };
  it("is a section change with sustain on, invisible without it", () => {
    expect(segmentBars(f, { ...SEGMENT_DEFAULTS, sustain: 1 })!.boundaries).toContain(24);
    expect(segmentBars(f, { ...SEGMENT_DEFAULTS, sustain: 0 })!.boundaries).not.toContain(24);
  });
  it("features saved before it existed segment as before", () => {
    const old = { ...f, lowFloor: undefined };
    expect(segmentBars(old, SEGMENT_DEFAULTS)!.boundaries).toEqual(segmentBars(f, { ...SEGMENT_DEFAULTS, sustain: 0 })!.boundaries);
  });
});
