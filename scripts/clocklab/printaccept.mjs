// FX PRINT ACCEPTANCE — the real effect devices, rendered OFFLINE in real Chromium (AudioEngine.printFx;
// operator, 2026-12-01: "everything gets played back as the raw sample not like i hear it in the
// deck"). A click train goes through a printed chain and the output is measured:
//   - an ECHO adds repeats after the dry hits, into the tail;
//   - a REVERB (a worklet device — the offline context must register its module) leaves a tail;
//   - an EQ with the low band cut takes the energy out of a low tone;
//   - an empty print is the raw audio, untouched.
//
// Needs the dev server: `npx vite --port 5199` in this worktree. Then: node scripts/clocklab/printaccept.mjs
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
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
await page.goto(`${BASE}/`);
await page.waitForTimeout(2500);
const checks = [];
const check = (name, ok, got) => {
  checks.push(ok);
  console.log(`${ok ? "✓" : "✗"} ${name}${ok ? "" : `  — got ${JSON.stringify(got)}`}`);
};

const r = await page.evaluate(async () => {
  const { printFx } = await import("/src/htl/audio/AudioEngine.ts");
  const { DelayFx } = await import("/src/htl/audio/DelayFx.ts");
  const { ReverbFx } = await import("/src/htl/audio/ReverbFx.ts");
  const { Eq3 } = await import("/src/htl/audio/Eq3.ts");
  const sr = 48000;
  const n = sr; // 1 s
  // Default params of each device (what a fresh one reports), so the print is a real one.
  const ac = new AudioContext();
  const defaults = (D) => new D(ac).snapshotParams();
  const clicks = new Float32Array(n);
  for (let t = 0; t < n; t += sr / 4) for (let k = 0; k < 64; k++) clicks[t + k] = 0.8 * (1 - k / 64);
  const tone = new Float32Array(n).map((_, i) => 0.5 * Math.sin((2 * Math.PI * 60 * i) / sr)); // a 60 Hz bass
  const rms = (x, a = 0, b = x.length) => {
    let s = 0;
    for (let i = a; i < b; i++) s += x[i] * x[i];
    return Math.sqrt(s / Math.max(1, b - a));
  };
  const raw = await printFx([clicks, clicks], sr, { chain: [] });
  const echo = await printFx([clicks, clicks], sr, { chain: [{ kind: "delay", params: { ...defaults(DelayFx), mix: 0.6 } }] });
  const verb = await printFx([clicks, clicks], sr, { chain: [{ kind: "reverb", params: { ...defaults(ReverbFx), mix: 0.7 } }] });
  const eqd = defaults(Eq3);
  const lowKey = Object.keys(eqd).find((k) => /^low$|lowDb|low_db|lowGain/i.test(k)) ?? "low";
  const cut = await printFx([tone, tone], sr, { chain: [{ kind: "eq", params: { ...eqd, [lowKey]: -24 } }] });
  return {
    rawSame: raw.channels[0].length === n && raw.channels[0][10] === clicks[10],
    echoLen: echo.channels[0].length / sr,
    echoTail: rms(echo.channels[0], n, echo.channels[0].length),
    verbTail: rms(verb.channels[0], n, verb.channels[0].length),
    toneIn: rms(tone),
    toneCut: rms(cut.channels[0], sr / 4, n),
    lowKey,
    eqKeys: Object.keys(eqd).slice(0, 12),
  };
});
check("an empty print is the raw audio, untouched", r.rawSame, r);
check("ECHO printed: the sound runs on past its end (a tail) and the repeats are in it", r.echoLen > 2 && r.echoTail > 0.005, r);
check("REVERB printed (a worklet device, offline): it leaves a tail", r.verbTail > 0.002, r);
check("EQ printed: the low band cut takes the bass out", r.toneCut < r.toneIn * 0.5, r);

const ok = checks.every(Boolean);
console.log(ok ? `PASS — effects print into the audio (${checks.length} checks)` : "FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
