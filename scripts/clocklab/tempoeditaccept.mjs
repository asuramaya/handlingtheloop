// TEMPO ROW ACCEPTANCE — the real app, real pointer gestures on the SONG panel's tempo row
// (components/TempoRow.tsx), the song's tempo points checked after each one.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/tempoeditaccept.mjs [--shots DIR]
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
const arg = (k) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const BASE = arg("--url") ?? "http://127.0.0.1:5199";
const SHOTS = arg("--shots");
const BEAT = 960;

const BAR = 3840;
const browser = await chromium.launch({ executablePath: findChromium() });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.goto(`${BASE}/`);
await page.waitForTimeout(3500);
await page.evaluate(() => localStorage.setItem("htl:songZoom", "120"));
await page.locator("button:has-text('Song')").first().click();
await page.waitForTimeout(500);
await page.locator(".song-add").first().click();
await page.evaluate(() => {
  const el = document.querySelector(".song-panel");
  const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  let f = el[key];
  while (f && !f.memoizedProps?.engine) f = f.return;
  window.__studio = f.memoizedProps.engine.studio;
  window.__studio.setTempo(120);
});
await page.waitForTimeout(200);
const pts = () => page.evaluate(() => window.__studio.tempoPoints);
const st = () => page.evaluate(() => ({ auto: window.__studio.tempoAutomated, over: window.__studio.tempoOverridden, bpm: window.__studio.bpm, at: window.__studio.positionTick }));
const checks = [];
const check = (name, ok, got) => {
  checks.push(ok);
  console.log(`${ok ? "✓" : "✗"} ${name}${ok ? "" : `  — got ${JSON.stringify(got)}`}`);
};
const shot = async (n) => SHOTS && page.screenshot({ path: `${SHOTS}/${n}.png`, clip: { x: 0, y: 380, width: 1400, height: 200 } });
// Bar geometry from the ruler.
const geo = await page.evaluate(() => {
  const s = [...document.querySelectorAll(".song-ruler span")].filter((x) => !x.classList.contains("song-ruler-pad"));
  const a = s[0].getBoundingClientRect(), b = s[1].getBoundingClientRect();
  return { x0: a.left, ppb: b.left - a.left };
});
const row = await page.locator("[data-testid=tempo-row]").boundingBox();
const xBar = (b) => geo.x0 + b * geo.ppb; // bar index from 0
const midY = row.y + row.height / 2;

// 1. Double-click the row inside bar 3: a change on bar 3 at today's tempo — and today's tempo pinned to bar 1.
await page.mouse.dblclick(xBar(2) + geo.ppb * 0.4, midY);
await page.waitForTimeout(150);
let p = await pts();
check("double-click adds a point on that bar, pinning today's tempo to bar 1 (nothing moves)", JSON.stringify(p) === JSON.stringify([[0, 120], [2 * BAR, 120]]), p);
check("the song now follows its tempo points", (await st()).auto, await st());

// 2. Drag bar 3's point up 30 px: +10 BPM.
const chip = (tick) => page.locator(`.song-tempo-pt[data-tick="${tick}"]`).boundingBox();
const drag = async (tick, dx, dy, mods = []) => {
  const b = await chip(tick);
  const x0 = b.x + b.width / 2, y0 = b.y + b.height / 2;
  for (const k of mods) await page.keyboard.down(k);
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (let k = 1; k <= 8; k++) await page.mouse.move(x0 + (dx * k) / 8, y0 + (dy * k) / 8);
  await page.mouse.up();
  for (const k of mods) await page.keyboard.up(k);
  await page.waitForTimeout(150);
};
await drag(2 * BAR, 0, -30);
p = await pts();
check("dragging a point up raises its tempo (3 px a BPM)", p[1][0] === 2 * BAR && p[1][1] === 130, p);
await shot("1-tempo");

// 3. Drag it a bar to the right: the change moves to bar 4.
await drag(2 * BAR, geo.ppb, 0);
p = await pts();
check("dragging it sideways moves the change to another bar", p.length === 2 && p[1][0] === 3 * BAR && p[1][1] === 130, p);

// 4. Undo: the move comes back in one step.
await page.locator('button[title="Undo (Ctrl/⌘ Z)"]').click();
await page.waitForTimeout(150);
p = await pts();
check("undo takes the whole drag back", p[1][0] === 2 * BAR && p[1][1] === 130, p);

// 5. A hand on the tempo (the − button) OVERRIDES the points; ↺ brings them back.
await page.locator('.song-bpm button[aria-label="Slower"]').click();
await page.waitForTimeout(150);
let s = await st();
check("a hand on the tempo overrides the points (↺ shows, the points dim)", s.over && (await page.locator(".song-tempo .reenable").count()) === 1 && (await page.locator(".song-tempo-pt.off").count()) === 2, s);
await page.locator(".song-tempo .reenable").click();
await page.waitForTimeout(150);
s = await st();
check("↺ re-enables the tempo points (and the row never moved the playhead)", s.auto && !s.over && s.bpm === 120 && s.at === 0, s);

// 6. The wheel nudges a point; double-click takes it out.
await page.locator(`.song-tempo-pt[data-tick="${2 * BAR}"]`).hover();
await page.mouse.wheel(0, -100);
await page.waitForTimeout(150);
p = await pts();
check("the wheel nudges a point by 1 BPM", p[1][1] === 131, p);
const b = await chip(2 * BAR);
await page.mouse.dblclick(b.x + b.width / 2, b.y + b.height / 2);
await page.waitForTimeout(150);
p = await pts();
check("double-click a point removes it", p.length === 1 && p[0][0] === 0, p);

const ok = checks.every(Boolean);
console.log(ok ? `PASS — the tempo row (${checks.length} checks)` : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
