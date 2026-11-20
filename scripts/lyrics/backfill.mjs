#!/usr/bin/env node
// LYRICS BACKFILL — fill the lyrics supply for every community track, once, through the app's own
// routes and pipeline (operator, 2026-11-19: yes to "a lyrics backfill and server-side lookup",
// "but the timestamps?").
//
// The timestamps, plainly: LRCLIB's synced lyrics carry LINE timestamps only. Word timing, and the
// whole-track offset correction (an upload that opens with a label ident or an interview runs late
// against LRCLIB's clock), need the track's vocal stem. So there are two passes:
//
//   PASS 1 — words + line clock for every track. Calls GET /api/lyrics/lookup?v=<id> for each
//            community track at ~1 request/s; the SERVER asks LRCLIB (once per track, ever) and keeps
//            the answer in D1 (synced / plain / instrumental / miss). Nothing is separated, nothing is
//            aligned. Every device then gets LRCLIB's words instantly, and its line clock where there
//            is one, without asking LRCLIB itself.
//   PASS 2 — word timing + offset for the tracks that already have a SHARED stem set in R2
//            (s/<model>/<videoId>/vocals). Headless Chromium runs the app's own resolveLyrics with that
//            vocal stem (scripts/lyrics/backfill.harness.ts): the server lookup gives the words, the
//            app's alignment worker places every word and fixes the offset, and the app's own POST
//            pools the result ("aligned", or "estimated" for plain-only words). NOTHING IS SEPARATED:
//            a track with no shared stem set is skipped.
//
// Both passes are resumable: progress is written after every track (default
// ~/.cache/htl-lyrics-backfill/<host>-pass<N>.json); a re-run skips what is settled and retries only
// failures. Run AFTER the deploy that ships /api/lyrics/lookup (an older server 404s it; pass 1
// refuses to run against one).
//
// Usage:
//   node scripts/lyrics/backfill.mjs --origin https://handlingtheloop.com --pass 1
//   node scripts/lyrics/backfill.mjs --origin https://handlingtheloop.com --pass 2
//   flags: --rate 1 (pass 1 requests/s)  --limit N  --ids a,b,c  --progress file.json
//          --chrome /path/to/chrome  --summary (print the table from the progress file and exit)
import { build } from "vite";
import { chromium } from "playwright-core";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > -1 ? process.argv[i + 1] : d;
};
const has = (k) => process.argv.includes(`--${k}`);

const origin = (arg("origin", "http://127.0.0.1:8787") ?? "").replace(/\/$/, "");
const pass = Number(arg("pass", "1"));
const rate = Math.max(0.05, Number(arg("rate", "1")));
const limit = Number(arg("limit", "0")) || Infinity;
const onlyIds = arg("ids", "") ? new Set(arg("ids").split(",").map((s) => s.trim()).filter(Boolean)) : null;
const cacheDir = join(homedir(), ".cache", "htl-lyrics-backfill");
mkdirSync(cacheDir, { recursive: true });
const progressPath = arg("progress", join(cacheDir, `${new URL(origin).host.replace(/[^\w.-]/g, "_")}-pass${pass}.json`));
// The stem namespaces the app reads, in its own order: the model id, then the pre-rename legacy id
// (src/htl/stems/models.ts LEGACY_STEM_IDS).
const STEM_NAMESPACES = ["htdemucs", "htdemucs-onnx"];
const UA = { "user-agent": "htl-lyrics-backfill/1.0" };

if (![1, 2].includes(pass)) {
  console.error("--pass must be 1 or 2");
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJson(path, timeoutMs = 60_000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(`${origin}${path}`, { headers: UA, signal: ctrl.signal });
    let body = null;
    try {
      body = await r.json();
    } catch {
      /* not JSON */
    }
    return { status: r.status, body };
  } catch (e) {
    return { status: 0, body: null, error: String(e?.message ?? e) };
  } finally {
    clearTimeout(t);
  }
}

function loadProgress() {
  if (!existsSync(progressPath)) return { origin, pass, started: new Date().toISOString(), done: {} };
  const p = JSON.parse(readFileSync(progressPath, "utf8"));
  if (p.origin !== origin) {
    console.error(`progress file ${progressPath} is for ${p.origin}, not ${origin} — pass --progress`);
    process.exit(2);
  }
  return p;
}
const saveProgress = (p) => writeFileSync(progressPath, JSON.stringify({ ...p, updated: new Date().toISOString() }, null, 1));

function table(rows) {
  const w = [Math.max(...rows.map((r) => String(r[0]).length)), Math.max(...rows.map((r) => String(r[1]).length))];
  return rows.map(([k, v]) => `  ${String(k).padEnd(w[0])}  ${String(v).padStart(w[1])}`).join("\n");
}

async function communityTracks(stems) {
  const r = await getJson(`/api/community?limit=5000${stems ? "&stems=1" : ""}`, 180_000);
  const list = r.body?.tracks;
  if (!Array.isArray(list)) throw new Error(`/api/community answered ${r.status}`);
  return list.filter((t) => !onlyIds || onlyIds.has(t.videoId));
}

// ---- pass 1 -------------------------------------------------------------------------------------
// "unnamed" is not settled: it cost LRCLIB nothing, and a re-run after the identity lands can name it.
const SETTLED_1 = new Set(["synced", "plain", "instrumental", "miss"]);
const KNOWN_1 = new Set([...SETTLED_1, "unnamed"]);
function summary1(p, total) {
  const n = { synced: 0, plain: 0, instrumental: 0, miss: 0, unnamed: 0, failed: 0 };
  let fresh = 0;
  for (const r of Object.values(p.done)) {
    n[KNOWN_1.has(r.status) ? r.status : "failed"]++;
    if (r.cached === false && SETTLED_1.has(r.status)) fresh++;
  }
  const done = Object.values(p.done).filter((r) => SETTLED_1.has(r.status)).length;
  return [
    `pass 1 — ${origin} — ${done}/${total ?? "?"} tracks settled (answered by a fresh LRCLIB lookup: ${fresh}, from D1: ${done - fresh})`,
    table([
      ["synced (line-timed)", n.synced],
      ["plain (words, no clock)", n.plain],
      ["instrumental", n.instrumental],
      ["miss", n.miss],
      ["unnamed (no artist/title; retried next run)", n.unnamed],
      ["failed (retried next run)", n.failed],
    ]),
  ].join("\n");
}

async function pass1() {
  const p = loadProgress();
  const tracks = await communityTracks(false);
  // Refuse to run against a server that doesn't have the route: every call would 404 and nothing
  // would be cached.
  const probe = await getJson(`/api/lyrics/lookup?v=${tracks[0]?.videoId ?? "xxxxxxxxxxx"}`);
  if (probe.status === 404) {
    console.error(`${origin} has no /api/lyrics/lookup (404) — deploy first.`);
    process.exit(1);
  }
  const todo = tracks.filter((t) => !SETTLED_1.has(p.done[t.videoId]?.status)).slice(0, limit);
  console.log(`pass 1: ${tracks.length} community tracks, ${todo.length} to look up at ${rate}/s → ${progressPath}`);
  const gap = 1000 / rate;
  let i = 0;
  for (const t of todo) {
    i++;
    const t0 = Date.now();
    let r;
    for (let attempt = 0; attempt < 4; attempt++) {
      r = await getJson(`/api/lyrics/lookup?v=${encodeURIComponent(t.videoId)}`);
      if (r.status !== 429) break;
      console.log(`  429 — backing off 30 s`);
      await sleep(30_000);
    }
    const status = r.status === 200 ? r.body?.status ?? "failed" : "failed";
    p.done[t.videoId] = { status, cached: r.body?.cached ?? null, http: r.status, artist: r.body?.artist ?? null, title: r.body?.title ?? null, at: Date.now() };
    saveProgress(p);
    console.log(`  [${i}/${todo.length}] ${t.videoId} ${status.padEnd(12)} ${r.body?.cached ? "(D1)" : status === "unnamed" ? "(no name to ask with)" : r.status === 200 ? "(LRCLIB)" : `(http ${r.status}${r.error ? ` ${r.error}` : ""})`} ${r.body?.artist ?? ""}${r.body?.title ? ` — ${r.body.title}` : ""}`);
    const wait = gap - (Date.now() - t0);
    if (wait > 0 && i < todo.length) await sleep(wait);
  }
  console.log("\n" + summary1(p, tracks.length));
}

// ---- pass 2 -------------------------------------------------------------------------------------
const SETTLED_2 = new Set(["pooled", "already", "no-lyrics", "no-stem"]);
// An "unnamed" track is retried: once the identity lands, the server can name it.
const settled2 = (r) => !!r && SETTLED_2.has(r.outcome) && r.lookup !== "unnamed";
function summary2(p, total) {
  const n = {};
  const offsets = [];
  for (const r of Object.values(p.done)) {
    const k = r.outcome === "pooled" ? `pooled ${r.pooled?.model ?? ""}`.trim() : r.outcome === "no-lyrics" ? `no lyrics (${r.lookup})` : r.outcome;
    n[k] = (n[k] ?? 0) + 1;
    if (r.outcome === "pooled" && typeof r.offset === "number") offsets.push(Math.abs(r.offset));
  }
  offsets.sort((a, b) => a - b);
  const med = offsets.length ? offsets[Math.floor(offsets.length / 2)] : null;
  return [
    `pass 2 — ${origin} — ${Object.keys(p.done).length}/${total ?? "?"} tracks with a shared stem set handled`,
    table(Object.entries(n).sort()),
    offsets.length ? `  whole-track offset applied: median ${med.toFixed(2)} s, max ${offsets.at(-1).toFixed(2)} s, nonzero on ${offsets.filter((x) => x > 0).length} of ${offsets.length} measured tracks` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

async function buildHarness() {
  const outDir = join(cacheDir, "harness");
  await build({
    configFile: false,
    logLevel: "error",
    root: here,
    base: "/__lyrics-backfill/",
    resolve: { alias: { "@htl": join(repo, "src/htl") } },
    worker: { format: "es" },
    build: { outDir, emptyOutDir: true, minify: false, target: "esnext", rollupOptions: { input: join(here, "backfill.harness.html") } },
  });
  return outDir;
}

function findChrome() {
  const given = arg("chrome", null);
  if (given) return given;
  const base = join(homedir(), ".cache/ms-playwright");
  const dirs = existsSync(base) ? readdirSync(base).filter((d) => d.startsWith("chromium-")).sort().reverse() : [];
  for (const d of dirs) {
    const exe = join(base, d, "chrome-linux64/chrome");
    if (existsSync(exe)) return exe;
  }
  throw new Error("no Chromium found — pass --chrome");
}

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".css": "text/css", ".json": "application/json" };

async function pass2() {
  const p = loadProgress();
  const all = await communityTracks(true);
  const withStems = all.filter((t) => t.stems);
  const todo = withStems.filter((t) => !settled2(p.done[t.videoId])).slice(0, limit);
  console.log(`pass 2: ${all.length} community tracks, ${withStems.length} with a shared stem set, ${todo.length} to do → ${progressPath}`);
  if (!todo.length) return console.log("\n" + summary2(p, withStems.length));

  const harnessDir = await buildHarness();
  const browser = await chromium.launch({ executablePath: findChrome(), args: ["--no-sandbox"] });
  const context = await browser.newContext();
  await context.route(`${origin}/__lyrics-backfill/**`, (rt) => {
    const rel = new URL(rt.request().url()).pathname.slice("/__lyrics-backfill/".length) || "backfill.harness.html";
    const file = join(harnessDir, rel);
    if (!file.startsWith(harnessDir) || !existsSync(file)) return rt.fulfill({ status: 404, body: "" });
    rt.fulfill({ status: 200, contentType: TYPES[extname(file)] ?? "application/octet-stream", body: readFileSync(file) });
  });
  let i = 0;
  try {
    for (const t of todo) {
      i++;
      const rec = { at: Date.now() };
      const pooled = (await getJson(`/api/lyrics?v=${t.videoId}`)).body?.transcript;
      if (pooled && (pooled.model === "aligned" || pooled.model === "estimated")) {
        Object.assign(rec, { outcome: "already", pooled: { model: pooled.model, ver: pooled.ver } });
      } else {
        const look = await getJson(`/api/lyrics/lookup?v=${t.videoId}`);
        const st = look.body?.status ?? `http ${look.status}`;
        if (st !== "synced" && st !== "plain") {
          Object.assign(rec, { outcome: look.status === 200 && st !== "failed" ? "no-lyrics" : "error", lookup: st });
        } else {
          const page = await context.newPage();
          page.on("pageerror", (e) => console.log(`    page error: ${e.message}`));
          try {
            await page.goto(`${origin}/__lyrics-backfill/backfill.harness.html`);
            await page.waitForFunction(() => typeof globalThis.lyricsBackfill === "function", null, { timeout: 30_000 });
            const r = await page.evaluate((job) => globalThis.lyricsBackfill(job), { videoId: t.videoId, title: t.title, duration: t.duration, namespaces: STEM_NAMESPACES });
            Object.assign(rec, r, { lookup: st });
          } catch (e) {
            Object.assign(rec, { outcome: "error", error: String(e?.message ?? e).slice(0, 200), lookup: st });
          } finally {
            await page.close();
          }
        }
      }
      p.done[t.videoId] = rec;
      saveProgress(p);
      const extra = rec.outcome === "pooled" ? `${rec.pooled.model} v${rec.pooled.ver}, ${rec.lines} lines${rec.offset != null ? `, offset ${rec.offset.toFixed(2)} s, ${Math.round((rec.confidence ?? 0) * 100)}% on singing` : ""}, ${(rec.ms / 1000).toFixed(1)} s` : rec.lookup ?? rec.status ?? rec.error ?? "";
      console.log(`  [${i}/${todo.length}] ${t.videoId} ${String(rec.outcome).padEnd(10)} ${extra}`);
    }
  } finally {
    await browser.close();
  }
  console.log("\n" + summary2(p, withStems.length));
}

if (has("summary")) {
  const p = loadProgress();
  console.log(pass === 1 ? summary1(p) : summary2(p));
} else if (pass === 1) await pass1();
else await pass2();
