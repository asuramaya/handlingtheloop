// OVERDUB ACCEPTANCE — the real app, real keys (operator, 2026-12-01: "the capture/record in real time
// into a bar for the case where we're composing"). In the song panel, with a kick on kit pad 1:
//   - R on an empty song: a new 1-bar beat, braced, counting in (the transport starts a bar later),
//     the metronome running, the kit left in reach (no hit grid over it);
//   - pads tapped in real time land IN the clip, on sixteenths;
//   - R again: recording stops, the song plays on, the brace goes back.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/overdubaccept.mjs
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
const BASE = process.argv.includes("--url") ? process.argv[process.argv.indexOf("--url") + 1] : "http://127.0.0.1:5199";

const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required"] });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.route("**/api/library", (route) => route.fulfill({ json: { sounds: [] } }));
await page.goto(`${BASE}/`);
await page.waitForTimeout(3500);
const checks = [];
const check = (name, ok, got) => {
  checks.push(ok);
  console.log(`${ok ? "✓" : "✗"} ${name}${ok ? "" : `  — got ${JSON.stringify(got)}`}`);
};

await page.locator("button:has-text('Song')").first().click();
await page.waitForTimeout(400);
await page.evaluate(() => {
  const el = document.querySelector(".song-panel");
  const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  let f = el[key];
  while (f && !f.memoizedProps?.engine) f = f.return;
  const e = (window.__engine = f.memoizedProps.engine);
  e.studio.setTempo(120);
  e.studio.loadPad(0, { name: "kick", source: { videoId: "trkK", start: 3, end: 3.3 }, srcBpm: 120 });
});
// The song has the keys once you press inside it.
await page.locator(".song-scroll, .song-empty").first().click({ position: { x: 600, y: 200 } });
await page.keyboard.press("r");
await page.waitForTimeout(150);
const s0 = await page.evaluate(() => {
  const st = window.__engine.studio;
  const id = st.overdubbing;
  const p = st.patterns.find((x) => x.id === id);
  return { id, len: p?.lengthTicks, loop: st.loop, playing: st.clock.playing, leadMs: st.clock.anchor.serverMs - (performance.now() + 0), metro: !!window.__engine.metroTimer, grid: !!document.querySelector(".hit-grid, .hitgrid, [data-hitgrid]") };
});
check("R on an empty song: a new 1-bar beat, overdubbing, braced on it, the kit in reach (no hit grid over it)", !s0.grid && !!s0.id && s0.len === 3840 && s0.loop?.on && s0.loop.start === 0 && s0.loop.end === 3840, s0);
check("…counting in: the transport runs, its bar 1 a bar (2 s at 120) from now; the metronome on", s0.playing && s0.leadMs > 1700 && s0.metro, s0);

if (process.argv.includes("--shot")) { await page.screenshot({ path: process.argv[process.argv.indexOf("--shot") + 1] }); }
// After the count-in, tap kit pad 1 four times, a beat apart (real time, real clicks).
await page.waitForTimeout(2100);
for (let i = 0; i < 4; i++) {
  await page.locator('.kit-pad[data-kit="0"]').click();
  await page.waitForTimeout(500);
}
await page.waitForTimeout(400);
const mid = await page.evaluate(() => {
  const st = window.__engine.studio;
  const p = st.patterns.find((x) => x.id === st.overdubbing);
  return p?.notes.map((n) => n.tick) ?? [];
});
check("taps land IN the clip while it loops, every one on a sixteenth", mid.length >= 3 && mid.every((t) => t % 240 === 0), mid);
await page.locator(".song-scroll").first().click({ position: { x: 900, y: 300 } });
await page.keyboard.press("r");
await page.waitForTimeout(200);
const s1 = await page.evaluate(() => {
  const st = window.__engine.studio;
  return { od: st.overdubbing, playing: st.clock.playing, loopOn: st.loop?.on ?? false, metro: !!window.__engine.metroTimer, notes: st.patterns[0]?.notes.length };
});
check("R again: recording stops, the song plays on, the brace goes back (off), the metronome stops", s1.od === null && s1.playing && !s1.loopOn && !s1.metro && s1.notes >= 3, s1);

const ok = checks.every(Boolean);
console.log(ok ? `PASS — overdub into a beat (${checks.length} checks)` : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
