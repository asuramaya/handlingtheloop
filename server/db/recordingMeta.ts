// Rights-holder facts per recording (migration 0036): who to report a recording's usage to.
import { type D1Database, now } from "./core";
import { onceFor } from "./once";

export interface RecordingMeta {
  isrc: string;
  label: string | null;
  release_title: string | null;
  release_year: number | null;
  artist: string | null;
  title: string | null;
  source: string | null;
}

export async function ensureRecordingMeta(db: D1Database): Promise<void> {
  if (onceFor(db, "ensureRecordingMeta")) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS recording_meta (
        isrc TEXT PRIMARY KEY, label TEXT, release_title TEXT, release_year INTEGER,
        artist TEXT, title TEXT, source TEXT, updated_at INTEGER NOT NULL)`,
    )
    .run();
}

/** Insert or refresh; an empty field never clobbers a known one, and a manual row is never
 *  overwritten by an automatic source. */
export async function upsertRecordingMeta(db: D1Database, m: Partial<RecordingMeta> & { isrc: string; source: string }): Promise<void> {
  await ensureRecordingMeta(db);
  await db
    .prepare(
      `INSERT INTO recording_meta (isrc, label, release_title, release_year, artist, title, source, updated_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(isrc) DO UPDATE SET
         label         = CASE WHEN recording_meta.source = 'manual' AND excluded.source <> 'manual' THEN recording_meta.label ELSE COALESCE(excluded.label, recording_meta.label) END,
         release_title = COALESCE(excluded.release_title, recording_meta.release_title),
         release_year  = COALESCE(excluded.release_year, recording_meta.release_year),
         artist        = COALESCE(excluded.artist, recording_meta.artist),
         title         = COALESCE(excluded.title, recording_meta.title),
         source        = CASE WHEN recording_meta.source = 'manual' THEN 'manual' ELSE excluded.source END,
         updated_at    = excluded.updated_at`,
    )
    .bind(m.isrc, m.label ?? null, m.release_title ?? null, m.release_year ?? null, m.artist ?? null, m.title ?? null, m.source, now())
    .run();
}

/** ISRCs we know of (identified uploads, and anything in the ledger) that have no label yet,
 *  most heard first. */
export async function isrcsMissingLabel(db: D1Database, limit = 20): Promise<string[]> {
  await ensureRecordingMeta(db);
  const r = await db
    .prepare(
      `SELECT k.isrc FROM (
         SELECT isrc, 0 AS heard FROM track_identity WHERE isrc IS NOT NULL
         UNION ALL
         SELECT isrc, SUM(seconds) AS heard FROM usage_events WHERE isrc IS NOT NULL GROUP BY isrc
       ) k
       LEFT JOIN recording_meta m ON m.isrc = k.isrc
       WHERE m.label IS NULL
       GROUP BY k.isrc ORDER BY SUM(k.heard) DESC, k.isrc LIMIT ?`,
    )
    .bind(Math.max(1, Math.min(limit, 200)))
    .all<{ isrc: string }>();
  return (r.results ?? []).map((x) => x.isrc);
}

export async function countLabelCoverage(db: D1Database): Promise<{ isrcs: number; labelled: number }> {
  await ensureRecordingMeta(db);
  const r = await db
    .prepare(
      `SELECT COUNT(DISTINCT ti.isrc) AS isrcs, COUNT(DISTINCT CASE WHEN m.label IS NOT NULL THEN ti.isrc END) AS labelled
       FROM track_identity ti LEFT JOIN recording_meta m ON m.isrc = ti.isrc WHERE ti.isrc IS NOT NULL`,
    )
    .first<{ isrcs: number; labelled: number }>();
  return { isrcs: r?.isrcs ?? 0, labelled: r?.labelled ?? 0 };
}
