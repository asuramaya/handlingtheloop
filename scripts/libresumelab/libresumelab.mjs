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
// Usage: node scripts/libresumelab/libresumelab.mjs [--url http://localhost:5291/] [--phone | --size WxH] [--debug]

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
const ids = Array.from({ length: 300 }, (_, i) => `t${String(i).padStart(10, "0")}`);
const collection = ids.map((id, i) => ({ videoId: id, title: `Song ${i}`, artist: `Artist ${i}`, duration: 200, thumbnail: null, views: null, addedAt: 1 }));
const playlists = [{ id: "pl1", name: "Sixty", trackKeys: ids.slice(100, 160).map((v) => `yt:${v}`), createdAt: 1 }];

const INIT = ({ collection, playlists }) => {
  if (!sessionStorage.getItem("lab:seeded")) {
    sessionStorage.setItem("lab:seeded", "1");
    localStorage.clear();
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
  let visible = null, row = null;
  if (cur) {
    const m = cur.textContent.match(/Song \\d+/);
    row = m ? m[0] : cur.textContent.trim().slice(0, 30);
    const sc = cur.closest('.lib-main, .tt-scroll') || main;
    const r = cur.getBoundingClientRect(), b = sc.getBoundingClientRect();
    // On screen means below everything pinned over the rows (column headings, pinned head) and
    // above the scroller's bottom edge.
    const th = sc.querySelector('thead')?.getBoundingClientRect();
    const top = Math.max(b.top, th ? th.bottom : b.top);
    visible = r.top >= top - 1 && r.bottom <= b.bottom + 1;
    if (!visible) var why = { row: [Math.round(r.top), Math.round(r.bottom)], view: [Math.round(top), Math.round(b.bottom)] };
  }
  return { open: true, side, source: panel.querySelector('.lib-head-name')?.textContent.trim(), row, visible,
    scrollTop: Math.round(main?.scrollTop ?? -1), sidebar: !!panel.querySelector('.lib-sidebar'), ...(typeof why === 'object' ? { why } : {}) };
})()`;

const exe = findChrome();
if (!exe) { console.error("libresumelab: no Chromium found."); process.exit(2); }
const browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
const ctx = await browser.newContext(PHONE
  ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }
  : { viewport: { width: W, height: H } });
await ctx.addInitScript(INIT, { collection, playlists });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("pageerror:", e.message));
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

console.log(`\nlibresumelab — ${PHONE ? "phone 390x844" : `desktop ${W}x${H}`}\n`);
await press();
await step("press: opens on tracks", { open: true, side: "tracks" });
await spin(40);
const a = await step("spin 40: cursor on Song 39", { row: "Song 39", visible: true });
await hold();
await step("hold: closes", { open: false });
await press();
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
const reload = async () => { await page.reload(); await page.waitForFunction(() => window.__flxReady?.()); await sleep(2000); };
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
