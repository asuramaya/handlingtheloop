// AUTOMATION ACCEPTANCE — a track's volume envelope in the real engine (studio/automation.ts).
// A click on every beat (0.8) over 4 bars; the track's envelope ramps 0.25 → 1.0 across bars 1–3 and
// stays at 1.0. LIVE: each click's peak must follow 0.8 × the envelope at its beat (the engine rides
// the strip from its tick, so within a small lag); EXPORT: exactly (the breakpoints are rendered).
//
// Needs the dev server: `npx vite --port 5199`. Then: node scripts/clocklab/autoaccept.mjs
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

function findChromium() {
  const root = resolve(homedir(), ".cache/ms-playwright");
  if (existsSync(root))
    for (const d of readdirSync(root).sort().reverse())
      for (const p of [resolve(root, d, "chrome-linux/chrome"), resolve(root, d, "chrome-linux64/chrome"), resolve(root, d, "chrome-headless-shell-linux64/chrome-headless-shell")])
        if (existsSync(p)) return p;
  return undefined;
}
const i = process.argv.indexOf("--url");
const BASE = i > 0 ? process.argv[i + 1] : "http://127.0.0.1:5199";

const PAGE = `<!doctype html><meta charset="utf-8"><body><script>var __HTL_DAW__ = true; /* the parked DAW layer (studio/daw.ts) */</script><script type="module">
import { AudioEngine } from "/src/htl/audio/AudioEngine.ts";
window.run = async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const e = new AudioEngine();
  await e.ctx.resume();
  await e.ensureWorklets();
  const sr = e.ctx.sampleRate, secs = 30;
  const buf = e.ctx.createBuffer(2, sr * secs, sr);
  for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); for (let b = 0; b < secs * 2; b++) for (let k = 0; k < 96; k++) d[Math.round(b * 0.5 * sr) + k] = 0.8; }
  const beats = Float32Array.from({ length: secs * 2 }, (_, k) => k * 0.5);
  e.deckA.setBuffer(buf, { bpm: 120, firstBeat: 0, interval: 0.5, beats, downbeat: 0, beatsPerBar: 4 });
  e.deckForVideo = (vid) => (vid === "trk" ? "A" : null);
  const peaks = [];
  const sp = e.ctx.createScriptProcessor(1024, 1, 1);
  // One peak per CLICK: an onset (rising past 0.02 after silence), then the max over its 96 samples —
  // across chunk boundaries (a click split over two chunks must not count twice).
  let left = 0, cur = 0, quiet = 1000;
  sp.onaudioprocess = (ev) => {
    const x = ev.inputBuffer.getChannelData(0);
    for (let k = 0; k < x.length; k++) {
      const a = Math.abs(x[k]);
      if (left > 0) { cur = Math.max(cur, a); if (--left === 0) peaks.push(+cur.toFixed(3)); }
      else if (a > 0.02 && quiet > 200) { left = 96; cur = a; }
      quiet = a > 0.02 ? 0 : quiet + 1;
    }
  };
  e.daw.studioBus.connect(sp); sp.connect(e.ctx.destination);
  const s = e.studio;
  const lane = s.addLane("auto");
  s.placeRegion(lane, 0, { videoId: "trk", start: 10, end: 12 }, 120, 4);
  s.setAutoPoint(lane, 0, 0.25);
  s.setAutoPoint(lane, 3 * 3840, 1);
  await wait(1500);
  s.play(0);
  await wait(8300);
  s.stop();
  const live = peaks.splice(0);
  const x = await e.daw.exportSong();
  const wav = await e.ctx.decodeAudioData(await x.wav.arrayBuffer());
  const d = wav.getChannelData(0);
  const exp = [];
  for (let b = 0; b < 16; b++) { let m = 0; const k0 = Math.round(b * 0.5 * wav.sampleRate); for (let k = k0; k < k0 + 120; k++) m = Math.max(m, Math.abs(d[k])); exp.push(+m.toFixed(3)); }
  e.dispose();
  return { live, exp };
};
window.ready = true;
</script>`;

const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling"] });
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.route(`${BASE}/__autoaccept`, (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
await page.goto(`${BASE}/__autoaccept`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
const r = await page.evaluate(() => window.run());
const want = Array.from({ length: 16 }, (_, b) => +(0.8 * (b >= 12 ? 1 : 0.25 + (0.75 * b) / 12)).toFixed(3));
const live = r.live.slice(0, 16);
const liveErr = live.map((v, i) => Math.abs(v - want[i]));
const expErr = r.exp.map((v, i) => Math.abs(v - want[i]));
console.log(`want:   ${want.join(" ")}`);
console.log(`live:   ${live.join(" ")}   worst ${Math.max(...liveErr).toFixed(3)}`);
console.log(`export: ${r.exp.join(" ")}   worst ${Math.max(...expErr).toFixed(3)}`);
const ok = live.length === 16 && Math.max(...liveErr) < 0.05 && Math.max(...expErr) < 0.01;
console.log(ok ? "PASS — the track rides its volume envelope live (within a tick) and exactly in the export" : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
