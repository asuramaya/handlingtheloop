// LRCLIB — the WORDS. (The times come from the vocal stem; see lrcAlign.ts.)
//
// ★ WHY THIS EXISTS AT ALL. We spent two sessions asking Whisper to read singing and it kept
// inventing words — not because it was too small (large-v3-turbo failed too) but because a
// GENERATIVE model samples the next token conditioned on audio it finds ambiguous, and sung vowels
// are maximally ambiguous. Making things up is IN ITS OUTPUT SPACE. Meanwhile the words to nearly
// every song are already written down. Inferring a fact from signal when the fact is PUBLISHED is a
// choice, and it was the wrong one.
//
// Measured on the operator's real library (36 tracks the app had already identified): 92% came back
// LINE-SYNCED, 97% had words at all — including Japanese, Korean, Spanish and hyperpop, which is
// precisely the material Whisper hallucinated through. The multilingual problem doesn't get solved
// here, it EVAPORATES: there is no acoustic model, so there is nothing to be monolingual about.
//
// LRCLIB is free, needs no API key, and serves `access-control-allow-origin: *`. The browser used to
// call it directly; since 2026-11-19 the worker asks once per video and keeps the answer for every
// device (server/lyricsLookup.ts, GET /api/lyrics/lookup). The browser call below is only the
// fallback for a server without that route. Both ask the same way (lrclibQuery.ts).
import type { LyricsLine } from "./types";
import { queryLrcLib, type LrcLibRow } from "./lrclibQuery";

export { cleanTitle, primaryArtist } from "./lrclibQuery";

/** One line of an LRC file: when it starts, and what is sung. */
export interface LrcLine {
  t: number; // seconds
  text: string;
}

export interface LrcResult {
  /** Line-timed lyrics — the good case (92% of a real library). */
  synced: LrcLine[] | null;
  /** Un-timed lines. Words are still ground truth; the timing is entirely ours to find. */
  plain: string[] | null;
  /** LRCLIB knows this recording has no vocals — a free, CORRECT "no lyrics", where Whisper used to
   *  hallucinate a verse over a techno track. This is what replaces looksDegenerate(). */
  instrumental: boolean;
}

// `[mm:ss.xx] text` — the whole format. Some files use a 2-digit centisecond, some 3-digit ms; some
// stack several stamps on one line ("[00:12.00][01:04.00] chorus"). Handle all of it.
const STAMP = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

/** Parse an LRC body into timed lines, sorted, with the metadata/blank lines dropped. */
export function parseLrc(body: string): LrcLine[] {
  const out: LrcLine[] = [];
  for (const raw of body.split(/\r?\n/)) {
    STAMP.lastIndex = 0;
    const stamps: number[] = [];
    let m: RegExpExecArray | null;
    let end = 0;
    while ((m = STAMP.exec(raw))) {
      // Only stamps at the HEAD of the line are timestamps; one mid-line is a lyric, not a cue.
      if (m.index !== end) break;
      end = STAMP.lastIndex;
      const min = Number(m[1]);
      const sec = Number(m[2]);
      // ".5" is 5 tenths, ".05" is 5 hundredths, ".005" is 5 thousandths — scale by digit count.
      const frac = m[3] ? Number(m[3]) / 10 ** m[3].length : 0;
      stamps.push(min * 60 + sec + frac);
    }
    if (!stamps.length) continue; // an [ar:]/[ti:]/[by:] metadata line, or junk
    const text = raw.slice(end).trim();
    if (!text) continue; // a timed BLANK line = an instrumental gap. Not a lyric; drop it.
    for (const t of stamps) out.push({ t, text });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** LRCLIB's raw row (or the worker's stored copy of it) → parsed lines. null = nothing usable. */
export function readRow(r: LrcLibRow | null | undefined): LrcResult | null {
  if (!r) return null;
  if (r.instrumental) return { synced: null, plain: null, instrumental: true };
  const synced = r.syncedLyrics ? parseLrc(r.syncedLyrics) : [];
  const plain = (r.plainLyrics ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!synced.length && !plain.length) return null;
  return { synced: synced.length ? synced : null, plain: plain.length ? plain : null, instrumental: false };
}

// LRCLIB asks clients to identify themselves. Be a good citizen of a free service.
const UA = "handlingtheloop (https://handlingtheloop.com)";

/**
 * Find a track's lyrics from the browser (the fallback; see the header). Each request carries its
 * own 15 s budget: LRCLIB is genuinely slow — a duration-matched /get takes about 4 s and a fuzzy
 * /search about 9 s (measured) — and a budget that cannot tell slow from hung aborts a lookup that
 * was about to succeed and reports it as "no match".
 *
 * null = a real miss; throws when the lookup failed (a timeout is not a miss).
 */
export async function fetchLrcLib(
  q: { artist: string; title: string; album?: string | null; duration?: number },
  signal?: AbortSignal,
): Promise<LrcResult | null> {
  return readRow(await queryLrcLib(q, { signal, headers: { "Lrclib-Client": UA }, timeoutMs: 15000 }));
}

/** Turn LRC lines into our ribbon's shape, with no per-word timing yet (lrcAlign fills that in). */
export function lrcToLines(lrc: LrcLine[], duration: number): LyricsLine[] {
  return lrc.map((l, i) => ({
    start: l.t,
    end: i + 1 < lrc.length ? lrc[i + 1].t : Math.max(l.t + 4, duration),
    text: l.text,
  }));
}
