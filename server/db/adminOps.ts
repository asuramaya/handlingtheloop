// Admin operations queries: the room directory, recorded sets, account search and detail, the
// health dashboard, and ledger retention. Read-mostly; every write is a single, audited action in
// server/adminOps.ts.
import type { D1Database } from "./core";
import { onceFor } from "./once";
import { now } from "./core";
import { type BugHealth, bugHealth } from "./bugReports";

async function all<T>(db: D1Database, sql: string, ...binds: unknown[]): Promise<T[]> {
  try {
    const r = await db.prepare(sql).bind(...binds).all<T>();
    return r.results ?? [];
  } catch {
    return [];
  }
}
async function one<T>(db: D1Database, sql: string, ...binds: unknown[]): Promise<T | null> {
  try {
    return await db.prepare(sql).bind(...binds).first<T>();
  } catch {
    return null;
  }
}

// --- rooms -----------------------------------------------------------------------------------------

export interface AdminRoom {
  host_id: string;
  handle: string | null;
  title: string | null;
  genre: string | null;
  live: number;
  listeners: number;
  np_title: string | null;
  np_artist: string | null;
  started_at: number | null;
  last_seen: number;
}

export function adminRooms(db: D1Database, limit = 200): Promise<AdminRoom[]> {
  return all<AdminRoom>(
    db,
    `SELECT r.host_id, u.handle, r.title, r.genre, r.live, r.listeners, r.np_title, r.np_artist, r.started_at, r.last_seen
     FROM rooms r LEFT JOIN users u ON u.id = r.host_id ORDER BY r.last_seen DESC, r.host_id LIMIT ?`,
    Math.max(1, Math.min(limit, 500)),
  );
}

// --- sets ------------------------------------------------------------------------------------------

export interface AdminSet {
  id: string;
  host_id: string;
  handle: string | null;
  title: string | null;
  status: string;
  duration: number;
  tracks: number;
  tracklist: string | null;
  created_at: number;
  published_at: number | null;
}

export function adminSets(db: D1Database, status: "published" | "draft" | null, limit = 200): Promise<AdminSet[]> {
  const where = status ? "WHERE s.status = ?" : "";
  const binds: unknown[] = status ? [status] : [];
  return all<AdminSet>(
    db,
    `SELECT s.id, s.host_id, u.handle, s.title, s.status, s.duration, s.tracks, s.tracklist, s.created_at, s.published_at
     FROM sets s LEFT JOIN users u ON u.id = s.host_id ${where} ORDER BY s.created_at DESC, s.id LIMIT ?`,
    ...binds,
    Math.max(1, Math.min(limit, 500)),
  );
}

/** Take a published set off public surfaces (back to the host's drafts). Not a deletion. */
export async function unpublishSet(db: D1Database, id: string): Promise<boolean> {
  const r = await db.prepare("UPDATE sets SET status = 'draft', published_at = NULL WHERE id = ? AND status = 'published'").bind(id).run();
  return (r.meta?.changes ?? 0) > 0;
}

// --- accounts --------------------------------------------------------------------------------------

export interface AdminAccount {
  id: string;
  email: string | null;
  name: string | null;
  handle: string | null;
  status: string | null;
  created_at: number;
  last_login: number;
  providers: string;
}

/** Search by email, name or handle; paged by last login (then id, so the order is total). */
export function searchAccounts(db: D1Database, q: string, limit = 100, offset = 0): Promise<AdminAccount[]> {
  const like = `%${q.toLowerCase().replace(/[%_]/g, "")}%`;
  return all<AdminAccount>(
    db,
    `SELECT u.id, u.email, u.name, u.handle, u.status, u.created_at, u.last_login,
            COALESCE((SELECT GROUP_CONCAT(c.provider) FROM connections c WHERE c.user_id = u.id), '') AS providers
     FROM users u
     WHERE ? = '' OR lower(COALESCE(u.email,'') || ' ' || COALESCE(u.name,'') || ' ' || COALESCE(u.handle,'') || ' ' || u.id) LIKE ?
     ORDER BY u.last_login DESC, u.id LIMIT ? OFFSET ?`,
    q.trim(),
    like,
    Math.max(1, Math.min(limit, 500)),
    Math.max(0, offset),
  );
}

export interface AccountDetail {
  account: AdminAccount | null;
  sets: AdminSet[];
  room: AdminRoom | null;
  reportsAgainst: { id: number; kind: string; reason: string | null; ts: number; resolved: number }[];
  reportsFiled: number;
  listening: { period: string; seconds: number; plays: number };
  hosting: { period: string; seconds: number; plays: number; removedRecordings: number };
  adminActions: { ts: number; action: string; by_email: string; detail: string | null }[];
}

export async function accountDetail(db: D1Database, id: string): Promise<AccountDetail> {
  const period = new Date().toISOString().slice(0, 7);
  const account =
    (await one<AdminAccount>(
      db,
      `SELECT u.id, u.email, u.name, u.handle, u.status, u.created_at, u.last_login,
              COALESCE((SELECT GROUP_CONCAT(c.provider) FROM connections c WHERE c.user_id = u.id), '') AS providers
       FROM users u WHERE u.id = ?`,
      id,
    )) ?? null;
  const handle = account?.handle?.toLowerCase() ?? null;
  const sets = await all<AdminSet>(
    db,
    `SELECT s.id, s.host_id, NULL AS handle, s.title, s.status, s.duration, s.tracks, s.tracklist, s.created_at, s.published_at
     FROM sets s WHERE s.host_id = ? ORDER BY s.created_at DESC, s.id LIMIT 50`,
    id,
  );
  const room = await one<AdminRoom>(db, "SELECT host_id, NULL AS handle, title, genre, live, listeners, np_title, np_artist, started_at, last_seen FROM rooms WHERE host_id = ?", id);
  const reportsAgainst = handle
    ? await all<{ id: number; kind: string; reason: string | null; ts: number; resolved: number }>(
        db,
        "SELECT id, kind, reason, ts, resolved FROM reports WHERE lower(room) = ? ORDER BY ts DESC, id DESC LIMIT 50",
        handle,
      )
    : [];
  const filed = await one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM reports WHERE reporter = ?", id);
  const listening = await one<{ s: number; p: number }>(
    db,
    "SELECT COALESCE(SUM(seconds),0) AS s, COUNT(DISTINCT play_id) AS p FROM usage_events WHERE listener = ? AND period = ?",
    id,
    period,
  );
  const hosting = handle
    ? await one<{ s: number; p: number; removed: number }>(
        db,
        `SELECT COALESCE(SUM(u.seconds),0) AS s, COUNT(DISTINCT u.play_id) AS p,
                COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM takedowns t WHERE t.lifted_at IS NULL
                  AND (t.video_id = u.video_id OR (t.isrc IS NOT NULL AND t.isrc = u.isrc))) THEN COALESCE(u.isrc, u.video_id) END) AS removed
         FROM usage_events u WHERE u.role = 'host' AND u.room = ? AND u.period = ?`,
        handle,
        period,
      )
    : null;
  const adminActions = await all<{ ts: number; action: string; by_email: string; detail: string | null }>(
    db,
    "SELECT ts, action, by_email, detail FROM admin_actions WHERE target = ? ORDER BY id DESC LIMIT 50",
    id,
  );
  return {
    account,
    sets,
    room,
    reportsAgainst,
    reportsFiled: filed?.n ?? 0,
    listening: { period, seconds: Math.round(listening?.s ?? 0), plays: listening?.p ?? 0 },
    hosting: { period, seconds: Math.round(hosting?.s ?? 0), plays: hosting?.p ?? 0, removedRecordings: hosting?.removed ?? 0 },
    adminActions,
  };
}

// --- health ----------------------------------------------------------------------------------------

export interface Health {
  days: { day: string; plays: number; seconds: number; listeners: number; newTracks: number; rejects: number }[];
  liveRooms: number;
  openReports: number;
  openNotices: number;
  catalogue: { tracks: number; identified: number; review: number; labelled: number };
  ledger: { rows: number; oldestPeriod: string | null };
  /** Bug reports, crash logs and join-health failures: what needs a look today (Bugs tab). */
  bugs: BugHealth;
}

export async function healthSnapshot(db: D1Database, days = 30): Promise<Health> {
  const since = now() - days * 86_400_000;
  const day = "strftime('%Y-%m-%d', ts / 1000, 'unixepoch')";
  const usage = await all<{ day: string; plays: number; seconds: number; listeners: number }>(
    db,
    `SELECT ${day} AS day, COUNT(DISTINCT play_id) AS plays, SUM(seconds) AS seconds, COUNT(DISTINCT listener) AS listeners
     FROM usage_events WHERE ts >= ? GROUP BY day`,
    since,
  );
  const cached = await all<{ day: string; n: number }>(
    db,
    "SELECT strftime('%Y-%m-%d', cached_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM community_tracks WHERE cached_at >= ? GROUP BY day",
    since,
  );
  const rejects = await all<{ day: string; n: number }>(db, "SELECT day, SUM(n) AS n FROM usage_rejects WHERE day >= ? GROUP BY day", new Date(since).toISOString().slice(0, 10));
  const map = new Map<string, Health["days"][number]>();
  for (let t = since; t <= now(); t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    map.set(d, { day: d, plays: 0, seconds: 0, listeners: 0, newTracks: 0, rejects: 0 });
  }
  for (const u of usage) if (map.has(u.day)) Object.assign(map.get(u.day)!, { plays: u.plays, seconds: Math.round(u.seconds), listeners: u.listeners });
  for (const c of cached) if (map.has(c.day)) map.get(c.day)!.newTracks = c.n;
  for (const r of rejects) if (map.has(r.day)) map.get(r.day)!.rejects = r.n;
  const live = await one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM rooms WHERE live = 1 AND last_seen >= ?", now() - 90_000);
  const reports = await one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM reports WHERE resolved = 0");
  const notices = await one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM rights_notices WHERE status IN ('open', 'countered')");
  const cat = await one<{ tracks: number; identified: number; review: number }>(
    db,
    `SELECT COUNT(*) AS tracks, SUM(CASE WHEN ti.isrc IS NOT NULL THEN 1 ELSE 0 END) AS identified,
            SUM(CASE WHEN ti.source = 'review' THEN 1 ELSE 0 END) AS review
     FROM community_tracks ct LEFT JOIN track_identity ti ON ti.video_id = ct.video_id`,
  );
  const labelled = await one<{ n: number }>(
    db,
    "SELECT COUNT(DISTINCT ti.isrc) AS n FROM track_identity ti JOIN recording_meta m ON m.isrc = ti.isrc WHERE m.label IS NOT NULL",
  );
  const ledger = await one<{ rows: number; oldest: string | null }>(db, "SELECT COUNT(*) AS rows, MIN(period) AS oldest FROM usage_events");
  return {
    days: [...map.values()],
    liveRooms: live?.n ?? 0,
    openReports: reports?.n ?? 0,
    openNotices: notices?.n ?? 0,
    catalogue: { tracks: cat?.tracks ?? 0, identified: cat?.identified ?? 0, review: cat?.review ?? 0, labelled: labelled?.n ?? 0 },
    ledger: { rows: ledger?.rows ?? 0, oldestPeriod: ledger?.oldest ?? null },
    bugs: await bugHealth(db),
  };
}

// --- retention -------------------------------------------------------------------------------------

export async function ensureUsageMonthly(db: D1Database): Promise<void> {
  if (onceFor(db, "ensureUsageMonthly")) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS usage_monthly (
        period TEXT NOT NULL, video_id TEXT NOT NULL, isrc TEXT, country TEXT NOT NULL, role TEXT NOT NULL,
        plays INTEGER NOT NULL, short_plays INTEGER NOT NULL, seconds REAL NOT NULL, listeners INTEGER NOT NULL,
        PRIMARY KEY (period, video_id, country, role))`,
    )
    .run();
}

/** Roll a closed month's raw ledger rows into monthly totals (per upload × territory × capacity),
 *  then delete the raw rows. The closed report already holds the month's numbers of record; what
 *  this gives up is per-play detail (anomaly review, re-deriving the report from scratch). */
export async function compactPeriod(db: D1Database, period: string, playThreshold: number): Promise<{ rolledUp: number; deleted: number }> {
  await ensureUsageMonthly(db);
  await db
    .prepare(
      `INSERT OR REPLACE INTO usage_monthly (period, video_id, isrc, country, role, plays, short_plays, seconds, listeners)
       SELECT ?, video_id, MAX(isrc), country, role,
              SUM(CASE WHEN s >= ? THEN 1 ELSE 0 END), SUM(CASE WHEN s < ? THEN 1 ELSE 0 END), SUM(s), COUNT(DISTINCT listener)
       FROM (
         SELECT play_id, MIN(video_id) AS video_id, MAX(isrc) AS isrc, COALESCE(MIN(country), 'ZZ') AS country, MIN(role) AS role,
                MIN(listener) AS listener, SUM(seconds) AS s
         FROM usage_events WHERE period = ? GROUP BY play_id
       ) GROUP BY video_id, country, role`,
    )
    .bind(period, playThreshold, playThreshold, period)
    .run();
  const rolled = await one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM usage_monthly WHERE period = ?", period);
  const del = await db.prepare("DELETE FROM usage_events WHERE period = ?").bind(period).run();
  return { rolledUp: rolled?.n ?? 0, deleted: del.meta?.changes ?? 0 };
}
