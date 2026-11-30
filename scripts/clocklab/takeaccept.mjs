// TAKE ACCEPTANCE — "loop the performance" in the real AudioEngine (headless Chromium, no React).
// Deck A plays SILENCE on a 120 BPM grid. REC lays a 1-bar loop; during the first pass we strike a
// pad three times, hand-played (sounded NOW, as useSampler.trigger does, then engine.takes.A.strike),
// deliberately OFF the grid, and hold a second pad on note repeat for a beat. Then we listen to the
// following passes and check:
//   - every recorded hit plays back on its Timing-Corrected 1/16 line, once per pass;
//   - nothing doubles on the pass it was struck (a hit sounds once, when struck);
//   - REC flipped to OVERDUB on the first wrap.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/takeaccept.mjs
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

const PAGE = `<!doctype html><meta charset="utf-8"><body><script type="module">
import { AudioEngine } from "/src/htl/audio/AudioEngine.ts";
window.run = async () => {
  const e = new AudioEngine();
  await e.ctx.resume();
  await e.ensureWorklets();
  const ctx = e.ctx, sr = ctx.sampleRate, secs = 60;
  const silent = ctx.createBuffer(2, sr * secs, sr);
  const beats = Float32Array.from({ length: secs * 2 }, (_, k) => k * 0.5);
  e.deckA.setBuffer(silent, { bpm: 120, firstBeat: 0, interval: 0.5, beats, downbeat: 0, beatsPerBar: 4 });
  const click = ctx.createBuffer(1, Math.round(sr * 0.004), sr);
  click.getChannelData(0).fill(0.8);
  e.padVoice = (pad, when) => e.sampler.play(pad, { buffer: click, route: "A", mode: "oneshot", ...(when > 0 ? { when } : {}) });
  // Per-pad onset capture: each pad on its own route would need its own deck, so instead tag by
  // amplitude — pad 9 clicks at 0.8, pad 10 at 0.5 (a second buffer).
  const click2 = ctx.createBuffer(1, Math.round(sr * 0.004), sr);
  click2.getChannelData(0).fill(0.5);
  e.padVoice = (pad, when) => e.sampler.play(pad, { buffer: pad === 10 ? click2 : click, route: "A", mode: "oneshot", ...(when > 0 ? { when } : {}) });
  const onsets = [];
  const sp = ctx.createScriptProcessor(1024, 1, 1);
  let prev = 0;
  sp.onaudioprocess = (ev) => {
    const x = ev.inputBuffer.getChannelData(0);
    for (let k = 0; k < x.length; k++) { const v = Math.abs(x[k]); if (v > 0.3 && prev <= 0.3) onsets.push([ev.playbackTime + k / sr, v > 0.65 ? 9 : 10]); prev = v; }
  };
  e.sampler.taps.A.connect(sp); sp.connect(ctx.destination);
  e.deckA.play();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(500);
  // Calibrate the tap's lag with one click at a known time.
  const tCal = ctx.currentTime + 0.2;
  e.sampler.play(9, { buffer: click, route: "A", mode: "oneshot", when: tCal });
  await wait(500);
  const lag = onsets[0][0] - tCal;
  onsets.length = 0;
  e.pushPadClocks();
  const grid0 = e.deckA.barGridCtx(); // a bar line in ctx time, bar length
  if (!e.takes.A.record(1)) return { error: "record refused" };
  const loop = e.takes.A.loop;
  // ctx time of the loop start: the bar line at or after now.
  const barSec = grid0.bar;
  let loopAt = grid0.at; while (loopAt < ctx.currentTime - 0.02) loopAt += barSec;
  const phaseArmed = e.takes.A.phase;
  // Hand hits, deliberately off-grid: 1/16 = barSec/16. Offsets in sixteenths: +1.2, +5.9, +10.3.
  const step = barSec / 16;
  const strikesAt = [1.2, 5.9, 10.3].map((k) => loopAt + k * step);
  for (const t of strikesAt) {
    while (ctx.currentTime < t) await wait(2);
    e.padVoice(9, 0);
    e.takes.A.strike(9);
  }
  // Hold pad 10 on note repeat at 1/8 for the 4th beat of the first pass (sixteenths 12..15).
  while (ctx.currentTime < loopAt + 11.5 * step) await wait(2);
  e.pads.hold(10, "A", "1/8");
  while (ctx.currentTime < loopAt + 15.5 * step) await wait(2);
  e.pads.release(10);
  while (ctx.currentTime < loopAt + barSec + 0.05) await wait(5);
  const phaseAfterWrap = e.takes.A.phase;
  e.takes.A.stopRecording();
  while (ctx.currentTime < loopAt + 3 * barSec + 0.1) await wait(10);
  const recorded = e.takes.A.events.map((ev) => ({ pad: ev.pad, tick: ev.tick }));
  e.takes.A.clear();
  e.dispose();
  // Express every onset as (pass, sixteenth) relative to the loop start.
  const at = onsets.map(([t, pad]) => { const s = (t - lag - loopAt) / step; return { pad, pass: Math.floor(s / 16), six: s - 16 * Math.floor(s / 16) }; });
  return { lagMs: lag * 1000, barSec, loop, phaseArmed, phaseAfterWrap, recorded, onsets: at.map((o) => ({ pad: o.pad, pass: o.pass, six: +o.six.toFixed(3) })) };
};
window.ready = true;
</script>`;

const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling"] });
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.route(`${BASE}/__takeaccept`, (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
await page.goto(`${BASE}/__takeaccept`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
const res = await page.evaluate(() => window.run());
console.log(JSON.stringify({ ...res, onsets: undefined }, null, 1));
const byPass = {};
for (const o of res.onsets ?? []) (byPass[o.pass] ??= []).push(`${o.pad}@${o.six}`);
for (const [p, l] of Object.entries(byPass)) console.log(`pass ${p}: ${l.join("  ")}`);
// Expected: pass 0 = the struck hits at 1.2, 5.9, 10.3 (pad 9) + repeats at 12, 14 (pad 10).
// Passes 1 and 2 = pad 9 at 1, 6, 10 and pad 10 at 12, 14 — exactly once each, within 0.1 sixteenth (~12 ms).
const want = [[9, 1], [9, 6], [9, 10], [10, 12], [10, 14]];
let ok = res.phaseArmed === "armed" && res.phaseAfterWrap === "overdub";
for (const p of [1, 2]) {
  const got = (res.onsets ?? []).filter((o) => o.pass === p);
  ok &&= got.length === want.length && want.every(([pad, s]) => got.filter((o) => o.pad === pad && Math.abs(o.six - s) < 0.1).length === 1);
}
const p0 = (res.onsets ?? []).filter((o) => o.pass === 0);
ok &&= p0.length === 5; // three struck + two repeats, nothing doubled
console.log(ok ? "PASS — the loop plays back what was played, on the grid, once per pass" : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
