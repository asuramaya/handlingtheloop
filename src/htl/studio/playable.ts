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
import { warpKey } from "./warp";
import { overrideWindows, type Placed, type Segment, segments, type SlotClip, visiblePieces } from "./session";
import { type LoopBrace, looping, passes } from "./loop";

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

export interface PlayableOpts {
  /** The timeline only (the export): no launcher. */
  arrangementOnly?: boolean;
  /** The ARRANGEMENT LOOP (loop.ts) and the transport's anchor tick: [from, to) is SONG time, and the
   *  timeline is played pass by pass, each shifted by whole loop lengths. */
  loop?: { brace: LoopBrace | null; anchorTick: number };
  /** Performance time − song time (studio.ts): the launcher runs on performance time. */
  perfOffset?: number;
}

export function playable(inp: PlayableInput, from: number, to: number, opts: PlayableOpts = {}): Playable {
  const segs = new Map<string, Segment[]>();
  const muted = new Map<string, [number, number][]>();
  const slotClips = new Map<string, SlotClip[]>();
  if (!opts.arrangementOnly) {
    for (const c of inp.session) {
      if (!slotClips.has(c.lane)) slotClips.set(c.lane, []);
      slotClips.get(c.lane)!.push(c);
    }
    // The launcher runs on PERFORMANCE time (song time + D); its windows come back into song time.
    const D = opts.perfOffset ?? 0;
    for (const l of inp.lanes) {
      if (!l.play) continue;
      const s = segments(l.play, slotClips.get(l.id) ?? [], from + D, to + D);
      segs.set(l.id, s);
      muted.set(
        l.id,
        overrideWindows(s).map(([a, b]) => [a - D, b - D] as [number, number]),
      );
    }
  }
  const regions: Block[] = [];
  const pads: PatternView[] = [];
  const brace = opts.loop?.brace ?? null;
  const anchor = opts.loop?.anchorTick ?? 0;
  const loops = looping(brace, anchor);
  const lanesWith = new Set([...inp.regions, ...inp.patterns].map((b) => b.lane));
  for (const ps of passes(from, to, brace, anchor)) {
    // This pass plays the timeline over [t0 − shift, t1 − shift). While looping, the timeline is never
    // heard past the brace's end, and after a wrap never before its start (a clip that spans the start
    // is cut there, so it re-enters — mid-content — on every pass). The launcher's windows are song
    // time: shifted into this pass's timeline.
    const m = new Map<string, [number, number][]>();
    for (const lane of lanesWith) {
      const w: [number, number][] = (muted.get(lane) ?? []).map(([a, b]) => [a - ps.shift, b - ps.shift]);
      if (loops) {
        w.push([brace!.end, Infinity]);
        if (ps.shift > 0) w.push([-Infinity, brace!.start]);
      }
      m.set(lane, w);
    }
    const placed: Placed[] = [...inp.regions, ...inp.patterns].map((b) => ({ id: b.id, lane: b.lane, startTick: b.startTick, lengthTicks: b.lengthTicks, z: b.z ?? "" }));
    const pieces = visiblePieces(placed, m);
    const shifted = <T extends { id: string; startTick: number }>(b: T): T => (ps.shift ? { ...b, id: `${b.id}^${ps.shift}`, startTick: b.startTick + ps.shift } : b);
    for (const b of inp.regions) for (const f of fragments(b, pieces.get(b.id) ?? [], ps.t0 - ps.shift, ps.t1 - ps.shift)) regions.push(shifted(f));
    for (const p of inp.patterns) for (const f of fragments(p, pieces.get(p.id) ?? [], ps.t0 - ps.shift, ps.t1 - ps.shift)) pads.push(shifted(f));
  }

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
        startTick: s.start - (opts.perfOffset ?? 0),
        lengthTicks: Number.isFinite(s.end) ? s.end - s.start : OPEN_END,
        loopTicks: c.loopTicks,
        offsetTicks: (c.offsetTicks ?? 0) + (s.start - s.origin),
        // In performance time: unchanged by a seek or a loop wrap of the arrangement.
        sig: JSON.stringify(["s", c.id, s.start, s.origin, c.loopTicks, c.offsetTicks, c.kind === "audio" ? [c.source, c.gain, c.srcBpm, warpKey(c.warp)] : c.kit]),
      };
      if (c.kind === "audio") regions.push({ ...v, source: c.source, gain: c.gain, srcBpm: c.srcBpm, warp: c.warp });
      else pads.push({ ...v, kit: c.kit, notes: c.notes, name: c.name, groove: c.groove });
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
