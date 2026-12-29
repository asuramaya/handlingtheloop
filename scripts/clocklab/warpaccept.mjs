// WARP ACCEPTANCE — Ableton's warping, in the real engine (studio/warp.ts). A "120 BPM track": a click
// on every beat over a 440 Hz tone. A 1-bar clip of it, repeated, in a song at 100 BPM.
//   - the first pass plays VARISPEED while the warp bakes (readiness never gates time): tone ≈ 367 Hz;
//   - once the warp is baked: the tone is 440 Hz (its own pitch) and the clicks sit on the song's beat
//     grid (0.6 s apart), judged against the song clock;
//   - the exported WAV is all warped: 440 Hz, clicks every 0.6 s.
// Needs the dev server: `npx vite --port 5199`. Then: node scripts/clocklab/warpaccept.mjs
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

function findChromium() {
  const root = resolve(homedir(), ".cache/ms-playwright");
  if (existsSync(root))
    for (const d of readdirSync(root).sort().reverse())
      for (const p of [resolve(root, d, "chrome-linux/chrome"), resolve(root, d, "chrome-linux64/chrome")]) if (existsSync(p)) return p;
  return undefined;
}
const BASE = "http://127.0.0.1:5199";
const PAGE = `<!doctype html><meta charset="utf-8"><body><script>var __HTL_DAW__ = true; /* the parked DAW layer (studio/daw.ts) */</script><script type="module">
import { AudioEngine } from "/src/htl/audio/AudioEngine.ts";
import { tickAt } from "/src/htl/clock/songClock.ts";
// Tone frequency between clicks, and click onsets, of a mono signal (with each sample's time).
function analyse(x, t0, sr) {
  const on = [];
  for (let k = 1; k < x.length; k++) if (x[k] > 0.5 && x[k - 1] <= 0.5 && (!on.length || k - on[on.length - 1] > sr * 0.1)) on.push(k);
  const hz = [];
  for (let i = 0; i + 1 < on.length; i++) {
    const a = on[i] + Math.round(0.12 * sr), b = on[i + 1] - Math.round(0.04 * sr);
    let zc = 0; for (let k = a + 1; k < b; k++) if (x[k - 1] < 0 && x[k] >= 0) zc++;
    hz.push(zc / ((b - a) / sr));
  }
  return { on: on.map((k) => t0 + k / sr), hz };
}
window.run = async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const e = new AudioEngine();
  await e.ctx.resume();
  await e.ensureWorklets();
  const sr = e.ctx.sampleRate, secs = 30;
  const buf = e.ctx.createBuffer(2, sr * secs, sr);
  for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); for (let k = 0; k < d.length; k++) d[k] = 0.15 * Math.sin((2 * Math.PI * 440 * k) / sr); for (let b = 0; b < secs * 2; b++) for (let k = 0; k < 48; k++) d[Math.round(b * 0.5 * sr) + k] += 0.8; }
  const beats = Float32Array.from({ length: secs * 2 }, (_, k) => k * 0.5);
  e.deckA.setBuffer(buf, { bpm: 120, firstBeat: 0, interval: 0.5, beats, downbeat: 0, beatsPerBar: 4 });
  e.deckForVideo = (vid) => (vid === "trk" ? "A" : null);
  // Capture the song bus, sample by sample, with the ctx↔perf mapping for judging against the song clock.
  const chunks = []; let first = null;
  const sp = e.ctx.createScriptProcessor(4096, 1, 1);
  sp.onaudioprocess = (ev) => { if (first === null) first = ev.playbackTime; chunks.push(ev.inputBuffer.getChannelData(0).slice()); };
  e.daw.studioBus.connect(sp); sp.connect(e.ctx.destination);
  const map = [];
  const mt = setInterval(() => { const ts = e.ctx.getOutputTimestamp(); if (ts.contextTime && ts.performanceTime) map.push([ts.contextTime, ts.performanceTime]); }, 50);
  // Tap lag (ScriptProcessor buffering): a click straight into the bus at a known time.
  // Tap lag: one click straight into the song bus at a KNOWN ctx time, found in the capture.
  const cal = e.ctx.createBuffer(1, 96, sr); cal.getChannelData(0).fill(0.9);
  const cs = e.ctx.createBufferSource(); cs.buffer = cal; cs.connect(e.daw.studioBus);
  const tCal = e.ctx.currentTime + 0.3; cs.start(tCal);
  await wait(700);
  let calOn = null; { let o2 = 0; for (const c of chunks) { for (let k = 0; k < c.length; k++) if (calOn === null && c[k] > 0.5) calOn = first + (o2 + k) / sr; o2 += c.length; } }
  const tapLag = calOn - tCal;
  chunks.length = 0; first = null;
  const s = e.studio;
  s.setTempo(100);
  const lane = s.addLane("warp");
  s.placeRegion(lane, 0, { videoId: "trk", start: 10, end: 12 }, 120, 6); // a 1-bar clip (4 source beats) × 6
  await wait(1500); // the raw bake (the warp has NOT been asked for yet: nothing has played)
  const warpedBefore = !!e.daw.warpedOf({ videoId: "trk", start: 10, end: 12 }, 120, 100); // asks → starts the bake
  s.play(0);
  await wait(15000);
  const clock = s.clock; // the RUNNING clock (a stopped one maps every moment to its stop tick)
  s.stop();
  clearInterval(mt);
  const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
  const live = analyse(all, first, sr);
  // Onset ctx times → song ticks (via the sampled mapping), and how far each is off the beat grid.
  const toPerf = (t) => { let best = map[0]; for (const m of map) if (Math.abs(m[0] - t) < Math.abs(best[0] - t)) best = m; return best[1] + (t - best[0]) * 1000; };
  const grid = live.on.map((t) => { const tick = tickAt(clock, toPerf(t - tapLag)); const beat = tick / 960; return { beat: Math.round(beat), signed: +((beat - Math.round(beat)) * 600).toFixed(1), errMs: Math.abs(beat - Math.round(beat)) * 600 }; });
  const x = await e.daw.exportSong();
  const wav = await e.ctx.decodeAudioData(await x.wav.arrayBuffer());
  const exp = analyse(wav.getChannelData(0), 0, wav.sampleRate);
  const expGap = exp.on.slice(1).map((t, i) => (t - exp.on[i]) * 1000);
  // A reload: the in-memory warps are gone — the warp must come back from the store, not be re-rendered.
  const rendered = e.daw["warpRenders"];
  e.daw["warps"].clear();
  const t0 = performance.now();
  let reloaded = null;
  while (!reloaded && performance.now() - t0 < 5000) { reloaded = e.daw.warpedOf({ videoId: "trk", start: 10, end: 12 }, 120, 100); await wait(20); }
  const reloadMs = performance.now() - t0;
  const renderedAfter = e.daw["warpRenders"];
  e.dispose();
  return { rendered, renderedAfter, reloadMs, reloaded: !!reloaded, warpedBefore, liveHz: live.hz.map((h) => Math.round(h)), grid, expHz: exp.hz.map((h) => Math.round(h)), expGap: expGap.map((g) => +g.toFixed(1)), expFirst: exp.on[0] };
};
window.ready = true;
</script>`;
const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling"] });
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") console.error("[page]", m.text()); });
await page.route(`${BASE}/__warpaccept`, (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
await page.goto(`${BASE}/__warpaccept`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
const r = await page.evaluate(() => window.run());
console.log(`live tone per beat (Hz): ${r.liveHz.join(" ")}`);
const late = r.grid.slice(-12);
console.log(`all clicks vs the beat grid (beat:ms): ${r.grid.map((g) => g.beat + ':' + g.signed).join(' ')}`);
console.log(`live clicks, last 12, off the 100 BPM beat grid (ms): ${late.map((g) => g.errMs.toFixed(1)).join(" ")}`);
console.log(`export tone (Hz): ${r.expHz.join(" ")}`);
console.log(`export click gaps (ms): ${r.expGap.join(" ")}  first at ${(r.expFirst * 1000).toFixed(1)} ms`);
const varispeedFirst = r.liveHz.length > 2 && Math.abs(r.liveHz[0] - 367) < 12;
const warpedLater = r.liveHz.slice(-8).every((h) => Math.abs(h - 440) < 12);
const onGrid = late.every((g) => g.errMs < 10);
const expOk = r.expHz.every((h) => Math.abs(h - 440) < 12) && r.expGap.every((g) => Math.abs(g - 600) < 6) && r.expFirst * 1000 < 6;
console.log(`varispeed while baking ${varispeedFirst ? "✓" : "✗"} · warped (440 Hz) once baked ${warpedLater ? "✓" : "✗"} · on the 100 BPM grid ${onGrid ? "✓" : "✗"} · export warped and on the grid ${expOk ? "✓" : "✗"}`);
const fromStore = r.reloaded && r.renderedAfter === r.rendered;
console.log(`after clearing memory: the warp came back from the store in ${r.reloadMs.toFixed(0)} ms, renders ${r.rendered} → ${r.renderedAfter} ${fromStore ? "✓" : "✗"}`);
const ok = !r.warpedBefore && varispeedFirst && warpedLater && onGrid && expOk && fromStore;
console.log(ok ? "PASS — a 120 BPM clip plays in a 100 BPM song at its own pitch, on the grid, live and exported" : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
