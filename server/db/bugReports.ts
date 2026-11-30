// Bug reports, crash logs and join-health reports (migrations 0025 + 0039). The public worker writes
// them (worker/routes/report.ts); only the Access-gated admin worker reads them (server/adminBugs.ts).
//
// Three kinds share one table because they answer one question — "what went wrong, on which build,
// on what device" — and the admin reads them side by side:
//   user        the user pressed Send in Settings ▸ Debug
//   crash       the client caught an uncaught error / rejection / dead worklet / tab crash itself
//   join-health a guest's join did not converge (no snapshot / track not loaded / not playing)
import { type D1Database, now } from "./core";
import { onceFor } from "./once";
import { decodeKeyset, encodeKeyset } from "./cursor";

export const BUG_KINDS = ["user", "crash", "join-health"] as const;
export type BugKind = (typeof BUG_KINDS)[number];
export const isBugKind = (v: unknown): v is BugKind => typeof v === "string" && (BUG_KINDS as readonly string[]).includes(v);

/** Automatic reports (crash / join-health) are capped server-side as well as on the device: one
 *  signature stores at most this many rows a day (a crash that hits every device is one bug; the
 *  50th copy says nothing the 5th did not), and all automatic kinds together at most AUTO_DAY_CAP. */
export const SIGNATURE_DAY_CAP = 50;
export const AUTO_DAY_CAP = 2000;
const DAY = 86_400_000;

export async function ensureBugReports(db: D1Database): Promise<void> {
  if (onceFor(db, "ensureBugReports")) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS bug_reports (
        id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, account_id TEXT, version TEXT NOT NULL, platform TEXT NOT NULL,
        description TEXT, snapshot TEXT NOT NULL, events TEXT, stem_trace TEXT, url TEXT, resolved INTEGER NOT NULL DEFAULT 0)`,
    )
    .run();
  for (const col of ["kind TEXT NOT NULL DEFAULT 'user'", "signature TEXT", "resolved_at INTEGER", "resolved_by TEXT", "resolve_note TEXT"]) {
    try {
      await db.prepare(`ALTER TABLE bug_reports ADD COLUMN ${col}`).run();
    } catch {
      /* exists */
    }
  }
  for (const ix of [
    "CREATE INDEX IF NOT EXISTS idx_bug_reports_created ON bug_reports (created_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_bug_reports_kind ON bug_reports (kind, created_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_bug_reports_signature ON bug_reports (signature, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_bug_reports_version ON bug_reports (version, created_at)",
  ]) {
    await db.prepare(ix).run();
  }
}

export interface NewBugReport {
  id: string;
  kind: BugKind;
  signature: string | null;
  accountId: string | null;
  version: string;
  platform: string;
  description: string;
  snapshot: string;
  events: string;
  stemTrace: string | null;
  url: string;
}

/** Store one report. Automatic kinds are dropped (not an error: the device did its job) once their
 *  signature or the day's automatic total is at its cap. */
export async function insertBugReport(db: D1Database, r: NewBugReport): Promise<{ stored: boolean; reason?: string }> {
  await ensureBugReports(db);
  if (r.kind !== "user") {
    const since = now() - DAY;
    if (r.signature) {
      const same = await db
        .prepare("SELECT COUNT(*) AS n FROM bug_reports WHERE signature = ? AND created_at >= ?")
        .bind(r.signature, since)
        .first<{ n: number }>();
      if ((same?.n ?? 0) >= SIGNATURE_DAY_CAP) return { stored: false, reason: "signature cap" };
    }
    const auto = await db
      .prepare("SELECT COUNT(*) AS n FROM bug_reports WHERE kind IN ('crash', 'join-health') AND created_at >= ?")
      .bind(since)
      .first<{ n: number }>();
    if ((auto?.n ?? 0) >= AUTO_DAY_CAP) return { stored: false, reason: "daily cap" };
  }
  await db
    .prepare(
      `INSERT OR IGNORE INTO bug_reports
         (id, created_at, account_id, version, platform, description, snapshot, events, stem_trace, url, kind, signature)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(r.id, now(), r.accountId, r.version, r.platform, r.description, r.snapshot, r.events, r.stemTrace, r.url, r.kind, r.signature)
    .run();
  return { stored: true };
}

export interface BugFilter {
  state?: "open" | "resolved" | "all";
  kind?: BugKind | null;
  version?: string | null;
  platform?: "mobile" | "desktop" | null;
  account?: "with" | "without" | null;
  signature?: string | null;
}

export interface BugSummary {
  id: string;
  created_at: number;
  kind: BugKind;
  version: string;
  signature: string | null;
  account_id: string | null;
  handle: string | null;
  mobile: number | null;
  ua: string | null;
  description: string | null;
  url: string | null;
  resolved: number;
  resolved_at: number | null;
  resolved_by: string | null;
  resolve_note: string | null;
}

/** Newest first, keyset-paged on (created_at, id). `cursor` is the `next` of the previous page. */
export async function listBugReports(
  db: D1Database,
  f: BugFilter,
  limit = 100,
  cursor?: string | null,
): Promise<{ reports: BugSummary[]; next: string | null }> {
  await ensureBugReports(db);
  const where: string[] = [];
  const binds: unknown[] = [];
  if (f.state === "open") where.push("b.resolved = 0");
  if (f.state === "resolved") where.push("b.resolved = 1");
  if (f.kind) (where.push("b.kind = ?"), binds.push(f.kind));
  if (f.version) (where.push("b.version = ?"), binds.push(f.version));
  if (f.signature) (where.push("b.signature = ?"), binds.push(f.signature));
  if (f.platform === "mobile") where.push("json_extract(b.platform, '$.mobile') = 1");
  if (f.platform === "desktop") where.push("COALESCE(json_extract(b.platform, '$.mobile'), 0) = 0");
  if (f.account === "with") where.push("b.account_id IS NOT NULL");
  if (f.account === "without") where.push("b.account_id IS NULL");
  const k = decodeKeyset(cursor);
  if (k) (where.push("(b.created_at < ? OR (b.created_at = ? AND b.id < ?))"), binds.push(k.sortKey, k.sortKey, k.id));
  const n = Math.max(1, Math.min(limit, 200));
  const r = await db
    .prepare(
      `SELECT b.id, b.created_at, b.kind, b.version, b.signature, b.account_id, u.handle,
              json_extract(b.platform, '$.mobile') AS mobile, substr(json_extract(b.platform, '$.ua'), 1, 160) AS ua,
              substr(b.description, 1, 300) AS description, b.url, b.resolved, b.resolved_at, b.resolved_by, b.resolve_note
       FROM bug_reports b LEFT JOIN users u ON u.id = b.account_id
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY b.created_at DESC, b.id DESC LIMIT ?`,
    )
    .bind(...binds, n + 1)
    .all<BugSummary>();
  const rows = r.results ?? [];
  const more = rows.length > n;
  const page = more ? rows.slice(0, n) : rows;
  const last = page[page.length - 1];
  return { reports: page, next: more && last ? encodeKeyset(last.created_at, last.id) : null };
}

export interface BugReport extends Omit<BugSummary, "mobile" | "ua" | "handle"> {
  platform: string;
  snapshot: string;
  events: string | null;
  stem_trace: string | null;
  handle: string | null;
  email: string | null;
}

export async function getBugReport(db: D1Database, id: string): Promise<BugReport | null> {
  await ensureBugReports(db);
  return db
    .prepare("SELECT b.*, u.handle, u.email FROM bug_reports b LEFT JOIN users u ON u.id = b.account_id WHERE b.id = ?")
    .bind(id)
    .first<BugReport>();
}

/** Resolve or reopen one report, with who and why. True if it changed. */
export async function setBugResolved(db: D1Database, id: string, resolved: boolean, by: string, note: string | null): Promise<boolean> {
  await ensureBugReports(db);
  const r = resolved
    ? await db
        .prepare("UPDATE bug_reports SET resolved = 1, resolved_at = ?, resolved_by = ?, resolve_note = ? WHERE id = ? AND resolved = 0")
        .bind(now(), by, note, id)
        .run()
    : await db
        .prepare("UPDATE bug_reports SET resolved = 0, resolved_at = NULL, resolved_by = ?, resolve_note = ? WHERE id = ? AND resolved = 1")
        .bind(by, note, id)
        .run();
  return (r.meta?.changes ?? 0) > 0;
}

/** Resolve every open report of one crash signature (the fix shipped). Returns how many. */
export async function resolveSignature(db: D1Database, signature: string, by: string, note: string | null): Promise<number> {
  await ensureBugReports(db);
  const r = await db
    .prepare("UPDATE bug_reports SET resolved = 1, resolved_at = ?, resolved_by = ?, resolve_note = ? WHERE signature = ? AND resolved = 0")
    .bind(now(), by, note, signature)
    .run();
  return r.meta?.changes ?? 0;
}

export interface CrashGroup {
  signature: string;
  n: number;
  open: number;
  first: number;
  last: number;
  builds: number;
  versions: string;
  sample: string | null;
  sample_id: string | null;
}

/** Crashes grouped by signature: how often, first and last seen (over all time), which builds.
 *  Only signatures seen within `days` are listed, most recent first. */
export async function crashGroups(db: D1Database, days = 30, limit = 100): Promise<CrashGroup[]> {
  await ensureBugReports(db);
  const r = await db
    .prepare(
      `SELECT b.signature, COUNT(*) AS n, SUM(CASE WHEN b.resolved = 0 THEN 1 ELSE 0 END) AS open,
              MIN(b.created_at) AS first, MAX(b.created_at) AS last, COUNT(DISTINCT b.version) AS builds,
              GROUP_CONCAT(DISTINCT b.version) AS versions,
              (SELECT substr(s.description, 1, 300) FROM bug_reports s WHERE s.signature = b.signature ORDER BY s.created_at DESC, s.id DESC LIMIT 1) AS sample,
              (SELECT s.id FROM bug_reports s WHERE s.signature = b.signature ORDER BY s.created_at DESC, s.id DESC LIMIT 1) AS sample_id
       FROM bug_reports b WHERE b.kind = 'crash' AND b.signature IS NOT NULL
       GROUP BY b.signature HAVING MAX(b.created_at) >= ?
       ORDER BY last DESC, b.signature LIMIT ?`,
    )
    .bind(now() - days * DAY, Math.max(1, Math.min(limit, 500)))
    .all<CrashGroup>();
  return r.results ?? [];
}

export interface BuildGroup {
  version: string;
  n: number;
  user: number;
  crash: number;
  join_health: number;
  open: number;
  first: number;
  last: number;
}

/** Reports per build SHA within `days`, newest build first: a bad deploy reads as a row whose count
 *  jumps against the builds around it. Plus per-day counts by kind for the sparkline. */
export async function buildGroups(db: D1Database, days = 14): Promise<{ builds: BuildGroup[]; daily: { day: string; kind: string; n: number }[] }> {
  await ensureBugReports(db);
  const since = now() - days * DAY;
  const b = await db
    .prepare(
      `SELECT version, COUNT(*) AS n, SUM(CASE WHEN kind = 'user' THEN 1 ELSE 0 END) AS user,
              SUM(CASE WHEN kind = 'crash' THEN 1 ELSE 0 END) AS crash, SUM(CASE WHEN kind = 'join-health' THEN 1 ELSE 0 END) AS join_health,
              SUM(CASE WHEN resolved = 0 THEN 1 ELSE 0 END) AS open, MIN(created_at) AS first, MAX(created_at) AS last
       FROM bug_reports WHERE created_at >= ? GROUP BY version ORDER BY first DESC, version LIMIT 40`,
    )
    .bind(since)
    .all<BuildGroup>();
  const d = await db
    .prepare(
      `SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day, kind, COUNT(*) AS n
       FROM bug_reports WHERE created_at >= ? GROUP BY day, kind`,
    )
    .bind(since)
    .all<{ day: string; kind: string; n: number }>();
  return { builds: b.results ?? [], daily: d.results ?? [] };
}

export interface BugHealth {
  open: number;
  openByKind: Record<BugKind, number>;
  users24h: number;
  crashes24h: number;
  newCrashSignatures24h: number;
  joinHealth24h: number;
}

/** The Health tab's line: what needs a look today. */
export async function bugHealth(db: D1Database): Promise<BugHealth> {
  const out: BugHealth = { open: 0, openByKind: { user: 0, crash: 0, "join-health": 0 }, users24h: 0, crashes24h: 0, newCrashSignatures24h: 0, joinHealth24h: 0 };
  try {
    await ensureBugReports(db);
    const since = now() - DAY;
    const open = await db.prepare("SELECT kind, COUNT(*) AS n FROM bug_reports WHERE resolved = 0 GROUP BY kind").all<{ kind: string; n: number }>();
    for (const r of open.results ?? []) {
      if (isBugKind(r.kind)) out.openByKind[r.kind] = r.n;
      out.open += r.n;
    }
    const day = await db
      .prepare("SELECT kind, COUNT(*) AS n FROM bug_reports WHERE created_at >= ? GROUP BY kind")
      .bind(since)
      .all<{ kind: string; n: number }>();
    for (const r of day.results ?? []) {
      if (r.kind === "user") out.users24h = r.n;
      if (r.kind === "crash") out.crashes24h = r.n;
      if (r.kind === "join-health") out.joinHealth24h = r.n;
    }
    const fresh = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM (SELECT signature FROM bug_reports WHERE kind = 'crash' AND signature IS NOT NULL
         GROUP BY signature HAVING MIN(created_at) >= ?)`,
      )
      .bind(since)
      .first<{ n: number }>();
    out.newCrashSignatures24h = fresh?.n ?? 0;
  } catch {
    /* no table yet: all zero */
  }
  return out;
}
