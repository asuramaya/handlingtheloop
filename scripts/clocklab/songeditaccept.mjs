// SONG EDITING ACCEPTANCE — the real app, real pointer and keyboard gestures on the SONG panel, and
// the song document checked after each one (operator, 2026-12-01: the timeline must feel like
// Ableton's arrangement). Edges, snap, move across tracks, Alt-drag copy, the drag box, Ctrl+D,
// Delete, undo/redo, and Space as the SONG's play key only while the song has the keyboard.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/songeditaccept.mjs [--shots DIR]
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
const BAR = 3840;

const browser = await chromium.launch({ executablePath: findChromium() });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.goto(`${BASE}/`);
await page.waitForTimeout(3500);
await page.locator("button:has-text('Song')").first().click();
await page.waitForTimeout(500);
// Two tracks; a 1-bar pad clip at bar 1 and an audio block at bar 3, both on track 1. Built through the
// panel's engine (dev: React props), so the gestures below are the only thing under test.
await page.evaluate(() => {
  localStorage.setItem("htl:songZoom", "120");
  localStorage.setItem("htl:songSnap", "auto");
});
await page.locator(".song-add").first().click();
await page.locator(".song-add").first().click();
await page.evaluate(() => {
  const el = document.querySelector(".song-panel");
  const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  let f = el[key];
  while (f && !f.memoizedProps?.engine) f = f.return;
  const s = (window.__studio = f.memoizedProps.engine.studio);
  const kit = { 9: { source: { videoId: "x", start: 1, end: 1.2 }, srcBpm: 120, pitch: 0, gain: 1 } };
  const [l1] = s.lanes;
  s.placeClip({ lengthTicks: 3840, loopTicks: 3840, notes: [0, 960, 1920, 2880].map((tick) => ({ pad: 9, tick, velocity: 100 })), kit }, { lane: l1.id, startTick: 0 });
  s.placeRegion(l1.id, 2 * 3840, { videoId: "y", start: 10, end: 12 }, 120, 1);
});
await page.waitForTimeout(300);
// The zoom the panel actually uses (px per bar), from the ruler: bar 2's label minus bar 1's.
const ppb = await page.evaluate(() => {
  const s = [...document.querySelectorAll(".song-ruler span")].filter((x) => !x.classList.contains("song-ruler-pad"));
  return s[1].getBoundingClientRect().left - s[0].getBoundingClientRect().left;
});
const doc = () => page.evaluate(() => ({ lanes: window.__studio.lanes.map((l) => l.id), clips: [...window.__studio.patterns, ...window.__studio.blocks].map((b) => ({ id: b.id, lane: b.lane, start: b.startTick, len: b.lengthTicks, off: b.offsetTicks ?? 0, pads: "notes" in b })).sort((a, b) => a.lane.localeCompare(b.lane) || a.start - b.start) }));
const boxOf = async (id) => await page.locator(`[data-id="${id}"]`).boundingBox();
const dragBy = async (x0, y0, dx, dy, mods = []) => {
  await page.mouse.move(x0, y0);
  for (const m of mods) await page.keyboard.down(m);
  await page.mouse.down();
  for (let k = 1; k <= 8; k++) await page.mouse.move(x0 + (dx * k) / 8, y0 + (dy * k) / 8);
  await page.mouse.up();
  for (const m of mods) await page.keyboard.up(m);
  await page.waitForTimeout(150);
};
const checks = [];
const check = (name, ok, got) => {
  checks.push(ok);
  console.log(`${ok ? "✓" : "✗"} ${name}${ok ? "" : `  — got ${JSON.stringify(got)}`}`);
};

let d0 = await doc();
const [L1, L2] = d0.lanes;
const padId = d0.clips.find((c) => c.pads).id;
const audId = d0.clips.find((c) => !c.pads).id;
const shot = async (n) => SHOTS && page.screenshot({ path: `${SHOTS}/${n}.png`, clip: { x: 0, y: 330, width: 1400, height: 260 } });
await shot("0-start");

// 1. MOVE the pad clip right by ~0.85 bars → snaps (auto at this zoom = a beat) to the nearest beat. (Not
//    so far it overlaps the audio clip: the clip moved last is on TOP, and would cover that clip's edge.)
let b = await boxOf(padId);
await dragBy(b.x + b.width / 2, b.y + b.height / 2, ppb * 0.85, 0);
let d = await doc();
let pad = d.clips.find((c) => c.id === padId);
check("move snaps to the grid (0.85 bars → 3 beats on)", pad.start === 3 * 960, pad);

// 2. RIGHT edge: drag the audio block's end out by ~1 bar → 2 bars long, a looping repeat drawn.
b = await boxOf(audId);
await dragBy(b.x + b.width - 3, b.y + b.height / 2, ppb, 0);
d = await doc();
let aud = d.clips.find((c) => c.id === audId);
check("right edge extends a loop (1 bar → 2 bars)", aud.len === 2 * BAR && aud.start === 2 * BAR, aud);

// 3. LEFT edge: trim the audio block in by ~2 beats → starts 2 beats later, 2 beats into its content.
b = await boxOf(audId);
await dragBy(b.x + 3, b.y + b.height / 2, ppb / 2, 0);
d = await doc();
aud = d.clips.find((c) => c.id === audId);
check("left edge trims in; content stays on the grid (offset = trim)", aud.start === 2 * BAR + 1920 && aud.len === 2 * BAR - 1920 && aud.off === 1920, aud);
await shot("1-edited");

// 4. CTRL-drag the pad clip down onto track 2: a COPY there, the original untouched. (Not Alt: a bare
//    Alt toggles the Library dock in this app.)
b = await boxOf(padId);
await dragBy(b.x + b.width / 2, b.y + b.height / 2, 0, 58, ["Control"]);
d = await doc();
const copies = d.clips.filter((c) => c.pads);
check("ctrl-drag copies onto another track", copies.length === 2 && copies.some((c) => c.lane === L2 && c.start === 3 * 960) && copies.some((c) => c.id === padId && c.lane === L1), copies);

// 5. The DRAG BOX over both tracks from bar 1 to bar 3.5 selects the two pad clips (not the audio block, which starts later).
const lane1 = await page.locator(".song-lane").nth(0).boundingBox();
const headW = (await page.locator(".song-lane-head").first().boundingBox()).width;
const x = (tick) => lane1.x + headW + (tick / BAR) * ppb;
await dragBy(x(0.1 * BAR), lane1.y + 4, x(2.4 * BAR) - x(0.1 * BAR), 100);
const selN = await page.locator(".song-block.sel:not(.ghost)").count();
check("the drag box selects what it touches (2 clips)", selN === 2, selN);

// 6. Ctrl+D duplicates the selection by its span, as ONE gesture.
await page.keyboard.press("Control+KeyD");
await page.waitForTimeout(150);
d = await doc();
const pads = d.clips.filter((c) => c.pads);
check("Ctrl+D duplicates the selection after itself", pads.length === 4 && pads.filter((c) => c.start === 3 * 960 + BAR).length === 2, pads);
await shot("2-duplicated");

// 7. Delete removes the (new) selection; Ctrl+Z brings it back; Ctrl+Shift+Z deletes again.
await page.keyboard.press("Delete");
await page.waitForTimeout(150);
const afterDel = (await doc()).clips.filter((c) => c.pads).length;
await page.keyboard.press("Control+KeyZ");
await page.waitForTimeout(150);
const afterUndo = (await doc()).clips.filter((c) => c.pads).length;
await page.keyboard.press("Control+Shift+KeyZ");
await page.waitForTimeout(150);
const afterRedo = (await doc()).clips.filter((c) => c.pads).length;
check("Delete / Ctrl+Z / Ctrl+Shift+Z", afterDel === 2 && afterUndo === 4 && afterRedo === 2, { afterDel, afterUndo, afterRedo });

// 8. Space plays the SONG while it has the keys…
await page.keyboard.press("Space");
await page.waitForTimeout(250);
const playing = await page.evaluate(() => window.__studio.clock.playing);
await page.keyboard.press("Space");
await page.waitForTimeout(250);
const stopped = !(await page.evaluate(() => window.__studio.clock.playing));
check("Space plays and stops the song while it has the keyboard", playing && stopped, { playing, stopped });
// …and not once you click outside it (the deck gets Space back).
await page.mouse.click(700, 120);
await page.keyboard.press("Space");
await page.waitForTimeout(250);
const notSong = !(await page.evaluate(() => window.__studio.clock.playing));
check("clicking outside gives the keyboard back (Space no longer plays the song)", notSong, notSong);

// 9. THE HIT GRID: double-click the pad clip → its grid; click step 2 → a hit there; again → gone;
//    ×2 → the loop doubles with its hits copied; Esc closes it.
b = await boxOf(padId);
await page.mouse.dblclick(b.x + b.width / 2, b.y + b.height / 2);
await page.waitForTimeout(200);
const rows = await page.locator(".hit-row").count();
const hits = () => page.evaluate((id) => window.__studio.patterns.find((p) => p.id === id).notes.map((n) => n.tick), padId);
await page.locator(".hit-row").first().locator(".hit-cell").nth(1).click();
await page.waitForTimeout(100);
const added = await hits();
await page.locator(".hit-row").first().locator(".hit-cell").nth(1).click();
await page.waitForTimeout(100);
const removed = await hits();
check("hit grid opens on double-click; a step click adds a hit, another removes it", rows === 1 && added.includes(240) && !removed.includes(240), { rows, added, removed });
await page.locator(".hit-bar button:has-text('×2')").click();
await page.waitForTimeout(100);
const loop = await page.evaluate((id) => window.__studio.patterns.find((p) => p.id === id).loopTicks, padId);
const doubled = await hits();
if (SHOTS) await page.screenshot({ path: `${SHOTS}/3-grid.png`, clip: { x: 0, y: 330, width: 1400, height: 570 } });
await page.keyboard.press("Escape");
await page.waitForTimeout(100);
const closed = (await page.locator(".hit-grid").count()) === 0;
check("×2 doubles the loop with its hits; Esc closes the grid", loop === 2 * BAR && doubled.length === 8 && closed, { loop, doubled, closed });
await shot("3-final");

const S = (f, a) => page.evaluate(f, a);
// 10. THE LOOP BRACE: drag on the ruler from bar 2 to bar 4 → the brace, looping; the playhead then
//     wraps inside it; ⟳ turns it off; Ctrl+L loops the selection.
const ruler = await page.locator(".song-ruler").boundingBox();
const rx = (tick) => ruler.x + headW + (tick / BAR) * ppb;
await dragBy(rx(BAR) + 2, ruler.y + 9, rx(3 * BAR) - rx(BAR), 0);
const brace = await S(() => window.__studio.loop);
await page.locator(".song-play").click();
await page.waitForTimeout(6500); // 3+ bars: past the brace's end
const pos = await S(() => window.__studio.positionTick);
await page.locator(".song-play").click();
check("a drag on the ruler sets the loop brace; the playhead wraps inside it", brace?.on && brace.start === BAR && brace.end === 3 * BAR && pos >= BAR && pos < 3 * BAR, { brace, pos });
await page.locator(".song-loop").click();
const off = await S(() => window.__studio.loop.on);
await page.locator(`[data-id="${padId}"]`).click();
await page.keyboard.press("Control+KeyL");
const sel = await S((id) => {
  const p = window.__studio.patterns.find((x) => x.id === id);
  return { loop: window.__studio.loop, start: p.startTick, end: p.startTick + p.lengthTicks };
}, padId);
check("⟳ turns the loop off; Ctrl+L loops the selection (to the bar)", off === false && sel.loop.on && sel.loop.start === Math.floor(sel.start / BAR) * BAR && sel.loop.end === Math.ceil(sel.end / BAR) * BAR, { off, sel });

// 11. AUTOMATION: "A" on track 1 shows its envelope; two clicks draw two points; a hand on the fader
//     overrides it (↺ appears); ↺ re-enables it.
await page.locator(".song-lane").first().locator(".song-ms[title^='AUTOMATION']").click(); // A → Av (volume)
const lane1b = await page.locator(".song-lane").first().boundingBox();
await page.mouse.click(lane1b.x + headW + 0.02 * ppb, lane1b.y + 6); // bar 1, near the top
await page.mouse.click(lane1b.x + headW + 2 * ppb, lane1b.y + lane1b.height - 8); // bar 3, near the bottom
const env = await S(() => window.__studio.lanes[0].autoGain);
const fader = page.locator(".song-lane").first().locator(".song-vol");
await fader.fill("0.5");
const overridden = await S(() => window.__studio.lanes[0].autoOff);
const reBtn = await page.locator(".song-ms.reenable").count();
await page.locator(".song-ms.reenable").first().click();
const back = await S(() => window.__studio.lanes[0].autoOff);
check(
  "automation: drawn points ride the lane; a hand on the fader overrides; ↺ re-enables",
  env?.length === 2 && env[0][1] > 1.2 && env[1][1] < 0.2 && env[1][0] === 2 * BAR && overridden === true && reBtn === 1 && back === false,
  { env, overridden, reBtn, back },
);

const ok = checks.every(Boolean);
console.log(ok ? `PASS — ${checks.length} gestures on the real panel did what Ableton's would` : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
