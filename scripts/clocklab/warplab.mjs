// WARPLAB — can htl's own stretch engine (stretchWorklet.ts, WSOLA, key-locked) WARP a clip OFFLINE?
// (Ableton's warping: a clip plays at the song's tempo at its own pitch. docs/daw-layer.md §5:
// "materialize at the arrangement's tempo".) A spike, measuring before anything is built on it:
//   - a 120 BPM click train with a 440 Hz tone under it, rendered through the worklet in an
//     OfflineAudioContext at speed = 100/120 (to 100 BPM) and 140/120 (to 140 BPM);
//   - onset placement: every click should land at k·(60/targetBpm) s, after a constant start latency;
//   - pitch: the tone's zero-crossing rate should stay 440 Hz (warp, not varispeed).
// Needs the dev server: `npx vite --port 5199`. Then: node scripts/clocklab/warplab.mjs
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
const PAGE = `<!doctype html><meta charset="utf-8"><body><script type="module">
import { STRETCH_WORKLET_SRC } from "/src/htl/audio/stretchWorklet.ts";
window.run = async (targets) => {
  const sr = 48000, secs = 8;
  const L = new Float32Array(sr * secs), R = new Float32Array(sr * secs);
  for (let k = 0; k < L.length; k++) L[k] = R[k] = 0.15 * Math.sin((2 * Math.PI * 440 * k) / sr); // the tone
  const PAD = Math.round(0.1 * sr); // 100 ms of lead-in silence: the engine's start fade happens in it
  for (let b = 0; b < secs * 2 - 1; b++) { const t0 = PAD + Math.round(b * 0.5 * sr); for (let k = 0; k < 48; k++) { L[t0 + k] += 0.8; R[t0 + k] += 0.8; } } // clicks at 120 BPM
  for (let k = 0; k < PAD; k++) L[k] = R[k] = 0;
  const url = URL.createObjectURL(new Blob([STRETCH_WORKLET_SRC], { type: "application/javascript" }));
  const out = [];
  for (const bpm of targets) {
    const speed = bpm / 120;
    const len = Math.ceil((secs / speed) * sr) + sr;
    const ctx = new OfflineAudioContext(2, len, sr);
    await ctx.audioWorklet.addModule(url);
    const node = new AudioWorkletNode(ctx, "stretch", { numberOfOutputs: 5, outputChannelCount: [2, 2, 2, 2, 2] });
    node.connect(ctx.destination);
    // Port messages reach an offline worklet only between render quanta: suspend at the first one,
    // deliver everything, let it land, then render.
    const q = 128 / sr;
    ctx.suspend(q).then(async () => {
      node.port.postMessage({ type: "loadPcm", gL: [L.slice()], gR: [R.slice()], length: L.length, int16: false });
      node.port.postMessage({ type: "speed", value: speed });
      node.port.postMessage({ type: "pitch", value: 1 });
      node.port.postMessage({ type: "start", offset: 0 });
      await new Promise((r) => setTimeout(r, 100));
      ctx.resume();
    });
    const buf = await ctx.startRendering();
    const x = buf.getChannelData(0);
    // Onsets (clicks): rising through 0.5.
    const on = [];
    for (let k = 1; k < x.length; k++) if (x[k] > 0.5 && x[k - 1] <= 0.5 && (!on.length || k - on[on.length - 1] > sr * 0.1)) on.push(k);
    const period = (60 / bpm) * sr;
    // Where each click SHOULD land with zero latency: (PAD + i·0.5 s)/speed. The latency is what is
    // left over — constant (good: trim it) or not (bad).
    const lats = on.map((k, i) => k - (PAD + i * 0.5 * sr) / speed).sort((a, b) => a - b);
    const lat = lats[lats.length >> 1];
    const spread = (lats[lats.length - 1] - lats[0]) / sr * 1000;
    const err = on.map((k, i) => ((k - lat - (PAD + i * 0.5 * sr) / speed) / sr) * 1000);
    // Pitch: zero crossings of the tone between clicks (from 0.15 s after one click to 0.05 s before the next).
    let zc = 0, span = 0;
    for (let i = 2; i < 8; i++) {
      const a = Math.round(lat + PAD / speed + i * period + 0.15 * sr), b = Math.round(lat + PAD / speed + (i + 1) * period - 0.05 * sr);
      for (let k = a + 1; k < b; k++) if (x[k - 1] < 0 && x[k] >= 0) zc++;
      span += (b - a) / sr;
    }
    let peak = 0, firstNz = -1; for (let k = 0; k < x.length; k++) { const a = Math.abs(x[k]); if (a > peak) peak = a; if (firstNz < 0 && a > 0.01) firstNz = k; }
    out.push({ peak, firstNz, nOn: on.length, bpm, latencyMs: (lat / sr) * 1000, latSamples: lat, spread, onsets: err.length, worstMs: Math.max(...err.map(Math.abs)), driftMs: err[err.length - 1], hz: zc / span });
  }
  return out;
};
window.ready = true;
</script>`;
const browser = await chromium.launch({ executablePath: findChromium() });
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.route(`${BASE}/__warplab`, (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
await page.goto(`${BASE}/__warplab`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
const r = await page.evaluate((t) => window.run(t), [100, 140, 90, 160]);
console.log(JSON.stringify(r.map((x) => ({ bpm: x.bpm, peak: x.peak, firstNz: x.firstNz, nOn: x.nOn }))));
for (const x of r) if (x.nOn > 2) console.log(`→ ${x.bpm} BPM: latency ${x.latSamples.toFixed(1)} samples (${x.latencyMs.toFixed(2)} ms, spread ${x.spread.toFixed(2)} ms); ${x.onsets} clicks, worst ${x.worstMs.toFixed(2)} ms, last ${x.driftMs.toFixed(2)} ms; tone ${x.hz.toFixed(1)} Hz`);
await browser.close();
