// GATE ACCEPTANCE (cd162078) — the real AudioEngine in headless Chromium, with NO React and so NO
// FX panel mounted anywhere. A deck plays a steady 1 kHz tone on a known 120 BPM grid through a Gate;
// we change the tempo and measure the gate's chop period on the device's output. Before the fix the
// period stayed at the old tempo until a panel was opened; after it, it must follow within a sync tick.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/gateaccept.mjs
// Flags: --url http://127.0.0.1:5199  --tempo 8 (percent)
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

// Same discovery as clocklab.mjs: a cached Playwright Chromium, else playwright's own resolution.
function findChromium() {
  const root = resolve(homedir(), ".cache/ms-playwright");
  if (existsSync(root))
    for (const d of readdirSync(root).sort().reverse())
      for (const p of [resolve(root, d, "chrome-linux/chrome"), resolve(root, d, "chrome-linux64/chrome"), resolve(root, d, "chrome-headless-shell-linux64/chrome-headless-shell")])
        if (existsSync(p)) return p;
  return undefined;
}

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const BASE = arg("url", "http://127.0.0.1:5199");
const TEMPO = Number(arg("tempo", "8"));

const PAGE = `<!doctype html><meta charset="utf-8"><body><script type="module">
import { AudioEngine } from "/src/htl/audio/AudioEngine.ts";
import { GateFx } from "/src/htl/audio/GateFx.ts";
window.run = async (tempoPct) => {
  const e = new AudioEngine();
  await e.ctx.resume();
  await e.ensureWorklets();
  const ctx = e.ctx, sr = ctx.sampleRate, secs = 60;
  const buf = ctx.createBuffer(2, sr * secs, sr);
  for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] = 0.5 * Math.sin(2 * Math.PI * 1000 * i / sr); }
  const beats = Float32Array.from({ length: secs * 2 }, (_, k) => k * 0.5);
  const d = e.deckA;
  d.setBuffer(buf, { bpm: 120, firstBeat: 0, interval: 0.5, beats, downbeat: 0, beatsPerBar: 4 });
  const gate = new GateFx(ctx);
  d.rack.add(gate);
  // Tap the gate's output: per-128-sample RMS envelope with its ctx time.
  const env = [];
  const sp = ctx.createScriptProcessor(1024, 1, 1);
  sp.onaudioprocess = (ev) => {
    const x = ev.inputBuffer.getChannelData(0);
    for (let o = 0; o < x.length; o += 128) { let s = 0; for (let i = o; i < o + 128; i++) s += x[i] * x[i]; env.push([ev.playbackTime + o / sr, Math.sqrt(s / 128)]); }
  };
  gate.output.connect(sp); sp.connect(ctx.destination);
  d.play();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const period = (from, to) => {
    const w = env.filter(([t]) => t >= from && t < to);
    const max = Math.max(...w.map((p) => p[1])), min = Math.min(...w.map((p) => p[1])), mid = (max + min) / 2;
    const rises = [];
    for (let i = 1; i < w.length; i++) if (w[i - 1][1] < mid && w[i][1] >= mid) rises.push(w[i][0]);
    const gaps = rises.slice(1).map((t, i) => t - rises[i]);
    gaps.sort((a, b) => a - b);
    return { median: gaps[gaps.length >> 1], n: gaps.length, depth: max - min };
  };
  await wait(4000);
  const t0 = ctx.currentTime;
  const before = period(t0 - 3, t0);
  d.setTempo(tempoPct);
  const tSet = ctx.currentTime;
  await wait(4000);
  const t1 = ctx.currentTime;
  const after = period(tSet + 0.5, t1);
  const rate = d.effectiveRate;
  e.dispose();
  return { before, after, rate, expectedRatio: 1 / rate, ratio: after.median / before.median };
};
window.ready = true;
</script>`;

const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling"] });
const page = await browser.newPage();
page.on("console", (m) => { if (m.type() === "error") console.error("[page]", m.text()); });
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.route(`${BASE}/__gateaccept`, (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
await page.goto(`${BASE}/__gateaccept`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
const res = await page.evaluate((t) => window.run(t), TEMPO);
console.log(JSON.stringify(res, null, 2));
const ok = res.before.n >= 3 && res.after.n >= 3 && Math.abs(res.ratio - res.expectedRatio) < 0.01;
console.log(ok ? "PASS — gate period followed the tempo with no panel mounted" : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
