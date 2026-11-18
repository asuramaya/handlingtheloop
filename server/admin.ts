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
} from "./db";
import { aggregateUsage, dsrfReport, listenersByCountry, usageCsv } from "./usageReport";
import { type AccessEnv, verifyAccess } from "./access";
import { json } from "./http";

interface R2Listed {
  objects: { key: string; size: number; customMetadata?: Record<string, string> }[];
  truncated: boolean;
  cursor?: string;
}
interface AdminR2 {
  list(opts?: { prefix?: string; limit?: number; cursor?: string; include?: ("customMetadata")[] }): Promise<R2Listed>;
  delete(keys: string | string[]): Promise<void>;
}
export interface AdminEnv extends AccessEnv {
  DB: D1Database;
  AUDIO: AdminR2;
  HF_TOKEN?: string; // write-scoped HuggingFace token (admin secret)
  HF_DATASET?: string; // dataset repo id, defaults to asuramaya/htl-analysis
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
    return json(200, { ok: true });
  }
  if (req.method === "GET" && p === "/api/users") {
    return json(200, { users: await listUsers(env.DB, 500) });
  }
  if (req.method === "POST" && p === "/api/takedown") {
    const b = (await req.json().catch(() => ({}))) as { videoId?: string; isrc?: string; reason?: string; purge?: boolean };
    // ★ A TAKEDOWN BY RECORDING. A notice names a song, not one upload of it; every source video
    // fingerprinted as (or resolved to) that ISRC goes, each audit-logged under the recording.
    const isrc = cleanIsrc(b.isrc);
    if (isrc) {
      const vids = await videosForIsrc(env.DB, isrc);
      let purgedObjects = 0;
      for (const v of vids) {
        await deleteCommunityTrack(env.DB, v);
        await deleteLyrics(env.DB, v).catch(() => {});
        if (b.purge) purgedObjects += await purgeTrack(env.AUDIO, v);
        await logTakedown(env.DB, { videoId: v, reason: `ISRC ${isrc}: ${b.reason ?? ""}`.trim(), byEmail: admin.email, purged: !!b.purge, isrc });
      }
      // No upload known yet: still log the recording, so stay-down catches the first one that is
      // fingerprinted as it.
      if (!vids.length) await logTakedown(env.DB, { videoId: "-", reason: `ISRC ${isrc}: ${b.reason ?? ""}`.trim(), byEmail: admin.email, purged: false, isrc });
      return json(200, { ok: true, isrc, videos: vids, purgedObjects });
    }
    if (!isVideoId(b.videoId)) return json(400, { error: "bad videoId or isrc" });
    await deleteCommunityTrack(env.DB, b.videoId);
    await deleteLyrics(env.DB, b.videoId).catch(() => {}); // pooled transcripts are derivative — purge them too
    const purgedObjects = b.purge ? await purgeTrack(env.AUDIO, b.videoId) : 0;
    await logTakedown(env.DB, { videoId: b.videoId, reason: b.reason ?? null, byEmail: admin.email, purged: !!b.purge });
    return json(200, { ok: true, purgedObjects });
  }
  if (req.method === "POST" && p === "/api/reindex") {
    return json(200, { indexed: await reindexFromR2(env) });
  }
  if (req.method === "POST" && p === "/api/export") {
    try {
      return json(200, await exportToHf(env));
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
  if (req.method === "GET" && (p === "/api/usage" || p === "/api/usage/export")) {
    const period = url.searchParams.get("period") || new Date().toISOString().slice(0, 7);
    if (!isPeriod(period)) return json(400, { error: "period is YYYY-MM" });
    const plays = await playsForPeriod(env.DB, period);
    const { totals, recordings } = aggregateUsage(period, plays);
    if (p === "/api/usage") return json(200, { totals, recordings: recordings.slice(0, 1000) });
    const format = url.searchParams.get("format");
    if (format === "csv") {
      return new Response(usageCsv(recordings), {
        headers: {
          "content-type": "text/csv;charset=utf-8",
          "content-disposition": `attachment; filename="htl-usage-${period}.csv"`,
          "cache-control": "no-store",
        },
      });
    }
    if (format === "dsrf") {
      const created = new Date();
      const body = dsrfReport(recordings, listenersByCountry(plays), {
        period,
        messageId: `HTL-${period}-${created.getTime()}`,
        createdAt: created,
        senderName: "Handling The Loop",
      });
      return new Response(body, {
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
  if (req.method === "GET" && p === "/api/storage") {
    return json(200, await storageStats(env.AUDIO));
  }
  if (req.method === "POST" && p === "/api/user/delete") {
    const b = (await req.json().catch(() => ({}))) as { userId?: string };
    if (!b.userId) return json(400, { error: "missing userId" });
    const { r2Keys } = await deleteUser(env.DB, b.userId);
    await Promise.allSettled(r2Keys.map((k) => env.AUDIO?.delete?.(k))); // sets/samples/avatar blobs
    return json(200, { ok: true });
  }
  if (req.method === "POST" && p === "/api/user/status") {
    const b = (await req.json().catch(() => ({}))) as { userId?: string; status?: string };
    const status = b.status === "banned" || b.status === "suspended" || b.status === "active" ? b.status : null;
    if (!b.userId || !status) return json(400, { error: "missing userId/status" });
    await setAccountStatus(env.DB, b.userId, status);
    if (status !== "active") await env.AUDIO?.delete?.(`avatars/${b.userId}`); // pull abuse avatar from R2
    return json(200, { ok: true });
  }
  return json(404, { error: "not found" });
}

// Self-contained admin page (no build, no bundle). Vanilla JS over the JSON API.
// Served under a strict CSP: the inline <script> runs only via a per-request nonce
// and there are no inline event handlers, so script-src needs no 'unsafe-inline'.
const adminHtml = (nonce: string): string => `<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1"><title>htl admin</title>
<style>
:root{--bg:#0b0b10;--panel:#15151f;--line:#26263a;--text:#e8e8f2;--muted:#9a9ab0;--accent:#6ee7a8;--danger:#ff6b6b}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--text)}
header{display:flex;align-items:center;gap:14px;padding:12px 18px;border-bottom:1px solid var(--line);background:var(--panel)}
header b{font-size:15px}.who{margin-left:auto;color:var(--muted);font-size:12px}
.tabs{display:flex;gap:2px;padding:0 12px;border-bottom:1px solid var(--line);background:var(--panel)}
.tabs button{background:none;border:none;color:var(--muted);padding:10px 14px;cursor:pointer;font:inherit;border-bottom:2px solid transparent}
.tabs button.on{color:var(--text);border-bottom-color:var(--accent)}
main{padding:16px 18px;max-width:1100px}
.bar{display:flex;gap:10px;align-items:center;margin-bottom:12px}
input,button.act{font:inherit}input{background:#0d0d14;border:1px solid var(--line);color:var(--text);padding:7px 10px;border-radius:7px}
.stat{display:inline-block;margin-right:18px;color:var(--muted)}.stat b{color:var(--text)}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line);font-size:13px;vertical-align:middle}
th{color:var(--muted);font-weight:600}img{width:48px;height:28px;object-fit:cover;border-radius:3px}
.id{color:var(--muted);font-family:ui-monospace,monospace;font-size:11px}
button.act{border:1px solid var(--line);background:#1b1b27;color:var(--text);padding:5px 9px;border-radius:6px;cursor:pointer;font-size:12px}
button.danger{border-color:#5a2630;color:var(--danger)}button.act:hover{background:#23233200}
.hide{display:none}.muted{color:var(--muted)}
.rec{font-family:ui-monospace,monospace;font-size:12px}.tag{display:inline-block;font-size:11px;padding:1px 6px;border-radius:9px;border:1px solid var(--line);color:var(--muted);margin-left:4px}
.tag.ok{color:var(--accent);border-color:#2c5a44}select{background:#0d0d14;border:1px solid var(--line);color:var(--text);padding:7px 10px;border-radius:7px;font:inherit}
a.act{display:inline-block;text-decoration:none;border:1px solid var(--line);background:#1b1b27;color:var(--text);padding:5px 9px;border-radius:6px;font-size:12px}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}.sub{display:block;color:var(--muted);font-size:11px}
</style></head><body>
<header><b>htl admin</b><span class=muted>handlingtheloop.com</span><span class=who id=who></span></header>
<div class=tabs>
  <button class=on data-t=community>Community</button>
  <button data-t=takedowns>Takedowns</button>
  <button data-t=reports>Reports</button>
  <button data-t=users>Accounts</button>
  <button data-t=usage>Usage</button>
</div>
<main>
  <div id=stats class=bar></div>
  <section id=community>
    <div class=bar>
      <input id=dmca placeholder="DMCA: paste a YouTube URL, a video id, or an ISRC (takes down every upload of that recording)" style=flex:1>
      <button class="act danger" id=dmcabtn>Takedown + purge</button>
    </div>
    <div class=bar>
      <input id=q placeholder="search title / artist / video id / ISRC / MusicBrainz id" style=flex:1>
      <button class=act id=storagebtn>Storage usage</button>
      <button class=act id=reindex>Reindex from R2</button>
      <button class=act id=export>Export → HF</button>
    </div>
    <div id=storageout class=muted style=margin-bottom:10px></div>
    <table><thead><tr><th></th><th>Recording</th><th>Artist</th><th>ISRC</th><th>Source video</th><th class=num>Plays</th><th></th></tr></thead><tbody id=ctbody></tbody></table>
  </section>
  <section id=takedowns class=hide><table><thead><tr><th>When</th><th>Video id</th><th>Reason</th><th>By</th><th>Purged</th></tr></thead><tbody id=ttbody></tbody></table></section>
  <section id=reports class=hide><table><thead><tr><th>When</th><th>Kind</th><th>Room</th><th>Reported</th><th>Reporter</th><th></th></tr></thead><tbody id=rtbody></tbody></table></section>
  <section id=usage class=hide>
    <div class=bar>
      <select id=period></select>
      <a class=act id=csv href=#>Download CSV</a>
      <a class=act id=dsrf href=# title="DDEX DSRF-shaped flat file. Not validated against DDEX Part 8: check before sending to a licensor.">Download DSRF-shaped TSV</a>
    </div>
    <div id=utotals class=muted style=margin-bottom:10px></div>
    <table><thead><tr><th>Recording</th><th>ISRC / source</th><th class=num>Plays</th><th class=num>Under 30 s</th><th class=num>Heard</th><th class=num>Listeners</th><th>Territories</th><th>Context</th></tr></thead><tbody id=ubody></tbody></table>
  </section>
  <section id=users class=hide><table><thead><tr><th>Email</th><th>Name</th><th>Services</th><th>Last login</th><th></th></tr></thead><tbody id=utbody></tbody></table></section>
</main>
<script nonce="${nonce}">
const $=s=>document.querySelector(s), api=(p,o)=>fetch(p,o).then(r=>r.json());
const fmt=t=>t?new Date(t).toLocaleString():'—';
// DOM builders — every value enters via textContent (never innerHTML) and actions
// bind via addEventListener (no inline onclick), so attacker-controlled catalog /
// account data can't inject markup or script into this privileged page.
function clear(n){while(n.firstChild)n.removeChild(n.firstChild);}
function cell(text,cls){const td=document.createElement('td');if(cls)td.className=cls;td.textContent=text==null?'':String(text);return td;}
function btn(label,cls,on){const b=document.createElement('button');b.className=cls;b.textContent=label;b.addEventListener('click',on);return b;}
function emptyRow(msg){const tr=document.createElement('tr');const td=cell(msg,'muted');td.colSpan=8;tr.appendChild(td);return tr;}
function safeUrl(u){try{const x=new URL(u);return(x.protocol==='http:'||x.protocol==='https:')?u:null;}catch(e){return null;}}
async function stats(){const s=await api('/api/stats');$('#who').textContent=s.admin;const w=$('#stats');clear(w);
  const mk=(label,val)=>{const sp=document.createElement('span');sp.className='stat';sp.appendChild(document.createTextNode(label+' '));const b=document.createElement('b');b.textContent=val;sp.appendChild(b);return sp;};
  w.appendChild(mk('Tracks',s.tracks));w.appendChild(mk('Identified (ISRC)',s.identified==null?'—':s.identified+(s.tracks?' ('+Math.round(s.identified/s.tracks*100)+'%)':'')));w.appendChild(mk('Analyzed',s.analyzed));w.appendChild(mk('Last takedown',fmt(s.lastTakedownTs)));}
async function takedown(v,purge){const reason=prompt((purge?'PURGE + ':'')+'Takedown reason for '+v+' (DMCA / note):','');if(reason===null)return;
  const r=await api('/api/takedown',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({videoId:v,reason,purge})});
  if(r.ok){alert('Removed'+(purge?(' + purged '+r.purgedObjects+' R2 objects'):''));loadCommunity();stats();}else alert('Failed: '+(r.error||''));}
async function loadCommunity(){const q=$('#q').value.trim();const {tracks}=await api('/api/community?limit=500'+(q?'&q='+encodeURIComponent(q):''));
  const tb=$('#ctbody');clear(tb);if(!tracks.length){tb.appendChild(emptyRow('No tracks.'));return;}
  for(const t of tracks){const tr=document.createElement('tr');
    const tdi=document.createElement('td');const src=safeUrl(t.thumbnail);if(src){const img=document.createElement('img');img.src=src;tdi.appendChild(img);}tr.appendChild(tdi);
    // The recording's canonical name when fingerprinted; the uploader's title underneath when it differs.
    const tdt=cell(t.canonicalTitle||t.title||'—');if(t.canonicalTitle&&t.title&&t.canonicalTitle!==t.title){const s=document.createElement('span');s.className='sub';s.textContent=t.title;tdt.appendChild(s);}tr.appendChild(tdt);
    tr.appendChild(cell(t.canonicalArtist||t.artist||''));
    const tdr=cell(t.isrc||'','rec');const tag=document.createElement('span');tag.className='tag'+(t.isrc?' ok':'');
    tag.textContent=t.isrc?(t.uploads>1?t.uploads+' uploads':'1 upload'):(t.identified==='nomatch'?'no match':'not fingerprinted');tdr.appendChild(tag);tr.appendChild(tdr);
    tr.appendChild(cell(t.videoId,'id'));tr.appendChild(cell(t.plays??'','num'));
    const tda=document.createElement('td');tda.style.whiteSpace='nowrap';
    tda.appendChild(btn('Remove','act',()=>takedown(t.videoId,false)));tda.appendChild(document.createTextNode(' '));
    tda.appendChild(btn('Remove + purge','act danger',()=>takedown(t.videoId,true)));
    if(t.isrc){tda.appendChild(document.createTextNode(' '));tda.appendChild(btn(t.uploads>1?'Recording ×'+t.uploads:'Recording','act danger',()=>takedownIsrc(t.isrc)));}
    tr.appendChild(tda);tb.appendChild(tr);}}
async function takedownIsrc(isrc){const reason=prompt('PURGE every upload of recording '+isrc+'. Reason (DMCA / note):','');if(reason===null)return;
  const r=await api('/api/takedown',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({isrc,reason,purge:true})});
  if(r.ok){alert('Removed '+r.videos.length+' upload(s) of '+r.isrc+' + purged '+r.purgedObjects+' R2 objects');loadCommunity();stats();}else alert('Failed: '+(r.error||''));}
const hms=s=>{s=Math.round(s||0);const h=Math.floor(s/3600),m=Math.floor(s%3600/60),x=s%60;return(h?h+':'+String(m).padStart(2,'0'):m)+':'+String(x).padStart(2,'0');};
async function loadPeriods(){const {periods}=await api('/api/usage/periods');const sel=$('#period');clear(sel);
  const cur=new Date().toISOString().slice(0,7);const list=periods.includes(cur)?periods:[cur,...periods];
  for(const p of list){const o=document.createElement('option');o.value=p;o.textContent=p;sel.appendChild(o);}loadUsage();}
async function loadUsage(){const period=$('#period').value;$('#csv').href='/api/usage/export?format=csv&period='+period;$('#dsrf').href='/api/usage/export?format=dsrf&period='+period;
  const {totals,recordings}=await api('/api/usage?period='+period);const t=totals;
  $('#utotals').textContent=t.plays+' plays ('+t.shortPlays+' under 30 s) · '+hms(t.seconds)+' heard · '+t.listeners+' listeners · '+t.recordings+' recordings · '+t.countries+' territories · '+(t.seconds?Math.round(t.identifiedSeconds/t.seconds*100):0)+'% of heard time identified by ISRC';
  const tb=$('#ubody');clear(tb);if(!recordings.length){const tr=emptyRow('No usage in '+period+'.');tr.firstChild.colSpan=8;tb.appendChild(tr);return;}
  for(const r of recordings){const tr=document.createElement('tr');
    const tdn=cell(r.title||'—');const s=document.createElement('span');s.className='sub';s.textContent=r.artist||'';tdn.appendChild(s);tr.appendChild(tdn);
    const tdi=cell(r.isrc||('video '+r.videoIds[0]),'rec');if(r.videoIds.length>1){const g=document.createElement('span');g.className='tag';g.textContent=r.videoIds.length+' uploads';tdi.appendChild(g);}tr.appendChild(tdi);
    tr.appendChild(cell(r.plays,'num'));tr.appendChild(cell(r.shortPlays,'num'));tr.appendChild(cell(hms(r.seconds),'num'));tr.appendChild(cell(r.listeners,'num'));
    tr.appendChild(cell(Object.entries(r.countries).sort((a,b)=>b[1].seconds-a[1].seconds).map(([k,v])=>k+' '+v.plays).join(', '),'muted'));
    tr.appendChild(cell(Object.entries(r.roles).map(([k,v])=>k+' '+hms(v.seconds)).join(', ')+(r.stemsSeconds?' · stems '+hms(r.stemsSeconds):''),'muted'));tb.appendChild(tr);}}
async function loadTakedowns(){const {takedowns}=await api('/api/takedowns');const tb=$('#ttbody');clear(tb);
  if(!takedowns.length){tb.appendChild(emptyRow('None.'));return;}
  for(const t of takedowns){const tr=document.createElement('tr');tr.appendChild(cell(fmt(t.ts)));tr.appendChild(cell(t.video_id,'id'));tr.appendChild(cell(t.reason||''));tr.appendChild(cell(t.by_email,'muted'));tr.appendChild(cell(t.purged?'yes':'no'));tb.appendChild(tr);}}
async function loadReports(){const {reports}=await api('/api/reports');const tb=$('#rtbody');clear(tb);
  if(!reports.length){tb.appendChild(emptyRow('No open reports.'));return;}
  for(const r of reports){const tr=document.createElement('tr');tr.appendChild(cell(fmt(r.ts)));tr.appendChild(cell(r.kind));tr.appendChild(cell(r.room||'','muted'));tr.appendChild(cell(r.target_text||r.target_dev||''));tr.appendChild(cell(r.reporter,'muted'));
    const tda=document.createElement('td');tda.appendChild(btn('Resolve','act',()=>resolveR(r.id)));tr.appendChild(tda);tb.appendChild(tr);}}
async function resolveR(id){const r=await api('/api/report/resolve',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id})});if(r.ok)loadReports();else alert('Failed: '+(r.error||''));}
async function loadUsers(){const {users}=await api('/api/users');const tb=$('#utbody');clear(tb);
  if(!users.length){tb.appendChild(emptyRow('No accounts.'));return;}
  for(const u of users){const tr=document.createElement('tr');tr.appendChild(cell(u.email||'—'));tr.appendChild(cell(u.name||''));tr.appendChild(cell(u.providers||'','muted'));tr.appendChild(cell(fmt(u.last_login),'muted'));
    const tda=document.createElement('td');tda.appendChild(btn('Ban','act danger',()=>setStatus(u.id,'banned',u.email||u.id)));tda.appendChild(btn('Unban','act',()=>setStatus(u.id,'active',u.email||u.id)));tda.appendChild(btn('Delete','act danger',()=>delUser(u.id,u.email||u.id)));tr.appendChild(tda);tb.appendChild(tr);}}
async function delUser(id,label){if(!confirm('Delete account '+label+'? Removes their sessions, connections and syncs. Cannot be undone.'))return;const r=await api('/api/user/delete',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({userId:id})});if(r.ok){alert('Deleted');loadUsers();}else alert('Failed: '+(r.error||''));}
async function setStatus(id,status,label){if(status==='banned'&&!confirm('Ban '+label+'? They are locked out everywhere and their sessions are dropped.'))return;const r=await api('/api/user/status',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({userId:id,status})});if(r.ok){alert(status==='banned'?'Banned':'Reactivated');}else alert('Failed: '+(r.error||''));}
function parseId(s){s=(s||'').trim();if(/^[\\w-]{11}$/.test(s))return s;try{const u=new URL(s);if(u.hostname==='youtu.be')return u.pathname.slice(1,12);const v=u.searchParams.get('v');if(v)return v;const m=u.pathname.match(/\\/(?:shorts|embed|v|live)\\/([\\w-]{11})/);if(m)return m[1];}catch(e){}return null;}
const fmtMB=b=>(b/1048576).toFixed(1)+' MB';
async function loadStorage(){$('#storageout').textContent='Loading…';const s=await api('/api/storage');const tot=s.audio.bytes+s.meta.bytes+s.stems.bytes;
  const models=Object.entries(s.stemModels||{}).map(([k,v])=>k+' '+v.count+' ('+fmtMB(v.bytes)+')').join(', ');
  $('#storageout').textContent='R2: '+fmtMB(tot)+' total · audio '+s.audio.count+' ('+fmtMB(s.audio.bytes)+') · stems '+s.stems.count+' ('+fmtMB(s.stems.bytes)+(models?': '+models:'')+') · meta '+s.meta.count;}
document.querySelectorAll('.tabs button').forEach(b=>b.onclick=()=>{document.querySelectorAll('.tabs button').forEach(x=>x.classList.toggle('on',x===b));
  ['community','takedowns','reports','users','usage'].forEach(s=>$('#'+s).classList.toggle('hide',s!==b.dataset.t));
  if(b.dataset.t==='takedowns')loadTakedowns();if(b.dataset.t==='reports')loadReports();if(b.dataset.t==='users')loadUsers();if(b.dataset.t==='usage')loadPeriods();});
$('#period').onchange=loadUsage;
$('#q').oninput=()=>{clearTimeout(window._t);window._t=setTimeout(loadCommunity,250);};
$('#reindex').onclick=async()=>{$('#reindex').textContent='Reindexing…';const r=await api('/api/reindex',{method:'POST'});$('#reindex').textContent='Reindex from R2';alert('Indexed '+r.indexed+' tracks');loadCommunity();stats();};
$('#storagebtn').onclick=loadStorage;
$('#export').onclick=async()=>{$('#export').textContent='Exporting…';const r=await api('/api/export',{method:'POST'});$('#export').textContent='Export → HF';if(r.exported!=null)alert('Exported '+r.exported+' tracks → huggingface.co/datasets/'+r.repo+'\\n\\nProvenance blind spot: '+(r.unlabelledLookups==null?'count failed to run (NOT zero)':r.unlabelledLookups+' rows at version 1 look like the pre-0 third-party lookup lane'));else alert('Export failed: '+(r.error||''));};
$('#dmcabtn').onclick=()=>{const raw=$('#dmca').value.trim();const isrc=raw.replace(/[-\\s]/g,'').toUpperCase();
  if(/^[A-Z]{2}[A-Z0-9]{3}\\d{7}$/.test(isrc)){takedownIsrc(isrc);$('#dmca').value='';return;}
  const id=parseId(raw);if(!id){alert('Could not find an 11-char video id or an ISRC in that input.');return;}takedown(id,true);$('#dmca').value='';};
$('#dmca').addEventListener('keydown',e=>{if(e.key==='Enter')$('#dmcabtn').click();});
stats();loadCommunity();
</script></body></html>`;

// Per-request CSP nonce for the admin page's inline script. With no inline event
// handlers, script-src needs only the nonce — no 'unsafe-inline'.
function adminCsp(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join("; ");
}
