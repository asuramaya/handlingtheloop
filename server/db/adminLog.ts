// Admin action log — every privileged change made from admin.handlingtheloop.com, who made it, to
// what, and with which parameters (migration 0032). Takedowns had their own log; bans, account
// deletions, report resolutions, identity edits, month closes and purges left no trace at all.
// Append-only: there is no route that edits or deletes a row.
import { type D1Database, now } from "./core";
import { onceFor } from "./once";

export interface AdminAction {
  id: number;
  ts: number;
  by_email: string;
  action: string;
  target: string | null;
  detail: string | null; // JSON
}

export async function ensureAdminLog(db: D1Database): Promise<void> {
  if (onceFor(db, "ensureAdminLog")) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS admin_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, by_email TEXT NOT NULL,
        action TEXT NOT NULL, target TEXT, detail TEXT)`,
    )
    .run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_admin_actions_ts ON admin_actions(ts DESC)").run();
}

/** Record one admin action. Never throws: an audit write failing must not undo the action's
 *  effect half-way, so it is logged to the console instead. */
export async function logAdminAction(
  db: D1Database,
  byEmail: string,
  action: string,
  target: string | null,
  detail?: Record<string, unknown>,
): Promise<void> {
  try {
    await ensureAdminLog(db);
    await db
      .prepare("INSERT INTO admin_actions (ts, by_email, action, target, detail) VALUES (?,?,?,?,?)")
      .bind(now(), byEmail, action, target, detail ? JSON.stringify(detail).slice(0, 4000) : null)
      .run();
  } catch (e) {
    console.error("[htl-admin] audit write failed", action, target, e);
  }
}

/** Newest first; `before` = an id to page back from. `action` filters by action name. */
export async function listAdminActions(
  db: D1Database,
  o: { limit?: number; before?: number | null; action?: string | null } = {},
): Promise<AdminAction[]> {
  await ensureAdminLog(db);
  const limit = Math.max(1, Math.min(o.limit ?? 200, 500));
  const where: string[] = [];
  const binds: unknown[] = [];
  if (o.before) {
    where.push("id < ?");
    binds.push(o.before);
  }
  if (o.action) {
    where.push("action = ?");
    binds.push(o.action);
  }
  const r = await db
    .prepare(
      `SELECT id, ts, by_email, action, target, detail FROM admin_actions
       ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`,
    )
    .bind(...binds, limit)
    .all<AdminAction>();
  return r.results ?? [];
}
