// CAPTURE ACCEPTANCE — "play, then keep it" between TWO real AudioEngines, through the exact client path.
//   1. Board P's deck A plays a 100 BPM track. The SONG IS STOPPED and nothing is recording.
//   2. P plays a pad on deck A's grid (engine.notePad, the path a pad press takes): on beat 2 of a deck
//      bar, 7 ms late, and on beat 4.5, 5 ms early. NOT on the bar line: timing alone (first hit = "1")
//      would give [0, 2400]; only the deck's bars give [960, 3360].
//   3. P presses CAPTURE. The clip must hold notes at ticks 960 and 3360 (Timing-Corrected on the
//      DECK's grid), and the empty song must take the deck's tempo (100 BPM).
//   4. The clip crosses the "wire" (encodeSongOps → 40 ms → decodeSongOps → Q.studio.apply).
//   5. P plays the song. Both boards voice the clip from THEIR OWN bake of the pad's slice of the track
//      (a click at its start), and every click must land on the song grid: beats 1 and 3.5 of each pass.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/captureaccept.mjs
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
import { serverMsAtTick, tickAt } from "/src/htl/clock/songClock.ts";
const LATENCY = 40;
window.run = async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const KIT = { source: { videoId: "trk", start: 10, end: 10.2 }, srcBpm: 100, pitch: 0, gain: 1 };
  const board = async () => {
    const e = new AudioEngine();
    await e.ctx.resume();
    await e.ensureWorklets();
    const sr = e.ctx.sampleRate, secs = 40;
    const buf = e.ctx.createBuffer(2, sr * secs, sr);
    for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); for (let k = 0; k < 96; k++) d[Math.round(10 * sr) + k] = 0.8; }
    const beats = Float32Array.from({ length: secs / 0.6 }, (_, k) => k * 0.6);
    e.deckA.setBuffer(buf, { bpm: 100, firstBeat: 0, interval: 0.6, beats, downbeat: 0, beatsPerBar: 4 });
    e.deckForVideo = (vid) => (vid === "trk" ? "A" : null);
    e.padSource = (pad) => (pad === 9 ? KIT : null);
    const onsets = [];
    const sp = e.ctx.createScriptProcessor(1024, 1, 1);
    let prev = 0;
    sp.onaudioprocess = (ev) => {
      const x = ev.inputBuffer.getChannelData(0);
      for (let k = 0; k < x.length; k++) { const v = Math.abs(x[k]); if (v > 0.3 && prev <= 0.3) onsets.push(ev.playbackTime + k / sr); prev = v; }
    };
    e.studioBus.connect(sp); sp.connect(e.ctx.destination);
    const map = [];
    const mt = setInterval(() => { const ts = e.ctx.getOutputTimestamp(); if (ts.contextTime && ts.performanceTime) map.push([ts.contextTime, ts.performanceTime]); }, 50);
    return { e, onsets, map, stopMap: () => clearInterval(mt) };
  };
  const P = await board(), Q = await board();
  const lagOf = async (b) => {
    const x = b.e.ctx.createBuffer(1, 96, b.e.ctx.sampleRate); x.getChannelData(0).fill(0.8);
    const s = b.e.ctx.createBufferSource(); s.buffer = x; s.connect(b.e.studioBus);
    const t = b.e.ctx.currentTime + 0.2; s.start(t); await wait(450);
    const l = b.onsets[0] - t; b.onsets.length = 0; return l;
  };
  const lagP = await lagOf(P), lagQ = await lagOf(Q);
  P.e.onStudioOps = (ops) => { const arg = encodeSongOps(ops); setTimeout(() => Q.e.studio.apply(decodeSongOps(arg)), LATENCY); };
  Q.e.onStudioOps = () => { throw new Error("only the author edits"); };

  // 1–2. The deck plays (the song does NOT); pads land on the deck's grid, a little off.
  P.e.deckA.seek(1.0); // mid-bar: the deck's bar lines are NOT at "now"
  P.e.deckA.play();
  await wait(400);
  P.e.pushPadClocks();
  const dc = P.e["padClockA"];
  const BAR = 3840;
  const tickNow = tickAt(dc, P.e.ctx.currentTime * 1000); // deck clocks run on ctx ms
  const barTick = (Math.floor(tickNow / BAR) + 1) * BAR; // the deck's next bar line
  const ctxAt = (tick) => serverMsAtTick(dc, tick) / 1000;
  const songPlayingBefore = P.e.studio.clock.playing;
  P.e.notePad(9, "A", ctxAt(barTick + 960) + 0.007);
  P.e.notePad(9, "A", ctxAt(barTick + 3360) - 0.005);
  const captured = P.e.studio.captured;
  // 3. CAPTURE.
  const id = P.e.studio.capture();
  const clip = P.e.studio.patterns.find((p) => p.id === id);
  const notes = clip ? clip.notes.map((n) => n.tick) : [];
  const bpm = P.e.studio.bpm;
  P.e.deckA.pause?.();
  await wait(1500); // 4. the clip crosses; both boards bake the pad's slice from their own deck
  // 5. Play the song; the 1-bar clip plays once (ticks 960 and 3360)…
  P.e.studio.resizeBlock(id, 2 * BAR); // and once more
  await wait(200);
  P.e.studio.play(0);
  await wait(5600);
  P.stopMap(); Q.stopMap();
  const res = (b, lag) => {
    const clock = b.e.studio.clock;
    const exp = [960, 3360, BAR + 960, BAR + 3360].map((t) => serverMsAtTick(clock, t));
    const toPerf = (t) => { let best = b.map[0]; for (const m of b.map) if (Math.abs(m[0] - t) < Math.abs(best[0] - t)) best = m; return best[1] + (t - best[0]) * 1000; };
    const got = b.onsets.map((t) => toPerf(t - lag));
    return { got, errMs: got.map((g) => Math.min(...exp.map((x) => Math.abs(x - g)))) };
  };
  const out = { songPlayingBefore, captured, notes, bpm, lane: clip?.lane ?? null, sameDoc: fingerprint(P.e.studio.doc) === fingerprint(Q.e.studio.doc), P: res(P, lagP), Q: res(Q, lagQ) };
  P.e.dispose(); Q.e.dispose();
  return out;
};
window.ready = true;
</script>`;

const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling"] });
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
page.on("console", (m) => { if (m.type() === "error") console.error("[page]", m.text()); });
await page.route(`${BASE}/__captureaccept`, (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
await page.goto(`${BASE}/__captureaccept`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
const r = await page.evaluate(() => window.run());
console.log(`song playing while the pads were played: ${r.songPlayingBefore}; hits heard: ${r.captured}`);
console.log(`captured clip notes (ticks): [${r.notes.join(", ")}]  (want [960, 3360]); song tempo ${r.bpm} (want 100); same document: ${r.sameDoc}`);
for (const n of ["P", "Q"]) console.log(`board ${n}: ${r[n].got.length} clicks, worst error ${Math.max(...r[n].errMs).toFixed(2)} ms  [${r[n].errMs.map((x) => x.toFixed(1)).join(", ")}]`);
// TOLERANCE 10 ms — the cross-clock resolution of this harness (see songaccept.mjs).
const ok =
  !r.songPlayingBefore && r.captured === 2 && r.notes.join() === "960,3360" && r.bpm === 100 && r.sameDoc &&
  r.P.got.length === 4 && r.Q.got.length === 4 && Math.max(...r.P.errMs, ...r.Q.errMs) < 10;
console.log(ok ? "PASS — pads played over a deck (song stopped), captured on the deck's grid, and both boards play the clip on the song grid" : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
