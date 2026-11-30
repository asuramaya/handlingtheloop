// Rights notices (migration 0037): the record behind each takedown, its counter-notice, and the
// restore that lifts it. Also the repeat-offender view: who keeps playing removed recordings.
import { type D1Database, now } from "./core";
import { onceFor } from "./once";

export const NOTICE_STATUSES = ["open", "actioned", "countered", "restored", "rejected"] as const;
export type NoticeStatus = (typeof NOTICE_STATUSES)[number];
/** US DMCA 512(g): restore no sooner than 10 and no later than 14 business days after a counter-
 *  notice unless the claimant sues. Recorded as the outer bound in calendar days, for a human. */
export const RESTORE_AFTER_MS = 14 * 86_400_000;

export interface Notice {
  id: number;
  received_at: number;
  claimant: string;
  contact: string | null;
  work: string;
  isrc: string | null;
  video_ids: string | null;
  url: string | null;
  status: NoticeStatus;
  actioned_at: number | null;
  counter_at: number | null;
  counter_contact: string | null;
  counter_text: string | null;
  restore_after: number | null;
  restored_at: number | null;
  notes: string | null;
  by_email: string;
}

export async function ensureNotices(db: D1Database): Promise<void> {
  if (onceFor(db, "ensureNotices")) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS rights_notices (
        id INTEGER PRIMARY KEY AUTOINCREMENT, received_at INTEGER NOT NULL, claimant TEXT NOT NULL, contact TEXT,
        work TEXT NOT NULL, isrc TEXT, video_ids TEXT, url TEXT, status TEXT NOT NULL DEFAULT 'open',
        actioned_at INTEGER, counter_at INTEGER, counter_contact TEXT, counter_text TEXT, restore_after INTEGER,
        restored_at INTEGER, notes TEXT, by_email TEXT NOT NULL)`,
    )
    .run();
  for (const col of ["notice_id INTEGER", "lifted_at INTEGER", "isrc TEXT"]) {
    try {
      await db.prepare(`ALTER TABLE takedowns ADD COLUMN ${col}`).run();
    } catch {
      /* exists */
    }
  }
}

export async function createNotice(
  db: D1Database,
  n: { claimant: string; contact: string | null; work: string; isrc: string | null; videoIds: string[]; url: string | null; notes: string | null; byEmail: string },
): Promise<number> {
  await ensureNotices(db);
  const r = await db
    .prepare(
      `INSERT INTO rights_notices (received_at, claimant, contact, work, isrc, video_ids, url, notes, by_email)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .bind(now(), n.claimant, n.contact, n.work, n.isrc, JSON.stringify(n.videoIds), n.url, n.notes, n.byEmail)
    .run();
  return Number(r.meta?.last_row_id);
}

export async function getNotice(db: D1Database, id: number): Promise<Notice | null> {
  await ensureNotices(db);
  return db.prepare("SELECT * FROM rights_notices WHERE id = ?").bind(id).first<Notice>();
}

export async function listNotices(db: D1Database, status?: NoticeStatus | null, limit = 200): Promise<Notice[]> {
  await ensureNotices(db);
  const r = status
    ? await db.prepare("SELECT * FROM rights_notices WHERE status = ? ORDER BY id DESC LIMIT ?").bind(status, limit).all<Notice>()
    : await db.prepare("SELECT * FROM rights_notices ORDER BY id DESC LIMIT ?").bind(limit).all<Notice>();
  return r.results ?? [];
}

export async function setNoticeStatus(db: D1Database, id: number, status: NoticeStatus, extra: Partial<Notice> = {}): Promise<void> {
  const sets = ["status = ?"];
  const binds: unknown[] = [status];
  for (const [k, v] of Object.entries(extra)) {
    if (!/^[a-z_]+$/.test(k)) continue;
    sets.push(`${k} = ?`);
    binds.push(v);
  }
  await db.prepare(`UPDATE rights_notices SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, id).run();
}

/** Tie takedown rows to the notice that caused them. */
export async function linkTakedowns(db: D1Database, noticeId: number, since: number): Promise<void> {
  await db.prepare("UPDATE takedowns SET notice_id = ? WHERE notice_id IS NULL AND ts >= ?").bind(noticeId, since).run();
}

/** Lift a notice's takedowns: stay-down stops applying to them (the rows stay, as history). */
export async function liftTakedowns(db: D1Database, noticeId: number): Promise<number> {
  const r = await db.prepare("UPDATE takedowns SET lifted_at = ? WHERE notice_id = ? AND lifted_at IS NULL").bind(now(), noticeId).run();
  return r.meta?.changes ?? 0;
}

export interface Offender {
  host: string; // room handle the sessions ran under
  removedRecordings: number;
  plays: number;
  seconds: number;
  lastHeard: number;
}

/** Hosts whose sessions played recordings that are (still) taken down, worst first. The ledger is
 *  the evidence: a host's own deck plays are role 'host', keyed by the room handle. */
export async function repeatOffenders(db: D1Database, limit = 50): Promise<Offender[]> {
  try {
    const r = await db
      .prepare(
        `SELECT u.room AS host, COUNT(DISTINCT COALESCE(u.isrc, u.video_id)) AS removed, COUNT(DISTINCT u.play_id) AS plays,
                SUM(u.seconds) AS seconds, MAX(u.ts) AS last
         FROM usage_events u
         WHERE u.role = 'host' AND u.room IS NOT NULL AND EXISTS (
           SELECT 1 FROM takedowns t WHERE t.lifted_at IS NULL
             AND (t.video_id = u.video_id OR (t.isrc IS NOT NULL AND t.isrc = u.isrc)))
         GROUP BY u.room ORDER BY removed DESC, plays DESC, u.room LIMIT ?`,
      )
      .bind(limit)
      .all<{ host: string; removed: number; plays: number; seconds: number; last: number }>();
    return (r.results ?? []).map((x) => ({ host: x.host, removedRecordings: x.removed, plays: x.plays, seconds: Math.round(x.seconds), lastHeard: x.last }));
  } catch {
    return [];
  }
}
