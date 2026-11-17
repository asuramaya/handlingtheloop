// ★ THE LIBRARY'S ADVANCED FILTER (operator, 2026-11-16: "at 1600 songs the library becomes impossible
// to nav, so im thinking about adding a way to filter by bpm ranges and time ranges and keys … possibly
// replaces stemmed/cached standalone buttons for an advanced filter system"). Pure: what a filter is,
// whether a track passes, and the presets a DJ reaches for (a tempo window around a deck, the keys that
// mix with it). The panel (TrackFilterPanel.tsx) is only a way of editing one of these.

export interface TrackFilter {
  /** Tempo window, BPM (inclusive). Either end may be open. */
  bpmMin?: number;
  bpmMax?: number;
  /** Also pass a track at half or double the window's tempo (a 70 BPM track in a 140 window). */
  halfDouble?: boolean;
  /** Length window, SECONDS (inclusive). Either end may be open. */
  lenMin?: number;
  lenMax?: number;
  /** Camelot keys to keep ("8A", "8B", …); empty or absent = any key. */
  keys?: string[];
  /** Only tracks whose audio is cached / whose stems are cached (the old chips). */
  cached?: boolean;
  stemmed?: boolean;
  /** Which deck's MATCH set the tempo window and keys (lit on the panel); cleared by a hand edit of
   *  either. Cosmetic: the conditions themselves are the fields above. */
  match?: "A" | "B";
}

export interface FilterableTrack {
  bpm?: number | null;
  key?: string | null;
  duration?: number | null;
}

const set = (v: number | undefined): v is number => v != null && Number.isFinite(v);

/** How many separate conditions are on (the badge on the Filters button). */
export function activeCount(f: TrackFilter): number {
  return (
    (set(f.bpmMin) || set(f.bpmMax) ? 1 : 0) +
    (set(f.lenMin) || set(f.lenMax) ? 1 : 0) +
    (f.keys?.length ? 1 : 0) +
    (f.cached ? 1 : 0) +
    (f.stemmed ? 1 : 0)
  );
}

function inRange(v: number, lo: number | undefined, hi: number | undefined): boolean {
  return (!set(lo) || v >= lo) && (!set(hi) || v <= hi);
}

/** Does `t` pass `f`? `cache` is the track's pool state (only read when a cache condition is on).
 *  A track with no BPM / key / length yet FAILS a condition on that field: "120-128" does not mean
 *  "or unknown", and a DJ narrowing by tempo wants tracks they can trust to be in it. */
export function passes(t: FilterableTrack, f: TrackFilter, cache?: () => { song: boolean; stems: boolean }): boolean {
  if (set(f.bpmMin) || set(f.bpmMax)) {
    const b = t.bpm;
    if (b == null || !Number.isFinite(b) || b <= 0) return false;
    const ok = inRange(b, f.bpmMin, f.bpmMax) || (!!f.halfDouble && (inRange(b * 2, f.bpmMin, f.bpmMax) || inRange(b / 2, f.bpmMin, f.bpmMax)));
    if (!ok) return false;
  }
  if (set(f.lenMin) || set(f.lenMax)) {
    const d = t.duration;
    if (d == null || !Number.isFinite(d) || d <= 0 || !inRange(d, f.lenMin, f.lenMax)) return false;
  }
  if (f.keys?.length) {
    const k = (t.key ?? "").toUpperCase();
    if (!k || !f.keys.includes(k)) return false;
  }
  if (f.cached || f.stemmed) {
    const cs = cache?.() ?? { song: false, stems: false };
    if (f.cached && !cs.song) return false;
    if (f.stemmed && !cs.stems) return false;
  }
  return true;
}

/** The 24 Camelot keys in wheel order, inner (minor, A) ring then outer (major, B). */
export const CAMELOT_KEYS: readonly string[] = [
  ...Array.from({ length: 12 }, (_, i) => `${i + 1}A`),
  ...Array.from({ length: 12 }, (_, i) => `${i + 1}B`),
];

/** The keys that mix with `camelot`: itself, ±1 on its ring, and its relative on the other ring
 *  (Camelot distance ≤ 1, the same rule harmonicDistance uses). */
export function compatibleKeys(camelot: string): string[] {
  const m = /^(\d{1,2})([AB])$/i.exec(camelot.trim());
  if (!m) return [];
  const n = Number(m[1]);
  const ring = m[2].toUpperCase();
  if (n < 1 || n > 12) return [];
  const wrap = (x: number) => ((x - 1 + 12) % 12) + 1;
  const other = ring === "A" ? "B" : "A";
  return [`${n}${ring}`, `${wrap(n - 1)}${ring}`, `${wrap(n + 1)}${ring}`, `${n}${other}`];
}

/** A tempo window around a deck's BPM, ± `pct` percent, rounded to a tenth. */
export function bpmWindow(bpm: number, pct = 6): { bpmMin: number; bpmMax: number } {
  const r = (v: number) => Math.round(v * 10) / 10;
  return { bpmMin: r(bpm * (1 - pct / 100)), bpmMax: r(bpm * (1 + pct / 100)) };
}

/** "m:ss" or plain minutes ("4", "4.5") → seconds; "" → undefined (open end); junk → null. */
export function parseLength(s: string): number | undefined | null {
  const v = s.trim();
  if (!v) return undefined;
  const ms = /^(\d+):([0-5]?\d)$/.exec(v);
  if (ms) return Number(ms[1]) * 60 + Number(ms[2]);
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 60) : null;
}

/** Seconds → "m:ss" for the length fields. */
export function fmtLength(sec: number | undefined): string {
  if (!set(sec)) return "";
  return `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, "0")}`;
}
