-- Bug reports grow two automatic kinds beside the user's own (operator, 2026-11-18: "integrate bug
-- reports into admin panel and make the flows and crash logs more accessible"):
--   kind 'user'        — Settings ▸ Debug ▸ Send (as before)
--   kind 'crash'       — an uncaught error / unhandled rejection / dead worklet / tab crash, sent by
--                        the client itself, deduped per session by `signature` and rate-limited
--   kind 'join-health' — a guest's session join that did not converge within ~20 s, sent once per join
-- `signature` groups crashes (a stable hash of the error's shape, not its text), so the admin Bugs
-- tab can count one bug once however many devices hit it. Resolution gains who, when and a note.
-- Mirrored at runtime by ensureBugReports (server/db/bugReports.ts).
ALTER TABLE bug_reports ADD COLUMN kind TEXT NOT NULL DEFAULT 'user';
ALTER TABLE bug_reports ADD COLUMN signature TEXT;
ALTER TABLE bug_reports ADD COLUMN resolved_at INTEGER;
ALTER TABLE bug_reports ADD COLUMN resolved_by TEXT;
ALTER TABLE bug_reports ADD COLUMN resolve_note TEXT;
CREATE INDEX IF NOT EXISTS idx_bug_reports_kind ON bug_reports (kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bug_reports_signature ON bug_reports (signature, created_at);
CREATE INDEX IF NOT EXISTS idx_bug_reports_version ON bug_reports (version, created_at);
