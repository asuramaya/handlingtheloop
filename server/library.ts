// THE SOUND LIBRARY — an account's sounds, gathered off the sampler and out of songs (operator ruling
// 2026-12-01, decision 929a81ea: "account native so we can keep the multiplayer working"; the library
// feeds the 8×16 kits). A sound is a REFERENCE, never audio: which track, which seconds, which stems,
// its tempo, a name, tags. That is how the song already holds its clips (docs/daw-layer.md §6 I1) —
// each device derives the audio itself from the track — so a library needs no upload, follows the
// account to every device, and plays in a room exactly as a song clip does.
//
//   GET    /api/library        → this account's sounds (newest first)
//   POST   /api/library        → add one  { name, source: {videoId,start,end,stems?}, srcBpm?, tags? }
//   PATCH  /api/library/:id    → rename / retag  { name?, tags? }
//   DELETE /api/library/:id    → remove it
import { readSessionId } from "./session";
import { userBySession, type D1Database } from "./db";
import { json } from "./http";
import { normalizeFx } from "../src/htl/studio/source";

export const MAX_LIBRARY = 2000; // sounds per account
const MAX_NAME = 80;
const MAX_TAGS = 8;
const MAX_TAG = 24;
const MAX_SPAN_SEC = 30; // a sound is a hit or a loop, not a song
const STEMS = ["drums", "bass", "vocals", "other"] as const;

export interface LibraryEnv {
  DB?: D1Database;
}

interface Row {
  id: string;
  name: string;
  source_json: string;
  src_bpm: number | null;
  tags: string;
  created_at: number;
}

export interface LibrarySound {
  id: string;
  name: string;
  source: { videoId: string; start: number; end: number; stems?: string[]; fx?: unknown };
  srcBpm?: number;
  tags: string[];
  createdAt: number;
}

// ★ `user_sounds`, NOT `user_library` (2026-12-07). This table was first named user_library — the
// name migration 0018 already gives the Collection blob (user_id PRIMARY KEY, data, updated_at).
// CREATE TABLE IF NOT EXISTS then silently kept 0018's table, and the index on (user_id, created_at)
// failed, so on any database with 0018 this route could never store a sound; on a fresh one where
// this ran first, library sync broke instead. Its own name, and a test that builds 0018 first.
let ensured = false;
export async function ensureLibrary(db: D1Database): Promise<void> {
  if (ensured) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS user_sounds (
         id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, source_json TEXT NOT NULL,
         src_bpm REAL, tags TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`,
    )
    .run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_user_sounds_user ON user_sounds(user_id, created_at)").run();
  ensured = true;
}
/** Tests reset the once-per-instance guard (each test has a fresh database). */
export const _resetLibraryEnsured = () => void (ensured = false);

const dto = (r: Row): LibrarySound => {
  const source = JSON.parse(r.source_json) as LibrarySound["source"];
  return { id: r.id, name: r.name, source, ...(r.src_bpm ? { srcBpm: r.src_bpm } : {}), tags: r.tags ? r.tags.split(",") : [], createdAt: r.created_at };
};

/** A client's sound, validated — or the reason it is not one. */
export function cleanSound(v: unknown): { ok: true; name: string; source: LibrarySound["source"]; srcBpm: number | null; tags: string[] } | { ok: false; error: string } {
  const o = (v ?? {}) as Record<string, unknown>;
  const s = (o.source ?? {}) as Record<string, unknown>;
  const videoId = typeof s.videoId === "string" ? s.videoId : "";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(videoId)) return { ok: false, error: "source.videoId" };
  const start = Number(s.start);
  const end = Number(s.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || !(end > start) || end - start > MAX_SPAN_SEC) return { ok: false, error: "source span" };
  const stems = Array.isArray(s.stems) ? STEMS.filter((n) => (s.stems as unknown[]).includes(n)) : [];
  const name = typeof o.name === "string" ? o.name.trim().slice(0, MAX_NAME) : "";
  if (!name) return { ok: false, error: "name" };
  const bpm = Number(o.srcBpm);
  const srcBpm = Number.isFinite(bpm) && bpm >= 20 && bpm <= 400 ? Math.round(bpm * 1000) / 1000 : null;
  const tags = cleanTags(o.tags);
  const us = (x: number) => Math.round(x * 1e6) / 1e6;
  // The sound's printed effects (studio/source.ts FxPrint) — kept, canonical and bounded, so a saved
  // sound plays back the way it was heard.
  const fx = normalizeFx(s.fx);
  if (fx && JSON.stringify(fx).length > 8192) return { ok: false, error: "source.fx" };
  return { ok: true, name, source: { videoId, start: us(start), end: us(end), ...(stems.length && stems.length < STEMS.length ? { stems } : {}), ...(fx ? { fx } : {}) }, srcBpm, tags };
}

function cleanTags(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const t of v) {
    const s = typeof t === "string" ? t.trim().toLowerCase().replace(/[^a-z0-9 _-]/g, "").slice(0, MAX_TAG) : "";
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

/** The routes for account `userId` (auth already done) — the part a test can run against a database. */
export async function libraryRoute(db: D1Database, userId: string, method: string, sub: string, body: () => Promise<unknown>, now = Date.now(), newId: () => string = () => crypto.randomUUID()): Promise<Response> {
  await ensureLibrary(db);
  const id = sub.split("/").filter(Boolean)[0];
  if (!id) {
    if (method === "GET") {
      const r = await db.prepare("SELECT id, name, source_json, src_bpm, tags, created_at FROM user_sounds WHERE user_id = ? ORDER BY created_at DESC LIMIT ?").bind(userId, MAX_LIBRARY).all<Row>();
      return json(200, { sounds: (r.results ?? []).map(dto) });
    }
    if (method === "POST") {
      const c = cleanSound(await body().catch(() => null));
      if (!c.ok) return json(400, { error: `bad ${c.error}` });
      const n = await db.prepare("SELECT COUNT(*) AS n FROM user_sounds WHERE user_id = ?").bind(userId).first<{ n: number }>();
      if ((n?.n ?? 0) >= MAX_LIBRARY) return json(409, { error: "library full" });
      const sid = newId();
      await db
        .prepare("INSERT INTO user_sounds (id, user_id, name, source_json, src_bpm, tags, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(sid, userId, c.name, JSON.stringify(c.source), c.srcBpm, c.tags.join(","), now)
        .run();
      return json(200, { sound: dto({ id: sid, name: c.name, source_json: JSON.stringify(c.source), src_bpm: c.srcBpm, tags: c.tags.join(","), created_at: now }) });
    }
    return json(405, { error: "GET or POST" });
  }
  const row = await db.prepare("SELECT id, name, source_json, src_bpm, tags, created_at FROM user_sounds WHERE id = ? AND user_id = ?").bind(id, userId).first<Row>();
  if (!row) return json(404, { error: "not found" });
  if (method === "DELETE") {
    await db.prepare("DELETE FROM user_sounds WHERE id = ? AND user_id = ?").bind(id, userId).run();
    return json(200, { ok: true });
  }
  if (method === "PATCH") {
    const o = ((await body().catch(() => null)) ?? {}) as Record<string, unknown>;
    const name = typeof o.name === "string" && o.name.trim() ? o.name.trim().slice(0, MAX_NAME) : row.name;
    const tags = o.tags !== undefined ? cleanTags(o.tags).join(",") : row.tags;
    await db.prepare("UPDATE user_sounds SET name = ?, tags = ? WHERE id = ? AND user_id = ?").bind(name, tags, id, userId).run();
    return json(200, { sound: dto({ ...row, name, tags }) });
  }
  return json(405, { error: "PATCH or DELETE" });
}

/** /api/library (account-gated). Null when the path is not ours. */
export async function handleLibraryRoute(url: URL, req: Request, env: LibraryEnv): Promise<Response | null> {
  if (url.pathname !== "/api/library" && !url.pathname.startsWith("/api/library/")) return null;
  if (!env.DB) return json(503, { error: "storage unavailable" });
  const sid = readSessionId(req);
  const user = sid ? await userBySession(env.DB, sid) : null;
  if (!user) return json(401, { error: "sign in first" });
  return libraryRoute(env.DB, user.id, req.method, url.pathname.slice("/api/library".length), () => req.json());
}
