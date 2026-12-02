// SESSION ACCEPTANCE — the real app, the SESSION view, real gestures; the song checked after each.
// Ableton's clip launcher (studio/session.ts): clips into slots from the timeline (⇥), Tab to the
// Session view, ▶ launches a clip (on the next bar), a scene's ▶ launches a row, the clip's Launch box
// sets a follow action that then runs on its own, Back to Arrangement, and ARRANGEMENT RECORD writing
// what was launched onto the timeline.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/sessionaccept.mjs [--shots DIR]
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

const browser = await chromium.launch({ executablePath: findChromium(), args: ["--autoplay-policy=no-user-gesture-required"] });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.goto(`${BASE}/`);
await page.waitForTimeout(3500);
await page.evaluate(() => {
  localStorage.setItem("htl:songView", "arr");
  localStorage.setItem("htl:songZoom", "72");
});
await page.locator("button:has-text('Song')").first().click();
await page.waitForTimeout(400);
await page.locator(".song-add").first().click();
await page.locator(".song-add").first().click();
// Three pad clips on track 1 (bars 1–3) and one on track 2, built through the panel's engine (dev:
// React props); every gesture below is the real UI.
await page.evaluate(() => {
  const el = document.querySelector(".song-panel");
  const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  let f = el[key];
  while (f && !f.memoizedProps?.engine) f = f.return;
  const s = (window.__studio = f.memoizedProps.engine.studio);
  const kit = { 9: { source: { videoId: "x", start: 1, end: 1.2 }, srcBpm: 120 } };
  const [l1, l2] = s.lanes;
  const mk = (lane, at, name, n) => s.placeClip({ lengthTicks: 3840, loopTicks: 3840, notes: Array.from({ length: n }, (_, i) => ({ pad: 9, tick: i * 960, velocity: 100 })), kit, name }, { lane, startTick: at });
  mk(l1.id, 0, "Verse", 4);
  mk(l1.id, 3840, "Hook", 2);
  mk(l1.id, 7680, "Break", 1);
  mk(l2.id, 0, "Drums", 4);
});
await page.waitForTimeout(200);
const checks = [];
const check = (name, ok, got) => {
  checks.push(ok);
  console.log(`${ok ? "✓" : "✗"} ${name}${ok ? "" : `  — got ${JSON.stringify(got)}`}`);
};
const shot = async (n) => SHOTS && page.screenshot({ path: `${SHOTS}/${n}.png`, clip: { x: 0, y: 330, width: 1400, height: 570 } });
const S = (f) => page.evaluate(f);

// 1. Select all on the timeline (click in, Ctrl+A) and send them to the SESSION with ⇥.
await page.locator(".song-lane").first().click({ position: { x: 600, y: 10 } });
await page.keyboard.press("Control+KeyA");
await page.locator(".song-block").first().click({ button: "right" }); // the clip's menu (all stay selected)
await page.locator(".song-menu-row:has-text('To Session')").click();
await page.waitForTimeout(150);
const slots = await S(() => window.__studio.sessionClips.map((c) => [c.name, c.slot]).sort());
check("⇥ puts a copy of each clip in its track's next free slot", JSON.stringify(slots) === JSON.stringify([["Break", 2], ["Drums", 0], ["Hook", 1], ["Verse", 0]]), slots);

// 2. Tab → the Session view.
await page.keyboard.press("Tab");
await page.waitForTimeout(150);
check("Tab switches to the Session view", (await page.locator(".sess-grid").count()) === 1, await page.locator(".sess-grid").count());

// 3. ▶ on "Verse": the song starts with it; track 1 is now the launcher's.
const launchOf = (name) => page.locator(`.sess-slot.sess-clip:has(.sess-name:has-text('${name}')) .sess-launch`);
await launchOf("Verse").click();
await page.waitForTimeout(400);
let st = await S(() => window.__studio.lanes.map((l) => window.__studio.trackState(l.id)));
const verseId = await S(() => window.__studio.sessionClips.find((c) => c.name === "Verse").id);
check("▶ launches the clip (and starts the song)", st[0].playing === verseId && (await S(() => window.__studio.clock.playing)), st);

// 4. ▶ on "Hook" mid-bar: it is QUEUED (blinking) until the next bar line, then plays.
await page.waitForTimeout(300);
await launchOf("Hook").click();
await page.waitForTimeout(60);
const queued = await page.locator(".sess-slot.sess-clip.queued").count();
await page.waitForTimeout(2200);
st = await S(() => window.__studio.lanes.map((l) => window.__studio.trackState(l.id)));
const hookId = await S(() => window.__studio.sessionClips.find((c) => c.name === "Hook").id);
check("a launch waits (blinking) for the bar line, then plays", queued === 1 && st[0].playing === hookId, { queued, st });
await shot("1-session");

// 5. The Launch box: give "Hook" a follow action (Next after 1 loop) → it moves on to "Break" by itself.
await page.locator(".sess-slot.sess-clip:has(.sess-name:has-text('Hook'))").click({ position: { x: 80, y: 10 } });
await page.locator(".sess-insp label:has-text('Follow') select").first().selectOption("next");
await page.waitForTimeout(2300);
st = await S(() => window.__studio.lanes.map((l) => window.__studio.trackState(l.id)));
const breakId = await S(() => window.__studio.sessionClips.find((c) => c.name === "Break").id);
check("a follow action set in the Launch box moves to the next clip on its own", st[0].playing === breakId, st);

// 6. Scene 1's ▶: Verse + Drums on the next bar.
await page.locator(".sess-scene:has-text('▶ 1')").click();
await page.waitForTimeout(2300);
st = await S(() => window.__studio.lanes.map((l) => window.__studio.trackState(l.id)));
const drumsId = await S(() => window.__studio.sessionClips.find((c) => c.name === "Drums").id);
check("a scene launches its whole row", st[0].playing === verseId && st[1].playing === drumsId, st);

// 7. Back to Arrangement lights up, and puts both tracks back on their timelines.
const lit = await page.locator(".song-back.on").count();
await page.locator(".song-back").click();
await page.waitForTimeout(300);
st = await S(() => window.__studio.lanes.map((l) => window.__studio.trackState(l.id)));
check("Back to Arrangement (lit while overridden) returns every track", lit === 1 && st.every((x) => x.arrangement), { lit, st });

// 8. ARRANGEMENT RECORD: ● (session view), launch Drums, wait, ● again → it is on the timeline.
const before = await S(() => window.__studio.patterns.length);
await page.locator(".song-rec").click();
await page.waitForTimeout(100);
await launchOf("Drums").click();
await page.waitForTimeout(4300);
await page.locator(".song-rec").click();
await page.waitForTimeout(200);
const added = await S(() => window.__studio.patterns.filter((p) => p.name === "Drums").map((p) => [p.startTick, p.lengthTicks]));
check("ARRANGEMENT RECORD writes what was launched onto the timeline", (await S(() => window.__studio.patterns.length)) === before + 1 && added.some(([, len]) => len >= 3840), added);
await page.keyboard.press("Tab");
await page.waitForTimeout(200);
await shot("2-recorded");

const ok = checks.every(Boolean);
console.log(ok ? `PASS — ${checks.length} launcher gestures on the real panel did what Ableton's do` : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
