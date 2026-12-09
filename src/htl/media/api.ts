import type { TrackMeta } from "../library/types";
import { ytAuthHeaders } from "./auth";

// Client wrappers over the /api/* endpoints.

async function getJson<T>(url: string, signal?: AbortSignal, headers?: Record<string, string>): Promise<T> {
  const res = await fetch(url, { signal, headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error || `HTTP ${res.status}`);
  return body as T;
}

export async function searchYouTube(
  query: string,
  limit = 25,
  signal?: AbortSignal,
): Promise<TrackMeta[]> {
  const { results } = await getJson<{ results: TrackMeta[] }>(
    `/api/search?q=${encodeURIComponent(query)}&limit=${limit}`,
    signal,
  );
  return results;
}

/** A playlist read is never left hanging: generous, since the server budgets its own read. */
export const PLAYLIST_TIMEOUT_MS = 60_000;

export async function fetchPlaylist(
  listOrUrl: string,
  signal?: AbortSignal,
): Promise<{ title: string; tracks: TrackMeta[]; truncated?: boolean }> {
  // Send auth so the user's PRIVATE playlists resolve too (public ones don't need it).
  // ★ BOUNDED (2026-12-08). The server stops its own read at 8–9 s, but this had no client timeout at
  // all, so a hung connection left a re-sync "running" — and holding the busy guard — for good.
  const limit = AbortSignal.timeout(PLAYLIST_TIMEOUT_MS);
  const both = signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, limit]) : (signal ?? limit);
  return getJson(`/api/playlist?list=${encodeURIComponent(listOrUrl)}`, both, await ytAuthHeaders());
}

/** A YouTube playlist the signed-in user owns/follows. */
export interface MyPlaylist {
  id: string;
  title: string;
  count: number;
  thumbnail: string | null;
  ownerName?: string | null; // set for Spotify playlists; carries the owner's display name
  ownedByMe?: boolean; // false = followed / shared-with-me
}

/** The signed-in user's own YouTube playlists (requires Google sign-in). */
export async function fetchMyPlaylists(signal?: AbortSignal): Promise<MyPlaylist[]> {
  const { playlists } = await getJson<{ playlists: MyPlaylist[] }>("/api/me/playlists", signal, await ytAuthHeaders());
  return playlists;
}

export async function fetchMeta(videoId: string, signal?: AbortSignal): Promise<TrackMeta> {
  return getJson(`/api/meta?v=${encodeURIComponent(videoId)}`, signal, await ytAuthHeaders());
}

export type BatchAnalysis = Record<string, { bpm: number | null; key: string | null; energy?: number | null }>;

/** Known BPM/key for a batch of videoIds from the shared analysis dataset. THROWS on a failed
 *  request: an id absent from the result means "no row", and a failure must not look like that.
 *  Callers want the pooled read, `lookupAnalysis` (analysisStatus.ts), not this. */
export async function fetchAnalysisRows(ids: string[], signal?: AbortSignal): Promise<BatchAnalysis> {
  const clean = ids.filter((id) => /^[\w-]{11}$/.test(id));
  if (!clean.length) return {};
  const { analysis } = await getJson<{ analysis: BatchAnalysis }>(
    `/api/analysis?ids=${clean.map(encodeURIComponent).join(",")}`,
    signal,
  );
  return analysis || {};
}

export interface StoredAnalysis {
  bpm: number | null;
  key: string | null;
  keyName: string | null;
  beatOffset: number | null;
  duration: number | null;
  grid: string | null; // serialized beatgrid (deserializeGrid) — null if none stored / column unmigrated
  palette: string | null; // serialized art colour palette (deserializePalette) — null if none stored yet
  version: number; // the algorithm version that produced it (drives the reuse-vs-recompute gate)
}

/** The FULL stored analysis for one track (incl. the serialized grid + version) from the shared
 *  dataset — the cache-first load reads this to reuse a grid instead of re-deriving. null when
 *  unknown, offline, or in plain vite dev (no D1). Best-effort — never blocks a track load. */
export async function fetchAnalysisFull(videoId: string, signal?: AbortSignal): Promise<StoredAnalysis | null> {
  if (!/^[\w-]{11}$/.test(videoId)) return null;
  try {
    const { analysis } = await getJson<{ analysis: StoredAnalysis | null }>(
      `/api/analysis?v=${encodeURIComponent(videoId)}&full=1`,
      signal,
    );
    return analysis ?? null;
  } catch {
    return null; // any failure → caller derives locally
  }
}

/** Key/BPM for a single track via its ISRC (free public DBs — MusicBrainz →
 *  AcousticBrainz). Cheap (no decode); null when uncovered. `videoId` lets the
 *  server cache the hit to the shared dataset. THROWS on a failed request, so a caller that
 *  remembers "tried" can tell an outage or a 429 from "these DBs have nothing". */
export async function fetchFeaturesByIsrcRows(
  isrc: string,
  videoId?: string,
  signal?: AbortSignal,
): Promise<{ bpm: number | null; key: string | null } | null> {
  const params = new URLSearchParams({ isrc });
  if (videoId) params.set("v", videoId);
  const { features } = await getJson<{ features: { bpm: number | null; key: string | null } | null }>(
    `/api/features?${params.toString()}`,
    signal,
  );
  return features ?? null;
}

/** fetchFeaturesByIsrcRows with a failure folded into null, for callers that keep no memory. */
export async function fetchFeaturesByIsrc(
  isrc: string,
  videoId?: string,
  signal?: AbortSignal,
): Promise<{ bpm: number | null; key: string | null } | null> {
  return fetchFeaturesByIsrcRows(isrc, videoId, signal).catch(() => null);
}

/** Identify a track from its Chromaprint fingerprint → canonical ISRC + clean
 *  artist/title (AcoustID, globally cached server-side). Returns null when the
 *  recording isn't in AcoustID (caller falls back to cleaned-title). */
export interface TrackIdentity {
  isrc: string | null;
  mbid: string | null;
  artist: string | null;
  title: string | null;
}
export interface IdentifyResult {
  identity: TrackIdentity | null;
  needsFingerprint?: boolean; // cache miss + no fingerprint sent → caller should fingerprint
}

export async function identifyTrack(videoId: string, fingerprint: string | null, duration: number): Promise<IdentifyResult> {
  try {
    const res = await fetch("/api/identify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ videoId, fingerprint, duration }),
    });
    const body = (await res.json().catch(() => ({}))) as { identity?: TrackIdentity | null; needsFingerprint?: boolean };
    return { identity: body.identity ?? null, needsFingerprint: body.needsFingerprint };
  } catch {
    return { identity: null };
  }
}

/** The shared community pool: tracks already cached in R2 (loadable instantly, no resolve). */
export async function fetchCommunity(limit = 60, signal?: AbortSignal): Promise<TrackMeta[]> {
  const { tracks } = await getJson<{ tracks: TrackMeta[] }>(`/api/community?limit=${limit}`, signal);
  // ★ A 200 THAT IS NOT THE ANSWER (an HTML fallback page, an interstitial) parses as {} in getJson,
  // and `tracks` came back undefined. The Library's refresh after every deck load (useCommunityPool)
  // mapped it inside a state updater, and a throw there took the whole app down 8 s after a LOAD
  // (measured, libresumelab against `vite preview`, where /api answers with index.html).
  return Array.isArray(tracks) ? tracks : [];
}

// Analysis is deterministic (same BPM/key/grid every time), so contribute each track at most
// once per session — a reload / re-analyze / both-decks-same-track shouldn't each write D1.
const postedAnalysis = new Set<string>();

/** Contribute a track's analysis (BPM/key/grid) to the shared dataset. Best-effort, de-duped.
 *  `version` (the algorithm that produced the grid) drives the server's don't-downgrade guard. */
export async function postAnalysis(a: {
  videoId: string;
  bpm?: number | null;
  key?: string | null;
  keyName?: string | null;
  beatOffset?: number | null;
  duration?: number | null;
  grid?: string | null; // full serialized beatgrid (serializeGrid) — the cache-first/re-derivation seam
  palette?: string | null; // serialized art colour palette (serializePalette) — deterministic per art
  energy?: number | null; // perceptual energy 0..1 (trackEnergy) — the auto-mix arc's input
  version?: number; // ANALYSIS_VERSION — omit to accept the server default (1)
}): Promise<void> {
  if (postedAnalysis.has(a.videoId)) return; // already contributed this session
  postedAnalysis.add(a.videoId);
  await fetch("/api/analysis", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(a),
  }).catch(() => {
    /* best-effort */
  });
}

/** Durably backfill a community track's metadata (shared sidecar). Best-effort. */
export async function putCommunityMeta(t: {
  videoId: string;
  title: string;
  artist: string;
  duration: number;
  thumbnail: string | null;
}): Promise<void> {
  await fetch("/api/community/meta", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(t),
  }).catch(() => {
    /* best-effort — local cache still applies */
  });
}

/** Pull a YouTube video id out of a URL (watch / youtu.be / shorts / embed) or a
 *  bare 11-char id. Returns null if there's no video id (e.g. a playlist URL). */
export function parseVideoId(input: string): string | null {
  const s = input.trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    const host = u.hostname.replace(/^www\./, "");
    if (host === "youtu.be") {
      const id = u.pathname.slice(1, 12);
      return /^[\w-]{11}$/.test(id) ? id : null;
    }
    if (host.endsWith("youtube.com") || host.endsWith("youtube-nocookie.com")) {
      const v = u.searchParams.get("v");
      if (v && /^[\w-]{11}$/.test(v)) return v;
      const m = u.pathname.match(/\/(?:shorts|embed|v|live)\/([\w-]{11})/);
      if (m) return m[1];
    }
  } catch {
    /* not a url */
  }
  return null;
}

/** Pull a YouTube playlist id out of a URL (or accept a bare list id). */
export function parsePlaylistId(input: string): string | null {
  const s = input.trim();
  if (/^PL[\w-]+$|^[\w-]{13,}$/.test(s) && !s.includes("/")) return s;
  try {
    const u = new URL(s);
    const list = u.searchParams.get("list");
    if (list) return list;
  } catch {
    /* not a url */
  }
  return null;
}
