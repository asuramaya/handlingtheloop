// SAMPLE EDITOR ACCEPTANCE — the real app (operator, 2026-12-02: "nuanced, powerful sample controls, that
// i can tap into whether sequenced or dropped raw into the playlist … take inspiration from ableton").
//   - a KIT PAD ▸ Edit sample: transpose, reverse, fades, tempo free, mode — each a song edit; a drag
//     is one undo;
//   - an AUDIO CLIP opens the same editor (double-click): gain, and its START dragged;
//   - the editor's SPLIT drags; Ctrl+wheel zooms the HIT GRID;
//   - the timeline's right-click is short: no Chop rows, no "Play from here".
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/sampleaccept.mjs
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
const browser = await chromium.launch({ executablePath: findChromium() });
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.route("**/api/library", (route) => route.fulfill({ json: { sounds: [] } }));
await page.goto(`${BASE}/`);
await page.waitForTimeout(3000);
const checks = [];
const check = (name, ok, got) => {
  checks.push(ok);
  console.log(`${ok ? "✓" : "✗"} ${name}${ok ? "" : `  — got ${JSON.stringify(got)}`}`);
};
const setRange = (sel, v) =>
  page.evaluate(
    ([sel, v]) => {
      const el = document.querySelector(sel);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, String(v));
      el.dispatchEvent(new Event("input", { bubbles: true }));
    },
    [sel, v],
  );

await page.locator("button:has-text('Song')").first().click();
await page.waitForTimeout(400);
await page.evaluate(() => {
  const el = document.querySelector(".song-panel");
  const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  let f = el[key];
  while (f && !f.memoizedProps?.engine) f = f.return;
  const e = (window.__engine = f.memoizedProps.engine);
  window.__studio = e.studio;
  e.studio.loadPad(0, { name: "kick", source: { videoId: "trkK", start: 3, end: 3.4 }, srcBpm: 120 });
});
await page.waitForTimeout(200);

// 1. KIT PAD ▸ Edit sample
await page.locator('.kit-pad[data-kit="0"]').click({ button: "right" });
await page.locator(".song-menu-row:has-text('Edit sample')").click();
await page.waitForTimeout(200);
check("right-click a kit pad ▸ Edit sample: the sample editor opens", (await page.locator("[data-sample-editor]").count()) === 1, null);
for (const v of [1, 3, 5]) await setRange("[data-ctl=st]", v);
await page.waitForTimeout(100);
let k = await page.evaluate(() => window.__studio.kit[0]);
check("TRANSPOSE: +5 semitones on the pad (song data)", k.pitch === 5, k.pitch);
await page.evaluate(() => window.__studio.undo());
k = await page.evaluate(() => window.__studio.kit[0]);
check("…the drag was ONE undo (back to 0, not to +3)", !k.pitch, k.pitch);
await page.locator("[data-ctl=rev]").click();
await setRange("[data-ctl=fi]", 20);
await setRange("[data-ctl=fo]", 120);
await page.locator(".samp-seg button:has-text('Free')").click();
await page.locator(".samp-seg button:has-text('Gate')").click();
await page.waitForTimeout(100);
k = await page.evaluate(() => window.__studio.kit[0]);
check("REVERSE, FADE IN 20 ms, FADE OUT 120 ms: the sample's shape (rendered into it)", k.source.rev === true && k.source.fadeIn === 0.02 && k.source.fadeOut === 0.12, k.source);
check("TEMPO free, MODE gate", k.free === true && k.mode === "gate", { free: k.free, mode: k.mode });
await page.locator("[data-sample-editor] .hit-close").click();

// 2. AN AUDIO CLIP: the same editor
await page.evaluate(() => {
  const s = window.__studio;
  window.__clip = s.placeRegion(s.addLane("loop"), 0, { videoId: "trkL", start: 10, end: 12 }, 120, 2);
});
await page.waitForTimeout(200);
await page.locator(".song-block").first().dblclick();
await page.waitForTimeout(200);
check("double-click an audio clip: the SAMPLE editor (not the warp view)", (await page.locator("[data-sample-editor]").count()) === 1, null);
await setRange("[data-ctl=db]", -6);
await page.waitForTimeout(100);
let b = await page.evaluate(() => window.__studio.blocks[0]);
check("GAIN −6 dB on the clip", Math.abs(b.gain - 0.501) < 0.01, b.gain);
const wave = await page.locator(".samp-wave").boundingBox();
const edge = await page.locator(".samp-edge.start").boundingBox();
await page.mouse.move(edge.x + edge.width / 2, edge.y + 10);
await page.mouse.down();
await page.mouse.move(wave.x + 2, edge.y + 10, { steps: 4 }); // drag START out to the window's left
await page.mouse.up();
await page.waitForTimeout(150);
b = await page.evaluate(() => window.__studio.blocks[0]);
check("drag START out: the clip takes more of its track (start < 10 s)", b.source.start < 9.9 && b.source.end === 12, b.source);

// 3. THE SPLIT drags (beside the timeline in this wide panel)
const split = await page.locator(".song-ed-split").boundingBox();
await page.mouse.move(split.x + 3, split.y + 40);
await page.mouse.down();
await page.mouse.move(split.x - 200, split.y + 40, { steps: 4 });
await page.mouse.up();
const w = await page.evaluate(() => document.querySelector(".song-panel").style.getPropertyValue("--song-ed-w"));
check("drag the split: the editor's width follows (and is remembered)", /px$/.test(w) && parseInt(w) > 500, w);
await page.locator("[data-sample-editor] .hit-close").click();

// 4. Ctrl+wheel zooms the HIT GRID
await page.evaluate(() => {
  const s = window.__studio;
  window.__beat = s.insertPadClip(s.addLane("beat"), 0, 3840);
  s.setKitPad(window.__beat, 32, { source: { videoId: "trkK", start: 3, end: 3.4 }, srcBpm: 120 });
});
await page.waitForTimeout(150);
await page.locator(".song-pads").first().dblclick();
await page.waitForTimeout(200);
const c0 = await page.evaluate(() => Number(localStorage.getItem("htl:hitCell") || 20));
const hs = await page.locator(".hit-scroll").boundingBox();
await page.mouse.move(hs.x + 150, hs.y + 20);
await page.keyboard.down("Control");
await page.mouse.wheel(0, -400);
await page.keyboard.up("Control");
await page.waitForTimeout(200);
const c1 = await page.evaluate(() => Number(localStorage.getItem("htl:hitCell") || 20));
check("Ctrl+wheel over the hit grid zooms its steps", c1 > c0, { c0, c1 });
// a row's name opens its sound in the sample editor
await page.locator(".hit-name").first().click();
await page.waitForTimeout(150);
check("click a row's name in a beat: its sound in the sample editor", (await page.locator("[data-sample-editor]").count()) === 1, null);

// 5. The timeline's right-click: short
await page.keyboard.press("Escape");
const ln = await page.locator(".song-lane").last().boundingBox();
const vis = await page.locator(".song-scroll").boundingBox();
await page.mouse.click(Math.min(ln.x + ln.width, vis.x + vis.width) - 40, ln.y + ln.height / 2, { button: "right" });
await page.waitForTimeout(150);
const rows = await page.locator(".song-menu-row").allTextContents();
check("the timeline menu is short — no Chop, no Play from here", rows.length > 0 && !rows.some((r) => /Chop|Play from/.test(r)), rows);

const ok = checks.every(Boolean);
console.log(ok ? `PASS — the sample editor (${checks.length} checks)` : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
