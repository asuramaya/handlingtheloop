// The LRCLIB QUERY itself — which requests to make, in what order, and which row to keep — with no
// app imports, so the browser (lrclib.ts, the fallback) and the worker (server/lyricsLookup.ts, the
// normal path since 2026-11-19) run the SAME matching rules. Two copies of "how we ask LRCLIB" would
// drift, and a drifted copy is a track that matches on one device and misses on the server.
//
// Returns LRCLIB's raw row (the synced LRC text, the plain text, the instrumental flag): the worker
// stores exactly that per video, and the client parses it with parseLrc.

/** One LRCLIB row, as LRCLIB returns it. */
export interface LrcLibRow {
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
  instrumental?: boolean;
  duration?: number;
}

export interface LrcLibQuery {
  artist: string;
  title: string;
  album?: string | null;
  duration?: number;
}

export interface LrcLibQueryOpts {
  signal?: AbortSignal;
  /** Headers on every request (the browser sends Lrclib-Client; the worker a User-Agent). */
  headers?: Record<string, string>;
  /** Per-request budget, ms. LRCLIB is slow, not hung: /get ~4 s, /search ~9 s (measured). */
  timeoutMs?: number;
  /** Test seam. */
  fetchFn?: typeof fetch;
}

export const LRCLIB_BASE = "https://lrclib.net/api";

/** Strip the version noise LRCLIB doesn't index on ("(radio edit)", "- 2011 Remaster", "feat. X"). */
export function cleanTitle(title: string): string {
  return title
    .replace(/\s*[([][^)\]]*(edit|mix|version|remaster|remix|feat\.?|ft\.?|radio|live|bonus)[^)\]]*[)\]]/gi, "")
    .replace(/\s*[-–—]\s*[^-–—]*(remaster|version|edit|mix)[^-–—]*$/gi, "")
    .trim();
}

/** The first credited artist. LRCLIB indexes on one name; our identity layer joins them with commas
 *  ("Afrojack, Eva Simons"), and a comma-joined string matches nothing. */
export function primaryArtist(artist: string): string {
  return artist.split(/\s*[,&]\s*|\s+(?:feat\.?|ft\.?|with)\s+/i)[0].trim();
}

/** Does this row answer the question? Instrumental, or any words at all. */
export function rowIsUsable(r: LrcLibRow | null | undefined): r is LrcLibRow {
  if (!r) return false;
  if (r.instrumental) return true;
  return !!(r.syncedLyrics ?? "").trim() || !!(r.plainLyrics ?? "").trim();
}

// ★ A 404 IS A MISS; EVERYTHING ELSE IS A FAILURE, AND THE TWO MUST NOT BLUR. A 429 or a timeout
// that read as "never heard of it" sent the caller to the wrong fallback, and on the server it would
// be cached as a miss for a month. Misses return null; failures throw.
async function get(url: string, o: LrcLibQueryOpts): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), o.timeoutMs ?? 15000);
  const onAbort = () => ctrl.abort();
  o.signal?.addEventListener("abort", onAbort);
  try {
    const r = await (o.fetchFn ?? fetch)(url, { headers: o.headers, signal: ctrl.signal });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`lrclib ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Find a track's row. The exact (artist, title, duration) /get first — LRCLIB checks duration to
 * within a couple of seconds, which is what stops us pulling a cover or a live take — then a fuzzier
 * /search on the given names and on a cleaned title + the primary artist.
 *
 * null = a real miss (every request answered, none had it). Throws when nothing hit and at least one
 * request FAILED: we don't know the track is absent.
 */
export async function queryLrcLib(q: LrcLibQuery, o: LrcLibQueryOpts = {}): Promise<LrcLibRow | null> {
  const artist = q.artist.trim();
  const title = q.title.trim();
  if (!artist || !title) return null;
  let failed = false;
  const tryGet = async (url: string): Promise<unknown> => {
    try {
      return await get(url, o);
    } catch {
      if (o.signal?.aborted) throw new Error("lrclib lookup aborted");
      failed = true;
      return null;
    }
  };

  // 1) Exact — with duration, so a 3-minute radio edit can't match a 7-minute extended mix.
  if (q.duration && q.duration > 0) {
    const p = new URLSearchParams({ artist_name: artist, track_name: title, duration: String(Math.round(q.duration)) });
    if (q.album) p.set("album_name", q.album);
    const hit = (await tryGet(`${LRCLIB_BASE}/get?${p}`)) as LrcLibRow | null;
    if (rowIsUsable(hit)) return hit;
  }

  // 2) Fuzzier: primary artist + a title with the version noise stripped. This is what rescues
  //    "Afrojack, Eva Simons — Take Over Control (radio edit)", which is a real row in our library.
  const tried = new Set<string>();
  for (const [a, t] of [
    [artist, title],
    [primaryArtist(artist), cleanTitle(title)],
  ]) {
    if (!a || !t || tried.has(`${a}\n${t}`)) continue;
    tried.add(`${a}\n${t}`);
    const p = new URLSearchParams({ artist_name: a, track_name: t });
    const rows = (await tryGet(`${LRCLIB_BASE}/search?${p}`)) as LrcLibRow[] | null;
    if (!Array.isArray(rows) || !rows.length) continue;
    // Prefer a row with real line timings, then the one whose duration is closest to ours.
    const best = rows
      .filter(rowIsUsable)
      .map((r) => ({ r, dt: q.duration && r.duration ? Math.abs(r.duration - q.duration) : 999, sync: r.syncedLyrics ? 0 : 1 }))
      .sort((x, y) => x.sync - y.sync || x.dt - y.dt)[0];
    if (best) return best.r;
  }
  if (failed) throw new Error("lrclib lookup failed");
  return null;
}
