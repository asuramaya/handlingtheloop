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

import { PPQ, ticksPerBar, type SongClockState } from "../clock/songClock";
import { type Block, blockEvents } from "./block";
import type { SourceRef } from "./source";
import { voicePlan } from "./studio";

/** The slice of OfflineAudioContext this needs (structural, so tests can fake it). */
export interface RenderContext {
  readonly destination: AudioNode;
  createBufferSource(): AudioBufferSourceNode;
  createGain(): GainNode;
  startRendering(): Promise<AudioBuffer>;
}

export interface RenderInput {
  blocks: readonly Block[];
  clock: Pick<SongClockState, "timeSig" | "tempoMap">;
  bpm: number;
  voiceOf: (source: SourceRef) => AudioBuffer | null;
  sampleRate?: number;
  /** Extra seconds after the last block (a tail for reverb / release). */
  tailSec?: number;
  makeContext: (channels: number, length: number, sampleRate: number) => RenderContext;
}

export type RenderResult = { ok: true; buffer: AudioBuffer; seconds: number } | { ok: false; missing: SourceRef[] };

/** The song's length: from bar 1 to the end of its last block, rounded up to a whole bar. */
export function songEndTick(blocks: readonly Block[], clock: Pick<SongClockState, "timeSig">): number {
  const end = blocks.reduce((m, b) => Math.max(m, b.startTick + b.lengthTicks), 0);
  const bar = ticksPerBar(clock.timeSig as SongClockState["timeSig"]);
  return Math.ceil(end / bar) * bar;
}

export async function renderSong(input: RenderInput): Promise<RenderResult> {
  const { blocks, bpm } = input;
  const missing: SourceRef[] = [];
  const seen = new Set<string>();
  for (const b of blocks) {
    const k = JSON.stringify(b.source);
    if (!seen.has(k) && !input.voiceOf(b.source)) missing.push(b.source);
    seen.add(k);
  }
  if (missing.length) return { ok: false, missing };

  const sr = input.sampleRate ?? 48000;
  const endTick = songEndTick(blocks, input.clock);
  const secPerTick = 60 / bpm / PPQ;
  const seconds = endTick * secPerTick + (input.tailSec ?? 0);
  const ctx = input.makeContext(2, Math.max(1, Math.ceil(seconds * sr)), sr);
  for (const e of blockEvents(blocks, 0, endTick)) {
    const block = blocks.find((b) => b.id === e.blockId)!;
    const buf = input.voiceOf(block.source)!;
    const plan = voicePlan(block, e.maxTicks, 0, bpm, buf.duration);
    if (!plan) continue;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = plan.rate;
    const g = ctx.createGain();
    g.gain.value = block.gain ?? 1;
    src.connect(g).connect(ctx.destination);
    src.start(e.tick * secPerTick, plan.offsetSec, plan.durSec);
  }
  return { ok: true, buffer: await ctx.startRendering(), seconds };
}
