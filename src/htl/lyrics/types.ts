import type { CaptionCue } from "@htl/media";

// Where the lyrics on a deck's ribbon came from.
//   lrclib  = ground-truth words + LRCLIB's own LINE clock. No stem, no model, no GPU — works on a
//             phone, and is already a usable feature on its own.
//   aligned = those same words, with every WORD placed on a real onset measured from THIS device's
//             isolated vocal stem. The upgrade, not the prerequisite.
//   estimated = ground-truth words for a song LRCLIB has no line clock for (6% of a real library).
//             The times are derived from the vocal alone, with no line anchors — so an error early
//             has nothing to pull it back. Weaker on purpose, and it says so.
//   pool    = someone else's device already did the alignment; we took theirs.
// There is no "youtube" any more (operator, 2026-11-19: "clear them out and take out youtube
// lyrics"): a track LRCLIB has never heard of shows no lyrics, and a stored or streamed copy that
// claims any other source is dropped (isLyricsSource).
export type LyricsSource = "lrclib" | "aligned" | "estimated" | "pool";
export const LYRICS_SOURCES: readonly LyricsSource[] = ["lrclib", "aligned", "estimated", "pool"];
export const isLyricsSource = (s: unknown): s is LyricsSource => (LYRICS_SOURCES as readonly unknown[]).includes(s);

// One line of a transcript — start/end in TRACK-seconds, like a CaptionCue, so it still
// renders through the caption ribbon. `words` carries per-WORD start times (measured on the vocal
// stem) so the ribbon can light the exact word being sung; absent on a line-timed copy, which then
// highlights the whole line.
export interface LyricsWord {
  t: number; // word start, seconds (track time)
  w: string; // the word
  d?: number; // duration, seconds — how long the word is held (so a sustained word reads long)
}
export interface LyricsLine {
  start: number;
  end: number;
  text: string;
  words?: LyricsWord[];
}

// The full transcript for a track — the unit stored in IndexedDB and shared in the D1
// community pool, so phones (which can't run the model) and repeat plays get accurate,
// track-timed lyrics instantly.
export interface LyricsTranscript {
  v: 1; // schema version
  videoId: string;
  model: string; // provenance — mirrors `source` below (kept as its own field for pre-LRCLIB rows)
  lang: string; // language: "und" (undetermined) unless a decoder actually reports one
  source: LyricsSource;
  conf: number; // mean confidence 0..1; 0 = unknown (v1 leaves it 0)
  ver?: number; // transcript-FORMAT version (LYRICS_VER) that produced these lines — drives the
  // pool's reuse-vs-recompute gate; absent on a pre-0026 row, which means "oldest" (1).
  lines: LyricsLine[];
  createdAt: number; // epoch ms
}

// ---- diagnostics -----------------------------------------------------------------------
// The instrument for "are the lyrics even firing, and if not, WHERE did it stop?". Each field
// answers one link in the chain, in order, so a blank one names the exact step that failed.
export interface LyricsDiag {
  source: LyricsSource;
  artist: string | null; // canonical, from the acoustic fingerprint (null = never identified)
  title: string | null;
  matched: boolean; // LRCLIB had this recording
  via?: "server" | "browser"; // who asked LRCLIB: the server (normal) or this browser (old server)
  lookupFailed?: boolean; // ...or the lookup never completed. A TIMEOUT IS NOT A MISS, and saying so
  // sends you hunting for a lyrics file that was there all along.
  plainOnly?: boolean; // ...but with NO line clock — the words are right, the times are all ours
  instrumental: boolean; // ...and says it has no vocals. A free, CORRECT "no lyrics".
  lines: number;
  words: number;
  onsets: number; // vocal transients measured in the isolated stem — the timing EVIDENCE
  offset: number; // whole-track shift removed, seconds (the LRC was timed against another edit)
  confidence: number; // share of lines that landed on real singing at that offset, 0..1
  voiced: number; // share of the track the vocal stem calls "voiced". ★ Near 1 = the separation is
  // LEAKY (guitar/drum bleed) and the gate failed — so `confidence` scored an all-ones mask and is
  // worthless. A metric that cannot say when it stopped measuring is worse than no metric.
  bias: number; // residual constant lag the DP removed, seconds
  drift: number; // residual linear drift removed, s/s
  snapped: number; // words placed on a real vocal onset
  free: number; // words with no onset to sit on (a held vowel genuinely has none)
  applied: boolean; // false = the input was too thin to align; times passed through untouched
  ms: number;
}

// Lines render through the existing caption ribbon unchanged.
export function toCues(t: { lines: LyricsLine[] }): CaptionCue[] {
  return t.lines.map((l) => ({ start: l.start, end: l.end, text: l.text }));
}
