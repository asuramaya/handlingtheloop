// SONG MENUS, KEYS AND PLACEMENT ACCEPTANCE — the real app (operator, 2026-12-01: "lack of right
// clicking and keyboard shortcuts during the song mode"; "it needs to follow the same convention of
// the other menus where it can be configured for left/right/bottom/floating").
//   - right-click a clip: its menu, each row with its key; Duplicate works;
//   - right-click a track's header: Rename opens the name field;
//   - right-click the empty timeline: New beat here → an empty pad clip at that bar, opened;
//   - keys: Ctrl+E splits at the playhead, T adds a track, M mutes the selection's track;
//   - Settings ▸ placement ▸ Song ▸ Left: the song sits in the LEFT dock frame; Center floats and the
//     board behind it still takes clicks.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/songmenuaccept.mjs [--shots DIR]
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
await page.evaluate(() => localStorage.setItem("htl:songZoom", "120"));
await page.locator("button:has-text('Song')").first().click();
await page.waitForTimeout(400);
const checks = [];
const check = (name, ok, got) => {
  checks.push(ok);
  console.log(`${ok ? "✓" : "✗"} ${name}${ok ? "" : `  — got ${JSON.stringify(got)}`}`);
};
const shot = async (n) => SHOTS && page.screenshot({ path: `${SHOTS}/${n}.png` });
await page.evaluate(() => {
  const el = document.querySelector(".song-panel");
  const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  let f = el[key];
  while (f && !f.memoizedProps?.engine) f = f.return;
  const e = (window.__engine = f.memoizedProps.engine);
  window.__studio = e.studio;
  e.shelf = () => [{ key: "A:bars:1", deck: "A", label: "Deck A", name: "1 bar", source: { videoId: "trk", start: 12, end: 14.4 }, srcBpm: 100 }];
});
await page.waitForTimeout(400);
// a 4-bar loop at bar 1, on its own track (the shelf's deck cards are gone; samples come off the decks)
await page.evaluate(() => {
  const s = window.__studio;
  s.setTempo(100);
  s.placeRegion(s.addLane("Deck A"), 0, { videoId: "trk", start: 12, end: 14.4 }, 100, 4);
});
await page.waitForTimeout(300);
const S = (f) => page.evaluate(f);
const blocks = () => S(() => window.__studio.blocks.map((b) => ({ id: b.id, lane: b.lane, start: b.startTick, len: b.lengthTicks })));

// 1. Right-click the clip.
const clip = page.locator(".song-block").first();
await clip.click({ button: "right" });
await page.waitForTimeout(150);
const rows = await page.locator(".song-menu-row").allTextContents();
check("right-click a clip: its menu, each row naming its key", rows.some((r) => /Duplicate.*Ctrl\+D/.test(r)) && rows.some((r) => /Split at playhead.*Ctrl\+E/.test(r)) && rows.some((r) => /Delete.*Del/.test(r)), rows);
await shot("1-clip-menu");
await page.locator(".song-menu-row:has-text('Duplicate')").click();
await page.waitForTimeout(150);
let b = await blocks();
check("Duplicate (from the menu) puts a copy after it", b.length === 2 && b.some((x) => x.start === 4 * BAR), b);

// 2. Right-click a track's header → Rename.
await page.locator(".song-lane-head").first().click({ button: "right", position: { x: 60, y: 40 } });
await page.waitForTimeout(150);
await page.locator(".song-menu-row:has-text('Rename')").click();
await page.waitForTimeout(150);
check("track menu → Rename opens the name field", (await page.locator(".song-lane-head input.song-rename").count()) === 1, null);
await page.keyboard.press("Escape");
await page.waitForTimeout(100);

// 3. Right-click the empty timeline at bar 6 → New beat here.
const ppb = await S(() => {
  const s = [...document.querySelectorAll(".song-ruler span")].filter((x) => !x.classList.contains("song-ruler-pad"));
  return { x0: s[0].getBoundingClientRect().left, w: s[1].getBoundingClientRect().left - s[0].getBoundingClientRect().left };
});
const addBox = await page.locator(".song-addrow").boundingBox(); // the empty space under the tracks
await page.mouse.click(ppb.x0 + 5.5 * ppb.w, addBox.y + addBox.height / 2, { button: "right" });
await page.waitForTimeout(150);
await page.locator(".song-menu-row:has-text('New beat')").click();
await page.waitForTimeout(250);
const beat = await S(() => window.__studio.patterns.map((p) => ({ start: p.startTick, len: p.lengthTicks, notes: p.notes.length })));
check("empty space under the tracks → New beat here: an empty 1-bar pad clip at that bar on a NEW track, opened", beat.length === 1 && beat[0].start === 5 * BAR && beat[0].len === BAR && (await page.locator(".hit-grid").count()) === 1, beat);
await shot("2-new-beat");
await page.keyboard.press("Escape"); // closes the hit grid
await page.waitForTimeout(100);

// 4. Keys: select the first clip, put the playhead at bar 3, Ctrl+E.
await clip.click();
await S(() => window.__studio.seek(2 * 3840));
await page.waitForTimeout(100);
await page.keyboard.press("Control+KeyE");
await page.waitForTimeout(150);
b = await blocks();
check("Ctrl+E splits the selected clip at the playhead", b.filter((x) => x.lane === b[0].lane && x.start < 4 * BAR).length === 2 && b.some((x) => x.start === 2 * BAR && x.len === 2 * BAR), b);
const lanes0 = await S(() => window.__studio.lanes.length);
await page.keyboard.press("t");
await page.waitForTimeout(150);
check("T adds a track", (await S(() => window.__studio.lanes.length)) === lanes0 + 1, null);
await clip.click();
await page.keyboard.press("m");
await page.waitForTimeout(150);
check("M mutes the selection's track", await S(() => window.__studio.lanes[0].mute === true), null);

// 5. Placement: Settings ▸ the Song row ▸ Left, then Center.
const place = async (mode) => {
  await page.evaluate((m) => {
    const raw = localStorage.getItem("htl:settings");
    const s = raw ? JSON.parse(raw) : {};
    const v = s.value ?? s;
    v.songDock = m;
    localStorage.setItem("htl:settings", JSON.stringify(s.value ? { ...s, value: v } : v));
  }, mode);
};
const settingsKey = await S(() => Object.keys(localStorage).filter((k) => /setting/i.test(k)));
await page.locator("button[aria-label='Settings'], .chin-settings, button:has-text('⚙')").first().click();
await page.waitForTimeout(400);
const row = page.locator(".settings-row", { has: page.locator(".settings-label", { hasText: /^▲▼Song$|Song$/ }) });
let found = (await row.count()) > 0;
if (found) {
  await row.first().locator("button:has-text('Left')").click();
  await page.waitForTimeout(200);
  await page.locator("button[aria-label='Settings'], .chin-settings, button:has-text('⚙')").first().click();
  await page.waitForTimeout(300);
}
check("Settings lists a Song placement row (the same as every panel)", found, settingsKey);
const left = await S(() => !!document.querySelector(".modal-backdrop.dock-left.song-dock .song-panel"));
check("Song ▸ Left: the song sits in the LEFT dock frame", left, null);
await shot("3-left");
if (found) {
  await page.locator("button[aria-label='Settings'], .chin-settings, button:has-text('⚙')").first().click();
  await page.waitForTimeout(300);
  await row.first().locator("button:has-text('Center')").click();
  await page.waitForTimeout(200);
  await page.locator("button[aria-label='Settings'], .chin-settings, button:has-text('⚙')").first().click();
  await page.waitForTimeout(300);
}
const floating = await S(() => {
  const back = document.querySelector(".modal-backdrop.dock-center.song-dock");
  if (!back) return null;
  const r = document.querySelector(".song-dock .song-panel").getBoundingClientRect();
  // A point on the board outside the window: what takes a click there?
  const x = r.left > 60 ? 20 : window.innerWidth - 20;
  const hit = document.elementFromPoint(x, window.innerHeight / 2);
  return { pe: getComputedStyle(back).pointerEvents, outside: !!hit && !hit.closest(".song-dock") };
});
check("Song ▸ Center: a FLOATING window — the board outside it still takes clicks", !!floating && floating.pe === "none" && floating.outside, floating);
await shot("4-floating");
// Back to the bottom for the next run.
if (found) {
  await page.locator("button[aria-label='Settings'], .chin-settings, button:has-text('⚙')").first().click();
  await page.waitForTimeout(300);
  await row.first().locator("button:has-text('Bottom')").click();
}

const ok = checks.every(Boolean);
console.log(ok ? `PASS — song menus, keys and placement (${checks.length} checks)` : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
