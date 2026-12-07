// STRUCTURE LAB — do the section NAMES mean what they say? Checked against the stems (no rekordbox):
// a Chorus should have the drums AND the bass in; a Break should have one of them out; an
// Intro / Outro usually thinner than the peak. Per name: how many, and in what share of its bars each
// stem is present.
//
//   npx tsx scripts/structurelab/names.ts <set dir> [--show]     (--show: every track's names)
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type BarFeatures, SEGMENT_DEFAULTS, segmentBars } from "../../src/htl/analysis/structure";
import { nameSections, SECTION_NAMES } from "../../src/htl/analysis/sectionNames";

const dir = process.argv[2];
const show = process.argv.includes("--show");
type Ser = { barStart: number[]; beats: number[]; energy: number[]; chroma: number[][]; bands: number[][]; rhythm: number[][]; lowFloor?: number[] };
const feats: Record<string, Ser> = JSON.parse(readFileSync(join(dir, "features.json"), "utf8"));
let titles: Record<string, string> = {};
try {
  for (const m of JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"))) titles[m.id] = m.title;
} catch {
  titles = {};
}
const files = new Set(readdirSync(dir));
const STEMS = ["drums", "bass", "vocals"] as const;

type Acc = { n: number; bars: number; on: Record<string, number> };
const acc = new Map<string, Acc>();
let tracks = 0;
for (const id of Object.keys(feats)) {
  if (!files.has(`${id}.stems.json`)) continue;
  const s = feats[id];
  const f: BarFeatures = { barStart: s.barStart, energy: Float32Array.from(s.energy), chroma: s.chroma.map((v) => Float32Array.from(v)), bands: s.bands.map((v) => Float32Array.from(v)), rhythm: s.rhythm.map((v) => Float32Array.from(v)), lowFloor: s.lowFloor ? Float32Array.from(s.lowFloor) : undefined };
  const seg = segmentBars(f, SEGMENT_DEFAULTS);
  if (!seg) continue;
  const iv = s.beats.slice(1).map((t, i) => t - s.beats[i]).sort((a, b) => a - b);
  const bpm = 60 / iv[Math.floor(iv.length / 2)];
  const names = nameSections(f, seg.boundaries, seg.labels);
  tracks++;
  const st = JSON.parse(readFileSync(join(dir, `${id}.stems.json`), "utf8"));
  const n = f.barStart.length;
  const on: Record<string, boolean[]> = {};
  for (const name of STEMS) {
    const env: number[] = st[name];
    const lvl: number[] = [];
    for (let b = 0; b < n; b++) {
      const t0 = s.beats[s.barStart[b]];
      const t1 = b + 1 < n ? s.beats[s.barStart[b + 1]] : t0 + 4 * iv[Math.floor(iv.length / 2)];
      let e = 0;
      let c = 0;
      for (let i = Math.floor(t0 * st.rate); i < Math.floor(t1 * st.rate) && i < env.length; i++) (e += env[i] ** 2), c++;
      lvl.push(10 * Math.log10(e / Math.max(1, c) + 1e-12));
    }
    const ref = [...lvl].sort((x, y) => x - y)[Math.floor(n * 0.95)];
    on[name] = lvl.map((x) => ref > -60 && x > ref - 18);
  }
  const line: string[] = [];
  for (let i = 0; i < names.length; i++) {
    const a = seg.boundaries[i];
    const b = i + 1 < names.length ? seg.boundaries[i + 1] : n;
    const A = acc.get(names[i]) ?? { n: 0, bars: 0, on: { drums: 0, bass: 0, vocals: 0 } };
    A.n++;
    for (let x = a; x < b; x++) {
      A.bars++;
      for (const name of STEMS) if (on[name][x]) A.on[name]++;
    }
    acc.set(names[i], A);
    const pct = (name: string) => Math.round((100 * on[name].slice(a, b).filter(Boolean).length) / Math.max(1, b - a));
    line.push(`${a}:${names[i]}(${seg.labels[i]} d${pct("drums")} b${pct("bass")} v${pct("vocals")})`);
  }
  if (show) console.log(`${(titles[id] ?? id).slice(0, 50).padEnd(50)} ${Math.round(bpm)}  ${line.join(" ")}`);
}
console.log(`${tracks} tracks`);
console.log("name      sections   bars   drums in  bass in  vocals in");
for (const nm of SECTION_NAMES) {
  const A = acc.get(nm);
  if (!A) continue;
  const p = (k: string) => `${String(Math.round((100 * A.on[k]) / A.bars)).padStart(6)}%`;
  console.log(`${nm.padEnd(9)} ${String(A.n).padStart(8)} ${String(A.bars).padStart(6)}  ${p("drums")}  ${p("bass")}  ${p("vocals")}`);
}
