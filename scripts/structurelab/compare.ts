// STRUCTURE LAB — compare segmentation variants on real tracks without an answer key.
//
//   npx tsx scripts/structurelab/compare.ts <pcm dir>        (features cached in <pcm dir>/features.json)
//
// Per variant:
//   found     tracks that get sections at all
//   sections  median sections per track
//   on 4 / 8  share of section lengths that are whole 4- / 8-bar phrases (DJ phrasing)
//   contrast  how different the 4 bars after a boundary are from the 4 before, over the same measure
//             at every 4-bar line of the track (1.0 = no better than a random line; higher = real changes)
//   recall    share of the first version's boundaries with a boundary within 2 bars (it kept the changes)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { detectBeatgrid } from "../../src/htl/analysis/analyze";
import { lastBarFeatures } from "../../src/htl/analysis/beats";
import { type BarFeatures, type SegmentOptions, SEGMENT_DEFAULTS, SEGMENT_V1, segmentBars, centerRows } from "../../src/htl/analysis/structure";
import { load as loadFrom } from "./lib";

const dir = process.argv[2];
const man: { id: string; kind: string; title: string }[] = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
const cache = join(dir, "features.json");

type Ser = { barStart: number[]; beats?: number[]; energy: number[]; chroma: number[][]; bands: number[][]; rhythm: number[][]; lowFloor?: number[] };
let feats: Record<string, Ser> = existsSync(cache) ? JSON.parse(readFileSync(cache, "utf8")) : {};
for (const m of man) {
  if (feats[m.id]) continue;
  if (!existsSync(join(dir, `${m.id}.f32`))) continue;
  const g = detectBeatgrid(loadFrom(dir, m.id));
  const f = lastBarFeatures;
  if (!f || !g?.beats) continue;
  feats[m.id] = { barStart: f.barStart, beats: Array.from(g.beats, (t) => Math.round(t * 1000) / 1000), energy: Array.from(f.energy), chroma: f.chroma.map((v) => Array.from(v)), bands: f.bands.map((v) => Array.from(v)), rhythm: f.rhythm.map((v) => Array.from(v)), lowFloor: f.lowFloor ? Array.from(f.lowFloor, (x) => Math.round(x * 1e4) / 1e4) : undefined };
  writeFileSync(cache, JSON.stringify(feats));
  process.stderr.write(".");
}
if (process.argv.includes("--extract")) process.exit(0);
const F = (s: Ser): BarFeatures => ({ barStart: s.barStart, energy: Float32Array.from(s.energy), chroma: s.chroma.map((v) => Float32Array.from(v)), bands: s.bands.map((v) => Float32Array.from(v)), rhythm: s.rhythm.map((v) => Float32Array.from(v)), lowFloor: s.lowFloor ? Float32Array.from(s.lowFloor) : undefined });

/** Contrast at bar b: 1 − cosine of the mean (all-view) feature of bars [b−4, b) and [b, b+4). */
function contrastFn(f: BarFeatures) {
  const tz = centerRows(f.bands, 1);
  const row = (i: number) => [...f.chroma[i], ...tz[i], ...f.rhythm[i]];
  const D = row(0).length;
  const mean = (a: number, b: number) => {
    const v = new Float64Array(D);
    for (let i = a; i < b; i++) row(i).forEach((x, j) => (v[j] += x));
    return v;
  };
  return (b: number) => {
    if (b < 4 || b + 4 > f.barStart.length) return NaN;
    const x = mean(b - 4, b);
    const y = mean(b, b + 4);
    let d = 0, nx = 0, ny = 0;
    for (let j = 0; j < D; j++) (d += x[j] * y[j]), (nx += x[j] ** 2), (ny += y[j] ** 2);
    return 1 - d / Math.sqrt(nx * ny || 1);
  };
}

const med = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : NaN);
function run(name: string, o: SegmentOptions) {
  let found = 0;
  const secs: number[] = [], on4: number[] = [], on8: number[] = [], contrast: number[] = [], recall: number[] = [];
  for (const m of man) {
    const s = feats[m.id];
    if (!s) continue;
    const f = F(s);
    const n = f.barStart.length;
    const r = segmentBars(f, o);
    if (!r) continue;
    found++;
    const bs = r.boundaries;
    secs.push(bs.length);
    const lens = bs.map((b, i) => (bs[i + 1] ?? n) - b).slice(0, -1); // the last runs to the track's end
    on4.push(lens.filter((l) => l % 4 === 0).length / Math.max(1, lens.length));
    on8.push(lens.filter((l) => l % 8 === 0).length / Math.max(1, lens.length));
    const c = contrastFn(f);
    const base: number[] = [];
    for (let g = 4; g + 4 <= n; g += 4) base.push(c(g));
    const at = bs.slice(1).map(c).filter(Number.isFinite);
    const bm = base.reduce((x, y) => x + y, 0) / base.length;
    if (at.length && bm > 0) contrast.push(at.reduce((x, y) => x + y, 0) / at.length / bm);
    const v1 = segmentBars(f, SEGMENT_V1);
    if (v1 && v1.boundaries.length > 1) recall.push(v1.boundaries.slice(1).filter((b) => bs.some((x) => Math.abs(x - b) <= 2)).length / (v1.boundaries.length - 1));
  }
  const pct = (a: number[]) => `${Math.round(100 * (a.reduce((x, y) => x + y, 0) / (a.length || 1)))}%`;
  console.log(`${name.padEnd(22)} found ${found}/${man.length}  sections ${med(secs)}  on4 ${pct(on4)}  on8 ${pct(on8)}  contrast ${(contrast.reduce((x, y) => x + y, 0) / contrast.length).toFixed(2)}  recall ${pct(recall)}`);
}

// Where do the first version's free peaks fall, relative to the 4-bar lines from the downbeat?
// Chance is 25% each. A pile on 0 with 1 and 3 as its shoulders = peaks smeared around the lines
// (snap them); a pile on 1 = systematically a bar late (fix the phase, not the snap).
{
  const h = [0, 0, 0, 0];
  for (const m of man) {
    const s = feats[m.id];
    if (!s) continue;
    const r = segmentBars(F(s), SEGMENT_V1);
    for (const b of r?.boundaries.slice(1) ?? []) h[b % 4]++;
  }
  const t = h.reduce((x, y) => x + y, 0);
  console.log(`first-version peaks by bar mod 4: ${h.map((x, i) => `${i}: ${Math.round((100 * x) / t)}%`).join("  ")}  (${t} boundaries)`);
}
const D = SEGMENT_DEFAULTS;
run("v1 (chroma+loud, free)", SEGMENT_V1);
run("v1 + grid", { ...SEGMENT_V1, grid: true, k: 1.0 });
run("new default", SEGMENT_DEFAULTS);
run("grid (forced)", { ...SEGMENT_DEFAULTS, grid: true });
