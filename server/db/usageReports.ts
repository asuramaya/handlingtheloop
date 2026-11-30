// Closed monthly usage reports (migration 0035). See the migration for why a month is frozen.
import { type D1Database, now } from "./core";
import { onceFor } from "./once";

export interface ClosedReport {
  period: string;
  version: number;
  closed_at: number;
  by_email: string;
  reason: string | null;
  sha_json: string;
  sha_csv: string;
  sha_dsrf: string;
  totals: string;
}

export async function ensureUsageReports(db: D1Database): Promise<void> {
  if (onceFor(db, "ensureUsageReports")) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS usage_reports (
        period TEXT NOT NULL, version INTEGER NOT NULL, closed_at INTEGER NOT NULL, by_email TEXT NOT NULL,
        reason TEXT, sha_json TEXT NOT NULL, sha_csv TEXT NOT NULL, sha_dsrf TEXT NOT NULL, totals TEXT NOT NULL,
        PRIMARY KEY (period, version))`,
    )
    .run();
}

/** The latest closed version of a month (null = still open). */
export async function latestReport(db: D1Database, period: string): Promise<ClosedReport | null> {
  await ensureUsageReports(db);
  return db
    .prepare("SELECT * FROM usage_reports WHERE period = ? ORDER BY version DESC LIMIT 1")
    .bind(period)
    .first<ClosedReport>();
}

/** Every closed version, newest first. */
export async function listClosedReports(db: D1Database, limit = 120): Promise<ClosedReport[]> {
  await ensureUsageReports(db);
  const r = await db
    .prepare("SELECT * FROM usage_reports ORDER BY period DESC, version DESC LIMIT ?")
    .bind(Math.max(1, Math.min(limit, 500)))
    .all<ClosedReport>();
  return r.results ?? [];
}

export async function insertReport(
  db: D1Database,
  r: Omit<ClosedReport, "closed_at"> & { closed_at?: number },
): Promise<void> {
  await ensureUsageReports(db);
  await db
    .prepare(
      `INSERT INTO usage_reports (period, version, closed_at, by_email, reason, sha_json, sha_csv, sha_dsrf, totals)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .bind(r.period, r.version, r.closed_at ?? now(), r.by_email, r.reason, r.sha_json, r.sha_csv, r.sha_dsrf, r.totals)
    .run();
}

export const reportKey = (period: string, version: number, ext: "json" | "csv" | "tsv") => `reports/usage/${period}/v${version}/report.${ext}`;
