#!/usr/bin/env node
// CLOCKLAB — can htl schedule audio against a clock to musical accuracy? (DAW layer, step 0)
//
// ★ WHY THIS EXISTS. Every stage of the studio layer (docs/daw-layer.md §8) rests on one assumption
// nothing in the tree proves: that events can be placed on a musical grid and LAND there. Today
// nothing schedules anything — transport is postMessage with no time argument and the sampler is
// src.start(0, …) on every path — so there is no in-tree evidence either way.
//
// ★ WHAT IT SEPARATES. Two different things can be late, and they need different fixes:
//   (1) the VOICE: does AudioBufferSourceNode.start(when) begin on the frame it was asked for?
//       The audio thread renders it, so by spec it should be exact. OFFLINE measures this floor.
//   (2) the SCHEDULER: a main-thread lookahead loop (wake ~25 ms, schedule the next ~100 ms) must
//       wake in time. If htl's busy main thread holds it past an event's `when`, start() is given a
//       time in the past and the voice fires late. REALTIME under synthetic main-thread LOAD
//       measures this, which is the real question.
// Onsets are read INSIDE the graph by a worklet that stamps the absolute frame of each impulse, so
// output-device latency (constant, reported separately as outputLatency) is excluded on purpose:
// it shifts every event equally and is not a scheduling error.
//
// ★ WHAT A FAILURE MEANS, stated before running so the result can go either way:
//   - OFFLINE error ≠ 0 frames  → the voice itself is inexact; the instrument is suspect, stop.
//   - REALTIME error large or DRIFTING under load → main-thread scheduling cannot carry the lanes;
//     they must be driven from a worklet (a bigger stage 1). Bounded, non-drifting, single-digit ms
//     even under heavy load → the plan's stage 1 stands as written.
//
//   node scripts/clocklab/clocklab.mjs                    # offline + realtime, 3 tempos x 3 loads, 20 s each
//   node scripts/clocklab/clocklab.mjs --seconds 60       # the spec's 60 s runs
//   node scripts/clocklab/clocklab.mjs --lookahead 100 --wake 25
//   node scripts/clocklab/clocklab.mjs --loads spikes --no-offline --lookahead 500   # stall tolerance
//   node scripts/clocklab/clocklab.mjs --json
//
// Needs: playwright-core + a Chromium (auto-discovered from ~/.cache/ms-playwright or PATH).
import { chromium } from "playwright-core";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

function parseArgs(argv) {
  const a = { seconds: 20, lookahead: 100, wake: 25, tempos: [90, 120, 174], loads: ["none", "draw", "spikes"], json: false, noOffline: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--seconds") (a.seconds = Number(v)), i++;
    else if (k === "--lookahead") (a.lookahead = Number(v)), i++;
    else if (k === "--wake") (a.wake = Number(v)), i++;
    else if (k === "--tempos") (a.tempos = v.split(",").map(Number)), i++;
    else if (k === "--loads") (a.loads = v.split(",")), i++;
    else if (k === "--no-offline") a.noOffline = true;
    else if (k === "--json") a.json = true;
  }
  return a;
}

function findChromium() {
  const root = resolve(homedir(), ".cache/ms-playwright");
  if (existsSync(root))
    for (const d of readdirSync(root).sort().reverse())
      for (const p of [resolve(root, d, "chrome-linux/chrome"), resolve(root, d, "chrome-linux64/chrome"), resolve(root, d, "chrome-headless-shell-linux64/chrome-headless-shell")])
        if (existsSync(p)) return p;
  return undefined; // fall back to playwright's own resolution
}

// Stamp the absolute frame AND the amplitude of every rising edge, streamed to the main thread each
// render quantum. ★ Each impulse's amplitude ENCODES ITS EVENT INDEX (see amp()), so pairing an
// onset with the event that produced it is exact by construction rather than inferred by order.
//
// Why: the first version paired greedily by time ("nearest onset at or after the intended frame").
// One undetected onset then shifted every later pairing by one slot, and a run with ZERO late
// schedules reported p50 = 86.21 ms — exactly one 16th at 174 BPM. The instrument manufactured a
// failure. The numbers contradicting each other (late-sched=0 vs every error = one step) was the tell.
const STAMPER_SRC = `
class Stamper extends AudioWorkletProcessor {
  constructor() { super(); this.prev = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) { let hits = null;
      for (let i = 0; i < ch.length; i++) { const s = ch[i]; if (s > 0.1 && this.prev <= 0.1) (hits ||= []).push([currentFrame + i, s]); this.prev = s; }
      if (hits) this.port.postMessage(hits); }
    return true;
  }
}
registerProcessor("stamper", Stamper);`;

// ── everything below this line runs IN THE PAGE ──────────────────────────────────────────────────
const PAGE_SCRIPT = String.raw`
// Worklet source is injected as a JSON string from Node (see STAMPER_SRC) — no nested template.
const STAMPER = ${JSON.stringify(STAMPER_SRC)};

// Event k's impulse amplitude: 0.30 + 0.0005 * (k mod 600), i.e. inside [0.30, 0.60). Any TWO
// impulses landing on the same frame sum to >= 0.60, so a collision (several late events released
// together after a stall) is detected as a collision instead of being misread as one event.
const RESIDUES = 600;
const amp = (k) => 0.3 + 0.0005 * (k % RESIDUES);
const decode = (v) => (v >= 0.6 - 1e-4 ? -1 : Math.round((v - 0.3) / 0.0005)); // -1 = collision
function impulse(ctx, k) { const b = ctx.createBuffer(1, 1, ctx.sampleRate); b.getChannelData(0)[0] = amp(k); return b; }
const sixteenth = (bpm) => 60 / bpm / 4;

function stats(errs) {
  if (!errs.length) return null;
  const s = [...errs].sort((x, y) => x - y);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
  const mean = errs.reduce((a, b) => a + b, 0) / errs.length;
  return { n: errs.length, min: s[0], p50: q(0.5), p95: q(0.95), p99: q(0.99), max: s[s.length - 1], mean };
}
// Drift: slope of error vs event index over the run, in frames per minute — a clock that slowly
// walks away from the grid shows here even when every single error is small.
function drift(errs, perMin) {
  const n = errs.length; if (n < 2) return 0;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) { sx += i; sy += errs[i]; sxx += i * i; sxy += i * errs[i]; }
  const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx || 1);
  return slope * perMin;
}

// Pair by ENCODED INDEX: a hit decoding to residue r belongs to the intended event with k ≡ r (mod
// RESIDUES) nearest in time (residues repeat only every 600 events, ~52 s at 174 BPM). Collisions are
// reported separately — they are a real finding (a stall released several events at once), not an
// absence. Errors stay in event order so drift() is computed over the true sequence.
function pair(intended, hits) {
  const byEvent = new Array(intended.length).fill(null);
  let collisions = 0, unmatched = 0;
  for (const [frame, v] of hits) {
    const r = decode(v);
    if (r < 0) { collisions++; continue; }
    let best = -1, bestD = Infinity;
    for (let k = r; k < intended.length; k += RESIDUES) { const d = Math.abs(frame - intended[k]); if (d < bestD) { bestD = d; best = k; } }
    if (best < 0 || byEvent[best] !== null) { unmatched++; continue; }
    byEvent[best] = frame - intended[best];
  }
  const errs = byEvent.filter((e) => e !== null);
  return { errs, missing: byEvent.filter((e) => e === null).length, collisions, unmatched };
}

async function offline(bpm, seconds) {
  const sr = 48000;
  const ctx = new OfflineAudioContext(1, Math.ceil((seconds + 1) * sr), sr);
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([STAMPER], { type: "text/javascript" })));
  const stamp = new AudioWorkletNode(ctx, "stamper");
  stamp.connect(ctx.destination);
  const step = sixteenth(bpm); const intended = [];
  for (let t = 0.25; t < seconds; t += step) {
    const f = Math.round(t * sr); intended.push(f);
    const s = ctx.createBufferSource(); s.buffer = impulse(ctx, intended.length - 1); s.connect(stamp); s.start(f / sr);
  }
  const hits = []; stamp.port.onmessage = (e) => { for (const h of e.data) hits.push(h); };
  await ctx.startRendering();
  await new Promise((r) => setTimeout(r, 200)); // let the last batches land
  const p = pair(intended, hits);
  return { bpm, sr, ...p, stats: stats(p.errs), driftFramesPerMin: drift(p.errs, 60 / step) };
}

// Synthetic main-thread load. "draw" mimics htl's own measured cost (WaveformViewport.draw ~13-17 ms
// per frame per deck, decision a21e87cb): ~16 ms of busy work every frame. "spikes" adds rare long
// stalls (GC, layout, a decode landing) of 40-120 ms, which is what actually breaks lookahead.
function startLoad(kind) {
  if (kind === "none") return () => {};
  let stop = false;
  const busy = (ms) => { const e = performance.now() + ms; while (performance.now() < e) {} };
  const frame = () => { if (stop) return; busy(16); if (kind === "spikes" && Math.random() < 0.04) busy(40 + Math.random() * 80); requestAnimationFrame(frame); };
  // rAF throttles in a hidden/headless page, so drive the same cadence from a timer as well.
  const iv = setInterval(() => { if (!stop) { busy(16); if (kind === "spikes" && Math.random() < 0.04) busy(40 + Math.random() * 80); } }, 33);
  requestAnimationFrame(frame);
  return () => { stop = true; clearInterval(iv); };
}

async function realtime(bpm, seconds, load, lookaheadMs, wakeMs) {
  const ctx = new AudioContext({ latencyHint: "interactive" });
  await ctx.resume();
  if (ctx.state !== "running") return { bpm, load, error: "AudioContext did not run (state=" + ctx.state + ")" };
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([STAMPER], { type: "text/javascript" })));
  const sr = ctx.sampleRate;
  const stamp = new AudioWorkletNode(ctx, "stamper");
  const hits = []; stamp.port.onmessage = (e) => { for (const h of e.data) hits.push(h); };
  const sink = ctx.createGain(); sink.gain.value = 0; // keep the graph pulled without making noise
  stamp.connect(sink).connect(ctx.destination);
  const step = sixteenth(bpm);
  const t0 = ctx.currentTime + 0.5; const end = t0 + seconds;
  const intended = []; let next = t0; let lateSchedules = 0; let worstWakeGapMs = 0; let lastWake = performance.now();
  const stopLoad = startLoad(load);
  await new Promise((done) => {
    const tick = () => {
      const now = performance.now(); worstWakeGapMs = Math.max(worstWakeGapMs, now - lastWake); lastWake = now;
      const horizon = ctx.currentTime + lookaheadMs / 1000;
      while (next < horizon && next < end) {
        const f = Math.round(next * sr); intended.push(f);
        if (f / sr < ctx.currentTime) lateSchedules++; // asked for a moment that has already passed
        const s = ctx.createBufferSource(); s.buffer = impulse(ctx, intended.length - 1); s.connect(stamp); s.start(f / sr);
        next += step;
      }
      if (ctx.currentTime > end + 0.3) { clearInterval(iv); done(); }
    };
    const iv = setInterval(tick, wakeMs); tick();
  });
  stopLoad();
  await new Promise((r) => setTimeout(r, 200));
  const p = pair(intended, hits);
  const ms = p.errs.map((f) => (f / sr) * 1000);
  const out = { bpm, load, sr, baseLatencyMs: ctx.baseLatency * 1000, outputLatencyMs: (ctx.outputLatency || 0) * 1000,
    lookaheadMs, wakeMs, lateSchedules, worstWakeGapMs, missing: p.missing, collisions: p.collisions, unmatched: p.unmatched,
    statsMs: stats(ms), driftMsPerMin: drift(ms, 60 / step) };
  await ctx.close();
  return out;
}

window.__clocklab = { offline, realtime };
`;

const PAGE_HTML = `<!doctype html><meta charset="utf-8"><title>clocklab</title><script>${PAGE_SCRIPT}</script>`;

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const browser = await chromium.launch({
    executablePath: findChromium(),
    args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling", "--disable-renderer-backgrounding"],
  });
  const page = await browser.newPage();
  // http://localhost is a SECURE CONTEXT, which audioWorklet requires; route interception serves the
  // page without needing the dev worker to be up.
  await page.route("http://localhost/clocklab", (r) => r.fulfill({ contentType: "text/html", body: PAGE_HTML }));
  await page.goto("http://localhost/clocklab");
  const ua = await page.evaluate(() => navigator.userAgent);

  const results = { ua, args: a, offline: [], realtime: [] };
  for (const bpm of a.noOffline ? [] : a.tempos) {
    const r = await page.evaluate(([b, s]) => window.__clocklab.offline(b, s), [bpm, a.seconds]);
    results.offline.push(r);
    if (!a.json) {
      const st = r.stats;
      console.log(`OFFLINE  ${String(bpm).padStart(3)} bpm  n=${st?.n ?? 0} missing=${r.missing} collisions=${r.collisions} unmatched=${r.unmatched}  err frames min/p50/max = ${st?.min}/${st?.p50}/${st?.max}  drift ${r.driftFramesPerMin.toFixed(3)} fr/min`);
    }
  }
  for (const load of a.loads)
    for (const bpm of a.tempos) {
      const r = await page.evaluate(([b, s, l, la, w]) => window.__clocklab.realtime(b, s, l, la, w), [bpm, a.seconds, load, a.lookahead, a.wake]);
      results.realtime.push(r);
      if (!a.json) {
        if (r.error) { console.log(`REALTIME ${bpm} ${load}: ${r.error}`); continue; }
        const st = r.statsMs;
        const f = (x) => (x == null ? "—" : x.toFixed(2));
        console.log(`REALTIME ${String(bpm).padStart(3)} bpm load=${load.padEnd(6)} n=${st?.n ?? 0} miss=${r.missing} coll=${r.collisions} unm=${r.unmatched} late-sched=${r.lateSchedules}  err ms p50/p95/p99/max = ${f(st?.p50)}/${f(st?.p95)}/${f(st?.p99)}/${f(st?.max)}  drift ${r.driftMsPerMin.toFixed(3)} ms/min  worst wake gap ${r.worstWakeGapMs.toFixed(0)} ms  (out latency ${r.outputLatencyMs.toFixed(1)} ms, excluded)`);
      }
    }
  await browser.close();
  if (a.json) console.log(JSON.stringify(results, null, 2));
  else console.log(`\n${ua}\nlookahead ${a.lookahead} ms, wake ${a.wake} ms, ${a.seconds} s per run. Errors are measured in-graph; output latency is constant and excluded.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
