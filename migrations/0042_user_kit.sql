-- The kit's account copy (server/kit.ts): an account's pad matrix as stamped fields, merged per pad.
-- The route also creates it if missing (CREATE IF NOT EXISTS), so this only makes it explicit.
CREATE TABLE IF NOT EXISTS user_kit (
  user_id TEXT PRIMARY KEY,
  ops TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
