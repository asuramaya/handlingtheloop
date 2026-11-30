-- Usage ledger admission gate (server/db/usage.ts admitDeltas): rejected deltas are counted per UTC
-- day and reason (token | play_cap | day_cap | play_reuse), never stored as usage. The indexes serve
-- the gate's per-play and per-listener-day sums. Mirrored at runtime by ensureUsageTable().
CREATE TABLE IF NOT EXISTS usage_rejects (
  day    TEXT    NOT NULL,   -- YYYY-MM-DD (UTC)
  reason TEXT    NOT NULL,
  n      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, reason)
);
CREATE INDEX IF NOT EXISTS idx_usage_play ON usage_events(play_id);
CREATE INDEX IF NOT EXISTS idx_usage_listener_ts ON usage_events(listener, ts);
