// SECTION NAMES (operator, 2026-12-07: "still shows only a/b/c need names for sections"). The letters
// say which sections REPEAT; the names say what each one IS, as rekordbox's phrase analysis does —
// Intro, Verse, Build, Chorus, Break, Bridge, Outro. One vocabulary for every track: a club track's
// drop is its CHORUS here, as it is in rekordbox's own high-mood labels.
//
// Rules over the per-bar features the segmentation already has (no model, runs on a phone):
//   LEVEL   each section's loudness, placed between the track's quietest and loudest section (0–1)
//   LOW     its sub/bass band, the same way — a drop or a chorus has the bass in; a break does not
//   RISE    its last quarter against its first — a build gets louder as it goes
//   HOOK    the loudest letter that repeats — the chorus (or the drop) of the track
//   (No club/song split: measured on 241 tracks with stems, neither a rhythm-and-tempo genre guess nor
//   "the hook lands after the bass was out" told this library's club tracks from its pop and hip-hop.)
// Pure; the vocabulary is closed (SECTION_NAMES), so a renderer can colour by name.

import type { BarFeatures } from "./structure";

export const SECTION_NAMES = ["Intro", "Verse", "Build", "Chorus", "Break", "Bridge", "Outro"] as const;
export type SectionName = (typeof SECTION_NAMES)[number];

/** Short forms, for a rail too small for the word. */
export const SECTION_SHORT: Record<SectionName, string> = { Intro: "IN", Verse: "VS", Build: "BLD", Chorus: "CH", Break: "BRK", Bridge: "BRG", Outro: "OUT" };
/** One colour per name, so the shape of a track reads at a glance (the peak hot, the quiet cool). */
export const SECTION_COLOR: Record<SectionName, string> = {
  Intro: "#8fb4ff",
  Verse: "#8fd6a0",
  Build: "#ffd166",
  Chorus: "#ff7f7f",
  Break: "#b99cff",
  Bridge: "#6fd6d6",
  Outro: "#8fb4ff",
};
export const isSectionName = (v: unknown): v is SectionName => typeof v === "string" && (SECTION_NAMES as readonly string[]).includes(v);

interface Sec {
  a: number; // first bar
  b: number; // one past the last bar
  label: string;
  level: number; // 0..1 across the track's sections
  low: number; // 0..1
  rise: number; // dB, last quarter minus first quarter
}

const db = (x: number) => 10 * Math.log10(Math.max(1e-12, x));

/** A name per section. `boundaries` are section-start bars (the first is 0), `labels` their letters. */
export function nameSections(f: BarFeatures, boundaries: number[], labels: string[]): SectionName[] {
  const n = f.barStart.length;
  const k = boundaries.length;
  if (!k) return [];
  const secs: Sec[] = [];
  const lvlRaw: number[] = [];
  const lowRaw: number[] = [];
  for (let i = 0; i < k; i++) {
    const a = boundaries[i];
    const b = i + 1 < k ? boundaries[i + 1] : n;
    let e = 0;
    let lo = 0;
    for (let x = a; x < b; x++) {
      e += f.energy[x];
      lo += f.bands[x][0] + f.bands[x][1];
    }
    const len = Math.max(1, b - a);
    lvlRaw.push(db(e / len));
    lowRaw.push(lo / len);
    const q = Math.max(1, Math.floor(len / 4));
    let e0 = 0;
    let e1 = 0;
    for (let x = a; x < a + q && x < b; x++) e0 += f.energy[x];
    for (let x = Math.max(a, b - q); x < b; x++) e1 += f.energy[x];
    secs.push({ a, b, label: labels[i] ?? "", level: 0, low: 0, rise: db(e1 / q) - db(e0 / q) });
  }
  // Spread each measure over the track's own sections. A track with under 3 dB between its quietest
  // and loudest section is FLAT: every section reads as loud, and the names come from place and repeats.
  const spread = (raw: number[], minRange: number) => {
    const lo = Math.min(...raw);
    const hi = Math.max(...raw);
    return raw.map((x) => (hi - lo < minRange ? 1 : (x - lo) / (hi - lo)));
  };
  const L = spread(lvlRaw, 3);
  const flat = Math.max(...lvlRaw) - Math.min(...lvlRaw) < 3;
  const B = spread(lowRaw, 0.3);
  secs.forEach((s, i) => ((s.level = L[i]), (s.low = B[i])));

  const full = (s: Sec) => s.level >= 0.7 && s.low >= 0.55;
  const quiet = (s: Sec) => s.level < 0.45 || s.low < 0.3;

  // The hook: the letter that repeats with the loudest sections (a letter that never repeats is a
  // hook only when nothing repeats).
  const byLetter = new Map<string, Sec[]>();
  for (const s of secs) byLetter.set(s.label, [...(byLetter.get(s.label) ?? []), s]);
  let hook = "";
  let best = -1;
  for (const [letter, ss] of byLetter) {
    const m = ss.reduce((t, s) => t + s.level + 0.5 * s.low, 0) / ss.length + (ss.length > 1 ? 1 : 0);
    if (m > best) (best = m), (hook = letter);
  }

  const peak = (s: Sec) => full(s) && s.label === hook;
  const PEAK: SectionName = "Chorus";
  const names: SectionName[] = secs.map((s) => (peak(s) ? PEAK : quiet(s) ? "Break" : "Verse"));
  // A short section that climbs into the chorus is its build (a pre-chorus, a riser).
  for (let i = 0; i + 1 < k; i++)
    if (names[i + 1] === PEAK && names[i] !== PEAK && secs[i].rise >= 3 && secs[i].b - secs[i].a <= 16) names[i] = "Build";
  // A song: a quiet section late in the track whose letter is its own (it never came before) is the
  // bridge.
  for (let i = 1; i + 1 < k; i++)
      if (names[i] === "Break" && secs[i].a > n * 0.45 && byLetter.get(secs[i].label)!.length === 1) names[i] = "Bridge";
  // The ends. The first section is the intro unless the track starts ON its hook at full level (a
  // song that opens on its chorus); the last is the outro unless it is the hook at full level and
  // does not fade.
  if (flat || !(names[0] === PEAK && secs[0].level >= 0.9)) names[0] = "Intro";
  const z = secs[k - 1];
  if (k > 1 && (flat || !(names[k - 1] === PEAK && z.level >= 0.9 && z.rise > -3))) names[k - 1] = "Outro";
  return names;
}
