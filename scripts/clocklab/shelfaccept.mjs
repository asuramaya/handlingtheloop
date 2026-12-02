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
    { key: "A:bars:1", deck: "A", label: "Deck A", name: "1 bar from here", source: { videoId: "trk", start: 12, end: 14.4 }, srcBpm: 100 },
    { key: "pad:9:trk:20:20.6", deck: "A", label: "A2", name: "snare", source: { videoId: "trk", start: 20, end: 20.6 }, srcBpm: 100 },
  ];
  e.shelf = () => window.__items;
  // The deck's pads (engine.padBank): A2 holds the snare; the grid's gestures are recorded here.
  window.__padLog = [];
  e.padSource = (i) => (i === 9 ? { source: { videoId: "trk", start: 20, end: 20.6 }, srcBpm: 100 } : null);
  e.padBank = {
    list: () => Array.from({ length: 8 }, (_, s) => ({ i: 8 + s, deck: "A", label: `A${s + 1}`, name: s === 1 ? "snare" : "", filled: s === 1, canGrab: true, sec: s === 1 ? 0.6 : 0 })),
    grab: (i) => window.__padLog.push(["grab", i]),
    clear: (i) => window.__padLog.push(["clear", i]),
    play: (i) => window.__padLog.push(["play", i]),
  };
});
await page.waitForTimeout(400);

// 1. The empty song points at the shelf.
const empty = await page.locator(".song-empty").textContent();
check("an empty song explains nothing — just + Track (operator: self-explanatory, no text)", empty.trim() === "+ Track", empty);
check("the shelf shows the deck's grab and its 8 pads (A2: the snare)", (await page.locator(".shelf-deck .shelf-card[data-src]").count()) === 1 && (await page.locator(".shelf-pad").count()) === 8 && /snare/.test(await page.locator('.shelf-pad[data-pad="9"]').textContent()), await page.locator(".shelf-pad").allTextContents());
check("“Keep” is always there, listening, before anything is played", (await page.locator(".shelf-listen").count()) === 1, await page.locator(".shelf-listen").count());
await shot("1-empty");

// 2. CLICK the deck card: a new track, a 4-bar loop at bar 1, and the song's tempo from the deck.
await page.locator('.shelf-card[data-src="shelf:A:bars:1"]').click();
await page.waitForTimeout(300);
let d = await page.evaluate(() => ({ lanes: window.__studio.lanes.map((l) => l.name), blocks: window.__studio.blocks.map((b) => ({ lane: b.lane, start: b.startTick, len: b.lengthTicks, loop: b.loopTicks, src: b.source.start })), bpm: window.__studio.bpm }));
check("click: a new track with a 4-bar loop of the deck at bar 1", d.lanes.length === 1 && d.blocks.length === 1 && d.blocks[0].start === 0 && d.blocks[0].len === 4 * BAR && d.blocks[0].loop === BAR, d);
check("…and the first sound sets the song's tempo to the deck's", d.bpm === 100, d.bpm);
await page.locator(".song-play").click();
await page.waitForTimeout(600);
await page.locator(".song-play").click();
await page.waitForTimeout(200);
// A click STACKS: with the 4-bar loop selected, the pad goes under it — bar 1, 4 bars — on a track
// named by the sound (found making a beat: clicks landed at the playhead's bar, off the loop).
await page.evaluate(() => {
  const b = window.__studio.blocks[0];
  return b.id;
});
await page.locator(".song-lane .song-block, .song-lane [data-id]").first().click();
await page.waitForTimeout(150);
await page.locator('.shelf-card[data-src="shelf:A:bars:1"]').click();
await page.waitForTimeout(300);
const stacked = await page.evaluate(() => {
  const s = window.__studio;
  const b = s.blocks.filter((x) => x.source.start === 12)[1];
  return b && { start: b.startTick, len: b.lengthTicks, lane: s.lanes.find((l) => l.id === b.lane)?.name, tracks: s.lanes.length };
});
check("click with a clip selected: the sound STACKS under it (bar 1, its 4 bars), on a track named by the sound", !!stacked && stacked.start === 0 && stacked.len === 4 * BAR && stacked.lane === "Deck A" && stacked.tracks === 2, stacked);
await shot("2-clicked");

// 3. DRAG the pad onto track 1 at bar 5.
const ppb = await page.evaluate(() => {
  const s = [...document.querySelectorAll(".song-ruler span")].filter((x) => !x.classList.contains("song-ruler-pad"));
  return { x0: s[0].getBoundingClientRect().left, w: s[1].getBoundingClientRect().left - s[0].getBoundingClientRect().left };
});
const laneBox = await page.locator(".song-lane").first().boundingBox();
await page.locator('.shelf-pad[data-pad="9"]').dragTo(page.locator(".song-lane").first(), { targetPosition: { x: ppb.x0 - laneBox.x + 4.5 * ppb.w, y: laneBox.height / 2 } });
await page.waitForTimeout(300);
d = await page.evaluate(() => window.__studio.blocks.map((b) => ({ lane: b.lane, start: b.startTick, len: b.lengthTicks, loop: b.loopTicks, src: b.source.start })));
const pad = d.find((b) => b.src === 20 && b.start === 4 * BAR);
check("drag a pad onto a track: it lands on the bar under the pointer, looping", !!pad && pad.start === 4 * BAR && pad.loop === 960 && pad.len === BAR, d);
// THE PADS: tap an empty one = grab the deck's loop; tap a full one = play; Shift-tap = clear.
await page.locator('.shelf-pad[data-pad="8"]').click();
await page.locator('.shelf-pad[data-pad="9"]').click();
await page.locator('.shelf-pad[data-pad="9"]').click({ modifiers: ["Shift"] });
const log = await page.evaluate(() => window.__padLog);
check("the pad grid: tap empty = GRAB, tap full = PLAY, Shift-tap = CLEAR (the deck's SMP pads)", JSON.stringify(log) === JSON.stringify([["grab", 8], ["play", 9], ["clear", 9]]), log);
// THE LIBRARY: right-click a full pad ▸ Save to library — its reference goes to the account.
await page.locator('.shelf-pad[data-pad="9"]').click({ button: "right" });
await page.locator(".song-menu-row:has-text('Save to library')").click();
await page.waitForTimeout(300);
check("right-click a pad ▸ Save to library: the account keeps its REFERENCE (track, seconds), named", posted.length === 1 && posted[0].name === "snare" && posted[0].source.start === 20 && posted[0].source.end === 20.6, posted);
check("the library is on the shelf: the kick, by name", /kick/.test((await page.locator(".shelf-card[data-src='shelf:lib:k1']").textContent().catch(() => "")) ?? ""), null);
await page.locator(".shelf-card[data-src='shelf:lib:k1']").click();
await page.waitForTimeout(300);
const libClip = await page.evaluate(() => window.__studio.blocks.find((b) => b.source.start === 3));
check("click a library sound: it goes in like any sound (its own track, stacked)", !!libClip, libClip);
check("no first-steps strip (it was text explaining the panel)", (await page.locator("[data-testid=first-steps]").count()) === 0, null);

// 4. DRAG into a SESSION slot.
await page.locator("button:has-text('Session')").first().click();
await page.waitForTimeout(300);
await page.locator('.shelf-card[data-src="shelf:A:bars:1"]').dragTo(page.locator(".sess-slot").nth(2));
await page.waitForTimeout(300);
const slots = await page.evaluate(() => window.__studio.sessionClips.map((c) => ({ slot: c.slot, src: c.source?.start, loop: c.loopTicks })));
check("drag a deck card into a session slot: a clip there, looping its bar", slots.some((c) => c.src === 12 && c.loop === BAR), slots);
await shot("3-session");
await page.locator("button:has-text('Arr')").first().click();
await page.waitForTimeout(200);

// 5. Nothing loaded: the shelf explains where sound comes from.
await page.evaluate(() => (window.__items = []));
await page.waitForTimeout(600);
const start = await page.locator(".shelf-start").textContent().catch(() => "");
check("nothing loaded: the shelf says so, in three words", /No decks loaded/.test(start), start);

// 6. ♫ hides and shows it.
await page.locator(".song-shelf-btn").click();
await page.waitForTimeout(150);
const hidden = (await page.locator(".song-shelf").count()) === 0;
await page.locator(".song-shelf-btn").click();
await page.waitForTimeout(150);
check("♫ hides and shows the shelf", hidden && (await page.locator(".song-shelf").count()) === 1, hidden);

const ok = checks.every(Boolean);
console.log(ok ? `PASS — the sounds shelf (${checks.length} checks)` : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
