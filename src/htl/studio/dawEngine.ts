// THE DAW LAYER'S ENGINE — PARKED (daw.ts). The song's transport, its tracks' mixer strips and automation,
// key-locked warping, and the export. AudioEngine makes one only when DAW_LAYER is on; with it off nothing
// here is reached, and the build leaves this file, studio.ts and the song modules out of the site.
//
// It plays through the AudioEngine it is given: the decks, the baker and the master are the live board's own.

import type { Deck } from "../audio/Deck";
import { audibleCtxTime } from "../clock/scheduler";
import type { FxPrint, SourceRef } from "./source";
import type { Baker } from "./bake";
import { idbBakeKv } from "./bakeStore";
import { decode as decodeBake, encode as encodeBake } from "./bake";
import { hash32 } from "./groove";
import { type KitPad, type LaneOut, laneLevels, type Op } from "./arrangement";
import { renderSong } from "./render";
import { edgeFades, FADE_SEC, Studio } from "./studio";
import { detectOnsets, onsetIndex, stitchPieces, WARP_CAL_AT_SEC, WARP_GUARD_SEC, WARP_PAD_SEC, WARP_XFADE, warpBakePlan, warpKey, type WarpMarkers, warpSpeed, warpStoreKey, warpTrim } from "./warp";
import { msAtTick, ticksPerBar } from "../clock/songClock";
import { bufferToWav } from "../audio/encodeWav";
import { ENGINE_RATE_MAX, ENGINE_RATE_MIN, STRETCH_WORKLET_SRC } from "../audio/stretchWorklet";
import { watchProcessor } from "../audio/workletWatch";

export interface DawHost {
  ctx: AudioContext;
  /** Where the song's own bus plays: the master. */
  master: AudioNode;
  deck: (id: "A" | "B") => Deck;
  baker: Baker;
  /** Each source's bake key, once known (AudioEngine.warmStudio fills it). */
  bakeKeys: Map<string, string | Promise<string>>;
  /** Server ms − performance.now() ms, 0 solo. */
  serverOffset: () => number;
  stampMs: () => number;
  author: string;
  onOps: (ops: Op[]) => void;
  onChange: () => void;
  padSource: (pad: number) => KitPad | null;
  /** The effects printer's parts (AudioEngine), for a track routed through a deck's rack in the export. */
  registerPrintWorklets: (oc: BaseAudioContext) => Promise<void>;
  buildPrintChain: (oc: BaseAudioContext, fx: FxPrint) => { input: AudioNode; output: AudioNode };
}

export class DawEngine {
  /** The song: lanes of blocks on a shared timeline + its transport, one CRDT, played from bakes. */
  readonly studio: Studio;
  /** The song's output bus (into the master) — public as a TAP point, like sampler.taps. */
  readonly studioBus: GainNode;
  /** Warped bakes (studio/warp.ts), by `${bakeKey}|${speed}`: a buffer, or a job's state. LRU, capped. */
  private readonly warps = new Map<string, AudioBuffer | "pending" | "failed">();
  private readonly warpJobs = new Map<string, Promise<AudioBuffer | null>>();
  private readonly warpLags = new Map<string, Promise<number>>();
  private warpQueue: Promise<unknown> = Promise.resolve();
  private warpUrl: string | null = null;
  /** How far ahead each track's automation is planned on its strip (ctx time). */
  private readonly autoUntil = new Map<string, number>();
  /** How many warps were RENDERED (not loaded from the store) — for the acceptance harness. */
  private warpRenders = 0;
  /** Each song track's mixer strip: level → pan → studioBus. */
  private readonly laneStrips = new Map<string, { gain: GainNode; pan: StereoPannerNode; out: LaneOut }>();
  private readonly ctx: AudioContext;

  constructor(private readonly h: DawHost) {
    this.ctx = h.ctx;
    // The song plays into its own bus on the master, alongside the decks.
    this.studioBus = this.ctx.createGain();
    this.studioBus.connect(h.master);
    this.studio = new Studio({
      nowServerMs: () => performance.now() + h.serverOffset(),
      stampMs: h.stampMs,
      toCtxTime: audibleCtxTime(this.ctx, (ms) => ms - h.serverOffset()),
      // The server time that maps to the context's PRESENT (+10 ms): the earliest a voice can still
      // start on time. Through the output timestamp, so it accounts for the output latency.
      earliestServerMs: () => {
        const ts = this.ctx.getOutputTimestamp();
        const off = this.h.serverOffset();
        if (!ts.contextTime || !ts.performanceTime) return performance.now() + off;
        return ts.performanceTime + (this.ctx.currentTime + 0.01 - ts.contextTime) * 1000 + off;
      },
      playBuffer: (buf, at, offsetSec, durSec, rate, gain, lane, shape) => {
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src.playbackRate.value = rate;
        // Warp markers, unbaked: the rate steps at each marker, on the audio clock.
        if (shape?.steps) for (const [s, r] of shape.steps) src.playbackRate.setValueAtTime(r, Math.max(at, this.ctx.currentTime) + s);
        const g = this.ctx.createGain(); // level + the edge fades of the slice
        const cut = this.ctx.createGain(); // a CUT's fade: its own node, so nothing has to be cancelled
        src.connect(g).connect(cut).connect(this.laneStrip(lane));
        const t0 = Math.max(at, this.ctx.currentTime);
        const len = shape?.lenSec ?? durSec / rate;
        const F = Math.min(FADE_SEC, len / 2);
        // Fade only where the waveform is CUT (studio.ts edgeFades): never soften a real transient.
        const f = edgeFades(offsetSec, durSec, buf.duration);
        if (f.in) {
          g.gain.setValueAtTime(0, t0);
          g.gain.linearRampToValueAtTime(gain, t0 + F);
        } else g.gain.setValueAtTime(gain, t0);
        if (f.out) {
          g.gain.setValueAtTime(gain, t0 + len - F);
          g.gain.linearRampToValueAtTime(0, t0 + len);
        }
        src.start(t0, offsetSec, durSec);
        src.onended = () => (src.disconnect(), cut.disconnect());
        // Stop now, or AT a ctx time (a launch line, a clip placed over it cuts a sounding voice exactly
        // where its clip now ends) — either way through a 4 ms fade, so a cut never clicks. A later call
        // may only move the cut EARLIER.
        let cutEnd = Infinity;
        return (atCtx?: number) => {
          const now = this.ctx.currentTime;
          const end = Math.max(atCtx ?? now + FADE_SEC, now + 0.001);
          if (end >= cutEnd) return;
          if (end <= t0 + 0.0005) {
            // Not started yet: withdraw it outright.
            try {
              src.stop();
            } catch {
              /* already ended */
            }
            src.disconnect();
            cut.disconnect();
            return;
          }
          cutEnd = end;
          const from = Math.max(now, end - FADE_SEC);
          cut.gain.cancelScheduledValues(0);
          cut.gain.setValueAtTime(1, from);
          cut.gain.linearRampToValueAtTime(0, end);
          try {
            src.stop(end);
          } catch {
            /* already ended */
          }
        };
      },
      voiceOf: (source) => {
        const k = h.bakeKeys.get(JSON.stringify(source));
        return typeof k === "string" ? h.baker.voice(k) : null;
      },
      warpedOf: (source, srcBpm, bpm, markers) => this.warpedOf(source, srcBpm, bpm, markers),
      author: h.author,
      onOps: h.onOps,
      padSource: h.padSource,
      onChange: h.onChange,
    });
  }

  /**
   * EXPORT the song as a WAV file (operator ruling 18bde40f). Bakes everything first, from wherever this
   * board can get each track (studio/acquire.ts), then renders OFFLINE with the same per-hit math as
   * live playback (studio/render.ts). Refuses — naming the sources — rather than drop a block it could
   * not bake. A local action: each person exports their own file of the shared song.
   */
  async exportSong(): Promise<{ ok: true; wav: Blob; seconds: number } | { ok: false; missing: SourceRef[] }> {
    const sources = this.studio.sources;
    await Promise.all(sources.map(async (src) => this.h.bakeKeys.set(JSON.stringify(src), await this.h.baker.keyOf(src))));
    await this.h.baker.warm(sources); // also re-admits from the store anything evicted from memory
    const voiceOf = (src: SourceRef) => {
      const k = this.h.bakeKeys.get(JSON.stringify(src));
      return typeof k === "string" ? this.h.baker.voice(k) : null;
    };
    // The ARRANGEMENT's time axis: its tempo points (or the one tempo in force), never the loop brace.
    const clock = this.studio.exportClock;
    const tpb = ticksPerBar(clock.timeSig);
    const secAt = (tick: number) => msAtTick(clock, tick) / 1000;
    // The file is what you hear — WARPED: wait for every audio clip's warp at every tempo it plays at.
    const warps = new Map<string, AudioBuffer | null>();
    for (const b of this.studio.blocks) {
      if (!b.srcBpm) continue;
      const tempos = new Set(clock.tempoMap.filter((p, i) => p.bar * tpb < b.startTick + b.lengthTicks && (i + 1 >= clock.tempoMap.length || clock.tempoMap[i + 1].bar * tpb > b.startTick)).map((p) => p.bpm));
      for (const bpm of tempos) {
        const job = this.warpJob(b.source, b.srcBpm, bpm, b.warp);
        if (job) warps.set(`${JSON.stringify(b.source)}|${b.srcBpm}|${bpm}|${warpKey(b.warp)}`, await this.warpFor(job.key, job.k, job.render).catch(() => null));
      }
    }
    const r = await renderSong({
      blocks: this.studio.blocks,
      patterns: this.studio.patterns,
      clock,
      mix: laneLevels(this.studio.lanes),
      // Volume automation, as [seconds, level] breakpoints (the export renders them exactly).
      auto: new Map(
        this.studio.lanes
          .filter((l) => l.autoGain && !l.autoOff)
          .map((l) => [l.id, l.autoGain!.map(([tick, v]) => [secAt(tick), v] as [number, number])]),
      ),
      autoPan: new Map(
        this.studio.lanes
          .filter((l) => l.autoPan && !l.autoPanOff)
          .map((l) => [l.id, l.autoPan!.map(([tick, v]) => [secAt(tick), v] as [number, number])]),
      ),
      voiceOf,
      warpedOf: (src, srcBpm, bpm, markers) => warps.get(`${JSON.stringify(src)}|${srcBpm}|${bpm}|${warpKey(markers)}`) ?? null,
      sampleRate: this.ctx.sampleRate,
      tailSec: 1,
      makeContext: (ch, len, sr) => new OfflineAudioContext(ch, len, sr),
      // Tracks routed LIVE through a deck's rack (LaneOut) render through its effects as they are now.
      prepare: (ctx) => (this.studio.lanes.some((l) => l.out !== "master") ? this.h.registerPrintWorklets(ctx as unknown as BaseAudioContext) : Promise.resolve()),
      laneChain: (lane, ctx) => {
        const out = this.studio.lanes.find((l) => l.id === lane)?.out ?? "master";
        if (out === "master") return null;
        const [deck, chain] = out.split(":") as ["A" | "B", string | undefined];
        const fx = this.h.deck(deck).fxPrint(chain);
        return fx ? this.h.buildPrintChain(ctx as unknown as BaseAudioContext, fx) : null;
      },
    });
    return r.ok ? { ok: true, wav: bufferToWav(r.buffer), seconds: r.seconds } : r;
  }

  // ── WARP (studio/warp.ts): audio clips at the song's tempo, at their own pitch ─────────────────

  /** A clip's WARPED bake for the song's tempo — or null while it is being made (it plays varispeed
   *  meanwhile: readiness never gates time). Asking starts the bake. */
  warpedOf(source: SourceRef, srcBpm: number, bpm: number, markers?: WarpMarkers): AudioBuffer | null {
    const job = this.warpJob(source, srcBpm, bpm, markers);
    if (!job) return null;
    const w = this.warps.get(job.key);
    if (w instanceof AudioBuffer) {
      this.warps.delete(job.key); // LRU: most recently used last
      this.warps.set(job.key, w);
      return w;
    }
    if (w === undefined) void this.warpFor(job.key, job.k, job.render);
    return null;
  }

  /** Which warp a clip needs at `bpm` — a straight one (one ratio) or a MARKER map (a ratio per piece):
   *  its key (memory and the bake store) and how to render it from the raw bake. Null = none needed. */
  private warpJob(source: SourceRef, srcBpm: number, bpm: number, markers?: WarpMarkers): { key: string; k: string; render: (raw: AudioBuffer) => Promise<AudioBuffer> } | null {
    const k = this.h.bakeKeys.get(JSON.stringify(source));
    if (typeof k !== "string") return null;
    if (markers?.length) {
      const mk = warpKey(markers);
      return { key: `${k}|m:${bpm}:${srcBpm}:${hash32(mk).toString(36)}:${markers.length}`, k, render: (raw) => this.warpMarkedRender(raw, srcBpm, markers, bpm) };
    }
    const speed = warpSpeed(bpm, srcBpm, ENGINE_RATE_MIN, ENGINE_RATE_MAX);
    return speed === null ? null : { key: `${k}|${speed}`, k, render: (raw) => this.warpRender(raw, speed) };
  }

  /** Bake (once) and return warp `key` of bake `k`; renders are queued one at a time. */
  private warpFor(key: string, k: string, render: (raw: AudioBuffer) => Promise<AudioBuffer>): Promise<AudioBuffer | null> {
    const had = this.warpJobs.get(key);
    if (had) return had;
    this.warps.set(key, "pending");
    const job: Promise<AudioBuffer | null> = this.warpQueue.then(async () => {
      const raw = this.h.baker.voice(k);
      if (!raw) {
        this.warps.delete(key); // not baked yet: ask again later
        return null;
      }
      try {
        // A warp made before (this session or an earlier one) is in the bake store: no re-render.
        const sk = warpStoreKey(k, key.slice(k.length + 1));
        const stored = await idbBakeKv.get(sk).catch(() => null);
        const d = stored ? decodeBake(stored) : null;
        let out: AudioBuffer;
        if (d && d.channels.length) {
          out = this.ctx.createBuffer(d.channels.length, d.channels[0].length, d.sampleRate);
          d.channels.forEach((c, i) => out.copyToChannel(c as Float32Array<ArrayBuffer>, i));
        } else {
          out = await render(raw);
          this.warpRenders++;
          void idbBakeKv.put(sk, encodeBake(Array.from({ length: out.numberOfChannels }, (_, c) => out.getChannelData(c)), out.sampleRate)).catch(() => {}); // re-derivable
        }
        this.warps.set(key, out);
        while (this.warps.size > 48) this.warps.delete(this.warps.keys().next().value as string);
        return out;
      } catch (e) {
        console.warn("[htl] warp failed (the clip stays varispeed):", e);
        this.warps.set(key, "failed");
        return null;
      } finally {
        this.warpJobs.delete(key);
      }
    });
    this.warpQueue = job;
    this.warpJobs.set(key, job);
    return job;
  }

  /** Render `channels` through the stretch engine at `speed`, key-locked, offline. */
  private async renderStretch(channels: Float32Array[], speed: number, sr: number, outLen: number): Promise<AudioBuffer> {
    const ctx = new OfflineAudioContext(2, outLen, sr);
    this.warpUrl ??= URL.createObjectURL(new Blob([STRETCH_WORKLET_SRC], { type: "application/javascript" }));
    await ctx.audioWorklet.addModule(this.warpUrl);
    const node = new AudioWorkletNode(ctx, "stretch", { numberOfOutputs: 5, outputChannelCount: [2, 2, 2, 2, 2], processorOptions: { deckId: "warp" } });
    watchProcessor(node, "stretch", "an offline WARP bake — the clip stays varispeed");
    node.connect(ctx.destination);
    const L = channels[0];
    const R = channels[1] ?? channels[0];
    // Messages reach an offline worklet only between render quanta: suspend at the first one, post,
    // let them land, resume (measured: posted before rendering, they arrive after it has finished).
    void ctx.suspend(128 / sr).then(async () => {
      node.port.postMessage({ type: "loadPcm", gL: [L], gR: [R], length: L.length, int16: false }, [L.buffer, R.buffer].filter((b, i, a) => a.indexOf(b) === i));
      node.port.postMessage({ type: "speed", value: speed });
      node.port.postMessage({ type: "pitch", value: 1 });
      node.port.postMessage({ type: "start", offset: 0 });
      await new Promise((r) => setTimeout(r, 60));
      await ctx.resume();
    });
    return ctx.startRendering();
  }

  /** The output sample where a (padded) source's start lands at `speed` — calibrated once per ratio. */
  private warpLag(speed: number, sr: number): Promise<number> {
    const k = `${speed}@${sr}`;
    let p = this.warpLags.get(k);
    if (!p) {
      const pad = Math.round(WARP_PAD_SEC * sr);
      const at = pad + Math.round(WARP_CAL_AT_SEC * sr);
      const x = new Float32Array(at + Math.round(0.3 * sr));
      for (let i = 0; i < 32; i++) x[at + i] = 0.8;
      p = this.renderStretch([x, x.slice()], speed, sr, Math.ceil(x.length / speed) + sr).then((b) => {
        const on = onsetIndex(b.getChannelData(0));
        if (on < 0) throw new Error("warp calibration: no impulse");
        return warpTrim(on, speed, sr); // where the source's post-pad start lands in the output
      });
      this.warpLags.set(k, p);
    }
    return p;
  }

  /** A raw bake, warped to `speed`: padded, stretched, the measured lag trimmed off. */
  private async warpRender(raw: AudioBuffer, speed: number): Promise<AudioBuffer> {
    const sr = raw.sampleRate;
    const pad = Math.round(WARP_PAD_SEC * sr);
    const start = await this.warpLag(speed, sr);
    const chans = Array.from({ length: Math.min(2, raw.numberOfChannels) }, (_, c) => {
      const x = new Float32Array(pad + raw.length);
      x.set(raw.getChannelData(c), pad);
      return x;
    });
    const n = Math.round(raw.length / speed);
    const out = await this.renderStretch(chans, speed, sr, start + n + Math.round(0.05 * sr));
    const res = this.ctx.createBuffer(chans.length, n, sr);
    for (let c = 0; c < chans.length; c++) res.copyToChannel(out.getChannelData(c).slice(start, start + n), c);
    return res;
  }

  /**
   * A raw bake warped by a MARKER map at `bpm` (warp.ts warpBakePlan): every straight piece stretched
   * at its own ratio — each fed the real audio before it (so the engine's fade-in and lag fall there),
   * its calibrated lag trimmed — then laid end to end on the song grid with short cross-fades.
   */
  private async warpMarkedRender(raw: AudioBuffer, srcBpm: number, markers: WarpMarkers, bpm: number): Promise<AudioBuffer> {
    const sr = raw.sampleRate;
    const plan = warpBakePlan(srcBpm, markers, bpm, raw.duration, sr, ENGINE_RATE_MIN, ENGINE_RATE_MAX);
    if (!plan) throw new Error("a warp piece is beyond the engine's range");
    const pad = Math.round(WARP_PAD_SEC * sr);
    const xf = WARP_XFADE;
    const guard = Math.round(WARP_GUARD_SEC * sr);
    const nch = Math.min(2, raw.numberOfChannels);
    const src = Array.from({ length: nch }, (_, c) => raw.getChannelData(c));
    const pieces: { outFrom: number; outTo: number; data: Float32Array[] }[] = [];
    for (const p of plan) {
      const lag = await this.warpLag(p.speed, sr);
      const tail = Math.ceil((xf + 0.02 * sr) * p.speed);
      const chans = src.map((x) => {
        const seg = new Float32Array(pad + (p.srcTo - p.srcFrom) + tail);
        const a = p.srcFrom - pad;
        for (let i = 0; i < seg.length; i++) {
          const j = a + i;
          seg[i] = j >= 0 && j < x.length ? x[j] : 0;
        }
        return seg;
      });
      const len = p.outTo - p.outFrom;
      const out = await this.renderStretch(chans, p.speed, sr, lag + len + Math.round(0.05 * sr));
      pieces.push({ outFrom: p.outFrom, outTo: p.outTo, data: chans.map((_, c) => out.getChannelData(c).slice(lag - guard - xf, lag + len)) });
    }
    const n = plan[plan.length - 1].outTo;
    const res = this.ctx.createBuffer(nch, n, sr);
    for (let c = 0; c < nch; c++) res.copyToChannel(stitchPieces(pieces.map((p) => ({ outFrom: p.outFrom, outTo: p.outTo, data: p.data[c] })), n, xf, guard) as Float32Array<ArrayBuffer>, c);
    return res;
  }

  /** A clip source's TRANSIENTS (s into it), from this board's bake — what auto-warp pins. Null until baked. */
  clipOnsets(source: SourceRef): number[] | null {
    const k = this.h.bakeKeys.get(JSON.stringify(source));
    const buf = typeof k === "string" ? this.h.baker.voice(k) : null;
    return buf ? detectOnsets(buf.getChannelData(0), buf.sampleRate) : null;
  }

  /** Track `lane`'s mixer strip (level → pan → the song bus), made on first use. */
  private laneStrip(lane: string): AudioNode {
    let s = this.laneStrips.get(lane);
    if (!s) {
      const gain = this.ctx.createGain();
      const pan = this.ctx.createStereoPanner();
      gain.connect(pan);
      const out = this.studio.lanes.find((l) => l.id === lane)?.out ?? "master";
      pan.connect(this.laneDest(out));
      const m = laneLevels(this.studio.lanes).get(lane);
      gain.gain.value = this.studio.laneLevelAt(lane, this.serverAtCtx(this.ctx.currentTime)) ?? m?.gain ?? 1;
      pan.pan.value = m?.pan ?? 0;
      this.laneStrips.set(lane, (s = { gain, pan, out }));
    }
    return s.gain;
  }

  /** Where a track's strip plays: the song bus, or INTO a deck's channel rack (FxRack.inject — the
   *  door the sampler and the scratch use, so it runs through that deck's EQ, its effects and its
   *  fader, and then the crossfader: a song track mixed like the deck's own audio). */
  private laneDest(out: LaneOut): AudioNode {
    if (out === "master") return this.studioBus;
    const [deck, chain] = out.split(":") as ["A" | "B", string | undefined];
    // A CHAIN of the deck's rack (its own door, re-landed on every rack rebuild), or its whole channel.
    return chain ? this.h.deck(deck).rack.chainInput(chain) : this.h.deck(deck).rack.inject;
  }

  /** The song's mix changed (or a track went): move every strip to its level — smoothly, so a fader
   *  or a mute never clicks — and let go of strips whose track is gone. Sounding voices follow. */
  /** The server time heard at ctx time `t` (the inverse of the song's toCtxTime, via the output timestamp). */
  private serverAtCtx(t: number): number {
    const off = this.h.serverOffset();
    const ts = this.ctx.getOutputTimestamp();
    if (!ts.contextTime || !ts.performanceTime) return performance.now() + off + (t - this.ctx.currentTime) * 1000;
    return ts.performanceTime + (t - ts.contextTime) * 1000 + off;
  }

  /**
   * AUTOMATION (studio/automation.ts): every tick, ramp each automated track's strip to where its
   * envelope will be a little ahead — the envelope's straight lines, followed within one tick. The
   * export renders the breakpoints exactly (render.ts).
   */
  rideAutomation(): void {
    if (!this.studio.clock.playing) return;
    // APPEND the next stretch of the envelope after what is already planned — never cancel a ramp in
    // progress (Web Audio reverts a cancelled ramp to the event BEFORE it: measured as dips at the
    // corners). Each window ramps through its breakpoints at their exact times and ends at the level at
    // t1. A song edit (mixLanes) clears the plan, and the next tick starts afresh.
    const t1 = this.ctx.currentTime + 0.25;
    const ms1 = this.serverAtCtx(t1);
    for (const l of this.studio.lanes) {
      const s = this.laneStrips.get(l.id);
      if (!s) continue;
      for (const param of ["gain", "pan"] as const) {
        if (param === "gain" ? !l.autoGain || l.autoOff : !l.autoPan || l.autoPanOff) continue;
        const g = param === "gain" ? s.gain.gain : s.pan.pan;
        const at = (ms: number) => (param === "gain" ? this.studio.laneLevelAt(l.id, ms) : this.studio.lanePanAt(l.id, ms));
        const key = `${l.id}:${param}`;
        let t0 = this.autoUntil.get(key) ?? 0;
        if (t0 < this.ctx.currentTime + 0.01) {
          // Nothing planned ahead: start the plan from here, at the envelope's value.
          t0 = this.ctx.currentTime + 0.02;
          const v0 = at(this.serverAtCtx(t0));
          if (v0 === null) continue;
          g.cancelScheduledValues(t0);
          g.setValueAtTime(v0, t0);
        }
        if (t0 >= t1) continue;
        const ms0 = this.serverAtCtx(t0);
        const v1 = at(ms1);
        if (v1 === null) continue;
        for (const [ms, v] of this.studio.laneAutoEvents(l.id, ms0, ms1, param)) if (ms > ms0) g.linearRampToValueAtTime(v, t0 + (ms - ms0) / 1000);
        g.linearRampToValueAtTime(v1, t1);
        this.autoUntil.set(key, t1);
      }
    }
  }

  mixLanes(): void {
    this.autoUntil.clear(); // the song changed: the automation plan starts afresh on the next tick
    const t = this.ctx.currentTime;
    const ms = this.serverAtCtx(t);
    const levels = new Map(this.studio.lanes.map((l) => [l.id, { gain: this.studio.laneLevelAt(l.id, ms) ?? 0, pan: this.studio.lanePanAt(l.id, ms) ?? l.pan }]));
    for (const [id, s] of this.laneStrips) {
      const m = levels.get(id);
      if (!m) {
        s.gain.disconnect();
        s.pan.disconnect();
        this.laneStrips.delete(id);
        continue;
      }
      s.gain.gain.setTargetAtTime(m.gain, t, 0.012);
      s.pan.pan.setTargetAtTime(m.pan, t, 0.012);
      // Re-routed: move the strip's output (sounding voices go with it — they feed the strip).
      const out = this.studio.lanes.find((l) => l.id === id)?.out ?? "master";
      if (out !== s.out) {
        s.pan.disconnect();
        s.pan.connect(this.laneDest(out));
        s.out = out;
      }
    }
  }
}
