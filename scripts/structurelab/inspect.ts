// One track, bar by bar: each stem's level (dB under its own loud level), the novelty, and where each
// variant puts its boundaries.   npx tsx scripts/structurelab/inspect.ts <set dir> <videoId>
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type BarFeatures, SEGMENT_DEFAULTS, SEGMENT_V1, segmentBars } from "../../src/htl/analysis/structure";

const [dir, id] = process.argv.slice(2);
const s = JSON.parse(readFileSync(join(dir, "features.json"), "utf8"))[id];
const st = JSON.parse(readFileSync(join(dir, `${id}.stems.json`), "utf8"));
const f: BarFeatures = { barStart: s.barStart, energy: Float32Array.from(s.energy), chroma: s.chroma.map((v: number[]) => Float32Array.from(v)), bands: s.bands.map((v: number[]) => Float32Array.from(v)), rhythm: s.rhythm.map((v: number[]) => Float32Array.from(v)) };
const n = f.barStart.length;
const beats: number[] = s.beats;
const lv = (name: string) => {
  const env: number[] = st[name];
  const out: number[] = [];
  for (let b = 0; b < n; b++) {
    const t0 = beats[f.barStart[b]];
    const t1 = b + 1 < n ? beats[f.barStart[b + 1]] : t0 + (beats[1] - beats[0]) * 4;
    let e = 0, c = 0;
    for (let i = Math.floor(t0 * st.rate); i < Math.floor(t1 * st.rate) && i < env.length; i++) (e += env[i] ** 2), c++;
    out.push(10 * Math.log10(e / Math.max(1, c) + 1e-12));
  }
  const ref = [...out].sort((a, b) => a - b)[Math.floor(n * 0.95)];
  return out.map((x) => Math.max(-40, Math.round(x - ref)));
};
const L = { vocals: lv("vocals"), drums: lv("drums"), bass: lv("bass"), other: lv("other") };
const a = segmentBars(f, SEGMENT_V1)!;
const g = segmentBars(f, SEGMENT_DEFAULTS)!;
const free = segmentBars(f, { ...SEGMENT_DEFAULTS, grid: false, k: 1.5 })!;
console.log("bar  t(s)   voc drm bas oth   v1 free grid");
for (let b = 0; b < n; b++) {
  const mk = (r: { boundaries: number[]; labels: string[] }) => {
    const i = r.boundaries.indexOf(b);
    return i >= 0 ? ` ${r.labels[i]} ` : " · ";
  };
  console.log(`${String(b).padStart(3)} ${beats[f.barStart[b]].toFixed(1).padStart(6)}  ${[L.vocals[b], L.drums[b], L.bass[b], L.other[b]].map((x) => String(x).padStart(3)).join(" ")}   ${mk(a)} ${mk(free)}  ${mk(g)}${b % 8 === 0 ? "  ─" : ""}`);
}
