// SONG ACCEPTANCE — studio mode between TWO real AudioEngines (two AudioContexts), each baking the
// block from ITS OWN deck's copy of the source track, joined by the exact client path:
//   A's local song edit → engine.onStudioOps → encodeSongOps → (40 ms "wire") → decodeSongOps → B.studio.apply
// The source is a "100 BPM track" with clicks at 10.0 s and 10.6 s. A region [10, 12.4] (4 source
// beats) is laid at bar 1 of a 120 BPM song, twice: it plays at 1.2×, so each pass is one song bar
// and its clicks land on beat 1 and the "and" of beat 2 (0.6 s / 1.2 = 0.5 s in).
// Checked on both boards, against each board's OWN song clock (server time → its ctx time):
//   - every click lands where the song grid says, within a render quantum;
//   - B, which heard PLAY 40 ms late (inside PLAY_LEAD_MS), still starts exactly with A;
//   - both boards end with the same document.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/songaccept.mjs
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
import { decodeSongOps, encodeSongOps } from "/src/htl/studio/songWire.ts";
import { fingerprint } from "/src/htl/studio/arrangement.ts";
import { serverMsAtTick } from "/src/htl/clock/songClock.ts";
import { audibleCtxTime } from "/src/htl/clock/scheduler.ts";
const LATENCY = 40;
window.run = async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const board = async () => {
    const e = new AudioEngine();
    await e.ctx.resume();
    await e.ensureWorklets();
    const sr = e.ctx.sampleRate, secs = 30;
    const buf = e.ctx.createBuffer(2, sr * secs, sr);
    for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); for (const t of [10.0, 10.6]) for (let k = 0; k < 96; k++) d[Math.round(t * sr) + k] = 0.8; }
    const beats = Float32Array.from({ length: secs / 0.6 }, (_, k) => k * 0.6);
    e.deckA.setBuffer(buf, { bpm: 100, firstBeat: 0, interval: 0.6, beats, downbeat: 0, beatsPerBar: 4 });
    e.deckForVideo = (vid) => (vid === "trk" ? "A" : null); // each board extracts from ITS OWN deck
    const onsets = [];
    const sp = e.ctx.createScriptProcessor(1024, 1, 1);
    let prev = 0;
    sp.onaudioprocess = (ev) => {
      const x = ev.inputBuffer.getChannelData(0);
      for (let k = 0; k < x.length; k++) { const v = Math.abs(x[k]); if (v > 0.3 && prev <= 0.3) onsets.push(ev.playbackTime + k / sr); prev = v; }
    };
    e.studioBus.connect(sp); sp.connect(e.ctx.destination);
    return { e, onsets };
  };
  const A = await board(), B = await board();
  // Tap lag per board: one click straight into the studio bus at a known time.
  const lagOf = async (b) => {
    const x = b.e.ctx.createBuffer(1, 96, b.e.ctx.sampleRate); x.getChannelData(0).fill(0.8);
    const s = b.e.ctx.createBufferSource(); s.buffer = x; s.connect(b.e.studioBus);
    const t = b.e.ctx.currentTime + 0.2; s.start(t); await wait(450);
    const l = b.onsets[0] - t; b.onsets.length = 0; return l;
  };
  const lagA = await lagOf(A), lagB = await lagOf(B);
  A.e.onStudioOps = (ops) => { const arg = encodeSongOps(ops); setTimeout(() => B.e.studio.apply(decodeSongOps(arg)), LATENCY); };
  B.e.onStudioOps = () => { throw new Error("B only applies"); };
  const lane = A.e.studio.addLane("melody");
  A.e.studio.placeRegion(lane, 0, { videoId: "trk", start: 10, end: 12.4 }, 100, 2);
  await wait(1500); // both boards bake from their own decks
  const ready = (b) => b.e.studio.sources.map((s) => b.e.baker.readiness([...b.e["bakeKeys"].values()][0]));
  A.e.studio.play(0);
  await wait(4600);
  const res = (b, lag) => {
    const clock = b.e.studio.clock;
    const toCtx = audibleCtxTime(b.e.ctx, (s) => s);
    // Expected clicks: each pass p at tick p*3840 (+0) and +0.5 s of song = 960 ticks.
    const exp = [0, 960, 3840, 3840 + 960].map((t) => toCtx(serverMsAtTick(clock, t)));
    return { exp, got: b.onsets.map((t) => t - lag), errMs: b.onsets.map((t) => { const g = t - lag; return Math.min(...exp.map((x) => Math.abs(x - g))) * 1000; }) };
  };
  const out = { readyA: ready(A), readyB: ready(B), sameDoc: fingerprint(A.e.studio.doc) === fingerprint(B.e.studio.doc), A: res(A, lagA), B: res(B, lagB) };
  A.e.dispose(); B.e.dispose();
  return out;
};
window.ready = true;
</script>`;

const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling"] });
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
page.on("console", (m) => { if (m.type() === "error") console.error("[page]", m.text()); });
await page.route(`${BASE}/__songaccept`, (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
await page.goto(`${BASE}/__songaccept`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
const r = await page.evaluate(() => window.run());
console.log(`bakes A=${r.readyA} B=${r.readyB}; same document: ${r.sameDoc}`);
for (const n of ["A", "B"]) console.log(`board ${n}: ${r[n].got.length} clicks, worst error ${Math.max(...r[n].errMs).toFixed(2)} ms  [${r[n].errMs.map((x) => x.toFixed(1)).join(", ")}]`);
// PLAY is anchored PLAY_LEAD_MS ahead, and B hears it 40 ms late — inside the lead — so BOTH boards
// hear all 4 clicks, each within a render quantum of its own song grid. (Chasing a PLAY heard after the
// lead is covered in song.test.ts.)
const ok = r.sameDoc && r.A.got.length === 4 && r.B.got.length === 4 && Math.max(...r.A.errMs, ...r.B.errMs) < 3;
console.log(ok ? "PASS — both boards play the song from their own bakes, sample-aligned to the song grid" : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
