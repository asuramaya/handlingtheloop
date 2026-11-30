// PAD ACCEPTANCE — held-pad NOTE REPEAT in the real AudioEngine (headless Chromium, no React).
// Two decks play SILENCE on 120 BPM grids, offset by 0.3 s (as in a real mix, where two decks'
// beats never coincide). A pad on deck A and a pad on deck B are held at 1/16 through
// engine.pads, voiced by engine.sampler with a short click. Each click's onset is measured on the
// sampler's per-deck tap and compared to ITS OWN deck's grid (Deck.barGridCtx) — ruling 3efa87e3.
// Mid-hold deck A's tempo moves +6%; repeats must re-time onto the new grid.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/padaccept.mjs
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
  const grid = { bpm: 120, firstBeat: 0, interval: 0.5, beats, downbeat: 0, beatsPerBar: 4 };
  e.deckA.setBuffer(silent, grid);
  e.deckB.setBuffer(silent, grid);
  // A 4 ms click: loud first sample so the onset is unambiguous.
  const click = ctx.createBuffer(1, Math.round(sr * 0.004), sr);
  click.getChannelData(0).fill(0.8);
  const PAD = { A: 9, B: 17 };
  e.padVoice = (pad, when) => e.sampler.play(pad, { buffer: click, route: pad === PAD.A ? "A" : "B", mode: "oneshot", when });
  const onsets = { A: [], B: [] };
  for (const id of ["A", "B"]) {
    const sp = ctx.createScriptProcessor(1024, 1, 1);
    let prev = 0;
    sp.onaudioprocess = (ev) => {
      const x = ev.inputBuffer.getChannelData(0);
      for (let k = 0; k < x.length; k++) { const v = Math.abs(x[k]); if (v > 0.4 && prev <= 0.4) onsets[id].push(ev.playbackTime + k / sr); prev = v; }
    };
    e.sampler.taps[id].connect(sp); sp.connect(ctx.destination);
  }
  e.deckA.play();
  e.deckB.seek(0.3); // B sits 0.3 s off A — NOT a multiple of a 1/16 (125 ms), so the grids differ
  e.deckB.play();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(600);
  // CALIBRATE the tap: a ScriptProcessor's input lags its playbackTime by its own buffering. One click
  // at a KNOWN ctx time tells us by how much; every onset below is corrected by it.
  const tCal = ctx.currentTime + 0.3;
  e.sampler.play(PAD.A, { buffer: click, route: "A", mode: "oneshot", when: tCal });
  await wait(700);
  const tapLag = onsets.A[0] - tCal;
  onsets.A.length = 0; onsets.B.length = 0;
  const fix = (l) => l.map((t) => t - tapLag);
  // Phase error (in 1/16 steps) of onsets against a deck's grid as it stands now.
  const err = (id, list) => {
    const g = e.deck(id).barGridCtx();
    const step = g.bar / 16;
    return list.map((t) => { const p = (t - g.at) / step; return (p - Math.round(p)) * step * 1000; }); // ms
  };
  const stepOf = (list) => { const d = list.slice(1).map((t, k) => t - list[k]).sort((a, b) => a - b); return d[d.length >> 1]; };
  e.pads.hold(PAD.A, "A", "1/16");
  e.pads.hold(PAD.B, "B", "1/16");
  await wait(2000);
  const a1 = fix(onsets.A), b1 = fix(onsets.B);
  const phase1 = { A: err("A", a1), B: err("B", b1), crossBonA: err("A", b1) };
  e.deckA.setTempo(6);
  const tTempo = ctx.currentTime;
  await wait(2000);
  const a2 = fix(onsets.A).filter((t) => t > tTempo + 0.2);
  const phase2 = err("A", a2);
  e.pads.release(PAD.A); e.pads.release(PAD.B);
  const tRel = ctx.currentTime;
  await wait(500);
  const afterRelease = fix(onsets.A).filter((t) => t > tRel + 0.15).length + fix(onsets.B).filter((t) => t > tRel + 0.15).length;
  e.dispose();
  const maxAbs = (l) => Math.max(...l.map(Math.abs));
  return {
    tapLagMs: tapLag * 1000,
    n: { A1: a1.length, B1: b1.length, A2: a2.length },
    stepMs: { A1: stepOf(a1) * 1000, B1: stepOf(b1) * 1000, A2: stepOf(a2) * 1000 },
    maxPhaseErrMs: { A1: maxAbs(phase1.A), B1: maxAbs(phase1.B), A2: maxAbs(phase2) },
    deckBhitsAgainstDeckAGridMs: maxAbs(phase1.crossBonA),
    afterRelease,
  };
};
window.ready = true;
</script>`;

const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling"] });
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.route(`${BASE}/__padaccept`, (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
await page.goto(`${BASE}/__padaccept`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
const res = await page.evaluate(() => window.run());
console.log(JSON.stringify(res, null, 2));
// 1/16 at 120 BPM = 125 ms; at +6% = 117.9 ms. Onsets within ~1 render quantum (2.9 ms) of the grid.
const ok =
  res.n.A1 >= 10 && res.n.B1 >= 10 && res.n.A2 >= 10 &&
  Math.abs(res.stepMs.A1 - 125) < 1 && Math.abs(res.stepMs.A2 - 125 / 1.06) < 1 &&
  res.maxPhaseErrMs.A1 < 3 && res.maxPhaseErrMs.B1 < 3 && res.maxPhaseErrMs.A2 < 3 &&
  res.deckBhitsAgainstDeckAGridMs > 20 && res.afterRelease === 0;
console.log(ok ? "PASS — repeats sit on their own deck's grid, re-time on tempo, stop on release" : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
