// EARLAB page harness — the REAL engine (AudioEngine, Deck, the stretch worklet), real decoded tracks,
// the real analysis, the SYNC press the board makes; every deck's OUTPUT recorded through a tap and
// read back with src/htl/debug/earMeasure.ts. See earlab.mjs for the what and why.
import { AudioEngine } from "../../src/htl/audio/AudioEngine";
import { detectBeatgrid, type Beatgrid } from "../../src/htl/analysis/analyze";
import * as beatsMod from "../../src/htl/analysis/beats";
import { barProfile, broadOnsets, gridVsOnsets, kickOnsets, linesVsComb, localComb, pairOffset, snareOnsets } from "../../src/htl/debug/earMeasure";

type DeckId = "A" | "B";
export interface Step {
  at: number; // seconds of output time
  do: "play" | "pause" | "sync" | "seek" | "jump" | "loop" | "exitLoop" | "tempo" | "keylock" | "bend" | "cue";
  deck: DeckId;
  arg?: number;
}
export interface Spec {
  a: string; // url
  b: string;
  aBeat?: number; // where A is cued: this many beats after its first downbeat (default 32)
  bBeat?: number; // where B is cued (default 96: a different bar of the same music in a twin pair)
  /** A twin pair (B = A resampled by `ratio`): cue B at the music A will be playing `lead` seconds
   *  after it starts, plus `offsetBeats` of B's beat, so when B starts the two decks carry the SAME
   *  music off by a known fraction of a beat. SYNC has to remove that fraction, and the correlation
   *  can only line up the same drum with itself. */
  twin?: { ratio: number; lead: number; offsetBeats: number };
  /** ★ A REFERENCE BEAT PER TRACK, checked on the waveform (scripts/synclab/earlab --refs): a comb
   *  (period, phase in source seconds) whose lines sit on the kicks. Two DIFFERENT songs share no
   *  instrument a correlation can trust (a sidechained sub reads as a kick, a hat as a clap), but with
   *  each track's own beat known, the audible offset is where each deck's clock puts its reference
   *  beat — and the clock is the audio (clkA/clkB, workletClock.test). refPairMs per window. */
  refA?: { period: number; phase: number };
  refB?: { period: number; phase: number };
  mode: "offline" | "realtime";
  seconds: number;
  engine: "wsola" | "pv";
  quality: { frame: number; search: number; stride: number };
  keylock: boolean;
  steps: Step[];
  windowS?: number;
  /** Positive control: shift deck B's GRID by this many ms against its own audio (the harness must
   *  then report B's grid off its own kicks by that much, and the pair off by it, while the engine
   *  reports a perfect lock). */
  shiftGridBMs?: number;
  /** Positive control: the same audio on both decks. */
  gridsIn?: { a?: Beatgrid; b?: Beatgrid };
}

const TAP_SRC = `
class EarTap extends AudioWorkletProcessor {
  constructor() { super(); this.bufs = [[], []]; this.port.onmessage = (e) => { if (e.data === 'dump') {
    const out = this.bufs.map((chunks) => { let n = 0; for (const c of chunks) n += c.length; const a = new Float32Array(n); let o = 0; for (const c of chunks) { a.set(c, o); o += c.length; } return a; });
    this.port.postMessage({ start: this.start, a: out[0], b: out[1] }, [out[0].buffer, out[1].buffer]); this.bufs = [[], []]; } }; }
  process(inputs) {
    if (this.start == null) this.start = currentFrame;
    for (let k = 0; k < 2; k++) {
      const inp = inputs[k]; const n = 128; const m = new Float32Array(n);
      if (inp && inp.length) { const l = inp[0], r = inp.length > 1 ? inp[1] : inp[0]; for (let i = 0; i < n; i++) m[i] = 0.5 * (l[i] + r[i]); }
      this.bufs[k].push(m);
    }
    return true;
  }
}
registerProcessor('ear-tap', EarTap);
`;

interface Tick {
  frame: number;
  pos: [number, number];
  rate: [number, number];
  playing: [boolean, boolean];
  loop: [boolean, boolean];
  err: number | null; // the engine's own phase error, beats (syncDiag)
  /** the stretch worklet's own source position (its last diag), s: where the AUDIO is, against pos (the clock) */
  ideal: [number | null, number | null];
  trim: number; ff: number | null; tempo: [number, number];
  role: string;
}

function patchOffline(sr: number, seconds: number): { ctx: () => OfflineAudioContext | null } {
  let made: OfflineAudioContext | null = null;
  class Ctx extends OfflineAudioContext {
    constructor() {
      super({ numberOfChannels: 2, length: Math.ceil(sr * (seconds + 2)), sampleRate: sr });
      made = this;
    }
    // The engine calls resume() on a gesture and on play; an offline context is driven by the
    // harness's own suspend/resume loop, so those calls must not set it rendering.
    resume(): Promise<void> {
      return Promise.resolve();
    }
    // The Recorder builds a stream destination at construction; an offline context has none. A
    // gain node with an empty stream stands in (nothing here records through it).
    createMediaStreamDestination(): MediaStreamAudioDestinationNode {
      const g = this.createGain() as unknown as { stream: MediaStream };
      g.stream = new MediaStream();
      return g as unknown as MediaStreamAudioDestinationNode;
    }
  }
  (globalThis as unknown as { AudioContext: unknown }).AudioContext = Ctx;
  return { ctx: () => made };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Local beat interval (s) at track time t. */
function localInterval(g: Beatgrid, t: number): number {
  const b = g.beats;
  if (!b || b.length < 3) return g.interval;
  let lo = 0, hi = b.length - 1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (b[m] <= t) lo = m;
    else hi = m - 1;
  }
  const i = Math.max(1, Math.min(b.length - 2, lo));
  return (b[i + 1] - b[i - 1]) / 2;
}

function firstDownbeat(g: Beatgrid): number {
  if (g.beats && g.beats.length > 4) {
    let d = g.downbeat ?? 0;
    while (g.beats[d] != null && g.beats[d] < 0.2) d += g.beatsPerBar ?? 4;
    return g.beats[d] ?? g.firstBeat;
  }
  return Math.max(0, g.firstBeat);
}

(globalThis as unknown as { earlabRun: (s: Spec) => Promise<unknown> }).earlabRun = async (spec: Spec) => {
  const sr = 48000;
  const off = spec.mode === "offline" ? patchOffline(sr, spec.seconds) : null;
  const eng = new AudioEngine();
  const ctx = eng.ctx as BaseAudioContext;
  await eng.ensureWorklets();
  // the tap
  const blob = new Blob([TAP_SRC], { type: "text/javascript" });
  await ctx.audioWorklet.addModule(URL.createObjectURL(blob));
  const tap = new AudioWorkletNode(ctx, "ear-tap", { numberOfInputs: 2, numberOfOutputs: 1, channelCount: 2, channelCountMode: "explicit" });
  eng.deckA.output.connect(tap, 0, 0);
  eng.deckB.output.connect(tap, 0, 1);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  tap.connect(sink).connect(ctx.destination);
  eng.setStretchConfig({ ...spec.quality, engine: spec.engine, transient: true, aa: true });
  eng.setCrossfade(0);

  // tracks: the app's decode, the app's analysis
  const decoder = new OfflineAudioContext(1, 1, sr);
  const load = async (url: string) => decoder.decodeAudioData(await (await fetch(url)).arrayBuffer());
  const [bufA, bufB] = await Promise.all([load(spec.a), load(spec.b)]);
  const t0 = performance.now();
  const gA = spec.gridsIn?.a ?? detectBeatgrid(bufA)!;
  let gB = spec.gridsIn?.b ?? detectBeatgrid(bufB)!;
  const analyseMs = performance.now() - t0;
  if (spec.shiftGridBMs) {
    const d = spec.shiftGridBMs / 1000;
    gB = { ...gB, firstBeat: gB.firstBeat + d, beats: gB.beats ? Float32Array.from(gB.beats, (x) => x + d) : undefined };
  }
  eng.deckA.setBuffer(bufA, gA);
  eng.deckB.setBuffer(bufB, gB);
  eng.deckA.setKeylock(spec.keylock);
  eng.deckB.setKeylock(spec.keylock);
  const nth = (g: Beatgrid, n: number) => {
    const t0 = firstDownbeat(g);
    if (g.beats && g.beats.length > 4) {
      let i = 0;
      while (i < g.beats.length && g.beats[i] < t0 - 1e-6) i++;
      return g.beats[Math.min(g.beats.length - 1, i + n)];
    }
    return t0 + n * g.interval;
  };
  const aStart = nth(gA, spec.aBeat ?? 32);
  const bStart = spec.twin ? (aStart + spec.twin.lead) / spec.twin.ratio + spec.twin.offsetBeats * gB.interval : nth(gB, spec.bBeat ?? 96);
  eng.deckA.seek(aStart);
  eng.deckB.seek(bStart);

  const deck = (id: DeckId) => (id === "A" ? eng.deckA : eng.deckB);
  const run = (s: Step) => {
    const d = deck(s.deck);
    switch (s.do) {
      case "play": d.play(); break; // the board's play (Vinyl Speed off), startAlign included
      case "pause": d.pause(); break;
      case "sync": eng.toggleSync(s.deck); break; // the SYNC press (App.doSync for a deck that is off)
      case "seek": d.seek(s.arg ?? 0); break;
      case "jump": d.beatJump(s.arg ?? 4); break;
      case "loop": d.setBeatLoop(s.arg ?? 4); break;
      case "exitLoop": d.exitLoop(); break;
      case "tempo": d.setTempo(s.arg ?? 0); break;
      case "keylock": d.setKeylock(!!s.arg); break;
      case "bend": d.bend(s.arg ?? 0.02); break;
      case "cue": d.seek(s.arg ?? 0); break;
    }
  };
  const steps = [...spec.steps].sort((x, y) => x.at - y.at);
  const ticks: Tick[] = [];
  const snap = (frame: number): Tick => ({
    frame,
    pos: [eng.deckA.position(), eng.deckB.position()],
    rate: [eng.deckA.effectiveRate, eng.deckB.effectiveRate],
    playing: [eng.deckA.playing, eng.deckB.playing],
    loop: [!!eng.deckA.loop?.active, !!eng.deckB.loop?.active],
    err: eng.syncDiag.errBeats,
    trim: eng.deckB.syncTrim,
    ff: eng.syncDiag.feedFwd,
    tempo: [eng.deckA.tempo, eng.deckB.tempo],
    ideal: [eng.deckA, eng.deckB].map((d) => { const x = (d as unknown as { lastDiag?: { ideal?: number } }).lastDiag?.ideal; return x == null ? null : x / sr; }) as [number | null, number | null],
    role: `${eng.syncRole("A")}/${eng.syncRole("B")}`,
  });
  const phaseCorrect = () => (eng as unknown as { phaseCorrect: () => void }).phaseCorrect();
  const wall0 = performance.now();

  if (off) {
    eng.dispose(); // the wall-clock poll; the harness runs the same loop on the render clock
    const c = off.ctx()!;
    const STEP = 1920 / sr; // 40 ms = 15 render quanta
    let now = 0;
    let started = false;
    let si = 0;
    let n = 0;
    const realResume = OfflineAudioContext.prototype.resume;
    let rendered: Promise<AudioBuffer> | null = null;
    while (now < spec.seconds) {
      while (si < steps.length && steps[si].at <= now + 1e-9) run(steps[si++]);
      if (n % 2 === 0) phaseCorrect(); // SYNC_TICK_MS = 80
      ticks.push(snap(Math.round(now * sr)));
      n++;
      const next = Math.round((now + STEP) * sr) / sr;
      const p = c.suspend(next);
      await sleep(5); // let every port message posted this tick reach the worklets before rendering
      if (!started) {
        rendered = c.startRendering();
        started = true;
      } else await realResume.call(c);
      await p;
      now = next;
    }
    void rendered;
  } else {
    eng.resume();
    const ac = ctx as AudioContext;
    const start = ac.currentTime;
    let si = 0;
    while (ac.currentTime - start < spec.seconds) {
      const now = ac.currentTime - start;
      while (si < steps.length && steps[si].at <= now + 1e-9) run(steps[si++]);
      ticks.push(snap(Math.round(ac.currentTime * sr)));
      await sleep(40);
    }
  }
  const wallS = (performance.now() - wall0) / 1000;
  const dumped = await new Promise<{ start: number; a: Float32Array; b: Float32Array }>((res) => {
    tap.port.onmessage = (e) => res(e.data);
    tap.port.postMessage("dump");
    if (off) void OfflineAudioContext.prototype.resume.call(off.ctx()!); // let the tap's port run
  });
  if (!off) await (ctx as AudioContext).close();

  // ---- the measurement: only the audio, plus the clock samples to place grid lines on it ----
  const startMs = (dumped.start / sr) * 1000;
  const toMs = (frame: number) => (frame / sr) * 1000 - startMs; // index into the onset curves
  const kA = kickOnsets(dumped.a, sr), kB = kickOnsets(dumped.b, sr);
  const bA = broadOnsets(dumped.a, sr), bB = broadOnsets(dumped.b, sr);
  const sA = snareOnsets(dumped.a, sr), sB = snareOnsets(dumped.b, sr);
  // grid lines on the output clock, per deck, from the clock samples (only across continuous play)
  const grids: [Beatgrid, Beatgrid] = [gA, gB];
  const lines: { ms: number; index: number }[][] = [[], []];
  for (let d = 0; d < 2; d++) {
    const g = grids[d];
    const beats = g.beats ?? Float32Array.from({ length: Math.ceil(400 / g.interval) }, (_, k) => g.firstBeat + k * g.interval);
    for (let i = 0; i + 1 < ticks.length; i++) {
      const t = ticks[i], u = ticks[i + 1];
      if (!t.playing[d] || !u.playing[d] || t.loop[d]) continue;
      const dp = u.pos[d] - t.pos[d];
      const dt = (u.frame - t.frame) / sr;
      if (!(dp > 0) || Math.abs(dp - dt * t.rate[d]) > 0.01) continue; // a jump or a seek: no mapping across it
      for (let k = 0; k < beats.length; k++) {
        const b = beats[k];
        if (b < t.pos[d] || b >= u.pos[d]) continue;
        lines[d].push({ ms: toMs(t.frame) + ((b - t.pos[d]) / t.rate[d]) * 1000, index: k });
      }
    }
  }
  const W = (spec.windowS ?? 6) * 1000;
  const total = Math.min(kA.length, kB.length);
  const windows: Record<string, number | string | null>[] = [];
  for (let s = 0; s + W <= total; s += W / 2) {
    const tk = ticks.find((x) => toMs(x.frame) >= s + W / 2) ?? ticks[ticks.length - 1];
    // the audible offset by the reference beats: per tick in the window, B's reference beat after A's
    let refPair: number | null = null;
    if (spec.refA && spec.refB) {
      const ds: number[] = [];
      for (const x of ticks) {
        const m = toMs(x.frame);
        if (m < s || m >= s + W || !x.playing[0] || !x.playing[1] || x.loop[0] || x.loop[1]) continue;
        const outA = spec.refA.period / (x.rate[0] || 1), outB = spec.refB.period / (x.rate[1] || 1);
        let pa = (x.pos[0] - spec.refA.phase) / spec.refA.period;
        let pb = (x.pos[1] - spec.refB.phase) / spec.refB.period;
        const ratio = Math.pow(2, Math.round(Math.log2(outA / outB))); // A's beat in B's beats
        let per = outA;
        if (ratio >= 2) { pa *= ratio; per = outB; } else if (ratio <= 0.5) { pb /= ratio; }
        let d = (pa - pb) % 1;
        if (d < 0) d += 1;
        if (d > 0.5) d -= 1;
        ds.push(d * per * 1000);
      }
      ds.sort((p, q) => p - q);
      refPair = ds.length ? ds[ds.length >> 1] : null;
    }
    const both = tk.playing[0] && tk.playing[1];
    const ivA = (localInterval(gA, tk.pos[0]) / (tk.rate[0] || 1)) * 1000;
    const inW = (d: number) => lines[d].filter((l) => l.ms >= s && l.ms < s + W);
    const hA = gridVsOnsets(bA, inW(0).map((l) => l.ms), ivA);
    const ivB = (localInterval(gB, tk.pos[1]) / (tk.rate[1] || 1)) * 1000;
    const hB = gridVsOnsets(bB, inW(1).map((l) => l.ms), ivB);
    const pk = both ? pairOffset(kA, kB, s, W, ivA) : null;
    const pb = both ? pairOffset(bA, bB, s, W, ivA) : null;
    // whole-beat offset within the bar (a twin pair carries the same music, so this is unambiguous
    // there): the broadband correlation over ±2 beats, in beats
    const pbar = both ? pairOffset(bA, bB, s, W, 4 * ivA) : null;
    // the grid's own claim: B's grid line minus A's nearest grid line (what the lock is closing)
    let gridPair: number | null = null;
    let gridBar: number | null = null; // which beat of A's bar B's "1" lands on, per the GRIDS (0 = bars together)
    if (both) {
      const la = inW(0), lb = inW(1);
      const ds: number[] = [];
      const bars: number[] = [];
      const bpbA = gA.beatsPerBar ?? 4, bpbB = gB.beatsPerBar ?? 4;
      for (const l of lb) {
        let best = Infinity;
        let at: { ms: number; index: number } | null = null;
        for (const m of la) if (Math.abs(l.ms - m.ms) < Math.abs(best)) { best = l.ms - m.ms; at = m; }
        if (Number.isFinite(best)) ds.push(((best + ivA * 1.5) % ivA) - ivA / 2);
        if (at && Math.abs(best) < ivA / 2) {
          const ka = (((at.index - (gA.downbeat ?? 0)) % bpbA) + bpbA) % bpbA;
          const kb = (((l.index - (gB.downbeat ?? 0)) % bpbB) + bpbB) % bpbB;
          bars.push((((ka - kb) % 4) + 4) % 4);
        }
      }
      ds.sort((x, y) => x - y);
      gridPair = ds.length ? ds[ds.length >> 1] : null;
      if (bars.length) {
        const c = [0, 0, 0, 0];
        for (const b of bars) c[b]++;
        gridBar = c.indexOf(Math.max(...c));
      }
    }
    windows.push({
      t: +(s / 1000 + W / 2000).toFixed(1),
      both: both ? 1 : 0,
      role: tk.role,
      pairKickMs: pk ? +pk.ms.toFixed(1) : null,
      pairKickConf: pk ? +pk.confidence.toFixed(1) : null,
      pairBroadMs: pb ? +pb.ms.toFixed(1) : null,
      barLagBeats: pbar ? +(pbar.ms / ivA).toFixed(2) : null,
      gridBarBeats: gridBar,
      refPairMs: refPair == null ? null : +refPair.toFixed(1),
      gridPairMs: gridPair == null ? null : +gridPair.toFixed(1),
      engineErrMs: tk.err == null ? null : +(tk.err * ivA).toFixed(1),
      gridAMs: hA && Number.isFinite(hA.medianMs) ? +hA.medianMs.toFixed(1) : null,
      gridBMs: hB && Number.isFinite(hB.medianMs) ? +hB.medianMs.toFixed(1) : null,
      gridBIqr: hB && Number.isFinite(hB.iqrMs) ? +hB.iqrMs.toFixed(1) : null,
      rateB: +tk.rate[1].toFixed(4),
      rateA: +tk.rate[0].toFixed(4),
      trimB: +tk.trim.toFixed(4),
      ffB: tk.ff == null ? null : +tk.ff.toFixed(4),
      tempoB: +tk.tempo[1].toFixed(3),
      posA: +tk.pos[0].toFixed(3),
      posB: +tk.pos[1].toFixed(3),
      // clock minus worklet (ms): the worklet runs a few ms AHEAD (its FIFO); a jump here is audio leaving the clock
      clkA: tk.ideal[0] == null ? null : +((tk.pos[0] - tk.ideal[0]) * 1000).toFixed(1),
      clkB: tk.ideal[1] == null ? null : +((tk.pos[1] - tk.ideal[1]) * 1000).toFixed(1),
    });
  }
  // bar phase: each deck's snare/kick profile by beat-of-bar under its OWN grid downbeat
  const prof = (d: number, on: Float32Array) => barProfile(on, lines[d], grids[d].downbeat ?? 0, grids[d].beatsPerBar ?? 4).map((x) => +x.toFixed(2));
  return {
    wallS: +wallS.toFixed(1),
    analyseMs: Math.round(analyseMs),
    gridA: { bpm: gA.bpm, beats: gA.beats?.length ?? 0, downbeat: gA.downbeat ?? null, first: +firstDownbeat(gA).toFixed(3) },
    gridB: { bpm: gB.bpm, beats: gB.beats?.length ?? 0, downbeat: gB.downbeat ?? null, first: +firstDownbeat(gB).toFixed(3) },
    bars: {
      A: { kick: prof(0, kA), snare: prof(0, sA) },
      B: { kick: prof(1, kB), snare: prof(1, sB) },
    },
    windows,
  };
};

/** The analysis alone: a track's grid as the app derives it. */
(globalThis as unknown as { earlabGrid: (url: string) => Promise<unknown> }).earlabGrid = async (url: string) => {
  const ctx = new OfflineAudioContext(1, 1, 48000);
  const buf = await ctx.decodeAudioData(await (await fetch(url)).arrayBuffer());
  const g = detectBeatgrid(buf)!;
  return { bpm: g.bpm, firstBeat: g.firstBeat, interval: g.interval, downbeat: g.downbeat, beats: Array.from(g.beats ?? []), duration: buf.duration, offbeatRatio: beatsMod.lastOffbeatKickRatio, constant: beatsMod.lastConstantFit };
};

/** A track's grid against its own audio, per window. The truth is the audio's own local comb
 *  (earMeasure.localComb over the broadband onsets); against it: the tracked beats (what the app
 *  draws and locks to) and the constant comb, each as a signed median (+ = line late) and an RMS.
 *  `gridIn` lets a caller test a grid other than the detector's (a smoothed one, say). No engine. */
(globalThis as unknown as { earlabGridCheck: (url: string, winS?: number) => Promise<unknown> }).earlabGridCheck = async (url: string, winS = 8) => {
  const sr = 48000;
  const ctx = new OfflineAudioContext(1, 1, sr);
  const buf = await ctx.decodeAudioData(await (await fetch(url)).arrayBuffer());
  const g = detectBeatgrid(buf)!;
  const x = buf.numberOfChannels > 1 ? Float32Array.from(buf.getChannelData(0), (v, i) => 0.5 * (v + buf.getChannelData(1)[i])) : buf.getChannelData(0);
  const on = broadOnsets(x, sr);
  const kon = kickOnsets(x, sr);
  const beats = Array.from(g.beats ?? []);
  const comb: number[] = [];
  for (let k = 0; g.firstBeat + k * g.interval < buf.duration; k++) comb.push(g.firstBeat + k * g.interval);
  const rows: Record<string, number | null>[] = [];
  for (let s0 = 0; s0 + winS <= buf.duration; s0 += winS) {
    const sel = (a: number[]) => a.filter((b) => b >= s0 && b < s0 + winS).map((b) => b * 1000);
    const db = sel(beats);
    const localIv = db.length > 2 ? (db[db.length - 1] - db[0]) / (db.length - 1) : g.interval * 1000;
    const truth = localComb(kon, s0 * 1000, (s0 + winS) * 1000, localIv);
    const truthBroad = localComb(on, s0 * 1000, (s0 + winS) * 1000, localIv);
    if (!truth) continue;
    const d = linesVsComb(db, truth);
    const c = linesVsComb(sel(comb), truth);
    rows.push({
      t: s0,
      score: +truth.score.toFixed(2),
      broadVsKick: truthBroad ? +linesVsComb([truthBroad.phaseMs], truth)!.medianMs.toFixed(1) : null,
      truthIv: +truth.periodMs.toFixed(2),
      gridIv: +localIv.toFixed(2),
      dyn: d ? +d.medianMs.toFixed(1) : null,
      dynRms: d ? +d.rmsMs.toFixed(1) : null,
      comb: c ? +c.medianMs.toFixed(1) : null,
      combRms: c ? +c.rmsMs.toFixed(1) : null,
    });
  }
  // Where in the tracked beat the kicks (and the broadband onsets) actually fall, over the whole
  // track: each beat interval folded into 100 bins, onset strength summed. 0 = on the line.
  const fold = (o: Float32Array) => {
    const h = new Float64Array(100);
    for (let i = 0; i + 1 < beats.length; i++) {
      const a = beats[i] * 1000, b = beats[i + 1] * 1000;
      for (let t = Math.ceil(a); t < b && t < o.length; t++) h[Math.floor(((t - a) / (b - a)) * 100)] += o[t];
    }
    let bi = 0;
    for (let i = 1; i < 100; i++) if (h[i] > h[bi]) bi = i;
    const mean = h.reduce((x, y) => x + y, 0) / 100;
    return { peak: bi > 50 ? bi - 100 : bi, sharp: +(h[bi] / mean).toFixed(2), at50: +(h[50] / mean).toFixed(2) };
  };
  return { bpm: g.bpm, interval: g.interval, rows, kickFold: fold(kon), broadFold: fold(on) };
};
