-- Multisource identification (server/identify, server/db/trackId.ts): how each video's recording
-- was decided and how surely, the candidates a human may need to choose between, and the release
-- facts (label / release / year) the catalogues returned. Mirrored by ensureTrackIdColumns().
ALTER TABLE track_identity ADD COLUMN confidence REAL;
ALTER TABLE track_identity ADD COLUMN method TEXT;
ALTER TABLE track_identity ADD COLUMN candidates TEXT;
ALTER TABLE track_identity ADD COLUMN checked_at INTEGER;
ALTER TABLE track_identity ADD COLUMN label TEXT;
ALTER TABLE track_identity ADD COLUMN release_title TEXT;
ALTER TABLE track_identity ADD COLUMN release_year INTEGER;
