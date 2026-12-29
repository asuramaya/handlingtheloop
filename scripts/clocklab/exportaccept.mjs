// EXPORT ACCEPTANCE — the song rendered to a WAV by the real AudioEngine (operator ruling 18bde40f).
// Source: a "100 BPM track" with clicks at 10.0 s and 10.6 s; region [10, 12.4] laid at bar 1, twice,
// in a 120 BPM song (plays at 1.2×). The exported file must have its clicks at 0, 0.5, 2.0 and 2.5 s.
// An offline render is deterministic. Since the clip is WARPED (warp.ts: a 100 BPM source in a 120 BPM
// song keeps its pitch), each transient is placed by the WSOLA grain search: ±12 samples (0.25 ms) —
// sample-exact before warping, measured 3–6 samples since.
// Also: the track is on NO deck (stored copy only), so export bakes off-deck first.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/exportaccept.mjs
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
const BASE = "http://127.0.0.1:5199";
const PAGE = `<!doctype html><meta charset="utf-8"><body><script>var __HTL_DAW__ = true; /* the parked DAW layer (studio/daw.ts) */</script><script type="module">
import { AudioEngine } from "/src/htl/audio/AudioEngine.ts";
import { bufferToWav } from "/src/htl/audio/encodeWav.ts";
window.run = async () => {
  const e = new AudioEngine();
  await e.ctx.resume();
  await e.ensureWorklets();
  const sr = e.ctx.sampleRate;
  const src = e.ctx.createBuffer(2, sr * 30, sr);
  for (let c = 0; c < 2; c++) { const d = src.getChannelData(c); for (const t of [10.0, 10.6]) for (let k = 0; k < 96; k++) d[Math.round(t * sr) + k] = 0.8; }
  const wavSrc = await bufferToWav(src).arrayBuffer();
  e.deckForVideo = () => null; // on NO deck
  e.trackSource = { stored: async () => wavSrc.slice(0), download: async () => null };
  const st = e.studio;
  st.setTempo(120);
  st.placeRegion(st.addLane("melody"), 0, { videoId: "trk", start: 10, end: 12.4 }, 100, 2);
  const r = await e.daw.exportSong();
  if (!r.ok) return { error: "missing " + r.missing.length };
  const bytes = await r.wav.arrayBuffer();
  const wavKb = Math.round(bytes.byteLength / 1024); // before decode, which detaches the buffer
  const out = await e.ctx.decodeAudioData(bytes);
  const x = out.getChannelData(0);
  const clicks = [];
  // A click may start on sample 0 itself, so "the sample before" is silence there.
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > 0.3 && (i === 0 || Math.abs(x[i - 1]) <= 0.3)) clicks.push(i);
  e.dispose();
  return { sr: out.sampleRate, seconds: out.duration, clicks, wavKb };
};
window.ready = true;
</script>`;
const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required"] });
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.route(`${BASE}/__exportaccept`, (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
await page.goto(`${BASE}/__exportaccept`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
const r = await page.evaluate(() => window.run());
if (r.error) {
  console.log("FAIL —", r.error);
  process.exit(1);
}
const want = [0, 0.5, 2.0, 2.5].map((s) => Math.round(s * r.sr));
const err = want.map((w) => Math.min(...r.clicks.map((c) => Math.abs(c - w))));
console.log(`wav ${r.wavKb} KB, ${r.seconds.toFixed(2)} s @ ${r.sr} Hz; clicks at samples ${r.clicks.join(", ")}`);
console.log(`expected ${want.join(", ")}; error (samples) ${err.join(", ")}`);
const ok = r.clicks.length === 4 && err.every((e) => e <= 12) && Math.abs(r.seconds - 5) < 0.01; // 2 bars (4 s) + 1 s tail
console.log(ok ? "PASS — the exported WAV is warped and has every hit within 0.25 ms of its sample" : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
