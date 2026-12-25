// ★ THE HOST'S RESTORE POINT (docs/session-state.md; operator, 2026-12-21). One automatic copy of "the
// board before this session", taken when a guest first gets control, kept on this device until the next
// one. Restore is offered on the item it restores, and only while that item differs from the point.
// This file is the pure half: when a point is due, and what differs. App applies and shares it.
import { diffSong } from "../studio/arrangement";
import type { DeckSnapshot, SessionSnapshot } from "./session";
import type { FxChainSlot } from "../room/protocol";
import { type TakeSnapshot, unpackEvents } from "../studio/takeWire";

export interface RestorePoint {
  at: number;
  snap: SessionSnapshot;
  /** The session it was taken in is still going: no other is taken until that one is over. */
  live: boolean;
}

const KEY = "htl:restorePoint";
export function loadRestorePoint(): RestorePoint | null {
  try {
    const p = JSON.parse(localStorage.getItem(KEY) || "null") as RestorePoint | null;
    return p && p.snap?.decks ? p : null;
  } catch {
    return null;
  }
}
export function saveRestorePoint(p: RestorePoint): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* no room: the point still stands until this tab closes */
  }
}

interface PointPeer {
  host: boolean;
  joined: boolean;
  controlling: boolean;
  stage: boolean;
}
/** What the roster asks of the point: take one, call the session over, or nothing. `engaged` = this
 *  device is in (or rejoining) its own session. A host who steps out while guests stay has not ended it. */
export function pointStep(peers: readonly PointPeer[], engaged: boolean, live: boolean): "take" | "end" | null {
  const guests = peers.filter((p) => !p.host && p.joined);
  if (!live) return guests.some((p) => p.controlling || p.stage) ? "take" : null;
  return !engaged && guests.length === 0 ? "end" : null;
}

/** Equal as board state: numbers to a hair (they cross a wire and a clamp), missing the same as null. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b || (a == null && b == null)) return true;
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 1e-4 * Math.max(1, Math.abs(a), Math.abs(b));
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) if (!same(x[k], y[k])) return false;
  return true;
}

/** The master chain's EQ, which lives beside the rack in a snapshot. FILTER FIRST: it drives the EQ's
 *  cut handles, so writing it after them would put them back (deckApply.applyDeckRack). */
export const EQ_FIELDS = ["filter", "eqLow", "eqMid", "eqHigh", "eqLowFreq", "eqMidFreq", "eqHighFreq", "eqMidQ", "eqLowQ", "eqHighQ", "eqLowShape", "eqMidShape", "eqHighShape", "eqHpFreq", "eqHpQ", "eqLpFreq", "eqLpQ", "eqMix", "eqOut"] as const;

type Deck = DeckSnapshot;
/** `was` undefined = a point from before that field existed: nothing to say about it. */
const moved = (was: unknown, now: unknown) => was !== undefined && !same(was, now);

export const masterChanged = (was: Deck, now: Deck): boolean =>
  moved(was.fx, now.fx) || moved(!!was.eqBypass, !!now.eqBypass) || EQ_FIELDS.some((f) => moved(was[f], now[f]));

/** A stem chain, by its name (ids mean nothing across a reload). One made during the session has no old self. */
export function chainChanged(was: Deck, now: Deck, name: string): boolean {
  const p = users(was.fxChains)?.find((c) => c.name === name);
  return !!p && !same(p, now.fxChains?.find((c) => c.name === name));
}
/** The app's own chains (AutoMixer, the mic): they come and go by themselves and are never put back or taken. */
const OURS = new Set(["AUTO", "MIC"]);
const users = (c: readonly FxChainSlot[] | undefined) => c?.filter((x) => !OURS.has(x.name));
export const rackChanged = (was: Deck, now: Deck): boolean => masterChanged(was, now) || moved(users(was.fxChains), users(now.fxChains));
/** The chains a whole-rack restore writes: the user's as they were, the app's as they are now. */
export const rackChains = (was: readonly FxChainSlot[] | undefined, now: readonly FxChainSlot[]): FxChainSlot[] | undefined =>
  was && [...users(was)!, ...now.filter((c) => OURS.has(c.name))];

/** `now`'s chains with `name` as it was. A stem has one owner, so what it takes back, another gives up. */
export function withChain(was: readonly FxChainSlot[], now: readonly FxChainSlot[], name: string): FxChainSlot[] | null {
  const old = was.find((c) => c.name === name);
  if (!old || !now.some((c) => c.name === name)) return null;
  return now.map((c) => (c.name === name ? old : { ...c, stems: c.stems & ~old.stems }));
}

const loopAt = (d: Deck, i: number) => {
  const l = d.hotLoops?.[i];
  return l ? { start: l.start, end: l.end, beats: l.beats } : null;
};
/** The hot-cue slots that differ, with what they held. Only for the same track: cues belong to it. */
export function cueSlotsChanged(was: Deck, now: Deck): { slot: number; cue: number | null; loop: { start: number; end: number; beats: number } | null }[] {
  if (!was.videoId || was.videoId !== now.videoId) return [];
  const out = [];
  for (let i = 0; i < Math.max(was.hotCues.length, now.hotCues.length); i++) {
    const cue = was.hotCues[i] ?? null;
    const loop = loopAt(was, i);
    if (!same(cue, now.hotCues[i]) || !same(loop, loopAt(now, i))) out.push({ slot: i, cue, loop });
  }
  return out;
}
export const cuesChanged = (was: Deck, now: Deck): boolean =>
  !!was.videoId && was.videoId === now.videoId && (!same(was.cuePoint, now.cuePoint) || cueSlotsChanged(was, now).length > 0);

const CONTROLS = ["tempo", "trim", "level", "pitchSemis", "keylock", "quantize", "skipBeats", "stemGains", "stemMutes"] as const;
/** The recorded pad loop: its bars and its hits, whatever order they came in. Recording or playing is not it. */
const takeOf = (t: TakeSnapshot | null | undefined) =>
  t ? { start: t.startTick, ticks: t.loopTicks, hits: unpackEvents(t.events).map((e) => `${e.pad},${e.tick},${e.velocity}`).sort() } : null;
const loopOf = (d: Deck) => (d.loop ? { start: d.loop.start, end: d.loop.end, active: d.loop.active } : null);

export interface DeckDiff {
  track: boolean;
  rack: boolean;
  cues: boolean;
  controls: boolean;
  /** The deck's own loop (the region it repeats). */
  loop: boolean;
  /** Its pad loop (REC on the pads). */
  take: boolean;
}
export interface BoardDiff {
  song: boolean;
  crossfade: boolean;
  /** The tempo faders' range. */
  range: boolean;
  /** Which deck follows in SYNC and in KEY. */
  roles: boolean;
  A: DeckDiff;
  B: DeckDiff;
}
/** What restoring the whole board would change. ★ WHAT IS PLAYING KEEPS PLAYING: a running deck keeps its
 *  track, faders and loop (its rack, cues and pad loop do come back), and the crossfader, the tempo range and
 *  the SYNC / KEY roles, which would move a running deck's tempo or key, wait for both to stop. */
export function boardDiff(was: SessionSnapshot, now: SessionSnapshot, playing: { A: boolean; B: boolean }): BoardDiff {
  const deck = (id: "A" | "B"): DeckDiff => {
    const w = was.decks[id];
    const n = now.decks[id];
    const track = !playing[id] && (w.videoId ?? null) !== (n.videoId ?? null);
    const own = !!w.videoId && w.videoId === n.videoId; // loops belong to their track; a track that comes back brings its own
    return {
      track,
      rack: rackChanged(w, n),
      cues: cuesChanged(w, n),
      controls: !playing[id] && CONTROLS.some((f) => moved(w[f], n[f])),
      loop: own && !playing[id] && !same(loopOf(w), loopOf(n)),
      take: own && !!was.takes && !same(takeOf(was.takes[id]), takeOf(now.takes?.[id])),
    };
  };
  const still = !playing.A && !playing.B;
  return {
    song: diffSong(was.song, now.song).length > 0,
    crossfade: still && !same(was.crossfade, now.crossfade),
    range: still && moved(was.tempoRange, now.tempoRange),
    roles: still && (moved(was.syncSlave, now.syncSlave) || moved(was.keySlave, now.keySlave)),
    A: deck("A"),
    B: deck("B"),
  };
}
export const anyDiff = (d: BoardDiff): boolean => d.song || d.crossfade || d.range || d.roles || [d.A, d.B].some((x) => x.track || x.rack || x.cues || x.controls || x.loop || x.take);
