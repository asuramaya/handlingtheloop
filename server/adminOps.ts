// Admin operations routes: rooms, sets, account search / detail, health, stem-cache purge by model,
// and ledger retention. Every write is audit-logged.
import {
  type D1Database,
  accountDetail,
  adminRooms,
  adminSets,
  closeRoom,
  compactPeriod,
  getIdentitiesByIds,
  healthSnapshot,
  latestReport,
  logAdminAction,
  searchAccounts,
  unpublishSet,
} from "./db";
import { PLAY_THRESHOLD_SECONDS } from "./usageReport";
import { json } from "./http";

interface OpsR2 {
  list(opts?: { prefix?: string; limit?: number; cursor?: string }): Promise<{ objects: { key: string; size: number }[]; truncated: boolean; cursor?: string }>;
  delete(keys: string | string[]): Promise<void>;
}

const MODEL = /^[A-Za-z0-9._-]{1,64}$/;

export async function handleOpsRoutes(req: Request, url: URL, db: D1Database, r2: OpsR2, email: string): Promise<Response | null> {
  const p = url.pathname;

  if (req.method === "GET" && p === "/api/health") return json(200, await healthSnapshot(db));

  // --- rooms
  if (req.method === "GET" && p === "/api/rooms") return json(200, { rooms: await adminRooms(db) });
  if (req.method === "POST" && p === "/api/rooms/unlist") {
    const b = (await req.json().catch(() => ({}))) as { hostId?: string };
    if (!b.hostId) return json(400, { error: "missing hostId" });
    // Takes the room off the public directory. The live session itself runs in the host's Durable
    // Object; ending it is a ban (Accounts), which also drops the host's sessions.
    await closeRoom(db, b.hostId);
    await logAdminAction(db, email, "room.unlist", b.hostId);
    return json(200, { ok: true });
  }

  // --- sets (with each tracklist entry's recording, so a set can be judged by what it plays)
  if (req.method === "GET" && p === "/api/sets") {
    const s = url.searchParams.get("status");
    const sets = await adminSets(db, s === "published" || s === "draft" ? s : null);
    const vids = new Set<string>();
    const lists = sets.map((x) => {
      try {
        const t = JSON.parse(x.tracklist || "[]") as { videoId?: string; title?: string; artist?: string }[];
        for (const e of t) if (e.videoId) vids.add(e.videoId);
        return t;
      } catch {
        return [];
      }
    });
    const ids = new Map<string, string | null>();
    const all = [...vids];
    for (let i = 0; i < all.length; i += 100) {
      for (const r of await getIdentitiesByIds(db, all.slice(i, i + 100)).catch(() => [])) ids.set(r.video_id, r.isrc);
    }
    return json(200, {
      sets: sets.map((x, i) => ({
        ...x,
        tracklist: undefined,
        tracks: lists[i].map((e) => ({ videoId: e.videoId ?? null, title: e.title ?? null, artist: e.artist ?? null, isrc: e.videoId ? (ids.get(e.videoId) ?? null) : null })),
      })),
    });
  }
  if (req.method === "POST" && p === "/api/sets/unpublish") {
    const b = (await req.json().catch(() => ({}))) as { id?: string };
    if (!b.id) return json(400, { error: "missing id" });
    const changed = await unpublishSet(db, b.id);
    if (changed) await logAdminAction(db, email, "set.unpublish", b.id);
    return json(200, { ok: true, changed });
  }

  // --- accounts
  if (req.method === "GET" && p === "/api/accounts") {
    const q = url.searchParams.get("q") || "";
    const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
    return json(200, { accounts: await searchAccounts(db, q, 100, offset), offset });
  }
  if (req.method === "GET" && p === "/api/account") {
    const id = url.searchParams.get("id");
    if (!id) return json(400, { error: "missing id" });
    return json(200, await accountDetail(db, id));
  }

  // --- stem cache, by separation model (s/<model>/<video>/<stem>): retire an old model's stems
  if (req.method === "POST" && p === "/api/storage/purge-stems") {
    const b = (await req.json().catch(() => ({}))) as { model?: string; confirm?: string };
    if (!b.model || !MODEL.test(b.model)) return json(400, { error: "bad model" });
    if (b.confirm !== b.model) return json(400, { error: "type the model name to confirm" });
    let deleted = 0;
    let bytes = 0;
    let cursor: string | undefined;
    do {
      const page = await r2.list({ prefix: `s/${b.model}/`, limit: 1000, cursor });
      if (page.objects.length) {
        await r2.delete(page.objects.map((o) => o.key));
        deleted += page.objects.length;
        bytes += page.objects.reduce((s, o) => s + (o.size || 0), 0);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    await logAdminAction(db, email, "storage.purge-stems", b.model, { deleted, bytes });
    return json(200, { ok: true, deleted, bytes });
  }

  // --- retention: compact a CLOSED month's raw ledger rows into monthly totals
  if (req.method === "POST" && p === "/api/usage/compact") {
    const b = (await req.json().catch(() => ({}))) as { period?: string };
    if (!b.period || !/^\d{4}-(0[1-9]|1[0-2])$/.test(b.period)) return json(400, { error: "period is YYYY-MM" });
    if (!(await latestReport(db, b.period))) return json(400, { error: "close the month first: its frozen report is what remains" });
    const r = await compactPeriod(db, b.period, PLAY_THRESHOLD_SECONDS);
    await logAdminAction(db, email, "usage.compact", b.period, r);
    return json(200, { ok: true, ...r });
  }
  return null;
}
