// SESSION — Ableton's clip launcher (Session View), engineered for a room (docs/daw-layer.md §3.6).
//
// Research basis: Ableton Live 12 manual, ch. 7 "Session View" and ch. 16 "Launching Clips":
//  - each track plays ONE clip at a time; launching a clip replaces what that track plays;
//  - a launch waits for the next launch-quantization line (global, or the clip's own);
//  - LEGATO: the new clip takes over the play position of the one before it;
//  - FOLLOW ACTIONS: after a clip has played for its Follow Action Time (or its loop, "linked"), one of
//    two actions fires — A or B, by chance — Stop / Play Again / Previous / Next / First / Last / Any /
//    Other, within the clip's GROUP (adjacent filled slots of its track);
//  - a SCENE launches a whole row; an empty slot in it stops that track;
//  - a session clip OVERRIDES the arrangement on its track until BACK TO ARRANGEMENT;
//  - ARRANGEMENT RECORD writes what was launched into the arrangement as clips.
//
// ★ THE CLEVER PART: NOTHING HERE IS A STREAM. In Ableton the launcher is runtime state in one process.
// Here, what every track plays at any tick is a PURE FUNCTION of one setpoint per track (`play`): the
// last launch (its clip, its quantized tick, its phase origin, its random SEED) plus what was playing
// before it (for the window between press and launch line). So:
//  - a launch is ONE op; every board computes the same playback from it, late joiners included (§6 I3);
//  - FOLLOW ACTIONS NEED NO MESSAGES. "Random" is a deterministic PRNG seeded by the launch, so every
//    board rolls the same dice and walks the same chain of clips, forever, from one setpoint;
//  - LEGATO is arithmetic on the phase origin; ARRANGEMENT RECORD is evaluating the function over the
//    recorded span and writing the result down as clips.
//
// And the ARRANGEMENT's own rule — one clip at a time per track — is RESOLVED, not ENFORCED: overlapping
// clips are kept whole, and the clip placed last wins where they overlap (z = its placement stamp). The
// covered parts are simply not played (they are FRAGMENTED into visible pieces, each a block with a
// content offset). Ableton destroys the covered part; here moving the top clip away reveals what was
// underneath, and two people dropping clips on one spot converge by stamp with no conflict to repair.

import { PPQ } from "../clock/songClock";

export type FollowAction = "none" | "stop" | "again" | "prev" | "next" | "first" | "last" | "any" | "other";
export const FOLLOW_ACTIONS: readonly FollowAction[] = ["none", "stop", "again", "prev", "next", "first", "last", "any", "other"];

export type LaunchMode = "trigger" | "gate" | "toggle" | "repeat";

/** How a clip launches. `quant`: "global" (the song's), 0 (none: at once), or a step in ticks. */
export interface LaunchSettings {
  mode: LaunchMode;
  quant: "global" | number;
  legato: boolean;
  follow: FollowSettings | null;
}
export interface FollowSettings {
  a: FollowAction;
  b: FollowAction;
  /** Chance of A, 0–100 (B gets the rest). */
  chanceA: number;
  /** LINKED: fire after `times` plays of the clip's loop. Unlinked: after `ticks`. */
  linked: boolean;
  times: number;
  ticks: number;
}

export const DEFAULT_LAUNCH: LaunchSettings = { mode: "trigger", quant: "global", legato: false, follow: null };

export function normalizeLaunch(v: unknown): LaunchSettings {
  const o = (v && typeof v === "object" ? v : {}) as Partial<LaunchSettings>;
  const f = o.follow && typeof o.follow === "object" ? (o.follow as Partial<FollowSettings>) : null;
  const act = (x: unknown): FollowAction => (FOLLOW_ACTIONS.includes(x as FollowAction) ? (x as FollowAction) : "none");
  return {
    mode: o.mode === "gate" || o.mode === "toggle" || o.mode === "repeat" ? o.mode : "trigger",
    quant: typeof o.quant === "number" && o.quant >= 0 ? Math.round(o.quant) : "global",
    legato: o.legato === true,
    follow: f
      ? {
          a: act(f.a),
          b: act(f.b),
          chanceA: typeof f.chanceA === "number" ? Math.max(0, Math.min(100, f.chanceA)) : 100,
          linked: f.linked !== false,
          times: typeof f.times === "number" && f.times >= 1 ? Math.round(f.times) : 1,
          ticks: typeof f.ticks === "number" && f.ticks > 0 ? Math.round(f.ticks) : 4 * PPQ,
        }
      : null,
  };
}

/** The setpoint a track's launcher state is computed from. `clip: null` = stopped; `arr` = back to the arrangement. */
export interface PlayState {
  clip: string | null;
  arr?: boolean;
  /** The tick the change takes effect (a quantization line). */
  at: number;
  /** The tick the clip's content phase 0 sits at (= `at`, or the previous clip's for LEGATO). */
  origin: number;
  /** Seeds the follow-action dice: chosen by the board that launched, carried to every board. */
  seed: number;
  /**
   * REPEAT (Ableton's launch mode, held): the clip retriggers every `repeat` ticks from `at` — from its
   * top each time — until a release replaces this setpoint. 0/absent = it plays on.
   */
  repeat?: number;
}
export interface PlaySetpoint extends PlayState {
  /**
   * What was in effect until `at` (between the press and the launch line) — the WHOLE previous setpoint,
   * so a follow-action chain still running when you press keeps running, exactly, until the line.
   * Pruned when it was already in effect (its own past is history), so the chain stays a step or two deep.
   */
  prev: PlaySetpoint | null;
}

/** How deep a setpoint's `prev` chain may be (presses queued on top of queued presses). */
export const MAX_PREV_DEPTH = 4;

/** A track with no setpoint plays its arrangement. */
export const ARRANGEMENT: PlayState = { clip: null, arr: true, at: -Infinity, origin: 0, seed: 0 };

export function normalizePlay(v: unknown, depth = 0): PlaySetpoint | null {
  if (!v || typeof v !== "object" || depth > MAX_PREV_DEPTH) return null;
  const x = v as Partial<PlaySetpoint>;
  if (typeof x.at !== "number" || !Number.isFinite(x.at)) return null;
  return {
    clip: typeof x.clip === "string" ? x.clip : null,
    arr: x.arr === true,
    at: x.at,
    origin: typeof x.origin === "number" ? x.origin : x.at,
    seed: typeof x.seed === "number" ? x.seed >>> 0 : 0,
    ...(typeof x.repeat === "number" && x.repeat > 0 ? { repeat: Math.round(x.repeat) } : {}),
    prev: normalizePlay(x.prev, depth + 1),
  };
}

/**
 * The setpoint a press makes: `next` from tick `at`, and — until then — whatever `old` says, pruned to
 * what is still to come at `nowTick` (an old setpoint already in effect needs no past of its own).
 */
export function chain(next: PlayState, old: PlaySetpoint | null, nowTick: number, depth = 0): PlaySetpoint {
  const keep = (o: PlaySetpoint | null, d: number): PlaySetpoint | null => {
    if (!o || d >= MAX_PREV_DEPTH) return o && { ...o, prev: null };
    return { ...o, prev: o.at <= nowTick ? null : keep(o.prev, d + 1) };
  };
  return { ...next, prev: keep(old, depth) };
}

/** What the setpoint says is in effect at `tick` (before the launch line: what was playing before). */
export function effectiveAt(p: PlaySetpoint | null, tick: number): PlayState {
  if (!p) return ARRANGEMENT;
  if (tick >= p.at) return p;
  return effectiveAt(p.prev, tick);
}

/** The next launch line at or after `tick` for step `q` (0 = at once). */
export function launchTick(tick: number, q: number): number {
  if (!(q > 0)) return Math.ceil(tick);
  return Math.ceil(tick / q - 1e-9) * q;
}

// ── deterministic dice ──────────────────────────────────────────────────────────────────────────

/** A 32-bit mix (splitmix-ish): the same inputs give the same number on every board, every time. */
export function mix32(a: number, b: number): number {
  let h = (a ^ Math.imul(b + 0x9e3779b9, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}
/** A uniform number in [0, 1) for roll `k` of a launch seeded `seed`. */
export const roll = (seed: number, k: number): number => mix32(seed, k) / 4294967296;

// ── follow actions ─────────────────────────────────────────────────────────────────────────────

/** A session clip as the launcher needs it. */
export interface SlotClip {
  id: string;
  slot: number;
  loopTicks: number;
  launch: LaunchSettings;
}

/** The clips of `lane` grouped Ableton's way: adjacent filled slots form a group. */
export function groupOf(clips: readonly SlotClip[], id: string): SlotClip[] {
  const bySlot = new Map(clips.map((c) => [c.slot, c]));
  const me = clips.find((c) => c.id === id);
  if (!me) return [];
  let lo = me.slot;
  while (bySlot.has(lo - 1)) lo--;
  const out: SlotClip[] = [];
  for (let s = lo; bySlot.has(s); s++) out.push(bySlot.get(s)!);
  return out;
}

/**
 * What a follow action does: the next clip's id, `null` = stop, `undefined` = no action (keep playing).
 * `r` is a uniform roll in [0, 1) — the launch's dice, so every board picks the same "random" clip.
 */
export function followTarget(clips: readonly SlotClip[], id: string, action: FollowAction, r: number): string | null | undefined {
  if (action === "none") return undefined;
  if (action === "stop") return null;
  if (action === "again") return id;
  const g = groupOf(clips, id);
  const i = g.findIndex((c) => c.id === id);
  if (i < 0 || g.length === 0) return undefined;
  switch (action) {
    case "next":
      return g[(i + 1) % g.length].id;
    case "prev":
      return g[(i - 1 + g.length) % g.length].id;
    case "first":
      return g[0].id;
    case "last":
      return g[g.length - 1].id;
    case "any":
      return g[Math.floor(r * g.length)].id;
    case "other": {
      if (g.length === 1) return id;
      const k = Math.floor(r * (g.length - 1));
      return g[k >= i ? k + 1 : k].id;
    }
  }
  return undefined;
}

/** How long a clip plays before its follow action fires (null = it never does). */
export function followAfter(c: SlotClip): number | null {
  const f = c.launch.follow;
  if (!f || (f.a === "none" && f.b === "none")) return null;
  const t = f.linked ? c.loopTicks * f.times : f.ticks;
  return t > 0 ? t : null;
}

/** One stretch of a track's launcher timeline: a clip (with its phase origin), stopped, or the arrangement. */
export interface Segment {
  kind: "clip" | "stop" | "arr";
  clip?: string;
  start: number;
  /** Exclusive; Infinity = until something changes it. */
  end: number;
  origin: number;
}

/** The longest chain of follow actions evaluated in one query (a 1-bar chain over ~an hour). */
export const MAX_FOLLOW_STEPS = 4096;

/**
 * The track's launcher timeline over [from, to): the setpoint's previous state, then the launch, then —
 * clip by clip — wherever the follow actions lead. Pure: the same setpoint and clips give the same
 * segments on every board. Follow actions fire exactly at their time (Ableton: they bypass the global
 * quantization).
 */
export function segments(p: PlaySetpoint | null, clips: readonly SlotClip[], from: number, to: number): Segment[] {
  const out: Segment[] = [];
  walk(p, clips, from, to, Infinity, out);
  return merge(out);
}

function walk(p: PlaySetpoint | null, clips: readonly SlotClip[], from: number, to: number, cap: number, out: Segment[]): void {
  const byId = new Map(clips.map((c) => [c.id, c]));
  if (p && p.at > from) walk(p.prev, clips, from, Math.min(to, p.at), p.at, out); // what plays until the line
  const states: { st: PlayState; until: number }[] = p ? [{ st: p, until: cap }] : [{ st: ARRANGEMENT, until: cap }];
  for (const { st, until } of states) {
    const start = st.at;
    if (until <= from) continue;
    if (st.arr || st.clip === null) {
      push(out, { kind: st.arr ? "arr" : "stop", start, end: until, origin: 0 }, from, to);
      continue;
    }
    if (st.repeat && st.repeat > 0 && byId.has(st.clip)) {
      // REPEAT: a retrigger on every line from the launch, each from the clip's top.
      const q = st.repeat;
      for (let k = Math.max(0, Math.floor((from - st.at) / q)); st.at + k * q < Math.min(until, to); k++) {
        const a = st.at + k * q;
        push(out, { kind: "clip", clip: st.clip, start: a, end: Math.min(a + q, until), origin: a }, from, to);
      }
      continue;
    }
    // Walk the follow-action chain from this launch.
    let cur = byId.get(st.clip);
    let s = st.at;
    let origin = st.origin;
    let steps = 0;
    while (cur) {
      const after = followAfter(cur);
      const fire = after === null ? Infinity : s + after;
      const end = Math.min(fire, until);
      push(out, { kind: "clip", clip: cur.id, start: s, end, origin }, from, to);
      if (fire >= until || fire >= to || ++steps > MAX_FOLLOW_STEPS) break;
      const f = cur.launch.follow!;
      const r1 = roll(st.seed, steps * 2);
      const action = r1 * 100 < f.chanceA ? f.a : f.b;
      const target = followTarget(clips, cur.id, action, roll(st.seed, steps * 2 + 1));
      if (target === undefined) {
        // "No action": keep playing; and no further action may fire (Ableton).
        push(out, { kind: "clip", clip: cur.id, start: fire, end: until, origin }, from, to);
        break;
      }
      if (target === null) {
        push(out, { kind: "stop", start: fire, end: until, origin: 0 }, from, to);
        break;
      }
      const next = byId.get(target)!;
      origin = next.launch.legato ? origin : fire;
      s = fire;
      cur = next;
    }
    if (!cur && st.clip) push(out, { kind: "stop", start: st.at, end: until, origin: 0 }, from, to); // its clip was deleted
  }
}

function push(out: Segment[], s: Segment, from: number, to: number) {
  if (s.end <= from || s.start >= to || s.end <= s.start) return;
  out.push(s);
}

/** Adjacent segments of the same clip and origin are one (a "Play Again" in legato, a no-op launch). */
function merge(segs: Segment[]): Segment[] {
  const out: Segment[] = [];
  for (const s of segs) {
    const l = out[out.length - 1];
    if (l && l.kind === s.kind && l.clip === s.clip && l.origin === s.origin && l.end === s.start && s.kind !== "clip") l.end = s.end;
    else out.push({ ...s });
  }
  return out;
}

// ── the arrangement: overlaps resolved, session overrides ──────────────────────────────────────

/** A placed arrangement clip, as the resolver needs it. */
export interface Placed {
  id: string;
  lane: string;
  startTick: number;
  lengthTicks: number;
  /** Placement order: the higher one is on top. */
  z: string;
}

/**
 * Where each clip is HEARD: on its track, minus what clips above it (higher z) cover, minus the windows
 * given in `muted` (a track playing session clips). Returns, per clip id, its visible [start, end)
 * pieces in order. Pure; overlaps never destroy anything.
 */
export function visiblePieces(clips: readonly Placed[], muted: ReadonlyMap<string, readonly [number, number][]> = new Map()): Map<string, [number, number][]> {
  const out = new Map<string, [number, number][]>();
  const byLane = new Map<string, Placed[]>();
  for (const c of clips) {
    if (!byLane.has(c.lane)) byLane.set(c.lane, []);
    byLane.get(c.lane)!.push(c);
  }
  for (const [lane, cs] of byLane) {
    // Top first: each clip keeps what is not yet covered.
    const sorted = [...cs].sort((a, b) => (a.z < b.z ? 1 : a.z > b.z ? -1 : a.id < b.id ? 1 : -1));
    let covered: [number, number][] = [...(muted.get(lane) ?? [])].map(([a, b]) => [a, b] as [number, number]);
    for (const c of sorted) {
      const pieces = subtract([c.startTick, c.startTick + c.lengthTicks], covered);
      out.set(c.id, pieces);
      covered = union(covered, [[c.startTick, c.startTick + c.lengthTicks]]);
    }
  }
  return out;
}

function subtract([a, b]: [number, number], cover: readonly [number, number][]): [number, number][] {
  let pieces: [number, number][] = [[a, b]];
  for (const [c, d] of cover) {
    const next: [number, number][] = [];
    for (const [x, y] of pieces) {
      if (d <= x || c >= y) next.push([x, y]);
      else {
        if (c > x) next.push([x, c]);
        if (d < y) next.push([d, y]);
      }
    }
    pieces = next;
  }
  return pieces.sort((p, q) => p[0] - q[0]);
}

function union(a: readonly [number, number][], b: readonly [number, number][]): [number, number][] {
  const all = [...a, ...b].map(([x, y]) => [x, y] as [number, number]).sort((p, q) => p[0] - q[0]);
  const out: [number, number][] = [];
  for (const r of all) {
    const l = out[out.length - 1];
    if (l && r[0] <= l[1]) l[1] = Math.max(l[1], r[1]);
    else out.push(r);
  }
  return out;
}

/** The [start, end) windows in which a track is NOT playing its arrangement (from its segments). */
export function overrideWindows(segs: readonly Segment[]): [number, number][] {
  return union(
    segs.filter((s) => s.kind !== "arr").map((s) => [s.start, s.end] as [number, number]),
    [],
  );
}
