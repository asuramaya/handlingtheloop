// WARP VIEW ACCEPTANCE — the real app, real pointer gestures in an audio clip's WARP view
// (components/WarpEditor.tsx), and the clip's warp markers checked after each one. Double-click the
// clip opens it; double-click the waveform pins a moment WHERE IT PLAYS (nothing heard changes);
// dragging a marker moves it on the 1/16 grid (Shift: off it), never past its neighbour; undo takes a
// drag back in one step; double-click a marker takes it out.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/warpeditaccept.mjs [--shots DIR]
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

const browser = await chromium.launch({ executablePath: findChromium() });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.goto(`${BASE}/`);
await page.waitForTimeout(3500);
await page.locator("button:has-text('Song')").first().click();
await page.waitForTimeout(500);
await page.locator(".song-add").first().click();
const id = await page.evaluate(() => {
  const el = document.querySelector(".song-panel");
  const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  let f = el[key];
  while (f && !f.memoizedProps?.engine) f = f.return;
  const s = (window.__studio = f.memoizedProps.engine.studio);
  return s.placeRegion(s.lanes[0].id, 0, { videoId: "y", start: 10, end: 14 }, 120, 1); // 8 beats of a 120 BPM take
});
await page.waitForTimeout(300);
const markers = () => page.evaluate((i) => window.__studio.warpMarkers(i), id);
const checks = [];
const check = (name, ok, got) => {
  checks.push(ok);
  console.log(`${ok ? "✓" : "✗"} ${name}${ok ? "" : `  — got ${JSON.stringify(got)}`}`);
};
const shot = async (n) => SHOTS && page.screenshot({ path: `${SHOTS}/${n}.png`, clip: { x: 0, y: 500, width: 1400, height: 400 } });

// 1. Double-click the clip: its SAMPLE editor; its Warp button: the warp view.
const cb = await page.locator(`[data-id="${id}"]`).boundingBox();
await page.mouse.dblclick(cb.x + cb.width / 2, cb.y + cb.height / 2);
await page.waitForTimeout(200);
await page.locator("[data-sample-editor] button:has-text('Warp')").click();
await page.waitForTimeout(200);
check("double-click an audio clip ▸ Warp: its warp view opens", (await page.locator(".warp-view").count()) === 1, await page.locator(".warp-view").count());
const canvas = await page.locator(".warp-canvas").boundingBox();
const pxPerTick = canvas.width / (8 * BEAT); // the view spans the clip's 8 beats (2 bars)
const xAt = (tick) => canvas.x + tick * pxPerTick;
const midY = canvas.y + canvas.height / 2;

// 2. Double-click the waveform at beat 2.5: the moment there is pinned WHERE IT PLAYS (0.75 s ↔ tick 1440).
await page.mouse.dblclick(xAt(1.5 * BEAT), midY);
await page.waitForTimeout(150);
let m = await markers();
check("double-click pins the moment under the pointer, where it plays", m.length === 1 && Math.abs(m[0][0] - 0.75) < 0.01 && Math.abs(m[0][1] - 1440) <= 2 / pxPerTick, m);
const sec = m[0][0];
await shot("1-pinned");

// 3. Drag the marker right by ~0.4 beat: it lands on the 1/16 grid.
const mk = async () => page.locator(".warp-marker").first().boundingBox();
const dragBy = async (dx, mods = []) => {
  const b = await mk();
  const x0 = b.x + b.width / 2;
  const y0 = b.y + 20;
  for (const k of mods) await page.keyboard.down(k);
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (let k = 1; k <= 8; k++) await page.mouse.move(x0 + (dx * k) / 8, y0);
  await page.mouse.up();
  for (const k of mods) await page.keyboard.up(k);
  await page.waitForTimeout(150);
};
await dragBy(0.4 * BEAT * pxPerTick);
m = await markers();
check("dragging a marker moves its BEAT (the audio moment stays) onto the 1/16 grid", m.length === 1 && m[0][0] === sec && m[0][1] % 240 === 0 && Math.abs(m[0][1] - 1824) <= 240, m);
await shot("2-dragged");
const bpm = await page.locator(".warp-bpm").first().textContent();
check("the stretch's tempo is shown on it", Math.abs(Number(bpm) - (m[0][1] / BEAT / sec) * 60) < 0.2, bpm);

// 4. Shift-drag: off the grid.
await dragBy(37, ["Shift"]);
m = await markers();
check("Shift-drag leaves it off the grid", m[0][1] % 240 !== 0, m);

// 5. Undo: the Shift-drag comes back in ONE step.
const before = m[0][1];
await page.locator('button[title="Undo (Ctrl/⌘ Z)"]').click();
await page.waitForTimeout(150);
m = await markers();
check("undo takes a whole drag back in one step", m[0][1] % 240 === 0 && m[0][1] !== before, m);

// 6. A second marker earlier, then drag the later one far left: it stops just after its neighbour.
await page.mouse.dblclick(xAt(0.5 * BEAT), midY);
await page.waitForTimeout(150);
m = await markers();
check("a second marker", m.length === 2, m);
const later = (await page.locator(".warp-marker").nth(1).boundingBox());
await page.mouse.move(later.x + later.width / 2, later.y + 20);
await page.mouse.down();
for (let k = 1; k <= 8; k++) await page.mouse.move(later.x + later.width / 2 - (k * 1.6 * BEAT * pxPerTick) / 8, later.y + 20);
await page.mouse.up();
await page.waitForTimeout(150);
m = await markers();
check("a marker never crosses its neighbour", m.length === 2 && m[1][1] > m[0][1], m);

// 7. Double-click a marker: it is taken out.
const first = await page.locator(".warp-marker").first().boundingBox();
await page.mouse.dblclick(first.x + first.width / 2, first.y + 30);
await page.waitForTimeout(150);
m = await markers();
check("double-click a marker removes it", m.length === 1, m);

// 8. Clear, and close.
await page.locator(".warp-view button:has-text('Clear')").click();
await page.waitForTimeout(100);
check("Clear takes every marker out", (await markers()).length === 0, await markers());
await page.locator(".warp-view .hit-close").click();
await page.waitForTimeout(100);
check("✕ closes the warp view", (await page.locator(".warp-view").count()) === 0, null);

const ok = checks.every(Boolean);
console.log(ok ? `PASS — the warp view (${checks.length} checks)` : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
