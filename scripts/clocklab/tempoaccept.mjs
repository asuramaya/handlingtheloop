// ARRANGEMENT TEMPO ACCEPTANCE — tempo points in the real engine (studio/tempo.ts). A "120 BPM track": a
// click on every beat over a 440 Hz tone, laid across 6 bars of a song whose tempo points say 120 for
// bars 1–2 and 90 from bar 3 (set by hand BEFORE play, like Live's master-track automation).
//   - live: every click lands on the song's beat grid — through the change — judged against the song
//     clock; the voice crossing bar 3 is re-planned there (rate and warp);
//   - once baked, both tempos play at 440 Hz (warped per tempo);
//   - the export follows the map: clicks 500 ms apart for 8 beats, then 666.7 ms, at 440 Hz.
// Needs the dev server: `npx vite --port 5199`. Then: node scripts/clocklab/tempoaccept.mjs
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
  for (let k = 0; k < x.length; k++) if (x[k] > 0.5 && (k === 0 || x[k - 1] <= 0.5) && (!on.length || k - on[on.length - 1] > sr * 0.1)) on.push(k);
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
  s.setTempo(120);
  s.setTempoPoint(0, 120);
  s.setTempoPoint(2 * 3840, 90);
  const lane = s.addLane("tempo");
  s.placeRegion(lane, 0, { videoId: "trk", start: 10, end: 12 }, 120, 6); // a 1-bar clip × 6
  await wait(1500);
  e.daw.warpedOf({ videoId: "trk", start: 10, end: 12 }, 120, 90); // bake the 90 BPM warp ahead (the 120 one needs none)
  await wait(2500);
  s.play(0);
  await wait(2 * 2000 + 4 * 2667 + 600);
  const clock = s.clock;
  s.stop();
  clearInterval(mt);
  const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
  const live = analyse(all, first, sr);
  const toPerf = (t) => { let best = map[0]; for (const m of map) if (Math.abs(m[0] - t) < Math.abs(best[0] - t)) best = m; return best[1] + (t - best[0]) * 1000; };
  // Off the grid in ms at the tempo in force there (beat = 500 ms before bar 3, 666.7 after).
  const grid = live.on.map((t) => { const beat = tickAt(clock, toPerf(t - tapLag)) / 960; const b = Math.round(beat); return { beat: b, signed: +((beat - b) * (b < 8 ? 500 : 666.7)).toFixed(1) }; });
  const x = await e.daw.exportSong();
  const wav = await e.ctx.decodeAudioData(await x.wav.arrayBuffer());
  const exp = analyse(wav.getChannelData(0), 0, wav.sampleRate);
  const expGap = exp.on.slice(1).map((t, i) => (t - exp.on[i]) * 1000);
  e.dispose();
  return { liveHz: live.hz.map((h) => Math.round(h)), grid, expHz: exp.hz.map((h) => Math.round(h)), expGap: expGap.map((g) => +g.toFixed(1)), expFirst: exp.on[0] };
};
window.ready = true;
</script>`;
const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling"] });
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") console.error("[page]", m.text()); });
await page.route(`${BASE}/__tempoaccept`, (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
await page.goto(`${BASE}/__tempoaccept`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
const r = await page.evaluate(() => window.run());
console.log(`live clicks vs the grid (beat:ms): ${r.grid.map((g) => g.beat + ":" + g.signed).join(" ")}`);
console.log(`live tone per beat (Hz): ${r.liveHz.join(" ")}`);
console.log(`export click gaps (ms): ${r.expGap.join(" ")}  first at ${(r.expFirst * 1000).toFixed(1)} ms`);
console.log(`export tone (Hz): ${r.expHz.join(" ")}`);
const onGrid = r.grid.length >= 20 && r.grid.every((g) => Math.abs(g.signed) < 10) && r.grid.some((g) => g.beat >= 12);
const pitch = r.liveHz.every((h) => Math.abs(h - 440) < 12);
// Each export click against the MAP's beat time: 500 ms a beat for 8 beats, then 666.7 ms.
const beatMs = (b) => (b < 8 ? b * 500 : 4000 + (b - 8) * (60000 / 90));
const expOn = [r.expFirst * 1000, ...r.expGap.reduce((a, g) => [...a, a[a.length - 1] + g], [r.expFirst * 1000]).slice(1)];
const expErr = expOn.map((t) => { let b = 0; while (Math.abs(beatMs(b + 1) - t) < Math.abs(beatMs(b) - t)) b++; return +(t - beatMs(b)).toFixed(1); });
console.log(`export clicks off the map (ms): ${expErr.join(" ")}`);
const expOk = expOn.length >= 24 && expErr.every((d) => Math.abs(d) < 6) && r.expHz.every((h) => Math.abs(h - 440) < 12);
console.log(`live on the grid through the change ${onGrid ? "✓" : "✗"} · 440 Hz at both tempos ${pitch ? "✓" : "✗"} · export follows the map ${expOk ? "✓" : "✗"}`);
const ok = onGrid && pitch && expOk;
console.log(ok ? "PASS — the song changes tempo at bar 3 on its grid, at its own pitch, live and exported" : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
