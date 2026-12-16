// THE KIT FOLLOWS THE ACCOUNT (operator, 2026-12-11: the 8×16 pad matrix "carries over song to song, tied
// to account"; decision a3566973). The board's kit lives in its song document (one stamped field per pad,
// src/htl/studio/arrangement.ts); this stores an account's copy of those fields so every device of the
// account starts from the same pads. It is merged, never overwritten: two devices that both changed pads
// keep each one's latest, per pad, by the document's own rule (mergeKitOps). Pads are references (a track
// slice, or a clip id from /api/samples), so this is small: ≤ 128 fields.
//
//   GET /api/kit  → { ops }   this account's kit fields
//   PUT /api/kit  { ops }     merge these in → { ops } the merged kit
import { readSessionId } from "./session";
import { userBySession, type D1Database, type User } from "./db";
import { json } from "./http";
import { mergeKitOps, type Op } from "../src/htl/studio/arrangement";

export const MAX_KIT_BYTES = 256 * 1024;

let ensured = false;
async function ensureUserKit(db: D1Database): Promise<void> {
  if (ensured) return;
  await db.prepare("CREATE TABLE IF NOT EXISTS user_kit (user_id TEXT PRIMARY KEY, ops TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
  ensured = true;
}

async function stored(db: D1Database, userId: string): Promise<Op[]> {
  const row = await db.prepare("SELECT ops FROM user_kit WHERE user_id = ?").bind(userId).first<{ ops: string }>();
  try {
    return row ? mergeKitOps(JSON.parse(row.ops) as Op[]) : [];
  } catch {
    return [];
  }
}

export async function handleKitRoute(url: URL, req: Request, env: { DB?: D1Database }): Promise<Response | null> {
  if (url.pathname !== "/api/kit") return null;
  if (!env.DB) return json(503, { error: "storage unavailable" });
  const sid = readSessionId(req);
  const user: User | null = sid ? await userBySession(env.DB, sid) : null;
  if (!user) return json(401, { error: "sign in first" });
  await ensureUserKit(env.DB);
  if (req.method === "GET") return json(200, { ops: await stored(env.DB, user.id) });
  if (req.method === "PUT") {
    const raw = await req.text();
    if (raw.length > MAX_KIT_BYTES) return json(413, { error: "kit too large" });
    let incoming: Op[];
    try {
      const body = JSON.parse(raw) as { ops?: unknown };
      if (!Array.isArray(body.ops)) return json(400, { error: "ops must be an array" });
      incoming = body.ops as Op[];
    } catch {
      return json(400, { error: "bad json" });
    }
    const merged = mergeKitOps(await stored(env.DB, user.id), incoming);
    const text = JSON.stringify(merged);
    if (text.length > MAX_KIT_BYTES) return json(413, { error: "kit too large" });
    await env.DB.prepare("INSERT INTO user_kit (user_id, ops, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET ops = excluded.ops, updated_at = excluded.updated_at")
      .bind(user.id, text, Date.now())
      .run();
    return json(200, { ops: merged });
  }
  return json(405, { error: "method not allowed" });
}
