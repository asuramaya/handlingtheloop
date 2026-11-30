#!/usr/bin/env node
// EARLAB — does SYNC sound in sync? Measured from the AUDIO the real engine puts out.
//
// Operator, 2026-11-18: "sync is misaligned, from the start they are off and they do not stay synced,
// dig into this in depth and fix. write a sync harness and make it flawless."
//
// Why another rig. Every earlier one (synclab/fxlab --sync-*, gridAccuracy) read the GRID: the
// engine's phase error, or positions mapped through a beat list. A grid wrong the same way on both
// decks, or a lock that agrees with a wrong grid, scores perfect there. This one never asks the grid
// whether the decks are together. It:
//   1. fetches REAL tracks (the local worker's /api/audio, cached under ~/.cache/htl-earlab),
//   2. loads two into the REAL engine in headless Chromium — AudioEngine, Deck, the stretch worklet,
//      the app's analysis (detectBeatgrid), the SYNC press the board makes (engine.toggleSync), the
//      deck's play/seek/loop/tempo calls,
//   3. records each deck's OUTPUT through an AudioWorklet tap on one sample clock,
//   4. reads, per window: the audible offset between the decks (kick-band onset envelopes
//      cross-correlated, ms, folded to ±half a beat), each deck's grid lines against its OWN onsets
//      (ms), the offset the GRIDS claim, and the engine's own phase error — so where those disagree
//      the culprit is named, not inferred,
//   5. reads each deck's bar profile (kick and snare strength on beats 1-4 under its own downbeat).
//
// Offline mode (default) renders through an OfflineAudioContext that the harness suspends every
// 40 ms of render time to run the engine's own 80 ms phase-lock tick and the scripted presses:
// deterministic and many times faster than real time. --realtime runs a real AudioContext with the
// engine's own timer, for checking the offline drive against the real thing.
//
// The measurement itself (src/htl/debug/earMeasure.ts) is unit-tested against known offsets
// (earMeasure.test.ts). --control runs two in-browser positive controls: the same file on both decks
// from the same place without SYNC (must read 0), and a twin pair with deck B's grid moved 20 ms off
// its own audio (must read the pair ~20 ms apart while the grids and the engine say 0).
//
// ★ TWIN PAIRS. Cross-correlating two DIFFERENT tracks lines up whatever transients they share, and
// two tracks rarely put the same instrument on the beat (French house's off-beat hat against tech
// house's on-beat clap reads half a beat apart with the kicks together). So the default pairs are a
// track against ITSELF resampled (ffmpeg asetrate, x1.034 by default: a different file at a
// different BPM and pitch, analysed on its own, so its grid has its own errors), cued at the same
// music plus 0.37 of a beat that SYNC has to remove. A window counts only where the correlation has a
// clear peak (4x its mean) and the kick band and the broadband agree within 15 ms. barLag reads the
// whole-beat offset within the bar, which the twin makes unambiguous.
//
// READING THE TABLE: pairKick = what you HEAR (B's kicks after A's, ms); gridPair = what the two
// GRIDS say; engine = the lock's own error; gridA/gridB = each deck's lines against its own onsets
// (noisy on dense music: a gauge, not a verdict); barLag = beats of A's bar between the two decks'
// music; gridBar = the same per the grids.
//
// Usage:
//   node scripts/synclab/earlab.mjs                             # twin matrix (TWINS), engage-cued
//   node scripts/synclab/earlab.mjs --twins galantis,doom --scenario engage-cued,engage-live,events --seconds 200
//   node scripts/synclab/earlab.mjs --control
//   node scripts/synclab/earlab.mjs --pair house --scenario engage-cued    # different tracks (see above)
//   node scripts/synclab/earlab.mjs --grids --twinratios 0.96,1.04 --out g.json   # analysis only: BPM,
//        beats, off-beat low-band ratio per track and twin; flags a twin whose BPM is not base x ratio
//   node scripts/synclab/earlab.mjs --gridcheck                 # each grid against its own audio
//   flags: --engine wsola|pv  --quality fast|balanced|hifi  --keylock 0|1  --realtime  --ratio 1.034
//          --offset 0.37 (beats B is cued off)  --origin http://127.0.0.1:5173  --out file.json  --json
//
// MEASURED (2026-11-18, 8 real twins, engage-cued, 150 s, WSOLA, key lock on), the shipped build:
//   Stardust and Lose Yourself a HALF BEAT apart throughout (214 / 334 ms median), the others 5-14 ms
//   median with 24-31 ms worst; after the v6 grid, the bar-aligned start and the worklet fixes: see
//   the commit messages on fix/sync-harness for the per-track table.
//
// Needs: playwright-core + a Chromium (~/.cache/ms-playwright), vite, a local worker serving /api/audio.

import { build } from "vite";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > -1 ? process.argv[i + 1] : d;
};
const has = (k) => process.argv.includes(`--${k}`);

// Real material, by genre. The ids are community tracks the local worker already holds.
export const TRACKS = {
  stardust: { id: "Hf244LCkkLc", note: "Stardust - Music Sounds Better With You (French house, ~124)" },
  galantis: { id: "h8rxsShxan4", note: "Galantis - Runaway (big-room/pop house, ~126)" },
  summit: { id: "NXiadwKM-bA", note: "John Summit - Where You Are (tech house, ~126)" },
  afro: { id: "oqvVJjEK2H4", note: "I Will Survive Afro House remix (~120)" },
  orbital: { id: "Np_NsRgb4Eg", note: "Orbital - Halcyon + On + On (techno/breaks)" },
  eminem: { id: "xFYQQPAOz7Y", note: "Eminem - Lose Yourself (hip-hop, live-ish, ~86)" },
  doom: { id: "gQtKJbptcns", note: "MF DOOM - Rapp Snitch Knishes (hip-hop, syncopated)" },
  tyler: { id: "HS1OUFCfFdY", note: "Tyler, The Creator - Thought I Was Dead (hip-hop)" },
  nirvana: { id: "hTWKbfoikeg", note: "Nirvana - Smells Like Teen Spirit (live drums, drift)" },
  metallica: { id: "CD-E-LDc384", note: "Metallica - Enter Sandman (live drums)" },
  deathgrips: { id: "bvNLFpwAdBc", note: "Death Grips - Spikes (breakbeat/industrial)" },
};
// Twin pairs (a track against itself resampled): the trustworthy ear measurement, see main().
export const TWINS = ["galantis", "stardust", "summit", "afro", "eminem", "doom", "nirvana", "metallica"];
export const PAIRS = {
  // different songs: what a DJ actually mixes (operator, 2026-11-18: synced decks "fall out of
  // alignment"). Each grid's local errors are independent here, unlike a twin's.
  house: ["stardust", "galantis"],
  house2: ["galantis", "summit"],
  house3: ["summit", "orbital"],
  hiphop: ["tyler", "doom"],
  hiphop2: ["doom", "eminem"], // 95 against 171 (an 86 read double): a half/double pair
  cross: ["galantis", "eminem"],
  live: ["nirvana", "metallica"],
  afro: ["afro", "stardust"],
};

// Scenarios: the DJ moves, as timed presses. A plays from t=0.5; B is cued.
const S = (at, d, deck, a) => ({ at, do: d, deck, arg: a });
export function scenario(name, secs) {
  switch (name) {
    case "engage-cued": // the everyday move: B waits at its cue, SYNC on B, then play B
      return [S(0.5, "play", "A"), S(4, "sync", "B"), S(6, "play", "B")];
    case "engage-live": // B already playing out of phase, then SYNC
      return [S(0.5, "play", "A"), S(2, "play", "B"), S(8, "sync", "B")];
    case "events": // after a lock: hot-cue-style seeks, beat jumps, a loop, a tempo move on the master
      return [
        S(0.5, "play", "A"), S(4, "sync", "B"), S(6, "play", "B"),
        S(30, "jump", "B", 8), S(45, "jump", "B", -4), S(60, "loop", "B", 4), S(72, "exitLoop", "B"),
        S(90, "tempo", "A", 3), S(120, "tempo", "A", -2), S(150, "loop", "A", 8), S(165, "exitLoop", "A"),
        S(Math.min(secs - 20, 180), "seek", "B", 60),
      ];
    case "nosync-same": // control: both decks play from the same place, no SYNC: must read 0
      return [S(0.5, "play", "A"), S(0.5, "play", "B")];
    case "tempo": // a tempo move on the master under a locked pair
      return [S(0.5, "play", "A"), S(4, "sync", "B"), S(6, "play", "B"), S(30, "tempo", "A", 3), S(60, "tempo", "A", -2)];
    case "loop-tempo": // a loop on the follower, then a tempo move on the master
      return [S(0.5, "play", "A"), S(4, "sync", "B"), S(6, "play", "B"), S(30, "loop", "B", 4), S(42, "exitLoop", "B"), S(60, "tempo", "A", 3)];
    case "jumps-tempo":
      return [S(0.5, "play", "A"), S(4, "sync", "B"), S(6, "play", "B"), S(30, "jump", "B", 8), S(45, "jump", "B", -4), S(60, "tempo", "A", 3)];
    case "events-notempo":
      return [S(0.5, "play", "A"), S(4, "sync", "B"), S(6, "play", "B"), S(30, "jump", "B", 8), S(45, "jump", "B", -4), S(60, "loop", "B", 4), S(72, "exitLoop", "B")];
    case "loop-master": // an 8-beat loop on the master, then out
      return [S(0.5, "play", "A"), S(4, "sync", "B"), S(6, "play", "B"), S(30, "loop", "A", 8), S(45, "exitLoop", "A")];
    case "seek": // a jump on the follower to somewhere else in the track
      return [S(0.5, "play", "A"), S(4, "sync", "B"), S(6, "play", "B"), S(30, "seek", "B", 60)];
    case "drift": // just hold, long
    default:
      return [S(0.5, "play", "A"), S(4, "sync", "B"), S(6, "play", "B")];
  }
}

function findChrome() {
  const cache = resolve(homedir(), ".cache/ms-playwright");
  if (existsSync(cache)) {
    for (const d of readdirSync(cache).filter((x) => x.startsWith("chromium")).sort().reverse()) {
      for (const rel of ["chrome-linux64/chrome", "chrome-linux/chrome", "chrome-headless-shell-linux64/chrome-headless-shell"]) {
        const p = resolve(cache, d, rel);
        if (existsSync(p)) return p;
      }
    }
  }
  for (const p of ["/usr/bin/chromium", "/usr/bin/google-chrome"]) if (existsSync(p)) return p;
  return null;
}

async function fetchTrack(origin, id) {
  const dir = resolve(homedir(), ".cache/htl-earlab");
  mkdirSync(dir, { recursive: true });
  if (id.includes("@")) {
    // a twin: the same audio resampled by r (faster and higher by r), written once as WAV
    const [base, r] = id.split("@");
    const src = resolve(dir, `${base}.audio`);
    if (!existsSync(src)) await fetchTrack(origin, base);
    const out = resolve(dir, `${base}@${r}.wav`);
    if (!existsSync(out)) execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", src, "-af", `aresample=48000,asetrate=${Math.round(48000 * Number(r))},aresample=48000`, "-ac", "2", "-t", "300", out]); // capped: a 10-minute mix as 48 kHz WAV runs a tab out of memory
    return readFileSync(out);
  }
  const f = resolve(dir, `${id}.audio`);
  if (existsSync(f)) return readFileSync(f);
  const r = await fetch(`${origin}/api/audio?v=${id}`);
  if (!r.ok) throw new Error(`earlab: ${id}: HTTP ${r.status}`);
  const b = Buffer.from(await r.arrayBuffer());
  writeFileSync(f, b);
  return b;
}

async function bundle() {
  const out = await build({
    configFile: false,
    logLevel: "error",
    build: { write: false, minify: false, target: "esnext", lib: { entry: resolve(here, "earlab.harness.ts"), formats: ["iife"], name: "earlab", fileName: () => "earlab.js" } },
  });
  const output = (Array.isArray(out) ? out[0] : out).output;
  return output.find((o) => o.type === "chunk" && o.isEntry).code;
}

const QUALITY = { fast: { frame: 512, search: 120, stride: 2 }, balanced: { frame: 1024, search: 200, stride: 2 }, hifi: { frame: 2048, search: 300, stride: 1 } };

export const CONF = 4;
export function summarise(r, events = [], kickOnly = false) {
  const refW = r.windows.filter((x) => x.both && x.refPairMs != null);
  if (refW.length) {
    const a = refW.slice(2).map((x) => Math.abs(x.refPairMs)).sort((p, q) => p - q);
    const q = (f) => (a.length ? a[Math.min(a.length - 1, Math.floor(f * a.length))] : null);
    return { byReference: true, engageMs: refW[0].refPairMs, holdMedianAbsMs: q(0.5), holdP95AbsMs: q(0.95), holdWorstAbsMs: a.length ? a[a.length - 1] : null, confident: `${refW.length}/${r.windows.filter((x) => x.both).length}`, driftMsPerMin: null, gridPairMedMs: null };
  }
  // Only windows where the correlation has a clear answer (conf >= 4: the peak 4x the mean over
  // all lags). A quiet intro or a breakdown has no pulse to compare and reads anything at all.
  // ...and where the kick band and the broadband agree (within 15 ms): a syncopated or swung pattern
  // can give the correlation two near-equal peaks half a beat apart, and the two bands then pick
  // different ones from window to window. Agreement is the evidence the answer is the beat.
  // (different songs: their broadband transients are different instruments, so only the kick band
  // compares like with like there, and only it is required: kickOnly)
  const w = r.windows.filter((x) => x.both && x.pairKickMs != null && x.pairKickConf >= CONF && (kickOnly || (x.pairBroadMs != null && Math.abs(x.pairKickMs - x.pairBroadMs) <= 15)));
  const abs = (v) => Math.abs(v);
  const first = w[0];
  const hold = w.slice(2);
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };
  const lin = (pts) => {
    if (pts.length < 3) return NaN;
    const n = pts.length, mx = pts.reduce((a, p) => a + p[0], 0) / n, my = pts.reduce((a, p) => a + p[1], 0) / n;
    let sxy = 0, sxx = 0;
    for (const [x, y] of pts) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; }
    return sxx ? (sxy / sxx) * 60 : NaN; // ms per minute
  };
  return {
    engageMs: first ? first.pairKickMs : null,
    engageAt: first ? first.t : null,
    holdMedianAbsMs: hold.length ? +med(hold.map((x) => abs(x.pairKickMs))).toFixed(1) : null,
    holdWorstAbsMs: hold.length ? Math.max(...hold.map((x) => abs(x.pairKickMs))) : null,
    holdP95AbsMs: hold.length ? (() => { const a = hold.map((x) => abs(x.pairKickMs)).sort((p, q) => p - q); return a[Math.min(a.length - 1, Math.floor(a.length * 0.95))]; })() : null,
    driftMsPerMin: +lin(hold.map((x) => [x.t, x.pairKickMs])).toFixed(2),
    gridAMedMs: +med(r.windows.map((x) => x.gridAMs).filter((x) => x != null)).toFixed(1),
    gridBMedMs: +med(r.windows.map((x) => x.gridBMs).filter((x) => x != null)).toFixed(1),
    gridPairMedMs: +med(hold.map((x) => x.gridPairMs).filter((x) => x != null)).toFixed(1),
    engineMedMs: +med(hold.map((x) => x.engineErrMs).filter((x) => x != null)).toFixed(1),
    // bars: the audio says B is this many beats into A's bar (twin pairs only), the grids say this
    barLagMed: +med(hold.filter((x) => x.pairKickConf >= CONF).map((x) => x.barLagBeats).filter((x) => x != null)).toFixed(2),
    gridBarMode: (() => { const c = [0, 0, 0, 0]; for (const x of hold) if (x.gridBarBeats != null) c[x.gridBarBeats]++; return c.indexOf(Math.max(...c)); })(),
    confident: `${w.length}/${r.windows.filter((x) => x.both).length}`,
    events,
  };
}

// Reference beats (--refs file: { key: { period, phase } }), each checked on the waveform.
let REFS = {};

async function main() {
  if (arg("refs")) REFS = JSON.parse(readFileSync(arg("refs"), "utf8"));
  const origin = arg("origin", "http://127.0.0.1:5173");
  const seconds = Number(arg("seconds", "150"));
  const engine = arg("engine", "wsola");
  const quality = QUALITY[arg("quality", "balanced")];
  const keylock = arg("keylock", "1") !== "0";
  const mode = has("realtime") ? "realtime" : "offline";
  const json = has("json");
  const runs = [];
  if (has("gridcheck")) {
    const exe0 = findChrome();
    const code0 = await bundle();
    const b0 = await chromium.launch({ executablePath: exe0, args: ["--no-sandbox"] });
    const page = await b0.newPage();
    const keys = arg("tracks") ? arg("tracks").split(",") : Object.keys(TRACKS);
    for (const k of keys) {
      const t = TRACKS[k];
      const buf = await fetchTrack(origin, t.id);
      await page.route(`https://earlab.local/t/${t.id}`, (rt) => rt.fulfill({ status: 200, contentType: "audio/mp4", body: buf }));
    }
    await page.route("https://earlab.local/", (rt) => rt.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>e</title>" }));
    await page.goto("https://earlab.local/");
    await page.addScriptTag({ content: code0 });
    for (const k of keys) {
      const r = await page.evaluate((u) => globalThis.earlabGridCheck(u), `https://earlab.local/t/${TRACKS[k].id}`);
      const med = (a) => { const s2 = a.filter((v) => v != null).sort((x, y) => x - y); return s2.length ? s2[s2.length >> 1] : NaN; };
      const good = r.rows.filter((x) => x.score >= 2.5); // windows with a clear pulse in the audio
      const absmed = (a) => med(a.filter((v) => v != null).map(Math.abs));
      console.log(`  ${k.padEnd(11)} ${String(r.bpm).padStart(7)}  windows ${good.length}/${r.rows.length}   tracked: |bias| ${absmed(good.map((x) => x.dyn)).toFixed(1)} ms, rms ${med(good.map((x) => x.dynRms)).toFixed(1)}   comb: |bias| ${absmed(good.map((x) => x.comb)).toFixed(1)}, rms ${med(good.map((x) => x.combRms)).toFixed(1)}   bias (signed) ${med(good.map((x) => x.dyn)).toFixed(1)}   broad-vs-kick pulse ${med(good.map((x) => x.broadVsKick)).toFixed(1)}`);
      console.log(`               kick fold: peak at ${r.kickFold.peak}% of the beat (x${r.kickFold.sharp}, at 50%: x${r.kickFold.at50})   broadband fold: peak ${r.broadFold.peak}% (x${r.broadFold.sharp})`);
      if (has("verbose")) for (const w of r.rows) console.log("     ", JSON.stringify(w));
    }
    await b0.close();
    return;
  }
  if (has("grids")) {
    // the analysis alone, for every track: written to --out (default /tmp/earlab-grids.json)
    const exe0 = findChrome();
    const code0 = await bundle();
    const b0 = await chromium.launch({ executablePath: exe0, args: ["--no-sandbox"] });
    const all = {};
    // every track, and with --twinratios r1,r2 each resampled twin too (expected BPM = base x r)
    const ratios = (arg("twinratios") || "").split(",").filter(Boolean).map(Number);
    const jobs = [];
    // --community: every track the worker's community list holds (title + artist kept for the report)
    let pool = Object.entries(TRACKS).map(([k, t]) => [k, t]);
    if (has("community")) {
      const list = (await (await fetch(`${origin}/api/community`)).json()).tracks ?? [];
      pool = list.map((t) => [t.videoId, { id: t.videoId, note: `${t.title} — ${t.artist}`, duration: t.duration }]).filter(([, t]) => !(t.duration > 900));
    }
    for (const [k, t] of pool) {
      jobs.push({ key: k, id: t.id, note: t.note });
      for (const r of ratios) jobs.push({ key: `${k}@${r}`, id: `${t.id}@${r}`, ratio: r, base: k });
    }
    for (const j of jobs) {
      // a fresh page per track: decoded audio is large and a long run otherwise runs the tab out of memory
      const page = await b0.newPage();
      let buf;
      try {
        buf = await fetchTrack(origin, j.id);
      } catch (e) {
        process.stderr.write(`earlab: ${j.key} not fetched: ${String(e).slice(0, 80)}\n`);
        await page.close();
        continue;
      }
      await page.route(`https://earlab.local/t/${encodeURIComponent(j.id)}`, (rt) => rt.fulfill({ status: 200, contentType: "application/octet-stream", body: buf }));
      await page.route("https://earlab.local/", (rt) => rt.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>e</title>" }));
      await page.goto("https://earlab.local/");
      await page.addScriptTag({ content: code0 });
      try {
        all[j.key] = { id: j.id, note: j.note, ...(await page.evaluate((u) => globalThis.earlabGrid(u), `https://earlab.local/t/${encodeURIComponent(j.id)}`)) };
      } catch (e) {
        process.stderr.write(`earlab: grid ${j.key} failed: ${String(e).slice(0, 120)}\n`);
        await page.close().catch(() => {});
        continue;
      }
      await page.close();
      const exp = j.ratio ? all[j.base].bpm * j.ratio : null;
      process.stderr.write(`earlab: grid ${j.key.padEnd(16)} ${String(all[j.key].bpm).padStart(7)} offbeat/beat low ${(all[j.key].offbeatRatio ?? 0).toFixed(2)}${exp ? `  (expected ${exp.toFixed(2)}${Math.abs(all[j.key].bpm / exp - 1) > 0.01 ? "  ✗ TEMPO WRONG" : ""})` : ""}\n`);
    }
    await b0.close();
    writeFileSync(arg("out", "/tmp/earlab-grids.json"), JSON.stringify(all));
    return;
  }
  // ★ TWIN PAIRS ARE THE TRUSTWORTHY ONES. Cross-correlating two DIFFERENT tracks aligns whatever
  // transients they share, and two tracks rarely put the same instrument on the beat: French house
  // with its open hat on the off-beat against tech house with its clap on the beat reads half a
  // beat apart when the kicks are perfectly together. So the default pairs are a track against
  // ITSELF RESAMPLED (ffmpeg asetrate: a genuinely different file at a different BPM, analysed
  // independently, so its grid has its own errors) and started a few bars further in: the same
  // drums on both decks, so the correlation can only line up kick with kick. Different-track pairs
  // remain available (--pair) and are labelled as such.
  if (has("control")) {
    runs.push({ label: "CONTROL same file, same start, no SYNC", a: TRACKS.galantis.id, b: TRACKS.galantis.id, scen: "nosync-same", aBeat: 32, bBeat: 32 });
    runs.push({ label: "CONTROL twin, B grid +20 ms off its audio", a: TRACKS.galantis.id, b: `${TRACKS.galantis.id}@1.034`, scen: "engage-cued", shift: 20, twin: { ratio: 1.034, offsetBeats: 0.37 } });
  } else if (arg("a")) {
    runs.push({ label: `${arg("a")} vs ${arg("b")}`, a: arg("a"), b: arg("b"), scen: arg("scenario", "drift") });
  } else if (arg("pair")) {
    const ps = arg("pair") === "all" ? Object.keys(PAIRS) : arg("pair").split(",");
    for (const p of ps)
      for (const sc of (arg("scenario") || "engage-cued").split(",")) runs.push({ label: `${p}:${sc} (different tracks)`, a: TRACKS[PAIRS[p][0]].id, b: TRACKS[PAIRS[p][1]].id, scen: sc, kickOnly: true, refA: REFS[PAIRS[p][0]], refB: REFS[PAIRS[p][1]] });
  } else {
    const twins = arg("twins") ? arg("twins").split(",") : TWINS;
    const r = Number(arg("ratio", "1.034"));
    for (const k of twins) for (const sc of (arg("scenario") || "engage-cued").split(",")) runs.push({ label: `twin ${k} x${r}:${sc}`, a: TRACKS[k].id, b: `${TRACKS[k].id}@${r}`, scen: sc, twin: { ratio: r, offsetBeats: Number(arg("offset", "0.37")) } });
  }
  const exe = findChrome();
  if (!exe) throw new Error("earlab: no Chromium");
  const ids = new Set(runs.flatMap((r) => [r.a, r.b]));
  const audio = new Map();
  for (const id of ids) audio.set(id, await fetchTrack(origin, id));
  process.stderr.write(`earlab: ${ids.size} tracks ready; bundling…\n`);
  const code = await bundle();
  const browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required", "--js-flags=--max-old-space-size=8192"] });
  const results = [];
  try {
    for (const r of runs) {
      const page = await browser.newPage();
      page.on("pageerror", (e) => process.stderr.write(`[pageerror] ${e.message}\n`));
      page.on("console", (m) => { if (m.type() === "error") process.stderr.write(`[page] ${m.text()}\n`); });
      await page.route("https://earlab.local/", (rt) => rt.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><meta charset=utf-8><title>earlab</title>" }));
      await page.route("https://earlab.local/t/*", (rt) => {
        const id = rt.request().url().split("/t/")[1];
        rt.fulfill({ status: 200, contentType: "application/octet-stream", body: audio.get(decodeURIComponent(id)) });
      });
      await page.goto("https://earlab.local/");
      await page.addScriptTag({ content: code });
      const spec = {
        a: `https://earlab.local/t/${encodeURIComponent(r.a)}`,
        b: `https://earlab.local/t/${encodeURIComponent(r.b)}`,
        aBeat: r.aBeat ?? Number(arg("abeat", "64")),
        bBeat: r.bBeat ?? Number(arg("bbeat", "72")), // two bars on: the same section, so the correlation compares like with like
        mode,
        seconds,
        engine,
        quality,
        keylock,
        steps: scenario(r.scen, seconds),
        shiftGridBMs: r.shift ?? 0,
        refA: r.refA,
        refB: r.refB,
        // B starts when the scenario first plays it; A from 0.5 s at its own tempo
        twin: r.twin ? { ...r.twin, lead: (scenario(r.scen, seconds).find((x) => x.deck === "B" && x.do === "play")?.at ?? 6) - 0.5 } : undefined,
      };
      process.stderr.write(`earlab: ${r.label} (${mode}, ${engine}, key lock ${keylock ? "on" : "off"}, ${seconds}s)…\n`);
      const t0 = Date.now();
      const out = await page.evaluate((s) => globalThis.earlabRun(s), spec);
      const sum = summarise(out, [], !!r.kickOnly);
      results.push({ ...r, spec: { mode, engine, keylock, seconds }, ...out, summary: sum, ms: Date.now() - t0 });
      if (!json) {
        console.log(`\n  ${r.label}   A ${out.gridA.bpm} bpm  B ${out.gridB.bpm} bpm   (${((Date.now() - t0) / 1000).toFixed(0)} s wall, analysis ${out.analyseMs} ms)`);
        console.log(`  bars  A kick ${out.bars.A.kick.join(" ")} snare ${out.bars.A.snare.join(" ")} | B kick ${out.bars.B.kick.join(" ")} snare ${out.bars.B.snare.join(" ")}`);
        console.log("     t   role          pairKick  conf  pairBroad  gridPair  engine   gridA   gridB(iqr)   rateB   barLag gridBar");
        for (const w of out.windows) {
          const f = (v, n = 7) => (v == null ? "—" : String(v)).padStart(n);
          console.log(`  ${f(w.t, 5)}  ${String(w.role).padEnd(12)} ${f(w.pairKickMs, 8)} ${f(w.pairKickConf, 5)} ${f(w.pairBroadMs, 9)} ${f(w.gridPairMs, 9)} ${f(w.engineErrMs, 7)} ${f(w.gridAMs)} ${f(w.gridBMs)}(${w.gridBIqr ?? "—"})  ${w.rateB}  ${f(w.barLagBeats, 6)} ${f(w.gridBarBeats, 4)}`);
        }
        console.log(`  SUMMARY ${JSON.stringify(sum)}`);
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
  const outFile = arg("out");
  if (outFile) writeFileSync(outFile, JSON.stringify(results, null, 1));
  if (json) console.log(JSON.stringify(results.map((x) => ({ label: x.label, summary: x.summary })), null, 1));
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1); });
