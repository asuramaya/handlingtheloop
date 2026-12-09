// RENDER — export the song as an audio file (operator ruling 18bde40f: "finished song should export and
// save as audio file").
//
// The song is rendered OFFLINE (faster than real time, no dropouts) from THIS board's bakes, with the
// very same per-hit math live playback uses (studio.ts voicePlan) — so the file is what you hear. Every
// block must be baked here first: a render never silently drops a block the way live playback is
// allowed to (readiness gates the EXPORT, never the clock). Rendering is a local action — each person
// exports their own file of the shared song — so it has no wire form.
//
// Pure apart from the injected context factory, so the scheduling is testable without audio.

import { bpmAt, msAtTick, ticksPerBar, type SongClockState } from "../clock/songClock";
import { splitHit, tempoCuts } from "./tempo";
import { type Block, blockEvents } from "./block";
import type { SourceRef } from "./source";
import { edgeFades, FADE_SEC, padClipHits, voicePlan } from "./studio";
import type { PatternView } from "./arrangement";
import { playable } from "./playable";
import type { WarpMarkers } from "./warp";

/** The slice of OfflineAudioContext this needs (structural, so tests can fake it). */
export interface RenderContext {
  readonly destination: AudioNode;
  createBufferSource(): AudioBufferSourceNode;
  createGain(): GainNode;
  /** Optional (a fake may omit it): without it, pan is not rendered. */
  createStereoPanner?(): StereoPannerNode;
  startRendering(): Promise<AudioBuffer>;
}

export interface RenderInput {
  blocks: readonly Block[];
  /** Pad clips (recorded performances), placed by the SAME padClipHits live playback uses. */
  patterns?: readonly PatternView[];
  /** Each track's effective mix (laneLevels: mute and solo folded in). Absent = unity, centre. */
  mix?: ReadonlyMap<string, { gain: number; pan: number }>;
  /** Volume AUTOMATION per track: [seconds, level] breakpoints, ridden by the track's strip. */
  auto?: ReadonlyMap<string, readonly [number, number][]>;
  /** PAN automation per track: [seconds, pan] breakpoints. */
  autoPan?: ReadonlyMap<string, readonly [number, number][]>;
  /** The song's time axis: its tempo map (a song whose tempo changes renders them). */
  clock: Pick<SongClockState, "timeSig" | "tempoMap">;
  /** Unused (the tempo comes from `clock`); kept so older callers still type-check. */
  bpm?: number;
  voiceOf: (source: SourceRef) => AudioBuffer | null;
  /** Audio clips' warps at this tempo (studio.ts voice does the same substitution live). */
  warpedOf?: (source: SourceRef, srcBpm: number, bpm: number, markers?: WarpMarkers) => AudioBuffer | null;
  sampleRate?: number;
  /** Extra seconds after the last block (a tail for reverb / release). */
  tailSec?: number;
  makeContext: (channels: number, length: number, sampleRate: number) => RenderContext;
  /** Ready the context before anything is built on it (register the effects' worklet modules). */
  prepare?: (ctx: RenderContext) => Promise<void>;
  /** A track routed through a deck's rack (LaneOut): the effects chain its strip runs through, built
   *  on the render's context — or null for a track on the song bus. */
  laneChain?: (lane: string, ctx: RenderContext) => { input: AudioNode; output: AudioNode } | null;
}

export type RenderResult = { ok: true; buffer: AudioBuffer; seconds: number } | { ok: false; missing: SourceRef[] };

/** The song's length: from bar 1 to the end of its last block, rounded up to a whole bar. */
export function songEndTick(blocks: readonly Block[], clock: Pick<SongClockState, "timeSig">, patterns: readonly PatternView[] = []): number {
  const end = [...blocks, ...patterns].reduce((m, b) => Math.max(m, b.startTick + b.lengthTicks), 0);
  const bar = ticksPerBar(clock.timeSig as SongClockState["timeSig"]);
  return Math.ceil(end / bar) * bar;
}

export async function renderSong(input: RenderInput): Promise<RenderResult> {
  const { blocks, clock } = input;
  const missing: SourceRef[] = [];
  const seen = new Set<string>();
  const need = [...blocks.map((b) => b.source), ...(input.patterns ?? []).flatMap((p) => Object.values(p.kit).map((k) => k.source))];
  for (const src of need) {
    const k = JSON.stringify(src);
    if (!seen.has(k) && !input.voiceOf(src)) missing.push(src);
    seen.add(k);
  }
  if (missing.length) return { ok: false, missing };

  const sr = input.sampleRate ?? 48000;
  const endTick = songEndTick(blocks, input.clock, input.patterns);
  // Song time through the TEMPO MAP (tempo.ts): a song whose tempo changes renders its changes.
  const secAt = (tick: number) => msAtTick(clock, tick) / 1000;
  const seconds = secAt(endTick) + (input.tailSec ?? 0);
  const ctx = input.makeContext(2, Math.max(1, Math.ceil(seconds * sr)), sr);
  await input.prepare?.(ctx);
  // The timeline as it SOUNDS: where clips overlap, the one placed last wins (playable.ts) — exactly
  // what live playback plays. (The launcher is a performance; the file is the arrangement.)
  const pl = playable({ regions: blocks, patterns: input.patterns ?? [], session: [], lanes: [] }, 0, endTick, { arrangementOnly: true });
  const byId = new Map(pl.regions.map((b) => [b.id, b]));
  // An audio hit across a tempo change is cut there, as live playback cuts it (studio.ts hits).
  const cuts = tempoCuts(clock.tempoMap, ticksPerBar(clock.timeSig as SongClockState["timeSig"]), 0, endTick);
  const hits = [
    ...blockEvents(pl.regions, 0, endTick).flatMap((e) => splitHit({ tick: e.tick, maxTicks: e.maxTicks, into: e.into, block: byId.get(e.blockId)! }, cuts)),
    ...padClipHits(pl.pads, 0, endTick),
  ];
  // One strip per track, as live playback has: level, then pan, into the mix.
  const strips = new Map<string, AudioNode>();
  const stripOf = (lane: string): AudioNode => {
    let s = strips.get(lane);
    if (!s) {
      const m = input.mix?.get(lane) ?? { gain: 1, pan: 0 };
      const g = ctx.createGain();
      // Routed through a deck's rack: the strip lands on its chain, the chain on the mix.
      const fx = input.laneChain?.(lane, ctx) ?? null;
      const dest: AudioNode = fx ? fx.input : ctx.destination;
      if (fx) fx.output.connect(ctx.destination);
      g.gain.value = m.gain;
      const env = input.auto?.get(lane);
      if (env?.length && m.gain > 0) {
        // The envelope's breakpoints, exactly: flat before the first, straight lines between.
        g.gain.setValueAtTime(env[0][1], 0);
        for (const [sec, v] of env) g.gain.linearRampToValueAtTime(v, sec);
      }
      const p = ctx.createStereoPanner?.();
      if (p) {
        p.pan.value = m.pan;
        const pe = input.autoPan?.get(lane);
        if (pe?.length) {
          p.pan.setValueAtTime(pe[0][1], 0);
          for (const [sec, v] of pe) p.pan.linearRampToValueAtTime(v, sec);
        }
        g.connect(p).connect(dest);
      } else g.connect(dest);
      strips.set(lane, (s = g));
    }
    return s;
  };
  for (const e of hits) {
    let block = e.block;
    if (input.mix && (input.mix.get(block.lane)?.gain ?? 1) === 0) continue; // muted / not soloed
    let buf = input.voiceOf(block.source)!;
    if (block.srcBpm && !block.id.includes("~")) {
      const w = input.warpedOf?.(block.source, block.srcBpm, bpmAt(clock, e.tick), block.warp);
      if (w) {
        buf = w;
        block = { ...block, srcBpm: undefined, warp: undefined };
      }
    }
    const into = e.into ?? 0; // a left-trimmed block's first hit starts into its content
    const plan = voicePlan(block, into + e.maxTicks, into, bpmAt(clock, e.tick), buf.duration);
    if (!plan) continue;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = plan.rate;
    for (const [s, r] of plan.steps ?? []) src.playbackRate.setValueAtTime?.(r, secAt(e.tick) + s);
    const g = ctx.createGain();
    const level = block.gain ?? 1;
    const t0 = secAt(e.tick);
    const len = plan.lenSec;
    const F = Math.min(FADE_SEC, len / 2);
    // The same edge fades live playback makes (studio.ts edgeFades): the file is what you hear.
    const f = edgeFades(plan.offsetSec, plan.durSec, buf.duration);
    if (f.in || f.out) {
      g.gain.setValueAtTime(f.in ? 0 : level, t0);
      if (f.in) g.gain.linearRampToValueAtTime(level, t0 + F);
      if (f.out) {
        g.gain.setValueAtTime(level, t0 + len - F);
        g.gain.linearRampToValueAtTime(0, t0 + len);
      }
    } else g.gain.value = level;
    src.connect(g).connect(stripOf(block.lane));
    src.start(t0, plan.offsetSec, plan.durSec);
  }
  return { ok: true, buffer: await ctx.startRendering(), seconds };
}
