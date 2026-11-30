// What in a month's usage looks wrong (the admin Usage tab's anomaly view). The gate
// (admitDeltas) stops the crude forgeries; this surfaces what got past it or nearly did, for a
// human to judge: rejected deltas by reason, listeners claiming implausible hours, and tracks whose
// listening comes mostly from one listener (the shape of a looped fake stream).
import type { D1Database } from "./core";
import { ensureUsageTable, rejectsForPeriod } from "./usage";

/** A listener-day above this is flagged (two decks for most of a day is possible, rarely real). */
export const HEAVY_DAY_SECONDS = 12 * 3600;
/** A track is flagged when one listener supplied more than this share of its heard time... */
export const CONCENTRATION_SHARE = 0.6;
/** ...and it was heard at least this long in total (a niche track with one fan is not fraud). */
export const CONCENTRATION_MIN_SECONDS = 30 * 60;

export interface UsageAnomalies {
  daily: { day: string; seconds: number; plays: number; listeners: number }[];
  rejects: { day: string; reason: string; n: number }[];
  heavyListeners: { listener: string; day: string; seconds: number; tracks: number }[];
  concentrated: { videoId: string; isrc: string | null; title: string | null; seconds: number; topListener: string; topShare: number }[];
}

export async function usageAnomalies(db: D1Database, period: string): Promise<UsageAnomalies> {
  await ensureUsageTable(db);
  const day = "strftime('%Y-%m-%d', ts / 1000, 'unixepoch')";
  const daily = await db
    .prepare(
      `SELECT ${day} AS day, SUM(seconds) AS seconds, COUNT(DISTINCT play_id) AS plays, COUNT(DISTINCT listener) AS listeners
       FROM usage_events WHERE period = ? GROUP BY day ORDER BY day`,
    )
    .bind(period)
    .all<{ day: string; seconds: number; plays: number; listeners: number }>();
  const heavy = await db
    .prepare(
      `SELECT listener, ${day} AS day, SUM(seconds) AS seconds, COUNT(DISTINCT video_id) AS tracks
       FROM usage_events WHERE period = ? GROUP BY listener, day HAVING SUM(seconds) > ?
       ORDER BY seconds DESC, listener, day LIMIT 50`,
    )
    .bind(period, HEAVY_DAY_SECONDS)
    .all<{ listener: string; day: string; seconds: number; tracks: number }>();
  const conc = await db
    .prepare(
      `WITH per AS (
         SELECT video_id, listener, SUM(seconds) AS s FROM usage_events WHERE period = ? GROUP BY video_id, listener
       ), tot AS (
         SELECT video_id, SUM(s) AS total, MAX(s) AS top FROM per GROUP BY video_id
       )
       SELECT t.video_id, t.total AS seconds, t.top * 1.0 / t.total AS share,
              (SELECT listener FROM per p WHERE p.video_id = t.video_id ORDER BY p.s DESC, p.listener LIMIT 1) AS top_listener,
              (SELECT MAX(isrc) FROM usage_events u WHERE u.video_id = t.video_id AND u.period = ?) AS isrc
       FROM tot t WHERE t.total >= ? AND t.top * 1.0 / t.total > ?
       ORDER BY t.total DESC, t.video_id LIMIT 50`,
    )
    .bind(period, period, CONCENTRATION_MIN_SECONDS, CONCENTRATION_SHARE)
    .all<{ video_id: string; seconds: number; share: number; top_listener: string; isrc: string | null }>();
  const titles = new Map<string, string>();
  const ids = (conc.results ?? []).map((r) => r.video_id);
  if (ids.length) {
    try {
      const r = await db
        .prepare(`SELECT video_id, title FROM community_tracks WHERE video_id IN (${ids.map(() => "?").join(",")})`)
        .bind(...ids)
        .all<{ video_id: string; title: string }>();
      for (const x of r.results ?? []) titles.set(x.video_id, x.title);
    } catch {
      /* no catalogue table */
    }
  }
  return {
    daily: (daily.results ?? []).map((r) => ({ ...r, seconds: Math.round(r.seconds) })),
    rejects: await rejectsForPeriod(db, period),
    heavyListeners: (heavy.results ?? []).map((r) => ({ ...r, seconds: Math.round(r.seconds) })),
    concentrated: (conc.results ?? []).map((r) => ({
      videoId: r.video_id,
      isrc: r.isrc,
      title: titles.get(r.video_id) ?? null,
      seconds: Math.round(r.seconds),
      topListener: r.top_listener,
      topShare: Math.round(r.share * 1000) / 1000,
    })),
  };
}
