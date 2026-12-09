// Recording identification storage (migration 0034): what the multisource engine
// (server/identify) concluded about a cached video, and how sure it was.
//
// track_identity keeps its meaning: `isrc` set = the recording this video carries. New columns
// say how that was decided (`method`: acoustid | deezer+musicbrainz | manual | ...), how strongly
// (`confidence`), what else was proposed (`candidates`, for the review queue), when it was last
// checked, and the release facts the sources returned (label, release, year).
//
// `source` values: 'acoustid' (fingerprint match), 'multi' (sources agreed), 'manual' (an admin
// said so), 'review' (candidates await a human), 'none' (nothing found), 'original' / 'mix'
// (an admin marked it as having no catalogue recording: an original upload or a DJ mix).
import { type D1Database, now } from "./core";
import { onceFor } from "./once";
import type { IdentifyResult } from "../identify/engine";
import { upsertRecordingMeta } from "./recordingMeta";

export const NO_RECORDING_KINDS = ["original", "mix"] as const;

export async function ensureTrackIdColumns(db: D1Database): Promise<void> {
  if (onceFor(db, "ensureTrackIdColumns")) return;
  for (const col of [
    "confidence REAL",
    "method TEXT",
    "candidates TEXT",
    "checked_at INTEGER",
    "label TEXT",
    "release_title TEXT",
    "release_year INTEGER",
  ]) {
    try {
      await db.prepare(`ALTER TABLE track_identity ADD COLUMN ${col}`).run();
    } catch {
      /* exists */
    }
  }
}

export interface TrackIdRow {
  video_id: string;
  isrc: string | null;
  mbid: string | null;
  artist: string | null;
  title: string | null;
  source: string | null;
  confidence: number | null;
  method: string | null;
  candidates: string | null;
  checked_at: number | null;
  label: string | null;
  release_title: string | null;
  release_year: number | null;
}

export async function getTrackId(db: D1Database, videoId: string): Promise<TrackIdRow | null> {
  await ensureTrackIdColumns(db);
  return db
    .prepare(
      `SELECT video_id, isrc, mbid, artist, title, source, confidence, method, candidates, checked_at, label, release_title, release_year
       FROM track_identity WHERE video_id = ?`,
    )
    .bind(videoId)
    .first<TrackIdRow>();
}

/** Store an engine verdict. A MANUAL decision is never overwritten by an automatic run, and an
 *  automatic run never downgrades an existing ISRC to "review" or "none" (a later search that finds
 *  less is not evidence against what an earlier one found); it only refreshes the candidates. */
export async function saveIdentification(db: D1Database, videoId: string, r: IdentifyResult): Promise<"saved" | "kept"> {
  await ensureTrackIdColumns(db);
  const prev = await getTrackId(db, videoId);
  const cands = JSON.stringify(r.candidates.slice(0, 8));
  const t = now();
  if (prev && (prev.source === "manual" || (NO_RECORDING_KINDS as readonly string[]).includes(prev.source ?? ""))) {
    await db.prepare("UPDATE track_identity SET candidates = ?, checked_at = ? WHERE video_id = ?").bind(cands, t, videoId).run();
    return "kept";
  }
  // Nor does it erase what a fingerprint already established (AcoustID's canonical names with no
  // ISRC): an inconclusive search is not evidence against an acoustic match.
  if (r.verdict.decision !== "isrc" && (prev?.isrc || (prev?.source === "acoustid" && prev.title))) {
    await db.prepare("UPDATE track_identity SET candidates = ?, checked_at = ? WHERE video_id = ?").bind(cands, t, videoId).run();
    return "kept";
  }
  const g = r.verdict.chosen;
  const accepted = r.verdict.decision === "isrc" && g;
  const best = g?.best;
  const label = r.candidates.find((c) => c.isrc === g?.isrc && c.label)?.label ?? null;
  const release = best?.release ?? null;
  const year = r.candidates.find((c) => c.isrc === g?.isrc && c.year)?.year ?? null;
  await db
    .prepare(
      `INSERT INTO track_identity (video_id, isrc, mbid, artist, title, source, updated_at, confidence, method, candidates, checked_at, label, release_title, release_year)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(video_id) DO UPDATE SET
         isrc=excluded.isrc, mbid=excluded.mbid, artist=excluded.artist, title=excluded.title, source=excluded.source,
         updated_at=excluded.updated_at, confidence=excluded.confidence, method=excluded.method, candidates=excluded.candidates,
         checked_at=excluded.checked_at, label=excluded.label, release_title=excluded.release_title, release_year=excluded.release_year`,
    )
    .bind(
      videoId,
      accepted ? g.isrc : null,
      accepted ? (r.candidates.find((c) => c.isrc === g.isrc && c.mbid)?.mbid ?? null) : null,
      accepted ? best!.artist || null : null,
      accepted ? best!.title || null : null,
      accepted ? (g.sources.length === 1 && g.sources[0] === "acoustid" ? "acoustid" : "multi") : r.verdict.decision === "review" ? "review" : "none",
      t,
      g?.confidence ?? 0,
      // Accepted: which sources agreed. Otherwise: which were ASKED (`tried:`), so a later request
      // can tell whether the fingerprint has had its turn yet.
      accepted ? g.sources.join("+") : `tried:${r.tried.join("+")}`,
      cands,
      t,
      accepted ? label : null,
      accepted ? release : null,
      accepted ? year : null,
    )
    .run();
  // The label and release belong to the RECORDING: keep them per ISRC for rights-holder reports.
  if (accepted && (label || release || year)) {
    await upsertRecordingMeta(db, { isrc: g.isrc, label, release_title: release, release_year: year, artist: best!.artist || null, title: best!.title || null, source: "engine" }).catch(() => {});
  }
  return "saved";
}

/** An admin's decision: this video IS this recording, or has no catalogue recording at all. */
export async function setManualIdentity(
  db: D1Database,
  videoId: string,
  v: { isrc: string; title?: string | null; artist?: string | null; mbid?: string | null; label?: string | null } | { kind: (typeof NO_RECORDING_KINDS)[number] },
): Promise<void> {
  await ensureTrackIdColumns(db);
  const t = now();
  if ("kind" in v) {
    await db
      .prepare(
        `INSERT INTO track_identity (video_id, isrc, mbid, artist, title, source, updated_at, confidence, method, checked_at)
         VALUES (?,NULL,NULL,NULL,NULL,?,?,1,'manual',?)
         ON CONFLICT(video_id) DO UPDATE SET isrc=NULL, mbid=NULL, artist=NULL, title=NULL, source=excluded.source,
           updated_at=excluded.updated_at, confidence=1, method='manual', checked_at=excluded.checked_at`,
      )
      .bind(videoId, v.kind, t, t)
      .run();
    return;
  }
  await db
    .prepare(
      `INSERT INTO track_identity (video_id, isrc, mbid, artist, title, source, updated_at, confidence, method, checked_at, label)
       VALUES (?,?,?,?,?,'manual',?,1,'manual',?,?)
       ON CONFLICT(video_id) DO UPDATE SET isrc=excluded.isrc, mbid=excluded.mbid, artist=excluded.artist, title=excluded.title,
         source='manual', updated_at=excluded.updated_at, confidence=1, method='manual', checked_at=excluded.checked_at,
         label=COALESCE(excluded.label, track_identity.label)`,
    )
    .bind(videoId, v.isrc, v.mbid ?? null, v.artist ?? null, v.title ?? null, t, t, v.label ?? null)
    .run();
  if (v.label) await upsertRecordingMeta(db, { isrc: v.isrc, label: v.label, artist: v.artist ?? null, title: v.title ?? null, source: "manual" }).catch(() => {});
}

/** Undo a manual decision: the row returns to "never checked" so the engine can run again. */
export async function clearIdentity(db: D1Database, videoId: string): Promise<void> {
  await db.prepare("DELETE FROM track_identity WHERE video_id = ?").bind(videoId).run();
}

export interface QueueRow {
  videoId: string;
  title: string;
  artist: string | null;
  duration: number;
  plays: number;
  heard: number; // seconds heard in the period (0 when no usage)
  state: "pending" | "none" | "review";
  confidence: number | null;
  candidates: string | null;
  checkedAt: number | null;
}

/** Unidentified catalogue tracks, the most heard first (then most played): the order in which
 *  identifying them improves the usage report most. */
export async function identificationQueue(db: D1Database, period: string, limit = 100, state?: "pending" | "none" | "review" | null): Promise<QueueRow[]> {
  await ensureTrackIdColumns(db);
  let usageJoin = "LEFT JOIN (SELECT NULL AS video_id, 0 AS heard) u ON 0";
  try {
    await db.prepare("SELECT 1 FROM usage_events LIMIT 1").first();
    usageJoin = "LEFT JOIN (SELECT video_id, SUM(seconds) AS heard FROM usage_events WHERE period = ? GROUP BY video_id) u ON u.video_id = ct.video_id";
  } catch {
    /* no ledger yet */
  }
  const binds: unknown[] = usageJoin.includes("period = ?") ? [period] : [];
  const stateWhere =
    state === "pending" ? "AND ti.video_id IS NULL" : state === "review" ? "AND ti.source = 'review'" : state === "none" ? "AND ti.source = 'none'" : "";
  const r = await db
    .prepare(
      `SELECT ct.video_id, ct.title, ct.artist, ct.duration, ct.plays, COALESCE(u.heard, 0) AS heard,
              ti.source, ti.confidence, ti.candidates, ti.checked_at
       FROM community_tracks ct
       LEFT JOIN track_identity ti ON ti.video_id = ct.video_id
       ${usageJoin}
       WHERE (ti.video_id IS NULL OR (ti.isrc IS NULL AND ti.source IN ('none', 'review'))) ${stateWhere}
       ORDER BY heard DESC, ct.plays DESC, ct.video_id ASC LIMIT ?`,
    )
    .bind(...binds, Math.max(1, Math.min(limit, 500)))
    .all<{
      video_id: string; title: string; artist: string | null; duration: number; plays: number; heard: number;
      source: string | null; confidence: number | null; candidates: string | null; checked_at: number | null;
    }>();
  return (r.results ?? []).map((x) => ({
    videoId: x.video_id,
    title: x.title,
    artist: x.artist,
    duration: x.duration,
    plays: x.plays,
    heard: Number(x.heard) || 0,
    state: x.source === "review" ? "review" : x.source === "none" ? "none" : "pending",
    confidence: x.confidence,
    candidates: x.candidates,
    checkedAt: x.checked_at,
  }));
}
