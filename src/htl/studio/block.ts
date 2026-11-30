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

export interface Block {
  readonly id: string;
  readonly lane: string;
  /** Where the block starts on the song grid, in SongClock ticks. */
  readonly startTick: number;
  /** How long the block occupies the lane, in ticks. */
  readonly lengthTicks: number;
  /** If set, the source repeats every `loopTicks` within the block's length (a 1-bar loop over 4 bars). */
  readonly loopTicks?: number;
  readonly source: SourceRef;
  readonly gain?: number;
  /** The SOURCE track's tempo where the region was taken. Played at songBpm / srcBpm (varispeed, the
   *  way region pads tempo-sync; BAKE_FORMAT 1 stores the raw region). Absent = play at original speed. */
  readonly srcBpm?: number;
}

export interface BlockEvent extends ClockEvent {
  readonly blockId: string;
  readonly lane: string;
  readonly source: SourceRef;
  /** Ticks remaining in the block from this hit — the most a voice may sound before the block ends. */
  readonly maxTicks: number;
}

/** Every hit of every block that starts in [fromTick, toTick), with loop repeats expanded. Pure. */
export function blockEvents(blocks: readonly Block[], fromTick: number, toTick: number): BlockEvent[] {
  const out: BlockEvent[] = [];
  for (const b of blocks) {
    if (!(b.lengthTicks > 0)) continue;
    const end = b.startTick + b.lengthTicks;
    if (end <= fromTick || b.startTick >= toTick) continue;
    const step = b.loopTicks && b.loopTicks > 0 ? b.loopTicks : b.lengthTicks;
    // First repeat at or after fromTick, without walking from the block start.
    const k0 = Math.max(0, Math.ceil((fromTick - b.startTick) / step));
    for (let t = b.startTick + k0 * step; t < end && t < toTick; t += step) {
      out.push({ id: `block:${b.id}@${t}`, tick: t, blockId: b.id, lane: b.lane, source: b.source, maxTicks: Math.min(step, end - t) });
    }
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
