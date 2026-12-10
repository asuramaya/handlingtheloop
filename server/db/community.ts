// Community index — the browsable catalog of cached tracks. Decouples the community
// list from an R2 bucket scan: an indexed, ordered query instead of O(objects) per
// request.
import { type D1Database, now } from "./core";

export interface CommunityTrack {
  videoId: string;
  title: string;
  artist: string;
  duration: number;
  thumbnail: string | null;
}

interface CommunityRow {
  video_id: string;
  title: string;
  artist: string | null;
  duration: number;
  thumbnail: string | null;
}

/** Insert/refresh a track in the community index. Empty fields never clobber known ones. */
export async function upsertCommunityTrack(
  db: D1Database,
  t: { videoId: string; title?: string; artist?: string | null; duration?: number; thumbnail?: string | null },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO community_tracks (video_id, title, artist, duration, thumbnail, cached_at, updated_at)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(video_id) DO UPDATE SET
         title     = CASE WHEN excluded.title <> '' THEN excluded.title ELSE community_tracks.title END,
         artist    = COALESCE(NULLIF(excluded.artist, ''), community_tracks.artist),
         duration  = CASE WHEN excluded.duration > 0 THEN excluded.duration ELSE community_tracks.duration END,
         thumbnail = COALESCE(excluded.thumbnail, community_tracks.thumbnail),
         updated_at = excluded.updated_at`,
    )
    .bind(t.videoId, t.title ?? "", t.artist ?? null, t.duration ?? 0, t.thumbnail ?? null, now(), now())
    .run();
}

// ★ LISTED AFTER A COUNTED PLAY, NOT ON FETCH (operator, 2026-12-09). Caching a video (/api/audio)
// used to list it in the public pool at once, so anyone — an anonymous script included — could put
// any video in front of every user. Now a cached row is UNLISTED (`listed_at` NULL) until the usage
// ledger accepts a play of it that reaches PLAY_THRESHOLD_SECONDS (token-checked, capped per
// listener). The audio is still cached on fetch; only the public list waits.
//
// The column is added at RUNTIME, like the other ensure* helpers here, and deliberately has no
// migration file: an ALTER that both a migration and this could run would fail whichever came second.
// When this adds it, every row already in the pool is kept listed (it was listed under the old rule),
// so the change never empties the pool.
let listedReady = false;
export async function ensureCommunityListed(db: D1Database): Promise<void> {
  if (listedReady) return;
  try {
    await db.prepare("ALTER TABLE community_tracks ADD COLUMN listed_at INTEGER").run();
    await db.prepare("UPDATE community_tracks SET listed_at = cached_at WHERE listed_at IS NULL").run();
  } catch {
    /* the column already exists (or the table does not, which the caller handles) */
  }
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_community_listed ON community_tracks(listed_at DESC)").run().catch(() => {});
  listedReady = true;
}
/** For tests: forget that this isolate already ensured the column. */
export function resetCommunityListedForTests(): void {
  listedReady = false;
}

/** List these videos in the public pool (a counted play reached them). Already-listed rows keep
 *  their date, so a popular track does not jump back to the top on every play. */
export async function markCommunityListed(db: D1Database, videoIds: string[]): Promise<void> {
  const ids = [...new Set(videoIds)].slice(0, 100);
  if (!ids.length) return;
  await ensureCommunityListed(db);
  await db
    .prepare(`UPDATE community_tracks SET listed_at = ? WHERE listed_at IS NULL AND video_id IN (${ids.map(() => "?").join(",")})`)
    .bind(now(), ...ids)
    .run();
}

/** Newest-first page of the community catalog: the PUBLIC pool (listed rows) unless `all` (admin). */
export async function listCommunityTracks(db: D1Database, limit: number, opts: { all?: boolean } = {}): Promise<CommunityTrack[]> {
  await ensureCommunityListed(db);
  const r = await db
    .prepare(
      opts.all
        ? "SELECT video_id, title, artist, duration, thumbnail FROM community_tracks ORDER BY cached_at DESC, video_id DESC LIMIT ?"
        : "SELECT video_id, title, artist, duration, thumbnail FROM community_tracks WHERE listed_at IS NOT NULL ORDER BY listed_at DESC, video_id DESC LIMIT ?",
    )
    .bind(Math.max(1, Math.min(limit, 5000)))
    .all<CommunityRow>();
  return (r.results ?? []).map((x) => ({
    videoId: x.video_id,
    title: x.title,
    artist: x.artist ?? "",
    duration: x.duration,
    thumbnail: x.thumbnail,
  }));
}

/** One catalogue row (the upload's own title / channel / length: the identification engine's hints). */
export async function getCommunityTrack(db: D1Database, videoId: string): Promise<CommunityTrack | null> {
  const x = await db
    .prepare("SELECT video_id, title, artist, duration, thumbnail FROM community_tracks WHERE video_id = ?")
    .bind(videoId)
    .first<CommunityRow>();
  return x ? { videoId: x.video_id, title: x.title, artist: x.artist ?? "", duration: x.duration, thumbnail: x.thumbnail } : null;
}

/** Remove a track from the catalog (takedown). Bytes stay in R2 until separately purged. */
export async function deleteCommunityTrack(db: D1Database, videoId: string): Promise<void> {
  await db.prepare("DELETE FROM community_tracks WHERE video_id = ?").bind(videoId).run();
}

/** Total tracks in the community catalog. */
export async function countCommunityTracks(db: D1Database): Promise<number> {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM community_tracks").first<{ n: number }>();
  return r?.n ?? 0;
}
