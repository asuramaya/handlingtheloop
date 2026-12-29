// Sampler GLOBAL pads (the 12 master-routed slots on the sampler strip): per-account
// uploaded audio clips. Bytes live in R2 at `samples/{userId}/{id}`; the user_samples
// table indexes them (one row per (user, pad) — uploading replaces the pad's old clip).
// Deck-region pads ("play X→Y" of a loaded track, 8 per deck) are positions only and live
// client-side, so they never touch this. Guards: ≤30s (client-validated, stored) and
// ≤12MB (enforced here — the real cap, since a Worker can't decode audio to check length).
import { readSessionId } from "./session";
import { userBySession, type D1Database, type User } from "./db";
import { json } from "./http";
import { inviteOwner } from "./db/rooms";
import { ensureSetsTable, getSet, setIdsSince } from "./db/sets";
import { ensureIdentityColumns, userByHandle } from "./db/identity";
import { relationship } from "./db/social";
import { foldHandle } from "./security";
import { STEM_DOWNLOAD_CONTENT_TYPE, DOWNLOAD_SAFE_HEADERS } from "./security";

export const MAX_SAMPLE_BYTES = 12 * 1024 * 1024; // 12 MB — fits a 30s 48k/24-bit lossless clip
export const MAX_SAMPLE_MS = 30_000;
// The 12 master-routed strip slots (g0..g11). `pad` is a free TEXT column keyed by
// (user, pad), so widening the set needs no migration — just accept the new ids.
const GLOBAL_PADS = new Set(Array.from({ length: 12 }, (_, i) => `g${i}`));
const MAX_NAME = 80;
/** ★ THE CLIP LIBRARY (operator, 2026-12-11: one pad matrix, "record mic samples and import into any
 *  given pad"). A kit pad that holds owned audio points at a CLIP by id; the clip is not tied to a slot,
 *  so its row's `pad` is `c:<id>` (unique per row, so UNIQUE(user, pad) never replaces one). A cap so a
 *  stuck recorder cannot fill R2: past it, an upload is refused until clips are deleted. */
export const MAX_CLIPS = 512;

// R2 binding (the worker's interface omits delete(); we need it for pad replace).
interface SampleBucket {
  get(key: string): Promise<{ body: ReadableStream; size: number; httpMetadata?: { contentType?: string } } | null>;
  put(key: string, value: ArrayBuffer | Uint8Array, opts?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  delete(key: string): Promise<void>;
}
// Minimal DjRoom namespace surface (structurally satisfied by the Worker's env.ROOM) — just enough
// to address a room by host id and ask whether a requester is a participant (#48).
interface RoomNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(req: Request): Promise<Response> };
}
export interface SampleEnv {
  DB?: D1Database;
  AUDIO?: SampleBucket;
  ROOM?: RoomNamespace; // to authorize a session GUEST fetching the HOST's clip (#48)
}

interface SampleRow {
  id: string;
  user_id: string; // the clip's owner — needed to authorize a non-owner (session-guest) audio fetch
  pad: string;
  name: string;
  r2_key: string;
  content_type: string | null;
  duration_ms: number | null;
  bytes: number | null;
  created_at: number;
}

// CREATE-IF-MISSING so the route works before the migration is applied to a live DB
// (mirrors ensureUserPlays in db.ts). Runs once per worker instance.
let ensured = false;
async function ensureUserSamples(db: D1Database): Promise<void> {
  if (ensured) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS user_samples (
         id TEXT PRIMARY KEY, user_id TEXT NOT NULL, pad TEXT NOT NULL,
         name TEXT NOT NULL, r2_key TEXT NOT NULL, content_type TEXT,
         duration_ms INTEGER, bytes INTEGER, created_at INTEGER NOT NULL,
         UNIQUE (user_id, pad))`,
    )
    .run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_user_samples_user ON user_samples(user_id)").run();
  ensured = true;
}

const dto = (r: SampleRow) => ({ id: r.id, pad: r.pad, name: r.name, durationMs: r.duration_ms, bytes: r.bytes, createdAt: r.created_at });

// A session GUEST may fetch the HOST's global sample clip: authorize by asking the host's DjRoom
// whether the requester is a JOINED participant. The acct is un-forgeable (the Worker stamps it on
// every socket from the authed session), so this can't be spoofed. Fails CLOSED on any error /
// missing binding (e.g. plain `vite` dev with no ROOM) — the owner path is unaffected.
async function isSessionMember(env: SampleEnv, ownerId: string, requesterId: string): Promise<boolean> {
  if (!env.ROOM || !ownerId || !requesterId) return false;
  if (ownerId === requesterId) return true; // the room's own host
  try {
    const stub = env.ROOM.get(env.ROOM.idFromName(`home:${ownerId}`));
    const res = await stub.fetch(new Request(`https://room/internal/ismember?acct=${encodeURIComponent(requesterId)}`));
    if (!res.ok) return false;
    return !!((await res.json()) as { member?: boolean }).member;
  } catch {
    return false;
  }
}

/**
 * ★ WHICH ROOM IS THE REQUESTER IN? The same selector the room socket used (worker/index.ts): `jam=@handle`
 * (a friend's session), `join=<code>` (an invite), or neither (their own home room). Resolved the same way,
 * to the room's HOST account id. A clip any member loaded onto a kit pad is then readable by every member,
 * and by nobody else: both the clip's owner and the requester must be in that room (or be its host).
 */
async function roomHostOf(url: URL, env: SampleEnv, user: User): Promise<string | null> {
  const jam = (url.searchParams.get("jam") || "").trim();
  const code = (url.searchParams.get("join") || "").trim();
  if (!env.DB) return null;
  if (jam) {
    await ensureIdentityColumns(env.DB);
    const u = await userByHandle(env.DB, foldHandle(jam));
    return u?.id ?? null;
  }
  if (code) return inviteOwner(env.DB, code);
  return user.id;
}

/**
 * ★ A PUBLISHED SET'S PADS PLAY FOR ITS VIEWERS (operator, 2026-12-21). A set is watched by anyone, signed in
 * or not, and its pads may hold uploaded clips: `?set=<id>` serves a clip to them when that set is published
 * (or is the requester's own draft) AND its recording names that clip. Nothing else of the owner's opens.
 */
async function setUsesClip(env: SampleEnv, setId: string, clipId: string, requesterId: string | null): Promise<boolean> {
  if (!env.DB || !env.AUDIO || !/^[\w-]{6,40}$/.test(setId) || !/^[\w-]{6,64}$/.test(clipId)) return false;
  await ensureSetsTable(env.DB);
  const set = await getSet(env.DB, setId);
  if (!set || (set.status !== "published" && set.hostId !== requesterId)) return false;
  const log = await env.AUDIO.get(`sets/${set.id}.json`);
  if (!log) return false;
  return namesClip(await new Response(log.body).text(), clipId);
}

/** Does a recorded log use this clip? A kit pad's source, or (sets from before the sampler merge) a press of a GLBL pad. */
const namesClip = (log: string, clipId: string): boolean => log.includes(`"clip:${clipId}"`) || log.includes(`"sampleId":"${clipId}"`);

/**
 * ★ A RECORDED SET KEEPS ITS SOUNDS (operator, 2026-12-22). Removing a clip erased its audio at once, and every
 * set that played it went silent there for good (a June set's air horn). So a clip a set names is not erased:
 * its row leaves its slot and stays a library clip. Any host's set counts (a guest's clip is on the room's
 * pads), but only one recorded after the clip was made. Unsure (unreadable, or too many to read) = in use.
 * Deleting the account still erases everything (purgeAccount).
 */
const MAX_SETS_READ = 100;
async function usedByASet(env: SampleEnv, clip: Pick<SampleRow, "id" | "created_at">): Promise<boolean> {
  if (!env.DB || !env.AUDIO) return true;
  try {
    await ensureSetsTable(env.DB);
    const ids = await setIdsSince(env.DB, clip.created_at, MAX_SETS_READ + 1);
    for (const id of ids.slice(0, MAX_SETS_READ)) {
      const log = await env.AUDIO.get(`sets/${id}.json`);
      if (log && namesClip(await new Response(log.body).text(), clip.id)) return true;
    }
    return ids.length > MAX_SETS_READ;
  } catch {
    return true;
  }
}

/** Remove a clip: its audio and row, or only its slot when a set still plays it. Returns whether it was kept. */
async function removeClip(env: SampleEnv, db: D1Database, bucket: SampleBucket, clip: Pick<SampleRow, "id" | "user_id" | "r2_key" | "created_at">): Promise<boolean> {
  if (await usedByASet(env, clip)) {
    await db.prepare("UPDATE user_samples SET pad = ? WHERE id = ? AND user_id = ?").bind(`c:${clip.id}`, clip.id, clip.user_id).run();
    return true;
  }
  await bucket.delete(clip.r2_key).catch(() => {});
  await db.prepare("DELETE FROM user_samples WHERE id = ? AND user_id = ?").bind(clip.id, clip.user_id).run();
  return false;
}

/**
 * ★ A LIVE BROADCAST'S PADS PLAY FOR ITS LISTENERS (operator, 2026-12-25). They tune in by @handle, signed in or
 * not, and never join, so `?room=<handle>` serves them a clip while that room is public AND its board has
 * that clip on it (the room answers both). A block shuts them out, as it does from the room itself.
 */
async function broadcastPlaysClip(env: SampleEnv, handle: string, clipId: string, requesterId: string | null): Promise<boolean> {
  if (!env.DB || !env.ROOM || !handle) return false;
  await ensureIdentityColumns(env.DB);
  const host = await userByHandle(env.DB, foldHandle(handle));
  if (!host) return false;
  if (requesterId && requesterId !== host.id) {
    const rel = await relationship(env.DB, requesterId, host.id);
    if (rel.blocking || rel.blockedBy) return false;
  }
  const stub = env.ROOM.get(env.ROOM.idFromName(`home:${host.id}`));
  const res = await stub.fetch(new Request(`https://room/internal/plays-clip?id=${encodeURIComponent(clipId)}`));
  return res.ok && !!((await res.json()) as { plays?: boolean }).plays;
}

/** Routes under /api/samples (all account-gated, but for a published set's or a live broadcast's clips). Returns null if the path isn't ours.
 *   GET    /api/samples            → list the signed-in user's global-pad samples
 *   POST   /api/samples?pad&name&durationMs  (raw audio body) → upload, replacing the pad
 *   POST   /api/samples?clip=1&name&durationMs  (raw audio body) → a new LIBRARY clip (no pad)
 *   GET    /api/samples/:id/audio[?jam|join|set|room]  → the clip's bytes (owner, a member of the room it's used in,
 *                                            a viewer of the published set that plays it,
 *                                            or a listener of the live broadcast whose board has it)
 *   PATCH  /api/samples/:id        → a GLBL slot's clip becomes a library clip (pad g<n> → c:<id>)
 *   DELETE /api/samples/:id        → remove the clip (R2 + index); kept, off its slot, while a set plays it */
export async function handleSampleRoute(url: URL, req: Request, env: SampleEnv): Promise<Response | null> {
  if (url.pathname !== "/api/samples" && !url.pathname.startsWith("/api/samples/")) return null;
  if (!env.DB || !env.AUDIO) return json(503, { error: "storage unavailable" });

  const sid = readSessionId(req);
  const user: User | null = sid ? await userBySession(env.DB, sid) : null;
  const clipPath = /^\/api\/samples\/([^/]+)\/audio$/.exec(url.pathname);
  const setId = (url.searchParams.get("set") || "").trim();
  const viaSet = req.method === "GET" && !!clipPath && !!setId && (await setUsesClip(env, setId, clipPath[1], user?.id ?? null).catch(() => false));
  const roomHandle = (url.searchParams.get("room") || "").trim();
  const viaRoom = req.method === "GET" && !!clipPath && !!roomHandle && !viaSet && (await broadcastPlaysClip(env, roomHandle, clipPath[1], user?.id ?? null).catch(() => false));
  if (!user && !viaSet && !viaRoom) return json(401, { error: "sign in first" });
  await ensureUserSamples(env.DB);
  const db = env.DB;
  const bucket = env.AUDIO;

  // /api/samples/:id  and  /api/samples/:id/audio
  const sub = url.pathname.slice("/api/samples".length); // "" | "/:id" | "/:id/audio"
  if (sub) {
    const parts = sub.split("/").filter(Boolean); // [":id"] | [":id","audio"]
    const id = parts[0];
    const wantAudio = parts[1] === "audio";
    // The audio BYTES may be served to a session GUEST (the host's clip), so look the row up
    // owner-AGNOSTICALLY for that path and authorize via room membership below. Metadata + DELETE
    // stay strictly owner-scoped — the user_id bind turns a non-owner's row into a 404.
    const row = wantAudio
      ? await db.prepare("SELECT id, user_id, pad, name, r2_key, content_type, duration_ms, bytes, created_at FROM user_samples WHERE id = ?").bind(id).first<SampleRow>()
      : await db.prepare("SELECT id, user_id, pad, name, r2_key, content_type, duration_ms, bytes, created_at FROM user_samples WHERE id = ? AND user_id = ?").bind(id, user?.id ?? "").first<SampleRow>();
    if (!row) return json(404, { error: "not found" });

    if (wantAudio) {
      if (req.method !== "GET") return json(405, { error: "GET only" });
      // Owner always; otherwise the requester must be a JOINED participant of the owner's session.
      // ★ Or both are in the room the requester names (roomHostOf): a kit pad's clip is played by the
      // whole room, whoever loaded it. Without a room it is the old rule: a guest of the owner's room.
      const allowed = async (u: User): Promise<boolean> => {
        if (row.user_id === u.id) return true;
        const host = await roomHostOf(url, env, u).catch(() => null);
        if (host && (await isSessionMember(env, host, row.user_id)) && (await isSessionMember(env, host, u.id))) return true;
        return isSessionMember(env, row.user_id, u.id);
      };
      if (!viaSet && !viaRoom && !(user && (await allowed(user)))) {
        return json(403, { error: "not a participant of this clip's session" });
      }
      const obj = await bucket.get(row.r2_key);
      if (!obj) return json(404, { error: "audio missing" });
      // Never replay the uploader's stored Content-Type. A sample is owner-scoped, but it's still
      // served from our origin, so a clip stored as text/html or image/svg+xml would be self-XSS.
      // Pin a fixed opaque type + nosniff + attachment (the same posture as cached stems —
      // server/security.ts); the client fetches the bytes and decodes via Web Audio, which sniffs
      // the container header and ignores the Content-Type entirely (see useSampler.ts).
      return new Response(obj.body, {
        headers: {
          "content-type": STEM_DOWNLOAD_CONTENT_TYPE,
          "content-length": String(obj.size),
          "cache-control": "private, max-age=31536000",
          ...DOWNLOAD_SAFE_HEADERS,
        },
      });
    }
    if (!user) return json(401, { error: "sign in first" }); // a set or a broadcast opens the audio and nothing else
    // ★ A GLBL SLOT'S CLIP BECOMES A LIBRARY CLIP (the sampler merge, 2026-12-11: GLBL is gone and its
    // sounds move onto kit pads). Its row's pad turns from `g<n>` into `c:<id>`, so it is no longer a slot.
    if (req.method === "PATCH") {
      await db.prepare("UPDATE user_samples SET pad = ? WHERE id = ? AND user_id = ?").bind(`c:${id}`, id, user.id).run();
      return json(200, { ...dto(row), pad: `c:${id}` });
    }
    if (req.method === "DELETE") {
      const kept = await removeClip(env, db, bucket, row);
      return json(200, { ok: true, ...(kept ? { kept: true } : {}) });
    }
    return json(405, { error: "method not allowed" });
  }

  if (!user) return json(401, { error: "sign in first" });
  // /api/samples
  if (req.method === "GET") {
    const res = await db
      .prepare("SELECT id, user_id, pad, name, r2_key, content_type, duration_ms, bytes, created_at FROM user_samples WHERE user_id = ? ORDER BY pad")
      .bind(user.id)
      .all<SampleRow>();
    return json(200, { samples: (res.results ?? []).map(dto) });
  }

  if (req.method === "POST") {
    const clip = url.searchParams.get("clip") === "1";
    const id = crypto.randomUUID();
    const pad = clip ? `c:${id}` : url.searchParams.get("pad") || "";
    if (!clip && !GLOBAL_PADS.has(pad)) return json(400, { error: "bad pad" });
    if (clip) {
      const n = await db.prepare("SELECT COUNT(*) AS n FROM user_samples WHERE user_id = ?").bind(user.id).first<{ n: number }>();
      if ((n?.n ?? 0) >= MAX_CLIPS) return json(409, { error: `clip library is full (${MAX_CLIPS})` });
    }
    const name = (url.searchParams.get("name") || "Sample").slice(0, MAX_NAME);
    const durationMs = Math.round(Number(url.searchParams.get("durationMs")) || 0);
    if (durationMs <= 0 || durationMs > MAX_SAMPLE_MS) return json(400, { error: `sample must be ≤ ${MAX_SAMPLE_MS / 1000}s` });

    const buf = await req.arrayBuffer();
    if (buf.byteLength === 0) return json(400, { error: "empty upload" });
    if (buf.byteLength > MAX_SAMPLE_BYTES) return json(413, { error: `sample must be ≤ ${Math.round(MAX_SAMPLE_BYTES / 1024 / 1024)} MB` });
    const contentType = req.headers.get("content-type") || "audio/wav";

    // Replace whatever was on this pad. A library clip has none.
    const prev = await db.prepare("SELECT id, user_id, r2_key, created_at FROM user_samples WHERE user_id = ? AND pad = ?").bind(user.id, pad).first<SampleRow>();
    if (prev) await removeClip(env, db, bucket, prev);

    const r2Key = `samples/${user.id}/${id}`;
    const createdAt = Date.now();
    await bucket.put(r2Key, buf, { httpMetadata: { contentType } });
    await db
      .prepare("INSERT INTO user_samples (id, user_id, pad, name, r2_key, content_type, duration_ms, bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .bind(id, user.id, pad, name, r2Key, contentType, durationMs, buf.byteLength, createdAt)
      .run();
    return json(200, { id, pad, name, durationMs, bytes: buf.byteLength, createdAt });
  }

  return json(405, { error: "method not allowed" });
}
