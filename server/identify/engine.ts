// Multisource identification — one upload in, a verdict out. Asks every available source at
// once (MusicBrainz after, because it allows one request a second), then lets ./consensus decide.
import { resolveTrackName } from "../trackName";
import { decide, evidence, type IdCandidate, type IdHint, type IdVerdict, type IdSource } from "./consensus";
import { fromAcoustid, fromDeezer, fromMusicBrainz, fromTidal, verifyIsrcsWithMusicBrainz, type Fetch } from "./sources";

export interface IdentifyInput {
  title: string | null; // the upload's title as YouTube has it
  channel: string | null; // the uploading channel
  duration: number | null; // seconds
  fingerprint?: string | null; // Chromaprint, when the client decoded the audio
}

export interface IdentifyDeps {
  fetch?: Fetch;
  acoustidKey?: string | null;
  tidalToken?: string | null;
  /** Skip a source (tests, or a caller with a tight subrequest budget). */
  skip?: IdSource[];
  mbGapMs?: number;
}

export interface IdentifyResult {
  hint: IdHint;
  verdict: IdVerdict;
  /** The best candidates by evidence, for the review queue (capped). */
  candidates: (IdCandidate & { evidence: number })[];
  tried: IdSource[];
}

export async function identifyTrack(input: IdentifyInput, deps: IdentifyDeps = {}): Promise<IdentifyResult> {
  const f = deps.fetch ?? fetch;
  const named = resolveTrackName({ title: input.title, artist: input.channel });
  const hint: IdHint = {
    title: named.title === "Unknown track" ? "" : named.title,
    artist: named.artist,
    duration: input.duration && input.duration > 0 ? input.duration : null,
  };
  const skip = new Set(deps.skip ?? []);
  const tried: IdSource[] = [];
  const jobs: Promise<IdCandidate[]>[] = [];
  // Phase 1, in parallel: the fingerprint and the catalogues that return ISRCs from a search.
  if (!skip.has("acoustid") && deps.acoustidKey && input.fingerprint && hint.duration) {
    tried.push("acoustid");
    jobs.push(fromAcoustid(f, deps.acoustidKey, input.fingerprint, hint.duration));
  }
  if (hint.title) {
    if (!skip.has("deezer")) {
      tried.push("deezer");
      jobs.push(fromDeezer(f, hint));
    }
    if (!skip.has("tidal") && deps.tidalToken) {
      tried.push("tidal");
      jobs.push(fromTidal(f, deps.tidalToken, hint));
    }
  }
  const all = (await Promise.all(jobs.map((j) => j.catch(() => [] as IdCandidate[])))).flat();
  // Phase 2: MusicBrainz, one request a second. Corroborate the two best proposed ISRCs that
  // MusicBrainz has not already spoken for (AcoustID's codes come FROM MusicBrainz); with no
  // proposal at all, fall back to its name search.
  if (!skip.has("musicbrainz") && (hint.title || all.length)) {
    tried.push("musicbrainz");
    const fromMb = new Set(all.filter((c) => c.source === "acoustid").map((c) => c.isrc));
    const proposed = [
      ...new Set(
        all
          .filter((c) => c.isrc && !fromMb.has(c.isrc))
          .map((c) => ({ isrc: c.isrc!.toUpperCase(), e: evidence(hint, c) }))
          // Only a plausible proposal is worth a MusicBrainz request: verifying a weak, wrong guess
          // ("Oblivion" by another artist) spends the one-a-second budget the name search needs.
          .filter((x) => x.e >= 0.5)
          .sort((a, b) => b.e - a.e)
          .map((x) => x.isrc),
      ),
    ].slice(0, 2);
    const mb = proposed.length
      ? await verifyIsrcsWithMusicBrainz(f, proposed, { gapMs: deps.mbGapMs }).catch(() => [])
      : hint.title
        ? await fromMusicBrainz(f, hint, { gapMs: deps.mbGapMs }).catch(() => [])
        : [];
    all.push(...mb);
  }
  const verdict = decide(hint, all);
  const candidates = all
    .filter((c) => c.isrc)
    .map((c) => ({ ...c, evidence: Math.round(evidence(hint, c) * 1000) / 1000 }))
    .sort((a, b) => b.evidence - a.evidence)
    .slice(0, 10);
  return { hint, verdict, candidates, tried };
}

/** The recording a verdict names ONLY IF something the server asked itself agrees — a catalogue
 *  searched by the upload's stored title, or MusicBrainz — not the fingerprint alone. The fingerprint
 *  arrives from the client and nothing ties it to the video it is sent for, so an AcoustID-only
 *  answer is anyone's claim: fine to show and to queue for review, not enough to DELETE an upload
 *  for (the public route's stay-down — worker/routes/catalog.ts, 2026-12-07). */
export function corroboratedIsrc(v: IdVerdict): string | null {
  if (v.decision !== "isrc" || !v.chosen) return null;
  return v.chosen.sources.some((s) => s !== "acoustid") ? v.chosen.isrc : null;
}
