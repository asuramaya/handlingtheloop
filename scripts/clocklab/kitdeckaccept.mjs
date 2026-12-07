// THE DECKS' SMP PADS ARE THE KIT — acceptance on the real app (operator ruling 929a81ea: "Library feeds
// kits, replace the 24 pads"). Deck A's 8 SMP pads are pads 1–8 of the kit bank on show, deck B's 9–16
// (state/kitBank.ts); the kit is song data (studio/arrangement.ts), so:
//   - a sound loaded into the kit (here: straight into the song, as the song panel or the room would)
//     is on the deck pad — any track's sound, whatever the deck holds;
//   - pressing the deck pad sounds THAT kit pad on the deck pad's own voice, through the deck, and the
//     song hears the hit (CAPTURE);
//   - SHIFT + pad clears the KIT pad (an edit — undo brings it back);
//   - the SMP menu's Kit bank flips which 8 the deck plays, and the song panel's kit follows.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/kitdeckaccept.mjs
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

// The engine: found in the board's React hooks (a deck element up to the component that holds it).
await page.evaluate(() => {
  const el = document.querySelector(".bank");
  const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  let e = null;
  for (let f = el[key]; f && !e; f = f.return)
    for (let h = f.memoizedState; h && typeof h === "object" && "next" in h && !e; h = h.next)
      for (const v of [h.memoizedState, h.memoizedState?.current])
        if (v && typeof v === "object" && typeof v.playKitPad === "function") e = v;
  window.__engine = e;
  window.__plays = [];
  const real = e.playKitPad.bind(e);
  e.playKitPad = (i, when, o) => (window.__plays.push([i, o?.voice ?? null, o?.route ?? null]), real(i, when, o));
  // Kit pad 1 (bank A) = a kick, pad 9 = a snare, pad 17 (bank B, pad 1) = a hat: from tracks no deck holds.
  e.studio.loadPad(0, { name: "kick", source: { videoId: "trkK", start: 3, end: 3.3 }, srcBpm: 100 });
  e.studio.loadPad(8, { name: "snare", source: { videoId: "trkS", start: 5, end: 5.4 }, srcBpm: 100 });
  e.studio.loadPad(16, { name: "hat", source: { videoId: "trkH", start: 7, end: 7.1 }, srcBpm: 100 });
});

const deck = (d) => page.locator(`.bank[data-deck="${d}"]`).first();
for (const d of ["A", "B"]) await deck(d).locator(".pad-mode button", { hasText: "SMP" }).click();
await page.waitForTimeout(300);
const padText = async (d, n) => ((await deck(d).locator(`.smp-bank .pad[data-cue="${n}"]`).textContent()) ?? "").trim();
const a1 = await padText("A", 1);
const b1 = await padText("B", 1);
check("deck A's pad 1 is the kit's pad 1 (a kick from a track no deck holds); deck B's pad 1 is kit pad 9", /kick/.test(a1) && /snare/.test(b1), { a1, b1 });

const cap0 = await page.evaluate(() => window.__engine.studio.captured);
await deck("A").locator('.smp-bank .pad[data-cue="1"]').dispatchEvent("pointerdown", { button: 0 });
await deck("A").locator('.smp-bank .pad[data-cue="1"]').dispatchEvent("pointerup");
await page.waitForTimeout(200);
const r = await page.evaluate(() => ({ plays: window.__plays, cap: window.__engine.studio.captured }));
check("press deck A's pad 1: kit pad 1 sounds on the deck pad's voice (8), through deck A", JSON.stringify(r.plays) === JSON.stringify([[0, 8, "A"]]), r.plays);
check("…and the song hears the hit (CAPTURE)", r.cap === cap0 + 1, { before: cap0, after: r.cap });

// SHIFT + pad = clear the KIT pad.
await deck("A").locator("button", { hasText: "SHIFT" }).first().click();
await page.waitForTimeout(100);
await deck("A").locator('.smp-bank .pad[data-cue="1"]').dispatchEvent("pointerdown", { button: 0 });
await deck("A").locator('.smp-bank .pad[data-cue="1"]').dispatchEvent("pointerup");
await deck("A").locator("button", { hasText: "SHIFT" }).first().click();
await page.waitForTimeout(200);
const cleared = await page.evaluate(() => !window.__engine.studio.kit[0]);
check("SHIFT + deck pad clears the KIT pad (song data)", cleared, cleared);
await page.evaluate(() => window.__engine.studio.undo());
await page.waitForTimeout(200);
check("…an edit: undo brings the kick back", /kick/.test(await padText("A", 1)), await padText("A", 1));

// THE KEYS / THE FLX4 (one handler: App HANDLERS.hotcueN in SMP mode) — the on-screen grammar too:
// a full pad PLAYS, SHIFT + pad CLEARS it (operator, 2026-12-01: "shift to remove it using flx midi").
await page.locator("body").click({ position: { x: 5, y: 5 } });
await page.evaluate(() => (window.__plays = []));
await page.keyboard.press("Digit1");
await page.waitForTimeout(150);
const kp = await page.evaluate(() => window.__plays);
check("key 1 (= FLX4 pad 1) in SMP: plays the kit pad", kp.length === 1 && kp[0][0] === 0, kp);
await page.keyboard.down("Shift");
await page.keyboard.press("Digit1");
await page.keyboard.up("Shift");
await page.waitForTimeout(200);
const gone = await page.evaluate(() => !window.__engine.studio.kit[0]);
check("SHIFT + key 1 (= SHIFT + FLX4 pad 1) in SMP: clears it", gone, gone);
await page.evaluate(() => window.__engine.studio.undo());
await page.waitForTimeout(150);

// THE DECK'S SOUND AS DATA (Deck.fxPrint): what a grab carries, printed at bake. A fresh deck shapes
// nothing but what is ON; turn the low band down and the EQ is in the print, with that setting.
const fp = await page.evaluate(() => {
  const d = window.__engine.deck("A");
  const before = d.fxPrint();
  d.setEqLow(-20);
  const after = d.fxPrint();
  d.setEqLow(0);
  return { before: before?.chain.map((x) => x.kind) ?? [], eq: after?.chain.find((x) => x.kind === "eq")?.params };
});
check("a grab carries the deck's effects: a flat EQ is left out, a cut low band is in, with its setting", !fp.before.includes("eq") && !!fp.eq && Object.values(fp.eq).some((v) => Math.abs(v + 20) < 0.01), fp);

// The SMP menu's Kit bank: B → deck A's pad 1 is kit pad 17.
await deck("A").locator(".pad-mode button", { hasText: "SMP" }).click({ button: "right" });
await page.waitForTimeout(200);
await page.locator("[data-kit-banks] button", { hasText: "B" }).click();
await page.keyboard.press("Escape");
await page.waitForTimeout(300);
check("SMP ▸ Kit bank B: deck A's pad 1 is kit pad 17 (the hat)", /hat/.test(await padText("A", 1)), await padText("A", 1));

// THE SAMPLE EDITOR on a deck pad (operator, 2026-12-05: "the sample editor … could be useful within
// the dj setting"): right-click ▸ Edit sample; a transpose drag is a kit edit, and ONE undo.
// (whatever still covers the board — the SMP menu's backdrop — closes first)
for (let n = 0; n < 3; n++) {
  const had = await page.evaluate(() => {
    const el = document.querySelector(".fx-menu-backdrop, .modal-backdrop");
    if (!el) return false;
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    return true;
  });
  if (!had) break;
  await page.waitForTimeout(150);
}
await deck("A").locator('.smp-bank .pad[data-cue="1"]').click({ button: "right" });
await page.waitForTimeout(150);
await page.locator('[role="menuitem"][title="Edit sample"]').click();
await page.waitForTimeout(200);
if (process.argv.includes("--shot")) await page.locator(".smp-edit-pop").screenshot({ path: process.argv[process.argv.indexOf("--shot") + 1] });
check("right-click a deck pad ▸ Edit sample: the editor floats over the board", (await page.locator(".smp-edit-pop [data-sample-editor]").count()) === 1, null);
const before = await page.evaluate(() => window.__engine.studio.kit[16]?.pitch ?? 0);
// A real drag on the TRANSPOSE cell (the board's value cell: up = more), in three moves.
{
  const b = await page.locator("[data-ctl=st] .vcell").boundingBox();
  const x = b.x + b.width / 2, y = b.y + b.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (const dy of [10, 20, 30]) await page.mouse.move(x, y - dy, { steps: 3 });
  await page.mouse.up();
}
await page.locator("[data-ctl=rev]").click();
await page.waitForTimeout(100);
let kh = await page.evaluate(() => window.__engine.studio.kit[16]);
check("a TRANSPOSE drag up and REVERSE land on the kit pad (song data the room gets)", kh.pitch > before && Number.isInteger(kh.pitch) && kh.source.rev === true, { pitch: kh.pitch, rev: kh.source.rev });
await page.evaluate(() => window.__engine.studio.undo());
await page.evaluate(() => window.__engine.studio.undo());
kh = await page.evaluate(() => window.__engine.studio.kit[16]);
check("…the transpose drag was ONE undo (two undos: back where it was)", (kh.pitch ?? 0) === before && !kh.source.rev, { pitch: kh.pitch, rev: kh.source.rev });
await page.keyboard.press("Escape");
await page.waitForTimeout(150);
check("Escape closes it", (await page.locator(".smp-edit-pop").count()) === 0, null);
const songBtn = await page.locator(".chin-song").count();
check("no Song button: the arranger is retired", songBtn === 0, songBtn);

const ok = checks.every(Boolean);
console.log(ok ? `PASS — the decks' pads are the kit (${checks.length} checks)` : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
