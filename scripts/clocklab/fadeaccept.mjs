// FADE ACCEPTANCE — every CUT is click-free (studio.ts edgeFades; Ableton's 4 ms clip-edge fades).
// A pure 440 Hz sine (0.8). Its steepest natural step between two samples is 0.8·2π·440/sr ≈ 0.046 —
// any hard cut of the waveform shows up as a jump far above that. On the song bus of a real engine:
//   1. clip A launched; then clip B, LEGATO, on a 1/4 line MID-loop → A is cut (fade out) and B enters
//      mid-content (fade in);
//   2. Back to Arrangement mid-bar → the track's timeline clip is CHASED in mid-content (fade in), and
//      the session clip is cut (fade out);
//   3. the song stopped mid-note (fade out).
// The worst sample-to-sample step over the whole run must stay a sine's, not a click's.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/fadeaccept.mjs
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
  for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); for (let k = 0; k < d.length; k++) d[k] = 0.8 * Math.sin((2 * Math.PI * 440 * k) / sr); }
  const beats = Float32Array.from({ length: secs * 2 }, (_, k) => k * 0.5);
  e.deckA.setBuffer(buf, { bpm: 120, firstBeat: 0, interval: 0.5, beats, downbeat: 0, beatsPerBar: 4 });
  e.deckForVideo = (vid) => (vid === "sine" ? "A" : null);
  let worst = 0, prev = null, at = 0, n = 0;
  const sp = e.ctx.createScriptProcessor(1024, 1, 1);
  sp.onaudioprocess = (ev) => {
    const x = ev.inputBuffer.getChannelData(0);
    for (let k = 0; k < x.length; k++) {
      if (prev !== null) { const d = Math.abs(x[k] - prev); if (d > worst) { worst = d; at = ev.playbackTime + k / sr; } }
      prev = x[k];
      if (Math.abs(x[k]) > 0.05) n++;
    }
  };
  e.daw.studioBus.connect(sp); sp.connect(e.ctx.destination);
  const s = e.studio;
  const lane = s.addLane("sine");
  // Every slice is a whole number of cycles (440 Hz × 2 s), so its own loop seam is smooth: what is
  // measured is the CUTS. (A slice whose ends do not line up seams like Live without clip fades.)
  s.placeRegion(lane, 0, { videoId: "sine", start: 20.3, end: 22.3 }, 120, 8);
  const A = s.toSlot(s.placeRegion(lane, 0, { videoId: "sine", start: 10.1, end: 12.1 }, 120), lane, 0);
  const B = s.toSlot(s.placeRegion(lane, 0, { videoId: "sine", start: 14, end: 16 }, 120), lane, 1);
  for (const b of s.blocks.filter((x) => x.source.start !== 20.3)) s.removeBlock(b.id);
  s.setLaunch(B, { legato: true, quant: 960 });
  await wait(1500); // bakes
  s.play(0);
  await wait(300);
  s.launch(A); // bar 1 (with the song)
  await wait(2900);
  s.launch(B); // legato, on the next beat: A cut mid-loop, B enters mid-content
  await wait(1700);
  s.backToArrangement(); // the timeline chased in mid-content
  await wait(1300);
  s.stop(); // mid-note
  await wait(500);
  e.dispose();
  return { worst, at, sounding: n / sr, limit: 0.8 * 2 * Math.PI * 440 / sr };
};
window.ready = true;
</script>`;

const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling"] });
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.route(`${BASE}/__fadeaccept`, (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
await page.goto(`${BASE}/__fadeaccept`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
const r = await page.evaluate(() => window.run());
console.log(`sounding ${r.sounding.toFixed(1)} s; worst sample step ${r.worst.toFixed(4)} (a 440 Hz sine's own: ${r.limit.toFixed(4)}; a hard cut: up to 1.6)`);
// A 4 ms fade adds at most 0.8 / (4 ms·sr) per sample on top of the sine's own step.
const ok = r.sounding > 5 && r.worst < r.limit + 0.8 / (0.004 * 44100) + 0.02;
console.log(ok ? "PASS — launch cuts, a legato entry, a chase and a stop: no click anywhere" : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
