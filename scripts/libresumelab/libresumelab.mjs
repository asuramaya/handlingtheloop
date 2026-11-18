#!/usr/bin/env node
// LIBRESUMELAB — does the library come back where you left it, driven from a fake DDJ-FLX4?
//
// Operator, 2026-11-18, on board-only library navigation: "does not resume where i left, position
// and side need work." This drives the real app with the FLX4's own bytes (browse encoder CC 0xB6
// 0x40, selector note 0x96 0x41, LOAD A 0x96 0x46) through a stubbed Web MIDI port and, after each
// close/reopen, reads back what "where you left it" means: which side the cursor is on (tracks /
// sources), which source is showing, which row the cursor is on, the scroll, and whether that row
// is on screen.
//
// Usage: node scripts/libresumelab/libresumelab.mjs [--url http://localhost:5291/] [--phone | --size WxH] [--long [--tracks N]] [--debug]
// --long: 3000-track Collection + 1500-track Community, cursor far down, LOAD A/B, SHIFT+LOAD, a new tab.
// Works against `vite` (dev) and `vite preview` (the production build): /api/audio and /api/community are stubbed.

import { chromium } from "playwright-core";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

function findChrome() {
  const c = resolve(homedir(), ".cache/ms-playwright");
  if (existsSync(c))
    for (const d of readdirSync(c).filter((x) => x.startsWith("chromium")).sort().reverse())
      for (const r of ["chrome-linux64/chrome", "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/chrome"]) {
        const p = resolve(c, d, r);
        if (existsSync(p)) return p;
      }
  for (const p of ["/usr/bin/google-chrome-stable", "/usr/bin/chromium"]) if (existsSync(p)) return p;
  return null;
}
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : d; };
const URL_ = arg("url", "http://localhost:5291/");
const PHONE = process.argv.includes("--phone");
// A desktop size, e.g. --size 1000x800, where a docked library is narrow enough (< 640px) for the
// sources to be a drawer over the list, as on a phone.
const [W, H] = arg("size", "1600x900").split("x").map(Number);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 300 distinct tracks (distinct titles AND artists, so version-collapsing groups none of them) and
// one playlist of 60, so there is a second source to leave and come back to.
// --long: a real-sized Collection (default 3000, --tracks N) with the cursor far down, for the
// operator's 2026-11-18 report "LOAD a track, then reopen — this breaks when the list is long and
// songs are far away".
const LONG = process.argv.includes("--long");
const N = Number(arg("tracks", LONG ? "3000" : "300"));
const ids = Array.from({ length: N }, (_, i) => `t${String(i).padStart(10, "0")}`);
const collection = ids.map((id, i) => ({ videoId: id, title: `Song ${i}`, artist: `Artist ${i}`, duration: 200, thumbnail: null, views: null, addedAt: 1 }));
const playlists = [{ id: "pl1", name: "Sixty", trackKeys: ids.slice(100, 160).map((v) => `yt:${v}`), createdAt: 1 }];

const INIT = ({ collection, playlists }) => {
  // Seed once per browser CONTEXT (a localStorage flag), so a reload AND a new tab both see what the
  // run left behind, the way a returning visitor does.
  if (!localStorage.getItem("lab:seeded")) {
    localStorage.clear();
    localStorage.setItem("lab:seeded", "1");
    localStorage.setItem("htl.library.v1", JSON.stringify({ collection, playlists }));
    localStorage.setItem("htl.settings.v1", JSON.stringify({ midiEnabled: true }));
    localStorage.setItem("htl:libView", JSON.stringify({ view: "collection", search: false, sync: false }));
    localStorage.setItem("htl:wizardSeen", "1");
  }
  const input = { name: "DDJ-FLX4", id: "in", state: "connected", onmidimessage: null };
  const access = { inputs: new Map([["in", input]]), outputs: new Map(), onstatechange: null };
  navigator.requestMIDIAccess = async () => access;
  const q = navigator.permissions.query.bind(navigator.permissions);
  navigator.permissions.query = (d) => (d && d.name === "midi" ? Promise.resolve({ state: "granted" }) : q(d));
  window.__flx = (...bytes) => input.onmidimessage && input.onmidimessage({ data: new Uint8Array(bytes), timeStamp: performance.now() });
  window.__flxReady = () => typeof input.onmidimessage === "function"; // the app's MidiEngine has the port
};

const PROBE = `(() => {
  const panel = document.querySelector('.lib-panel');
  if (!panel) return { open: false };
  const main = panel.querySelector('.lib-main');
  const cur = panel.querySelector('tr.tt-cursor');
  const side = panel.querySelector('.lib-sidebar.source-nav') ? 'sources' : 'tracks';
  let visible = null, row = null, rowY = null;
  if (cur) {
    const m = cur.textContent.match(/(?:Song|Comm) (?:\\d+|new)/);
    row = m ? m[0] : cur.textContent.trim().slice(0, 30);
    const sc = cur.closest('.lib-main, .tt-scroll') || main;
    const r = cur.getBoundingClientRect(), b = sc.getBoundingClientRect();
    // On screen means below everything pinned over the rows (column headings, pinned head) and
    // above the scroller's bottom edge.
    const th = sc.querySelector('thead')?.getBoundingClientRect();
    const top = Math.max(b.top, th ? th.bottom : b.top);
    visible = r.top >= top - 1 && r.bottom <= b.bottom + 1;
    rowY = Math.round(r.top - b.top); // where on screen the cursor row sits
    if (!visible) var why = { row: [Math.round(r.top), Math.round(r.bottom)], view: [Math.round(top), Math.round(b.bottom)] };
  }
  return { open: true, side, source: panel.querySelector('.lib-head-name')?.textContent.trim(), row, visible, rowY,
    scrollTop: Math.round(main?.scrollTop ?? -1), sidebar: !!panel.querySelector('.lib-sidebar'), ...(typeof why === 'object' ? { why } : {}) };
})()`;

const exe = findChrome();
if (!exe) { console.error("libresumelab: no Chromium found."); process.exit(2); }
const browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
const ctx = await browser.newContext(PHONE
  ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }
  : { viewport: { width: W, height: H } });
await ctx.addInitScript(INIT, { collection, playlists });
// A LOAD has to actually land for SHIFT + LOAD to have a track to jump to (App records a deck's
// track only once its audio decodes), and plain `vite` has no audio backend. Every /api/audio
// answers with the same 8 s click track.
const wav = (() => {
  const sr = 22050, n = sr * 8, b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24);
  b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) { const t = i % (sr / 2); b.writeInt16LE(t < 200 ? Math.round(12000 * Math.sin(t / 3)) : 0, 44 + i * 2); }
  return b;
})();
await ctx.route("**/api/audio?*", (r) => r.fulfill({ status: 200, contentType: "audio/wav", body: wav }));
// Community, prod-sized (~1500). The Library refetches it 8 s after every deck load; from the second
// fetch on, newly cached tracks sit at the top (one more each time), so the rows shift under the cursor.
let communityFetches = 0;
await ctx.route("**/api/community?*", (r) => {
  const pool = Array.from({ length: 1500 }, (_, i) => ({ videoId: `c${String(i).padStart(10, "0")}`, title: `Comm ${i}`, artist: `Crew ${i}`, duration: 180, thumbnail: null, views: null }));
  const fresh = communityFetches++; // each refetch has one more newly cached track on top
  for (let k = 0; k < fresh; k++) pool.unshift({ videoId: `f${String(k).padStart(10, "0")}`, title: `Fresh ${k}`, artist: `New ${k}`, duration: 180, thumbnail: null, views: null });
  return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ tracks: pool }) });
});
let page = await ctx.newPage();
page.on("pageerror", (e) => console.log("pageerror:", e.message, process.argv.includes("--debug") ? e.stack : ""));
await page.goto(URL_);
await page.waitForFunction(() => window.__flxReady?.());
await sleep(2000);

const flx = (...b) => page.evaluate((b) => window.__flx(...b), b);
const spin = async (n) => { for (let i = 0; i < Math.abs(n); i++) { await flx(0xb6, 0x40, n > 0 ? 0x01 : 0x7f); await sleep(15); } await sleep(200); };
const press = async () => { await flx(0x96, 0x41, 0x7f); await sleep(80); await flx(0x96, 0x41, 0x00); await sleep(300); };
const hold = async () => { await flx(0x96, 0x41, 0x7f); await sleep(900); await flx(0x96, 0x41, 0x00); await sleep(300); };
const loadA = async () => { await flx(0x96, 0x46, 0x7f); await sleep(60); await flx(0x96, 0x46, 0x00); await sleep(600); };
const probe = () => page.evaluate(PROBE);
const chin = async () => { await page.click(".chin-library"); await sleep(500); };

let fails = 0;
const step = async (label, expect) => {
  const p = await probe();
  const bad = Object.entries(expect).filter(([k, v]) => p[k] !== v);
  if (bad.length) fails++;
  console.log(`${bad.length ? "FAIL" : " ok "}  ${label.padEnd(44)} ${JSON.stringify(p)}${bad.length ? `  wanted ${JSON.stringify(Object.fromEntries(bad))}` : ""}`);
  return p;
};

console.log(`\nlibresumelab — ${PHONE ? "phone 390x844" : `desktop ${W}x${H}`}${LONG ? `, long library (${N})` : ""}\n`);
const reload = async () => { await page.reload(); await page.waitForFunction(() => window.__flxReady?.()); await sleep(2000); };
// One encoder message can carry up to 63 detents (two's-complement relative, 0x3F = +63).
const fling = async (n) => { let left = n; while (left !== 0) { const d = Math.max(-63, Math.min(63, left)); await flx(0xb6, 0x40, d > 0 ? d : 0x80 + d); left -= d; await sleep(40); } await sleep(300); };
if (LONG) {
  await press();
  await step("press: opens on tracks", { open: true, side: "tracks", source: "Collection" });
  await spin(1); // the first detent lands the cursor on row 0 (whatever its size), then step from there
  await fling(1500);
  const far = await step("fling 1500 rows: cursor on Song 1500", { row: "Song 1500", visible: true });
  await hold();
  if (process.argv.includes("--debug")) {
    // Sample the scroller every frame across the reopen, to see who moves it.
    await page.evaluate(() => {
      window.__trace = [];
      let n = 0;
      const tick = () => {
        const m = document.querySelector(".lib-panel .lib-main");
        const c = document.querySelector("tr.tt-cursor");
        const sp = document.querySelector(".lib-main tr.tt-spacer td");
        if (m) window.__trace.push([Math.round(m.scrollTop), Math.round(m.scrollHeight), c ? Math.round(c.getBoundingClientRect().top) : null, sp ? sp.style.height : null]);
        if (n++ < 40) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  }
  await press();
  if (process.argv.includes("--debug")) console.log(JSON.stringify(await page.evaluate(() => window.__trace)));
  await step("reopen (no LOAD): Song 1500, same scroll", { open: true, row: "Song 1500", visible: true, scrollTop: far.scrollTop });
  await loadA();
  await step("LOAD A: still Song 1500, on screen", { row: "Song 1500", visible: true, scrollTop: far.scrollTop });
  await hold();
  await sleep(1500); // the deck's track changes (analysis, community refresh)
  await press();
  await step("reopen after LOAD A: Song 1500, same scroll", { open: true, side: "tracks", row: "Song 1500", visible: true, scrollTop: far.scrollTop });
  await fling(700);
  const far2 = await step("fling 700: Song 2200", { row: "Song 2200", visible: true });
  await flx(0x96, 0x47, 0x7f); await sleep(60); await flx(0x96, 0x47, 0x00); await sleep(600);
  await step("LOAD B: still Song 2200", { row: "Song 2200", visible: true });
  await hold();
  await sleep(3000);
  await press();
  await step("reopen after LOAD B: Song 2200, same scroll", { open: true, row: "Song 2200", visible: true, scrollTop: far2.scrollTop });
  await fling(-2000);
  const near = await step("fling back 2000: Song 200", { row: "Song 200", visible: true });
  await hold();
  if (process.argv.includes("--debug")) await page.evaluate(() => {
    window.__trace = []; let n = 0;
    const tick = () => { const m = document.querySelector(".lib-panel .lib-main"); const c = document.querySelector("tr.tt-cursor"); const th = document.querySelector(".lib-main thead");
      if (m) window.__trace.push([Math.round(m.scrollTop), c ? Math.round(c.getBoundingClientRect().top) : null, th ? Math.round(th.getBoundingClientRect().bottom) : null, getComputedStyle(document.querySelector(".lib-panel")).transform]);
      if (n++ < 40) requestAnimationFrame(tick); };
    requestAnimationFrame(tick); });
  await press();
  if (process.argv.includes("--debug")) console.log(JSON.stringify(await page.evaluate(() => window.__trace)));
  await step("reopen: Song 200, same scroll", { open: true, row: "Song 200", visible: true, scrollTop: near.scrollTop });
  await hold();
  await reload();
  await press();
  await step("reload: reopens on Song 200", { open: true, side: "tracks", source: "Collection", row: "Song 200", visible: true, scrollTop: near.scrollTop });

  // SHIFT + LOAD: jump to the deck's track. Deck A holds Song 1500, deck B Song 2200.
  await flx(0x96, 0x58, 0x7f); await sleep(60); await flx(0x96, 0x58, 0x00); await sleep(600); // hardware-shifted LOAD A
  await step("SHIFT+LOAD A (0x58), library open: Song 1500", { open: true, side: "tracks", source: "Collection", row: "Song 1500", visible: true });
  await hold();
  await step("hold: closes", { open: false });
  await flx(0x90, 0x3f, 0x7f); await sleep(40); // deck A SHIFT held
  await flx(0x96, 0x47, 0x7f); await sleep(60); await flx(0x96, 0x47, 0x00);
  await flx(0x90, 0x3f, 0x00); await sleep(800);
  await step("SHIFT held + LOAD B, library closed: opens on Song 2200", { open: true, side: "tracks", source: "Collection", row: "Song 2200", visible: true });
  await press(); await spin(1); await spin(1); await press(); // sources -> Community -> Sixty, back to tracks
  await step("in playlist Sixty (100-159)", { side: "tracks", source: "Sixty" });
  await flx(0x96, 0x58, 0x7f); await sleep(60); await flx(0x96, 0x58, 0x00); await sleep(800);
  await step("SHIFT+LOAD A from Sixty: switches to Collection, Song 1500", { open: true, side: "tracks", source: "Collection", row: "Song 1500", visible: true });
  await press();
  await step("sources side before leaving", { side: "sources" });
  await hold();

  // A NEW TAB (a new visit, empty sessionStorage), not a reload: side, source and row come back.
  await page.close();
  page = await ctx.newPage();
  await page.goto(URL_);
  await page.waitForFunction(() => window.__flxReady?.());
  await sleep(2000);
  await press();
  await step("new tab: reopens on SOURCES, Collection", { open: true, side: "sources", source: "Collection" });
  await press();
  await step("new tab: tracks, cursor on Song 1500", { side: "tracks", row: "Song 1500", visible: true });

  // Community (1500), cursor 1000 rows down, LOAD A, and the pool refetched underneath (a new track
  // on top) while the library is closed.
  await press(); await spin(1); await press(); // sources: Collection -> Community, back to tracks
  await step("Community", { side: "tracks", source: "Community" });
  await spin(1); await fling(1000);
  const cm = await step("fling 1000 rows down Community", { visible: true }); // the pool may already carry the new track on top
  await loadA();
  await hold();
  await sleep(9500); // the pool's refresh after a deck load (8 s), now with one more track on top
  await press();
  await step(`reopen after LOAD + pool refresh: ${cm.row}`, { open: true, source: "Community", row: cm.row, visible: true, rowY: cm.rowY });
  await fling(-500);
  await flx(0x96, 0x58, 0x7f); await sleep(60); await flx(0x96, 0x58, 0x00); await sleep(800);
  await step(`SHIFT+LOAD A in Community: back on ${cm.row}`, { open: true, source: "Community", row: cm.row, visible: true });
  console.log(`\n${fails ? `${fails} FAIL` : "all ok"}`);
  await browser.close();
  process.exit(fails ? 1 : 0);
}
await press();
await step("press: opens on tracks", { open: true, side: "tracks" });
await spin(40);
const a = await step("spin 40: cursor on Song 39", { row: "Song 39", visible: true });
await hold();
await step("hold: closes", { open: false });
if (process.argv.includes("--debug")) await page.evaluate(() => {
  window.__trace = []; let n = 0;
  const tick = () => { const m = document.querySelector(".lib-panel .lib-main"); const c = document.querySelector("tr.tt-cursor");
    if (m) window.__trace.push([Math.round(m.scrollTop), m.clientHeight, c ? Math.round(c.getBoundingClientRect().bottom - m.getBoundingClientRect().bottom) : null, document.querySelector(".lib-head-tools")?.childElementCount]);
    if (n++ < 30) requestAnimationFrame(tick); };
  requestAnimationFrame(tick); });
await press();
if (process.argv.includes("--debug")) console.log(JSON.stringify(await page.evaluate(() => window.__trace)), JSON.stringify(a));
// On a phone the sources are a drawer over the list: reopened on the tracks, it must be shut.
const drawerShut = PHONE ? { sidebar: false } : {};
await step("press: reopens on tracks, Song 39", { open: true, side: "tracks", row: "Song 39", visible: true, scrollTop: a.scrollTop, ...drawerShut });
await press();
await step("press: flips to sources", { side: "sources", source: "Collection" });
await hold();
await step("hold: closes", { open: false });
await press();
await step("press: reopens on SOURCES", { open: true, side: "sources", source: "Collection" });
await spin(1); await spin(1); await spin(1); // Collection -> Community -> Sixty
await step("spin source -> Sixty", { side: "sources", source: "Sixty" });
await press();
await step("press: back to tracks in Sixty", { side: "tracks", source: "Sixty" });
await spin(25);
const b = await step("spin 25 in Sixty", { row: "Song 124", visible: true });
await hold();
await press();
await step("reopen: Sixty, Song 124, tracks", { open: true, side: "tracks", source: "Sixty", row: "Song 124", visible: true, scrollTop: b.scrollTop, ...drawerShut });
await loadA();
await step("LOAD A: library state unchanged", { side: "tracks", source: "Sixty", row: "Song 124" });
await hold();
await press();
await step("reopen after LOAD: Sixty, Song 124", { open: true, side: "tracks", source: "Sixty", row: "Song 124", visible: true, ...drawerShut });
await press(); await spin(-1); await spin(-1);
await step("sources: spun back to Collection", { side: "sources", source: "Collection" });
await press();
await step("sources back to Collection: Song 39 kept", { side: "tracks", source: "Collection", row: "Song 39", visible: true });
await chin();
await step("chin: closes", { open: false });
await chin();
await step("chin: reopens Collection, Song 39", { open: true, side: "tracks", source: "Collection", row: "Song 39", visible: true });
if (process.argv.includes("--debug")) {
  const dbg = () => page.evaluate(() => { const m = document.querySelector('.lib-main'); const c = document.querySelector('tr.tt-cursor'); const mr = m.getBoundingClientRect(); const cr = c.getBoundingClientRect(); const th = m.querySelector('thead')?.getBoundingClientRect(); return { st: m.scrollTop, mTop: mr.top, mBot: mr.bottom, cTop: cr.top, cBot: cr.bottom, h: cr.height, thead: th && [th.top, th.bottom] }; });
  for (let i = 0; i < 3; i++) { console.log(JSON.stringify(await dbg())); await spin(1); }
  console.log(JSON.stringify(await dbg()));
} else await spin(3);
await step("spin 3 -> Song 42", { row: "Song 42", visible: true });
// The library changes underneath while it is closed (and the page reloads): the cursor's track is
// removed -> the row that followed it; the list is reversed -> the same track, wherever it now is.
const editLib = (fn) => page.evaluate((src) => {
  const k = "htl.library.v1"; const d = JSON.parse(localStorage.getItem(k));
  d.collection = new Function("c", `return (${src})(c)`)(d.collection);
  localStorage.setItem(k, JSON.stringify(d));
}, fn.toString());
await hold();
await step("hold: closes on Song 42", { open: false });
await editLib((c) => c.filter((t) => t.title !== "Song 42"));
await reload();
await press();
await step("Song 42 removed + reload: cursor on Song 43", { open: true, side: "tracks", source: "Collection", row: "Song 43", visible: true });
await hold();
await editLib((c) => c.slice().reverse());
await reload();
await press();
await step("list reversed + reload: still Song 43, on screen", { open: true, side: "tracks", source: "Collection", row: "Song 43", visible: true });
await press();
await step("press: sources", { side: "sources" });
await hold();
await reload();
await press();
await step("reload: reopens on SOURCES (session)", { open: true, side: "sources", source: "Collection" });
console.log(`\n${fails ? `${fails} FAIL` : "all ok"}`);
await browser.close();
process.exit(fails ? 1 : 0);
