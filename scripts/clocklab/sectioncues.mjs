// SECTION CUES on the real app (operator, 2026-12-07: use the sections in the DJ flow). Deck A is
// given a grid with named sections; right-click CUE ▸ § puts them on the EMPTY cue pads (one the DJ
// set stays), and each such pad shows its section's short name.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then:
//   node scripts/clocklab/sectioncues.mjs [--shot <dir>]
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
const SHOT = process.argv.includes("--shot") ? process.argv[process.argv.indexOf("--shot") + 1] : null;

const browser = await chromium.launch({ executablePath: findChromium() });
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

await page.evaluate(() => {
  const el = document.querySelector(".bank");
  const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  let e = null;
  for (let f = el[key]; f && !e; f = f.return)
    for (let h = f.memoizedState; h && typeof h === "object" && "next" in h && !e; h = h.next)
      for (const v of [h.memoizedState, h.memoizedState?.current])
        if (v && typeof v === "object" && typeof v.playKitPad === "function") e = v;
  window.__engine = e;
  const d = e.deck("A");
  d.beatgrid = {
    bpm: 120,
    firstBeat: 0,
    interval: 0.5,
    beatsPerBar: 4,
    phrases: Float32Array.from([0, 16, 48, 80, 112, 144]),
    phraseLabels: ["A", "B", "C", "B", "C", "D"],
    phraseNames: ["Intro", "Verse", "Chorus", "Verse", "Chorus", "Outro"],
  };
  d.applyHotCue(1, 30.5, null); // the DJ's own pad 2
});

const deck = page.locator('.bank[data-deck="A"]').first();
await deck.locator(".pad-mode button", { hasText: "CUE" }).first().click();
await deck.locator(".pad-mode button", { hasText: "CUE" }).first().click({ button: "right" });
await page.waitForTimeout(250);
const list = await page.locator("[data-cue-sections] .cue-sec").allTextContents();
check("right-click CUE: the menu lists the sections by name, with where each starts", list.length === 6 && list[2].startsWith("Chorus") && list[2].includes("0:48"), list);
if (SHOT) await page.locator(".fx-menu, [role=menu]").first().screenshot({ path: `${SHOT}/cuemenu.png` }).catch(() => {});
await page.locator('[role="menuitem"][title^="Cue the sections"]').click();
await page.waitForTimeout(200);
const cues = await page.evaluate(() => window.__engine.deck("A").hotCues.slice(0, 8));
check("§ puts the sections on the EMPTY pads; the DJ's own pad 2 stays", JSON.stringify(cues) === JSON.stringify([16, 30.5, 48, 80, 112, 144, null, null]), cues);
const badges = await deck.locator(".hotcues .pad .pad-sec").allTextContents();
check("each section pad says which section it is", JSON.stringify(badges) === JSON.stringify(["VS", "CH", "VS", "CH", "OUT"]), badges);
if (SHOT) await deck.locator(".hotcues").screenshot({ path: `${SHOT}/cuepads.png` });

const ok = checks.every(Boolean);
console.log(ok ? `PASS — section cues (${checks.length} checks)` : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
