// The admin surface for admin.handlingtheloop.com — a SEPARATE worker (full
// isolation from the public app) that binds the SAME D1 + R2. Gated by Cloudflare
// Access (verified per-request in access.ts). Privileged control: browse the
// community catalog, DMCA takedowns (drop the row + optionally purge the R2 bytes,
// always audit-logged), reindex, and an accounts overview.
import { analysisReadme } from "./hfReadme";
import {
  type D1Database,
  listCommunityTracks,
  deleteCommunityTrack,
  deleteLyrics,
  countCommunityTracks,
  countAnalysis,
  listAnalysis,
  countUnlabelledLookups,
  countFieldCoverage,
  upsertCommunityTrack,
  logTakedown,
  listTakedowns,
  listUsers,
  deleteUser,
  setAccountStatus,
  ensureReportsTable,
  listReports,
  resolveReport,
  listAdminTracks,
  getIdentitiesByIds,
  identityCoverage,
  videosForIsrc,
  playsForPeriod,
  usagePeriods,
  logAdminAction,
  listAdminActions,
  latestReport,
  usageAnomalies,
  isrcsMissingLabel,
  upsertRecordingMeta,
  countLabelCoverage,
  listClosedReports,
  insertReport,
  reportKey,
} from "./db";
import { aggregateUsage, dsrfReport, forLabel, listenersByCountry, listenersByCountryFromRecordings, usageByLabel, usageCsv, validateDsrf, type RecordingUsage } from "./usageReport";
import { deezerRecordingFacts } from "./identify/sources";
import { cleanIsrcCode } from "./identify/consensus";
import { type AccessEnv, verifyAccess } from "./access";
import { json } from "./http";
import { adminCsp, adminHtml } from "./adminPage";
import { handleIdentifyRoutes } from "./adminIdentify";
import { handleRightsRoutes } from "./adminRights";
import { handleOpsRoutes } from "./adminOps";

interface R2Listed {
  objects: { key: string; size: number; customMetadata?: Record<string, string> }[];
  truncated: boolean;
  cursor?: string;
}
interface AdminR2 {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string, opts?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  list(opts?: { prefix?: string; limit?: number; cursor?: string; include?: ("customMetadata")[] }): Promise<R2Listed>;
  delete(keys: string | string[]): Promise<void>;
}
export interface AdminEnv extends AccessEnv {
  DB: D1Database;
  AUDIO: AdminR2;
  HF_TOKEN?: string; // write-scoped HuggingFace token (admin secret)
  HF_DATASET?: string; // dataset repo id, defaults to asuramaya/htl-analysis
  TIDAL_CLIENT_ID?: string; // optional: lets the identification engine ask TIDAL too
  TIDAL_CLIENT_SECRET?: string;
}
interface ExecutionContext {
  waitUntil(p: Promise<unknown>): void;
}

const isVideoId = (v: unknown): v is string => typeof v === "string" && /^[\w-]{11}$/.test(v);
/** ISRC: CC-XXX-YY-NNNNN, accepted with or without hyphens, any case; returned canonical. */
export function cleanIsrc(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/[-\s]/g, "").toUpperCase();
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(s) ? s : null;
}
const isPeriod = (v: unknown): v is string => typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);

/** Delete every R2 object belonging to a track: audio, meta sidecar, all stem sets. */
async function purgeTrack(r2: AdminR2, v: string): Promise<number> {
  const keys: string[] = [`a/${v}`, `m/${v}`];
  let cursor: string | undefined;
  do {
    const page = await r2.list({ prefix: "s/", limit: 1000, cursor }); // s/<model>/<v>/<stem>
    for (const o of page.objects) if (o.key.includes(`/${v}/`)) keys.push(o.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  await r2.delete(keys);
  return keys.length;
}

/** Object count + byte total by storage class (audio / meta / stems). */
type Tally = { count: number; bytes: number };
async function storageStats(r2: AdminR2): Promise<{ audio: Tally; meta: Tally; stems: Tally; stemModels: Record<string, Tally> }> {
  const out = { audio: { count: 0, bytes: 0 }, meta: { count: 0, bytes: 0 }, stems: { count: 0, bytes: 0 } };
  // Stems by separation model (s/<model>/<v>/<stem>): which of the htl-stems models the cache holds.
  const stemModels: Record<string, { count: number; bytes: number }> = {};
  const map: [string, keyof typeof out][] = [["a/", "audio"], ["m/", "meta"], ["s/", "stems"]];
  for (const [prefix, bucket] of map) {
    let cursor: string | undefined;
    do {
      const pg = await r2.list({ prefix, limit: 1000, cursor });
      for (const o of pg.objects) {
        out[bucket].count++;
        out[bucket].bytes += o.size || 0;
        if (bucket === "stems") {
          const model = o.key.split("/")[1] || "?";
          const m = (stemModels[model] ??= { count: 0, bytes: 0 });
          m.count++;
          m.bytes += o.size || 0;
        }
      }
      cursor = pg.truncated ? pg.cursor : undefined;
    } while (cursor);
  }
  return { ...out, stemModels };
}

/** One rights holder's slice of a month, as CSV or DSRF. */
function labelExport(period: string, recordings: RecordingUsage[], label: string, format: "csv" | "dsrf", version: number | null): Response {
  const safe = label.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 60) || "label";
  const v = version ? `-v${version}` : "";
  if (format === "csv") {
    return new Response(usageCsv(recordings), {
      headers: { "content-type": "text/csv;charset=utf-8", "content-disposition": `attachment; filename="htl-usage-${period}${v}-${safe}.csv"`, "cache-control": "no-store" },
    });
  }
  const created = new Date();
  const body = dsrfReport(recordings, listenersByCountryFromRecordings(recordings), {
    period,
    messageId: `HTL-${period}${v}-${safe}-${created.getTime()}`,
    createdAt: created,
    senderName: "Handling The Loop",
    recipientName: label,
  });
  return new Response(body, {
    headers: { "content-type": "text/tab-separated-values;charset=utf-8", "content-disposition": `attachment; filename="HTL_DSRF-shaped_${period}${v}_${safe}.tsv"`, "cache-control": "no-store" },
  });
}

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** One month's report from the ledger, in all three shapes. */
async function buildUsageReport(env: AdminEnv, period: string, created: Date, version?: number) {
  const plays = await playsForPeriod(env.DB, period);
  const { totals, recordings } = aggregateUsage(period, plays);
  const dsrf = dsrfReport(recordings, listenersByCountry(plays), {
    period,
    messageId: `HTL-${period}${version ? `-v${version}` : ""}-${created.getTime()}`,
    createdAt: created,
    senderName: "Handling The Loop",
  });
  return { totals, recordings, csv: usageCsv(recordings), dsrf };
}

// Base64 of a UTF-8 string (Workers' btoa is latin1-only).
function b64utf8(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

// Commit one or more small (non-LFS) files to an HF dataset repo via the Hub
// commit API (NDJSON: a header op + one file op per file, inline base64).
async function hfCommit(
  token: string,
  repo: string,
  files: { path: string; content: string }[],
  summary: string,
): Promise<void> {
  const lines = [JSON.stringify({ key: "header", value: { summary } })];
  for (const f of files) {
    lines.push(JSON.stringify({ key: "file", value: { content: b64utf8(f.content), path: f.path, encoding: "base64" } }));
  }
  const res = await fetch(`https://huggingface.co/api/datasets/${repo}/commit/main`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/x-ndjson" },
    body: lines.join("\n") + "\n",
  });
  if (!res.ok) throw new Error(`HF commit ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

// Promote the D1 analysis layer to the public HF dataset (analysis.jsonl, one
// track per line — facts only, no audio). Manual trigger from the admin panel.
async function exportToHf(env: AdminEnv): Promise<{ exported: number; repo: string; unlabelledLookups: number | null }> {
  if (!env.HF_TOKEN) throw new Error("HF_TOKEN not configured on htl-admin");
  const repo = env.HF_DATASET || "asuramaya/htl-analysis";
  // ★ THE MEASUREMENT RIDES WITH THE TRIGGER. The size of `version`'s blind spot was recorded as
  // unmeasurable from outside (thread 9185eef3) because /api/community cannot reach lookup-lane rows
  // and a COUNT is admin-side. So is this export — it already reads the whole table — and Metron's
  // point was that the count belongs where someone is already standing. Whoever runs an export now
  // learns how many rows the README's own caveat is about, without a second errand they would not
  // think to run.
  const unlabelledLookups = await countUnlabelledLookups(env.DB);
  const coverage = await countFieldCoverage(env.DB);
  const rows = [];
  for (let offset = 0; ; offset += 5000) {
    const page = await listAnalysis(env.DB, 5000, offset);
    rows.push(...page);
    if (page.length < 5000) break;
  }
  const jsonl =
    rows
      .map((r) =>
        JSON.stringify({
          video_id: r.video_id,
          bpm: r.bpm,
          key: r.music_key,
          key_name: r.key_name,
          beat_offset: r.beat_offset,
          duration: r.duration,
          // ★ PROVENANCE. No `?? null`: the column is NOT NULL and listAnalysis names it, so this
          // never publishes an undocumented third state of the one field a consumer is meant to
          // trust. The README documents 0 and "above 0"; it must not have to document "absent". A row at
          // THIRD_PARTY_ANALYSIS_VERSION was not produced by our detector at all — it is a copy of a
          // public database's answer, cached under a videoId. Publishing it beside a decoded-audio
          // measurement under "generated by Handling The Loop", with nothing to tell them apart, is
          // a claim about origin the row cannot support. A consumer can now filter; before this they
          // could not have known there was anything to filter.
          version: r.version,
          isrc: ident.get(r.video_id)?.isrc ?? null,
          mbid: ident.get(r.video_id)?.mbid ?? null,
        }),
      )
      .join("\n") + "\n";
  // Recording identity per row (ISRC / MusicBrainz id), read in pages of 100 ids.
  const ident = new Map<string, { isrc: string | null; mbid: string | null }>();
  for (let i = 0; i < rows.length; i += 100) {
    try {
      for (const r of await getIdentitiesByIds(env.DB, rows.slice(i, i + 100).map((x) => x.video_id))) {
        ident.set(r.video_id, { isrc: r.isrc, mbid: r.mbid });
      }
    } catch {
      break; // no identity table: rows publish with null ids and the README says nothing about them
    }
  }
  const identified = ident.size ? [...ident.values()].filter((v) => v.isrc).length : null;
  const readme = analysisReadme({ tracks: rows.length, unlabelledLookups, coverage, identified });
  await hfCommit(env.HF_TOKEN, repo, [
    { path: "analysis.jsonl", content: jsonl },
    { path: "README.md", content: readme },
  ], `htl analysis export — ${rows.length} tracks`);
  return { exported: rows.length, repo, unlabelledLookups };
}

async function reindexFromR2(env: AdminEnv): Promise<number> {
  const side = new Map<string, Record<string, string>>();
  let sc: string | undefined;
  do {
    const pg = await env.AUDIO.list({ prefix: "m/", limit: 1000, cursor: sc, include: ["customMetadata"] });
    for (const o of pg.objects) if (o.customMetadata?.title) side.set(o.key.slice(2), o.customMetadata);
    sc = pg.truncated ? pg.cursor : undefined;
  } while (sc);
  let indexed = 0;
  let cursor: string | undefined;
  do {
    const pg = await env.AUDIO.list({ prefix: "a/", limit: 1000, cursor, include: ["customMetadata"] });
    for (const o of pg.objects) {
      const v = o.key.slice(2);
      if (!isVideoId(v)) continue;
      const m = o.customMetadata?.title ? o.customMetadata : side.get(v);
      await upsertCommunityTrack(env.DB, {
        videoId: v,
        title: m?.title ?? "",
        artist: m?.artist ?? null,
        duration: Number(m?.duration) || 0,
        thumbnail: m?.thumbnail ?? null,
      });
      indexed++;
    }
    cursor = pg.truncated ? pg.cursor : undefined;
  } while (cursor);
  return indexed;
}

/** ★ A TAKEDOWN, by upload or by RECORDING. A notice names a song, not one upload of it: by ISRC,
 *  every source video fingerprinted as (or resolved to) it goes, each logged under the recording;
 *  with no upload known yet the recording is still logged so stay-down catches the first one
 *  identified as it. Shared by the DMCA box and by rights notices. */
async function takedown(
  env: AdminEnv,
  email: string,
  t: { videoId?: string; isrc?: string; reason: string; purge: boolean },
): Promise<{ videos: string[]; purgedObjects: number }> {
  const isrc = t.isrc ? cleanIsrc(t.isrc) : null;
  const vids = isrc ? await videosForIsrc(env.DB, isrc) : t.videoId && isVideoId(t.videoId) ? [t.videoId] : [];
  let purgedObjects = 0;
  const reason = isrc ? `ISRC ${isrc}: ${t.reason}`.trim() : t.reason || null;
  for (const v of vids) {
    await deleteCommunityTrack(env.DB, v);
    await deleteLyrics(env.DB, v).catch(() => {}); // pooled transcripts are derivative: purge them too
    if (t.purge) purgedObjects += await purgeTrack(env.AUDIO, v);
    await logTakedown(env.DB, { videoId: v, reason, byEmail: email, purged: t.purge, isrc });
  }
  if (isrc && !vids.length) await logTakedown(env.DB, { videoId: "-", reason, byEmail: email, purged: false, isrc });
  await logAdminAction(env.DB, email, isrc ? "takedown.isrc" : "takedown", isrc ?? t.videoId ?? null, { videos: vids, purge: t.purge, purgedObjects, reason: t.reason || null });
  return { videos: vids, purgedObjects };
}

export async function handleAdmin(req: Request, env: AdminEnv, _ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const p = url.pathname;

  // Gate EVERYTHING behind a verified Cloudflare Access identity.
  const auth = await verifyAccess(req, env);
  if (!auth.ok) return new Response(`Forbidden — ${auth.reason}`, { status: 403, headers: { "content-type": "text/plain" } });
  const admin = { email: auth.email };

  if (req.method === "GET" && p === "/") {
    const nonce = crypto.randomUUID().replace(/-/g, "");
    return new Response(adminHtml(nonce), {
      headers: {
        "content-type": "text/html;charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": adminCsp(nonce),
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
      },
    });
  }
  if (!env.DB) return json(500, { error: "D1 not bound" });

  const ident = await handleIdentifyRoutes(req, url, env as never, admin.email);
  if (ident) return ident;
  const rights = await handleRightsRoutes(req, url, env.DB, admin.email, (t) => takedown(env, admin.email, t));
  if (rights) return rights;
  const ops = await handleOpsRoutes(req, url, env.DB, env.AUDIO, admin.email);
  if (ops) return ops;

  if (req.method === "GET" && p === "/api/stats") {
    const tracks = await countCommunityTracks(env.DB);
    const analyzed = await countAnalysis(env.DB);
    const last = (await listTakedowns(env.DB, 1))[0];
    const coverage = await identityCoverage(env.DB);
    return json(200, { admin: admin.email, tracks, analyzed, identified: coverage?.isrc ?? null, noMatch: coverage?.nomatch ?? null, lastTakedownTs: last?.ts ?? null });
  }
  if (req.method === "GET" && p === "/api/community") {
    const limit = Math.min(Number(url.searchParams.get("limit")) || 200, 500);
    const q = (url.searchParams.get("q") || "").trim();
    // Identity-joined (ISRC, MusicBrainz id, canonical names, sibling uploads); a DB without the
    // identity table falls back to the bare catalogue.
    const rows = await listAdminTracks(env.DB, q, limit);
    if (rows.length || q) return json(200, { tracks: rows });
    return json(200, { tracks: await listCommunityTracks(env.DB, limit) });
  }
  if (req.method === "GET" && p === "/api/takedowns") {
    return json(200, { takedowns: await listTakedowns(env.DB, 200) });
  }
  if (req.method === "GET" && p === "/api/reports") {
    await ensureReportsTable(env.DB);
    return json(200, { reports: await listReports(env.DB, url.searchParams.get("all") === "1", 300) });
  }
  if (req.method === "POST" && p === "/api/report/resolve") {
    await ensureReportsTable(env.DB);
    const b = (await req.json().catch(() => ({}))) as { id?: number };
    if (!b.id) return json(400, { error: "missing id" });
    await resolveReport(env.DB, Number(b.id), admin.email);
    await logAdminAction(env.DB, admin.email, "report.resolve", String(b.id));
    return json(200, { ok: true });
  }
  if (req.method === "GET" && p === "/api/users") {
    return json(200, { users: await listUsers(env.DB, 500) });
  }
  if (req.method === "POST" && p === "/api/takedown") {
    const b = (await req.json().catch(() => ({}))) as { videoId?: string; isrc?: string; reason?: string; purge?: boolean };
    const isrc = cleanIsrc(b.isrc);
    if (!isrc && !isVideoId(b.videoId)) return json(400, { error: "bad videoId or isrc" });
    const r = await takedown(env, admin.email, { videoId: isrc ? undefined : b.videoId, isrc: isrc ?? undefined, reason: b.reason ?? "", purge: !!b.purge });
    return json(200, { ok: true, ...(isrc ? { isrc } : {}), videos: r.videos, purgedObjects: r.purgedObjects });
  }
  if (req.method === "POST" && p === "/api/reindex") {
    const indexed = await reindexFromR2(env);
    await logAdminAction(env.DB, admin.email, "reindex", null, { indexed });
    return json(200, { indexed });
  }
  if (req.method === "POST" && p === "/api/export") {
    try {
      const r = await exportToHf(env);
      await logAdminAction(env.DB, admin.email, "export.hf", r.repo, { exported: r.exported });
      return json(200, r);
    } catch (e) {
      return json(502, { error: (e as Error).message });
    }
  }
  // ★ USAGE REPORTING (operator, 2026-11-17: "industry standard reporting for usage"). The ledger
  // (usage_events, 0030) summed per recording for a month, and exported as CSV or as a DDEX
  // DSRF-shaped flat file (server/usageReport.ts says exactly how far that shape is validated).
  if (req.method === "GET" && p === "/api/usage/periods") {
    return json(200, { periods: await usagePeriods(env.DB) });
  }
  // ★ CLOSED MONTHS ARE FROZEN (0035). A closed month answers from the files written when it was
  // closed (R2, SHA-256 recorded), not from the ledger, which keeps moving: a recording identified
  // later or an account deleted would otherwise change last month's report after it was sent.
  // `live=1` recomputes from the ledger anyway (to compare); a reissue is a new version with a reason.
  if (req.method === "GET" && (p === "/api/usage" || p === "/api/usage/export")) {
    const period = url.searchParams.get("period") || new Date().toISOString().slice(0, 7);
    if (!isPeriod(period)) return json(400, { error: "period is YYYY-MM" });
    const live = url.searchParams.get("live") === "1";
    const labelQ = (url.searchParams.get("label") || "").trim().slice(0, 200) || null;
    const closed = live ? null : await latestReport(env.DB, period);
    const format = url.searchParams.get("format");
    if (closed) {
      const meta = { version: closed.version, closedAt: closed.closed_at, by: closed.by_email, reason: closed.reason, sha256: { json: closed.sha_json, csv: closed.sha_csv, dsrf: closed.sha_dsrf } };
      const ext = p === "/api/usage" ? "json" : format === "csv" ? "csv" : format === "dsrf" ? "tsv" : null;
      if (!ext) return json(400, { error: "format is csv or dsrf" });
      // One rights holder's slice of a closed month is cut from the frozen JSON, so it can never
      // disagree with the report of record.
      if (labelQ && ext !== "json") {
        const jobj = await env.AUDIO.get(reportKey(period, closed.version, "json"));
        if (!jobj) return json(500, { error: `closed report v${closed.version} is missing its json file` });
        const frozen = JSON.parse(await jobj.text()) as { recordings: RecordingUsage[] };
        return labelExport(period, forLabel(frozen.recordings, labelQ), labelQ, ext === "csv" ? "csv" : "dsrf", closed.version);
      }
      const obj = await env.AUDIO.get(reportKey(period, closed.version, ext));
      if (!obj) return json(500, { error: `closed report v${closed.version} is missing its ${ext} file` });
      const text = await obj.text();
      if (ext === "json") {
        const frozen = JSON.parse(text) as { totals: unknown; recordings: RecordingUsage[] };
        const recs = labelQ ? forLabel(frozen.recordings, labelQ) : frozen.recordings;
        return json(200, { totals: frozen.totals, recordings: recs.slice(0, 1000), labels: usageByLabel(frozen.recordings), closed: meta });
      }
      return new Response(text, {
        headers: {
          "content-type": ext === "csv" ? "text/csv;charset=utf-8" : "text/tab-separated-values;charset=utf-8",
          "content-disposition": `attachment; filename="${ext === "csv" ? `htl-usage-${period}-v${closed.version}.csv` : `HTL_DSRF-shaped_${period}_v${closed.version}.tsv`}"`,
          "x-htl-sha256": ext === "csv" ? closed.sha_csv : closed.sha_dsrf,
          "cache-control": "no-store",
        },
      });
    }
    const built = await buildUsageReport(env, period, new Date());
    if (p === "/api/usage") {
      const recs = labelQ ? forLabel(built.recordings, labelQ) : built.recordings;
      return json(200, { totals: built.totals, recordings: recs.slice(0, 1000), labels: usageByLabel(built.recordings), closed: null });
    }
    if (labelQ && (format === "csv" || format === "dsrf")) return labelExport(period, forLabel(built.recordings, labelQ), labelQ, format, null);
    if (format === "csv") {
      return new Response(built.csv, {
        headers: { "content-type": "text/csv;charset=utf-8", "content-disposition": `attachment; filename="htl-usage-${period}.csv"`, "cache-control": "no-store" },
      });
    }
    if (format === "dsrf") {
      return new Response(built.dsrf, {
        headers: {
          "content-type": "text/tab-separated-values;charset=utf-8",
          // DSRF file naming (Part 1) needs a registered DPID; until then the name says what it is.
          "content-disposition": `attachment; filename="HTL_DSRF-shaped_${period}.tsv"`,
          "cache-control": "no-store",
        },
      });
    }
    return json(400, { error: "format is csv or dsrf" });
  }
  // The DSRF file for a month (or one label's slice), checked against DDEX's published definitions:
  // what a recipient's validator would reject, and what this service cannot supply yet.
  if (req.method === "GET" && p === "/api/usage/dsrf-check") {
    const sub = new URL(url.toString());
    sub.pathname = "/api/usage/export";
    sub.searchParams.set("format", "dsrf");
    const res = await handleAdmin(new Request(sub.toString(), { headers: req.headers }), env, _ctx);
    if (!res.ok) return json(res.status, { error: "could not build the DSRF file" });
    return json(200, validateDsrf(await res.text()));
  }
  if (req.method === "GET" && p === "/api/usage/anomalies") {
    const period = url.searchParams.get("period") || new Date().toISOString().slice(0, 7);
    if (!isPeriod(period)) return json(400, { error: "period is YYYY-MM" });
    return json(200, await usageAnomalies(env.DB, period));
  }
  // ★ RIGHTS HOLDERS (0036). Labels are per recording (ISRC); fill the missing ones from Deezer's
  // ISRC lookup (two requests each, most heard first), or set one by hand.
  if (req.method === "GET" && p === "/api/labels/coverage") {
    return json(200, await countLabelCoverage(env.DB));
  }
  if (req.method === "POST" && p === "/api/labels/enrich") {
    const b = (await req.json().catch(() => ({}))) as { limit?: number };
    const isrcs = await isrcsMissingLabel(env.DB, Math.max(1, Math.min(Number(b.limit) || 15, 25)));
    let filled = 0;
    for (const isrc of isrcs) {
      const f = await deezerRecordingFacts(fetch, isrc).catch(() => null);
      await upsertRecordingMeta(env.DB, { isrc, label: f?.label ?? null, release_title: f?.release ?? null, release_year: f?.year ?? null, artist: f?.artist ?? null, title: f?.title ?? null, source: "deezer" });
      if (f?.label) filled++;
    }
    await logAdminAction(env.DB, admin.email, "labels.enrich", null, { checked: isrcs.length, filled });
    return json(200, { checked: isrcs.length, filled });
  }
  if (req.method === "POST" && p === "/api/labels/set") {
    const b = (await req.json().catch(() => ({}))) as { isrc?: string; label?: string };
    const isrc = cleanIsrcCode(b.isrc);
    const label = (b.label ?? "").trim().slice(0, 200);
    if (!isrc || !label) return json(400, { error: "isrc and label required" });
    await upsertRecordingMeta(env.DB, { isrc, label, source: "manual" });
    await logAdminAction(env.DB, admin.email, "labels.set", isrc, { label });
    return json(200, { ok: true });
  }
  if (req.method === "GET" && p === "/api/usage/closed") {
    return json(200, { reports: await listClosedReports(env.DB) });
  }
  // Close a month (only once it has ended), or reissue a closed one as a new version (a reason is
  // required, and is kept). The three files and their SHA-256s are the report of record.
  if (req.method === "POST" && p === "/api/usage/close") {
    const b = (await req.json().catch(() => ({}))) as { period?: string; reason?: string };
    if (!isPeriod(b.period)) return json(400, { error: "period is YYYY-MM" });
    if (b.period >= new Date().toISOString().slice(0, 7)) return json(400, { error: "a month can be closed once it has ended" });
    const prev = await latestReport(env.DB, b.period);
    const reason = (b.reason ?? "").trim().slice(0, 500) || null;
    if (prev && !reason) return json(400, { error: `${b.period} is closed (v${prev.version}); a reissue needs a reason` });
    const version = (prev?.version ?? 0) + 1;
    const created = new Date();
    const built = await buildUsageReport(env, b.period, created, version);
    const files = { json: JSON.stringify({ period: b.period, version, generatedAt: created.toISOString(), totals: built.totals, recordings: built.recordings }), csv: built.csv, tsv: built.dsrf };
    const sha = { json: await sha256(files.json), csv: await sha256(files.csv), dsrf: await sha256(files.tsv) };
    await env.AUDIO.put(reportKey(b.period, version, "json"), files.json, { httpMetadata: { contentType: "application/json" } });
    await env.AUDIO.put(reportKey(b.period, version, "csv"), files.csv, { httpMetadata: { contentType: "text/csv" } });
    await env.AUDIO.put(reportKey(b.period, version, "tsv"), files.tsv, { httpMetadata: { contentType: "text/tab-separated-values" } });
    await insertReport(env.DB, { period: b.period, version, by_email: admin.email, reason, sha_json: sha.json, sha_csv: sha.csv, sha_dsrf: sha.dsrf, totals: JSON.stringify(built.totals) });
    await logAdminAction(env.DB, admin.email, prev ? "usage.reissue" : "usage.close", b.period, { version, reason, sha256: sha, totals: built.totals });
    return json(200, { ok: true, period: b.period, version, sha256: sha, totals: built.totals });
  }
  // ★ THE AUDIT LOG (0032): every privileged change above and below, newest first, pageable.
  if (req.method === "GET" && p === "/api/audit") {
    const before = Number(url.searchParams.get("before")) || null;
    const action = url.searchParams.get("action") || null;
    return json(200, { actions: await listAdminActions(env.DB, { limit: 200, before, action }) });
  }
  if (req.method === "GET" && p === "/api/storage") {
    return json(200, await storageStats(env.AUDIO));
  }
  if (req.method === "POST" && p === "/api/user/delete") {
    const b = (await req.json().catch(() => ({}))) as { userId?: string };
    if (!b.userId) return json(400, { error: "missing userId" });
    const { r2Keys } = await deleteUser(env.DB, b.userId);
    await Promise.allSettled(r2Keys.map((k) => env.AUDIO?.delete?.(k))); // sets/samples/avatar blobs
    await logAdminAction(env.DB, admin.email, "user.delete", b.userId, { r2Objects: r2Keys.length });
    return json(200, { ok: true });
  }
  if (req.method === "POST" && p === "/api/user/status") {
    const b = (await req.json().catch(() => ({}))) as { userId?: string; status?: string };
    const status = b.status === "banned" || b.status === "suspended" || b.status === "active" ? b.status : null;
    if (!b.userId || !status) return json(400, { error: "missing userId/status" });
    await setAccountStatus(env.DB, b.userId, status);
    if (status !== "active") await env.AUDIO?.delete?.(`avatars/${b.userId}`); // pull abuse avatar from R2
    await logAdminAction(env.DB, admin.email, "user.status", b.userId, { status });
    return json(200, { ok: true });
  }
  return json(404, { error: "not found" });
}
