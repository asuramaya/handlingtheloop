// Usage ledger — append-only record of what was actually HEARD (migration 0030).
//
// Devices meter audible seconds per deck (src/htl/usage) and report DELTAS keyed by a play id;
// this module validates and stores them, and reads a month back out per play for the report
// builders in server/usageReport.ts. The rows are the billing meter for any future licence, so
// the write path is strict about shape and lenient about nothing.
import { type D1Database, now } from "./core";
import { onceFor } from "./once";
import { getIdentitiesByIds } from "./analysis";
import { ensureRecordingMeta } from "./recordingMeta";
import { ensureTrackIdColumns } from "./trackId";

export const USAGE_ROLES = ["solo", "host", "performer", "audience", "replay"] as const;
export type UsageRole = (typeof USAGE_ROLES)[number];
// One value since 2026-12-09 (operator: the ledger meters decks only, and decks only play YouTube).
// The column and the report's `sources` map stay, so a future source needs no migration.
export const USAGE_SOURCES = ["youtube"] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];

/** One metered delta as a device sends it. */
export interface UsageDelta {
  playId: string;
  videoId: string;
  seconds: number;
  role: UsageRole;
  room?: string | null;
  setId?: string | null;
  stems?: boolean;
  source?: UsageSource;
  /** The play token minted for (listener, video, day) — server/usageToken.ts. */
  token?: string;
}

/** A delta that passed validation, with the server-side facts attached. */
export interface UsageRow {
  ts: number;
  period: string;
  playId: string;
  videoId: string;
  isrc: string | null;
  listener: string;
  role: UsageRole;
  room: string | null;
  setId: string | null;
  seconds: number;
  stems: boolean;
  source: UsageSource;
  country: string | null;
}

/** Longest single delta a device may claim. Devices flush every minute; anything far beyond that
 *  is a clock glitch or a forged batch, and the ledger is a meter, so it is dropped, not clamped. */
export const MAX_DELTA_SECONDS = 15 * 60;
/** Most deltas accepted in one request (two decks × a few flush windows, with slack). */
export const MAX_DELTAS_PER_BATCH = 40;

const PLAY_ID = /^[A-Za-z0-9_-]{8,40}$/;
const VIDEO_ID = /^[\w-]{11}$/;
const HANDLE = /^[a-z0-9_.-]{1,40}$/i;
const SET_ID = /^[A-Za-z0-9_-]{4,64}$/;

export function periodOf(ts: number): string {
  return new Date(ts).toISOString().slice(0, 7);
}

/** Validate a client batch. Pure: everything a forged or malformed body can do is decided here. */
export function parseUsageBatch(body: unknown): UsageDelta[] {
  const raw = (body as { events?: unknown })?.events;
  if (!Array.isArray(raw)) return [];
  const out: UsageDelta[] = [];
  for (const e of raw.slice(0, MAX_DELTAS_PER_BATCH)) {
    if (!e || typeof e !== "object") continue;
    const r = e as Record<string, unknown>;
    const seconds = Number(r.seconds);
    if (typeof r.playId !== "string" || !PLAY_ID.test(r.playId)) continue;
    if (typeof r.videoId !== "string" || !VIDEO_ID.test(r.videoId)) continue;
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_DELTA_SECONDS) continue;
    if (!USAGE_ROLES.includes(r.role as UsageRole)) continue;
    const room = typeof r.room === "string" && HANDLE.test(r.room) ? r.room.toLowerCase() : null;
    const setId = typeof r.setId === "string" && SET_ID.test(r.setId) ? r.setId : null;
    const source = USAGE_SOURCES.includes(r.source as UsageSource) ? (r.source as UsageSource) : "youtube";
    const token = typeof r.token === "string" && /^[A-Za-z0-9_-]{22}$/.test(r.token) ? r.token : null;
    out.push({
      playId: r.playId,
      videoId: r.videoId,
      seconds: Math.round(seconds * 10) / 10,
      role: r.role as UsageRole,
      room,
      setId,
      stems: r.stems === true,
      source,
      ...(token ? { token } : {}),
    });
  }
  return out;
}

const COLS = 13; // usage_events columns written per row (D1 caps a statement at 100 bound values)
const ROWS_PER_INSERT = Math.floor(100 / COLS);

export async function ensureUsageTable(db: D1Database): Promise<void> {
  if (onceFor(db, "ensureUsageTable")) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, period TEXT NOT NULL,
        play_id TEXT NOT NULL, video_id TEXT NOT NULL, isrc TEXT, listener TEXT NOT NULL,
        role TEXT NOT NULL, room TEXT, set_id TEXT, seconds REAL NOT NULL,
        stems INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'youtube', country TEXT)`,
    )
    .run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_usage_period ON usage_events(period, video_id)").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_usage_isrc ON usage_events(period, isrc)").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_usage_listener ON usage_events(listener)").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_usage_play ON usage_events(play_id)").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_usage_listener_ts ON usage_events(listener, ts)").run();
  await db
    .prepare("CREATE TABLE IF NOT EXISTS usage_rejects (day TEXT NOT NULL, reason TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, reason))")
    .run();
}

// --- the admission gate ------------------------------------------------------------------------

/** Most audible seconds one play may claim in total. A DJ can loop four bars for a long time, so this
 *  is far above any track's length; it exists to stop one forged play id claiming a day. */
export const PLAY_CAP_SECONDS = 2 * 3600;
/** Most audible track-seconds one listener may claim per UTC day: two decks, all day. */
export const LISTENER_DAY_CAP_SECONDS = 2 * 86_400;

export type RejectReason = "token" | "play_cap" | "day_cap" | "play_reuse";

export interface PlayState {
  seconds: number;
  listener: string;
  videoId: string;
}

/** Decide which deltas of a batch the ledger accepts. Pure, given what the ledger already holds for
 *  these play ids and this listener today; `tokenOk` is the (async-checked) token verdict per delta.
 *  A delta is dropped whole, never clamped: the ledger is a meter, and a partial reading of a
 *  forged one is still forged. */
export function admitDeltas(
  listener: string,
  deltas: UsageDelta[],
  tokenOk: boolean[],
  plays: Map<string, PlayState>,
  daySecondsSoFar: number,
): { accepted: UsageDelta[]; rejected: Partial<Record<RejectReason, number>> } {
  const accepted: UsageDelta[] = [];
  const rejected: Partial<Record<RejectReason, number>> = {};
  const bump = (r: RejectReason) => (rejected[r] = (rejected[r] ?? 0) + 1);
  const seen = new Map(plays);
  let day = daySecondsSoFar;
  deltas.forEach((d, i) => {
    if (!tokenOk[i]) return bump("token");
    const prev = seen.get(d.playId);
    // A play id belongs to one listener hearing one video; a reused id is a replayed or forged batch.
    if (prev && (prev.listener !== listener || prev.videoId !== d.videoId)) return bump("play_reuse");
    const playTotal = (prev?.seconds ?? 0) + d.seconds;
    if (playTotal > PLAY_CAP_SECONDS) return bump("play_cap");
    if (day + d.seconds > LISTENER_DAY_CAP_SECONDS) return bump("day_cap");
    seen.set(d.playId, { seconds: playTotal, listener, videoId: d.videoId });
    day += d.seconds;
    accepted.push(d);
  });
  return { accepted, rejected };
}

/** Videos whose play, with these accepted deltas, has now been heard for at least `threshold`
 *  seconds — the counted plays that list a video in the public pool (db/community.ts). */
export function videosPlayedAtLeast(accepted: UsageDelta[], plays: Map<string, PlayState>, threshold: number): string[] {
  const totals = new Map<string, { videoId: string; seconds: number }>();
  for (const d of accepted) {
    const t = totals.get(d.playId) ?? { videoId: d.videoId, seconds: plays.get(d.playId)?.seconds ?? 0 };
    t.seconds += d.seconds;
    totals.set(d.playId, t);
  }
  return [...new Set([...totals.values()].filter((t) => t.seconds >= threshold).map((t) => t.videoId))];
}

/** What the ledger already holds for these play ids. */
export async function playStates(db: D1Database, ids: string[]): Promise<Map<string, PlayState>> {
  const out = new Map<string, PlayState>();
  const uniq = [...new Set(ids)];
  for (let i = 0; i < uniq.length; i += 50) {
    const chunk = uniq.slice(i, i + 50);
    const r = await db
      .prepare(
        `SELECT play_id, SUM(seconds) AS s, MIN(listener) AS l, MIN(video_id) AS v
         FROM usage_events WHERE play_id IN (${chunk.map(() => "?").join(",")}) GROUP BY play_id`,
      )
      .bind(...chunk)
      .all<{ play_id: string; s: number; l: string; v: string }>();
    for (const x of r.results ?? []) out.set(x.play_id, { seconds: Number(x.s) || 0, listener: x.l, videoId: x.v });
  }
  return out;
}

/** Seconds this listener has claimed since the start of the current UTC day. */
export async function listenerSecondsToday(db: D1Database, listener: string, ts = now()): Promise<number> {
  const start = Date.parse(new Date(ts).toISOString().slice(0, 10) + "T00:00:00Z");
  const r = await db
    .prepare("SELECT COALESCE(SUM(seconds), 0) AS s FROM usage_events WHERE listener = ? AND ts >= ?")
    .bind(listener, start)
    .first<{ s: number }>();
  return Number(r?.s) || 0;
}

/** Count rejected deltas per UTC day and reason (the anomaly view reads these). */
export async function recordRejects(db: D1Database, rejected: Partial<Record<RejectReason, number>>, ts = now()): Promise<void> {
  const day = new Date(ts).toISOString().slice(0, 10);
  for (const [reason, n] of Object.entries(rejected)) {
    if (!n) continue;
    await db
      .prepare(
        `INSERT INTO usage_rejects (day, reason, n) VALUES (?,?,?)
         ON CONFLICT(day, reason) DO UPDATE SET n = n + excluded.n`,
      )
      .bind(day, reason, n)
      .run();
  }
}

/** Rejected deltas per day and reason for a period. */
export async function rejectsForPeriod(db: D1Database, period: string): Promise<{ day: string; reason: string; n: number }[]> {
  await ensureUsageTable(db);
  const r = await db
    .prepare("SELECT day, reason, n FROM usage_rejects WHERE day LIKE ? ORDER BY day, reason")
    .bind(`${period}-%`)
    .all<{ day: string; reason: string; n: number }>();
  return r.results ?? [];
}

/** Store a validated batch for one listener. ISRCs are snapshotted from track_identity. */
export async function recordUsage(
  db: D1Database,
  listener: string,
  country: string | null,
  deltas: UsageDelta[],
): Promise<number> {
  if (!deltas.length) return 0;
  const ts = now();
  const period = periodOf(ts);
  let isrcBy = new Map<string, string>();
  try {
    const ids = await getIdentitiesByIds(db, deltas.map((d) => d.videoId));
    isrcBy = new Map(ids.filter((r) => r.isrc).map((r) => [r.video_id, r.isrc as string]));
  } catch {
    /* identity table absent on a fresh DB: reports re-join it later */
  }
  const cc = country && /^[A-Z]{2}$/.test(country) ? country : null;
  for (let i = 0; i < deltas.length; i += ROWS_PER_INSERT) {
    const chunk = deltas.slice(i, i + ROWS_PER_INSERT);
    const binds: unknown[] = [];
    for (const d of chunk) {
      binds.push(
        ts, period, d.playId, d.videoId, isrcBy.get(d.videoId) ?? null, listener, d.role,
        d.room ?? null, d.setId ?? null, d.seconds, d.stems ? 1 : 0, d.source ?? "youtube", cc,
      );
    }
    const ph = chunk.map(() => "(?,?,?,?,?,?,?,?,?,?,?,?,?)").join(",");
    await db
      .prepare(
        `INSERT INTO usage_events (ts, period, play_id, video_id, isrc, listener, role, room, set_id, seconds, stems, source, country)
         VALUES ${ph}`,
      )
      .bind(...binds)
      .run();
  }
  return deltas.length;
}

/** One PLAY (all deltas sharing a play id) in a period, with its recording identity resolved. */
export interface UsagePlay {
  playId: string;
  videoId: string;
  isrc: string | null;
  mbid: string | null;
  title: string | null;
  artist: string | null;
  duration: number | null;
  label: string | null; // the rights holder as the catalogue credits it (recording_meta)
  listener: string;
  role: string;
  country: string | null;
  source: string;
  stems: boolean;
  seconds: number;
}

/** Every play in a period (summed per play id), identity re-joined so late identifications count. */
export async function playsForPeriod(db: D1Database, period: string, limit = 200_000): Promise<UsagePlay[]> {
  await ensureUsageTable(db);
  // The join below names recording_meta and track_identity.label: make sure both exist, or a DB
  // that predates them would fall through to the unidentified fallback and lose every ISRC.
  await ensureRecordingMeta(db).catch(() => {});
  await ensureTrackIdColumns(db).catch(() => {});
  const inner = `SELECT play_id, MIN(video_id) AS video_id, MAX(isrc) AS isrc, MIN(listener) AS listener,
                        MIN(role) AS role, MIN(country) AS country, MIN(source) AS source,
                        MAX(stems) AS stems, SUM(seconds) AS secs
                 FROM usage_events WHERE period = ? GROUP BY play_id`;
  type Row = {
    play_id: string; video_id: string; isrc: string | null; mbid?: string | null; title?: string | null;
    artist?: string | null; duration?: number | null; label?: string | null; listener: string; role: string; country: string | null;
    source: string; stems: number; secs: number;
  };
  let rows: Row[];
  try {
    const r = await db
      .prepare(
        `SELECT q.*, COALESCE(rm.label, q.ti_label) AS label FROM (
           SELECT p.play_id, p.video_id, COALESCE(p.isrc, ti.isrc) AS isrc, ti.mbid AS mbid,
                  COALESCE(ti.title, ct.title) AS title, COALESCE(ti.artist, ct.artist) AS artist,
                  ct.duration AS duration, ti.label AS ti_label, p.listener, p.role, p.country, p.source, p.stems, p.secs
           FROM (${inner}) p
           LEFT JOIN track_identity ti ON ti.video_id = p.video_id
           LEFT JOIN community_tracks ct ON ct.video_id = p.video_id
         ) q LEFT JOIN recording_meta rm ON rm.isrc = q.isrc
         LIMIT ?`,
      )
      .bind(period, limit)
      .all<Row>();
    rows = r.results ?? [];
  } catch {
    // A DB without the identity / community tables still reports, unidentified.
    const r = await db.prepare(`SELECT * FROM (${inner}) LIMIT ?`).bind(period, limit).all<Row>();
    rows = r.results ?? [];
  }
  return rows.map((r) => ({
    playId: r.play_id,
    videoId: r.video_id,
    isrc: r.isrc ?? null,
    mbid: r.mbid ?? null,
    title: r.title || null,
    artist: r.artist || null,
    duration: r.duration ? Number(r.duration) : null,
    label: r.label ?? null,
    listener: r.listener,
    role: r.role,
    country: r.country ?? null,
    source: r.source,
    stems: !!r.stems,
    seconds: Number(r.secs) || 0,
  }));
}

/** Months that have usage, newest first (the admin period picker). */
export async function usagePeriods(db: D1Database): Promise<string[]> {
  await ensureUsageTable(db);
  const r = await db.prepare("SELECT DISTINCT period FROM usage_events ORDER BY period DESC LIMIT 60").all<{ period: string }>();
  return (r.results ?? []).map((x) => x.period);
}
