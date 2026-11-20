-- The server's LRCLIB answer per video (operator, 2026-11-19: yes to a lyrics backfill and a
-- server-side lookup). Every device used to ask LRCLIB itself, 4-9 s a time, and a phone with no
-- vocal stem kept nothing. Now the worker asks once per video and keeps what LRCLIB said:
--   synced       — LRCLIB's line-timed LRC (`synced`), plus the plain text when it has one
--   plain        — words with no line clock (`plain`); kept so a later device WITH a vocal stem can
--                  time them (the client's "estimated" path)
--   instrumental — LRCLIB says the recording has no vocals
--   miss         — every request answered and none had it. Asked again after ~30 days.
-- A lookup that FAILED (timeout, 429, 5xx) is not a miss and is never stored.
-- Word timing and the whole-track offset correction still need a vocal stem; those land in `lyrics`.
-- Mirrored at runtime by ensureLyricsLookup (server/db/lyricsLookup.ts).
CREATE TABLE IF NOT EXISTS lyrics_lookup (
  video_id   TEXT PRIMARY KEY,
  status     TEXT NOT NULL,          -- synced | plain | instrumental | miss
  artist     TEXT,                   -- the names LRCLIB was asked with (audit / re-ask)
  title      TEXT,
  duration   INTEGER,
  synced     TEXT,                   -- raw LRC body
  plain      TEXT,                   -- raw plain lyrics
  checked_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lyrics_lookup_status ON lyrics_lookup(status, checked_at);
