// Multisource identification — the asking half. Each source turns what we know about an upload
// (a fingerprint, or a parsed artist / title / length) into IdCandidates for ./consensus.
//
// All keyless or already-configured services:
//   • AcoustID      — the fingerprint (existing key, server/acoustid.ts) → MusicBrainz recording.
//   • MusicBrainz   — recording search by artist + title; ISRCs need a second lookup per recording,
//                     and MusicBrainz asks for ≤ 1 request/s, so only the two best names are
//                     looked up, a second apart.
//   • Deezer        — public search returns the ISRC inline; one album read gives the label.
//   • TIDAL         — catalogue search with the app's client-credentials token, when configured.
// Every source fails soft to [] (a timeout or outage is "no evidence", never an error), and every
// one takes an injected fetch so tests replay recorded responses.
import { acoustidLookup } from "../acoustid";
import { score as matchScore } from "../match";
import type { IdCandidate, IdHint } from "./consensus";

export type Fetch = typeof fetch;
const UA = "HandlingTheLoop/1.0 ( https://handlingtheloop.com )";
const TIMEOUT_MS = 8000;
const MB = "https://musicbrainz.org/ws/2";
const DEEZER = "https://api.deezer.com";

async function getJson(f: Fetch, url: string, headers: Record<string, string> = {}): Promise<Record<string, unknown> | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await f(url, { headers: { "user-agent": UA, accept: "application/json", ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      // MusicBrainz answers 503 when asked faster than once a second: wait and ask once more.
      if (res.status === 503 && attempt === 0) {
        await sleep(1200);
        continue;
      }
      if (!res.ok) return null;
      return (await res.json()) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const luceneQuote = (s: string) => `"${s.replace(/["\\]/g, " ").trim()}"`;

/** ISRCs (and release facts) of one MusicBrainz recording. */
export async function mbRecording(
  f: Fetch,
  mbid: string,
): Promise<{ isrcs: string[]; title: string; artist: string; duration: number | null; release: string | null; year: number | null } | null> {
  if (!/^[0-9a-f-]{36}$/i.test(mbid)) return null;
  const j = await getJson(f, `${MB}/recording/${encodeURIComponent(mbid)}?fmt=json&inc=isrcs+artist-credits+releases`);
  if (!j) return null;
  const credits = (j["artist-credit"] as { name?: string; joinphrase?: string }[] | undefined) ?? [];
  const releases = (j.releases as { title?: string; date?: string }[] | undefined) ?? [];
  const first = (j["first-release-date"] as string | undefined) ?? releases[0]?.date ?? "";
  return {
    isrcs: ((j.isrcs as string[] | undefined) ?? []).filter(Boolean),
    title: (j.title as string) ?? "",
    artist: credits.map((c) => `${c.name ?? ""}${c.joinphrase ?? ""}`).join("").trim(),
    duration: typeof j.length === "number" ? Math.round((j.length as number) / 1000) : null,
    release: releases[0]?.title ?? null,
    year: /^\d{4}/.test(first) ? Number(first.slice(0, 4)) : null,
  };
}

export async function fromAcoustid(f: Fetch, apiKey: string, fingerprint: string, duration: number): Promise<IdCandidate[]> {
  const m = await acoustidLookup(apiKey, fingerprint, duration).catch(() => null);
  if (!m?.mbid) return [];
  const rec = await mbRecording(f, m.mbid);
  const base = {
    source: "acoustid" as const,
    mbid: m.mbid,
    title: rec?.title || m.title,
    artist: rec?.artist || m.artist,
    duration: rec?.duration ?? null,
    release: rec?.release ?? null,
    year: rec?.year ?? null,
    sourceScore: m.score,
    ref: m.mbid,
  };
  const isrcs = rec?.isrcs.length ? rec.isrcs : [null];
  return isrcs.map((isrc) => ({ ...base, isrc }));
}

export async function fromMusicBrainz(f: Fetch, hint: IdHint, opts: { lookups?: number; gapMs?: number } = {}): Promise<IdCandidate[]> {
  if (!hint.title) return [];
  const q = hint.artist ? `recording:${luceneQuote(hint.title)} AND artist:${luceneQuote(hint.artist)}` : `recording:${luceneQuote(hint.title)}`;
  const j = await getJson(f, `${MB}/recording?fmt=json&limit=8&query=${encodeURIComponent(q)}`);
  const recs = (j?.recordings as Record<string, unknown>[] | undefined) ?? [];
  const named = recs
    .map((r) => {
      const credits = (r["artist-credit"] as { name?: string; joinphrase?: string }[] | undefined) ?? [];
      const artist = credits.map((c) => `${c.name ?? ""}${c.joinphrase ?? ""}`).join("").trim();
      const duration = typeof r.length === "number" ? Math.round((r.length as number) / 1000) : null;
      const title = (r.title as string) ?? "";
      return { mbid: r.id as string, title, artist, duration, s: matchScore({ ...hint, duration: hint.duration ?? 0 }, { title, artist, duration: duration ?? 0 }) };
    })
    .filter((r) => r.mbid && r.s >= 0.35)
    .sort((a, b) => b.s - a.s)
    .slice(0, opts.lookups ?? 2);
  const out: IdCandidate[] = [];
  for (let i = 0; i < named.length; i++) {
    if (i > 0) await sleep(opts.gapMs ?? 1100); // MusicBrainz: ≤ 1 request per second
    const rec = await mbRecording(f, named[i].mbid);
    if (!rec) continue;
    for (const isrc of rec.isrcs.length ? rec.isrcs : [null]) {
      out.push({
        source: "musicbrainz",
        isrc,
        mbid: named[i].mbid,
        title: rec.title || named[i].title,
        artist: rec.artist || named[i].artist,
        duration: rec.duration ?? named[i].duration,
        release: rec.release,
        year: rec.year,
        ref: named[i].mbid,
      });
    }
  }
  return out;
}

/** ★ CORROBORATE, DON'T SEARCH. MusicBrainz's name search mostly surfaces compilation versions
 *  that carry no ISRC (measured: "One More Time", "Glue" returned none usable), so when another
 *  catalogue has PROPOSED an ISRC, MusicBrainz is asked about that code directly: which recording
 *  is it, by whom, how long? A match is an independent second opinion on the code. */
export async function verifyIsrcsWithMusicBrainz(f: Fetch, isrcs: string[], opts: { gapMs?: number } = {}): Promise<IdCandidate[]> {
  const out: IdCandidate[] = [];
  for (let i = 0; i < isrcs.length; i++) {
    if (i > 0) await sleep(opts.gapMs ?? 1100);
    const code = isrcs[i];
    const j = await getJson(f, `${MB}/isrc/${encodeURIComponent(code)}?fmt=json&inc=artist-credits+releases`);
    for (const r of ((j?.recordings as Record<string, unknown>[] | undefined) ?? []).slice(0, 3)) {
      const credits = (r["artist-credit"] as { name?: string; joinphrase?: string }[] | undefined) ?? [];
      const releases = (r.releases as { title?: string; date?: string }[] | undefined) ?? [];
      const date = releases[0]?.date ?? "";
      out.push({
        source: "musicbrainz",
        isrc: code,
        mbid: (r.id as string) ?? null,
        title: (r.title as string) ?? "",
        artist: credits.map((c) => `${c.name ?? ""}${c.joinphrase ?? ""}`).join("").trim(),
        duration: typeof r.length === "number" ? Math.round((r.length as number) / 1000) : null,
        release: releases[0]?.title ?? null,
        year: /^\d{4}/.test(date) ? Number(date.slice(0, 4)) : null,
        ref: (r.id as string) ?? null,
      });
    }
  }
  return out;
}

export async function fromDeezer(f: Fetch, hint: IdHint, opts: { labels?: number } = {}): Promise<IdCandidate[]> {
  if (!hint.title) return [];
  const q = `${hint.artist} ${hint.title}`.trim();
  const j = await getJson(f, `${DEEZER}/search?limit=8&q=${encodeURIComponent(q)}`);
  const data = (j?.data as Record<string, unknown>[] | undefined) ?? [];
  const cands: (IdCandidate & { albumId: number | null; s: number })[] = data.map((d) => {
    const artist = ((d.artist as { name?: string } | undefined)?.name ?? "").trim();
    const title = ((d.title as string) ?? "").trim();
    const duration = typeof d.duration === "number" ? (d.duration as number) : null;
    const album = d.album as { id?: number; title?: string } | undefined;
    return {
      source: "deezer",
      isrc: (d.isrc as string) ?? null,
      mbid: null,
      title,
      artist,
      duration,
      release: album?.title ?? null,
      ref: String(d.id ?? ""),
      albumId: typeof album?.id === "number" ? album.id : null,
      s: matchScore({ ...hint, duration: hint.duration ?? 0 }, { title, artist, duration: duration ?? 0 }),
    };
  });
  cands.sort((a, b) => b.s - a.s);
  // The label is one album read away: fetch it for the best few only.
  for (const c of cands.slice(0, opts.labels ?? 2)) {
    if (!c.albumId) continue;
    const a = await getJson(f, `${DEEZER}/album/${c.albumId}`);
    if (a) {
      c.label = (a.label as string) || null;
      const rd = (a.release_date as string) ?? "";
      c.year = /^\d{4}/.test(rd) ? Number(rd.slice(0, 4)) : null;
    }
  }
  return cands.map(({ albumId: _a, s: _s, ...c }) => c);
}

/** Rights-holder facts for a known ISRC (Deezer looks tracks up by ISRC directly; the album read
 *  gives the label as the release credits it). */
export async function deezerRecordingFacts(
  f: Fetch,
  isrc: string,
): Promise<{ label: string | null; release: string | null; year: number | null; title: string | null; artist: string | null } | null> {
  const t = await getJson(f, `${DEEZER}/track/isrc:${encodeURIComponent(isrc)}`);
  if (!t || t.error || !t.id) return null;
  const album = t.album as { id?: number; title?: string } | undefined;
  const a = album?.id ? await getJson(f, `${DEEZER}/album/${album.id}`) : null;
  const rd = ((a?.release_date as string) ?? (t.release_date as string) ?? "") as string;
  return {
    label: ((a?.label as string) || null) ?? null,
    release: album?.title ?? null,
    year: /^\d{4}/.test(rd) ? Number(rd.slice(0, 4)) : null,
    title: (t.title as string) ?? null,
    artist: ((t.artist as { name?: string } | undefined)?.name ?? null) || null,
  };
}

/** TIDAL catalogue search (JSON:API) with an app client-credentials token. */
export async function fromTidal(f: Fetch, token: string | null, hint: IdHint, country = "US"): Promise<IdCandidate[]> {
  if (!token || !hint.title) return [];
  const q = `${hint.artist} ${hint.title}`.trim();
  const j = await getJson(f, `https://openapi.tidal.com/v2/searchResults/${encodeURIComponent(q)}?countryCode=${country}&include=tracks`, {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.api+json",
  });
  const included = (j?.included as { id: string; type: string; attributes?: Record<string, unknown> }[] | undefined) ?? [];
  return included
    .filter((r) => r.type === "tracks")
    .slice(0, 8)
    .map((t) => {
      const a = t.attributes ?? {};
      const m = typeof a.duration === "string" ? (a.duration as string).match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?/) : null;
      const duration = m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Math.round(Number(m[3] ?? 0)) : null;
      return {
        source: "tidal" as const,
        isrc: (a.isrc as string) ?? null,
        mbid: null,
        title: (a.title as string) ?? "",
        // JSON:API keeps artists in relationships this search does not include. Left empty rather
        // than echoing the hint back (that would score the upload against itself): TIDAL's weight
        // here is its ISRC agreeing with another catalogue's.
        artist: "",
        duration,
        ref: t.id,
      };
    });
}
