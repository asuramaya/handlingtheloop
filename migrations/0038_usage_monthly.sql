-- Ledger retention (server/db/adminOps.ts compactPeriod): a CLOSED month's raw usage_events rows
-- can be rolled up into monthly totals per upload × territory × capacity and deleted. The closed
-- report (0035) keeps the numbers of record; this keeps the ledger from growing forever.
CREATE TABLE IF NOT EXISTS usage_monthly (
  period      TEXT    NOT NULL,
  video_id    TEXT    NOT NULL,
  isrc        TEXT,
  country     TEXT    NOT NULL,
  role        TEXT    NOT NULL,
  plays       INTEGER NOT NULL,
  short_plays INTEGER NOT NULL,
  seconds     REAL    NOT NULL,
  listeners   INTEGER NOT NULL,
  PRIMARY KEY (period, video_id, country, role)
);
