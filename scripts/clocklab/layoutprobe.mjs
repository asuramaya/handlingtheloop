// LAYOUT PROBE — boxes of the board's regions with a bottom dock open, and every pair that OVERLAPS.
// node scripts/clocklab/layoutprobe.mjs [W H] [--url URL] [--song] [--edit]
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
const W = Number(process.argv[2]) || 1920;
const H = Number(process.argv[3]) || 1080;
const BASE = process.argv.includes("--url") ? process.argv[process.argv.indexOf("--url") + 1] : "http://127.0.0.1:5199";
const browser = await chromium.launch({ executablePath: findChromium() });
const page = await browser.newPage({ viewport: { width: W, height: H } });
await page.route("**/api/library", (route) => route.fulfill({ json: { sounds: [] } }));
await page.goto(`${BASE}/`);
await page.waitForTimeout(3000);
if (process.argv.includes("--lib-bottom")) {
  // Dock the Library at the bottom (its saved setting), reload, open it.
  await page.evaluate(() => {
    for (const k of Object.keys(localStorage))
      if (/settings/i.test(k) && localStorage.getItem(k)?.startsWith("{")) {
        const v = JSON.parse(localStorage.getItem(k));
        const o = v.value && typeof v.value === "object" ? v.value : v;
        o.libraryDock = "bottom";
        localStorage.setItem(k, JSON.stringify(v));
      }
  });
  await page.reload();
  await page.waitForTimeout(3000);
  await page.locator("button:has-text('Library')").first().click();
  await page.waitForTimeout(500);
}
if (process.argv.includes("--song")) {
  await page.locator("button:has-text('Song')").first().click();
  await page.waitForTimeout(500);
}
const out = await page.evaluate(() => {
  const sel = [".chin", ".lanes-flank", ".lane", ".lane-info", ".decks-third", ".decks-row", ".bank", ".mix-row", ".modal-backdrop.dock-bottom", ".workspace", ".stage"];
  const boxes = [];
  for (const s of sel)
    document.querySelectorAll(s).forEach((el, i) => {
      const r = el.getBoundingClientRect();
      if (r.width && r.height) boxes.push({ s: `${s}#${i}`, top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), pos: getComputedStyle(el).position });
    });
  return boxes;
});
const kids = await page.evaluate(() => [...document.querySelectorAll(".lanes, .lane:first-child > *, .lane:first-child > * > *")].map((el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return `${el.tagName.toLowerCase()}.${[...el.classList].join(".")}  h ${Math.round(r.height)}  minH ${cs.minHeight}  flex ${cs.flex}  overflow ${cs.overflow}`; }));
if (process.argv.includes("--kids")) console.log(kids.join("\n"));
if (process.argv.includes("--rows"))
  console.log(
    (
      await page.evaluate(() =>
        [...document.querySelectorAll(".bank .bank-main")][0]
          ? [...document.querySelectorAll(".bank")[0].querySelectorAll(".bank-main > *")].map((el) => {
              const r = el.getBoundingClientRect();
              return `${el.tagName.toLowerCase()}.${[...el.classList].join(".")}  y ${Math.round(r.top)} h ${Math.round(r.height)} w ${Math.round(r.width)}  ${getComputedStyle(el).display}`;
            })
          : [],
      )
    ).join("\n"),
  );
for (const b of out) console.log(`${b.s.padEnd(34)} y ${b.top}–${b.bottom}  x ${b.left}–${b.right}  ${b.pos}`);
await browser.close();
