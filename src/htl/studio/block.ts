// BLOCKS — the arrangement's unit: a source placed on a lane at a bar (docs/daw-layer.md §3.1).
//
// A block is pure control data (§6 I1) with a STABLE id (§6 I2): edits are absolute setpoints on
// `block/<id>`, never deltas. It carries its own SourceRef (§3.2), so it plays whatever is loaded.
//
// blockEvents() turns placed blocks into scheduler events. Event ids are derived from the block id
// and the repeat's tick, so re-planning a window never double-fires (the scheduler's exactly-once
// guard keys on them), and an edit that moves a block yields NEW ids — the old hits are withdrawn by
// the scheduler's reset and the new ones planned, with nothing in between.

import type { ClockEvent } from "../clock/scheduler";
import type { SourceRef } from "./source";
import type { WarpMarkers } from "./warp";

export interface Block {
  readonly id: string;
  readonly lane: string;
  /** Where the block starts on the song grid, in SongClock ticks. */
  readonly startTick: number;
  /** How long the block occupies the lane, in ticks. */
  readonly lengthTicks: number;
  /** If set, the source repeats every `loopTicks` within the block's length (a 1-bar loop over 4 bars). */
  readonly loopTicks?: number;
  /**
   * Where in its CONTENT the block begins, in ticks (a left-edge trim). The content keeps its place on
   * the grid: trimming the left edge in by a beat starts the block a beat later AND a beat into its
   * audio, so what is left does not move. Looping blocks wrap it into [0, loopTicks).
   */
  readonly offsetTicks?: number;
  readonly source: SourceRef;
  readonly gain?: number;
  /** PITCH, in semitones (fractions = cents): VARISPEED — up is faster and higher, as a sampler pitches
   *  (the sample editor). On a pad hit it is the pad's pitch. */
  readonly pitch?: number;
  /** The SOURCE track's tempo where the region was taken. Played at songBpm / srcBpm (varispeed, the
   *  way region pads tempo-sync; BAKE_FORMAT 1 stores the raw region). Absent = play at original speed. */
  readonly srcBpm?: number;
  /** WARP MARKERS (warp.ts): moments of the audio pinned to content ticks — the map from the audio to
   *  the grid bends at each. Absent = a straight line at srcBpm. Only with srcBpm. */
  readonly warp?: WarpMarkers;
  /** Placement order: the clip placed last is on top where clips overlap (session.ts visiblePieces). */
  readonly z?: string;
  /** A voice signature that overrides the computed one: a launched clip's is in PERFORMANCE time, so a
   *  seek of the arrangement (which moves its song-time start) leaves its voice alone. */
  readonly sig?: string;
}

export interface BlockEvent extends ClockEvent {
  readonly blockId: string;
  readonly lane: string;
  readonly source: SourceRef;
  /** Ticks from this hit to where its voice must stop (the next repeat, or the block's end). */
  readonly maxTicks: number;
  /** Ticks INTO the content this hit starts at (> 0 only for the first hit of a left-trimmed block). */
  readonly into: number;
}

/** A block's loop step (Infinity = it does not repeat) and its offset, wrapped into one step. */
export function blockPhase(b: Pick<Block, "loopTicks" | "offsetTicks">): { step: number; offset: number } {
  const step = b.loopTicks && b.loopTicks > 0 ? b.loopTicks : Infinity;
  const off = b.offsetTicks ?? 0;
  return { step, offset: Number.isFinite(step) ? ((off % step) + step) % step : Math.max(0, off) };
}

/**
 * The hit sounding at `tick` inside block `b` (the chase's question): its start tick, how far into the
 * content it starts, and how long it may sound. Null outside the block.
 */
export function blockHitAt(b: Block, tick: number): { tick: number; into: number; maxTicks: number } | null {
  const end = b.startTick + b.lengthTicks;
  if (tick < b.startTick || tick >= end) return null;
  const { step, offset } = blockPhase(b);
  const cs = b.startTick - offset; // where the content's tick 0 lands, for the first (partial) repeat
  if (!Number.isFinite(step) || tick < cs + step) return { tick: b.startTick, into: offset, maxTicks: Math.min(cs + step, end) - b.startTick };
  const t = cs + Math.floor((tick - cs) / step) * step;
  return { tick: t, into: 0, maxTicks: Math.min(step, end - t) };
}

/**
 * Every hit of every block that starts in [fromTick, toTick), with loop repeats expanded. Pure. A
 * left-trimmed block's first hit starts INTO its content; every later hit is a whole repeat.
 */
export function blockEvents(blocks: readonly Block[], fromTick: number, toTick: number): BlockEvent[] {
  const out: BlockEvent[] = [];
  for (const b of blocks) {
    if (!(b.lengthTicks > 0)) continue;
    const end = b.startTick + b.lengthTicks;
    if (end <= fromTick || b.startTick >= toTick) continue;
    const { step, offset } = blockPhase(b);
    const cs = b.startTick - offset;
    const push = (t: number, into: number, maxTicks: number) => out.push({ id: `block:${b.id}@${t}`, tick: t, blockId: b.id, lane: b.lane, source: b.source, maxTicks, into });
    if (b.startTick >= fromTick) push(b.startTick, offset, Math.min(cs + step, end) - b.startTick);
    if (!Number.isFinite(step)) continue;
    // Later repeats at or after fromTick, without walking from the block start.
    const k0 = Math.max(1, Math.ceil((fromTick - cs) / step));
    for (let t = cs + k0 * step; t < end && t < toTick; t += step) push(t, 0, Math.min(step, end - t));
  }
  return out.sort((x, y) => x.tick - y.tick || (x.id < y.id ? -1 : 1));
}

/** Distinct sources an arrangement needs — what Baker.warm() should be given. */
export function sourcesOf(blocks: readonly Block[]): SourceRef[] {
  const seen = new Set<string>();
  const out: SourceRef[] = [];
  for (const b of blocks) {
    const id = JSON.stringify([b.source.videoId, b.source.start, b.source.end, b.source.stems ?? null]);
    if (!seen.has(id)) (seen.add(id), out.push(b.source));
  }
  return out;
}
