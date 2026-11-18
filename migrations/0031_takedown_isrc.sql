-- Takedowns by RECORDING, and stay-down.
--
-- A rights notice names a song, not one upload of it. The admin panel can now take down every
-- upload fingerprinted as an ISRC at once (server/admin.ts); this column records that, and the
-- public audio route refuses to re-cache a video whose recording was taken down (isTakenDown in
-- server/db/admin.ts). Mirrored at runtime by ensureTakedownIsrc().
ALTER TABLE takedowns ADD COLUMN isrc TEXT;
CREATE INDEX IF NOT EXISTS idx_takedowns_isrc ON takedowns(isrc);
