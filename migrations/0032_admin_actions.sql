-- Admin action log: every privileged change made from the admin console (server/db/adminLog.ts).
-- Append-only; mirrored at runtime by ensureAdminLog().
CREATE TABLE IF NOT EXISTS admin_actions (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  ts       INTEGER NOT NULL,
  by_email TEXT    NOT NULL,   -- the Cloudflare Access identity
  action   TEXT    NOT NULL,   -- takedown | takedown.isrc | user.delete | user.status | report.resolve | ...
  target   TEXT,               -- the thing acted on (video id, ISRC, user id, period, ...)
  detail   TEXT                -- JSON parameters
);
CREATE INDEX IF NOT EXISTS idx_admin_actions_ts ON admin_actions(ts DESC);
