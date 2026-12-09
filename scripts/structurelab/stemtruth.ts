// STRUCTURE LAB — score segmentation against an answer key made from STEMS.
//
//   npx tsx scripts/structurelab/stemtruth.ts <set dir>
//
// <set dir>: features.json (compare.ts --extract, with beat times) and <id>.stems.json (a 50 ms RMS
// envelope per stem: vocals, drums, bass, other). An instrument ENTERING or LEAVING — the drums
// dropping out, the bass coming back, the vocal starting — is an objective section change, and a
// separated track says exactly where. Not a complete answer key (a chord change with the same
// instruments is invisible to it; a vocal pause looks like an exit, hence the 2-bar minimum), but an
// independent one: nothing here was tuned on it.
//
// Per variant: precision (boundaries at an event), recall (events found), F, at the exact bar and
// within ±1 bar. Also where the events themselves fall relative to the 4-bar lines — which says
// whether snapping to the phrase grid is honest.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type BarFeatures, type SegmentOptions, SEGMENT_DEFAULTS, SEGMENT_V1, segmentBars } from "../../src/htl/analysis/structure";

const dir = process.argv[2];
type Ser = { barStart: number[]; beats?: number[]; energy: number[]; chroma: number[][]; bands: number[][]; rhythm: number[][]; lowFloor?: number[] };
type Stems = { rate: number; vocals: number[]; drums: number[]; bass: number[]; other: number[] };
const feats: Record<string, Ser> = JSON.parse(readFileSync(join(dir, "features.json"), "utf8"));
const F = (s: Ser): BarFeatures => ({ barStart: s.barStart, energy: Float32Array.from(s.energy), chroma: s.chroma.map((v) => Float32Array.from(v)), bands: s.bands.map((v) => Float32Array.from(v)), rhythm: s.rhythm.map((v) => Float32Array.from(v)), lowFloor: s.lowFloor ? Float32Array.from(s.lowFloor) : undefined });

const ALL_STEMS = ["vocals", "drums", "bass", "other"] as const;
// --stems drums,bass: only those instruments' entries/exits count (what a DJ phrases on).
const STEMS = process.argv.includes("--stems") ? (process.argv[process.argv.indexOf("--stems") + 1].split(",") as (typeof ALL_STEMS)[number][]) : ALL_STEMS;
const ON_DB = -18; // a stem is PRESENT in a bar within 18 dB of its own loud level (95th pct bar)
const HOLD = 2; // a new state must last 2 bars to count (a vocal breath is not an exit)

/** Bars where any stem enters or leaves (state held ≥ HOLD bars), merged within 1 bar. */
function stemEvents(s: Ser, st: Stems): number[] {
  const beats = s.beats!;
  const n = s.barStart.length;
  const t0 = (b: number) => beats[s.barStart[b]];
  const t1 = (b: number) => (b + 1 < n ? beats[s.barStart[b + 1]] : beats[Math.min(beats.length - 1, s.barStart[b] + 4)]);
  const ev = new Set<number>();
  for (const name of STEMS) {
    const env = st[name];
    const lvl: number[] = [];
    for (let b = 0; b < n; b++) {
      const a = Math.max(0, Math.floor(t0(b) * st.rate));
      const z = Math.min(env.length, Math.max(a + 1, Math.floor(t1(b) * st.rate)));
      let e = 0;
      for (let i = a; i < z; i++) e += env[i] * env[i];
      lvl.push(10 * Math.log10(e / Math.max(1, z - a) + 1e-12));
    }
    const ref = [...lvl].sort((x, y) => x - y)[Math.floor(lvl.length * 0.95)];
    if (ref < -60) continue; // a stem that is never really there (an instrumental's "vocals")
    const on = lvl.map((x) => x > ref + ON_DB);
    let state = on[0];
    for (let b = 1; b < n; b++) {
      if (on[b] === state) continue;
      let held = true;
      for (let k = 0; k < HOLD && b + k < n; k++) if (on[b + k] !== on[b]) held = false;
      if (!held) continue;
      state = on[b];
      if (b >= 2 && b <= n - 2) ev.add(b);
    }
  }
  const out: number[] = [];
  for (const b of [...ev].sort((x, y) => x - y)) if (!out.length || b - out[out.length - 1] > 1) out.push(b);
  return out;
}

// --exclude <file>: leave out the tracks listed in it (one id per line) — the tuning set, for a
// held-out score.
const exclude = process.argv.includes("--exclude") ? new Set(readFileSync(process.argv[process.argv.indexOf("--exclude") + 1], "utf8").split("\n").filter(Boolean)) : new Set<string>();
const ids = Object.keys(feats).filter((id) => feats[id].beats && !exclude.has(id) && readdirSync(dir).includes(`${id}.stems.json`));
const truth = new Map<string, number[]>();
for (const id of ids) truth.set(id, stemEvents(feats[id], JSON.parse(readFileSync(join(dir, `${id}.stems.json`), "utf8"))));
// Per track: the share of its events on its OWN most common 4-bar offset, against the same measure on
// random bars (same count) — if a track's events cluster on an offset that is not 0, the phrasing is
// real and the downbeat/phase is what is off.
{
  let own = 0, rnd = 0, cnt = 0, offZero = 0;
  let seed = 1;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const modeShare = (bs: number[]) => {
    const c = [0, 0, 0, 0];
    for (const b of bs) c[b % 4]++;
    return { share: Math.max(...c) / bs.length, mode: c.indexOf(Math.max(...c)) };
  };
  for (const [id, ev] of truth) {
    if (ev.length < 4) continue;
    const m = modeShare(ev);
    own += m.share;
    if (m.mode !== 0) offZero++;
    const n = feats[id].barStart.length;
    let r = 0;
    for (let k = 0; k < 20; k++) r += modeShare(ev.map(() => 2 + Math.floor(rand() * (n - 4)))).share / 20;
    rnd += r;
    cnt++;
  }
  console.log(`per-track: events on the track's own commonest 4-bar offset ${Math.round((100 * own) / cnt)}% (random bars: ${Math.round((100 * rnd) / cnt)}%); that offset is NOT the downbeat's in ${offZero}/${cnt} tracks`);
}
const h = [0, 0, 0, 0];
for (const ev of truth.values()) for (const b of ev) h[b % 4]++;
const tot = h.reduce((x, y) => x + y, 0);
console.log(`stems: ${STEMS.join(", ")}`);
console.log(`${ids.length} tracks, ${tot} stem events (median ${[...truth.values()].map((e) => e.length).sort((a, b) => a - b)[ids.length >> 1]}/track)`);
console.log(`stem events by bar mod 4 (chance 25% each): ${h.map((x, i) => `${i}: ${Math.round((100 * x) / tot)}%`).join("  ")}`);

function score(name: string, o: SegmentOptions) {
  let tp0 = 0, tp1 = 0, np = 0, rc0 = 0, rc1 = 0, nt = 0;
  for (const id of ids) {
    const r = segmentBars(F(feats[id]), o);
    const pred = r ? r.boundaries.slice(1) : [];
    const ev = truth.get(id)!;
    np += pred.length;
    nt += ev.length;
    tp0 += pred.filter((b) => ev.includes(b)).length;
    tp1 += pred.filter((b) => ev.some((e) => Math.abs(e - b) <= 1)).length;
    rc0 += ev.filter((e) => pred.includes(e)).length;
    rc1 += ev.filter((e) => pred.some((b) => Math.abs(e - b) <= 1)).length;
  }
  const f = (p: number, r: number) => (p + r ? (2 * p * r) / (p + r) : 0);
  const P0 = tp0 / np, R0 = rc0 / nt, P1 = tp1 / np, R1 = rc1 / nt;
  const pc = (x: number) => `${Math.round(100 * x)}`.padStart(3);
  console.log(`${name.padEnd(24)} exact P ${pc(P0)} R ${pc(R0)} F ${pc(f(P0, R0))}   ±1 bar P ${pc(P1)} R ${pc(R1)} F ${pc(f(P1, R1))}   (${(np / ids.length).toFixed(1)}/track)`);
}

const D = SEGMENT_DEFAULTS;
score("v1 (chroma+loud, free)", SEGMENT_V1);
score("v1 + grid", { ...SEGMENT_V1, grid: true, k: 1.0 });
score("all views, free", { ...D, grid: false, k: 1.5 });
score("all views + grid", D);
score("NEW DEFAULT", D);
score("  forced grid", { ...D, grid: true });
score("  no snap", { ...D, snap: 0 });
score("  chroma+loud only", { ...D, weights: { chroma: 0.6, timbre: 0, rhythm: 0, loud: 0.4 } });
// The sustained low end (lowFloor) in the timbre view: a bassline entering under a kick already playing.
for (const w of [0.5, 1, 2]) score(`  + sustain ${w}`, { ...D, sustain: w });
