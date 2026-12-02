// LAYOUT SHOTS — the desktop at common sizes, with the song panel (and its hit grid) open, so overlap
// is visible. node scripts/clocklab/layoutshots.mjs DIR [--url URL]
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
const DIR = process.argv[2];
const BASE = process.argv.includes("--url") ? process.argv[process.argv.indexOf("--url") + 1] : "http://127.0.0.1:5199";
const browser = await chromium.launch({ executablePath: findChromium() });
for (const [w, h] of [[1920, 1080], [1440, 900], [1280, 720]]) {
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  await page.route("**/api/library", (route) => route.fulfill({ json: { sounds: [] } }));
  await page.goto(`${BASE}/`);
  await page.waitForTimeout(3000);
  await page.screenshot({ path: `${DIR}/${w}-0-board.png` });
  await page.locator("button:has-text('Song')").first().click();
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const el = document.querySelector(".song-panel");
    const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
    let f = el[key];
    while (f && !f.memoizedProps?.engine) f = f.return;
    const st = f.memoizedProps.engine.studio;
    st.loadPad(0, { name: "kick", source: { videoId: "k", start: 1, end: 1.2 }, srcBpm: 120 });
    const a = st.addLane("Drums");
    st.placeRegion(a, 0, { videoId: "v", start: 0, end: 2 }, 120, 4);
    const b = st.addLane("Beat");
    window.__clip = st.insertPadClip(b, 0, 3840 * 2);
  });
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${DIR}/${w}-1-song.png` });
  await page.locator(".song-pads").first().dblclick();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${DIR}/${w}-2-hitgrid.png` });
  await page.close();
}
await browser.close();
console.log("ok");
