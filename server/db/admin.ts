// Admin: takedown audit + account control.
import { type D1Database, now } from "./core";
import { onceFor } from "./once";
import { purgeAccount } from "./account";

export interface Takedown {
  id: number;
  video_id: string;
  reason: string | null;
  by_email: string;
  purged: number;
  ts: number;
  isrc?: string | null;
  notice_id?: number | null;
  lifted_at?: number | null; // a counter-notice restore lifted it: stay-down no longer applies
}

/** The `isrc` (0031), `notice_id` and `lifted_at` (0037) columns on DBs that predate them. */
async function ensureTakedownIsrc(db: D1Database): Promise<void> {
  if (onceFor(db, "ensureTakedownIsrc")) return;
  for (const col of ["isrc TEXT", "notice_id INTEGER", "lifted_at INTEGER"]) {
    try {
      await db.prepare(`ALTER TABLE takedowns ADD COLUMN ${col}`).run();
    } catch {
      /* column exists */
    }
  }
}

/** Record a DMCA/moderation takedown for the audit trail. `isrc` = taken down as a RECORDING. */
export async function logTakedown(
  db: D1Database,
  t: { videoId: string; reason: string | null; byEmail: string; purged: boolean; isrc?: string | null; noticeId?: number | null },
): Promise<void> {
  await ensureTakedownIsrc(db);
  await db
    .prepare("INSERT INTO takedowns (video_id, reason, by_email, purged, ts, isrc, notice_id) VALUES (?,?,?,?,?,?,?)")
    .bind(t.videoId, t.reason ?? null, t.byEmail, t.purged ? 1 : 0, now(), t.isrc ?? null, t.noticeId ?? null)
    .run();
}

/** ★ STAY-DOWN. A takedown used to delete the cached copy and nothing else, so the next play of the
 *  same video fetched and cached it again. The public audio route asks this before any cold fetch:
 *  is this video taken down, or is it already known to carry a recording that was? Fails OPEN on
 *  a DB error (a broken check must not take playback down); the admin log is still the record. */
export async function isTakenDown(db: D1Database, videoId: string): Promise<boolean> {
  try {
    // A takedown lifted by a counter-notice restore (0037) no longer keeps anything down.
    const r = await db
      .prepare(
        `SELECT 1 AS x FROM takedowns
         WHERE lifted_at IS NULL
           AND (video_id = ? OR (isrc IS NOT NULL AND isrc = (SELECT isrc FROM track_identity WHERE video_id = ?)))
         LIMIT 1`,
      )
      .bind(videoId, videoId)
      .first<{ x: number }>();
    return !!r;
  } catch {
    try {
      // A DB without the isrc column / identity table still honours per-video takedowns — and still
      // honours a counter-notice restore (2026-12-07: this fallback ignored lifted_at, so a lifted
      // takedown came back whenever the identity join errored).
      const r = await db.prepare("SELECT 1 AS x FROM takedowns WHERE video_id = ? AND lifted_at IS NULL LIMIT 1").bind(videoId).first<{ x: number }>();
      return !!r;
    } catch {
      try {
        // Older still: no lifted_at column (before 0037), so nothing can have been lifted.
        const r = await db.prepare("SELECT 1 AS x FROM takedowns WHERE video_id = ? LIMIT 1").bind(videoId).first<{ x: number }>();
        return !!r;
      } catch {
        return false;
      }
    }
  }
}

/** A catalogue row as the admin sees it: the source video AND the recording it carries. */
export interface AdminTrack {
  videoId: string;
  title: string;
  artist: string | null;
  thumbnail: string | null;
  duration: number;
  plays: number;
  isrc: string | null;
  mbid: string | null;
  canonicalTitle: string | null;
  canonicalArtist: string | null;
  // isrc | review (candidates await a human) | nomatch | original / mix (no catalogue recording, an
  // admin's call) | pending (never checked)
  identified: "isrc" | "review" | "nomatch" | "original" | "mix" | "pending";
  uploads: number; // source videos sharing this ISRC (1 when unidentified)
}

/** ★ THE ADMIN SPEAKS RECORDINGS, NOT VIDEO IDS (operator, 2026-11-17: "the admin panel to speak
 *  track ids, not just video ids"). The catalogue joined to track_identity: each row says which
 *  recording (ISRC / MusicBrainz id, canonical artist and title) the cached video was fingerprinted
 *  as, and how many other uploads carry the same recording. Search matches ISRCs too. */
export async function listAdminTracks(db: D1Database, q: string, limit = 300): Promise<AdminTrack[]> {
  const like = `%${q.toLowerCase().replace(/[%_]/g, "")}%`;
  type Row = {
    video_id: string; title: string; artist: string | null; thumbnail: string | null; duration: number; plays: number;
    isrc: string | null; mbid: string | null; c_title: string | null; c_artist: string | null; id_source: string | null;
    uploads: number | null;
  };
  let rows: Row[] = [];
  try {
    const r = await db
      .prepare(
        `SELECT ct.video_id, ct.title, ct.artist, ct.thumbnail, ct.duration, ct.plays,
                ti.isrc, ti.mbid, ti.title AS c_title, ti.artist AS c_artist, ti.source AS id_source,
                CASE WHEN ti.isrc IS NULL THEN 1 ELSE (SELECT COUNT(*) FROM track_identity t2 WHERE t2.isrc = ti.isrc) END AS uploads
         FROM community_tracks ct LEFT JOIN track_identity ti ON ti.video_id = ct.video_id
         WHERE ? = '' OR lower(ct.title || ' ' || COALESCE(ct.artist,'') || ' ' || ct.video_id || ' ' ||
               COALESCE(ti.isrc,'') || ' ' || COALESCE(ti.title,'') || ' ' || COALESCE(ti.artist,'') || ' ' || COALESCE(ti.mbid,'')) LIKE ?
         ORDER BY ct.cached_at DESC, ct.video_id DESC LIMIT ?`,
      )
      .bind(q.trim(), like, Math.max(1, Math.min(limit, 1000)))
      .all<Row>();
    rows = r.results ?? [];
  } catch {
    return [];
  }
  return rows.map((r) => ({
    videoId: r.video_id,
    title: r.title,
    artist: r.artist,
    thumbnail: r.thumbnail,
    duration: r.duration,
    plays: r.plays,
    isrc: r.isrc,
    mbid: r.mbid,
    canonicalTitle: r.c_title,
    canonicalArtist: r.c_artist,
    identified: r.isrc
      ? "isrc"
      : r.id_source === "review" || r.id_source === "original" || r.id_source === "mix"
        ? r.id_source
        : r.id_source
          ? "nomatch"
          : "pending",
    uploads: r.uploads ?? 1,
  }));
}

/** How much of the catalogue is identified as a recording (the reporting coverage headline). */
export async function identityCoverage(db: D1Database): Promise<{ tracks: number; isrc: number; nomatch: number } | null> {
  try {
    const r = await db
      .prepare(
        `SELECT COUNT(*) AS tracks,
                SUM(CASE WHEN ti.isrc IS NOT NULL THEN 1 ELSE 0 END) AS isrc,
                SUM(CASE WHEN ti.video_id IS NOT NULL AND ti.isrc IS NULL THEN 1 ELSE 0 END) AS nomatch
         FROM community_tracks ct LEFT JOIN track_identity ti ON ti.video_id = ct.video_id`,
      )
      .first<{ tracks: number; isrc: number | null; nomatch: number | null }>();
    return r ? { tracks: r.tracks, isrc: r.isrc ?? 0, nomatch: r.nomatch ?? 0 } : null;
  } catch {
    return null;
  }
}

/** Every source video known to carry a recording: fingerprinted uploads plus the radio memo. */
export async function videosForIsrc(db: D1Database, isrc: string): Promise<string[]> {
  const out = new Set<string>();
  for (const sql of [
    "SELECT video_id FROM track_identity WHERE isrc = ?",
    "SELECT video_id FROM isrc_video WHERE isrc = ?",
  ]) {
    try {
      const r = await db.prepare(sql).bind(isrc).all<{ video_id: string }>();
      for (const x of r.results ?? []) if (x.video_id) out.add(x.video_id);
    } catch {
      /* table absent */
    }
  }
  return [...out];
}

/** Recent takedowns, newest first. */
export async function listTakedowns(db: D1Database, limit = 100): Promise<Takedown[]> {
  await ensureTakedownIsrc(db);
  const r = await db
    .prepare("SELECT id, video_id, reason, by_email, purged, ts, isrc, notice_id, lifted_at FROM takedowns ORDER BY ts DESC, id DESC LIMIT ?")
    .bind(Math.max(1, Math.min(limit, 500)))
    .all<Takedown>();
  return r.results ?? [];
}

export interface AdminUser {
  id: string;
  email: string | null;
  name: string | null;
  created_at: number;
  last_login: number;
  providers: string;
}

/** Fully remove an account (admin takedown). Delegates to the same complete cascade the
 *  self-serve delete uses (purgeAccount) so an admin delete no longer orphans the social
 *  tables — follows/blocks/rooms/sets/settings/library/stats/samples — the way the old
 *  four-table version did. R2 blob purge (set logs / samples) is the caller's concern. */
export async function deleteUser(db: D1Database, userId: string): Promise<{ r2Keys: string[] }> {
  return purgeAccount(db, userId); // returns R2 keys (sets/samples/avatar) for the caller to purge
}

/** Set an account's moderation status. 'banned'/'suspended' → currentUser() treats them as
 *  signed-out everywhere (no follow/post/room/invite); 'active' restores. A ban also drops their
 *  live sessions so the lock-out is immediate, not next-request. (0021) */
export async function setAccountStatus(db: D1Database, userId: string, status: "active" | "suspended" | "banned"): Promise<void> {
  try {
    await db.prepare("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'").run();
  } catch {
    /* column exists */
  }
  await db.prepare("UPDATE users SET status = ? WHERE id = ?").bind(status, userId).run();
  if (status !== "active") {
    await db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId).run();
    // Pull their avatar from public surfaces (the R2 blob is deleted by the admin route). For an
    // abuse ban this matters; reactivating won't restore it (they re-upload).
    await db.prepare("UPDATE users SET avatar_url = NULL WHERE id = ?").bind(userId).run();
  }
}

// NOTE: the YouTube *streaming cookie* path (the account-grade credential) was
// REMOVED ENTIRELY (2026-06-22) — client paste UI, client store, the Worker's
// x-htl-yt-cookie accept, and the server-side use are all gone. The residential
// relay now handles the datacenter bot wall, so a full Google session never has to
// transit the Worker (see docs/security-handoff.md Tier 3). The `user_cookies`
// table (migration 0006) is GONE too — dropped by migration 0027, because an empty
// table shaped like a credential store is an invitation, not a neutral leftover.

/** Accounts overview for the admin panel (with their linked services). */
export async function listUsers(db: D1Database, limit = 200): Promise<AdminUser[]> {
  const r = await db
    .prepare(
      `SELECT u.id, u.email, u.name, u.created_at, u.last_login,
              COALESCE(GROUP_CONCAT(c.provider), '') AS providers
       FROM users u LEFT JOIN connections c ON c.user_id = u.id
       GROUP BY u.id ORDER BY u.last_login DESC, u.id DESC LIMIT ?`,
    )
    .bind(Math.max(1, Math.min(limit, 1000)))
    .all<AdminUser>();
  return r.results ?? [];
}
