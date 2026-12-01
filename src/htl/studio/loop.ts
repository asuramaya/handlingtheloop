// THE LOOP BRACE — Ableton's Arrangement Loop (Live 12 manual §6.6: the section between the brace's
// ends plays "repeatedly"), as a FUNCTION, like the rest of the transport (§6 I3).
//
// ★ SONG TIME STAYS LINEAR. The clock, the scheduler and the launcher run on T, the transport's own
// ticks, which never jump. Only the ARRANGEMENT POSITION wraps: once T passes the brace's end it reads
// start + (T − start) mod length. So a scheduler window [T0, T1) is cut into PASSES — stretches over
// which the arrangement position is T minus a whole number of loop lengths — and each pass plays the
// arrangement shifted by that much. Every board computes the same passes from the same setpoint, and a
// loop never needs a message at the wrap.
//
// A transport anchored at or after the brace's end does not loop (Live: the playhead is past it). A
// brace edited while playing re-anchors the transport in the same op (studio.ts), so the music keeps
// its place instead of jumping to wherever the new brace would put the old anchor.

export interface LoopBrace {
  on: boolean;
  start: number;
  end: number;
}

/** Whether the brace loops a transport anchored at `anchorTick`. */
export const looping = (loop: LoopBrace | null, anchorTick: number): loop is LoopBrace => !!loop && loop.on && loop.end > loop.start && anchorTick < loop.end;

/** The arrangement position at song time `t`. */
export function posOf(t: number, loop: LoopBrace | null, anchorTick: number): number {
  if (!looping(loop, anchorTick) || t < loop.end) return t;
  const len = loop.end - loop.start;
  return loop.start + ((((t - loop.start) % len) + len) % len);
}

/** One pass: song time [t0, t1) plays arrangement [t0 − shift, t1 − shift). */
export interface Pass {
  t0: number;
  t1: number;
  shift: number;
}

/** Song time [t0, t1) cut where the loop wraps. Without a loop: one pass, shift 0. */
export function passes(t0: number, t1: number, loop: LoopBrace | null, anchorTick: number): Pass[] {
  if (!(t1 > t0)) return [];
  if (!looping(loop, anchorTick) || t1 <= loop.end) return [{ t0, t1, shift: 0 }];
  const len = loop.end - loop.start;
  const out: Pass[] = [];
  let a = t0;
  if (a < loop.end) {
    out.push({ t0: a, t1: loop.end, shift: 0 });
    a = loop.end;
  }
  // Pass k (k ≥ 1) covers [end + (k−1)·len, end + k·len), shifted by k·len.
  let k = Math.floor((a - loop.end) / len) + 1;
  while (a < t1) {
    const b = Math.min(t1, loop.end + k * len);
    out.push({ t0: a, t1: b, shift: k * len });
    a = b;
    k++;
  }
  return out;
}
