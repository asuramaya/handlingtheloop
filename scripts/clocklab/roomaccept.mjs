// ROOM ACCEPTANCE — the DAW layer between TWO real AudioEngines (two AudioContexts, two decks each
// playing its own copy of the track), joined by the exact client path the room uses:
//   board A's local take op → engine.onTakeOp → encodeTakeOp → (40 ms "wire") → decodeTakeOp → B.takes.apply
//   board A's hand hit       → the `sample` trigger → B voices it on receipt (as useSampler.applyRemote does)
//   board A's held repeat    → padRepeat down/up   → B holds it on ITS deck's grid with record:false
// The room server's half (relay byte-for-byte, gating, catch-up, persistence) is pinned in
// server/room.test.ts. Here we listen to board B and check it hears what A plays: the struck pass once,
// then every recorded hit on its corrected line, every pass — and nothing twice.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/roomaccept.mjs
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
import { decodeTakeOp, encodeTakeOp } from "/src/htl/studio/takeWire.ts";
const LATENCY = 40;
window.run = async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const board = async () => {
    const e = new AudioEngine();
    await e.ctx.resume();
    await e.ensureWorklets();
    const sr = e.ctx.sampleRate, secs = 60;
    const silent = e.ctx.createBuffer(2, sr * secs, sr);
    const beats = Float32Array.from({ length: secs * 2 }, (_, k) => k * 0.5);
    e.deckA.setBuffer(silent, { bpm: 120, firstBeat: 0, interval: 0.5, beats, downbeat: 0, beatsPerBar: 4 });
    const mk = (v) => { const b = e.ctx.createBuffer(1, Math.round(sr * 0.004), sr); b.getChannelData(0).fill(v); return b; };
    const c9 = mk(0.8), c10 = mk(0.5);
    e.padVoice = (pad, when) => e.sampler.play(pad, { buffer: pad === 10 ? c10 : c9, route: "A", mode: "oneshot", ...(when > 0 ? { when } : {}) });
    const onsets = [];
    const sp = e.ctx.createScriptProcessor(1024, 1, 1);
    let prev = 0;
    sp.onaudioprocess = (ev) => {
      const x = ev.inputBuffer.getChannelData(0);
      for (let k = 0; k < x.length; k++) { const v = Math.abs(x[k]); if (v > 0.3 && prev <= 0.3) onsets.push([ev.playbackTime + k / sr, v > 0.65 ? 9 : 10]); prev = v; }
    };
    e.sampler.taps.A.connect(sp); sp.connect(e.ctx.destination);
    return { e, onsets };
  };
  const A = await board(), B = await board();
  // The wire: every op A emits arrives at B LATENCY ms later, through the string codec.
  let sentOps = 0;
  A.e.onTakeOp = (deck, op) => { sentOps++; const arg = encodeTakeOp(op); setTimeout(() => { const o = decodeTakeOp(arg); if (o) B.e.takes[deck].apply(o); }, LATENCY); };
  B.e.onTakeOp = () => { throw new Error("B must never emit: it only applies"); };
  // Both decks start together (the room's transport sync does this in the app).
  A.e.deckA.play(); B.e.deckA.play();
  await wait(500);
  // Calibrate each board's tap lag.
  const lagOf = async (b) => { const t = b.e.ctx.currentTime + 0.2; b.e.sampler.play(9, { buffer: (() => { const x = b.e.ctx.createBuffer(1, 200, b.e.ctx.sampleRate); x.getChannelData(0).fill(0.8); return x; })(), route: "A", mode: "oneshot", when: t }); await wait(450); const l = b.onsets[0][0] - t; b.onsets.length = 0; return l; };
  const lagA = await lagOf(A), lagB = await lagOf(B);
  A.e.pushPadClocks(); B.e.pushPadClocks();
  if (!A.e.takes.A.record(1)) return { error: "record refused" };
  const loopStartTick = A.e.takes.A.loop.startTick;
  // Loop start in each board's own ctx time, from its own deck grid.
  const loopAt = (b) => { const g = b.e.deckA.barGridCtx(); let t = g.at; while (t < b.e.ctx.currentTime - 0.02) t += g.bar; return { at: t, step: g.bar / 16 }; };
  const LA = loopAt(A), LB = loopAt(B);
  for (const k of [1.2, 5.9, 10.3]) {
    while (A.e.ctx.currentTime < LA.at + k * LA.step) await wait(2);
    A.e.padVoice(9, 0); A.e.takes.A.strike(9); // A's hand hit…
    setTimeout(() => B.e.padVoice(9, 0), LATENCY); // …and its \`sample\` trigger sounding on B
  }
  while (A.e.ctx.currentTime < LA.at + 11.5 * LA.step) await wait(2);
  A.e.pads.hold(10, "A", "1/8");
  setTimeout(() => { B.e.pushPadClocks(); B.e.pads.hold(10, "A", "1/8", 50, { record: false }); }, LATENCY);
  while (A.e.ctx.currentTime < LA.at + 15.5 * LA.step) await wait(2);
  A.e.pads.release(10);
  setTimeout(() => B.e.pads.release(10), LATENCY);
  while (A.e.ctx.currentTime < LA.at + 3 * 16 * LA.step + 0.1) await wait(10);
  const rel = (b, L, lag) => b.onsets.map(([t, pad]) => { const s = (t - lag - L.at) / L.step; const p = Math.floor(s / 16); return { pad, pass: p, six: +(s - 16 * p).toFixed(3) }; });
  const res = {
    sentOps,
    sameLoop: JSON.stringify(B.e.takes.A.loop) === JSON.stringify(A.e.takes.A.loop),
    eventsA: A.e.takes.A.events.map((e) => e.id + "@" + e.tick).sort(),
    eventsB: B.e.takes.A.events.map((e) => e.id + "@" + e.tick).sort(),
    onA: rel(A, LA, lagA),
    onB: rel(B, LB, lagB),
  };
  A.e.dispose(); B.e.dispose();
  return res;
};
window.ready = true;
</script>`;

const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling"] });
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.route(`${BASE}/__roomaccept`, (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
await page.goto(`${BASE}/__roomaccept`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 60000 });
const res = await page.evaluate(() => window.run());
if (res.error) {
  console.log(res.error);
  process.exit(1);
}
const show = (name, list) => {
  const by = {};
  for (const o of list) (by[o.pass] ??= []).push(`${o.pad}@${o.six}`);
  for (const [p, l] of Object.entries(by)) console.log(`${name} pass ${p}: ${l.join("  ")}`);
};
console.log(`ops sent A→B: ${res.sentOps}; same loop: ${res.sameLoop}; same events: ${JSON.stringify(res.eventsA) === JSON.stringify(res.eventsB)}`);
show("A", res.onA);
show("B", res.onB);
// B's pass 0 is what it heard LIVE (A's triggers arrive LATENCY late — that is the network, and it is
// the same on every live intent today); passes 1 and 2 come from B's own copy of the take and must be
// on the corrected lines, exactly once each, like A's.
const want = [[9, 1], [9, 6], [9, 10], [10, 12], [10, 14]];
let ok = res.sameLoop && JSON.stringify(res.eventsA) === JSON.stringify(res.eventsB) && res.eventsA.length === 5;
for (const [name, list] of [["A", res.onA], ["B", res.onB]])
  for (const p of [1, 2]) {
    const got = list.filter((o) => o.pass === p);
    const good = got.length === want.length && want.every(([pad, s]) => got.filter((o) => o.pad === pad && Math.abs(o.six - s) < 0.1).length === 1);
    if (!good) console.log(`  ✗ board ${name} pass ${p}`);
    ok &&= good;
  }
const p0B = res.onB.filter((o) => o.pass === 0);
if (p0B.length !== 5) console.log(`  ✗ board B pass 0 has ${p0B.length} onsets (want 5: three live triggers + two of its own repeats)`);
ok &&= p0B.length === 5;
console.log(ok ? "PASS — board B hears A's take: same loop, same events, every pass on the grid, nothing twice" : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
