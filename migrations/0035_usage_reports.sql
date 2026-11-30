-- Closed monthly usage reports (server/db/usageReports.ts). Closing a month freezes its report: the
-- JSON / CSV / DSRF files go to R2 (reports/usage/<period>/v<version>/) and their SHA-256s are
-- recorded here, so last month's numbers do not drift when a recording is identified later or an
-- account is deleted. A reissue is a new version with a stated reason, never an overwrite.
CREATE TABLE IF NOT EXISTS usage_reports (
  period      TEXT    NOT NULL,   -- YYYY-MM
  version     INTEGER NOT NULL,   -- 1, 2, ... (a reissue adds one)
  closed_at   INTEGER NOT NULL,
  by_email    TEXT    NOT NULL,
  reason      TEXT,               -- why a reissue was made (null for v1)
  sha_json    TEXT    NOT NULL,
  sha_csv     TEXT    NOT NULL,
  sha_dsrf    TEXT    NOT NULL,
  totals      TEXT    NOT NULL,   -- JSON UsageTotals
  PRIMARY KEY (period, version)
);
