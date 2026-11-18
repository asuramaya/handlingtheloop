// Admin identification routes (the Identify tab): the queue of unidentified catalogue tracks,
// ranked by how much they were HEARD (so identifying them improves the usage report most), and the
// actions a human takes on it. Every change is audit-logged; every accepted ISRC is checked
// against the takedown list (stay-down).
import {
  type D1Database,
  NO_RECORDING_KINDS,
  clearIdentity,
  deleteCommunityTrack,
  getCommunityTrack,
  getTrackId,
  identificationQueue,
  isTakenDown,
  logAdminAction,
  saveIdentification,
  setManualIdentity,
} from "./db";
import { identifyTrack } from "./identify/engine";
import { cleanIsrcCode, type IdCandidate } from "./identify/consensus";
import { tidalClientToken, tidalCreds } from "./tidalAuth";
import { json } from "./http";

interface R2Del {
  delete(keys: string | string[]): Promise<void>;
}
export interface IdentifyEnv {
  DB: D1Database;
  AUDIO: R2Del;
  TIDAL_CLIENT_ID?: string;
  TIDAL_CLIENT_SECRET?: string;
}

const isVideoId = (v: unknown): v is string => typeof v === "string" && /^[\w-]{11}$/.test(v);

async function tidalToken(env: IdentifyEnv): Promise<string | null> {
  const creds = tidalCreds(env);
  return creds ? tidalClientToken(creds).catch(() => null) : null;
}

/** Run the engine for one catalogue track and store the verdict. */
async function runOne(env: IdentifyEnv, videoId: string, token: string | null) {
  const row = await getCommunityTrack(env.DB, videoId);
  if (!row) return { videoId, error: "not in catalogue" };
  const r = await identifyTrack({ title: row.title, channel: row.artist, duration: row.duration || null }, { tidalToken: token });
  const stored = await saveIdentification(env.DB, videoId, r);
  const purged = await stayDown(env, videoId);
  return { videoId, decision: r.verdict.decision, isrc: r.verdict.chosen?.isrc ?? null, confidence: r.verdict.chosen?.confidence ?? null, sources: r.verdict.chosen?.sources ?? [], stored, purged };
}

/** An upload now known to carry a taken-down recording leaves the catalogue and the cache. */
async function stayDown(env: IdentifyEnv, videoId: string): Promise<boolean> {
  if (!(await isTakenDown(env.DB, videoId))) return false;
  await deleteCommunityTrack(env.DB, videoId);
  await env.AUDIO.delete([`a/${videoId}`, `m/${videoId}`]).catch(() => {});
  return true;
}

export async function handleIdentifyRoutes(req: Request, url: URL, env: IdentifyEnv, email: string): Promise<Response | null> {
  const p = url.pathname;
  if (!p.startsWith("/api/ident/")) return null;

  if (req.method === "GET" && p === "/api/ident/queue") {
    const period = url.searchParams.get("period") || new Date().toISOString().slice(0, 7);
    const s = url.searchParams.get("state");
    const state = s === "pending" || s === "review" || s === "none" ? s : null;
    const rows = await identificationQueue(env.DB, /^\d{4}-\d{2}$/.test(period) ? period : new Date().toISOString().slice(0, 7), 200, state);
    return json(200, {
      queue: rows.map((r) => ({ ...r, candidates: r.candidates ? (JSON.parse(r.candidates) as IdCandidate[]) : [] })),
    });
  }

  if (req.method === "POST" && p === "/api/ident/run") {
    const b = (await req.json().catch(() => ({}))) as { videoId?: string };
    if (!isVideoId(b.videoId)) return json(400, { error: "bad videoId" });
    const out = await runOne(env, b.videoId, await tidalToken(env));
    await logAdminAction(env.DB, email, "ident.run", b.videoId, out);
    return json(200, out);
  }

  // A batch over the top of the queue (never-checked first). Sequential: MusicBrainz allows one
  // request a second, so eight tracks take roughly twenty seconds.
  if (req.method === "POST" && p === "/api/ident/batch") {
    const b = (await req.json().catch(() => ({}))) as { limit?: number; period?: string };
    const limit = Math.max(1, Math.min(Number(b.limit) || 8, 12));
    const period = typeof b.period === "string" && /^\d{4}-\d{2}$/.test(b.period) ? b.period : new Date().toISOString().slice(0, 7);
    const rows = (await identificationQueue(env.DB, period, 200)).filter((r) => !r.checkedAt).slice(0, limit);
    const token = await tidalToken(env);
    const results = [];
    for (const r of rows) results.push(await runOne(env, r.videoId, token));
    await logAdminAction(env.DB, email, "ident.batch", null, {
      n: results.length,
      identified: results.filter((x) => "decision" in x && x.decision === "isrc").length,
    });
    return json(200, { results });
  }

  // A human's decision: accept a stored candidate, set an ISRC by hand, mark the upload as having
  // no catalogue recording (an original / a DJ mix), or clear the row so the engine runs again.
  if (req.method === "POST" && p === "/api/ident/set") {
    const b = (await req.json().catch(() => ({}))) as {
      videoId?: string; candidate?: number; isrc?: string; title?: string; artist?: string; kind?: string; clear?: boolean;
    };
    if (!isVideoId(b.videoId)) return json(400, { error: "bad videoId" });
    const v = b.videoId;
    if (b.clear) {
      await clearIdentity(env.DB, v);
      await logAdminAction(env.DB, email, "ident.clear", v);
      return json(200, { ok: true });
    }
    if (b.kind) {
      if (!(NO_RECORDING_KINDS as readonly string[]).includes(b.kind)) return json(400, { error: "kind is original or mix" });
      await setManualIdentity(env.DB, v, { kind: b.kind as (typeof NO_RECORDING_KINDS)[number] });
      await logAdminAction(env.DB, email, "ident.mark", v, { kind: b.kind });
      return json(200, { ok: true });
    }
    let chosen: { isrc: string; title?: string | null; artist?: string | null; mbid?: string | null; label?: string | null } | null = null;
    if (typeof b.candidate === "number") {
      const row = await getTrackId(env.DB, v);
      const c = (row?.candidates ? (JSON.parse(row.candidates) as IdCandidate[]) : [])[b.candidate];
      const isrc = cleanIsrcCode(c?.isrc);
      if (!c || !isrc) return json(400, { error: "no such candidate" });
      chosen = { isrc, title: c.title, artist: c.artist, mbid: c.mbid, label: c.label ?? null };
    } else {
      const isrc = cleanIsrcCode(b.isrc);
      if (!isrc) return json(400, { error: "bad isrc" });
      chosen = { isrc, title: b.title?.slice(0, 200) || null, artist: b.artist?.slice(0, 200) || null };
    }
    await setManualIdentity(env.DB, v, chosen);
    const purged = await stayDown(env, v);
    await logAdminAction(env.DB, email, "ident.set", v, { ...chosen, purged });
    return json(200, { ok: true, isrc: chosen.isrc, purged });
  }

  // Look a recording up by hand (title / artist / length) without storing anything.
  if (req.method === "POST" && p === "/api/ident/lookup") {
    const b = (await req.json().catch(() => ({}))) as { title?: string; artist?: string; duration?: number };
    if (!b.title) return json(400, { error: "missing title" });
    const r = await identifyTrack(
      { title: `${b.artist ? b.artist + " - " : ""}${b.title}`.slice(0, 300), channel: b.artist ?? null, duration: Number(b.duration) || null },
      { tidalToken: await tidalToken(env) },
    );
    return json(200, { decision: r.verdict.decision, candidates: r.candidates });
  }
  return json(404, { error: "not found" });
}
