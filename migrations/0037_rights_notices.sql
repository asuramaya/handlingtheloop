-- Rights notices and their lifecycle (server/db/notices.ts). A takedown used to be a video id and a
-- free-text reason. A notice now records who complained, how to reach them, the work they named,
-- and what was done; a counter-notice and a restore lift the takedowns it caused (lifted_at), so
-- stay-down stops applying to exactly those and nothing else.
CREATE TABLE IF NOT EXISTS rights_notices (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at     INTEGER NOT NULL,
  claimant        TEXT    NOT NULL,   -- rights holder / agent as named in the notice
  contact         TEXT,               -- email / address given for the claimant
  work            TEXT    NOT NULL,   -- the copyrighted work identified
  isrc            TEXT,               -- when the notice names (or resolves to) a recording
  video_ids       TEXT,               -- JSON array of the uploads named
  url             TEXT,               -- where the notice came from / a reference
  status          TEXT    NOT NULL DEFAULT 'open',  -- open | actioned | countered | restored | rejected
  actioned_at     INTEGER,
  counter_at      INTEGER,
  counter_contact TEXT,
  counter_text    TEXT,
  restore_after   INTEGER,            -- counter_at + 14 days (US DMCA 512(g) window, upper bound)
  restored_at     INTEGER,
  notes           TEXT,
  by_email        TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notices_status ON rights_notices(status, id);
ALTER TABLE takedowns ADD COLUMN notice_id INTEGER;
ALTER TABLE takedowns ADD COLUMN lifted_at INTEGER;
