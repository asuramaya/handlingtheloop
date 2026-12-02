// SOUNDS SHELF ACCEPTANCE — the real app, real gestures on the SONG panel's shelf
// (components/SoundShelf.tsx; operator 2026-12-01: "not sure where to begin arranging"). The shelf's
// material comes through engine.shelf — the hook the sampler fills from the loaded decks and cut pads —
// here given two items, so the panel's own drag/drop/click paths are what is under test:
//   - an empty song says where to start (no "Arm it ●");
//   - CLICK a deck card: a new track with a 4-bar loop of it at bar 1, and the song takes its tempo;
//   - DRAG a pad card onto a track at bar 5: it lands there, on the bar, looping;
//   - DRAG onto "+ Track"-space below the tracks… (the empty-song drop zone) makes a track;
//   - DRAG into a SESSION slot: the clip is in that slot;
//   - nothing loaded: the shelf explains where sound comes from;
//   - ♫ hides and shows the shelf.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/shelfaccept.mjs [--shots DIR]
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
// The account's SOUND LIBRARY (server/library.ts), answered here: one kick in it; POSTs recorded.
const posted = [];
await page.route("**/api/library", async (route) => {
  if (route.request().method() === "POST") {
    posted.push(JSON.parse(route.request().postData() || "{}"));
    return route.fulfill({ json: { sound: { id: "k2", ...posted[posted.length - 1], tags: [], createdAt: 2 } } });
  }
  return route.fulfill({ json: { sounds: [{ id: "k1", name: "kick", source: { videoId: "trk", start: 3, end: 3.3, stems: ["drums"] }, srcBpm: 100, tags: ["kick"], createdAt: 1 }] } });
});
await page.goto(`${BASE}/`);
await page.waitForTimeout(3500);
await page.evaluate(() => {
  localStorage.setItem("htl:songZoom", "120");
  localStorage.removeItem("htl:songShelf");
});
await page.locator("button:has-text('Song')").first().click();
await page.waitForTimeout(400);
const checks = [];
const check = (name, ok, got) => {
  checks.push(ok);
  console.log(`${ok ? "✓" : "✗"} ${name}${ok ? "" : `  — got ${JSON.stringify(got)}`}`);
};
const shot = async (n) => SHOTS && page.screenshot({ path: `${SHOTS}/${n}.png`, clip: { x: 0, y: 330, width: 1400, height: 570 } });
// The engine, and the shelf's material: deck A as "1 bar from here" (a 100 BPM track) and one cut pad.
await page.evaluate(() => {
  const el = document.querySelector(".song-panel");
  const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  let f = el[key];
  while (f && !f.memoizedProps?.engine) f = f.return;
  const e = (window.__engine = f.memoizedProps.engine);
  window.__studio = e.studio;
  window.__items = [
    { key: "A:bars:1", deck: "A", label: "Deck A", name: "1 bar", source: { videoId: "trk", start: 12, end: 14.4 }, srcBpm: 100 },
  ];
  e.shelf = () => window.__items;
  // THE KIT (song data): A2 holds the snare; a press is recorded here.
  window.__padLog = [];
  e.kitPress = (i) => window.__padLog.push(["play", i]);
  e.studio.loadPad(1, { name: "snare", source: { videoId: "trk", start: 20, end: 20.6 }, srcBpm: 100 });
});
await page.waitForTimeout(400);

// 1. The empty song; the shelf is the KIT and the SOUNDS — nothing else (operator, 2026-12-01: the
//    Played/Keep capture and the deck cards made no sense; samples come off the decks onto pads).
const empty = await page.locator(".song-empty").textContent();
check("an empty song explains nothing — just + Track (operator: self-explanatory, no text)", empty.trim() === "+ Track", empty);
check("the shelf is the KIT (bank A's 16 pads, A2 the snare, banks A–H) and the SOUNDS", (await page.locator(".kit-pad").count()) === 16 && (await page.locator(".kit-banks button").count()) === 8 && /snare/.test(await page.locator('.kit-pad[data-kit="1"]').textContent()) && (await page.locator(".song-shelf h5:has-text('Sounds')").count()) === 1, await page.locator(".kit-pad").allTextContents());
check("no Played/Keep, no deck cards, no stem chips, no Session tab", (await page.locator(".shelf-listen, .shelf-deck, .shelf-stem, .song-views").count()) === 0, null);
check("the toolbar has RECORD (●) and a METRONOME", (await page.locator("[data-rec]").count()) === 1 && (await page.locator("[data-metro]").count()) === 1, null);
await shot("1-empty");

// 2. CLICK a library sound on an empty song: its own track, a 4-bar loop at bar 1, the song's tempo from it.
await page.locator(".shelf-card[data-src='shelf:lib:k1']").click();
await page.waitForTimeout(300);
let d = await page.evaluate(() => ({ lanes: window.__studio.lanes.map((l) => l.name), blocks: window.__studio.blocks.map((b) => ({ start: b.startTick, len: b.lengthTicks, src: b.source.start })), bpm: window.__studio.bpm }));
check("click a library sound: a new track, looping at bar 1, and the first sound sets the song's tempo", d.lanes.length === 1 && d.blocks.length === 1 && d.blocks[0].start === 0 && d.blocks[0].src === 3 && d.bpm === 100, d);

// 3. DRAG a kit pad onto track 1 at bar 5.
const ppb = await page.evaluate(() => {
  const s = [...document.querySelectorAll(".song-ruler span")].filter((x) => !x.classList.contains("song-ruler-pad"));
  return { x0: s[0].getBoundingClientRect().left, w: s[1].getBoundingClientRect().left - s[0].getBoundingClientRect().left };
});
const laneBox = await page.locator(".song-lane").first().boundingBox();
await page.locator('.kit-pad[data-kit="1"]').dragTo(page.locator(".song-lane").first(), { targetPosition: { x: ppb.x0 - laneBox.x + 4.5 * ppb.w, y: laneBox.height / 2 } });
await page.waitForTimeout(300);
d = await page.evaluate(() => window.__studio.blocks.map((b) => ({ start: b.startTick, len: b.lengthTicks, loop: b.loopTicks, src: b.source.start })));
const pad = d.find((b) => b.src === 20 && b.start === 4 * BAR);
check("drag a kit pad onto a track: it lands on the bar under the pointer, looping", !!pad && pad.loop === 960 && pad.len === BAR, d);

// THE LIBRARY: right-click a full pad ▸ Save to library — its reference goes to the account.
await page.locator('.kit-pad[data-kit="1"]').click({ button: "right" });
await page.locator(".song-menu-row:has-text('Save to library')").click();
await page.waitForTimeout(300);
check("right-click a kit pad ▸ Save to library: the account keeps its REFERENCE (track, seconds), named", posted.length === 1 && posted[0].name === "snare" && posted[0].source.start === 20 && posted[0].source.end === 20.6, posted);
// THE KIT'S GESTURES: tap an empty pad = GRAB the deck; tap a full one = PLAY; Shift-tap = CLEAR.
await page.locator('.kit-pad[data-kit="0"]').click();
await page.locator('.kit-pad[data-kit="1"]').click();
await page.waitForTimeout(150);
let kit = await page.evaluate(() => Object.fromEntries(Object.entries(window.__studio.kit).map(([i, p]) => [i, [p.name, p.source.start]])));
const plays = await page.evaluate(() => window.__padLog);
await page.locator('.kit-pad[data-kit="1"]').click({ modifiers: ["Shift"] });
await page.waitForTimeout(150);
const cleared = await page.evaluate(() => !window.__studio.kit[1]);
check("the kit: tap empty = GRAB the deck (named '1 bar'), tap full = PLAY, Shift-tap = CLEAR", kit[0]?.[0] === "1 bar" && kit[0]?.[1] === 12 && JSON.stringify(plays) === JSON.stringify([["play", 1]]) && cleared, { kit, plays, cleared });
await page.locator(".shelf-card[data-src='shelf:lib:k1']").dragTo(page.locator('.kit-pad[data-kit="2"]'));
await page.waitForTimeout(200);
kit = await page.evaluate(() => window.__studio.kit[2] && [window.__studio.kit[2].name, window.__studio.kit[2].source.start]);
check("drop a library sound onto a pad: the pad holds it (the library feeds the kit)", JSON.stringify(kit) === JSON.stringify(["kick", 3]), kit);

// 4. SCROLL-ZOOM: the wheel over the ruler zooms the timeline (and only the timeline), around the pointer.
const z0 = await page.evaluate(() => Number(localStorage.getItem("htl:songZoom")));
const ruler = await page.locator(".song-ruler").boundingBox();
await page.mouse.move(ruler.x + 400, ruler.y + 5);
await page.mouse.wheel(0, -300);
await page.waitForTimeout(250);
const z1 = await page.evaluate(() => Number(localStorage.getItem("htl:songZoom")));
check("the wheel over the ruler zooms IN the timeline", z1 > z0 * 1.2, { z0, z1 });

// 5. ♫ hides and shows the shelf; the METRONOME toggles (this device's).
await page.locator(".song-shelf-btn").click();
await page.waitForTimeout(150);
const hidden = (await page.locator(".song-shelf").count()) === 0;
await page.locator(".song-shelf-btn").click();
await page.waitForTimeout(150);
check("♫ hides and shows the shelf", hidden && (await page.locator(".song-shelf").count()) === 1, hidden);
await page.locator("[data-metro]").click();
const metro = await page.evaluate(() => [window.__engine.metronomeOn, localStorage.getItem("htl:metronome")]);
check("the metronome button turns it on (remembered on this device)", metro[0] === true && metro[1] === "1", metro);

const ok = checks.every(Boolean);
console.log(ok ? `PASS — the sounds shelf (${checks.length} checks)` : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
