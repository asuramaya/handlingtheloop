// Multisource identification — the decision half. Pure: candidates in, a verdict out.
//
// ★ WHY MORE THAN ONE SOURCE (operator, 2026-11-17: "the identification engine needs to be made
// more powerful and improve possibly with multisource, which would also improve the user
// experience"). Identification was one path: a Chromaprint fingerprint to AcoustID to MusicBrainz.
// A miss there was cached forever as "no match" (about 400 of 1451 catalogue rows), and a video
// nobody had fingerprinted had no identity at all. Every catalogue that searches by name, though,
// can say what a "Daft Punk - One More Time (Official Video)" upload is, and when two independent
// catalogues name the SAME ISRC for it, that agreement is strong evidence on its own.
//
// HOW EVIDENCE COMBINES. Each candidate gets an evidence weight in [0,1]: AcoustID's own acoustic
// score (it heard the audio), or for a name search, how well the candidate's title/artist/duration
// match the upload's (server/match.ts score) times the catalogue's reliability. Candidates are
// grouped by ISRC; a group's confidence is 1 − Π(1 − e) over its BEST candidate per source, so two
// catalogues agreeing beats either one alone, and one catalogue repeating itself counts once.
//
// WHAT IS ACCEPTED. An ISRC is written to the track only when the evidence is independent: AcoustID
// backs it, or at least two sources agree and the durations line up. A single name search, however
// confident, goes to the admin review queue with its candidates; a wrong ISRC is worse than none,
// because reports and takedowns are keyed by it.
import { score as matchScore, variants } from "../match";

export type IdSource = "acoustid" | "musicbrainz" | "deezer" | "tidal" | "manual";

export interface IdCandidate {
  source: IdSource;
  isrc: string | null;
  mbid: string | null;
  title: string;
  artist: string;
  duration: number | null; // seconds
  label?: string | null;
  release?: string | null;
  year?: number | null;
  /** The source's own confidence where it has one (AcoustID's acoustic score), else null. */
  sourceScore?: number | null;
  ref?: string | null; // the source's id for the item (deezer track id, tidal id, ...)
}

export interface IdHint {
  title: string;
  artist: string;
  duration: number | null; // seconds
}

export interface IdGroup {
  isrc: string;
  confidence: number;
  sources: IdSource[];
  best: IdCandidate; // the candidate whose names represent the group
  durationAgrees: boolean;
}

export type IdDecision = "isrc" | "review" | "none";

export interface IdVerdict {
  decision: IdDecision;
  chosen: IdGroup | null; // the accepted group (decision = isrc) or the leading one (review)
  groups: IdGroup[];
}

/** How far a name search from each catalogue is trusted (its metadata quality, not its size). */
const SOURCE_WEIGHT: Record<IdSource, number> = { acoustid: 1, musicbrainz: 0.8, deezer: 0.85, tidal: 0.85, manual: 1 };

export const ACCEPT_CONFIDENCE = 0.9;
export const REVIEW_CONFIDENCE = 0.45;
const DURATION_TOLERANCE_S = 4;

export function cleanIsrcCode(v: string | null | undefined): string | null {
  const s = (v ?? "").replace(/[-\s]/g, "").toUpperCase();
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(s) ? s : null;
}

/** One candidate's evidence weight for this upload. */
export function evidence(hint: IdHint, c: IdCandidate): number {
  if (c.source === "manual") return 1;
  const cand = { title: stripCredit(c.title), artist: c.artist, duration: c.duration ?? 0 };
  // The upload's names read two ways, and the better reading counts: as given, and as YouTube's
  // "Artist(s) - Title w/ guests" with the credit tail dropped (measured on the production queue:
  // "Bruno Mars, Anderson .Paak, Silk Sonic - After Last Night w/ Thundercat & Bootsy" scored 0.37
  // against the right recording, "After Last Night (with Thundercat & Bootsy Collins)").
  const names = Math.max(...hintReadings(hint).map((h) => matchScore(h, cand)));
  if (c.source === "acoustid") {
    // The fingerprint heard the audio; names only temper it (a compilation can carry the wrong
    // credits, never the wrong waveform).
    const s = Math.max(0, Math.min(1, c.sourceScore ?? 0));
    return Math.min(1, s * (0.85 + 0.15 * Math.max(names, 0.5)));
  }
  // A candidate carrying a variant the upload doesn't (live, remix, ...) is a different recording.
  const want = variants(hint.title);
  for (const v of variants(c.title)) if (!want.has(v)) return names * SOURCE_WEIGHT[c.source] * 0.5;
  // So is one whose title carries a version qualifier the upload's doesn't: "Closer (Deviation)",
  // "Glue - Bicep's Tour Edit". match.ts strips brackets before comparing words, so without this
  // the qualifier was invisible (measured: a remix of "Closer" contested the original).
  if (extraQualifier(hint.title, c.title)) return names * SOURCE_WEIGHT[c.source] * 0.7;
  return names * SOURCE_WEIGHT[c.source];
}

/** A bare credit tail after the title ("w/ X", "feat. X", "ft X", "featuring X"). Bracketed credits
 *  are already ignored by match.ts; a bare "with" is NOT stripped, it is part of too many titles
 *  ("Stay With Me"). */
const CREDIT_TAIL = /\s+(?:w\/|feat\.?|ft\.?|featuring)\s.*$/i;
function stripCredit(title: string): string {
  return (title || "").replace(CREDIT_TAIL, "").trim() || title;
}
function hintReadings(hint: IdHint): { title: string; artist: string; duration: number }[] {
  const d = hint.duration ?? 0;
  const out = [{ title: hint.title, artist: hint.artist, duration: d }];
  const m = (hint.title || "").match(/^(.+?)\s[-–—]\s(.+)$/);
  if (m) out.push({ title: stripCredit(m[2]), artist: m[1], duration: d });
  else if (CREDIT_TAIL.test(hint.title || "")) out.push({ title: stripCredit(hint.title), artist: hint.artist, duration: d });
  return out;
}

const QUALIFIER = /\(([^)]*)\)|\[([^\]]*)\]|\s[-–—]\s(.+)$/g;
const BENIGN = /^(feat\.?|ft\.?|with|prod\.?)\b|^(original|album|single)( version| mix)?$|remaster/i;
/** Version qualifiers in a title: bracketed or dash-suffixed text, minus credits and remaster notes. */
function qualifiers(title: string): Set<string> {
  const out = new Set<string>();
  for (const m of (title || "").matchAll(QUALIFIER)) {
    const q = (m[1] ?? m[2] ?? m[3] ?? "").trim().toLowerCase();
    if (q && !BENIGN.test(q)) out.add(q.replace(/[^a-z0-9]+/g, " ").trim());
  }
  return out;
}
function extraQualifier(hintTitle: string, candTitle: string): boolean {
  const have = qualifiers(hintTitle);
  for (const q of qualifiers(candTitle)) if (!have.has(q)) return true;
  return false;
}

/** Does a catalogue recording's length fit the upload's? Within a few seconds either way, or the
 *  upload a little LONGER (a music video's intro and outro: measured 11 s on a 2:33 track), never
 *  much shorter (that is an edit) and never much longer (an extended mix). */
export function lengthFits(upload: number, recording: number): boolean {
  const d = upload - recording;
  if (Math.abs(d) <= Math.max(DURATION_TOLERANCE_S, recording * 0.03)) return true;
  return d > 0 && d <= Math.max(15, recording * 0.12);
}

export function decide(hint: IdHint, candidates: IdCandidate[]): IdVerdict {
  const byIsrc = new Map<string, { perSource: Map<IdSource, { e: number; c: IdCandidate }> }>();
  for (const c of candidates) {
    const isrc = cleanIsrcCode(c.isrc);
    if (!isrc) continue;
    const e = evidence(hint, c);
    if (e <= 0) continue;
    let g = byIsrc.get(isrc);
    if (!g) byIsrc.set(isrc, (g = { perSource: new Map() }));
    const prev = g.perSource.get(c.source);
    if (!prev || e > prev.e) g.perSource.set(c.source, { e, c });
  }
  const groups: IdGroup[] = [...byIsrc].map(([isrc, g]) => {
    const parts = [...g.perSource.values()];
    const confidence = 1 - parts.reduce((p, x) => p * (1 - x.e), 1);
    const best = parts.slice().sort((a, b) => b.e - a.e)[0].c;
    const durs = parts.map((x) => x.c.duration).filter((d): d is number => typeof d === "number" && d > 0);
    const durationAgrees =
      hint.duration == null || !hint.duration || !durs.length
        ? true
        : durs.every((d) => lengthFits(hint.duration!, d));
    return { isrc, confidence: Math.round(confidence * 1000) / 1000, sources: [...g.perSource.keys()].sort(), best, durationAgrees };
  });
  groups.sort((a, b) => b.confidence - a.confidence || b.sources.length - a.sources.length || a.isrc.localeCompare(b.isrc));
  const top = groups[0] ?? null;
  if (!top) return { decision: "none", chosen: null, groups };
  // Two different ISRCs both strongly supported is a conflict, not an answer. But one song nearly
  // always exists under several ISRCs (single, album, compilation, remaster), and a catalogue search
  // returns them all, each well matched by name: measured live, every well-known upload tried came
  // back "contested" by its own re-releases. So a rival only contests the leader when it is backed
  // by AS MANY independent sources; a corroborated code beats a lone re-release code.
  const contested =
    groups.length > 1 &&
    groups[1].confidence >= REVIEW_CONFIDENCE &&
    groups[1].confidence > top.confidence - 0.15 &&
    groups[1].sources.length >= top.sources.length &&
    // ...and is the same LENGTH as the upload: "One More Time (Romanthony's Unplugged)" at 3:40 is
    // corroborated by two catalogues too, but it is not the 5:20 upload being identified.
    groups[1].durationAgrees;
  const independent = top.sources.includes("acoustid") || top.sources.includes("manual") || top.sources.length >= 2;
  if (top.confidence >= ACCEPT_CONFIDENCE && independent && top.durationAgrees && !contested) {
    return { decision: "isrc", chosen: top, groups };
  }
  if (top.confidence >= REVIEW_CONFIDENCE) return { decision: "review", chosen: top, groups };
  return { decision: "none", chosen: null, groups };
}
