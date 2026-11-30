-- A third-party BPM/key answer kept beside the row (operator, 2026-11-18: "label them, don't drop,
-- possibly keep both"). A measurement from decoded audio owns bpm/music_key; the public database's
-- answer (MusicBrainz -> AcousticBrainz by ISRC) is kept here with its source, whoever won.
-- Mirrored at runtime by ensureAnalysisReference (server/db/analysis.ts).
ALTER TABLE track_analysis ADD COLUMN ref_bpm REAL;
ALTER TABLE track_analysis ADD COLUMN ref_key TEXT;
ALTER TABLE track_analysis ADD COLUMN ref_source TEXT;
ALTER TABLE track_analysis ADD COLUMN ref_at INTEGER;
