// MIX ACCEPTANCE — the track mixer in the real engine: what you HEAR and what you EXPORT.
// One click track (a 0.8 click at 10.0 s, both channels). Three tracks, one 1-bar block each:
//   track 1 at bar 1: level 0.5, pan hard LEFT  → L 0.8 (0.8 + 0.8 folded left × 0.5), R 0
//   track 2 at bar 2: MUTED                      → nothing
//   track 3 at bar 3: unity, centre              → L 0.8, R 0.8
// Checked LIVE (peaks on the song bus) and in the EXPORTED WAV (decoded back). Then, live, mid-song:
// SOLO track 1 while track 3's block is queued → track 3's click must not sound.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/mixaccept.mjs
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
  for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); for (let k = 0; k < 96; k++) d[Math.round(10 * sr) + k] = 0.8; }
  const beats = Float32Array.from({ length: secs / 0.5 }, (_, k) => k * 0.5);
  e.deckA.setBuffer(buf, { bpm: 120, firstBeat: 0, interval: 0.5, beats, downbeat: 0, beatsPerBar: 4 });
  e.deckForVideo = (vid) => (vid === "trk" ? "A" : null);
  // Peaks per channel on the song bus, with the ctx time of each.
  const peaks = [];
  const sp = e.ctx.createScriptProcessor(1024, 2, 2);
  sp.onaudioprocess = (ev) => {
    const L = ev.inputBuffer.getChannelData(0), R = ev.inputBuffer.getChannelData(1);
    let l = 0, r = 0;
    for (let k = 0; k < L.length; k++) { l = Math.max(l, Math.abs(L[k])); r = Math.max(r, Math.abs(R[k])); }
    if (l > 0.05 || r > 0.05) peaks.push({ t: ev.playbackTime, l: +l.toFixed(3), r: +r.toFixed(3) });
  };
  e.daw.studioBus.connect(sp); sp.connect(e.ctx.destination);
  const s = e.studio;
  const SRC = { videoId: "trk", start: 10, end: 12 }; // 2 s at 120 = one bar, click at its start
  const t1 = s.addLane("one"), t2 = s.addLane("two"), t3 = s.addLane("three");
  s.placeRegion(t1, 0, SRC, 120);
  s.placeRegion(t2, 3840, SRC, 120);
  s.placeRegion(t3, 2 * 3840, SRC, 120);
  s.setLaneMix(t1, { gain: 0.5, pan: -1 });
  s.setLaneMix(t2, { mute: true });
  await wait(1500); // bakes
  s.play(0);
  await wait(6600);
  s.stop();
  const live = peaks.splice(0);
  // The export of the same song.
  const x = await e.daw.exportSong();
  const wav = await e.ctx.decodeAudioData(await x.wav.arrayBuffer());
  const at = (sec) => { const k0 = Math.round(sec * wav.sampleRate); let l = 0, r = 0; for (let k = k0; k < k0 + 200; k++) { l = Math.max(l, Math.abs(wav.getChannelData(0)[k])); r = Math.max(r, Math.abs(wav.getChannelData(1)[k])); } return { l: +l.toFixed(3), r: +r.toFixed(3) }; };
  const exported = [at(0), at(2), at(4)];
  // Live SOLO, mid-song: start again, and solo track 1 before track 3's bar comes up.
  s.play(0);
  await wait(400);
  s.setLaneMix(t1, { solo: true });
  await wait(6000);
  s.stop();
  const solo = peaks.splice(0);
  e.dispose();
  return { live, exported, solo };
};
window.ready = true;
</script>`;

const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling"] });
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.route(`${BASE}/__mixaccept`, (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
await page.goto(`${BASE}/__mixaccept`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
const r = await page.evaluate(() => window.run());
const near = (a, b) => Math.abs(a - b) < 0.02;
const fmt = (p) => p.map((x) => `L${x.l}/R${x.r}`).join("  ");
console.log(`live:     ${fmt(r.live)}`);
console.log(`exported: ${fmt(r.exported)}  (bar 1 · bar 2 · bar 3)`);
console.log(`solo:     ${fmt(r.solo)}`);
const liveOk = r.live.length === 2 && near(r.live[0].l, 0.8) && r.live[0].r < 0.02 && near(r.live[1].l, 0.8) && near(r.live[1].r, 0.8);
const expOk = near(r.exported[0].l, 0.8) && r.exported[0].r < 0.02 && r.exported[1].l < 0.02 && r.exported[1].r < 0.02 && near(r.exported[2].l, 0.8) && near(r.exported[2].r, 0.8);
const soloOk = r.solo.length === 1 && near(r.solo[0].l, 0.8) && r.solo[0].r < 0.02;
console.log(`live mix ${liveOk ? "✓" : "✗"} · export mix ${expOk ? "✓" : "✗"} · live solo ${soloOk ? "✓" : "✗"}`);
const ok = liveOk && expOk && soloOk;
console.log(ok ? "PASS — level, pan, mute and solo are heard live, follow a change mid-song, and are in the exported file" : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
