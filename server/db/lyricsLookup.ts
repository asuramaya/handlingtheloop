// The worker's per-video LRCLIB answer (migration 0041). See server/lyricsLookup.ts for the route.
import { type D1Database, now } from "./core";
import { onceFor } from "./once";

export type LookupStatus = "synced" | "plain" | "instrumental" | "miss";
export const LOOKUP_STATUSES: readonly LookupStatus[] = ["synced", "plain", "instrumental", "miss"];

export interface LookupRow {
  video_id: string;
  status: LookupStatus;
  artist: string | null;
  title: string | null;
  duration: number | null;
  synced: string | null;
  plain: string | null;
  checked_at: number;
}

export async function ensureLyricsLookup(db: D1Database): Promise<void> {
  if (onceFor(db, "ensureLyricsLookup")) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS lyrics_lookup (
        video_id TEXT PRIMARY KEY, status TEXT NOT NULL, artist TEXT, title TEXT, duration INTEGER,
        synced TEXT, plain TEXT, checked_at INTEGER NOT NULL)`,
    )
    .run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_lyrics_lookup_status ON lyrics_lookup(status, checked_at)").run();
}

export async function getLookup(db: D1Database, videoId: string): Promise<LookupRow | null> {
  await ensureLyricsLookup(db);
  return db.prepare("SELECT * FROM lyrics_lookup WHERE video_id = ?").bind(videoId).first<LookupRow>();
}

export async function putLookup(
  db: D1Database,
  r: { videoId: string; status: LookupStatus; artist: string | null; title: string | null; duration: number | null; synced: string | null; plain: string | null; at?: number },
): Promise<void> {
  await ensureLyricsLookup(db);
  await db
    .prepare(
      `INSERT INTO lyrics_lookup (video_id, status, artist, title, duration, synced, plain, checked_at) VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(video_id) DO UPDATE SET status = excluded.status, artist = excluded.artist, title = excluded.title,
         duration = excluded.duration, synced = excluded.synced, plain = excluded.plain, checked_at = excluded.checked_at`,
    )
    .bind(r.videoId, r.status, r.artist, r.title, r.duration, r.synced, r.plain, r.at ?? now())
    .run();
}

/** Counts per status — the backfill's and the admin's view of supply. */
export async function lookupCounts(db: D1Database): Promise<Record<LookupStatus, number>> {
  await ensureLyricsLookup(db);
  const r = await db.prepare("SELECT status, COUNT(*) AS n FROM lyrics_lookup GROUP BY status").all<{ status: LookupStatus; n: number }>();
  const out = { synced: 0, plain: 0, instrumental: 0, miss: 0 } as Record<LookupStatus, number>;
  for (const x of r.results ?? []) if (x.status in out) out[x.status] = x.n;
  return out;
}
