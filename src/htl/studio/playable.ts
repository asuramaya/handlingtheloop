// PLAYABLE — what actually sounds in a window of the song, as plain blocks (session.ts explains why).
//
// The arrangement and the launcher are two DESCRIPTIONS; the scheduler, the chase and the export know
// one thing — blocks with a content offset. So everything is reduced to that:
//  - an arrangement clip partly covered by one placed later becomes its visible PIECES (same content,
//    shifted offset), and so does a track's arrangement while the launcher overrides it;
//  - a launched session clip becomes a VIRTUAL block for each stretch it plays (its phase origin folded
//    into the offset), wherever its follow actions lead.
// Pure: the same document and window give the same blocks on every board.

import type { LaneView, PatternView, SessionClipView } from "./arrangement";
import type { Block } from "./block";
import { overrideWindows, type Placed, type Segment, segments, type SlotClip, visiblePieces } from "./session";

/** A session clip that plays "until something changes it" gets this length (stable, so its id is). */
export const OPEN_END = 2 ** 40;

export interface PlayableInput {
  regions: readonly Block[];
  patterns: readonly PatternView[];
  session: readonly SessionClipView[];
  lanes: readonly Pick<LaneView, "id" | "play">[];
}

export interface Playable {
  regions: Block[];
  pads: PatternView[];
  /** Each launcher-driven track's segments in the window. */
  segs: Map<string, Segment[]>;
}

export function playable(inp: PlayableInput, from: number, to: number, opts: { arrangementOnly?: boolean } = {}): Playable {
  const segs = new Map<string, Segment[]>();
  const muted = new Map<string, [number, number][]>();
  const slotClips = new Map<string, SlotClip[]>();
  if (!opts.arrangementOnly) {
    for (const c of inp.session) {
      if (!slotClips.has(c.lane)) slotClips.set(c.lane, []);
      slotClips.get(c.lane)!.push(c);
    }
    for (const l of inp.lanes) {
      if (!l.play) continue;
      const s = segments(l.play, slotClips.get(l.id) ?? [], from, to);
      segs.set(l.id, s);
      muted.set(l.id, overrideWindows(s));
    }
  }
  const placed: Placed[] = [...inp.regions, ...inp.patterns].map((b) => ({ id: b.id, lane: b.lane, startTick: b.startTick, lengthTicks: b.lengthTicks, z: b.z ?? "" }));
  const pieces = visiblePieces(placed, muted);
  const regions: Block[] = [];
  const pads: PatternView[] = [];
  for (const b of inp.regions) for (const f of fragments(b, pieces.get(b.id) ?? [], from, to)) regions.push(f);
  for (const p of inp.patterns) for (const f of fragments(p, pieces.get(p.id) ?? [], from, to)) pads.push(f);

  // The launcher: each stretch a clip plays becomes a block that starts there, phase-aligned.
  const byId = new Map(inp.session.map((c) => [c.id, c]));
  for (const [lane, ss] of segs) {
    for (const s of ss) {
      if (s.kind !== "clip" || !s.clip) continue;
      const c = byId.get(s.clip);
      if (!c || c.lane !== lane) continue;
      const v = {
        id: `s:${c.id}:${s.start}:${s.origin}`,
        lane,
        startTick: s.start,
        lengthTicks: Number.isFinite(s.end) ? s.end - s.start : OPEN_END,
        loopTicks: c.loopTicks,
        offsetTicks: (c.offsetTicks ?? 0) + (s.start - s.origin),
      };
      if (c.kind === "audio") regions.push({ ...v, source: c.source, gain: c.gain, srcBpm: c.srcBpm });
      else pads.push({ ...v, kit: c.kit, notes: c.notes, name: c.name });
    }
  }
  return { regions, pads, segs };
}

/**
 * A placed clip cut to its visible pieces in [from, to) — each piece the same content, offset to where
 * it begins. The piece that starts where the clip starts keeps the clip's own id (so a clip that only
 * gets SHORTER keeps sounding the same voice, cut where its piece now ends).
 */
function fragments<T extends { id: string; startTick: number; lengthTicks: number; offsetTicks?: number }>(b: T, pieces: readonly [number, number][], from: number, to: number): T[] {
  const out: T[] = [];
  for (const [a, e] of pieces) {
    if (e <= from || a >= to) continue;
    if (a === b.startTick && e === b.startTick + b.lengthTicks) out.push(b);
    else out.push({ ...b, id: a === b.startTick ? b.id : `${b.id}#${a}`, startTick: a, lengthTicks: e - a, offsetTicks: (b.offsetTicks ?? 0) + (a - b.startTick) });
  }
  return out;
}
