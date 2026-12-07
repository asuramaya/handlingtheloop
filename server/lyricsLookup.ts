// GET /api/lyrics/lookup?v=<videoId>[&artist=&title=&duration=][&force=1]
//
// ★ ONE LRCLIB LOOKUP PER TRACK, EVER, ACROSS EVERY DEVICE (operator, 2026-11-19: yes to a lyrics
// backfill and a server-side lookup). Every browser used to ask LRCLIB itself — 4-9 s a time, from
// every phone and every desktop, for the same track — and production's pool held 81 rows for 1552
// community tracks while a random probe found lyrics for 24 of 30. Supply was never the problem; the
// pipeline was losing what it found. Now the worker answers from D1 and asks LRCLIB only on a cold
// track, and keeps what LRCLIB said per video:
//   synced / plain / instrumental — kept for good (a fact about the recording);
//   miss                          — asked again after MISS_RETRY_MS, or sooner with different names;
//   a FAILED lookup (timeout, 429, 5xx) is not a miss and is NOT stored — the next request asks.
// Plain-only words are kept on purpose: a later device that has the vocal stem can time them.
//
// Names: the caller's artist/title (the client's identity chain), else the global identity cache
// (track_identity), else the community upload title split on " - ", like the client's own fallback,
// else an auto-generated "Artist - Topic" channel's name with the upload title.
// So the backfill can pass only ?v= and the server finds the names itself.
//
// Outbound: a generic User-Agent naming the app, nothing about the user. Per-IP rate limit
// (RL_LYRICS) on the cold path only; a D1 hit costs LRCLIB nothing and is never limited.
import { getCommunityTrack, getTrackId } from "./db";
import { type D1Database } from "./db/core";
import { getLookup, putLookup, type LookupRow, type LookupStatus } from "./db/lyricsLookup";
import { allow, clientIp, cleanText, type RateLimiter } from "./security";
import { queryLrcLib, rowIsUsable } from "../src/htl/lyrics/lrclibQuery";

export const MISS_RETRY_MS = 30 * 86_400_000;
/** Per request inside the lookup. LRCLIB's /get ~4 s, /search ~9 s, measured: slow, not hung. */
const REQ_TIMEOUT_MS = 12_000;
/** The whole lookup (up to three requests). A hang guard, not a race. */
const LOOKUP_TIMEOUT_MS = 30_000;
const UA = "handlingtheloop-lyrics/1.0 (+https://handlingtheloop.com)";
// LRCLIB rows can be long (a 10-minute rap verse); bound what one anonymous trigger can store.
const MAX_LYRICS_CHARS = 60_000;

export interface LookupEnv {
  DB?: D1Database;
  RL_LYRICS?: RateLimiter;
}
export interface LookupDeps {
  fetchFn?: typeof fetch;
  now?: () => number;
}

export type LookupAnswer = {
  status: LookupStatus | "failed" | "unnamed";
  synced: string | null;
  plain: string | null;
  cached: boolean;
  checkedAt: number | null;
  artist: string | null;
  title: string | null;
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const isVideoId = (v: string | null): v is string => !!v && /^[\w-]{11}$/.test(v);

/** "Artist - Title (Official Video)" → names, the same split the client falls back to. */
export function splitUploadTitle(raw: string | null | undefined): { artist: string; title: string } | null {
  const t = (raw ?? "").replace(/\s*[([].*?[)\]]/g, "").trim();
  const m = t.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  return m ? { artist: m[1].trim(), title: m[2].trim() } : null;
}

/** A YouTube auto-generated "Artist - Topic" channel: the upload title IS the song title and the
 *  channel IS the artist. Measured on the local pool (2026-11-19): 4 of 7 tracks with no identity
 *  and no " - " in the title were Topic uploads. Any other channel name is an uploader, not an
 *  artist, and is not guessed at. */
export function topicChannelName(title: string | null | undefined, channel: string | null | undefined): { artist: string; title: string } | null {
  const m = (channel ?? "").match(/^(.+?)\s+-\s+Topic$/);
  const t = (title ?? "").trim();
  return m && t ? { artist: m[1].trim(), title: t } : null;
}

function answer(row: LookupRow, cached: boolean): LookupAnswer {
  return { status: row.status, synced: row.synced, plain: row.plain, cached, checkedAt: row.checked_at, artist: row.artist, title: row.title };
}

const same = (a: string | null | undefined, b: string | null | undefined) => (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();

// Concurrent requests for one video in one isolate share one LRCLIB lookup (both decks, a refresh).
const inflight = new Map<string, Promise<LookupAnswer>>();

export async function handleLyricsLookup(url: URL, req: Request, env: LookupEnv, deps: LookupDeps = {}): Promise<Response> {
  if (req.method !== "GET") return json(405, { error: "GET only" });
  const v = url.searchParams.get("v");
  if (!isVideoId(v)) return json(400, { error: "missing or invalid ?v=" });
  // No D1 → this server cannot keep an answer; say so, and the client asks LRCLIB itself.
  if (!env.DB) return json(503, { error: "no lyrics store" });
  const db = env.DB;
  const nowMs = (deps.now ?? Date.now)();
  const force = url.searchParams.get("force") === "1";

  let qArtist = cleanText(url.searchParams.get("artist"), 200);
  let qTitle = cleanText(url.searchParams.get("title"), 200);
  const callerNamed = !!qArtist && !!qTitle;
  let duration = Math.round(Number(url.searchParams.get("duration")) || 0);
  if (!(duration > 0 && duration < 86_400)) duration = 0;

  const stored = await getLookup(db, v).catch(() => null);
  if (stored && !force) {
    const fresh = stored.status !== "miss" || nowMs - stored.checked_at < MISS_RETRY_MS;
    // A miss asked under OTHER names is not an answer for these (the identity may have landed since).
    const namesChanged = stored.status === "miss" && !!qArtist && !!qTitle && !(same(qArtist, stored.artist) && same(qTitle, stored.title));
    if (fresh && !namesChanged) return json(200, answer(stored, true));
  }

  // Cold (or a stale miss, or forced). Find names the caller didn't give.
  if (!qArtist || !qTitle || !duration) {
    const [ident, track] = await Promise.all([getTrackId(db, v).catch(() => null), getCommunityTrack(db, v).catch(() => null)]);
    if (!qArtist || !qTitle) {
      const n = ident?.artist && ident?.title ? { artist: ident.artist, title: ident.title } : (splitUploadTitle(track?.title) ?? topicChannelName(track?.title, track?.artist));
      if (n) {
        qArtist = cleanText(n.artist, 200);
        qTitle = cleanText(n.title, 200);
      }
    }
    if (!duration && track?.duration && track.duration > 0) duration = Math.round(track.duration);
  }
  if (!qArtist || !qTitle) {
    // Nothing to ask with. An old miss is still the best answer on file; otherwise say "unnamed".
    if (stored) return json(200, answer(stored, true));
    return json(200, { status: "unnamed", synced: null, plain: null, cached: false, checkedAt: null, artist: null, title: null } satisfies LookupAnswer);
  }

  if (!(await allow(env.RL_LYRICS, `lyr:${clientIp(req)}`))) return json(429, { error: "slow down" });

  let job = inflight.get(v);
  if (!job) {
    const names = { artist: qArtist, title: qTitle };
    job = (async (): Promise<LookupAnswer> => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), LOOKUP_TIMEOUT_MS);
      let row;
      try {
        row = await queryLrcLib(
          { ...names, duration: duration || undefined },
          { signal: ctrl.signal, headers: { "user-agent": UA }, timeoutMs: REQ_TIMEOUT_MS, fetchFn: deps.fetchFn },
        );
      } catch {
        // ★ A FAILURE IS NOT A MISS. Nothing is written: a month-long "no lyrics" for a track LRCLIB
        // has, because it was slow once, is exactly the starvation this route exists to end.
        return { status: "failed", synced: null, plain: null, cached: false, checkedAt: null, ...names };
      } finally {
        clearTimeout(timer);
      }
      const status: LookupStatus = !rowIsUsable(row)
        ? "miss"
        : row.instrumental
          ? "instrumental"
          : (row.syncedLyrics ?? "").trim()
            ? "synced"
            : "plain";
      const keep = (s: string | null | undefined) => (status === "miss" || status === "instrumental" ? null : (s ?? "").trim().slice(0, MAX_LYRICS_CHARS) || null);
      const rec = { videoId: v, status, ...names, duration: duration || null, synced: keep(row?.syncedLyrics), plain: keep(row?.plainLyrics), at: nowMs };
      // ★ A KEPT ANSWER IS NOT ANYONE'S TO REPLACE (2026-12-07). synced / plain / instrumental are
      // kept for good and served to every device; this route is anonymous, and `force` + the caller's
      // own names used to overwrite them — any names, so a wrong song's lyrics could be pinned to a
      // video for good. A forced re-ask under the SAME names may refresh the row (LRCLIB was
      // corrected); under other names the caller gets its answer, and the shared row stands.
      const kept = stored && stored.status !== "miss";
      const otherNames = kept && callerNamed && !(same(names.artist, stored.artist) && same(names.title, stored.title));
      if (!otherNames) await putLookup(db, rec).catch(() => {});
      return { status, synced: rec.synced, plain: rec.plain, cached: false, checkedAt: nowMs, ...names };
    })();
    inflight.set(v, job);
    void job.finally(() => inflight.delete(v));
  }
  return json(200, await job);
}
