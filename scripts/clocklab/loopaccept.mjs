// LOOP ACCEPTANCE — the arrangement LOOP BRACE between TWO real AudioEngines (loop.ts).
// A click track; three 1-bar clips on the timeline (bars 1, 2, 3), each with its click at a different
// place in its bar, so every onset says WHICH clip played: A at 0, B at +0.5 s, C at +1.0 s. Board P
// sets the brace round bars 2–3 and presses play; the brace crosses the "wire" like any edit. Then
// NOTHING else is sent — and both boards must play A B C, then B C B C … (the wrap), every click on the
// song grid, with no message at any wrap.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/loopaccept.mjs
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
import { decodeSongOps, encodeSongOps } from "/src/htl/studio/songWire.ts";
import { fingerprint } from "/src/htl/studio/arrangement.ts";
import { tickAt } from "/src/htl/clock/songClock.ts";
const LATENCY = 40;
window.run = async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const board = async () => {
    const e = new AudioEngine();
    await e.ctx.resume();
    await e.ensureWorklets();
    const sr = e.ctx.sampleRate, secs = 30;
    const buf = e.ctx.createBuffer(2, sr * secs, sr);
    for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); for (const t of [10.0, 12.5, 15.0]) for (let k = 0; k < 96; k++) d[Math.round(t * sr) + k] = 0.8; }
    const beats = Float32Array.from({ length: secs * 2 }, (_, k) => k * 0.5);
    e.deckA.setBuffer(buf, { bpm: 120, firstBeat: 0, interval: 0.5, beats, downbeat: 0, beatsPerBar: 4 });
    e.deckForVideo = (vid) => (vid === "trk" ? "A" : null);
    const onsets = [];
    const sp = e.ctx.createScriptProcessor(1024, 1, 1);
    let prev = 0;
    sp.onaudioprocess = (ev) => {
      const x = ev.inputBuffer.getChannelData(0);
      for (let k = 0; k < x.length; k++) { const v = Math.abs(x[k]); if (v > 0.3 && prev <= 0.3) onsets.push(ev.playbackTime + k / sr); prev = v; }
    };
    e.daw.studioBus.connect(sp); sp.connect(e.ctx.destination);
    const map = [];
    const mt = setInterval(() => { const ts = e.ctx.getOutputTimestamp(); if (ts.contextTime && ts.performanceTime) map.push([ts.contextTime, ts.performanceTime]); }, 50);
    return { e, onsets, map, stopMap: () => clearInterval(mt) };
  };
  const P = await board(), Q = await board();
  const lagOf = async (b) => {
    const x = b.e.ctx.createBuffer(1, 96, b.e.ctx.sampleRate); x.getChannelData(0).fill(0.8);
    const s = b.e.ctx.createBufferSource(); s.buffer = x; s.connect(b.e.daw.studioBus);
    const t = b.e.ctx.currentTime + 0.2; s.start(t); await wait(450);
    const l = b.onsets[0] - t; b.onsets.length = 0; return l;
  };
  const lagP = await lagOf(P), lagQ = await lagOf(Q);
  P.e.onStudioOps = (ops) => { const arg = encodeSongOps(ops); setTimeout(() => Q.e.studio.apply(decodeSongOps(arg)), LATENCY); };
  Q.e.onStudioOps = () => { throw new Error("only the author edits"); };
  const s = P.e.studio;
  const lane = s.addLane("timeline");
  [10, 12, 14].forEach((start, k) => s.placeRegion(lane, k * 3840, { videoId: "trk", start, end: start + 2 }, 120));
  s.setLoopBrace({ on: true, start: 3840, end: 3 * 3840 }); // bars 2–3
  await wait(1500); // both boards bake from their own decks
  s.play(0);
  const pressedTick = 0;
  await wait(14200); // 7 bars of song time
  P.stopMap(); Q.stopMap();
  const res = (b, lag) => {
    const clock = b.e.studio.clock;
    const toPerf = (t) => { let best = b.map[0]; for (const m of b.map) if (Math.abs(m[0] - t) < Math.abs(best[0] - t)) best = m; return best[1] + (t - best[0]) * 1000; };
    // Each onset → its song tick → which bar, and where in the bar (which clip), and how far off the grid.
    return b.onsets.map((t) => {
      const tick = tickAt(clock, toPerf(t - lag)); // SONG time (linear): its bars are the passes
      const bar = Math.floor((tick + 480) / 3840);
      const into = tick - bar * 3840;
      const clip = Math.round(into / 960); // 0 = A, 1 = B (0.5 s = 960 ticks), 2 = C
      return { bar, clip, errMs: Math.abs(into - clip * 960) / 1.92 };
    });
  };
  const out = { pressedTick, sameDoc: fingerprint(P.e.studio.doc) === fingerprint(Q.e.studio.doc), P: res(P, lagP), Q: res(Q, lagQ) };
  P.e.dispose(); Q.e.dispose();
  return out;
};
window.ready = true;
</script>`;

const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling"] });
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
page.on("console", (m) => { if (m.type() === "error") console.error("[page]", m.text()); });
await page.route(`${BASE}/__loopaccept`, (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
await page.goto(`${BASE}/__loopaccept`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
const r = await page.evaluate(() => window.run());
const seq = (x) => x.map((o) => `${o.bar}:${"ABC"[o.clip]}`).join(" ");
console.log(`same document: ${r.sameDoc}`);
console.log(`board P: ${seq(r.P)}   worst ${Math.max(...r.P.map((o) => o.errMs)).toFixed(2)} ms`);
console.log(`board Q: ${seq(r.Q)}   worst ${Math.max(...r.Q.map((o) => o.errMs)).toFixed(2)} ms`);
const want = "0:A 1:B 2:C 3:B 4:C 5:B 6:C";
const same = seq(r.P) === seq(r.Q);
const wraps = seq(r.P) === want;
const onGrid = Math.max(...r.P.map((o) => o.errMs), ...r.Q.map((o) => o.errMs)) < 10;
console.log(`wraps round bars 2–3 (${want}) ${wraps ? "✓" : "✗"} · same on both boards ${same ? "✓" : "✗"} · on the grid ${onGrid ? "✓" : "✗"}`);
const ok = r.sameDoc && wraps && same && onGrid;
console.log(ok ? "PASS — the loop brace wraps the arrangement on both boards, on the grid, with no message at any wrap" : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
