#!/usr/bin/env node
// RESTORELAB — a phone refresh with cached audio + stems, under the failure modes iOS can produce,
// measured against the running app (operator, 2026-11-18: refresh with cached stems "yes, but buggy,
// still catching edge cases where it fails to resume or silently fails").
//
// WebKit is the honest target and is not runnable on this machine (the Playwright WPE build is
// missing system libraries), so this drives Chromium with an iPhone user agent and an init script
// that imposes the iOS behaviours on it:
//   • the AudioContext starts suspended and resume() is REFUSED without transient user activation
//     (iOS autoplay policy — headless Chromium would otherwise resume from anywhere);
//   • optionally, addModule() never settles until the page has had a gesture (the unverified iOS
//     hypothesis this whole obligation hinged on);
//   • optionally, the first indexedDB.open("htl") never answers (a WebKit bug class);
//   • optionally, the cached track bytes are garbage (a corrupt / partial entry) and the network is off.
// It seeds IndexedDB with a generated track + a 4-stem set saved "by this phone", writes a session
// snapshot with deck A playing, reloads, and reports what the deck, the stems, the audio context, the
// worklet nodes, the on-screen notices and the flight recorder say — before and after one tap.
//
// Usage: node scripts/phonelab/restorelab.mjs [--url http://localhost:5199/] [--only clean,hang,...]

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
  return null;
}
const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > -1 ? process.argv[i + 1] : d;
};
const URL_ = arg("url", "http://localhost:5199/");
const ONLY = arg("only", "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const VID = "restorelab01";
const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

// Runs in the page before the app. `M` is the scenario's mode flags.
const EMULATE = (M) => {
  const L = (window.__lab = { refused: 0, nodes: {}, ctx: null, M });
  const R = window.AudioContext;
  const resume = R.prototype.resume;
  R.prototype.resume = function () {
    if (!navigator.userActivation?.isActive) {
      L.refused++;
      return Promise.resolve();
    }
    return resume.call(this);
  };
  window.AudioContext = class extends R {
    constructor(o) {
      super(o);
      L.ctx = this;
      R.prototype.suspend.call(this);
    }
  };
  const W = window.AudioWorkletNode;
  window.AudioWorkletNode = class extends W {
    constructor(ctx, name, o) {
      super(ctx, name, o);
      L.nodes[name] = (L.nodes[name] || 0) + 1;
    }
  };
  if (M.hangAddModule) {
    const add = AudioWorklet.prototype.addModule;
    AudioWorklet.prototype.addModule = function (u, o) {
      if (!navigator.userActivation?.hasBeenActive) return new Promise(() => {});
      return add.call(this, u, o);
    };
  }
  if (M.idbHang) {
    const open = IDBFactory.prototype.open;
    let first = true;
    IDBFactory.prototype.open = function (name, v) {
      if (name === "htl" && first) {
        first = false;
        L.idbHung = true;
        return {}; // a request that never fires success, error or upgradeneeded
      }
      return open.call(this, name, v);
    };
  }
};

// Runs in the page: a WAV of `sec` seconds, a tone plus a click every half second.
const SEED = async ({ VID, garbage, stems }) => {
  const wav = (sec, f) => {
    const sr = 44100, n = sec * sr, b = new ArrayBuffer(44 + n * 4), v = new DataView(b);
    const s = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    s(0, "RIFF"); v.setUint32(4, 36 + n * 4, true); s(8, "WAVEfmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
    v.setUint16(22, 2, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
    s(36, "data"); v.setUint32(40, n * 4, true);
    for (let i = 0; i < n; i++) {
      const click = i % (sr / 2) < 400 ? 0.6 : 0;
      const x = Math.round((0.25 * Math.sin((2 * Math.PI * f * i) / sr) + click) * 20000);
      v.setInt16(44 + i * 4, x, true);
      v.setInt16(46 + i * 4, x, true);
    }
    return b;
  };
  const db = await new Promise((res, rej) => {
    const r = indexedDB.open("htl", 3);
    r.onupgradeneeded = () => ["audio", "stems", "lyrics"].forEach((n) => r.result.objectStoreNames.contains(n) || r.result.createObjectStore(n));
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const put = (store, val, key) =>
    new Promise((res) => {
      const tx = db.transaction(store, "readwrite");
      tx.objectStore(store).put(val, key);
      tx.oncomplete = res;
    });
  const bytes = garbage ? new Uint8Array(4096).map((_, i) => (i * 37) & 255).buffer : wav(30, 220);
  await put("audio", { bytes, contentType: "audio/wav", savedAt: Date.now() }, VID);
  if (stems) await put("stems", { blobs: [110, 220, 330, 440].map((f) => wav(30, f)), savedAt: Date.now() }, `${VID}:htdemucs`);
  db.close();
};

// Node side: the same kind of WAV, for the audio endpoint to serve once "back online".
function labWav(sec, f) {
  const sr = 44100, n = sec * sr, b = Buffer.alloc(44 + n * 4);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 4, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
  b.writeUInt16LE(2, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) {
    const x = Math.round(Math.sin((2 * Math.PI * f * i) / sr) * 8000);
    b.writeInt16LE(x, 44 + i * 4);
    b.writeInt16LE(x, 46 + i * 4);
  }
  return b;
}

const PROBE = () => {
  const L = window.__lab;
  const p = window.__htlProbe?.();
  const ring = (window.__htlRing?.() ?? []).filter((e) => /^(restore|load|audio\.gate|worklet|stems\.|idb|page\.|ctx-state)/.test(e.ch));
  return {
    ctx: L.ctx?.state,
    refused: L.refused,
    nodes: L.nodes,
    A: p ? { vid: p.A.vid, playing: p.A.playing, stems: p.A.stems, mix: p.A.mix, dur: +p.A.dur.toFixed(1) } : null,
    notices: [...document.querySelectorAll(".restore-notice")].map((n) => n.querySelector(".crash-prompt-title")?.textContent),
    laneStatus: [...document.querySelectorAll(".lane-status")].map((n) => n.textContent),
    ring: ring.map((e) => {
      const { t, ch, ...rest } = e;
      return `${String(t).padStart(6)} ${ch} ${JSON.stringify(rest)}`;
    }),
  };
};

const SCENARIOS = [
  { key: "clean", desc: "cached track + this phone's saved stems, autoplay-locked context", M: {}, seed: { stems: true } },
  { key: "hang", desc: "as clean, and addModule() never settles before a gesture", M: { hangAddModule: true }, seed: { stems: true } },
  { key: "idb", desc: "as clean, and the first IndexedDB open never answers (then Retry)", M: { idbHang: true }, seed: { stems: true }, retry: true },
  { key: "corrupt", desc: "the cached track is garbage and the network is off (then back online)", M: {}, seed: { garbage: true }, offline: true },
  { key: "interrupt", desc: "clean restore, tapped, then the context drops out (iOS interruption)", M: {}, seed: { stems: true }, interrupt: true },
];

const exe = findChrome();
if (!exe) throw new Error("no chromium in ~/.cache/ms-playwright");
const browser = await chromium.launch({ executablePath: exe, args: ["--autoplay-policy=user-gesture-required"] });
const show = (label, r) => {
  console.log(`  ${label}: ctx=${r.ctx} refusedResumes=${r.refused} nodes=${JSON.stringify(r.nodes)}`);
  console.log(`    deck A: ${JSON.stringify(r.A)}`);
  console.log(`    notices: ${JSON.stringify(r.notices)}  lane: ${JSON.stringify(r.laneStatus)}`);
};
for (const sc of SCENARIOS) {
  if (ONLY && !ONLY.split(",").includes(sc.key)) continue;
  console.log(`\n== ${sc.key}: ${sc.desc}`);
  const ctx = await browser.newContext({ userAgent: IPHONE_UA, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
  const page = await ctx.newPage();
  // 1. first boot: let the app write its own (empty) session snapshot, then seed and patch it.
  await page.goto(URL_, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => localStorage.getItem("htl.session.v1"), null, { timeout: 60000 });
  await page.evaluate(SEED, { VID, ...sc.seed });
  await page.evaluate(({ VID }) => {
    const k = "htl.session.v1";
    const s = JSON.parse(localStorage.getItem(k));
    Object.assign(s.decks.A, { videoId: VID, name: "Restore lab", artist: "lab", duration: 30, position: 5, playing: true, hasStems: true, stemsNeural: true });
    localStorage.setItem(k, JSON.stringify(s));
    const sk = "htl.settings.v1";
    const st = JSON.parse(localStorage.getItem(sk) || "{}");
    st.mobileStems = true; // Settings ▸ Stems ▸ use shared stems (how this phone got its stems)
    localStorage.setItem(sk, JSON.stringify(st));
  }, { VID });
  // 2. the refresh, under the scenario's iOS behaviours.
  await page.addInitScript(EMULATE, sc.M);
  // "Offline" for the track only (the page itself must still load): the audio endpoint fails the way a
  // dead network does. "Back online" serves the lab track from it.
  let online = !sc.offline;
  let wav = null;
  await page.route("**/api/audio?*", (route) => {
    if (!online) return route.abort("internetdisconnected");
    if (!wav) return route.fulfill({ status: 404, body: "no lab track" });
    return route.fulfill({ status: 200, contentType: "audio/wav", body: wav });
  });
  await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
  await sleep(9000);
  const before = await page.evaluate(PROBE);
  show("before any tap (9 s)", before);
  // 3. one tap on an empty bit of the page — the gesture a user makes.
  await page.touchscreen.tap(195, 420);
  await sleep(4000);
  let after = await page.evaluate(PROBE);
  show("after one tap (4 s)", after);
  if (sc.retry) {
    await page.click(".restore-notice .crash-prompt-accept").catch(() => console.log("  (no Retry button)"));
    await sleep(4000);
    after = await page.evaluate(PROBE);
    show("after Retry (4 s)", after);
  }
  if (sc.interrupt) {
    // Suspended from a timer, not from the evaluate itself: Playwright evaluates WITH a user gesture,
    // which would let the app's own non-gesture resume() through. The timer fires after Chromium's
    // 5 s transient activation has lapsed, as an iOS interruption would.
    await page.evaluate(() => setTimeout(() => window.__lab.ctx.suspend(), 6000));
    await sleep(9000);
    const dropped = await page.evaluate(PROBE);
    show("context dropped out (3 s)", dropped);
    await page.touchscreen.tap(195, 420);
    await sleep(2000);
    after = await page.evaluate(PROBE);
    show("after a second tap (2 s)", after);
  }
  if (sc.offline) {
    wav = labWav(20, 330);
    online = true;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await sleep(5000);
    after = await page.evaluate(PROBE);
    show("back online (5 s)", after);
  }
  console.log("  ring:");
  for (const l of after.ring) console.log(`    ${l}`);
  await ctx.close();
}
await browser.close();
