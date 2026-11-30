-- Usage ledger: what was actually HEARD, per listener, per recording, per second.
--
-- Append-only. Each row is a DELTA: a device meters the seconds a deck was audible (playing,
-- above the noise floor, through its fader and the crossfader, on a device whose sound is on)
-- and reports them in batches. One play of one track on one device carries one `play_id`; a long
-- play reports several rows under the same id, so a crash loses at most one flush window, and a
-- report sums `seconds` and counts DISTINCT play_id. This is the meter licensing is billed
-- against (operator, 2026-11-17: "industry standard reporting for usage, improving the ledger").
--
-- `isrc` is a SNAPSHOT of track_identity at write time; reports also re-join track_identity, so a
-- recording identified later is still reported under its ISRC.
-- `listener` is the account id when signed in, else an opaque per-device id (never an IP); an
-- account purge rewrites its rows to 'deleted' so totals survive and the person does not.
-- Mirrored by ensureUsageTable() in server/db/usage.ts.
CREATE TABLE IF NOT EXISTS usage_events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ts        INTEGER NOT NULL,          -- server receipt, epoch ms
  period    TEXT    NOT NULL,          -- YYYY-MM (UTC) of ts: the reporting month
  play_id   TEXT    NOT NULL,          -- one load of one track on one device
  video_id  TEXT    NOT NULL,          -- the source the audio came from (today: a YouTube id)
  isrc      TEXT,                      -- recording id snapshot (null = not yet identified)
  listener  TEXT    NOT NULL,          -- user id | 'dev:<opaque>' | 'deleted'
  role      TEXT    NOT NULL,          -- solo | host | performer | audience | replay
  room      TEXT,                      -- host @handle of the session heard in (null = solo)
  set_id    TEXT,                      -- recorded set being replayed (role = replay)
  seconds   REAL    NOT NULL,          -- audible seconds in this delta
  stems     INTEGER NOT NULL DEFAULT 0, -- 1 if stem separation was in use on that deck
  source    TEXT    NOT NULL DEFAULT 'youtube', -- where the audio came from
  country   TEXT                       -- ISO 3166-1 alpha-2 from the edge (cf.country)
);

CREATE INDEX IF NOT EXISTS idx_usage_period ON usage_events(period, video_id);
CREATE INDEX IF NOT EXISTS idx_usage_isrc ON usage_events(period, isrc);
CREATE INDEX IF NOT EXISTS idx_usage_listener ON usage_events(listener);
