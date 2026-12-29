// WARP MARKER ACCEPTANCE — Live's warp markers in the real engine (studio/warp.ts). A "live take" said
// to be 120 BPM whose beats DRIFT (a click per beat at 0, 0.55, 1.05, 1.62, 2.1, 2.66, 3.2, 3.7 s) over a
// 440 Hz tone. An 8-beat clip of it, repeated, in a song at 100 BPM:
//   - AUTO-WARP: the engine finds the take's transients, the studio pins each to its beat;
//   - live, from the very first pass (varispeed, its rate stepping at each marker) and after the warp
//     bakes (key-locked, a ratio per piece): every click lands on the song's beat grid;
//   - once baked the tone is 440 Hz again; the export is warped and on the grid (a click every 600 ms).
// Without the markers the same clip's clicks would be up to ~110 ms off the grid.
// Needs the dev server: `npx vite --port 5199`. Then: node scripts/clocklab/warpmarkaccept.mjs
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
const TAKE = [0, 0.55, 1.05, 1.62, 2.1, 2.66, 3.2, 3.7];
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
  for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); for (let k = 0; k < d.length; k++) d[k] = 0.15 * Math.sin((2 * Math.PI * 440 * k) / sr); for (const t of TAKE) for (let k = 0; k < 48; k++) d[Math.round((10 + t) * sr) + k] += 0.8; }
  const beats = Float32Array.from({ length: secs * 2 }, (_, k) => k * 0.5);
  e.deckA.setBuffer(buf, { bpm: 120, firstBeat: 0, interval: 0.5, beats, downbeat: 0, beatsPerBar: 4 });
  e.deckForVideo = (vid) => (vid === "trk" ? "A" : null);
  const chunks = []; let first = null;
  const sp = e.ctx.createScriptProcessor(4096, 1, 1);
  sp.onaudioprocess = (ev) => { if (first === null) first = ev.playbackTime; chunks.push(ev.inputBuffer.getChannelData(0).slice()); };
  e.daw.studioBus.connect(sp); sp.connect(e.ctx.destination);
  const map = [];
  const mt = setInterval(() => { const ts = e.ctx.getOutputTimestamp(); if (ts.contextTime && ts.performanceTime) map.push([ts.contextTime, ts.performanceTime]); }, 50);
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
  const src = { videoId: "trk", start: 10, end: 14.2 }; // the take's 8 beats end at 4.2 s
  const id = s.placeRegion(lane, 0, src, 120, 3);
  s.setLoop(id, 7680); // an 8-beat loop: the take's last beat (3.7 → 4.2 s) fills beat 8
  let onsets = null;
  for (let i = 0; i < 100 && !onsets; i++) { await wait(50); onsets = e.daw.clipOnsets(src); }
  s.quantizeWarp(id, onsets, 960); // AUTO-WARP: each transient onto its beat
  const markers = s.warpMarkers(id);
  s.play(0);
  await wait(16000);
  const clock = s.clock;
  s.stop();
  clearInterval(mt);
  const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
  const live = analyse(all, first, sr);
  const toPerf = (t) => { let best = map[0]; for (const m of map) if (Math.abs(m[0] - t) < Math.abs(best[0] - t)) best = m; return best[1] + (t - best[0]) * 1000; };
  const grid = live.on.map((t) => { const beat = tickAt(clock, toPerf(t - tapLag)) / 960; return { beat: Math.round(beat), signed: +((beat - Math.round(beat)) * 600).toFixed(1) }; });
  const x = await e.daw.exportSong();
  const wav = await e.ctx.decodeAudioData(await x.wav.arrayBuffer());
  const exp = analyse(wav.getChannelData(0), 0, wav.sampleRate);
  const renders = e.daw["warpRenders"];
  e.dispose();
  return { onsets, markers, renders, liveHz: live.hz.map((h) => Math.round(h)), grid, expHz: exp.hz.map((h) => Math.round(h)), expOn: exp.on.map((t) => +(t * 1000).toFixed(1)) };
};
window.ready = true;
</script>`;
const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling"] });
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") console.error("[page]", m.text()); });
await page.route(`${BASE}/__warpmarkaccept`, (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
await page.goto(`${BASE}/__warpmarkaccept`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
const r = await page.evaluate(() => window.run());
console.log(`transients found (s): ${r.onsets.map((t) => t.toFixed(3)).join(" ")}`);
console.log(`markers [s, tick]: ${r.markers.map(([s, t]) => `${s}→${t}`).join(" ")}   (warp renders: ${r.renders})`);
console.log(`live clicks vs the 100 BPM grid (beat:ms): ${r.grid.map((g) => g.beat + ":" + g.signed).join(" ")}`);
console.log(`live tone per beat (Hz): ${r.liveHz.join(" ")}`);
console.log(`export tone (Hz): ${r.expHz.join(" ")}`);
const expErr = r.expOn.map((t) => +(t - Math.round(t / 600) * 600).toFixed(1));
console.log(`export clicks off the grid (ms): ${expErr.join(" ")}`);
const found = r.markers.length === 7 && r.markers.every(([, t], i) => t === (i + 1) * 960);
const onGrid = r.grid.length >= 20 && r.grid.every((g) => Math.abs(g.signed) < 10);
const warpedLater = r.liveHz.slice(-6).every((h) => Math.abs(h - 440) < 12);
const expOk = r.expOn.length >= 23 && expErr.every((d) => Math.abs(d) < 3) && r.expHz.every((h) => Math.abs(h - 440) < 12);
console.log(`auto-warp pinned 7 beats ${found ? "✓" : "✗"} · every live click on the grid (varispeed and baked) ${onGrid ? "✓" : "✗"} · 440 Hz once baked ${warpedLater ? "✓" : "✗"} · export on the grid at 440 Hz ${expOk ? "✓" : "✗"}`);
const ok = found && onGrid && warpedLater && expOk;
console.log(ok ? "PASS — a drifting take, auto-warped, plays on the 100 BPM grid at its own pitch, live and exported" : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
