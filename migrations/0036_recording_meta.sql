-- Rights-holder facts per RECORDING (server/db/recordingMeta.ts): the label (as the catalogue
-- credits it), release and year for an ISRC. Labels belong to the recording, not to any one upload
-- of it, so this is keyed by ISRC; usage reports split by it (one report per rights holder).
CREATE TABLE IF NOT EXISTS recording_meta (
  isrc          TEXT PRIMARY KEY,
  label         TEXT,
  release_title TEXT,
  release_year  INTEGER,
  artist        TEXT,
  title         TEXT,
  source        TEXT,      -- deezer | engine | manual
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recording_meta_label ON recording_meta(label);
